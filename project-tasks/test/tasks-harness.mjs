import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { apply, Config } from '../index.js'
import { createClassifier } from '../../framework/core/classify.js'
import { drainDisposition } from '../../framework/core/deliver.js'
import { defaultReply } from '../../framework/core/outcome.js'
import { createTools } from '../../framework/core/tools.js'
import { createSettings } from '../../framework/core/settings.js'
import { createExecutors } from '../../framework/core/executors.js'
import { createHooks } from '../../framework/core/hooks.js'
import { createReplies } from '../../framework/core/replies.js'
import { createSizeLimits } from '../../framework/core/size-limits.js'

const MAIN = 'session-main'
const { declarationOf } = createClassifier({ report() {} })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 只模拟本插件用到的 Host 表面：会话、项目、存储、事件，和框架核心（放进会话、额度、出口通知、工具声明、调用方与角色）。
 * 核心的真实行为另有 `framework.test.mjs` 接真的核心核对。
 * @param options.notice - 出口通知的回答；给了就当项目会话由出口接着（`served` 可以另给接着的会话）。
 * @param options.place - 放进会话的回答（默认照常放进去）。
 */
async function harness({ findingReducer, projectDir, reconcileDelayMs = 1_000_000, notice, served, projectSessions = [], quota, place, reflection, context, projectOf = () => null, selectionOf, beforeApply, sizeLimits, config: extra = {} } = {}) {
    const events = new Map()
    const agents = new Map()
    const handlers = new Map()
    const eventListeners = new Map()
    const tools = new Map()
    const records = new Map()
    const renamed = []
    const delivered = []
    const refs = new Map()
    const notices = []
    const reports = []
    const assigned = []
    const toolMeta = new Map()
    const roles = new Map([[MAIN, 'hub']])
    const labels = new Map(projectSessions.filter(item => item.label !== undefined).map(item => [item.id, item.label]))
    // development_fake Host 仍使用真实核心工具包装，授权规则不在替身里重写。
    const coreTools = createTools({
        roleOf: id => roles.get(String(id)) ?? null,
        headerOf: id => agents.get(String(id))?.session.header,
        externalOf: () => undefined,
    })
    const segments = new Map()
    const servedIds = new Set(notice === undefined ? [] : (served ?? projectSessions.map(item => item.id)))
    const titles = new Map(projectSessions.map(item => [item.id, item.title]))
    let seq = 0
    const push = (sessionId, type, data) => {
        if (!events.has(sessionId)) events.set(sessionId, [])
        events.get(sessionId).push({ type, seq: ++seq, time: Date.now(), data })
    }
    const makeAgent = (sessionId) => {
        const agent = {
            session: { id: sessionId, header: {} },
            selected: null,
            inbox: [],
            cancels: 0,
            model: { select: (selection) => { agent.selected = selection } },
            followup: (message) => {
                agent.inbox.push(message)
                push(sessionId, 'agent/inbox/spliced', { inserted: [message] })
            },
            cancel: () => { agent.cancels += 1 },
        }
        // 原有断言按数组读队列；同时给归档检查提供 Host 的两边收件箱视图。
        Object.defineProperties(agent.inbox, { nextTurn: { value: agent.inbox }, nextStep: { value: [] } })
        agents.set(sessionId, agent)
        return agent
    }
    const main = makeAgent(MAIN)
    const workspace = { id: 'ws-1', title: '示例书', path: projectDir ?? tmpdir(), sessionIds: projectSessions.map(item => item.id) }
    const workspaces = [workspace]
    const view = item => ({ workspaceId: item.id, title: item.title, path: item.path, sessionIds: item.sessionIds })
    // development_fake：记录标记和调用，不连接真实 Host。
    const workspaceRegistry = {
        archivedSessionIds: [],
        get: id => workspaces.find(item => item.id === id),
        list: () => workspaces,
        async archiveSession(sessionId, ...options) {
            assert.equal(options.length, 0, '归档不得要求 Host 停止活动')
            assert.ok(agents.has(sessionId), '只归档测试创建过的会话')
            if (!this.archivedSessionIds.includes(sessionId)) this.archivedSessionIds.push(sessionId)
        },
        async unarchiveSession(sessionId) {
            assert.ok(this.archivedSessionIds.includes(sessionId), '只对已归档的会话取消归档')
            this.archivedSessionIds = this.archivedSessionIds.filter(id => id !== sessionId)
        },
    }
    const services = {
        workspaceRegistry,
        workspaceController: {
            create: async ({ path }) => {
                const existing = workspaces.find(item => resolve(item.path) === resolve(path))
                if (existing !== undefined) return { workspace: view(existing), created: false }
                const made = { id: `ws-${workspaces.length + 1}`, title: path.split(/[\/]/).pop(), path: resolve(path), sessionIds: [] }
                workspaces.push(made)
                return { workspace: view(made), created: true }
            },
            rename: async ({ workspaceId, title }) => {
                const item = workspaces.find(candidate => candidate.id === workspaceId)
                item.title = title
                return { workspace: view(item) }
            },
        },
        sessionController: {
            // development_fake：菜单由样本 provider 产出，不连接真实提供方。
            modelCatalog: async () => ({ groups: [
                { id: 'agent-sdk', models: [{ id: 'opus' }, { id: 'sonnet' }] },
                { id: 'demo', models: [{ id: 'demo-model' }] },
                { id: 'openai-codex', models: [{ id: 'sample-sol' }] },
            ] }),
            create: async ({ workspaceId, sessionId }) => {
                const owner = workspaces.find(item => item.id === workspaceId)
                assert.ok(owner, `workspace ${workspaceId}`)
                makeAgent(sessionId)
                owner.sessionIds.push(sessionId)
                return { sessionId }
            },
            rename: async (request) => { renamed.push(request); titles.set(request.sessionId, request.title) },
            list: async () => ({ items: workspaces.flatMap(item => item.sessionIds).map(sessionId => ({ sessionId, running: false, updatedAt: 1, projections: { values: { title: titles.get(sessionId) ?? 't' } } })) }),
            // 公开的取 Agent：取不到时交回 `{ error }`，不抛。
            resolveAgent: async (sessionId) => {
                const agent = agents.get(String(sessionId))
                return agent === undefined ? { error: new Error('not found') } : { agent }
            },
        },
    }
    const disposers = []
    let applyWorkspaceRegistry
    let disposeWorkspaceRegistry
    const setWorkspaceRegistryReady = (ready) => {
        if (ready === (services.workspaceRegistry !== undefined)) return
        if (!ready) {
            disposeWorkspaceRegistry?.()
            disposeWorkspaceRegistry = undefined
            delete services.workspaceRegistry
            return
        }
        services.workspaceRegistry = workspaceRegistry
        applyWorkspaceRegistry?.()
    }
    const provided = {}
    /** 这条消息（按编号）已经在会话里了：收件箱或日志里有。 */
    const placedBefore = (sessionId, id) => id !== undefined && ((agents.get(sessionId)?.inbox ?? []).some(message => message.id === id)
        || (events.get(sessionId) ?? []).some(event => event.data?.id === id || (event.data?.inserted ?? []).some(message => message.id === id)))
    let nextId = 0
    /** 向核心声明的推理强度（`core.effort.declare`）。 */
    const efforts = []
    /** 登记在核心收窄策略里的声明（`core.sessionPolicy.add`）。 */
    const policies = []
    const roleListeners = new Set()
    const findings = new Map()
    const core = {
        sizeLimits: createSizeLimits(sizeLimits),
        // development_fake：真正的待换目标、审计与兑现由 framework.test.mjs 核对。
        models: { scheduleNext: async () => {}, cancelNext: async () => ({ cleared: false }) },
        sessionPolicy: { add: (provider) => { policies.push(provider); return () => {} } },
        effort: {
            declare: (provider) => { efforts.push(provider); return () => {} },
            /** 按场景的推理强度：demo 模型支持推理强度，任务会话 high、别的 xhigh。 */
            pick: async (sessionId, { model }) => (model === 'demo-model' ? (String(sessionId).startsWith('session-task-') ? 'high' : 'xhigh') : undefined),
        },
        caller: exec => coreTools.caller(exec),
        sessions: {
            roleOf: id => roles.get(String(id)) ?? null,
            isStoredDuty: id => roles.get(String(id)) === 'duty',
            labelOf: id => labels.get(String(id)) ?? null,
            projectOf: id => projectOf(String(id)),
            withRole: role => [...roles].filter(([, value]) => value === role).map(([id]) => id),
            on: (_name, listener) => { roleListeners.add(listener); return () => roleListeners.delete(listener) },
            assign: async (id, role, { label, by }) => {
                roles.set(String(id), role)
                if (label === undefined) labels.delete(String(id))
                else labels.set(String(id), label)
                assigned.push({ sessionId: String(id), role, label, by })
                for (const listener of roleListeners) listener({ sessionId: String(id), to: role })
            },
        },
        deliver: async (to, message) => {
            const answer = place?.(to, message)
            if (answer !== undefined) return answer
            const sessionId = to === 'hub' ? MAIN : to
            const agent = agents.get(sessionId)
            if (agent === undefined) return { status: 'unavailable', reason: `会话 ${to} 取不到` }
            if (placedBefore(sessionId, message.id)) return { status: 'duplicate', messageId: message.id }
            const id = message.id ?? `m-${++nextId}`
            delivered.push({ to, ...message })
            agent.followup({ id, role: 'user', content: [{ type: 'text', text: message.text }], source: { ...message.source, speaker: message.speaker, ...message.reply === undefined ? {} : { reply: message.reply } } })
            return { status: 'delivered', messageId: id }
        },
        quota: { state: async () => quota?.value.state ?? 'unknown' },
        waits: { unsettled: () => [] },
        drain: { hasPendingHeld: () => false, discardable: message => drainDisposition(message, declarationOf) === 'discard' },
        /** 普通轮次直接使用核心默认规则；专项结果分类由调用方另测。 */
        replyOf: async (sessionId, turn, sessionEvents) => defaultReply(sessionEvents, turn),
        exits: {
            servedBy: id => (servedIds.has(id) ? [{ exit: 'qq', sessionId: id, as: 'group' }] : []),
            notify: async (sessionIds, request) => {
                notices.push({ sessionIds, ...request })
                return notice(request)
            },
        },
        declareSource: () => () => {},
        segment: (definition) => { segments.set(definition.name, definition); return () => segments.delete(definition.name) },
        refs: { register: (kind, fn) => { refs.set(kind, fn); return () => refs.delete(kind) } },
        tool: (definition, meta) => {
            toolMeta.set(definition.name, meta)
            return coreTools.register({ register(wrapped) {
                tools.set(wrapped.name, wrapped)
                return () => tools.delete(wrapped.name)
            } }, definition, meta)
        },
        report: (kind, detail) => {
            const entry = { kind, ...detail }
            reports.push(entry)
            const update = findingReducer?.(findings, entry, reports.length)
            if (update) findings.set(update.id, update.finding)
        },
    }
    // development_fake：不手写资源结论，模型边界替身接真实登记、校验与查询。
    const registry = createExecutors({ selectionOf: selectionOf ?? (id => agents.get(id)?.selected), report: core.report })
    core.executors = registry
    const replyTables = new Map()
    const replies = createReplies({ table: name => {
        if (!replyTables.has(name)) replyTables.set(name, new Map())
        const rows = replyTables.get(name)
        return { get: id => rows.get(id), put: async (id, row) => rows.set(id, row), entries: () => rows.entries(), delete: async id => rows.delete(id) }
    } }, { readEvents: async id => events.get(id) ?? [], report: core.report })
    core.hooks = createHooks({ replies, policy: () => ({ unresolvedReply: 'mark' }), logger: { warn() {} }, report: core.report })
    // development_fake 内存表承接真实设置服务，避免在替身里重写项目继承。
    const settingTables = new Map()
    core.settings = createSettings({ table: name => {
        if (!settingTables.has(name)) settingTables.set(name, new Map())
        const rows = settingTables.get(name)
        return { get: key => rows.get(key), put: async (key, value) => rows.set(key, structuredClone(value)), delete: async key => rows.delete(key) }
    } }, { sessions: core.sessions, sessionExists: id => agents.has(id), projectExists: id => services.workspaceRegistry.get(id) !== undefined, report: core.report })
    const ctx = {
        core,
        agents: { get: id => agents.get(String(id)) },
        sessions: { flush: async () => true },
        sessionQuery: {
            observeSession: async (id) => {
                if (!events.has(String(id))) throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
                return { events: events.get(String(id)), dispose() {} }
            },
        },
        storageDomain: {
            open: async () => ({
                table: () => ({
                    get: key => records.get(key),
                    entries: () => records.entries(),
                    put: async (key, value) => { records.set(key, structuredClone(value)) },
                }),
                close() {},
            }),
        },
        on: (name, handler) => {
            if (!eventListeners.has(name)) eventListeners.set(name, new Set())
            const listeners = eventListeners.get(name)
            listeners.add(handler)
            handlers.set(name, (...args) => Promise.all([...listeners].map(listener => listener(...args))))
            return () => { listeners.delete(handler); if (listeners.size === 0) handlers.delete(name) }
        },
        effect: (fn) => { disposers.push(fn()) },
        provide: (name, value) => { provided[name] = value },
        get: name => services[name],
        // 后台思考只在测试要的时候在：交来的事实行记进 contributed。
        inject: (names, apply) => {
            if (names.includes('workspaceRegistry')) {
                applyWorkspaceRegistry = () => apply({ workspaceRegistry, effect: fn => { disposeWorkspaceRegistry = fn() } })
                if (services.workspaceRegistry !== undefined) applyWorkspaceRegistry()
                disposers.push(() => disposeWorkspaceRegistry?.())
            }
            if (names.includes('reflection') && reflection !== undefined) {
                apply({ reflection, effect: (fn) => { disposers.push(fn()) } })
            }
            if (names.includes('context') && context !== undefined) {
                apply({ context, effect: (fn) => { disposers.push(fn()) } })
            }
        },
        logger: { warn: () => {} },
    }
    // 默认使用菜单项；各模型的推理强度与资源保险仍按原场景核对。
    const config = new Config({ defaultModel: 'agent-sdk/opus', reconcileDelayMs, ...extra })
    beforeApply?.({ core, registry, roles, services })
    apply(ctx, config)
    let calls = 0
    const call = async (tool, args, caller = main, callId = `call-${++calls}`) => JSON.parse(await tools.get(tool).execute(args, {
        agent: caller,
        callId,
        signal: new AbortController().signal,
    }))
    /** 任务会话开始一轮：取用输入。 */
    const startTurn = (sessionId) => {
        const agent = agents.get(sessionId)
        const turn = (events.get(sessionId) ?? []).filter(event => event.type === 'turn/start').length + 1
        push(sessionId, 'turn/start', { turn })
        for (const message of [...agent.inbox.splice(0), ...agent.inbox.nextStep.splice(0)]) push(sessionId, 'user/message', message)
        return turn
    }
    /** 让任务会话完成一轮：没开始就先开始，然后回复、结束，并发出 turn/end。 */
    const endTurn = (sessionId, reply, reason = 'completed') => {
        const list = events.get(sessionId) ?? []
        const opened = list.filter(event => event.type === 'turn/start').length
        const closedTurns = list.filter(event => event.type === 'turn/end').length
        const turn = opened > closedTurns ? opened : startTurn(sessionId)
        push(sessionId, 'assistant/message', { turn, message: { content: [{ type: 'text', text: reply }] } })
        push(sessionId, 'turn/end', { turn, reason: { kind: reason } })
        handlers.get('session/event')({ id: sessionId }, { type: 'turn/end' })
    }
    const finishTurn = async (...args) => {
        endTurn(...args)
        await sleep(650)
    }
    /** 放进中枢的（回报）。 */
    const toMain = () => delivered.filter(item => item.to === MAIN)
    return { segments, efforts, policies, ctx, config, registry, findings, handlers, roleListeners, labels, provided, tools, toolMeta, call, records, agents, main, events, renamed, toMain, delivered, refs, notices, reports, assigned, roles, startTurn, endTurn, finishTurn, makeAgent, workspaceRegistry, setWorkspaceRegistryReady,
        dispose: () => { const pending = disposers.map(fn => fn?.()); registry.dispose(); return Promise.all(pending) } }
}


export { harness, sleep }
