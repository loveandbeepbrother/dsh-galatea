/** 核心回复记录：使用真实存储域验证内存、持久化、绑定与段身份。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId, createUserMessage, makeHarness, textReply, waitFor } from './harness.mjs'
import { defaultReply } from '../core/outcome.js'
import { createReplies, repliesDomainSpec } from '../core/replies.js'

const scratch = tmpdir()
const makeDomain = async (t) => {
    await mkdir(scratch, { recursive: true })
    const root = await mkdtemp(join(scratch, 'core-replies-'))
    // 不装核心：核心装上时自己会打开回复域，这里要单独打开同一个域测 replies 本身。
    const h = await makeHarness(t, { root: join(root, 'harness'), core: false })
    const domain = await h.ctx.storageDomain.open(repliesDomainSpec)
    t.after(async () => {
        await domain.close?.()
        // Windows 上刚关掉的存储文件可能还被占一会儿（杀毒扫描等），照 harness 自己的清理一样重试。
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    })
    return { h, domain, root }
}
const check = { kind: 'block', at: 1, draft: '草稿', hits: [{ id: 'x', reason: '原因', sentinel: false, data: null }], sentinel: false, reason: '重写', policy: { unresolvedReply: 'mark', unresolvedPrefix: '标记', withheldNotice: '不发' } }
const decision = { text: '定稿', disposition: 'revised', silent: false, withheld: false, policy: check.policy }

test('recordCheck 先可从内存读取，重新打开域后仍可读取', async t => {
    const { h, domain } = await makeDomain(t)
    const replies = createReplies(domain, { report: () => {}, sleep: async () => {} })
    replies.beginHook('s', 'ht-one')
    const hookTable = domain.table('hook_turns')
    const put = hookTable.put.bind(hookTable)
    let resume
    hookTable.put = async (...args) => { await new Promise(resolve => { resume = resolve }); return put(...args) }
    const writing = replies.recordCheck('s', 'ht-one', check, decision)
    while (!resume) await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(replies.hookRecord('s', 'ht-one'), { checks: [check], decision })
    resume()
    assert.deepEqual(await writing, { persisted: true, quarantined: false })
    hookTable.put = put
    await domain.close?.()
    const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
    assert.deepEqual(reopened.table('hook_turns').get([...reopened.table('hook_turns').entries()][0][0]).checks, [check])
    await reopened.close?.()
})

test('bindTurn 按合同保留丢失、缺失、重复、排序与副本语义', async t => {
    const { domain } = await makeDomain(t)
    const reports = []
    const replies = createReplies(domain, { report: (kind, detail) => reports.push({ kind, detail }), sleep: async () => {} })
    replies.beginHook('s', 'ht-a')
    await replies.recordCheck('s', 'ht-a', check, decision)
    const a = await replies.bindTurn('s', 'ht-a', { turn: 4, role: 'recalled' })
    assert.equal(a.bound, true)
    assert.deepEqual(a.record, { checks: [check], decision })
    a.record.checks.length = 0
    await replies.bindTurn('s', 'ht-a', { turn: 4, role: 'recalled' })
    await replies.bindTurn('s', 'ht-a', { turn: 4, role: 'answer' })
    const missing = await replies.bindTurn('s', 'ht-missing', { turn: 4, role: 'answer' })
    assert.equal(missing.bound, true)
    const lost = await replies.bindTurn('s', null, { turn: 4, role: 'recalled', lostKey: 'cache-lost' })
    assert.equal(lost.bound, true)
    const row = [...domain.table('turns').entries()].map(([, value]) => value)[0]
    assert.deepEqual(row.candidates.map(item => item.role), ['recalled', 'recalled', 'answer', 'answer'])
    assert.equal(row.candidates.filter(item => item.key === 'ht-a').length, 2)
    assert.equal(row.candidates.find(item => item.key === 'ht-missing').missing, true)
    assert.equal(row.candidates.find(item => item.key === 'cache-lost').lost, true)
    assert.deepEqual([...domain.table('hook_turns').entries()][0][1].bindings, [{ turn: 4, role: 'recalled' }, { turn: 4, role: 'answer' }])
    assert.ok(reports.some(item => item.kind === 'core/reply-recalled-lost'))
    assert.ok(reports.some(item => item.kind === 'core/reply-record-missing'))
    assert.equal((await replies.bindTurn('s', 'bad', { turn: null, role: 'answer' })).bound, false)
    assert.ok(reports.some(item => item.kind === 'core/reply-turn-unbound'))
})

test('segments 整步替换、拒绝混合身份，返回对象均为副本', async t => {
    const { domain } = await makeDomain(t)
    const replies = createReplies(domain, { report: () => {}, sleep: async () => {} })
    await replies.segments('s', { turn: 2, step: 1, pieces: [{ piece: 0, role: 'answer', hookTurn: null }] })
    await replies.segments('s', { turn: 2, step: 1, pieces: [{ piece: 2, role: 'draft', hookTurn: 'ht-x' }] })
    assert.deepEqual(await replies.piecesOf('s', 2), [{ piece: 2, role: 'draft', hookTurn: 'ht-x', step: 1 }])
    const copy = await replies.piecesOf('s', 2)
    copy[0].role = 'answer'
    assert.equal((await replies.piecesOf('s', 2))[0].role, 'draft')
    await assert.rejects(replies.segments('s', { turn: 2, step: 1, pieces: [{ piece: null, role: 'draft', hookTurn: 'ht-x' }, { piece: 1, role: 'answer', hookTurn: null }] }), TypeError)
    await assert.rejects(replies.segments('s', { turn: 2, step: 1, pieces: [{ piece: 0, role: 'answer', hookTurn: null, extra: true }] }), TypeError)
})

test('消费段无 Stop 候选也持久保留，重启读最后回答；真空与明确不发的对账决定不同', async t => {
    const { h, domain } = await makeDomain(t)
    const replies = createReplies(domain)
    const cases = [
        ['最后回答', { kind: 'reply', text: '最后回答' }, null],
        ['', { kind: 'silent' }, null],
        ['[不发]', { kind: 'silent' }, { kind: 'silent' }],
        ['[等待]', { kind: 'wait' }, { kind: 'wait' }],
    ]
    const eventsOf = (turn, text) => [
        { type: 'assistant/message', data: { turn, step: 1, message: { content: [{ type: 'text', text }] } } },
        { type: 'assistant/message', data: { turn, step: 2, message: { content: [{ type: 'text', text: '' }] } } },
        { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
    ]
    for (const [turn, [text, expected, decision]] of cases.entries()) {
        const events = eventsOf(turn, text)
        await replies.segments('s', { turn, step: 2, pieces: [{ piece: 0, role: 'input-consumed', hookTurn: null }] })
        assert.deepEqual(await replies.replyOf('s', turn, events), expected)
        assert.deepEqual(await replies.decisionOf('s', turn, events), decision)
        assert.equal((await replies.finishTurn('s', turn, { events })).terminal, true)
    }
    await domain.close?.()
    const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
    const cold = createReplies(reopened)
    for (const [turn, [text, expected, decision]] of cases.entries()) {
        const events = eventsOf(turn, text)
        assert.deepEqual(await cold.replyOf('s', turn, events), expected)
        assert.deepEqual(await cold.decisionOf('s', turn, events), decision)
        assert.deepEqual(await cold.piecesOf('s', turn), [{ step: 2, piece: 0, role: 'input-consumed', hookTurn: null }])
    }
    await reopened.close?.()
})

test('钩子记录写失败且绑定候选无副本时，绑定轮标记 incomplete', async t => {
    const { domain } = await makeDomain(t)
    const reports = []
    const replies = createReplies(domain, { report: (kind, info) => reports.push({ kind, info }), sleep: async () => {} })
    replies.beginHook('s', 'ht-incomplete')
    await replies.bindTurn('s', 'ht-incomplete', { turn: 8, role: 'answer' })
    const hookTable = domain.table('hook_turns')
    hookTable.put = async () => { throw new Error('写入失败') }
    const result = await replies.recordCheck('s', 'ht-incomplete', check)
    assert.equal(result.persisted, false)
    assert.equal([...domain.table('turns').entries()][0][1].incomplete, true)
    assert.equal(reports.filter(item => item.kind === 'core/reply-record-failed').length, 1)
})

const eventsFor = (turn, reason = 'completed', text = '最后回复') => [
    { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } },
    { type: 'turn/end', data: { turn, reason: { kind: reason } } },
]

test('failed-only 候选没有定稿时，replyOf 按默认末块读取', async t => {
    const { h, domain } = await makeDomain(t)
    const reports = []
    const replies = createReplies(domain, { readEvents: async () => [], report: kind => reports.push(kind), sleep: async () => {} })
    const failed = { kind: 'failed', at: 1, event: 'turnEnd', executor: 'development_fake', stage: 'judge', error: '核对失败' }
    replies.beginHook('s', 'ht-failed-only')
    await replies.recordCheck('s', 'ht-failed-only', failed)
    assert.deepEqual(replies.hookRecord('s', 'ht-failed-only'), { checks: [failed], decision: null })
    assert.equal((await replies.bindTurn('s', 'ht-failed-only', { turn: 50, role: 'answer' })).bound, true)
    const events = eventsFor(50, 'completed', '默认末块')
    events[0].data.message.content.unshift({ type: 'text', text: '不是回复的前块' })
    const expected = { kind: 'reply', text: '默认末块' }
    assert.deepEqual(await replies.replyOf('s', 50, events), expected)
    await replies.markSettled('s', 'ht-failed-only')
    assert.deepEqual(await replies.finishTurn('s', 50, { events }), { terminal: true })
    assert.deepEqual(await replies.replyOf('s', 50, events), expected)
    await domain.close?.()
    const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
    const cold = createReplies(reopened, { readEvents: async () => events, report: kind => reports.push(kind), sleep: async () => {} })
    await cold.recover()
    assert.deepEqual(await cold.replyOf('s', 50), expected)
    assert.deepEqual(reports, [], '已知核对失败不报定稿或记录缺失')
    await reopened.close?.()
})

test('bindTurn 拒绑已结束 turn，报告且不借当前开着的轮', async t => {
    const { domain } = await makeDomain(t)
    const reports = []
    const events = [...eventsFor(51), { type: 'turn/start', data: { turn: 52 } }]
    const replies = createReplies(domain, { readEvents: async () => events, report: (kind, detail) => reports.push({ kind, detail }), sleep: async () => {} })
    await replies.bindTurn('s', 'ht-current', { turn: 52, role: 'answer', record: { checks: [check], decision: { ...decision, text: '当前轮定稿' } } })
    replies.beginHook('s', 'ht-ended')
    await replies.recordCheck('s', 'ht-ended', check, decision)
    const before = [...domain.table('turns').entries()]
    assert.deepEqual(await replies.bindTurn('s', 'ht-ended', { turn: 51, role: 'answer' }), { bound: false, persisted: false, record: null })
    assert.equal(reports.length, 1)
    assert.equal(reports[0].kind, 'core/reply-turn-unbound')
    assert.deepEqual({ sessionId: reports[0].detail.sessionId, turn: reports[0].detail.turn, hookTurn: reports[0].detail.hookTurn }, { sessionId: 's', turn: 51, hookTurn: 'ht-ended' })
    assert.match(reports[0].detail.text, /已结束/)
    assert.deepEqual([...domain.table('turns').entries()], before, '既不创建已结束轮的候选，也不改绑到当前轮')
    const hook = [...domain.table('hook_turns').entries()].map(([, row]) => row).find(row => row.hookTurn === 'ht-ended')
    assert.deepEqual(hook.bindings, [])
    assert.equal(hook.ownership, 'unbound')
    assert.deepEqual(replies.hookRecord('s', 'ht-ended'), { checks: [check], decision }, '拒绑仍保留钩子记录')
    assert.deepEqual(await replies.replyOf('s', 51), { kind: 'reply', text: '最后回复' })
    assert.deepEqual(await replies.replyOf('s', 52, eventsFor(52)), { kind: 'reply', text: '当前轮定稿', disposition: 'revised' })
})

test('recalled-only 两份不同定稿且没有作答时，选最后一份取回', async t => {
    const { h, domain } = await makeDomain(t)
    const replies = createReplies(domain, { readEvents: async () => [], report: () => {}, sleep: async () => {} })
    for (const [hookTurn, text] of [['ht-recalled-first', '前一份定稿'], ['ht-recalled-last', '后一份定稿']]) {
        assert.equal((await replies.bindTurn('s', hookTurn, { turn: 53, role: 'recalled', record: { checks: [check], decision: { ...decision, text } } })).bound, true)
    }
    const candidates = [...domain.table('turns').entries()][0][1].candidates
    assert.deepEqual(candidates.map(item => [item.role, item.record.decision.text]), [['recalled', '前一份定稿'], ['recalled', '后一份定稿']])
    const events = eventsFor(53, 'completed', '默认末块也不是定稿')
    const expected = { kind: 'reply', text: '后一份定稿', disposition: 'revised' }
    assert.deepEqual(await replies.replyOf('s', 53, events), expected)
    assert.deepEqual(await replies.finishTurn('s', 53, { events, skipSettled: true }), { terminal: true })
    assert.deepEqual(await replies.replyOf('s', 53, events), expected)
    await domain.close?.()
    const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
    const cold = createReplies(reopened, { readEvents: async () => events, report: () => {}, sleep: async () => {} })
    await cold.recover()
    assert.deepEqual(await cold.replyOf('s', 53), expected)
    await reopened.close?.()
})

test('fork 不复制父会话回复记录，继承的被拦轮按默认读法而非父定稿读取', async t => {
    const h = await makeHarness(t, { coreConfig: { hooks: { unresolvedReply: 'mark', unresolvedPrefix: '核对未通过', withheldNotice: '扣下' } } })
    const parent = await h.createSession('reply-parent')
    h.ctx.core.hooks.on('turnEnd', () => ({ reason: '必须重写', sentinel: false }), { id: 'fork-check' })
    h.adapter.scripts.push(() => textReply('父会话原稿'), () => textReply('[照发]'), () => textReply('[照发]'))
    parent.followup(createUserMessage({ content: [{ type: 'text', text: '提问' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds('reply-parent')).length === 1, '父会话被拦的轮结束')
    const [end] = await h.turnEnds('reply-parent')
    const turn = end.data.turn
    const parentReply = { kind: 'reply', text: '核对未通过\n父会话原稿', disposition: 'unresolved' }
    assert.deepEqual(await h.ctx.core.replyOf('reply-parent', turn), parentReply)
    assert.equal(await h.ctx.sessions.flush(parent.session), true, '父会话已持久')
    const fork = h.ctx.sessions.fork(parent.session, undefined, SessionId('reply-fork'))
    assert.equal(await h.ctx.sessions.flush(fork), true, '真实分叉已持久')
    const inheritedEvents = await h.events('reply-fork')
    assert.ok(inheritedEvents.some(event => event.type === 'turn/end' && event.data.turn === turn), '确实读到了继承轮')
    // 连续两次照发时，默认读法沿用被拦的原稿（照发那一段不算草稿）；父会话仍保留带提示的定稿。
    const expected = { kind: 'reply', text: '父会话原稿' }
    assert.deepEqual(defaultReply(inheritedEvents, turn), expected, '继承轮按默认末块读取')
    const inheritedReply = await h.ctx.core.replyOf('reply-fork', turn)
    assert.deepEqual(inheritedReply, expected)
    assert.notEqual(inheritedReply.text, parentReply.text, '不借父会话的核对定稿')
    assert.deepEqual(await h.ctx.core.replyOf('reply-parent', turn), parentReply, '分叉不改变父会话定稿')
})

const policyOf = unresolvedReply => ({ unresolvedReply, unresolvedPrefix: '提示', withheldNotice: '扣下' })

test('decision、block、pass、lost、interrupted 三处回复一致', async t => {
    const cases = [
        { name: 'decision', role: 'answer', checks: [check], decision, expected: { kind: 'reply', text: '定稿', disposition: 'revised' } },
        ...['mark', 'withhold', 'draft'].map(mode => ({ name: `block-${mode}`, role: 'answer', checks: [{ ...check, policy: policyOf(mode) }], expected: mode === 'withhold' ? { kind: 'withheld', notice: '扣下', disposition: 'unresolved' } : { kind: 'reply', text: mode === 'mark' ? '提示\n草稿' : '草稿', disposition: 'unresolved' } })),
        { name: 'pass', role: 'answer', checks: [{ kind: 'pass', at: 1, draft: 'x', judged: [] }], expected: { kind: 'reply', text: '最后回复' } },
        { name: 'lost', lost: true, expected: { kind: 'reply', text: '最后回复' } },
        { name: 'interrupted', role: 'answer', checks: [check], decision, reason: 'interrupted', expected: { kind: 'unavailable', cause: 'interrupted' } },
    ]
    for (const [index, item] of cases.entries()) {
        const { h, domain } = await makeDomain(t)
        const turn = 70 + index
        const events = eventsFor(turn, item.reason ?? 'completed')
        let currentEvents = []
        const replies = createReplies(domain, { readEvents: async () => currentEvents, report: () => {}, sleep: async () => {} })
        if (item.lost) {
            await replies.bindTurn('s', null, { turn, role: 'recalled', lostKey: `lost-${item.name}` })
        } else {
            const hookTurn = `ht-consistency-${item.name}`
            replies.beginHook('s', hookTurn)
            for (const entry of item.checks) await replies.recordCheck('s', hookTurn, entry, item.decision ?? null)
            await replies.bindTurn('s', hookTurn, { turn, role: item.role })
            await replies.markSettled('s', hookTurn)
        }
        await replies.segments('s', { turn, step: 0, pieces: [{ piece: 0, role: 'draft', hookTurn: null }] })
        currentEvents = events
        const before = await replies.replyOf('s', turn, events)
        assert.deepEqual(before, item.expected, item.name)
        if (index === 0) {
            assert.equal([...domain.table('turns').entries()][0][1].final, null, item.name)
        } else {
            assert.deepEqual(await replies.finishTurn('s', turn), { terminal: true }, item.name)
        }
        await domain.close?.()
        const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
        const recovered = createReplies(reopened, { readEvents: async () => events, report: () => {}, sleep: async () => {} })
        await recovered.recover()
        if (index === 0) assert.ok([...reopened.table('turns').entries()][0][1].final, item.name)
        assert.deepEqual(await recovered.replyOf('s', turn, events), before, item.name)
        await reopened.close?.()
    }
})

test('settle 区分未结束、事件不可读、中止、标记分类和截断', async t => {
    const { domain } = await makeDomain(t)
    const reports = []
    const replies = createReplies(domain, { readEvents: async () => { throw new Error('unreadable') }, report: kind => reports.push(kind), sleep: async () => {} })
    assert.deepEqual((await replies.settle('s', 1, [])).reply, { kind: 'open' })
    assert.deepEqual((await replies.settle('s', 1)).reply, { kind: 'unavailable', cause: 'events-unreadable' })
    assert.ok(reports.includes('core/reply-events-unreadable'))
    assert.deepEqual((await replies.settle('s', 1, eventsFor(1, 'interrupted'))).reply, { kind: 'unavailable', cause: 'interrupted' })
    assert.deepEqual((await replies.settle('s', 2, eventsFor(2, 'completed', '[不发]'))).reply, { kind: 'silent' })
    assert.deepEqual((await replies.settle('s', 3, eventsFor(3, 'completed', '[等待]'))).reply, { kind: 'wait' })
    assert.deepEqual((await replies.settle('s', 4, eventsFor(4, 'max-tokens', '半截'))).reply, { kind: 'reply', text: '半截', truncated: true })
})

test('轮末未结算不删记录，审核交付后自动终结；结束原因优先于定稿', async t => {
    const { domain } = await makeDomain(t)
    const events = eventsFor(5, 'interrupted')
    let currentEvents = []
    const replies = createReplies(domain, { readEvents: async () => currentEvents, report: () => {}, sleep: async () => {} })
    replies.beginHook('s', 'ht-wait')
    await replies.recordCheck('s', 'ht-wait', check, decision)
    await replies.bindTurn('s', 'ht-wait', { turn: 5, role: 'answer' })
    await replies.segments('s', { turn: 5, step: 0, pieces: [{ piece: 0, role: 'draft', hookTurn: 'ht-wait' }] })
    currentEvents = events
    assert.deepEqual(await replies.finishTurn('s', 5), { terminal: false })
    assert.equal([...domain.table('turns').entries()].length, 1)
    await replies.markSettled('s', 'ht-wait')
    const tr = [...domain.table('turns').entries()][0][1]
    assert.equal(tr.final.cause, 'interrupted')
    assert.deepEqual(await replies.replyOf('s', 5, events), { kind: 'unavailable', cause: 'interrupted' })
})

test('最后一个候选决定回复，冷读前序缺记录只报告不改变回复', async t => {
    const { h, domain } = await makeDomain(t)
    const events = eventsFor(9)
    const reports = []
    const replies = createReplies(domain, { readEvents: async () => [], report: (kind, detail) => reports.push({ kind, detail }), sleep: async () => {} })
    await replies.bindTurn('s', 'ht-missing-first', { turn: 9, role: 'recalled' })
    replies.beginHook('s', 'ht-good-last')
    await replies.recordCheck('s', 'ht-good-last', { kind: 'pass', at: 2, draft: 'x', judged: [] }, decision)
    await replies.bindTurn('s', 'ht-good-last', { turn: 9, role: 'answer' })
    const settled = await replies.settle('s', 9, events)
    assert.deepEqual(settled.reply, { kind: 'reply', text: '定稿', disposition: 'revised' })
    assert.equal(settled.clean, false)
    assert.deepEqual(await replies.finishTurn('s', 9, { events, skipSettled: true }), { terminal: true })
    reports.length = 0
    assert.deepEqual(await replies.replyOf('s', 9, events), settled.reply)
    assert.deepEqual(await replies.replyOf('s', 9, events), settled.reply)
    assert.equal(reports.filter(item => item.kind === 'core/reply-record-missing').length, 0)
    const lastMissing = await replies.bindTurn('s', 'ht-missing-last', { turn: 10, role: 'answer' })
    assert.equal(lastMissing.bound, true)
    assert.deepEqual((await replies.settle('s', 10, eventsFor(10))).reply, { kind: 'unavailable', cause: 'record-missing' })
    reports.length = 0
    await domain.close?.()
    const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
    const cold = createReplies(reopened, { readEvents: async () => [], report: (kind, detail) => reports.push({ kind, detail }), sleep: async () => {} })
    assert.deepEqual((await cold.settle('s', 9, events)).reply, settled.reply)
    assert.equal(reports.filter(item => item.kind === 'core/reply-record-missing').length, 0)
    await reopened.close?.()
})

test('没有 decision 时按最后一个 block 的冻结策略处理', async t => {
    const { domain } = await makeDomain(t)
    const reports = []
    const replies = createReplies(domain, { readEvents: async () => [], report: kind => reports.push(kind), sleep: async () => {} })
    replies.beginHook('s', 'ht-no-decision')
    await replies.recordCheck('s', 'ht-no-decision', { ...check, draft: '早期草稿', policy: policyOf('draft') })
    await replies.recordCheck('s', 'ht-no-decision', { ...check, draft: '最后草稿', policy: policyOf('withhold') })
    await replies.bindTurn('s', 'ht-no-decision', { turn: 11, role: 'answer' })
    assert.deepEqual(await replies.replyOf('s', 11, eventsFor(11)), { kind: 'withheld', notice: '扣下', disposition: 'unresolved' })
    assert.ok(reports.includes('core/reply-decision-missing'))
})

test('final 写入失败后重试成功才清理段与钩子记录，重开后回复一致', async t => {
    const { h, domain } = await makeDomain(t)
    const events = eventsFor(30)
    let currentEvents = []
    const replies = createReplies(domain, { readEvents: async () => currentEvents, report: () => {}, sleep: async () => {} })
    replies.beginHook('s', 'ht-retry-final')
    await replies.recordCheck('s', 'ht-retry-final', check, decision)
    await replies.bindTurn('s', 'ht-retry-final', { turn: 30, role: 'answer' })
    await replies.segments('s', { turn: 30, step: 0, pieces: [{ piece: 0, role: 'draft', hookTurn: 'ht-retry-final' }] })
    await replies.markSettled('s', 'ht-retry-final')
    currentEvents = events
    const turns = domain.table('turns')
    const put = turns.put.bind(turns)
    turns.put = async () => { throw new Error('final write failed') }
    assert.deepEqual(await replies.finishTurn('s', 30), { terminal: false })
    assert.equal([...domain.table('segments').entries()].length, 1)
    assert.equal([...domain.table('hook_turns').entries()].length, 1)
    turns.put = put
    assert.deepEqual(await replies.finishTurn('s', 30), { terminal: true })
    const beforeRestart = await replies.replyOf('s', 30, events)
    await domain.close?.()
    const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
    const recovered = createReplies(reopened, { readEvents: async () => events, report: () => {}, sleep: async () => {} })
    await recovered.recover()
    assert.deepEqual(await recovered.replyOf('s', 30, events), beforeRestart)
    await reopened.close?.()
})

test('已有 turns 的候选更新及 final 写失败，补写 incomplete 不自锁且重启不读旧候选', { timeout: 5000 }, async t => {
    const { h, domain } = await makeDomain(t)
    const events = eventsFor(14)
    const replies = createReplies(domain, { readEvents: async () => [], report: () => {}, sleep: async () => {} })
    const record = text => ({ checks: [check], decision: { ...decision, text } })
    await replies.bindTurn('s', 'ht-old-a', { turn: 14, role: 'answer', record: record('A') })
    const turns = domain.table('turns')
    const put = turns.put.bind(turns)
    assert.equal([...turns.entries()][0][1].incomplete, false)
    turns.put = async (key, value) => {
        // 普通更新和 final 均写失败，只有 incomplete 补写还能落盘。
        if (!value.incomplete || value.final !== null) throw new Error('update write failed')
        return put(key, value)
    }
    assert.equal((await replies.bindTurn('s', 'ht-new-b', { turn: 14, role: 'answer', record: record('B') })).persisted, false)
    const expected = { kind: 'reply', text: 'B', disposition: 'revised' }
    assert.deepEqual(await replies.replyOf('s', 14, events), expected)
    assert.deepEqual(await replies.finishTurn('s', 14, { events, skipSettled: true }), { terminal: false })
    assert.deepEqual(await replies.replyOf('s', 14, events), expected)
    await domain.close?.()
    const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
    const cold = createReplies(reopened, { readEvents: async () => events, report: () => {}, sleep: async () => {} })
    const unavailable = { kind: 'unavailable', cause: 'record-incomplete' }
    assert.deepEqual(await cold.replyOf('s', 14), unavailable)
    assert.equal([...reopened.table('turns').entries()][0][1].incomplete, true)
    assert.equal([...reopened.table('turns').entries()][0][1].final, null)
    await cold.recover()
    assert.deepEqual(await cold.replyOf('s', 14), unavailable)
    assert.deepEqual([...reopened.table('turns').entries()][0][1].final, { ...unavailable, pieces: [] })
    await reopened.close?.()
})

test('两轮共用钩子记录时，第一轮终结不提前回收', async t => {
    const { domain } = await makeDomain(t)
    const events = [...eventsFor(37), ...eventsFor(38)]
    const replies = createReplies(domain, { readEvents: async () => [], report: () => {}, sleep: async () => {} })
    replies.beginHook('s', 'ht-shared')
    await replies.recordCheck('s', 'ht-shared', check, decision)
    await replies.bindTurn('s', 'ht-shared', { turn: 37, role: 'answer' })
    await replies.bindTurn('s', 'ht-shared', { turn: 38, role: 'answer' })
    await replies.segments('s', { turn: 37, step: 0, pieces: [{ piece: 0, role: 'draft', hookTurn: 'ht-shared' }] })
    await replies.segments('s', { turn: 38, step: 0, pieces: [{ piece: 0, role: 'draft', hookTurn: 'ht-shared' }] })
    assert.deepEqual(await replies.finishTurn('s', 37, { events, skipSettled: true }), { terminal: true })
    assert.notEqual(replies.hookRecord('s', 'ht-shared'), null)
    assert.deepEqual(await replies.finishTurn('s', 38, { events, skipSettled: true }), { terminal: true })
    assert.equal(replies.hookRecord('s', 'ht-shared'), null)
})

test('final.pieces 只收本会话本轮的段', async t => {
    const { domain } = await makeDomain(t)
    const replies = createReplies(domain, { readEvents: async () => [], report: () => {}, sleep: async () => {} })
    replies.beginHook('s', 'ht-piece-scope')
    await replies.recordCheck('s', 'ht-piece-scope', check, decision)
    await replies.bindTurn('s', 'ht-piece-scope', { turn: 42, role: 'answer' })
    await replies.segments('s', { turn: 42, step: 0, pieces: [{ piece: 0, role: 'draft', hookTurn: 'ht-piece-scope' }] })
    await replies.segments('s', { turn: 43, step: 0, pieces: [{ piece: 1, role: 'sentinel', hookTurn: null }] })
    await replies.segments('other-session', { turn: 42, step: 0, pieces: [{ piece: 2, role: 'display', hookTurn: null }] })
    assert.deepEqual(await replies.finishTurn('s', 42, { events: eventsFor(42), skipSettled: true }), { terminal: true })
    const final = [...domain.table('turns').entries()].find(([, item]) => item.turn === 42)[1].final
    assert.deepEqual(final.pieces.map(piece => ({ role: piece.role, piece: piece.piece })), [{ role: 'draft', piece: 0 }])
})

test('incomplete 只冻结冷启动记录，本进程仍按完整内存结果计算', async t => {
    const { h, domain } = await makeDomain(t)
    const events = eventsFor(12)
    const replies = createReplies(domain, { readEvents: async () => [], report: () => {}, sleep: async () => {} })
    replies.beginHook('s', 'ht-incomplete-local')
    await replies.bindTurn('s', 'ht-incomplete-local', { turn: 12, role: 'answer' })
    const hooks = domain.table('hook_turns')
    hooks.put = async () => { throw new Error('write fails') }
    await replies.recordCheck('s', 'ht-incomplete-local', check, decision)
    const row = [...domain.table('turns').entries()][0][1]
    assert.equal(row.incomplete, true)
    assert.deepEqual(await replies.replyOf('s', 12, events), { kind: 'reply', text: '定稿', disposition: 'revised' })
    await domain.close?.()
    const reopened = await h.ctx.storageDomain.open(repliesDomainSpec)
    const cold = createReplies(reopened, { readEvents: async () => events, report: () => {}, sleep: async () => {} })
    assert.deepEqual(await cold.replyOf('s', 12, events), { kind: 'unavailable', cause: 'record-incomplete' })
    await reopened.close?.()
})
