/**
 * 原生压缩引擎：阈值按兜底压缩线现算（守着对上游 private 方法的覆盖）、交接换新对话、交接文档太长时失败看得见、
 * 主动压缩、用量的 epoch。会话、tokenMeter、LLM 层都是上游真的，模型是假的提供方。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'

import * as ContextModule from '../context/index.js'
import { settingsCall } from './context-settings-helper.mjs'
import { defaultReply } from '../core/outcome.js'
import { createProvenance } from '../core/provenance.js'
import { HANDOFF_FAILED_KEY, HANDOFF_LEAD, MindCompactionEngine, SWITCH_LEAD } from '../context/engine.js'
import { RECENT_CUT, RECENT_LEAD, RECENT_SENDS_UNREAD, recentTurnsText } from '../context/recent.js'
import { ROUTE, createUserMessage, makeHarness, waitFor, withTimeout } from './harness.mjs'

/** 测试用的上游压缩配置：小窗口下不留余量、不留尾巴。 */
const ENGINE_CONFIG = { headroomTokens: 0, maxTokens: 500, retainTokens: 0 }

const { resolve } = createProvenance({ readEvents: async () => [] })

/** 一段够长的话：上游的摘要外面套着一段固定前言（约 130 token），被替换的内容要比它长，压缩才算缩短了。 */
const long = text => `${text}。${'这一段是为了让对话够长。'.repeat(80)}`

/** 普通轮次走核心默认读法；overrides 仅用于专项类别测试。 */
function replyLookup(events, overrides = {}) {
    return turn => overrides[turn] ?? defaultReply(events, turn)
}

/** 一段带着指定输入用量的回复（tokenMeter 按它估当前上下文）。 */
function replyWithUsage(text, inputTokens) {
    return function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
    }
}

async function setup(t, { context = true, fallbackCompactAt = 3_000, presetEngine = false, recentTurns = 5, recentChars = 8_000 } = {}) {
    const h = await makeHarness(t, { tokenMeter: true })
    h.adapter.contextWindow = 10_000
    let presetCtx
    if (presetEngine) {
        // DSH 的 web 预设：每个 Agent 的子插件里隔离地带一份上游引擎，它的处理器排在框架的引擎前面。默认线是窗口的八成。
        presetCtx = h.ctx.isolate('compaction')
        const upstream = await presetCtx.plugin(BasicCompactionEngine, ENGINE_CONFIG)
        t.after(() => upstream.dispose())
    }
    const engine = await h.ctx.plugin(MindCompactionEngine, ENGINE_CONFIG)
    t.after(() => engine.dispose())
    if (context) {
        const fiber = await h.ctx.plugin(ContextModule, { remindFrom: 0, remindStep: 100_000, fallbackCompactAt, recentTurns, recentChars })
        t.after(() => fiber.dispose())
    }
    const agent = await h.createSession('main')
    const turn = async (text, script) => {
        if (script !== undefined) h.adapter.scripts.push(script)
        const before = (await h.turnEnds('main')).length
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', principal: { kind: 'owner' } } }))
        await waitFor(async () => (await h.turnEnds('main')).length === before + 1, `这一轮：${text}`)
    }
    const compactions = async () => (await h.events('main')).filter(event => event.type === 'compaction/end')
    return { h, agent, turn, compactions, presetCtx }
}

test('两个原生会话各按自己的线压缩，设置变更在下一次压力检查生效', async t => {
    const { h, turn, compactions } = await setup(t, { fallbackCompactAt: 8_000 })
    const b = await h.createSession('second')
    const set = (id, value) => settingsCall(h, { action: 'set', scope: 'session', id, name: 'context.fallbackCompactAt', value })
    await set('main', 3_000)
    await set('second', 7_000)
    await new Promise(resolve => setTimeout(resolve, 30))
    const turnB = async (text, tokens = 4_000) => {
        h.adapter.scripts.push(replyWithUsage('答', tokens))
        const before = (await h.turnEnds('second')).length
        b.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', principal: { kind: 'owner' } } }))
        await waitFor(async () => (await h.turnEnds('second')).length === before + 1, '第二会话轮末')
    }
    await turn(long('原生甲'), replyWithUsage('答甲', 4_000))
    await turnB(long('原生乙'))
    await turn('甲压力检查', replyWithUsage('答', 10))
    await turnB('乙压力检查')
    assert.equal((await compactions()).filter(event => !event.data?.error).length, 1, '甲过三千线压缩')
    const compactionsB = async () => (await h.events('second')).filter(event => event.type === 'compaction/end' && !event.data?.error)
    assert.equal((await compactionsB()).length, 0, '乙未到七千线不压缩')
    await set('second', 3_000)
    await new Promise(resolve => setTimeout(resolve, 30))
    await turnB('改线后的下一次压力检查', 10)
    assert.equal((await compactionsB()).length, 1, '已加载乙按新线压缩')
})

test('原生 profile 零兜底线沿用上游，正整数覆盖清除后不残留旧线', async t => {
    const { h, turn, compactions } = await setup(t, { fallbackCompactAt: 0 })
    const engine = h.ctx.compaction
    const capability = (await h.ctx.core.executors.executorOf('main')).optional.fallbackThreshold
    const calls = []
    t.mock.method(capability, 'set', (tokens, id) => { calls.push(tokens); engine.setFallback(tokens, id) })
    await turn(long('零值沿用上游'), replyWithUsage('答', 4_000))
    await settingsCall(h, { action: 'set', scope: 'session', id: 'main', name: 'context.fallbackCompactAt', value: 3_000 })
    await waitFor(() => engine.fallbacks.get('main') === 3_000, '正整数覆盖')
    await settingsCall(h, { action: 'clear', scope: 'session', id: 'main', name: 'context.fallbackCompactAt' })
    await waitFor(() => !engine.fallbacks.has('main'), '清覆盖回 profile 零值')
    await turn('清除后的压力检查', replyWithUsage('答', 10))
    assert.deepEqual(calls, [3_000], 'set 只收正整数，不以 0 调 set')
    assert.equal((await compactions()).length, 0, '四千未过上游默认线，旧三千线已撤掉')
})

test('同模型的并发压力检查各持有自己会话的配置，不用共享的当前会话变量', async t => {
    const { h } = await setup(t)
    const engine = h.ctx.compaction
    const capability = (await h.ctx.core.executors.executorOf('main')).optional.fallbackThreshold
    capability.set(3_000, 'a')
    capability.set(7_000, 'b')
    let release
    const gate = new Promise(resolve => { release = resolve })
    const seen = []
    t.mock.method(BasicCompactionEngine.prototype, 'compactPressure', async function (agent) {
        const ratio = () => this.config.modelPolicies.find(item => item.provider === ROUTE.provider && item.model === ROUTE.model)?.thresholdRatio
        seen.push([agent.session.id, ratio()])
        if (seen.length === 2) release()
        await gate
        return ratio()
    })
    const check = id => engine.compactPressure({ session: { id, requestHeader: () => undefined } }, { config: ROUTE }, new AbortController().signal, false)
    assert.deepEqual(await Promise.all([check('a'), check('b')]), [0.3, 0.7], '异步恢复后仍各取各的线')
})

test('兜底压缩线比窗口还大的模型：最晚压到窗口的八成，不等到快满', async (t) => {
    // 窗口一万，线两万：按线算是 1 以上，封在八成。
    const { turn, compactions } = await setup(t, { fallbackCompactAt: 20_000 })
    await turn(long('一'), replyWithUsage('答一', 8_500))
    await turn('二', replyWithUsage('答二', 10))
    assert.equal((await compactions()).filter(event => event.data?.error === undefined).length, 1, '过了八成就压了')
    const lower = await setup(t, { fallbackCompactAt: 20_000 })
    await lower.turn(long('一'), replyWithUsage('答一', 7_000))
    await lower.turn('二', replyWithUsage('答二', 10))
    assert.equal((await lower.compactions()).length, 0, '没到八成不压')
})

test('交接：等会话空下来换掉系统开头和最后一个节点之外的全部，换成交接文档；下一轮模型看到的是交接文档；epoch 变了；换完往经历库推交接标记', async (t) => {
    // 本例验证替换边界，关闭最近原文以免把检查点中的旧句误判成旧节点。
    const { h, turn, compactions } = await setup(t, { recentTurns: 0 })
    const ExperienceModule = await import('../experience/index.js')
    const experience = await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 3600 })
    t.after(() => experience.dispose())
    await turn(long('第一章写好了吗'))
    await turn(long('接着写第二章'))
    const before = await h.ctx.context.usage('main')
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中：第三章，写到一半。')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await waitFor(async () => (await compactions()).length === 1, '交接完成')
    assert.equal((await compactions())[0].data?.error, undefined)
    const after = await h.ctx.context.usage('main')
    assert.notEqual(after.epoch, before.epoch, '换新对话后 epoch 变了')
    // 交接标记是换完以后推进经历库的，和换新对话不是同一步：等它到。
    const readMarks = () => h.ctx.experience.read({ sessionId: 'main', marker: 'handoff' }, { kind: 'external', name: 't', readOnly: true }).then(answer => answer.entries, () => [])
    await waitFor(async () => (await readMarks()).length > 0, '交接标记进了经历库')
    const marks = await readMarks()
    assert.match(marks[0].text, /交接到新对话，交接文档：.*交接\.md/)
    await turn('继续')
    const sent = JSON.stringify(h.adapter.requests.at(-1).messages)
    assert.ok(sent.includes(HANDOFF_LEAD) && sent.includes('进行中：第三章，写到一半。'), '下一轮带着交接文档')
    assert.ok(!sent.includes('第一章写好了吗'), '旧的对话换掉了')
})

test('最近几轮原文：只有本人的话和最终回复，连发算一次，转来的和不发的不带；上限从最旧的截；这一轮的输入和交接之后的不算', async () => {
    const said = (id, text, source = { kind: 'user', principal: { kind: 'owner' } }, annotation) => ({
        type: 'user/message',
        data: { id, role: 'user', source: { ...source, ...annotation === undefined ? {} : { annotation } }, content: [{ type: 'text', text: annotation === undefined ? text : `${annotation}\n${text}` }] },
    })
    const replied = (turn, ...blocks) => ({ type: 'assistant/message', data: { turn, message: { content: blocks } } })
    const text = value => ({ type: 'text', text: value })
    const ended = turn => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    const events = [
        { type: 'turn/start', data: { turn: 1 } }, said('u1', '第一轮'), replied(1, text('答一')), ended(1),
        { type: 'turn/start', data: { turn: 2 } }, said('u2', '手机上连发一'), said('u3', '连发二', { kind: 'user', speakerOrigin: 'host', speaker: { kind: 'user' } }, '（来自 QQ 私聊）'),
        replied(2, text('中途的话'), { type: 'tool-call', name: 'x' }, text('答二')), ended(2),
        { type: 'turn/start', data: { turn: 3 } }, said('x1', '外部调用方转来的', { kind: 'user', speakerOrigin: 'host', speaker: { kind: 'external', name: 'demo-client' } }, '（以下来自外部调用方）'), replied(3, text('[不发]')), ended(3),
        said('old', '只有旧缓存', { kind: 'user', speaker: { kind: 'user' } }),
        said('account', '非本人账户', { kind: 'user', principal: { kind: 'account' }, speaker: { kind: 'user' } }),
        said('session', '别的会话回报', { kind: 'agent-message', senderSessionId: 'work', speaker: { kind: 'user' } }),
        said('settled', '子代理结束通知', { kind: 'subagent-settled', senderSessionId: 'work', speaker: { kind: 'user' } }),
        said('party', '群里别人的话', { kind: 'user', speakerOrigin: 'host', speaker: { kind: 'party', exit: 'group' } }),
        { type: 'runtime-context', data: { text: '快照' } },
        { type: 'turn/start', data: { turn: 4 } }, said('u4', '第三轮'), replied(4, text('答三')), ended(4),
        { type: 'turn/start', data: { turn: 5 } }, said('u5', '交接之后才说的'),
    ]
    const all = recentTurnsText(events, { resolve, turns: 5, chars: 8_000, before: ['u5'], replyOf: replyLookup(events) })
    assert.ok(all.startsWith(RECENT_LEAD))
    assert.match(all, /用户：手机上连发一\n\n用户：连发二\n\n你：答二/, '连发算一轮，来源行不带，只留最终文字')
    assert.ok(!all.includes('来自 QQ') && !all.includes('中途的话') && !all.includes('转来的') && !all.includes('不发') && !all.includes('快照'))
    assert.doesNotMatch(all, /只有旧缓存|非本人账户|别的会话回报|子代理结束通知|群里别人的话/)
    assert.ok(!all.includes('交接之后才说的'), '这一轮要交的不算')
    const two = recentTurnsText(events, { resolve, turns: 2, chars: 8_000, before: ['u5'], replyOf: replyLookup(events) })
    assert.ok(!two.includes('第一轮') && two.includes('答二') && two.includes('答三'), '只带最近两轮')
    const cut = recentTurnsText(events, { resolve, turns: 5, chars: 6, before: ['u5'], replyOf: replyLookup(events) })
    assert.ok(cut.includes(RECENT_CUT) && cut.endsWith('你：答三'), '超上限从最旧的截，写明截过')
    assert.equal(recentTurnsText(events, { resolve, turns: 0, chars: 8_000, replyOf: replyLookup(events) }), '', '0 就是不带')
    assert.equal(recentTurnsText([], { resolve, turns: 5, chars: 8_000, replyOf: () => ({ kind: 'open' }) }), '')
    assert.throws(() => recentTurnsText([], { resolve, turns: 5, chars: 8_000 }), TypeError, 'replyOf 必填')
    assert.throws(() => recentTurnsText([], { replyOf: () => ({ kind: 'open' }) }), { name: 'TypeError', message: /需要 resolve/ })
})

test('最近几轮原文：插进正在跑的一轮的话按实际到达的时刻排，读起来先问后答，中途发出的话跟在它后面', () => {
    const at = minutes => 1_000_000 + minutes * 60_000
    const events = [
        { type: 'turn/start', time: at(0), data: { turn: 7 } },
        { type: 'user/message', time: at(0), data: { id: 'p1', role: 'user', source: { kind: 'assistant-work', speaker: { kind: 'program', plugin: 'work' } }, content: [{ type: 'text', text: '派出去的活交回来了' }] } },
        { type: 'assistant/message', time: at(5), data: { turn: 7, message: { content: [{ type: 'text', text: '[不发]' }] } } },
        // 第 2 步：他第 2 分钟说的话，日志里记在第 1 步的回复（第 5 分钟）之后。
        { type: 'user/message', time: at(5), data: { id: 'u9', role: 'user', source: { kind: 'user', principal: { kind: 'owner' }, arrivedAt: at(2) }, content: [{ type: 'text', text: '几个系数再改改' }] } },
        { type: 'turn/end', time: at(5), data: { turn: 7 } },
    ]
    const text = recentTurnsText(events, { resolve, turns: 5, chars: 8_000, sends: [{ at: at(3), text: '好，先查原因再改' }], replyOf: replyLookup(events) })
    assert.match(text, /用户：几个系数再改改\n\n你（中途发的）：好，先查原因再改/, '他的话在前，中途发的回答跟在后面')

    // 同一轮先后插进两条：按到达先后，不颠倒。
    const two = [
        ...events.slice(0, 4),
        { type: 'user/message', time: at(5), data: { id: 'u10', role: 'user', source: { kind: 'user', principal: { kind: 'owner' }, arrivedAt: at(4) }, content: [{ type: 'text', text: '还有热容' }] } },
        events[4],
    ]
    assert.match(recentTurnsText(two, { resolve, turns: 5, chars: 8_000, replyOf: replyLookup(two) }), /用户：几个系数再改改\n\n用户：还有热容/)
})

test('recentTurns 经真实核心读取被拦轮的定稿，不带草稿或照发标记', async (t) => {
    const { h, agent } = await setup(t)
    h.ctx.core.hooks.on('turnEnd', input => input.draft === '被拦下的草稿' ? { reason: '请完整重写', sentinel: false } : undefined, { id: 'recent-final-reply' })
    h.adapter.scripts.push(replyWithUsage('被拦下的草稿', 10), replyWithUsage('核心定稿', 10))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '请回答' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '被拦轮结束')
    const events = await h.ctx.core.readEvents('main')
    const turnId = events.filter(event => event.type === 'turn/end').at(-1).data.turn
    assert.deepEqual(await h.ctx.core.replyOf('main', turnId, events), { kind: 'reply', text: '核心定稿', disposition: 'revised' })
    const recent = await h.ctx.context.recentTurns('main')
    assert.ok(recent.includes('你：核心定稿'))
    assert.ok(!recent.includes('被拦下的草稿') && !recent.includes('[照发]'))
})

test('交接按类别取结果：withheld 带说明，其余非回复类别清除同轮旧消息', () => {
    const said = (id, text) => ({ type: 'user/message', data: { id, role: 'user', source: { kind: 'user', principal: { kind: 'owner' } }, content: [{ type: 'text', text }] } })
    const replied = (turn, text) => ({ type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } })
    const events = [
        said('u1', '扣留这一轮'), replied(1, '草稿'), replied(1, '[照发]'), replied(1, '显示段'),
        said('u2', '静默这一轮'), replied(2, '旧回复'), replied(2, '[不发]'),
        said('u3', '等待这一轮'), replied(3, '旧回复'), replied(3, '[等待]'),
        said('u4', '不可用这一轮'), replied(4, '旧回复'),
    ]
    const text = recentTurnsText(events, { resolve, turns: 5, chars: 8_000, replyOf: turn => ({
        1: { kind: 'withheld', notice: '这一轮没有发出' },
        2: { kind: 'silent' },
        3: { kind: 'wait' },
        4: { kind: 'unavailable', cause: 'record-missing' },
    })[turn] ?? { kind: 'open' } })
    assert.ok(text.includes('你：这一轮没有发出'))
    for (const stale of ['草稿', '[照发]', '显示段', '旧回复']) assert.ok(!text.includes(stale), `不带 ${stale}`)
    for (const userLine of ['扣留这一轮', '静默这一轮', '等待这一轮', '不可用这一轮']) assert.ok(text.includes(userLine))
})

test('recentTurns 的单轮 replyOf 失败会报告并继续交接', async (t) => {
    const { h, turn } = await setup(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    await turn('仍要带出的用户原话', replyWithUsage('回复', 10))
    h.ctx.core.replyOf = async () => { throw new Error('测试读失败') }
    const text = await h.ctx.context.recentTurns('main')
    assert.ok(text.includes('用户：仍要带出的用户原话'))
    assert.ok(!text.includes('你：回复'))
    const errors = reports.filter(entry => entry.kind === 'context/recent-reply-unavailable')
    assert.equal(errors.length, 1)
    assert.match(errors[0].text, /这一轮按没有回复处理.*测试读失败/)
})

test('交接后下一轮带着最近几轮原文，放在交接文档后面；放不下时只留文档，交接照样做成', async (t) => {
    const { h, turn, compactions } = await setup(t)
    // 七轮：带五轮加上文档，比换掉的短，落得下。
    for (const name of ['一', '二', '三', '四', '五', '六', '七']) await turn(long(`第${name}章写好了吗`), replyWithUsage(`第${name}章写好了`, 10))
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中：第八章。')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await waitFor(async () => (await compactions()).some(event => event.data?.error === undefined), '交接完成')
    assert.equal((await compactions()).length, 1, '一次就落下了')
    await turn('继续', replyWithUsage('好', 10))
    const sent = JSON.stringify(h.adapter.requests.at(-1).messages)
    assert.ok(sent.indexOf('进行中：第八章。') >= 0 && sent.indexOf('进行中：第八章。') < sent.indexOf('原文记录'), '原文跟在交接文档后面')
    assert.ok(sent.includes('第七章写好了') && sent.includes('第三章写好了'), '最近五轮都在')
    assert.ok(!sent.includes('第二章写好了'), '更早的不带')
    assert.equal(sent.split('进行中：第八章。').length, 2, '交接文档没有重复')

    // 只有两轮：加长原文确保文档加最近原文不满足预算，而不是碰巧不够。
    const small = await setup(t, { recentChars: 100_000 })
    await small.turn(`${long('第一章写好了吗')}${'甲'.repeat(6_000)}`, replyWithUsage('第一章写好了', 10))
    await small.turn(`${long('接着写第二章')}${'乙'.repeat(6_000)}`, replyWithUsage('第二章在写', 10))
    const shortDoc = join(small.h.root, '短交接.md')
    const shortText = '进行中：第三章。'
    await writeFile(shortDoc, shortText)
    const recent = await small.h.ctx.context.recentTurns('main')
    const replacedLength = (await small.h.events('main')).reduce((sum, event) => {
        const blocks = event.type === 'user/message' ? event.data.content : event.type === 'assistant/message' ? event.data.message?.content : []
        return sum + (blocks ?? []).reduce((length, block) => length + (block.type === 'text' ? block.text.length : 0), 0)
    }, 0)
    // 最近原文放得下的判据是 document + recent < replaced × 0.8；这里明确断言其不成立。
    // 量的是交接正文（不是文件路径）；被替换区按日志里的文字估，偏大，所以这条断言只会更严。
    assert.ok(shortText.length + recent.length >= replacedLength * 0.8, `预算确实不足以同时保留文档和最近原文（文档 ${shortText.length}、原文 ${recent.length}、被替换区 ${replacedLength}）`)
    assert.deepEqual(await small.h.ctx.context.handoff('main', shortDoc, { resume: false }), { scheduled: true })
    await waitFor(async () => (await small.compactions()).some(event => event.data?.error === undefined), '只留文档落下了')
    await small.turn('继续', replyWithUsage('好', 10))
    const shorter = JSON.stringify(small.h.adapter.requests.at(-1).messages)
    assert.ok(shorter.includes('进行中：第三章。') && !shorter.includes('原文记录') && !shorter.includes('接着写第二章'), `文档应单独保留（文档 ${shorter.includes('进行中：第三章。')}、原文标记 ${shorter.includes('原文记录')}、旧输入 ${shorter.includes('接着写第二章')}）`)
})

test('交接文档比现有对话还长：交接没做成，原因报出来，也附在会话下一轮', async (t) => {
    const { h, turn } = await setup(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    await turn('嗯')
    const doc = join(h.root, '长交接.md')
    await writeFile(doc, '很长的交接。'.repeat(4_000))
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await waitFor(() => h.ctx.core.pending('main', HANDOFF_FAILED_KEY), '交接失败的提醒')
    assert.match(h.ctx.core.attachments('main').find(item => item.key === HANDOFF_FAILED_KEY).text, /上下文还不大，交接文档比现有对话还长/)
    assert.ok(reports.some(entry => entry.kind === 'context/handoff-failed'))
})

test('一轮进行中安排的交接：不打断这一轮，等它结束、会话空下来再换', async (t) => {
    const { h, agent, turn, compactions } = await setup(t)
    await turn(long('第一章'))
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中：第二章。')
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.adapter.scripts.push(async function* () {
        await gate
        yield* replyWithUsage('写完了', 10)()
    })
    const ends = (await h.turnEnds('main')).length
    agent.followup(createUserMessage({ content: [{ type: 'text', text: long('写第二章') }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(() => agent.status === 'running', '这一轮开始')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal((await compactions()).length, 0, '这一轮还没结束，不动')
    release()
    await waitFor(async () => (await h.turnEnds('main')).length === ends + 1, '这一轮结束')
    await waitFor(async () => (await compactions()).length === 1, '空下来以后交接')
    assert.equal((await compactions())[0].data?.error, undefined)
})

test('压缩工具：原生会话指定要保留的内容时，工具结果里直接写明按默认压缩（模型看得到）', async (t) => {
    const { h, turn, compactions } = await setup(t)
    await turn(long('一'))
    await turn(long('二'))
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const call = async args => {
        const response = await fetch(endpoint.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'assistant_context_compact', arguments: args } }),
        })
        return JSON.parse(await response.text()).result.content[0].text
    }
    const text = await call({ instructions: '留人物设定' })
    assert.ok(text.startsWith('已安排：这一轮结束后立即压缩上下文。') && text.includes(ContextModule.INSTRUCTIONS_IGNORED), text)
    await waitFor(async () => (await compactions()).length === 1, '压缩完成')
    await turn(long('三'))
    assert.equal(await call({}), '已安排：这一轮结束后立即压缩上下文。', '没指定时只说已安排')
})

test('原生会话：压缩工具指定 resume 后，当前轮结束、压缩成功，再自动开一轮', async t => {
    const { h, agent, turn } = await setup(t)
    await turn(long('第一章'), replyWithUsage('答一', 10))
    await turn(long('第二章'), replyWithUsage('答二', 10))
    await agent.whenIdle()
    const before = (await h.events('main')).length
    const callId = 'development-fake-compact-resume'
    h.adapter.scripts.push(function* () {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'assistant_context_compact', arguments: '{"resume":true}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: long('准备继续第三章') }], source: { kind: 'user', principal: { kind: 'owner' } } }))

    await waitFor(async () => (await h.turnEnds('main')).length >= 3, '调用压缩工具的轮结束')
    const [toolResult] = (await h.events('main')).filter(event => event.type === 'tool/result' && event.data.message.toolCallId === callId)
    assert.ok(toolResult, '原生执行方留下压缩工具结果')
    assert.notEqual(toolResult.data.message.isError, true)
    await waitFor(async () => (await h.turnEnds('main')).length >= 4, '压缩后的继续轮结束')

    const events = (await h.events('main')).slice(before)
    const lifecycle = events.filter(event => ['turn/start', 'turn/end', 'compaction/start', 'compaction/end'].includes(event.type))
    assert.deepEqual(lifecycle.map(event => event.type), ['turn/start', 'turn/end', 'compaction/start', 'compaction/end', 'turn/start', 'turn/end'])
    const [, firstEnd, compactionStart, compactionEnd, resumedStart, resumedEnd] = lifecycle
    assert.equal(toolResult.data.turn, firstEnd.data.turn)
    assert.equal(firstEnd.data.reason.kind, 'completed')
    assert.equal(compactionEnd.data.compactionId, compactionStart.data.compactionId)
    assert.equal(compactionEnd.data.error, undefined)
    assert.equal(resumedEnd.data.turn, resumedStart.data.turn)
    assert.equal(resumedEnd.data.reason.kind, 'completed')
    const resumedInputs = events.filter(event => event.type === 'user/message' && event.data.source?.kind === ContextModule.COMPACT_RESUME_SOURCE)
    assert.equal(resumedInputs.length, 1)
    assert.ok(events.indexOf(resumedInputs[0]) > events.indexOf(compactionEnd), '压缩落下后才交继续提示')
    assert.ok(events.indexOf(resumedInputs[0]) < events.indexOf(resumedEnd), '继续提示交给自动开启的轮')
})

/** 外部执行方用的模型：同一个假提供方下另一个模型，归测试登记的执行方。 */
const EXTERNAL = Object.freeze({ provider: ROUTE.provider, model: 'external-model' })
const ALL_REQUIRED = { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: () => null }

/** 登记一个接 `EXTERNAL` 的执行方，把会话切到它；记下它收到的边界和交接请求。 */
async function external(h, agent, { handoffTurn, newConversation, compact } = {}) {
    const landed = []
    const probe = await h.pluginContext('probe-external')
    probe.core.executors.register({
        id: 'external',
        handles: selection => selection.model === EXTERNAL.model,
        required: { ...ALL_REQUIRED, newConversation: newConversation ?? (() => ({ scheduled: false, reason: 'test' })) },
        optional: { boundary: { landed: (sessionId, info) => landed.push({ sessionId, ...info }) }, ...handoffTurn === undefined ? {} : { handoffTurn }, ...compact === undefined ? {} : { compact } },
    })
    agent.model.select({ ...EXTERNAL })
    return landed
}

// 新增等待工具的请求开销也计 token：线要容得下工具、交接和保留节点，旧历史仍须过线。
const SWITCH_FALLBACK = 1_000

/** 不替换压力判断；旁观真实 meter，证明切换前过线、交接后低于同一条线且这一轮确实完成。 */
function switchToNative(t, h, agent) {
    const engine = h.ctx.compaction
    const pressure = engine.compactPressure.bind(engine)
    const measured = []
    t.mock.method(engine, 'compactPressure', async (current, header, ...args) => {
        const before = h.ctx.tokenMeter.measure(current.session, header).totalTokens
        const result = await pressure(current, header, ...args)
        measured.push({ before, after: h.ctx.tokenMeter.measure(current.session, header).totalTokens })
        return result
    })
    agent.model.select({ ...ROUTE })
    return async () => {
        assert.equal(measured.length, 1, '真实切换压力检查完成一次')
        const line = engine.fallbacks.get('main')
        assert.equal(line, SWITCH_FALLBACK)
        assert.ok(measured[0].before >= line, `旧历史 ${measured[0].before} token 必须过 ${line} 线`)
        assert.ok(measured[0].after < line, `交接后 ${measured[0].after} token 必须低于 ${line} 线`)
        assert.equal((await h.turnEnds('main')).at(-1).data.reason.kind, 'completed', '切换后的这一轮成功，不能以错误轮冒充')
    }
}

test('外部执行方自己管上下文：它的会话过了兜底压缩线也不做 DSH 侧的压力压缩', async (t) => {
    const { h, agent, turn, compactions } = await setup(t)
    await external(h, agent)
    await turn(long('一'), replyWithUsage('答一', 4_000))
    await turn('二')
    assert.equal((await compactions()).length, 0)
})

test('外部执行方换过新对话以后，交接内容换掉旧上下文，保存截止点并通知执行方', async (t) => {
    // 本例只验交接边界，关闭最近原文避免把检查点中的旧句算成未替换输入。
    const { h, agent, turn, compactions } = await setup(t, { recentTurns: 0 })
    const landed = await external(h, agent, {
        newConversation: (_id, _doc, { onSwitched }) => {
            setImmediate(() => onSwitched({ at: Date.now() }))
            return { scheduled: true }
        },
    })
    await turn(long('第一章写好了吗'))
    await turn(long('接着写第二章'))
    const doc = join(h.root, '交接.md')
    await writeFile(doc, '进行中：第三章，写到一半。')
    assert.deepEqual(await h.ctx.context.handoff('main', doc, { resume: false }), { scheduled: true })
    await waitFor(async () => (await compactions()).length === 1, '边界落下')
    const [{ data: { compactionId, error } }] = await compactions()
    assert.equal(error, undefined)
    await waitFor(() => landed.length === 1, '执行方收到边界')
    assert.equal(h.ctx.core.handoffs.compactionOf('main', doc), compactionId)
    assert.deepEqual(landed[0], { sessionId: 'main', compactionId, kind: 'handoff' })
    await turn('继续')
    const sent = JSON.stringify(h.adapter.requests.at(-1).messages)
    assert.ok(sent.includes(HANDOFF_LEAD) && sent.includes('进行中：第三章，写到一半。'))
    assert.ok(!sent.includes('第一章写好了吗'), 'DSH 侧的旧记录也换掉了')
})

test('development_fake 同一路径再次交接的开场带上两次之间的原话与手机发送', async t => {
    const { h, agent, turn, compactions } = await setup(t)
    const landed = await external(h, agent)
    const document = join(h.root, '交接.md')
    await writeFile(document, '继续写下一章。')
    await turn(long('第一次交接前'), replyWithUsage('第一段答复', 10))
    const handoff = () => h.ctx.context.land('main', { kind: 'handoff', document, text: '继续写下一章。' })
    const first = await handoff()
    assert.equal(first.landed, true, first.reason)
    await turn(long('两次交接之间的提问'), replyWithUsage('两次交接之间的答复', 10))
    const second = await handoff()
    assert.equal(second.landed, true, second.reason)
    assert.notEqual(second.compactionId, first.compactionId)
    assert.equal(h.ctx.core.handoffs.compactionOf('main', document), second.compactionId)
    await turn('第二次交接之后的提问', replyWithUsage('第二次交接之后的答复', 10))

    const [, cutoff] = await compactions()
    assert.equal(cutoff.data.compactionId, second.compactionId)
    const events = await h.events('main')
    const between = events.find(event => event.type === 'user/message' && JSON.stringify(event.data.content).includes('两次交接之间的提问'))
    assert.ok(between.time < cutoff.time)
    const probe = await h.pluginContext('development_fake-phone-exit')
    probe.core.exits.register({ id: 'phone', sessions: () => [], sentBetween: () => [
        { at: (between.time + cutoff.time) / 2, text: '两次之间发到手机的话' },
        { at: cutoff.time, text: '截止之后发到手机的话' },
    ] })
    const opening = await h.ctx.context.handoffOpening('main', document)
    assert.match(opening, /用户：两次交接之间的提问/)
    assert.match(opening, /你：两次交接之间的答复/)
    assert.match(opening, /你（中途发的）：两次之间发到手机的话/)
    assert.doesNotMatch(opening, /第二次交接之后|截止之后发到手机的话/)
    assert.deepEqual(landed.map(({ kind, compactionId }) => [kind, compactionId]), [
        ['handoff', first.compactionId], ['handoff', second.compactionId],
    ])
})

test('development_fake 同路径交接受理后开场用本轮输入截断，拒绝时保留已落成的截止点', async t => {
    const { h, agent, turn } = await setup(t)
    let attempts = 0
    let switchAgain
    const landed = await external(h, agent, {
        async newConversation(_id, _doc, { onSwitched }) {
            attempts += 1
            if (attempts === 1) await onSwitched({ at: Date.now() })
            else if (attempts === 2) switchAgain = onSwitched
            else return { scheduled: false, reason: '拒绝切换' }
            return { scheduled: true }
        },
    })
    const document = join(h.root, '交接.md')
    await writeFile(document, '继续写下一章。')
    const handoff = () => h.ctx.context.handoff('main', document, { resume: false })
    const cutoff = () => h.ctx.core.handoffs.compactionOf('main', document)
    await turn(long('第一次交接前'), replyWithUsage('第一段答复', 10))
    assert.deepEqual(await handoff(), { scheduled: true })
    const first = landed[0]?.compactionId
    assert.ok(first)
    assert.equal(cutoff(), first)

    await turn(long('两次交接之间的提问'), replyWithUsage('两次交接之间的答复', 10))
    const between = (await h.events('main')).findLast(event => event.type === 'user/message')
    const probe = await h.pluginContext('development_fake-phone-exit')
    probe.core.exits.register({ id: 'phone', sessions: () => [], sentBetween: () => [
        { at: between.time, text: '两次之间发到手机的话' },
    ] })
    assert.deepEqual(await handoff(), { scheduled: true })
    await turn('新对话本轮的提问', replyWithUsage('新对话本轮的答复', 10))
    const newInputId = (await h.events('main')).findLast(event => event.type === 'user/message').data.id
    const opening = await h.ctx.context.handoffOpening('main', document, { before: [newInputId] })
    assert.match(opening, /用户：两次交接之间的提问/)
    assert.match(opening, /你：两次交接之间的答复/)
    assert.match(opening, /你（中途发的）：两次之间发到手机的话/)
    assert.doesNotMatch(opening, /新对话本轮/)
    assert.equal(cutoff(), null)

    await switchAgain({ at: Date.now() })
    const second = landed[1]?.compactionId
    assert.ok(second)
    assert.notEqual(second, first)
    assert.deepEqual(await handoff(), { scheduled: false, reason: '拒绝切换' })
    assert.equal(cutoff(), second)
})

test('交接 resume 真引擎：第一次落边界碰上维护 busy，无 idle 事件也会补唤醒、兑现 land 并交继续提示', async (t) => {
    const { h, agent, turn } = await setup(t, { recentTurns: 0 })
    let onSwitched
    await external(h, agent, { newConversation: (_id, _doc, options) => {
        onSwitched = options.onSwitched
        return { scheduled: true }
    } })
    await turn(long('第一章'), replyWithUsage('答一', 10))
    await turn(long('第二章'), replyWithUsage('答二', 10))
    await agent.whenIdle()
    const document = join(h.root, '交接.md')
    await writeFile(document, '进行中：第三章。')
    const engine = h.ctx.compaction
    const attempts = []
    const land = engine.land.bind(engine)
    t.mock.method(engine, 'land', async (...args) => {
        const result = await land(...args)
        attempts.push(result)
        return result
    })
    let landResult
    const landBoundary = engine.landBoundary.bind(engine)
    t.mock.method(engine, 'landBoundary', (...args) => landBoundary(...args).then(result => {
        landResult = result
        return result
    }))
    const deliveries = []
    const deliver = h.ctx.core.deliver.bind(h.ctx.core)
    t.mock.method(h.ctx.core, 'deliver', async (id, message) => {
        assert.equal(landResult?.landed, true, 'land 已兑现才交继续提示')
        assert.equal(h.ctx.core.handoffs.compactionOf(id, document), landResult.compactionId)
        deliveries.push(message)
        return deliver(id, message)
    })
    let release
    const gate = new Promise(resolve => { release = resolve })
    t.after(() => release())
    const maintenance = agent.runMaintenance(() => gate)
    const statuses = []
    h.ctx.on('agent/status', ({ status }) => statuses.push(status))
    assert.equal(agent.status, 'idle', '维护占用时公开状态仍是 idle')
    await h.ctx.context.handoff('main', document, { resume: true })
    const switched = onSwitched({ at: 466 })
    try {
        await waitFor(() => attempts.length === 1 && engine.jobs.has('main'), '第一次 busy 并重排')
        assert.equal(attempts[0].failure?.code, 'busy', '由上游真实 runMaintenance 拒绝，不伪造 busy')
        assert.equal(landResult, undefined)
        assert.equal(deliveries.length, 0)
    } finally {
        release()
        await maintenance
    }
    assert.deepEqual(statuses, [], '维护结束没有公开 idle 状态变化')
    await withTimeout(switched, 'busy 后交接回调兑现', 5_000)
    await waitFor(async () => (await h.turnEnds('main')).length === 3, '继续提示开启一轮')
    assert.equal(attempts.length, 2)
    assert.equal(landResult.landed, true)
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].key, `handoff-resume:${document}@466`)
    assert.equal((await h.userMessages('main')).filter(message => message.source?.kind === ContextModule.HANDOFF_RESUME_SOURCE).length, 1)
})

test('交接 resume 真引擎：上游持续 busy 最多重排五次，失败兑现并报告后仍交继续提示', async (t) => {
    const { h, agent, turn } = await setup(t, { recentTurns: 0 })
    let onSwitched
    await external(h, agent, { newConversation: (_id, _doc, options) => {
        onSwitched = options.onSwitched
        return { scheduled: true }
    } })
    await turn(long('第一章'), replyWithUsage('答一', 10))
    await turn(long('第二章'), replyWithUsage('答二', 10))
    await agent.whenIdle()
    const document = join(h.root, '交接.md')
    await writeFile(document, '进行中：第三章。')
    const engine = h.ctx.compaction
    const attempts = []
    const land = engine.land.bind(engine)
    t.mock.method(engine, 'land', async (...args) => {
        const at = Date.now()
        const result = await land(...args)
        attempts.push({ at, ...result })
        return result
    })
    let landResult
    const landBoundary = engine.landBoundary.bind(engine)
    t.mock.method(engine, 'landBoundary', (...args) => landBoundary(...args).then(result => {
        landResult = result
        return result
    }))
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const deliveries = []
    const deliver = h.ctx.core.deliver.bind(h.ctx.core)
    t.mock.method(h.ctx.core, 'deliver', (id, message) => {
        deliveries.push({ message, landResult, reports: [...reports] })
        return deliver(id, message)
    })
    // development_fake 故障夹具：真实日志留下未配对 start，上游真的拒绝 compactNow；Agent 却已经空闲。
    const lifecycle = { compactionId: 'development_fake-unclosed-compaction', turn: null }
    agent.session.append('compaction/start', lifecycle)
    await agent.whenIdle()
    assert.equal(agent.status, 'idle')
    let switched
    try {
        await h.ctx.context.handoff('main', document, { resume: true })
        switched = onSwitched({ at: 466 })
        await waitFor(() => attempts.length >= 2, '持续 busy 已经触发重试')
        await new Promise(resolve => setTimeout(resolve, 250))
        assert.ok(attempts.length <= 6, `初次尝试加五次重排，实际尝试 ${attempts.length} 次`)
        await withTimeout(switched, '持续 busy 也必须兑现交接回调', 1_500)
        assert.equal(attempts.length, 6, '用完五次重排后失败，不悄悄丢掉任务')
        assert.ok(attempts.every(attempt => attempt.failure?.code === 'busy'), '所有失败来自上游真实的持久锁')
        for (let index = 1; index < attempts.length; index += 1) {
            assert.ok(attempts[index].at - attempts[index - 1].at >= 20, '立即空闲也要留重试间隔，不能热循环')
        }
        assert.equal(landResult.landed, false)
        assert.match(landResult.reason, /上游一直报忙/)
        assert.equal(engine.jobs.has('main'), false)
        assert.equal(h.ctx.core.handoffs.compactionOf('main', document), null, '失败压缩不写截止点')
        assert.equal(deliveries.length, 1)
        assert.equal(deliveries[0].landResult, landResult, '先失败兑现，再交继续提示')
        assert.equal(deliveries[0].reports.filter(entry => entry.kind === 'context/boundary-failed').length, 1)
        assert.match(deliveries[0].reports.find(entry => entry.kind === 'context/boundary-failed').text, /上游一直报忙/)
        assert.equal(deliveries[0].message.key, `handoff-resume:${document}@466`)
        await waitFor(async () => (await h.turnEnds('main')).length === 3, '边界失败不挡继续提示开启一轮')
        assert.equal((await h.userMessages('main')).filter(message => message.source?.kind === ContextModule.HANDOFF_RESUME_SOURCE).length, 1)
        await new Promise(resolve => setTimeout(resolve, 75))
        assert.equal(attempts.length, 6, '兑现以后没有遗留的补唤醒继续重试')
    } finally {
        // 修复前失败也先释放真实持久锁，让旧实现收尾，避免无限重试污染后续用例。
        agent.session.append('compaction/end', { ...lifecycle, error: 'development_fake fixture cleanup' })
        if (switched !== undefined) await withTimeout(switched, '清理故障夹具后收尾', 5_000)
    }
})

test('从外部执行方切到原生、历史放不下：先请原来的执行方写交接（工作目录的交接文件夹），交接换掉之前的记录', async (t) => {
    const { h, agent, turn, compactions } = await setup(t, { fallbackCompactAt: SWITCH_FALLBACK })
    const asked = []
    const landed = await external(h, agent, {
        handoffTurn: async (sessionId, { path }) => {
            asked.push({ sessionId, path })
            await writeFile(path, '切走前：第三章写到一半。')
            return { conversation: 'conv-1' }
        },
    })
    await turn(long('第一章写好了吗'), replyWithUsage('写好了', 4_000))
    await turn(long('接着写第二章'), replyWithUsage('在写', 4_000))
    assert.equal((await compactions()).length, 0, '外部执行方的会话不压')
    const switched = switchToNative(t, h, agent)
    await turn('换个模型接着写')
    await switched()
    assert.equal(asked.length, 1)
    assert.match(asked[0].path, /交接[\\/]\d{8}-\d{4}-换模型\.md$/)
    assert.equal((await compactions()).length, 1)
    const [{ data: { compactionId } }] = await compactions()
    await waitFor(() => landed.length === 1, '原来的执行方收到边界')
    assert.deepEqual(landed[0], { sessionId: 'main', kind: 'switch', compactionId, conversation: 'conv-1' })
    const sent = JSON.stringify(h.adapter.requests.at(-1).messages)
    assert.ok(sent.includes(SWITCH_LEAD) && sent.includes('切走前：第三章写到一半。'))
    assert.ok(!sent.includes('第一章写好了吗'))
})

test('预设里各带一份上游引擎（DSH 的 web 预设都这样）：自动压缩全归框架的引擎，切模型照样先写交接，不走模型摘要', async (t) => {
    const { h, agent, turn, compactions } = await setup(t, { fallbackCompactAt: SWITCH_FALLBACK, presetEngine: true })
    const asked = []
    await external(h, agent, {
        handoffTurn: async (_id, { path }) => {
            asked.push(path)
            await writeFile(path, '切走前：第三章写到一半。')
            return { conversation: 'conv-1' }
        },
    })
    // 用量过了上游的线（窗口一万的八成）：要是上游那份还在动手，这里就会摘要。
    await turn(long('第一章写好了吗'), replyWithUsage('写好了', 9_500))
    await turn(long('接着写第二章'), replyWithUsage('在写', 9_500))
    await turn(long('第三章'), replyWithUsage('在写', 9_500))
    assert.equal((await compactions()).length, 0, '外部执行方的会话，上游那份也不压')
    const requests = h.adapter.requests.length
    const switched = switchToNative(t, h, agent)
    await turn('换个模型接着写', replyWithUsage('好', 10))
    await switched()
    assert.equal(asked.length, 1, '先请原来的执行方写了交接')
    const summaries = (await h.events('main')).filter(event => event.type === 'compaction/summary')
    assert.equal(summaries.length, 1)
    assert.notEqual(summaries[0].data.llmStreamCall, true, '没有走模型摘要')
    assert.equal(h.adapter.requests.length, requests + 1, '只有这一轮的请求，没有多一次摘要请求')
})

test('预设里的 /compact（走隔离域里那份）：原生会话交给框架的引擎；外部执行方交给它自己压，DSH 这边不做模型摘要', async (t) => {
    const { h, agent, turn, compactions, presetCtx } = await setup(t, { presetEngine: true })
    const preset = await new Promise((resolve) => {
        presetCtx.inject(['compaction'], child => resolve(child.compaction))
    })
    assert.ok(preset instanceof BasicCompactionEngine && !(preset instanceof MindCompactionEngine), '确实是预设里那份')
    await turn(long('第一章'), replyWithUsage('好', 10))
    await turn(long('第二章'), replyWithUsage('好', 10))
    const signal = new AbortController().signal
    const result = await preset.compactNow(agent, signal)
    assert.ok(result !== null && (await compactions()).length === 1, '原生：压了一次')

    const compacted = []
    await external(h, agent, { compact: async (sessionId) => { compacted.push(sessionId); return { compacted: true } } })
    await turn(long('第三章'), replyWithUsage('好', 10))
    await turn(long('第四章'), replyWithUsage('好', 10))
    const before = (await compactions()).length
    const requests = h.adapter.requests.length
    assert.equal(await preset.compactNow(agent, signal), null)
    assert.deepEqual(compacted, ['main'], '外部执行方：请它自己压')
    assert.equal((await compactions()).length, before, 'DSH 这边没有压缩')
    assert.equal(h.adapter.requests.length, requests, '没有摘要请求')
})

test('外部执行方的会话，溢出恢复也不做 DSH 侧压缩', async (t) => {
    const { h, agent, turn, compactions } = await setup(t, { presetEngine: true })
    await external(h, agent)
    await turn(long('第一章'), replyWithUsage('好', 9_500))
    const engine = h.ctx.get('compaction')
    assert.equal(await engine.compactIfNeeded(agent, 'context-overflow', new AbortController().signal), null)
    assert.equal((await compactions()).length, 0)
})

test('切走前写交接时执行方自己压缩了：旧摘要的边界不落，切过去以后原生的新记录不被换掉', async (t) => {
    const { h, agent, turn, compactions } = await setup(t, { fallbackCompactAt: SWITCH_FALLBACK })
    const answers = []
    const landed = await external(h, agent, {
        handoffTurn: async (_id, { path }) => {
            // 这时候模型已经选了原生，请求还没发：和 agent-sdk 的 PostCompact 一样不等、不指定执行方。
            answers.push(h.ctx.context.land('main', { kind: 'auto-compact', text: '切走前的旧摘要。', conversation: 'conv-1', by: 'external' }))
            await writeFile(path, '切走前：第三章写到一半。')
            return { conversation: 'conv-1' }
        },
    })
    await turn(long('第一章写好了吗'), replyWithUsage('写好了', 4_000))
    await turn(long('接着写第二章'), replyWithUsage('在写', 4_000))
    const switched = switchToNative(t, h, agent)
    await turn('换个模型接着写，样本甲')
    await switched()
    await waitFor(() => answers.length === 1, '请求过落边界')
    const answer = await answers[0]
    assert.equal(answer.landed, false)
    assert.match(answer.reason, /切走/)
    assert.equal((await compactions()).length, 1, '只有切模型那一次')
    assert.deepEqual(landed.map(record => record.kind), ['switch'])
    const events = await h.events('main')
    const lastCompaction = events.findLast(event => event.type === 'compaction/end')
    const message = events.find(event => event.type === 'user/message' && JSON.stringify(event.data?.content).includes('样本甲'))
    assert.ok(message.seq > lastCompaction.seq, '原生的新记录在最后一次压缩之后，没有被换掉')
    assert.ok(!JSON.stringify(events).includes('切走前的旧摘要'))
})

test('执行方自动或主动压缩后收到实时边界通知', async (t) => {
    const { h, agent, turn, compactions } = await setup(t)
    const landed = await external(h, agent)
    await turn(long('第一章写好了吗'))
    await turn(long('接着写第二章'))
    const answer = await h.ctx.context.land('main', { kind: 'auto-compact', text: '摘要：第二章在写。', conversation: 'conv-1', by: 'external' })
    assert.equal(answer.landed, true)
    assert.equal((await compactions()).length, 1)
    await waitFor(() => landed.length === 1, '执行方收到边界')
    assert.deepEqual(landed[0], { sessionId: 'main', kind: 'auto-compact', conversation: 'conv-1', compactionId: answer.compactionId })
    await turn(long('继续第三章'))
    await turn(long('继续第四章'))
    const manual = await h.ctx.context.land('main', { kind: 'compact', text: '摘要：第四章在写。', conversation: 'conv-1', by: 'external' })
    assert.equal(manual.landed, true, manual.reason)
    await waitFor(() => landed.length === 2, '执行方收到主动压缩边界')
    assert.deepEqual(landed[1], { sessionId: 'main', kind: 'compact', conversation: 'conv-1', compactionId: manual.compactionId })
})

test('执行方压缩之后、边界落下之前又进来的记录：接在摘要后面，不丢', async (t) => {
    const { h, agent, turn } = await setup(t)
    await external(h, agent)
    await turn(long('第一章写好了吗'), replyWithUsage('写好了', 10))
    await turn(long('接着写第二章'), replyWithUsage('在写', 10))
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.adapter.scripts.push(async function* () {
        await gate
        yield* replyWithUsage('第三章写到一半的回复', 10)()
    })
    h.adapter.scripts.push(replyWithUsage('追加的也答了', 10))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: long('写第三章') }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(() => agent.status === 'running', '这一轮开始')
    const landing = h.ctx.context.land('main', { kind: 'auto-compact', text: '摘要：写到第三章开头。', conversation: 'conv-1', by: 'external' })
    await new Promise(resolve => setTimeout(resolve, 30))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '追加一句，样本甲' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    release()
    assert.equal((await landing).landed, true)
    await turn('继续', replyWithUsage('好', 10))
    const sent = JSON.stringify(h.adapter.requests.at(-1).messages)
    assert.ok(sent.includes('摘要：写到第三章开头。'))
    assert.ok(sent.includes('第三章写到一半的回复') && sent.includes('样本甲'), '摘要之后的记录都在')
    assert.ok(!sent.includes('第一章写好了吗'), '摘要之前的换掉了')
})

test('切模型的压缩落下一次以后又失败：已经落下的那次照样有记录，原来的执行方也知道', async (t) => {
    const { h, agent, turn, compactions } = await setup(t, { fallbackCompactAt: 500 })
    const landed = await external(h, agent, {
        handoffTurn: async (_id, { path }) => {
            // 比旧历史短（第一次压缩落得下），但还是超过目标模型的线（之后再压不动，切换失败）。
            await writeFile(path, '切走前的长交接。'.repeat(300))
            return { conversation: 'conv-1' }
        },
    })
    for (const text of ['第一章', '第二章', '第三章', '第四章', '第五章', '第六章']) await turn(long(text), replyWithUsage('写好了', 4_000))
    agent.model.select({ ...ROUTE })
    await turn('换个模型接着写')
    const done = (await compactions()).filter(event => event.data?.error === undefined)
    assert.ok(done.length >= 1, '至少落下了一次')
    const ends = await h.turnEnds('main')
    assert.notEqual(ends.at(-1).data?.reason?.kind, 'completed', '切换本身失败了')
    await waitFor(() => landed.length === done.length, '原来的执行方收到边界')
    assert.deepEqual(landed, done.map(event => ({
        sessionId: 'main', kind: 'switch', compactionId: event.data.compactionId, conversation: 'conv-1',
    })))
})

test('切到原生前写不了交接：用最近的记录裁剪着交过去，开头写明省略、原文在经历库，报出来', async (t) => {
    const { h, agent, turn, compactions } = await setup(t, { fallbackCompactAt: SWITCH_FALLBACK })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const landed = await external(h, agent)
    await turn(long('第一章写好了吗'), replyWithUsage('写好了', 4_000))
    await turn(long('接着写第二章'), replyWithUsage('在写', 4_000))
    const switched = switchToNative(t, h, agent)
    await turn('换个模型接着写')
    await switched()
    assert.equal((await compactions()).length, 1, '裁剪的记录按目标模型的线放得下，一次就够')
    assert.equal(landed[0]?.kind, 'switch')
    assert.ok(reports.some(entry => entry.kind === 'context/switch-handoff-failed'))
    assert.ok(JSON.stringify(h.adapter.requests.at(-1).messages).includes('切走前没能写交接'))
})

test('交接带的原文：中途发到手机的话按时间并进所属的一轮；[不发] 只去掉最终回复；截止点之后、第一轮之前的不收', () => {
    const said = (id, text, time) => ({ type: 'user/message', time, data: { id, role: 'user', source: { kind: 'user', principal: { kind: 'owner' } }, content: [{ type: 'text', text }] } })
    const replied = (turn, text, time) => ({ type: 'assistant/message', time, data: { turn, message: { content: [{ type: 'text', text }] } } })
    const events = [
        { type: 'turn/start', data: { turn: 1 } }, said('u1', '第一轮', 100), replied(1, '答一', 110), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', data: { turn: 2 } }, said('u2', '夜里说的', 200), replied(2, '[不发]', 220), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
        { type: 'turn/start', data: { turn: 3 } }, said('u3', '第三轮', 300), replied(3, '答三', 330), { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
        { type: 'turn/start', data: { turn: 4 } }, said('u4', '这一轮要交的', 400),
    ]
    const sends = [
        { at: 50, text: '第一轮之前发的' },
        { at: 210, text: '中途发到手机的话' },
        { at: 320, text: '第三轮中途的话' },
        { at: 410, text: '这一轮之后发的' },
    ]
    const text = recentTurnsText(events, { resolve, turns: 5, chars: 8_000, before: ['u4'], sends, replyOf: replyLookup(events) })
    assert.ok(text.includes('用户：夜里说的\n\n你（中途发的）：中途发到手机的话\n\n用户：第三轮'), '只发了中途的话的一轮，下一句是新的一轮')
    assert.ok(!text.includes('[不发]'))
    assert.ok(text.includes('用户：第三轮\n\n你（中途发的）：第三轮中途的话\n\n你：答三'), '按时间排在最终回复前面')
    assert.ok(!text.includes('第一轮之前发的') && !text.includes('这一轮之后发的'))
    assert.ok(!recentTurnsText(events, { resolve, turns: 1, chars: 8_000, before: ['u4'], sends, replyOf: replyLookup(events) }).includes('中途发到手机的话'), '算在轮数里')
    assert.equal(recentTurnsText(events, { resolve, turns: 5, chars: 8_000, before: ['u4'], replyOf: replyLookup(events) }).includes('中途'), false, '没给就没有')
})

test('交接带的原文：中途发送没读到时写明一句；没有交接边界挡着时，最后一条之后发的也收', () => {
    const said = (id, text, time) => ({ type: 'user/message', time, data: { id, role: 'user', source: { kind: 'user', principal: { kind: 'owner' } }, content: [{ type: 'text', text }] } })
    const events = [said('u1', '说一句', 100)]
    const text = recentTurnsText(events, { resolve, turns: 5, chars: 8_000, sendsUnread: true, replyOf: replyLookup(events) })
    assert.ok(text.startsWith(`${RECENT_LEAD}\n${RECENT_SENDS_UNREAD}\n\n用户：说一句`))
    assert.equal(recentTurnsText([], { resolve, turns: 5, chars: 8_000, sendsUnread: true, replyOf: replyLookup(events) }), '', '什么都没有就不写')
    assert.ok(recentTurnsText(events, { resolve, turns: 5, chars: 8_000, sends: [{ at: 150, text: '后来发的' }], replyOf: replyLookup(events) }).endsWith('你（中途发的）：后来发的'))
})
