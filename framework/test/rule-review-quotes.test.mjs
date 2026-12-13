import test from 'node:test'
import assert from 'node:assert/strict'
import { collectQuotes, formatQuotes, quoteWindow } from '../rule-review/quotes.js'

const marker = at => ({ at, kind: '交接' })
const say = at => ({ at, kind: '用户' })

test('从上次生效水位开始，遇到交接时回溯到最早交接的前一段', () => {
    const rows = [say(1), marker(2), say(3), say(4), marker(5), say(6), marker(7), say(8)]
    assert.deepEqual(quoteWindow(rows), rows.slice(5))
    assert.deepEqual(quoteWindow(rows, 7), rows.slice(7))
    assert.deepEqual(quoteWindow(rows, 4), rows.slice(2))
    assert.deepEqual(quoteWindow(rows, 1), rows)
    assert.deepEqual(quoteWindow(rows, 8), [])
    assert.deepEqual(quoteWindow([say(1), say(2)], 1), [say(2)])
})

test('等收录追齐后逐条取团队账本与中枢原话，排除他人与助手过程，全文不截断', async () => {
    const rows = [
        { ref: 'dsh:writer:1', at: 5, role: 'user', party: '群聊', text: '本人群聊' },
        { ref: 'dsh:writer:2', at: 6, role: 'peer', speaker: { kind: 'party' }, text: '群聊他人' },
        { ref: 'dsh:writer:3', at: 8, role: 'peer', sourceKind: 'team-message', link: 'demo:4', teamSeqs: [1, 2, 3, 4], text: '拼装正文' },
        { ref: 'dsh:writer:4', at: 9, role: 'peer', sourceKind: 'team-message', link: 'demo:5', text: '旧版拼装正文' },
        { ref: 'dsh:writer:5', at: 10, role: 'peer', speaker: { kind: 'session', sessionId: 'hub' }, link: 'dsh:hub:1', text: '已经找到的转述' },
        { ref: 'dsh:writer:6', at: 11, role: 'peer', party: '会话 hub', link: 'dsh:hub:999', text: '旧格式无法追溯的转述' },
        { ref: 'dsh:writer:7', at: 12, role: 'assistant', text: '写入者的假装答复' },
        { ref: 'dsh:writer:8', at: 13, role: 'system', text: '过程输出' },
        { ref: 'dsh:writer:9', at: 14, role: 'system', sourceKind: 'team-message', text: '内存恢复通知' },
    ]
    const book = [
        { seq: 1, at: 6, from: 'user', speaker: { kind: 'user' }, text: '团队账本本人' },
        { seq: 2, at: 6, from: 'party', speaker: { kind: 'party' }, text: '团队账本他人' },
        { seq: 3, at: 7, from: 'hub', sourceKey: 'dsh:hub:1', speaker: { kind: 'session', sessionId: 'hub' }, text: '团队已找到的转述' },
        { seq: 4, at: 8, from: 'hub', speaker: { kind: 'session', sessionId: 'hub' }, text: '团队未找到的转述' },
        { seq: 5, at: 9, from: 'user', speaker: { kind: 'user' }, text: '旧版账本本人' },
    ]
    const calls = []
    const tail = '尾句🦋'.repeat(12000)
    const experience = {
        async flush(sessionId) {
            calls.push(sessionId)
            if (sessionId === 'writer') {
                await Promise.resolve()
                for (let i = 0; i < 130; i += 1) rows.push({ ref: 'dsh:writer:' + (20 + i), at: 20 + i, role: 'user', text: '输入' + i })
                rows.push({ ref: 'dsh:writer:150', at: 150, role: 'user', text: tail })
            }
        },
        timeline: () => rows,
        entry: ref => ref === 'dsh:hub:1' ? { ref, at: 3, role: 'user', text: '中枢收到的本人原话' } : undefined,
    }
    const team = { readMessages: async (id, seqs) => {
        calls.push([id, seqs])
        return seqs.map(seq => book[seq - 1])
    } }
    const quotes = await collectQuotes({ experience, team, hubId: 'hub', sessionId: 'writer' })
    assert.deepEqual(calls, ['writer', ['demo', [1, 2, 3, 4]], 'hub', ['demo', [5]]])
    assert.deepEqual(quotes.slice(0, 6).map(row => [row.ref, row.text]), [
        ['dsh:hub:1', '中枢收到的本人原话'], ['dsh:writer:1', '本人群聊'], ['team:demo:1', '团队账本本人'],
        ['team:demo:4', '团队未找到的转述'], ['team:demo:5', '旧版账本本人'], ['dsh:writer:6', '旧格式无法追溯的转述'],
    ])
    assert.equal(quotes.length, 137)
    assert.equal(quotes.at(-1).text, tail)
    const rendered = formatQuotes(quotes)
    assert.match(rendered, /【中枢转述（未追到用户原消息）】团队未找到的转述/)
    assert.match(rendered, /【中枢转述（未追到用户原消息）】旧格式无法追溯的转述/)
    assert.doesNotMatch(rendered, /他人|拼装正文|写入者的假装答复|过程输出|内存恢复通知/)
    assert.ok(rendered.endsWith(tail))
})

test('真实团队投递缺少有效引用或账本原件时报告错误', async () => {
    const row = { ref: 'dsh:writer:1', at: 1, role: 'system', sourceKind: 'team-message' }
    const collect = data => collectQuotes({
        experience: { flush: async () => {}, timeline: () => [{ ...row, ...data }] },
        team: { readMessages: async () => [] },
        sessionId: 'writer',
    })
    await assert.rejects(collect({ role: 'peer' }), /缺少账本引用/)
    await assert.rejects(collect({ link: 'malformed' }), /缺少账本引用/)
    await assert.rejects(collect({ teamSeqs: [1] }), /缺少账本引用/)
    await assert.rejects(collect({ link: 'demo:2', teamSeqs: [1, 2] }), /账本原件不可用/)
})
