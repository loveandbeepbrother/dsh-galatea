/**
 * 渠道接到框架核心上：真的入口、真的核心、上游真的会话控制器。
 * 渠道准入随 prompt 提交作者和入口，核对上游写入的 source。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createMainTextIngress } from '../channel-ingress.js'
import { originOf, pushEntryOf } from '../runtime.js'
import { join } from 'node:path'
import * as ExperienceModule from '../../framework/experience/index.js'
import { hostRestoresClaims, createUserMessage, makeHarness, memoryPressure, textReply, waitFor, withTimeout } from '../../framework/test/harness.mjs'
import * as ChannelsModule from '../index.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { fixture, bounded, until } from '../../framework/test/final-reply-matrix.mjs'

test('私聊、群消息进会话：日志里记成用户本人说的，via 写明哪个平台、私聊还是哪个群；渠道代为放进来的记成渠道插件、带来源标注', async (t) => {
    const h = await makeHarness(t, { controller: true })
    // 经上游的会话控制器建（真实 DSH 里渠道的会话都是这样建的），它才收这个会话的 prompt。
    const { sessionId } = await h.ctx.sessionController.create({ cwd: h.workDirectory })
    const main = String(sessionId)
    const binding = { platform: 'qq', accountId: 'bot-1', conversationId: 'owner-1', senderId: 'owner-1', sessionId: main }
    const ingress = createMainTextIngress(h.ctx, binding)
    t.after(() => ingress.close?.())
    const send = (messageId, text, origin) => ingress.admit({ kind: 'private', platform: 'qq', accountId: 'bot-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text, origin })
    await send('m-1', '私聊里说的', originOf({ platform: 'qq' }, false))
    const group = originOf({ platform: 'qq', ownerBindingId: 'qq', groupName: '项目-小说', conversationId: 'g-1' }, false)
    const party = { kind: 'party', exit: 'qq', name: '群友' }
    await send('m-2', '群里说的', group)
    await send('m-3', '代为放进来的', originOf({ platform: 'qq' }, true))
    await send('m-4', '群友说的', { ...group, speaker: party, link: 'group-link', reply: { to: 'none' } })
    await waitFor(async () => (await h.inputMessages(main)).length === 4, '四条都进了会话')
    // 不是用户本人说的，核心把来源标注写在第一个文本块开头，所以按"含有"找。
    const messages = await h.inputMessages(main)
    const byText = Object.fromEntries(['私聊里说的', '群里说的', '代为放进来的', '群友说的'].map(text => [text, messages.find(message => message.content.some(block => block.text?.includes(text)))?.source]))
    assert.ok(Object.values(byText).every(source => source?.speakerOrigin === 'host'))
    assert.deepEqual(byText['私聊里说的'].speaker, { kind: 'user' })
    assert.deepEqual(byText['私聊里说的'].via, { exit: 'qq', label: 'QQ 私聊' })
    assert.deepEqual(byText['群里说的'].via, { exit: 'qq', label: 'QQ 群「项目-小说」' })
    assert.deepEqual(byText['代为放进来的'].speaker, { kind: 'program', plugin: 'message-channels-framework' })
    assert.match(byText['代为放进来的'].annotation ?? '', /插件 message-channels-framework.*不是用户本人发言/)
    assert.deepEqual(byText['群友说的'].speaker, party)
    assert.deepEqual(byText['群友说的'].via, group.via)
    assert.equal(byText['群友说的'].link, 'group-link')
    assert.deepEqual(byText['群友说的'].reply, { to: 'none' })
})

for (const conclude of [false, true]) test(`工具${conclude ? '主动收轮' : '普通续步'}期间的渠道插话仍留在本轮`, async t => {
    const h = await makeHarness(t, { controller: true })
    const { sessionId } = await h.ctx.sessionController.create({ cwd: h.workDirectory })
    const main = String(sessionId)
    const agent = h.ctx.agents.get(sessionId)
    const binding = { platform: 'qq', accountId: 'bot-1', conversationId: 'owner-1', senderId: 'owner-1', sessionId: main }
    const ingress = createMainTextIngress(h.ctx, binding)
    t.after(() => ingress.close?.())
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(() => release.resolve())
    h.ctx.tools.register(defineTool({
        name: 'development_fake_sample', description: '样本工具', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async (_args, exec) => {
            entered.resolve()
            await release.promise
            exec.deferContext(createUserMessage({ content: [{ type: 'text', text: '样本工具同批背景' }], source: { kind: 'development-fake-context' } }))
            if (conclude) exec.concludeTurn()
            return '样本工具执行完毕'
        },
    }))
    h.adapter.scripts.push(function* () {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'sample-call', name: 'development_fake_sample', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }, () => textReply('样本续步回复'))
    const send = (messageId, text, steer) => ingress.admit({ kind: 'private', platform: 'qq', accountId: 'bot-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text, steer, origin: originOf(binding, false) })
    await send('sample-open', '样本开轮问题', false)
    try {
        await withTimeout(entered.promise, '工具正在执行')
        await send('sample-steer', '样本轮中问题', true)
    } finally { release.resolve() }
    await withTimeout(agent.whenIdle(), '工具续步收尾')
    const [end, ...extra] = await h.turnEnds(main)
    assert.deepEqual(extra, [])
    const events = await h.events(main)
    const steered = events.find(event => event.type === 'user/message' && event.data.content.some(block => block.text?.includes('样本轮中问题')))
    assert.deepEqual(steered.data.source.speaker, { kind: 'user' })
    assert.ok(events.some(event => event.type === 'step/start' && event.data.turn === end.data.turn && event.data.step === 2 && event.seq < steered.seq), '记在这一轮第 2 步')
    assert.ok(Number.isFinite(steered.data.source.arrivedAt))
    assert.equal(h.adapter.requests.length, 2)
    const second = JSON.stringify(h.adapter.requests[1].messages)
    assert.match(second, /样本工具同批背景/)
    assert.match(second, /样本轮中问题/)
})

function answerWhileWaiting(h, text, reason = 'stop') {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    h.adapter.scripts.push(async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        entered.resolve()
        await release.promise
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: reason } }
    })
    return { entered: entered.promise, release: release.resolve }
}

const targetTurns = async f => (await f.h.turnEnds('matrix')).slice(1).map(event => event.data)
const receivedText = (queue, text) => queue.some(message => message.content.some(block => block.text?.includes(text)))

for (const reason of ['stop', 'max-tokens']) test(`回答步以 ${reason} 结束：晚到来信另开轮，两段各发一次`, async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主在当前轮消费收尾插话')
    const f = await fixture(t, {})
    const current = answerWhileWaiting(f.h, '先答样本甲', reason)
    f.h.adapter.scripts.push(() => textReply('再答样本乙'))
    await f.receive('sample-first', '先问样本甲')
    try {
        await bounded(current.entered, '模型正在写回答')
        await f.receive('sample-late', '再问样本乙')
        await until(() => receivedText(f.agent.inbox.nextStep, '再问样本乙'), '晚到来信确实准入为插话')
    } finally { current.release() }
    await bounded(f.agent.whenIdle(), '两段回答已结束')
    const turns = await targetTurns(f)
    assert.deepEqual(turns.map(turn => turn.reason.kind), [reason === 'stop' ? 'completed' : reason, 'completed'])
    assert.equal(f.judged(), 2, '两轮均走真实原生核对')
    const events = await f.h.events('matrix')
    const late = events.find(event => event.type === 'user/message' && receivedText([event.data], '再问样本乙'))
    assert.equal((await f.h.ctx.core.turnRoute('matrix', turns[1].turn)).trigger, late.data.id)
    assert.deepEqual(events.filter(event => event.type === 'step/start').slice(1).map(event => [event.data.turn, event.data.step]), turns.map(turn => [turn.turn, 1]))
    await bounded(f.runtime.wake(), '渠道对账')
    await until(() => f.sends.length >= f.beforeSends + 2, '两段都实际发送')
    const expected = reason === 'stop' ? '先答样本甲' : '先答样本甲\n\n（回复到了长度上限，后面被截断了。）'
    await bounded(f.runtime.wake(), '再对账不重复发')
    assert.deepEqual(f.sends.slice(f.beforeSends).map(row => row.text), [expected, '再答样本乙'])
    assert.deepEqual(f.reports.filter(row => row.kind === 'core/steer-seen-failed'), [], '原生未声明能力，不报故障')

    if (reason !== 'stop') return
    const probe = await f.h.pluginContext('development-fake-steer-seen')
    for (const failure of ['throw', 'array', 'rejected-promise']) {
        let calls = 0
        const executor = `development-fake-steer-seen-${failure}`
        const off = probe.core.executors.register({
            id: executor, handles: () => true,
            required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: () => null,
                newConversation: () => ({ scheduled: false, reason: 'development_fake' }) },
            optional: { steerSeen: () => {
                if (++calls !== 1) return new Set()
                if (failure === 'throw') throw new Error('development_fake steerSeen')
                if (failure === 'rejected-promise') return Promise.reject(new Error('development_fake async steerSeen'))
                return []
            } },
        })
        try {
            const offset = f.sends.length
            const currentText = `样本当前答复 ${failure}`
            const laterText = `样本延期答复 ${failure}`
            const question = `样本待判插话 ${failure}`
            const answer = answerWhileWaiting(f.h, currentText)
            f.h.adapter.scripts.push(() => textReply(laterText))
            let id
            try {
                await f.receive(`sample-open-${failure}`, `样本当前提问 ${failure}`)
                await bounded(answer.entered, '故障样本正在写回答')
                await f.receive(`sample-late-${failure}`, question)
                await until(() => receivedText(f.agent.inbox.nextStep, question), '真实插话已入箱')
                id = f.agent.inbox.nextStep.find(message => receivedText([message], question)).id
            } finally { answer.release() }
            await bounded(f.agent.whenIdle(), '执行方故障后的两轮结束')
            const ends = (await targetTurns(f)).slice(-2)
            assert.deepEqual(ends.map(turn => turn.reason.kind), ['completed', 'completed'])
            assert.equal((await f.h.ctx.core.turnRoute('matrix', ends[1].turn)).trigger, id)
            assert.equal((await f.h.inputMessages('matrix')).filter(message => message.id === id).length, 1)
            assert.deepEqual(f.reports.filter(row => row.kind === 'core/steer-seen-failed' && row.data.executor === executor).map(row => row.data.sessionId), ['matrix'])
            assert.equal(calls, 2)
            await bounded(f.runtime.wake(), '故障样本渠道对账')
            await until(() => f.sends.length >= offset + 2, '故障前写好的回答和延期回答都发出')
            await bounded(f.runtime.wake(), '故障样本再次对账')
            assert.deepEqual(f.sends.slice(offset).map(row => row.text), [currentText, laterText])
        } finally { off() }
    }
})

test('只附加、不唤醒的上下文在回答后等下一次真正开轮', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主在当前轮消费随附上下文')
    const h = await makeHarness(t, { controller: true })
    const id = 'development-fake-context'
    const agent = await h.createSession(id)
    const answer = answerWhileWaiting(h, '样本当前回答')
    const prompt = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    agent.followup(prompt('样本当前问题'))
    let delivered
    try {
        await withTimeout(answer.entered, '样本在写回答')
        delivered = await h.ctx.core.deliver(id, { key: 'sample-context', text: '样本附加背景', source: { kind: 'development-fake-context', intent: 'context' }, speaker: { kind: 'program', plugin: 'development-fake' }, wake: 'none' })
        assert.equal(delivered.status, 'delivered')
    } finally { answer.release() }
    await withTimeout(agent.whenIdle(), '只有附加背景时转空闲')
    const [first] = await h.turnEnds(id)
    assert.equal((await h.ctx.core.replyOf(id, first.data.turn)).text, '样本当前回答')
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [delivered.messageId])
    assert.equal(h.adapter.requests.length, 1)
    const next = prompt('样本下一次问题')
    agent.followup(next)
    await withTimeout(agent.whenIdle(), '下一问题和附加背景一起处理')
    const turns = await h.turnEnds(id)
    assert.equal(turns.length, 2)
    assert.equal((await h.ctx.core.turnRoute(id, turns[1].data.turn)).trigger, next.id)
    assert.deepEqual((await h.inputMessages(id)).slice(-2).map(message => message.id), [delivered.messageId, next.id])

    await h.ctx.core.sessions.assign(id, 'team', { team: 'sample', member: 'sample', by: { kind: 'program', plugin: 'development-fake' } })
    const probe = await h.pluginContext('development-fake-context-wakes')
    let allow = false
    t.after(probe.core.turnGate.register('team', { admit: () => allow ? { ok: true } : { wait: '样本等待' } }))
    for (const source of [{ kind: 'agent-instructions', form: 'instructions', changes: [] }, { kind: 'schedule', form: 'notice', summary: 'Updated sample schedule' }, { kind: 'user-approval' }, null]) {
        allow = false
        const count = h.adapter.requests.length
        agent.followup(prompt('先建立等待记录'))
        await withTimeout(agent.whenIdle(), '样本准入拒绝')
        assert.equal(h.ctx.core.turnGate.waiting('team').length, 1)
        agent.inbox.splice('next-turn', 0, agent.inbox.nextTurn.length, [])
        let messageId
        if (source === null) {
            const result = await h.ctx.core.deliver(id, { key: 'sample-wake-none', text: '样本随轮背景', source: { kind: 'note' }, speaker: { kind: 'program', plugin: 'development-fake' }, wake: 'none' })
            assert.equal(result.status, 'delivered')
            messageId = result.messageId
        } else {
            const notice = createUserMessage({ content: [{ type: 'text', text: '样本变更通知' }], source })
            if (source.kind === 'agent-instructions') agent.inbox.prepend('next-step', notice)
            else agent.inject(notice)
            messageId = notice.id
        }
        const before = (await h.turnEnds(id)).length
        assert.deepEqual(await h.ctx.core.turnGate.wake(id), { status: 'nothing' })
        assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [])
        assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [messageId])
        assert.equal((await h.turnEnds(id)).length, before)
        assert.equal(h.adapter.requests.length, count)
        allow = true
        const followup = prompt('带走背景的提问')
        agent.followup(followup)
        await withTimeout(agent.whenIdle(), '样本提问与上下文同批领取')
        assert.deepEqual((await h.inputMessages(id)).slice(-2).map(message => message.id), [messageId, followup.id])
        assert.equal(h.adapter.requests.length, count + 1)
    }

    allow = false
    const approval = await h.ctx.core.deliver(id, { key: 'sample-approval-now', text: '样本要求开轮的审批通知',
        source: { kind: 'user-approval' }, speaker: { kind: 'program', plugin: 'development-fake' }, wake: 'now' })
    await withTimeout(agent.whenIdle(), '审批通知开轮后被准入拒绝')
    assert.equal(h.ctx.core.turnGate.waiting('team').length, 1)
    assert.equal(agent.inbox.nextTurn[0]?.id, approval.messageId)
    await h.ctx.core.drain.begin({ by: 'development-fake' })
    assert.equal(h.ctx.core.drain.status().held, 1)
    await h.ctx.core.drain.end()
    const replayed = agent.inbox.nextTurn[0]
    assert.equal(replayed?.source.deliveryKey, 'sample-approval-now#moved')
    assert.equal(replayed.source.deliveryWake, 'now', '挪存和回箱保留原意')
    allow = true
    assert.equal((await h.ctx.core.turnGate.wake(id)).status, 'delivered', '重新入箱后仍是开轮输入')
    await withTimeout(agent.whenIdle(), '醒来领取审批通知')
    assert.equal((await h.inputMessages(id)).at(-1).id, replayed.id)

    const late = createUserMessage({ content: [{ type: 'text', text: '样本轮末审批通知' }], source: { kind: 'user-approval' } })
    const count = h.adapter.requests.length
    const off = h.ctx.on('session/event', (session, event) => {
        if (session !== agent.session || event.type !== 'turn/end' || event.data.reason.kind !== 'completed') return
        off()
        session.afterPublication(() => agent.inject(late))
    }, { global: true })
    t.after(off)
    agent.followup(prompt('轮末前的提问'))
    await withTimeout(agent.whenIdle(), '轮末通知留箱')
    assert.equal(h.adapter.requests.length, count + 1)
    assert.equal((await h.turnEnds(id)).at(-1).data.reason.kind, 'blocked')
    assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [late.id])
})

test('延期提问与已排队提问按到件开轮，各自回原渠道绑定', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主没有回答边界的延期批次')
    const f = await fixture(t, { extraPlatform: true, queueMessageId: 'sample-queued' })
    const current = answerWhileWaiting(f.h, '初始样本答复')
    f.h.adapter.scripts.push(() => textReply('延期问题答复'), () => textReply('排队问题答复'))
    const id = 'matrix'
    const context = createUserMessage({ content: [{ type: 'text', text: '随领样本背景' }], source: { kind: 'development-fake-context', intent: 'context' } })
    await f.receive('sample-open', '初始样本问题')
    let deferred, queued
    try {
        await bounded(current.entered, '初始回答正在生成')
        await f.receive('sample-deferred', '等待延期的提问')
        await until(() => receivedText(f.agent.inbox.nextStep, '等待延期的提问'), '待延期提问先入箱')
        deferred = f.agent.inbox.nextStep.find(message => receivedText([message], '等待延期的提问'))
        await f.receive('sample-queued', '显式排队的提问', 'development-fake-alt')
        await until(() => receivedText(f.agent.inbox.nextTurn, '显式排队的提问'), '显式排队提问随后入箱')
        queued = f.agent.inbox.nextTurn.find(message => receivedText([message], '显式排队的提问'))
        f.agent.inject(context)
    } finally { current.release() }
    await bounded(f.agent.whenIdle(), '三轮结束')
    const turns = await targetTurns(f)
    assert.equal(turns.length, 3)
    for (const [index, message] of [[1, deferred], [2, queued]]) {
        assert.equal((await f.h.ctx.core.turnRoute(id, turns[index].turn)).trigger, message.id)
    }
    const events = await f.h.events(id)
    const eventsFor = turn => events.filter(event => event.seq > events.find(item => item.type === 'turn/start' && item.data.turn === turn).seq
        && event.seq < events.find(item => item.type === 'turn/end' && item.data.turn === turn).seq && event.type === 'user/message')
    assert.deepEqual(eventsFor(turns[1].turn).map(event => event.data.id).filter(id => id === context.id || id === deferred.id || id === queued.id), [context.id, deferred.id])
    assert.deepEqual(eventsFor(turns[2].turn).map(event => event.data.id).filter(id => id === context.id || id === deferred.id || id === queued.id), [queued.id])
    await bounded(f.runtime.wake(), '两条绑定对账')
    await until(() => f.sends.length >= f.beforeSends + 3, '两条绑定都实际发送')
    const sent = f.sends.slice(f.beforeSends)
    assert.equal(sent.length, 3)
    assert.deepEqual(sent.filter(row => row.testPlatform === 'development-fake').map(row => row.text), ['初始样本答复', '延期问题答复'])
    assert.deepEqual(sent.filter(row => row.testPlatform === 'development-fake-alt').map(row => row.text), ['排队问题答复'])
})

for (const cancelWake of [false, true]) test(`纯叫醒${cancelWake ? '领走后留箱取消再消费' : '排在真提问之前'}：自动复查待领输入`, async t => {
    const restoresClaims = await hostRestoresClaims(t)
    if (cancelWake && !restoresClaims) return t.skip('已知差异第 8 条：本场景需要留箱取消把已领取的叫醒放回队首')
    const f = await fixture(t, {})
    const oldEntered = Promise.withResolvers(), oldRelease = Promise.withResolvers()
    const wakeEntered = Promise.withResolvers(), wakeRelease = Promise.withResolvers()
    f.h.defer('释放准入门闩', () => { oldRelease.resolve(); wakeRelease.resolve() })
    const old = createUserMessage({ content: [{ type: 'text', text: '即将取消的样本' }], source: { kind: 'user' } })
    const probe = await f.h.pluginContext('development-fake-pre-step-hold')
    let didHoldWake = false
    probe.on('agent/pre-step', async (payload, next) => {
        if (payload.messages.some(message => message.id === old.id)) {
            oldEntered.resolve()
            await oldRelease.promise
            payload.signal.throwIfAborted()
        }
        if (cancelWake && !didHoldWake && payload.messages.some(message => message.source?.kind === 'turn-gate')) {
            didHoldWake = true
            wakeEntered.resolve(payload.opener)
            await wakeRelease.promise
            payload.signal.throwIfAborted()
        }
        return next()
    }, { prepend: true })
    f.h.adapter.scripts.push(() => textReply('真实来信的样本答复'))
    f.agent.followup(old)
    try {
        await bounded(oldEntered.promise, '旧轮卡在首步准入')
        f.agent.cancel({ kind: 'user' })
        const wake = await f.h.ctx.core.wake('matrix', { key: 'sample-gate-wake', by: 'mind-framework-core' })
        assert.equal(wake.status, 'delivered')
        assert.equal(f.agent.inbox.nextTurn[0].id, wake.messageId)
        if (cancelWake) {
            oldRelease.resolve()
            assert.equal(await bounded(wakeEntered.promise, '控制叫醒开轮后卡在准入'), wake.messageId)
            f.agent.cancel({ kind: 'user' }, { keepInbox: true })
            assert.equal(f.agent.inbox.nextTurn[0].id, wake.messageId, '取消返回时叫醒已回队首')
        }
        await f.receive('sample-real-question', '实际的新问题')
        await until(() => receivedText(f.agent.inbox.nextTurn, '实际的新问题'), '真实渠道来信排在叫醒之后')
    } finally { oldRelease.resolve(); wakeRelease.resolve() }
    // 现役须在第一次空闲前完成；官方宿主先退出，再由框架空闲补叫。
    if (!restoresClaims) await until(async () => (await targetTurns(f)).at(-1)?.reason.kind === 'completed', '空闲补叫后处理新问题')
    await bounded(f.agent.whenIdle(), '不再投递也能处理新问题')
    const turns = await targetTurns(f)
    assert.deepEqual(turns.map(turn => turn.reason.kind), [...(cancelWake ? ['aborted', 'aborted'] : ['aborted']), 'blocked', 'completed'])
    assert.equal(f.h.adapter.requests.length, 2, '暖场之外只有实际新问题进模型')
    assert.equal(f.h.ctx.core.turnGate.blockedTurn('matrix', turns.at(-2).turn).cause, 'nothing')
    const input = (await f.h.inputMessages('matrix')).find(message => receivedText([message], '实际的新问题'))
    assert.equal((await f.h.ctx.core.turnRoute('matrix', turns.at(-1).turn)).trigger, input.id)
    await bounded(f.runtime.wake(), '渠道对账')
    await until(() => f.sends.length >= f.beforeSends + 1, '真实来信已发回')
    assert.deepEqual(f.sends.slice(f.beforeSends).map(row => row.text), ['真实来信的样本答复'])
})

test('E05：真实准入 blocked 后渠道清忙碌，没有有效回复而非 silent，也不发扣留说明', { timeout: 60000 }, async t => {
    let channelsFiber
    let credentialsFiber
    let release
    let restorePrompt
    let unregister
    t.after(async () => { release?.(); restorePrompt?.(); unregister?.(); await channelsFiber?.dispose(); await credentialsFiber?.dispose() })
    const h = await makeHarness(t, { controller: true })
    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(h.root, 'channel-home')
    t.after(() => { if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome })
    // development_fake 仅限凭据和平台；核心、准入、收件箱、会话事件、渠道 Host 与 runtime 都用真实实现。
    const credentials = new Map()
    credentialsFiber = await h.ctx.plugin({
        name: 'development_fake-channel-credentials',
        apply(ctx) {
            ctx.provide('credentials', {
                readRecord: async key => credentials.get(key),
                modifyRecord: async (key, mutate) => { const value = await mutate(credentials.get(key)); credentials.set(key, value); return value },
                deleteRecord: async key => credentials.delete(key),
            })
        },
    })
    await h.createSession('channel-hub')
    const member = await h.createSession('channel-member')
    const by = { kind: 'program', plugin: 'development_fake-channel-admission' }
    await h.ctx.core.sessions.setHub('channel-hub', { by })
    await h.ctx.core.sessions.assign('channel-member', 'team', { team: 'demo', member: 'code', by })
    channelsFiber = await h.ctx.plugin(ChannelsModule, { mergeWaitSeconds: 0, health: { checkMinutes: 0 }, quotaNotices: { sweepMinutes: 0 } })
    const runtime = h.ctx.assistantChannels
    let listener
    const sends = []
    const platform = 'development-fake'
    runtime.registerPlatform({ id: platform, label: '测试渠道', platform: {
        sends: ['text'],
        canSend: () => true,
        pair: async () => [{ platform, accountId: 'bot-1', senderId: 'owner-1', credential: { development_fake: true } }],
        listen(options) {
            listener = options
            options.onReady()
            return new Promise(resolve => {
                if (options.signal.aborted) resolve()
                else options.signal.addEventListener('abort', () => resolve(), { once: true })
            })
        },
        groupList: async () => [{ groupId: '12345', name: '测试群' }],
        send: async request => { sends.push(request); return { kind: 'platform-accepted', platformMessageId: `sent-${sends.length}` } },
    } })
    await runtime.beginPair(platform)
    await waitFor(() => runtime.status().channels.some(view => view.platform === platform && view.phase === 'connected'), '测试平台已连接')
    const bound = await runtime.bindGroup({ caller: 'channel-hub', group: '12345', sessionId: 'channel-member' })
    assert.equal(bound.status, 'bound')
    assert.equal(bound.confirmed, true)
    await runtime.wake()
    const sendCount = sends.length
    const prompts = []
    const core = h.ctx.core
    const originalPrompt = core.prompt
    core.prompt = (request, ...args) => { prompts.push({ sessionId: request.sessionId, mode: request.mode }); return originalPrompt.call(core, request, ...args) }
    restorePrompt = () => { core.prompt = originalPrompt }
    const gate = new Promise(resolve => { release = resolve })
    let entered = false
    unregister = h.ctx.core.turnGate.register('team', {
        admit: async () => { entered = true; await withTimeout(gate, '释放准入判断', 10000); return { wait: '测试额度线，暂不开轮' } },
    })
    const receive = (id, text) => listener.onMessage({
        kind: 'group', platform, accountId: 'bot-1', conversationId: 'group:12345', senderId: 'owner-1',
        groupId: '12345', groupName: '测试群', messageId: id, text,
    }, { messageId: id })
    await receive('gate-first', '先被准入拦住')
    await waitFor(() => entered, '真实 AgentLoop 已开始准入判断，turn/start 已设置渠道忙碌')
    await receive('gate-during', '判定期间到的新话')
    await waitFor(() => prompts.length === 2, '忙碌时渠道仍把新话交到这一轮')
    assert.deepEqual(prompts.map(request => request.mode), ['queue', 'steer'], '先证明渠道确实设置过忙碌，而非一直没设置')
    release()
    await waitFor(async () => (await h.turnEnds('channel-member')).some(event => event.data.reason.kind === 'blocked'), '真实准入拒绝结束轮')
    await member.whenIdle()
    await runtime.wake('channel-member')
    assert.equal(h.adapter.requests.length, 0, '拒绝时没有模型请求')
    assert.deepEqual(await h.userMessages('channel-member'), [], '拒绝的输入没有当成已处理')
    const ends = await h.turnEnds('channel-member')
    for (const end of ends) {
        assert.equal(end.data.reason.kind, 'blocked')
        assert.equal(h.ctx.core.turnGate.blockedTurn('channel-member', end.data.turn).cause, 'wait')
        // outcomeOf 和 replyOf 同形：被拦的轮交回“没有有效回复、原因是被拦”，不是 null，也不是 silent。
        assert.deepEqual(await h.ctx.core.outcomeOf('channel-member', end.data.turn), { kind: 'unavailable', cause: 'blocked' }, '没有有效回复，不能记为 {kind:silent}')
    }
    assert.equal(sends.length, sendCount, '没有回复，也没有扣留、忙碌或 silent 的替代说明发到渠道')
    assert.equal(h.ctx.core.pending('channel-member', 'channel-notice'), false, '没有凭空附上扣留说明')
    await receive('gate-after', '被拦的轮结束以后再说')
    await waitFor(() => prompts.length === 3, '结束后渠道接收下一条')
    assert.equal(prompts[2].mode, 'queue', '真实 turn/end 清掉 busy；若仍有旧标记，这里会是 steer')
    await member.whenIdle()
    await runtime.wake('channel-member')
    assert.equal(sends.length, sendCount, '下一条仍被准入拒绝也不触发扣留说明')
    assert.equal(h.adapter.requests.length, 0)
})

test('内存守护接续项目会话，回复发回原群', { timeout: 60_000 }, async t => {
    const oldHome = process.env.DSH_HOME
    let channelFiber
    let storageFiber
    let interrupted
    t.after(async () => {
        interrupted?.release()
        try {
            await channelFiber?.dispose()
            await storageFiber?.dispose()
        } finally {
            if (oldHome === undefined) delete process.env.DSH_HOME
            else process.env.DSH_HOME = oldHome
        }
    })
    const pressure = memoryPressure()
    const h = await makeHarness(t, {
        controller: true, coreDeps: pressure.deps,
        coreConfig: { quietHours: { start: '00:00', end: '00:00' }, memoryGuard: { reportOnly: false } },
    })
    process.env.DSH_HOME = join(h.root, 'channel-home')
    const records = new Map()
    storageFiber = await h.ctx.plugin({
        name: 'development_fake-resume-storage',
        apply(ctx) {
            ctx.provide('credentials', {
                readRecord: async key => records.get(key),
                modifyRecord: async (key, mutate) => { const value = await mutate(records.get(key)); records.set(key, value); return value },
                deleteRecord: async key => records.delete(key),
            })
        },
    })
    const { sessionId: hubId } = await h.ctx.sessionController.create({ cwd: h.workDirectory })
    const { sessionId: projectId } = await h.ctx.sessionController.create({ cwd: h.workDirectory })
    const by = { kind: 'program', plugin: 'development_fake-resume' }
    await h.ctx.core.sessions.setHub(hubId, { by })
    await h.ctx.core.sessions.assign(projectId, 'worker', { label: '项目会话', by })
    channelFiber = await h.ctx.plugin(ChannelsModule, { mergeWaitSeconds: 0, health: { checkMinutes: 0 }, quotaNotices: { sweepMinutes: 0 } })
    const runtime = h.ctx.assistantChannels
    const platform = 'development-fake'
    const group = { groupId: '12345', groupName: '项目-远航' }
    const groupPeer = `group:${group.groupId}`
    const owner = 'owner-1'
    const sends = []
    let listener
    runtime.registerPlatform({ id: platform, label: '测试渠道', platform: {
        sends: ['text'],
        canSend: () => true,
        pair: async () => [{ platform, accountId: 'bot-1', senderId: owner, credential: { development_fake: true } }],
        listen(options) {
            listener = options
            options.onReady()
            return new Promise(resolve => {
                if (options.signal.aborted) resolve()
                else options.signal.addEventListener('abort', resolve, { once: true })
            })
        },
        groupList: async () => [{ groupId: group.groupId, name: group.groupName }],
        send: async ({ peerId, text }) => {
            sends.push({ peerId, text })
            return { kind: 'platform-accepted', platformMessageId: `sent-${sends.length}` }
        },
    } })
    await runtime.beginPair(platform)
    await until(() => runtime.status().channels.some(view => view.platform === platform && view.connected), '测试渠道已连接')
    assert.equal((await runtime.bindGroup({ caller: hubId, group: group.groupId, sessionId: projectId, sessionTitle: '远航·项目会话' })).status, 'bound')

    const receive = (messageId, kind, conversationId, text, extra = {}) => listener.onMessage({
        kind, platform, accountId: 'bot-1', conversationId, senderId: owner, messageId, text, ...extra,
    }, { messageId })
    h.adapter.scripts.push(() => textReply('中枢私聊已接通'))
    await receive('resume-hub-anchor', 'private', owner, '测试中枢私聊')
    await until(() => sends.some(send => send.peerId === owner && send.text === '中枢私聊已接通'), '中枢私聊可发送')

    interrupted = answerWhileWaiting(h, '第三章写到一半')
    await receive('resume-group-anchor', 'group', groupPeer, '请继续写第三章', group)
    await bounded(interrupted.entered, '项目会话开始生成')
    const project = h.ctx.agents.get(projectId)
    await pressure.tick()
    interrupted.release()
    await bounded(project.whenIdle(), '项目会话中止')
    assert.equal((await h.turnEnds(projectId)).at(-1)?.data.reason.kind, 'aborted')

    const before = sends.length
    const reply = '第三章已接着写完'
    h.adapter.scripts.push(() => textReply(reply))
    await pressure.cool()
    await until(async () => (await h.turnEnds(projectId)).at(-1)?.data.reason.kind === 'completed', '原项目会话完成接续轮')
    await bounded(runtime.wake(), '渠道发送接续回复')
    await until(() => sends.length > before, '观察到接续回复')
    assert.deepEqual(sends.slice(before), [{ peerId: groupPeer, text: reply }])
})

test('中途发送的条目经历库收得下（真的经历库）：编号照旧，中枢读得到，角色、类别、对方照写', async (t) => {
    const h = await makeHarness(t, { controller: true })
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    const fiber = await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
    t.after(() => fiber.dispose())
    const source = h.ctx.experience.registerSource({ id: 'channel-pushes', label: '消息渠道的中途发送', category: 'dsh' })
    const at = Date.parse('2026-11-05T10:00:00+08:00')
    const entry = pushEntryOf([{ sessionId: 'main', bindingId: 'b-1', endSeq: at, partIndex: 0, text: '好，开始读。', state: 'sent' }], '测试聊天')
    assert.equal(await source.append([entry]), 1)
    const read = await h.ctx.experience.read({ sessionId: 'main', at: '2026-11-05' }, { kind: 'session', sessionId: 'main', role: 'hub' })
    const found = read.entries.find(item => item.ref === `push:main:b-1:${at}`)
    assert.ok(found, JSON.stringify(read.entries))
    assert.match(JSON.stringify(found), /好，开始读。/)
    assert.match(JSON.stringify(found), /中途发给用户/)
})

test('自己的时间经 assistant_channel_send 走中枢私聊发送并向 reflection 记账', async t => {
    const oldHome = process.env.DSH_HOME
    let channelFiber, credFiber, refFiber
    t.after(async () => {
        try {
            await channelFiber?.dispose()
            await refFiber?.dispose()
            await credFiber?.dispose()
        } finally {
            if (oldHome === undefined) delete process.env.DSH_HOME
            else process.env.DSH_HOME = oldHome
        }
    })
    const h = await makeHarness(t, { controller: true })
    process.env.DSH_HOME = join(h.root, 'channel-home')
    const records = new Map()
    credFiber = await h.ctx.plugin({
        name: 'development_fake-own-time-creds',
        apply(ctx) {
            ctx.provide('credentials', {
                readRecord: async key => records.get(key),
                modifyRecord: async (key, mutate) => { const value = await mutate(records.get(key)); records.set(key, value); return value },
                deleteRecord: async key => records.delete(key),
            })
        },
    })
    let recorded = 0
    refFiber = await h.ctx.plugin({
        name: 'development_fake-reflection-recorder',
        apply(ctx) {
            ctx.provide('reflection', { recordOwnTimeSend: async () => { recorded += 1 } })
        },
    })
    const { sessionId: hubId } = await h.ctx.sessionController.create({ cwd: h.workDirectory })
    const { sessionId: ownId } = await h.ctx.sessionController.create({ cwd: h.workDirectory })
    const by = { kind: 'program', plugin: 'test' }
    await h.ctx.core.sessions.setHub(hubId, { by })
    await h.ctx.core.sessions.assign(ownId, 'own-time', { by })
    channelFiber = await h.ctx.plugin(ChannelsModule, { mergeWaitSeconds: 0, health: { checkMinutes: 0 }, quotaNotices: { sweepMinutes: 0 } })
    const runtime = h.ctx.assistantChannels
    const platform = 'development-fake'
    const owner = 'owner-1'
    const sends = []
    let listener
    let failSend = false
    runtime.registerPlatform({ id: platform, label: '测试渠道', platform: {
        sends: ['text'],
        canSend: () => true,
        pair: async () => [{ platform, accountId: 'bot-1', senderId: owner, credential: { development_fake: true } }],
        listen(options) {
            listener = options
            options.onReady()
            return new Promise(resolve => {
                if (options.signal.aborted) resolve()
                else options.signal.addEventListener('abort', () => resolve(), { once: true })
            })
        },
        send: async ({ peerId, text }) => {
            if (failSend) throw Object.assign(new Error('模拟平台明确拒发'), { definitelyRejected: true, code: 'SEND_REJECTED' })
            sends.push({ peerId, text })
            return { kind: 'platform-accepted', platformMessageId: `sent-${sends.length}` }
        },
    } })
    await runtime.beginPair(platform)
    await until(() => runtime.status().channels.some(view => view.platform === platform && view.connected), '测试渠道已连接')
    // 建立私聊锚点。
    h.adapter.scripts.push(() => textReply('中枢私聊已接通'))
    await listener.onMessage({ kind: 'private', platform, accountId: 'bot-1', conversationId: owner, senderId: owner, messageId: 'own-anchor', text: '在吗' }, { messageId: 'own-anchor' })
    await until(() => sends.some(item => item.text === '中枢私聊已接通'), '私聊锚点已就绪')

    // 确认自己的时间经真实 core.segments.open 拿到开场渠道说明，不带中枢专属标记。
    const opened = await h.ctx.core.segments.open('own-conv-1', String(ownId))
    const guidance = opened.find(item => item.name === 'galatea-channels-wait')?.text ?? ''
    assert.match(guidance, /最终回复只留在 DSH 桌面/)
    assert.match(guidance, /assistant_channel_send/)
    assert.doesNotMatch(guidance, /再等等|不用发/)

    // 经真实工具端点调用 assistant_channel_send，应发往主会话私聊并触发 recordOwnTimeSend。
    const before = sends.length
    const ep = await h.ctx.core.toolEndpoint.open(String(ownId))
    const callSend = async (text) => {
        const response = await fetch(ep.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${ep.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'assistant_channel_send', arguments: { text } } }),
        })
        return JSON.parse(await response.text())
    }
    const ok = await callSend('刚画了张小涂鸦给你看')
    assert.equal(ok.error, undefined)
    assert.match(ok.result.content[0].text, /已发/)
    assert.equal(sends.length, before + 1)
    assert.equal(sends.at(-1).peerId, owner)
    assert.equal(sends.at(-1).text, '刚画了张小涂鸦给你看')
    assert.equal(recorded, 1)

    // 发送全部失败（sent === 0 && unknown === 0）时不计入主动发送次数。
    failSend = true
    await callSend('这条会失败')
    assert.equal(recorded, 1, '全失败不记账')
})
