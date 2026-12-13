/**
 * `assistant_session_send`：会话之间互相转交的方向与权限（development_fake）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { linkOf, runSessionSend } from '../index.js'
import { createTools } from '../../framework/core/tools.js'
import { makeHarness } from '../../framework/test/harness.mjs'

const MAIN = 'session-main'
const PROJECT = 'session-yuanhang'
const TASK = 'session-task-abc'

/** 框架核心的替身：按键去重，记下放进各会话的话（真核心的 deliver 在 mind-framework 的测试里）。 */
function fakeCore() {
    const inboxes = new Map()
    const keys = new Set()
    return {
        sessions: { hub: () => MAIN },
        inboxOf: id => inboxes.get(id) ?? [],
        async deliver(sessionId, message) {
            if (keys.has(`${sessionId}\u0000${message.key}`)) return { status: 'duplicate' }
            keys.add(`${sessionId}\u0000${message.key}`)
            inboxes.set(sessionId, [...inboxes.get(sessionId) ?? [], message])
            return { status: 'delivered', messageId: `m-${keys.size}` }
        },
    }
}

function setup({ groups, workspaces, extraSessions = [] } = {}) {
    const core = fakeCore()
    const sessions = [
        { sessionId: MAIN, projections: { values: { title: '中枢' } } },
        { sessionId: PROJECT, projections: { values: { title: '远航·项目会话' } } },
        { sessionId: TASK, projections: { values: { title: '任务·润色' } } },
        ...extraSessions,
    ]
    const services = {
        sessionController: { list: async () => ({ items: sessions }) },
        workspaceRegistry: { archivedSessionIds: [], list: () => workspaces ?? [{ id: 'ws', title: '远航', sessionIds: [PROJECT, TASK] }] },
    }
    const ctx = { get: name => services[name] }
    const runtime = {
        exitSessions: () => [{ sessionId: MAIN, as: 'hub' }, { sessionId: PROJECT, as: 'group', label: '群「项目-远航」' }],
        listGroups: async () => ({ status: 'ok', groups: groups ?? [{ groupId: '777', name: '项目-远航', sessionId: PROJECT }] }),
    }
    const send = (caller, args, extra = {}) => runSessionSend(ctx, runtime, core, args, {
        agent: { session: { id: caller, header: {} }, ...extra },
        callId: `call-${Math.random()}`,
    })
    return { core, send, runtime, ctx }
}

test('项目会话、任务会话只能发给中枢：出处记成调用的会话，回复照常发到手机', async () => {
    const { core, send } = setup()
    assert.match(await send(PROJECT, { text: '第三章需要用户定结局方向' }), /已交给中枢.*照常发到用户手机/)
    const [message] = core.inboxOf(MAIN)
    assert.equal(message.text, '【项目会话转来：远航·项目会话】\n第三章需要用户定结局方向')
    assert.deepEqual(message.source, { kind: 'galatea-session', from: PROJECT })
    assert.deepEqual(message.speaker, { kind: 'session', sessionId: PROJECT })
    assert.equal(message.reply, undefined, '去向照来源登记的（中枢：发到手机）')
    assert.match(await send(TASK, { text: '做完了', to: '中枢' }), /已交给中枢/)
    assert.match(core.inboxOf(MAIN)[1].text, /^【项目会话转来：任务·润色】/)
    assert.match(await send(TASK, { text: 'x', to: PROJECT }), /只能发给中枢/)
    assert.match(await send(TASK, { text: 'x', reply: 'group' }), /只在中枢发给接群的会话时用/)
    assert.equal(core.inboxOf(PROJECT).length, 0)
})

test('值班只向中枢转交，开轮消息与附提醒都带值班抬头', async () => {
    const { core, send } = setup()
    const duty = 'session-assistant-duty'
    core.sessions.duty = () => duty
    const attachments = []
    core.attach = async (target, _key, text, { speaker }) => attachments.push({ target, text, speaker })
    const speaker = { kind: 'session', sessionId: duty }

    assert.match(await send(duty, { text: '备份完成' }), /已交给中枢/)
    assert.match(await send(duty, { text: '例行检查完成', to: 'hub', notice: true }), /已附给中枢/)
    for (const notice of [true, false]) {
        assert.match(await send(duty, { text: '汇报', to: PROJECT, notice }), /只能发给中枢/)
    }
    assert.deepEqual(core.inboxOf(MAIN).map(({ text, speaker }) => ({ text, speaker })), [{ text: '【值班转来】\n备份完成', speaker }])
    assert.deepEqual(attachments, [{ target: 'hub', text: '【值班转来】\n例行检查完成', speaker }])
    assert.equal(core.inboxOf(PROJECT).length, 0)
})

test('会话带图转交：先按宿主读权限检查，再按文件头识别并发送', async t => {
    const { core, send } = setup()
    const dir = await mkdtemp(join(tmpdir(), 'session-send-images-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const pixel = { create: { width: 1, height: 1, channels: 3, background: 'black' } }
    const [png, jpeg] = await Promise.all([sharp(pixel).png().toBuffer(), sharp(pixel).jpeg().toBuffer()])
    const paths = [join(dir, 'png-object'), join(dir, 'jpeg-object')]
    await Promise.all([writeFile(paths[0], png), writeFile(paths[1], jpeg)])
    const calls = []
    core.sessions.cwdOf = () => dir
    core.hooks = { async run(event, input) { calls.push({ event, ...input }); return {} } }

    assert.match(await send(PROJECT, { text: '看截图', images: paths }), /^已交给中枢/)
    assert.deepEqual(calls, paths.map(target => ({
        event: 'toolBefore', sessionId: PROJECT, executor: 'host',
        tool: { kind: 'read', name: 'read_file', target }, cwd: dir,
    })))
    assert.deepEqual(core.inboxOf(MAIN)[0].images, [
        { mediaType: 'image/png', data: png.toString('base64') },
        { mediaType: 'image/jpeg', data: jpeg.toString('base64') },
    ])

    core.deliver = async () => ({ status: 'unavailable', cause: 'image-admission', reason: '图片损坏' })
    assert.match(await send(PROJECT, { text: '看截图', images: paths }), /^没有发出：.*图片损坏/)
})

test('会话转交拒绝 notice 带图、相对路径、读禁令、缺失文件与非图片文件', async t => {
    const { core, send } = setup()
    const dir = await mkdtemp(join(tmpdir(), 'session-send-invalid-images-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const missing = join(dir, 'missing.png')
    const notImage = join(dir, 'fake.png')
    await writeFile(notImage, '这个文件只有文字')
    core.sessions.cwdOf = () => undefined
    const calls = []
    core.hooks = { async run(event, input) { calls.push({ event, ...input }); return { deny: '会话收窄策略' } } }
    for (const caller of [MAIN, PROJECT]) {
        assert.equal(await send(caller, { text: '看截图', notice: true, images: [missing] }), '没有发出：notice 模式只支持纯文字，不能附带图片。')
    }
    assert.match(await send(PROJECT, { text: '看截图', images: ['relative.png'] }), /^没有发出：图片路径必须是本机绝对路径/)
    assert.equal(calls.length, 0)
    assert.match(await send(PROJECT, { text: '看截图', images: [missing] }), /^没有发出：没有权限读取该图片.*会话收窄策略/)
    assert.equal(calls[0].cwd, '')
    core.hooks.run = async () => ({})
    assert.match(await send(PROJECT, { text: '看截图', images: [missing] }), /^没有发出：.*ENOENT/)
    assert.match(await send(PROJECT, { text: '看截图', images: [dir] }), /^没有发出：图片路径不是常规文件/)
    assert.match(await send(PROJECT, { text: '看截图', images: [notImage] }), /^没有发出：不是 PNG、JPEG、WebP 或 GIF 图片/)
    assert.equal(core.inboxOf(MAIN).length, 0)
})

test('中枢发给接群的会话：默认回复留在对方会话、正文写明；reply: "group" 时去向是 {to:"exit"}，回复发到群里', async () => {
    const { core, send } = setup()
    assert.match(await send(MAIN, { text: '按新大纲改第三章', to: '远航' }), /已交给「远航·项目会话」.*留在它自己的会话里，不会转回给你/)
    const [stays] = core.inboxOf(PROJECT)
    assert.equal(stays.text, '【中枢转来】（这一轮的回复留在这个会话里，不发到群里，也不会转回给中枢；要让中枢知道，用 assistant_session_send 发给中枢。）\n按新大纲改第三章')
    assert.equal(stays.reply, undefined)
    assert.match(await send(MAIN, { text: '在群里说一声初稿好了', to: '777', reply: 'group' }), /会发到它接的群里/)
    const toGroup = core.inboxOf(PROJECT)[1]
    assert.deepEqual(toGroup.reply, { to: 'exit' })
    assert.match(toGroup.text, /^【中枢转来】（这一轮的回复会发到你接的群里。）/)
    assert.match(await send(MAIN, { text: 'x', to: TASK, reply: 'group' }), /没有接群/)
    assert.match(await send(MAIN, { text: 'x', to: '远航', reply: 'qq' }), /reply 只能是 "group"/)
})

test('中枢发给没接群的会话：正文开头写明回复留在对方会话、不回中枢，要让中枢知道得自己发', async () => {
    const { core, send } = setup()
    assert.match(await send(MAIN, { text: '查一下昨晚的备份', to: TASK }), /已交给「任务·润色」.*留在它自己的会话里，不会转回给你/)
    const [message] = core.inboxOf(TASK)
    assert.equal(message.text, '【中枢转来】（这一轮的回复留在这个会话里，不会转回给中枢；要让中枢知道，用 assistant_session_send 发给中枢。）\n查一下昨晚的备份')
    assert.equal(message.reply, undefined)
})

test('中枢按项目名、会话标题、会话 id 或群找目标；不填、找不到、发给自己都不发', async () => {
    const { core, send } = setup()
    for (const to of ['远航', '远航·项目会话', PROJECT, '777', '项目-远航']) assert.match(await send(MAIN, { text: `去看 ${to}`, to }), /已交给「远航·项目会话」/)
    assert.equal(core.inboxOf(PROJECT).length, 5)
    assert.match(await send(MAIN, { text: 'x' }), /要写明发给谁/)
    assert.match(await send(MAIN, { text: 'x', to: '不存在的项目' }), /找不到「不存在的项目」/)
    assert.match(await send(MAIN, { text: 'x', to: MAIN }), /不能发给自己/)
})

test('子代理不能发；同一次工具调用重试不重复', async () => {
    const { core, ctx, runtime } = setup()
    const tools = createTools({ roleOf: id => id === MAIN ? 'hub' : 'worker', headerOf: () => ({}), externalOf: () => undefined })
    let registered
    tools.register({ register(definition) { registered = definition; return () => {} } }, {
        name: 'assistant_session_send',
        execute: (args, exec) => runSessionSend(ctx, runtime, core, args, exec),
    }, { effect: 'write' })
    await assert.rejects(registered.execute({ text: 'x' }, { agent: { session: { id: 'sample-sub', header: { origin: 'subagent', parentSession: PROJECT } } } }), { message: '子代理不能调这个写工具（assistant_session_send），请让主会话自己做。' })
    assert.equal(core.inboxOf(MAIN).length, 0, '核心拒绝，没有投递副作用')
    const exec = { agent: { session: { id: PROJECT, header: {} } }, callId: 'call-same' }
    await runSessionSend(ctx, runtime, core, { text: '一次' }, exec)
    assert.match(await runSessionSend(ctx, runtime, core, { text: '一次' }, exec), /之前已经交给中枢了/)
    assert.equal(core.inboxOf(MAIN).length, 1)
    assert.match(await runSessionSend(ctx, null, core, { text: 'x' }, exec), /渠道还没就绪/)
})

test('成员知会：同一 callId 的重试只留一条，不同 callId 各留一条，中枢不开轮', async (t) => {
    const h = await makeHarness(t)
    const core = h.ctx.core
    await h.createSession(MAIN)
    await core.sessions.setHub(MAIN, { by: { kind: 'program', plugin: 'test' } })
    const { ctx, runtime } = setup()
    const args = { text: 'development_fake 已完成', notice: true }
    for (const callId of ['call-same', 'call-same', 'call-next']) {
        assert.match(await runSessionSend(ctx, runtime, core, args, { agent: { session: { id: PROJECT, header: {} } }, callId }), /已附给中枢/)
    }
    const notices = core.attachments(MAIN)
    assert.deepEqual(notices.map(item => item.text), Array(2).fill('development_fake 已完成'))
    assert.deepEqual(notices.map(item => item.speaker), Array(2).fill({ kind: 'session', sessionId: PROJECT }))
    assert.ok(notices.every(item => core.pending('hub', item.key)))
    assert.deepEqual(await h.turnEnds(MAIN), [])
    assert.equal(h.adapter.requests.length, 0)
})

test('中枢发给成员时，带 notice 照常投递', async () => {
    const { core, send } = setup()
    assert.match(await send(MAIN, { text: 'development_fake 继续处理', to: PROJECT, notice: true }), /已交给「远航·项目会话」/)
    assert.match(core.inboxOf(PROJECT)[0].text, /^【中枢转来】/)
})

test('目标不猜：解绑过或会话已不在的群不算；同名的群、同名的项目不止一个时列出来让中枢用号码或 id（Codex 复核）', async () => {
    const OTHER = 'session-other'
    const unbound = setup({ groups: [{ groupId: '777', name: '项目-远航', sessionId: PROJECT, unbound: true, gone: null }] })
    assert.match(await unbound.send(MAIN, { text: 'x', to: '777' }), /找不到「777」/)
    const gone = setup({ groups: [{ groupId: '777', name: '项目-远航', sessionId: PROJECT, unbound: false, gone: 'archived' }] })
    assert.match(await gone.send(MAIN, { text: 'x', to: '项目-远航' }), /找不到/)
    const twins = setup({ groups: [
        { groupId: '777', name: '同名群', sessionId: PROJECT, unbound: false, gone: null },
        { groupId: '888', name: '同名群', sessionId: TASK, unbound: false, gone: null },
    ] })
    assert.match(await twins.send(MAIN, { text: 'x', to: '同名群' }), /有几个群都叫「同名群」.*777.*888/)
    assert.equal(twins.core.inboxOf(PROJECT).length, 0)
    const projects = setup({
        extraSessions: [{ sessionId: OTHER, projections: { values: { title: '远航·项目会话' } } }],
        workspaces: [{ id: 'ws1', title: '远航', sessionIds: [PROJECT] }, { id: 'ws2', title: '远航', sessionIds: [OTHER] }],
    })
    assert.match(await projects.send(MAIN, { text: 'x', to: '远航' }), /有几个会话都叫「远航」/)
})

test('关联编号：交出去的话带着编号，结果末尾写出同一个；同一次调用重试时编号不变', async () => {
    const { core } = setup()
    const exec = { agent: { session: { id: PROJECT, header: {} } }, callId: 'call-fixed' }
    const services = { sessionController: { list: async () => ({ items: [{ sessionId: MAIN, projections: { values: { title: '中枢' } } }, { sessionId: PROJECT, projections: { values: { title: '远航·项目会话' } } }] }) }, workspaceRegistry: { archivedSessionIds: [], list: () => [] } }
    const ctx = { get: name => services[name] }
    const runtime = { exitSessions: () => [], listGroups: async () => ({ status: 'ok', groups: [] }) }
    const first = await runSessionSend(ctx, runtime, core, { text: '要你定的事' }, exec)
    const [message] = core.inboxOf(MAIN)
    assert.match(message.link, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.ok(first.endsWith(`（编号 ${message.link}）`))
    const again = await runSessionSend(ctx, runtime, core, { text: '要你定的事' }, exec)
    assert.match(again, /之前已经交给中枢了/)
    assert.ok(again.endsWith(`（编号 ${message.link}）`), '重试时编号不变')
    assert.equal(linkOf('session-a-call-1'), linkOf('session-a-call-1'))
    assert.notEqual(linkOf('session-a-call-1'), linkOf('session-a-call-2'))
})
