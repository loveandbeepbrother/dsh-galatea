/** development_fake 数据/执行方；真实设置、角色、AgentLoop、工具解析、引擎及 finding 消费，不联网、不准备内容库。 */
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as Context from '../context/index.js'
import * as Sdk from '../../agent-sdk/index.js'
import { AgentSdkAdapter } from '../../agent-sdk/adapter.js'
import { MindCompactionEngine } from '../context/engine.js'
import { hostRestoresClaims, observeInboxRestores, createUserMessage, makeHarness, ROUTE, SessionId, waitFor, withTimeout } from './harness.mjs'
import { settingsCall } from './context-settings-helper.mjs'

const NAME = 'context.fallbackCompactAt'
const REMIND = 'context.remindFrom'
const BY = { kind: 'program', plugin: 'development_fake' }
const CONFIG = { remindFromRoles: { team: 110_000 }, fallbackCompactAtRoles: { team: 310_000, background: 0 } }
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve }); return { promise, release } }
const turnMessage = text => createUserMessage({ content: [{ type: 'text', text: `development_fake ${text}` }], source: { kind: 'user' } })
const mutate = (e, scope, id, name, value) => settingsCall(e.h, { action: value === undefined ? 'clear' : 'set', scope, id, name, ...value === undefined ? {} : { value } })
const assign = (e, id, role = 'team') => e.h.ctx.core.sessions.assign(id, role, { by: BY, ...role === 'team' ? { team: 'development-fake-team', member: id.replaceAll('_', '-') } : {} })
const releaseRole = (e, id) => e.h.ctx.core.sessions.release(id, { by: BY })
const callsOf = (e, id) => e.calls.filter(call => call.id === id)
const last = (e, id) => callsOf(e, id).at(-1)?.tokens
const refresh = (e, agent) => e.h.ctx.parallel('agent/created', { agent })
const unavailable = e => e.reports.filter(x => x.kind === 'context/fallback-threshold-unavailable')
const finding = (e, kind, subject) => {
    const result = [...e.findings.entries()].find(([, x]) => x.kind === kind && x.subject === subject)
    assert.ok(result, `真实reportFinding必须产生 ${kind}/${subject}`)
    return result
}
const missingFinding = (e, id) => finding(e, 'context/fallback-threshold-unavailable', id)

async function setup(t, config = CONFIG, { native = false, capability = 'full', executorId = 'development-fake-executor', clock, findingReducer, omitConfig = false } = {}) {
    const gates = []
    t.after(() => { for (const held of gates) held.release() })
    // 所有本文件 harness 明确关闭内容库，starter:false 本身不禁止 Git。
    const h = await makeHarness(t, { controller: true, tokenMeter: native, coreConfig: { contentDirectory: '', starter: false } })
    const e = { h, calls: [], reports: [], findings: new Map(), switches: [], setHook: undefined, clearHook: undefined,
        hold: () => { const held = gate(); gates.push(held); return held } }
    h.ctx.core.onReport(entry => {
        e.reports.push(entry)
        const update = findingReducer?.(e.findings, entry, Date.now())
        if (update) e.findings.set(update.id, update.finding)
    }, { takes: [] })
    e.capability = {
        set: async (tokens, id) => { e.calls.push({ id, tokens }); await e.setHook?.(tokens, id) },
        clear: async id => { e.calls.push({ id, tokens: 0 }); await e.clearHook?.(id) },
    }
    const probe = await h.pluginContext('development-fake-context-roles')
    const admit = probe.core.turnGate.register('team', { admit: () => ({ ok: true }) })
    t.after(admit)
    e.register = (kind = 'full', id = executorId) => {
        e.unregister?.()
        e.unregister = probe.core.executors.register({
            id, handles: () => true,
            required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: () => ({ tokens: e.tokens ?? 0, window: 1_000_000, epoch: 0 }), newConversation: (_id, _doc, options) => { e.switches.push(options); return { scheduled: true } } },
            optional: { compact: () => ({ compacted: true }), ...kind === 'none' ? {} : { fallbackThreshold: kind === 'set-only' ? { set: e.capability.set } : e.capability } },
        })
    }
    if (native) {
        h.adapter.contextWindow = 10_000
        e.engine = await h.ctx.plugin(MindCompactionEngine, { headroomTokens: 0, maxTokens: 500, retainTokens: 0 })
        t.after(() => e.engine.dispose())
    } else { e.register(capability); t.after(() => e.unregister?.()) }
    const plugin = clock ? { ...Context, apply: (ctx, config) => Context.apply(ctx, config, clock) } : Context
    e.fiber = await (omitConfig ? h.ctx.plugin(plugin) : h.ctx.plugin(plugin, config))
    t.after(() => e.fiber.dispose())
    e.handles = new Map()
    e.create = async (id, role, cwd = h.workDirectory) => {
        if (role) await assign(e, id, role)
        const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd, agentPreset: 'plain-preset' }, agentOptions: { ...ROUTE }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
        e.handles.set(id, handle); t.after(() => handle.dispose())
        await h.ctx.sessions.flush(handle.agent.session)
        return handle.agent
    }
    e.resume = async id => {
        const handle = await h.ctx.agents.resume({ resumeSessionId: SessionId(id), agentOptions: { ...ROUTE }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
        e.handles.set(id, handle); t.after(() => handle.dispose())
        return handle
    }
    e.turn = async (agent, text = '输入', script) => {
        const id = String(agent.session.id), before = (await h.turnEnds(id)).length
        if (script) h.adapter.scripts.push(script)
        agent.followup(turnMessage(text))
        await waitFor(async () => agent.status === 'idle' && (await h.turnEnds(id)).length > before, 'development_fake 轮末')
        if (h.ctx.get('context')) await h.ctx.context.usage(id)
    }
    return e
}

// 观察并透传真实 tools.resolve，不替换 when/offers 或工具集合。
function observeTools(t, e, id) {
    const trace = []
    const resolve = e.h.ctx.tools.resolve.bind(e.h.ctx.tools)
    t.mock.method(e.h.ctx.tools, 'resolve', async activation => {
        const result = await resolve(activation)
        if (String(activation.agent.session.id) === id) trace.push(e.h.ctx.tools.schemas(activation.agent, result).map(x => x.name))
        return result
    })
    return trace
}
async function observeSteps(e, id) {
    const steps = []
    const probe = await e.h.pluginContext('development-fake-pressure-observer')
    probe.on('agent/pre-step', (payload, next) => { if (String(payload.agent.session.id) === id) steps.push(payload.step); return next() })
    return steps
}
async function resolveTools(e, agent) {
    const set = await e.h.ctx.tools.resolve({ agent, modelSelection: agent.model.current(), signal: new AbortController().signal })
    try { return e.h.ctx.tools.schemas(agent, set).map(x => x.name) } finally { set.dispose() }
}

// F01–F08：同一套真实设置/角色夹具参数化两条线。

export { NAME, REMIND, BY, CONFIG, gate, turnMessage, mutate, assign, releaseRole, callsOf, last, refresh, unavailable, finding, missingFinding, setup, observeTools, observeSteps, resolveTools }

async function barrier(t, stage, clock) {
    const e = await setup(t, CONFIG, { native: stage === 'native-boundary', clock }), id = 'development-fake-barrier', agent = await e.create(id)
    e.id = id; e.agent = agent
    e.h.adapter.listModels = async provider => [ROUTE.model, 'second'].map(id => ({ provider, id, name: id }))
    if (stage === 'sdk-before-switch') {
        const path = join(e.h.root, 'development-fake-barrier-sdk.mjs')
        e.sdkRequests = []
        const key = `__development_fake_barrier_${Math.random().toString(36).slice(2)}`
        globalThis[key] = e.sdkRequests; t.after(() => { delete globalThis[key] })
        await writeFile(path, `// development_fake 离线 SDK\nexport async function* query({ prompt }) { for await (const message of prompt) { globalThis[${JSON.stringify(key)}].push(message); yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: 'development_fake sdk答' }], usage: { input_tokens: 1, output_tokens: 1 } } }; yield { type: 'result', subtype: 'success', is_error: false, result: 'development_fake sdk答', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }; return } }`)
        e.unregister()
        const sdk = await e.h.ctx.plugin(Sdk.default ?? Sdk, { sdkEntry: path, defaultCwd: e.h.root, auth: 'existing-login' }); t.after(() => sdk.dispose())
        agent.model.select({ provider: 'agent-sdk', model: 'opus' })
        const write = AgentSdkAdapter.prototype.writeBinding
        let failed = false
        t.mock.method(AgentSdkAdapter.prototype, 'writeBinding', function (sessionId, patch) { if (!failed && sessionId === id && patch.claudeSessionId === null && patch.conversation === null) { failed = true; throw new Error('development_fake SDK onSwitched前写入失败') }; return write.call(this, sessionId, patch) })
    }
    if (stage) {
        const threshold = (await e.h.ctx.core.executors.executorOf(id)).optional.fallbackThreshold
        const set = threshold.set.bind(threshold)
        t.mock.method(threshold, 'set', async (tokens, target) => { e.calls.push({ id: target, tokens }); await e.setHook?.(tokens, target); return set(tokens, target) })
    }
    await mutate(e, 'session', id, 'core.model.next', stage === 'sdk-before-switch' ? 'agent-sdk/opus' : `${ROUTE.provider}/second`)
    e.document = join(e.h.root, 'development-fake-handoff.md'); await writeFile(e.document, 'development_fake 交接正文')
    e.tools = observeTools(t, e, id); e.steps = await observeSteps(e, id)
    const held = e.hold(); e.held = held; t.after(held.release)
    e.setHook = (tokens, target) => target === id && tokens === 310_000 ? held.promise : undefined
    await mutate(e, 'session', id, NAME, 310_000)
    await waitFor(() => last(e, id) === 310_000, '已有显式 set 挂住')
    const ready = e.hold(); e.ready = ready; t.after(ready.release)
    // handoff 的能力读取也必须是只读，不能等在途 set。
    await withTimeout(e.h.ctx.context.handoff(id, e.document, { ready: ready.promise, resume: false }), 'development_fake 安排交接不等 set', 1500)
    e.message = turnMessage('屏障输入')
    const trace = []; e.trace = trace
    const restored = await e.h.pluginContext('development-fake-restore-observer')
    observeInboxRestores(restored, agent, await hostRestoresClaims(t), message => {
        if (message.id === e.message.id) trace.push(['restore', message])
    })
    const flush = e.h.ctx.sessions.flush.bind(e.h.ctx.sessions)
    t.mock.method(e.h.ctx.sessions, 'flush', async session => { const result = await flush(session); if (String(session.id) === id) trace.push(['flush', result]); return result })
    const prototype = Object.getPrototypeOf(e.h.ctx.core), getter = Object.getOwnPropertyDescriptor(prototype, 'turns').get
    t.mock.getter(prototype, 'turns', function () { const facade = getter.call(this); return { ...facade, noteRequeued: (...args) => { const result = facade.noteRequeued(...args); trace.push(['note', args[1]]); return result } } })
    agent.followup(e.message)
    try { await waitFor(() => agent.status === 'idle' && agent.inbox.nextTurn.some(x => x.id === e.message.id), '屏障拒绝不等设线') }
    catch (error) { held.release(); ready.release(); e.switches[0]?.onFailed('development_fake 测试清理'); throw error }
    assert.ok(e.tools[0].includes('assistant_context_compact'))
    assert.equal(trace.find(x => x[0] === 'flush')[1], true)
    assert.deepEqual(trace.find(x => x[0] === 'note')[1].messageIds, [String(e.message.id)])
    assert.ok(trace.some(x => x[0] === 'restore'))
    assert.ok(trace.findIndex(x => x[0] === 'restore') < trace.findIndex(x => x[0] === 'flush'))
    assert.ok(trace.findIndex(x => x[0] === 'flush') < trace.findIndex(x => x[0] === 'note'))
    assert.equal(trace.find(x => x[0] === 'note')[1].kind, 'durably-requeued')
    assert.equal((await e.h.turnEnds(id)).at(-1).data.reason.kind, 'blocked')
    assert.equal(e.reports.filter(x => x.kind === 'turn-failed' && x.sessionId === id).length, 0)
    assert.equal(e.steps.length, 0); assert.equal(e.h.adapter.requests.length, 0)
    assert.ok((await e.h.events(id)).some(x => JSON.stringify(x).includes(String(e.message.id))))
    return e
}

export { barrier }
