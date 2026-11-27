/** development_fake 对话与读取者；工具策略和报告出口均来自真实核心。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createTurnHooks } from '../agy/hooks.js'
import { makeHarness } from '../../framework/test/harness.mjs'

const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
const denied = name => `子代理不能调这个写工具（${name}），请让主会话自己做。`

async function setup(t) {
    const h = await makeHarness(t)
    const plugin = await h.pluginContext('development_fake-cli-subagent-tools')
    for (const [name, meta] of [
        ['sample_write', { effect: 'write' }],
        ['sample_other_write', { effect: 'write' }],
        ['sample_read', { effect: 'read' }],
        ['sample_allowed_write', { effect: 'write', subagent: true }],
    ]) plugin.core.tool(defineTool({ name, description: name, parameters: {}, output, execute: () => '样本' }), meta)
    const reports = []
    h.ctx.core.onReport(entry => { if (entry.kind === 'core/subagent-write-denied') reports.push(entry) })
    const subagentWriteDenied = new Set()
    let turn = 0
    const create = () => createTurnHooks({
        sessionId: 'sample-cli-parent', turn: `sample-turn-${++turn}`, cwd: h.root,
        reader: { snapshot: () => ({ conversationId: 'sample-main', activeTools: 0, segments: [] }) },
        drained: async () => {}, run: async () => ({}),
        failed: (event, detail) => h.ctx.core.hooks.failed(event, detail),
        subagentAllowed: name => h.ctx.core.subagentAllowed(name),
        subagentWriteDenied,
        report: (kind, detail) => h.ctx.core.report(kind, detail),
    })
    const call = (hooks, name, conversationId = 'sample-child') => hooks.handle('PreToolUse', {
        conversationId, stepIdx: 1,
        toolCall: { name: 'call_mcp_tool', args: JSON.stringify({ ServerName: 'dsh', ToolName: name, Args: {} }) },
    })
    return { hooks: create(), create, call, reports }
}

test('0475：CLI 子代理写工具被拒，告警跨轮不重报', async t => {
    const { hooks, create, call, reports } = await setup(t)
    const expected = { decision: 'deny', reason: denied('sample_write') }
    assert.deepEqual(await call(hooks, 'sample_write'), expected)
    assert.deepEqual(await call(hooks, 'sample_write'), expected)
    assert.equal(reports.length, 1)
    assert.equal(reports[0].sessionId, 'sample-child')
    assert.equal(reports[0].text, denied('sample_write'))
    assert.deepEqual(reports[0].data, { subject: 'sample_write', tool: 'sample_write' })
    assert.deepEqual(await call(create(), 'sample_write'), expected)
    assert.equal(reports.length, 1, '下一轮同一子代理不重复报')
    await call(hooks, 'sample_write', 'sample-another')
    await call(hooks, 'sample_other_write')
    assert.equal(reports.length, 3)
})

test('CLI 写工具限制不误挡主会话、获准的子代理及非 DSH 工具', async t => {
    const { hooks, call, reports } = await setup(t)
    const allow = { decision: 'allow' }
    assert.deepEqual(await call(hooks, 'sample_write', 'sample-main'), allow, '主会话照常写')
    for (const name of ['sample_read', 'sample_allowed_write', 'sample_upstream_write']) {
        assert.deepEqual(await call(hooks, name), allow, name)
    }
    for (const [name, args] of [
        ['write_file', { Path: 'sample.txt', Content: '样本' }],
        ['call_mcp_tool', { ServerName: 'chrome', ToolName: 'take_snapshot', Args: {} }],
    ]) {
        assert.deepEqual(await hooks.handle('PreToolUse', {
            conversationId: 'sample-child', stepIdx: 1,
            toolCall: { name, args: JSON.stringify(args) },
        }), allow, name)
    }
    assert.deepEqual(reports, [])
})
