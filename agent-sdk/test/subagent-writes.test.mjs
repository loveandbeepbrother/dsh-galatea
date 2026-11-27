/** development_fake SDK 只收启动选项；真实核心登记规则、执行方装配和 PreToolUse 均不替换。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as Executor from '../index.js'
import { SessionId, createUserMessage, makeHarness, waitFor } from '../../framework/test/harness.mjs'

const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
const denied = name => `子代理不能调这个写工具（${name}），请让主会话自己做。`

async function setup(t) {
    const h = await makeHarness(t)
    const key = `__development_fake_sdk_${Math.random().toString(36).slice(2)}`
    t.after(() => { delete globalThis[key] })
    const sdkEntry = join(h.root, 'development-fake-subagent-sdk.mjs')
    await writeFile(sdkEntry, `export async function* query({ prompt, options }) {
        for await (const message of prompt) {
            globalThis[${JSON.stringify(key)}] = options
            yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: '样本' }], usage: { input_tokens: 1, output_tokens: 1 } } }
            yield { type: 'result', subtype: 'success', is_error: false, result: '样本', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }
            return
        }
    }`)
    const plugin = await h.pluginContext('development_fake-subagent-tools')
    for (const [name, meta] of [
        ['sample_write', { effect: 'write' }],
        ['sample_other_write', { effect: 'write' }],
        ['sample_read', { effect: 'read' }],
        ['sample_allowed_write', { effect: 'write', subagent: true }],
    ]) plugin.core.tool(defineTool({ name, description: name, parameters: {}, output, execute: () => '样本' }), meta)
    const reports = []
    h.ctx.core.onReport(entry => { if (entry.kind === 'core/subagent-write-denied') reports.push(entry) })
    const executor = await h.ctx.plugin(Executor, { sdkEntry, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => executor.dispose())
    const handle = await h.ctx.agents.create({
        sessionId: SessionId('sample-sdk-parent'),
        meta: { cwd: h.root, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'agent-sdk', model: 'opus' },
        setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') },
    })
    t.after(() => handle.dispose())
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '样本' }], source: { kind: 'user' } }))
    await waitFor(() => globalThis[key] !== undefined, 'SDK 收到启动钩子')
    const before = globalThis[key].hooks.PreToolUse[0].hooks[0]
    const call = (name, agent = 'sample-sdk-child') => before({
        hook_event_name: 'PreToolUse', tool_name: `mcp__dsh__${name}`, tool_input: {},
        mcp_server: { name: 'dsh', source: 'dynamic' },
        ...(agent === null ? {} : { agent_id: agent }),
    })
    return { call, before, reports }
}

test('0475：SDK 子代理写工具被拒，告警只报首次', async t => {
    const { call, reports } = await setup(t)
    const expected = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denied('sample_write') } }
    assert.deepEqual(await call('sample_write'), expected)
    assert.deepEqual(await call('sample_write'), expected)
    assert.equal(reports.length, 1)
    assert.equal(reports[0].sessionId, 'sample-sdk-child')
    assert.equal(reports[0].text, denied('sample_write'))
    assert.deepEqual(reports[0].data, { subject: 'sample_write', tool: 'sample_write' })
    await call('sample_write', 'sample-sdk-another')
    await call('sample_other_write')
    assert.equal(reports.length, 3, '不同子代理、不同工具各报首次')
})

test('SDK 写工具限制不误挡主会话、获准的子代理及非 DSH 工具', async t => {
    const { call, before, reports } = await setup(t)
    assert.deepEqual(await call('sample_write', null), {}, '主会话照常写')
    for (const name of ['sample_read', 'sample_allowed_write', 'sample_upstream_write']) {
        assert.deepEqual(await call(name), {}, name)
    }
    assert.deepEqual(await before({
        hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'sample.txt', content: '样本' },
        agent_id: 'sample-sdk-child',
    }), {})
    assert.deepEqual(await before({
        hook_event_name: 'PreToolUse', tool_name: 'mcp__chrome__take_snapshot', tool_input: {},
        mcp_server: { name: 'chrome', source: 'user' },
        agent_id: 'sample-sdk-child',
    }), {})
    assert.deepEqual(reports, [])
})
