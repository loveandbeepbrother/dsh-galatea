/**
 * `agent-sdk` 模型提供方：会话的每次模型请求交给该会话常驻的 Claude Code 进程。
 *
 * AgentLoop 照常执行会话并写日志；Claude Code 用自己的工具完成一轮，这一轮写下的文字依次流回
 * AgentLoop，各段保留独立文字块。每个 DSH 会话对应一个 Claude Code 会话，进程空闲超时后关闭，下一轮按
 * 执行绑定续接。同一条用户消息只发送一次：重试时重放已得的结果。
 *
 * Claude Code 自己也会开一轮（后台任务有了结果等），所以进程的输出由一个读取者从头读到尾，
 * 每一轮按它回显的输入 uuid 认领：属于 DSH 发来的输入的，交给等待中的那次请求；Claude Code 自己开的，
 * 先保存回复，再在 DSH 会话里开一轮把它取回，桌面与渠道照常呈现。
 *
 * @module @loveandbeepbrother/dsh-galatea-agent-sdk/adapter
 */

import { randomUUID } from 'node:crypto'
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { describeError, executorGuidance, PIECE_SEPARATOR, RETRYABLE_CODES, createSerial, streamText, textBlock, textFeed } from '@loveandbeepbrother/dsh-galatea/executor'
import { COMPACT_COMMAND, commandTextOf, flattenForOneShot, planTurn, surfaceText, surfacedKey, textOf } from './plan.js'
import { ACCOUNT_UNAVAILABLE, GATE_CODES, QuotaGate, USAGE_LIMIT, limitSignal, startsWithAny, usageWindows } from './quota.js'
import { isStopFeedback, phaseUsage, refsIn, toolResultText } from './stopcheck.js'
import { resultOf, serverSegmentOf, toolOf } from './tools.js'

/** 执行方编号：交给框架核心 `core.hooks` 的输入里写成 `executor`。 */
export const EXECUTOR = 'agent-sdk'

/** SDK 用量查询（`/usage` 背后的数据，不经模型）的方法名；SDK 标为实验性，没有这个方法时不用。 */
export const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'

/**
 * Claude Code 一轮失败的类别。它自己已经对每次 API 请求重试过多次，到这里的是持续的故障。先看结构化信号（`limitSignal`）：
 * 额度用完为 `USAGE_LIMIT`，账号用不了为 `ACCOUNT_UNAVAILABLE`（闸门的两种，恢复后唤醒会话），短暂限流为 `RATE_LIMIT`，
 * 过载与服务端错误为 `SERVER`；报错文字以 SDK 的额度用完前缀开头时也算额度用完。
 * 断网只有文字可认。归入 `RETRYABLE_CODES` 的交给 DSH 等一会儿再整轮重试，其余照旧作为本轮失败。
 * @param signal - 这一轮的额度信号（`limitSignal` 的结果），没有时为 `null`。
 * @param prefixes - SDK 的 `USAGE_LIMIT_ERROR_PREFIXES`。
 */
export function failureCode(text, signal = null, prefixes = []) {
    if (signal?.kind === 'usage' || startsWithAny(text, prefixes)) return USAGE_LIMIT
    if (signal?.kind === 'account') return ACCOUNT_UNAVAILABLE
    if (signal?.kind === 'rate') return 'RATE_LIMIT'
    if (signal?.kind === 'server' || /API Error: 5\d\d|overloaded|internal server error/i.test(text)) return 'SERVER'
    if (/connection (error|dropped|refused)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|request timed out/i.test(text)) {
        return 'TRANSPORT'
    }
    return 'AGENT_SDK_TURN_FAILED'
}

/**
 * 追加在 Claude Code 预设系统提示后的说明：只写执行方自己的事（这一轮的回复是哪一段、开头上下文、换新对话、记忆工具）。
 * 渠道怎么发、项目任务怎么派，由那些插件经框架的会话开头段落自己交代，装了才出现。
 */
export const SYSTEM_APPEND = executorGuidance({
    opening: '以“（DSH 会话开头上下文”开头的是你的人格、长期认知、常驻记忆、记忆目录、待告知留言和各插件的约定等，在系统提示里，新对话开始时是最新版本；',
    toolsFrom: '名字都以 `mcp__dsh__` 开头（这里写工具名时省掉了这个前缀）',
    background: '放到后台的子代理或命令有了结果时，你会自己接着处理一轮；这一轮最后的那段文字同样是回复，像平常一样说就好。',
})

/**
 * 自动权限模式的服务端判定在常驻进程里失效的标志。进程一旦记下“不再请求判定”，此后每个
 * 需要判定的工具（Bash、PowerShell、Codex 等）都被拒绝，直到换进程；续接到新进程即可恢复。
 */
const CLASSIFIER_LATCHED = /auto mode classifier gave no verdict[\s\S]*did not ask for one/

/** 换进程后交给新进程的提示：接着完成被打断的同一条请求。 */
export const RESUME_AFTER_RETIRE = '（系统转交，不是用户发言）刚才 Bash 等工具被拒，是旧进程的权限判定失效，已换新进程续接。'
    + '刚才被拒的工具现在可以照常调用；请接着完成上一条消息的工作，像这次中断没有发生一样回复用户。'

/** SDK 转来的用户消息里是否有工具结果带着这个标志。 */
export function classifierLatched(message) {
    if (message?.type !== 'user' || !Array.isArray(message.message?.content)) return false
    return message.message.content.some((block) => {
        if (block?.type !== 'tool_result') return false
        const content = typeof block.content === 'string'
            ? block.content
            : (block.content ?? []).map(part => part?.text ?? '').join('\n')
        return CLASSIFIER_LATCHED.test(content)
    })
}

/** 生成发给 SDK 的一条用户消息；内容是文字或 Messages API 内容块数组。 */
function userMessage(content) {
    return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }
}

/** Claude 建议的图片长边上限与单张字节目标。 */
const IMAGE_LONG_EDGE = 1568
const IMAGE_MAX_BYTES = 3_750_000

/** 按长边上限等比缩放的请求尺寸。 */
export function imageTarget(ref) {
    const scale = Math.min(1, IMAGE_LONG_EDGE / Math.max(ref.width, ref.height))
    return {
        width: Math.max(1, Math.round(ref.width * scale)),
        height: Math.max(1, Math.round(ref.height * scale)),
        maxBytes: IMAGE_MAX_BYTES,
    }
}

/**
 * 上次压缩以来进入上下文的图片（base64 字节）累计到这么多，在下一轮开头提醒一次压缩；每再多这么多再提醒一次。
 * 图片按 token 不算多，慢在每次内部请求都要把它们整份重新上传。
 */
export const IMAGE_REMIND_BYTES = 5_000_000

/** 一组内容块里的 base64 图片：张数与字节；工具结果里的图片一并算上。 */
export function imagesIn(content) {
    const total = { count: 0, bytes: 0 }
    const walk = (blocks) => {
        if (!Array.isArray(blocks)) return
        for (const block of blocks) {
            if (block?.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string') {
                total.count += 1
                total.bytes += block.source.data.length
            } else if (block?.type === 'tool_result') {
                walk(block.content)
            }
        }
    }
    walk(content)
    return total
}

/** 图片多了时附在这一轮的提醒。 */
export function imageReminder({ count, bytes }) {
    return `（DSH 提示，不是用户发言）自上次压缩以来，上下文里已有 ${count} 张图片、约 ${(bytes / 1e6).toFixed(1)}MB，`
        + '每次内部请求都要整份重新上传，工具调用越多越慢。手头的图片工作告一段落时，调用 `assistant_context_compact` 压缩一次（团队/项目会话默认压完自动续跑，也可显式传 `resume: true/false`）；'
        + '正在做的事不必为此中断。'
}

/** 附加上下文过长、改随用户消息发送时的开头。 */
export const CONTEXT_LEAD = '（DSH 附加上下文，不是用户发言。）'

/** 每个钩子附加上下文的安全长度：Claude Code 把超过 1 万字的钩子输出截成 2KB 预览，上限按每个钩子算。 */
export const HOOK_CONTEXT_CHARS = 9_000
/** 轮中插话交给 Claude Code 时，那段文字的开头。 */
export const STEER_LEAD = '（这一轮跑着时新交进来的消息，原文和出处在下面。这条不会再交第二次，请在这一轮里处理、回复。）'
/** 这一轮能不能接轮中插话：在跑、而且不是交接前整理、压缩这类隐藏的轮。 */
const steerable = waiter => waiter !== null && waiter !== undefined && waiter.hidden !== true && waiter.compact !== true

/** 会话开头上下文最多分几个钩子。 */
export const OPENING_SLOTS = 4

export const OPENING_LEAD = '（DSH 会话开头上下文，不是用户发言：人格、长期认知、常驻记忆、记忆目录、渠道约定与待告知留言等。'
    + '新对话开始时给出，中途由别处改动时另行提醒，自己改的不提醒。）'

/** 每条变更说明前的一句（说明由框架核心按各段的 onChange 给出）。 */
export const NOTE_LEAD = '（DSH 提示，不是用户发言）'

/** 兜底压缩后补发改过的几节时的开头。 */
export const OPENING_UPDATE_LEAD = '（DSH 会话开头上下文更新，不是用户发言：系统提示里的人格、长期认知、常驻记忆、记忆目录、渠道约定等在这段对话开始后改过，'
    + '以下几节取代系统提示里的同名旧版本，其余照旧。）'

/**
 * 切到别的执行方之前那一轮看不见的交接（可选能力 `handoffTurn`）：这段对话里的东西切过去以后对方看不到，
 * 请模型把对方需要、开头上下文里又没有的工作状态写下来。整条回复就是正文，由适配器存成文件。
 */
export function handoffTurnPrompt(path) {
    return '（DSH 系统请求，不是用户发言，用户看不到这一轮）这个会话要切到别的模型接着做。切过去以后，它看不到你这段对话，'
        + '只看得到系统提示里的人格、长期认知、常驻记忆、记忆目录、渠道约定，和你现在写的交接文档。请写这份交接文档，只写开头上下文里没有的工作状态：'
        + '进行中的事和它到了哪一步、还没存到别处的决定、在等用户回答的问题、最近改过的文件、最后几轮在谈什么（正在谈的事带上来历：谁的作品、谁的主意、材料从哪来）、接着经历库里的哪一段。'
        + `你的整条回复就是交接文档的正文，会原样存到 ${path}，所以不要调用工具，也不要写正文以外的话。`
}

/** 系统提示里的会话开头上下文：开头一句说明，后面是各段原文（框架核心 `segments.open`、`current` 给的）。 */
export function openingText(opening) {
    return [OPENING_LEAD, ...opening.map(entry => entry.text)].join('\n\n')
}

/**
 * 会话开头上下文按段落切成每份不超过 `limit` 字，分给几个钩子；单个段落过长时硬切。
 * @returns 各份文字；没有内容时为空数组。
 */
export function openingPieces(texts, limit = HOOK_CONTEXT_CHARS, lead = OPENING_LEAD) {
    if (texts.length === 0) return []
    const paragraphs = [lead, ...texts].join('\n\n').split('\n\n')
    const pieces = []
    let current = ''
    for (const paragraph of paragraphs) {
        const chunks = []
        for (let start = 0; start < paragraph.length; start += limit) chunks.push(paragraph.slice(start, start + limit))
        for (const chunk of chunks.length > 0 ? chunks : ['']) {
            if (current !== '' && current.length + 2 + chunk.length > limit) {
                pieces.push(current)
                current = chunk
            } else {
                current = current === '' ? chunk : `${current}\n\n${chunk}`
            }
        }
    }
    if (current !== '') pieces.push(current)
    return pieces
}

/** 给会话开头上下文的 `OPENING_SLOTS` 个钩子：第几份由 `pieceOf(slot, input)` 给出，没有时不带内容。 */
function openingSlots(hookEventName, pieceOf) {
    return Array.from({ length: OPENING_SLOTS }, (_, slot) => ({
        hooks: [async (input) => {
            const text = await pieceOf(slot, input)
            return text ? { hookSpecificOutput: { hookEventName, additionalContext: text } } : {}
        }],
    }))
}

/**
 * 这个会话正在跑的是不是隐藏的轮（交接前的整理、压缩）：它们的输入是程序写的，回复不给用户。
 * 钩子回调可能早于输出流认领这一轮，所以看等待中的请求。
 */
function hiddenTurn(entry) {
    return entry.waiter?.hidden === true || entry.waiter?.compact === true
}

/**
 * 一轮的用量交给 DSH：`result` 的用量是这一轮几十次内部请求的累计，DSH 却拿上一次请求的输入、缓存读写之和
 * 判断上下文有多满，累计值会让它每轮都去压缩。输入与缓存取这一轮最后一次内部请求的（就是当前上下文的大小），
 * 输出仍按整轮累计。没有逐次用量时照用累计值。
 */
export function turnUsage(total, last) {
    if (last === undefined || last === null) return total
    return {
        ...total ?? {},
        input_tokens: last.input_tokens ?? 0,
        cache_read_input_tokens: last.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: last.cache_creation_input_tokens ?? 0,
        output_tokens: total?.output_tokens ?? last.output_tokens ?? 0,
    }
}

/** SDK 用量转换为 DSH 的不相交计数。 */
export function usageOf(usage) {
    if (usage === undefined || usage === null) return undefined
    const result = {
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
    }
    if (usage.cache_read_input_tokens) result.cacheReadTokens = usage.cache_read_input_tokens
    if (usage.cache_creation_input_tokens) result.cacheWriteTokens = usage.cache_creation_input_tokens
    return result
}

/** 读会话记录算检查用量前等多久（依次重试）：记录稍后才落盘。 */
const STOP_USAGE_WAITS_MS = [500, 1500, 3000, 6000]

/** 一次产品工具调用 Claude Code 最多等多久（给 dsh 服务器配的 `timeout`）：比各工具自己的上限都长，手机发送最多等 2 分钟就交回。 */
const TOOL_TIMEOUT_MS = 600_000

/** 把一段最终文字作为一个完整文字块输出。 */
function* textChunks(text, usage) {
    yield* textBlock(0, text)
    const converted = usageOf(usage)
    if (converted !== undefined) yield { type: 'usage', usage: converted }
    yield { type: 'finish', reason: { kind: 'stop' } }
}

/** 保存的 Claude Code 自己开的轮的回复上限，取回前 Host 不重启时足够。 */
const SURFACED_LIMIT = 50

/** 取回时找不到保存的回复（Host 重启过）时交给 Claude Code 的提示。 */
export const RECALL_SURFACED = '（系统转交，不是用户发言）你刚才自己处理了一轮（后台任务有了结果等），那一轮的回复没能送到用户。'
    + '请把那一轮要告诉用户的话完整地再说一遍。'

/** 本轮输入若只是一条压缩命令，返回它的说明（可能为空串）；否则 null。 */
export function compactCommand(plan) {
    // 只认单独一条：几条排队的消息会连成一段，不能把后面的请求当成压缩说明吞掉。
    // 参考轮的输入不是用户发的，不当成压缩命令。
    if (plan.reference || plan.promptIds.length !== 1 || plan.surfaced.length > 0) return null
    if (plan.promptBlocks.some(block => block.type !== 'text')) return null
    const match = COMPACT_COMMAND.exec(String(plan.commandText ?? '').trim())
    return match === null ? null : (match[1] ?? '').trim()
}

/** 压缩前先接上别的模型处理过的部分。 */
export const HANDOFF_BEFORE_COMPACT = '（系统转交，不是用户发言）用户要压缩上下文。压缩前先把上面的接续材料读进来；只回复“已接上”。'

/** 压缩结果的说明。 */
export function compactSummary(result) {
    if (!result.compacted) return `没有压缩：${result.reason}`
    const before = result.preTokens === null ? '' : `（压缩前约 ${Math.round(result.preTokens / 1000)}k token）`
    return `上下文已压缩${before}。之前的对话由摘要接续，旧的图片不再随每次请求上传。`
}

/** 结果是否回应这次请求：按回显的输入 uuid；旧版 CLI 不回显时，没有其他来源的结果归正在等待的请求。 */
function answers(value, turn, waiter) {
    const uuids = value.user_message_uuids
        ?? (value.user_message_uuid !== undefined ? [value.user_message_uuid] : turn.uuids)
    if (uuids.length > 0) return uuids.includes(waiter.uuid)
    return value.origin === undefined || value.origin.kind === 'human'
}

/** Claude Code 自己开一轮的起因。 */
export function causeOf(origin, summaries) {
    if (origin?.kind === 'task-notification') {
        return summaries.length > 0 ? `后台任务「${summaries.join('」「')}」有了结果` : '后台任务有了结果'
    }
    if (origin?.kind === 'peer') return '收到其他会话发来的消息'
    return 'Claude Code 自己开了一轮'
}

/**
 * Claude Code 模型适配器。
 *
 * `deps`：
 * - `ready()`：可选，首次请求前等待 SDK 与存储就绪；
 * - `loadSdk()`：返回 `{ query }`；
 * - `bindings`：`{ get(sessionId), put(sessionId, record) }`，可异步；
 * - `cwdOf(sessionId)`：会话工作目录，未知时返回 `undefined`；
 * - `readImage(ref, target, signal)`：读出图片请求版本 `{ data, mediaType }`；
 * - `imagePath(ref)`：可选，原图的只读路径；
 * - `toolEndpoint(sessionId)`：可选，核心的工具端点 `{ url, token }`（产品工具经它交给 Claude Code）；
 * - `surface(sessionId, { key, text })`：可选，在 DSH 会话里开一轮，取回 Claude Code 自己开的那一轮的回复；
 * - `env(sessionId?)`：子进程环境；给了会话时并上别的插件为这个会话声明的变量；
 * - `skills(sessionId)`：可选，每次打开进程时给出这个会话能用的 skill 名单；不给时不限制；
 * - `deny(sessionId)`：可选，这个会话的 Claude Code 禁止规则（别的插件在核心 `core.sessionPolicy` 登记、执行方翻好的），放进进程的设置；
 * - `spawnFor(sessionId)`：可选，异步；声明了内存上限的会话给出自己起进程的函数（交给 SDK 的 `spawnClaudeCodeProcess`），没有时为 `undefined`；
 * - `quotaStore`：可选，`{ load(), save(record) }`，额度闸门的存储；不给时只在内存里；
 * - `mainSessionId()`：可选，中枢（额度恢复后先唤醒它）；
 * - `timezone()`：可选，给用户看的时间按哪个时区写（框架核心的 `timezone`）；
 * - `wake(sessionId, { key, text })`：可选，额度恢复后经唯一的转交入口交给有积压的会话；
 * - `sessionState(sessionId, { since, marker })`：可选，按会话里的实际事件判断恢复后答过没有（Host 重启后用）；
 * - `attachments(sessionId)`：可选，可以是异步的，框架核心里这个会话还没交到的附提醒 `[{ key, text }]`（交出前先现算过）；
 * - `sourceAudience(message)`：可选，框架核心认的"这条消息给哪些执行方"（`native-only` 的不交）；没有时都交；
 * - `classify(message)`：可选，框架核心的分类（`core.classify`）；没有时按消息里写好的 `source.intent`；
 * - `segments`：可选，框架核心的上下文段 `{ open(对话, 会话), changes(对话, 会话, {compacted}) }`；
 * - `turns`：框架核心的开轮查询门面；请求入口同步捕获轮、步，异步等待不改归属。
 * - `hooks`：可选，框架核心的 `core.hooks`（判定、归属、段身份及审核）；不给时不挂工具调用前后
 *   和停下这几道钩子，照发标记也不认（等于没有任何核对）；
 * - `readFile(path)`：可选，读 Claude Code 的会话记录（按阶段算检查的用量）；
 * - `subagentAllowed(name)`：核心的工具查询，名字不带 SDK 的 `mcp__dsh__` 前缀；
 * - `logger`。
 */
export class AgentSdkAdapter extends LlmAdapter {
    constructor(config, deps) {
        super()
        this.config = config
        this.deps = deps
        /** 每个会话的工具端点 `{ url, token }`。 */
        this.endpoints = new Map()
        /** @type {Map<string, object>} DSH 会话 id → 常驻 Claude Code 进程。 */
        this.live = new Map()
        /** 共用的适配器按 DSH 会话保存兜底线，跨 query 关闭/重开仍保留。 */
        this.fallbackWindows = new Map()
        /** 每个会话的上下文换过几代（开新对话、压缩各算一次），给框架的上下文模块判断要不要重计提醒。 */
        this.epochs = new Map()
        /** 每个会话的串行链。 */
        this.serialize = createSerial()
        /** @type {Map<string, { messageId: string, outcome: object }>} 每个会话最近答过的输入，重试时重放。 */
        this.answered = new Map()
        /** @type {Map<string, object>} Claude Code 自己开的轮：编号 → 回复，等 DSH 那一轮取回。 */
        this.surfaced = new Map()
        /**
         * @type {Map<string, Set<string>>} 轮中插话已经交给 Claude Code 的消息编号（会话 → 编号）：上游在这一轮下一步把它们
         * 记成 `user/message` 时不再交一遍（见 `noteSteer`、`planTurn` 的 `shown`）。不放在进程上：进程换了、续接同一段
         * Claude Code 对话时也要记得；这一步失败时清掉（见 `stream`）。
         */
        this.steerShown = new Map()
        /** 实际子代理与工具的首次写入拒绝；跨进程续接仍去重。 */
        this.subagentWriteDenied = new Set()
        this.closed = false
        /** 额度闸门：额度用完期间所有请求在交给 Claude Code 之前就拒绝。 */
        this.quota = new QuotaGate(config.quota, {
            load: () => deps.quotaStore?.load(),
            save: record => deps.quotaStore?.save(record),
            probe: request => this.probeQuota(request),
            pollUsage: () => this.pollUsage(),
            mainSessionId: () => deps.mainSessionId?.(),
            timezone: () => deps.timezone?.(),
            roleOf: sessionId => deps.roleOf?.(sessionId),
            wake: deps.wake,
            sessionState: deps.sessionState,
            report: deps.report,
            ...deps.quotaClock ?? {},
            logger: deps.logger,
        })
        // 断网或短暂限流可能持续几十分钟：间隔逐次加倍到上限，直到次数用完。
        this.retryPolicy = resolveRetryPolicy({
            mode: 'normal',
            maxRetries: config.retry.maxRetries,
            retryableCodes: [...RETRYABLE_CODES],
            backoff: { initialDelayMs: config.retry.initialSeconds * 1000, maxDelayMs: config.retry.maxMinutes * 60_000 },
        }, 'galatea-agent-sdk.retry')
    }

    /** 翻 Claude Code 的 MCP 工具名用：端点里套着的上游 MCP 工具，按核心的声明认。 */
    mcpNaming() {
        return { mcpIdentityOf: this.deps.mcpIdentityOf ?? (() => null) }
    }

    providerInfo(provider) {
        return { id: provider, name: 'Claude（经 Agent SDK）' }
    }

    providerRetryPolicy() {
        return this.retryPolicy
    }

    listModels(provider) {
        return Promise.resolve(this.config.models.map(model => ({
            provider,
            id: model.id,
            name: model.name,
            inputModalities: ['text', 'image'],
        })))
    }

    resolveModel(provider, model) {
        const known = this.config.models.find(entry => entry.id === model)
        return Promise.resolve({
            provider,
            id: model,
            name: known?.name ?? model,
            inputModalities: ['text', 'image'],
            context: { contextWindow: this.config.contextWindow },
        })
    }

    async *stream(options) {
        if (this.closed) throw new LlmError('Agent SDK 提供方已关闭', 'AGENT_SDK_CLOSED')
        // 登录方式没选对：每一轮一开头就失败、写明怎么改（拉起进程的入口 startQuery 也会拦，这里先拦是为了不做别的准备）。
        const authProblem = this.deps.authProblem?.()
        if (authProblem) throw new LlmError(authProblem, 'AGENT_SDK_AUTH')
        const sessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
        const open = sessionId === undefined ? null : this.deps.turns?.open(sessionId)
        const dshTurn = open === null || open === undefined ? null : { ...open }
        const tagInfo = new Map()
        options = { ...options, dshTurn, tagInfo }
        await this.deps.ready?.()
        await this.quota.load()
        if (options.purpose !== undefined || options.sessionId === undefined) {
            yield* await this.oneShot(options)
            return
        }
        // 这一轮写下的每段文字（两次工具调用之间的一段）到达即作为一个文字块流出：渠道只把最后一块发到手机，
        // 中间的过程留在桌面。重放与取回的回复按保存的各段一次给出。
        const feed = textFeed()
        // 这一轮结束（不论成败）告诉额度闸门：恢复后的唤醒按它判断这个会话答过积压没有、被唤醒的那一轮结束没有。
        const run = this.serial(sessionId, () => this.converse(sessionId, options, item => feed.push(item)).then(
            (outcome) => {
                this.quota.turnFinished(sessionId, true)
                return outcome
            },
            (error) => {
                this.quota.turnFinished(sessionId, false)
                // 这一步失败了：说不准 Claude Code 有没有收下轮中交过去的话，不再记着，之后照新输入交（多交一次比丢好）。
                this.steerShown.delete(sessionId)
                throw error
            },
        ))
        run.then(() => feed.close(), () => feed.close())
        let completed
        yield* streamText({
            feed, run, tagInfo, usageOf,
            tail: (outcome, emitted) => {
                completed = outcome
                const joined = emitted.map(item => item.text).join(PIECE_SEPARATOR)
                if (emitted.length > 0 && outcome.text.startsWith(joined) && outcome.text.length > joined.length) {
                    const item = { text: outcome.text.slice(joined.length).replace(/^\n+/, ''), tag: randomUUID() }
                    tagInfo.set(item.tag, { role: 'answer', hookTurn: outcome.candidates.at(-1)?.hookTurn ?? null })
                    outcome.pieces.push(item)
                    return item
                }
                return null
            },
            display: (outcome) => {
                if (options.signal?.aborted) return null
                const selected = outcome.candidates.at(-1)
                const decision = selected?.record?.decision
                if (!decision) return null
                if (outcome.pieces.some(item => {
                    const info = tagInfo.get(item.tag)
                    return info?.role === 'display' && info.hookTurn === selected.hookTurn
                })) return null
                const text = decision.withheld ? decision.policy.withheldNotice : decision.text
                const lastModel = outcome.pieces.findLast(item => tagInfo.get(item.tag)?.role !== 'display')
                if (!decision.withheld && text === (lastModel?.text ?? '')) return null
                const item = { text, tag: randomUUID() }
                tagInfo.set(item.tag, { role: 'display', hookTurn: selected.hookTurn })
                outcome.pieces.push(item)
                outcome.text = outcome.pieces.map(piece => piece.text).join(PIECE_SEPARATOR)
                return item
            },
            complete: async (mapping) => {
                // 外壳以实际出块次序编号；身份在 Stop/反馈处理完以后才定。
                const pieces = mapping.map(({ piece, tag, ...info }) => ({ piece, ...info, ...tagInfo.get(tag) }))
                if (completed) {
                    // 缓存保存本次实际交出的整份轨迹，包括外壳补的空块与显示段。
                    const byTag = new Map(completed.pieces.map(item => [item.tag, item]))
                    completed.pieces = mapping.map(({ tag }) => byTag.get(tag) ?? { text: '', tag })
                    completed.text = completed.pieces.map(item => item.text).join(PIECE_SEPARATOR)
                    completed.tags = mapping.map(({ tag }, index) => {
                        const { piece, ...info } = pieces[index]
                        return [tag, info]
                    })
                }
                if (dshTurn !== null) await this.deps.hooks?.segments(sessionId, { ...dshTurn, pieces })
            },
        })
    }

    /** 同一会话的轮次串行执行。 */
    serial(sessionId, task) {
        return this.serialize(sessionId, task)
    }

    /**
     * 一轮对话：拆分请求、按需打开或续接进程、发送并等待结果。`onText` 收到这一轮依次写下的各段文字；
     * 返回的回复是它们按顺序连成的全文，重放与取回时是保存的全文。
     */
    async converse(sessionId, options, onText = () => {}) {
        const binding = (await this.deps.bindings.get(sessionId)) ?? {}
        const route = options.provider
        const handoffChars = this.config.handoffChars
        const classify = this.deps.classify
        const audience = this.deps.sourceAudience
        const judged = { resolve: this.deps.resolve, ...classify === undefined ? {} : { classify }, ...audience === undefined ? {} : { audience } }
        const knownBoundary = binding.knownBoundary ?? null
        const shown = message => this.steerShown.get(sessionId)?.has(String(message.id)) === true
        let plan = planTurn(options.messages, { route, lastMessageId: binding.lastMessageId, knownBoundary, handoffChars, shown, ...judged })
        // 这份请求的最后一条消息：DSH 重试同一个请求时它不变，新开的一轮总会有新进来的消息。
        const requestTail = options.messages.at(-1)?.id ?? null
        // 这一轮有没有真正的提问：参考轮的输入是别的插件放进来的，不算。
        const noQuestion = plan.promptIds.length === 0 || plan.reference
        // 消息已发出，但既没有记下 Claude Code 会话 id、进程也不在了（首轮中途退出）：从头交接。
        // 助手自己交接换新对话后不算：新对话从交接文档接续，不从头交接历史。
        if (noQuestion && !binding.claudeSessionId && !this.live.has(sessionId) && !binding.handoff) {
            plan = planTurn(options.messages, { route, lastMessageId: null, handoffChars, shown, ...judged })
        }
        // 按最终交出去的那一份报未归类的来源：从头交接时整段历史里的也算。
        const pieces = []
        const candidates = []
        const tagInfo = options.tagInfo ?? new Map()
        const emit = (item, info = { role: 'answer', hookTurn: null }) => {
            if (options.signal?.aborted) return
            pieces.push(item)
            tagInfo.set(item.tag, info)
            onText(item)
        }
        const finish = (outcome) => {
            if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted')
            candidates.push(...outcome.candidates ?? [])
            const own = pieces.length > 0 ? [...pieces] : outcome.text === '' ? [] : [{ text: outcome.text, tag: randomUUID() }]
            for (const item of own) if (!tagInfo.has(item.tag)) tagInfo.set(item.tag, { role: 'answer', hookTurn: candidates.at(-1)?.hookTurn ?? null })
            const full = { text: own.map(item => item.text).join(PIECE_SEPARATOR), pieces: own, candidates,
                tags: [...tagInfo].map(([tag, info]) => [tag, { ...info }]), usage: outcome.usage }
            this.answered.set(sessionId, { messageId: plan.lastMessageId, requestTail, outcome: full })
            this.forgetShown(sessionId, plan.promptIds)
            return full
        }
        const replay = async (outcome) => {
            for (const candidate of outcome.candidates) await this.bindCandidate(sessionId, candidate, options)
            for (const [tag, info] of outcome.tags) tagInfo.set(tag, { ...info })
            return structuredClone(outcome)
        }

        // 同一条用户消息只发送一次：重试时重放已得结果。DSH 交给适配器的请求里没有重试标识，
        // 认重试只能看请求本身：最后一条消息和上次答过的那份一样（之前看"没有新提问"，只有参考的一轮也会撞上）。
        if (noQuestion) {
            const last = this.answered.get(sessionId)
            if (last !== undefined && requestTail !== null && last.requestTail === requestTail) return await replay(last.outcome)
            if (plan.promptIds.length === 0) {
                if (!binding.lastMessageId) throw new LlmError('没有新的用户输入可交给 Claude Code', 'AGENT_SDK_NO_INPUT')
                if (last !== undefined && last.messageId === binding.lastMessageId) return await replay(last.outcome)
            }
        }

        // 这一组输入在上一步跑着时都经轮中插话交过了：不调 Claude Code（额度用完也不挡），记到最后一条输入，
        // 这一步只消费输入：显式交段身份，核心保留这一轮已有的回答，不把它当作模型给的空回答。
        if (plan.promptIds.length > 0 && plan.promptBlocks.length === 0 && plan.surfaced.length === 0 && options.messages.some(shown)) {
            plan = { ...plan, lastMessageId: plan.lastInputId }
            await this.writeBinding(sessionId, {
                claudeSessionId: this.live.get(sessionId)?.claudeSessionId ?? binding.claudeSessionId ?? null,
                lastMessageId: plan.lastMessageId,
            })
            emit({ text: '', tag: randomUUID() }, { role: 'input-consumed', hookTurn: null })
            return finish({ text: '', usage: undefined })
        }

        // 闸门关着（额度用完或账号用不了）：不交给 Claude Code，也不记下“已交到哪一条”，积压的输入原样留在 DSH，恢复后的下一轮按顺序一起带上。
        if (this.quota.limited()) {
            this.quota.reject(sessionId, {
                pending: plan.promptIds.length, sources: plan.sources, userInput: plan.userInput, userInputIds: plan.userInputIds,
            })
            throw this.gateError()
        }
        // 这个会话开始一轮（压缩命令、只取回自己开的轮这类不经模型作答的也算在进行）；带着唤醒标记的就是额度恢复后被唤醒的那一轮。
        // 算不算“答过积压”另由下面交给模型作答的两处记下（turnCarries）。
        this.quota.turnStarted(sessionId, plan.prompt)

        // 用户直接发的压缩命令：不经模型回答，压缩后回一句结果。
        const command = compactCommand(plan)
        if (command !== null) {
            // 换用过别的模型：先让 Claude Code 把接续材料读进来，否则压缩后这段历史就再也交不过去。
            if (plan.handoff.length > 0) {
                const entry = this.live.get(sessionId) ?? this.open(sessionId, options.model, binding.claudeSessionId ?? undefined, await this.prepare(sessionId, binding.claudeSessionId ?? undefined, binding))
                await this.runTurn(sessionId, entry, HANDOFF_BEFORE_COMPACT, [plan.handoff, ...plan.context], options, () => {}, { hidden: true })
            }
            const result = await this.runCompact(sessionId, command, plan.lastMessageId)
            return finish({ text: compactSummary(result), usage: undefined })
        }

        // Claude Code 自己开的轮已经答过：取回保存的回复，先于本轮其他输入的回答给出。
        let lost = false
        for (const key of plan.surfaced) {
            const outcome = this.surfaced.get(key)
            if (outcome === undefined) {
                lost = true
                const candidate = { hookTurn: null, role: 'recalled', record: null, lostKey: key }
                await this.bindCandidate(sessionId, candidate, options)
                candidates.push(candidate)
                continue
            }
            for (const candidate of outcome.candidates) {
                const recalled = { ...candidate, role: 'recalled' }
                await this.bindCandidate(sessionId, recalled, options)
                candidates.push(recalled)
            }
            this.surfaced.delete(key)
            const tags = new Map(outcome.tags)
            for (const piece of outcome.pieces) emit(piece, { ...tags.get(piece.tag), recalled: true })
        }
        if (plan.promptIds.length > 0 && plan.promptBlocks.length === 0 && !lost) {
            // 这一轮没有交给 Claude Code：只记到最后一条输入，跟在后面的时间等上下文留给下一轮。
            plan = { ...plan, lastMessageId: plan.lastInputId }
            await this.writeBinding(sessionId, {
                claudeSessionId: this.live.get(sessionId)?.claudeSessionId ?? binding.claudeSessionId ?? null,
                lastMessageId: plan.lastMessageId,
            })
            return finish({ text: '', usage: undefined })
        }

        // 有待交出的交接文档：不论绑定里还记着哪个 Claude Code 会话，都开新对话（交接一经接受就记下，重启后也照此办）。
        const pending = binding.handoff ?? null
        const resume = pending !== null ? undefined : binding.claudeSessionId ?? undefined
        let entry = this.live.get(sessionId)
        if (entry !== undefined && pending !== null && !entry.handoffFresh) {
            this.dispose(sessionId)
            entry = undefined
        }
        if (entry === undefined) {
            entry = this.open(sessionId, options.model, resume, await this.prepare(sessionId, resume, binding))
            entry.handoffFresh = pending !== null
        } else {
            if (entry.model !== options.model) {
                await entry.query.setModel(options.model)
                entry.model = options.model
            }
            // 场景档位可能在进程开着时变了（定了中枢、成员后绑到 team、名册改了 kind）：这一轮前照着现改，不用重开进程。
            const effort = await this.deps.effortOf(sessionId)
            if (entry.effort !== effort) {
                await entry.query.applyFlagSettings({ effortLevel: effort })
                entry.effort = effort
            }
        }
        // 交接后的新对话：第一条消息带上交接文档。新对话真的开起来（Claude Code 报来会话 id）以后才算交出、清掉记录、
        // 记下这条消息已发出；在那之前出了事（进程没起来、DSH 重启），下次连同交接文档重发这一批，不会丢。
        const handoff = pending !== null ? await this.handoffBlock(sessionId, pending, plan.promptIds) : null
        const save = (messageId, delivered = false) => {
            const handed = handoff !== null && delivered && entry.claudeSessionId !== null
            return this.writeBinding(sessionId, {
                claudeSessionId: entry.claudeSessionId,
                lastMessageId: handoff === null || handed ? messageId : binding.lastMessageId ?? null,
                conversation: entry.conversation,
                ...handed ? { handoff: null } : {},
            })
        }

        // 上次失败或中断：请它回答上一条。DSH 等待后重试时先探一下出口，还不通就不必让 Claude Code 再重试一遍。
        if (plan.promptIds.length === 0) {
            if (this.deps.reachable !== undefined && !(await this.deps.reachable(options.signal))) {
                throw new LlmError('Claude Code 的网络出口还连不上', 'TRANSPORT')
            }
            try {
                const startedAt = this.quota.now()
                // 请模型回答已经交出的上一条：这一轮作答的就是它，算答过积压。
                this.quota.turnCarries(sessionId)
                const outcome = await this.runTurn(sessionId, entry, '请回答我的上一条消息。', [], options, emit)
                this.quota.succeeded(sessionId, startedAt)
                return finish(outcome)
            } catch (error) {
                // 补问被闸门拦下（额度用完、账号用不了）：上一条已经在 Claude Code 的记录里、还没答，记进积压，恢复后唤醒它答。
                if (GATE_CODES.includes(error?.code)) {
                    this.quota.reject(sessionId, {
                        delivered: 1, sources: plan.sources, userInput: plan.userInput, userInputIds: plan.userInputIds,
                    })
                }
                throw error
            } finally {
                await save(binding.lastMessageId)
            }
        }

        const context = [...plan.context]
        if (plan.handoff.length > 0) context.unshift(plan.handoff)
        if (handoff !== null) context.unshift(handoff)
        const prompt = plan.promptBlocks.length > 0 ? await this.userContent(plan, options.signal) : RECALL_SURFACED
        // 发送前记下这条消息已发出，重试时据此不再重复发送；本轮结束后再记下学到的 Claude Code 会话 id。
        // 失败时也不退回：消息已经在 Claude Code 自己的记录里，可能已部分执行，重发会重复执行。
        // 失败的一轮带着的输入由框架核心接住：记成未得到回应，附给下一轮。
        await save(plan.lastMessageId)
        const startedAt = this.quota.now()
        // 输入交给模型作答（带着从上次交出以后积下的全部输入）：这一轮正常结束才算答过积压。只取回自己开的轮、请它重说的不算。
        if (plan.promptBlocks.length > 0) this.quota.turnCarries(sessionId)
        let outcome
        try {
            try {
                outcome = await this.runTurn(sessionId, entry, prompt, context, { ...options, promptMessages: plan.promptMessages }, emit)
            } catch (error) {
                if (error?.retired !== true) throw error
                // 旧进程已关闭；新进程续接同一 Claude Code 会话，接着做完这一条。只换一次。
                const continued = entry.claudeSessionId ?? resume
                entry = this.open(sessionId, options.model, continued, await this.prepare(sessionId, continued, { conversation: entry.conversation }))
                outcome = await this.runTurn(sessionId, entry, RESUME_AFTER_RETIRE, [], options, emit)
            }
        } catch (error) {
            // Claude Code 找不到要续接的会话：按绑定失效处理，新建会话并交接全部历史。
            if (resume !== undefined && error?.resumeMissing === true) {
                this.deps.logger?.warn?.(`galatea-agent-sdk: 续接 ${resume} 失败，改为新建会话`)
                this.dispose(sessionId)
                // 这一批随全部历史重新交接（在同一次请求里，这一轮不算失败）。
                await this.writeBinding(sessionId, { claudeSessionId: null, lastMessageId: null, conversation: null })
                return await this.converse(sessionId, options, onText)
            }
            await save(plan.lastMessageId, true)
            // 交到 Claude Code 以后才被拒：这几条已经在它的记录里（后面跟着额度报错），恢复后不再重发，唤醒时说明。
            if (GATE_CODES.includes(error?.code)) {
                this.quota.reject(sessionId, {
                    delivered: plan.promptIds.length - plan.surfaced.length, sources: plan.sources, userInput: plan.userInput, userInputIds: plan.userInputIds,
                })
            }
            // 交接后的新对话没开起来：这一批没记成已发出，下次连同交接文档原样重发。
            throw error
        }
        await save(plan.lastMessageId, true)
        this.quota.succeeded(sessionId, startedAt)
        return finish(outcome)
    }

    /**
     * 压缩一个会话的 Claude Code 上下文（Claude Code 自带的 `/compact`）。排在这个会话正在进行的一轮之后，
     * 不打断它；在一轮之中调用（例如助手自己的工具）时不要等结果，否则会等到自己。
     * @returns `{ compacted, preTokens, reason }`
     */
    compact(sessionId, { instructions = '' } = {}) {
        return this.serial(sessionId, async () => {
            await this.deps.ready?.()
            return this.runCompact(sessionId, instructions)
        })
    }

    /** 在串行链里执行压缩；`lastMessageId` 给出时同时记下这条消息已处理（用户发的压缩命令）。 */
    async runCompact(sessionId, instructions, lastMessageId) {
        const binding = (await this.deps.bindings.get(sessionId)) ?? {}
        let entry = this.live.get(sessionId)
        if (entry === undefined) {
            if (!binding.claudeSessionId) return { compacted: false, preTokens: null, reason: '这个会话还没有 Claude Code 上下文' }
            entry = this.open(sessionId, this.config.models[0]?.id ?? 'opus', binding.claudeSessionId, await this.prepare(sessionId, binding.claudeSessionId, binding))
        }
        clearTimeout(entry.idle)
        entry.compaction = null
        const value = await new Promise((resolve, reject) => {
            // 压缩的结果不一定回显输入编号：这个等待者认领进程接下来的结果。
            entry.waiter = { uuid: randomUUID(), compact: true, deferredIds: new Set(), onText: () => {}, settle: resolve, fail: reject }
            entry.input.push({ ...userMessage(instructions ? `/compact ${instructions}` : '/compact'), uuid: entry.waiter.uuid })
        })
        await this.writeBinding(sessionId, {
            claudeSessionId: entry.claudeSessionId,
            lastMessageId: lastMessageId ?? binding.lastMessageId ?? null,
            conversation: entry.conversation,
        })
        const meta = entry.compaction
        entry.compaction = null
        if (value.subtype !== 'success' || value.is_error) {
            return { compacted: false, preTokens: null, reason: value.result || (value.errors ?? []).join('; ') || value.subtype }
        }
        if (meta === null) return { compacted: false, preTokens: null, reason: 'Claude Code 没有报告压缩完成' }
        return { compacted: true, preTokens: meta.pre_tokens ?? null, reason: null }
    }

    /**
     * 本轮用户消息的内容：只有文字时是字符串；带图片时读出请求版本的字节，作为 base64 图片块，
     * 并附上原图的只读路径，Claude Code 需要处理原文件时可以直接读取。
     */
    async userContent(plan, signal) {
        // 有参考（作为单独的内容块）或有图片时发内容块；只有提问时发一段文字。
        if (plan.separate !== true && !plan.promptBlocks.some(block => block.type === 'image')) return plan.prompt
        const content = []
        for (const block of plan.promptBlocks) {
            if (block.type === 'text') {
                content.push({ type: 'text', text: block.text })
                continue
            }
            const image = await this.deps.readImage(block.attachment, imageTarget(block.attachment), signal)
            content.push({
                type: 'image',
                source: { type: 'base64', media_type: image.mediaType, data: Buffer.from(image.data).toString('base64') },
            })
            const path = this.deps.imagePath?.(block.attachment)
            if (path) content.push({ type: 'text', text: `[上图原文件（只读）：${path}]` })
        }
        return content
    }

    /**
     * 开进程之前要的东西：工具端点，和会话开头上下文。
     * - 新对话：起一个对话键；续接：沿用执行绑定里记的对话键（旧记录没有就起一个新的）。
     * - 新对话向核心 `open`，拿全文放进首次请求的系统提示，并记下基线。
     * - 续接沿用旧对话的系统提示，不重记基线；新出现或变过的段由每轮的 `changes` 附上。
     */
    async prepare(sessionId, resume, binding) {
        // 不续接就是新对话（交接以后、续接的会话没了），上下文从头算。
        if (resume === undefined) this.nextEpoch(sessionId)
        const tools = await this.endpointFor(sessionId)
        // 声明了内存上限的会话：自己起进程的函数（助手起不来时抛错，这个进程就不开）。
        const spawn = await this.deps.spawnFor?.(sessionId)
        // 推理强度按场景定（框架核心汇总各家的声明），进程开着时不变，下次开进程时再取。
        const effort = await this.deps.effortOf(sessionId)
        const segments = this.deps.segments
        if (segments === undefined) return { tools, conversation: null, launch: [], spawn, effort }
        const conversation = resume !== undefined && typeof binding?.conversation === 'string' ? binding.conversation : randomUUID()
        return { tools, conversation, launch: resume === undefined ? await segments.open(conversation, sessionId) : [], spawn, effort }
    }

    /**
     * 这个会话的工具端点（核心的 MCP 端点，按会话发令牌，缓存到适配器关闭）；核心没给端点时为 `undefined`。
     */
    async endpointFor(sessionId) {
        if (this.endpoints.has(sessionId)) return this.endpoints.get(sessionId)
        const opened = await this.deps.toolEndpoint?.(sessionId)
        this.endpoints.set(sessionId, opened)
        return opened
    }

    /**
     * 打开一个常驻 Claude Code 进程，并开始读它的输出。新对话的开头上下文放进系统提示，续接由每轮附上变更。
     * @param prepared - `prepare` 给的工具端点、对话键和放进系统提示的开头上下文。
     */
    open(sessionId, model, resume, prepared = { tools: undefined, conversation: null, launch: [] }) {
        const input = textFeed()
        const { tools, conversation, launch, spawn } = prepared
        const entry = {
            input,
            model,
            /** 进程现在的推理强度：每一轮前和场景档位比，不同就现改（见 runTurn）。 */
            effort: prepared.effort,
            claudeSessionId: resume ?? null,
            pendingContext: null,
            idle: undefined,
            turnSignal: undefined,
            /** 等待结果的那次请求：`{ uuid, onText, settle, fail }`。 */
            waiter: null,
            /** 进行中的一轮：`{ uuids, texts, owner }`，从它的第一条回复开始，到 `result` 为止。 */
            turn: null,
            /** 进行中的非环境类后台任务数。 */
            background: 0,
            /** 进行中的非环境类后台任务明细，随 SDK 的快照替换。 */
            backgroundJobs: [],
            /** 上一轮之后结束的后台任务的说明，用作 Claude Code 自己开一轮的起因。 */
            summaries: [],
            retire: false,
            /** 最近一次压缩的 `compact_metadata`（`pre_tokens` 等），压缩请求读完即清。 */
            compaction: null,
            /** 等这个进程空下来的（交接要等调用它的那一轮结束）。 */
            quietWaiters: [],
            /** 本进程看到的、上次压缩以来进入上下文的图片，以及已经提醒到第几档。续接的旧上下文里的图片不计。 */
            images: { count: 0, bytes: 0, reminded: 0 },
            /** 会话开头上下文在框架核心里按这个对话键记着版本（`null`：核心没给上下文段）。 */
            conversation,
            /** 兜底压缩后钩子装不下、留到下一轮附上的变更说明。 */
            carry: [],
            /** 这一次压缩后补发的那几份（几个钩子共用一次计算），下一轮开始时清掉。 */
            reopening: null,
            /** 这一轮结束前的核对：这一轮的编号、拦了几次、拦下后调了哪些工具（见 `onStop`），这一轮的 `result` 到了就结算、清掉。 */
            stop: null,
            /** 压缩开始了（PreCompact）：接下来那次停下是压缩，不做核对。 */
            compacting: false,
        }
        // 产品工具经核心的工具端点交（HTTP MCP）：按调用方筛、只读端点、发起者、取消都在端点那一侧。服务名照旧叫 dsh。
        // 要写 `timeout`：Claude Code 对没配它的 HTTP MCP 服务器每个请求最多等 60 秒，到点报 “The operation timed out.”，
        // 工具其实还在跑（往手机发一个文件就可能超过）。配了就按它，同时也是一次调用的硬上限。
        const dsh = tools === undefined ? undefined : { type: 'http', url: tools.url, headers: { Authorization: `Bearer ${tools.token}` }, timeout: TOOL_TIMEOUT_MS }
        // 框架统一配置的外部 MCP（core.sessionMcpServers）按会话/角色下发，与执行方本地 mcpServers 合并；名字 dsh 留给产品工具。
        const sharedRaw = this.deps.sessionMcpServers?.(sessionId) ?? {}
        const sharedServers = {}
        const sharedAllowed = []
        const sharedDisallowed = []
        for (const [serverName, spec] of Object.entries(sharedRaw)) {
            if (serverName === 'dsh' || serverName.startsWith('dsh__') || spec === null || typeof spec !== 'object') continue
            const url = typeof spec.serverUrl === 'string' && spec.serverUrl !== '' ? spec.serverUrl : (typeof spec.url === 'string' && spec.url !== '' ? spec.url : null)
            if (url !== null) {
                sharedServers[serverName] = {
                    type: 'http',
                    url,
                    ...spec.headers && typeof spec.headers === 'object' ? { headers: { ...spec.headers } } : {},
                    ...typeof spec.timeoutSeconds === 'number' && spec.timeoutSeconds > 0 ? { timeout: spec.timeoutSeconds * 1000 } : {},
                }
            } else if (typeof spec.command === 'string' && spec.command !== '') {
                sharedServers[serverName] = {
                    type: 'stdio',
                    command: spec.command,
                    ...Array.isArray(spec.args) ? { args: spec.args.map(String) } : {},
                    ...spec.env && typeof spec.env === 'object' ? { env: { ...spec.env } } : {},
                    ...typeof spec.timeoutSeconds === 'number' && spec.timeoutSeconds > 0 ? { timeout: spec.timeoutSeconds * 1000 } : {},
                }
            }
            if (Array.isArray(spec.enabledTools)) {
                for (const toolName of spec.enabledTools) {
                    if (typeof toolName === 'string' && toolName !== '') sharedAllowed.push(`mcp__${serverName}__${toolName}`)
                }
            }
            if (Array.isArray(spec.disabledTools)) {
                for (const toolName of spec.disabledTools) {
                    if (typeof toolName === 'string' && toolName !== '') sharedDisallowed.push(`mcp__${serverName}__${toolName}`)
                }
            }
        }
        const servers = { ...dsh === undefined ? {} : { dsh }, ...sharedServers, ...this.config.mcpServers ?? {} }
        const allowed = [...new Set([...dsh === undefined ? [] : ['mcp__dsh'], ...sharedAllowed, ...this.config.allowedTools ?? []])]
        const disallowed = [...new Set(['AskUserQuestion', ...sharedDisallowed, ...this.config.disallowedTools ?? []])]
        const append = this.config.systemAppend ? `${SYSTEM_APPEND}\n${this.config.systemAppend}` : SYSTEM_APPEND
        const skills = this.deps.skills?.(sessionId)
        const deny = this.deps.deny?.(sessionId) ?? []
        const fallbackWindow = this.fallbackWindows.get(sessionId) ?? this.config.autoCompactWindow
        entry.query = this.startQuery({
            prompt: input,
            options: {
                cwd: this.deps.cwdOf(sessionId) ?? this.config.defaultCwd,
                model,
                resume,
                // 带会话取：别的插件按会话声明的环境变量（见核心的 core.sessionPolicy）并在里面，子进程继承。
                env: this.deps.env(sessionId),
                permissionMode: this.config.permissionMode,
                disallowedTools: disallowed,
                // 其他会话发来的消息不进 DSH 里的进程：用户在 DSH 里，跨会话消息由 DSH 外的 Claude Code 接收。
                // 推理强度按场景定（prepare 时取），不随共用配置目录里的 settings.json 变化。
                // 自动压缩只作兜底（线由配置定）；Claude Code 自带的自动记忆关掉，记忆只用 DSH 的一套。
                settings: {
                    crossSessionInbound: 'refuse',
                    effortLevel: prepared.effort,
                    autoMemoryEnabled: false,
                    ...this.config.shortCacheRoles?.includes(this.deps.roleOf?.(sessionId)) ? { promptCacheTtl: '5m' } : {},
                    // 别的插件按会话声明的禁止规则（见核心的 core.sessionPolicy），比如 team 成员读不到 DSH 的数据目录。
                    ...deny.length > 0 ? { permissions: { deny } } : {},
                    ...fallbackWindow ? { autoCompactWindow: fallbackWindow } : {},
                },
                // 助手能用的 skill：配置了插件 skill 名单时进程打开时现读（用户级 skill 目录与名单里的插件 skill），否则不限制。
                ...Array.isArray(skills) ? { skills } : {},
                // 产品工具的权限由 DSH 执行器检查，在 Claude Code 一侧预先放行；另加的服务器只放行配置里 allowedTools 列出的。
                ...Object.keys(servers).length === 0 ? {} : { mcpServers: servers },
                ...this.config.strictMcpConfig === true ? { strictMcpConfig: true } : {},
                ...allowed.length === 0 ? {} : { allowedTools: allowed },
                // 系统提示在一段对话第一次请求时记下，沿用到压缩或开新对话；压缩后按这个进程启动时的追加段重新生成。
                systemPrompt: { type: 'preset', preset: 'claude_code', append: launch.length === 0 ? append : `${append}\n\n${openingText(launch)}` },
                hooks: {
                    // 提问：自带的附提醒，加上登记在 `core.hooks` turnStart 上的提示（先搜再答这类），自带的在前。
                    UserPromptSubmit: [{
                        hooks: [async (input) => {
                            const text = entry.pendingContext
                            entry.pendingContext = null
                            // 子代理里的提问不算一轮：它的工具调用照常过 toolBefore、toolAfter，这一轮的提示不交。
                            // 交接前的整理、压缩这类隐藏的轮也不过 turnStart：它们的输入是程序写的，回复不给用户。
                            const started = input?.agent_id === undefined && !hiddenTurn(entry)
                                ? (await this.runHooks('turnStart', {
                                    sessionId,
                                    turn: entry.waiter?.dshTurn?.turn,
                                    messages: input?.source === 'system' ? [] : entry.waiter?.promptMessages ?? [],
                                    prompt: typeof input?.prompt === 'string' ? input.prompt : '',
                                    // Claude Code 自己开的一轮（后台任务有了结果这些）不是 DSH 交来的。
                                    origin: input?.source === 'system' ? 'self' : 'request',
                                })).context
                                : undefined
                            const parts = [text, started].filter(part => typeof part === 'string' && part !== '')
                            return parts.length === 0
                                ? {}
                                : { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: parts.join('\n\n') } }
                        }],
                    }],
                    // 兜底的自动压缩之后：系统提示回到进程启动时的版本，之后改过的几节在那一刻补上（每个钩子各有 1 万字上限，分几个）。
                    SessionStart: openingSlots('SessionStart', async (slot, input) => {
                        if (input?.source !== 'compact') return undefined
                        return (await this.reopen(sessionId, entry))[slot]
                    }),
                    // 工具调用前：登记在 toolBefore 上的规矩（guards 这类）。子代理、隐藏的轮里的工具调用也过（同样的规矩管它）。
                    ...this.deps.hooks === undefined ? {} : {
                        PreToolUse: [{
                            hooks: [async (input) => {
                                let tool
                                try {
                                    tool = toolOf(input, this.mcpNaming())
                                } catch (error) {
                                    const { deny } = this.deps.hooks.failed('toolBefore', { sessionId, executor: EXECUTOR, stage: 'translate', error })
                                    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny } }
                                }
                                if (tool === null) return {}
                                // 子代理共用父令牌：这里只拦正常 SDK 钩子调用，不提供独立子代理令牌隔离。
                                if (tool.mcp?.endpoint === 'dsh' && input?.agent_id !== undefined) {
                                    const name = tool.name.slice('mcp__dsh__'.length)
                                    if (this.deps.subagentAllowed?.(name) === false) {
                                        const reason = `子代理不能调这个写工具（${name}），请让主会话自己做。`
                                        const key = JSON.stringify([sessionId, input.agent_id, name])
                                        if (!this.subagentWriteDenied.has(key)) {
                                            this.subagentWriteDenied.add(key)
                                            this.deps.report?.('core/subagent-write-denied', {
                                                sessionId: input.agent_id, text: reason, data: { subject: name, tool: name },
                                            })
                                        }
                                        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
                                    }
                                }
                                if (tool.mcp?.endpoint === 'dsh' && input?.agent_id === undefined) {
                                    // 仅有明确来源证明的主对话产品端点调用跳过，避免重复核对。
                                    return {}
                                }
                                const { deny: reason } = await this.runHooks('toolBefore', {
                                    sessionId,
                                    tool,
                                    cwd: typeof input?.cwd === 'string' ? input.cwd : null,
                                    subagent: input?.agent_id !== undefined,
                                })
                                return typeof reason === 'string' && reason !== ''
                                    ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
                                    : {}
                            }],
                        }],
                    },
                    // 工具调用后：轮中插话在前，登记在 toolAfter 上的复核提示在后；子代理里的工具调用也过 toolAfter。
                    PostToolUse: [{
                        hooks: [async (input) => {
                            // 子代理里的工具调用不交插话（那是子代理的上下文），这一轮的插话留给下一次。
                            const steered = (await this.steerContext(sessionId, entry, input))?.hookSpecificOutput?.additionalContext
                            // 隐藏的轮不过 toolAfter：交回结果后的提示、任务登记都是给用户那一轮的。
                            const tool = hiddenTurn(entry) ? null : toolOf(input, this.mcpNaming())
                            const after = tool === null ? {} : await this.runHooks('toolAfter', {
                                sessionId,
                                tool,
                                cwd: typeof input?.cwd === 'string' ? input.cwd : null,
                                subagent: input?.agent_id !== undefined,
                                result: resultOf(input),
                            })
                            const parts = [steered, after.context].filter(part => typeof part === 'string' && part !== '')
                            return parts.length === 0
                                ? {}
                                : { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: parts.join('\n\n') } }
                        }],
                    }],
                    // Claude Code 自己压缩过：DSH 记录里也落一个边界，正文是它的摘要，DSH 侧的上下文跟着一起换掉。
                    PostCompact: [{
                        hooks: [async (input) => {
                            this.compacted(sessionId, entry, input)
                            return {}
                        }],
                    }],
                    // 一轮结束前的核对：只挂这一个 Stop 钩子，各项核对登记在 `core.hooks` 的 turnEnd、turnSettled 上。
                    ...this.deps.hooks === undefined ? {} : {
                        Stop: [{ hooks: [async input => this.onStop(sessionId, entry, input)] }],
                        PreCompact: [{
                            hooks: [async () => {
                                entry.compacting = true
                                return {}
                            }],
                        }],
                    },
                },
                stderr: line => this.deps.logger?.debug?.(`galatea-agent-sdk: ${line}`),
                // 有内存上限的会话由执行方自己起进程（放进作业对象，见框架的 executor/jobs.js）。
                ...spawn === undefined ? {} : { spawnClaudeCodeProcess: spawn },
            },
        })
        entry.output = entry.query[Symbol.asyncIterator]()
        this.live.set(sessionId, entry)
        this.pump(sessionId, entry)
        return entry
    }

    /**
     * 调框架核心的 `core.hooks`：输入都带上会话和执行方编号。没给 `hooks` 时当作没意见；调用外围出错交给核心统一处置。
     */
    async runHooks(event, input) {
        const hooks = this.deps.hooks
        if (hooks === undefined || hooks === null) return {}
        try {
            return (await hooks.run(event, { executor: EXECUTOR, ...input })) ?? {}
        } catch (error) {
            return hooks.failed(event, { sessionId: input?.sessionId, turn: input?.turn, executor: EXECUTOR, stage: 'adapter', error })
        }
    }

    /**
     * 轮中插话：这个会话的 Claude Code 正在跑一轮时，收件箱 next-step 里新来的输入（用户本人的话、team 的 @），
     * 先记下，下一次工具调用后经 PostToolUse 交给它（`steerContext`）。不在跑一轮时不管：上游照常在下一步交。
     * @returns 记下了没有。
     */
    noteSteer(sessionId, message) {
        const waiter = this.live.get(sessionId)?.waiter
        if (!waiter) return false
        const id = String(message.id)
        if (!steerable(waiter)) {
            waiter.deferredIds.add(id)
            return false
        }
        if (waiter.deferredIds.has(id)) return false
        if (waiter.acceptedIds.has(id)) return true
        // 带图的、压缩命令和正文已超长的留给下一步。
        const content = message.content ?? []
        const command = commandTextOf(message, { resolve: this.deps.resolve })
        if (content.some(block => block?.type === 'image') || (command !== null && COMPACT_COMMAND.test(command))
            || textOf(content).length > HOOK_CONTEXT_CHARS) {
            waiter.deferredIds.add(id)
            return false
        }
        waiter.steerPending.push(message)
        waiter.acceptedIds.add(id)
        return true
    }

    /**
     * PostToolUse：把记下的插话整条交给 Claude Code，前面写明不会再交第二次；交过的编号记进 `steerShown`。
     * 子代理里的工具调用不交（那是子代理的上下文）。带图的、放不进钩子安全长度的不在轮中交，留给下一步连图一起交。
     * 登记在 `core.hooks` turnStart 上的提示（先搜再答、验收点）拿插话的原文过一遍，并在它后面。
     */
    async steerContext(sessionId, entry, input) {
        // 交接前的整理、压缩这类隐藏的轮不交：它们的回复不给用户。记下的留给下一步。
        const waiter = entry.waiter
        if (input?.agent_id !== undefined || !steerable(waiter) || waiter.steerPending.length === 0) return {}
        const turn = waiter.dshTurn?.turn
        const pending = waiter.steerPending.splice(0)
        const pieces = []
        const messages = []
        let size = STEER_LEAD.length
        for (const message of pending) {
            let text = null
            try {
                text = (await this.deps.preview?.(sessionId, message)) ?? textOf(message.content ?? [])
            } catch (error) {
                // 算不出交给模型的样子：这条不在轮中交，留给下一步。
                this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 轮中插话算不出原文：${describeError(error)}`)
            }
            // 先确定这次放得下的整批正文（含分隔空行），放不下的留给下一步。
            if (text === null || size + 2 + text.length > HOOK_CONTEXT_CHARS) {
                const id = String(message.id)
                waiter.acceptedIds.delete(id)
                waiter.deferredIds.add(id)
                continue
            }
            size += 2 + text.length
            pieces.push(text)
            messages.push(message)
        }
        if (pieces.length === 0) return {}
        const context = [STEER_LEAD, ...pieces].join('\n\n')
        const withHints = [context, ...await this.promptHookContexts(sessionId, pieces.join('\n\n'), turn, messages)].join('\n\n')
        if (entry.waiter !== waiter || this.live.get(sessionId) !== entry) return {}
        // 交出去的这一刻才记成交过：中途出错的不算。
        const shown = this.steerShown.get(sessionId) ?? new Set()
        for (const message of messages) shown.add(String(message.id))
        this.steerShown.set(sessionId, shown)
        return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: withHints.length > HOOK_CONTEXT_CHARS ? context : withHints } }
    }

    /** 登记在 `core.hooks` turnStart 上的提示，拿这批插话的原文过一次（`origin: 'steer'`），交回附加上下文；没给、出错都当作没意见。 */
    async promptHookContexts(sessionId, prompt, turn, messages) {
        const { context } = await this.runHooks('turnStart', { sessionId, prompt, origin: 'steer', turn, messages })
        return typeof context === 'string' && context !== '' ? [context] : []
    }

    /** 回答边界同步读取；返回副本，不交出执行方持有的集合。 */
    steerSeen(sessionId) {
        return new Set(this.steerShown.get(String(sessionId)))
    }

    steerState(sessionId, messageId) {
        if (messageId === undefined || messageId === null) return 'deferred'
        const id = String(messageId)
        const waiter = this.live.get(sessionId)?.waiter
        if (waiter?.deferredIds?.has(id)) return 'deferred'
        if (waiter?.acceptedIds?.has(id) || this.steerShown.get(sessionId)?.has(id)) return 'queued'
        return 'deferred'
    }

    /** 这一步交过的输入不再记着（它们已经记成这一轮的 `user/message`）。 */
    forgetShown(sessionId, ids) {
        const shown = this.steerShown.get(sessionId)
        if (shown === undefined) return
        for (const id of ids) shown.delete(String(id))
        if (shown.size === 0) this.steerShown.delete(sessionId)
    }

    /** 从头到尾读一个进程的输出；进程结束时让等待中的请求失败。 */
    async pump(sessionId, entry) {
        let failure
        try {
            while (true) {
                const { value, done } = await entry.output.next()
                if (done) break
                await this.observe(sessionId, entry, value)
            }
            failure = new LlmError('Claude Code 进程意外结束', 'AGENT_SDK_EXITED')
        } catch (error) {
            failure = new LlmError(`Claude Code 进程异常结束：${describeError(error)}`, 'AGENT_SDK_EXITED', { cause: error })
        }
        // 进程在 result 前退出：放弃这轮钩子归属并失败结算。先摘下 stop，与 result 出口互斥。
        const stop = entry.stop
        entry.stop = null
        if (stop !== null) {
            const turn = entry.turn ?? this.newTurn()
            await this.settleStop(sessionId, stop, { subtype: 'error_during_execution', is_error: true, result: failure.message, errors: [failure.message] }, turn, null)
        }
        // 记下进程已经结束：还没来得及交出请求就退出的，之后交给它的请求立即失败，不会一直等。
        entry.exited = failure
        if (this.live.get(sessionId) === entry) this.dispose(sessionId)
        const waiter = entry.waiter
        entry.waiter = null
        waiter?.fail(failure)
    }

    /** 处理进程的一条输出。 */
    async observe(sessionId, entry, value) {
        entry.lastOutputAt = Date.now()
        if (typeof value.session_id === 'string') {
            // 进程报出它的 Claude Code 会话编号：这时就记下它服务哪个 DSH 会话（这份记录自己的归属，经历库读记录时查它）。
            if (entry.claudeSessionId !== value.session_id) {
                try {
                    this.deps.noteProcess?.(sessionId, value.session_id)
                } catch (error) {
                    this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 记进程归属失败：${describeError(error)}`)
                }
            }
            entry.claudeSessionId = value.session_id
        }
        if (!entry.retire && classifierLatched(value)) {
            entry.retire = true
            this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 的进程不再请求权限判定，换进程续接`)
            entry.query.interrupt().catch(() => {})
        }
        // 额度：Claude Code 每次额度状态变化时报来；被拒时记下，这一轮的失败据此归为额度用完。
        if (value.type === 'rate_limit_event') {
            if (value.rate_limit_info?.status === 'rejected') entry.rejection = value.rate_limit_info
            this.quota.observeEvent(value.rate_limit_info, entry.model)
            return
        }
        if (value.type === 'system') {
            if (value.subtype === 'background_tasks_changed' && Array.isArray(value.tasks)) {
                entry.backgroundJobs = value.tasks.filter(task => task?.ambient !== true).map(task => {
                    const taskId = task?.task_id
                    const taskType = task?.task_type
                    const summary = String(task?.description || task?.subagent_type || taskType || '')
                    return {
                        id: typeof taskId === 'string' && taskId ? taskId : null,
                        source: EXECUTOR,
                        kind: typeof taskType === 'string' && taskType ? taskType : 'task',
                        summary: summary.replace(/\s+/g, ' ').trim().slice(0, 200),
                        startedAt: null,
                    }
                })
                entry.background = entry.backgroundJobs.length
                this.armIdle(sessionId, entry)
            } else if (value.subtype === 'task_notification' && typeof value.summary === 'string' && value.summary !== '') {
                entry.summaries.push(value.summary)
            } else if (value.subtype === 'compact_boundary') {
                // 主动压缩、Claude Code 的兜底自动压缩都会报这个。
                this.nextEpoch(sessionId)
                entry.compaction = value.compact_metadata ?? {}
                entry.images = { count: 0, bytes: 0, reminded: 0 }
                // 压缩前的用量已经不算数，等下一次请求报来新的。
                entry.contextTokens = 0
            }
            return
        }
        // 工具结果里的图片（Read 读图等）留在主上下文里；子代理的留在它自己的上下文里，不算。
        if (value.type === 'user' && (value.parent_tool_use_id ?? null) === null) {
            // 内容也可能是一段文字（例如换模型时的提示），那里没有工具结果。
            const content = Array.isArray(value.message?.content) ? value.message.content : []
            // 检查拦下了：反馈到了，按输出流位置记草稿身份（钩子回调和输出流不同步）；之后的工具结果记进这一轮的检查记录。
            if (entry.stop !== null && entry.stop.blocks.length > 0) {
                if (isStopFeedback(value) && entry.stop.feedbackSeen < entry.stop.blocks.length) {
                    entry.stop.feedbackSeen += 1
                    this.markDraft(entry, entry.stop.feedbackSeen - 1)
                }
                for (const block of entry.stop.feedbackSeen > 0 ? content : []) {
                    if (block?.type !== 'tool_result') continue
                    const call = entry.stop.toolCalls.find(item => item.id === block.tool_use_id)
                    if (call === undefined) continue
                    const text = toolResultText(block.content)
                    Object.assign(call, { resultChars: text.length, refs: refsIn(text), isError: block.is_error === true })
                }
            }
            const found = imagesIn(content.filter(block => block?.type === 'tool_result'))
            entry.images.count += found.count
            entry.images.bytes += found.bytes
            return
        }
        // 子代理的输出属于它自己的工具调用，不是这一轮的回复。
        if (value.type === 'assistant' && (value.parent_tool_use_id ?? null) === null) {
            clearTimeout(entry.idle)
            const turn = entry.turn ??= this.newTurn()
            // 同一次内部请求的几条输出带着同一份用量；最后一次请求的就是当前上下文的大小。
            // 合成的报错消息带着全零的用量，不算当前上下文的大小。
            if (value.message?.usage && value.error === undefined) {
                turn.usage = value.message.usage
                const usage = value.message.usage
                entry.contextTokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
            }
            if (Array.isArray(value.user_message_uuids)) turn.uuids = value.user_message_uuids
            else if (typeof value.user_message_uuid === 'string') turn.uuids = [...turn.uuids, value.user_message_uuid]
            // Claude Code 合成的报错消息（额度用完、限流等）：记下信号，文字不是回复，不流给用户。
            const signal = limitSignal(value, this.usagePrefixes())
            if (signal !== null) {
                turn.signal = signal
                if (turn.owner === null && entry.waiter !== null && turn.uuids.includes(entry.waiter.uuid)) turn.owner = entry.waiter
                return
            }
            const texts = (value.message?.content ?? [])
                .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
                .map(block => block.text)
            const items = texts.map(text => ({ text, tag: randomUUID() }))
            for (const item of items) turn.tags.set(item.tag, { role: 'answer', hookTurn: entry.stop?.turn ?? null })
            if (entry.stop !== null && entry.stop.feedbackSeen > 0) this.afterStopBlock(entry, value, items)
            turn.texts.push(...texts)
            turn.pieces.push(...items)
            // 这一轮认领了等待中的请求（包括请求被并进 Claude Code 自己开的一轮）：之前写下的也交给它。
            if (turn.owner === null && entry.waiter !== null && turn.uuids.includes(entry.waiter.uuid)) {
                turn.owner = entry.waiter
                for (const item of turn.pieces) turn.owner.onText(item, turn.tags.get(item.tag))
            } else if (turn.owner !== null) {
                for (const item of items) turn.owner.onText(item, turn.tags.get(item.tag))
            }
            return
        }
        if (value.type !== 'result') return

        const stop = entry.stop
        entry.stop = null
        const turn = entry.turn ?? this.newTurn()
        if (stop !== null) {
            for (const info of turn.tags.values()) info.hookTurn = stop.turn
            // 结果到了但反馈尚未从输出流读到：最后一次拦下的原稿仍有身份。
            if (stop.feedbackSeen < stop.blocks.length) this.markDraft({ turn, stop }, stop.blocks.length - 1)
            const block = stop.blocks.at(-1)
            if (block?.textsAfter === 0) block.outcome = 'empty'
        }
        // result 兜底与实时输出共用同一份段身份；后台轮也必须在归属和审核结算之前补齐。
        let fallback
        if (turn.pieces.length === 0 && value.subtype === 'success' && !value.is_error && value.result?.trim()) {
            fallback = { text: value.result, tag: randomUUID() }
            const pass = stop?.blocks.length > 0 && fallback.text.trim() === this.deps.hooks?.SENTINEL
            const info = { role: pass ? 'sentinel' : 'answer', hookTurn: stop?.turn ?? null }
            turn.pieces.push(fallback)
            turn.texts.push(fallback.text)
            turn.tags.set(fallback.tag, info)
            const block = stop?.blocks.at(-1)
            if (block) {
                block.outcome = pass ? 'pass' : fallback.text === block.draft ? 'same' : 'revised'
            }
        }
        entry.turn = null
        const waiter = entry.waiter
        // 压缩的结果不一定回显输入编号：压缩边界出现之后的结果归压缩请求；之前的（Claude Code 自己开的一轮）照常取回。
        const claimed = waiter !== null && (waiter.compact === true
            ? entry.compaction !== null || answers(value, turn, waiter)
            : turn.owner === waiter || answers(value, turn, waiter))
        turn.failure = claimed ? this.requestFailure(entry, waiter.signal) : entry.retire
            ? this.requestFailure(entry) : null
        if (stop !== null) await this.settleStop(sessionId, { ...stop, origin: claimed ? 'request' : 'self', contextTokens: entry.contextTokens ?? null }, value, turn, claimed ? waiter : null)
        if (claimed) {
            entry.waiter = null
            entry.summaries = []
            if (turn.failure) waiter.fail(turn.failure)
            else {
                // 兜底也属于这份作答，但成功认领后才流出，不能被先取回的块遮住。
                if (fallback && turn.owner !== null) waiter.onText(fallback, turn.tags.get(fallback.tag))
                if (turn.owner === null) for (const item of turn.pieces) waiter.onText(item, turn.tags.get(item.tag))
                waiter.settle(value, turn)
            }
        } else {
            await this.adopt(sessionId, entry, value, turn)
        }
        entry.rejection = null
        if (entry.retire && entry.waiter === null && this.live.get(sessionId) === entry) this.dispose(sessionId)
        else this.armIdle(sessionId, entry)
        if (entry.turn === null && entry.waiter === null) for (const resolve of entry.quietWaiters.splice(0)) resolve()
    }

    /** Claude Code 自己开的一轮结束：保存回复，在 DSH 会话里开一轮取回。 */
    async adopt(sessionId, entry, value, turn) {
        const cause = causeOf(value.origin, entry.summaries.splice(0))
        if (turn.failure || value.subtype !== 'success' || value.is_error) {
            // 额度用完（或账号用不了）打断了它：关上闸门，记进这个会话的积压，恢复后唤醒时告诉会话（不自动重开）。
            const reason = value.result || (value.errors ?? []).join('; ') || value.subtype
            if (GATE_CODES.includes(failureCode(reason, this.signalOf(entry, turn), this.usagePrefixes()))) {
                this.closeQuota(entry, turn)
                this.quota.interrupted(sessionId, cause)
            }
            this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 自己开的一轮（${cause}）失败：${value.result || (value.errors ?? []).join('; ') || value.subtype}`)
            return
        }
        const pieces = turn.pieces.length > 0 ? [...turn.pieces] : [{ text: value.result ?? '', tag: randomUUID() }]
        const candidates = turn.candidates ?? []
        for (const item of pieces) if (!turn.tags.has(item.tag)) turn.tags.set(item.tag, { role: 'answer', hookTurn: candidates.at(-1)?.hookTurn ?? null })
        const text = pieces.map(item => item.text).join(PIECE_SEPARATOR)
        if (text.trim() === '' && !candidates.some(candidate => candidate.record?.decision)) return
        const key = `cc-${randomUUID().slice(0, 8)}`
        this.surfaced.set(key, { text, pieces, candidates, tags: [...turn.tags], usage: turnUsage(value.usage, turn.usage) })
        while (this.surfaced.size > SURFACED_LIMIT) this.surfaced.delete(this.surfaced.keys().next().value)
        if (this.deps.surface === undefined) return
        Promise.resolve()
            .then(() => this.deps.surface(sessionId, { key, text: surfaceText(key, cause) }))
            .catch((error) => {
                this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 自己开的一轮没能转进 DSH：${describeError(error)}`)
            })
    }

    /**
     * Stop 钩子：这一轮要结束了，交 `core.hooks` 的 turnEnd 判一遍。命中几项就由核心合成一条要求拦下（每项一轮最多一次，
     * 一轮最多拦两次，计数在核心）。压缩、交接这类隐藏的轮、子代理不判。
     */
    async onStop(sessionId, entry, input) {
        if (input?.agent_id !== undefined) return {}
        if (entry.compacting) {
            entry.compacting = false
            return {}
        }
        // 钩子回调可能早于输出流认领这一轮，所以看等待中的请求：交接这类隐藏的轮、压缩不判。
        if (hiddenTurn(entry)) return {}
        const state = entry.stop ??= {
            turn: this.deps.hooks.beginTurn(sessionId),
            blocks: [],
            toolCalls: [],
            feedbackSeen: 0,
            transcriptPath: null,
            origin: entry.waiter === null ? 'self' : 'request',
        }
        state.transcriptPath ??= typeof input?.transcript_path === 'string' ? input.transcript_path : null
        const draft = typeof input?.last_assistant_message === 'string' ? input.last_assistant_message : (entry.turn?.texts.at(-1) ?? '')
        const result = await this.runHooks('turnEnd', { sessionId, turn: state.turn, draft, origin: state.origin })
        if (result.reply) state.reply = result.reply
        if (typeof result.continue !== 'string' || result.continue === '') return {}
        state.blocks.push({
            at: Date.now(),
            draft,
            checks: result.checks ?? [],
            sentinel: result.sentinel === true,
            reason: result.continue,
            textsAfter: 0,
            outcome: null,
        })
        return { decision: 'block', reason: result.continue }
    }

    /** 输出流自己的段身份；反馈界定草稿的位置，不按异步 Stop 回调的时刻猜。 */
    newTurn() {
        return { uuids: [], texts: [], pieces: [], tags: new Map(), owner: null, usage: null, candidates: [] }
    }

    markDraft(entry, index) {
        const block = entry.stop.blocks[index]
        const turn = entry.turn
        if (!block || !turn) return
        const item = turn.pieces.at(-1)
        if (item && turn.tags.get(item.tag)?.role !== 'sentinel') {
            Object.assign(turn.tags.get(item.tag), { role: 'draft', hookTurn: entry.stop.turn })
        }
    }

    /** 拦下后的工具、段数与身份，保留模型原文。 */
    afterStopBlock(entry, value, items) {
        const state = entry.stop
        const block = state.blocks[state.feedbackSeen - 1]
        for (const part of value.message?.content ?? []) {
            if (part?.type !== 'tool_use') continue
            const name = String(part.name ?? '?')
            state.toolCalls.push({
                block: state.feedbackSeen, at: Date.now(), id: part.id,
                name: name.startsWith('mcp__') ? name.split('__').slice(2).join('__') || name : name,
                input: JSON.stringify(part.input ?? {}).slice(0, 500),
            })
        }
        block.textsAfter += items.length
        for (const item of items) {
            if (item.text.trim() !== this.deps.hooks?.SENTINEL) continue
            block.outcome = 'pass'
            Object.assign(entry.turn.tags.get(item.tag), { role: 'sentinel', hookTurn: state.turn })
        }
    }

    requestFailure(entry, signal) {
        if (signal?.aborted) return signal.reason ?? new Error('aborted')
        if (entry.retire) return Object.assign(new LlmError('Claude Code 进程的权限判定失效', 'AGENT_SDK_RETIRED'), { retired: true })
        return null
    }

    /** 所有绑定都只用请求快照；缺失轮号交核心报告，不借用后来开的轮。 */
    async bindCandidate(sessionId, candidate, options) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted')
        return await this.deps.hooks?.bindTurn(sessionId, candidate.hookTurn, {
            role: candidate.role, turn: options.dshTurn?.turn,
            ...candidate.record ? { record: candidate.record } : {},
            ...candidate.lostKey ? { lostKey: candidate.lostKey } : {},
        })
    }

    /**
     * 一轮结束：整轮的核对记录经 `core.hooks` 的 turnSettled 交给这一轮判过的各项（没拦的轮也交，好算触发率）。拦过的从
     * Claude Code 的会话记录里按阶段算用量，读记录在后台做，不耽误这一轮交出。
     * 记录：`{ sessionId, origin, ok, error, endedAt, durationMs, blocks: [{ at, draft, checks, sentinel, reason, outcome }],
     * toolCalls: [{ block, at, name, input, refs, resultChars, isError }], final, outcome, usage: { draft, check } | null, contextTokens }`。
     * `outcome` 保留每次拦下后的历史表现；整轮处置的 `disposition` 取核心定稿。
     */
    async settleStop(sessionId, stop, value, turn, waiter) {
        const ok = !turn.failure && value.subtype === 'success' && !value.is_error
        if (!ok || waiter?.hidden || waiter?.compact) {
            await this.deps.hooks.abandonTurn(sessionId, stop.turn,
                turn.failure ? (waiter?.signal?.aborted ? 'aborted' : 'retired') : !ok ? 'failed' : 'hidden')
        } else if (waiter) {
            const bound = await this.bindCandidate(sessionId, { hookTurn: stop.turn, role: 'answer', record: null }, waiter)
            turn.candidates.push({ hookTurn: stop.turn, role: 'answer', record: bound?.record ?? null })
        } else {
            const copy = await this.deps.hooks.detachTurn(sessionId, stop.turn)
            turn.candidates.push({ hookTurn: stop.turn, role: 'recalled', record: copy })
        }
        const endedAt = Date.now()
        const blocks = stop.blocks.map(({ textsAfter, ...rest }) => rest)
        const last = blocks.at(-1)
        const final = turn.texts.at(-1) ?? ''
        const outcome = last === undefined ? 'none' : last.outcome ?? (final === last.draft ? 'same' : 'revised')
        const record = {
            ...stop.reply?.disposition ? { disposition: stop.reply.disposition } : {},
            sessionId, origin: stop.origin, ok, error: ok ? null : (turn.failure?.message ? describeError(turn.failure) : value.result || (value.errors ?? []).join('; ') || value.subtype || null),
            endedAt, durationMs: last === undefined ? 0 : endedAt - blocks[0].at,
            blocks, toolCalls: stop.toolCalls, final, outcome, usage: null, contextTokens: stop.contextTokens ?? null,
        }
        const deliver = () => {
            // 这一轮判过哪些由核心记着，`turnSettled` 只交给它们；`beginTurn` 建的那一轮在这里丢掉。
            this.runHooks('turnSettled', { sessionId, turn: stop.turn, record })
                .catch(error => this.deps.logger?.warn?.(`galatea-agent-sdk: 交这一轮的核对记录失败：${describeError(error)}`))
        }
        if (last === undefined || stop.transcriptPath === null || this.deps.readFile === undefined) {
            deliver()
            return
        }
        const starts = [...turn.uuids, ...waiter?.uuid ? [waiter.uuid] : []]
        // Claude Code 的会话记录是稍后才落盘的（一轮刚结束时文件可能还没有），隔一会儿再读，读到这一轮的反馈和之后的请求为止。
        const read = async () => {
            let lastError
            for (const wait of STOP_USAGE_WAITS_MS) {
                await new Promise(resolve => setTimeout(resolve, wait).unref?.())
                try {
                    const usage = phaseUsage(await this.deps.readFile(stop.transcriptPath), { starts, feedbacks: blocks.length })
                    if (usage !== null && usage.check.requests > 0) return usage
                } catch (error) {
                    lastError = error
                }
            }
            this.deps.logger?.debug?.(`galatea-agent-sdk: ${sessionId} 读会话记录算检查用量没成：${lastError?.message != null ? describeError(lastError) : '记录里没找到这一轮的反馈'}`)
            return null
        }
        read().then((usage) => {
            record.usage = usage
        }).finally(deliver)
    }

    /**
     * 这一轮开始时的变更说明（作为这一轮的附加上下文）：上一次压缩后钩子装不下的，加上框架核心按这个对话记下的版本比出来的。
     * 自己改的不提、别人改的照常提，都由核心按工具端点的调用算。
     */
    async openingTurn(sessionId, entry) {
        entry.reopening = null
        const carried = entry.carry.splice(0)
        if (this.deps.segments === undefined || entry.conversation === null) return carried
        const notes = await this.deps.segments.changes(entry.conversation, sessionId)
        return [...carried, ...notes.map(note => `${NOTE_LEAD}${note}`)]
    }

    /**
     * 兜底的自动压缩（或 `/compact`）之后在 `SessionStart` 钩子里调用：重新生成的系统提示是进程启动时的版本，
     * 向核心要"对话开始以来改过的段"的全文补上。几个钩子共用一次计算；装不下的整条留到下一轮附上（随消息发送，没有钩子上限）。
     */
    reopen(sessionId, entry) {
        entry.reopening ??= (async () => {
            if (this.deps.segments === undefined || entry.conversation === null) return []
            const notes = await this.deps.segments.changes(entry.conversation, sessionId, { compacted: true })
            let fits = notes.length
            while (fits > 0 && openingPieces(notes.slice(0, fits), HOOK_CONTEXT_CHARS, OPENING_UPDATE_LEAD).length > OPENING_SLOTS) fits--
            if (fits < notes.length) {
                this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 压缩后要补的段超过 ${OPENING_SLOTS} 个钩子，${notes.length - fits} 条留到下一轮`)
                entry.carry.push(...notes.slice(fits).map(note => `${NOTE_LEAD}${note}`))
            }
            return openingPieces(notes.slice(0, fits), HOOK_CONTEXT_CHARS, OPENING_UPDATE_LEAD)
        })()
        return entry.reopening
    }

    /** 进程没有进行中的一轮（DSH 发来的或 Claude Code 自己开的）时兑现；进程关掉也兑现。 */
    quiet(entry) {
        if (entry.turn === null && entry.waiter === null) return Promise.resolve()
        return new Promise(resolve => entry.quietWaiters.push(resolve))
    }

    /** 读出执行绑定，合并改动后写回：各处只改自己关心的字段，不会把别的字段冲掉。 */
    async writeBinding(sessionId, patch) {
        const current = (await this.deps.bindings.get(sessionId)) ?? {}
        await this.deps.bindings.put(sessionId, {
            claudeSessionId: null,
            lastMessageId: null,
            ...current,
            ...patch,
            updatedAt: Date.now(),
        })
    }

    /**
     * 交接文档作为新对话第一条消息开头的一段：交接说明、文档全文、最近几轮原文（这一轮要交的输入不算，免得交两遍）。
     * 怎么拼只在上下文模块一处（`context.handoffOpening`），执行方只负责放进去。没装上下文模块时只交文档本身，写明路径。
     */
    async handoffBlock(sessionId, path, promptIds = []) {
        const opening = await this.deps.handoffOpening?.(sessionId, path, { before: promptIds })
        if (typeof opening === 'string' && opening !== '') return opening
        try {
            return `（交接文档：${path}）\n\n${(await this.deps.readText(path)).trim()}`
        } catch (error) {
            return `（交接文档：${path}，读不到：${describeError(error)}）`
        }
    }

    /**
     * 助手自己交接：核对交接文档与后台任务，排在这一轮之后关掉当前的 Claude Code 对话、换成新对话；
     * 交接文档随用户下一条消息交给新对话。立即返回核对结果，不等换对话（在一轮之中调用，等就会等到自己）。
     * @returns `{ scheduled: true }`，或 `{ scheduled: false, reason }`。
     */
    /**
     * 交接换新对话（框架的 newConversation）。
     * @param options.onSwitched - 真换过去以后调一次 `{ at }`（上下文模块据此往经历库推交接标记）。
     * @param options.ready - 换之前要等它（交接之前的整理）：正常收尾时新对话拿到整理之后的版本。
     * @param options.switchRelease - 只有上下文的输入屏障生效时才给；串行链等 onSwitched 或此放开信号，整理未结束也可取消等待。
     */
    async handoff(sessionId, document, { onSwitched, onFailed, ready, switchRelease } = {}) {
        if (typeof document !== 'string' || document.trim() === '') return { scheduled: false, reason: '没有给出交接文档的路径' }
        let text
        try {
            text = (await this.deps.readText(document)).trim()
        } catch (error) {
            return { scheduled: false, reason: `交接文档读不到：${describeError(error)}` }
        }
        if (text === '') return { scheduled: false, reason: '交接文档是空的' }
        const entry = this.live.get(sessionId)
        if (entry !== undefined && entry.background > 0) {
            return { scheduled: false, reason: `还有 ${entry.background} 个后台任务在跑（子代理、后台命令等），结果会回到旧对话；等它们结束再交接` }
        }
        // 一接受就记下：这之后 DSH 重启，下一条消息照样开新对话、交出交接文档，不会回到旧对话。
        await this.writeBinding(sessionId, { handoff: document })
        this.serial(sessionId, async () => {
            // 调用它的可能是 Claude Code 自己开的一轮（不占串行链）：等那一轮结束、回复取回以后再关。
            const live = this.live.get(sessionId)
            const prepared = Promise.all([live === undefined ? undefined : this.quiet(live), Promise.resolve(ready).catch(() => {})])
            if (switchRelease === undefined) await prepared
            else {
                const proceed = await Promise.race([prepared.then(() => true), switchRelease.then(() => false)])
                // 超时或卸载后不再执行迟到的换对话；已存的 handoff 仍由下一条输入正常交出。
                if (!proceed) return
            }
            if (this.live.get(sessionId) === live) this.dispose(sessionId)
            await this.writeBinding(sessionId, { claudeSessionId: null, conversation: null })
            const switched = Promise.resolve().then(() => onSwitched?.({ at: Date.now() })).catch(error => {
                this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 交接后的回调出错：${describeError(error)}`)
            })
            // 普通交接不等边界：并发输入正在这一轮里，会与边界等 idle 互锁。
            // 屏障生效时输入已在收件箱，等回调换好模型；屏障放开时同时释放串行链。
            if (switchRelease !== undefined) await Promise.race([switched, switchRelease])
            this.deps.logger?.info?.(`galatea-agent-sdk: ${sessionId} 已交接，下一条消息开新对话（${document}）`)
        }).catch(error => {
            this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 交接失败：${describeError(error)}`)
            onFailed?.(describeError(error))
        })
        return { scheduled: true }
    }

    /**
     * DSH 记录里落下了一个边界（框架上下文模块经可选能力 `boundary.landed` 告诉）。是这段 Claude Code 对话已经知道的内容，
     * 就记下它的编号：之后交过的最后一条被它换掉时，以它为锚，只交它后面的消息（`planTurn` 的 `knownBoundary`）。
     * - 交接：新对话本来就从交接文档开始，总是已知的。
     * - 其余（切模型前写的交接、Claude Code 自己压缩过）：替当前这段对话落的才算。
     */
    boundaryLanded(sessionId, { compactionId, kind, conversation } = {}) {
        return this.serial(sessionId, async () => {
            const binding = (await this.deps.bindings.get(sessionId)) ?? {}
            const mine = kind === 'handoff' || (typeof conversation === 'string' && conversation === binding.claudeSessionId)
            if (!mine || typeof compactionId !== 'string') return { known: false }
            await this.writeBinding(sessionId, { knownBoundary: compactionId })
            return { known: true }
        })
    }

    /**
     * 切到别的执行方之前，在这段 Claude Code 对话里跑一轮看不见的交接，把回复存成交接文档（可选能力 `handoffTurn`）。
     * 进程不在时续接绑定里的对话；还没有对话时没有可交接的，抛错（框架改用裁剪的记录）。排在这个会话正在进行的一轮之后。
     * @returns `{ conversation }`：写交接的那段 Claude Code 对话（框架落边界后据此告诉这里它是已知的）。
     */
    handoffTurn(sessionId, { path, signal } = {}) {
        return this.serial(sessionId, async () => {
            await this.deps.ready?.()
            if (typeof path !== 'string' || path === '') throw new Error('没有给交接文档的路径')
            const binding = (await this.deps.bindings.get(sessionId)) ?? {}
            let entry = this.live.get(sessionId)
            if (entry === undefined) {
                if (!binding.claudeSessionId) throw new Error('这个会话还没有 Claude Code 对话，没有可交接的内容')
                entry = this.open(sessionId, this.config.models[0]?.id ?? 'opus', binding.claudeSessionId, await this.prepare(sessionId, binding.claudeSessionId, binding))
            }
            const outcome = await this.runTurn(sessionId, entry, handoffTurnPrompt(path), [], { signal }, () => {}, { hidden: true })
            const text = String(outcome?.text ?? '').trim()
            if (text === '') throw new Error('Claude Code 没有交回交接文档')
            await this.deps.writeText(path, `${text}
`)
            const conversation = entry.claudeSessionId ?? binding.claudeSessionId ?? null
            await this.writeBinding(sessionId, { claudeSessionId: conversation, conversation: entry.conversation ?? binding.conversation ?? null })
            this.deps.logger?.info?.(`galatea-agent-sdk: ${sessionId} 切走前写了交接（${path}）`)
            return { conversation }
        })
    }

    /**
     * Claude Code 压缩过上下文（兜底的自动压缩、`/compact`）：请框架在 DSH 记录里落一个边界（`deps.land`），正文是它的摘要，
     * 替这段对话落（落下后经 `boundary.landed` 回来，记成已知）。不等：边界等 DSH 会话空下来才落，失败由框架报。
     */
    compacted(sessionId, entry, input) {
        const text = typeof input?.compact_summary === 'string' ? input.compact_summary.trim() : ''
        if (text === '' || typeof this.deps.land !== 'function') return
        const kind = input.trigger === 'auto' ? 'auto-compact' : 'compact'
        Promise.resolve()
            .then(() => this.deps.land(sessionId, { kind, text, ...entry.claudeSessionId ? { conversation: entry.claudeSessionId } : {} }))
            .then((result) => {
                if (result?.landed === false) this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 压缩后 DSH 记录的边界没落下：${result.reason}`)
            })
            .catch(error => this.deps.logger?.warn?.(`galatea-agent-sdk: ${sessionId} 压缩后请框架落边界出错：${describeError(error)}`))
    }

    nextEpoch(sessionId) {
        this.epochs.set(sessionId, (this.epochs.get(sessionId) ?? 0) + 1)
    }

    /**
     * 这个会话的上下文用量（给框架的上下文模块）：`{ tokens, window, epoch }`，进程不在时没有。
     * `epoch` 在开新对话、压缩时各变一次。
     */
    usageOf(sessionId) {
        const entry = this.live.get(sessionId)
        if (entry === undefined || typeof entry.contextTokens !== 'number') return null
        return { tokens: entry.contextTokens, window: this.config.contextWindow ?? null, epoch: this.epochs.get(sessionId) ?? 0 }
    }

    /** 这个会话的兜底压缩线：之后起的 query 用它，已经开着的 query 不变。 */
    setFallbackThreshold(tokens, sessionId) {
        if (!Number.isSafeInteger(tokens) || tokens <= 0) throw new TypeError('兜底压缩线要是正整数 token 数')
        if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('兜底压缩线要指定会话')
        this.fallbackWindows.set(sessionId, tokens)
    }

    /** profile 的零兜底线：保留原语义，之后的 query 不传 autoCompactWindow，而非回退本包的非零默认。 */
    clearFallbackThreshold(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('兜底压缩线要指定会话')
        this.fallbackWindows.set(sessionId, 0)
    }

    /** 记下这一轮用户消息带的图片；累计越过下一档时给出一条提醒（作为这一轮的附加上下文）。 */
    imageNotice(entry, prompt) {
        const found = imagesIn(Array.isArray(prompt) ? prompt : [])
        entry.images.count += found.count
        entry.images.bytes += found.bytes
        const step = this.config.imageRemindBytes ?? IMAGE_REMIND_BYTES
        if (step === 0) return []
        const level = Math.floor(entry.images.bytes / step)
        if (level <= entry.images.reminded) return []
        entry.images.reminded = level
        return [imageReminder(entry.images)]
    }

    /**
     * 会话的 Claude Code 进程现状：进程在不在、还在跑的后台任务数量与明细、是否在一轮之中、最近一次输出的时间。
     * 进程关着时都是空值。
     */
    activity(sessionId) {
        const entry = this.live.get(sessionId)
        if (entry === undefined) return { live: false, background: 0, backgroundJobs: [], busy: false, lastOutputAt: null }
        return {
            live: true,
            background: entry.background,
            backgroundJobs: [...entry.backgroundJobs],
            busy: entry.turn !== null || entry.waiter !== null,
            lastOutputAt: entry.lastOutputAt ?? null,
        }
    }

    /** 守护只收没有在跑的轮、待发请求或后台任务的子进程。 */
    reclaimIdle({ eligible, reportOnly }) {
        const reclaimed = []
        for (const [sessionId, entry] of this.live) {
            if (!eligible(sessionId) || this.serialize.pending(sessionId)
                || entry.turn !== null || entry.waiter !== null || entry.background > 0) continue
            if (!reportOnly) this.dispose(sessionId)
            reclaimed.push(sessionId)
        }
        return reclaimed
    }

    /**
     * 发送一条用户消息并等到回应它的 `result`；`prompt` 是文字或内容块数组，`onText` 收到这一轮依次写下的文字。
     * `hidden` 的一轮（压缩前的准备）回复不给用户，不带等着的提示。
     */
    async runTurn(sessionId, entry, prompt, context, options, onText, { hidden = false } = {}) {
        if (entry.exited) throw entry.exited
        clearTimeout(entry.idle)
        const opening = hidden ? [] : await this.openingTurn(sessionId, entry)
        if (entry.exited) throw entry.exited
        // 附提醒在框架核心：每轮把还没交到的交出去；这一轮成功结束、模型跑过才算交到，由核心在一轮结束时判。
        const attached = hidden ? [] : ((await this.deps.attachments?.(sessionId)) ?? []).map(item => item.text)
        const extra = [
            ...context, ...opening, ...this.imageNotice(entry, prompt), ...attached,
        ].join('\n\n')
        // 短的附加上下文走钩子；过长时随用户消息发送，放在用户的话前面，不被截断。
        const viaHook = extra.length <= HOOK_CONTEXT_CHARS
        if (!viaHook) {
            this.deps.logger?.info?.(`galatea-agent-sdk: ${sessionId} 的附加上下文 ${extra.length} 字，超过钩子安全长度，改随消息发送`)
            prompt = [{ type: 'text', text: `${CONTEXT_LEAD}\n${extra}` }, ...typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt]
        }
        entry.pendingContext = viaHook && extra !== '' ? extra : null
        const signal = options.signal
        entry.turnSignal = signal
        const onAbort = () => {
            entry.query.interrupt().catch(() => {})
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        return new Promise((resolve, reject) => {
            const done = () => {
                signal?.removeEventListener('abort', onAbort)
                entry.turnSignal = undefined
            }
            entry.waiter = {
                uuid: randomUUID(),
                dshTurn: options.dshTurn, signal,
                promptMessages: options.promptMessages ?? [],
                // 尚未经工具钩子交付的插话随本次请求结束，之后由收件箱继续交付。
                steerPending: [],
                acceptedIds: new Set(),
                deferredIds: new Set(),
                onText: (item, info) => { if (!signal?.aborted) onText(item, info) },
                // 交接这类隐藏的轮：一轮结束前的检查不判。
                hidden,
                settle: (value, turn) => {
                    done()
                    let outcome
                    try {
                        outcome = this.outcomeOf(sessionId, entry, value, turn)
                    } catch (error) {
                        reject(error)
                        return
                    }
                    resolve(outcome)
                },
                fail: (error) => {
                    done()
                    reject(error)
                },
            }
            entry.input.push({ ...userMessage(prompt), uuid: entry.waiter.uuid })
        })
    }

    /** 回应请求的 `result` 转为本轮结果；停止、换进程与失败抛出。 */
    outcomeOf(sessionId, entry, value, turn) {
        if (value.subtype !== 'success' || value.is_error) {
            const errors = value.errors ?? []
            const reason = value.result || errors.join('; ') || value.subtype
            const code = failureCode(reason, this.signalOf(entry, turn), this.usagePrefixes())
            if (GATE_CODES.includes(code)) {
                this.closeQuota(entry, turn)
                throw this.gateError()
            }
            const failure = new LlmError(`Claude Code 本轮失败：${reason}`, code)
            failure.resumeMissing = errors.some(text => /No conversation found/.test(text))
            if (failure.resumeMissing) this.dispose(sessionId)
            throw failure
        }
        return { text: value.result ?? '', candidates: turn?.candidates ?? [], usage: turnUsage(value.usage, turn?.usage) }
    }

    /**
     * 没有请求在等、也没有一轮在进行时开始计时，超时后关闭进程，下一轮按绑定续接。后台任务还在跑时
     * 按 `backgroundHours` 计时，免得关进程时一并停掉它们。
     */
    armIdle(sessionId, entry) {
        clearTimeout(entry.idle)
        if (this.live.get(sessionId) !== entry || entry.waiter !== null || entry.turn !== null) return
        const minutes = entry.background > 0 ? this.config.backgroundHours * 60 : this.config.idleMinutes
        entry.idle = setTimeout(() => {
            if (this.live.get(sessionId) === entry && entry.waiter === null && entry.turn === null) this.dispose(sessionId)
        }, minutes * 60_000)
        entry.idle.unref?.()
    }

    /** 关闭一个会话的进程，返回本次是否执行了关闭。 */
    dispose(sessionId) {
        const entry = this.live.get(sessionId)
        if (entry === undefined) return false
        this.live.delete(sessionId)
        clearTimeout(entry.idle)
        for (const resolve of entry.quietWaiters.splice(0)) resolve()
        entry.input.close()
        entry.query.close?.()
        return true
    }

    /** Agent 卸载才释放会话配置；dispose 只是 query 的寿命，不得删除跨 query 的线。 */
    releaseSession(sessionId) {
        this.dispose(sessionId)
        this.fallbackWindows.delete(sessionId)
    }

    /** 关闭全部进程。 */
    close() {
        this.closed = true
        this.quota.stop()
        for (const sessionId of [...this.live.keys()]) this.dispose(sessionId)
        this.fallbackWindows.clear()
        for (const opened of this.endpoints.values()) if (opened !== undefined) this.deps.closeToolEndpoint?.(opened.token)
        this.endpoints.clear()
    }

    /** SDK 的额度用完报错前缀（兜底认文字）；SDK 还没加载或没有导出时为空。 */
    usagePrefixes() {
        const prefixes = this.deps.loadSdk?.()?.USAGE_LIMIT_ERROR_PREFIXES
        return Array.isArray(prefixes) ? prefixes : []
    }

    /** 这一轮的额度信号：助手报错消息上的，或这一轮里报来的“被拒”。额度用完和账号用不了都优先用助手消息上的那个。 */
    signalOf(entry, turn) {
        if (turn?.signal?.kind === 'usage' || turn?.signal?.kind === 'account') return turn.signal
        const info = entry?.rejection
        if (info !== null && info !== undefined) {
            return { kind: 'usage', resetsAt: typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : null, rateLimitType: info.rateLimitType ?? null }
        }
        return turn?.signal ?? null
    }

    /** 按这一轮的信号关上额度闸门。 */
    closeQuota(entry, turn) {
        const signal = this.signalOf(entry, turn)
        if (signal?.kind === 'account') {
            // 账号用不了：没有恢复时间，原因就是 SDK 的错误码。
            this.quota.close({ model: entry?.model ?? null, cause: 'account', reason: signal.reason ?? null })
            return
        }
        this.quota.close({
            resetsAt: signal?.kind === 'usage' ? signal.resetsAt ?? null : null,
            rateLimitType: signal?.kind === 'usage' ? signal.rateLimitType ?? null : null,
            model: entry?.model ?? null,
        })
    }

    /** 闸门管着的失败（额度用完、账号用不了）：不交给 DSH 重试。 */
    gateError() {
        const record = this.quota.record
        if (record.cause === 'account') {
            return new LlmError(
                `Claude 账号用不了（${record.reason ?? '原因不明'}），等人处理（付款、重新登录或换号），号恢复后自动接着处理`,
                ACCOUNT_UNAVAILABLE,
                { status: 403 },
            )
        }
        const when = record.resetsAt === null ? '恢复时间不明' : `最晚 ${new Date(record.resetsAt).toISOString()} 恢复`
        return new LlmError(`Claude 额度用完（${record.rateLimitType ?? '类型不明'}，${when}），恢复后自动接着处理`, USAGE_LIMIT, { status: 429 })
    }

    /**
     * 经 SDK 的用量查询读额度窗口（不经模型）。`spawn` 为真且没有在跑的进程时，开一个不发任何输入的短暂进程查完就关。
     * @returns 各窗口（`usageWindows`），查不到或不可用时 `null`。
     */
    /**
     * 拉起 Claude Code 进程的唯一入口（会话进程、用量查询、额度探测、单次调用都经这里）：登录方式没选对时不拉起，
     * 抛出写明怎么改的错误，不悄悄用本机的登录。
     */
    startQuery(request) {
        const authProblem = this.deps.authProblem?.()
        if (authProblem) throw new LlmError(authProblem, 'AGENT_SDK_AUTH')
        return this.deps.loadSdk().query(request)
    }

    async readUsage({ spawn = false } = {}) {
        const live = [...this.live.values()].find(entry => !entry.exited && typeof entry.query?.[USAGE_METHOD] === 'function')
        const ask = query => Promise.race([
            query[USAGE_METHOD]({ skipBehaviors: true }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('用量查询超时')), 30_000).unref?.()),
        ])
        if (live !== undefined) return usageWindows(await ask(live.query))
        if (!spawn) return null
        const idle = textFeed()
        const query = this.startQuery({
            prompt: idle,
            options: { cwd: this.config.defaultCwd, model: this.quota.record.model ?? this.config.models[0]?.id ?? 'opus', env: this.deps.env(), tools: [], persistSession: false, permissionMode: 'dontAsk' },
        })
        if (typeof query?.[USAGE_METHOD] !== 'function') {
            idle.close()
            query?.close?.()
            return null
        }
        // 输出要有人读，进程才不会堵住；这里什么都不用。
        const drain = (async () => {
            for await (const value of query) void value
        })().catch(() => {})
        try {
            return usageWindows(await ask(query))
        } finally {
            idle.close()
            query.close?.()
            void drain
        }
    }

    /** 额度正常时的定期用量：只经在跑的进程查，不为此另开进程。 */
    pollUsage() {
        return this.readUsage({ spawn: false })
    }

    /**
     * 闸门关着时查一次恢复没有：先查用量（不经模型）；用量查不到时，按配置用被拒的模型发一次最小请求（不用工具、只一轮、不存记录）。
     * 账号用不了时不查用量（用量说明不了号能不能接请求），直接走模型探测。
     * @param cause - 这次停用的原因：`'account'` 时只走模型探测。
     * @returns `{ status: 'allowed'|'rejected'|'unknown', via, resetsAt?, rateLimitType?, cause?, reason?, windows? }`
     */
    async probeQuota({ model, rateLimitType, cause = 'usage' }) {
        // 登录方式没选对：不拉进程探，答不知道（定时探测不该因此报错）。
        if (this.deps.authProblem?.()) return { status: 'unknown', via: null }
        const config = this.quota.config
        if (config.usageQuery && cause !== 'account') {
            let windows = null
            try {
                windows = await this.readUsage({ spawn: true })
            } catch (error) {
                this.deps.logger?.debug?.(`galatea-agent-sdk: 用量查询失败：${describeError(error)}`)
            }
            if (windows !== null) {
                const limiting = rateLimitType !== null && windows[rateLimitType] !== undefined
                    ? [[rateLimitType, windows[rateLimitType]]]
                    : Object.entries(windows)
                const full = limiting.find(([, window]) => window.utilization >= 1)
                if (full === undefined) return { status: 'allowed', via: 'usage', windows }
                return { status: 'rejected', via: 'usage', resetsAt: full[1].resetsAt, rateLimitType: full[0], windows }
            }
        }
        if (!config.modelProbe) return { status: 'unknown', via: null }
        const query = this.startQuery({
            prompt: '只回复 ok。',
            options: {
                cwd: this.config.defaultCwd,
                model: model ?? this.config.models[0]?.id ?? 'opus',
                env: this.deps.env(),
                tools: [],
                maxTurns: 1,
                persistSession: false,
                permissionMode: 'dontAsk',
            },
        })
        const seen = { rejection: null }
        const turn = { signal: null }
        for await (const value of query) {
            if (value.type === 'rate_limit_event') {
                if (value.rate_limit_info?.status === 'rejected') seen.rejection = value.rate_limit_info
                continue
            }
            if (value.type === 'assistant') turn.signal = limitSignal(value, this.usagePrefixes()) ?? turn.signal
            if (value.type !== 'result') continue
            if (value.subtype === 'success' && !value.is_error) return { status: 'allowed', via: 'model' }
            const reason = value.result || value.subtype
            const signal = this.signalOf(seen, turn)
            const code = failureCode(reason, signal, this.usagePrefixes())
            if (code === ACCOUNT_UNAVAILABLE) {
                return { status: 'rejected', via: 'model', cause: 'account', reason: signal?.reason ?? null }
            }
            if (code === USAGE_LIMIT) {
                return { status: 'rejected', via: 'model', cause: 'usage', resetsAt: signal?.resetsAt ?? null, rateLimitType: signal?.rateLimitType ?? null }
            }
            return { status: 'unknown', via: 'model' }
        }
        return { status: 'unknown', via: 'model' }
    }

    /** 标题、压缩等辅助请求：一次性查询，不用工具，不保存会话。 */
    async oneShot(options) {
        if (this.quota.limited()) throw this.gateError()
        const query = this.startQuery({
            prompt: flattenForOneShot(options.messages, options.system),
            options: {
                cwd: this.config.defaultCwd,
                model: options.model,
                env: this.deps.env(),
                tools: [],
                maxTurns: 1,
                persistSession: false,
                permissionMode: 'dontAsk',
            },
        })
        const onAbort = () => {
            query.interrupt().catch(() => {})
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
        const startedAt = this.quota.now()
        const seen = { rejection: null, model: options.model }
        const turn = { signal: null }
        try {
            for await (const value of query) {
                if (value.type === 'rate_limit_event') {
                    if (value.rate_limit_info?.status === 'rejected') seen.rejection = value.rate_limit_info
                    this.quota.observeEvent(value.rate_limit_info, options.model)
                    continue
                }
                if (value.type === 'assistant') turn.signal = limitSignal(value, this.usagePrefixes()) ?? turn.signal
                if (value.type !== 'result') continue
                if (value.subtype !== 'success' || value.is_error) {
                    const reason = value.result || value.subtype
                    if (GATE_CODES.includes(failureCode(reason, this.signalOf(seen, turn), this.usagePrefixes()))) {
                        this.closeQuota(seen, turn)
                        throw this.gateError()
                    }
                    throw new LlmError(`Claude Code 辅助请求失败：${reason}`, 'AGENT_SDK_TURN_FAILED')
                }
                this.quota.succeeded(undefined, startedAt)
                return textChunks(value.result, value.usage)
            }
            throw new LlmError('Claude Code 辅助请求没有结果', 'AGENT_SDK_EXITED')
        } finally {
            options.signal?.removeEventListener('abort', onAbort)
        }
    }
}
