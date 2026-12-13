import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QuotaGate, gateRecordSchema, quotaLedgerSchema, reportKinds, sessionAfter, wakeMarker, wakeText } from '../executor/quota.js'
import { createProvenance } from '../core/provenance.js'

/** 2026-03-10 北京时间某一刻。 */
const bj = (hh, mm, ss = 0) => Date.UTC(2026, 2, 10, hh - 8, mm, ss)

/** 手动推进的时钟。 */
function clock(start) {
    let now = start
    const timers = new Set()
    return {
        now: () => now,
        setTimer: (fn, ms) => {
            const timer = { at: now + Math.max(0, ms), fn }
            timers.add(timer)
            return timer
        },
        clearTimer: timer => timers.delete(timer),
        timers,
        async advance(ms) {
            const until = now + ms
            while (true) {
                const due = [...timers].filter(timer => timer.at <= until).sort((left, right) => left.at - right.at)[0]
                if (due === undefined) break
                timers.delete(due)
                now = Math.max(now, due.at)
                await due.fn()
            }
            now = until
        },
    }
}

function gate({ stored, probe = async () => ({ status: 'unknown', via: null }), wake, config, sessionState, save, category = 'cli', product = 'Gemini API', start = bj(21, 17, 20) } = {}) {
    const time = clock(start)
    const saved = []
    const woken = []
    const reports = []
    const quota = new QuotaGate({ usageQuery: false, ...config }, {
        category,
        product,
        report: (kind, detail) => { reports.push({ kind, ...detail }) },
        load: () => stored,
        save: (record) => { saved.push(structuredClone(record)); return save?.(record) },
        probe,
        mainSessionId: () => 'main',
        // 给用户看的时间按框架核心的时区写（不读进程环境）；这里固定北京时间，测试不随本机时区变。
        timezone: () => 'Asia/Shanghai',
        roleOf: sessionId => (sessionId.startsWith('background') ? 'background' : null),
        wake: wake ?? (async (sessionId, request) => {
            woken.push({ sessionId, ...request })
            // 被唤醒的那一轮：带着唤醒的话开始，正常结束。
            setImmediate(() => {
                quota.turnStarted(sessionId, request.text)
                quota.turnCarries(sessionId)
                quota.turnFinished(sessionId, true)
            })
            return { status: 'delivered' }
        }),
        ...sessionState === undefined ? {} : { sessionState },
        ...time,
    })
    return { quota, time, saved, woken, reports }
}

/** 一个可以挂住的异步步骤：每次调用先挂住，测试放开一次才继续；`calls` 记下每次收到的参数。 */
function pausable(run = () => undefined) {
    const calls = []
    const gates = []
    let waiters = []
    return {
        calls,
        fn: async (...args) => {
            calls.push(args)
            const waited = new Promise(settle => gates.push(settle))
            waiters.splice(0).forEach(settle => settle())
            await waited
            return run(...args)
        },
        /** 等它真的停在一次调用上（已经停着就马上交回）。 */
        hung: () => (gates.length > 0 ? Promise.resolve() : new Promise(settle => waiters.push(settle))),
        release: () => gates.shift()?.(),
    }
}

/** 只在匹配的某次写盘上挂住（`match` 看写进去的那份记录），别的照常写完；记下每次写进去的记录。 */
function pausableSave(match) {
    const calls = []
    const gates = []
    let waiters = []
    return {
        calls,
        fn: async (record) => {
            calls.push(record)
            if (!match(record)) return
            const waited = new Promise(settle => gates.push(settle))
            waiters.splice(0).forEach(settle => settle())
            await waited
        },
        hung: () => (gates.length > 0 ? Promise.resolve() : new Promise(settle => waiters.push(settle))),
        release: () => gates.shift()?.(),
    }
}

/** 一条存下来的恢复记录：s 的唤醒已经交出（`wake` 可换），结果本进程不知道。 */
function storedRecovery(wake = 'delivered') {
    return {
        state: 'open',
        updatedAt: bj(21, 10),
        last: {
            outageId: 'q-old',
            since: bj(21, 0),
            recoveredAt: bj(21, 10),
            via: 'probe',
            rateLimitType: null,
            resetsAt: null,
            sessions: {
                s: {
                    firstAt: bj(21, 0), lastAt: bj(21, 1), rejected: 1, delivered: 0, pending: 1,
                    sources: ['user'], interrupted: [], wake, wokeAt: bj(21, 5), answeredAt: null, attempts: 1,
                },
            },
        },
    }
}

test('报告的类别跟着执行方编号：账号用不了报 cli/account-unavailable，恢复后没回过一轮报 cli/wake-unanswered', async () => {
    assert.deepEqual(reportKinds('cli'), { wakeUnanswered: 'cli/wake-unanswered', account: 'cli/account-unavailable' })
    const { quota, time, reports } = gate({ wake: async () => ({ status: 'unavailable', reason: 'NO_DELIVERY' }) })
    await quota.load()
    quota.close({ cause: 'account', reason: 'x' })
    const account = reports.filter(item => item.kind === 'cli/account-unavailable')
    assert.equal(account.length, 1)
    assert.match(account[0].text, /Gemini API 账号用不了（x）/)
    quota.reject('main', { pending: 1, sources: ['user'] })
    quota.recover('probe')
    await quota.waking
    assert.deepEqual(reports.filter(item => item.kind === 'cli/wake-unanswered'), [], '没到核对时间')
    await time.advance(15 * 60_000)
    const unanswered = reports.filter(item => item.kind === 'cli/wake-unanswered')
    assert.equal(unanswered.length, 1)
    assert.equal(unanswered[0].sessionId, 'main')
    assert.match(unanswered[0].text, /到现在还没回过一轮：唤醒的话交不出去/)
})

test('账号停用时新用户输入异步探测，恢复后按序各唤醒一次，并沿用原来的存储记录', async () => {
    const probes = []
    const { quota, time, saved, woken } = gate({
        probe: async request => {
            probes.push(request)
            return { status: 'allowed', via: 'model' }
        },
    })
    quota.close({ cause: 'account', model: 'opus' })
    quota.reject('first', { delivered: 1, userInputIds: ['u1'] })
    await time.advance(1)
    assert.equal(probes.length, 0)
    quota.reject('first', { pending: 2, userInputIds: ['u1', 'u2', 'u3'] })
    quota.reject('main', { pending: 1, userInputIds: ['u4'] })
    quota.reject('last', { pending: 1, userInputIds: ['u5'] })
    assert.equal(probes.length, 0, '先返回预拦结果，再执行探测')
    await time.advance(0)
    await quota.waking
    await quota.writes

    assert.deepEqual(probes, [{ model: 'opus', rateLimitType: null, cause: 'account' }])
    assert.equal(quota.limited(), false)
    assert.equal(quota.record.last.via, 'probe')
    assert.deepEqual(woken.map(wake => wake.sessionId), ['main', 'first', 'last'])
    const sessions = quota.record.last.sessions
    assert.deepEqual([sessions.first.delivered, sessions.first.pending], [1, 2])
    assert.ok(Object.values(sessions).every(ledger => ledger.wake === 'answered' && ledger.attempts === 1))
    assert.ok(saved.length > 0)
    for (const record of saved) {
        assert.equal(gateRecordSchema.safeParse(record).success, true)
        assert.equal(Object.hasOwn(record, 'seenUserInputs'), false)
        assert.equal(Object.hasOwn(record, 'userProbePending'), false)
    }

    await time.advance(1)
    quota.close({ cause: 'account' })
    quota.reject('main', { pending: 1, userInputIds: ['u4'] })
    assert.equal(quota.userProbePending, true, '新一轮停用重新登记输入')
    quota.stop()
    assert.equal(quota.seenUserInputs.size, 0)
    assert.equal(quota.userProbePending, false)
    await time.advance(0)
    assert.equal(probes.length, 1)
})

test('账号探测已排队或正在执行时合并触发，60 秒后只接受新用户输入', async () => {
    const probe = pausable(() => ({ status: 'unknown', via: null }))
    const { quota, time } = gate({ probe: probe.fn })
    quota.close({ cause: 'account' })
    quota.reject('s', { delivered: 1, userInputIds: ['failed'] })
    quota.reject('s', { pending: 1, userInputIds: ['failed', ''] })
    await time.advance(0)
    assert.equal(probe.calls.length, 0, '首轮失败已登记，随后带出旧消息也不触发')

    quota.reject('s', { pending: 2, userInputIds: ['queued'] })
    const timer = [...time.timers][0]
    quota.reject('s', { pending: 3, userInputIds: ['queued-again'] })
    assert.equal([...time.timers][0], timer, '同一计时器执行排队中的探测')
    assert.equal(timer.at, time.now())
    const running = time.advance(0)
    await probe.hung()
    quota.reject('s', { pending: 4, userInputIds: ['in-flight'] })
    assert.equal(quota.userProbePending, false)
    assert.equal(probe.calls.length, 1)
    assert.equal(time.timers.size, 0)
    probe.release()
    await running

    const [regular] = time.timers
    assert.equal(regular.at, time.now() + 600_000)
    await time.advance(59_999)
    quota.reject('s', { pending: 5, userInputIds: ['cooldown'] })
    assert.equal([...time.timers][0], regular, '节流时保留常规探测')
    await time.advance(1)
    quota.reject('s', { pending: 6, sources: ['reflection'], userInputIds: ['queued', 'queued-again', 'in-flight', 'cooldown'] })
    assert.equal([...time.timers][0], regular, '后台新消息顺带旧用户消息时不触发')
    quota.reject('s', { pending: 7, userInputIds: ['fresh'] })
    assert.equal([...time.timers][0].at, time.now())
    const next = time.advance(0)
    await probe.hung()
    assert.equal(probe.calls.length, 2)
    probe.release()
    await next
    quota.stop()
})

test('用量停用有无重置时间都保留原定时器，即使有新用户输入', async () => {
    for (const resetDelay of [null, 60_000]) {
        const { quota, time } = gate()
        quota.close({ cause: 'usage', resetsAt: resetDelay === null ? null : time.now() + resetDelay })
        const timers = [...time.timers]
        quota.reject('s', { pending: 1, userInput: true, userInputIds: ['u1'] })
        await time.advance(0)
        assert.deepEqual([...time.timers], timers)
        assert.equal(quota.record.lastProbeAt, null)
        quota.stop()
    }
})

test('通用额度信号：rejected 关上闸门并记下恢复时间与限额类型，allowed 恢复', async () => {
    const { quota } = gate()
    await quota.load()
    quota.observe({ status: 'rejected', resetsAt: bj(22, 0), rateLimitType: 'daily' })
    const record = quota.snapshot()
    assert.equal(record.state, 'limited')
    assert.equal(record.resetsAt, bj(22, 0))
    assert.equal(record.rateLimitType, 'daily')
    quota.observe({ status: 'allowed' })
    assert.equal(quota.limited(), false)
    assert.equal(quota.snapshot().last.via, 'event')
})

test('唤醒的话：认不出的限额类型写服务名，给了说法就写说法', () => {
    const ledger = { firstAt: bj(21, 17, 20), lastAt: bj(21, 30, 21), rejected: 3, delivered: 0, pending: 1, sources: [], interrupted: [], wake: 'pending', wokeAt: null, answeredAt: null }
    const outage = { outageId: 'qabc', recoveredAt: bj(21, 37, 20), rateLimitType: 'daily' }
    assert.match(wakeText(ledger, outage, bj(21, 37, 20), 'Asia/Shanghai', { product: 'Gemini API' }), /Gemini API 的额度在 21:17–21:37 用完/)
    assert.match(wakeText(ledger, outage, bj(21, 37, 20), 'Asia/Shanghai', { product: 'Gemini API', windowWords: { daily: '今天的额度' } }), /今天的额度在 21:17–21:37 用完/)
})

test('按会话里的事件判断时用传进来的 asksModel：总是返回 false 时 answeredAt 一直是 null', () => {
    const { resolve } = createProvenance({ readEvents: async () => [] })
    const marker = wakeMarker('qabc')
    const input = value => ({ role: 'user', source: { kind: 'user', intent: 'prompt' }, content: [{ type: 'text', text: value }] })
    const events = [
        { type: 'turn/start', time: bj(21, 0), data: { turn: 1 } },
        { type: 'user/message', time: bj(21, 0), data: input(`${marker}（系统转交）`) },
        { type: 'turn/end', time: bj(21, 1), data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    assert.deepEqual(sessionAfter(events, { since: bj(20, 0), marker, asksModel: () => false }), { answeredAt: null, woken: true, busy: false })
    // 默认取 ./plan.js 的 asksModel：这条是提问，正常结束就算答过。
    assert.equal(sessionAfter(events, { since: bj(20, 0), marker, resolve }).answeredAt, bj(21, 1))
    events[1].data = input('/compact 保留第三章')
    events[1].data.source.speaker = { kind: 'user' }
    assert.equal(sessionAfter(events, { since: bj(20, 0), marker, resolve }).answeredAt, bj(21, 1))
    events[1].data.source.principal = { kind: 'owner' }
    assert.equal(sessionAfter(events, { since: bj(20, 0), marker, resolve }).answeredAt, null)
})

test('handedOver：改成 handed-over、从复查和 longTurns 里删掉、放掉等待，之前报过"没接上"的按同一 subject 补报 resolved；再调不再报', async () => {
    // 唤醒次数用完，这一轮记成 failed，核对时报"没接上"。
    const { quota, reports } = gate({ config: { wakeAttempts: 0 } })
    await quota.load()
    quota.close({ resetsAt: null })
    quota.reject('s', { pending: 2 })
    quota.recover('probe')
    await quota.waking
    assert.equal(quota.snapshot().last.sessions.s.wake, 'failed')
    quota.verify()
    const reported = reports.filter(item => item.kind === 'cli/wake-unanswered' && item.data?.resolved !== true)
    assert.equal(reported.length, 1, '核对时报了没接上')
    // 交接：状态在第一个 await 以前就改好；等着这一轮的放掉。
    quota.recheck.add('s')
    quota.longTurns.add('s')
    const wait = quota.waitEnd('s', { wakeOnly: true })
    const done = quota.handedOver('s')
    assert.equal(quota.snapshot().last.sessions.s.wake, 'handed-over', '第一个 await 以前就改好')
    assert.equal(await wait.promise, 'handed-over', '等这一轮的放掉')
    await done
    assert.equal(quota.recheck.has('s'), false, '从复查里删掉')
    assert.equal(quota.longTurns.has('s'), false, '从 longTurns 里删掉')
    assert.equal(quota.nextWake(), undefined, '队列不再挑它')
    const resolved = reports.filter(item => item.kind === 'cli/wake-unanswered' && item.data?.resolved === true)
    assert.equal(resolved.length, 1, '补报一条 resolved')
    assert.equal(resolved[0].data.subject, reported[0].data.subject, '同一个 subject')
    assert.match(resolved[0].text, /已交给准入方/)
    assert.equal(quota.snapshot().last.sessions.s.wake, 'handed-over')
    await quota.handedOver('s')
    assert.equal(reports.filter(item => item.kind === 'cli/wake-unanswered' && item.data?.resolved === true).length, 1, '已经交接过的再调不重报')
})

test('handedOver 只管这次恢复里的有积压的会话：没有这个会话、已经答过、不唤醒的都不做事', async () => {
    const empty = gate()
    await empty.quota.load()
    await empty.quota.handedOver('nope')
    assert.equal(empty.quota.snapshot().last, null)

    const answered = gate()
    await answered.quota.load()
    answered.quota.close({ resetsAt: null })
    answered.quota.reject('s', { pending: 1 })
    answered.quota.recover('probe')
    await answered.quota.waking
    assert.equal(answered.quota.snapshot().last.sessions.s.wake, 'answered')
    await answered.quota.handedOver('s')
    assert.equal(answered.quota.snapshot().last.sessions.s.wake, 'answered', '已答过的不动')

    const deferred = gate()
    await deferred.quota.load()
    deferred.quota.close({ resetsAt: null })
    deferred.quota.reject('background-1', { pending: 1 })
    deferred.quota.recover('probe')
    await deferred.quota.waking
    assert.equal(deferred.quota.snapshot().last.sessions['background-1'].wake, 'deferred')
    await deferred.quota.handedOver('background-1')
    assert.equal(deferred.quota.snapshot().last.sessions['background-1'].wake, 'deferred', '不唤醒的不动')
})

test('wakeOne 在交唤醒前写盘的等待点被交接：不再交唤醒、不登记等待、不加复查', async () => {
    const saver = pausableSave(record => record.last?.sessions?.s?.wake === 'delivered')
    const { quota, woken } = gate({ save: saver.fn })
    await quota.load()
    quota.close({ resetsAt: null })
    quota.reject('s', { pending: 1 })
    quota.recover('probe')
    await saver.hung()
    const done = quota.handedOver('s')
    assert.equal(quota.snapshot().last.sessions.s.wake, 'handed-over')
    saver.release()
    await done
    await quota.waking
    assert.equal(quota.snapshot().last.sessions.s.wake, 'handed-over')
    assert.equal(woken.length, 0, '唤醒没有交出去')
    assert.equal(quota.endWaiters.get('s'), undefined, '没有再登记等待')
    assert.equal(quota.recheck.has('s'), false, '没有加进复查')
    assert.equal(saver.calls.some(record => record.last?.sessions?.s?.wake === 'unavailable' || record.last?.sessions?.s?.wake === 'failed'), false, '没有按投递结果记下别的状态')
})

test('wakeOne 在唤醒的投递结果回来以后被交接：撤掉刚登记的等待，不按投递结果改状态', async () => {
    const deliver = pausable(() => ({ status: 'delivered' }))
    const { quota } = gate({ wake: deliver.fn })
    await quota.load()
    quota.close({ resetsAt: null })
    quota.reject('s', { pending: 1 })
    quota.recover('probe')
    await deliver.hung()
    assert.equal(quota.endWaiters.get('s')?.length, 1, '投递前已经登记了等待')
    const wait = quota.waitEnd('s', { wakeOnly: true })
    const done = quota.handedOver('s')
    assert.equal(await wait.promise, 'handed-over', '等待被放掉')
    deliver.release()
    await done
    await quota.waking
    assert.equal(quota.snapshot().last.sessions.s.wake, 'handed-over')
    assert.equal(quota.endWaiters.get('s'), undefined, '等待清掉了')
})

test('wakeOne 在读会话事件的等待点被交接：不记答过、不再交唤醒', async () => {
    const state = pausable(() => ({ answeredAt: null, busy: false }))
    const { quota, woken } = gate({ stored: storedRecovery('delivered'), sessionState: state.fn })
    await quota.load()
    await state.hung()
    assert.equal(state.calls.length, 1, '重启后先按会话里的实际事件判断')
    const done = quota.handedOver('s')
    state.release()
    await done
    await quota.waking
    assert.equal(quota.snapshot().last.sessions.s.wake, 'handed-over')
    assert.equal(quota.snapshot().last.sessions.s.attempts, 1, '没有再加一次唤醒')
    assert.equal(woken.length, 0)
    assert.equal(quota.endWaiters.get('s'), undefined)
})

for (const phase of ['读会话事件', '投递唤醒']) {
    test(`旧 wakeOne ${phase}挂起期间切换 outage，迟到结果不改新旧状态`, async () => {
        const pause = pausable(() => phase === '读会话事件'
            ? { answeredAt: bj(21, 20), busy: false }
            : { status: 'unavailable', reason: '旧投递失败' })
        const r = gate(phase === '读会话事件'
            ? { stored: storedRecovery('delivered'), sessionState: pause.fn }
            : { wake: pause.fn })
        await r.quota.load()
        if (phase === '投递唤醒') {
            r.quota.close({ resetsAt: null })
            r.quota.reject('s', { pending: 1 })
            r.quota.recover('probe')
        }
        await pause.hung()
        const oldWave = r.quota.record.last
        const oldLedger = structuredClone(oldWave.sessions.s)
        const waking = r.quota.waking
        await r.time.advance(1_000)
        r.quota.close({ resetsAt: null })
        r.quota.recover('probe')
        assert.notEqual(r.quota.snapshot().last.outageId, oldWave.outageId)
        // 新恢复的积压交给准入方，旧异步结果回来后不能重新叫醒或覆盖这份责任。
        await r.quota.handedOver('s')
        await r.quota.writes
        const before = r.quota.snapshot()
        const saved = r.saved.length
        const reports = structuredClone(r.reports)
        pause.release()
        await waking
        await r.quota.writes
        assert.deepEqual(oldWave.sessions.s, oldLedger, '旧账本不被迟到 answered/unavailable 覆盖')
        assert.deepEqual(r.quota.snapshot(), before, '新 outage 不受旧结果污染')
        assert.equal(r.saved.length, saved, '不为旧结果再写盘')
        assert.deepEqual(r.reports, reports)
        assert.equal(pause.calls.length, 1, '没有重查或重投')
        assert.deepEqual(r.woken, [])
        assert.equal(r.quota.endWaiters.size, 0)
        assert.equal(r.quota.recheck.size, 0)
        assert.equal(r.quota.longTurns.size, 0)
        r.quota.stop()
    })
}

test('记录里的 held、handed-over 写盘以后重新读得进来；不认识的值拒掉', () => {
    const base = {
        firstAt: bj(21, 0), lastAt: bj(21, 1), rejected: 1, delivered: 0, pending: 1,
        sources: [], interrupted: [], wake: 'held', wokeAt: bj(21, 5), answeredAt: null, attempts: 1,
    }
    assert.equal(quotaLedgerSchema.parse(base).wake, 'held')
    assert.equal(quotaLedgerSchema.parse({ ...base, wake: 'handed-over' }).wake, 'handed-over')
    assert.throws(() => quotaLedgerSchema.parse({ ...base, wake: '接上了' }))
    const record = {
        state: 'open', outageId: null, since: null, resetsAt: null, rateLimitType: null, model: null,
        lastProbeAt: null, probeVia: null, windows: {}, backlog: {},
        last: {
            outageId: 'q1', since: bj(21, 0), recoveredAt: bj(21, 10), via: 'probe',
            rateLimitType: null, resetsAt: null,
            sessions: { held: { ...base }, handed: { ...base, wake: 'handed-over' } },
        },
        updatedAt: bj(21, 10),
    }
    const parsed = gateRecordSchema.parse(record)
    assert.equal(parsed.last.sessions.held.wake, 'held')
    assert.equal(parsed.last.sessions.handed.wake, 'handed-over')
})

test('nextWake、启动时的复查、核对都跳过 handed-over', async () => {
    const stored = storedRecovery('handed-over')
    stored.last.sessions.p = {
        firstAt: bj(21, 2), lastAt: bj(21, 3), rejected: 1, delivered: 0, pending: 1,
        sources: ['user'], interrupted: [], wake: 'pending', wokeAt: null, answeredAt: null, attempts: 0,
    }
    const { quota, woken, reports } = gate({ stored })
    await quota.load()
    assert.equal(quota.recheck.has('s'), false, '启动时的复查跳过它')
    assert.equal(quota.nextWake(), 'p', '队列挑的是待唤醒的 p')
    await quota.waking
    assert.deepEqual(woken.map(item => item.sessionId), ['p'])
    quota.verify()
    assert.equal(reports.filter(item => item.kind === 'cli/wake-unanswered').length, 0, '核对不报它')
})

test('之后又额度用完：新的积压另记，不碰已经交给准入方的那条', async () => {
    const { quota, time } = gate({ config: { wakeAttempts: 0 } })
    await quota.load()
    quota.close({ resetsAt: null })
    quota.reject('s', { pending: 1 })
    quota.recover('probe')
    await quota.waking
    await quota.handedOver('s')
    const before = quota.snapshot().last.outageId
    assert.equal(quota.snapshot().last.sessions.s.wake, 'handed-over')
    await time.advance(1_000)
    quota.close({ resetsAt: null })
    assert.equal(quota.snapshot().last.sessions.s.wake, 'handed-over', '不碰这条')
    assert.deepEqual(quota.snapshot().backlog, {}, '交给准入方的不并进新的积压')
    quota.reject('s', { pending: 1 })
    assert.equal(quota.snapshot().backlog.s.rejected, 1, '新的积压另记')
    quota.recover('probe')
    await quota.waking
    const after = quota.snapshot().last
    assert.notEqual(after.outageId, before)
    assert.equal(after.sessions.s.wake, 'failed', '新的一次恢复照常唤醒（这次唤醒次数用完）')
})
