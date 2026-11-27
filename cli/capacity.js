/**
 * CLI 执行方起进程前的两道闸：同时跑的进程个数、内存余量。
 *
 * 内存余量由调用方给（`freeMB`）。插件给的是 Windows 的提交量余量（提交上限减已提交）：这台机器卡人的是提交量，满了子进程
 * 起不来、半路崩；可用物理内存剩几百 MB 很常见，系统会换页，进程照样起得来。不是 Windows 时退回可用物理内存。
 *
 * - 管什么：每轮起 agy 进程前先 `acquire`，进程位和足够的内存都到手了再起；这一轮跑完调交回的 `release`。
 *   进程位最多 `maxProcesses()` 个（各驱动合计），多的按先来后到排队，有人 `release` 时叫醒队头。
 * - 为什么等内存时把进程位让出来：拿到位、一看内存不够，先把位还回去再睡。这台机器内存紧，
 *   占着位等内存会把别的会话一起挡住；让出来，别人这一轮跑完腾出内存，我们再排队拿位。
 * - 报告的节奏：从第一次发现内存不够算起，等满 `firstReportMs`（默认 10 分钟）报一次
 *   `cli/waiting-memory`，之后每满 `repeatReportMs`（默认 1 小时）再报一次，让人知道会话卡在这里。
 *   排队等位不报：位一空就轮到了，卡住的只有内存。
 * - 配置每次现取：`maxProcesses()`、`minFreeMB()` 可能热改；已经占着的位不收回，下一次 `acquire` 按新值算。
 * - 余量查不出来（`freeMB` 抛错）时当作够：查询坏了不该把所有会话挡住。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/capacity
 */

import { freemem } from 'node:os'

/** 内存不够时多久再看一次（毫秒）。 */
const DEFAULT_POLL_MS = 15_000

/** 等内存等满多久报第一次（毫秒）。 */
const DEFAULT_FIRST_REPORT_MS = 10 * 60_000

/** 之后每隔多久再报一次（毫秒）。 */
const DEFAULT_REPEAT_REPORT_MS = 60 * 60_000

/** 中止信号交回的原因；信号没给原因时补一个。 */
function abortReason(signal) {
    return signal?.reason ?? new Error('aborted')
}

/** 报告里的分钟数：不足一分钟的零头舍去。 */
function minutes(ms) {
    return Math.floor(ms / 60_000)
}

/**
 * 等一会儿；`signal` 中止时提前结束，以 `signal.reason` 拒绝。
 * @param ms - 等多少毫秒。
 * @param signal - 中止信号；不给就等满。
 */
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

/**
 * 起进程前的容量闸。
 *
 * @param deps.maxProcesses - 交回当前配置值：同时跑的进程最多几个（可能热改，每次现取）。
 * @param deps.minFreeMB - 交回当前配置值：内存余量不到这么多（MB）就等（可能热改，每次现取）。
 * @param deps.freeMB - 现在的内存余量（MB），可以是异步的；默认取 `os.freemem()`（可用物理内存）。
 * @param deps.report - 报一条异常（框架核心的 `core.report`）。
 * @param deps.pollMs - 内存不够时多久再看一次，默认 15000。
 * @param deps.firstReportMs - 等内存等满多久报第一次，默认 10 分钟。
 * @param deps.repeatReportMs - 之后每隔多久再报一次，默认 1 小时。
 * @param deps.now - 取当前时间，默认 `Date.now`。
 * @param deps.sleep - 等一会儿，`signal` 中止时提前结束并拒绝；默认用 `setTimeout` 实现。
 */
export function createCapacity(deps = {}) {
    const {
        maxProcesses,
        minFreeMB,
        freeMB = () => Math.floor(freemem() / 1048576),
        report = () => {},
        pollMs = DEFAULT_POLL_MS,
        firstReportMs = DEFAULT_FIRST_REPORT_MS,
        repeatReportMs = DEFAULT_REPEAT_REPORT_MS,
        now = Date.now,
        sleep = wait,
    } = deps

    /** 现在占着进程位的个数。 */
    let occupied = 0
    /** 排队等进程位的会话，按先来后到。 */
    const queue = []

    /** 从排队里去掉一个；不在排队里时什么也不做。 */
    function unqueue(entry) {
        const at = queue.indexOf(entry)
        if (at < 0) return false
        queue.splice(at, 1)
        return true
    }

    /** 这次等待已经结束，不再听中止信号。 */
    function stopListening(entry) {
        if (entry.listening === null) return
        entry.signal?.removeEventListener?.('abort', entry.listening)
        entry.listening = null
    }

    /** 排到了：结束等待，占着一个进程位。 */
    function grant(entry) {
        stopListening(entry)
        entry.resolve()
    }

    /** 交一个进程位出来，能叫醒几个叫醒几个（`maxProcesses()` 可能刚改大）。 */
    function releaseSlot() {
        occupied -= 1
        while (occupied < maxProcesses() && queue.length > 0) {
            const entry = queue.shift()
            occupied += 1
            grant(entry)
        }
    }

    /**
     * 排队等一个进程位：有位就马上拿到，没有就按先来后到排着，有人 `release` 时叫醒队头。
     * 排队中被中止就从队列里去掉、以中止原因拒绝，不占进程位。
     */
    function waitForSlot(signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(abortReason(signal))
                return
            }
            const entry = { signal, resolve, reject, listening: null }
            if (occupied < maxProcesses()) {
                occupied += 1
                resolve()
                return
            }
            queue.push(entry)
            if (typeof signal?.addEventListener === 'function') {
                entry.listening = () => {
                    if (!unqueue(entry)) return
                    stopListening(entry)
                    reject(abortReason(signal))
                }
                signal.addEventListener('abort', entry.listening, { once: true })
            }
        })
    }

    /**
     * 拿一个进程位和足够的内存，拿去起这一轮的 CLI 进程。
     *
     * @param sessionId - DSH 会话编号（报告里用）。
     * @param options.signal - 中止信号：排队中、等内存中都能中止，以 `signal.reason` 拒绝。
     * @returns Promise，兑现一个 `release()`：这一轮跑完调它；调多次只算一次。
     */
    async function acquire(sessionId, { signal } = {}) {
        const id = String(sessionId)
        if (signal?.aborted) throw abortReason(signal)
        /** 第一次发现内存不够的时间；没等过是 null。 */
        let waitingSince = null
        /** 上一次报的时间；没报过是 null。 */
        let reportedAt = null
        for (;;) {
            await waitForSlot(signal)
            if (signal?.aborted) {
                // 刚拿到位就中止了：位还回去，别占着。
                releaseSlot()
                throw abortReason(signal)
            }
            let free
            try {
                free = await freeMB()
            } catch {
                free = Infinity
            }
            const needed = minFreeMB()
            if (free >= needed) {
                let released = false
                return () => {
                    if (released) return
                    released = true
                    releaseSlot()
                }
            }
            const at = now()
            if (waitingSince === null) waitingSince = at
            // 等内存时不占着位：让别人先跑，跑完腾出内存，我们再排队。
            releaseSlot()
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

    return Object.freeze({
        acquire,
        /** 现在占着进程位的个数。 */
        running: () => occupied,
        /** 排队等进程位的个数（不含在 `sleep` 里等内存的）。 */
        waiting: () => queue.length,
    })
}
