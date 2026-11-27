/**
 * 原生执行方的会话活动：核心的可选能力 `activity(sessionId)` → `{ background, lastOutputAt, busy }`。
 *
 * - `busy`：上游 Agent 的 `status` 是 `running`（正在跑一轮，包括执行方自己开的）。
 * - `background`：上游 `jobs.list(会话)` 里主人是这个会话、状态是 `running` 或 `stopping` 的个数；
 *   拿不到 `ctx.jobs` 时是 0。
 * - `lastOutputAt`：这个会话最后一次有输出的时刻。模型流（`agent/assistant-stream` 的 `chunk` 帧，带毫秒级
 *   `time`）和后台任务的输出（`jobs.events` 的 `output` 事件，带主人）都由核心调 `noteOutput` 记下；
 *   没有记过是 `null`。
 *
 * 记录只在内存里，最多 2000 个会话，超了丢最早记下的；会话删掉时由 `forget` 清掉。
 * 上游没有“会话删掉”的事件（`agent/disposed` 只是 Agent 离开内存，会话还在），所以 `forget` 没有接事件。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/native-activity
 */

import { SessionId } from '@deepseek-ai/dsh-session'

/** 最多记多少个会话的最后输出时刻。 */
export const MAX_SESSIONS = 2000

/**
 * @param deps.agents - `ctx.agents`；取不到 Agent 时按不在跑算。
 * @param deps.jobs - 取 `ctx.jobs` 的函数（服务可能没有或晚到）。
 * @param deps.now - 取当前时间（测试用）。
 */
export function createNativeActivity({ agents, jobs, now = Date.now } = {}) {
    /** 会话 → 最后一次有输出的时刻；Map 的先后就是记下的先后，超了从最早记起的丢。 */
    const lastOutput = new Map()

    /** 记下这个会话最后一次有输出的时刻（取较大的；没给时刻时用现在）。 */
    function noteOutput(sessionId, time) {
        const id = String(sessionId)
        const at = Number.isFinite(time) ? time : now()
        const previous = lastOutput.get(id)
        if (previous !== undefined && previous >= at) return
        lastOutput.delete(id)
        lastOutput.set(id, at)
        while (lastOutput.size > MAX_SESSIONS) lastOutput.delete(lastOutput.keys().next().value)
    }

    /** 还在跑的后台任务数（主人是这个会话，`running` 或 `stopping` 算）；拿不到 jobs 服务时是 0。 */
    function backgroundOf(id) {
        let list
        try {
            list = jobs?.()?.list?.(SessionId(id))
        } catch {
            return 0
        }
        if (!Array.isArray(list)) return 0
        return list.filter(job => job?.owner !== undefined && job.owner !== null
            && String(job.owner) === id && (job.status === 'running' || job.status === 'stopping')).length
    }

    /** @returns `{ background, lastOutputAt, busy }`。 */
    function activity(sessionId) {
        const id = String(sessionId)
        let busy = false
        try {
            busy = agents?.get?.(SessionId(id))?.status === 'running'
        } catch {
            busy = false
        }
        return { background: backgroundOf(id), lastOutputAt: lastOutput.get(id) ?? null, busy }
    }

    /** 清掉一个会话的记录（会话删掉时用）。 */
    function forget(sessionId) {
        lastOutput.delete(String(sessionId))
    }

    return Object.freeze({ noteOutput, activity, forget })
}
