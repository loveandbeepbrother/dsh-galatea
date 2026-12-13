/**
 * 一轮的回复往哪去：核心只记下，出口按它发。
 *
 * 一轮第一步的 pre-step 里，核心认出开启这一轮的那条消息（`trigger`），按它声明的去向（`source.reply`，
 * 没声明就按 kind 登记的，再没有就是 `{to:'origin'}`）写进核心存储域。
 * 出口经 `turnRoute` 读取，Host 重启后仍可按轮查询。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/routes
 */

import { recordId } from './attach.js'

const ORIGIN = Object.freeze({ to: 'origin' })

/** 官方首步先领完 next-step，再领至多一条 next-turn；只认后者为物理开轮输入。 */
export function physicalOpener(batch, fromNextStep) {
    const last = batch.at(-1)
    return last === undefined || fromNextStep.has(String(last.id)) ? undefined : last.id
}

/** 这条触发消息声明的回复去向。 */
export function routeOf(message, declarationOf) {
    return message?.source?.reply ?? declarationOf(message?.source?.kind, message?.source?.form)?.reply ?? ORIGIN
}

export const routeRecordId = (sessionId, turn) => recordId('route', sessionId, turn)

const validTurn = (sessionId, turn) => typeof sessionId === 'string' && sessionId !== '' && Number.isSafeInteger(turn) && turn >= 0

export function createRoutes(table, { now = Date.now } = {}) {
    const failed = new Map()
    return {
        async record(sessionId, { turn, trigger, route }) {
            if (!validTurn(sessionId, turn) || (trigger !== null && typeof trigger !== 'string')
                || route === null || typeof route !== 'object' || Array.isArray(route)) {
                throw new TypeError('回复去向需要有效的会话、轮次、触发消息与去向')
            }
            const key = routeRecordId(sessionId, turn)
            const snapshot = { turn, trigger, route: structuredClone(route) }
            try {
                await table.put(key, { sessionId, ...snapshot, at: now() })
                failed.delete(key)
            } catch (error) {
                failed.set(key, snapshot)
                throw error
            }
        },
        get(sessionId, turn) {
            if (!validTurn(sessionId, turn)) return null
            const key = routeRecordId(sessionId, turn)
            const row = failed.get(key) ?? table.get(key)
            return row === undefined ? null : { turn: row.turn, trigger: row.trigger, route: structuredClone(row.route) }
        },
    }
}
