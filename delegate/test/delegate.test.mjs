// @runs-on: both
/**
 * 派活：任务层（模型和路由的解析、并发上限、结果和用量、交回、取消、Host 重启标 lost、状态）；路由登记和派前钩子；
 * native 路由（目录权限、空父会话、子会话建好时同步设好权限预设、审批和工具、结束后归档）。
 * 子代理服务、预设、审批、别的插件的路由都是替身。例子都是编造的。
 */
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { writeFile as writeFileAsync } from 'node:fs/promises'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { ACL_PATH_ENV, Config, apply, createAclChecker, inject, reportText, unknownRoutes, usageOf } from '../index.js'
import { createCodexCliRoute, quote, usageFromEvents } from '../routes/codex-cli.js'
import { createNativeRoute } from '../routes/native.js'

import { createWaits } from '../../framework/core/waits.js'
import { describeError, worktreeWriters } from '@loveandbeepbrother/dsh-galatea/executor'

const WORKDIR = await mkdtemp(join(tmpdir(), 'delegate-'))
const active = new Set()
afterEach(async () => {
    for (const h of active) await h.dispose()
    active.clear()
})

/** 替身的上下文：工具、存储、事件、核心的 deliver/report/caller。 */
const SERVICE_KEYS = ['core', 'storageDomain', 'agents', 'tools']

function harness({ who = { kind: 'session', role: 'hub', sessionId: 'main' }, config = {}, services = {}, checkAcl = async () => ({ ok: true }), stored = [], childEvents = [], deps = {}, waitTables = new Map(), endedHook, saveHook, waitSaveHook } = {}) {
    const tools = new Map()
    const records = new Map(stored.map(job => [job.jobId, job]))
    const listeners = new Map()
    const reports = []
    const deliveries = []
    const caller = { who }
    const provided = {}
    const resolvers = new Map()
    const drainListeners = new Set()
    const disposers = []
    let time = 1_000
    const waitDomain = { table(name) {
        if (!waitTables.has(name)) waitTables.set(name, new Map())
        const rows = waitTables.get(name)
        return { entries: () => [...rows], get: id => rows.get(id), put: async (id, row) => {
            await waitSaveHook?.(name, row)
            rows.set(id, structuredClone(row))
        } }
    } }
    // 真等待服务，只有时钟、存储和末端投递是 development_fake。
    const waits = createWaits(waitDomain, {
        now: () => time, timers: { set: () => 1, clear() {} },
        report: (kind, detail) => reports.push({ kind, ...detail }),
        deliver: async (sessionId, message) => { deliveries.push({ sessionId, ...message }); return { status: 'delivered' } },
    })
    const registrations = []
    const declarations = new Map()
    const services_ = {
        core: {
            windowsAclGuard: true,
            caller: () => caller.who,
            waits: {
                ...waits,
                declareKind(definition) {
                    declarations.set(definition.kind, definition)
                    const undo = waits.declareKind(definition)
                    return () => { declarations.delete(definition.kind); undo() }
                },
                async register(args, who) {
                    const id = await waits.register(args, who)
                    registrations.push({ args, who: structuredClone(who), id })
                    return id
                },
                ended: (...args) => endedHook ? endedHook(...args) : waits.ended(...args),
            },
            tool: (definition, meta) => {
                tools.set(definition.name, { definition, meta })
                return () => tools.delete(definition.name)
            },
            declareSource: () => () => {},
            report: (kind, detail) => reports.push({ kind, ...detail }),
            readEvents: async () => childEvents,
            deliver: async (sessionId, message) => {
                deliveries.push({ sessionId, ...message })
                return { status: 'delivered' }
            },
            refs: {
                register: (kind, resolve) => { resolvers.set(kind, resolve); return () => resolvers.delete(kind) },
            },
            /** 部署前排空的替身：测试里改 `active`。 */
            drain: {
                active: false,
                onBegin(fn) { drainListeners.add(fn); return () => drainListeners.delete(fn) },
                begin() { this.active = true; for (const fn of [...drainListeners]) fn() },
                end() { this.active = false },
            },
            /** 按场景的推理强度：demo-other 这个模型支持推理强度，子会话用默认档 high；别的模型不支持。 */
            effort: { pick: async (_sessionId, { model }) => (model === 'demo-other' ? 'high' : undefined) },
        },
        storageDomain: { open: async () => ({ table: () => ({ entries: () => [...records], get: id => records.get(id), put: async (id, value) => { await saveHook?.(id, value); records.set(id, value) } }), close() {} }) },
        agents: { get: id => ({ session: { id } }) },
        tools: { definitions: () => [{ name: 'assistant_channel_send' }, { name: 'assistant_memory_write' }, { name: 'read' }] },
        get: key => services[key],
        on: (event, listener) => listeners.set(event, listener),
        effect: setup => { const undo = setup(); if (typeof undo === 'function') disposers.push(undo); return undo },
        provide: (key, value) => { provided[key] = value },
    }
    // 照 cordis 的规矩：没在 inject 里声明的服务，一读就抛错（有一版读了没声明的 agents，真环境里才出错）。
    const ctx = new Proxy(services_, {
        get(target, key) {
            if (SERVICE_KEYS.includes(key) && !inject.includes(key)) throw new Error(`cannot get property "${String(key)}" without inject`)
            return target[key]
        },
    })
    const parsed = new Config({ models: { ds: { provider: 'demo-provider', model: 'demo-fast' }, reviewer: { provider: 'demo-provider', model: 'demo-review', modes: ['read-only'] } }, ...config })
    apply(ctx, parsed, { checkWorktree: async () => ({ ok: true }), checkAcl, now: () => 1_000, ...deps })
    const call = async (name, args) => JSON.parse(await tools.get(name).definition.execute(args, {}))
    const h = { ctx, tools, records, listeners, reports, deliveries, caller, call, provided, resolvers, drainListeners,
        waits, waitTables, declarations, registrations, advance: ms => { time += ms },
        async dispose() { for (const undo of disposers.splice(0).reverse()) undo(); await waits.dispose(); active.delete(h) },
    }
    active.add(h)
    return h
}

/** 替身的子代理服务：起子会话时按真服务的顺序触发 agent/created，结果由测试给。 */
function subagentsFor(h, { result = Promise.resolve({ output: [{ type: 'text', text: '改好了，测试通过' }] }), onStart, queuedAfterResult = false, dispose = async () => {} } = {}) {
    const started = []
    const agentOf = id => ({ session: { id }, ctx: { tools: { restrict: (spec) => { started.at(-1).restricted = spec } } } })
    return {
        started,
        service: {
            interrupt: (childId, authority) => { started.at(-1).interrupted = { childId, authority } },
            startActivation: async (spec) => {
                // 和上游 0.2.2-rc.5 一样：参数平铺，直接读 spec.parent（没有 request 这层）。
                if ('request' in spec || spec.parent?.session === undefined) throw new TypeError('startActivation 的参数要平铺，带 parent')
                const run = { spec, active: true, queued: true }
                started.push(run)
                Promise.resolve(result).then(() => { run.active = false; run.queued = queuedAfterResult }, () => { run.active = false; run.queued = queuedAfterResult })
                onStart?.(spec)
                h.listeners.get('agent/created')({ agent: agentOf(spec.childId) })
                return { childId: spec.childId, result, dispose: () => dispose(run) }
            },
        },
    }
}

function wire(h, options = {}) {
    const settings = []
    const subagents = subagentsFor(h, options)
    const carriers = []
    const archived = [], archiveCalls = []
    h.ctx.get = key => ({
        workspaceRegistry: { archiveSession: async (id, archiveOptions) => {
            archiveCalls.push({ id, options: archiveOptions })
            const run = subagents.started.find(run => run.spec.childId === id)
            if ((run?.active || run?.queued) && archiveOptions?.stopActivity !== true) {
                throw Object.assign(new Error('development_fake_session_active'), { name: 'WorkspaceActiveSessionError' })
            }
            await options.onArchive?.(id, archiveOptions)
            if (run && archiveOptions?.stopActivity === true) {
                if (!options.keepActiveOnArchive) run.active = false
                run.queued = false
            }
            archived.push(id)
        } },
        subagents: subagents.service,
        sessionController: {
            create: async (request) => {
                carriers.push(request)
                return { sessionId: `carrier-${carriers.length}` }
            },
            resolveAgent: async id => ({ agent: { session: { id, header: { cwd: options.carrierCwd ?? carriers.at(-1).cwd } } } }),
        },
        permissionPresets: { set: (session, mode) => settings.push(['preset', session.id, mode]) },
        approval: { setPolicy: (agent, policy) => settings.push(['approval', agent.session.id, policy]) },
    })[key]
    return { settings, subagents, carriers, archived, archiveCalls }
}

function wireDiskSessions(t, h, options = {}) {
    const base = mkdtempSync(join(tmpdir(), 'development_fake_delegate_sessions-'))
    const root = join(base, 'sessions')
    const paths = new Map(), agents = new Map(), sessions = new Map(), unarchived = [], lifecycle = []
    const writeSession = (id, dir = join(root, 'cwd-bucket', id)) => {
        const file = join(dir, 'events.jsonl')
        mkdirSync(dir, { recursive: true })
        writeFileSync(file, '{"type":"development_fake"}\n')
        paths.set(id, file)
        return dir
    }
    mkdirSync(root)
    t.after(() => rm(base, { recursive: true, force: true }))
    const wired = wire(h, {
        ...options,
        onStart(spec) {
            writeSession(spec.childId)
            agents.set(spec.childId, { session: { id: spec.childId } })
            options.onStart?.(spec)
        },
        async dispose(run) {
            await options.dispose?.(run)
            lifecycle.push('child-disposed')
            agents.delete(run.spec.childId)
        },
    })
    const get = h.ctx.get
    const registry = get('workspaceRegistry')
    h.ctx.get = key => ({
        agents: {
            get: id => agents.get(id),
            async create({ sessionId, meta }) {
                writeSession(sessionId)
                const agent = { session: { id: sessionId, header: { cwd: meta.cwd } } }
                agents.set(sessionId, agent)
                return { agent, async dispose() {
                    await options.carrierDispose?.(sessionId)
                    lifecycle.push('parent-disposed')
                    agents.delete(sessionId)
                } }
            },
        },
        sessions,
        sessionPersistence: {
            config: { root },
            stat: async id => existsSync(paths.get(id) ?? '') ? { location: { kind: 'jsonl', path: paths.get(id) } } : undefined,
        },
        sessionQuery: { listSessions: async () => options.listSessions?.() ?? [] },
        workspaceRegistry: { ...registry, async unarchiveSession(id) {
            unarchived.push(id)
            options.onUnarchive?.(id)
        } },
    })[key] ?? get(key)
    const readEvents = h.ctx.core.readEvents
    h.ctx.core.readEvents = async id => existsSync(paths.get(id) ?? '') ? readEvents(id) : []
    return { ...wired, base, root, paths, agents, sessions, unarchived, lifecycle, writeSession }
}

async function waitFor(predicate, message) {
    const limit = Date.now() + 2_000
    while (!predicate() && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(predicate(), message)
}

/** 别的插件的路由（替身）：`start` 交回的 `done` 由测试控制，`signal` 中止时 reject；记下 cleanup 调用。 */
function fakeRoute(name, { available = { ok: true }, cleanupError } = {}) {
    const calls = { started: [], cleaned: [], finish: null }
    const route = {
        name,
        available: () => available,
        async check() {},
        async start(input) {
            calls.started.push(input)
            const done = new Promise((resolve, reject) => {
                calls.finish = resolve
                input.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
            })
            done.catch(() => {})
            return { done }
        },
        usage: async () => ({ inputTokens: 5, cacheReadTokens: 6, outputTokens: 7, steps: 1 }),
        async cleanup(record) {
            calls.cleaned.push(record.jobId)
            if (cleanupError !== undefined) throw new Error(cleanupError)
        },
    }
    return { route, calls }
}

const settle = async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const h of active) { h.advance(10_000); await h.waits.sweep() }
}
/** 拒绝的结果：先挂一个空的 catch，免得在被 await 之前算成未处理的拒绝。 */
const rejected = (error) => {
    const promise = Promise.reject(error)
    promise.catch(() => {})
    return promise
}
const twoRoutes = name => ({ routes: { native: { enabled: true }, [name]: { enabled: true } } })

test('子会话第一轮激活前已绑定测试工具；非派活、别的子会话、只读任务不能借用', async () => {
    const h = harness({ config: { native: { allowTools: ['assistant_test_run'] } } })
    let first, firstWho
    const result = new Promise(() => {})
    const { subagents } = wire(h, { result, onStart(spec) {
        const tool = h.tools.get('assistant_test_run')
        const who = { kind: 'session', sessionId: 'development_fake-carrier', viaSubagent: { sessionId: spec.childId } }
        assert.equal([...h.records.values()].at(-1).childSessionId, spec.childId, '激活前已保存子会话号')
        assert.equal(tool.meta.subagent, true)
        assert.equal(tool.meta.allow(who), [...h.records.values()].at(-1).mode === 'workspace-write')
        if ([...h.records.values()].at(-1).mode === 'workspace-write') {
            firstWho = who
            h.caller.who = who
            first = h.call('assistant_test_run', { package: 'galatea/sample' })
        }
    } })
    await h.call('assistant_delegate', { model: 'ds', task: 'development_fake-test', cwd: WORKDIR, mode: 'workspace-write' })
    assert.match((await first).failures, /没配置/)
    const tool = h.tools.get('assistant_test_run')
    for (const who of [{ kind: 'session', role: 'hub' }, { viaSubagent: { sessionId: 'development_fake-other' } }]) {
        assert.equal(tool.meta.allow(who), false)
        h.caller.who = who
        await assert.rejects(h.call('assistant_test_run', { package: 'galatea/sample' }), /只有正在跑/)
    }
    h.caller.who = { kind: 'session', role: 'hub', sessionId: 'main' }
    await h.call('assistant_delegate', { model: 'ds', task: 'development_fake-read', cwd: WORKDIR })
    assert.equal(tool.meta.allow({ viaSubagent: { sessionId: subagents.started.at(-1).spec.childId } }), false)
    await h.call('assistant_delegate_cancel', { jobId: [...h.records.keys()][0] })
    assert.equal(tool.meta.allow(firstWho), false)
})

test('原生可写派活从准入占到子会话收尾，重叠派活和补权报告写入者', { timeout: 10000 }, async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'development_fake_exclusive-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const h = harness()
    const work = Promise.withResolvers(), archiving = Promise.withResolvers(), archived = Promise.withResolvers()
    wire(h, { result: work.promise, onArchive(id) { if (id.startsWith('session-')) { archiving.resolve(); return archived.promise } } })
    const args = { model: 'ds', task: 'development_fake', mode: 'workspace-write', cwd }
    const writers = worktreeWriters(h.ctx.core)
    const release = writers.begin(cwd, 'development_fake_team_writer')
    try { await assert.rejects(h.call('assistant_delegate', args), /development_fake_team_writer/) }
    finally { release() }
    const first = await h.call('assistant_delegate', args)
    try {
        await assert.rejects(h.call('assistant_delegate', args), new RegExp(first.jobId))
        assert.match(writers.conflict(cwd, { exclusive: true }), new RegExp(first.jobId))
        work.resolve({ output: [] })
        await archiving.promise
        await assert.rejects(h.call('assistant_delegate', args), new RegExp(first.jobId))
    } finally { archived.resolve() }
    await waitFor(() => h.records.get(first.jobId)?.state === 'done' && !writers.conflict(cwd), '清理完成后释放工作树')
    const again = await h.call('assistant_delegate', args)
    assert.notEqual(again.jobId, first.jobId)
    while (h.records.get(again.jobId)?.state !== 'done') await new Promise(resolve => setImmediate(resolve))
})

for (const timeout of [false, true]) test(`归档先返回，原生可写等实际收尾（${timeout ? '未确认' : '已确认'}）`, { timeout: 5000 }, async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'development_fake_stopping-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const h = harness({ config: { maxConcurrent: 1 }, deps: { nativeStopWaitMs: timeout ? 10 : 4000 } })
    const end = Promise.withResolvers()
    const { archived, subagents } = wire(h, { result: end.promise, dispose: () => end.promise, keepActiveOnArchive: true })
    const args = { model: 'ds', task: 'development_fake', mode: 'workspace-write', cwd }
    const first = await h.call('assistant_delegate', args)
    await h.call('assistant_delegate_cancel', { jobId: first.jobId })
    while (!archived.includes(first.parentSessionId)) await new Promise(resolve => setImmediate(resolve))
    assert.equal(subagents.started[0].active, true, '归档返回时这一轮仍活着')
    const writers = worktreeWriters(h.ctx.core)
    try {
        await settle()
        await assert.rejects(h.call('assistant_delegate', args), /有 .*任务在跑|工作树有写入者/)
        assert.match(writers.conflict(cwd), new RegExp(first.jobId))
        if (timeout) {
            assert.equal(h.records.get(first.jobId).state, 'cancelled')
            await assert.rejects(h.call('assistant_delegate', args), new RegExp(first.jobId))
            assert.ok((await h.call('assistant_delegate', { ...args, mode: 'read-only' })).jobId, '未确认也不再占并发额度')
        }
    } finally { end.resolve({ output: [] }) }
    await settle()
    if (timeout) assert.match(writers.conflict(cwd), new RegExp(first.jobId), '超时后即使迟到也保留到本 Host 结束')
    else assert.notEqual((await h.call('assistant_delegate', args)).jobId, first.jobId)
})

test('配置：默认只开 native；路由名不写死；native 的预设和放行工具在 native 下；模型别名默认为空', () => {
    const config = new Config({})
    assert.deepEqual(config.routes, { native: { enabled: true } })
    assert.equal(config.defaultRoute, 'native')
    assert.equal(config.native.preset, 'delegate')
    assert.equal(config.native.worktreeParent, '')
    assert.deepEqual(config.native.allowTools, [])
    assert.deepEqual(config.models, {})
    assert.equal(new Config(twoRoutes('demo-route')).routes['demo-route'].enabled, true)
})

test('模型和路由：别名、provider/model 都认；不认识的别名写明配法；不认识、没开、用不了的路由和模型不许的模式明确报错', async () => {
    {
        const h = harness()
        wire(h)
        await assert.rejects(h.call('assistant_delegate', { model: 'nope', task: '做一件事', cwd: WORKDIR }), /配置的别名：ds、reviewer[\s\S]*provider\/model[\s\S]*models 里加/)
        await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, route: 'codex-cli' }), /路由 codex-cli 没开/)
        await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, route: 'nope' }), /没有路由 nope；已登记的：native、codex-cli/)
        await assert.rejects(h.call('assistant_delegate', { model: 'reviewer', task: '改一下', cwd: WORKDIR, mode: 'workspace-write' }), /只能用 read-only/)
        await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '  ', cwd: WORKDIR }), /task 不能为空/)
        await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: 'relative/dir' }), /绝对路径/)
        const off = harness({ config: { routes: { native: { enabled: false } } } })
        wire(off)
        await assert.rejects(off.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR }), /路由 native 没开/)
        const missing = harness({ config: twoRoutes('codex-cli'), deps: { codexCli: { platform: 'linux', execFile: (_file, _args, _options, callback) => callback(new Error('spawn codex ENOENT')) } } })
        wire(missing)
        await settle()
        await assert.rejects(missing.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, route: 'codex-cli' }), /现在用不了：起不来 codex/)
        const codex = harness({ config: twoRoutes('codex-cli'), deps: { codexCli: { platform: 'linux', execFile: (_file, _args, _options, callback) => callback(null, 'codex-cli 9.9.9\n') } } })
        wire(codex)
        await settle()
        await assert.rejects(codex.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, route: 'codex-cli' }), /只接 Codex 自己的模型[\s\S]*demo-provider/)
        const bare = harness({ config: { models: {} } })
        wire(bare)
        await assert.rejects(bare.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR }), /还没配/)
        const direct = harness()
        const { subagents } = wire(direct)
        const started = await direct.call('assistant_delegate', { model: 'demo-provider/demo-other', task: '做一件事', cwd: WORKDIR })
        assert.equal(started.model, 'demo-provider/demo-other')
        assert.deepEqual(subagents.started[0].spec.agentOptions, { provider: 'demo-provider', model: 'demo-other', reasoningEffort: 'high' }, '推理强度起的时候就带上')
    }

    // 路由没开、用不了都报清楚；接口不全的路由登记不上
    {
        const h = harness()
        wire(h)
        h.provided.delegate.registerRoute(fakeRoute('demo-off').route)
        await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, route: 'demo-off' }), /路由 demo-off 没开/)
        const u = harness({ config: twoRoutes('demo-down') })
        wire(u)
        u.provided.delegate.registerRoute(fakeRoute('demo-down', { available: { ok: false, reason: '命令行没装' } }).route)
        await assert.rejects(u.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, route: 'demo-down' }), /现在用不了：命令行没装/)
        assert.throws(() => u.provided.delegate.registerRoute({ name: 'demo-broken', start() {} }), /缺 available/)
    }
})

test('部署前排空时不派：写明部署完再派，子会话不起', async () => {
    const h = harness()
    const { subagents } = wire(h)
    h.ctx.core.drain.active = true
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR }), /部署前排空中[\s\S]*部署完再派/)
    assert.equal(subagents.started.length, 0)
})

test('专用工作树：真实检查在派前拒绝，不建父子会话、不存任务、不登记等待', { skip: process.platform !== 'win32' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'development-fake-delegate-'))
    // root 是这一例自己创建的临时目录，只删除它。
    t.after(() => rm(root, { recursive: true, force: true }))
    const parent = join(root, 'trees'), cwd = join(parent, 'unregistered')
    await mkdir(cwd, { recursive: true })
    let aclCalls = 0
    const h = harness({ config: { native: { worktreeParent: parent } }, deps: { checkWorktree: undefined },
        checkAcl: async () => { aclCalls += 1; return { ok: true } } })
    const { carriers, subagents, archived } = wire(h)
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: 'development_fake_task', cwd, mode: 'workspace-write' }),
        error => {
            assert.match(error.message, /\.git 文件检查未过[\s\S]*Low 完整性标签[\s\S]*read-only/)
            assert.ok(error.message.includes(`在 ${parent} 下给仓库建一个工作树`))
            return true
        })
    assert.equal(aclCalls, 0)
    assert.deepEqual(carriers, [])
    assert.deepEqual(subagents.started, [])
    assert.deepEqual(archived, [])
    assert.equal(h.records.size, 0)
    assert.deepEqual(h.registrations, [])
    assert.equal(h.waitTables.get('results')?.size ?? 0, 0)
})

test('专用工作树：替换口只约束 native 可写，别的路由不调用', async () => {
    let checked = 0
    const h = harness({ config: twoRoutes('demo-route'), deps: {
        checkWorktree: async () => { checked += 1; return { ok: false, reason: 'development_fake_denied' } },
    } })
    const { carriers, subagents } = wire(h)
    const other = fakeRoute('demo-route')
    h.provided.delegate.registerRoute(other.route)
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: 'development_fake_task', cwd: WORKDIR, mode: 'workspace-write' }), /development_fake_denied/)
    assert.equal(checked, 1)
    assert.deepEqual(carriers, [])
    assert.deepEqual(subagents.started, [])
    assert.equal(h.records.size, 0)
    await h.call('assistant_delegate', { model: 'ds', task: 'development_fake_read', cwd: WORKDIR })
    const result = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake_other', cwd: WORKDIR, route: 'demo-route', mode: 'workspace-write' })
    other.calls.finish({ text: 'development_fake_done' })
    await settle()
    assert.equal(checked, 1)
    assert.equal(h.records.get(result.jobId).state, 'done')
})

test('目录权限：只查可写；缺完全控制就不派，写明修法；只在另有能用的路由时提换路由；检查本身出错另报；路径经环境变量交给 PowerShell', async () => {
    const h = harness({ checkAcl: async () => ({ ok: false }) })
    const { subagents } = wire(h)
    const denied = await h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, mode: 'workspace-write' }).then(() => '', error => error.message)
    assert.match(denied, /diagnose-windows-sandbox-acl[\s\S]*read-only/)
    assert.doesNotMatch(denied, /改用 \S+ 路由/, 'codex-cli 还没接，不提换路由')
    assert.equal(subagents.started.length, 0)
    assert.equal(h.records.size, 0, '派前检查没过，不存记录')
    const other = harness({ checkAcl: async () => ({ ok: false }), config: twoRoutes('demo-route') })
    wire(other)
    other.provided.delegate.registerRoute(fakeRoute('demo-route').route)
    await assert.rejects(other.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, mode: 'workspace-write' }), /也可以改用 demo-route 路由/)
    const readOnly = await h.call('assistant_delegate', { model: 'ds', task: '只读看看', cwd: WORKDIR })
    assert.equal(readOnly.mode, 'read-only', '只读不查权限')
    const broken = harness({ checkAcl: async () => ({ ok: false, error: 'powershell 起不来' }) })
    wire(broken)
    await assert.rejects(broken.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, mode: 'workspace-write' }), /查不了工作目录[\s\S]*powershell 起不来/)
    let called
    const check = createAclChecker({ platform: 'win32', env: {}, execFile: async (...args) => { called = args; return { stdout: 'allowed\r\n' } } })
    assert.deepEqual(await check('C:\\demo dir'), { ok: true })
    assert.equal(called[0], 'powershell.exe')
    assert.ok(!called[1].includes('C:\\demo dir'), '路径不放进命令参数')
    assert.equal(called[2].env[ACL_PATH_ENV], 'C:\\demo dir')
    assert.deepEqual(await createAclChecker({ platform: 'linux' })('/tmp'), { ok: true })
})

test('目录权限（真调 PowerShell，只在 Windows 上）：自己建的临时目录有完全控制；路径带空格和中文也行；不存在的目录算检查出错', { skip: process.platform !== 'win32' }, async () => {
    const dir = join(WORKDIR, '带 空格 的目录')
    await mkdir(dir, { recursive: true })
    const check = createAclChecker()
    assert.deepEqual(await check(dir), { ok: true })
    const missing = await check(join(WORKDIR, '不存在的目录'))
    assert.equal(missing.ok, false)
    assert.ok(typeof missing.error === 'string' && missing.error !== '')
})

test('native 一轮做完：子会话建好时同步设好预设、审批 never、挡掉全局工具；结果和用量记下，交回派活的会话，结束后归档', async () => {
    const childEvents = [
        { type: 'assistant/message', data: { usage: { inputTokens: 300, cacheReadTokens: 1200, outputTokens: 40 } } },
        { type: 'tool/call', data: { name: 'write' } },
        { type: 'assistant/message', data: { usage: { inputTokens: 20, cacheReadTokens: 1500, outputTokens: 30 } } },
    ]
    const h = harness({ childEvents, config: { native: { allowTools: ['read'] } } })
    const { settings, subagents, carriers, archived } = wire(h)
    const started = await h.call('assistant_delegate', { model: 'ds', task: '给示例模块补一个测试', cwd: WORKDIR, mode: 'workspace-write' })
    const spec = subagents.started[0].spec
    assert.deepEqual(carriers, [{ cwd: WORKDIR, agentPreset: 'delegate' }], '父会话是新建的、工作区就是 cwd 的空会话，不是派活方')
    assert.equal(spec.parent.session.header.cwd, WORKDIR, '子会话继承父会话的工作区，沙箱的可写根就是 cwd')
    assert.equal(h.records.get(started.jobId).parentSessionId, 'carrier-1')
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.childId, started.childSessionId)
    assert.equal(spec.label, '派活 ds')
    assert.equal(spec.agentPreset, 'delegate')
    assert.equal(spec.cwd, WORKDIR)
    assert.match(spec.prompt[0].text, /可以改工作目录里的文件[\s\S]*给示例模块补一个测试/)
    assert.deepEqual(settings, [['preset', started.childSessionId, 'workspace-write'], ['approval', started.childSessionId, 'never']])
    assert.deepEqual(subagents.started[0].restricted, { deny: ['assistant_channel_send', 'assistant_memory_write'] }, '全局工具只留 allowTools 里的')
    await settle()
    const job = h.records.get(started.jobId)
    assert.equal(job.state, 'done')
    assert.equal(job.result, '改好了，测试通过')
    assert.deepEqual(job.usage, { inputTokens: 320, cacheReadTokens: 2700, outputTokens: 70, steps: 2 })
    assert.equal(h.deliveries.length, 1)
    assert.deepEqual(archived, [started.childSessionId, 'carrier-1'], '结束后子会话和空父会话都归档')
    assert.equal(h.deliveries[0].sessionId, 'hub', '中枢派的活交给当时的中枢（中枢换了会话也交得到）')
    assert.equal(job.caller.hub, true)
    assert.equal(h.deliveries[0].source.kind, 'wait-ended')
    assert.match(h.deliveries[0].text, new RegExp(started.jobId))
    assert.equal(h.registrations.length, 1)
    assert.equal(h.registrations[0].args.kind, 'delegate-job')
    assert.match(h.deliveries[0].text, /完成[\s\S]*核对过再用[\s\S]*改好了，测试通过/)

    // 用量和报告文字
    {
        assert.deepEqual(usageOf([{ type: 'assistant/message', data: { usage: { inputTokens: 1, outputTokens: 2 } } }, { type: 'user/message' }]), { inputTokens: 1, cacheReadTokens: 0, outputTokens: 2, steps: 1 })
        const job = { jobId: 'dlg-x', provider: 'p', model: 'm', mode: 'read-only', cwd: '/w', state: 'lost', usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 }, result: '', error: null }
        assert.match(reportText(job), /被打断（Host 重启）[\s\S]*要不要重派由你决定/)
    }
})

test('失败和超时都记下并告诉派活的会话；超时记成 cancelled', async () => {
    {
        const h = harness()
        wire(h, { result: rejected(new Error('模型接口报错')) })
        const failed = await h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR })
        await settle()
        assert.equal(h.records.get(failed.jobId).state, 'failed')
        assert.match(h.deliveries.at(-1).text, /失败[\s\S]*模型接口报错/)
        const t = harness()
        wire(t, { result: rejected(Object.assign(new Error('timed out'), { name: 'TimeoutError' })) })
        const slow = await t.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR })
        await settle()
        assert.equal(t.records.get(slow.jobId).state, 'cancelled')
        assert.match(t.deliveries.at(-1).text, /取消了[\s\S]*超过 60 分钟/)
    }

    // native：子会话出错结束（上游照常交回、结束原因不是 completed）记成 failed，写明原因和诊断，留下写到一半的输出；可写任务跑过几步就提醒先查文件
    {
        const childEvents = [{ type: 'assistant/message', data: { usage: { inputTokens: 10, outputTokens: 5 } } }]
        const h = harness({ childEvents })
        wire(h, { result: Promise.resolve({ output: [{ type: 'text', text: '先改了示例模块' }], stopReason: 'error', diagnostic: '账号额度用完了' }) })
        const started = await h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, mode: 'workspace-write' })
        await settle()
        const job = h.records.get(started.jobId)
        assert.equal(job.state, 'failed')
        assert.match(job.error, /没做完：模型或传输出错（账号额度用完了）/)
        assert.equal(job.result, '先改了示例模块')
        assert.match(h.deliveries.at(-1).text, /失败[\s\S]*账号额度用完了[\s\S]*文件可能改了一半[\s\S]*写到一半的输出[\s\S]*先改了示例模块/)
        const r = harness()
        wire(r, { result: Promise.resolve({ output: [], stopReason: 'demo-new-reason' }) })
        const other = await r.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR })
        await settle()
        assert.equal(r.records.get(other.jobId).state, 'failed')
        assert.match(r.records.get(other.jobId).error, /结束原因 demo-new-reason/, '没列的结束原因照原样写')
        assert.doesNotMatch(r.deliveries.at(-1).text, /改了一半|写到一半/, '只读、没有输出的不多提')
        // 本地子会话上游不给诊断：原因原文取子会话最后一轮结束事件里的错误。
        const turnEnd = { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'demo balance too low', code: 'DEMO_QUOTA', status: 402 } } } }
        const q = harness({ childEvents: [turnEnd] })
        wire(q, { result: Promise.resolve({ output: [], stopReason: 'error' }) })
        const quota = await q.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR })
        await settle()
        assert.ok(q.records.get(quota.jobId).error.includes(`模型或传输出错（${describeError(turnEnd.data.reason.error)}）`))
    }
})

test('native：父会话的工作区对不上 cwd 就不派（可写根会是别的目录）', async () => {
    const h = harness()
    const { subagents, archived } = wire(h, { carrierCwd: join(WORKDIR, '别处') })
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, mode: 'workspace-write' }), /可写范围会对不上/)
    assert.equal(subagents.started.length, 0)
    assert.equal([...h.records.values()][0].state, 'failed', '没起来记成 failed')
    assert.deepEqual(archived, ['carrier-1'], '建错的空父会话归档掉')
})

test('启动额度：登记暂停时并行请求仍受上限约束', async () => {
    {
        const h = harness({ config: { maxConcurrent: 1 } })
        const { subagents } = wire(h, { result: new Promise(() => {}) })
        const original = h.ctx.core.waits.register
        let entered, release
        const atRegister = new Promise(resolve => { entered = resolve })
        const gate = new Promise(resolve => { release = resolve })
        let registering = 0
        h.ctx.core.waits.register = async (...args) => { if (++registering === 1) { entered(); await gate }; return original(...args) }
        const first = h.call('assistant_delegate', { model: 'ds', task: '第一件', cwd: WORKDIR })
        try {
            await atRegister
            await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '第二件', cwd: WORKDIR }), /上限 1/)
            assert.equal(subagents.started.length, 0)
        } finally { release(); await first }
        assert.equal(subagents.started.length, 1)
    }

    // 并发上限：在跑的任务到了上限就不派
    {
        const h = harness({ config: { maxConcurrent: 1 } })
        wire(h, { result: new Promise(() => {}) })
        await h.call('assistant_delegate', { model: 'ds', task: '第一件', cwd: WORKDIR })
        await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '第二件', cwd: WORKDIR }), /上限 1/)
    }
})

for (const phase of ['initial-save', 'register', 'route-start', 'sessions-save']) test(`启动额度：${phase} 失败且结局写入失败仍释放`, async () => {
    let fail = true, saves = 0
    const fake = fakeRoute('development_fake-start')
    const original = fake.route.start
    fake.route.start = async input => {
        if (fail && phase === 'route-start') throw new Error('development_fake 启动失败')
        return original(input)
    }
    const h = harness({ config: { ...twoRoutes(fake.route.name), maxConcurrent: 1 }, deps: { routes: [fake.route] },
        saveHook: () => { saves++; if (fail && ((phase === 'initial-save' && saves === 1) || (phase === 'sessions-save' && saves === 2))) throw new Error('development_fake 保存失败') },
        endedHook: async () => { if (fail) throw new Error('development_fake 结局失败') },
    })
    const register = h.ctx.core.waits.register
    h.ctx.core.waits.register = async (...args) => {
        if (fail && phase === 'register') throw new Error('development_fake 登记失败')
        return register(...args)
    }
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '启动失败', cwd: WORKDIR, route: fake.route.name }), /development_fake/)
    if (phase === 'sessions-save') assert.equal(fake.calls.started[0].signal.aborted, true, '启动后保存失败必须中止已启动的路由')
    assert.equal(h.drainListeners.size, 0, '所有启动失败出口，包括结局保存失败，都必须退订')
    fail = false
    const next = await h.call('assistant_delegate', { model: 'ds', task: '下一件', cwd: WORKDIR, route: fake.route.name })
    assert.ok(next.jobId)
})

test('状态：只看自己派的，中枢看全部；外部调用方按名字；只读的外部调用方能看不能派', async () => {
    const h = harness({ who: { kind: 'session', role: 'worker', sessionId: 'worker-a' } })
    wire(h, { result: new Promise(() => {}) })
    const own = await h.call('assistant_delegate', { model: 'ds', task: '我的活', cwd: WORKDIR })
    h.caller.who = { kind: 'session', role: 'team', sessionId: 'team-b' }
    await assert.rejects(h.call('assistant_delegate_status', { jobId: own.jobId }), /不是你派的/)
    assert.deepEqual(await h.call('assistant_delegate_status', {}), [])
    h.caller.who = { kind: 'session', role: 'hub', sessionId: 'main' }
    assert.equal((await h.call('assistant_delegate_status', { jobId: own.jobId })).jobId, own.jobId)
    h.caller.who = { kind: 'external', name: 'outside-cli', readOnly: true }
    assert.equal(h.tools.get('assistant_delegate').meta.allow(h.caller.who), false)
    assert.equal(h.tools.get('assistant_delegate_status').meta.allow(h.caller.who), true)
    assert.equal(h.tools.get('assistant_delegate').meta.team, true)
    assert.equal(h.tools.get('assistant_delegate').meta.allow({ kind: 'session', role: 'background', sessionId: 'b' }), false)
})

test('别的插件登记的路由：开了就能派，任务层照常记结果、用量、交回、清理；清理出错只报一条', async () => {
    const h = harness({ config: twoRoutes('demo-route') })
    wire(h)
    const { route, calls } = fakeRoute('demo-route', { cleanupError: '归档失败' })
    const dispose = h.provided.delegate.registerRoute(route)
    assert.ok(h.provided.delegate.routes().some(item => item.name === 'demo-route' && item.enabled && item.available))
    const started = await h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, route: 'demo-route' })
    assert.equal(started.route, 'demo-route')
    assert.equal(started.childSessionId, undefined, '这条路由没有 DSH 会话')
    assert.match(calls.started[0].prompt, /做一件事/)
    calls.finish({ text: '做完了' })
    await settle()
    const job = h.records.get(started.jobId)
    assert.equal(job.state, 'done')
    assert.equal(job.result, '做完了')
    assert.deepEqual(job.usage, { inputTokens: 5, cacheReadTokens: 6, outputTokens: 7, steps: 1 })
    assert.deepEqual(calls.cleaned, [started.jobId])
    assert.ok(h.reports.some(report => report.kind === 'delegate/cleanup-failed' && /归档失败/.test(report.text)))
    assert.equal(h.deliveries.length, 1)
    assert.throws(() => h.provided.delegate.registerRoute(fakeRoute('demo-route').route), /已经登记过/)
    dispose()
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, route: 'demo-route' }), /没有路由 demo-route/)
})

test('配置里没登记的路由名能查出来（启动一会儿后报）', () => {
    const config = new Config({ routes: { native: { enabled: true }, 'demo-missing': { enabled: true } }, defaultRoute: 'demo-default' })
    assert.deepEqual(unknownRoutes(config, ['native', 'codex-cli']), ['demo-missing', 'demo-default'])
})

test('派前钩子能挡住派活，挡住时不存记录', async () => {
    const h = harness({ who: { kind: 'session', role: 'team', sessionId: 'team-a' } })
    const { subagents } = wire(h)
    const seen = []
    const dispose = h.provided.delegate.addCheck(async (input) => {
        seen.push(input)
        if (input.who.role === 'team') throw new Error('这个角色只能在自己的仓库里派活')
    })
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR }), /只能在自己的仓库里派活/)
    assert.equal(seen[0].route, 'native')
    assert.equal(seen[0].cwd, WORKDIR)
    assert.equal(subagents.started.length, 0)
    assert.equal(h.records.size, 0)
    dispose()
    await h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR })
})

test('取消：只能取消自己派的，中枢能取消全部；取消后记成 cancelled、写明谁取消的；已结束的不用取消', async () => {
    const h = harness({ who: { kind: 'session', role: 'worker', sessionId: 'worker-a' }, config: { ...twoRoutes('demo-route'), defaultRoute: 'demo-route' } })
    wire(h)
    h.provided.delegate.registerRoute(fakeRoute('demo-route').route)
    const started = await h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR })
    h.caller.who = { kind: 'session', role: 'team', sessionId: 'team-b' }
    await assert.rejects(h.call('assistant_delegate_cancel', { jobId: started.jobId }), /不是你派的/)
    h.caller.who = { kind: 'session', role: 'hub', sessionId: 'main' }
    assert.deepEqual(await h.call('assistant_delegate_cancel', { jobId: started.jobId }), { jobId: started.jobId, cancelling: true })
    await settle()
    const job = h.records.get(started.jobId)
    assert.equal(job.state, 'cancelled')
    assert.match(job.error, /被 main 取消了/)
    assert.match(h.deliveries.at(-1).text, /取消了[\s\S]*被 main 取消了/)
    await assert.rejects(h.call('assistant_delegate_cancel', { jobId: started.jobId }), /已经是 cancelled，不用取消/)
    assert.equal(h.tools.get('assistant_delegate_cancel').meta.team, true)
    assert.equal(h.tools.get('assistant_delegate_cancel').meta.allow({ kind: 'external', name: 'outside-cli', readOnly: true }), false)
})

test('内存守护只取消中枢发起的派活，开发会话和其他调用方的活继续', async () => {
    const h = harness()
    const closed = Promise.withResolvers()
    wire(h, { result: new Promise(() => {}), dispose: () => closed.promise, keepActiveOnArchive: true })
    const args = { model: 'ds', cwd: WORKDIR, task: '继续完成派来的工作' }
    const hub = h.caller.who
    const main = await h.call('assistant_delegate', args)
    h.caller.who = { kind: 'external', name: 'demo-client' }
    const dev = await h.call('assistant_delegate', args)
    h.caller.who = { kind: 'session', role: 'worker', sessionId: 'project' }
    const worker = await h.call('assistant_delegate', args)
    const service = h.provided.delegate
    assert.deepEqual(await service.memoryCandidates(), [main.jobId])
    assert.equal(await service.cancelForMemory(dev.jobId), null)
    assert.equal(await service.cancelForMemory(worker.jobId), null)
    const cancel = await service.cancelForMemory(main.jobId)
    assert.equal(cancel.cancelling, true)
    let stopped
    void cancel.stopped.then(value => { stopped = value })
    await settle()
    h.caller.who = hub
    const status = jobId => h.call('assistant_delegate_status', { jobId })
    assert.equal((await status(main.jobId)).state, 'running')
    assert.equal((await status(dev.jobId)).state, 'running')
    assert.equal((await status(worker.jobId)).state, 'running')
    assert.equal(stopped, undefined, '归档后守护仍等实际停下')
    closed.resolve()
    assert.equal(await cancel.stopped, true)
    assert.equal((await status(main.jobId)).state, 'cancelled')
    await h.call('assistant_delegate_cancel', { jobId: dev.jobId })
    await h.call('assistant_delegate_cancel', { jobId: worker.jobId })
    await settle()
})

test('内存守护重启后按原参数重派一次，等到首轮并把结局交回中枢', async () => {
    const first = harness()
    const closed = Promise.withResolvers()
    const { subagents: originalRoute } = wire(first, { result: new Promise(() => {}), dispose: () => closed.promise })
    const task = '完整任务。'.repeat(80) + '任务末尾的验收约束'
    const source = await first.call('assistant_delegate', { model: 'ds', cwd: WORKDIR, task })
    const before = first.provided.delegate
    const original = await before.memoryTarget(source.jobId)
    await before.cancelForMemory(source.jobId)
    await settle()
    assert.equal((await before.memoryStopStatus(source.jobId)).status, 'stopping')
    const stored = [...first.records.values()]
    closed.resolve()
    await first.dispose()

    const result = Promise.withResolvers()
    const childEvents = []
    const after = harness({ stored, waitTables: first.waitTables, childEvents,
        who: { kind: 'session', role: 'hub', sessionId: 'current-hub' },
        config: { models: { ds: { provider: 'replacement', model: 'replacement' } } },
    })
    const { subagents, archived } = wire(after, { result: result.promise })
    await settle()
    const service = after.provided.delegate
    assert.equal((await service.memoryStopStatus(source.jobId)).status, 'stopped')
    assert.ok(archived.includes(source.childSessionId))
    const replay = await service.resumeForMemory(source.jobId, original)
    assert.equal((await service.resumeForMemory(source.jobId, original)).jobId, replay.jobId)
    assert.equal(subagents.started.length, 1)
    assert.notEqual(replay.childSessionId, source.childSessionId)
    const previous = originalRoute.started[0].spec
    const started = subagents.started[0].spec
    assert.deepEqual(started.agentOptions, previous.agentOptions)
    assert.equal(started.cwd, WORKDIR)
    assert.equal(started.prompt[0].text, previous.prompt[0].text)
    assert.ok(started.prompt[0].text.endsWith(task))
    assert.equal((await service.memoryResumeStatus(source.jobId)).status, 'pending')
    childEvents.push({ type: 'turn/start', data: { turn: 1 } })
    assert.equal((await service.memoryResumeStatus(source.jobId)).status, 'started')
    result.resolve({ stopReason: 'error', diagnostic: '开发测试回合故障' })
    await settle()
    assert.equal((await service.memoryResumeStatus(source.jobId)).status, 'started', '已经开轮的失败由派活等待服务交回')
    assert.equal(after.deliveries.filter(item => item.text.includes('开发测试回合故障') && item.sessionId === 'hub').length, 1)
})

test('native 取消：以父会话的名义打断子会话这一轮；路由在限时内没停下也按取消结束', async () => {
    {
        const h = harness({ deps: { cancelGraceMs: 10 } })
        const { subagents } = wire(h, { result: new Promise(() => {}) })
        const started = await h.call('assistant_delegate', { model: 'ds', task: '跑很久的活', cwd: WORKDIR })
        await h.call('assistant_delegate_cancel', { jobId: started.jobId })
        await settle()
        const interrupted = subagents.started[0].interrupted
        assert.equal(interrupted.childId, started.childSessionId)
        assert.equal(interrupted.authority.kind, 'ancestor')
        assert.equal(interrupted.authority.agent.session.id, 'carrier-1', '以空父会话的名义打断')
        const job = h.records.get(started.jobId)
        assert.equal(job.state, 'cancelled')
        assert.match(job.error, /被 main 取消了/)
    }

    // native 取消：打断后上游交回写到一半的结果，也按取消算
    {
        let finish
        const h = harness()
        wire(h, { result: new Promise((resolve) => { finish = resolve }) })
        const started = await h.call('assistant_delegate', { model: 'ds', task: '跑很久的活', cwd: WORKDIR })
        await h.call('assistant_delegate_cancel', { jobId: started.jobId })
        finish({ output: [{ type: 'text', text: '写到一半' }] })
        await settle()
        assert.equal(h.records.get(started.jobId).state, 'cancelled')
        assert.equal(h.records.get(started.jobId).result, '')
    }
})

/** 替身的 codex 进程：记下参数和题目；`finish` 写出最后一段回复和事件，再以给的退出码结束。 */
function fakeCodex() {
    const runs = []
    const spawn = (command, args) => {
        const child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.stdin = new PassThrough()
        child.exitCode = null
        child.pid = 4321
        child.kill = () => { child.killed = true; child.exitCode = 1; child.emit('close', null) }
        let prompt = ''
        child.stdin.on('data', (chunk) => { prompt += chunk })
        // Windows 上经 shell 起，整条命令是一个字符串：从里面拆出参数。
        const tokens = args.length > 0 ? args : command.match(/"[^"]*"|\S+/g).map(token => token.replace(/^"|"$/g, ''))
        const answer = tokens[tokens.indexOf('--output-last-message') + 1]
        const run = { command, args, child, get prompt() { return prompt } }
        run.finish = async (text, code = 0, end = { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 20 } }) => {
            child.stdout.write([
                JSON.stringify({ type: 'item.completed', item: { type: 'error', message: '配置提示' } }),
                JSON.stringify({ type: 'item.completed', item: { type: 'command_execution' } }),
                JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
                JSON.stringify(end),
            ].join('\n') + '\n')
            await writeFileAsync(answer, text)
            child.exitCode = code
            child.emit('close', code)
        }
        runs.push(run)
        return child
    }
    const execFile = (file, args, _options, callback) => {
        if (file === 'taskkill') runs.at(-1).killedBy = args
        callback(null, 'codex-cli 9.9.9\n')
    }
    return { runs, spawn, execFile }
}

/** development_fake：精确停在异步启动边界，不靠定时竞速。 */
function startGate() {
    const entered = Promise.withResolvers()
    const released = Promise.withResolvers()
    return { entered: entered.promise, release: released.resolve, async wait() { entered.resolve(); await released.promise } }
}
const drainStartError = '部署前排空中，没开跑；部署完再派'

for (const boundary of ['effort-active', 'activation-notified', 'effort-transient']) {
    test(`native 启动排空：${boundary}，失败、不开跑、清资源并释放额度`, async () => {
        const routes = []
        const h = harness({ config: { maxConcurrent: 1 }, deps: { routes } })
        const { subagents, archived } = wire(h)
        const route = createNativeRoute(h.ctx, { preset: 'delegate', allowTools: [] })
        h.provided.delegate.registerRoute(route)
        const gate = startGate()
        let childId
        const originalPick = h.ctx.core.effort.pick
        h.ctx.core.effort.pick = async (id, spec) => {
            childId = id
            if (boundary !== 'activation-notified') await gate.wait()
            return originalPick(id, spec)
        }
        const originalStart = subagents.service.startActivation
        subagents.service.startActivation = async spec => {
            childId = spec.childId
            if (boundary === 'activation-notified') await gate.wait()
            // rc.5 的提交首条提示边界；此前不算开跑。
            spec.signal.throwIfAborted()
            return originalStart(spec)
        }
        const launch = h.call('assistant_delegate', { model: 'ds', task: 'development_fake_drain', cwd: WORKDIR })
        launch.catch(() => {})
        await gate.entered
        if (boundary === 'effort-active') h.ctx.core.drain.active = true // 标记已变、尚未通知。
        else h.ctx.core.drain.begin()
        if (boundary === 'effort-transient') h.ctx.core.drain.end()
        gate.release()
        await assert.rejects(launch, error => error.message === drainStartError)
        const job = [...h.records.values()][0]
        assert.equal(job.state, 'failed')
        assert.equal(job.error, drainStartError)
        assert.equal(subagents.started.length, 0)
        assert.deepEqual(archived, [childId, 'carrier-1'])
        assert.equal(h.provided.delegate.routes().find(route => route.name === 'native').available, true)
        assert.equal(h.drainListeners.size, 0)
        // pending 不能在 effort 抛错或放行失败后留下。
        assert.equal(route.taskForChild(childId), undefined)
        h.ctx.core.drain.end()
        const next = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake_normal', cwd: WORKDIR })
        await settle()
        assert.equal(h.records.get(next.jobId).state, 'done')
        assert.equal(subagents.started.length, 1)
    })
}

for (const cause of ['drain', 'active-drain', 'transient-drain', 'cancel']) {
    test(`codex-cli 临时目录建立途中 ${cause}：不开进程、清目录，终态区分取消`, async t => {
        const gate = startGate(), fake = fakeCodex()
        let dir
        const h = harness({ config: { ...twoRoutes('codex-cli'), maxConcurrent: 1 }, deps: { codexCli: {
            platform: 'linux', spawn: fake.spawn, execFile: fake.execFile,
            async mkdtemp(prefix) {
                dir = await mkdtemp(prefix)
                const ownDir = dir // 仅删除本例自己创建、由 mkdtemp 返回的绝对临时目录。
                t.after(() => rm(ownDir, { recursive: true, force: true }))
                await gate.wait()
                return dir
            },
        } } })
        const launch = h.call('assistant_delegate', { model: 'openai-codex/development_fake_model', route: 'codex-cli', task: 'development_fake_start', cwd: WORKDIR })
        launch.catch(() => {})
        await gate.entered
        const jobId = [...h.records.keys()][0]
        if (cause === 'cancel') await h.call('assistant_delegate_cancel', { jobId })
        else if (cause === 'active-drain') h.ctx.core.drain.active = true
        else h.ctx.core.drain.begin()
        if (cause === 'transient-drain') h.ctx.core.drain.end()
        gate.release()
        await launch.catch(() => {})
        assert.equal(fake.runs.length, 0, '临时目录闸门后不能 spawn（改前红必须在这里观察到实际 spawn）')
        await assert.rejects(launch, cause === 'cancel' ? error => error.name === 'AbortError' : error => error.message === drainStartError)
        const job = h.records.get(jobId)
        assert.equal(job.state, cause === 'cancel' ? 'cancelled' : 'failed')
        assert.equal(job.error, cause === 'cancel' ? '被 main 取消了' : drainStartError)
        assert.equal(fake.runs.length, 0)
        assert.equal(existsSync(dir), false)
        assert.equal(h.drainListeners.size, 0)
        h.ctx.core.drain.end()
        const next = await h.call('assistant_delegate', { model: 'openai-codex/development_fake_model', route: 'codex-cli', task: 'development_fake_normal', cwd: WORKDIR })
        assert.equal(fake.runs.length, 1, '正常路径仍在 start 返回前 spawn')
        assert.equal(h.drainListeners.size, 0, '交回后不再受部署启动屏障控制')
        h.ctx.core.drain.begin()
        assert.equal(fake.runs[0].child.killed, undefined)
        await fake.runs[0].finish('development_fake_done')
        await settle()
        assert.equal(h.records.get(next.jobId).state, 'done')
    })
}

test('native effort.pick 抛错：父会话和 pending 都清理', async () => {
    const h = harness()
    const { subagents, archived } = wire(h)
    let childId
    // 从激活前绑定入口直接观察 pending；不读取路由私有 Map。
    const route = createNativeRoute(h.ctx, { preset: 'delegate', allowTools: [] })
    h.ctx.core.effort.pick = async id => { childId = id; assert.ok(route.taskForChild(id)); throw new Error('development_fake_effort_error') }
    const input = { jobId: 'development_fake_job', prompt: 'development_fake_task', cwd: WORKDIR, mode: 'workspace-write', provider: 'development_fake_provider', model: 'development_fake_model', label: 'development_fake', signal: new AbortController().signal, warn() {} }
    await assert.rejects(route.start(input), /development_fake_effort_error/)
    assert.equal(route.taskForChild(childId), undefined)
    assert.deepEqual(archived, [childId, 'carrier-1'])
    assert.equal(subagents.started.length, 0)
})

for (const boundary of ['before-prompt', 'permission-wait']) {
    test(`native 启动途中取消 ${boundary}：cancelled、打断并清资源`, async () => {
        const h = harness({ config: { maxConcurrent: 1 } })
        const { subagents, archived } = wire(h)
        const gate = startGate()
        const originalStart = subagents.service.startActivation
        let spec
        subagents.service.startActivation = async input => {
            spec = input
            if (boundary === 'before-prompt') await gate.wait()
            input.signal.throwIfAborted()
            return originalStart(input)
        }
        if (boundary === 'permission-wait') {
            const originalGet = h.ctx.get
            h.ctx.get = key => key === 'approval' ? { setPolicy: () => gate.wait() } : originalGet(key)
        }
        const launch = h.call('assistant_delegate', { model: 'ds', task: 'development_fake_cancel', cwd: WORKDIR })
        launch.catch(() => {})
        await gate.entered
        const jobId = [...h.records.keys()][0]
        try {
            await h.call('assistant_delegate_cancel', { jobId })
            if (boundary === 'permission-wait') {
                await settle()
                assert.equal(subagents.started[0].interrupted?.childId, spec.childId, '权限闸门未放开时已经补打断')
                await assert.rejects(Promise.race([launch, new Promise((_, reject) => setTimeout(() => reject(new Error('权限等待没被唤醒')), 200))]), error => error.name === 'AbortError')
                assert.match(h.records.get(jobId).error, /被 main 取消了[\s\S]*已经开跑[\s\S]*停下并归档[\s\S]*先看工作树/)
            } else {
                gate.release()
                await assert.rejects(launch, error => error.name === 'AbortError')
                assert.equal(subagents.started.length, 0)
                assert.equal(h.records.get(jobId).error, '被 main 取消了')
            }
            assert.equal(h.records.get(jobId).state, 'cancelled')
            assert.deepEqual(archived, [spec.childId, 'carrier-1'])
            assert.equal(h.drainListeners.size, 0)
        } finally { gate.release() }
    })
}

test('路由交回前最后检查以后 active 已变、通知尚未到：仍拦住且保留会话并清理', async () => {
    const fake = fakeRoute('development_fake_handoff')
    const h = harness({ config: twoRoutes(fake.route.name), deps: { routes: [fake.route] } })
    const original = fake.route.start
    fake.route.start = async input => {
        const started = await original(input)
        input.checkStart()
        queueMicrotask(() => { h.ctx.core.drain.active = true })
        return { ...started, sessions: { child: 'development_fake_child', parent: 'development_fake_parent' } }
    }
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', route: fake.route.name, task: 'development_fake_task', cwd: WORKDIR }), error => error.message === drainStartError)
    const job = [...h.records.values()][0]
    assert.equal(job.state, 'failed')
    assert.equal(job.childSessionId, 'development_fake_child')
    assert.deepEqual(fake.calls.cleaned, [job.jobId])
    assert.equal(h.drainListeners.size, 0)
})

for (const cause of ['drain', 'active-drain', 'cancel', 'activation-return']) test(`native 首条提示已提交后 ${cause}：权限等待中立即停下归档，说明如实记录`, async () => {
    const h = harness({ config: { maxConcurrent: 1 } })
    const gate = startGate()
    let fired = false
    const { subagents, archived, archiveCalls } = wire(h, {
        result: new Promise(() => {}),
        onStart() { if (cause === 'activation-return' && !fired) { fired = true; h.ctx.core.drain.begin() } },
    })
    const originalGet = h.ctx.get
    h.ctx.get = key => key === 'approval' ? { setPolicy: () => gate.wait() } : originalGet(key)
    const launch = h.call('assistant_delegate', { model: 'ds', task: 'development_fake_submitted', cwd: WORKDIR, mode: 'workspace-write' })
    launch.catch(() => {})
    try {
        await gate.entered
        const jobId = [...h.records.keys()][0], childId = subagents.started[0].spec.childId
        if (cause === 'cancel') await h.call('assistant_delegate_cancel', { jobId })
        else if (cause === 'active-drain') { h.ctx.core.drain.active = true; gate.release() }
        else h.ctx.core.drain.begin()
        await assert.rejects(Promise.race([launch, new Promise((_, reject) => setTimeout(() => reject(new Error('权限等待没被中止唤醒')), 200))]), /./)
        const job = h.records.get(jobId)
        assert.equal(job.state, cause === 'cancel' ? 'cancelled' : 'failed')
        assert.equal(job.childSessionId, childId)
        assert.match(job.error, /已经开跑[\s\S]*被中止[\s\S]*停下并归档[\s\S]*先看工作树/)
        assert.doesNotMatch(job.error, /没开跑|部署完再派/)
        await settle()
        assert.match(h.deliveries.at(-1).text, /先看工作树/)
        assert.equal(subagents.started[0].interrupted?.childId, childId)
        assert.deepEqual(archived, [childId, 'carrier-1'])
        assert.equal(archiveCalls[0].options?.stopActivity, true)
        assert.equal(subagents.started[0].active, false)
        assert.equal(subagents.started[0].queued, false)
        h.ctx.core.drain.end()
        h.ctx.get = originalGet
        const next = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake_next', cwd: WORKDIR })
        assert.ok(next.jobId, '权限 Promise 未结束也已释放额度')
    } finally { gate.release() }
})

for (const resolveKind of ['throw', 'undefined', 'null', 'error']) test(`父会话创建后解析 ${resolveKind}：创建方归档，不留空会话`, async () => {
    const h = harness()
    const { subagents, archived } = wire(h)
    const originalGet = h.ctx.get
    h.ctx.get = key => key === 'sessionController' ? {
        ...originalGet(key),
        async resolveAgent() {
            if (resolveKind === 'throw') throw new Error('development_fake_resolve_error')
            if (resolveKind === 'error') return { error: new Error('development_fake_resolve_error') }
            return resolveKind === 'null' ? null : undefined
        },
    } : originalGet(key)
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: 'development_fake_resolve', cwd: WORKDIR }))
    assert.deepEqual(archived, ['carrier-1'])
    assert.equal(subagents.started.length, 0)
})

for (const order of ['complete-first', 'cancel-first']) test(`native 完成与取消同时到 ${order}：仍有队列时停下归档，同会话只归档一次`, async () => {
    const result = Promise.withResolvers()
    const h = harness()
    const { subagents, archived, archiveCalls } = wire(h, { result: result.promise })
    const started = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake_race', cwd: WORKDIR })
    const complete = () => result.resolve({ output: [] })
    const cancelling = h.call('assistant_delegate_cancel', { jobId: started.jobId })
    if (order === 'complete-first') complete()
    await cancelling
    if (order === 'cancel-first') complete()
    await settle()
    assert.equal(h.records.get(started.jobId).state, 'cancelled')
    assert.deepEqual(archived, [started.childSessionId, 'carrier-1'])
    assert.equal(archiveCalls.filter(call => call.id === started.childSessionId).length, 1)
    assert.equal(archiveCalls[0].options?.stopActivity, true)
    assert.equal(subagents.started[0].queued, false)
})

test('native 正常结果交回但 inbox 仍有队列：默认归档会拒绝，停下并归档成功', async () => {
    const h = harness()
    const { subagents, archived, archiveCalls } = wire(h, { queuedAfterResult: true })
    const started = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake_queued', cwd: WORKDIR })
    await settle()
    assert.equal(h.records.get(started.jobId).state, 'done')
    assert.deepEqual(archived, [started.childSessionId, 'carrier-1'])
    assert.equal(archiveCalls[0].options?.stopActivity, true)
    assert.equal(subagents.started[0].queued, false)
    assert.equal(h.reports.some(report => report.kind === 'delegate/unarchived'), false)
})

for (const mode of ['read-only', 'workspace-write']) test(`native ${mode}：先保存完整结局，再释放子会话、父会话并删除文件`, { timeout: 5000 }, async t => {
    const output = 'development_fake 完整结果可从等待服务读取'
    const usage = { inputTokens: 4, cacheReadTokens: 3, outputTokens: 2, steps: 1 }
    const result = Promise.withResolvers(), saving = Promise.withResolvers(), persist = Promise.withResolvers()
    const childDisposing = Promise.withResolvers(), childDispose = Promise.withResolvers()
    const parentDisposing = Promise.withResolvers(), parentDispose = Promise.withResolvers()
    const h = harness({
        config: { outputChars: 5 },
        childEvents: [{ type: 'assistant/message', data: { usage } }],
        async waitSaveHook(table) {
            if (table !== 'endings') return
            saving.resolve()
            await persist.promise
        },
    })
    const disk = wireDiskSessions(t, h, {
        result: result.promise,
        dispose() { childDisposing.resolve(); return childDispose.promise },
        carrierDispose() { parentDisposing.resolve(); return parentDispose.promise },
        onUnarchive(id) { disk.lifecycle.push(`unarchived:${id}`) },
    })
    const job = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake', cwd: WORKDIR, mode })
    const ids = [job.childSessionId, job.parentSessionId]
    const files = ids.map(id => disk.paths.get(id))
    assert.ok(files.every(existsSync))
    try {
        result.resolve({ output: [{ type: 'text', text: output }] })
        await saving.promise
        assert.equal(h.waits.resultOf('delegate-job', job.jobId), null)
        assert.deepEqual(disk.archived, [])
        assert.ok(files.every(existsSync))
        persist.resolve()
        await childDisposing.promise
        assert.equal(h.waits.resultOf('delegate-job', job.jobId)?.text, output)
        assert.ok(files.every(existsSync))
        assert.deepEqual(disk.lifecycle, [])
        childDispose.resolve()
        await parentDisposing.promise
        assert.deepEqual(disk.lifecycle, ['child-disposed'])
        assert.ok(files.every(existsSync))
    } finally {
        persist.resolve()
        childDispose.resolve()
        parentDispose.resolve()
    }
    await waitFor(() => disk.unarchived.length === 2, '子、父会话文件清理后应移除归档记录')
    assert.deepEqual(disk.archived, ids)
    assert.deepEqual(disk.lifecycle, ['child-disposed', 'parent-disposed', ...ids.map(id => `unarchived:${id}`)])
    assert.ok(files.every(path => !existsSync(path)))
    assert.equal(existsSync(join(disk.root, 'cwd-bucket')), false)
    const stored = h.records.get(job.jobId)
    assert.equal(stored.state, 'done')
    assert.equal(stored.truncated, true)
    assert.deepEqual(stored.usage, usage)
    assert.deepEqual(h.waits.resultOf('delegate-job', job.jobId)?.usage, usage)
    assert.equal((await h.call('assistant_delegate_status', { jobId: job.jobId, fullText: true })).result, output)
})

test('native 取消：读取 dispose 落盘的正文和用量，保存结局后才清理日志', async t => {
    const output = 'development_fake 中止前的正文'
    const usage = { inputTokens: 4, cacheReadTokens: 3, outputTokens: 2, steps: 2 }
    const disposing = Promise.withResolvers(), flush = Promise.withResolvers()
    const h = harness()
    const disk = wireDiskSessions(t, h, {
        result: new Promise(() => {}),
        async dispose({ spec }) {
            disposing.resolve()
            await flush.promise
            const events = [
                { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: output }] }, usage } },
                { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'read_file' }] } } },
            ]
            writeFileSync(disk.paths.get(spec.childId), events.map(e => JSON.stringify(e)).join('\n') + '\n')
        },
        onUnarchive(id) {
            if (id === job.childSessionId) endingAtPurge = h.waits.resultOf('delegate-job', job.jobId)
        },
    })
    h.ctx.core.readEvents = async id => readFileSync(disk.paths.get(id), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    let endingAtPurge
    const job = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake', cwd: WORKDIR })
    try {
        await h.call('assistant_delegate_cancel', { jobId: job.jobId })
        await disposing.promise
        assert.equal(h.waits.resultOf('delegate-job', job.jobId), null)
    } finally { flush.resolve() }
    await waitFor(() => disk.unarchived.includes(job.parentSessionId), '取消结局保存后清理父子会话')
    assert.equal(endingAtPurge?.status, 'cancelled')
    assert.equal(endingAtPurge?.text, output)
    assert.deepEqual(endingAtPurge?.usage, usage)
    assert.equal(h.records.get(job.jobId).result, output)
    assert.deepEqual(h.records.get(job.jobId).usage, usage)
    assert.equal(existsSync(disk.paths.get(job.childSessionId)), false)
})

for (const failAtStartup of [false, true]) test(`native ${failAtStartup ? '提交后启动失败' : '取消'}：读取用量异常时只清理父会话`, async t => {
    const h = harness()
    const disk = wireDiskSessions(t, h, { result: new Promise(() => {}) })
    const readError = new Error('development_fake_log_read_error')
    h.ctx.core.readEvents = async () => { throw readError }
    const args = { model: 'ds', task: 'development_fake', cwd: WORKDIR }
    if (failAtStartup) {
        const get = h.ctx.get
        h.ctx.get = key => key === 'approval' ? { setPolicy() { throw new Error('development_fake_setup_failure') } } : get(key)
        await assert.rejects(h.call('assistant_delegate', args), /development_fake_setup_failure/)
    } else {
        const job = await h.call('assistant_delegate', args)
        await h.call('assistant_delegate_cancel', { jobId: job.jobId })
    }
    const job = [...h.records.values()][0]
    await waitFor(() => disk.unarchived.includes(job.parentSessionId), '子日志读取失败后清理空父会话')
    const route = createNativeRoute(h.ctx, { preset: 'delegate', allowTools: [] })
    await assert.rejects(route.usage(job), readError)
    assert.ok(h.reports.some(report => report.kind === 'delegate/usage-failed' && report.text.includes(readError.message)))
    assert.deepEqual(disk.unarchived, [job.parentSessionId])
    assert.ok(existsSync(disk.paths.get(job.childSessionId)))
    assert.equal(existsSync(disk.paths.get(job.parentSessionId)), false)
})

test('native 内存守护重派失败：保留首轮日志供重派状态核对', async t => {
    const result = Promise.withResolvers()
    const childEvents = []
    const h = harness({ childEvents })
    const disk = wireDiskSessions(t, h, { result: result.promise })
    const service = h.provided.delegate
    const source = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake', cwd: WORKDIR })
    const original = await service.memoryTarget(source.jobId)
    const cancel = await service.cancelForMemory(source.jobId)
    assert.equal(await cancel.stopped, true)
    const replay = await service.resumeForMemory(source.jobId, original)
    childEvents.push({ type: 'turn/start', data: { turn: 1 } })
    result.resolve({ stopReason: 'error', diagnostic: 'development_fake_turn_error' })
    await waitFor(() => disk.unarchived.includes(replay.parentSessionId), '重派失败后清理空父会话')
    assert.equal(h.records.get(replay.jobId).state, 'failed')
    assert.equal(h.records.get(replay.jobId).memoryResumeLaunched, true)
    assert.equal((await service.memoryResumeStatus(source.jobId)).status, 'started')
    assert.ok(existsSync(disk.paths.get(replay.childSessionId)))
    assert.equal(disk.unarchived.includes(replay.childSessionId), false)
})

for (const condition of ['dispose 超时', 'agents 仍持有会话', 'sessions 仍持有会话']) test(`native ${condition}：保留对应会话文件与归档记录`, async t => {
    const result = Promise.withResolvers(), disposed = Promise.withResolvers()
    const h = harness({ deps: { nativeStopWaitMs: 15 } })
    const disk = wireDiskSessions(t, h, { result: result.promise,
        dispose: () => condition === 'dispose 超时' ? disposed.promise : undefined,
        carrierDispose() {
            if (condition === 'agents 仍持有会话') disk.agents.set(job.childSessionId, { session: { id: job.childSessionId } })
        },
    })
    const job = await h.call('assistant_delegate', { model: 'ds', task: 'development_fake', cwd: WORKDIR, mode: 'workspace-write' })
    if (condition === 'sessions 仍持有会话') disk.sessions.set(job.childSessionId, { id: job.childSessionId })
    try {
        result.resolve({ output: [{ type: 'text', text: 'development_fake' }] })
        await waitFor(() => disk.unarchived.includes(job.parentSessionId), '正常释放的空父会话应删除')
        assert.deepEqual(disk.unarchived, [job.parentSessionId])
        assert.equal(existsSync(disk.paths.get(job.parentSessionId)), false)
        assert.equal(existsSync(disk.paths.get(job.childSessionId)), true)
        assert.ok(disk.archived.includes(job.childSessionId))
        assert.equal(h.waits.resultOf('delegate-job', job.jobId)?.status, 'done')
    } finally { disposed.resolve() }
})

test('native purge 要有已保存的结局，并拒绝越界路径和目录名不匹配', async t => {
    const h = harness()
    const disk = wireDiskSessions(t, h)
    const route = createNativeRoute(h.ctx, { preset: 'delegate', allowTools: [] })
    const job = { jobId: 'development_fake-purge', state: 'done',
        childSessionId: 'development_fake-child', parentSessionId: 'development_fake-parent',
    }
    const rows = [job.childSessionId, job.parentSessionId].map(id => ({ id, status: 'archived', stopped: true }))
    const correct = disk.writeSession(job.childSessionId)
    await route.purge(job, rows)
    assert.ok(existsSync(correct), '没有等待结局时连合法目录也保留')
    assert.deepEqual(disk.unarchived, [])
    assert.deepEqual(h.reports, [])

    const outside = disk.writeSession(job.childSessionId, join(disk.base, 'outside', job.childSessionId))
    const different = disk.writeSession(job.parentSessionId, join(disk.root, 'cwd-bucket', 'development_fake-foreign'))
    await h.waits.ended('delegate-job', job.jobId, { status: 'done', text: 'development_fake' })
    await route.purge(job, rows)
    assert.ok([correct, outside, different].every(existsSync))
    assert.deepEqual(disk.unarchived, [])
    assert.equal(h.reports.filter(report => report.kind === 'delegate/cleanup-failed').length, 2)
})

test('native purge 在 Windows 上接受绝对路径大小写差异', { skip: process.platform !== 'win32' }, async t => {
    const h = harness()
    const disk = wireDiskSessions(t, h)
    const route = createNativeRoute(h.ctx, { preset: 'delegate', allowTools: [] })
    const job = { jobId: 'development_fake-case-purge', state: 'done', childSessionId: 'development_fake-child' }
    const dir = disk.writeSession(job.childSessionId)
    disk.paths.set(job.childSessionId, join(disk.root.toUpperCase(), 'CWD-BUCKET', job.childSessionId, 'events.jsonl'))
    await h.waits.ended('delegate-job', job.jobId, { status: 'done', text: 'development_fake' })
    await route.purge(job)
    assert.equal(existsSync(dir), false)
    assert.deepEqual(disk.unarchived, [job.childSessionId])
})

test('native 启动失败：父子目录已建，停止并保存失败结局后清理', async t => {
    const h = harness()
    const disk = wireDiskSessions(t, h, { result: new Promise(() => {}) })
    const get = h.ctx.get
    h.ctx.get = key => key === 'approval' ? { setPolicy() { throw new Error('development_fake_setup_failure') } } : get(key)
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: 'development_fake', cwd: WORKDIR }), /development_fake_setup_failure/)
    const job = [...h.records.values()][0]
    const ids = [job.childSessionId, job.parentSessionId]
    assert.equal(job.state, 'failed')
    assert.equal(h.waits.resultOf('delegate-job', job.jobId)?.status, 'failed')
    await waitFor(() => disk.unarchived.length === 2, '启动失败也应清理已建的两个会话')
    assert.deepEqual(disk.archived, ids)
    assert.deepEqual(disk.unarchived, ids)
    assert.deepEqual(disk.lifecycle, ['child-disposed', 'parent-disposed'])
    assert.ok(ids.every(id => disk.paths.has(id) && !existsSync(disk.paths.get(id))))
})

test('native 启动扫：清理恢复为 lost 的会话和仍在磁盘的历史会话', async t => {
    const before = harness()
    wire(before, { result: new Promise(() => {}) })
    const dispatched = await before.call('assistant_delegate', { model: 'ds', task: 'development_fake', cwd: WORKDIR })
    const running = before.records.get(dispatched.jobId)
    const mixed = { ...running, jobId: 'development_fake-history-mixed', state: 'done', endedAt: 1100,
        childSessionId: 'development_fake-history-present', parentSessionId: 'development_fake-history-missing',
    }
    const offDisk = { ...mixed, jobId: 'development_fake-history-off-disk',
        childSessionId: 'development_fake-off-disk-child', parentSessionId: 'development_fake-off-disk-parent',
    }
    const replay = { ...mixed, jobId: 'development_fake-history-replay', state: 'failed', memoryResumeLaunched: true,
        childSessionId: 'development_fake-replay-child', parentSessionId: 'development_fake-replay-parent',
    }
    await before.dispose()

    const h = harness({ stored: [running, mixed, offDisk, replay], waitTables: before.waitTables, deps: { sweepDelayMs: 0 } })
    const removable = [running.childSessionId, running.parentSessionId, mixed.childSessionId, replay.parentSessionId]
    const retained = ['development_fake-unrelated', replay.childSessionId]
    const offDiskIds = [mixed.parentSessionId, offDisk.childSessionId, offDisk.parentSessionId]
    const rows = [...removable, ...retained].map(id => ({ header: { id }, persisted: true, live: false }))
        .concat(offDiskIds.map(id => ({ header: { id }, persisted: false, live: false })))
    const disk = wireDiskSessions(t, h, { listSessions: () => rows })
    for (const id of [...removable, ...retained]) disk.writeSession(id)
    await waitFor(() => disk.unarchived.length >= removable.length, '启动扫应清理在盘的派活会话')

    assert.equal(h.records.get(running.jobId).state, 'lost')
    assert.equal(h.waits.resultOf('delegate-job', running.jobId)?.status, 'lost')
    assert.equal(h.records.get(mixed.jobId).state, 'done')
    assert.equal(h.records.get(offDisk.jobId).state, 'done')
    assert.deepEqual(disk.unarchived.toSorted(), removable.toSorted())
    assert.ok(removable.every(id => !existsSync(disk.paths.get(id))))
    assert.ok(retained.every(id => existsSync(disk.paths.get(id))))
})

test('native 路由交回微任务中 active 先变：已提交事实和一次清理结果交给任务层', async () => {
    const h = harness({ deps: { routes: [] } })
    const { archived, archiveCalls } = wire(h, { result: new Promise(() => {}) })
    const route = createNativeRoute(h.ctx, { preset: 'delegate', allowTools: [] })
    const start = route.start
    route.start = async input => {
        const started = await start(input)
        queueMicrotask(() => { h.ctx.core.drain.active = true })
        return started
    }
    h.provided.delegate.registerRoute(route)
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: 'development_fake_handoff', cwd: WORKDIR }), /已经开跑[\s\S]*停下并归档[\s\S]*先看工作树/)
    const job = [...h.records.values()][0]
    assert.equal(job.state, 'failed')
    assert.doesNotMatch(job.error, /没开跑/)
    assert.deepEqual(archived, [job.childSessionId, job.parentSessionId])
    assert.equal(archiveCalls.filter(call => call.id === job.childSessionId).length, 1)
    assert.equal(route.taskForChild(job.childSessionId), undefined)
})

for (const failure of ['missing-registry', 'archive-error']) test(`提交后中止清理 ${failure}：报告真实归档失败`, async () => {
    const h = harness()
    const gate = startGate()
    wire(h, { result: new Promise(() => {}), onArchive(id) { if (id.startsWith('session-')) throw new Error('development_fake_archive_error') } })
    const originalGet = h.ctx.get
    h.ctx.get = key => key === 'approval' ? { setPolicy: () => gate.wait() }
        : key === 'workspaceRegistry' && failure === 'missing-registry' ? undefined : originalGet(key)
    const launch = h.call('assistant_delegate', { model: 'ds', task: 'development_fake_cleanup_error', cwd: WORKDIR })
    launch.catch(() => {})
    try {
        await gate.entered
        h.ctx.core.drain.begin()
        await assert.rejects(Promise.race([launch, new Promise((_, reject) => setTimeout(() => reject(new Error('权限等待没被唤醒')), 200))]), /./)
        const job = [...h.records.values()][0]
        assert.match(job.error, /已经开跑[\s\S]*子会话[\s\S]*未能停下并归档[\s\S]*先看工作树/)
        assert.match(job.error, failure === 'missing-registry' ? /workspaceRegistry/ : /development_fake_archive_error/)
    } finally { gate.release() }
})

test('codex-cli spawn 中信号中止：补处理已中止信号，先挂 close 再 kill，不投递题目', async () => {
    const fake = fakeCodex(), controller = new AbortController()
    const route = createCodexCliRoute({}, { platform: 'linux', execFile: fake.execFile,
        spawn(...args) { const child = fake.spawn(...args); controller.abort(); return child },
    })
    const started = await route.start({ jobId: 'development_fake_late_abort', prompt: 'development_fake_prompt', cwd: WORKDIR, mode: 'read-only', model: 'development_fake_model', signal: controller.signal })
    assert.equal(fake.runs[0].child.killed, true)
    assert.equal(fake.runs[0].prompt, '')
    await assert.rejects(started.done, error => error.name === 'AbortError')
    await route.cleanup({ jobId: 'development_fake_late_abort' })
})

test('排空订阅覆盖派前检查、所有失败出口退订；正常原生启动时机不变', async () => {
    const h = harness()
    const { subagents } = wire(h)
    h.provided.delegate.addCheck(() => { h.ctx.core.drain.begin(); h.ctx.core.drain.end() })
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: 'development_fake_precheck', cwd: WORKDIR }), /部署前排空中/)
    assert.equal(subagents.started.length, 0)
    assert.equal(h.drainListeners.size, 0)
    const bad = harness()
    wire(bad)
    await assert.rejects(bad.call('assistant_delegate', { model: 'ds', task: '', cwd: WORKDIR }), /task 不能为空/)
    assert.equal(bad.drainListeners.size, 0)
    const checked = harness({ checkAcl: async () => { throw new Error('development_fake_check_error') } })
    wire(checked)
    await assert.rejects(checked.call('assistant_delegate', { model: 'ds', task: 'development_fake_check', cwd: WORKDIR, mode: 'workspace-write' }), /development_fake_check_error/)
    assert.equal(checked.drainListeners.size, 0)
    const saved = harness({ saveHook: async () => { throw new Error('development_fake_save_error') } })
    wire(saved)
    await assert.rejects(saved.call('assistant_delegate', { model: 'ds', task: 'development_fake_save', cwd: WORKDIR }), /development_fake_save_error/)
    assert.equal(saved.drainListeners.size, 0)
    const normal = harness({ config: { maxConcurrent: 1 } })
    const wired = wire(normal, { result: new Promise(() => {}) })
    const started = await normal.call('assistant_delegate', { model: 'ds', task: 'development_fake_normal', cwd: WORKDIR })
    assert.equal(wired.subagents.started.length, 1, '原生正常路径仍在 start 返回前提交提示')
    assert.equal(wired.subagents.started[0].spec.childId, started.childSessionId)
    assert.equal(normal.drainListeners.size, 0)
    await assert.rejects(normal.call('assistant_delegate', { model: 'ds', task: 'development_fake_full', cwd: WORKDIR }), /上限/)
    assert.equal(normal.drainListeners.size, 0)
    normal.ctx.core.drain.begin()
    assert.equal(wired.subagents.started[0].interrupted, undefined, '路由交回后不再中止已开跑任务')
})

test('codex-cli 路由：codex exec 带上沙箱、工作目录、模型和 --json，题目经标准输入；最后一段回复做结果，用量从 turn.completed 算，清理删掉临时文件', async () => {
    const fake = fakeCodex()
    const route = createCodexCliRoute({ command: 'codex' }, { platform: 'linux', spawn: fake.spawn, execFile: fake.execFile })
    await settle()
    assert.deepEqual(route.available(), { ok: true })
    await assert.rejects(route.check({ provider: 'demo-provider' }), /只接 Codex 自己的模型/)
    await route.check({ provider: 'openai-codex' })
    const signal = new AbortController().signal
    const started = await route.start({ jobId: 'dlg-1', prompt: '给示例模块补测试', cwd: WORKDIR, mode: 'workspace-write', model: 'demo-model', signal })
    const run = fake.runs[0]
    assert.equal(run.command, 'codex')
    for (const [flag, value] of [['--sandbox', 'workspace-write'], ['--cd', WORKDIR], ['--model', 'demo-model']]) assert.equal(run.args[run.args.indexOf(flag) + 1], value)
    assert.ok(run.args.includes('--json') && run.args.includes('--ephemeral') && run.args.at(-1) === '-')
    await run.finish('补好了')
    assert.equal(run.prompt, '给示例模块补测试')
    assert.deepEqual(await started.done, { text: '补好了' })
    assert.deepEqual(await route.usage({ jobId: 'dlg-1' }), { inputTokens: 400, cacheReadTokens: 600, outputTokens: 20, steps: 2 }, '新输入是总输入减缓存读；配置提示不算步数')
    const dir = run.args[run.args.indexOf('--output-last-message') + 1].replace(/[\\/]answer\.md$/, '')
    await route.cleanup({ jobId: 'dlg-1' })
    assert.ok(!existsSync(dir))
})

test('codex-cli 路由：取消就结束进程树（Windows 用 taskkill），结果按取消算；退出码不是 0 算失败', async () => {
    const fake = fakeCodex()
    const route = createCodexCliRoute({}, { platform: 'win32', spawn: fake.spawn, execFile: fake.execFile })
    await settle()
    const controller = new AbortController()
    const started = await route.start({ jobId: 'dlg-2', prompt: '跑很久', cwd: WORKDIR, mode: 'read-only', model: 'demo-model', signal: controller.signal })
    assert.match(fake.runs[0].command, /^"codex" "exec" "--json"/, 'Windows 上经 cmd 起 .cmd，每个参数都加引号')
    controller.abort()
    assert.deepEqual(fake.runs[0].killedBy, ['/PID', '4321', '/T', '/F'])
    fake.runs[0].child.exitCode = 1
    fake.runs[0].child.emit('close', 1)
    await assert.rejects(started.done, error => error.name === 'AbortError')
    const failing = await route.start({ jobId: 'dlg-3', prompt: '会失败', cwd: WORKDIR, mode: 'read-only', model: 'demo-model', signal: new AbortController().signal })
    fake.runs[1].child.stderr.write('模型不存在\n')
    await fake.runs[1].finish('', 2)
    await assert.rejects(failing.done, /退出码 2[\s\S]*模型不存在/)
    const limited = await route.start({ jobId: 'dlg-4', prompt: '额度用完', cwd: WORKDIR, mode: 'read-only', model: 'demo-model', signal: new AbortController().signal })
    await fake.runs[2].finish('看了一半', 0, { type: 'turn.failed', error: { message: '用量到上限了' } })
    await assert.rejects(limited.done, error => /这一轮失败了：用量到上限了/.test(error.message) && error.partial === '看了一半', '退出码是 0、Codex 报了这一轮失败也算失败')
    assert.deepEqual(usageFromEvents('不是 json\n{"type":"turn.completed","usage":{"input_tokens":5}}'), { inputTokens: 5, cacheReadTokens: 0, outputTokens: 0, steps: 0 })
})

test('codex-cli 路由（Windows）：目录里的 & 在引号里不会被当成命令分隔符；含 % 或 " 的参数直接拒绝', async () => {
    assert.equal(quote('D:/R&D/demo'), '"D:/R&D/demo"')
    assert.throws(() => quote('D:/100%/demo'), /" 或 %/)
    const fake = fakeCodex()
    const route = createCodexCliRoute({}, { platform: 'win32', spawn: fake.spawn, execFile: fake.execFile })
    await settle()
    await assert.rejects(route.start({ jobId: 'dlg-9', prompt: '示例', cwd: 'D:/100%/demo', mode: 'read-only', model: 'demo-model', signal: new AbortController().signal }), /" 或 %/)
    assert.equal(fake.runs.length, 0)
})

test('native：权限预设、审批、工具限制有一样没设上，就停下子会话、不派出去', async () => {
    const h = harness()
    const { subagents, archived } = wire(h)
    h.ctx.get = ((original) => key => (key === 'approval' ? { setPolicy: () => { throw new Error('审批服务出错') } } : original(key)))(h.ctx.get)
    await assert.rejects(h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, mode: 'workspace-write' }), /权限没设好，停下了[\s\S]*审批没设上/)
    assert.equal(subagents.started[0].interrupted.authority.kind, 'ancestor', '以父会话的名义打断')
    assert.equal(archived.length, 2, '子会话和空父会话都归档')
    assert.equal([...h.records.values()][0].state, 'failed')
})

test('没开的路由不去问它能不能用（问一次可能就要起进程）', async () => {
    let probes = 0
    const h = harness({ deps: { codexCli: { platform: 'linux', execFile: (_f, _a, _o, callback) => { probes += 1; callback(null, 'codex-cli 9.9.9') } } } })
    wire(h)
    await settle()
    const list = h.provided.delegate.routes()
    assert.deepEqual(list.find(item => item.name === 'codex-cli'), { name: 'codex-cli', registered: true, enabled: false, available: false, reason: '没开' })
    await h.call('assistant_delegate', { model: 'ds', task: '做一件事', cwd: WORKDIR, mode: 'read-only' })
    assert.equal(probes, 0)
})

test('交接引用：resolveJob 投影任务状态，未登记任务报错', async () => {
    const h = harness({ config: twoRoutes('demo-route') })
    wire(h)
    const fake = fakeRoute('demo-route')
    h.provided.delegate.registerRoute(fake.route)
    const started = await h.call('assistant_delegate', { model: 'ds', task: '给示例模块补一个测试，验证函数行为', cwd: WORKDIR, route: 'demo-route' })
    const resolveJob = h.resolvers.get('delegate')
    assert.equal(typeof resolveJob, 'function')
    const running = await resolveJob(started.jobId)
    assert.equal(running.state, 'running')
    assert.equal(running.line, '在跑 · demo-fast · 给示例模块补一个测试，验证函数行为')
    assert.equal(running.at, 1000)
    fake.calls.finish({ text: '做完了' })
    await settle()
    const done = await resolveJob(started.jobId)
    assert.equal(done.state, 'done')
    assert.equal(done.line, '完成 · demo-fast · 给示例模块补一个测试，验证函数行为 · 用时 0 秒')
    assert.equal(done.at, 1000)

    await assert.rejects(resolveJob('dlg-missing'), /找不到派活任务 dlg-missing/)
})

test('等待迁移：中枢、普通会话、外部调用方自动登记，等待中不交，结束各交一次', async () => {
    const people = [
        { kind: 'session', role: 'hub', sessionId: 'old-hub' },
        { kind: 'session', role: 'worker', sessionId: 'worker-c' },
        { kind: 'external', name: 'sample-client', readOnly: false },
    ]
    for (const who of people) {
        const fake = fakeRoute('demo-route')
        const h = harness({ who, config: twoRoutes('demo-route'), deps: { routes: [fake.route] } })
        const started = await h.call('assistant_delegate', { model: 'ds', task: '编出的测试任务', cwd: WORKDIR, route: 'demo-route' })
        assert.equal(h.registrations.length, 1)
        assert.deepEqual(h.registrations[0].who, who)
        const row = h.waits.list(who)[0]
        assert.equal(row.ref, started.jobId)
        assert.equal(row.state, 'waiting')
        await settle()
        assert.equal(h.deliveries.length, 0)
        // 改变交回时的调用身份，结果仍然归原登记者。
        h.caller.who = { kind: 'session', role: 'hub', sessionId: 'new-hub' }
        fake.calls.finish({ text: '编出的结果全文' })
        await settle()
        if (who.kind === 'external') {
            assert.equal(h.deliveries.length, 0, '外部调用方走收件箱，不推给中枢')
            const inbox = await h.waits.next(who, { timeoutMs: 0 })
            assert.equal(inbox.length, 1)
            assert.equal(inbox[0].ref, started.jobId)
            assert.match(inbox[0].text, /完成[\s\S]*编出的结果全文/)
            assert.deepEqual(inbox[0].usage, h.records.get(started.jobId).usage)
            await h.waits.ack([inbox[0].id], who)
            assert.deepEqual(await h.waits.next(who, { timeoutMs: 0 }), [])
        } else {
            assert.equal(h.deliveries.length, 1)
            assert.equal(h.deliveries[0].sessionId, who.role === 'hub' ? 'hub' : who.sessionId)
            assert.equal(h.deliveries[0].source.kind, 'wait-ended')
            assert.match(h.deliveries[0].text, /完成[\s\S]*编出的结果全文/)
        }
        await settle()
        assert.equal(h.waits.list(who).filter(row => row.state === 'delivered').length, 1)
        await h.dispose()
    }
})

test('等待迁移：validate 检查存在和发起者，中枢能看；卸载撤销种类声明', async () => {
    const h = harness({ who: { kind: 'session', role: 'worker', sessionId: 'worker-a' } })
    wire(h, { result: new Promise(() => {}) })
    const started = await h.call('assistant_delegate', { model: 'ds', task: '编出的任务', cwd: WORKDIR })
    const definition = h.declarations.get('delegate-job')
    assert.ok(definition)
    await definition.validate(started.jobId, h.caller.who)
    await definition.validate(started.jobId, { kind: 'session', role: 'hub', sessionId: 'hub' })
    await assert.rejects(Promise.resolve().then(() => definition.validate('missing', h.caller.who)), /没有任务|找不到/)
    await assert.rejects(Promise.resolve().then(() => definition.validate(started.jobId, { kind: 'session', role: 'worker', sessionId: 'other' })), /不是你派的/)
    await assert.rejects(Promise.resolve().then(() => definition.validate(started.jobId, { kind: 'external', name: 'worker-a' })), /不是你派的/)
    assert.match(await definition.fullText(started.jobId), /assistant_delegate_status[\s\S]*fullText/)
    await h.dispose()
    assert.equal(h.declarations.size, 0)
})

test('重启恢复：终态补交一次；被重启中断的任务只报告 lost', async () => {
    const who = { kind: 'session', role: 'worker', sessionId: 'worker-restart' }
    const fake = fakeRoute('demo-route')
    const start = fake.route.start
    fake.route.start = async input => ({ ...await start(input), sessions: { child: 'sample-restart-child' } })
    const text = '结果已经保存，摘要后面的全文也要交回'
    const childEvents = [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }]
    const before = harness({ who, config: { ...twoRoutes('demo-route'), outputChars: 3 }, deps: { routes: [fake.route] }, endedHook: async () => { throw new Error('development_fake: ended 前中断') } })
    const started = await before.call('assistant_delegate', { model: 'ds', task: '模拟重启的任务', cwd: WORKDIR, route: 'demo-route' })
    fake.calls.finish({ text })
    await settle()
    assert.equal(before.records.get(started.jobId).state, 'running', '新写入必须先有结局，不能先出现终态')
    assert.equal(before.waits.list(who)[0].state, 'waiting')
    await before.dispose()
    assert.equal(before.records.get(started.jobId).truncated, false, '结局失败时也不先写摘要')
    // development_fake：显式构造旧版已写终态、没写结局的历史记录，仍须支持一次性恢复。
    const legacy = { ...before.records.get(started.jobId), state: 'done', endedAt: 1000,
        result: Array.from(text).slice(0, 3).join(''), truncated: true, totalChars: Array.from(text).length }
    const h = harness({ stored: [legacy], waitTables: before.waitTables, childEvents })
    await settle()
    assert.equal(h.deliveries.length, 1)
    assert.equal(h.deliveries[0].sessionId, who.sessionId)
    assert.ok(h.deliveries[0].text.includes(text), '重启补 ended 从日志恢复全文，而不是只交任务记录的摘要')
    await h.dispose()
    const again = harness({ stored: [...h.records.values()], waitTables: h.waitTables, childEvents })
    await settle()
    assert.equal(again.deliveries.length, 0)

    // Host 重启打断的任务：启动时标成 lost，经等待服务交回原会话一次，不自动重开，交给路由清理
    {
        const before = harness({ who: { kind: 'session', role: 'worker', sessionId: 'worker-a' }, config: twoRoutes('demo-gone') })
        wire(before, { result: new Promise(() => {}) })
        before.provided.delegate.registerRoute(fakeRoute('demo-gone').route)
        const old = await before.call('assistant_delegate', { model: 'ds', task: '旧活', cwd: WORKDIR, mode: 'workspace-write' })
        const gone = await before.call('assistant_delegate', { model: 'ds', task: '路由已关', cwd: WORKDIR, route: 'demo-gone' })
        await before.dispose()
        const h = harness({ stored: [...before.records.values()], waitTables: before.waitTables,
            childEvents: [{ type: 'assistant/message', data: { usage: { inputTokens: 4, outputTokens: 2 } } }],
        })
        await settle()
        assert.equal(h.records.get(old.jobId).state, 'lost')
        assert.deepEqual(h.records.get(old.jobId).usage, { inputTokens: 4, cacheReadTokens: 0, outputTokens: 2, steps: 1 })
        assert.ok(h.reports.some(report => report.kind === 'delegate/lost'))
        assert.equal(h.deliveries[0].sessionId, 'worker-a')
        assert.equal(h.deliveries[0].source.kind, 'wait-ended')
        assert.match(h.deliveries[0].text, /被打断[\s\S]*没有自动重开[\s\S]*文件可能改了一半/)
        assert.match(h.deliveries[0].text, new RegExp(old.jobId))
        assert.match(h.deliveries[0].text, new RegExp(gone.jobId))
        assert.equal(h.records.get(gone.jobId).state, 'lost')
        assert.ok(h.reports.some(report => report.kind === 'delegate/cleanup-failed' && /demo-gone 没登记/.test(report.text)), '路由不在了只报一条')
        await settle()
        assert.equal(h.deliveries.length, 1, '同一登记者合批一次，重复扫描不再交')
    }
})

test('截断：按 Unicode 字数记录，全文从已保存的等待结局取，等待服务按自己的上限截', async () => {
    const text = '😀长'.repeat(11_000) + '全文结尾'
    const childEvents = [
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '过程文字' }] } } },
        { type: 'tool/result', data: { text: '不是结果' } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }, { type: 'tool-use' }] } } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '  ' }] } } },
    ]
    const who = { kind: 'external', name: 'sample-fulltext', readOnly: false }
    const h = harness({ who, childEvents, config: { outputChars: 7 } })
    wire(h, { result: Promise.resolve({ output: [{ type: 'text', text }] }) })
    const started = await h.call('assistant_delegate', { model: 'ds', task: '截断测试', cwd: WORKDIR })
    await settle()
    const record = await h.call('assistant_delegate_status', { jobId: started.jobId })
    assert.equal(record.truncated, true)
    assert.equal(record.totalChars, Array.from(text).length)
    assert.equal(record.result, Array.from(text).slice(0, 7).join(''))
    const full = await h.call('assistant_delegate_status', { jobId: started.jobId, fullText: true })
    assert.equal(full.result, text)
    assert.equal(full.truncated, false)
    assert.equal(h.records.get(started.jobId).truncated, true, '取全文不改持久化摘要')
    const inbox = await h.waits.next(who, { timeoutMs: 0 })
    assert.equal(inbox.length, 1)
    assert.match(inbox[0].text, /截了，共 \d+ 字[\s\S]*assistant_delegate_status[\s\S]*fullText/)
    assert.ok(inbox[0].text.includes(Array.from(text).slice(0, 100).join('')), '不是把任务记录的七个字充当等待结果全文')
    assert.ok(!inbox[0].text.includes('全文结尾'))
    assert.equal(inbox[0].fullText.includes(started.jobId), true)
    h.caller.who = { kind: 'external', name: 'other-client', readOnly: false }
    await assert.rejects(h.call('assistant_delegate_status', { jobId: started.jobId, fullText: true }), /不是你派的/)
})

test('无子会话路由终态投影写入中崩溃，完整结局已存且重启修复投影', async () => {
    const who = { kind: 'external', name: 'development_fake-crash', readOnly: false }
    const fake = fakeRoute('development_fake-no-child')
    const text = '不能丢失的完整结局😀'.repeat(10)
    const h = harness({ who, config: { ...twoRoutes(fake.route.name), outputChars: 3 }, deps: { routes: [fake.route] },
        saveHook: (_id, row) => { if (row.state === 'done') throw new Error('development_fake: 写终态投影时崩溃') },
    })
    const job = await h.call('assistant_delegate', { model: 'ds', task: '崩溃窗口', cwd: WORKDIR, route: fake.route.name })
    fake.calls.finish({ text })
    await settle()
    assert.equal(h.records.get(job.jobId).state, 'running', '投影尚未写成')
    assert.equal(h.waits.resultOf('delegate-job', job.jobId)?.text, text, '写终态投影之前完整结局必须已持久化')
    await h.dispose()
    const restored = harness({ who, stored: [...h.records.values()], waitTables: h.waitTables, config: { outputChars: 3 } })
    await settle()
    const record = await restored.call('assistant_delegate_status', { jobId: job.jobId })
    assert.equal(record.state, 'done', '按完整结局修复，不误判 lost')
    assert.equal(record.result, Array.from(text).slice(0, 3).join(''))
    assert.equal((await restored.call('assistant_delegate_status', { jobId: job.jobId, fullText: true })).result, text)
    assert.equal((await restored.waits.next(who, { timeoutMs: 0 }))[0].status, 'done')
})

function historicalJob(jobId, extra = {}) {
    return { jobId, caller: { kind: 'external', id: 'development_fake-recovery' }, route: 'development_fake-route',
        provider: 'demo-provider', model: 'demo-fast', mode: 'read-only', cwd: WORKDIR, task: '历史任务',
        state: 'done', startedAt: 100, endedAt: 200, result: '可用摘要', truncated: true, totalChars: 100,
        error: null, usage: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, steps: 1 }, warnings: [], ...extra }
}

for (const missingLog of [false, true]) test(`历史全文恢复逐条隔离（${missingLog ? '日志缺失' : '没有子会话'}），好记录恢复且新派活不受阻`, async () => {
    const who = { kind: 'external', name: 'development_fake-recovery', readOnly: false }
    const bad = historicalJob('development_fake-bad', missingLog ? { childSessionId: 'missing-child' } : {})
    const good = historicalJob('development_fake-good', { result: '正常全文', truncated: false, totalChars: 4 })
    const fake = fakeRoute('development_fake-route')
    const h = harness({ who, stored: [bad, good], config: twoRoutes(fake.route.name), deps: { routes: [fake.route] } })
    h.ctx.core.readEvents = async () => { throw new Error('development_fake: 日志缺失') }
    for (const row of [bad, good]) await h.waits.register({ kind: 'delegate-job', ref: row.jobId }, who)
    await settle()
    const inbox = await h.waits.next(who, { timeoutMs: 0 })
    assert.equal(inbox.length, 2)
    const failed = inbox.find(row => row.ref === bad.jobId)
    assert.equal(failed.status, 'recovery_failed')
    assert.match(failed.text, /恢复失败[\s\S]*可用摘要/)
    assert.equal(inbox.find(row => row.ref === good.jobId).text.includes('正常全文'), true)
    await assert.rejects(h.call('assistant_delegate_status', { jobId: bad.jobId, fullText: true }), /取不到全文/)
    assert.equal((await h.call('assistant_delegate_status', { jobId: good.jobId, fullText: true })).result, '正常全文')
    const fresh = await h.call('assistant_delegate', { model: 'ds', task: '新任务照常派', cwd: WORKDIR, route: fake.route.name })
    assert.equal(fake.calls.started.length, 1)
    fake.calls.finish({ text: '新任务正常完成' }); await settle()
    assert.equal((await h.call('assistant_delegate_status', { jobId: fresh.jobId })).state, 'done')
})

test('取全文：所有路由从已保存的等待结局读取，日志缺失也不拿摘要冒充', async () => {
    const h = harness({ config: { outputChars: 2 } })
    wire(h, { result: Promise.resolve({ output: [{ type: 'text', text: '编出的长结果' }] }) })
    const started = await h.call('assistant_delegate', { model: 'ds', task: '编出的任务', cwd: WORKDIR })
    await settle()
    assert.equal((await h.call('assistant_delegate_status', { jobId: started.jobId, fullText: true })).result, '编出的长结果')
    h.ctx.core.readEvents = async () => { throw new Error('development_fake: 日志读不出') }
    assert.equal((await h.call('assistant_delegate_status', { jobId: started.jobId, fullText: true })).result, '编出的长结果')
    const fake = fakeRoute('demo-route')
    const other = harness({ config: { ...twoRoutes('demo-route'), outputChars: 2 }, deps: { routes: [fake.route] } })
    const noChild = await other.call('assistant_delegate', { model: 'ds', task: '无子会话', cwd: WORKDIR, route: 'demo-route' })
    const text = '没有日志的长结果'.repeat(3000)
    fake.calls.finish({ text })
    await settle()
    const notice = other.deliveries[0].text
    const hint = /assistant_delegate_status\(\{ jobId: ("[^"]+"), fullText: true \}\)/.exec(notice)
    assert.ok(hint, '按真实截断提示取全文')
    assert.equal((await other.call('assistant_delegate_status', { jobId: JSON.parse(hint[1]), fullText: true })).result, text)
})
