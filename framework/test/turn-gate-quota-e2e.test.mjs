/** 额度准入集成回归：原生真实额度能力；假模型不联网。 */
import test from 'node:test'
import { fixture, bounded, teamAndWork, scenario } from './quota-handover-harness.mjs'

test('原生：额度恢复被 team 拦下，交接/续唤醒/无失败副作用/恰好处理一次/新 outage 隔离', { timeout: 90_000 }, async t => {
    const { h, reports } = await fixture(t)
    h.ctx.llm.registerAdapter(['openai-codex'], h.adapter)
    // 模型名以 claude- 开头，team 才把它算作占名额的 Claude 成员。
    const members = await teamAndWork(h, 'native', 'openai-codex', 'claude-framework-model-1')
    const quota = h.ctx.core._parts.nativeQuota.gate('openai-codex')
    await bounded(quota.load(), '原生额度闸门加载')
    h.defer('原生额度计时器', () => quota.stop())
    await scenario(t, h, reports, members, quota, 'native', token => h.adapter.requests.filter(request => {
        if (request.sessionId !== members.id) return false
        // 后续请求携带历史不算重处理；只数上条助手消息以后新增的输入。
        const lastReply = request.messages.findLastIndex(message => message.role === 'assistant')
        return JSON.stringify(request.messages.slice(lastReply + 1)).includes(token)
    }).length)
})
