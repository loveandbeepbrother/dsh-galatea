/** 额度准入集成回归：按 framework.test.mjs 装真实插件，只替换外部 Claude SDK query。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as Executor from '../index.js'
import { AgentSdkAdapter } from '../adapter.js'
import { fixture, bounded, teamAndWork, scenario } from '../../framework/test/quota-handover-harness.mjs'

test('Agent SDK：真实插件额度恢复被 team 拦下，交接/续唤醒/无失败副作用/恰好处理一次/新 outage 隔离', { timeout: 90_000 }, async t => {
    const { h, reports } = await fixture(t)
    const sdkEntry = join(h.root, 'development_fake-sdk.mjs')
    // 和 framework.test.mjs 一样：替换 SDK 对外边界，不替换插件/adapter/额度闸门。
    await bounded(writeFile(sdkEntry, `
export const sent = []
export async function* query({ prompt, options }) {
    for await (const message of prompt) {
        sent.push(message)
        const stamp = { user_message_uuids: [message.uuid] }
        yield { type: 'assistant', parent_tool_use_id: null, ...stamp,
            message: { content: [{ type: 'text', text: 'development_fake 已处理' }], usage: { input_tokens: 1, output_tokens: 1 } } }
        yield { type: 'result', subtype: 'success', is_error: false, result: 'development_fake 已处理', ...stamp,
            usage: { input_tokens: 1, output_tokens: 1 } }
        return
    }
}
`), '写入套件式假 SDK')
    const fiber = await bounded(h.ctx.plugin(Executor, { sdkEntry, auth: 'existing-login', defaultCwd: h.workDirectory, quota: { usageQuery: false, modelProbe: false } }), '装真实 agent-sdk 插件')
    h.defer('agent-sdk 插件', () => fiber.dispose())
    // 只读实际登记的适配器，不自行登记执行方或新建 QuotaGate。
    const adapter = h.ctx.llm.adapters.get('agent-sdk').adapter
    assert.ok(adapter instanceof AgentSdkAdapter)
    await bounded(adapter.deps.ready(), 'SDK 与真实存储就绪')
    await bounded(adapter.quota.load(), '插件自有额度闸门加载')
    h.defer('SDK 额度计时器', () => adapter.quota.stop())
    const sdk = await bounded(import(pathToFileURL(sdkEntry).href), '读取假 SDK 发送记录')
    const members = await teamAndWork(h, 'agent-sdk', 'agent-sdk', 'opus')
    assert.equal((await bounded(h.ctx.core.executors.executorOf(members.id), '确认真实 SDK 执行方')).id, 'agent-sdk')
    await scenario(t, h, reports, members, adapter.quota, 'agent-sdk', token => sdk.sent.filter(message => JSON.stringify(message.message.content).includes(token)).length)
})
