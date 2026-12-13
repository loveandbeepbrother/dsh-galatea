import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeReplyCore } from './fake-reply-core.mjs'
import { createProvenance } from '../../../framework/core/provenance.js'

/** 官方 dshHomePath 读取 $DSH_HOME；测试把它指向自己的临时目录。 */
export async function ownedHome(t) {
    const home = await mkdtemp(join(tmpdir(), 'channels-host-'))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    t.after(async () => {
        if (previous === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previous
        await rm(home, { recursive: true, force: true })
    })
    return home
}

/** runtime 的无绑定初始化只需要这些表的读写句柄。 */
function createFakeTable(name, events) {
    const records = new Map()
    return {
        get(key) {
            events.push([`${name}.get`, key])
            return records.get(key)
        },
        entries() {
            events.push([`${name}.entries`])
            return [...records.entries()][Symbol.iterator]()
        },
        keys() {
            return [...records.keys()][Symbol.iterator]()
        },
        async put(key, value) {
            events.push([`${name}.put`, key])
            records.set(key, value)
            events.push([`${name}.put.done`, key])
        },
        update() {
            throw new Error(`unexpected call: ${name}.update must not be used by host tests without bindings`)
        },
        async delete(key) {
            return records.delete(key)
        },
        get size() {
            return records.size
        },
    }
}

export function createFakeDomain(options = {}) {
    const events = []
    const tables = new Map()
    return {
        events: events,
        table(name) {
            // 官方 Domain 只接受 /^[a-z][a-z0-9_]*$/ 的表名：fake 同步这条约束，
            // 表名漂移（如 camel 键）在测试期就明确失败，而不是静默放行。
            if (!/^[a-z][a-z0-9_]*$/.test(name)) {
                throw new TypeError(`invalid domain table name: ${name}`)
            }
            if (!tables.has(name)) tables.set(name, createFakeTable(name, events))
            return tables.get(name)
        },
        async close() {
            events.push(['domain.close'])
            if (options.onClose !== undefined) await options.onClose()
        },
    }
}

export function createFakeContext(options) {
    const effects = []
    const sessionHandlers = []
    const scheduleHooks = []
    // development_fake：默认会话由渠道自己 sessionController.create，本 fixture 只记次数与返回 id；
    // sessionQuery 记录每次观察的 id。
    const workCalls = { observes: [], create: 0 }
    /** 核心角色变化的订阅者（`core.sessions.on('changed')`）：测试按它们模拟换中枢。 */
    const roleListeners = []
    const context = {
        roleListeners,
        // 框架核心的替身：入口要向它声明出处。
        core: {
            provenance: createProvenance({ readEvents: async () => [] }),
            prompt: async () => ({ accepted: true }),
            drain: { active: false, blocks: () => false, onEnded: () => () => {}, onStartupProgress: () => () => {} },
            deliver: async () => ({ status: 'delivered', messageId: 'm' }),
            ...createFakeReplyCore(),
            turnRoute: async () => null,
            declareSource: () => () => {},
            attach: async () => {},
            detach: async () => {},
            pending: () => false,
            exits: { register: () => () => {} },
            quietHours: { inQuiet: () => false, nextEnd: at => at, describe: () => '00:00–08:00（Asia/Shanghai）' },
            timezone: 'Asia/Shanghai',
            quota: { detail: async () => ({ state: 'unknown', since: null, resetsAt: null, window: null, outageId: null, windows: null }) },
            executors: { gatedFailure: async () => false },
            hooks: { on: () => () => {} },
            segment: () => () => {},
            tool(definition, meta) {
                context.tools.register(definition)
                this.toolMetas.set(definition.name, meta)
                return () => {}
            },
            toolMetas: new Map(),
            caller: exec => ({ kind: 'session', sessionId: String(exec?.agent?.session?.id ?? ''), role: 'hub' }),
            sessions: {
                hub: () => options.hub ?? null,
                on: (event, listener) => {
                    if (event !== 'changed') throw new TypeError(event)
                    roleListeners.push(listener)
                    return () => roleListeners.splice(roleListeners.indexOf(listener), 1)
                },
            },
        },
        provides: new Map(),
        sessionHandlers: sessionHandlers,
        scheduleHooks: scheduleHooks,
        sessionController: {
            calls: workCalls,
            async create() {
                workCalls.create += 1
                return { sessionId: 'channel-session' }
            },
        },
        sessionQuery: {
            calls: workCalls,
            async observeSession(id) {
                workCalls.observes.push(id)
                throw new Error('this fixture keeps no main session')
            },
            async readSurface() {
                throw new Error('this fixture keeps no main session')
            },
        },
        sessions: {
            get() {
                return undefined
            },
            async flush() {
                return false
            },
        },
        storageDomain: {
            async open() {
                return options.domain
            },
        },
        credentials: {
            async readRecord() {
                return undefined
            },
            async modifyRecord() {},
            async deleteRecord() {},
        },
        tools: {
            registered: [],
            register(tool) {
                this.registered.push(tool)
                return () => {}
            },
        },
        systemPrompt: {
            contexts: [],
            context(entry) {
                this.contexts.push(entry)
                return () => {}
            },
        },
        logger: { warn() {} },
        effect(callback) {
            const dispose = callback()
            effects.push(dispose)
            return dispose
        },
        provide(name, value) {
            context.provides.set(name, value)
        },
        on(event, handler) {
            if (event === 'schedule/resolve-agent') scheduleHooks.push(handler)
            else sessionHandlers.push({ event: event, handler: handler })
            return () => {}
        },
        inject() {
            // 没有 browser host 提供 connection：条件 inject 一直等下去。
            return new Promise(() => {})
        },
        async dispose() {
            const failures = []
            for (const dispose of effects.splice(0).reverse()) {
                try {
                    await dispose()
                } catch (error) {
                    failures.push(error)
                }
            }
            if (failures.length > 0) throw failures[0]
        },
    }
    return context
}
