/** development_fake 模型；真实核心、durable inbox、整理、SDK 与边界引擎，不联网。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, cp } from 'node:fs/promises'
import { join } from 'node:path'
import { hostRestoresClaims, observeInboxRestores, makeHarness, ROUTE, SessionId, createUserMessage, waitFor, textReply } from './harness.mjs'
import * as Context from '../context/index.js'
import * as Reflection from '../reflection/index.js'
import { MindCompactionEngine } from '../context/engine.js'
import { drainDomainSpec } from '../core/drain.js'
import { turnsDomainSpec } from '../core/attach.js'
import { settingsCall } from './context-settings-helper.mjs'
import * as Sdk from '../../agent-sdk/index.js'
import { AgentSdkAdapter } from '../../agent-sdk/adapter.js'
import { arrivalStamp } from '../core/time.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'

// 交接要求交接文档比被换掉的历史短；系统提示里的段不算历史，所以要交接的用例先放一段够长的对话。
const LONG_HISTORY = 'development_fake 可交接的历史正文。'.repeat(200)

function observeDeclarations(t, env, noted) {
    const prototype = Object.getPrototypeOf(env.h.ctx.core)
    const getter = Object.getOwnPropertyDescriptor(prototype, 'turns').get
    t.mock.getter(prototype, 'turns', function () {
        const facade = getter.call(this)
        return { ...facade, noteRequeued: (...args) => { const result = facade.noteRequeued(...args); noted.push(args); return result } }
    })
}

const toolHandoff = env => env.h.ctx.tools.get('assistant_context_handoff').execute({ document: env.document, resume: false }, { agent: env.agent, callId: 'development_fake-tool', signal: new AbortController().signal })

for (const stage of ['initialize', 'create', 'deliver', 'model', 'usage', 'attach']) test(`development_fake R05/R24/R25 整理生产链 ${stage} 共用单一默认 5 分钟预算`, async t => {
        const budget = clock()
        const env = await controlled(t, { reflection: true, reflectionDeps: { ...budget, tidyLimitMs: 1000 } })
        const blocked = gate()
        const deliveryReceipt = gate()
        let receiptReturned = false
        let cancelledDelivery
        const spent = ['usage', 'attach'].includes(stage) ? 400 : 0
        if (spent) env.h.ctx.reflection.contribute('development_fake-time-spent', () => { budget.advance(spent); return [] })
        let entered = false
        let cancels = 0
        let lateCreated
        let lateDeliveries = 0
        let results = 0
        let target
        const block = async () => { entered = true; await blocked.promise }
        if (stage === 'create') {
            const create = env.h.ctx.sessionController.create.bind(env.h.ctx.sessionController)
            t.mock.method(env.h.ctx.sessionController, 'create', async (...args) => {
                await block()
                const result = await create(...args)
                lateCreated = String(result.sessionId)
                return result
            })
            const deliver = env.h.ctx.core.deliver.bind(env.h.ctx.core)
            t.mock.method(env.h.ctx.core, 'deliver', (id, message, options) => {
                if (message.source.kind === 'handoff-tidy') lateDeliveries++
                return deliver(id, message, options)
            })
        } else if (stage === 'initialize') {
            env.h.ctx.reflection.contribute('development_fake-initialization', async () => { await block(); return [] })
        } else if (stage === 'deliver') {
            const deliver = env.h.ctx.core.deliver.bind(env.h.ctx.core)
            t.mock.method(env.h.ctx.core, 'deliver', async (id, message, options) => {
                if (message.source.kind !== 'handoff-tidy') return deliver(id, message, options)
                await block()
                cancelledDelivery = await deliver(id, message, options)
                return cancelledDelivery
            })
        } else if (stage === 'usage') {
            const usage = env.h.ctx.context.usage.bind(env.h.ctx.context)
            t.mock.method(env.h.ctx.context, 'usage', async id => { if (id !== env.id) await block(); return usage(id) })
        } else if (stage === 'attach') {
            const attach = env.h.ctx.core.attach.bind(env.h.ctx.core)
            t.mock.method(env.h.ctx.core, 'attach', async (id, key, text, options) => {
                if (key.startsWith('handoff-tidy-')) { results++; await block() }
                return attach(id, key, text, options)
            })
        } else {
            const deliver = env.h.ctx.core.deliver.bind(env.h.ctx.core)
            t.mock.method(env.h.ctx.core, 'deliver', async (id, message, options) => {
                const result = await deliver(id, message, options)
                if (message.source.kind === 'handoff-tidy') {
                    await deliveryReceipt.promise
                    receiptReturned = true
                }
                return result
            })
            env.h.adapter.scripts.push(async function* () { await block(); yield* textReply('development_fake 迟到整理') })
        }
        try {
            assert.match(await toolHandoff(env), /交接整理在后台跑/)
            let released = 0
            env.calls[0].ready.then(() => released++)
            await waitFor(() => entered, `${stage} 生产步骤挂住`)
            target = env.h.ctx.core.sessions.withRole('tidy')[0]
            const agent = target && env.h.ctx.agents.get(SessionId(target))
            if (agent) {
                const cancel = agent.cancel.bind(agent)
                t.mock.method(agent, 'cancel', (...args) => { cancels++; return cancel(...args) })
            }
            assert.equal(new Reflection.Config({}).tidyMaxMinutes, 5)
            budget.advance(999 - spent)
            await tick()
            assert.equal(released, 0)
            budget.advance(1)
            await waitFor(() => released === 1, `${stage} 到总截止点释放 ready`)
            assert.equal(env.reports.filter(x => x.kind === 'reflection/tidy-failed').length, 1)
            assert.equal(env.reports.filter(x => x.kind === 'context/handoff-failed').length, 0)
            assert.equal(budget.pending(), 0)
            if (agent) assert.equal(cancels, 1)
            blocked.release()
            deliveryReceipt.release()
            if (stage === 'create') await waitFor(() => lateCreated !== undefined, '挂住的会话创建迟到完成')
            if (stage === 'deliver') {
                await waitFor(() => cancelledDelivery !== undefined, '迟到投递已经过真实入口并返回回执')
                assert.equal(cancelledDelivery.status, 'unavailable')
                assert.match(cancelledDelivery.reason, /入箱前已取消/)
                assert.ok(agent)
                assert.equal(env.h.ctx.agents.get(SessionId(target)), agent, '整理取消后仍是同一 Agent')
                const isTidy = message => message?.source?.kind === 'handoff-tidy'
                assert.equal((await env.h.events(target)).some(event =>
                    (event.type === 'user/message' && isTidy(event.data)) ||
                    (event.type === 'agent/inbox/spliced' && event.data.inserted?.some(isTidy))), false, '旧提示没有写入同一会话的日志')
                assert.equal([...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(isTidy), false, '旧提示没有留在收件箱')
                assert.equal(requests({ ...env, id: target }).some(request => request.messages.some(isTidy)), false, '旧提示没有进模型请求')
            }
            if (stage === 'model') await waitFor(() => receiptReturned, '已入箱任务的投递回执迟到返回')
            await tick()
            assert.equal(released, 1)
            assert.equal(env.reports.filter(x => x.kind === 'reflection/tidy-failed').length, 1)
            if (agent) assert.equal(cancels, 1, '挂住的步骤迟到返回后没有再次取消')
            if (stage === 'attach') assert.equal(results, 1, '已开始附加不可撤销，但不再附第二次结果')
            else await waitFor(() => env.h.ctx.core.attachments(env.id).some(x => /交接整理没做完/.test(x.text)), '失败结果在可用路径附加')
            if (stage === 'create') {
                assert.equal(lateDeliveries, 0, '迟到创建未启动已结算的整理')
                assert.equal(env.h.ctx.agents.get(SessionId(lateCreated)).status, 'idle')
            }
        } finally { blocked.release(); deliveryReceipt.release(); if (target) env.h.ctx.agents.get(SessionId(target))?.cancel({ kind: 'user' }); await tick() }
})

test('development_fake 整理运行期间拒绝重入，总预算到期后可重新整理', async t => {
    const budget = clock()
    const env = await controlled(t, { reflection: true, reflectionDeps: { ...budget, tidyLimitMs: 1000 } })
    const held = gate()
    t.after(() => held.release())
    const { tidy, contribute } = env.h.ctx.reflection
    let started = 0
    contribute('development_fake-block-first', async () => {
        if (++started === 1) await held.promise
        return []
    })
    const first = tidy(env.id, { document: env.document })
    await waitFor(() => started === 1, '第一轮整理开始')
    const busy = await tidy(env.id, { document: env.document })
    assert.equal(busy.status, 'failed')
    assert.equal(busy.reason, '上一轮整理还没退出')
    assert.equal(budget.pending(), 1)
    budget.advance(1000)
    assert.equal((await first).status, 'failed')
    assert.equal((await tidy(env.id, { document: env.document })).status, 'done')
    assert.equal(budget.pending(), 0)
})

test('development_fake R05 真实 SDK 整理超时后仍完成交接并恢复原生请求', async t => {
    const budget = clock()
    const env = await setup(t, { reflection: true, reflectionDeps: { ...budget, tidyLimitMs: 1000 } })
    const seen = await sdk(t, env, LONG_HISTORY)
    const held = gate()
    let entered = false
    env.h.adapter.scripts.push(async function* () { entered = true; await held.promise; yield* textReply('development_fake 迟到整理') })
    try {
        assert.match(await toolHandoff(env), /交接整理在后台跑/)
        await waitFor(() => entered, '真实整理请求挂住')
        env.agent.followup(env.message)
        await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 1, '并发输入回箱')
        budget.advance(1000)
        await waitFor(() => env.reports.some(x => x.kind === 'reflection/tidy-failed'), '生产者报超时')
        held.release()
        await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', 'ready 释放后真实 SDK 换原生')
        assert.equal(requests(env)[0].model, 'second')
        assert.equal(await pending(env.h, env.id), null)
        assert.equal(env.reports.filter(x => x.kind === 'reflection/tidy-failed').length, 1)
        assert.deepEqual(env.reports.filter(x => x.kind === 'context/handoff-failed'), [])
        assert.ok((await env.h.events(env.id)).some(event => event.type === 'compaction/end' && !event.data.error), '有历史的主会话仍真正落交接边界')
        assert.equal(seen.queries, 1)
        assert.equal(seen.messages.length, 1)
    } finally { held.release() }
})

test('development_fake 整理目标：首次原生不做交接、有历史才压缩、空外部执行方仍收到开场文档', async t => {
    for (const external of [false, true]) {
        const reflectionConfig = external ? { tidyProvider: 'agent-sdk', tidyModel: 'development_fake-sdk' } : {}
        const env = await setup(t, { reflection: true, reflectionConfig })
        const { h, id, document } = env
        const seen = external ? await installSdk(t, env, { capturePromptContext: true }) : undefined
        const handoff = h.ctx.context.handoff.bind(h.ctx.context)
        const handoffs = []
        let tidyDocument
        t.mock.method(h.ctx.context, 'handoff', (target, path, options) => {
            handoffs.push(target)
            tidyDocument = path
            return handoff(target, path, options)
        })
        const discardHistory = h.ctx.reflection.contribute('development_fake-history', () => [LONG_HISTORY])
        const first = await h.ctx.reflection.tidy(id, { document })
        discardHistory()
        assert.equal(first.status, 'done', JSON.stringify(first))
        const [target] = h.ctx.core.sessions.withRole('tidy')
        assert.ok(target)
        assert.notEqual(target, id, '观察整理会话，不看发起交接的主会话')
        if (external) {
            assert.deepEqual(handoffs, [target])
            assert.equal(seen.queries, 1, '整理之前不曾给外部执行方发请求')
            assert.equal(seen.messages.length, 1)
            const content = seen.messages[0].message.content
            const prompt = typeof content === 'string' ? content : content.map(block => block.text ?? '').join('\n')
            const text = `${seen.promptContexts[0] ?? ''}\n${prompt}`
            const opening = text.indexOf('这个会话专门做交接整理')
            assert.ok(opening >= 0 && text.indexOf('【交接整理】') > opening, '整理的首条 SDK 请求先收到开场文档，再收到任务')
            continue
        }

        assert.deepEqual(handoffs, [], '空的原生整理不尝试交接')
        assert.ok(h.ctx.agents.get(SessionId(target)).session.requestHeader(), '首次整理已留下真实的请求历史')
        assert.equal((await h.events(target)).filter(event => event.type === 'compaction/start').length, 0)
        const second = await h.ctx.reflection.tidy(id, { document })
        assert.equal(second.status, 'done', JSON.stringify(second))
        assert.deepEqual(handoffs, [target])
        await waitFor(async () => {
            const events = await h.events(target)
            const cutoff = h.ctx.core.handoffs.compactionOf(target, tidyDocument)
            return events.some(event => event.type === 'compaction/end' && event.data.error === undefined && event.data.compactionId === cutoff)
        }, '同一原生整理目标成功压缩并落下交接边界')
    }
})

test('development_fake R20 主动不整理、reflection 缺失、tidy 能力缺失及原生引擎不可用', async t => {
    for (const mode of ['disabled', 'missing', 'capability']) {
        const env = await controlled(t, mode === 'disabled' ? { reflection: true, reflectionConfig: { tidyRoles: [] } } : {})
        if (mode === 'capability') { const probe = await env.h.pluginContext('development_fake-missing-tidy'); probe.provide('reflection', { tidyApplies: () => true }) }
        const result = await toolHandoff(env)
        assert.equal(env.calls[0].ready, undefined)
        assert.doesNotMatch(result, /整理在后台跑/)
        if (mode === 'disabled') {
            assert.doesNotMatch(result, /这次没整理/)
            assert.equal(env.reports.filter(x => x.kind === 'context/tidy-unavailable').length, 0)
        } else {
            assert.match(result, mode === 'missing' ? /这次没整理：自省模块未加载/ : /这次没整理：自省模块缺少 tidy 能力/)
            assert.equal(env.reports.filter(x => x.kind === 'context/tidy-unavailable').length, 1)
        }
        t.diagnostic(JSON.stringify({ mode, result, reports: env.reports.filter(x => x.kind === 'context/tidy-unavailable').length }))
    }
    const env = await setup(t, { native: false })
    assert.equal((await env.h.ctx.context.handoff(env.id, env.document, { resume: false })).scheduled, false)
    assert.ok(env.reports.some(x => x.kind === 'core/native-engine-missing' || x.kind === 'context/handoff-unavailable'))
})

test('development_fake R27 首次到达时间、source、speaker、delivery key 和正文在实际模型请求不变', async t => {
    const env = await controlled(t)
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    const first = 1_700_000_000_000
    const input = { id: 'development_fake-arrival', key: 'development_fake-arrival-key', text: 'development_fake 完整正文', source: { kind: 'user', principal: { kind: 'owner' }, arrivedAt: first, detail: 'development_fake source' }, speaker: { kind: 'user' } }
    await env.h.ctx.core.deliver(env.id, input)
    await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 1, '已持久回箱')
    const before = structuredClone(env.agent.inbox.nextTurn[0])
    assert.equal(before.source.arrivedAt, first)
    await env.calls[0].onSwitched({ landed: true })
    await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', '恢复原请求')
    const message = requests(env)[0].messages.find(x => x.id === input.id)
    assert.deepEqual(message.source, { ...before.source, intent: 'prompt', annotation: `[${arrivalStamp(first, Date.now(), env.h.ctx.core.timezone)}]` })
    const text = message.content.filter(x => x.type === 'text').map(x => x.text).join('\n')
    assert.ok(text.includes(arrivalStamp(first, Date.now(), env.h.ctx.core.timezone)))
    assert.ok(text.includes(input.text))
    assert.equal((await env.h.inputMessages(env.id)).filter(x => x.id === input.id).length, 1)
})

test('development_fake 审核回归：首次输入和真实 Goal 自动轮不发取消', async t => {
    const h = await makeHarness(t, { goal: true })
    const agent = await h.createSession('development_fake-goal-arrival')
    let pauses = 0
    const discarded = []
    h.ctx.on('goal/changed', ({ change }) => { if (change.operation === 'pause') pauses++ })
    h.ctx.on('agent/inbox/discarded', ({ message }) => discarded.push(String(message.id)))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'development_fake 首次输入' }], source: { kind: 'user' } }))
    await waitFor(() => agent.status === 'idle' && h.adapter.requests.length === 1, '首次输入完成，无交接')
    h.ctx.goals.create(agent, { objective: 'development_fake 自动一轮', maxGoalRounds: 1 })
    await waitFor(() => ['paused', 'blocked'].includes(h.ctx.goals.get(agent)?.phase), '真实 Goal 驱动结算自动轮')
    assert.equal(pauses, 0, JSON.stringify({ pauses, discarded }))
    assert.deepEqual(discarded, [])
    assert.equal(h.ctx.goals.get(agent).roundsStarted, 1)
    assert.equal(h.ctx.goals.get(agent).phase, 'blocked', '仅因一轮预算耗尽停止，不是取消暂停')
})

const gate = () => { let release; const promise = new Promise(resolve => { release = resolve }); return { promise, release } }
function clock() {
    let now = 0
    const timers = new Map()
    return {
        setTimer(fn, ms) { const id = {}; timers.set(id, { fn, at: now + ms }); return id },
        clearTimer(id) { timers.delete(id) },
        advance(ms) { now += ms; for (const [id, job] of [...timers]) if (job.at <= now) { timers.delete(id); job.fn() } },
        pending: () => timers.size,
    }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
async function controlled(t, options, schedule = () => ({ scheduled: true })) {
    const env = await setup(t, options)
    const calls = []
    const probe = await env.h.pluginContext('development_fake-executor')
    probe.core.executors.register({
        id: 'development_fake-controlled', handles: selection => selection.provider === ROUTE.provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: () => null,
            newConversation: (_id, _doc, options) => { calls.push(options); return schedule(calls.length) } }, optional: {},
    })
    return { ...env, calls }
}

test('development_fake R03/R22 无整理仍 120 秒；ready 先结束无输入不计时', async t => {
    const env = await controlled(t)
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    env.time.advance(180_000)
    assert.equal(env.time.pending(), 0)
    env.agent.followup(env.message)
    await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 1, '首个输入回箱')
    assert.equal(env.time.pending(), 1)
    env.time.advance(119_999)
    await tick()
    assert.equal(requests(env).length, 0)
    env.time.advance(1)
    await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', '无整理也正常超时')
    assert.equal(env.reports.filter(x => x.kind === 'context/handoff-failed').length, 1)
    await env.calls[0].onSwitched()
    assert.equal(await pending(env.h, env.id), `${ROUTE.provider}/second`, '尚未进入的迟到回调不兑现')
})

// 真实首步回箱的 flush 挂起时追加，B 不会触发另一次 pre-step。
async function flushWindowInputs(t, env) {
    const flushing = gate()
    t.after(() => flushing.release())
    const flush = env.h.ctx.sessions.flush.bind(env.h.ctx.sessions)
    let entered = false
    t.mock.method(env.h.ctx.sessions, 'flush', async session => {
        if (String(session.id) === env.id && !entered) { entered = true; await flushing.promise }
        return flush(session)
    })
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    env.agent.followup(env.message)
    await waitFor(() => entered, 'A 已回箱，真实 flush 确认尚未结束')
    assert.equal(env.agent.status, 'running')
    const extra = createUserMessage({ content: [{ type: 'text', text: 'development_fake flush 窗口 B' }], source: { kind: 'program', plugin: 'development_fake-window' } })
    const first = 1_700_000_000_000
    const now = t.mock.method(Date, 'now', () => first)
    try { env.agent.followup(extra) } finally { now.mock.restore() }
    assert.equal(extra.source.arrivedAt, undefined, '送达不修改活消息')
    assert.equal(env.h.ctx.core.arrivedAt(env.id, extra), first)
    assert.deepEqual(env.agent.inbox.nextTurn.map(x => x.id), [env.message.id, extra.id])
    return { messages: [env.message, extra], first, flushing }
}

function assertModelArrival(env, message, first) {
    const delivered = requests(env).flatMap(request => request.messages).find(input => input.id === message.id)
    assert.ok(delivered, 'B 确实进入模型请求')
    assert.equal(delivered.source.arrivedAt, message.source.arrivedAt, '未搬运的 B 保留原 source，不为恢复补写字段')
    const stamp = arrivalStamp(first, Date.now(), env.h.ctx.core.timezone, { owner: message.source.kind === 'user' })
    assert.equal(delivered.source.annotation.slice(0, delivered.source.annotation.indexOf(']') + 1), `[${stamp}]`, 'B 的实际模型时间标注沿用首次到达和排队时长')
    assert.ok(delivered.content.some(block => block.type === 'text' && block.text.includes(stamp)))
}

test('development_fake 屏障释放后等待空闲，flush 窗口的输入保留 FIFO 和首次到达时间', async t => {
    const env = await controlled(t)
    const { messages, first, flushing } = await flushWindowInputs(t, env)
    const attempted = []
    t.mock.method(env.agent, 'followup', message => { attempted.push(message.id); throw new Error('development_fake 恢复不应重发') })
    const discarded = []
    env.h.ctx.on('agent/inbox/discarded', ({ message }) => discarded.push(message.id))
    await env.calls[0].onSwitched({ landed: true })
    await tick()
    assert.equal(env.agent.status, 'running')
    assert.deepEqual(attempted, [])
    assert.equal(requests(env).length, 0)
    flushing.release()
    await waitFor(() => requests(env).length === messages.length && env.agent.status === 'idle', '窗口输入实际消费完成')
    assert.deepEqual(attempted, [])
    assert.deepEqual(discarded, [])
    assert.deepEqual((await env.h.inputMessages(env.id)).map(message => message.id), messages.map(message => message.id))
    assertModelArrival(env, messages[1], first)
    assert.equal(env.agent.inbox.nextTurn.length, 0)
    assert.equal(env.reports.filter(item => item.kind === 'context/handoff-input-failed').length, 0)
})

for (const readyBeforeIdle of [false, true]) test(`development_fake 空闲前出现新屏障，ready ${readyBeforeIdle ? '先结束' : '后结束'}时均等待完整 120 秒`, async t => {
    const env = await controlled(t)
    const { messages, first, flushing } = await flushWindowInputs(t, env)
    const ready = gate()
    const attempted = []
    const followup = env.agent.followup.bind(env.agent)
    t.mock.method(env.agent, 'followup', message => {
        attempted.push(message.id)
        return followup(message)
    })
    try {
        env.calls[0].onFailed('development_fake 首个交接失败')
        assert.equal((await env.h.ctx.context.handoff(env.id, env.document, { ready: ready.promise, resume: false })).scheduled, true)
        if (readyBeforeIdle) ready.release()
        await tick()
        env.time.advance(180_000)
        assert.equal(env.time.pending(), 0)
        flushing.release()
        await env.agent.whenIdle()
        await tick()
        assert.deepEqual(attempted, [])
        assert.deepEqual(env.agent.inbox.nextTurn.map(message => message.id), messages.map(message => message.id))
        assert.equal(env.time.pending(), readyBeforeIdle ? 1 : 0)
        if (!readyBeforeIdle) {
            env.time.advance(180_000)
            assert.deepEqual(attempted, [])
            ready.release()
        }
        await waitFor(() => env.time.pending() === 1, '当前屏障接到阻挡后等待完整的切换预算')
        env.time.advance(119_999)
        await tick()
        assert.deepEqual(attempted, [])
        env.time.advance(1)
        await waitFor(() => requests(env).length === messages.length && env.agent.status === 'idle', '当前屏障超时后排队输入逐条消费')
        assert.deepEqual(attempted, [], '恢复只叫醒，不重发输入')
        assert.deepEqual((await env.h.inputMessages(env.id)).map(message => message.id), messages.map(message => message.id))
        assertModelArrival(env, messages[1], first)
        assert.equal(env.time.pending(), 0)
        assert.equal(env.reports.filter(item => item.kind === 'context/handoff-failed').length, 2)
        assert.equal(env.reports.filter(item => item.kind === 'context/handoff-input-failed').length, 0)
    } finally { ready.release(); flushing.release(); await env.agent.whenIdle() }
})

async function staggeredInputs(env) {
    await requeue(env)
    const extra = createUserMessage({ content: [{ type: 'text', text: 'development_fake 分时正文 B' }], source: { kind: 'user' } })
    env.agent.followup(extra)
    await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 2, 'A 回箱空闲后 B 经真实 followup 到达')
    assert.deepEqual(env.agent.inbox.nextTurn.map(x => x.id), [env.message.id, extra.id])
    return [env.message, extra]
}

test('development_fake K-T1 第四轮分时 followup 只恢复一次且 A 在 B 前', async t => {
    const env = await controlled(t)
    const messages = await staggeredInputs(env)
    const attempted = []
    const followup = env.agent.followup.bind(env.agent)
    t.mock.method(env.agent, 'followup', message => { attempted.push(message.id); return followup(message) })
    await env.calls[0].onSwitched({ landed: true })
    await waitFor(() => requests(env).length === 2 && env.agent.status === 'idle', '分时输入恢复完成')
    assert.deepEqual(attempted, [], '恢复只叫醒，不重发输入')
    const input = await env.h.inputMessages(env.id)
    assert.deepEqual(input.map(x => x.id), messages.map(x => x.id), '实际消费 FIFO 且各一次')
    assert.deepEqual(env.agent.inbox.nextTurn, [])
    assert.equal(env.reports.filter(x => x.kind === 'context/handoff-input-failed').length, 0)
})

test('development_fake R08 flush pending 不声明不结束轮；true 后从独立持久日志恢复原输入', async t => {
    const env = await controlled(t)
    const flushing = gate()
    const original = env.h.ctx.sessions.flush.bind(env.h.ctx.sessions)
    let entered = false
    t.mock.method(env.h.ctx.sessions, 'flush', async session => { if (String(session.id) === env.id) { entered = true; await flushing.promise }; return original(session) })
    const noted = []
    observeDeclarations(t, env, noted)
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    env.agent.followup(env.message)
    await waitFor(() => entered, '进入真实 flush')
    assert.equal(env.agent.inbox.nextTurn.length, 1)
    assert.equal((await env.h.turnEnds(env.id)).length, 0)
    assert.equal(noted.length, 0)
    assert.deepEqual(failures(env), [])
    flushing.release()
    await waitFor(async () => (await env.h.turnEnds(env.id)).length === 1 && env.agent.status === 'idle', '持久化后 blocked')
    assert.deepEqual(failures(env), [])
    assert.equal(env.reports.filter(x => x.kind === 'turn-failed').length, 0)
    assert.equal(noted.length, 1)
    const queued = structuredClone(env.agent.inbox.nextTurn[0])
    const copy = join(env.h.root, 'development_fake-durable-copy')
    // 只复制已 flush 的磁盘目录；独立服务和独立 Agent 重建 inbox，不复用运行时事件/对象。
    await cp(join(env.h.root, 'home', 'sessions'), copy, { recursive: true })
    const restored = await makeHarness(t, { controller: true, sessionsRoot: copy })
    const result = await restored.ctx.sessionController.resolveAgent(SessionId(env.id))
    assert.ok(result.agent)
    assert.deepEqual(result.agent.inbox.nextTurn, [queued])
    assert.notEqual(result.agent.inbox.nextTurn[0], env.agent.inbox.nextTurn[0])
    t.diagnostic(JSON.stringify({ durableRecovered: queued, failures: failures(env), reminders: env.h.ctx.core.attachments(env.id), reports: env.reports.filter(x => x.kind === 'turn-failed'), noted }))
})

test('development_fake R08/R12 flush 抛错、非 true、无监听或声明失败，仍报告且负责内存恢复', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知边界：官方宿主交接放回后写盘未确认时可能多附原文或误记未答')
    for (const mode of ['throw', 'false', 'truthy', 'no-listener', 'declaration']) {
        const env = await controlled(t)
        const original = env.h.ctx.sessions.flush.bind(env.h.ctx.sessions)
        if (mode === 'no-listener') {
            const runtime = env.h.ctx.registry.get(Persistence.default ?? Persistence)
            assert.ok(runtime)
            for (const fiber of [...runtime.fibers]) await fiber.dispose()
            assert.equal(await original(env.agent.session), false, '真实 persistence 卸载后没有 flush 监听')
        }
        t.mock.method(env.h.ctx.sessions, 'flush', session => {
            if (String(session.id) !== env.id || mode === 'no-listener') return original(session)
            if (mode === 'throw') throw new Error('development_fake flush 失败')
            if (mode === 'declaration') { env.h.ctx.core._parts.openTurns.delete(env.id); return original(session) }
            return mode === 'truthy' ? 'true' : mode === 'no-listener' ? undefined : false
        })
        await requeue(env)
        await waitFor(() => failures(env).length === 1, '未确认持久化的失败轮仍记录')
        assert.equal(env.reports.filter(x => x.kind === 'context/handoff-input-failed').length, 1)
        assert.equal(env.h.ctx.core.attachments(env.id).filter(x => x.key.startsWith('turn-failed:')).length, 0)
        assert.equal(env.reports.filter(x => x.kind === 'turn-failed').length, 1)
        assert.equal(env.reports.find(x => x.kind === 'turn-failed').data.inputs, 0)
        env.calls[0].onFailed('development_fake 放开恢复')
        await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', '原 id 内存恢复')
        assert.equal((await env.h.inputMessages(env.id)).filter(x => x.id === env.message.id).length, 1)
        assert.equal(env.agent.inbox.nextTurn.length, 0)
    }
})

function rejectRestore(t, env) {
    const session = env.agent.session
    const append = session.append.bind(session)
    t.mock.method(session, 'append', (...args) => {
        const events = Array.isArray(args[0]) ? args[0] : [args]
        if (events.some(([type, data]) => type === 'agent/inbox/spliced'
            && data.inserted?.some(message => message.id === env.message.id) && env.h.ctx.core.turns.open(env.id) !== null)) {
            throw new Error('development_fake 放回提交失败')
        }
        return append(...args)
    })
}

test('development_fake R11/R12 普通文字 blocked 仍 BLOCKED；放回提交抛错不调用 flush、不失输入摘要', async t => {
    const env = await controlled(t)
    let flushes = 0
    const flush = env.h.ctx.sessions.flush.bind(env.h.ctx.sessions)
    t.mock.method(env.h.ctx.sessions, 'flush', session => { flushes++; return flush(session) })
    rejectRestore(t, env)
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    env.agent.followup(env.message)
    await waitFor(() => failures(env).length === 1, '放回提交失败记录')
    assert.equal(flushes, 0)
    assert.equal(env.reports.filter(item => item.kind === 'context/handoff-input-failed').length, 1)
    assert.equal(env.reports.find(x => x.kind === 'turn-failed').data.inputs, 1)
    assert.match(env.h.ctx.core.attachments(env.id)[0].text, /development_fake 并发输入/)
    env.calls[0].onFailed('development_fake 收尾')
    const probe = await env.h.pluginContext('development_fake-ordinary-block')
    probe.on('agent/pre-step', () => ({ kind: 'reject', text: 'durably-requeued 已排队' }), { prepend: true })
    env.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'development_fake 普通 blocked' }], source: { kind: 'user', plugin: 'handoff-barrier' } }))
    await waitFor(() => failures(env).length === 2, '未声明 blocked 正常记录')
    assert.equal(failures(env).at(-1).code, 'BLOCKED')
    assert.equal(env.reports.filter(x => x.kind === 'turn-failed').length, 2)
})

test('development_fake R13 重排免报以后实际请求真失败，不能继承豁免', async t => {
    const env = await controlled(t)
    await requeue(env)
    assert.deepEqual(failures(env), [])
    env.h.adapter.scripts.push(function* () { throw new Error('development_fake 恢复后模型错误') })
    await env.calls[0].onSwitched({ landed: true })
    await waitFor(() => failures(env).length === 1, '恢复轮真实失败')
    assert.equal(failures(env)[0].turn, 2)
    assert.equal(env.reports.find(x => x.kind === 'turn-failed').data.inputs, 1)
    assert.match(env.h.ctx.core.attachments(env.id)[0].text, /development_fake 并发输入/)
})

for (const outcome of ['refused', 'throw']) test(`development_fake 交接替换 ${outcome} 时原屏障仍按既定期限阻挡输入`, async t => {
    const refusal = 'development_fake 执行方拒绝替换'
    const failure = new Error('development_fake 执行方替换抛错')
    const decision = gate()
    t.after(() => decision.release())
    const env = await controlled(t, undefined, async count => {
        if (count === 1) return { scheduled: true }
        await decision.promise
        if (outcome === 'throw') throw failure
        return { scheduled: false, reason: refusal }
    })
    await requeue(env)
    assert.equal(env.time.pending(), 1)
    env.time.advance(60_000)
    const replacement = env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    const rejected = outcome === 'throw' ? assert.rejects(replacement, error => error === failure) : undefined
    await waitFor(() => env.calls.length === 2, '执行方正在决定是否接受替换')
    const extra = createUserMessage({ content: [{ type: 'text', text: 'development_fake 等待替换时到达' }], source: { kind: 'user' } })
    env.agent.followup(extra)
    await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 2, '原屏障继续拦住等待决定时到达的输入')
    decision.release()
    if (rejected !== undefined) await rejected
    else assert.deepEqual(await replacement, { scheduled: false, reason: refusal })
    await env.calls[1].onSwitched({ landed: true })
    await tick()
    assert.equal(await pending(env.h, env.id), `${ROUTE.provider}/second`)
    assert.equal(env.time.pending(), 1)
    assert.deepEqual(env.agent.inbox.nextTurn.map(message => message.id), [env.message.id, extra.id])
    env.time.advance(59_999)
    await tick()
    assert.equal(requests(env).length, 0)
    env.time.advance(1)
    await waitFor(() => requests(env).length === 2 && env.agent.status === 'idle', '原屏障到原期限后恢复输入')
    assert.equal(env.time.pending(), 0)
    const failures = env.reports.filter(item => item.kind === 'context/handoff-failed')
    assert.equal(failures.length, outcome === 'throw' ? 2 : 1)
    assert.equal(failures.filter(item => item.text.includes('120 秒')).length, 1)
    assert.equal(env.reports.filter(item => item.kind === 'context/handoff-refused').length, outcome === 'refused' ? 1 : 0)
    assert.deepEqual((await env.h.inputMessages(env.id)).map(message => message.id), [env.message.id, extra.id])
})

test('development_fake 新交接获准后原屏障失败，迟到回调不释放当前屏障或消费待换模型', async t => {
    const env = await controlled(t)
    const ready = gate()
    t.after(() => ready.release())
    await requeue(env)
    assert.equal(env.time.pending(), 1)
    env.time.advance(60_000)
    assert.deepEqual(await env.h.ctx.context.handoff(env.id, env.document, { ready: ready.promise, resume: false }), { scheduled: true })
    await env.calls[0].onSwitched({ landed: true })
    env.calls[0].onFailed('development_fake 原执行方迟到失败')
    await tick()
    assert.equal(env.reports.filter(item => item.kind === 'context/handoff-failed').length, 1)
    assert.equal(await pending(env.h, env.id), `${ROUTE.provider}/second`)
    assert.equal(env.time.pending(), 0)
    env.time.advance(120_000)
    await tick()
    assert.equal(requests(env).length, 0)
    assert.deepEqual(env.agent.inbox.nextTurn.map(message => message.id), [env.message.id])
    ready.release()
    await waitFor(() => env.time.pending() === 1, '新屏障继承输入阻挡并独立等待切换')
    await env.calls[1].onSwitched({ landed: true })
    await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', '当前屏障完成后恢复原输入')
    assert.equal(requests(env)[0].model, 'second')
    assert.equal(await pending(env.h, env.id), null)
    assert.deepEqual((await env.h.inputMessages(env.id)).map(message => message.id), [env.message.id])
    assert.equal(env.time.pending(), 0)
    assert.equal(env.reports.filter(item => item.kind === 'context/handoff-failed').length, 1)
})

test('development_fake 冷建屏障后加载并拦输入，释放只叫醒和处理一次', async t => {
    const env = await controlled(t)
    await env.handle.dispose()
    assert.equal(env.h.ctx.agents.get(SessionId(env.id)), undefined)
    assert.deepEqual(await env.h.ctx.context.handoff(env.id, env.document, { resume: false }), { scheduled: true })
    assert.equal(env.h.ctx.agents.get(SessionId(env.id)), undefined, '建屏障时确实没有 Agent')
    const restored = await env.h.ctx.sessionController.resolveAgent(SessionId(env.id))
    assert.ok(restored.agent, JSON.stringify(restored.error))
    env.agent = restored.agent
    const wake = env.h.ctx.core.wake.bind(env.h.ctx.core)
    let wakes = 0
    t.mock.method(env.h.ctx.core, 'wake', (...args) => { wakes++; return wake(...args) })
    env.agent.followup(env.message)
    await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 1, '新加载实例在旧屏障下回箱')
    assert.equal(requests(env).length, 0)
    await env.calls[0].onSwitched({ landed: true })
    await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', '释放后新实例处理输入')
    await env.calls[0].onSwitched({ landed: true })
    await tick()
    assert.equal(wakes, 1)
    assert.equal((await env.h.inputMessages(env.id)).filter(x => x.id === env.message.id).length, 1)
    assert.deepEqual(failures(env), [])
})

for (const by of ['mind-framework-core', 'mind-framework-context']) test(`development_fake core.wake 完整控制信号 ${by}`, async t => {
    const env = await controlled(t)
    await env.h.ctx.core.drain.begin({ by: 'development_fake' })
    const key = 'development_fake-payload'
    assert.equal((await env.h.ctx.core.wake(env.id, { key, by })).status, 'held')
    const rows = [...env.h.ctx.storageDomain.get(drainDomainSpec.name).table('held').entries()]
    assert.equal(rows.length, 1)
    assert.equal(rows[0][1].to, env.id)
    assert.deepEqual(rows[0][1].message, { key, text: '（核心控制信号：重新检查待处理输入。）', source: { kind: 'turn-gate', intent: 'context', deliveryWake: 'steer' }, wake: 'steer', reply: { to: 'none' }, speaker: { kind: 'program', plugin: by } })
})

test('development_fake 真实 deliver 已插控制信号后驱动叫醒抛错，只报一次', async t => {
    const env = await controlled(t)
    await requeue(env)
    const before = structuredClone(env.agent.inbox.nextTurn)
    let driverWakes = 0
    t.mock.method(env.agent, 'wakeDriver', () => {
        driverWakes++
        assert.equal(env.agent.inbox.nextStep.length, 1, '真实 steer/send 已先把控制信号插入箱')
        throw new Error('development_fake 插入后驱动叫醒失败')
    })
    await env.calls[0].onSwitched({ landed: true })
    await waitFor(() => env.reports.some(x => x.kind === 'context/handoff-input-failed'), '真实 deliver 返回失败')
    await env.calls[0].onSwitched({ landed: true })
    await tick()
    assert.deepEqual(env.agent.inbox.nextTurn, before)
    assert.equal(env.agent.inbox.nextStep.length, 1)
    assert.equal(env.agent.inbox.nextStep[0].source.kind, 'turn-gate')
    assert.equal(env.agent.inbox.nextStep[0].source.speaker.plugin, 'mind-framework-context')
    assert.match(env.agent.inbox.nextStep[0].source.deliveryKey, new RegExp(`^handoff-${env.id}-`))
    const reports = env.reports.filter(x => x.kind === 'context/handoff-input-failed')
    assert.equal(reports.length, 1)
    assert.equal(reports[0].data.status, 'unavailable')
    assert.equal(driverWakes, 1)
    assert.match(reports[0].text, /插入后驱动叫醒失败/)
    assert.equal(requests(env).length, 0)
    assert.deepEqual(failures(env), [])
})

test('development_fake 排空先挪空再释放屏障仍存叫醒并处理输入', async t => {
    const env = await controlled(t)
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    await env.h.ctx.core.deliver(env.id, { id: 'development_fake-drain-input', key: 'development_fake-drain-key', text: 'development_fake 排空输入', source: { kind: 'user' }, speaker: { kind: 'user' }, reply: { to: 'none' } })
    await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 1, '输入回箱')
    await env.h.ctx.core.drain.begin({ by: 'development_fake' })
    assert.equal(env.agent.inbox.nextTurn.length, 0)
    await env.calls[0].onSwitched({ landed: true })
    await tick()
    assert.equal(requests(env).length, 0, '排空中不开轮')
    await waitFor(() => env.h.ctx.core.drain.status().held === 2 || env.reports.some(x => x.kind === 'context/handoff-input-failed'), '原输入与恢复叫醒都暂存')
    assert.equal(env.h.ctx.core.drain.status().held, 2, JSON.stringify(env.reports))
    await env.h.ctx.core.drain.end()
    await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', '补交叫醒处理原输入')
    assert.equal((await env.h.inputMessages(env.id)).filter(x => x.source?.deliveryKey === 'development_fake-drain-key#moved').length, 1)
    assert.equal(requests(env)[0].messages.filter(x => x.source?.deliveryKey === 'development_fake-drain-key#moved').length, 1)
    assert.deepEqual(failures(env), [])
})

for (const status of ['unavailable', 'unknown', 'duplicate', 'throw']) test(`development_fake 恢复叫醒 ${status} 只报一次且不搬运输入`, async t => {
    const env = await controlled(t)
    await requeue(env)
    const queued = structuredClone(env.agent.inbox.nextTurn)
    const calls = []
    t.mock.method(env.h.ctx.core, 'wake', async (id, options) => {
        calls.push({ id, ...options })
        if (status === 'throw') throw new Error('development_fake 叫醒错误')
        return { status, reason: 'development_fake 叫醒未交到' }
    })
    await env.calls[0].onSwitched({ landed: true })
    await waitFor(() => env.reports.some(x => x.kind === 'context/handoff-input-failed'), '叫醒失败可见')
    await env.calls[0].onSwitched({ landed: true })
    await tick()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].id, env.id)
    assert.equal(calls[0].by, 'mind-framework-context')
    assert.ok(calls[0].key.startsWith(`handoff-${env.id}-`))
    const report = env.reports.filter(x => x.kind === 'context/handoff-input-failed')
    assert.equal(report.length, 1)
    if (status !== 'throw') assert.deepEqual(report[0].data, { status, reason: 'development_fake 叫醒未交到' })
    else assert.match(report[0].text, /development_fake 叫醒错误/)
    assert.deepEqual(env.agent.inbox.nextTurn, queued)
    assert.equal(requests(env).length, 0)
})

function replayClock() {
    let time = 0
    const pending = new Map()
    return {
        now: () => time,
        hasTimerAt: at => [...pending.values()].some(task => task.at === at),
        timers: { set(fn, ms) { const key = {}; pending.set(key, { fn, at: time + ms }); return key }, clear(key) { pending.delete(key) } },
        advance(ms) { time += ms; for (const [key, task] of [...pending]) if (task.at <= time) { pending.delete(key); task.fn() } },
    }
}

async function contextWithHeldInput(env) {
    const notice = createUserMessage({ content: [{ type: 'text', text: 'development_fake 审批变更通知' }], source: { kind: 'user-approval' } })
    const before = requests(env).length
    const wakes = []
    const off = env.h.ctx.on('agent/inbox/inserted', ({ message }) => {
        if (message.source.kind === 'turn-gate') wakes.push(message.source.deliveryKey)
    })
    try {
        env.agent.inject(notice)
        const key = 'development_fake-context-with-held'
        assert.equal((await env.h.ctx.core.wake(env.id, { key, by: 'mind-framework-context' })).status, 'delivered')
        await env.agent.whenIdle()
        await tick()
        assert.deepEqual(wakes, [key], '暂存 P 不促成补叫')
        assert.equal(requests(env).length, before)
        assert.deepEqual(env.agent.inbox.nextStep.map(x => x.id), [notice.id])
        return notice
    } finally { off() }
}

for (const long of [false, true]) test(`development_fake 排空补交 A 出口断线，短时保序及晚到处理 long=${long}`, async t => {
    const time = replayClock()
    const env = await controlled(t, { coreDeps: time })
    let connected = true
    env.h.ctx.core.exits.register({ id: 'development_fake-exit', sessions: () => connected ? [{ sessionId: env.id, as: 'hub' }] : [] })
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    for (const [key, reply] of [['development_fake-a', 'exit'], ['development_fake-b', 'none']]) {
        await env.h.ctx.core.deliver(env.id, { key, text: key, source: { kind: 'user' }, speaker: { kind: 'user' }, reply: { to: reply } })
        await env.agent.whenIdle()
    }
    assert.equal(env.agent.inbox.nextTurn.length, 2)
    await env.h.ctx.core.drain.begin({ by: 'development_fake' })
    connected = false
    await env.calls[0].onSwitched({ landed: true })
    await waitFor(() => env.h.ctx.core.drain.status().held === 3, 'A、B 和恢复叫醒暂存')
    await env.h.ctx.core.drain.end()
    assert.equal(requests(env).length, 0)
    assert.equal(env.h.ctx.core.drain.status().active, false, '退避不长期维持全局屏障')
    let context
    if (!long) connected = true
    time.advance(60_000)
    if (long) {
        const held = env.h.ctx.storageDomain.get(drainDomainSpec.name).table('held')
        await waitFor(() => [...held.entries()].some(([, row]) => row.attempts === 2)
            && time.hasTimerAt(time.now() + 300_000), '第二次失败已登记五分钟退避')
        assert.equal(requests(env).length, 0, '第二档仍保序')
        time.advance(300_000)
        await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', '六分钟后 B 先处理')
        // B 空闲不代表补交趟已提交叫醒债并挂好 A 的下一档计时器。
        await waitFor(() => [...held.entries()].some(([, row]) => row.key === 'development_fake-a#moved' && row.message.wake === 'now')
            && time.hasTimerAt(time.now() + 900_000), 'A 的叫醒债落盘且下一档已挂表')
        assert.equal(requests(env)[0].messages.some(x => x.source?.deliveryKey === 'development_fake-b#moved'), true)
        assert.equal(env.reports.filter(x => x.kind === 'core/drain-replay-delayed').length, 1)
        context = await contextWithHeldInput(env)
        connected = true
        time.advance(900_000)
    }
    await waitFor(() => requests(env).length === 2 && env.agent.status === 'idle', 'A、B 各消费一次')
    const input = await env.h.inputMessages(env.id)
    if (long) {
        assert.equal(input.at(-2).id, context.id, '有叫醒债的 P 和 C 同轮领取')
        assert.equal(requests(env)[1].messages.some(x => x.id === context.id), true)
    }
    const keys = input.map(x => x.source?.deliveryKey).filter(key => key !== undefined)
    assert.deepEqual(keys, long ? ['development_fake-b#moved', 'development_fake-a#moved'] : ['development_fake-a#moved', 'development_fake-b#moved'])
    assert.equal(env.reports.filter(x => x.kind === 'core/drain-replay-delayed').length, long ? 1 : 0)
    assert.deepEqual(failures(env), [])
})

for (const by of ['mind-framework-context', 'mind-framework-core']) test(`development_fake 空箱叫醒 ${by} 只有准入记空轮`, async t => {
    const env = await controlled(t)
    await requeue(env)
    env.agent.inbox.remove(env.message.id)
    if (by === 'mind-framework-context') await env.calls[0].onSwitched({ landed: true })
    else await env.h.ctx.core.wake(env.id, { key: 'development_fake-core-empty', by })
    await waitFor(async () => (await env.h.turnEnds(env.id)).length === 2 && env.agent.status === 'idle', '空叫醒正常拒绝')
    assert.equal(env.h.ctx.core.turnGate.blockedTurn(env.id, 2)?.cause ?? null, by === 'mind-framework-core' ? 'nothing' : null)
    assert.deepEqual(failures(env), [])
    assert.equal(env.reports.filter(x => x.kind === 'turn-failed').length, 0)
    assert.equal(env.h.ctx.core.attachments(env.id).filter(x => x.key.startsWith('turn-failed:')).length, 0)
    assert.equal(requests(env).length, 0)
})

for (const stage of ['restore', 'flush', 'before-pre-step']) test(`development_fake ${stage} 真错误不因混入叫醒被免记`, async t => {
    if (stage === 'flush' && !await hostRestoresClaims(t)) return t.skip('已知边界：官方宿主交接放回后写盘未确认时可能误记未答')
    const env = await controlled(t)
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    if (stage !== 'before-pre-step') env.agent.inject(env.message)
    if (stage === 'restore') rejectRestore(t, env)
    if (stage === 'flush') t.mock.method(env.h.ctx.sessions, 'flush', async () => { throw new Error('development_fake flush 失败') })
    if (stage === 'before-pre-step') env.h.ctx.on('agent/pre-step', () => { throw new Error('development_fake 首步前失败') }, { prepend: true })
    await env.h.ctx.core.wake(env.id, { key: 'development_fake-real-error', by: 'mind-framework-context' })
    await waitFor(() => failures(env).length === 1, '真实错误有失败记录')
    assert.equal(env.reports.find(x => x.kind === 'turn-failed').data.inputs, stage === 'restore' ? 1 : 0)
    assert.equal(env.h.ctx.core.attachments(env.id).filter(x => x.key.startsWith('turn-failed:')).length, stage === 'restore' ? 1 : 0)
})

test('development_fake 忙会话叫醒从续步滤掉，原输入下一轮处理', async t => {
    const h = await makeHarness(t)
    const id = 'development_fake-busy'
    const agent = await h.createSession(id)
    h.ctx.tools.register(defineTool({ name: 'development_fake_wake', description: 'development_fake', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => {
            await h.ctx.core.deliver(id, { key: 'development_fake-pending', text: 'development_fake 下一轮', source: { kind: 'user' }, speaker: { kind: 'user' }, wake: 'next-turn', reply: { to: 'none' } })
            await h.ctx.core.wake(id, { key: 'development_fake-busy-wake', by: 'mind-framework-context' })
            return 'development_fake 工具结果'
        },
    }))
    h.adapter.scripts.push(function* () {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'development_fake-call', name: 'development_fake_wake', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }, () => textReply('development_fake 续步'), () => textReply('development_fake 下一轮完成'))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'development_fake 开始' }], source: { kind: 'user' } }))
    await waitFor(() => h.adapter.requests.length === 3 && agent.status === 'idle', '续步和下一轮均完成')
    for (const request of h.adapter.requests) assert.equal(request.messages.some(x => x.source?.kind === 'turn-gate'), false)
    assert.equal(h.adapter.requests[2].messages.filter(x => x.source?.deliveryKey === 'development_fake-pending').length, 1)
})

const pending = (h, id) => h.ctx.core.settings.resolve(id, 'core.model.next').then(x => x.value)
async function setup(t, { reflection = false, reflectionDeps = {}, reflectionConfig = {}, native = true, coreDeps = {} } = {}) {
    const h = await makeHarness(t, { controller: true, tokenMeter: true, coreDeps })
    h.adapter.listModels = async provider => [ROUTE.model, 'second'].map(id => ({ provider, id, name: id }))
    h.adapter.resolveModel = async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 1_000_000 }, reasoning: { efforts: [{ id: 'high', name: 'high' }] } })
    const handle = await h.ctx.agents.create({ sessionId: SessionId('development_fake-handoff'), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' }, agentOptions: { ...ROUTE }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
    t.after(() => handle.dispose())
    const agent = handle.agent
    const id = String(agent.session.id)
    assert.equal(await h.ctx.sessions.flush(agent.session), true)
    await h.ctx.core.sessions.setHub(id, { by: { kind: 'program', plugin: 'development_fake' } })
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    if (native) { const engine = await h.ctx.plugin(MindCompactionEngine, {}); t.after(() => engine.dispose()) }
    const time = clock()
    const context = await h.ctx.plugin({ ...Context, apply: (ctx, config) => Context.apply(ctx, config, time) }, { remindFrom: 0 })
    t.after(() => context.dispose())
    const document = join(h.root, 'development_fake-handoff.md')
    await writeFile(document, 'development_fake 交接正文')
    let reflectionFiber
    if (reflection) {
        const fiber = reflectionFiber = await h.ctx.plugin({ ...Reflection, apply: (ctx, config) => Reflection.apply(ctx, config, { tidyDocument: join(h.root, 'development_fake-tidy.md'), ...reflectionDeps }) }, { tickSeconds: 3600, ...reflectionConfig })
        t.after(() => fiber.dispose())
    }
    await settingsCall(h, { action: 'set', scope: 'session', id, name: 'core.model.next', value: `${ROUTE.provider}/second` })
    await h.ctx.core.sessions.setHub(id, { by: { kind: 'program', plugin: 'development_fake' } })
    const message = createUserMessage({ content: [{ type: 'text', text: 'development_fake 并发输入' }], source: { kind: 'user' } })
    return { h, agent, handle, id, reports, time, document, message, context, reflection: reflectionFiber }
}
async function requeue(env, ready) {
    assert.deepEqual(await env.h.ctx.context.handoff(env.id, env.document, { ready, resume: false }), { scheduled: true })
    env.agent.followup(env.message)
    await waitFor(() => env.agent.inbox.nextTurn.some(x => x.id === env.message.id) && env.agent.status === 'idle', 'development_fake 输入已回箱并结束 blocked 轮')
}
async function installSdk(t, env, { capturePromptContext = false } = {}) {
    const seen = { queries: 0, messages: [], promptContexts: [] }
    const key = `__development_fake_${Math.random().toString(36).slice(2)}`
    globalThis[key] = seen
    t.after(() => { delete globalThis[key] })
    const path = join(env.h.root, 'development_fake-sdk.mjs')
    await writeFile(path, `export async function* query({ prompt, options }) {
        const seen = globalThis[${JSON.stringify(key)}]; seen.queries++;
        for await (const message of prompt) {
            if (${capturePromptContext}) {
                const reply = await options.hooks.UserPromptSubmit[0].hooks[0]({ source: 'user', prompt: message.message.content });
                seen.promptContexts.push(reply.hookSpecificOutput?.additionalContext);
            }
            seen.messages.push(message);
            yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: 'development_fake ok' }], usage: { input_tokens: 1, output_tokens: 1 } } };
            yield { type: 'result', subtype: 'success', is_error: false, result: 'development_fake ok', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }; return;
        }
    }`)
    const plugin = await env.h.ctx.plugin(Sdk.default ?? Sdk, { sdkEntry: path, defaultCwd: env.h.root, auth: 'existing-login' })
    t.after(() => plugin.dispose())
    return seen
}
async function sdk(t, env, opening = 'development_fake 建绑定') {
    const seen = await installSdk(t, env)
    env.agent.model.select({ provider: 'agent-sdk', model: 'development_fake-sdk' })
    env.agent.followup(createUserMessage({ content: [{ type: 'text', text: opening }], source: { kind: 'user' } }))
    await waitFor(() => seen.messages.length === 1 && env.agent.status === 'idle', '真实 SDK 建立绑定')
    return seen
}
const requests = env => env.h.adapter.requests.filter(x => String(x.sessionId) === env.id)
const failures = env => [...env.h.ctx.storageDomain.get(turnsDomainSpec.name).table('failures').entries()].map(([, row]) => row).filter(x => x.sessionId === env.id)

// 承重红测：不是新接口不存在导致的 TypeError。
test('development_fake R01 慢 ready 超过 120 秒仍不释放输入；R02 settle 后完整 120 秒', async t => {
    const env = await setup(t)
    const ready = gate()
    t.after(() => ready.release())
    await requeue(env, ready.promise)
    env.time.advance(180_000)
    await tick()
    assert.equal(env.time.pending(), 0, 'ready pending 不创建切换 timer')
    assert.equal(env.reports.filter(x => x.kind === 'context/handoff-failed').length, 0, '预算内整理不能被 120 秒取消')
    assert.equal(requests(env).length, 0)
    assert.equal(await pending(env.h, env.id), `${ROUTE.provider}/second`)
    assert.ok(env.agent.inbox.nextTurn.some(x => x.id === env.message.id))
    const stop = gate()
    t.after(() => stop.release())
    t.mock.method(env.h.ctx.compaction, 'compactNow', () => stop.promise)
    ready.release()
    await waitFor(() => env.time.pending() === 1, 'ready settle 启动切换 timer')
    env.time.advance(119_999)
    await tick()
    assert.equal(requests(env).length, 0)
    env.time.advance(1)
    await waitFor(() => requests(env).length === 1, '切换超时恢复原输入')
    assert.equal(env.reports.filter(x => x.kind === 'context/handoff-failed').length, 1)
    assert.equal(env.time.pending(), 0)
    stop.release({ compacted: false, reason: 'development_fake 迟到失败' })
    await waitFor(() => env.agent.status === 'idle', '恢复轮结束')
    await tick()
})

test('development_fake R08 已 flush 的重排 blocked 在 failures/提醒/report 三处均免报', async t => {
    const env = await setup(t)
    const ready = gate()
    t.after(() => ready.release())
    await requeue(env, ready.promise)
    assert.equal((await env.h.turnEnds(env.id))[0].data.reason.kind, 'blocked', JSON.stringify({ ends: await env.h.turnEnds(env.id), reports: env.reports, warnings: env.h.warnings }))
    await tick()
    assert.deepEqual(failures(env), [])
    assert.equal(env.h.ctx.core.attachments(env.id).filter(x => x.key.startsWith('turn-failed:')).length, 0)
    assert.equal(env.reports.filter(x => x.kind === 'turn-failed').length, 0)
})

test('development_fake R14 慢整理、两条并发输入、SDK → 原生首请求兑现目标', async t => {
    const env = await setup(t, { reflection: true })
    const seen = await sdk(t, env, LONG_HISTORY)
    const trace = []
    observeDeclarations(t, env, { push: args => trace.push({ event: 'declaration', declaration: args[1] }) })
    const restored = await env.h.pluginContext('development-fake-restore-observer')
    observeInboxRestores(restored, env.agent, await hostRestoresClaims(t), message => {
        if (message.id.startsWith('development_fake-r14-')) trace.push({ event: 'restore', id: message.id })
    })
    const flush = env.h.ctx.sessions.flush.bind(env.h.ctx.sessions)
    t.mock.method(env.h.ctx.sessions, 'flush', async session => { const result = await flush(session); if (String(session.id) === env.id) trace.push({ event: 'flush', result }); return result })
    const handoff = AgentSdkAdapter.prototype.handoff
    t.mock.method(AgentSdkAdapter.prototype, 'handoff', function (id, document, options) { return handoff.call(this, id, document, { ...options, onSwitched: info => { trace.push({ event: 'onSwitched' }); return options.onSwitched(info) } }) })
    const tidy = env.h.ctx.reflection.tidy.bind(env.h.ctx.reflection)
    t.mock.method(env.h.ctx.reflection, 'tidy', async (...args) => { const result = await tidy(...args); trace.push({ event: 'ready-result-chain', status: result.status }); return result })
    const watch = await env.h.pluginContext('development_fake-r14-events')
    watch.on('session/event', (session, event) => { if (String(session.id) !== env.id) return; if (event.type === 'turn/end' && event.data.reason.kind === 'blocked') trace.push({ event: 'blocked', turn: event.data.turn }); if (event.type === 'compaction/end' && !event.data.error) trace.push({ event: 'boundary' }) }, { global: true })
    const stream = env.h.adapter.stream.bind(env.h.adapter)
    t.mock.method(env.h.adapter, 'stream', async function* (options) { if (String(options.sessionId) === env.id) trace.push({ event: 'native-request', model: options.model }); return yield* stream(options) })
    const held = gate()
    const selecting = gate()
    t.after(() => { held.release(); selecting.release() })
    let entered = false
    let switching = false
    env.h.adapter.scripts.push(async function* () { entered = true; await held.promise; yield* textReply('development_fake 整理完成') })
    const original = env.h.ctx.core.conversationStarted.bind(env.h.ctx.core)
    t.mock.method(env.h.ctx.core, 'conversationStarted', async id => { if (id === env.id) { switching = true; await selecting.promise }; const result = await original(id); if (id === env.id) trace.push({ event: 'model-selected-next-cleared', next: await pending(env.h, id) }); return result })
    const markers = []
    const source = await env.h.pluginContext('development_fake-experience')
    source.provide('experience', { registerSource: definition => ({ append: rows => { if (rows.some(row => row.thread === env.id)) trace.push({ event: 'marker' }); markers.push(...rows.map(row => ({ ...row, source: definition.id }))) }, dispose() {} }) })
    const result = await env.h.ctx.tools.get('assistant_context_handoff').execute({ document: env.document, resume: false }, { agent: env.agent, callId: 'development_fake-r14', signal: new AbortController().signal })
    assert.match(result, /交接整理在后台跑/)
    await waitFor(() => entered, '整理真实请求开始')
    const inputs = [0, 1].map(index => ({ id: `development_fake-r14-${index}`, key: `development_fake-key-${index}`, text: `development_fake 正文 ${index}`, source: { kind: 'user', principal: { kind: 'owner' }, custom: `development_fake-${index}`, ...index === 1 ? { arrivedAt: 1_700_000_000_000 } : {} }, speaker: { kind: 'user' } }))
    await Promise.all(inputs.map(input => env.h.ctx.core.deliver(env.id, input)))
    await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 2, '两条并发输入均回箱')
    const queued = env.agent.inbox.nextTurn.map(x => structuredClone(x))
    env.time.advance(180_000)
    await tick()
    try {
        assert.equal(env.reports.filter(x => x.kind === 'context/handoff-failed').length, 0)
        assert.equal(requests(env).length, 0)
        assert.equal(seen.queries, 1)
        assert.equal(seen.messages.length, 1)
    } catch (error) { held.release(); selecting.release(); throw error }
    held.release()
    await waitFor(() => switching, '真实 onSwitched 进入核心入口')
    assert.equal(requests(env).length, 0)
    assert.equal(seen.queries, 1)
    assert.equal(markers.filter(x => x.source === 'context-handoff' && x.thread === env.id).length, 1)
    assert.ok((await env.h.events(env.id)).some(x => x.type === 'compaction/end' && !x.data?.error))
    selecting.release()
    await waitFor(() => requests(env).length >= 2 && env.agent.status === 'idle', '两个原生恢复请求完成')
    assert.equal(await pending(env.h, env.id), null)
    assert.equal(seen.queries, 1)
    assert.equal(seen.messages.length, 1)
    for (const input of inputs) {
        const delivered = requests(env).flatMap(request => request.messages ?? []).filter(message => String(message.id) === input.id)
        // 后续请求会包含历史，只按真实 user/message 事件计消费次数。
        assert.ok(delivered.length > 0, '实际模型请求有原 id')
        const message = delivered[0]
        const before = queued.find(x => x.id === input.id)
        assert.equal(message.source.arrivedAt, before.source.arrivedAt)
        assert.deepEqual(message.source, { ...before.source, intent: 'prompt', annotation: `[${arrivalStamp(before.source.arrivedAt, Date.now(), env.h.ctx.core.timezone)}]` })
        assert.equal(message.source.deliveryKey, input.key)
        assert.deepEqual(message.source.speaker, input.speaker)
        assert.equal(message.source.custom, input.source.custom)
        assert.ok(message.content.some(x => x.type === 'text' && x.text.includes(input.text)))
        assert.equal((await env.h.inputMessages(env.id)).filter(x => x.id === input.id).length, 1)
    }
    assert.equal(requests(env)[0].provider, ROUTE.provider)
    assert.equal(requests(env)[0].model, 'second', JSON.stringify({ reports: env.reports, ends: await env.h.turnEnds(env.id) }))
    assert.equal(requests(env)[0].reasoningEffort, 'high')
    assert.deepEqual(failures(env), [])
    assert.equal(env.agent.inbox.nextTurn.length, 0)
    assert.equal(env.time.pending(), 0)
    const events = trace.map(x => x.event)
    assert.ok(events.includes('restore'))
    for (const [before, after] of [['restore', 'flush'], ['declaration', 'blocked'], ['blocked', 'ready-result-chain'], ['ready-result-chain', 'onSwitched'], ['onSwitched', 'marker'], ['marker', 'boundary'], ['boundary', 'model-selected-next-cleared'], ['model-selected-next-cleared', 'native-request']]) assert.ok(events.indexOf(before) < events.indexOf(after), `${before} 在 ${after} 前`)
    for (const [index, item] of trace.entries()) if (item.event === 'declaration') assert.ok(trace.slice(0, index).some(x => x.event === 'flush' && x.result === true))
    t.diagnostic(JSON.stringify({ trace, provider: requests(env)[0].provider, model: requests(env)[0].model, reasoningEffort: requests(env)[0].reasoningEffort, inputs: queued, sdk: seen }))
})

test('development_fake R04 真整理 done 但整轮未结束，超过 120 秒仍等 ready', async t => {
    const env = await setup(t, { reflection: true })
    env.agent.followup(createUserMessage({ content: [{ type: 'text', text: LONG_HISTORY }], source: { kind: 'user' } }))
    await waitFor(async () => (await env.h.turnEnds(env.id)).length === 1 && env.agent.status === 'idle', '原生已有可换上下文')
    env.h.adapter.requests.length = 0
    const held = gate()
    t.after(() => held.release())
    let entered = false
    env.h.adapter.scripts.push(async function* () { entered = true; await held.promise; yield* textReply('development_fake 整理完成') })
    const result = await env.h.ctx.tools.get('assistant_context_handoff').execute({ document: env.document, resume: false }, { agent: env.agent, callId: 'development_fake-handoff', signal: new AbortController().signal })
    assert.match(result, /交接整理在后台跑/)
    await waitFor(() => entered, '真整理请求开始')
    const target = env.h.ctx.core.sessions.withRole('tidy')[0]
    const tidyAgent = env.h.ctx.agents.get(SessionId(target))
    assert.deepEqual(JSON.parse(await env.h.ctx.tools.get('assistant_tidy_done').execute({ summary: 'development_fake done' }, { agent: tidyAgent, callId: 'development_fake-done', signal: new AbortController().signal })), { recorded: true })
    env.agent.followup(env.message)
    await waitFor(() => env.agent.status === 'idle' && env.agent.inbox.nextTurn.length === 1, '并发输入回箱')
    env.time.advance(180_000)
    await tick()
    try {
        assert.equal(env.reports.filter(x => x.kind === 'context/handoff-failed').length, 0)
        assert.equal(requests(env).length, 0)
    } finally { held.release() }
    held.release()
    await waitFor(() => requests(env).length === 1 && env.agent.status === 'idle', '整轮结束后恢复请求')
    assert.equal(requests(env)[0].model, 'second', JSON.stringify({ reports: env.reports, ends: await env.h.turnEnds(env.id) }))
})


test('交接放回按原归属可见，写盘确认后才声明且恢复原批次', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主没有回答边界的延期批次')
    const env = await controlled(t)
    const { h, id, agent } = env
    const sample = (text, source = { kind: 'user' }) => createUserMessage({ content: [{ type: 'text', text }], source })
    const c = sample('延期样本背景', { kind: 'development-fake-context', intent: 'context' })
    const s = sample('普通随领输入')
    // 只为旧产品对照准备同样的延期背景；新产品的真实策略优先。
    const seed = h.ctx.on('agent/answer-boundary', ({ agent: subject }, next) => next() ?? (subject === agent ? { keep: [] } : undefined), { prepend: true })
    try {
        h.adapter.scripts.push(function* () { agent.inject(c); yield* textReply('初始样本答复') })
        agent.followup(sample('初始样本提问'))
        await agent.whenIdle()
    } finally { seed() }
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [c.id])
    const firstArrivals = new Map([[c.id, h.ctx.core.arrivedAt(id, c)]])
    const flushing = gate()
    const noted = []
    observeDeclarations(t, env, noted)
    await h.ctx.context.handoff(id, env.document, { resume: false })
    const flush = h.ctx.sessions.flush.bind(h.ctx.sessions)
    let visible
    t.mock.method(h.ctx.sessions, 'flush', async session => {
        if (session === agent.session && visible === undefined) {
            visible = { step: [...agent.inbox.nextStep], turn: [...agent.inbox.nextTurn] }
            await flushing.promise
        }
        return flush(session)
    })
    agent.inject(s)
    firstArrivals.set(s.id, h.ctx.core.arrivedAt(id, s))
    agent.followup(env.message)
    firstArrivals.set(env.message.id, h.ctx.core.arrivedAt(id, env.message))
    try {
        await waitFor(() => visible !== undefined, '交接已进入 flush')
        assert.deepEqual(visible.step.map(message => message.id), [s.id])
        assert.deepEqual(visible.turn.map(message => message.id), [env.message.id, c.id])
        for (const message of [...visible.step, ...visible.turn]) {
            assert.ok(Number.isFinite(message.source.arrivedAt))
            assert.equal(message.source.arrivedAt, firstArrivals.get(message.id))
        }
        assert.deepEqual(noted, [])
        assert.equal((await h.turnEnds(id)).length, 1)
    } finally { flushing.release() }
    await agent.whenIdle()
    assert.deepEqual((await h.turnEnds(id)).map(event => event.data.reason.kind), ['completed', 'blocked'])
    assert.equal(noted.length, 1)
    assert.deepEqual(noted[0][1].messageIds, [s.id, c.id, env.message.id])
    await env.calls[0].onSwitched({ landed: true })
    await waitFor(async () => (await h.turnEnds(id)).length === 3 && agent.status === 'idle', '同一批输入恢复并完成')
    const end = (await h.turnEnds(id)).at(-1)
    assert.equal((await h.ctx.core.turnRoute(id, end.data.turn)).trigger, env.message.id)
    assert.deepEqual((await h.inputMessages(id)).filter(message => firstArrivals.has(message.id)).map(message => message.id), [s.id, c.id, env.message.id])
    assert.equal(h.adapter.requests.length, 2)
})


test('官方交接屏障缺 restoreClaim 时整批前插到 next-turn 并持久化', async t => {
    const env = await controlled(t)
    const restored = []
    env.h.ctx.on('agent/pre-step', async (payload, next) => {
        if (payload.turn !== 1) return next()
        const restore = payload.restoreClaim?.bind(payload)
        delete payload.restoreClaim
        const original = env.agent.inbox.splice.bind(env.agent.inbox)
        const mock = t.mock.method(env.agent.inbox, 'splice', (queue, at, count, messages) => {
            restored.push({ queue, at, count, ids: messages.map(message => message.id) })
            if (restore) restore(messages)
            else original(queue, at, count, messages)
        })
        try { return await next() } finally { mock.mock.restore() }
    }, { prepend: true })
    await env.h.ctx.context.handoff(env.id, env.document, { resume: false })
    env.agent.followup(env.message)
    await env.agent.whenIdle()
    assert.deepEqual(restored, [{ queue: 'next-turn', at: 0, count: 0, ids: [env.message.id] }])
    assert.equal(env.agent.inbox.nextTurn[0].id, env.message.id)
    assert.equal(requests(env).length, 0)
    assert.deepEqual(failures(env), [])
})
