/**
 * 自省的纯逻辑：一轮的结果、下次间隔、醒来的输入（事实部分）、默认的起步模板。
 *
 * @module @loveandbeepbrother/dsh-galatea/reflection/rhythm
 */

/** 框架自带的起步模板（中性，不写死人设）；用户内容目录里有自己的模板时用那一份。和新建内容库时写进去的是同一份（`starter.js`）。 */
export { REFLECTION_TEMPLATE as STARTER_TEMPLATE, TIDY_TEMPLATE } from '../starter.js'

/** 给后台思考看的时刻，按核心的时区写（不用进程本地时区）。 */
const clockIn = timezone => time => new Date(time).toLocaleString('zh-CN', { hour12: false, timeZone: timezone })

/**
 * 醒来时框架填的事实。
 * @param options.last - 上一轮 `{ at, outcome, summary }`，没有时为 `null`。
 * @param options.continued - 这次是不是留在原对话接着上一次做（出错的那种要写明；被打断的照旧按 outcome 写）。
 * @param options.contributions - `[{ name, lines | null }]`，`null` 是这一轮读取失败。
 */
export function factsText({ now, last, continued, history = [], contact, pendingContacts, pendingTexts = [], range, contributions = [], timezone }) {
    const clock = clockIn(timezone)
    const lines = ['【后台思考】（系统安排，不是用户发言）', `现在是 ${clock(now)}。`]
    if (last === null) lines.push('这是第一次后台思考。')
    else if (last.outcome === 'yielded' || last.outcome === 'interrupted') lines.push(`上次被打断（${clock(last.at)} 开始），先接着把没做完的部分做完。`)
    else if (continued === true) lines.push(`上次后台思考（${clock(last.at)} 开始）以 ${last.outcome} 结束、没做完；这段对话里有它做到哪，先接着把没做完的部分做完。`)
    else lines.push(`上次后台思考结束于 ${clock(last.at)}（${last.outcome}）：${last.summary || '（没有留下小结）'}`)
    lines.push(...earlierRuns(last, history, clock))
    lines.push(`主动联系${contact.enabled ? '已开启' : '未开启'}；还没告诉用户的留言 ${pendingContacts} 条${pendingTexts.length > 0 ? '（各一行开头，别再留重复的）：' : '。'}`)
    for (const text of pendingTexts.slice(0, 10)) lines.push(`- ${Array.from(String(text).replace(/\s+/g, ' ').trim()).slice(0, 60).join('')}`)
    lines.push(`下次间隔可以在 ${range.min}–${range.max} 分钟之间。`)
    for (const { name, lines: contributed } of contributions) {
        if (contributed === null) lines.push(`${name} 这一轮读取失败。`)
        else if (contributed.length > 0) lines.push(`${name}：`, ...contributed.map(line => `- ${line}`))
    }
    return lines.join('\n')
}

function earlierRuns(last, history, clock) {
    const earlier = history.filter(item => last === null || item.at !== last.at).slice(0, 4)
    return earlier.length === 0 ? [] : [
        '最近几次里再往前的（新的在前）：',
        ...earlier.map(item => `- ${clock(item.at)}（${item.outcome}）：${Array.from(item.summary || '（没有留下小结）').slice(0, 120).join('')}`),
    ]
}

export function ownTimeFactsText({
    now, last, continued, history = [], hubUser = null, hubRunning = false,
    todaySends = [], lastSendAt = null, repliesAfterLastSend = null, range, timezone,
}) {
    const clock = clockIn(timezone)
    const lines = ['【自己的时间】（系统安排，不是用户发言）', `现在是 ${clock(now)}。`]
    if (last === null) lines.push('这是第一次自己的时间。')
    else {
        lines.push(`上次自己的时间结束于 ${clock(last.at)}（${last.outcome}）：${last.summary || '（没有留下小结）'}`)
        if (last.outcome === 'interrupted') lines.push('上次被打断，先接着把没做完的部分做完。')
        else if (continued) lines.push('上次异常结束；这段对话里有做到哪，先接着把没做完的部分做完。')
    }
    lines.push(...earlierRuns(last, history, clock))
    if (hubUser !== null) {
        const agoMinutes = Math.max(0, Math.round((now - hubUser) / 60_000))
        lines.push(`他最近一次在主会话说话是 ${clock(hubUser)}（约 ${agoMinutes} 分钟前）；主会话现在${hubRunning ? '正在运行（可能在陪他聊）' : '空闲'}。`)
    } else {
        lines.push(`主会话里暂时没看到他最近的发言；主会话现在${hubRunning ? '正在运行' : '空闲'}。`)
    }
    lines.push(todaySends.length === 0
        ? '今天在这个会话里还没给他发过私聊消息。'
        : `今天在这个会话里已给他发过 ${todaySends.length} 条私聊消息，上一条在 ${clock(todaySends.at(-1))}。`)
    if (lastSendAt !== null) {
        const items = repliesAfterLastSend?.items ?? []
        const more = repliesAfterLastSend?.more ?? 0
        if (items.length === 0) {
            lines.push(`上回在 ${clock(lastSendAt)} 主动发给他之后，他还没在主会话里说过话。`)
        } else {
            const quoted = items.map(item => `「${item}」`).join('；')
            lines.push(`上回在 ${clock(lastSendAt)} 主动发给他之后，他在主会话里说过的话（前 2 条，是不是接那条你自己看）：${quoted}${more > 0 ? `（之后还有 ${more} 条）` : ''}。`)
        }
    }
    lines.push(`结束时调用 assistant_own_time_done，用一两句话写下这次做了什么，并定下次多久以后再来（${range.min}–${range.max} 分钟之间）。`)
    return lines.join('\n')
}

/**
 * 编号为 `messageId` 的输入所在轮次及结束原因；不负责读取回复正文。
 * @returns `{ found: false }`（日志里还没有这条），`{ found: true, ended: false }`（那一轮还没结束），
 *   或 `{ found: true, ended: true, outcome, turn }`。
 */
export function turnOutcome(events, messageId) {
    let current = null
    let turn = null
    for (const event of events) {
        const data = event?.data
        if (event?.type === 'turn/start') {
            current = data?.turn ?? null
            continue
        }
        if (turn === null) {
            if (event?.type === 'user/message' && String(data?.id) === messageId) turn = current
            continue
        }
        if (event?.type === 'turn/end' && data?.turn === turn) {
            return { found: true, ended: true, outcome: data.reason?.kind ?? 'unknown', turn }
        }
    }
    return turn === null ? { found: false } : { found: true, ended: false }
}

/** 夹在允许范围里。 */
export const clampMinutes = (value, { min, max }) => Math.min(max, Math.max(min, Math.round(value)))
