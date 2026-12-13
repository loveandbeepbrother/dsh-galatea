export function quoteWindow(entries, watermark) {
    if (watermark === undefined) {
        const last = entries.findLastIndex(row => row.kind === '交接')
        if (last < 0) return entries
        const previous = entries.findLastIndex((row, i) => i < last && row.kind === '交接')
        return entries.slice(previous + 1)
    }
    const first = entries.findIndex(row => row.at > watermark)
    if (first < 0) return []
    const handoff = entries.findIndex((row, i) => i >= first && row.kind === '交接')
    if (handoff < 0) return entries.slice(first)
    const previous = entries.findLastIndex((row, i) => i < handoff && row.kind === '交接')
    return entries.slice(previous + 1)
}

// 团队投递的 link 沿用账本的 <team>:<seq>，引用输出才带 team: 前缀。
const teamRef = /^(?:team:)?([^:]+):(\d+)$/
const dshRef = /^dsh:([^:]+):\d+$/
const forwarded = '【中枢转述（未追到用户原消息）】'

export async function collectQuotes({ experience, team, hubId, sessionId, watermark }) {
    await experience.flush(sessionId)
    const quotes = new Map()
    const add = (ref, at, text, channel, label = '') => {
        if (!quotes.has(ref)) quotes.set(ref, { ref, at, text, channel, label })
    }
    let hubFlushed = false
    async function original(refs) {
        if (!hubId) return
        for (const ref of refs) {
            if (typeof ref !== 'string' || dshRef.exec(ref)?.[1] !== hubId) continue
            if (!hubFlushed) {
                await experience.flush(hubId)
                hubFlushed = true
            }
            const row = await experience.entry(ref)
            if (row?.role === 'user' && row.speaker?.kind !== 'party') return row
        }
    }
    async function relay(ref, at, text, channel, refs) {
        const row = await original(refs)
        if (row) add(row.ref, row.at, row.text, row.party || '中枢')
        else add(ref, at, text, channel, forwarded)
    }

    const entries = quoteWindow(await experience.timeline(sessionId), watermark)
    for (const row of entries) {
        if (row.sourceKind === 'team-message') {
            // 内存恢复通知由团队插件直接投递，没有相应的账本条目。
            if (row.role === 'system' && row.link === undefined && row.teamSeqs === undefined) continue
            const match = teamRef.exec(row.link ?? '')
            if (!match) throw new Error('团队经历条目缺少账本引用：' + row.ref)
            const [, teamId, lastSeq] = match
            const seqs = row.teamSeqs ?? [Number(lastSeq)]
            const originals = await team.readMessages(teamId, seqs)
            if (originals.length !== seqs.length) throw new Error('团队账本原件不可用：' + row.link)
            for (const message of originals) {
                const ref = 'team:' + teamId + ':' + message.seq
                if (message.speaker?.kind === 'user') add(ref, message.at, message.text, '团队 ' + teamId)
                else if (message.speaker?.kind !== 'party' && message.from === 'hub') {
                    await relay(ref, message.at, message.text, '团队 ' + teamId, [message.sourceKey])
                }
            }
        } else if (row.role === 'user' && row.speaker?.kind !== 'party') {
            add(row.ref, row.at, row.text, row.party || '会话')
        } else if (row.role === 'peer' && hubId && (row.speaker?.kind === 'session' && row.speaker.sessionId === hubId
            || row.speaker === undefined && row.party === '会话 ' + hubId)) {
            await relay(row.ref, row.at, row.text, row.party || '会话', [row.link])
        }
    }
    return [...quotes.values()].sort((a, b) => a.at - b.at)
}

export const formatQuotes = quotes => quotes.map(
    row => '[' + new Date(row.at).toISOString() + ' · ' + row.channel + ' · ' + row.ref + ']\n' + row.label + row.text,
).join('\n\n')
