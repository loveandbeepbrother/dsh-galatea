/**
 * 原生执行方的钩子：把上游的四个扩展点和 `session/event` 翻成 `core.hooks` 的调用。
 *
 * - `turnStart`：`agent/pre-step` 里调（排在核心认输入、盖出处之后），这一步有新的提问才调；
 * - `beforeTool`、`afterTool`：`tools/pre-execute`、`tools/post-execute`；
 * - `turnStopping`：`agent/turn-stopping`，交 `turnEnd` 判，命中时用 `continueWith` 把要求交给模型；
 * - `onSessionEvent`：`session/event` 的 `turn/end`，把这一轮的记录交 `turnSettled`。
 *
 * 只管执行方是原生的会话：别的执行方也走上游的 Agent 循环，会触发同样的扩展点，不能再调一遍。
 * 子代理的会话只调 `toolBefore`、`toolAfter`，输入带 `subagent: true`。
 * 处理函数不把错误抛给上游：钩子调用外围失败交给核心统一报告；工具调用翻译失败时按拒绝处理。
 * `nativeRecord` 是纯函数，把日志与核心定稿算成交给 `turnSettled` 的记录。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/native-hooks
 */

import { describeError } from '../executor/errors.js'
import { HOOK_MESSAGE_SOURCE, STOP_SENTINEL } from './hooks.js'
import { cwdOf, resultOf, toolOf } from './native-tools.js'

/**
 * turnStart、toolAfter 交回的提示放进去时用的来源：程序放进来的上下文，和拦下的要求
 * （`HOOK_MESSAGE_SOURCE`）分开，回复取法不把它当成拦下。
 */
export const HOOK_CONTEXT_SOURCE = 'mind-framework-hook-context'

/** 原生里执行方自己开的一轮：子代理做完、后台命令结束的通知（上游消息的 `source.kind`）。 */
export const SELF_SOURCES = Object.freeze(['subagent-settled', 'tool-jobs'])

/** 工具结果的文字：`content` 里的文字块按换行连（只用来数字数、找编号）。 */
function resultTextOf(message) {
    const content = Array.isArray(message?.content) ? message.content : []
    return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

/**
 * 工具结果里看得出的经历、记忆、便签、文档编号（只记编号，不记正文）。
 * 和 `agent-sdk/stopcheck.js` 的 `refsIn` 同一份，两处要一起改。
 */
function refsIn(text) {
    const found = String(text ?? '').match(/\b(?:dsh|cc|doc|mem|note|memory)[-:][A-Za-z0-9][A-Za-z0-9:._\-]{3,}/g) ?? []
    return [...new Set(found.map(ref => ref.replace(/[.:]+$/, '')))].slice(0, 40)
}

/** 助手消息里工具调用的参数是 JSON 字符串：解不开就交原串。 */
function inputOf(raw) {
    if (typeof raw !== 'string') return raw
    try {
        return JSON.parse(raw)
    } catch {
        return raw
    }
}

const emptyPhase = () => ({ requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })

/** 把一条模型回复的用量累加进一个阶段。 */
function addUsage(phase, usage) {
    phase.requests += 1
    phase.inputTokens += usage.inputTokens ?? 0
    phase.outputTokens += usage.outputTokens ?? 0
    phase.cacheReadTokens += usage.cacheReadTokens ?? 0
    phase.cacheWriteTokens += usage.cacheWriteTokens ?? 0
}

/** 这一轮的 `turn/end` 事件。 */
function endOf(events, turn) {
    return events.find(event => event?.type === 'turn/end' && event.data?.turn === turn)
}

/** 这一轮最后一条未中断的模型消息，以及原样拼接的文字和步号。 */
function lastModelMessage(events, turn) {
    const message = [...events].reverse().find(event => event?.type === 'assistant/message'
        && event.data?.turn === turn && event.data?.interrupted !== true)
    if (!message) return { text: '', step: undefined }
    const content = Array.isArray(message.data?.message?.content) ? message.data.message.content : []
    return {
        text: content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join(''),
        step: message.data?.step,
    }
}

/** 核对拦下时经 `agent.steer` 交进去的那条消息（来源 `HOOK_MESSAGE_SOURCE`）。 */
function isHookMessage(event) {
    return event?.type === 'user/message' && event.data?.source?.kind === HOOK_MESSAGE_SOURCE
}

/** 这次拦下以后模型写的文字定 outcome：照发标记、空、和草稿一样、改过。 */
function outcomeOf(block, after) {
    const text = typeof after === 'string' ? after : ''
    const trimmed = text.trim()
    if (trimmed === STOP_SENTINEL) return 'pass'
    if (trimmed === '') return 'empty'
    return text === block.draft ? 'same' : 'revised'
}

/**
 * 拦下以后调的工具：这一轮第一次拦下（第一条模型回复之后第一条 `HOOK_MESSAGE_SOURCE` 的 `user/message`）以后的
 * `assistant/message` 内容里 `type === 'tool-call'` 的块，结果按调用编号找这一轮的 `tool/result`。
 * @param events - 会话的日志事件。
 * @param turn - 第几轮。
 */
function toolCallsOf(events, turn) {
    const end = endOf(events, turn)
    const found = []
    let blocks = 0
    let seen = false
    for (const event of events) {
        if (event?.type === 'assistant/message' && event.data?.turn === turn && event.data.interrupted !== true) {
            seen = true
            if (blocks > 0) {
                for (const block of event.data.message?.content ?? []) {
                    if (block?.type !== 'tool-call') continue
                    const name = String(block.name ?? '?')
                    found.push({
                        block: blocks,
                        at: event.time,
                        id: block.id,
                        // 和 Agent SDK 执行方的记法一样（adapter.js 的 afterStopBlock）：MCP 工具去掉服务器前缀，参数压成最多 500 字的 JSON。
                        name: name.startsWith('mcp__') ? name.split('__').slice(2).join('__') || name : name,
                        input: JSON.stringify(inputOf(block.arguments) ?? {}).slice(0, 500),
                    })
                }
            }
        } else if (seen && isHookMessage(event)) {
            blocks += 1
        }
        if (event === end) break
    }
    return found.map((call) => {
        const result = events.find(event => event?.type === 'tool/result' && event.data?.turn === turn && event.data?.message?.toolCallId === call.id)
        const text = resultTextOf(result?.data?.message)
        return {
            block: call.block,
            at: call.at,
            id: call.id,
            name: call.name,
            input: call.input,
            refs: refsIn(text),
            resultChars: text.length,
            isError: result?.data?.message?.isError === true,
        }
    })
}

/** 这一轮各条模型回复的用量：第一次拦下之前算草稿阶段，之后算核对阶段；另算上下文用量。 */
function usageOf(events, turn) {
    const end = endOf(events, turn)
    const draft = emptyPhase()
    const check = emptyPhase()
    let blocks = 0
    let seen = false
    let contextTokens = null
    for (const event of events) {
        if (event?.type === 'assistant/message' && event.data?.turn === turn) {
            if (event.data.interrupted !== true) seen = true
            const usage = event.data.usage
            if (usage !== null && typeof usage === 'object') {
                addUsage(blocks > 0 ? check : draft, usage)
                contextTokens = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
            }
        } else if (seen && isHookMessage(event)) {
            blocks += 1
        }
        if (event === end) break
    }
    return { phases: { draft, check }, contextTokens }
}

/**
 * 一轮结束时交给 `turnSettled` 的记录，由日志现算（纯函数）。
 *
 * 字段和 Agent SDK 执行方的 `settleStop` 一致：`{ sessionId, origin, ok, error, endedAt, durationMs,
 * blocks: [{ at, draft, checks, sentinel, reason, outcome }], toolCalls: [{ block, at, name, input, refs,
 * resultChars, isError }], final, outcome, usage: { draft, check } | null, contextTokens }`。
 * `disposition` 是核心定稿的处置；`final` 是核心定稿文字，没有定稿时取最后一步模型原文。
 * 每次拦下的 `outcome`：`pass`（照发）、`empty`（没写字）、`same`（与草稿相同）、`revised`（改写）；不推断标记是否允许。
 *
 * @param options.sessionId - 会话编号。
 * @param options.state - `turnStopping` 记下的 `{ origin, blocks }`。
 * @param options.events - 这个会话的日志事件。
 * @param options.turn - 这一轮的编号。
 * @param options.end - 这一轮的 `turn/end` 事件。
 */
export function nativeRecord({ sessionId, state, events, turn, end }) {
    const last = lastModelMessage(events, turn)
    const reply = state.reply
    const list = Array.isArray(state.blocks) ? state.blocks : []
    const reason = end?.data?.reason ?? {}
    const ok = reason.kind === 'completed' || reason.kind === 'max-tokens'
    const blocks = list.map((block, index) => {
        const after = index + 1 < list.length ? list[index + 1].draft : last.text
        return {
            at: block.at,
            draft: block.draft,
            checks: block.checks ?? [],
            sentinel: block.sentinel === true,
            reason: block.reason,
            outcome: outcomeOf(block, after),
        }
    })
    const lastBlock = blocks.at(-1)
    const endedAt = end?.time
    const usage = usageOf(events, turn)
    return {
        sessionId,
        origin: state.origin,
        ok,
        error: ok ? null : (reason.error?.message != null ? describeError(reason.error) : reason.kind ?? null),
        endedAt,
        durationMs: lastBlock === undefined ? 0 : endedAt - list[0].at,
        blocks,
        toolCalls: toolCallsOf(events, turn),
        disposition: reply?.disposition ?? null,
        final: reply?.text ?? last.text,
        outcome: lastBlock?.outcome ?? 'none',
        usage: lastBlock === undefined ? null : usage.phases,
        contextTokens: usage.contextTokens,
    }
}

/**
 * @param deps.hooks - `{ run, beginTurn, SENTINEL }`（框架核心的 `core.hooks`）。
 * @param deps.isNative - 会话编号 → 这个会话的执行方是不是原生（可以异步）；不是的一律放行、不调 `core.hooks`。
 *   交回 `undefined` 或抛错算认不出：工具调用前按拒（经 `core.hooks.failed`），别的时机跳过。
 * @param deps.roleOf - 会话编号 → 会话角色；`'subagent'` 的会话只调 `toolBefore`、`toolAfter`。
 * @param deps.original - 一条消息 → 去掉来源标注的原文（字符串；核心的 `provenance.original` 交回内容块时按文字块连）。
 * @param deps.readEvents - 会话编号 → 这个会话的日志事件（异步）。
 * @param deps.workingDirectoryOf - 会话 → 工作目录（字符串或 null）。
 * @param deps.mcpIdentityOf - 上游 MCP 工具名 → `{ server, tool }`，按核心声明认。
 * @param deps.createMessage - 造一条用户消息（上游的 `createUserMessage`）。
 * @param deps.logger - Host 日志（`warn`）。
 * @param deps.onTurnEnd - 可选：每一轮结束（`turn/end`，不论有没有走到 turn-stopping、是不是原生）都调 `(sessionId, kind)`，
 *   核心接额度闸门的 `turnFinished`（闸门只认自己记过开始的轮，别的会话调了也不动）。
 * @returns `{ turnStart, beforeTool, afterTool, turnStopping, onSessionEvent }`。
 */
export function createNativeHooks(deps) {
    /** 会话 → `{ turn, origin }`：这一轮第 1 步的 origin，`turnStopping` 组记录时用。 */
    const origins = new Map()
    /** 会话 → `{ dshTurn, hookTurn, origin, blocks }`：这个会话在这一轮的状况。 */
    const turns = new Map()

    function warn(what) {
        try {
            deps.logger?.warn?.(`mind-framework: 原生钩子：${what}`)
        } catch {
            // 日志本身出错：没有更后面的地方可报了。
        }
    }

    function sessionIdOf(agent) {
        const id = agent?.session?.id
        return id === undefined || id === null ? null : String(id)
    }

    /** 核心的 `executors.executorOf` 是异步的，这里一律 await。交回 `'native'`、`'other'` 或 `{ unknown: error }`。 */
    async function ownerOf(sessionId) {
        try {
            const value = await deps.isNative(sessionId)
            if (value === true) return 'native'
            if (value === false) return 'other'
            return { unknown: new Error('认不出这个会话的执行方') }
        } catch (error) {
            return { unknown: error }
        }
    }
    /** 工具调用前以外的时机：认不出就跳过（核心认不出执行方时自己报 `core/executor-unknown`）。 */
    async function isNative(sessionId) {
        return (await ownerOf(sessionId)) === 'native'
    }

    function isSubagent(sessionId) {
        try {
            return deps.roleOf(sessionId) === 'subagent'
        } catch (error) {
            warn(`取会话 ${sessionId} 的角色没成（${describeError(error)}）`)
            return false
        }
    }

    /** 调核心钩子的一个时机；出错交给核心统一报告和处置。 */
    async function runHooks(event, input) {
        try {
            return (await deps.hooks.run(event, input)) ?? {}
        } catch (error) {
            return deps.hooks.failed(event, { sessionId: input?.sessionId, executor: 'native', stage: 'adapter', error })
        }
    }

    function contextOf(value) {
        return typeof value?.context === 'string' && value.context.trim() !== '' ? value.context : null
    }

    /** 程序放进来的上下文消息；`source.kind` 写清楚是哪一种，回复取法按它分。 */
    function notice(text, kind) {
        return deps.createMessage({ content: [{ type: 'text', text }], source: { kind, form: 'notice' } })
    }

    /** 一条提问的原文：核心的 `provenance.original` 交回去掉标注的内容块，这里取文字。 */
    function originalText(message) {
        const value = deps.original(message)
        if (typeof value === 'string') return value
        return (Array.isArray(value) ? value : [])
            .filter(block => block?.type === 'text' && typeof block.text === 'string')
            .map(block => block.text)
            .join('\n')
    }

    /**
     * 一轮开始：有新的提问时交 `turnStart`。交回的 `context` 作为一条上下文消息放在这一步的消息后面。
     * @param payload - 上游 `agent/pre-step` 的 `{ agent, step, turn }`。
     * @param messages - 这一步的新消息（已盖出处、分好类，`source.intent` 是 `prompt` 或 `context`）。
     */
    async function turnStart(payload, messages) {
        const sessionId = sessionIdOf(payload?.agent)
        if (sessionId === null || !(await isNative(sessionId)) || isSubagent(sessionId)) return null
        const prompts = (Array.isArray(messages) ? messages : []).filter(message => message?.source?.intent === 'prompt')
        if (prompts.length === 0) return null
        const step = typeof payload.step === 'number' ? payload.step : 1
        const origin = step > 1
            ? 'steer'
            : prompts.every(message => SELF_SOURCES.includes(message?.source?.kind)) ? 'self' : 'request'
        if (step === 1) origins.set(sessionId, { turn: payload.turn, origin })
        let prompt
        try {
            prompt = prompts.map(originalText).join('\n\n')
        } catch (error) {
            deps.hooks.failed('turnStart', { sessionId, executor: 'native', stage: 'read', error })
            return null
        }
        const result = await runHooks('turnStart', { sessionId, executor: 'native', prompt, origin, turn: payload.turn, messages: origin === 'self' ? [] : prompts })
        const context = contextOf(result)
        if (context === null) return null
        try {
            return notice(context, HOOK_CONTEXT_SOURCE)
        } catch (error) {
            deps.hooks.failed('turnStart', { sessionId, executor: 'native', stage: 'context', error })
            return null
        }
    }

    /**
     * 工具调用之前：交 `toolBefore`，交回 `deny` 时以 `{ kind: 'deny', reason }` 拒掉这次调用。
     * @param exec - 上游 `tools/pre-execute` 的调用。
     * @param next - 上游的放行：交回 `{ kind: 'allow' }`。
     */
    async function beforeTool(exec, next) {
        const sessionId = sessionIdOf(exec?.agent)
        if (sessionId === null) return next()
        const owner = await ownerOf(sessionId)
        if (owner === 'other') return next()
        if (owner !== 'native') return { kind: 'deny', reason: deps.hooks.failed('toolBefore', { sessionId, executor: 'native', stage: 'owner', error: owner.unknown }).deny }
        let call = null
        try {
            const home = deps.workingDirectoryOf(exec.agent.session)
            const tool = toolOf(exec, { cwd: home, mcpIdentityOf: deps.mcpIdentityOf })
            if (tool !== null) call = { tool, cwd: cwdOf(exec, { cwd: home }) }
        } catch (error) {
            return { kind: 'deny', reason: deps.hooks.failed('toolBefore', { sessionId, executor: 'native', stage: 'translate', error }).deny }
        }
        if (call === null) return next()
        const result = await runHooks('toolBefore', { sessionId, executor: 'native', tool: call.tool, cwd: call.cwd, subagent: isSubagent(sessionId) })
        const deny = typeof result?.deny === 'string' ? result.deny : ''
        return deny === '' ? next() : { kind: 'deny', reason: deny }
    }

    /**
     * 工具调用之后：交 `toolAfter`，交回的 `context` 放进这次结果的 `additionalContexts`（排在原有的前面）。
     * @param exec - 上游 `tools/post-execute` 的调用。
     * @param result - 这次调用的结果（`{ isError, value, error?, content }`）。
     * @param next - 上游的接受：交回 `{ kind: 'accept', ... }`。
     */
    async function afterTool(exec, result, next) {
        const sessionId = sessionIdOf(exec?.agent)
        if (sessionId === null || !(await isNative(sessionId))) return next()
        let call = null
        try {
            const home = deps.workingDirectoryOf(exec.agent.session)
            const tool = toolOf(exec, { cwd: home, mcpIdentityOf: deps.mcpIdentityOf })
            if (tool !== null) call = { tool, cwd: cwdOf(exec, { cwd: home }), result: resultOf(exec, result) }
        } catch (error) {
            deps.hooks.failed('toolAfter', { sessionId, executor: 'native', stage: 'translate', error })
        }
        let context = null
        if (call !== null) {
            const value = await runHooks('toolAfter', {
                sessionId, executor: 'native', tool: call.tool, cwd: call.cwd, subagent: isSubagent(sessionId), result: call.result,
            })
            context = contextOf(value)
        }
        const downstream = await next()
        if (context === null) return downstream
        try {
            return { ...downstream, additionalContexts: [notice(context, HOOK_CONTEXT_SOURCE), ...(downstream?.additionalContexts ?? [])] }
        } catch (error) {
            deps.hooks.failed('toolAfter', { sessionId, executor: 'native', stage: 'context', error })
            return downstream
        }
    }

    /**
     * 一轮要结束了：交 `turnEnd` 判。交回 `continue` 时，用 `continueWith` 把要求作为一条消息交给模型，
     * 模型在同一轮里接着做。
     * @param payload - 上游 `agent/turn-stopping` 的 `{ agent, turn, signal, continueWith }`。
     */
    async function turnStopping(payload) {
        const agent = payload?.agent
        const sessionId = sessionIdOf(agent)
        const turn = payload?.turn
        if (sessionId === null || !(await isNative(sessionId)) || isSubagent(sessionId)) return
        let state = turns.get(sessionId)
        if (state === undefined || state.dshTurn !== turn) {
            let hookTurn
            try {
                hookTurn = deps.hooks.beginTurn(sessionId)
            } catch (error) {
                deps.hooks.failed('turnEnd', { sessionId, executor: 'native', stage: 'begin', error })
                return
            }
            state = { dshTurn: turn, hookTurn, origin: originOf(sessionId, turn), blocks: [], reply: null }
            turns.set(sessionId, state)
            try {
                await deps.hooks.bindTurn(sessionId, hookTurn, { role: 'answer', turn })
            } catch (error) {
                deps.hooks.failed('turnEnd', { sessionId, executor: 'native', stage: 'bind', error, turn: hookTurn })
            }
        }
        let draft
        let draftStep
        try {
            const last = lastModelMessage(await deps.readEvents(sessionId), turn)
            draft = last.text
            draftStep = last.step
        } catch (error) {
            deps.hooks.failed('turnEnd', { sessionId, executor: 'native', stage: 'read', error })
            return
        }
        const sentinelStep = state.blocks.length > 0 && draft.trim() === deps.hooks.SENTINEL
        if (sentinelStep) {
            try {
                await deps.hooks.segments(sessionId, { turn, step: draftStep, pieces: [{ piece: null, role: 'sentinel', hookTurn: state.hookTurn }] })
            } catch (error) {
                deps.hooks.failed('turnEnd', { sessionId, executor: 'native', stage: 'segments', error, turn: state.hookTurn })
            }
        }
        const result = await runHooks('turnEnd', { sessionId, executor: 'native', turn: state.hookTurn, draft, origin: state.origin })
        const requirement = typeof result?.continue === 'string' ? result.continue : ''
        if (requirement === '') {
            if (result?.reply) state.reply = result.reply
            return
        }
        // 判的时候用户停下了这一轮：不交要求、不记拦下。
        if (payload?.signal?.aborted === true) return
        try {
            await deps.hooks.segments(sessionId, { turn, step: draftStep, pieces: [{ piece: null, role: 'draft', hookTurn: state.hookTurn }] })
        } catch (error) {
            deps.hooks.failed('turnEnd', { sessionId, executor: 'native', stage: 'segments', error, turn: state.hookTurn })
        }
        // 又被拦了：之前交回的定稿不再是这一轮的结果。
        state.reply = null
        state.blocks.push({
            at: Date.now(),
            step: draftStep,
            draft,
            checks: Array.isArray(result.checks) ? result.checks : [],
            sentinel: result.sentinel === true,
            reason: requirement,
        })
        try {
            const message = notice(requirement, HOOK_MESSAGE_SOURCE)
            if (typeof payload.continueWith === 'function') payload.continueWith(message)
            else await agent.steer(message)
        } catch (error) {
            deps.hooks.failed('turnEnd', { sessionId, executor: 'native', stage: 'steer', error })
        }
    }

    /**
     * 会话事件：这一轮的 `turn/end` 落进日志以后，把整轮的记录交 `turnSettled`。
     * @param session - 上游派发事件时的会话。
     * @param event - 会话事件。
     */
    function onSessionEvent(session, event) {
        if (event?.type !== 'turn/end') return
        const sessionId = session?.id === undefined || session?.id === null ? null : String(session.id)
        // 每一轮结束都交（额度闸门的 turnFinished）：出错结束的轮走不到 turn-stopping、没有下面的状态，闸门照样要知道它结束了。
        if (sessionId !== null) {
            try {
                deps.onTurnEnd?.(sessionId, event.data?.reason?.kind)
            } catch (error) {
                warn(`turnFinished 没交成（${describeError(error)}）`)
            }
        }
        const state = sessionId === null ? undefined : turns.get(sessionId)
        if (state === undefined || state.dshTurn !== event.data?.turn) return
        // 同一轮不交两次：先删掉状态，再读日志。
        turns.delete(sessionId)
        settle(sessionId, state, event).catch(error => deps.hooks.failed('turnSettled', { sessionId, executor: 'native', stage: 'settle', error }))
    }

    /** 读日志、算记录、交 `turnSettled`；读不出日志时由调用方记日志。 */
    async function settle(sessionId, state, end) {
        const events = await deps.readEvents(sessionId)
        const record = nativeRecord({ sessionId, state, events, turn: end.data.turn, end })
        await runHooks('turnSettled', { sessionId, executor: 'native', turn: state.hookTurn, record })
    }

    /** 这一轮第 1 步的 origin；没记到、或记的是别的轮时按 request。 */
    function originOf(sessionId, turn) {
        const recorded = origins.get(sessionId)
        if (recorded === undefined) return 'request'
        if (recorded.turn !== undefined && turn !== undefined && recorded.turn !== turn) return 'request'
        return recorded.origin === 'self' ? 'self' : 'request'
    }

    return Object.freeze({ turnStart, beforeTool, afterTool, turnStopping, onSessionEvent })
}
