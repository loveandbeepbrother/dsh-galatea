import { randomUUID } from 'node:crypto'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { describeError } from './errors.js'

const SAMPLE_MS = 15_000
const AFTER_STOP_MS = 20_000
const RECOVER_MS = 5 * 60_000
const AFTER_RESUME_MS = 20_000
const RESUME_TIMEOUT_MS = 30 * 60_000
const MAX_TASK_DELIVERY_REJECTIONS = 3
const MAX_REPORTED_CHANGES = 10
const SPEAKER = { kind: 'program', plugin: 'memory-guard' }
const CAUSE = { kind: 'hook', reason: '内存守护' }
const BY = { kind: 'program', plugin: '内存守护' }
const TASK_RESUME_END = { canceled: '已取消', accepted: '已验收', superseded: '接续轮已被改派取代' }
const TIERS = ['team 成员', '项目任务', '持续工作和中枢派活', '项目会话']
const time = at => new Date(at).toISOString()
const reading = ({ used, commitFreeMB, commitLimitMB }) => `提交量 ${used.toFixed(2)}%，余 ${commitFreeMB} / ${commitLimitMB} MB`

const targetSchema = z.object({
    kind: z.enum(['team', 'task', 'work', 'delegate', 'project']),
    id: z.string(),
    sessionId: z.string().optional(),
    at: z.number(),
    key: z.string(),
    original: z.object({
        jobId: z.string(), mode: z.enum(['read-only', 'workspace-write']),
        route: z.string(), cwd: z.string(), provider: z.string(), model: z.string(), task: z.string(),
    }).strict().optional(),
    cancelling: z.boolean().optional(),
    turn: z.number().optional(),
    dispatched: z.boolean().optional(),
    taskRound: z.number().optional(),
    taskRequest: z.string().optional(),
    taskDeliveryRejections: z.number().int().optional(),
}).strict()

export const memoryGuardDomainSpec = defineDomain({
    name: 'mind_framework_memory_guard',
    version: 1,
    layout: 'per-record',
    tables: {
        recovery: {
            valueSchema: z.object({
                id: z.string(),
                targets: z.array(targetSchema),
                failures: z.array(z.object({ id: z.string(), at: z.number(), reason: z.string() }).strict()),
                nextResumeAt: z.number(),
            }).strict(),
        },
    },
})

export function createMemoryGuard({
    memory, agents, sessions, turnOpen, lastTurn, hasResumedTurn, sdk, team, projectTasks, work, delegate,
    titleOf, servesGroup, deliver, wake, resumeDeferred, report, log, recovery, now = Date.now, timezone,
    timers = { set: setTimeout, clear: clearTimeout },
}, { reclaimPercent = 95, stopPercent = 98, recoverPercent = 90, reportOnly = true } = {}) {
    const stateKey = 'active'
    let recoveryState = reportOnly === false ? recovery.get(stateKey) : undefined
    const held = new Set(recoveryState?.targets.filter(target => target.kind === 'team' && !target.dispatched).map(target => target.sessionId))
    const restored = new Set(recoveryState?.targets.filter(target => target.dispatched && target.sessionId !== undefined).map(target => target.key))
    let episode, lowSince, resumeWait, missing = false, closed = false
    const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: timezone })
    const idOf = agent => String(agent.session.id)
    const eligible = id => id !== sessions.hub() && !['hub', 'external', 'subagent'].includes(sessions.roleOf(id))
    const running = agent => agent.status === 'running' && turnOpen(idOf(agent)) && eligible(idOf(agent))
    const label = id => {
        const title = titleOf(id)
        return title === undefined ? id : `${title}（${id}）`
    }

    async function tell(key, body, wake = 'none') {
        const text = `【内存守护】${body}`
        const result = await deliver('hub', {
            key, text, wake, reply: { to: 'none' }, speaker: SPEAKER,
            source: { kind: 'memory-guard', intent: wake === 'now' ? 'prompt' : 'context' },
        })
        if (result.status === 'unavailable') report('memory-guard/undelivered', { text: `${text}（${result.reason}）` })
        return result
    }

    function notice(current, text, wake) {
        return tell(`memory-guard-${current.id}-${++current.notice}`, text, wake)
    }

    function reclaim(dry) {
        return sdk()?.reclaimIdle({ eligible, reportOnly: dry }) ?? []
    }

    function closeAfterTurn(agent) {
        void agent.whenIdle().then(() => {
            if (closed || missing) return
            const id = idOf(agent)
            if (agents.get(agent.session.id)?.status === 'running' || turnOpen(id)) return
            if (sdk()?.closeSession(id)) log(`已关闭被停会话的 SDK 子进程：${label(id)}`)
        }).catch(error => report('memory-guard/reclaim-failed', { sessionId: idOf(agent), text: describeError(error) }))
    }

    function cancelTurn(agent, hold) {
        const id = idOf(agent)
        if (!running(agent)) return false
        if (hold) held.add(id)
        agent.cancel(CAUSE, { keepInbox: true })
        return true
    }

    async function candidates() {
        const tasks = projectTasks(), goals = work(), delegated = delegate()
        const taskRows = await tasks?.memoryCandidates() ?? []
        const jobIds = await delegated?.memoryCandidates() ?? []
        const active = new Map(agents.list().filter(running).map(agent => [idOf(agent), agent]))
        const team = [], projects = []
        for (const [id, agent] of active) {
            if (sessions.roleOf(id) === 'team' && !held.has(id)) {
                team.push({ kind: 'team', id, sessionId: id, name: label(id), agent, stop: () => cancelTurn(agent, true) })
            } else if (sessions.roleOf(id) === 'worker' && sessions.labelOf(id) === '项目会话') {
                projects.push({ kind: 'project', id, sessionId: id, name: label(id), agent, stop: () => cancelTurn(agent, false) })
            }
        }
        return [
            team,
            taskRows.filter(task => active.has(task.sessionId)).map(({ taskId, sessionId }) => ({
                kind: 'task', id: taskId, sessionId, name: `${label(sessionId)}，任务 ${taskId}`, agent: active.get(sessionId),
                stop: () => tasks.pauseForMemory(taskId),
            })),
            [
                ...(goals?.list() ?? []).filter(goal => goal.phase === 'running' && active.has(goal.sessionId)).map(({ workId, sessionId }) => ({
                    kind: 'work', id: workId, sessionId,
                    name: `${label(sessionId)}，持续工作 ${workId}`, agent: active.get(sessionId),
                    stop: async () => {
                        const agent = active.get(sessionId)
                        if (!running(agent)) return false
                        await goals.pause(workId, { by: BY })
                        return true
                    },
                })),
                ...jobIds.map(jobId => ({
                    kind: 'delegate', id: jobId, name: `派活 ${jobId}`, stop: () => delegated.cancelForMemory(jobId),
                })),
            ],
            projects,
        ]
    }

    async function preview() {
        const idle = reclaim(true)
        const tiers = await candidates()
        return {
            key: JSON.stringify([[...idle].sort(), ...tiers.map(tier => tier.map(({ kind, id }) => `${kind}:${id}`).sort())]),
            lines: [
                `会收的空闲子进程：${idle.map(label).join('、') || '无'}。`,
                `达到 ${stopPercent}% 时会按以下顺序每次停一个：`,
                ...tiers.map((tier, index) => `${TIERS[index]}：${tier.map(target => target.name).join('、') || '无'}`),
            ],
        }
    }

    async function save(state) {
        await recovery.put(stateKey, state)
        recoveryState = state
    }

    function update(target, patch) {
        return save({ ...recoveryState, targets: recoveryState.targets.map(row => row.key === target.key ? { ...row, ...patch } : row) })
    }

    function remove(target, { reason, nextResumeAt = recoveryState.nextResumeAt } = {}) {
        restored.delete(target.key)
        const targets = recoveryState.targets.filter(row => row.key !== target.key)
        if (target.kind === 'team' && !targets.some(row => row.kind === 'team' && row.sessionId === target.sessionId && !row.dispatched)) {
            held.delete(target.sessionId)
        }
        return save({
            ...recoveryState, nextResumeAt, targets,
            failures: reason === undefined ? recoveryState.failures : [...recoveryState.failures, { id: target.id, at: target.at, reason }],
        })
    }

    async function settleCancels() {
        for (const target of recoveryState?.targets ?? []) {
            if (!target.cancelling) continue
            const { status, at } = await delegate()?.memoryStopStatus(target.id) ?? {}
            if (status === 'stopped') {
                await update(target, { cancelling: false, at: at ?? target.at })
                log(`派活 ${target.id} 已实际停下`)
            } else if (status === 'failed' || status === 'running') {
                await remove(target)
                log(`派活 ${target.id} 未确认实际停下`)
            }
        }
    }

    function checkDelivery(result) {
        if (result.status !== 'delivered' && result.status !== 'duplicate' && result.status !== 'held') {
            throw new Error(result.reason ?? result.status)
        }
    }

    async function dispatch(target) {
        const { kind, id, sessionId, key, at } = target
        const text = `上一轮 ${clock.format(at)} 因本机内存不足被停，先看工作树和看板，从断处接着做`
        switch (kind) {
            case 'team': {
                let released = false
                const result = await team().resumeForMemory(sessionId, text, { key, release: () => {
                    held.delete(sessionId)
                    released = true
                } })
                checkDelivery(result)
                return { deferred: !released }
            }
            case 'task':
                return projectTasks().resumeForMemory(id, text, target.taskRound)
            case 'work':
                await work().resume(id, { by: BY })
                break
            case 'delegate':
                await delegate().resumeForMemory(id, target.original)
                break
            case 'project':
                checkDelivery(await deliver(sessionId, {
                    key, text, wake: 'now', speaker: SPEAKER,
                    source: { kind: 'memory-guard', intent: 'prompt', memoryResume: key },
                    ...servesGroup(sessionId) ? { reply: { to: 'exit' } } : {},
                }))
                break
        }
    }

    async function failed(target, error) {
        const reason = target.kind === 'delegate' ? '重派出错' : '接续出错'
        const detail = error === undefined ? reason : `${reason}（${describeError(error)}）`
        await remove(target, { reason: detail })
        log(`${target.id} ${detail}`)
        return SAMPLE_MS
    }

    async function finishTaskResume(target, status) {
        await remove(target)
        log(`任务 ${target.id} ${TASK_RESUME_END[status]}`)
        return SAMPLE_MS
    }

    async function waitForResume(target, at, sessionId) {
        if (resumeWait?.key !== target.key) resumeWait = { key: target.key, elapsed: 0, at: undefined }
        // 只累计相邻两次可接续采样之间的等待。
        if (await resumeDeferred(sessionId)) {
            resumeWait.at = undefined
            return SAMPLE_MS
        }
        resumeWait.elapsed += at - (resumeWait.at ?? at)
        resumeWait.at = at
        if (resumeWait.elapsed >= RESUME_TIMEOUT_MS) return failed(target, '等待接续确认超过 30 分钟')
        return SAMPLE_MS
    }

    async function confirm(target, at) {
        if (target.kind === 'task' && target.taskRequest === undefined) {
            let result
            try { result = await dispatch(target) }
            catch (error) { return failed(target, error) }
            if (result.status === 'deferred') return waitForResume(target, at, target.sessionId)
            if (result.status === 'rejected') {
                const taskDeliveryRejections = (target.taskDeliveryRejections ?? 0) + 1
                if (taskDeliveryRejections >= MAX_TASK_DELIVERY_REJECTIONS) return failed(target, result.reason)
                await update(target, { taskDeliveryRejections })
                return waitForResume(target, at, target.sessionId)
            }
            if (result.status === 'canceled' || result.status === 'superseded') {
                return finishTaskResume(target, result.status)
            }
            await update(target, { taskRequest: result.messageId })
            target = { ...target, taskRequest: result.messageId }
        }
        const { status, childSessionId } = target.kind === 'delegate'
            ? await delegate().memoryResumeStatus(target.id)
            : { status: await hasResumedTurn(target) ? 'started' : 'pending' }
        if (status === 'failed') {
            return failed(target)
        } else if (status === 'started') {
            await remove(target, { nextResumeAt: now() + AFTER_RESUME_MS })
            log(`已接上 ${target.kind} ${target.id}`)
            return AFTER_RESUME_MS
        }
        if (target.kind === 'task') {
            const exit = await projectTasks().memoryResumeExit(target.id, target.taskRequest)
            if (exit !== undefined) return finishTaskResume(target, exit)
        }
        if (restored.delete(target.key)) {
            try { checkDelivery(await wake(target.sessionId, { key: `memory-guard-wake-${randomUUID()}`, by: SPEAKER.plugin })) }
            catch (error) { return failed(target, error) }
        }
        return waitForResume(target, at, target.sessionId ?? childSessionId)
    }

    async function recover(at) {
        if (recoveryState === undefined) return SAMPLE_MS
        if (at < recoveryState.nextResumeAt) return Math.min(SAMPLE_MS, recoveryState.nextResumeAt - at)
        const inFlight = recoveryState.targets.find(target => target.dispatched)
        if (inFlight !== undefined) return confirm(inFlight, at)
        if (recoveryState.targets.some(target => target.cancelling)) return SAMPLE_MS
        // 派活可能比排在它后面的停单更晚实际结束，按确认的停下时刻反序接续。
        let target = recoveryState.targets.reduce((last, row) => last === undefined || row.at >= last.at ? row : last, undefined)
        if (target === undefined) {
            if (recoveryState.failures.length > 0) {
                const lines = recoveryState.failures.map(({ id, at, reason }) => `${id}，停于 ${time(at)}，${reason}`)
                const result = await tell(`memory-guard-${recoveryState.id}-recovery`, `以下工作需要人工接续：\n${lines.join('\n')}`, 'now')
                if (result.status !== 'delivered' && result.status !== 'duplicate') return SAMPLE_MS
            }
            await recovery.delete(stateKey)
            recoveryState = undefined
            return SAMPLE_MS
        }
        if (target.kind === 'delegate' && target.original.mode === 'workspace-write') {
            await remove(target, { reason: '可写派活' })
            return SAMPLE_MS
        }
        if (target.kind === 'task') {
            await update(target, { dispatched: true })
            return confirm(target, at)
        }
        if (target.sessionId !== undefined && target.turn === undefined) {
            const turn = await lastTurn(target.sessionId)
            await update(target, { turn })
            target = { ...target, turn }
        }
        let result
        try { result = await dispatch(target) }
        catch (error) { return failed(target, error) }
        if (result?.deferred) return SAMPLE_MS
        await update(target, { dispatched: true })
        return confirm(target, at)
    }

    async function check() {
        const raw = await memory()
        if (closed) return SAMPLE_MS
        if (raw === null) {
            lowSince = undefined
            if (resumeWait !== undefined) resumeWait.at = undefined
            if (!missing) {
                missing = true
                const text = '读不到系统提交量，本次只报告。'
                if (reportOnly !== false) await tell(`memory-guard-${randomUUID()}`, text)
                else log(text)
            }
            return SAMPLE_MS
        }
        missing = false
        const sample = { ...raw, used: (raw.commitLimitMB - raw.commitFreeMB) / raw.commitLimitMB * 100 }
        const at = now()
        if (reportOnly === false) await settleCancels()
        if (sample.used < recoverPercent) {
            if (reportOnly === false) {
                lowSince ??= at
                if (at - lowSince >= RECOVER_MS) return recover(at)
                return SAMPLE_MS
            }
            if (episode === undefined) return SAMPLE_MS
            const current = episode
            episode = undefined
            await notice(current, [
                `${time(at)} 已低于 ${recoverPercent}%。当前${reading(sample)}。过线 ${time(current.at)}，最高${reading(current.peak)}。`,
                ...current.changes,
                ...(current.omittedChanges > 0 ? [`其余 ${current.omittedChanges} 次变化略`] : []),
            ].join('\n'))
            return SAMPLE_MS
        }
        lowSince = undefined
        if (resumeWait !== undefined) resumeWait.at = undefined
        if (sample.used < reclaimPercent) return SAMPLE_MS
        const stopLine = sample.used >= stopPercent

        if (reportOnly !== false) {
            const crossed = episode === undefined
            episode ??= { id: randomUUID(), at, peak: sample, crossedStop: false, notice: 0, changes: [], omittedChanges: 0 }
            const current = episode
            if (sample.used > current.peak.used) current.peak = sample
            const crossedStop = stopLine && !current.crossedStop
            if (stopLine) current.crossedStop = true
            const { key, lines } = await preview()
            if (!crossed && key !== current.candidates) {
                current.changes.push(`${time(at)} 候选名单变更：\n${lines.join('\n')}`)
                if (current.changes.length > MAX_REPORTED_CHANGES) {
                    current.changes.shift()
                    current.omittedChanges += 1
                }
            }
            current.candidates = key
            if (crossed || crossedStop) {
                await notice(current, [
                    `只报。当前${reading(sample)}。过线 ${time(current.at)}，最高${reading(current.peak)}。`,
                    ...lines,
                ].join('\n'))
            }
            return SAMPLE_MS
        }

        const reclaimed = reclaim(false).map(label)
        if (reclaimed.length > 0) log(`${reading(sample)}。已收空闲子进程：${reclaimed.join('、')}`)
        if (stopLine) {
            for (const target of (await candidates()).flat()) {
                if (closed) return SAMPLE_MS
                const { kind, id, sessionId } = target
                const original = kind === 'delegate' ? await delegate().memoryTarget(id) : undefined
                if (kind === 'delegate' && original === null) continue
                const state = recoveryState ?? { id: randomUUID(), targets: [], failures: [], nextResumeAt: 0 }
                const record = { kind, id, sessionId, original, at: now(), key: `memory-guard-resume-${randomUUID()}`, cancelling: kind === 'delegate' }
                // 派活的完整请求只在运行时可取，先存好原参数再发取消。
                if (record.cancelling) await save({ ...state, targets: [...state.targets, record] })
                const result = await target.stop()
                if (!result) {
                    if (record.cancelling) await remove(record)
                    continue
                }
                if (!record.cancelling) {
                    const stopped = { ...record, at: now(), ...(kind === 'task' ? { taskRound: result.round } : {}) }
                    await save({ ...state, targets: [...state.targets, stopped] })
                }
                log(result.cancelling ? `${target.name} 已发取消，等实际停下` : `已停 ${target.name}`)
                if (target.agent !== undefined) closeAfterTurn(target.agent)
                return AFTER_STOP_MS
            }
        }
        return SAMPLE_MS
    }

    let timer, checking
    function schedule(ms) {
        if (closed) return
        timer = timers.set(() => checking = check().then(schedule, error => {
            report('memory-guard/check-failed', { text: describeError(error) })
            schedule(SAMPLE_MS)
        }), ms)
        timer.unref?.()
    }

    return {
        held: id => held.has(String(id)),
        start: () => schedule(SAMPLE_MS),
        async close() {
            closed = true
            timers.clear(timer)
            await checking
            held.clear()
        },
    }
}
