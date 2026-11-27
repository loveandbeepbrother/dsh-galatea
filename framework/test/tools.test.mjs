/**
 * 核心：调用方与工具声明。原生的筛选走上游真实的工具解析（`when`、`agent.ctx.tools.restrict`），看模型请求里交了哪些工具。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { createUserMessage, makeHarness, waitFor } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

function probeTool(name) {
    return defineTool({ name, description: `测试用工具 ${name}`, parameters: {}, output, execute: () => 'ok' })
}

async function toolsInNextTurn(h, sessionId, agent) {
    const before = (await h.turnEnds(sessionId)).length
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '看看有哪些工具' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds(sessionId)).length === before + 1, `${sessionId} 这一轮`)
    return (h.adapter.requests.at(-1).tools ?? []).map(tool => tool.name)
}

test('调用方从 exec.agent 所在的会话现算：会话角色、子代理按父会话、外部调用方没登记的按只读、没有 Agent 的是程序', async (t) => {
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const main = await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: BY })
    await h.ctx.core.sessions.assign('ext-dev', 'external', { by: BY })

    assert.deepEqual(h.ctx.core.caller({ agent: main }), { kind: 'session', sessionId: 'main', role: 'hub' })
    const subagent = { session: { id: 'sub-1', header: { origin: 'subagent', parentSession: 'main' } } }
    assert.deepEqual(h.ctx.core.caller({ agent: subagent }), { kind: 'session', sessionId: 'main', role: 'hub', viaSubagent: { sessionId: 'sub-1' } }, '子代理按父会话算归属，并写明经过哪个子代理')
    const external = { session: { id: 'ext-dev', header: {} } }
    assert.deepEqual(h.ctx.core.caller({ agent: external }), { kind: 'external', name: 'ext-dev', readOnly: true })
    assert.equal(reports.filter(entry => entry.kind === 'core/unregistered-external').length, 1)
    const probe = await h.pluginContext('probe-caller')
    assert.deepEqual(probe.core.caller({}), { kind: 'program', plugin: 'probe-caller' }, '拿不到 Agent 时写明是哪个插件')
    // 角色变了，内存里的子代理跟着按父会话的新角色算。
    await h.ctx.core.sessions.setHub('other', { by: BY })
    assert.deepEqual(h.ctx.core.caller({ agent: subagent }), { kind: 'session', sessionId: 'main', role: null, viaSubagent: { sessionId: 'sub-1' } })
})

test('core.tool：allow 包成上游的 when，原生按真正的调用方筛；allow 抛错当不允许并报；插件卸下工具跟着撤', async (t) => {
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const hub = await h.createSession('hub')
    const work = await h.createSession('work')
    await h.ctx.core.sessions.setHub('hub', { by: BY })
    await h.ctx.core.sessions.assign('work', 'worker', { by: BY })
    const probe = await h.pluginContext('probe-tools')
    probe.core.tool(probeTool('probe_hub_only'), { effect: 'read', allow: caller => caller.role === 'hub' })
    probe.core.tool(probeTool('probe_broken_allow'), { allow: () => { throw new Error('坏了') } })
    probe.core.tool(probeTool('probe_everyone'), { effect: 'write', destructive: true, writesSegments: ['记忆目录'] })
    assert.throws(() => probe.core.tool(probeTool('probe_everyone'), {}), /已经经核心注册过/)
    assert.throws(() => probe.core.tool(probeTool('probe_bad_meta'), { effect: 'delete' }), /effect/)

    const hubTools = await toolsInNextTurn(h, 'hub', hub)
    assert.ok(hubTools.includes('probe_hub_only'))
    assert.ok(hubTools.includes('probe_everyone'))
    assert.ok(!hubTools.includes('probe_broken_allow'), 'allow 抛错当不允许')
    assert.ok(reports.some(entry => entry.kind === 'core/allow-threw' && entry.data.tool === 'probe_broken_allow'))
    const workTools = await toolsInNextTurn(h, 'work', work)
    assert.ok(!workTools.includes('probe_hub_only'), '项目会话看不到只给中枢的工具')
    assert.ok(workTools.includes('probe_everyone'))

    assert.deepEqual(h.ctx.core.toolMeta('probe_everyone'), { audience: 'all', effect: 'write', destructive: true, alwaysLoad: false, team: false, writesSegments: ['记忆目录'] })
    await probe.fiber.dispose()
    assert.ok(!(await toolsInNextTurn(h, 'hub', hub)).includes('probe_everyone'), '注册它的插件卸下，工具跟着撤')
})

test('上游工具：declareTool 的 allow 按 Agent 挡掉；登记、换中枢以后重新挡；未声明工具默认交给所有执行方', async (t) => {
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    // 充当上游的全局工具：不经核心注册。
    await h.ctx.plugin({ name: 'fake-upstream-tools', inject: ['tools'], apply(child) { child.tools.register(probeTool('send_message')) } })
    const a = await h.createSession('a')
    const b = await h.createSession('b')
    await h.ctx.core.sessions.setHub('a', { by: BY })
    assert.ok((await toolsInNextTurn(h, 'b', b)).includes('send_message'), '还没登记时照常')

    h.ctx.core.declareTool('send_message', { audience: 'native-only', allow: caller => caller.role === 'hub' })
    assert.ok(!(await toolsInNextTurn(h, 'b', b)).includes('send_message'), '登记以后已有的 Agent 也重新挡')
    assert.ok((await toolsInNextTurn(h, 'a', a)).includes('send_message'))

    await h.ctx.core.sessions.setHub('b', { by: BY })
    assert.ok((await toolsInNextTurn(h, 'b', b)).includes('send_message'), '换中枢以后重新挡')
    assert.ok(!(await toolsInNextTurn(h, 'a', a)).includes('send_message'))

    // 登记以后才注册的上游工具（热加载）：全局工具名变了时重挡。
    h.ctx.core.declareTool('late_tool', { allow: caller => caller.role === 'hub' })
    await h.ctx.plugin({ name: 'fake-late-upstream', inject: ['tools'], apply(child) { child.tools.register(probeTool('late_tool')) } })
    assert.ok(!(await toolsInNextTurn(h, 'a', a)).includes('late_tool'), 'Agent 建好以后才注册的上游工具也挡住')
    assert.ok((await toolsInNextTurn(h, 'b', b)).includes('late_tool'))

    assert.equal(h.ctx.core.toolMeta('send_message').audience, 'native-only')
    assert.deepEqual(h.ctx.core.toolMeta('nobody_declared'), { audience: 'all', effect: 'write', destructive: false, alwaysLoad: false, writesSegments: [] }, '没人声明的工具默认交给所有执行方、按写工具处理')
    // 不按工具名形状猜测声明：MCP 工具和资源包工具未声明时也采用通用默认值。
    assert.equal(h.ctx.core.toolMeta('mcp__browser__navigate_page').audience, 'all')
    assert.equal(h.ctx.core.toolMeta('list_mcp_resources').audience, 'all')
    // 核心替上游登记的共用工具：Goal、交付文档（常驻）、定时提醒（照默认延后加载）。
    assert.deepEqual([h.ctx.core.toolMeta('present').effect, h.ctx.core.toolMeta('present').alwaysLoad], ['write', true])
    assert.deepEqual([h.ctx.core.toolMeta('schedule_list').effect, h.ctx.core.toolMeta('schedule_list').alwaysLoad], ['read', false])
    assert.equal(h.ctx.core.toolMeta('schedule_create').alwaysLoad, false)
    assert.equal(h.ctx.core.toolMeta('present').audience, 'all')
    assert.equal(reports.filter(entry => entry.kind === 'core/undeclared-tool').length, 0, '核心工具元数据查询不报；由端点列工具时报告')
})

test('工具声明：完全同名优先于通配，长前缀通配优先于短前缀', async (t) => {
    const h = await makeHarness(t, { coreConfig: { toolDeclarations: {
        'mcp__*': { audience: 'all', effect: 'read' },
        'mcp__demo__*': { audience: 'native-only', effect: 'write' },
        'mcp__demo__click': { audience: 'all', effect: 'read' },
    } } })
    assert.equal(h.ctx.core.toolMeta('mcp__other__list').effect, 'read', '短前缀通配匹配')
    assert.equal(h.ctx.core.toolMeta('mcp__demo__scroll').audience, 'native-only', '长前缀通配优先')
    assert.equal(h.ctx.core.toolMeta('mcp__demo__click').audience, 'all', '完全同名声明优先于通配')
    // 通配声明的 allow 也按 Agent 挡掉原生会话里的上游工具。
    await h.ctx.plugin({ name: 'fake-wild-upstream', inject: ['tools'], apply(child) { child.tools.register(probeTool('mcp__demo__probe')) } })
    const a = await h.createSession('a')
    const b = await h.createSession('b')
    await h.ctx.core.sessions.setHub('a', { by: BY })
    h.ctx.core.declareTool('mcp__demo__*', { allow: caller => caller.role === 'hub' })
    assert.ok(!(await toolsInNextTurn(h, 'b', b)).includes('mcp__demo__probe'), '通配声明的 allow 挡住不是中枢的')
    assert.ok((await toolsInNextTurn(h, 'a', a)).includes('mcp__demo__probe'))
    assert.throws(() => h.ctx.core.declareTool('mcp__bad*name', {}), /结尾/)
    assert.throws(() => h.ctx.core.declareTool('mcp__bad**', {}), /一个 \*/)
})

test('MCP 身份按通配声明识别，重叠声明交回歧义', async (t) => {
    const h = await makeHarness(t, { coreConfig: { toolDeclarations: {
        'mcp__chrome__prod__*': { mcpServer: 'chrome__prod' },
        'mcp__chrome__*': { mcpServer: 'chrome' },
    } } })
    assert.deepEqual(h.ctx.core.mcpIdentityOf('mcp__chrome__prod__click'), {
        server: null, tool: null, unresolved: 'ambiguous', candidates: ['chrome', 'chrome__prod'],
    })
    assert.deepEqual(h.ctx.core.mcpIdentityOf('mcp__chrome__click'), { server: 'chrome', tool: 'click' })
    assert.deepEqual(h.ctx.core.mcpIdentityOf('mcp__other__x'), { server: null, tool: null, unresolved: 'undeclared' })
    assert.deepEqual(h.ctx.core.mcpServers(), ['chrome', 'chrome__prod'])
    assert.equal(h.ctx.core.mcpIdentityOf('plain__tool'), null)
    assert.equal(h.ctx.core.mcpIdentityOf(3), null)
    assert.deepEqual(h.ctx.core.mcpIdentityOf('mcp__chrome__'), { server: null, tool: null, unresolved: 'undeclared' })
    assert.deepEqual(h.ctx.core.mcpIdentityOf('mcp__chrome__admin_reset_0276a5ac8cc4'), {
        server: 'chrome', tool: 'admin_reset_0276a5ac8cc4',
    }, '公开名里的替换、截断和哈希不会反解成原名')
    assert.throws(() => h.ctx.core.declareTool('mcp__chrome__x', { mcpServer: 'chrome' }), TypeError)
    assert.throws(() => h.ctx.core.declareTool('mcp__a__*', { mcpServer: 'b' }), TypeError)
    assert.throws(() => h.ctx.core.declareTool('mcp__a__*', { mcpServer: 'a b' }), TypeError)
    assert.throws(() => h.ctx.core.declareTool('mcp__a__*', { mcpServer: 42 }), TypeError)
    assert.equal(Object.isFrozen(h.ctx.core.toolMeta('mcp__chrome__*')), true)
    assert.equal(h.ctx.core.toolMeta('mcp__chrome__*').mcpServer, 'chrome')
})

test('不认识框架的插件注册的工具，由 profile 在核心的 toolDeclarations 里声明（比如语音包的 tts_service_*）', async (t) => {
    const h = await makeHarness(t, { coreConfig: { toolDeclarations: { tts_service_say: { effect: 'write', alwaysLoad: true }, tts_service_voices: { effect: 'read' } } } })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    assert.deepEqual([h.ctx.core.toolMeta('tts_service_say').effect, h.ctx.core.toolMeta('tts_service_say').alwaysLoad], ['write', true])
    assert.equal(h.ctx.core.toolMeta('tts_service_voices').alwaysLoad, false, '没写就是默认的延后加载')
    assert.equal(h.ctx.core.toolMeta('tts_service_voices').effect, 'read')
    assert.equal(reports.filter(entry => entry.kind === 'core/undeclared-tool').length, 0)
})
