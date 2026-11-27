/**
 * 执行方共用的轮账本：同一条用户消息只交给模型一次。
 *
 * Agent 循环每次要模型回复时，把整段消息历史交给执行方（Claude Code 执行方、CLI 执行方），执行方自己跑完一轮再交回。
 * DSH 失败后原样重发同一个请求重试，请求里没有“这是重试”的标记，所以认重试只能看请求本身：这次请求的最后一条消息
 * 和上次答过的请求一样，就是重试。本模块按会话记下“上次答过的”（`{ messageId, requestTail, outcome }`，
 * 只在内存里，Host 重启就没了，和 Claude Code 执行方一样），给出这一轮要不要交给模型、交给它什么：
 *
 * - 同一消息只交一次：重试时直接交回上次的结果，不交给模型；
 * - 补问：上次交出去的消息没答完（失败或被停止），这一轮请模型回答上一条，不重发原消息；
 * - 没开起来的从头交接：消息记成已发出了，CLI 却连对话都没开起来就失败了（没有对话编号、没有待交出的交接文档），
 *   模型没见过这段历史，从头交接。
 *
 * 消息编号在发送前就记下，失败也不退回：消息已经在 CLI 自己的记录里，可能已经执行了一半，重发会重复执行。
 * 待到交接文档真的交出去、新对话真的开起来，才把这一批记成已发出（`messageIdToSave`）；
 * 在那之前出了事（进程没起来、DSH 重启），下次连同交接文档原样重发这一批，不会丢。
 * “续接的对话找不到”不在这里判断：执行方认出后重置绑定（对话编号、`lastMessageId` 清空），再整轮重来一次。
 *
 * Claude Code 执行方在 `agent-sdk/adapter.js` 的 `converse` 里自己管着这套规矩（和它的常驻进程缠在一起）。
 * 这里是同一套判断抽出来的通用版，给 CLI 执行方用；Claude Code 执行方以后再改过来。
 * 缓存统一保存带 tag 的文字块、候选和身份信息；写入账本与跨函数交回的结果均为深拷贝。
 * 执行方收尾后可用 `amend` 把追加的显示块及完整轨迹写回缓存，供下一次重放。
 *
 * @module @loveandbeepbrother/dsh-galatea/executor/ledger
 */

import { randomUUID } from 'node:crypto'
import { PIECE_SEPARATOR } from './stream.js'

/** 缓存进出都用深拷贝：执行方重放时往里追加块、改候选，不能改到账本存的那份。 */
function copyOutcome(outcome) {
    return structuredClone(outcome)
}

/** 块必须是 `{ text, tag }`：交字符串的旧调用方当场出错，不让对象被拼成 `[object Object]` 混进正文。 */
function validatePieces(pieces) {
    if (!Array.isArray(pieces)) throw new TypeError('pieces 必须是数组')
    for (const piece of pieces) {
        if (piece === null || typeof piece !== 'object' || Array.isArray(piece) || typeof piece.text !== 'string' || typeof piece.tag !== 'string' || piece.tag.length === 0) {
            throw new TypeError('每一块都要有字符串 text 和非空字符串 tag')
        }
    }
}

/** 上次交出去的消息没答完时，这一轮请模型说的话（和 Claude Code 执行方那句一样）。 */
export const REASK_PROMPT = '请回答我的上一条消息。'

/**
 * 按会话记“上次答过的”：只在内存里，Host 重启就没了。
 * @returns 冻结的 `{ decide, finish, amend, forget }`。
 */
export function createTurnLedger() {
    /** 会话编号 → 上次答过的 `{ messageId, requestTail, outcome }`。 */
    const answered = new Map()

    /**
     * 这一轮交不交给模型。
     * @param sessionId - 会话编号。
     * @param request - `plan` 是 `planTurn` 交回的计划；`requestTail` 是这份请求最后一条消息的编号（没有为 `null`）；
     *   `lastMessageId` 是绑定里记的已交给 CLI 的最后一条消息编号；`conversationId` 是绑定里记的 CLI 对话编号；
     *   `handoff` 是绑定里待交出的交接文档（没有为 `null`）；`replan` 交回从头交接的计划，可以不给。
     * @returns `{ kind: 'replay', outcome }` 深拷贝重放上次的结果；`{ kind: 'none' }` 没有新输入、也从没交过消息；
     *   `{ kind: 'reask', plan }` 请模型回答上一条（执行方发 `REASK_PROMPT`）；`{ kind: 'send', plan }` 正常交这一轮。
     */
    function decide(sessionId, { plan, requestTail, lastMessageId, conversationId, handoff, replan }) {
        // 这一轮有没有真正的提问：参考轮的输入是别的插件放进来的，不算。
        const noQuestion = plan.promptIds.length === 0 || plan.reference === true
        // 消息记成已发出了，CLI 却连对话都没开起来就失败了：模型没见过这段历史，从头交接。
        let turn = plan
        if (noQuestion && !conversationId && !handoff && typeof replan === 'function') turn = replan()
        if (noQuestion) {
            const last = answered.get(sessionId)
            if (last !== undefined && requestTail !== null && last.requestTail === requestTail) return { kind: 'replay', outcome: copyOutcome(last.outcome) }
            if (turn.promptIds.length === 0) {
                if (!lastMessageId) return { kind: 'none' }
                if (last !== undefined && last.messageId === lastMessageId) return { kind: 'replay', outcome: copyOutcome(last.outcome) }
            }
        }
        if (turn.promptIds.length === 0) return { kind: 'reask', plan: turn }
        return { kind: 'send', plan: turn }
    }

    /**
     * 这一轮的结果：用带 tag 的文字块拼出全文，并记成这个会话上次答过的统一缓存。
     * @param sessionId - 会话编号。
     * @param request - `plan` 交出去的计划；`requestTail` 这份请求最后一条消息的编号；
     *   `pieces` 是 `{ text, tag }` 文字块；`outcome` 执行方跑完的结果。
     * @returns 带统一缓存字段的结果深拷贝；空块时以全文补一块，全文和块都空时不补。
     */
    function finish(sessionId, { plan, requestTail, pieces, outcome }) {
        validatePieces(pieces)
        const own = pieces.length > 0
            ? pieces
            : (outcome.text ?? '') === ''
                ? []
                : [{ text: outcome.text, tag: randomUUID() }]
        const full = {
            ...outcome,
            text: own.map(piece => piece.text).join(PIECE_SEPARATOR),
            pieces: own,
            candidates: outcome.candidates ?? [],
            tags: outcome.tags ?? [],
        }
        const stored = copyOutcome(full)
        answered.set(sessionId, { messageId: plan.lastMessageId, requestTail, outcome: stored })
        return copyOutcome(stored)
    }

    /**
     * 收尾后把追加块后的完整结果写回缓存；requestTail 已指向新一轮时不覆盖新结果。
     * @param sessionId - 会话编号。
     * @param request - `requestTail` 是本次请求末尾编号；`outcome` 是追加块后的完整结果。
     * @returns 更新成功为 `true`，会话未保存或请求末尾不匹配为 `false`。
     */
    function amend(sessionId, { requestTail, outcome }) {
        const last = answered.get(sessionId)
        if (last === undefined || last.requestTail !== requestTail) return false
        validatePieces(outcome.pieces)
        const amended = {
            ...outcome,
            text: outcome.pieces.map(piece => piece.text).join(PIECE_SEPARATOR),
            candidates: outcome.candidates ?? [],
            tags: outcome.tags ?? [],
        }
        last.outcome = copyOutcome(amended)
        return true
    }

    /** 忘掉这个会话上次答过的（会话删了、绑定重置时用）。 */
    function forget(sessionId) {
        answered.delete(sessionId)
    }

    return Object.freeze({ decide, finish, amend, forget })
}

/**
 * 执行绑定里该记的 `lastMessageId`。
 *
 * 没有待交出的交接文档时就是这一轮的计划记到哪一条。有交接文档时，只有这一轮已经交出、而且新对话真的开起来了
 * 才记这一轮；否则还是原来那条：在这一批真正落地之前出了事，下次连同交接文档原样重发，不会丢。
 * @param request - `plan` 这一轮的计划；`previous` 绑定里原来记的那一条；`handoff` 待交出的交接文档（没有为 `null`）；
 *   `delivered` 这一轮是否已经交出；`opened` 新对话是否已经开起来（CLI 报来了对话编号）。
 * @returns 该写进绑定的 `lastMessageId`。
 */
export function messageIdToSave({ plan, previous, handoff, delivered, opened }) {
    if (!handoff) return plan.lastMessageId
    return delivered && opened ? plan.lastMessageId : previous ?? null
}
