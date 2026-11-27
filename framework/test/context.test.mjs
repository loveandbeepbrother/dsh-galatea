/**
 * 上下文模块：交接、主动压缩、用量提醒、兜底压缩线、两个工具出不出现。核心是真的，执行方是假的（能力的值就是实现）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as ContextModule from '../context/index.js'
import { HANDOFF_LEAD } from '../context/engine.js'
import { ROUTE, createUserMessage, makeHarness, textReply, waitFor } from './harness.mjs'

const REQUIRED = { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: () => null, newConversation: () => ({ scheduled: false, reason: '执行方 fake 不能换新对话' }) }

async function setup(t, { capable = true, config = { remindFrom: 300_000, remindStep: 100_000, fallbackCompactAt: 680_000 } } = {}) {
    const h = await makeHarness(t)
    const calls = []
    const state = { tokens: 0, epoch: 0 }
    const probe = await h.pluginContext('probe-executor-context')
    const newConversation = (sessionId, document, options) => {
        calls.push(['newConversation', sessionId, document])
        state.switchOptions = options
        if (state.refuse) return { scheduled: false, reason: '后台任务还在跑' }
        state.epoch += 1
        // 真执行方是等会话空下来换完才回调；替身当场回调。
        if (state.switchAt !== undefined) options?.onSwitched?.({ at: state.switchAt })
        return { scheduled: true }
    }
    probe.core.executors.register({
        id: 'fake',
        handles: selection => selection.provider === ROUTE.provider,
        required: { ...REQUIRED, ...capable ? { newConversation, usage: () => ({ tokens: state.tokens, window: 1_000_000, epoch: state.epoch }) } : {} },
        optional: capable ? {
            compact: (sessionId, options) => { calls.push(['compact', sessionId, options.instructions]); state.epoch += 1; return { compacted: true } },
            compactInstructions: true,
            fallbackThreshold: { set: (tokens) => { calls.push(['setFallbackThreshold', tokens]) } },
        } : {},
    })
    const fiber = await h.ctx.plugin(ContextModule, config)
    t.after(() => fiber.dispose())
    const agent = await h.createSession('main')
    const turn = async (text) => {
        const before = (await h.turnEnds('main')).length
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', principal: { kind: 'owner' } } }))
        await waitFor(async () => (await h.turnEnds('main')).length === before + 1, '这一轮')
    }
    return { h, calls, state, turn, fiber }
}

test('交接：文档要存在且非空；执行方同意就安排，执行方拒了写明原因；第一次见到执行方时设兜底压缩线', async (t) => {
    const { h, calls, state } = await setup(t)
    const doc = join(h.root, '交接.md')
    assert.match((await h.ctx.context.handoff('main', doc, { resume: false })).reason, /读不到/)
    await writeFile(doc, '  ')
    assert.match((await h.ctx.context.handoff('main', doc, { resume: false })).reason, /空的/)
    await writeFile(doc, '进行中：第三章')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    assert.deepEqual(calls.filter(call => call[0] === 'newConversation'), [['newConversation', 'main', doc]])
    assert.deepEqual(calls.filter(call => call[0] === 'setFallbackThreshold'), [['setFallbackThreshold', 680_000]], '兜底压缩线设一次')
    state.refuse = true
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: false, reason: '后台任务还在跑' })
    assert.equal((await h.ctx.context.handoff('main', '相对/路径.md', { resume: false })).reason, '要给交接文档的绝对路径')
})

/** 经真实工具端点调用；缺参也必须由 handoff 服务给出明确拒绝。 */
async function callHandoff(h, args) {
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'assistant_context_handoff', arguments: args } }),
    })
    const body = JSON.parse(await response.text())
    return body.result.content[0].text
}

for (const resume of [undefined, 'true']) {
    test(`交接 resume 校验：${resume === undefined ? '缺参' : '字符串'}由服务拒绝，工具说明没有交接，不调用执行方`, async (t) => {
        const { h, calls } = await setup(t)
        const document = join(h.root, '交接.md')
        await writeFile(document, '进行中')
        const options = resume === undefined ? {} : { resume }
        const result = await h.ctx.context.handoff('main', document, options)
        assert.equal(result.scheduled, false)
        assert.match(result.reason, /resume.*true.*false/)
        assert.match(await callHandoff(h, { document, ...options }), /没有交接：.*resume.*true.*false/)
        assert.deepEqual(calls.filter(call => call[0] === 'newConversation'), [])
    })
}

/** 不真正开轮，只记录 deliver；边界仍走 land 的真实服务入口。 */
async function resumeProbe(t, landBoundary = async () => ({ landed: true, compactionId: 'test-boundary' })) {
    const probe = await setup(t)
    const { h } = probe
    const deliveries = []
    const reports = []
    t.mock.method(h.ctx.core, 'deliver', async (id, message) => {
        deliveries.push({ sessionId: id, ...message })
        return { status: deliveries.length === 1 ? 'delivered' : 'duplicate' }
    })
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    const fiber = await h.ctx.plugin({ name: 'development-fake-boundary', apply: ctx => ctx.provide('compaction', { landBoundary }) })
    t.after(() => fiber.dispose())
    const document = join(h.root, '交接.md')
    await writeFile(document, '进行中：继续推')
    return { ...probe, document, deliveries, reports }
}

test('交接 resume false：换完对话不 deliver，工具结果仍说明等待下一条消息', async (t) => {
    const { h, state, document, deliveries } = await resumeProbe(t)
    assert.match(await callHandoff(h, { document, resume: false }), /下一条消息/)
    await state.switchOptions.onSwitched({ at: 466 })
    assert.deepEqual(deliveries, [])
})

for (const outcome of ['landed', 'failed', 'throw']) {
    test(`交接 resume true 非原生：等 land ${outcome}有结果后才 steer，提示带路径和稳定键`, async (t) => {
        let finish
        let started = false
        const gate = new Promise(resolve => { finish = resolve })
        const { h, state, document, deliveries, reports } = await resumeProbe(t, async () => {
            started = true
            await gate
            if (outcome === 'throw') throw new Error('边界测试失败')
            return outcome === 'landed' ? { landed: true, compactionId: 'test-boundary' } : { landed: false, reason: '边界测试失败' }
        })
        assert.deepEqual(await h.ctx.context.handoff('main', document, { resume: true }), { scheduled: true })
        const switched = state.switchOptions.onSwitched({ at: 466 })
        await waitFor(() => started, '开始落边界')
        assert.deepEqual(deliveries, [], '边界还没结果，不交提示')
        finish()
        await switched
        assert.equal(deliveries.length, 1)
        const message = deliveries[0]
        assert.equal(message.sessionId, 'main')
        assert.equal(message.id, `handoff-resume:${document}@466`)
        assert.equal(message.key, message.id)
        assert.equal(message.wake, 'steer')
        assert.equal(message.text, `（DSH 提示，不是用户发言）已换新对话：先核对交接文档里进行中、等回报的事，接着做。交接文档：${document}`)
        assert.equal(message.source.kind, ContextModule.HANDOFF_RESUME_SOURCE)
        assert.equal(message.speaker.kind, 'program')
        assert.equal(Object.hasOwn(message, 'reply'), false)
        assert.equal(h.ctx.core.classify({ source: message.source }), 'prompt')
        if (outcome === 'throw') assert.ok(reports.some(item => item.kind === 'context/boundary-failed'))
    })
}

test('交接 resume true 原生：重复回调只交一次，两次交接同键由核心去重且不报告', async (t) => {
    const { h, state, document, deliveries, reports } = await resumeProbe(t, () => assert.fail('原生不重复落边界'))
    const result = await callHandoff(h, { document, resume: true })
    assert.match(result, /已安排/)
    assert.doesNotMatch(result, /随用户下一条消息/)
    await state.switchOptions.onSwitched({ at: 466, landed: true })
    await state.switchOptions.onSwitched({ at: 466, landed: true })
    assert.equal(deliveries.length, 1, '同一次交接的同刻重复回调也只交一次')
    await h.ctx.context.handoff('main', document, { resume: true })
    await state.switchOptions.onSwitched({ at: 466, landed: true })
    assert.equal(deliveries.length, 2)
    assert.equal(deliveries[0].key, `handoff-resume:${document}@466`)
    assert.equal(deliveries[1].key, deliveries[0].key)
    assert.deepEqual(reports.filter(item => item.kind === 'context/handoff-resume-failed'), [])
})

for (const status of ['unavailable', 'unknown', 'held', 'duplicate', 'throw']) {
    test(`交接 resume 投递 ${status}：失败报告原因，held 和 duplicate 不报告，异常不逃出回调`, async (t) => {
        const { h, state, document, reports } = await resumeProbe(t)
        let delivered = 0
        t.mock.method(h.ctx.core, 'deliver', () => {
            delivered += 1
            if (status === 'throw') throw new Error('投递测试失败')
            return Promise.resolve({ status, reason: '投递测试失败' })
        })
        await h.ctx.context.handoff('main', document, { resume: true })
        await assert.doesNotReject(state.switchOptions.onSwitched({ at: 466, landed: true }))
        assert.equal(delivered, 1)
        const failures = reports.filter(item => item.kind === 'context/handoff-resume-failed')
        assert.equal(failures.length, ['held', 'duplicate'].includes(status) ? 0 : 1)
        if (failures.length > 0) assert.match(failures[0].text, /投递测试失败/)
    })
}

test('交接 resume 真核心：开一轮、程序出处、无来源标注、默认回复去向保留', async (t) => {
    const { h, state } = await setup(t)
    const document = join(h.root, '交接.md')
    await writeFile(document, '进行中')
    await h.ctx.context.handoff('main', document, { resume: true })
    await state.switchOptions.onSwitched({ at: 466, landed: true })
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '提示开启一轮')
    const message = (await h.userMessages('main')).find(item => item.source.kind === ContextModule.HANDOFF_RESUME_SOURCE)
    assert.equal(message.source.kind, ContextModule.HANDOFF_RESUME_SOURCE)
    assert.equal(message.source.speaker.kind, 'program')
    assert.doesNotMatch(message.content.map(block => block.text).join('\n'), /以下来自/)
    const turn = (await h.turnEnds('main'))[0].data.turn
    assert.deepEqual((await h.ctx.core.turnRoute('main', turn)).route, { to: 'origin' })
})

test('用量提醒：过线提醒一次，之后每涨一档再提醒；执行方的 epoch 变了（压缩、换新对话）就重计，不按涨落猜；经核心的附提醒交给会话', async (t) => {
    const { h, state, turn } = await setup(t)
    state.tokens = 100_000
    await turn('一')
    assert.equal(h.ctx.core.pending('main', ContextModule.USAGE_REMINDER_KEY), false, '没过线不提醒')
    state.tokens = 320_000
    await turn('二')
    await waitFor(() => h.ctx.core.pending('main', ContextModule.USAGE_REMINDER_KEY), '过线提醒')
    assert.match(h.ctx.core.attachments('main')[0].text, /上下文已到约 32 万 token（自动压缩线 68 万，只作兜底）/)
    await h.ctx.core.detach('main', ContextModule.USAGE_REMINDER_KEY)
    state.tokens = 350_000
    await turn('三')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(h.ctx.core.pending('main', ContextModule.USAGE_REMINDER_KEY), false, '同一档不再提醒')
    state.tokens = 420_000
    await turn('四')
    await waitFor(() => h.ctx.core.pending('main', ContextModule.USAGE_REMINDER_KEY), '涨一档再提醒')
    await h.ctx.core.detach('main', ContextModule.USAGE_REMINDER_KEY)
    // 从 42 万压到 25 万：没跌破一半，但压缩过（epoch 变了），照样重计。
    await h.ctx.context.compact('main')
    state.tokens = 250_000
    await turn('五')
    state.tokens = 320_000
    await turn('六')
    await waitFor(() => h.ctx.core.pending('main', ContextModule.USAGE_REMINDER_KEY), '压缩后重计，再过线照样提醒')
})

test('压缩工具只在执行方有主动压缩时出现；交接是必备能力，工具一直在，执行方做不了时照它的原因写明', async (t) => {
    const withOps = await setup(t)
    await withOps.turn('看看工具')
    const tools = (withOps.h.adapter.requests.at(-1).tools ?? []).map(tool => tool.name)
    assert.ok(tools.includes('assistant_context_compact') && tools.includes('assistant_context_handoff'))
    assert.deepEqual(await withOps.h.ctx.context.compact('main', { instructions: '留人物设定' }), { compacted: true })
    assert.deepEqual(withOps.calls.find(call => call[0] === 'compact'), ['compact', 'main', '留人物设定'])

    const bare = await setup(t, { capable: false })
    await bare.turn('看看工具')
    const bareTools = (bare.h.adapter.requests.at(-1).tools ?? []).map(tool => tool.name)
    assert.ok(!bareTools.includes('assistant_context_compact') && bareTools.includes('assistant_context_handoff'))
    const doc = join(bare.h.root, '交接.md')
    await writeFile(doc, '进行中')
    assert.match((await bare.h.ctx.context.handoff('main', doc, { resume: false })).reason, /不能换新对话/)
    assert.match((await bare.h.ctx.context.compact('main')).reason, /不能主动压缩/)
})

test('交接标记：执行方真换过新对话以后经 onSwitched 回来，上下文模块往经历库推一条"交接"', async (t) => {
    const ExperienceModule = await import('../experience/index.js')
    const { h, state } = await setup(t)
    const experience = await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
    t.after(() => experience.dispose())
    state.switchAt = Date.parse('2026-11-05T11:00:00+08:00')
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    const entries = (await h.ctx.experience.read({ sessionId: 'main', at: '2000-01-01' }, { kind: 'external', name: 't', readOnly: true })).entries
    assert.deepEqual(entries.map(item => [item.ref, item.kind, item.text]), [[`marker:main:handoff:${state.switchAt}`, '交接', `交接到新对话，交接文档：${doc}`]])
})

test('recentTurns 把出口交来的中途发送并进原文；出口读不到时写明一句', async (t) => {
    const { h, turn } = await setup(t)
    await turn('第一句')
    let answer = null
    const fiber = await h.ctx.plugin({
        name: 'probe-sends',
        inject: ['core'],
        apply: ctx => { ctx.core.exits.register({ id: 'probe', sessions: () => [], sentBetween: () => answer }) },
    })
    t.after(() => fiber.dispose())
    assert.match(await h.ctx.context.recentTurns('main'), /没读到/)
    answer = [{ at: Date.now() + 1, text: '发到手机的话' }]
    const text = await h.ctx.context.recentTurns('main')
    assert.ok(text.includes('用户：第一句') && text.endsWith('你（中途发的）：发到手机的话') && !text.includes('没读到'))
})

test('交接文档引用：交接以后存快照、附提醒，正文落在“没变化”或“查不到”', async (t) => {
    const { h, fiber } = await setup(t)
    h.ctx.core.refs.register('task', id => ({ state: 'open', line: `任务 ${id} 打开` }))
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中：〔task:t-1〕、〔task:t-2〕')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await waitFor(() => h.ctx.core.attachments('main').some(item => item.key.startsWith('handoff-refs:')), '交接引用提醒')
    const attachment = h.ctx.core.attachments('main').find(item => item.key.startsWith('handoff-refs:'))
    assert.ok(attachment.text.includes('没变化（和交接时一样）：'))
    assert.ok(attachment.text.includes('- 〔task:t-1〕'))
    assert.ok(attachment.text.includes('- 〔task:t-2〕'))
    // 存储域由上下文模块占着：卸下它再打开核对快照。
    await fiber.dispose()
    const domain = await h.ctx.storageDomain.open(ContextModule.contextDomainSpec)
    try {
        const at = Number(attachment.key.slice('handoff-refs:'.length))
        const record = domain.table('handoff_refs').get(`main_${at}`)
        assert.ok(record, '快照在表里')
        assert.equal(record.sessionId, 'main')
        assert.equal(record.document, doc)
        assert.equal(record.refs.length, 2)
        assert.equal(record.results.length, 2)
        assert.equal(record.truncated, 0)
    } finally {
        await domain.close?.()
    }
})

test('交接文档引用：醒来再查，state 变了的落在“有变化”', async (t) => {
    const { h } = await setup(t)
    const state = { value: 'open' }
    h.ctx.core.refs.register('task', id => ({ state: state.value, line: `任务 ${id}（${state.value}）` }))
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中：〔task:t-1〕')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await waitFor(() => h.ctx.core.attachments('main').some(item => item.key.startsWith('handoff-refs:')), '交接引用提醒')
    state.value = 'done'
    await h.ctx.core.refreshAttachments('main')
    const attachment = h.ctx.core.attachments('main').find(item => item.key.startsWith('handoff-refs:'))
    assert.ok(attachment.text.includes('有变化（交接以后变了）：'), attachment.text)
    assert.ok(attachment.text.includes('任务 t-1（open） → 任务 t-1（done）'))
})

test('再交接一次：旧的 handoff-refs 提醒被撤掉，只剩新的', async (t) => {
    const { h } = await setup(t)
    h.ctx.core.refs.register('task', id => ({ state: 'open', line: `任务 ${id}` }))
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中：〔task:t-1〕')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await waitFor(() => h.ctx.core.attachments('main').filter(item => item.key.startsWith('handoff-refs:')).length === 1, '第一次提醒')
    const firstKey = h.ctx.core.attachments('main').find(item => item.key.startsWith('handoff-refs:')).key
    await new Promise(resolve => setTimeout(resolve, 5))
    await writeFile(doc, '进行中：〔task:t-1〕〔task:t-2〕')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await waitFor(() => {
        const keys = h.ctx.core.attachments('main').filter(item => item.key.startsWith('handoff-refs:')).map(item => item.key)
        return keys.length === 1 && keys[0] !== firstKey
    }, '旧的撤掉、新的附上')
    const remaining = h.ctx.core.attachments('main').filter(item => item.key.startsWith('handoff-refs:'))
    assert.equal(remaining.length, 1)
    assert.notEqual(remaining[0].key, firstKey)
})

test('handoffOpening：交接说明加文档全文和最近几轮；文档读不到时写明一句', async (t) => {
    const { h, turn } = await setup(t)
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中：第三章')
    await turn('第一句')
    const opening = await h.ctx.context.handoffOpening('main', doc)
    assert.ok(opening.startsWith(`${HANDOFF_LEAD}（${doc}）\n\n进行中：第三章`), opening)
    assert.ok(opening.includes('用户：第一句'), '带最近几轮原文')
    const missing = join(h.root, '没有.md')
    const unreadable = await h.ctx.context.handoffOpening('main', missing)
    assert.ok(unreadable.startsWith(`${HANDOFF_LEAD}（${missing}）\n\n（交接文档读不到：`), unreadable)
    assert.ok(unreadable.includes('。需要时去经历库查上一段对话的结尾。'))
})

test('闲置交接接真模块：声明了的会话一轮结束后闲到点，投一条不带来源标注的程序提示；没调交接报 missed，只试一次；调成了不报', async (t) => {
    const { h, state, turn } = await setup(t)
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    state.tokens = 250_000
    const undeclare = h.ctx.context.idleHandoff.declare(sessionId => (String(sessionId) === 'main' ? { minutes: 0.002, minTokens: 200_000 } : undefined))
    await turn('第一件事做完了')
    await waitFor(async () => (await h.turnEnds('main')).length === 2, '闲置交接那一轮')
    const prompt = (await h.userMessages('main')).at(-1)
    assert.equal(prompt.source.kind, 'context-idle-handoff')
    assert.equal(prompt.source.speaker.kind, 'program')
    const text = prompt.content.map(block => block.text).join('\n')
    assert.match(text, /^\[[^\]]+\]\n【闲置交接】（系统安排，不是用户发言）/, '只有时间行')
    assert.doesNotMatch(text, /以下来自/, '不加来源标注')
    assert.match(text, /不要开始新的工作/)
    await waitFor(() => reports.some(item => item.kind === 'context/idle-handoff-missed'), '没调交接，报了')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal((await h.turnEnds('main')).length, 2, '同一段对话只试一次')

    // 换了对话（epoch 变了）再闲到点：这次那一轮里调成交接，不报。
    reports.length = 0
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '现在没有进行中的事')
    undeclare()
    h.ctx.context.idleHandoff.declare(sessionId => (String(sessionId) === 'main' ? { minutes: 0.01, minTokens: 200_000 } : undefined))
    state.epoch += 1
    await turn('第二件事也做完了')
    // 这一轮结束后才排脚本：闲置交接那一轮用它（线放到 0.6 秒，来得及）。
    h.adapter.scripts.push(async function* () {
        state.tokens = 1_000
        await h.ctx.context.handoff('main', doc, { resume: false })
        yield* textReply('交接好了')
    })
    await waitFor(async () => (await h.turnEnds('main')).length === 4, '第二次闲置交接那一轮')
    assert.match((await h.userMessages('main')).at(-1).content.map(block => block.text).join('\n'), /【闲置交接】/)
    await new Promise(resolve => setTimeout(resolve, 900))
    assert.deepEqual(reports.filter(item => item.kind.startsWith('context/idle-handoff')), [])
    assert.equal((await h.turnEnds('main')).length, 4, '交接后用量小了，不再计时')
})
