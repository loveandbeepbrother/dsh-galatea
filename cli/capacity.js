/**
 * CLI 共享进程位由运行者、叫醒预约和已领位的轮次共同占用。
 * 内存余量由调用方提供，查不到时放行。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/capacity
 */

import { randomUUID } from 'node:crypto'
import { freemem } from 'node:os'

const DEFAULT_POLL_MS = 15_000
const DEFAULT_FIRST_REPORT_MS = 10 * 60_000
const DEFAULT_REPEAT_REPORT_MS = 60 * 60_000
const DEFAULT_WAKE_TTL_MS = 30_000

function abortReason(signal) {
    return signal?.reason ?? new Error('aborted')
}

function minutes(ms) {
    return Math.floor(ms / 60_000)
}

function wait(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortReason(signal))
            return
        }
        const timer = setTimeout(() => {
            stopListening()
            resolve()
        }, ms)
        function stopListening() {
            clearTimeout(timer)
            signal?.removeEventListener?.('abort', onAbort)
        }
        function onAbort() {
            stopListening()
            reject(abortReason(signal))
        }
        signal?.addEventListener?.('abort', onAbort, { once: true })
    })
}

export function createCapacity(deps = {}) {
    const {
        maxProcesses,
        minFreeMB,
        freeMB = () => Math.floor(freemem() / 1048576),
        report = () => {},
        pollMs = DEFAULT_POLL_MS,
        firstReportMs = DEFAULT_FIRST_REPORT_MS,
        repeatReportMs = DEFAULT_REPEAT_REPORT_MS,
        wakeTtlMs = DEFAULT_WAKE_TTL_MS,
        slotAlertMinutes = () => 30,
        now = Date.now,
        sleep = wait,
        store,
        onWake,
        pendingInput,
        titleOf,
        bypassSlotsOf = () => false,
    } = deps

    const holders = new Map()
    const wakeReservations = new Map()
    const turnSlots = new Map()
    const turnChecks = new Set()
    const waiters = new Map()
    const legacyQueue = new Set()
    const writes = new Map()
    const closing = new AbortController()
    let pumping = false
    let reschedule = false
    let memoryTimer
    let recovery
    let changedDuringRecovery

    const closed = () => closing.signal.aborted
    const turnKey = (id, turn) => JSON.stringify([id, turn])
    const usedSlots = () => holders.size
        + [...wakeReservations.values()].filter(entry => !entry.bypassSlots).length
        + [...turnSlots.values()].filter(entry => !entry.bypassSlots).length
    const orderedWaiters = () => [...waiters.values()].sort((left, right) => left.since - right.since)

    async function readMemory() {
        let free
        try {
            free = await freeMB()
        } catch {
            free = Infinity
        }
        return { free, needed: minFreeMB() }
    }

    function hold(id) {
        const key = Symbol(id)
        holders.set(key, { sessionId: id, since: now() })
        return () => {
            if (holders.delete(key)) scheduleNext()
        }
    }

    function queueError(sessionId, step, error) {
        report('cli/capacity-queue', {
            sessionId,
            text: `会话 ${sessionId} 的 CLI 排队处理失败（${step}）：${String(error)}`,
            data: { subject: sessionId, step },
        })
    }

    // 同一会话的入队、领位与恢复可以交错，磁盘写入按内存状态的变更顺序完成。
    function writeWaiter(id, write) {
        changedDuringRecovery?.add(id)
        const saved = (writes.get(id) ?? Promise.resolve()).catch(() => {}).then(write)
        writes.set(id, saved)
        const clear = () => { if (writes.get(id) === saved) writes.delete(id) }
        saved.then(clear, clear)
        return saved
    }

    function clearWake(id, expected = wakeReservations.get(id)) {
        if (!expected || wakeReservations.get(id) !== expected) return false
        wakeReservations.delete(id)
        clearTimeout(expected.timer)
        return true
    }

    async function deleteWaiter(id, expected) {
        if (waiters.get(id) !== expected) return
        waiters.delete(id)
        clearWake(id)
        const saved = writeWaiter(id, () => store?.deleteWaiter(id))
        report('cli/waiting-slot', { sessionId: id, data: { subject: id, resolved: true } })
        scheduleNext()
        try {
            await saved
        } catch (error) {
            queueError(id, 'deleteWaiter', error)
        }
    }

    async function enqueueWaiter(sessionId, { reason, agent }) {
        if (closed()) throw abortReason(closing.signal)
        const id = String(sessionId)
        const previous = waiters.get(id)
        const record = { sessionId: id, since: previous?.since ?? now(), reason }
        const entry = { ...record, agent, ready: false, alert: previous?.alert }
        waiters.set(id, entry)
        try {
            await writeWaiter(id, () => store?.putWaiter(id, record))
        } catch (error) {
            if (waiters.get(id) === entry) {
                if (previous) waiters.set(id, previous)
                else waiters.delete(id)
                scheduleNext()
            }
            throw error
        }
        entry.ready = true
        scheduleNext()
    }

    async function tryReserveForTurn(sessionId, { turn, bypassSlots = false, signal } = {}) {
        const id = String(sessionId)
        const key = turnKey(id, turn)
        if (signal?.aborted) throw abortReason(signal)
        if (closed()) throw abortReason(closing.signal)
        if (turnSlots.has(key)) return { ok: true }
        const check = { id, turn }
        turnChecks.add(check)
        let memory
        try {
            memory = await readMemory()
        } finally {
            if (!turnChecks.delete(check)) throw abortReason(signal)
        }
        if (signal?.aborted) throw abortReason(signal)
        if (closed()) throw abortReason(closing.signal)
        if (turnSlots.has(key)) return { ok: true }
        const wake = wakeReservations.get(id)
        if (memory.free < memory.needed) {
            const queued = waiters.get(id)
            if (queued) queued.deferred = true
            if (clearWake(id)) scheduleNext()
            return { ok: false, reason: 'memory' }
        }
        if (!bypassSlots && (!wake || wake.bypassSlots) && usedSlots() >= maxProcesses()) {
            return { ok: false, reason: 'slot' }
        }
        clearWake(id)
        turnSlots.set(key, { sessionId: id, bypassSlots })
        const queued = waiters.get(id)
        if (queued) await deleteWaiter(id, queued)
        return { ok: true }
    }

    function claimTurn(sessionId, turn) {
        const id = String(sessionId)
        const key = turnKey(id, turn)
        const reservation = turnSlots.get(key)
        if (!reservation) return null
        turnSlots.delete(key)
        return reservation.bypassSlots ? () => {} : hold(id)
    }

    function releaseTurn(sessionId, turn) {
        const id = String(sessionId)
        for (const check of turnChecks) {
            if (check.id === id && check.turn === turn) turnChecks.delete(check)
        }
        if (turnSlots.delete(turnKey(id, turn))) scheduleNext()
    }

    function disposeSession(sessionId) {
        const id = String(sessionId)
        const queued = waiters.get(id)
        if (queued) queued.agent = undefined
        clearWake(id)
        for (const check of turnChecks) {
            if (check.id === id) turnChecks.delete(check)
        }
        for (const [key, entry] of turnSlots) {
            if (entry.sessionId === id) turnSlots.delete(key)
        }
        scheduleNext()
    }

    function deferReservation(entry, reservation) {
        if (!clearWake(entry.sessionId, reservation)) return
        if (waiters.get(entry.sessionId) === entry) entry.deferred = true
        scheduleNext()
    }

    async function wakeWaiter(entry, reservation) {
        const id = entry.sessionId
        try {
            await entry.agent?.whenIdle?.()
            if (wakeReservations.get(id) !== reservation) return
            // 预约时限覆盖叫醒投递到 pre-step 领位之间的窗口。
            reservation.expiresAt = now() + wakeTtlMs
            reservation.timer = setTimeout(() => deferReservation(entry, reservation), wakeTtlMs)
            reservation.timer.unref?.()
            const result = await onWake(id, { key: `cli-slot-wake:${id}:${reservation.reservationId}` })
            if (wakeReservations.get(id) !== reservation) return
            const status = result?.status ?? result
            if (status === 'unavailable' || status === 'nothing') {
                deferReservation(entry, reservation)
                const input = await pendingInput?.(id)
                if (input && !input.inbox && !input.held) {
                    await deleteWaiter(id, entry)
                }
            } else if (['held', 'draining', 'disposed', 'unknown'].includes(status)) {
                deferReservation(entry, reservation)
            }
        } catch (error) {
            deferReservation(entry, reservation)
            if (!closed() && waiters.get(id) === entry) queueError(id, 'wake', error)
        }
    }

    function memoryPoll() {
        if (memoryTimer) return
        memoryTimer = setTimeout(() => {
            memoryTimer = undefined
            scheduleNext()
        }, pollMs)
        memoryTimer.unref?.()
    }

    function nextWaiter() {
        if (!onWake) return undefined
        return orderedWaiters().find(entry => entry.ready && !entry.deferred
            && !wakeReservations.has(entry.sessionId)
            && (bypassSlotsOf(entry.sessionId) || usedSlots() < maxProcesses()))
    }

    async function pump() {
        while (!closed()) {
            const entry = nextWaiter()
            if (entry) {
                if (entry.reason === 'memory') {
                    const { free, needed } = await readMemory()
                    if (closed()) return
                    if (nextWaiter() !== entry) continue
                    if (free < needed) {
                        memoryPoll()
                        break
                    }
                }
                const reservation = { sessionId: entry.sessionId, reservationId: randomUUID(), bypassSlots: bypassSlotsOf(entry.sessionId) }
                wakeReservations.set(entry.sessionId, reservation)
                void wakeWaiter(entry, reservation)
                continue
            }
            const legacy = legacyQueue.values().next().value
            if (!legacy || usedSlots() >= maxProcesses()) return
            const memory = await readMemory()
            if (closed()) return
            if (!legacyQueue.has(legacy) || usedSlots() >= maxProcesses() || nextWaiter()) continue
            legacy.complete({ ...memory, release: memory.free >= memory.needed ? hold(legacy.id) : null })
        }
    }

    function scheduleNext() {
        if (closed()) return
        if (pumping) {
            reschedule = true
            return
        }
        pumping = true
        void pump().finally(() => {
            pumping = false
            if (reschedule) {
                reschedule = false
                scheduleNext()
            }
        })
    }

    async function restoreWaiters() {
        if (!store || !pendingInput || closed()) return
        if (recovery) return recovery
        changedDuringRecovery = new Set()
        recovery = (async () => {
            const records = [...await store.waiters()].sort((left, right) => left.since - right.since)
            // 先对账，再按持久化顺序恢复。旧等待项可能正在由新一轮处理，等空闲后核对。
            const results = await Promise.all(records.map(async record => {
                try {
                    await waiters.get(record.sessionId)?.agent?.whenIdle?.()
                    return await pendingInput(record.sessionId)
                } catch (error) {
                    if (!closed()) queueError(record.sessionId, 'pendingInput', error)
                    return null
                }
            }))
            for (const [index, record] of records.entries()) {
                const id = record.sessionId
                if (closed()) return
                if (changedDuringRecovery.has(id)) continue
                const entry = waiters.get(id)
                const input = results[index]
                if (!input) continue
                if (input.inbox || input.held) {
                    if (entry) entry.deferred = false
                    else waiters.set(id, { ...record, ready: true })
                } else {
                    await deleteWaiter(id, entry)
                }
            }
            scheduleNext()
        })()
        try {
            await recovery
        } finally {
            recovery = undefined
            changedDuringRecovery = undefined
        }
    }

    function awaitLegacySlot(id, signal) {
        return new Promise((resolve, reject) => {
            const entry = { id, complete }
            function complete(value) {
                legacyQueue.delete(entry)
                signal.removeEventListener('abort', abort)
                resolve(value)
            }
            function abort() {
                legacyQueue.delete(entry)
                reject(abortReason(signal))
                scheduleNext()
            }
            legacyQueue.add(entry)
            signal.addEventListener('abort', abort, { once: true })
            scheduleNext()
        })
    }

    // helper 和未走轮前闸的调用仍可在这里等待容量。
    async function acquire(sessionId, { signal: externalSignal, bypassSlots = false } = {}) {
        if (externalSignal?.aborted) throw abortReason(externalSignal)
        const signal = externalSignal ? AbortSignal.any([closing.signal, externalSignal]) : closing.signal
        const id = String(sessionId)
        let waitingSince = null
        let reportedAt = null
        for (;;) {
            if (signal.aborted) throw abortReason(signal)
            let memory
            if (bypassSlots || usedSlots() < maxProcesses()) {
                memory = await readMemory()
                if (signal.aborted) throw abortReason(signal)
                if (memory.free >= memory.needed) {
                    if (bypassSlots) return () => {}
                    if (usedSlots() < maxProcesses() && !nextWaiter()) return hold(id)
                    memory = await awaitLegacySlot(id, signal)
                }
            } else {
                memory = await awaitLegacySlot(id, signal)
            }
            if (signal.aborted) {
                memory.release?.()
                throw abortReason(signal)
            }
            if (memory.release) return memory.release
            const { free, needed } = memory
            const at = now()
            if (waitingSince === null) waitingSince = at
            const waitedMs = at - waitingSince
            if (reportedAt === null ? waitedMs >= firstReportMs : at - reportedAt >= repeatReportMs) {
                report('cli/waiting-memory', {
                    sessionId: id,
                    text: `会话 ${id} 等内存起 CLI 进程，已经等了 ${minutes(waitedMs)} 分钟，现在余 ${free} MB，要 ${needed} MB`,
                    data: { subject: id, waitedMs, freeMB: free, minFreeMB: needed },
                })
                reportedAt = at
            }
            await sleep(pollMs, signal)
        }
    }

    function snapshot() {
        const title = id => titleOf?.(id) || id
        return {
            maxProcesses: maxProcesses(),
            occupied: usedSlots(),
            holders: [...holders.values()].map(entry => ({ ...entry, title: title(entry.sessionId) })),
            waiters: orderedWaiters().map(({ sessionId, since, reason }, index) => ({
                sessionId, title: title(sessionId), since, reason, position: index + 1,
            })),
        }
    }

    function queueOf(sessionId) {
        const entry = waiters.get(String(sessionId))
        if (!entry) return null
        const { waiters: current, ...capacity } = snapshot()
        const { reason, since, position } = current.find(waiter => waiter.sessionId === entry.sessionId)
        return { queued: true, reason, since, position, waitingCount: current.length, ...capacity }
    }

    function scanAlerts() {
        const threshold = slotAlertMinutes() * 60_000
        if (!(threshold > 0)) return
        const { maxProcesses, holders, waiters: waiting } = snapshot()
        const at = now()
        const signature = JSON.stringify([maxProcesses, holders, waiting])
        const label = ({ sessionId, title, since }) => {
            const name = title === sessionId ? title : `${title}（${sessionId}）`
            return `${name} ${minutes(at - since)} 分钟`
        }
        for (const { sessionId, reason, since, position } of waiting) {
            const entry = waiters.get(sessionId)
            const waitedMs = at - since
            if (!entry?.ready || reason !== 'slot' || waitedMs < threshold) continue
            if (entry.alert?.signature === signature && at - entry.alert.at < DEFAULT_REPEAT_REPORT_MS) continue
            entry.alert = { at, signature }
            report('cli/waiting-slot', {
                sessionId,
                text: `等待 CLI 进程位已 ${minutes(waitedMs)} 分钟，排第 ${position} 位。占位：${holders.map(label).join('、') || '无'}。排队：${waiting.map(label).join('、')}。`,
                data: { subject: sessionId, persistent: true, waitedMs, position, maxProcesses, holders, waiters: waiting },
            })
        }
    }

    const alerts = setInterval(scanAlerts, 60_000)
    alerts.unref?.()

    function close() {
        closing.abort(new Error('CLI 容量闸已关闭'))
        clearInterval(alerts)
        clearTimeout(memoryTimer)
        for (const id of wakeReservations.keys()) clearWake(id)
        holders.clear()
        turnSlots.clear()
        waiters.clear()
    }

    return Object.freeze({
        acquire, tryReserveForTurn, claimTurn, releaseTurn, disposeSession,
        enqueueWaiter, restoreWaiters, scheduleNext, snapshot, queueOf, close,
        running: usedSlots,
        waiting: () => waiters.size + legacyQueue.size,
    })
}
