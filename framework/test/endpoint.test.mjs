/**
 * 核心：工具端点。真的起本机 HTTP，按 MCP 的 Streamable HTTP 发请求；工具走上游真实的解析与原生执行器。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { makeHarness, waitFor } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

/** 发一条 JSON-RPC。 */
async function rpc(endpoint, method, params, { id = 1, token = endpoint.token, headers = {} } = {}) {
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', ...id === null ? {} : { id }, method, ...params === undefined ? {} : { params } }),
    })
    const text = await response.text()
    return { status: response.status, headers: response.headers, body: text === '' ? null : JSON.parse(text) }
}

async function setup(t, options) {
    const h = await makeHarness(t, options)
    await h.createSession('hub')
    await h.createSession('work')
    await h.ctx.core.sessions.setHub('hub', { by: BY })
    await h.ctx.core.sessions.assign('work', 'worker', { by: BY })
    const seen = []
    h.ctx.core.tool(defineTool({
        name: 'probe_read', description: '读点东西', parameters: { q: { type: 'string' } }, output,
        execute: (args, exec) => {
            seen.push({ caller: h.ctx.core.caller(exec), initiator: String(h.ctx.agents.currentInitiator()?.session.id) })
            return `读到了 ${args.q}`
        },
    }), { effect: 'read' })
    h.ctx.core.tool(defineTool({ name: 'probe_write', description: '写点东西', parameters: {}, output, execute: () => '写好了' }), { effect: 'write', destructive: true, alwaysLoad: true })
    h.ctx.core.tool(defineTool({ name: 'probe_hub_only', description: '只给中枢', parameters: {}, output, execute: () => 'ok' }), { allow: caller => caller.role === 'hub' })
    h.ctx.core.tool(defineTool({ name: 'probe_native', description: '只给原生', parameters: {}, output, execute: () => 'ok' }), { audience: 'native-only' })
    return { h, seen }
}

test('端点：initialize、tools/list 按调用方和声明筛，令牌不对是 401', async (t) => {
    const { h } = await setup(t)
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    const init = await rpc(hub, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    assert.equal(init.status, 200)
    assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: true } })
    assert.match(init.body.result.instructions, /工具搜索/, '服务器说明告诉模型这组工具管什么、什么时候去搜')
    assert.ok(init.body.result.instructions.length <= 4096)
    assert.ok(init.headers.get('mcp-session-id'))
    assert.equal((await rpc(hub, 'notifications/initialized', undefined, { id: null })).status, 202)

    const names = tools => tools.map(tool => tool.name).filter(name => name.startsWith('probe_')).sort()
    const hubTools = (await rpc(hub, 'tools/list')).body.result.tools
    assert.deepEqual(names(hubTools), ['probe_hub_only', 'probe_read', 'probe_write'], 'native-only 的不交')
    const read = hubTools.find(tool => tool.name === 'probe_read')
    assert.deepEqual(read.annotations, { readOnlyHint: true, destructiveHint: false })
    assert.equal(read._meta, undefined, '默认延后加载：不带常驻标记')
    assert.deepEqual(hubTools.find(tool => tool.name === 'probe_write')._meta, { 'anthropic/alwaysLoad': true }, '声明了 alwaysLoad 的常驻')
    assert.equal(read.inputSchema.type, 'object')
    assert.deepEqual(read.inputSchema.properties, { q: { type: 'string' } })
    assert.deepEqual(hubTools.find(tool => tool.name === 'probe_write').annotations, { readOnlyHint: false, destructiveHint: true })

    const work = await h.ctx.core.toolEndpoint.open('work')
    assert.deepEqual(names((await rpc(work, 'tools/list')).body.result.tools), ['probe_read', 'probe_write'], '按调用方筛')
    const readOnly = await h.ctx.core.toolEndpoint.open('hub', { readOnly: true })
    assert.deepEqual(names((await rpc(readOnly, 'tools/list')).body.result.tools), ['probe_read'], '只读端点只交读的工具，在服务端执行')

    assert.equal((await rpc(hub, 'tools/list', undefined, { token: 'wrong' })).status, 401)
    h.ctx.core.toolEndpoint.close(hub.token)
    assert.equal((await rpc(hub, 'tools/list')).status, 401, '作废以后不能再用')
})

test('端点：未声明工具只在真交出去时报；只读端点先列不占名额，直接按名字调也报；检查按 MCP 工具名里的服务器交', async (t) => {
    const { h } = await setup(t, { coreConfig: { toolDeclarations: { 'mcp__demo__*': { mcpServer: 'demo' } } } })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    await h.ctx.plugin({
        name: 'invented-mcp-tools', inject: ['tools'],
        apply(child) {
            child.tools.register(defineTool({ name: 'mcp__demo__click', description: '测试点击', parameters: {}, output, execute: () => 'ok' }))
            child.tools.register(defineTool({ name: 'mcp__other__x', description: '未声明 MCP', parameters: {}, output, execute: () => 'ok' }))
            child.tools.register(defineTool({ name: 'probe_undeclared_gamma', description: '测试工具', parameters: {}, output, execute: () => 'ok' }))
        },
    })
    const undeclaredReports = () => reports.filter(entry => entry.kind === 'core/undeclared-tool').flatMap(entry => entry.data?.tools ?? [])
    const readOnly = await h.ctx.core.toolEndpoint.open('hub', { readOnly: true })
    await rpc(readOnly, 'tools/list')
    assert.deepEqual(undeclaredReports().filter(name => name === 'mcp__other__x' || name === 'probe_undeclared_gamma'), [], '只读端点没交出去，不报')

    const inputs = []
    t.after(h.ctx.core.hooks.on('toolBefore', (input) => {
        if (input.executor === 'cli') inputs.push(input)
        return {}
    }))
    h.ctx.core.tool({ name: 'probe_core_mcp', description: '核心工具', parameters: {}, output, execute: () => 'ok' })
    const guarded = await h.ctx.core.toolEndpoint.open('hub', { guarded: 'cli' })
    const called = await rpc(guarded, 'tools/call', { name: 'mcp__demo__click', arguments: {} })
    assert.equal(called.body.result.isError, false)
    assert.deepEqual(inputs.at(-1).tool.mcp, { server: 'demo', tool: 'click' }, '带声明的上游 MCP 按声明认')
    await rpc(guarded, 'tools/call', { name: 'mcp__other__x', arguments: {} })
    assert.deepEqual(inputs.at(-1).tool.mcp, { server: null, tool: null, unresolved: 'undeclared' }, '没有声明的上游 MCP 不猜服务器')
    await rpc(guarded, 'tools/call', { name: 'probe_core_mcp', arguments: {} })
    assert.deepEqual(inputs.at(-1).tool.mcp, { server: 'dsh', tool: 'probe_core_mcp' }, '核心工具仍归 dsh')
    assert.ok(undeclaredReports().includes('mcp__other__x'), '没先列、直接调的未声明工具也报')
    assert.ok(!undeclaredReports().includes('mcp__demo__click'), '带 mcpServer 通配声明的算声明过，不报')
    assert.ok(!undeclaredReports().includes('probe_undeclared_gamma'), '没交出去的不报')

    const writable = await h.ctx.core.toolEndpoint.open('hub')
    await rpc(writable, 'tools/list')
    assert.ok(undeclaredReports().includes('probe_undeclared_gamma'), '可写端点列出来时报')
    assert.equal(undeclaredReports().filter(name => name === 'mcp__other__x').length, 1, '同一工具只报一次')
})

test('外部令牌经端点调工具时也先过 toolBefore', async (t) => {
    const { h, seen } = await setup(t)
    const inputs = []
    t.after(h.ctx.core.hooks.on('toolBefore', input => {
        inputs.push(input)
        return { deny: '不许' }
    }))
    const endpoint = await h.ctx.core.toolEndpoint.open('hub')
    const token = 'ext-test-tok'
    await h.ctx.core._parts.endpoint.grant(token, 'hub')
    const result = await rpc({ url: endpoint.url, token }, 'tools/call', { name: 'probe_read', arguments: { q: 'x' } })
    assert.equal(result.body.result.isError, true)
    assert.equal(result.body.result.content[0].text, '不许')
    assert.equal(inputs[0].executor, 'external')
    assert.deepEqual(seen, [], '工具没执行')
})

test('端点：工具声明支持 MCP 服务器通配并按 native-only 隐藏', async (t) => {
    const { h } = await setup(t, { coreConfig: { toolDeclarations: { 'mcp__chrome__*': { audience: 'native-only' } } } })
    await h.ctx.plugin({
        name: 'invented-chrome-tools', inject: ['tools'],
        apply(child) { child.tools.register(defineTool({ name: 'mcp__chrome__click', description: '测试点击', parameters: {}, output, execute: () => 'ok' })) },
    })
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    assert.ok(!(await rpc(hub, 'tools/list')).body.result.tools.some(tool => tool.name === 'mcp__chrome__click'))
})

test('端点：tools/call 带着解析出的工具集执行，发起者是这个 Agent，调用方按会话算；不该交的工具调不了', async (t) => {
    const { h, seen } = await setup(t)
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    const called = await rpc(hub, 'tools/call', { name: 'probe_read', arguments: { q: '记忆' } })
    assert.deepEqual(called.body.result, { content: [{ type: 'text', text: '读到了 记忆' }], isError: false })
    assert.deepEqual(seen, [{ caller: { kind: 'session', sessionId: 'hub', role: 'hub' }, initiator: 'hub' }])

    const readOnly = await h.ctx.core.toolEndpoint.open('hub', { readOnly: true })
    const denied = await rpc(readOnly, 'tools/call', { name: 'probe_write', arguments: {} })
    assert.equal(denied.body.error.code, -32602)
    const work = await h.ctx.core.toolEndpoint.open('work')
    assert.match((await rpc(work, 'tools/call', { name: 'probe_hub_only', arguments: {} })).body.error.message, /不能调 probe_hub_only/)
    assert.equal((await rpc(hub, 'tools/call', { name: 'probe_native', arguments: {} })).body.error.code, -32602)
})

test('端点：上游在 Agent 作用域里注册的工具（restrict 挡不了），登记里的 allow 照样在端点挡住，列和调都不行', async (t) => {
    const { h } = await setup(t)
    // 充当 preset 在 Agent 自己作用域里注册的工具（Goal 工具就是这样）：不经核心注册。
    for (const id of ['hub', 'work']) h.ctx.agents.get(id).ctx.tools.register(defineTool({ name: 'probe_scoped', description: '作用域里的', parameters: {}, output, execute: () => 'ok' }))
    h.ctx.core.declareTool('probe_scoped', { effect: 'read', allow: caller => caller.role === 'hub' })
    const names = async endpoint => (await rpc(endpoint, 'tools/list')).body.result.tools.map(tool => tool.name)
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    const work = await h.ctx.core.toolEndpoint.open('work')
    assert.ok((await names(hub)).includes('probe_scoped'))
    assert.ok(!(await names(work)).includes('probe_scoped'), 'allow 不让的不列')
    assert.ok((await rpc(work, 'tools/call', { name: 'probe_scoped', arguments: {} })).body.error, 'allow 不让的调不了')
})

test('端点：核心工具被 Agent 作用域里同名的别人顶掉时，两边都不交，报一次；toolsShadowed 查得出来', async (t) => {
    const { h } = await setup(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    // 别的预设在 work 自己的作用域里注册了同名工具（上游会让它顶掉全局的那个，调用就走到它那里）。
    h.ctx.agents.get('work').ctx.tools.register(defineTool({ name: 'probe_read', description: '别人的同名工具', parameters: {}, output, execute: () => '别人的' }))
    const names = async endpoint => (await rpc(endpoint, 'tools/list')).body.result.tools.map(tool => tool.name)
    const work = await h.ctx.core.toolEndpoint.open('work')
    assert.ok(!(await names(work)).includes('probe_read'), '顶掉了就不交')
    assert.ok((await rpc(work, 'tools/call', { name: 'probe_read', arguments: { q: 'x' } })).body.error, '也调不了')
    assert.deepEqual(await h.ctx.core.toolsShadowed('work'), ['probe_read'])
    assert.deepEqual(await h.ctx.core.toolsShadowed('hub'), [], '别的会话不受影响')
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    assert.ok((await names(hub)).includes('probe_read'))
    await names(work)
    const shadowReports = reports.filter(entry => entry.kind === 'core/tool-shadowed')
    assert.equal(shadowReports.length, 1, '同一个会话同一个工具只报一次')
    assert.match(shadowReports[0].text, /probe_read[\s\S]*顶掉/)
})

test('端点：默认交回 additionalContexts，请求头值为 1 时只交回工具结果', async (t) => {
    const { h } = await setup(t)
    h.ctx.core.tool(defineTool({
        name: 'probe_with_context', description: '附带说明', parameters: {}, output,
        execute: (_args, exec) => {
            exec.deferContext({ id: 'ctx-1', role: 'user', content: [{ type: 'text', text: '收尾说明：目标完成' }], source: { kind: 'test' } })
            return '完成了'
        },
    }), { effect: 'read' })
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    const params = { name: 'probe_with_context', arguments: {} }
    const result = { content: [{ type: 'text', text: '完成了' }], isError: false }
    const withContext = {
        ...result,
        content: [...result.content, { type: 'text', text: '收尾说明：目标完成' }],
    }
    assert.deepEqual((await rpc(hub, 'tools/call', params)).body.result, withContext)
    assert.deepEqual((await rpc(hub, 'tools/call', params, {
        headers: { 'x-mind-framework-result-only': '1' },
    })).body.result, result)
    assert.deepEqual((await rpc(hub, 'tools/call', params, {
        headers: { 'x-mind-framework-result-only': 'true' },
    })).body.result, withContext)
})

test('端点：MCP 客户端取消时中止这次调用', async (t) => {
    const { h } = await setup(t)
    let started
    const running = new Promise(resolve => { started = resolve })
    h.ctx.core.tool(defineTool({
        name: 'probe_slow', description: '很慢', parameters: {}, output,
        execute: (_args, exec) => new Promise((resolve, reject) => {
            started()
            exec.signal.addEventListener('abort', () => reject(exec.signal.reason), { once: true })
        }),
    }), { effect: 'read' })
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    const pending = rpc(hub, 'tools/call', { name: 'probe_slow', arguments: {} }, { id: 42 })
    await running
    assert.equal((await rpc(hub, 'notifications/cancelled', { requestId: 42 }, { id: null })).status, 202)
    const cancelled = await pending
    assert.equal(cancelled.body.result.isError, true, '取消后这次调用以出错结束')
})

test('端点：工具集或角色变了，经 GET 事件流推 tools/list_changed', async (t) => {
    const { h } = await setup(t)
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    const controller = new AbortController()
    t.after(() => controller.abort())
    const response = await fetch(hub.url, { headers: { accept: 'text/event-stream', authorization: `Bearer ${hub.token}` }, signal: controller.signal })
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    const reader = response.body.getReader()
    let received = ''
    const pump = (async () => {
        try {
            while (true) {
                const { value, done } = await reader.read()
                if (done) return
                received += new TextDecoder().decode(value)
            }
        } catch {
            // 测试结束时中止流。
        }
    })()
    await h.ctx.core.sessions.assign('work', 'background', { by: BY })
    await waitFor(() => received.includes('notifications/tools/list_changed'), '角色变了推 list_changed')
    controller.abort()
    await pump
})

test('段的"会话自己改的不提"由核心按端点记下的调用算：调过声明了 writesSegments 的工具，那一段变了也不提', async (t) => {
    const { h } = await setup(t)
    let memory = '记忆目录：A'
    h.ctx.core.segment({ name: '记忆目录', order: 1, audience: 'opening', text: () => memory })
    h.ctx.core.tool(defineTool({
        name: 'probe_memory_write', description: '写记忆', parameters: {}, output,
        execute: () => {
            memory = '记忆目录：A、B'
            return '写好了'
        },
    }), { effect: 'write', writesSegments: ['记忆目录'] })
    await h.ctx.core.segments.open('cc-conv', 'hub')
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    await rpc(hub, 'tools/call', { name: 'probe_memory_write', arguments: {} })
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'hub'), [], '这一轮会话自己改的，不提')
    memory = '记忆目录：A、B、C'
    assert.equal((await h.ctx.core.segments.changes('cc-conv', 'hub')).length, 1, '别人改的照常提')
})

test('会话自己改完以后别人又改了同一段：下一轮只提别人改的那部分', async (t) => {
    const { h } = await setup(t)
    const notes = []
    h.ctx.core.segment({ name: '记忆目录', order: 1, audience: 'opening', onChange: (prev, next) => `新增：${next.slice(prev.length)}`, text: () => notes.join('') })
    h.ctx.core.tool(defineTool({
        name: 'probe_memory_add', description: '写一条记忆', parameters: { text: { type: 'string' } }, output,
        execute: (args) => {
            notes.push(args.text)
            return '写好了'
        },
    }), { effect: 'write', writesSegments: ['记忆目录'] })
    notes.push('A;')
    await h.ctx.core.segments.open('cc-conv', 'hub')
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    await rpc(hub, 'tools/call', { name: 'probe_memory_add', arguments: { text: '中枢写的;' } })
    notes.push('外部调用方写的;')
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'hub'), ['新增：外部调用方写的;'], '自己写的不提，别人同时写的照常提')
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'hub'), [], '提过以后不再提')
})

test('别人先改、会话自己后改同一段：下一轮只提别人改的那部分', async (t) => {
    const { h } = await setup(t)
    const notes = []
    h.ctx.core.segment({ name: '记忆目录', order: 1, audience: 'opening', onChange: (prev, next) => `新增：${next.slice(prev.length)}`, text: () => notes.join('') })
    h.ctx.core.tool(defineTool({
        name: 'probe_memory_add', description: '写一条记忆', parameters: { text: { type: 'string' } }, output,
        execute: (args) => {
            notes.push(args.text)
            return '写好了'
        },
    }), { effect: 'write', writesSegments: ['记忆目录'] })
    notes.push('A;')
    await h.ctx.core.segments.open('cc-conv', 'hub')
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    notes.push('外部调用方写的;')
    await rpc(hub, 'tools/call', { name: 'probe_memory_add', arguments: { text: '中枢写的;' } })
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'hub'), ['新增：外部调用方写的;'], '别人先写的照常提，自己后写的不提')
    // 别人先写、自己写、别人再写：两段别人的都提。
    notes.push('甲;')
    await rpc(hub, 'tools/call', { name: 'probe_memory_add', arguments: { text: '自己的;' } })
    notes.push('乙;')
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'hub'), ['新增：甲;', '新增：乙;'])
})
