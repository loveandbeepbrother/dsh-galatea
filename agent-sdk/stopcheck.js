/**
 * 一轮结束前的核对里只跟 Claude Code 有关的部分：认 Claude Code 交回来的 Stop 钩子反馈、
 * 从 Claude Code 的会话记录按阶段算这一轮的用量。
 *
 * 合成要求、一轮拦几次、每项一轮拦一次都由框架核心的 `core.hooks` 记（见 `framework/core/hooks.js`）：各项核对登记在
 * 它的 `turnEnd`、`turnSettled` 上，执行方只把核心交回的要求交给 Claude Code。
 *
 * @module @loveandbeepbrother/dsh-galatea-agent-sdk/stopcheck
 */

/** Claude Code 把 Stop 钩子的 `reason` 作为一条用户消息交给模型时的开头。 */
export const STOP_FEEDBACK_LEAD = 'Stop hook feedback:'

/** Claude Code 交来的用户消息是不是 Stop 钩子的反馈。 */
export function isStopFeedback(message) {
    const content = message?.message?.content
    const text = typeof content === 'string' ? content
        : Array.isArray(content) ? content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : ''
    return text.trimStart().startsWith(STOP_FEEDBACK_LEAD)
}

/** 工具结果里看得出的经历、记忆、便签、文档编号（只记编号，不记正文）。 */
export function refsIn(text) {
    const found = String(text ?? '').match(/\b(?:dsh|cc|doc|mem|note|memory)[-:][A-Za-z0-9][A-Za-z0-9:._\-]{3,}/g) ?? []
    return [...new Set(found.map(ref => ref.replace(/[.:]+$/, '')))].slice(0, 40)
}

/** 工具结果的文字（只用来数字数、找编号）。 */
export function toolResultText(content) {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map(block => (block?.type === 'text' ? block.text : '')).join('\n')
    return ''
}

const emptyPhase = () => ({ requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })

/**
 * 从 Claude Code 的会话记录（jsonl 全文）里按阶段算这一轮的用量：开头到第一次反馈是草稿阶段，之后是核对阶段。
 * 同一次请求的几条记录带同一个 `message.id`，只算一次（取最后一条的用量，流式写入时它是最终值）。
 * @param starts - 这一轮的用户消息 uuid（找不到时从第一次反馈往前找最近一条不是工具结果的用户消息）。
 * @returns `{ draft, check }`，或 `null`（记录里找不到这一轮的反馈）。
 */
export function phaseUsage(text, { starts = [], feedbacks = 1 } = {}) {
    const lines = []
    for (const line of String(text ?? '').split('\n')) {
        if (line.trim() === '') continue
        try {
            lines.push(JSON.parse(line))
        } catch {
            // 正在写的最后一行可能不完整。
        }
    }
    const feedbackAt = []
    lines.forEach((entry, index) => {
        if (entry?.type === 'user' && isStopFeedback(entry)) feedbackAt.push(index)
    })
    if (feedbackAt.length < feedbacks) return null
    // 这一轮的反馈是最后 `feedbacks` 条；第一条之前、这一轮开始之后是草稿阶段。
    const first = feedbackAt[feedbackAt.length - feedbacks]
    let start = -1
    for (let index = first - 1; index >= 0; index--) {
        const entry = lines[index]
        if (entry?.type !== 'user') continue
        if (starts.includes(entry.uuid)) {
            start = index
            break
        }
        const content = entry.message?.content
        const toolResult = Array.isArray(content) && content.some(block => block?.type === 'tool_result')
        if (start === -1 && !toolResult && entry.isMeta !== true && !isStopFeedback(entry)) start = index
    }
    const phases = { draft: new Map(), check: new Map() }
    for (let index = Math.max(start, 0); index < lines.length; index++) {
        const entry = lines[index]
        if (entry?.type !== 'assistant' || typeof entry.message?.id !== 'string' || entry.message.usage === undefined) continue
        if (entry.isSidechain === true) continue
        ;(index < first ? phases.draft : phases.check).set(entry.message.id, entry.message.usage)
    }
    const sum = (map) => {
        const total = emptyPhase()
        for (const usage of map.values()) {
            total.requests += 1
            total.inputTokens += usage.input_tokens ?? 0
            total.outputTokens += usage.output_tokens ?? 0
            total.cacheReadTokens += usage.cache_read_input_tokens ?? 0
            total.cacheWriteTokens += usage.cache_creation_input_tokens ?? 0
        }
        return total
    }
    return { draft: sum(phases.draft), check: sum(phases.check) }
}
