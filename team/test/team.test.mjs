// @runs-on: both
/**
 * team：账本规则（名册、消息、看板 revision、做的人不能验收、批准门只追加）；@ 叫醒、提示、排队和三道闸；上升、代录批准、
 * 名册和导出只给对的人；Agent SDK 成员跑着时的提示；上下文段。基础夹具使用宿主/模型替身，资源登记与 finding 归并使用真实工厂，R16 另接真实 Core。例子都是编造的。
 */
import { test } from 'node:test'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Config, apply, createLedger, isInside, startOfDayBeijing, wakeText } from '../index.js'
import * as TeamModule from '../index.js'
import { createPrompt } from '../../framework/core/prompt.js'
import { makeHarness } from '../../framework/test/harness.mjs'
import { worktreeWriters } from '@loveandbeepbrother/dsh-galatea/executor'

import { harness, memoryTables, settle, until, DEMO, ROSTER, demoTeam, WORK_ROOT } from './team-harness.mjs'

test('team 成员轮次与工作树补权双向拦截，结束后解除', async t => {
    const parent = await mkdtemp(join(tmpdir(), 'development_fake_member-'))
    const cwd = join(parent, 'code')
    const h = harness({ sessions: { 'ses-code': { team: 'demo', member: 'code' } } })
    t.after(async () => { await h.dispose(); await rm(parent, { recursive: true, force: true }) })
    const ledger = createLedger(h.tables)
    await ledger.setRoster('demo', { code: { kind: 'lead', runner: 'native' } }, 'hub')
    await ledger.setRepo('demo', { path: join(parent, '..', 'development_fake_repo'), main: 'main', test: null, worktrees: parent }, 'hub')
    const writers = worktreeWriters(h.ctx.core)
    const finish = writers.begin(parent, 'team 工作树补权', { exclusive: true })
    try { assert.match(h.admission().beforeActive('ses-code'), /team 工作树补权/) }
    finally { finish() }
    assert.equal(h.admission().beforeActive('ses-code'), null)
    h.status('ses-code', 'running')
    assert.match(writers.conflict(cwd, { exclusive: true }), /team 成员 demo\/code \(ses-code\)/)
    assert.match(writers.conflict(parent, { exclusive: true }), /team 成员 demo\/code \(ses-code\)/)
    h.status('ses-code', 'idle')
    assert.equal(writers.conflict(parent, { exclusive: true }), null)
})

test('实际原生成员与同目录普通写入者双向互斥，不按名册判', async t => {
    const parent = await mkdtemp(join(tmpdir(), 'development_fake_native_member-'))
    const cwd = join(parent, 'code'), id = 'ses-code'
    const h = harness({ sessions: { [id]: { team: 'demo', member: 'code' } } })
    t.after(async () => { await h.dispose(); await rm(parent, { recursive: true, force: true }) })
    const ledger = createLedger(h.tables)
    await ledger.setRoster('demo', { code: { kind: 'lead', runner: 'agent-sdk' } }, 'hub')
    await ledger.setRepo('demo', { path: join(parent, '..', 'development_fake_repo'), main: 'main', test: null, worktrees: parent }, 'hub')
    const writers = worktreeWriters(h.ctx.core)
    const finish = writers.begin(cwd, 'development_fake_plain')
    try {
        assert.match(h.admission().beforeActive(id, 'native'), /development_fake_plain/)
        assert.equal(h.admission().beforeActive(id, 'agent-sdk'), null)
    } finally { finish() }
    assert.equal(h.admission().beforeActive(id, 'native'), null)
    h.status(id, 'running', 'native')
    assert.throws(() => writers.begin(cwd, 'development_fake_plain'), /team 成员 demo\/code/)
    h.status(id, 'idle')
    writers.begin(cwd, 'development_fake_plain')()
    h.status(id, 'running', 'agent-sdk')
    writers.begin(cwd, 'development_fake_plain')()
})

test('正式准入：人的输入只看额度，其它输入依次检查小时轮数、active 并发和额度', async () => {
    const h = await demoTeam({ config: { maxTurnsPerHour: 0, maxRunning: 1 }, quota: { windows: { five_hour: { utilization: 0.8 } } } })
    const admit = h.admission().admit
    assert.deepEqual(await admit('ses-code', { inputs: [{ sourceKind: 'ui', speaker: { kind: 'user' } }] }), { wait: 'five_hour 额度到了 70%' })
    assert.deepEqual(await admit('ses-code', { inputs: [{ sourceKind: 'team-message', speaker: { kind: 'session', sessionId: 'ses-prod' } }] }), { wait: '这一小时已经开了 0 轮' })
    const free = await demoTeam({ config: { maxRunning: 1 }, quota: null })
    free.status('ses-prod', 'running')
    assert.deepEqual(await free.admission().admit('ses-code', { inputs: [{ sourceKind: 'team-message', speaker: { kind: 'program', plugin: 'team' } }] }), { wait: '已经有 1 个成员在跑' })
    free.status('ses-prod', 'idle')
    free.status('ses-code', 'running')
    assert.deepEqual(await free.admission().admit('ses-art', { inputs: [{ sourceKind: 'team-message', speaker: { kind: 'program', plugin: 'team' } }] }), { wait: '已经有 1 个成员在跑' }, 'native 成员同样占并发名额')
})

test('D01：正式 admit 只读，放行与拒绝均不写账、不计轮、不投递或占预判名额', async t => {
    const base = memoryTables()
    const writes = []
    const tables = name => {
        const table = base(name)
        return {
            ...table,
            put: async (key, value) => { writes.push(['put', name, key]); return table.put(key, value) },
            delete: async key => { writes.push(['delete', name, key]); return table.delete(key) },
        }
    }
    const h = await demoTeam({ tables, config: { maxTurnsPerHour: 2, maxRunning: 1 } })
    t.after(() => h.dispose())
    h.admission().admitted('ses-code')
    await settle()
    const names = ['rosters', 'messages', 'board', 'approvals', 'states', 'meta', 'queue', 'directs']
    const snapshot = () => structuredClone(names.map(name => [name, base(name).entries()]))
    const before = snapshot()
    const writeCount = writes.length
    const deliveryCount = h.deliveries.length
    const inputs = [{ sourceKind: 'team-message', speaker: { kind: 'program', plugin: 'development_fake' } }]
    for (let index = 0; index < 3; index += 1) assert.deepEqual(await h.admission().admit('ses-code', { inputs }), { ok: true }, '反复放行不会把已有的一轮计数加到上限')
    h.status('ses-prod', 'running')
    assert.deepEqual(await h.admission().admit('ses-code', { inputs }), { wait: '已经有 1 个成员在跑' })
    h.status('ses-prod', 'idle')
    h.setQuota({ state: 'limited' })
    assert.deepEqual(await h.admission().admit('ses-code', { inputs }), { wait: '额度受限' })
    h.setQuota(null)
    await settle()
    assert.deepEqual(snapshot(), before, '全部账本表，包括轮次、序号和队列，判前判后完全相同')
    assert.equal(writes.length, writeCount, '连同值重写也不允许')
    assert.equal(h.deliveries.length, deliveryCount)
    assert.deepEqual(base('states').get('demo_code').turns, [1_000_000])
    h.as('ses-prod')
    const routed = await h.call('team_post', { to: ['art'], text: 'admit 没有留下刚叫过的占位' })
    assert.equal(routed.delivered.art, '叫醒了', '真正做并发预判的 route 仍有空位')
    h.admission().admitted('ses-code')
    assert.deepEqual(await h.admission().admit('ses-code', { inputs }), { wait: '这一小时已经开了 2 轮' }, '只有显式 admitted 才把 live 轮数从一加到二')
})

test('D06：maxRunning 默认二且忽略旧配置，按 team 覆盖新的全局上限', async t => {
    const inputs = [{ sourceKind: 'task-result', speaker: { kind: 'program', plugin: 'development_fake' } }]
    const defaults = new Config({ maxRunningAgentSdk: 0, gatedRunners: ['agent-sdk'] })
    assert.equal(defaults.maxRunning, 2)
    const h = await demoTeam({ config: { maxRunningAgentSdk: 0, gatedRunners: ['agent-sdk'] } })
    t.after(() => h.dispose())
    h.status('ses-prod', 'running')
    assert.deepEqual(await h.admission().admit('ses-code', { inputs }), { ok: true }, '旧 maxRunningAgentSdk=0 不生效，默认二仍有一个位置')
    h.status('ses-art', 'running')
    assert.deepEqual(await h.admission().admit('ses-code', { inputs }), { wait: '已经有 2 个成员在跑' }, '默认二确实限制所有执行方')
    h.setQuota({ state: 'limited' })
    assert.deepEqual(await h.admission().admit('ses-code', { inputs: [{ speaker: { kind: 'user' } }] }), { wait: '额度受限' }, '旧 gatedRunners 不会让 native 成员免查额度')

    const overridden = await demoTeam({ config: { maxRunning: 3, maxRunningByTeam: { demo: 1 }, maxRunningAgentSdk: 0 } })
    t.after(() => overridden.dispose())
    overridden.status('ses-prod', 'running')
    assert.deepEqual(await overridden.admission().admit('ses-code', { inputs }), { wait: '已经有 1 个成员在跑' }, 'demo 的覆盖一优先于全局三')
    overridden.as('hub-1')
    await overridden.call('team_roster_set', { team: 'other', members: ROSTER })
    for (const member of ['prod', 'code', 'art', 'watch']) overridden.bind(`other-${member}`, 'other', member)
    overridden.status('other-prod', 'running')
    overridden.status('other-art', 'running')
    assert.deepEqual(await overridden.admission().admit('other-code', { inputs }), { ok: true }, '未覆盖的 team 用新全局三，不受 demo 或旧名影响')
    overridden.status('other-watch', 'running')
    assert.deepEqual(await overridden.admission().admit('other-code', { inputs }), { wait: '已经有 3 个成员在跑' })
})

test('正式准入按成员会话读额度；limited 无数值拒绝，读取失败或 unknown 放行', async () => {
    const h = await demoTeam({ quota: sessionId => sessionId === 'ses-code'
        ? { windows: { five_hour: { utilization: 0.8 } } }
        : sessionId === 'ses-art' ? { windows: { five_hour: { utilization: 0.2 } } }
            : sessionId === 'ses-watch' ? { state: 'limited' }
                : sessionId === 'ses-review' ? { state: 'unknown' } : Promise.reject(new Error('quota unavailable')) })
    h.bind('ses-review', 'demo', 'review')
    const inputs = [{ sourceKind: 'ui', speaker: { kind: 'user' } }]
    assert.deepEqual(await h.admission().admit('ses-code', { inputs }), { wait: 'five_hour 额度到了 70%' })
    assert.deepEqual(await h.admission().admit('ses-art', { inputs }), { ok: true })
    assert.deepEqual(await h.admission().admit('ses-watch', { inputs }), { wait: '额度受限' })
    assert.deepEqual(await h.admission().admit('ses-review', { inputs }), { ok: true })
    assert.deepEqual(await h.admission().admit('ses-prod', { inputs }), { ok: true }, '读取失败放行')
})

test('接着用户群的成员被叫醒时，开头写明这一轮的回复不进群、要发就用 assistant_channel_send', async () => {
    const h = await demoTeam({ groups: ['ses-code'] })
    h.as('ses-prod')
    await h.call('team_post', { text: '看一下伤害公式', to: ['code'] })
    assert.match(h.deliveries[0].text, /【team demo 群消息】\n（这一轮的回复不发到你接的群里；要让用户在群里看到，用 assistant_channel_send。）\n#1 prod @code/)
    assert.deepEqual(h.deliveries[0].reply, { to: 'none' })
})

test('成员换了模型就换新对话（交接文档写明原因和它名下还开着的条目）；只改推理强度不换；重启后第一次从会话记录里找上一次的选择', async () => {
    const h = await demoTeam({ events: { 'ses-code': [{ type: 'model/selection', seq: 3, data: { provider: 'demo-a', model: 'demo-1' } }] } })
    h.as('ses-prod')
    await h.call('team_board_create', { block: 'task', title: '伤害公式', owner: 'code' })
    h.select('ses-code', 9, { provider: 'demo-a', model: 'demo-1', reasoningEffort: 'high' })
    await settle()
    assert.equal(h.handoffs.length, 0, '只改推理强度不换')
    h.select('ses-code', 12, { provider: 'demo-b', model: 'demo-2' })
    await until(() => h.handoffs.length > 0)
    assert.equal(h.handoffs.length, 1)
    assert.equal(h.handoffs[0].sessionId, 'ses-code')
    assert.equal(h.handoffs[0].options.resume, false, '换模型后等下一条消息，不自行开轮')
    const text = await readFile(h.handoffs[0].document, 'utf8')
    assert.match(text, /# demo · code 换新对话[\s\S]*换了模型（demo-a\/demo-1 → demo-b\/demo-2）[\s\S]*task-1（task，todo）伤害公式/)
    assert.ok(h.handoffs[0].document.startsWith(join(tmpdir(), `team-handoffs-${process.pid}`)), '测试里写在临时目录')
    await rm(dirname(h.handoffs[0].document), { recursive: true, force: true })
    h.select('ses-prod', 5, { provider: 'demo-a', model: 'demo-1' })
    await settle()
    assert.equal(h.handoffs.length, 1, '会话记录里没有上一次的选择：不算换')
})

test('会话绑成成员时附一段说明给它的下一轮（角色、名下开着的条目），不换对话；名册里没有的不附', async () => {
    const h = await demoTeam()
    h.as('ses-prod')
    await h.call('team_board_create', { block: 'task', title: '伤害公式', owner: 'code' })
    h.owners.delete('ses-code')
    h.bind('ses-code-2', 'demo', 'code')
    await until(() => h.attached.some(item => item.key === 'team-bound'))
    const notes = h.attached.filter(item => item.key === 'team-bound')
    assert.equal(notes.length, 1)
    assert.equal(notes[0].sessionId, 'ses-code-2')
    assert.match(notes[0].text, /起这个会话是 demo 的 code（lead）[\s\S]*task-1（task，todo）伤害公式/)
    assert.equal(h.handoffs.length, 0, '绑定不换对话：聊过的会话绑上来也不丢上下文')
    h.bind('ses-stranger', 'demo', 'nobody')
    await settle()
    assert.equal(h.attached.filter(item => item.key === 'team-bound').length, 1, '名册里没有这个成员：不附')
})

test('成员说明每个会话一份：重复绑只留最新的，解绑撤掉没交出去的，改绑到别的成员换成新身份', async () => {
    const h = await demoTeam()
    h.owners.delete('ses-code')
    h.owners.delete('ses-art')
    h.bind('ses-x', 'demo', 'code')
    await until(() => h.attached.some(item => item.key === 'team-bound'))
    h.advance(1000)
    h.bind('ses-x', 'demo', 'code')
    await settle()
    assert.equal(h.attached.filter(item => item.sessionId === 'ses-x').length, 1, '重复绑：同一个键覆盖，不累积')
    h.unbind('ses-x')
    await settle()
    assert.equal(h.attached.filter(item => item.sessionId === 'ses-x').length, 0, '解绑：没交出去的说明撤掉')
    h.bind('ses-x', 'demo', 'code')
    await until(() => h.attached.some(item => item.sessionId === 'ses-x'))
    h.bind('ses-x', 'demo', 'art')
    await until(() => h.attached.some(item => item.sessionId === 'ses-x' && /demo 的 art/.test(item.text)))
    const notes = h.attached.filter(item => item.sessionId === 'ses-x')
    assert.equal(notes.length, 1, '改绑：只剩新身份的那份')
    assert.doesNotMatch(notes[0].text, /demo 的 code/)
})

test('名册里的模型：不写就是默认的 memberModel；写了别的要带 modelReason；成员会话选的模型和名册对不上时报 team/model-mismatch，不替中枢改选', async () => {
    const h = await demoTeam()
    await assert.rejects(
        h.call('team_roster_set', { team: 'demo', members: { ...ROSTER, code: { kind: 'lead', runner: 'native', model: 'demo-light' } } }),
        /modelReason/,
    )
    await h.call('team_roster_set', { team: 'demo', members: { ...ROSTER, code: { kind: 'lead', runner: 'native', model: 'demo-light', modelReason: '示例：额度不够时顶上' } } })
    const mismatches = () => h.reports.filter(item => item.kind === 'team/model-mismatch')
    h.select('ses-code', 4, { provider: 'demo-a', model: 'demo-light' })
    await settle()
    assert.equal(mismatches().length, 0, '和名册写的一样：不报')
    h.select('ses-art', 4, { provider: 'demo-a', model: 'demo-light' })
    await settle()
    assert.equal(mismatches().length, 1, '名册没写、默认是 opus：选了别的就报')
    assert.match(mismatches()[0].text, /demo 的 art 选了 demo-light，名册里写的是 opus（默认）/)
    h.select('ses-art', 6, { provider: 'demo-a', model: 'opus' })
    await settle()
    assert.equal(mismatches().length, 1, '改回默认的：不再报')
    h.select('ses-code', 8, { provider: 'demo-a', model: 'opus' })
    await settle()
    assert.equal(mismatches().length, 2, '名册写了 demo-light：选回 opus 也算对不上')
})

test('名册：只有中枢能建和改；成员名、kind、runner 不对就报错；改了立即生效', async () => {
    const h = harness({ sessions: DEMO })
    await settle()
    h.as('hub-1')
    await assert.rejects(h.call('team_roster_set', { team: 'demo', members: { prod: { kind: 'boss', runner: 'native' } } }), /kind 取/)
    await assert.rejects(h.call('team_roster_set', { team: 'demo', members: { user: { kind: 'lead', runner: 'native' } } }), /不能用 user/)
    await h.call('team_roster_set', { team: 'demo', members: ROSTER })
    h.as('ses-prod')
    await assert.rejects(h.call('team_roster_set', { team: 'demo', members: {} }), /只有中枢能改名册/)
    const [listed] = await h.call('team_list', {})
    assert.equal(listed.members.prod.online, true)
    assert.equal(listed.members.review.online, false, '名册里有、没有会话的算没上线')
    assert.equal(h.tools.get('team_roster_set').meta.team, undefined, '名册工具不给 team 角色')
})

test('@ 空闲的成员就叫醒；没上线的写明；广播不叫醒；紧急广播只有制作人能发', async () => {
    const h = await demoTeam()
    h.as('ses-prod')
    const sent = await h.call('team_post', { text: '战斗原型的伤害公式先按草案做', to: ['code', 'review'] })
    assert.equal(sent.delivered.code, '叫醒了')
    assert.match(sent.delivered.review, /没上线/)
    assert.equal(h.deliveries.length, 1)
    assert.equal(h.deliveries[0].to, 'ses-code')
    assert.equal(h.deliveries[0].source.kind, 'team-message')
    assert.match(h.deliveries[0].text, /#1 prod @code @review：\n战斗原型的伤害公式先按草案做/)
    assert.deepEqual(h.deliveries[0].reply, { to: 'none' }, 'team 消息开的轮回复不外发')
    assert.doesNotMatch(h.deliveries[0].text, /不发到你接的群里/, '没接群的成员不写这句')
    await h.call('team_post', { text: '今天的目标：跑通一场战斗' })
    assert.equal(h.deliveries.length, 1, '广播不叫醒')
    h.as('ses-code')
    await assert.rejects(h.call('team_post', { text: '大家看一下', urgent: true }), /只有制作人能发/)
    h.as('ses-prod')
    const urgent = await h.call('team_post', { text: '全体暂停提交', urgent: true })
    assert.deepEqual(Object.keys(urgent.delivered).sort(), ['art', 'code', 'review', 'watch'])
})

test('跑着的成员被 @：即使已到小时上限也整条插话，这一轮结束后不再交', async () => {
    const long = `接口先别动，${'等字段定了再接着写；'.repeat(12)}`
    for (const [session, member] of [['ses-code', 'code'], ['ses-art', 'art']]) {
        const h = await demoTeam({ config: { maxTurnsPerHour: 1 } })
        h.admission().admitted(session)
        h.status(session, 'running')
        h.as('ses-prod')
        const sent = await h.call('team_post', { text: long, to: [member] })
        assert.equal(sent.delivered[member], '正在跑：整条插进它这一轮')
        assert.equal(h.deliveries.length, 1, `${member}：在跑时就交了`)
        assert.equal(h.deliveries[0].to, session)
        assert.equal(h.deliveries[0].wake, 'steer')
        assert.ok(h.deliveries[0].text.includes(long), '整条原文，不是前几个字')
        assert.equal(h.attached.length, 0, '不再附提示')
        assert.deepEqual(h.hookProviders, [], '不再挂 PostToolUse 提示')
        h.status(session, 'idle')
        await settle()
        assert.equal(h.deliveries.length, 1, `${member}：这一轮结束后不再交`)
    }
})

test('队列中的旧消息不被新 steer 的提示水位跳过', async () => {
    const h = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.9 } } } })
    h.as('ses-prod')
    await h.call('team_post', { to: ['code'], text: 'queued first' })
    assert.deepEqual((await h.call('team_list', {}))[0].queued[0].messages, [1])

    h.status('ses-code', 'running')
    h.setQuota(null)
    await h.call('team_post', { to: ['code'], text: 'steered second' })
    assert.equal(h.deliveries.filter(item => item.to === 'ses-code').length, 1, '#2 已 steer 一次')
    assert.deepEqual((await h.call('team_list', {}))[0].queued[0].messages, [1], '#1 仍由队列负责')

    h.status('ses-code', 'idle')
    await until(() => h.deliveries.filter(item => item.to === 'ses-code').length === 2)
    assert.deepEqual(h.deliveries.filter(item => item.to === 'ses-code').map(item => item.text.match(/#(\d+)/)?.[1]), ['2', '1'])
    h.as('ses-prod')
    assert.deepEqual((await h.call('team_list', {}))[0].queued, [])
})

test('排队批次按连续说话人拆分；部分失败重试只补失败批', async () => {
    let h
    let failMemberBatch = true
    h = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.9 } } }, deliverResult: (_to, delivery) => {
        if (delivery.speaker.kind === 'session' && failMemberBatch) return { status: 'unavailable', reason: '暂不可用' }
        return { status: 'delivered' }
    } })
    h.as('ses-prod')
    const task = await h.call('team_board_create', { block: 'task', title: '用于生成系统消息', owner: 'code', needsApproval: true })
    await h.page('POST', 'rule', { team: 'demo', id: task.id, expectedRevision: task.revision, kind: 'reject', quote: '先补依据' })
    await h.call('team_post', { to: ['code'], text: '成员输入' })
    h.setQuota(null)
    h.status('ses-watch', 'idle')
    await until(() => h.reports.some(report => report.kind === 'team/undelivered'))
    const sent = h.deliveries.filter(item => item.to === 'ses-code')
    assert.deepEqual(sent.map(item => item.speaker.kind), ['program', 'session'])
    assert.deepEqual(sent.map(item => item.key), ['team-demo-code-1', 'team-demo-code-2'])
    failMemberBatch = false
    h.status('ses-watch', 'idle')
    await until(() => h.deliveries.filter(item => item.to === 'ses-code').length === 3)
    const retried = h.deliveries.filter(item => item.to === 'ses-code').at(-1)
    assert.equal(retried.speaker.kind, 'session')
    assert.equal(retried.key, 'team-demo-code-2')
})

test('每小时轮数、所有执行方并发和成员额度到线就排队；条件满足后交', async () => {
    const h = await demoTeam({ config: { maxTurnsPerHour: 2 } })
    h.admission().admitted('ses-code')
    h.admission().admitted('ses-code')
    await settle()
    h.as('ses-prod')
    const hourly = await h.call('team_post', { text: '再看一下', to: ['code'] })
    assert.match(hourly.delivered.code, /排队：这一小时已经开了 2 轮/)
    h.advance(3600_000)
    h.status('ses-watch', 'idle')
    await settle()
    assert.equal(h.deliveries.at(-1).to, 'ses-code', '过了一小时就放行')

    const c = await demoTeam({ config: { maxRunning: 1 } })
    c.status('ses-prod', 'running')
    c.as('ses-code')
    const busy = await c.call('team_post', { text: '配色定了吗', to: ['art'] })
    assert.match(busy.delivered.art, /排队：已经有 1 个成员在跑/)
    c.status('ses-prod', 'idle')
    await settle()
    assert.equal(c.deliveries.at(-1).to, 'ses-art')

    const q = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.75 } } } })
    q.as('ses-code')
    const quota = await q.call('team_post', { text: '配色定了吗', to: ['art', 'watch'] })
    assert.match(quota.delivered.art, /额度到了 70%/)
    assert.match(quota.delivered.watch, /排队：five_hour 额度到了 70%/, '额度闸门覆盖所有执行方成员')
})

test('并发上限按 team 设，制作人也算；刚叫醒还没报在跑的也算：制作人一轮里 @ 两个成员，一个跑完另一个才起', async () => {
    const h = await demoTeam({ config: { maxRunningByTeam: { demo: 1 } } })
    await h.call('team_roster_set', { team: 'demo', members: { ...ROSTER, code: { kind: 'lead', runner: 'agent-sdk' } } })
    h.status('ses-prod', 'running')
    h.as('ses-prod')
    const posted = await h.call('team_post', { text: '两边各看一下', to: ['code', 'art'] })
    assert.match(posted.delivered.code, /排队：已经有 1 个成员在跑/, '制作人在跑也算')
    assert.match(posted.delivered.art, /排队：已经有 1 个/)
    const before = h.deliveries.length
    h.status('ses-prod', 'idle')
    await settle()
    const first = h.deliveries.slice(before).map(item => item.to)
    assert.equal(first.length, 1, '制作人这一轮结束只放一个：刚叫醒的还没报在跑，也算在跑')
    const other = first[0] === 'ses-code' ? 'ses-art' : 'ses-code'
    h.status(first[0], 'running')
    h.status('ses-watch', 'idle')
    await settle()
    assert.equal(h.deliveries.length, before + 1, '它在跑，另一个接着排队')
    h.status(first[0], 'idle')
    await settle()
    assert.deepEqual(h.deliveries.slice(before + 1).map(item => item.to), [other], '跑完另一个才起')

    const s = await demoTeam({ config: { maxRunningByTeam: { demo: 1 } } })
    await s.call('team_roster_set', { team: 'demo', members: { ...ROSTER, code: { kind: 'lead', runner: 'agent-sdk' } } })
    s.as('ses-watch')
    const both = await s.call('team_post', { text: '两边各看一下', to: ['code', 'art'] })
    assert.equal(Object.values(both.delivered).filter(value => value === '叫醒了').length, 1, '一条 @ 两个人：叫醒一个，另一个排队')
    assert.equal(Object.values(both.delivered).filter(value => value.startsWith('排队：')).length, 1)
    assert.equal(s.deliveries.length, 1, '第二个成员不能因第一个还没报在跑而越过并发上限')

    const o = await demoTeam({ config: { maxRunningByTeam: { other: 1 } } })
    o.status('ses-prod', 'running')
    o.as('ses-prod')
    const open = await o.call('team_post', { text: '配色定了吗', to: ['art'] })
    assert.equal(open.delivered.art, '叫醒了', '没写上限的 team 照旧用 maxRunning（2）')
})

test('同一串回复里成员之间连续 @ 到上限：不再叫醒，转给制作人', async () => {
    const h = await demoTeam({ config: { maxChain: 3, maxRunning: 4 } })
    h.as('ses-code')
    let last = await h.call('team_post', { text: '你那边好了吗', to: ['art'] })
    h.as('ses-art')
    last = await h.call('team_post', { text: '快了，你呢', to: ['code'], replyTo: last.seq })
    h.as('ses-code')
    const third = await h.call('team_post', { text: '也快了', to: ['art'], replyTo: last.seq })
    assert.match(third.delivered.art, /连续 @ 到了上限 3/)
    const toProducer = h.deliveries.at(-1)
    assert.equal(toProducer.to, 'ses-prod')
    assert.match(toProducer.text, /system @prod[\s\S]*连续 @ 了 3 次/)
})

test('看板：只有制作人建任务；带 revision 改，旧版本退回最新状态；做的人不能验收；卡住要写在等谁', async () => {
    const h = await demoTeam()
    h.as('ses-code')
    await assert.rejects(h.call('team_board_create', { block: 'task', title: '伤害公式' }), /只有制作人能建/)
    h.as('ses-prod')
    const task = await h.call('team_board_create', { block: 'task', title: '伤害公式', direction: '程序', owner: 'code', fields: { spec: '按草案', acceptance: '单测过' } })
    assert.equal(task.revision, 1)
    h.as('ses-art')
    await assert.rejects(h.call('team_board_update', { id: task.id, revision: 1, status: 'doing' }), /不归你管/)
    h.as('ses-code')
    const doing = await h.call('team_board_update', { id: task.id, revision: 1, status: 'doing' })
    await assert.rejects(h.call('team_board_update', { id: task.id, revision: 1, status: 'review' }), /第 1 版，现在是第 2 版[\s\S]*最新状态/)
    const review = await h.call('team_board_update', { id: task.id, revision: doing.revision, status: 'review' })
    await assert.rejects(h.call('team_board_update', { id: task.id, revision: review.revision, status: 'done' }), /做的人不能自己验收/)
    h.as('ses-art')
    const done = await h.call('team_board_update', { id: task.id, revision: review.revision, status: 'done' })
    assert.equal(done.status, 'done', '别的成员可以验收')
    h.as('ses-prod')
    const other = await h.call('team_board_create', { block: 'task', title: '音效', owner: 'art' })
    await assert.rejects(h.call('team_board_update', { id: other.id, revision: 1, status: 'blocked' }), /blockedOn/)
    const blocked = await h.call('team_board_update', { id: other.id, revision: 1, status: 'blocked', fields: { blockedOn: '等用户定音色' } })
    assert.equal(blocked.status, 'blocked')
})

test('批准门：谁都能标要用户批准，标了不能直接去掉、改不成完成；只有中枢能代录，要原话和出处；批准记录只追加', async () => {
    const h = await demoTeam()
    h.as('ses-prod')
    const task = await h.call('team_board_create', { block: 'task', title: '暴击倍率调到 3 倍', owner: 'code' })
    h.as('ses-watch')
    const flagged = await h.call('team_board_update', { id: task.id, revision: 1, needsApproval: true })
    assert.equal(flagged.needsApproval, true, '监察也能标')
    h.as('ses-prod')
    await assert.rejects(h.call('team_board_update', { id: task.id, revision: flagged.revision, needsApproval: false }), /只能靠用户的批准解开/)
    await assert.rejects(h.call('team_board_update', { id: task.id, revision: flagged.revision, status: 'done' }), /还没批/)
    await assert.rejects(h.call('team_approve', { team: 'demo', id: task.id, quote: '可以', source: '示例消息' }), /只有中枢/)
    h.as('hub-1')
    await assert.rejects(h.call('team_approve', { team: 'demo', id: task.id, quote: '', source: '示例消息' }), /原话/)
    await assert.rejects(h.call('team_approve', { team: 'demo', id: task.id, quote: '可以', source: '' }), /出处/)
    await h.call('team_approve', { team: 'demo', id: task.id, quote: '可以，先这样试', source: '示例渠道 示例消息 1' })
    await h.call('team_approve', { team: 'demo', id: task.id, quote: '再确认一次', source: '示例渠道 示例消息 2' })
    const read = await h.call('team_board_read', { team: 'demo', id: task.id })
    assert.equal(read.item.approved, true)
    assert.deepEqual(read.approvals.map(value => value.quote), ['可以，先这样试', '再确认一次'], '两条都留着')
    assert.equal(read.approvals[0].recordedBy, 'hub:hub-1', '记下是哪一个中枢会话代录的')
    h.as('ses-prod')
    const done = await h.call('team_board_update', { id: task.id, revision: read.item.revision, status: 'done' })
    assert.equal(done.status, 'done')
    h.as('hub-1')
    const pending = await h.call('team_board_read', { team: 'demo', pendingApproval: true })
    assert.deepEqual(pending.items, [])
})

test('上升：只有制作人和监察能调，交给中枢，群里留一条', async () => {
    const h = await demoTeam()
    h.as('ses-code')
    await assert.rejects(h.call('team_escalate', { text: '要花钱买素材' }), /只有制作人和监察/)
    h.as('ses-watch')
    const result = await h.call('team_escalate', { text: '本周额度用得太快' })
    assert.equal(result.hub, 'delivered')
    const toHub = h.deliveries.at(-1)
    assert.equal(toHub.to, 'hub')
    assert.equal(toHub.source.kind, 'team-escalation')
    assert.match(toHub.text, /watch（monitor）上升[\s\S]*本周额度用得太快/)
    h.as('hub-1')
    const read = await h.call('team_read', { team: 'demo', since: 0 })
    assert.match(read.messages.at(-1).text, /【上升给中枢】本周额度用得太快/)
})

test('读：成员默认读未读并记为已读；中枢按序号、时间、任务、成员查；中枢要写 team；成员不能看别的 team', async () => {
    const h = await demoTeam()
    h.as('ses-prod')
    await h.call('team_post', { text: '第一条', to: ['code'] })
    await h.call('team_post', { text: '第二条广播' })
    h.as('ses-code')
    const first = await h.call('team_read', {})
    assert.deepEqual(first.messages.map(value => value.text), ['第一条', '第二条广播'])
    assert.deepEqual((await h.call('team_read', {})).messages, [], '读过的不再出现')
    await assert.rejects(h.call('team_read', { team: 'other' }), /只能看自己所在的 team/)
    h.as('hub-1')
    await assert.rejects(h.call('team_read', {}), /中枢要写 team；现有：demo/)
    const ranged = await h.call('team_read', { team: 'demo', since: 1, member: 'code' })
    assert.deepEqual(ranged.messages.map(value => value.seq), [2])
})

test('上下文段：只放未读数、看板条数和自己负责的；不是成员给空', async () => {
    const h = await demoTeam()
    h.as('ses-prod')
    await h.call('team_board_create', { block: 'task', title: '伤害公式', owner: 'code' })
    await h.call('team_post', { text: '看一下任务', to: ['code'] })
    const segment = h.segments.find(value => value.name === 'team-board')
    const text = await segment.text({ sessionId: 'ses-code' })
    assert.match(text, /你是 code（lead）/)
    assert.match(text, /@你的 1 条，广播 0 条/)
    assert.match(text, /任务 1/)
    assert.match(text, /task-1（todo）/)
    assert.equal(await segment.text({ sessionId: 'hub-1' }), '')
})

test('导出：中枢把整本账写成 jsonl 和一份可读的 md', async () => {
    const h = await demoTeam()
    h.as('ses-prod')
    await h.call('team_board_create', { block: 'decide', title: '主角要不要能二段跳' })
    await h.call('team_post', { text: '待拍板加了一项' })
    h.as('hub-1')
    const dir = await mkdtemp(join(tmpdir(), 'team-export-'))
    const result = await h.call('team_export', { team: 'demo', dir })
    assert.equal(result.messages, 1)
    const jsonl = (await readFile(result.files[0], 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(jsonl.map(value => value.type), ['roster', 'board', 'message'])
    const md = await readFile(result.files[1], 'utf8')
    assert.match(md, /## 待拍板[\s\S]*主角要不要能二段跳/)
    assert.match(md, /#1 .* prod → 广播：待拍板加了一项/)
    h.as('ses-prod')
    await assert.rejects(h.call('team_export', { team: 'demo', dir }), /只有中枢/)
})

test('账本本身：同一 team 的写入排成一队，序号不乱；回复的消息和关联的任务要存在', async () => {
    const ledger = createLedger(memoryTables(), { now: () => 5 })
    await ledger.setRoster('demo', { a: { kind: 'producer', runner: 'native' }, b: { kind: 'lead', runner: 'native' } }, 'hub')
    const sent = await Promise.all([1, 2, 3, 4].map(n => ledger.post('demo', { from: 'a', to: ['b'], text: `第 ${n} 条` })))
    assert.deepEqual(sent.map(value => value.seq).sort(), [1, 2, 3, 4])
    await assert.rejects(ledger.post('demo', { from: 'a', to: ['b'], replyTo: 99, text: '回复' }), /没有第 99 条/)
    await assert.rejects(ledger.post('demo', { from: 'a', to: ['b'], task: 'task-9', text: '关联' }), /没有看板项 task-9/)
    await assert.rejects(ledger.post('demo', { from: 'a', to: ['nobody'], text: '你好' }), /名册里没有 nobody/)
    assert.match(wakeText('demo', [sent[0]]), /【team demo 群消息】\n#\d a @b：/)
})

test('工具名不和 DSH 自带的实验 agent-team 工具重名（重名时会被上游的顶掉，调到的是别人的工具）', async () => {
    const h = harness()
    await settle()
    const upstream = ['team_task_create', 'team_task_get', 'team_task_list', 'team_task_update', 'send_message', 'list_agents', 'spawn_teammate', 'wait_agent', 'interrupt_agent']
    assert.deepEqual([...h.tools.keys()].filter(tool => upstream.includes(tool)), [])
})

test('面板路由：状态里有消息、看板、决定和成员用量；额度读不到就写读不到；用户发言能叫醒被 @ 的成员', async () => {
    const today = startOfDayBeijing(1_000_000) + 3600_000
    const h = await demoTeam({ events: { 'ses-code': [{ type: 'assistant/message', time: today, data: { usage: { inputTokens: 100, cacheReadTokens: 50, outputTokens: 7 } } }, { type: 'assistant/message', time: today - 2 * 86_400_000, data: { usage: { inputTokens: 999 } } }] } })
    const empty = await h.page('GET', 'state')
    assert.equal(empty.body.team, 'demo', '不写 team 就取第一个有成员的')
    assert.match(empty.body.quota.error, /读不到额度/)
    assert.deepEqual(empty.body.members.code.usageToday, { inputTokens: 100, cacheReadTokens: 50, outputTokens: 7, steps: 1 }, '只算北京时间今天的')
    assert.equal(empty.body.members.review.online, false)
    const posted = await h.page('POST', 'post', { team: 'demo', text: '我看了一下，先做战斗', to: ['code'] })
    assert.equal(posted.status, 200)
    assert.equal(posted.body.delivered.code, '叫醒了')
    assert.match(h.deliveries.at(-1).text, /#\d+ user @code/)
    const bad = await h.page('POST', 'post', { team: 'demo', text: '' })
    assert.equal(bad.status, 400)
    assert.match(bad.body.error, /不能为空/)
    const state = await h.page('GET', 'state?team=demo')
    assert.equal(state.body.messages.at(-1).from, 'user')
})

test('面板路由：用户的批准、不批、拍板都只追加，记 recordedBy ui；不批叫醒负责人和制作人，拍板叫醒制作人', async () => {
    const h = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.2 } } } })
    h.as('ses-prod')
    const task = await h.call('team_board_create', { block: 'task', title: '暴击倍率', owner: 'code', needsApproval: true })
    const decide = await h.call('team_board_create', { block: 'decide', title: '要不要二段跳', fields: { options: 'A: 能\nB: 不能' } })
    const rejected = await h.page('POST', 'rule', { team: 'demo', id: task.id, expectedRevision: task.revision, kind: 'reject', quote: '' })
    assert.equal(rejected.status, 400, '不批要写原因')
    const no = await h.page('POST', 'rule', { team: 'demo', id: task.id, expectedRevision: task.revision, kind: 'reject', quote: '先别动倍率，等手感试玩' })
    assert.equal(no.body.item.status, 'blocked')
    assert.match(no.body.item.fields.blockedOn, /用户不批：先别动倍率/)
    assert.deepEqual(Object.keys(no.body.delivered).sort(), ['code', 'prod'])
    const yes = await h.page('POST', 'rule', { team: 'demo', id: task.id, expectedRevision: no.body.item.revision, kind: 'approve' })
    assert.equal(yes.body.item.approved, true)
    assert.equal(yes.body.approval.quote, '在界面上点了批准')
    assert.equal(yes.body.approval.recordedBy, 'ui')
    assert.match(yes.body.approval.source, /^DSH 界面 /)
    assert.equal(yes.body.item.status, 'todo', '先不批后批准：因为不批卡住的自动解开')
    assert.equal(yes.body.item.fields.blockedOn, '')
    assert.deepEqual(Object.keys(yes.body.delivered).sort(), ['code', 'prod'], '批准也叫醒负责人和制作人')
    assert.match(h.deliveries.at(-1).text, /已经自动解开，回到待办/)
    h.as('ses-prod')
    const other = await h.call('team_board_create', { block: 'task', title: '音效', owner: 'art', needsApproval: true })
    const blocked = await h.call('team_board_update', { id: other.id, revision: other.revision, status: 'blocked', fields: { blockedOn: '等素材' } })
    const approvedOther = await h.page('POST', 'rule', { team: 'demo', id: other.id, expectedRevision: blocked.revision, kind: 'approve' })
    assert.equal(approvedOther.body.item.status, 'blocked', '别的原因卡住的，批准不动它')
    assert.equal(approvedOther.body.item.revision, blocked.revision + 1)
    // 不批之后负责人补了别的依赖：批准时不自动解开，提醒负责人看。
    const third = await h.call('team_board_create', { block: 'task', title: '关卡长度', owner: 'code', needsApproval: true })
    const refused = await h.page('POST', 'rule', { team: 'demo', id: third.id, expectedRevision: third.revision, kind: 'reject', quote: '太长' })
    h.as('ses-code')
    await assert.rejects(h.call('team_board_update', { id: third.id, revision: refused.body.item.revision, fields: { userRejection: '' } }), /只能由程序写/)
    const updatedThird = await h.call('team_board_update', { id: third.id, revision: refused.body.item.revision, fields: { blockedOn: '用户不批：太长；另等素材到货' } })
    const later = await h.page('POST', 'rule', { team: 'demo', id: third.id, expectedRevision: updatedThird.revision, kind: 'approve' })
    assert.equal(later.body.item.status, 'blocked', '原因被改过，不自动解开')
    assert.match(h.deliveries.at(-1).text, /还卡着[\s\S]*另等素材到货/)
    const chose = await h.page('POST', 'rule', { team: 'demo', id: decide.id, expectedRevision: decide.revision, kind: 'choose', choice: 'B: 不能' })
    assert.equal(chose.body.item.status, 'done')
    assert.equal(chose.body.item.fields.choice, 'B: 不能')
    assert.deepEqual(Object.keys(chose.body.delivered), ['prod'])
    const notDecide = await h.page('POST', 'rule', { team: 'demo', id: task.id, expectedRevision: yes.body.item.revision, kind: 'choose', choice: 'A' })
    assert.match(notDecide.body.error, /不在待拍板/)
    const state = await h.page('GET', 'state?team=demo')
    assert.deepEqual(state.body.rulings.map(value => value.kind), ['reject', 'approve', 'approve', 'reject', 'approve', 'choose'], '每条决定都留着')
    assert.equal(state.body.quota.paused, false, '当前读取的成员额度低于暂停线')
})

const decisionProposal = {
    question: '破韧时内劲要翻倍吗？',
    why: '先定规则，再对齐文档和代码。',
    options: [{ id: 'A', title: '翻倍', consequence: '处决收益提高', cost: '重跑对账' }],
    recommendation: { option: ' a ', reason: '沿用拍板原话' },
    background: '| 现在 | 调整后 |\n| --- | --- |\n| 404 | 808 |',
    summary: '破韧时从 404 提高到 808。',
}

test('工具按名册限制拍板卡的提案和关单，保护决定及合流投影字段', async t => {
    const h = await demoTeam()
    t.after(() => h.dispose())
    h.as('ses-prod')
    for (const field of ['choice', 'choiceNote', 'needInfo', 'deferred', 'mergedSha']) {
        await assert.rejects(h.call('team_board_create', { block: 'task', title: '受保护字段', fields: { [field]: '绕过工具' } }), /只能由程序写/)
    }
    const item = await h.call('team_board_create', { block: 'decide', title: '破韧内劲', owner: 'code', proposal: decisionProposal })
    assert.equal(item.proposal.recommendation.option, 'A')
    for (const field of ['choice', 'choiceNote', 'needInfo', 'deferred', 'preparedSha']) {
        await assert.rejects(h.call('team_board_update', { id: item.id, revision: item.revision, fields: { [field]: '绕过工具' } }), /只能由程序写/)
    }
    h.as('ses-code')
    for (const changes of [{ proposal: decisionProposal }, { proposal: null }, { status: 'closed' }, { status: 'done' }]) {
        await assert.rejects(h.call('team_board_update', { id: item.id, revision: item.revision, ...changes }))
    }
    h.as('ses-prod')
    await assert.rejects(h.call('team_board_update', { id: item.id, revision: item.revision, status: 'done' }))
    const closed = await h.call('team_board_update', { id: item.id, revision: item.revision, status: 'closed' })
    assert.equal(closed.status, 'closed')
    assert.deepEqual((await h.call('team_board_read', { id: item.id })).decisions, [])
})

test('HTTP 缺版次拒绝，旧版返回最新卡片且并发决定只写一次', async t => {
    const h = await demoTeam()
    t.after(() => h.dispose())
    h.as('ses-prod')
    const item = await h.call('team_board_create', { block: 'task', title: '初稿', needsApproval: true })
    const latest = await h.call('team_board_update', { id: item.id, revision: item.revision, title: '改稿' })
    const body = { team: 'demo', id: item.id, kind: 'approve' }
    const before = (await h.page('GET', 'state?team=demo')).body
    for (const expectedRevision of [undefined, 0, 1.5, String(latest.revision)]) {
        const missing = await h.page('POST', 'rule', { ...body, expectedRevision })
        assert.equal(missing.status, 400)
        assert.match(missing.body.error, /expectedRevision/)
    }
    const stale = await h.page('POST', 'rule', { ...body, expectedRevision: item.revision })
    assert.equal(stale.status, 409)
    assert.deepEqual(stale.body.latest, latest)
    assert.match(stale.body.error, /第 1 版，现在是第 2 版/)
    assert.deepEqual((await h.page('GET', 'state?team=demo')).body, before)
    const results = await Promise.all([1, 2].map(() => h.page('POST', 'rule', { ...body, expectedRevision: latest.revision })))
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409])
    const state = (await h.page('GET', 'state?team=demo')).body
    assert.equal(state.rulings.length, 1)
    assert.equal(state.messages.length, 1)
    assert.equal(state.messages[0].systemKind, 'decision')
})

test('中枢代录补材料、暂缓和拍板共用版次锁，拍板只通知名册中的被挡未结任务负责人', async t => {
    const h = await demoTeam()
    t.after(() => h.dispose())
    h.as('ses-prod')
    const makeTask = (title, owner) => h.call('team_board_create', { block: 'task', title, owner })
    const open = await makeTask('对齐代码', 'code')
    const second = await makeTask('对齐文档', 'code')
    const closed = await makeTask('旧试算', 'art')
    const removed = await makeTask('补截图', 'review')
    await h.call('team_board_update', { id: closed.id, revision: closed.revision, status: 'closed' })
    const decide = await h.call('team_board_create', {
        block: 'decide', title: '破韧内劲', owner: 'watch', proposal: decisionProposal,
        relations: { blocks: [open.id, second.id, closed.id, removed.id] },
    })
    const body = { team: 'demo', id: decide.id, expectedRevision: decide.revision, kind: 'need-info', quote: '先看例子', source: 'QQ #123', note: '补上常规命中的伤害' }
    await assert.rejects(h.call('team_decide_record', body), /只有中枢/)
    h.as('hub-1')
    const { review, ...remaining } = ROSTER
    await h.call('team_roster_set', { team: 'demo', members: remaining })
    assert.equal(h.tools.get('team_decide_record').meta.allow({ kind: 'session', role: 'hub' }), true)
    await assert.rejects(h.call('team_decide_record', { ...body, expectedRevision: undefined }), /expectedRevision/)
    const need = await h.call('team_decide_record', body)
    assert.equal(need.item.status, 'todo')
    assert.equal(need.item.approved, false)
    assert.equal(need.item.fields.needInfo, body.note)
    assert.deepEqual(Object.keys(need.delivered).sort(), ['prod', 'watch'])
    assert.equal(need.approval.quote, body.quote)
    assert.equal(need.approval.note, body.note)
    assert.equal(need.approval.source, body.source)
    assert.equal(need.approval.recordedBy, 'hub:hub-1')
    assert.equal(need.approval.revision, decide.revision)
    await assert.rejects(h.call('team_decide_record', body), /现在是第 2 版/)
    const deferred = await h.call('team_decide_record', {
        ...body, expectedRevision: need.item.revision, kind: 'defer', quote: '等对账完成', note: '',
    })
    assert.equal(deferred.item.fields.deferred, '等对账完成')
    assert.equal(deferred.item.status, 'todo')
    assert.deepEqual(Object.keys(deferred.delivered).sort(), ['prod', 'watch'])
    const choose = { ...body, kind: 'choose', expectedRevision: deferred.item.revision, quote: '选 A', choice: ' a ', note: '再跑一轮验证' }
    await assert.rejects(h.call('team_decide_record', { ...choose, choice: 'B' }))
    const emptyOther = await h.page('POST', 'rule', { team: 'demo', id: decide.id, kind: 'choose', choice: 'other', expectedRevision: deferred.item.revision })
    assert.equal(emptyOther.status, 400)
    const chosen = await h.call('team_decide_record', choose)
    assert.equal(chosen.item.status, 'done')
    assert.equal(chosen.item.fields.choice, 'A')
    assert.equal(chosen.item.fields.choiceNote, choose.note)
    assert.ok(!chosen.item.fields.needInfo)
    assert.ok(!chosen.item.fields.deferred)
    assert.deepEqual(Object.keys(chosen.delivered).sort(), ['code', 'prod'])
    await assert.rejects(h.call('team_decide_record', { ...choose, expectedRevision: chosen.item.revision }))
    assert.equal((await h.call('team_board_read', { team: 'demo', id: open.id })).item.revision, open.revision)
    const state = (await h.page('GET', 'state?team=demo')).body
    assert.deepEqual(state.rulings.map(row => row.kind), ['need-info', 'defer', 'choose'])
    assert.deepEqual(state.messages.map(({ from, task, systemKind }) => ({ from, task, systemKind })), Array(3).fill({ from: 'system', task: decide.id, systemKind: 'decision' }))
    assert.deepEqual(state.messages.at(-1).to.slice().sort(), ['code', 'prod'])
})

test('群消息持久化或 route 抛错时，界面和中枢收到失败结果且决定已落账', async t => {
    const base = memoryTables()
    const tables = name => name === 'messages'
        ? { ...base(name), put: async () => { throw new Error('群消息写盘失败') } }
        : base(name)
    const h = await demoTeam({ tables })
    t.after(() => h.dispose())
    h.as('ses-prod')
    const item = await h.call('team_board_create', { block: 'task', title: '需要批准', owner: 'code', needsApproval: true })
    const ui = await h.page('POST', 'rule', { team: 'demo', id: item.id, expectedRevision: item.revision, kind: 'defer', quote: '等一下' })
    assert.equal(ui.status, 200)
    assert.equal(ui.body.noticeFailed, true)
    assert.equal(ui.body.noticeError, '群消息写盘失败')
    const state = (await h.page('GET', 'state?team=demo')).body
    assert.equal(state.rulings.length, 1)
    assert.equal(state.board[0].fields.deferred, '等一下')
    assert.equal(state.messages.length, 0)

    const routing = await demoTeam()
    t.after(() => routing.dispose())
    routing.as('ses-prod')
    const routeItem = await routing.call('team_board_create', { block: 'task', title: '批准后通知负责人', owner: 'code', needsApproval: true })
    routing.ctx.core.effort.fit = async () => { throw new Error('route 失败') }
    routing.as('hub-1')
    const hub = await routing.call('team_approve', { team: 'demo', id: routeItem.id, quote: '可以', source: 'QQ #124' })
    assert.equal(hub.noticeFailed, true)
    assert.equal(hub.noticeError, 'route 失败')
    const after = (await routing.page('GET', 'state?team=demo')).body
    assert.equal(after.rulings.length, 1)
    assert.equal(after.board[0].approved, true)
    assert.equal(after.messages.length, 1)
})

test('单卡读取和面板使用同源转发，JSONL 每条决定只导出一次', async t => {
    const h = await demoTeam()
    t.after(() => h.dispose())
    h.as('ses-prod')
    const task = await h.call('team_board_create', { block: 'task', title: '对齐代码', owner: 'code' })
    const item = await h.call('team_board_create', { block: 'decide', title: '内劲规则', proposal: decisionProposal, relations: { blocks: [task.id] } })
    const legacy = await h.call('team_board_create', { block: 'decide', title: '旧拍板项', fields: { options: 'A: 延续\nB: 改动' } })
    h.as('hub-1')
    const state = (await h.page('GET', 'state?team=demo')).body
    for (const current of [item, legacy]) {
        const read = await h.call('team_board_read', { team: 'demo', id: current.id })
        assert.equal(read.relay.text, state.relays[current.id])
        assert.deepEqual(read.approvals, read.decisions)
    }
    assert.match((await h.call('team_board_read', { team: 'demo', block: 'decide' })).batchIntro, /2、3/)
    await h.call('team_decide_record', {
        team: 'demo', id: item.id, expectedRevision: item.revision, kind: 'choose', choice: 'other',
        note: '只在首次破韧时翻倍', quote: '首次破韧可以翻倍', source: 'QQ #125',
    })
    const dir = await mkdtemp(join(tmpdir(), 'team-export-sample-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const result = await h.call('team_export', { team: 'demo', dir })
    const jsonl = (await readFile(result.files[0], 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const card = jsonl.find(row => row.type === 'board' && row.id === item.id)
    assert.equal(card.fields.choice, 'other')
    assert.equal('decisions' in card, false)
    const approvals = jsonl.filter(row => row.type === 'approval')
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].task, item.id)
    assert.equal(approvals[0].note, '只在首次破韧时翻倍')
})

test('成员轮数重建账本后读既有存储，开轮时清除窗口外时刻', async () => {
    const tables = memoryTables()
    await tables('states').put('demo_a', { team: 'demo', member: 'a', lastRead: 3, hintedUpTo: 4, turns: [0, 50, 100] })
    const ledger = createLedger(tables)
    assert.equal(ledger.turnsWithin('demo', 'a', 100, 100), 2, '窗口边界和更早的时刻不计数')
    const pending = ledger.noteTurn('demo', 'a', 150, 100)
    assert.equal(ledger.turnsWithin('demo', 'a', 150, 100), 2)
    await pending
    assert.deepEqual(tables('states').get('demo_a').turns, [100, 150])
    const reopened = createLedger(tables)
    assert.equal(reopened.turnsWithin('demo', 'a', 150, 100), 2)
    assert.equal(reopened.turnsWithin('demo', 'a', 250, 100), 0)
    assert.deepEqual((await reopened.noteTurn('demo', 'a', 175, 100)).turns, [100, 150, 175])
    assert.equal(reopened.stateOf('demo', 'a').lastRead, 3)
    assert.equal(reopened.stateOf('demo', 'a').hintedUpTo, 4)
})

test('成员状态：轮次、提示到哪、读到哪同时来改，谁也不盖掉谁', async () => {
    const ledger = createLedger(memoryTables(), { now: () => 5 })
    await ledger.setRoster('demo', { a: { kind: 'producer', runner: 'native' } }, 'hub')
    await Promise.all([
        ledger.noteTurn('demo', 'a', 100),
        ledger.updateState('demo', 'a', state => ({ ...state, hintedUpTo: 7 })),
        ledger.markRead('demo', 'a', 3),
        ledger.noteTurn('demo', 'a', 200),
    ])
    const state = ledger.stateOf('demo', 'a')
    assert.deepEqual(state.turns, [100, 200])
    assert.equal(state.hintedUpTo, 7)
    assert.equal(state.lastRead, 3)
})

test('成员进程按会话收窄：skill 只给名册放行的，读写挡住 DSH 数据目录、别的 team 的仓库和配置里加的目录；不是成员不管', async () => {
    const h = await demoTeam({ config: { memberDenyPaths: ['D:/demo-private'] } })
    h.as('hub-1')
    await h.call('team_roster_set', { team: 'demo', members: { ...ROSTER, art: { kind: 'lead', runner: 'agent-sdk', skills: ['illustration-demo'] } } })
    const policy = h.policies[0]
    const art = policy('ses-art')
    assert.deepEqual(art.skills, ['illustration-demo'])
    assert.deepEqual(policy('ses-code').skills, [], '名册里没放行就一个不给')
    const ALL = ['read', 'search', 'write', 'edit']
    assert.ok(art.deny.some(rule => rule.under === resolve('D:/demo-private') && ALL.every(kind => rule.kinds.includes(kind))), '配置里加的目录读写都挡')
    assert.ok(art.deny.length >= 2 && art.deny.every(rule => isAbsolute(rule.under)), '总是挡 DSH 的数据目录；目录都是绝对路径')
    assert.deepEqual(art.env, { OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1', NUMEXPR_NUM_THREADS: '1' }, '默认把数学库限成单线程')
    assert.equal(art.memoryLimitMB, 4096, '默认每个成员的进程树 4096MB')
    assert.equal(policy('session-outside'), undefined)
})

test('成员进程的环境变量按配置 memberEnv 给，配置换掉默认的；内存上限 memberMemoryMB 设 0 就不声明', async () => {
    const h = await demoTeam({ config: { memberEnv: { OMP_NUM_THREADS: '2' }, memberMemoryMB: 0 } })
    assert.deepEqual(h.policies[0]('ses-code').env, { OMP_NUM_THREADS: '2' })
    assert.equal(h.policies[0]('ses-code').memoryLimitMB, undefined)
})

test('目录判断：Windows 上不分大小写', { skip: process.platform !== 'win32' }, () => {
    assert.equal(isInside('D:/development_fake/root', 'D:\\development_fake\\ROOT\\a'), true)
})

test('team 的仓库不能放在配置挡住的目录下面', async () => {
    const h = await demoTeam({ config: { forbiddenRepoRoots: [WORK_ROOT] } })
    h.as('hub-1')
    await assert.rejects(h.call('team_repo_set', { team: 'demo', path: WORK_ROOT + '/game' }), /不能放在/)
})

test('team 的仓库和成员禁读的目录重叠就拒绝（不然成员读不了自己的文件）', async () => {
    const h = await demoTeam({ config: { memberDenyPaths: [WORK_ROOT + '/private'] } })
    h.as('hub-1')
    await assert.rejects(h.call('team_repo_set', { team: 'demo', path: WORK_ROOT + '/private/game' }), /重叠/)
    await assert.rejects(h.call('team_repo_set', { team: 'demo', path: WORK_ROOT }), /重叠/, '把禁读目录包在里面也不行')
})

test('不批之前就卡着别的事：批准只去掉不批那一条，原来的卡住原因放回去', async () => {
    const h = await demoTeam()
    h.as('ses-prod')
    const task = await h.call('team_board_create', { block: 'task', title: '音效', owner: 'art', needsApproval: true })
    const waiting = await h.call('team_board_update', { id: task.id, revision: task.revision, status: 'blocked', fields: { blockedOn: '等素材' } })
    const no = await h.page('POST', 'rule', { team: 'demo', id: task.id, expectedRevision: waiting.revision, kind: 'reject', quote: '换个风格' })
    assert.match(no.body.item.fields.blockedOn, /用户不批：换个风格；原来卡在：等素材/)
    const yes = await h.page('POST', 'rule', { team: 'demo', id: task.id, expectedRevision: no.body.item.revision, kind: 'approve' })
    assert.equal(yes.body.item.status, 'blocked')
    assert.equal(yes.body.item.fields.blockedOn, '等素材')
    assert.equal(waiting.status, 'blocked')
})

test('面板里直接跟成员说话：对话列出用户的话、群消息、回复和工具调用，上游每轮附的上下文不列；话走上游的用户入口交进会话', async () => {
    const events = { 'ses-code': [
        { type: 'user/message', time: 10, data: { source: { kind: 'runtime-context', intent: 'context' }, content: [{ type: 'text', text: '运行时快照' }] } },
        { type: 'user/message', time: 11, data: { source: { kind: 'team-message' }, content: [{ type: 'text', text: '【team demo 群消息】#1 prod @code：接口先别动' }] } },
        { type: 'assistant/message', time: 12, data: { message: { content: [{ type: 'text', text: '收到' }] } } },
        { type: 'tool/call', time: 13, data: { name: 'team_post' } },
        { type: 'user/message', time: 14, data: { source: { kind: 'user', speaker: { kind: 'user' } }, content: [{ type: 'text', text: '进度怎么样' }] } },
        { type: 'user/message', time: 15, data: { source: { kind: 'user', speaker: { kind: 'party', exit: 'qq', name: '群友' } }, content: [{ type: 'text', text: '渠道转进来的话' }] } },
        { type: 'user/message', time: 16, data: { source: { kind: 'user', speaker: { kind: 'unknown' } }, content: [{ type: 'text', text: '重启后认不出的话' }] } },
        { type: 'user/message', time: 17, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '没有出处的话' }] } },
    ] }
    const h = await demoTeam({ events })
    const state = await h.page('GET', 'member?team=demo&member=code')
    assert.deepEqual(state.body.items.map(item => item.from), ['team', 'member', 'tool', 'user', 'party', 'unknown', 'unknown'], '谁说的看 speaker，不看入口类别')
    assert.equal(state.body.items[4].name, '群友')
    assert.equal(state.body.online, true)
    assert.equal(state.body.running, false)
    const sent = await h.page('POST', 'say', { team: 'demo', member: 'code', text: '先把伤害公式的测试补上' })
    assert.deepEqual(sent.body, { delivered: true, running: false })
    assert.equal(h.prompts.length, 1)
    assert.equal(h.prompts[0].sessionId, 'ses-code')
    assert.equal(h.prompts[0].mode, 'queue')
    assert.match(h.prompts[0].requestId, /^team-panel:/)
    assert.equal(h.prompts[0].content[0].text, '先把伤害公式的测试补上')
    assert.deepEqual(h.prompts[0].attribution, { speaker: { kind: 'user' }, reply: { to: 'none' } }, '面板输入的回复留在会话里')
    assert.equal(h.deliveries.length, 0, '不经 team 的叫醒，也不进群')
    h.status('ses-code', 'running')
    assert.equal((await h.page('POST', 'say', { team: 'demo', member: 'code', text: '还有一件' })).body.running, true, '在跑时照样排进去')
    assert.match((await h.page('POST', 'say', { team: 'demo', member: 'review', text: '你好' })).body.error, /没上线/)
    assert.match((await h.page('POST', 'say', { team: 'demo', member: 'code', text: ' ' })).body.error, /不能为空/)
})

test('面板里直接跟成员说话：额度到线时先存着、写明大约几点恢复；闸门开了再交；成员之间的叫醒闸门不拦', async () => {
    const h = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.9, resetsAt: 7_200_000 } } }, config: { maxTurnsPerHour: 0 } })
    const held = await h.page('POST', 'say', { team: 'demo', member: 'art', text: '配色先按第二版' })
    assert.deepEqual(held.body, { queued: true, reason: '额度到了 70%', resetsAt: 7_200_000 })
    assert.equal(h.prompts.length, 0)
    const state = await h.page('GET', 'member?team=demo&member=art')
    assert.deepEqual(state.body.pending.map(item => item.text), ['配色先按第二版'])
    assert.equal(state.body.quota.gated, true)
    const native = await h.page('POST', 'say', { team: 'demo', member: 'code', text: '用户发话不受成员间每小时轮数闸门' })
    assert.deepEqual(native.body, { queued: true, reason: '额度到了 70%', resetsAt: 7_200_000 }, '额度闸门仍管所有成员；旧的只管 Agent SDK 已删除')
    h.setQuota({ windows: { five_hour: { utilization: 0.2 } } })
    h.status('ses-watch', 'idle')
    await settle()
    assert.deepEqual(h.prompts.map(item => item.content[0].text), ['配色先按第二版', '用户发话不受成员间每小时轮数闸门'])
    assert.deepEqual((await h.page('GET', 'member?team=demo&member=art')).body.pending, [])
})

test('Team 面板首次接收就声明；排空补交沿用原时刻且不重报', async () => {
    const h = await demoTeam()
    await h.ctx.core.provenance.initialize()
    const notices = []
    h.ctx.core.provenance.onUserSpoke(value => notices.push(value))
    h.drain.active = true
    await h.page('POST', 'say', { team: 'demo', member: 'art', text: '测试面板输入' })
    const first = h.ctx.core.provenance.lastUserSpoke().last
    assert.equal(first.entry, 'Team 面板')
    assert.equal(notices.length, 1)
    const pending = (await h.page('GET', 'member?team=demo&member=art')).body.pending[0]
    assert.equal(pending.at, first.at)
    h.advance(60_000)
    await h.ctx.core.provenance.initialize()
    assert.deepEqual(h.ctx.core.provenance.lastUserSpoke().last, first, '原件恢复不推进')
    h.drain.active = false
    h.status('ses-watch', 'idle')
    await settle()
    assert.equal(h.prompts.length, 1)
    assert.deepEqual(h.ctx.core.provenance.lastUserSpoke().last, first)
    assert.equal(notices.length, 1)
})

test('推理强度按成员 kind 声明：制作人、负责人 xhigh，别的 kind 和不是成员的会话不管；配置可改', async () => {
    const h = await demoTeam()
    const [declared] = h.efforts
    assert.equal(await declared('ses-prod'), 'xhigh')
    assert.equal(await declared('ses-code'), 'xhigh')
    assert.equal(await declared('ses-watch'), undefined, '监察没配，用核心的默认档')
    assert.equal(await declared('hub-1'), undefined, '不是成员')
    const tuned = await demoTeam({ config: { memberEffort: { monitor: 'medium' } } })
    assert.equal(await tuned.efforts[0]('ses-watch'), 'medium')
    assert.equal(await tuned.efforts[0]('ses-prod'), undefined, '整张表照配置换')
})

test('给成员交消息、面板发话之前先套一次推理强度（原生成员落到模型选择上；后绑的成员也赶得上）', async () => {
    const h = await demoTeam()
    h.as('ses-prod')
    await h.call('team_post', { to: ['code'], text: '先看一下伤害公式' })
    await settle()
    assert.ok(h.fitted.includes('ses-code'), '交给成员之前套过')
    await h.page('POST', 'say', { team: 'demo', member: 'art', text: '配色先按第二版' })
    assert.ok(h.fitted.includes('ses-art'), '面板发话之前套过')
})

test('面板里直接跟成员说话：部署前排空时先存着，存着的也不交；排空结束按先后交', async () => {
    const h = await demoTeam()
    h.drain.active = true
    const held = await h.page('POST', 'say', { team: 'demo', member: 'code', text: '先把伤害公式的测试补上' })
    assert.deepEqual(held.body, { queued: true, reason: '部署前排空中，部署完按先后交' })
    h.status('ses-watch', 'idle')
    await settle()
    assert.equal(h.prompts.length, 0, '排空时存着的不交')
    assert.deepEqual((await h.page('GET', 'member?team=demo&member=code')).body.pending.map(item => item.text), ['先把伤害公式的测试补上'])
    // 结束通知正好赶上一趟正在跑的检查（重启时账本打开那一趟）：不吞掉，跑完再来一趟，也不交两遍。
    h.status('ses-watch', 'idle')
    await h.drain.end()
    await settle()
    assert.deepEqual(h.prompts.map(item => item.content[0].text), ['先把伤害公式的测试补上'])
    assert.deepEqual((await h.page('GET', 'member?team=demo&member=code')).body.pending, [])
})

test('交接引用：看板项 state 跟状态走，line 拼 status、blockedOn、title', async () => {
    const h = await demoTeam()
    const resolve = h.refs.get('team')
    assert.equal(typeof resolve, 'function')
    h.as('ses-prod')
    const task = await h.call('team_board_create', { block: 'task', title: '伤害公式', owner: 'code' })
    const first = await resolve(`demo/${task.id}`)
    assert.equal(first.state, 'todo|')
    assert.equal(first.line, 'todo · 伤害公式')
    assert.equal(first.at, task.updatedAt)
    h.as('ses-code')
    await h.call('team_board_update', { id: task.id, revision: task.revision, status: 'blocked', fields: { blockedOn: '等素材' } })
    const second = await resolve(`demo/${task.id}`)
    assert.equal(second.state, 'blocked|等素材')
    assert.equal(second.line, 'blocked（等素材） · 伤害公式')
})

test('交接引用：群消息回复数从 0 到 1，line 写最新一条来源', async () => {
    const h = await demoTeam()
    const resolve = h.refs.get('team')
    h.as('ses-prod')
    const message = await h.call('team_post', { text: '配色定了吗' })
    const before = await resolve(`demo#${message.seq}`)
    assert.equal(before.state, 'replies:0')
    assert.equal(before.line, '没有回复')
    h.as('ses-art')
    await h.call('team_post', { text: '定了，按第二版', to: ['prod'], replyTo: message.seq })
    const after = await resolve(`demo#${message.seq}`)
    assert.equal(after.state, 'replies:1')
    assert.equal(after.line, '有 1 条回复（最新一条来自 art）')
})

test('交接引用：找不到的团队、看板项、消息序号和格式不对都抛错', async () => {
    const h = await demoTeam()
    const resolve = h.refs.get('team')
    h.as('ses-prod')
    await h.call('team_board_create', { block: 'task', title: '伤害公式' })
    await assert.rejects(resolve('nosuchteam/task-1'), /找不到 team nosuchteam 的看板项 task-1/)
    await assert.rejects(resolve('demo/task-99'), /找不到 team demo 的看板项 task-99/)
    await assert.rejects(resolve('demo#999'), /没有 team demo 的第 999 条消息/)
    await assert.rejects(resolve('demo-merge-1'), /team 引用格式不对：demo-merge-1/)
})

test('闲置交接：声明成员参与，不是成员的不参与；memberIdleHandoff 关了不声明', async () => {
    const h = await demoTeam()
    assert.equal(h.idleDeclared.length, 1)
    assert.equal(h.idleDeclared[0]('ses-prod'), true)
    assert.equal(h.idleDeclared[0]('ses-watch'), true)
    assert.equal(h.idleDeclared[0]('hub-1'), undefined, '不是成员')
    const quiet = await demoTeam({ config: { memberIdleHandoff: false } })
    assert.equal(quiet.idleDeclared.length, 0)
})

test('排空合并 team 队列与核心准入等待：一个会话只走队列投递，只有核心等待时 wake', async () => {
    const h = await demoTeam({ config: { maxRunning: 1 } })
    h.status('ses-prod', 'running')
    h.as('ses-prod')
    await h.call('team_post', { to: ['code'], text: '队列消息' })
    h.waitingRecords.push({ sessionId: 'ses-code', role: 'team', cause: 'wait', reason: '并发已满', firstAt: 1, lastAt: 2, blockedTurn: 8 })
    h.waitingRecords.push({ sessionId: 'ses-art', role: 'team', cause: 'wait', reason: '并发已满', firstAt: 1, lastAt: 2, blockedTurn: 9 })
    h.setWakeResult({ status: 'delivered' })
    h.status('ses-prod', 'idle')
    await until(() => h.deliveries.length === 1)
    await settle()
    assert.equal(h.deliveries[0].to, 'ses-code')
    assert.deepEqual(h.wakeCalls, ['ses-art'], '同一会话合并后只走 team 队列投递；另一个仅核心等待的会话仍 wake')
    h.as('ses-prod')
    assert.deepEqual((await h.call('team_list', {}))[0].queued, [], 'team 队列序号交付后删除')
    const onlyCore = await demoTeam({ config: { maxRunning: 1 } })
    onlyCore.waitingRecords.push({ sessionId: 'ses-art', role: 'team', cause: 'wait', reason: '并发已满', firstAt: 1, lastAt: 2, blockedTurn: 9 })
    onlyCore.setWakeResult({ status: 'delivered' })
    onlyCore.status('ses-watch', 'idle')
    await until(() => onlyCore.wakeCalls.length === 1)
    assert.deepEqual(onlyCore.wakeCalls, ['ses-art'], '只有核心等待时调用 wake')
})

test('恢复扫描按 core.quota.state 跳过 limited，即使旧窗口数值低于线；正式准入比例规则不变', async t => {
    for (const source of ['team 队列', '核心等待', '两处都有']) {
        await t.test(source, async t => {
            const h = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.9 } } } })
            t.after(() => h.dispose())
            const withQueue = source !== '核心等待'
            if (withQueue) {
                h.as('ses-prod')
                await h.call('team_post', { to: ['code'], text: '等额度恢复' })
                assert.deepEqual((await h.call('team_list', {}))[0].queued.map(row => row.messages), [[1]])
            }
            if (source !== 'team 队列') h.waitingRecords.push({ sessionId: 'ses-code', role: 'team', cause: 'wait', reason: '额度受限', firstAt: 1, lastAt: 2, blockedTurn: 8 })
            h.waitingRecords.push({ sessionId: 'ses-art', role: 'team', cause: 'wait', reason: '等待恢复', firstAt: 1, lastAt: 2, blockedTurn: 9 })
            h.setQuota(sessionId => ({ state: sessionId === 'ses-code' ? 'limited' : 'unknown', windows: { five_hour: { utilization: 0.2 } } }))
            h.setQuotaState(sessionId => sessionId === 'ses-code' ? 'limited' : 'unknown')
            assert.deepEqual(await h.admission().admit('ses-code', { inputs: [{ speaker: { kind: 'user' } }] }), { ok: true }, '正式准入仍按窗口比例判断，不改成状态优先')
            h.status('ses-watch', 'idle')
            await until(() => h.wakeCalls.includes('ses-art'))
            assert.deepEqual(h.wakeCalls, ['ses-art'], '只跳过受限会话，不挡其它成员')
            assert.equal(h.deliveries.length, 0, 'limited 不投递 team 队列')
            assert.equal((await h.call('team_list', {}))[0].queued.length, withQueue ? 1 : 0, '受限期间保留 team 队列责任')

            h.setQuotaState('ok')
            h.status('ses-watch', 'idle')
            await until(() => withQueue ? h.deliveries.some(value => value.to === 'ses-code') : h.wakeCalls.includes('ses-code'))
            assert.equal(h.wakeCalls.includes('ses-code'), !withQueue, '额度状态恢复后仍按队列与核心等待合并规则叫醒')
            assert.deepEqual((await h.call('team_list', {}))[0].queued, [])
        })
    }
})

test('排空只删除投递前拍下的序号；交付中新增的队列序号保留', async () => {
    let h
    let inserted = false
    h = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.9 } } }, deliverResult: async (_to, delivery) => {
        if (delivery.text.includes('#1') && !inserted) {
            inserted = true
            h.setQuota({ windows: { five_hour: { utilization: 0.9 } } })
            h.as('ses-prod')
            await h.call('team_post', { to: ['code'], text: 'during delivery' })
            h.setQuota({ windows: { five_hour: { utilization: 0.2 } } })
        }
        return { status: 'delivered' }
    } })
    h.as('ses-prod')
    await h.page('POST', 'post', { team: 'demo', text: 'first', to: ['code'] })
    h.setQuota({ windows: { five_hour: { utilization: 0.2 } } })
    h.status('ses-watch', 'idle')
    await until(() => h.deliveries.length >= 1)
    h.as('ses-prod')
    assert.deepEqual((await h.call('team_list', {}))[0].queued.map(row => row.messages), [[2]])
})

test('排空仅序号已读时只删快照；unavailable 和抛错保留队列并报告', async () => {
    for (const [result, shouldReport] of [[{ status: 'unavailable', reason: 'offline' }, true], [new Error('broken'), true]]) {
        const h = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.9 } } }, deliverResult: result })
        h.as('ses-prod')
        await h.call('team_post', { to: ['code'], text: 'queued' })
        h.setQuota(null)
        h.status('ses-watch', 'idle')
        await until(() => h.reports.some(item => item.kind === 'team/undelivered'))
        h.as('ses-prod')
        assert.equal((await h.call('team_list', {}))[0].queued[0].messages.length, 1)
        assert.equal(shouldReport, true)
    }
    const read = await demoTeam({ quota: { windows: { five_hour: { utilization: 0.9 } } } })
    read.as('ses-prod')
    await read.call('team_post', { to: ['code'], text: 'already read' })
    read.as('ses-code')
    await read.call('team_read', {})
    read.setQuota(null)
    read.status('ses-watch', 'idle')
    await settle()
    assert.equal(read.deliveries.length, 0)
    read.as('ses-prod')
    assert.deepEqual((await read.call('team_list', {}))[0].queued, [])
})

test('held、duplicate、unavailable、nothing 和过期都会释放刚叫过的预判名额；held 不记名额', async () => {
    for (const outcome of ['held', 'duplicate', 'unavailable', 'nothing']) {
        const h = await demoTeam({ config: { maxRunning: 1 } })
        h.waitingRecords.push(
            { sessionId: 'ses-code', role: 'team', cause: 'wait', reason: 'blocked', firstAt: 1, lastAt: 1, blockedTurn: 4 },
            { sessionId: 'ses-art', role: 'team', cause: 'wait', reason: 'blocked', firstAt: 1, lastAt: 1, blockedTurn: 5 },
        )
        h.setWakeResult({ status: outcome, reason: 'offline' })
        h.status('ses-watch', 'idle')
        await until(() => h.wakeCalls.length >= 1)
        if (outcome === 'held') {
            await until(() => h.wakeCalls.length === 2)
            assert.deepEqual(h.wakeCalls, ['ses-code', 'ses-art'], 'held 不占预判名额')
        } else {
            // 第一次 delivered 建立占位，第二趟在 duplicate/unavailable/nothing 上清掉它，后一个候选随即可叫。
            h.setWakeResult({ status: 'delivered' })
            h.waitingRecords.splice(0, 2)
            h.waitingRecords.push({ sessionId: 'ses-code', role: 'team', cause: 'wait', reason: 'blocked', firstAt: 1, lastAt: 2, blockedTurn: 4 })
            h.status('ses-watch', 'idle')
            await until(() => h.wakeCalls.length >= 2)
            h.setWakeResult({ status: outcome, reason: 'offline' })
            h.waitingRecords.push({ sessionId: 'ses-art', role: 'team', cause: 'wait', reason: 'blocked', firstAt: 1, lastAt: 2, blockedTurn: 5 })
            h.status('ses-watch', 'idle')
            await until(() => h.wakeCalls.includes('ses-art'))
            assert.ok(h.wakeCalls.includes('ses-art'), `${outcome} 清除 just-woken`)
        }
    }
    const expired = await demoTeam({ config: { maxRunning: 1, queueCheckSeconds: 1 } })
    expired.waitingRecords.push({ sessionId: 'ses-code', role: 'team', cause: 'wait', reason: 'blocked', firstAt: 1, lastAt: 1, blockedTurn: 4 })
    expired.setWakeResult({ status: 'delivered' })
    expired.status('ses-watch', 'idle')
    await until(() => expired.wakeCalls.length === 1)
    expired.advance(2001)
    expired.waitingRecords.splice(0, 1)
    expired.waitingRecords.push({ sessionId: 'ses-art', role: 'team', cause: 'wait', reason: 'blocked', firstAt: 1, lastAt: 2, blockedTurn: 5 })
    expired.status('ses-watch', 'idle')
    await until(() => expired.wakeCalls.length === 2)
    assert.deepEqual(expired.wakeCalls, ['ses-code', 'ses-art'], '超过 expiresAt 后不再占名额')
})

test('准入等待触发的 idle 排空；team_list、读模型和 client 成员渲染展示真实等待与额度', async () => {
    const h = await demoTeam({ quota: sessionId => ({ windows: { five_hour: { utilization: sessionId === 'ses-code' ? 0.8 : 0.2 } } }) })
    h.waitingRecords.push({ sessionId: 'ses-code', role: 'team', cause: 'wait', reason: '额度到线', firstAt: 10, lastAt: 11, blockedTurn: 7 })
    h.status('ses-code', 'idle')
    await settle()
    assert.deepEqual(h.wakeCalls, [], '额度仍到线，不应叫醒；此用例不等待不会发生的 wake')
    h.as('ses-prod')
    const listed = await h.call('team_list', {})
    assert.deepEqual(listed[0].admissionWaiting, [{ member: 'code', sessionId: 'ses-code', cause: 'wait', reason: '额度到线', firstAt: 10, lastAt: 11, blockedTurn: 7 }])
    assert.deepEqual(listed[0].queued, [])
    const state = await h.page('GET', 'state?team=demo')
    assert.equal(state.body.members.code.quota.utilization, 0.8)
    assert.equal(state.body.members.art.quota.utilization, 0.2)
    assert.equal(state.body.quota.pausedMembers, 1, '顶层额度是汇总')
    assert.equal(state.body.quota.readableMembers, 4)
    assert.equal(state.body.quota.totalMembers, 5)
    const member = await h.page('GET', 'member?team=demo&member=code')
    assert.equal(member.body.quota.utilization, 0.8)
    assert.equal(member.body.admissionWaiting[0].blockedTurn, 7)

    let definition
    vm.runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), {
        window: { __ModuleLoader__: { load: value => { definition = value } } },
    })
    const plugin = definition.factory(name => name === 'react' ? { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) } : undefined)
    const rendered = plugin.test.renderMembers(state.body)
    const strings = []
    const visit = node => {
        if (typeof node === 'string') strings.push(node)
        else if (Array.isArray(node)) node.forEach(visit)
        else if (node && typeof node === 'object') visit(node.children)
    }
    visit(rendered)
    const text = strings.join(' ')
    assert.match(text, /准入等待：额度到线/)
    assert.match(text, /额度 80%/)
    assert.doesNotMatch(text, /NaN/)
    assert.match(text, /团队额度汇总：暂停 1 \/ 5，可读 4 \/ 5/)
})

// development_fake：只验证隔离装配与编造账本，不调用 provider。
const refsMismatch = /team-framework.*核心组合不匹配.*core\.refs\.register/

/** 同一真实 Host 中装配 production team，核心替身只提供当前正常合同。 */
async function teamHost(t) {
    const host = await makeHarness(t, { core: false })
    const fake = harness({ install: false, sessions: DEMO })
    await host.ctx.plugin({ name: 'development_fake-team-core', apply(ctx) { ctx.provide('core', fake.ctx.core) } })
    const logs = []
    const states = []
    host.ctx.logger.exporter({ export: message => logs.push(message) })
    host.ctx.on('internal/status', (fiber, oldState) => states.push({ uid: fiber.uid, state: fiber.state, oldState }))
    let healthyCleaned = false
    await host.ctx.plugin({ name: 'development_fake-healthy', apply(ctx) {
        ctx.provide('developmentFakeHealthy', { echo: text => `development_fake:${text}` })
        ctx.effect(() => () => { healthyCleaned = true }, 'development_fake: healthy cleanup')
    } })
    const healthy = () => {
        assert.equal(host.ctx.get('developmentFakeHealthy').echo('ok'), 'development_fake:ok')
        assert.equal(healthyCleaned, false)
    }
    const mount = () => {
        const fiber = host.ctx.plugin(TeamModule, { queueCheckSeconds: 3600 })
        t.after(() => fiber.dispose())
        return fiber
    }
    return { ...host, fake, logs, states, healthy, mount }
}

test('team 真实登记、查询、重复拒绝、卸载重装和旧注销身份保护', async t => {
    const h = await teamHost(t)
    const service = h.fake.refsService
    assert.deepEqual(service.kinds(), [])
    const first = h.mount()
    await first.await()
    await settle()
    assert.deepEqual(service.kinds(), ['team'])
    assert.deepEqual(h.fake.refRegistrations.map(row => row.kind), ['team'])
    const old = h.fake.refRegistrations[0]
    assert.throws(() => service.register('team', () => ({ state: 'duplicate', line: 'development_fake' })), /已经有解析方/)
    await h.fake.call('team_roster_set', { team: 'demo', members: ROSTER })
    h.fake.as('ses-prod')
    const item = await h.fake.call('team_board_create', { block: 'task', title: 'development_fake：检查接口', owner: 'code' })
    const result = await service.resolve({ kind: 'team', id: `demo/${item.id}` })
    assert.equal(result.ok, true)
    assert.equal(result.state, 'todo|')
    assert.equal(result.line, 'todo · development_fake：检查接口')
    assert.equal(typeof result.at, 'number')
    const message = await h.fake.call('team_post', { text: 'development_fake：广播' })
    assert.deepEqual(await service.resolve({ kind: 'team', id: `demo#${message.seq}` }), { ok: true, state: 'replies:0', line: '没有回复' })
    await first.dispose()
    assert.deepEqual(await service.resolve({ kind: 'team', id: `demo/${item.id}` }), { ok: false, reason: 'unregistered' })
    const second = h.mount()
    await second.await()
    assert.deepEqual(h.fake.refRegistrations.map(row => row.kind), ['team', 'team'])
    assert.notEqual(h.fake.refRegistrations[1].fn, old.fn)
    old.unregister()
    assert.deepEqual(await service.resolve({ kind: 'team', id: `demo/${item.id}` }), result, '真实账本重开且旧注销不删除新解析方')
    await second.dispose()
    assert.deepEqual(service.kinds(), [])
})

test('team 缺 refs 在真实 Host 中失败一次，旁边正常服务跨两个窗口仍可用', async t => {
    const h = await teamHost(t)
    delete h.fake.ctx.core.refs
    h.healthy()
    const fiber = h.mount()
    await assert.rejects(fiber.await(), refsMismatch)
    assert.equal(fiber.state, 3, '官方 FiberState.FAILED')
    const errors = () => h.logs.filter(log => log.type === 'error' && log.fiber?.deref()?.uid === fiber.uid)
    const failures = () => h.states.filter(row => row.uid === fiber.uid && row.state === 3)
    assert.equal(errors().length, 1)
    assert.ok(errors()[0].args.some(arg => refsMismatch.test(String(arg?.message ?? arg))), '错误来自真实宿主 exporter')
    assert.equal(failures().length, 1)
    assert.deepEqual(fiber.getEffects(), [], '失败 Fiber 无残留 effect')
    assert.equal(h.fake.tools.size, 0)
    assert.deepEqual(h.fake.reports, [])
    const started = performance.now()
    for (let window = 0; window < 2; window += 1) {
        await new Promise(resolve => setTimeout(resolve, 30))
        h.healthy()
        assert.equal(errors().length, 1)
        assert.equal(failures().length, 1)
        assert.equal(fiber.state, 3)
        assert.deepEqual(fiber.getEffects(), [])
    }
    t.diagnostic(`development_fake H01 team fiber=${fiber.uid}; FAILED；错误=1；窗口=2×30ms；实际=${(performance.now() - started).toFixed(1)}ms`)
})


test('官方投递冲突或失败时，Team 面板不报成功且保留 directs 原件', async t => {
    for (const fail of ['冲突', '拒收']) {
        const events = []
        const session = { inheritedEventCount: 0, snapshotEvents: from => events.slice(from) }
        const agent = { session, followup() { throw new Error('示例 Agent 拒收') } }
        const compat = createPrompt({
            controller: () => ({}), draining: () => false, resolveAgent: async () => agent,
            currentAgent: () => agent, admitContent: async parts => parts, flush: async () => true,
        })
        const h = await demoTeam({ prompt(request, attribution) {
            if (fail === '冲突' && !events.length) events.push({ type: 'agent/inbox/spliced', seq: 0, data: { inserted: [{
                id: 'already-in', role: 'user', content: [{ type: 'text', text: '不同正文' }], source: { kind: 'user', rpcId: request.requestId },
            }] } })
            return compat(request, attribution)
        } })
        t.after(() => h.dispose())
        const result = await h.page('POST', 'say', { team: 'demo', member: 'code', text: '补一条示例测试' })
        assert.ok(result.status >= 400)
        assert.match(result.body.error, fail === '冲突' ? /不同输入/ : /Agent 拒收/)
        assert.deepEqual((await h.page('GET', 'member?team=demo&member=code')).body.pending.map(item => item.text), ['补一条示例测试'])
    }
})

test('Windows 宿主未声明 ACL：面板话留在 directs，不唤醒；换执行方后补交', { skip: process.platform !== 'win32' }, async t => {
    const h = await demoTeam({ windowsAclGuard: false })
    t.after(() => h.dispose())
    let executor = 'native'
    h.ctx.core.executors = { ...h.registry, executorOf: async () => ({ id: executor }) }
    const reason = '当前宿主没有声明 Windows 原生可写的权限保护'
    const sent = await h.page('POST', 'say', { team: 'demo', member: 'code', text: '排着的话' })
    assert.deepEqual(sent.body, { queued: true, reason, blockedBy: 'windows-acl' })
    h.waitingRecords.push({ sessionId: 'ses-code', blockedTurn: 1 })
    h.status('ses-code', 'idle')
    await settle()
    assert.deepEqual(h.prompts, [])
    assert.deepEqual(h.wakeCalls, [])
    const state = await h.page('GET', 'member?team=demo&member=code')
    assert.equal(state.body.queuedReason, reason)
    assert.deepEqual(state.body.pending.map(item => item.text), ['排着的话'])
    assert.equal(h.admission().beforeActive('ses-code', 'native'), reason)
    executor = 'agent-sdk'
    h.status('ses-code', 'idle')
    await until(() => h.prompts.length === 1 && h.wakeCalls.length === 1)
    assert.equal(h.prompts[0].requestId, `team-panel:${state.body.pending[0].id}`)
    assert.deepEqual((await h.page('GET', 'member?team=demo&member=code')).body.pending, [])
})
