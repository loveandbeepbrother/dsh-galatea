/**
 * 消息出处 `core.provenance`：这条消息是谁说的。
 *
 * 作者根据消息携带的 `source` 和按 kind 登记的声明解释。
 * `stamp` 将解释结果写进消息，`latestFromUser` 按同一规则读取日志原件。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/provenance
 */

import { isDeepStrictEqual } from 'node:util'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { describeError } from '../executor/errors.js'

/** 本人最近一次真实发言：唯一 owner 键，只存时刻和入口，不存正文。 */
export const provenanceDomainSpec = defineDomain({
    name: 'mind_framework_core_provenance',
    version: 1,
    layout: 'per-record',
    tables: {
        user_spoke: {
            valueSchema: z.object({ at: z.number().int().nonnegative(), entry: z.string().min(1) }).strict(),
        },
    },
})
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { withoutAnnotation } from './classify.js'

/** 认不出是谁说的。 */
export const UNKNOWN_SPEAKER = Object.freeze({ kind: 'unknown' })
const USER_SPEAKER = Object.freeze({ kind: 'user' })
const SUBAGENTS_SPEAKER = Object.freeze({ kind: 'program', plugin: 'subagents' })
/** 串行任务运行这么久时报告当前步骤和积压。 */
const PROVENANCE_SLOW_MS = 60_000

/** 合法的"谁说的"：用户本人、某个会话、外部调用方、某个插件（程序）、渠道上的别人（接群会话里群里其他人，由渠道准入声明）。 */
export function validSpeaker(speaker) {
    switch (speaker?.kind) {
        case 'user': return true
        case 'party': return typeof speaker.exit === 'string' && speaker.exit !== '' && (speaker.name === undefined || typeof speaker.name === 'string')
        case 'session': return typeof speaker.sessionId === 'string' && speaker.sessionId !== ''
        case 'external': return typeof speaker.name === 'string' && speaker.name !== ''
        case 'program': return typeof speaker.plugin === 'string' && speaker.plugin !== ''
        default: return false
    }
}

/** 出处的可选部分：从哪条路进来的、关联编号。 */
export function originFields({ via, link } = {}) {
    if (via !== undefined && !(typeof via?.exit === 'string' && typeof via?.label === 'string')) {
        throw new TypeError('via 要写成 { exit, label }')
    }
    if (link !== undefined && typeof link !== 'string') throw new TypeError('link 要是字符串')
    return { ...via === undefined ? {} : { via: { exit: via.exit, label: via.label } }, ...link === undefined ? {} : { link } }
}

/** 消息的原文（各文本块连起来，来源标注按 `source.annotation` 去掉）。 */
export function messageText(message) {
    return withoutAnnotation(message).filter(block => block?.type === 'text').map(block => block.text).join('\n')
}

/**
 * @param deps.readEvents - 读一个会话的全部日志事件（会话不存在时为空数组）。
 * @param deps.declarationOf - 读取一个 kind 的已有声明。
 */
export function createProvenance({ readEvents, declarationOf = () => undefined, table, now = Date.now,
    awakeMinutes = 30, listSessions, pendingUserInputs = () => [], report = () => {} } = {}) {
    const listeners = new Set()
    const recoverers = new Map()
    const failures = new Map()
    let initialized = false
    let sessionsScanned = false
    let recoverySince = null
    let best = table?.get('owner') ?? null
    let historyBest = best
    let historyOriginals = []
    let latestRealAt = -1
    const pendingEvents = []

    function notifyPersisted() {
        if (lastUserSpoke().status !== 'ready' || best === null) return
        while (pendingEvents.length > 0 && pendingEvents[0].at <= best.at) {
            const event = pendingEvents.shift()
            for (const listener of listeners) {
                try { Promise.resolve(listener(event)).catch(error => report('core/user-spoke-listener-failed', { text: errorText(error) })) }
                catch (error) { report('core/user-spoke-listener-failed', { text: errorText(error) }) }
            }
        }
    }

    async function persist(value) {
        try {
            if (value !== null && (best === null || value.at > best.at)) {
                await table?.put('owner', value)
                best = value
            }
            failures.delete('write')
        } catch (error) { failures.set('write', errorText(error)); throw error }
    }
    let chain = Promise.resolve()
    let queued = 0
    let running = null
    const serial = (kind, work) => {
        queued += 1
        const next = chain.catch(() => {}).then(async () => {
            queued -= 1
            running = kind
            const startedAt = Date.now()
            let current = { step: 'persist' }
            let slow = false
            const timer = setTimeout(() => {
                slow = true
                const { step, sessionId, entry } = current
                const target = sessionId ?? entry
                report('core/provenance-slow', {
                    text: `provenance ${kind} 在 ${step}${target === undefined ? '' : `（${target}）`} 已运行 60 秒，后续排队 ${queued} 项`,
                    data: { kind, ...current, queued },
                })
            }, PROVENANCE_SLOW_MS)
            timer.unref?.()
            try {
                return await work((step, detail) => { current = { step, ...detail } })
            } finally {
                running = null
                clearTimeout(timer)
                if (slow) {
                    const elapsedMs = Date.now() - startedAt
                    report('core/provenance-slow', {
                        text: `provenance ${kind} 已结束，用时 ${elapsedMs} 毫秒`,
                        data: { kind, elapsedMs },
                    })
                }
            }
        })
        chain = next.catch(() => {})
        return next
    }
    const validAt = at => Number.isSafeInteger(at) && at >= 0
    const errorText = describeError

    /** 入口在首次接受真实原件时调用；重放者只恢复，不再次声明。 */
    function userSpoke({ at, entry, original } = {}) {
        if (!validAt(at) || typeof entry !== 'string' || entry === '') throw new TypeError('userSpoke 需要合法的 at 和 entry')
        // 恢复扫描可能先读到这条刚落表的原件；此处保留声明到达时看到的边界。
        const observedAt = best?.at ?? -1
        return serial('userSpoke', async () => {
            const historicalAt = historyBest?.at ?? -1
            const recoveredOriginal = at === historicalAt && original !== undefined
                && historyOriginals.some(candidate => isDeepStrictEqual(candidate, original))
            if (at <= latestRealAt || at < historicalAt || (at <= observedAt && !recoveredOriginal)) return false
            latestRealAt = at
            pendingEvents.push({ at, entry, original })
            await persist({ at, entry })
            notifyPersisted()
            return true
        })
    }

    function lastUserSpoke() {
        if (!initialized || failures.size > 0) return { status: 'not_ready', reason: !initialized ? '启动恢复未完成' : [...failures.values()].join('；') }
        return { status: 'ready', last: best === null ? null : { ...best }, coveredSince: recoverySince }
    }

    function userAwake(at = now()) {
        const state = lastUserSpoke()
        if (state.status !== 'ready') return state
        return { ...state, awake: state.last !== null && at - state.last.at < awakeMinutes * 60_000 }
    }

    function onUserSpoke(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
    }

    /** 入口登记自己的原件恢复函数；核心不认识入口名单。历史恢复只推最大值，不发通知。 */
    function recoverSource(entry, recover) {
        recoverers.set(entry, { recover, recovered: false })
        if (initialized) {
            failures.set(entry, '来源恢复未完成')
            void initialize().catch(() => {})
        }
        return () => { recoverers.delete(entry); failures.delete(entry) }
    }

    // 还没开跑的那次开跑时才读来源名单，后来的调用合用它；
    // 正在跑的那次可能已经错过刚登记的来源，所以照样另排一次。
    let initializeQueued = null
    const initializing = () => running === 'initialize' || initializeQueued !== null

    function initialize() {
        initializeQueued ??= serial('initialize', async setStep => {
            initializeQueued = null
            const since = recoverySince ??= Math.max(0, now() - 6 * 3600_000)
            let recovered = historyBest
            const take = value => {
                if (!validAt(value?.at) || typeof value?.entry !== 'string' || value.entry === '') throw new TypeError('恢复的本人发言时刻或入口无效')
                if (recovered === null || value.at > recovered.at) {
                    recovered = { at: value.at, entry: value.entry }
                    historyOriginals = []
                }
                if (value.at === recovered.at && value.original !== undefined
                    && !historyOriginals.some(candidate => isDeepStrictEqual(candidate, value.original))) historyOriginals.push(value.original)
            }
            // 会话扫描成功后，后续的真人发言由入口经 userSpoke 实时声明。
            if (listSessions !== undefined && !sessionsScanned) {
                try {
                    setStep('listSessions')
                    for (const record of await listSessions()) {
                        const sessionId = String(record.header.id)
                        setStep('readEvents', { sessionId })
                        for (const event of await readEvents(sessionId)) {
                            if (event?.type !== 'user/message') continue
                            const source = event.data?.source ?? {}
                            // 旧部署闸认得出的历史来源；只在迁移时处理旧 rpcId 和旧子会话标记。
                            if (source.kind !== 'user' || source.speaker?.kind !== 'user') continue
                            if ((source.principal !== undefined || source.speakerOrigin === 'host') && resolve(event.data).speaker.kind !== 'user') continue
                            // 有自己原件的入口自行恢复；准入日志时间不能变成一次新说话。
                            if (source.via !== undefined || source.rpcId?.startsWith('team-panel:') || source.rpcId?.startsWith('dev-session:')) continue
                            if (source.speakerOrigin !== 'host' && source.principal === undefined && record.header.origin === 'subagent') continue
                            const at = source.arrivedAt ?? event.time
                            if (at < since) continue
                            take({ at, entry: source.via?.label ?? '桌面' })
                        }
                    }
                    sessionsScanned = true
                    failures.delete('desktop')
                } catch (error) { failures.set('desktop', errorText(error)) }
            }
            for (const [entry, source] of recoverers) {
                if (source.recovered) continue
                const { recover } = source
                setStep('recover', { entry })
                // 恢复期间可能重新登记同一入口，失败状态以当前登记为准。
                try {
                    for (const value of await recover()) take(value)
                    source.recovered = true
                    if (recoverers.get(entry) === source) failures.delete(entry)
                } catch (error) {
                    if (recoverers.get(entry) === source) failures.set(entry, errorText(error))
                }
            }
            historyBest = recovered
            const newest = pendingEvents.at(-1)
            const value = newest !== undefined && (recovered === null || newest.at > recovered.at)
                ? { at: newest.at, entry: newest.entry } : recovered
            setStep('persist')
            try { await persist(value) } catch { /* persist 已记录失败，保留真人事件待重试。 */ }
            initialized = true
            notifyPersisted()
            return lastUserSpoke()
        })
        return initializeQueued
    }

    /** 根据消息来源解释作者。 */
    function resolve(message) {
        const source = message?.source ?? {}
        if (source.kind === 'user') {
            if (source.principal !== undefined) {
                return { speaker: source.principal?.kind === 'owner' ? USER_SPEAKER : UNKNOWN_SPEAKER }
            }
            const speaker = source.speakerOrigin === 'host' && validSpeaker(source.speaker) ? source.speaker : UNKNOWN_SPEAKER
            return { speaker }
        }
        if (source.kind === 'agent-message') {
            const { senderSessionId } = source
            const speaker = typeof senderSessionId === 'string' && senderSessionId !== ''
                ? { kind: 'session', sessionId: senderSessionId }
                : UNKNOWN_SPEAKER
            return { speaker }
        }
        if (source.kind === 'subagent-settled') return { speaker: SUBAGENTS_SPEAKER }
        if (validSpeaker(source.speaker)) return { speaker: source.speaker }
        const speaker = declarationOf(source.kind)?.speaker
        return { speaker: validSpeaker(speaker) ? speaker : UNKNOWN_SPEAKER }
    }

    /** 写入各条消息的作者。作者变了就移除旧标注，供分类器重新生成。 */
    function stamp(messages) {
        let changed = false
        const result = messages.map((message) => {
            const source = message.source ?? {}
            const { speaker } = resolve(message)
            if (isDeepStrictEqual(source.speaker, speaker)) return message

            const nextSource = { ...source, speaker }
            let content = message.content
            if (source.annotation !== undefined) {
                content = withoutAnnotation(message)
                delete nextSource.annotation
            }
            changed = true
            return freezeMessage({ ...message, source: nextSource, content })
        })
        return changed ? result : messages
    }

    /**
     * 这个会话里最近一条用户本人发的消息，以及在它之后、不是用户本人发的第一条（只用来写报错）。
     * @param options.after - 只看这个时刻（毫秒）以后进日志的。
     */
    async function latestFromUser(sessionId, { after } = {}) {
        const isContext = data => data?.source?.intent === 'context' || declarationOf(data?.source?.kind)?.intent === 'context'
        const messages = (await readEvents(String(sessionId)))
            .filter(event => event?.type === 'user/message' && !isContext(event.data) && (after === undefined || event.time > after))
        let own = null
        let other
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const { data, time } = messages[i]
            const { speaker } = resolve(data)
            if (speaker.kind === 'user') {
                own = { text: messageText(data), time }
                break
            }
            other = { data, time, speaker }
        }
        return {
            own,
            ...other === undefined ? {} : {
                otherAfter: { text: messageText(other.data), time: other.time, speaker: other.speaker },
            },
        }
    }

    /**
     * 一条消息的原文内容块：核心加的来源标注按 `source.annotation` 准确去掉（没有标注就是原内容）。
     * 要拿日志里的消息和别处的原件比的（渠道比原文核对）用它，不要自己再写一份去标注的规则。
     */
    function original(message) {
        return withoutAnnotation(message)
    }

    return Object.freeze({ resolve, stamp, latestFromUser, original, userSpoke, lastUserSpoke, userAwake, onUserSpoke, recoverSource, initialize, initializing, pendingUserInputs })
}
