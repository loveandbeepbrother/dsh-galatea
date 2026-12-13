/**
 * 闲置交接的判定：谁声明了才计时、线怎么取、轮开始停表、到点逐条再核、同一段对话只试一次、那一轮结束时结算。
 * 核心、执行方、计时器都是替身；接真模块的走一遍在 context.test.mjs。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { IDLE_HANDOFF_SOURCE, createIdleHandoff, idleHandoffText } from '../context/idle.js'

const SPEAKER = { kind: 'program', plugin: 'probe' }
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

function rig({ declared = true } = {}) {
    const timers = []
    const delivered = []
    const reports = []
    const state = {
        tokens: 250_000, epoch: 0, drain: false, quota: 'ok',
        activity: { busy: false, background: 0 },
        agent: { status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
        discardable: new Set(), heldSessions: new Set(),
        events: [],
    }
    const quotaCalls = []
    const core = {
        deliver: async (sessionId, message) => {
            delivered.push({ sessionId, message })
            return { status: 'delivered' }
        },
        report: (kind, data) => reports.push({ kind, ...data }),
        readEvents: async () => state.events,
        drain: {
            get active() { return state.drain },
            discardable: message => state.discardable.has(message),
            hasPendingHeld: sessionId => state.heldSessions.has(sessionId),
        },
        quota: {
            state: async (sessionId) => {
                quotaCalls.push(sessionId)
                if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('missing sessionId')
                return state.quota
            },
        },
    }
    const idle = createIdleHandoff({
        core,
        usage: async () => ({ tokens: state.tokens, window: 1_000_000, epoch: state.epoch }),
        capabilities: async () => ({
            activity: () => state.activity,
            // 模拟原生执行方原始 quotaGate：不该被 idle.js 直接调用；若绕开核心调用且缺 sessionId 会异步拒绝。
            quotaGate: {
                state: async (sessionId) => {
                    if (typeof sessionId !== 'string' || sessionId === '') throw new Error('SESSION_QUERY_PERSISTENCE_FAILED: undefined')
                    return state.quota
                },
            },
        }),
        agentOf: () => state.agent,
        defaults: { minutes: 54, minTokens: 200_000 },
        speaker: SPEAKER,
        setTimer: (fn, ms) => {
            const timer = { fn, ms, cleared: false }
            timers.push(timer)
            return timer
        },
        clearTimer: (timer) => { timer.cleared = true },
    })
    if (declared) idle.declare(sessionId => (sessionId === 'work-1' ? true : undefined))
    const live = () => timers.filter(timer => !timer.cleared)
    const fire = async () => {
        const timer = live().at(-1)
        timer.cleared = true
        timer.fn()
        await settle()
    }
    const ended = (turn = 1, kind = 'completed') => idle.turnEnded('work-1', { type: 'turn/end', data: { turn, reason: { kind } } })
    return { idle, timers, live, delivered, reports, quotaCalls, state, fire, ended }
}

test('没人声明不计时；声明了、用量够线才计时，按配置的分钟；不够线、线是 0 都不计', async () => {
    const quiet = rig({ declared: false })
    await quiet.ended()
    assert.equal(quiet.timers.length, 0, '没人声明')

    const { idle, live, state, ended } = rig()
    await idle.turnEnded('other', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    assert.equal(live().length, 0, '别的会话没声明')
    state.tokens = 150_000
    await ended()
    assert.equal(live().length, 0, '不够线')
    state.tokens = 250_000
    await ended()
    assert.equal(live().length, 1)
    assert.equal(live()[0].ms, 54 * 60_000)

    const off = rig({ declared: false })
    off.idle.declare(() => ({ minutes: 0 }))
    assert.equal(await off.idle.settingsOf('work-1'), null, '线是 0 不做')
})

test('新的一轮开始就停表；每轮结束重新计时', async () => {
    const { idle, live, ended } = rig()
    await ended()
    idle.turnStarted('work-1')
    assert.equal(live().length, 0)
    await ended(2)
    await ended(3)
    assert.equal(live().length, 1, '只留最新的一个')
})

test('到点都满足：投一条程序提示（来源、说话人、回复不发出口、正文要点）；同一段对话只试一次，换了对话再计', async () => {
    const { live, delivered, state, fire, ended } = rig()
    await ended()
    await fire()
    assert.equal(delivered.length, 1)
    const { sessionId, message } = delivered[0]
    assert.equal(sessionId, 'work-1')
    assert.equal(message.source.kind, IDLE_HANDOFF_SOURCE)
    assert.equal(message.source.intent, 'prompt')
    assert.deepEqual(message.speaker, SPEAKER)
    assert.deepEqual(message.reply, { to: 'none' })
    assert.equal(message.text, idleHandoffText(54, 250_000))
    assert.match(message.text, /^【闲置交接】（系统安排，不是用户发言）/)
    assert.match(message.text, /不要开始新的工作/)
    assert.match(message.text, /assistant_context_handoff/)
    await ended(2)
    assert.equal(live().length, 0, '这段对话试过了')
    state.epoch = 1
    await ended(3)
    assert.equal(live().length, 1, '换了对话再计')
})

test('到点逐条再核：有待处理输入、会话忙或撤了声明等情况暂缓交接，下次仍可计时', async () => {
    const cases = [
        ['撤了声明', (r) => { r.undeclare() }],
        ['会话在跑', (r) => { r.state.agent.status = 'running' }],
        ['收件箱下一轮有', (r) => { r.state.agent.inbox.nextTurn.push({}) }],
        ['收件箱下一步有', (r) => { r.state.agent.inbox.nextStep.push({}) }],
        ['收件箱里有静默作业通知', (r) => {
            r.state.agent.inbox.nextStep.push({ source: { kind: 'tool-jobs', form: 'notice' } })
        }],
        ['暂存区有待消费的静默作业通知', (r) => {
            r.state.agent = undefined
            r.state.heldSessions.add('work-1')
        }],
        ['后台任务', (r) => { r.state.activity.background = 1 }],
        ['执行方自己开的一轮', (r) => { r.state.activity.busy = true }],
        ['额度用完', (r) => { r.state.quota = 'limited' }],
        ['排空', (r) => { r.state.drain = true }],
    ]
    for (const [label, block] of cases) {
        const r = rig({ declared: false })
        r.undeclare = r.idle.declare(sessionId => (sessionId === 'work-1' ? true : undefined))
        await r.ended()
        block(r)
        await r.fire()
        assert.equal(r.delivered.length, 0, label)
        if (label === '撤了声明') continue
        await r.ended(2)
        assert.equal(r.live().length, 1, `${label}：没算试过，下次照样计时`)
    }
})

test('两段收件箱里的参考通知都可舍弃时，照常发闲置交接提示', async () => {
    const { state, ended, fire, delivered } = rig()
    await ended()
    const notices = [
        { kind: 'agent-instructions' },
        { kind: 'working-directory' },
        { kind: 'schedule', form: 'notice' },
        { kind: 'user-approval' },
        { kind: 'plan-mode', form: 'notice' },
    ].map(source => ({ source }))
    state.discardable = new Set(notices)
    state.agent.inbox.nextTurn.push(notices[0])
    state.agent.inbox.nextStep.push(...notices.slice(1))
    await fire()
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].message.source.kind, IDLE_HANDOFF_SOURCE)
})

test('结算：提示那一轮结束时没调交接报 missed，被拒报 missed 带原因，调成了不报，这一轮失败报 failed；别的轮不结算', async () => {
    const outcome = async (during, kind = 'completed') => {
        const r = rig()
        await r.ended()
        await r.fire()
        const id = r.delivered[0].message.id
        r.state.events = [{ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1 } }, { type: 'turn/start', data: { turn: 2 } }, { type: 'user/message', data: { id } }]
        await r.ended(1)
        assert.equal(r.reports.length, 0, '前一轮的结束不结算')
        during(r.idle)
        await r.ended(2, kind)
        return r.reports.map(item => [item.kind, item.text])
    }
    const missed = await outcome(() => {})
    assert.deepEqual(missed.map(item => item[0]), ['context/idle-handoff-missed'])
    assert.match(missed[0][1], /没有调 assistant_context_handoff/)
    const refused = await outcome(idle => idle.noteHandoff('work-1', { scheduled: false, reason: '还有 1 个后台任务在跑' }))
    assert.match(refused[0][1], /被拒了（还有 1 个后台任务在跑）/)
    assert.deepEqual(await outcome(idle => idle.noteHandoff('work-1', { scheduled: true })), [])
    const failed = await outcome(() => {}, 'error')
    assert.deepEqual(failed.map(item => item[0]), ['context/idle-handoff-failed'])
})

test('准入 blocked 未领取闲置交接提示不误报，提示保留到实际消费的轮次再结算', async () => {
    const r = rig()
    await r.ended()
    const timer = r.live().at(-1)
    timer.cleared = true
    timer.fn()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(r.delivered.length, 1)
    const id = r.delivered[0].message.id
    r.state.events = [
        { type: 'turn/start', data: { turn: 2 } },
        { type: 'turn/end', data: { turn: 2, reason: { kind: 'blocked' } } },
    ]
    await r.ended(2, 'blocked')
    assert.deepEqual(r.reports, [], '准入在 user/message 之前拒绝，不能报 failed 或 missed')
    assert.equal(r.live().length, 0, '同一段对话不重复投提示')
    r.state.events.push(
        { type: 'turn/start', data: { turn: 3 } },
        { type: 'user/message', data: { id } },
    )
    await r.ended(3)
    assert.deepEqual(r.reports.map(row => row.kind), ['context/idle-handoff-missed'], '被拦时未丢掉 pending，实际消费以后才结算')
    await r.ended(3)
    assert.equal(r.reports.length, 1, '结算仅一次')
    r.idle.close()
})

test('投不进去（deliver 说 unavailable）报 failed', async () => {
    const r = rig()
    r.idle.close()
    const reports = []
    const idle = createIdleHandoff({
        core: { deliver: async () => ({ status: 'unavailable', reason: '会话不在' }), report: (kind, data) => reports.push({ kind, ...data }), readEvents: async () => [], drain: { active: false } },
        usage: async () => ({ tokens: 250_000, epoch: 0 }),
        capabilities: async () => ({}),
        agentOf: () => undefined,
        defaults: { minutes: 54, minTokens: 200_000 },
        speaker: SPEAKER,
        setTimer: (fn) => { fn(); return {} },
        clearTimer: () => {},
    })
    idle.declare(() => true)
    await idle.turnEnded('work-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await settle()
    assert.deepEqual(reports.map(item => item.kind), ['context/idle-handoff-failed'])
    assert.match(reports[0].text, /会话不在/)
})

test('原生会话闲置交接统一走异步 core.quota.state(sessionId)，不绕开核心调原始 quotaGate', async () => {
    const r = rig()
    r.state.quota = 'limited'
    await r.ended()
    await r.fire()
    assert.deepEqual(r.quotaCalls, ['work-1'])
    assert.equal(r.delivered.length, 0, '异步额度受限时应拦下闲置交接')
    r.state.quota = 'ok'
    await r.ended(2)
    await r.fire()
    assert.deepEqual(r.quotaCalls, ['work-1', 'work-1'])
    assert.equal(r.delivered.length, 1, '额度恢复后携带正确 sessionId 正常投递')
})
