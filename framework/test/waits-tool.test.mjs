/** assistant_wait 真实核心接线、外部工具清单、子代理拒绝；development_fake 种类。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeHarness, ROUTE, SessionId, waitFor } from './harness.mjs'

function sample(core) {
    return core.waits.declareKind({ refIsUnique: true, kind: 'sample-job', describe: '编出的任务模块', validate: () => true, fullText: ref => `sample_result ${ref}` })
}
async function setup(t, options = {}) {
    const h = await makeHarness(t, { controller: true, ...options })
    await h.ctx.plugin({ name: 'development_fake-wait-credentials', apply(ctx) {
        const records = new Map()
        ctx.provide('credentials', { readRecord: async key => records.get(key), modifyRecord: async (key, fn) => { records.set(key, fn(records.get(key))) }, deleteRecord: async key => records.delete(key) })
    } })
    const routes = new Map()
    await h.ctx.plugin({ name: 'development_fake-wait-connection', apply(ctx) {
        ctx.provide('connection', { fetch: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } } })
    } })
    const owner = await h.createSession('sample-owner')
    sample(h.ctx.core)
    const register = async body => {
        const route = routes.get('/api/mind-framework/external/register')
        const response = await route.fetch(new Request(`http://localhost${route.path}`, { method: 'POST', body: JSON.stringify(body) }))
        assert.equal(response.status, 200)
        return response.json()
    }
    const rpc = async (token, method, args) => {
        const response = await fetch(await h.ctx.core.toolEndpoint.address(), { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: method === 'tools/call' ? { name: 'assistant_wait', arguments: args } : {} }) })
        return response.json()
    }
    return { h, owner, register, rpc }
}
const valueOf = answer => { assert.equal(answer.result?.isError, false, JSON.stringify(answer)); return JSON.parse(answer.result.content[0].text) }
const pageBytes = page => Buffer.byteLength(JSON.stringify(page), 'utf8')

test('核心工具走 caller，登记、list、cancel、next 权限和子代理写工具拒绝', async t => {
    const { h, owner } = await setup(t)
    const tool = h.ctx.tools.get('assistant_wait')
    assert.ok(tool)
    const registered = JSON.parse(await tool.execute({ action: 'register', kind: 'sample-job', ref: 'a' }, { agent: owner }))
    const listed = JSON.parse(await tool.execute({ action: 'list' }, { agent: owner }))
    assert.deepEqual(listed.waits[0].owner, { kind: 'session', id: 'sample-owner' })
    assert.equal(listed.waits[0].id, registered.id)
    assert.equal(listed.pendingCount, 1)
    assert.equal(listed.truncated, false)
    await assert.rejects(tool.execute({ action: 'next' }, { agent: owner }), /外部/)
    await tool.execute({ action: 'cancel', waitId: registered.id }, { agent: owner })
    const handle = await h.ctx.agents.create({ sessionId: SessionId('sample-child'), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset', origin: 'subagent', parentSession: 'sample-owner' }, agentOptions: ROUTE,
        setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
    t.after(() => handle.dispose())
    assert.equal(h.ctx.core.subagentAllowed('assistant_wait'), false)
    await assert.rejects(tool.execute({ action: 'register', kind: 'sample-job', ref: 'b' }, { agent: handle.agent }), /子代理不能调这个写工具.*assistant_wait/)
})

test('外部清单显式放行才能调写工具；next 未 ack 重取，ack 后清空', async t => {
    const { h, register, rpc } = await setup(t)
    const { token } = await register({ name: 'sample-client', readOnly: false, tools: ['assistant_wait'] })
    assert.ok((await rpc(token, 'tools/list')).result.tools.some(item => item.name === 'assistant_wait'))
    const { id } = valueOf(await rpc(token, 'tools/call', { action: 'register', kind: 'sample-job', ref: 'x', note: '编出的外部任务' }))
    await h.ctx.core.waits.ended('sample-job', 'x', { status: 'success', text: '编出的外部结果' })
    assert.equal(valueOf(await rpc(token, 'tools/call', { action: 'next', timeoutMs: 0 })).waits[0].id, id)
    assert.equal(valueOf(await rpc(token, 'tools/call', { action: 'next', timeoutMs: 0 })).waits[0].id, id)
    valueOf(await rpc(token, 'tools/call', { action: 'ack', ids: [id] }))
    assert.deepEqual(valueOf(await rpc(token, 'tools/call', { action: 'next', timeoutMs: 0 })).waits, [])
    const denied = await register({ name: 'sample-denied', readOnly: false, tools: [] })
    assert.ok(!(await rpc(denied.token, 'tools/list')).result.tools.some(item => item.name === 'assistant_wait'))
    const readOnly = await register({ name: 'sample-reader', readOnly: true, tools: ['assistant_wait'] })
    assert.ok(!(await rpc(readOnly.token, 'tools/list')).result.tools.some(item => item.name === 'assistant_wait'))
})

test('list 只交活跃摘要，按码点截断并按 UTF-8 字节限制整页', async t => {
    const { h, register, rpc } = await setup(t)
    const { token } = await register({ name: 'sample-client', readOnly: false, tools: ['assistant_wait'] })
    const call = async args => valueOf(await rpc(token, 'tools/call', args))
    const add = (ref, note) => call({ action: 'register', kind: 'sample-job', ref, note })
    const end = (ref, silent) => h.ctx.core.waits.ended('sample-job', ref, { status: 'success', text: '正文', silent })
    const long = '😀'.repeat(240)
    const waiting = await add(long, long)
    const ended = await add('pending')
    await end('pending', false)
    const canceled = await add('canceled')
    await call({ action: 'cancel', waitId: canceled.id })
    await add('silent')
    await end('silent', true)
    const delivered = await add('delivered')
    await end('delivered', false)
    await call({ action: 'ack', ids: [delivered.id] })

    const unsettled = h.ctx.core.waits.unsettled({ kind: 'external', name: 'sample-client', readOnly: false })
    assert.deepEqual(unsettled.map(row => [row.id, row.state, row.result?.status ?? null]), [[waiting.id, 'waiting', null], [ended.id, 'ended', 'success']])
    assert.equal(unsettled[0].ref, long, '模块接口返回未截断的编号')
    assert.deepEqual(h.ctx.core.waits.unsettled({ kind: 'session', sessionId: 'sample-owner' }), [], '不列别的登记者')
    const page = await call({ action: 'list' })
    assert.deepEqual(page.waits.map(row => [row.id, row.state, row.status]), [[waiting.id, 'waiting', null], [ended.id, 'ended', 'success']])
    const clipped = `${'😀'.repeat(199)}…`
    assert.equal(page.waits[0].note, clipped)
    assert.equal(page.waits[0].ref, clipped)
    assert.equal(page.pendingCount, 2)
    assert.equal(page.truncated, false)

    for (let index = 0; index < 20; index++) await add(`${index}-${long}`, long)
    const bounded = await call({ action: 'list' })
    assert.equal(bounded.pendingCount, 22)
    assert.equal(bounded.truncated, true)
    assert.ok(bounded.waits.length > 0 && bounded.waits.length < bounded.pendingCount)
    assert.ok(pageBytes(bounded) <= 24 * 1024)
})

test('next 按结束时间分页，确认本页后继续收取余项', async t => {
    let now = 1000000
    const { h, register, rpc } = await setup(t, { coreDeps: { now: () => now } })
    const { token } = await register({ name: 'sample-client', readOnly: false, tools: ['assistant_wait'] })
    const call = async args => valueOf(await rpc(token, 'tools/call', args))
    const ids = []
    for (const ref of ['a', 'b', 'c']) ids.push((await call({ action: 'register', kind: 'sample-job', ref })).id)
    const text = '界'.repeat(5000)
    for (const ref of ['c', 'a', 'b']) {
        now++
        await h.ctx.core.waits.ended('sample-job', ref, { status: 'success', text })
    }
    const expected = [ids[2], ids[0], ids[1]]
    for (const id of expected) {
        const page = await call({ action: 'next', timeoutMs: 0 })
        assert.ok(pageBytes(page) <= 24 * 1024)
        assert.deepEqual(page.waits.map(item => item.id), [id])
        assert.equal(page.waits[0].text, text)
        assert.equal(page.remaining, expected.length - expected.indexOf(id) - 1)
        await call({ action: 'ack', ids: [id] })
    }
    assert.deepEqual(await call({ action: 'next', timeoutMs: 0 }), { waits: [], remaining: 0 })
})

test('next 首条超预算仍交回正文预览和取全文提示', async t => {
    const { h, register, rpc } = await setup(t)
    const { token } = await register({ name: 'sample-client', readOnly: false, tools: ['assistant_wait'] })
    const call = async args => valueOf(await rpc(token, 'tools/call', args))
    const ref = '😀'.repeat(1100)
    const note = '😀'.repeat(6 * 1024)
    const { id } = await call({ action: 'register', kind: 'sample-job', ref, note })
    const text = '"\\\n🚀'.repeat(6000)
    await h.ctx.core.waits.ended('sample-job', ref, { status: 'success', text, usage: { large: 'x'.repeat(30 * 1024) } })
    const page = await call({ action: 'next', timeoutMs: 0 })
    assert.ok(pageBytes(page) <= 24 * 1024)
    assert.equal(page.remaining, 0)
    assert.equal(page.waits.length, 1)
    const [item] = page.waits
    assert.equal(item.id, id)
    assert.equal(item.ref, `${'😀'.repeat(199)}…`)
    assert.equal(item.note, `${'😀'.repeat(199)}…`)
    assert.equal(item.fullText, `sample_result ${'😀'.repeat(985)}…`)
    assert.ok(item.text.startsWith(text.slice(0, 100)))
    assert.ok(item.text.endsWith(`\n（截了；取全文：${item.fullText}）`))
    assert.equal(Object.hasOwn(item, 'usage'), false)
})

test('核心卸载重开，waiting 和 ended 都保留；模块卸载撤声明', async t => {
    const { h } = await setup(t)
    const who = { kind: 'session', sessionId: 'sample-owner', role: null }
    const a = await h.ctx.core.waits.register({ kind: 'sample-job', ref: 'waiting' }, who)
    const b = await h.ctx.core.waits.register({ kind: 'sample-job', ref: 'ended' }, who)
    await h.ctx.core.waits.ended('sample-job', 'ended', { status: 'success', text: '编出的结果' })
    await h.unmountCore(); await h.mountCore()
    assert.deepEqual(h.ctx.core.waits.list(who).map(x => [x.id, x.state]).sort(), [[a, 'waiting'], [b, 'ended']].sort())
    const fiber = await h.ctx.plugin({ name: 'sample-kind-module', inject: ['core'], apply: ctx => { sample(ctx.core) } })
    await fiber.dispose()
    await assert.rejects(h.ctx.core.waits.register({ kind: 'sample-job', ref: 'new' }, who), /模块没开/)
})

test('真实 core.deliver 按旧键去重；ended 跨核心重开后交一次并写声明来源', async t => {
    let now = 1000000
    const { h } = await setup(t, { coreDeps: { now: () => now, timers: { set: () => 1, clear() {} } } })
    const who = { kind: 'session', sessionId: 'sample-owner', role: null }
    const id = await h.ctx.core.waits.register({ kind: 'sample-job', ref: 'restart' }, who)
    await h.ctx.core.waits.ended('sample-job', 'restart', { status: 'success', text: '编出的结果' })
    await h.unmountCore(); await h.mountCore(); sample(h.ctx.core)
    now += 10000; await h.ctx.core._parts.waits.sweep()
    await waitFor(async () => (await h.inputMessages('sample-owner')).length === 1, '真实等待结果进会话')
    const message = (await h.inputMessages('sample-owner'))[0]
    assert.equal(message.source.deliveryKey, `wait-${id}`)
    assert.equal(message.source.kind, 'wait-ended')
    assert.deepEqual(message.source.speaker, { kind: 'program', plugin: 'mind-framework-core' })
    assert.match(message.source.annotation, /不是用户/)
    h.ctx.core.waits.declareKind({ refIsUnique: true, kind: 'sample-import', describe: '编出的迁移模块', validate() {}, fullText: () => 'sample_result' })
    await h.ctx.core.waits.register({ kind: 'sample-import', ref: 'legacy' }, who, { legacyDeliveryKey: `wait-${id}` })
    await h.ctx.core.waits.ended('sample-import', 'legacy', { status: 'success', text: '已经交过的结果' })
    now += 10000; await h.ctx.core._parts.waits.sweep()
    assert.equal((await h.inputMessages('sample-owner')).length, 1)
    assert.ok(h.ctx.core.waits.list(who).every(row => row.state === 'delivered'))
})

test('核心 waits.checkTimeoutMs 配置传入生产方调用边界', async t => {
    const scheduled = new Map(); let sequence = 0
    const { h } = await setup(t, { coreConfig: { waits: { checkTimeoutMs: 45 } }, coreDeps: { timers: {
        set: (fn, ms) => { const id = ++sequence; scheduled.set(id, { fn, ms }); return id }, clear: id => scheduled.delete(id),
    } } })
    let release, entered
    const entering = new Promise(resolve => { entered = resolve })
    h.ctx.core.waits.declareKind({ refIsUnique: true, kind: 'sample-timeout', describe: '编出的超时模块', validate: () => true,
        fullText: () => 'sample_result', check: () => new Promise(resolve => { release = resolve; entered() }) })
    const registering = h.ctx.core.waits.register({ kind: 'sample-timeout', ref: 'sample' }, { kind: 'session', sessionId: 'sample-owner' })
    await entering
    try {
        const boundary = [...scheduled.values()].find(item => item.ms === 45)
        assert.ok(boundary, '公开核心配置应决定生产方回调超时')
        boundary.fn()
        const id = await registering
        assert.equal(h.ctx.core.waits.list({ kind: 'session', sessionId: 'sample-owner' }).find(row => row.id === id).state, 'waiting')
    } finally { release(null); await registering }
})
