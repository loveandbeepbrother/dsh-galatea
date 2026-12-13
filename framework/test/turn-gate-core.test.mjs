import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { hostRestoresClaims, ROUTE, createUserMessage, makeHarness, textReply, waitFor, withTimeout } from './harness.mjs'
import { recordId, turnsDomainSpec } from '../core/attach.js'
import { turnGateDomainSpec } from '../core/turn-gate.js'
import { worktreeWriters } from '../executor/worktree-writers.js'
import { createCapacity } from '../../cli/capacity.js'

const BY = Object.freeze({ kind: 'program', plugin: 'turn-gate-core-test' })
const teamRole = { team: 'sample', member: 'member', by: BY }

function user(text, id = text, source = {}) {
    return createUserMessage({ id, content: [{ type: 'text', text }], source: { kind: 'user', ...source } })
}

async function teamHarness(t, admit, options = {}) {
    const h = await makeHarness(t, options)
    const agent = await h.createSession('team-member')
    await h.ctx.core.sessions.assign('team-member', 'team', teamRole)
    const probe = await h.pluginContext('turn-gate-admission-test')
    let calls = 0
    probe.core.turnGate.register('team', { admit: (...args) => { calls += 1; return admit(...args) } })
    return { h, agent, calls: () => calls }
}

function endReason(end) {
    return end?.data?.reason?.kind
}

function admissionClock() {
    let time = 500
    const pending = new Set()
    return {
        now: () => time,
        timers: {
            set(fn, ms) { const timer = { fn, at: time + ms, ms }; pending.add(timer); return timer },
            clear(timer) { pending.delete(timer) },
        },
        pending,
        advance(ms) {
            time += ms
            for (const timer of [...pending]) {
                if (timer.at > time) continue
                pending.delete(timer)
                timer.fn()
            }
        },
    }
}

const admissionReports = reports => reports.filter(entry => entry.kind === 'core/admission-unavailable')

test('核心配置 admitTimeoutMs 经装配控制真实轮次的准入超时', async t => {
    const clock = admissionClock()
    let called = false
    const { h, agent } = await teamHarness(t, () => { called = true; return new Promise(() => {}) }, {
        coreConfig: { turnGate: { admitTimeoutMs: 25, missingGraceMs: 75 } }, coreDeps: clock,
    })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    agent.followup(user('配置超时'))
    await waitFor(() => called, '准入开始')
    assert.equal([...clock.pending][0].ms, 25)
    clock.advance(24)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await h.turnEnds('team-member')).length, 0)
    clock.advance(1)
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '配置超时拒绝')
    const end = (await h.turnEnds('team-member'))[0]
    assert.equal(endReason(end), 'blocked')
    assert.equal(h.ctx.core.turnGate.blockedTurn('team-member', end.data.turn).cause, 'timeout')
    assert.equal(h.adapter.requests.length, 0)
    assert.equal(admissionReports(reports).length, 1, 'timeout 不受 missingGraceMs 抑制')
    assert.match(admissionReports(reports)[0].data.reason, /25 毫秒/)
})

test('核心配置 missingGraceMs 经装配控制缺少准入方的启动宽限', async t => {
    const clock = admissionClock()
    const h = await makeHarness(t, { coreConfig: { turnGate: { missingGraceMs: 75 } }, coreDeps: clock })
    const agent = await h.createSession('team-member')
    await h.ctx.core.sessions.assign('team-member', 'team', teamRole)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    clock.advance(74)
    agent.followup(user('宽限内'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '宽限内拒绝')
    assert.equal(endReason((await h.turnEnds('team-member'))[0]), 'blocked')
    assert.equal(h.ctx.core.turnGate.waiting('team')[0].cause, 'missing')
    assert.equal(admissionReports(reports).length, 0)
    clock.advance(1)
    agent.followup(user('宽限结束'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 2, '宽限结束拒绝并报告')
    assert.equal(admissionReports(reports).length, 1)
    assert.equal(admissionReports(reports)[0].data.cause, 'missing')
    assert.equal(h.adapter.requests.length, 0)
})

test('核心 turnGate 非正整数配置逐项报告并回退到十秒超时、两分钟宽限', async t => {
    const clock = admissionClock()
    const h = await makeHarness(t, { core: false, coreDeps: clock })
    for (const value of [0, '25']) {
        h.coreConfig.turnGate = { admitTimeoutMs: value, missingGraceMs: value }
        await h.mountCore()
        const reports = []
        const off = h.ctx.core.onReport(entry => reports.push(entry))
        const invalid = reports.filter(entry => entry.kind === 'core/turn-gate-config-invalid')
        assert.deepEqual(invalid.map(entry => entry.data.key).sort(), ['turnGate.admitTimeoutMs', 'turnGate.missingGraceMs'])
        assert.deepEqual(invalid.map(entry => entry.data.defaultValue), [10_000, 120_000])
        for (const entry of invalid) assert.match(entry.text, /正整数.*默认值/)
        off()
        await h.unmountCore()
    }
    await h.mountCore()
    const agent = await h.createSession('team-member')
    await h.ctx.core.sessions.assign('team-member', 'team', teamRole)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    clock.advance(119_999)
    agent.followup(user('默认宽限内'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '默认宽限内拒绝')
    assert.equal(admissionReports(reports).length, 0)
    clock.advance(1)
    agent.followup(user('默认宽限结束'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 2, '默认宽限结束报告')
    assert.equal(admissionReports(reports).length, 1)
    const probe = await h.pluginContext('turn-gate-config-default-test')
    let called = false
    probe.core.turnGate.register('team', { admit: () => { called = true; return new Promise(() => {}) } })
    agent.followup(user('默认超时'))
    await waitFor(() => called, '默认超时判定开始')
    assert.equal([...clock.pending][0].ms, 10_000)
    clock.advance(9_999)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await h.turnEnds('team-member')).length, 2)
    clock.advance(1)
    await waitFor(async () => (await h.turnEnds('team-member')).length === 3, '默认超时结束')
    assert.deepEqual(admissionReports(reports).map(entry => entry.data.cause), ['missing', 'timeout'])
    assert.equal(h.adapter.requests.length, 0)
})

test('准入放行：真实 AgentLoop 一轮经过判定，active 只覆盖轮内', async t => {
    let during
    let admissionInfo
    const { h, agent, calls } = await teamHarness(t, (_sessionId, info) => { admissionInfo = info; return { ok: true } })
    h.adapter.scripts.push(function* (request) {
        during = h.ctx.core.turnGate.active('team').map(row => ({ ...row }))
        yield* textReply('已处理')
    })
    agent.followup(user('真实输入', '真实输入', { principal: { kind: 'owner' } }))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '放行轮结束')
    assert.equal(calls(), 1)
    assert.equal(admissionInfo.inputs[0].sourceKind, 'user')
    assert.deepEqual(admissionInfo.inputs[0].speaker, { kind: 'user' })
    assert.equal(h.adapter.requests.length, 1)
    assert.ok(JSON.stringify(h.adapter.requests[0].messages).includes('真实输入'))
    assert.equal(during.length, 1)
    assert.equal(during[0].judged, true)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
})

test('拒绝后 blocked、waiting 和原队列顺序恢复；再放行时出处与原 arrivedAt 保留', async t => {
    let verdict = { wait: '稍后' }
    const { h, agent, calls } = await teamHarness(t, () => verdict)
    const spoke = []
    h.ctx.core.provenance.onUserSpoke(input => spoke.push(input))
    const firstStep = user('step-first', 'step-first', { principal: { kind: 'owner' }, arrivedAt: 1234 })
    const secondStep = user('step-second', 'step-second', { principal: { kind: 'owner' }, arrivedAt: 1235 })
    const nextTurn = user('next-turn', 'next-turn', { principal: { kind: 'owner' }, arrivedAt: 1236 })
    agent.inbox.splice('next-step', 0, 0, [firstStep, secondStep])
    agent.inbox.splice('next-turn', 0, 0, [nextTurn])
    // followup 会重建消息编号；拒绝后从收件箱读取真实编号。
    const kick = user('kick', 'kick', { principal: { kind: 'owner' }, arrivedAt: 1237 })
    agent.followup(kick)
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '拒绝轮结束')
    const end = (await h.turnEnds('team-member'))[0]
    assert.equal(endReason(end), 'blocked')
    assert.equal(h.adapter.requests.length, 0, '拒绝轮不调用模型')
    assert.equal(calls(), 1)
    const blocked = h.ctx.core.turnGate.blockedTurn('team-member', end.data.turn)
    assert.equal(blocked.cause, 'wait')
    assert.equal(h.ctx.core.turnGate.waiting('team')[0].sessionId, 'team-member')
    const textOf = message => message.content?.map(block => block.text ?? '').join('')
    assert.deepEqual(agent.inbox.nextTurn.map(textOf), ['next-turn', 'kick'])
    assert.deepEqual(agent.inbox.nextStep.map(textOf), ['step-first', 'step-second'])
    const originalArrival = agent.inbox.nextTurn.find(message => message.content?.some(block => block.text === 'kick')).source.arrivedAt
    assert.equal(typeof originalArrival, 'number')
    const realIds = Object.fromEntries([
        ...agent.inbox.nextTurn.map(message => [message.content?.[0]?.text, String(message.id)]),
        ...agent.inbox.nextStep.map(message => [message.content?.[0]?.text, String(message.id)]),
    ])
    const realOrder = ['kick', 'next-turn', 'step-first', 'step-second'].map(text => realIds[text])
    assert.ok(realOrder.every(Boolean), '从放回后的实际消息取得编号')
    const returnedKick = agent.inbox.nextTurn.find(message => String(message.id) === realIds.kick)
    assert.deepEqual(returnedKick.source.principal, { kind: 'owner' })
    assert.equal(returnedKick.source.speaker, undefined, '准入预览保留排队中的 kick 原件')
    assert.deepEqual(h.ctx.core.provenance.resolve(returnedKick).speaker, { kind: 'user' })

    const returnedNextTurn = agent.inbox.nextTurn.find(message => String(message.id) === realIds['next-turn'])
    for (const message of [returnedNextTurn, ...agent.inbox.nextStep]) {
        assert.deepEqual(message.source.speaker, { kind: 'user' })
        assert.deepEqual(message.source.principal, { kind: 'owner' })
    }
    const nextTurnArrival = returnedNextTurn.source.arrivedAt
    await waitFor(() => h.ctx.core.provenance.lastUserSpoke().last?.at === originalArrival, '闸门拒绝时首次入箱已经记下')
    assert.equal(spoke.filter(item => item.at === originalArrival).length, 1, '放回时没有重报原件')
    const beforeReplay = [...spoke]
    verdict = { ok: true }
    agent.followup(user('续接触发'))
    // 上游一条 next-turn 开一轮：放回的 next-turn 带着放回的 next-step 先开一轮，kick 接着自己开一轮，再是续接触发。
    // 几轮紧接着跑完，等数目“至少”到了再看（等“正好两轮”会被后面的轮跳过去）。
    await waitFor(async () => (await h.turnEnds('team-member')).length >= 4, '放行后三轮都结束')
    assert.deepEqual((await h.turnEnds('team-member')).map(endReason), ['blocked', 'completed', 'completed', 'completed'], '放行的几轮都正常完成')
    assert.equal(calls(), 4)
    const seen = request => request.messages.filter(message => realOrder.includes(String(message.id)))
    const first = seen(h.adapter.requests[0])
    // 模型看到的按到达先后排：两条 next-step（1234、1235）在 next-turn（1236）前面。
    assert.deepEqual(first.map(message => String(message.id)), [realIds['step-first'], realIds['step-second'], realIds['next-turn']], '放回的 next-step、next-turn 都进第一轮，按到达先后')
    const reTaken = first.at(-1)
    assert.equal(reTaken.source.arrivedAt, nextTurnArrival, '放回再领走的 next-turn 保留原到达时刻')
    assert.equal(reTaken.source.speaker.kind, 'user')
    const kicked = seen(h.adapter.requests[1]).find(message => String(message.id) === realIds.kick)
    assert.ok(kicked !== undefined, 'kick 进了下一轮')
    assert.equal(kicked.source.arrivedAt, originalArrival, '随后领取的 kick 保留原到达时刻')
    assert.equal(kicked.source.speaker.kind, 'user')
    assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [])
    assert.equal(h.ctx.core.provenance.lastUserSpoke().last.at, originalArrival, '重新准入仍是首次时刻')
    assert.deepEqual(spoke, beforeReplay, '重新准入未触发第二次通知')
})

test('核心叫醒从每步输入移除；空叫醒记 nothing 而不增加等待', async t => {
    const { h, agent, calls } = await teamHarness(t, () => ({ ok: true }))
    await h.ctx.core.deliver('team-member', {
        key: 'turn-gate-team-member-1', text: '控制信号', source: { kind: 'turn-gate', intent: 'context' },
        speaker: { kind: 'program', plugin: 'mind-framework-core' }, wake: 'steer', reply: { to: 'none' },
    })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '空叫醒结束')
    const end = (await h.turnEnds('team-member'))[0]
    assert.equal(endReason(end), 'blocked')
    assert.equal(h.ctx.core.turnGate.blockedTurn('team-member', end.data.turn).cause, 'nothing')
    assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [])
    assert.equal(calls(), 0)
    assert.equal(h.adapter.requests.length, 0)

    // 真输入与核心叫醒同一轮时，模型只收到真实输入。
    let realInputRequest
    h.adapter.scripts.push(function* (request) {
        realInputRequest = request.messages
        yield* textReply('收到')
    })
    agent.followup(user('仅真实输入', 'real-input'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 2, '真实输入轮结束')
    const sent = JSON.stringify(realInputRequest)
    assert.ok(sent.includes('仅真实输入'))
    assert.equal(calls(), 1)
})

test('异步准入等候期间出现工作树写入者，在登记 active 前拒绝，退出后可开轮', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('team-member')
    await h.ctx.core.sessions.assign('team-member', 'team', teamRole)
    const probe = await h.pluginContext('worktree-admission-test')
    const other = await h.pluginContext('worktree-writer-test')
    assert.equal(worktreeWriters(probe.core), worktreeWriters(other.core), '真实 Cordis 各插件共用同一个 Host 的写入者')
    const judging = Promise.withResolvers(), decide = Promise.withResolvers()
    let busy = null, executorAtAdmission, executorWhileActive
    probe.core.turnGate.register('team', {
        admit() { judging.resolve(); return decide.promise },
        beforeActive(_id, executor) { executorAtAdmission = executor; return busy },
    })
    agent.followup(user('示例输入'))
    await judging.promise
    busy = 'development_fake_worktree_writer'
    decide.resolve({ ok: true })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '工作树独占拦截')
    assert.equal(h.ctx.core.turnGate.waiting('team')[0]?.reason, busy)
    assert.equal(h.adapter.requests.length, 0)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
    busy = null
    h.adapter.scripts.push(function* () {
        executorWhileActive = h.ctx.core.turnGate.active('team')[0]?.executor
        yield* textReply('已放行')
    })
    assert.equal((await h.ctx.core.turnGate.wake('team-member')).status, 'delivered')
    await waitFor(async () => (await h.turnEnds('team-member')).length === 2, '工作树释放后开轮')
    assert.equal(h.adapter.requests.length, 1)
    assert.equal(executorAtAdmission, 'native')
    assert.equal(executorWhileActive, executorAtAdmission)
})

test('目标轮和 surface 轮免准入，但仍登记 judged:false', async t => {
    const { h, calls } = await teamHarness(t, () => ({ ok: true }))
    const observed = []
    h.adapter.scripts.push(function* () {
        observed.push(h.ctx.core.turnGate.active('team').map(row => row.judged))
        yield* textReply('goal')
    })
    await h.ctx.core.deliver('team-member', {
        key: 'goal-message', text: '目标输入', source: { kind: 'goal', goalId: 'g', intent: 'prompt' },
        speaker: { kind: 'program', plugin: 'goal' }, wake: 'steer',
    })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '目标轮结束')
    assert.equal(calls(), 0)
    assert.deepEqual(observed, [[false]])
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])

    const off = h.ctx.core.executors.register({
        id: 'surface-test', handles: selection => selection?.provider === ROUTE.provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: () => ({ scheduled: false, reason: 'test' }), usage: () => null },
        optional: { surface: { source: 'background-result' } },
    })
    try {
        h.adapter.scripts.push(function* () {
            observed.push(h.ctx.core.turnGate.active('team').map(row => row.judged))
            yield* textReply('surface')
        })
        await h.ctx.core.deliver('team-member', {
            key: 'surface-result', text: '后台结果', source: { kind: 'background-result' }, speaker: BY, wake: 'steer',
        })
        await waitFor(async () => (await h.turnEnds('team-member')).length === 2, 'surface 轮结束')
        assert.equal(calls(), 0)
        assert.deepEqual(observed, [[false], [false]])
    } finally { off() }
})

test('混合目标输入整批免判并经核心报告，surface 免判不报目标例外', async t => {
    const clock = admissionClock()
    const { h, agent, calls } = await teamHarness(t, () => ({ wait: '不应调用' }), { coreDeps: clock })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const observed = []
    h.adapter.scripts.push(function* () {
        observed.push(h.ctx.core.turnGate.active('team').map(row => row.judged))
        yield* textReply('目标混合批次')
    })
    await h.ctx.core.deliver('team-member', {
        key: 'mixed-goal', text: '目标输入', source: { kind: 'goal', goalId: 'g', intent: 'prompt' },
        speaker: BY, wake: 'none',
    })
    agent.followup(user('与目标同批的真实输入'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '目标混合轮结束')
    assert.equal(calls(), 0)
    assert.deepEqual(observed, [[false]])
    assert.ok(JSON.stringify(h.adapter.requests[0].messages).includes('与目标同批的真实输入'))
    const unjudged = reports.filter(row => row.kind === 'core/turn-gate-unjudged')
    assert.equal(unjudged.length, 1)
    assert.equal(unjudged[0].data.sessionId, 'team-member')
    assert.equal(unjudged[0].data.turn, (await h.turnEnds('team-member'))[0].data.turn)
    assert.match(unjudged[0].text, /目标.*不受准入/)

    const probe = await h.pluginContext('goal-report-surface-test')
    probe.core.executors.register({
        id: 'goal-report-surface', handles: selection => selection?.provider === ROUTE.provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: () => ({ scheduled: false, reason: 'test' }), usage: () => null },
        optional: { surface: { source: 'background-result' } },
    })
    await h.ctx.core.deliver('team-member', { key: 'report-surface', text: '后台结果', source: { kind: 'background-result' }, speaker: BY, wake: 'steer' })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 2, 'surface 轮结束')
    assert.equal(reports.filter(row => row.kind === 'core/turn-gate-unjudged').length, 1)
    assert.equal(calls(), 0)
})

test('第一步只领取叫醒而真实输入随后排队时拒绝空轮，保留 waiting 再处理真实输入', async t => {
    const realAdmission = Promise.withResolvers()
    t.after(() => realAdmission.resolve({ ok: true }))
    let admission = { wait: '稍后' }
    const { h, agent, calls } = await teamHarness(t, () => admission)
    agent.followup(user('建立等待责任'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '初次拒绝')
    await agent.whenIdle()
    agent.inbox.splice('next-turn', 0, agent.inbox.nextTurn.length, [])
    admission = realAdmission.promise
    let inserted = false
    const off = h.ctx.on('agent/pre-step', async (payload, next) => {
        if (!inserted && payload.step === 1 && payload.messages.some(message => message.source?.kind === 'turn-gate')) {
            inserted = true
            await h.ctx.core.deliver('team-member', {
                key: 'real-after-wake-claimed', text: '叫醒领取以后才进箱的真实输入', source: { kind: 'note' }, speaker: BY, wake: 'next-turn',
            })
        }
        return next()
    }, { prepend: true })
    await h.ctx.core.deliver('team-member', {
        key: 'legacy-held-wake', text: '旧排空叫醒', source: { kind: 'turn-gate', intent: 'context' },
        speaker: { kind: 'program', plugin: 'mind-framework-core' }, wake: 'steer', reply: { to: 'none' },
    })
    await waitFor(async () => calls() === 2 && (await h.turnEnds('team-member')).length >= 2, '不再叫醒也会进入真实输入的准入')
    off()
    assert.equal(inserted, true)
    const ends = await h.turnEnds('team-member')
    assert.equal(ends.length, 2, '真实输入还卡在准入，纯叫醒轮已经结束')
    const end = ends[1]
    assert.equal(endReason(end), 'blocked')
    assert.equal(h.ctx.core.turnGate.blockedTurn('team-member', end.data.turn).cause, 'nothing')
    assert.equal(h.adapter.requests.length, 0, '空领取批次没开模型请求')
    assert.equal(h.ctx.core.turnGate.waiting('team').length, 1, '纯叫醒拒绝时队列仍有输入，等待责任保留')
    realAdmission.resolve({ ok: true })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 3, '真实输入在原驱动里处理完毕')
    assert.equal(calls(), 2, '纯叫醒不调准入方，只有两个真实轮各判一次')
    assert.equal(h.adapter.requests.length, 1)
    assert.ok(JSON.stringify(h.adapter.requests[0].messages).includes('叫醒领取以后才进箱的真实输入'))
    assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [])

    await agent.whenIdle()
    admission = { wait: '样本等待' }
    agent.followup(user('第二次建立等待责任'))
    await agent.whenIdle()
    agent.inbox.splice('next-turn', 0, agent.inbox.nextTurn.length, [])
    const notice = user('样本审批变更', 'sample-approval', { kind: 'user-approval' })
    const offContext = h.ctx.on('agent/pre-step', (payload, next) => {
        if (payload.messages.some(message => message.source.kind === 'turn-gate')) {
            offContext()
            assert.equal(payload.messages.length, 1, '先只领取 W，再注入 C')
            agent.inject(notice)
        }
        return next()
    }, { prepend: true })
    t.after(offContext)
    await h.ctx.core.wake('team-member', { key: 'sample-context-after-wake', by: 'mind-framework-core' })
    await agent.whenIdle()
    assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [], 'recordNothing 直接删除等待，不经过 turnGate.wake()')
    assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [notice.id])
    assert.equal(h.adapter.requests.length, 1)
    assert.equal(calls(), 3, 'C 单独被领后不走准入')

    const keys = []
    t.after(h.ctx.on('agent/inbox/inserted', ({ message }) => { if (message.source.deliveryKey) keys.push(message.source.deliveryKey) }))
    admission = { ok: true }
    await h.ctx.core.deliver('team-member', { key: 'sample-queued-wake', text: '排队叫醒', source: { kind: 'turn-gate' }, speaker: BY, wake: 'next-turn' })
    const next = user('排在 W 后面的 P')
    agent.followup(next)
    await waitFor(() => h.adapter.requests.length === 2, '上下文放回后补叫')
    await agent.whenIdle()
    assert.equal(keys.filter(key => key.endsWith('-context')).length, 1)
    assert.equal(h.adapter.requests.length, 2, '最终只多一次模型请求')
    const mixedRequest = JSON.stringify(h.adapter.requests[1].messages)
    assert.ok(mixedRequest.includes('样本审批变更') && mixedRequest.includes('排在 W 后面的 P'), '同一次请求含 C 和 P')
    assert.deepEqual((await h.inputMessages('team-member')).slice(-2).map(message => message.id), [notice.id, next.id])

    const pending = user('样本排在审批通知后面的提问')
    const openerNotice = user('样本作为 opener 的审批通知', 'sample-approval-opener', { kind: 'user-approval' })
    const priorTurns = (await h.turnEnds('team-member')).length
    const priorKeys = keys.length
    // 若旧实现错发补叫，移除尚未处理的 P，避免红测变成无限驱动；正常路径不会触发这个护栏。
    const stopOnUnexpectedWake = h.ctx.on('agent/pre-step', (payload, resume) => {
        if (payload.messages.some(message => message.source?.deliveryKey?.endsWith('-context'))) agent.inbox.remove(pending.id)
        return resume()
    }, { prepend: true })
    t.after(stopOnUnexpectedWake)
    agent.inbox.splice('next-turn', 0, 0, [openerNotice, pending])
    await h.ctx.core.wake('team-member', { key: 'sample-approval-start', by: BY.plugin })
    await bounded(agent.whenIdle(), '审批 opener 与队尾提问分别处理')
    assert.equal(keys.slice(priorKeys).filter(key => key.endsWith('-context')).length, 0, '显式 C opener 不补叫')
    const openerTurns = (await h.turnEnds('team-member')).slice(priorTurns)
    assert.deepEqual(openerTurns.map(endReason), ['completed', 'completed'])
    assert.equal(h.adapter.requests.length, 4)
    assert.deepEqual(await Promise.all(openerTurns.map(async end => (await h.ctx.core.turnRoute('team-member', end.data.turn)).trigger)), [openerNotice.id, pending.id])
})

test('工具后续步只领取叫醒时仍继续工具结果，不按第一步空轮拒绝', async t => {
    const { h, agent, calls } = await teamHarness(t, () => ({ ok: true }))
    const fiber = await h.ctx.plugin({
        name: 'turn-gate-tool-step-test', inject: ['tools'],
        apply(probe) {
            probe.tools.register(defineTool({
                name: 'turn_gate_step_probe', description: '开发测试工具', parameters: {},
                output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
                execute: async () => {
                    await h.ctx.core.deliver('team-member', {
                        key: 'wake-in-tool-step', text: '后续步的叫醒', source: { kind: 'turn-gate', intent: 'context' },
                        speaker: { kind: 'program', plugin: 'mind-framework-core' }, wake: 'none', reply: { to: 'none' },
                    })
                    return '真实工具结果'
                },
            }))
        },
    })
    t.after(() => fiber.dispose())
    let onlyWakeInSecondStep = false
    h.ctx.on('agent/pre-step', (payload, next) => {
        if (payload.step === 2) onlyWakeInSecondStep = payload.messages.length === 1 && payload.messages[0].source?.kind === 'turn-gate'
        return next()
    }, { prepend: true })
    h.adapter.scripts.push(function* () {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'step-probe-call', name: 'turn_gate_step_probe', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }, () => textReply('工具续步完成'))
    agent.followup(user('跑工具再继续'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '工具后续步结束')
    assert.equal(onlyWakeInSecondStep, true)
    assert.equal(endReason((await h.turnEnds('team-member'))[0]), 'completed')
    assert.equal(h.adapter.requests.length, 2)
    assert.equal(calls(), 1)
    const second = JSON.stringify(h.adapter.requests[1].messages)
    assert.ok(second.includes('真实工具结果'))
    assert.ok(!second.includes('后续步的叫醒'))
})

test('排空中释放受管角色，结束通知完成退出叫醒并处理补交输入', async t => {
    const { h, agent, calls } = await teamHarness(t, () => ({ wait: '稍后' }))
    const exits = []
    h.ctx.on('agent/inbox/inserted', ({ message }) => {
        if (message.source?.kind === 'turn-gate') exits.push(message.source.deliveryKey)
    })
    await h.ctx.core.deliver('team-member', { key: 'release-during-drain', text: '释放后需要处理的输入', source: { kind: 'note' }, speaker: BY, wake: 'steer' })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '受管轮被拒绝')
    await agent.whenIdle()
    const blockedTurn = (await h.turnEnds('team-member'))[0].data.turn
    await h.ctx.core.drain.begin({ by: '测试', maxMs: 60_000 })
    assert.equal(h.ctx.core.drain.status().held, 1)
    await h.ctx.core.sessions.release('team-member', { by: BY })
    // changed 监听的对账是异步的；让它的查询和写盘都有机会完成。
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(h.ctx.core.turnGate.waiting('team').length, 1)
    assert.deepEqual(exits, [])
    await h.ctx.core.drain.end()
    await waitFor(async () => (await h.turnEnds('team-member')).length === 2, '结束通知叫醒已释放会话')
    assert.deepEqual(exits, [`turn-gate-team-member-${blockedTurn}-exit`])
    assert.equal(calls(), 1, '角色已释放，补交轮不再判准入')
    assert.equal(h.adapter.requests.length, 1)
    assert.ok(JSON.stringify(h.adapter.requests[0].messages).includes('释放后需要处理的输入'))
    assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [])

    const id = 'sample-context-drain'
    const ordinary = await h.createSession(id)
    const idle = ordinary.whenIdle.bind(ordinary)
    const firstCheck = Promise.withResolvers()
    const resumeCheck = Promise.withResolvers()
    t.after(() => resumeCheck.resolve())
    const check = t.mock.method(ordinary, 'whenIdle', () => {
        firstCheck.resolve()
        return resumeCheck.promise
    })
    const p = user('排空后补叫的样本 P')
    const c = user('排空期间保留的样本 C', 'sample-drain-c', { kind: 'user-approval' })
    const off = h.ctx.on('agent/pre-step', (payload, next) => {
        if (payload.agent === ordinary && payload.messages.some(message => message.id === c.id)) {
            off()
            ordinary.inbox.prepend('next-turn', p)
        }
        return next()
    }, { prepend: true })
    t.after(off)
    ordinary.inject(c)
    await h.ctx.core.wake(id, { key: 'sample-context-drain-start', by: BY.plugin })
    await bounded(firstCheck.promise, '补叫进入空闲等待')
    await idle()
    await h.ctx.core.drain.begin({ by: '测试', maxMs: 60_000 })
    assert.ok(ordinary.inbox.nextTurn.some(message => message.id === p.id), '无键 P 没有挪到暂存区')
    const before = exits.length
    resumeCheck.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(exits.length, before, '排空期间不投补叫')
    check.mock.restore()
    await h.ctx.core.drain.end()
    await bounded(waitFor(() => h.adapter.requests.length === 2, '排空结束后重跑补叫'), '排空补叫不能丢失')
    await idle()
    assert.equal(h.adapter.requests.length, 2)
    assert.equal(exits.slice(before).filter(key => key.endsWith('-context')).length, 1)
    assert.ok(JSON.stringify(h.adapter.requests[1].messages).includes('排空后补叫的样本 P'))
})

test('判定期间到件：wait 后按 -arrived 补叫，准入放行时两条输入都交给模型', async t => {
    let release
    let calls = 0
    const h = await makeHarness(t)
    const agent = await h.createSession('team-member')
    await h.ctx.core.sessions.assign('team-member', 'team', teamRole)
    const arrivedWakeKeys = []
    h.ctx.on('agent/inbox/inserted', ({ message }) => {
        if (message?.source?.kind === 'turn-gate') arrivedWakeKeys.push(message.source.deliveryKey)
    })
    const probe = await h.pluginContext('turn-gate-arrived-test')
    let decide = () => calls === 1 ? new Promise(resolve => { release = resolve }) : { ok: true }
    let judgedNew = 0
    probe.core.turnGate.register('team', { admit: (_id, info) => {
        calls += 1
        if (info.inputs.some(input => input.sourceKind === 'development-fake-new-input')) judgedNew += 1
        return decide()
    } })
    let arrivedRequest
    h.adapter.scripts.push(function* (request) {
        arrivedRequest = request.messages
        yield* textReply('都收到')
    })
    agent.followup(user('原始输入'))
    await waitFor(() => typeof release === 'function', '准入挂起')
    await h.ctx.core.deliver('team-member', {
        key: 'arrived-during-admit', text: '判定期间到件', source: { kind: 'note' }, speaker: BY, wake: 'steer',
    })
    release({ wait: '稍后' })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 2, '拒绝后补叫的放行轮结束')
    const sent = JSON.stringify(arrivedRequest)
    assert.ok(sent.includes('原始输入'))
    assert.ok(sent.includes('判定期间到件'))
    assert.ok(!sent.includes('控制信号'))
    assert.ok(arrivedWakeKeys.some(key => key.endsWith('-arrived')), '核心以 -arrived 键补叫')
    assert.equal(calls, 2)
    assert.equal(h.adapter.requests.length, 1)

    const idle = agent.whenIdle.bind(agent)
    await idle()
    const pauseAdmit = () => {
        const entered = Promise.withResolvers()
        const result = Promise.withResolvers()
        t.after(() => result.resolve({ wait: '样本等待' }))
        decide = () => { entered.resolve(); return result.promise }
        return { entered: entered.promise, reject: () => result.resolve({ wait: '样本等待' }) }
    }
    const keysBefore = arrivedWakeKeys.length
    const contextAdmit = pauseAdmit()
    agent.followup(user('通知到达前的输入'))
    await bounded(contextAdmit.entered, '等准入挂起')
    const notice = user('样本定时变更', 'sample-schedule', { kind: 'schedule', form: 'notice', summary: 'Updated sample schedule' })
    agent.inject(notice)
    contextAdmit.reject()
    await idle()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(arrivedWakeKeys.length, keysBefore, '准入挂起期间只到 C，不补叫')
    assert.equal(calls, 3)
    assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [notice.id])
    agent.inbox.clear()

    const staleIdle = Promise.withResolvers()
    const checking = Promise.withResolvers()
    t.after(() => staleIdle.resolve())
    let stall = true
    t.mock.method(agent, 'whenIdle', () => {
        if (!stall) return idle()
        stall = false
        checking.resolve()
        return staleIdle.promise
    })
    const older = pauseAdmit()
    agent.followup(user('先被拦的一轮'))
    await bounded(older.entered, '先一轮准入挂起')
    const later = user('后来的真实输入 P', 'sample-arrived-p', { kind: 'development-fake-new-input' })
    agent.steer(later)
    older.reject()
    await bounded(checking.promise, '先一轮到件检查卡在空闲')
    await idle()
    decide = () => ({ wait: '后一轮也拒绝' })
    await h.ctx.core.wake('team-member', { key: 'sample-new-turn', by: BY.plugin })
    await idle()
    assert.equal(judgedNew, 1, 'P 被后来的轮领走和判定')
    assert.ok(agent.inbox.nextStep.some(message => message.id === later.id))
    const waitingTurn = h.ctx.core.turnGate.waiting('team')[0].blockedTurn
    assert.equal(waitingTurn, (await h.turnEnds('team-member')).at(-1).data.turn)
    staleIdle.resolve()
    await new Promise(resolve => setImmediate(resolve))
    decide = () => ({ ok: true })
    assert.equal((await h.ctx.core.turnGate.wake('team-member')).status, 'delivered')
    await idle()
    assert.equal(judgedNew, 2, 'P 只在后一轮拒绝和正式放行时各判一次')
    assert.deepEqual(arrivedWakeKeys.slice(keysBefore), ['sample-new-turn', `turn-gate-team-member-${waitingTurn}`])
    assert.equal(h.adapter.requests.length, 2)
    assert.equal((await h.inputMessages('team-member')).filter(message => message.id === later.id).length, 1)
})

test('判定中留箱取消由上游放回原输入，不建 waiting', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 8 条：官方宿主留箱取消不放回已领走的输入')
    let release
    const { h, agent } = await teamHarness(t, () => new Promise(resolve => { release = resolve }))
    const original = user('取消输入', 'cancel-input')
    agent.inbox.splice('next-turn', 0, 0, [original])
    // AgentLoop 自身持有取消信号；保留收件箱状态，只停止本轮。
    const later = user('start-cancel')
    agent.followup(later)
    await waitFor(() => typeof release === 'function', '准入挂起')
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [later.id])
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [original.id, later.id], '取消返回前开轮者已回到队首')
    release({ wait: '迟到拒绝' })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '取消轮结束')
    assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [])
    assert.equal(h.ctx.core.turnGate.blockedTurn('team-member', 1), null)
    assert.equal(h.adapter.requests.length, 0)
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [original.id, later.id], '迟到的准入结果没有再动收件箱')

    const samples = []
    for (const mode of ['unavailable', 'cancel', 'empty', 'replaced']) {
        const id = `sample-context-${mode}`
        const ordinary = await h.createSession(id)
        const c = user('样本审批变更', `sample-c-${mode}`, { kind: 'user-approval' })
        const p = user('放回后才补叫的样本 P', `sample-p-${mode}`)
        const off = h.ctx.on('agent/pre-step', (payload, next) => {
            if (payload.agent === ordinary && payload.messages.some(message => message.id === c.id)) {
                off()
                ordinary.inbox.prepend('next-turn', p)
            }
            return next()
        }, { prepend: true })
        t.after(off)
        const attempted = Promise.withResolvers()
        const wakes = []
        const steer = ordinary.steer.bind(ordinary)
        t.mock.method(ordinary, 'steer', message => {
            if (!message.source.deliveryKey?.endsWith('-context')) return steer(message)
            wakes.push(message)
            attempted.resolve()
            if (mode === 'unavailable') throw new Error('样本不收消息')
            if (mode === 'empty') ordinary.inbox.remove(p.id)
            return steer(message)
        })
        const reports = []
        const reported = Promise.withResolvers()
        t.after(h.ctx.core.onReport(entry => {
            if (entry.kind !== 'core/turn-gate-context-wake-failed' || entry.sessionId !== id) return
            reports.push(entry)
            reported.resolve()
        }))
        const idle = ordinary.whenIdle.bind(ordinary)
        const checking = Promise.withResolvers()
        const resumeCheck = Promise.withResolvers()
        t.after(() => resumeCheck.resolve())
        if (mode === 'replaced') t.mock.method(ordinary, 'whenIdle', () => { checking.resolve(); return resumeCheck.promise })
        const blocked = h.ctx.storageDomain.get('mind_framework_core_turn_gate').table('blocked')
        const put = blocked.put.bind(blocked)
        const entered = Promise.withResolvers()
        const resume = Promise.withResolvers()
        t.after(() => resume.resolve())
        const mock = mode === 'cancel' && t.mock.method(blocked, 'put', async (key, row) => {
            if (row.sessionId === id && row.cause === 'nothing') {
                entered.resolve()
                await resume.promise
            }
            return put(key, row)
        })
        ordinary.inject(c)
        await h.ctx.core.wake(id, { key: `sample-start-${mode}`, by: mode === 'cancel' ? 'mind-framework-core' : BY.plugin })
        if (mode === 'cancel') {
            await bounded(entered.promise, 'recordNothing 正在写盘')
            ordinary.cancel({ kind: 'user' }, { keepInbox: true })
            resume.resolve()
        } else if (mode === 'replaced') {
            await bounded(checking.promise, '旧实例正在等空闲')
            const get = h.ctx.agents.get.bind(h.ctx.agents)
            const replacement = { session: ordinary.session, steer: message => wakes.push(message) }
            const lookup = t.mock.method(h.ctx.agents, 'get', key => key === id ? replacement : get(key))
            try {
                resumeCheck.resolve()
                await bounded(reported.promise, '旧实例已离开的补叫不转投')
                assert.match(reports[0].data.reason, /预期的运行已经不在/)
            } finally { lookup.mock.restore() }
        } else await bounded(attempted.promise, '补叫已进入投递')
        await bounded(idle(), '样本会话空闲')
        if (mode === 'unavailable') await bounded(reported.promise, '投递不可用已上报')
        await new Promise(resolve => setImmediate(resolve))
        if (mock) mock.mock.restore()
        const turns = await h.turnEnds(id)
        samples.push({ mode, reports: reports.length, wakes: wakes.length, p: ordinary.inbox.nextTurn.some(message => message.id === p.id),
            lastBlocked: h.ctx.core.turnGate.blockedTurn(id, turns.at(-1).data.turn)?.cause ?? null })
    }
    assert.deepEqual(samples, [
        { mode: 'unavailable', reports: 1, wakes: 1, p: true, lastBlocked: null },
        { mode: 'cancel', reports: 0, wakes: 0, p: true, lastBlocked: 'nothing' },
        { mode: 'empty', reports: 0, wakes: 1, p: false, lastBlocked: null },
        { mode: 'replaced', reports: 1, wakes: 0, p: true, lastBlocked: null },
    ])
})

test('重启对账区分会话查不到与查询错误，并优先认内存会话', async t => {
    const h = await makeHarness(t)
    await h.createSession('live-session')
    await h.ctx.core.sessions.assign('live-session', 'team', teamRole)
    await h.ctx.core.sessions.assign('query-error-session', 'team', { ...teamRole, member: 'other-member' })
    await h.createSession('query-error-session', { release: true })
    await h.unmountCore()

    const domain = await h.ctx.storageDomain.open(turnGateDomainSpec)
    const table = domain.table('waiting')
    const waitingId = sessionId => createHash('sha256').update(`waiting\u0000${sessionId}`).digest('hex')
    const row = sessionId => ({ sessionId, role: 'team', cause: 'wait', reason: 'later', firstAt: 1, lastAt: 2, blockedTurn: 3 })
    for (const sessionId of ['live-session', 'query-error-session', 'missing-session']) await table.put(waitingId(sessionId), row(sessionId))
    await domain.close?.()

    let liveQueried = false
    t.mock.method(h.ctx.sessionQuery, 'observeSession', async sessionId => {
        const id = String(sessionId)
        if (id === 'live-session') liveQueried = true
        if (id === 'query-error-session') throw new Error('query storage unavailable')
        if (id === 'missing-session') throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        throw new Error(`unexpected observeSession: ${id}`)
    })
    await h.mountCore()

    const restored = h.ctx.storageDomain.get('mind_framework_core_turn_gate').table('waiting')
    assert.equal(liveQueried, false, '内存会话不调用 observeSession')
    assert.deepEqual(h.ctx.core.turnGate.waiting('team').map(item => item.sessionId).sort(), ['live-session', 'query-error-session'])
    assert.notEqual(restored.get(waitingId('query-error-session')), undefined, '查询出错的等待项在存储里保留')
    assert.notEqual(restored.get(waitingId('live-session')), undefined, '内存会话等待项仍在存储里')
    assert.equal(restored.get(waitingId('missing-session')), undefined, '明确查不到的会话等待项从存储删除')
    assert.ok(h.warnings.some(line => line.includes('core/turn-gate-reconcile-failed') && line.includes('query-error-session')))
})

test('混合 surface 与 user 不免准入；拒绝后额度恢复责任交给执行方', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('team-member')
    await h.ctx.core.sessions.assign('team-member', 'team', teamRole)
    let admissionCalls = 0
    const handedOver = []
    const probe = await h.pluginContext('turn-gate-boundary-test')
    probe.core.executors.register({
        id: 'surface-quota-test',
        handles: selection => selection?.provider === ROUTE.provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: () => ({ scheduled: false, reason: 'test' }), usage: () => null },
        optional: { surface: { source: 'background-result' }, quotaGate: { state: () => ({}), handedOver: sessionId => handedOver.push(sessionId) } },
    })
    probe.core.turnGate.register('team', { admit: () => { admissionCalls += 1; return { wait: '稍后' } } })

    await h.ctx.core.deliver('team-member', {
        key: 'surface-in-batch', text: 'surface 输入', source: { kind: 'background-result' }, speaker: BY, wake: 'none',
    })
    agent.followup(user('user 输入'))
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '混合来源的拒绝轮结束')
    assert.equal(admissionCalls, 1, '混合批次不能按 surface 免准入')
    assert.deepEqual(handedOver, ['team-member'], '拒绝轮把额度恢复责任交给该会话')
    assert.equal(endReason((await h.turnEnds('team-member'))[0]), 'blocked')
})

test('排空开始后拒绝的输入在会话转空闲时挪存，结束后只收到一份且 waiting 保留', async t => {
    let release
    const h = await makeHarness(t)
    const agent = await h.createSession('team-member')
    await h.ctx.core.sessions.assign('team-member', 'team', teamRole)
    const probe = await h.pluginContext('turn-gate-drain-test')
    probe.core.turnGate.register('team', { admit: () => new Promise(resolve => { release = resolve }) })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))

    await h.ctx.core.drain.begin({ by: '测试', maxMs: 60_000 })
    agent.followup(createUserMessage({
        content: [{ type: 'text', text: '判定中被拒的输入' }],
        source: { kind: 'user', deliveryKey: 'judged-input-key' },
    }))
    await waitFor(() => typeof release === 'function', '准入判定挂起')
    release({ wait: '稍后' })
    await waitFor(async () => (await h.turnEnds('team-member')).length === 1, '拒绝轮结束')
    h.ctx.emit('agent/status', { agent, status: 'idle' })
    await waitFor(() => h.ctx.core.drain.status().held === 1 && h.ctx.core.drain.status().stashing === 0, 'idle 监听将放回输入挪存并完成写入')
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0)

    const ended = await h.ctx.core.drain.end()
    assert.equal(ended.ended, true)
    await waitFor(() => [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => message.source?.deliveryKey === 'judged-input-key#moved'), '排空结束后重新投递')
    const received = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].filter(message => message.source?.deliveryKey === 'judged-input-key#moved')
    assert.equal(received.length, 1)
    assert.equal(h.ctx.core.turnGate.waiting('team')[0].sessionId, 'team-member')
    assert.equal(reports.some(entry => entry.kind === 'core/drain-stash-failed'), false)
})

// 设计覆盖 17–19：每个异步边界有独立的具名限时；先释放测试挂起点，再由真实设施卸载会话和存储。
const bounded = (promise, label) => withTimeout(promise, label)
const until = (predicate, label) => bounded(waitFor(predicate, label), label)
const ends = (h, id = 'team-member') => bounded(h.turnEnds(id), `读取 ${id} 的 turn/end`)
const coverageTest = (name, run) => test(name, { timeout: 60_000 }, t => withTimeout(run(t), name, 55_000))

async function coverageHarness(t, options = {}) {
    const releases = []
    t.after(() => { for (const release of releases) release() })
    const h = await bounded(makeHarness({
        after: cleanup => t.after(() => bounded(cleanup(), '清理真实核心、AgentLoop 和存储')),
    }, options), '装配核心覆盖测试设施')
    h.hold = () => {
        const pending = Promise.withResolvers()
        releases.push(pending.resolve)
        return pending
    }
    h.onCleanup = cleanup => releases.push(cleanup)
    return h
}

async function coverageMember(t, admit, options) {
    const h = await bounded(coverageHarness(t, options), '建立受管成员设施')
    const agent = await bounded(h.createSession('team-member'), '建立受管成员')
    await bounded(h.ctx.core.sessions.assign('team-member', 'team', teamRole), '绑定受管成员角色')
    const probe = await bounded(h.pluginContext('turn-gate-coverage-test'), '建立准入登记上下文')
    const calls = []
    probe.core.turnGate.register('team', { admit: (id, info) => { calls.push({ id, info }); return admit(id, info) } })
    return { h, agent, probe, calls }
}

for (const mode of ['另一执行方声明同来源', '只有分类来源声明', '正文和编号伪装免判来源']) {
    coverageTest(`A03 ${mode}仍受实际执行方的准入判定`, async t => {
        const { h, agent, probe, calls } = await coverageMember(t, () => ({ wait: '仍须准入' }))
        const source = 'background-result'
        const required = { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: () => ({ scheduled: false, reason: 'test' }), usage: () => null }
        probe.core.executors.register({
            id: 'actual-executor', handles: selection => selection?.provider === ROUTE.provider, required,
            optional: mode === '正文和编号伪装免判来源' ? { surface: { source } } : {},
        })
        if (mode === '另一执行方声明同来源') {
            probe.core.executors.register({ id: 'other-executor', handles: () => false, required, optional: { surface: { source } } })
        }
        if (mode === '只有分类来源声明') {
            probe.core.declareSource(source, { intent: 'context', annotate: false, speaker: BY })
        }
        assert.equal((await probe.core.executors.executorOf('team-member')).id, 'actual-executor')
        const spoof = mode === '正文和编号伪装免判来源'
        const message = createUserMessage({
            content: [{ type: 'text', text: spoof ? '[background-result] agent-sdk surface 后台取回结果' : '后台结果' }],
            source: { kind: spoof ? 'user' : source },
        })
        // 上游构造器自行分配编号；显式替换，确保伪装编号真的进入领取批次。
        const input = spoof ? { ...message, id: 'agent-sdk-background-result-surface' } : message
        let claimed
        h.ctx.on('agent/pre-step', (payload, next) => { claimed = [...payload.messages]; return next() }, { prepend: true })
        agent.followup(input)
        await until(async () => (await ends(h)).length === 1, '来源反例轮次被拒绝')
        await bounded(agent.whenIdle(), '来源反例轮次空闲')
        assert.equal(calls.length, 1, '不能借用别处声明或正文标记跳过 admit')
        assert.equal(calls[0].info.executor, 'actual-executor')
        assert.equal(calls[0].info.inputs[0].sourceKind, spoof ? 'user' : source)
        if (spoof) assert.match(String(claimed[0].id), /background-result/, '编号伪装确实到达核心入口')
        const [end] = await ends(h)
        assert.equal(endReason(end), 'blocked')
        assert.equal(h.ctx.core.turnGate.blockedTurn('team-member', end.data.turn).reason, '仍须准入')
        assert.equal(h.adapter.requests.length, 0)
        assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
    })
}

for (const heldTable of ['blocked', 'waiting']) {
    coverageTest(`A27 ${heldTable} 的 put 未完成前上游拿不到 reject 且没有 turn/end`, async t => {
        const { h, agent } = await coverageMember(t, () => ({ wait: '等两张表落盘' }))
        const domain = h.ctx.storageDomain.get('mind_framework_core_turn_gate')
        const held = h.hold()
        const entered = h.hold()
        const order = []
        const outer = []
        for (const name of ['blocked', 'waiting']) {
            const table = domain.table(name)
            const put = table.put.bind(table)
            t.mock.method(table, 'put', async (...args) => {
                if (name === heldTable) {
                    entered.resolve()
                    await held.promise
                }
                await put(...args)
                order.push(`persist:${name}`)
            })
        }
        h.ctx.on('agent/pre-step', async (_payload, next) => {
            const decision = await next()
            outer.push({ kind: decision.kind,
                blocked: [...domain.table('blocked').entries()].map(([, row]) => row),
                waiting: [...domain.table('waiting').entries()].map(([, row]) => row),
                ends: (await ends(h)).length })
            order.push(decision.kind)
            return decision
        }, { prepend: true })
        agent.followup(user(`挂住 ${heldTable} 落盘`))
        await bounded(entered.promise, `${heldTable} put 已开始但未完成`)
        await new Promise(resolve => setTimeout(resolve, 100))
        assert.deepEqual(outer, [], '挂住写盘期间外层 next 尚未拿到任何决定')
        assert.equal((await ends(h)).length, 0, '写盘尚未完成不能先结束被拒轮')
        assert.equal([...domain.table(heldTable).entries()].length, 0, '挂住的表尚未落盘')
        assert.equal(h.adapter.requests.length, 0)
        held.resolve()
        await until(async () => (await ends(h)).length === 1, '两张表落盘后拒绝轮结束')
        await bounded(agent.whenIdle(), '落盘拒绝轮空闲')
        assert.equal(outer.length, 1)
        assert.equal(outer[0].kind, 'reject')
        assert.equal(outer[0].ends, 0, '上游拿到 reject 时 turn/end 还未产生')
        const [end] = await ends(h)
        assert.equal(endReason(end), 'blocked')
        assert.equal(outer[0].blocked.length, 1)
        assert.equal(outer[0].blocked[0].turn, end.data.turn)
        assert.equal(outer[0].waiting.length, 1)
        assert.equal(outer[0].waiting[0].blockedTurn, end.data.turn)
        for (const name of ['blocked', 'waiting']) {
            assert.ok(order.indexOf(`persist:${name}`) < order.indexOf('reject'), `${name} 的真实 put 完成先于上游 reject`)
            assert.deepEqual([...domain.table(name).entries()].map(([, row]) => row), outer[0][name])
        }
    })
}

coverageTest('A24 排队预览和实际领取使用同一 Host 作者，保留原消息', async t => {
    const first = Promise.withResolvers()
    const { h, agent, calls } = await coverageMember(t, () => calls.length === 1 ? first.promise : { ok: true })
    h.onCleanup(() => first.resolve({ ok: true }))
    const rpcId = 'a24-pending-party'
    const speaker = { kind: 'party', exit: 'a24-group', name: '排队群友' }
    const pending = user('稍后才领取的群友输入', rpcId, {
        rpcId, speakerOrigin: 'host', speaker, via: { exit: 'a24-group', label: '群入口' },
    })
    let inserted = false
    h.ctx.on('agent/pre-step', (_payload, next) => {
        if (!inserted) {
            inserted = true
            agent.send(pending, 'next-turn', false)
        }
        return next()
    }, { prepend: true })
    agent.followup(user('先领取的输入', 'first-owner', { principal: { kind: 'owner' } }))
    await until(() => calls.length === 1, '第一轮准入已预览排队输入')
    assert.deepEqual(calls[0].info.inputs.map(input => input.speaker), [{ kind: 'user' }, speaker])
    const [queued] = agent.inbox.nextTurn
    assert.equal(queued.source.rpcId, rpcId)
    assert.equal(queued.source.speakerOrigin, 'host')
    assert.deepEqual(h.ctx.core.provenance.resolve(queued).speaker, speaker)
    first.resolve({ ok: true })
    await until(async () => (await ends(h)).length === 2, '排队输入随后真正被领取完成')
    await bounded(agent.whenIdle(), '排队输入完成后空闲')
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].info.inputs, [{ sourceKind: 'user', speaker }], '真正领取时仍按原 party 声明判定')
    assert.equal(h.adapter.requests.length, 2)
    const received = h.adapter.requests[1].messages.find(message => message.source?.rpcId === rpcId)
    assert.ok(received)
    assert.deepEqual(received.source.speaker, speaker)
    assert.deepEqual(h.ctx.core.provenance.resolve(queued).speaker, speaker, '领取后仍可解释原入箱消息')
})

coverageTest('准入前解释会话来信、结束通知、旧作者缓存和已登记的程序作者', async t => {
    const { h, agent, calls } = await coverageMember(t, () => ({ ok: true }))
    const parent = { kind: 'session', sessionId: 'parent-session' }
    const subagents = { kind: 'program', plugin: 'subagents' }
    const legacy = { kind: 'user' }
    agent.send(user('父会话的任务', 'parent-task', { kind: 'agent-message', form: 'relay', senderSessionId: parent.sessionId, speaker: legacy }), 'next-step', false)
    agent.send(user('子代理结束通知', 'settled', { kind: 'subagent-settled', senderSessionId: 'child-session', speaker: legacy }), 'next-step', false)
    agent.send(user('旧作者缓存', 'legacy', { speaker: legacy }), 'next-step', false)
    agent.send(user('定时提醒', 'schedule', { kind: 'schedule' }), 'next-step', false)
    agent.followup(user('Web 本人输入', 'owner', { principal: { kind: 'owner' } }))
    await until(async () => (await ends(h)).length === 1, '准入后这一轮完成')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].info.inputs.filter(input => input.sourceKind === 'user').map(input => input.speaker.kind).sort(), ['unknown', 'user'])
    const programs = Object.fromEntries(calls[0].info.inputs.filter(input => input.sourceKind !== 'user').map(input => [input.sourceKind, input.speaker]))
    assert.deepEqual(programs, { 'agent-message': parent, 'subagent-settled': subagents, schedule: { kind: 'program', plugin: 'schedule' } })
})

coverageTest('G05-17 拒绝先于里层领取待发说明，外层 next 收到 reject；放行后里层才领取', async t => {
    let verdict = { wait: '稍后再跑' }
    const { h, agent } = await bounded(coverageMember(t, () => verdict), '建立监听顺序场景')
    const notice = createUserMessage({ content: [{ type: 'text', text: '留在箱里的待发说明' }], source: { kind: 'pending-notice', speaker: BY } })
    const outer = []
    let inserted = false
    let innerCalls = 0
    let noticesTaken = 0
    h.ctx.on('agent/pre-step', async (_payload, next) => {
        innerCalls += 1
        const index = agent.inbox.nextTurn.findIndex(message => message.id === notice.id)
        const taken = index < 0 ? [] : agent.inbox.splice('next-turn', index, 1, [])
        noticesTaken += taken.length
        const decision = await bounded(next(), '里层监听继续 pre-step')
        return decision.kind === 'enter' ? { ...decision, messages: [...decision.messages, ...taken] } : decision
    })
    h.ctx.on('agent/pre-step', async (_payload, next) => {
        if (!inserted) {
            inserted = true
            // 在核心拍准入快照前入箱，第一条已被领取；说明只由里层监听领取，不触发新轮。
            agent.send(notice, 'next-turn', false)
        }
        const decision = await bounded(next(), '外层监听等待核心决定')
        outer.push(decision.kind)
        return decision
    }, { prepend: true })
    agent.followup(user('先被拒绝的原输入'))
    await until(async () => (await ends(h)).length === 1, '监听顺序场景的拒绝轮结束')
    await bounded(agent.whenIdle(), '监听顺序场景拒绝后空闲')
    assert.equal(endReason((await ends(h))[0]), 'blocked')
    assert.deepEqual(outer, ['reject'])
    assert.equal(innerCalls, 0, '核心拒绝之前没有进入里层监听')
    assert.equal(noticesTaken, 0)
    assert.ok(agent.inbox.nextTurn.some(message => message.id === notice.id), '待发说明仍在真实收件箱')
    assert.equal(h.adapter.requests.length, 0)

    verdict = { ok: true }
    assert.equal((await bounded(h.ctx.core.turnGate.wake('team-member'), '叫醒并放行监听顺序场景')).status, 'delivered')
    await until(async () => (await ends(h)).length === 2, '里层监听领取说明的放行轮结束')
    await bounded(agent.whenIdle(), '监听顺序场景放行后空闲')
    assert.deepEqual(outer, ['reject', 'enter'])
    assert.equal(innerCalls, 1, '正例证明监听确实挂在核心里层')
    assert.equal(noticesTaken, 1)
    assert.equal(h.adapter.requests.length, 1)
    assert.ok(JSON.stringify(h.adapter.requests[0].messages).includes('留在箱里的待发说明'))
})

coverageTest('G05-17 纯叫醒被核心拒绝，外层追加上下文也不开只有上下文的空轮', async t => {
    const { h, agent, calls } = await bounded(coverageMember(t, () => ({ ok: true })), '建立外层上下文场景')
    const observed = []
    let appended = 0
    let innerCalls = 0
    h.ctx.on('agent/pre-step', (_payload, next) => { innerCalls += 1; return bounded(next(), '空轮里层继续') })
    h.ctx.on('agent/pre-step', async (_payload, next) => {
        const decision = await bounded(next(), '外层等待空轮核心拒绝')
        observed.push(decision.kind)
        appended += 1
        // 外层照常补消息，但不能把 next 交回的 reject 偷换为 enter。
        return { ...decision, messages: [...(decision.messages ?? []), createUserMessage({
            content: [{ type: 'text', text: '外层追加的上下文' }], source: { kind: 'outer-context', intent: 'context', speaker: BY },
        })] }
    }, { prepend: true })
    await bounded(h.ctx.core.deliver('team-member', {
        key: 'g05-empty-wake', text: 'G05 纯叫醒控制信号', source: { kind: 'turn-gate', intent: 'context' },
        speaker: { kind: 'program', plugin: 'mind-framework-core' }, wake: 'steer', reply: { to: 'none' },
    }), '投递纯叫醒')
    await until(async () => (await ends(h)).length === 1, '外层追加上下文后的空轮结束')
    await bounded(agent.whenIdle(), '空轮结束后空闲')
    const [end] = await ends(h)
    assert.deepEqual(observed, ['reject'])
    assert.equal(appended, 1)
    assert.equal(innerCalls, 0)
    assert.equal(calls.length, 0)
    assert.equal(endReason(end), 'blocked')
    assert.equal(h.ctx.core.turnGate.blockedTurn('team-member', end.data.turn).cause, 'nothing')
    assert.equal(h.adapter.requests.length, 0)
    assert.deepEqual(await bounded(h.userMessages('team-member'), '读取空轮用户历史'), [])
})

coverageTest('G05-18 工具第二步继续同一轮，不再次判准入', async t => {
    const { h, agent, calls } = await bounded(coverageMember(t, () => ({ ok: true })), '建立第二步场景')
    h.ctx.tools.register(defineTool({
        name: 'g05_second_step', description: '开发测试：产生真实工具结果', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'G05 第二步的真实工具结果',
    }))
    h.adapter.scripts.push(function* () {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'g05-tool-call', name: 'g05_second_step', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }, function* (request) {
        assert.equal(calls.length, 1)
        assert.equal(h.ctx.core.turnGate.active('team').length, 1)
        assert.ok(JSON.stringify(request.messages).includes('G05 第二步的真实工具结果'))
        yield* textReply('第二步完成')
    })
    agent.followup(user('用工具完成第二步'))
    await until(async () => (await ends(h)).length === 1, '第二步场景结束')
    const events = await bounded(h.events('team-member'), '读取第二步场景的真实日志')
    assert.equal(endReason((await ends(h))[0]), 'completed')
    assert.deepEqual(events.filter(event => event.type === 'step/start').map(event => event.data.step), [1, 2])
    assert.equal(calls.length, 1)
    assert.equal(h.adapter.requests.length, 2)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
})

coverageTest('回答期间的外来插话在下一轮重新判准入', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主在当前轮消费尚未提交的插话')
    const { h, agent, calls } = await bounded(coverageMember(t, () => ({ ok: true })), '建立运行中 steer 场景')
    const model = h.hold()
    let entered = false
    h.adapter.scripts.push(async function* () {
        entered = true
        await bounded(model.promise, '等待运行中 steer 入箱后释放第一步模型')
        yield* textReply('第一步回复')
    }, function* (request) {
        assert.equal(calls.length, 2)
        assert.equal(h.ctx.core.turnGate.active('team').length, 1)
        assert.ok(JSON.stringify(request.messages).includes('运行中补充的 steer 输入'))
        yield* textReply('steer 已处理')
    })
    agent.followup(user('先开始这一轮'))
    await until(() => entered, '第一步模型已挂起')
    assert.equal(agent.status, 'running')
    const active = h.ctx.core.turnGate.active('team')
    agent.steer(user('运行中补充的 steer 输入'))
    assert.equal(calls.length, 1)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), active)
    model.resolve()
    await until(async () => (await ends(h)).length === 2, '回答和插话分别完成')
    await bounded(agent.whenIdle(), 'steer 场景空闲')
    const events = await bounded(h.events('team-member'), '读取 steer 场景日志')
    assert.equal(events.filter(event => event.type === 'turn/start').length, 2)
    assert.deepEqual(events.filter(event => event.type === 'step/start').map(event => event.data.step), [1, 1])
    assert.deepEqual((await ends(h)).map(endReason), ['completed', 'completed'])
    assert.equal(calls.length, 2)
    assert.equal(h.adapter.requests.length, 2)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
})

coverageTest('G05-18 两个成员同时进入第一步，挂起准入后竞争上限一，只放行一个', async t => {
    const h = await bounded(coverageHarness(t), '建立同时准入场景')
    const members = []
    for (const id of ['g05-member-a', 'g05-member-b']) {
        const agent = await bounded(h.createSession(id), `建立并发成员 ${id}`)
        await bounded(h.ctx.core.sessions.assign(id, 'team', { ...teamRole, member: id }), `绑定并发成员 ${id}`)
        members.push({ id, agent })
    }
    const admission = h.hold()
    const model = h.hold()
    const reached = []
    const calls = []
    const probe = await bounded(h.pluginContext('g05-concurrent-admission'), '建立并发准入登记上下文')
    h.ctx.on('agent/pre-step', (payload, next) => {
        reached.push({ id: String(payload.agent.session.id), step: payload.step })
        return bounded(next(), `并发成员 ${payload.agent.session.id} 等待核心决定`)
    }, { prepend: true })
    probe.core.turnGate.register('team', { admit: async id => {
        calls.push({ id, active: h.ctx.core.turnGate.active('team').map(row => row.sessionId) })
        if (calls.length === 1) await bounded(admission.promise, '挂起第一个准入，等两个成员均进入第一步')
        return h.ctx.core.turnGate.active('team').length < 1 ? { ok: true } : { wait: '同时运行上限为一' }
    } })
    h.adapter.scripts.push(async function* () {
        await bounded(model.promise, '保持放行成员运行，直到另一成员拒绝')
        yield* textReply('竞争胜出的成员完成')
    })
    members[0].agent.followup(user('并发成员 A 的输入'))
    await until(() => calls.length === 1, '首个成员挂在准入里而非模型里')
    members[1].agent.followup(user('并发成员 B 的输入'))
    await until(() => reached.length === 2, '两个成员都进入第一步，首个准入仍挂起')
    assert.deepEqual(reached, members.map(({ id }) => ({ id, step: 1 })))
    assert.ok(members.every(({ agent }) => agent.status === 'running'))
    assert.equal(calls.length, 1, '同角色第二个判定在核心队列里等待')
    assert.equal(h.adapter.requests.length, 0, '不是先跑起一个模型再发第二个')
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
    admission.resolve()
    await until(async () => (await ends(h, members[1].id)).length === 1, '同时竞争的第二成员被拒')
    await until(() => h.adapter.requests.length === 1, '同时竞争的第一成员已放行')
    assert.deepEqual(calls, [{ id: members[0].id, active: [] }, { id: members[1].id, active: [members[0].id] }])
    assert.equal(endReason((await ends(h, members[1].id))[0]), 'blocked')
    assert.deepEqual(h.ctx.core.turnGate.waiting('team').map(row => row.sessionId), [members[1].id])
    assert.deepEqual(h.ctx.core.turnGate.active('team').map(row => row.sessionId), [members[0].id])
    model.resolve()
    await until(async () => (await ends(h, members[0].id)).length === 1, '同时竞争的第一成员完成')
    assert.equal(endReason((await ends(h, members[0].id))[0]), 'completed')
    assert.equal(h.adapter.requests.length, 1)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
})

coverageTest('G05-18 CLI 成员经真实容量闸等内存三分钟始终 active，turn/end 后删除', async t => {
    const { h, agent, probe, calls } = await bounded(coverageMember(t, () => ({ ok: true })), '建立 CLI 长等场景')
    // 核心按真实登记读到 cli 归属；模型仍只用 harness 的 development_fake，不起外部进程。
    probe.core.executors.register({
        id: 'cli', handles: selection => selection?.provider === ROUTE.provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: () => ({ scheduled: false, reason: 'development_fake model' }), usage: () => null },
    })
    const clock = admissionClock()
    const startedAt = clock.now()
    const abort = new AbortController()
    const model = h.hold()
    const sleeps = []
    let freeMB = 0
    let acquired = false
    let activeAtEnd
    // 失败路径也先中止容量等待，不能留一个 sleep；之后才由 harness 卸载会话和存储。
    h.onCleanup(() => abort.abort(new Error('CLI 容量测试结束')))
    const capacity = createCapacity({
        maxProcesses: () => 1, minFreeMB: () => 1024, freeMB: () => freeMB, now: clock.now,
        sleep(ms, signal) {
            return bounded(new Promise((resolve, reject) => {
                const entry = { ms }
                const finish = error => {
                    clock.timers.clear(timer)
                    signal.removeEventListener('abort', onAbort)
                    sleeps.splice(sleeps.indexOf(entry), 1)
                    if (error) reject(error)
                    else resolve()
                }
                const onAbort = () => finish(signal.reason)
                const timer = clock.timers.set(() => finish(), ms)
                sleeps.push(entry)
                signal.addEventListener('abort', onAbort, { once: true })
            }), 'CLI 等内存的下一次轮询')
        },
    })
    h.ctx.on('session/event', (session, event) => {
        if (String(session.id) === 'team-member' && event.type === 'turn/end') activeAtEnd = h.ctx.core.turnGate.active('team')
    }, { global: true })
    h.adapter.scripts.push(async function* () {
        const release = await bounded(capacity.acquire('team-member', { signal: abort.signal }), 'CLI 真实容量闸等待内存')
        try {
            acquired = true
            await bounded(model.promise, '内存满足后保持 CLI 模型挂起到断言完成')
            yield* textReply('内存释放后完成')
        } finally { release() }
    })
    agent.followup(user('CLI 成员等待内存'))
    await until(() => sleeps.length === 1, 'CLI 已进入真实容量闸的第一次内存等待')
    assert.equal(calls[0].info.executor, 'cli')
    const active = h.ctx.core.turnGate.active('team')
    assert.equal(active.length, 1)
    assert.equal(active[0].judged, true)
    for (let poll = 1; poll <= 11; poll += 1) {
        assert.equal(sleeps[0].ms, 15_000)
        clock.advance(15_000)
        await until(() => sleeps.length === 1, `CLI 内存不足后第 ${poll} 次重新等待`)
        assert.equal(acquired, false)
        assert.equal(capacity.running(), 0, '等内存不占 CLI 进程位，但仍占核心轮次名额')
        assert.deepEqual(h.ctx.core.turnGate.active('team'), active)
        assert.equal(agent.status, 'running')
    }
    clock.advance(14_999)
    assert.equal(clock.now() - startedAt, 179_999)
    assert.equal(acquired, false)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), active)
    assert.deepEqual(await ends(h), [])
    freeMB = 4096
    clock.advance(1)
    await until(() => acquired, '假时间满三分钟后内存恢复，CLI 拿到容量')
    assert.equal(clock.now() - startedAt, 180_000)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), active)
    assert.equal(capacity.running(), 1)
    assert.equal(calls.length, 1)
    model.resolve()
    await until(async () => (await ends(h)).length === 1, 'CLI 长等后的真实轮末事件')
    await bounded(agent.whenIdle(), 'CLI 长等场景结束后空闲')
    assert.equal(endReason((await ends(h))[0]), 'completed')
    assert.deepEqual(activeAtEnd, [], '真实 turn/end 监听中已经移除 active')
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
    assert.equal(capacity.running(), 0)
    assert.equal(sleeps.length, 0)
    assert.equal(clock.pending.size, 0)
})

for (const entry of [
    { label: '群里 party', speaker: { kind: 'party', exit: 'g05-group', name: '群友甲' }, via: { exit: 'g05-group', label: 'G05 群入口' }, reply: { to: 'exit' } },
    { label: '面板本人', speaker: { kind: 'user' }, via: { exit: 'g05-panel', label: 'G05 面板入口' }, reply: { to: 'none' } },
]) coverageTest(`G05-19 ${entry.label} 经入口声明后拒绝再 wake，身份、原 trigger 和回复去向不变`, async t => {
    let verdict = { wait: '稍后' }
    const { h, agent, calls } = await bounded(coverageMember(t, () => verdict), `建立 ${entry.label} 出处往返场景`)
    const rpcId = `g05-origin-${entry.via.exit}`
    // 用入口写出的来源字段做夹具，真实核心据此生成 turn-route。
    agent.followup(createUserMessage({
        content: [{ type: 'text', text: `${entry.label} 的原始问题` }],
        source: { kind: 'user', rpcId, speakerOrigin: 'host', speaker: entry.speaker, via: entry.via, link: rpcId, reply: entry.reply },
    }))
    await until(async () => (await ends(h)).length === 1, `${entry.label} 第一次被拒绝`)
    await bounded(agent.whenIdle(), `${entry.label} 拒绝后空闲`)
    assert.equal(endReason((await ends(h))[0]), 'blocked')
    assert.equal(h.adapter.requests.length, 0)
    assert.deepEqual(calls[0].info.inputs, [{ sourceKind: 'user', speaker: entry.speaker }], '判准入之前就按入口声明盖好身份')
    const [returned] = agent.inbox.nextTurn
    assert.ok(returned)
    assert.equal(agent.inbox.nextTurn.length, 1)
    assert.deepEqual(returned.source.speaker, entry.speaker)
    assert.deepEqual(returned.source.reply, entry.reply)
    assert.deepEqual(returned.source.via, entry.via)
    const originalId = String(returned.id)
    const arrivedAt = returned.source.arrivedAt
    assert.equal(typeof arrivedAt, 'number')
    assert.deepEqual(await bounded(h.userMessages('team-member'), '读取拒绝后的用户历史'), [])
    const controls = []
    h.ctx.on('agent/inbox/inserted', ({ message }) => {
        if (message.source?.kind === 'turn-gate') controls.push(message)
    })
    verdict = { ok: true }
    const wake = await bounded(h.ctx.core.turnGate.wake('team-member'), `${entry.label} 被拒后从核心 wake`)
    assert.equal(wake.status, 'delivered')
    await until(async () => (await ends(h)).length === 2, `${entry.label} 原输入被重新处理`)
    await bounded(agent.whenIdle(), `${entry.label} 恢复后空闲`)
    const [, end] = await ends(h)
    assert.equal(endReason(end), 'completed')
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].info.inputs, [{ sourceKind: 'user', speaker: entry.speaker }])
    assert.equal(h.adapter.requests.length, 1)
    const requestInput = h.adapter.requests[0].messages.find(message => String(message.id) === originalId)
    assert.ok(requestInput, '模型拿到的是原输入的真实编号')
    assert.deepEqual(requestInput.source.speaker, entry.speaker)
    assert.deepEqual(requestInput.source.reply, entry.reply)
    assert.equal(requestInput.source.arrivedAt, arrivedAt)
    assert.equal(await bounded(h.ctx.sessions.flush(agent.session), '持久化恢复轮的消息和真实回复路由'), true)
    assert.deepEqual(await bounded(h.ctx.core.turnRoute('team-member', end.data.turn), '读取核心持久的真实回复路由'), {
        turn: end.data.turn, trigger: originalId, route: entry.reply,
    })
    const history = await bounded(h.userMessages('team-member'), '读取恢复后持久的用户消息')
    const originals = history.filter(message => String(message.id) === originalId)
    assert.equal(originals.length, 1, '原输入只记进历史一次')
    const [input] = originals
    assert.deepEqual(input.source.speaker, entry.speaker)
    assert.deepEqual(input.source.reply, entry.reply)
    assert.deepEqual(input.source.via, entry.via)
    assert.equal(input.source.rpcId, rpcId)
    assert.equal(input.source.link, rpcId)
    assert.equal(input.source.arrivedAt, arrivedAt)
    assert.equal(controls.length, 1, '确实有真实核心叫醒消息进过收件箱')
    assert.equal(history.some(message => message.source?.kind === 'turn-gate' || message.id === controls[0].id), false, '控制消息不写 user/message')
    assert.equal(h.adapter.requests[0].messages.some(message => message.source?.kind === 'turn-gate' || message.id === controls[0].id), false, '控制消息不进模型')
    const events = await bounded(h.events('team-member'), '读取恢复轮完整历史')
    assert.ok(events.some(event => event.type === 'assistant/message'), '原输入确实产生了模型回复')
    assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [])
})


test('准入按原归属放回延期输入，消费叫醒并交接额度恢复责任', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主没有回答边界的延期批次')
    let allow = true
    const { h, agent } = await teamHarness(t, () => allow ? { ok: true } : { wait: '样本并发已满' }, { controller: true })
    const id = String(agent.session.id)
    const probe = await h.pluginContext('development-fake-quota-owner')
    const handovers = []
    probe.core.executors.register({
        id: 'development-fake-quota', handles: selection => selection.provider === ROUTE.provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: () => ({ scheduled: false }), usage: () => null },
        optional: { quotaGate: { state: () => 'ok', handedOver: sessionId => handovers.push(sessionId) } },
    })
    const question = user('延期的样本问题')
    const context = user('延期的样本背景', 'context', { kind: 'development-fake-context', intent: 'context' })
    const nextStep = user('首步随领的样本')
    const claims = []
    const wakes = []
    const initialArrival = new Map()
    probe.on('agent/pre-step', async (payload, next) => {
        if (payload.agent !== agent || payload.opener !== question.id) return next()
        claims.push(payload.messages.filter(message => message.source?.kind !== 'turn-gate').map(message => message.id))
        wakes.push(payload.messages.filter(message => message.source?.kind === 'turn-gate').map(message => message.id))
        if (claims.length !== 1) return next()
        // 布置已延期待领的起点，让新旧对照都在下一次真实闸门判定中领到叫醒。
        payload.restoreClaim()
        return { kind: 'reject' }
    }, { prepend: true })
    // 对照旧产品时也用真实上游产生延期，让差异落在准入放回而不是夹具。
    const seed = h.ctx.on('agent/answer-boundary', ({ agent: subject }, next) => next() ?? (subject === agent ? { keep: [] } : undefined), { prepend: true })
    h.adapter.scripts.push(function* () {
        agent.inject(context)
        agent.steer(question)
        for (const message of [context, question]) initialArrival.set(message.id, h.ctx.core.arrivedAt(id, message))
        allow = false
        yield* textReply('先回答当前问题')
    })
    try {
        agent.followup(user('首次样本问题'))
        await withTimeout(agent.whenIdle(), '延期问题回箱待领')
    } finally { seed() }
    assert.equal(endReason((await h.turnEnds(id)).at(-1)), 'blocked')
    agent.inject(nextStep)
    initialArrival.set(nextStep.id, h.ctx.core.arrivedAt(id, nextStep))
    const wake = await h.ctx.core.wake(id, { key: 'sample-wake', by: 'mind-framework-core' })
    assert.equal(wake.status, 'delivered')
    await withTimeout(agent.whenIdle(), '含叫醒的批次被挡回')
    assert.deepEqual((await h.turnEnds(id)).map(endReason), ['completed', 'blocked', 'blocked'])
    assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [nextStep.id])
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [question.id, context.id])
    for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
        assert.ok(Number.isFinite(message.source.arrivedAt))
        assert.equal(message.source.arrivedAt, initialArrival.get(message.id))
    }
    assert.deepEqual(wakes[1], [wake.messageId])
    assert.deepEqual(handovers, [id])
    assert.equal(h.adapter.requests.length, 1)
    allow = true
    assert.equal((await h.ctx.core.turnGate.wake(id)).status, 'delivered')
    await withTimeout(agent.whenIdle(), '放行后仍按相同批次领取')
    assert.deepEqual(claims, [[context.id, question.id], [nextStep.id, context.id, question.id], [nextStep.id, context.id, question.id]])
    assert.equal(h.adapter.requests.length, 2)
    const completed = (await h.turnEnds(id)).at(-1)
    assert.equal((await h.ctx.core.turnRoute(id, completed.data.turn)).trigger, question.id)
})


test('官方首步保留空 retry 作为物理 opener，不放回也不误走随步输入的去向', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('compat-retry')
    h.ctx.on('agent/pre-step', (payload, next) => {
        delete payload.restoreClaim
        delete payload.opener
        return next()
    }, { prepend: true })
    const retry = createUserMessage({ content: [], source: { kind: 'retry', rpcId: 'continue-demo' } })
    agent.inject(user('随步上下文', 'context-first', { kind: 'tmux-context', reply: { to: 'none' } }))
    agent.followup(retry)
    await agent.whenIdle()
    const [end] = await h.turnEnds('compat-retry')
    assert.equal(endReason(end), 'completed')
    assert.deepEqual(agent.inbox.nextTurn, [])
    assert.deepEqual(await h.ctx.core.turnRoute('compat-retry', end.data.turn), { turn: end.data.turn, trigger: retry.id, route: { to: 'origin' } })
})

test('官方准入拒绝把已领输入按物理队列放回', async t => {
    const { h, agent } = await teamHarness(t, () => ({ wait: 'development_fake 暂缓' }))
    const restored = []
    h.ctx.on('agent/pre-step', async (payload, next) => {
        delete payload.restoreClaim
        delete payload.opener
        // 现役 inbox 不允许手工写回仍属 claim 的 ID；此处只模拟官方 splice 出口。
        const splice = t.mock.method(agent.inbox, 'splice', (queue, at, count, messages) => {
            restored.push({ queue, at, count, ids: messages.map(message => message.id) })
        })
        try { return await next() } finally { splice.mock.restore() }
    }, { prepend: true })
    const context = user('随步上下文', 'context-first', { kind: 'tmux-context' })
    const panel = user('走面板', 'owned-panel', { reply: { to: 'none' } })
    agent.inject(context)
    agent.followup(panel)
    await agent.whenIdle()
    assert.deepEqual(restored, [
        { queue: 'next-turn', at: 0, count: 0, ids: [panel.id] },
        { queue: 'next-step', at: 0, count: 0, ids: [context.id] },
    ])
    assert.equal(endReason((await h.turnEnds('team-member'))[0]), 'blocked')
})


coverageTest('CLI 轮前槽满按箱位刷盘后排队，Team 放行计数留到恢复轮', async t => {
    const h = await coverageHarness(t, { controller: true })
    const id = 'cli-team-member'
    const agent = await h.createSession(id)
    await h.ctx.core.sessions.assign(id, 'team', teamRole)
    const probe = await h.pluginContext('development-fake-cli-slot-owner')
    let room = false
    let allow = true
    let admitted = 0
    const trace = []
    probe.core.turnGate.register('team', {
        admit: () => { trace.push('admit'); return allow ? { ok: true } : { wait: 'development_fake Team 暂缓' } },
        admitted: () => { admitted += 1 },
    })
    probe.core.executors.register({
        id: 'development_fake-cli', handles: selection => selection.provider === ROUTE.provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: () => ({ scheduled: false }), usage: () => null },
        optional: {
            quotaGate: { state: () => 'ok', handedOver: sessionId => trace.push(['handover', sessionId]) },
            slotGate: {
                acquire(sessionId, { turn, bypassSlots, signal }) {
                    trace.push(['acquire', sessionId, turn, bypassSlots, signal instanceof AbortSignal])
                    return room ? { ok: true } : { ok: false, reason: 'slot' }
                },
                enqueue: (sessionId, { reason, agent: owner }) => trace.push(['enqueue', sessionId, reason, owner === agent]),
            },
        },
    })
    const person = user('原开轮消息', 'opener', { reply: { to: 'none' } })
    const context = user('随步背景', 'context', { kind: 'tmux-context' })
    const arrival = new Map()
    h.ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
        if (subject === agent && !arrival.has(message.id)) arrival.set(message.id, h.ctx.core.arrivedAt(id, message))
    })
    const flush = h.ctx.sessions.flush.bind(h.ctx.sessions)
    const flushing = h.hold()
    const flushMock = t.mock.method(h.ctx.sessions, 'flush', async session => {
        if (session !== agent.session) return flush(session)
        trace.push('flushing')
        await flushing.promise
        const result = await flush(session)
        trace.push(['flushed', result])
        return result
    })
    agent.inject(context)
    agent.followup(person)
    await until(() => trace.includes('flushing'), '槽满回箱后开始刷盘')
    assert.deepEqual(trace, ['admit', ['acquire', id, 1, false, true], 'flushing'])
    assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [context.id])
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [person.id])
    for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
        assert.ok(Number.isFinite(arrival.get(message.id)))
        assert.equal(message.source.arrivedAt, arrival.get(message.id))
    }
    flushing.resolve()
    await bounded(agent.whenIdle(), 'CLI 排队拒绝轮退出')
    flushMock.mock.restore()
    assert.deepEqual(trace.slice(3), [['flushed', true], ['enqueue', id, 'slot', true], ['handover', id]])
    assert.equal(endReason((await ends(h, id))[0]), 'blocked')
    assert.equal(h.adapter.requests.length, 0)
    assert.equal(admitted, 0)
    assert.deepEqual(h.ctx.core.turnGate.active('team'), [])
    assert.deepEqual(h.ctx.core.turnGate.waiting('team'), [])
    assert.equal(h.ctx.storageDomain.get(turnsDomainSpec.name).table('failures').get(recordId('failure', id, 1)), undefined)
    assert.equal(h.ctx.core.pending(id, 'turn-failed:1'), false)

    room = true
    allow = false
    assert.equal((await h.ctx.core.wake(id, { key: 'development-fake-cli-admission-denied', by: 'development-fake-cli' })).status, 'delivered')
    await bounded(agent.whenIdle(), 'Team 准入拒绝轮退出')
    assert.deepEqual(trace.filter(entry => Array.isArray(entry) && entry[0] === 'acquire'), [['acquire', id, 1, false, true]])
    assert.equal(admitted, 0)

    allow = true
    assert.equal((await h.ctx.core.wake(id, { key: 'development-fake-cli-slot-ready', by: 'development-fake-cli' })).status, 'delivered')
    await bounded(agent.whenIdle(), 'CLI 槽位恢复轮完成')
    assert.deepEqual((await ends(h, id)).map(endReason), ['blocked', 'blocked', 'completed'])
    assert.equal(admitted, 1)
    assert.equal(h.adapter.requests.length, 1)
    assert.deepEqual(await h.ctx.core.turnRoute(id, 3), { turn: 3, trigger: person.id, route: { to: 'none' } })
})

test('CLI 中枢跳过共享槽位，刷盘未确认时不排队，后继拒绝时归还轮槽', async t => {
    const h = await makeHarness(t)
    const id = 'cli-hub'
    const agent = await h.createSession(id)
    await h.ctx.core.sessions.setHub(id, { by: BY })
    const probe = await h.pluginContext('development-fake-cli-hub-slot-owner')
    const trace = []
    probe.core.executors.register({
        id: 'development_fake-cli', handles: selection => selection.provider === ROUTE.provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: () => ({ scheduled: false }), usage: () => null },
        optional: {
            quotaGate: { state: () => 'ok', handedOver: () => trace.push('handover') },
            slotGate: {
                acquire(sessionId, { turn, bypassSlots }) {
                    trace.push(['acquire', sessionId, turn, bypassSlots])
                    return turn === 1 ? { ok: false, reason: 'memory' } : { ok: true }
                },
                enqueue: () => trace.push('enqueue'),
                releaseTurn: (sessionId, turn) => trace.push(['release', sessionId, turn]),
            },
        },
    })
    probe.on('agent/pre-step', () => { trace.push('downstream'); return { kind: 'reject' } })
    const flush = t.mock.method(h.ctx.sessions, 'flush', async () => false)
    const input = user('中枢开轮输入')
    agent.followup(input)
    await bounded(agent.whenIdle(), '未确认刷盘的轮结束')
    flush.mock.restore()
    assert.equal(endReason((await ends(h, id))[0]), 'error')
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [input.id])
    assert.deepEqual(trace, [['acquire', id, 1, true]])

    assert.equal((await h.ctx.core.wake(id, { key: 'development-fake-cli-memory-ready', by: 'development-fake-cli' })).status, 'delivered')
    await bounded(agent.whenIdle(), '下游拒绝的轮结束')
    assert.equal(endReason((await ends(h, id))[1]), 'blocked')
    assert.deepEqual(trace.slice(1), [['acquire', id, 2, true], 'downstream', ['release', id, 2]])
})

test('官方纯控制叫醒拒绝后，空闲时补叫后来排入的真实输入', async t => {
    const h = await makeHarness(t)
    const id = 'compat-recheck'
    const agent = await h.createSession(id)
    const panel = user('面板补到的原件', 'panel-later', { reply: { to: 'none' } })
    h.ctx.on('agent/pre-step', (payload, next) => {
        delete payload.restoreClaim
        delete payload.opener
        if (payload.turn === 1) agent.send(panel, 'next-turn', false)
        return next()
    }, { prepend: true })
    await h.ctx.core.wake(id, { key: 'compat-control', by: 'mind-framework-turn-gate-context' })
    await waitFor(async () => (await h.turnEnds(id)).length === 2, '真实输入补叫完成')
    const [empty, completed] = await h.turnEnds(id)
    assert.equal(endReason(empty), 'blocked')
    assert.equal(endReason(completed), 'completed')
    assert.deepEqual(await h.ctx.core.turnRoute(id, completed.data.turn), { turn: completed.data.turn, trigger: panel.id, route: { to: 'none' } })
    assert.equal(h.adapter.requests.length, 1)
})
