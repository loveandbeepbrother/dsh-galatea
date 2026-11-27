/**
 * 核心：钩子。登记与注销、各时机的合成、处理函数出错和超时、轮末的判定与计数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { STOP_SENTINEL, createHooks as createHooksCore, mergeStopReasons } from '../core/hooks.js'
import { makeHarness } from './harness.mjs'

/** 编造的会话号和执行方：这个包会公开发布，测试数据不写真实的名字。 */
const SESSION = 's-demo'
const INPUT = { sessionId: SESSION, executor: 'demo' }

function fakeReplies() {
    const calls = []
    const replies = {
        beginHook: (...args) => calls.push(['beginHook', ...args]),
        recordCheck: async (...args) => { calls.push(['recordCheck', ...args]); return { persisted: true, quarantined: false } },
        hookRecord: () => null,
        bindTurn: async (...args) => { calls.push(['bindTurn', ...args]); return { bound: true, persisted: true, record: null } },
        detachTurn: async (...args) => { calls.push(['detachTurn', ...args]); return { checks: [], decision: null } },
        abandonTurn: async (...args) => { calls.push(['abandonTurn', ...args]); return { persisted: true, quarantined: false } },
        segments: async (...args) => { calls.push(['segments', ...args]); return { persisted: true, quarantined: false } },
        markSettled: async (...args) => { calls.push(['markSettled', ...args]) },
    }
    return { replies, calls }
}
const TEST_POLICY = () => ({
    unresolvedReply: 'mark',
    unresolvedPrefix: '（以下回复没有通过自动检查）',
    withheldNotice: '（这一轮的回复没有通过自动检查，没有发出）',
})

function createHooks(options = {}) {
    const stub = options.replies ? null : fakeReplies()
    return createHooksCore({ replies: stub?.replies, policy: TEST_POLICY, ...options })
}

/** 收日志的 logger，顺便看记了几句。 */
function collector() {
    const warnings = []
    return { warnings, logger: { warn: text => warnings.push(text) } }
}

/** 收异常的 report，记下报了什么。 */
function reporter() {
    const reports = []
    return { reports, report: (kind, detail) => reports.push({ kind, detail }) }
}

/* ------------------------------------------------------------------ 登记 */

test('on：时机不认识、处理函数不是函数、轮末没给 id 都抛 TypeError，同一时机 id 重复抛错', () => {
    const hooks = createHooks()
    assert.throws(() => hooks.on('turnMiddle', () => ({})), TypeError)
    assert.throws(() => hooks.on('turnStart', '不是函数'), TypeError)
    assert.throws(() => hooks.on('turnEnd', () => ({})), TypeError)
    assert.throws(() => hooks.on('turnSettled', () => ({})), TypeError)
    assert.throws(() => hooks.on('turnEnd', () => ({}), { id: '' }), TypeError)
    hooks.on('turnEnd', () => ({}), { id: 'check-a' })
    assert.throws(() => hooks.on('turnEnd', () => ({}), { id: 'check-a' }), /已经登记过/)
    // 不同时机可以用同一个 id。
    hooks.on('turnSettled', () => ({}), { id: 'check-a' })
    // 其余时机不写 id，两项都登记得上。
    hooks.on('turnStart', () => ({}))
    hooks.on('turnStart', () => ({}))
})

test('注销：注销两次也不出错，注销以后不再被调', async () => {
    const hooks = createHooks()
    const called = []
    const off = hooks.on('turnStart', () => { called.push('一') })
    const offAgain = hooks.on('turnStart', () => { called.push('二') })
    off()
    off()
    offAgain()
    assert.deepEqual(await hooks.run('turnStart', INPUT), {})
    assert.deepEqual(called, [])
})

/* ------------------------------------------------------------------ 附上下文 */

test('turnStart：两段上下文按登记先后用空行连起来', async () => {
    const hooks = createHooks()
    hooks.on('turnStart', () => ({ context: '  第一段  ' }))
    hooks.on('turnStart', async () => ({ context: '第二段' }))
    assert.deepEqual(await hooks.run('turnStart', INPUT), { context: '第一段\n\n第二段' })
})

/* ------------------------------------------------------------------ 拒绝工具 */

test('toolBefore：第二个拒绝生效，第三个不再调', async () => {
    const hooks = createHooks()
    const called = []
    hooks.on('toolBefore', () => { called.push('一'); return undefined })
    hooks.on('toolBefore', () => { called.push('二'); return { deny: ' 这个路径不许写 ' } })
    hooks.on('toolBefore', () => { called.push('三'); return { deny: '不该到这里' } })
    assert.deepEqual(await hooks.run('toolBefore', { ...INPUT, tool: { id: 't-2', name: 'Write', kind: 'write' } }), { deny: '这个路径不许写' })
    assert.deepEqual(called, ['一', '二'])
})

/* ------------------------------------------------------------------ 出错和超时 */

test('处理函数抛错：记一句日志，别的项照常合成', async () => {
    const { logger, warnings } = collector()
    const hooks = createHooks({ logger })
    hooks.on('turnStart', () => { throw new Error('坏了') })
    hooks.on('turnStart', () => ({ context: '照旧' }))
    assert.deepEqual(await hooks.run('turnStart', INPUT), { context: '照旧' })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /turnStart/)
    assert.match(warnings[0], /第 1 项/)
    assert.match(warnings[0], /坏了/)
})

test('处理函数超时：记一句日志，当作没意见，别的项照旧', async (t) => {
    const { logger, warnings } = collector()
    const hooks = createHooks({ logger, timeoutMs: 20 })
    // 这一刻没有别的句柄，先让事件循环活到超时。
    const keep = setTimeout(() => {}, 200)
    t.after(() => clearTimeout(keep))
    hooks.on('turnStart', () => new Promise(() => {}))
    hooks.on('turnStart', () => ({ context: '后面的照旧' }))
    assert.deepEqual(await hooks.run('turnStart', INPUT), { context: '后面的照旧' })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /超时/)
})

/* ------------------------------------------------------------------ 拦截类出错和报异常 */

test('登记：只有 toolBefore 认 blocking，别的时机写了就抛错；拦截类必须给 id', () => {
    const hooks = createHooks()
    assert.throws(() => hooks.on('turnStart', () => ({}), { blocking: true }), /只有 toolBefore 认 blocking/)
    assert.throws(() => hooks.on('turnEnd', () => ({}), { id: 'check-a', blocking: false }), /只有 toolBefore 认 blocking/)
    assert.throws(() => hooks.on('toolAfter', () => ({}), { blocking: true }), /只有 toolBefore 认 blocking/)
    assert.throws(() => hooks.on('turnSettled', () => ({}), { id: 'check-a', blocking: true }), /只有 toolBefore 认 blocking/)
    assert.throws(() => hooks.on('toolBefore', () => ({}), { blocking: true }), /非空的 id/)
    assert.throws(() => hooks.on('toolBefore', () => ({}), { id: '', blocking: true }), /非空的 id/)
    // 提醒类照旧登记得上：toolBefore 上写 blocking: false 也行，其余时机不能写 blocking。
    hooks.on('toolBefore', () => ({}))
    hooks.on('toolBefore', () => ({}), { id: 'hint' })
    hooks.on('toolBefore', () => ({}), { id: 'guards', blocking: false })
    hooks.on('turnEnd', () => ({}), { id: 'check-a' })
})

test('toolBefore 拦截类抛错：交回 deny，理由写明哪一项坏了、不带错误原文，后面的项不再调', async () => {
    const { logger, warnings } = collector()
    const { reports, report } = reporter()
    const hooks = createHooks({ logger, report })
    const called = []
    hooks.on('toolBefore', () => { called.push('一'); return undefined })
    hooks.on('toolBefore', () => { called.push('二'); throw new Error('磁盘满了：S-1/机密.txt') }, { id: 'guards', blocking: true })
    hooks.on('toolBefore', () => { called.push('三'); return { deny: '不该到这里' } })
    const result = await hooks.run('toolBefore', { ...INPUT, tool: { id: 't-1', name: 'Write', kind: 'write' } })
    assert.deepEqual(called, ['一', '二'])
    assert.deepEqual(Object.keys(result), ['deny'])
    assert.match(result.deny, /guards/)
    assert.match(result.deny, /出错了/)
    assert.doesNotMatch(result.deny, /磁盘满了/)
    assert.doesNotMatch(result.deny, /机密/)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /按拦下算/)
    assert.equal(reports.length, 1)
    assert.equal(reports[0].kind, 'core/hook-failed')
    assert.deepEqual(reports[0].detail.data, { event: 'toolBefore', id: 'guards', failure: 'error', blocking: true })
    assert.match(reports[0].detail.text, /钩子 toolBefore 的第 2 项（guards）出错/)
    assert.match(reports[0].detail.text, /按拦下算/)
})

test('toolBefore 拦截类超时：交回 deny，理由写“超时没结束”', async (t) => {
    const { logger, warnings } = collector()
    const { reports, report } = reporter()
    const hooks = createHooks({ logger, report, timeoutMs: 20 })
    const keep = setTimeout(() => {}, 200)
    t.after(() => clearTimeout(keep))
    let after = 0
    hooks.on('toolBefore', () => new Promise(() => {}), { id: 'guards', blocking: true })
    hooks.on('toolBefore', () => { after += 1; return { deny: '不该到这里' } })
    const result = await hooks.run('toolBefore', { ...INPUT, tool: { id: 't-2', name: 'Read', kind: 'read' } })
    assert.match(result.deny, /guards/)
    assert.match(result.deny, /超时没结束/)
    assert.equal(after, 0)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /超时/)
    assert.equal(reports.length, 1)
    assert.deepEqual(reports[0].detail.data, { event: 'toolBefore', id: 'guards', failure: 'timeout', blocking: true })
})

test('toolBefore 提醒类抛错：照旧放过，后面的项照常调，后面的 deny 照常生效', async () => {
    const { logger, warnings } = collector()
    const { reports, report } = reporter()
    const hooks = createHooks({ logger, report })
    const called = []
    hooks.on('toolBefore', () => { called.push('一'); throw new Error('提示坏了') })
    hooks.on('toolBefore', () => { called.push('二'); throw new Error('提示又坏了') }, { id: 'hint' })
    hooks.on('toolBefore', () => { called.push('三'); return { deny: '这个路径不许写' } })
    assert.deepEqual(await hooks.run('toolBefore', { ...INPUT, tool: { id: 't-3', name: 'Write', kind: 'write' } }), { deny: '这个路径不许写' })
    assert.deepEqual(called, ['一', '二', '三'])
    assert.equal(warnings.length, 2)
    assert.equal(reports.length, 2)
    assert.deepEqual(reports.map(item => item.detail.data), [
        { event: 'toolBefore', id: null, failure: 'error', blocking: false },
        { event: 'toolBefore', id: 'hint', failure: 'error', blocking: false },
    ])
    for (const item of reports) assert.match(item.detail.text, /当作没意见/)
})

test('同一项一小时内连着出错只报一次，过了这个时间再出错又报一次；日志每次都写', async () => {
    const { logger, warnings } = collector()
    const { reports, report } = reporter()
    let clock = 1_000_000
    const hooks = createHooks({ logger, report, now: () => clock })
    hooks.on('toolBefore', () => { throw new Error('坏了') }, { id: 'guards', blocking: true })
    const run = () => hooks.run('toolBefore', { ...INPUT, tool: { id: 't-4', name: 'Write', kind: 'write' } })
    await run()
    await run()
    await run()
    assert.equal(reports.length, 1)
    assert.equal(warnings.length, 3)
    // 差一点不到一小时：还是只报过一次。
    clock += 59 * 60 * 1000
    await run()
    assert.equal(reports.length, 1)
    clock += 2 * 60 * 1000
    await run()
    assert.equal(reports.length, 2)
    assert.equal(warnings.length, 5)
})

test('run：输入缺 sessionId 时不抛错，toolBefore 拒绝并经核心报告', async () => {
    const { reports, report } = reporter()
    const hooks = createHooks({ report })
    const result = await hooks.run('toolBefore', {})
    assert.match(result.deny, /run/)
    assert.equal(reports.length, 1)
    assert.equal(reports[0].kind, 'core/hook-failed')
    assert.deepEqual(reports[0].detail.data, { subject: 'toolBefore/core/run/-', event: 'toolBefore', executor: 'core', stage: 'run', failure: 'outside' })
})

/* ------------------------------------------------------------------ 轮末判定 */

test('turnEnd：两项都命中、都允许照发，合成一条要求，sentinel 为真，checks 带 id 和 data', async () => {
    const hooks = createHooks()
    const turn = hooks.beginTurn(SESSION)
    hooks.on('turnEnd', () => ({ reason: ' 第一件事 ', sentinel: true, data: { step: 1 } }), { id: 'check-a' })
    hooks.on('turnEnd', () => ({ reason: '第二件事', sentinel: true, data: { step: 2 } }), { id: 'check-b' })
    const result = await hooks.run('turnEnd', { ...INPUT, turn, draft: '草稿', origin: 'request' })
    const merged = mergeStopReasons([{ id: 'check-a', reason: '第一件事', sentinel: true }, { id: 'check-b', reason: '第二件事', sentinel: true }])
    assert.deepEqual(result, {
        continue: merged.reason,
        sentinel: true,
        checks: [{ id: 'check-a', data: { step: 1 } }, { id: 'check-b', data: { step: 2 } }],
    })
})

test('turnEnd：有一项不许照发时 sentinel 为假', async () => {
    const hooks = createHooks()
    const turn = hooks.beginTurn(SESSION)
    hooks.on('turnEnd', () => ({ reason: '第一件事', sentinel: true }), { id: 'check-a' })
    hooks.on('turnEnd', () => ({ reason: '第二件事', sentinel: false }), { id: 'check-b' })
    const result = await hooks.run('turnEnd', { ...INPUT, turn, draft: '草稿' })
    assert.equal(result.sentinel, false)
    assert.equal(result.continue, mergeStopReasons([{ reason: '第一件事', sentinel: true }, { reason: '第二件事', sentinel: false }]).reason)
})

test('turnEnd：同一轮再调，拦过的那项不再被调，blocked 传进新调的那些', async () => {
    const hooks = createHooks()
    const turn = hooks.beginTurn(SESSION)
    const seen = []
    hooks.on('turnEnd', input => { seen.push(['check-a', input.blocked]); return { reason: '头一件', sentinel: true } }, { id: 'check-a' })
    hooks.on('turnEnd', input => { seen.push(['check-b', input.blocked]); return undefined }, { id: 'check-b' })
    assert.equal((await hooks.run('turnEnd', { ...INPUT, turn, draft: '一稿' })).sentinel, true)
    assert.equal((await hooks.run('turnEnd', { ...INPUT, turn, draft: '二稿' })).reply.disposition, 'revised')
    assert.deepEqual(seen, [['check-a', []], ['check-b', []], ['check-b', ['check-a']]])
})

test('turnEnd：拦满两次以后第三次不再调钩子但照样定稿；换一轮计数重新开始', async () => {
    const hooks = createHooks()
    let calls = 0
    hooks.on('turnEnd', () => { calls += 1; return { reason: '甲', sentinel: false } }, { id: 'check-a' })
    hooks.on('turnEnd', () => { calls += 1; return { reason: '乙', sentinel: false } }, { id: 'check-b' })
    // 第一稿之外才命中：第二稿凑够两次，第三次就一个都不调。
    hooks.on('turnEnd', input => { calls += 1; return input.draft === '一' ? undefined : { reason: '丙', sentinel: false } }, { id: 'check-c' })
    const turn = hooks.beginTurn(SESSION)
    assert.deepEqual((await hooks.run('turnEnd', { ...INPUT, turn, draft: '一' })).checks.map(check => check.id), ['check-a', 'check-b'])
    assert.deepEqual((await hooks.run('turnEnd', { ...INPUT, turn, draft: '二' })).checks.map(check => check.id), ['check-c'])
    const before = calls
    assert.equal((await hooks.run('turnEnd', { ...INPUT, turn, draft: '三' })).reply.disposition, 'revised')
    assert.equal(calls, before)
    // 换一轮：三项都能再判一次，计数重新开始。
    const next = hooks.beginTurn(SESSION)
    const after = await hooks.run('turnEnd', { ...INPUT, turn: next, draft: '四' })
    assert.equal(after.checks.length, 3)
    assert.equal(calls, before + 3)
})

/* ------------------------------------------------------------------ 一轮结束 */

test('0446：定稿解绑后，迟到的审核结果仍交给本轮实际判过的核对项', async () => {
    const hooks = createHooks()
    const turn = hooks.beginTurn(SESSION)
    const settled = []
    hooks.on('turnEnd', () => ({ reason: '还有一处', sentinel: false }), { id: 'check-a' })
    hooks.on('turnEnd', () => undefined, { id: 'check-b' })
    hooks.on('turnSettled', input => { settled.push(['check-a', input.turn, input.record]) }, { id: 'check-a' })
    hooks.on('turnSettled', () => { settled.push(['check-b']) }, { id: 'check-b' })
    const record = { origin: 'request', ok: true, blocks: [], disposition: 'revised' }
    await hooks.run('turnEnd', { ...INPUT, turn, draft: '一' })
    // 判过以后才登记的 id，这一轮不交。
    hooks.on('turnSettled', () => { settled.push(['check-late']) }, { id: 'check-late' })
    await hooks.detachTurn(SESSION, turn)
    await hooks.run('turnSettled', { ...INPUT, turn, record })
    assert.deepEqual(settled, [['check-a', turn, record], ['check-b']])
})

test('turnSettled：一项出错不影响别的项，都照样等到结束', async () => {
    const { logger, warnings } = collector()
    const hooks = createHooks({ logger })
    const turn = hooks.beginTurn(SESSION)
    let done = 0
    hooks.on('turnEnd', () => undefined, { id: 'check-a' })
    hooks.on('turnEnd', () => undefined, { id: 'check-b' })
    hooks.on('turnSettled', () => { throw new Error('记录失败') }, { id: 'check-a' })
    hooks.on('turnSettled', () => { done += 1 }, { id: 'check-b' })
    await hooks.run('turnEnd', { ...INPUT, turn, draft: '一' })
    assert.equal(await hooks.run('turnSettled', { ...INPUT, turn, record: {} }), undefined)
    assert.equal(done, 1)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /check-a/)
    assert.match(warnings[0], /记录失败/)
})

/* ------------------------------------------------------------------ 核心定稿 */

test('turnEnd：无拦截记录 pass；改写后 revised；照发允许时回到待发正文', async () => {
    const { replies, calls } = fakeReplies()
    const hooks = createHooks({ replies })
    const plain = hooks.beginTurn(SESSION)
    assert.deepEqual(await hooks.run('turnEnd', { ...INPUT, turn: plain, draft: '普通回复' }), {})
    assert.equal(calls.find(item => item[0] === 'recordCheck')[3].kind, 'pass')
    assert.equal(calls.find(item => item[0] === 'recordCheck')[4], undefined)

    const revisedHooks = createHooks({ replies: fakeReplies().replies })
    const revised = revisedHooks.beginTurn(SESSION)
    revisedHooks.on('turnEnd', () => ({ reason: '重写', sentinel: false }), { id: 'rewrite' })
    await revisedHooks.run('turnEnd', { ...INPUT, turn: revised, draft: '旧稿' })
    assert.equal((await revisedHooks.run('turnEnd', { ...INPUT, turn: revised, draft: '新稿' })).reply.disposition, 'revised')

    const passHooks = createHooks({ replies: fakeReplies().replies })
    const pass = passHooks.beginTurn(SESSION)
    passHooks.on('turnEnd', () => ({ reason: '可照发', sentinel: true }), { id: 'pass-check' })
    await passHooks.run('turnEnd', { ...INPUT, turn: pass, draft: '保留稿' })
    const result = await passHooks.run('turnEnd', { ...INPUT, turn: pass, draft: '[照发]' })
    assert.deepEqual(result.reply, { text: '保留稿', disposition: 'pass', silent: false, withheld: false })
})

test('turnEnd：记录写入失败仍拦，且拦下后须重写时重复标记由核心内部再拦', async () => {
    const calls = []
    const { replies } = fakeReplies()
    replies.recordCheck = async (...args) => { calls.push(args); return { persisted: false, quarantined: false } }
    const hooks = createHooks({ replies })
    const turn = hooks.beginTurn(SESSION)
    let count = 0
    hooks.on('turnEnd', () => { count += 1; return { reason: '须重写', sentinel: false } }, { id: 'user-check' })
    const first = await hooks.run('turnEnd', { ...INPUT, turn, draft: '草稿' })
    assert.ok(first.continue)
    const second = await hooks.run('turnEnd', { ...INPUT, turn, draft: '[照发]' })
    assert.match(second.continue, /上一条要求的是重写/)
    assert.equal(count, 1)
    assert.ok(calls[1][2].hits.some(hit => hit.id === 'core/rewrite-required'))
})

test('turnEnd：拦满后 unresolved 按冻结 policy 处置并每次报告', async () => {
    for (const [choice, text, withheld] of [['mark', 'PREFIX\n草稿', false], ['draft', '草稿', false], ['withhold', '', true]]) {
        const { replies } = fakeReplies(); const reports = []
        const config = { unresolvedReply: choice, unresolvedPrefix: 'PREFIX', withheldNotice: 'NOTICE' }
        const hooks = createHooks({ replies, policy: () => config, report: (...args) => reports.push(args) })
        const turn = hooks.beginTurn(SESSION)
        let calls = 0
        hooks.on('turnEnd', () => ({ reason: '必须重写', sentinel: false }), { id: `never-${choice}` })
        await hooks.run('turnEnd', { ...INPUT, turn, draft: '草稿' })
        await hooks.run('turnEnd', { ...INPUT, turn, draft: '[照发]' })
        const result = await hooks.run('turnEnd', { ...INPUT, turn, draft: '' })
        assert.equal(result.reply.disposition, 'unresolved')
        assert.equal(result.reply.text, text)
        assert.equal(result.reply.withheld, withheld)
        if (withheld) assert.equal(result.reply.notice, 'NOTICE')
        assert.equal(reports.filter(item => item[0] === 'core/reply-unresolved').length, 1)
        calls += reports.filter(item => item[0] === 'core/reply-unresolved').length
        assert.equal(calls, 1)
    }
})

test('turnEnd：等待 block 记录写完再交 continue，policy 冻结进记录', async () => {
    let release
    const { replies, calls } = fakeReplies()
    replies.recordCheck = (...args) => new Promise(resolve => { calls.push(['recordCheck', ...args]); release = resolve })
    const config = { unresolvedReply: 'mark', unresolvedPrefix: 'A', withheldNotice: 'N' }
    const hooks = createHooks({ replies, policy: () => config })
    const turn = hooks.beginTurn(SESSION)
    hooks.on('turnEnd', () => ({ reason: '拦截', sentinel: false }), { id: 'delay' })
    let finished = false
    const pending = hooks.run('turnEnd', { ...INPUT, turn, draft: '草稿' }).then(value => { finished = true; return value })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(finished, false)
    config.unresolvedPrefix = 'B'
    assert.equal(Object.isFrozen(calls.at(-1)[2].policy), true)
    release({ persisted: false, quarantined: false })
    assert.ok((await pending).continue)
})

test('failed：turnEnd 外围失败异步追加失败记录；toolBefore 仍 deny', async () => {
    const { replies, calls } = fakeReplies()
    const hooks = createHooks({ replies })
    const turn = hooks.beginTurn(SESSION)
    hooks.failed('turnEnd', { ...INPUT, turn, stage: 'adapter', error: new Error('外围失败') })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.filter(item => item[0] === 'recordCheck').length, 1)
    assert.equal(calls.find(item => item[0] === 'recordCheck')[3].kind, 'failed')
    assert.match(hooks.failed('toolBefore', { ...INPUT, stage: 'adapter', error: new Error('失败') }).deny, /adapter/)
})

/* ------------------------------------------------------------------ 合同 */

/* ------------------------------------------------------------------ 经核心登记 */

test('经核心登记：处理函数跟着登记它的插件撤，门面上有绑定接口、没有内部收尾函数', async (t) => {
    const h = await makeHarness(t)
    const input = { sessionId: 's-demo', executor: 'demo' }
    const probe = await h.pluginContext('probe-hooks')
    const called = []
    const off = probe.core.hooks.on('turnStart', () => { called.push('一'); return { context: '第一段' } })
    assert.deepEqual(called, [], '登记不立刻调')
    assert.deepEqual(await h.ctx.core.hooks.run('turnStart', input), { context: '第一段' })
    assert.deepEqual(called, ['一'])
    off()
    off()
    assert.deepEqual(await h.ctx.core.hooks.run('turnStart', input), {}, '注销以后不再被调')

    // 登记跟着插件走：插件停用以后，它登记的处理函数不再被调。
    const probe2 = await h.pluginContext('probe-hooks-2')
    probe2.core.hooks.on('turnStart', () => ({ context: '第二段' }))
    assert.deepEqual(await h.ctx.core.hooks.run('turnStart', input), { context: '第二段' })
    await probe2.fiber.dispose()
    assert.deepEqual(await h.ctx.core.hooks.run('turnStart', input), {}, '登记它的插件停用，登记跟着撤')

    assert.equal(h.ctx.core.hooks.SENTINEL, STOP_SENTINEL)
    assert.match(h.ctx.core.hooks.beginTurn('s-demo'), /^ht-[0-9a-f-]{36}$/)
    for (const name of ['bindTurn', 'detachTurn', 'abandonTurn', 'segments']) assert.equal(typeof h.ctx.core.hooks[name], 'function', name)
    assert.equal(h.ctx.core.hooks.noteTurnEnd, undefined)
    assert.equal(h.ctx.core.hooks.sweep, undefined)
    // 执行方外围出错经门面上的 failed 交给核心：插件拿到的 core.hooks 上要有它。
    assert.match(probe.core.hooks.failed('toolBefore', { sessionId: 's-demo', executor: 'demo', stage: 'adapter', error: new Error('外层') }).deny, /adapter/)
    assert.deepEqual(probe.core.hooks.failed('toolAfter', { sessionId: 's-demo', executor: 'demo', stage: 'adapter', error: new Error('外层') }), {})
    // 参数不对时照样抛给调用方。
    assert.throws(() => probe.core.hooks.on('turnMiddle', () => ({})), TypeError)
    assert.throws(() => probe.core.hooks.on('turnEnd', () => ({})), TypeError)
})
