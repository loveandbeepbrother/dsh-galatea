/**
 * CLI 执行方：起进程前的容量闸——进程位、等内存、报告、中止和配置热改。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createCapacity } from '../capacity.js'

/** 手动推进的时钟：测试里按需前进，不真的等。 */
function createClock(start) {
    let current = start
    return {
        now: () => current,
        advance: ms => { current += ms },
    }
}

/**
 * 假的 `sleep`：把每次等待记下来，由测试一步步放行（放行时时钟先前进 `ms`）。
 * 中止时和真的 `sleep` 一样提前结束，以 `signal.reason` 拒绝。
 */
function createSleeper(clock) {
    const waits = []
    function sleep(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(signal.reason ?? new Error('aborted'))
                return
            }
            const entry = {
                ms,
                /** 放行这一次等待：时钟前进，等待结束。 */
                release() {
                    stopListening()
                    clock.advance(ms)
                    resolve()
                },
            }
            function stopListening() {
                const at = waits.indexOf(entry)
                if (at >= 0) waits.splice(at, 1)
                signal?.removeEventListener?.('abort', onAbort)
            }
            function onAbort() {
                stopListening()
                reject(signal.reason ?? new Error('aborted'))
            }
            waits.push(entry)
            signal?.addEventListener?.('abort', onAbort, { once: true })
        })
    }
    return { waits, sleep }
}

/** 让排着的事落地：`acquire` 的循环全在微任务里，让出一轮宏任务就够。 */
function flush() {
    return new Promise(resolve => setImmediate(resolve))
}

/** 放行一次等待（时钟前进一档），让 `acquire` 走到下一次等待。 */
async function stepOnce(sleeper) {
    const next = sleeper.waits[0]
    assert.ok(next !== undefined, '应该有一次等待在等放行')
    next.release()
    await flush()
}

/** 一套测试用的容量闸：配置值放在 `state` 里可以随时改，内存、时钟、等待都是假的。 */
function setup({ max = 2, minFree = 1024, free = 2048 } = {}) {
    const clock = createClock(1_000_000)
    const sleeper = createSleeper(clock)
    const state = { max, minFree, free }
    const reports = []
    const capacity = createCapacity({
        maxProcesses: () => state.max,
        minFreeMB: () => state.minFree,
        freeMB: () => state.free,
        report: (kind, detail) => reports.push({ kind, detail }),
        now: clock.now,
        sleep: sleeper.sleep,
    })
    return { capacity, state, clock, sleeper, reports }
}

test('进程位：maxProcesses 是 2，三个会话依次 acquire，前两个马上拿到，第三个等一个 release 才拿到；release 调两次不会多放一个位', async () => {
    const { capacity } = setup({ max: 2 })
    const releaseA = await capacity.acquire('s-1')
    const releaseB = await capacity.acquire('s-2')
    assert.equal(capacity.running(), 2)
    assert.equal(capacity.waiting(), 0)

    let releaseC = null
    const pendingC = capacity.acquire('s-3').then(release => { releaseC = release })
    await flush()
    assert.equal(releaseC, null, '位满了，第三个先排着')
    assert.equal(capacity.running(), 2)
    assert.equal(capacity.waiting(), 1)

    releaseA()
    await flush()
    assert.equal(typeof releaseC, 'function', '有人 release 就叫醒队头')
    assert.equal(capacity.running(), 2)
    assert.equal(capacity.waiting(), 0)

    releaseA()
    await flush()
    assert.equal(capacity.running(), 2, 'release 调两次只算一次')

    releaseB()
    releaseC()
    await flush()
    assert.equal(capacity.running(), 0)
    await pendingC
})

test('免进程位：共享位已满且有人排队，主会话仍能放行', async () => {
    const { capacity } = setup({ max: 1 })
    const releaseHolder = await capacity.acquire('worker')
    const queued = capacity.acquire('team')
    assert.equal(capacity.running(), 1)
    assert.equal(capacity.waiting(), 1)

    let releaseHub
    const hub = capacity.acquire('hub', { bypassSlots: true }).then(release => { releaseHub = release })
    await flush()
    assert.equal(typeof releaseHub, 'function')
    assert.equal(capacity.running(), 1)
    assert.equal(capacity.waiting(), 1)

    releaseHub()
    releaseHub()
    assert.equal(capacity.running(), 1)
    assert.equal(capacity.waiting(), 1)

    releaseHolder()
    const releaseQueued = await queued
    assert.equal(capacity.running(), 1)
    assert.equal(capacity.waiting(), 0)
    releaseQueued()
    assert.equal(capacity.running(), 0)
    await hub
})

test('免进程位：主会话仍等内存、报告，并在余量恢复后放行', async () => {
    const { capacity, state, clock, sleeper, reports } = setup({ max: 1 })
    const releaseHolder = await capacity.acquire('worker')
    state.free = 512
    const hub = capacity.acquire('hub', { bypassSlots: true })
    await flush()
    assert.equal(capacity.running(), 1)
    assert.equal(capacity.waiting(), 0)
    assert.equal(sleeper.waits.length, 1)
    assert.equal(sleeper.waits[0].ms, 15_000)

    clock.advance(10 * 60_000 - 15_000)
    await stepOnce(sleeper)
    assert.deepEqual(reports.map(({ kind, detail }) => [kind, detail.data]), [
        ['cli/waiting-memory', { subject: 'hub', waitedMs: 600_000, freeMB: 512, minFreeMB: 1024 }],
    ])
    assert.equal(capacity.running(), 1)

    state.free = 1024
    await stepOnce(sleeper)
    assert.equal(capacity.waiting(), 0)
    const releaseHub = await hub
    assert.equal(sleeper.waits.length, 0)
    releaseHub()
    assert.equal(capacity.running(), 1)
    releaseHolder()
    assert.equal(capacity.running(), 0)
})

test('免进程位：主会话等待内存时可中止，共享位计数不变', async () => {
    const { capacity, state, sleeper } = setup({ max: 1 })
    const releaseHolder = await capacity.acquire('worker')
    state.free = 512
    const controller = new AbortController()
    const hub = capacity.acquire('hub', { signal: controller.signal, bypassSlots: true })
    await flush()
    assert.equal(sleeper.waits.length, 1)

    const reason = new Error('主会话停止等待内存')
    controller.abort(reason)
    await assert.rejects(hub, error => error === reason)
    assert.equal(sleeper.waits.length, 0)
    assert.equal(capacity.running(), 1)
    assert.equal(capacity.waiting(), 0)
    releaseHolder()
    assert.equal(capacity.running(), 0)
})

test('先来后到：排着的两个会话，先排的先拿到进程位', async () => {
    const { capacity } = setup({ max: 1 })
    const releaseFirst = await capacity.acquire('s-1')
    const order = []
    const second = capacity.acquire('s-2').then(release => { order.push('s-2'); return release })
    const third = capacity.acquire('s-3').then(release => { order.push('s-3'); return release })
    await flush()
    assert.equal(capacity.waiting(), 2)

    releaseFirst()
    const releaseSecond = await second
    assert.deepEqual(order, ['s-2'], '先排的先拿到')
    assert.equal(capacity.running(), 1)
    assert.equal(capacity.waiting(), 1)

    releaseSecond()
    const releaseThird = await third
    assert.deepEqual(order, ['s-2', 's-3'])
    assert.equal(capacity.running(), 1)
    releaseThird()
    await flush()
    assert.equal(capacity.running(), 0)
    assert.equal(capacity.waiting(), 0)
})

test('内存不够：等内存时不占进程位，别的会话能先拿到；内存够了以后它再拿到', async () => {
    const { capacity, state, sleeper } = setup({ max: 1, minFree: 1024, free: 512 })
    const waiting = capacity.acquire('s-1')
    await flush()
    assert.equal(capacity.running(), 0, '发现内存不够就把进程位让回去')
    assert.equal(capacity.waiting(), 0, '在等内存，不在排队里')
    assert.equal(sleeper.waits.length, 1)
    assert.equal(sleeper.waits[0].ms, 15_000, '默认每 15 秒看一次内存')

    state.free = 2048
    const releaseOther = await capacity.acquire('s-2')
    assert.equal(capacity.running(), 1, '位让出来了，别的会话能先拿到')

    await stepOnce(sleeper)
    assert.equal(capacity.waiting(), 1, '内存够了，但它回来时位在别人手里')
    assert.equal(capacity.running(), 1)

    releaseOther()
    const releaseWaiting = await waiting
    assert.equal(capacity.running(), 1)
    releaseWaiting()
    assert.equal(capacity.running(), 0)
})

test('等内存的报告：等满 10 分钟报第一次，之后每小时报一次，文字和 data 对；没等满不报', async () => {
    const { capacity, state, sleeper, reports } = setup({ max: 2, minFree: 1024, free: 512 })
    const waiting = capacity.acquire('s-1')
    await flush()
    assert.equal(reports.length, 0, '刚开始等，还没满 10 分钟')

    for (let step = 0; step < 39; step += 1) await stepOnce(sleeper)
    assert.equal(reports.length, 0, '等了 9 分 45 秒，不报')

    await stepOnce(sleeper)
    assert.equal(reports.length, 1)
    const first = reports[0]
    assert.equal(first.kind, 'cli/waiting-memory')
    assert.equal(first.detail.text, '会话 s-1 等内存起 CLI 进程，已经等了 10 分钟，现在余 512 MB，要 1024 MB')
    assert.deepEqual(first.detail.data, { subject: 's-1', waitedMs: 600_000, freeMB: 512, minFreeMB: 1024 })

    for (let step = 0; step < 239; step += 1) await stepOnce(sleeper)
    assert.equal(reports.length, 1, '差 15 秒满一小时，不报')

    await stepOnce(sleeper)
    assert.equal(reports.length, 2)
    const second = reports[1]
    assert.equal(second.kind, 'cli/waiting-memory')
    assert.equal(second.detail.text, '会话 s-1 等内存起 CLI 进程，已经等了 70 分钟，现在余 512 MB，要 1024 MB')
    assert.deepEqual(second.detail.data, { subject: 's-1', waitedMs: 4_200_000, freeMB: 512, minFreeMB: 1024 })

    state.free = 2048
    await stepOnce(sleeper)
    const release = await waiting
    release()
    assert.equal(capacity.running(), 0)
})

test('中止：排队中、等内存中都能中止，队列和进程位都干净；已经中止的直接拒绝', async () => {
    const queued = setup({ max: 1, minFree: 1024, free: 2048 })
    const releaseHolder = await queued.capacity.acquire('s-1')
    const stopQueued = new AbortController()
    const pendingQueued = queued.capacity.acquire('s-2', { signal: stopQueued.signal })
    await flush()
    assert.equal(queued.capacity.waiting(), 1)
    stopQueued.abort(new Error('用户停了'))
    await assert.rejects(pendingQueued, error => error.message === '用户停了')
    assert.equal(queued.capacity.waiting(), 0, '中止的会话从队列里去掉')
    assert.equal(queued.capacity.running(), 1, '进程位还是 s-1 的')
    releaseHolder()
    await flush()
    assert.equal(queued.capacity.running(), 0)

    const blocked = setup({ max: 1, minFree: 1024, free: 512 })
    const stopMemory = new AbortController()
    const pendingMemory = blocked.capacity.acquire('s-3', { signal: stopMemory.signal })
    await flush()
    assert.equal(blocked.capacity.running(), 0)
    assert.equal(blocked.sleeper.waits.length, 1)
    stopMemory.abort(new Error('等内存时被停了'))
    await assert.rejects(pendingMemory, error => error.message === '等内存时被停了')
    assert.equal(blocked.capacity.running(), 0, '没占着进程位')
    assert.equal(blocked.capacity.waiting(), 0, '也没留在队列里')
    assert.equal(blocked.sleeper.waits.length, 0, '等待也结束了')

    const stopped = setup({ max: 2, minFree: 1024, free: 2048 })
    await assert.rejects(stopped.capacity.acquire('s-4', { signal: { aborted: true, reason: new Error('早就停了') } }), error => error.message === '早就停了')
    await assert.rejects(stopped.capacity.acquire('s-5', { signal: { aborted: true } }), error => error.message === 'aborted')
    assert.equal(stopped.capacity.running(), 0)
    assert.equal(stopped.capacity.waiting(), 0)
})

test('配置热改：maxProcesses 从 1 改成 2 以后，下一次 acquire 按 2 算', async () => {
    const { capacity, state } = setup({ max: 1, minFree: 1024, free: 2048 })
    const releaseFirst = await capacity.acquire('s-1')
    const pendingSecond = capacity.acquire('s-2')
    await flush()
    assert.equal(capacity.waiting(), 1)

    state.max = 2
    const releaseThird = await capacity.acquire('s-3')
    assert.equal(capacity.running(), 2, '按新的 2 算，第三个不用等')
    assert.equal(capacity.waiting(), 1, '第二个还在排，没人 release')

    releaseFirst()
    const releaseSecond = await pendingSecond
    assert.equal(capacity.running(), 2)
    releaseFirst()
    await flush()
    assert.equal(capacity.running(), 2, '多调一次 release 不加位')

    releaseSecond()
    releaseThird()
    await flush()
    assert.equal(capacity.running(), 0)
})

test('内存余量可以异步给；查不出来（抛错）时当作够，不挡会话', async () => {
    const asyncCapacity = createCapacity({ maxProcesses: () => 1, minFreeMB: () => 100, freeMB: async () => 500 })
    const release = await asyncCapacity.acquire('s-async')
    assert.equal(asyncCapacity.running(), 1)
    release()
    const broken = createCapacity({ maxProcesses: () => 1, minFreeMB: () => 100, freeMB: async () => { throw new Error('查不到') } })
    const again = await broken.acquire('s-broken')
    assert.equal(broken.running(), 1)
    again()
})

function deferred() {
    let resolve
    const promise = new Promise(done => { resolve = done })
    return { promise, resolve }
}

function queueFixture(t, overrides = {}) {
    const records = new Map()
    const wakes = []
    const reports = []
    const clock = createClock(1_000_000)
    const store = {
        waiters: async () => [...records.values()],
        putWaiter: async (id, record) => { records.set(id, record) },
        deleteWaiter: async id => { records.delete(id) },
    }
    const capacity = createCapacity({
        maxProcesses: () => 1,
        minFreeMB: () => 100,
        freeMB: async () => 200,
        now: clock.now,
        titleOf: id => `标题 ${id}`,
        report: (kind, detail) => reports.push({ kind, ...detail }),
        onWake: (id, { key }) => { wakes.push({ id, key }); return { status: 'woken' } },
        pendingInput: async () => ({ inbox: true, held: false }),
        store,
        ...overrides,
    })
    t.after(() => capacity.close())
    return { capacity, records, store, wakes, reports, clock }
}

test('统一分配：异步内存检查完成后，轮前领位和旧 acquire 共享上限', async t => {
    const memory = deferred()
    const { capacity } = queueFixture(t, { freeMB: () => memory.promise })
    const first = capacity.tryReserveForTurn('first', { turn: 1 })
    const second = capacity.tryReserveForTurn('second', { turn: 1 })
    let releaseLegacy
    const legacy = capacity.acquire('legacy').then(release => { releaseLegacy = release })
    memory.resolve(200)
    assert.deepEqual(await first, { ok: true })
    assert.deepEqual(await second, { ok: false, reason: 'slot' })
    assert.equal(capacity.running(), 1)
    assert.equal(releaseLegacy, undefined)
    const release = capacity.claimTurn('first', 1)
    assert.equal(capacity.claimTurn('first', 1), null)
    assert.equal(capacity.running(), 1)
    assert.equal(capacity.snapshot().holders[0].sessionId, 'first')
    release()
    await legacy
    assert.equal(capacity.running(), 1)
    releaseLegacy()
})

test('会话卸载时取消尚未完成的轮前内存检查', async t => {
    const memory = deferred()
    const { capacity } = queueFixture(t, { freeMB: () => memory.promise })
    const pending = capacity.tryReserveForTurn('session', { turn: 1 })
    capacity.disposeSession('session')
    memory.resolve(200)
    await assert.rejects(pending, /aborted/)
    assert.equal(capacity.running(), 0)
    assert.equal(capacity.claimTurn('session', 1), null)
})

test('回箱刷盘期间释放的槽会马上重排，等 whenIdle 后只叫醒一次', async t => {
    const saved = deferred()
    const idle = deferred()
    const wakes = []
    const records = new Map()
    const { capacity, clock } = queueFixture(t, {
        store: {
            waiters: () => [...records.values()],
            async putWaiter(id, record) {
                if (id === 'first') await saved.promise
                records.set(id, record)
            },
            deleteWaiter: async id => { records.delete(id) },
        },
        onWake: (id, { key }) => { wakes.push({ id, key }); return { status: 'woken' } },
    })
    const release = await capacity.acquire('holder')
    assert.deepEqual(await capacity.tryReserveForTurn('first', { turn: 1 }), { ok: false, reason: 'slot' })
    release()
    await flush()
    const enqueued = capacity.enqueueWaiter('first', { reason: 'slot', agent: { whenIdle: () => idle.promise } })
    await flush()
    assert.equal(capacity.running(), 0)
    assert.equal(wakes.length, 0)
    saved.resolve()
    await enqueued
    await capacity.enqueueWaiter('second', { reason: 'slot' })
    assert.equal(capacity.running(), 1)
    assert.equal(wakes.length, 0)
    assert.equal(capacity.queueOf('first').position, 1)
    assert.equal(capacity.queueOf('first').since, clock.now())
    idle.resolve()
    await flush()
    assert.equal(wakes.length, 1)
    assert.match(wakes[0].key, /^cli-slot-wake:first:/)
    assert.deepEqual(await capacity.tryReserveForTurn('unrelated', { turn: 1 }), { ok: false, reason: 'slot' })
    assert.deepEqual(await capacity.tryReserveForTurn('first', { turn: 2 }), { ok: true })
    assert.equal(records.has('first'), false)
    assert.equal(capacity.queueOf('first'), null)
    assert.equal(capacity.queueOf('second').position, 1)
    capacity.releaseTurn('first', 2)
    await flush()
    assert.deepEqual(wakes.map(({ id }) => id), ['first', 'second'])
})

test('预约 TTL 和 held 归还槽位，保留 FIFO、since 与持久等待责任', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const wakes = []
    const { capacity, records, clock } = queueFixture(t, {
        onWake(id, { key }) {
            wakes.push({ id, key })
            return { status: id === 'held' ? 'held' : 'woken' }
        },
    })
    const release = await capacity.acquire('holder')
    await capacity.enqueueWaiter('expired', { reason: 'slot' })
    const original = clock.now()
    clock.advance(1)
    await capacity.enqueueWaiter('held', { reason: 'slot' })
    await capacity.enqueueWaiter('last', { reason: 'slot' })
    await capacity.enqueueWaiter('expired', { reason: 'slot' })
    release()
    await flush()
    assert.deepEqual(wakes.map(({ id }) => id), ['expired'])
    t.mock.timers.tick(30_000)
    await flush()
    assert.deepEqual(wakes.map(({ id }) => id), ['expired', 'held', 'last'])
    assert.equal(capacity.queueOf('expired').since, original)
    assert.equal(capacity.queueOf('expired').position, 1)
    assert.equal(records.get('held').reason, 'slot')
    assert.deepEqual(await capacity.tryReserveForTurn('last', { turn: 2 }), { ok: true })
    capacity.releaseTurn('last', 2)
    await capacity.restoreWaiters()
    await flush()
    assert.equal(wakes.at(-1).id, 'expired')
    assert.notEqual(wakes.at(-1).key, wakes[0].key)
})

test('TTL 只覆盖投递到领位，轮前领位经任意长准备仍可 claim，dispose 释放该会话其余轮位', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const idle = deferred()
    const { capacity, wakes } = queueFixture(t, { maxProcesses: () => 2 })
    await capacity.enqueueWaiter('session', { reason: 'slot', agent: { whenIdle: () => idle.promise } })
    t.mock.timers.tick(45_000)
    assert.equal(capacity.running(), 1)
    assert.deepEqual(wakes, [])
    idle.resolve()
    await flush()
    assert.deepEqual(await capacity.tryReserveForTurn('session', { turn: 2 }), { ok: true })
    assert.deepEqual(await capacity.tryReserveForTurn('session', { turn: 3 }), { ok: true })
    t.mock.timers.tick(60_000)
    assert.equal(capacity.running(), 2)
    const release = capacity.claimTurn('session', 2)
    capacity.disposeSession('session')
    assert.equal(capacity.claimTurn('session', 3), null)
    assert.equal(capacity.running(), 1)
    release()
    assert.equal(capacity.running(), 0)
})

test('重启核对待开轮输入，空记录消警，按 since 恢复，未知状态保留持久记录', async t => {
    const { capacity, records, reports, wakes } = queueFixture(t, {
        pendingInput(id) {
            if (id === 'unknown') throw new Error('读取失败')
            return { inbox: id === 'inbox', held: id === 'held' }
        },
    })
    for (const [sessionId, since] of [['inbox', 30], ['gone', 10], ['held', 20], ['unknown', 15]]) {
        records.set(sessionId, { sessionId, since, reason: 'slot' })
    }
    await capacity.restoreWaiters()
    await flush()
    assert.deepEqual(wakes.map(({ id }) => id), ['held'])
    assert.deepEqual(capacity.snapshot().waiters.map(({ sessionId }) => sessionId), ['held', 'inbox'])
    assert.equal(records.has('gone'), false)
    assert.equal(records.has('unknown'), true)
    assert.deepEqual(reports.find(report => report.sessionId === 'gone')?.data, { subject: 'gone', resolved: true })
})

test('唤醒 unavailable 时，仅清除核对过没有真实输入的等待项', async t => {
    const { capacity, records, reports } = queueFixture(t, {
        pendingInput: async id => ({ inbox: id === 'pending', held: false }),
        onWake: async () => ({ status: 'unavailable' }),
    })
    await capacity.enqueueWaiter('pending', { reason: 'slot' })
    await capacity.enqueueWaiter('gone', { reason: 'slot' })
    await flush()
    assert.equal(capacity.running(), 0)
    assert.equal(records.has('pending'), true)
    assert.equal(records.has('gone'), false)
    assert.equal(capacity.queueOf('pending').position, 1)
    assert.deepEqual(reports.find(report => report.sessionId === 'gone')?.data, { subject: 'gone', resolved: true })
})

test('主会话的内存等待在共享槽满时也能恢复和领位', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let free = 200
    const { capacity, wakes } = queueFixture(t, {
        freeMB: () => free,
        bypassSlotsOf: id => id === 'hub',
    })
    const release = await capacity.acquire('holder')
    free = 10
    assert.deepEqual(await capacity.tryReserveForTurn('hub', { turn: 1, bypassSlots: true }), { ok: false, reason: 'memory' })
    await capacity.enqueueWaiter('hub', { reason: 'memory' })
    await flush()
    assert.deepEqual(wakes, [])
    free = 200
    t.mock.timers.tick(15_000)
    await flush()
    assert.equal(wakes.at(-1).id, 'hub')
    assert.equal(capacity.running(), 1)
    assert.deepEqual(await capacity.tryReserveForTurn('hub', { turn: 2, bypassSlots: true }), { ok: true })
    capacity.claimTurn('hub', 2)()
    assert.equal(capacity.running(), 1)
    release()
})

test('等位满 30 分钟发占位和排队名单，去重、刷新，领位时消警', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const { capacity, clock, reports } = queueFixture(t)
    const release = await capacity.acquire('holder')
    await capacity.enqueueWaiter('first', { reason: 'slot' })
    clock.advance(29 * 60_000)
    t.mock.timers.tick(60_000)
    assert.deepEqual(reports, [])
    clock.advance(60_000)
    t.mock.timers.tick(60_000)
    assert.equal(reports[0].kind, 'cli/waiting-slot')
    assert.match(reports[0].text, /占位：标题 holder（holder） 30 分钟。排队：标题 first（first） 30 分钟/)
    assert.deepEqual(reports[0].data, {
        subject: 'first',
        persistent: true,
        waitedMs: 30 * 60_000,
        position: 1,
        maxProcesses: 1,
        holders: capacity.snapshot().holders,
        waiters: capacity.snapshot().waiters,
    })
    t.mock.timers.tick(60_000)
    assert.equal(reports.length, 1)
    await capacity.enqueueWaiter('second', { reason: 'slot' })
    t.mock.timers.tick(60_000)
    assert.equal(reports.length, 2)
    assert.match(reports[1].text, /标题 second/)
    clock.advance(60 * 60_000)
    t.mock.timers.tick(60_000)
    assert.equal(reports.filter(report => report.sessionId === 'first').length, 3)
    release()
    await capacity.tryReserveForTurn('first', { turn: 2 })
    assert.deepEqual(reports.at(-1).data, { subject: 'first', resolved: true })
})
