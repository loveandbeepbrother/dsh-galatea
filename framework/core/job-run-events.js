/**
 * 原生命令包装程序的结构化事件：持久化会话口令，从作业 stderr 和前台工具结果中同步取行，异步按命令报告。
 *
 * 作业输出事件监听只在同步阶段读取并拼行，避免前台作业被上游立即删除；解析好的事件再按作业串行处理。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/job-run-events
 */

import { describeError } from '../executor/errors.js'
import { createHash, randomBytes } from 'node:crypto'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const jobRunDomainSpec = defineDomain({
    name: 'mind_framework_job_run',
    version: 1,
    layout: 'per-record',
    tables: {
        tokens: {
            valueSchema: z.object({ sessionId: z.string(), token: z.string(), at: z.number() }).strict(),
        },
    },
})

const EVENT_KINDS = new Set(['limit-hit', 'guard-missing', 'spawn-failed', 'monitor-incomplete'])
const MAX_PARTIAL_BYTES = 64 * 1024
const PREFIX = '[galatea-job-run#'
const HOUR = 60 * 60 * 1000
const MAX_SEEN = 10_000
/**
 * 这次调用交出去的环境，按执行身份（上游每次执行独有的 symbol）记。核心重载时，旧实例里开始的调用会在新实例里收尾，
 * 所以记录放在进程级的表里，新实例接得上；键是执行身份，执行结束、没人再引用就跟着回收。
 */
const SHARED = Symbol.for('galatea.core.job-run-shared')
function processShared() {
    globalThis[SHARED] ??= { env: new WeakMap(), seen: new Map(), lossyJobs: new Set() }
    return globalThis[SHARED]
}
const tokenKey = sessionId => createHash('sha256').update(String(sessionId)).digest('hex')

/** 只把口令匹配的完整包装程序行交给字段校验。 */
export function parseJobRunLine(line, token) {
    if (typeof line !== 'string' || typeof token !== 'string') return null
    const prefix = `[galatea-job-run#${token}] `
    if (!line.startsWith(prefix)) return null
    let event
    try {
        event = JSON.parse(line.slice(prefix.length))
    } catch {
        return { ok: false, reason: 'JSON 无法解析' }
    }
    if (event === null || typeof event !== 'object' || Array.isArray(event)) return { ok: false, reason: '事件必须是 JSON 对象' }
    if (!EVENT_KINDS.has(event.kind)) return { ok: false, reason: 'kind 必须是四种包装程序事件之一' }
    if (typeof event.runId !== 'string' || event.runId.trim() === '') return { ok: false, reason: 'runId 必须是非空字符串' }
    if (typeof event.startedAt !== 'number' || !Number.isFinite(event.startedAt)) return { ok: false, reason: 'startedAt 必须是有限数字' }
    if (event.limitMB !== null && (!Number.isInteger(event.limitMB) || event.limitMB <= 0)) return { ok: false, reason: 'limitMB 必须是正整数或 null' }
    if ((event.kind === 'limit-hit' || event.kind === 'monitor-incomplete') && (!Number.isInteger(event.limitMB) || event.limitMB <= 0)) {
        return { ok: false, reason: `${event.kind} 的 limitMB 必须是正整数` }
    }
    if ((event.kind === 'guard-missing' || event.kind === 'spawn-failed') && event.limitMB !== null) {
        return { ok: false, reason: `${event.kind} 的 limitMB 必须是 null` }
    }
    if (!Number.isInteger(event.errorCode) && event.errorCode !== null) return { ok: false, reason: 'errorCode 必须是整数或 null' }
    if (!Number.isInteger(event.pid) && event.pid !== null) return { ok: false, reason: 'pid 必须是整数或 null' }
    if (event.kind === 'spawn-failed' && event.pid !== null) return { ok: false, reason: 'spawn-failed 的 pid 必须是 null' }
    if (event.kind === 'limit-hit') {
        if (!Object.hasOwn(event, 'terminated') || ![true, false, null].includes(event.terminated)) {
            return { ok: false, reason: 'limit-hit 的 terminated 必须是 true、false 或 null' }
        }
    } else if (Object.hasOwn(event, 'terminated')) {
        return { ok: false, reason: '只有 limit-hit 可以有 terminated' }
    }
    if (typeof event.command !== 'string') return { ok: false, reason: 'command 必须是字符串' }
    return { ok: true, event }
}

/**
 * @param deps.tokens - `() => domain.table('tokens')`。
 * @param deps.report - 核心的 `selfReport(kind, detail)`。
 * @param deps.isNativeSession - `(sessionId) => Promise<boolean>`。
 * @param deps.toolCallOfJob - `(sessionId, jobId) => Promise<string | null>`。
 * @param deps.jobRegisteredForCall - `(sessionId, toolCallId) => Promise<boolean>`。
 * @param deps.now - 当前毫秒时间，默认 `Date.now`。
 */
export function createJobRunEvents(deps) {
    const { tokens, report, isNativeSession, toolCallOfJob, jobRegisteredForCall, now = Date.now } = deps
    const shared = deps.shared ?? processShared()
    const self = { disposed: false }
    const tokenBySession = new Map()
    const tokenWrites = new Map()
    const cursors = new Map()
    const partials = new Map()
    const chains = new Map()
    const callByJob = new Map()
    // 两个入口的去重键跨实例保留。
    const seen = shared.seen
    const lossyJobs = shared.lossyJobs
    // 两个入口对同一次运行的去重，在中间没有超过 10000 次别的运行时成立；封顶只为内存有界。
    const missingNotices = new Map()
    const unmonitoredNotices = new Map()
    const settledJobs = new Set()

    function emit(kind, sessionId, text, data = {}, subject) {
        try {
            const detail = subject !== undefined ? { ...data, subject } : data
            report(kind, {
                sessionId,
                text,
                ...(Object.keys(detail).length > 0 ? { data: detail } : {}),
            })
        } catch {
            // 告警出口失败时不让订阅回调破坏作业服务的同步派发。
        }
    }

    function noteMissingToken(sessionId) {
        const previous = missingNotices.get(sessionId) ?? -Infinity
        if (now() - previous < HOUR) return
        missingNotices.set(sessionId, now())
        emit('core/native-job-run-no-token', sessionId, `会话 ${sessionId} 没有可供原生命令使用的事件口令`, { cause: 'missing-token' })
    }

    function noteUnmonitored(sessionId, text, data) {
        const cause = data?.cause ?? 'unknown'
        const key = `${sessionId}\\u0000${cause}`
        const previous = unmonitoredNotices.get(key) ?? -Infinity
        if (now() - previous < HOUR) return
        unmonitoredNotices.set(key, now())
        emit('core/native-job-run-unmonitored', sessionId, text, data)
    }

    async function ensureToken(sessionId) {
        const id = String(sessionId)
        if (tokenBySession.has(id)) return tokenBySession.get(id)
        if (tokenWrites.has(id)) return tokenWrites.get(id)
        const pending = (async () => {
            const token = randomBytes(18).toString('base64url')
            try {
                await tokens().put(tokenKey(id), { sessionId: id, token, at: now() })
            } catch (error) {
                emit('core/native-job-run-no-token', id, `会话 ${id} 的事件口令写盘失败（${describeError(error)}）`, { cause: 'write-failed' })
                return null
            }
            if (!self.disposed) tokenBySession.set(id, token)
            return token
        })()
        tokenWrites.set(id, pending)
        try {
            return await pending
        } finally {
            if (tokenWrites.get(id) === pending) tokenWrites.delete(id)
        }
    }

    function tokenOf(sessionId) {
        return tokenBySession.get(String(sessionId)) ?? null
    }

    function queue(key, task, { always = false } = {}) {
        const previous = chains.get(key) ?? Promise.resolve()
        // always 任务负责已认领报告的收尾或状态回收，卸载后仍执行。
        const next = previous.then(() => self.disposed && !always ? undefined : task()).catch(error => {
            if (self.disposed) return
            noteUnmonitored(key.split('\u0000')[0], `原生命令事件处理失败（${describeError(error)}）`, { cause: 'processing-failed' })
        })
        chains.set(key, next)
        void next.then(() => {
            if (chains.get(key) === next) chains.delete(key)
        })
        return next
    }

    /** 作业是哪次调用起的：只用来和前台结果去重、在报告里带上调用号。查不到（出错、5 秒没回）就当没有，不挡报告。 */
    function callOfJob(sessionId, jobId) {
        if (callByJob.has(jobId)) return callByJob.get(jobId)
        const lookup = (async () => {
            let timer
            try {
                return await Promise.race([
                    Promise.resolve(toolCallOfJob(sessionId, jobId)),
                    new Promise(resolve => {
                        timer = setTimeout(() => resolve(null), 5000)
                        timer.unref?.()
                    }),
                ]) ?? null
            } catch {
                return null
            } finally {
                clearTimeout(timer)
            }
        })()
        callByJob.set(jobId, lookup)
        return lookup
    }

    function markSeen(key) {
        if (seen.has(key)) return false
        seen.set(key, true)
        if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value)
        return true
    }

    async function reportBad(sessionId, parsed, context) {
        emit('core/native-job-run-bad-event', sessionId, `会话 ${sessionId} 的原生命令事件格式不合格：${parsed.reason}`, { ...context, reason: parsed.reason })
    }

    async function processParsed(sessionId, jobId, parsed, toolCallId) {
        if (self.disposed) return
        if (!(await isNativeSession(sessionId)) || self.disposed) return
        if (!parsed.ok) return reportBad(sessionId, parsed, { jobId, ...(toolCallId ? { toolCallId } : {}) })
        const event = parsed.event
        let call = toolCallId ?? null
        if (call === null && jobId !== null) call = await callOfJob(sessionId, jobId)
        if (self.disposed) return
        const key = `${sessionId}\u0000${event.runId}\u0000${event.kind}`
        if (!markSeen(key)) return
        const kinds = {
            'limit-hit': 'core/native-memory-limit-hit',
            'guard-missing': 'core/native-memory-guard-missing',
            'spawn-failed': 'core/native-job-run-failed',
            'monitor-incomplete': 'core/native-job-run-lossy',
        }
        const command = event.command.slice(0, 200)
        const data = {
            kind: event.kind,
            runId: event.runId,
            limitMB: event.limitMB,
            terminated: event.terminated ?? null,
            pid: event.pid,
            startedAt: event.startedAt,
            command,
            ...(jobId !== null ? { jobId } : {}),
            ...(call !== null ? { toolCallId: call } : {}),
        }
        emit(kinds[event.kind], sessionId,
            `会话 ${sessionId} 的命令「${command}」发生 ${event.kind}，实际内存上限：${event.limitMB === null ? '没取到' : `${event.limitMB} MB`}`,
            data, `${sessionId}/${event.runId}`)
    }

    function queueLine(sessionId, jobId, line, token, toolCallId = null) {
        const parsed = parseJobRunLine(line, token)
        if (parsed === null) return
        const key = jobId === null ? `${sessionId}\u0000call:${toolCallId}` : `${sessionId}\u0000job:${jobId}`
        void queue(key, () => processParsed(sessionId, jobId, parsed, toolCallId))
    }

    function loss(sessionId, jobId, reason, toolCallId = null) {
        const details = { ...(jobId !== null ? { jobId } : {}), reason, ...(toolCallId !== null ? { toolCallId } : {}) }
        const chainKey = jobId === null ? `${sessionId}\u0000call:${toolCallId}` : `${sessionId}\u0000job:${jobId}`
        const seenKey = `lossy:call:${sessionId}:${toolCallId}`
        void queue(chainKey, async () => {
            if (!(await isNativeSession(sessionId)) || self.disposed) return
            if (jobId !== null) {
                if (lossyJobs.has(jobId)) return
                lossyJobs.add(jobId)
                // 认领就表示一定会报，新实例看到标记可以跳过；关联查询最多等 5 秒，卸载后的报告出口仍可送达。
                // 作业和它的前台结果是同一次调用：两个入口共用这次调用的键，谁先报，另一个就不再报。
                const call = toolCallId ?? await callOfJob(sessionId, jobId)
                if (call !== null && !markSeen(`lossy:call:${sessionId}:${call}`)) return
            } else if (!markSeen(seenKey)) return
            emit('core/native-job-run-lossy', sessionId,
                `会话 ${sessionId} 的命令事件可能漏收（${reason}${jobId !== null ? `，作业 ${jobId}` : ''}）`, details,
                toolCallId !== null ? `${sessionId}/${toolCallId}` : undefined)
        })
    }

    function takeOutput(sessionId, jobId, readAt, from) {
        const read = readAt(jobId, from, sessionId)
        cursors.set(jobId, read.next)
        let buffer = partials.get(jobId) ?? ''
        if (read.lossy) {
            buffer = ''
            partials.set(jobId, '')
            loss(sessionId, jobId, '作业输出被裁掉')
        }
        const chunks = read.chunks ?? []
        for (const chunk of chunks) {
            if (chunk.gapBefore) {
                buffer = ''
                partials.set(jobId, '')
                loss(sessionId, jobId, '输出有断口')
            }
            if (chunk.channel !== 'stderr') continue
            buffer += chunk.text
            const lines = buffer.split('\n')
            buffer = lines.pop()
            for (const line of lines) queueLine(sessionId, jobId, line.endsWith('\r') ? line.slice(0, -1) : line, tokenOf(sessionId))
            if (Buffer.byteLength(buffer, 'utf8') > MAX_PARTIAL_BYTES) {
                buffer = ''
                loss(sessionId, jobId, '无换行的 stderr 超过 64 KiB')
            }
        }
        partials.set(jobId, buffer)
    }

    function onJobEvent(event, readAt) {
        if (self.disposed || event === null || typeof event !== 'object') return
        if (event.type === 'settled') {
            settledJobs.add(event.job.id)
            return
        }
        if (event.type === 'output') {
            const id = String(event.id)
            const from = cursors.get(id) ?? 0
            try {
                takeOutput(String(event.owner ?? ''), id, readAt, from)
            } catch (error) {
                const message = String(error?.message ?? error)
                if (/unknown job/i.test(message)) {
                    onJobEvent({ type: 'removed', job: { id, owner: event.owner } }, readAt)
                    return
                }
                noteUnmonitored(String(event.owner ?? ''), `作业 ${id} 的事件输出读不出（${describeError(error)}）`, { jobId: id, cause: 'read-failed' })
            }
            return
        }
        if (event.type === 'removed') {
            const id = String(event.job.id)
            const owner = String(event.job.owner ?? '')
            const buffer = partials.get(id) ?? ''
            const token = tokenOf(owner)
            if (token !== null && buffer.startsWith(`${PREFIX}${token}]`)) loss(owner, id, '作业移除时包装程序事件行未完成')
            cursors.delete(id)
            partials.delete(id)
            void queue(`${owner}\u0000job:${id}`, async () => {
                lossyJobs.delete(id)
                callByJob.delete(id)
                settledJobs.delete(id)
            }, { always: true })
            return
        }
        if (event.type === 'registered') {
            const id = String(event.job.id)
            cursors.set(id, 0)
            partials.set(id, '')
        }
    }

    function noteEnv(executionToken, { token, limitMB }) {
        if (typeof executionToken !== 'symbol') return
        shared.env.set(executionToken, { token, limitMB })
    }

    function onPostExecute(exec, result) {
        if (exec?.name !== 'pwsh') return
        const sessionId = String(exec.agent?.id ?? exec.sessionId ?? '')
        if (sessionId === '') return
        const callId = String(exec.callId ?? '')
        const executionToken = exec.token
        const env = typeof executionToken === 'symbol' ? shared.env.get(executionToken) : undefined
        if (typeof executionToken === 'symbol') shared.env.delete(executionToken)
        const token = tokenOf(sessionId)
        if (!self.disposed && result?.value?.stderr && typeof result.value.stderr.text === 'string') {
            const stderr = result.value.stderr
            for (const line of stderr.text.split('\n')) {
                if (line === '' && stderr.text.endsWith('\n')) continue
                queueLine(sessionId, null, line.endsWith('\r') ? line.slice(0, -1) : line, token, callId)
            }
            if (stderr.truncated) loss(sessionId, null, '前台 stderr 被截断', callId)
            return
        }
        // 只有这次调用交过口令和上限，被取消时才可能漏收。
        if (!self.disposed && result?.error?.info?.code === 'ABORTED' && callId !== '' && env?.token && env.limitMB !== null && env.limitMB !== undefined) {
            void queue(`${sessionId}\u0000call:${callId}`, async () => {
                if (!(await isNativeSession(sessionId)) || self.disposed) return
                if (await jobRegisteredForCall(sessionId, callId) || self.disposed) return
                if (!markSeen(`lossy:call:${sessionId}:${callId}`)) return
                emit('core/native-job-run-lossy', sessionId,
                    `会话 ${sessionId} 的前台 pwsh 调用 ${callId} 被取消且未登记作业，包装程序事件可能漏收`,
                    { toolCallId: callId, reason: 'cancelled-without-job' }, `${sessionId}/${callId}`)
            })
        }
    }

    async function scan(jobs, owners) {
        for (const ownerValue of owners) {
            const owner = String(ownerValue)
            for (const job of jobs.list(owner)) {
                const id = String(job.id)
                if (!cursors.has(id)) {
                    cursors.set(id, 0)
                    partials.set(id, '')
                }
                try {
                    takeOutput(owner, id, jobs.readAt.bind(jobs), cursors.get(id))
                } catch (error) {
                    const message = String(error?.message ?? error)
                    if (!/unknown job/i.test(message)) noteUnmonitored(owner, `作业 ${id} 的事件输出读不出（${describeError(error)}）`, { jobId: id, cause: 'read-failed' })
                }
            }
        }
        for (const job of jobs.list()) {
            const id = String(job.id)
            if (!cursors.has(id)) {
                cursors.set(id, 0)
                partials.set(id, '')
            }
            try {
                takeOutput(String(job.owner ?? ''), id, jobs.readAt.bind(jobs), cursors.get(id))
            } catch (error) {
                const message = String(error?.message ?? error)
                if (!/unknown job/i.test(message)) noteUnmonitored(String(job.owner ?? ''), `作业 ${id} 的事件输出读不出（${describeError(error)}）`, { jobId: id, cause: 'read-failed' })
            }
        }
    }

    async function load() {
        tokenBySession.clear()
        for (const [key, value] of tokens().entries()) {
            if (value && typeof value.sessionId === 'string' && typeof value.token === 'string') tokenBySession.set(value.sessionId, value.token)
            else if (typeof key === 'string' && value && typeof value.token === 'string') tokenBySession.set(key, value.token)
        }
    }

    function dispose() {
        self.disposed = true
        tokenBySession.clear()
        tokenWrites.clear()
        cursors.clear()
        partials.clear()
        chains.clear()
        callByJob.clear()
        missingNotices.clear()
        unmonitoredNotices.clear()
        settledJobs.clear()
    }

    return Object.freeze({ load, ensureToken, tokenOf, noteMissingToken, noteEnv, onJobEvent, onPostExecute, scan, dispose })
}
