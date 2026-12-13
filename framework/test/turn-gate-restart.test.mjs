import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { hostRestoresClaims, makeHarness, createUserMessage, waitFor, withTimeout, textReply } from './harness.mjs'

import { BY, teamRole, drainOptions, bounded, until, queued, latch, restartFixture, boot, waitReal, textOf, reportView, recordId } from './turn-gate-restart-harness.mjs'

test('development_fake 欠叫醒跨完整 Host 重启，晚到输入自行开轮且只处理一次', async t => {
    let time = 0
    const timers = new Map()
    const coreDeps = { now: () => time, timers: {
        set(fn, ms) { const key = {}; timers.set(key, { fn, at: time + ms }); return key },
        clear(key) { timers.delete(key) },
    } }
    const advance = ms => { time += ms; for (const [key, job] of [...timers]) if (job.at <= time) { timers.delete(key); job.fn() } }
    const fixture = await restartFixture(t)
    const first = await fixture.open({ coreDeps })
    const h = first.h
    const id = 'development_fake-replay-restart'
    const agent = await h.createSession(id)
    let connected = true
    h.ctx.core.exits.register({ id: 'development_fake-exit', sessions: () => connected ? [{ sessionId: id, as: 'hub' }] : [] })
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    await h.ctx.core.drain.begin({ by: 'development_fake' })
    await h.ctx.core.deliver(id, { key: 'development_fake-a', text: 'development_fake 原文 A', source: { kind: 'user' }, speaker: { kind: 'user' }, wake: 'next-turn', reply: { to: 'exit' } })
    await h.ctx.core.deliver(id, { key: 'development_fake-b', text: 'development_fake 原文 B', source: { kind: 'user' }, speaker: { kind: 'user' }, wake: 'next-turn', reply: { to: 'none' } })
    await h.ctx.core.wake(id, { key: 'development_fake-wake', by: 'mind-framework-context' })
    connected = false
    await h.ctx.core.drain.end()
    const held = h.ctx.storageDomain.get('mind_framework_drain').table('held')
    advance(60_000)
    await until(() => [...held.entries()].some(([, row]) => row.attempts === 2), '第二档退避')
    advance(300_000)
    await until(() => h.adapter.requests.length === 1 && agent.status === 'idle' && [...held.entries()].some(([, row]) => row.message.wake === 'now'), 'B 先交且 A 欠叫醒持久化')
    assert.equal(reports.filter(x => x.kind === 'core/drain-replay-delayed').length, 1)
    await first.close()
    const second = await fixture.open({ coreDeps })
    const h2 = second.h
    h2.ctx.core.exits.register({ id: 'development_fake-exit', sessions: () => [{ sessionId: id, as: 'hub' }] })
    assert.equal([...h2.ctx.storageDomain.get('mind_framework_drain').table('held').entries()][0][1].message.wake, 'now')
    advance(900_000)
    await until(() => h2.adapter.requests.length === 1 && h2.ctx.agents.get(id)?.status === 'idle', 'A 晚到自行开轮')
    assert.equal(h2.adapter.requests[0].messages.filter(x => x.source?.deliveryKey === 'development_fake-a').length, 1)
    assert.equal(h2.ctx.core.drain.status().held, 0)
    assert.equal((await h2.inputMessages(id)).filter(x => x.source?.deliveryKey === 'development_fake-a').length, 1)
})

test('development_fake 排空按初次投递的唤醒意图补交', { timeout: 60_000 }, async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主没有回答边界的延期批次')
    for (const { label, wake, restart = false, replayWake, openers } of [
        { label: '延期上下文 / 正常排空', wake: 'none', replayWake: 'none', openers: ['p'] },
        { label: '延期上下文 / 完整 Host 重启', wake: 'none', restart: true, replayWake: 'none', openers: ['p'] },
        { label: '普通排队提问', wake: 'next-turn', replayWake: 'next-turn', openers: ['queued#moved', 'p'] },
        { label: '没有原意字段的旧排队消息', replayWake: 'next-turn', openers: ['queued#moved', 'p'] },
    ]) {
        const fixture = await restartFixture(t)
        const first = await fixture.open()
        const id = 'development_fake-restart-drain'
        const agent = await first.h.createSession(id)
        const context = wake === 'none'
        const speaker = { kind: 'user' }
        let queuedId = 'queued'
        const queuedInput = { id: 'queued', key: 'queued', text: 'development_fake 待领样本',
            source: context ? { kind: 'note', intent: 'context' } : { kind: 'user', intent: 'prompt' }, speaker, wake }
        if (context) {
            const answer = latch()
            let answering = false
            first.h.adapter.scripts.push(async function* () {
                answering = true
                await answer.promise
                yield* textReply('development_fake 初始回答')
            })
            try {
                assert.equal((await first.h.ctx.core.deliver(id, { key: 'initial', text: 'development_fake 初始提问', source: { kind: 'user' }, speaker })).status, 'delivered')
                await until(() => answering, '模型正在回答，才到一条不唤醒的上下文')
                assert.equal((await first.h.ctx.core.deliver(id, queuedInput)).status, 'delivered')
                assert.equal(agent.inbox.nextStep[0].id, queuedInput.id)
            } finally { answer.release() }
            await bounded(agent.whenIdle(), '真实回答边界已处理')
        } else if (wake !== undefined) {
            assert.equal((await first.h.ctx.core.deliver(id, queuedInput)).status, 'delivered')
        } else {
            // development_fake 旧版存量：曾由旧 deliver 写入投递键，但没有原意字段。上游 createUserMessage 自己定编号。
            const legacy = createUserMessage({ content: [{ type: 'text', text: queuedInput.text }],
                source: { ...queuedInput.source, deliveryKey: queuedInput.key, speaker } })
            queuedId = legacy.id
            agent.send(legacy, 'next-turn', false)
        }
        assert.deepEqual(agent.inbox.nextTurn.map(message => [message.id, message.source.deliveryWake]), [[queuedId, wake]], label)
        assert.equal(agent.inbox.nextStep.length, 0, label)
        assert.equal((await bounded(first.h.ctx.core.drain.begin(drainOptions), label)).moved, 1)
        const held = first.h.ctx.storageDomain.get('mind_framework_drain').table('held')
        const movedKey = 'queued#moved'
        const row = held.get(recordId('held', id, movedKey))
        assert.equal(row.message.wake, replayWake, label)
        assert.equal(row.message.source.deliveryWake, wake, label)
        assert.deepEqual(queued(agent), [], label)

        const host = restart ? await first.close().then(() => fixture.open()) : first
        const { h } = host
        if (restart) {
            assert.notEqual(h.ctx, first.h.ctx)
            await until(() => !h.ctx.core.drain.active, '新 Host 启动已补交')
        } else {
            assert.deepEqual(await bounded(h.ctx.core.drain.end(), label), { ended: true, replayed: 1, failed: 0, unknown: 0, waiting: 0 })
        }
        const resumed = h.ctx.agents.get(id)
        assert.ok(resumed, label)
        await bounded(resumed.whenIdle(), label)
        const inbox = replayWake === 'none' ? resumed.inbox.nextStep : resumed.inbox.nextTurn
        assert.deepEqual(inbox.map(message => [message.source.deliveryKey, message.source.deliveryWake]), [[movedKey, wake]], label)
        assert.equal(h.ctx.core.drain.status().held, 0, label)
        const previous = context ? 1 : 0
        assert.equal((await h.turnEnds(id)).length, previous, `${label}：补交本身未开轮`)
        const requestOffset = h.adapter.requests.length

        const p = await h.ctx.core.deliver(id, { key: 'p', id: 'p', text: 'development_fake 后来的提问 P', source: { kind: 'user' }, speaker })
        assert.equal(p.status, 'delivered', label)
        await bounded(resumed.whenIdle(), label)
        const ends = (await h.turnEnds(id)).slice(previous)
        assert.deepEqual(ends.map(end => end.data.reason.kind), openers.map(() => 'completed'), label)
        const routes = await Promise.all(ends.map(end => h.ctx.core.turnRoute(id, end.data.turn)))
        const moved = (await h.inputMessages(id)).filter(message => message.source?.deliveryKey === movedKey)
        assert.equal(moved.length, 1, label)
        assert.deepEqual(routes.map(route => route.trigger), openers.map(key => key === 'p' ? p.messageId : moved[0].id), label)
        const requests = h.adapter.requests.slice(requestOffset)
        assert.equal(requests.length, openers.length, label)
        assert.deepEqual(requests[0].messages.map(message => message.source?.deliveryKey).filter(key => [movedKey, 'p'].includes(key)),
            context ? [movedKey, 'p'] : [movedKey], `${label}：首步收到的正文`)
        await host.close()
    }
})

test('G06-22：拒绝、叫醒、再拒绝，真实 Host 重启后使用最后被拦轮的新键', { timeout: 60_000 }, async t => {
    const fixture = await restartFixture(t)
    const first = await fixture.open()
    const { h } = first
    const id = 'restart-wake-key'
    const agent = await bounded(h.createSession(id), '建立拒绝重启会话')
    await bounded(h.ctx.core.sessions.assign(id, 'team', teamRole), '绑定拒绝重启角色')
    const admission = await bounded(h.pluginContext('development-fake-restart-deny'), '登记重启前准入')
    admission.core.turnGate.register('team', { admit: () => ({ wait: 'development_fake 等待名额' }) })
    const keys = []
    fixture.defer('投递键监听', h.ctx.on('agent/inbox/inserted', ({ message }) => {
        if (message.source?.kind === 'turn-gate') keys.push(message.source.deliveryKey)
    }))
    assert.equal((await bounded(h.ctx.core.deliver(id, { key: 'restart-real', text: 'development_fake 跨重启输入',
        source: { kind: 'note' }, speaker: BY, wake: 'steer' }), '交入真实输入')).status, 'delivered')
    await until(async () => (await bounded(h.turnEnds(id), '读首次拒绝')).length === 1, '首次拒绝结束')
    await bounded(agent.whenIdle(), '首次拒绝后空闲')
    const blocked1 = h.ctx.core.turnGate.waiting('team')[0].blockedTurn
    assert.equal((await bounded(h.ctx.core.turnGate.wake(id), '第一次核心叫醒')).status, 'delivered')
    await until(async () => (await bounded(h.turnEnds(id), '读再次拒绝')).length === 2, '叫醒后再次拒绝结束')
    await bounded(agent.whenIdle(), '再次拒绝后空闲')
    const blocked2 = h.ctx.core.turnGate.waiting('team')[0].blockedTurn
    assert.ok(blocked2 > blocked1)
    assert.deepEqual(keys, [`turn-gate-${id}-${blocked1}`])
    assert.equal(h.adapter.requests.length, 0, '两次拒绝都没有模型请求')
    assert.equal((await bounded(h.ctx.core.drain.begin(drainOptions), '重启前保存真实收件箱')).moved, 1)
    await bounded(first.close(), '真实关闭首个 Host')

    const restarted = await fixture.open()
    const h2 = restarted.h
    await until(() => !h2.ctx.core.drain.active, '真实启动补交释放屏障')
    const resumed = h2.ctx.agents.get(id)
    assert.ok(resumed)
    assert.notEqual(h2.ctx, h.ctx, '使用全新 Context，不是重新调 start')
    assert.equal(h2.ctx.core.turnGate.waiting('team')[0].blockedTurn, blocked2, '最后被拦轮持久恢复')
    const resumedKeys = []
    fixture.defer('重启后投递键监听', h2.ctx.on('agent/inbox/inserted', ({ message }) => {
        if (message.source?.kind === 'turn-gate') resumedKeys.push(message.source.deliveryKey)
    }))
    const allow = await bounded(h2.pluginContext('development-fake-restart-allow'), '登记重启后准入')
    allow.core.turnGate.register('team', { admit: () => ({ ok: true }) })
    assert.equal((await bounded(h2.ctx.core.turnGate.wake(id), '重启后核心叫醒')).status, 'delivered', '不是旧键 duplicate')
    await until(async () => (await bounded(h2.turnEnds(id), '读重启后处理结果')).length === 3, '真实输入处理完成')
    await bounded(resumed.whenIdle(), '重启后处理空闲')
    assert.deepEqual(resumedKeys, [`turn-gate-${id}-${blocked2}`])
    assert.notEqual(resumedKeys[0], keys[0], '跨真实重启不复用前次叫醒键')
    assert.equal(h2.adapter.requests.length, 1)
    assert.equal((await bounded(h2.userMessages(id), '读实际处理的输入')).filter(message => message.source?.deliveryKey === 'restart-real#moved').length, 1)
    assert.deepEqual(h2.ctx.core.turnGate.waiting('team'), [])
})

test('G06-25/F8-2/04 回归：旧 held 叫醒与输入跨重启分段补交，两次 flush 暂停仍保留等待责任', { timeout: 60_000 }, async t => {
    const fixture = await restartFixture(t)
    const first = await fixture.open()
    const { h } = first
    const id = 'legacy-split'
    const agent = await bounded(h.createSession(id), '建立旧排空会话')
    await bounded(h.ctx.core.sessions.assign(id, 'team', teamRole), '绑定旧排空角色')
    const deny = await bounded(h.pluginContext('development-fake-legacy-deny'), '建立初始等待责任')
    deny.core.turnGate.register('team', { admit: () => ({ wait: 'development_fake 稍后恢复' }) })
    await bounded(h.ctx.core.deliver(id, { key: 'legacy-real', text: 'development_fake 旧 held 真实输入', source: { kind: 'note' }, speaker: BY }), '初次交入真实输入')
    await until(async () => (await bounded(h.turnEnds(id), '读初始拒绝')).length === 1, '初始拒绝完成')
    await bounded(agent.whenIdle(), '初始拒绝后空闲')
    await bounded(h.ctx.core.drain.begin(drainOptions), '排空挪存初始被拒输入')
    assert.equal((await bounded(h.ctx.core.turnGate.wake(id), '排空期间核对 wake')).status, 'draining')
    assert.equal(h.ctx.core.turnGate.waiting('team').length, 1)
    const held = h.ctx.storageDomain.get('mind_framework_drain').table('held')
    const realId = recordId('held', id, 'legacy-real#moved')
    const real = held.get(realId)
    assert.ok(real)
    // development_fake 旧版数据：旧 held 结构原样，只调整排序，让独立的叫醒排在真实输入之前。
    await bounded(held.put(realId, { ...real, at: 0, order: 2 }), '编造旧版真实输入排序')
    const wakeKey = 'legacy-held-wake'
    await bounded(held.put(recordId('held', id, wakeKey), {
        to: id, key: wakeKey, at: 0, order: 1, attempts: 0, nextAt: 0,
        message: { key: wakeKey, text: 'development_fake 旧版叫醒', source: { kind: 'turn-gate', intent: 'context' },
            speaker: { kind: 'program', plugin: 'mind-framework-core' }, wake: 'steer', reply: { to: 'none' } },
    }), '编造排在前面的旧 held 叫醒')
    await bounded(first.close(), '真实关闭携带旧 held 的 Host')

    const restarted = await fixture.open({ core: false })
    const h2 = restarted.h
    const wakeFlush = latch(), realFlush = latch(), claimedWake = latch()
    let wakePaused = false, realPaused = false, wakeClaimed = false
    const originalFlush = h2.ctx.sessions.flush.bind(h2.ctx.sessions)
    const flushMock = t.mock.method(h2.ctx.sessions, 'flush', async session => {
        if (String(session.id) === id) {
            const events = session.snapshotEvents()
            const inserted = key => events.some(event => event.type === 'agent/inbox/spliced' && event.data.inserted?.some(message => message.source?.deliveryKey === key))
            if (!wakePaused && inserted(wakeKey)) {
                wakePaused = true
                await bounded(wakeFlush.promise, '暂停旧叫醒 flush，等待测试放行')
            } else if (!realPaused && inserted('legacy-real#moved')) {
                realPaused = true
                await bounded(realFlush.promise, '暂停真实输入 flush，等待测试放行')
            }
        }
        return await bounded(originalFlush(session), '真实会话 flush 落盘')
    })
    const off = h2.ctx.on('agent/pre-step', async (payload, next) => {
        if (String(payload.agent.session.id) === id && payload.step === 1 && payload.messages.some(message => message.source?.deliveryKey === wakeKey)) {
            wakeClaimed = true
            await bounded(claimedWake.promise, '暂停已领取的旧叫醒，等真实输入入箱')
        }
        return await bounded(next(), '旧叫醒外层监听等待核心判定')
    }, { prepend: true })
    fixture.defer('释放所有补交暂停及恢复监听', () => {
        wakeFlush.release(); realFlush.release(); claimedWake.release()
        flushMock.mock.restore(); off()
    })
    await bounded(h2.mountCore(), '旧 held 启动新版真实核心')
    await until(() => wakePaused && wakeClaimed, '叫醒先补交、已领取且 flush 暂停')
    const resumed = h2.ctx.agents.get(id)
    assert.ok(resumed)
    assert.equal(queued(resumed).length, 0, '真实输入尚未入箱')
    assert.deepEqual(await bounded(h2.ctx.core.turnGate.pendingInput(id), '查旧 held 中的输入责任'), { inbox: false, held: true })
    assert.equal(h2.ctx.core.turnGate.waiting('team').length, 1)
    wakeFlush.release()
    await until(() => realPaused, '真实输入随后入箱，单独暂停其 flush')
    assert.equal(queued(resumed).filter(message => message.source?.deliveryKey === 'legacy-real#moved').length, 1)
    claimedWake.release()
    await until(async () => (await bounded(h2.turnEnds(id), '读纯叫醒拒绝')).length === 2, '纯叫醒批次按 nothing 拒绝')
    const emptyEnd = (await bounded(h2.turnEnds(id), '核对 nothing 轮'))[1]
    assert.equal(emptyEnd.data.reason.kind, 'blocked')
    assert.equal(h2.ctx.core.turnGate.blockedTurn(id, emptyEnd.data.turn).cause, 'nothing')
    assert.equal(h2.adapter.requests.length, 0, '04 回归：排队的真实输入不能让空领取批次发上下文请求')
    assert.equal(h2.ctx.core.turnGate.waiting('team').length, 1, 'pendingInput 看到真实输入，原等待责任不删')
    realFlush.release()
    await until(() => !h2.ctx.core.drain.active, '两个 flush 放行后补交完成')
    await bounded(resumed.whenIdle(), '旧叫醒轮结束空闲')
    const allow = await bounded(h2.pluginContext('development-fake-legacy-allow'), '真实输入恢复准入')
    allow.core.turnGate.register('team', { admit: () => ({ ok: true }) })
    assert.equal((await bounded(h2.ctx.core.turnGate.wake(id), '真实输入入箱后再次 wake')).status, 'delivered')
    await until(async () => (await bounded(h2.turnEnds(id), '读真实输入处理')).length === 3, '真实输入最终完成')
    await bounded(resumed.whenIdle(), '最终处理空闲')
    assert.equal(h2.adapter.requests.length, 1)
    assert.equal((await bounded(h2.userMessages(id), '核对真实输入只处理一次')).filter(message => message.source?.deliveryKey === 'legacy-real#moved').length, 1)
    assert.deepEqual(h2.ctx.core.turnGate.waiting('team'), [])
})
