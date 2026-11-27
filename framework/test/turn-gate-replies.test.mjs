/** 执行准入与回复结算共用入口：准入前记请求归属，拒绝不触发回复钩子，放行后保留核心定稿。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createUserMessage, makeHarness, textReply, waitFor } from './harness.mjs'

const by = { kind: 'program', plugin: 'development_fake-admission-replies' }

test('准入前同步记轮次步号；拒绝不进内层监听或回复钩子，轮末清理后可重试定稿', async t => {
    const h = await makeHarness(t)
    const core = h.ctx.core
    const agent = await h.createSession('admission-replies')
    await core.sessions.assign('admission-replies', 'team', { team: 'sample', member: 'member', by })
    const probe = await h.pluginContext('development_fake-admission-replies')
    let allowed = false
    let inner = 0
    let hookStarts = 0
    let stops = 0
    let duringAdmission
    probe.core.turnGate.register('team', { admit: () => {
        duringAdmission = core.turns.open('admission-replies')
        return allowed ? { ok: true } : { wait: '等待测试放行' }
    } })
    // 后登记的内层监听只有准入通过才会跑。
    probe.on('agent/pre-step', (_payload, next) => { inner += 1; return next() })
    core.hooks.on('turnStart', () => { hookStarts += 1 }, { id: 'development_fake-start' })
    core.hooks.on('turnEnd', () => {
        stops += 1
        return stops === 1 ? { reason: '完整重写', sentinel: false } : {}
    }, { id: 'development_fake-stop' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '合流测试输入' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds('admission-replies')).length === 1, '准入拒绝结束')
    await agent.whenIdle()
    assert.deepEqual(duringAdmission, { turn: 1, step: 1 })
    assert.equal(core.turns.open('admission-replies'), null)
    assert.equal(inner, 0)
    assert.equal(hookStarts, 0)
    assert.equal(stops, 0)
    assert.equal(h.adapter.requests.length, 0)
    assert.deepEqual(core.turnGate.active('team'), [])
    assert.deepEqual(await core.replyOf('admission-replies', 1), { kind: 'unavailable', cause: 'blocked' })
    assert.equal(core.turnGate.waiting('team').length, 1)

    allowed = true
    const modelTurns = []
    for (const text of ['合流测试草稿', '合流测试定稿']) h.adapter.scripts.push(function* () {
        modelTurns.push(core.turns.open('admission-replies'))
        yield* textReply(text)
    })
    assert.equal((await core.turnGate.wake('admission-replies')).status, 'delivered')
    await waitFor(async () => (await h.turnEnds('admission-replies')).length === 2, '放行后改写完成')
    await agent.whenIdle()
    assert.deepEqual(modelTurns, [{ turn: 2, step: 1 }, { turn: 2, step: 2 }])
    assert.equal(core.turns.open('admission-replies'), null)
    assert.deepEqual(core.turnGate.active('team'), [])
    assert.deepEqual(core.turnGate.waiting('team'), [])
    assert.equal(stops, 1, '同一钩子轮内这项核对只执行一次，改写后的定稿由核心收尾')
    assert.equal((await core.replyOf('admission-replies', 2)).text, '合流测试定稿')
    assert.ok((await core.replyPiecesOf('admission-replies', 2)).some(piece => piece.role === 'draft'))
})
