/**
 * CLI 执行方：agy 事件流的读取（`cli/agy/events.js`）。
 *
 * 样本 `test/fixtures/agy-turn.jsonl` 是 agy 1.5.8 的一轮事件，中间插了一行不是 JSON 的字
 * （`Fetching…`）和一行别的对话编号的 `step_update`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { createEventReader } from '../agy/events.js'

/** 样本的每一行（去掉空行）。 */
const sampleLines = readFileSync(new URL('./fixtures/agy-turn.jsonl', import.meta.url), 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')

/** 样本里同时含这几个片段的那一行排第几；找不到就报错。 */
function indexOfLine(...needles) {
    const index = sampleLines.findIndex(line => needles.every(needle => line.includes(needle)))
    assert.notEqual(index, -1, `样本里没有同时含 ${needles.join('、')} 的行`)
    return index
}

/** 按样本原来的顺序一行一行喂：`until` 喂到含这几个片段的那一行为止，`all` 喂完。 */
function feeder(reader) {
    let next = 0
    return {
        until(...needles) {
            const end = indexOfLine(...needles)
            for (; next <= end; next += 1) reader.push(sampleLines[next])
        },
        all() {
            for (; next < sampleLines.length; next += 1) reader.push(sampleLines[next])
        },
    }
}

test('整份样本：开头一次、文字只有一段、两个工具步结束、子智能体拿到编号、结果一次，杂音和别处的步各归各的', () => {
    const started = []
    const texts = []
    const tools = []
    const subagents = []
    const results = []
    const noises = []
    const foreign = []
    const reader = createEventReader({
        onInit: id => started.push(id),
        onText: segment => texts.push(segment),
        onToolDone: tool => tools.push(tool),
        onSubagent: done => subagents.push(done),
        onResult: result => results.push(result),
        onNoise: line => noises.push(line),
        onForeign: update => foreign.push(update),
    })
    feeder(reader).all()

    assert.deepEqual(started, ['conv-main'], 'init 只算一次')
    assert.deepEqual(texts, [{ stepIndex: 7, text: '结果如下：好。\n' }], '两段 text_delta 接成一段；没写字的第 3 步不交')
    assert.equal(tools.length, 2, '一个 ERROR、一个 DONE')
    assert.equal(tools[0].stepIndex, 4)
    assert.equal(tools[0].name, 'run_command')
    assert.deepEqual(tools[0].parameters, { CommandLine: 'echo demo-deny' })
    assert.equal(tools[0].error, 'tool call denied by pre-tool hook: 示例拒绝')
    assert.equal(tools[0].output, undefined)
    assert.equal(tools[1].stepIndex, 6)
    assert.equal(tools[1].error, undefined)
    assert.equal(tools[1].output, 'Command exited with code 0.\n\nCommand output:\ndemo-ok\r\n')
    assert.deepEqual(subagents, [{ stepIndex: 8, state: 'DONE', conversationIds: ['conv-sub'] }])
    assert.equal(results.length, 1)
    assert.equal(results[0].status, 'SUCCESS')
    assert.equal(results[0].conversation_id, 'conv-main')
    assert.deepEqual(noises, ['Fetching…'], '不是 JSON 的那行进 onNoise')
    assert.equal(foreign.length, 1)
    assert.equal(foreign[0].conversation_id, 'conv-other')
    assert.equal(foreign[0].step_index, 42)
    assert.equal(reader.snapshot().conversationId, 'conv-main')
})

test('用量：上下文是最后一步的输入加缓存读，输出是各步相加，都不用 result.usage', () => {
    const calls = []
    const reader = createEventReader({ onModelCall: call => calls.push(call) })
    assert.equal(reader.contextTokens(), null, '还没调过模型时没有')
    feeder(reader).all()

    assert.deepEqual(calls.map(call => [call.stepIndex, call.usage.output_tokens]), [[3, 414], [7, 1134]], '每次调模型交一次原用量')
    assert.equal(reader.snapshot().lastUsage.input, 2251)
    assert.equal(reader.snapshot().lastUsage.cacheRead, 5554)
    assert.equal(reader.contextTokens(), 2251 + 5554)
    assert.equal(reader.snapshot().outputTokens, 414 + 1134)
    assert.equal(reader.snapshot().result.usage.total_tokens, 20882, 'result.usage 是整段对话的累计')
    assert.notEqual(reader.contextTokens(), 20882)
    assert.notEqual(reader.snapshot().outputTokens, 1711)
})

test('在跑的工具步和子智能体步：ACTIVE 以后算一个，结束以后归零', () => {
    const reader = createEventReader()
    feeder(reader).until('"event":"init"')
    assert.equal(reader.snapshot().activeTools, 0)
    feeder(reader).until('"step_type":"tool"', '"state":"ACTIVE"')
    assert.equal(reader.snapshot().activeTools, 1)
    feeder(reader).until('"step_type":"tool"', '"state":"ERROR"')
    assert.equal(reader.snapshot().activeTools, 0)
    feeder(reader).until('"step_type":"subagent"', '"state":"ACTIVE"')
    assert.equal(reader.snapshot().activeTools, 1)
    feeder(reader).until('"step_type":"subagent"', '"state":"DONE"')
    assert.equal(reader.snapshot().activeTools, 0)
})

/** 一行 `step_update`（`state` 是 `DONE`）；`text` 给了就带上 `text_delta`。 */
function stepLine(conversationId, stepIndex, stepType, text) {
    const update = { conversation_id: conversationId, step_index: stepIndex, state: 'DONE', step_type: stepType }
    if (text !== undefined) update.text_delta = text
    return JSON.stringify({ event: 'step_update', step_update: update })
}

test('文字之后有工具步：不管工具结没结束，都要再写完一段文字才算以文字收尾', () => {
    const reader = createEventReader()
    reader.push('{"event":"init","conversation_id":"conv-main"}')
    reader.push(stepLine('conv-main', 2, 'agent_response', '我先查一下。\n'))
    reader.push(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-main', step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_info: { name: 'read_file' } } }))
    assert.equal(reader.snapshot().answered, false, '工具还在跑：停在这里不算答完')
    assert.equal(reader.snapshot().lastActionStep, 3)
    reader.push(stepLine('conv-main', 3, 'tool'))
    assert.equal(reader.snapshot().answered, false, '工具结束了、后面没写文字：还是不算')
    reader.push(stepLine('conv-main', 4, 'agent_response', '查完了，结果是这样。\n'))
    assert.equal(reader.snapshot().answered, true)
})
