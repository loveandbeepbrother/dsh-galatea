/** development_fake 的名册、看板和引文通过真实 JSON 存储域读写。 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { exportJsonl } from '../index.js'
import { DECISION_FIELDS, MERGE_FIELDS, createLedger, exportMarkdown, teamDomainSpec } from '../ledger.js'
import { makeHarness } from '../../framework/test/harness.mjs'

const team = 'demo'
const producer = 'prod'
const owner = 'code'
const members = { [producer]: { kind: 'producer', runner: 'native' }, [owner]: { kind: 'lead', runner: 'native' } }
const evidence = { quote: '用户原话', source: 'development_fake 测试输入' }
const option = { id: 'A', title: '先做原型', consequence: '可试玩', cost: '一天' }
const proposal = {
    question: '先做哪部分？', why: '需要确认手感', options: [option],
    recommendation: { option: ' a ', reason: '先收反馈' }, background: '| 阶段 | 天数 |\n| --- | --- |\n| 原型 | 1 |',
}
const checklist = [{ id: 'test', text: '单测通过', done: true, note: '已跑' }]

function ledgerFor(domain) {
    let clock = 10
    return createLedger(name => domain.table(name), { now: () => clock++ })
}

async function freshLedger(t) {
    const h = await makeHarness(t, { core: false })
    const domain = await h.ctx.storageDomain.open(teamDomainSpec)
    const ledger = ledgerFor(domain)
    await ledger.setRoster(team, members, 'hub')
    return { domain, ledger }
}

test('手动暂停及恢复跨账本重开保留，空表默认为未暂停', async t => {
    const { ctx } = await makeHarness(t, { core: false })
    const reopen = async (previous) => {
        await previous?.close()
        return ctx.storageDomain.open(teamDomainSpec)
    }
    let domain = await reopen()
    assert.equal(ledgerFor(domain).pauseState().paused, false)
    const paused = { paused: true, reason: '专注', by: 'hub', at: 10 }
    await ledgerFor(domain).setPauseState(paused)
    domain = await reopen(domain)
    assert.deepEqual(ledgerFor(domain).pauseState(), paused)

    const resumed = { paused: false, reason: '', by: 'ui', at: 20 }
    await ledgerFor(domain).setPauseState(resumed)
    domain = await reopen(domain)
    assert.deepEqual(ledgerFor(domain).pauseState(), resumed)
})

test('旧 v1 账本直接重开，旧行保持原样，新旧决定合并并在 JSONL 和 Markdown 中各出现一次', async t => {
    const h = await makeHarness(t, { core: false })
    const { tables } = teamDomainSpec
    const oldSpec = defineDomain({
        ...teamDomainSpec,
        tables: {
            ...tables,
            board: { ...tables.board, valueSchema: tables.board.valueSchema.omit({ relations: true, proposal: true, acceptance: true, decisions: true, history: true }) },
            messages: { ...tables.messages, valueSchema: tables.messages.valueSchema.omit({ systemKind: true }) },
        },
    })
    const old = await h.ctx.storageDomain.open(oldSpec)
    const task = {
        team, id: 'task-1', block: 'task', title: '旧任务', direction: null, owner, status: 'todo',
        fields: { acceptance: '旧验收文本' }, doneBy: null, needsApproval: true, approved: true, revision: 2,
        createdBy: producer, createdAt: 1, updatedBy: 'hub', updatedAt: 2,
    }
    const approval = { team, task: task.id, n: 1, by: 'user', quote: '旧批准', source: '旧群消息 #1', recordedBy: 'hub', at: 2 }
    const message = { team, seq: 1, from: 'user', to: 'all', urgent: false, replyTo: null, task: task.id, text: approval.quote, at: 2 }
    const approvalKey = `${team}_${task.id}_00000001`
    await old.table('rosters').put(team, { team, members, updatedAt: 1, updatedBy: 'hub' })
    await old.table('board').put(`${team}_${task.id}`, task)
    await old.table('approvals').put(approvalKey, approval)
    await old.table('messages').put(`${team}_00000001`, message)
    await old.table('meta').put(team, { team, nextTask: 2, nextSeq: 2, nextApproval: 2 })
    await old.close()

    const storage = join(h.root, 'home', 'storages', 'galatea_team')
    const oldApprovalFile = join(storage, 'approvals', `${approvalKey}.json`)
    const oldApproval = await readFile(oldApprovalFile, 'utf8')
    assert.equal(JSON.parse(oldApproval).version, 1)
    assert.equal(teamDomainSpec.version, 1)
    const domain = await h.ctx.storageDomain.open(teamDomainSpec)
    const ledger = ledgerFor(domain)
    assert.deepEqual(ledger.item(team, task.id), task)
    assert.deepEqual(ledger.message(team, 1), message)
    assert.deepEqual(ledger.decisionsOf(team, task.id), [{ ...approval, kind: 'approve' }])
    const updatedTask = await ledger.update(team, task.id, task.revision, { acceptance: checklist }, producer)
    const decision = await ledger.create(team, { block: 'decide', title: '结构化提案', proposal, relations: { blocks: [task.id] } }, producer)
    const chosen = await ledger.rule(team, decision.id, { ...evidence, kind: 'choose', choice: ' a ', note: '先试一天', expectedRevision: decision.revision }, 'ui')
    await ledger.post(team, { from: 'system', task: decision.id, text: '已拍板', systemKind: 'decision' })
    await domain.close()

    const reopened = await h.ctx.storageDomain.open(teamDomainSpec)
    const saved = ledgerFor(reopened)
    assert.deepEqual(saved.item(team, task.id), updatedTask)
    assert.deepEqual(saved.item(team, decision.id), chosen.item)
    assert.equal(saved.message(team, 2).systemKind, 'decision')
    assert.equal(reopened.table('approvals').size, 1)
    assert.equal(await readFile(oldApprovalFile, 'utf8'), oldApproval)
    assert.equal(JSON.parse(await readFile(join(storage, 'board', `${team}_${decision.id}.json`), 'utf8')).version, 1)
    const data = saved.exportAll(team)
    assert.deepEqual(data.approvals, [{ ...approval, kind: 'approve' }, chosen.approval])
    assert.deepEqual(saved.decisionsOf(team, decision.id), [chosen.approval])
    const lines = exportJsonl(data).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(lines.filter(row => row.type === 'approval').map(({ type, ...value }) => value), data.approvals)
    assert.ok(lines.filter(row => row.type === 'board').every(row => !Object.hasOwn(row, 'decisions')))
    const markdown = exportMarkdown(team, data, { formatTime: at => `时间${at}` })
    assert.match(markdown, /\*\*挡住\*\*：task-1[\s\S]*先做哪部分？[\s\S]*需要确认手感[\s\S]*A 先做原型[\s\S]*A（先收反馈）[\s\S]*\| 阶段 \| 天数 \|/)
    assert.match(markdown, /- \[x\] 单测通过（已跑）/)
    assert.match(markdown, /时间2 task-1 批准：“旧批准”（出处 旧群消息 #1，hub 代录）/)
    assert.match(markdown, /decide-2 拍板 A：“用户原话”（意见：先试一天）（出处 development_fake 测试输入，ui 代录，第 1 版）/)
    await reopened.close()
})

test('看板结构字段的约束、更新语义和最近 50 条历史', async t => {
    const { ledger } = await freshLedger(t)
    for (const key of [...MERGE_FIELDS, ...DECISION_FIELDS]) {
        await assert.rejects(ledger.create(team, { block: 'task', title: '越权', fields: { [key]: '' } }, producer), /只能由程序写/)
    }
    const task = await ledger.create(team, { block: 'task', title: '任务', owner, acceptance: checklist }, producer)
    for (const key of [...MERGE_FIELDS, ...DECISION_FIELDS]) {
        await assert.rejects(ledger.update(team, task.id, task.revision, { fields: { [key]: '值' } }, producer), /只能由程序写/)
    }
    await assert.rejects(ledger.update(team, task.id, task.revision, { acceptance: [...checklist, ...checklist] }, owner), /id 不能重复/)
    await assert.rejects(ledger.update(team, task.id, task.revision, { proposal }, producer), /只有待拍板卡/)
    const updatedTask = await ledger.update(team, task.id, task.revision, { status: 'doing', owner: producer, acceptance: [] }, owner)
    assert.deepEqual(updatedTask.acceptance, [])
    assert.deepEqual(updatedTask.history.map(entry => entry.kind), ['created', 'status', 'owner', 'acceptance'])

    const decide = await ledger.create(team, { block: 'decide', title: '提案', owner, proposal, relations: { blocks: [task.id, task.id], related: [task.id] } }, producer)
    assert.deepEqual(decide.relations, { blocks: [task.id], related: [task.id] })
    assert.equal(decide.proposal.recommendation.option, 'A')
    const update = (changes, by = producer) => ledger.update(team, decide.id, decide.revision, changes, by)
    await assert.rejects(update({ proposal: null }, owner), /只有制作人/)
    await assert.rejects(update({ status: 'closed' }, owner), /只有制作人/)
    await assert.rejects(update({ status: 'done' }), /经用户拍板/)
    await assert.rejects(update({ acceptance: [] }), /只有任务卡/)
    await assert.rejects(update({ relations: { related: [decide.id] } }), /不能引用本卡/)
    await assert.rejects(update({ relations: { related: ['task-99'] } }), /本 team 没有/)
    await assert.rejects(ledger.update(team, task.id, updatedTask.revision, { relations: { blocks: [decide.id] } }, producer), /只能从待拍板指向任务卡/)
    await assert.rejects(update({ proposal: { ...proposal, options: [option, { ...option, id: ' a ' }] } }), /id 重复/)
    await assert.rejects(update({ proposal: { ...proposal, options: [{ ...option, id: ' Other ' }] } }), /留给用户/)
    await assert.rejects(update({ proposal: { ...proposal, recommendation: { option: 'B', reason: '建议' } } }), /必须对应一个选项/)
    await assert.rejects(update({ proposal: { ...proposal, refs: [{ kind: 'quote', label: '原话', userWords: '旧字段' }] } }), /userWords/)
    await assert.rejects(update({ decisions: [] }), /只能由程序写/)
    const cleared = await update({ status: 'closed', relations: { blocks: [] }, proposal: null })
    assert.deepEqual(cleared.relations, { blocks: [], related: [task.id] })
    assert.equal(cleared.proposal, undefined)
    assert.deepEqual(cleared.history.map(entry => entry.kind), ['created', 'status', 'proposal'])
    assert.deepEqual(ledger.decisionsOf(team, decide.id), [])

    let current = cleared
    for (let index = 0; index < 51; index++) {
        current = await ledger.update(team, current.id, current.revision, { owner: index % 2 ? owner : null }, producer)
    }
    assert.equal(current.history.length, 50)
    assert.ok(current.history.every(entry => entry.kind === 'owner'))
})

test('决定入口和状态变更按卡类型验证，失败与并发写卡保持账本一致', async t => {
    const { domain, ledger } = await freshLedger(t)
    const task = await ledger.create(team, { block: 'task', title: '需批准', needsApproval: true }, producer)
    const noApproval = await ledger.create(team, { block: 'task', title: '无需批准' }, producer)
    const decide = await ledger.create(team, { block: 'decide', title: '待选择', proposal }, producer)
    const oldStyle = await ledger.create(team, { block: 'decide', title: '自由输入' }, producer)
    const rule = (card, kind, extra) => ledger.rule(team, card.id, { ...evidence, kind, expectedRevision: card.revision, ...extra }, 'ui')
    for (const kind of ['approve', 'reject', 'need-info', 'defer']) await assert.rejects(rule(noApproval, kind), /不是要用户批准|无需用户决定/)
    await assert.rejects(rule(decide, 'approve'), /不是要用户批准/)
    await assert.rejects(rule(task, 'choose', { choice: 'A' }), /不在待拍板/)
    await assert.rejects(rule(decide, 'choose', { choice: 'B' }), /没有选项/)
    await assert.rejects(rule(decide, 'choose', { choice: ' OTHER ', quote: '在界面上拍板： OTHER ' }), /实际填写/)
    assert.equal(domain.table('meta').get(team).nextApproval, 1)

    const oldChoice = await rule(oldStyle, 'choose', { choice: ' 旧格式自由选择 ' })
    assert.equal(oldChoice.item.fields.choice, '旧格式自由选择')
    const decideInfo = await rule(decide, 'need-info', { note: '要试玩录屏' })
    assert.equal(decideInfo.item.status, 'todo')
    assert.equal(decideInfo.item.fields.needInfo, '要试玩录屏')
    const decideDefer = await rule(decideInfo.item, 'defer')
    assert.equal(decideDefer.item.fields.deferred, evidence.quote)
    const chosen = await rule(decideDefer.item, 'choose', { choice: 'OTHER', quote: '在界面上拍板：OTHER', note: '用第三种方案' })
    assert.deepEqual(chosen.item.fields, { choice: 'other', choiceNote: '用第三种方案' })
    assert.equal(chosen.item.status, 'done')
    assert.deepEqual(chosen.item.history, decide.history)
    await assert.rejects(rule(chosen.item, 'choose', { choice: 'A' }), /已关闭/)
    await assert.rejects(rule(chosen.item, 'defer'), /无需用户决定/)

    const blocked = await ledger.update(team, task.id, task.revision, { status: 'blocked', fields: { blockedOn: '等素材' } }, producer)
    const ask = await rule(blocked, 'need-info')
    assert.equal(ask.item.status, 'blocked')
    assert.equal(ask.item.approved, false)
    const dismissed = await rule(ask.item, 'reject')
    assert.equal(dismissed.item.fields.needInfo, undefined)
    assert.equal(dismissed.item.fields.blockedBefore, '等素材')
    const postponed = await rule(dismissed.item, 'defer')
    const accepted = await rule(postponed.item, 'approve')
    assert.equal(accepted.item.fields.deferred, undefined)
    assert.equal(accepted.item.fields.blockedOn, '等素材')
    assert.equal(accepted.item.approved, true)
    assert.equal(accepted.item.status, 'blocked')
    await assert.rejects(rule(accepted.item, 'need-info'), /无需用户决定/)
    await assert.rejects(rule(task, 'approve'), error => error.detail.latest.revision === accepted.item.revision)

    const board = domain.table('board')
    const failing = createLedger(name => name === 'board' ? {
        get: key => board.get(key), put: async () => { throw new Error('development_fake 写卡失败') },
    } : domain.table(name))
    const nextNumber = domain.table('meta').get(team).nextApproval
    await assert.rejects(failing.rule(team, task.id, { ...evidence, kind: 'reject', expectedRevision: accepted.item.revision }, 'ui'), /写卡失败/)
    assert.deepEqual(ledger.item(team, task.id), accepted.item)
    assert.equal(domain.table('meta').get(team).nextApproval, nextNumber + 1)
    assert.equal(ledger.approvals(team).some(entry => entry.n === nextNumber), false)

    const race = await Promise.allSettled([rule(accepted.item, 'reject'), rule(accepted.item, 'reject')])
    assert.equal(race[0].status, 'fulfilled')
    assert.equal(race[0].value.approval.n, nextNumber + 1)
    assert.equal(race[1].status, 'rejected')
    assert.deepEqual(race[1].reason.detail.latest, race[0].value.item)
})
