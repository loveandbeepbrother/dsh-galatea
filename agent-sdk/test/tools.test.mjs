/** 执行方无关的工具翻译：Claude Code 的钩子输入 → `tool` / `result`。路径、编号都是编的。 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { resultOf, serverSegmentOf, toolOf } from '../tools.js'
import { toolOf as nativeToolOf } from '../../framework/core/native-tools.js'

/** 假的 PreToolUse 输入。 */
function hook(name, input = {}, extra = {}) {
    return { tool_name: name, tool_input: input, tool_use_id: 'tu-demo-1', cwd: 'D:/demo', ...extra }
}

test('MCP 工具优先使用逐调用服务器来源，只有动态 dsh 是产品端点', () => {
    const options = { mcpIdentityOf: name => name === 'mcp__chrome__read' ? { server: 'chrome', tool: 'read' } : null }
    const provenance = (name, source, toolName) => hook(toolName, {}, { mcp_server: { name, source } })
    assert.deepEqual(toolOf(provenance('dsh', 'dynamic', 'mcp__dsh__some_tool'), options).mcp,
        { server: 'dsh', tool: 'some_tool', endpoint: 'dsh' })
    assert.deepEqual(toolOf(provenance('dsh', 'dynamic', 'mcp__dsh__mcp__chrome__read'), options).mcp,
        { server: 'chrome', tool: 'read', endpoint: 'dsh' })
    assert.deepEqual(toolOf(provenance('dsh', 'dynamic', 'mcp__dsh__mcp__unknown__x'), options).mcp,
        { server: null, tool: null, unresolved: 'undeclared' })
    assert.deepEqual(toolOf(provenance('dsh', 'user', 'mcp__dsh__some_tool'), options).mcp,
        { server: 'dsh', tool: 'some_tool' })
    for (const server of ['dsh__chrome', 'dsh..chrome']) {
        assert.deepEqual(toolOf(provenance(server, 'user', 'mcp__dsh__chrome__click'), options).mcp,
            { server, tool: 'click' })
    }
    assert.deepEqual(toolOf(provenance('chrome', 'dynamic', 'mcp__other__x'), options).mcp,
        { server: null, tool: null, unresolved: 'ambiguous', candidates: ['chrome'] })
    assert.equal(toolOf(hook('plain__tool', {}), options).kind, 'other')
})

test('服务器段照 Claude Code 的规则规范化：claude.ai 连接器并掉连续下划线、去掉首尾', () => {
    assert.equal(serverSegmentOf('dsh..chrome'), 'dsh__chrome')
    assert.equal(serverSegmentOf('demo-server_1'), 'demo-server_1')
    assert.equal(serverSegmentOf('claude.ai Foo__Bar'), 'claude_ai_Foo_Bar')
    assert.equal(serverSegmentOf('claude.ai  Demo Docs '), 'claude_ai_Demo_Docs')
    assert.deepEqual(toolOf(hook('mcp__claude_ai_Foo_Bar__read', {}, { mcp_server: { name: 'claude.ai Foo__Bar', source: 'claudeai' } })).mcp,
        { server: 'claude.ai Foo__Bar', tool: 'read' })
})

test('工具结果：字符串、文字块、带 content 的对象、Bash 的 stdout和stderr 四种形状', () => {
    assert.deepEqual(resultOf({ tool_name: 'Bash', tool_response: 'done\n' }), { text: 'done\n', isError: false, pending: false })
    assert.deepEqual(resultOf({ tool_name: 'Read', tool_response: [{ type: 'text', text: '第一行' }, { type: 'image', source: {} }, { type: 'text', text: '第二行' }] }),
        { text: '第一行\n第二行', isError: false, pending: false })
    assert.deepEqual(resultOf({ tool_name: 'Read', tool_response: { content: [{ type: 'text', text: 'a' }, { type: 'tool_use', id: 'x' }, { type: 'text', text: 'b' }] } }),
        { text: 'a\nb', isError: false, pending: false })
    assert.deepEqual(resultOf({ tool_name: 'Bash', tool_response: { stdout: 'out', stderr: 'err' } }), { text: 'out\nerr', isError: false, pending: false })
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: { stdout: 'out', stderr: '' } }).text, 'out')
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: { stdout: '', stderr: 'err' } }).text, 'err')
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: { stdout: '', stderr: '' } }).text, '')

    // 其余形状：没有文字。
    assert.equal(resultOf({ tool_name: 'Read' }).text, '')
    assert.equal(resultOf({ tool_name: 'Read', tool_response: null }).text, '')
    assert.equal(resultOf({ tool_name: 'Read', tool_response: 7 }).text, '')
    assert.equal(resultOf({ tool_name: 'Read', tool_response: { file: { path: 'D:/demo/a.txt' } } }).text, '')
    assert.equal(resultOf({ tool_name: 'Read', tool_response: [{ type: 'image', source: {} }] }).text, '')
})

test('工具结果是不是错的：两种字段名都认', () => {
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: { is_error: true, stdout: '' } }).isError, true)
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: { isError: true } }).isError, true)
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: { is_error: false, isError: false } }).isError, false)
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: { is_error: 'true' } }).isError, false, '只认真正的 true')
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: '出错了' }).isError, false)
    assert.equal(resultOf({ tool_name: 'Bash' }).isError, false)
})

test('子代理还在后台跑时 pending 为真：只有 Agent、Task 并且状态不是 completed', () => {
    assert.equal(resultOf({ tool_name: 'Agent', tool_response: { status: 'running' } }).pending, true)
    assert.equal(resultOf({ tool_name: 'Agent' }).pending, true)
    assert.equal(resultOf({ tool_name: 'Task', tool_response: { status: 'started' } }).pending, true)
    assert.equal(resultOf({ tool_name: 'Agent', tool_response: { status: 'completed', content: [{ type: 'text', text: '做完了' }] } }).pending, false)
    assert.equal(resultOf({ tool_name: 'Task', tool_response: { status: 'completed' } }).pending, false)
    assert.equal(resultOf({ tool_name: 'Bash', tool_response: { status: 'running' } }).pending, false)
    assert.equal(resultOf({ tool_name: 'Read', tool_response: { status: 'completed' } }).pending, false)
    assert.equal(resultOf({}).pending, false)
})

test('同一组搜索输入：Agent SDK 和原生的 Glob、Grep target 逐字相同', () => {
    const cases = [
        { tool_input: { path: '/a/b', pattern: '*.js' }, cwd: '/ignored' },
        { tool_input: { path: 'relative/dir', pattern: 'src/**/*.js' }, cwd: 'D:/demo' },
        { tool_input: { pattern: '*.js' }, cwd: 'D:/demo/' },
        { tool_input: { pattern: '*.js' } },
        { tool_input: { path: 'D:\\a\\b\\/\\//', pattern: '*.js' } },
        { tool_input: { path: 'D:/demo/', pattern: '' } },
        { tool_input: { path: 'D:/demo\\', pattern: 42 } },
        { tool_input: { path: 42, pattern: '*.js' }, cwd: 'D:/fallback' },
        { tool_input: { path: '', pattern: '*.js' }, cwd: 'D:/ignored' },
    ]
    for (const [sdkName, nativeName] of [['Glob', 'glob'], ['Grep', 'grep']]) {
        for (const { tool_input, cwd } of cases) {
            const sdk = toolOf({ tool_name: sdkName, tool_input, cwd })
            const native = nativeToolOf({ name: nativeName, arguments: tool_input }, { cwd })
            assert.equal(sdk.target, native.target, `${sdkName}：${JSON.stringify({ tool_input, cwd })}`)
            assert.equal('target' in sdk, 'target' in native, '没有基础路径时两边都不写 target')
        }
    }
})
