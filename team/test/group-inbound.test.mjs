// @runs-on: both
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { resolveGroupInboundTargets } from '../index.js'
import { createLedger } from '../ledger.js'
import { harness, memoryTables, until } from './team-harness.mjs'

const team = 'discussion'
const bindingTarget = '100002'
const groupOpenid = 'development_fake_discussion_group'
const members = {
    gemini: { kind: 'lead', runner: 'native' },
    claude: { kind: 'producer', runner: 'agent-sdk' },
    gpt: { kind: 'lead', runner: 'native' },
}
const names = { gemini: '哈基米', claude: 'Claude', gpt: 'GPT' }
const sessions = Object.fromEntries(Object.keys(members).map(member => [`ses-${member}`, { team, member }]))
const images = [{ mediaType: 'image/png', data: 'AA==' }]
const attachment = { attachmentId: 'development_fake_group_image', mediaType: 'image/png', encodedBytes: 1 }

test('QQ 群点名解析支持全体、显示名、长别名和配置默认名单', () => {
    const roster = { members }
    const emailAlias = 'example'
    const aliases = { claude: [' C ', ''], gpt: ['GPT4', '小G', emailAlias] }
    const targets = (text, defaultWake) => resolveGroupInboundTargets(text, roster, { names, inbound: { aliases, defaultWake } })
    assert.deepEqual(targets('大家好'), ['gemini', 'claude', 'gpt'])
    assert.deepEqual(targets('大家好', 'producer'), ['claude'])
    assert.deepEqual(targets('大家好', ['gpt', '不存在', 'gemini', 'gpt']), ['gpt', 'gemini'])
    assert.deepEqual(targets('大家好', ['不存在']), ['gemini', 'claude', 'gpt'])
    assert.deepEqual(resolveGroupInboundTargets('大家好', { members: { gpt: members.gpt } }, { inbound: { defaultWake: 'producer' } }), ['gpt'])
    for (const [text, expected] of [
        ['@Claude', ['claude']], ['@claUDe', ['claude']], ['＠c 可以吗', ['claude']],
        ['@哈基米来讲', ['gemini']], ['@GPT', ['gpt']], ['@gPt4', ['gpt']], ['@小g', ['gpt']],
        ['@gpt @小助手 @哈基米 @GPT', ['gemini', 'gpt']], ['@GPT4b', ['claude']],
        ['@全体', ['gemini', 'claude', 'gpt']], ['＠aLL！', ['gemini', 'claude', 'gpt']],
        ['@所有人看一下', ['gemini', 'claude', 'gpt']],
        [`@${emailAlias}`, ['gpt']],
        [`@alloy @小助手 user@${emailAlias}.invalid 让gpt和claude聊聊`, ['claude']],
    ]) {
        assert.deepEqual(targets(text, 'producer'), expected, text)
    }
    assert.deepEqual(targets('@gpt4', 'producer'), ['gpt'])
    assert.deepEqual(resolveGroupInboundTargets('@gpt4', roster, { names, inbound: { defaultWake: 'producer' } }), ['claude'])
})

async function startTeam(t, inbound = {}, {
    roster = members,
    admitImages = async () => [{ type: 'image', attachment }],
    sendProgramGroup = async () => ({ status: 'sent' }),
    ...options
} = {}) {
    const tables = memoryTables()
    const ledger = createLedger(tables)
    await ledger.setRoster(team, roster, 'hub')
    const visible = []
    const delivered = new Map()
    const admissions = []
    const h = harness({
        tables, sessions, groups: ['ses-claude'], install: false,
        config: { maxRunning: 3, groupSync: { [team]: { bindingTarget, groupOpenid, names, inbound: { enabled: true, ...inbound } } } },
        deliverResult: (sessionId, message) => {
            const key = `${sessionId}:${message.key}`
            if (delivered.has(key)) return { status: 'duplicate' }
            delivered.set(key, { sessionId, ...message })
            return { status: 'delivered' }
        },
        ...options,
    })
    h.ctx.get = key => {
        if (key === 'assistantChannels') return {
            sendProgramGroup: async request => { visible.push(request); return sendProgramGroup(request) },
        }
        if (key === 'attachments' && admitImages !== null) return {
            admitPromptContent: async input => { admissions.push(input); return admitImages(input) },
        }
    }
    h.mount()
    t.after(() => h.dispose())
    const service = h.provided.assistantTeam
    const admit = (platformMessageId, text, images) => service.admitGroupMessage({
        groupId: Number(bindingTarget), bindingId: 'fake-binding', platformMessageId, text, images,
    })
    return { ...h, ledger, visible, delivered, admissions, service, admit }
}

test('QQ 群原文只入账一次，默认全员，点名只醒目标并交付图片', async t => {
    const h = await startTeam(t, {}, { roster: { ...members, gemini: { ...members.gemini, runner: 'cli' }, gpt: { ...members.gpt, runner: 'cli' } } })
    assert.equal(h.service.hasGroupInbound(Number(bindingTarget)), true)
    assert.equal(h.service.hasGroupInbound('unknown'), false)
    assert.equal(await h.service.admitGroupMessage({ groupId: 'unknown' }), null)
    const raw = '  用户第一行\n第二行  \n'
    const first = await h.admit('first', raw)
    assert.deepEqual(first, { status: 'accepted', team, seq: 1, targets: ['gemini', 'claude', 'gpt'] })
    assert.equal(h.ledger.message(team, first.seq).text, raw)
    assert.deepEqual([...h.delivered.values()].map(message => message.sessionId), ['ses-gemini', 'ses-claude', 'ses-gpt'])
    for (const message of h.delivered.values()) {
        assert.ok(message.text.includes(raw))
        assert.match(message.text, /回复用户请用 team_post.*自动带你的名字前缀发进 QQ 群/)
    }
    assert.deepEqual(await h.admit('first', '@gpt 改写后重放'), first)
    assert.equal(h.delivered.size, 3)
    assert.equal(h.ledger.messages(team).length, 1)
    assert.equal(h.ledger.message(team, first.seq).text, raw)
    h.status('ses-gpt', 'running', 'cli')
    const second = await h.admit('second', ' @GPT 看图  ', images)
    assert.deepEqual(second.targets, ['gpt'])
    const addressed = h.delivered.get(`ses-gpt:team-${team}-gpt-${second.seq}`)
    assert.deepEqual(addressed.images, [{ attachment }])
    assert.equal(addressed.wake ?? 'now', 'now', '群来信应能触发自己的用户回复轮')
    const imageOnly = await h.admit('third', undefined, images)
    assert.equal(h.ledger.message(team, imageOnly.seq).text, '')
    for (const member of Object.keys(members)) {
        assert.deepEqual(h.delivered.get(`ses-${member}:team-${team}-${member}-${imageOnly.seq}`).images, [{ attachment }])
    }
    assert.deepEqual(h.admissions, [[{ type: 'image', ...images[0] }], [{ type: 'image', ...images[0] }]])
    assert.equal(Object.hasOwn(h.ledger.message(team, imageOnly.seq), 'images'), false)
    await until(() => h.tables('group_sync').get(team)?.through === imageOnly.seq)
    assert.deepEqual(h.visible, [])
})

test('QQ 群来信仅在时间有效且迟到至少一分钟时透传发言和接收时间', async t => {
    const h = await startTeam(t)
    for (const [id, spokeAt, receivedAt, expected] of [
        ['threshold', 0, 60_000, { spokeAt: 0, receivedAt: 60_000 }],
        ['late', 1000, 61_001, { spokeAt: 1000, receivedAt: 61_001 }],
        ['live', 1000, 60_999, {}],
        ['reversed', 61_000, 1000, {}],
        ['missing-spoke', undefined, 61_000, {}],
        ['missing-received', 1000, undefined, {}],
        ['negative-spoke', -1, 60_000, {}],
        ['negative-received', 1000, -1, {}],
        ['fractional', 0.5, 61_000, {}],
        ['unsafe', 1000, Number.MAX_SAFE_INTEGER + 1, {}],
        ['string', 1000, '61000', {}],
    ]) {
        const { seq } = await h.service.admitGroupMessage({
            groupId: bindingTarget, bindingId: 'fake-binding', platformMessageId: id, text: '@GPT 请回复', spokeAt, receivedAt,
        })
        const delivery = h.delivered.get(`ses-gpt:team-${team}-gpt-${seq}`)
        assert.ok(delivery, id)
        const timing = Object.fromEntries(Object.entries(delivery).filter(([key]) => key === 'spokeAt' || key === 'receivedAt'))
        assert.deepEqual(timing, expected, id)
    }
})

test('QQ 群图片准入失败即终止入站，通知用户连同文字重发', async t => {
    for (const [admitImages, cause] of [
        [null, '附件服务不可用'],
        [async () => { throw new Error('图片已损坏') }, '图片已损坏'],
    ]) {
        const h = await startTeam(t, {}, { admitImages })
        const result = await h.admit('bad-image', '@GPT 原始文字', images)
        assert.equal(result.status, 'accepted')
        assert.equal(result.imageFailed, true)
        assert.ok(result.reason.includes(cause))
        assert.deepEqual(h.ledger.messages(team), [])
        assert.deepEqual(h.deliveries, [])
        assert.equal(h.visible.length, 1)
        assert.equal(h.visible[0].target.groupOpenid, groupOpenid)
        assert.match(h.visible[0].text, /含文字和图片.*连同文字一起重发/)
        assert.ok(h.visible[0].text.includes(cause))
    }
})

test('QQ 群图片部分未送达，群内列出成员和原因，Bot 失败走已绑定的制作人账号', async t => {
    const { 'ses-gpt': _offline, ...online } = sessions
    const h = await startTeam(t, {}, {
        sessions: online,
        deliverResult: id => id === 'ses-gemini' ? { status: 'unavailable', reason: '会话暂不可用' } : { status: 'delivered' },
        sendProgramGroup: async ({ target }) => ({ status: target.platform === 'qq' ? 'failed' : 'sent' }),
    })
    const result = await h.admit('partial-image', '@全体 看图', images)
    assert.equal(result.status, 'accepted')
    assert.equal(h.ledger.message(team, result.seq).text, '@全体 看图')
    assert.deepEqual(h.deliveries.map(message => [message.to, message.images]), [
        ['ses-gemini', [{ attachment }]], ['ses-claude', [{ attachment }]],
    ])
    assert.equal(h.admissions.length, 1)
    assert.equal(h.visible.length, 2)
    const [bot, account] = h.visible
    assert.equal(bot.deliveryKey, account.deliveryKey)
    assert.deepEqual(account.target, { platform: 'qq-account', groupId: bindingTarget, sessionId: 'ses-claude' })
    assert.equal(account.fallback, true)
    assert.match(account.text, /哈基米（会话暂不可用）、GPT（未上线）.*上线或恢复后重发图片/)
    assert.doesNotMatch(account.text, /Claude/)
})

test('用户群消息触发的定稿自动代发，已 team_post 的轮只同步显式发言', async t => {
    const events = {}
    const h = await startTeam(t, {}, { events })
    const input = await h.admit('question', '讨论一下')
    const readReplies = []
    h.ctx.core.turnRoute = async (_sessionId, turn) => ({ turn, trigger: `input-${turn}` })
    h.ctx.core.replyOf = async (sessionId, turn, log) => {
        assert.equal(log, events[sessionId])
        readReplies.push(turn)
        return { kind: 'reply', text: `${sessionId} 的最终回复` }
    }
    const start = (member, turn) => {
        const sessionId = `ses-${member}`
        const delivered = h.delivered.get(`${sessionId}:team-${team}-${member}-${input.seq}`)
        events[sessionId] = [{ type: 'user/message', data: { id: `input-${turn}`, source: delivered.source } }]
        h.emit('session/event', { id: sessionId }, { type: 'turn/start', data: { turn } })
        return () => h.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    }

    const endClaude = start('claude', 1)
    endClaude()
    await until(() => h.visible.length === 1)
    const endGemini = start('gemini', 2)
    endGemini()
    await until(() => h.visible.length === 2)
    const endGpt = start('gpt', 3)
    h.as('ses-gpt')
    const posted = await h.call('team_post', { to: ['user'], replyTo: input.seq, text: '显式回复' })
    endGpt()
    endGpt()
    await until(() => h.visible.length === 3)
    const replies = h.ledger.messages(team).filter(message => message.from !== 'user')
    assert.deepEqual(replies.map(message => [message.from, message.to, message.replyTo, message.text]), [
        ['claude', ['user'], input.seq, 'ses-claude 的最终回复'],
        ['gemini', ['user'], input.seq, 'ses-gemini 的最终回复'],
        ['gpt', ['user'], input.seq, '显式回复'],
    ])
    assert.deepEqual(readReplies, [1, 2])
    assert.deepEqual(h.visible.map(message => message.target.platform), ['qq-account', 'qq', 'qq'])
    assert.match(h.visible[0].text, /【Claude → 用户 #/)
    assert.match(h.visible[1].text, /【哈基米 → 用户 #/)
    assert.match(h.visible[2].text, new RegExp(`【GPT → 用户 #${posted.seq}`))
})

test('桌面 Team 面板发言触发的定稿不自动入账或发送到 QQ 群', async t => {
    const events = {}
    const h = await startTeam(t, {}, { events })
    const sessionId = 'ses-claude'
    const response = await h.page('POST', 'post', { team, to: ['claude'], text: '请在桌面回复' })
    assert.equal(response.status, 200)
    const { seq } = response.body
    const input = h.ledger.message(team, seq)
    assert.equal(input.from, 'user')
    assert.equal(input.sourceKey?.startsWith('group-in:') ?? false, false)
    const delivered = h.delivered.get(`${sessionId}:team-${team}-claude-${seq}`)
    events[sessionId] = [{ type: 'user/message', data: { id: 'panel-input', source: delivered.source } }]
    h.ctx.core.turnRoute = async () => ({ turn: 1, trigger: 'panel-input' })
    h.ctx.core.replyOf = async () => ({ kind: 'reply', text: '桌面定稿' })
    await until(() => h.tables('group_sync').get(team)?.through === seq)

    h.emit('session/event', { id: sessionId }, { type: 'turn/start', data: { turn: 1 } })
    h.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await setImmediate()

    assert.deepEqual(h.ledger.messages(team), [input])
    assert.deepEqual(h.visible, [])
})

test('成员省略 replyTo 仍共享叫醒上限，用户回复照发且用户再发言重置', async t => {
    const h = await startTeam(t, { maxMemberWakesSinceUser: 2 })
    await h.admit('first', '@GPT 请开始')
    h.as('ses-gpt')
    const first = await h.call('team_post', { to: ['gemini'], text: '第一条互叫' })
    assert.equal(first.delivered.gemini, '叫醒了')
    h.as('ses-gemini')
    const second = await h.call('team_post', { to: ['claude', 'gpt'], text: '一轮只剩一个名额' })
    assert.equal(second.delivered.claude, '叫醒了')
    assert.match(second.delivered.gpt, /已达成员互叫上限（2 次）/)
    h.as('ses-claude')
    const stopped = await h.call('team_post', { to: ['gemini'], text: '超限仍同步' })
    assert.match(stopped.delivered.gemini, /已达成员互叫上限（2 次）/)
    const userReply = await h.call('team_post', { to: ['user'], text: '用户仍能收到' })
    assert.deepEqual(userReply.delivered, {})
    await until(() => h.visible.some(message => message.text.endsWith('用户仍能收到')))
    assert.ok(h.visible.some(message => message.text.endsWith('超限仍同步')))
    assert.equal(h.delivered.size, 3)
    await h.admit('reset', '@Claude 继续')
    const reset = await h.call('team_post', { to: ['gemini'], text: '重置后叫醒' })
    assert.equal(reset.delivered.gemini, '叫醒了')
    assert.equal(h.delivered.size, 5)
})
