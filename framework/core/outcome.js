/**
 * 一轮的结果 `core.outcomeOf`：回复、不发、等待。由日志现算，不另写事件。
 *
 * - `completed` 的轮有结果；到了输出上限的轮（`max-tokens`）照常判，回复带 `truncated: true`，
 *   出口发的时候在末尾注明"回复被截断"（截断的文字发出去比什么都不发好）。被中止、出错、强杀后补上的轮返回 `null`；
 *   半截的回复（`interrupted`）不算。
 * - 判定的是这一轮的最终文字：最后一条模型回复里、最后一个边界之后的那一段，也就是手机实际收到的那一段。
 *   边界是工具调用和钩子拦截：被拦下的那段本来就判定为"还不能算最终"。执行方把两个边界之间写下的文字各交成一个文字块
 *   （Claude Code 的工具在它自己那边跑，日志里没有工具调用块；钩子拦下以后续做的是新的一段），所以最终文字是
 *   最后一次工具调用之后的最后一个文字块。渠道发有渠道输入的一轮时取的也是最后一个文字块，两边是同一个定义。
 *   它恰好等于标记串才算不发或等待；正文里提到标记串不算。最后一次工具调用之后没有文字的，判成不发。
 *   被核对拦过、拦下后只写了照发标记或什么都没写的，最终文字是被拦下的草稿（见 `turnReply`）。
 * 默认读法由 `defaultReply` 交出，核心的 `replyOf` 对没有核对记录的轮就按它读。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/outcome
 */

import { HOOK_MESSAGE_SOURCE, STOP_SENTINEL } from './hooks.js'

/** 这一轮不发到手机时的整条回复。 */
export const NO_SEND_MARKERS = Object.freeze(['[不发]', '【不发】'])
/** 这一轮等对方接着说时的整条回复。 */
export const WAIT_MARKERS = Object.freeze(['[等待]', '【等待】'])

/** 最后一条模型回复里，最后一个边界之后的文字：最后一次工具调用之后的最后一个有内容的文字块。 */
export function finalText(message) {
    const blocks = message?.content ?? []
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
        const block = blocks[index]
        if (block?.type === 'tool-call') return ''
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') return block.text
    }
    return ''
}

/** 每份事件数组按轮建的索引，见 `turnIndex`。 */
const turnIndexes = new WeakMap()

/**
 * 一份事件数组的按轮索引：每轮第一条 `turn/end` 的下标、第一条 `assistant/message` 的下标。
 * 渠道一次要对同一份日志问每一轮的回复，每轮都从头扫，读的工夫就随轮数平方增长（几千轮的会话一次卡住主线程一分钟）。
 * 同一份数组只扫一次；建完以后被追加过（长度变了）就重建，日志只追加。
 */
function turnIndex(events) {
    const cached = turnIndexes.get(events)
    if (cached?.length === events.length) return cached
    const index = { length: events.length, ends: new Map(), firstReplies: new Map() }
    for (let at = 0; at < events.length; at += 1) {
        const event = events[at]
        const turn = event?.data?.turn
        if (event?.type === 'turn/end' && !index.ends.has(turn)) index.ends.set(turn, at)
        if (event?.type === 'assistant/message' && !index.firstReplies.has(turn)) index.firstReplies.set(turn, at)
    }
    turnIndexes.set(events, index)
    return index
}

/** 这一轮的 `turn/end` 事件；还没有时交 undefined。 */
export function turnEndOf(events, turn) {
    const at = turnIndex(events).ends.get(turn)
    return at === undefined ? undefined : events[at]
}

/**
 * 这一轮模型交出的回复（还没判不发、等待）。
 * - 只看这一轮完整的模型回复（`assistant/message`，`data.turn === turn`，`data.interrupted !== true`），取各自的最终文字（`finalText`）。
 * - 这一轮里被核对拦过：在这一轮的第一条模型回复之后、这一轮的 `turn/end` 之前，出现了 `user/message`，并且它的 `data.source.kind === HOOK_MESSAGE_SOURCE`。
 *   每出现一条这样的消息算拦下一次；这次的草稿是它前面最近那条模型回复的最终文字。
 * - 最后一次拦下以后，模型最后写的（`final`）去掉首尾空白后正好是照发标记 `[照发]`，或者是空的（包括拦下后再没有模型回复），`text` 就是最后一次拦下的草稿；否则 `text` 是 `final`。
 * - 没被拦过时，`text` 和 `final` 都是最后一条模型回复的最终文字；显式 `input-consumed` 段不参与回答选择。
 * @param events - 会话的日志事件。
 * @param turn - 第几轮。
 * @param options.pieces - 执行方交给核心的本轮段身份（含 step 与 piece）。
 * @returns `{ text, final, drafts }`：`drafts` 是每次拦下的草稿，按先后排，没拦过是空数组；这一轮没有完整的模型回复时交回 null。
 */
export function turnReply(events, turn, { pieces = [] } = {}) {
    const { ends, firstReplies } = turnIndex(events)
    const endAt = ends.get(turn)
    // 这一轮第一条模型回复之前的事件改变不了结果（拦截只在有过回复以后才算），从它开始读，读到这一轮的 turn/end。
    const from = firstReplies.get(turn)
    if (from === undefined || (endAt !== undefined && endAt < from)) return null
    const drafts = []
    /** 最后一条完整模型回复的最终文字。 */
    let last
    /** 最后一次拦下以后模型最后写的；拦下后还没写过是 undefined。 */
    let afterBlock
    for (let at = from; at < events.length; at += 1) {
        const event = events[at]
        if (event?.type === 'assistant/message' && event.data?.turn === turn && event.data.interrupted !== true) {
            // 只有执行方声明的消费段不参与回答；真正的空回答仍会覆盖前文。
            const consumed = pieces.filter(piece => piece.step === event.data.step && piece.role === 'input-consumed')
            if (consumed.some(piece => piece.piece === null)) continue
            const blocks = event.data.message?.content ?? []
            const content = blocks.filter((_, index) => !consumed.some(piece => piece.piece === index))
            if (blocks.length > 0 && content.length === 0) continue
            last = finalText({ ...event.data.message, content })
            if (drafts.length > 0) afterBlock = last
        }
        if (last !== undefined && event?.type === 'user/message' && event.data?.source?.kind === HOOK_MESSAGE_SOURCE) {
            const previous = drafts.at(-1)
            drafts.push(previous !== undefined && (last.trim() === '' || last.trim() === STOP_SENTINEL) ? previous : last)
            afterBlock = undefined
        }
        if (at === endAt) break
    }
    if (last === undefined) return null
    const final = drafts.length === 0 ? last : afterBlock ?? ''
    const trimmed = final.trim()
    const text = drafts.length > 0 && (trimmed === '' || trimmed === STOP_SENTINEL) ? drafts.at(-1) : final
    return { text, final, drafts }
}

/** 取这一轮的结束原因；还没有 turn/end 时交 null。 */
export function endReasonOf(events, turn) {
    return turnEndOf(events, turn)?.data?.reason?.kind ?? null
}

/** 将已取出的正文按不发、等待或普通回复分类。 */
export function classifyReply(text, { truncated } = {}) {
    const trimmed = text.trim()
    if (trimmed === '' || NO_SEND_MARKERS.includes(trimmed)) return { kind: 'silent' }
    if (WAIT_MARKERS.includes(trimmed)) return { kind: 'wait' }
    return { kind: 'reply', text: trimmed, ...truncated ? { truncated: true } : {} }
}

/** 按没有核对记录的默认读法交出完整回复结果。 */
export function defaultReply(events, turn, options) {
    const reason = endReasonOf(events, turn)
    if (reason === null) return { kind: 'open' }
    if (reason !== 'completed' && reason !== 'max-tokens') return { kind: 'unavailable', cause: reason }
    const reply = turnReply(events, turn, options)
    if (reply === null) return { kind: 'silent' }
    return classifyReply(reply.text, { truncated: reason === 'max-tokens' })
}

/** 这一轮里模型确实跑过（有完整的模型回复）。 */
export function modelRan(events, turn) {
    return events.some(event => event?.type === 'assistant/message' && event.data?.turn === turn && event.data.interrupted !== true)
}
