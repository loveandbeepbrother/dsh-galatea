/**
 * core.deliver 交给不在内存里的会话：经上游公开的 sessionController.resolveAgent 恢复。
 * 装的是上游真实的会话控制器，恢复走它自己的那条路（读日志、按 preset 组装、agents.resume）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttachmentError } from '@deepseek-ai/dsh-attachment'

import { SessionId, makeHarness, waitFor } from './harness.mjs'
import { createRoutes } from '../core/routes.js'
import { turnsDomainSpec } from '../core/attach.js'
import { createDeliver, undeliver } from '../core/deliver.js'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })

test('保留原 ID 只放过旧入箱日志，当前箱内、已消费和本次补交键仍查重', async () => {
    const original = { id: 'job-notice', source: { kind: 'tool-jobs' } }
    const message = {
        id: original.id, key: 'drain-unkeyed:job-notice', text: '作业输出', source: original.source, speaker: BY, wake: 'none',
    }
    const inserted = message => ({ type: 'agent/inbox/spliced', data: { inserted: [message] } })
    const oldSplice = inserted(original)
    const sameKey = { id: 'different-id', source: { ...original.source, deliveryKey: message.key } }
    const consumed = data => ({ type: 'user/message', data })
    const nextStep = []
    const agent = { session: {}, inbox: { nextStep }, inject: input => nextStep.push(input) }
    let events = [oldSplice]
    const deliver = createDeliver({
        hub: () => null, readEvents: async () => events, resolveAgent: async () => agent, flush: async () => true, report: assert.fail,
    })
    const replay = () => deliver('session', message, undefined, { preserveId: true, exactTarget: true })

    assert.equal((await deliver('session', message)).status, 'duplicate')
    assert.deepEqual(await replay(), { status: 'delivered', messageId: original.id })
    assert.deepEqual(nextStep.map(input => input.id), [original.id])
    assert.equal((await replay()).status, 'duplicate')
    nextStep.pop()
    for (const event of [consumed(original), inserted(sameKey), consumed(sameKey)]) {
        events = [oldSplice, event]
        assert.equal((await replay()).status, 'duplicate')
    }
    assert.equal(nextStep.length, 0)
})

test('development_fake 图片准入先于排空，混合顺序不变，补交已存图片不重复准入', async () => {
    const first = { mediaType: 'image/png', data: 'AAAA' }
    const last = { mediaType: 'image/jpeg', data: 'BBBB' }
    const ref = attachmentId => ({ attachmentId })
    const attachments = [ref('first'), ref('stored'), ref('last')]
    const admitted = []
    const inputs = []
    const held = []
    let draining = true
    const agent = { session: {}, followup: message => inputs.push(message) }
    const deliver = createDeliver({
        hub: () => null, readEvents: async () => [], resolveAgent: async () => agent, flush: async () => true,
        report: assert.fail,
        admitImages: async content => {
            admitted.push(content)
            return [attachments[0], attachments[2]].map(attachment => ({ type: 'image', attachment }))
        },
        draining: () => draining,
        hold: async (to, message) => { held.push({ to, message }); return { status: 'held' } },
    })
    const message = { key: 'image-input', text: '截图', source: { kind: 'test' }, speaker: BY, images: [first, { attachment: attachments[1] }, last] }
    assert.equal((await deliver('session', message)).status, 'held')
    assert.deepEqual(admitted, [[{ type: 'image', ...first }, { type: 'image', ...last }]])
    const [row] = held
    assert.equal(row.to, 'session')
    assert.deepEqual(row.message.images, attachments.map(attachment => ({ attachment })))

    draining = false
    assert.equal((await deliver(row.to, row.message, undefined, {})).status, 'delivered')
    assert.deepEqual(inputs[0].content, [{ type: 'text', text: '截图' }, ...attachments.map(attachment => ({ type: 'image', attachment }))])
    const moved = undeliver(inputs[0], 'next-turn')
    assert.deepEqual(moved.images, row.message.images)
    const legacy = undeliver({ ...inputs[0], content: [...inputs[0].content, { type: 'image', ...first }] }, 'next-turn')
    assert.deepEqual(legacy.images, [...moved.images, first])
    assert.equal(admitted.length, 1)
})

test('development_fake 图片准入异常或附件服务不可用，排空时立即拒收并上报', async () => {
    for (const [admitImages, pattern] of [
        [undefined, /附件服务不可用/],
        [() => undefined, /附件服务不可用/],
        [async () => { throw new AttachmentError('图片损坏', 'INVALID_IMAGE') }, /图片准入失败.*图片损坏/],
    ]) {
        const reports = []
        const deliver = createDeliver({
            hub: () => null,
            report: (kind, entry) => reports.push({ kind, ...entry }),
            admitImages,
            draining: () => assert.fail('坏图不能检查排空或进入暂存'),
            hold: () => assert.fail('坏图不能进入暂存'),
            readEvents: () => assert.fail('坏图不能进入会话投递'),
        })
        const result = await deliver('session', {
            key: 'bad-image', text: '截图', source: { kind: 'test' }, speaker: BY,
            images: [{ mediaType: 'image/png', data: 'AAAA' }],
        })
        assert.deepEqual(result, { status: 'unavailable', cause: 'image-admission', reason: result.reason })
        assert.match(result.reason, pattern)
        assert.deepEqual(reports.map(({ kind, text }) => ({ kind, text })), [{ kind: 'core/deliver-image-failed', text: result.reason }])
    }
})

test('会话不在内存里：deliver 经 sessionController.resolveAgent 恢复它，再放进去、叫醒开一轮', async (t) => {
    const h = await makeHarness(t, { controller: true })
    await h.createSession('cold', { release: true })
    const result = await h.ctx.core.deliver('cold', { key: 'k-cold', text: '给冷会话', source: { kind: 'assistant-session' }, speaker: BY })
    assert.equal(result.status, 'delivered', result.reason)
    assert.notEqual(h.ctx.agents.get(SessionId('cold')), undefined, '会话被恢复到内存里')
    await waitFor(async () => (await h.turnEnds('cold')).length === 1, '恢复后这一轮跑完')
    const [message] = await h.userMessages('cold')
    assert.equal(message.source.deliveryKey, 'k-cold')
})

test('会话根本不存在：sessionController 交回 not-found，deliver 返回不可用并写明原因', async (t) => {
    const h = await makeHarness(t, { controller: true })
    const result = await h.ctx.core.deliver('never-created', { key: 'k', text: 't', source: { kind: 'x' }, speaker: BY })
    assert.equal(result.status, 'unavailable')
    assert.match(result.reason, /never-created/)
    assert.match(result.reason, /session\/not-found/)
})

for (const identity of ['same', 'different', 'omitted']) test(`development_fake 投递运行身份合同：${identity}`, async t => {
    const h = await makeHarness(t, { controller: true })
    const agent = await h.createSession('development_fake-identity')
    const options = identity === 'omitted' ? undefined : { expectedAgent: identity === 'same' ? agent : { id: agent.id } }
    const result = await h.ctx.core.deliver(String(agent.id), {
        key: 'development_fake-identity', text: 'development_fake 绑定运行', source: { kind: 'note' }, speaker: BY, wake: 'next-turn',
    }, options)
    if (identity === 'different') {
        assert.equal(result.status, 'unavailable')
        assert.match(result.reason, /预期的运行.*不在/)
        assert.equal(agent.inbox.nextTurn.length, 0, '身份不同不能入箱')
        assert.equal((await h.events(String(agent.id))).some(event => event.type === 'agent/inbox/spliced'), false)
    } else {
        assert.equal(result.status, 'delivered', result.reason)
        assert.equal(agent.inbox.nextTurn.length, 1)
        assert.equal(agent.inbox.nextTurn[0].source.deliveryKey, 'development_fake-identity')
    }
})

test('development_fake 投递运行身份合同：校验和入箱在同一同步步骤，绑定运行不经过异步恢复', async () => {
    const calls = []
    const expected = { session: {}, followup: message => { assert.equal(current, expected, '核对身份后入箱前没有异步间隙'); calls.push(message) } }
    let current = expected
    let resolves = 0
    const deliver = createDeliver({
        hub: () => null, readEvents: async () => [],
        currentAgent: () => { queueMicrotask(() => { current = undefined }); return current },
        resolveAgent: async () => { resolves++; return expected },
        flush: async () => true, report() {},
    })
    const result = await deliver('development_fake-sync', { key: 'sync', text: 'development_fake 同步入箱', source: { kind: 'note' }, speaker: BY }, { expectedAgent: expected })
    assert.equal(result.status, 'delivered')
    assert.equal(resolves, 0, '绑定运行不重新异步解析实例')
    assert.equal(calls.length, 1)
    assert.equal(current, undefined, '测试确实排入了身份失效微任务')
    assert.equal(calls[0].source.expectedAgent, undefined, '运行身份不写进消息')
})

test('development_fake 投递运行身份合同：预期运行已卸载不冷恢复，排空也不挪存运行身份', async () => {
    let resolves = 0
    let holds = 0
    let draining = false
    const expected = { session: {}, followup() {} }
    const deliver = createDeliver({
        hub: () => null, readEvents: async () => [], currentAgent: () => undefined,
        resolveAgent: async () => { resolves++; return expected }, flush: async () => true, report() {},
        draining: () => draining, hold: async () => { holds++; return { status: 'held' } },
    })
    const message = { key: 'missing', text: 'development_fake 不恢复替代实例', source: { kind: 'note' }, speaker: BY }
    const missing = await deliver('development_fake-missing', message, { expectedAgent: expected })
    assert.equal(missing.status, 'unavailable')
    assert.match(missing.reason, /预期的运行.*不在/)
    assert.equal(resolves, 0)
    draining = true
    const held = await deliver('development_fake-missing', message, { expectedAgent: expected })
    assert.equal(held.status, 'unavailable')
    assert.match(held.reason, /排空/)
    assert.equal(holds, 0, '不能在持久重交时丢失进程内身份声明')
    assert.equal((await deliver('development_fake-missing', message)).status, 'held', '未声明身份的原排空合同不变')
    assert.equal(holds, 1)
})

test('development_fake 投递在读日志期间被取消：同一 Agent 仍在也不再入箱或叫醒', async () => {
    const entered = Promise.withResolvers()
    const history = Promise.withResolvers()
    const controller = new AbortController()
    const inputs = []
    const agent = { session: {}, followup: input => inputs.push(input) }
    const deliver = createDeliver({
        hub: () => null, readEvents: () => { entered.resolve(); return history.promise },
        currentAgent: () => agent, flush: async () => true, report() {},
    })
    const result = deliver('development_fake-canceled', { key: 'canceled', text: 'development_fake 迟到样本', source: { kind: 'note' }, speaker: BY },
        { expectedAgent: agent, signal: controller.signal })
    await entered.promise
    controller.abort()
    history.resolve([])
    assert.deepEqual(await result, { status: 'unavailable', reason: '投递在入箱前已取消' })
    assert.deepEqual(inputs, [])
})

test('development_fake 首步保存回复去向，重启后可查四种声明并冷恢复会话', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mind-framework-record-'))
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
    const firstCleanups = []
    const before = await makeHarness({ after: cleanup => firstCleanups.push(cleanup) }, { root, controller: true })
    await before.createSession('routed', { release: true })
    const exit = await before.pluginContext('development_fake-exit')
    exit.core.exits.register({ id: 'test', sessions: () => [{ sessionId: 'routed', as: 'hub' }] })
    const expected = []
    for (const route of [{ to: 'origin' }, { to: 'exit' }, { to: 'none' }, { onBehalfOfUser: true }]) {
        const count = expected.length + 1
        let seen
        before.adapter.scripts.push(async function* () {
            const turn = (await before.events('routed')).findLast(event => event.type === 'turn/start').data.turn
            seen = await before.ctx.core.turnRoute('routed', turn)
            yield { type: 'finish', reason: { kind: 'stop' } }
        })
        const result = await before.ctx.core.deliver('routed', { key: `k${count}`, text: `第 ${count} 条`, source: { kind: 'note' }, speaker: BY, reply: route })
        assert.equal(result.status, 'delivered', result.reason)
        await waitFor(async () => (await before.turnEnds('routed')).length === count, '这一轮跑完')
        const turn = (await before.turnEnds('routed')).at(-1).data.turn
        expected.push({ turn, trigger: result.messageId, route })
        assert.deepEqual(seen, expected.at(-1), '模型首步开始时已能查询去向')
    }
    assert.equal(await before.ctx.sessions.flush(before.ctx.agents.get(SessionId('routed')).session), true)
    for (const cleanup of firstCleanups) await cleanup()

    const h = await makeHarness(t, { root, controller: true })
    for (const row of expected) assert.deepEqual(await h.ctx.core.turnRoute('routed', row.turn), row)
    const again = await h.ctx.core.deliver('routed', { key: 'after-restart', text: '重启后再来一条', source: { kind: 'note' }, speaker: BY })
    assert.equal(again.status, 'delivered', again.reason)
    await waitFor(async () => (await h.turnEnds('routed')).length === 5, '重启后的轮跑完')
    const end = (await h.turnEnds('routed')).at(-1)
    assert.deepEqual((await h.ctx.core.turnRoute('routed', end.data.turn)).route, { to: 'origin' })
})

test('development_fake 路由读写隔离副本，写成后读存储，读取异常原样抛出', async () => {
    const error = new Error('存储域隔离')
    let writeError = error
    let readError = error
    let stored
    const routes = createRoutes({
        async put(_key, row) {
            if (writeError) throw writeError
            stored = row
        },
        get() {
            if (readError) throw readError
            return stored
        },
    }, { now: () => 42 })
    const route = { nested: { value: 1 } }
    await assert.rejects(routes.record('main', { turn: 1, trigger: null, route }), thrown => thrown === error)
    route.nested.value = 2
    routes.get('main', 1).route.nested.value = 4
    assert.deepEqual(routes.get('main', 1), { turn: 1, trigger: null, route: { nested: { value: 1 } } })

    writeError = null
    readError = null
    await routes.record('main', { turn: 1, trigger: null, route })
    route.nested.value = 3
    routes.get('main', 1).route.nested.value = 4
    assert.deepEqual(routes.get('main', 1), { turn: 1, trigger: null, route: { nested: { value: 2 } } })
    assert.equal(stored.at, 42)
    readError = error
    assert.throws(() => routes.get('main', 1), thrown => thrown === error)
    assert.equal(routes.get('main', Number.MAX_SAFE_INTEGER + 1), null)
})

test('development_fake 路由写盘失败上报，本进程可查，重开存储域后没有该记录', async t => {
    const h = await makeHarness(t)
    await h.createSession('main')
    const table = h.ctx.storageDomain.get(turnsDomainSpec.name).table('routes')
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    t.mock.method(table, 'put', async () => { throw new Error('磁盘写入失败') })
    const result = await h.ctx.core.deliver('main', { key: 'write-failure', text: '继续', source: { kind: 'note' }, speaker: BY, reply: { to: 'none' } })
    assert.equal(result.status, 'delivered')
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '写失败后仍跑完')
    const [{ data: { turn } }] = await h.turnEnds('main')
    assert.deepEqual(await h.ctx.core.turnRoute('main', turn), { turn, trigger: result.messageId, route: { to: 'none' } })
    assert.match(reports.find(entry => entry.kind === 'core/turn-route-failed')?.text, /磁盘写入失败/)
    await h.unmountCore()
    await h.mountCore()
    assert.equal(await h.ctx.core.turnRoute('main', turn), null)
    const error = new Error('存储域隔离')
    t.mock.method(h.ctx.storageDomain.get(turnsDomainSpec.name).table('routes'), 'get', () => { throw error })
    await assert.rejects(h.ctx.core.turnRoute('main', turn), thrown => thrown === error)
})
