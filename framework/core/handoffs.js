import { recordId } from './attach.js'

export const handoffRecordId = (sessionId, document) => recordId('handoff', sessionId, document)

const nonempty = value => typeof value === 'string' && value !== ''

export function createHandoffs(table, { now = Date.now } = {}) {
    const failed = new Map()
    return {
        async record(sessionId, { document, compactionId }) {
            if (!nonempty(sessionId) || !nonempty(document) || !nonempty(compactionId)) {
                throw new TypeError('交接截止点需要非空的会话、文档与压缩编号')
            }
            const key = handoffRecordId(sessionId, document)
            try {
                await table.put(key, { sessionId, document, compactionId, at: now() })
                failed.delete(key)
            } catch (error) {
                failed.set(key, compactionId)
                throw error
            }
        },
        async clear(sessionId, document) {
            if (!nonempty(sessionId) || !nonempty(document)) {
                throw new TypeError('清除交接截止点需要非空的会话与文档')
            }
            const key = handoffRecordId(sessionId, document)
            try {
                await table.delete(key)
                failed.delete(key)
            } catch (error) {
                failed.set(key, null)
                throw error
            }
        },
        compactionOf(sessionId, document) {
            if (!nonempty(sessionId) || !nonempty(document)) return null
            const key = handoffRecordId(sessionId, document)
            if (failed.has(key)) return failed.get(key)
            return table.get(key)?.compactionId ?? null
        },
    }
}
