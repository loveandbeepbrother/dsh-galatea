import assert from 'node:assert/strict'
import test from 'node:test'

import { createQuietHours } from '../core/quiet.js'
import { createSilenceNudge, formatSilenceNudge } from '../core/silence-nudge.js'

const MINUTE = 60_000
const BASE = Date.parse('2030-04-06T17:51:00+08:00')
const HUB = 'development-fake-silence-hub'
const reply = text => ({ kind: 'reply', text })
const keyAt = at => `silence-nudge:${HUB}:${at}`

function makeScenario(config) {
    const events = []
    const replies = new Map()
    const routes = new Map()
    const delivered = new Map()
    const attempts = []
    const state = {
        hub: HUB,
        owner: { status: 'ready', last: { at: BASE, entry: 'development_fake' }, coveredSince: 0 },
        running: false,
        unread: false,
        sends: [],
        nextDelivery: null,
        readError: null,
    }
    function addTurn(at, outcome, route = { to: 'origin' }) {
        const turn = events.length + 1
        events.push({ type: 'turn/end', time: at, data: { turn, reason: { kind: 'completed' } } })
        replies.set(turn, outcome)
        routes.set(turn, { turn, trigger: String(turn), route })
    }
    addTurn(BASE, reply('虚构的上一条回复'))
    function start() {
        return createSilenceNudge(config, {
            hub: () => state.hub,
            quietHours: createQuietHours({ timezone: 'Asia/Shanghai' }),
            provenance: { lastUserSpoke: () => state.owner },
            replies: { replyOf: async (_id, turn) => replies.get(turn) },
            routes: { get: (_id, turn) => routes.get(turn) },
            exits: { sentBetween: async (_id, from, to) => ({
                sends: state.sends.filter(send => send.at >= from && send.at <= to), unread: state.unread,
            }) },
            readEvents: async () => {
                if (state.readError !== null) throw state.readError
                return [...events]
            },
            isHubRunning: () => state.running,
            deliver: async (id, message) => {
                attempts.push({ id, message })
                if (state.nextDelivery !== null) {
                    const status = state.nextDelivery
                    state.nextDelivery = null
                    return { status, reason: 'development_fake' }
                }
                if (delivered.has(message.key)) return { status: 'duplicate' }
                delivered.set(message.key, message)
                return { status: 'delivered', messageId: String(delivered.size) }
            },
        })
    }
    return { state, addTurn, start, delivered, attempts }
}

test('unit 静默到点后交出准确文案，同一段复查和重启只开一次', async () => {
    const s = makeScenario()
    const ownerAt = BASE + 15 * MINUTE
    s.state.owner.last.at = ownerAt
    const triggerAt = ownerAt + 90 * MINUTE
    const expected = '你已经 105 分钟没跟他说话了。手上有进展，或者想到跟他有关的事吗？有就说一两句，没有就 [不发]。'
    assert.equal(formatSilenceNudge(105), expected)

    const first = s.start()
    await first.check(triggerAt - 1)
    assert.equal(s.attempts.length, 0)
    await Promise.all([first.check(triggerAt + 59_999), first.check(triggerAt + 59_999)])
    assert.equal(s.attempts.length, 1)
    const [{ id, message }] = s.attempts
    assert.equal(id, HUB)
    assert.equal(message.key, keyAt(ownerAt))
    assert.equal(message.text, expected)
    assert.equal(message.source.kind, 'silence-nudge')
    await first.check(triggerAt + 5 * MINUTE)
    assert.equal(s.attempts.length, 1)

    const restarted = s.start()
    await restarted.check(triggerAt + 10 * MINUTE)
    await restarted.check(triggerAt + 15 * MINUTE)
    assert.deepEqual(s.attempts.map(attempt => attempt.message.key), [keyAt(ownerAt), keyAt(ownerAt)])
    assert.equal(s.delivered.size, 1)
})

test('unit 冷启动逆序跳过不发、等待、内部轮和空回复，从 18:01 计时至 19:31', async () => {
    const s = makeScenario()
    const lastReplyAt = Date.parse('2030-04-06T18:01:00+08:00')
    s.addTurn(lastReplyAt, reply('虚构的新回复'))
    s.addTurn(BASE + 20 * MINUTE, { kind: 'silent' })
    s.addTurn(BASE + 40 * MINUTE, { kind: 'wait' })
    s.addTurn(BASE + 60 * MINUTE, reply('内部整理'), { to: 'none' })
    s.addTurn(BASE + 80 * MINUTE, reply(''))
    const restarted = s.start()

    await restarted.check(Date.parse('2030-04-06T19:25:00+08:00'))
    assert.equal(s.attempts.length, 0)
    await restarted.check(Date.parse('2030-04-06T19:31:00+08:00'))
    assert.deepEqual([...s.delivered.keys()], [keyAt(lastReplyAt)])
    assert.equal(s.delivered.values().next().value.text, formatSilenceNudge(90))
})

test('unit 正式回复、中途发信和本人再次开口都推进静默起点', async t => {
    for (const [label, advance] of [
        ['轮末回复', (_state, nudge, at) => nudge.noteHubReply(HUB, at)],
        ['中途发信', (state, _nudge, at) => state.sends.push({ at, text: '虚构的中途发信' })],
        ['本人开口', (state, _nudge, at) => { state.owner.last.at = at }],
    ]) await t.test(label, async () => {
        const s = makeScenario()
        const nudge = s.start()
        await nudge.check(BASE + 90 * MINUTE)
        assert.deepEqual([...s.delivered.keys()], [keyAt(BASE)])

        const newAnchor = BASE + 100 * MINUTE
        advance(s.state, nudge, newAnchor)
        await nudge.check(newAnchor + 90 * MINUTE - 1)
        assert.equal(s.attempts.length, 1)
        await nudge.check(newAnchor + 90 * MINUTE)
        assert.deepEqual([...s.delivered.keys()], [keyAt(BASE), keyAt(newAnchor)])
    })
})

test('unit 休息、本人不活跃、正在开轮或渠道暂不可读时跳过', async t => {
    const quietAt = Date.parse('2030-04-07T01:00:00+08:00')
    for (const [label, change, checkAt = BASE + 90 * MINUTE] of [
        ['北京休息时段', state => { state.owner.last.at = quietAt - 90 * MINUTE }, quietAt],
        ['本人超过四小时未开口', () => {}, BASE + 240 * MINUTE + 1],
        ['本人来源尚未就绪', state => { state.owner = { status: 'not_ready', reason: 'development_fake' } }],
        ['没有本人发言历史', state => { state.owner.last = null }],
        ['主会话正在跑', state => { state.running = true }],
        ['出口暂时不可读', state => { state.unread = true }],
        ['尚未设置主会话', state => { state.hub = null }],
    ]) await t.test(label, async () => {
        const s = makeScenario()
        change(s.state)
        await s.start().check(checkAt)
        assert.equal(s.attempts.length, 0)
    })

    const s = makeScenario()
    await s.start().check(BASE + 240 * MINUTE)
    assert.deepEqual([...s.delivered.keys()], [keyAt(BASE)], '本人正好四小时仍算活跃')
})

test('unit 出口恢复或投递从不可用恢复后可以再检查同一段', async () => {
    const s = makeScenario()
    const nudge = s.start()
    const checkAt = BASE + 90 * MINUTE
    s.state.unread = true
    await nudge.check(checkAt)
    assert.equal(s.attempts.length, 0)

    s.state.unread = false
    s.state.nextDelivery = 'unavailable'
    await nudge.check(checkAt + MINUTE)
    assert.equal(s.delivered.size, 0)
    await nudge.check(checkAt + 2 * MINUTE)
    assert.deepEqual(s.attempts.map(attempt => attempt.message.key), [keyAt(BASE), keyAt(BASE)])
    assert.equal(s.delivered.size, 1)
})

test('unit 历史读取失败后，下一次能恢复同一计时起点', async () => {
    const s = makeScenario()
    const nudge = s.start()
    s.state.readError = new Error('development_fake 历史暂不可读')
    await assert.rejects(nudge.check(BASE + 90 * MINUTE), /历史暂不可读/)
    assert.equal(s.attempts.length, 0)
    s.state.readError = null
    await nudge.check(BASE + 91 * MINUTE)
    assert.deepEqual([...s.delivered.keys()], [keyAt(BASE)])
})

test('unit 关闭提醒时不投递', async () => {
    const s = makeScenario({ enabled: false })
    await s.start().check(BASE + 90 * MINUTE)
    assert.equal(s.attempts.length, 0)
})

test('integration 核心定时唤醒主会话、标明来源，并用轮末回复重新计时', async t => {
    const { makeHarness, textReply, waitFor } = await import('./harness.mjs')
    const { ownerPromptMessage } = await import('./helpers/prompt-message.mjs')
    let at = BASE
    t.mock.method(Date, 'now', () => at)
    t.mock.timers.enable({ apis: ['setInterval'] })
    const period = 3_000
    const h = await makeHarness(t, {
        coreConfig: { timezone: 'Asia/Shanghai', silenceNudge: { checkIntervalSeconds: period / 1_000 } },
        coreDeps: { now: () => at },
    })
    const agent = await h.createSession(HUB)
    const { core } = h.ctx
    await core.sessions.setHub(HUB, { by: { kind: 'program', plugin: 'development-fake-test' } })
    const reports = []
    core.onReport(report => reports.push(report))
    h.adapter.scripts.push(() => textReply('虚构的初次回复'))
    agent.followup(ownerPromptMessage('虚构的本人输入', { arrivedAt: at }))
    await waitFor(async () => (await h.turnEnds(HUB)).length === 1, '本人发言的一轮结束')
    await waitFor(() => core.provenance.lastUserSpoke().last?.at === at, '确认本人发言时间')

    h.adapter.scripts.push(() => textReply('虚构的后续进展'))
    at = BASE + 90 * MINUTE
    t.mock.timers.tick(period)
    await waitFor(async () => {
        if ((await h.turnEnds(HUB)).length === 2) return true
        t.mock.timers.tick(period)
        return false
    }, '定时提醒开轮且收到正式回复')

    const [nudge] = (await h.inputMessages(HUB)).filter(message => message.source.kind === 'silence-nudge')
    assert.ok(nudge)
    assert.equal(nudge.source.intent, 'prompt')
    assert.equal(nudge.source.deliveryKey, keyAt(BASE))
    assert.match(nudge.source.annotation, /类别 silence-nudge.*不是用户本人发言/)
    assert.equal(nudge.content[0].text, `${nudge.source.annotation}\n${formatSilenceNudge(90)}`)
    assert.equal(reports.some(report => report.kind === 'core/unannotated-kind' && report.data.kind === 'silence-nudge'), false)
    const [, end] = await h.turnEnds(HUB)
    assert.deepEqual(await core.turnRoute(HUB, end.data.turn), { turn: end.data.turn, trigger: String(nudge.id), route: { to: 'origin' } })
    assert.deepEqual(await core.replyOf(HUB, end.data.turn), reply('虚构的后续进展'))

    // 这轮回复形成新的静默段。先确认第 2 轮完全回到空闲，再在同一个 Core 实例内等待下一个定时提醒。
    await agent.whenIdle()
    h.adapter.scripts.push(() => textReply('[不发]'))
    at += 90 * MINUTE
    t.mock.timers.tick(period)
    await waitFor(async () => {
        if ((await h.turnEnds(HUB)).length === 3) return true
        t.mock.timers.tick(period)
        return false
    }, '正式回复后再次达到静默阈值')
    const nudges = (await h.inputMessages(HUB)).filter(message => message.source.kind === 'silence-nudge')
    assert.deepEqual(nudges.map(message => message.source.deliveryKey), [keyAt(BASE), keyAt(BASE + 90 * MINUTE)])
    const last = (await h.turnEnds(HUB)).at(-1)
    assert.deepEqual(await core.replyOf(HUB, last.data.turn), { kind: 'silent' })
})
