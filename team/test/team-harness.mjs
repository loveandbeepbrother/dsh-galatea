/**
 * team：账本规则（名册、消息、看板 revision、做的人不能验收、批准门只追加）；@ 叫醒、提示、排队和三道闸；上升、代录批准、
 * 名册和导出只给对的人；Agent SDK 成员跑着时的提示；上下文段。基础夹具使用宿主/模型替身，资源登记与 finding 归并使用真实工厂，R16 另接真实 Core。例子都是编造的。
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config, apply, inject } from '../index.js'
import { createRefs } from '../../framework/core/refs.js'
import { createProvenance } from '../../framework/core/provenance.js'
import { createExecutors } from '../../framework/core/executors.js'
import { createHooks } from '../../framework/core/hooks.js'
import { createReplies } from '../../framework/core/replies.js'
import { createSizeLimits } from '../../framework/core/size-limits.js'

const SERVICE_KEYS = ['core', 'storageDomain', 'agents', 'tools', 'agentSdk']
const WORK_ROOT = process.platform === 'win32' ? 'D:/demo-work' : '/demo-work'

function memoryTables() {
    const tables = new Map()
    return (name) => {
        if (!tables.has(name)) {
            const rows = new Map()
            tables.set(name, {
                entries: () => [...rows],
                get: id => rows.get(id),
                put: async (id, value) => {
                    // 照真存储的规矩：键只能用字母、数字、_ 和 -（有一版用了冒号，真存储上才报错）。
                    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`per-record key '${id}' is not path-safe`)
                    rows.set(id, structuredClone(value))
                },
                delete: async (id) => { rows.delete(id) },
            })
        }
        return tables.get(name)
    }
}

/** 替身的 DSH：会话归属、投递、附提醒、额度、上游事件。 */
function harness({ findingReducer, config = {}, quota = null, quotaState = 'unknown', sessions = {}, events = {}, groups = [], tables: sharedTables, deliverResult = { status: 'delivered' }, install = true, windowsAclGuard = true, prompt: promptImpl, refsService = createRefs(), sizeLimits, readSteamAppId = async () => ({ ok: true, appId: 0 }) } = {}) {
    const quotaBox = { value: quota, state: quotaState }
    const tools = new Map()
    const listeners = new Map()
    const deliveries = []
    const attached = []
    const reports = []
    const findings = new Map()
    const selections = new Map()
    const report = (kind, detail) => {
        const entry = { kind, ...detail }
        reports.push(entry)
        const update = findingReducer?.(findings, entry, reports.length)
        if (update) findings.set(update.id, update.finding)
    }
    // development_fake：模型边界替身，能力判定、查询及回复钩子使用真实核心工厂。
    const registry = createExecutors({ selectionOf: id => selections.get(id), report })
    const replyTables = memoryTables()
    const hooks = createHooks({ report, replies: createReplies({ table: replyTables }, { readEvents: async () => [], report }), policy: () => ({ unresolvedReply: 'mark' }) })
    const segments = []
    const hookProviders = []
    const policies = []
    let admissionHandlers = null
    let admissionUnregistered = false
    const prompts = []
    /** 向核心声明的推理强度（`core.effort.declare`）和套过推理强度的会话（`core.effort.fit`）。 */
    const efforts = []
    const idleDeclared = []
    const fitted = []
    const handoffs = []
    const routes = new Map()
    // 只读观测包装；重复拒绝、注销及身份保护全部由真实 createRefs 承担。
    const refs = new Map()
    const refRegistrations = []
    const tables = sharedTables ?? memoryTables()
    const owners = new Map(Object.entries(sessions))
    const activeMembers = new Map()
    const waitingRecords = []
    const wakeCalls = []
    let wakeResult = { status: 'nothing' }
    const cleanups = []
    /** core.sessions.on('changed') 的监听者；`bind` 照核心的样子先改归属再通知。 */
    const roleListeners = []
    const caller = { who: { kind: 'session', role: 'hub', sessionId: 'hub-1' } }
    /** 部署前排空的替身：测试里改 `active`；`end()` 照核心的样子补交完（异步）才放开、通知结束的回调。 */
    const drain = {
        active: false,
        blocks: null,
        listeners: new Set(),
        progressListeners: new Set(),
        onEnded(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
        onStartupProgress(fn) { this.progressListeners.add(fn); return () => this.progressListeners.delete(fn) },
        emitStartupProgress() { for (const fn of [...this.progressListeners]) fn() },
        async end(reason = 'manual') {
            await Promise.resolve()
            this.active = false
            for (const fn of [...this.listeners]) fn({ reason, replayed: 0, failed: 0, waiting: 0 })
        },
    }
    let time = 1_000_000
    const provided = {}
    const services = {
        provide: (key, value) => { provided[key] = value },
        core: {
            sizeLimits: createSizeLimits(sizeLimits),
            windowsAclGuard,
            caller: () => caller.who,
            sessionPolicy: { add: (provider) => { policies.push(provider); return () => {} } },
            tool: (definition, meta) => {
                tools.set(definition.name, { definition, meta })
                return () => tools.delete(definition.name)
            },
            declareSource: () => () => {},
            report, executors: registry, hooks,
            settings: { resolve: async (id, name) => {
                const selection = selections.get(id)
                if (name !== 'core.model' || !selection?.provider || !selection?.model) throw new Error(`读不到会话 ${id} 的 ${name}`)
                return { value: `${selection.provider}/${selection.model}`, source: 'session' }
            } },
            deliver: async (to, message) => {
                deliveries.push({ to, ...message })
                if (deliverResult instanceof Error) throw deliverResult
                return typeof deliverResult === 'function' ? deliverResult(to, message) : deliverResult
            },
            // 照核心的规矩：同一会话同一个键只有一份，再附就覆盖；detach 撤掉。
            attach: async (sessionId, key, text) => {
                const index = attached.findIndex(item => item.sessionId === sessionId && item.key === key)
                if (index >= 0) attached.splice(index, 1)
                attached.push({ sessionId, key, text })
            },
            detach: async (sessionId, key) => {
                const index = attached.findIndex(item => item.sessionId === sessionId && item.key === key)
                if (index >= 0) attached.splice(index, 1)
            },
            segment: (definition) => { segments.push(definition) },
            provenance: createProvenance(),
            quota: {
                state: async sessionId => typeof quotaBox.state === 'function' ? quotaBox.state(sessionId) : quotaBox.state,
                detail: async (sessionId) => (quotaBox.value instanceof Error ? Promise.reject(quotaBox.value) : typeof quotaBox.value === 'function' ? quotaBox.value(sessionId) : quotaBox.value),
            },
            turnGate: {
                register: (role, handlers) => { admissionHandlers = handlers; admissionUnregistered = false; return () => { admissionUnregistered = true; admissionHandlers = null } },
                active: () => [...activeMembers].map(([sessionId, executor], turn) => ({ sessionId, turn, executor })),
                waiting: () => waitingRecords.map(value => ({ ...value })), wake: async sessionId => { wakeCalls.push(sessionId); return typeof wakeResult === 'function' ? wakeResult(sessionId) : wakeResult },
            },
            readEvents: async id => events[id] ?? [],
            sessions: {
                teamOf: id => owners.get(String(id)) ?? null,
                hub: () => null,
                membersOf: team => [...owners.entries()].filter(([, value]) => value.team === team).map(([id]) => id),
                on: (event, listener) => { roleListeners.push(listener); return () => roleListeners.splice(roleListeners.indexOf(listener), 1) },
            },
            refs: { ...refsService, register: (kind, fn) => {
                const unregister = refsService.register(kind, fn)
                refs.set(kind, fn)
                refRegistrations.push({ kind, fn, unregister })
                return () => {
                    unregister()
                    if (refs.get(kind) === fn) refs.delete(kind)
                }
            } },
            // 出口登记：groups 里的会话接着用户的群。
            exits: { servedBy: id => (groups.includes(String(id)) ? [{ sessionId: String(id), as: 'group' }] : []) },
            // 上游用户入口的包装：照核心的规矩，排空中不交上游。
            prompt: async (request, attribution) => {
                if (drain.blocks ? drain.blocks(request.sessionId) : drain.active) return { accepted: false, draining: true }
                prompts.push({ ...request, attribution })
                return promptImpl ? promptImpl(request, attribution) : { accepted: true }
            },
            drain,
            effort: {
                declare: (provider) => { efforts.push(provider); return () => {} },
                /** 记下给哪个会话套过推理强度（交消息、面板发话之前）。 */
                fit: async (sessionId) => { fitted.push(sessionId); return { changed: false } },
            },
        },
        storageDomain: { open: async () => ({ table: tables, close() {} }) },
        get: () => undefined,
        on: (event, listener) => {
            const list = listeners.get(event) ?? []
            list.push(listener)
            listeners.set(event, list)
            return () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1) }
        },
        effect: setup => { const cleanup = setup(); if (typeof cleanup === 'function') cleanups.push(cleanup); return cleanup },
        inject: (keys, callback) => callback({
            agentSdk: { addHooks: (provider) => { hookProviders.push(provider); return () => {} } },
            // 上下文模块的交接：记下给哪个会话、哪份文档。
            context: {
                handoff: async (sessionId, document, options) => { handoffs.push({ sessionId, document, options }); return { scheduled: true } },
                idleHandoff: { declare: (provider) => { idleDeclared.push(provider); return () => {} } },
            },
            get: key => (key === 'connection' ? { fetch: { register: (route) => { routes.set(`${route.methods[0]} ${route.path}`, route.fetch); return () => {} } } } : undefined),
            effect: setup => { const cleanup = setup(); if (typeof cleanup === 'function') cleanups.push(cleanup); return cleanup },
        }),
    }
    const ctx = new Proxy(services, {
        get(target, key) {
            if (SERVICE_KEYS.includes(key) && !inject.includes(key)) throw new Error(`cannot get property "${String(key)}" without inject`)
            return target[key]
        },
    })
    const configured = new Config({ queueCheckSeconds: 3600, ...config })
    const mount = () => apply(ctx, configured, { now: () => time, handoffDir: join(tmpdir(), `team-handoffs-${process.pid}`), readSteamAppId })
    if (install) mount()
    const as = (sessionId) => {
        const owner = owners.get(sessionId)
        caller.who = owner === undefined ? { kind: 'session', role: 'hub', sessionId } : { kind: 'session', role: 'team', sessionId }
    }
    const call = async (name, args) => JSON.parse(await tools.get(name).definition.execute(args, {}))
    const emit = (event, ...args) => { for (const listener of listeners.get(event) ?? []) listener(...args) }
    const status = (sessionId, value, executor) => { if (value === 'idle') activeMembers.delete(sessionId); else activeMembers.set(sessionId, executor); emit('agent/status', { agent: { session: { id: sessionId } }, status: value }) }
    const select = (sessionId, seq, data) => { selections.set(sessionId, data); emit('session/event', { id: sessionId }, { type: 'model/selection', seq, data }) }
    return {
        ctx, mount, refsService, refRegistrations, registry, hooks, findings, selections, activeMembers, emit, config: configured,
        tools, tables, deliveries, attached, reports, segments, hookProviders, policies, prompts, owners, call, as, status, select, handoffs, routes, refs, drain, efforts, fitted, idleDeclared, provided, waitingRecords, wakeCalls,
        setWakeResult: value => { wakeResult = value },
        admission: () => admissionHandlers, admissionUnregistered: () => admissionUnregistered,
        dispose: () => { const pending = cleanups.splice(0).reverse().map(cleanup => cleanup()); registry.dispose(); return Promise.all(pending) },
        page: async (method, path, body) => {
            const url = `http://127.0.0.1/api/galatea-team/${path}`
            const response = await routes.get(`${method} /api/galatea-team/${path.split('?')[0]}`)(new Request(url, method === 'GET' ? { method } : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }))
            return { status: response.status, body: await response.json() }
        },
        advance: (ms) => { time += ms },
        bind: (sessionId, team, member) => {
            const from = owners.has(sessionId) ? 'team' : null
            owners.set(sessionId, { team, member })
            for (const listener of [...roleListeners]) listener({ sessionId, from, to: 'team' })
        },
        unbind: (sessionId) => {
            owners.delete(sessionId)
            for (const listener of [...roleListeners]) listener({ sessionId, from: 'team', to: null })
        },
        setQuota: (value) => { quotaBox.value = value },
        setQuotaState: (value) => { quotaBox.state = value },
    }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))
/** 等到条件成立（最多 5 秒）：要等某件事发生时用它，机器忙时 20 毫秒的 settle 不够。 */
async function until(condition, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    if (!condition()) throw new Error(`等待条件超时（${timeoutMs}ms）`)
}
const DEMO = {
    'ses-prod': { team: 'demo', member: 'prod' },
    'ses-code': { team: 'demo', member: 'code' },
    'ses-art': { team: 'demo', member: 'art' },
    'ses-watch': { team: 'demo', member: 'watch' },
}
const ROSTER = {
    prod: { kind: 'producer', runner: 'agent-sdk' },
    code: { kind: 'lead', runner: 'native' },
    art: { kind: 'lead', runner: 'agent-sdk' },
    watch: { kind: 'monitor', runner: 'native' },
    review: { kind: 'reviewer', runner: 'native' },
}

async function demoTeam(options = {}) {
    const h = harness({ sessions: DEMO, ...options })
    await settle()
    h.as('hub-1')
    await h.call('team_roster_set', { team: 'demo', members: ROSTER })
    return h
}


export { harness, memoryTables, settle, until, DEMO, ROSTER, demoTeam, WORK_ROOT }
