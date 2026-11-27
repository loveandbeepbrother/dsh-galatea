/**
 * 执行方共用的轮账本（`ledger.js`）：同一消息只交一次、重放、补问、没开起来的从头交接。
 *
 * 计划用编的对象（`{ promptIds, reference, lastMessageId }`），不跑 `planTurn`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTurnLedger, messageIdToSave } from '../executor/ledger.js'
import { PIECE_SEPARATOR } from '../executor/stream.js'

/** 编的计划：这一轮新交的输入编号、是不是只有参考、交完这一轮记到哪一条。 */
const plan = (promptIds, lastMessageId, reference = false) => ({ promptIds, reference, lastMessageId })

test('DSH 重试同一个请求：replay，交回 finish 那一次的完整结果', () => {
    const ledger = createTurnLedger()
    const outcome = ledger.finish('s-1', {
        plan: plan(['m-1'], 'm-1'),
        requestTail: 'tail-1',
        pieces: [{ text: '第一段', tag: 'tag-1' }],
        outcome: { text: '', usage: { total: 3 } },
    })
    const decided = ledger.decide('s-1', {
        plan: plan([], 'm-1'),
        requestTail: 'tail-1',
        lastMessageId: 'm-1',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.deepEqual(decided, { kind: 'replay', outcome })
    assert.equal(decided.outcome.text, '第一段')
    assert.deepEqual(decided.outcome.usage, { total: 3 })
})

test('没有新输入、交过但没答完：reask，计划原样（这一轮请模型回答上一条）', () => {
    const never = createTurnLedger()
    const turn = plan([], 'm-2')
    const decided = never.decide('s-1', {
        plan: turn,
        requestTail: 'tail-2',
        lastMessageId: 'm-2',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.deepEqual(decided, { kind: 'reask', plan: turn })

    const earlier = createTurnLedger()
    earlier.finish('s-1', { plan: plan(['m-1'], 'm-1'), requestTail: 'tail-1', pieces: [{ text: '答过的是更早的一条', tag: 'tag-earlier' }], outcome: { text: '' } })
    const decidedEarlier = earlier.decide('s-1', {
        plan: turn,
        requestTail: 'tail-2',
        lastMessageId: 'm-2',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.deepEqual(decidedEarlier, { kind: 'reask', plan: turn })
})

test('没开起来的从头交接：没有对话编号、没有交接文档时调 replan 并 send；有对话编号、有交接文档、没给 replan 时都不调', () => {
    let calls = 0
    const replanPlan = plan(['m-1', 'm-2'], 'm-2')
    const replan = () => {
        calls += 1
        return replanPlan
    }
    const ledger = createTurnLedger()
    const turn = plan([], 'm-2')
    const replanned = ledger.decide('s-1', {
        plan: turn,
        requestTail: 'tail-2',
        lastMessageId: 'm-2',
        conversationId: null,
        handoff: null,
        replan,
    })
    assert.equal(calls, 1, '调了一次 replan')
    assert.deepEqual(replanned, { kind: 'send', plan: replanPlan })

    const hasConversation = ledger.decide('s-1', {
        plan: turn,
        requestTail: 'tail-2',
        lastMessageId: 'm-2',
        conversationId: 'conv-1',
        handoff: null,
        replan,
    })
    assert.equal(calls, 1, '有对话编号时不从头交接')
    assert.deepEqual(hasConversation, { kind: 'reask', plan: turn })

    const hasHandoff = ledger.decide('s-1', {
        plan: turn,
        requestTail: 'tail-2',
        lastMessageId: 'm-2',
        conversationId: null,
        handoff: '交接文档.md',
        replan,
    })
    assert.equal(calls, 1, '有待交出的交接文档时不从头交接')
    assert.deepEqual(hasHandoff, { kind: 'reask', plan: turn })

    const noReplan = ledger.decide('s-2', {
        plan: turn,
        requestTail: 'tail-2',
        lastMessageId: 'm-2',
        conversationId: null,
        handoff: null,
    })
    assert.equal(calls, 1, '没给 replan 时无从交接')
    assert.deepEqual(noReplan, { kind: 'reask', plan: turn })
})

test('只有参考输入的一轮：同一个请求末尾重放，末尾变了就交这一轮的参考', () => {
    const ledger = createTurnLedger()
    const outcome = ledger.finish('s-1', { plan: plan(['m-1'], 'm-1'), requestTail: 'tail-1', pieces: [], outcome: { text: '答过了' } })
    const same = ledger.decide('s-1', {
        plan: plan(['m-2'], 'm-2', true),
        requestTail: 'tail-1',
        lastMessageId: 'm-1',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.deepEqual(same, { kind: 'replay', outcome })

    const turn = plan(['m-3'], 'm-3', true)
    const fresh = ledger.decide('s-1', {
        plan: turn,
        requestTail: 'tail-2',
        lastMessageId: 'm-1',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.deepEqual(fresh, { kind: 'send', plan: turn })
})

test('finish：带 tag 的块拼接正文，保留统一缓存字段和执行方扩展字段', () => {
    const ledger = createTurnLedger()
    const outcome = {
        text: '提供方全文',
        candidates: [{ hookTurn: 'ht-1', role: 'answer', record: { checks: [] } }],
        tags: [['tag-1', { role: 'answer', hookTurn: 'ht-1' }]],
        usage: { total: 5 },
        providerField: { kept: true },
    }
    const pieces = [{ text: '第一段', tag: 'tag-1' }, { text: '第二段', tag: 'tag-2' }]
    const many = ledger.finish('s-1', { plan: plan(['m-1'], 'm-1'), requestTail: 'tail-1', pieces, outcome })
    assert.equal(many.text, `第一段${PIECE_SEPARATOR}第二段`)
    assert.deepEqual(many.pieces, pieces)
    assert.ok(!many.text.includes('[object Object]'))
    assert.deepEqual(many.candidates, outcome.candidates)
    assert.deepEqual(many.tags, outcome.tags)
    assert.deepEqual(many.usage, outcome.usage)
    assert.deepEqual(many.providerField, outcome.providerField)

    const one = ledger.finish('s-1', { plan: plan(['m-2'], 'm-2'), requestTail: 'tail-2', pieces: [], outcome: { text: '只有全文' } })
    assert.equal(one.text, '只有全文')
    assert.equal(one.pieces.length, 1)
    assert.equal(one.pieces[0].text, '只有全文')
    assert.equal(typeof one.pieces[0].tag, 'string')
    assert.ok(one.pieces[0].tag.length > 0)

    const empty = ledger.finish('s-1', { plan: plan([], 'm-2'), requestTail: 'tail-3', pieces: [], outcome: { text: '' } })
    assert.equal(empty.text, '')
    assert.deepEqual(empty.pieces, [])
})

test('amend：仅更新匹配的请求并按追加块重算正文', () => {
    const ledger = createTurnLedger()
    ledger.finish('s-1', { plan: plan(['m-1'], 'm-1'), requestTail: 'tail-1', pieces: [{ text: '回答', tag: 'tag-1' }], outcome: { text: '' } })
    const amended = {
        text: '旧拼接正文',
        pieces: [{ text: '回答', tag: 'tag-1' }, { text: '显示段', tag: 'tag-display' }],
        candidates: [{ hookTurn: 'ht-1', role: 'answer', record: null }],
        tags: [['tag-1', { role: 'answer', hookTurn: 'ht-1' }]],
        usage: { total: 7 },
    }
    assert.equal(ledger.amend('s-1', { requestTail: 'tail-1', outcome: amended }), true)
    const request = { plan: plan([], 'm-1'), requestTail: 'tail-1', lastMessageId: 'm-1', conversationId: 'conv-1', handoff: null }
    const replay = ledger.decide('s-1', request).outcome
    assert.equal(replay.text, `回答${PIECE_SEPARATOR}显示段`)
    assert.deepEqual(replay.pieces, amended.pieces)
    assert.deepEqual(replay.candidates, amended.candidates)
    amended.candidates[0].record = { changed: true }

    assert.equal(ledger.amend('s-1', { requestTail: 'wrong-tail', outcome: { pieces: [] } }), false)
    assert.equal(ledger.amend('missing', { requestTail: 'tail-1', outcome: { pieces: [] } }), false)
    assert.deepEqual(ledger.decide('s-1', request).outcome, replay)
    assert.throws(() => ledger.amend('s-1', { requestTail: 'tail-1', outcome: { pieces: ['旧字符串'] } }), TypeError)
})

test('forget 以后同一个请求不再重放；会话之间互不影响', () => {
    const ledger = createTurnLedger()
    const turn = plan([], 'm-1')
    ledger.finish('s-1', { plan: plan(['m-1'], 'm-1'), requestTail: 'tail-1', pieces: [{ text: '答过了', tag: 'tag-answered' }], outcome: { text: '' } })
    const before = ledger.decide('s-1', {
        plan: turn,
        requestTail: 'tail-1',
        lastMessageId: 'm-1',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.equal(before.kind, 'replay', '忘掉之前同一个请求重放')

    ledger.forget('s-1')
    const forgotten = ledger.decide('s-1', {
        plan: turn,
        requestTail: 'tail-1',
        lastMessageId: 'm-1',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.deepEqual(forgotten, { kind: 'reask', plan: turn })

    ledger.finish('s-2', { plan: plan(['m-9'], 'm-9'), requestTail: 'tail-9', pieces: [{ text: '另一个会话答过了', tag: 'tag-other' }], outcome: { text: '' } })
    const otherSession = ledger.decide('s-1', {
        plan: turn,
        requestTail: 'tail-9',
        lastMessageId: 'm-9',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.equal(otherSession.kind, 'reask', '会话之间互不影响')
    const own = ledger.decide('s-2', {
        plan: plan([], 'm-9'),
        requestTail: 'tail-9',
        lastMessageId: 'm-9',
        conversationId: 'conv-1',
        handoff: null,
    })
    assert.equal(own.kind, 'replay')
})

test('messageIdToSave：没交接记这一轮；有交接要交出去、新对话开起来才记，否则还是原来那条', () => {
    const turn = plan(['m-2'], 'm-2')
    assert.equal(messageIdToSave({ plan: turn, previous: 'm-1', handoff: null, delivered: false, opened: false }), 'm-2')
    assert.equal(messageIdToSave({ plan: turn, previous: 'm-1', handoff: '交接文档.md', delivered: true, opened: true }), 'm-2')
    assert.equal(messageIdToSave({ plan: turn, previous: 'm-1', handoff: '交接文档.md', delivered: true, opened: false }), 'm-1')
    assert.equal(messageIdToSave({ plan: turn, previous: 'm-1', handoff: '交接文档.md', delivered: false, opened: true }), 'm-1')
    assert.equal(messageIdToSave({ plan: turn, previous: null, handoff: '交接文档.md', delivered: false, opened: false }), null)
    assert.equal(messageIdToSave({ plan: turn, previous: 'm-1', handoff: '交接文档.md', delivered: false, opened: false }), 'm-1')
})
