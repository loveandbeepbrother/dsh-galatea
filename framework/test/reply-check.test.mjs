/**
 * 回复前核对断言：判定、来源、中途发出的话、汇总和经历库的核对记录；草稿是否发出由核心记录的段身份表示。
 * 例句都是编造的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { STOP_SENTINEL } from '../core/hooks.js'
import { createProvenance } from '../core/provenance.js'
import { DEFAULT_CHECK_HINT, DEFAULT_CHECK_WORDS, checkWords, inputSource, midTurnSends, spread, summarize } from '../search/check.js'
import * as ExperienceModule from '../experience/index.js'
import * as SearchModule from '../search/index.js'
import { createUserMessage, makeHarness, textReply, waitFor } from './harness.mjs'

/** 经工具端点调一个工具（端点按会话发，和“接真模块”那条同一个办法）。 */
async function toolCaller(h) {
    const endpoints = {}
    return async (id, name, args) => {
        endpoints[id] ??= await h.ctx.core.toolEndpoint.open(id)
        const response = await fetch(endpoints[id].url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoints[id].token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const body = JSON.parse(await response.text())
        if (body.error !== undefined) return { error: body.error.message }
        const text = body.result.content[0].text
        return body.result.isError ? { error: text } : JSON.parse(text)
    }
}

test('判定：命中说现状的词；更长的词里的不重复算；不发、等待、空回复不判', () => {
    assert.deepEqual(checkWords('灯笼那批还没做，花园的方案没定过。'), ['还没做', '没定过'], '“没做”只出现在“还没做”里，不另算')
    assert.deepEqual(checkWords('方案没定过，预算也没定。'), ['没定', '没定过'], '另外单独出现的“没定”照算')
    assert.deepEqual(checkWords('那个页面现在连不上。'), ['连不上'])
    assert.deepEqual(checkWords('好的，明天见。'), [])
    assert.equal(checkWords('[不发]'), null)
    assert.equal(checkWords(' 【等待】 '), null)
    assert.equal(checkWords(''), null)
    assert.ok(!DEFAULT_CHECK_WORDS.includes('还没'), '单独的“还没”太泛，不在默认词表里')
    assert.ok(!DEFAULT_CHECK_HINT.includes('{'), '要求里不写命中的词')
    assert.match(DEFAULT_CHECK_HINT, /核对完原稿不用改就只写 \[照发\]；要改就写改好的整段回复，不带标记。/, '照发只写标记，改稿不带标记')
})

const input = source => ({ type: 'user/message', data: { source: { ...source, intent: 'prompt' }, content: [] } })
const context = { type: 'user/message', data: { source: { kind: 'time-context' }, content: [] } }

test('来源：只看最后一轮；有本人的话算 user，转来的算 peer，其余算 system', () => {
    const start = { type: 'turn/start', data: { turn: 2 } }
    const { resolve } = createProvenance({
        readEvents: async () => [],
        declarationOf: kind => kind === 'schedule' ? { speaker: { kind: 'program', plugin: 'schedule' } } : undefined,
    })
    const user = { kind: 'user' }
    const owner = input({ kind: 'user', principal: { kind: 'owner' } })
    const session = input({ kind: 'agent-message', senderSessionId: 'work', speaker: user })
    const legacy = input({ kind: 'user', speaker: user })
    const nonOwner = input({ kind: 'user', principal: { kind: 'account' }, speaker: user })
    const hostOwner = input({ kind: 'user', speakerOrigin: 'host', speaker: user })
    const party = input({ kind: 'user', speakerOrigin: 'host', speaker: { kind: 'party', exit: 'group' } })
    assert.throws(() => inputSource([]), { name: 'TypeError', message: /需要 resolve/ })
    assert.equal(inputSource([owner, start, session, context, legacy, nonOwner], { resolve }), 'peer')
    assert.equal(inputSource([start, session, owner], { resolve }), 'user')
    assert.equal(inputSource([start, hostOwner], { resolve }), 'user')
    assert.equal(inputSource([start, input({ kind: 'schedule' })], { resolve }), 'system')
    assert.equal(inputSource([start, input({ kind: 'subagent-settled', senderSessionId: 'work', speaker: user })], { resolve }), 'system')
    assert.equal(inputSource([start, legacy, nonOwner, party], { resolve }), 'system')
    assert.equal(inputSource([start, context], { resolve }), 'unknown')
})

test('中途经渠道发出去的话：数条数和带词的条数，只看最后一轮', () => {
    const send = text => ({ type: 'tool-call', name: 'mcp__dsh__assistant_channel_send', arguments: { text } })
    const events = [
        { type: 'turn/start', data: {} },
        { type: 'assistant/message', data: { message: { content: [send('旧的一轮')] } } },
        { type: 'turn/start', data: {} },
        { type: 'assistant/message', data: { message: { content: [send('先说一声：风车那件已部署。'), send('稍等'), { type: 'tool-call', name: 'Read', arguments: {} }] } } },
    ]
    assert.deepEqual(midTurnSends(events), { sends: 2, withWords: 1 })
})

test('汇总：触发率、改稿率、各词、分阶段 token 的中位数、P90 和总量', () => {
    const usage = (draft, check) => JSON.stringify({
        draft: { requests: 1, inputTokens: 1, outputTokens: draft, cacheReadTokens: 100, cacheWriteTokens: 0 },
        check: { requests: 2, inputTokens: 2, outputTokens: check, cacheReadTokens: 300, cacheWriteTokens: 5 },
    })
    const row = (fields) => ({ source: 'user', triggered: 0, words: '[]', outcome: 'none', duration_ms: 0, usage: null, ok: 1, mid_sends: 0, mid_sends_hit: 0, ...fields })
    const rows = [
        row({}), row({}), row({ source: 'peer', mid_sends: 1, mid_sends_hit: 1 }),
        row({ triggered: 1, words: '["已部署"]', outcome: 'pass', duration_ms: 4000, usage: usage(10, 5) }),
        row({ triggered: 1, words: '["已部署","没做"]', outcome: 'revised', duration_ms: 9000, usage: usage(20, 300) }),
        row({ triggered: 1, source: 'peer', words: '["没做"]', outcome: 'empty', duration_ms: 6000, usage: null }),
    ]
    const summary = summarize(rows)
    assert.equal(summary.judged, 6)
    assert.equal(summary.triggered, 3)
    assert.equal(summary.triggerRate, 0.5)
    assert.equal(summary.revised, 1)
    assert.equal(summary.reviseRate, 1 / 3)
    assert.deepEqual(summary.words, { 已部署: { triggered: 2, revised: 1 }, 没做: { triggered: 2, revised: 1 } })
    assert.deepEqual(summary.durationMs, { count: 3, median: 6000, p90: 9000, total: 19000 })
    assert.deepEqual(summary.tokens.check.outputTokens, { count: 2, median: 5, p90: 300, total: 305 })
    assert.equal(summary.usageMissing, 1)
    assert.deepEqual(summary.bySource.peer, { judged: 2, triggered: 1, revised: 0 })
    assert.deepEqual(summary.uncovered, { sends: 1, withWords: 1 })
    assert.equal(spread([]), null)
})

test('接真模块：只给中枢挂检查；拦下要求不写命中词；每轮记一行，经工具能汇总、列、读原文；项目会话调不了', async (t) => {
    const h = await makeHarness(t, { controller: true })
    const dir = await mkdtemp(join(tmpdir(), 'reply-check-'))
    const fibers = []
    t.after(async () => {
        for (const fiber of fibers) await fiber.dispose()
        await new Promise(resolve => setTimeout(resolve, 50))
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    const agent = await h.createSession('main', { cwd: content })
    await h.createSession('worker', { cwd: content })
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    fibers.push(await h.ctx.plugin(ExperienceModule, { archiveFile: join(dir, 'experience.sqlite') }))
    fibers.push(await h.ctx.plugin({
        name: 'search-under-test',
        inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(dir, 'search.sqlite') }), { autoStart: false }),
    }))
    const hooks = h.ctx.core.hooks
    /** 一轮从开始到结束：先取这一轮的编号，再走轮末、结算两个时机（执行方就是这么调的）。 */
    const runTurnEnd = (sessionId, turn, draft) => hooks.run('turnEnd', { sessionId, executor: 'test', turn, draft, origin: 'request', blocked: [] })
    const runTurnSettled = (sessionId, turn, record) => hooks.run('turnSettled', { sessionId, executor: 'test', turn, record })

    assert.deepEqual(await runTurnEnd('worker', hooks.beginTurn('worker'), '风车那件还没修。'), {}, '项目会话不查')
    // 这两轮只是为了让日志里有这一轮的输入，好按它认来源；原生轮现在也走回复前核对，回 [不发]（核对不记的回复）才不另记一行。
    h.adapter.scripts.push(() => textReply('[不发]'))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '风车那件怎么样了' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds('main')).length >= 1, '这一轮跑完')

    const turn = hooks.beginTurn('main')
    const verdict = await runTurnEnd('main', turn, '风车那件还没修，备件没定过。')
    assert.equal(verdict.sentinel, true)
    assert.ok(verdict.continue.includes(DEFAULT_CHECK_HINT), '要求里不写命中的词')
    assert.deepEqual(verdict.checks, [{ id: 'reply-check', data: { words: ['还没修', '没定过'] } }])
    const block = { at: 1000, draft: '风车那件还没修，备件没定过。', checks: verdict.checks, sentinel: true, outcome: null }
    // 结算前下一轮已经开始（排着的定时提醒接着进来）：来源要按判定时那一轮算，不能取最后一轮。
    h.adapter.scripts.push(() => textReply('[不发]'))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '定时提醒：看一眼花园' }], source: { kind: 'schedule' } }))
    await waitFor(async () => (await h.turnEnds('main')).length >= 2, '下一轮跑完')
    await runTurnSettled('main', turn, {
        sessionId: 'main', origin: 'request', ok: true, error: null, endedAt: 7000, durationMs: 6000, blocks: [block],
        toolCalls: [{ block: 1, name: 'assistant_search', input: '{"query":"风车 维修"}', refs: ['dsh:session-x:3'] }],
        final: '更正：风车 11-03 已经修好了。', outcome: 'revised', contextTokens: 120000,
        usage: { draft: { requests: 1, inputTokens: 1, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 0 }, check: { requests: 2, inputTokens: 2, outputTokens: 80, cacheReadTokens: 2000, cacheWriteTokens: 10 } },
    })
    const plain = hooks.beginTurn('main')
    assert.deepEqual(await runTurnEnd('main', plain, '好的，明天见。'), {})
    await runTurnSettled('main', plain, { sessionId: 'main', origin: 'request', ok: true, error: null, endedAt: 9000, durationMs: 0, blocks: [], toolCalls: [], final: '好的，明天见。', outcome: 'none', usage: null })
    const skipped = hooks.beginTurn('main')
    assert.deepEqual(await runTurnEnd('main', skipped, '[不发]'), {})
    await runTurnSettled('main', skipped, { sessionId: 'main', origin: 'request', ok: true, error: null, endedAt: 9500, durationMs: 0, blocks: [], toolCalls: [], final: '[不发]', outcome: 'none', usage: null })

    const endpoints = {}
    const call = async (id, name, args) => {
        endpoints[id] ??= await h.ctx.core.toolEndpoint.open(id)
        const response = await fetch(endpoints[id].url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoints[id].token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const body = JSON.parse(await response.text())
        if (body.error !== undefined) return { error: body.error.message }
        const text = body.result.content[0].text
        return body.result.isError ? { error: text } : JSON.parse(text)
    }
    const summary = await call('main', 'assistant_reply_checks', {})
    assert.equal(summary.judged, 2, '不发的那轮不记')
    assert.equal(summary.triggered, 1)
    assert.equal(summary.revised, 1)
    assert.deepEqual(summary.words, { 还没修: { triggered: 1, revised: 1 }, 没定过: { triggered: 1, revised: 1 } })
    assert.equal(summary.tokens.check.cacheReadTokens.total, 2000)
    const list = await call('main', 'assistant_reply_checks', { action: 'list', triggered: true })
    assert.equal(list.length, 1)
    const full = await call('main', 'assistant_reply_checks', { action: 'read', id: list[0].id })
    assert.equal(full.draft, '风车那件还没修，备件没定过。')
    assert.equal(full.final, '更正：风车 11-03 已经修好了。')
    assert.equal(full.source, 'user')
    assert.equal(full.context_tokens, 120000)
    assert.deepEqual(full.tool_calls.map(call => call.refs), [['dsh:session-x:3']])
    assert.match((await call('worker', 'assistant_reply_checks', {})).error ?? '', /不能调|没有|not/i, '项目会话看不到')
    assert.deepEqual(h.ctx.replyCheck.stats().judged, 2)
})

test('原生中枢：整轮被拦一次，照发以后记一行', async (t) => {
    const h = await makeHarness(t, { controller: true })
    const dir = await mkdtemp(join(tmpdir(), 'reply-check-'))
    const fibers = []
    t.after(async () => {
        for (const fiber of fibers) await fiber.dispose()
        await new Promise(resolve => setTimeout(resolve, 50))
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    const agent = await h.createSession('main', { cwd: content })
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    fibers.push(await h.ctx.plugin(ExperienceModule, { archiveFile: join(dir, 'experience.sqlite') }))
    fibers.push(await h.ctx.plugin({
        name: 'search-under-test',
        inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(dir, 'search.sqlite') }), { autoStart: false }),
    }))

    h.adapter.scripts.push(() => textReply('风车那件还没修。'), () => textReply(STOP_SENTINEL))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '风车那件修好了吗' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '这一轮跑完')
    const [end] = await h.turnEnds('main')

    assert.equal(h.adapter.requests.length, 2, '同一轮里模型被调了两次')
    assert.ok(JSON.stringify(h.adapter.requests[1].messages).includes(DEFAULT_CHECK_HINT), '第二次请求里有回复前核对的要求')
    // 拦过、照发：核心定稿的处置是 pass，读回复带着它。
    await waitFor(async () => (await h.ctx.core.outcomeOf('main', end.data.turn)).disposition === 'pass', '轮末定稿读得到')
    assert.deepEqual(await h.ctx.core.outcomeOf('main', end.data.turn), { kind: 'reply', text: '风车那件还没修。', disposition: 'pass' })

    // 结算是异步的：等记录写进去再查。
    const call = await toolCaller(h)
    let list = []
    await waitFor(async () => {
        list = await call('main', 'assistant_reply_checks', { action: 'list', triggered: true })
        return Array.isArray(list) && list.length === 1
    }, '核对记录写进去了')
    const full = await call('main', 'assistant_reply_checks', { action: 'read', id: list[0].id })
    assert.equal(full.draft, '风车那件还没修。')
    assert.equal(full.outcome, 'pass')
    assert.equal(full.final, '风车那件还没修。')
    assert.equal(full.blocks[0].outcome, 'pass')
    assert.ok(full.usage !== null, '用量不是 null')
    assert.ok(full.usage.draft.requests >= 1 && full.usage.check.requests >= 1, '用量分了 draft、check 两段')
})

test('上一轮的结算晚于下一轮的判定：两轮各记各的', async (t) => {
    const h = await makeHarness(t, { controller: true })
    const dir = await mkdtemp(join(tmpdir(), 'reply-check-'))
    const fibers = []
    t.after(async () => {
        for (const fiber of fibers) await fiber.dispose()
        await new Promise(resolve => setTimeout(resolve, 50))
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    await h.createSession('main', { cwd: content })
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    fibers.push(await h.ctx.plugin(ExperienceModule, { archiveFile: join(dir, 'experience.sqlite') }))
    fibers.push(await h.ctx.plugin({
        name: 'search-under-test',
        inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(dir, 'search.sqlite') }), { autoStart: false }),
    }))
    const hooks = h.ctx.core.hooks
    const runTurnEnd = (turn, draft) => hooks.run('turnEnd', { sessionId: 'main', executor: 'test', turn, draft, origin: 'request', blocked: [] })
    const settleRecord = (endedAt, draft, blocks) => ({
        sessionId: 'main', origin: 'request', ok: true, error: null, endedAt, durationMs: 0, blocks, toolCalls: [],
        final: draft, outcome: blocks.length === 0 ? 'none' : 'pass', usage: null,
    })

    // A 先开始，B 在 A 结算之前开始（执行方要先读会话记录算用量，A 的结算晚到）。
    const a = hooks.beginTurn('main')
    const verdict = await runTurnEnd(a, '风车那件还没修。')
    assert.equal(verdict.sentinel, true)
    const b = hooks.beginTurn('main')
    assert.deepEqual(await runTurnEnd(b, '好的，明天见。'), {}, 'B 没有说现状的话')
    await hooks.run('turnSettled', { sessionId: 'main', executor: 'test', turn: a, record: settleRecord(7000, '风车那件还没修。', [
        { at: 1000, draft: '风车那件还没修。', checks: verdict.checks, sentinel: true, outcome: 'pass' },
    ]) })
    await hooks.run('turnSettled', { sessionId: 'main', executor: 'test', turn: b, record: settleRecord(8000, '好的，明天见。', []) })

    const call = await toolCaller(h)
    const list = await call('main', 'assistant_reply_checks', { action: 'list' })
    assert.equal(list.length, 2, '两轮各记一行')
    const first = await call('main', 'assistant_reply_checks', { action: 'read', id: list[0].id })
    const second = await call('main', 'assistant_reply_checks', { action: 'read', id: list[1].id })
    assert.equal(first.triggered, 1)
    assert.equal(first.draft, '风车那件还没修。')
    assert.equal(second.triggered, 0)
})

test('核心段身份：被拦回复的草稿按实际段身份记录，不靠说明段标记', async (t) => {
    const h = await makeHarness(t)
    const hookTurn = h.ctx.core.hooks.beginTurn('main')
    await h.ctx.core.hooks.segments('main', {
        turn: 1,
        step: 2,
        pieces: [{ piece: null, role: 'draft', hookTurn }],
    })
    assert.deepEqual(await h.ctx.core.replyPiecesOf('main', 1), [
        { piece: null, role: 'draft', hookTurn, step: 2 },
    ])
})
