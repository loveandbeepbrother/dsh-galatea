import { test } from 'node:test'
import assert from 'node:assert/strict'
import { streamText, taggedFeed } from '../executor/stream.js'

async function collect(generator) {
    const chunks = []
    for await (const chunk of generator) chunks.push(chunk)
    return chunks
}

function blocks(chunks) {
    return chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block.text)
}

const outcome = (pieces = [], text = '', usage = undefined) => ({ pieces, text, usage })

function feedOf(...items) {
    const feed = taggedFeed()
    for (const item of items) feed.push(item)
    feed.close()
    return feed
}

test('實時三段按出塊順序編號並交回對應 tag', async () => {
    let mapping
    const chunks = await collect(streamText({
        feed: feedOf({ text: '甲', tag: 'a' }, { text: '乙', tag: 'b' }, { text: '丙', tag: 'c' }),
        run: Promise.resolve(outcome()),
        tagInfo: new Map([['a', { role: 'answer', hookTurn: 'ha' }], ['b', { role: 'draft', hookTurn: 'hb' }], ['c', { role: 'sentinel', hookTurn: 'hc' }]]),
        complete: async value => { mapping = value },
    }))
    assert.deepEqual(blocks(chunks), ['甲', '乙', '丙'])
    assert.deepEqual(mapping.map(({ piece, tag }) => ({ piece, tag })), [
        { piece: 0, tag: 'a' }, { piece: 1, tag: 'b' }, { piece: 2, tag: 'c' },
    ])
    assert.deepEqual(mapping.map(item => item.role), ['answer', 'draft', 'sentinel'])
})

test('沒有實時輸出時依序輸出 outcome.pieces', async () => {
    let mapping
    const chunks = await collect(streamText({
        feed: feedOf(),
        run: Promise.resolve(outcome([{ text: '一', tag: 'x' }, { text: '二', tag: 'y' }])),
        tagInfo: new Map(),
        complete: async value => { mapping = value },
    }))
    assert.deepEqual(blocks(chunks), ['一', '二'])
    assert.deepEqual(mapping.map(({ piece, tag }) => ({ piece, tag })), [{ piece: 0, tag: 'x' }, { piece: 1, tag: 'y' }])
})

test('補尾在最後，display 在補尾之後且標為 display', async () => {
    let mapping
    const chunks = await collect(streamText({
        feed: feedOf({ text: '正文', tag: 'body' }),
        run: Promise.resolve(outcome()),
        tagInfo: new Map(),
        tail: async () => ({ text: '補尾', tag: 'tail' }),
        display: async () => ({ text: '定稿', tag: 'shown' }),
        complete: async value => { mapping = value },
    }))
    assert.deepEqual(blocks(chunks), ['正文', '補尾', '定稿'])
    assert.equal(mapping[2].role, 'display')
    assert.equal(mapping[2].hookTurn, null)
})

test('沒有任何文字時補帶 tag 的空塊', async () => {
    let mapping
    const chunks = await collect(streamText({
        feed: feedOf(), run: Promise.resolve(outcome()), tagInfo: new Map(), complete: async value => { mapping = value },
    }))
    assert.deepEqual(blocks(chunks), [''])
    assert.equal(typeof mapping[0].tag, 'string')
    assert.equal(mapping[0].piece, 0)
})

test('生成期間更新的 tag 身份在 complete 時才合併', async () => {
    const feed = taggedFeed()
    const tagInfo = new Map([['draft-tag', { role: 'answer', hookTurn: 'ht-1' }]])
    let mapping
    const run = (async () => {
        feed.push({ text: '待核對', tag: 'draft-tag' })
        tagInfo.set('draft-tag', { role: 'draft', hookTurn: 'ht-1' })
        feed.close()
        return outcome()
    })()
    await collect(streamText({ feed, run, tagInfo, complete: async value => { mapping = value } }))
    assert.equal(mapping[0].role, 'draft')
})

test('run 失敗仍交已出塊身份，不調 display 且保留原錯', async () => {
    const failure = new Error('run failed')
    let mapping
    let displayed = false
    await assert.rejects(collect(streamText({
        feed: feedOf({ text: '已輸出', tag: 't' }),
        run: Promise.reject(failure),
        tagInfo: new Map(),
        display: () => { displayed = true; return null },
        complete: async value => { mapping = value },
    })), error => error === failure)
    assert.equal(displayed, false)
    assert.deepEqual(mapping.map(({ piece, tag }) => ({ piece, tag })), [{ piece: 0, tag: 't' }])
})

test('run 與 complete 都失敗時原錯誤不被覆蓋', async () => {
    const failure = new Error('run failed')
    await assert.rejects(collect(streamText({
        feed: feedOf({ text: '已輸出', tag: 't' }),
        run: Promise.reject(failure),
        tagInfo: new Map(),
        complete: async () => { throw new Error('complete failed') },
    })), error => error === failure)
})

test('先交文字塊，再交用量，最後 finish', async () => {
    const chunks = await collect(streamText({
        feed: feedOf({ text: '文字', tag: 't' }),
        run: Promise.resolve(outcome([], '', { inputTokens: 2 })),
        tagInfo: new Map(),
        complete: async () => {},
    }))
    assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
    assert.deepEqual(chunks.at(-2), { type: 'usage', usage: { inputTokens: 2 } })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})
