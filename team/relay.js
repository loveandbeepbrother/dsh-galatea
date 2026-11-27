/** 把看板里的待拍板项写成可直接转发的手机文字。 */

// 转发只保留可讨论的内容，清掉自由文本里的本机路径和 file URL，避免误伤 /compact 等斜杠命令。
const LOCAL_PATH = /file:\/\/[^\s<>()[\]"'“”，。；：！？、]+|(?<![a-z0-9])[a-z]:[\\/][^\s<>()[\]"'“”，。；：！？、]*|\\\\[^\s<>()[\]"'“”，。；：！？、]+|(?<![a-z0-9:\\/])(?:~\/|\/(?:Users|home|tmp|var|etc|opt|mnt|usr|root|srv|private|Volumes)\/)[^\s<>()[\]"'“”，。；：！？、]+/gi

function plainText(value = '') {
    return value
        .replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?$/gm, '$1')
        .replace(/^[ \t]*[-*+][ \t]+/gm, '')
        .replace(/(\*\*|__|`+)(\S(?:.*?\S)?)\1/g, '$2')
        .replace(LOCAL_PATH, '')
        .replace(/\s+/g, ' ')
        .trim()
}

function hasPipeTable(background) {
    return background.split(/\r?\n/).some(line => {
        if (!line.includes('|')) return false
        const cells = line.trim().replace(/^\||\|$/g, '').split('|')
        return cells.every(cell => /^:?-+:?$/.test(cell.trim()))
    })
}

export function compactDecisionId(id) {
    return /^decide-(\d+)$/.exec(id)?.[1] ?? id
}

export function formatDecisionRelay(item, boardItems = []) {
    const { id, revision, proposal, fields = {} } = item
    const shortId = compactDecisionId(id)
    const title = plainText(item.title)
    const question = plainText(proposal?.question) || title
    const lines = [`【待拍板 ${plainText(shortId)}】${question}（第 ${revision} 版）`]
    const legacyQuestion = proposal ? '' : plainText(fields.question)
    if (legacyQuestion && legacyQuestion !== title) lines.push(`要定的问题：${legacyQuestion}`)

    const why = plainText(proposal?.why ?? fields.why)
    if (why) lines.push(`为什么现在定：${why}`)

    const options = proposal
        ? proposal.options.flatMap(option => [
            `${plainText(option.id)} ${plainText(option.title)}${proposal.recommendation?.option === option.id ? ' · 制作人建议' : ''}`,
            `后果：${plainText(option.consequence)}`,
            `代价：${plainText(option.cost)}`,
        ])
        : (fields.options ?? '').split(/\r?\n/).map(plainText).filter(Boolean)
    if (options.length) lines.push('', ...options)
    lines.push('')

    const background = proposal?.background
    const summary = plainText(proposal?.summary) || (background && !hasPipeTable(background)
        ? [...plainText(background)].slice(0, 160).join('') : '')
    if (summary) lines.push(`要点：${summary}`)

    const blocked = (item.relations?.blocks ?? []).flatMap(blockedId => {
        const task = boardItems.find(boardItem => boardItem.id === blockedId)
        return task ? [`${plainText(task.id)} ${plainText(task.title)}`.trim()] : []
    })
    if (blocked.length) lines.push(`挡住：${blocked.join('，')}`)
    lines.push('全文见桌面 Team 面板。')
    return { id, shortId, revision, text: lines.join('\n') }
}

export function formatDecisionBatch(team, items, boardItems = []) {
    const relays = items.map(item => formatDecisionRelay(item, boardItems))
    const teamName = plainText(team)
    if (!relays.length) return { batchIntro: `${teamName} 没有要你拍板的事项。`, relays }

    const shortIds = relays.map(relay => plainText(relay.shortId))
    const examples = items.slice(0, 2).map((item, index) => {
        const options = item.proposal?.options ?? []
        return plainText((options[index] ?? options[0])?.id)
    })
    const letterChoices = items.every(item => /^decide-\d+$/.test(item.id)
        && item.proposal?.options.every(option => /^[a-z]$/i.test(option.id)))
    const replies = examples.flatMap((choice, index) => choice ? [`${shortIds[index]}${letterChoices ? '' : ' '}${choice}`] : [])
    const instruction = letterChoices ? '一条回一个字母就行' : '一条回一个选项或写下你的决定'
    const combined = relays.length > 1 ? '，可以一起回' : ''
    const example = replies.length ? `，比如“${replies.join(' ')}”` : ''
    const batchIntro = `${teamName} 有 ${relays.length} 条要你拍板：${shortIds.join('、')}。${instruction}${combined}${example}；想加意见就跟在后面。`
    return { batchIntro, relays }
}
