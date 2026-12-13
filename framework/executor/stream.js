/**
 * 执行方的 LLM 适配器共用的外壳：一轮写下的文字按段交给 DSH，同一会话的轮次串行。
 *
 * Claude Code 执行方和 CLI 执行方都是 DSH Agent 循环下的一个 LLM 适配器，一轮由执行方自己跑完，
 * 写下的每段文字（两次工具调用之间的一段）到达即作为一个文字块交出：渠道只把最后一块发到手机，中间的过程留在桌面。
 *
 * @module @loveandbeepbrother/dsh-galatea/executor/stream
 */

/** DSH 按提供方策略重试的失败类别：断网、短暂限流、服务端错误。闸门管的两类（额度用完、账号用不了）不在其中，恢复后由闸门唤醒会话。 */
export const RETRYABLE_CODES = Object.freeze(['TRANSPORT', 'RATE_LIMIT', 'SERVER'])

/** 一轮里各段文字连成回复时的分隔。 */
export const PIECE_SEPARATOR = '\n\n'

/** 一段文字作为一个完整文字块。 */
export function* textBlock(index, text) {
    yield { type: 'block-start', index, blockType: 'text' }
    yield { type: 'text-delta', index, text }
    yield { type: 'block-end', index, block: { type: 'text', text } }
}

/** 一轮回复的队列：`push` 文字或带段身份的项、`close` 结束，读取方按顺序取。 */
function replyFeed() {
    const items = []
    let wake = null
    let closed = false
    return {
        push(item) {
            items.push(item)
            wake?.()
        },
        close() {
            closed = true
            wake?.()
        },
        async *[Symbol.asyncIterator]() {
            while (true) {
                if (items.length > 0) {
                    yield items.shift()
                    continue
                }
                if (closed) return
                await new Promise(resolve => { wake = resolve })
                wake = null
            }
        },
    }
}

export { replyFeed as textFeed, replyFeed as taggedFeed }

/**
 * 把执行方的实时文字、补尾和最终显示段按实际出块顺序交给 DSH。
 * 身份在流结束时才合并，因为执行方可能在生成过程中才确认某个 tag 是草稿。
 */
export async function* streamText({ feed, run, tagInfo = new Map(), tail = () => null, display = () => null, complete, usageOf = value => value }) {
    const mapping = []
    const emitted = []
    let originalError
    let completeAttempted = false
    let outcome

    function* emit(item, role = null) {
        const piece = mapping.length
        mapping.push({ piece, tag: item.tag, ...(role === null ? {} : { role }) })
        emitted.push(item)
        yield* textBlock(piece, item.text)
    }

    try {
        let streamed = false
        for await (const item of feed) {
            streamed = true
            yield* emit(item)
        }

        outcome = await run
        if (!streamed) {
            for (const item of outcome.pieces ?? []) yield* emit(item)
        }

        const tailPiece = await tail(outcome, emitted)
        if (tailPiece !== null && tailPiece !== undefined) yield* emit(tailPiece)

        const displayPiece = await display(outcome)
        if (displayPiece !== null && displayPiece !== undefined) yield* emit(displayPiece, 'display')

        if (mapping.length === 0) yield* emit({ text: '', tag: `empty-${mapping.length}` })

        const resolved = mapping.map(item => {
            const info = item.role === 'display' ? null : tagInfo.get(item.tag)
            return {
                piece: item.piece,
                tag: item.tag,
                role: item.role ?? info?.role ?? 'answer',
                hookTurn: info?.hookTurn ?? null,
                ...(info?.recalled === true ? { recalled: true } : {}),
            }
        })
        completeAttempted = true
        await complete?.(resolved)

        const usage = usageOf(outcome.usage)
        if (usage !== undefined) yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'stop' } }
    } catch (error) {
        originalError = error
        throw error
    } finally {
        if (!completeAttempted && complete) {
            completeAttempted = true
            const resolved = mapping.map(item => {
                const info = item.role === 'display' ? null : tagInfo.get(item.tag)
                return {
                    piece: item.piece,
                    tag: item.tag,
                    role: item.role ?? info?.role ?? 'answer',
                    hookTurn: info?.hookTurn ?? null,
                    ...(info?.recalled === true ? { recalled: true } : {}),
                }
            })
            try {
                await complete(resolved)
            } catch (error) {
                if (originalError === undefined) throw error
            }
        }
    }
}

/**
 * 同一会话的轮次串行执行：上一轮不论成败结束后才开始下一轮。
 * @returns `serial(sessionId, task)` 交回 `task` 的结果，`serial.pending(sessionId)` 查有没有尚未完成的请求。
 */
export function createSerial() {
    const chains = new Map()
    function serial(sessionId, task) {
        const previous = chains.get(sessionId) ?? Promise.resolve()
        const run = previous.then(task, task)
        const settled = run.then(() => {}, () => {})
        chains.set(sessionId, settled)
        settled.then(() => {
            if (chains.get(sessionId) === settled) chains.delete(sessionId)
        })
        return run
    }
    serial.pending = sessionId => chains.has(sessionId)
    return serial
}
