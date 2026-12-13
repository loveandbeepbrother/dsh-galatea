export function formatSilenceNudge(minutes) {
    return `你已经 ${minutes} 分钟没跟他说话了。手上有进展，或者想到跟他有关的事吗？有就说一两句，没有就 [不发]。`
}

export function createSilenceNudge({ enabled = true, silenceMinutes = 90, ownerActiveMinutes = 240, checkIntervalSeconds = 300 } = {}, {
    hub, quietHours, provenance, replies, routes, exits, readEvents, isHubRunning, deliver, now = Date.now,
}) {
    const silenceMs = silenceMinutes * 60_000
    const ownerActiveMs = ownerActiveMinutes * 60_000
    let current
    let checking = Promise.resolve()

    function stateFor(hubId) {
        if (current?.hubId !== hubId) {
            current = { hubId, hydrated: false, lastHubSentAt: null, lastNudgedAnchor: null }
        }
        return current
    }

    function noteHubReply(sessionId, at) {
        if (sessionId !== hub() || typeof at !== 'number') return
        const state = stateFor(sessionId)
        state.lastHubSentAt = Math.max(state.lastHubSentAt ?? 0, at)
    }

    async function hydrateHubSentAt(hubId, state) {
        const events = await readEvents(hubId)
        for (let i = events.length - 1; i >= 0; i--) {
            const endEvent = events[i]
            if (endEvent.type !== 'turn/end') continue
            const { turn, reason } = endEvent.data
            if (reason?.kind !== 'completed' && reason?.kind !== 'max-tokens') continue
            const routed = routes.get(hubId, turn)
            if (routed === null || routed.route?.to === 'none') continue
            const reply = await replies.replyOf(hubId, turn, events)
            if (reply.kind === 'reply' && typeof reply.text === 'string' && reply.text.trim() !== '') {
                state.lastHubSentAt = Math.max(state.lastHubSentAt ?? 0, endEvent.time)
                break
            }
        }
        state.hydrated = true
    }

    async function checkOnce(at) {
        const hubId = hub()
        if (enabled !== true || !hubId) return
        const state = stateFor(hubId)
        if (quietHours.inQuiet(at)) return
        if (isHubRunning(hubId)) return
        const spoke = provenance.lastUserSpoke()
        if (!(spoke.status === 'ready' && spoke.last !== null && at >= spoke.last.at && at - spoke.last.at <= ownerActiveMs)) return

        const earliest = Math.max(0, at - ownerActiveMs - silenceMs)
        const from = state.hydrated ? state.lastHubSentAt ?? earliest : earliest
        if (!state.hydrated) await hydrateHubSentAt(hubId, state)
        const { sends, unread } = await exits.sentBetween(hubId, from, at)
        if (unread === true) return
        for (const send of sends) {
            state.lastHubSentAt = Math.max(state.lastHubSentAt ?? 0, send.at)
        }
        if (state.lastHubSentAt === null) return

        const anchor = Math.max(state.lastHubSentAt, spoke.last.at)
        if (at - anchor < silenceMs || state.lastNudgedAnchor === anchor) return
        if (isHubRunning(hubId) || quietHours.inQuiet(at)) return
        const minutes = Math.floor((at - state.lastHubSentAt) / 60_000)
        const { status } = await deliver(hubId, {
            key: `silence-nudge:${hubId}:${anchor}`,
            text: formatSilenceNudge(minutes),
            source: { kind: 'silence-nudge', form: 'notice', intent: 'prompt' },
            speaker: { kind: 'program', plugin: 'mind-framework-core' },
            wake: 'now',
        })
        if (status === 'delivered' || status === 'duplicate' || status === 'held') {
            state.lastNudgedAnchor = anchor
        }
    }

    function check(at = now()) {
        const job = checking.then(() => checkOnce(at))
        checking = job.catch(() => {})
        return job
    }

    return { enabled, checkIntervalSeconds, check, noteHubReply }
}
