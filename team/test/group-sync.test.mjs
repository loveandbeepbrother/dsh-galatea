// @runs-on: both
/** development_fake：以两个 QQ 出口的可见消息、Host 日志和中枢投递验证账本同步。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLedger } from '../ledger.js'
import { harness, memoryTables, until } from './team-harness.mjs'

const team = 'demo'
const bindingTarget = '100001'
const groupOpenid = 'development_fake_bot_group'
const producerSession = 'ses-prod'
const programmerSession = 'ses-programmer'
const sessions = {
    [producerSession]: { team, member: 'producer' },
    [programmerSession]: { team, member: 'programmer' },
}
const members = {
    producer: { kind: 'producer', runner: 'agent-sdk' },
    programmer: { kind: 'lead', runner: 'agent-sdk' },
}

async function seedLedger(tables) {
    const ledger = createLedger(tables)
    await ledger.setRoster(team, members, 'hub')
    return ledger
}

function startTeam(t, tables, sendProgramGroup, { group = {}, extraSessions = {} } = {}) {
    const h = harness({ tables, sessions: { ...sessions, ...extraSessions }, groups: [producerSession], install: false, config: {
        groupSync: { [team]: { bindingTarget, groupOpenid, ...group } },
    } })
    const warnings = []
    h.ctx.get = key => key === 'assistantChannels' ? { sendProgramGroup } : undefined
    h.ctx.logger = { warn: message => warnings.push(message) }
    h.mount()
    t.after(() => h.dispose())
    return { ...h, warnings }
}

test('按账本消息顺序跨平台发送，机器人确认失败时等小号回执，保留正文并跳过面板用户消息', async t => {
    const tables = memoryTables()
    const ledger = await seedLedger(tables)
    const old = await ledger.post(team, { from: 'programmer', text: '启用前的记录' })
    const attempts = []
    const visible = []
    const receipt = Promise.withResolvers()
    t.after(() => receipt.resolve())
    const body = '@programmer 请看 ![图](file:///D:/fake/sample.png)\n后续数据'
    const h = startTeam(t, tables, async request => {
        attempts.push(request)
        if (request.target.platform === 'qq' && request.text.includes(body)) return { status: 'failed' }
        if (request.fallback) await receipt.promise
        visible.push(request.text)
        return { status: 'sent' }
    })
    await until(() => h.provided.assistantTeam.groupSyncTarget(producerSession) === bindingTarget)
    assert.equal(h.provided.assistantTeam.groupSyncTarget(programmerSession), null)
    h.as(programmerSession)
    const programmer = await h.call('team_post', { to: ['producer'], replyTo: old.seq, text: body })
    await until(() => attempts.length === 2)
    h.as(producerSession)
    const producer = await h.call('team_post', { to: 'all', urgent: true, text: '制作人广播' })
    const spoke = await h.page('POST', 'post', { team, to: 'all', text: '面板上的用户发言' })
    assert.equal(spoke.status, 200)
    h.as('hub')
    const hub = await h.call('team_post', { team, to: ['programmer'], replyTo: spoke.body.seq, text: '中枢回复' })
    h.as(programmerSession)
    const last = await h.call('team_post', { to: ['user'], text: '官方机器人发给用户' })
    assert.equal(attempts.length, 2)
    assert.deepEqual(visible, [])
    assert.equal(attempts[0].target.groupOpenid, groupOpenid)
    assert.equal(attempts[1].target.groupId, bindingTarget)
    assert.equal(attempts[1].target.sessionId, producerSession)
    assert.equal(attempts[1].text, attempts[0].text)

    receipt.resolve()
    await until(() => visible.length === 4)
    assert.match(visible[0], new RegExp(`程序.*制作人.*#${programmer.seq}.*回 #${old.seq}`))
    assert.ok(visible[0].endsWith(body))
    assert.match(visible[1], new RegExp(`制作人.*全体.*#${producer.seq}.*紧急[\\s\\S]*制作人广播`))
    assert.match(visible[2], new RegExp(`中枢.*程序.*#${hub.seq}.*回 #${spoke.body.seq}[\\s\\S]*中枢回复`))
    assert.match(visible[3], new RegExp(`用户.*#${last.seq}[\\s\\S]*官方机器人发给用户`))
    assert.deepEqual(attempts.map(item => item.target.platform), ['qq', 'qq-account', 'qq-account', 'qq-account', 'qq'])
})

test('机器人发送结果不明时同路由补发一次，成功后群中可见且中枢没有收到通知', async t => {
    const tables = memoryTables()
    await seedLedger(tables)
    const attempts = []
    const visible = []
    const h = startTeam(t, tables, async ({ target, text }) => {
        attempts.push({ target, text })
        if (attempts.length === 1) return { status: 'unknown' }
        visible.push(text)
        return { status: 'sent' }
    })
    h.as(programmerSession)
    const result = await h.call('team_post', { to: 'all', text: '机器人补发成功' })
    await until(() => visible.length === 1)

    assert.equal(attempts.length, 2)
    assert.equal(attempts[0].target.platform, 'qq')
    assert.equal(attempts[0].target.groupOpenid, groupOpenid)
    assert.deepEqual(attempts[1], attempts[0])
    assert.match(visible[0], new RegExp(`#${result.seq}\\b[\\s\\S]*机器人补发成功`))
    assert.equal(h.deliveries.filter(entry => entry.to === 'hub').length, 0)
})

test('机器人未就绪且确定未提交时，小号保留角色前缀代发并继续后面的消息', async t => {
    const tables = memoryTables()
    await seedLedger(tables)
    const visible = []
    const h = startTeam(t, tables, async ({ target, text }) => {
        if (target.platform === 'qq') return { status: 'failed' }
        visible.push(text)
        return { status: 'sent' }
    })
    h.as(programmerSession)
    await h.call('team_post', { to: 'all', text: '机器人未就绪时的程序消息' })
    h.as(producerSession)
    await h.call('team_post', { to: 'all', text: '紧随其后的制作人消息' })
    await until(() => visible.length === 2)
    assert.match(visible[0], /程序[\s\S]*机器人未就绪时的程序消息/)
    assert.match(visible[1], /制作人[\s\S]*紧随其后的制作人消息/)
})

test('两路暂未就绪时保留群消息，小号恢复后正文和卡片各按原顺序发送一次', async t => {
    const tables = memoryTables()
    await seedLedger(tables)
    const visible = []
    let accountReady = false
    let accountWaiting = false
    const h = startTeam(t, tables, async ({ target, text }) => {
        if (target.platform === 'qq') return { status: 'failed' }
        if (!accountReady) {
            accountWaiting = true
            return { status: 'unavailable' }
        }
        visible.push(text)
        return { status: 'sent' }
    })
    h.as(programmerSession)
    await h.call('team_post', { to: 'all', text: '程序先发的消息' })
    h.as(producerSession)
    await h.call('team_board_create', { block: 'decide', title: '中间排队的待拍板卡' })
    await h.call('team_post', { to: 'all', text: '制作人后发的消息' })
    await until(() => accountWaiting)
    assert.deepEqual(visible, [])

    accountReady = true
    await h.drain.end()
    await until(() => visible.length === 3)
    assert.deepEqual(visible.map(text => text.match(/程序先发的消息|中间排队的待拍板卡|制作人后发的消息/)?.[0]), [
        '程序先发的消息', '中间排队的待拍板卡', '制作人后发的消息',
    ])
})

test('小号补发后仍结果不明时写带消息编号的 Host 日志并续发，中枢没有收到通知', async t => {
    const tables = memoryTables()
    await seedLedger(tables)
    const attempts = []
    const visible = []
    const h = startTeam(t, tables, async ({ target, text }) => {
        attempts.push({ target, text })
        if (text.includes('小号两次结果不明')) return { status: 'unknown' }
        visible.push(text)
        return { status: 'sent' }
    })
    h.as(producerSession)
    const unknown = await h.call('team_post', { to: 'all', text: '小号两次结果不明' })
    const next = await h.call('team_post', { to: 'all', text: '小号后续消息' })
    await until(() => visible.some(text => text.includes('小号后续消息')))

    assert.equal(attempts.length, 3)
    assert.equal(attempts[0].target.platform, 'qq-account')
    assert.deepEqual(attempts[1], attempts[0])
    assert.equal(visible.length, 1)
    assert.match(visible[0], new RegExp(`#${next.seq}\\b`))
    const warnings = h.warnings.filter(message => message.includes('补发后结果不明'))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], new RegExp(`#${unknown.seq}\\b`))
    assert.equal(h.deliveries.filter(entry => entry.to === 'hub').length, 0)
})

test('首发和补发途中分别重启，后续消息续发，已送达和已补发的消息在群中各出现一次', async t => {
    const tables = memoryTables()
    await seedLedger(tables)
    const visible = []
    const targets = []
    const channelReceipts = new Map()
    const firstSend = Promise.withResolvers()
    const retrySend = Promise.withResolvers()
    const interruptedSends = [firstSend, retrySend]
    const unknownReceipt = { status: 'unknown' }
    t.after(() => {
        firstSend.resolve(unknownReceipt)
        retrySend.resolve(unknownReceipt)
    })
    const send = async ({ target, text, deliveryKey, retry }) => {
        const attempt = JSON.stringify([deliveryKey, retry])
        const receipt = channelReceipts.get(attempt)
        if (receipt) return receipt
        targets.push(target.platform)
        const interrupted = text.includes('发送时重启') ? interruptedSends.shift() : undefined
        if (interrupted) {
            if (interrupted === retrySend) visible.push(text)
            channelReceipts.set(attempt, unknownReceipt)
            return interrupted.promise
        }
        visible.push(text)
        const result = { status: 'sent' }
        channelReceipts.set(attempt, result)
        return result
    }
    const sending = startTeam(t, tables, send)
    sending.as(producerSession)
    const finished = await sending.call('team_post', { to: 'all', text: '此前已送达' })
    const inFlight = await sending.call('team_post', { to: 'all', text: '发送时重启' })
    await until(() => targets.length === 2)
    sending.as(programmerSession)
    const pending = await sending.call('team_post', { to: 'all', text: '等待续发' })
    await sending.dispose()

    const retrying = startTeam(t, tables, send)
    await until(() => visible.length === 2)
    assert.match(visible[1], new RegExp(`#${inFlight.seq}\\b`))
    await retrying.dispose()

    const resumed = startTeam(t, tables, send)
    await until(() => visible.some(text => text.includes('等待续发')))
    assert.deepEqual(targets, ['qq-account', 'qq-account', 'qq-account', 'qq'])
    assert.equal(visible.length, 3)
    for (const [index, result] of [finished, inFlight, pending].entries()) {
        assert.match(visible[index], new RegExp(`#${result.seq}\\b`))
    }
    const warnings = resumed.warnings.filter(message => message.includes('补发后结果不明'))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], new RegExp(`#${inFlight.seq}\\b`))
    for (const host of [sending, retrying, resumed]) {
        assert.equal(host.deliveries.filter(entry => entry.to === 'hub').length, 0)
    }
})

test('渠道已记回执时重启，账本续发后面的消息，已送达消息只出现一次', async t => {
    const tables = memoryTables()
    await seedLedger(tables)
    const visible = []
    const channelReceipts = new Map()
    const interrupted = Promise.withResolvers()
    t.after(() => interrupted.resolve({ status: 'sent' }))
    const sending = startTeam(t, tables, async ({ text, deliveryKey }) => {
        visible.push(text)
        channelReceipts.set(deliveryKey, { status: 'sent' })
        return interrupted.promise
    })
    sending.as(producerSession)
    await sending.call('team_post', { to: 'all', text: '收到回执时重启' })
    await until(() => visible.length === 1)
    await sending.call('team_post', { to: 'all', text: '下一条正常发' })
    await sending.dispose()

    const resumed = startTeam(t, tables, async ({ text, deliveryKey }) => {
        if (channelReceipts.has(deliveryKey)) return channelReceipts.get(deliveryKey)
        visible.push(text)
        return { status: 'sent' }
    })
    await until(() => visible.some(text => text.includes('下一条正常发')))
    assert.equal(visible.length, 2)
    assert.equal(resumed.deliveries.filter(entry => entry.to === 'hub').length, 0)
})

test('启用时补开着的待拍板卡，逐版发送新卡和提案更新，重启后继续同步', async t => {
    const tables = memoryTables()
    const ledger = await seedLedger(tables)
    const initial = await ledger.create(team, { block: 'decide', title: '启动时还开着' }, 'producer')
    const closed = await ledger.create(team, { block: 'decide', title: '已经关闭' }, 'producer')
    await ledger.update(team, closed.id, closed.revision, { status: 'closed' }, 'producer')
    const visible = []
    const firstReceipt = Promise.withResolvers()
    t.after(() => firstReceipt.resolve())
    const send = async ({ target, text }) => {
        assert.equal(target.platform, 'qq-account')
        visible.push(text)
        if (visible.length === 1) await firstReceipt.promise
        return { status: 'sent' }
    }
    const h = startTeam(t, tables, send)
    await until(() => visible.length === 1)
    h.as(producerSession)
    const created = await h.call('team_board_create', { block: 'decide', title: '上线后新卡' })
    const noted = await h.call('team_board_update', { id: created.id, revision: created.revision, fields: { note: '普通备注' } })
    const changed = await h.call('team_board_update', { id: noted.id, revision: noted.revision, proposal: {
        question: '改了问题', why: '比较两个方案', options: [{ id: 'A', title: '先做原型', consequence: '可试玩', cost: '一天' }],
    } })
    await h.call('team_post', { to: 'all', text: '同步检查点' })
    firstReceipt.resolve()
    await until(() => visible.some(text => text.includes('同步检查点')))
    await new Promise(setImmediate)
    await h.dispose()

    const resumed = startTeam(t, tables, send)
    resumed.as(producerSession)
    await resumed.call('team_post', { to: 'all', text: '重启后新消息' })
    await until(() => visible.some(text => text.includes('重启后新消息')))
    const cards = visible.filter(text => text.includes('待拍板'))
    assert.equal(cards.length, 3)
    for (const [index, card] of [initial, created, changed].entries()) {
        assert.match(cards[index], new RegExp(`待拍板 ${card.id.slice('decide-'.length)}.*第 ${card.revision} 版`))
    }
    assert.match(cards[2], /改了问题/)
    assert.equal(visible.filter(text => text.includes('同步检查点')).length, 1)
})

test('带数字后缀的同角色成员（如 programmer2）在群同步里显示中文角色名加编号', async t => {
    const tables = memoryTables()
    const ledger = createLedger(tables)
    await ledger.setRoster(team, {
        ...members,
        programmer2: { kind: 'lead', runner: 'native' },
    }, 'hub')
    const p2Session = 'ses-programmer2'
    const visible = []
    const h = harness({
        tables,
        sessions: { ...sessions, [p2Session]: { team, member: 'programmer2' } },
        groups: [producerSession],
        install: false,
        config: { groupSync: { [team]: { bindingTarget, groupOpenid } } },
    })
    h.ctx.get = key => key === 'assistantChannels' ? {
        sendProgramGroup: async ({ text }) => {
            visible.push(text)
            return { status: 'sent' }
        },
    } : undefined
    h.ctx.logger = { warn() {} }
    h.mount()
    t.after(() => h.dispose())

    h.as(p2Session)
    const msg1 = await h.call('team_post', { to: ['programmer'], text: '并行接卡同步' })
    h.as(programmerSession)
    const msg2 = await h.call('team_post', { to: ['programmer2'], text: '收到配合' })
    await until(() => visible.length === 2)

    assert.match(visible[0], new RegExp(`^【程序2 → 程序 #${msg1.seq}】\\n并行接卡同步$`))
    assert.match(visible[1], new RegExp(`^【程序 → 程序2 #${msg2.seq}】\\n收到配合$`))
})

test('群消息使用各成员配置的显示名，未配置的制作人和程序仍使用角色名', async t => {
    const tables = memoryTables()
    const ledger = createLedger(tables)
    await ledger.setRoster(team, {
        ...members,
        director: { kind: 'producer', runner: 'native' },
        reviewer: { kind: 'reviewer', runner: 'native' },
        numeric: { kind: 'lead', runner: 'native' },
    }, 'hub')
    const directorSession = 'ses-director'
    const visible = []
    const h = startTeam(t, tables, async ({ text }) => {
        visible.push(text)
        return { status: 'sent' }
    }, {
        extraSessions: { [directorSession]: { team, member: 'director' } },
        group: { names: { director: '哈基米', reviewer: 'Claude', numeric: 'GPT' } },
    })

    h.as(directorSession)
    const first = await h.call('team_post', { to: ['reviewer', 'numeric', 'programmer'], text: '请各位确认' })
    h.as(producerSession)
    const second = await h.call('team_post', { to: ['director'], text: '确认收到' })
    await until(() => visible.length === 2)

    assert.deepEqual(visible, [
        `【哈基米 → Claude、GPT、程序 #${first.seq}】\n请各位确认`,
        `【制作人 → 哈基米 #${second.seq}】\n确认收到`,
    ])
})

test('同一来源的并发群消息只记一次，原文和空白正文按写入选项保存', async () => {
    const tables = memoryTables()
    const changed = []
    const ledger = createLedger(tables, { groupTarget: () => bindingTarget, groupChanged: team => changed.push(team) })
    await ledger.setRoster(team, members, 'hub')
    const old = await ledger.post(team, { from: 'producer', text: '  先前记录  ' })
    const text = ' \n原话\r\n '
    const input = { from: 'user', to: ['producer'], text, raw: true, sourceKey: 'development_fake:1' }
    const [first, duplicate] = await Promise.all([ledger.post(team, input), ledger.post(team, input)])
    assert.equal(old.text, '先前记录')
    assert.equal(first.seq, old.seq + 1)
    assert.equal(first.text, text)
    assert.deepEqual(duplicate, first)
    assert.deepEqual(ledger.messageBySourceKey(team, input.sourceKey), first)
    assert.equal(ledger.messageBySourceKey(team, undefined), null)
    assert.equal(ledger.messageBySourceKey('other-team', input.sourceKey), null)
    assert.deepEqual(changed, [team, team])

    await assert.rejects(ledger.post(team, { ...input, sourceKey: 'development_fake:2', text: ' \n ' }), /消息不能为空/)
    const blank = await ledger.post(team, { ...input, sourceKey: 'development_fake:2', text: ' \n ', allowEmptyText: true })
    assert.equal(blank.seq, first.seq + 1)
    assert.equal(blank.text, ' \n ')
})

test('成员叫醒数回溯到最近的用户或中枢发言，紧急广播按其他成员累计', async () => {
    const tables = memoryTables()
    const ledger = createLedger(tables, { groupTarget: () => bindingTarget })
    await ledger.setRoster(team, { ...members, numeric: { kind: 'lead', runner: 'native' } }, 'hub')
    const post = (from, to, urgent) => ledger.post(team, { from, to, urgent, text: '测试发言' })
    await post('producer', 'all', true)
    const user = await post('user', ['programmer'])
    await post('programmer', ['programmer', 'producer', 'user'])
    await post('system', ['programmer'])
    await post('producer', 'all')
    const urgent = await post('numeric', 'all', true)
    await post('hub', ['producer'])
    await post('numeric', ['programmer', 'producer'])

    assert.equal(ledger.memberWakesSinceUser(team, { beforeSeq: user.seq }), 2)
    assert.equal(ledger.memberWakesSinceUser(team, { beforeSeq: urgent.seq }), 1)
    assert.equal(ledger.memberWakesSinceUser(team, { beforeSeq: urgent.seq + 1 }), 3)
    assert.equal(ledger.memberWakesSinceUser(team), 2)
})

test('群消息落账后元数据写入失败，重试保留该消息且下一条使用新序号', async () => {
    const tables = memoryTables()
    const meta = tables('meta')
    const put = meta.put
    let failNext = true
    meta.put = async (...args) => {
        if (failNext) {
            failNext = false
            throw new Error('development_fake 元数据写入失败')
        }
        return put(...args)
    }
    const ledger = await seedLedger(tables)
    const input = { from: 'user', text: '先到的群消息', sourceKey: 'development_fake:1' }
    await assert.rejects(ledger.post(team, input), /元数据写入失败/)
    const retry = await ledger.post(team, input)
    const next = await ledger.post(team, { from: 'producer', text: '随后发出的消息' })

    assert.equal(retry.seq, 1)
    assert.equal(next.seq, 2)
    assert.deepEqual(ledger.messages(team), [retry, next])
})
