import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeHarness, memoryPressure, textReply, waitFor, withTimeout } from './harness.mjs'
import { ownerPromptMessage } from './helpers/prompt-message.mjs'

const by = { kind: 'program', plugin: 'development_fake-memory-guard' }
const config = { memoryGuard: { reportOnly: false } }
const continuation = /上一轮 \d\d:\d\d 因本机内存不足被停，先看工作树和看板，从断处接着做/
const textOf = message => message.content.map(block => block.text ?? '').join('')

async function startTurn(h, agent, t, onCancel = () => {}) {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(release.resolve)
    h.adapter.scripts.push(async function* ({ signal }) {
        signal.addEventListener('abort', onCancel, { once: true })
        entered.resolve()
        await release.promise
        yield* textReply('完成原轮')
    })
    agent.followup(ownerPromptMessage('处理当前工作'))
    await withTimeout(entered.promise, '原轮开轮')
    return release.resolve
}

async function project(h, id) {
    const agent = await h.createSession(id)
    await h.ctx.core.sessions.assign(id, 'worker', { label: '项目会话', by })
    return agent
}

test('只报模式把持续超线时新增的候选汇入回落报告', async t => {
    const pressure = memoryPressure()
    const h = await makeHarness(t, { coreDeps: pressure.deps })
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by })
    const notices = async () => (await h.events('main'))
        .flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
        .map(textOf).filter(text => text.startsWith('【内存守护】'))
    await pressure.tick()
    assert.equal((await notices()).length, 1)
    assert.match((await notices())[0], /项目会话：无/)

    let stopped = false
    const id = 'project-started-during-pressure'
    const agent = await project(h, id)
    const release = await startTurn(h, agent, t, () => { stopped = true })
    await pressure.tick()
    await pressure.tick()
    assert.equal((await notices()).length, 1, '超线期间名单变更不再发报告')
    assert.equal(stopped, false, '候选会话继续运行')
    pressure.free = 110
    await pressure.tick()
    const reports = await notices()
    assert.equal(reports.length, 2)
    assert.match(reports[1], /已低于 90%[\s\S]*候选名单变更[\s\S]*项目会话：[^\n]*project-started-during-pressure/)
    assert.equal(reports[1].match(/候选名单变更/g).length, 1)
    release()
    await agent.whenIdle()
})

test('只报模式回落报告保留最近十次变化并注明省略次数', async t => {
    const pressure = memoryPressure()
    const h = await makeHarness(t, { coreDeps: pressure.deps })
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by })
    let sample = 0
    const fiber = await h.ctx.plugin({
        name: 'development_fake-memory-guard-sdk',
        apply(ctx) {
            ctx.provide('agentSdkProcess', { reclaimIdle: () => [`idle-sample-${sample}-sdk`] })
        },
    })
    t.after(() => fiber.dispose())

    await pressure.tick()
    for (sample = 1; sample <= 12; sample += 1) await pressure.tick()
    pressure.free = 110
    await pressure.tick()

    const reports = (await h.events('main'))
        .flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
        .map(textOf).filter(text => text.startsWith('【内存守护】'))
    assert.equal(reports.length, 2)
    const changes = reports[1].split('\n').filter(line => line.startsWith('会收的空闲子进程'))
    assert.deepEqual(changes.map(line => Number(line.match(/idle-sample-(\d+)-sdk/)[1])),
        [3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    assert.deepEqual(reports[1].split('\n').filter(line => line.startsWith('其余')), ['其余 2 次变化略'])
})

test('98% 定向关闭等待结束时，已开新轮的会话保留 SDK 进程', async t => {
    const pressure = memoryPressure()
    const h = await makeHarness(t, { coreDeps: pressure.deps, coreConfig: config })
    const closed = []
    const fiber = await h.ctx.plugin({
        name: 'development_fake-memory-guard-sdk',
        apply(ctx) {
            ctx.provide('agentSdkProcess', {
                reclaimIdle: () => [],
                closeSession(id) { closed.push(id); return true },
            })
        },
    })
    t.after(() => fiber.dispose())
    const agent = await project(h, 'project-with-new-turn')
    const releaseOld = await startTurn(h, agent, t)
    const idle = Promise.withResolvers()
    const whenIdle = t.mock.method(agent, 'whenIdle', () => idle.promise)
    await pressure.tick()
    whenIdle.mock.restore()
    releaseOld()
    await agent.whenIdle()
    assert.equal((await h.turnEnds('project-with-new-turn')).at(-1).data.reason.kind, 'aborted')

    const releaseNew = await startTurn(h, agent, t)
    idle.resolve()
    await idle.promise
    releaseNew()
    assert.deepEqual(closed, [], '新轮进行中，SDK 进程继续运行')
    await agent.whenIdle()
    assert.equal((await h.turnEnds('project-with-new-turn')).at(-1).data.reason.kind, 'completed')
})

test('内存守护按反序逐个接上，前一个开轮并复读低于恢复线后才接下一个', async t => {
    const pressure = memoryPressure()
    const h = await makeHarness(t, { coreDeps: pressure.deps, coreConfig: config })
    const hub = await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by })
    const releaseHub = await startTurn(h, hub, t)
    const stopped = []
    const releases = new Map()
    for (const id of ['project-one', 'project-two']) {
        releases.set(id, await startTurn(h, await project(h, id), t, () => stopped.push(id)))
    }
    await pressure.tick()
    await waitFor(() => stopped.length === 1, '首个项目收到中止')
    const [first] = stopped
    releases.get(first)()
    await waitFor(async () => (await h.turnEnds(first)).at(-1)?.data.reason.kind === 'aborted', '首个项目轮中止')
    await pressure.tick()
    await waitFor(() => stopped.length === 2, '第二个项目收到中止')
    const second = stopped[1]
    releases.get(second)()
    await waitFor(async () => (await h.turnEnds(second)).at(-1)?.data.reason.kind === 'aborted', '第二个项目轮中止')

    const releaseAdmission = Promise.withResolvers()
    const reachedAdmission = Promise.withResolvers()
    t.after(releaseAdmission.resolve)
    t.after(h.ctx.on('agent/pre-step', async (payload, next) => {
        if (String(payload.agent.session.id) === second && payload.messages.some(message => continuation.test(textOf(message)))) {
            reachedAdmission.resolve()
            await releaseAdmission.promise
        }
        return next()
    }, { prepend: true }))

    await pressure.cool()
    await withTimeout(reachedAdmission.promise, '接续话开始等待准入')
    await pressure.tick()
    await pressure.tick()
    assert.equal((await h.turnEnds(first)).length, 1, '后一个仍在等前一个开轮')
    assert.equal((await h.turnEnds(second)).length, 1, '前一个仍未进模型')
    releaseAdmission.resolve()
    await waitFor(async () => (await h.turnEnds(second)).length === 2, '前一个完成接续轮')
    await pressure.tick()
    await pressure.tick(19_000)
    assert.equal((await h.turnEnds(first)).length, 1, '开轮后仍等复读')
    pressure.free = 100
    await pressure.tick(1_000)
    assert.equal((await h.turnEnds(first)).length, 1, '读数到 90% 后暂缓接下一个')
    await pressure.cool()
    await waitFor(async () => (await h.turnEnds(first)).length === 2, '重新连续五分钟后完成剩下的接续')
    assert.match(textOf((await h.inputMessages(second)).at(-1)), continuation)
    assert.match(textOf((await h.inputMessages(first)).at(-1)), continuation)
    releaseHub()
    await hub.whenIdle()
    assert.deepEqual((await h.turnEnds('main')).map(event => event.data.reason.kind), ['completed'])
    const other = await h.createSession('host-after-pressure')
    other.followup(ownerPromptMessage('Host 还能开轮'))
    await waitFor(async () => (await h.turnEnds('host-after-pressure')).at(-1)?.data.reason.kind === 'completed', 'Host 继续响应')
})

test('Host 重启后，内存守护在原会话接上已停的项目', async t => {
    const root = await mkdtemp(join(tmpdir(), 'memory-guard-restart-'))
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
    const cleanups = []
    const pressureBefore = memoryPressure()
    const before = await makeHarness({ after: cleanup => cleanups.push(cleanup) }, {
        root, controller: true, coreDeps: pressureBefore.deps, coreConfig: config,
    })
    const id = 'restart-project'
    try {
        const agent = await project(before, id)
        const release = await startTurn(before, agent, { after: cleanup => cleanups.unshift(cleanup) })
        await pressureBefore.tick()
        release()
        await waitFor(async () => (await before.turnEnds(id)).at(-1)?.data.reason.kind === 'aborted', '项目轮在重启前已停')
        assert.equal(await before.ctx.sessions.flush(agent.session), true)
    } finally {
        for (const cleanup of cleanups) await cleanup()
    }
    const pressureAfter = memoryPressure()
    const after = await makeHarness(t, { root, controller: true, coreDeps: pressureAfter.deps, coreConfig: config })
    assert.equal((await after.turnEnds(id)).length, 1)
    await pressureAfter.cool()
    await waitFor(async () => (await after.turnEnds(id)).length === 2, '重启后由守护在原会话接上')
    assert.match(textOf((await after.inputMessages(id)).at(-1)), continuation)
})

test('在途项目接续满三十分钟未开轮后，下一项接上且中枢只收到失败项', async t => {
    const reached = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(release.resolve)
    const pressure = memoryPressure()
    const h = await makeHarness(t, { coreDeps: pressure.deps, coreConfig: config })
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by })
    const next = 'project-next'
    const stalled = 'project-stalled'
    for (const id of [next, stalled]) {
        const agent = await project(h, id)
        const release = await startTurn(h, agent, t)
        await pressure.tick()
        release()
        await agent.whenIdle()
    }
    t.after(h.ctx.on('agent/pre-step', async (payload, proceed) => {
        if (String(payload.agent.session.id) === stalled && payload.messages.some(message => continuation.test(textOf(message)))) {
            reached.resolve()
            await release.promise
        }
        return proceed()
    }, { prepend: true }))

    await pressure.cool()
    await withTimeout(reached.promise, '项目接续停在首步前')
    await pressure.tick(30 * 60_000 - 15_000)
    pressure.free = 100
    await pressure.tick(60 * 60_000)
    await pressure.cool()
    await h.ctx.core.drain.begin({ by: '测试', maxMs: 60_000 })
    await pressure.tick(45_000)
    await h.ctx.core.drain.end()
    await pressure.tick()
    const nextInbox = (await h.events(next)).flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
    assert.equal(nextInbox.some(message => continuation.test(textOf(message))), false, '水位回升和排空期间不计入超时')
    assert.equal((await h.turnEnds('main')).length, 0)

    await pressure.tick()
    await pressure.tick()
    await waitFor(async () => (await h.turnEnds(next)).length === 2, '超时后接上下一项')
    await pressure.tick()
    await pressure.tick()
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '中枢收到接续失败汇总')
    const messages = (await h.inputMessages('main')).map(textOf)
    assert.equal(messages.length, 1)
    assert.match(messages[0], /project-stalled，停于 .*等待接续确认超过 30 分钟/)
    assert.doesNotMatch(messages[0], /project-next/)
})

test('真停只在自动接续结束后叫醒中枢报告接不上的活', async t => {
    const pressure = memoryPressure()
    const h = await makeHarness(t, { coreDeps: pressure.deps, coreConfig: config })
    const hub = await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by })
    const id = 'report-project'
    const release = await startTurn(h, await project(h, id), t)
    const jobId = 'development-fake-writable-job'
    let cancelled = false
    let stopped = false
    let redispatched = false
    const fiber = await h.ctx.plugin({
        name: 'development_fake-memory-delegate',
        apply(ctx) {
            ctx.provide('delegate', {
                memoryCandidates: async () => cancelled ? [] : [jobId],
                memoryTarget: async () => ({
                    jobId, mode: 'workspace-write', route: 'native', cwd: h.workDirectory,
                    provider: 'development_fake', model: 'test', task: '写入项目文件',
                }),
                async cancelForMemory() {
                    cancelled = true
                    return { cancelling: true }
                },
                memoryStopStatus: async () => stopped ? { status: 'stopped', at: pressure.deps.now() } : { status: 'stopping' },
                async resumeForMemory() { redispatched = true },
            })
        },
    })
    t.after(() => fiber.dispose())
    await pressure.tick()
    await pressure.tick()
    release()
    await waitFor(async () => (await h.turnEnds(id)).at(-1)?.data.reason.kind === 'aborted', '项目轮中止')
    assert.equal((await h.turnEnds('main')).length, 0, '真停不叫醒中枢')
    await pressure.cool()
    assert.equal((await h.turnEnds('main')).length, 0, '取消尚未完成，中枢没收到守护报告')
    stopped = true
    await pressure.tick()
    await pressure.tick()
    await waitFor(async () => (await h.turnEnds(id)).length === 2, '项目已接上')
    assert.equal((await h.turnEnds('main')).length, 0, '守护在逐个接续时没叫醒中枢')
    await pressure.tick()
    await pressure.tick()
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '中枢由汇总报告叫醒')
    await pressure.tick()
    assert.equal(redispatched, false)
    const messages = (await h.inputMessages(String(hub.session.id))).map(textOf)
    assert.equal(messages.length, 1)
    assert.match(messages[0], /development-fake-writable-job，停于 \d{4}-\d\d-\d\dT.*，可写派活/)
    assert.doesNotMatch(messages[0], /report-project/)
})
