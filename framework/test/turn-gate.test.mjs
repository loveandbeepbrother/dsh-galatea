/**
 * 轮次闸门前半部分：覆盖准入登记、同角色串行、拒绝记录、等待表、取消与重启读取。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createTurnGate } from '../core/turn-gate.js'

function makeTables() {
    const maps = new Map()
    return name => {
        if (!maps.has(name)) {
            const map = new Map()
            maps.set(name, {
                get: key => map.get(key),
                entries: () => map.entries(),
                put: async (key, value) => { await Promise.resolve(); map.set(key, structuredClone(value)) },
                delete: async key => { await Promise.resolve(); map.delete(key) },
            })
        }
        return maps.get(name)
    }
}

function setup({ roles = {}, now = () => 100, timers, missingGraceMs = 120_000, requiresAdmission = role => role === 'team', failTable, agents = {}, drainActive = false, heldSessions = [], sessionExists = async () => true, deliveryResult = { status: 'delivered' }, resolveAgent: resolveAgentOverride, drain: drainOverride } = {}) {
    const table = makeTables()
    const reports = []
    const usedTimers = []
    const fakeTimers = timers ?? {
        set(fn, ms) { const handle = { fn, ms, cleared: false }; usedTimers.push(handle); return handle },
        clear(handle) { if (handle) handle.cleared = true },
    }
    const domain = { table: name => {
        const target = table(name)
        if (failTable === name) return { ...target, put: async () => { throw new Error(`${name} write failed`) } }
        return target
    } }
    const deliveries = []
    const agentFor = id => agents[id] ?? { inbox: { nextTurn: [], nextStep: [] }, whenIdle: async () => {} }
    const drain = drainOverride ?? { get active() { return drainActive }, hasPendingHeld: id => heldSessions.includes(id) }
    const resolveAgent = resolveAgentOverride ?? (async id => ({ agent: agentFor(id) }))
    const gate = createTurnGate({ domain, report: (kind, data) => reports.push({ kind, ...data }), now, timers: fakeTimers, roleOf: id => roles[id] ?? null, requiresAdmission, admitTimeoutMs: 50, missingGraceMs, drain, resolveAgent, wakeCore: async (id, message) => { deliveries.push({ id, message }); return deliveryResult }, sessionExists })
    return { gate, table, reports, usedTimers, deliveries, drain, agents }
}
const info = turn => ({ turn, executor: 'test-executor', inputs: [{ sourceKind: 'user', speaker: { kind: 'user', label: '真人' } }] })
const enter = { kind: 'enter', messages: [] }

test('登记校验、撤销幂等并允许重新登记', () => {
    const { gate } = setup()
    assert.throws(() => gate.register('worker', { admit: () => ({ ok: true }) }), TypeError)
    const off = gate.register('team', { admit: () => ({ ok: true }) })
    assert.throws(() => gate.register('team', { admit: () => ({ ok: true }) }), Error)
    off(); off()
    assert.doesNotThrow(() => gate.register('team', { admit: () => ({ ok: true }) }))
})

test('同角色队列保持到 admitted 同步执行完成，不同角色互不排队', async () => {
    const { gate } = setup({ roles: { a: 'team', b: 'team', c: 'other' } })
    const observed = []
    let firstResolve
    gate.register('team', {
        admit: async (id) => { observed.push([id, gate.active('team').map(row => row.sessionId).join(',')]); return { ok: true } },
        admitted: id => observed.push(`admitted:${id}`),
    })
    const first = gate.judge('a', info(1), {}, () => new Promise(resolve => { firstResolve = () => resolve(enter) }))
    while (!firstResolve) await new Promise(resolve => setImmediate(resolve))
    const second = gate.judge('b', info(2), {}, () => enter)
    const independent = gate.judge('c', info(3), {}, () => enter)
    await independent
    firstResolve()
    await first
    await second
    assert.deepEqual(observed, [['a', ''], 'admitted:a', ['b', 'a'], 'admitted:b'])
    assert.equal(observed[2][1], 'a', '第二次 admit 看见了第一轮 active')
    assert.equal(observed[1], 'admitted:a', '第二次 admit 发生在第一轮 admitted 同步调用之后')
})

test('准入超时后拒绝，同角色队列继续判下一个且迟到放行不补写 active', async t => {
    let resolveAdmit
    const { gate, usedTimers } = setup({ roles: { a: 'team', b: 'team' } })
    t.after(() => gate.dispose())
    const called = []
    gate.register('team', { admit: id => {
        called.push(id)
        return id === 'a' ? new Promise(resolve => { resolveAdmit = resolve }) : { ok: true }
    } })
    const result = gate.judge('a', info(4), {}, () => enter)
    await new Promise(resolve => setImmediate(resolve))
    const second = gate.judge('b', info(5), {}, () => enter)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(called, ['a'], '第二个同角色候选确实排在超时者后面')
    usedTimers.find(timer => timer.ms === 50).fn()
    assert.equal((await result).record.cause, 'timeout')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(called, ['a', 'b'], '不用等第一个 admit 返回就继续判下一个')
    assert.deepEqual(await second, { kind: 'allowed', decision: enter })
    assert.deepEqual(gate.active('team').map(row => [row.sessionId, row.turn]), [['b', 5]])
    gate.turnEnded('b', 5)
    resolveAdmit({ ok: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(gate.active('team'), [], '迟到的第一个 ok 不补写 active')
})

test('四种不可用原因分别报告，error、timeout、bad-shape 不受启动宽限影响，wait 不报', async () => {
    const { gate, reports, usedTimers } = setup({ roles: { s: 'team' } })
    let verdict = 'error'
    const off = gate.register('team', { admit: () => {
        if (verdict === 'error') throw new Error('boom')
        if (verdict === 'timeout') return new Promise(() => {})
        if (verdict === 'bad-shape') return {}
        return { wait: '正常等候' }
    } })
    for (const [index, cause] of ['error', 'timeout', 'bad-shape', 'wait'].entries()) {
        verdict = cause
        const pending = gate.judge('s', info(index + 1), {}, () => enter)
        if (cause === 'timeout') {
            await new Promise(resolve => setImmediate(resolve))
            usedTimers.findLast(timer => !timer.cleared).fn()
        }
        const result = await pending
        assert.equal(result.record.cause, cause)
        if (cause !== 'wait') assert.deepEqual(reports.at(-1).data, { role: 'team', cause, sessionId: 's', reason: result.record.reason })
    }
    assert.deepEqual(reports.map(row => row.data.cause), ['error', 'timeout', 'bad-shape'])
    off()
    assert.equal((await gate.judge('s', info(5), {}, () => enter)).record.cause, 'missing')
    assert.equal(reports.length, 3, '同一启动宽限仍只抑制 missing')

    let time = 10
    const missing = setup({ roles: { s: 'team' }, now: () => time, missingGraceMs: 5 })
    time += 5
    await missing.gate.judge('s', info(1), {}, () => enter)
    assert.deepEqual(missing.reports.map(row => row.data.cause), ['missing'])
})

test('waiting 落盘时取消只撤销本次新增，不删除原有等待责任', async () => {
    for (const hadWaiting of [false, true]) {
        const { gate, table } = setup({ roles: { s: 'team' } })
        gate.register('team', { admit: () => ({ wait: '稍后' }) })
        if (hadWaiting) await gate.judge('s', info(1), {}, () => enter)
        const before = gate.waiting('team')
        const waiting = table('waiting')
        const put = waiting.put
        let release
        waiting.put = async (key, value) => {
            await new Promise(resolve => { release = resolve })
            await put(key, value)
        }
        const controller = new AbortController()
        const pending = gate.judge('s', info(2), { signal: controller.signal }, () => enter)
        while (!release) await new Promise(resolve => setImmediate(resolve))
        controller.abort()
        waiting.put = put
        release()
        assert.deepEqual(await pending, { kind: 'canceled' })
        assert.deepEqual(gate.waiting('team'), before, '内存恢复取消前的等待责任')
        assert.deepEqual([...waiting.entries()].map(([, row]) => row), before, '持久化也不留下取消轮新建的等待项')
    }
})

test('排空中释放角色保留等待项，排空结束对账后退出叫醒', async () => {
    const roles = { s: 'team' }
    const drain = { active: true, hasPendingHeld: () => true }
    const { gate, table, deliveries } = setup({ roles, drain })
    gate.register('team', { admit: () => ({ wait: '稍后' }) })
    await gate.judge('s', info(8), {}, () => enter)
    roles.s = null
    await gate.reconcileSession('s')
    assert.equal(gate.waiting('team').length, 1, '排空屏障未释放时不能放弃等待责任')
    assert.equal([...table('waiting').entries()].length, 1)
    assert.equal(deliveries.length, 0)
    drain.active = false
    await gate.start()
    assert.deepEqual(gate.waiting('team'), [])
    assert.equal([...table('waiting').entries()].length, 0)
    assert.deepEqual(deliveries.map(row => row.message.key), ['turn-gate-s-8-exit'])
    await gate.start()
    assert.equal(deliveries.length, 1, '结束通知重复对账不重复叫醒')
})

test('wait 拒绝写 blocked/waiting；重复拦截保留 firstAt 并更新最新字段', async () => {
    let time = 10
    const { gate, table } = setup({ roles: { a: 'team' }, now: () => time })
    gate.register('team', { admit: async () => ({ wait: '满员' }) })
    const first = await gate.judge('a', info(1), {}, () => enter)
    time = 20
    const second = await gate.judge('a', info(2), {}, () => enter)
    assert.equal(first.record.cause, 'wait')
    assert.equal(gate.blockedTurn('a', 1).turn, 1)
    assert.deepEqual(gate.waiting('team')[0], { sessionId: 'a', role: 'team', cause: 'wait', reason: '满员', firstAt: 10, lastAt: 20, blockedTurn: 2 })
    assert.deepEqual([...table('blocked').entries()].map(([, row]) => row.turn), [1, 2])
    assert.equal(second.record.turn, 2)
})

test('下游 reject 删除此前真实拒绝建立的 waiting，内存和持久表均清除', async () => {
    const { gate, table } = setup({ roles: { a: 'team' } })
    let allow = false
    let admitted = 0
    gate.register('team', { admit: () => allow ? { ok: true } : { wait: '满员' }, admitted: () => admitted++ })
    const first = await gate.judge('a', info(1), {}, () => { assert.fail('准入拒绝不能调下游') })
    assert.equal(first.kind, 'blocked')
    const waiting = gate.waiting('team')
    assert.equal(waiting.length, 1, '先由真实准入拒绝建立等待责任')
    assert.equal(waiting[0].blockedTurn, 1)
    assert.deepEqual([...table('waiting').entries()].map(([, row]) => row), waiting)

    allow = true
    const rejected = { kind: 'reject', reason: 'downstream' }
    const result = await gate.judge('a', info(2), {}, () => rejected)
    assert.equal(result.decision, rejected, '下游拒绝对象原样交回')
    assert.equal(admitted, 0)
    assert.deepEqual(gate.waiting('team'), [], '删除原有的内存等待项')
    assert.deepEqual([...table('waiting').entries()], [], '删除原有的持久等待项')
    assert.deepEqual(gate.active('team').map(row => row.turn), [2], 'active 仍留给真实 turn/end 清理')
})

test('active、waiting、blockedTurn 返回独立副本，修改数组和记录不改变内部事实', async () => {
    const { gate, table } = setup({ roles: { running: 'team', waiting: 'team' } })
    gate.register('team', { admit: id => id === 'running' ? { ok: true } : { wait: '满员' } })
    await gate.judge('running', info(1), {}, () => enter)
    await gate.judge('waiting', info(2), {}, () => enter)
    const expectedActive = structuredClone(gate.active('team'))
    const expectedWaiting = structuredClone(gate.waiting('team'))
    const expectedBlocked = structuredClone(gate.blockedTurn('waiting', 2))
    const active = gate.active('team')
    const waiting = gate.waiting('team')
    Object.assign(active[0], { sessionId: '篡改', turn: 99, since: -1, judged: false })
    Object.assign(waiting[0], { sessionId: '篡改', role: 'other', reason: '篡改', blockedTurn: 99 })
    active.splice(0, 1, { sessionId: '伪造' })
    waiting.splice(0, 1, { sessionId: '伪造' })
    Object.assign(gate.blockedTurn('waiting', 2), { sessionId: '篡改', cause: 'nothing', reason: '篡改', turn: 99 })
    assert.deepEqual(gate.active('team'), expectedActive)
    assert.deepEqual(gate.waiting('team'), expectedWaiting)
    assert.deepEqual(gate.blockedTurn('waiting', 2), expectedBlocked, '内存命中的 blockedTurn 也是副本')

    const cold = { ...expectedBlocked, sessionId: 'cold', turn: 3 }
    const key = createHash('sha256').update('blocked\u0000cold\u00003').digest('hex')
    await table('blocked').put(key, cold)
    Object.assign(gate.blockedTurn('cold', 3), { reason: '篡改冷读', turn: 99 })
    assert.deepEqual(gate.blockedTurn('cold', 3), cold, '首次从持久表读出的记录也不能改写缓存')
    assert.deepEqual(table('blocked').get(key), cold)
})

for (const mode of ['同步抛错', '异步拒绝']) {
    test(`admitted ${mode}只报告失败，不撤销放行或阻塞同角色下一轮`, async () => {
        const { gate, reports } = setup({ roles: { a: 'team', b: 'team' } })
        let allow = false
        let rejectCallback
        const called = []
        gate.register('team', {
            admit: () => allow ? { ok: true } : { wait: '暂满' },
            admitted: id => {
                called.push(id)
                if (id !== 'a') return
                if (mode === '同步抛错') throw new Error('callback boom')
                return new Promise((_resolve, reject) => { rejectCallback = reject })
            },
        })
        await gate.judge('a', info(1), {}, () => enter)
        allow = true
        assert.deepEqual(await gate.judge('a', info(2), {}, () => enter), { kind: 'allowed', decision: enter })
        assert.deepEqual(await gate.judge('b', info(3), {}, () => enter), { kind: 'allowed', decision: enter })
        assert.deepEqual(called, ['a', 'b'], '同步函数体已调用，未等待异步结果就放行下一轮')
        if (mode === '异步拒绝') {
            assert.deepEqual(reports, [], '异步结果尚未返回')
            rejectCallback(new Error('callback boom'))
            await new Promise(resolve => setImmediate(resolve))
        }
        assert.deepEqual(gate.active('team').map(row => [row.sessionId, row.turn, row.judged]), [['a', 2, true], ['b', 3, true]])
        assert.deepEqual(gate.waiting('team'), [], '已放行的等待项正常删除')
        assert.equal(gate.blockedTurn('a', 2), null)
        assert.equal(reports.length, 1)
        assert.equal(reports[0].kind, 'core/turn-gate-admitted-failed')
        assert.deepEqual(reports[0].data, { role: 'team', sessionId: 'a', turn: 2 })
        assert.match(reports[0].text, /callback boom/)
        gate.dispose()
    })
}

test('存储失败仍拒绝、报告表名且 blockedTurn 由内存返回', async () => {
    const { gate, reports } = setup({ roles: { a: 'team' }, failTable: 'blocked' })
    gate.register('team', { admit: () => ({ wait: '稍后' }) })
    const result = await gate.judge('a', info(1), {}, () => enter)
    assert.equal(result.kind, 'blocked')
    assert.equal(gate.blockedTurn('a', 1).cause, 'wait')
    assert.ok(reports.some(row => row.kind === 'core/turn-gate-record-failed' && row.data.table === 'blocked'))
})

test('等待 admit 时取消返回 canceled 且不建等待记录', async () => {
    const { gate, usedTimers } = setup({ roles: { a: 'team' } })
    gate.register('team', { admit: () => new Promise(() => {}) })
    const controller = new AbortController()
    const result = gate.judge('a', info(1), { signal: controller.signal }, () => enter)
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()
    assert.deepEqual(await result, { kind: 'canceled' })
    assert.deepEqual(gate.waiting('team'), [])
    assert.equal(usedTimers[0].cleared, true)
})

test('同一域重新创建后可读 blocked/waiting；turnEnded 只删指定轮', async () => {
    const table = makeTables()
    const domain = { table }
    const deps = { domain, report: () => {}, now: () => 1, roleOf: () => 'team', requiresAdmission: role => role === 'team', drain: { active: false, hasPendingHeld: () => false }, resolveAgent: async () => ({ agent: { inbox: { nextTurn: [], nextStep: [] }, whenIdle: async () => {} } }), wakeCore: async () => ({ status: 'delivered' }), sessionExists: async () => true }
    const gate = createTurnGate(deps)
    gate.register('team', { admit: () => ({ wait: 'later' }) })
    await gate.judge('s', info(1), {}, () => enter)
    await gate.judge('s', info(2), {}, () => enter)
    const restarted = createTurnGate(deps)
    assert.equal(restarted.blockedTurn('s', 1).turn, 1)
    assert.equal(restarted.waiting('team')[0].blockedTurn, 2)
    gate.register // intentionally callable API stays frozen
    const activeGate = createTurnGate({ ...deps, roleOf: () => 'other' })
    await activeGate.judge('s', info(3), {}, () => enter)
    await activeGate.judge('s', info(4), {}, () => enter)
    activeGate.turnEnded('s', 3)
    assert.deepEqual(activeGate.active('other').map(row => row.turn), [4])
})

test('pendingInput 排除叫醒；恢复失败抛错且等待项保留', async () => {
    const onlyWake = { id: 'wake', source: { kind: 'turn-gate' } }
    const { gate } = setup({ roles: { s: 'team' }, agents: { s: { inbox: { nextTurn: [onlyWake], nextStep: [] }, whenIdle: async () => {} } } })
    gate.register('team', { admit: () => ({ wait: 'later' }) })
    await gate.judge('s', info(1), {}, () => enter)
    assert.deepEqual(await gate.pendingInput('s'), { inbox: false, held: false })
    const broken = setup({ roles: { s: 'team' }, resolveAgent: async () => ({ error: new Error('恢复失败') }) })
    broken.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await broken.gate.judge('s', info(1), {}, () => enter)
    await assert.rejects(broken.gate.pendingInput('s'), /恢复失败/)
    await assert.rejects(broken.gate.wake('s'), /恢复失败/)
    assert.equal(broken.gate.waiting('team').length, 1)
})

test('wake 各状态、等待空闲后按 blockedTurn 投递原样结果', async () => {
    const inbox = [{ id: 'm1', source: { kind: 'user' } }]
    let idleRelease
    let idleStarted
    const started = new Promise(resolve => { idleStarted = resolve })
    const blocked = new Promise(resolve => { idleRelease = resolve })
    const agent = { inbox: { nextTurn: inbox, nextStep: [] }, whenIdle: async () => { idleStarted(); await blocked } }
    const draining = setup({ roles: { s: 'team' }, drain: { active: true, hasPendingHeld: () => false }, agents: { s: agent } })
    draining.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await draining.gate.judge('s', info(1), {}, () => enter)
    assert.deepEqual(await draining.gate.wake('s'), { status: 'draining' })
    assert.equal(draining.gate.waiting('team').length, 1)
    assert.equal(draining.deliveries.length, 0)

    const empty = setup({ roles: { s: 'team' } })
    empty.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await empty.gate.judge('s', info(2), {}, () => enter)
    assert.deepEqual(await empty.gate.wake('s'), { status: 'nothing' })
    assert.equal(empty.gate.waiting('team').length, 0)

    const held = setup({ roles: { s: 'team' }, heldSessions: ['s'] })
    held.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await held.gate.judge('s', info(3), {}, () => enter)
    assert.deepEqual(await held.gate.wake('s'), { status: 'held' })
    assert.equal(held.gate.waiting('team').length, 1)

    const waking = setup({ roles: { s: 'team' }, agents: { s: agent }, deliveryResult: { status: 'duplicate' } })
    waking.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await waking.gate.judge('s', info(7), {}, () => enter)
    const result = waking.gate.wake('s')
    await started
    assert.equal(waking.deliveries.length, 0)
    idleRelease()
    assert.deepEqual(await result, { status: 'duplicate' })
    assert.deepEqual(waking.deliveries[0], { id: 's', message: {
        key: 'turn-gate-s-7', by: 'mind-framework-core',
    } })
})

test('wake 在等待期间发现排空或等待项删除后不投递；不同 blockedTurn 使用不同键', async () => {
    let active = false
    let release
    const agent = { inbox: { nextTurn: [{ id: 'm', source: { kind: 'user' } }], nextStep: [] }, whenIdle: () => new Promise(resolve => { release = resolve }) }
    const drain = { get active() { return active }, hasPendingHeld: () => false }
    const roles = { s: 'team' }
    const { gate, deliveries } = setup({ roles, agents: { s: agent }, drain })
    gate.register('team', { admit: () => ({ wait: 'later' }) })
    await gate.judge('s', info(1), {}, () => enter)
    const pending = gate.wake('s')
    while (!release) await new Promise(resolve => setImmediate(resolve))
    active = true
    release()
    assert.deepEqual(await pending, { status: 'draining' })
    assert.equal(deliveries.length, 0)

    active = false
    agent.whenIdle = () => new Promise(resolve => { release = resolve })
    const deleted = gate.wake('s')
    while (!release) await new Promise(resolve => setImmediate(resolve))
    roles.s = null
    await gate.reconcileSession('s')
    active = false
    release()
    assert.deepEqual(await deleted, { status: 'nothing' })
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].message.key, 'turn-gate-s-1-exit')
    deliveries.length = 0

    agent.whenIdle = async () => {}
    roles.s = 'team'
    await gate.judge('s', info(3), {}, () => enter)
    await gate.wake('s')
    await gate.judge('s', info(4), {}, () => enter)
    await gate.wake('s')
    assert.deepEqual(deliveries.map(item => item.message.key), ['turn-gate-s-3', 'turn-gate-s-4'])
})

test('wakeArrived 只为判定后新到的真实输入补叫', async () => {
    const arrived = { id: 'new', source: { kind: 'user' } }
    const original = { id: 'old', source: { kind: 'user' } }
    const agent = { inbox: { nextTurn: [original, arrived], nextStep: [{ id: 'wake', source: { kind: 'turn-gate' } }] }, whenIdle: async () => {} }
    const { gate, deliveries } = setup({ roles: { s: 'team' }, agents: { s: agent } })
    let verdict = { wait: 'later' }
    gate.register('team', { admit: () => verdict })
    await gate.judge('s', info(11), {}, () => enter)
    assert.deepEqual(await gate.wakeArrived('s', 11, ['old']), { status: 'delivered' })
    assert.equal(deliveries[0].message.key, 'turn-gate-s-11-arrived')
    agent.inbox.nextTurn = [original]
    await gate.judge('s', info(12), {}, () => enter)
    assert.deepEqual(await gate.wakeArrived('s', 12, ['old']), { status: 'nothing' })
    agent.inbox.nextTurn = []
    await gate.judge('s', info(13), {}, () => enter)
    assert.deepEqual(await gate.wakeArrived('s', 13, []), { status: 'nothing' })
    assert.equal(deliveries.length, 1)

    const heldIdle = Promise.withResolvers()
    const enteredIdle = Promise.withResolvers()
    agent.whenIdle = () => { enteredIdle.resolve(); return heldIdle.promise }
    const replaced = setup({ roles: { s: 'team' }, agents: { s: agent } })
    replaced.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await replaced.gate.judge('s', info(14), {}, () => enter)
    const oldCheck = replaced.gate.wakeArrived('s', 14, ['old'])
    await enteredIdle.promise
    await replaced.gate.judge('s', info(15), {}, () => enter)
    agent.inbox.nextTurn = [arrived]
    heldIdle.resolve()
    assert.deepEqual(await oldCheck, { status: 'nothing' })
    assert.deepEqual(replaced.deliveries, [])

    for (const state of ['running', 'cleared']) {
        const firstIdle = Promise.withResolvers()
        const secondIdle = Promise.withResolvers()
        const checking = Promise.withResolvers()
        const fake = { ...agent, status: 'idle', whenIdle: () => {
            if (++idleCalls === 1) { checking.resolve(); return firstIdle.promise }
            return secondIdle.promise
        } }
        let idleCalls = 0
        const check = setup({ roles: { s: 'team' }, agents: { s: fake } })
        verdict = { wait: 'later' }
        check.gate.register('team', { admit: () => verdict })
        await check.gate.judge('s', info(16), {}, () => enter)
        const pending = check.gate.wakeArrived('s', 16, ['old'])
        await checking.promise
        if (state === 'running') fake.status = 'running'
        else {
            verdict = { ok: true }
            await check.gate.judge('s', info(17), {}, () => enter)
        }
        firstIdle.resolve()
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(check.deliveries, [], state)
        if (state === 'running') {
            assert.equal(idleCalls, 2, '后一轮还在判准入时继续等')
            verdict = { ok: true }
            await check.gate.judge('s', info(17), {}, () => enter)
            fake.status = 'idle'
            secondIdle.resolve()
        }
        assert.deepEqual(await pending, { status: 'nothing' })
    }
})

test('recordNothing 记录空轮且只在确认无输入时删除等待项', async () => {
    const real = { id: 'real', source: { kind: 'user' } }
    const { gate, table } = setup({ roles: { s: 'team' }, agents: { s: { inbox: { nextTurn: [real], nextStep: [] }, whenIdle: async () => {} } } })
    gate.register('team', { admit: () => ({ wait: 'later' }) })
    await gate.judge('s', info(1), {}, () => enter)
    await gate.recordNothing('s', 2)
    assert.equal(gate.blockedTurn('s', 2).cause, 'nothing')
    assert.equal(gate.blockedTurn('s', 2).by, 'team')
    assert.equal(gate.waiting('team').length, 1)
    assert.equal([...table('waiting').entries()].length, 1)
    const empty = setup({ roles: { s: 'team' } })
    empty.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await empty.gate.judge('s', info(1), {}, () => enter)
    await empty.gate.recordNothing('s', 2)
    assert.equal(empty.gate.waiting('team').length, 0)
})

test('reconcileSession 角色释放出表并叫醒；会话不存在只删除，查询错误保留', async () => {
    let role = 'team'
    const { deliveries } = setup({ roles: {}, sessionExists: async id => id !== 'gone' })
    // 用可变角色映射验证由装配方触发的角色变化。
    const mutableTables = makeTables()
    const mutable = createTurnGate({ domain: { table: mutableTables }, report: () => {}, roleOf: () => role, requiresAdmission: value => value === 'team', drain: { active: false, hasPendingHeld: () => false }, resolveAgent: async () => ({ agent: { inbox: { nextTurn: [], nextStep: [] }, whenIdle: async () => {} } }), wakeCore: async (id, message) => { deliveries.push({ id, message }); return { status: 'delivered' } }, sessionExists: async () => true })
    mutable.register('team', { admit: () => ({ wait: 'later' }) })
    await mutable.judge('s', info(8), {}, () => enter)
    role = null
    await mutable.reconcileSession('s')
    assert.equal(mutable.waiting('team').length, 0)
    assert.equal(deliveries.at(-1).message.key, 'turn-gate-s-8-exit')

    const gone = setup({ roles: { gone: 'team' }, sessionExists: async () => false })
    gone.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await gone.gate.judge('gone', info(9), {}, () => enter)
    await gone.gate.reconcileSession('gone')
    assert.equal(gone.gate.waiting('team').length, 0)
    assert.equal(gone.deliveries.length, 0)

    const failed = setup({ roles: { s: 'team' }, sessionExists: async () => { throw new Error('查询坏了') } })
    failed.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await failed.gate.judge('s', info(10), {}, () => enter)
    await assert.rejects(failed.gate.reconcileSession('s'), /查询坏了/)
    assert.equal(failed.gate.waiting('team').length, 1)
})

test('dispose 在 admit 或 continueStep 等待时立即返回 disposed', async () => {
    let resolveAdmit
    const admission = setup({ roles: { s: 'team' } })
    admission.gate.register('team', { admit: () => new Promise(resolve => { resolveAdmit = resolve }) })
    const waitingAdmit = admission.gate.judge('s', info(30), {}, () => enter)
    while (!resolveAdmit) await new Promise(resolve => setImmediate(resolve))
    admission.gate.dispose()
    assert.deepEqual(await waitingAdmit, { kind: 'disposed' })
    resolveAdmit({ ok: true })

    const continued = setup({ roles: { s: 'team' } })
    continued.gate.register('team', { admit: () => ({ ok: true }) })
    let finishStep
    const waitingStep = continued.gate.judge('s', info(31), {}, () => new Promise(resolve => { finishStep = resolve }))
    while (!finishStep) await new Promise(resolve => setImmediate(resolve))
    continued.gate.dispose()
    assert.deepEqual(await waitingStep, { kind: 'disposed' })
    finishStep(enter)
})

test('start 对账逐会话隔离错误；dispose 令在途 wake 与后续 judge 停止', async () => {
    let release
    const waitingRows = [
        { sessionId: 'broken', role: 'team', cause: 'wait', reason: 'x', firstAt: 1, lastAt: 1, blockedTurn: 3 },
        { sessionId: 'released', role: 'team', cause: 'wait', reason: 'x', firstAt: 1, lastAt: 1, blockedTurn: 1 },
        { sessionId: 'missing', role: 'team', cause: 'wait', reason: 'x', firstAt: 1, lastAt: 1, blockedTurn: 2 },
    ]
    const table = makeTables()
    const waitingId = sessionId => createHash('sha256').update(`waiting\u0000${sessionId}`).digest('hex')
    for (const row of waitingRows) await table('waiting').put(waitingId(row.sessionId), row)
    const reports = []
    const drain = { active: false, hasPendingHeld: () => false }
    const g = createTurnGate({ domain: { table }, report: (kind, detail) => reports.push({ kind, ...detail }), roleOf: id => id === 'released' ? null : 'team', requiresAdmission: role => role === 'team', drain, resolveAgent: async () => ({ agent: { inbox: { nextTurn: [{ id: 'm', source: { kind: 'user' } }], nextStep: [] }, whenIdle: () => new Promise(resolve => { release = resolve }) } }), wakeCore: async () => ({ status: 'delivered' }), sessionExists: async id => { if (id === 'broken') throw new Error('lookup'); return id !== 'missing' } })
    await g.start()
    assert.equal(g.waiting('team').some(row => row.sessionId === 'released'), false)
    assert.equal(table('waiting').get(waitingId('released')), undefined)
    assert.equal(g.waiting('team').some(row => row.sessionId === 'missing'), false)
    assert.equal(table('waiting').get(waitingId('missing')), undefined)
    assert.equal(g.waiting('team').some(row => row.sessionId === 'broken'), true)
    assert.ok(reports.some(row => row.kind === 'core/turn-gate-reconcile-failed' && row.data.sessionId === 'broken'))

    const waitAgent = { inbox: { nextTurn: [{ id: 'm', source: { kind: 'user' } }], nextStep: [] }, whenIdle: () => new Promise(resolve => { release = resolve }) }
    const gateSetup = setup({ roles: { s: 'team' }, agents: { s: waitAgent } })
    gateSetup.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await gateSetup.gate.judge('s', info(20), {}, () => enter)
    const waking = gateSetup.gate.wake('s')
    while (!release) await new Promise(resolve => setImmediate(resolve))
    gateSetup.gate.dispose()
    release()
    assert.deepEqual(await waking, { status: 'disposed' })
    assert.deepEqual(await gateSetup.gate.judge('s', info(21), {}, () => enter), { kind: 'disposed' })
    assert.deepEqual(await gateSetup.gate.wake('s'), { status: 'disposed' })
    assert.equal(gateSetup.deliveries.length, 0)
})

test('speaker 扩展字段按出处合同接受，未知 kind 抛 TypeError', async () => {
    const { gate } = setup({ roles: { s: 'team' } })
    gate.register('team', { admit: () => ({ ok: true }) })
    const rich = { ...info(1), inputs: [{ sourceKind: 'user', speaker: { kind: 'user', label: 'x' } }, { sourceKind: 'user', speaker: { kind: 'session', sessionId: 's', title: 't' } }] }
    assert.equal((await gate.judge('s', rich, {}, () => enter)).kind, 'allowed')
    assert.equal((await gate.judge('s', { ...info(3), inputs: [{ sourceKind: 'user', speaker: { kind: 'unknown' } }] }, {}, () => enter)).kind, 'allowed', '出处查不到来源的 unknown 也要认')
    await assert.rejects(gate.judge('s', { ...info(2), inputs: [{ sourceKind: 'user', speaker: { kind: 'mystery' } }] }, {}, () => enter), TypeError)
})

test('角色在判定期间释放时按新角色放行且不留旧等待记录', async () => {
    let role = 'team'
    let resolveAdmit
    const table = makeTables()
    const gate = createTurnGate({ domain: { table }, report: () => {}, roleOf: () => role, requiresAdmission: value => value === 'team', drain: { active: false, hasPendingHeld: () => false }, resolveAgent: async () => ({ agent: {} }), wakeCore: async () => ({ status: 'delivered' }), sessionExists: async () => true })
    gate.register('team', { admit: () => new Promise(resolve => { resolveAdmit = resolve }) })
    const pending = gate.judge('s', info(1), {}, () => enter)
    while (!resolveAdmit) await new Promise(resolve => setImmediate(resolve))
    role = null
    resolveAdmit({ wait: '旧角色原因' })
    assert.equal((await pending).kind, 'allowed')
    assert.equal(gate.waiting('team').length, 0)
    assert.deepEqual(gate.active('team'), [], '在跑的轮不记在已释放的旧角色下')
    assert.equal([...table('waiting').entries()].length, 0)
})

test('判定期间换成另一准入角色时记录归新角色并说明角色变化', async () => {
    let role = 'team'
    let resolveAdmit
    const gate = createTurnGate({ domain: { table: makeTables() }, report: () => {}, roleOf: () => role, requiresAdmission: value => value === 'team' || value === 'other', drain: { active: false, hasPendingHeld: () => false }, resolveAgent: async () => ({ agent: {} }), wakeCore: async () => ({ status: 'delivered' }), sessionExists: async () => true })
    gate.register('team', { admit: () => new Promise(resolve => { resolveAdmit = resolve }) })
    gate.register('other', { admit: () => ({ wait: 'new' }) })
    const pending = gate.judge('s', info(1), {}, () => enter)
    while (!resolveAdmit) await new Promise(resolve => setImmediate(resolve))
    role = 'other'
    resolveAdmit({ wait: 'old' })
    const result = await pending
    assert.equal(result.kind, 'blocked')
    assert.equal(result.record.by, 'other')
    assert.equal(result.record.reason, '角色在判定期间变了')
    assert.equal(gate.waiting('other')[0].role, 'other')
    assert.deepEqual(gate.waiting('team'), [])
})

test('whenIdle 等待期间再被拦时叫醒使用新的 blockedTurn', async () => {
    let idleRelease
    const agent = { inbox: { nextTurn: [{ id: 'm', source: { kind: 'user' } }], nextStep: [] }, whenIdle: () => new Promise(resolve => { idleRelease = resolve }) }
    const { gate, deliveries } = setup({ roles: { s: 'team' }, agents: { s: agent } })
    gate.register('team', { admit: () => ({ wait: 'later' }) })
    await gate.judge('s', info(1), {}, () => enter)
    const waking = gate.wake('s')
    while (!idleRelease) await new Promise(resolve => setImmediate(resolve))
    await gate.judge('s', info(2), {}, () => enter)
    idleRelease()
    assert.deepEqual(await waking, { status: 'delivered' })
    assert.equal(deliveries[0].message.key, 'turn-gate-s-2')
})

test('recordNothing 读取失败与 held 输入都保留 waiting', async () => {
    const broken = setup({ roles: { s: 'team' }, resolveAgent: async () => ({ error: new Error('read failed') }) })
    broken.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await broken.gate.judge('s', info(1), {}, () => enter)
    await assert.rejects(broken.gate.recordNothing('s', 2), /read failed/)
    assert.equal(broken.gate.waiting('team').length, 1)
    const held = setup({ roles: { s: 'team' }, heldSessions: ['s'] })
    held.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await held.gate.judge('s', info(1), {}, () => enter)
    await held.gate.recordNothing('s', 2)
    assert.equal(held.gate.waiting('team').length, 1)
})

test('exit wake 投递失败报告已删除等待项及原因', async () => {
    for (const failure of [{ status: 'unavailable', reason: 'offline' }, new Error('transport broke')]) {
        const reports = []
        const tables = makeTables()
            const record = { sessionId: 's', role: 'team', cause: 'wait', reason: 'later', firstAt: 1, lastAt: 1, blockedTurn: 1 }
        const key = createHash('sha256').update('waiting\u0000s').digest('hex')
        await tables('waiting').put(key, record)
        const restarted = createTurnGate({ domain: { table: tables }, report: (kind, detail) => reports.push({ kind, ...detail }), roleOf: () => null, requiresAdmission: role => role === 'team', drain: { active: false, hasPendingHeld: () => false }, resolveAgent: async () => ({ agent: { inbox: { nextTurn: [{ id: 'm', source: { kind: 'user' } }], nextStep: [] }, whenIdle: async () => {} } }), wakeCore: async () => { if (failure instanceof Error) throw failure; return failure }, sessionExists: async () => true })
        await restarted.reconcileSession('s')
        const report = reports.find(row => row.kind === 'core/turn-gate-exit-wake-failed')
        assert.ok(report)
        assert.match(report.text, /等待项已删、叫醒没投出去/)
        assert.match(report.text, /原输入要等下一次输入才会被处理/)
        assert.equal(report.data.reason, failure instanceof Error ? 'transport broke' : 'offline')
        assert.equal(tables('waiting').get(key), undefined)
    }
})

test('同角色排队取消与 continueStep 期间取消均返回 canceled', async () => {
    const { gate } = setup({ roles: { a: 'team', b: 'team' } })
    let releaseAdmit
    gate.register('team', { admit: id => id === 'a' ? new Promise(resolve => { releaseAdmit = resolve }) : ({ ok: true }) })
    const first = gate.judge('a', info(1), {}, () => enter)
    while (!releaseAdmit) await new Promise(resolve => setImmediate(resolve))
    const controller = new AbortController()
    const queued = gate.judge('b', info(2), { signal: controller.signal }, () => enter)
    controller.abort()
    assert.deepEqual(await queued, { kind: 'canceled' })
    releaseAdmit({ ok: true })
    await first
    const continued = setup({ roles: { s: 'team' } })
    continued.gate.register('team', { admit: () => ({ ok: true }) })
    let finish
    const signal = new AbortController()
    const pending = continued.gate.judge('s', info(3), { signal: signal.signal }, () => new Promise(resolve => { finish = resolve }))
    while (!finish) await new Promise(resolve => setImmediate(resolve))
    signal.abort()
    assert.deepEqual(await pending, { kind: 'canceled' })
    finish(enter)
})

test('waiting 写失败与删除失败均有记录失败报告', async () => {
    for (const operation of ['put', 'delete']) {
        const tables = makeTables()
        const reports = []
        const domain = { table: name => {
            const table = tables(name)
            if (name !== 'waiting') return table
            return { ...table, [operation]: async () => { throw new Error(`waiting ${operation} failed`) } }
        } }
        const gate = createTurnGate({ domain, report: (kind, detail) => reports.push({ kind, ...detail }), roleOf: () => 'team', requiresAdmission: role => role === 'team', drain: { active: false, hasPendingHeld: () => false }, resolveAgent: async () => ({ agent: { inbox: { nextTurn: [], nextStep: [] }, whenIdle: async () => {} } }), wakeCore: async () => ({ status: 'delivered' }), sessionExists: async () => true })
        gate.register('team', { admit: () => ({ wait: 'later' }) })
        if (operation === 'delete') await gate.judge('s', info(1), {}, () => enter)
        else await gate.judge('s', info(1), {}, () => enter)
        if (operation === 'delete') await gate.judge('s', info(2), { bypass: 'surface' }, () => ({ kind: 'reject' }))
        assert.ok(reports.some(row => row.kind === 'core/turn-gate-record-failed' && row.data.table === 'waiting'))
    }
})

test('收件箱暂空、输入已被领取正在判准入时，wake 等会话空闲再核对，不删等待责任', async () => {
    // 被拦的那一步把输入领走了，判完才放回；这期间另一成员空闲触发的 wake 不能把“暂时空箱”当成没有输入。
    const original = { id: 'm-claimed', source: { kind: 'task-result' } }
    let markIdle
    let idleWaits = 0
    const becameIdle = new Promise(resolve => { markIdle = resolve })
    const agent = { inbox: { nextTurn: [], nextStep: [] }, whenIdle: async () => { idleWaits += 1; await becameIdle } }
    const ctx = setup({ roles: { s: 'team' }, agents: { s: agent } })
    ctx.gate.register('team', { admit: () => ({ wait: '已经有 1 个成员在跑' }) })
    await ctx.gate.judge('s', info(2), {}, () => enter)
    assert.equal(ctx.gate.waiting('team').length, 1)
    const woke = ctx.gate.wake('s')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(idleWaits, 1, '先等会话空闲，不在空箱时早退')
    assert.equal(ctx.gate.waiting('team').length, 1, '等空闲期间等待责任还在')
    // 判完被拦：核心把领取的输入放回，会话转空闲。
    agent.inbox.nextTurn.push(original)
    markIdle()
    assert.deepEqual(await woke, { status: 'delivered' })
    assert.equal(ctx.deliveries.length, 1, '放回的输入有人叫醒')
    assert.equal(ctx.deliveries[0].message.key, 'turn-gate-s-2')
    assert.equal(ctx.gate.waiting('team').length, 1, '等待记录留到真正放行时才清')
})

test('会话空闲且确实没有输入时，wake 才删等待并交回 nothing', async () => {
    let idleWaits = 0
    const agent = { inbox: { nextTurn: [], nextStep: [] }, whenIdle: async () => { idleWaits += 1 } }
    const ctx = setup({ roles: { s: 'team' }, agents: { s: agent } })
    ctx.gate.register('team', { admit: () => ({ wait: 'later' }) })
    await ctx.gate.judge('s', info(4), {}, () => enter)
    assert.deepEqual(await ctx.gate.wake('s'), { status: 'nothing' })
    assert.equal(idleWaits, 1, '删之前等过空闲')
    assert.equal(ctx.gate.waiting('team').length, 0)
    assert.equal(ctx.deliveries.length, 0)
})
