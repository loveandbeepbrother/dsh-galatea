/**
 * 原生执行方接上钩子以后的一整轮：核心、上游的会话与 Agent 循环、工具执行都是真的，只有模型是假的。
 * 看的是上游的扩展点确实走到 `core.hooks`：guards 拒得掉、复核提示和 turnStart 交回的上下文进得了模型，
 * 轮末拦下的要求在同一轮里交给模型，结算记录照日志算；别的执行方的会话不重复触发。
 * 会话号、工具名、正文都是编造的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { HOOK_MESSAGE_SOURCE, STOP_SENTINEL } from '../core/hooks.js'
import { HOOK_CONTEXT_SOURCE } from '../core/native-hooks.js'
import { repliesDomainSpec } from '../core/replies.js'
import * as SearchModule from '../search/index.js'
import { DEFAULT_HINT } from '../search/first.js'
import { join } from 'node:path'
import { hostHas, hostRestoresClaims, ROUTE, SessionId, createUserMessage, makeHarness, textReply, waitFor, withTimeout } from './harness.mjs'

/** 一句话的提问：照用户本人经上游 prompt 进来的样子。 */
function promptMessage(text) {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** 假模型的一步：调一次工具，然后结束这一步；交回给脚本的生成函数。 */
function callsTool(id, name, args) {
    return function* () {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
}

/** 一段文本回复的脚本（假模型按顺序调这些函数，不是直接消费生成器）。 */
const textScript = text => () => textReply(text)

/** 登记一个最小的测试工具，交回它每次真的被执行过的记录。 */
async function mountProbeTool(t, h, name = 'probe_tool') {
    const executed = []
    const fiber = await h.ctx.plugin({
        name: 'probe-tool-under-test',
        inject: ['tools'],
        apply(child) {
            child.tools.register(defineTool({
                name,
                description: `测试用工具 ${name}`,
                parameters: {},
                output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
                execute: () => {
                    executed.push(name)
                    return '工具跑完了'
                },
            }))
        },
    })
    t.after(() => fiber.dispose())
    return executed
}

/** 别的执行方的必备能力：登记一个假执行方时照着写。 */
const ALL_REQUIRED = {
    runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
    usage: () => null, newConversation: () => ({ scheduled: false, reason: 'test' }),
}

test('guards 在原生会话上生效：toolBefore 拒绝时工具不执行，模型收到的工具结果是拒绝的理由', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const executed = await mountProbeTool(t, h)
    const inputs = []
    h.ctx.core.hooks.on('toolBefore', (input) => {
        inputs.push(input)
        return { deny: '这个工具现在不许用' }
    })
    h.adapter.scripts.push(callsTool('call-1', 'probe_tool', {}), textScript('知道了，换个办法'))
    agent.followup(promptMessage('先跑一下那个工具'))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '这一轮跑完')

    assert.deepEqual(executed, [], '工具没执行')
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].sessionId, 'main')
    assert.equal(inputs[0].executor, 'native')
    assert.equal(inputs[0].tool.name, 'probe_tool')
    assert.equal(h.adapter.requests.length, 2, '拒掉以后模型接着走了一步')
    const second = JSON.stringify(h.adapter.requests[1].messages)
    assert.ok(second.includes('这个工具现在不许用'), '第二次请求里是拒绝的理由')
    assert.ok(!second.includes('工具跑完了'), '结果不是工具写的')
})

test('复核提示：toolAfter 交回的 context 作为附加上下文，跟在工具结果后面交给模型', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    await mountProbeTool(t, h)
    const inputs = []
    h.ctx.core.hooks.on('toolAfter', (input) => {
        inputs.push(input)
        return { context: '交回结果以后再看一遍输出里的编号' }
    })
    h.adapter.scripts.push(callsTool('call-2', 'probe_tool', {}), textScript('看过了'))
    agent.followup(promptMessage('跑一下那个工具'))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '这一轮跑完')

    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].executor, 'native')
    assert.deepEqual(inputs[0].result, { text: '工具跑完了', isError: false, pending: false })
    const messages = h.adapter.requests[1].messages
    const indexOf = text => messages.findIndex(message => JSON.stringify(message).includes(text))
    const resultAt = indexOf('工具跑完了')
    const contextAt = indexOf('交回结果以后再看一遍输出里的编号')
    assert.ok(resultAt >= 0, '工具结果在')
    assert.ok(contextAt > resultAt, '提示跟在工具结果后面')
})

test('turnStart：这一轮第一次请求里带上交回的提示；收到的 prompt 是原文、origin 是 request', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const inputs = []
    h.ctx.core.hooks.on('turnStart', (input) => {
        inputs.push(input)
        return { context: '先搜一遍再说' }
    })
    agent.followup(promptMessage('花园那件怎么样了'))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '这一轮跑完')

    assert.equal(inputs.length, 1, '有新的提问才调一次')
    assert.equal(inputs[0].sessionId, 'main')
    assert.equal(inputs[0].executor, 'native')
    assert.equal(inputs[0].origin, 'request')
    assert.equal(inputs[0].prompt, '花园那件怎么样了', '交进去的是原文，没有来源标注')
    const first = h.adapter.requests[0].messages
    const promptAt = first.findLastIndex(message => JSON.stringify(message).includes('花园那件怎么样了'))
    const contextAt = first.findIndex(message => JSON.stringify(message).includes('先搜一遍再说'))
    assert.ok(contextAt > promptAt, '提示作为一条消息接在这一步的消息后面')

    const logged = (await h.userMessages('main')).find(message => message.source?.kind === HOOK_CONTEXT_SOURCE)
    assert.ok(logged, '提示作为一条程序放进来的消息记进日志')
    assert.equal(logged.source.intent, 'context')
    assert.equal(logged.source.annotation, undefined, '不标注')
})

test('原生 pre-step：本轮输入尚未落日志，本人合格提问仍附先搜提示', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('development-fake-search')
    await h.ctx.core.sessions.setHub('development-fake-search', { by: { kind: 'program', plugin: 'test' } })
    const seen = []
    h.ctx.core.hooks.on('turnStart', async input => {
        seen.push({ input, events: await h.events('development-fake-search') })
    })
    const fiber = await h.ctx.plugin({
        name: 'development-fake-search', inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(h.root, 'search.sqlite') }), { autoStart: false }),
    })
    t.after(() => fiber.dispose())
    const question = createUserMessage({ content: [{ type: 'text', text: '之前定过的目录整理计划还有哪些步骤没有完成，请帮忙核对一下' }], source: { kind: 'user', principal: { kind: 'owner' } } })
    agent.followup(question)
    await waitFor(async () => (await h.turnEnds('development-fake-search')).length === 1, '原生轮末')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].events.some(event => event.type === 'user/message' && event.data.id === question.id), false, 'pre-step 时输入还没有落日志')
    assert.ok(h.adapter.requests[0].messages.flatMap(message => message.content).some(block => block.text?.includes(DEFAULT_HINT)), '首步请求应包含先搜提示')
    const events = await h.events('development-fake-search')
    assert.equal(seen[0].input.turn, events.find(event => event.type === 'turn/start').data.turn)
    assert.deepEqual(seen[0].input.messages.filter(message => message.source?.intent === 'prompt').map(message => message.id), [question.id])
    assert.equal(h.ctx.searchFirst.stats().judged, 1)
})

test('原生附提醒：首步交付，纯工具续步只交新增和换版，正常结束签收', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    await mountProbeTool(t, h)
    const taken = []
    await h.ctx.core.attach('main', 'note', 'development_fake 提醒旧版', { onTaken: () => taken.push('旧版') })
    h.ctx.core.refreshAttached('note', (_sessionId, _key, text) => `${text}（现算）`)
    let toolsRun = 0
    h.ctx.core.hooks.on('toolAfter', async () => {
        if (++toolsRun !== 2) return
        await h.ctx.core.attach('main', 'note', 'development_fake 提醒新版', { onTaken: () => taken.push('新版') })
        await h.ctx.core.attach('main', 'other', 'development_fake 新增提醒', { onTaken: () => taken.push('新增') })
    })
    h.adapter.scripts.push(
        callsTool('first', 'probe_tool', {}),
        callsTool('second', 'probe_tool', {}),
        callsTool('third', 'probe_tool', {}),
        textScript('这一轮完成'),
    )
    agent.followup(promptMessage('development_fake 连续做几步'))
    await waitFor(() => taken.length === 2, '两条最新提醒签收')
    assert.deepEqual(taken, ['新版', '新增'])
    assert.equal(h.ctx.core.pending('main', 'note'), false)
    assert.equal(h.ctx.core.pending('main', 'other'), false)
    assert.equal((await h.turnEnds('main'))[0].data.reason.kind, 'completed')
    assert.equal(h.adapter.requests.length, 4)
    const notices = request => request.messages.flatMap(message => message.content)
        .filter(block => block.text?.startsWith('还没交到的提醒')).map(block => block.text)
    const [first, second, third, fourth] = h.adapter.requests.map(notices)
    assert.equal(first.length, 1)
    assert.match(first[0], /提醒旧版（现算）/)
    assert.deepEqual(second, first)
    assert.equal(third.length, 2)
    assert.match(third[1], /提醒新版（现算）/)
    assert.match(third[1], /新增提醒/)
    assert.doesNotMatch(third[1], /提醒旧版/)
    assert.deepEqual(fourth, third)
    const reminderEvents = (await h.events('main')).filter(event => event.type === 'user/message'
        && event.data.content[0]?.text?.startsWith('还没交到的提醒'))
    assert.equal(reminderEvents.length, 2)
    for (const { data: message } of reminderEvents) {
        assert.equal(message.source.intent, 'context')
        assert.equal(message.source.speaker.kind, 'program')
        assert.equal(h.ctx.core.classify(message, { trigger: true }), 'context')
        assert.equal(h.ctx.core.sourceAudience(message), 'native-only')
    }
})

test('原生附提醒：失败、拒绝、空轮都不签收，下一轮重交', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const probe = await h.pluginContext('probe-reminder-admission')
    let taken = 0
    await h.ctx.core.attach('main', 'note', 'development_fake 待重交', { onTaken: () => { taken += 1 } })
    const off = probe.on('agent/pre-step', async (payload, next) => {
        if (payload.turn === 2) return { kind: 'reject' }
        if (payload.turn === 3) return { kind: 'enter', messages: [] }
        return next()
    })
    h.adapter.scripts.push(function* () { throw new Error('development_fake 模型失败') })
    for (const [index, reason] of ['error', 'blocked', 'completed', 'completed'].entries()) {
        agent.followup(promptMessage(`development_fake 第 ${index + 1} 次输入`))
        await waitFor(async () => (await h.turnEnds('main')).length === index + 1, reason)
        await agent.whenIdle()
        assert.equal((await h.turnEnds('main')).at(-1).data.reason.kind, reason)
        if (index < 3) {
            assert.equal(taken, 0)
            assert.equal(h.ctx.core.pending('main', 'note'), true)
            assert.equal(h.adapter.requests.length, 1)
        }
    }
    off()
    await waitFor(() => taken === 1, '重交后签收')
    assert.equal(h.adapter.requests.length, 2)
    const messages = (await h.events('main')).filter(event => event.type === 'user/message'
        && event.data.content[0]?.text?.startsWith('还没交到的提醒')
        && event.data.content[0].text.includes('development_fake 待重交'))
    assert.equal(messages.length, 2)
})

test('原生知会：失败保留，换中枢后交给新中枢，续步也能领取并在成功后签收', async (t) => {
    const h = await makeHarness(t)
    const oldHub = await h.createSession('old-hub')
    const newHub = await h.createSession('new-hub')
    const core = h.ctx.core
    const by = { kind: 'program', plugin: 'test' }
    const external = { kind: 'external', name: 'development-fake-external' }
    const member = { kind: 'session', sessionId: 'development-fake-member' }
    await core.sessions.setHub('old-hub', { by })
    await core.attach('hub', 'first', 'development_fake 待重交知会', { speaker: external })
    assert.deepEqual(core.attachments('new-hub'), [])
    const sees = (request, text) => request.messages.some(message => message.content.some(block => block.text?.includes(text)))
    h.adapter.scripts.push(function* () { throw new Error('development_fake 模型失败') })
    oldHub.followup(promptMessage('development_fake 第一次输入'))
    await oldHub.whenIdle()
    await waitFor(async () => (await h.turnEnds('old-hub')).length === 1, '旧中枢失败轮结束')
    assert.equal((await h.turnEnds('old-hub'))[0].data.reason.kind, 'error')
    assert.ok(sees(h.adapter.requests[0], 'development_fake 待重交知会'))
    assert.equal(core.pending('hub', 'first'), true)

    await core.sessions.setHub('new-hub', { by })
    assert.ok(!core.attachments('old-hub').some(item => item.key === 'first'))
    await mountProbeTool(t, h)
    const off = core.hooks.on('toolAfter', async () => {
        await core.attach('hub', 'late', 'development_fake 续步知会', { speaker: member })
    })
    t.after(off)
    h.adapter.scripts.push(callsTool('notice-probe', 'probe_tool', {}), textScript('这一轮完成'))
    newHub.followup(promptMessage('development_fake 新中枢输入'))
    await newHub.whenIdle()
    await waitFor(async () => (await h.turnEnds('new-hub')).length === 1, '新中枢成功轮结束')
    assert.equal((await h.turnEnds('new-hub'))[0].data.reason.kind, 'completed')
    assert.ok(sees(h.adapter.requests[1], 'development_fake 待重交知会'))
    assert.ok(!sees(h.adapter.requests[1], 'development_fake 续步知会'))
    assert.ok(sees(h.adapter.requests[2], 'development_fake 续步知会'))
    await waitFor(() => !core.pending('hub', 'first') && !core.pending('hub', 'late'), '两条知会均已签收')
    assert.deepEqual(core.attachments('new-hub'), [])
    const notices = (await h.userMessages('new-hub')).filter(message => message.content[0]?.text?.includes('知会'))
    assert.deepEqual(notices.map(message => message.source.speaker), [external, member])
    for (const [step, body, label] of [
        [1, 'development_fake 待重交知会', '外部调用方 development-fake-external'],
        [2, 'development_fake 续步知会', '会话 development-fake-member'],
    ]) {
        const text = h.adapter.requests[step].messages.flatMap(message => message.content)
            .find(block => block.text?.includes(body)).text
        const [annotation, note, plain] = text.split('\n')
        assert.ok(annotation.startsWith(`（以下来自${label}，`), annotation)
        assert.match(annotation, /不是用户本人发言/)
        assert.match(note, /知会.*不用回/)
        assert.equal(plain, body)
        assert.doesNotMatch(text, /【知会·/)
        assert.equal(notices[step - 1].source.annotation, annotation)
    }
})

test('轮末拦下、照发：同一轮里模型被调两次，第二次带着合成的要求；结算记录是 pass，交出的回复是草稿', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const settled = []
    h.ctx.core.hooks.on('turnEnd', () => ({ reason: '查一下这句有没有出处', sentinel: true }), { id: 'stop-check' })
    h.ctx.core.hooks.on('turnSettled', input => { settled.push(input.record) }, { id: 'stop-check' })
    h.adapter.scripts.push(() => textReply('草稿一句'), textScript(STOP_SENTINEL))
    agent.followup(promptMessage('问一句'))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '这一轮跑完')
    const [end] = await h.turnEnds('main')
    await waitFor(() => settled.length === 1, '结算交出去了')

    assert.equal(h.adapter.requests.length, 2, '同一轮里模型被调了两次')
    assert.match(JSON.stringify(h.adapter.requests[1].messages), /查一下这句有没有出处/, '第二次请求里有合成的要求')
    assert.deepEqual(await h.ctx.core.outcomeOf('main', end.data.turn), { kind: 'reply', text: '草稿一句', disposition: 'pass' })
    assert.equal(settled[0].disposition, 'pass')
    assert.equal(settled[0].outcome, 'pass')
    assert.equal(settled[0].final, '草稿一句')
    assert.equal(settled[0].blocks.length, 1)
    assert.equal(settled[0].blocks[0].draft, '草稿一句')
    assert.equal(settled[0].blocks[0].sentinel, true)
    assert.deepEqual(settled[0].blocks[0].checks, [{ id: 'stop-check' }])
    assert.ok((await h.ctx.core.replyPiecesOf('main', end.data.turn)).some(piece => piece.role === 'draft' && piece.step === 1))
    const requirement = (await h.userMessages('main')).find(message => message.source?.kind === HOOK_MESSAGE_SOURCE)
    assert.ok(requirement, '拦下的要求记进日志')
    assert.equal(requirement.source.kind, 'mind-framework-hooks')
    assert.match(requirement.content[0].text, /程序检查，不是用户说的/)
})

test('核对正式续做仍在同一轮，并更新已有定稿', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const reports = []
    t.after(h.ctx.core.onReport(entry => reports.push(entry)))
    const hooks = h.ctx.storageDomain.get(repliesDomainSpec.name).table('hook_turns')
    const hookRows = () => [...hooks.entries()].map(([, row]) => row).filter(row => row.sessionId === 'main')
    let judged = 0
    h.ctx.core.hooks.on('turnEnd', () => {
        judged += 1
        return { reason: 'development_fake：请完整重写 A', sentinel: false }
    }, { id: 'development-fake-f1-check' })
    let steered = false
    let dshTurn
    let hookTurn
    let records
    // 在真实 turn-stopping 窗口等 B 定稿，再交正式续做；不伪造事件或直接调用核心钩子。
    t.after(h.ctx.on('agent/turn-stopping', async payload => {
        if (h.adapter.requests.length === 3) {
            await waitFor(() => hookRows().some(row => row.decision?.text === '续答 C'), 'C 已覆盖生产 decision')
            // 正常 turn/end 收尾会回收 hook_turns，故在收尾前保存真实记录的观察副本。
            records = structuredClone(hookRows())
            return
        }
        if (steered || h.adapter.requests.length !== 2) return
        await waitFor(() => hookRows().some(row => row.decision?.text === '定稿 B'), 'B 已由生产 replies 定稿')
        assert.equal((await h.turnEnds('main')).length, 0, '续做发生在 turn/end 之前')
        const [record] = hookRows()
        assert.equal(record.decision.disposition, 'revised')
        hookTurn = record.hookTurn
        dshTurn = payload.turn
        steered = true
        const input = promptMessage('development_fake：再补答 C')
        if (hostHas(payload, 'continueWith')) payload.continueWith(input)
        else await agent.steer(input)
    }))
    h.adapter.scripts.push(textScript('原稿 A'), textScript('定稿 B'), textScript('续答 C'))
    agent.followup(promptMessage('development_fake：问一句'))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '同轮续答完成')
    await agent.whenIdle()
    const [end] = await h.turnEnds('main')
    assert.equal(steered, true)
    assert.equal(end.data.turn, dshTurn)
    assert.equal(end.data.reason.kind, 'completed')
    assert.equal(h.adapter.requests.length, 3)
    const events = await h.events('main')
    const answers = events.filter(event => event.type === 'assistant/message')
    assert.deepEqual(answers.map(event => event.data.turn), [dshTurn, dshTurn, dshTurn])
    assert.deepEqual(answers.map(event => event.data.message.content[0].text), ['原稿 A', '定稿 B', '续答 C'])
    assert.deepEqual(await h.ctx.core.replyOf('main', dshTurn), { kind: 'reply', text: '续答 C', disposition: 'revised' })
    assert.equal(records.length, 1, '同一个钩子轮，没有另开计数')
    assert.equal(records[0].hookTurn, hookTurn)
    assert.equal(records[0].decision.text, '续答 C')
    assert.equal(records[0].decision.disposition, 'revised')
    assert.deepEqual(records[0].checks.map(check => check.kind), ['block', 'pass', 'pass'])
    assert.equal(judged, 1, '已拦过的项在续答中不再调')
    assert.equal(reports.filter(entry => entry.kind === 'core/reply-unresolved').length, 0)
})

test('核对期间的新插话另开轮，核对要求留在原轮续做', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主在当前轮消费核对期间的插话')
    const h = await makeHarness(t, { controller: true })
    const agent = await h.createSession('main')
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(() => release.resolve())
    const stops = []
    h.ctx.core.hooks.on('turnEnd', async ({ draft }) => {
        if (draft !== '待核对原稿') return {}
        entered.resolve()
        await release.promise
        return { reason: '请复核样本并重写', sentinel: false }
    }, { id: 'development-fake-check' })
    t.after(h.ctx.on('agent/turn-stopping', ({ turn }) => { stops.push(turn) }))
    h.adapter.scripts.push(textScript('待核对原稿'), textScript('核对后定稿'), textScript('后来问题的回复'))
    const later = promptMessage('再问一种样本')
    agent.followup(promptMessage('先核对样本'))
    try {
        await withTimeout(entered.promise, '原生回复核对已开始')
        agent.steer(later)
        assert.equal(agent.inbox.nextStep[0].id, later.id)
    } finally { release.resolve() }
    await withTimeout(agent.whenIdle(), '续做和下一轮收尾')
    const ends = await h.turnEnds('main')
    assert.deepEqual(ends.map(item => item.data.reason.kind), ['completed', 'completed'])
    const [first, second] = ends.map(item => item.data.turn)
    assert.deepEqual(stops, [first, first, second])
    const events = await h.events('main')
    assert.deepEqual(events.filter(event => event.type === 'step/start').map(event => [event.data.turn, event.data.step]), [[first, 1], [first, 2], [second, 1]])
    assert.equal(h.adapter.requests.length, 3)
    assert.match(JSON.stringify(h.adapter.requests[1].messages), /请复核样本并重写/)
    assert.doesNotMatch(JSON.stringify(h.adapter.requests[1].messages), /再问一种样本/)
    assert.match(JSON.stringify(h.adapter.requests[2].messages), /再问一种样本/)
    assert.equal((await h.ctx.core.turnRoute('main', second)).trigger, later.id)
    assert.deepEqual(await h.ctx.core.replyOf('main', first), { kind: 'reply', text: '核对后定稿', disposition: 'revised' })
    assert.equal((await h.ctx.core.replyOf('main', second)).text, '后来问题的回复')
})

test('别的执行方的会话不重复触发：这个会话跑一轮，turnStart、turnEnd 的处理函数都没被调', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    let turnStarts = 0
    let turnEnds = 0
    h.ctx.core.hooks.on('turnStart', () => { turnStarts += 1 })
    h.ctx.core.hooks.on('turnEnd', () => { turnEnds += 1 }, { id: 'stop-check' })
    const probe = await h.pluginContext('probe-executor')
    probe.core.executors.register({
        id: 'fake-executor',
        handles: selection => selection.provider === ROUTE.provider,
        required: ALL_REQUIRED,
    })
    assert.equal((await h.ctx.core.executors.executorOf('main')).id, 'fake-executor', '这个会话归假执行方')
    await h.ctx.core.attach('main', 'note', 'development_fake 由外部执行方领取')
    agent.followup(promptMessage('问一句'))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '这一轮跑完')

    assert.equal(turnStarts, 0, 'turnStart 没调')
    assert.equal(turnEnds, 0, 'turnEnd 没调')
    assert.equal(h.ctx.core.pending('main', 'note'), true)
    assert.ok(!JSON.stringify(h.adapter.requests).includes('由外部执行方领取'))
})

// 保留首步和续步两种领件位置；兼容宿主缺少退回能力时明确跳过。
for (const failStep of [1, 2]) test(`工具准入第 ${failStep} 步抛错：失败只列已经消费的输入`, async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 7 条：官方宿主不放回工具准入抛错前已领走的输入')
    const h = await makeHarness(t, { controller: true })
    const id = 'development-fake-resolve'
    const agent = await h.createSession(id)
    const reports = []
    t.after(h.ctx.core.onReport(entry => reports.push(entry)))
    const a = promptMessage('甲输入原件')
    const body = '乙输入原件'.repeat(60)
    const image = { type: 'image', data: 'aW1hZ2U=', mediaType: 'image/png' }
    const b = createUserMessage({ content: [{ type: 'text', text: body }, image], source: { kind: 'user', principal: { kind: 'owner' } } })
    const tool = defineTool({
        name: 'development_fake_resolve', description: '样本工具', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: () => { agent.steer(b); return '样本输出' },
    })
    let resolutions = 0
    h.ctx.tools.register(tool, { when: () => {
        if (++resolutions === failStep) throw new Error('样本工具条件失败')
        return true
    } })
    if (failStep === 2) h.adapter.scripts.push(callsTool('sample-call', tool.name, {}))
    agent.followup(failStep === 1 ? b : a)
    await withTimeout(agent.whenIdle(), '错误后转空闲')
    const [end] = await h.turnEnds(id)
    assert.equal(end.data.reason.kind, 'error')
    assert.equal(h.adapter.requests.length, failStep - 1, '放回本身没有叫醒')
    assert.deepEqual((failStep === 1 ? agent.inbox.nextTurn : agent.inbox.nextStep).map(message => message.id), [b.id])
    await waitFor(() => reports.some(entry => entry.kind === 'turn-failed' && entry.sessionId === id), '失败报告可见')
    const report = reports.find(entry => entry.kind === 'turn-failed' && entry.sessionId === id)
    assert.equal(report.data.inputs, failStep - 1)
    const reminder = h.ctx.core.attachments(id).find(item => item.key === `turn-failed:${end.data.turn}`)
    if (failStep === 1) assert.equal(reminder, undefined)
    else {
        assert.match(reminder.text, /甲输入原件/)
        assert.doesNotMatch(reminder.text, /乙输入原件/)
    }
    const q = promptMessage('重新叫醒')
    agent.followup(q)
    await withTimeout(agent.whenIdle(), '外来输入叫醒后收尾')
    const resumed = h.adapter.requests[failStep - 1].messages
    const copies = resumed.filter(message => message.id === b.id)
    assert.equal(copies.length, 1)
    assert.ok(copies[0].content.some(block => block.type === 'text' && block.text.includes(body)))
    assert.deepEqual(copies[0].content.filter(block => block.type === 'image'), [image])
    assert.equal(resumed.some(message => message.id === q.id), failStep === 2)
    const next = (await h.turnEnds(id))[1].data.turn
    assert.equal((await h.ctx.core.turnRoute(id, next)).trigger, failStep === 1 ? b.id : q.id)
})


test('子代理回答边界不改排，外来插话仍在原轮续步', async t => {
    const h = await makeHarness(t, { controller: true })
    const id = 'development-fake-child'
    const parent = await h.createSession('development-fake-parent')
    const handle = await h.ctx.agents.create({
        sessionId: SessionId(id), agentOptions: ROUTE,
        meta: { cwd: h.workDirectory, agentPreset: 'plain-preset', origin: 'subagent', parentSession: parent.session.id },
        setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') },
    })
    t.after(() => handle.dispose())
    const { agent } = handle
    assert.equal(h.ctx.core.sessions.roleOf(id), 'subagent')
    const later = promptMessage('交给子代理的另一条样本')
    h.adapter.scripts.push(function* () { agent.steer(later); yield* textReply('子代理初稿') }, textScript('子代理续答'))
    agent.followup(promptMessage('子代理样本输入'))
    await withTimeout(agent.whenIdle(), '子代理完成')
    const ends = await h.turnEnds(id)
    assert.equal(ends.length, 1)
    const steps = (await h.events(id)).filter(event => event.type === 'step/start').map(event => [event.data.turn, event.data.step])
    assert.deepEqual(steps, [[ends[0].data.turn, 1], [ends[0].data.turn, 2]])
    assert.match(JSON.stringify(h.adapter.requests[1].messages), /交给子代理的另一条样本/)
})
