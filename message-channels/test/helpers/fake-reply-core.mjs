/**
 * development_fake：Host 测试没有钩子记录，回复与明确不发/等待决定都按真实核心读取事件。
 * 默认是无事件的会话；可注入按 sessionId 取事件的函数，也接受调用方提供的本轮快照。
 */
import { createReplies } from '../../../framework/core/replies.js'

export function createFakeReplyCore(eventsOf = () => []) {
    const replies = createReplies({ table: () => ({ entries: () => [] }) }, { readEvents: eventsOf })
    return {
        replyOf: (sessionId, turn, events) => replies.replyOf(sessionId, turn, events),
        replyDecisionOf: (sessionId, turn, events) => replies.decisionOf(sessionId, turn, events),
    }
}
