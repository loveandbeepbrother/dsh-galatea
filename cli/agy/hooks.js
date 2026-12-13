/**
 * agy 的钩子翻成框架核心 `core.hooks` 的调用，再把交回的结果翻成 agy 要的格式。
 *
 * 这个执行方用 `--dangerously-skip-permissions` 跑 agy，模型调工具时拦不拦全靠这里：`PreToolUse` 每次都要给
 * agy 一个明确的 allow 或 deny，翻错一处 guards 就漏一处。每一轮建一个（`createTurnHooks`），存这一轮的拦下记录、
 * 用量和还没交出去的上下文，轮末把记录交给 `turnSettled`。
 *
 * **`toolAfter`**：主对话由事件流的 `toolDone` 驱动，从结束事件取工具结果。子智能体自己的步由
 * `PostToolUse` 驱动。主对话通过 `PreToolUse` 放行、`PostToolUse` 完成来追踪进行中的工具步。
 *
 * **`PreInvocation`、`Stop` 先等读取者**：先读完管道里已有的事件，并等正在执行的 `toolAfter` 返回。
 * agy 按步号输出事件，后台工具步会压住后续事件。主对话还有已放行且未结束的工具步时，`PreInvocation`
 * 可以继续调模型，避免空等 10 秒。`Stop(fullyIdle: true)` 仍等读取者的活跃工具步归零。
 * 等待上限为 `waitMs`（默认 10 秒），超时报告 `cli/hook-wait` 后继续。
 *
 * **`fullyIdle`**：只有 `true` 才是这一轮的结尾。还有子智能体、或者转到后台的命令没完时 agy 交 `false`，那不算
 * 结尾：有插话就继续，无插话时 agy 等后台任务回调。主对话先交插话，再在真正收尾时调用 `turnEnd`。
 *
 * **照发标记与定稿**：`mapText` 原样交出模型写的文字，只记下每段（带适配器起的 `tag`）的身份：`stop` 拦下时
 * 把这次判的那段标成草稿，拦下以后只写了照发标记的那段标成 `sentinel`，其余是 `answer`。执行方不换稿、
 * 不补草稿；这一轮的最终回复由核心在 `turnEnd` 里定，桌面上要看的定稿由适配器在成功收尾时另外追加一段。
 *
 * 主对话和子智能体存的状态按对话编号分开：主对话是事件流第一条 `init` 里的编号，钩子输入的 `conversationId`
 * 不是它就是子智能体。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/agy/hooks
 */

import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { agyTool, executorDenial } from './tools.js'

/** 路径 `candidate` 是否严格位于 `root` 之下（不含 `root` 本身，Windows 忽略盘符和目录大小写）。 */
function isInsideDir(candidate, root, platform = process.platform) {
    const a = platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate)
    const b = platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
    const rel = relative(b, a)
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** 用真实路径复核，阻止链接指向授权目录外。 */
async function isInsideAnyRoot(target, cwd, roots, platform, { canonicalRoots = false } = {}) {
    if (typeof target !== 'string' || target === '') return false
    if (!isAbsolute(target) && (typeof cwd !== 'string' || cwd === '')) return false
    const candidate = isAbsolute(target) ? target : `${cwd}${sep}${target}`
    const matchedRoots = roots.filter(root => isInsideDir(candidate, root, platform))
    if (matchedRoots.length === 0) return false
    const realTarget = await realpath(candidate).catch(() => null)
    if (realTarget === null) return false
    for (const root of matchedRoots) {
        const realRoot = await realpath(root).catch(() => null)
        if (realRoot === null || (canonicalRoots && realRoot !== root)) continue
        if (isInsideDir(realTarget, realRoot, platform)) return true
    }
    return false
}

/** 图片授权只匹配真实文件的完整路径。 */
async function isAllowedExactFile(target, cwd, allowedPaths, platform = process.platform) {
    if (allowedPaths.size === 0 || typeof target !== 'string' || target === '') return false
    if (!isAbsolute(target) && (typeof cwd !== 'string' || cwd === '')) return false
    const candidate = isAbsolute(target) ? target : `${cwd}${sep}${target}`
    const canonical = await realpath(candidate).catch(() => null)
    if (canonical === null) return false
    const matches = platform === 'win32'
        ? [...allowedPaths].some(path => path.toLowerCase() === canonical.toLowerCase())
        : allowedPaths.has(canonical)
    return matches && await stat(canonical).then(info => info.isFile(), () => false)
}

/**
 * 放行本会话自己的 agy 运行期只读缓存：
 * - `<home>/.gemini/antigravity-cli/mcp`（lazy MCP 工具 schema，不含令牌；`mcp_config.json` 在 `.gemini/config/` 不在此列）
 * - `<home>/.gemini/antigravity-cli/brain`（本会话自己的大输出落盘 `steps/.../output.txt` 与轨迹日志）
 * 用 realpath 复核，阻止目录穿越和符号链接/联接点逃逸。
 */
function isOwnRuntimeRead(target, cwd, home, platform) {
    if (typeof home !== 'string' || home === '') return false
    return isInsideAnyRoot(target, cwd, [
        join(home, '.gemini', 'antigravity-cli', 'mcp'),
        join(home, '.gemini', 'antigravity-cli', 'brain'),
    ], platform)
}

/** 等读取者的默认上限：核心给每个处理函数的时限。 */
const DEFAULT_WAIT_MS = 10_000

/** 等读取者时两次查看之间隔多久。 */
const POLL_MS = 20

/** `toolCall` 里连工具名都没有时的拒绝理由。 */
const UNREADABLE_DENIAL = '看不懂这次工具调用，先不执行。'

/** 对照表里没有的工具：拒掉。它带不带路径、读写什么都看不出来，放过去 guards 和会话收窄策略就管不到它。 */
const UNKNOWN_DENIAL = name => `DSH 还不认识工具 ${name}，这次先不执行；读文件用 read_file，写文件用 write_file、edit_file，跑命令用 run_command。`

/** 用量字段：缺了、不是数或不是正数都按 0。 */
function tokenCount(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 一个阶段的用量。agy 不报缓存写，`cacheWriteTokens` 一律 0。 */
function emptyPhase() {
    return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/** 拦下记录的拷贝：`hooks.blocks` 交出去的，带执行方自己用的 `atStepIndex`、`textsAfter`。 */
function copyBlock(block) {
    return { ...block, checks: Array.isArray(block.checks) ? [...block.checks] : block.checks }
}

/** 拦下记录交给 `turnSettled` 的那一份：去掉 `atStepIndex`、`textsAfter` 这两个执行方自己用的。 */
function publicBlock(block) {
    const { atStepIndex, textsAfter, ...rest } = block
    return Array.isArray(rest.checks) ? { ...rest, checks: [...rest.checks] } : rest
}

/** 工具结果的文字：`output` 优先，出错时取 `error`，都没有是空串（agy 给的只有字符串）。 */
function resultTextOf(step) {
    const text = step?.output ?? step?.error ?? ''
    return typeof text === 'string' ? text : ''
}

/** 等一会儿。 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

/** 拒绝这次工具调用。 */
function deny(reason) {
    return { decision: 'deny', reason }
}

/**
 * 建这一轮的钩子。
 *
 * 只记录输出段身份、把模型原文交回，不换稿、不补草稿。最终回复由核心定稿；桌面显示用的定稿段由适配器
 * 在成功收尾时追加。
 *
 * @param deps.sessionId - DSH 会话编号。
 * @param deps.turn - 核心 `core.hooks.beginTurn(sessionId)` 给的这一轮的编号。
 * @param deps.cwd - 会话的工作目录：钩子输入没带 `cwd` 时用它。
 * @param deps.origin - 这一轮的出处（`'request'`）。
 * @param deps.run - 核心的 `core.hooks.run`。
 * @param deps.reader - 这一轮的事件读取者（`cli/agy/events.js`）：只用 `snapshot()`。
 * @param deps.drained - 交回一个 Promise，读取者把管道里此刻已有的行都读完时兑现。
 * @param deps.onUnknownTool - 第一次见到不认识的工具名时调（执行方报 `cli/unknown-tool`）。
 * @param deps.report - 经核心报告出口报异常（含子代理写入拒绝）。
 * @param deps.subagentAllowed - 核心的工具查询，按框架登记的工具名判断。
 * @param deps.subagentWriteDenied - 执行方实例持有的首次拒绝去重集合，跨轮共享。
 * @param deps.allowedSkillRoots - 本轮授权的真实 skill 目录列表，或返回该列表的函数。
 * @param deps.allowedImagePaths - 返回本会话本轮可读的图片附件真实路径集合。
 * @param deps.failed - 核心的 `core.hooks.failed`，统一报告钩子外围异常。
 * @param deps.sentinel - 照发标记；这里只标记段身份，不改写原文或判断是否允许照发。
 * @param deps.waitMs - 等读取者的上限，默认 10 秒。
 * @param deps.now - 取当前时间，默认 `Date.now`。
 */
export function createTurnHooks(deps) {
    const sessionId = deps.sessionId
    const turn = deps.turn
    const origin = deps.origin ?? 'request'
    const sentinel = deps.sentinel
    const waitMs = typeof deps.waitMs === 'number' && Number.isFinite(deps.waitMs) && deps.waitMs >= 0 ? deps.waitMs : DEFAULT_WAIT_MS
    const now = typeof deps.now === 'function' ? deps.now : Date.now

    /** 这一轮的拦下记录，按先后：`{ at, atStepIndex, draft, checks, sentinel, reason, outcome, textsAfter }`。 */
    const blocks = []
    /** 输出段的身份及其步号；tag 由适配器提供。 */
    const pieces = new Map()
    /** 最近一次核心定稿。 */
    let reply = null
    /** 核心已不再要求继续；agy 随后的重复 Stop 不再打开轮末核对。 */
    let ended = false
    /** 拦下以后调的工具，交给 `turnSettled` 的那一份。 */
    const toolCalls = []
    /** 主对话已放行且尚未结束的工具步号。 */
    const runningTools = new Set()
    /** 还在返回路上的 `toolAfter`：等读取者时要等它们都回来。 */
    const pendingTools = new Set()
    /** 主对话每一次调模型的用量，按先后：`{ stepIndex, usage }`（`usage` 是 agy 的原字段）。 */
    const modelCalls = []
    /** 已经报过的陌生工具名。 */
    const unknownTools = new Set()
    /** 对话编号 → 还没交出去的上下文（`toolAfter` 交回的），等那个对话下一次 `PreInvocation` 交出去后清掉。 */
    const contexts = new Map()
    // 执行方实例持有这份集合，子代理跨轮调用也只报首次；独立使用钩子时保留本轮去重。
    const subagentWriteDenied = deps.subagentWriteDenied ?? new Set()

    /** 报一条异常：报异常本身出错时不再往回报。 */
    function report(kind, detail) {
        try {
            deps.report?.(kind, detail)
        } catch {
            // 没有更后面的地方可报了。
        }
    }

    /** 主对话的编号：事件流第一条 `init` 的那个；还没读到是 null。 */
    function mainId() {
        return deps.reader.snapshot().conversationId ?? null
    }

    /** 这次调用在哪个工作目录里：钩子输入带了就用它的。 */
    function cwdOf(input) {
        return input.cwd ?? deps.cwd
    }

    /** 让读取者把管道里此刻已有的行读完：读不下去时照现在的状态往下走，超时那条会把现场写清楚。 */
    async function drain() {
        try {
            await deps.drained()
        } catch {
            // 读不出来也要能在钩子里交出一个结果，不然这次工具调用、这一轮都卡住。
        }
    }

    /**
     * 读完当前管道里的事件，等正在执行的 `toolAfter` 返回和读取者的活跃工具步归零。
     * `allowBackground` 允许 `PreInvocation` 在还有已放行且未结束的工具步时继续。
     * 最多等 `waitMs`，超了照常往下走，报一条 `cli/hook-wait`。
     */
    async function settleReader({ allowBackground = false } = {}) {
        const started = Date.now()
        await drain()
        for (;;) {
            const snapshot = deps.reader.snapshot()
            if (pendingTools.size === 0 && (snapshot.activeTools === 0 || (allowBackground && runningTools.size > 0))) return
            const waited = Date.now() - started
            if (waited >= waitMs) {
                report('cli/hook-wait', {
                    sessionId,
                    text: `等了 ${waited} 毫秒，读取者还有 ${snapshot.activeTools} 个工具步没结束、${pendingTools.size} 个 toolAfter 没返回，先往下走`,
                    data: { waitedMs: waited, activeTools: snapshot.activeTools, pending: pendingTools.size },
                })
                return
            }
            await sleep(Math.min(POLL_MS, waitMs - waited))
        }
    }

    /** 存一段上下文；已经存过的接在后面，用空行连。 */
    function remember(conversationId, context) {
        const text = typeof context === 'string' ? context : ''
        if (text.trim() === '') return
        const previous = contexts.get(conversationId)
        contexts.set(conversationId, previous === undefined ? text : `${previous}\n\n${text}`)
    }

    /** 取出这个对话存着的上下文，交出后清掉；没有是 undefined。 */
    function takeContext(conversationId) {
        const text = contexts.get(conversationId)
        contexts.delete(conversationId)
        return text ?? undefined
    }

    /** 分阶段用量：第一次拦下之前调模型的算草稿，之后算核对。 */
    function usageOf(firstStepIndex) {
        const phases = { draft: emptyPhase(), check: emptyPhase() }
        for (const call of modelCalls) {
            const phase = call.stepIndex <= firstStepIndex ? phases.draft : phases.check
            phase.requests += 1
            phase.inputTokens += tokenCount(call.usage?.input_tokens)
            phase.outputTokens += tokenCount(call.usage?.output_tokens)
            phase.cacheReadTokens += tokenCount(call.usage?.cache_read_tokens)
        }
        return phases
    }

    /**
     * 工具调用之前：先过执行方自己拒的几样，再交 `toolBefore`。
     * @param input - agy `PreToolUse` 的输入。
     * @param subagent - 不是主对话的调用（子智能体的）。
     */
    async function preToolUse(input, subagent) {
        const tool = agyTool(input.toolCall?.name, input.toolCall?.args, { id: `${input.conversationId}:${input.stepIdx}` })
        if (tool === null) return deny(UNREADABLE_DENIAL)
        if (tool.known === false) {
            if (!unknownTools.has(tool.name)) {
                unknownTools.add(tool.name)
                deps.onUnknownTool?.(tool.name)
            }
            return deny(UNKNOWN_DENIAL(tool.name))
        }
        const refusal = executorDenial(tool)
        if (typeof refusal === 'string' && refusal !== '') return deny(refusal)
        // 调 dsh 的工具端点：端点对这个令牌自己在每次 tools/call 前调一遍 toolBefore，这里再调就成了两次核对。
        if (tool.mcp?.server === 'dsh') {
            // 子代理共用父端点令牌，只在正常钩子调用中识别实际对话；写入规则由核心统一查询。
            const name = tool.mcp.tool
            if (subagent && deps.subagentAllowed?.(name) === false) {
                const reason = `子代理不能调这个写工具（${name}），请让主会话自己做。`
                const key = JSON.stringify([sessionId, input.conversationId, name])
                if (!subagentWriteDenied.has(key)) {
                    subagentWriteDenied.add(key)
                    report('core/subagent-write-denied', {
                        sessionId: input.conversationId, text: reason, data: { subject: name, tool: name },
                    })
                }
                return deny(reason)
            }
            return { decision: 'allow' }
        }
        // 会话自己的 agy 缓存和明确授权的 skill 目录可直接读取。
        if (tool.kind === 'read') {
            const cwd = cwdOf(input)
            if (await isOwnRuntimeRead(tool.target, cwd, deps.home, deps.platform)) return { decision: 'allow' }
            const images = deps.allowedImagePaths?.()
            if (images && await isAllowedExactFile(tool.target, cwd, images, deps.platform)) return { decision: 'allow' }
            const { allowedSkillRoots = [] } = deps
            const roots = typeof allowedSkillRoots === 'function' ? allowedSkillRoots() : allowedSkillRoots
            if (await isInsideAnyRoot(tool.target, cwd, roots, deps.platform, { canonicalRoots: true })) return { decision: 'allow' }
        }
        let value
        try {
            value = await deps.run('toolBefore', { sessionId, executor: 'cli', tool, cwd: cwdOf(input), subagent })
        } catch (error) {
            return deny(deps.failed('toolBefore', { sessionId, executor: 'cli', stage: 'adapter', error }).deny)
        }
        const reason = typeof value?.deny === 'string' ? value.deny : ''
        return reason === '' ? { decision: 'allow' } : deny(reason)
    }

    /**
     * 工具调用之后（`PostToolUse`）：主对话移除进行中的步号，结果和上下文由 `toolDone` 补上。
     * 子智能体在这里调用 `toolAfter`。
     * agy 的 `PostToolUse` 交不回内容，一律交 `{}`。
     */
    async function postToolUse(input, isMain) {
        if (isMain) {
            if (Number.isInteger(input.stepIdx)) runningTools.delete(input.stepIdx)
            return {}
        }
        const tool = agyTool(input.toolCall?.name, input.toolCall?.args, { id: `${input.conversationId}:${input.stepIdx}` })
        if (tool === null) return {}
        const error = input.error
        let value = {}
        try {
            value = (await deps.run('toolAfter', {
                sessionId,
                executor: 'cli',
                tool,
                cwd: cwdOf(input),
                subagent: true,
                result: { text: error || '', isError: Boolean(error) },
            })) ?? {}
        } catch (error) {
            deps.failed('toolAfter', { sessionId, executor: 'cli', stage: 'adapter', error })
        }
        remember(input.conversationId, value.context)
        return {}
    }

    /**
     * 每次调模型之前（`PreInvocation`）：把 `toolAfter` 存下的上下文作为 `systemMessage` 交出去。
     * 主对话先等读取者和已开始的 `toolAfter`，允许后台工具步继续运行。
     */
    async function preInvocation(input, isMain) {
        if (isMain) {
            deps.waitingBackground?.(false)
            await settleReader({ allowBackground: true })
        }
        const steer = isMain ? await deps.takeSteer?.() : undefined
        const context = takeContext(input.conversationId)
        const systemMessage = [context, steer?.text].filter(Boolean).join('\n\n')
        if (systemMessage === '') return {}
        const result = { injectSteps: [{ systemMessage: { systemMessage } }] }
        return steer === undefined ? result : { result, steerAck: steer.ackId }
    }

    /**
     * 一轮要停下时（`Stop`）：只有主对话、正常停、`fullyIdle` 才是这一轮的结尾，这时交 `turnEnd` 判。
     */
    async function stop(input, isMain) {
        if (!isMain) return {}
        if (input.terminationReason !== 'NO_TOOL_CALL') return {}
        if (input.error) return {}
        if (ended) return {}
        if (input.fullyIdle === true) await settleReader()
        else if (input.fullyIdle !== false) return {}
        if (ended) return {}
        const steer = await deps.takeSteer?.()
        if (steer !== undefined) {
            deps.waitingBackground?.(false)
            return { result: { decision: 'continue', reason: steer.text }, steerAck: steer.ackId }
        }
        if (input.fullyIdle === false) {
            deps.waitingBackground?.(true)
            return {}
        }
        const draft = deps.reader.snapshot().segments.at(-1)?.text ?? ''
        let result
        try {
            result = (await deps.run('turnEnd', { sessionId, executor: 'cli', turn, draft, origin })) ?? {}
        } catch (error) {
            // 核对本身出错不挡这一轮：照常结束，报出来，并关联这一轮的钩子轮编号。
            deps.failed('turnEnd', { sessionId, executor: 'cli', stage: 'adapter', error, turn })
            return {}
        }
        const requirement = typeof result.continue === 'string' ? result.continue : ''
        if (requirement === '') {
            if (result.reply !== undefined && result.reply !== null) reply = { ...result.reply }
            // 没拦过时核心交空对象，也已经结束；不能只靠 reply 是否存在来关掉入口。
            ended = true
            deps.closeSteer?.()
            return {}
        }
        const previousAtStepIndex = blocks.at(-1)?.atStepIndex
        const atStepIndex = deps.reader.snapshot().maxStepIndex
        blocks.push({
            at: now(),
            atStepIndex,
            draft,
            checks: result.checks ?? [],
            sentinel: result.sentinel === true,
            reason: requirement,
            outcome: null,
            textsAfter: 0,
        })
        // 这次拦下对应上次拦下之后、当前步（含）最后一个普通答复段。
        const candidate = [...pieces.entries()].reverse().find(([, piece]) =>
            piece.role === 'answer'
            && piece.stepIndex <= atStepIndex
            && (previousAtStepIndex === undefined || piece.stepIndex > previousAtStepIndex))
        if (candidate !== undefined) candidate[1].role = 'draft'
        return { decision: 'continue', reason: requirement }
    }

    /** 主对话一个工具步结束时交 `toolAfter`：拦下以后调的工具另记一份。 */
    async function afterMainTool(step) {
        const tool = agyTool(step?.name, step?.parameters, { id: `${mainId()}:${step?.stepIndex}` })
        if (tool === null) return
        const text = resultTextOf(step)
        const isError = step?.error !== undefined
        let value = {}
        try {
            value = (await deps.run('toolAfter', {
                sessionId,
                executor: 'cli',
                tool,
                cwd: deps.cwd,
                subagent: false,
                result: { text, isError },
            })) ?? {}
        } catch (error) {
            deps.failed('toolAfter', { sessionId, executor: 'cli', stage: 'adapter', error })
        }
        remember(mainId(), value.context)
        // 只记拦下以后调的工具：之前那些是写草稿时的，不算在核对的开销里。
        if (blocks.length === 0) return
        toolCalls.push({
            block: blocks.length,
            at: now(),
            id: tool.id,
            name: tool.name,
            input: JSON.stringify(step?.parameters ?? {}).slice(0, 500),
            resultChars: text.length,
            isError,
        })
    }

    /**
     * 交回给 agy 的钩子结果：按事件分派。不认识的事件交回 `{}`。
     * @param event - `PreToolUse`、`PostToolUse`、`PreInvocation`、`Stop` 之一。
     * @param input - 钩子输入的 JSON（agy 给的）。
     */
    async function handle(event, input) {
        const hook = input ?? {}
        let main = mainId()
        // 主对话的编号来自事件流的第一条 init：管道里已经有、执行方还没读完时先读完再看一次。
        if (main === null) {
            await drain()
            main = mainId()
        }
        const isMain = main !== null && hook.conversationId === main
        if (event === 'PreToolUse') {
            if (isMain) deps.waitingBackground?.(false)
            const res = await preToolUse(hook, !isMain)
            if (isMain && res?.decision === 'allow' && Number.isInteger(hook.stepIdx)) runningTools.add(hook.stepIdx)
            return res
        }
        if (event === 'PostToolUse') return postToolUse(hook, isMain)
        if (event === 'PreInvocation') return preInvocation(hook, isMain)
        if (event === 'Stop') return stop(hook, isMain)
        return {}
    }

    /**
     * 主对话一个工具步结束（事件流驱动）：移除进行中的步号，交 `toolAfter`，并记录待返回的调用。
     * @param step - 读取者 `onToolDone` 交回的 `{ stepIndex, name, parameters, output, error }`。
     * @returns 这个 `toolAfter` 做完的 Promise（出错也在里面处理，不往外抛）。
     */
    function toolDone(step) {
        if (Number.isInteger(step?.stepIndex)) runningTools.delete(step.stepIndex)
        const done = afterMainTool(step)
        pendingTools.add(done)
        done.then(() => pendingTools.delete(done), () => pendingTools.delete(done))
        return done
    }

    /** 主对话的子智能体步结束（事件流驱动）：移除进行中的步号。 */
    function subagentDone(step) {
        if (Number.isInteger(step?.stepIndex)) runningTools.delete(step.stepIndex)
    }

    /**
     * 主对话每次调模型的用量，交给 `record` 分阶段算。
     * @param call - 读取者 `onModelCall` 交回的 `{ stepIndex, usage }`。
     */
    function noteModelCall(call) {
        modelCalls.push({ stepIndex: call?.stepIndex, usage: call?.usage })
    }

    /**
     * 记录适配器交来的输出段身份，原文始终原样交回；最终回复由核心定稿，桌面显示由适配器追加。
     * @param part.stepIndex - 这段文字来自哪一步。
     * @param part.text - 这段文字。
     * @param part.tag - 适配器为这段文字分配的标记。
     * @returns 原文，不做替换。
     */
    function mapText(part) {
        const text = part?.text
        const last = blocks.at(-1)
        const afterLastBlock = last !== undefined && part?.stepIndex > last.atStepIndex
        const value = typeof text === 'string' ? text : ''
        const isSentinel = value.trim() === sentinel
        if (afterLastBlock) {
            last.textsAfter += 1
            if (isSentinel) last.outcome = 'pass'
        }
        if (typeof part?.tag === 'string' && part.tag.length > 0) {
            pieces.set(part.tag, { stepIndex: part.stepIndex, role: afterLastBlock && isSentinel ? 'sentinel' : 'answer' })
        }
        return text
    }

    /**
     * 交给 `turnSettled` 的记录，字段照 Agent SDK 执行方的 `settleStop`。
     * @param part.ok - 这一轮正常跑完了没有。
     * @param part.error - 没跑完时的错误文字。
     * @param part.final - 这一轮最后交出去的那段文字。
     * @param part.contextTokens - 当前上下文的大小。
     */
    function record(part = {}) {
        const succeeded = part.ok === true
        const endedAt = now()
        const last = blocks.at(-1)
        const final = typeof part.final === 'string' ? part.final : ''
        if (last !== undefined && succeeded && last.textsAfter === 0) last.outcome = 'empty'
        const disposition = reply?.disposition
        return {
            sessionId,
            origin,
            ok: succeeded,
            error: succeeded ? null : (part.error ?? null),
            endedAt,
            // 从第一次拦下算到这一轮结束：模型被拦下来重写、重写后再核对，这些时间都算进去。
            durationMs: last === undefined ? 0 : endedAt - blocks[0].at,
            blocks: blocks.map(publicBlock),
            toolCalls: toolCalls.map(call => ({ ...call })),
            final,
            outcome: last === undefined ? 'none' : (last.outcome ?? (final === last.draft ? 'same' : 'revised')),
            ...(reply === null ? {} : { disposition }),
            usage: last === undefined ? null : usageOf(blocks[0].atStepIndex),
            contextTokens: part.contextTokens ?? null,
        }
    }

    return Object.freeze({
        handle,
        toolDone,
        subagentDone,
        noteModelCall,
        mapText,
        record,
        /** 当前各段身份的拷贝；修改返回值不影响内部记录。 */
        roles() {
            return new Map([...pieces].map(([tag, piece]) => [tag, piece.role]))
        },
        /** 最近一次核心定稿的拷贝；尚未定稿时为 null。 */
        get reply() {
            return reply === null ? null : { ...reply }
        },
        /** 拦下记录的拷贝：执行方和测试看用，改它不影响这一轮的记录。 */
        get blocks() {
            return blocks.map(copyBlock)
        },
    })
}
