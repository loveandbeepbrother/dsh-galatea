/** T27：装真 agent-sdk 插件，Claude 边界沿用 framework.test.mjs 的假 SDK query。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as Executor from '../index.js'
import { AgentSdkAdapter } from '../adapter.js'
import { suite, bounded, until, fixture } from '../../framework/test/final-reply-matrix.mjs'

import { hostRestoresClaims } from '../../framework/test/harness.mjs'

const HARNESS = new URL('../../framework/test/harness.mjs', import.meta.url).href

async function mountExecutor(f, scene) {
    const entry = join(f.h.root, 'development_fake-matrix-sdk.mjs')
    await bounded(writeFile(entry, `
import assert from 'node:assert/strict'
import { withTimeout } from ${JSON.stringify(HARNESS)}
const scene = ${JSON.stringify(scene)}
const during = Promise.withResolvers()
const afterHook = Promise.withResolvers()
export const state = { abortReady: false, emitted: [], checks: [], requests: [], post: [], during, afterHook }
export function query({ prompt, options }) {
    let release
    const interrupted = new Promise(resolve => { release = resolve })
    const stream = (async function* () {
        if (scene.steering) {
            for await (const message of prompt) {
                const index = state.requests.push(message.message.content) - 1
                const stamp = { user_message_uuids: [message.uuid] }
                const text = index === 0 ? '样本第一段回答' : '样本第二段回答'
                if (index === 0) {
                    await withTimeout(during.promise, '假模型等第一条插话', 10000)
                    if (scene.steering !== 'unseen') {
                        const post = options.hooks.PostToolUse[0].hooks[0]
                        state.post.push(await post({ tool_name: 'Read', tool_input: { file_path: 'sample.txt' }, tool_response: {} }))
                    }
                    await withTimeout(afterHook.promise, '假模型等回答收尾', 10000)
                }
                yield { type: 'assistant', ...stamp, parent_tool_use_id: null, message: { content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } } }
                state.checks.push(await options.hooks.Stop[0].hooks[0]({ last_assistant_message: text }))
                yield { type: 'result', ...stamp, subtype: 'success', is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 1 } }
            }
            return
        }
        const input = await withTimeout(prompt[Symbol.asyncIterator]().next(), '假 Claude 等输入', 10000)
        assert.equal(input.done, false)
        const message = input.value
        const stamp = { user_message_uuids: [message.uuid] }
        const stop = options.hooks.Stop[0].hooks[0]
        for (const [index, texts] of scene.attempts.entries()) {
            for (const text of texts) {
                state.emitted.push(text)
                yield { type: 'assistant', ...stamp, parent_tool_use_id: null, message: { content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } } }
            }
            if (scene.abort) {
                state.abortReady = true
                await withTimeout(interrupted, '假 Claude 等 interrupt', 10000)
                yield { type: 'result', ...stamp, subtype: 'error_during_execution', is_error: true, result: 'development_fake 用户中止' }
                return
            }
            const result = await withTimeout(stop({ last_assistant_message: texts.at(-1) }), '真 SDK Stop 钩子', 10000)
            state.checks.push(result)
            if (index < scene.attempts.length - 1) {
                assert.equal(result.decision, 'block', '场景表要求模型确实收到拦截')
                yield { type: 'user', message: { content: 'Stop hook feedback: ' + result.reason } }
            } else assert.notEqual(result.decision, 'block', '末次必须定稿，不再要第三次重写')
        }
        yield { type: 'result', ...stamp, subtype: 'success', is_error: false, result: scene.attempts.at(-1).at(-1), usage: { input_tokens: 1, output_tokens: 1 } }
    })()
    stream.interrupt = async () => { release() }
    stream.applyFlagSettings = async () => {}
    return stream
}
`), '写套件式假 Claude SDK')
    const fiber = await bounded(f.h.ctx.plugin(Executor, { sdkEntry: entry, auth: 'existing-login', defaultCwd: f.h.workDirectory, quota: { usageQuery: false, modelProbe: false } }), '装真实 Agent SDK 插件')
    f.h.defer('Agent SDK 插件', () => fiber.dispose())
    const adapter = f.h.ctx.llm.adapters.get('agent-sdk').adapter
    assert.ok(adapter instanceof AgentSdkAdapter)
    await bounded(adapter.deps.ready(), 'Agent SDK 真存储就绪')
    f.h.defer('SDK 额度计时器', () => adapter.quota.stop())
    const sdk = await bounded(import(pathToFileURL(entry).href), '读取假 Claude 状态')
    f.abortReady = () => sdk.state.abortReady
    f.sdkState = sdk.state
    f.agent.model.select({ provider: 'agent-sdk', model: 'opus' })
    assert.equal((await bounded(f.h.ctx.core.executors.executorOf('matrix'), '确认 SDK 真实能力')).id, 'agent-sdk')
    return async () => {}
}

test('T27 Agent SDK 同一定稿矩阵与五读者', { timeout: 170_000 }, async t => {
    await bounded(suite(t, 'agent-sdk', mountExecutor), 'Agent SDK 完整矩阵', 165_000)
})

for (const steering of ['unseen', 'seen', 'mixed']) test(`SDK 回答边界按真实 PostToolUse 已交事实分流：${steering}`, async t => {
    if (steering !== 'seen' && !await hostRestoresClaims(t)) return t.skip('已知差异第 1 条：官方宿主不延期尚未交给 SDK 的插话')
    const f = await fixture(t, { steering })
    await mountExecutor(f, { steering })
    const state = f.sdkState
    f.h.defer('释放假模型门闩', () => { state.during.resolve(); state.afterHook.resolve() })
    const seenText = '请查看另一种蓝色样本'
    const unseenText = '请查看另一种绿色样本'
    const queued = text => f.agent.inbox.nextStep.find(message => message.content.some(block => block.text?.includes(text)))
    await f.receive('sdk-open', '请先检查红色样本')
    try {
        await until(() => state.requests.length === 1, '真实适配器交出首请求')
        if (steering !== 'unseen') {
            await f.receive('sdk-seen', seenText)
            await until(() => queued(seenText), '待交插话已入箱')
        }
        state.during.resolve()
        if (steering !== 'unseen') {
            await until(() => state.post.length === 1, '真实 PostToolUse 已交出插话')
            const context = state.post[0].hookSpecificOutput.additionalContext
            assert.ok(context.includes(seenText))
            assert.ok(!context.includes(unseenText))
        }
        if (steering !== 'seen') {
            await f.receive('sdk-unseen', unseenText)
            await until(() => queued(unseenText), '未交插话已入箱')
        }
    } finally { state.during.resolve(); state.afterHook.resolve() }
    await bounded(f.agent.whenIdle(), 'SDK 回答和消费步收尾')
    const ends = (await f.h.turnEnds('matrix')).slice(1)
    const expected = steering === 'seen' ? ['样本第一段回答'] : ['样本第一段回答', '样本第二段回答']
    assert.deepEqual(ends.map(end => end.data.reason.kind), expected.map(() => 'completed'))
    assert.equal(state.requests.length, expected.length)
    assert.equal(state.checks.length, expected.length)
    assert.equal(state.post.length, steering === 'unseen' ? 0 : 1)
    const [first, second] = ends.map(end => end.data.turn)
    const events = await f.h.events('matrix')
    const steps = events.filter(event => event.type === 'step/start' && event.data.turn >= first).map(event => [event.data.turn, event.data.step])
    assert.deepEqual(steps, [[first, 1], ...(steering === 'unseen' ? [] : [[first, 2]]), ...(second === undefined ? [] : [[second, 1]])])
    const pieces = await f.h.ctx.core.replyPiecesOf('matrix', first)
    assert.equal(pieces.some(piece => piece.step === 2 && piece.role === 'input-consumed'), steering !== 'unseen')
    const containing = text => events.filter(event => event.type === 'user/message' && event.data.content.some(block => block.text?.includes(text)))
    if (steering !== 'unseen') assert.equal(containing(seenText).length, 1)
    if (second !== undefined) {
        assert.match(JSON.stringify(state.requests[1]), /请查看另一种绿色样本/)
        assert.doesNotMatch(JSON.stringify(state.requests[1]), /请查看另一种蓝色样本/)
        const [late, ...extra] = containing(unseenText)
        assert.deepEqual(extra, [])
        assert.equal((await f.h.ctx.core.turnRoute('matrix', second)).trigger, late.data.id)
    }
    for (const [index, end] of ends.entries()) assert.equal((await f.h.ctx.core.replyOf('matrix', end.data.turn)).text, expected[index])
    await bounded(f.runtime.wake(), 'SDK 回复渠道对账')
    await until(() => f.sends.length >= f.beforeSends + expected.length, 'SDK 回复实际发送')
    await bounded(f.runtime.wake(), '重复对账')
    assert.deepEqual(f.sends.slice(f.beforeSends).map(row => row.text), expected)
})
