/**
 * 钩子 `core.hooks`：几道程序核对和各执行方之间的接口。
 *
 * - 消费方按时机登记处理函数（`on`），执行方在自己的时机调 `run`，把合成后的结果翻成自家的格式；
 *   执行方不依赖框架包，照发标记从 `SENTINEL` 拿。
 * - 时机：`turnStart`、`toolBefore`、`toolAfter`、`turnEnd`、`turnSettled`。处理函数按登记先后调用。
 * - 处理函数可以是异步的；抛错或超过 `timeoutMs` 没结束时，`toolBefore` 上登记成拦截类（`blocking: true`）的按拦下算，
 *   其余当作没意见；两种都记日志、报 `core/hook-failed`（同一项一小时一次），不影响别的项。
 * - `turnStart`、`toolAfter` 把各项交回的 `context` 用空行连起来；`toolBefore` 第一个交回 `deny` 的生效，后面的不再调。
 * - `turnEnd` 把命中的几项合成一条要求（`mergeStopReasons`）：一轮里每个 id 最多拦一次，一轮最多拦 `MAX_STOP_BLOCKS` 次。
 * - 轮末的计数按钩子轮（`ht-…`）记：执行方开轮前调 `beginTurn` 拿编号，`turnEnd`、`turnSettled` 都带上它；
 *   待发正文和每次拦下的判定由核心处理，定稿交给 `replies` 保存，不按轮数上限丢计数。
 * - 一轮结束时 `turnSettled` 交给这一轮判过的各项；归属已定且结算完成后，清理这一轮的内存状态。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/hooks
 */
import { describeError } from '../executor/errors.js'
import { randomUUID } from 'node:crypto'
import { classifyReply } from './outcome.js'
import { applyUnresolved } from './replies.js'

/** 执行方可以调的时机。 */
export const HOOK_EVENTS = Object.freeze(['turnStart', 'toolBefore', 'toolAfter', 'turnEnd', 'turnSettled'])

/** 查完不用改时模型写的标记：执行方把这一段换成原稿交出。 */
export const STOP_SENTINEL = '[照发]'

/** 核对拦下一轮时交给模型的那条要求的来源（`source.kind`）：原生执行方经 `agent.steer` 交进去，回复取法和经历库按它认。 */
export const HOOK_MESSAGE_SOURCE = 'mind-framework-hooks'

/** 一轮最多拦几次（每项检查一轮最多一次）。 */
export const MAX_STOP_BLOCKS = 2

/** 一个处理函数最多等多久（毫秒）。 */
export const HANDLER_TIMEOUT_MS = 10_000

/** 钩子轮内存状态最多保留多久（毫秒）；到期由 `sweep()` 检查。 */
const TURN_TTL_MS = 24 * 60 * 60 * 1000

/** 同一个处理函数出错后，隔多久再报一次（毫秒）：报得勤了只会刷屏。 */
const FAILURE_REPORT_INTERVAL_MS = 60 * 60 * 1000

/** 报异常时带的错误信息最多写这么多字。 */
const MAX_FAILURE_CHARS = 200

/**
 * 处理函数出错或超时时 `invoke` 交回的值：`value?.failed === FAILED` 认得出，其余地方一律当 `undefined`。
 * 带着出错还是超时，好让拦截类的拒绝理由写对。
 */
const FAILED = Symbol('hook-failed')
const FAILED_ERROR = Object.freeze({ failed: FAILED, failure: 'error' })
const FAILED_TIMEOUT = Object.freeze({ failed: FAILED, failure: 'timeout' })

/** 错误信息截到 `MAX_FAILURE_CHARS` 字以内，截断处留一个省略号。 */
function clipText(text) {
    const value = String(text ?? '')
    return value.length <= MAX_FAILURE_CHARS ? value : `${value.slice(0, MAX_FAILURE_CHARS - 1)}…`
}

/** 合成要求时的开头：写明这是程序检查，不是用户说的。 */
const HEADER = '（程序检查，不是用户说的）这段回复还没发出，先处理下面的事。'

/**
 * 同一次停下命中的几项合成一条反馈。都允许照发时告诉模型可以只写标记；有一项不允许就要求整段重写。
 * @param hits - `[{ id, reason, sentinel }]`，按注册顺序。
 * @returns 合成后的提示和是否允许照发。
 */
export function mergeStopReasons(hits) {
    const sentinel = hits.every(hit => hit.sentinel === true)
    const body = hits.length === 1
        ? [hits[0].reason]
        : hits.map((hit, index) => `${index + 1}. ${hit.reason}`)
    const tail = sentinel
        ? `处理完，原稿不用改的话，最后只写 ${STOP_SENTINEL}，原稿会原样发出；要改就写改好的整段回复，不带标记。`
        : `处理完要把给用户的回复完整重写一遍，不能只写 ${STOP_SENTINEL}${hits.length > 1 ? '（上面说可以照发的话这次不适用）' : ''}。`
    return {
        reason: [HEADER, ...body, `${tail}手机上只收到你最后写的那一段。这一轮每项检查只提醒一次。`].join('\n\n'),
        sentinel,
    }
}

/** 将调用方提供的策略复制并冻结，避免记录跟着配置变化。 */
function freezePolicy(value) {
    if (!value || typeof value !== 'object') throw new TypeError('policy() 必须交回 Policy')
    return Object.freeze({
        unresolvedReply: value.unresolvedReply,
        unresolvedPrefix: value.unresolvedPrefix,
        withheldNotice: value.withheldNotice,
    })
}

/**
 * 创建钩子分发器，并接入回复记录与未解决回复策略。
 * @param deps.logger - Host 日志（`warn`）：处理函数出错、超时，和轮末找不到计数时报一句。
 * @param deps.timeoutMs - 一个处理函数最多等多久。
 * @param deps.report - `report(kind, detail)`，报一条异常（核心的 `selfReport`）；不传时只写日志。
 * @param deps.now - 取当前时间（毫秒），用来算限频和钩子轮寿命；不传用 `Date.now`。
 * @param deps.replies - `replies` 核心接口，负责保存核对记录、定稿和归属。
 * @param deps.policy - 每次判定时交回当前 `Policy` 的函数。
 * @returns 钩子接口及核心装配使用的归属、寿命方法。
 */
export function createHooks({ logger, timeoutMs = HANDLER_TIMEOUT_MS, report, now = Date.now, replies, policy } = {}) {
    if (!replies) throw new TypeError('createHooks 必须提供 replies')
    if (typeof policy !== 'function') throw new TypeError('createHooks 必须提供 policy 函数')

    /** 时机 → 按登记先后排的处理函数（`{ id, handler, blocking }`）。 */
    const registry = new Map(HOOK_EVENTS.map(event => [event, []]))
    /** 钩子轮编号 → 该轮的待发正文、拦截和归属、结算状态。 */
    const turns = new Map()
    /** 报过的处理函数或执行方异常 → 上次报的时刻：一小时内不再报。 */
    const reported = new Map()

    function warn(text) {
        try {
            logger?.warn?.(text)
        } catch {
            // 日志本身出错：没有更后面的地方可报了。
        }
    }

    /**
     * 登记一个处理函数。
     * @param event - `HOOK_EVENTS` 之一。
     * @param handler - `handler(input)`，可以异步。
     * @param options.id - `turnEnd`、`turnSettled` 必填（非空字符串），一道核对两边用同一个；拦截类也必填；其余可不填。
     * @param options.blocking - 只有 `toolBefore` 认：`true` 是拦截类，出错或超时按拦下算；别的时机写了就抛错。
     * @returns 注销；调几次都行。
     */
    function on(event, handler, options = {}) {
        if (!HOOK_EVENTS.includes(event)) throw new TypeError(`不认识的钩子时机：${String(event)}`)
        if (typeof handler !== 'function') throw new TypeError(`钩子 ${event} 的处理函数要是函数`)
        // 别的时机写了 blocking（不论真假）都报错：免得以为拦生效了。
        const declared = options !== null && typeof options === 'object' && Object.hasOwn(options, 'blocking')
        if (declared && event !== 'toolBefore') throw new TypeError(`只有 toolBefore 认 blocking，钩子 ${event} 不认`)
        const blocking = declared && options.blocking === true
        const given = typeof options?.id === 'string' && options.id !== '' ? options.id : undefined
        if ((event === 'turnEnd' || event === 'turnSettled') && given === undefined) throw new TypeError(`钩子 ${event} 要给一个非空的 id`)
        if (blocking && given === undefined) throw new TypeError('钩子 toolBefore 登记成拦截类（blocking: true）时要给一个非空的 id：报出来时要能说清是哪一项')
        const list = registry.get(event)
        if (given !== undefined && list.some(item => item.id === given)) throw new Error(`钩子 ${event} 的 id 已经登记过：${given}`)
        const entry = { id: given, handler, blocking }
        list.push(entry)
        let off = false
        return () => {
            if (off) return
            off = true
            const index = list.indexOf(entry)
            if (index >= 0) list.splice(index, 1)
        }
    }

    /**
     * 若归属和结算都完成，删除钩子轮的内存状态。
     * @param turn - 钩子轮编号。
     * @param state - 该钩子轮的状态。
     */
    function cleanup(turn, state) {
        if (state.ownershipDone && state.settled) turns.delete(turn)
    }

    /** 标记钩子轮的归属已确定，并在可能时清理状态。 */
    function setOwnership(turn, state) {
        state.ownershipDone = true
        cleanup(turn, state)
    }

    /** 按会话核对并取回钩子轮状态。 */
    function find(sessionId, turn) {
        const state = turns.get(turn)
        return state?.sessionId === String(sessionId) ? state : undefined
    }

    /**
     * 为会话创建独立钩子轮，并通知 `replies` 开始记录。
     * @param sessionId - 所属会话编号。
     * @returns `ht-` 加 UUID 的钩子轮编号。
     */
    function beginTurn(sessionId) {
        const id = `ht-${randomUUID()}`
        const sid = String(sessionId)
        const at = now()
        const state = {
            sessionId: sid,
            at,
            draft: undefined,
            blocks: 0,
            blocked: new Set(),
            judged: new Set(),
            lastSentinel: false,
            lastRewriteRequired: false,
            ownershipDone: false,
            boundTurn: undefined,
            settled: false,
        }
        turns.set(id, state)
        replies.beginHook(sid, id)
        return id
    }

    /** 日志和异常里怎么称呼一项：第几项，有 id 的带上。 */
    function labelOf(entry, index) {
        return entry.id === undefined ? `第 ${index + 1} 项` : `第 ${index + 1} 项（${entry.id}）`
    }

    /**
     * 处理函数出错或超时时报 `core/hook-failed`。同一项（时机 + id，没 id 的按时机 + 第几项）一小时只报一次；
     * 报的一方自己出错就吞掉，只写一句日志，不影响钩子的结果。日志本身每次都写（在 `invoke` 里）。
     */
    function reportFailure(event, entry, index, failure, message) {
        if (typeof report !== 'function') return
        const key = `${event}\u0000${entry.id === undefined ? `#${index + 1}` : entry.id}`
        const at = now()
        const last = reported.get(key)
        if (last !== undefined && at - last < FAILURE_REPORT_INTERVAL_MS) return
        reported.set(key, at)
        try {
            report('core/hook-failed', {
                text: `钩子 ${event} 的${labelOf(entry, index)}${failure === 'timeout' ? '超时' : '出错'}（${clipText(message)}），${entry.blocking ? '按拦下算' : '当作没意见'}`,
                data: { event, id: entry.id ?? null, failure, blocking: entry.blocking === true },
            })
        } catch (error) {
            warn(`mind-framework: 报钩子出错时自己出错（${describeError(error)}）`)
        }
    }

    /** 执行方在调用核心或翻译工具时失败：工具前检查拒绝，其余时机照常继续。 */
    function failed(event, { sessionId, executor, stage, error, turn } = {}) {
        const message = describeError(error)
        // 按会话分开记：同一时机、同一阶段在不同会话出错各报一次。
        const key = `${event}\u0000${executor}\u0000${stage}\u0000${sessionId ?? ''}`
        const at = now()
        const last = reported.get(key)
        warn(`mind-framework: 钩子 ${event} 在执行方 ${executor} 的 ${stage} 阶段出错（${clipText(message)}）`)
        if (typeof report === 'function' && (last === undefined || at - last >= FAILURE_REPORT_INTERVAL_MS)) {
            reported.set(key, at)
            try {
                report('core/hook-failed', {
                    sessionId,
                    text: `钩子 ${event} 在执行方 ${executor} 的 ${stage} 阶段出错（${clipText(message)}）`,
                    // subject 和上面的限频键一致（带会话）：Watchdog 按它归并，不同会话各是一条。
                    data: { subject: `${event}/${executor}/${stage}/${sessionId ?? '-'}`, event, executor, stage, failure: 'outside' },
                })
            } catch (reportError) {
                warn(`mind-framework: 报钩子出错时自己出错（${describeError(reportError)}）`)
            }
        }
        if (event === 'turnEnd' && typeof turn === 'string') {
            Promise.resolve()
                .then(() => replies.recordCheck(String(sessionId), turn, {
                    kind: 'failed',
                    at,
                    event,
                    executor: String(executor ?? ''),
                    stage: String(stage ?? ''),
                    error: clipText(message),
                }))
                .catch(recordError => warn(`mind-framework: failed 记录写入失败（${describeError(recordError)}）`))
        }
        if (event !== 'toolBefore') return {}
        return { deny: `工具调用前的检查没跑成（${stage}），这次调用先拦下（不是规矩不许，是检查本身坏了；已经报给维护的人）。` }
    }

    /** 调一项处理函数，最多等 `timeoutMs`；抛错或超时都记一句日志、报一次，交回 `FAILED_ERROR` 或 `FAILED_TIMEOUT`。 */
    async function invoke(event, entry, index, input) {
        let timer
        try {
            const late = new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error(`超过 ${timeoutMs} 毫秒没结束`), { timeout: true })), timeoutMs)
                timer.unref?.()
            })
            return await Promise.race([Promise.resolve().then(() => entry.handler(input)), late])
        } catch (error) {
            const failure = error?.timeout ? 'timeout' : 'error'
            const message = describeError(error)
            warn(`mind-framework: 钩子 ${event} 的${labelOf(entry, index)}${failure === 'timeout' ? '超时' : '出错'}（${message}），${entry.blocking ? '按拦下算' : '当作没意见'}`)
            reportFailure(event, entry, index, failure, message)
            return failure === 'timeout' ? FAILED_TIMEOUT : FAILED_ERROR
        } finally {
            clearTimeout(timer)
        }
    }

    /** `turnStart`、`toolAfter`：各项交回的 `context` 按先后用空行连起来。 */
    async function gatherContext(event, snapshot, input) {
        const parts = []
        for (const [index, entry] of snapshot.entries()) {
            const value = await invoke(event, entry, index, input)
            const text = typeof value?.context === 'string' ? value.context.trim() : ''
            if (text) parts.push(text)
        }
        return parts.length ? { context: parts.join('\n\n') } : {}
    }

    /** `toolBefore`：第一个交回 `deny` 的生效，后面的不再调；拦截类出错或超时按拦下算。 */
    async function denyTool(snapshot, input) {
        for (const [index, entry] of snapshot.entries()) {
            const value = await invoke('toolBefore', entry, index, input)
            if (value?.failed === FAILED) {
                // 提醒类坏了照旧跳过；拦不清的放过去就等于没有这道检查。
                if (entry.blocking !== true) continue
                return {
                    deny: `程序检查“${entry.id}”${value.failure === 'timeout' ? '超时没结束' : '出错了'}，这次调用先拦下（不是规矩不许，是检查本身坏了；已经报给维护的人）。`,
                }
            }
            const reason = typeof value?.deny === 'string' ? value.deny.trim() : ''
            if (reason) return { deny: reason }
        }
        return {}
    }

    /**
     * 判定钩子轮末的核对结果；需要时拦下，最终定稿交给 `replies` 保存。
     * @param snapshot - 开始执行时登记项的快照。
     * @param input - 轮末输入，含会话、钩子轮编号和草稿。
     * @returns 拦截要求、定稿回复，或没拦过时的空对象。
     */
    async function judgeTurn(snapshot, input) {
        const sessionId = String(input.sessionId)
        let turn = typeof input.turn === 'string' && input.turn ? input.turn : undefined
        let state = turn === undefined ? undefined : find(sessionId, turn)
        if (!state) {
            warn(`mind-framework: 钩子 turnEnd 找不到这一轮（${turn ?? String(input.turn)}）的计数，按新的一轮处理`)
            if (!turn) turn = `ht-${randomUUID()}`
            state = {
                sessionId,
                at: now(),
                draft: undefined,
                blocks: 0,
                blocked: new Set(),
                judged: new Set(),
                lastSentinel: false,
                lastRewriteRequired: false,
                ownershipDone: false,
                settled: false,
            }
            turns.set(turn, state)
            replies.beginHook(sessionId, turn)
        }
        const draft = typeof input.draft === 'string' ? input.draft : ''
        const trimmed = draft.trim()
        const rewritten = trimmed !== '' && trimmed !== STOP_SENTINEL
        // 定稿只对同一候选幂等；相同正文、空稿或照发标记复用写入，不同新正文沿用本轮计数重新判。
        if (state.finalReply && (!rewritten || draft === state.finalDraft)) return { reply: { ...await state.finalReply } }
        if (state.draft === undefined) state.draft = draft
        else if (state.blocks > 0 && rewritten) state.draft = draft
        const policySnapshot = freezePolicy(policy())
        const blocked = [...state.blocked]
        const hits = []
        // 拦满了就只定稿：剩下没拦过的核对项也不再调，免得白跑一遍、白等超时。
        const judging = state.blocks < MAX_STOP_BLOCKS ? snapshot : []
        const candidate = state.blocks > 0 && !rewritten ? state.draft : draft
        for (const [index, entry] of judging.entries()) {
            if (state.blocked.has(entry.id)) continue
            state.judged.add(entry.id)
            const value = await invoke('turnEnd', entry, index, { ...input, draft: candidate, turn, blocked })
            const reason = typeof value?.reason === 'string' ? value.reason.trim() : ''
            if (reason) hits.push({ id: entry.id, reason, sentinel: value.sentinel === true, data: value.data ?? null })
        }
        // 异步处理函数等待期间，另一条通知可能已定稿；只有同一候选或空稿、照发标记复用它。
        if (state.finalReply && (!rewritten || draft === state.finalDraft)) return { reply: { ...await state.finalReply } }
        const markerOnly = !rewritten
        const rewriteRequired = state.blocks > 0 && state.lastRewriteRequired && markerOnly
        if (rewriteRequired && state.blocks < MAX_STOP_BLOCKS) {
            // 设计第 1 节“不许照发却只写了标记”：未拦满时，核心再拦一次要求完整重写。
            const hit = {
                id: 'core/rewrite-required',
                reason: '上一条要求的是重写，不能只写 `[照发]`；请把给用户的回复完整重写一遍。',
                sentinel: false,
                // 和核对项的命中同形：没有数据就是 null，交出去的 checks 不带空的 data 键。
                data: null,
            }
            hits.push(hit)
        }
        if (hits.length && state.blocks < MAX_STOP_BLOCKS) {
            const merged = mergeStopReasons(hits)
            const checkPolicy = freezePolicy(policy())
            await replies.recordCheck(sessionId, turn, {
                kind: 'block',
                at: now(),
                draft: state.draft,
                hits: hits.map(({ id, reason, sentinel, data }) => ({ id, reason, sentinel, data: data ?? null })),
                sentinel: merged.sentinel,
                reason: merged.reason,
                policy: checkPolicy,
            })
            for (const hit of hits) state.blocked.add(hit.id)
            state.blocks += 1
            // 定稿以后来的新候选被拦：这一轮回到未定稿，之后的标记、空稿按这次拦截判，不再复用旧定稿。
            state.finalReply = undefined
            state.finalDraft = undefined
            state.lastSentinel = merged.sentinel
            state.lastRewriteRequired = !merged.sentinel
            return {
                continue: merged.reason,
                sentinel: merged.sentinel,
                checks: hits.map(({ id, data }) => ({ id, ...(data === null ? {} : { data }) })),
            }
        }
        if (state.blocks === 0) {
            // 设计第 1 节“没拦过”：只记 pass，不定稿，回复仍由最后一段取法处理。
            await replies.recordCheck(sessionId, turn, { kind: 'pass', at: now(), draft, judged: [...state.judged] })
            return {}
        }
        let decision
        if (rewritten) {
            // 设计第 1 节“拦过，模型最后写了正文”：以新正文定稿为 revised。
            decision = {
                text: draft,
                disposition: 'revised',
                silent: classifyReply(draft).kind === 'silent',
                withheld: false,
                policy: policySnapshot,
            }
        } else if (state.lastSentinel) {
            // 设计第 1 节“拦过，只写标记或没写，最近一次允许照发”：以待发正文定稿为 pass。
            decision = {
                text: state.draft,
                disposition: 'pass',
                silent: classifyReply(state.draft).kind === 'silent',
                withheld: false,
                policy: policySnapshot,
            }
        } else {
            // 设计第 1 节“拦过，只写标记或没写，最近一次不许照发”：按策略定为 unresolved。
            decision = applyUnresolved(state.draft, policySnapshot)
            try {
                report?.('core/reply-unresolved', {
                    sessionId,
                    hookTurn: turn,
                    text: `会话 ${sessionId} 的钩子轮 ${turn} 回复核对仍未解决。`,
                    data: { sessionId, hookTurn: turn, checks: [...state.blocked] },
                })
            } catch (error) {
                warn(`mind-framework: 报 unresolved 时出错（${describeError(error)}）`)
            }
        }
        const reply = Object.freeze({
            text: decision.text,
            disposition: decision.disposition,
            silent: decision.silent,
            withheld: decision.withheld,
            ...(decision.withheld ? { notice: decision.policy.withheldNotice } : {}),
        })
        // 记下产出定稿的候选及 Promise：同一候选的重复通知要等这份记录写完。
        state.finalDraft = draft
        state.finalReply = replies.recordCheck(sessionId, turn, {
            kind: 'pass',
            at: now(),
            draft: state.draft,
            judged: [...state.judged],
        }, decision).then(() => reply)
        return { reply: { ...await state.finalReply } }
    }

    /**
     * 将本轮结算记录交给判过的处理项，完成后通知 `replies` 并更新钩子轮状态。
     * @param snapshot - 开始执行时登记项的快照。
     * @param input - 结算输入；其中 `record`（含 `disposition`）原样传给处理项。
     * @returns 结算完成后交回 `undefined`。
     */
    async function settleTurn(snapshot, input) {
        const turn = typeof input.turn === 'string' && input.turn ? input.turn : undefined
        const state = turn ? find(input.sessionId, turn) : undefined
        if (!state) {
            warn(`mind-framework: 钩子 turnSettled 找不到这一轮（${turn ?? String(input.turn)}）的计数，一项都不交`)
            return undefined
        }
        const waiting = []
        snapshot.forEach((entry, index) => {
            if (entry.id !== undefined && state.judged.has(entry.id)) {
                waiting.push(invoke('turnSettled', entry, index, input))
            }
        })
        await Promise.allSettled(waiting)
        await replies.markSettled(String(input.sessionId), turn)
        state.settled = true
        cleanup(turn, state)
        return undefined
    }

    /**
     * 在某个时机上跑一遍这个会话登记的处理函数。
     * @param event - `HOOK_EVENTS` 之一。
     * @param input - 各时机的输入，至少要带非空的 `sessionId`；`turnEnd`、`turnSettled` 另带 `turn`。
     */
    async function run(event, input) {
        try {
            if (!HOOK_EVENTS.includes(event)) throw new TypeError(`不认识的钩子时机：${String(event)}`)
            if (typeof input?.sessionId !== 'string' || !input.sessionId) throw new TypeError(`钩子 ${event} 的输入要有非空的 sessionId`)
            // 开始时取一份快照：调用中途有人登记或注销，不影响这一次。
            const snapshot = [...registry.get(event)]
            if (event === 'turnStart' || event === 'toolAfter') return await gatherContext(event, snapshot, input)
            if (event === 'toolBefore') return await denyTool(snapshot, input)
            if (event === 'turnEnd') return await judgeTurn(snapshot, input)
            return await settleTurn(snapshot, input)
        } catch (error) {
            return failed(event, {
                sessionId: input?.sessionId,
                executor: input?.executor ?? 'core',
                stage: 'run',
                error,
                turn: input?.turn,
            })
        }
    }

    /**
     * 将钩子轮绑定到 DSH 轮，并记下成功绑定的轮号和角色。
     * @param args - 与 `replies.bindTurn` 相同的参数。
     * @returns `replies.bindTurn` 的结果。
     */
    async function bindTurn(...args) {
        const result = await replies.bindTurn(...args)
        if (result?.bound) {
            const state = find(args[0], args[1])
            if (state) {
                state.boundTurn = args[2]?.turn
                state.boundRole = args[2]?.role
            }
        }
        return result
    }

    /**
     * 解除钩子轮与 DSH 轮的绑定，并将归属标为已确定。
     * @param args - 与 `replies.detachTurn` 相同的参数。
     * @returns `replies.detachTurn` 的结果。
     */
    async function detachTurn(...args) {
        const result = await replies.detachTurn(...args)
        const state = find(args[0], args[1])
        if (state && result !== null) setOwnership(args[1], state)
        return result
    }

    /**
     * 放弃钩子轮归属，并将归属标为已确定。
     * @param args - 与 `replies.abandonTurn` 相同的参数。
     * @returns `replies.abandonTurn` 的结果。
     */
    async function abandonTurn(...args) {
        const result = await replies.abandonTurn(...args)
        const state = find(args[0], args[1])
        if (state) setOwnership(args[1], state)
        return result
    }

    /**
     * 转交回复分段读写。
     * @param args - 与 `replies.segments` 相同的参数。
     * @returns `replies.segments` 的结果。
     */
    function segments(...args) {
        return replies.segments(...args)
    }

    /**
     * 标记绑定到指定 DSH 轮的钩子轮归属已结束。
     * @param sessionId - 会话编号。
     * @param turn - DSH 轮编号。
     */
    async function noteTurnEnd(sessionId, turn) {
        for (const [hookTurn, state] of turns) {
            if (state.sessionId === String(sessionId) && state.boundTurn === turn) {
                setOwnership(hookTurn, state)
            }
        }
    }

    /** 超过 24 小时仍未归属或未结算的钩子轮分别报告，然后清理状态。 */
    function sweep() {
        const cutoff = now() - TURN_TTL_MS
        for (const [turn, state] of turns) {
            if (state.at >= cutoff) continue
            if (!state.ownershipDone) {
                try {
                    report?.('core/reply-turn-unbound', {
                        sessionId: state.sessionId,
                        hookTurn: turn,
                        text: `钩子轮 ${turn} 超过 24 小时仍未确定归属。`,
                    })
                } catch {}
            }
            if (!state.settled) {
                try {
                    report?.('core/hook-settle-missing', {
                        sessionId: state.sessionId,
                        hookTurn: turn,
                        text: `钩子轮 ${turn} 超过 24 小时仍未完成审核结算。`,
                    })
                } catch {}
            }
            turns.delete(turn)
        }
    }

    return Object.freeze({ on, run, failed, beginTurn, bindTurn, detachTurn, abandonTurn, segments, noteTurnEnd, sweep, SENTINEL: STOP_SENTINEL })
}
