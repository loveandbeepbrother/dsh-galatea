/** T27b：真 judgeTurn 与 replies；仅存储后端使用 development_fake 内存表。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHooks } from '../core/hooks.js'
import { createReplies } from '../core/replies.js'
import { HOOK_MESSAGE_SOURCE } from '../core/hooks.js'
import { defaultReply } from '../core/outcome.js'

function fixture(choice = 'mark') {
    const tables = new Map()
    const domain = { table(name) {
        if (!tables.has(name)) tables.set(name, new Map())
        const rows = tables.get(name)
        return { entries: () => rows.entries(), put: async (key, value) => rows.set(key, structuredClone(value)), delete: async key => rows.delete(key) }
    } }
    const replies = createReplies(domain)
    const config = { unresolvedReply: choice, unresolvedPrefix: 'PREFIX', withheldNotice: 'NOTICE' }
    const reports = []
    let judged = 0
    const hooks = createHooks({ replies, policy: () => config, report: (kind, detail) => reports.push({ kind, detail }) })
    hooks.on('turnEnd', () => { judged += 1; return { reason: 'development_fake：必须重写', sentinel: false } }, { id: 'development-fake-check' })
    const turn = hooks.beginTurn('development-fake-session')
    const end = draft => hooks.run('turnEnd', { sessionId: 'development-fake-session', executor: 'development_fake', turn, draft })
    const record = () => replies.hookRecord('development-fake-session', turn)
    return { hooks, replies, config, reports, end, record, judged: () => judged }
}

for (const choice of ['mark', 'withhold', 'draft']) {
    test(`T27b：${choice} 定稿后重复 turnEnd 不重定、不重报、不重记`, async () => {
        const f = fixture(choice)
        assert.ok((await f.end('原稿')).continue)
        assert.ok((await f.end('[照发]')).continue)
        const final = await f.end('[照发]')
        assert.equal(final.reply.disposition, 'unresolved')
        assert.equal(final.reply.text, choice === 'mark' ? 'PREFIX\n原稿' : choice === 'draft' ? '原稿' : '')
        assert.equal(final.reply.withheld, choice === 'withhold')
        if (choice === 'withhold') assert.equal(final.reply.notice, 'NOTICE')
        const record = f.record()
        assert.deepEqual(record.checks.map(check => check.kind), ['block', 'block', 'pass'])
        for (let index = 0; index < 2; index += 1) assert.deepEqual(await f.end('[照发]'), final)
        assert.equal(f.reports.filter(row => row.kind === 'core/reply-unresolved').length, 1)
        assert.deepEqual(f.record(), record)
        const policy = { ...f.config }
        f.config.unresolvedReply = choice === 'mark' ? 'draft' : 'mark'
        f.config.unresolvedPrefix = 'CHANGED'
        f.config.withheldNotice = 'CHANGED'
        let lateJudged = 0
        f.hooks.on('turnEnd', () => { lateJudged += 1; return { reason: '不能再要求第三次重写' } }, { id: 'development-fake-late-check' })
        // 空稿和照发标记只是重复通知，仍复用原定稿及当时冻结的策略。
        for (const draft of ['[照发]', '']) assert.deepEqual(await f.end(draft), final)
        assert.deepEqual(f.record(), record)
        assert.deepEqual(f.record().decision.policy, policy)
        // 不同的新正文是新候选；本轮已拦满，直接 revised 并覆盖旧 decision。
        const revised = await f.end('迟到的新正文')
        assert.deepEqual(revised.reply, { text: '迟到的新正文', disposition: 'revised', silent: false, withheld: false })
        const revisedRecord = f.record()
        assert.deepEqual(revisedRecord.checks.map(check => check.kind), ['block', 'block', 'pass', 'pass'])
        assert.equal(revisedRecord.decision.text, '迟到的新正文')
        assert.deepEqual(revisedRecord.decision.policy, f.config)
        for (const draft of ['迟到的新正文', '[照发]', '']) assert.deepEqual(await f.end(draft), revised)
        assert.deepEqual(f.record(), revisedRecord, '同一正文、标记和空稿不重记')
        assert.equal(f.reports.filter(row => row.kind === 'core/reply-unresolved').length, 1)
        assert.equal(f.judged(), 1)
        assert.equal(lateJudged, 0)
        // 调用方改返回值不能改核心已经定下的结果；现在最新定稿属于新候选。
        const copy = await f.end('[照发]')
        copy.reply.text = '调用方修改'
        assert.deepEqual(await f.end('[照发]'), revised)
    })
}

for (const [draft, disposition, silent] of [['新正文', 'revised', false], ['[不发]', 'revised', true], ['[照发]', 'pass', false]]) {
    test(`T27b：${disposition}/${silent} 仅同一候选复用定稿，新正文重新定稿`, async () => {
        const f = fixture()
        // 换成允许照发的核对，以覆盖 pass、revised 与 silent。
        const hooks = createHooks({ replies: f.replies, policy: () => f.config })
        const turn = hooks.beginTurn('development-fake-session')
        hooks.on('turnEnd', () => ({ reason: 'development_fake：可照发', sentinel: true }), { id: 'development-fake-pass' })
        const end = text => hooks.run('turnEnd', { sessionId: 'development-fake-session', turn, draft: text })
        await end('原稿')
        const final = await end(draft)
        assert.equal(final.reply.disposition, disposition)
        assert.equal(final.reply.silent, silent)
        const record = f.replies.hookRecord('development-fake-session', turn)
        // 同一候选（含 silent 正文）、标记和空稿不产生新定稿。
        for (const text of [draft, '[照发]', '']) assert.deepEqual(await end(text), final)
        assert.deepEqual(f.replies.hookRecord('development-fake-session', turn), record)
        // 迟到的不同正文是同轮续答，必须重新 revised，不能复用 pass/revised/silent 旧稿。
        const revised = await end('迟到的正文')
        assert.deepEqual(revised.reply, { text: '迟到的正文', disposition: 'revised', silent: false, withheld: false })
        const updated = f.replies.hookRecord('development-fake-session', turn)
        assert.deepEqual(updated.checks.slice(0, -1), record.checks)
        assert.equal(updated.checks.length, record.checks.length + 1)
        assert.equal(updated.decision.text, '迟到的正文')
        assert.equal(updated.decision.disposition, 'revised')
    })
}

test('F1：新候选沿用本轮拦截项和计数，未拦满仍核对、拦满后不再调核对项', async () => {
    const f = fixture()
    await f.end('原稿 A')
    const b = await f.end('定稿 B')
    assert.equal(b.reply.text, '定稿 B')
    let nextJudged = 0
    f.hooks.on('turnEnd', () => { nextJudged += 1; return { reason: 'development_fake：新候选仍需重写', sentinel: false } }, { id: 'development-fake-next-check' })
    assert.ok((await f.end('新候选 C')).continue, '尚未拦满，新候选接受剩余核对项')
    assert.equal(nextJudged, 1)
    assert.equal(f.judged(), 1, '本轮已经拦过的核对项不重调')
    let lateJudged = 0
    f.hooks.on('turnEnd', () => { lateJudged += 1; return { reason: 'development_fake：不应再调' } }, { id: 'development-fake-after-cap' })
    assert.equal((await f.end('定稿 D')).reply.disposition, 'revised')
    const e = await f.end('拦满后的新正文 E')
    assert.deepEqual(e.reply, { text: '拦满后的新正文 E', disposition: 'revised', silent: false, withheld: false })
    assert.equal(f.record().decision.text, '拦满后的新正文 E')
    assert.deepEqual(f.record().checks.map(check => check.kind), ['block', 'pass', 'block', 'pass', 'pass'])
    assert.equal(nextJudged, 1)
    assert.equal(lateJudged, 0, '拦满后新正文直接定稿，未拦过的项也不调')
    assert.equal(f.reports.length, 0)
})

test('F1：新候选被拦以后回到未定稿，照发标记按这次拦截定稿，不复用旧定稿', async () => {
    const f = fixture()
    await f.end('原稿 A')
    assert.equal((await f.end('定稿 B')).reply.text, '定稿 B')
    f.hooks.on('turnEnd', () => ({ reason: 'development_fake：新候选可照发', sentinel: true }), { id: 'development-fake-next-pass' })
    assert.ok((await f.end('新候选 C')).continue)
    // 重新拦下到再次定稿之间，记录里不能还留着 B：这时收尾、脱离或重启读到的都不该是 B。
    assert.equal(f.record().decision, null)
    // 照发标记指的是被拦的 C；旧定稿 B 已不是这一轮的结果。
    const final = await f.end('[照发]')
    assert.deepEqual(final.reply, { text: '新候选 C', disposition: 'pass', silent: false, withheld: false })
    assert.equal(f.record().decision.text, '新候选 C')
    assert.deepEqual(await f.end('[照发]'), final)
    assert.equal(f.reports.length, 0)
})

for (const [name, candidate, pass] of [
    ['只有标记（护栏）', ' \n[照发] \n', true],
    ['不以标记开头（护栏）', '正文里提到 [照发]', false],
]) {
    test(`认法：${name}，以实际定稿判照发`, async () => {
        const f = fixture()
        const hooks = createHooks({ replies: f.replies, policy: () => f.config })
        hooks.on('turnEnd', () => ({ reason: 'development_fake：核对', sentinel: true }), { id: 'demo' })
        const turn = hooks.beginTurn('demo-session')
        const end = draft => hooks.run('turnEnd', { sessionId: 'demo-session', turn, draft })
        const original = '原稿甲。\n\n原稿乙。'
        await end(original)
        const result = await end(candidate)
        assert.equal(result.reply.text, pass ? original : candidate)
        assert.equal(result.reply.disposition, pass ? 'pass' : 'revised')
    })
}

// 拦下后照发或留空，余下的检查都核对待发的原稿。
for (const [name, second] of [['拦下后照发，余下检查核对原稿', '[照发]'], ['拦下后留空，余下检查核对原稿', '']]) test(`${name}`, async () => {
    const f = fixture()
    const hooks = createHooks({ replies: f.replies, policy: () => f.config })
    hooks.on('turnEnd', () => ({ reason: 'development_fake：核对', sentinel: true }), { id: 'first' })
    let candidate
    hooks.on('turnEnd', ({ draft }) => {
        candidate = draft
        return /[a-z]/i.test(draft) ? { reason: 'development_fake：请用中文', sentinel: false } : {}
    }, { id: 'language' })
    const turn = hooks.beginTurn('demo-session')
    await hooks.run('turnEnd', { sessionId: 'demo-session', turn, draft: '纯中文原稿。' })
    const result = await hooks.run('turnEnd', { sessionId: 'demo-session', turn, draft: second })
    assert.equal(candidate, '纯中文原稿。')
    assert.equal(result.reply.text, '纯中文原稿。')
    if (second) assert.equal(result.reply.disposition, 'pass')
})

for (const [name, second] of [['照发', '[照发]'], ['空回复', '']]) {
    test(`冷读重建：第一次照发，第二次${name}仍取原稿`, async () => {
        const said = (step, text) => ({ type: 'assistant/message', data: { turn: 1, step, message: { content: [{ type: 'text', text }] } } })
        const blocked = () => ({ type: 'user/message', data: { source: { kind: HOOK_MESSAGE_SOURCE } } })
        const events = [said(1, '原稿。'), blocked(), said(2, '[照发]'), blocked(), said(3, second), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]
        // 新建、没有轮记录的 replies：与重启后记录未建成的路径一致。
        const tables = new Map()
        const replies = createReplies({ table: name => {
            if (!tables.has(name)) tables.set(name, new Map())
            return { entries: () => tables.get(name).entries() }
        } }, { readEvents: async () => events })
        assert.deepEqual(await replies.replyOf('demo-session', 1), { kind: 'reply', text: '原稿。' })
        assert.deepEqual(defaultReply(events, 1), { kind: 'reply', text: '原稿。' })
    })
}
