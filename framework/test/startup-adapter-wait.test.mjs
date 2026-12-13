import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'

import { createUserMessage, makeHarness, ROUTE, waitFor, withTimeout } from './harness.mjs'

const TEMP_PARENT = tmpdir()
const BY = { kind: 'program', plugin: 'development-fake-startup-adapter-test' }
const WAKE_PLUGIN = 'mind-framework-startup-adapter'
const ID = 'development-fake-startup-adapter'
const MODEL = 'development-fake-startup-model'
const CUSTOM = 'development_fake-custom-late-provider'
const endsOf = async h => (await h.turnEnds(ID)).map(event => event.data.reason)
const inputsOf = (h, input) => h.inputMessages(ID).then(messages => messages.filter(message => message.id === input.id))

async function workspaceFixture(t) {
    const root = await mkdtemp(join(TEMP_PARENT, '.tmp-startup-adapter-wait-'))
    assert.equal(dirname(root), TEMP_PARENT)
    const cleanups = []
    t.after(async () => {
        try {
            for (const close of cleanups.reverse()) await close()
        } finally {
            await rm(root, { recursive: true, force: true, maxRetries: 3 })
        }
    })
    return {
        async open({ startup, core = true } = {}) {
            const jobs = []
            const close = async () => {
                for (const cleanup of jobs.splice(0).reverse()) await cleanup()
            }
            cleanups.push(close)
            const info = []
            const warnings = []
            const logger = {
                info: message => info.push(String(message)),
                warn: message => warnings.push(String(message)),
                debug() {},
                error: message => warnings.push(String(message)),
            }
            const h = await makeHarness({ after: cleanup => jobs.push(cleanup) }, {
                root, controller: true, core,
                coreConfig: { contentDirectory: null },
                coreDeps: { dshHome: join(root, 'home'), logger, ...startup && { startupSettled: () => startup.promise } },
            })
            return { h, close, info, warnings }
        },
    }
}

function observe(t, host, agent) {
    const { h } = host
    const reports = []
    const wakes = []
    const arrivals = new Map()
    t.after(h.ctx.core.onReport(entry => reports.push(entry), { takes: [] }))
    t.after(h.ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
        if (subject === agent && !arrivals.has(message.id)) arrivals.set(message.id, h.ctx.core.arrivedAt(ID, message))
    }))
    const steer = agent.steer.bind(agent)
    t.mock.method(agent, 'steer', message => {
        if (message.source.speaker?.plugin === WAKE_PLUGIN) wakes.push({ key: message.source.deliveryKey, status: agent.status })
        return steer(message)
    })
    return { ...host, agent, reports, wakes, arrivals }
}

async function coldSession(t, provider, role) {
    const fixture = await workspaceFixture(t)
    const startup = Promise.withResolvers()
    const host = await fixture.open({ startup })
    const { h } = host
    const agent = await h.createSession(ID)
    if (provider !== ROUTE.provider) await agent.model.select({ provider, model: MODEL })
    const admission = []
    if (role === 'hub') await h.ctx.core.sessions.setHub(ID, { by: BY })
    if (role === 'team') {
        await h.ctx.core.sessions.assign(ID, 'team', { team: 'startup-test', member: 'member', by: BY })
        const probe = await h.pluginContext('development-fake-startup-admission')
        probe.core.turnGate.register('team', {
            admit() { admission.push('admit'); return { ok: true } },
            admitted() { admission.push('admitted') },
        })
    }
    return { ...observe(t, host, agent), startup, admission }
}

function userInput(text = 'development_fake 准备开轮的消息') {
    return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

/** 仅监视首步恢复原消息后的刷盘，仍由真实会话存储执行写入。 */
function watchRequeueFlush(t, { h, agent }, input, hold) {
    const entered = Promise.withResolvers()
    const results = []
    let seen = false
    const flush = h.ctx.sessions.flush.bind(h.ctx.sessions)
    t.mock.method(h.ctx.sessions, 'flush', async session => {
        if (seen || session !== agent.session || !agent.inbox.nextTurn.some(message => message.id === input.id)) return flush(session)
        seen = true
        entered.resolve()
        await hold?.promise
        const result = await flush(session)
        results.push(result)
        return result
    })
    return { entered: entered.promise, results }
}

function assertNoFailures({ h, reports, warnings }) {
    assert.deepEqual(reports.filter(entry => entry.kind === 'turn-failed' || entry.kind === 'core/effort-apply-failed'), [])
    assert.equal(h.ctx.core.attachments(ID).some(item => item.key.startsWith('turn-failed:')), false)
    assert.doesNotMatch(warnings.join('\n'), /NO_ADAPTER|core\/effort-apply-failed/)
}

async function assertDeferred(env, input, flushed) {
    const { h, agent, arrivals, wakes } = env
    await withTimeout(agent.whenIdle(), '暂缓轮退回 idle')
    await waitFor(async () => (await endsOf(h)).length > 0, '暂缓轮结束事件')
    assert.deepEqual(flushed.results, [true], '退回原收件箱后已确认刷盘')
    assert.deepEqual(await endsOf(h), [{ kind: 'blocked' }], '未发生 NO_ADAPTER')
    const [restored] = agent.inbox.nextTurn
    assert.equal(agent.inbox.nextTurn.length, 1)
    assert.equal(restored.id, input.id)
    assert.deepEqual(restored.content, input.content)
    assert.ok(Number.isFinite(arrivals.get(input.id)))
    assert.equal(restored.source.arrivedAt, arrivals.get(input.id), '退回保留第一次到达时刻')
    assert.deepEqual(await inputsOf(h, input), [])
    assert.equal(h.adapter.requests.length, 0)
    assert.deepEqual(wakes, [])
    assertNoFailures(env)
}

async function assertCompleted(env, input, { deferred = true } = {}) {
    const { h, agent, wakes } = env
    await waitFor(async () => agent.status === 'idle' && (await endsOf(h)).some(reason => reason.kind === 'completed'), '模型完成开轮')
    await setImmediate()
    assert.deepEqual((await endsOf(h)).map(reason => reason.kind), deferred ? ['blocked', 'completed'] : ['completed'])
    assert.equal(h.adapter.requests.length, 1)
    assert.equal(h.adapter.requests[0].messages.filter(message => message.id === input.id).length, 1)
    assert.deepEqual((await inputsOf(h, input)).map(message => message.id), [input.id])
    assert.deepEqual([...agent.inbox.nextTurn, ...agent.inbox.nextStep], [])
    assert.equal(wakes.length, deferred ? 1 : 0)
    if (deferred) {
        assert.equal(wakes[0].status, 'idle')
        assert.ok(wakes[0].key)
    }
    assertNoFailures(env)
}

/** 用真实登记更新路由，只压掉本次通知，供结算路径独立验证。 */
function registerSilently(t, h, provider) {
    const events = h.ctx.events
    const dispatch = events.dispatch
    const hidden = t.mock.method(events, 'dispatch', function (type, args) {
        if (type === 'emit' && (args[0] === 'llm/adapters-updated' || args[1] === 'llm/adapters-updated')) return []
        return dispatch.call(this, type, args)
    })
    try {
        h.ctx.llm.registerAdapter([provider], h.adapter)
        assert.ok(hidden.mock.calls.some(({ arguments: [, args] }) => args.includes('llm/adapters-updated')))
    } finally {
        hidden.mock.restore()
    }
}

for (const [provider, role] of [['agent-sdk', 'hub'], ['cli-agy', 'team'], [CUSTOM, undefined]]) {
    test(`${provider} 冷启动退回输入，适配器登记后只处理一次`, async t => {
        const env = await coldSession(t, provider, role)
        const { h, agent, admission, startup, warnings } = env
        const input = userInput()
        const flushed = watchRequeueFlush(t, env, input)
        agent.followup(input)
        await assertDeferred(env, input, flushed)
        assert.deepEqual(admission, [], '暂缓在 Team 准入之前')
        assert.ok(warnings.some(line => line.includes(ID) && line.includes(provider) && line.includes('1')))

        h.ctx.llm.registerAdapter(['development_fake-unrelated-provider'], h.adapter)
        await setImmediate()
        assert.deepEqual(env.wakes, [], '不相关的登记没有唤醒原会话')
        h.ctx.llm.registerAdapter([provider], h.adapter)
        await assertCompleted(env, input)
        assert.deepEqual(admission, role === 'team' ? ['admit', 'admitted'] : [])

        startup.resolve()
        h.ctx.llm.registerAdapter(['development_fake-another-provider'], h.adapter)
        await assertCompleted(env, input)
    })
}

test('适配器就绪且没有登记通知，启动结算后自动开轮', async t => {
    const env = await coldSession(t, CUSTOM)
    const input = userInput()
    const flushed = watchRequeueFlush(t, env, input)
    env.agent.followup(input)
    await assertDeferred(env, input, flushed)

    registerSilently(t, env.h, CUSTOM)
    await setImmediate()
    assert.deepEqual(env.wakes, [])
    env.startup.resolve()
    await assertCompleted(env, input)
})

for (const ready of ['适配器登记', '启动结算']) {
    test(`退回刷盘时${ready}，刷盘确认后自动开轮`, async t => {
        const env = await coldSession(t, CUSTOM)
        const input = userInput()
        const hold = Promise.withResolvers()
        const flushed = watchRequeueFlush(t, env, input, hold)
        env.agent.followup(input)
        try {
            await withTimeout(flushed.entered, '等退回刷盘进入等待')
            if (ready === '适配器登记') env.h.ctx.llm.registerAdapter([CUSTOM], env.h.adapter)
            else {
                registerSilently(t, env.h, CUSTOM)
                env.startup.resolve()
            }
            await setImmediate()
            assert.deepEqual(flushed.results, [])
            assert.equal(env.agent.status, 'running')
            assert.equal(env.h.adapter.requests.length, 0)
            assert.deepEqual(env.wakes, [])
            assertNoFailures(env)
        } finally {
            hold.resolve()
        }
        await assertCompleted(env, input)
        assert.deepEqual(flushed.results, [true])
    })
}

test('重启排空补交期间保留等待，原会话放行后自动开轮', async t => {
    const fixture = await workspaceFixture(t)
    const first = await fixture.open()
    const before = await first.h.createSession(ID)
    await before.model.select({ provider: CUSTOM, model: MODEL })
    assert.equal(await first.h.ctx.sessions.flush(before.session), true)
    const heldKey = 'development-fake-startup-held'
    await first.h.ctx.core.drain.begin({ by: 'development_fake', maxMs: 60_000 })
    assert.equal((await first.h.ctx.core.deliver(ID, {
        key: heldKey, text: 'development_fake 补交的背景', source: { kind: 'note', intent: 'context' }, speaker: BY, wake: 'none',
    })).status, 'held')
    await first.close()

    const startup = Promise.withResolvers()
    const host = await fixture.open({ startup, core: false })
    const { h } = host
    const { agent } = await h.ctx.sessionController.resolveAgent(ID)
    assert.equal(agent.model.current().provider, CUSTOM)
    const replayEntered = Promise.withResolvers()
    const replayRelease = Promise.withResolvers()
    const flush = h.ctx.sessions.flush.bind(h.ctx.sessions)
    let paused = false
    const replayFlush = t.mock.method(h.ctx.sessions, 'flush', async session => {
        if (!paused && session === agent.session && agent.inbox.nextStep.some(message => message.source.deliveryKey === heldKey)) {
            paused = true
            replayEntered.resolve()
            await replayRelease.promise
        }
        return flush(session)
    })
    const input = userInput()
    let env
    try {
        await h.mountCore()
        env = observe(t, host, agent)
        await withTimeout(replayEntered.promise, '重启补交进入刷盘')
        assert.equal(h.ctx.core.drain.blocks(ID), true)
        const flushed = watchRequeueFlush(t, env, input)
        agent.followup(input)
        await assertDeferred(env, input, flushed)

        h.ctx.llm.registerAdapter([CUSTOM], h.adapter)
        await setImmediate()
        assert.equal(h.ctx.core.drain.blocks(ID), true)
        assert.deepEqual(env.wakes, [])
        assert.equal(h.adapter.requests.length, 0)
    } finally {
        replayRelease.resolve()
    }
    await assertCompleted(env, input)
    assert.equal(h.ctx.core.drain.blocks(ID), false)
    assert.equal((await h.inputMessages(ID)).filter(message => message.source.deliveryKey === heldKey).length, 1)
    assert.ok(replayFlush.mock.callCount() > 0)
})

test('冷启动中已登记的适配器立即开轮', async t => {
    const env = await coldSession(t, ROUTE.provider)
    const input = userInput()
    env.agent.followup(input)
    await assertCompleted(env, input, { deferred: false })
})

test('结算后仍缺适配器，原输入只产生一次 NO_ADAPTER', async t => {
    const env = await coldSession(t, CUSTOM)
    const { h, agent, startup, wakes, reports } = env
    const input = userInput()
    const flushed = watchRequeueFlush(t, env, input)
    agent.followup(input)
    await assertDeferred(env, input, flushed)

    startup.resolve()
    await waitFor(() => reports.some(entry => entry.kind === 'turn-failed' && entry.data.code === 'NO_ADAPTER'), '真实缺适配器错误')
    await withTimeout(agent.whenIdle(), '错误轮结束')
    h.ctx.llm.registerAdapter(['development_fake-unrelated-provider'], h.adapter)
    await setImmediate()
    const [blocked, failed, ...extra] = await endsOf(h)
    assert.equal(blocked.kind, 'blocked')
    assert.equal(failed.kind, 'error')
    assert.equal(failed.error.code, 'NO_ADAPTER')
    assert.deepEqual(extra, [], '失败后不重开')
    assert.equal(reports.filter(entry => entry.kind === 'turn-failed').length, 1)
    assert.equal(wakes.length, 1)
    assert.equal(h.adapter.requests.length, 0)
    assert.deepEqual([...agent.inbox.nextTurn, ...agent.inbox.nextStep], [])
})
