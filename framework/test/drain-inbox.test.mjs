import test from 'node:test'
import assert from 'node:assert/strict'

import { createUserMessage, hostRestoresClaims, makeHarness, waitFor, withTimeout } from './harness.mjs'
import { queued, restartFixture } from './turn-gate-restart-harness.mjs'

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

function jobsNotice(content) {
    return createUserMessage({ content, source: { kind: 'tool-jobs', form: 'notice' } })
}

function completion(output) {
    return jobsNotice([{ type: 'text', text: `Job succeeded\n${output}` }])
}

function heldRows(h) {
    return [...h.ctx.storageDomain.get('mind_framework_drain').table('held').entries()].map(([, row]) => row)
}

/**
 * 等到条件成立：只靠 setImmediate 让出（setTimeout 可能被假计时器换掉），按真实时间限 5 秒。
 * 挪存要真写存储域，落盘的回调要等真实的 I/O，按让出次数限会在慢的机器上提前放弃。
 */
async function flushUntil(predicate, label, limitMs = 5000) {
    const deadline = performance.now() + limitMs
    while (performance.now() < deadline) {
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

    const busy = t.mock.getter(agent, 'status', () => 'running')
    agent.inbox.splice('next-turn', Infinity, 0, [keyed('A')])
    agent.inbox.splice('next-step', Infinity, 0, [keyed('B')])
    busy.mock.restore()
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

test('排空撤标保留作业消息编号，job_output 仍能撤回对应通知', async t => {
    const h = await makeHarness(t)
    const id = 'job-owner'
    const agent = await h.createSession(id)
    const first = completion('development_fake output for job 1')
    const second = completion('development_fake output for job 2')
    // 模拟 tool-jobs 的 pending。读取可撤回通知，user/message 消费则清账。
    const pending = new Map([['job-1', first], ['job-2', second]])
    t.after(h.ctx.on('session/event', (session, event) => {
        if (session.id !== id || event.type !== 'user/message' || event.data.source.kind !== 'tool-jobs') return
        for (const [jobId, notice] of pending) {
            if (notice.id === event.data.id) pending.delete(jobId)
        }
    }, { global: true }))
    function jobOutput(jobId) {
        const notice = pending.get(jobId)
        if (notice === undefined) return []
        pending.delete(jobId)
        assert.equal(agent.inbox.remove(notice.id), true, '按 pending 中的原编号撤回通知')
        return notice.content
    }
    agent.inject(first)
    agent.inject(second)
    assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [first.id, second.id])

    assert.equal((await h.ctx.core.drain.begin(drainOptions)).moved, 2)
    assert.deepEqual(agent.inbox.nextStep, [])
    assert.equal(h.ctx.core.drain.hasPendingHeld(id), true)
    assert.equal((await h.ctx.core.drain.end()).replayed, 2)
    assert.deepEqual(agent.inbox.nextStep.map(message => [message.id, message.content]), [
        [first.id, first.content], [second.id, second.content],
    ])

    assert.deepEqual(jobOutput('job-1'), first.content)
    assert.deepEqual(jobOutput('job-1'), [], '内联输出已读')
    agent.followup(createUserMessage({
        content: [{ type: 'text', text: '查看作业结果' }], source: { kind: 'user' },
    }))
    await withTimeout(agent.whenIdle(), '消费第二条作业通知')
    assert.deepEqual([...pending], [])
    assert.deepEqual((await h.inputMessages(id)).filter(message => message.source.kind === 'tool-jobs')
        .map(message => [message.id, message.content]), [[second.id, second.content]])
    assert.deepEqual(queued(agent).filter(message => message.source.kind === 'tool-jobs'), [])
})

test('静默作业跨 Host 重启保留叫醒原意，长退避期间后来的叫醒不升级它，再排空仍只补交一份', async t => {
    const fixture = await restartFixture(t)
    const id = 'job-owner'
    const notice = completion('development_fake persisted inline output')
    let now = Date.now()
    const timers = new Set()
    const coreDeps = {
        now: () => now,
        timers: {
            set(run, delay) {
                const task = { run, at: now + delay }
                timers.add(task)
                return task
            },
            clear(task) { timers.delete(task) },
        },
    }
    function advance(ms) {
        now += ms
        for (const task of [...timers]) {
            if (task.at <= now && timers.delete(task)) task.run()
        }
    }

    const first = await fixture.open({ coreDeps })
    const before = await first.h.createSession(id)
    before.inject(notice)
    const key = `drain-unkeyed:${notice.id}`
    const assertSilent = row => {
        assert.equal(row.message.wake, 'none')
        assert.equal(row.message.source.deliveryWake, 'none')
        assert.equal(row.message.id, notice.id)
    }
    assert.equal((await first.h.ctx.core.drain.begin(drainOptions)).moved, 1)
    assert.deepEqual(queued(before), [])
    assertSilent(heldRows(first.h)[0])
    assert.equal((await deliver(first.h, id, 'later-wake', 'now')).status, 'held')
    await first.close()

    const { h } = await fixture.open({ core: false, coreDeps })
    const { agent } = await h.ctx.sessionController.resolveAgent(id)
    assert.ok(agent, '重启后恢复原会话')
    const inject = agent.inject.bind(agent)
    let available = false
    t.mock.method(agent, 'inject', message => {
        if (message.id === notice.id && !available) throw new Error('development_fake 暂时无法入箱')
        return inject(message)
    })
    await h.mountCore()
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry), { takes: [] })
    const noticeRow = () => heldRows(h).find(row => row.key === key)
    await flushUntil(() => noticeRow()?.attempts === 1, '重启第一次补交失败')
    assertSilent(noticeRow())
    advance(60_000)
    await flushUntil(() => noticeRow()?.attempts === 2, '第二档退避')
    advance(5 * 60_000)
    await flushUntil(async () => {
        const laterDelivered = (await h.inputMessages(id)).some(message => message.source.deliveryKey === 'later-wake')
        return noticeRow()?.attempts === 3 && heldRows(h).length === 1 && laterDelivered && agent.status === 'idle'
    }, '长退避放行同会话的后来叫醒')
    assertSilent(noticeRow())
    assert.deepEqual(queued(agent), [])

    available = true
    advance(15 * 60_000)
    await flushUntil(() => h.ctx.core.drain.status().phase === 'idle' && agent.inbox.nextStep.length === 1,
        '启动补交按原意静默入箱')
    const assertReplay = deliveryKey => {
        const [restored] = agent.inbox.nextStep
        assert.equal(restored.id, notice.id)
        assert.deepEqual(restored.content, notice.content)
        assert.equal(restored.source.deliveryWake, 'none')
        assert.equal(restored.source.deliveryKey, deliveryKey)
        assert.deepEqual(restored.source.speaker, { kind: 'program', plugin: 'tool-jobs' })
        assert.equal(restored.source.annotation, undefined)
        assert.equal(queued(agent).length, 1)
        assert.equal(h.adapter.requests.length, 1, '只有后来显式叫醒的消息开轮')
        assert.equal(h.ctx.core.drain.hasPendingHeld(id), false)
    }
    assertReplay(key)
    assert.equal((await h.ctx.core.drain.begin(drainOptions)).moved, 1)
    assert.deepEqual(queued(agent), [])
    const [secondHold] = heldRows(h)
    assert.equal(secondHold.key, `${key}#moved`)
    assertSilent(secondHold)
    assert.equal((await h.ctx.core.drain.end()).replayed, 1)
    assertReplay(secondHold.key)
    assert.deepEqual(heldRows(h), [])
    assert.ok(reports.some(entry => entry.kind === 'core/drain-replay-delayed'))
    assert.equal(reports.some(entry => entry.kind === 'core/speaker-missing'), false)
})

test('主动 followup 保留唤醒，静默 nextStep 先补回，准入拒回后再次挪存仍会唤醒', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('官方宿主 agent/inbox/spliced 不带 placement.wakeup')
    const h = await makeHarness(t)
    const id = 'job-owner'
    const agent = await h.createSession(id)
    await h.ctx.core.sessions.assign(id, 'team', { team: 'job-team', member: 'member', by: BY })
    const probe = await h.pluginContext('drain-tool-jobs-test')
    let allow = false
    probe.core.turnGate.register('team', { admit: () => allow ? { ok: true } : { wait: 'development_fake 暂缓' } })
    const active = completion('development_fake active result')
    const silent = completion('development_fake quiet result')
    agent.followup(active)
    await withTimeout(agent.whenIdle(), '主动通知被拒回')
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [active.id])
    agent.inject(silent)

    assert.equal((await h.ctx.core.drain.begin(drainOptions)).moved, 2)
    const rows = [...heldRows(h)].sort((a, b) => a.order - b.order)
    assert.deepEqual(rows.map(row => [row.message.id, row.message.wake, row.message.source.deliveryWake]),
        [[silent.id, 'none', 'none'], [active.id, 'now', 'now']])
    assert.equal((await h.ctx.core.drain.end()).replayed, 2)
    await withTimeout(agent.whenIdle(), '第一次补交唤醒后被准入拒回')
    const movedKeys = rows.map(row => row.key)
    const inserted = (await h.events(id)).flatMap(event => {
        if (event.type !== 'agent/inbox/spliced') return []
        return event.data.inserted.flatMap((message, index) => (
            movedKeys.includes(message.source.deliveryKey)
                ? [[message.source.deliveryKey, event.data.placement?.[index]?.wakeup]]
                : []
        ))
    })
    assert.deepEqual(inserted.slice(0, 2), [[movedKeys[0], false], [movedKeys[1], true]],
        '按补交顺序检查上游入箱记录的 wakeup')
    assert.equal(h.adapter.requests.length, 0)
    assert.deepEqual(queued(agent).map(message => message.id).sort(), [silent.id, active.id].sort())

    assert.equal((await h.ctx.core.drain.begin(drainOptions)).moved, 2)
    const activeRow = heldRows(h).find(row => row.message.id === active.id)
    assert.equal(activeRow.key, `${movedKeys[1]}#moved`)
    assert.equal(activeRow.message.wake, 'now')
    assert.equal(activeRow.message.source.deliveryWake, 'now')
    allow = true
    assert.equal((await h.ctx.core.drain.end()).replayed, 2)
    await withTimeout(agent.whenIdle(), '第二次补交在准入恢复后主动开轮')
    assert.equal(h.adapter.requests.length, 1)
    assert.deepEqual((await h.inputMessages(id)).filter(message => message.source.kind === 'tool-jobs')
        .map(message => message.id).sort(), [silent.id, active.id].sort())
    assert.deepEqual(queued(agent), [])
})

test('回答边界留在 nextTurn 的静默作业仍按上游 wakeup=false 补回', async t => {
    if (!await hostRestoresClaims(t)) return t.skip('官方宿主 agent/inbox/spliced 不带 placement.wakeup')
    const h = await makeHarness(t)
    const agent = await h.createSession('job-owner')
    const notice = completion('development_fake deferred quiet result')
    // 直接构造上游回答边界等价的队列位置和静默唤醒记录。
    agent.send(notice, 'next-turn', false)
    assert.deepEqual(agent.inbox.nextTurn.map(message => message.id), [notice.id])
    assert.equal((await h.ctx.core.drain.begin(drainOptions)).moved, 1)
    const [row] = heldRows(h)
    assert.equal(row.message.wake, 'none')
    assert.equal(row.message.source.deliveryWake, 'none')
    assert.equal((await h.ctx.core.drain.end()).replayed, 1)
    assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [notice.id])
    assert.equal(h.adapter.requests.length, 0)
})

test('值班停用和原会话暂不可用时，作业通知继续留给原值班会话', async t => {
    const fixture = await restartFixture(t)
    const first = await fixture.open({ core: false })
    const id = 'session-assistant-duty'
    first.h.coreConfig.duty = { enabled: true }
    await first.h.mountCore()
    await first.h.createSession('hub-session')
    const duty = await first.h.createSession(id)
    await first.h.ctx.core.sessions.setHub('hub-session', { by: BY })
    await first.h.ctx.core.sessions.setDuty(id, { by: BY })
    const notice = completion('development_fake duty result')
    duty.inject(notice)
    assert.equal((await first.h.ctx.core.drain.begin(drainOptions)).moved, 1)
    assert.equal(heldRows(first.h)[0].to, id)
    assert.deepEqual(queued(duty), [])
    await first.close()

    // 重启停用值班，并让原会话第一次恢复失败。中枢可用且不得收走结果。
    const { h } = await fixture.open({ core: false })
    h.coreConfig.duty = { enabled: false }
    const { agent: hub } = await h.ctx.sessionController.resolveAgent('hub-session')
    assert.ok(hub)
    const resolve = h.ctx.sessionController.resolveAgent.bind(h.ctx.sessionController)
    let available = false
    t.mock.method(h.ctx.sessionController, 'resolveAgent', async sessionId => {
        if (sessionId === id && !available) throw new Error('development_fake 原值班暂不可用')
        return resolve(sessionId)
    })
    // 按测试推进的时钟判断退避到期。
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    await h.mountCore()
    assert.equal(h.ctx.core.sessions.isStoredDuty(id), true)
    assert.equal(h.ctx.core.dutyEnabled, false)
    await flushUntil(() => heldRows(h)[0]?.attempts === 1, '原会话恢复失败后仍保留作业')
    assert.deepEqual(queued(hub).filter(message => message.source.kind === 'tool-jobs'), [])
    assert.equal(heldRows(h)[0].to, id)
    available = true
    t.mock.timers.tick(60_000)
    await flushUntil(() => h.ctx.core.drain.status().phase === 'idle', '重试恢复原值班会话')
    const restored = h.ctx.agents.get(id)
    assert.ok(restored)
    assert.deepEqual(queued(restored).map(message => [message.id, message.content]), [[notice.id, notice.content]])
    assert.deepEqual(queued(hub).filter(message => message.source.kind === 'tool-jobs'), [])
    assert.equal((await h.inputMessages('hub-session')).some(message => message.source.kind === 'tool-jobs'), false)
    assert.equal(heldRows(h).length, 0)
})

test('排空初扫之后静默入箱的作业通知当场挪存，查忙所用的会话状态为空闲', async t => {
    const h = await makeHarness(t)
    const id = 'job-owner'
    const agent = await h.createSession(id)
    const statuses = []
    t.after(h.ctx.on('agent/status', ({ agent: subject, status }) => {
        if (subject === agent) statuses.push(status)
    }))
    assert.equal((await h.ctx.core.drain.begin(drainOptions)).moved, 0)
    const notice = completion('development_fake late quiet result')
    agent.inject(notice)
    await waitFor(() => h.ctx.core.drain.status().held === 1 && h.ctx.core.drain.status().stashing === 0,
        '入箱监听挪存，不经过会话状态切换')
    const status = h.ctx.core.drain.status()
    assert.equal(agent.status, 'idle')
    assert.deepEqual(statuses, [])
    assert.deepEqual(queued(agent), [])
    assert.deepEqual(status.unsafe, [])
    assert.deepEqual(h.ctx.core.drain.unkeyedLeft(), [])
    assert.equal(h.ctx.core.drain.hasPendingHeld(id), true)
    const activity = await h.ctx.core.executors.activity(id)
    assert.notEqual(activity?.busy, true)
    assert.equal(activity?.background ?? 0, 0)
    assert.equal(heldRows(h)[0].message.id, notice.id)
})

test('无文字的作业图片可挪存并按原编号补回', async t => {
    const h = await makeHarness(t, { controller: true })
    const agent = await h.createSession('job-owner')
    const content = await h.ctx.attachments.admitPromptContent([{
        type: 'image',
        mediaType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC',
    }])
    const notice = jobsNotice(content)
    agent.inject(notice)
    assert.equal((await h.ctx.core.drain.begin(drainOptions)).moved, 1)
    assert.deepEqual(queued(agent), [])
    assert.deepEqual(h.ctx.core.drain.unkeyedLeft(), [])
    assert.equal((await h.ctx.core.drain.end()).replayed, 1)
    assert.deepEqual(agent.inbox.nextStep.map(message => [message.id, message.content]), [[notice.id, content]])
})

test('按来源排空：五类参考通知放行、同类带键消息挪存、其余无键条目保留证据并报告', async t => {
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry), { takes: [] })
    const agent = await h.createSession('main')
    const discardable = [
        { kind: 'agent-instructions' }, { kind: 'working-directory' }, { kind: 'user-approval' },
        { kind: 'schedule', form: 'notice' }, { kind: 'plan-mode', form: 'notice' },
    ]
    const content = [{ type: 'text', text: 'development_fake 来源通知' }]
    const discardIds = []
    for (const source of discardable) {
        const notice = createUserMessage({ source, content })
        const keyedNotice = createUserMessage({ source: { ...source, deliveryKey: source.kind }, content })
        assert.equal(h.ctx.core.drain.discardable(notice), true, source.kind)
        assert.equal(h.ctx.core.drain.discardable(keyedNotice), false, source.kind)
        discardIds.push(notice.id)
        agent.inject(notice)
        agent.inject(keyedNotice)
    }
    const retained = [
        createUserMessage({ source: { kind: 'schedule' }, content }),
        createUserMessage({ source: { kind: 'plan-mode' }, content }),
        createUserMessage({ source: { kind: 'ptc-mode', form: 'notice' }, content }),
        createUserMessage({ source: { kind: 'cordis-host-runner', form: 'notice' }, content }),
        createUserMessage({ source: { kind: 'development_fake-unknown' }, content }),
        createUserMessage({ source: {}, content }),
        jobsNotice([{ type: 'text', text: ' ' }]),
        { ...completion('development_fake 缺消息编号'), id: '' },
    ]
    for (const message of retained) {
        assert.equal(h.ctx.core.drain.discardable(message), false)
        agent.inject(message)
    }

    const mark = await h.ctx.core.drain.begin(drainOptions)
    assert.equal(mark.moved, discardable.length)
    assert.deepEqual(heldRows(h).map(row => row.key).sort(), discardable.map(source => `${source.kind}#moved`).sort())
    assert.deepEqual(agent.inbox.nextStep.map(message => message.id), [...discardIds, ...retained.map(message => message.id)])
    const [evidence] = h.ctx.core.drain.unkeyedLeft()
    assert.equal(evidence.sessionId, 'main')
    assert.equal(evidence.count, retained.length)
    assert.deepEqual(evidence.messageIds, retained.map(message => message.id).filter(id => id !== ''))
    const bySource = { schedule: 1, 'plan-mode': 1, 'ptc-mode': 1, 'cordis-host-runner': 1, 'development_fake-unknown': 1, unknown: 1, 'tool-jobs': 2 }
    assert.deepEqual(evidence.bySource, bySource)
    const unkeyedReports = reports.filter(entry => entry.kind === 'core/turn-gate-drain-unkeyed')
    assert.equal(unkeyedReports.length, 1)
    assert.equal(unkeyedReports[0].sessionId, 'main')
    assert.equal(unkeyedReports[0].data.count, retained.length)
    assert.deepEqual(unkeyedReports[0].data.bySource, bySource)
})

test('带键消息和无键作业挪存失败计入 remaining，30 秒后重试并各交付一次', async t => {
    const h = await makeHarness(t, { core: false })
    const agent = await h.createSession('main')
    const message = createUserMessage({
        content: [{ type: 'text', text: '写失败后不能丢' }],
        source: { kind: 'note', deliveryKey: 'stash-retry-key' },
    })
    const notice = completion('development_fake 作业写失败后仍保留输出')
    agent.inbox.splice('next-turn', 0, 0, [message])
    agent.inject(notice)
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
    assert.deepEqual(agent.inbox.nextStep.map(item => item.id), [notice.id])
    assert.deepEqual(h.ctx.core.drain.status().unsafe.map(item => [item.sessionId, item.remaining]), [['main', 2]])
    assert.equal(h.ctx.core.drain.status().held, 0)
    await new Promise(resolve => setImmediate(resolve))

    t.mock.timers.tick(30_000)
    await flushUntil(() => h.ctx.core.drain.status().held === 2 && h.ctx.core.drain.status().stashing === 0, '30 秒重试写入排空表')
    assert.equal(agent.inbox.nextTurn.some(item => item.id === message.id), false, '重试成功后从收件箱移除')
    assert.deepEqual(agent.inbox.nextStep, [])
    assert.equal(h.ctx.core.drain.status().unsafe.length, 0)
    assert.equal([...held.entries()].length, 2)

    assert.equal((await h.ctx.core.drain.end()).ended, true)
    await flushUntil(() => agent.inbox.nextTurn.some(item => item.source.deliveryKey === 'stash-retry-key#moved'), 'end 后会话收到消息')
    const received = agent.inbox.nextTurn.filter(item => item.source.deliveryKey === 'stash-retry-key#moved')
    assert.equal(received.length, 1)
    assert.deepEqual(agent.inbox.nextStep.map(item => [item.id, item.content]), [[notice.id, notice.content]])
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

test('排空中 drain:pass 唤醒空闲会话不会误挪存，撤标后不重复跑第二轮', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('tidy')
    await h.ctx.core.drain.begin(drainOptions)
    const res = await h.ctx.core.deliver('tidy', {
        key: 'tidy-pass-once',
        text: 'development_fake 排空中放行的交接整理',
        source: { kind: 'note', intent: 'prompt' },
        speaker: BY,
        wake: 'now',
        drain: 'pass',
    })
    assert.equal(res.status, 'delivered')
    await agent.whenIdle()
    assert.equal(h.adapter.requests.length, 1, '放行消息运行一轮')
    assert.equal(heldRows(h).length, 0, '带唤醒的 drain:pass 不应被误挪存')
    assert.equal((await h.ctx.core.drain.end()).ended, true)
    await agent.whenIdle()
    assert.equal(h.adapter.requests.length, 1, '撤标后不重复执行第二轮')
    assert.equal((await h.userMessages('tidy')).filter(m => /tidy-pass-once/.test(m.source?.deliveryKey ?? '')).length, 1)
})
