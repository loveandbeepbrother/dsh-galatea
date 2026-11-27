import test from 'node:test'
import assert from 'node:assert/strict'

import { createUserMessage, makeHarness, waitFor } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })
const drainOptions = { by: '测试', maxMs: 60_000 }

async function deliver(h, id, key, wake = 'none') {
    return h.ctx.core.deliver(id, {
        key,
        text: key,
        source: { kind: 'note' },
        speaker: BY,
        wake,
    })
}

/**
 * 会话转空闲时收件箱里带键的输入：现实里来自准入拒绝放回的输入，在这里直接放进上游收件箱、
 * 再按上游的样子派发一次 agent/status 转 idle，走的是核心真实的监听和挪存。
 * 在跑的会话自己会接着消化 next-turn 的输入（上游 kick 循环），不会带着它们转空闲，所以不靠跑一轮来造。
 */
function keyed(key) {
    return createUserMessage({ content: [{ type: 'text', text: key }], source: { kind: 'note', deliveryKey: key } })
}

function becomeIdle(h, agent) {
    h.ctx.emit('agent/status', { agent, status: 'idle' })
}

/**
 * 等到条件成立：只靠 setImmediate 让出（setTimeout 可能被假计时器换掉），按真实时间限 5 秒。
 * 挪存要真写存储域，落盘的回调要等真实的 I/O，按让出次数限会在慢的机器上提前放弃。
 */
async function flushUntil(predicate, label, limitMs = 5000) {
    const deadline = Date.now() + limitMs
    while (Date.now() < deadline) {
        if (await predicate()) return
        await new Promise(resolve => setImmediate(resolve))
    }
    throw new Error(`timeout: ${label}`)
}

test('排空中先存下 N，会话之后转空闲才挪走更早的 A、B：end 后会话按 A、B、N 收到', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    await h.ctx.core.drain.begin(drainOptions)
    assert.equal((await deliver(h, 'main', 'N', 'none')).status, 'held')

    agent.inbox.splice('next-turn', Infinity, 0, [keyed('A')])
    agent.inbox.splice('next-step', Infinity, 0, [keyed('B')])
    becomeIdle(h, agent)
    await waitFor(() => h.ctx.core.drain.status().held === 3, 'A、B 已挪存且 N 在核心')

    await h.ctx.core.drain.end()
    // 补交按 (at, order)：挪存的 A、B 的 at 是 0，排在排空期间存下的 N 前面；B 和 N 都回到 next-step，先后看得出来。
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.source.deliveryKey), ['A#moved'])
    const step = agent.inbox.nextStep.map(message => message.content.map(block => block.text ?? '').join(''))
    assert.equal(step.length, 2)
    assert.ok(step[0].includes('B') && step[1].includes('N'), `next-step 的先后是 B、N：${JSON.stringify(step)}`)
    assert.equal(h.ctx.core.drain.status().held, 0)
})

test('无键条目留存来源证据并产生 core 报告', async t => {
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry), { takes: [] })
    const agent = await h.createSession('main')
    agent.inbox.append('next-turn', createUserMessage({ source: { kind: 'reminder' }, content: [{ type: 'text', text: '提醒' }] }))
    agent.inbox.append('next-step', createUserMessage({ source: {}, content: [{ type: 'text', text: '未知来源' }] }))
    // 可舍弃的定时变更通知不算进证据和报告。
    const notice = createUserMessage({ source: { kind: 'schedule', form: 'notice' }, content: [{ type: 'text', text: '定时变更' }] })
    agent.inbox.append('next-step', notice)
    assert.equal(h.ctx.core.drain.discardable(notice), true)

    const mark = await h.ctx.core.drain.begin(drainOptions)
    assert.equal(mark.moved, 0)
    const [evidence] = h.ctx.core.drain.unkeyedLeft()
    assert.equal(evidence.sessionId, 'main')
    assert.equal(evidence.count, 2)
    assert.deepEqual(evidence.bySource, { reminder: 1, unknown: 1 })
    assert.ok(reports.some(entry => entry.kind === 'core/turn-gate-drain-unkeyed' && entry.sessionId === 'main' && entry.data?.count === 2 && entry.data?.bySource?.reminder === 1 && entry.data?.bySource?.unknown === 1))
})

test('挪存写失败记 unsafe，30 秒后重试成功并在 end 后只交付一份', async t => {
    const h = await makeHarness(t, { core: false })
    const agent = await h.createSession('main')
    const message = createUserMessage({
        content: [{ type: 'text', text: '写失败后不能丢' }],
        source: { kind: 'note', deliveryKey: 'stash-retry-key' },
    })
    agent.inbox.splice('next-turn', 0, 0, [message])
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await h.mountCore()

    const held = h.ctx.storageDomain.get('mind_framework_drain').table('held')
    const originalPut = held.put.bind(held)
    let writes = 0
    t.mock.method(held, 'put', async (...args) => {
        writes += 1
        if (writes === 1) throw new Error('first held write fails')
        return originalPut(...args)
    })

    await h.ctx.core.drain.begin(drainOptions)
    assert.equal(agent.inbox.nextTurn.some(item => item.id === message.id), true, '写失败时仍留在收件箱')
    assert.deepEqual(h.ctx.core.drain.status().unsafe.map(item => item.sessionId), ['main'], '失败会话进入 unsafe 状态')
    assert.equal(h.ctx.core.drain.status().held, 0)
    await new Promise(resolve => setImmediate(resolve))

    t.mock.timers.tick(30_000)
    await flushUntil(() => h.ctx.core.drain.status().held === 1, '30 秒重试写入排空表')
    assert.equal(agent.inbox.nextTurn.some(item => item.id === message.id), false, '重试成功后从收件箱移除')
    assert.equal(h.ctx.core.drain.status().unsafe.length, 0)
    assert.equal([...held.entries()].length, 1)

    assert.equal((await h.ctx.core.drain.end()).ended, true)
    await flushUntil(() => agent.inbox.nextTurn.some(item => item.source.deliveryKey === 'stash-retry-key#moved'), 'end 后会话收到消息')
    const received = agent.inbox.nextTurn.filter(item => item.source.deliveryKey === 'stash-retry-key#moved')
    assert.equal(received.length, 1)
})

test('C30：挪存持续写失败直到到期，end 清空 unsafe 而原输入仍在收件箱', async t => {
    const h = await makeHarness(t, { core: false })
    const agent = await h.createSession('main')
    const message = keyed('stash-always-fails')
    agent.inbox.splice('next-turn', 0, 0, [message])
    const original = agent.inbox.nextTurn[0]
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await h.mountCore()
    const ended = []
    h.ctx.core.drain.onEnded(info => ended.push(info))
    const held = h.ctx.storageDomain.get('mind_framework_drain').table('held')
    let writes = 0
    t.mock.method(held, 'put', async () => {
        writes += 1
        throw new Error('held write always fails')
    })

    const mark = await h.ctx.core.drain.begin({ by: '测试', maxMs: 65_000 })
    const assertUnsafeInput = () => {
        const status = h.ctx.core.drain.status()
        assert.equal(status.phase, 'draining')
        assert.equal(status.active, true)
        assert.equal(status.stashing, 0)
        assert.equal(status.held, 0)
        assert.equal(status.unsafe.length, 1)
        assert.equal(status.unsafe[0].sessionId, 'main')
        assert.equal(status.unsafe[0].drainId, mark.drainId)
        assert.equal(status.unsafe[0].remaining, 1)
        assert.match(status.unsafe[0].reason, /held write always fails/)
        assert.deepEqual(agent.inbox.nextTurn, [message], '每次失败后原输入都未被移除或改写')
        assert.equal(agent.inbox.nextStep.length, 0)
        assert.equal([...held.entries()].length, 0)
    }
    assert.equal(mark.moved, 0)
    assert.equal(writes, 1)
    assertUnsafeInput()
    for (const expectedWrites of [2, 3]) {
        t.mock.timers.tick(30_000)
        await flushUntil(() => writes === expectedWrites && h.ctx.core.drain.status().stashing === 0, '30 秒重挪仍写失败并结算')
        assertUnsafeInput()
        assert.deepEqual(ended, [], '重试失败期间不能提前结束排空')
    }

    t.mock.timers.tick(5_000)
    await flushUntil(() => ended.length === 1, '到期自动 end 并释放屏障')
    const status = h.ctx.core.drain.status()
    assert.equal(status.phase, 'idle')
    assert.equal(status.active, false)
    assert.deepEqual(status.unsafe, [], '到期 end 清掉本次 unsafe')
    assert.equal(status.stashing, 0)
    assert.equal(status.held, 0)
    assert.equal(status.drainId, null)
    assert.deepEqual(ended, [{ reason: 'expired', replayed: 0, failed: 0, unknown: 0, waiting: 0 }])
    assert.deepEqual(agent.inbox.nextTurn, [message], '结束后原编号、键和正文仍在原收件箱')
    assert.equal(agent.inbox.nextTurn[0], original, '留下的是原箱内输入，不是补交的新副本')
    assert.equal(agent.inbox.nextStep.length, 0)
    assert.equal([...held.entries()].length, 0)
    t.mock.timers.tick(30_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(writes, 3, '结束后不再重挪')
    assert.deepEqual(agent.inbox.nextTurn, [message])
})

test('初扫与 end 交错：每条带键投递最终仍在收件箱或被补交会话', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    await deliver(h, 'main', 'race-A', 'next-turn')
    await deliver(h, 'main', 'race-B', 'none')

    const [beginResult, endResult] = await Promise.all([
        h.ctx.core.drain.begin(drainOptions),
        h.ctx.core.drain.end(),
    ])
    assert.ok(beginResult.fresh === true || beginResult.fresh === false)
    // end 在 begin 生效前被调：它记下的排空编号不是这一次，交 ended: false，不碰新排空；再调一次收掉。
    if (endResult.ended !== true) assert.equal((await h.ctx.core.drain.end()).ended, true)
    await waitFor(async () => {
        const inbox = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].filter(message => /race-[AB](?:#moved)?/.test(message.source?.deliveryKey ?? '')).length
        const events = (await h.userMessages('main')).filter(message => /race-[AB](?:#moved)?/.test(message.source?.deliveryKey ?? '')).length
        return inbox + events === 2
    }, '竞争结束后两条投递均有归宿')

    const inbox = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].filter(message => /race-[AB](?:#moved)?/.test(message.source?.deliveryKey ?? ''))
    const delivered = (await h.userMessages('main')).filter(message => /race-[AB](?:#moved)?/.test(message.source?.deliveryKey ?? ''))
    assert.equal(inbox.length + delivered.length, 2)
})

test('核心接线解析 hub：真实存储保留别名，查询与 unknown 报告定位到中枢', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('resolved-hub')
    await h.ctx.core.sessions.setHub('resolved-hub', { by: BY })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry), { takes: [] })
    await h.ctx.core.drain.begin(drainOptions)
    assert.equal((await deliver(h, 'hub', 'alias-key', 'next-turn')).status, 'held')
    const held = h.ctx.storageDomain.get('mind_framework_drain').table('held')
    const [[id, row]] = [...held.entries()]
    assert.equal(row.to, 'hub')
    assert.deepEqual(await h.ctx.core.turnGate.pendingInput('resolved-hub'), { inbox: false, held: true })
    t.mock.method(h.ctx.sessions, 'flush', async () => false)
    const ended = await h.ctx.core.drain.end()
    assert.equal(ended.unknown, 1)
    assert.equal(agent.inbox.nextTurn.filter(message => message.source.deliveryKey === 'alias-key').length, 1)
    const warning = reports.find(entry => entry.kind === 'core/drain-replay-unknown')
    assert.equal(warning.sessionId, 'resolved-hub')
    assert.equal(warning.data.subject, id)
    assert.equal(warning.data.to, 'hub')
    assert.equal(warning.data.key, 'alias-key')
    assert.match(warning.text, /resolved-hub/)
    assert.deepEqual(await h.ctx.core.turnGate.pendingInput('resolved-hub'), { inbox: true, held: false })
    assert.equal([...held.entries()].length, 0)
})
