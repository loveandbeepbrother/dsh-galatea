/**
 * CLI 执行方：agy 的工具调用翻成统一的工具，以及执行方自己拒的几样。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { agyTool } from '../agy/tools.js'

test('agyTool：读、写、改带 target，命令带 command，MCP 带 mcp，不认识的归 other，名字不对交回 null', () => {
    const read = agyTool('read_file', JSON.stringify({ Path: 'D:\\demo\\work\\a.txt', EndLine: 20 }))
    assert.equal(read.kind, 'read')
    assert.equal(read.target, 'D:\\demo\\work\\a.txt')
    assert.equal(read.known, true)
    assert.deepEqual(read.input, { Path: 'D:\\demo\\work\\a.txt', EndLine: 20 })

    assert.equal(agyTool('write_file', { Path: 'D:\\demo\\work\\b.txt', Content: 'demo' }).target, 'D:\\demo\\work\\b.txt')
    assert.equal(agyTool('edit_file', { Path: 'D:\\demo\\work\\c.txt', Target: 'demo', Replacement: 'demo' }).target, 'D:\\demo\\work\\c.txt')
    assert.equal(agyTool('read_file', { Path: 'work\\a.txt' }).target, 'work\\a.txt', '相对路径原样放进 target，不规范化')
    assert.equal('target' in agyTool('read_file', { Path: '' }), false, 'Path 不是非空字符串时不放 target')

    const command = agyTool('run_command', { CommandLine: 'echo demo' })
    assert.equal(command.kind, 'shell')
    assert.equal(command.command, 'echo demo')

    const mcp = agyTool('call_mcp_tool', { ServerName: 'demo', ToolName: 'read' })
    assert.equal(mcp.kind, 'mcp')
    assert.deepEqual(mcp.mcp, { server: 'demo', tool: 'read' })
    assert.equal('mcp' in agyTool('call_mcp_tool', { ToolName: 'read' }), false, '缺 ServerName 时没有 mcp')

    const unknown = agyTool('launch_rocket', {})
    assert.equal(unknown.kind, 'other')
    assert.equal(unknown.known, false)

    assert.equal(agyTool('read_file', {}, { id: 'call-1' }).id, 'call-1')
    assert.equal(agyTool('read_file', {}).id, null)
    assert.equal(agyTool('', {}), null)
    assert.equal(agyTool(undefined, {}), null)
})
