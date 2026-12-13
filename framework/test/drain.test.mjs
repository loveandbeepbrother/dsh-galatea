/**
 * 部署排空 `core.drain`：输入暂存、按序补交、重试与放弃，以及停机重启后的补交与去重。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDrain, drainDomainSpec } from '../core/drain.js'

import { makeTableOf, makeDrain, settle, seedHeld, startupClock } from './drain-harness.mjs'

test('development_fake 长退避放行后的晚到输入欠叫醒', async () => {
    let now = 0
    let available = false
    const seen = []
    const { drain, table, reports } = makeDrain({ now: () => now, deliver: async (to, message) => {
        if (message.key === 'development_fake-a' && !available) return { status: 'unavailable', reason: 'development_fake 出口未接回' }
        seen.push({ key: message.key, wake: message.wake })
        return { status: 'delivered' }
    } })
    const a = await seedHeld(table, 'development_fake-session', { key: 'development_fake-a', wake: 'next-turn' }, { attempts: 2 })
    await seedHeld(table, 'development_fake-session', { key: 'development_fake-b', wake: 'next-turn' })
    await seedHeld(table, 'development_fake-session', { key: 'development_fake-wake', wake: 'steer' })
    await drain.replayHeld('development_fake')
    assert.deepEqual(seen.map(x => x.key), ['development_fake-b', 'development_fake-wake'])
    available = true
    now = 15 * 60_000
    await drain.replayHeld('development_fake')
    assert.equal(seen.at(-1).wake, 'now', '晚到 A 用欠下的叫醒开轮')
    assert.equal(table('held').get(a), undefined)
    assert.equal(reports.filter(x => x.kind === 'core/drain-replay-delayed').length, 1)
    drain.dispose()
})

for (const wake of ['next-turn', 'none']) test(`development_fake 存储 wake 持久化重建后保留 ${wake} 升级，放行报告不重报`, async () => {
    let now = 0
    let available = false
    const seen = []
    const deliver = async (_to, message) => {
        if (message.key === 'development_fake-a' && !available) return { status: 'unavailable', reason: 'development_fake 离线' }
        seen.push(message)
        return { status: 'delivered' }
    }
    const first = makeDrain({ now: () => now, deliver })
    const id = await seedHeld(first.table, 'development_fake-session', { key: 'development_fake-a', wake }, { attempts: 2 })
    await seedHeld(first.table, 'development_fake-session', { key: 'development_fake-wake', wake: 'steer' })
    await first.drain.replayHeld('development_fake')
    const row = first.table('held').get(id)
    assert.equal(row.attempts, 3)
    const upgraded = wake === 'next-turn' ? 'now' : 'steer'
    assert.equal(row.message.wake, upgraded)
    const schema = drainDomainSpec.tables.held.valueSchema
    assert.equal(schema.parse(row).message.wake, upgraded)
    assert.equal(first.reports.filter(x => x.kind === 'core/drain-replay-delayed').length, 1)
    assert.deepEqual(first.reports.find(x => x.kind === 'core/drain-replay-delayed').data, { subject: id, to: 'development_fake-session', key: 'development_fake-a', reason: 'development_fake 离线', attempts: 3, nextAt: 900_000 })
    first.drain.dispose()
    const next = makeDrain({ table: first.table, now: () => now, deliver })
    await next.drain.start()
    now = 900_000
    await next.drain.replayHeld('restart')
    assert.equal(next.table('held').get(id).message.wake, upgraded, '失败后再次写退避也保留叫醒方式')
    assert.equal(next.reports.filter(x => x.kind === 'core/drain-replay-delayed').length, 0)
    available = true
    now += 3_600_000
    await next.drain.replayHeld('development_fake')
    assert.equal(seen.at(-1).wake, wake === 'next-turn' ? 'now' : 'steer')
    assert.equal(seen.filter(x => x.key === 'development_fake-a').length, 1)
    assert.equal(next.drain.status().held, 0)
    next.drain.dispose()
})

for (const wake of ['next-turn', 'none']) test(`development_fake 长退避没有先行叫醒时保持 ${wake}`, async () => {
    let now = 0
    let available = false
    const seen = []
    const { drain, table } = makeDrain({ now: () => now, deliver: async (_to, message) => {
        if (message.key === 'development_fake-a' && !available) return { status: 'unavailable' }
        seen.push(message)
        return { status: 'delivered' }
    } })
    const id = await seedHeld(table, 'development_fake-session', { key: 'development_fake-a', wake }, { attempts: 2 })
    await seedHeld(table, 'development_fake-session', { key: 'development_fake-b', wake: 'next-turn' })
    await drain.replayHeld('development_fake')
    assert.equal(table('held').get(id).message.wake, wake)
    available = true
    now = 900_000
    await drain.replayHeld('development_fake')
    assert.equal(seen.at(-1).wake, wake)
    assert.equal(seen.filter(x => x.key === 'development_fake-a').length, 1)
    drain.dispose()
})

test('development_fake 前两档按目标会话保序，其他会话不受影响，放弃后后续照交', async () => {
    let now = 0
    const tried = []
    const { drain, table, reports, timers } = makeDrain({ now: () => now, resolveTarget: to => to === 'hub' ? 'development_fake-session' : to, deliver: async (_to, message) => {
        tried.push(message.key)
        return message.key === 'development_fake-a' ? { status: 'unavailable' } : { status: 'delivered' }
    } })
    await seedHeld(table, 'hub', { key: 'development_fake-a', wake: 'next-turn' })
    await seedHeld(table, 'development_fake-session', { key: 'development_fake-b', wake: 'next-turn' })
    await seedHeld(table, 'development_fake-other', { key: 'development_fake-other', wake: 'next-turn' })
    await drain.replayHeld('development_fake')
    assert.deepEqual(tried, ['development_fake-a', 'development_fake-other'])
    assert.equal(timers.findLast(x => !x.cleared).ms, 60_000, '不因被压住的 B 到期而空转')
    now = 60_000
    await drain.replayHeld('development_fake')
    assert.deepEqual(tried, ['development_fake-a', 'development_fake-other', 'development_fake-a'])
    now = 360_000
    await drain.replayHeld('development_fake')
    assert.equal(tried.at(-1), 'development_fake-b')
    for (const ms of [900_000, 3_600_000, 10_800_000]) { now += ms; await drain.replayHeld('development_fake') }
    assert.equal(reports.filter(x => x.kind === 'core/drain-replay-delayed').length, 1)
    assert.equal(reports.filter(x => x.kind === 'core/drain-replay-abandoned').length, 1)
    assert.equal(drain.status().held, 0)
    const terminal = await seedHeld(table, 'development_fake-session', { key: 'development_fake-a', wake: 'next-turn' }, { attempts: 5 })
    await seedHeld(table, 'development_fake-session', { key: 'development_fake-tail', wake: 'next-turn' })
    await drain.replayHeld('development_fake')
    assert.equal(table('held').get(terminal), undefined)
    assert.equal(tried.at(-1), 'development_fake-tail')
    drain.dispose()
})

test('development_fake 叫醒债务写失败保留叫醒记录，duplicate 只终结不补债', async () => {
    let now = 0
    const accepted = new Set()
    const { drain, table, reports } = makeDrain({ now: () => now, deliver: async (_to, message) => {
        if (message.key === 'development_fake-a') return { status: 'unavailable' }
        const duplicate = accepted.has(message.key)
        accepted.add(message.key)
        return { status: duplicate ? 'duplicate' : 'delivered' }
    } })
    const a = await seedHeld(table, 'development_fake-session', { key: 'development_fake-a', wake: 'next-turn' }, { attempts: 2 })
    const wake = await seedHeld(table, 'development_fake-session', { key: 'development_fake-wake', wake: 'steer' })
    const put = table('held').put
    let failed = false
    table('held').put = async (id, value) => {
        if (id === a && value.message.wake === 'now' && !failed) { failed = true; throw new Error('development_fake 债务写失败') }
        return put(id, value)
    }
    await drain.replayHeld('development_fake')
    assert.equal(table('held').get(wake).attempts, 1, '已交叫醒不提前终结')
    assert.equal(table('held').get(a).message.wake, 'next-turn')
    now = 60_000
    await drain.replayHeld('development_fake')
    assert.equal(table('held').get(a).message.wake, 'next-turn', '按裁定不为已交 B 的 duplicate 补债')
    assert.equal(table('held').get(wake), undefined)
    assert.equal(accepted.size, 1)
    assert.equal(reports.some(x => x.text.includes('记录欠叫醒失败')), true)
    drain.dispose()
})


test('begin 阶段与完整 status：再 begin 返回同一排空编号、onBegin 只调一次', async () => {
    let tick = 1000
    const { drain } = makeDrain({ now: () => tick++ })
    const begins = []
    drain.onBegin(mark => begins.push(mark))
    const first = await drain.begin({ by: 'deploy', maxMs: 5000 })
    assert.equal(first.fresh, true)
    assert.equal(drain.active, true)
    assert.deepEqual(drain.status(), {
        active: true,
        phase: 'draining',
        drainId: first.drainId,
        since: first.since,
        until: first.until,
        by: 'deploy',
        held: 0,
        waiting: 0,
        pendingBegins: 0,
        stashing: 0,
        unsafe: [],
    })
    const second = await drain.begin({ by: 'deploy-again', maxMs: 9999 })
    assert.deepEqual(second, { ...first, fresh: false })
    assert.equal(second.fresh, false)
    assert.equal(drain.status().until, first.until)
    assert.equal(begins.length, 1)
    // onBegin 的 DrainMarkWithId 必须包含本次 drainId。
    assert.deepEqual(begins[0], { since: first.since, until: first.until, by: 'deploy', drainId: first.drainId })
})

test('连续 begin 串行：首个写标记挂住时入口屏障立即生效', async () => {
    const { drain, table } = makeDrain()
    const marks = table('marks')
    const put = marks.put
    let release
    let started
    const writing = new Promise(resolve => { started = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    marks.put = async (...args) => {
        started()
        await blocked
        return put(...args)
    }
    const firstPromise = drain.begin({ by: 'one' })
    assert.equal(drain.active, true)
    assert.equal(drain.status().pendingBegins, 1)
    await writing
    const secondPromise = drain.begin({ by: 'two' })
    assert.equal(drain.status().pendingBegins, 2)
    release()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.equal(first.fresh, true)
    assert.equal(second.fresh, false)
    assert.equal(second.drainId, first.drainId)
    assert.equal(drain.status().pendingBegins, 0)
})

test('队列轮到时检查 begin 截止时间，过期不打标记', async () => {
    const { drain, table } = makeDrain()
    const marks = table('marks')
    const put = marks.put
    let release
    let started
    const writing = new Promise(resolve => { started = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    marks.put = async (...args) => {
        started()
        await blocked
        return put(...args)
    }
    const first = drain.begin({ by: 'one' })
    await writing
    const expired = drain.begin({ by: 'two', deadlineAt: -1 })
    release()
    await first
    assert.deepEqual(await expired, { fresh: false, status: 'expired' })
    assert.equal([...marks.entries()].length, 1)
})

test('hold 同一 to+key 只存一条；带 id 的返回 messageId；不同 to 同一 key 存两条', async () => {
    const { drain } = makeDrain()
    await drain.begin({ by: 'deploy' })
    assert.deepEqual(await drain.hold('main', { key: 'k', id: 'm1', text: 'hi' }), { status: 'held', messageId: 'm1' })
    assert.deepEqual(await drain.hold('main', { key: 'k', id: 'm2', text: 'hi' }), { status: 'held', messageId: 'm2' })
    assert.equal(drain.status().held, 1)
    await drain.hold('other', { key: 'k', text: 'hi' })
    assert.equal(drain.status().held, 2)
    assert.deepEqual(await drain.hold('third', { key: 'x' }), { status: 'held' })
})

test('end 按存入先后补交；delivered/duplicate 删掉；unavailable 和 reject 留着重试、attempts 为 1；计数与 onEnded 对', async () => {
    const delivered = []
    const { drain, reports } = makeDrain({
        deliver: async (to, message) => {
            delivered.push({ to, key: message.key })
            if (message.key === 'a') return { status: 'delivered' }
            if (message.key === 'b') return { status: 'duplicate' }
            if (message.key === 'c') return { status: 'unavailable', reason: '会话取不到' }
            if (message.key === 'd') throw new Error('投递炸了')
            return { status: 'delivered' }
        },
    })
    const ended = []
    drain.onEnded(arg => ended.push(arg))
    await drain.begin({ by: 'deploy' })
    await drain.hold('to-a', { key: 'a' })
    await drain.hold('to-b', { key: 'b' })
    await drain.hold('to-c', { key: 'c' })
    await drain.hold('to-d', { key: 'd' })
    const result = await drain.end()
    assert.deepEqual(result, { ended: true, replayed: 2, failed: 2, unknown: 0, waiting: 2 })
    assert.deepEqual(ended, [{ reason: 'manual', replayed: 2, failed: 2, unknown: 0, waiting: 2 }])
    assert.deepEqual(delivered.map(item => item.key), ['a', 'b', 'c', 'd'])
    assert.equal(drain.status().held, 2)
    const failed = reports.filter(item => item.kind === 'core/drain-replay-failed')
    assert.equal(failed.length, 2)
    assert.deepEqual(failed[0].data, { to: 'to-c', key: 'c', attempts: 1, nextAt: 60000, preview: '' })
    assert.match(failed[0].text, /to-c/)
    assert.match(failed[0].text, /会话取不到/)
    assert.match(failed[0].text, /第 1 次/)
    assert.deepEqual(failed[1].data, { to: 'to-d', key: 'd', attempts: 1, nextAt: 60000, preview: '' })
    assert.match(failed[1].text, /to-d/)
    assert.match(failed[1].text, /投递炸了/)
})

test('排空到期定时器仍自动收尾', async () => {
    const delivered = []
    const { drain, reports, timers } = makeDrain({
        deliver: async (to, message) => { delivered.push(message.key); return { status: 'delivered' } },
    })
    await drain.hold('main', { key: 'k' })
    await drain.begin({ by: 'deploy', maxMs: 5000 })
    assert.equal(drain.active, true)
    const expireTimer = timers.find(item => item.ms === 5000)
    assert.ok(expireTimer)
    assert.equal(expireTimer.unrefed, true)
    expireTimer.fn()
    await settle()
    assert.equal(drain.active, false)
    assert.equal(drain.status().held, 0)
    assert.deepEqual(delivered, ['k'])
    const expired = reports.filter(item => item.kind === 'core/drain-expired')
    assert.equal(expired.length, 1)
    assert.equal(expired[0].text, '排空标记到期自动解除（by deploy）：部署脚本可能没走完')
})

test('start：没过期的标记清掉不报；过期的清掉并报；有标记时 active 为 true、无标记无 held 时 false', async () => {
    {
        let tick = 1000
        const { drain, reports } = makeDrain({ now: () => tick })
        await drain.begin({ by: 'deploy', maxMs: 60000 })
        const result = await drain.start()
        assert.deepEqual(result, { hadMark: true, held: 0 })
        assert.equal(drain.active, true)
        assert.equal(reports.filter(item => item.kind === 'core/drain-expired').length, 0)
    }
    {
        let tick = 1000
        const { drain, reports } = makeDrain({ now: () => tick })
        await drain.begin({ by: 'deploy', maxMs: 1000 })
        tick = 3000
        const result = await drain.start()
        assert.deepEqual(result, { hadMark: true, held: 0 })
        assert.equal(drain.active, true)
        const expired = reports.filter(item => item.kind === 'core/drain-expired')
        assert.equal(expired.length, 1)
        assert.match(expired[0].text, /by deploy/)
        assert.match(expired[0].text, /上次部署可能没走完/)
    }
    {
        const { drain } = makeDrain()
        assert.deepEqual(await drain.start(), { hadMark: false, held: 0 })
        assert.equal(drain.active, false)
    }
})

test('并发 end：只结束一次排空、每条只交一遍，旧编号调用返回 ended false', async () => {
    let deliveries = 0
    const ended = []
    const { drain } = makeDrain({ deliver: async () => { deliveries += 1; return { status: 'delivered' } } })
    drain.onEnded(arg => ended.push(arg))
    await drain.begin({ by: 'deploy' })
    await drain.hold('main', { key: 'k1' })
    await drain.hold('main', { key: 'k2' })
    const first = drain.end()
    const second = drain.end()
    assert.deepEqual(await Promise.all([first, second]), [
        { ended: true, replayed: 2, failed: 0, unknown: 0, waiting: 0 },
        { ended: false },
    ])
    assert.equal(deliveries, 2)
    assert.equal(drain.status().held, 0)
    assert.deepEqual(ended, [
        { reason: 'manual', replayed: 2, failed: 0, unknown: 0, waiting: 0 },
    ])
})

test('补交失败：记录退避保留；空闲重试成功但不再通知 onEnded', async () => {
    let tick = 1000
    const delivered = []
    let calls = 0
    const ended = []
    const { drain, reports, timers, table } = makeDrain({
        now: () => tick,
        deliver: async (to, message) => {
            calls += 1
            if (calls === 1) return { status: 'unavailable', reason: '会话取不到' }
            delivered.push(message.key)
            return { status: 'delivered' }
        },
    })
    drain.onEnded(arg => ended.push(arg))
    await drain.begin({ by: 'deploy' })
    await drain.hold('main', { key: 'k', text: '一段预览文本' })
    const first = await drain.end()
    assert.deepEqual(first, { ended: true, replayed: 0, failed: 1, unknown: 0, waiting: 1 })
    assert.equal(drain.status().held, 1)
    const heldEntries = [...table('held').entries()]
    assert.equal(heldEntries.length, 1)
    assert.equal(heldEntries[0][1].attempts, 1)
    assert.equal(heldEntries[0][1].nextAt, 61000)
    const failed = reports.filter(item => item.kind === 'core/drain-replay-failed')
    assert.equal(failed.length, 1)
    assert.equal(failed[0].data.attempts, 1)
    assert.equal(failed[0].data.nextAt, 61000)
    assert.equal(failed[0].data.preview, '一段预览文本')
    assert.match(failed[0].text, /第 1 次/)
    assert.match(failed[0].text, /约 1 分钟后再试/)
    // 拨到 nextAt 以后，手动触发重试定时器。
    tick = 61000
    const retry = timers[timers.length - 1]
    assert.equal(retry.ms, 60000)
    retry.fn()
    await settle()
    assert.deepEqual(delivered, ['k'])
    assert.equal(drain.status().held, 0)
    assert.deepEqual(ended, [
        { reason: 'manual', replayed: 0, failed: 1, unknown: 0, waiting: 1 },
    ])
})

test('连续失败到第 6 次：报 core/drain-replay-abandoned、data 带完整 message、记录删掉', async () => {
    const message = { key: 'k', text: '完整原文'.repeat(200) }
    const { drain, reports, table } = makeDrain({
        deliver: async () => ({ status: 'unavailable', reason: '一直失败' }),
    })
    await drain.begin({ by: 'deploy' })
    await drain.hold('main', message)
    const [[id, value]] = [...table('held').entries()]
    await table('held').put(id, { ...value, attempts: 5, nextAt: 0 })
    const result = await drain.end()
    assert.deepEqual(result, { ended: true, replayed: 0, failed: 1, unknown: 0, waiting: 0 })
    assert.equal(drain.status().held, 0)
    assert.equal([...table('held').entries()].length, 0)
    const abandoned = reports.filter(item => item.kind === 'core/drain-replay-abandoned')
    assert.equal(abandoned.length, 1)
    assert.equal(abandoned[0].data.attempts, 6)
    assert.equal(abandoned[0].data.message.key, 'k')
    assert.equal(abandoned[0].data.message.text.length, 800)
    assert.match(abandoned[0].text, /试了 6 次/)
    assert.match(abandoned[0].text, /放弃了/)
})

test('unknown 计 unknown、报告含完整原文且删除记录', async () => {
    const text = '编造原文'.repeat(160)
    const { drain, reports, table } = makeDrain({ deliver: async () => ({ status: 'unknown' }) })
    await drain.begin({ by: 'deploy' })
    await drain.hold('main', { key: 'k', text })
    const [[id]] = [...table('held').entries()]
    const result = await drain.end()
    assert.deepEqual(result, { ended: true, replayed: 0, failed: 0, unknown: 1, waiting: 0 })
    assert.equal(drain.status().held, 0)
    assert.equal([...table('held').entries()].length, 0)
    const unknown = reports.filter(item => item.kind === 'core/drain-replay-unknown')
    assert.equal(unknown.length, 1)
    assert.match(unknown[0].text, /落盘结果不明/)
    assert.ok(unknown[0].text.includes(text))
    assert.equal(unknown[0].data.subject, id)
    assert.deepEqual(unknown[0].data.message, { key: 'k', text })
})

test('启动补交发现无就绪事件的依赖晚到，清空后放行', async () => {
    const delivered = []
    const clock = startupClock()
    const issues = new Map([['channels', '渠道尚未打开']])
    const table = makeTableOf()
    const drain = createDrain({
        ...clock, table,
        startupStatus: () => ({ assembled: true, issues, required: ['channels'] }),
        dependenciesOf: (_, reply) => reply?.to === 'exit' ? ['channels'] : [],
        deliver: async (to, message) => { delivered.push(message.key); return { status: 'delivered' } },
        report: (_, detail) => assert.fail(detail.text),
    })
    await seedHeld(table, 'main', { key: 'k', reply: { to: 'exit' } })
    await drain.start()
    await drain.replayHeld('restart')
    assert.deepEqual(delivered, [])
    issues.clear()
    await clock.advance(2 * 60_000)
    assert.deepEqual(delivered, ['k'])
    assert.equal(drain.status().phase, 'idle')
})

test('启动补交短退避时旧件 A、B 和新件 N 同一解析目标保序', async () => {
    const clock = startupClock()
    const table = makeTableOf()
    const delivered = []
    let failed = false
    const drain = createDrain({
        ...clock, table, resolveTarget: to => to === 'hub' ? 'main' : to,
        report() {},
        deliver: async (_, { key }) => {
            if (key === 'A' && !failed) { failed = true; return { status: 'unavailable' } }
            delivered.push(key)
            return { status: 'delivered' }
        },
    })
    await seedHeld(table, 'hub', { key: 'A' })
    await seedHeld(table, 'main', { key: 'B' })
    await drain.start()
    await drain.replayHeld('restart')
    assert.equal(drain.blocks('main'), true)
    assert.equal(drain.blocks('other'), false)
    await drain.hold('main', { key: 'N' }, { at: 10_000 })
    assert.deepEqual(delivered, [])
    await clock.advance(60_000)
    assert.deepEqual(delivered, ['A', 'B', 'N'])
    assert.equal(drain.status().phase, 'idle')
})

test('真实 Loader 等待正常兑现，渠道导入或启动失败时保留 held', async () => {
    const { Entry, EntryTree } = await import('@deepseek-ai/cordis-plugin-loader')
    const { startupReplayStatus } = await import('../core/index.js')
    const errors = []
    const channel = {
        options: { name: '@loveandbeepbrother/dsh-galatea-channels' },
        parent: { tree: { async import() { throw new Error('渠道导入失败') } } },
        ctx: { logger: { error: error => errors.push(error.message) } },
        _init: Entry.prototype._init,
    }
    const loader = {
        await: EntryTree.prototype.await,
        getTasks: EntryTree.prototype.getTasks,
        *entries() {
            yield channel
            yield { options: { name: '@loveandbeepbrother/dsh-galatea-team' }, disabled: true }
            yield { options: { name: 'unrelated-optional-plugin' }, fiber: { state: 3 } }
        },
    }
    const domains = new Map([['mind_framework_drain', {}]])
    const services = new Map([['loader', loader]])
    const ctx = { storageDomain: domains, get: name => services.get(name) }
    const status = () => startupReplayStatus(ctx, domains.get('mind_framework_drain'), true, false)
    const { drain, table } = makeDrain({
        startupStatus: status,
        dependenciesOf: (_, reply) => reply?.to === 'exit' ? ['channels'] : [],
    })
    const restore = async () => {
        await loader.await()
        await drain.replayHeld('restart')
    }
    const id = await seedHeld(table, 'main', { key: 'original-key', reply: { to: 'exit' } })
    await drain.start()
    const init = Entry.prototype.init.call(channel)
    await loader.await()
    await init
    assert.deepEqual(errors, ['渠道导入失败'])
    assert.equal(channel.fiber, undefined)
    await restore()
    assert.match(status().issues.get('channels'), /补交依赖未启动/)
    assert.equal(table('held').get(id).key, 'original-key')

    channel.fiber = { state: 1 }
    channel.fiber.inertia = Promise.resolve().then(() => {
        channel.fiber.state = 3
        channel.fiber.inertia = undefined
        throw new Error('渠道恢复写入失败')
    })
    await assert.doesNotReject(loader.await())
    await restore()
    assert.match(status().issues.get('channels'), /补交依赖未启动/)
    assert.equal(table('held').get(id).key, 'original-key')

    channel.fiber.state = 2
    await restore()
    assert.match(status().issues.get('channels'), /渠道恢复服务未就绪/)
    assert.equal(table('held').get(id).key, 'original-key')
    domains.set('galatea_channels', {})
    services.set('assistantChannels', {})
    await restore()
    assert.equal(table('held').get(id), undefined)
    assert.equal(drain.active, false)
})

for (const outcome of ['晚到就绪', '核验失败后修复', '卸载后才就绪']) {
    test(`Core 启动补交：Loader 已结算、团队域${outcome}`, async t => {
        const { makeHarness, waitFor, withTimeout } = await import('./harness.mjs')
        const { EntryTree } = await import('@deepseek-ai/cordis-plugin-loader')
        const clock = startupClock(1000)
        const h = await makeHarness(t, { core: false, coreConfig: { contentDirectory: null }, coreDeps: clock })
        const agent = await h.createSession('main')
        const initialCore = await h.mountCore()
        await initialCore.sessions.assign('main', 'team', { team: 'test', member: 'member', by: { kind: 'program', plugin: 'test' } })
        await h.unmountCore()
        const { loader, storageDomain } = h.ctx
        const teamName = '@loveandbeepbrother/dsh-galatea-team'
        const teamSpec = { ...drainDomainSpec, name: 'galatea_team' }
        const verifying = Promise.withResolvers()
        let verification = Promise.withResolvers()
        const { Config: domainConfig } = await import('@deepseek-ai/dsh-storage-domain')
        if ('verifyOpen' in (domainConfig.dict ?? {})) {
            // 宿主建好域、登记以前等 verifyOpen：核验失败要走“关掉已建的域再重开”。
            storageDomain.config.verifyOpen = ({ spec }) => {
                if (spec.name !== teamSpec.name) return
                verifying.resolve()
                return verification.promise
            }
        } else {
            // 宿主没有 verifyOpen：读完快照、公布以前挂起。
            const { kv } = h.ctx.storage.backend.get('json')
            const open = kv.open.bind(kv)
            t.mock.method(kv, 'open', async descriptor => {
                const unit = await open(descriptor)
                if (descriptor.name === teamSpec.name) {
                    const loadAll = unit.loadAll.bind(unit)
                    t.mock.method(unit, 'loadAll', async (...args) => {
                        const snapshot = await loadAll(...args)
                        verifying.resolve()
                        await verification.promise
                        return snapshot
                    })
                }
                return unit
            })
        }

        let opening
        let openTeam
        const importEntry = EntryTree.prototype.import
        // development_fake 团队插件沿用实际顺序：同步返回，开域后登记准入。
        t.mock.method(EntryTree.prototype, 'import', function (name, ...args) {
            if (name !== teamName) return importEntry.call(this, name, ...args)
            return {
                name: teamName,
                inject: ['core', 'storageDomain'],
                apply(ctx) {
                    let disposed = false
                    let domain
                    ctx.effect(() => () => {
                        disposed = true
                        return domain?.close()
                    })
                    openTeam = () => {
                        opening = ctx.storageDomain.open(teamSpec).then(opened => {
                            if (disposed) return opened.close()
                            domain = opened
                            ctx.core.turnGate.register('team', { admit: () => ({ ok: true }) })
                        })
                        void opening.catch(() => {})
                        return opening
                    }
                    openTeam()
                },
            }
        })
        const entryId = await loader.create({ name: teamName })
        const message = key => ({ key, text: key, source: { kind: 'note' }, speaker: { kind: 'program', plugin: 'test' }, wake: 'none' })
        const original = await storageDomain.open(drainDomainSpec)
        const id = await seedHeld(name => original.table(name), 'main', message('original-key'))
        const terminal = await seedHeld(name => original.table(name), 'main', message('terminal-key'))
        await original.table('delivered').put(terminal, { heldId: terminal, at: 0 })
        await original.close()

        const inboxKeys = () => agent.inbox.nextStep.map(item => item.source.deliveryKey)
        try {
            const core = await h.mountCore()
            await withTimeout(loader.await(), 'Loader 结算')
            await withTimeout(verifying.promise, '团队域登记前挂起')
            await settle()
            assert.equal(loader.resolve(entryId).fiber.state, 2)
            assert.equal(storageDomain.get(teamSpec.name), undefined)
            const held = storageDomain.get(drainDomainSpec.name).table('held')
            assert.equal(held.get(id).key, 'original-key')
            assert.equal(core.drain.active, true)
            assert.deepEqual(inboxKeys(), [])

            if (outcome === '卸载后才就绪') {
                await h.unmountCore()
                verification.resolve()
                await opening
                await clock.advance(10 * 60_000)
                assert.deepEqual(inboxKeys(), [])
                const reopened = await storageDomain.open(drainDomainSpec)
                assert.equal(reopened.table('held').get(id).key, 'original-key')
                await reopened.close()
                return
            }

            assert.equal((await core.deliver('main', message('new-while-held'))).status, 'held')
            if (outcome === '核验失败后修复') {
                verification.reject(new Error('团队域打开失败'))
                await assert.rejects(opening, /团队域打开失败/)
            }
            await clock.advance(10 * 60_000)
            assert.deepEqual(inboxKeys(), [])
            assert.equal(held.get(id).key, 'original-key')
            assert.equal(core.drain.active, true)

            if (outcome === '核验失败后修复') {
                verification = Promise.withResolvers()
                verification.resolve()
                await openTeam()
            } else {
                verification.resolve()
                await opening
            }
            await waitFor(() => !core.drain.active, '团队准入登记后自动排空')
            assert.equal(held.get(id), undefined)
            assert.deepEqual(inboxKeys(), ['original-key', 'new-while-held'])
            h.ctx.reflect.notify(['loader'])
            h.ctx.reflect.notify(['loader'])
            await clock.advance(10 * 60_000)
            assert.equal((await core.deliver('main', message('new-after-replay'))).status, 'delivered')
            assert.deepEqual(inboxKeys(), ['original-key', 'new-while-held', 'new-after-replay'])
        } finally {
            verification.resolve()
            await opening?.catch(() => {})
        }
    })
}

test('退避写不进存储：报出来并短时保序；本进程照内存退避，不每趟重交', async () => {
    const tried = []
    const { drain, table, reports } = makeDrain({ deliver: async (to, message) => {
        tried.push(message.key)
        return message.key === 'bad' ? { status: 'unavailable', reason: '会话不在' } : { status: 'delivered' }
    } })
    await seedHeld(table, 'main', { key: 'bad' })
    await seedHeld(table, 'main', { key: 'good' })
    await drain.start()
    const realPut = table('held').put
    table('held').put = async () => { throw new Error('磁盘满') }
    const first = await drain.replayHeld('one')
    assert.deepEqual(first, { replayed: 0, failed: 1, unknown: 0, waiting: 1 })
    assert.equal(reports.filter(entry => entry.kind === 'core/drain-replay-failed' && entry.text.includes('磁盘满')).length, 1)
    table('held').put = realPut
    await drain.replayHeld('two')
    assert.deepEqual(tried, ['bad'])
    assert.equal(drain.status().held, 2)
    assert.equal(drain.status().waiting, 1)
})

test('hasPendingHeld 按暂存项的原意和顶层投递键识别开轮输入', async () => {
    const { drain, table } = makeDrain()
    for (const [message, expected] of [
        [{ source: { kind: 'turn-gate' } }, false],
        [{ key: 'sample', source: { kind: 'note', deliveryWake: 'none' } }, false],
        [{ source: { kind: 'schedule', form: 'notice' } }, false],
        [{ key: 'sample', wake: 'now', source: { kind: 'schedule', form: 'notice', deliveryWake: 'now' } }, true],
        [{ key: 'sample', wake: 'now', source: { kind: 'user-approval', deliveryWake: 'now' } }, true],
        [{ key: 'sample', wake: 'next-turn', source: { kind: 'user-approval' } }, false],
        [{ source: { kind: 'development-fake-unregistered' } }, true],
    ]) {
        await table('held').put('sample', { to: 's', key: 'sample', message, at: 0, order: 1, attempts: 0, nextAt: 0 })
        assert.equal(drain.hasPendingHeld('s'), expected, JSON.stringify(message))
    }
})

test('挪存 A 短退避时 B、N 等待，退避结束保持 A、B、N 顺序', async () => {
    let tick = 1000
    const tried = []
    const delivered = []
    const { drain, table, timers } = makeDrain({ now: () => tick, deliver: async (_to, message) => {
        tried.push(message.key)
        if (message.key === 'A' && tried.length === 1) return { status: 'unavailable', reason: '暂时取不到' }
        delivered.push(message.key)
        return { status: 'delivered' }
    } })
    const id = (await drain.begin({ by: 'deploy' })).drainId
    const ticket = drain.registerStash(id, 'session', 2)
    await drain.hold('session', { key: 'A' }, ticket.positions[0])
    await drain.hold('session', { key: 'B' }, ticket.positions[1])
    drain.finishStash(ticket, { remaining: 0, reason: null })
    await drain.hold('session', { key: 'N' })
    assert.deepEqual(await drain.end(), { ended: true, replayed: 0, failed: 1, unknown: 0, waiting: 1 })
    assert.deepEqual(tried, ['A'])
    assert.deepEqual(delivered, [])
    const [[, row]] = [...table('held').entries()]
    assert.equal(row.key, 'A')
    assert.equal(row.nextAt, 61000)
    tick = 60999
    await drain.replayHeld('before-backoff')
    assert.deepEqual(tried, ['A'], '未到退避时间也不越过 A 交 B、N')
    tick = 61000
    const retry = timers.findLast(timer => !timer.cleared && timer.ms === 1)
    assert.ok(retry)
    retry.fn()
    await settle()
    assert.deepEqual(delivered, ['A', 'B', 'N'])
    assert.deepEqual(tried, ['A', 'A', 'B', 'N'])
    assert.equal(drain.status().held, 0)
    drain.dispose()
})

test('旁路 pass 的 P 入箱后被挪存，补交排在更早存下的 N 前面', async t => {
    const { makeHarness } = await import('./harness.mjs')
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    await h.ctx.core.drain.begin({ by: 'deploy', maxMs: 60_000 })
    const message = key => ({ key, text: key, source: { kind: 'note' }, speaker: { kind: 'program', plugin: 'test' }, wake: 'none' })
    assert.equal((await h.ctx.core.deliver('main', message('N'))).status, 'held')
    assert.equal((await h.ctx.core.deliver('main', { ...message('P'), drain: 'pass' })).status, 'delivered')
    assert.equal(h.ctx.core.drain.status().held, 1)
    assert.equal(agent.inbox.nextStep.length, 1, 'P 穿过屏障进箱，N 留在排空存储')
    h.ctx.emit('agent/status', { agent, status: 'idle' })
    const deadline = Date.now() + 5000
    while (h.ctx.core.drain.status().held !== 2 && Date.now() < deadline) await settle()
    assert.equal(h.ctx.core.drain.status().held, 2)
    assert.equal(agent.inbox.nextStep.length, 0, 'P 已被真实转空闲监听挪存')
    const held = h.ctx.storageDomain.get('mind_framework_drain').table('held')
    const rows = [...held.entries()].map(([, row]) => row)
    assert.equal(rows.find(row => row.message.text === 'P').at, 0)
    assert.ok(rows.find(row => row.message.text === 'N').at > 0)
    await h.ctx.core.drain.end()
    const received = agent.inbox.nextStep.map(item => item.content.map(block => block.text ?? '').join(''))
    assert.deepEqual(received, ['P', 'N'])
    assert.equal(h.ctx.core.drain.status().held, 0)
})

test('P10 end 等已登记的挪存落盘后才删标记并补交', async () => {
    const { drain, table } = makeDrain()
    const id = (await drain.begin({ by: 'deploy' })).drainId
    const ticket = drain.registerStash(id, 'session', 1)
    const ending = drain.end()
    await settle()
    assert.equal(drain.status().phase, 'closing')
    assert.equal(table('marks').get('mark') !== undefined, true)
    await drain.hold('session', { key: 'stash-key' })
    await drain.recordUnkeyed(ticket, [])
    drain.finishStash(ticket, { remaining: 0, reason: null })
    assert.equal((await ending).ended, true)
    assert.equal(table('marks').get('mark'), undefined)
})

test('P10 end 删除失败留在 closing，30 秒后重试；重复 end 立即唤醒', async () => {
    const { drain, table, reports, timers } = makeDrain()
    await drain.begin({ by: 'deploy' })
    const marks = table('marks')
    const remove = marks.delete
    let failures = 0
    marks.delete = async key => { if (failures++ < 1) throw new Error('删不掉'); return remove(key) }
    const ending = drain.end()
    await settle()
    assert.equal(drain.status().phase, 'closing')
    assert.equal(reports.some(item => item.kind === 'core/drain-end-failed'), true)
    const retry = timers.find(item => item.ms === 30_000 && !item.cleared)
    assert.ok(retry)
    retry.fn()
    assert.equal((await ending).ended, true)
    assert.equal(drain.status().phase, 'idle')
    assert.equal(reports.filter(item => item.kind === 'core/drain-end-failed').length, 1)

    await drain.begin({ by: 'again' })
    marks.delete = async key => { if (failures++ < 2) throw new Error('再失败'); return remove(key) }
    const waitingEnd = drain.end()
    await settle()
    const wakeEnd = drain.end()
    const [ended, notEnded] = await Promise.all([waitingEnd, wakeEnd])
    assert.equal(ended.ended, true)
    assert.deepEqual(notEnded, { ended: false })

    await drain.begin({ by: 'dispose-wait' })
    marks.delete = async () => { throw new Error('持续失败') }
    const disposedEnd = drain.end()
    await settle()
    drain.dispose()
    assert.deepEqual(await disposedEnd, { ended: false, status: 'disposed' })
})

test('P10 start 分两段、报告并留住无键证据，replayHeld 后回 idle；快照是副本', async () => {
    const delivered = []
    const ended = []
    const { drain, table, reports } = makeDrain({ deliver: async (to, message) => { delivered.push(message.key); return { status: 'delivered' } } })
    await seedHeld(table, 'main', { key: 'pending' })
    await table('unkeyed_left').put('row', { sessionId: 's1', drainId: 'old', count: 2, bySource: { user: 1, reminder: 1 }, messageIds: ['m1', 'm2'], at: 1 })
    drain.onEnded(value => ended.push(value))
    assert.deepEqual(await drain.start(), { hadMark: false, held: 1 })
    assert.deepEqual(delivered, [])
    assert.equal(drain.status().phase, 'replaying')
    const warning = reports.find(item => item.kind === 'core/drain-unkeyed-left')
    assert.match(warning.text, /有 2 条没投递键/)
    const evidence = drain.unkeyedLeft()
    evidence[0].bySource.user = 90
    evidence[0].messageIds.push('changed')
    assert.equal(drain.unkeyedLeft()[0].bySource.user, 1)
    assert.equal(drain.unkeyedLeft()[0].messageIds.length, 2)
    await drain.replayHeld('restart')
    assert.deepEqual(delivered, ['pending'])
    assert.equal(drain.status().phase, 'idle')
    assert.equal(ended[0].reason, 'restart')
    assert.equal(drain.unkeyedLeft().length, 1)
})

test('P10 写标记失败后仍补交 opening 期间已存的输入并原错返回', async () => {
    const delivered = []
    const { drain, table } = makeDrain({ deliver: async (to, message) => { delivered.push(message.key); return { status: 'delivered' } } })
    const marks = table('marks')
    marks.put = async () => {
        await drain.hold('main', { key: 'during-opening' })
        throw new Error('mark failed')
    }
    await assert.rejects(drain.begin({ by: 'deploy' }), /mark failed/)
    await settle()
    assert.deepEqual(delivered, ['during-opening'])
    assert.equal(drain.status().phase, 'idle')
})

test('delivered 标记跨 drain 实例阻止重复投递', async () => {
    let deliveries = 0
    const table = makeTableOf()
    const first = createDrain({ table, deliver: async () => { deliveries += 1; return { status: 'delivered' } }, report() {}, timers: { set: () => null, clear() {} } })
    const id = await seedHeld(table, 'main', { key: 'durable' })
    await first.start()
    const remove = table('held').delete
    table('held').delete = async key => { if (key === id) throw new Error('held 删除失败'); return remove(key) }
    await first.replayHeld('first-instance')
    assert.equal(table('delivered').get(id).heldId, id)
    const second = createDrain({ table, deliver: async () => { deliveries += 1; return { status: 'delivered' } }, report() {}, timers: { set: () => null, clear() {} } })
    await second.start()
    await second.replayHeld('second-instance')
    assert.equal(deliveries, 1)
})

// G02-06：查询和 unknown 定位使用解析后的目标，存储仍保留原始别名。
test('hub 存储行按当前中枢查询，排除叫醒和终结行', async () => {
    let hub = 'session-a'
    const { drain, table } = makeDrain({ resolveTarget: to => to === 'hub' ? hub : to })
    await drain.begin({ by: 'deploy' })
    await drain.hold('hub', { key: 'wake', source: { kind: 'turn-gate' } })
    assert.equal(drain.hasPendingHeld('session-a'), false)
    await drain.hold('hub', { key: 'real', source: { kind: 'user' } })
    assert.equal(drain.hasPendingHeld('session-a'), true)
    assert.equal(drain.hasPendingHeld('hub'), false)
    hub = 'session-b'
    assert.equal(drain.hasPendingHeld('session-a'), false)
    assert.equal(drain.hasPendingHeld('session-b'), true)
    const [id, row] = [...table('held').entries()].find(([, value]) => value.key === 'real')
    assert.equal(row.to, 'hub')
    await table('delivered').put(id, { heldId: id, at: 0 })
    assert.equal(drain.hasPendingHeld('session-b'), false)
})

test('hub 的 unknown 报告使用投递时解析的会话号，完整保留原始目标', async () => {
    let hub = 'session-a'
    const { drain, reports, table } = makeDrain({
        resolveTarget: to => to === 'hub' ? hub : to,
        deliver: async () => { hub = 'session-b'; return { status: 'unknown' } },
    })
    await drain.begin({ by: 'deploy' })
    const message = { key: 'unknown-hub', text: '完整原文' }
    await drain.hold('hub', message)
    const [[id, row]] = [...table('held').entries()]
    assert.equal(row.to, 'hub')
    await drain.end()
    const warning = reports.find(item => item.kind === 'core/drain-replay-unknown')
    assert.equal(warning.sessionId, 'session-a')
    assert.match(warning.text, /session-a/)
    assert.ok(warning.text.includes(message.text))
    assert.deepEqual(warning.data, { subject: id, to: 'hub', key: message.key, message })
})
