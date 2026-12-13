/**
 * 上下文模块：交接、主动压缩、用量提醒、兜底压缩线、两个工具出不出现。核心是真的，执行方是假的（能力的值就是实现）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as ContextModule from '../context/index.js'
import { HANDOFF_LEAD } from '../context/engine.js'
import { ROUTE, createUserMessage, makeHarness, textReply, waitFor, withTimeout } from './harness.mjs'

const REQUIRED = { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: () => null, newConversation: () => ({ scheduled: false, reason: '执行方 fake 不能换新对话' }) }
const BY = { kind: 'program', plugin: 'context-test' }
const COMPACT_SCHEDULED = '已安排：这一轮结束后立即压缩上下文。'
const COMPACT_RESUME_SCHEDULED = '已安排：这一轮结束后立即压缩上下文，压完立即开一轮接着做。'

function userMessage(text) {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', principal: { kind: 'owner' } } })
}

async function setup(t, { capable = true, role = null, project = false, config = { remindFrom: 300_000, remindStep: 100_000, fallbackCompactAt: 680_000 } } = {}) {
    const h = await makeHarness(t, { controller: project })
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
            compact: (sessionId, options) => {
                calls.push(['compact', sessionId, options.instructions])
                if (state.compact !== undefined) return state.compact()
                state.epoch += 1
                return { compacted: true }
            },
            compactInstructions: true,
            fallbackThreshold: { set: (tokens) => { calls.push(['setFallbackThreshold', tokens]) } },
        } : {},
    })
    const fiber = await h.ctx.plugin(ContextModule, config)
    t.after(() => fiber.dispose())
    if (project) await h.ctx.workspaceRegistry.create(h.workDirectory, '项目样本')
    const agent = await h.createSession('main')
    if (role === 'hub') await h.ctx.core.sessions.setHub('main', { by: BY })
    else if (role === 'team') {
        await h.ctx.core.sessions.assign('main', role, { by: BY, team: 'sample', member: 'member' })
        probe.core.turnGate.register('team', { admit: () => ({ ok: true }) })
    }
    else if (role !== null) await h.ctx.core.sessions.assign('main', role, { by: BY })
    const turn = async (text) => {
        const before = (await h.turnEnds('main')).length
        agent.followup(userMessage(text))
        await waitFor(async () => (await h.turnEnds('main')).length === before + 1, '这一轮')
    }
    return { h, agent, calls, state, turn, fiber }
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

/** 经真实工具端点调用。 */
async function callTool(h, name, args) {
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const body = JSON.parse(await response.text())
    assert.ok(body.result, JSON.stringify(body))
    return body.result.content[0].text
}

const callHandoff = (h, args) => callTool(h, 'assistant_context_handoff', args)
const callCompact = (h, args) => callTool(h, 'assistant_context_compact', args)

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

test('压缩服务 resume true：真核心 steer 开一轮，来源是 prompt，无来源标注并走默认回复去向', async (t) => {
    const { h, calls } = await setup(t)
    const deliver = t.mock.method(h.ctx.core, 'deliver')
    assert.deepEqual(await h.ctx.context.compact('main', { resume: true }), { compacted: true })
    assert.ok(calls.some(call => call[0] === 'compact'))
    assert.equal(deliver.mock.callCount(), 1)
    assert.equal(deliver.mock.calls[0].arguments[0], 'main')
    assert.equal(deliver.mock.calls[0].arguments[1].wake, 'steer')
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '压缩续跑开轮')
    const [message] = await h.inputMessages('main')
    assert.equal(ContextModule.COMPACT_RESUME_SOURCE, 'context-compact-resume')
    assert.equal(message.source.kind, ContextModule.COMPACT_RESUME_SOURCE)
    assert.equal(message.source.speaker.kind, 'program')
    assert.equal(h.ctx.core.classify(message), 'prompt')
    const content = message.content.map(block => block.text).join('\n')
    assert.match(content, /上下文已压缩完成/)
    assert.doesNotMatch(content, /以下来自/)
    const [end] = await h.turnEnds('main')
    assert.deepEqual((await h.ctx.core.turnRoute('main', end.data.turn)).route, { to: 'origin' })
})

test('压缩服务省略 resume 或传 false 均只压缩，非布尔值由服务拒绝，压缩没成也不投', async (t) => {
    const { h, calls, state } = await setup(t, { role: 'worker' })
    const deliver = t.mock.method(h.ctx.core, 'deliver')
    assert.deepEqual(await h.ctx.context.compact('main'), { compacted: true })
    assert.deepEqual(await h.ctx.context.compact('main', { resume: false }), { compacted: true })
    for (const resume of ['true', 1, null]) {
        assert.deepEqual(await h.ctx.context.compact('main', { resume }), { compacted: false, reason: 'resume 要是布尔值（true 或 false）' })
    }
    assert.equal(calls.filter(call => call[0] === 'compact').length, 2, '无效参数不调用执行方')
    state.compact = () => ({ compacted: false, reason: '压缩测试失败' })
    assert.deepEqual(await h.ctx.context.compact('main', { resume: true }), { compacted: false, reason: '压缩测试失败' })
    assert.equal(deliver.mock.callCount(), 0)
})

for (const status of ['unavailable', 'unknown', 'held', 'duplicate', 'throw']) {
    test(`压缩续跑投递 ${status}：保留压缩结果并按投递结果报告`, async (t) => {
        const { h } = await setup(t)
        const reports = []
        h.ctx.core.onReport(item => reports.push(item), { takes: [] })
        const deliver = t.mock.method(h.ctx.core, 'deliver', async () => {
            if (status === 'throw') throw new Error('投递测试失败')
            return { status, reason: '投递测试失败' }
        })
        assert.deepEqual(await h.ctx.context.compact('main', { resume: true }), { compacted: true })
        assert.equal(deliver.mock.callCount(), 1)
        const failures = reports.filter(item => item.kind === 'context/compact-resume-failed')
        assert.equal(failures.length, ['held', 'duplicate'].includes(status) ? 0 : 1)
        if (failures.length > 0) {
            assert.equal(failures[0].sessionId, 'main')
            assert.match(failures[0].text, /投递测试失败/)
        }
    })
}

test('压缩工具按会话角色和项目归属决定默认续跑，显式布尔值优先', async (t) => {
    const cases = [
        { label: 'team 默认续跑', role: 'team', resumes: true },
        { label: 'worker 默认续跑', role: 'worker', resumes: true },
        { label: '无角色的项目会话默认续跑', role: null, project: true, resumes: true },
        { label: '中枢在项目内也默认只压缩', role: 'hub', project: true, resumes: false },
        { label: '普通会话默认只压缩', role: null, resumes: false },
        { label: 'worker 显式 false 只压缩', role: 'worker', resume: false, resumes: false },
        { label: '中枢显式 true 续跑', role: 'hub', resume: true, resumes: true },
    ]
    for (const { label, role, project = false, resume, resumes } of cases) {
        await t.test(label, async (t) => {
            const { h, calls } = await setup(t, { role, project })
            assert.equal(h.ctx.core.sessions.roleOf('main'), role)
            assert.equal(h.ctx.core.sessions.projectOf('main')?.title, project ? '项目样本' : undefined)
            const deliver = t.mock.method(h.ctx.core, 'deliver')
            const args = resume === undefined ? {} : { resume }
            assert.equal(await callCompact(h, args), resumes ? COMPACT_RESUME_SCHEDULED : COMPACT_SCHEDULED)
            await waitFor(() => calls.some(call => call[0] === 'compact'), '工具发起压缩')
            if (resumes) {
                await waitFor(async () => (await h.turnEnds('main')).length === 1, '工具续跑开一轮')
                assert.deepEqual((await h.inputMessages('main')).map(message => message.source.kind), [ContextModule.COMPACT_RESUME_SOURCE])
            } else {
                await new Promise(resolve => setImmediate(resolve))
                assert.deepEqual(await h.turnEnds('main'), [])
            }
            assert.equal(deliver.mock.callCount(), resumes ? 1 : 0)
        })
    }
})

test('压缩工具在原轮回执，执行方先返回也要等原轮空闲才投续跑并另开一轮', async (t) => {
    const { h, agent } = await setup(t, { role: 'worker' })
    const toolReplied = Promise.withResolvers()
    const finishOriginal = Promise.withResolvers()
    const waitingForIdle = Promise.withResolvers()
    const whenIdle = agent.whenIdle.bind(agent)
    const deliver = t.mock.method(h.ctx.core, 'deliver')
    t.mock.method(agent, 'whenIdle', () => {
        waitingForIdle.resolve()
        return whenIdle()
    })
    h.adapter.scripts.push(async function* () {
        await callCompact(h, {}).then(toolReplied.resolve, toolReplied.reject)
        await finishOriginal.promise
        yield* textReply('原轮结束')
    })
    agent.followup(userMessage('这一轮要求压缩'))
    try {
        assert.equal(await withTimeout(toolReplied.promise, '原轮中收到工具回执', 5_000), COMPACT_RESUME_SCHEDULED)
        await withTimeout(waitingForIdle.promise, '压缩完成后等待当轮空闲', 5_000)
        assert.equal((await h.turnEnds('main')).length, 0)
        assert.equal(deliver.mock.callCount(), 0)
    } finally {
        finishOriginal.resolve()
    }
    await waitFor(async () => (await h.turnEnds('main')).length === 2, '续跑单独开轮结束')
    assert.equal(deliver.mock.callCount(), 1)
    assert.deepEqual((await h.turnEnds('main')).map(event => event.data.reason.kind), ['completed', 'completed'])
    assert.deepEqual((await h.inputMessages('main')).map(message => message.source.kind), ['user', ContextModule.COMPACT_RESUME_SOURCE])
})

for (const resume of [true, false]) {
    test(`压缩工具失败：按 resume ${resume} 报告，压缩失败不投续跑`, async (t) => {
        const { h, state } = await setup(t)
        const reports = []
        h.ctx.core.onReport(item => reports.push(item), { takes: [] })
        const deliver = t.mock.method(h.ctx.core, 'deliver')
        state.compact = () => ({ compacted: false, reason: '压缩测试失败' })
        assert.equal(await callCompact(h, { resume }), resume ? COMPACT_RESUME_SCHEDULED : COMPACT_SCHEDULED)
        await waitFor(() => reports.some(item => item.kind === 'context/compact-failed'), '报告压缩失败')
        const failures = reports.filter(item => item.kind === 'context/compact-failed')
        assert.equal(failures.length, 1)
        assert.equal(failures[0].sessionId, 'main')
        const suffix = resume ? '（原计划压完自动续跑，未开新轮）' : ''
        assert.equal(failures[0].text, `压缩没做成：压缩测试失败${suffix}`)
        assert.equal(deliver.mock.callCount(), 0)
    })
}

test('上下文模块卸载后，迟到的压缩结果不投续跑', async (t) => {
    const { h, state, fiber } = await setup(t)
    const started = Promise.withResolvers()
    const finished = Promise.withResolvers()
    state.compact = () => {
        started.resolve()
        return finished.promise
    }
    const deliver = t.mock.method(h.ctx.core, 'deliver')
    const pending = h.ctx.context.compact('main', { resume: true })
    await withTimeout(started.promise, '开始压缩', 5_000)
    await fiber.dispose()
    finished.resolve({ compacted: true })
    assert.deepEqual(await pending, { compacted: true })
    assert.equal(deliver.mock.callCount(), 0)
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
    assert.match(h.ctx.core.attachments('main')[0].text, /`assistant_context_compact`.*团队\/项目会话默认压完续跑.*`resume`/)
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
    await h.ctx.core.sessions.assign('main', 'own-time', { by: { kind: 'program', plugin: 'test' } })
    assert.equal(await h.ctx.context.recentTurns('main'), '')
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
    await turn('新对话本轮输入')
    const inputs = await h.inputMessages('main')
    assert.equal(h.ctx.core.handoffs.compactionOf('main', doc), null)
    const before = await h.ctx.context.handoffOpening('main', doc, { before: [inputs.at(-1).id] })
    assert.match(before, /用户：第一句/)
    assert.doesNotMatch(before, /新对话本轮输入/)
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
