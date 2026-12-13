/** 真实核心、入口、生命周期与请求；所有模型均 development_fake，不联网。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import * as WorkspaceController from '@deepseek-ai/dsh-api-workspace-controller'
import { makeHarness, ROUTE, SessionId, createUserMessage, textReply, waitFor } from './harness.mjs'
import { sessionsDomainSpec } from '../core/sessions.js'
import { storageKey } from '../core/settings.js'
import * as Team from '../../team/index.js'
import { settingsCall } from './context-settings-helper.mjs'
import { createNativeRoute } from '../../delegate/routes/native.js'
import * as Tasks from '../../project-tasks/index.js'
import * as Context from '../context/index.js'
import { MindCompactionEngine } from '../context/engine.js'
import * as Sdk from '../../agent-sdk/index.js'
import { AgentSdkAdapter } from '../../agent-sdk/adapter.js'

const next = (h, id) => h.ctx.core.settings.resolve(id, 'core.model.next').then(item => item.value)
const set = (h, id, name, value, scope = 'session') => settingsCall(h, { action: value === undefined ? 'clear' : 'set', scope, id, name, ...value === undefined ? {} : { value } })
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve }); return { promise, release } }
async function setup(t, options = {}) {
    const h = await makeHarness(t, { controller: true, ...options })
    h.ctx.llm.registerAdapter(['openai-codex'], h.adapter)
    h.adapter.listModels = async provider => [ROUTE.model, 'second', 'default'].map(id => ({ provider, id, name: id }))
    h.adapter.resolveModel = async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 1_000_000 }, reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } })
    return h
}
async function send(h, agent, text = 'development_fake 输入') {
    const id = String(agent.session.id)
    const before = (await h.turnEnds(id)).length
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds(id)).length > before && agent.status === 'idle', '轮末')
}
async function call(h, name, args) {
    // 设置 helper 创建的真实中枢；工具直接 execute 仍经过核心的真实授权包装。
    await settingsCall(h, { action: 'show', scope: 'session', id: 'development-fake-settings-hub' })
    return JSON.parse(await h.ctx.tools.get(name).execute(args, { agent: h.ctx.agents.get(SessionId('development-fake-settings-hub')), callId: `development_fake-${Math.random()}`, signal: new AbortController().signal }))
}
async function project(t, h, config = {}) {
    const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
    t.after(() => titles.dispose())
    const controller = await h.ctx.plugin(WorkspaceController.default ?? WorkspaceController, {})
    t.after(() => controller.dispose())
    const tasks = await h.ctx.plugin(Tasks, { reconcileDelayMs: 3_600_000, workerMemoryMB: 0, ...config })
    t.after(() => tasks.dispose())
    const directory = join(h.workDirectory, 'development_fake_project')
    await mkdir(directory)
    return call(h, 'assistant_project_create', { name: '编造项目', directory })
}

test('真实派活 native → spawn → Agent：创建方模型与 high 不被核心默认覆盖', async t => {
    const h = await setup(t, { coreConfig: { defaultModel: `${ROUTE.provider}/default` } })
    const wd = await h.pluginContext('development_fake-working-directory')
    wd.provide('workingDirectory', { ensure: async agent => agent.session.header.cwd, set: async () => h.workDirectory })
    const subagents = await h.ctx.plugin(Subagents, {})
    t.after(() => subagents.dispose())
    const spawn = await h.ctx.plugin(Spawn, {})
    t.after(() => spawn.dispose())
    let child
    const owner = await h.ctx.plugin({ name: 'development_fake-delegate-owner', inject: ['core', 'agents', 'tools'], apply(ctx) { child = ctx } })
    t.after(() => owner.dispose())
    // 与模型无关的权限服务只记录设定；子代理、Agent 和提供方请求均走正式入口。
    child.provide('permissionPresets', { set() {}, current() { return 'read-only' } })
    child.provide('approval', { setPolicy() {} })
    const route = createNativeRoute(child, { preset: 'plain-preset', allowTools: [] })
    const job = await route.start({ jobId: 'development_fake-r1', prompt: '只回好', cwd: h.workDirectory, mode: 'read-only', provider: 'openai-codex', model: 'second', label: 'development_fake', signal: new AbortController().signal, warn() {} })
    await job.done
    const request = h.adapter.requests.find(item => item.provider === 'openai-codex')
    assert.ok(request, '子会话请求仍由指定 provider 收到')
    assert.equal(request.model, 'second')
    assert.equal(request.reasoningEffort, 'high')
})

test('真实派活取消：以父会话名义打断子会话这一轮，按取消结束', async t => {
    const h = await setup(t)
    const wd = await h.pluginContext('development_fake-working-directory')
    wd.provide('workingDirectory', { ensure: async agent => agent.session.header.cwd, set: async () => h.workDirectory })
    const subagents = await h.ctx.plugin(Subagents, {})
    t.after(() => subagents.dispose())
    const spawn = await h.ctx.plugin(Spawn, {})
    t.after(() => spawn.dispose())
    let child
    const owner = await h.ctx.plugin({ name: 'development_fake-delegate-owner', inject: ['core', 'agents', 'tools'], apply(ctx) { child = ctx } })
    t.after(() => owner.dispose())
    child.provide('permissionPresets', { set() {}, current() { return 'read-only' } })
    child.provide('approval', { setPolicy() {} })
    let entered = false
    h.adapter.scripts.push(async function* (options) {
        entered = true
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
        yield* textReply('写到一半')
    })
    const controller = new AbortController()
    const route = createNativeRoute(child, { preset: 'plain-preset', allowTools: [] })
    const job = await route.start({ jobId: 'development_fake-cancel', prompt: '慢慢做', cwd: h.workDirectory, mode: 'read-only', provider: 'openai-codex', model: 'second', label: 'development_fake', signal: controller.signal, warn() {} })
    await waitFor(() => entered, '子会话的请求已开始')
    controller.abort()
    let timer
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('打断以后子会话没停')), 10000) })
    await assert.rejects(Promise.race([job.done, timeout]).finally(() => clearTimeout(timer)), { name: 'AbortError' })
})

test('正在一轮里设同执行方模型，后续工具步骤仍用旧模型，下一轮才换', async t => {
    const h = await setup(t)
    const agent = await h.createSession('development_fake-r2')
    const paused = gate()
    let entered = false
    h.ctx.tools.register({ name: 'development_fake_noop', description: 'development_fake', parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: async () => 'ok' })
    h.adapter.scripts.push(async function* () {
        entered = true
        await paused.promise
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'development_fake-call', name: 'development_fake_noop', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })
    const running = send(h, agent)
    await waitFor(() => entered, '第一步请求已开始')
    await set(h, 'development_fake-r2', 'core.model', `${ROUTE.provider}/second`)
    paused.release()
    await running
    const received = () => h.adapter.requests.filter(item => String(item.sessionId) === 'development_fake-r2')
    assert.ok(received().length >= 2, '真的执行了后续工具步骤')
    assert.ok(received().every(item => item.model === ROUTE.model), '这一轮每个请求都用旧模型')
    await send(h, agent)
    assert.equal(received().at(-1).model, 'second', JSON.stringify({ warnings: h.warnings, selection: agent.model.current(), events: await h.turnEnds('development_fake-r2') }))
    assert.equal(received().at(-1).reasoningEffort, 'high')
})

test('清项目设置撤销自己的待换目标，保留会话单设并留清除审计', async t => {
    const h = await setup(t)
    await sdk(t, h)
    const p = await project(t, h)
    const id = p.projectSession.sessionId
    const agent = h.ctx.agents.get(SessionId(id))
    await set(h, p.workspaceId, 'project-tasks.model', 'openai-codex/second', 'project')
    await waitFor(async () => await next(h, id) === 'openai-codex/second', '项目待换')
    await set(h, p.workspaceId, 'project-tasks.model', undefined, 'project')
    await waitFor(async () => await next(h, id) === null, '清除撤销待换')
    const audits = [...h.ctx.storageDomain.get(sessionsDomainSpec.name).table('setting_changes').entries()].map(([, row]) => row)
    const cancelled = audits.filter(row => row.id === id && row.name === 'core.model.next' && row.action === 'clear')
    assert.equal(cancelled.length, 1, '按来源撤销只留一条变更记录')
    assert.deepEqual({ ...cancelled[0], at: 0 }, { by: { kind: 'program', plugin: 'project-tasks-framework' }, at: 0, action: 'clear', scope: 'session', id, name: 'core.model.next', from: { value: 'openai-codex/second' }, to: null })
    await h.ctx.core.conversationStarted(id)
    assert.equal(agent.model.current().model, ROUTE.model)
    await set(h, p.workspaceId, 'project-tasks.model', 'openai-codex/second', 'project')
    await waitFor(async () => await next(h, id) === 'openai-codex/second', '再次登记')
    await set(h, id, 'core.model.next', `${ROUTE.provider}/second`)
    await set(h, p.workspaceId, 'project-tasks.model', undefined, 'project')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(await next(h, id), `${ROUTE.provider}/second`, '会话自己登记的不动')
    await set(h, p.workspaceId, 'project-tasks.model', 'openai-codex/second', 'project')
    await waitFor(async () => await next(h, id) === 'openai-codex/second', '第三次项目登记')
    await set(h, id, 'core.model', 'agent-sdk/opus')
    const row = h.ctx.storageDomain.get(sessionsDomainSpec.name).table('settings').get(storageKey('session', id))
    assert.equal(row['core.model.nextSource'], undefined, '会话跨执行方单设也清掉旧项目来源')
    await set(h, p.workspaceId, 'project-tasks.model', undefined, 'project')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(await next(h, id), 'agent-sdk/opus', '清项目设置不撤销会话自己选的跨执行方目标')
})

test('项目和长期会话均改名，按创建时角色标签登记待换；无法识别明确报告', async t => {
    const h = await setup(t)
    const p = await project(t, h)
    const id = p.projectSession.sessionId
    await h.ctx.workspaceRegistry.get(p.workspaceId).setTitle('项目已改名')
    await h.ctx.sessionController.rename({ sessionId: SessionId(id), title: '会话任意改名' })
    await set(h, p.workspaceId, 'project-tasks.model', 'openai-codex/second', 'project')
    await waitFor(async () => await next(h, id) === 'openai-codex/second', '改名后仍登记')
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    await h.ctx.core.sessions.release(id, { by: { kind: 'program', plugin: 'development_fake' } })
    await set(h, p.workspaceId, 'project-tasks.model', `${ROUTE.provider}/second`, 'project')
    await waitFor(() => reports.some(item => item.kind === 'project-tasks/project-session-unidentified'), '认不出明确报告')
})

async function sdk(t, h) {
    const sdkPath = join(h.root, 'development_fake-review-sdk.mjs')
    const seen = []
    seen.messages = []
    const key = `__development_fake_review_${Math.random().toString(36).slice(2)}`
    globalThis[key] = seen
    t.after(() => { delete globalThis[key] })
    await writeFile(sdkPath, `export async function* query({ prompt, options }) {
        globalThis[${JSON.stringify(key)}].push(options.settings.autoCompactWindow)
        for await (const message of prompt) {
            globalThis[${JSON.stringify(key)}].messages.push(message)
            yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: 'development_fake 好了' }], usage: { input_tokens: 1, output_tokens: 1 } } }
            yield { type: 'result', subtype: 'success', is_error: false, result: 'development_fake 好了', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }
            return
        }
    }`)
    let adapter
    const original = AgentSdkAdapter.prototype.setFallbackThreshold
    t.mock.method(AgentSdkAdapter.prototype, 'setFallbackThreshold', function (...args) { adapter = this; return original.apply(this, args) })
    const executor = await h.ctx.plugin(Sdk.default ?? Sdk, { sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => executor.dispose())
    return { seen, adapter: () => adapter }
}

test('原生与 SDK 会话卸载释放线、恢复再设；SDK query 关闭保留线', async t => {
    const h = await setup(t, { tokenMeter: true })
    const s = await sdk(t, h)
    const engine = await h.ctx.plugin(MindCompactionEngine, {})
    t.after(() => engine.dispose())
    const context = await h.ctx.plugin(Context, { fallbackCompactAt: 123_456, remindFrom: 0 })
    t.after(() => context.dispose())
    for (const provider of [ROUTE.provider, 'agent-sdk']) {
        const id = `development_fake-r5-${provider}`
        const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' }, agentOptions: { provider, model: provider === 'agent-sdk' ? 'opus' : ROUTE.model }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
        const lines = () => provider === 'agent-sdk' ? s.adapter()?.fallbackWindows : h.ctx.compaction.fallbacks
        await h.ctx.context.usage(id)
        assert.equal(lines().get(id), 123_456)
        if (provider === 'agent-sdk') {
            await send(h, handle.agent)
            await waitFor(() => !s.adapter().live.has(id), 'development_fake query 自行关闭')
            assert.equal(lines().get(id), 123_456, 'query 关闭不释放会话配置')
        }
        await h.ctx.sessions.flush(handle.agent.session)
        await handle.dispose()
        assert.equal(lines().has(id), false, 'Agent 生命周期结束释放')
        const restored = await h.ctx.sessionController.resolveAgent(SessionId(id))
        assert.ok(restored.agent)
        await h.ctx.context.usage(id)
        assert.equal(lines().get(id), 123_456, '恢复由上下文模块再设')
    }
})

test('项目 SDK 长期会话交接中并发输入：兑现项目模型后原生请求才开始', async t => {
    const h = await setup(t, { tokenMeter: true })
    const s = await sdk(t, h)
    const engine = await h.ctx.plugin(MindCompactionEngine, {})
    t.after(() => engine.dispose())
    const context = await h.ctx.plugin(Context, { remindFrom: 0 })
    t.after(() => context.dispose())
    const p = await project(t, h, { defaultModel: 'agent-sdk/opus' })
    const id = p.projectSession.sessionId
    const agent = h.ctx.agents.get(SessionId(id))
    await send(h, agent)
    assert.equal(s.seen.length, 1, JSON.stringify(await h.turnEnds(id)))
    await set(h, p.workspaceId, 'project-tasks.model', 'openai-codex/second', 'project')
    await waitFor(async () => await next(h, id) === 'openai-codex/second', '项目长期会话已待换')
    const task = await call(h, 'assistant_task_dispatch', { workspaceId: p.workspaceId, title: '编造任务', instructions: '只回好' })
    await waitFor(() => h.adapter.requests.some(item => String(item.sessionId) === task.sessionId), '新任务实际原生请求')
    const taskRequest = h.adapter.requests.find(item => String(item.sessionId) === task.sessionId)
    assert.equal(taskRequest.provider, 'openai-codex')
    assert.equal(taskRequest.model, 'second')
    assert.equal(taskRequest.reasoningEffort, 'high')
    const document = join(h.root, 'development_fake-handoff.md')
    await writeFile(document, 'development_fake 简短交接')
    const delayed = gate()
    let switching = false
    const original = h.ctx.core.conversationStarted.bind(h.ctx.core)
    t.mock.method(h.ctx.core, 'conversationStarted', async sessionId => {
        if (sessionId === id) { switching = true; await delayed.promise }
        return original(sessionId)
    })
    await h.ctx.context.handoff(id, document, { resume: false })
    await waitFor(() => switching, 'onSwitched 正在延迟')
    const concurrent = send(h, agent, '交接中并发的新输入')
    await new Promise(resolve => setTimeout(resolve, 100))
    const queriesBeforeRelease = s.seen.length
    delayed.release()
    await concurrent
    assert.equal(queriesBeforeRelease, 1, '等待 onSwitched 期间不能开始旧 SDK query')
    await waitFor(() => h.adapter.requests.some(item => String(item.sessionId) === id) && agent.status === 'idle', '并发输入在新路由重开轮')
    assert.equal(s.seen.length, 1, '旧路由固定过的第一步也不能在回调结束后漏进 SDK')
    await send(h, agent, '交接后的下一轮')
    const received = h.adapter.requests.filter(item => String(item.sessionId) === id)
    assert.ok(received.length > 0, JSON.stringify({ warnings: h.warnings, selection: agent.model.current(), events: await h.turnEnds(id) }))
    assert.equal(received.at(-1).provider, 'openai-codex')
    assert.equal(received.at(-1).model, 'second')
    assert.equal(received.at(-1).reasoningEffort, 'high')
    assert.equal(await next(h, id), null)
})

test('team 普通建会话后 select 再绑定，首轮实际用成员模型和强度', async t => {
    const h = await setup(t, { coreConfig: { defaultModel: `${ROUTE.provider}/default` } })
    const team = await h.ctx.plugin(Team, { memberModel: 'second', memberEffort: { lead: 'low' }, memberMemoryMB: 0, queueCheckSeconds: 3600, gamePause: { enabled: false } })
    t.after(() => team.dispose())
    const created = await h.ctx.sessionController.create({ cwd: h.workDirectory, agentPreset: 'plain-preset' })
    const id = String(created.sessionId)
    const { agent } = await h.ctx.sessionController.resolveAgent(SessionId(id))
    assert.equal(agent.model.current().model, 'default', '普通创建先选核心默认')
    agent.model.select({ provider: 'openai-codex', model: 'second', reasoningEffort: 'low' })
    await h.ctx.sessions.flush(agent.session)
    await h.ctx.core.sessions.assign(id, 'team', { team: 'development-fake', member: 'member', by: { kind: 'program', plugin: 'development_fake' } })
    await call(h, 'team_roster_set', { team: 'development-fake', members: { member: { kind: 'lead', runner: 'native' } } })
    await send(h, agent)
    const request = h.adapter.requests.find(item => String(item.sessionId) === id)
    assert.ok(request, '成员真的发出了第一轮模型请求')
    assert.equal(request.provider, 'openai-codex')
    assert.equal(request.model, 'second')
    assert.equal(request.reasoningEffort, 'low')
})

async function blockedHandoff(t, { sdkFailure = false, sdkExecutor = sdkFailure, clock } = {}) {
    const h = await setup(t, { tokenMeter: true })
    const s = sdkExecutor ? await sdk(t, h) : undefined
    const engine = await h.ctx.plugin(MindCompactionEngine, {})
    t.after(() => engine.dispose())
    const plugin = clock === undefined ? Context : { ...Context, apply: (ctx, config) => Context.apply(ctx, config, clock) }
    const context = await h.ctx.plugin(plugin, { remindFrom: 0 })
    t.after(() => context.dispose())
    const id = 'development_fake-barrier'
    const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' }, agentOptions: { provider: sdkExecutor ? 'agent-sdk' : ROUTE.provider, model: sdkExecutor ? 'opus' : ROUTE.model }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
    t.after(() => handle.dispose())
    const document = join(h.root, 'development_fake-barrier.md')
    await writeFile(document, 'development_fake 交接')
    const ready = gate()
    t.after(() => ready.release())
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    if (sdkFailure) {
        // 第一次写入接受交接；安排返回以后，真正换对话时的存储失败。
        const adapter = s.adapter()
        const write = adapter.writeBinding.bind(adapter)
        t.mock.method(adapter, 'writeBinding', (sessionId, patch) => {
            if (patch.claudeSessionId === null) throw new Error('development_fake 异步交接写失败')
            return write(sessionId, patch)
        })
    }
    await set(h, id, 'core.model.next', sdkExecutor ? 'agent-sdk/opus' : `${ROUTE.provider}/second`)
    assert.deepEqual(await h.ctx.context.handoff(id, document, { ready: ready.promise, resume: false }), { scheduled: true })
    const message = createUserMessage({ content: [{ type: 'text', text: 'development_fake 屏障里的输入' }], source: { kind: 'user' } })
    handle.agent.followup(message)
    await waitFor(() => handle.agent.status === 'idle' && handle.agent.inbox.nextTurn.some(item => item.id === message.id), '输入回到持久收件箱')
    return { h, s, context, handle, id, ready, reports, message }
}

async function assertRecovered(env, provider) {
    const { h, id, reports, message } = env
    await waitFor(() => provider === 'agent-sdk' ? env.s.seen.length === 1 : h.adapter.requests.some(item => String(item.sessionId) === id), '屏障释放后输入实际开轮')
    const agent = h.ctx.agents.get(SessionId(id))
    await waitFor(() => agent.status === 'idle', '恢复轮结束')
    assert.equal(agent.inbox.nextTurn.some(item => item.id === message.id), false)
    assert.equal(reports.filter(item => item.kind === 'context/handoff-failed' && item.sessionId === id).length, 1, '交接失败只报告一次')
}

test('scheduled 后 SDK 在 onSwitched 前失败，释放屏障并处理原输入', async t => {
    const env = await blockedHandoff(t, { sdkFailure: true })
    env.ready.release()
    await assertRecovered(env, 'agent-sdk')
})

test('原生异步落边界失败，释放屏障并且只报告一次', async t => {
    const env = await blockedHandoff(t)
    t.mock.method(env.h.ctx.compaction, 'compactNow', async () => { throw new Error('development_fake 落边界失败') })
    env.ready.release()
    await assertRecovered(env)
})

test('Agent 卸载释放屏障，恢复后新输入开轮，不复活上游已取消的输入', async t => {
    const env = await blockedHandoff(t)
    await env.h.ctx.sessions.flush(env.handle.agent.session)
    await env.handle.dispose()
    // 上游正式 dispose 会先 cancel({ kind: disposed }) 并清收件箱；不能把明确取消的输入复活。
    const events = await env.h.ctx.core.readEvents(env.id)
    assert.ok(events.some(item => item.type === 'agent/inbox/spliced' && item.data.outcome === 'canceled'))
    const restored = await env.h.ctx.sessionController.resolveAgent(SessionId(env.id))
    assert.ok(restored.agent)
    assert.equal(restored.agent.inbox.nextTurn.length, 0)
    await send(env.h, restored.agent, 'development_fake 恢复后的新输入')
    await assertRecovered(env)
    assert.equal(env.h.adapter.requests.filter(item => String(item.sessionId) === env.id).length, 1)
})

test('上下文模块卸载释放屏障，收件箱输入照常开轮', async t => {
    const env = await blockedHandoff(t)
    await env.context.dispose()
    await assertRecovered(env)
})

function barrierClock() {
    let now = 0
    const timers = new Map()
    return {
        setTimer(callback, delay) { const timer = {}; timers.set(timer, { callback, at: now + delay }); return timer },
        clearTimer(timer) { timers.delete(timer) },
        advance(ms) {
            now += ms
            for (const [timer, job] of [...timers]) {
                if (job.at > now) continue
                timers.delete(timer)
                job.callback()
            }
        },
        pending: () => timers.size,
    }
}

test('development_fake 切换阶段满 120 秒放开原输入，只报告一次，迟到回调不复活交接', async t => {
    const clock = barrierClock()
    const env = await blockedHandoff(t, { clock })
    const switching = gate()
    t.mock.method(env.h.ctx.compaction, 'compactNow', () => switching.promise)
    env.ready.release()
    await waitFor(() => clock.pending() === 1, 'ready 已结束，切换阶段计时')
    const received = () => env.h.adapter.requests.filter(item => String(item.sessionId) === env.id)
    assert.equal(clock.pending(), 1)
    clock.advance(119_999)
    assert.equal(received().length, 0)
    assert.equal(env.reports.filter(item => item.kind === 'context/handoff-failed').length, 0)
    clock.advance(1)
    await assertRecovered(env)
    assert.equal(received()[0].model, ROUTE.model, '超时允许旧模型正常处理输入')
    assert.match(env.reports.find(item => item.kind === 'context/handoff-failed').text, /交接屏障超时放开/)
    assert.equal(clock.pending(), 0)
    switching.release(null)
    await send(env.h, env.handle.agent, 'development_fake 超时后的新输入')
    clock.advance(120_000)
    assert.equal(env.reports.filter(item => item.kind === 'context/handoff-failed').length, 1)
    assert.equal(await next(env.h, env.id), `${ROUTE.provider}/second`, '迟到回调不再消费目标')
})

test('同执行方轮末待换也拦，换模型且落边界以后输入才开轮', async t => {
    const h = await setup(t, { tokenMeter: true })
    const engine = await h.ctx.plugin(MindCompactionEngine, {})
    t.after(() => engine.dispose())
    const clock = barrierClock()
    const context = await h.ctx.plugin({ ...Context, apply: (ctx, config) => Context.apply(ctx, config, clock) }, { remindFrom: 0 })
    t.after(() => context.dispose())
    const id = 'development_fake-after-turn-barrier'
    const agent = await h.createSession(id)
    const paused = gate()
    const ready = gate()
    t.after(() => { paused.release(); ready.release() })
    let entered = false
    h.adapter.scripts.push(async function* () { entered = true; await paused.promise; yield { type: 'finish', reason: { kind: 'stop' } } })
    const running = send(h, agent)
    await waitFor(() => entered, '第一轮正在请求')
    await set(h, id, 'core.model', `${ROUTE.provider}/second`)
    assert.equal(await next(h, id), null, '同执行方目标只排在轮末，不在 core.model.next')
    const document = join(h.root, 'development_fake-after-turn.md')
    await writeFile(document, 'development_fake 同执行方交接')
    assert.deepEqual(await h.ctx.context.handoff(id, document, { ready: ready.promise, resume: false }), { scheduled: true })
    paused.release()
    await running
    assert.equal(agent.model.current().model, 'second')
    const message = createUserMessage({ content: [{ type: 'text', text: 'development_fake 等边界' }], source: { kind: 'user' } })
    agent.followup(message)
    await waitFor(() => agent.status === 'idle' && agent.inbox.nextTurn.some(item => item.id === message.id), '轮末待换交接的输入回收件箱')
    assert.equal(h.adapter.requests.filter(item => String(item.sessionId) === id).length, 1)
    ready.release()
    await waitFor(() => h.adapter.requests.filter(item => String(item.sessionId) === id).length === 2 && agent.status === 'idle', '边界以后实际开轮')
    assert.equal(h.adapter.requests.at(-1).model, 'second')
    assert.equal(clock.pending(), 0, '正常收尾撤掉超时计时器')
})

test('等待结局撞上交接换模型屏障：新模型兑现后才收到且只处理一次', async t => {
    const h = await setup(t, { tokenMeter: true })
    const s = await sdk(t, h)
    const engine = await h.ctx.plugin(MindCompactionEngine, {})
    t.after(() => engine.dispose())
    const context = await h.ctx.plugin(Context, { remindFrom: 0 })
    t.after(() => context.dispose())
    const id = 'development_fake-wait-handoff'
    const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' }, agentOptions: { provider: 'agent-sdk', model: 'opus' }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
    t.after(() => handle.dispose())
    const { createWaits, waitsDomainSpec } = await import('../core/waits.js')
    const domain = h.ctx.storageDomain.get(waitsDomainSpec.name)
    let time = Date.now()
    // 使用同一个真实等待存储和 core.deliver，只控制十秒合批时钟。
    const waits = createWaits(domain, { now: () => time, timers: { set: () => 1, clear() {} }, deliver: (...args) => h.ctx.core.deliver(...args), report: (...args) => h.ctx.core.report(...args) })
    t.after(() => waits.dispose())
    waits.declareKind({ kind: 'development_fake-completion', refIsUnique: true, describe: '编造的完成生产方', validate: () => true, fullText: () => 'development_fake result' })
    const waitId = await waits.register({ kind: 'development_fake-completion', ref: 'one-job' }, h.ctx.core.caller({ agent: handle.agent }))
    await set(h, id, 'core.model.next', 'openai-codex/second')
    const ready = gate(), switching = gate()
    t.after(() => { ready.release(); switching.release() })
    let entered = false
    const original = h.ctx.core.conversationStarted.bind(h.ctx.core)
    t.mock.method(h.ctx.core, 'conversationStarted', async sessionId => {
        if (sessionId === id) { entered = true; await switching.promise }
        return original(sessionId)
    })
    const document = join(h.root, 'development_fake-wait-handoff.md')
    await writeFile(document, 'development_fake 等待结果交接')
    await h.ctx.context.handoff(id, document, { ready: ready.promise, resume: false })
    await waits.ended('development_fake-completion', 'one-job', { status: 'done', text: 'development_fake 唯一等待结局' })
    time += 10000
    await waits.sweep()
    await waitFor(() => handle.agent.status === 'idle' && handle.agent.inbox.nextTurn.length === 1, '等待通知被屏障放回持久收件箱')
    const received = () => h.adapter.requests.filter(request => String(request.sessionId) === id)
    assert.equal(received().length, 0)
    assert.equal(s.seen.messages.length, 0)
    ready.release()
    await waitFor(() => entered, '换模型兑现回调正在延迟')
    assert.equal(received().length, 0)
    assert.equal(s.seen.messages.length, 0)
    switching.release()
    await waitFor(() => received().length === 1 && handle.agent.status === 'idle', '新模型处理等待结果')
    assert.equal(received()[0].provider, 'openai-codex')
    assert.equal(received()[0].model, 'second')
    assert.ok(JSON.stringify(received()[0]).includes('development_fake 唯一等待结局'))
    assert.equal(await next(h, id), null)
    assert.equal(handle.agent.inbox.nextTurn.length, 0)
    await waits.sweep(); await waits.ended('development_fake-completion', 'one-job', { status: 'done', text: '不应覆盖' }); await waits.sweep()
    assert.equal(received().length, 1)
    const inputs = await h.inputMessages(id)
    assert.equal(inputs.filter(message => message.source?.deliveryKey === `wait-${waitId}`).length, 1)
})

// 只使用 development_fake 模型；SDK 串行链、上下文引擎、菜单和设置工具均为真实实现。
test('普通 SDK 交接收尾前来输入：请求与边界都能收尾', async t => {
    const h = await setup(t, { tokenMeter: true })
    const s = await sdk(t, h)
    const engine = await h.ctx.plugin(MindCompactionEngine, {})
    t.after(() => engine.dispose())
    const context = await h.ctx.plugin(Context, { remindFrom: 0 })
    t.after(() => context.dispose())
    const id = 'development_fake-ordinary-sdk-handoff'
    const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' }, agentOptions: { provider: 'agent-sdk', model: 'opus' }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
    t.after(() => handle.dispose())
    await send(h, handle.agent, 'development_fake 交接前的历史正文。'.repeat(20))
    const document = join(h.root, 'development_fake-ordinary-sdk.md')
    await writeFile(document, 'development_fake 交接')
    const ready = gate()
    t.after(() => ready.release())
    assert.deepEqual(await h.ctx.context.handoff(id, document, { ready: ready.promise, resume: false }), { scheduled: true })
    const running = send(h, handle.agent, 'development_fake 收尾前的输入')
    await waitFor(() => handle.agent.status === 'running', '普通交接允许输入先开轮')
    ready.release()
    try {
        await running
        assert.equal(s.seen.messages.length, 2, '新输入真正交给 SDK，不只检查 query 启动')
        await waitFor(async () => (await h.events(id)).some(event => event.type === 'compaction/end' && !event.data?.error), '真实引擎落交接边界')
        await send(h, handle.agent, 'development_fake 边界后的输入')
        assert.equal(s.seen.messages.length, 3)
    } finally {
        handle.agent.cancel({ kind: 'user' })
    }
})

test('development_fake SDK ready 结束但 quiet 挂住满 120 秒：放开串行链，输入真正交给 SDK', async t => {
    const clock = barrierClock()
    const quiet = gate()
    const handoff = AgentSdkAdapter.prototype.handoff
    // 建真实 live query；只 gate quiet，switchRelease 仍在正式串行链里竞速。
    t.mock.method(AgentSdkAdapter.prototype, 'handoff', function (id, ...args) {
        this.open(id, 'opus', null)
        return handoff.call(this, id, ...args)
    })
    t.mock.method(AgentSdkAdapter.prototype, 'quiet', () => quiet.promise)
    const env = await blockedHandoff(t, { sdkExecutor: true, clock })
    env.ready.release()
    await waitFor(() => clock.pending() === 1, 'ready 结束开始切换期限')
    assert.equal(clock.pending(), 1)
    clock.advance(119_999)
    assert.equal(env.s.seen.messages.length, 0)
    clock.advance(1)
    try {
        await waitFor(() => env.s.seen.messages.length === 1 && env.handle.agent.status === 'idle', '切换超时后真实串行链发送 prompt')
        assert.equal(env.handle.agent.inbox.nextTurn.some(item => item.id === env.message.id), false)
        assert.equal(env.reports.filter(item => item.kind === 'context/handoff-failed').length, 1)
        assert.equal(clock.pending(), 0)
        assert.equal(env.s.seen.messages.length, 1, 'quiet 未结束时已实际发送 prompt')
        assert.equal(await next(env.h, env.id), 'agent-sdk/opus', '超时不兑现待换目标')
        quiet.release()
        await send(env.h, env.handle.agent, 'development_fake 迟到 quiet 后的输入')
        assert.equal(env.s.seen.messages.length, 2)
        assert.equal(await next(env.h, env.id), 'agent-sdk/opus', '迟到回调不兑现已取消的交接')
        assert.equal(env.reports.filter(item => item.kind === 'context/handoff-failed').length, 1)
    } finally {
        quiet.release()
        env.ready.release()
        env.handle.agent.cancel({ kind: 'user' })
    }
})

test('轮末排 B 后同轮菜单选 C：保留 C 并记录作废原因', async t => {
    const h = await setup(t)
    const id = 'development_fake-stale-queued-model'
    const agent = await h.createSession(id)
    const paused = gate()
    t.after(() => paused.release())
    let entered = false
    h.adapter.scripts.push(async function* () { entered = true; await paused.promise; yield { type: 'finish', reason: { kind: 'stop' } } })
    const running = send(h, agent)
    await waitFor(() => entered, '当前轮真实请求开始')
    assert.equal((await set(h, id, 'core.model', `${ROUTE.provider}/second`)).applied, 'next-turn')
    // 上游菜单入口真实 select；这里只省略无关的 profile 全局保存（设施未装 configEditor）。
    t.mock.method(h.ctx.agentDefaultModel, 'saveSelection', async () => {})
    await h.ctx.sessionController.selectModel({ sessionId: SessionId(id), provider: ROUTE.provider, model: 'default' })
    assert.equal(agent.model.current().model, 'default')
    paused.release()
    await running
    assert.equal(agent.model.current().model, 'default', '轮末不能把菜单选择 C 盖回 B')
    await send(h, agent)
    assert.equal(h.adapter.requests.at(-1).model, 'default', '下一轮实际请求仍用 C')
    const audits = [...h.ctx.storageDomain.get(sessionsDomainSpec.name).table('setting_changes').entries()].map(([, row]) => row)
    const cancelled = audits.filter(row => row.id === id && row.name === 'core.model' && row.action === 'cancel')
    assert.equal(cancelled.length, 1)
    assert.equal(cancelled[0].from.value, `${ROUTE.provider}/second`)
    assert.equal(cancelled[0].to.value, `${ROUTE.provider}/default`)
    assert.match(cancelled[0].reason, /模型选择已变化/)
})

test('卸载后查用量：原生和 SDK 都不重新设兜底线', async t => {
    const h = await setup(t, { tokenMeter: true })
    const s = await sdk(t, h)
    const engine = await h.ctx.plugin(MindCompactionEngine, {})
    t.after(() => engine.dispose())
    const context = await h.ctx.plugin(Context, { fallbackCompactAt: 234_567, remindFrom: 0 })
    t.after(() => context.dispose())
    for (const provider of ['agent-sdk', ROUTE.provider]) {
        const id = `development_fake-unloaded-usage-${provider}`
        const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' }, agentOptions: { provider, model: provider === 'agent-sdk' ? 'opus' : ROUTE.model }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
        await h.ctx.context.usage(id)
        const lines = provider === 'agent-sdk' ? s.adapter().fallbackWindows : h.ctx.compaction.fallbacks
        assert.equal(lines.get(id), 234_567)
        await h.ctx.sessions.flush(handle.agent.session)
        await handle.dispose()
        assert.equal(h.ctx.agents.get(SessionId(id)), undefined)
        assert.equal(lines.has(id), false)
        await h.ctx.context.usage(id)
        assert.equal(h.ctx.compaction.fallbacks.has(id), false, '卸载后的用量查询不复活原生线')
        assert.equal(s.adapter().fallbackWindows.has(id), false, '卸载后的用量查询不复活 SDK 线')
    }
})
