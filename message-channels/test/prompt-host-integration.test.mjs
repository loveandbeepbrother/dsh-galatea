import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'

import { hostHas, makeHarness, waitFor } from '../../framework/test/harness.mjs'
import { createMainTextIngress, IngressError } from '../channel-ingress.js'
import { originOf } from '../runtime.js'

const OWNER = Object.freeze({ kind: 'user' })
const PRIVATE_IDENTITY = Object.freeze({ platform: 'qq', accountId: 'bot-1', conversationId: 'owner-1', senderId: 'owner-1' })

async function startHost(t) {
    // 复用真实 Core、上游会话服务及 JSONL 日志的测试装配。模型响应沿用夹具的 development_fake provider。
    const h = await makeHarness(t, { controller: true })
    const { core, sessionController } = h.ctx
    assert.ok(sessionController instanceof SessionController)
    const hasSourcePrompt = hostHas(sessionController, 'promptWithSource')
    const { sessionId } = await sessionController.create({ cwd: h.workDirectory })
    return { h, core, sessionId, hasSourcePrompt }
}

function bindPrivateChannel(t, ctx, sessionId) {
    const ingress = createMainTextIngress(ctx, { ...PRIVATE_IDENTITY, sessionId })
    t.after(() => ingress.close())
    return ingress
}

function inboxInsertions(events) {
    return events.filter(event => event.type === 'agent/inbox/spliced').flatMap(event => event.data.inserted.map(message => ({ seq: event.seq, message })))
}

async function readLoggedInput(h, sessionId, requestId) {
    await waitFor(async () => (await h.turnEnds(sessionId)).length === 1, `等待消息 ${requestId} 所在轮结束`)
    const events = (await h.events(sessionId)).filter(event => event.type === 'user/message' && event.data.source?.rpcId === requestId)
    assert.equal(events.length, 1)
    return events[0]
}

function assertHostRejection(error, message, hasSourcePrompt) {
    assert.ok(error instanceof TypeError)
    assert.equal(error.code, 'INVALID_PROMPT_ATTRIBUTION')
    assert.ok(error.cause instanceof (hasSourcePrompt ? RemoteError : Error))
    if (!hasSourcePrompt) assert.ok(!(error.cause instanceof RemoteError))
    assert.equal(error.cause.code, 'gateway/bad-request')
    assert.equal(error.message, describeError(error.cause))
    assert.match(error.cause.message, message)
    return true
}

test('真实 Host 保存 QQ 私聊的本人出处，渠道重放仍引用同一条入箱原件', async t => {
    const { h, core, sessionId } = await startHost(t)
    const ingress = bindPrivateChannel(t, h.ctx, sessionId)
    const input = {
        kind: 'private', ...PRIVATE_IDENTITY, messageId: 'qq-private-1',
        text: '私聊里本人说的话', origin: originOf(PRIVATE_IDENTITY, false),
    }

    const accepted = await ingress.admit(input)
    assert.equal(accepted.status, 'accepted')
    assert.equal(accepted.sessionId, sessionId)
    const logged = await readLoggedInput(h, sessionId, accepted.requestId)
    await ingress.close()
    const replay = bindPrivateChannel(t, h.ctx, sessionId)
    assert.deepEqual(await replay.admit(input), accepted)

    const insertions = inboxInsertions(await h.events(sessionId))
        .filter(({ message }) => message.source?.rpcId === accepted.requestId)
    assert.equal(insertions.length, 1)
    const [{ seq, message }] = insertions
    assert.equal(seq, accepted.seq)
    assert.equal(message.id, accepted.messageId)
    assert.equal(logged.data.id, accepted.messageId)
    assert.deepEqual(message.content, [{ type: 'text', text: input.text }])
    for (const { source } of [message, logged.data]) {
        assert.equal(source.kind, 'user')
        assert.equal(source.speakerOrigin, 'host')
        assert.deepEqual(source.speaker, OWNER)
        assert.deepEqual(source.via, { exit: 'qq', label: 'QQ 私聊' })
    }
    assert.deepEqual(core.provenance.resolve(logged.data), { speaker: OWNER })
    assert.equal(core.classify(logged.data), 'prompt')
    assert.deepEqual(await core.provenance.latestFromUser(sessionId), { own: { text: input.text, time: logged.time } })
})

test('真实 Host 将无昵称群友存为 party，读取日志时区分作者和提问意图', async t => {
    const { h, core, sessionId } = await startHost(t)
    const requestId = 'qq-group-1'
    const text = '群友请帮忙核对时间'
    const speaker = { kind: 'party', exit: 'qq', name: undefined }
    const via = { exit: 'qq', label: 'QQ 群「项目」' }

    const result = await core.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
        { speaker, via }, new AbortController().signal)
    assert.equal(result.accepted, true)

    const logged = await readLoggedInput(h, sessionId, requestId)
    const storedSpeaker = { kind: 'party', exit: 'qq' }
    assert.equal(logged.data.source.speakerOrigin, 'host')
    assert.deepEqual(logged.data.source.speaker, storedSpeaker)
    assert.deepEqual(logged.data.source.via, via)
    assert.deepEqual(core.provenance.resolve(logged.data), { speaker: storedSpeaker })
    assert.equal(core.classify(logged.data), 'prompt')
    assert.deepEqual(await core.provenance.latestFromUser(sessionId), {
        own: null,
        otherAfter: { text, time: logged.time, speaker: storedSpeaker },
    })
})

test('真实 Host 保存 Team 面板的本人出处和 reply: none', async t => {
    const { h, core, sessionId } = await startHost(t)
    const requestId = 'team-panel:direct-1'
    const text = '在面板里给成员发消息'
    const reply = { to: 'none' }

    const result = await core.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
        { speaker: OWNER, reply }, new AbortController().signal)
    assert.equal(result.accepted, true)

    const logged = await readLoggedInput(h, sessionId, requestId)
    assert.equal(logged.data.source.speakerOrigin, 'host')
    assert.deepEqual(logged.data.source.reply, reply)
    assert.deepEqual(core.provenance.resolve(logged.data), { speaker: OWNER })
    assert.deepEqual(await core.provenance.latestFromUser(sessionId), { own: { text, time: logged.time } })
})

test('真实 Host 前置拒绝无入箱，出处不合法时保留 cause，渠道收到 INVALID_MESSAGE', async t => {
    const { h, core, sessionId, hasSourcePrompt } = await startHost(t)
    // 只有空白的正文：上游 0.2.2-rc.5 起空 content 是“继续生成”，不再是前置拒绝。
    await assert.rejects(
        core.prompt({ requestId: 'blank-host-prompt', sessionId, mode: 'queue', content: [{ type: 'text', text: '   ' }] },
            { speaker: OWNER }, new AbortController().signal),
        error => {
            if (hasSourcePrompt) return assertHostRejection(error, /non-whitespace text/, hasSourcePrompt)
            assert.ok(error instanceof TypeError)
            assert.match(error.message, /需要.*文本或图片输入/)
            return true
        },
    )

    const ingress = bindPrivateChannel(t, h.ctx, sessionId)
    // 渠道要求非空正文。这里用有效文本抵达 Host，再由其 JSON 快照拒绝作者属性里的嵌套 undefined。
    await assert.rejects(ingress.admit({
        kind: 'private', ...PRIVATE_IDENTITY, messageId: 'qq-invalid-attribution', text: '有正文的渠道消息',
        origin: { speaker: { ...OWNER, extra: { value: undefined } } },
    }), error => {
        assert.ok(error instanceof IngressError)
        assert.equal(error.code, 'INVALID_MESSAGE')
        return assertHostRejection(error.cause, hasSourcePrompt ? /losslessly JSON-serializable/ : /无损序列化为 JSON/, hasSourcePrompt)
    })
    assert.deepEqual(inboxInsertions(await h.events(sessionId)), [])
    assert.deepEqual(await h.inputMessages(sessionId), [])
})


test('官方兼容投递用框架装配的真实附件服务，纯图不补文本', async t => {
    const h = await makeHarness(t, { controller: true })
    const { sessionController } = h.ctx
    Object.defineProperty(sessionController, 'promptWithSource', { value: undefined })
    const { sessionId } = await sessionController.create({ cwd: h.workDirectory })
    const ingress = bindPrivateChannel(t, h.ctx, sessionId)
    const input = {
        kind: 'private', ...PRIVATE_IDENTITY, messageId: 'demo-pure-image', text: '',
        origin: originOf(PRIVATE_IDENTITY, false), images: [{
            mediaType: 'image/png',
            data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg4bcAAABmAExE3KK5AAAAAElFTkSuQmCC',
        }],
    }
    const receipt = await ingress.admit(input)
    assert.equal(receipt.status, 'accepted', JSON.stringify(receipt))
    const saved = inboxInsertions(await h.events(sessionId)).find(({ message }) => message.id === receipt.messageId)
    assert.equal(saved.seq, receipt.seq)
    assert.deepEqual(saved.message.content.map(part => part.type), ['image'])
    assert.ok(saved.message.content[0].attachment)
    assert.deepEqual(await ingress.admit(input), receipt)
    await readLoggedInput(h, sessionId, receipt.requestId)
})
