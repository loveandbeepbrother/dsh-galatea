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
