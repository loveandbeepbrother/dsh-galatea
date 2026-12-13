const NUMBERED_ITEM = /^(\s*)(?:\*\*\s*)?(\d+)[.、)）]/
const INLINE_FIRST_ITEM = /^(\s*)(.+?)[:：]\s*(?:\*\*\s*)?1[.、)）]/
const SECTION_HEADING = /^\s*(?:#{1,6}\s|\*\*.+\*\*\s*$)|^\S.*[:：]\s*$/
const DIRECT_REQUEST = /(?:要|请|等|需要|麻烦|留给|交由|待|给)你(?:定|拍板|确认|决定|选|挑|答|回)(?![过了好完])/
const DECISION_REQUEST = /(?:(?:你定|你拍板|你来定|你决定|你确认)(?![过了好完])|问你|请确认|待确认|待拍板|供你定|几件事.*你.*(?:定|确认|拍板)(?![过了好完]))/
const REPORT = /我自己定了|我定了|结论如下|今天做了|已完成|改动如下|排查了/

export function detectPendingDecisions(replyText) {
    let lead = ''
    let count = 0
    let listIndent = 0
    let subIndent = null
    let latest = null
    for (const line of replyText.split(/\r?\n/)) {
        if (line.trim() === '') continue
        const item = line.match(NUMBERED_ITEM)
        const inline = item ? null : line.match(INLINE_FIRST_ITEM)
        const indent = item ? item[1].length : inline ? inline[1].length : 0
        const number = item ? Number(item[2]) : inline ? 1 : null
        if (subIndent !== null) {
            if (indent >= subIndent) continue
            subIndent = null
        }
        if (count > 0 && number === 1 && indent > listIndent) {
            subIndent = indent
            continue
        }
        if (number === 1) {
            const intro = inline?.[2] ?? lead
            count = !REPORT.test(intro) && (DIRECT_REQUEST.test(intro) || DECISION_REQUEST.test(intro)) ? 1 : 0
            listIndent = indent
        } else if (count > 0 && number === count + 1) {
            count += 1
            latest = count
        } else if (number !== null || SECTION_HEADING.test(line)) {
            count = 0
        }
        lead = number === null ? line : ''
    }
    return latest === null ? null : { count: latest }
}

export function formatAnswerMappingHint(count) {
    return `（程序提示，不是用户发言）他这条可能是在回答你上一条里的 ${count} 件事。先逐件写下他的原话和你的读法；没答到的，或者有两种读法的，回去问他，不要替他定；转给别的会话时附上他的原话。`
}

export function createAnswerMapping({ roleOf, replies, routes, resolveProvenance }) {
    const sessions = new Map()

    function stateOf(sessionId) {
        if (!sessions.has(sessionId)) {
            sessions.set(sessionId, { pending: null, lastSettledTurn: -1, settling: undefined })
        }
        return sessions.get(sessionId)
    }

    function queueTurnEnd(sessionId, finish) {
        if (roleOf(sessionId) !== 'hub') return finish()
        const state = stateOf(sessionId)
        const job = Promise.resolve(state.settling).then(finish)
        // 收尾异常由事件调用方报告，后续轮照常读状态和排队。
        state.settling = job.catch(() => {})
        return job
    }

    async function onTurnSettled(sessionId, turn) {
        if (roleOf(sessionId) !== 'hub') return
        const state = stateOf(sessionId)
        if (!(turn > state.lastSettledTurn)) return
        state.lastSettledTurn = turn

        const reply = await replies.replyOf(sessionId, turn)
        const routed = routes.get(sessionId, turn)
        if (reply.kind === 'reply' && typeof reply.text === 'string' && reply.text.trim() !== ''
            && routed !== null && routed.route?.to !== 'none') {
            const match = detectPendingDecisions(reply.text)
            state.pending = match === null ? null : { count: match.count, turn }
        }
    }

    async function onTurnStart(input) {
        if (roleOf(input.sessionId) !== 'hub' || input.origin === 'self') return {}
        const state = sessions.get(input.sessionId)
        if (state === undefined) return {}
        await state.settling
        if (state.pending === null) return {}
        const fromUser = input.messages?.some(message => message?.source?.intent === 'prompt'
            && resolveProvenance(message).speaker.kind === 'user')
        return fromUser ? { context: formatAnswerMappingHint(state.pending.count) } : {}
    }

    return { queueTurnEnd, onTurnSettled, onTurnStart }
}
