import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ACCOUNT_ERRORS, ACCOUNT_REPORT, QuotaGate, WAKE_UNANSWERED, clockText, eventWindows, limitSignal, openState, usageWindows } from '../quota.js'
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

function gate({ stored, probe = async () => ({ status: 'unknown', via: null }), wake, config, sessionState, start = bj(21, 17, 20) } = {}) {
    const time = clock(start)
    const saved = []
    const woken = []
    const reports = []
    const quota = new QuotaGate({ usageQuery: false, ...config }, {
        report: (kind, detail) => { reports.push({ kind, ...detail }) },
        load: () => stored,
        save: (record) => { saved.push(structuredClone(record)) },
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

test('北京时间：不随进程时区，不在同一天时写上日期', () => {
    assert.equal(clockText(1773153000 * 1000, bj(21, 19, 21), 'Asia/Shanghai'), '22:30')
    assert.equal(clockText(1773153000 * 1000, bj(21, 19, 21), 'Asia/Tokyo'), '23:30', '按给的时区写，不按进程环境')
    assert.equal(clockText(Date.UTC(2026, 2, 14, 0, 0), bj(21, 19, 21), 'Asia/Shanghai'), '3月14日 08:00')
})

test('rate_limit_event 的窗口：每次带全部窗口时都记下，只有当前窗口时记那一个；用量查询按百分比换成占比', () => {
    assert.deepEqual(eventWindows({
        status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.91, resetsAt: 1773153000,
        unifiedWindows: { five_hour: { utilization: 0.91, resetsAt: 1773153000, status: 'allowed_warning' }, seven_day: { utilization: 0.4, resetsAt: 1794000000 } },
    }), {
        five_hour: { utilization: 0.91, resetsAt: 1773153000000, status: 'allowed_warning' },
        seven_day: { utilization: 0.4, resetsAt: 1794000000000, status: null },
    })
    assert.deepEqual(eventWindows({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.8, resetsAt: 1794000000 }), {
        seven_day: { utilization: 0.8, resetsAt: 1794000000000, status: 'allowed_warning' },
    })
    assert.deepEqual(eventWindows({ status: 'allowed' }), {})
    assert.equal(usageWindows({ rate_limits_available: false, rate_limits: null }), null)
    assert.deepEqual(usageWindows({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 95, resets_at: '2026-03-10T14:30:00.000Z' }, seven_day: null, model_scoped: [] } }), {
        five_hour: { utilization: 0.95, resetsAt: 1773153000000, status: null },
    })
})

test('后台会话（角色 background）的积压恢复后不唤醒，后台思考自己顺延；按角色认，不看来源名；被打断过后台一轮的照样唤醒', async () => {
    const { quota, woken } = gate()
    await quota.load()
    quota.close({ resetsAt: 1773153000000, rateLimitType: 'five_hour', model: 'opus' })
    quota.reject('background-thinking', { pending: 1, sources: ['whatever-name'] })
    quota.reject('main', { pending: 1, sources: ['reflection'] })
    quota.reject('background-other', { pending: 1, sources: [] })
    quota.interrupted('background-other', '后台任务有了结果')
    quota.recover('probe')
    await quota.waking
    assert.deepEqual(woken.map(wake => wake.sessionId).sort(), ['background-other', 'main'], '中枢里来自自省的留言照样唤醒')
    assert.equal(quota.snapshot().last.sessions['background-thinking'].wake, 'deferred')
})

test('已经过去的恢复时间不当作最晚时间（否则一到点又打开）；不知道恢复时间时靠每 10 分钟查一次', async () => {
    const { quota, time } = gate({ probe: async () => ({ status: 'allowed', via: 'model' }) })
    await quota.load()
    quota.close({ resetsAt: bj(21, 0), rateLimitType: 'five_hour' })
    assert.equal(quota.snapshot().resetsAt, null)
    await time.advance(9 * 60_000)
    assert.equal(quota.limited(), true)
    await time.advance(60_000)
    assert.equal(quota.limited(), false)
    assert.equal(quota.snapshot().last.via, 'probe')
})

test('转交入口说这个键已经交过（判重）：不当成完成，按会话里的实际事件判断，没答过就换键再交；最多交 wakeAttempts 次', async () => {
    const keys = []
    const { quota } = gate({
        config: { wakeAttempts: 2 },
        wake: async (sessionId, { key }) => {
            keys.push(key)
            return { status: 'duplicate' }
        },
        sessionState: async () => ({ answeredAt: null, woken: true, busy: false }),
    })
    await quota.load()
    quota.close({ resetsAt: 1773153000000 })
    quota.reject('main', { pending: 1, sources: ['user'] })
    quota.recover('reset')
    await quota.waking
    assert.deepEqual(keys, [`quota-${quota.snapshot().last.outageId}-main`, `quota-${quota.snapshot().last.outageId}-main-r2`])
    assert.equal(quota.snapshot().last.sessions.main.wake, 'failed')
})

test('部署前排空时唤醒被核心存着（held）：不等这一轮、不换键重交，记成 held；补交后那一轮正常结束记成答过', async () => {
    const keys = []
    const { quota } = gate({
        wake: async (sessionId, { key }) => {
            keys.push(key)
            return { status: 'held' }
        },
        sessionState: async () => ({ answeredAt: null, woken: false, busy: false }),
    })
    await quota.load()
    quota.close({ resetsAt: 1773153000000 })
    quota.reject('main', { pending: 1, sources: ['user'] })
    quota.recover('reset')
    await quota.waking
    assert.deepEqual(keys, [`quota-${quota.snapshot().last.outageId}-main`], '只交了一次')
    assert.equal(quota.snapshot().last.sessions.main.wake, 'held')
    quota.turnStarted('main', '补交进来的唤醒')
    quota.turnCarries('main')
    quota.turnFinished('main', true)
    assert.equal(quota.snapshot().last.sessions.main.wake, 'answered')
})

test('被唤醒的那一轮没有正常结束：记成 failed，接着唤醒下一个；之后这个会话恢复后正常结束的一轮仍记为答过', async () => {
    const { quota } = gate({
        wake: async (sessionId, request) => {
            setImmediate(() => {
                quota.turnStarted(sessionId, request.text)
                quota.turnCarries(sessionId)
                quota.turnFinished(sessionId, sessionId !== 'main')
            })
            return { status: 'delivered' }
        },
    })
    await quota.load()
    quota.close({ resetsAt: 1773153000000 })
    quota.reject('main', { pending: 1, sources: ['user'] })
    quota.reject('demobook', { pending: 1, sources: ['user'] })
    quota.recover('reset')
    await quota.waking
    let sessions = quota.snapshot().last.sessions
    assert.deepEqual([sessions.main.wake, sessions.demobook.wake], ['failed', 'answered'])
    quota.turnStarted('main', '用户又说了一句')
    quota.turnCarries('main')
    quota.turnFinished('main', true)
    sessions = quota.snapshot().last.sessions
    assert.equal(sessions.main.wake, 'answered')
})

test('唤醒交不出去（没有转交入口）：记成交不出去，到核对时报出来，接着唤醒下一个', async () => {
    const { quota } = gate({ wake: async () => ({ status: 'unavailable', reason: 'NO_DELIVERY' }) })
    await quota.load()
    quota.close({ resetsAt: 1773153000000 })
    quota.reject('main', { pending: 1, sources: ['user'] })
    quota.reject('demobook', { pending: 1, sources: ['user'] })
    quota.recover('reset')
    await quota.waking
    const sessions = quota.snapshot().last.sessions
    assert.equal(sessions.main.wake, 'unavailable')
    assert.equal(sessions.demobook.wake, 'unavailable')
})

test('额度正常时：报来的用量变了才记下，额度窗口按类型记下（出口经核心的 quota.detail 读，执行方不通知谁）', async () => {
    const saves = []
    const time = clock(bj(20, 0))
    const quota = new QuotaGate({}, { save: record => { saves.push(record) }, ...time })
    await quota.load()
    quota.observeEvent({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.81, resetsAt: 1773153000 }, 'opus')
    await quota.writes
    quota.observeEvent({ status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.81, resetsAt: 1773153000 }, 'opus')
    await quota.writes
    assert.equal(saves.length, 1, '没变就不再写')
    assert.equal(quota.snapshot().windows.five_hour.utilization, 0.81)
    assert.equal(quota.snapshot().state, 'open')
})

test('恢复后不经模型作答的一轮（压缩命令、只取回自己开的轮）正常结束不算答过积压；把输入交给模型作答的才算', async () => {
    const { quota } = gate()
    await quota.load()
    quota.close({ resetsAt: 1773153000000 })
    quota.reject('main', { delivered: 1, sources: ['user'] })
    quota.recover('reset')
    quota.turnStarted('main', '/压缩')
    quota.turnFinished('main', true)
    assert.equal(quota.snapshot().last.sessions.main.answeredAt, null)
    quota.turnStarted('main', '在吗')
    quota.turnCarries('main')
    quota.turnFinished('main', true)
    assert.equal(quota.snapshot().last.sessions.main.wake, 'answered')
})

test('恢复后核对（原来 Watchdog 做的）：到 verifyMinutes 还没回过一轮的会话各报一条，写明唤醒到了哪一步；不唤醒的不报；后来回了再报"好了"；只报一次', async () => {
    const { quota, time, reports } = gate({ wake: async () => ({ status: 'unavailable', reason: 'NO_DELIVERY' }) })
    await quota.load()
    quota.close({ resetsAt: 1773153000000 })
    quota.reject('main', { pending: 2, sources: ['user'] })
    quota.reject('background-thinking', { pending: 1, sources: ['reflection'] })
    quota.recover('reset')
    await quota.waking
    await time.advance(14 * 60_000)
    assert.deepEqual(reports, [], '没到核对时间')
    await time.advance(60_000)
    assert.equal(reports.length, 1, '不唤醒的（后台思考）不报')
    const [first] = reports
    assert.equal(first.kind, WAKE_UNANSWERED)
    assert.equal(first.sessionId, 'main')
    assert.match(first.text, /中枢有 2 条输入积压，到现在还没回过一轮：唤醒的话交不出去/)
    const outageId = quota.snapshot().last.outageId
    assert.deepEqual(first.data, { subject: `${outageId}-main`, outageId, wake: 'unavailable' })
    assert.equal(typeof quota.snapshot().last.sessions.main.reportedAt, 'number')
    quota.verify()
    assert.equal(reports.length, 1, '报过的不重报')
    quota.turnStarted('main', '用户又说了一句')
    quota.turnCarries('main')
    quota.turnFinished('main', true)
    assert.equal(reports.length, 2)
    assert.deepEqual(reports[1].data, { subject: `${outageId}-main`, outageId, resolved: true })
})

test('恢复后核对跨重启：按记下的恢复时间算，已经过了就马上核对；重启前报过的不重报；都回过的不报', async () => {
    const recoveredAt = bj(21, 0)
    const ledger = { firstAt: bj(20, 50), lastAt: bj(20, 55), rejected: 1, delivered: 0, pending: 1, sources: ['user'], interrupted: [], wake: 'failed', wokeAt: bj(21, 1), answeredAt: null, attempts: 3 }
    const stored = {
        ...openState(),
        last: { outageId: 'qold', since: bj(20, 50), recoveredAt, via: 'reset', rateLimitType: 'five_hour', resetsAt: null, sessions: {
            main: { ...ledger },
            told: { ...ledger, reportedAt: bj(21, 15) },
            done: { ...ledger, wake: 'answered', answeredAt: bj(21, 2) },
        } },
    }
    const { quota, time, reports } = gate({ stored, start: bj(21, 30) })
    await quota.load()
    await time.advance(0)
    assert.deepEqual(reports.map(item => item.sessionId), ['main'])
    assert.match(reports[0].text, /不再自动唤醒/)
})

/** 账号用不了时 SDK 交回的合成助手报错消息（型号是 `<synthetic>`，用量全零）。 */
const accountMessage = reason => ({
    type: 'assistant', error: reason, isApiErrorMessage: true, apiErrorStatus: 403,
    apiErrorCode: 'oauth_not_allowed_for_organization',
    message: { model: '<synthetic>', content: [{ type: 'text', text: "Claude Code can't use your Claude subscription" }] },
})

test('额度信号：SDK 报账号用不了的那几个错误码单独一类，rate_limit 与 invalid_request 照旧', () => {
    assert.deepEqual(ACCOUNT_ERRORS, ['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'billing_error', 'cloud_credential_error'])
    for (const reason of ACCOUNT_ERRORS) {
        assert.deepEqual(limitSignal(accountMessage(reason)), { kind: 'account', reason })
    }
    assert.deepEqual(limitSignal({ type: 'assistant', error: 'rate_limit' }), { kind: 'rate' })
    assert.deepEqual(limitSignal({ type: 'assistant', error: 'invalid_request' }), { kind: 'other', error: 'invalid_request' })
})

test('账号用不了关上闸门：没有恢复时间，只有查恢复的定时器，没有到点打开的', async () => {
    const { quota, time } = gate()
    await quota.load()
    quota.close({ cause: 'account', reason: 'billing_error', model: 'opus' })
    const record = quota.snapshot()
    assert.equal(record.state, 'limited')
    assert.equal(record.cause, 'account')
    assert.equal(record.reason, 'billing_error')
    assert.equal(record.resetsAt, null)
    assert.equal(record.rateLimitType, null)
    assert.equal(record.model, 'opus')
    assert.equal(time.timers.size, 1, '只有查恢复的定时器')
})

test('账号用不了时查恢复：探测多收到 cause；探到能用就打开，按账号那种开头唤醒积压的会话', async () => {
    const requests = []
    const { quota, woken } = gate({
        probe: async (request) => {
            requests.push(request)
            return { status: 'allowed', via: 'model' }
        },
    })
    await quota.load()
    quota.close({ cause: 'account', reason: 'billing_error', model: 'opus' })
    quota.reject('main', { pending: 2, sources: ['user'] })
    await quota.probe()
    assert.deepEqual(requests, [{ model: 'opus', rateLimitType: null, cause: 'account' }])
    const last = quota.snapshot().last
    assert.equal(last.via, 'probe')
    assert.equal(last.cause, 'account')
    assert.equal(last.reason, 'billing_error')
    await quota.waking
    assert.equal(woken.length, 1)
    assert.match(woken[0].text, /Claude 账号在 21:17–21:17 用不了（billing_error）/)
    assert.equal(quota.snapshot().last.sessions.main.wake, 'answered')
})

test('存储里的旧记录没有 cause：关着的按额度用完算', async () => {
    const stored = {
        ...openState(), state: 'limited', outageId: 'qold', since: bj(21, 0), resetsAt: bj(22, 0), rateLimitType: 'five_hour', model: 'opus', backlog: {},
    }
    delete stored.cause
    delete stored.reason
    const { quota } = gate({ stored })
    await quota.load()
    const record = quota.snapshot()
    assert.equal(record.cause, 'usage')
    assert.equal(record.reason, null)
})

test('报给框架核心：账号用不了关上时报一次，同一次停用不重报，恢复时报 resolved；只是额度用完不报这一条', async () => {
    const { quota, reports } = gate()
    await quota.load()
    const accountReports = () => reports.filter(item => item.kind === ACCOUNT_REPORT)
    quota.close({ cause: 'account', reason: 'billing_error' })
    assert.equal(accountReports().length, 1)
    assert.equal(accountReports()[0].text, 'Claude 账号用不了（billing_error），新的输入都留着，号恢复后按顺序唤醒有积压的会话')
    assert.deepEqual(accountReports()[0].data, { subject: quota.snapshot().outageId })
    quota.close({ cause: 'account', reason: 'oauth_org_not_allowed' })
    assert.equal(accountReports().length, 1, '同一次停用不重报')
    const outageId = quota.snapshot().outageId
    quota.recover('probe')
    assert.equal(accountReports().length, 2)
    assert.equal(accountReports()[1].text, 'Claude 账号恢复了（probe）')
    assert.deepEqual(accountReports()[1].data, { subject: outageId, resolved: true })

    const usageOnly = gate()
    await usageOnly.quota.load()
    usageOnly.quota.close({ resetsAt: bj(22, 0), rateLimitType: 'five_hour' })
    assert.deepEqual(usageOnly.reports.filter(item => item.kind === ACCOUNT_REPORT), [])
    // 先用完额度、再认出账号用不了：这一次也报。
    usageOnly.quota.close({ cause: 'account', reason: 'billing_error' })
    assert.equal(usageOnly.reports.filter(item => item.kind === ACCOUNT_REPORT).length, 1)
})

test('存储里只在账号用不了时写 cause、reason：开着和额度用完时的记录和旧结构一样（回退到旧包读得出）', async () => {
    const { quota, saved } = gate()
    await quota.load()
    const keys = record => [Object.hasOwn(record, 'cause'), Object.hasOwn(record, 'reason')]
    quota.close({ resetsAt: bj(22, 0), rateLimitType: 'five_hour' })
    await quota.writes
    assert.deepEqual(keys(saved.at(-1)), [false, false], '额度用完不写')
    assert.equal(quota.snapshot().cause, 'usage', '内存里照样是 usage')
    quota.recover('probe')
    await quota.writes
    assert.deepEqual(keys(saved.at(-1)), [false, false], '开着不写')
    assert.deepEqual(keys(saved.at(-1).last), [false, false], '上一次是额度用完，last 里也不写')
    quota.close({ cause: 'account', reason: 'billing_error' })
    await quota.writes
    assert.deepEqual([saved.at(-1).cause, saved.at(-1).reason], ['account', 'billing_error'])
    quota.recover('probe')
    await quota.writes
    assert.deepEqual(keys(saved.at(-1)), [false, false])
    assert.deepEqual([saved.at(-1).last.cause, saved.at(-1).last.reason], ['account', 'billing_error'], '上一次是账号用不了，last 里留着')
    // 读回：存下的额度用完记录没有 cause，按 usage 算；last 没有 cause 时唤醒的话按额度用完写。
    const reloaded = gate({ stored: { ...saved.find(record => record.state === 'limited' && !Object.hasOwn(record, 'cause')) } })
    await reloaded.quota.load()
    assert.equal(reloaded.quota.snapshot().cause, 'usage')
})
