/**
 * 核心轮次闸门：登记准入方、串行判定开轮、记录被拦轮与等待角色。
 *
 * - `judge` 将同角色判定、active 登记、下游 pre-step 和同步 admitted 调用保持在同一队列中。
 * - blocked/waiting 持久化；active 与查询缓存只保留在当前进程。
 * - 负责收件箱判定、叫醒及等待表生命周期对账。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/turn-gate
 */

import { describeError } from '../executor/errors.js'
import { createHash } from 'node:crypto'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { opensTurn } from './deliver.js'

export const turnGateDomainSpec = defineDomain({
    name: 'mind_framework_core_turn_gate',
    version: 1,
    layout: 'per-record',
    tables: {
        blocked: {
            valueSchema: z.object({
                sessionId: z.string(),
                turn: z.number(),
                by: z.string().nullable(),
                cause: z.enum(['wait', 'missing', 'error', 'timeout', 'bad-shape', 'nothing']),
                reason: z.string(),
                at: z.number(),
            }).strict(),
        },
        waiting: {
            valueSchema: z.object({
                sessionId: z.string(),
                role: z.string(),
                cause: z.enum(['wait', 'missing', 'error', 'timeout', 'bad-shape']),
                reason: z.string(),
                firstAt: z.number(),
                lastAt: z.number(),
                blockedTurn: z.number(),
            }).strict(),
        },
    },
})

const recordId = (...parts) => createHash('sha256').update(parts.map(String).join('\u0000')).digest('hex')
const blockedId = (sessionId, turn) => recordId('blocked', sessionId, turn)
const waitingId = sessionId => recordId('waiting', sessionId)
const clone = value => ({ ...value })

/**
 * @param deps.domain - 已打开的 turnGateDomainSpec 存储域。
 * @param deps.report - 异常报告 `(kind, detail)`。
 * @param deps.now - 当前时间函数。
 * @param deps.timers - `{ set, clear }` 定时器依赖。
 * @param deps.requiresAdmission - 核心会话角色策略。
 * @param deps.roleOf - 按会话编号同步返回角色。
 * @param deps.admitTimeoutMs - 准入方最长判定时间，默认 10 秒。
 * @param deps.missingGraceMs - 创建后缺少准入方的报告宽限，默认 2 分钟；宽限内仍拒绝。
 * @param deps.drain - 排空模块 `{ active, hasPendingHeld(sessionId) }`。
 * @param deps.resolveAgent - 返回 `{ agent }` 或 `{ error }` 的现有会话恢复函数。
 * @param deps.wakeCore - 核心叫醒 `(sessionId, { key, by }, { expectedAgent }?)`。
 * @param deps.declarationOf - 分类器的来源声明查询 `(kind, form)`。
 * @param deps.sessionExists - 异步检查会话是否存在。
 */
export function createTurnGate({ domain, report, now = Date.now, timers = { set: setTimeout, clear: clearTimeout }, requiresAdmission, roleOf, admitTimeoutMs = 10_000, missingGraceMs = 120_000, drain, resolveAgent, wakeCore, declarationOf = () => undefined, sessionExists }) {
    if (!domain || typeof domain.table !== 'function') throw new TypeError('domain 必须提供 table(name)')
    if (typeof report !== 'function') throw new TypeError('report 必须是函数')
    if (typeof requiresAdmission !== 'function') throw new TypeError('requiresAdmission 必须是函数')
    if (typeof roleOf !== 'function') throw new TypeError('roleOf 必须是函数')
    if (typeof now !== 'function' || !timers || typeof timers.set !== 'function' || typeof timers.clear !== 'function') throw new TypeError('now/timers 参数不合法')
    if (!Number.isFinite(admitTimeoutMs) || admitTimeoutMs < 0) throw new TypeError('admitTimeoutMs 必须是非负有限数')
    if (!Number.isFinite(missingGraceMs) || missingGraceMs < 0) throw new TypeError('missingGraceMs 必须是非负有限数')
    if (!drain || typeof drain.active !== 'boolean' || typeof drain.hasPendingHeld !== 'function') throw new TypeError('drain 必须提供 active 和 hasPendingHeld(sessionId)')
    if (typeof resolveAgent !== 'function') throw new TypeError('resolveAgent 必须是函数')
    if (typeof wakeCore !== 'function') throw new TypeError('wakeCore 必须是函数')
    if (typeof sessionExists !== 'function') throw new TypeError('sessionExists 必须是函数')

    const blockedTable = () => domain.table('blocked')
    const waitingTable = () => domain.table('waiting')
    const registrations = new Map()
    const activeByRole = new Map()
    const blockedMemory = new Map()
    const waitingMemory = new Map()
    // 补叫属于当前运行实例；排空中暂记，不落盘，也不恢复或转投到别的实例。
    const contextWakes = new Map()
    const roleTails = new Map()
    const admissionTimers = new Set()
    const createdAt = now()
    // 同角色同原因共用限频，不按会话计数；启动宽限内不占用报告额度。
    const unavailableReportedAt = new Map()
    const unjudgedReportedAt = new Map()

    function reportUnavailable(role, cause, sessionId, reason) {
        if (!['missing', 'error', 'timeout', 'bad-shape'].includes(cause)) return
        const at = now()
        if (cause === 'missing' && at - createdAt < missingGraceMs) return
        const key = JSON.stringify([role, cause])
        const last = unavailableReportedAt.get(key)
        if (last !== undefined && at - last < 3_600_000) return
        unavailableReportedAt.set(key, at)
        report('core/admission-unavailable', {
            text: `会话 ${sessionId} 的角色 ${role} 准入不可用（${cause}）：${reason}；请起好 team，或者把会话从 team 释放。`,
            data: { role, cause, sessionId, reason },
        })
    }
    let markDisposed
    const disposedPromise = new Promise(resolve => { markDisposed = resolve })
    let disposed = false

    function reportFailure(table, error, sessionId) {
        report('core/turn-gate-record-failed', {
            text: `会话 ${sessionId} 的 ${table} 表写入步骤失败（${describeError(error)}）；内存事实仍保留，重启后可能按普通 blocked 处理，最多多算一次出错。`,
            data: { table, sessionId, step: `write:${table}`, error: describeError(error) },
        })
    }

    function register(role, handlers) {
        if (typeof role !== 'string' || !role || typeof requiresAdmission(role) !== 'boolean' || !requiresAdmission(role)) throw new TypeError('只能为需要准入的角色登记')
        if (!handlers || typeof handlers !== 'object' || typeof handlers.admit !== 'function' || (handlers.admitted !== undefined && typeof handlers.admitted !== 'function')) throw new TypeError('handlers 必须提供 admit，admitted 可选')
        if (handlers.beforeActive !== undefined && typeof handlers.beforeActive !== 'function') throw new TypeError('beforeActive 必须是函数')
        if (registrations.has(role)) throw new Error(`角色 ${role} 已登记准入方`)
        const entry = { ...handlers }
        registrations.set(role, entry)
        let revoked = false
        return () => {
            if (revoked) return
            revoked = true
            if (registrations.get(role) === entry) registrations.delete(role)
        }
    }

    function active(role) {
        return (activeByRole.get(role) ?? []).map(clone)
    }

    function waiting(role) {
        return [...waitingMemory.values()].filter(row => row.role === role).map(clone)
    }

    function blockedTurn(sessionId, turn) {
        const cached = blockedMemory.get(blockedId(sessionId, turn))
        if (cached) return clone(cached)
        const row = blockedTable().get(blockedId(sessionId, turn))
        if (row === undefined) return null
        blockedMemory.set(blockedId(sessionId, turn), row)
        return clone(row)
    }

    function addActive(role, sessionId, turn, judged, executor) {
        const rows = activeByRole.get(role) ?? []
        rows.push({ sessionId, turn, since: now(), judged, executor })
        activeByRole.set(role, rows)
    }

    async function persistBlocked(row) {
        const id = blockedId(row.sessionId, row.turn)
        blockedMemory.set(id, clone(row))
        const sessionRows = [...blockedMemory.entries()].filter(([, value]) => value.sessionId === row.sessionId).sort((a, b) => a[1].turn - b[1].turn)
        for (const [oldId] of sessionRows.slice(0, Math.max(0, sessionRows.length - 50))) blockedMemory.delete(oldId)
        try {
            await blockedTable().put(id, row)
            if (disposed) return
            const persisted = [...blockedTable().entries()].filter(([, value]) => value.sessionId === row.sessionId).sort((a, b) => a[1].turn - b[1].turn)
            for (const [oldId] of persisted.slice(0, Math.max(0, persisted.length - 50))) await blockedTable().delete(oldId)
        } catch (error) {
            reportFailure('blocked', error, row.sessionId)
        }
    }

    async function writeWaiting(row) {
        const id = waitingId(row.sessionId)
        waitingMemory.set(id, clone(row))
        try {
            await waitingTable().put(id, row)
        } catch (error) {
            reportFailure('waiting', error, row.sessionId)
        }
    }

    async function saveWaiting(sessionId, role, cause, reason, turn) {
        const id = waitingId(sessionId)
        const prior = waitingMemory.get(id) ?? waitingTable().get(id)
        const row = { sessionId, role, cause, reason, firstAt: prior?.firstAt ?? now(), lastAt: now(), blockedTurn: turn }
        await writeWaiting(row)
        return row
    }

    async function deleteWaiting(sessionId) {
        const id = waitingId(sessionId)
        waitingMemory.delete(id)
        try {
            await waitingTable().delete(id)
        } catch (error) {
            reportFailure('waiting', error, sessionId)
        }
    }

    function canceled(signal) {
        return Boolean(signal?.aborted)
    }

    function awaitCancelable(promise, signal) {
        if (!signal) return promise.then(value => ({ type: 'value', value }), error => ({ type: 'error', error }))
        if (signal.aborted) return Promise.resolve({ type: 'canceled' })
        return new Promise(resolve => {
            let settled = false
            const finish = result => {
                if (settled) return
                settled = true
                signal.removeEventListener('abort', onAbort)
                resolve(result)
            }
            const onAbort = () => finish({ type: 'canceled' })
            signal.addEventListener('abort', onAbort, { once: true })
            promise.then(value => finish({ type: 'value', value }), error => finish({ type: 'error', error }))
        })
    }

    function validSpeaker(speaker) {
        if (!speaker || typeof speaker !== 'object' || Array.isArray(speaker)) return false
        // 出处里查不到来源的就是 `UNKNOWN_SPEAKER`（provenance.js），和用户一样只认 kind。
        if (speaker.kind === 'user' || speaker.kind === 'unknown') return true
        if (speaker.kind === 'party') return typeof speaker.exit === 'string' && speaker.exit !== '' && (speaker.name === undefined || typeof speaker.name === 'string')
        if (speaker.kind === 'session') return typeof speaker.sessionId === 'string' && speaker.sessionId !== ''
        if (speaker.kind === 'external') return typeof speaker.name === 'string' && speaker.name !== ''
        if (speaker.kind === 'program') return typeof speaker.plugin === 'string' && speaker.plugin !== ''
        return false
    }

    async function judge(sessionId, info, { signal, bypass } = {}, continueStep) {
        if (typeof sessionId !== 'string' || !sessionId || !info || typeof info !== 'object' || Array.isArray(info) || !Number.isFinite(info.turn) || !Number.isInteger(info.turn) || !(typeof info.executor === 'string' || info.executor === null) || !Array.isArray(info.inputs) || info.inputs.some(input => !input || typeof input.sourceKind !== 'string' || !validSpeaker(input.speaker)) || typeof continueStep !== 'function') throw new TypeError('judge 参数不合法')
        if (signal !== undefined && (typeof signal?.aborted !== 'boolean' || typeof signal?.addEventListener !== 'function')) throw new TypeError('signal 必须是 AbortSignal')
        if (disposed) return { kind: 'disposed' }
        if (bypass !== undefined && bypass !== null && bypass !== 'surface' && bypass !== 'goal') throw new TypeError('bypass 必须是 surface、goal 或 null')
        let role = roleOf(sessionId)
        const needsAdmission = requiresAdmission(role)
        const queueRole = role ?? ''
        const previous = roleTails.get(queueRole) ?? Promise.resolve()
        let release
        const tail = new Promise(resolve => { release = resolve })
        const queueEntry = previous.catch(() => {}).then(() => tail)
        roleTails.set(queueRole, queueEntry)
        const queued = await Promise.race([
            awaitCancelable(previous.catch(() => {}), signal),
            disposedPromise.then(() => ({ type: 'disposed' })),
        ])
        if (disposed) {
            release()
            return { kind: 'disposed' }
        }
        if (queued.type === 'canceled' || canceled(signal)) {
            release()
            return { kind: 'canceled' }
        }
        try {
            if (canceled(signal)) return { kind: 'canceled' }
            let judged = false
            const handler = registrations.get(role)
            if (needsAdmission && (bypass == null || handler?.beforeActive)) {
                let cause
                let reason
                if (!handler) {
                    cause = 'missing'
                    reason = `角色 ${role} 没有已登记的准入方`
                } else if (bypass == null) {
                    let timer
                    let timeoutResolve
                    const timeout = new Promise(resolve => { timeoutResolve = resolve })
                    timer = timers.set(() => timeoutResolve({ type: 'timeout' }), admitTimeoutMs)
                    admissionTimers.add(timer)
                    const admission = Promise.resolve().then(() => handler.admit(sessionId, clone(info)))
                    const outcome = await Promise.race([
                        awaitCancelable(Promise.race([
                            admission.then(value => ({ type: 'value', value }), error => ({ type: 'error', error })),
                            timeout,
                        ]), signal),
                        disposedPromise.then(() => ({ type: 'disposed' })),
                    ])
                    timers.clear(timer)
                    admissionTimers.delete(timer)
                    if (disposed) return { kind: 'disposed' }
                    if (outcome.type === 'canceled' || canceled(signal)) return { kind: 'canceled' }
                    if (outcome.value?.type === 'timeout') {
                        cause = 'timeout'
                        reason = `准入方超过 ${admitTimeoutMs} 毫秒未返回`
                        // 超时后不再接纳结果；迟到的 admit 可能已失去上下文，不能补写 active 或改写判定。
                    } else if (outcome.type === 'error') {
                        cause = 'error'
                        reason = describeError(outcome.error)
                    } else if (outcome.value?.type === 'value' && outcome.value.value?.ok === true && Object.keys(outcome.value.value).length === 1) {
                        judged = true
                    } else if (outcome.value?.type === 'value' && outcome.value.value && typeof outcome.value.value.wait === 'string' && outcome.value.value.wait.trim() !== '' && Object.keys(outcome.value.value).length === 1) {
                        cause = 'wait'
                        reason = outcome.value.value.wait
                    } else if (outcome.value?.type === 'error') {
                        cause = 'error'
                        reason = describeError(outcome.value.error)
                    } else {
                        cause = 'bad-shape'
                        reason = '准入方必须交回 { ok: true } 或 { wait: 非空字符串 }'
                    }
                }
                // 这种检查必须与 addActive 同步衔接；异步 admit 返回后可能已有人占用了目录。
                if (!cause && handler?.beforeActive) {
                    try {
                        reason = handler.beforeActive(sessionId, info.executor)
                        if (reason !== null && (typeof reason !== 'string' || !reason.trim())) throw new TypeError('beforeActive 必须同步返回 null 或非空原因')
                        if (reason !== null) cause = 'wait'
                    } catch (error) {
                        cause = 'error'
                        reason = describeError(error)
                    }
                }
                if (cause) {
                    if (disposed) return { kind: 'disposed' }
                    if (canceled(signal)) return { kind: 'canceled' }
                    const currentRole = roleOf(sessionId)
                    if (currentRole !== role) {
                        if (!requiresAdmission(currentRole)) {
                            // 角色已释放：准入判定已失去适用对象，按放行路径继续下游；在跑的轮记在现在的角色下，不占旧角色的名额。
                            role = currentRole
                            cause = null
                        } else {
                            role = currentRole
                            reason = '角色在判定期间变了'
                        }
                    }
                    if (cause) {
                        const record = { sessionId, turn: info.turn, by: role, cause, reason, at: now() }
                        blockedMemory.set(blockedId(sessionId, info.turn), clone(record))
                        await persistBlocked(record)
                        if (disposed) return { kind: 'disposed' }
                        if (canceled(signal)) return { kind: 'canceled' }
                        const priorWaiting = waitingRecord(sessionId)
                        await saveWaiting(sessionId, role, cause, reason, info.turn)
                        if (disposed) return { kind: 'disposed' }
                        if (canceled(signal)) {
                            // 取消不新增等待责任；旧责任恢复原样，不能一起删掉。
                            if (priorWaiting) await writeWaiting(priorWaiting)
                            else await deleteWaiting(sessionId)
                            return { kind: disposed ? 'disposed' : 'canceled' }
                        }
                        reportUnavailable(role, cause, sessionId, reason)
                        return { kind: 'blocked', record: clone(record) }
                    }
                }
            }

            if (canceled(signal)) return { kind: 'canceled' }
            if (needsAdmission && bypass === 'goal') {
                const at = now()
                const last = unjudgedReportedAt.get(sessionId)
                if (last === undefined || at - last >= 3_600_000) {
                    unjudgedReportedAt.set(sessionId, at)
                    report('core/turn-gate-unjudged', {
                        text: `受管会话 ${sessionId} 的第 ${info.turn} 轮包含目标输入，整批免判；目标轮不受准入管。`,
                        data: { sessionId, role, turn: info.turn },
                    })
                }
            }
            addActive(role ?? '', sessionId, info.turn, judged, info.executor)
            const continued = await Promise.race([
                awaitCancelable(Promise.resolve().then(continueStep), signal),
                disposedPromise.then(() => ({ type: 'disposed' })),
            ])
            if (disposed) return { kind: 'disposed' }
            if (continued.type === 'canceled' || canceled(signal)) return { kind: 'canceled' }
            if (continued.type === 'error') throw continued.error
            const decision = continued.value
            if (decision?.kind !== 'enter') {
                await deleteWaiting(sessionId)
                if (disposed) return { kind: 'disposed' }
                if (canceled(signal)) return { kind: 'canceled' }
                return { kind: 'allowed', decision }
            }
            if (judged) {
                // admitted 在本角色队列释放前同步调用完函数体：它可能同步更新每小时计数，下一次 admit 必须看到更新后的值。
                const admitted = registrations.get(role)?.admitted
                if (admitted) {
                    try {
                        const result = admitted(sessionId, clone(info))
                        if (result && typeof result.then === 'function') result.then(undefined, error => report('core/turn-gate-admitted-failed', { text: `准入放行回调异步失败（${describeError(error)}）`, data: { role, sessionId, turn: info.turn } }))
                    } catch (error) {
                        report('core/turn-gate-admitted-failed', { text: `准入放行回调失败（${describeError(error)}）`, data: { role, sessionId, turn: info.turn } })
                    }
                }
            }
            await deleteWaiting(sessionId)
            if (disposed) return { kind: 'disposed' }
            if (canceled(signal)) return { kind: 'canceled' }
            return { kind: 'allowed', decision }
        } finally {
            release()
            if (roleTails.get(queueRole) === queueEntry) roleTails.delete(queueRole)
        }
    }

    function inboxMessages(agent) {
        return [
            ...(Array.isArray(agent?.inbox?.nextTurn) ? agent.inbox.nextTurn : []),
            ...(Array.isArray(agent?.inbox?.nextStep) ? agent.inbox.nextStep : []),
        ]
    }

    async function resolve(sessionId) {
        const result = await resolveAgent(sessionId)
        if (result?.error) throw result.error
        if (!result?.agent) throw new Error(`会话 ${sessionId} 无法恢复 agent`)
        return result.agent
    }

    async function pendingInput(sessionId) {
        if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId 必须是非空字符串')
        // 恢复失败意味着真实输入状态未知；把未知当空会错误删除唯一的等待责任。
        const agent = await resolve(sessionId)
        const inbox = inboxMessages(agent).some(message => opensTurn(message, declarationOf))
        const held = drain.hasPendingHeld(sessionId)
        return { inbox, held }
    }

    function waitingRecord(sessionId) {
        return waitingMemory.get(waitingId(sessionId)) ?? null
    }

    function deferWake(sessionId, turn, agent) {
        if (turn !== undefined) contextWakes.set(blockedId(sessionId, turn), { sessionId, turn, agent })
        return { status: 'draining' }
    }

    async function wakePending(sessionId, contextTurn, expectedAgent) {
        if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId 必须是非空字符串')
        if (disposed) return { status: 'disposed' }
        if (drain.active) return deferWake(sessionId, contextTurn, expectedAgent)
        if (contextTurn === undefined) {
            const input = await pendingInput(sessionId)
            if (disposed) return { status: 'disposed' }
            if (drain.active) return { status: 'draining' }
            if (!input.inbox && input.held) return { status: 'held' }
        }
        // 收件箱空不等于没有输入：上游可能已领取输入、正在判准入，被拦后才放回。
        // 先等会话空闲再核对，空了才删等待；提前删等待会让放回的输入无人叫醒。
        const agent = expectedAgent ?? await resolve(sessionId)
        if (disposed) return { status: 'disposed' }
        // 空闲以后的最终核对全部同步做、用同一个 agent：中间再 await，会话可能又被叫起、领走输入，
        // 又会把“正在处理的空箱”当成没有输入（第二轮审核 P2-2）。核对时又忙了就再等一次空闲。
        for (;;) {
            await agent.whenIdle()
            if (disposed) return { status: 'disposed' }
            if (drain.active) return deferWake(sessionId, contextTurn, expectedAgent)
            // 上游 agent 的 status 只有 idle、running 两种；running 时 whenIdle 会等当前活动结束，不会空转。
            if (agent.status === 'running') continue
            // 等待期间可能又被拦了一次；普通叫醒用最新等待项，放回上下文后的补叫不要求有等待项。
            const current = waitingRecord(sessionId)
            if (contextTurn === undefined && !current) return { status: 'nothing' }
            if (!inboxMessages(agent).some(message => opensTurn(message, declarationOf))) {
                if (drain.hasPendingHeld(sessionId)) return { status: 'held' }
                if (contextTurn === undefined) await deleteWaiting(sessionId)
                return disposed ? { status: 'disposed' } : { status: 'nothing' }
            }
            // 最后核对之后不能再 await：否则排空屏障可在核对与投递之间升起，叫醒会被存起来而拆成独立空轮。
            const suffix = contextTurn === undefined ? current.blockedTurn : `${contextTurn}-context`
            const by = contextTurn === undefined ? 'mind-framework-core' : 'mind-framework-turn-gate-context'
            return await wakeCore(sessionId, { key: `turn-gate-${sessionId}-${suffix}`, by },
                expectedAgent === undefined ? undefined : { expectedAgent })
        }
    }

    const wake = sessionId => wakePending(sessionId)

    async function wakeContext(sessionId, turn, agent) {
        let reason
        try {
            const result = await wakePending(sessionId, turn, agent)
            if (disposed) return
            if (result.status === 'unavailable' || result.status === 'unknown') reason = result.reason ?? result.status
        } catch (error) {
            reason = describeError(error)
        }
        if (reason !== undefined) report('core/turn-gate-context-wake-failed', {
            sessionId, text: `会话 ${sessionId} 放回上下文后的补叫失败（${reason}）`,
            data: { sessionId, turn, reason },
        })
    }

    async function wakeArrived(sessionId, turn, seenIds) {
        if (typeof sessionId !== 'string' || !sessionId || !Number.isInteger(turn) || turn < 0 || !(seenIds instanceof Set || Array.isArray(seenIds))) throw new TypeError('wakeArrived 参数不合法')
        if (disposed) return { status: 'disposed' }
        if (drain.active) return { status: 'draining' }
        const agent = await resolve(sessionId)
        if (disposed) return { status: 'disposed' }
        const seen = seenIds instanceof Set ? seenIds : new Set(seenIds)
        for (;;) {
            await agent.whenIdle()
            if (disposed) return { status: 'disposed' }
            if (drain.active) return { status: 'draining' }
            if (agent.status === 'running') continue
            if (waitingRecord(sessionId)?.blockedTurn !== turn) return { status: 'nothing' }
            const arrived = inboxMessages(agent).some(message =>
                typeof message?.id === 'string' && !seen.has(message.id) && opensTurn(message, declarationOf)
            )
            if (!arrived) return { status: 'nothing' }
            return await wakeCore(sessionId, { key: `turn-gate-${sessionId}-${turn}-arrived`, by: 'mind-framework-core' })
        }
    }

    async function recordNothing(sessionId, turn) {
        if (typeof sessionId !== 'string' || !sessionId || !Number.isInteger(turn) || turn < 0) throw new TypeError('recordNothing 参数不合法')
        if (disposed) return
        const role = roleOf(sessionId)
        const record = { sessionId, turn, by: typeof role === 'string' ? role : null, cause: 'nothing', reason: '去除核心叫醒后本轮没有真实输入', at: now() }
        await persistBlocked(record)
        if (disposed) return
        if (!waitingRecord(sessionId)) return
        let input
        try {
            input = await pendingInput(sessionId)
        } catch (error) {
            report('core/turn-gate-record-nothing-failed', {
                text: `会话 ${sessionId} 的 pendingInput 步骤失败，等待项保留（${describeError(error)}）`,
                data: { sessionId, step: 'pendingInput', error: describeError(error) },
            })
            throw error
        }
        if (disposed) return
        if (!input.inbox && !input.held) await deleteWaiting(sessionId)
    }

    async function exitAndWake(sessionId, blockedTurn) {
        // 会话已不存在时，deliver 不可能恢复它；只清掉过期责任，避免制造无效叫醒。
        const exists = await sessionExists(sessionId)
        if (disposed) return
        // 排空结束通知会重跑对账；能交退出叫醒之前，仍由等待表保留责任。
        if (exists && drain.active) return
        const waiting = waitingRecord(sessionId)
        await deleteWaiting(sessionId)
        if (disposed || !exists) return
        if (drain.active) {
            // 删除落盘期间又开始排空：恢复责任，等下一次结束再退出。
            if (waiting && !waitingRecord(sessionId)) await writeWaiting(waiting)
            return
        }
        try {
            const result = await wakeCore(sessionId, { key: `turn-gate-${sessionId}-${blockedTurn}-exit`, by: 'mind-framework-core' })
            if (result?.status === 'unavailable') {
                report('core/turn-gate-exit-wake-failed', {
                    text: `会话 ${sessionId} 的等待项已删、叫醒没投出去（${result.reason ?? 'unavailable'}），原输入要等下一次输入才会被处理`,
                    data: { sessionId, reason: result.reason ?? 'unavailable' },
                })
            }
        } catch (error) {
            const reason = describeError(error)
            report('core/turn-gate-exit-wake-failed', {
                text: `会话 ${sessionId} 的等待项已删、叫醒没投出去（${reason}），原输入要等下一次输入才会被处理`,
                data: { sessionId, reason },
            })
        }
    }

    async function reconcileSession(sessionId) {
        if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId 必须是非空字符串')
        if (disposed) return
        const waiting = waitingRecord(sessionId)
        if (!waiting) return
        try {
            const role = roleOf(sessionId)
            if (!requiresAdmission(role)) {
                await exitAndWake(sessionId, waiting.blockedTurn)
                return
            }
            const exists = await sessionExists(sessionId)
            if (disposed) return
            if (!exists) await deleteWaiting(sessionId)
        } catch (error) {
            report('core/turn-gate-reconcile-failed', {
                text: `会话 ${sessionId} 的角色/存在性对账步骤失败，等待项保留（${describeError(error)}）`,
                data: { sessionId, step: 'reconcileSession', error: describeError(error) },
            })
            throw error
        }
    }

    async function start() {
        if (disposed) return
        for (const row of [...waitingMemory.values()]) {
            if (disposed) return
            try {
                await reconcileSession(row.sessionId)
            } catch {
                // reconcileSession 已按会话和步骤报告；继续对账其他行。
            }
        }
        if (disposed || drain.active) return
        const deferred = [...contextWakes.values()]
        contextWakes.clear()
        await Promise.all(deferred.map(({ sessionId, turn, agent }) => wakeContext(sessionId, turn, agent)))
    }

    function dispose() {
        if (disposed) return
        disposed = true
        markDisposed()
        for (const timer of admissionTimers) timers.clear(timer)
        admissionTimers.clear()
        contextWakes.clear()
        for (const role of [...roleTails.keys()]) roleTails.delete(role)
    }

    function turnEnded(sessionId, turn) {
        for (const [role, rows] of activeByRole) {
            const remaining = rows.filter(row => row.sessionId !== sessionId || row.turn !== turn)
            if (remaining.length) activeByRole.set(role, remaining)
            else activeByRole.delete(role)
        }
    }

    // 重启后的存储读取以表为准；同步查询逐条读并缓存副本。
    function loadWaitingRows() {
        for (const [, row] of waitingTable().entries()) waitingMemory.set(waitingId(row.sessionId), clone(row))
    }
    function loadBlockedRows() {
        for (const [, row] of blockedTable().entries()) blockedMemory.set(blockedId(row.sessionId, row.turn), clone(row))
    }
    loadWaitingRows()
    loadBlockedRows()

    return Object.freeze({ register, judge, active, turnEnded, waiting, blockedTurn, pendingInput, wake, wakeContext, wakeArrived, recordNothing, reconcileSession, start, dispose })
}
