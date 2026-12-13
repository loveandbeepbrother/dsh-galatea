/**
 * 执行方共用的额度闸门：服务的额度用完（或账号用不了）时所有会话的请求在交给执行方之前就拒绝，积压的输入原样留在 DSH，
 * 恢复后按顺序逐个唤醒有积压的会话。Claude Code 执行方和 CLI 执行方各用各的实例。
 *
 * - 认报错、查恢复交给执行方：`observe` 收执行方换好通用样子的额度信号（`{ windows, status, resetsAt, rateLimitType }`），
 *   `probe` 查一次恢复，`pollUsage` 查用量；这个模块只认通用的样子，不认任何一家的报错文字。
 * - 账号用不了（订阅付款逾期、账号被暂停、登录失效等）也归闸门：只认执行方给出的账号错误码，和额度用完一样不让 DSH 重试、
 *   输入留在 DSH；但它没有恢复时间，只在探测里发一次最小请求，不设到点打开的计时器。
 * - 闸门存在存储域里，Host 重启后照样关着，并立即开始查恢复。
 * - 标注的恢复时间（`resetsAt`）是最晚时间：到点后（加一点余量）直接打开、开始唤醒；之前每隔一段时间查一次，
 *   先查用量（不经模型），查不到时用被拒的模型发一次最小请求；任何一次真实请求成功、或执行方报来“允许”，也算恢复。
 *   打开后若仍被拒，按新的恢复时间再关上（多半是按周的限额）。
 * - 积压记录每个会话首次与最后一次被拒的时间、交到执行方的与还留在 DSH 的输入条数、被打断的后台一轮。
 * - 唤醒：中枢优先，其余按首次被拒的时间，一次一个，只在被唤醒的那一轮结束后才唤醒下一个。恢复后开始、把输入交给模型作答的一轮
 *   正常结束，就算这个会话答过了积压（那一轮按顺序带上了全部积压），不再唤醒（压缩命令等不经模型作答的不算）；正有这样一轮在进行时先等它，不往里排唤醒。唤醒的状态区分
 *   “已交出、这一轮还没完成”与“恢复后已经答过”；Host 重启后，已交出的按会话里的实际事件重新判断，没答过的换一个转交键再交。
 *   只有后台思考输入的会话不唤醒（后台思考自己顺延）。被打断的后台子代理与命令只告诉会话，不自动重开。
 *
 * @module @loveandbeepbrother/dsh-galatea/executor/quota
 */

import { describeError } from './errors.js'
import { z } from 'zod'

import { asksModel } from './plan.js'

/** 额度用完的失败类别：不交给 DSH 重试，由闸门恢复后唤醒会话。 */
export const USAGE_LIMIT = 'USAGE_LIMIT'

/**
 * 账号用不了的失败类别：和额度用完一样不交给 DSH 重试，输入都留在 DSH，号恢复后按顺序唤醒会话。
 * 这类问题不会到点自己好，要人去处理（付款、重新登录或换号）。
 */
export const ACCOUNT_UNAVAILABLE = 'ACCOUNT_UNAVAILABLE'

/**
 * 闸门管着的失败类别（额度用完、账号用不了）：都不交给 DSH 重试，由闸门恢复后唤醒会话。
 * 判断“这一轮的失败是不是闸门管的”时用它，不单看 `USAGE_LIMIT`。
 */
export const GATE_CODES = Object.freeze([USAGE_LIMIT, ACCOUNT_UNAVAILABLE])

/** 一个额度窗口的用量（占比 0–1）与重置时间。 */
export const quotaWindowSchema = z.object({
    utilization: z.number().nullable(),
    resetsAt: z.number().nullable(),
    status: z.string().nullable(),
    at: z.number(),
}).strict()

/** 一个会话在一次额度用完里的积压记录。 */
export const quotaLedgerSchema = z.object({
    firstAt: z.number(),
    lastAt: z.number(),
    rejected: z.number().int().nonnegative(),
    delivered: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    sources: z.array(z.string()),
    interrupted: z.array(z.object({ at: z.number(), cause: z.string() }).strict()),
    /**
     * 恢复后的唤醒：`pending` 待唤醒、`delivered` 已交出而这一轮还没完成、`answered` 恢复后答过、`failed` 被唤醒的那一轮没有正常结束、
     * `deferred` 不唤醒（后台思考）、`unavailable` 交不出去、`held` 先存着等排空结束或重启后补交、
     * `handed-over` 这一轮被准入拦下、已经交给准入方（执行方没被调到，闸门不再等它）。
     */
    wake: z.enum(['pending', 'delivered', 'answered', 'failed', 'deferred', 'unavailable', 'held', 'handed-over']).nullable(),
    wokeAt: z.number().nullable(),
    answeredAt: z.number().nullable(),
    /** 交过几次唤醒（第几次用第几个转交键）。 */
    attempts: z.number().int().nonnegative(),
    /** 恢复后核对时报过"没接上"的时间；没报过的没有这一项。 */
    reportedAt: z.number().optional(),
}).strict()

/** 闸门记录（执行方存储域里每个闸门一条），`QuotaGate` 的 `load`、`save` 读写的就是它；字段只增不删。 */
export const gateRecordSchema = z.object({
    state: z.enum(['open', 'limited']),
    outageId: z.string().nullable(),
    since: z.number().nullable(),
    resetsAt: z.number().nullable(),
    rateLimitType: z.string().nullable(),
    model: z.string().nullable(),
    // 这次停用的原因（'usage' 额度用完、'account' 账号用不了）和账号那类的 SDK 错误码；旧记录没有这两项，照样能读。
    cause: z.enum(['usage', 'account']).nullable().optional(),
    reason: z.string().nullable().optional(),
    lastProbeAt: z.number().nullable(),
    probeVia: z.string().nullable(),
    windows: z.record(z.string(), quotaWindowSchema),
    backlog: z.record(z.string(), quotaLedgerSchema),
    last: z.object({
        outageId: z.string(),
        since: z.number(),
        recoveredAt: z.number(),
        via: z.string(),
        rateLimitType: z.string().nullable(),
        resetsAt: z.number().nullable(),
        cause: z.enum(['usage', 'account']).nullable().optional(),
        reason: z.string().nullable().optional(),
        sessions: z.record(z.string(), quotaLedgerSchema),
    }).strict().nullable(),
    updatedAt: z.number(),
}).strict()

/** 闸门的默认配置（插件配置 `quota` 覆盖）。 */
export const QUOTA_DEFAULTS = Object.freeze({
    /** 额度用完期间多久查一次恢复。 */
    probeMinutes: 10,
    /** 账号停用期间，用户输入触发探测距离上次探测至少多少秒。 */
    userProbeCooldownSeconds: 60,
    /** 到了标注的恢复时间再等多少秒打开闸门。 */
    resetGraceSeconds: 30,
    /** 先经执行方的用量查询（不经模型）看额度。 */
    usageQuery: true,
    /** 用量查询不可用时，用被拒的模型发一次最小请求（不用工具、不存记录）。 */
    modelProbe: true,
    /** 额度正常时经在跑的执行方进程查用量的间隔（分钟）；0 不查。不为此另开进程。 */
    usagePollMinutes: 30,
    /** 唤醒一个会话后，最多等它这一轮多久再唤醒下一个。 */
    wakeTurnMinutes: 20,
    /** 一个会话最多唤醒几次（被唤醒的那一轮没有正常结束、或 Host 重启后还没答过时再交）。 */
    wakeAttempts: 3,
    /** 恢复后多久核对：有积压的会话到那时还没回过一轮，报 `reportKinds(category).wakeUnanswered`（原来 Watchdog 看闸门内部做的，后来挪进来）。 */
    verifyMinutes: 15,
})

/** 唤醒状态的说法（报"恢复后会话没接上"时用）。 */
const WAKE_WORDS = Object.freeze({
    pending: '还没唤醒',
    delivered: '唤醒了，被唤醒的那一轮还没完成',
    failed: '被唤醒的那一轮没有正常结束（或没在等待时间内结束），不再自动唤醒',
    unavailable: '唤醒的话交不出去',
    held: '唤醒的话先存着，排空结束或重启后补交',
})

/** 闸门报给框架核心的两种类别，前缀是执行方编号（例如 'agent-sdk' → 'agent-sdk/wake-unanswered'）。 */
export function reportKinds(category) { return { wakeUnanswered: `${category}/wake-unanswered`, account: `${category}/account-unavailable` } }

/**
 * 一个时刻在给定时区里的 `{ y, m, d, hh, mm }`。时区由框架核心的 `timezone` 给（调用方传进来），不读进程环境：
 * Host 与执行方进程的 TZ 可能是为别的用途设的。
 */
export function partsIn(time, timezone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(time)).map(part => [part.type, part.value]))
    return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), hh: parts.hour, mm: parts.minute }
}

/** 给定时区里的“HH:MM”；与 `now` 不在同一天时写成“M月D日 HH:MM”。 */
export function clockText(time, now, timezone) {
    const at = partsIn(time, timezone)
    const today = partsIn(now, timezone)
    const clock = `${at.hh}:${at.mm}`
    return at.y === today.y && at.m === today.m && at.d === today.d ? clock : `${at.m}月${at.d}日 ${clock}`
}

/**
 * 一个会话的积压记录。`wake` 是恢复后的唤醒状态：`pending` 待唤醒、`delivered` 已交出而这一轮还没完成、`answered` 恢复后答过、
 * `failed` 被唤醒的那一轮没有正常结束（或没在等待时间内结束）、`deferred` 不唤醒（后台思考）、`unavailable` 交不出去、
 * `held` 先存着等补交、`handed-over` 交给了准入方；`attempts` 是交过几次。
 */
function freshLedger(now) {
    return { firstAt: now, lastAt: now, rejected: 0, delivered: 0, pending: 0, sources: [], interrupted: [], wake: null, wokeAt: null, answeredAt: null, attempts: 0 }
}

/** 唤醒那段话开头的标记：带着它的一轮就是被唤醒的那一轮。 */
export function wakeMarker(outageId) {
    return `【额度恢复 ${outageId}】`
}

/** 消息里的文字。 */
function messageText(message) {
    return (message?.content ?? []).filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

/**
 * 按会话里的实际事件判断它恢复后的情况（Host 重启后用）：`answeredAt` 是恢复后开始、有要模型作答的输入（`asksModel`：不算压缩命令与
 * 只取回执行方自己开的轮）、正常结束的第一轮的结束时间；
 * `woken` 是唤醒的话已经在会话里（已放进输入队列或已被取用）；`busy` 是最后一轮还没结束。
 * @param since - 恢复的时间。
 * @param marker - `wakeMarker(编号)`。
 * @param resolve - 核心的消息出处解析函数，传给 `asksModel`。
 * @param asksModel - 认“这条输入要模型作答”，默认是 `./plan.js` 的 `asksModel`（不传 `surfacedKey`，认不出执行方自己开的轮：执行方有这种轮时传自己的认法）。
 */
export function sessionAfter(events, { since, marker, resolve, asksModel: asks = asksModel }) {
    const started = new Map()
    /** 哪些轮里有要模型作答的输入。 */
    const asked = new Set()
    let current = null
    let answeredAt = null
    let woken = false
    let busy = false
    for (const event of events ?? []) {
        const data = event?.data
        if (event?.type === 'turn/start') {
            started.set(data?.turn, event.time)
            current = data?.turn
            busy = true
        } else if (event?.type === 'turn/end') {
            busy = false
            const at = started.get(data?.turn)
            if (answeredAt === null && data?.reason?.kind === 'completed' && asked.has(data?.turn) && typeof at === 'number' && at >= since) {
                answeredAt = event.time
            }
        } else if (event?.type === 'user/message') {
            if (busy && asks(data, { resolve })) asked.add(current)
            if (messageText(data).includes(marker)) woken = true
        } else if (event?.type === 'agent/inbox/spliced' && (data?.inserted ?? []).some(message => messageText(message).includes(marker))) {
            woken = true
        }
    }
    return { answeredAt, woken, busy }
}

/** 闸门的初始状态。 */
export function openState() {
    return {
        state: 'open',
        outageId: null,
        since: null,
        resetsAt: null,
        rateLimitType: null,
        model: null,
        lastProbeAt: null,
        probeVia: null,
        windows: {},
        backlog: {},
        last: null,
        /** 这次停用的原因：`'usage'`（额度用完）或 `'account'`（账号用不了）；开着时为 `null`。 */
        cause: null,
        /** 账号用不了的错误码（执行方给的）；其余时候为 `null`。 */
        reason: null,
        updatedAt: 0,
    }
}

/**
 * 恢复后交给有积压的会话的一段话（系统转交，不是用户发言）。账号用不了（`cause === 'account'`）时开头写账号在哪个时段用不了，
 * `reason` 是执行方给的错误码；其余按额度用完写。
 * @param options - `product` 是给人看的服务名（默认“模型服务”），`windowWords` 是限额类型 → 说法（认不出的类型写“<product> 的额度”）。
 */
export function wakeText(ledger, { outageId, recoveredAt, rateLimitType, cause = 'usage', reason = null }, now = recoveredAt, timezone, { product = '模型服务', windowWords = {} } = {}) {
    const what = windowWords[rateLimitType] ?? `${product} 的额度`
    const total = ledger.delivered + ledger.pending
    const lead = cause === 'account'
        ? `${wakeMarker(outageId)}（系统转交，不是用户发言）${product} 账号在 ${clockText(ledger.firstAt, now, timezone)}–${clockText(recoveredAt, now, timezone)} 用不了（${reason ?? '原因不明'}），`
        : `${wakeMarker(outageId)}（系统转交，不是用户发言）${what}在 ${clockText(ledger.firstAt, now, timezone)}–${clockText(recoveredAt, now, timezone)} 用完，`
    const parts = [lead]
    if (total > 0) {
        parts.push(`这段时间这个会话有 ${total} 条输入没有回`)
        if (ledger.delivered > 0 && ledger.pending > 0) {
            parts.push(`（前 ${ledger.delivered} 条已经在你的记录里、后面跟着额度报错，其余 ${ledger.pending} 条随这条一起交给你）`)
        } else if (ledger.delivered > 0) {
            parts.push('（已经在你的记录里、后面跟着额度报错）')
        } else {
            parts.push('（随这条一起交给你）')
        }
        parts.push('。')
    }
    if (ledger.interrupted.length > 0) {
        const causes = [...new Set(ledger.interrupted.map(item => item.cause))]
        parts.push(`被打断的后台一轮：${causes.join('；')}；被打断的后台子代理与命令不会自动重开，要不要重做由你决定。`)
    }
    parts.push('现在恢复了，请按顺序处理；已经回过的不用重复。')
    return parts.join('')
}

/**
 * 额度闸门。
 *
 * `deps`：
 * - `category`：执行方编号，必填，非空字符串（例如 `'agent-sdk'`、`'cli'`）；报告的类别前缀和日志开头用它；
 * - `product`：给人看的服务名，必填，非空字符串（例如 `'Claude'`、`'Gemini API'`）；日志、报告文字和唤醒的话里用它；
 * - `windowWords`：可选，限额类型 → 说法，默认 `{}`；
 * - `load()` / `save(record)`：读写存储域里的闸门记录（可异步）；
 * - `probe({ model, rateLimitType, cause })`：查一次恢复，返回 `{ status: 'allowed'|'rejected'|'unknown', via, resetsAt?, rateLimitType?, cause?, reason?, windows? }`；
 *   `cause` 是这次停用的原因，`'account'` 时探测方不必查用量（用量说明不了账号能不能接请求）；
 * - `pollUsage()`：可选，额度正常时经在跑的进程查一次用量，返回窗口或 `null`；
 * - `mainSessionId()`：中枢；
 * - `roleOf(sessionId)`：可选，会话在框架核心里的角色。后台会话（`background`）恢复后不唤醒：后台思考自己顺延（框架核心按角色豁免，
 *   不按消息来源的名字认）；
 * - `wake(sessionId, { key, text })`：经唯一的转交入口交给会话，返回 `{ status }`；
 * - `sessionState(sessionId, { since, marker })`：可选，按会话里的实际事件给出 `sessionAfter` 的结果（Host 重启后判断已交出的唤醒）；
 * - `report(kind, detail)`：可选，报异常（框架核心的 `core.report`）：恢复 `verifyMinutes` 以后还没回过一轮的会话报一条，之后回了再报"好了"；
 * - `now()`、`setTimer(fn, ms)`、`clearTimer(handle)`、`logger`。
 */
export class QuotaGate {
    constructor(config = {}, deps = {}) {
        if (typeof deps.category !== 'string' || deps.category.length === 0) {
            throw new TypeError('QuotaGate 要传 deps.category：执行方编号，非空字符串（例如 \'agent-sdk\'、\'cli\'）')
        }
        if (typeof deps.product !== 'string' || deps.product.length === 0) {
            throw new TypeError('QuotaGate 要传 deps.product：给人看的服务名，非空字符串（例如 \'Claude\'、\'Gemini API\'）')
        }
        this.config = { ...QUOTA_DEFAULTS, ...config }
        this.deps = deps
        this.now = deps.now ?? Date.now
        this.setTimer = deps.setTimer ?? ((fn, ms) => {
            const handle = setTimeout(fn, Math.max(0, ms))
            handle.unref?.()
            return handle
        })
        this.clearTimer = deps.clearTimer ?? clearTimeout
        this.record = openState()
        this.loaded = false
        this.timers = { probe: undefined, reset: undefined, poll: undefined, verify: undefined }
        /**
         * @type {Map<string, { startedAt: number, wake: boolean, carries: boolean }>} 本进程里各会话正在进行的一轮；`wake` 表示它带着唤醒的话，
         * `carries` 表示它把输入交给了模型作答。
         */
        this.active = new Map()
        /** @type {Map<string, { wakeOnly: boolean, resolve: Function }[]>} 等某个会话一轮结束的；`wakeOnly` 的只等被唤醒的那一轮。 */
        this.endWaiters = new Map()
        /** 结果本进程不知道的会话（Host 重启过，或转交入口说这个键已经交过）：唤醒前按会话里的实际事件重新判断。 */
        this.recheck = new Set()
        /** 恢复后开始、等了 `wakeTurnMinutes` 还没结束的一轮所在的会话：先唤醒别的，那一轮结束后再看。 */
        this.longTurns = new Set()
        this.waking = null
        this.probing = null
        this.seenUserInputs = new Set()
        this.userProbePending = false
        this.closed = false
        this.writes = Promise.resolve()
        /** 这次停用（`outageId`）已经报过“账号用不了”的：同一个编号只报一次，恢复时据此报 resolved。 */
        this.reportedFor = null
    }

    /** 读出存下的闸门；关着时立即开始查恢复，上次唤醒没做完的接着做。 */
    async load() {
        if (this.loaded) return
        try {
            const stored = await this.deps.load?.()
            if (stored !== undefined && stored !== null) {
                this.record = { ...openState(), ...stored }
                // 旧记录没有 cause：闸门关着只可能是额度用完（账号那类是后来才认的）。
                if (stored.cause === undefined && this.record.state === 'limited') this.record.cause = 'usage'
            }
        } catch (error) {
            this.deps.logger?.warn?.(`galatea-${this.deps.category}: 读不出额度闸门，按额度正常处理：${describeError(error)}`)
        }
        this.loaded = true
        // 重启前已经报过“账号用不了”的停用：接着按同一次停用算，不重报。
        if (this.record.state === 'limited' && this.record.cause === 'account') this.reportedFor = this.record.outageId
        for (const [sessionId, ledger] of Object.entries(this.record.last?.sessions ?? {})) {
            ledger.attempts ??= 0
            // 重启前的结果本进程不知道（记下“答过”可能没赶上落盘）：唤醒前都按会话里的实际事件再判断一次。
            // 交给准入方的（`handed-over`）已经不在等它那一轮了，不复查。
            if ((ledger.wake === 'delivered' || ledger.wake === 'pending') && ledger.answeredAt === null) this.recheck.add(sessionId)
        }
        if (this.limited()) this.schedule({ probeNow: true })
        else {
            this.schedulePoll()
            if (this.record.last !== null) {
                this.runWakes()
                this.scheduleVerify()
            }
        }
    }

    /** 现在是否额度用完。 */
    limited() {
        return this.record.state === 'limited'
    }

    /** 给别的插件看的现状（只读副本）。 */
    snapshot() {
        return structuredClone({ ...this.record, loaded: this.loaded })
    }

    persist() {
        this.record.updatedAt = this.now()
        const copy = structuredClone(this.record)
        // cause、reason 只在账号用不了时写进存储：没有就是额度用完（读回时 load 补上）。这样没出过账号停用时，
        // 存下的记录和旧包的严格结构一样，回退到旧包照样读得出。
        for (const part of [copy, copy.last]) {
            if (part !== null && part !== undefined && part.cause !== 'account') {
                delete part.cause
                delete part.reason
            }
        }
        this.writes = this.writes.then(() => this.deps.save?.(copy)).catch((error) => {
            this.deps.logger?.warn?.(`galatea-${this.deps.category}: 额度闸门没写进存储：${describeError(error)}`)
        })
        return this.writes
    }

    /** 并入一组窗口用量。 */
    mergeWindows(windows) {
        const at = this.now()
        let changed = false
        for (const [type, window] of Object.entries(windows ?? {})) {
            const before = this.record.windows[type]
            if (before?.utilization === window.utilization && before?.resetsAt === window.resetsAt && before?.status === window.status) continue
            this.record.windows[type] = { utilization: window.utilization, resetsAt: window.resetsAt ?? null, status: window.status ?? null, at }
            changed = true
        }
        return changed
    }

    /**
     * 执行方报来的额度信号（已经换成通用的样子）：记下用量窗口；`status` 是 'rejected' 就关上闸门，
     * 额度用完期间是 'allowed' 或 'allowed_warning' 就恢复。
     * @param signal - `{ windows?, status?, resetsAt?, rateLimitType? }`：`windows` 是 `mergeWindows` 收的那种对象，`resetsAt` 是毫秒（没有为 null）。
     */
    observe(signal, model) {
        if (signal === null || typeof signal !== 'object') return
        const changed = this.mergeWindows(signal.windows ?? {})
        if (signal.status === 'rejected') {
            this.close({ resetsAt: signal.resetsAt ?? null, rateLimitType: signal.rateLimitType ?? null, model })
            return
        }
        if ((signal.status === 'allowed' || signal.status === 'allowed_warning') && this.limited()) {
            this.recover('event')
            return
        }
        if (changed) this.persist()
    }

    /**
     * 关上闸门（额度用完，或账号用不了）。已经关着时更新原因与恢复时间；上一次恢复后还没唤醒的会话并进这次的积压。
     * 账号用不了时 `resetsAt`、`rateLimitType` 记 `null`（没有恢复时间，不能到点就打开）；已经因为额度用完关着时改成账号，
     * 已经因为账号关着时收到额度用完（多半是换了个号、那个号额度满了），换成额度用完按新的恢复时间记。
     */
    close({ resetsAt = null, rateLimitType = null, model = null, cause = 'usage', reason = null } = {}) {
        const now = this.now()
        const record = this.record
        // 账号的问题没有恢复时间：不能拿旧的恢复时间到点打开。
        if (cause === 'account') {
            resetsAt = null
            rateLimitType = null
        }
        // 已经过去的恢复时间（上一个窗口的）不能再当作最晚时间，否则一到点就又打开：当作不知道，靠查恢复。
        if (resetsAt !== null && resetsAt <= now) resetsAt = null
        if (record.state !== 'limited') {
            this.seenUserInputs.clear()
            const carried = {}
            for (const [sessionId, ledger] of Object.entries(record.last?.sessions ?? {})) {
                if (ledger.answeredAt === null && ['pending', 'delivered', 'held', 'failed', 'unavailable'].includes(ledger.wake)) {
                    carried[sessionId] = { ...ledger, wake: null, wokeAt: null, attempts: 0 }
                }
            }
            Object.assign(record, {
                state: 'limited',
                outageId: `q${now.toString(36)}`,
                since: now,
                resetsAt,
                rateLimitType,
                model,
                cause,
                reason,
                lastProbeAt: null,
                probeVia: null,
                backlog: carried,
            })
            if (cause === 'account') {
                this.deps.logger?.warn?.(`galatea-${this.deps.category}: ${this.deps.product} 账号用不了（${reason ?? '原因不明'}），等人处理`)
            } else {
                this.deps.logger?.warn?.(`galatea-${this.deps.category}: ${this.deps.product} 额度用完（${rateLimitType ?? '类型不明'}），最晚 ${resetsAt === null ? '不明' : new Date(resetsAt).toISOString()} 恢复`)
            }
        } else if (cause === 'account') {
            // 账号都用不了了：额度到点恢复也没用，恢复时间和窗口清掉；原因换成新的。
            Object.assign(record, { cause: 'account', reason, resetsAt: null, rateLimitType: null })
            if (model !== null && record.model === null) record.model = model
        } else {
            // 号恢复了、又碰上额度用完：账号那条现在就报好了，不等这次停用结束。
            if (record.cause === 'account') {
                record.reason = null
                if (this.reportedFor === record.outageId) {
                    this.reportedFor = null
                    this.deps.report?.(reportKinds(this.deps.category).account, {
                        text: `${this.deps.product} 账号恢复了，现在是额度用完`,
                        data: { subject: record.outageId, resolved: true },
                    })
                }
            }
            record.cause = 'usage'
            if (resetsAt !== null) record.resetsAt = resetsAt
            if (rateLimitType !== null) record.rateLimitType = rateLimitType
            if (model !== null && record.model === null) record.model = model
        }
        // 因为账号用不了关上（包括从额度用完改成账号）：每次停用报一次，同一编号不重报。
        if (record.state === 'limited' && record.cause === 'account' && this.reportedFor !== record.outageId) {
            this.reportedFor = record.outageId
            this.deps.report?.(reportKinds(this.deps.category).account, {
                text: `${this.deps.product} 账号用不了（${record.reason ?? '原因不明'}），新的输入都留着，号恢复后按顺序唤醒有积压的会话`,
                data: { subject: record.outageId },
            })
        }
        this.persist()
        this.schedule()
    }

    /**
     * 记下一个会话这一次被拒。`delivered` 是这一轮交到执行方后才被拒的输入条数；`pending` 是闸门拦下、还留在 DSH 里的
     * 输入条数（每次被拒时都是从上次交出之后算起的全部，所以取最新的）。
     */
    reject(sessionId, { delivered = 0, pending = 0, sources = [], userInput = false, userInputIds } = {}) {
        if (!this.limited()) return
        const now = this.now()
        const ledger = this.record.backlog[sessionId] ?? freshLedger(now)
        ledger.lastAt = now
        ledger.rejected += 1
        ledger.delivered += delivered
        if (delivered === 0) ledger.pending = pending
        ledger.sources = [...new Set([...ledger.sources, ...sources])]
        this.record.backlog[sessionId] = ledger
        this.persist()

        let hasFreshUserInput = userInput === true
        if (Array.isArray(userInputIds)) {
            hasFreshUserInput = false
            // 首轮交出失败的输入也登记，避免它随后随积压再次带出时触发探测。
            for (const id of userInputIds) {
                if (!id || this.seenUserInputs.has(id)) continue
                this.seenUserInputs.add(id)
                hasFreshUserInput = true
            }
        }
        if (delivered !== 0 || this.record.cause !== 'account' || !hasFreshUserInput
            || this.closed || this.probing !== null || this.userProbePending) return
        const cooldownMs = Math.max(0, (this.config.userProbeCooldownSeconds ?? 60) * 1000)
        if (this.record.lastProbeAt === null || now - this.record.lastProbeAt >= cooldownMs) {
            this.schedule({ probeNow: true })
            this.userProbePending = true
        }
    }

    /** 记下被额度打断的后台一轮（执行方自己开的一轮）。 */
    interrupted(sessionId, cause) {
        if (!this.limited()) return
        const now = this.now()
        const ledger = this.record.backlog[sessionId] ?? freshLedger(now)
        ledger.lastAt = now
        ledger.interrupted.push({ at: now, cause: String(cause) })
        this.record.backlog[sessionId] = ledger
        this.persist()
    }

    /** 一次真实请求成功：`startedAt` 在额度用完之后的，说明已经恢复。 */
    succeeded(sessionId, startedAt) {
        if (this.limited() && startedAt >= this.record.since) this.recover('turn')
    }

    /**
     * 一个会话开始一轮（闸门开着）：`prompt` 带着唤醒标记的，就是被唤醒的那一轮。这时还不算在答积压：压缩命令、只取回自己开的轮等
     * 不经模型作答的一轮也从这里开始。
     */
    turnStarted(sessionId, prompt = '') {
        const last = this.record.last
        const wake = last !== null && typeof prompt === 'string' && prompt.includes(wakeMarker(last.outageId))
        this.active.set(sessionId, { startedAt: this.now(), wake, carries: false })
    }

    /** 这一轮把输入交给模型作答了（带着积下的输入，或请它回答已经交出的上一条）：正常结束才算答过积压。 */
    turnCarries(sessionId) {
        const turn = this.active.get(sessionId)
        if (turn !== undefined) turn.carries = true
    }

    /**
     * 一个会话的一轮结束。恢复后开始、把输入交给模型作答的一轮正常结束：这个会话答过了积压，不再唤醒（压缩命令等不经模型作答的不算）；
     * 被唤醒的那一轮没有正常结束：记成 `failed`。
     * 等它结束的继续：只等被唤醒那一轮的，只在这一轮带着唤醒标记时才放行。
     */
    turnFinished(sessionId, ok) {
        const turn = this.active.get(sessionId)
        if (turn === undefined) return
        this.active.delete(sessionId)
        const last = this.record.last
        const ledger = last?.sessions?.[sessionId]
        if (ledger !== undefined && ledger.answeredAt === null && turn.startedAt >= last.recoveredAt) {
            if (ok && turn.carries) {
                ledger.answeredAt = this.now()
                if (ledger.wake !== 'deferred') ledger.wake = 'answered'
                this.recheck.delete(sessionId)
                this.reportAnswered(sessionId, ledger)
                this.persist()
            } else if (!ok && turn.wake && ledger.wake === 'delivered') {
                ledger.wake = 'failed'
                this.persist()
            }
        }
        // 等了很久的那一轮终于结束：还没答过就让队列再看它。
        if (this.longTurns.delete(sessionId) && ledger?.answeredAt === null && !this.limited()) this.runWakes()
        const waiters = this.endWaiters.get(sessionId) ?? []
        const release = waiters.filter(waiter => !waiter.wakeOnly || turn.wake)
        const keep = waiters.filter(waiter => !release.includes(waiter))
        if (keep.length > 0) this.endWaiters.set(sessionId, keep)
        else this.endWaiters.delete(sessionId)
        for (const waiter of release) waiter.resolve('ended')
    }

    /** 等这个会话一轮结束（`wakeOnly` 时只等被唤醒的那一轮），最多 `wakeTurnMinutes`；返回 `ended`、`timeout` 或 `stopped`，并给出撤销等待的 `cancel`。 */
    waitEnd(sessionId, { wakeOnly }) {
        let waiter
        let timer
        const promise = new Promise((resolve) => {
            waiter = { wakeOnly, resolve }
            const list = this.endWaiters.get(sessionId) ?? []
            list.push(waiter)
            this.endWaiters.set(sessionId, list)
            timer = this.setTimer(() => resolve('timeout'), this.config.wakeTurnMinutes * 60_000)
        }).finally(() => {
            this.clearTimer(timer)
            const list = (this.endWaiters.get(sessionId) ?? []).filter(item => item !== waiter)
            if (list.length > 0) this.endWaiters.set(sessionId, list)
            else this.endWaiters.delete(sessionId)
        })
        return { promise, cancel: () => waiter.resolve('cancelled') }
    }

    /** 打开闸门（恢复），开始唤醒有积压的会话。 */
    recover(via) {
        if (!this.limited()) return
        const now = this.now()
        const record = this.record
        // 这次停用报过“账号用不了”的，恢复时报一条 resolved（同一次停用只报一次）。
        const resolvedFor = this.reportedFor !== null && this.reportedFor === record.outageId ? record.outageId : null
        const sessions = {}
        for (const [sessionId, ledger] of Object.entries(record.backlog)) {
            // 后台会话的积压不唤醒，后台思考到点自己再来；被额度打断的后台一轮照样唤醒告诉它。
            // 交接整理是一次性的，超时已经报过，额度恢复后不用接着做。
            const role = this.deps.roleOf?.(sessionId)
            const background = (role === 'background' && ledger.interrupted.length === 0) || role === 'tidy'
            sessions[sessionId] = { ...ledger, wake: background ? 'deferred' : 'pending', wokeAt: null, answeredAt: null, attempts: 0 }
        }
        record.last = {
            outageId: record.outageId,
            since: record.since,
            recoveredAt: now,
            via,
            rateLimitType: record.rateLimitType,
            resetsAt: record.resetsAt,
            cause: record.cause,
            reason: record.reason,
            sessions,
        }
        Object.assign(record, {
            state: 'open', outageId: null, since: null, resetsAt: null, rateLimitType: null, model: null,
            cause: null, reason: null, lastProbeAt: null, probeVia: null, backlog: {},
        })
        this.deps.logger?.info?.(`galatea-${this.deps.category}: ${this.deps.product} ${record.last.cause === 'account' ? '账号' : '额度'}恢复（${via}），${Object.keys(sessions).length} 个会话有积压`)
        if (resolvedFor !== null) {
            this.reportedFor = null
            this.deps.report?.(reportKinds(this.deps.category).account, {
                text: `${this.deps.product} 账号恢复了（${via}）`,
                data: { subject: resolvedFor, resolved: true },
            })
        }
        this.clearTimers()
        this.seenUserInputs.clear()
        this.persist()
        this.schedulePoll()
        this.runWakes()
        this.scheduleVerify()
    }

    /** 恢复 `verifyMinutes` 以后核对一次（Host 重启后按记下的恢复时间算，已经过了就马上核对）。 */
    scheduleVerify() {
        if (this.closed || this.limited() || this.record.last === null || this.deps.report === undefined) return
        if (this.timers.verify !== undefined) this.clearTimer(this.timers.verify)
        const at = this.record.last.recoveredAt + this.config.verifyMinutes * 60_000
        this.timers.verify = this.setTimer(() => {
            this.timers.verify = undefined
            this.verify()
        }, Math.max(0, at - this.now()))
    }

    /**
     * 核对：恢复以后有积压、到现在还没回过一轮的会话（不唤醒的除外）各报一条 `reportKinds(category).wakeUnanswered`，写明唤醒到了哪一步。
     * 每个会话只报一次（`reportedAt` 记在积压记录里，重启后不重报）。
     */
    verify() {
        const last = this.record.last
        if (this.closed || this.limited() || last === null) return
        let changed = false
        for (const [sessionId, ledger] of Object.entries(last.sessions)) {
            // 交给准入方的（`handed-over`）不再等它那一轮，也不报"没接上"：它不是失败。
            if (ledger.wake === 'deferred' || ledger.wake === 'handed-over' || ledger.answeredAt !== null || ledger.reportedAt !== undefined) continue
            const main = this.deps.mainSessionId?.() === sessionId
            this.deps.report?.(reportKinds(this.deps.category).wakeUnanswered, {
                sessionId,
                text: `额度 ${clockText(last.recoveredAt, this.now(), this.deps.timezone?.())} 恢复，${main ? '中枢' : `会话 ${sessionId}`}有 ${ledger.delivered + ledger.pending} 条输入积压，`
                    + `到现在还没回过一轮：${WAKE_WORDS[ledger.wake] ?? '状态不明'}`,
                data: { subject: `${last.outageId}-${sessionId}`, outageId: last.outageId, wake: ledger.wake },
            })
            ledger.reportedAt = this.now()
            changed = true
        }
        if (changed) this.persist()
    }

    /** 报过"没接上"的会话后来回了：再报一条"好了"，Watchdog 据此关掉那一条。 */
    reportAnswered(sessionId, ledger) {
        const last = this.record.last
        if (ledger.reportedAt === undefined || last === null) return
        this.deps.report?.(reportKinds(this.deps.category).wakeUnanswered, {
            sessionId,
            text: `额度恢复后会话 ${sessionId} 回过一轮了`,
            data: { subject: `${last.outageId}-${sessionId}`, outageId: last.outageId, resolved: true },
        })
    }

    clearTimers() {
        this.userProbePending = false
        for (const name of Object.keys(this.timers)) {
            if (this.timers[name] !== undefined) this.clearTimer(this.timers[name])
            this.timers[name] = undefined
        }
    }

    /** 额度用完期间：每隔 `probeMinutes` 查一次；到了标注的恢复时间加余量直接打开。 */
    schedule({ probeNow = false } = {}) {
        if (this.closed || !this.limited()) return
        this.clearTimers()
        const now = this.now()
        const every = this.config.probeMinutes * 60_000
        const last = this.record.lastProbeAt ?? this.record.since
        const wait = probeNow ? 0 : Math.max(0, last + every - now)
        if (every > 0 || probeNow) this.timers.probe = this.setTimer(() => this.probe(), wait)
        if (this.record.resetsAt !== null) {
            const at = this.record.resetsAt + this.config.resetGraceSeconds * 1000
            this.timers.reset = this.setTimer(() => this.recover('reset'), Math.max(0, at - now))
        }
    }

    /** 额度正常时经在跑的进程定期查用量（给提前提醒用）。 */
    schedulePoll() {
        if (this.closed || this.limited() || !this.config.usageQuery || this.config.usagePollMinutes <= 0 || this.deps.pollUsage === undefined) return
        if (this.timers.poll !== undefined) this.clearTimer(this.timers.poll)
        this.timers.poll = this.setTimer(async () => {
            this.timers.poll = undefined
            try {
                const windows = await this.deps.pollUsage()
                if (windows !== null && windows !== undefined && !this.limited() && this.mergeWindows(windows)) {
                    this.persist()
                }
            } catch (error) {
                this.deps.logger?.debug?.(`galatea-${this.deps.category}: 查用量失败：${describeError(error)}`)
            }
            this.schedulePoll()
        }, this.config.usagePollMinutes * 60_000)
    }

    /** 查一次额度恢复没有（账号用不了时查的是号能不能接请求）。 */
    probe() {
        if (this.probing !== null || this.closed || !this.limited()) return this.probing ?? Promise.resolve()
        this.userProbePending = false
        this.probing = (async () => {
            let result
            try {
                result = await this.deps.probe?.({ model: this.record.model, rateLimitType: this.record.rateLimitType, cause: this.record.cause })
            } catch (error) {
                result = { status: 'unknown', via: null }
                this.deps.logger?.warn?.(`galatea-${this.deps.category}: 查额度失败：${describeError(error)}`)
            }
            if (!this.limited()) return
            this.record.lastProbeAt = this.now()
            this.record.probeVia = result?.via ?? null
            if (result?.windows) this.mergeWindows(result.windows)
            if (result?.status === 'allowed') {
                this.recover(result.via === 'usage' ? 'usage' : 'probe')
                return
            }
            if (result?.status === 'rejected') {
                this.close({
                    resetsAt: result.resetsAt ?? null,
                    rateLimitType: result.rateLimitType ?? null,
                    cause: result.cause ?? 'usage',
                    reason: result.reason ?? null,
                })
                return
            }
            this.persist()
            this.schedule()
        })().finally(() => {
            this.probing = null
        })
        return this.probing
    }

    /** 下一个要唤醒的会话（待唤醒或已交出还没完成的）：中枢优先，其余按首次被拒的时间。交给准入方、不唤醒、唤醒失败的不挑。 */
    nextWake() {
        const sessions = this.record.last?.sessions ?? {}
        const main = this.deps.mainSessionId?.()
        const waiting = Object.entries(sessions)
            .filter(([sessionId, ledger]) => ledger.answeredAt === null && (ledger.wake === 'pending' || ledger.wake === 'delivered')
                && !this.longTurns.has(sessionId))
        waiting.sort(([leftId, left], [rightId, right]) => {
            if (leftId === main) return -1
            if (rightId === main) return 1
            return left.firstAt - right.firstAt
        })
        return waiting[0]?.[0]
    }

    /** 逐个唤醒；同一时刻只有一个在跑。 */
    runWakes() {
        if (this.waking !== null) return this.waking
        this.waking = (async () => {
            while (!this.closed && !this.limited() && this.record.last !== null) {
                const sessionId = this.nextWake()
                if (sessionId === undefined) break
                await this.wakeOne(sessionId)
            }
        })().catch((error) => {
            this.deps.logger?.warn?.(`galatea-${this.deps.category}: 恢复后唤醒会话失败：${describeError(error)}`)
        }).finally(() => {
            this.waking = null
        })
        return this.waking
    }

    /** 记下这个会话恢复后答过了积压。 */
    async markAnswered(sessionId, ledger, at) {
        ledger.answeredAt = at
        ledger.wake = 'answered'
        this.reportAnswered(sessionId, ledger)
        await this.persist()
    }

    /**
     * 这个会话恢复后的唤醒交给准入方了（核心把被唤醒的那一轮拦在准入上时调）：执行方根本没被调到，闸门等不到那一轮结束，
     * 等满只会记成唤醒失败、核对时报"没接上"——那不是失败，是交给了准入方。
     *
     * 只管当前这次恢复（`record.last`，按 `outageId` 认）。状态在第一次 `await` 以前就改完，唤醒队列马上能看下一个。
     */
    handedOver(sessionId) {
        const id = String(sessionId)
        const last = this.record.last
        const ledger = last?.sessions?.[id]
        // 这次恢复里没有这个会话、已经答过、已经不再等它（不唤醒、已经交给准入方）：什么都不做。
        if (ledger === undefined || ledger.answeredAt !== null || ['answered', 'deferred', 'handed-over'].includes(ledger.wake)) {
            return Promise.resolve()
        }
        ledger.wake = 'handed-over'
        // 队列（`nextWake`）、重启后的复查（`recheck`）、核对都跳过它；等着的一轮也不用再等了。
        this.recheck.delete(id)
        this.longTurns.delete(id)
        const waiters = this.endWaiters.get(id) ?? []
        if (waiters.length > 0) this.endWaiters.delete(id)
        for (const waiter of waiters) waiter.resolve('handed-over')
        // 核对时已经报过"没接上"的：按同一个 subject 补一条 resolved，写明交到了哪里。
        if (ledger.reportedAt !== undefined) {
            this.deps.report?.(reportKinds(this.deps.category).wakeUnanswered, {
                sessionId: id,
                text: `额度恢复后会话 ${id} 的那一轮被拦下了，已交给准入方，不再等它`,
                data: { subject: `${last.outageId}-${id}`, outageId: last.outageId, resolved: true },
            })
        }
        return this.persist()
    }

    /**
     * 处理队列里的一个会话，一次只推进一步（之后由队列再看它）：
     * 1. 本进程里它正有一轮恢复后开始的在进行：那一轮就在处理积压，等它结束（不往里排唤醒）；
     * 2. 已交出、这一轮的结果本进程不知道（Host 重启过，或转交入口说已经交过）：按会话里的实际事件判断，答过的记下，
     *    唤醒的话还在会话里排着、或最后一轮还没结束的等它；
     * 3. 否则交一次唤醒（第几次就用第几个转交键），只等被唤醒的那一轮结束。
     */
    async wakeOne(sessionId) {
        const last = this.record.last
        const ledger = last.sessions[sessionId]
        /**
         * 进来时的那一次恢复还在不在、这个会话是不是还没交给准入方。
         *
         * `wakeOne` 的每一步之间都可能停在一个 `await` 上：等一轮结束、读会话事件、写盘、投递唤醒。停着的时候这次恢复可能已经结束
         * （又额度用完），或者被唤醒的那一轮被准入拦下、核心已经调了 `handedOver`——执行方没被调到，那一轮不会以"结束"的形式回来。
         * 这时再往下走，就会把 `handed-over` 覆盖成 `failed`／`unavailable`、把会话加回复查或 `longTurns`、再交一次唤醒，
         * 或者在一个已经不属于它的批次里登记一个永远等不到的等待。所以每个等待点之后、改任何状态之前，先看这两样，不对就当场收手。
         */
        const stale = () => this.record.last?.outageId !== last.outageId || ledger.wake === 'handed-over'
        const running = this.active.get(sessionId)
        if (running !== undefined && running.startedAt >= last.recoveredAt) {
            const outcome = await this.waitEnd(sessionId, { wakeOnly: false }).promise
            if (stale()) return
            // 等不到结束（一轮跑得太久）：先放行别的会话，那一轮结束后再看它。
            if (outcome === 'timeout' && this.active.has(sessionId)) this.longTurns.add(sessionId)
            return
        }
        if (this.recheck.has(sessionId)) {
            this.recheck.delete(sessionId)
            let seen = null
            try {
                seen = await this.deps.sessionState?.(sessionId, { since: last.recoveredAt, marker: wakeMarker(last.outageId) }) ?? null
            } catch (error) {
                this.deps.logger?.warn?.(`galatea-${this.deps.category}: 读不出 ${sessionId} 恢复后的事件：${describeError(error)}`)
            }
            if (stale()) return
            if (typeof seen?.answeredAt === 'number') {
                // 答过就不再唤醒；`markAnswered` 先把状态改好再写盘，写盘期间交接按 `handedOver` 的规矩不做事（已答过）。
                await this.markAnswered(sessionId, ledger, seen.answeredAt)
                return
            }
            if (seen?.busy === true) {
                // 有一轮还没结束（多半就是带着唤醒的那一轮）：等它，结束后再按事件判断一次。等的时候交给了准入方，`handedOver` 会放掉这个等待。
                this.recheck.add(sessionId)
                await this.waitEnd(sessionId, { wakeOnly: false }).promise
                return
            }
        }
        if (ledger.attempts >= this.config.wakeAttempts) {
            ledger.wake = 'failed'
            await this.persist()
            return
        }
        ledger.attempts += 1
        const base = `quota-${last.outageId}-${sessionId}`
        const key = ledger.attempts === 1 ? base : `${base}-r${ledger.attempts}`
        ledger.wake = 'delivered'
        ledger.wokeAt = this.now()
        await this.persist()
        // 写盘期间交给了准入方（或这次恢复结束了）：唤醒不再交出去，免得交出去没人等它。
        if (stale()) return
        // 先登记等待再交出：被唤醒的那一轮可能很快就结束。
        const wait = this.waitEnd(sessionId, { wakeOnly: true })
        let result
        try {
            result = this.deps.wake === undefined
                ? { status: 'unavailable', reason: 'NO_DELIVERY' }
                : await this.deps.wake(sessionId, { key, text: wakeText(ledger, last, this.now(), this.deps.timezone?.(), { product: this.deps.product, windowWords: this.deps.windowWords ?? {} }) })
        } catch (error) {
            result = { status: 'unavailable', reason: describeError(error) }
        }
        // 投递期间交给了准入方（或这次恢复结束了）：撤销刚登记的等待，不按这次投递的结果改状态。
        if (stale()) {
            wait.cancel()
            return
        }
        if (result?.status === 'unavailable') {
            wait.cancel()
            ledger.wake = 'unavailable'
            this.deps.logger?.warn?.(`galatea-${this.deps.category}: 额度恢复后没能唤醒 ${sessionId}（${result.reason ?? '不明'}），到核对时报出来`)
            await this.persist()
            return
        }
        if (result?.status === 'held') {
            // 部署前排空时核心先存着，排空结束或重启后补交：记成 held，不等这一轮（等了会超时、误记成唤醒失败），
            // 队列和重启后的复查都不再挑它（不然会换键再交，补交时就成了两条唤醒）；补交后那一轮正常结束照常记成答过。
            wait.cancel()
            ledger.wake = 'held'
            await this.persist()
            return
        }
        if (result?.status === 'duplicate') {
            // 这个键已经在会话里：结果按会话里的实际事件判断（下一步队列再看它）。
            wait.cancel()
            if (ledger.answeredAt === null) this.recheck.add(sessionId)
            return
        }
        const outcome = await wait.promise
        // 等的那一轮结束以后（或等待被 `handedOver` 放掉以后）：先核对，不把交接记成唤醒失败。
        if (stale()) return
        if (outcome === 'timeout' && ledger.answeredAt === null && ledger.wake === 'delivered' && !this.limited()) {
            ledger.wake = 'failed'
            this.deps.logger?.warn?.(`galatea-${this.deps.category}: ${sessionId} 被唤醒的那一轮 ${this.config.wakeTurnMinutes} 分钟没有结束，先唤醒下一个`)
            await this.persist()
        }
    }

    /** 停掉计时（Host 卸载）。 */
    stop() {
        this.closed = true
        this.clearTimers()
        this.seenUserInputs.clear()
        for (const waiters of [...this.endWaiters.values()]) for (const waiter of waiters) waiter.resolve('stopped')
    }
}
