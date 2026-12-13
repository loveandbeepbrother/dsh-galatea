/**
 * 核心：一轮的结果、附提醒、失败的一轮带着的输入。跑在真实的会话与 AgentLoop 上，模型提供方按用例脚本应答。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { ROUTE, createUserMessage, makeHarness, textReply, waitFor } from './harness.mjs'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { createAttachments } from '../core/attach.js'
import { ATTACHMENT_MESSAGE_SOURCE } from '../core/classify.js'
import { createProvenance } from '../core/provenance.js'
import { defaultReply, endReasonOf, finalText, turnReply } from '../core/outcome.js'
import { HOOK_MESSAGE_SOURCE } from '../core/hooks.js'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })
const { resolve } = createProvenance({ readEvents: async () => [] })

const requeued = (turn = 1, messageIds = ['development_fake-a']) => ({ turn, step: 1, kind: 'durably-requeued', messageIds })
test('development_fake 非法声明、集合不全、额外 claimed 不免报；数组快照及幂等', async () => {
    for (const declaration of [null, {}, requeued(0), { ...requeued(), step: 2 }, { ...requeued(), kind: 'blocked' }, requeued(1, []), requeued(1, ['']), requeued(1, ['a', 'a']), requeued(1, [1])]) {
        const { attachments } = makeHeldAttachments()
        assert.throws(() => attachments.noteRequeued('main', declaration), TypeError)
    }
    for (const ids of [['development_fake-b'], ['development_fake-a', 'development_fake-b']]) {
        const { attachments, turnStart, turnEnd, failureStore, reports } = makeHeldAttachments()
        turnStart(1)
        attachments.noteClaimed('main', 1, promptMessage('development_fake 输入'))
        attachments.noteRequeued('main', requeued(1, ids))
        await turnEnd(1, 'blocked')
        assert.equal(failureStore.size, 1)
        assert.equal(reports.filter(x => x.kind === 'turn-failed').length, 1)
    }
    const { attachments, turnStart, turnEnd, failureStore } = makeHeldAttachments()
    turnStart(1)
    const message = { ...promptMessage('development_fake 输入'), id: 'development_fake-a' }
    attachments.noteClaimed('main', 1, message)
    const ids = [message.id]
    attachments.noteRequeued('main', requeued(1, ids))
    attachments.noteRequeued('main', requeued())
    assert.throws(() => attachments.noteRequeued('main', requeued(1, ['development_fake-other'])), TypeError)
    ids.push('development_fake-mutation')
    await turnEnd(1, 'blocked')
    assert.equal(failureStore.size, 0)
    turnStart(2)
    attachments.noteClaimed('main', 2, message)
    attachments.noteRequeued('main', requeued(2))
    attachments.noteClaimed('main', 2, { ...message, id: 'development_fake-extra' })
    await turnEnd(2, 'blocked')
    assert.equal(failureStore.size, 1)
})

test('development_fake 保护性回归：已声明但 error/interrupted 三处照报且保留输入', async () => {
    for (const kind of ['error', 'interrupted']) {
        const { attachments, turnStart, turnEnd, failureStore, reports } = makeHeldAttachments()
        turnStart(1)
        attachments.noteClaimed('main', 1, { ...promptMessage('development_fake 原输入摘要'), id: 'development_fake-a' })
        attachments.noteRequeued('main', requeued())
        await turnEnd(1, kind)
        assert.equal(failureStore.size, 1)
        assert.equal([...failureStore.values()][0].code, kind === 'error' ? 'TEST' : 'INTERRUPTED')
        assert.equal(reports.find(x => x.kind === 'turn-failed').detail.data.inputs, 1)
        assert.match(attachments.list('main')[0].text, /development_fake 原输入摘要/)
    }
})

test('development_fake 失败轮摘要按统一出处区分未盖章本人和旧缓存', async () => {
    const { attachments, turnStart, turnEnd } = makeHeldAttachments()
    turnStart(1)
    attachments.noteClaimed('main', 1, {
        ...promptMessage('未盖章输入'), id: 'development_fake-owner',
        source: { kind: 'user', principal: { kind: 'owner' } },
    })
    attachments.noteClaimed('main', 1, {
        ...promptMessage('旧缓存输入'), id: 'development_fake-cached',
        source: { kind: 'user', speaker: { kind: 'user' } },
    })
    await turnEnd(1, 'error')
    const [{ text }] = attachments.list('main')
    assert.match(text, /· 用户本人：未盖章输入/)
    assert.match(text, /· user：旧缓存输入/)
})

test('development_fake 免报不消费附提醒；声明按会话轮次清理', async () => {
    const { attachments, turnStart, turnEnd, failureStore } = makeHeldAttachments()
    let taken = 0
    turnStart(1)
    await attachments.attach('main', 'development_fake-note', 'development_fake 待交提醒', { onTaken: () => taken++ })
    attachments.list('main', { delivering: true })
    const message = { ...promptMessage('development_fake 输入'), id: 'development_fake-a' }
    attachments.noteClaimed('main', 1, message)
    attachments.noteRequeued('main', requeued())
    await turnEnd(1, 'blocked')
    assert.equal(taken, 0)
    assert.equal(attachments.pending('main', 'development_fake-note'), true)
    turnStart(2)
    attachments.noteClaimed('main', 2, message)
    attachments.noteRequeued('main', requeued(2))
    await turnEnd(1, 'blocked') // 迟到旧轮不能清新轮。
    await turnEnd(2, 'blocked')
    assert.equal(failureStore.size, 1, '只保守记录无声明的旧轮')
    turnStart(3)
    attachments.noteRequeued('main', requeued(3))
    turnStart(4)
    attachments.noteClaimed('main', 4, message)
    await turnEnd(4, 'blocked')
    assert.equal(failureStore.size, 2)
    attachments.noteTurnStart('other', 1)
    attachments.noteClaimed('other', 1, message)
    attachments.noteRequeued('other', requeued())
    attachments.forgetRequeued('main')
    await attachments.noteTurnEnd('other', turnEndEvent(1, 'blocked'))
    assert.equal(failureStore.size, 2, '清另一会话不影响当前声明')
    turnStart(5)
    attachments.noteClaimed('main', 5, message)
    attachments.noteRequeued('main', requeued(5))
    attachments.forgetRequeued('main')
    await turnEnd(5, 'blocked')
    assert.equal(failureStore.size, 3)
})
const turnEndEvent = (turn, kind) => ({ data: { turn, reason: { kind } } })

test('development_fake 核心门面拒绝跨会话/跨轮声明，prepend 时 step 0 可声明', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('development_fake-facade')
    const id = String(agent.session.id)
    const listener = await h.pluginContext('development_fake-requeue-producer')
    listener.on('agent/pre-step', payload => {
        assert.equal(h.ctx.core.turns.open(id).step, 0)
        const declaration = requeued(payload.turn, payload.messages.map(x => String(x.id)))
        assert.throws(() => h.ctx.core.turns.noteRequeued('other', declaration), TypeError)
        assert.throws(() => h.ctx.core.turns.noteRequeued(id, { ...declaration, turn: payload.turn + 1 }), TypeError)
        h.ctx.core.turns.noteRequeued(id, declaration)
        return { kind: 'reject' }
    }, { prepend: true })
    const end = await runTurn(h, agent, 'development_fake 输入')
    assert.equal(end.data.reason.kind, 'blocked')
    assert.equal(h.ctx.core.attachments(id).length, 0)
    assert.throws(() => h.ctx.core.turns.noteRequeued(id, requeued()), TypeError)
})

function promptMessage(text) {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', principal: { kind: 'owner' } } })
}

/** 一次立刻失败、不可重试的模型请求（上游把非模型错误压成 UNKNOWN）。 */
function* failingReply() {
    throw new Error('模型那边坏了')
}

async function runTurn(h, agent, text, script) {
    if (script !== undefined) h.adapter.scripts.push(script)
    const before = (await h.turnEnds(String(agent.session.id))).length
    agent.followup(promptMessage(text))
    await waitFor(async () => (await h.turnEnds(String(agent.session.id))).length === before + 1, `第 ${before + 1} 轮`)
    return (await h.turnEnds(String(agent.session.id))).at(-1)
}

/* ------------------------------------------------------------------ 一轮的结果 */

test('outcomeOf：最终文字恰好是标记串才算不发或等待，正文里提到不算', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const reply = await runTurn(h, agent, '一', () => textReply('好的，马上办'))
    const silent = await runTurn(h, agent, '二', () => textReply(' [不发] '))
    const wait = await runTurn(h, agent, '三', () => textReply('【等待】'))
    const mention = await runTurn(h, agent, '四', () => textReply('这一轮我不写 [不发]，照常回'))
    assert.deepEqual(await h.ctx.core.outcomeOf('main', reply.data.turn), { kind: 'reply', text: '好的，马上办' })
    assert.deepEqual(await h.ctx.core.outcomeOf('main', silent.data.turn), { kind: 'silent' })
    assert.deepEqual(await h.ctx.core.outcomeOf('main', wait.data.turn), { kind: 'wait' })
    assert.equal((await h.ctx.core.outcomeOf('main', mention.data.turn)).kind, 'reply')
    assert.deepEqual(await h.ctx.core.outcomeOf('main', 99), { kind: 'open' }, '没有这一轮：还没结束')
})

test('钩子拦一次、续做不调工具：最终文字只有续做那一段（执行方把边界之间的文字各交成一块），出口只发它', () => {
    // Claude Code 的一轮：工具在它那边跑，日志里只有文字块；被钩子拦下的那段和续做写的那段各是一块。
    const message = { content: [{ type: 'text', text: '我先查一下。' }, { type: 'text', text: '服务这就重启。' }, { type: 'text', text: '服务已经交给维护的人去重启了。' }] }
    assert.equal(finalText(message), '服务已经交给维护的人去重启了。')
    // 渠道发没有渠道输入的一轮按 outcomeOf（同一个函数）。
    const events = [
        { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
        { type: 'assistant/message', seq: 2, time: 2, data: { turn: 1, step: 1, message } },
        { type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    assert.deepEqual(defaultReply(events, 1), { kind: 'reply', text: '服务已经交给维护的人去重启了。' }, '出口按 outcomeOf 发，只有续做那一段')
    assert.equal(finalText({ content: [{ type: 'text', text: '收尾' }, { type: 'text', text: '  ' }] }), '收尾', '空白块不算一段')
})

test('消费步骤只凭执行方身份排除；真正空回答仍覆盖，不改最后一段合同', () => {
    const message = (step, text) => ({ type: 'assistant/message', data: { turn: 1, step, message: { content: [{ type: 'text', text }] } } })
    const end = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
    const pieces = [{ step: 3, piece: 0, role: 'input-consumed', hookTurn: null }]
    const events = [message(1, '第一段'), message(2, '最后的回答'), message(3, ''), end]
    assert.deepEqual(defaultReply(events, 1), { kind: 'silent' }, '没声明时不猜空消息的含义')
    assert.deepEqual(defaultReply(events, 1, { pieces }), { kind: 'reply', text: '最后的回答' })
    assert.deepEqual(defaultReply([message(1, '前文'), message(2, ''), message(3, ''), end], 1, { pieces }), { kind: 'silent' }, '只跳过消费步骤，不能退回最后非空文字')
    assert.deepEqual(defaultReply([message(1, '前文'), message(2, '[不发]'), message(3, ''), end], 1, { pieces }), { kind: 'silent' })
    assert.deepEqual(defaultReply([message(1, '前文'), message(2, '[等待]'), message(3, ''), end], 1, { pieces }), { kind: 'wait' })
})

test('空内容只有声明为整步消费才不覆盖已有回答', () => {
    const events = [
        { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '最后的回答' }] } } },
        { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const pieces = [{ step: 2, piece: null, role: 'input-consumed', hookTurn: null }]
    assert.deepEqual(defaultReply(events, 1, { pieces }), { kind: 'reply', text: '最后的回答' })
    assert.deepEqual(defaultReply(events, 1), { kind: 'silent' })
})

test('最终文字取最后一次工具调用之后的那一段；以工具收尾、后面没有文字的判成不发；半截的回复不算', () => {
    assert.equal(finalText({ content: [{ type: 'text', text: '先说一句' }, { type: 'tool-call', id: 'c', name: 'x', arguments: '{}' }, { type: 'text', text: '收尾' }] }), '收尾')
    const events = [
        { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
        { type: 'assistant/message', seq: 2, time: 2, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '先说' }, { type: 'tool-call', id: 'c', name: 'exit_plan', arguments: '{}' }] } } },
        { type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 4, time: 4, data: { turn: 2 } },
        { type: 'assistant/message', seq: 5, time: 5, data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '完整的' }] } } },
        { type: 'assistant/message', seq: 6, time: 6, data: { turn: 2, step: 2, interrupted: true, message: { content: [{ type: 'text', text: '半截' }] } } },
        { type: 'turn/end', seq: 7, time: 7, data: { turn: 2, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 8, time: 8, data: { turn: 3 } },
        { type: 'turn/end', seq: 9, time: 9, data: { turn: 3, reason: { kind: 'interrupted' } } },
        { type: 'turn/start', seq: 10, time: 10, data: { turn: 4 } },
        { type: 'assistant/message', seq: 11, time: 11, data: { turn: 4, step: 1, message: { content: [{ type: 'text', text: '写到一半' }] } } },
        { type: 'turn/end', seq: 12, time: 12, data: { turn: 4, reason: { kind: 'max-tokens' } } },
    ]
    assert.deepEqual(defaultReply(events, 1), { kind: 'silent' })
    assert.deepEqual(defaultReply(events, 2), { kind: 'reply', text: '完整的' })
    assert.deepEqual(defaultReply(events, 3), { kind: 'unavailable', cause: 'interrupted' }, '强杀后补上的轮取不到回复，保留结束原因')
    assert.deepEqual(defaultReply(events, 4), { kind: 'reply', text: '写到一半', truncated: true }, '到了输出上限照常判，带上截断')
})

/* ------------------------------------------------------------------ 回复取法：被核对拦过 */

const turnStart = turn => ({ type: 'turn/start', data: { turn } })
const said = (turn, text, extra = {}) => ({ type: 'assistant/message', data: { turn, step: 1, message: { content: [{ type: 'text', text }] }, ...extra } })
const asked = text => ({ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const hookAsked = () => ({ type: 'user/message', data: { role: 'user', source: { kind: HOOK_MESSAGE_SOURCE }, content: [{ type: 'text', text: '先把程序检查指出的处理完' }] } })
const turnEnd = (turn, kind = 'completed') => ({ type: 'turn/end', data: { turn, reason: { kind } } })

test('默认回复：按轮结束状态、最后文字和标记交完整结果', () => {
    const open = [turnStart(1), said(1, '仍在生成')]
    const interrupted = [turnStart(2), turnEnd(2, 'interrupted')]
    const error = [turnStart(3), turnEnd(3, 'error')]
    const ordinary = [turnStart(4), said(4, '  普通正文  '), turnEnd(4)]
    const silent = [turnStart(5), said(5, '[不发]'), turnEnd(5)]
    const wait = [turnStart(6), said(6, '【等待】'), turnEnd(6)]
    const toolOnly = [turnStart(7), {
        type: 'assistant/message',
        data: { turn: 7, step: 1, message: { content: [{ type: 'tool-call', id: 'c', name: 'x', arguments: '{}' }] } },
    }, turnEnd(7)]
    const truncated = [turnStart(8), said(8, '写到一半'), turnEnd(8, 'max-tokens')]
    const checked = [turnStart(9), said(9, '被拦下的草稿'), hookAsked(), said(9, '[照发]'), turnEnd(9)]

    assert.deepEqual(defaultReply(open, 1), { kind: 'open' })
    assert.deepEqual(defaultReply(interrupted, 2), { kind: 'unavailable', cause: 'interrupted' })
    assert.deepEqual(defaultReply(error, 3), { kind: 'unavailable', cause: 'error' })
    assert.deepEqual(defaultReply(ordinary, 4), { kind: 'reply', text: '普通正文' })
    assert.deepEqual(defaultReply(silent, 5), { kind: 'silent' })
    assert.deepEqual(defaultReply(wait, 6), { kind: 'wait' })
    assert.deepEqual(defaultReply(toolOnly, 7), { kind: 'silent' })
    assert.deepEqual(defaultReply(truncated, 8), { kind: 'reply', text: '写到一半', truncated: true })
    assert.deepEqual(defaultReply(checked, 9), { kind: 'reply', text: '被拦下的草稿' })
    assert.equal(endReasonOf(open, 1), null)
    assert.equal(endReasonOf(ordinary, 4), 'completed')
})

test('turnReply：拦下以后什么都没写，照样交回草稿', () => {
    const nothing = [turnStart(1), said(1, '  草稿  '), hookAsked(), turnEnd(1)]
    assert.deepEqual(turnReply(nothing, 1), { text: '  草稿  ', final: '', drafts: ['  草稿  '] }, '拦下后再没有模型回复；交回的字符串不 trim')
    assert.deepEqual(defaultReply(nothing, 1), { kind: 'reply', text: '草稿' }, '判的时候才 trim')

    const blank = [turnStart(1), said(1, '草稿'), hookAsked(), said(1, '   '), turnEnd(1)]
    assert.equal(turnReply(blank, 1).text, '草稿', '只写空白也算没写')
    assert.deepEqual(defaultReply(blank, 1), { kind: 'reply', text: '草稿' })
})

test('turnReply：拦下以后先说一句再调工具，工具跑完只写照发标记，交回草稿（渠道按同一段取）', () => {
    const events = [
        turnStart(1), said(1, '草稿'), hookAsked(),
        { type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '我先查一下。' }, { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{}' }] } } },
        { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'call-1' } } },
        said(1, '[照发]'), turnEnd(1),
    ]
    assert.deepEqual(turnReply(events, 1), { text: '草稿', final: '[照发]', drafts: ['草稿'] }, '工具收尾的那条最终文字是空串')
    assert.deepEqual(defaultReply(events, 1), { kind: 'reply', text: '草稿' }, '手机上收到草稿，不是"我先查一下。"')
})

test('turnReply：拦两次时两次的草稿都在；照发时交回第二次的草稿', () => {
    const events = [turnStart(1), said(1, '第一次的草稿'), hookAsked(), said(1, '第二次的草稿'), hookAsked(), said(1, '[照发]'), turnEnd(1)]
    assert.deepEqual(turnReply(events, 1), { text: '第二次的草稿', final: '[照发]', drafts: ['第一次的草稿', '第二次的草稿'] })
    assert.deepEqual(defaultReply(events, 1), { kind: 'reply', text: '第二次的草稿' })
})

test('turnReply：不是核对拦下的 user/message（轮中插话）不算拦下', () => {
    const events = [turnStart(1), said(1, '草稿'), asked('再补一句'), said(1, '[照发]'), turnEnd(1)]
    assert.deepEqual(turnReply(events, 1), { text: '[照发]', final: '[照发]', drafts: [] })
})

test('turnReply：只看这一轮的事件，前一轮的拦下消息和回复不混进来', () => {
    const events = [
        turnStart(1), said(1, '前一轮的草稿'), hookAsked(), said(1, '[照发]'), turnEnd(1),
        turnStart(2), said(2, '这一轮的草稿'), said(2, '这一轮的最后一句'), turnEnd(2),
    ]
    assert.deepEqual(turnReply(events, 2), { text: '这一轮的最后一句', final: '这一轮的最后一句', drafts: [] })
    assert.deepEqual(turnReply(events, 1), { text: '前一轮的草稿', final: '[照发]', drafts: ['前一轮的草稿'] })
    assert.deepEqual(turnReply([turnStart(3), said(3, '还在跑'), hookAsked()], 3), { text: '还在跑', final: '', drafts: ['还在跑'] }, '没有 turn/end 时按到日志末尾算')
})

/* ------------------------------------------------------------------ 附提醒 */

test('附提醒：轮开始以后才附上，但执行方是之后才取的（这一轮排在交接整理后面）：模型收到了，这一轮结束就算交到，不再交第二遍', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    let handed = null
    h.adapter.scripts.push(async function* later() {
        await h.ctx.core.attach('main', 'tidy', '整理结果')
        handed = h.ctx.core.attachments('main', { delivering: true }).map(item => item.key)
        yield* textReply('ok')
    })
    await runTurn(h, agent, '一')
    assert.deepEqual(handed, ['tidy'])
    await waitFor(() => !h.ctx.core.pending('main', 'tidy'), '这一轮结束就撤掉')

    // 只是看一眼（不是执行方要交）的不算。
    h.adapter.scripts.push(async function* peek() {
        await h.ctx.core.attach('main', 'peek', '中途附上的')
        h.ctx.core.attachments('main')
        yield* textReply('ok')
    })
    await runTurn(h, agent, '二')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(h.ctx.core.pending('main', 'peek'), true)
})

test('附提醒：执行方取走旧正文以后，同一个键在这一轮里又附了新正文：新的没交到，这一轮结束不撤，留给下一轮', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    await h.ctx.core.attach('main', 'note', '旧的说明')
    h.adapter.scripts.push(async function* replaced() {
        h.ctx.core.attachments('main', { delivering: true })
        await h.ctx.core.attach('main', 'note', '新的说明')
        yield* textReply('ok')
    })
    await runTurn(h, agent, '一')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(h.ctx.core.attachments('main').map(item => item.text), ['新的说明'])
})

test('附提醒：这一轮成功结束、模型跑过才撤掉并回调；这一轮开始以后才附的留给下一轮；重启不丢', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const taken = []
    await h.ctx.core.attach('main', 'usage', '用量提醒：五小时窗口已用 80%', { onTaken: () => taken.push('usage') })
    assert.equal(h.ctx.core.pending('main', 'usage'), true)
    assert.deepEqual(h.ctx.core.attachments('main').map(item => item.key), ['usage'])

    // 这一轮跑的时候再附一条：它不算这一轮交到的。
    h.adapter.scripts.push(function* late() {
        h.ctx.core.attach('main', 'late', '这一轮中途才附上的')
        yield* textReply('ok')
    })
    await runTurn(h, agent, '一')
    await waitFor(() => taken.length > 0, '交到以后调用 onTaken')
    assert.deepEqual(taken, ['usage'])
    assert.equal(h.ctx.core.pending('main', 'usage'), false, '交到以后撤掉')
    assert.equal(h.ctx.core.pending('main', 'late'), true, '中途附上的留到下一轮')

    // 失败的一轮不算交到。
    await runTurn(h, agent, '二', failingReply)
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(h.ctx.core.pending('main', 'late'), true, '失败了留着')

    // 重启核心：提醒存在核心自己的存储里。
    await h.unmountCore()
    await h.mountCore()
    assert.equal(h.ctx.core.pending('main', 'late'), true)
    await h.ctx.core.detach('main', 'late')
    assert.equal(h.ctx.core.pending('main', 'late'), false)
})

/* ------------------------------------------------------------------ 附提醒的现算 */

/** 附提醒现算测试用的内存存储域和异常收集。 */
function makeAttachments() {
    const tables = new Map()
    const tableOf = (name) => {
        if (!tables.has(name)) {
            const stored = new Map()
            tables.set(name, {
                get: id => stored.get(id),
                put: async (id, value) => { stored.set(id, value) },
                delete: async (id) => { stored.delete(id) },
                entries: () => stored.entries(),
            })
        }
        return tables.get(name)
    }
    let tick = 1000
    const reports = []
    const attachments = createAttachments({ table: tableOf }, {
        resolve,
        readEvents: async () => [],
        report: (kind, detail) => reports.push({ kind, ...detail }),
        now: () => tick++,
    })
    return { attachments, reports }
}

/**
 * 像真存储域一样写完才改内存的假存储域：`hold()` 以后的写入挂住，交回 `{ pass, fail }` 逐个放行或弄失败。
 * 轮末撤除用的事件：第 1 轮在 1500 开始、模型跑过。
 */
function makeHeldAttachments() {
    const stored = new Map()
    const failureStore = new Map()
    const held = []
    let holding = false
    const settle = (apply) => {
        if (!holding) { apply(); return Promise.resolve() }
        return new Promise((resolve, reject) => held.push({ pass: () => { apply(); resolve() }, fail: () => reject(new Error('写盘失败')) }))
    }
    const attachmentTable = {
        get: id => stored.get(id),
        put: (id, value) => settle(() => stored.set(id, value)),
        delete: id => settle(() => stored.delete(id)),
        entries: () => stored.entries(),
    }
    const failureTable = {
        get: id => failureStore.get(id),
        put: (id, value) => settle(() => failureStore.set(id, value)),
        delete: id => settle(() => failureStore.delete(id)),
        entries: () => failureStore.entries(),
    }
    let tick = 1000
    const events = []
    const reports = []
    const attachments = createAttachments({ table: name => name === 'attachments' ? attachmentTable : failureTable }, {
        resolve,
        readEvents: async () => events,
        report: (kind, detail) => reports.push({ kind, detail }),
        now: () => tick++,
    })
    const turnStart = turn => {
        attachments.noteTurnStart('main', turn)
        events.push({ type: 'turn/start', seq: events.length + 1, time: 1500 + turn, data: { turn } })
        events.push({ type: 'assistant/message', seq: events.length + 1, time: 1600 + turn, data: { turn, content: [] } })
    }
    const turnEnd = (turn = 1, kind = 'completed') => attachments.noteTurnEnd('main', {
        time: 1700 + turn,
        data: { turn, reason: kind === 'error' ? { kind, error: { code: 'TEST' } } : { kind } },
    })
    return {
        attachments, held, hold: (on = true) => { holding = on }, setTick: value => { tick = value },
        turnStart, turnEnd, stored, failureStore, events, reports,
    }
}

test('原生附提醒：入列后没有完整的模型产出，保留到下一轮', async () => {
    const { attachments, events, turnStart, turnEnd } = makeHeldAttachments()
    const delivered = []
    let taken = 0
    await attachments.attach('main', 'note', '原生提醒', { onTaken: () => { taken += 1 } })
    for (const [index, reason] of ['completed', 'max-tokens', 'aborted'].entries()) {
        const turn = index + 1
        turnStart(turn)
        events.at(-1).data.interrupted = true
        attachments.deliverNative('main', turn, texts => delivered.push(texts))
        await turnEnd(turn, reason)
        assert.equal(attachments.pending('main', 'note'), true)
        assert.equal(taken, 0)
    }
    turnStart(4)
    attachments.deliverNative('main', 4, texts => delivered.push(texts))
    await turnEnd(4)
    assert.deepEqual(delivered, Array.from({ length: 4 }, () => ['原生提醒']))
    assert.equal(attachments.pending('main', 'note'), false)
    assert.equal(taken, 1)
})

test('development_fake interrupted 恢复的失败提醒只含真实输入，不含核心控制信号', async () => {
    const { attachments, events, turnStart } = makeHeldAttachments()
    turnStart(1)
    events.push({ type: 'user/message', seq: 3, time: 1601, data: { content: [{ type: 'text', text: 'development_fake 真实输入' }], source: { kind: 'user' } } })
    events.push({ type: 'user/message', seq: 4, time: 1602, data: { content: [{ type: 'text', text: 'development_fake 控制信号' }], source: { kind: 'turn-gate' } } })
    events.push({ type: 'turn/end', seq: 5, time: 1701, data: { turn: 1, reason: { kind: 'interrupted' } } })
    await attachments.noteResumed('main')
    const notice = attachments.list('main').find(x => x.key === 'turn-failed:1').text
    assert.match(notice, /development_fake 真实输入/)
    assert.doesNotMatch(notice, /development_fake 控制信号/)
})

test('附提醒：失败提醒写入失败时不记录已处理，恢复后会重试附上', async () => {
    const { attachments, held, hold, turnStart, failureStore, events } = makeHeldAttachments()
    turnStart(1)
    events.push({ type: 'user/message', seq: 3, time: 1601, data: { content: [{ type: 'text', text: 'main' }], source: { kind: 'user' } } })
    events.push({ type: 'turn/end', seq: 4, time: 1701, data: { turn: 1, reason: { kind: 'interrupted' } } })
    hold()
    const resuming = attachments.noteResumed('main')
    await waitFor(() => held.length === 1, '失败提醒写入挂住')
    held.shift().fail()
    await assert.rejects(resuming)
    assert.equal(failureStore.size, 0)
    hold(false)
    await attachments.noteResumed('main')
    assert.equal(failureStore.size, 1)
    assert.equal(attachments.pending('main', 'turn-failed:1'), true)
})

test('附提醒：实时失败的一轮附失败提醒写失败时照实报出，再处理这一轮还拿得到领走的输入', async () => {
    const { attachments, held, hold, turnStart, turnEnd, failureStore, reports } = makeHeldAttachments()
    turnStart(1)
    attachments.noteClaimed('main', 1, { id: 'm-1', content: [{ type: 'text', text: '帮我看一下' }], source: { kind: 'user' } })
    hold()
    const ending = turnEnd(1, 'error')
    await waitFor(() => held.length === 1, '失败提醒写入挂住')
    held.shift().fail()
    await ending
    assert.equal(failureStore.size, 0)
    const lost = reports.find(item => item.kind === 'turn-failed-unrecorded')
    assert.equal(lost?.detail.data.inputs, 1)
    assert.equal(lost?.detail.data.attached, false)
    hold(false)
    await turnEnd(1, 'error')
    assert.equal(failureStore.size, 1)
    assert.equal(attachments.pending('main', 'turn-failed:1'), true)
    assert.match(attachments.list('main')[0].text, /帮我看一下/)
})

test('附提醒现算：登记了前缀的提醒 refresh 后是新正文，at 不变', async () => {
    const { attachments } = makeAttachments()
    await attachments.attach('main', 'handoff:1', '原来的正文')
    const before = attachments.list('main')[0]
    attachments.registerRefresher('handoff', async (sessionId, key) => `现算的正文（${key}）`)
    await attachments.refresh('main')
    const [item] = attachments.list('main')
    assert.equal(item.text, '现算的正文（handoff:1）')
    assert.equal(item.at, before.at)
})

test('附提醒现算：refresh 抛错或超时保持原文，报 core/attach-refresh-failed', async () => {
    const { attachments, reports } = makeAttachments()
    await attachments.attach('main', 'bad:1', '坏掉的原文')
    await attachments.attach('main', 'slow:1', '慢的原文')
    attachments.registerRefresher('bad', async () => { throw new Error('解析失败') })
    attachments.registerRefresher('slow', async () => new Promise(resolve => setTimeout(() => resolve('迟到'), 200)))
    await attachments.refresh('main', { timeoutMs: 20 })
    const list = attachments.list('main')
    assert.equal(list.find(item => item.key === 'bad:1').text, '坏掉的原文')
    assert.equal(list.find(item => item.key === 'slow:1').text, '慢的原文')
    const failed = reports.filter(entry => entry.kind === 'core/attach-refresh-failed')
    assert.equal(failed.length, 2)
    assert.match(failed.find(entry => entry.text.includes('bad:1')).text, /解析失败/)
    assert.match(failed.find(entry => entry.text.includes('slow:1')).text, /超过 20 毫秒没有结果/)
})

test('附提醒现算：经 Core 登记与刷新（refreshAttached 交回注销函数）', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('main')
    await h.ctx.core.attach('main', 'handoff:1', '原文')
    const off = h.ctx.core.refreshAttached('handoff', async (sessionId) => `现算（${sessionId}）`)
    assert.equal(typeof off, 'function')
    await h.ctx.core.refreshAttachments('main')
    assert.equal(h.ctx.core.attachments('main')[0].text, '现算（main）')
    off()
    await h.ctx.core.attach('main', 'handoff:2', '又一条')
    await h.ctx.core.refreshAttachments('main')
    assert.equal(h.ctx.core.attachments('main').find(item => item.key === 'handoff:2').text, '又一条')
})

/* ------------------------------------------------------------------ 失败的一轮带着的输入 */

test('一轮出错：领走的输入记成未得到回应，附给下一轮，报 turn-failed；不重发', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    await h.ctx.core.deliver('main', { key: 'remind', text: '到点了：给林舟发周报', source: { kind: 'schedule' }, speaker: BY, wake: 'none' })
    const failed = await runTurn(h, agent, '帮我看看昨天的记录', failingReply)
    const key = `turn-failed:${failed.data.turn}`
    await waitFor(() => h.ctx.core.pending('main', key), '附给下一轮')
    await waitFor(() => reports.some(entry => entry.kind === 'turn-failed'), '报 turn-failed')

    const [notice] = h.ctx.core.attachments('main').filter(item => item.key === key)
    const code = failed.data.reason.error.code
    const why = failed.data.reason.error.message
    assert.ok(typeof why === 'string' && why !== '')
    assert.ok(notice.text.includes(`第 ${failed.data.turn} 轮）以错误 ${code}（`), '轮次和错误码取 turn/end 里的')
    assert.ok(notice.text.includes(why), '错误原文取 turn/end 里的')
    assert.match(notice.text, /可能已经部分执行/)
    assert.match(notice.text, /schedule：到点了：给林舟发周报/, '程序放进来的输入也在里面')
    assert.match(notice.text, /用户本人：帮我看看昨天的记录/)
    const [report] = reports.filter(entry => entry.kind === 'turn-failed')
    assert.deepEqual(report.data, { turn: failed.data.turn, code, inputs: 2 })
    assert.ok(report.text.includes(`以 ${code}（`), 'turn-failed 的说明也带错误码')
    assert.ok(report.text.includes(why), 'turn-failed 的说明也带错误原文')
    assert.equal((await h.turnEnds('main')).length, 1, '不自动重发、不开新的一轮')

    // 下一轮成功跑完，这条说明就算交到了。
    await runTurn(h, agent, '再来')
    await waitFor(() => !h.ctx.core.pending('main', key), '下一轮交到以后撤掉')
})

test('准入拒绝后忘掉本轮领取：blocked 不附提醒不记失败，其他 blocked 和后续失败照常处理', async () => {
    const { attachments, reports } = makeAttachments()
    attachments.noteClaimed('main', 1, { id: 'm1', content: [{ type: 'text', text: '第一条' }] })
    attachments.noteClaimed('main', 1, { id: 'm2', content: [{ type: 'text', text: '第二条' }] })
    attachments.forgetClaimed('main', 1)
    attachments.noteClaimed('main', 1, { id: 'late', content: [{ type: 'text', text: '迟到的领取' }] })
    attachments.noteStamped('main', 1, [{ id: 'late', content: [{ type: 'text', text: '盖过出处' }] }])
    await attachments.noteTurnEnd('main', { data: { turn: 1, reason: { kind: 'blocked' } } })
    assert.deepEqual(attachments.list('main'), [], '被拒轮不附提醒')
    assert.equal(reports.some(item => item.kind === 'turn-failed'), false, '被拒轮不报告失败')
    assert.equal(attachments.pending('main', 'turn-failed:1'), false, '被拒轮不写失败记录')

    attachments.noteClaimed('main', 2, { id: 'm3', content: [{ type: 'text', text: '普通 blocked 输入' }] })
    await attachments.noteTurnEnd('main', { data: { turn: 2, reason: { kind: 'blocked' } } })
    assert.equal(attachments.pending('main', 'turn-failed:2'), true, '普通 blocked 仍附提醒')
    assert.equal(reports.filter(item => item.kind === 'turn-failed').length, 1, '普通 blocked 仍记失败')

    attachments.noteClaimed('main', 3, { id: 'm4', content: [{ type: 'text', text: '后一轮输入' }] })
    await attachments.noteTurnEnd('main', { data: { turn: 3, reason: { kind: 'error', error: { code: 'TEST' } } } })
    assert.equal(attachments.pending('main', 'turn-failed:3'), true, '前一轮的记号不影响后续失败轮')
    assert.equal(reports.filter(item => item.kind === 'turn-failed').length, 2)
})

test('Host 被强杀的那一轮：恢复时最后一轮是 interrupted、没处理过的，按失败的一轮处理一次', async () => {
    const tables = new Map()
    const tableOf = (name) => {
        if (!tables.has(name)) {
            const stored = new Map()
            tables.set(name, { get: id => stored.get(id), put: async (id, value) => { stored.set(id, value) }, delete: async (id) => { stored.delete(id) }, entries: () => stored.entries() })
        }
        return tables.get(name)
    }
    const domain = { table: tableOf }
    const reports = []
    const events = [
        { type: 'turn/start', seq: 1, time: 1000, data: { turn: 4 } },
        { type: 'user/message', seq: 2, time: 1001, data: { id: 'm1', role: 'user', content: [{ type: 'text', text: '强杀前的那条' }], source: { kind: 'assistant-task' } } },
        { type: 'user/message', seq: 3, time: 1002, data: { id: 'm2', role: 'user', content: [{ type: 'text', text: '原生提醒' }], source: { kind: ATTACHMENT_MESSAGE_SOURCE } } },
        { type: 'turn/end', seq: 4, time: 1003, data: { turn: 4, reason: { kind: 'interrupted' } } },
    ]
    const attachments = createAttachments(domain, { resolve, readEvents: async () => events, report: (kind, detail) => reports.push({ kind, ...detail }), now: () => 2000 })
    await attachments.attach('main', 'reminder', '原生提醒')
    const restarted = createAttachments(domain, { resolve, readEvents: async () => events, report: (kind, detail) => reports.push({ kind, ...detail }), now: () => 2000 })
    await restarted.noteResumed('main')
    await restarted.noteResumed('main')
    const notice = restarted.list('main').find(item => item.key === 'turn-failed:4')
    assert.equal(notice.key, 'turn-failed:4')
    assert.match(notice.text, /以错误 INTERRUPTED 结束/)
    assert.match(notice.text, /assistant-task：强杀前的那条/)
    assert.doesNotMatch(notice.text, /原生提醒/)
    restarted.noteTurnStart('main', 5)
    restarted.deliverNative('main', 5, texts => assert.equal(texts.filter(text => text === '原生提醒').length, 1))
    assert.equal(reports.length, 1, '同一轮只处理一次')
})

test('到了输出上限的轮：照常算回复、带 truncated，报 turn-truncated，附提醒照样算交到', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    await h.ctx.core.attach('main', 'k', '一条提醒')
    const end = await runTurn(h, agent, '写长一点', function* truncated() {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '写到一半' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '写到一半' } }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
    })
    assert.equal(end.data.reason.kind, 'max-tokens')
    assert.deepEqual(await h.ctx.core.outcomeOf('main', end.data.turn), { kind: 'reply', text: '写到一半', truncated: true })
    await waitFor(() => reports.some(entry => entry.kind === 'turn-truncated'), '报截断')
    await waitFor(() => !h.ctx.core.pending('main', 'k'), '提醒算交到')
})

test('额度用完、执行方有额度闸门：这一轮不算失败（闸门恢复后唤醒）；没有闸门的执行方照普通失败处理', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const required = { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: () => null, newConversation: () => ({ scheduled: false, reason: 'test' }) }
    const probe = await h.pluginContext('probe-gate')
    probe.core.executors.register({ id: 'gated', handles: selection => selection.provider === ROUTE.provider, required, optional: { quotaGate: { state: () => 'limited', codes: ['USAGE_LIMIT'] } } })
    function* quotaOut() {
        throw new LlmError('额度用完了', 'USAGE_LIMIT')
    }
    const limited = await runTurn(h, agent, '额度用完时的一句', quotaOut)
    assert.equal(limited.data.reason.kind, 'error')
    assert.equal(limited.data.reason.error.code, 'USAGE_LIMIT')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(h.ctx.core.pending('main', `turn-failed:${limited.data.turn}`), false, '有闸门：不记成未得到回应')
    assert.equal(reports.filter(entry => entry.kind === 'turn-failed').length, 0)

    await probe.fiber.dispose()
    // 原生执行方也有闸门，“没有闸门”换一个不声明 quotaGate 的执行方来接这个会话。
    const bare = await h.pluginContext('probe-bare')
    bare.core.executors.register({ id: 'bare', handles: selection => selection.provider === ROUTE.provider, required, optional: {} })
    const plain = await runTurn(h, agent, '没有闸门时的一句', quotaOut)
    await waitFor(() => h.ctx.core.pending('main', `turn-failed:${plain.data.turn}`), '没有闸门：照普通失败处理')
})
