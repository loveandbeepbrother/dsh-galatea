/**
 * 程序往会话里放消息的唯一入口 `core.deliver`。
 *
 * - 去重保持简单：同一个 `key`（记在 `source.deliveryKey`）或调用方给的消息编号在这个会话的日志里出现过，
 *   就算交过，返回 `duplicate`。不按消息状态判。
 * - 出处在放进去时写进 `source`：`speaker`（必填；没写的记"未知"并报异常，照常放进去）、`via`、`link`；
 *   `source.intent` 和回复去向 `reply` 原样记在 `source` 里，分类和 turn-route 以后按它们读。
 * - `wake`：`now`（默认）= 上游 `followup`；`next-turn` = 排进下一轮、不叫醒；`none` = `inject`，并进下一步、不叫醒；
 *   `steer` = 上游 `steer`：先以插话入箱，回答边界可留给下一轮；空闲时直接叫醒。原意记在 `source.deliveryWake`，不随挪存改写。
 * - 落盘才算交出：`flush` 成了返回 `delivered`，没成返回 `unknown` 并写明原因（消息可能已经在会话里）。
 * - 交不出返回 `unavailable` 并写明原因，不静默吞掉。
 * - `options.expectedAgent`：调用方声明它拥有的运行实例。入箱与当前身份核对同步完成，实例已离开就 `unavailable`，不恢复或转投替代实例。
 *   声明只在进程内有效，不写进消息；排空时不能延后存储，返回 `unavailable`，`cause` 为 `draining`（已有工作的后续可照常用 `drain: 'pass'`）。
 * - 外部调用方的会话（角色 `external`）不跑轮：交给它的一律 `unavailable`，并报一条异常（项目任务、定时提醒指错了会话时看得见）。
 * - `images`：收裸图片或已准入的附件引用。正文后的图片块与排空暂存只保存附件引用。
 * - 回复去向是 `{to:'exit'}` 的，先核对目标会话接着出口（`core.exits`）；没接就 `unavailable`，不放进去
 *   （放进去了回复也发不到任何地方，调用方以为对方会在群里说）。
 * - 部署前排空（`drain.js`）：校验照旧，之后先存进核心，返回 `held`，排空结束或重启后再交。
 *   已经在做的事的后续（交接前的整理）写 `drain: 'pass'`，照常放进去。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/deliver
 */

import { describeError } from '../executor/errors.js'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { UNKNOWN_SPEAKER, originFields, validSpeaker } from './provenance.js'

/** Host prompt 与程序投递共用的开轮入口；调用方须已核对目标、取消和排空。 */
export function sendOpeningInput(agent, message, steer) {
    if (steer) agent.steer(message)
    else agent.followup(message)
}

export const WAKES = Object.freeze(['now', 'next-turn', 'none', 'steer'])
export const DUTY_FALLBACK_PREFIX = '（当前未设值班会话，自动转交中枢）\n'
/** 放进会话的图片能是哪几种（和上游的图片块、渠道准入一致）。 */
export const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function isAdmittedImage(image) {
    const id = image?.attachment?.attachmentId
    return typeof id === 'string' && id.trim() !== ''
}

/** 消息是否带有可用于挪存去重的投递键。 */
export function hasDeliveryKey(message) {
    return typeof message?.source?.deliveryKey === 'string'
}

export function drainDisposition(message, declarationOf) {
    if (hasDeliveryKey(message)) return 'stash'
    const source = message?.source
    return declarationOf(source?.kind, source?.form)?.onDrain ?? 'unkeyed'
}

/** 收件箱和暂存区共用：有投递原意按原意，否则看来源声明。停机能否舍弃是另一回事。 */
export function opensTurn(message, declarationOf) {
    const source = message?.source ?? {}
    if (source.kind === 'turn-gate') return false
    // team 的接续话先安静入箱，解除暂缓后由核心叫醒；即使没有其他输入，它也能开轮。
    if (source.kind === 'team-message' && typeof source.memoryResume === 'string') return true
    if (source.deliveryWake !== undefined) return source.deliveryWake !== 'none'
    return (source.intent ?? declarationOf(source.kind, source.form)?.intent) !== 'context'
}

/** 普通投递按编号或键查日志。保留原编号的补交只按键查旧入箱记录。 */
export function deliveredBefore(events, { id, key }, preserveId) {
    const matchesId = message => id !== undefined && String(message?.id) === id
    const matchesKey = message => message?.source?.deliveryKey === key
    return events.some((event) => {
        if (event?.type === 'user/message') return matchesId(event.data) || matchesKey(event.data)
        if (event?.type === 'agent/inbox/spliced') {
            return (event.data?.inserted ?? []).some(message => matchesKey(message) || (!preserveId && matchesId(message)))
        }
        return false
    })
}

/**
 * 把收件箱里还没开轮的一条还原成补交参数。
 * 部署前排空时把空闲会话收件箱里的挪进核心存着：正常退出时上游会清掉收件箱，空闲会话又不会自己开轮把它们消化掉。
 * 每次挪存换一个键。无键来源保留原编号和具体会话，以便原生产方继续按编号认领。
 */
export function undeliver(message, queuedWake, { wakeup, declaration } = {}) {
    const { deliveryKey, speaker, reply, annotation: _annotation, via, link, spokeAt, receivedAt, ...source } = message.source ?? {}
    const unkeyed = !hasDeliveryKey(message)
    const preserve = unkeyed || deliveryKey.startsWith('drain-unkeyed:')
    if (unkeyed) source.deliveryWake = wakeup ? 'now' : 'none'
    const wake = source.deliveryWake === 'none' || source.deliveryWake === 'now' ? source.deliveryWake : queuedWake
    const text = (message.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
    const images = (message.content ?? []).filter(block => block?.type === 'image')
        .map(block => block.attachment ? { attachment: block.attachment } : { mediaType: block.mediaType, data: block.data })
    return {
        key: unkeyed ? `drain-unkeyed:${String(message.id)}` : `${deliveryKey}#moved`,
        ...preserve ? { id: String(message.id), stashReplay: { preserveId: true, exactTarget: true } } : {},
        text,
        source,
        speaker: speaker ?? (unkeyed ? declaration?.speaker : undefined),
        wake,
        ...images.length === 0 ? {} : { images },
        ...via === undefined ? {} : { via },
        ...link === undefined ? {} : { link },
        ...reply === undefined ? {} : { reply },
        ...spokeAt === undefined ? {} : { spokeAt },
        ...receivedAt === undefined ? {} : { receivedAt },
    }
}

/**
 * @param deps.hub - 中枢会话编号（没有时为 `null`）。
 * @param deps.readEvents - 读一个会话的全部日志事件。
 * @param deps.resolveAgent - 取会话的 Agent（不在内存里就恢复）；会话不存在时抛错。
 * @param deps.currentAgent - 同步读取会话当前的 Agent；不在内存时返回 `undefined`，不恢复。
 * @param deps.flush - 等会话落盘，返回是否成功。
 * @param deps.report - 报异常。
 * @param deps.roleOf - 会话角色。
 * @param deps.servedBy - 这个会话由哪些出口接（`core.exits.servedBy`）。
 * @param deps.admitImages - 经统一附件库准入尚未存储的图片块。
 * @param deps.draining - 按目标会话和回复去向判断是否要暂存。
 * @param deps.hold - 排空时把这条存起来（`drain.hold`），返回 `{ status: 'held' }`。
 */
export function createDeliver({ hub, duty = () => null, isStoredDuty = () => false, dutyEnabled = () => false, ensureDuty, readEvents, resolveAgent, currentAgent, flush, report, roleOf = () => null, servedBy = () => [], admitImages, draining = () => false, hold }) {
    const chains = new Map()
    const serial = (key, job) => {
        const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(job)
        const tail = next.catch(() => {})
        chains.set(key, tail)
        tail.then(() => {
            if (chains.get(key) === tail) chains.delete(key)
        })
        return next
    }

    /**
     * 把一条消息放进会话。
     * @param to - 会话编号，或逻辑目标 `'hub'`（中枢）、`'duty'`（值班）。
     * @param message - `{ key, id?, text, source, speaker, via?, link?, spokeAt?, receivedAt?, wake?, reply?, images?, drain? }`。
     * @param options.expectedAgent - 可选；预期仍拥有这个会话的 Agent 对象（同一会话号的替代实例也不匹配）。
     * @param options.signal - 可选；只在本次仍有效时入箱，不允许延后持久补交；不能撤回已提交的输入。
     */
    async function deliver(to, message, { expectedAgent, signal } = {}, replay) {
        const { key, id, text, source, spokeAt, receivedAt, wake = 'now', images, drain } = message ?? {}
        const { preserveId, exactTarget } = replay ?? {}
        if (drain !== undefined && drain !== 'pass') throw new TypeError("drain 只能是 'pass'")
        if (typeof to !== 'string' || to === '') throw new TypeError('deliver 需要目标会话')
        if (typeof key !== 'string' || key === '') throw new TypeError('deliver 需要 key')
        if (typeof text !== 'string' || (text.trim() === '' && !(preserveId && images?.length > 0))) {
            throw new TypeError('deliver 需要 text')
        }
        if (typeof source?.kind !== 'string' || source.kind === '') throw new TypeError('deliver 需要 source.kind')
        if (id !== undefined && (typeof id !== 'string' || id === '')) throw new TypeError('id 要是非空字符串')
        if (!WAKES.includes(wake)) throw new TypeError(`wake 只能是 ${WAKES.join('、')}`)
        if (images !== undefined && !(Array.isArray(images) && images.every(image => isAdmittedImage(image)
            || IMAGE_MEDIA_TYPES.includes(image?.mediaType) && typeof image.data === 'string' && image.data !== ''))) {
            throw new TypeError(`images 要是由 { mediaType, data } 或 { attachment } 组成的数组，mediaType 只能是 ${IMAGE_MEDIA_TYPES.join('、')}`)
        }
        const origin = originFields(message)
        if (spokeAt !== undefined || receivedAt !== undefined) {
            if (!Number.isSafeInteger(spokeAt) || !Number.isSafeInteger(receivedAt) || spokeAt < 0 || spokeAt > receivedAt) {
                throw new TypeError('core.deliver 的 spokeAt、receivedAt 须成对提供，为非负安全整数毫秒且按先后排列')
            }
            Object.assign(origin, { spokeAt, receivedAt })
        }
        if (!exactTarget && to === 'duty' && dutyEnabled() && duty() === null) {
            await ensureDuty().catch(error => {
                report('core/duty-unavailable', { text: `值班会话初始化失败（${describeError(error)}）` })
            })
        }
        const dutyId = duty()
        const fallback = !exactTarget && dutyId === null && (to === 'duty' || isStoredDuty(to))
        const sessionId = exactTarget ? to : to === 'hub' || fallback ? hub() : to === 'duty' ? dutyId : to
        if (sessionId === null) return { status: 'unavailable', reason: '没有中枢会话' }
        if (roleOf(sessionId) === 'external') {
            report('core/deliver-to-external', { sessionId, text: `有消息要交给外部调用方的会话 ${sessionId}（来源 ${source.kind}，键 ${key}），这种会话不跑轮，没交`, data: { kind: source.kind, key } })
            return { status: 'unavailable', reason: `会话 ${sessionId} 是外部调用方的会话，不跑轮` }
        }
        if (message.reply?.to === 'exit' && servedBy(sessionId).length === 0) {
            return { status: 'unavailable', reason: `会话 ${sessionId} 没接任何出口（私聊或群），回复发不出去` }
        }
        // 只有排空模块的内部补交沿用旧标记（包括旧消息未标记的情况）。
        const delivery = { ...message, source: replay ? source : { ...source, deliveryWake: wake } }
        if (images?.length > 0) {
            const pending = images.filter(image => !isAdmittedImage(image))
            let admitted = []
            if (pending.length > 0) {
                let reason
                try {
                    admitted = await admitImages?.(pending.map(({ mediaType, data }) => ({ type: 'image', mediaType, data })))
                    if (admitted === undefined) reason = '附件服务不可用，无法保存图片'
                } catch (error) {
                    reason = `图片准入失败（${describeError(error)}）`
                }
                if (reason !== undefined) {
                    report('core/deliver-image-failed', { sessionId, text: reason, data: { kind: source.kind, key } })
                    return { status: 'unavailable', cause: 'image-admission', reason }
                }
            }
            let index = 0
            delivery.images = images.map(image => ({ attachment: isAdmittedImage(image) ? image.attachment : admitted[index++].attachment }))
        }
        // 暂存保留原目标和正文，补交时重新解析逻辑目标。
        if (drain !== 'pass' && draining(sessionId, message.reply)) {
            if (expectedAgent !== undefined || signal !== undefined) {
                return { status: 'unavailable', cause: 'draining', reason: '部署前排空中，绑定当前运行或取消信号的投递不能延后存储' }
            }
            return hold(to, delivery)
        }
        const result = await serial(`${sessionId}\u0000${key}`, () => deliverOnce(sessionId, {
            ...delivery, text: fallback ? DUTY_FALLBACK_PREFIX + text : text, wake, origin,
        }, expectedAgent, signal, preserveId))
        if (!exactTarget && to === 'duty' && dutyId !== null && result.status === 'unavailable') {
            const hubId = hub()
            if (hubId !== null && hubId !== dutyId) {
                return serial(`${hubId}\u0000${key}`, () => deliverOnce(hubId, {
                    ...delivery, text: DUTY_FALLBACK_PREFIX + delivery.text, wake, origin,
                }, expectedAgent, signal))
            }
        }
        return result
    }

    async function deliverOnce(sessionId, { key, id, text, source, speaker, reply, wake, origin, images = [] }, expectedAgent, signal, preserveId) {
        let events
        try {
            events = await readEvents(sessionId)
        } catch (error) {
            return { status: 'unavailable', reason: `读不了会话 ${sessionId} 的日志（${describeError(error)}）` }
        }
        if (deliveredBefore(events, { id, key }, preserveId)) return { status: 'duplicate', ...id === undefined ? {} : { messageId: id } }

        let who = speaker
        if (!validSpeaker(who)) {
            who = UNKNOWN_SPEAKER
            report('core/speaker-missing', {
                sessionId,
                text: `放进会话的消息没写明是谁说的（来源 ${source.kind}，键 ${key}），记成未知`,
                data: { kind: source.kind, key },
            })
        }
        const marked = {
            ...source,
            deliveryKey: key,
            speaker: { ...who },
            ...origin,
            ...reply === undefined ? {} : { reply },
        }
        const content = [
            ...preserveId && text.trim() === '' ? [] : [{ type: 'text', text }],
            ...images.map(image => ({ type: 'image', attachment: image.attachment })),
        ]
        const built = id === undefined
            ? createUserMessage({ content, source: marked })
            : freezeMessage({ id, role: 'user', content, source: marked })

        let agent
        try {
            // 绑定运行时不经过异步解析；核对到入箱之间不能出现 await，避免换实例的窗口。
            agent = expectedAgent === undefined ? await resolveAgent(sessionId) : currentAgent(sessionId)
            if (expectedAgent !== undefined && agent !== expectedAgent) {
                return { status: 'unavailable', reason: `会话 ${sessionId} 预期的运行已经不在，未投递到替代实例` }
            }
        } catch (error) {
            return { status: 'unavailable', reason: `会话 ${sessionId} 取不到（${[error?.code, describeError(error)].filter(Boolean).join('：')}）` }
        }
        if (preserveId && [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].some(message => String(message.id) === id)) {
            return { status: 'duplicate', messageId: id }
        }
        // 此前可以等日志或恢复；取消与实际入箱之间不能再出现 await。
        if (signal?.aborted) return { status: 'unavailable', reason: '投递在入箱前已取消' }
        try {
            if (wake === 'now' || wake === 'steer') sendOpeningInput(agent, built, wake === 'steer')
            else if (wake === 'next-turn') agent.send(built, 'next-turn', false)
            else agent.inject(built)
        } catch (error) {
            return { status: 'unavailable', reason: `会话 ${sessionId} 不收消息（${describeError(error)}）` }
        }
        let flushed
        try {
            flushed = await flush(agent.session)
        } catch (error) {
            return { status: 'unknown', messageId: String(built.id), reason: `落盘出错（${describeError(error)}）` }
        }
        if (flushed !== true) return { status: 'unknown', messageId: String(built.id), reason: '落盘没有成功' }
        return { status: 'delivered', messageId: String(built.id) }
    }

    return deliver
}
