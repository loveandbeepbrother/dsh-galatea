/** 原生工具调用的翻译：上游 `exec` → `tool` / `result`。路径、编号都是编的。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import { cwdOf, resultOf, toolOf } from '../core/native-tools.js'

function call(name, args = {}) {
    return { name, arguments: args, callId: 'call-demo-1' }
}

test('原生工具翻译给钩子所需的类别、命令和路径', () => {
    const command = 'Get-ChildItem D:/示例'
    assert.deepEqual(toolOf(call('pwsh', { command })),
        { id: 'call-demo-1', name: 'pwsh', kind: 'shell', input: { command }, command })

    const file_path = 'D:/示例/资料/说明.txt'
    for (const [name, kind] of [['read_image', 'read'], ['write', 'write'], ['edit', 'edit']]) {
        const tool = toolOf(call(name, { file_path }))
        assert.equal(tool.kind, kind)
        assert.equal(tool.target, file_path)
    }

    const cwd = 'D:/示例/项目'
    assert.equal(toolOf(call('glob', { pattern: '**/*.mjs' }), { cwd }).target, `${cwd}/**/*.mjs`)
    assert.equal(toolOf(call('web_fetch', { url: 'https://example.test/a' })).kind, 'web')
    assert.equal(toolOf(call('subagent', { prompt: '去看一遍' })).kind, 'agent')
    assert.equal(toolOf(call('send_message')).kind, 'other', '给已有子代理发消息不算派活')
})

test('MCP 工具身份由核心的声明提供，认不出时保留原因', () => {
    const identity = name => {
        if (name === 'mcp__a__b') return { server: 'a', tool: 'b' }
        if (name === 'mcp__a__ambiguous') return { server: null, tool: null, unresolved: 'ambiguous', candidates: ['a', 'a__nested'] }
        return { server: null, tool: null, unresolved: 'undeclared' }
    }
    const known = toolOf(call('mcp__a__b'), { mcpIdentityOf: identity })
    assert.equal(known.kind, 'mcp')
    assert.deepEqual(known.mcp, { server: 'a', tool: 'b' })
    assert.deepEqual(toolOf(call('mcp__a__unknown'), { mcpIdentityOf: identity }).mcp, { server: null, tool: null, unresolved: 'undeclared' })
    assert.deepEqual(toolOf(call('mcp__a__ambiguous'), { mcpIdentityOf: identity }).mcp, {
        server: null, tool: null, unresolved: 'ambiguous', candidates: ['a', 'a__nested'],
    })
})

test('cwdOf：shell 用请求给出的 workdir，其他工具用会话目录', () => {
    const cwd = 'D:/示例/项目'
    const absolute = resolve(cwd, '..', '别处')
    assert.equal(cwdOf(call('pwsh', { workdir: '子目录' }), { cwd }), resolve(cwd, '子目录'))
    assert.equal(cwdOf(call('bash', { workdir: absolute }), { cwd }), absolute)
    assert.equal(cwdOf(call('pwsh'), { cwd }), cwd)
    assert.equal(cwdOf(call('read', { file_path: 'a.txt', workdir: '子目录' }), { cwd }), cwd)
})

test('工具结果保留文字输出，没有文字的失败保留错误原因', () => {
    const content = [{ type: 'text', text: '第一行' }, { type: 'image', data: {} }, { type: 'text', text: '第二行' }]
    assert.deepEqual(resultOf(call('read'), { isError: false, content }),
        { text: '第一行\n第二行', isError: false, pending: false })
    assert.deepEqual(resultOf(call('pwsh'), { isError: true, error: { message: '命令退出了' }, content: [] }),
        { text: '命令退出了', isError: true, pending: false })
})

test('派出子代理不算完成；派活失败或管理既有子代理不记 pending', () => {
    const success = { isError: false, value: 'sub-1', content: [] }
    assert.equal(resultOf(call('subagent'), success).pending, true)
    assert.equal(resultOf(call('subagent'), { isError: true }).pending, false)
    assert.equal(resultOf(call('send_message'), success).pending, false)
})
