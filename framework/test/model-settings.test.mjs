/** 真实 AgentLoop、投影、设置工具和请求；模型/跨执行方能力均为 development_fake，不联网。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeHarness, ROUTE, SessionId, createUserMessage, waitFor } from './harness.mjs'
import { settingsCall } from './context-settings-helper.mjs'
import { sessionsDomainSpec } from '../core/sessions.js'
import { executorsDomainSpec } from '../core/executors.js'
import * as ContextModule from '../context/index.js'
import { MindCompactionEngine } from '../context/engine.js'

const DEFAULT = `${ROUTE.provider}/configured-default`
const rowKey = id => Buffer.from(`session:${id}`).toString('base64url')
const domain = h => h.ctx.storageDomain.get(sessionsDomainSpec.name)
const call = (h, action, name, value) => settingsCall(h, { action, scope: 'session', id: 'target', name, ...value === undefined ? {} : { value } })
async function setup(t, defaultModel = '', options = {}) {
    const h = await makeHarness(t, { controller: true, ...options, coreConfig: { defaultModel } })
    // 真实 modelCatalog 经 development_fake adapter 的公开目录取得菜单。
    h.adapter.listModels = async provider => ['framework-model-1', 'configured-default', 'second', 'plugin-choice'].map(id => ({ provider, id, name: id }))
    h.adapter.resolveModel = async (provider, model) => ({ provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } })
    return h
}
async function send(h, agent, text = 'development_fake immediate first message') {
    const before = h.adapter.requests.length
    // followup 前不 await，避免给错误的“异步晚到默认模型”留下额外时间窗。
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await waitFor(() => h.adapter.requests.length > before && agent.status === 'idle', '请求结束')
    assert.ok(h.adapter.requests.length > before)
    return h.adapter.requests[before]
}

async function ordinary(h) {
    const { sessionId } = await h.ctx.sessionController.create({ cwd: h.workDirectory, agentPreset: 'plain-preset' })
    return h.ctx.agents.get(sessionId)
}

test('第一轮证据：普通会话新建后立即发消息，执行方首个请求用配置默认', async t => {
    const h = await setup(t, DEFAULT)
    const agent = await ordinary(h)
    const request = await send(h, agent)
    assert.equal(request.provider, ROUTE.provider)
    assert.equal(request.model, 'configured-default')
    assert.equal(h.ctx.core.settings.resolveSync(String(agent.session.id), 'core.defaultModel').value, DEFAULT)
})

test('插件在 created 前或 created 后自己选模型，异步推理强度不得覆盖它', async t => {
    const h = await setup(t, DEFAULT)
    const handle = await h.ctx.agents.create({ sessionId: SessionId('selected'), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' }, agentOptions: { ...ROUTE }, setup: async (ctx, agent) => {
        await h.ctx.agentPresets.mount(ctx, 'plain-preset')
        agent.model.select({ provider: ROUTE.provider, model: 'plugin-choice' })
    } })
    t.after(() => handle.dispose())
    assert.equal((await send(h, handle.agent)).model, 'plugin-choice')
    await h.ctx.parallel('agent/created', { agent: handle.agent, source: 'resume' })
    assert.equal(handle.agent.model.current().model, 'plugin-choice', 'lastUsed 已存在的会话也不动')
    const next = await h.createSession('after')
    next.model.select({ provider: ROUTE.provider, model: 'second' })
    assert.equal((await send(h, next)).model, 'second')
})

test('菜单给别的会话改模型并保存全局默认后，新会话首请求仍按框架默认', async t => {
    const h = await setup(t, DEFAULT)
    await h.createSession('other')
    // development_fake profile 编辑器：设施未装桌面 configEditor，模拟 saveSelection 的全局副作用。
    let global = h.ctx.agentDefaultModel.currentSelection()
    t.mock.method(h.ctx.agentDefaultModel, 'currentSelection', () => ({ ...global }))
    t.mock.method(h.ctx.agentDefaultModel, 'saveSelection', async selected => { global = { ...selected } })
    await h.ctx.sessionController.selectModel({ sessionId: SessionId('other'), provider: ROUTE.provider, model: 'second' })
    await waitFor(() => h.ctx.agentDefaultModel.currentSelection().model === 'second', '上游全局默认已存')
    assert.equal((await send(h, await ordinary(h))).model, 'configured-default')
    assert.equal(h.ctx.agentDefaultModel.currentSelection().model, 'second')
})

test('assistant_settings 同执行方换模型：下一轮请求、推理强度、全局默认及一条审计', async t => {
    const h = await setup(t)
    const agent = await h.createSession('target')
    const before = h.ctx.agentDefaultModel.currentSelection()
    const result = await call(h, 'set', 'core.model', `${ROUTE.provider}/second`)
    assert.equal(result.applied, 'now')
    assert.equal((await send(h, agent)).model, 'second')
    assert.equal(agent.model.current().reasoningEffort, 'high')
    assert.deepEqual(h.ctx.agentDefaultModel.currentSelection(), before)
    assert.equal(domain(h).table('settings').get(rowKey('target')), undefined, '当前值不另存设置表')
    const audits = [...domain(h).table('setting_changes').entries()].map(([, row]) => row)
    assert.equal(audits.length, 1)
    assert.equal(audits[0].applied, 'now')
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model')).value, `${ROUTE.provider}/second`)
})

test('跨执行方当场不换，show 列等下次；epoch 未变不换，变化轮末换上并清掉', async t => {
    const h = await setup(t)
    const agent = await h.createSession('target')
    let epoch = 0
    const native = await h.ctx.core.executors.executorOf('target')
    native.required.usage = () => ({ tokens: 0, window: 1_000_000, epoch })
    const owner = await h.pluginContext('development_fake-executor')
    owner.core.executors.register({ id: 'development_fake-other', handles: selection => selection.model === 'second', required: {
        runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
        usage: () => ({ tokens: 0, epoch: 0 }), newConversation: () => ({ scheduled: false }),
    } })
    const context = await h.ctx.plugin(ContextModule, {})
    t.after(() => context.dispose())
    const lost = []
    h.ctx.core.onReport(entry => {
        if (entry.kind === 'core/executor-capability-missing' && entry.data.subject === 'session:target/imageAccounting') lost.push(entry.data)
    }, { takes: [] })
    const result = await call(h, 'set', 'core.model', `${ROUTE.provider}/second`)
    assert.equal(result.applied, 'next-conversation')
    assert.match(result.note, /跨执行方中途换会丢上下文，等下一次新对话再换/)
    assert.equal(agent.model.current().model, ROUTE.model)
    const shown = await call(h, 'show')
    assert.equal(shown.items.find(item => item.name === 'core.model.next').value, `${ROUTE.provider}/second`)
    await send(h, agent)
    await new Promise(resolve => setTimeout(resolve, 30))
    // development_fake 执行方用量：压缩没成功时 epoch 不变，不伪造 compaction/end。
    await send(h, agent)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(agent.model.current().model, ROUTE.model)
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, `${ROUTE.provider}/second`)
    const capabilities = h.ctx.storageDomain.get(executorsDomainSpec.name).table('session_capabilities')
    assert.equal(capabilities.get('target')?.executor, 'native', '首次请求为会话建立在跑的执行方基线')
    assert.deepEqual(lost, [], '待换目标未生效时不报告能力缺失')
    epoch++
    assert.equal((await send(h, agent)).model, ROUTE.model, '发现变化这一轮仍用旧模型')
    await waitFor(() => agent.model.current().model === 'second' && domain(h).table('settings').get(rowKey('target')) === undefined, '换上并清掉')
    await waitFor(() => lost.length === 1, '实际切换后报告能力缺失')
    assert.deepEqual([lost[0].from, lost[0].to], ['native', 'development_fake-other'])
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, null)
    assert.equal((await send(h, agent)).model, 'second', '下一轮用新模型')
    assert.equal([...domain(h).table('setting_changes').entries()].map(([, row]) => row)[0].applied, 'next-conversation')
})

test('不在菜单的模型拒绝，无选择、设置或审计副作用', async t => {
    const h = await setup(t)
    const agent = await h.createSession('target')
    await assert.rejects(call(h, 'set', 'core.model', `${ROUTE.provider}/missing`), /菜单/)
    assert.equal(agent.model.current().model, ROUTE.model)
    assert.equal(domain(h).table('setting_changes').size, 0)
})

test('created 后创建方在相同模型上另选的强度，不被迟到默认强度盖掉', async t => {
    const h = await setup(t, DEFAULT)
    let release
    const waiting = new Promise(resolve => { release = resolve })
    h.ctx.core.effort.declare(async () => { await waiting; return 'high' })
    const agent = await h.createSession('target')
    agent.model.select({ provider: ROUTE.provider, model: 'configured-default', reasoningEffort: 'low' })
    release()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(agent.model.current().reasoningEffort, 'low')
})

test('交接 onSwitched 信号在 resume 投递之前换上目标（闲置交接共用此路径）', async t => {
    const h = await setup(t)
    const agent = await h.createSession('target')
    const owner = await h.pluginContext('development_fake-handoff-owner')
    let epoch = 0
    const usage = () => ({ tokens: 0, window: 1_000_000, epoch })
    owner.core.executors.register({ id: 'development_fake-handoff-target', handles: selection => selection.model === 'second', required: {
        runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
        usage, newConversation: () => ({ scheduled: false }),
    } })
    let switched
    const native = await h.ctx.core.executors.executorOf('target')
    native.required.usage = usage
    native.required.newConversation = async (_id, _document, options) => { switched = options.onSwitched; return { scheduled: true } }
    const context = await h.ctx.plugin(ContextModule, {})
    t.after(() => context.dispose())
    await send(h, agent)
    await new Promise(resolve => setTimeout(resolve, 30))
    const signal = t.mock.method(h.ctx.core, 'conversationStarted')
    const select = t.mock.method(agent.model, 'select')
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    const document = join(h.workDirectory, 'development-fake-handoff.md')
    await writeFile(document, 'development_fake 交接材料')
    await call(h, 'set', 'core.model', `${ROUTE.provider}/second`)
    assert.deepEqual(await h.ctx.context.handoff('target', document, { resume: true }), { scheduled: true })
    const resumed = []
    t.mock.method(h.ctx.core, 'deliver', async (_id, message) => { resumed.push({ model: agent.model.current().model, message }); return { status: 'delivered' } })
    await switched({ at: 472, landed: true })
    assert.equal(resumed[0].model, 'second')
    assert.equal(resumed[0].message.source.kind, ContextModule.HANDOFF_RESUME_SOURCE)
    assert.equal(domain(h).table('settings').get(rowKey('target')), undefined)
    assert.equal(signal.mock.callCount(), 1, '交接先调用统一消费方')
    assert.equal(select.mock.callCount(), 1)
    epoch++
    assert.equal((await send(h, agent)).model, 'second')
    await waitFor(() => signal.mock.callCount() === 2, '交接后轮末发现 epoch 变化')
    await signal.mock.calls[1].result
    assert.equal(select.mock.callCount(), 1, 'epoch 生产方再次调用同一消费方，不再选模型')
    assert.deepEqual(reports.filter(item => item.kind === 'core/next-model-failed' || item.kind === 'context/usage-check-failed'), [], '没有待换项，不报失败')
})

// 只模拟执行方公开的 usage 能力；轮次、模型选择、设置和请求仍走真实核心。
for (const executor of ['agent-sdk', 'cli']) {
    test(`${executor} 的 epoch 变化在轮末兑现目标，下一轮请求用新模型；首次与未变均不换`, async t => {
        const h = await setup(t)
        const agent = await h.createSession('target')
        let epoch = 10
        const owner = await h.pluginContext(`development_fake-${executor}-epoch`)
        owner.core.executors.register({ id: executor, handles: selection => selection.model === ROUTE.model, required: {
            runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            usage: () => ({ tokens: 0, window: 1_000_000, epoch }), newConversation: () => ({ scheduled: false }),
        } })
        const context = await h.ctx.plugin(ContextModule, { remindFrom: 0 })
        t.after(() => context.dispose())
        await call(h, 'set', 'core.model', `${ROUTE.provider}/second`)
        assert.equal((await send(h, agent)).model, ROUTE.model)
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.equal(agent.model.current().model, ROUTE.model, '首次看到 epoch 不是新对话')
        assert.equal((await send(h, agent)).model, ROUTE.model)
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.equal(agent.model.current().model, ROUTE.model, '普通一轮 epoch 未变，不兑现')
        epoch++
        assert.equal((await send(h, agent)).model, ROUTE.model, '发现变化这一轮仍用旧模型')
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.equal(agent.model.current().model, 'second', '变化在这一轮结束时兑现')
        assert.equal(agent.model.current().reasoningEffort, 'high')
        assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, null)
        assert.equal(domain(h).table('settings').get(rowKey('target')), undefined)
        assert.equal((await send(h, agent)).model, 'second', '下一轮请求才用新模型')
    })
}

test('轮末选模型失败保留目标并报告，同一个 epoch 不重发，下一次变化可兑现', async t => {
    const h = await setup(t)
    const agent = await h.createSession('target')
    let epoch = 0
    const native = await h.ctx.core.executors.executorOf('target')
    native.required.usage = () => ({ tokens: 0, window: null, epoch })
    const context = await h.ctx.plugin(ContextModule, { remindFrom: 0 })
    t.after(() => context.dispose())
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    await call(h, 'set', 'core.model.next', `${ROUTE.provider}/second`)
    await send(h, agent)
    await new Promise(resolve => setTimeout(resolve, 30))
    const select = t.mock.method(agent.model, 'select', () => { throw new Error('development_fake selection failed') })
    epoch++
    await send(h, agent)
    await waitFor(() => reports.some(item => item.kind === 'core/next-model-failed'), '选模型失败已报告')
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, `${ROUTE.provider}/second`)
    assert.equal(agent.model.current().model, ROUTE.model)
    await send(h, agent)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(select.mock.callCount(), 1, '同一个 epoch 不重复选择')
    assert.equal(reports.filter(item => item.kind === 'core/next-model-failed').length, 1)
    select.mock.restore()
    const consume = t.mock.method(h.ctx.core, 'conversationStarted')
    epoch++
    await send(h, agent)
    await waitFor(() => consume.mock.callCount() === 1, '下次新对话已通知核心')
    await consume.mock.calls[0].result
    assert.equal(agent.model.current().model, 'second', '下次新对话重试成功')
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, null)
})

test('原生真实压缩引擎的 epoch 也经轮末统一兑现模型', async t => {
    const h = await setup(t, '', { tokenMeter: true })
    const engine = await h.ctx.plugin(MindCompactionEngine, { headroomTokens: 0, maxTokens: 500, retainTokens: 0 })
    t.after(() => engine.dispose())
    const context = await h.ctx.plugin(ContextModule, { remindFrom: 0 })
    t.after(() => context.dispose())
    const agent = await h.createSession('target')
    const owner = await h.pluginContext('development_fake-native-epoch-target')
    owner.core.executors.register({ id: 'development_fake-native-target', handles: selection => selection.model === 'second', required: {
        runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
        usage: () => null, newConversation: () => ({ scheduled: false }),
    } })
    await send(h, agent, 'development_fake 可交接的历史正文。'.repeat(20))
    await new Promise(resolve => setTimeout(resolve, 30))
    await call(h, 'set', 'core.model', `${ROUTE.provider}/second`)
    const result = await h.ctx.context.land('target', { kind: 'handoff', text: 'development_fake 原生交接边界', document: 'development_fake.md' })
    assert.equal(result.landed, true)
    assert.equal((await h.ctx.compaction.usage('target')).epoch, 1)
    assert.equal((await send(h, agent)).model, ROUTE.model, '发现新 epoch 这一轮仍用旧模型')
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(agent.model.current().model, 'second')
    assert.equal((await send(h, agent)).model, 'second')
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, null)
})

test('模块 scheduleNext 复用菜单校验、串行设置和审计，同执行方也等新对话', async t => {
    const h = await setup(t)
    const agent = await h.createSession('target')
    const by = { kind: 'program', plugin: 'development_fake-project-tasks' }
    await assert.rejects(h.ctx.core.models.scheduleNext('target', `${ROUTE.provider}/missing`, { by }), /菜单/)
    assert.equal(domain(h).table('setting_changes').size, 0)
    const target = `${ROUTE.provider}/second`
    await Promise.all([
        h.ctx.core.models.scheduleNext('target', target, { by }),
        call(h, 'set', 'core.model.next', `${ROUTE.provider}/plugin-choice`),
    ])
    const audits = [...domain(h).table('setting_changes').entries()].map(([, row]) => row)
    assert.equal(audits.length, 2)
    assert.deepEqual(audits[0].by, by)
    assert.equal(audits[0].name, 'core.model.next')
    assert.equal(audits[0].to.value, target)
    assert.equal(audits[1].from.value, target, '与工具写入在同一队列')
    assert.equal(agent.model.current().model, ROUTE.model, '同执行方也不当场选')
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, `${ROUTE.provider}/plugin-choice`)
    await h.ctx.core.conversationStarted('target')
    assert.equal(agent.model.current().model, 'plugin-choice')
    assert.equal(agent.model.current().reasoningEffort, 'high')
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, null)
})

test('scheduleNext 写入失败走核心报告，不丢已登记目标；兑现失败保留并可重试', async t => {
    const h = await setup(t)
    const agent = await h.createSession('target')
    const by = { kind: 'program', plugin: 'development_fake-project-tasks' }
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    const target = `${ROUTE.provider}/second`
    await h.ctx.core.models.scheduleNext('target', target, { by })
    await assert.rejects(h.ctx.core.models.scheduleNext('target', `${ROUTE.provider}/missing`, { by }), /菜单/)
    // development_fake 写盘故障：真正的设置校验、队列和报告仍运行。
    const put = t.mock.method(domain(h).table('settings'), 'put', async () => { throw new Error('development_fake storage failure') })
    await assert.rejects(h.ctx.core.models.scheduleNext('target', `${ROUTE.provider}/plugin-choice`, { by }), /storage failure/)
    put.mock.restore()
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, target)
    const select = t.mock.method(agent.model, 'select', () => { throw new Error('development_fake selection failure') })
    await h.ctx.core.conversationStarted('target')
    assert.equal((await h.ctx.core.settings.resolve('target', 'core.model.next')).value, target)
    assert.equal(reports.filter(item => item.kind === 'core/next-model-failed').length, 3)
    select.mock.restore()
    await h.ctx.core.conversationStarted('target')
    assert.equal(agent.model.current().model, 'second')
})

test('中枢子代理 show/set/clear 按现有整工具 write 声明全部拒绝', async t => {
    const h = await setup(t)
    await h.createSession('target')
    await h.ctx.core.sessions.setHub('target', { by: { kind: 'program', plugin: 'development_fake' } })
    const child = await h.ctx.agents.create({ sessionId: SessionId('child'), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset', origin: 'subagent', parentSession: 'target' }, agentOptions: { ...ROUTE }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
    t.after(() => child.dispose())
    assert.equal(h.ctx.core.toolMeta('assistant_settings').effect, 'write')
    for (const action of ['show', 'set', 'clear']) {
        await assert.rejects(h.ctx.tools.get('assistant_settings').execute({ action, scope: 'session', id: 'target', name: 'core.model', value: DEFAULT }, { agent: child.agent, callId: `development_fake-${action}`, signal: new AbortController().signal }), { message: '子代理不能调这个写工具（assistant_settings），请让主会话自己做。' })
    }
})
