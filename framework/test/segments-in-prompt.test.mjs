/**
 * 核心：上下文段在"全文在系统提示里"时的比对（`changes(…, { inPrompt: true })`）。
 * 每次请求都把各段整份接进系统提示的执行方每轮拿两样：各段现在的全文，和一句哪几段变了。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { defineTool } from '@deepseek-ai/dsh-tools'

import { makeHarness } from './harness.mjs'

const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

/** 经核心的工具端点发一条 JSON-RPC。 */
async function rpc(endpoint, method, params) {
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    return JSON.parse(await response.text())
}

test('没有变化：说明是空的，全文按 order 排、空的和别的执行方不要的都不交', async (t) => {
    const h = await makeHarness(t)
    h.ctx.core.segment({ name: '待告知留言', order: 3, audience: 'opening', text: () => '留言：一条' })
    h.ctx.core.segment({ name: '人格', order: 1, audience: 'opening', text: () => '人格 v1' })
    h.ctx.core.segment({ name: '记忆目录', order: 2, audience: 'opening', text: () => '' })
    h.ctx.core.segment({ name: '原生环境', order: 4, audience: 'native-only', text: () => '原生运行环境' })

    await h.ctx.core.segments.open('cc-conv', 'hub')
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'hub', { inPrompt: true }), {
        notes: [],
        current: [
            { name: '人格', order: 1, text: '人格 v1' },
            { name: '待告知留言', order: 3, text: '留言：一条' },
        ],
    })
})

test('full 型的段变了：只有一句已更新的提示，不含新全文；全文在 current 里', async (t) => {
    const h = await makeHarness(t)
    let messages = '留言：一条'
    h.ctx.core.segment({ name: '待告知留言', order: 1, audience: 'opening', text: () => messages })
    await h.ctx.core.segments.open('cc-conv', 'hub')

    messages = '留言：两条'
    const result = await h.ctx.core.segments.changes('cc-conv', 'hub', { inPrompt: true })
    assert.deepEqual(result.notes, ['（待告知留言已更新，系统提示里已是新版本）'])
    assert.ok(!JSON.stringify(result.notes).includes('留言：两条'), '说明里不附全文：全文已经在系统提示里')
    assert.deepEqual(result.current, [{ name: '待告知留言', order: 1, text: '留言：两条' }])
})

test('函数型的段变了：说明是段自己给的那句', async (t) => {
    const h = await makeHarness(t)
    let memory = '记忆目录：A'
    h.ctx.core.segment({ name: '记忆目录', order: 1, audience: 'opening', onChange: (prev, next) => `记忆目录从「${prev}」变成「${next}」`, text: () => memory })
    await h.ctx.core.segments.open('cc-conv', 'hub')

    memory = '记忆目录：A、B'
    const result = await h.ctx.core.segments.changes('cc-conv', 'hub', { inPrompt: true })
    assert.deepEqual(result.notes, ['记忆目录从「记忆目录：A」变成「记忆目录：A、B」'])
    assert.deepEqual(result.current, [{ name: '记忆目录', order: 1, text: '记忆目录：A、B' }])
})

test('notice 型：说明照旧是 noticeText', async (t) => {
    const h = await makeHarness(t)
    let persona = '人格 v1'
    h.ctx.core.segment({ name: '人格', order: 1, audience: 'opening', onChange: 'notice', noticeText: '（人格已更新，要看全文用 mind_read）', text: () => persona })
    await h.ctx.core.segments.open('cc-conv', 'hub')

    persona = '人格 v2'
    const result = await h.ctx.core.segments.changes('cc-conv', 'hub', { inPrompt: true })
    assert.deepEqual(result.notes, ['（人格已更新，要看全文用 mind_read）'])
    assert.deepEqual(result.current, [{ name: '人格', order: 1, text: '人格 v2' }])
})

test('整段没了：照旧提醒旧版本作废，全文里没有它', async (t) => {
    const h = await makeHarness(t)
    h.ctx.core.segment({ name: '人格', order: 1, audience: 'opening', text: () => '人格 v1' })
    const withdraw = h.ctx.core.segment({ name: '待告知留言', order: 2, audience: 'opening', text: () => '留言：一条' })
    await h.ctx.core.segments.open('cc-conv', 'hub')

    withdraw()
    const result = await h.ctx.core.segments.changes('cc-conv', 'hub', { inPrompt: true })
    assert.deepEqual(result.notes, ['（待告知留言已经没有了，以前给你的旧版本作废）'])
    assert.deepEqual(result.current, [{ name: '人格', order: 1, text: '人格 v1' }])
})

test('读取失败：全文沿用上次看到的版本，说的还是读取失败那句；恢复后内容没变就不提', async (t) => {
    const h = await makeHarness(t)
    let broken = false
    let memory = '记忆目录：A'
    h.ctx.core.segment({ name: '记忆目录', order: 1, audience: 'opening', text: () => {
        if (broken) throw new Error('目录文件坏了')
        return memory
    } })
    await h.ctx.core.segments.open('cc-conv', 'hub')

    broken = true
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'hub', { inPrompt: true }), {
        notes: ['（记忆目录这一轮读取失败，沿用之前的版本）'],
        current: [{ name: '记忆目录', order: 1, text: '记忆目录：A' }],
    }, '接进系统提示的还是上次看到的那份，说明只说读取失败')

    broken = false
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'hub', { inPrompt: true }), {
        notes: [],
        current: [{ name: '记忆目录', order: 1, text: '记忆目录：A' }],
    }, '恢复以后和上次看到的一样，不提')
})

test('会话自己改的不提；别人又改同一段时提一句已更新', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('hub')
    let messages = '留言：一条'
    h.ctx.core.segment({ name: '待告知留言', order: 1, audience: 'opening', text: () => messages })
    // 会话自己改：经核心的工具端点调一个声明了 writesSegments 的工具（核心在调用前后重算这一段）。
    let next = ''
    h.ctx.core.tool(defineTool({
        name: 'probe_messages_write', description: '改留言', parameters: {}, output,
        execute: () => {
            messages = next
            return '改好了'
        },
    }), { effect: 'write', writesSegments: ['待告知留言'] })
    const hub = await h.ctx.core.toolEndpoint.open('hub')
    const selfWrite = async (text) => {
        next = text
        await rpc(hub, 'tools/call', { name: 'probe_messages_write', arguments: {} })
    }
    await h.ctx.core.segments.open('cc-conv-1', 'hub')

    await selfWrite('留言：两条')
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv-1', 'hub', { inPrompt: true }), {
        notes: [],
        current: [{ name: '待告知留言', order: 1, text: '留言：两条' }],
    }, '这一轮是会话自己改的，不提')

    // 之后别人又改了同一段：提的是那一句，不再给全文。
    messages = '留言：三条'
    const others = await h.ctx.core.segments.changes('cc-conv-1', 'hub', { inPrompt: true })
    assert.deepEqual(others.notes, ['（待告知留言已更新，系统提示里已是新版本）'])
    assert.deepEqual(others.current, [{ name: '待告知留言', order: 1, text: '留言：三条' }])

    // 别人先改、会话再改同一段：说明里同样只有一句提示。
    messages = '留言：四条'
    await selfWrite('留言：四条又一条')
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv-1', 'hub', { inPrompt: true }), {
        notes: ['（待告知留言已更新，系统提示里已是新版本）'],
        current: [{ name: '待告知留言', order: 1, text: '留言：四条又一条' }],
    })
})
