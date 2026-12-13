import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { openArchive } from '../experience/archive.js'
import * as ExperienceModule from '../experience/index.js'
import { createUserMessage, makeHarness, waitFor } from './harness.mjs'

function appendInput(agent, text, source) {
    agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source }), { surfaceOp: 'append' })
    return `dsh:${agent.session.id}:${agent.session.snapshotEvents().at(-1).seq}`
}

test('规矩评审按序读完整经历和交接标记，合投元数据保留原串联', async t => {
    const h = await makeHarness(t)
    const hub = await h.createSession('main')
    const writer = await h.createSession('writer')
    const fiber = await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
    t.after(() => fiber.dispose())
    const experience = h.ctx.experience
    let started = false
    const markers = experience.registerSource({ id: 'development-fake-handoffs', label: '测试交接', pull: () => { started = true } })
    await waitFor(() => started, '经历库已追齐启动时的日志')

    const at = Date.now()
    const link = 'demo:3'
    const hubRef = appendInput(hub, '群原件也交到中枢', { kind: 'team-message', speaker: { kind: 'user' }, link, arrivedAt: at })
    const firstRef = appendInput(writer, '交接前的用户原话', { kind: 'user', speaker: { kind: 'user' }, arrivedAt: at })
    const markerRef = 'development-fake-handoffs:writer:1'
    markers.append([{ id: markerRef, thread: 'writer', at: at + 1, tie: 0, role: 'system', kind: '交接', text: '交接到新对话' }])
    const text = '群消息合投\n' + '未截断🙂'.repeat(9000)
    const groupRef = appendInput(writer, text, { kind: 'team-message', speaker: { kind: 'session', sessionId: 'main' }, link, teamSeqs: [1, 3], arrivedAt: at + 2 })
    const partyRef = appendInput(writer, '群友说的话', { kind: 'user', speaker: { kind: 'party', exit: 'qq', name: '测试群友' }, arrivedAt: at + 3 })

    await Promise.all(['main', 'writer'].map(experience.flush))

    const timeline = experience.timeline('writer').filter(row => row.at >= at)
    assert.deepEqual(timeline.map(row => row.ref), [firstRef, markerRef, groupRef, partyRef])
    assert.equal(timeline[1].kind, '交接')
    assert.equal(timeline[2].text, text)
    assert.deepEqual(timeline[2].teamSeqs, [1, 3])
    assert.equal(timeline[2].sourceKind, 'team-message')
    assert.deepEqual(timeline[2].speaker, { kind: 'session', sessionId: 'main' })
    assert.equal(timeline[2].role, 'peer')
    assert.equal(timeline[2].link, link)
    assert.deepEqual(timeline[3].speaker, { kind: 'party', exit: 'qq', name: '测试群友' })
    assert.deepEqual(experience.entry(groupRef), timeline[2])
    assert.equal(experience.entry(hubRef).link, link)
    assert.equal(experience.entry(hubRef).teamSeqs, undefined)
    assert.equal(experience.entry('missing'), undefined)

    const thread = await experience.thread({ ref: groupRef }, { kind: 'external', name: 'test', readOnly: true })
    assert.ok(thread.links.includes(link))
    assert.ok(thread.items.some(item => item.ref === hubRef))
})

test('规矩评审在启动延时内也能追齐活会话的当前输入', async t => {
    const h = await makeHarness(t)
    const writer = await h.createSession('writer')
    const fiber = await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 3600 })
    t.after(() => fiber.dispose())
    const experience = h.ctx.experience
    const ref = appendInput(writer, '启动时新到的用户输入', { kind: 'user', speaker: { kind: 'user' } })

    await experience.flush('writer')
    assert.equal(experience.entry(ref)?.text, '启动时新到的用户输入')
})

test('冻结的旧团队条目以末条账本链接查原件', async t => {
    const h = await makeHarness(t)
    const writer = await h.createSession('writer')
    const at = Date.now()
    const text = '【team demo 群消息】\n#5 user @code：\n历史群消息'
    const link = 'demo:5'
    const ref = appendInput(writer, text, { kind: 'team-message', speaker: { kind: 'user' }, link, arrivedAt: at })
    const tie = writer.session.snapshotEvents().at(-1).seq
    const file = join(h.root, 'experience.sqlite')
    const archive = openArchive(file)
    try {
        archive.write({ sessionId: 'writer', source: 'dsh', origin: 'dsh-events' }, [{
            id: ref, at, tie, role: 'user', kind: '用户', text, link,
        }])
    } finally { archive.close() }

    const fiber = await h.ctx.plugin(ExperienceModule, { archiveFile: file, pullSeconds: 0, startupDelaySeconds: 3600 })
    t.after(() => fiber.dispose())
    const experience = h.ctx.experience
    await experience.flush('writer')

    const old = experience.entry(ref)
    assert.equal(old.sourceKind, 'team-message')
    assert.equal(old.link, link)
    assert.equal(old.teamSeqs, undefined)
    assert.equal(old.speaker, undefined, '保留冻结条目，仍可由 link 取到单条账本原件')
})
