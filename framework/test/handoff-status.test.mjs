/**
 * 交接引用核对排版：state 变了进“有变化”，line 变而 state 不变进“没变化”；ok 与不 ok 互转算有变化；
 * 两边都不 ok 进“查不到”；空小节省略、before 为空返回空串；跨天时刻带日期；truncated 一行；
 * 超 maxChars 从末尾删整行并写明条数；snapshotSection 只落在“没变化”或“查不到”。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { statusSection, snapshotSection } from '../context/handoff-status.js'

const ref = (kind, id) => ({ kind, id, raw: `〔${kind}:${id}〕` })
const ok = (state, line) => ({ ok: true, state, line })
const unreg = () => ({ ok: false, reason: 'unregistered' })
const err = (message) => ({ ok: false, reason: 'error', message })

const HANDOFF = Date.UTC(2026, 10, 10, 6, 20)
const NOW = Date.UTC(2026, 10, 10, 6, 34)
const HEADER = '（程序核对交接文档里的引用：交接时 06:20 记了快照，交给你之前刚重查过）'

test('state 变了进“有变化”，箭头两边内容正确；state 相同但 line 不同进“没变化”', () => {
    const before = [
        { ref: ref('task', 't-1'), result: ok('进行中', '进行中 第 2 轮') },
        { ref: ref('task', 't-2'), result: ok('等待', '等待中 第 3 轮') },
    ]
    const after = [
        { ref: ref('task', 't-1'), result: ok('已回报', '已回报 第 2 轮（14:17）') },
        { ref: ref('task', 't-2'), result: ok('等待', '等待中 第 4 轮（14:19）') },
    ]
    const output = statusSection({ before, after, handoffAt: HANDOFF, now: NOW, timezone: 'UTC' })
    assert.equal(output, [
        HEADER,
        '有变化（交接以后变了）：',
        '- 〔task:t-1〕 进行中 第 2 轮 → 已回报 第 2 轮（14:17）',
        '没变化（和交接时一样）：',
        '- 〔task:t-2〕 等待中 第 4 轮（14:19）',
    ].join('\n'))
})

test('两边都不 ok 进“查不到”，unregistered 与 error 各一条', () => {
    const before = [
        { ref: ref('codex', 'x'), result: unreg() },
        { ref: ref('task', 't-9'), result: err('找不到这个任务') },
    ]
    const after = before
    const output = statusSection({ before, after, handoffAt: HANDOFF, now: NOW, timezone: 'UTC' })
    assert.equal(output, [
        HEADER,
        '查不到：',
        '- 〔codex:x〕 没有登记解析方',
        '- 〔task:t-9〕 查不到：找不到这个任务',
    ].join('\n'))
})

test('超过 maxChars 从末尾删整行，末尾条数正确，整段不超过上限', () => {
    const before = Array.from({ length: 6 }, (_, i) => ({
        ref: ref('task', `t-${i + 1}`),
        result: ok('run', `第 ${i + 1} 条，一直在跑的状态`),
    }))
    const maxChars = 120
    const output = statusSection({ before, after: before, handoffAt: HANDOFF, now: NOW, timezone: 'UTC', maxChars })
    assert.ok(output.length <= maxChars, `整段 ${output.length} 不超过 ${maxChars}`)
    assert.ok(output.startsWith(HEADER))
    assert.ok(output.includes('- 〔task:t-1〕 第 1 条，一直在跑的状态'))
    const listed = output.split('\n').filter(line => line.startsWith('- ')).length
    const match = /（还有 (\d+) 条放不下，没有列出）$/.exec(output)
    assert.ok(match, '末尾有“还有 N 条”')
    assert.equal(Number(match[1]), before.length - listed)
})

test('snapshotSection 把所有项落在“没变化”或“查不到”', () => {
    const before = [
        { ref: ref('task', 'a'), result: ok('open', '打开中') },
        { ref: ref('codex', 'x'), result: unreg() },
    ]
    const output = snapshotSection({ before, handoffAt: HANDOFF, now: NOW, timezone: 'UTC' })
    assert.equal(output, [
        '（交接文档里的引用在交接时 06:20 的快照，交出前没能重查：下面的“没变化”只是交接时的样子，现在怎样要自己去查）',
        '没变化（和交接时一样）：',
        '- 〔task:a〕 打开中',
        '查不到：',
        '- 〔codex:x〕 没有登记解析方',
    ].join('\n'))
    assert.ok(!output.includes('有变化（交接以后变了）：'))
})
