/**
 * team 成员的“换新对话”：判断什么时候换、写交接文档、调 handoff、失败时报告。
 *
 * 成员是长期会话，审核一个会话审了几批合流以后上下文越堆越长，每一步都要重读
 * 十几万 token；中途换模型时整段历史还会不走缓存重发一遍。换一次对话就把这两笔
 * 开销清掉，所以只在两个时刻换：一批合流都处理完了，或者成员换了 provider / model。
 *
 * 换新对话本身由别的模块做，这里管的是判断和文档：把还在等这个成员的条目写成交接
 * 文档，交出去，换不成就报一条，不替它重试。
 */

import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
export const CLOSED = Object.freeze(['done', 'closed'])
/** 成员说明的附提醒键：每个会话只有一份，改绑时覆盖、解绑时撤掉，交出去以前不会留着旧身份。 */
export const BOUND_NOTE_KEY = 'team-bound'

/**
 * 判断成员是不是换了模型。只改推理强度不算——推理强度经常被程序自动调整，
 * 跟着它换对话只会白丢上下文；任一边没有模型信息时也谈不上换。
 */
export function modelChanged(previous, next) {
    if (!previous || !next) return false
    return previous.provider !== next.provider || previous.model !== next.model
}

/**
 * 生成交给新对话的交接文档。新对话只带这一份文本，所以要让它一眼看到自己名下的
 * 角色和还在等它的条目；更早的细节留在经历库和看板里，让它自己按需去搜，
 * 而不是把这几十万 token 重新塞一遍。
 */
export function documentText({ team, member, kind, reason, at, items, timezone }) {
    const lines = [
        `# ${team} · ${member} 换新对话`,
        '',
        `${clock(at, timezone)}，${reason}，team 替你开了新的一段对话，之前的对话不再带着。`,
        '',
        `- 你的角色：${kind}。`,
        '',
    ]
    lines.push(...itemLines(items))
    lines.push('', '之前的细节要用时去经历库搜（assistant_search），条目的来龙去脉用 team_board_read 看。')
    return lines.join('\n')
}

/**
 * 会话绑成成员时附给它下一轮的说明：不换对话。绑上的可能是新开的会话（换执行方），
 * 也可能是一个已经聊过的会话，后一种把它的对话换掉就丢了没落档的上下文；只告诉它角色和名下开着的条目。
 */
export function boundNoteText({ team, member, kind, at, items, timezone }) {
    return [
        `【team ${team}】${clock(at, timezone)} 起这个会话是 ${team} 的 ${member}（${kind}），之前绑在别的会话上的不跟过来。`,
        '',
        ...itemLines(items),
        '',
        '之前的细节要用时去经历库搜（assistant_search），条目的来龙去脉用 team_board_read 看。',
    ].join('\n')
}

function itemLines(items) {
    if (items.length === 0) return ['看板上没有还开着、和你有关的条目。']
    const shown = items.slice(0, 15)
    const lines = ['还开着、和你有关的看板条目：', ...shown.map(item => `- ${item.id}（${item.block}，${item.status}）${item.title}`)]
    const rest = items.length - shown.length
    if (rest > 0) lines.push(`- ……另有 ${rest} 项，用 team_board_read 看`)
    return lines
}

/**
 * 造出两个换新对话的入口：start 在成员自己该换时用（比如换了模型），afterMerge
 * 等一批合流收尾后再换，免得在一批合流中间换掉一个还在参与审核的对话。
 *
 * 交接文档先落盘再交给 handoff，因为新对话开头带的是那个文件，不是内存里的文本；
 * 换不成时只报一条异常，把原因原样交回给调用方决定下一步，不在这一层重试。
 */
export function createFreshStarts({ ledger, handoff, writeDocument, attach, report, now, timezone = 'Asia/Shanghai' }) {
    function fail(team, member, sessionId, reason) {
        report('team/fresh-start-failed', {
            text: `${team} 的 ${member} 没换成新对话（${reason}）`,
            data: { team, member, sessionId },
        })
        return { scheduled: false, reason }
    }

    async function memberItems(team, member, kind) {
        const all = await ledger.items(team)
        const seen = new Set()
        const picked = []
        for (const item of all) {
            if (CLOSED.includes(item.status)) continue
            const mine = item.owner === member || (kind === 'reviewer' && item.block === 'merge')
            if (!mine || seen.has(item.id)) continue
            seen.add(item.id)
            picked.push(item)
        }
        return picked
    }

    async function start({ team, member, sessionId, reason }) {
        const entry = ledger.memberOf(team, member)
        if (!entry) return { scheduled: false, reason: '不是这个 team 的成员' }

        const at = now()
        const items = await memberItems(team, member, entry.kind)
        const name = `${filePart(team)}-${filePart(member)}-${at}.md`
        const text = documentText({ team, member, kind: entry.kind, reason, at, items, timezone })

        let document
        let outcome
        try {
            document = await writeDocument(name, text)
            outcome = await handoff(sessionId, document)
        } catch (error) {
            return fail(team, member, sessionId, describeError(error))
        }
        if (outcome.scheduled !== true) return fail(team, member, sessionId, outcome.reason)
        return { scheduled: true, document }
    }

    /**
     * 等审核本人动手的合流项：还开着，不是卡住了、不是退回后作者还没动（最后改它的还是审核）、也不是在等用户批准。
     * 这几种都在等别人，算进来的话审核几乎永远换不了新对话。
     */
    function awaitsReviewer(team, item, reviewer) {
        if (CLOSED.includes(item.status) || item.status === 'blocked') return false
        if (item.fields?.rejected && item.updatedBy === reviewer) return false
        const linked = item.fields?.task ? ledger.item(team, item.fields.task) : null
        return !((item.needsApproval && !item.approved) || (linked?.needsApproval && !linked.approved))
    }

    async function afterMerge({ team, member, sessionId }) {
        const merges = await ledger.items(team, { block: 'merge' })
        if (merges.some(item => awaitsReviewer(team, item, member))) {
            return { scheduled: false, reason: '还有等审核处理的合流' }
        }
        return start({ team, member, sessionId, reason: '这一批合流都处理完了' })
    }

    /**
     * 会话绑成成员：附一段说明给它的下一轮，不换对话。附不上报一条。
     * @param isCurrent - 附之前再问一次这个会话是不是还归这个成员：算说明要等账本，这期间解绑、改绑了就不附这份旧的。
     */
    async function bound({ team, member, sessionId, isCurrent = () => true }) {
        const entry = ledger.memberOf(team, member)
        if (!entry) return { attached: false, reason: '不是这个 team 的成员' }
        const at = now()
        const text = boundNoteText({ team, member, kind: entry.kind, at, items: await memberItems(team, member, entry.kind), timezone })
        if (!isCurrent()) return { attached: false, reason: '归属已经变了' }
        try {
            await attach(sessionId, BOUND_NOTE_KEY, text)
        } catch (error) {
            report('team/bound-note-failed', { text: `${team} 的 ${member} 绑到会话 ${sessionId} 以后，名下条目的说明没附上（${describeError(error)}）`, data: { team, member, sessionId } })
            return { attached: false, reason: describeError(error) }
        }
        return { attached: true }
    }

    return { start, afterMerge, bound }
}

function clock(at, timezone) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hourCycle: 'h23',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    }).formatToParts(at)
    const value = type => parts.find(part => part.type === type).value
    return `${value('month')}-${value('day')} ${value('hour')}:${value('minute')}`
}

function filePart(name) {
    return name.replace(/[^A-Za-z0-9.-]/g, '-')
}
