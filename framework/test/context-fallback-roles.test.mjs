/** development_fake 数据和执行方；用真实角色、设置和 AgentLoop 验证阈值与交接输入。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import * as Context from '../context/index.js'
import { SessionId, textReply, waitFor, withTimeout } from './harness.mjs'
import { settingsCall } from './context-settings-helper.mjs'

import { barrier, NAME, REMIND, CONFIG, mutate, assign, releaseRole, callsOf, last, refresh, setup } from './context-fallback-harness.mjs'

test('development_fake 真实插件省略 config 仍能加载并设默认线', async t => {
    const e = await setup(t, {}, { omitConfig: true }), id = 'development-fake-omitted-config'
    assert.ok(e.h.ctx.get('context'), '无 config 的真实 Cordis 插件必须完成激活')
    await e.create(id, 'team')
    assert.deepEqual(e.h.ctx.context.policy, { remindFrom: 500_000, remindStep: 100_000, remindFromRoles: {}, fallbackCompactAt: 680_000, fallbackCompactAtRoles: {} })
    assert.deepEqual(await e.h.ctx.core.settings.resolve(id, REMIND), { value: 500_000, source: 'default' })
    assert.deepEqual(await e.h.ctx.core.settings.resolve(id, NAME), { value: 680_000, source: 'default' })
    assert.equal(last(e, id), 680_000)
})
for (const [name, roleValue, defaultValue] of [[REMIND, 110_000, 500_000], [NAME, 310_000, 680_000]]) {
    test(`development_fake F03–F06 ${name} 四级优先级、clear、同步与无会话项目解析`, async t => {
        const e = await setup(t), id = 'development-fake-levels'
        const path = join(e.h.workDirectory, 'development-fake-project')
        await mkdir(path)
        const project = await e.h.ctx.workspaceRegistry.create(path, 'development_fake 项目')
        await e.create(id, 'team', path)
        await project.attachSession(SessionId(id))
        const check = async (value, source) => {
            assert.deepEqual(await e.h.ctx.core.settings.resolve(id, name), { value, source })
            assert.deepEqual(e.h.ctx.core.settings.resolveSync(id, name), { value, source })
        }
        await t.test(`development_fake F03 ${name} 角色/默认同源`, async () => {
            await check(roleValue, 'role')
            await e.create('development-fake-no-role')
            assert.deepEqual(await e.h.ctx.core.settings.resolve('development-fake-no-role', name), { value: defaultValue, source: 'default' })
        })
        await t.test(`development_fake F04 ${name} 会话覆盖项目与角色`, async () => {
            await mutate(e, 'project', String(project.id), name, 90_000); await check(90_000, 'project')
            await mutate(e, 'session', id, name, 80_000); await check(80_000, 'session')
        })
        await t.test(`development_fake F05 ${name} 逐层clear回当前角色/默认`, async () => {
            await mutate(e, 'session', id, name, undefined); await check(90_000, 'project')
            await mutate(e, 'project', String(project.id), name, undefined); await check(roleValue, 'role')
            await releaseRole(e, id); await check(defaultValue, 'default')
        })
        await t.test(`development_fake F06 ${name} 同步解析及null项目默认`, async () => {
            await assign(e, id); await check(roleValue, 'role')
            await e.create('null', 'team')
            assert.deepEqual(await e.h.ctx.core.settings.resolveProject(String(project.id), name), { value: defaultValue, source: 'default' })
            assert.deepEqual(e.h.ctx.core.settings.resolveProjectSync(String(project.id), name), { value: defaultValue, source: 'default' })
        })
    })
}
test('development_fake F07 角色零值不回默认，高层覆盖清除后回零', async t => {
    const e = await setup(t), id = 'development-fake-zero'
    await e.create(id, 'background')
    assert.deepEqual(await e.h.ctx.core.settings.resolve(id, NAME), { value: 0, source: 'role' })
    await mutate(e, 'session', id, NAME, 42_000)
    assert.deepEqual(await e.h.ctx.core.settings.resolve(id, NAME), { value: 42_000, source: 'session' })
    await mutate(e, 'session', id, NAME, undefined)
    await e.h.ctx.context.usage(id)
    assert.equal(last(e, id), 0)
})
test('development_fake F08 两项设置覆盖拒绝非安全正整数，旧覆盖不变', async t => {
    const e = await setup(t), id = 'development-fake-invalid'
    await e.create(id)
    const path = join(e.h.workDirectory, 'development-fake-invalid-project'); await mkdir(path)
    const project = await e.h.ctx.workspaceRegistry.create(path, 'development_fake 校验')
    for (const name of [REMIND, NAME]) for (const [scope, target] of [['session', id], ['project', String(project.id)]]) {
        await mutate(e, scope, target, name, 123_000)
        for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '123', null]) await assert.rejects(mutate(e, scope, target, name, value))
        const shown = await settingsCall(e.h, { action: 'show', scope, id: target })
        assert.equal(shown.items.find(x => x.name === name).value, 123_000)
    }
})
test('development_fake F09 共享正式登记能力按不同会话角色及覆盖设线', async t => {
    const e = await setup(t)
    await e.create('development-fake-team', 'team'); await e.create('development-fake-plain'); await e.create('development-fake-override', 'team')
    await mutate(e, 'session', 'development-fake-override', NAME, 210_000)
    await e.h.ctx.context.usage('development-fake-override')
    assert.equal(last(e, 'development-fake-team'), 310_000)
    assert.equal(last(e, 'development-fake-plain'), 680_000)
    assert.equal(last(e, 'development-fake-override'), 210_000)
})
test('development_fake F10 已加载 Agent 角色 assign/release 主动刷新', async t => {
    const e = await setup(t), id = 'development-fake-change'; await e.create(id)
    await assign(e, id)
    await waitFor(() => last(e, id) === 310_000, 'assign 主动设角色线')
    await releaseRole(e, id)
    await waitFor(() => last(e, id) === 680_000, 'release 主动恢复默认')
})
test('development_fake F12 冷会话改角色不拉 Agent，下次加载设角色线', async t => {
    const e = await setup(t), id = 'development-fake-cold'
    await e.h.createSession(id, { release: true })
    const count = callsOf(e, id).length
    await assign(e, id)
    assert.equal(e.h.ctx.agents.get(SessionId(id)), undefined)
    assert.equal(callsOf(e, id).length, count)
    const handle = await e.resume(id); t.after(() => handle.dispose())
    assert.equal(last(e, id), 310_000, '真实 resume 完成时已经设角色线，不能靠人工 refresh 补触发')
    assert.equal(callsOf(e, id).length, count + 1)
    await refresh(e, handle.agent)
    assert.equal(last(e, id), 310_000)
    assert.equal(callsOf(e, id).length, count + 1, '人工 refresh 同值去重')
})
test('development_fake F15 真实轮末提醒正文从角色兜底取数字', async t => {
    const e = await setup(t), id = 'development-fake-reminder', agent = await e.create(id, 'team')
    e.tokens = 150_000; await e.turn(agent)
    const item = e.h.ctx.core.attachments(id).find(x => x.key === Context.USAGE_REMINDER_KEY)
    assert.ok(item); assert.match(item.text, /自动压缩线 31 万/)
    assert.deepEqual(await e.h.ctx.core.settings.resolve(id, REMIND), { value: 110_000, source: 'role' })
    e.tokens = 200_000
    await e.turn(agent, '输入', async function* () {
        await e.h.ctx.core.refreshAttachments(id)
        const items = e.h.ctx.core.attachments(id, { delivering: true })
        assert.ok(items.some(item => item.key === Context.USAGE_REMINDER_KEY), '模拟外部执行方领取提醒')
        yield* textReply('development_fake 答')
    })
    await waitFor(() => !e.h.ctx.core.pending(id, Context.USAGE_REMINDER_KEY), '前一提醒被本轮消费；未涨完整remindStep不重新附提醒')
    e.tokens = 210_000; await e.turn(agent)
    assert.match(e.h.ctx.core.attachments(id).find(x => x.key === Context.USAGE_REMINDER_KEY).text, /上下文已到约 21 万.*自动压缩线 31 万/)
})
test('development_fake F16 fiber.update 热更新/删键，覆盖及其他角色不被盖掉', async t => {
    const e = await setup(t)
    for (const id of ['development-fake-role', 'development-fake-session']) await e.create(id, 'team')
    await e.create('development-fake-unmatched')
    const path = join(e.h.workDirectory, 'development-fake-hot-project'); await mkdir(path)
    const project = await e.h.ctx.workspaceRegistry.create(path, 'development_fake 热更新')
    await e.create('development-fake-project', 'team', path)
    await project.attachSession(SessionId('development-fake-project'))
    await mutate(e, 'session', 'development-fake-session', NAME, 120_000)
    await mutate(e, 'project', String(project.id), NAME, 220_000)
    await e.fiber.update({ ...CONFIG, fallbackCompactAtRoles: { team: 330_000 } })
    for (const [id, tokens] of [['role', 330_000], ['session', 120_000], ['project', 220_000], ['unmatched', 680_000]]) assert.equal(last(e, `development-fake-${id}`), tokens)
    await e.fiber.update({ ...CONFIG, fallbackCompactAtRoles: {} })
    assert.equal(last(e, 'development-fake-role'), 680_000)
})
function replyUsage(inputTokens) { return function* () { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'development_fake 答' } }; yield { type: 'usage', usage: { inputTokens, outputTokens: 1 } }; yield { type: 'finish', reason: { kind: 'stop' } } } }
const longText = 'development_fake 长输入。'.repeat(200)
test('development_fake F18 真实原生压力检查角色三千压、普通七千不压', async t => {
    const e = await setup(t, { remindFrom: 0, fallbackCompactAt: 7000, fallbackCompactAtRoles: { team: 3000 } }, { native: true })
    const a = await e.create('development-fake-native-role', 'team'), b = await e.create('development-fake-native-plain')
    await e.turn(a, longText, replyUsage(3300)); await e.turn(b, longText, replyUsage(3300))
    await e.turn(a, '压力检查', replyUsage(10)); await e.turn(b, '压力检查', replyUsage(10))
    const count = async id => (await e.h.events(id)).filter(x => x.type === 'compaction/end' && !x.data?.error).length
    assert.equal(await count(String(a.session.id)), 1)
    assert.equal(await count(String(b.session.id)), 0)
})
test('development_fake F29 真实工具前置链及持久确认链在挂起设线时仍拒绝', async t => {
    const e = await barrier(t)
    e.switches[0].onFailed('development_fake 清理释放'); e.held.release(); e.ready.release()
    await waitFor(() => e.agent.status === 'idle' && e.h.adapter.requests.length === 1, '恢复责任仍在')
})
for (const stage of ['sdk-before-switch', 'native-boundary']) test(`development_fake F30 ${stage} 失败后原输入恢复一次`, async t => {
    const e = await barrier(t, stage)
    if (stage === 'native-boundary') t.mock.method(e.h.ctx.compaction, 'compactNow', async () => { throw new Error('development_fake 原生落边界失败') })
    e.ready.release()
    await waitFor(() => e.reports.some(x => x.kind === 'context/handoff-failed' && x.sessionId === e.id), '真实交接生产者失败释放屏障')
    try { await waitFor(() => (e.sdkRequests?.length ?? e.h.adapter.requests.length) === 1, '失败释放原输入') }
    catch (error) { for (const report of e.reports.filter(x => x.sessionId === e.id)) t.diagnostic(JSON.stringify(report)); t.diagnostic(JSON.stringify({ ends: await e.h.turnEnds(e.id), warnings: e.h.warnings, calls: e.calls })); throw error }
    finally { e.held.release() }
    await waitFor(() => e.agent.status === 'idle', '恢复轮结束')
    assert.equal(e.agent.inbox.nextTurn.length, 0)
    assert.equal((await e.h.inputMessages(e.id)).filter(x => x.id === e.message.id).length, 1)
    assert.equal(e.reports.filter(x => x.kind === 'context/handoff-failed').length, 1)
})
for (const target of ['agent', 'context']) test(`development_fake F31 卸载 ${target} 不等在途set释放屏障、恢复责任正确`, async t => {
    const e = await barrier(t)
    if (target === 'agent') {
        await e.handles.get(e.id).dispose()
        assert.equal(e.agent.inbox.nextTurn.length, 0)
        e.ready.release(); await e.switches[0].onSwitched({ landed: true })
        assert.equal(e.h.adapter.requests.length, 0)
        e.held.release()
        const handle = await e.resume(e.id); t.after(() => handle.dispose())
        await e.turn(handle.agent, '新输入')
        assert.equal((await e.h.inputMessages(e.id)).some(x => x.id === e.message.id), false)
    } else {
        await withTimeout(e.fiber.dispose(), '卸载不等在途设线', 1500)
        assert.ok(e.reports.some(x => x.kind === 'context/handoff-failed'))
        await waitFor(() => e.agent.status === 'idle' && e.h.adapter.requests.length === 1, '停用降级恢复原输入')
        assert.equal((await e.h.inputMessages(e.id)).filter(x => x.id === e.message.id).length, 1)
        e.held.release(); e.ready.release()
    }
})
test('development_fake F32 真正 user cancel 已持久退回输入，迟到ready/回调/卸载不复活', async t => {
    const e = await barrier(t)
    e.agent.cancel({ kind: 'user' })
    assert.equal(await e.h.ctx.sessions.flush(e.agent.session), true)
    const events = await e.h.events(e.id)
    const inserted = events.findIndex(x => x.type === 'agent/inbox/spliced' && x.data.inserted?.some(message => message.id === e.message.id))
    assert.ok(inserted >= 0)
    assert.ok(events.slice(inserted + 1).some(x => x.type === 'agent/inbox/spliced' && x.data.target === 'next-turn' && x.data.outcome === 'canceled' && x.data.removedCount === 1), '持久 canceled splice 删除了目标输入')
    assert.equal(e.agent.inbox.nextTurn.length, 0)
    e.ready.release(); await e.switches[0].onSwitched({ landed: true }); e.held.release()
    await e.fiber.dispose()
    assert.equal(e.h.adapter.requests.length, 0)
    await e.turn(e.agent, '后续输入')
    assert.equal((await e.h.inputMessages(e.id)).some(x => x.id === e.message.id), false)
})
