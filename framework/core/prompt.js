/**
 * Host 输入走 `core.prompt`，随输入写明作者。渠道消息、Team 面板发话走这里；程序的消息走 `core.deliver`。
 *
 * - 部署前排空（`drain.js`）时不调上游，返回 `{ accepted: false, draining: true }`：消息留在调用方自己的持久队列里
 *   （渠道的 incoming、team 的 directs），排空结束再交。不由核心代为重放：渠道要拿上游的结果记原件的位置。
 * - 调用方漏处理 `draining` 也只会看到一次没被接受，按失败显示，不会悄悄开轮。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/prompt
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { describeError } from '../executor/errors.js'
import { sendOpeningInput } from './deliver.js'
import { originFields, validSpeaker } from './provenance.js'

function serial(chains, key, job) {
    const result = (chains.get(key) ?? Promise.resolve()).then(job)
    const tail = result.catch(() => {})
    chains.set(key, tail)
    void tail.then(() => { if (chains.get(key) === tail) chains.delete(key) })
    return result
}

function promptError(code, message) {
    return Object.assign(new Error(message), { code })
}

/** 只凭本会话自己写下的入箱事件认回执。附件准入会改写图块，原件按正文和图块位置核对。 */
function receiptOf(session, { requestId, content }) {
    let receipt = null
    for (const event of session.snapshotEvents(session.inheritedEventCount)) {
        if (event.type !== 'agent/inbox/spliced') continue
        for (const message of event.data.inserted) {
            if (message.source?.kind !== 'user' || message.source.rpcId !== requestId) continue
            const same = message.role === 'user' && message.content.length === content.length
                && content.every((part, index) => {
                    const stored = message.content[index]
                    return stored.type === part.type && (part.type !== 'text' || stored.text === part.text)
                })
            if (!same || (receipt !== null && receipt.messageId !== String(message.id))) {
                throw promptError('INPUT_CONFLICT', `requestId ${requestId} 对应不同输入`)
            }
            if (!message.id || !Number.isSafeInteger(event.seq) || event.seq < 0) {
                throw promptError('PROMPT_RECEIPT_UNCONFIRMED', `requestId ${requestId} 没有可核实的入箱回执`)
            }
            receipt ??= { messageId: String(message.id), seq: event.seq }
        }
    }
    return receipt
}

function channelReplyOf(source) {
    return source.via === undefined ? undefined : { to: 'exit' }
}

function createInboxPrompt({ resolveAgent, currentAgent, admitContent, modelInfo, flush, draining }) {
    const requests = new Map()
    const images = new WeakMap()
    return (payload, source, signal) => serial(requests, JSON.stringify([payload.sessionId, payload.requestId]), async () => {
        if (draining(payload.sessionId, channelReplyOf(source))) return { accepted: false, draining: true }
        signal?.throwIfAborted()
        const { sessionId, requestId, content, mode } = payload
        if (typeof requestId !== 'string' || requestId === '' || !Array.isArray(content) || !content.length
            || !content.every(part => part?.type === 'text' && typeof part.text === 'string'
                || part?.type === 'image' && typeof part.data === 'string' && typeof part.mediaType === 'string')
            || !content.some(part => part.type === 'image' || part.text.trim()) || !['queue', 'steer'].includes(mode)) {
            throw new TypeError('兼容投递需要请求号、queue 或 steer，以及文本或图片输入')
        }
        const agent = await resolveAgent(sessionId)
        const hasImage = content.some(part => part.type === 'image')
        const admit = async () => {
            signal?.throwIfAborted()
            let receipt = receiptOf(agent.session, payload)
            if (receipt === null) {
                const selection = hasImage ? agent.model.current() : undefined
                if (selection !== undefined) {
                    const model = await modelInfo(selection.provider, selection.model)
                    if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
                        throw promptError('session/attachment-invalid', `模型 ${selection.model} 不支持图片输入`)
                    }
                }
                const admitted = await admitContent(content)
                signal?.throwIfAborted()
                if (draining(sessionId, channelReplyOf(source))) return { accepted: false, draining: true }
                if (currentAgent(sessionId) !== agent) throw promptError('session/not-found', `会话 ${sessionId} 在准入期间已离开`)
                receipt = receiptOf(agent.session, payload)
                if (receipt === null) {
                    const message = createUserMessage({ content: admitted, source: { kind: 'user', rpcId: requestId, ...source } })
                    sendOpeningInput(agent, message, mode === 'steer')
                    receipt = receiptOf(agent.session, payload)
                }
            }
            if (receipt === null || await flush(agent.session) !== true) {
                throw promptError('PROMPT_RECEIPT_UNCONFIRMED', `requestId ${requestId} 的入箱持久化未确认`)
            }
            return { accepted: true }
        }
        return hasImage ? serial(images, agent, admit) : admit()
    })
}

/**
 * @param deps.controller - 取上游的 `sessionController`（按需取：核心装上时它可能还没有）。
 * @param deps.draining - 按目标会话和回复去向判断是否挡住这次准入。
 */
export function createPrompt({ controller, draining, ...inbox }) {
    const inboxPrompt = typeof inbox.resolveAgent === 'function' ? createInboxPrompt({ ...inbox, draining }) : null
    return async function prompt(payload, attribution, signal) {
        let origin
        try {
            if (!validSpeaker(attribution?.speaker)) throw new TypeError('core.prompt 需要合法的 speaker')
            if (attribution.reply !== undefined && attribution.reply?.to !== 'none') {
                throw new TypeError('core.prompt 的 reply 只能写 { to: "none" }')
            }
            origin = originFields(attribution)
            const { spokeAt, receivedAt } = attribution
            if (spokeAt !== undefined || receivedAt !== undefined) {
                if (!Number.isSafeInteger(spokeAt) || !Number.isSafeInteger(receivedAt) || spokeAt < 0 || spokeAt >= receivedAt) {
                    throw new TypeError('core.prompt 的 spokeAt、receivedAt 须成对提供，为非负安全整数毫秒且按先后排列')
                }
                Object.assign(origin, { spokeAt, receivedAt })
            }
        } catch (error) {
            error.code = 'INVALID_PROMPT_ATTRIBUTION'
            throw error
        }
        if (draining(payload?.sessionId, channelReplyOf(origin))) return { accepted: false, draining: true }
        const value = controller()
        const speaker = Object.fromEntries(Object.entries(attribution.speaker).filter(([, field]) => field !== undefined))
        const source = {
            speakerOrigin: 'host', speaker, ...origin,
            ...attribution.reply === undefined ? {} : { reply: { to: 'none' } },
        }
        try {
            if (typeof value?.promptWithSource === 'function') return await value.promptWithSource(payload, source, signal)
            if (!inboxPrompt) throw promptError('PROMPT_WITH_SOURCE_UNAVAILABLE', '没有 sessionController.promptWithSource，也没有装配框架兼容入箱')
            const snapshot = snapshotJsonValue(source)
            if (snapshot === undefined) throw promptError('gateway/bad-request', 'core.prompt 的作者和出处必须能无损序列化为 JSON')
            return await inboxPrompt(payload, snapshot, signal)
        } catch (error) {
            if (error?.code === 'gateway/bad-request') {
                throw Object.assign(new TypeError(describeError(error), { cause: error }), { code: 'INVALID_PROMPT_ATTRIBUTION' })
            }
            throw error
        }
    }
}
