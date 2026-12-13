/**
 * 附提醒 `core.attach`与"失败的一轮带着的输入"。
 *
 * 附提醒：
 * - 核心按轮记录实际交出的提醒版本；原生每轮同一版本只交一次。
 * - 这一轮成功结束且模型确实跑过时，只撤这一轮记下、写入成功且仍是当前版本的提醒，并调用该版本的回调。
 * - 失败时不撤，下一轮再交；按轮记录能避免轮末误处理其他轮新取的版本，也不必从附上的时间猜测是否交到。
 * - 存在核心自己的存储域里，Host 重启不丢；`onTaken` 只在内存里。
 * - 原生在准入后追加提醒消息；Claude Code 和 CLI 按 `list` 取。
 *
 * 失败的一轮带着的输入：
 * - 一轮以错误结束（`error`），或者领走了却被 pre-step 拒掉（`blocked`），这一轮领走的输入
 *   （按 `agent/inbox/claimed` 收，不按 `user/message`：领走以后、写成 `user/message` 之前出错或被拒的，日志里没有它们）
 *   记成"未得到回应"，经附提醒交给这个会话的下一轮，写明错误码、每条的来源和摘要、"可能已经部分执行"；
 *   不当提问重发，不自动重试。同时报一条 `turn-failed`，不论来源。
 * - Host 被强杀的那一轮：上游恢复会话时才补一条 `turn/end {interrupted}`，作为种子写进日志、不派发事件。
 *   所以在 `agent/created`（恢复）时看一眼最后一轮，是 `interrupted` 又没处理过的，按失败的一轮处理一次。
 *   这时输入只能按这一轮写进日志的 `user/message` 收，和实时失败的轮（按 `agent/inbox/claimed`）依据不同：
 *   `agent/inbox/claimed` 只在运行时派发，不进日志（`agent-loop/src/inbox.ts:111`）；日志里只有收件箱的 splice，
 *   它按位置记、不记消息编号，要还原领走了哪几条就得按位置重放收件箱。
 *   强杀正好落在一轮中间很少见，领走了还没写成 `user/message` 的那几条在这种情况下认不出来，不为它另加机制。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/attach
 */

import { describeError } from '../executor/errors.js'
import { createHash } from 'node:crypto'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { annotationText, ATTACHMENT_MESSAGE_SOURCE } from './classify.js'
import { modelRan } from './outcome.js'
import { messageText, validSpeaker } from './provenance.js'

export const turnsDomainSpec = defineDomain({
    name: 'mind_framework_core_turns',
    version: 1,
    layout: 'per-record',
    tables: {
        attachments: {
            valueSchema: z.object({
                sessionId: z.string(), key: z.string(), text: z.string(), at: z.number(),
                speaker: z.custom(validSpeaker).optional(),
            }).strict(),
        },
        failures: {
            valueSchema: z.object({ sessionId: z.string(), turn: z.number(), code: z.string(), at: z.number() }).strict(),
        },
        routes: {
            valueSchema: z.object({ sessionId: z.string(), turn: z.number(), trigger: z.string().nullable(), route: z.record(z.string(), z.unknown()), at: z.number() }).strict(),
        },
        handoffs: {
            valueSchema: z.object({ sessionId: z.string(), document: z.string(), compactionId: z.string(), at: z.number() }).strict(),
        },
    },
})

/** 失败的一轮按什么结束算失败（被用户中止、正常完成、到了输出上限都不算）。 */
const FAILED_REASONS = new Set(['error', 'blocked', 'interrupted'])
const SUMMARY_LENGTH = 100

/** 存储域的键只能用字母、数字、`_`、`-`：会话编号加提醒键（或轮次）取 sha256，原值记在记录里。 */
export const recordId = (...parts) => createHash('sha256').update(parts.map(String).join('\u0000')).digest('hex')
const attachmentId = (sessionId, key) => recordId('attachment', sessionId, key)
const failureId = (sessionId, turn) => recordId('failure', sessionId, turn)

function formatNotice(text, speaker) {
    const source = { kind: ATTACHMENT_MESSAGE_SOURCE, form: 'notice', intent: 'context', speaker }
    const annotation = annotationText(source)
    return { text: `${annotation}\n（这是知会，不用回复。）\n${text}`, source: { ...source, annotation } }
}

/** 一轮结束的错误码。 */
/** 一轮结束的错误说明（截到 200 字）；没有为空串。 */
export function failureMessage(reason) {
    const text = reason?.kind === 'error' && typeof reason.error?.message === 'string' ? describeError(reason.error) : ''
    return Array.from(text).length > 200 ? `${Array.from(text).slice(0, 200).join('')}…` : text
}

export function failureCode(reason) {
    if (reason?.kind === 'error') return String(reason.error?.code ?? 'UNKNOWN')
    if (reason?.kind === 'blocked') return 'BLOCKED'
    return 'INTERRUPTED'
}

/** 一条输入的来源、时间和摘要。 */
function inputLine(message, time, timezone, resolve) {
    const source = message?.source ?? {}
    const who = resolve(message).speaker.kind === 'user' ? '用户本人' : source.kind ?? '未知'
    const text = messageText(message).replace(/\s+/g, ' ').trim()
    const summary = Array.from(text).length > SUMMARY_LENGTH ? `${Array.from(text).slice(0, SUMMARY_LENGTH).join('')}…` : text
    const at = new Date(time).toLocaleString('zh-CN', { timeZone: timezone, hour12: false })
    return `- ${at} · ${who}：${summary === '' ? '（没有文字）' : summary}`
}

/** 交给下一轮的那段说明。 */
export function failureNotice(turn, code, inputs, why = '') {
    return [
        `上一轮（第 ${turn} 轮）以错误 ${code}${why === '' ? ' ' : `（${why}）`}结束，下面这些输入没有得到回应，可能已经部分执行。`
        + '先核对做到了哪一步，再决定怎么处理；不要当成新的请求从头再做。',
        ...inputs,
    ].join('\n')
}

/**
 * @param domain - 已打开的 `turnsDomainSpec` 存储域。
 * @param deps.readEvents - 读一个会话的全部日志事件。
 * @param deps.resolve - 核心的消息出处解析函数。
 * @param deps.report - 报异常。
 * @param deps.gatedFailure - 这一轮的错误码是不是执行方额度闸门管的"额度用完"（这种不算失败）。
 * @param deps.now - 取当前时间（测试用）。
 * @param deps.timezone - 输入时间按哪个时区写（核心的 `timezone`）。
 */
export function createAttachments(domain, { readEvents, resolve, report, hub = () => null, duty = () => null, dutyEnabled = () => true, gatedFailure = async () => false, now = Date.now, timezone }) {
    if (typeof resolve !== 'function') throw new TypeError('resolve 必须是消息出处解析函数')
    const attachments = () => domain.table('attachments')
    const failures = () => domain.table('failures')
    /**
     * 每个会话开着的那一轮实际取走的版本：会话 → `{ turn, taken: Map<版本对象, id> }`。同一会话的轮一轮接一轮，只记开着的那一轮；
     * 按会话分开存，不拼成字符串键（会话编号里可以有 `#`，拼起来按前缀找会碰到别的会话）。
     */
    const delivered = new Map()
    /** 每条附提醒现在是哪一版：`id` → `{ version, onTaken, written }`。 */
    const versions = new Map()
    /** 每条最后一次写成的那一版：写失败时退回它，让版本、回调和存储里实际的正文对得上。 */
    const settled = new Map()
    let lastVersion = 0
    /**
     * 还没写完的附上、撤掉：调用当时就记下，`list`、`pending` 先看它。存储域要等写完才改内存，
     * 不记的话这段时间里执行方取到的还是旧正文，撤掉的也还取得到。`id` → `{ version, item }`，撤掉时 `item` 为 null。
     */
    const unsettled = new Map()
    /** 每个会话每一轮领走的输入：`会话#轮` → [{ message, time }]。 */
    const claimed = new Map()
    /** 已被准入拒绝的轮；收到 turn/end 后清除。 */
    const forgotten = new Set()
    /** 生产者确认已持久重排的首步输入；只影响对应实时 blocked 轮。 */
    const requeued = new Map()

    function noteRequeued(sessionId, declaration) {
        const { turn, step, kind, messageIds } = declaration ?? {}
        if (typeof sessionId !== 'string' || sessionId.trim() === '' || !Number.isSafeInteger(turn) || turn <= 0
            || step !== 1 || kind !== 'durably-requeued' || !Array.isArray(messageIds) || messageIds.length === 0
            || messageIds.some(id => typeof id !== 'string' || id === '') || new Set(messageIds).size !== messageIds.length) {
            throw new TypeError('noteRequeued 需要会话、正整数轮次、首步及非空唯一 messageIds 的持久重排声明')
        }
        const previous = requeued.get(sessionId)
        const ids = new Set(messageIds)
        if (previous !== undefined && (previous.turn !== turn || previous.ids.size !== ids.size || [...ids].some(id => !previous.ids.has(id)))) {
            throw new TypeError('同一轮不能改写重排声明')
        }
        requeued.set(sessionId, { turn, ids })
    }

    function forgetRequeued(sessionId) {
        requeued.delete(String(sessionId))
    }
    /** 按 key 前缀登记的现算方：`前缀` → `refresh(sessionId, key, currentText)`。 */
    const refreshers = new Map()
    /**
     * 每条附提醒上次现算的结果：`id` → `{ version, at, text }`，只对算的时候那一版有效。原生每个准入的步骤都会来取，
     * 一轮好几步，不必每步都重算。现算的正文只放在内存里，取的时候盖过存下的原文。不写回存储：写盘失败不该让这一轮失败，
     * 也不能和撤掉已交到的提醒撞车（先读后整条写，会把刚撤掉的写回来）。重启以后没了，下次交出前再算。
     */
    const refreshed = new Map()

    function currentOf(id) {
        const current = versions.get(id)
        if (current !== undefined) return current
        if (attachments().get(id) === undefined) return undefined
        const restored = { version: ++lastVersion, onTaken: undefined, written: Promise.resolve(true) }
        versions.set(id, restored)
        settled.set(id, restored)
        return restored
    }

    function versionOf(id) {
        return currentOf(id)?.version ?? 0
    }

    function attach(sessionId, key, text, { onTaken, speaker } = {}) {
        if (typeof key !== 'string' || key === '') throw new TypeError('attach 需要 key')
        if (typeof text !== 'string' || text.trim() === '') throw new TypeError('attach 需要 text')
        const id = attachmentId(String(sessionId), key)
        // 重新附上就是新正文：之前现算的作废；换了一版，执行方之前取走的旧版不算交到新的。
        refreshed.delete(id)
        const item = { sessionId: String(sessionId), key, text, at: now(), ...speaker === undefined ? {} : { speaker } }
        return write(id, item, () => attachments().put(id, item), typeof onTaken === 'function' ? onTaken : undefined)
    }

    function detach(sessionId, key) {
        return remove(attachmentId(String(sessionId), key))
    }

    /** 撤掉一条：当场换一版、记成撤掉，再写存储域。 */
    function remove(id) {
        refreshed.delete(id)
        return write(id, null, () => attachments().delete(id))
    }

    /**
     * 当场换一版、记下还没写完的改动。写成了记成最后写成的一版，之后没有更新的改动就不再记，撤掉的也不再记版本；
     * 写失败、之后也没有更新的改动，退回最后写成的那一版（正文、版本、回调一起退）。
     */
    function write(id, item, run, onTaken) {
        const current = { version: ++lastVersion, onTaken, written: null }
        versions.set(id, current)
        const change = { version: current.version, item }
        unsettled.set(id, change)
        let writing
        try {
            writing = Promise.resolve(run())
        } catch (error) {
            writing = Promise.reject(error)
        }
        const latest = () => unsettled.get(id)?.version === current.version
        const result = writing.then(() => {
            if (item === null) settled.delete(id)
            else settled.set(id, current)
            if (!latest()) return
            unsettled.delete(id)
            if (item === null) versions.delete(id)
        }, error => {
            if (latest()) {
                unsettled.delete(id)
                const back = settled.get(id)
                if (back === undefined) versions.delete(id)
                else versions.set(id, back)
            }
            throw error
        })
        current.written = result.then(() => true, () => false)
        return result
    }



    function pending(sessionId, key) {
        const id = attachmentId(String(sessionId), key)
        const change = unsettled.get(id)
        return change !== undefined ? change.item !== null : attachments().get(id) !== undefined
    }

    /** 这个会话还没交到的提醒，按附上的先后。 */
    function listRecords(id) {
        const isHub = id === hub()
        const dutyId = duty()
        const matches = item => item.sessionId === id || (isHub && item.sessionId === 'hub')
            || (item.sessionId === 'duty' && (!dutyEnabled() ? isHub : dutyId !== null && id === dutyId))
        const current = new Map([...attachments().entries()].filter(([, item]) => matches(item)))
        for (const [recordId, change] of unsettled) {
            if (change.item === null) current.delete(recordId)
            else if (matches(change.item)) current.set(recordId, change.item)
        }
        const textOf = (recordId, text) => {
            const done = refreshed.get(recordId)
            return done?.version === versionOf(recordId) && done.text !== undefined ? done.text : text
        }
        return [...current.entries()].sort(([, a], [, b]) => a.at - b.at)
            .map(([recordId, { key, text, at, speaker }]) => ({
                recordId, key, text: textOf(recordId, text), at, ...speaker === undefined ? {} : { speaker },
            }))
    }

    /** delivering 时记下本轮实际取走的版本，并在知会正文前加来源标注。 */
    function list(sessionId, { delivering = false } = {}) {
        const id = String(sessionId)
        const open = delivering ? delivered.get(id) : undefined
        return listRecords(id).map(({ recordId, ...item }) => {
            if (open !== undefined) {
                const version = currentOf(recordId)
                if (version !== undefined) open.taken.set(version, recordId)
            }
            return delivering && item.speaker !== undefined ? { ...item, text: formatNotice(item.text, item.speaker).text } : item
        })
    }

    /** 原生准入后按顺序追加：相邻的普通提醒合在一起，知会按各自的发送方单独写，再记入本轮账本。 */
    function deliverNative(sessionId, turn, append) {
        const id = String(sessionId)
        const open = delivered.get(id)
        if (open?.turn !== turn) return
        const batch = new Map()
        let texts = []
        for (const { recordId, text, speaker } of listRecords(id)) {
            const version = currentOf(recordId)
            if (open.taken.has(version)) continue
            batch.set(version, recordId)
            if (speaker === undefined) {
                texts.push(text)
                continue
            }
            if (texts.length > 0) {
                append(texts)
                texts = []
            }
            const notice = formatNotice(text, speaker)
            append([notice.text], notice.source)
        }
        if (texts.length > 0) append(texts)
        for (const [version, recordId] of batch) open.taken.set(version, recordId)
    }

    /** key 命中的已登记前缀里最长的那一个（前缀有重叠时用最长的）。 */
    function prefixOf(key) {
        let best = null
        for (const prefix of refreshers.keys()) {
            if (key.startsWith(prefix) && (best === null || prefix.length > best.length)) best = prefix
        }
        return best
    }

    /** 在 `ms` 内没有结果就拒绝；不管结果如何都清掉定时器。 */
    function within(value, ms) {
        let timer
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`超过 ${ms} 毫秒没有结果`)), ms)
            timer.unref?.()
        })
        return Promise.race([value, timeout]).finally(() => clearTimeout(timer))
    }

    /**
     * 登记一类附提醒的现算方，交给拥有这类提醒的插件在启动时登记（重启后还在）。
     * @param prefix - 非空字符串前缀。
     * @param refresh - `async (sessionId, key, currentText) => string | null`，交出那一刻现算正文。
     * @returns 注销函数，只注销自己这一份。
     */
    function registerRefresher(prefix, refresh) {
        if (typeof prefix !== 'string' || prefix === '') throw new TypeError('registerRefresher 需要非空前缀')
        if (typeof refresh !== 'function') throw new TypeError('refresh 必须是函数')
        if (refreshers.has(prefix)) throw new Error(`附提醒前缀 ${prefix} 已经有现算方`)
        refreshers.set(prefix, refresh)
        let live = true
        return () => {
            if (!live) return
            live = false
            if (refreshers.get(prefix) === refresh) refreshers.delete(prefix)
        }
    }

    /**
     * 把会话还没交到的、命中了现算方的附提醒在交出前现算一遍，写回正文；`at` 不动。
     * 每条最多等 `timeoutMs`；现算方抛错或超时时保持原文、报 `core/attach-refresh-failed`；返回空值时保持原文。
     * 同一条 `minIntervalMs` 内只算一次（原生每一步都来取）。不抛错。
     */
    async function refresh(sessionId, { timeoutMs = 5000, minIntervalMs = 30_000 } = {}) {
        const id = String(sessionId)
        // 正文和版本在同一刻取下：等前面几条现算的时候，后面的可能又被附上、撤掉，取下的正文就不是那时的版本了。
        const items = listRecords(id).map(item => ({ item, version: versionOf(item.recordId) }))
        for (const { item, version } of items) {
            const prefix = prefixOf(item.key)
            if (prefix === null) continue
            const { recordId } = item
            if (versionOf(recordId) !== version) continue
            const last = refreshed.get(recordId)?.version === version ? refreshed.get(recordId) : undefined
            if (now() - (last?.at ?? -Infinity) < minIntervalMs) continue
            const entry = { version, at: now(), text: last?.text }
            refreshed.set(recordId, entry)
            let value
            try {
                value = await within(refreshers.get(prefix)(id, item.key, item.text), timeoutMs)
            } catch (error) {
                report('core/attach-refresh-failed', { sessionId: id, text: `附提醒 ${item.key} 交出前没能现算（${describeError(error)}），交的是附上时的原文` })
                continue
            }
            if (typeof value !== 'string' || value.trim() === '') continue
            // 算的时候是哪一版就只算那一版的：等的这段时间里重新附上、撤掉或者写失败退回了，结果不用。
            entry.text = value
        }
    }

    function forgetClaimed(sessionId, turn) {
        const id = failureId(String(sessionId), turn)
        claimed.delete(id)
        forgotten.add(id)
    }

    function noteClaimed(sessionId, turn, message) {
        const id = failureId(String(sessionId), turn)
        if (forgotten.has(id)) return
        const list = claimed.get(id) ?? []
        list.push({ message, time: now() })
        claimed.set(id, list)
    }

    /** 同轮只扣这次放回的领取项；保留原领取范围供持久重排声明核对。 */
    function noteRestored(sessionId, turn, message) {
        const list = claimed.get(failureId(String(sessionId), turn))
        const item = list?.findLast(entry => !entry.restored && String(entry.message.id) === String(message.id))
        if (item !== undefined) item.restored = true
    }

    /** pre-step 写好出处以后，用写好的那份换掉领走时记下的（领走时还没有出处）。 */
    function noteStamped(sessionId, turn, messages) {
        const id = failureId(String(sessionId), turn)
        if (forgotten.has(id)) return
        const list = claimed.get(id)
        if (list === undefined) return
        const byId = new Map(messages.map(message => [String(message.id), message]))
        for (const item of list) item.message = byId.get(String(item.message.id)) ?? item.message
    }

    async function recordFailure(sessionId, turn, code, inputs, why = '') {
        const id = failureId(sessionId, turn)
        if (failures().get(id) !== undefined) return
        if (inputs.length > 0) await attach(sessionId, `turn-failed:${turn}`, failureNotice(turn, code, inputs, why))
        await failures().put(id, { sessionId, turn, code, at: now() })
        report('turn-failed', {
            sessionId,
            text: `第 ${turn} 轮以 ${code}${why === '' ? ' ' : `（${why}）`}结束，${inputs.length} 条输入没有得到回应${inputs.length > 0 ? '，已附给下一轮' : ''}`,
            data: { turn, code, inputs: inputs.length },
        })
    }

    function takeDelivered(sessionId, turn) {
        const open = delivered.get(sessionId)
        if (open === undefined || open.turn !== turn) return new Map()
        delivered.delete(sessionId)
        return open.taken
    }

    function noteTurnStart(sessionId, turn) {
        const id = String(sessionId)
        requeued.delete(id)
        // 新一轮开始时还留着的，是没等到 turn/end 的旧轮记下的，不会再有人取，直接换掉。
        if (turn === undefined || turn === null) delivered.delete(id)
        else delivered.set(id, { turn, taken: new Map() })
    }

    /** 一轮结束（实时的 `turn/end`）：只处理本轮取走的版本；失败的输入记成未得到回应。 */
    async function noteTurnEnd(sessionId, event) {
        const id = String(sessionId)
        const { turn, reason } = event.data
        const deliveredThisTurn = takeDelivered(id, turn)
        const claimKey = failureId(id, turn)
        const declaration = requeued.get(id)?.turn === turn ? requeued.get(id) : undefined
        if (declaration !== undefined) requeued.delete(id)
        if (forgotten.delete(claimKey)) {
            claimed.delete(claimKey)
            return
        }
        const taken = claimed.get(claimKey) ?? []
        const ids = new Set(taken.map(({ message }) => String(message.id)))
        if (reason?.kind === 'blocked' && declaration !== undefined && ids.size > 0
            && ids.size === declaration.ids.size && [...ids].every(id => declaration.ids.has(id))) {
            claimed.delete(claimKey)
            return
        }
        // 失败的一轮领走的输入，等失败记录写成了才放掉：写失败时再处理这一轮还拿得到，不会按 0 条记成已处理。
        if (!FAILED_REASONS.has(reason?.kind)) claimed.delete(claimKey)
        if (reason?.kind === 'max-tokens') {
            report('turn-truncated', { sessionId: id, text: `第 ${turn} 轮的回复到了输出上限，被截断了`, data: { turn } })
        }
        if (reason?.kind === 'completed' || reason?.kind === 'max-tokens') {
            const events = await readEvents(id)
            if (!modelRan(events, turn)) return
            for (const [version, recordId] of deliveredThisTurn) {
                if (!await version.written) continue
                if (versions.get(recordId) !== version) continue
                const removing = remove(recordId)
                await removing
                try {
                    version.onTaken?.()
                } catch {
                    // 回调出错不影响已经撤掉。
                }
            }
            return
        }
        if (!FAILED_REASONS.has(reason?.kind)) return
        const code = failureCode(reason)
        // 额度用完、执行方有闸门：由闸门恢复后唤醒，不算失败的一轮。
        if (reason.kind === 'error' && await gatedFailure(id, code)) {
            claimed.delete(claimKey)
            return
        }
        const inputs = taken.filter(item => !item.restored).map(({ message, time }) => inputLine(message, time, timezone, resolve))
        try {
            await recordFailure(id, turn, code, inputs, failureMessage(reason))
        } catch (error) {
            // 实时的轮末只处理一次，写失败就没人再附了：照实报出丢了几条，不让它只剩一句内部错误。
            // 先写的是提醒、后写的是“已处理”标记，可能只坏了后一步：那样提醒已经附上，照实说。
            const attached = inputs.length > 0 && pending(id, `turn-failed:${turn}`)
            report('turn-failed-unrecorded', {
                sessionId: id,
                text: attached
                    ? `第 ${turn} 轮以 ${code} 结束，${inputs.length} 条输入的提醒已附给下一轮，但“已处理”标记写失败（${describeError(error)}）`
                    : `第 ${turn} 轮以 ${code} 结束，${inputs.length} 条输入没有得到回应，附给下一轮时写失败（${describeError(error)}），下一轮不会自动带上`,
                data: { turn, code, inputs: inputs.length, attached },
            })
            return
        }
        claimed.delete(claimKey)
    }

    /** 会话恢复了：最后一轮是强杀后补上的 `interrupted`、又没处理过的，按失败的一轮处理一次。 */
    async function noteResumed(sessionId) {
        const id = String(sessionId)
        const events = await readEvents(id)
        const end = events.findLast(event => event?.type === 'turn/end')
        if (end?.data?.reason?.kind !== 'interrupted') return
        const turn = end.data.turn
        const inputs = events.filter(event => event?.type === 'user/message' && event.data.source?.kind !== ATTACHMENT_MESSAGE_SOURCE && event.data.source?.kind !== 'turn-gate'
            && event.seq < end.seq && turnOf(events, event) === turn)
            .map(event => inputLine(event.data, event.time, timezone, resolve))
        await recordFailure(id, turn, 'INTERRUPTED', inputs)
    }

    return Object.freeze({ attach, detach, pending, list, deliverNative, registerRefresher, refresh, noteClaimed, noteRestored, noteStamped, forgetClaimed, noteRequeued, forgetRequeued, noteTurnStart, noteTurnEnd, noteResumed })
}

/** 一条事件落在第几轮（它前面最近的 `turn/start`）。 */
function turnOf(events, target) {
    let turn = null
    for (const event of events) {
        if (event === target) return turn
        if (event?.type === 'turn/start') turn = event.data.turn
    }
    return turn
}
