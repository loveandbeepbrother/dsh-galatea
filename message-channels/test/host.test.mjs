// @runs-on: both
/**
 * Host 生命周期测试。
 *
 * 用 development_fake 的 ctx（fake 域、fake sessionController/sessionQuery）跑
 * index.apply，runtime 用真实 createChannelRuntime 的无绑定初始化；平台工厂本身不联网。
 * 覆盖无绑定启动、轮末唤醒、工具权限、中枢变化，以及卸载或启动失败时归还租约。
 *
 * 平台工厂或 peer 包在本树里不可解析时明确 skip，而不是伪造覆盖。
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { acquireChannelLease } from '../lease.js'
import { createFakeContext, createFakeDomain, ownedHome } from './helpers/fake-host.mjs'

const LEASE_DIRECTORY = 'galatea-channels'

const probe = await import('../index.js').then(
    (module) => ({ module: module }),
    (error) => ({ error: error }),
)
if (probe.error !== undefined && probe.error.code !== 'ERR_MODULE_NOT_FOUND') throw probe.error
const unavailable = probe.error === undefined
    ? null
    : '平台工厂或 peer 包在本树不可解析（ERR_MODULE_NOT_FOUND），Host 测试跳过'
const hostTest = unavailable === null
    ? test
    : (name, fn) => test(name, { skip: unavailable }, fn)

const tick = (milliseconds = 10) => new Promise((resolve) => setTimeout(resolve, milliseconds))

/** Poll for an effect that a Promise chain produces; no fixed sleeps in assertions. */
function waitFor(predicate, description) {
    return new Promise((resolve, reject) => {
        const started = Date.now()
        const poll = () => {
            let matched
            try {
                matched = predicate()
            } catch (error) {
                reject(error)
                return
            }
            if (matched) {
                resolve(matched)
                return
            }
            if (Date.now() - started > 2000) {
                reject(new Error(`timed out waiting for ${description}`))
                return
            }
            setTimeout(poll, 5)
        }
        poll()
    })
}

hostTest('没有 binding 时启动只订阅 turn/end，零 session getter 副作用', async (t) => {
    await ownedHome(t)
    const domain = createFakeDomain()
    const ctx = createFakeContext({ domain: domain })
    await probe.module.apply(ctx)
    await waitFor(() => ctx.sessionHandlers.length === 1, 'the wake handler')
    assert.equal(ctx.sessionHandlers[0].event, 'session/event')
    assert.equal(ctx.scheduleHooks.length, 0, '定时提醒不再经渠道转交：上游照常放进会话，回复按核心记下的去向发')

    // 启动零副作用：没有 binding 时不 create 默认会话，也不核对任何会话、不建配对。
    assert.equal(ctx.sessionController.calls.create, 0)
    assert.deepEqual(ctx.sessionQuery.calls.observes, [])
    const status = ctx.provides.get('assistantChannels').status()
    assert.equal(status.counts.bindings, 0)
    for (const view of status.channels) {
        assert.equal(view.phase, 'idle')
        assert.equal(view.pairAttemptId, null)
    }

    // 启动时的首次对账会读一次表；等它结束再观察错误唤醒。
    await waitFor(
        () => domain.events.some((event) => Array.isArray(event) && event[0] === 'bindings.get'),
        'the startup reconcile',
    )
    await tick()
    domain.events.length = 0

    const handler = ctx.sessionHandlers[0].handler
    // turn/start、缺 Session 的事件、缺 type 的事件都不是回复时机。
    handler({ id: 'session-a' }, { type: 'turn/start' })
    handler(null, { type: 'turn/end' })
    handler({ id: 'session-a' }, null)
    handler({ id: '' }, { type: 'turn/end' })
    await tick()
    assert.deepEqual(domain.events, [])

    // 任意真实普通会话的 turn/end 都交给 runtime.wake(sessionId)，再由 binding 决定是否回复。
    handler({ id: 'session-a' }, { type: 'turn/end' })
    await waitFor(
        () => domain.events.some((event) => Array.isArray(event) && event[0] === 'bindings.get'),
        'the wake reconcile',
    )
    assert.equal(ctx.sessionController.calls.create, 0, '唤醒路径不创建也不重选默认会话')
    await ctx.dispose()
})

hostTest('三个工具经核心注册，谁能用照声明：转交给中枢、工作会话、后台会话；群绑定只给中枢；中途发送给中枢、接群会话和能写的外部调用方', async (t) => {
    await ownedHome(t)
    const ctx = createFakeContext({ domain: createFakeDomain() })
    await probe.module.apply(ctx)
    const metas = ctx.core.toolMetas
    assert.deepEqual([...metas.keys()].sort(), ['assistant_channel_group', 'assistant_channel_send', 'assistant_session_send'])
    for (const meta of metas.values()) assert.equal(meta.effect, 'write')
    const session = (role, sessionId = `s-${role}`) => ({ kind: 'session', sessionId, role })
    const allows = (name, who) => metas.get(name).allow(who)
    assert.deepEqual(['hub', 'worker', 'background', 'own-time', 'duty', null, 'external'].map(role => allows('assistant_session_send', session(role))), [true, true, true, true, true, false, false])
    assert.equal(allows('assistant_session_send', { kind: 'external', name: 'dev', readOnly: false }), false)
    assert.deepEqual(['hub', 'worker', 'background', 'own-time', 'duty'].map(role => allows('assistant_channel_group', session(role))), [true, false, false, false, false])
    assert.equal(allows('assistant_channel_send', session('hub')), true)
    assert.equal(allows('assistant_channel_send', session('own-time')), true, '自己的时间经中枢私聊发')
    assert.equal(allows('assistant_channel_send', session('worker')), false, '没接群的工作会话不行')
    assert.equal(allows('assistant_channel_send', session('duty')), false)
    assert.equal(allows('assistant_channel_send', { kind: 'external', name: 'dev', readOnly: false }), true, '外部调用方按中枢的范围')
    assert.equal(allows('assistant_channel_send', { kind: 'external', name: 'dev', readOnly: true }), false, '只读的外部调用方不能发')
    assert.equal(ctx.tools.registered.length, 3, '照样经上游注册')
    const guidance = probe.module.channelGuidance({ boundSessionIds: () => new Set(['hub-1']), replyPlan: () => ({ order: ['微信'], note: false }) }, 'own-1', '00:00–08:00', 'own-time')
    assert.match(guidance, /最终回复只留在 DSH 桌面/)
    assert.match(guidance, /assistant_channel_send/)
    assert.match(guidance, /Markdown 图片/)
    assert.doesNotMatch(guidance, /再等等|不用发/)
    await ctx.dispose()
})

hostTest('换了中枢（核心的角色变化涉及中枢）就马上对一次账；别的角色变化不对账（渠道没有按时跑的对账，只能靠它）', async (t) => {
    await ownedHome(t)
    const domain = createFakeDomain()
    const ctx = createFakeContext({ domain: domain })
    await probe.module.apply(ctx)
    await waitFor(() => ctx.roleListeners.length === 1, '订阅了角色变化')
    const reconciled = () => domain.events.some((event) => Array.isArray(event) && event[0] === 'bindings.get')
    await waitFor(reconciled, 'the startup reconcile')
    await tick()
    domain.events.length = 0
    ctx.roleListeners[0]({ sessionId: 'task-1', from: null, to: 'worker' })
    await tick()
    assert.equal(reconciled(), false, '别的角色变化不对账')
    ctx.roleListeners[0]({ sessionId: 'hub-2', from: null, to: 'hub' })
    await waitFor(reconciled, '换了中枢就对账')
    await ctx.dispose()
    assert.equal(ctx.roleListeners.length, 0, '卸载时退订')
})

hostTest('unload closes the real runtime before the domain and releases the lease last', async (t) => {
    const home = await ownedHome(t)
    const leaseRoot = join(home, LEASE_DIRECTORY)
    const seen = []
    let ctx
    const domain = createFakeDomain({
        onClose: async () => {
            const runtime = ctx.provides.get('assistantChannels')
            seen.push(['runtime-phase-at-domain-close', runtime.status().phase])
            await assert.rejects(acquireChannelLease(leaseRoot), (error) => {
                seen.push(['lease-at-domain-close', error.code])
                return error.code === 'CHANNEL_OWNER_UNAVAILABLE'
            })
        },
    })
    ctx = createFakeContext({ domain: domain })

    await probe.module.apply(ctx)
    assert.equal(ctx.provides.has('assistantChannels'), true)

    await ctx.dispose()
    assert.deepEqual(seen, [
        ['runtime-phase-at-domain-close', 'closed'],
        ['lease-at-domain-close', 'CHANNEL_OWNER_UNAVAILABLE'],
    ])

    const next = await acquireChannelLease(leaseRoot)
    await next.release()
})

hostTest('a failed startup still releases the lease and keeps the failure visible', async (t) => {
    const home = await ownedHome(t)
    const leaseRoot = join(home, LEASE_DIRECTORY)
    const failure = new Error('storage unavailable')
    failure.code = 'STORAGE_UNAVAILABLE'
    const ctx = createFakeContext({ domain: createFakeDomain() })
    ctx.storageDomain = {
        async open() {
            throw failure
        },
    }

    await assert.rejects(probe.module.apply(ctx), (error) => error === failure)

    // 租约已经还回去，下一次加载能重新取得。
    const next = await acquireChannelLease(leaseRoot)
    await next.release()
    await ctx.dispose()
})
