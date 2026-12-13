/**
 * CLI 执行方插件的登记（`cli/index.js`）。
 *
 * 用替身的宿主跑 `apply`：看登记了什么（两条端点路径、执行方能力、模型提供方、额度来源），
 * 钩子路径把事件交给适配器、交回 `{ stdout }`，几个小工具（凭据里的 key、底子环境、短路径、额度详情）的形状。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { runInNewContext } from 'node:vm'

import { apply, MODEL_FALLBACK_SOURCE, QUOTA_ALERT_SOURCE, TIMEOUT_RESUME_SOURCE, quotaDetailOf, shortPath, wire, inject } from '../index.js'
import { Config } from '../config.js'
import { CliAdapter, DRIVER } from '../adapter.js'
import { COMPACT_REPLY } from '../prompt.js'
import { settingsCall } from '../../framework/test/context-settings-helper.mjs'
import { createProvenance } from '../../framework/core/provenance.js'

const provenance = createProvenance({ readEvents: async () => [] })

/** 替身宿主：只记下登记的东西，`effect` 收集撤销函数。 */
function fakeContext() {
    const disposers = []
    const seen = { routes: new Map(), fetchRoutes: new Map(), events: new Map(), executors: [], adapters: [], sources: [], reports: [], failed: [] }
    const connection = { fetch: { register(route) {
        seen.fetchRoutes.set(route.path, route)
        return () => seen.fetchRoutes.delete(route.path)
    } } }
    const ctx = {
        logger: { debug() {}, warn() {}, info() {} },
        effect(fn) {
            const dispose = fn()
            if (typeof dispose === 'function') disposers.push(dispose)
            return dispose
        },
        get: key => key === 'connection' ? connection : undefined,
        inject: (_keys, apply) => apply(ctx),
        on: (name, handler) => seen.events.set(name, handler),
        agents: { get: () => undefined },
        storageDomain: { open: async () => { throw new Error('这个测试不开存储') } },
        llm: {
            registerAdapter(routes, adapter) {
                seen.adapters.push({ routes, adapter })
                return () => { seen.adapters = seen.adapters.filter(item => item.adapter !== adapter) }
            },
        },
        core: {
            provenance,
            classify: message => message.source.intent,
            report: (kind, detail) => seen.reports.push({ kind, detail }),
            declareSource: (kind, declaration) => {
                seen.sources.push({ kind, declaration })
                return () => {}
            },
            toolEndpoint: {
                route: (name, handler) => {
                    seen.routes.set(name, handler)
                    return () => seen.routes.delete(name)
                },
                open: async () => ({ url: 'http://127.0.0.1:1/x', token: 't' }),
                close: () => {},
            },
            executors: { register: entry => seen.executors.push(entry) },
            hooks: {
                run: async () => ({}),
                bindTurn: async (...args) => { seen.bindTurn = args; return { bound: true, persisted: true, record: { checks: [], decision: null } } },
                abandonTurn: async (...args) => { seen.abandonTurn = args; return { persisted: true, quarantined: false } },
                segments: async (...args) => { seen.segments = args; return { persisted: true, quarantined: false } },
                failed: (event, detail) => {
                    seen.failed.push({ event, ...detail })
                    return event === 'toolBefore' ? { deny: '检查没跑成' } : {}
                },
                beginTurn: () => 1,
                SENTINEL: '\u0000',
            },
            turns: { open: sessionId => { seen.turnsOpen = sessionId; return { turn: 7, step: 3 } } },
            sessions: { hub: () => null, roleOf: () => null },
            drain: { onEnded: fn => seen.events.set('drain/ended', fn) },
            timezone: 'UTC',
        },
    }
    return { ctx, seen, dispose: () => { for (const fn of disposers.reverse()) fn() } }
}

/** 一个最小的请求：带上 JSON 正文。 */
function fakeRequest(body) {
    const req = new EventEmitter()
    setImmediate(() => {
        if (body !== undefined) req.emit('data', Buffer.from(body))
        req.emit('end')
    })
    return req
}

/** 记下写回的状态码和正文。 */
function fakeResponse() {
    let finish
    const done = new Promise((resolve) => { finish = resolve })
    const res = {
        status: null,
        body: null,
        writeHead(status) { res.status = status },
        end(text) {
            res.body = text
            finish()
        },
    }
    return { res, done }
}

test('apply 登记两条端点路径、执行方能力、cli-agy 提供方和额度来源；卸下时撤销提供方', async () => {
    const { ctx, seen, dispose } = fakeContext()
    apply(ctx, Config({ node: 'C:/示例/node.exe' }))
    try {
        assert.deepEqual([...seen.routes.keys()].sort(), ['cli-hooks', 'gemini'])
        assert.equal(seen.executors.length, 1)
        const entry = seen.executors[0]
        assert.equal(entry.id, 'cli')
        assert.equal(entry.handles({ provider: 'cli-agy' }), true)
        assert.equal(entry.handles({ provider: 'agent-sdk' }), false)
        for (const key of ['runTurn', 'openingSegments', 'perTurnContext', 'toolEndpoint', 'interrupt', 'newConversation', 'usage']) {
            assert.ok(entry.required[key], `必备能力 ${key}`)
        }
        assert.deepEqual(entry.optional.hooks, ['turnStart', 'toolBefore', 'toolAfter', 'turnEnd', 'turnSettled'])
        assert.equal(entry.optional.finalDisplay, true)
        assert.equal(entry.optional.steer('s1', { messageId: 'u1' }), 'deferred')
        assert.deepEqual(entry.optional.steerSeen('s1'), new Set())
        for (const absent of ['skills', 'skillFilter', 'compact', 'compactInstructions', 'fallbackThreshold', 'surface', 'imageAccounting', 'handoffTurn']) {
            assert.equal(entry.optional[absent], undefined, `CLI 不声明 ${absent}`)
        }
        assert.equal(entry.optional.quotaGate.state(), 'ok')
        assert.equal(typeof entry.optional.quotaGate.handedOver, 'function', '被唤醒的那一轮被准入拦下时，核心要能调它')
        assert.deepEqual(entry.optional.activity('s1'), { background: 0, busy: false, lastOutputAt: null })
        assert.equal(entry.required.usage('s1'), null, '存储还没打开、没有绑定时 usage 交回 null，不抛')
        assert.equal(seen.adapters.length, 1)
        assert.deepEqual(seen.adapters[0].routes, ['cli-agy'])
        const adapter = seen.adapters[0].adapter
        const bindResult = await adapter.deps.hooks.bindTurn('s1', 'ht-1', { role: 'answer', turn: 7 })
        assert.deepEqual(seen.bindTurn, ['s1', 'ht-1', { role: 'answer', turn: 7 }])
        assert.deepEqual(bindResult, { bound: true, persisted: true, record: { checks: [], decision: null } })
        const abandonResult = await adapter.deps.hooks.abandonTurn('s1', 'ht-2', 'no-dsh-turn')
        assert.deepEqual(seen.abandonTurn, ['s1', 'ht-2', 'no-dsh-turn'])
        assert.deepEqual(abandonResult, { persisted: true, quarantined: false })
        const segmentResult = await adapter.deps.hooks.segments('s1', { turn: 7, step: 3, pieces: [] })
        assert.deepEqual(seen.segments, ['s1', { turn: 7, step: 3, pieces: [] }])
        assert.deepEqual(segmentResult, { persisted: true, quarantined: false })
        assert.deepEqual(adapter.deps.turns.open('s1'), { turn: 7, step: 3 })
        assert.equal(seen.turnsOpen, 's1')
        assert.equal(seen.sources.length, 4)
        assert.equal(seen.sources[0].declaration.intent, 'prompt')
        assert.equal(seen.sources[0].declaration.speaker.plugin, 'cli-executor')
        assert.deepEqual(seen.sources[1], {
            kind: MODEL_FALLBACK_SOURCE,
            declaration: { intent: 'context', form: 'notice', annotate: false, audience: 'native-only', speaker: { kind: 'program', plugin: 'cli-executor' } },
        })
        assert.deepEqual(seen.sources[2], {
            kind: QUOTA_ALERT_SOURCE,
            declaration: { intent: 'prompt', annotate: false, speaker: { kind: 'program', plugin: 'cli-executor' } },
        })
        assert.deepEqual(seen.sources[3], {
            kind: TIMEOUT_RESUME_SOURCE,
            declaration: { intent: 'prompt', form: 'notice', annotate: true, speaker: { kind: 'program', plugin: 'cli-executor' } },
        })
        assert.equal(typeof entry.optional.slotGate.acquire, 'function')
        assert.equal(typeof entry.optional.slotGate.enqueue, 'function')
        assert.equal(entry.optional.queueState('s1'), null)
        const queue = seen.fetchRoutes.get('/api/galatea-cli/queue')
        assert.deepEqual(queue.methods, ['GET'])
        const snapshot = await queue.fetch()
        assert.equal(snapshot.headers.get('cache-control'), 'no-store')
        assert.deepEqual(await snapshot.json(), { maxProcesses: 6, occupied: 0, holders: [], waiters: [] })
        assert.equal(seen.reports.some(item => item.kind === 'cli/hook-path'), false, '配了 node 就不报')
    } finally {
        dispose()
    }
    assert.equal(seen.adapters.length, 0, '卸下时撤销提供方')
    assert.equal(seen.fetchRoutes.size, 0)
})

test('真实 Host 的 CLI 槽满回箱、释放唤醒、插件重启和排空后恢复队列', { timeout: 30_000 }, async t => {
    const { makeHarness, createUserMessage, waitFor } = await import('../../framework/test/harness.mjs')
    const { join } = await import('node:path')
    const h = await makeHarness(t)
    const core = h.ctx.core
    const reports = []
    core.onReport(entry => reports.push(entry))
    const id = 'development-fake-cli-waiter'
    const stale = 'development-fake-empty-waiter'
    const agent = await h.createSession(id)
    await h.createSession(stale)
    const holder = await h.createSession('development-fake-holder')
    let admitted = 0
    const gate = await h.pluginContext('development-fake-cli-team')
    gate.core.turnGate.register('team', { admit: () => ({ ok: true }), admitted: () => { admitted++ } })
    await core.sessions.assign(id, 'team', { team: 'demo', member: 'cli', by: { kind: 'program', plugin: 'test' } })
    let queueRoute
    const connection = await h.ctx.plugin({ name: 'development-fake-connection', apply: ctx => {
        ctx.provide('connection', { fetch: { register: route => {
            queueRoute = route
            return () => { queueRoute = undefined }
        } } })
        ctx.provide('sessionTitle', { get: session => ({ title: session === holder.session ? '制作人' : '排队成员' }) })
    } })
    t.after(() => connection.dispose())
    agent.model.select({ provider: 'cli-agy', model: 'gemini-3.8-flash' })
    let freeMB = 100
    let spawned = 0
    const jobs = {
        memory: async () => ({ commitFreeMB: freeMB }),
        close() {},
        end: async () => false,
        // development_fake：只替换 provider 进程边界，Host、AgentLoop、核心和 CLI 适配器都照常运行。
        prepare: async () => () => {
            spawned++
            const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
            child.stdin.on('finish', () => setImmediate(() => {
                child.stdout.end([
                    { event: 'init', conversation_id: 'development-fake-conv' },
                    { event: 'result', result: { conversation_id: 'development-fake-conv', status: 'SUCCESS', response: '完成' } },
                ].map(value => JSON.stringify(value)).join('\n') + '\n')
                child.emit('close', 0)
            }))
            return child
        },
    }
    const mount = async () => {
        const fiber = await h.ctx.plugin({ name: 'cli-executor', inject, apply: (ctx, config) => wire(ctx, config, {
            jobs, startupDelayMs: 0, verify: async () => ({ ok: true, version: '1.5.8' }),
        }) }, Config({ node: process.execPath, dataRoot: join(h.root, 'cli-data'), defaultCwd: h.workDirectory, maxProcesses: 1,
            minCommitMB: 1, drivers: { agy: { path: 'development-fake-agy' } } }))
        t.after(() => fiber.dispose())
        const adapter = h.ctx.llm.adapters.get('cli-agy').adapter
        await adapter.deps.ready()
        return { fiber, capacity: adapter.deps.capacity }
    }
    const input = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const rows = () => h.ctx.storageDomain.get('galatea_cli').table('waiters')
    const queue = () => core.executors.queueState(id)
    const first = await mount()
    let release = await first.capacity.acquire('development-fake-holder')
    const original = input('输入只处理一次')
    agent.followup(original)
    await waitFor(() => rows().get(id) !== undefined, '槽满消息刷盘后记录 waiter')
    await agent.whenIdle()
    assert.equal(agent.status, 'idle')
    assert.equal(spawned, 0)
    assert.equal(admitted, 0)
    assert.deepEqual(core.turnGate.active('team'), [])
    assert.equal((await queue()).position, 1)
    assert.equal((await queue()).occupied, 1)
    const snapshot = await queueRoute.fetch().json()
    assert.deepEqual(snapshot, {
        maxProcesses: 1, occupied: 1,
        holders: [{ sessionId: String(holder.session.id), title: '制作人', since: snapshot.holders[0].since }],
        waiters: [{ sessionId: id, title: '排队成员', since: rows().get(id).since, reason: 'slot', position: 1 }],
    })
    assert.equal([...agent.inbox.nextStep, ...agent.inbox.nextTurn].filter(item => item.id === original.id).length, 1)
    assert.equal(reports.some(entry => entry.kind === 'turn-failed'), false)
    release()
    await waitFor(() => spawned === 1 && rows().get(id) === undefined, '释放共享槽后自动唤醒并认领')
    await agent.whenIdle()
    assert.equal(await queue(), null)
    assert.equal(admitted, 1)

    release = await first.capacity.acquire('development-fake-holder')
    const racing = input('刷盘期间释放最后一个槽')
    const beforeRace = (await h.turnEnds(id)).length
    const flush = h.ctx.sessions.flush.bind(h.ctx.sessions)
    let releasedDuringFlush = false
    const flushMock = t.mock.method(h.ctx.sessions, 'flush', async session => {
        if (session === agent.session && !releasedDuringFlush
            && [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(item => item.id === racing.id)) {
            assert.equal(rows().get(id), undefined)
            releasedDuringFlush = true
            release()
        }
        return flush(session)
    })
    try {
        agent.followup(racing)
        await waitFor(() => spawned === 2 && rows().get(id) === undefined, '回箱刷盘前放出的槽仍能叫醒')
        await agent.whenIdle()
        assert.equal(releasedDuringFlush, true)
        assert.deepEqual((await h.turnEnds(id)).slice(beforeRace).map(event => event.data.reason.kind), ['blocked', 'completed'])
    } finally {
        flushMock.mock.restore()
    }

    release = await first.capacity.acquire('development-fake-holder')
    agent.followup(input('重启后继续'))
    await waitFor(() => rows().get(id) !== undefined, '第二条输入进入持久队列')
    await agent.whenIdle()
    const pending = rows().get(id)
    await rows().put(stale, { sessionId: stale, since: pending.since, reason: 'slot' })
    await core.drain.begin({ by: 'CLI 排队测试', maxMs: 60_000 })
    freeMB = 0
    await first.fiber.dispose()
    release()

    const second = await mount()
    await waitFor(async () => (await queue())?.since === pending.since && rows().get(stale) === undefined, '启动恢复持久队列并清理空等待项')
    assert.ok(reports.some(entry => entry.kind === 'cli/waiting-slot' && entry.data.subject === stale && entry.data.resolved))
    assert.equal(spawned, 2)
    freeMB = 100
    assert.equal((await core.drain.end()).ended, true)
    await waitFor(() => spawned === 3 && rows().get(id) === undefined, '排空结束再次核对并唤醒')
    await agent.whenIdle()
    assert.equal(second.capacity.snapshot().occupied, 0)
    assert.equal(admitted, 3)
})

test('侧栏 CLI 排队快照每 3 秒共享刷新，隐藏时暂停', async () => {
    let definition
    let interval
    let visibilityChanged
    let requests = 0
    const slots = new Map()
    const disposers = []
    const document = {
        visibilityState: 'visible',
        addEventListener: (_name, fn) => { visibilityChanged = fn },
        removeEventListener: () => { visibilityChanged = undefined },
    }
    const clock = { now: () => 120_000 }
    runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
        window: { __ModuleLoader__: { load: value => { definition = value } } },
        document, Date: clock, AbortController,
        fetch: async (path, options) => {
            assert.equal(path, 'api/galatea-cli/queue')
            assert.equal(options.credentials, 'same-origin')
            requests++
            return Response.json({ maxProcesses: 6, occupied: 1, holders: [{ sessionId: 'holder', title: '制作人', since: 0 }],
                waiters: [{ sessionId: 'waiting', title: '程序', since: 60_000, reason: 'slot', position: 1 }] })
        },
        setInterval: (fn, ms) => { assert.equal(ms, 3000); interval = fn; return fn },
        clearInterval: () => { interval = undefined },
    })
    const client = definition.factory(() => ({
        createElement: (type, props, text) => ({ type, props, text }),
        useSyncExternalStore: (_subscribe, read) => read(),
    }))
    assert.deepEqual([...client.inject], ['slots'])
    client.apply({
        effect: fn => disposers.push(fn()),
        slots: {
            inject: (_name, fn) => fn(),
            register: ({ name }, render) => { slots.set(name, render); return () => slots.delete(name) },
        },
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests, 1)
    assert.equal(slots.get('sidebar.session.row.leading')({ sessionId: 'waiting' }).props['aria-label'], '排队')
    assert.equal(slots.get('sidebar.session.row.trailing')({ sessionId: 'waiting' }).text, '排队 #1')
    assert.match(slots.get('sidebar.session.row.hover')({ sessionId: 'waiting' }).text, /第 1 位 · 已排 1 分钟（当前 1\/6 占用：制作人）/)
    for (const render of slots.values()) assert.equal(render({ sessionId: 'holder' }), null)
    await interval()
    assert.equal(requests, 2)
    document.visibilityState = 'hidden'
    visibilityChanged()
    assert.equal(interval, undefined)
    document.visibilityState = 'visible'
    visibilityChanged()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requests, 3)
    for (const dispose of disposers.reverse()) dispose()
    assert.equal(visibilityChanged, undefined)
    assert.equal(slots.size, 0)
})

test('正式 CLI 声明与真实假进程环境一致，自定义保真、HOME 仍隔离', async t => {
    const { makeHarness, SessionId, createUserMessage, waitFor } = await import('../../framework/test/harness.mjs')
    const { listenAvoidingBadPorts } = await import('../../framework/core/endpoint.js')
    const { wire, inject } = await import('../index.js')
    const { sessionHome } = await import('../agy/home.js')
    const { spawn } = await import('node:child_process')
    const { createServer } = await import('node:http')
    const { writeFile, readFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const h = await makeHarness(t)
    const upstreamServer = createServer((req, res) => {
        req.resume()
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } })}\n\n`)
    })
    const upstreamPort = await listenAvoidingBadPorts(upstreamServer, 0, '127.0.0.1')
    t.after(() => new Promise((resolve) => {
        upstreamServer.closeAllConnections?.()
        upstreamServer.close(() => resolve())
    }))
    const upstreamUrl = `http://127.0.0.1:${upstreamPort}`
    const scenario = join(h.root, 'development_fake_scenario.json')
    const fakeProcess = join(h.root, 'development_fake_capture.mjs')
    const fakeUrl = new URL('./fake-agy.mjs', import.meta.url).href
    await writeFile(fakeProcess, `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.DEVELOPMENT_FAKE_CAPTURE, JSON.stringify({ custom: process.env.DEVELOPMENT_FAKE_CUSTOM, home: process.env.HOME, key: process.env.GOOGLE_API_KEY }));\nawait import(${JSON.stringify(fakeUrl)});\n`)
    await writeFile(scenario, JSON.stringify({ conversationId: 'development_fake_conversation', steps: [{ do: 'text', text: 'development_fake_reply' }] }))
    const spawned = []
    const dataRoot = join(h.root, 'development_fake_cli')
    const fiber = await h.ctx.plugin({ name: 'development_fake_cli', inject, apply: (ctx, config) => wire(ctx, config, {
        startupDelayMs: 3_600_000, verify: async () => ({ ok: true, version: '1.5.8' }), apiKey: async () => 'development_fake_key',
        jobs: { close() {}, end: async () => false, prepare: async sessionId => ({ args, cwd, env }) => {
            spawned.push({ sessionId, env })
            return spawn(process.execPath, [fakeProcess, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        } },
    }) }, Config({ node: process.execPath, dataRoot, defaultCwd: h.workDirectory, minCommitMB: 0, drivers: { agy: { path: 'development_fake_agy', upstream: upstreamUrl } } }))
    t.after(() => fiber.dispose())
    for (const protectedHome of [false, true]) {
        const id = `development_fake_cli_${protectedHome ? 'protected' : 'ordinary'}`
        const capture = join(h.root, `${id}.json`)
        h.ctx.core.sessionPolicy.add(candidate => candidate === id ? { env: { FAKE_AGY_SCENARIO: scenario, DEVELOPMENT_FAKE_CAPTURE: capture, DEVELOPMENT_FAKE_CUSTOM: 'development_fake_value',
            ...protectedHome ? { HOME: 'R:/development_fake/requested_home' } : {} } } : undefined)
        const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' },
            agentOptions: { provider: 'cli-agy', model: 'gemini-3.8-flash' }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
        t.after(() => handle.dispose())
        const resources = await h.ctx.core.executors.resourceGuardOf(id)
        assert.equal(resources.executorId, 'cli')
        assert.equal(resources.sessionEnv, !protectedHome)
        assert.equal(h.ctx.core.executors.hasFor('cli', 'processDeny'), false)
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'development_fake_prompt' }], source: { kind: 'user' } }))
        await waitFor(async () => (await h.turnEnds(id)).length === 1, 'development_fake CLI 轮完成', 400)
        const actual = spawned.find(entry => entry.sessionId === id)
        assert.ok(actual, '实际假进程已由正式适配器启动')
        assert.equal(actual.env.DEVELOPMENT_FAKE_CUSTOM, 'development_fake_value')
        assert.equal(actual.env.HOME, sessionHome(dataRoot, id))
        assert.notEqual(actual.env.HOME, 'R:/development_fake/requested_home')
        const childEnv = JSON.parse(await readFile(capture, 'utf8'))
        assert.equal(childEnv.custom, 'development_fake_value')
        assert.equal(childEnv.home, sessionHome(dataRoot, id))
        assert.notEqual(childEnv.key, 'development_fake_key', '真实 provider key 不进入假进程')
    }
})

test('CLI 的会话和项目兜底线不生效：上下文报告一次，同一会话不重报', async t => {
    const { makeHarness, SessionId, waitFor } = await import('../../framework/test/harness.mjs')
    const ContextModule = await import('../../framework/context/index.js')
    const { mkdir } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const h = await makeHarness(t, { controller: true })
    // development_fake 宿主只提取 CLI 正式登记的能力；不会起 CLI 或连外部服务。
    const fake = fakeContext()
    apply(fake.ctx, Config({ node: 'C:/示例/node.exe' }))
    t.after(() => fake.dispose())
    const declaration = fake.seen.executors[0]
    const probe = await h.pluginContext('development-fake-cli')
    probe.core.executors.register({ ...declaration, handles: () => true })
    const context = await h.ctx.plugin(ContextModule, {})
    t.after(() => context.dispose())
    const reports = []
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    const path = join(h.workDirectory, 'cli-project')
    await mkdir(path, { recursive: true })
    const project = await h.ctx.workspaceRegistry.create(path, 'CLI 测试')
    await h.createSession('cli-session', { cwd: path })
    await project.attachSession(SessionId('cli-session'))
    await h.ctx.context.usage('cli-session')
    const failures = () => reports.filter(item => item.kind === 'context/fallback-threshold-unavailable')
    assert.equal(failures().length, 0, '只继承默认线时不报逐会话不生效')
    await settingsCall(h, { action: 'set', scope: 'project', id: String(project.id), name: 'context.fallbackCompactAt', value: 120_000 })
    await waitFor(() => failures().length === 1, '项目设置不生效报告')
    assert.equal(failures()[0].sessionId, 'cli-session')
    assert.equal(failures()[0].text, `执行方 ${declaration.id} 未提供兜底线设置能力，project 级兜底线未生效；压缩由执行方自身策略决定`)
    assert.deepEqual(failures()[0].data, {
        subject: 'cli-session', resolved: false, persistent: true, executor: declaration.id,
        source: 'project', tokens: 120_000, reason: 'set-missing',
    })
    await settingsCall(h, { action: 'set', scope: 'session', id: 'cli-session', name: 'context.fallbackCompactAt', value: 100_000 })
    await h.ctx.context.usage('cli-session')
    await h.ctx.parallel('agent/created', { agent: h.ctx.agents.get(SessionId('cli-session')) })
    assert.equal(failures().length, 1, '同一会话持续缺 set，改变显式来源也不重复报')
})

test('重放同一请求：文字与显示段只交一份，候选按新 DSH 轮重绑', async () => {
    const config = Config({ node: 'C:/示例/node.exe' })
    const record = { checks: [{ id: 'check-1' }], decision: { text: '最终显示', withheld: false } }
    const adapter = new CliAdapter(config, {
        resolve: provenance.resolve,
        ready: async () => {},
        quotaStore: { load: async () => null, save: async () => {} },
        store: { binding: () => ({ driver: 'cli', lastMessageId: 'u1', conversationId: 'agy-1' }) },
        verify: async () => ({ ok: true, version: '1.5.8' }),
        turns: { open: () => ({ turn: 42, step: 8 }) },
        hooks: {
            bindTurn: async (...args) => { bindCalls.push(args); return { bound: true, persisted: true } },
            segments: async (...args) => { segmentCalls.push(args); return { persisted: true } },
        },
        endpoint: { open: async () => { endpointCalls++; throw new Error('重放不该开端点') } },
        jobs: { prepare: async () => { prepareCalls++; throw new Error('重放不该准备作业') } },
    })
    const bindCalls = []
    const segmentCalls = []
    let endpointCalls = 0
    let prepareCalls = 0
    const prior = {
        text: '正文\n\n最终显示',
        candidates: [{ hookTurn: 'agy-turn-old', role: 'answer', record }],
        tags: [
            ['answer-tag', { role: 'answer', hookTurn: 'agy-turn-old' }],
            ['display-tag', { role: 'display', hookTurn: 'agy-turn-old' }],
        ],
    }
    adapter.ledger.finish('s1', {
        plan: { lastMessageId: 'u1' }, requestTail: 'u1',
        pieces: [{ text: '正文', tag: 'answer-tag' }, { text: '最终显示', tag: 'display-tag' }], outcome: prior,
    })

    const messages = [{ role: 'user', id: 'u1', content: [{ type: 'text', text: '先前的问题' }] }]
    const emitted = []
    for await (const item of adapter.stream({ sessionId: 's1', provider: 'cli-agy', model: 'gemini-3.8-flash', messages })) {
        if (item.type === 'text-delta') emitted.push(item.text)
    }
    assert.deepEqual(emitted, ['正文', '最终显示'], '重放文字与第一次相同，显示段没有再次追加')
    assert.deepEqual(bindCalls, [['s1', 'agy-turn-old', { role: 'answer', turn: 42, record }]])
    assert.deepEqual(segmentCalls, [['s1', {
        turn: 42, step: 8,
        pieces: [
            { piece: 0, role: 'answer', hookTurn: 'agy-turn-old' },
            { piece: 1, role: 'display', hookTurn: 'agy-turn-old' },
        ],
    }]], '段在第二次 DSH 轮交回，块号按本次实际出块顺序编号')
    assert.equal(endpointCalls, 0)
    assert.equal(prepareCalls, 0)

    // 重放用 ledger.decide 的 requestTail 相同且本轮无新输入这一支，结果来自已缓存请求。
    const nullTurnCallsBefore = { binds: bindCalls.length, segments: segmentCalls.length }
    adapter.deps.turns.open = () => null
    for await (const item of adapter.stream({ sessionId: 's1', provider: 'cli-agy', model: 'gemini-3.8-flash', messages })) {
        if (item.type === 'text-delta') emitted.push(item.text)
    }
    assert.deepEqual(emitted.slice(2), ['正文', '最终显示'])
    assert.equal(bindCalls.length, nullTurnCallsBefore.binds, '没有 DSH 轮时不重绑候选')
    assert.equal(segmentCalls.length, nullTurnCallsBefore.segments, '没有 DSH 轮时不交 segments')
})

test('CLI adapter 只短路本人 compact，旧缓存委托按正文交给 runTurn', async () => {
    const adapter = new CliAdapter(Config({ node: 'C:/示例/node.exe' }), {
        resolve: provenance.resolve,
        verify: async () => ({ ok: true, version: '1.5.8' }),
        store: { binding: () => null, patch: async () => {} },
    })
    const sent = []
    adapter.runTurn = async (_sessionId, { plan }) => {
        sent.push(plan.prompt)
        return { text: '已处理委托' }
    }
    const text = '/compact 保留第三章\n也保留尾声'
    const message = {
        id: 'u1', role: 'user', source: { kind: 'user', intent: 'prompt', principal: { kind: 'owner' } },
        content: [{ type: 'text', text }],
    }
    const request = messages => ({ provider: 'cli-agy', messages })
    assert.equal((await adapter.converse('owner', request([message]), () => {})).text, COMPACT_REPLY)
    assert.deepEqual(sent, [])
    const delegated = { ...message, source: { kind: 'user', intent: 'prompt', speaker: { kind: 'user' } } }
    assert.equal((await adapter.converse('delegated', request([delegated]), () => {})).text, '已处理委托')
    assert.deepEqual(sent, [`以下是转交的内容。\n${text}`])
})

test('runTurn 等 bindTurn 兑现后才继续到端点与作业准备', async () => {
    const events = []
    let releaseBinding
    let bindingStarted
    const started = new Promise(resolve => { bindingStarted = resolve })
    const bindingGate = new Promise(resolve => { releaseBinding = resolve })
    let spawnFunctionCalls = 0
    const adapter = new CliAdapter(Config({ node: 'C:/示例/node.exe' }), {
        resolve: provenance.resolve,
        store: { patch: async () => {}, binding: () => null },
        segments: { open: async () => [] },
        cwdOf: () => 'C:/work',
        hooks: {
            beginTurn: () => 'agy-turn-1',
            bindTurn: async () => {
                events.push('bind:start')
                bindingStarted()
                await bindingGate
                events.push('bind:fulfilled')
                return { bound: true, persisted: true }
            },
            abandonTurn: async () => {},
            failed: () => ({}),
            run: async () => ({}),
            SENTINEL: '\\0',
        },
        attachments: async () => [],
        capacity: { acquire: async () => { events.push('capacity'); throw new Error('stop after bind ordering check') } },
        endpoint: { open: async () => { events.push('endpoint.open'); return { url: 'http://127.0.0.1:1/x', token: 't' } }, close() {} },
        jobs: { prepare: async () => { events.push('jobs.prepare'); return () => { spawnFunctionCalls++ } } },
        forwarder: { open() {}, close: () => null },
        report() {},
    })
    const running = adapter.runTurn('s1', {
        stored: null, own: null,
        plan: { prompt: '问题', promptBlocks: [], promptIds: ['u1'], sources: [], lastMessageId: 'u1', handoff: '' },
        reask: false, options: {}, emit() {}, pieces: [], version: '1.5.8', dshTurn: { turn: 11, step: 2 },
    })
    try {
        await started
        assert.deepEqual(events, ['bind:start'], '绑定 Promise 未兑现时尚未进入端点或作业阶段')
        assert.equal(spawnFunctionCalls, 0, '尚未调用 jobs.prepare 交回的进程函数')
        releaseBinding()
        await assert.rejects(running, /stop after bind ordering check/)
        assert.deepEqual(events, ['bind:start', 'bind:fulfilled', 'capacity'])
        assert.equal(spawnFunctionCalls, 0)
    } finally {
        releaseBinding()
        adapter.close()
    }
})

test('CLI adapter 只给 hub 的主对话轮免进程位', async t => {
    const calls = []
    const stop = new Error('起进程前结束测试')
    const adapter = new CliAdapter(Config({ node: 'C:/示例/node.exe' }), {
        resolve: provenance.resolve,
        verify: async () => ({ ok: true, version: '1.5.8' }),
        store: { patch: async () => {}, binding: () => null },
        cwdOf: () => 'C:/work',
        hooks: {
            beginTurn: () => 'agy-turn-1',
            abandonTurn: async () => {},
            run: async () => ({}),
        },
        roleOf: sessionId => ({ 's-hub': 'hub', 's-team': 'team', 's-worker': 'worker' })[sessionId],
        capacity: {
            acquire: async (sessionId, options) => {
                calls.push({ sessionId, options })
                throw stop
            },
        },
    })
    t.after(() => adapter.close())
    const { signal } = new AbortController()
    for (const sessionId of ['s-hub', 's-team', 's-worker']) {
        await assert.rejects(adapter.runTurn(sessionId, {
            stored: null, own: null,
            plan: { prompt: '问题', promptBlocks: [], promptIds: ['u1'], sources: [], lastMessageId: 'u1', handoff: '' },
            reask: false, options: { signal }, emit() {}, pieces: [], version: '1.5.8',
        }), /起进程前结束测试/)
    }
    assert.deepEqual(calls, [
        { sessionId: 's-hub', options: { signal, bypassSlots: true } },
        { sessionId: 's-team', options: { signal, bypassSlots: false } },
        { sessionId: 's-worker', options: { signal, bypassSlots: false } },
    ])

    await assert.rejects(adapter.helper({ sessionId: 's-hub', model: 'gemini-3.8-flash', signal }), stop)
    assert.equal(calls.at(-1).sessionId, 's-hub')
    assert.deepEqual(calls.at(-1).options, { signal })
})

test('跑在 Electron 里又没配 node：报 cli/hook-path', () => {
    const { ctx, seen, dispose } = fakeContext()
    const had = Object.hasOwn(process.versions, 'electron')
    const descriptor = Object.getOwnPropertyDescriptor(process, 'versions')
    Object.defineProperty(process, 'versions', { value: { ...process.versions, electron: '0.0.0-test' }, configurable: true })
    try {
        apply(ctx, Config({}))
        assert.equal(seen.reports.some(item => item.kind === 'cli/hook-path'), true)
    } finally {
        Object.defineProperty(process, 'versions', descriptor)
        dispose()
    }
    assert.equal(Object.hasOwn(process.versions, 'electron'), had)
})

test('/cli-hooks：令牌认不出的工具调用拒掉，别的事件给空对象，读不出事件按拒绝，交回 { stdout }', async () => {
    const { ctx, seen, dispose } = fakeContext()
    apply(ctx, Config({ node: 'C:/示例/node.exe' }))
    try {
        const handler = seen.routes.get('cli-hooks')
        const first = fakeResponse()
        await handler(fakeRequest(JSON.stringify({ driver: 'agy', event: 'PreToolUse', turn: '1', input: { tool_name: 'run_command' } })), first.res, { sessionId: 's1', token: '没登记的令牌' })
        await first.done
        assert.equal(first.res.status, 200)
        const decision = JSON.parse(JSON.parse(first.res.body).stdout)
        assert.equal(decision.decision, 'deny')

        const second = fakeResponse()
        await handler(fakeRequest(JSON.stringify({ driver: 'agy', event: 'PostToolUse', turn: '1', input: {} })), second.res, { sessionId: 's1', token: '没登记的令牌' })
        await second.done
        assert.deepEqual(JSON.parse(JSON.parse(second.res.body).stdout), {})

        // 正文不是 JSON、或者没有事件名：读不出事件，按拒绝交回，不抛。
        for (const body of ['不是 JSON', 'null', '{}']) {
            const third = fakeResponse()
            await handler(fakeRequest(body), third.res, { sessionId: 's1', token: '没登记的令牌' })
            await third.done
            assert.equal(third.res.status, 200)
            assert.deepEqual(JSON.parse(JSON.parse(third.res.body).stdout), { decision: 'deny', reason: '检查没跑成' }, body)
        }
        // 读不出事件经核心 failed 报，带端点认出的会话。
        assert.deepEqual(seen.failed.map(item => [item.event, item.sessionId, item.executor, item.stage]), Array(3).fill(['toolBefore', 's1', 'cli', 'endpoint']))
    } finally {
        dispose()
    }
})

const steerMessage = (id, text) => ({
    id, role: 'user',
    source: { kind: 'user', intent: 'prompt', principal: { kind: 'owner' } },
    content: [{ type: 'text', text }],
})

function activeSteer(adapter, hookToken = 'hook') {
    adapter.turns.set(hookToken, {})
    adapter.activeSteer.set('s1', {
        hookToken, dshTurn: { turn: 7 }, pending: [], steerable: true, waitingBackground: false,
        acceptedIds: new Set(), deferredIds: new Set(),
    })
}

test('收件箱只收 nextStep 的用户提问，钩子响应须由绑定令牌确认后才记已交', async () => {
    const { ctx, seen, dispose } = fakeContext()
    apply(ctx, Config({ node: 'C:/示例/node.exe', skillsDir: 'C:/skills' }))
    try {
        const { optional } = seen.executors[0]
        assert.equal(optional.skills, true)
        assert.equal(optional.skillFilter, true)
        const { adapter } = seen.adapters[0]
        ctx.core.preview = (_sessionId, message) => `署名：${message.content[0].text}`
        activeSteer(adapter)
        const message = steerMessage('u1', '新指令')
        const reference = { ...steerMessage('u2', '参考'), source: { intent: 'context' } }
        const agent = { session: { id: 's1' }, inbox: { nextStep: [message, reference] } }
        const inserted = seen.events.get('agent/inbox/inserted')
        inserted({ agent, message: steerMessage('other', '不在 nextStep') })
        inserted({ agent, message: { ...message, role: 'assistant' } })
        inserted({ agent, message: reference })
        inserted({ agent, message })
        assert.equal(optional.steer('s1', { messageId: 'u1' }), 'queued')
        assert.equal(optional.steer('s1', { messageId: 'u2' }), 'deferred')
        const hook = await adapter.takeSteer('s1', 'hook')
        assert.match(hook.text, /署名：新指令/)
        adapter.turns.get('hook').hooks = { handle: async () => ({ result: { decision: 'continue', reason: hook.text }, steerAck: hook.ackId }) }
        const post = async (token, body) => {
            const { res } = fakeResponse()
            await seen.routes.get('cli-hooks')(fakeRequest(JSON.stringify(body)), res, { sessionId: 's1', token })
            return JSON.parse(res.body)
        }
        const response = await post('hook', { event: 'Stop' })
        assert.equal(response.steerAck, hook.ackId)
        assert.equal(JSON.parse(response.stdout).reason, hook.text)
        assert.deepEqual(optional.steerSeen('s1'), new Set(), '服务端写完响应并未确认客户端收到正文')
        const ack = { event: 'SteerAck', ackId: hook.ackId }
        assert.deepEqual(await post('other', ack), {})
        assert.deepEqual(optional.steerSeen('s1'), new Set())
        assert.deepEqual(await post('hook', ack), {})
        assert.deepEqual(optional.steerSeen('s1'), new Set(['u1']))
    } finally {
        dispose()
    }
})

test('带图、压缩、过长和隐藏轮留给下轮，正文超长优先于已交记录', async () => {
    const adapter = new CliAdapter(Config({}), {
        resolve: provenance.resolve,
        preview: () => 'x'.repeat(9001),
    })
    activeSteer(adapter)
    const image = steerMessage('img', '图')
    image.content.push({ type: 'image' })
    assert.equal(adapter.noteSteer('s1', image), false)
    assert.equal(adapter.noteSteer('s1', steerMessage('cmd', '/压缩')), false)
    assert.equal(adapter.noteSteer('s1', steerMessage('long', 'x'.repeat(9001))), false)
    const state = adapter.activeSteer.get('s1')
    state.steerable = false
    assert.equal(adapter.noteSteer('s1', steerMessage('hidden', '隐藏轮')), false)
    state.steerable = true
    assert.equal(adapter.noteSteer('s1', steerMessage('u1', '预览后太长')), true)
    state.waitingBackground = true
    assert.equal(adapter.steerState('s1', 'u1'), 'waiting-background')
    assert.equal(await adapter.takeSteer('s1', 'hook'), undefined)
    adapter.steerShown.set('s1', new Set(['u1']))
    assert.equal(adapter.steerState('s1', 'u1'), 'deferred')
    assert.equal(state.acceptedIds.has('u1'), false)
})

test('未确认批次在关轮和重建时作废，已确认输入绕过配额闸门推进水位', async () => {
    const stored = { driver: DRIVER, conversationId: 'agy-1', lastMessageId: 'previous' }
    const adapter = new CliAdapter(Config({}), {
        resolve: provenance.resolve,
        hooks: { run: async () => ({ context: '钩子提示' }) },
        verify: async () => ({ ok: true }),
        store: { binding: () => stored, patch: async (_id, patch) => Object.assign(stored, patch) },
    })
    const message = steerMessage('u1', '还在收件箱')
    const deliver = async (token) => {
        activeSteer(adapter, token)
        assert.equal(adapter.noteSteer('s1', message), true)
        const batch = await adapter.takeSteer('s1', token)
        assert.match(batch.text, /钩子提示/)
        return batch.ackId
    }
    const lost = await deliver('timed-out')
    adapter.closeSteerTurn('s1', 'timed-out')
    adapter.ackSteer('timed-out', lost)
    assert.deepEqual(adapter.steerSeen('s1'), new Set())
    const stale = await deliver('old')
    adapter.invalidateSteer('s1')
    adapter.ackSteer('old', stale)
    assert.deepEqual(adapter.steerSeen('s1'), new Set())
    const confirmed = await deliver('new')
    adapter.ackSteer('new', confirmed)
    adapter.closeSteerTurn('s1', 'new')
    adapter.quota.limited = () => true
    adapter.runTurn = () => assert.fail('已交过的输入不应重起 agy')
    const outcome = await adapter.converse('s1', { provider: 'cli-agy', messages: [message] }, () => {})
    assert.equal(outcome.tags[0][1].role, 'input-consumed')
    assert.equal(stored.lastMessageId, 'u1')
    assert.deepEqual(adapter.steerSeen('s1'), new Set())
})

test('无对话编号的配额回退按重置后的插话状态重新规划', async () => {
    const stored = { driver: DRIVER, conversationId: 'agy-old', lastMessageId: 'prior' }
    const adapter = new CliAdapter(Config({}), {
        resolve: provenance.resolve,
        verify: async () => ({ ok: true }),
        store: { binding: () => stored },
    })
    adapter.steerShown.set('s1', new Set(['shown']))
    const calls = []
    adapter.runTurn = async (_sessionId, args) => {
        calls.push(args)
        if (calls.length === 1) return { quotaExhausted: { conversationId: null, input: '旧输入', target: 'claude-opus-5-5' } }
        return { text: '完成' }
    }
    const messages = [
        steerMessage('prior', '上一轮'),
        steerMessage('shown', '旧对话确认过的消息'),
        steerMessage('new', '当前新输入'),
    ]
    await adapter.converse('s1', { provider: 'cli-agy', model: 'gemini-4-neon', messages }, () => {})
    assert.equal(calls.length, 2)
    assert.doesNotMatch(calls[0].plan.prompt, /旧对话确认过的消息/)
    assert.match(calls[1].plan.prompt, /旧对话确认过的消息/)
    assert.match(calls[1].plan.prompt, /当前新输入/)
    assert.equal(calls[1].attempt.input, undefined)
    assert.deepEqual(adapter.steerSeen('s1'), new Set())
})

test('续接失效后重发旧对话的插话，迟到确认无法把它记回已交', async () => {
    const stored = { driver: DRIVER, conversationId: 'agy-old', lastMessageId: 'prior' }
    const adapter = new CliAdapter(Config({}), {
        resolve: provenance.resolve,
        verify: async () => ({ ok: true }),
        hooks: { run: async () => ({}) },
        store: { binding: () => stored, patch: async (_id, patch) => Object.assign(stored, patch) },
    })
    activeSteer(adapter, 'old')
    const shown = steerMessage('shown', '此前已经交入旧对话')
    adapter.steerShown.set('s1', new Set([shown.id]))
    adapter.noteSteer('s1', steerMessage('late', '确认还在路上'))
    const { ackId } = await adapter.takeSteer('s1', 'old')
    const prompts = []
    adapter.runTurn = async (_sessionId, { plan }) => {
        prompts.push(plan.prompt)
        if (prompts.length === 1) return { resumeMissing: true }
        adapter.ackSteer('old', ackId)
        assert.deepEqual(adapter.steerSeen('s1'), new Set())
        return { text: '完成' }
    }
    const messages = [steerMessage('prior', '上一轮'), shown, steerMessage('new', '当前新输入')]
    await adapter.converse('s1', { provider: 'cli-agy', messages }, () => {})
    assert.equal(prompts.length, 2)
    assert.doesNotMatch(prompts[0], /此前已经交入旧对话/)
    assert.match(prompts[1], /此前已经交入旧对话/)
})

test('init 后已 SteerAck 但本轮失败或中止时清空 steerShown，下一轮重新交付不静默吞消息', async () => {
    const stored = { driver: DRIVER, conversationId: 'agy-1', lastMessageId: 'prior' }
    const adapter = new CliAdapter(Config({}), {
        resolve: provenance.resolve,
        verify: async () => ({ ok: true }),
        hooks: { run: async () => ({}) },
        store: { binding: () => stored, patch: async (_id, patch) => Object.assign(stored, patch) },
    })
    const m2 = steerMessage('m2', '轮中插话不能被吞')
    const prompts = []
    adapter.runTurn = async (_sessionId, { plan }) => {
        prompts.push(plan.prompt)
        if (prompts.length === 1) {
            adapter.steerShown.set('s1', new Set([m2.id]))
            throw new Error('这一轮中途失败')
        }
        return { text: '已答 m2' }
    }
    await assert.rejects(async () => {
        for await (const _chunk of adapter.stream({ provider: 'cli-agy', sessionId: 's1', messages: [steerMessage('prior', '上一轮'), steerMessage('m1', '第一句')] })) {}
    }, /这一轮中途失败/)
    assert.deepEqual(adapter.steerSeen('s1'), new Set())
    const chunks = []
    for await (const chunk of adapter.stream({ provider: 'cli-agy', sessionId: 's1', messages: [steerMessage('prior', '上一轮'), steerMessage('m1', '第一句'), m2] })) {
        chunks.push(chunk)
    }
    assert.equal(prompts.length, 2)
    assert.match(prompts[1], /轮中插话不能被吞/)
    assert.ok(chunks.length >= 0)
})

test('配置默认值：node、dataRoot、defaultCwd 空着由插件现取，查恢复用 Flash，agy 没配路径', () => {
    const config = Config({})
    assert.equal(config.node, '')
    assert.equal(config.dataRoot, '')
    assert.equal(config.defaultCwd, '')
    assert.equal(config.skillsDir, '')
    assert.equal(config.maxProcesses, 6)
    assert.equal(config.slotAlertMinutes, 30)
    assert.equal(config.idleMinutes, 30)
    assert.equal(config.turnMinutes, 480)
    assert.equal(config.maxTimeoutResumes, 3)
    assert.equal(config.drivers.agy.path, '')
    assert.equal(config.drivers.agy.probeModel, 'gemini-3.8-flash')
    assert.deepEqual(config.drivers.agy.versions, ['1.5.8'])
    assert.equal(config.drivers.agy.credential, 'llm-pi-ai/google')
})

test('shortPath：没有空格或不是 Windows 原样交回；有空格时用 cmd 的 %~sI，出错原样交回', () => {
    assert.equal(shortPath('C:/a/b.exe', { platform: 'win32', exec: () => { throw new Error('不该调') } }), 'C:/a/b.exe')
    assert.equal(shortPath('/a b/c', { platform: 'linux', exec: () => { throw new Error('不该调') } }), '/a b/c')
    const calls = []
    assert.equal(shortPath('C:\\Program Files\\x.exe', { platform: 'win32', exec: (file, args) => { calls.push([file, args]); return 'C:\\PROGRA~1\\x.exe\r\n' } }), 'C:\\PROGRA~1\\x.exe')
    assert.equal(calls[0][0], 'cmd.exe')
    assert.equal(shortPath('C:\\Program Files\\x.exe', { platform: 'win32', exec: () => { throw new Error('cmd 不在') } }), 'C:\\Program Files\\x.exe')
})

test('quotaDetailOf：Gemini 不分窗口，window 和 windows 是空的', () => {
    assert.deepEqual(quotaDetailOf({ since: 5, resetsAt: null, outageId: 'o-1', cause: 'usage', reason: '429' }), {
        since: 5, resetsAt: null, window: null, outageId: 'o-1', windows: {}, cause: 'usage', reason: '429',
    })
    assert.deepEqual(quotaDetailOf(undefined), { since: null, resetsAt: null, window: null, outageId: null, windows: {}, cause: null, reason: null })
})
