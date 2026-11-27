/** 等待服务；种类与投递器均为 development_fake，存储使用真实核心存储域。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createWaits, waitsDomainSpec } from '../core/waits.js'
import { makeHarness, waitFor } from './harness.mjs'

const session = id => ({ kind: 'session', sessionId: id, role: 'session' })
const hub = { kind: 'session', sessionId: 'sample-hub', role: 'hub' }
const external = { kind: 'external', name: 'sample-client', readOnly: false }
const ended = { status: 'success', text: '编出的结果' }

async function setup(t, options = {}) {
    const h = await makeHarness(t, { core: false })
    const domain = await h.ctx.storageDomain.open(waitsDomainSpec)
    t.after(() => domain.close())
    let time = 1_000_000
    const sent = [], reports = [], keys = new Set()
    const deps = { now: () => time, checkTimeoutMs: options.checkTimeoutMs, timers: options.timers ?? { set: () => 1, clear() {} }, report: (kind, detail) => reports.push({ kind, ...detail }),
        deliver: async (to, message) => {
            sent.push({ to, ...message })
            if (options.deliver) return options.deliver(to, message)
            if (keys.has(message.key)) return { status: 'duplicate' }
            keys.add(message.key)
            return { status: 'delivered' }
        } }
    let waits = createWaits(domain, deps)
    t.after(() => waits.dispose())
    await waits.start()
    const declare = (service = waits, extra = {}) => service.declareKind({ refIsUnique: true, kind: 'sample-push', describe: '编出的推送模块', validate: () => true, fullText: ref => `sample_result ${ref}`, ...extra })
    declare()
    return { h, domain, sent, reports, declare, get waits() { return waits },
        advance: ms => { time += ms },
        restart: async () => { await waits.dispose(); waits = createWaits(domain, deps); await waits.start(); return waits },
    }
}

function trackedTimers() {
    const pending = new Map()
    let sequence = 0
    return { pending, timers: {
        set(fn, ms) { const id = ++sequence; pending.set(id, { fn, ms }); return id },
        clear(id) { pending.delete(id) },
    }, fire() {
        const [id, timer] = pending.entries().next().value
        pending.delete(id)
        return timer.fn()
    } }
}

test('旧推送登记先启动后声明：不用扫描就恢复落盘结局及 ref 语义', async t => {
    const clock = trackedTimers()
    const s = await setup(t, clock)
    const id = await s.waits.register({ kind: 'sample-push', ref: 'legacy-half-written' }, external)
    const original = s.domain.table('waits').get(id)
    await s.waits.ended('sample-push', original.ref, ended)
    const { refIsUnique, ...legacy } = original
    await s.domain.table('waits').put(id, legacy)
    await s.restart()
    assert.equal(s.waits.list(external)[0].state, 'waiting')
    assert.equal(clock.pending.size, 1, '只等缺声明宽限')
    s.declare()
    // 不 fire、不 sweep，也没有别的登记/ended；声明自己必须驱动恢复。
    await new Promise(resolve => setTimeout(resolve, 30))
    const inbox = await s.waits.next(external, { timeoutMs: 0 })
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].id, id)
    assert.equal(inbox[0].text, ended.text)
    assert.equal(s.domain.table('waits').get(id).refIsUnique, true)
    assert.deepEqual([...clock.pending.values()].map(timer => timer.ms), [7 * 86400000], '没有推送轮询，仅保留外部未取告警')
    await s.waits.ack([id], external)
    assert.equal(clock.pending.size, 0)
})

for (const entry of ['start', 'declare', 'ended']) test(`${entry} 历史登记逐项恢复：一条写入失败不挡后项，待处理原因可见且可重试`, async t => {
    const tables = new Map(), reports = []
    let blocked
    const domain = { table(name) {
        if (!tables.has(name)) tables.set(name, new Map())
        const rows = tables.get(name)
        return { entries: () => [...rows], get: id => rows.get(id), put: async (id, row) => {
            if (name === 'waits' && id === blocked && row.state === 'ended') throw new Error('development_fake 单项写入失败')
            rows.set(id, structuredClone(row))
        } }
    } }
    const deps = { timers: { set: () => 1, clear() {} }, deliver: async () => ({ status: 'delivered' }), report: (kind, detail) => reports.push({ kind, ...detail }) }
    let waits = createWaits(domain, deps)
    t.after(() => waits.dispose())
    const definition = { kind: 'development_fake-history', refIsUnique: true, describe: '逐项恢复测试', validate: () => true, fullText: () => 'development_fake_result' }
    waits.declareKind(definition)
    const bad = await waits.register({ kind: definition.kind, ref: 'same' }, external)
    const good = await waits.register({ kind: definition.kind, ref: 'same' }, external)
    const frozen = new Map(tables.get('waits'))
    if (entry !== 'ended') {
        await waits.ended(definition.kind, 'same', ended)
        tables.set('waits', frozen)
        await waits.dispose()
        waits = createWaits(domain, deps)
    }
    blocked = bad
    if (entry === 'start') await waits.start()
    else if (entry === 'declare') { waits.declareKind(definition); await new Promise(resolve => setTimeout(resolve, 20)) }
    else await assert.rejects(waits.ended(definition.kind, 'same', ended), /单项写入失败/)
    assert.equal(tables.get('waits').get(bad).state, 'waiting')
    assert.match(tables.get('waits').get(bad).pendingError.reason, /单项写入失败/, '原因跟随原持久登记保存')
    assert.equal(tables.get('waits').get(good).state, 'ended')
    assert.ok(reports.some(row => row.data?.waitId === bad && /单项写入失败/.test(row.text)), '待处理项和原因可定位')
    blocked = undefined
    await waits.sweep()
    assert.equal(tables.get('waits').get(bad).state, 'ended')
    assert.equal(tables.get('waits').get(bad).pendingError, undefined, '恢复成功清掉待处理原因')
})

test('推送历史恢复失败保留五分钟重试，成功后不留轮询计时器', async t => {
    const clock = trackedTimers()
    const s = await setup(t, clock)
    const id = await s.waits.register({ kind: 'sample-push', ref: 'retry-history' }, external)
    const table = s.domain.table('waits'), put = table.put.bind(table), original = table.get(id)
    await s.waits.ended('sample-push', 'retry-history', ended)
    await put(id, original)
    table.put = async (key, row) => { if (key === id && row.state === 'ended') throw new Error('development_fake 临时故障'); return put(key, row) }
    try {
        await s.restart()
        assert.deepEqual([...clock.pending.values()].map(timer => timer.ms), [300000])
    } finally { table.put = put }
    s.advance(300000)
    await clock.fire()
    assert.equal((await s.waits.next(external, { timeoutMs: 0 }))[0].id, id)
    await s.waits.ack([id], external)
    assert.equal(clock.pending.size, 0)
})

test('扫描冻结批次隔离：一个持久批次坏记录不挡另一批次，修复后仍用原键补交', async t => {
    const s = await setup(t)
    const bad = await s.waits.register({ kind: 'sample-push', ref: 'bad-batch' }, session('bad-owner'))
    const good = await s.waits.register({ kind: 'sample-push', ref: 'good-batch' }, session('good-owner'))
    await s.waits.ended('sample-push', 'bad-batch', ended)
    await s.waits.ended('sample-push', 'good-batch', ended)
    const table = s.domain.table('waits'), put = table.put.bind(table)
    const batch = { ids: [bad], key: `wait-${bad}`, text: 'development_fake 已冻结正文', to: 'bad-owner', fallback: false }
    await put(bad, { ...table.get(bad), batch })
    table.put = async (id, row) => { if (id === bad) throw new Error('development_fake 坏批次'); return put(id, row) }
    s.advance(10000)
    try {
        await s.waits.sweep()
        assert.equal(table.get(good).state, 'delivered')
        assert.equal(table.get(bad).deliveredAt, null)
        assert.ok(s.reports.some(row => row.data?.waitId === bad && /坏批次/.test(row.text)))
    } finally { table.put = put }
    await s.waits.sweep()
    assert.equal(table.get(bad).state, 'delivered')
    assert.equal(s.sent.find(row => row.to === 'bad-owner').key, batch.key)
    assert.equal(s.sent.filter(row => row.to === 'good-owner').length, 1)
})

test('ref 语义由声明决定：唯一轮询任务复用结局，可复用条件每次独立检查', async t => {
    const s = await setup(t)
    const definition = { kind: 'arbitrary-name', refIsUnique: true, check: () => null }
    s.declare(s.waits, definition)
    await s.waits.ended(definition.kind, 'same-ref', ended)
    const unique = await s.waits.register({ kind: definition.kind, ref: 'same-ref' }, external)
    assert.equal(s.waits.list(external).find(row => row.id === unique).state, 'ended', '轮询也可以是唯一任务号')
    let present = true
    s.declare(s.waits, { kind: 'arbitrary-condition', refIsUnique: false, check: () => present ? ended : null })
    const first = await s.waits.register({ kind: 'arbitrary-condition', ref: 'same-ref' }, external)
    assert.equal(s.waits.list(external).find(row => row.id === first).state, 'ended')
    present = false
    const second = await s.waits.register({ kind: 'arbitrary-condition', ref: 'same-ref' }, external)
    assert.equal(s.waits.list(external).find(row => row.id === second).state, 'waiting')
    await assert.rejects(s.waits.ended('arbitrary-condition', 'same-ref', ended), /可复用条件/)
    assert.equal([...s.domain.table('endings').entries()].length, 1, '可复用条件不缓存跨登记结局')
    await s.restart()
    s.declare(s.waits, { kind: 'arbitrary-condition', refIsUnique: false, check: () => present ? ended : null })
    await s.waits.sweep()
    assert.equal(s.waits.list(external).find(row => row.id === second).state, 'waiting')
    present = true; s.advance(30000); await s.waits.sweep()
    assert.equal(s.waits.list(external).find(row => row.id === second).state, 'ended')
    const full = s.waits.resultOf(definition.kind, 'same-ref')
    assert.deepEqual(full, ended)
    full.text = '不应修改真相源'
    assert.deepEqual(s.waits.resultOf(definition.kind, 'same-ref'), ended)
})

test('声明必须写明 ref 语义，可复用条件必须有检查函数', async t => {
    const s = await setup(t)
    assert.throws(() => s.declare(s.waits, { kind: 'missing-ref-meaning', refIsUnique: undefined }), /refIsUnique/)
    assert.throws(() => s.declare(s.waits, { kind: 'missing-check', refIsUnique: false }), /check/)
})

test('轮询登记开始计时，自动查到结束后停止轮询，交回后不留计时器', async t => {
    const clock = trackedTimers()
    const s = await setup(t, clock)
    let result = null, checks = 0
    s.declare(s.waits, { kind: 'sample-active-poll', pollSec: 1, check: () => { checks++; return result } })
    await s.waits.register({ kind: 'sample-active-poll', ref: 'poll' }, hub)
    assert.equal(checks, 1)
    assert.equal(clock.pending.size, 1)
    assert.equal([...clock.pending.values()][0].ms, 1000)
    result = ended; s.advance(1000); clock.fire()
    await waitFor(() => s.waits.list(hub)[0].state === 'ended', '轮询自动结束')
    await waitFor(() => clock.pending.size === 1 && [...clock.pending.values()][0].ms === 10000, '只剩合批投递计时器')
    s.advance(10000); clock.fire()
    await waitFor(() => s.waits.list(hub)[0].state === 'delivered' && clock.pending.size === 0, '交回后自动停止计时')
    assert.equal(checks, 2); assert.equal(s.sent.length, 1)
})

test('重启的轮询登记重新声明即开始计时，撤销最后一条就停', async t => {
    const clock = trackedTimers()
    const s = await setup(t, clock)
    const definition = { kind: 'sample-restored-poll', pollSec: 1, check: () => null }
    s.declare(s.waits, definition)
    const id = await s.waits.register({ kind: definition.kind, ref: 'restored' }, hub)
    await s.restart()
    assert.deepEqual([...clock.pending.values()].map(timer => timer.ms), [600000])
    s.declare(s.waits, definition)
    assert.deepEqual([...clock.pending.values()].map(timer => timer.ms), [1000])
    await s.waits.cancel(id, hub)
    assert.equal(clock.pending.size, 0)
})

test('撤销声明只为存量 waiting 登记排十分钟检查，恢复声明就停，缺失时自动交回', async t => {
    const clock = trackedTimers()
    const s = await setup(t, clock)
    const undo = s.declare(s.waits, { kind: 'sample-missing-timer' })
    await s.waits.register({ kind: 'sample-missing-timer', ref: 'missing' }, hub)
    undo()
    assert.deepEqual([...clock.pending.values()].map(timer => timer.ms), [600000])
    const undoAgain = s.declare(s.waits, { kind: 'sample-missing-timer' })
    assert.equal(clock.pending.size, 0)
    undoAgain(); s.advance(600000); clock.fire()
    await waitFor(() => s.waits.list(hub)[0].state === 'abandoned', '缺失种类自动终结')
    await waitFor(() => clock.pending.size === 1 && [...clock.pending.values()][0].ms === 10000, '只剩放弃结果投递')
    s.advance(10000); clock.fire()
    await waitFor(() => s.sent.length === 1 && clock.pending.size === 0, '放弃结果交回后停止计时')
})

test('推送结果按十秒合批和五分钟重试自动交回，交出后清掉计时器', async t => {
    const clock = trackedTimers()
    let attempts = 0
    const s = await setup(t, { ...clock, deliver: async () => ({ status: ++attempts === 1 ? 'unknown' : 'delivered' }) })
    await s.waits.register({ kind: 'sample-push', ref: 'retry-timer' }, hub)
    await s.waits.ended('sample-push', 'retry-timer', ended)
    assert.deepEqual([...clock.pending.values()].map(timer => timer.ms), [10000])
    s.advance(10000); clock.fire()
    await waitFor(() => attempts === 1 && [...clock.pending.values()].some(timer => timer.ms === 300000), '自动排五分钟重试')
    s.advance(300000); clock.fire()
    await waitFor(() => s.waits.list(hub)[0].state === 'delivered' && clock.pending.size === 0, '重试成功后停止计时')
    assert.equal(attempts, 2)
})

test('等待途中不交；推送与轮询结束、10 秒内合批且重复结束只交一次', async t => {
    const s = await setup(t)
    let result = null
    s.waits.declareKind({ refIsUnique: true, kind: 'sample-poll', describe: '编出的轮询模块', validate: () => true, check: () => result, pollSec: 2, fullText: ref => `sample_poll ${ref}` })
    const a = await s.waits.register({ kind: 'sample-push', ref: 'a', note: '第一件' }, session('sample-owner'))
    await s.waits.register({ kind: 'sample-poll', ref: 'b', note: '第二件' }, session('sample-owner'))
    await s.waits.sweep(); assert.equal(s.sent.length, 0)
    await s.waits.ended('sample-push', 'a', ended)
    s.advance(2000); result = ended; await s.waits.sweep()
    assert.equal(s.sent.length, 0)
    s.advance(8000); await s.waits.sweep()
    assert.equal(s.sent.length, 1)
    assert.match(s.sent[0].text, /第一件/); assert.match(s.sent[0].text, /第二件/); assert.match(s.sent[0].text, /success.*用时/s)
    assert.equal(s.sent[0].key, `wait-${a}`)
    await s.waits.ended('sample-push', 'a', ended); await s.waits.sweep()
    assert.equal(s.sent.length, 1)
})

test('ended 未交即重启仍交一次；投递成功但记账前崩溃用原键去重', async t => {
    const s = await setup(t)
    const id = await s.waits.register({ kind: 'sample-push', ref: 'a' }, session('sample-owner'))
    await s.waits.ended('sample-push', 'a', ended)
    await s.restart(); s.declare(); s.advance(10000); await s.waits.sweep()
    assert.equal(s.sent.length, 1)
    const saved = s.domain.table('waits').get(id)
    await s.domain.table('waits').put(id, { ...saved, state: 'ended', deliveredAt: null })
    await s.restart(); s.declare(); await s.waits.sweep()
    assert.equal(s.sent.length, 2)
    assert.equal(s.sent[1].key, s.sent[0].key)
    assert.equal(s.waits.list(session('sample-owner'))[0].state, 'delivered')
    await s.waits.sweep(); assert.equal(s.sent.length, 2)
})

test('unknown 每 5 分钟同键重交，连续 3 次报告异常并标交出', async t => {
    const s = await setup(t, { deliver: async () => ({ status: 'unknown' }) })
    await s.waits.register({ kind: 'sample-push', ref: 'a' }, session('sample-owner'))
    await s.waits.ended('sample-push', 'a', ended); s.advance(10000); await s.waits.sweep()
    s.advance(299999); await s.waits.sweep(); assert.equal(s.sent.length, 1)
    s.advance(1); await s.waits.sweep(); s.advance(300000); await s.waits.sweep()
    assert.equal(s.sent.length, 3); assert.equal(new Set(s.sent.map(x => x.key)).size, 1)
    assert.equal(s.reports.filter(x => x.kind === 'core/wait-delivery-unknown').length, 1)
    assert.equal(s.waits.list(hub)[0].state, 'delivered')
})

test('unavailable 转中枢，写原登记者，记 undeliverable', async t => {
    const s = await setup(t, { deliver: async to => ({ status: to === 'hub' ? 'held' : 'unavailable' }) })
    await s.waits.register({ kind: 'sample-push', ref: 'a' }, session('sample-missing'))
    await s.waits.ended('sample-push', 'a', ended); s.advance(10000); await s.waits.sweep()
    assert.equal(s.sent.length, 2); assert.equal(s.sent[1].to, 'hub'); assert.match(s.sent[1].text, /原登记者.*sample-missing/)
    assert.equal(s.waits.list(hub)[0].state, 'undeliverable')
})

test('外部 next 不 ack 重取同编号，ack 后不再取；其他人不能取或确认', async t => {
    const s = await setup(t)
    const id = await s.waits.register({ kind: 'sample-push', ref: 'a', note: '外部样本' }, external)
    const pending = s.waits.next(external)
    await s.waits.ended('sample-push', 'a', ended)
    const first = await pending
    assert.equal(first[0].id, id)
    assert.deepEqual(await s.waits.next(external, { timeoutMs: 0 }), first)
    await assert.rejects(s.waits.ack([id], { ...external, name: 'other-client' }), /自己/)
    await assert.rejects(s.waits.next(session('sample-owner')), /外部/)
    await s.waits.ack([id], external)
    assert.deepEqual(await s.waits.next(external, { timeoutMs: 0 }), [])
    assert.equal(s.sent.length, 0)
})

test('外部结果 7 天未取只报中枢一次，登记保留', async t => {
    const s = await setup(t)
    await s.waits.register({ kind: 'sample-push', ref: 'a' }, external)
    await s.waits.ended('sample-push', 'a', ended); s.advance(7 * 86400000); await s.waits.sweep(); await s.waits.sweep()
    assert.equal(s.sent.length, 1); assert.equal(s.sent[0].to, 'hub'); assert.match(s.sent[0].text, /sample-client.*7 天/s)
    assert.equal((await s.waits.next(external, { timeoutMs: 0 })).length, 1)
})

test('种类缺失新登记被拒；存量启动 10 分钟后 abandoned，重新声明也不续', async t => {
    const s = await setup(t)
    await assert.rejects(s.waits.register({ kind: 'sample-absent', ref: 'a' }, session('sample-owner')), /sample-absent.*没开/)
    await s.waits.register({ kind: 'sample-push', ref: 'a' }, session('sample-owner'))
    await s.restart(); s.advance(599999); await s.waits.sweep(); assert.equal(s.sent.length, 0)
    s.advance(1); await s.waits.sweep(); s.advance(10000); await s.waits.sweep()
    assert.equal(s.sent.length, 1); assert.match(s.sent[0].text, /等不下去了.*编出的推送模块.*没开/)
    s.declare(); await s.waits.ended('sample-push', 'a', ended)
    assert.equal(s.waits.list(hub)[0].state, 'abandoned')
})

test('超过 20000 字标总字数和全文办法；silent 终结不交', async t => {
    const s = await setup(t)
    await s.waits.register({ kind: 'sample-push', ref: 'long' }, session('sample-owner'))
    await s.waits.register({ kind: 'sample-push', ref: 'silent' }, session('sample-owner'))
    await s.waits.ended('sample-push', 'long', { status: 'success', text: '文'.repeat(20001), usage: { tokens: 4 } })
    await s.waits.ended('sample-push', 'silent', { ...ended, silent: true })
    s.advance(10000); await s.waits.sweep()
    assert.equal(s.sent.length, 1); assert.match(s.sent[0].text, /截了，共 20001 字/); assert.match(s.sent[0].text, /sample_result long/)
    assert.equal(s.waits.list(hub).find(x => x.ref === 'silent').state, 'delivered')
})

test('身份归属、验证、撤销及声明撤销；中枢角色跟随交回时的中枢', async t => {
    const s = await setup(t)
    s.waits.declareKind({ refIsUnique: true, kind: 'sample-private', describe: '编出的私有模块', validate: (_ref, caller) => caller.sessionId === 'allowed', fullText: () => 'sample_result' })
    await assert.rejects(s.waits.register({ kind: 'sample-private', ref: 'x' }, session('denied')), /验证/)
    const id = await s.waits.register({ kind: 'sample-push', ref: 'x' }, session('allowed'))
    assert.equal(s.waits.list(session('denied')).length, 0)
    await assert.rejects(s.waits.cancel(id, session('denied')), /自己/)
    await s.waits.cancel(id, session('allowed'))
    await s.waits.ended('sample-push', 'x', ended); s.advance(10000); await s.waits.sweep(); assert.equal(s.sent.length, 0)
    await s.waits.register({ kind: 'sample-push', ref: 'h' }, hub)
    await s.waits.ended('sample-push', 'h', ended); s.advance(10000); await s.waits.sweep(); assert.equal(s.sent[0].to, 'hub')
    const undo = s.waits.declareKind({ refIsUnique: true, kind: 'sample-remove', describe: '编出的模块', validate: () => true, fullText: () => 'sample_result' })
    undo(); await assert.rejects(s.waits.register({ kind: 'sample-remove', ref: 'x' }, hub), /没开/)
    await assert.rejects(s.waits.register({ kind: 'sample-push', ref: 'sub' }, { ...hub, viaSubagent: { sessionId: 'sample-child' } }), /子代理/)
})

test('next 最多挂 50 秒，超时为空；卸载结束挂起请求', async t => {
    const scheduled = new Map(); let sequence = 0
    const s = await setup(t, { timers: { set: (fn, ms) => { const id = ++sequence; scheduled.set(id, { fn, ms }); return id }, clear: id => scheduled.delete(id) } })
    const request = s.waits.next(external, { timeoutMs: 90000 })
    await new Promise(resolve => setImmediate(resolve))
    const timeout = [...scheduled.values()].find(item => item.ms === 50000)
    assert.ok(timeout); timeout.fn(); assert.deepEqual(await request, [])
    let release
    s.waits.declareKind({ refIsUnique: true, kind: 'sample-slow', describe: '编出的慢模块', validate: () => new Promise(resolve => { release = resolve }), fullText: () => 'sample_result' })
    const registering = s.waits.register({ kind: 'sample-slow', ref: 'slow' }, hub)
    await new Promise(resolve => setImmediate(resolve))
    const blocked = s.waits.next(external)
    await new Promise(resolve => setImmediate(resolve))
    const stillBounded = [...scheduled.values()].find(item => item.ms === 50000)
    assert.ok(stillBounded, '写队列被卡住也要装上 next 超时')
    stillBounded.fn(); assert.deepEqual(await blocked, [])
    release(true); await registering
    const second = s.waits.next(external)
    await new Promise(resolve => setImmediate(resolve)); await s.waits.dispose()
    assert.deepEqual(await second, [])
})

test('合批前落盘一半重启，恢复完整批次；cancel 与 ack 不接受别人的编号', async t => {
    const s = await setup(t)
    const a = await s.waits.register({ kind: 'sample-push', ref: 'a' }, session('sample-owner'))
    const b = await s.waits.register({ kind: 'sample-push', ref: 'b' }, session('sample-owner'))
    await s.waits.ended('sample-push', 'a', ended); await s.waits.ended('sample-push', 'b', ended)
    const batch = { ids: [a, b], key: `wait-${a}`, text: '编出的持久批次正文', to: 'sample-owner', fallback: false }
    await s.domain.table('waits').put(a, { ...s.domain.table('waits').get(a), batch })
    await s.restart(); s.declare(); s.advance(10000); await s.waits.sweep()
    assert.equal(s.sent.length, 1); assert.equal(s.sent[0].text, batch.text)
    assert.ok(s.waits.list(hub).every(row => row.state === 'delivered'))
    await assert.rejects(s.waits.ack([a], external), /自己/)
})

test('同一旧键的不同登记者重启后各自交回，转中枢的批次半落盘也不退回原会话', async t => {
    const s = await setup(t, { deliver: async () => ({ status: 'unknown' }) })
    s.declare(s.waits, { kind: 'sample-legacy' })
    for (const owner of ['sample-one', 'sample-two']) {
        await s.waits.register({ kind: 'sample-legacy', ref: 'same' }, session(owner), { legacyDeliveryKey: 'sample-legacy-key' })
    }
    await s.waits.ended('sample-legacy', 'same', ended); s.advance(10000); await s.waits.sweep()
    await s.restart(); s.declare(s.waits, { kind: 'sample-legacy' })
    s.advance(300000); await s.waits.sweep()
    assert.deepEqual(s.sent.slice(2).map(item => item.to).sort(), ['sample-one', 'sample-two'])
    s.declare()
    const a = await s.waits.register({ kind: 'sample-push', ref: 'a' }, session('sample-owner'))
    const b = await s.waits.register({ kind: 'sample-push', ref: 'b' }, session('sample-owner'))
    await s.waits.ended('sample-push', 'a', ended); await s.waits.ended('sample-push', 'b', ended)
    const original = { ids: [a, b], key: `wait-${a}`, text: '编出的批次', to: 'sample-owner', fallback: false }
    const fallback = { ...original, key: `${original.key}-undeliverable`, to: 'hub', fallback: true }
    await s.domain.table('waits').put(a, { ...s.domain.table('waits').get(a), batch: fallback, state: 'undeliverable' })
    await s.domain.table('waits').put(b, { ...s.domain.table('waits').get(b), batch: original })
    await s.restart(); s.advance(10000); await s.waits.sweep()
    assert.equal(s.sent.at(-1).to, 'hub')
    assert.equal(s.waits.list(hub).find(row => row.id === b).state, 'undeliverable')
})

async function within(promise) {
    let timer
    try {
        return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('其他种类被生产方回调堵住')), 500) })])
    } finally { clearTimeout(timer) }
}

for (const method of ['check', 'validate', 'fullText']) test(`${method} 不返回也不堵其他种类的结束、投递、ack 和取消`, async t => {
    const s = await setup(t)
    let release, entered
    const entering = new Promise(resolve => { entered = resolve })
    s.declare(s.waits, { kind: 'sample-stuck', [method]: () => new Promise(resolve => { release = resolve; entered() }) })
    const registering = s.waits.register({ kind: 'sample-stuck', ref: 'stuck' }, hub)
    await entering
    try {
        await within((async () => {
            const id = await s.waits.register({ kind: 'sample-push', ref: 'external' }, external)
            const canceled = await s.waits.register({ kind: 'sample-push', ref: 'cancel' }, external)
            await s.waits.cancel(canceled, external)
            await s.waits.ended('sample-push', 'external', ended)
            assert.equal((await s.waits.next(external, { timeoutMs: 0 }))[0].id, id)
            await s.waits.ack([id], external)
            const delivered = await s.waits.register({ kind: 'sample-push', ref: 'session' }, hub)
            await s.waits.ended('sample-push', 'session', ended)
            s.advance(10000)
            const sweeping = s.waits.sweep()
            await within((async () => {
                while (!s.sent.length) await new Promise(resolve => setImmediate(resolve))
            })())
            assert.match(s.sent[0].text, new RegExp(delivered))
            // 不等尚未完成的检查，先核查投递；退出测试前释放它。
            sweeping.catch(() => {})
        })())
    } finally {
        release(method === 'validate' ? true : method === 'fullText' ? 'sample_result' : null)
        await registering
    }
})

for (const checkTimeoutMs of [undefined, 25]) test(`生产方回调超时有界、按种类去重告警并在下次轮询恢复（${checkTimeoutMs ?? '默认'}）`, async t => {
    const scheduled = new Map(); let sequence = 0
    const s = await setup(t, { checkTimeoutMs, timers: {
        set: (fn, ms) => { const id = ++sequence; scheduled.set(id, { fn, ms }); return id }, clear: id => scheduled.delete(id),
    } })
    let recover = false, late, entered
    let entering = new Promise(resolve => { entered = resolve })
    s.declare(s.waits, { kind: 'sample-timeout', pollSec: 1, check: () => recover ? ended : new Promise(resolve => { late = resolve; entered() }) })
    const registering = s.waits.register({ kind: 'sample-timeout', ref: 'timeout' }, external)
    await entering
    try {
        const fire = () => {
            const timeout = [...scheduled.values()].find(item => item.ms === (checkTimeoutMs ?? 30000))
            assert.ok(timeout, '每次回调应有可配置的超时')
            timeout.fn()
        }
        fire(); const id = await within(registering)
        assert.equal(s.waits.list(external).find(row => row.id === id).state, 'waiting')
        entering = new Promise(resolve => { entered = resolve })
        s.advance(1000); const again = s.waits.sweep()
        await entering; fire(); await within(again)
        assert.equal(s.reports.filter(item => item.kind === 'core/wait-check-timeout').length, 1)
        assert.equal(s.reports.find(item => item.kind === 'core/wait-check-timeout').data.kind, 'sample-timeout')
        late({ status: 'wrong', text: '超时后的迟到结果' })
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(await s.waits.next(external, { timeoutMs: 0 }), [])
        recover = true; s.advance(1000); await within(s.waits.sweep())
        assert.equal((await s.waits.next(external, { timeoutMs: 0 }))[0].status, 'success')
        assert.equal(s.reports.filter(item => item.kind === 'core/wait-check-timeout').length, 1)
    } finally { late?.(null); await registering }
})

test('同一推送活的结束落盘一半崩溃，重启补齐第二条并且各交一次', async t => {
    const s = await setup(t)
    const a = await s.waits.register({ kind: 'sample-push', ref: 'same-push' }, external)
    const b = await s.waits.register({ kind: 'sample-push', ref: 'same-push' }, external)
    const table = s.domain.table('waits'), original = table.put.bind(table)
    table.put = async (id, row) => {
        if (id === b && row.state === 'ended') throw new Error('development_fake：第一条落盘后崩溃')
        return original(id, row)
    }
    try { await assert.rejects(s.waits.ended('sample-push', 'same-push', ended), /崩溃/) }
    finally { table.put = original }
    assert.equal(table.get(a).state, 'ended'); assert.equal(table.get(b).state, 'waiting')
    await s.restart() // 推送生产方还没重新声明也应补交。
    const received = await s.waits.next(external, { timeoutMs: 0 })
    assert.deepEqual(received.map(row => row.id).sort(), [a, b].sort())
    assert.ok(received.every(row => row.text === ended.text))
    await s.waits.ack([a, b], external)
    await s.restart(); assert.deepEqual(await s.waits.next(external, { timeoutMs: 0 }), [])
})

test('撤销使用 canceled 终态，不进入收件箱也不计作已交，重启后仍可识别', async t => {
    const s = await setup(t)
    const id = await s.waits.register({ kind: 'sample-push', ref: 'cancel-terminal' }, external)
    assert.equal(await s.waits.cancel(id, external), true)
    await s.waits.ended('sample-push', 'cancel-terminal', ended)
    await s.restart(); s.advance(7 * 86400000); await s.waits.sweep()
    assert.deepEqual(await s.waits.next(external, { timeoutMs: 0 }), [])
    const row = s.waits.list(external).find(row => row.id === id)
    assert.equal(row.state, 'canceled'); assert.equal(row.deliveredAt, null)
    assert.equal(s.waits.list(hub).filter(row => row.deliveredAt !== null).length, 0)
    assert.equal(s.sent.length, 0)
    await assert.rejects(s.waits.ack([id], external), /撤销/)
    assert.equal(await s.waits.cancel(id, external), false)
})

test('同种类的正常活不能清掉另一件仍超时的告警去重', async t => {
    const scheduled = new Map(); let sequence = 0, entered, release
    let entering = new Promise(resolve => { entered = resolve })
    const s = await setup(t, { checkTimeoutMs: 25, timers: {
        set: (fn, ms) => { const id = ++sequence; scheduled.set(id, { fn, ms }); return id }, clear: id => scheduled.delete(id),
    } })
    s.declare(s.waits, { kind: 'sample-mixed', pollSec: 1,
        check: ref => ref === 'normal' ? null : new Promise(resolve => { release = resolve; entered() }) })
    const registering = s.waits.register({ kind: 'sample-mixed', ref: 'stuck' }, external)
    await entering
    const fire = () => [...scheduled.values()].find(item => item.ms === 25).fn()
    fire(); await registering
    await s.waits.register({ kind: 'sample-mixed', ref: 'normal' }, external)
    entering = new Promise(resolve => { entered = resolve })
    s.advance(1000); const sweeping = s.waits.sweep()
    await entering; fire(); await sweeping
    release(null)
    assert.equal(s.reports.filter(item => item.kind === 'core/wait-check-timeout').length, 1)
})
