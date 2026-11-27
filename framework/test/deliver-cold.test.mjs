/**
 * core.deliver 交给不在内存里的会话：经上游公开的 sessionController.resolveAgent 恢复。
 * 装的是上游真实的会话控制器，恢复走它自己的那条路（读日志、按 preset 组装、agents.resume）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SessionId, makeHarness, waitFor } from './harness.mjs'
import { TURN_ROUTE_RECORD } from '../core/routes.js'
import { createDeliver } from '../core/deliver.js'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })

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

test('回复去向的插件记录：能写、标成可跳过、不进模型；Host 重启后冷恢复时被跳过不报错，照样读得到', async (t) => {
    // 守着上游的 appendPluginRecord：上游哪天收紧这个接口或改了恢复时的处理，这条先失败。
    const root = await mkdtemp(join(tmpdir(), 'mind-framework-record-'))
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
    const firstCleanups = []
    const before = await makeHarness({ after: cleanup => firstCleanups.push(cleanup) }, { root, controller: true })
    await before.createSession('routed', { release: true })
    const first = await before.ctx.core.deliver('routed', { key: 'k1', text: '第一条', source: { kind: 'note' }, speaker: BY, reply: { to: 'none' } })
    await waitFor(async () => (await before.turnEnds('routed')).length === 1, '第一轮跑完')
    const [record] = (await before.events('routed')).filter(event => event.type === TURN_ROUTE_RECORD)
    assert.equal(record.ignorable, true, '插件记录标成可跳过')
    assert.equal(before.adapter.requests.at(-1).messages.some(message => JSON.stringify(message).includes(TURN_ROUTE_RECORD)), false, '不进模型看到的内容')
    assert.equal(await before.ctx.sessions.flush(before.ctx.agents.get(SessionId('routed')).session), true)
    for (const cleanup of firstCleanups) await cleanup()

    // 同一份数据重新搭一套：会话只在磁盘上，经会话控制器冷恢复，恢复不因这条记录失败。
    const h = await makeHarness(t, { root, controller: true })
    const again = await h.ctx.core.deliver('routed', { key: 'k2', text: '重启后再来一条', source: { kind: 'note' }, speaker: BY })
    assert.equal(again.status, 'delivered', again.reason)
    await waitFor(async () => (await h.turnEnds('routed')).length === 2, '重启后第二轮跑完')
    const [end1, end2] = await h.turnEnds('routed')
    assert.deepEqual(await h.ctx.core.turnRoute('routed', end1.data.turn), { turn: end1.data.turn, trigger: first.messageId, route: { to: 'none' } })
    assert.deepEqual((await h.ctx.core.turnRoute('routed', end2.data.turn)).route, { to: 'origin' })
})
