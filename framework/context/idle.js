/**
 * 闲置交接：长期会话闲到提示缓存快过期时，请它自己交接换新对话，免得之后回来整段上下文按全价重写。
 *
 * - 谁参与由各包自己声明（`declare(sessionId => true | { minutes, minTokens } | undefined)`），本模块不认识“项目会话”
 *   这类名字。给 `true` 用配置的线；给对象时按对象里写的（几家都给对象时取最低的线，测试时临时调低用它）。
 * - 每轮结束（不论成败）重新计时：那一刻的用量（执行方的 `usage`，最后一次请求的上下文）够线、这段对话（`epoch`）
 *   还没试过，才计时；新的一轮开始就停。到点时逐条再核：仍有人声明它参与、会话空着、收件箱和暂存区没有待处理输入、
 *   没有后台任务也不在执行方自己开的一轮里（执行方的可选能力 `activity`；没有这项时跳过，交接时执行方自己会再挡）、额度没用完
 *   （`core.quota.state`）、不在部署前排空。都满足才投一条程序提示，同一段对话只试一次。
 * - 提示的来源登记成程序的提问（不加“不照做”的标注），回复不发到出口（`reply: { to: 'none' }`）。
 * - 这一轮结束时看它调成交接没有：没调、被拒报 `context/idle-handoff-missed`，这一轮失败报 `context/idle-handoff-failed`。
 *
 * @module @loveandbeepbrother/dsh-galatea/context/idle
 */

import { describeError } from '../executor/errors.js'
export const IDLE_HANDOFF_SOURCE = 'context-idle-handoff'

const wan = value => `${Math.round(value / 10_000)} 万`

/** 投给会话的提示。 */
export function idleHandoffText(minutes, tokens) {
    return [
        `【闲置交接】（系统安排，不是用户发言）这个会话已经闲了约 ${minutes} 分钟，上下文约 ${wan(tokens)} token，提示缓存快过期了：`
        + '现在交接，比之后回来把整段上下文重读一遍省得多。',
        '这一轮只做落档和交接，不要开始新的工作：',
        '1. 把该长期留的写进便签、记忆或项目文档：进行中的事做到哪了、还没落档的决定、等用户回答的问题。',
        '2. 在工作区的「交接」目录写交接文档（只写开头上下文里没有的工作状态），然后调 assistant_context_handoff，resume 填 false（闲置交接不接着干活，等下一条消息）。',
        '手头没有进行中的事也照样交接，交接文档写一句“现在没有进行中的事”就行。下一条消息进来时会开新对话。',
    ].join('\n')
}

/**
 * @param deps.core - 框架核心（`deliver`、`report`、`readEvents`、`drain`）。
 * @param deps.usage - `async sessionId => { tokens, window, epoch } | null`（上下文模块的 `usage`）。
 * @param deps.capabilities - `async sessionId => { activity? }`（执行方的可选能力）。
 * @param deps.agentOf - `sessionId => Agent | undefined`：读取会话状态和收件箱；不在内存里时为 `undefined`。
 * @param deps.defaults - `{ minutes, minTokens }`：声明给 `true` 时用的线；任一为 0 表示不做。
 * @param deps.speaker - 提示的说话人（程序）。
 */
export function createIdleHandoff({ core, usage, capabilities, agentOf, defaults, speaker, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    const declarations = new Set()
    /** 会话 → 计时器。 */
    const timers = new Map()
    /** 会话 → 试过闲置交接的那段对话（`epoch`）。 */
    const attempted = new Map()
    /** 会话 → 投出去还没结果的提示 `{ messageId, outcome }`；`outcome` 是交接工具的结果（`scheduled` 或拒绝理由）。 */
    const pending = new Map()

    function declare(provider) {
        if (typeof provider !== 'function') throw new TypeError('idleHandoff.declare 要一个函数：sessionId => true | { minutes, minTokens } | undefined')
        const entry = { provider }
        declarations.add(entry)
        return () => declarations.delete(entry)
    }

    /** 这个会话的线；没人声明、或线是 0 时为 `null`。 */
    async function settingsOf(sessionId) {
        let any = false
        let custom = null
        for (const { provider } of declarations) {
            let value
            try {
                value = await provider(sessionId)
            } catch (error) {
                core.report('context/idle-handoff-declare-failed', { sessionId, text: `有一家的闲置交接声明出错，跳过它（${describeError(error)}）` })
                continue
            }
            if (value === true) any = true
            else if (value !== null && typeof value === 'object') {
                any = true
                const minutes = Number.isFinite(value.minutes) ? value.minutes : defaults.minutes
                const minTokens = Number.isFinite(value.minTokens) ? value.minTokens : defaults.minTokens
                custom = custom === null ? { minutes, minTokens } : { minutes: Math.min(custom.minutes, minutes), minTokens: Math.min(custom.minTokens, minTokens) }
            }
        }
        if (!any) return null
        const settings = custom ?? { minutes: defaults.minutes, minTokens: defaults.minTokens }
        return settings.minutes > 0 && settings.minTokens > 0 ? settings : null
    }

    function stop(sessionId) {
        const timer = timers.get(sessionId)
        if (timer !== undefined) clearTimer(timer)
        timers.delete(sessionId)
    }

    /** 一轮开始：停掉计时。 */
    function turnStarted(sessionId) {
        stop(String(sessionId))
    }

    /** 一轮结束：先结算投出去的提示，再看要不要重新计时。 */
    async function turnEnded(sessionId, event) {
        const id = String(sessionId)
        stop(id)
        await settle(id, event)
        const settings = await settingsOf(id)
        if (settings === null) return
        const seen = await usage(id)
        if (typeof seen?.tokens !== 'number' || seen.tokens < settings.minTokens) return
        if (attempted.get(id) === seen.epoch) return
        const timer = setTimer(() => {
            timers.delete(id)
            fire(id, seen).catch(error => core.report('context/idle-handoff-failed', { sessionId: id, text: `闲置交接没投出去（${describeError(error)}）`, data: { subject: id } }))
        }, settings.minutes * 60_000)
        timer?.unref?.()
        timers.set(id, timer)
    }

    /** 到点：逐条再核，都满足才投。 */
    async function fire(id, seen) {
        const settings = await settingsOf(id)
        const drain = core.drain
        if (settings === null || drain?.active === true) return
        if (attempted.get(id) === seen.epoch) return
        const agent = agentOf(id)
        if (agent !== undefined && agent.status === 'running') return
        const inboxPending = [...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])]
            .some(message => drain?.discardable?.(message) !== true)
        if (inboxPending || drain?.hasPendingHeld?.(id) === true) return
        const caps = await capabilities(id)
        const activity = typeof caps.activity === 'function' ? await caps.activity(id) : null
        if (activity?.busy === true || (activity?.background ?? 0) > 0) return
        if (await core.quota?.state?.(id) === 'limited') return
        attempted.set(id, seen.epoch)
        const messageId = `idle-handoff-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        pending.set(id, { messageId, outcome: null })
        const result = await core.deliver(id, {
            key: messageId, id: messageId, text: idleHandoffText(settings.minutes, seen.tokens),
            source: { kind: IDLE_HANDOFF_SOURCE, intent: 'prompt', key: messageId },
            speaker,
            reply: { to: 'none' },
        })
        if (result?.status === 'unavailable') {
            pending.delete(id)
            core.report('context/idle-handoff-failed', { sessionId: id, text: `闲置交接的提示没投进去（${result.reason}）`, data: { subject: id } })
        }
    }

    /** 交接工具调过一次（上下文模块的 `handoff` 告诉）：投出去的提示还没结果时记下结果。 */
    function noteHandoff(sessionId, result) {
        const entry = pending.get(String(sessionId))
        if (entry === undefined) return
        entry.outcome = result?.scheduled === true ? 'scheduled' : String(result?.reason ?? '没说原因')
    }

    /** 投出去的提示所在的那一轮结束了：没调成交接、失败了就报。 */
    async function settle(id, event) {
        const entry = pending.get(id)
        if (entry === undefined) return
        const events = await core.readEvents(id)
        const turn = event?.data?.turn
        let current = null
        let mine = false
        for (const item of events) {
            if (item?.type === 'turn/start') current = item.data?.turn ?? null
            else if (item?.type === 'user/message' && String(item.data?.id) === entry.messageId) {
                mine = current === turn
                break
            }
        }
        if (!mine) return
        pending.delete(id)
        const kind = event?.data?.reason?.kind
        if (kind !== 'completed') {
            core.report('context/idle-handoff-failed', { sessionId: id, text: `闲置交接那一轮以 ${kind ?? '未知'} 结束，没交接成`, data: { subject: id } })
            return
        }
        if (entry.outcome === 'scheduled') return
        core.report('context/idle-handoff-missed', {
            sessionId: id,
            text: entry.outcome === null ? '闲置交接那一轮结束了，会话没有调 assistant_context_handoff' : `闲置交接那一轮调了交接，但被拒了（${entry.outcome}）`,
            data: { subject: id },
        })
    }

    function close() {
        for (const timer of timers.values()) clearTimer(timer)
        timers.clear()
    }

    return Object.freeze({ declare, turnStarted, turnEnded, noteHandoff, close, settingsOf })
}
