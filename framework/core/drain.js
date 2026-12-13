/**
 * 部署前排空 `core.drain`：阶段和一条控制队共同维护入口屏障与存储中的投递。
 *
 * - 部署排空全局挡住入口；Host 启动补交时按目标检查依赖和在先投递。
 * - `begin`、`end` 和每趟有限批补交进入同一控制队。补交每次只处理开始时到期的快照；终结行只清理、不再投递。
 * - `end` 捕获调用时的排空编号，关闭入口挪存，等待在途写落盘后清除本次标记和无键证据，再在自己的队列步骤里补交。
 * - 部署收尾补交到期行后回到 `idle`；启动补交等依赖就绪和所有有效暂存行交完。
 * - `start` 分两段：先读存储、清旧标记并建立屏障；核心就绪后再由 `replayHeld('restart')` 补交，避免启动等待依赖核心装配的投递。
 * - 退避行按 1、5、15、60、180 分钟重试；试满 6 次放弃并报告原文。`unknown` 完整报告后终结，不自动重交。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/drain
 */

import { describeError } from '../executor/errors.js'
import { opensTurn } from './deliver.js'
import { createHash, randomUUID } from 'node:crypto'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const drainDomainSpec = defineDomain({
    name: 'mind_framework_drain',
    version: 1,
    layout: 'per-record',
    tables: {
        marks: {
            valueSchema: z.object({ since: z.number(), until: z.number(), by: z.string() }).strict(),
        },
        held: {
            valueSchema: z.object({
                to: z.string(),
                key: z.string(),
                message: z.record(z.string(), z.unknown()),
                stashReplay: z.object({ preserveId: z.boolean(), exactTarget: z.boolean() }).strict().optional(),
                at: z.number(),
                order: z.number(),
                attempts: z.number(),
                nextAt: z.number(),
            }).strict(),
        },
        delivered: {
            valueSchema: z.object({ heldId: z.string(), at: z.number() }).strict(),
        },
        // 存储域要求表名为 snake_case；对应合同中的逻辑表 unkeyedLeft。
        unkeyed_left: {
            valueSchema: z.object({
                sessionId: z.string(),
                drainId: z.string(),
                count: z.number(),
                bySource: z.record(z.string(), z.number()),
                messageIds: z.array(z.string()),
                at: z.number(),
            }).strict(),
        },
    },
})

/** 补交失败后隔多久再试：1 分钟、5 分钟、15 分钟、1 小时、3 小时；第 6 次还失败就放弃。 */
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 60 * 60_000]
const MAX_ATTEMPTS = BACKOFF_MS.length + 1
/** 启动补交期间每分钟重查，启动满 10 分钟后报告未就绪的依赖。 */
const STARTUP_CHECK_MS = 60_000
const STARTUP_STALL_MS = 10 * 60_000
/**
 * 已经到期、还没交的行，隔这么久再排一趟。不取 0：万一某一行每趟都交不出、退避也记不上，
 * 不至于在定时器里原地连转，一秒一趟、每趟都报出来。
 */
const DUE_RETRY_MS = 1_000

/** 存储域的键只能用字母、数字、`_`、`-`：目标加键取 sha256，原值记在记录里。 */
const recordId = (...parts) => createHash('sha256').update(parts.map(String).join('\u0000')).digest('hex')
const heldId = (to, key) => recordId('held', to, key)
/** 排空标记只用一个键。 */
const MARK_KEY = 'mark'

/**
 * @param deps.table - `name => 表对象`：`get` 同步、`put`/`delete` 返回 Promise、`entries` 同步可迭代。
 * @param deps.deliver - 核心的正常投递 `(to, message) => Promise<{ status, reason? }>`。
 * @param deps.resolveTarget - 核心的同步目标解析 `(to) => sessionId | null`；查询和报告使用解析后的会话号。
 * @param deps.declarationOf - 分类器的来源声明查询 `(kind, form)`。
 * @param deps.report - 报异常。
 * @param deps.now - 取当前时间（测试用）。
 * @param deps.timers - `{ set, clear }`（测试用假定时器）。
 */
export function createDrain({ table, deliver, resolveTarget = to => to, declarationOf = () => undefined, report, now = Date.now, timers = { set: setTimeout, clear: clearTimeout }, retryStash,
    startupStatus = () => ({ assembled: true, issues: new Map(), required: [] }), dependenciesOf = () => [], reportStartupStall }) {
    const marks = () => table('marks')
    const held = () => table('held')
    const delivered = () => table('delivered')
    const unkeyedLeft = () => table('unkeyed_left')
    const beginListeners = new Set()
    const endListeners = new Set()
    const startupProgressListeners = new Set()
    /** 阶段表达入口屏障；`opening` 写标记期间也必须立即挡住新入口。 */
    let phase = 'idle'
    let drainId = null
    let pendingBegins = 0
    /** 当前排空标记的公开字段；是否处于排空一律由 phase 和 drainId 判断。 */
    let mark = null
    /** 到期自动解除的定时器。 */
    let timer = null
    /** 补交失败后的重试定时器。 */
    let retryTimer = null
    /** 启动停滞兜底的定时器。 */
    let stallTimer = null
    /** 当前补交波次累计值；只在屏障真正释放时通知一次。 */
    let replayWave = null
    let startupReplayPending = false
    let startupAt
    let startupCheckPending = false
    const reportedDependencies = new Set()
    /** 已完成的补交波次等待完整入口屏障释放；排队 begin 可能接续新排空，不能提前通知或丢掉旧波次。 */
    const pendingEnded = []
    /** `end` 等删除重试时的唤醒器；再次 end 或 dispose 可同步结束等待。 */
    let endRetryWake = null
    /** 核心卸下后不再补交、不再通知。 */
    let disposed = false
    /** hold 和挪存共用只增不减的 order；从已存条目里最大的续起。 */
    let nextOrder = 1
    for (const [, value] of held().entries()) {
        if (typeof value?.order === 'number' && value.order >= nextOrder) nextOrder = value.order + 1
    }
    /** 控制操作共用一条队：避免 begin、end、补交彼此交错；投递写入留在队外，免得 end 等自己。 */
    let stepQueue = []
    let runningStep = null
    let stepTail = Promise.resolve()
    /** 当前补交行供队头卡住报告定位；交付或中断后立即清空。 */
    let replayingItem = null
    /** 已明确终结但 held 删除未完成的行，本进程内也只清理不再投递。 */
    const terminalHeld = new Set()
    /**
     * 退避写不进存储的行：内存里记下这次的次数和下次时刻，本进程照它退避。
     * 不记的话，那一行在存储里还是“到期”，每一趟都交它、每一趟都写不进，补交就空转。
     */
    const backoffInMemory = new Map()
    /** 一行的有效状态：存储里的值叠上内存里没写成的退避。 */
    const effective = (id, value) => backoffInMemory.has(id) ? { ...value, ...backoffInMemory.get(id) } : value
    let abandonedReported = false
    /** 正在写入排空存储的操作；不进控制队，避免 end 等待队内自己的写。 */
    const inFlightWrites = new Map()
    const unsafe = new Map()
    let stashRetryTimer = null
    let settledWaiters = []
    let stashSequence = 0

    function disposedResult(kind) {
        if (kind === 'begin') return { fresh: false, status: 'disposed' }
        if (kind === 'end') return { ended: false, status: 'disposed' }
        return { status: 'disposed' }
    }

    function enqueueStep(kind, run, { deadlineAt } = {}) {
        if (disposed) return Promise.resolve(disposedResult(kind))
        let resolveResult
        let rejectResult
        const result = new Promise((resolve, reject) => {
            resolveResult = resolve
            rejectResult = reject
        })
        const entry = { kind, run, deadlineAt, resolveResult, rejectResult, settled: false, stuckTimer: null, stuckReported: false }
        stepQueue.push(entry)
        const task = stepTail.then(async () => {
            const index = stepQueue.indexOf(entry)
            if (index >= 0) stepQueue.splice(index, 1)
            if (disposed) {
                entry.settled = true
                resolveResult(disposedResult(kind))
                return
            }
            if (deadlineAt !== undefined && deadlineAt <= now()) {
                entry.settled = true
                resolveResult({ fresh: false, status: 'expired' })
                return
            }
            runningStep = entry
            entry.stuckTimer = timers.set(() => {
                if (runningStep !== entry || entry.settled || entry.stuckReported) return
                entry.stuckReported = true
                const elapsed = now() - entry.startedAt
                const current = replayingItem
                report('core/drain-step-stuck', {
                    text: `排空${kind}步骤已运行 ${Math.max(0, elapsed)} 毫秒仍未完成${current ? `，正在补交 ${current.to} 的投递键 ${current.key}` : ''}。存着的投递都在排空存储里、不丢；屏障会一直竖着；重启 Host 恢复。`,
                    data: { kind, elapsed, ...(current ? { to: current.to, key: current.key } : {}) },
                })
            }, 2 * 60_000)
            entry.stuckTimer?.unref?.()
            entry.startedAt = now()
            try {
                const value = await run()
                entry.settled = true
                resolveResult(value)
            } catch (error) {
                entry.settled = true
                rejectResult(error)
            } finally {
                if (entry.stuckTimer !== null) timers.clear(entry.stuckTimer)
                if (runningStep === entry) runningStep = null
            }
        })
        stepTail = task.then(undefined, () => {})
        return result
    }

    function heldCount() {
        let count = 0
        for (const [id] of held().entries()) if (!terminalHeld.has(id) && delivered().get(id) === undefined) count += 1
        return count
    }

    function missingFor(sessionId, reply, issues) {
        return dependenciesOf(sessionId, reply).filter(dependency => issues.has(dependency))
    }

    function blocks(sessionId, reply) {
        if (pendingBegins > 0) return true
        if (!startupReplayPending) return phase !== 'idle'
        const { issues } = startupStatus()
        if (issues.has('drain') || missingFor(sessionId, reply, issues).length > 0) return true
        for (const entry of inFlightWrites.values()) {
            if (entry.kind === 'hold' && resolveTarget(entry.to) === sessionId) return true
        }
        for (const [id, row] of held().entries()) {
            if (resolveTarget(row.to) === sessionId && !terminalHeld.has(id) && delivered().get(id) === undefined
                && effective(id, row).attempts <= 2) return true
        }
        return false
    }

    /** 表里 `nextAt > now()` 的条数：正在等重试的。 */
    function waitingCount() {
        let count = 0
        const n = now()
        for (const [id, value] of held().entries()) {
            if (!terminalHeld.has(id) && delivered().get(id) === undefined && effective(id, value).nextAt > n) count += 1
        }
        return count
    }

    /** 取一条消息的文本预览：取前 `max` 个字，没有文本就空串。 */
    function preview(message, max) {
        const text = typeof message?.text === 'string' ? message.text : ''
        return text.slice(0, max)
    }

    function clearTimer(kind) {
        if (kind === 'expire') {
            if (timer !== null) {
                timers.clear(timer)
                timer = null
            }
        } else if (kind === 'retry') {
            if (retryTimer !== null) {
                timers.clear(retryTimer)
                retryTimer = null
            }
        } else if (kind === 'stall') {
            if (stallTimer !== null) {
                timers.clear(stallTimer)
                stallTimer = null
            }
        }
    }

    /** 通知一个排空回调：抛错或拒绝时报 `core/drain-listener-failed`，不影响别的回调。 */
    function notify(listener, arg) {
        try {
            const result = listener(arg)
            if (typeof result?.then === 'function') {
                result.then(undefined, error => report('core/drain-listener-failed', { text: `排空回调出错（${describeError(error)}）` }))
            }
        } catch (error) {
            report('core/drain-listener-failed', { text: `排空回调出错（${describeError(error)}）` })
        }
    }

    function whenWritesSettled() {
        if (inFlightWrites.size === 0) return Promise.resolve()
        return new Promise(resolve => settledWaiters.push(resolve))
    }

    function registerInFlight(entry) {
        inFlightWrites.set(entry.id, entry)
    }

    function settleInFlight(id) {
        inFlightWrites.delete(id)
        if (inFlightWrites.size === 0) {
            for (const resolve of settledWaiters) resolve()
            settledWaiters = []
        }
    }

    /** 屏障刚放开时已通过入口检查的投递可能迟到；落盘后排一趟 late-hold 补交。 */
    function afterIdleHold() {
        if (disposed || phase !== 'idle') return
        runPass('late-hold').catch(error => {
            if (!disposed) report('core/drain-replay-failed', { text: `迟到投递补交出错（${describeError(error)}）` })
        })
    }

    function clearStashRetry() {
        if (stashRetryTimer !== null) {
            timers.clear(stashRetryTimer)
            stashRetryTimer = null
        }
    }

    function scheduleStashRetry() {
        clearStashRetry()
        if (disposed || phase !== 'draining' || unsafe.size === 0 || typeof retryStash !== 'function') return
        stashRetryTimer = timers.set(async () => {
            stashRetryTimer = null
            if (disposed || phase !== 'draining') return
            for (const entry of [...unsafe.values()]) {
                if (disposed || phase !== 'draining') break
                try {
                    await retryStash(entry.sessionId, entry.drainId)
                    if (disposed) return
                } catch (error) {
                    if (disposed) return
                    report('core/drain-stash-retry-failed', {
                        text: `重挪会话 ${entry.sessionId} 失败（${describeError(error)}）`,
                        data: { sessionId: entry.sessionId, drainId: entry.drainId },
                    })
                }
            }
            scheduleStashRetry()
        }, 30_000)
        stashRetryTimer?.unref?.()
    }

    function unkeyedLeftSnapshot() {
        return [...unkeyedLeft().entries()].map(([, value]) => ({
            ...value,
            bySource: { ...value.bySource },
            messageIds: [...value.messageIds],
        }))
    }

    function status() {
        return {
            active: phase !== 'idle' || pendingBegins > 0,
            phase,
            drainId,
            since: mark?.since ?? null,
            until: mark?.until ?? null,
            by: mark?.by ?? null,
            held: heldCount(),
            waiting: waitingCount(),
            pendingBegins,
            stashing: inFlightWrites.size,
            unsafe: [...unsafe.values()].map(entry => ({ ...entry })),
        }
    }

    async function begin({ by, maxMs = 600_000, deadlineAt } = {}) {
        if (typeof by !== 'string' || by === '') throw new TypeError('begin 需要非空的 by')
        if (!Number.isInteger(maxMs) || maxMs < 1 || maxMs > 3_600_000) throw new TypeError('maxMs 要是 1 到 3,600,000 的整数')
        if (deadlineAt !== undefined && (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt))) throw new TypeError('deadlineAt 要是有限的毫秒时间戳')
        pendingBegins += 1
        return enqueueStep('begin', async () => {
            if (disposed) return { fresh: false, status: 'disposed' }
            if (phase === 'draining') return { ...mark, fresh: false, drainId }
            startupReplayPending = false
            clearTimer('stall')
            phase = 'opening'
            drainId = randomUUID()
            const since = now()
            const next = { since, until: since + maxMs, by }
            mark = next
            try {
                await marks().put(MARK_KEY, next)
                if (disposed) return { fresh: false, status: 'disposed' }
            } catch (error) {
                if (disposed) return { fresh: false, status: 'disposed' }
                mark = null
                drainId = null
                phase = 'replaying'
                replayWave = { reason: 'begin-failed', replayed: 0, failed: 0, unknown: 0 }
                await pass('begin-failed')
                if (disposed) return { fresh: false, status: 'disposed' }
                throw error
            }
            // 新排空开始先清上一次的无键证据。标记已经写成，清不掉只报、不让 begin 失败：
            // 每行带着排空编号，留下的旧行认得出来，这个会话这次再统计时也会覆盖它。
            for (const [id] of [...unkeyedLeft().entries()]) {
                try {
                    await unkeyedLeft().delete(id)
                } catch (error) {
                    report('core/drain-unkeyed-clear-failed', {
                        text: `清上一次排空的无键证据失败（${describeError(error)}），旧行留着，按排空编号区分`,
                        data: { id },
                    })
                }
                if (disposed) return { fresh: false, status: 'disposed' }
            }
            phase = 'draining'
            unsafe.clear()
            scheduleStashRetry()
            timer = timers.set(() => {
                timer = null
                report('core/drain-expired', { text: `排空标记到期自动解除（by ${by}）：部署脚本可能没走完` })
                end({ reason: 'expired' }).catch(error => {
                    report('core/drain-replay-failed', { text: `排空到期解除出错（${describeError(error)}）` })
                })
            }, maxMs)
            timer?.unref?.()
            for (const listener of [...beginListeners]) notify(listener, { ...next, drainId })
            return { ...next, fresh: true, drainId }
        }, { deadlineAt }).finally(() => {
            // 只有这次 begin 能精确配对它同步增加的计数；别的步骤结束时不能替它减。
            pendingBegins -= 1
            flushEnded()
        })
    }

    function hold(to, message, position, stashReplay) {
        const id = heldId(to, message.key)
        const existing = held().get(id)
        const result = typeof message?.id === 'string' ? { status: 'held', messageId: message.id } : { status: 'held' }
        if (existing !== undefined) return Promise.resolve(result)
        // 在第一个 await 前同步定序并登记；hold 不进控制队，否则 end 等待 hold 时会自等死锁。
        const order = position?.order ?? nextOrder++
        const at = position?.at ?? now()
        const flightId = `hold-${++stashSequence}`
        registerInFlight({ id: flightId, kind: 'hold', to })
        return (async () => {
            try {
                await held().put(id, {
                    to, key: message.key, message, at, order, attempts: 0, nextAt: 0,
                    ...stashReplay === undefined ? {} : { stashReplay },
                })
                if (disposed) return result
                if (phase === 'idle') afterIdleHold()
                return result
            } finally {
                settleInFlight(flightId)
            }
        })()
    }

    function registerStash(forDrainId, sessionId, count) {
        if (disposed || phase !== 'draining' || forDrainId !== drainId || typeof sessionId !== 'string' || !Number.isInteger(count) || count < 0) return null
        for (const entry of inFlightWrites.values()) {
            if (entry.kind === 'stash' && entry.sessionId === sessionId) return null
        }
        const positions = []
        // 同步一次分完连续 order；挪存过程可 await，若届时才分配会被 hold 插队。
        for (let index = 0; index < count; index += 1) positions.push({ at: 0, order: nextOrder++ })
        const ticket = { id: `stash-${++stashSequence}`, drainId: forDrainId, sessionId, positions }
        registerInFlight({ ...ticket, kind: 'stash' })
        return ticket
    }

    function finishStash(ticket, result) {
        const flight = inFlightWrites.get(ticket?.id)
        if (!flight) return
        if (!disposed) {
            if (result.remaining > 0) {
                unsafe.set(ticket.sessionId, {
                    sessionId: ticket.sessionId,
                    drainId: ticket.drainId,
                    remaining: result.remaining,
                    reason: result.reason ?? 'unknown',
                    at: now(),
                })
            } else {
                unsafe.delete(ticket.sessionId)
            }
            scheduleStashRetry()
        }
        settleInFlight(ticket.id)
    }

    async function recordUnkeyed(ticket, items) {
        const flight = inFlightWrites.get(ticket?.id)
        if (disposed || flight?.kind !== 'stash' || flight.sessionId !== ticket.sessionId || flight.drainId !== ticket.drainId) return
        const messageIds = new Set()
        const bySource = {}
        let count = 0
        for (const { messageId, sourceKind } of items) {
            if (messageIds.has(messageId)) continue
            if (messageId !== '') messageIds.add(messageId)
            bySource[sourceKind] = (bySource[sourceKind] ?? 0) + 1
            count += 1
        }
        const id = recordId('unkeyed', ticket.sessionId)
        if (count === 0) {
            await unkeyedLeft().delete(id)
            if (disposed) return
            return
        }
        await unkeyedLeft().put(id, {
            sessionId: ticket.sessionId,
            drainId: ticket.drainId,
            count,
            bySource,
            messageIds: [...messageIds],
            at: now(),
        })
        if (disposed) return
    }

    function hasPendingHeld(sessionId) {
        for (const [id, value] of held().entries()) {
            if (resolveTarget(value.to) !== sessionId || terminalHeld.has(id) || delivered().get(id) !== undefined) continue
            const source = value.message.source
            if (opensTurn(value.message, declarationOf) || declarationOf(source?.kind, source?.form)?.onDrain === 'stash') return true
        }
        return false
    }

    async function end(options = {}) {
        const { reason = 'manual', drainId: requestedDrainId } = options
        // 必须在调用瞬间捕获编号，避免排队等待期间误关掉后来开始的新排空。
        const capturedDrainId = requestedDrainId === undefined ? drainId : requestedDrainId
        if (endRetryWake) endRetryWake()
        return enqueueStep('end', async () => {
            if (disposed) return { ended: false, status: 'disposed' }
            if (phase === 'idle' || phase === 'replaying' || drainId !== capturedDrainId || capturedDrainId === null) {
                return { ended: false }
            }
            phase = 'closing'
            clearStashRetry()
            clearTimer('expire')
            // 等所有已登记写落盘后再删标记和补交，避免在途挪存/hold 丢在屏障之外。
            await whenWritesSettled()
            if (disposed) return { ended: false, status: 'disposed' }
            await deleteEndRows(capturedDrainId)
            if (disposed) return { ended: false, status: 'disposed' }
            mark = null
            unsafe.clear()
            phase = 'replaying'
            replayWave = { reason, replayed: 0, failed: 0, unknown: 0 }
            const summary = await pass(reason)
            if (disposed) return { ended: false, status: 'disposed' }
            return { ended: true, ...summary }
        })
    }

    async function deleteEndRows(capturedDrainId) {
        while (!disposed) {
            let failed = false
            try {
                await marks().delete(MARK_KEY)
                if (disposed) return
                for (const [id, value] of [...unkeyedLeft().entries()]) {
                    if (value.drainId !== capturedDrainId) continue
                    await unkeyedLeft().delete(id)
                    if (disposed) return
                }
                return
            } catch (error) {
                if (disposed) return
                failed = true
                report('core/drain-end-failed', {
                    text: `排空结束清理失败（${describeError(error)}），仍留在 closing 并将在 30 秒后重试`,
                    data: { drainId: capturedDrainId },
                })
            }
            if (!failed) return
            await waitEndRetry()
            if (disposed) return
        }
    }

    function waitEndRetry() {
        return new Promise(resolve => {
            let settled = false
            let handle = null
            const finish = () => {
                if (settled) return
                settled = true
                if (handle !== null) timers.clear(handle)
                if (endRetryWake === finish) endRetryWake = null
                resolve()
            }
            endRetryWake = finish
            handle = timers.set(finish, 30_000)
            handle?.unref?.()
        })
    }

    function replayHeld(reason) {
        return runPass(reason)
    }

    /** 定时器、启动和主动请求的补交都进入控制队；end 在自身步骤内直接调用 pass，避免排队等自己。 */
    function runPass(reason) {
        return enqueueStep('replay', () => pass(reason))
    }

    async function clearTerminalRows() {
        // 已交到、unknown 或放弃的行已经作出终结决定；删除失败也只清理，绝不再投递。
        for (const [id] of [...delivered().entries()]) {
            if (disposed) return
            if (held().get(id) === undefined) {
                try {
                    await delivered().delete(id)
                } catch {}
                if (disposed) return
            }
        }
        for (const [id, value] of [...held().entries()]) {
            if (disposed) return
            if (!terminalHeld.has(id) && delivered().get(id) === undefined) continue
            try {
                await held().delete(id)
                if (disposed) return
                try {
                    await delivered().delete(id)
                } catch {}
                if (disposed) return
                terminalHeld.delete(id)
            } catch (error) {
                if (!disposed) reportRemoveFailed(value, error)
            }
        }
    }

    async function pass(reason) {
        const zero = { replayed: 0, failed: 0, unknown: 0, waiting: waitingCount() }
        if (disposed) return { status: 'disposed' }
        if (phase !== 'idle' && phase !== 'replaying') return zero
        if (reason === 'restart' && !startupReplayPending) return zero
        const startup = startupReplayPending
        const readiness = startup ? startupStatus() : null
        if (readiness && (!readiness.assembled || readiness.issues.has('drain'))) return zero
        const startedPhase = phase
        let replayedCount = 0
        let failedCount = 0
        let unknownCount = 0
        // 一趟只取开始时已到期的快照，避免新 hold 不断进入而让队列中的控制步饥饿。
        await clearTerminalRows()
        if (disposed) return { status: 'disposed' }
        const items = replaySchedule().filter(item => item.dueAt <= now())
        const blockedSessions = new Set()
        for (const snapshot of items) {
            if (disposed) return { status: 'disposed' }
            const current = held().get(snapshot.id)
            if (current === undefined) continue
            const item = { id: snapshot.id, ...effective(snapshot.id, current) }
            if (terminalHeld.has(item.id) || delivered().get(item.id) !== undefined) {
                await clearTerminalRows()
                if (disposed) return { status: 'disposed' }
                continue
            }
            const target = resolveTarget(item.to) ?? item.to
            if (blockedSessions.has(target)) continue
            if (readiness && missingFor(target, item.message.reply, readiness.issues).length > 0) {
                if (item.attempts <= 2) blockedSessions.add(target)
                continue
            }
            replayingItem = { to: item.to, key: item.key }
            let outcome
            try {
                outcome = await attempt(item)
            } catch (error) {
                // 写退避记录这类存储写失败：报出来、这一行算失败，接着交下一行。不让整趟抛出去：
                // 抛出去的话，定时器排的那一趟没人接，阶段也停在 replaying 收不了尾。
                outcome = disposed ? 'disposed' : 'failed'
                if (!disposed) {
                    report('core/drain-replay-failed', {
                        text: `补交给 ${item.to} 的 ${item.key} 出错（${describeError(error)}），这一行留着，按退避再交`,
                        data: { to: item.to, key: item.key },
                    })
                }
            }
            replayingItem = null
            if (disposed) return { status: 'disposed' }
            const retained = held().get(item.id)
            if (retained !== undefined && !terminalHeld.has(item.id) && delivered().get(item.id) === undefined
                && effective(item.id, retained).attempts <= 2) blockedSessions.add(target)
            if (outcome === 'replayed') replayedCount += 1
            else if (outcome === 'failed') failedCount += 1
            else if (outcome === 'unknown') unknownCount += 1
        }
        replayingItem = null
        const summary = { replayed: replayedCount, failed: failedCount, unknown: unknownCount, waiting: waitingCount() }
        await afterPass(reason, summary, startedPhase)
        return disposed ? { status: 'disposed' } : summary
    }

    async function afterPass(reason, summary, startedPhase) {
        if (disposed) return
        if (startedPhase === 'idle') {
            scheduleRetry()
            return
        }
        if (phase !== 'replaying') return
        if (!replayWave) replayWave = { reason, replayed: 0, failed: 0, unknown: 0 }
        replayWave.replayed += summary.replayed
        replayWave.failed += summary.failed
        replayWave.unknown += summary.unknown
        // 先等异步 hold、挪存都落盘，再同步检查到期行；屏障不能先放开而漏掉尚未可见的行。
        await whenWritesSettled()
        while (startupReplayPending && !disposed && inFlightWrites.size > 0) await whenWritesSettled()
        if (disposed) return
        const schedule = startupReplayPending ? startupSchedule() : replaySchedule()
        const due = schedule.some(item => item.dueAt <= now())
        if (due) {
            runPass(reason).catch(error => {
                if (!disposed) report('core/drain-replay-failed', { text: `继续补交出错（${describeError(error)}）` })
            })
            return
        }
        if (startupReplayPending) {
            const { issues, required } = startupStatus()
            if (heldCount() > 0 || required.some(dependency => issues.has(dependency))) {
                scheduleRetry(schedule)
                if (pendingBegins === 0) {
                    for (const listener of [...startupProgressListeners]) notify(listener)
                }
                return
            }
            clearTimer('stall')
        }
        phase = 'idle'
        startupReplayPending = false
        drainId = null
        scheduleRetry()
        const wave = replayWave
        replayWave = null
        if (!disposed && wave) {
            pendingEnded.push({ reason: wave.reason, replayed: wave.replayed, failed: wave.failed, unknown: wave.unknown, waiting: waitingCount() })
            flushEnded()
        }
    }

    function flushEnded() {
        while (!disposed && pendingEnded.length > 0 && pendingBegins === 0 && phase === 'idle') {
            const ended = pendingEnded.shift()
            // 每个监听者拿自己的副本，前一个改了也不影响后面的（同 onBegin）。
            for (const listener of [...endListeners]) notify(listener, { ...ended })
        }
    }

    async function attempt(item) {
        // 与正常投递同步解析同一个目标；投递等待期间中枢可能改变，报告仍定位这次真正交付的会话。
        const sessionId = resolveTarget(item.to)
        let result
        try {
            result = await deliver(item.to, { ...item.message, drain: 'pass' }, item.stashReplay)
        } catch (error) {
            if (disposed) return 'disposed'
            await retryLater(item, describeError(error))
            if (disposed) return 'disposed'
            return 'failed'
        }
        if (disposed) return 'disposed'
        if (result?.status === 'delivered' || result?.status === 'duplicate') {
            // 只有本趟实际交出的叫醒才记债；历史 duplicate 只终结自身。
            try {
                if (result.status === 'delivered' && ['now', 'steer'].includes(item.message.wake ?? 'now')) {
                    for (const earlier of replaySchedule()) {
                        if (earlier.at > item.at || (earlier.at === item.at && earlier.order >= item.order)) continue
                        if ((resolveTarget(earlier.to) ?? earlier.to) !== (sessionId ?? item.to)) continue
                        const row = held().get(earlier.id)
                        // 只随领的上下文晚到也不欠叫醒；未标原意的旧行按原规则补债。
                        if (row.message.source?.deliveryWake === 'none') continue
                        const wake = row.message.wake === 'next-turn' ? 'now' : row.message.wake === 'none' ? 'steer' : null
                        if (wake === null) continue
                        await held().put(earlier.id, { ...row, message: { ...row.message, wake } })
                        if (disposed) return 'disposed'
                    }
                }
            } catch (error) {
                await retryLater(item, `记录欠叫醒失败：${describeError(error)}`)
                return disposed ? 'disposed' : 'failed'
            }
            await removeHeld(item)
            if (disposed) return 'disposed'
            return 'replayed'
        }
        if (result?.status === 'unknown') {
            report('core/drain-replay-unknown', {
                sessionId,
                text: `补交给 ${sessionId} 的投递（键 ${item.key}）落盘结果不明：可能已经在会话里，先核对；不自动重交。\n原文：\n${fullText(item.message)}`,
                data: { subject: item.id, to: item.to, key: item.key, message: item.message },
            })
            await removeHeld(item)
            if (disposed) return 'disposed'
            return 'unknown'
        }
        const why = result?.status === 'unavailable' ? result.reason ?? 'unavailable'
            : result?.status === 'held' ? 'held'
                : `补交得到未知结果 ${String(result?.status)}`
        await retryLater(item, why)
        if (disposed) return 'disposed'
        return 'failed'
    }

    function fullText(message) {
        return typeof message?.text === 'string' && message.text.length > 0
            ? message.text
            : '（这条没有文字，完整内容见报告数据）'
    }

    function reportRemoveFailed(item, error) {
        report('core/drain-remove-failed', {
            text: `删除补交记录 ${item.to} 的 ${item.key} 失败（${describeError(error)}）`,
            data: { to: item.to, key: item.key },
        })
    }

    async function retryLater(item, why) {
        const attempts = item.attempts + 1
        if (attempts >= MAX_ATTEMPTS) {
            // 放弃即为终结；正文必须在 text 中完整可见，因为报告消费不会保存 data.message。
            terminalHeld.add(item.id)
            report('core/drain-replay-abandoned', {
                text: `补交给 ${item.to} 的 ${item.key} 试了 ${attempts} 次都没成（${why}），放弃了。原文：\n${fullText(item.message)}`,
                data: { subject: item.id, to: item.to, key: item.key, attempts, message: item.message },
            })
            await removeHeld(item)
            return
        }
        const nextAt = now() + BACKOFF_MS[attempts - 1]
        backoffInMemory.set(item.id, { attempts, nextAt })
        await held().put(item.id, {
            to: item.to,
            key: item.key,
            message: item.message,
            ...item.stashReplay === undefined ? {} : { stashReplay: item.stashReplay },
            at: item.at,
            order: item.order,
            attempts,
            nextAt,
        })
        backoffInMemory.delete(item.id)
        if (disposed) return
        if (attempts === 3) report('core/drain-replay-delayed', {
            sessionId: resolveTarget(item.to),
            text: `补交给 ${item.to} 的 ${item.key} 持续失败（${why}），同会话后续输入开始先交；下次重试时间：${new Date(nextAt).toISOString()}`,
            data: { subject: item.id, to: item.to, key: item.key, reason: why, attempts, nextAt },
        })
        const minutes = Math.round(BACKOFF_MS[attempts - 1] / 60_000)
        report('core/drain-replay-failed', {
            text: `补交给 ${item.to} 的 ${item.key} 没成（${why}），第 ${attempts} 次，约 ${minutes} 分钟后再试`,
            data: { to: item.to, key: item.key, attempts, nextAt, preview: preview(item.message, 200) },
        })
    }

    async function removeHeld(item) {
        // 先记内存终结，删除若失败也绝不能在下一趟重投。
        terminalHeld.add(item.id)
        try {
            await held().delete(item.id)
        } catch (error) {
            if (disposed) return
            reportRemoveFailed(item, error)
            try {
                await delivered().put(item.id, { heldId: item.id, at: now() })
            } catch (markError) {
                if (disposed) return
                report('core/drain-remove-failed', {
                    text: `写入补交终结标记 ${item.to} 的 ${item.key} 失败（${describeError(markError)}）`,
                    data: { to: item.to, key: item.key },
                })
                return
            }
            return
        }
        backoffInMemory.delete(item.id)
        if (disposed) return
        if (delivered().get(item.id) !== undefined) {
            try {
                await delivered().delete(item.id)
            } catch {}
            if (disposed) return
        }
        terminalHeld.delete(item.id)
    }

    /** 同会话仅在前两档退避中保序；调度也看门槛，避免被压住的到期行空转。 */
    function replaySchedule() {
        const blockedUntil = new Map()
        return [...held().entries()]
            .filter(([id]) => !terminalHeld.has(id) && delivered().get(id) === undefined)
            .map(([id, value]) => ({ id, ...effective(id, value) }))
            .sort((left, right) => left.at - right.at || left.order - right.order)
            .map(item => {
                const target = resolveTarget(item.to) ?? item.to
                const dueAt = Math.max(item.nextAt, blockedUntil.get(target) ?? -Infinity)
                if (item.attempts <= 2) blockedUntil.set(target, dueAt)
                return { ...item, dueAt }
            })
    }

    function startupItems(issues) {
        const blocked = new Map()
        return replaySchedule().map(item => {
            const target = resolveTarget(item.to) ?? item.to
            const missing = new Set(blocked.get(target))
            for (const dependency of missingFor(target, item.message.reply, issues)) missing.add(dependency)
            if (issues.has('drain')) missing.add('drain')
            if (item.attempts <= 2 && missing.size > 0) blocked.set(target, missing)
            return { ...item, target, missing }
        })
    }

    function startupSchedule() {
        return startupItems(startupStatus().issues).filter(item => item.missing.size === 0)
    }

    /** 清掉旧的重试定时器；到期时刻已过就再排一趟有限批。 */
    function scheduleRetry(schedule = replaySchedule()) {
        clearTimer('retry')
        if (disposed) return
        const n = now()
        let earliest = null
        for (const item of schedule) {
            if (earliest === null || item.dueAt < earliest) earliest = item.dueAt
        }
        if (earliest === null) return
        retryTimer = timers.set(() => {
            retryTimer = null
            runPass('retry').catch(error => {
                if (!disposed) report('core/drain-replay-failed', { text: `重试定时补交出错（${describeError(error)}）` })
            })
        }, earliest > n ? earliest - n : DUE_RETRY_MS)
        retryTimer?.unref?.()
    }

    function scheduleStartupCheck() {
        stallTimer = timers.set(() => {
            stallTimer = null
            if (disposed || !startupReplayPending) return
            const { assembled, issues, required } = startupStatus()
            if (now() - startupAt >= STARTUP_STALL_MS) {
                const byDependency = new Map(required.map(dependency => [dependency, new Map()]))
                for (const { target, missing } of startupItems(issues)) {
                    for (const dependency of missing) {
                        if (!byDependency.has(dependency)) byDependency.set(dependency, new Map())
                        const counts = byDependency.get(dependency)
                        counts.set(target, (counts.get(target) ?? 0) + 1)
                    }
                }
                const stalled = [...byDependency]
                    .filter(([dependency]) => issues.has(dependency) && !reportedDependencies.has(dependency))
                    .map(([dependency, counts]) => ({ dependency, error: issues.get(dependency), targets: Object.fromEntries(counts) }))
                if (stalled.length > 0) {
                    for (const { dependency } of stalled) reportedDependencies.add(dependency)
                    notify(reportStartupStall, stalled)
                }
            }
            if (assembled && !startupCheckPending && !issues.has('drain')) {
                startupCheckPending = true
                void runPass('restart').catch(error => {
                    if (!disposed) report('core/drain-replay-failed', { text: `启动定时补交出错（${describeError(error)}）` })
                }).finally(() => { startupCheckPending = false })
            }
            scheduleStartupCheck()
        }, STARTUP_CHECK_MS)
        stallTimer?.unref?.()
    }

    async function start() {
        mark = null
        drainId = null
        clearTimer('expire')
        const value = marks().get(MARK_KEY)
        const hadMark = value !== undefined
        if (hadMark) {
            await marks().delete(MARK_KEY)
            if (disposed) return { hadMark, held: heldCount() }
            if (value.until < now()) {
                report('core/drain-expired', { text: `启动时发现过期的排空标记（by ${value.by}）：上次部署可能没走完` })
            }
        }
        const leftRows = [...unkeyedLeft().entries()].map(([, row]) => row)
        if (leftRows.length > 0) {
            const total = leftRows.reduce((sum, row) => sum + row.count, 0)
            report('core/drain-unkeyed-left', {
                text: `上次部署前这些会话里有 ${total} 条没投递键的输入，卸载时可能已被清掉`,
                data: { sessions: leftRows.map(row => ({ sessionId: row.sessionId, count: row.count, bySource: { ...row.bySource } })) },
            })
        }
        const heldCountValue = heldCount()
        // start 只立屏障，不补交：deliver 依赖核心完成装配，等它会卡住启动流程。
        if (hadMark || heldCountValue > 0) {
            phase = 'replaying'
            startupReplayPending = true
            startupAt = now()
            replayWave = { reason: 'restart', replayed: 0, failed: 0, unknown: 0 }
            scheduleStartupCheck()
        }
        return { hadMark, held: heldCountValue }
    }

    /** 普通重启（无排空标记、无暂存行）但已有必选启动依赖未就绪时，同样立起启动补交屏障与 10 分钟报警。 */
    function ensureStartupReplay() {
        if (disposed || phase !== 'idle' || startupReplayPending || pendingBegins > 0) return false
        const { issues, required } = startupStatus()
        if (!required.some(dependency => issues.has(dependency))) return false
        phase = 'replaying'
        startupReplayPending = true
        startupAt = now()
        replayWave = { reason: 'restart', replayed: 0, failed: 0, unknown: 0 }
        scheduleStartupCheck()
        return true
    }

    function dispose() {
        if (disposed) return
        disposed = true
        if (endRetryWake) endRetryWake()
        clearTimer('expire')
        clearTimer('retry')
        clearTimer('stall')
        clearStashRetry()
        const queued = stepQueue.filter(entry => !entry.settled)
        const unfinished = [...runningStep && !runningStep.settled ? [runningStep] : [], ...queued]
        // 只结算独立的调用结果，不改变运行步骤和 phase，不假称底层 I/O 已取消。
        for (const entry of unfinished) {
            entry.settled = true
            if (entry.stuckTimer !== null) timers.clear(entry.stuckTimer)
            entry.resolveResult(disposedResult(entry.kind))
        }
        pendingEnded.length = 0
        if (unfinished.length > 0 && !abandonedReported) {
            abandonedReported = true
            const running = runningStep?.kind ?? null
            const queuedKinds = queued.map(entry => entry.kind)
            report('core/drain-step-abandoned', {
                text: `核心卸载时仍有排空步骤未完成（运行中：${running ?? '无'}；排队：${queuedKinds.join('、') || '无'}）；调用按已卸载结算，底层操作未取消；排空存储中还有 ${heldCount()} 行投递，由重启 Host 恢复。`,
                data: { kinds: unfinished.map(entry => entry.kind), running, queued: queuedKinds, held: heldCount() },
            })
        }
    }

    function onBegin(fn) {
        beginListeners.add(fn)
        return () => {
            beginListeners.delete(fn)
        }
    }

    function onEnded(fn) {
        endListeners.add(fn)
        return () => {
            endListeners.delete(fn)
        }
    }

    function onStartupProgress(fn) {
        startupProgressListeners.add(fn)
        return () => startupProgressListeners.delete(fn)
    }

    return Object.freeze({
        get active() { return phase !== 'idle' || pendingBegins > 0 },
        status,
        unkeyedLeft: unkeyedLeftSnapshot,
        begin,
        hold,
        whenWritesSettled,
        registerStash,
        finishStash,
        recordUnkeyed,
        hasPendingHeld,
        blocks,
        end,
        start,
        ensureStartupReplay,
        replayHeld,
        dispose,
        onBegin,
        onEnded,
        onStartupProgress,
    })
}
