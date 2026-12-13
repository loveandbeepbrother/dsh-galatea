/**
 * 核心：执行方登记与额度状态。会话的模型选择来自上游真实的 Agent。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createExecutors, executorsDomainSpec } from '../core/executors.js'
import { ROUTE, SessionId, createUserMessage, makeHarness, waitFor } from './harness.mjs'

const ALL_REQUIRED = { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: () => null, newConversation: () => ({ scheduled: false, reason: 'test' }) }

test('插话查询优先按实际执行方和消息编号，支持布尔声明和失败降级', async () => {
    let reads = 0
    const calls = []
    const executors = createExecutors({ selectionOf: async () => { reads++; return ROUTE }, report: () => {} })
    executors.register({ id: 'native', handles: () => true, required: ALL_REQUIRED, optional: { steer: true } }, { native: true })
    executors.register({
        id: 'cc', handles: () => false, required: ALL_REQUIRED,
        optional: { skills: true, steer: (id, options) => {
            calls.push([id, options])
            return options.messageId === 'failed' ? Promise.reject(new Error('test')) : 'queued'
        } },
    })
    assert.equal(executors.hasFor('cc', 'steer'), true)
    assert.equal(executors.hasFor('cc', 'skills'), true)
    assert.equal(await executors.steerState('target', { messageId: 'fresh', executorId: 'cc' }), 'queued')
    assert.deepEqual(calls[0], ['target', { messageId: 'fresh', executorId: 'cc' }])
    assert.equal(await executors.steerState('target', { messageId: 'failed', executorId: 'cc' }), 'unsupported')
    assert.equal(await executors.steerState('target', { executorId: 'missing' }), 'unsupported')
    assert.equal(reads, 0)
    assert.equal(await executors.steerState('target'), 'ready')
    assert.equal(reads, 1)
    assert.equal(executors.hasCapability(await executors.executorOf('target'), 'skills'), false)
})

test('同一会话快速换执行方时，按实际选择顺序持久化能力缺失并分项消警', async t => {
    const h = await makeHarness(t)
    const agent = await h.createSession('target')
    const reports = []
    h.ctx.core.onReport(entry => {
        if (entry.kind === 'core/executor-capability-missing' && entry.data.subject.startsWith('session:target/')) reports.push(entry.data)
    }, { takes: [] })
    const register = (id, optional) => h.ctx.core.executors.register({
        id, handles: selection => selection.model === id, required: ALL_REQUIRED, optional,
    })
    register('development_fake-sdk', { skills: true, steer: () => 'queued', compact: () => {}, surface: { source: 'development-fake' } })
    register('development_fake-cli', { skills: true, steer: () => 'queued' })
    const select = model => agent.model.select({ provider: ROUTE.provider, model })
    select('development_fake-sdk')
    select('development_fake-cli')
    select(ROUTE.model)
    const table = h.ctx.storageDomain.get(executorsDomainSpec.name).table('session_capabilities')
    await waitFor(() => table.get('target')?.executor === 'native', '缺失集合随中间各跳持久化')
    assert.deepEqual(table.get('target').missing, ['skills', 'compact', 'surface'])
    const observed = () => reports.map(({ subject, from, to, resolved }) => [subject, from, to, resolved === true])
    assert.deepEqual(observed(), [
        ['session:target/imageAccounting', 'native', 'development_fake-sdk', false],
        ['session:target/resendAfterCompaction', 'native', 'development_fake-sdk', false],
        ['session:target/compact', 'development_fake-sdk', 'development_fake-cli', false],
        ['session:target/surface', 'development_fake-sdk', 'development_fake-cli', false],
        ['session:target/skills', 'development_fake-cli', 'native', false],
        ['session:target/imageAccounting', 'development_fake-cli', 'native', true],
        ['session:target/resendAfterCompaction', 'development_fake-cli', 'native', true],
    ])
    select('development_fake-sdk')
    await waitFor(() => reports.filter(row => row.resolved).length === 5, '原 subject 在多跳后消警')
    assert.deepEqual(table.get('target').missing, ['imageAccounting', 'resendAfterCompaction'])
    assert.deepEqual(reports.filter(row => row.resolved).slice(2).map(row => row.subject).sort(), [
        'session:target/compact', 'session:target/skills', 'session:target/surface',
    ])
})

test('重建执行方登记后，按持久缺失逐项消警并继续记录新的缺失', async () => {
    const rows = new Map()
    const domain = { table: name => ({
        get: key => rows.get(`${name}/${key}`),
        put: (key, value) => rows.set(`${name}/${key}`, value),
    }) }
    const reports = []
    const make = () => {
        const executors = createExecutors({
            selectionOf: async () => ROUTE, domain,
            report: (_kind, { data }) => { if (data?.subject.startsWith('session:')) reports.push(data) },
        })
        executors.register({ id: 'native', handles: () => true, required: ALL_REQUIRED, optional: { imageAccounting: true } }, { native: true })
        executors.register({ id: 'cc', handles: selection => selection.model === 'cc', required: ALL_REQUIRED, optional: { skills: true } })
        return executors
    }
    const before = make()
    before.selectionApplied('target', before.executorFor(ROUTE))
    before.selectionApplied('target', before.executorFor({ model: 'cc' }))
    await waitFor(() => reports.length === 1, '首次缺失落盘')
    assert.deepEqual(rows.get('session_capabilities/target').missing, ['imageAccounting'])
    before.dispose()

    const restarted = make()
    restarted.selectionApplied('target', restarted.executorFor(ROUTE))
    await waitFor(() => reports.length === 3, '重启后恢复沿用原 subject')
    assert.deepEqual(reports.map(({ subject, resolved }) => [subject, resolved]), [
        ['session:target/imageAccounting', undefined],
        ['session:target/skills', undefined],
        ['session:target/imageAccounting', true],
    ])
    assert.deepEqual(rows.get('session_capabilities/target').missing, ['skills'])
})

test('缺必备能力的执行方不能注册；可选能力没有的每项报一条降级说明，只在缺失集合变化时报', async (t) => {
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    assert.throws(() => h.ctx.core.executors.register({ id: 'half', handles: () => false, required: { runTurn: true } }), /缺必备能力：openingSegments/)
    assert.throws(() => h.ctx.core.executors.register({ id: 'odd', handles: () => false, required: ALL_REQUIRED, optional: { teleport: true } }), /没有的可选能力：teleport/)
    const off = h.ctx.core.executors.register({ id: 'cc', handles: () => false, required: ALL_REQUIRED, optional: { resume: true, compact: () => ({ compacted: true }), steer: true, hooks: ['turnEnd'] } })
    const ofCc = () => reports.filter(entry => entry.kind === 'core/executor-capability-missing' && entry.data.executor === 'cc')
    await waitFor(() => ofCc().length > 0, '缺失能力报出来')
    const missing = ofCc().map(entry => entry.data.capability)
    assert.ok(missing.includes('hooks.turnStart') && missing.includes('hooks.turnSettled') && missing.includes('quotaGate'))
    assert.ok(missing.includes('finalDisplay'), '通用检查也核非原生执行方的最终显示能力')
    assert.ok(!missing.includes('hooks.turnEnd'), '声明了的时机不算缺')
    assert.ok(!missing.includes('resume'))
    assert.ok(ofCc().every(entry => entry.data.subject === `cc/${entry.data.capability}`), '每项一条，subject 是执行方/能力名')
    assert.throws(() => h.ctx.core.executors.register({ id: 'cc', handles: () => false, required: ALL_REQUIRED }), /已经登记过/)
    assert.deepEqual(h.ctx.core.executors.list().map(entry => entry.id), ['cc', 'native'])
    assert.ok(reports.some(entry => entry.kind === 'core/executor-capability-missing' && entry.data.executor === 'native' && entry.data.capability === 'finalDisplay'), '原生在启动检查时报最终显示能力缺失')

    // 重启（撤销后用同样的能力重新登记）：缺失集合没变，不再重报。
    const before = ofCc().length
    off()
    const again = h.ctx.core.executors.register({ id: 'cc', handles: () => false, required: ALL_REQUIRED, optional: { resume: true, compact: () => ({ compacted: true }), steer: true, hooks: ['turnEnd'] } })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(ofCc().length, before, '集合没变就不报')
    // 多声明一个时机：只为它报一条 resolved，别的不重报。
    again()
    h.ctx.core.executors.register({ id: 'cc', handles: () => false, required: ALL_REQUIRED, optional: { resume: true, compact: () => ({ compacted: true }), steer: true, hooks: ['turnStart', 'turnEnd'] } })
    await waitFor(() => ofCc().length > before, '有了的那一项报 resolved')
    assert.deepEqual(ofCc().slice(before).map(entry => [entry.data.capability, entry.data.resolved]), [['hooks.turnStart', true]])
})

test('钩子能力按数组作答：has(会话, hooks.<时机>) 看 optional.hooks 里有没有这个时机', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('main')
    const probe = await h.pluginContext('probe-hook-has')
    probe.core.executors.register({
        id: 'agent-sdk',
        handles: selection => selection.provider === ROUTE.provider,
        required: ALL_REQUIRED,
        optional: { hooks: ['turnEnd'] },
    })
    assert.equal((await h.ctx.core.executors.executorOf('main')).id, 'agent-sdk', '按会话的模型选择')
    assert.equal(await h.ctx.core.executors.has('main', 'hooks.turnEnd'), true)
    assert.equal(await h.ctx.core.executors.has('main', 'hooks.turnStart'), false)
    assert.equal(await h.ctx.core.executors.has('main', 'hooks.nope'), false, '不认识的时机按没有')
})

test('进程排队能力经实际执行方登记和查询，无槽位执行方无需声明', async t => {
    const h = await makeHarness(t)
    await h.createSession('queued')
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const register = (id, handles, optional) => h.ctx.core.executors.register({ id, handles, required: ALL_REQUIRED, optional })
    const acquire = () => ({ ok: true })
    const enqueue = () => {}
    assert.throws(() => register('bad', () => false, { queueState: true }), /queueState/)
    assert.throws(() => register('bad', () => false, { slotGate: { acquire } }), /slotGate/)
    assert.throws(() => register('bad', () => false, { slotGate: { acquire, enqueue, releaseTurn: true } }), /slotGate/)
    const unregister = register('agent-sdk', () => true, {})
    const missing = () => reports.filter(entry => entry.kind === 'core/executor-capability-missing' && entry.data.executor === 'agent-sdk')
    await waitFor(() => missing().length > 0, '核对过不使用 CLI 进程槽位的执行方')
    assert.ok(missing().every(entry => !['queueState', 'slotGate'].includes(entry.data.capability)))
    assert.equal(await h.ctx.core.executors.queueState('queued'), null)
    unregister()

    const queue = { queued: true, reason: 'slot', since: 1, position: 1, waitingCount: 1, occupied: 6, maxProcesses: 6, holders: [] }
    let state = queue
    const slotGate = { acquire, enqueue }
    register('development_fake-cli', () => true, {
        slotGate,
        queueState: id => {
            assert.equal(id, 'queued')
            if (state instanceof Error) throw state
            return state
        },
    })
    assert.equal((await h.ctx.core.executors.executorOf('queued')).optional.slotGate, slotGate)
    assert.equal(await h.ctx.core.executors.has('queued', 'slotGate'), true)
    assert.deepEqual(await h.ctx.core.executors.queueState('queued'), queue)
    state = null
    assert.equal(await h.ctx.core.executors.queueState('queued'), null)
    state = new Error('development_fake 队列读失败')
    assert.equal(await h.ctx.core.executors.queueState('queued'), null)
})

test('会话按模型选择归执行方：别的执行方先问，都不接的归原生；额度状态按执行方作答，没有闸门的是 unknown', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('main')
    assert.equal((await h.ctx.core.executors.executorOf('main')).id, 'native')
    assert.equal(await h.ctx.core.quota.state('main'), 'unknown', '原生没有额度闸门')
    assert.deepEqual(await h.ctx.core.quota.detail('main'), { state: 'unknown', since: null, resetsAt: null, window: null, outageId: null, windows: null, cause: null, reason: null, label: null })

    let gate = 'limited'
    const probe = await h.pluginContext('probe-executor')
    probe.core.executors.register({
        id: 'agent-sdk',
        handles: selection => selection.provider === ROUTE.provider,
        required: ALL_REQUIRED,
        optional: { quotaGate: { state: () => gate } },
    })
    assert.equal((await h.ctx.core.executors.executorOf('main')).id, 'agent-sdk', '按会话的模型选择')
    assert.equal(await h.ctx.core.executors.has('main', 'quotaGate'), true)
    assert.equal(await h.ctx.core.quota.state('main'), 'limited')
    gate = 'nonsense'
    assert.equal(await h.ctx.core.quota.state('main'), 'unknown', '答不出合法的值按 unknown')
    const { state, label } = await h.ctx.core.quota.detail('main')
    assert.equal(state, 'unknown', '没有 detail 的闸门：状态照 state()')
    assert.equal(label, null)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    assert.equal(await h.ctx.core.executors.executorOf('never-existed'), undefined, '读不出模型选择的不归原生')
    assert.ok(reports.some(entry => entry.kind === 'core/executor-unknown'))
    assert.equal(await h.ctx.core.quota.state('never-existed'), 'unknown')

    await probe.fiber.dispose()
    assert.equal((await h.ctx.core.executors.executorOf('main')).id, 'native', '登记它的插件卸下，执行方跟着撤')
})

test('会话没加载时也按它持久的模型选择归属：Claude Code 会话卸下以后，问到的还是 Claude Code 的额度', async (t) => {
    const h = await makeHarness(t, { controller: true })
    await h.createSession('cold', { release: true })
    const probe = await h.pluginContext('probe-executor-cold')
    probe.core.executors.register({
        id: 'agent-sdk',
        handles: selection => selection.provider === ROUTE.provider,
        required: ALL_REQUIRED,
        optional: { quotaGate: { state: () => 'limited' } },
    })
    assert.equal(h.ctx.agents.get(SessionId('cold')), undefined, '会话不在内存里')
    assert.equal((await h.ctx.core.executors.executorOf('cold')).id, 'agent-sdk', '没记过选择的跟着默认模型走')
    assert.equal(await h.ctx.core.quota.state('cold'), 'limited', '不会因为没加载就问到原生、答 unknown')
})

test('能力的值就是实现：必备的换新对话、用量要是函数；可选能力按各自的样子；原生的由 provideNative 补上', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('main')
    const probe = await h.pluginContext('probe-caps')
    assert.throws(() => probe.core.executors.register({ id: 'x', handles: () => false, required: { ...ALL_REQUIRED, usage: true } }), /缺必备能力：usage/)
    assert.throws(() => probe.core.executors.register({ id: 'y', handles: () => false, required: ALL_REQUIRED, optional: { compact: true } }), /可选能力写得不对：compact/)
    assert.throws(() => probe.core.executors.register({ id: 'z', handles: () => false, required: ALL_REQUIRED, optional: { fallbackThreshold: true } }), /fallbackThreshold/)
    assert.throws(() => probe.core.executors.register({ id: 'sample', handles: () => false, required: ALL_REQUIRED, optional: { steerSeen: true } }), /可选能力写得不对：steerSeen/)
    // 原生：没装压缩引擎时换新对话写明做不了、没有主动压缩；补上以后就有了。
    const native = await h.ctx.core.executors.executorOf('main')
    assert.equal(native.id, 'native')
    assert.match(native.required.newConversation('main', 'D:/x.md').reason, /没有装框架的压缩引擎/)
    assert.equal(await h.ctx.core.executors.has('main', 'compact'), false)
    const undo = h.ctx.core.executors.provideNative({ newConversation: () => ({ scheduled: true }), usage: () => ({ tokens: 5, window: 10, epoch: 0 }), compact: () => ({ compacted: true }) })
    assert.deepEqual((await h.ctx.core.executors.executorOf('main')).required.usage('main'), { tokens: 5, window: 10, epoch: 0 })
    assert.equal(await h.ctx.core.executors.has('main', 'compact'), true)
    undo()
    assert.equal(await h.ctx.core.executors.has('main', 'compact'), false, '撤销后换回去')
})

test('启动完成时原生还没有压缩引擎就报一次；装上了就不报；装上以后又卸下也报', async (t) => {
    let settle
    const settled = new Promise(resolve => { settle = resolve })
    const h = await makeHarness(t, { coreDeps: { startupSettled: () => settled } })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const missing = () => reports.filter(entry => entry.kind === 'core/native-engine-missing')
    assert.equal(missing().length, 0, '启动没完成前不报')
    settle()
    await waitFor(() => missing().length === 1, '启动完成报一次')
    assert.match(missing()[0].text, /原生没装压缩引擎，换新对话、主动压缩都做不了/)

    let settle2
    const settled2 = new Promise(resolve => { settle2 = resolve })
    const h2 = await makeHarness(t, { coreDeps: { startupSettled: () => settled2 } })
    const reports2 = []
    h2.ctx.core.onReport(entry => reports2.push(entry))
    const undo = h2.ctx.core.executors.provideNative({ newConversation: () => ({ scheduled: true }), usage: () => null })
    settle2()
    await new Promise(resolve => setTimeout(resolve, 30))
    const missing2 = () => reports2.filter(entry => entry.kind === 'core/native-engine-missing')
    assert.equal(missing2().length, 0, '启动时已经装上，不报')
    undo()
    assert.match(missing2()[0]?.text ?? '', /压缩引擎卸下了/)
})

test('原生缺少最终显示能力只报一次，存储跨重启去重，补齐后报 resolved', async () => {
    const records = new Map()
    const domain = { table: () => ({ get: async key => records.get(key), put: async (key, value) => records.set(key, value) }) }
    const reports = []
    const make = () => createExecutors({
        selectionOf: async () => ({}),
        report: (kind, entry) => reports.push({ kind, ...entry }),
        domain,
    })
    const nativeDefinition = optional => ({ id: 'native', handles: () => true, required: ALL_REQUIRED, optional })

    const executors = make()
    executors.register(nativeDefinition({}), { native: true })
    executors.checkNative()
    await waitFor(() => reports.filter(entry => entry.kind === 'core/executor-capability-missing').length === 1, '原生最终显示能力缺失报出')
    const missing = reports.filter(entry => entry.kind === 'core/executor-capability-missing')
    assert.equal(missing[0].data.capability, 'finalDisplay')
    assert.equal(missing[0].data.executor, 'native')
    assert.equal(records.get('native').missing.includes('finalDisplay'), true, '缺失记录保存在执行方能力域')

    executors.checkNative()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(reports.filter(entry => entry.kind === 'core/executor-capability-missing').length, 1, '同一进程不重报')

    const restarted = make()
    restarted.register(nativeDefinition({}), { native: true })
    restarted.checkNative()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(reports.filter(entry => entry.kind === 'core/executor-capability-missing').length, 1, '重启后仍不重报')

    const upgraded = make()
    upgraded.register(nativeDefinition({ finalDisplay: true }), { native: true })
    upgraded.checkNative()
    await waitFor(() => reports.filter(entry => entry.kind === 'core/executor-capability-missing' && entry.data.resolved === true).length === 1, '原生补齐能力后报 resolved')
    const [resolved] = reports.filter(entry => entry.kind === 'core/executor-capability-missing' && entry.data.resolved === true)
    assert.equal(resolved.data.capability, 'finalDisplay')
    assert.equal(resolved.data.executor, 'native')
})

test('启动完成时还没有中枢：报 core/no-hub，告诉用户在要作中枢的会话里输入 /hub；有中枢就不报', async (t) => {
    let settle
    const settled = new Promise(resolve => { settle = resolve })
    const h = await makeHarness(t, { coreDeps: { startupSettled: () => settled, dshHome: 'D:/dsh-home-for-test' } })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    settle()
    await waitFor(() => reports.some(entry => entry.kind === 'core/no-hub'), '报了没有中枢')
    const [noHub] = reports.filter(entry => entry.kind === 'core/no-hub')
    assert.match(noHub.text, /打开要作中枢的会话[\s\S]*输入 \/hub/)

    let settle2
    const settled2 = new Promise(resolve => { settle2 = resolve })
    const h2 = await makeHarness(t, { coreDeps: { startupSettled: () => settled2 } })
    const reports2 = []
    h2.ctx.core.onReport(entry => reports2.push(entry))
    await h2.createSession('main')
    await h2.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    settle2()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(reports2.filter(entry => entry.kind === 'core/no-hub').length, 0)
})

test('会话的活动是执行方的可选能力：能力的值就是函数；交回后台任务数、最后输出时间和可选的布尔 busy；没有这项能力、读不出时为 null，读不出还要报', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('main')
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    assert.deepEqual(await h.ctx.core.executors.activity('main'), { background: 0, backgroundJobs: [], lastOutputAt: null, busy: false }, '原生空闲、没在跑的后台任务、没记过输出')
    const probe = await h.pluginContext('probe-activity')
    assert.throws(() => probe.core.executors.register({ id: 'bad', handles: () => false, required: ALL_REQUIRED, optional: { activity: true } }), /activity/)
    let answer = { background: 2, lastOutputAt: 1234, extra: 'x' }
    probe.core.executors.register({
        id: 'agent-sdk',
        handles: selection => selection.provider === ROUTE.provider,
        required: ALL_REQUIRED,
        optional: { activity: () => { if (answer instanceof Error) throw answer; return answer } },
    })
    assert.deepEqual(await h.ctx.core.executors.activity('main'), { background: 2, lastOutputAt: 1234 }, '旧执行方只报正计数时省略明细，缺省 busy 时省略该字段')
    answer = { background: 2, lastOutputAt: 1234, busy: true }
    assert.deepEqual(await h.ctx.core.executors.activity('main'), { background: 2, lastOutputAt: 1234, busy: true })
    answer = { background: 2, lastOutputAt: 1234, busy: false }
    assert.deepEqual(await h.ctx.core.executors.activity('main'), { background: 2, lastOutputAt: 1234, busy: false })
    answer = { background: 2, lastOutputAt: 1234, busy: 'true' }
    assert.deepEqual(await h.ctx.core.executors.activity('main'), { background: 2, lastOutputAt: 1234 }, '非布尔 busy 时省略该字段')
    answer = { background: -1, lastOutputAt: 'later' }
    assert.deepEqual(await h.ctx.core.executors.activity('main'), { background: 0, backgroundJobs: [], lastOutputAt: null }, '不合法的值按没有')
    answer = {
        background: 2,
        lastOutputAt: 1234,
        backgroundJobs: [
            { id: 'task-1', source: 'agent-sdk', kind: 'local_agent', summary: ` 子代理\r\n${'x'.repeat(202)}`, startedAt: 1000, extra: true },
            { id: 2, source: 'jobs-local', kind: 'shell', summary: '', startedAt: Infinity },
            null,
            { id: 'bad', source: 1, kind: 'shell', summary: '无效来源', startedAt: null },
        ],
    }
    assert.deepEqual(await h.ctx.core.executors.activity('main'), {
        background: 2,
        lastOutputAt: 1234,
        backgroundJobs: [
            { id: 'task-1', source: 'agent-sdk', kind: 'local_agent', summary: `子代理 ${'x'.repeat(196)}`, startedAt: 1000 },
            { id: null, source: 'jobs-local', kind: 'shell', summary: '', startedAt: null },
        ],
    })
    answer = null
    assert.equal(await h.ctx.core.executors.activity('main'), null)
    answer = new Error('进程表坏了')
    assert.equal(await h.ctx.core.executors.activity('main'), null)
    assert.ok(reports.some(entry => entry.kind === 'core/activity-failed' && entry.sessionId === 'main'))
})

test('额度详情：state 取自闸门的 state()，detail() 补充固定字段并清理 label；读不出时只给状态并报出来', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('main')
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    let detail = () => ({ state: 'ok', since: 1, resetsAt: 2, window: 'five_hour', outageId: 'o-1', windows: { five_hour: { utilization: 0.9, resetsAt: 2 } }, model: 'opus', label: ' agy ' })
    const probe = await h.pluginContext('probe-executor')
    probe.core.executors.register({
        id: 'agent-sdk',
        handles: selection => selection.provider === ROUTE.provider,
        required: ALL_REQUIRED,
        optional: { quotaGate: { state: () => 'limited', codes: ['USAGE_LIMIT'], detail: sessionId => detail(sessionId) } },
    })
    assert.deepEqual(await h.ctx.core.quota.detail('main'),
        { state: 'limited', since: 1, resetsAt: 2, window: 'five_hour', outageId: 'o-1', windows: { five_hour: { utilization: 0.9, resetsAt: 2 } }, cause: null, reason: null, label: 'agy' }, 'detail 里的 state 不算，多给的 model 不传')
    for (const label of [undefined, 123, ' ']) {
        detail = () => ({ label })
        assert.equal((await h.ctx.core.quota.detail('main')).label, null)
    }
    detail = () => { throw new Error('读不出') }
    assert.deepEqual(await h.ctx.core.quota.detail('main'), { state: 'limited', since: null, resetsAt: null, window: null, outageId: null, windows: null, cause: null, reason: null, label: null })
    assert.ok(reports.some(entry => entry.kind === 'core/quota-detail-failed'))
    assert.throws(() => probe.core.executors.register({
        id: 'bad', handles: () => false, required: ALL_REQUIRED, optional: { quotaGate: { state: () => 'ok', detail: 'x' } },
    }), /quotaGate/)
    await probe.fiber.dispose()
})

test('surface 只收 { source }：别的形状登记时抛 TypeError，不悄悄当成没声明；登记时复制并冻结，之后改原对象不影响', () => {
    const executors = createExecutors({ selectionOf: async () => ({ provider: 'agent-sdk', model: 'opus' }), report: () => {} })
    const register = surface => executors.register({ id: 'agent-sdk', handles: () => true, required: ALL_REQUIRED, optional: { surface } })
    for (const bad of [true, false, '', '   ', ['x'], null, {}, { source: '' }, { source: '   ' }, { source: 1 }, { source: 'x', extra: 'y' }]) {
        assert.throws(() => register(bad), { name: 'TypeError', message: /surface 要写成 \{ source \}/ }, JSON.stringify(bad))
    }
    const declared = { source: '  agent-sdk  ' }
    const off = register(declared)
    assert.equal(executors.surfaceSourceOf('agent-sdk'), 'agent-sdk', '去掉首尾空白后存')
    declared.source = '别的插件'
    assert.equal(executors.surfaceSourceOf('agent-sdk'), 'agent-sdk', '登记以后改原对象，读到的不变')
    assert.ok(Object.isFrozen(executors.executorFor({ provider: 'agent-sdk' }).optional.surface), '存的是冻结过的副本')
    assert.equal(executors.surfaceSourceOf('native'), null, '没声明这项能力的是 null')
    assert.equal(executors.surfaceSourceOf('没这个执行方'), null)
    off()
    assert.equal(executors.surfaceSourceOf('agent-sdk'), null, '撤销登记以后读不到')
})

test('定中枢：用户在会话里输入 /hub；原来的中枢不再有角色；还没开过轮、带参数、外部调用方的会话不行', async (t) => {
    const registered = []
    const h = await makeHarness(t)
    // 充当上游的命令服务：只收登记，测试里直接调登记上来的处理函数。
    await h.ctx.plugin({ name: 'fake-commands', apply(child) { child.provide('commands', { register: (definition) => { registered.push(definition); return () => {} } }) } })
    await waitFor(() => registered.some(item => item.name === 'hub'), '登记了 /hub')
    const { handler } = registered.find(item => item.name === 'hub')
    const a = await h.createSession('a')
    const b = await h.createSession('b')
    const invoke = (agent, rawInput = '') => handler({ agent, rawInput, signal: new AbortController().signal })
    // 还没开过轮的会话 DSH 不显示、会被重用：抛错（DSH 的输入框把它弹给用户看；交回 error 结果在空会话里看不到）。
    await assert.rejects(invoke(a), /先在这个会话里说一句话/)
    assert.equal(h.ctx.core.sessions.hub(), null)
    for (const [id, agent] of [['a', a], ['b', b]]) {
        agent.followup(createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }))
        await waitFor(async () => (await h.turnEnds(id)).length === 1, `${id} 开过一轮`)
    }
    assert.equal((await invoke(a)).kind, 'success')
    assert.equal(h.ctx.core.sessions.hub(), 'a')
    assert.equal((await invoke(b, '别的')).kind, 'error', '不带参数')
    assert.match((await invoke(b)).text, /原来的中枢（a）不再有角色/)
    assert.equal(h.ctx.core.sessions.hub(), 'b')
    assert.equal(h.ctx.core.sessions.roleOf('a'), null)
    await h.ctx.core.sessions.assign('a', 'external', { by: { kind: 'program', plugin: 'test' } })
    assert.equal((await invoke(a)).kind, 'error', '外部调用方的会话不能作中枢')
})
