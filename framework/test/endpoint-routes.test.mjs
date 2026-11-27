/**
 * 核心：工具端点的路径和令牌用途。同一个端口上按 `scope` 分开的几条路径（CLI 的钩子、模型请求转发），
 * 以及调工具前先过一遍 `toolBefore` 的 `guarded` 令牌。真的起本机 HTTP。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { makeHarness } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

/** 发一条 JSON-RPC（工具端点 `/mcp`）。 */
async function rpc(endpoint, method, params, { id = 1, token = endpoint.token } = {}) {
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', ...id === null ? {} : { id }, method, ...params === undefined ? {} : { params } }),
    })
    const text = await response.text()
    return { status: response.status, headers: response.headers, body: text === '' ? null : JSON.parse(text) }
}

async function setup(t) {
    const h = await makeHarness(t)
    await h.createSession('hub')
    await h.createSession('work')
    await h.ctx.core.sessions.setHub('hub', { by: BY })
    await h.ctx.core.sessions.assign('work', 'worker', { by: BY })
    /** 执行过的工具名（按先后）。 */
    const executed = []
    h.ctx.core.tool(defineTool({
        name: 'probe_read', description: '读点东西', parameters: {}, output,
        execute: () => {
            executed.push('probe_read')
            return '读到了'
        },
    }), { effect: 'read' })
    h.ctx.core.tool(defineTool({
        name: 'probe_write', description: '写点东西', parameters: {}, output,
        execute: () => {
            executed.push('probe_write')
            return '写好了'
        },
    }), { effect: 'write', destructive: true })
    return { h, executed }
}

/** 往挂上的路径发一个请求（令牌放请求头）。 */
function post(url, options = {}) {
    const { token, headers = {}, ...rest } = options
    return fetch(url, { method: 'POST', ...rest, headers: { ...token === undefined ? {} : { authorization: `Bearer ${token}` }, ...headers } })
}

test('端点：route 挂的路径收得到令牌绑的会话和剩下的路径，令牌放路径或请求头都行', async (t) => {
    const { h } = await setup(t)
    const seen = []
    const off = h.ctx.core.toolEndpoint.route('probe-route', async (req, res, context) => {
        seen.push(context)
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`路径 ${context.rest}`)
    })
    t.after(off)
    const endpoint = await h.ctx.core.toolEndpoint.open('work', { scope: 'probe-route' })

    const inPath = await post(`${endpoint.url}/${endpoint.token}/a/b?x=1`, { body: 'hi' })
    assert.equal(inPath.status, 200)
    assert.equal(await inPath.text(), '路径 /a/b?x=1', '处理函数写的响应原样回来')
    assert.deepEqual(seen.at(-1), { sessionId: 'work', token: endpoint.token, rest: '/a/b?x=1' }, '令牌放路径的第二段，剩下的是 /a/b 加查询串')

    const inHeader = await post(`${endpoint.url}/c?y=2`, { token: endpoint.token })
    assert.equal(inHeader.status, 200)
    assert.equal(await inHeader.text(), '路径 /c?y=2')
    assert.deepEqual(seen.at(-1), { sessionId: 'work', token: endpoint.token, rest: '/c?y=2' }, '令牌放请求头，剩下的是 /c 加查询串')

    // 开头连着的斜杠并成一个：处理函数拿 rest 拼地址时不会被当成别的主机。
    await post(`${endpoint.url}/${endpoint.token}//evil.example/v1?z=3`)
    assert.equal(seen.at(-1).rest, '/evil.example/v1?z=3')
    await post(`${endpoint.url}///evil.example/v1`, { token: endpoint.token })
    assert.equal(seen.at(-1).rest, '/evil.example/v1')
})

test('端点：令牌的用途不能串用；不存在的令牌 401，没挂的路径 404', async (t) => {
    const { h } = await setup(t)
    const endpoint = h.ctx.core.toolEndpoint
    for (const name of ['probe-route', 'probe-other']) t.after(endpoint.route(name, (_req, res) => { res.writeHead(200); res.end('ok') }))
    const mcp = await endpoint.open('work')
    const route = await endpoint.open('work', { scope: 'probe-route' })
    const base = route.url.slice(0, -'/probe-route'.length)

    assert.equal((await rpc(mcp, 'tools/list')).status, 200, 'mcp 的令牌照旧能调 /mcp')
    const crossed = await post(`${base}/probe-route/x`, { token: mcp.token })
    assert.equal(crossed.status, 401, 'mcp 的令牌不能拿来调挂上的路径')
    assert.deepEqual(await crossed.json(), { error: 'unauthorized' }, '不说是哪一种不对')
    const wrongPath = await rpc({ url: mcp.url, token: route.token }, 'tools/list')
    assert.equal(wrongPath.status, 401, '路径用的令牌不能拿来调 /mcp')
    assert.equal(wrongPath.body.error.code, -32001, '和令牌不对一样是同一个错误体')
    assert.equal((await post(`${base}/probe-other/${route.token}/x`)).status, 401, '路径用的令牌不能拿到别的路径上用')
    assert.equal((await post(`${base}/probe-route/${route.token}/x`)).status, 200, '自己的路径照用')
    assert.equal((await post(`${base}/probe-route/not-a-token/x`)).status, 401, '不存在的令牌不行')
    assert.equal((await post(`${base}/probe-missing/${route.token}/x`)).status, 404, '没挂的路径是 404')
})

test('端点：close 以后路径上的请求也是 401，注销 route 以后 404，同名可以再挂', async (t) => {
    const { h } = await setup(t)
    const endpoint = h.ctx.core.toolEndpoint
    const handler = (_req, res) => { res.writeHead(200); res.end('ok') }
    const off = endpoint.route('probe-close', handler)
    t.after(off)
    const opened = await endpoint.open('work', { scope: 'probe-close' })
    const url = `${opened.url.slice(0, -'/probe-close'.length)}/probe-close/x`
    assert.equal((await post(url, { token: opened.token })).status, 200)

    endpoint.close(opened.token)
    assert.equal((await post(url, { token: opened.token })).status, 401, '作废的令牌不再认')

    off()
    off()
    assert.equal((await post(url, { token: opened.token })).status, 404, '注销以后路径没了')

    t.after(endpoint.route('probe-close', handler))
    const again = await endpoint.open('work', { scope: 'probe-close' })
    assert.equal((await post(url, { token: again.token })).status, 200, '同名可以再挂')
})

test('端点：route 和 open 的参数检查（名字、处理函数、重复、scope）', async (t) => {
    const { h } = await setup(t)
    const endpoint = h.ctx.core.toolEndpoint
    for (const name of ['mcp', 'Probe', 'probe/route', 'probe_route', '']) {
        assert.throws(() => endpoint.route(name, () => {}), TypeError, `路径名 ${JSON.stringify(name)} 不合规`)
    }
    assert.throws(() => endpoint.route('probe-bad', '不是函数'), TypeError, '处理函数要是函数')
    t.after(endpoint.route('probe-dupe', () => {}))
    assert.throws(() => endpoint.route('probe-dupe', () => {}), /已经挂过/, '同名不能挂两次')
    for (const scope of ['', 'MCP', 'probe/route', 'probe route']) {
        await assert.rejects(endpoint.open('work', { scope }), TypeError, `scope ${JSON.stringify(scope)} 不合规`)
    }
})

test('端点：挂上的路径不预读请求体，处理函数自己读完 8 MB', async (t) => {
    const { h } = await setup(t)
    const size = 8 * 1024 * 1024
    t.after(h.ctx.core.toolEndpoint.route('probe-relay', async (req, res) => {
        let read = 0
        for await (const chunk of req) read += chunk.length
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ read }))
    }))
    const endpoint = await h.ctx.core.toolEndpoint.open('work', { scope: 'probe-relay' })
    const response = await post(`${endpoint.url}/${endpoint.token}/bulk`, { body: Buffer.alloc(size, 97) })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { read: size }, '处理函数读到了整整 8 MB')
})

test('端点：guarded 的令牌调工具前先过 toolBefore，拦下就不执行；不带 guarded 的不过', async (t) => {
    const { h, executed } = await setup(t)
    // 测试会话的执行方是原生：工具真执行时，原生的工具前钩子也会调 toolBefore（executor 是 native）。
    // 这里只看端点自己过的那一遍（executor 是令牌带的 cli）。
    const inputs = []
    t.after(h.ctx.core.hooks.on('toolBefore', (input) => {
        if (input.executor !== 'cli') return {}
        inputs.push(input)
        return input.tool.name === 'probe_write' ? { deny: '测试拦下' } : {}
    }))
    const guarded = await h.ctx.core.toolEndpoint.open('hub', { guarded: 'cli' })

    const denied = await rpc(guarded, 'tools/call', { name: 'probe_write', arguments: {} })
    assert.deepEqual(denied.body.result, { content: [{ type: 'text', text: '测试拦下' }], isError: true }, '拦下时交回拒绝的理由')
    assert.deepEqual(executed, [], '拦下的工具没有执行')
    assert.deepEqual(inputs.at(-1), {
        sessionId: 'hub',
        executor: 'cli',
        tool: { id: '1', name: 'probe_write', kind: 'mcp', input: {}, mcp: { server: 'dsh', tool: 'probe_write' } },
        subagent: false,
    }, '检查拿到的是会话、执行方和这次要调的工具')

    const allowed = await rpc(guarded, 'tools/call', { name: 'probe_read', arguments: {} })
    assert.deepEqual(allowed.body.result, { content: [{ type: 'text', text: '读到了' }], isError: false }, '没被拦的照常执行')

    const plain = await h.ctx.core.toolEndpoint.open('hub')
    const before = inputs.length
    assert.equal((await rpc(plain, 'tools/call', { name: 'probe_write', arguments: {} })).body.result.isError, false)
    assert.deepEqual(executed, ['probe_read', 'probe_write'])
    assert.equal(inputs.length, before, '不带 guarded 的令牌一次都没过检查')
})

test('端点：给了 instructions 就交回它，不带的照旧交回默认的服务器说明', async (t) => {
    const { h } = await setup(t)
    const init = (endpoint, params) => rpc(endpoint, 'initialize', params)
    const custom = await h.ctx.core.toolEndpoint.open('hub', { instructions: '测试用的说明' })
    assert.equal((await init(custom, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).body.result.instructions, '测试用的说明')
    const plain = await h.ctx.core.toolEndpoint.open('hub')
    assert.match((await init(plain, {})).body.result.instructions, /工具搜索/, '默认的还是那份讲工具搜索的说明')
})
