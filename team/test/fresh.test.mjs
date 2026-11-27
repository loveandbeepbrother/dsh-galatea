import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFreshStarts } from '../fresh.js'

const at = Date.UTC(2026, 10, 11, 2, 34)
const sessionId = 'session-9'
const team = 'demo-team'

const mergeBranch = { id: 'merge-1', block: 'merge', title: '把审核分支合回主线', status: 'open', owner: 'code' }

const board = [
    { id: 'task-1', block: 'task', title: '把需求写进文档', status: 'open', owner: 'code' },
    { id: 'task-2', block: 'task', title: '校对术语', status: 'in_progress', owner: 'review' },
    mergeBranch,
    { id: 'merge-2', block: 'merge', title: '把旧分支合回主线', status: 'done', owner: 'code' },
    { id: 'task-3', block: 'task', title: '早先批过的条目', status: 'closed', owner: 'review' },
    { id: 'task-4', block: 'task', title: '别人的活', status: 'open', owner: 'prod' },
    { id: 'merge-1', block: 'merge', title: '把审核分支合回主线', status: 'open', owner: 'review' },
]

function fakeLedger({ items = () => board, member = { kind: 'reviewer', runner: 'native' }, item = () => null } = {}) {
    return {
        items: async (teamName, options) => items(teamName, options),
        memberOf: () => member,
        item: (teamName, id) => item(id),
    }
}

test('start 给 reviewer 的是自己名下的开着的条目加上所有开着的合流', async () => {
    const written = []
    const handedOff = []
    const helper = createFreshStarts({
        ledger: fakeLedger(),
        handoff: async (id, document) => {
            handedOff.push({ id, document })
            return { scheduled: true }
        },
        writeDocument: async (name, text) => {
            written.push({ name, text })
            return `C:\\handoff\\${name}`
        },
        report: () => assert.fail('不该报告异常'),
        now: () => at,
    })

    const result = await helper.start({ team, member: 'review', sessionId, reason: '这一批合流都处理完了' })

    const path = `C:\\handoff\\demo-team-review-${at}.md`
    assert.deepEqual(result, { scheduled: true, document: path })
    assert.equal(written[0].name, `demo-team-review-${at}.md`)
    assert.match(written[0].name, /^[A-Za-z0-9.-]+$/)
    assert.deepEqual(handedOff, [{ id: sessionId, document: path }])

    const text = written[0].text
    assert.ok(text.includes('- task-2（task，in_progress）校对术语'))
    assert.ok(text.includes('- merge-1（merge，open）把审核分支合回主线'))
    assert.ok(!text.includes('task-1'))
    assert.ok(!text.includes('merge-2'))
    assert.ok(!text.includes('task-3'))
    assert.ok(!text.includes('task-4'))
    assert.equal(text.split('merge-1（').length - 1, 1)
    assert.ok(text.indexOf('task-2') < text.indexOf('merge-1'))
})

test('handoff 没排上时报告一次并原样返回原因', async () => {
    const reports = []
    const helper = createFreshStarts({
        ledger: fakeLedger(),
        handoff: async () => ({ scheduled: false, reason: '会话还在跑' }),
        writeDocument: async name => `C:\\handoff\\${name}`,
        report: (kind, payload) => reports.push({ kind, payload }),
        now: () => at,
    })

    const result = await helper.start({ team, member: 'review', sessionId, reason: '换了模型' })

    assert.deepEqual(result, { scheduled: false, reason: '会话还在跑' })
    assert.equal(reports.length, 1)
    assert.equal(reports[0].kind, 'team/fresh-start-failed')
    assert.equal(reports[0].payload.text, 'demo-team 的 review 没换成新对话（会话还在跑）')
    assert.deepEqual(reports[0].payload.data, { team, member: 'review', sessionId })
})

test('afterMerge 只看等审核本人动手的合流：卡住的、退回后作者还没动的、等用户批准的都不算；作者改过的退回项算', async () => {
    const waitingOthers = [
        { id: 'merge-3', block: 'merge', title: '卡住的', status: 'blocked', owner: 'code', fields: {} },
        { id: 'merge-4', block: 'merge', title: '退回待改', status: 'todo', owner: 'code', fields: { rejected: '少了测试' }, updatedBy: 'review' },
        { id: 'merge-5', block: 'merge', title: '等批准', status: 'todo', owner: 'code', fields: {}, needsApproval: true, approved: false },
        { id: 'merge-6', block: 'merge', title: '关联任务等批准', status: 'todo', owner: 'code', fields: { task: 'task-9' } },
    ]
    let merges = waitingOthers
    let handoffs = 0
    const helper = createFreshStarts({
        ledger: fakeLedger({
            items: (teamName, options) => (options && options.block === 'merge' ? merges : board),
            item: id => (id === 'task-9' ? { id, needsApproval: true, approved: false } : null),
        }),
        handoff: async () => {
            handoffs += 1
            return { scheduled: true }
        },
        writeDocument: async name => `C:\\handoff\\${name}`,
        report: () => assert.fail('不该报告异常'),
        now: () => at,
    })
    assert.equal((await helper.afterMerge({ team, member: 'review', sessionId })).scheduled, true, '都在等别人：算处理完')
    merges = [...waitingOthers, { id: 'merge-7', block: 'merge', title: '作者改过又交回', status: 'todo', owner: 'code', fields: { rejected: '少了测试' }, updatedBy: 'code' }]
    assert.deepEqual(await helper.afterMerge({ team, member: 'review', sessionId }), { scheduled: false, reason: '还有等审核处理的合流' })
    assert.equal(handoffs, 1)
})

test('afterMerge 在这一批合流都收尾后换一次对话', async () => {
    const merges = [
        { id: 'merge-1', block: 'merge', title: '把审核分支合回主线', status: 'done', owner: 'code' },
        { id: 'merge-2', block: 'merge', title: '把旧分支合回主线', status: 'closed', owner: 'code' },
    ]
    const written = []
    let handoffs = 0
    const helper = createFreshStarts({
        ledger: fakeLedger({
            items: (teamName, options) => (options && options.block === 'merge' ? merges : board),
        }),
        handoff: async () => {
            handoffs += 1
            return { scheduled: true }
        },
        writeDocument: async (name, text) => {
            written.push({ name, text })
            return `C:\\handoff\\${name}`
        },
        report: () => assert.fail('不该报告异常'),
        now: () => at,
    })

    const result = await helper.afterMerge({ team, member: 'review', sessionId })

    assert.equal(handoffs, 1)
    assert.equal(result.scheduled, true)
    assert.ok(written[0].text.includes('这一批合流都处理完了，team 替你开了新的一段对话'))
})
