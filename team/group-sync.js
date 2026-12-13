const NAMES = Object.freeze({ programmer: '程序', numeric: '数值', artist: '美术', art: '美术', hub: '中枢', system: '系统', user: '用户' })
const KINDS = Object.freeze({ producer: '制作人', reviewer: '审核', monitor: '监察' })

function roleName(member, members, displayNames) {
    if (Object.hasOwn(displayNames, member)) return displayNames[member]
    if (Object.hasOwn(KINDS, members[member]?.kind)) return KINDS[members[member].kind]
    if (Object.hasOwn(NAMES, member)) return NAMES[member]
    const numbered = /^([a-z]+)(\d+)$/.exec(member)
    if (numbered && Object.hasOwn(NAMES, numbered[1])) return `${NAMES[numbered[1]]}${numbered[2]}`
    return member
}

function messageText(message, members, displayNames) {
    const sender = roleName(message.from, members, displayNames)
    const recipients = message.to === 'all' ? '全体' : message.to.map(member => roleName(member, members, displayNames)).join('、')
    const reply = message.replyTo === null ? '' : `，回 #${message.replyTo}`
    return `【${sender} → ${recipients} #${message.seq}${reply}】${message.urgent ? '【紧急】' : ''}\n${message.text}`
}

function workId(work) {
    return 'seq' in work ? `message-${work.seq}` : `${work.id}-revision-${work.revision}`
}

function workLabel(id) {
    const message = /^message-(\d+)$/.exec(id)
    return message ? `#${message[1]}` : id.replace('-revision-', ' 第 ') + ' 版'
}

export function createGroupSync({ ledger, configOf, accountSession, channels, reportNotices, logUnknown, reportError }) {
    const running = new Set()
    const requested = new Set()
    let stopped = false

    async function settle(team, state, work, status, sentAt) {
        const next = { ...state, attempt: null }
        if ('seq' in work) {
            next.through = work.seq
        } else {
            const card = { ...state.cards[work.id], settled: work.revision, redelivery: work.redelivery }
            if (status === 'sent' && sentAt !== undefined) {
                card.deliveries = [...(card.deliveries ?? []), { revision: work.revision, sentAt, proposal: work.proposal }]
            }
            next.cards = { ...state.cards, [work.id]: card }
            next.initialCards = state.initialCards.filter(item => item.id !== work.id || item.revision !== work.revision)
        }
        if (status === 'failed') {
            next.notices = [...state.notices, { id: workId(work), status }]
        }
        await ledger.writeGroupState(team, next)
        return next
    }

    async function flush(team) {
        const mapping = configOf(team)
        let state = ledger.groupState(team)
        if (!state) return
        while (!stopped) {
            // 发送中断后仍交同一个投递键。渠道按已收回执、发送中和尚未发出三种记录恢复。
            const resume = state.attempt?.work
            const message = resume && 'id' in resume ? null : ledger.message(team, resume?.seq ?? state.through + 1)
            const card = resume && 'seq' in resume ? null : ledger.nextGroupDecision(team, state, resume)
            const useCard = card !== null && (message === null || card.afterSeq < message.seq)
            if (!useCard && message === null) break
            if (!useCard && message.from === 'user') {
                state = await settle(team, state, { seq: message.seq }, 'skipped')
                continue
            }

            const work = useCard ? { id: card.id, revision: card.revision } : { seq: message.seq }
            const members = ledger.roster(team)?.members ?? {}
            const account = useCard || message.from === 'hub' || members[message.from]?.kind === 'producer'
            const route = state.attempt?.route ?? (account ? 'account' : 'bot')
            const send = channels()
            if (typeof send?.sendProgramGroup !== 'function') break
            const sessionId = route === 'bot' ? null : accountSession(team)
            if (route !== 'bot' && sessionId === null) break
            const target = route === 'bot' ? { platform: 'qq', groupOpenid: mapping.groupOpenid }
                : { platform: 'qq-account', groupId: mapping.bindingTarget, sessionId }
            const text = state.attempt?.text ?? (useCard ? `【制作人】${card.text}` : messageText(message, members, mapping.names ?? {}))
            if (!state.attempt) {
                state = { ...state, attempt: { work, route, text } }
                await ledger.writeGroupState(team, state)
            }
            if (stopped) return
            // 同一版重新投递使用新键，重启续发仍沿用这次的键。
            const redelivery = useCard && card.redelivery !== undefined ? `-redelivery-${card.redelivery}` : ''
            const deliveryKey = `team-${team}-qq-${mapping.bindingTarget}-${workId(work)}${redelivery}`
            let result
            try {
                result = await send.sendProgramGroup({ target, text, deliveryKey, fallback: route === 'fallback', retry: state.attempt.retry })
            } catch {
                result = { status: 'unknown' }
            }
            if (stopped) return
            if (result?.status === 'unavailable') break
            if (result?.status === 'failed' && route === 'bot') {
                state = { ...state, attempt: { ...state.attempt, route: 'fallback' } }
                await ledger.writeGroupState(team, state)
                continue
            }
            const status = ['sent', 'failed'].includes(result?.status) ? result.status : 'unknown'
            if (status === 'unknown') {
                if (!state.attempt.retry) {
                    state = { ...state, attempt: { ...state.attempt, retry: true } }
                    await ledger.writeGroupState(team, state)
                    continue
                }
                logUnknown(team, workLabel(workId(work)))
            }
            state = await settle(team, state, useCard ? card : work, status, result?.sentAt)
        }
        while (!stopped && state.notices.length) {
            if (!state.reporting) {
                state = { ...state, reporting: state.notices.length }
                await ledger.writeGroupState(team, state)
            }
            const batch = state.notices.slice(0, state.reporting)
            // 旧版留下的结果不明通知随批次清掉。
            const failures = batch.filter(notice => notice.status === 'failed')
            if (failures.length > 0) {
                const labels = failures.map(notice => workLabel(notice.id)).join('、')
                const sent = await reportNotices(team, `${batch[0].id}-${batch.at(-1).id}`, `确认发送失败：${labels}`)
                if (!sent || stopped) break
            }
            state = { ...state, notices: state.notices.slice(state.reporting), reporting: 0 }
            await ledger.writeGroupState(team, state)
        }
    }

    function request(team) {
        if (stopped || !configOf(team)) return
        requested.add(team)
        if (running.has(team)) return
        running.add(team)
        void Promise.resolve().then(async () => {
            while (!stopped && requested.delete(team)) await flush(team)
        }).catch(error => reportError(team, error)).finally(() => {
            running.delete(team)
            if (requested.has(team)) request(team)
        })
    }

    return { request, close: () => { stopped = true; requested.clear() } }
}
