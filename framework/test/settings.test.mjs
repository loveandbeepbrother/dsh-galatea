/** 设置：真实核心、存储域和 MCP 工具执行路径；只有模型提供方为 development_fake。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as CredentialsLocalModule from '@deepseek-ai/dsh-credentials-local'

import { makeHarness, SessionId } from './harness.mjs'
import { sessionsDomainSpec } from '../core/sessions.js'

const BY = Object.freeze({ kind: 'program', plugin: 'settings-test' })
const HUB = Object.freeze({ kind: 'session', sessionId: 'hub', role: 'hub' })
const NAME = 'context.remindFrom'
const EFFECT = '下一次轮末检查生效。'
const DESCRIBE = 'positive integer token count'
// 核心常驻登记三项模型设置；这里的整列表断言只看本文件自己登记的项。
const CORE_ITEMS = new Set(['core.model', 'core.model.next', 'core.defaultModel'])
const own = items => items.filter(item => !CORE_ITEMS.has(item.name))
const ownShow = result => ({ ...result, items: own(result.items) })
const domainOf = h => h.ctx.storageDomain.get(sessionsDomainSpec.name)
const audits = h => [...domainOf(h).table('setting_changes').entries()].map(([, row]) => row)

function numberSpec(h, overrides = {}) {
    return {
        name: NAME,
        describe: DESCRIBE,
        validate(value) {
            if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('要是正整数 token 数')
        },
        levels: ['session', 'project'],
        fallback: async id => h.ctx.core.sessions.roleOf(id) === 'worker'
            ? { value: 300000, source: 'role' }
            : { value: 500000, source: 'default' },
        effect: EFFECT,
        ...overrides,
    }
}

async function rpc(endpoint, method, params) {
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...params === undefined ? {} : { params } }),
    })
    assert.equal(response.status, 200)
    return JSON.parse(await response.text())
}

async function invoke(endpoint, args) {
    const body = await rpc(endpoint, 'tools/call', { name: 'assistant_settings', arguments: args })
    if (body.error !== undefined) return { error: body.error.message, code: body.error.code }
    assert.equal(typeof body.result.isError, 'boolean')
    const text = body.result.content.map(part => part.text ?? '').join('\n')
    return body.result.isError ? { error: text } : JSON.parse(text)
}

async function setup(t) {
    const h = await makeHarness(t, { controller: true })
    const projectPath = join(h.workDirectory, 'sample-project')
    await mkdir(projectPath, { recursive: true })
    const project = await h.ctx.workspaceRegistry.create(projectPath, '示例项目')
    await h.createSession('hub')
    await h.createSession('worker', { cwd: projectPath })
    await project.attachSession(SessionId('worker'))
    await h.ctx.core.sessions.setHub('hub', { by: BY })
    await h.ctx.core.sessions.assign('worker', 'worker', { by: BY })
    const endpoint = await h.ctx.core.toolEndpoint.open('hub')
    return { h, project, endpoint, call: args => invoke(endpoint, args) }
}

const sessionArgs = (action, extra = {}) => ({ action, scope: 'session', id: 'worker', ...extra })
const mutation = (action, extra = {}) => sessionArgs(action, { name: NAME, ...extra })

test('按项目解析只取项目和默认，fallback 收到 null，返回值为副本', async t => {
    const { h, project, call } = await setup(t)
    const settings = h.ctx.core.settings
    const seen = []
    const fallback = { value: { nested: [500000] }, source: 'default' }
    settings.declare(numberSpec(h, { validate() {}, fallback: id => { seen.push(id); return fallback } }))
    const id = String(project.id)
    const resolve = () => settings.resolveProject(id, NAME)
    const sync = () => settings.resolveProjectSync(id, NAME)
    assert.deepEqual(await resolve(), fallback)
    sync().value.nested.push(1)
    assert.deepEqual(fallback.value, { nested: [500000] })
    assert.deepEqual(seen, [null, null])
    await call(mutation('set', { value: 100000 }))
    await call({ action: 'set', scope: 'project', id, name: NAME, value: { nested: [200000] } })
    const expected = { value: { nested: [200000] }, source: 'project' }
    assert.deepEqual(await resolve(), expected)
    sync().value.nested.push(1)
    assert.deepEqual(sync(), expected)
    assert.deepEqual(seen, [null, null], '有项目覆盖时不调用 fallback，不读会话或角色')
    await call({ action: 'clear', scope: 'project', id, name: NAME })
    assert.deepEqual(await resolve(), fallback)
})

test('项目解析拒绝无项目级的项、未登记项目及已注销但残留设置的项目', async t => {
    const { h, project, call } = await setup(t)
    const settings = h.ctx.core.settings
    settings.declare(numberSpec(h, { fallback: () => ({ value: 500000, source: 'default' }) }))
    settings.declare(numberSpec(h, { name: 'sample.sessionOnly', levels: ['session'] }))
    const id = String(project.id)
    for (const name of ['sample.sessionOnly', 'core.defaultModel', 'core.model']) {
        await assert.rejects(settings.resolveProject(id, name), /不允许在 project/)
        assert.throws(() => settings.resolveProjectSync(id, name), /不允许在 project/)
    }
    await assert.rejects(settings.resolveProject(id, 'missing.item'), /没有登记/)
    assert.throws(() => settings.resolveProjectSync(id, 'missing.item'), /没有登记/)
    await call({ action: 'set', scope: 'project', id, name: NAME, value: 123 })
    await h.ctx.workspaceRegistry.delete(project.id)
    for (const missing of [id, 'development-fake-missing-project']) {
        await assert.rejects(settings.resolveProject(missing, NAME), /未在 workspaceRegistry 登记/)
        assert.throws(() => settings.resolveProjectSync(missing, NAME), /未在 workspaceRegistry 登记/)
    }
})

test('按项目异步 fallback 可用，同步入口拒绝 Promise；null 回退必须为默认级', async t => {
    const { h, project, call } = await setup(t)
    const settings = h.ctx.core.settings
    settings.declare(numberSpec(h, { fallback: async id => { assert.equal(id, null); return { value: 500000, source: 'default' } } }))
    const id = String(project.id)
    assert.deepEqual(await settings.resolveProject(id, NAME), { value: 500000, source: 'default' })
    assert.throws(() => settings.resolveProjectSync(id, NAME), /异步.*resolveProject/)
    await call({ action: 'set', scope: 'project', id, name: NAME, value: 123 })
    assert.deepEqual(settings.resolveProjectSync(id, NAME), { value: 123, source: 'project' })
    settings.declare(numberSpec(h, { name: 'sample.invalidRole', fallback: () => ({ value: 1, source: 'role' }) }))
    await assert.rejects(settings.resolveProject(id, 'sample.invalidRole'), /default/)
    assert.throws(() => settings.resolveProjectSync(id, 'sample.invalidRole'), /default/)
    settings.declare(numberSpec(h, { name: 'sample.rejectProject', fallback: async () => { throw new Error('development_fake project fallback failure') } }))
    assert.throws(() => settings.resolveProjectSync(id, 'sample.rejectProject'), /异步.*resolveProject/)
    await assert.rejects(settings.resolveProject(id, 'sample.rejectProject'), /development_fake project fallback failure/)
})

test('审核回归：resolveSync 同步取得默认、角色、项目和会话值及出处，返回副本', async t => {
    const { h, project, call } = await setup(t)
    const settings = h.ctx.core.settings
    settings.declare(numberSpec(h, { fallback: id => ({ value: h.ctx.core.sessions.roleOf(id) === 'worker' ? 300000 : 500000, source: h.ctx.core.sessions.roleOf(id) === 'worker' ? 'role' : 'default' }) }))
    const resolve = () => settings.resolveSync('worker', NAME)
    await h.ctx.core.sessions.release('worker', { by: BY })
    assert.deepEqual(resolve(), { value: 500000, source: 'default' })
    await h.ctx.core.sessions.assign('worker', 'worker', { by: BY })
    assert.deepEqual(resolve(), { value: 300000, source: 'role' })
    await call({ action: 'set', scope: 'project', id: String(project.id), name: NAME, value: 200000 })
    assert.deepEqual(resolve(), { value: 200000, source: 'project' })
    await call(mutation('set', { value: 100000 }))
    assert.deepEqual(resolve(), { value: 100000, source: 'session' })
    assert.deepEqual(await settings.resolve('worker', NAME), resolve())
    const fallback = { value: { nested: [1] }, source: 'default' }
    settings.declare(numberSpec(h, { name: 'sample.object', fallback: () => fallback }))
    settings.resolveSync('worker', 'sample.object').value.nested.push(2)
    assert.deepEqual(fallback.value, { nested: [1] })
    assert.throws(() => settings.resolveSync('worker', 'missing.item'), /没有登记/)
    settings.declare(numberSpec(h, { name: 'sample.invalid', fallback: () => ({ value: 1, source: 'session' }) }))
    assert.throws(() => settings.resolveSync('worker', 'sample.invalid'), /fallback 要交回/)
})

test('审核回归：resolveSync 拒绝 Promise fallback 并指向 resolve，异步解析仍可用', async t => {
    const { h, call } = await setup(t)
    const settings = h.ctx.core.settings
    settings.declare(numberSpec(h))
    assert.throws(() => settings.resolveSync('worker', NAME), /这一项的 fallback 是异步的，用 resolve/)
    assert.deepEqual(await settings.resolve('worker', NAME), { value: 300000, source: 'role' })
    await call(mutation('set', { value: 123 }))
    assert.deepEqual(settings.resolveSync('worker', NAME), { value: 123, source: 'session' }, '有覆盖时不调用异步 fallback')
    settings.declare(numberSpec(h, { name: 'sample.reject', fallback: async () => { throw new Error('development_fake fallback failure') } }))
    assert.throws(() => settings.resolveSync('worker', 'sample.reject'), /这一项的 fallback 是异步的，用 resolve/)
    await assert.rejects(settings.resolve('worker', 'sample.reject'), /development_fake fallback failure/)
})

test('审核回归：declare 必填 describe，show 按项原样列值形状，工具说明指向它', async t => {
    const { h, project, endpoint, call } = await setup(t)
    for (const describe of [undefined, null, '', '   ', 1]) {
        assert.throws(() => h.ctx.core.settings.declare(numberSpec(h, { describe })), /describe/)
    }
    h.ctx.core.settings.declare(numberSpec(h))
    h.ctx.core.settings.declare(numberSpec(h, {
        name: 'sample.model', describe: 'model menu item as <provider>/<model>',
        fallback: () => ({ value: 'development_fake/sample', source: 'default' }),
    }))
    const items = (await call(sessionArgs('show'))).items
    assert.deepEqual(own(items).map(({ name, describe }) => ({ name, describe })), [
        { name: NAME, describe: DESCRIBE }, { name: 'sample.model', describe: 'model menu item as <provider>/<model>' },
    ])
    const target = { scope: 'project', id: String(project.id), name: NAME }
    await call({ action: 'set', ...target, value: 123 })
    assert.equal((await call({ action: 'show', ...target })).items[0].describe, DESCRIBE)
    const tool = (await rpc(endpoint, 'tools/list')).result.tools.find(tool => tool.name === 'assistant_settings')
    assert.match(tool.description, /show.*describe/i)
})

test('审核回归：注销项目保留设置，show 标记 projectMissing，set 拒绝、clear 可清理', async t => {
    const { h, project, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    const target = { scope: 'project', id: String(project.id), name: NAME }
    await call({ action: 'set', ...target, value: 123 })
    assert.equal(await h.ctx.workspaceRegistry.delete(project.id), true)
    assert.deepEqual(await call({ action: 'show', scope: target.scope, id: target.id }), {
        scope: target.scope, id: target.id, projectMissing: true,
        items: [{ name: NAME, value: 123, source: 'project', describe: DESCRIBE, effect: EFFECT }],
    })
    assert.match((await call({ action: 'set', ...target, value: 456 })).error, /未在 workspaceRegistry 登记/)
    assert.equal(audits(h).length, 1)
    assert.deepEqual(await call({ action: 'clear', ...target }), { ...target, value: null, source: null, effect: EFFECT })
    assert.equal(domainOf(h).table('settings').size, 0)
    assert.equal(audits(h).length, 2)
    assert.match((await call({ action: 'show', ...target })).error, /未在 workspaceRegistry 登记/, '没登记也没留下条目的编号仍拒绝')
})

test('审核回归：JSON 序列化 4096 字符可写，4097 及转义后超限在模块 validate 前拒绝', async t => {
    const { h, call } = await setup(t)
    const validated = []
    h.ctx.core.settings.declare(numberSpec(h, { describe: 'JSON value', validate: value => validated.push(value) }))
    const boundary = '中'.repeat(4094)
    assert.equal(JSON.stringify(boundary).length, 4096)
    assert.equal((await call(mutation('set', { value: boundary }))).value, boundary)
    const invalid = ['x'.repeat(4095), '\n'.repeat(2048), { text: 'x'.repeat(4090) }]
    for (const value of invalid) {
        assert.ok(JSON.stringify(value).length > 4096)
        assert.match((await call(mutation('set', { value }))).error, /4096.*字符/)
    }
    assert.deepEqual(validated, [boundary])
    assert.equal(audits(h).length, 1)
    assert.deepEqual(await h.ctx.core.settings.resolve('worker', NAME), { value: boundary, source: 'session' })
})

test('审核回归：对象和数组各算一层，8 层可写、9 层在模块 validate 前拒绝', async t => {
    const { h, call } = await setup(t)
    const validated = []
    h.ctx.core.settings.declare(numberSpec(h, { describe: 'JSON value', validate: value => validated.push(value) }))
    const nested = (depth, wrap) => Array.from({ length: depth }).reduce(value => wrap(value), 1)
    const wraps = [value => ({ child: value }), value => [value], value => ({ child: [value] })]
    for (const [index, wrap] of wraps.entries()) {
        const depth = index === 2 ? 4 : 8
        const boundary = nested(depth, wrap)
        assert.deepEqual((await call(mutation('set', { value: boundary }))).value, boundary)
        assert.match((await call(mutation('set', { value: { child: boundary } }))).error, /8.*层/)
    }
    assert.equal(validated.length, 3)
    assert.equal(audits(h).length, 3)
})

test('四级解析逐层继承；show 列有效值和出处，set/clear 原样返回 effect', async t => {
    const { h, project, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    const resolve = () => h.ctx.core.settings.resolve('worker', NAME)
    await h.ctx.core.sessions.release('worker', { by: BY })
    assert.deepEqual(await resolve(), { value: 500000, source: 'default' })
    await h.ctx.core.sessions.assign('worker', 'worker', { by: BY })
    assert.deepEqual(await resolve(), { value: 300000, source: 'role' })
    const projectArgs = { scope: 'project', id: String(project.id), name: NAME }
    assert.deepEqual(await call({ action: 'set', ...projectArgs, value: 200000 }), {
        ...projectArgs, value: 200000, source: 'project', effect: EFFECT,
    })
    assert.deepEqual(await resolve(), { value: 200000, source: 'project' })
    assert.deepEqual(await call(mutation('set', { value: 100000 })), {
        scope: 'session', id: 'worker', name: NAME, value: 100000, source: 'session', effect: EFFECT,
    })
    assert.deepEqual(await resolve(), { value: 100000, source: 'session' })
    const keys = [...domainOf(h).table('settings').keys()]
    assert.ok(keys.every(key => /^[a-zA-Z0-9_-]+$/.test(key)), '实际 per-record 键是路径安全的')
    assert.deepEqual(keys.map(key => Buffer.from(key, 'base64url').toString('utf8')).sort(), [
        `project:${project.id}`, 'session:worker',
    ], '物理键可无损还原规格中的逻辑键')
    assert.deepEqual(ownShow(await call(sessionArgs('show'))), {
        scope: 'session', id: 'worker', items: [{ name: NAME, value: 100000, source: 'session', describe: DESCRIBE, effect: EFFECT }],
    })
    assert.deepEqual(await call(mutation('clear')), {
        scope: 'session', id: 'worker', name: NAME, value: 200000, source: 'project', effect: EFFECT,
    })
    assert.deepEqual(await call({ action: 'clear', ...projectArgs }), {
        ...projectArgs, value: null, source: null, effect: EFFECT,
    })
    assert.deepEqual(await resolve(), { value: 300000, source: 'role' })
    await h.ctx.core.sessions.release('worker', { by: BY })
    assert.deepEqual(await resolve(), { value: 500000, source: 'default' })
})

test('value 使用上游 json 多类型：数字不转字符串，模型字符串不被转成数字', async t => {
    const { h, endpoint, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    h.ctx.core.settings.declare(numberSpec(h, {
        name: 'project-tasks.model',
        describe: 'model menu item as <provider>/<model>',
        validate(value) {
            if (typeof value !== 'string' || !/^[^/]+\/.+$/.test(value)) throw new TypeError('要是 provider/model')
        },
        fallback: () => ({ value: 'development_fake/default', source: 'default' }),
    }))
    const definition = (await rpc(endpoint, 'tools/list')).result.tools.find(tool => tool.name === 'assistant_settings')
    assert.ok(definition, '核心启动时已经成功编译并登记工具')
    assert.deepEqual(definition.inputSchema.properties.value, {
        description: 'A JSON value (for example, a number of tokens or a provider/model string) accepted by the declared validator; required for set.',
    }, 'type: json 编译成接受任意 JSON 值的 schema，类型细分交给设置项校验')
    assert.equal((await call(mutation('set', { value: 120000 }))).value, 120000)
    const model = 'development_fake/model-2'
    assert.equal((await call(mutation('set', { name: 'project-tasks.model', value: model }))).value, model)
    assert.deepEqual(await h.ctx.core.settings.resolve('worker', 'project-tasks.model'), { value: model, source: 'session' })
    assert.match((await call(mutation('set', { value: '120000' }))).error, /正整数/)
    assert.match((await call(mutation('set', { name: 'project-tasks.model', value: 120000 }))).error, /provider\/model/)
})

test('只给中枢：项目会话、team、外部调用方都不能列出或调用；角色撤掉后旧令牌也不能调', async t => {
    const { h, endpoint, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    await h.createSession('team-member')
    await h.ctx.core.sessions.assign('team-member', 'team', { team: 'sample', member: 'tester', by: BY })
    const credentials = await h.ctx.plugin(CredentialsLocalModule.default ?? CredentialsLocalModule, {
        path: join(h.root, 'home', 'credentials.json'), dshHome: join(h.root, 'home'), watch: false,
    })
    t.after(() => credentials.dispose())
    // 用真实登记服务建立外部身份；设置工具仍经公开 MCP 端点调用。
    const external = await h.ctx.core._parts.external.register({ name: 'sample-cli', readOnly: false })
    const endpoints = [
        await h.ctx.core.toolEndpoint.open('worker'),
        await h.ctx.core.toolEndpoint.open('team-member'),
        await h.ctx.core.toolEndpoint.open(external.sessionId),
    ]
    for (const target of endpoints) {
        assert.equal((await rpc(target, 'tools/list')).result.tools.some(tool => tool.name === 'assistant_settings'), false)
        const refused = await invoke(target, mutation('set', { value: 1000 }))
        assert.equal(refused.code, -32602)
        assert.match(refused.error, /不能调 assistant_settings/)
    }
    const readOnly = await h.ctx.core.toolEndpoint.open('hub', { readOnly: true })
    assert.equal((await invoke(readOnly, sessionArgs('show'))).code, -32602)
    assert.equal((await call(mutation('set', { value: 1000 }))).value, 1000)
    await h.ctx.core.sessions.release('hub', { by: BY })
    assert.equal((await invoke(endpoint, mutation('clear'))).code, -32602)
    assert.equal(audits(h).length, 1, '所有拒绝均没有改设置或留下变更记录')
})

test('校验：未登记、禁用级别、非法值、缺参、目标不存在一律拒绝且不写存储', async t => {
    const { h, project, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h, { levels: ['session'] }))
    await assert.rejects(h.ctx.core.settings.resolve('worker', 'missing.item'), /没有登记/)
    const invalid = [
        [mutation('set', { name: 'missing.item', value: 1 }), /没有登记/],
        [mutation('clear', { name: 'missing.item' }), /没有登记/],
        [mutation('set', { scope: 'project', id: String(project.id), value: 1 }), /不允许在 project/],
        [mutation('clear', { scope: 'project', id: String(project.id) }), /不允许在 project/],
        [mutation('set', { value: 0 }), /正整数/],
        [mutation('set', { value: 1.5 }), /正整数/],
        [mutation('set'), /set 要写 value/],
        [sessionArgs('clear'), /没有登记/],
        [mutation('set', { id: 'missing-session', value: 1 }), /会话 missing-session 不存在/],
        [mutation('set', { scope: 'project', id: 'missing-project', value: 1 }), /未在 workspaceRegistry 登记/],
        [sessionArgs('show', { id: 'missing-session' }), /不存在/],
        [{ action: 'show', scope: 'project', id: 'missing-project' }, /未在 workspaceRegistry 登记/],
    ]
    for (const [args, reason] of invalid) assert.match((await call(args)).error, reason, JSON.stringify(args))
    assert.equal(domainOf(h).table('settings').size, 0)
    assert.deepEqual(audits(h), [])
})

test('declare 严格校验 spec，同名重复拒绝，空 levels 可用于只提供默认值的设置项', async t => {
    const { h, call } = await setup(t)
    const settings = h.ctx.core.settings
    for (const overrides of [
        { name: 'bare' }, { validate: null }, { fallback: null }, { levels: ['role'] },
        { levels: ['session', 'session'] }, { effect: '' },
    ]) assert.throws(() => settings.declare(numberSpec(h, overrides)), TypeError)
    settings.declare(numberSpec(h, { levels: [] }))
    assert.throws(() => settings.declare(numberSpec(h)), /已登记/)
    assert.deepEqual(await settings.resolve('worker', NAME), { value: 300000, source: 'role' })
    assert.match((await call(mutation('set', { value: 1 }))).error, /不允许/)
    assert.deepEqual(own((await call(sessionArgs('show'))).items), [{ name: NAME, value: 300000, source: 'role', describe: DESCRIBE, effect: EFFECT }])
})

test('变更表逐次保存真实调用方、时间、级别、项名和该层旧/新值，包括重复 clear', async t => {
    const { h, project, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    const before = Date.now()
    await call(mutation('set', { value: 100000 }))
    await call(mutation('set', { value: 110000 }))
    await call(mutation('clear'))
    await call(mutation('clear'))
    await call({ action: 'set', scope: 'project', id: String(project.id), name: NAME, value: 90000 })
    const after = Date.now()
    const rows = audits(h)
    assert.equal(rows.length, 5)
    for (const row of rows) {
        assert.deepEqual(row.by, HUB)
        assert.ok(row.at >= before && row.at <= after)
        assert.equal(row.name, NAME)
    }
    assert.deepEqual(rows.map(({ at, by, ...row }) => row), [
        { action: 'set', scope: 'session', id: 'worker', name: NAME, from: null, to: { value: 100000 } },
        { action: 'set', scope: 'session', id: 'worker', name: NAME, from: { value: 100000 }, to: { value: 110000 } },
        { action: 'clear', scope: 'session', id: 'worker', name: NAME, from: { value: 110000 }, to: null },
        { action: 'clear', scope: 'session', id: 'worker', name: NAME, from: null, to: null },
        { action: 'set', scope: 'project', id: String(project.id), name: NAME, from: null, to: { value: 90000 } },
    ])
    assert.equal(domainOf(h).table('settings').get(Buffer.from('session:worker').toString('base64url')), undefined, '最后一项清除后删除整行')
})

test('onChange 每次设/清通知一次，事件是副本，取消监听后不再通知', async t => {
    const { h, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    const events = []
    h.ctx.core.settings.onChange(NAME, event => { event.value = -1 })
    const off = h.ctx.core.settings.onChange(NAME, event => events.push(event))
    await call(mutation('set', { value: 100000 }))
    await call(mutation('clear'))
    assert.deepEqual(events, [
        { scope: 'session', id: 'worker', name: NAME, value: 100000 },
        { scope: 'session', id: 'worker', name: NAME, value: undefined },
    ])
    off()
    await call(mutation('set', { value: 150000 }))
    assert.equal(events.length, 2)
    assert.deepEqual(await h.ctx.core.settings.resolve('worker', NAME), { value: 150000, source: 'session' })
})

test('撤销登记隐藏项但保留值；插件卸载撤销声明和监听，重新登记后恢复覆盖值', async t => {
    const { h, call } = await setup(t)
    const owner = await h.pluginContext('settings-owner')
    const events = []
    const off = owner.core.settings.declare(numberSpec(h))
    owner.core.settings.onChange(NAME, event => events.push(event))
    await call(mutation('set', { value: 100000 }))
    off()
    assert.deepEqual(own((await call(sessionArgs('show'))).items), [])
    await assert.rejects(h.ctx.core.settings.resolve('worker', NAME), /没有登记/)
    assert.match((await call(mutation('clear'))).error, /没有登记/)
    assert.deepEqual(domainOf(h).table('settings').get(Buffer.from('session:worker').toString('base64url')), { [NAME]: 100000 })
    owner.core.settings.declare(numberSpec(h))
    assert.deepEqual(await h.ctx.core.settings.resolve('worker', NAME), { value: 100000, source: 'session' })
    owner.core.settings.onChange(NAME, event => events.push(event))
    await owner.fiber.dispose()
    assert.deepEqual(own((await call(sessionArgs('show'))).items), [])
    const replacement = await h.pluginContext('settings-replacement')
    replacement.core.settings.declare(numberSpec(h))
    await call(mutation('set', { value: 120000 }))
    assert.equal(events.length, 1, '撤销登记及卸载后原监听均不再收到事件')
    assert.deepEqual(await h.ctx.core.settings.resolve('worker', NAME), { value: 120000, source: 'session' })
})

test('重开同一个持久目录后设置及审计都在，重新登记后可读；冷会话存在且可设', async t => {
    const root = await mkdtemp(join(tmpdir(), 'settings-restart-'))
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
    const cleanups = []
    const first = await makeHarness({ after: cleanup => cleanups.push(cleanup) }, { root })
    t.after(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
    await first.createSession('hub')
    await first.createSession('worker', { release: true })
    await first.ctx.core.sessions.setHub('hub', { by: BY })
    first.ctx.core.settings.declare(numberSpec(first))
    const endpoint = await first.ctx.core.toolEndpoint.open('hub')
    assert.equal((await invoke(endpoint, mutation('set', { value: 120000 }))).value, 120000)
    assert.equal(first.ctx.agents.get('worker'), undefined, '设置不需要唤醒冷会话')
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    const second = await makeHarness(t, { root })
    second.ctx.core.settings.declare(numberSpec(second))
    assert.deepEqual(await second.ctx.core.settings.resolve('worker', NAME), { value: 120000, source: 'session' })
    assert.deepEqual(audits(second).map(({ at, ...row }) => row), [{
        by: HUB, action: 'set', scope: 'session', id: 'worker', name: NAME, from: null, to: { value: 120000 },
    }])
})

test('同一行并发设置不同项不会互相覆盖；clear 一项保留另一项', async t => {
    const { h, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    h.ctx.core.settings.declare(numberSpec(h, { name: 'context.fallbackCompactAt' }))
    const results = await Promise.all([
        call(mutation('set', { value: 100000 })),
        call(mutation('set', { name: 'context.fallbackCompactAt', value: 200000 })),
    ])
    assert.deepEqual(results.map(result => result.value), [100000, 200000])
    assert.deepEqual(domainOf(h).table('settings').get(Buffer.from('session:worker').toString('base64url')), { [NAME]: 100000, 'context.fallbackCompactAt': 200000 })
    await call(mutation('clear'))
    assert.deepEqual(domainOf(h).table('settings').get(Buffer.from('session:worker').toString('base64url')), { 'context.fallbackCompactAt': 200000 })
    assert.equal(audits(h).length, 3)
})

test('显式 null 覆盖和清除覆盖不同，读取和审计都能区分', async t => {
    const { h, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h, { validate: value => { if (value !== null) throw new Error('只能为 null') } }))
    assert.equal((await call(mutation('set', { value: null }))).source, 'session')
    assert.deepEqual(await h.ctx.core.settings.resolve('worker', NAME), { value: null, source: 'session' })
    await call(mutation('clear'))
    assert.deepEqual(audits(h).map(({ from, to }) => ({ from, to })), [
        { from: null, to: { value: null } }, { from: { value: null }, to: null },
    ])
})

test('审计写失败时 set/clear 均不改设置、不发通知，后续可继续写', async t => {
    const { h, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    await call(mutation('set', { value: 100000 }))
    const events = []
    h.ctx.core.settings.onChange(NAME, event => events.push(event))
    const failure = t.mock.method(domainOf(h).table('setting_changes'), 'put', async () => { throw new Error('development_fake audit failure') })
    for (const args of [mutation('set', { value: 200000 }), mutation('clear')]) {
        assert.match((await call(args)).error, /development_fake audit failure/)
        assert.deepEqual(await h.ctx.core.settings.resolve('worker', NAME), { value: 100000, source: 'session' })
    }
    assert.deepEqual(events, [])
    assert.equal(audits(h).length, 1)
    failure.mock.restore()
    assert.equal((await call(mutation('set', { value: 200000 }))).value, 200000)
    assert.equal(events.length, 1)
})

test('设置 put 失败时已经留痕但不改有效值、不通知；下次审计仍读实际旧值', async t => {
    const { h, call } = await setup(t)
    h.ctx.core.settings.declare(numberSpec(h))
    const events = []
    h.ctx.core.settings.onChange(NAME, event => events.push(event))
    const failure = t.mock.method(domainOf(h).table('settings'), 'put', async () => { throw new Error('development_fake settings failure') })
    assert.match((await call(mutation('set', { value: 100000 }))).error, /development_fake settings failure/)
    assert.deepEqual(audits(h).map(({ from, to }) => ({ from, to })), [{ from: null, to: { value: 100000 } }])
    assert.deepEqual(await h.ctx.core.settings.resolve('worker', NAME), { value: 300000, source: 'role' })
    assert.deepEqual(events, [])
    failure.mock.restore()
    await call(mutation('set', { value: 200000 }))
    assert.deepEqual(audits(h).at(-1).from, null)
    assert.equal(events.length, 1)
})
