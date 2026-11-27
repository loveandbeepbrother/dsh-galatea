/** development_fake 执行方；真实核心设置、项目归属和轮末提醒。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import * as ContextModule from '../context/index.js'
import { SessionId, createUserMessage, makeHarness, waitFor } from './harness.mjs'

import { settingsCall } from './context-settings-helper.mjs'
const NAME = 'context.fallbackCompactAt'
const mutate = (h, scope, id, name, value) => settingsCall(h, { action: value === undefined ? 'clear' : 'set', scope, id, name, ...value === undefined ? {} : { value } })

async function setup(t, config = { remindFromRoles: { hub: 300_000 } }) {
    const h = await makeHarness(t, { controller: true })
    const projectPath = join(h.workDirectory, 'development-fake-project')
    await mkdir(projectPath, { recursive: true })
    const project = await h.ctx.workspaceRegistry.create(projectPath, '测试项目')
    const fiber = await h.ctx.plugin(ContextModule, config)
    t.after(() => fiber.dispose())
    const a = await h.createSession('a', { cwd: projectPath })
    const b = await h.createSession('b', { cwd: projectPath })
    await project.attachSession(SessionId('a'))
    await project.attachSession(SessionId('b'))
    return { h, project, fiber, a, b }
}

test('epoch 信号不依赖提醒和 tokens，每会话首次只记基线，同一次变化只交一次', async t => {
    const { h, a, b } = await setup(t, { remindFrom: 0 })
    let epoch = null
    const native = await h.ctx.core.executors.executorOf('a')
    native.required.usage = () => ({ tokens: null, window: null, epoch })
    const signals = []
    t.mock.method(h.ctx.core, 'conversationStarted', async id => { signals.push(id) })
    const end = async agent => {
        const id = String(agent.session.id)
        const before = (await h.turnEnds(id)).length
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'development_fake epoch 检查' }], source: { kind: 'user' } }))
        await waitFor(async () => (await h.turnEnds(id)).length === before + 1 && agent.status === 'idle', '轮末检查')
        await new Promise(resolve => setTimeout(resolve, 30))
    }
    await end(a)
    epoch = 0
    await end(a)
    await end(b)
    assert.deepEqual(signals, [], 'null 不记基线，首次有效 epoch 不发')
    epoch = 1
    await end(a)
    await end(a)
    await end(b)
    assert.deepEqual(signals.sort(), ['a', 'b'])
    await end(a)
    assert.equal(signals.length, 2)
    epoch = 2
    await end(a)
    assert.deepEqual(signals, ['a', 'b', 'a'])
})

for (const source of ['default', 'role']) {
    test(`profile ${source} 零提醒线不提醒，零兜底线不调 set，正整数覆盖仍生效`, async t => {
        const config = { remindFrom: source === 'default' ? 0 : 500_000, remindFromRoles: { hub: 0 }, fallbackCompactAt: 0 }
        const { h, a } = await setup(t, config)
        if (source === 'role') await h.ctx.core.sessions.setHub('a', { by: { kind: 'program', plugin: 'development_fake' } })
        assert.deepEqual(await h.ctx.core.settings.resolve('a', 'context.remindFrom'), { value: 0, source })
        const calls = []
        const probe = await h.pluginContext('development-fake-zero-threshold')
        probe.core.executors.provideNative({
            newConversation: () => ({ scheduled: false }),
            usage: () => ({ tokens: 900_000, window: 1_000_000, epoch: 0 }),
            fallbackThreshold: { set: (tokens, sessionId) => { calls.push([sessionId, tokens]) } },
        })
        await h.ctx.context.usage('a')
        assert.deepEqual(calls, [], '解析出 profile 的 0 时不调用 fallbackThreshold.set')
        const turn = async () => {
            const before = (await h.turnEnds('a')).length
            a.followup(createUserMessage({ content: [{ type: 'text', text: '检查 profile 零值' }], source: { kind: 'user' } }))
            await waitFor(async () => (await h.turnEnds('a')).length === before + 1, '轮末')
            await new Promise(resolve => setTimeout(resolve, 30))
        }
        await turn()
        assert.equal(h.ctx.core.pending('a', ContextModule.USAGE_REMINDER_KEY), false, 'profile 的 0 仍是不提醒')
        await mutate(h, 'session', 'a', 'context.remindFrom', 100_000)
        await mutate(h, 'session', 'a', NAME, 240_000)
        await waitFor(() => calls.length === 1, '正整数覆盖设线')
        assert.deepEqual(calls, [['a', 240_000]])
        await turn()
        assert.equal(h.ctx.core.pending('a', ContextModule.USAGE_REMINDER_KEY), true, '会话正整数覆盖 profile 的 0')
    })
}

test('登记两条线：四级提醒继承、正整数校验、生效说明、卸载撤销且覆盖保留', async t => {
    const { h, project, fiber } = await setup(t)
    const { settings } = h.ctx.core
    const remind = 'context.remindFrom'
    assert.deepEqual(await settings.resolve('a', remind), { value: 500_000, source: 'default' })
    await h.ctx.core.sessions.setHub('a', { by: { kind: 'program', plugin: 'development_fake' } })
    assert.deepEqual(await settings.resolve('a', remind), { value: 300_000, source: 'role' })
    await mutate(h, 'project', String(project.id), remind, 200_000)
    assert.deepEqual(await settings.resolve('a', remind), { value: 200_000, source: 'project' })
    await mutate(h, 'session', 'a', remind, 100_000)
    assert.deepEqual(await settings.resolve('a', remind), { value: 100_000, source: 'session' })
    assert.deepEqual(await settings.resolve('a', NAME), { value: 680_000, source: 'default' })
    for (const name of [remind, NAME]) {
        for (const value of [0, -1, 1.5, '300000', null]) {
            await assert.rejects(mutate(h, 'session', 'a', name, value), /正整数/)
            await assert.rejects(mutate(h, 'project', String(project.id), name, value), /正整数/)
        }
    }
    const shown = await settingsCall(h, { action: 'show', scope: 'session', id: 'a' })
    assert.match(shown.items.find(item => item.name === remind).effect, /下一次轮末/)
    const effect = shown.items.find(item => item.name === NAME).effect
    assert.match(effect, /原生.*下一次压力检查/)
    assert.match(effect, /Agent SDK.*下一次.*query.*已开着的不变/)
    assert.match(effect, /CLI.*不生效/)
    await fiber.dispose()
    await assert.rejects(settings.resolve('a', remind), /没有登记/)
    const again = await h.ctx.plugin(ContextModule, {})
    t.after(() => again.dispose())
    assert.deepEqual(await settings.resolve('a', remind), { value: 100_000, source: 'session' })
})

test('会话提醒线变更后下一次轮末现取，不等重新加载模块', async t => {
    const { h, a } = await setup(t)
    // development_fake 用量；真实轮末事件和附提醒路径。
    const native = await h.ctx.core.executors.executorOf('a')
    native.required.usage = () => ({ tokens: 150_000, window: 1_000_000, epoch: 0 })
    const turn = async text => {
        const before = (await h.turnEnds('a')).length
        a.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        await waitFor(async () => (await h.turnEnds('a')).length === before + 1, '轮末')
        await new Promise(resolve => setTimeout(resolve, 30))
    }
    await turn('未过默认线')
    assert.equal(h.ctx.core.pending('a', ContextModule.USAGE_REMINDER_KEY), false)
    await mutate(h, 'session', 'a', 'context.remindFrom', 100_000)
    await turn('按新线提醒')
    assert.equal(h.ctx.core.pending('a', ContextModule.USAGE_REMINDER_KEY), true, '下一次轮末按会话新线提醒')
})

test('共用能力也按会话设：项目变更只更新已加载的项目会话，覆盖及清除重新解析', async t => {
    const { h, project } = await setup(t)
    const calls = []
    const probe = await h.pluginContext('development-fake-threshold')
    probe.core.executors.provideNative({
        newConversation: () => ({ scheduled: false }), usage: () => null,
        fallbackThreshold: { set: (tokens, sessionId) => { calls.push([sessionId, tokens]) } },
    })
    await h.ctx.context.usage('a')
    await h.ctx.context.usage('b')
    assert.deepEqual(calls, [['a', 680_000], ['b', 680_000]], '共用的能力必须分别给两个会话设线')
    await mutate(h, 'session', 'a', NAME, 120_000)
    await waitFor(() => calls.some(([id, tokens]) => id === 'a' && tokens === 120_000), '会话变更')
    calls.length = 0
    await h.createSession('other')
    await h.createSession('cold', { cwd: project.path, release: true })
    await project.attachSession(SessionId('cold'))
    calls.length = 0
    await mutate(h, 'project', String(project.id), NAME, 240_000)
    await waitFor(() => calls.length === 2, '项目更新两条已加载会话')
    assert.deepEqual(calls.sort(), [['a', 120_000], ['b', 240_000]])
    calls.length = 0
    await mutate(h, 'session', 'a', NAME, undefined)
    await waitFor(() => calls.length === 1, '清除回到项目')
    assert.deepEqual(calls, [['a', 240_000]])
})

test('兜底线失败报告，成功前不记已设，下次加载同一会话重试', async t => {
    const { h } = await setup(t)
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    let count = 0
    const probe = await h.pluginContext('development-fake-failed-threshold')
    probe.core.executors.provideNative({
        newConversation: () => ({ scheduled: false }), usage: () => null,
        fallbackThreshold: { set: () => { count++; if (count === 1) throw new Error('development_fake 设置失败') } },
    })
    await h.ctx.context.usage('a')
    assert.equal(count, 1)
    assert.equal(reports.filter(item => item.kind === 'context/fallback-threshold-failed').length, 1)
    // 模拟同一个已加载 Agent 再次收到加载事件，不创建第二份能力。
    await h.ctx.parallel('agent/created', { agent: h.ctx.agents.get(SessionId('a')) })
    await waitFor(() => count === 2, '下一次加载重试')
    await h.ctx.context.usage('a')
    assert.equal(count, 2, '成功后才去重')
})
