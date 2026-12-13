import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import SessionTitleService from '@deepseek-ai/dsh-session-title'

import { createUserMessage, makeHarness, SessionId, waitFor } from './harness.mjs'
import { sessionsDomainSpec } from '../core/sessions.js'

const DUTY = 'session-assistant-duty'
const HUB = 'development-fake-hub'
const BY = { kind: 'program', plugin: 'test' }
const FALLBACK = '（当前未设值班会话，自动转交中枢）\n'

function deliver(h, target, key, wake = 'now') {
    return h.ctx.core.deliver(target, { key, text: key, wake, source: { kind: 'test' }, speaker: BY })
}

test('development_fake 并发首次投递只建一次值班会话，沿用冷中枢的工作目录', async t => {
    const h = await makeHarness(t, { controller: true, coreConfig: { duty: { enabled: true } } })
    const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
    t.after(() => titles.dispose())
    const cwd = join(h.workDirectory, 'hub')
    await mkdir(cwd)
    await h.createSession(HUB, { release: true, cwd })
    const { core, sessionController } = h.ctx
    await core.sessions.setHub(HUB, { by: BY })
    const create = t.mock.method(sessionController, 'create')
    assert.equal(core.sessions.duty(), null)
    assert.equal(h.ctx.agents.get(SessionId(DUTY)), undefined)
    assert.equal(h.ctx.agents.get(SessionId(HUB)), undefined)

    const results = await Promise.all([deliver(h, 'duty', 'first'), deliver(h, 'duty', 'second')])
    for (const result of results) assert.equal(result.status, 'delivered', result.reason)
    assert.equal(create.mock.callCount(), 1)
    assert.equal(core.sessions.duty(), DUTY)
    assert.equal(h.ctx.agents.get(SessionId(DUTY)).session.header.cwd, cwd)
    await waitFor(async () => (await h.inputMessages(DUTY)).length === 2, '两条投递均进入值班会话')
    assert.deepEqual((await h.inputMessages(DUTY)).map(input => input.source.deliveryKey), ['first', 'second'])
    assert.ok((await h.events(DUTY)).some(event => event.type === 'session/title' && event.data.title === '值班'))
    assert.deepEqual(await h.inputMessages(HUB), [])
    assert.equal(await core.ensureDuty(), DUTY)
    assert.equal(create.mock.callCount(), 1)
})

test('development_fake 固定会话已存在时复用，选模完成前不登记值班角色', async t => {
    const h = await makeHarness(t, {
        controller: true,
        coreConfig: { duty: { enabled: true, provider: 'test-provider', model: 'test-model' } },
    })
    const hub = await h.createSession(HUB)
    const duty = await h.createSession(DUTY)
    const { core, sessionController } = h.ctx
    await core.sessions.setHub(HUB, { by: BY })
    t.mock.method(sessionController, 'create', () => assert.fail('固定会话已存在'))
    const error = new Error('选模失败')
    const select = t.mock.method(duty.model, 'select', () => { throw error })
    await assert.rejects(core.ensureDuty(), error)
    assert.equal((await deliver(h, 'duty', 'failed-selection', 'none')).status, 'delivered')
    assert.equal(hub.inbox.nextStep[0].content[0].text, FALLBACK + 'failed-selection')
    assert.equal(core.sessions.duty(), null)

    select.mock.restore()
    assert.equal(await core.ensureDuty(), DUTY)
    assert.deepEqual(duty.model.current(), { provider: 'test-provider', model: 'test-model' })
    assert.equal(core.sessions.roleOf(DUTY), 'duty')
    await h.unmountCore()
    await h.mountCore()
    assert.equal(await h.ctx.core.ensureDuty(), DUTY)
})

test('development_fake 值班角色串行切换，软关闭后保留登记并收回角色', async t => {
    const h = await makeHarness(t, { coreConfig: { duty: { enabled: true } } })
    const { sessions } = h.ctx.core
    const changed = []
    sessions.on('changed', event => changed.push(event))
    assert.throws(() => sessions.assign(DUTY, 'duty', { by: BY }), /setDuty/)
    await Promise.all([sessions.setDuty('former-duty', { by: BY }), sessions.setDuty(DUTY, { by: BY })])
    assert.deepEqual(sessions.withRole('duty'), [DUTY])
    assert.equal(sessions.roleOf('former-duty'), null)
    assert.equal(sessions.roleOf(DUTY), 'duty')
    const changes = h.ctx.storageDomain.get(sessionsDomainSpec.name).table('role_changes')
    assert.equal(changed.length, 3)
    assert.ok([...changes.entries()].some(([, row]) => row.sessionId === 'former-duty' && row.from === 'duty' && row.to === null))

    await h.unmountCore()
    h.coreConfig.duty.enabled = false
    await h.mountCore()
    assert.equal(h.ctx.core.dutyEnabled, false)
    assert.equal(await h.ctx.core.ensureDuty(), null)
    assert.equal(h.ctx.core.sessions.duty(), null)
    assert.equal(h.ctx.core.sessions.roleOf(DUTY), null)
    assert.equal(h.ctx.core.sessions.isStoredDuty(DUTY), true)
})

test('development_fake /hub 拒绝已登记的值班会话，启用和软关闭期间均保留中枢', async t => {
    const h = await makeHarness(t, { core: false, coreConfig: { duty: { enabled: true } } })
    let command
    const commands = await h.ctx.plugin({
        name: 'development-fake-commands',
        apply(ctx) {
            ctx.provide('commands', {
                register(definition) {
                    command = definition
                    return () => { command = undefined }
                },
            })
        },
    })
    t.after(() => commands.dispose())
    const duty = await h.createSession(DUTY)
    await h.mountCore()
    await h.ctx.core.sessions.setHub(HUB, { by: BY })
    await h.ctx.core.sessions.setDuty(DUTY, { by: BY })
    for (const enabled of [true, false]) {
        assert.equal(h.ctx.core.dutyEnabled, enabled)
        assert.equal(command.name, 'hub')
        const result = await command.handler({ rawInput: '', agent: duty })
        assert.equal(result.kind, 'error')
        assert.match(result.text, /值班/)
        assert.equal(h.ctx.core.sessions.hub(), HUB)
        if (enabled) {
            await h.unmountCore()
            h.coreConfig.duty.enabled = false
            await h.mountCore()
        }
    }
})

test('development_fake 排空结束后逻辑目标仍交值班，无中枢时降级返回不可用', async t => {
    const h = await makeHarness(t, { coreConfig: { duty: { enabled: true } } })
    assert.equal((await deliver(h, 'duty', 'no-recipient')).status, 'unavailable')
    const duty = await h.createSession(DUTY)
    await h.ctx.core.sessions.setDuty(DUTY, { by: BY })
    await h.ctx.core.drain.begin({ by: 'test', maxMs: 60_000 })
    assert.equal((await deliver(h, 'duty', 'held-for-duty', 'none')).status, 'held')
    await h.ctx.core.drain.end()
    assert.deepEqual(duty.inbox.nextStep.map(message => message.content[0].text), ['held-for-duty'])
})

test('development_fake 已登记的值班会话无法打开时，同键投递只转交中枢一次', async t => {
    const h = await makeHarness(t, { controller: true, coreConfig: { duty: { enabled: true } } })
    const hub = await h.createSession(HUB)
    await h.createSession(DUTY, { release: true })
    const { core, sessionController } = h.ctx
    await core.sessions.setHub(HUB, { by: BY })
    await core.sessions.setDuty(DUTY, { by: BY })
    const resolve = t.mock.method(sessionController, 'resolveAgent', () => { throw new Error('宿主打不开值班会话') })

    assert.equal((await deliver(h, 'duty', 'host-unavailable', 'none')).status, 'delivered')
    assert.equal((await deliver(h, 'duty', 'host-unavailable', 'none')).status, 'duplicate')
    assert.equal(resolve.mock.callCount(), 2)
    assert.deepEqual(hub.inbox.nextStep.map(message => [message.source.deliveryKey, message.content[0].text]), [
        ['host-unavailable', FALLBACK + 'host-unavailable'],
    ])
})

test('development_fake 值班暂存与已入箱消息在软关闭重启后由中枢按序接收一次', async t => {
    const h = await makeHarness(t, { coreConfig: { duty: { enabled: true } } })
    const hub = await h.createSession(HUB)
    const duty = await h.createSession(DUTY)
    await h.ctx.core.sessions.setHub(HUB, { by: BY })
    await h.ctx.core.sessions.setDuty(DUTY, { by: BY })
    assert.equal((await deliver(h, 'duty', 'already-in-inbox', 'none')).status, 'delivered')
    assert.equal((await h.ctx.core.drain.begin({ by: 'test', maxMs: 60_000 })).moved, 1)
    assert.equal((await deliver(h, 'duty', 'held-during-drain', 'none')).status, 'held')
    assert.equal(duty.inbox.nextStep.length, 0)

    await h.unmountCore()
    h.coreConfig.duty.enabled = false
    await h.mountCore()
    await waitFor(() => !h.ctx.core.drain.active, '启动补交完成')
    assert.equal((await deliver(h, DUTY, 'direct-wait-result', 'none')).status, 'delivered')
    assert.deepEqual(hub.inbox.nextStep.map(message => message.content[0].text), [
        FALLBACK + 'already-in-inbox',
        FALLBACK + 'held-during-drain',
        FALLBACK + 'direct-wait-result',
    ])
    assert.equal(duty.inbox.nextStep.length, 0)
    assert.equal(h.ctx.core.drain.status().held, 0)
})

test('development_fake 值班知会不开轮，值班及软关闭后的中枢各自签收对应知会', async t => {
    const h = await makeHarness(t, { coreConfig: { duty: { enabled: true } } })
    const hub = await h.createSession(HUB)
    await h.ctx.core.sessions.setHub(HUB, { by: BY })
    await h.ctx.core.attach('duty', 'first', 'first duty notice', { speaker: BY })
    assert.equal(h.ctx.core.sessions.duty(), null)
    assert.equal(h.ctx.agents.get(SessionId(DUTY)), undefined)
    assert.deepEqual(await h.turnEnds(HUB), [])
    assert.equal(h.ctx.core.dutyEnabled, true)
    assert.deepEqual(h.ctx.core.attachments(HUB), [])
    hub.followup(createUserMessage({ content: [{ type: 'text', text: '中枢先开一轮' }] }))
    await waitFor(async () => (await h.turnEnds(HUB)).length === 1, '中枢先跑完一轮')
    assert.equal(h.ctx.core.pending('duty', 'first'), true)
    assert.equal(h.ctx.core.sessions.duty(), null)

    const duty = await h.createSession(DUTY)
    await h.ctx.core.sessions.setDuty(DUTY, { by: BY })
    assert.deepEqual(h.ctx.core.attachments(HUB), [])
    assert.deepEqual(await h.turnEnds(DUTY), [])
    duty.followup(createUserMessage({ content: [{ type: 'text', text: '打开值班回合' }] }))
    await waitFor(() => !h.ctx.core.pending('duty', 'first'), '值班签收第一条知会')
    assert.ok((await h.userMessages(DUTY)).some(message => message.content[0]?.text?.includes('first duty notice')))

    await h.ctx.core.attach('duty', 'second', 'second duty notice', { speaker: BY })
    await h.unmountCore()
    h.coreConfig.duty.enabled = false
    await h.mountCore()
    assert.deepEqual(h.ctx.core.attachments(DUTY), [])
    assert.equal((await h.turnEnds(HUB)).length, 1)
    assert.deepEqual(h.ctx.core.attachments(HUB).map(item => item.text), ['second duty notice'])
    hub.followup(createUserMessage({ content: [{ type: 'text', text: '打开中枢回合' }] }))
    await waitFor(() => !h.ctx.core.pending('duty', 'second'), '中枢签收第二条知会')
    const input = (await h.userMessages(HUB)).flatMap(message => message.content).map(block => block.text).join('\n')
    assert.match(input, /second duty notice/)
    assert.doesNotMatch(input, /first duty notice/)
})
