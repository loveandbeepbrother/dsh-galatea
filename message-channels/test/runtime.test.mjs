/**
 * 渠道运行态行为测试（development_fake）
 *
 * 使用明确 fake 的持久 KV、credentials、平台回调与 native cut，不发起任何真实网络、
 * 模型或 Agent 调用。断言聚焦：批游标顺序、重复/冲突输入、真实 native 引用、
 * 回复正文与去向、收发双方的去重、崩溃恢复、配对、群绑定、休息时段和发送失败后的处理。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GROUP_NOTICES, BUSY_NOTICE, heldSentEntryOf, downNoticeOf, channelTableSchemas, NUDGE_ID_PREFIX, pushEntryOf, pushedText, QUEUED_PUSH_TEXT, QUEUED_VOICE_DETAIL, sendingPushText, RECEIVE } from '../runtime.js'
import { quotaNoticeText } from '../quota-notices.js'
import { NO_TEXT_NOTE, extractReplyBatches as extractCoreReplyBatches, incomingFingerprintOf, splitReplyText } from '../replies.js'
import { IngressError, computeRequestId, createMainTextIngress } from '../channel-ingress.js'
import { withoutAnnotation as original } from '../../framework/core/classify.js'
import { defaultReply } from '../../framework/core/outcome.js'
import { createReplies } from '../../framework/core/replies.js'
import { createHooks } from '../../framework/core/hooks.js'
import { AgentSdkAdapter } from '../../agent-sdk/adapter.js'
import { voiceOutput } from '../index.js'
import {
    SESSION_ID, CHAT_DELIVERY, CHAT_PACE, CHAT_LABEL,
    flush, createTables, stampedSource, createChatSession, createFakePlatform, seedBinding, fakeCore,
    createHarness, settle, listenOptions, incomingRows, anchorOf, fromAccount,
    bjAt, RESETS_AT, limitedQuota, mainTurnHarness,
} from './helpers/runtime-harness.mjs'

/** development_fake：纯提取用例也显式提供同步的核心结果查询，不让渠道自行定正文。 */
function extractReplyBatches(events, surface, rows, options = {}) {
    return extractCoreReplyBatches(events, surface, rows, { replyOf: turn => defaultReply(events, turn), ...options })
}

/** 渠道默认工作目录（fixture）：与 createHarness 传给 runtime 的 defaultCwd 一致。 */
const CHANNEL_CWD = process.platform === 'win32'
    ? 'C:/dsh-fixtures/channel-workspace'
    : '/dsh-fixtures/channel-workspace'

function deferred() {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

/** 轮询到条件成立；只用事件循环让路，不引入真实时间等待。 */
async function waitFor(predicate, label) {
    for (let index = 0; index < 80; index += 1) {
        if (predicate()) return
        await flush()
    }
    assert.fail(`等待超时：${label}`)
}

/**
 * sending 意图持久之后，发送前用快照读完核心回复，随后的 observeSession 是最终 owner 观察。
 */
function onFinalOwnerObserve(harness, onOwnerObserve, { once = true } = {}) {
    let phase = 'idle'
    const replyOf = harness.core.replyOf.bind(harness.core)
    harness.core.replyOf = async (...args) => {
        const reply = await replyOf(...args)
        if (phase === 'sending') phase = 'cut-read'
        return reply
    }
    const observe = harness.sessionQuery.observeSession
    harness.sessionQuery.observeSession = async (id, observeOptions) => {
        if (phase !== 'cut-read') return observe(id, observeOptions)
        phase = once ? 'done' : 'sending'
        return onOwnerObserve(() => observe(id, observeOptions))
    }
    const realBeforePut = harness.tables.hooks.beforePut
    harness.tables.hooks.beforePut = async (table, key, value) => {
        if (typeof realBeforePut === 'function') await realBeforePut(table, key, value)
        if (table !== 'outgoing' || value.state !== 'sending') return
        if (phase === 'idle') phase = 'sending'
    }
}

/**
 * 把发送最后一步的 owner 观察挂住；放行后若设置了 state.headerId，观察到的 header 就是那个 id。
 */
function armFinalOwnerGate(harness) {
    const gate = deferred()
    const state = { held: false, headerId: undefined }
    onFinalOwnerObserve(harness, async observe => {
        const observation = await observe()
        state.held = true
        await gate.promise
        if (state.headerId === undefined) return observation
        return { ...observation, header: { ...observation.header, id: state.headerId } }
    })
    return { gate, state }
}

function channel(harness, platform) {
    const view = harness.runtime.status().channels.find(item => item.platform === platform)
    assert.ok(view !== undefined, `status.channels 应包含 ${platform}`)
    return view
}

function outgoingRows(harness) {
    return [...harness.tables.maps.outgoing.values()]
}

test('微信：批内 receive 全部持久后才推进游标，binding 游标取平台原值', async (t) => {
    const admission = deferred()
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' }),
        admit: async (message, binding, spliceOne) => {
            await admission.promise
            const original = spliceOne(message.messageId, message.text)
            return {
                status: 'accepted',
                sessionId: SESSION_ID,
                requestId: `req-${message.messageId}`,
                messageId: original.id,
                seq: original.seq,
            }
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.weixin.state)
    assert.equal(channel(harness, 'weixin').phase, 'connected')

    const first = { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'm-1', text: '第一条' }
    const second = { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'm-2', text: '第二条' }
    await Promise.all([
        options.onMessage(first, anchorOf('m-1')),
        options.onMessage(second, anchorOf('m-2')),
    ])
    const queued = incomingRows(harness)
    assert.equal(queued.length, 2)
    for (const [, row] of queued) assert.equal(row.state, 'queued')
    await options.onCursor('cursor-9')

    const bindingPuts = harness.tables.ops.filter(op => op.op === 'put' && op.table === 'bindings')
    const cursorPut = bindingPuts[bindingPuts.length - 1]
    assert.equal(cursorPut.value.cursor, 'cursor-9')
    const cursorIndex = harness.tables.ops.indexOf(cursorPut)
    for (const [, row] of queued) {
        const rowIndex = harness.tables.ops.findIndex(op => op.op === 'put'
            && op.table === 'incoming'
            && op.value.platformMessageId === row.platformMessageId)
        assert.ok(rowIndex >= 0)
        assert.ok(cursorIndex > rowIndex)
    }
    admission.resolve()
    await flush()
    await harness.runtime.wake()
    await flush()
})

test('重复输入复用已持久原件，正文变化判冲突且不覆盖', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        // 准入保持 unknown，原件正文保留下来供冲突比对
        admit: async message => ({ status: 'unknown', sessionId: SESSION_ID, requestId: `req-${message.messageId}` }),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    const envelope = { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'dup-1', text: '同一句' }
    await options.onMessage(envelope, anchorOf('dup-1'))
    await flush()
    const before = incomingRows(harness)
    await options.onMessage(envelope, anchorOf('dup-1'))
    assert.equal(incomingRows(harness).length, before.length)
    assert.equal(incomingRows(harness)[0][1].fingerprint, before[0][1].fingerprint)

    const changed = { ...envelope, text: '被改写的正文' }
    assert.deepEqual(await options.onMessage(changed, anchorOf('dup-1')), { status: 'conflict' })
    assert.equal(incomingRows(harness)[0][1].text, '同一句')
})

test('accepted 保存真实 native 引用，正文置空', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-7', text: '请处理' },
        anchorOf('m-7'),
    )
    await settle(harness.runtime)
    const [key, row] = incomingRows(harness)[0]
    assert.equal(row.state, 'accepted')
    assert.equal(row.text, null)
    assert.equal(row.requestId, 'req-m-7')
    assert.equal(row.nativeMessageId, 'native-m-7')
    assert.equal(row.nativeSeq, harness.chat.spliceOf('req-m-7').seq)
    assert.equal(harness.ingressLog.admits[0].message.messageId, 'm-7')
    assert.ok(key.length === 64)
})

test('按 binding 精确回话：多输入合批各发一份，锚点取该批最后一条', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
            await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' })
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const qqOptions = listenOptions(harness.qq.state)
    const wxOptions = listenOptions(harness.weixin.state)
    await qqOptions.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-qq', conversationId: 'owner-qq', senderId: 'owner-qq', messageId: 'm-qq', text: 'QQ 提问' },
        anchorOf('m-qq'),
    )
    await wxOptions.onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'm-wx', text: '微信提问' },
        anchorOf('m-wx', { contextToken: 'ct-wx' }),
    )
    await settle(harness.runtime)

    harness.chat.addTurn({
        inputs: [{ rpcId: 'req-m-qq' }, { rpcId: 'req-m-wx' }],
        assistants: [{ text: '两边都收到了' }],
    })
    await settle(harness.runtime)

    assert.equal(harness.qq.state.sends.length, 1)
    assert.equal(harness.weixin.state.sends.length, 1)
    assert.equal(harness.qq.state.sends[0].text, '两边都收到了')
    assert.deepEqual(harness.qq.state.sends[0].anchor, { messageId: 'm-qq' })
    assert.deepEqual(harness.weixin.state.sends[0].anchor, { messageId: 'm-wx', contextToken: 'ct-wx' })

    // 桌面独立回合、interrupted 回合不广播；纯 reasoning 回合没有可发的文字，只发一句说明
    harness.chat.addTurn({
        inputs: [{ rpcId: 'desktop-1', text: '桌面输入' }],
        assistants: [{ text: '桌面回复' }],
    })
    harness.chat.addTurn({
        inputs: [{ rpcId: 'req-m-qq' }],
        assistants: [{ text: '被中断的回复', interrupted: true }],
        endKind: 'aborted',
    })
    harness.chat.addTurn({
        inputs: [{ rpcId: 'req-m-qq' }],
        reply: { kind: 'silent' },
        assistants: [{ blocks: [{ type: 'reasoning', text: '思考过程' }, { type: 'text', text: '工具广告', source: { kind: 'tool' } }] }],
    })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 2)
    assert.equal(harness.qq.state.sends[1].text, NO_TEXT_NOTE)
    assert.equal(harness.weixin.state.sends.length, 1)

    for (const row of outgoingRows(harness)) {
        assert.equal(row.state, 'sent')
        assert.equal(row.inputRequestIds.length, 1)
        assert.equal(row.partCount, 1)
    }
})

test('unknown 用同一平台身份再核对且不重发，accepted 后停止准入', async (t) => {
    let attempts = 0
    // 收件落库和发言记录落定各唤醒一次；给合并留个安静期，第一次准入由下面推进时钟后的唤醒发起。
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const harness = await createHarness({
        runtime: { now: () => time.now, mergeTextMs: 2000 },
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        admit: async (message, binding, spliceOne) => {
            attempts += 1
            if (attempts === 1) {
                return { status: 'unknown', sessionId: SESSION_ID, requestId: `req-${message.messageId}` }
            }
            const original = spliceOne(message.messageId, message.text)
            return {
                status: 'accepted',
                sessionId: SESSION_ID,
                requestId: `req-${message.messageId}`,
                messageId: original.id,
                seq: original.seq,
            }
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-u', text: '未知一次' },
        anchorOf('m-u'),
    )
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 0)
    time.now += 2500
    await harness.runtime.wake()
    await flush()
    let row = incomingRows(harness)[0][1]
    assert.equal(row.state, 'unknown')
    assert.equal(row.text, '未知一次')
    assert.equal(row.requestId, 'req-m-u')
    assert.equal(harness.ingressLog.admits.length, 1)

    await harness.runtime.wake()
    await flush()
    row = incomingRows(harness)[0][1]
    assert.equal(row.state, 'accepted')
    // 两次准入使用同一平台消息身份，从未生成新的平台消息 id
    assert.deepEqual(harness.ingressLog.admits.map(item => item.message.messageId), ['m-u', 'm-u'])
    await harness.runtime.wake()
    await flush()
    assert.equal(harness.ingressLog.admits.length, 2)
})

test('排空中收到的私聊不准入，原件留在渠道里；排空结束后马上准入', async (t) => {
    const harness = await createHarness({
        createIngress: createMainTextIngress,
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    harness.core.promptImpl = async payload => {
        const text = payload.content.map(part => part.text ?? '').join('')
        harness.chat.appendSpliced(`native-${payload.requestId}`, payload.requestId, text)
        return { accepted: true }
    }
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    harness.core.drain.active = true
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-drain-1', text: '排空时说的话' },
        anchorOf('m-drain-1'),
    )
    await settle(harness.runtime)
    const row = incomingRows(harness)[0][1]
    assert.equal(row.state, 'queued')
    assert.equal(harness.core.prompts.length, 0)
    assert.equal(channel(harness, 'qq').errorCode, null)

    harness.core.drain.end()
    await waitFor(() => incomingRows(harness)[0][1].state === 'accepted', '排空结束后准入')
    assert.equal(harness.core.prompts.length, 1)
})

test('检查和交上游之间刚开始排空：入口报 DRAINING，原件仍是 queued，不显示成渠道故障', async (t) => {
    const harness = await createHarness({
        createIngress: createMainTextIngress,
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    harness.core.promptImpl = async () => {
        harness.core.drain.active = true
        return { accepted: false, draining: true }
    }
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-drain-2', text: '刚好排空' },
        anchorOf('m-drain-2'),
    )
    await settle(harness.runtime)
    const row = incomingRows(harness)[0][1]
    assert.equal(row.state, 'queued', '排空竞态里原件留在渠道，不落成 unknown 或 failed')
    assert.equal(channel(harness, 'qq').errorCode, null, '排空不是渠道故障')

    harness.core.drain.end()
    harness.core.promptImpl = async payload => {
        const text = payload.content.map(part => part.text ?? '').join('')
        harness.chat.appendSpliced(`native-${payload.requestId}`, payload.requestId, text)
        return { accepted: true }
    }
    await waitFor(() => incomingRows(harness)[0][1].state === 'accepted', '排空结束后准入')
})

test('崩溃 sending 恢复为 unknown 且永不自动重发', async (t) => {
    const base = {
        bindingId: 'binding-crash',
        sessionId: SESSION_ID,
        turn: 0,
        endSeq: 4,
        sourceSeqs: [3],
        inputRequestIds: ['req-crash'],
        partIndex: 0,
        partCount: 1,
        text: '崩溃前的回复',
        anchorKey: 'anchor-crash',
        receipt: null,
        errorCode: null,
    }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { bindingId: 'binding-crash' })
            // 预置键本身也必须符合官方 path-safe 合同；崩溃恢复只按同一条记录改写，不解析键。
            await tables.domain.table('outgoing').put('delivery-crash-seed', { ...base, state: 'sending' })
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    const row = harness.tables.maps.outgoing.get('delivery-crash-seed')
    assert.equal(row.state, 'unknown')
    assert.equal(row.receipt, null)
    assert.equal(row.errorCode, 'PROCESS_INTERRUPTED')
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0)
})

test('sending 恢复写失败时运行态拒绝启动，保留原记录且不登记唤醒', async () => {
    const tables = createTables()
    const core = fakeCore(() => [])
    core.drain.onEnded = () => assert.fail('恢复失败后不得登记唤醒')
    await assert.rejects(createHarness({
        tables, core,
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { bindingId: 'binding-crash' })
            await tables.domain.table('outgoing').put('delivery-crash-seed', {
                bindingId: 'binding-crash', sessionId: SESSION_ID, turn: 0, endSeq: 4,
                sourceSeqs: [3], inputRequestIds: ['req-crash'], partIndex: 0, partCount: 1,
                text: '崩溃前的回复', anchorKey: 'anchor-crash', receipt: null, errorCode: null, state: 'sending',
            })
            tables.hooks.beforePut = async () => { throw new Error('development_fake 恢复写失败') }
        },
    }), /恢复写失败/)
    assert.equal(tables.maps.outgoing.get('delivery-crash-seed').state, 'sending')
})

test('凭据与 contextToken 只进 credentials，status 只给身份与计数', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-secret', text: '带锚点' },
        anchorOf('m-secret', { contextToken: 'ctx-value-1' }),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-secret' }], assistants: [{ text: '好' }] })
    await settle(harness.runtime)

    const statusText = JSON.stringify(harness.runtime.status())
    assert.ok(!statusText.includes('ctx-value-1'))
    assert.ok(!statusText.includes('secret-qq'))
    assert.ok(!statusText.includes('session-main-1'))
    assert.deepEqual(Object.keys(channel(harness, 'qq')).sort(), [
        'accountId', 'builtin', 'choices', 'connected', 'errorCode', 'hints', 'label', 'pairAttemptId', 'phase', 'platform', 'qrRevision', 'senderId', 'unknownCount',
    ])

    for (const [, row] of incomingRows(harness)) {
        assert.ok(!('credential' in row))
        assert.ok(!JSON.stringify(row).includes('ctx-value-1'))
    }
    assert.ok(!JSON.stringify([...harness.tables.maps.bindings.values()]).includes('secret-qq'))
    assert.ok(!JSON.stringify(outgoingRows(harness)).includes('ctx-value-1'))

    const stored = [...harness.credentials.records.entries()]
    const anchorRecord = stored.find(([key]) => key !== harness.tables.maps.bindings.get('qq').credentialKey)
    assert.ok(anchorRecord !== undefined)
    assert.match(anchorRecord[0], /^galatea-channels\/anchor-[0-9a-f]{64}$/)
    assert.equal(anchorRecord[1].payload.anchor.contextToken, 'ctx-value-1')
})

test('配对：缺本人身份与默认渠道会话不可用都不写绑定、不连接', async (t) => {
    const ownerless = await createHarness({})
    ownerless.qq.state.pairImpl = async () => {
        const error = new Error('no owner')
        error.code = 'OWNER_UNVERIFIED'
        throw error
    }
    const { attemptId } = await ownerless.runtime.beginPair('qq')
    assert.equal(typeof attemptId, 'string')
    await flush()
    assert.equal(channel(ownerless, 'qq').phase, 'error')
    assert.equal(channel(ownerless, 'qq').errorCode, 'OWNER_UNVERIFIED')
    assert.equal(ownerless.tables.maps.bindings.size, 0)
    assert.equal(ownerless.qq.state.listens.length, 0)
    await ownerless.runtime.close()

    // 扫码期间中枢被清掉：这次配对失败（NO_HUB），零绑定、零连接、零准入。
    const noHub = await createHarness({})
    noHub.qq.state.pairImpl = async () => {
        noHub.core.sessions.setHub(null)
        return [{ platform: 'qq', accountId: 'account-1', senderId: 'owner-1', credential: { cookie: 'c' } }]
    }
    await noHub.runtime.beginPair('qq')
    await flush()
    await flush()
    assert.equal(channel(noHub, 'qq').errorCode, 'NO_HUB')
    assert.equal(noHub.tables.maps.bindings.size, 0)
    assert.equal(noHub.qq.state.listens.length, 0)
    assert.equal(noHub.ingressLog.admits.length, 0)
    await noHub.runtime.close()
    t.diagnostic?.('OWNER_UNVERIFIED 与 NO_HUB 都不形成半连接，也不准入任何 prompt')
})

test('配对：多账户选择精确匹配，connected 只由真实 onReady 决定，凭据键是官方形状', async (t) => {
    const harness = await createHarness({})
    t.after(async () => {
        await harness.runtime.close()
    })
    const pairGate = deferred()
    harness.qq.state.pairImpl = async options => {
        options.onQr('qr-payload-1')
        return pairGate.promise
    }
    const { attemptId } = await harness.runtime.beginPair('qq')
    await flush()
    assert.equal(harness.runtime.qr('qq'), 'qr-payload-1')
    assert.equal(channel(harness, 'qq').phase, 'waiting')
    assert.equal(channel(harness, 'qq').pairAttemptId, attemptId)
    pairGate.resolve([
        { platform: 'qq', accountId: 'account-a', senderId: 'owner-a', credential: { cookie: 'a' } },
        { platform: 'qq', accountId: 'account-b', senderId: 'owner-b', credential: { cookie: 'b' } },
    ])
    await flush()
    await flush()
    const choosing = channel(harness, 'qq')
    assert.equal(choosing.phase, 'choose-account')
    assert.equal(choosing.connected, false)
    assert.deepEqual(choosing.choices, [
        { accountId: 'account-a', senderId: 'owner-a' },
        { accountId: 'account-b', senderId: 'owner-b' },
    ])
    await assert.rejects(
        harness.runtime.selectAccount({ platform: 'qq', attemptId, accountId: 'account-z' }),
        error => error.code === 'ACCOUNT_NOT_SELECTED',
    )
    const selected = await harness.runtime.selectAccount({ platform: 'qq', attemptId, accountId: 'account-b' })
    assert.equal(selected.status, 'selected')
    const binding = harness.tables.maps.bindings.get('qq')
    assert.equal(binding.accountId, 'account-b')
    assert.equal(binding.sessionId, SESSION_ID)
    assert.equal(binding.enabled, true)
    assert.equal('cursor' in binding, false, '配对不写续收位置：官方机器人用不着')
    // 官方 credentialKey builder：scope 固定、id 字母开头
    assert.match(binding.credentialKey, /^galatea-channels\/account-[0-9a-f]{64}$/)
    assert.equal(harness.credentials.records.get(binding.credentialKey).payload.bindingId, binding.bindingId)
    // pair/选择成功不等于连接 ready
    assert.equal(channel(harness, 'qq').phase, 'connecting')
    await flush()
    await flush()
    assert.equal(channel(harness, 'qq').phase, 'connected')
    await assert.rejects(
        harness.runtime.selectAccount({ platform: 'qq', attemptId, accountId: 'account-a' }),
        error => error.code === 'ATTEMPT_NOT_FOUND',
    )
})

test('配对提交窗口取消：只停用本次 exact bindingId，旧授权不动，不开始 listen', async (t) => {
    const gate = deferred()
    let oldKey = null
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            const seeded = await seedBinding(tables, credentials, {})
            oldKey = seeded.credentialKey
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const listensBeforeCommit = harness.qq.state.listens.length
    const oldBinding = harness.tables.maps.bindings.get('qq')
    harness.qq.state.pairImpl = async () => [
        { platform: 'qq', accountId: 'account-new', senderId: 'owner-new', credential: { cookie: 'new' } },
    ]
    let armed = false
    harness.tables.hooks.beforePut = async table => {
        if (table !== 'bindings' || armed) return
        armed = true
        await gate.promise
    }
    const { attemptId } = await harness.runtime.beginPair('qq')
    for (let index = 0; index < 50 && !armed; index += 1) await flush()
    assert.equal(armed, true, '新 binding 持久写入应在窗口内')
    assert.equal(harness.tables.maps.bindings.get('qq').bindingId, oldBinding.bindingId)

    const cancelled = await harness.runtime.cancelPair({ platform: 'qq', attemptId })
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(channel(harness, 'qq').pairAttemptId, null)

    gate.resolve()
    for (let index = 0; index < 50
        && harness.tables.maps.bindings.get('qq').bindingId === oldBinding.bindingId; index += 1) {
        await flush()
    }
    const stored = harness.tables.maps.bindings.get('qq')
    assert.notEqual(stored.bindingId, oldBinding.bindingId)
    assert.equal(stored.enabled, false, '取消后最多停用这条精确的新 bindingId')
    assert.equal(harness.qq.state.listens.length, listensBeforeCommit, '取消后禁止开始新 listen')
    // 旧授权原样保留，新授权只属于新 bindingId
    assert.equal(harness.credentials.records.get(oldKey).payload.bindingId, oldBinding.bindingId)
    assert.match(stored.credentialKey, /^galatea-channels\/account-[0-9a-f]{64}$/)
    assert.equal(harness.credentials.records.get(stored.credentialKey).payload.bindingId, stored.bindingId)
})

test('close 等待在途发送并保存真实回执', async (t) => {
    const gate = deferred()
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    harness.qq.state.sendImpl = async () => gate.promise
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-close', text: '晚回执' },
        anchorOf('m-close'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-close' }], assistants: [{ text: '正在发送' }] })

    void harness.runtime.wake().catch(() => {})
    for (let index = 0; index < 40 && harness.qq.state.sends.length === 0; index += 1) await flush()
    assert.equal(harness.qq.state.sends.length, 1)
    assert.equal(outgoingRows(harness)[0].state, 'sending')
    const listensBeforeClose = harness.qq.state.listens.length

    let closed = false
    const closing = harness.runtime.close().then(() => {
        closed = true
    })
    await flush()
    await flush()
    assert.equal(closed, false, 'close 必须等待在途发送')

    gate.resolve({ kind: 'platform-accepted', platformMessageId: 'pm-late', clientId: 'client-late' })
    await closing
    const [row] = outgoingRows(harness)
    assert.equal(row.state, 'sent')
    assert.deepEqual(row.receipt, { kind: 'platform-accepted', platformMessageId: 'pm-late', clientId: 'client-late' })
    assert.equal(harness.runtime.status().phase, 'closed')
    assert.equal(harness.qq.state.listens.length, listensBeforeClose, '关闭后不得再有新 listen')
    await assert.rejects(harness.runtime.wake(), error => error.code === 'RUNTIME_CLOSED')
    await harness.runtime.close()
})

test('cut 不一致或持久屏障不明时不生成也不发送', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-cut', text: 'cut 检查' },
        anchorOf('m-cut'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-cut' }], assistants: [{ text: '不该发送' }] })

    harness.chat.state.capturedThroughSeqOverride = 0
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0)

    harness.chat.state.capturedThroughSeqOverride = null
    harness.chat.state.flushResult = false
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0)

    harness.chat.state.flushResult = true
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 1)
    assert.ok(harness.chat.state.disposeCalls > 0)
})

test('QQ 超过 4 次回复额度时发出前 4 片、说明接在最后一段文字后面，其余留到对方下一条消息回完后接着发', async (t) => {
    const longText = 'x'.repeat(4500)
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-long', text: '长回复' },
        anchorOf('m-long'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-long' }], assistants: [{ text: longText }] })
    await settle(harness.runtime)
    const sentNow = outgoingRows(harness).filter(row => row.deferred !== true)
    const deferred = () => outgoingRows(harness).filter(row => row.deferred === true)
    assert.equal(harness.qq.state.sends.length, 4)
    assert.deepEqual(sentNow.map(row => row.state), ['sent', 'sent', 'sent', 'sent'])
    assert.equal(sentNow.slice(0, 3).map(row => row.text).join(''), 'x'.repeat(3000))
    assert.ok(sentNow[3].text.startsWith('x'.repeat(1000)), '说明不单占一片')
    assert.match(sentNow[3].text, /还有1 段文字没发；你下一条消息回完后我接着发/)
    assert.deepEqual(deferred().map(row => row.state), ['prepared'])

    // 对方再发一条：先发这一条的回复，再用剩下的额度把留下的两片发完。
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-next', text: '收到' },
        anchorOf('m-next'),
    )
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 4, '新消息还没有回复时不先发留下的片')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-next' }], assistants: [{ text: '好' }] })
    await settle(harness.runtime)
    const after = harness.qq.state.sends.slice(4)
    assert.deepEqual(after.map(send => send.anchor.messageId), ['m-next', 'm-next'])
    assert.equal(after[0].text, '好')
    assert.equal(after[1].text, 'x'.repeat(500))
    assert.deepEqual(deferred().map(row => row.state), ['sent'])
})

test('入站图片：随消息交给准入，准入后与正文一起清空', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const images = [{ mediaType: 'image/png', data: 'AAAA' }]
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-pic', text: '', images },
        anchorOf('m-pic'),
    )
    await settle(harness.runtime)
    const admitted = harness.ingressLog.admits.find(entry => entry.message.messageId === 'm-pic')
    assert.ok(admitted, '图片消息进入准入')
    assert.equal(admitted.message.text, '')
    assert.deepEqual(admitted.message.images, images)
    const row = incomingRows(harness).map(([, item]) => item).find(item => item.platformMessageId === 'm-pic')
    assert.equal(row.state, 'accepted')
    assert.equal(row.text, null)
    assert.equal(row.images, null)
})

for (const withText of [true, false]) {
    test(`入站图片拒收：${withText ? '合并正文与图' : '纯图'}终止整批、通知原渠道，后续原件继续准入`, async t => {
        const harness = await createHarness({
            seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
            runtime: { mergeTextMs: 2000, mergeImageMs: 30000 },
            async admit(message, binding, splice) {
                if (message.images?.length > 0) throw new IngressError('ATTACHMENT_INVALID', '图片损坏')
                const original = splice(message.messageId, message.text)
                return { status: 'accepted', sessionId: binding.sessionId, requestId: `req-${message.messageId}`, messageId: original.id, seq: original.seq }
            },
        })
        t.after(() => harness.runtime.close())
        await settle(harness.runtime)
        const send = (messageId, text, images) => listenOptions(harness.qq.state).onMessage(
            { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text, images },
            anchorOf(messageId),
        )
        if (withText) await send('input-text', '请看这张图')
        await send('input-image', '', [{ mediaType: 'image/png', data: 'AAAA' }])
        harness.advance(31_000)
        await settle(harness.runtime)
        await waitFor(() => harness.qq.state.sends.length === 1, '原渠道收到图片拒收提示')
        const [notice] = harness.qq.state.sends
        assert.equal(notice.anchor.messageId, 'input-image')
        assert.match(notice.text, withText ? /含文字和图片.*图片损坏.*连同文字一起重发/ : /图片未能送达.*图片损坏.*检查图片或分批重发/)
        const rows = () => incomingRows(harness).map(([, row]) => row)
        assert.deepEqual(rows().map(row => row.state), withText ? ['conflict', 'conflict'] : ['conflict'])

        await send('later', '后面的消息')
        harness.advance(31_000)
        await settle(harness.runtime)
        assert.deepEqual(harness.ingressLog.admits.map(({ message }) => message.messageId), [withText ? 'input-text' : 'input-image', 'later'])
        assert.equal(rows().find(row => row.platformMessageId === 'later').state, 'accepted')
        assert.equal(harness.qq.state.sends.length, 1)
    })
}

test('合并准入配置：用户按平台配的 > 用户全局配置 > 适配器声明', async (t) => {
    for (const [overrides, waitMs] of [
        [{}, 6000],
        [{ mergeUserSet: true }, 2000],
        [{ mergeUserSet: true, mergeOverrideMs: { qq: 4000 } }, 4000],
    ]) {
        const harness = await createHarness({
            seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
            runtime: { mergeTextMs: 2000, mergeImageMs: 30000, ...overrides },
        })
        t.after(() => harness.runtime.close())
        harness.qq.platform.mergeTextMs = 6000
        await settle(harness.runtime)
        await listenOptions(harness.qq.state).onMessage(
            { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-user', text: '连发的一句' },
            anchorOf('m-user'),
        )
        harness.advance(waitMs - 500)
        await settle(harness.runtime)
        assert.equal(harness.ingressLog.admits.length, 0, `${waitMs}ms 到点前不准入`)
        harness.advance(1000)
        await settle(harness.runtime)
        assert.deepEqual(harness.ingressLog.admits.map(({ message }) => message.text), ['连发的一句'])
    }
})

test('合并准入：安静期内的连续消息合成一条准入，只回复一次，锚定最后一条', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { mergeTextMs: 2000, mergeImageMs: 30000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const send = (messageId, text) => listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
        anchorOf(messageId),
    )
    await send('m-a', '第一句')
    await send('m-b', '第二句')
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 0, '安静期内不准入')
    harness.advance(2500)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1, '两条合成一次准入')
    const [admitted] = harness.ingressLog.admits
    assert.equal(admitted.message.messageId, 'm-a')
    assert.equal(admitted.message.text, '第一句\n第二句')
    const rows = Object.fromEntries(incomingRows(harness).map(([, row]) => [row.platformMessageId, row]))
    assert.equal(rows['m-a'].state, 'accepted')
    assert.equal(rows['m-b'].state, 'accepted')
    assert.equal(rows['m-b'].mergedInto !== undefined, true)
    assert.equal(rows['m-b'].requestId, rows['m-a'].requestId)
    assert.ok(rows['m-a'].admittedFingerprint)

    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '一起回答' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 1, '只回复一次')
    assert.equal(harness.qq.state.sends[0].text, '一起回答')
    assert.equal(harness.qq.state.sends[0].anchor.messageId, 'm-b', '锚定这组最后一条')
})

test('合并准入的总上限：一直有新的来就一直顺延，但从第一条起到了上限就先准入', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { mergeTextMs: 30_000, mergeImageMs: 30_000, mergeCapMs: 120_000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const send = (messageId, text) => listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
        anchorOf(messageId),
    )
    // 每 25 秒来一条：安静期一直被顺延。
    for (const [index, id] of ['c-1', 'c-2', 'c-3', 'c-4', 'c-5'].entries()) {
        if (index > 0) harness.advance(25_000)
        await send(id, `第${index + 1}句`)
        await settle(harness.runtime)
        assert.equal(harness.ingressLog.admits.length, 0, `第 ${index + 1} 条到时还在攒`)
    }
    // 第一条之后 100 秒；再过 20 秒到 2 分钟上限，不等最后一条之后的 30 秒安静期。
    harness.advance(20_000)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1, '到上限就合成一条准入')
    assert.equal(harness.ingressLog.admits[0].message.text, ['第1句', '第2句', '第3句', '第4句', '第5句'].join('\n'))
})

test('会话忙时一直有新的来：从第一条算起 90 秒就准入；不忙时照安静期等', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        // 安静期设得很长：只有忙时的 90 秒封顶能让它提前准入。
        runtime: { mergeTextMs: 200_000, mergeImageMs: 200_000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const send = (messageId, text) => listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
        anchorOf(messageId),
    )
    await send('m-idle', '不忙时说的')
    harness.advance(91_000)
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 0, '不忙：照安静期等，90 秒不算数')
    harness.advance(110_000)
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1)

    harness.runtime.markSessionBusy(SESSION_ID, true)
    await send('m-busy', '忙时说的')
    harness.advance(60_000)
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1, '还没到 90 秒')
    harness.advance(31_000)
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 2, '忙时从第一条算起 90 秒就准入，进队按到达先后排')
})

test('会话一轮里准入用户本人的话：插进正在跑的这一轮（steer），不忙时照常排成新的一轮', async (t) => {
    const time = { now: Date.parse('2026-03-14T14:32:00+08:00') }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const send = (messageId, text) => listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
        anchorOf(messageId),
    )
    // 会话不忙：照常准入，不给提示。
    await send('m-idle', '不忙时说的')
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1)
    assert.equal(harness.ingressLog.admits[0].message.steer, undefined, '会话不忙：排成新的一轮')

    // 会话跑着一轮：用户本人的话也照常准入，同时给会话一条提示。
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await send('m-busy', '先帮我看一下这个')
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 2, '忙时也照常准入')
    assert.equal(harness.ingressLog.admits[1].message.steer, true, '会话跑着一轮：插进这一轮')
})

test('插进正在跑的一轮的话：那一轮整条写不发、也没中途回他，记一笔账（会话、哪一轮、原话开头），只记一次；中途回过的不记', async (t) => {
    const records = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, recordSteered: (entry) => { records.push(entry) } },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const send = (messageId, text) => listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
        anchorOf(messageId),
    )
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await send('m-ok', '好的')
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits[0].message.steer, true)
    assert.equal(incomingRows(harness).find(([, row]) => row.platformMessageId === 'm-ok')[1].steered, true, '收件表记下插进了那一轮')
    harness.runtime.markSessionBusy(SESSION_ID, false)
    const first = harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-ok', text: '好的' }], reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }] })
    await settle(harness.runtime)
    assert.equal(records.length, 1)
    assert.equal(records[0].sessionId, SESSION_ID)
    assert.equal(records[0].turn, first.turn)
    assert.equal(records[0].excerpt, '好的')
    assert.equal(harness.qq.state.sends.length, 0, '不发')
    await settle(harness.runtime)
    assert.equal(records.length, 1, '同一条只记一次')
    assert.equal(incomingRows(harness).find(([, row]) => row.platformMessageId === 'm-ok')[1].steerNoted, true)

    // 中途用 assistant_channel_send 回过他（中途发送记着他那条的请求号）：不记。
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await send('m-asked', '还要多久')
    await settle(harness.runtime)
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '大概十分钟' })).status, 'sent')
    const pushed = outgoingRows(harness).find(row => row.push === true)
    assert.ok(pushed !== undefined && pushed.inputRequestIds.includes('req-m-asked'), '中途发送记着他那条的请求号')
    harness.runtime.markSessionBusy(SESSION_ID, false)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-asked', text: '还要多久' }], reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }] })
    await settle(harness.runtime)
    assert.equal(records.length, 1, '中途回过的不记')

    // 一轮里先后插进两条，中途只回了一次（中途发送只记最近一条的请求号）：两条都算回过。
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await send('m-a', '第一句')
    await settle(harness.runtime)
    await send('m-b', '第二句')
    await settle(harness.runtime)
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '两句都收到' })).status, 'sent')
    harness.runtime.markSessionBusy(SESSION_ID, false)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a', text: '第一句' }, { rpcId: 'req-m-b', text: '第二句' }], reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }] })
    await settle(harness.runtime)
    assert.equal(records.length, 1, '中途发送在两条之后：都算回过')
})

test('渠道代为放进来的话（relayed）在会话一轮里不插进这一轮：那不是用户本人说的话', async (t) => {
    const time = { now: Date.parse('2026-03-14T14:32:00+08:00') }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'relay:forwarded-1', text: '代为放进来的内容' },
        anchorOf('relay:forwarded-1'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1)
    assert.equal(harness.ingressLog.admits[0].message.relayed, true)
    assert.equal(harness.ingressLog.admits[0].message.steer, undefined, '照旧排成新的一轮')
})

test('会话空闲时说的第一句：上游在准入中同步开了一轮，不算插进这一轮、到点也不回“收到了”', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        // 真实上游：`ingress.admit` 还没返回时，准入本身已经把这一轮开起来了（`turn/start` 先到）。
        // 这份假准入照做，守住“准入之后再看忙不忙会把空闲时说的第一句也当成排在后面”那条路。
        admit: async (message, binding, spliceOne) => {
            harness.runtime.markSessionBusy(SESSION_ID, true)
            const original = spliceOne(message.messageId, message.text)
            return { status: 'accepted', sessionId: SESSION_ID, requestId: `req-${message.messageId}`, messageId: original.id, seq: original.seq }
        },
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-idle', text: '空闲时说的第一句' },
        anchorOf('m-idle'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1)
    assert.equal(harness.ingressLog.admits[0].message.steer, undefined, '准入前会话是空闲的：排成新的一轮')
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(outgoingRows(harness).filter(row => row.system === 'busy').length, 0, '到点也不回“收到了”')
})

test('结果不明后重试的准入（已经记着请求号）不插进这一轮：那条可能早被某一轮领走了', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    let attempts = 0
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        // 第一次准入结果不明，原件留着请求号；下一次 wake 用同一身份重试。
        admit: async (message, binding, spliceOne) => {
            attempts += 1
            if (attempts === 1) return { status: 'unknown', sessionId: SESSION_ID, requestId: `req-${message.messageId}` }
            const original = spliceOne(message.messageId, message.text)
            return { status: 'accepted', sessionId: SESSION_ID, requestId: `req-${message.messageId}`, messageId: original.id, seq: original.seq }
        },
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-unknown', text: '结果不明的那条' },
        anchorOf('m-unknown'),
    )
    // 发言记录在锁外落定后才唤醒对账；先让这次唤醒在合并安静期内跑完。
    await settle(harness.runtime)
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await flush()
    assert.equal(attempts, 1)
    assert.equal(incomingRows(harness).filter(([, row]) => row.platformMessageId === 'm-unknown')[0][1].state, 'unknown')
    // 重试时会话正在一轮里：保存的请求号说明已经准入过一次，不再提示。
    harness.runtime.markSessionBusy(SESSION_ID, true)
    time.now += 1000
    await harness.runtime.wake(SESSION_ID)
    await flush()
    assert.equal(harness.ingressLog.admits.length, 2, '结果不明的那条重试了一次')
    assert.equal(harness.ingressLog.admits[1].message.steer, undefined, '重试的那条不插')
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(outgoingRows(harness).filter(row => row.system === 'busy').length, 0)
})

test('话在会话的一轮里排了 10 分钟还没交进去：渠道先回一句“收到了”，一次等待只说一次', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const busyNotes = () => outgoingRows(harness).filter(row => row.system === 'busy')
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-busy', text: '帮我看看这个' },
        anchorOf('m-busy'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1, '忙时也照常准入')
    assert.equal(busyNotes().length, 0, '还没到点，不说')
    time.now += 9 * 60_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(busyNotes().length, 0, '9 分钟还不到点')

    time.now += 60_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(busyNotes().length, 1)
    assert.equal(busyNotes()[0].text, BUSY_NOTICE)
    const [sent] = harness.qq.state.sends.slice(-1)
    assert.equal(sent.text, BUSY_NOTICE)
    assert.equal(sent.anchor.messageId, 'm-busy', '回在用户这条消息上')

    // 再 wake 也不再说一遍。
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(busyNotes().length, 1)
})

test('到点时这条还没被会话领走：中间这一轮结束、又开了别的一轮，也照回“收到了”', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-busy', text: '问一句' },
        anchorOf('m-busy'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    // 这一轮结束了，紧接着又开了一轮，但都没有把这条原话领走：上游收件箱里还排着，到点照样回一句。
    harness.runtime.markSessionBusy(SESSION_ID, false)
    harness.chat.addTurn({ assistants: [{ text: '先做完了手头这件事' }] })
    time.now += 1000
    harness.runtime.markSessionBusy(SESSION_ID, true)
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    const busyNotes = outgoingRows(harness).filter(row => row.system === 'busy')
    assert.equal(busyNotes.length, 1)
    assert.equal(busyNotes[0].text, BUSY_NOTICE)
    assert.ok(harness.qq.state.sends.some(send => send.text === BUSY_NOTICE && send.anchor.messageId === 'm-busy'))
})

test('到点前这条已经被某一轮领走（会话里有它的 user/message）：不回“收到了”', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-busy', text: '问一句' },
        anchorOf('m-busy'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    // 下一轮把这条原话领走了：会话里已经有它的 user/message。
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-busy' }], assistants: [{ text: '在处理了' }] })
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(outgoingRows(harness).filter(row => row.system === 'busy').length, 0)
})

test('同一轮里连发两条、分开准入：到点只回一句“收到了”', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const send = async (messageId, text) => {
        await listenOptions(harness.qq.state).onMessage(
            { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
            anchorOf(messageId),
        )
        time.now += 2500
        await harness.runtime.wake(SESSION_ID)
        await settle(harness.runtime)
    }
    // 同一轮里用户先发一条，等它准入之后又发一条：两条分开准入。
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await send('m-1', '第一条')
    await send('m-2', '第二条')
    assert.equal(harness.ingressLog.admits.length, 2, '两条分开准入')
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    await waitFor(() => outgoingRows(harness).filter(row => row.system === 'busy').length > 0, '到点回“收到了”')
    // 让另一条的后台判断也跑完：同一说明键已经发过，不再发第二遍。
    await settle(harness.runtime)
    assert.equal(outgoingRows(harness).filter(row => row.system === 'busy').length, 1)
    assert.equal(harness.qq.state.sends.filter(item => item.text === BUSY_NOTICE).length, 1)
})

test('忙碌标记挂了超过一小时、宿主说会话没在跑：不算忙、报 channels/busy-stale、标记清掉', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const reports = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        // 宿主能列出会话：这个会话不在跑（turn/end 丢了）。
        sessionList: async () => ({ items: [{ sessionId: SESSION_ID, running: false }] }),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
            report: (kind, detail) => { reports.push({ kind, ...detail }) },
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    harness.runtime.markSessionBusy(SESSION_ID, true)
    // 一轮跑了一个小时以上还没等到 turn/end：标记超过阈值，向宿主核实。
    time.now += 61 * 60_000
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-1', text: '第一条' },
        anchorOf('m-1'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1)
    assert.equal(harness.ingressLog.admits[0].message.steer, undefined, '宿主说没在跑：不插进这一轮')
    const stale = reports.filter(item => item.kind === 'channels/busy-stale')
    assert.equal(stale.length, 1)
    assert.equal(stale[0].sessionId, SESSION_ID)
    assert.match(stale[0].text, /忙碌标记挂了 61 分钟/)
    assert.match(stale[0].text, /turn\/end 丢了/)
    assert.equal(harness.hostCalls.list, 1)
    // 标记清掉了：第二条再来不会再向宿主要核实，也不会再报一条。
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-2', text: '第二条' },
        anchorOf('m-2'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 2)
    assert.equal(harness.hostCalls.list, 1, '标记已经清掉，不再核实')
    assert.equal(reports.filter(item => item.kind === 'channels/busy-stale').length, 1)
    assert.equal(harness.ingressLog.admits[1].message.steer, undefined)
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(outgoingRows(harness).filter(row => row.system === 'busy').length, 0, '不算忙，到点也不回“收到了”')
})

test('忙碌标记挂了超过一小时、宿主说会话还在跑：长轮照样算忙，照常插进这一轮、到点照回“收到了”', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const reports = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        sessionList: async () => ({ items: [{ sessionId: SESSION_ID, running: true }] }),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
            report: (kind, detail) => { reports.push({ kind, ...detail }) },
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    harness.runtime.markSessionBusy(SESSION_ID, true)
    time.now += 61 * 60_000
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-busy', text: '问一句' },
        anchorOf('m-busy'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1)
    assert.equal(harness.ingressLog.admits[0].message.steer, true, '宿主说还在跑：还算忙，插进这一轮')
    assert.equal(harness.hostCalls.list, 1)
    assert.equal(reports.filter(item => item.kind === 'channels/busy-stale').length, 0)
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    // 发送在后台：等真发出去，不只等发件记录出现。
    await waitFor(() => harness.qq.state.sends.filter(item => item.text === BUSY_NOTICE).length === 1, '到点回“收到了”')
    assert.equal(outgoingRows(harness).filter(row => row.system === 'busy').length, 1)
})

test('准入之后会话已经中途回过话：不再回“收到了”', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-busy', text: '问一句' },
        anchorOf('m-busy'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    const pushed = await harness.runtime.push({ sessionId: SESSION_ID, text: '在看了，稍等' })
    assert.equal(pushed.status, 'sent')
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(outgoingRows(harness).filter(row => row.system === 'busy').length, 0)
    assert.equal(harness.qq.state.sends.at(-1).text, '在看了，稍等')
})

test('“收到了”发不出去：报一条 channels/busy-notice-failed', async (t) => {
    const time = { now: Date.parse('2026-03-14T15:00:00+08:00') }
    const records = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: {
            now: () => time.now,
            mergeTextMs: 2000,
            mergeImageMs: 30000,
            busyNoticeMs: 600_000,
            qqRelayWindowMs: 50 * 60_000,
            report: (kind, detail) => { records.push({ kind, ...detail }) },
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    harness.runtime.markSessionBusy(SESSION_ID, true)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-busy', text: '问一句' },
        anchorOf('m-busy'),
    )
    time.now += 2500
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    harness.qq.state.sendImpl = async () => {
        throw Object.assign(new Error('还没连上'), { code: 'OFFLINE', notSent: true })
    }
    time.now += 600_000
    await harness.runtime.wake(SESSION_ID)
    await settle(harness.runtime)
    const failed = records.filter(item => item.kind === 'channels/busy-notice-failed')
    assert.equal(failed.length, 1)
    assert.equal(failed[0].sessionId, SESSION_ID)
    assert.equal(failed[0].data.subject, harness.tables.maps.bindings.get('qq').bindingId, 'subject 是绑定号，不是准入键')
    assert.match(failed[0].text, /排了 10 分钟/)
    assert.match(failed[0].text, /failed/)
})

test('合并准入：只有图片时等更久，随后的文字与图片一起准入', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { mergeTextMs: 2000, mergeImageMs: 30000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const images = [{ mediaType: 'image/png', data: 'AAAA' }]
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-pic', text: '', images },
        anchorOf('m-pic'),
    )
    harness.advance(10000)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 0, '只有图片时 10 秒仍在等文字')
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-txt', text: '这是哪里' },
        anchorOf('m-txt'),
    )
    harness.advance(2500)
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1)
    assert.equal(harness.ingressLog.admits[0].message.text, '这是哪里')
    assert.deepEqual(harness.ingressLog.admits[0].message.images, images)
})

test('等待标记：不发送；到期无新消息时提醒助手，回复锚定对方最后一条', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { waitTimeoutMs: 180000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-half', text: '我跟你说' },
        anchorOf('m-half'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-half' }], reply: { kind: 'wait' }, assistants: [{ text: '[等待]' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0, '等待标记不发送')
    const [wait] = outgoingRows(harness)
    assert.equal(wait.kind, 'wait')
    assert.equal(wait.waitState, 'waiting')

    harness.advance(181000)
    await settle(harness.runtime)
    const nudge = harness.ingressLog.admits.find(entry => entry.message.messageId.startsWith('wait-timeout:'))
    assert.ok(nudge, '到期后提醒助手')
    assert.match(nudge.message.text, /请现在正常回复/)
    assert.equal(outgoingRows(harness).find(row => row.kind === 'wait').waitState, 'nudged')

    harness.chat.addTurn({ inputs: [{ rpcId: `req-${nudge.message.messageId}` }], assistants: [{ text: '好，你说' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 1)
    assert.equal(harness.qq.state.sends[0].text, '好，你说')
    assert.equal(harness.qq.state.sends[0].anchor.messageId, 'm-half', '锚定对方最后一条真实消息')
})

test('等待标记：期间来了新消息就作废，不再提醒', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { waitTimeoutMs: 180000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const send = (messageId, text) => listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
        anchorOf(messageId),
    )
    await send('m-1', '我跟你说')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-1' }], reply: { kind: 'wait' }, assistants: [{ text: '【等待】' }] })
    await settle(harness.runtime)
    harness.advance(1000)
    await send('m-2', '今天特别累')
    await settle(harness.runtime)
    harness.advance(200000)
    await settle(harness.runtime)
    assert.equal(outgoingRows(harness).find(row => row.kind === 'wait').waitState, 'superseded')
    assert.equal(harness.ingressLog.admits.some(entry => entry.message.messageId.startsWith('wait-timeout:')), false)
})

test('留到下一条消息补发的片：对方之后从桌面发过消息就不再补发，也不当作未送达告诉助手', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, mainTurnReplies: true },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-1', text: '画三张' },
        anchorOf('m-1'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-1' }], assistants: [{ text: '开始处理' }] })
    await settle(harness.runtime)
    harness.advance(51 * 60_000)
    // 中枢里程序放进来的一轮（没有渠道输入）：按去向发到手机，QQ 那条消息的回复窗口过了，留到对方下一条消息之后。
    harness.chat.addTurn({ inputs: [{ rpcId: 'bg-1', text: '【后台一轮】处理好了', source: { kind: 'work', deliveryKey: 'bg-1' } }], assistants: [{ text: '三张处理好了' }] })
    await settle(harness.runtime)
    assert.deepEqual(outgoingRows(harness).filter(row => row.deferred === true).map(row => row.text), ['三张处理好了'])
    // 桌面上说的这一轮本来也发到手机；这条只看留待片补不补发，给它 {to:'none'} 不外发。
    harness.chat.addTurn({ inputs: [{ rpcId: 'desktop-rpc-1', text: '在电脑上看到了' }], assistants: [{ text: '好' }], route: { to: 'none' } })
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-2', text: '在吗' },
        anchorOf('m-2'),
    )
    await settle(harness.runtime)
    const admitted = harness.ingressLog.admits.find(entry => entry.message.messageId === 'm-2')
    assert.doesNotMatch(admitted.message.text, /渠道提示/)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-2' }], assistants: [{ text: '在' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), ['开始处理', '在'])
    const dropped = outgoingRows(harness).find(row => row.deferred === true)
    assert.equal(dropped.state, 'failed')
    assert.equal(dropped.errorCode, 'SEEN_ON_DESKTOP')
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-3', text: '再问一句' },
        anchorOf('m-3'),
    )
    await settle(harness.runtime)
    assert.doesNotMatch(harness.ingressLog.admits.find(entry => entry.message.messageId === 'm-3').message.text, /渠道提示/)
})

test('同一会话还绑定了微信：微信上的消息不算桌面输入，留待的 QQ 片照常补发', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
            await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' })
        },
        runtime: { qqRelayWindowMs: 50 * 60_000, mainTurnReplies: true },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const fromQQ = (messageId) => listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-qq', conversationId: 'owner-qq', senderId: 'owner-qq', messageId, text: 'QQ' },
        anchorOf(messageId),
    )
    await fromQQ('q-1')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-q-1' }], assistants: [{ text: '开始处理' }] })
    await settle(harness.runtime)
    harness.advance(51 * 60_000)
    // 中枢里程序放进来的一轮（没有渠道输入）：按去向发到手机，QQ 那条消息的回复窗口过了，留到对方下一条消息之后。
    harness.chat.addTurn({ inputs: [{ rpcId: 'bg-1', text: '【后台一轮】处理好了', source: { kind: 'work', deliveryKey: 'bg-1' } }], assistants: [{ text: '处理好了' }] })
    await settle(harness.runtime)
    await listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'w-1', text: '微信' },
        anchorOf('w-1', { contextToken: 'ct-w-1' }),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-w-1' }], assistants: [{ text: '微信上回你' }] })
    await settle(harness.runtime)
    await fromQQ('q-2')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-q-2' }], assistants: [{ text: '在' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), ['开始处理', '在', '处理好了'])
})

test('中途发送 prefer 微信：微信还在上下文里就先走微信，即使 QQ 更新、还有额度；微信过期后照常选路', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
            await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' })
        },
        runtime: { qqRelayWindowMs: 50 * 60_000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'w-1', text: '微信' },
        anchorOf('w-1', { contextToken: 'ct-w-1' }),
    )
    await settle(harness.runtime)
    harness.advance(60_000)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-qq', conversationId: 'owner-qq', senderId: 'owner-qq', messageId: 'q-1', text: 'QQ' },
        anchorOf('q-1'),
    )
    await settle(harness.runtime)
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '外部调用方的进度', prefer: 'weixin' })).platform, 'weixin')
    const weixinBinding = [...harness.tables.maps.bindings.values()].find(row => row.platform === 'weixin').bindingId
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '维护通知', prefer: 'weixin', avoid: [weixinBinding] })).platform, 'qq',
        'avoid 掉的绑定不用：选路在其余能送达的里挑')
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '中枢的话' })).platform, 'qq', '不指定时照旧 QQ 优先')
    harness.advance(25 * 60 * 60_000)
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '过期以后', prefer: 'weixin' })).status, 'unavailable', '微信过期、QQ 窗口也过了：发不出去，由调用方另行转交')
})

test('未送达说明：发送失败的回复附给会话（不接在对方的话后面）；这一轮正常结束、模型跑过才算告诉了；说过不再附', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    const send = (messageId, text) => options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
        anchorOf(messageId),
    )
    await send('m-a', '画一张')
    await settle(harness.runtime)
    const accept = harness.qq.state.sendImpl
    harness.qq.state.sendImpl = async () => {
        throw Object.assign(new Error('rejected'), { code: 'SEND_REJECTED', definitelyRejected: true })
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '第二轮结果好了，一共有三张。' }] })
    await settle(harness.runtime)
    assert.deepEqual(outgoingRows(harness).map(row => [row.state, row.errorCode, typeof row.failedAt]), [['failed', 'SEND_REJECTED', 'number']])
    harness.qq.state.sendImpl = accept

    const notice = harness.core.noticeOf(SESSION_ID)
    assert.match(notice, /^（渠道提示，不是对方说的：下面这些确定没有送到/)
    assert.match(notice, /第 \d+ 轮回复（QQ，SEND_REJECTED）：「第二轮结果好了，一共有三张。…」/)
    const rejected = () => outgoingRows(harness).find(row => row.errorCode === 'SEND_REJECTED')
    assert.equal(rejected().reportedAt, undefined, '附上了还没交到，不算告诉了')

    await send('m-b', '没收到')
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.find(entry => entry.message.messageId === 'm-b').message.text, '没收到', '不接在对方的话后面')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-b' }], assistants: [{ text: '我重发一次' }] })
    // 核心在这一轮正常结束、模型跑过以后才算交到（失败的轮核心不调，提示留着）。
    harness.core.takeNotices(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.at(-1).text, '我重发一次')
    assert.ok(rejected().reportedAt > 0, '交到了才记告诉了')
    assert.equal(harness.core.noticeOf(SESSION_ID), null, '说过的不再附')
})

test('未送达说明：结果不明的单独说“可能已经送到”，不和确定没送到的混在一起，也不报错误码', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    const send = (messageId, text) => options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
        anchorOf(messageId),
    )
    await send('m-a', '讲讲')
    await settle(harness.runtime)
    const accept = harness.qq.state.sendImpl
    harness.qq.state.sendImpl = async () => {
        throw Object.assign(new Error('no reply'), { code: 'SEND_FAILED', resultUnknown: true })
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '很长的一段说明，发出去没等到回音。' }] })
    await settle(harness.runtime)
    assert.deepEqual(outgoingRows(harness).map(row => row.state), ['unknown'])
    harness.qq.state.sendImpl = accept

    const text = harness.core.noticeOf(SESSION_ID)
    assert.match(text, /可能已经送到对方手机；重发前先想一想/)
    assert.match(text, /第 \d+ 轮回复（QQ，结果不明）：「很长的一段说明/)
    assert.doesNotMatch(text, /确定没有送到|SEND_FAILED/)
})

/** 一片发出后没等到确认（结果不明），记下平台给的“晚到结果”回调。 */
async function unknownThenLate(t) {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    const say = async (messageId, text) => {
        await options.onMessage(
            { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
            anchorOf(messageId),
        )
        await settle(harness.runtime)
    }
    await say('m-a', '讲讲')
    const accept = harness.qq.state.sendImpl
    const late = []
    harness.qq.state.sendImpl = async (request) => {
        late.push(request.onLateResult)
        throw Object.assign(new Error('no reply'), { code: 'SEND_FAILED', resultUnknown: true })
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '很长的一段说明，发出去没等到回音。' }] })
    await settle(harness.runtime)
    harness.qq.state.sendImpl = accept
    assert.deepEqual(outgoingRows(harness).map(row => row.state), ['unknown'])
    assert.equal(typeof late[0], 'function', '平台拿到了晚到结果的回调')
    const admitted = messageId => harness.ingressLog.admits.find(entry => entry.message.messageId === messageId).message.text
    // 附给会话的提示（没有时为 null）；`take` 模拟这个会话的一轮正常结束、提示交到了。
    const notice = () => harness.core.noticeOf(SESSION_ID)
    const take = async () => {
        harness.core.takeNotices(SESSION_ID)
        await settle(harness.runtime)
    }
    return { harness, say, report: async (result) => { late[0](result); await settle(harness.runtime) }, admitted, notice, take }
}

test('晚到的结果：还没告诉会话时平台补回“发出了”——改记已发出（带回执），不进未送达说明，Watchdog 也看不到', async (t) => {
    const { harness, say, report, admitted, notice } = await unknownThenLate(t)
    await report({ status: 'sent', platformMessageId: 'pm-late' })
    const [row] = outgoingRows(harness)
    assert.equal(row.state, 'sent')
    assert.deepEqual(row.receipt, { kind: 'platform-accepted', platformMessageId: 'pm-late', clientId: null })
    assert.equal(row.failedAt, undefined)
    assert.deepEqual(harness.runtime.undelivered(), [])
    assert.equal(notice(), null, '还没交到的那条"可能已经送到"撤掉了')
    await say('m-b', '嗯')
    assert.equal(admitted('m-b'), '嗯')
})

test('晚到的结果：还没告诉会话时平台补回“没发出”——改记确定没发出，附给会话的提示改成“确定没有送到”', async (t) => {
    const { harness, report, notice } = await unknownThenLate(t)
    assert.match(notice(), /可能已经送到/)
    await report({ status: 'failed', code: 'BRIDGE_NOT_SENT' })
    assert.deepEqual(outgoingRows(harness).map(row => [row.state, row.errorCode]), [['failed', 'BRIDGE_NOT_SENT']])
    assert.match(notice(), /确定没有送到对方手机[\s\S]*第 \d+ 轮回复（QQ，BRIDGE_NOT_SENT）/)
    assert.doesNotMatch(notice(), /可能已经送到/)
})

test('晚到的结果：已经告诉会话“可能已经送到”后才补回“发出了”——改记已发出，附给会话补一句后来确认送到了，只说一次', async (t) => {
    const { harness, report, notice, take } = await unknownThenLate(t)
    assert.match(notice(), /可能已经送到对方手机/)
    await take()
    assert.equal(notice(), null)
    await report({ status: 'sent', platformMessageId: 'pm-late' })
    assert.equal(outgoingRows(harness).find(row => row.text.startsWith('很长的一段')).state, 'sent')
    assert.deepEqual(harness.runtime.undelivered(), [])
    assert.match(notice(), /^（渠道提示，不是对方说的：下面这些之前说结果不明，后来有了确定结果。）\n- 第 \d+ 轮回复（QQ）：「很长的一段说明，发出去没等到回音。…」之前说结果不明，后来确认已经送到对方手机，不用重发。$/)
    await take()
    assert.equal(notice(), null, '说过的不再附')
    assert.equal(outgoingRows(harness).find(row => row.text.startsWith('很长的一段')).lateNote, undefined)
})

test('出站图片：回复中的本机图片引用拆成图片片发送；文件缺失时选路改成位置文字', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'channel-reply-'))
    const picture = join(dir, 'cat.png')
    await writeFile(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]))
    const missing = join(dir, 'gone.png')
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-draw', text: '画只猫' },
        anchorOf('m-draw'),
    )
    await settle(harness.runtime)
    // QQ 上全部文字合成一片放在最前，图片随后各占一片：文字 + 两张图共 3 片。
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-draw' }], assistants: [{ text: `处理好了：\n![猫](${picture})\n还有一张 ![丢失](${missing})` }] })
    await settle(harness.runtime)
    const sends = harness.qq.state.sends
    assert.equal(sends.length, 3)
    assert.equal(sends[0].text, '处理好了：\n\n还有一张')
    assert.equal(sends[1].image.mediaType, 'image/png')
    assert.equal(sends[1].image.path, picture)
    assert.equal(sends[2].image, undefined)
    assert.equal(sends[2].text, `（图片在电脑上：${missing}）`)
    const rows = outgoingRows(harness).sort((left, right) => left.partIndex - right.partIndex)
    assert.deepEqual(rows.map(row => row.kind ?? 'text'), ['text', 'image', 'text'])
    assert.match(rows[2].routeNote, /文件不存在，只发了它在电脑上的位置/)
    assert.ok(rows.every(row => row.state === 'sent'))
})

test('QQ 片数：图片前后的文字合成一片，一段文字加三张图正好一次发完', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'channel-reply-'))
    const pictures = []
    for (const name of ['b2', 'b3', 'bc']) {
        const path = join(dir, `${name}.png`)
        await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]))
        pictures.push(path)
    }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-three', text: '发我看看' },
        anchorOf('m-three'),
    )
    await settle(harness.runtime)
    const text = `三张都处理好了。\n\n${pictures.map(path => `![图](${path})`).join('\n')}\n\n都在这里了。`
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-three' }], assistants: [{ text }] })
    await settle(harness.runtime)
    const sends = harness.qq.state.sends
    assert.equal(sends.length, 4)
    assert.equal(sends[0].text, '三张都处理好了。\n\n都在这里了。')
    assert.deepEqual(sends.slice(1).map(send => send.image.path), pictures)
    assert.deepEqual(outgoingRows(harness).filter(row => row.deferred === true), [])
})

test('拼图：一条回复里相邻的几张图拼成一张无损大图，按顺序编号，同一批重试得到同一个文件', async (t) => {
    const { default: sharp } = await import('sharp')
    const dir = await mkdtemp(join(tmpdir(), 'channel-compose-'))
    const pictures = []
    for (const [index, size] of [[1, [300, 600]], [2, [400, 600]], [3, [150, 300]]].entries()) {
        const path = join(dir, `x${index}.png`)
        await sharp({ create: { width: size[1][0], height: size[1][1], channels: 3, background: { r: 40 * index, g: 90, b: 160 } } }).png().toFile(path)
        pictures.push(path)
    }
    const compositeDir = join(dir, 'composites')
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { compositeDir },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-compose', text: '发我看看' },
        anchorOf('m-compose'),
    )
    await settle(harness.runtime)
    const text = `三张都处理好了。\n\n${pictures.map(path => `![图](${path})`).join('\n')}`
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-compose' }], assistants: [{ text }] })
    await settle(harness.runtime)
    const sends = harness.qq.state.sends
    assert.equal(sends.length, 2)
    assert.equal(sends[0].text.trim(), '三张都处理好了。')
    const composite = sends[1].image.path
    assert.ok(composite.startsWith(compositeDir))
    // 等高排成一行：最高 600，第三张从 300 放大到 600、宽 300；原图不缩小。
    const meta = await sharp(composite).metadata()
    assert.equal(meta.format, 'png')
    assert.equal(meta.height, 600 + 24 * 2)
    assert.equal(meta.width, 300 + 400 + 300 + 24 * 4)
    assert.equal((await import('../compose.js')).composeImages.length, 3)
    const again = await (await import('../compose.js')).composeImages(pictures, compositeDir, { maxBytes: 10 * 1024 * 1024 })
    assert.deepEqual(again, [composite])
    const tight = await (await import('../compose.js')).composeImages(pictures, join(dir, 'tight'), { maxBytes: 1 })
    assert.deepEqual(tight, pictures, '放不下时拆开，拆到单张原样发')
})

async function outboundPictures(t, count) {
    const { default: sharp } = await import('sharp')
    const dir = await mkdtemp(join(tmpdir(), 'channel-images-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const pictures = []
    for (let index = 0; index < count; index += 1) {
        const path = join(dir, `image-${index}.png`)
        await sharp({ create: { width: 48, height: 48, channels: 3, background: { r: 40 * index, g: 90, b: 160 } } }).png().toFile(path)
        pictures.push(path)
    }
    return { pictures, compositeDir: join(dir, 'composites') }
}

async function qqAccountPrivateImageHarness(t, compositeDir) {
    const harness = await createHarness({
        account: true,
        accountId: 'qq-account',
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {
            platform: 'qq-account', accountId: 'account-qa', senderId: 'owner-qa',
        }),
        runtime: { compositeDir },
    })
    t.after(() => harness.runtime.close())
    await settle(harness.runtime)
    await listenOptions(harness.account.state).onMessage(
        { kind: 'private', platform: 'qq-account', accountId: 'account-qa', conversationId: 'owner-qa', senderId: 'owner-qa', messageId: 'm-images', text: '发我看看' },
        anchorOf('m-images', { userId: 'owner-qa' }),
    )
    await settle(harness.runtime)
    return harness
}

test('QQ 小号私聊回复逐张发送三张原图，编号附上具体说明', async (t) => {
    const { pictures: [first, second, third], compositeDir } = await outboundPictures(t, 3)
    const harness = await qqAccountPrivateImageHarness(t, compositeDir)
    const text = `三张都处理好了。![立绘对比](${first})\n![](${second})\n![图](${third})`
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-images' }], assistants: [{ text }] })
    await settle(harness.runtime)

    assert.deepEqual(harness.account.state.sends.map(send => send.image?.path ?? send.text), [
        '三张都处理好了。', '图 1/3：立绘对比', first, '图 2/3', second, '图 3/3', third,
    ])
    await assert.rejects(readdir(compositeDir), { code: 'ENOENT' })
})

test('QQ 小号私聊回复单张原图时只发送正文和图片', async (t) => {
    const { pictures: [first], compositeDir } = await outboundPictures(t, 1)
    const harness = await qqAccountPrivateImageHarness(t, compositeDir)
    const text = `这张处理好了。![立绘对比](${first})`
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-images' }], assistants: [{ text }] })
    await settle(harness.runtime)

    assert.deepEqual(harness.account.state.sends.map(send => send.image?.path ?? send.text), ['这张处理好了。', first])
})

test('QQ 小号中途发送逐张发送原图并编号', async (t) => {
    const { pictures: [first, second], compositeDir } = await outboundPictures(t, 2)
    const harness = await qqAccountPrivateImageHarness(t, compositeDir)
    const result = await harness.runtime.push({ sessionId: SESSION_ID, text: `![图片](${first})\n![](${second})` })

    assert.equal(result.status, 'sent')
    assert.equal(result.platform, 'qq-account')
    assert.deepEqual(harness.account.state.sends.map(send => send.image?.path ?? send.text), ['图 1/2', first, '图 2/2', second])
    await assert.rejects(readdir(compositeDir), { code: 'ENOENT' })
})

test('微信私聊回复仍将相邻图片拼成一张', async (t) => {
    const { pictures: [first, second], compositeDir } = await outboundPictures(t, 2)
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {
            platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx',
        }),
        runtime: { compositeDir },
    })
    t.after(() => harness.runtime.close())
    await settle(harness.runtime)
    await listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'm-wx-compose', text: '发我看看' },
        anchorOf('m-wx-compose', { contextToken: 'ct-wx-compose' }),
    )
    await settle(harness.runtime)
    const text = `两张都处理好了。![图](${first})\n![图](${second})`
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-wx-compose' }], assistants: [{ text }] })
    await settle(harness.runtime)

    const sends = harness.weixin.state.sends
    assert.equal(sends.length, 2)
    assert.equal(sends[0].text, '两张都处理好了。')
    const files = await readdir(compositeDir)
    assert.equal(files.length, 1)
    assert.equal(sends[1].image.path, join(compositeDir, files[0]))
})

test('回执 sessionId 不是绑定中枢时保留原件与旧引用', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        admit: async message => ({
            status: 'accepted',
            sessionId: 'session-other',
            requestId: `req-${message.messageId}`,
            messageId: `native-${message.messageId}`,
            seq: 0,
        }),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-ref', text: '原件保留' },
        anchorOf('m-ref'),
    )
    for (let index = 0; index < 50 && channel(harness, 'qq').errorCode === null; index += 1) await flush()
    const [, row] = incomingRows(harness)[0]
    assert.equal(row.state, 'queued')
    assert.equal(row.text, '原件保留')
    assert.equal(row.requestId, null)
    assert.equal(row.nativeMessageId, null)
    assert.equal(channel(harness, 'qq').errorCode, 'INGRESS_REFERENCE_INVALID')
})

test('微信空 contextToken 可收件，只在发送前 notSent 拒绝', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {
            platform: 'weixin',
            accountId: 'account-wx',
            senderId: 'owner-wx',
        }),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.weixin.state)
    await options.onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'm-wx0', text: '空 token' },
        anchorOf('m-wx0', { contextToken: '' }),
    )
    await settle(harness.runtime)
    const [, row] = incomingRows(harness)[0]
    assert.equal(row.state, 'accepted')
    const binding = harness.tables.maps.bindings.get('weixin')
    const anchorRecord = [...harness.credentials.records.entries()]
        .find(([key]) => key !== binding.credentialKey)
    assert.equal(anchorRecord[1].payload.anchor.contextToken, '')

    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-wx0' }], assistants: [{ text: '不该发出' }] })
    await settle(harness.runtime)
    assert.equal(harness.weixin.state.sends.length, 0)
    const [outgoing] = outgoingRows(harness)
    assert.equal(outgoing.state, 'failed')
    assert.equal(outgoing.errorCode, 'ANCHOR_INCOMPLETE')
})

test('close 先停准入再排空：被阻塞的准入不会挡住关闭，也不会有晚连接', async (t) => {
    const admitGate = deferred()
    const closeGate = deferred()
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        admit: async () => {
            await admitGate.promise
            return { status: 'unknown', sessionId: SESSION_ID, requestId: 'req-late' }
        },
        closeIngress: async () => {
            await closeGate.promise
        },
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    const listensBeforeClose = harness.qq.state.listens.length
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-held', text: '被挂住的准入' },
        anchorOf('m-held'),
    )
    for (let index = 0; index < 50 && harness.ingressLog.admits.length === 0; index += 1) await flush()
    assert.equal(harness.ingressLog.admits.length, 1)

    let closed = false
    const closing = harness.runtime.close().then(() => {
        closed = true
    })
    for (let index = 0; index < 20; index += 1) await flush()
    assert.equal(closed, false, 'close 必须等待 helper 关闭')
    assert.equal(harness.ingressLog.closes.length, 1, 'close 必须先启动自有 ingress 的关闭')
    closeGate.resolve()
    await closing
    assert.equal(closed, true, '被阻塞的准入不能把 close 卡死')
    assert.equal(harness.ingressLog.created[0].isClosed(), true)
    assert.equal(harness.qq.state.listens.length, listensBeforeClose, '关闭后不得有晚连接')
    await assert.rejects(harness.runtime.wake(), error => error.code === 'RUNTIME_CLOSED')
    admitGate.resolve()
    t.after(async () => {
        await harness.runtime.close()
    })
})

test('status 投影为 {phase,channels:[channelView],counts}，扫码/验证码进度可操作', async (t) => {
    const harness = await createHarness({})
    t.after(async () => {
        await harness.runtime.close()
    })
    const codeGate = deferred()
    harness.qq.state.pairImpl = async options => {
        options.onQr('qr-payload-1')
        options.onState('scaned')
        await codeGate.promise
        const code = await options.getVerifyCode({ signal: options.signal })
        assert.equal(code, '246810')
        return [{ platform: 'qq', accountId: 'account-a', senderId: 'owner-a', credential: { cookie: 'a' } }]
    }
    const { attemptId } = await harness.runtime.beginPair('qq')
    for (let index = 0; index < 20 && channel(harness, 'qq').phase !== 'scanned'; index += 1) await flush()
    assert.equal(channel(harness, 'qq').phase, 'scanned', '可信 onState 扫码进度不能被吞掉')
    codeGate.resolve()
    for (let index = 0; index < 20 && channel(harness, 'qq').phase !== 'need-verify'; index += 1) await flush()
    const scanning = channel(harness, 'qq')
    assert.equal(scanning.phase, 'need-verify')
    assert.equal(scanning.pairAttemptId, attemptId)
    assert.equal(scanning.connected, false)
    assert.deepEqual(scanning.choices, [])
    assert.deepEqual(Object.keys(scanning).sort(), [
        'accountId', 'builtin', 'choices', 'connected', 'errorCode', 'hints', 'label', 'pairAttemptId', 'phase', 'platform', 'qrRevision', 'senderId', 'unknownCount',
    ])

    const status = harness.runtime.status()
    assert.deepEqual(Object.keys(status).sort(), ['channels', 'counts', 'phase'])
    assert.deepEqual(JSON.parse(JSON.stringify(status)), status)
    assert.equal(status.phase, 'need-verify')
    assert.ok(!JSON.stringify(status).includes('qr-payload-1'), 'QR 明文不进 status')

    await harness.runtime.verifyCode({ platform: 'qq', attemptId, code: '246810' })
    for (let index = 0; index < 40 && harness.tables.maps.bindings.get('qq') === undefined; index += 1) await flush()
    const binding = harness.tables.maps.bindings.get('qq')
    assert.ok(binding !== undefined)
    assert.match(binding.credentialKey, /^galatea-channels\/account-[0-9a-f]{64}$/)
    assert.equal(harness.credentials.records.get(binding.credentialKey).payload.bindingId, binding.bindingId)
    for (let index = 0; index < 40 && channel(harness, 'qq').phase !== 'connected'; index += 1) await flush()
    const connected = channel(harness, 'qq')
    assert.equal(connected.phase, 'connected')
    assert.equal(connected.connected, true)
    assert.equal(connected.pairAttemptId, null)
    assert.equal(connected.accountId, 'account-a')
})

test('换绑/断开后不再发送未发出的后续分片，且不伪报 unknown', async (t) => {
    const gate = deferred()
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    harness.qq.state.sendImpl = async () => {
        await gate.promise
        return { kind: 'platform-accepted', platformMessageId: 'pm-first', clientId: 'client-first' }
    }
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-chunk', text: '两片回复' },
        anchorOf('m-chunk'),
    )
    await settle(harness.runtime)
    const text = `${'a'.repeat(900)}\n${'b'.repeat(900)}`
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-chunk' }], assistants: [{ text }] })
    void harness.runtime.wake().catch(() => {})
    for (let index = 0; index < 40 && harness.qq.state.sends.length === 0; index += 1) await flush()
    assert.equal(harness.qq.state.sends.length, 1)

    await harness.runtime.disconnect('qq')
    gate.resolve()
    for (let index = 0; index < 40 && outgoingRows(harness).length < 2; index += 1) await flush()
    assert.equal(harness.qq.state.sends.length, 1, '断开后不得再发旧授权分片')
    const rows = outgoingRows(harness).sort((left, right) => left.partIndex - right.partIndex)
    assert.equal(rows[0].state, 'sent')
    assert.equal(rows[1].state, 'failed')
    assert.equal(rows[1].errorCode, 'CREDENTIAL_MISSING')
    await harness.runtime.close()
})

test('splitReplyText 按码点与自然换行分块且可完整还原', () => {
    const text = `${'a'.repeat(10)}\n${'😀'.repeat(700)}\n${'b'.repeat(400)}`
    const parts = splitReplyText(text, 1000)
    assert.ok(parts.length >= 2)
    assert.equal(parts.join(''), text)
    for (const part of parts) assert.ok(Array.from(part).length <= 1000)
    assert.deepEqual(splitReplyText('短回复', 1000), ['短回复'])
    assert.deepEqual(splitReplyText('', 1000), [])
})

test('原文已准入后异文到达仍持久标 conflict，后续 replies 不再使用该记录', async (t) => {
    const hold = deferred()
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        admit: async (message, binding, spliceOne) => {
            await hold.promise
            const original = spliceOne(message.messageId, message.text)
            return {
                status: 'accepted',
                sessionId: SESSION_ID,
                requestId: `req-${message.messageId}`,
                messageId: original.id,
                seq: original.seq,
            }
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    const original = {
        kind: 'private',
        platform: 'qq',
        accountId: 'account-1',
        conversationId: 'owner-1',
        senderId: 'owner-1',
        messageId: 'm-b',
        text: '原文',
    }
    await options.onMessage(original, anchorOf('m-b'))
    // 原文的 ingress 持着同一个 incoming key 锁：异文只能排在它之后
    await waitFor(() => harness.ingressLog.admits.length === 1, '原文准入持锁')
    const changed = options.onMessage({ ...original, text: '异文' }, anchorOf('m-b'))
    hold.resolve()
    assert.deepEqual(await changed, { status: 'conflict' })
    const [, row] = incomingRows(harness)[0]
    assert.equal(row.state, 'conflict', '已准入的行命中不同正文也必须持久标冲突')
    // 已准入事实不伪回滚：真实 native 引用与 text(null) 原样保留
    assert.equal(row.text, null)
    assert.equal(row.requestId, 'req-m-b')
    assert.equal(row.nativeMessageId, 'native-m-b')
    assert.equal(row.nativeSeq, harness.chat.spliceOf('req-m-b').seq)

    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-b' }], assistants: [{ text: '冲突后不得发送' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0, '冲突记录不得再生成回复')
})

test('发送最后窗口撤下 surface：0 次平台调用，记 failed SOURCE_CHANGED 并保留 payload', async (t) => {
    const gate = deferred()
    const armed = { value: false }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-last', text: '最后窗口' },
        anchorOf('m-last'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-last' }], assistants: [{ text: '撤下即停' }] })
    harness.tables.hooks.beforePut = async (table, key, value) => {
        if (table !== 'outgoing' || value.state !== 'sending' || armed.value) return
        armed.value = true
        await gate.promise
    }
    const pending = harness.runtime.wake().then(() => undefined, () => undefined)
    await waitFor(() => armed.value, 'sending 意图持久窗口')
    // 在 sending 意图持久期间追加撤下当前表层文本的事件。
    const removed = harness.chat.state.surfaceEvents.pop()
    assert.equal(removed.type, 'assistant/message')
    harness.chat.append('session/marker', { note: 'surface withdrawal' })
    gate.resolve()
    await pending
    assert.equal(harness.qq.state.sends.length, 0, '最后窗口 source 变动不得调用平台')
    const [row] = outgoingRows(harness)
    assert.equal(row.state, 'failed')
    assert.equal(row.errorCode, 'SOURCE_CHANGED')
    assert.equal(row.text, '撤下即停')
    assert.equal(row.partCount, 1)
})

test('最终 owner 复核时会话尾部被追加（下一轮紧接着开了头）：重读、整批重核后照常发出', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-append', text: '追加窗口' },
        anchorOf('m-append'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-append' }], assistants: [{ text: '尾部多了也照发' }] })
    const final = armFinalOwnerGate(harness)
    const pending = harness.runtime.wake().then(() => undefined, () => undefined)
    await waitFor(() => final.state.held, '最后一步 owner 复核')
    // cut 已经核对过：owner await 期间 source 被追加，同步 Session.seq 复核发现尾部动了，这一轮本身没变
    harness.chat.append('session/marker', { note: 'next turn starting' })
    final.gate.resolve()
    await pending
    assert.equal(harness.qq.state.sends.length, 1, '这一轮的文字、输入、锚点都没变：重核后发出')
    const [row] = outgoingRows(harness)
    assert.equal(row.state, 'sent')
    assert.equal(row.errorCode, null)
    assert.equal(row.text, '尾部多了也照发')
})

/**
 * sending 意图持久以后，每次最终 owner 观察里在会话尾部追加一条：快照本身一致，
 * 但核完到调平台之间尾部总在动（下一轮一直在跑）。
 */
function appendInEveryOwnerGap(harness) {
    const state = { appended: 0 }
    onFinalOwnerObserve(harness, async observe => {
        const observation = await observe()
        state.appended += 1
        harness.chat.append('session/marker', { note: `next turn busy ${state.appended}` })
        return observation
    }, { once: false })
    return state
}

test('下一轮一直追加事件，已核实的上一轮照样只发一次', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { sleep: async () => {} },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-busy-next', text: '下一轮很忙' },
        anchorOf('m-busy-next'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-busy-next' }], assistants: [{ text: '下一轮忙也照发' }] })
    const state = appendInEveryOwnerGap(harness)
    await harness.runtime.wake()
    await settle(harness.runtime)
    assert.ok(state.appended > 0, '发送期间下一轮确实追加过事件')
    assert.deepEqual(harness.qq.state.sends.map(piece => piece.text), ['下一轮忙也照发'])
})

test('一轮结束时准备回复，读快照赶上下一轮开头（尾部动了）：等一下重取，这次叫醒里就准备好发出，不等下一次叫醒', async (t) => {
    const waits = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { sleep: async (milliseconds) => { waits.push(milliseconds) } },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-prepare', text: '准备时动了' },
        anchorOf('m-prepare'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-prepare' }], assistants: [{ text: '准备时动了也照发' }] })
    // 这一轮结束后第一次取快照：观察完、读 surface 之前，下一轮开头往尾部追加了一条，这次取不到一致的。
    const readSurface = harness.sessionQuery.readSurface
    let moved = false
    harness.sessionQuery.readSurface = async (id, ...rest) => {
        if (!moved) {
            moved = true
            harness.chat.append('turn/start', { turn: 99 })
        }
        return readSurface(id, ...rest)
    }
    waits.length = 0
    await harness.runtime.wake()
    assert.ok(moved)
    assert.equal(outgoingRows(harness).length, 1, '一次叫醒里就准备好了')
    assert.equal(harness.qq.state.sends.length, 1)
    assert.ok(waits.includes(50), '取不到一致的快照时等了一下再取')
})

/** 按真实时间轮询到条件成立（这几例要等定时器真到点），最多 `ms` 毫秒。 */
async function waitReal(predicate, label, ms = 2000) {
    for (const deadline = Date.now() + ms; Date.now() < deadline;) {
        if (predicate()) return
        await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail(`等待超时：${label}`)
}

test('准备回复时一份一致的快照都没取到：过一会儿再叫醒一次，取到了就准备好发出，不等下一轮结束', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { sleep: async () => {}, cutRetryWakeMs: 5 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-retry-wake', text: '一直在写' },
        anchorOf('m-retry-wake'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-retry-wake' }], assistants: [{ text: '过一会儿也发出了' }] })
    // 头 4 次读 surface 之前尾部都多一条：一整套 readSettledCut（首次加 3 次重取）都取不到一致的。
    const readSurface = harness.sessionQuery.readSurface
    let moving = 4
    harness.sessionQuery.readSurface = async (id, ...rest) => {
        if (moving > 0) {
            moving -= 1
            harness.chat.append('session/marker', { note: `writing ${moving}` })
        }
        return readSurface(id, ...rest)
    }
    await harness.runtime.wake()
    assert.equal(moving, 0)
    assert.equal(harness.qq.state.sends.length, 0, '这次叫醒没准备成')
    await waitReal(() => harness.qq.state.sends.length === 1, '定时再叫醒一次后发出')
    const [row] = outgoingRows(harness)
    assert.equal(row.state, 'sent')
    assert.equal(row.text, '过一会儿也发出了')
})

test('一直读不到一致的快照（每次观察完尾部都动了）：重取到上限仍不行，判 SOURCE_CHANGED，0 次平台调用', async (t) => {
    const waits = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { sleep: async (milliseconds) => { waits.push(milliseconds) } },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-moving', text: '一直在动' },
        anchorOf('m-moving'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-moving' }], assistants: [{ text: '尾部停不下来' }] })
    // sending 意图持久时先推进尾序，随后每次观察都再推进，让取表层时的尾序对不上。
    let sending = false
    const realBeforePut = harness.tables.hooks.beforePut
    harness.tables.hooks.beforePut = async (table, key, value) => {
        if (typeof realBeforePut === 'function') await realBeforePut(table, key, value)
        if (table === 'outgoing' && value.state === 'sending') {
            sending = true
            harness.chat.append('session/marker', { note: 'new position before sending' })
        }
    }
    const observe = harness.sessionQuery.observeSession
    let observed = 0
    harness.sessionQuery.observeSession = async (id, observeOptions) => {
        const observation = await observe(id, observeOptions)
        if (sending) {
            observed += 1
            harness.chat.append('session/marker', { note: `moving-${observed}` })
        }
        return observation
    }
    waits.length = 0
    await harness.runtime.wake()
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0)
    const [row] = outgoingRows(harness)
    assert.equal(row.state, 'failed')
    assert.equal(row.errorCode, 'SOURCE_CHANGED')
    assert.ok(observed >= 4, '首次加 3 次重取，每次都重新观察')
    // 发送前核对先等完一整套；同一次叫醒里别处再读快照也会再等一套，不在这里数。
    assert.deepEqual(waits.filter(milliseconds => [50, 200, 500].includes(milliseconds)).slice(0, 3), [50, 200, 500])
})

test('发送最后窗口 owner 变化：0 次平台调用，记 failed OWNER_UNVERIFIED', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-owner', text: '换主窗口' },
        anchorOf('m-owner'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-owner' }], assistants: [{ text: '换主即停' }] })
    const final = armFinalOwnerGate(harness)
    const pending = harness.runtime.wake().then(() => undefined, () => undefined)
    await waitFor(() => final.state.held, '最后一步 owner 复核')
    final.state.headerId = 'session-other'
    final.gate.resolve()
    await pending
    assert.equal(harness.qq.state.sends.length, 0, 'owner 变动后不得用旧授权发送')
    const [row] = outgoingRows(harness)
    assert.equal(row.state, 'failed')
    assert.equal(row.errorCode, 'OWNER_UNVERIFIED')
    assert.equal(row.text, '换主即停')
})

test('冷源在最终 owner 验证窗口被改写、这一轮的文字没了：重读后判 SOURCE_CHANGED，0 次平台调用', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-cold', text: '冷源窗口' },
        anchorOf('m-cold'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-cold' }], assistants: [{ text: '冷源改写即停' }] })

    // 冷源：没有 live 实例，只有只读 observation 与 opaque revision。
    const revision = { value: 'rev-1' }
    harness.sessions.get = () => undefined
    const observe = harness.sessionQuery.observeSession
    harness.sessionQuery.observeSession = async (id, observeOptions) => {
        const observation = await observe(id, observeOptions)
        return { ...observation, source: 'prepared', revision: revision.value }
    }
    // 只在最终 owner 窗口（最后一次 cut 之后的 owner 观察）改写冷源 revision：cut 与之前的
    // 观察都已核对过，旧流程会直接发出。
    onFinalOwnerObserve(harness, observe => {
        revision.value = 'rev-2'
        const removed = harness.chat.state.surfaceEvents.pop()
        assert.equal(removed.type, 'assistant/message')
        return observe()
    })
    const pending = harness.runtime.wake().then(() => undefined, () => undefined)
    await pending
    assert.equal(harness.qq.state.sends.length, 0, '冷源在最终 owner 窗口被改写不得调用平台')
    const [row] = outgoingRows(harness)
    assert.equal(row.state, 'failed')
    assert.equal(row.errorCode, 'SOURCE_CHANGED')
    assert.equal(row.text, '冷源改写即停')
})

test('既有 prepared 正文差异而 partCount 相同时 SOURCE_CHANGED，旧 payload 与身份不被改写', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-immutable', text: '不可变投递' },
        anchorOf('m-immutable'),
    )
    await settle(harness.runtime)
    const text = `${'a'.repeat(900)}\n${'b'.repeat(900)}`
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-immutable' }], assistants: [{ text }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 2)
    const entries = [...harness.tables.maps.outgoing.entries()]
    const [deliveryId, stored] = entries.find(([, value]) => value.partIndex === 1)
    // 预置：同 deliveryId、同 partCount，但正文不同的旧 prepared 投递
    const tampered = stored.text.replace(/^b/, 'z')
    assert.equal(tampered.length, stored.text.length)
    assert.notEqual(tampered, stored.text)
    harness.tables.maps.outgoing.set(deliveryId, {
        ...stored,
        state: 'prepared',
        text: tampered,
        receipt: null,
        errorCode: null,
    })
    const idsBefore = [...harness.tables.maps.outgoing.keys()].sort()

    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 2, '既有 prepared 正文不同不得再发一次')
    assert.deepEqual([...harness.tables.maps.outgoing.keys()].sort(), idsBefore, '不得新建 deliveryId 绕过旧投递')
    const after = harness.tables.maps.outgoing.get(deliveryId)
    assert.equal(after.state, 'failed')
    assert.equal(after.errorCode, 'SOURCE_CHANGED')
    assert.equal(after.text, tampered, '旧 payload 正文不被改写')
    assert.equal(after.partCount, stored.partCount)
    assert.deepEqual(after.sourceSeqs, stored.sourceSeqs)
})

test('cancelPair 后原绑定连接仍 ready 时恢复 connected 并可继续回复', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    // 平台配对挂起到 abort：只影响本次尝试，不碰已就绪的原绑定连接
    harness.qq.state.pairImpl = pairOptions => new Promise(resolve => {
        pairOptions.signal.addEventListener('abort', () => resolve([]), { once: true })
    })
    const { attemptId } = await harness.runtime.beginPair('qq')
    assert.equal(channel(harness, 'qq').phase, 'pairing')
    const cancelled = await harness.runtime.cancelPair({ platform: 'qq', attemptId })
    assert.equal(cancelled.status, 'cancelled')
    const view = channel(harness, 'qq')
    assert.equal(view.pairAttemptId, null)
    assert.equal(view.connected, true)
    assert.equal(view.phase, 'connected', '原绑定仍 ready 时不得把可见阶段留在 idle')
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-after-cancel', text: '取消后回复' },
        anchorOf('m-after-cancel'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-after-cancel' }], assistants: [{ text: '仍在原绑定回复' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 1, '取消配对不得阻止原绑定回复')
})

test('微信：新 binding 已排入 Domain 写队列时，旧 listener 的晚游标不覆盖新 owner', async (t) => {
    const gate = deferred()
    const armed = { value: false }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' }),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const oldBinding = harness.tables.maps.bindings.get('weixin')
    const oldOptions = listenOptions(harness.weixin.state)
    harness.weixin.state.pairImpl = async () => [
        { platform: 'weixin', accountId: 'account-new', senderId: 'owner-new', credential: { cookie: 'new' } },
    ]
    // 门控新 binding 的 commit：put 已排入写队列，但同步 get 仍是旧 A。
    harness.tables.hooks.beforePut = async table => {
        if (table !== 'bindings' || armed.value) return
        armed.value = true
        await gate.promise
    }
    await harness.runtime.beginPair('weixin')
    await waitFor(() => armed.value, '新 binding 的写队列窗口')
    assert.equal(harness.tables.maps.bindings.get('weixin').bindingId, oldBinding.bindingId)

    // 旧 listener 的晚游标只能排在 B.put 之后：必须在写槽内发现 owner 已换。
    const lateCursor = oldOptions.onCursor('cursor-old')
    gate.resolve()
    await lateCursor

    const stored = harness.tables.maps.bindings.get('weixin')
    assert.notEqual(stored.bindingId, oldBinding.bindingId, '新 owner 不应被旧游标覆盖')
    assert.equal(stored.accountId, 'account-new')
    assert.equal(stored.enabled, true)
    assert.equal(stored.cursor, undefined, '旧 listener 的晚游标不得写进新 owner')
    assert.match(stored.credentialKey, /^galatea-channels\/account-[0-9a-f]{64}$/)
    assert.equal(harness.credentials.records.get(stored.credentialKey).payload.bindingId, stored.bindingId)

    // 当前 listener 的游标仍要正常落盘：exact 更新不是无条件丢弃。
    await waitFor(() => harness.weixin.state.listens.length === 2, '新绑定开始 listen')
    await listenOptions(harness.weixin.state).onCursor('cursor-new')
    assert.equal(harness.tables.maps.bindings.get('weixin').cursor, 'cursor-new')
})

test('断开与后续配对按同平台链收敛：断开的删除不会删掉后来建立的 binding', async (t) => {
    const stopGate = deferred()
    const stopped = { value: false }
    let oldKey = null
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            const seeded = await seedBinding(tables, credentials, {})
            oldKey = seeded.credentialKey
        },
    })
    t.after(async () => {
        stopGate.resolve()
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const oldBinding = harness.tables.maps.bindings.get('qq')
    // 挂住旧 listen 的结束：断开在排空旧连接时，后来的配对必须仍排在它后面。
    harness.qq.state.holdStop = () => {
        stopped.value = true
        return stopGate.promise
    }
    const disconnecting = harness.runtime.disconnect('qq')
    await waitFor(() => stopped.value, '断开排空旧连接')
    harness.qq.state.holdStop = null

    harness.qq.state.pairImpl = async () => [
        { platform: 'qq', accountId: 'account-later', senderId: 'owner-later', credential: { cookie: 'later' } },
    ]
    const { attemptId } = await harness.runtime.beginPair('qq')
    assert.equal(typeof attemptId, 'string')
    for (let index = 0; index < 20; index += 1) await flush()
    // 断开还没落盘：后来的配对必须等它，不能先写一条随后被删掉的 binding。
    assert.equal(harness.tables.maps.bindings.get('qq').bindingId, oldBinding.bindingId)

    stopGate.resolve()
    const result = await disconnecting
    assert.equal(result.status, 'disconnected')
    await waitFor(() => harness.tables.maps.bindings.get('qq') !== undefined,
        '后来配对的 binding 落盘（断开不得删除它）')
    const stored = harness.tables.maps.bindings.get('qq')
    assert.notEqual(stored.bindingId, oldBinding.bindingId)
    assert.equal(stored.accountId, 'account-later')
    assert.equal(stored.enabled, true, '断开不得停用或删除后来建立的 binding')
    assert.equal(harness.credentials.records.get(stored.credentialKey).payload.bindingId, stored.bindingId)
    assert.equal(harness.credentials.records.has(oldKey), false, '断开的旧授权已释放')
    await waitFor(() => channel(harness, 'qq').connected === true, '后来的配对连接')
})

test('A/B 普通会话：默认渠道 getter 指向 B 时，A 的既有 binding 仍只投 A 并回 A', async (t) => {
    let channelSessionCalls = 0
    const harness = await createHarness({
        // 模拟“UI 焦点/默认渠道 getter 现在是 B”：已有 binding 不能被执行它改写。
        channelSession: async () => {
            channelSessionCalls += 1
            return { sessionId: 'session-b' }
        },
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { sessionId: SESSION_ID })
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    assert.equal(channelSessionCalls, 0, '已有 binding 的恢复不得再选默认会话')

    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-ab', text: '给 A 的提问' },
        anchorOf('m-ab'),
    )
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.created.length, 1)
    assert.equal(harness.ingressLog.created[0].binding.sessionId, SESSION_ID, '工厂必须拿到固定的 binding.sessionId')
    assert.equal(harness.ingressLog.admits.length, 1)

    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-ab' }], assistants: [{ text: '只回 A' }] })
    await settle(harness.runtime)
    assert.equal(channelSessionCalls, 0)
    assert.equal(harness.qq.state.sends.length, 1, '回复只能走 A 的 binding')
    const [row] = outgoingRows(harness)
    assert.equal(row.sessionId, SESSION_ID)
    assert.equal(row.text, '只回 A')
})

test('会话目标失效：session() 回 null 或异 id 时前置拒绝，零 prompt 零发送', async (t) => {
    const cases = [
        ['目标消失', async () => null],
        ['回异 id', async () => ({ sessionId: 'session-other' })],
    ]
    for (const [label, session] of cases) {
        const harness = await createHarness({
            session,
            seed: async ({ tables, credentials }) => {
                await seedBinding(tables, credentials, {})
            },
        })
        try {
            await settle(harness.runtime)
            assert.equal(channel(harness, 'qq').errorCode, 'OWNER_UNVERIFIED', label)
            assert.equal(harness.qq.state.listens.length, 0, `${label}：不得开始 listen`)
            assert.equal(harness.ingressLog.created.length, 0, `${label}：不得建准入 helper`)
            assert.equal(harness.ingressLog.admits.length, 0, `${label}：零 prompt`)
            assert.equal(harness.qq.state.sends.length, 0, `${label}：零发送`)
        } finally {
            await harness.runtime.close()
        }
    }
})

test('普通 fork：parentSession 存在但 origin 不是 subagent 时仍按本人会话核验并回复', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    // 官方 fork 出的普通会话带 parentSession，但不是子 agent：不能因此拒绝归属核验。
    harness.chat.state.header.parentSession = 'session-root'
    await settle(harness.runtime)
    assert.equal(channel(harness, 'qq').errorCode, null, '普通 fork 不得被当作子 agent 拒绝')
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-fork', text: 'fork 提问' },
        anchorOf('m-fork'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-fork' }], assistants: [{ text: 'fork 回复' }] })
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1, '普通 fork 同样要能准入')
    assert.equal(harness.qq.state.sends.length, 1, '普通 fork 同样要能回复')
    assert.equal(harness.qq.state.sends[0].text, 'fork 回复')
})

test('会话目标中途失效：不再发送，已准入原件保持 accepted 且不重投', async (t) => {
    const control = { valid: true }
    const harness = await createHarness({
        session: async (id) => (control.valid ? { sessionId: id } : null),
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, {})
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-lost', text: '会话消失' },
        anchorOf('m-lost'),
    )
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 1)

    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-lost' }], assistants: [{ text: '会话已消失' }] })
    control.valid = false
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0, '会话失效后不得调用平台发送')
    assert.equal(outgoingRows(harness).length, 0, '失效会话不准备任何投递')
    assert.equal(channel(harness, 'qq').errorCode, 'OWNER_UNVERIFIED')
    // 已准入的原件保持 accepted：不因会话失效而重投，也不造新的 turn/用户消息。
    const [key, row] = incomingRows(harness)[0]
    assert.ok(key.length > 0)
    assert.equal(row.state, 'accepted')
    assert.equal(row.text, null)
    assert.equal(harness.ingressLog.admits.length, 1, '不得重新 prompt')
})

test('wake(sessionId) 只对账绑定到该会话的渠道：非绑定会话零发送，同会话两条 binding 都唤醒', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
            await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' })
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const qqOptions = listenOptions(harness.qq.state)
    const wxOptions = listenOptions(harness.weixin.state)
    await qqOptions.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-qq', conversationId: 'owner-qq', senderId: 'owner-qq', messageId: 'm-scope-qq', text: 'QQ 提问' },
        anchorOf('m-scope-qq'),
    )
    await wxOptions.onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'm-scope-wx', text: '微信提问' },
        anchorOf('m-scope-wx', { contextToken: 'ct-scope' }),
    )
    await harness.runtime.wake(SESSION_ID)
    assert.equal(harness.ingressLog.admits.length, 2, '同一会话的两条 binding 都要准入')

    harness.chat.addTurn({
        inputs: [{ rpcId: 'req-m-scope-qq' }, { rpcId: 'req-m-scope-wx' }],
        assistants: [{ text: '同一普通会话的回复' }],
    })
    const observesBefore = harness.chat.state.observeCalls ?? 0
    const readsBefore = harness.chat.state.readSurfaceCalls
    // 非绑定会话的 turn/end：不得触发送，也不读该会话的回复。
    await harness.runtime.wake('session-unbound')
    assert.equal(harness.qq.state.sends.length, 0)
    assert.equal(harness.weixin.state.sends.length, 0)
    assert.equal(harness.chat.state.observeCalls ?? 0, observesBefore, '非绑定会话不观察事件')
    assert.equal(harness.chat.state.readSurfaceCalls, readsBefore, '非绑定会话不读回复')
    // fixture/storage 语义：没有记录时读到的就是 null（state 初值），不是 undefined。
    assert.equal(harness.chat.state.capturedThroughSeqOverride, null, '非绑定会话不得写读取游标')

    // 绑定会话的 turn/end：同一 sessionId 的两条渠道都要被唤醒。
    await harness.runtime.wake(SESSION_ID)
    assert.equal(harness.qq.state.sends.length, 1)
    assert.equal(harness.weixin.state.sends.length, 1)
    assert.equal(harness.qq.state.sends[0].text, '同一普通会话的回复')
    assert.equal(harness.weixin.state.sends[0].text, '同一普通会话的回复')
})

test('私聊接中枢：私聊的消息进现在的中枢；换了中枢，之后的消息进新中枢，绑定里存的会话不再读', async (t) => {
    const NEW_HUB = 'session-new-hub'
    const newHub = createChatSession(NEW_HUB)
    const harness = await createHarness({
        extraChats: [newHub],
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        admit: async (message, binding) => {
            const target = binding.sessionId === NEW_HUB ? newHub : harness.chat
            const original = target.appendSpliced(`native-${message.messageId}`, `req-${message.messageId}`, message.text)
            return { status: 'accepted', sessionId: binding.sessionId, requestId: `req-${message.messageId}`, messageId: original.id, seq: original.seq }
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const send = async (messageId, text) => {
        await listenOptions(harness.qq.state).onMessage(
            { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
            anchorOf(messageId),
        )
        await settle(harness.runtime)
    }
    await send('m-1', '旧中枢收')
    assert.equal(harness.chat.spliceOf('req-m-1')?.text, '旧中枢收')
    harness.core.sessions.setHub(NEW_HUB)
    await send('m-2', '新中枢收')
    assert.equal(newHub.spliceOf('req-m-2')?.text, '新中枢收', '换了中枢以后进新中枢')
    assert.equal(harness.chat.spliceOf('req-m-2'), undefined)
    assert.deepEqual(harness.runtime.exitSessions(), [{ sessionId: NEW_HUB, as: 'hub' }])
    assert.equal(harness.tables.maps.bindings.get('qq').sessionId, SESSION_ID, '绑定里存的不改，也不再读')
})

test('还没有中枢：私聊配对被拒（不出二维码），报一次 channels/no-hub；已有的私聊消息先留在渠道里，定了中枢以后交进去', async (t) => {
    const harness = await createHarness({ seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}), fakeCore: { hub: null } })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    assert.deepEqual(await harness.runtime.beginPair('weixin'), { refused: 'NO_HUB' })
    assert.equal(harness.weixin.state.pairCalls, 0, '不开始配对')
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-1', text: '有人吗' },
        anchorOf('m-1'),
    )
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.length, 0, '没有中枢就不准入')
    assert.deepEqual(harness.core.reports.map(item => item.kind), ['channels/no-hub'], '只报一次')
    assert.deepEqual(harness.runtime.exitSessions(), [], '没有中枢就不接中枢')
    harness.core.sessions.setHub(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(harness.chat.spliceOf('req-m-1')?.text, '有人吗', '定了中枢以后交进去')
})
test('二维码刷新：新尝试从 0 起，真实 onQr 只在文本变化时 +1，取消后回到 0，status 不含 QR 明文', async (t) => {
    const harness = await createHarness({})
    t.after(async () => {
        await harness.runtime.close()
    })
    const pairOptions = { current: null }
    // development_fake：pair 挂起直到 abort，测试才能在同一次尝试里多次真实回调 onQr，且不触真平台。
    harness.qq.state.pairImpl = options => {
        pairOptions.current = options
        return new Promise(resolve => {
            if (options.signal.aborted) {
                resolve([])
                return
            }
            options.signal.addEventListener('abort', () => resolve([]), { once: true })
        })
    }
    const { attemptId } = await harness.runtime.beginPair('qq')
    await flush()
    assert.ok(pairOptions.current !== null, '平台 pair 应已开始并交出回调')

    // 新尝试：还没有任何二维码，版本号从 0 起，阶段只报“等待扫码”。
    const started = channel(harness, 'qq')
    assert.equal(started.pairAttemptId, attemptId)
    assert.equal(started.qrRevision, 0)
    assert.equal(started.phase, 'pairing')

    // 第一次真实有效的 onQr 把版本推到 1。
    pairOptions.current.onQr('qr-payload-A')
    assert.equal(harness.runtime.qr('qq'), 'qr-payload-A')
    assert.equal(channel(harness, 'qq').qrRevision, 1)
    assert.equal(channel(harness, 'qq').phase, 'waiting')

    // 同一条 QR 再回调不是刷新：版本不变，页面不必重建 img。
    pairOptions.current.onQr('qr-payload-A')
    assert.equal(channel(harness, 'qq').qrRevision, 1)

    // 换一条 QR 才是刷新。
    pairOptions.current.onQr('qr-payload-B')
    assert.equal(harness.runtime.qr('qq'), 'qr-payload-B')
    assert.equal(channel(harness, 'qq').qrRevision, 2)

    // 空文本不是二维码：既不推进版本，也不覆盖已有的 QR。
    pairOptions.current.onQr('')
    assert.equal(channel(harness, 'qq').qrRevision, 2)
    assert.equal(harness.runtime.qr('qq'), 'qr-payload-B')

    // UI 投影只给版本号（缓存键），QR 明文一个字都不进 status。
    assert.ok(!JSON.stringify(harness.runtime.status()).includes('qr-payload'))

    // 取消作废本次尝试：没有尝试就没有二维码，版本回到 0。
    const cancelled = await harness.runtime.cancelPair({ platform: 'qq', attemptId })
    assert.equal(cancelled.status, 'cancelled')
    const settled = channel(harness, 'qq')
    assert.equal(settled.pairAttemptId, null)
    assert.equal(settled.qrRevision, 0)
    assert.equal(harness.runtime.qr('qq'), null)
    assert.ok(!JSON.stringify(harness.runtime.status()).includes('qr-payload'))

    t.diagnostic?.('qrRevision：0 起、有效 A=>1、同 A=>1、B=>2、取消=>0，且 status 投影不含 QR 明文')
})

test('回复投递落盘：key 符合官方 path-safe 合同、sent 持久、重开不重发（development_fake）', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    // close 幂等：即便断言先失败也能收尾。
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-persist', text: '要落盘' },
        anchorOf('m-persist'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-persist' }], assistants: [{ text: '回复已落盘' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 1, '一条回复恰好发一次')

    const entries = [...harness.tables.maps.outgoing.entries()]
    assert.equal(entries.length, 1, '一次投递只落一条 outgoing 记录')
    const [deliveryId, stored] = entries[0]
    assert.match(deliveryId, /^delivery-[0-9a-f]{64}$/, '投递 key 必须是官方认可的 path-safe 键')
    assert.equal(stored.state, 'sent', '平台确认后必须把 sent 持久到 outgoing')
    assert.equal(stored.text, '回复已落盘')
    assert.equal(stored.partIndex, 0)
    assert.equal(stored.partCount, 1)

    await harness.runtime.close()

    // 重开：同一份持久表 + 同一段真实会话内容；重启后算出的 deliveryId 必须与已 sent 的那条相同。
    const reopened = await createHarness({ tables: harness.tables, credentials: harness.credentials })
    t.after(async () => {
        await reopened.runtime.close()
    })
    reopened.chat.appendSpliced('native-m-persist', 'req-m-persist', '要落盘')
    reopened.chat.addTurn({ inputs: [{ rpcId: 'req-m-persist' }], assistants: [{ text: '回复已落盘' }] })
    await settle(reopened.runtime)
    assert.equal(reopened.qq.state.sends.length, 0, '已 sent 的同一投递重开后不得重发')
    assert.deepEqual([...reopened.tables.maps.outgoing.keys()], [deliveryId], '重开不得新建或改写投递身份')
    assert.equal(reopened.tables.maps.outgoing.get(deliveryId).state, 'sent')
})

test('present 交付的文件随回复原样发出：文字之后逐个发文件', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'channel-files-'))
    const file = join(dir, '大纲.md')
    await writeFile(file, '# 大纲\n')
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-file', text: '大纲呢' },
        anchorOf('m-file'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-file' }], assistants: [{ text: '大纲在这里' }], presented: [file] })
    await settle(harness.runtime)
    const sends = harness.qq.state.sends
    assert.equal(sends.length, 2)
    assert.equal(sends[0].text, '大纲在这里')
    assert.equal(sends[1].file.name, '大纲.md')
    assert.equal(Buffer.from(sends[1].file.bytes).toString('utf8'), '# 大纲\n')
    assert.equal(outgoingRows(harness)[1].kind, 'file')
})

test('一轮之中立即发出：锚定对方最近的消息，QQ 给最终回复留一次额度，放不下的如实报告', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-push', text: '读完告诉我' },
        anchorOf('m-push'),
    )
    await settle(harness.runtime)
    const by = { kind: 'session', sessionId: SESSION_ID, role: 'hub' }
    const first = await harness.runtime.push({ sessionId: SESSION_ID, text: '好，我开始读，读完告诉你。', by })
    assert.partialDeepStrictEqual(first, { status: 'sent', platform: 'qq', sent: 1, failed: 0, unknown: 0, held: 0, unsent: 0, repliesLeft: 3 })
    assert.equal(pushedText(first, harness.runtime.labelOf(first.platform)), '已发到QQ：1 片。这条消息还剩 3 次回复。')
    assert.deepEqual(outgoingRows(harness).find(row => row.push === true).by, by, '中途发送记下是谁发的')
    const second = await harness.runtime.push({ sessionId: SESSION_ID, text: 'y'.repeat(3500) })
    assert.partialDeepStrictEqual(second, { status: 'sent', platform: 'qq', sent: 2, failed: 0, unknown: 0, held: 0, unsent: 2, repliesLeft: 1 })
    assert.deepEqual(second.pieces.map(piece => piece.outcome), ['sent', 'sent', 'unsent', 'unsent'])
    assert.deepEqual(await harness.runtime.push({ sessionId: SESSION_ID, text: '再来' }), { status: 'unavailable', reason: 'NO_REPLIES_LEFT', repliesLeft: 1 })
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-push' }], assistants: [{ text: '读完了' }] })
    await settle(harness.runtime)
    const sends = harness.qq.state.sends
    assert.equal(sends.length, 4)
    assert.ok(sends.every(send => send.anchor.messageId === 'm-push'))
    assert.equal(sends[3].text, '读完了')
    assert.deepEqual(await harness.runtime.push({ sessionId: 'session-other', text: 'x' }), { status: 'unavailable', reason: 'NOT_BOUND' })
})

/** 16 位单声道 WAV：rate 采样率，seconds 秒的正弦。 */
function wavBytes(rate = 24000, seconds = 0.2) {
    const samples = Math.round(rate * seconds)
    const pcm = Buffer.alloc(samples * 2)
    for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(6000 * Math.sin(i / 8)), i * 2)
    const header = Buffer.alloc(44)
    header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8); header.write('fmt ', 12)
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24)
    header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36)
    header.writeUInt32LE(pcm.length, 40)
    return Buffer.concat([header, pcm])
}

test('一轮之中发语音：QQ 收到语音片（WAV 原样交给适配器），出站记为 voice；格式读不出记 failed 不发说明', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'channel-voice-'))
    const voice = join(dir, 'say.wav')
    await writeFile(voice, wavBytes())
    const broken = join(dir, 'broken.wav')
    await writeFile(broken, 'not a wav')
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-voice', text: '说给我听' },
        anchorOf('m-voice'),
    )
    await settle(harness.runtime)
    const result = await harness.runtime.push({ sessionId: SESSION_ID, voice })
    assert.partialDeepStrictEqual(result, { status: 'sent', platform: 'qq', sent: 1, failed: 0, unknown: 0, held: 0, unsent: 0, repliesLeft: 3 })
    const sends = harness.qq.state.sends
    assert.equal(sends.length, 1)
    assert.equal(sends[0].voice.path, voice)
    assert.deepEqual(Buffer.from(sends[0].voice.bytes), wavBytes())
    assert.equal(outgoingRows(harness)[0].kind, 'voice')
    const failed = await harness.runtime.push({ sessionId: SESSION_ID, voice: broken })
    assert.deepEqual([failed.sent, failed.failed, failed.unknown], [0, 1, 0])
    assert.equal(sends.length, 1, '读不出时不发送替代文字')
    assert.deepEqual(outgoingRows(harness).map(row => [row.kind, row.state, row.errorCode]), [
        ['voice', 'sent', null], ['voice', 'failed', 'VOICE_FORMAT_UNSUPPORTED'],
    ])
    await assert.rejects(harness.runtime.push({ sessionId: SESSION_ID, voice: '' }), /INVALID_PUSH|voice/)
})

test('模型请求开始重试：对方最近一条还没收到回复时告诉一声，之后的回复照常回这条；已有回复或无关类别不发', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    await options.onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-stall', text: '请处理这个请求' },
        anchorOf('m-stall'),
    )
    await settle(harness.runtime)
    assert.deepEqual(await harness.runtime.noticeStall({ sessionId: SESSION_ID, code: 'AGENT_SDK_TURN_FAILED' }), { status: 'skipped' })
    const noticed = await harness.runtime.noticeStall({ sessionId: SESSION_ID, code: 'TRANSPORT' })
    assert.deepEqual(noticed, { status: 'sent', platform: 'qq' })
    assert.match(harness.qq.state.sends[0].text, /网络断了.*不用重发/)
    assert.equal(outgoingRows(harness)[0].system, 'stall', '渠道自己的固定说明，带 system 标记')
    // 同一条消息已经收到过说明：再次断网不重复告诉。
    assert.deepEqual(await harness.runtime.noticeStall({ sessionId: SESSION_ID, code: 'RATE_LIMIT' }), { status: 'skipped' })
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-stall' }], assistants: [{ text: '已经处理好了' }] })
    await settle(harness.runtime)
    const sends = harness.qq.state.sends
    assert.equal(sends.length, 2)
    assert.equal(sends[1].text, '已经处理好了')
    assert.ok(sends.every(send => send.anchor.messageId === 'm-stall'))
    assert.deepEqual(await harness.runtime.noticeStall({ sessionId: 'session-other', code: 'TRANSPORT' }), { status: 'skipped' })
})

/** development_fake：失败说明只借这一轮实际领走的渠道原件，不借尚未进入该轮的新消息。 */
async function failedNoticeHarness(t, runtime = {}) {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, ...runtime },
    })
    t.after(() => harness.runtime.close())
    await settle(harness.runtime)
    const receive = async (messageId = 'm-failed') => {
        await listenOptions(harness.qq.state).onMessage(
            { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text: '请接着回这条' },
            anchorOf(messageId),
        )
        await settle(harness.runtime)
    }
    await receive()
    const fail = (inputs = [{ rpcId: 'req-m-failed' }]) => harness.chat.addTurn({ inputs, endKind: 'error' })
    const notice = turn => harness.runtime.noticeFailedTurn({ sessionId: SESSION_ID, turn, code: 'TRANSPORT' })
    return { harness, receive, fail, notice }
}

const FAILED_TURN_TEXT = '（刚才这条没回上：出错了，重试也没成。你再发一句，我就接着回这条。）'

test('失败轮说明：本人渠道输入失败时发固定文字和 stall 标记，同一原件连败只说一次', async (t) => {
    const { harness, fail, notice } = await failedNoticeHarness(t)
    assert.deepEqual(await notice(fail().turn), { status: 'sent', platform: 'qq' })
    assert.equal(harness.qq.state.sends[0].text, FAILED_TURN_TEXT)
    const row = outgoingRows(harness)[0]
    assert.equal(row.system, 'stall')
    assert.ok(row.inputRequestIds[0].endsWith(`:turn-failed-${row.anchorKey}`))
    assert.deepEqual(await notice(fail().turn), { status: 'skipped' })
    assert.equal(harness.qq.state.sends.length, 1)
})

test('失败轮说明：程序开的轮、桌面输入和转交输入不借尚未回答的渠道消息发说明', async (t) => {
    const { harness, fail, notice } = await failedNoticeHarness(t)
    for (const inputs of [[], [{ rpcId: 'desktop-failure' }], [{ rpcId: 'external:task-result' }]]) {
        assert.deepEqual(await notice(fail(inputs).turn), { status: 'skipped' })
    }
    // 有渠道收件原件、但属于转交的也不算用户本人说话。
    const entry = [...harness.tables.maps.incoming.entries()][0]
    for (const platformMessageId of ['relay:task-result', `${NUDGE_ID_PREFIX}m-failed`]) {
        const row = { ...entry[1], platformMessageId }
        row.fingerprint = incomingFingerprintOf({ ...row, text: harness.chat.spliceOf(row.requestId).text })
        harness.tables.maps.incoming.set(entry[0], row)
        assert.deepEqual(await notice(fail().turn), { status: 'skipped' })
    }
    assert.equal(harness.qq.state.sends.length, 0)
})

test('失败轮说明：只认指定轮，不借更早失败轮的本人输入给当前程序失败轮发说明', async (t) => {
    const { harness, fail, notice } = await failedNoticeHarness(t)
    const earlier = fail()
    const current = fail([])
    assert.notEqual(current.turn, earlier.turn)
    assert.deepEqual(await notice(current.turn), { status: 'skipped' })
    assert.equal(harness.qq.state.sends.length, 0)
    // 较早失败轮仍可独立发说明，避免把整段历史都忽略而碰巧通过。
    assert.deepEqual(await notice(earlier.turn), { status: 'sent', platform: 'qq' })
    assert.equal(harness.qq.state.sends.length, 1)
})

test('失败轮说明：接群会话只有别人说话不发，本人进群的失败轮照发群', async (t) => {
    const { harness, project } = await groupHarness(t)
    await fromGroup(harness, 'g-failed', '本人先说过一句')
    await settle(harness.runtime)
    const before = harness.account.state.sends.length
    const other = project.addTurn({ inputs: [{ rpcId: 'group-other', source: { kind: 'user', speaker: { kind: 'external' }, via: { exit: 'chat' } } }], endKind: 'error' })
    assert.deepEqual(await harness.runtime.noticeFailedTurn({ sessionId: PROJECT_SESSION, turn: other.turn, code: 'SERVER' }), { status: 'skipped' })
    assert.equal(harness.account.state.sends.length, before)
    const own = project.addTurn({ inputs: [{ rpcId: 'req-g-failed' }], endKind: 'error' })
    assert.deepEqual(await harness.runtime.noticeFailedTurn({ sessionId: PROJECT_SESSION, turn: own.turn, code: 'SERVER' }), { status: 'sent', platform: 'chat' })
    assert.equal(harness.account.state.sends.at(-1).text, FAILED_TURN_TEXT)
    assert.equal(harness.account.state.sends.at(-1).anchor.groupId, '777')
})

test('失败轮说明：额度闸门管的失败不重复说明，额度说明照旧', async (t) => {
    const { harness, fail } = await failedNoticeHarness(t)
    const { turn } = fail()
    const calls = []
    harness.core.executors.gatedFailure = async (sessionId, code) => { calls.push({ sessionId, code }); return true }
    assert.deepEqual(await harness.runtime.noticeFailedTurn({ sessionId: SESSION_ID, turn, code: 'CUSTOM_QUOTA' }), { status: 'skipped' })
    assert.deepEqual(calls, [{ sessionId: SESSION_ID, code: 'CUSTOM_QUOTA' }])
    assert.equal(harness.qq.state.sends.length, 0)
    assert.equal((await harness.runtime.sweepQuota({ quota: limitedQuota([SESSION_ID]) })).sent[0].status, 'sent')
    assert.equal(outgoingRows(harness).at(-1).system, 'quota')
})

test('失败轮说明：已经回答的原件不发，失败说明自身不算回答而真回复算回答', async (t) => {
    const { harness, fail, notice } = await failedNoticeHarness(t)
    await notice(fail().turn)
    // noticeStall 同样消费 answeredAnchor；能发证明失败说明没有把原件算成已回答。
    assert.deepEqual(await harness.runtime.noticeStall({ sessionId: SESSION_ID, code: 'TRANSPORT' }), { status: 'sent', platform: 'qq' })
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-failed' }], assistants: [{ text: '现在真正回上了' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.at(-1).text, '现在真正回上了')
    assert.deepEqual(await harness.runtime.noticeStall({ sessionId: SESSION_ID, code: 'SERVER' }), { status: 'skipped' })
    // 清除失败说明以免去重掩盖 answeredAnchor 的判断。
    for (const [key, row] of harness.tables.maps.outgoing) if (row.system === 'stall' && row.inputRequestIds.some(id => id.endsWith(`:turn-failed-${row.anchorKey}`))) harness.tables.maps.outgoing.delete(key)
    assert.deepEqual(await notice(fail().turn), { status: 'skipped' })
    assert.equal(harness.qq.state.sends.length, 3)
})

test('失败轮说明：休息时段照常立即发', async (t) => {
    const { harness, fail, notice } = await failedNoticeHarness(t, { now: () => bjAt(2, 0, 0) })
    assert.deepEqual(await notice(fail().turn), { status: 'sent', platform: 'qq' })
    assert.equal(harness.qq.state.sends[0].text, FAILED_TURN_TEXT)
})

test('失败轮说明：剩一次回复时不发，给之后的真回复留一次', async (t) => {
    const { harness, fail, notice } = await failedNoticeHarness(t)
    for (let i = 0; i < 3; i += 1) await harness.runtime.push({ sessionId: SESSION_ID, text: `中途发送${i}` })
    assert.deepEqual(await notice(fail().turn), { status: 'unavailable', reason: 'NO_REPLIES_LEFT' })
    assert.equal(harness.qq.state.sends.length, 3)
})

test('失败轮说明：锚定实际进这一轮的原件，不借后来尚未领走的新消息', async (t) => {
    const { harness, receive, fail, notice } = await failedNoticeHarness(t)
    const { turn } = fail()
    await receive('m-next')
    assert.deepEqual(await notice(turn), { status: 'sent', platform: 'qq' })
    assert.equal(harness.qq.state.sends[0].anchor.messageId, 'm-failed')
})

test('失败轮说明：程序轮中途 steer 进来的本人渠道输入也算，原件或 surface 对不上则不猜', async (t) => {
    const { harness, notice } = await failedNoticeHarness(t)
    harness.chat.append('turn/start', { turn: 40 })
    harness.chat.append('assistant/message', { turn: 40, message: { id: 'partial-40', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '程序轮进行中' }] } })
    const native = harness.chat.spliceOf('req-m-failed')
    const input = harness.chat.append('user/message', { id: native.id, role: 'user', source: stampedSource('req-m-failed'), content: [{ type: 'text', text: native.text }] })
    harness.chat.append('turn/end', { turn: 40, reason: { kind: 'error' } })
    const surface = harness.chat.state.surfaceEvents
    harness.chat.state.surfaceEvents = surface.filter(event => event !== input)
    harness.chat.append('session/marker', { note: 'surface input withdrawn' })
    assert.deepEqual(await notice(40), { status: 'skipped' })
    harness.chat.state.surfaceEvents = surface
    harness.chat.append('session/marker', { note: 'surface input restored' })
    assert.deepEqual(await notice(40), { status: 'sent', platform: 'qq' })
})

/* ------------------------------------------------------------------ *
 * 测试聊天（chat）
 * ------------------------------------------------------------------ */

/** 一秒静音的 16 位单声道 WAV。 */
async function silentWav() {
    const pcm = Buffer.alloc(16000 * 2)
    const header = Buffer.alloc(44)
    header.write('RIFF', 0, 'ascii')
    header.writeUInt32LE(36 + pcm.length, 4)
    header.write('WAVE', 8, 'ascii')
    header.write('fmt ', 12, 'ascii')
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20)
    header.writeUInt16LE(1, 22)
    header.writeUInt32LE(16000, 24)
    header.writeUInt32LE(32000, 28)
    header.writeUInt16LE(2, 32)
    header.writeUInt16LE(16, 34)
    header.write('data', 36, 'ascii')
    header.writeUInt32LE(pcm.length, 40)
    const path = join(await mkdtemp(join(tmpdir(), 'channel-voice-')), 'say.wav')
    await writeFile(path, Buffer.concat([header, pcm]))
    return path
}

function fromOfficialQQ(harness, messageId, text = 'QQ') {
    return listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-qq', conversationId: 'owner-qq', senderId: 'owner-qq', messageId, text },
        anchorOf(messageId),
    )
}

async function accountHarness(t, runtime = {}) {
    const harness = await createHarness({
        account: true,
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
            await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
        },
        runtime: { qqRelayWindowMs: 50 * 60_000, ...runtime },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    return harness
}

test('测试聊天：没有回复次数限制，长回复一次发完、不留待；发不了语音，改成音频文件发出', async (t) => {
    const harness = await accountHarness(t)
    await fromAccount(harness, 'a-long', '长回复')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-long' }], assistants: [{ text: 'x'.repeat(5500) }] })
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, 6)
    assert.equal(outgoingRows(harness).filter(row => row.deferred === true).length, 0)
    assert.ok(harness.account.state.sends.every(send => !send.text.includes('QQ 每条消息只能回')), '没有额度说明')
    assert.equal(harness.qq.state.sends.length, 0)

    const voice = await silentWav()
    const pushed = await harness.runtime.push({ sessionId: SESSION_ID, voice })
    assert.equal(pushed.platform, 'chat')
    assert.equal(pushed.repliesLeft, null)
    const last = harness.account.state.sends.at(-1)
    assert.equal(last.voice, undefined, '不把语音交给发不了的平台')
    assert.equal(last.file?.name, 'say.wav', '能发文件：语音改成音频文件发出')
    assert.equal(last.file?.path, voice)
})

test('测试聊天连接状态：断开时状态显示未连接，恢复后显示连着', async (t) => {
    const harness = await accountHarness(t)
    await fromOfficialQQ(harness, 'q-1')
    await settle(harness.runtime)
    harness.advance(60_000)
    await fromAccount(harness, 'a-1')
    await settle(harness.runtime)
    assert.equal(channel(harness, 'chat').connected, true)
    listenOptions(harness.account.state).onLive(false)
    assert.equal(channel(harness, 'chat').connected, false)
    listenOptions(harness.account.state).onLive(true)
    assert.equal(channel(harness, 'chat').connected, true)
})

test('重连一次（Watchdog）：停掉断开的连接、重新连上；没有绑定的平台不动，未装配的平台报错', async (t) => {
    const harness = await accountHarness(t)
    assert.equal(harness.account.state.listens.length, 1)
    listenOptions(harness.account.state).onLive(false)
    assert.equal(channel(harness, 'chat').connected, false)
    assert.deepEqual(await harness.runtime.reconnect('chat'), { status: 'reconnecting' })
    await waitFor(() => harness.account.state.listens.length === 2 && channel(harness, 'chat').connected, '重新连上')
    assert.equal(harness.account.state.listens[0].signal.aborted, true, '旧连接已停')
    assert.equal(harness.qq.state.listens.length, 1, '别的平台不动')
    assert.deepEqual(await harness.runtime.reconnect('weixin'), { status: 'unbound' })
    await assert.rejects(harness.runtime.reconnect('telegram'), { code: 'UNKNOWN_PLATFORM' })
})

test('测试聊天掉线告警：断开超过时限经官方 QQ 发一次；当时没有可用锚点就等对方从官方 QQ 说话后再发', async (t) => {
    const harness = await accountHarness(t, { downAlarmMs: 10 * 60_000 })
    await fromAccount(harness, 'a-1')
    await settle(harness.runtime)
    listenOptions(harness.account.state).onLive(false)
    harness.advance(11 * 60_000)
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0, '官方 QQ 没有锚点：不发')
    assert.equal(harness.account.state.sends.length, 0, '不往断开的测试聊天发')
    assert.equal(outgoingRows(harness).filter(row => row.push === true).length, 0, '不留下未送达记录')

    await fromOfficialQQ(harness, 'q-1', '怎么不回了')
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), [downNoticeOf('测试聊天', true)])
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 1, '一次断开只告警一次')
})

test('测试聊天掉线告警：官方 QQ 的回复次数用完、微信还在上下文里时改经微信发出，不再等对方说话', async (t) => {
    const harness = await createHarness({
        account: true,
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
            await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' })
            await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
        },
        runtime: { qqRelayWindowMs: 50 * 60_000, downAlarmMs: 10 * 60_000 },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'w-1', text: '微信' },
        anchorOf('w-1', { contextToken: 'ct-w-1' }),
    )
    await settle(harness.runtime)
    harness.advance(60_000)
    await fromOfficialQQ(harness, 'q-1')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-q-1' }], assistants: [{ text: 'a'.repeat(3500) }] })
    await settle(harness.runtime)
    const qqSends = harness.qq.state.sends.length
    harness.advance(60_000)
    await fromAccount(harness, 'a-1')
    await settle(harness.runtime)
    listenOptions(harness.account.state).onLive(false)
    harness.advance(11 * 60_000)
    await settle(harness.runtime)
    assert.deepEqual(harness.weixin.state.sends.map(send => send.text).filter(text => text === downNoticeOf('测试聊天', true)), [downNoticeOf('测试聊天', true)])
    assert.equal(harness.qq.state.sends.length, qqSends, '官方 QQ 没有额度，不往那里发')
})

test('测试聊天配对：用真实的中枢准入 helper，验证码填对后绑定、连接并结束这次尝试', async (t) => {
    const harness = await createHarness({ account: true, createIngress: createMainTextIngress })
    t.after(async () => {
        await harness.runtime.close()
    })
    harness.account.state.pairImpl = async options => {
        const code = await options.getVerifyCode({ signal: options.signal })
        assert.equal(code, '123456')
        return [{ platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa', credential: { url: 'ws://bridge', token: 't', accountId: 'account-qa', ownerId: 'owner-qa' } }]
    }
    const { attemptId } = await harness.runtime.beginPair('chat')
    await waitFor(() => channel(harness, 'chat').phase === 'need-verify', '等验证码')
    await harness.runtime.verifyCode({ platform: 'chat', attemptId, code: '123456' })
    await waitFor(() => channel(harness, 'chat').pairAttemptId === null, '尝试结束')
    await waitFor(() => channel(harness, 'chat').connected, '已连接')
    const view = channel(harness, 'chat')
    assert.equal(view.errorCode, null)
    assert.equal(view.accountId, 'account-qa')
    assert.equal(harness.account.state.listens.length, 1, '配对后开始收件')
    assert.equal(harness.tables.maps.bindings.get('chat').enabled, true)
})

test('配对保存卡住：超过时限结束这次尝试并报 PAIR_SAVE_TIMEOUT；晚到的保存停用它写下的绑定', async (t) => {
    const harness = await createHarness({ account: true, runtime: { pairCommitTimeoutMs: 20 } })
    t.after(async () => {
        await harness.runtime.close()
    })
    harness.account.state.pairImpl = async () => [
        { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa', credential: { url: 'ws://bridge', token: 't', accountId: 'account-qa', ownerId: 'owner-qa' } },
    ]
    const stuck = deferred()
    harness.credentials.hooks.beforeRead = () => stuck.promise
    await harness.runtime.beginPair('chat')
    await new Promise(resolve => setTimeout(resolve, 60))
    await flush()
    const view = channel(harness, 'chat')
    assert.equal(view.pairAttemptId, null, '尝试已结束，不会一直停在连接中')
    assert.equal(view.phase, 'error')
    assert.equal(view.errorCode, 'PAIR_SAVE_TIMEOUT')
    // 卡住的保存不再占着配对链：断开照常完成。
    assert.deepEqual(await harness.runtime.disconnect('chat'), { status: 'disconnected' })
    assert.equal(harness.tables.maps.bindings.get('chat'), undefined)

    harness.credentials.hooks.beforeRead = null
    stuck.resolve()
    for (let index = 0; index < 20; index += 1) await flush()
    assert.equal(harness.tables.maps.bindings.get('chat'), undefined, '晚到的保存不会复活已断开的绑定')
    assert.equal(harness.account.state.listens.length, 0, '不开始收件')
})

test('已保存的测试聊天绑定重启后直接用真实准入 helper 连上，不用重新配对', async (t) => {
    const harness = await createHarness({
        account: true,
        createIngress: createMainTextIngress,
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' }),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await waitFor(() => channel(harness, 'chat').connected, '已连接')
    assert.equal(channel(harness, 'chat').errorCode, null)
    assert.equal(harness.account.state.listens.length, 1)
})

/* ------------------------------------------------------------------ *
 * 测试聊天群：一个群对应一个项目会话
 * ------------------------------------------------------------------ */

const PROJECT_SESSION = 'session-project-yuanhang'
/** 测试用的群解析规则：群「项目-远航」接远航的项目会话；别的「项目-」群说明没有这个项目；其余不管（返回 null）。 */
const voyageResolver = async ({ groupName }) => {
    if (groupName === '项目-远航') return { sessionId: PROJECT_SESSION, sessionTitle: '远航·项目会话' }
    return groupName.startsWith('项目-') ? { reason: '没有这个项目' } : null
}

/** 中枢绑着测试聊天私聊，另登记一个「远航·项目会话」；准入按绑定的会话插进对应会话。 */
async function groupHarness(t, options = {}) {
    const project = createChatSession(PROJECT_SESSION)
    const harness = await createHarness({
        account: true,
        accountPlatform: options.accountPlatform,
        extraChats: [project],
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, {
                platform: 'chat',
                accountId: options.accountId ?? 'account-qa',
                senderId: options.senderId ?? 'owner-qa',
                ...options.credential === undefined ? {} : { credential: options.credential },
            })
        },
        admit: async (message, binding, spliceMain) => {
            const original = binding.sessionId === PROJECT_SESSION
                ? project.appendSpliced(`native-${message.messageId}`, `req-${message.messageId}`, message.text)
                : spliceMain(message.messageId, message.text)
            return { status: 'accepted', sessionId: binding.sessionId, requestId: `req-${message.messageId}`, messageId: original.id, seq: original.seq }
        },
        runtime: {
            resolveGroup: voyageResolver,
            ...options.runtime,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    return { harness, project }
}

function fromGroup(harness, messageId, text, { groupName = '项目-远航', group = '777', images } = {}) {
    return listenOptions(harness.account.state).onMessage(
        { kind: 'group', platform: 'chat', accountId: 'account-qa', conversationId: `group:${group}`, senderId: 'owner-qa', messageId, text, groupName, ...images === undefined ? {} : { images } },
        { groupId: group, messageId },
    )
}

test('测试聊天群：群名「项目-远航」第一次说话就绑定到远航的项目会话；群里的话进项目会话，回复、中途发送、转交都发回群', async (t) => {
    const { harness, project } = await groupHarness(t)
    const owner = harness.tables.maps.bindings.get('chat')
    await fromGroup(harness, 'g-1', '第三章再看看')
    const group = harness.tables.maps.bindings.get('chat-group-777')
    assert.equal(group.sessionId, PROJECT_SESSION)
    assert.equal(group.conversationId, 'group:777')
    assert.equal(group.ownerBindingId, owner.bindingId)
    assert.deepEqual([group.groupName, group.sessionTitle, group.projectTitle], ['项目-远航', '远航·项目会话', undefined])
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-g-1')?.text, '第三章再看看')
    assert.equal(harness.chat.spliceOf('req-g-1'), undefined, '不进中枢')

    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '第三章的问题在这里' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => [send.peerId, send.text]), [['group:777', '第三章的问题在这里']])

    const pushed = await harness.runtime.push({ sessionId: PROJECT_SESSION, text: '进度：改完了' })
    assert.equal(pushed.platform, 'chat')
    assert.equal(harness.account.state.sends.at(-1).peerId, 'group:777')
    // 接群会话里没有渠道输入的轮：去向是 {to:'exit'} 或代用户的发到群里；别的会话开的轮不外发（程序开的发）。
    const sendsBefore = harness.account.state.sends.length
    project.addTurn({ inputs: [{ rpcId: 'main-said-1', text: '中枢转来的话', source: { kind: 'message-channels-session', deliveryKey: 'main-said-1', speaker: { kind: 'session', sessionId: SESSION_ID } } }], assistants: [{ text: '不外发' }], route: { to: 'origin' } })
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, sendsBefore, '别的会话开的一轮不外发')
    project.addTurn({ inputs: [{ rpcId: 'main-said-2', text: '在群里说一声' }], assistants: [{ text: '初稿好了' }], route: { to: 'exit' } })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(sendsBefore).map(send => [send.peerId, send.text]), [['group:777', '初稿好了']], '要发到出口的发到群里')
    project.addTurn({ inputs: [{ rpcId: 'schedule-1', text: '到点了' }], assistants: [{ text: '提醒：开会' }], route: { onBehalfOfUser: true } })
    project.addTurn({ inputs: [{ rpcId: 'main-said-3', text: '等一下' }], reply: { kind: 'wait' }, assistants: [{ text: '[等待]' }], route: { to: 'exit' } })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(sendsBefore + 1).map(send => [send.peerId, send.text]), [['group:777', '提醒：开会']], '代用户的发到群里；等待标记不发')

    assert.deepEqual(channel(harness, 'chat').groups, [{ groupId: '777', name: '项目-远航', session: '远航·项目会话', sessionId: PROJECT_SESSION, gone: null }])
    assert.ok(harness.runtime.boundSessionIds().has(PROJECT_SESSION), '项目会话也拿到等待约定')

    // 私聊照旧进中枢，回复发到私聊。
    await fromAccount(harness, 'a-1', '私聊')
    await settle(harness.runtime)
    assert.equal(harness.chat.spliceOf('req-a-1')?.text, '私聊')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '私聊回复' }] })
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.at(-1).peerId, 'owner-qa')
})

test('测试聊天群：同一本机消息号在私聊与群里是两条消息，各记在自己的绑定下；重推的重复只收一次；群绑定没有游标', async (t) => {
    const { harness, project } = await groupHarness(t)
    await fromGroup(harness, 'group:777/7703900000000000005', '群里')
    await fromAccount(harness, 'private:owner-qa/7703900000000000005', '私聊')
    await fromGroup(harness, 'group:777/7703900000000000005', '群里')
    const group = harness.tables.maps.bindings.get('chat-group-777')
    const owner = harness.tables.maps.bindings.get('chat')
    assert.equal('cursor' in group, false)
    const rows = [...harness.tables.maps.incoming.values()].map(row => [row.bindingId, row.platformMessageId])
    assert.deepEqual(rows.sort(), [
        [group.bindingId, 'group:777/7703900000000000005'],
        [owner.bindingId, 'private:owner-qa/7703900000000000005'],
    ].sort())
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-group:777/7703900000000000005')?.text, '群里')
    assert.equal(harness.chat.spliceOf('req-private:owner-qa/7703900000000000005')?.text, '私聊')
})

test('收件答复：私聊存下 persisted、重复 duplicate；群绑不上（没有项目）rejected；宿主暂时查不了项目 retry，之后查得了 persisted', async (t) => {
    let lookupFails = true
    const { harness, project } = await groupHarness(t, {
        runtime: {
            resolveGroup: async (group) => {
                if (lookupFails) throw new Error('workspace registry is busy')
                return voyageResolver(group)
            },
        },
    })
    assert.deepEqual(await fromAccount(harness, 'a-1', '私聊'), { status: 'persisted' })
    assert.deepEqual(await fromAccount(harness, 'a-1', '私聊'), { status: 'duplicate' })
    assert.deepEqual(await fromGroup(harness, 'g-1', '项目群第一句'), { status: 'retry' })
    assert.equal(harness.tables.maps.bindings.get('chat-group-777'), undefined)
    assert.equal([...harness.tables.maps.incoming.values()].some(row => row.platformMessageId === 'g-1'), false, '没存下')
    lookupFails = false
    assert.deepEqual(await fromGroup(harness, 'g-1', '项目群第一句'), { status: 'persisted' })
    assert.equal(harness.tables.maps.bindings.get('chat-group-777').sessionId, PROJECT_SESSION)
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-g-1')?.text, '项目群第一句')
    assert.deepEqual(await fromGroup(harness, 'x-1', '闲聊', { groupName: '闲聊', group: '888' }), { status: 'rejected' })
    assert.deepEqual(await fromGroup(harness, 'y-1', '没有群名', { groupName: '', group: '999' }), { status: 'retry' })
})

test('测试聊天群：群名不对或没有这个项目时不处理，转交中枢说明一次；再说话不重复说明', async (t) => {
    const { harness } = await groupHarness(t)
    await fromAccount(harness, 'a-1', '先在私聊说一句')
    await settle(harness.runtime)
    await fromGroup(harness, 'x-1', '随便聊', { groupName: '闲聊', group: '888' })
    await fromGroup(harness, 'x-2', '再说一句', { groupName: '闲聊', group: '888' })
    await fromGroup(harness, 'y-1', '这个项目呢', { groupName: '项目-不存在', group: '999' })
    await settle(harness.runtime)
    assert.equal(harness.tables.maps.bindings.get('chat-group-888'), undefined)
    assert.equal(harness.tables.maps.bindings.get('chat-group-999'), undefined)
    const rows = [...harness.tables.maps.incoming.values()]
    assert.ok(!rows.some(row => row.conversationId.startsWith('group:')), '群里的话不留原件')
    const notices = harness.core.delivered.filter(item => item.key.startsWith('group-unbound-'))
    assert.equal(notices.length, 2, '两个群各说明一次')
    assert.ok(notices.every(item => item.sessionId === SESSION_ID && item.source.kind === 'channel-notice' && item.speaker.kind === 'program'), '经核心交给中枢，记成渠道说的')
    assert.deepEqual(notices[0].reply, { onBehalfOfUser: true }, '用户刚在群里说了话：回复立即发')
    assert.ok(notices.some(item => item.text.includes('没有处理：这个群还没接会话。')), '规则不管的群')
    assert.ok(notices.some(item => item.text.includes('没有处理：没有这个项目。')), '规则给的原因照写')
    assert.ok(notices.every(item => item.text.includes('assistant_channel_group')), '告诉中枢怎么手动接')
})

test('测试聊天群：没有群解析规则时不自动接、中枢收到说明；规则可以在运行中设和撤销，已有时再设报错；断开测试聊天时群绑定一起删掉', async (t) => {
    const { harness } = await groupHarness(t)
    await fromGroup(harness, 'g-1', '你好')
    assert.ok(harness.tables.maps.bindings.get('chat-group-777') !== undefined)
    assert.deepEqual(await harness.runtime.disconnect('chat'), { status: 'disconnected' })
    assert.equal(harness.tables.maps.bindings.get('chat-group-777'), undefined)

    const bare = await groupHarness(t, { runtime: { resolveGroup: undefined } })
    assert.deepEqual(await fromGroup(bare.harness, 'g-2', '你好'), { status: 'rejected' })
    assert.equal(bare.harness.tables.maps.bindings.get('chat-group-777'), undefined)
    await settle(bare.harness.runtime)
    const notice = bare.harness.core.delivered.find(item => item.key.startsWith('group-unbound-777-'))
    assert.match(notice.text, /没有处理：这个群还没接会话。[\s\S]*assistant_channel_group/)

    const dispose = bare.harness.runtime.setGroupResolver(voyageResolver)
    assert.throws(() => bare.harness.runtime.setGroupResolver(async () => null), /已经有群解析规则了/)
    assert.deepEqual(await fromGroup(bare.harness, 'g-3', '再说一句'), { status: 'persisted' })
    assert.equal(bare.harness.tables.maps.bindings.get('chat-group-777').sessionId, PROJECT_SESSION)
    dispose()
    const again = bare.harness.runtime.setGroupResolver(async () => null)
    again()
})

test('旧版写下的投递记录照样打得开：0.1.0-preview.1 带 sentText 的记录过得了严格的结构（去掉这个字段曾让渠道起不来）', () => {
    const legacy = {
        bindingId: 'binding-1', sessionId: 'session-hub', turn: 12, endSeq: 40, sourceSeqs: [38], inputRequestIds: ['channel-ingress:1:abc'],
        partIndex: 0, partCount: 1, mainTurn: true, text: '见 https://example.com/a', sentText: '见 （链接见电脑）',
        anchorKey: 'galatea-channels/anchor-1', state: 'sent',
        receipt: { kind: 'platform-accepted', platformMessageId: 'msg-1', clientId: null }, errorCode: null,
    }
    const parsed = channelTableSchemas.outgoing.parse(legacy)
    assert.equal(parsed.text, legacy.text)
})

test('网址照原文发：交给平台的是原文，投递记录里也只有原文', async (t) => {
    const linked = '参考 [这篇](https://arxiv.org/pdf/1) 和 https://www.youtube.com/watch?v=x'
    const harness = await accountHarness(t)
    await fromOfficialQQ(harness, 'q-link', '官方提问')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-q-link' }], assistants: [{ text: linked }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), [linked], '交给平台的是原文')
    const row = outgoingRows(harness).find(item => item.bindingId === harness.tables.maps.bindings.get('qq').bindingId && item.state === 'sent')
    assert.equal(row.text, linked)
    assert.equal('sentText' in row, false)
})

test('没写文字的说明只给这次启动之后结束的轮：之前结束的空轮不补发', async (t) => {
    let clock = 1_000_000
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
        },
        runtime: { now: () => (clock += 1) },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-qq', conversationId: 'owner-qq', senderId: 'owner-qq', messageId: 'm-qq', text: 'QQ 提问' },
        anchorOf('m-qq'),
    )
    await settle(harness.runtime)
    // 会话事件的时间（1000 起）早于运行态启动：当作升级前就结束的轮。
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-qq' }], assistants: [{ blocks: [{ type: 'reasoning', text: '思考过程' }] }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 0)
})

test('有发送节奏的平台（适配器的 paceMs）按节奏等待后发出：第一片不扣已过去的时间，之后扣；没有节奏的官方 QQ 只保留常规间隔', async (t) => {
    const waits = []
    const harness = await accountHarness(t, { sleep: async milliseconds => { waits.push(milliseconds) } })
    await fromAccount(harness, 'a-pace', '测试聊天提问')
    await settle(harness.runtime)
    waits.length = 0
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-pace' }], assistants: [{ text: 'x'.repeat(2500) }] })
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, 3)
    const paced = waits.filter(milliseconds => milliseconds > 0)
    assert.equal(paced.length, 3, '每片发出前都等')
    assert.equal(paced[0], CHAT_PACE.first, '第一片按节奏等，不扣已过去的时间')
    assert.ok(paced.slice(1).every(milliseconds => milliseconds > CHAT_PACE.next - 100 && milliseconds <= CHAT_PACE.next), `后续扣掉已过去的时间 ${paced}`)

    harness.advance(60_000)
    await fromOfficialQQ(harness, 'q-pace', '官方提问')
    await settle(harness.runtime)
    waits.length = 0
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-q-pace' }], assistants: [{ text: 'y'.repeat(2500) }] })
    await settle(harness.runtime)
    assert.ok(waits.every(milliseconds => milliseconds <= 2000), `官方 QQ 只有常规间隔 ${waits}`)
})

test('节奏在每个绑定自己的后台投递里等：不挡官方 QQ 的收发；wake 等到它发完', async (t) => {
    let release
    const gate = new Promise(resolve => {
        release = resolve
    })
    let holding = false
    const harness = await accountHarness(t, {
        sleep: async milliseconds => {
            if (holding && milliseconds >= 500) await gate
        },
    })
    await fromAccount(harness, 'a-slow', '测试聊天提问')
    await settle(harness.runtime)
    holding = true
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-slow' }], assistants: [{ text: '测试聊天的回复' }] })
    let woke = false
    const waking = harness.runtime.wake().then(() => {
        woke = true
    })
    await flush()
    await fromOfficialQQ(harness, 'q-fast', '官方提问')
    await waitFor(() => incomingRows(harness).some(([, row]) => row.platformMessageId === 'q-fast' && row.state === 'accepted'), '官方 QQ 的话已准入')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-q-fast' }], assistants: [{ text: '官方的回复' }] })
    harness.runtime.wake().catch(() => {})
    await waitFor(() => harness.qq.state.sends.length === 1, '官方 QQ 的回复不等测试聊天')
    assert.equal(harness.account.state.sends.length, 0, '测试聊天还在等')
    assert.equal(woke, false, 'wake 等测试聊天发完')
    release()
    await waking
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['测试聊天的回复'])
})

/* ------------------------------------------------------------------ *
 * 测试聊天群接任意会话、一句话改绑、会话不在了、任务进度
 * ------------------------------------------------------------------ */

const OTHER_SESSION = 'session-shilishu'
const PNG = { mediaType: 'image/png', data: 'iVBORw0KGgo=' }

/** 中枢绑着测试聊天私聊，另登记「远航·项目会话」与另一个普通会话；测试聊天在三个群里。 */
async function sessionsHarness(t, options = {}) {
    const project = createChatSession(PROJECT_SESSION)
    const other = createChatSession(OTHER_SESSION)
    const archived = new Set()
    const harness = await createHarness({
        account: true,
        extraChats: [project, other],
        session: options.session,
        fakeCore: options.fakeCore,
        // 重开用例传入上一个运行态的持久表与凭据：绑定已在里面，不再预置。
        tables: options.tables,
        credentials: options.credentials,
        seed: options.tables !== undefined ? undefined : async ({ tables, credentials }) => {
            const { binding } = await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
            await options.seed?.({ tables, owner: binding })
        },
        admit: async (message, binding, spliceMain) => {
            const hooked = await options.admitHook?.(message, binding)
            if (hooked !== undefined) return hooked
            const fixture = binding.sessionId === PROJECT_SESSION ? project : binding.sessionId === OTHER_SESSION ? other : null
            const original = fixture === null
                ? spliceMain(message.messageId, message.text)
                : fixture.appendSpliced(`native-${message.messageId}`, `req-${message.messageId}`, message.text)
            return { status: 'accepted', sessionId: binding.sessionId, requestId: `req-${message.messageId}`, messageId: original.id, seq: original.seq }
        },
        runtime: {
            resolveGroup: voyageResolver,
            isArchived: async id => archived.has(id),
            ...options.runtime,
        },
    })
    harness.account.state.groupList = [{ groupId: '777', name: '项目-远航' }, { groupId: '888', name: '闲聊' }, { groupId: '999', name: '示例书讨论' }]
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    return { harness, project, other, archived }
}

function sendsTo(harness, peerId) {
    return harness.account.state.sends.filter(send => send.peerId === peerId).map(send => send.text)
}

/** 转到中枢的群消息（经核心交给中枢的）。 */
function movedRows(harness) {
    return harness.core.delivered.filter(item => item.key.startsWith('group-moved-'))
}

test('群接任意会话：中枢把一个名字随意的群接到普通会话，群里的话进它、回复发回群；群里收到绑定确认（系统行）', async (t) => {
    const { harness, other } = await sessionsHarness(t)
    const result = await harness.runtime.bindGroup({ caller: SESSION_ID, group: '闲聊', sessionId: OTHER_SESSION, sessionTitle: '示例书·项目会话' })
    assert.equal(result.status, 'bound')
    assert.equal(result.groupId, '888')
    assert.equal(result.confirmed, true)
    const row = harness.tables.maps.bindings.get('chat-group-888')
    assert.equal(row.sessionId, OTHER_SESSION)
    assert.equal(row.sessionTitle, '示例书·项目会话')
    assert.equal(row.groupName, '闲聊')
    assert.equal(row.ownerBindingId, harness.tables.maps.bindings.get('chat').bindingId)
    assert.deepEqual(sendsTo(harness, 'group:888'), [GROUP_NOTICES.bound('示例书·项目会话')])
    const confirmation = outgoingRows(harness).find(item => item.system === 'group')
    assert.equal(confirmation.push, true)
    assert.equal(confirmation.state, 'sent')

    await fromGroup(harness, 'g-1', '第一章', { groupName: '闲聊', group: '888' })
    await settle(harness.runtime)
    assert.equal(other.spliceOf('req-g-1')?.text, '第一章')
    other.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '收到' }] })
    await settle(harness.runtime)
    assert.equal(sendsTo(harness, 'group:888').at(-1), '收到')
    assert.deepEqual(harness.runtime.groupOfSession(OTHER_SESSION), { groupId: '888', name: '闲聊', label: '测试聊天' })
    assert.equal(harness.runtime.groupOfSession(SESSION_ID), null)
    assert.deepEqual(harness.runtime.exitSessions().find(item => item.as === 'hub'), { sessionId: SESSION_ID, as: 'hub' }, '中枢就是中枢')
    assert.deepEqual(channel(harness, 'chat').groups, [{ groupId: '888', name: '闲聊', session: '示例书·项目会话', sessionId: OTHER_SESSION, gone: null }])
    assert.equal((await harness.runtime.bindGroup({ caller: SESSION_ID, group: '888', sessionId: OTHER_SESSION })).status, 'same')
})

test('群绑定运行态拒绝把群接到已登记的值班会话，包括值班停用期间', async (t) => {
    const { harness } = await sessionsHarness(t)
    harness.core.sessions.duty = () => null
    harness.core.sessions.isStoredDuty = id => id === OTHER_SESSION
    const result = await harness.runtime.bindGroup({ caller: SESSION_ID, group: '888', sessionId: OTHER_SESSION })
    assert.deepEqual(result, { status: 'refused', reason: 'SESSION_DUTY' })
    assert.equal(harness.runtime.groupOfSession(OTHER_SESSION), null)
})

test('群一对一：会话已接别的群时拒绝，带 replace 时先解绑那个群（它收到解绑确认）；两个群同时接同一个会话只成一个', async (t) => {
    const { harness } = await sessionsHarness(t)
    const bind = request => harness.runtime.bindGroup({ caller: SESSION_ID, ...request })
    assert.equal((await bind({ group: '888', sessionId: OTHER_SESSION, sessionTitle: '示例书' })).status, 'bound')
    const taken = await bind({ group: '999', sessionId: OTHER_SESSION, sessionTitle: '示例书' })
    assert.equal(taken.reason, 'SESSION_TAKEN')
    assert.equal(taken.group.groupId, '888')
    assert.equal(harness.tables.maps.bindings.get('chat-group-999'), undefined)

    const replaced = await bind({ group: '999', sessionId: OTHER_SESSION, sessionTitle: '示例书', replace: true })
    assert.equal(replaced.status, 'bound')
    assert.equal(replaced.replaced.groupId, '888')
    const old = harness.tables.maps.bindings.get('chat-group-888')
    assert.equal(old.enabled, false)
    assert.equal(typeof old.unboundAt, 'number')
    assert.equal(sendsTo(harness, 'group:888').at(-1), GROUP_NOTICES.unbound())
    assert.equal(sendsTo(harness, 'group:999').at(-1), GROUP_NOTICES.bound('示例书'))
    assert.equal(harness.tables.maps.bindings.get('chat-group-999').sessionId, OTHER_SESSION)

    const both = await Promise.all([
        bind({ group: '777', sessionId: PROJECT_SESSION }),
        bind({ group: '888', sessionId: PROJECT_SESSION }),
    ])
    assert.deepEqual(both.map(item => item.status).sort(), ['bound', 'refused'])
    assert.equal(both.find(item => item.status === 'refused').reason, 'SESSION_TAKEN')
})

test('群改绑：原地换会话——绑定身份不变，旧会话的等待作废，群里收到改接确认；还没准入的话跟着进新会话', async (t) => {
    const { harness, project, other } = await sessionsHarness(t, { runtime: { mergeTextMs: 12_000, waitTimeoutMs: 180_000 } })
    await fromGroup(harness, 'g-1', '先说一句')
    harness.advance(13_000)
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-g-1')?.text, '先说一句')
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], reply: { kind: 'wait' }, assistants: [{ text: '[等待]' }] })
    await settle(harness.runtime)
    const before = harness.tables.maps.bindings.get('chat-group-777')
    assert.equal(outgoingRows(harness).find(row => row.kind === 'wait').waitState, 'waiting')

    // 群接的会话（远航）在群里被要求“改绑到示例书”：不写 group 就是自己的群。
    const moved = await harness.runtime.bindGroup({ caller: PROJECT_SESSION, sessionId: OTHER_SESSION, sessionTitle: '示例书·项目会话' })
    assert.equal(moved.status, 'rebound')
    assert.equal(moved.previous.sessionId, PROJECT_SESSION)
    const after = harness.tables.maps.bindings.get('chat-group-777')
    assert.equal(after.bindingId, before.bindingId)
    assert.equal(after.sessionId, OTHER_SESSION)
    assert.equal(after.projectTitle, undefined)
    assert.equal(outgoingRows(harness).find(row => row.kind === 'wait').waitState, 'superseded', '旧会话的等待不再提醒新会话')
    assert.equal(sendsTo(harness, 'group:777').at(-1), GROUP_NOTICES.rebound('示例书·项目会话'))

    // 改接之后到的话进新会话（准入助手按新会话重建）。
    await fromGroup(harness, 'g-2', '改接以后的话')
    harness.advance(13_000)
    await settle(harness.runtime)
    assert.equal(other.spliceOf('req-g-2')?.text, '改接以后的话')
    assert.equal(project.spliceOf('req-g-2'), undefined)

    // 还在合并等待里的话，改绑后跟着进新会话。
    await fromGroup(harness, 'g-3', '还没交出去的话')
    assert.equal((await harness.runtime.bindGroup({ caller: SESSION_ID, group: '777', sessionId: PROJECT_SESSION, sessionTitle: '远航·项目会话' })).status, 'rebound')
    harness.advance(13_000)
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-g-3')?.text, '还没交出去的话')
    assert.equal(other.spliceOf('req-g-3'), undefined)
})

test('群绑定工具的调用者与目标：没接群的会话只能把群接到自己；接着群的会话只动自己的群；任务会话、中枢、归档与打不开的会话都不行', async (t) => {
    const { harness, archived } = await sessionsHarness(t)
    const bind = request => harness.runtime.bindGroup(request)
    const reason = result => result.reason
    assert.equal(reason(await bind({ caller: OTHER_SESSION, group: '888', sessionId: PROJECT_SESSION })), 'SELF_ONLY')
    assert.equal((await bind({ caller: OTHER_SESSION, group: '闲聊', sessionId: OTHER_SESSION, sessionTitle: '示例书' })).status, 'bound')
    assert.equal(reason(await bind({ caller: OTHER_SESSION, group: '999', sessionId: OTHER_SESSION })), 'GROUP_NOT_OWN')
    assert.equal(reason(await harness.runtime.unbindGroup({ caller: OTHER_SESSION, group: '777' })), 'GROUP_NOT_OWN')
    assert.equal(reason(await bind({ caller: 'session-task-abc', group: '999', sessionId: 'session-task-abc' })), 'NOT_ALLOWED')
    assert.equal(reason(await bind({ caller: SESSION_ID, group: '999', sessionId: 'session-task-abc' })), 'SESSION_TASK')
    assert.equal(reason(await bind({ caller: SESSION_ID, group: '999', sessionId: SESSION_ID })), 'SESSION_MAIN')
    assert.equal(reason(await bind({ caller: SESSION_ID, group: '999', sessionId: 'session-nowhere' })), 'SESSION_UNKNOWN')
    archived.add(PROJECT_SESSION)
    assert.equal(reason(await bind({ caller: SESSION_ID, group: '999', sessionId: PROJECT_SESSION })), 'SESSION_ARCHIVED')
    archived.delete(PROJECT_SESSION)
    assert.equal(reason(await bind({ caller: SESSION_ID, group: '123', sessionId: PROJECT_SESSION })), 'GROUP_UNKNOWN')
    assert.equal(reason(await bind({ caller: SESSION_ID, group: '没有这个群', sessionId: PROJECT_SESSION })), 'GROUP_UNKNOWN')
    assert.equal(reason(await bind({ caller: PROJECT_SESSION, sessionId: PROJECT_SESSION })), 'GROUP_REQUIRED')
    assert.equal(reason(await harness.runtime.unbindGroup({ caller: PROJECT_SESSION, group: '888' })), 'NOT_ALLOWED')
    harness.account.state.groupList = null
    assert.equal(reason(await bind({ caller: SESSION_ID, group: '999', sessionId: PROJECT_SESSION })), 'NOT_CONNECTED')
    harness.account.state.groupList = [{ groupId: '777', name: '项目-远航' }, { groupId: '888', name: '闲聊' }, { groupId: '999', name: '示例书讨论' }]

    assert.deepEqual((await harness.runtime.listGroups({ caller: OTHER_SESSION })).groups.map(group => group.groupId), ['888'])
    const all = await harness.runtime.listGroups({ caller: SESSION_ID })
    assert.deepEqual(all.groups.map(group => [group.groupId, group.sessionId]), [['888', OTHER_SESSION], ['777', null], ['999', null]])
    assert.equal((await harness.runtime.listGroups({ caller: 'session-task-abc' })).reason, 'NOT_ALLOWED')
})

test('群按群名自动绑定：项目会话已接别的群时不绑、中枢说明一次；解绑过的「项目-」群不被绑回，每次解绑说明一次', async (t) => {
    const { harness } = await sessionsHarness(t)
    await fromAccount(harness, 'a-1', '私聊先说一句')
    await settle(harness.runtime)
    assert.equal((await harness.runtime.bindGroup({ caller: SESSION_ID, group: '888', sessionId: PROJECT_SESSION, sessionTitle: '远航·项目会话' })).status, 'bound')
    await fromGroup(harness, 'g-1', '远航群里说话')
    await fromGroup(harness, 'g-2', '再说一句')
    await settle(harness.runtime)
    assert.equal(harness.tables.maps.bindings.get('chat-group-777'), undefined)
    const takenNotices = harness.core.delivered.filter(item => item.key.startsWith('group-unbound-777-') && !item.key.includes('-at-'))
    assert.equal(takenNotices.length, 1)
    assert.match(takenNotices[0].text, /已经接了别的群/)

    assert.equal((await harness.runtime.unbindGroup({ caller: SESSION_ID, group: '888' })).status, 'unbound')
    await fromGroup(harness, 'g-3', '现在能接上了')
    assert.equal(harness.tables.maps.bindings.get('chat-group-777').sessionId, PROJECT_SESSION)
    const unbound = await harness.runtime.unbindGroup({ group: '777', by: 'settings' })
    assert.equal(unbound.status, 'unbound')
    assert.equal(sendsTo(harness, 'group:777').at(-1), GROUP_NOTICES.unbound())
    await fromGroup(harness, 'g-4', '解绑以后说话')
    await fromGroup(harness, 'g-5', '又说一句')
    await settle(harness.runtime)
    assert.equal(harness.tables.maps.bindings.get('chat-group-777').enabled, false, '没有按群名绑回去')
    const marked = () => harness.core.delivered.filter(item => item.key.startsWith('group-unbound-777-at-'))
    assert.equal(marked().length, 1)
    assert.match(marked()[0].text, /这个群已经解绑/)

    assert.equal((await harness.runtime.bindGroup({ caller: SESSION_ID, group: '777', sessionId: PROJECT_SESSION })).status, 'bound')
    harness.advance(10)
    assert.equal((await harness.runtime.unbindGroup({ caller: SESSION_ID, group: '项目-远航' })).status, 'unbound')
    await fromGroup(harness, 'g-6', '第二次解绑以后')
    await settle(harness.runtime)
    assert.equal(marked().length, 2)
})

test('群接的会话归档：群里本人的话（带图片）转到中枢，即使用户在桌面上；群里只说一次；恢复后照常，再归档再说一次', async (t) => {
    const { harness, project, archived } = await sessionsHarness(t)
    await fromAccount(harness, 'a-1', '私聊先说一句')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '好' }] })
    harness.chat.addTurn({ inputs: [{ rpcId: 'desk-1', text: '桌面上说' }], assistants: [{ text: '嗯' }] })
    await settle(harness.runtime)
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-g-1')?.text, '先接上')

    archived.add(PROJECT_SESSION)
    await fromGroup(harness, 'g-2', '这句还在吗', { images: [PNG] })
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-g-2'), undefined)
    assert.equal(movedRows(harness).length, 1)
    const [first] = movedRows(harness)
    assert.match(first.text, /群「项目-远航」（群号 777）[\s\S]*「远航·项目会话」已经归档[\s\S]*这句还在吗/)
    assert.equal(first.images.length, 1, '图片随着交给中枢')
    assert.equal(first.sessionId, SESSION_ID)
    assert.deepEqual(first.speaker, { kind: 'user' }, '群里的话是用户本人说的')
    assert.deepEqual(first.via, { exit: 'chat', label: '测试聊天 群「项目-远航」' })
    const g2 = [...harness.tables.maps.incoming.values()].find(row => row.platformMessageId === 'g-2')
    assert.equal(g2.state, 'forwarded')
    assert.equal(g2.text, null)
    const goneNotice = GROUP_NOTICES.gone('远航·项目会话', 'archived')
    await waitFor(() => sendsTo(harness, 'group:777').includes(goneNotice), '群里说一次')
    assert.equal(harness.tables.maps.bindings.get('chat-group-777').gone.reason, 'archived')
    assert.equal(channel(harness, 'chat').groups[0].gone, 'archived')

    await fromGroup(harness, 'g-3', '再说一句')
    await settle(harness.runtime)
    assert.equal(movedRows(harness).length, 2)
    assert.match(movedRows(harness)[1].text, /^【群「项目-远航」，原会话已不在，转到这里】\n\n再说一句$/)
    assert.equal(sendsTo(harness, 'group:777').filter(text => text === goneNotice).length, 1, '群里只说一次')

    archived.delete(PROJECT_SESSION)
    await fromGroup(harness, 'g-4', '回来了')
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-g-4')?.text, '回来了')
    assert.equal(harness.tables.maps.bindings.get('chat-group-777').gone, undefined)
    archived.add(PROJECT_SESSION)
    await fromGroup(harness, 'g-5', '又归档了')
    await settle(harness.runtime)
    await waitFor(() => sendsTo(harness, 'group:777').filter(text => text === goneNotice).length === 2, '再归档再说一次')
})

test('群接的会话删除时同样转中枢（说明“已经删除”）；只是暂时查不了时不转，原件留着', async (t) => {
    let mode = 'ok'
    const { harness } = await sessionsHarness(t, {
        session: async (id) => {
            if (id !== PROJECT_SESSION || mode === 'ok') return { sessionId: id }
            if (mode === 'deleted') return null
            throw new Error('读取超时')
        },
    })
    await fromAccount(harness, 'a-1', '私聊先说一句')
    await settle(harness.runtime)
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    mode = 'flaky'
    await fromGroup(harness, 'g-2', '暂时查不了')
    await settle(harness.runtime)
    const g2 = () => [...harness.tables.maps.incoming.values()].find(row => row.platformMessageId === 'g-2')
    assert.equal(g2().state, 'queued')
    assert.equal(movedRows(harness).length, 0)
    mode = 'deleted'
    await settle(harness.runtime)
    assert.equal(g2().state, 'forwarded')
    assert.match(movedRows(harness)[0].text, /已经删除[\s\S]*暂时查不了/)
    await waitFor(() => sendsTo(harness, 'group:777').includes(GROUP_NOTICES.gone('远航·项目会话', 'deleted')), '群里说已经删除')
})

test('归档群坏图无法转交时，原通知附失败说明走纯文字，后续通知照常转交', async t => {
    const deliveries = []
    const { harness, archived } = await sessionsHarness(t, { fakeCore: { async deliver(sessionId, delivery) {
        deliveries.push({ sessionId, ...delivery })
        if (delivery.images) return { status: 'unavailable', cause: 'image-admission', reason: '图片损坏' }
        return { status: 'delivered', messageId: `m-${deliveries.length}` }
    } } })
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    archived.add(PROJECT_SESSION)
    await fromGroup(harness, 'g-2', '转发这张图', { images: [PNG] })
    await settle(harness.runtime)
    await fromGroup(harness, 'g-3', '后续纯文字')
    await settle(harness.runtime)
    assert.equal(deliveries.length, 3)
    const [withImage, retried, later] = deliveries
    assert.deepEqual(withImage.images, [PNG])
    assert.equal(retried.images, undefined)
    assert.equal(retried.key, withImage.key)
    assert.match(retried.text, /转发这张图[\s\S]*图片未能转交：图片损坏/)
    assert.match(later.text, /后续纯文字/)
})

test('群接的会话不在了、中枢暂时交不了（核心交不出）：原件留着，之后补转', async (t) => {
    let refuse = true
    const { harness, archived } = await sessionsHarness(t, { fakeCore: { deliver: async () => (refuse ? { status: 'unavailable', reason: '中枢取不到' } : { status: 'delivered', messageId: 'm-late' }) } })
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    archived.add(PROJECT_SESSION)
    await fromGroup(harness, 'g-2', '还在吗')
    await settle(harness.runtime)
    const g2 = () => [...harness.tables.maps.incoming.values()].find(row => row.platformMessageId === 'g-2')
    assert.equal(g2().state, 'queued')
    assert.equal(movedRows(harness).length, 0)
    assert.equal(sendsTo(harness, 'group:777').length, 0, '还没转走就不在群里说')
    refuse = false
    await fromGroup(harness, 'g-3', '又说一句')
    await settle(harness.runtime)
    assert.equal(g2().state, 'forwarded')
    assert.equal(movedRows(harness).length, 1)
})

test('出口通知（任务进度）发到项目接的群：取第一个接了群的会话；同一键只发一次；事件过期、每群 24 小时 20 条时按规则不发；群接的会话不在了、没有群算没发出；文字照原文交给平台', async (t) => {
    const { harness, archived } = await sessionsHarness(t)
    assert.equal((await harness.runtime.bindGroup({ caller: SESSION_ID, group: '777', sessionId: PROJECT_SESSION })).status, 'bound')
    const notice = (key, extra = {}) => harness.runtime.notify({
        sessionIds: [OTHER_SESSION, PROJECT_SESSION],
        key,
        text: '【任务】开始做「看 https://example.com/a 」。',
        ...extra,
    })
    assert.deepEqual(await notice('t1-r1-start'), { status: 'sent', groupId: '777' })
    // 群说明照原文交给平台：网址怎么发由适配器决定（真实的 QQ 适配器在发送时去掉）。
    assert.equal(sendsTo(harness, 'group:777').at(-1), '【任务】开始做「看 https://example.com/a 」。')
    assert.equal(outgoingRows(harness).filter(row => row.system === 'task').length, 1)
    assert.deepEqual(await notice('t1-r1-start'), { status: 'skipped', reason: 'DUPLICATE' })
    assert.deepEqual(await notice('k-stale', { at: -7 * 60 * 60_000 }), { status: 'skipped', reason: 'STALE' })
    // 没接群：没有可发的地方，不算没发出；接着群、群接的会话不在了，才是没发出。
    assert.deepEqual(await notice('k-none', { sessionIds: [OTHER_SESSION] }), { status: 'skipped', reason: 'NO_GROUP' })
    archived.add(PROJECT_SESSION)
    assert.deepEqual(await notice('k-gone'), { status: 'failed', reason: 'GROUP_GONE' })
    archived.delete(PROJECT_SESSION)
    for (let index = 0; index < 19; index += 1) assert.equal((await notice(`k-cap-${index}`)).status, 'sent')
    assert.deepEqual(await notice('k-cap-over'), { status: 'skipped', reason: 'CAP' })
    harness.advance(24 * 60 * 60_000 + 1)
    assert.equal((await notice('k-next-day')).status, 'sent')
})

test('旧形状的群绑定原样可读、照常收发（显示为「项目·项目会话」）；断开测试聊天时已解绑的群行也删掉', async (t) => {
    const { harness, project } = await sessionsHarness(t, {
        seed: async ({ tables, owner }) => {
            await tables.domain.table('bindings').put('chat-group-777', {
                platform: 'chat',
                bindingId: 'group-old',
                accountId: 'account-qa',
                senderId: 'owner-qa',
                conversationId: 'group:777',
                sessionId: PROJECT_SESSION,
                credentialKey: owner.credentialKey,
                enabled: true,
                createdAt: 2,
                ownerBindingId: owner.bindingId,
                groupName: '项目-远航',
                projectTitle: '远航',
            })
        },
    })
    assert.deepEqual(channel(harness, 'chat').groups, [{ groupId: '777', name: '项目-远航', session: '远航·项目会话', sessionId: PROJECT_SESSION, gone: null }])
    await fromGroup(harness, 'g-1', '旧绑定照常')
    await settle(harness.runtime)
    assert.equal(project.spliceOf('req-g-1')?.text, '旧绑定照常')
    assert.equal((await harness.runtime.unbindGroup({ group: '777', by: 'settings' })).status, 'unbound')
    assert.equal(harness.tables.maps.bindings.get('chat-group-777').enabled, false)
    await harness.runtime.disconnect('chat')
    assert.equal(harness.tables.maps.bindings.get('chat-group-777'), undefined)
})

test('群接的会话归档时，准入结果不明的合并一组整组不转；取消归档后这一组照常核对，后来的话照常进会话（1）', async (t) => {
    let stuck = true
    const { harness, project, archived } = await sessionsHarness(t, {
        runtime: { mergeTextMs: 12_000 },
        // 合并的一组准入结果不明（可能已进了原会话），核对到会话恢复之前一直不明。
        admitHook: async (message, binding) => {
            if (binding.sessionId !== PROJECT_SESSION || message.messageId !== 'g-1' || !stuck) return undefined
            return { status: 'unknown', sessionId: PROJECT_SESSION, requestId: 'req-g-1' }
        },
    })
    await fromAccount(harness, 'a-1', '私聊先说一句')
    await settle(harness.runtime)
    await fromGroup(harness, 'g-1', '第一句')
    await fromGroup(harness, 'g-2', '第二句')
    harness.advance(13_000)
    await settle(harness.runtime)
    const row = id => [...harness.tables.maps.incoming.values()].find(item => item.platformMessageId === id)
    assert.equal(row('g-1').state, 'unknown')
    assert.equal(row('g-2').state, 'queued')
    assert.ok(row('g-2').mergedInto !== undefined, 'g-2 并在 g-1 这一组里')

    archived.add(PROJECT_SESSION)
    await fromGroup(harness, 'g-3', '归档后说的')
    harness.advance(13_000)
    await settle(harness.runtime)
    assert.equal(row('g-3').state, 'forwarded')
    assert.equal(row('g-2').state, 'queued', '结果不明的那一组不拆开转走')
    assert.ok(!movedRows(harness).some(message => message.text.includes('第二句')))

    archived.delete(PROJECT_SESSION)
    stuck = false
    await fromGroup(harness, 'g-4', '恢复以后')
    harness.advance(13_000)
    await settle(harness.runtime)
    assert.equal(row('g-1').state, 'accepted')
    assert.equal(row('g-2').state, 'accepted')
    assert.equal(project.spliceOf('req-g-4')?.text, '恢复以后')
    assert.equal(channel(harness, 'chat').errorCode, null)
})

test('任务进度记下了还没开始发就停机：重启后补调时用同一行发出，只发一次（2）', async (t) => {
    const first = await sessionsHarness(t)
    assert.equal((await first.harness.runtime.bindGroup({ caller: SESSION_ID, group: '777', sessionId: PROJECT_SESSION })).status, 'bound')
    const request = { sessionIds: [PROJECT_SESSION], key: 'task-x-r1-start', text: '【任务】开始做「T」。' }
    // 停机落在“记下 prepared 之后、写 sending 之前”（打字节奏的等待里）。
    first.harness.tables.hooks.beforePut = async (table, key, value) => {
        if (table === 'outgoing' && value.system === 'task' && value.state === 'sending') throw new Error('进程退出')
    }
    await assert.rejects(first.harness.runtime.notify(request))
    const pending = () => outgoingRows(first.harness).filter(row => row.system === 'task')
    assert.deepEqual(pending().map(row => row.state), ['prepared'])
    await first.harness.runtime.close()
    first.harness.tables.hooks.beforePut = null

    const second = await sessionsHarness(t, { tables: first.harness.tables, credentials: first.harness.credentials })
    await waitFor(() => channel(second.harness, 'chat').connected, '重启后连上')
    assert.deepEqual(await second.harness.runtime.notify(request), { status: 'sent', groupId: '777' })
    assert.deepEqual(await second.harness.runtime.notify(request), { status: 'skipped', reason: 'DUPLICATE' })
    assert.deepEqual(pending().map(row => row.state), ['sent'], '还是同一行')
    const sent = [...first.harness.account.state.sends, ...second.harness.account.state.sends].filter(send => send.text === request.text)
    assert.equal(sent.length, 1)
})

/* ---------------------------- 未送达立即补告 ---------------------------- */

/** 一个官方 QQ 绑定的 harness；`canDeliverNow` 装在 fake 平台对象上：运行态只问它，不看平台名。 */
async function failureHarness(t, canDeliverNow) {
    const reports = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        // 被叫醒的那一轮是中枢没有渠道输入的轮：回复照常发到手机，借对方最近一条消息的被动回复额度（官方 QQ 的发送规则照旧）。
        runtime: { qqRelayWindowMs: 50 * 60_000, mainTurnReplies: true, report: (kind, detail) => { reports.push({ kind, ...detail }) } },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    // null：平台没有这项能力。
    if (canDeliverNow === null) delete harness.qq.platform.canDeliverNow
    else if (canDeliverNow !== undefined) harness.qq.platform.canDeliverNow = canDeliverNow
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    const say = async (messageId, text) => {
        await options.onMessage(
            { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId, text },
            anchorOf(messageId),
        )
        await settle(harness.runtime)
    }
    const accept = harness.qq.state.sendImpl
    const failWith = (error) => { harness.qq.state.sendImpl = async () => { throw error } }
    const recover = () => { harness.qq.state.sendImpl = accept }
    // 以前在平台能主动发时立即开一轮补告（`relay:undelivered-` 输入）；现在只附给会话，这一项应当一直是空的。
    const notices = () => harness.ingressLog.admits.filter(entry => entry.message.messageId.startsWith('relay:undelivered-'))
    const notice = (sessionId = SESSION_ID) => harness.core.noticeOf(sessionId)
    // 叫醒会话的那几条（经核心交给会话的，编号前缀 channel-wake-）。
    const wakes = (sessionId = SESSION_ID) => harness.core.delivered.filter(item => item.sessionId === sessionId && item.id?.startsWith('channel-wake-'))
    return { harness, say, failWith, recover, notices, notice, wakes, reports }
}

const REJECTED = () => Object.assign(new Error('rejected'), { code: 'SEND_REJECTED', definitelyRejected: true })
test('未送达叫醒会话（早先的时效）：平台说现在能主动发时，经核心马上叫醒会话（详情在附提醒），同一批只叫醒一次；现在不能主动发就只附提示', async (t) => {
    // 官方 QQ 的名字、像测试聊天一样的能力：只要能力说能发就叫醒，证明不按平台名分支。
    const { harness, say, failWith, wakes, notice } = await failureHarness(t, ({ live }) => live === true)
    await say('m-a', '测试附件在哪')
    failWith(REJECTED())
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '附件在这里，第三个已处理。' }] })
    await settle(harness.runtime)
    const [wake] = wakes()
    assert.ok(wake, '叫醒了')
    assert.match(wake.text, /有回复没送到对方手机，详见渠道提示/)
    assert.deepEqual([wake.source, wake.speaker, wake.wake, wake.reply], [{ kind: 'channel-notice' }, { kind: 'program', plugin: 'message-channels-framework' }, 'now', { to: 'exit' }])
    assert.equal(wake.key, wake.id)
    assert.match(notice(), /确定没有送到[\s\S]*附件在这里/, '详情附在提示里')
    await settle(harness.runtime)
    await harness.runtime.wake()
    await settle(harness.runtime)
    assert.equal(wakes().length, 1, '同一批只叫醒一次')

    const quiet = await failureHarness(t, () => false)
    await quiet.say('m-a', '画一张')
    quiet.failWith(REJECTED())
    quiet.harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '处理好了' }] })
    await settle(quiet.harness.runtime)
    assert.equal(quiet.wakes().length, 0, '现在不能主动发：不叫醒')
    assert.notEqual(quiet.notice(), null, '只附提示')
})

test('未送达叫醒防循环：被叫醒的那一轮自己的回复也没送到，不再叫醒，只附提示等下一轮，Watchdog 看得到', async (t) => {
    const { harness, say, failWith, recover, wakes, notice } = await failureHarness(t, ({ live }) => live === true)
    await say('m-a', '图呢')
    failWith(REJECTED())
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '第一次回复' }] })
    await settle(harness.runtime)
    const [wake] = wakes()
    // 被叫醒的那一轮：触发消息是叫醒的那条，没有渠道输入；提示在这一轮交到了，它自己的回复又没送到。
    harness.chat.addTurn({
        inputs: [{ rpcId: wake.id, text: wake.text, source: { kind: 'channel-notice', deliveryKey: wake.key } }],
        assistants: [{ text: '重发也失败了' }],
        route: { to: 'exit' },
        trigger: wake.id,
    })
    harness.core.takeNotices(SESSION_ID)
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.equal(wakes().length, 1, '不再叫醒第二次')
    const again = outgoingRows(harness).find(row => row.text === '重发也失败了')
    assert.equal(again.mainTurn, true, '被叫醒的那一轮按没有渠道输入的轮发')
    assert.equal(again.nextInputOnly, true)
    assert.equal(again.reportedAt, undefined)
    const [pending] = harness.runtime.undelivered()
    assert.equal(pending.guarded, true)
    assert.equal(pending.items[0].excerpt, '重发也失败了')
    assert.match(notice(), /「重发也失败了…」/, '照样附给会话，等它的下一轮')
    recover()
})
test('未送达立即补告：绑定改接了别的会话后，旧会话写的失败回复不补告给新会话（不会把别人的话重发进去）', async (t) => {
    let can = false
    const { harness, say, failWith, recover, notices } = await failureHarness(t, () => can)
    await say('m-a', '在吗')
    failWith(REJECTED())
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '旧会话写的回复' }] })
    await settle(harness.runtime)
    assert.equal(notices().length, 0, '当时发不了，没开轮')
    // 模拟改绑之后：这条失败回复属于另一个会话（绑定 id 不变，sessionId 是旧的）。
    for (const [id, row] of harness.tables.maps.outgoing) harness.tables.maps.outgoing.set(id, { ...row, sessionId: 'session-old' })
    recover()
    can = true
    await say('m-b', '又来了')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-b' }], assistants: [{ text: '新会话的回复' }] })
    await settle(harness.runtime)
    assert.equal(notices().length, 0, '旧会话的失败不交给现在接着的会话')
    assert.doesNotMatch(harness.core.noticeOf(SESSION_ID) ?? '', /旧会话写的回复/, '也不附给现在接着的会话')
    assert.equal(harness.core.delivered.filter(item => item.id?.startsWith('channel-wake-')).length, 0, '也不叫醒现在接着的会话')
    assert.equal(outgoingRows(harness).find(row => row.text === '旧会话写的回复').reportedAt, undefined, '留在原处，不当作已告诉')
})

test('未送达的回复：Watchdog 看得到（只给开头 24 个字，刚失败的先不算）；附给会话的提示交到以后就没有了', async (t) => {
    const { harness, failWith, recover, notices } = await failureHarness(t, () => false)
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-a', text: '画一张' },
        anchorOf('m-a'),
    )
    await settle(harness.runtime)
    failWith(REJECTED())
    const long = '处理好了，一共有三张了，这句话超过二十四个字了，后面还有。'
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: long }] })
    await settle(harness.runtime)
    assert.equal(notices().length, 0, '不开轮')
    const [pending] = harness.runtime.undelivered()
    assert.equal(pending.sessionId, SESSION_ID)
    assert.equal(pending.main, true, '私聊绑定的会话是中枢')
    assert.equal(pending.platform, 'qq')
    assert.equal(pending.group, false)
    assert.equal(pending.guarded, false)
    assert.equal(pending.items[0].excerpt, Array.from(long).slice(0, 24).join(''), '只给开头 24 个字')
    assert.equal(harness.runtime.undelivered({ olderThanMs: 60_000 }).length, 0, '刚失败的先不算')
    recover()
    harness.core.takeNotices(SESSION_ID)
    await settle(harness.runtime)
    assert.deepEqual(harness.runtime.undelivered(), [], '告诉过了')
})
test('平台的主动发送能力：微信看对方最近一条消息是否在 24 小时内；官方 QQ 看那条消息还剩几次回复', async () => {
    const now = 100 * 24 * 60 * 60 * 1000
    const { createWeixinPlatform } = await import('../platforms/weixin.js')
    const weixin = await createWeixinPlatform()
    assert.equal(weixin.canDeliverNow({ live: true, lastInputAt: now - 23 * 60 * 60 * 1000, repliesLeft: 1, now }), true)
    assert.equal(weixin.canDeliverNow({ live: true, lastInputAt: now - 23 * 60 * 60 * 1000, repliesLeft: 0, now }), false, '这条消息的 10 次用完了')
    assert.equal(weixin.canDeliverNow({ live: true, lastInputAt: now - 23 * 60 * 60 * 1000, repliesLeft: 1, repliesNeeded: 2, now }), false)
    assert.equal(weixin.canDeliverNow({ live: true, lastInputAt: now - 25 * 60 * 60 * 1000, repliesLeft: 5, now }), false)
    assert.equal(weixin.canDeliverNow({ live: true, lastInputAt: null, repliesLeft: 5, now }), false)
    const { createQQPlatform } = await import('../platforms/qq.js')
    const qq = await createQQPlatform()
    assert.equal(qq.canDeliverNow({ live: true, lastInputAt: now, repliesLeft: 2, now }), true)
    assert.equal(qq.canDeliverNow({ live: true, lastInputAt: now, repliesLeft: 0, now }), false)
})

test('未送达附给会话（测试聊天群）：群里的回复没送到，附给群接的项目会话、叫醒它；Watchdog 记为群会话', async (t) => {
    const { harness, project } = await groupHarness(t)
    await fromGroup(harness, 'g-1', '远航第二章的图')
    await settle(harness.runtime)
    harness.account.state.sendImpl = async () => { throw REJECTED() }
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '第二章的附件在这里' }] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.ok(!incomingRows(harness).some(([, row]) => row.platformMessageId.startsWith('relay:undelivered-')), '不再转交补告输入')
    assert.match(harness.core.noticeOf(PROJECT_SESSION), /确定没有送到[\s\S]*测试聊天，SEND_REJECTED[\s\S]*「第二章的附件在这里…」/, '附给群接的项目会话')
    assert.equal(harness.core.noticeOf(SESSION_ID), null, '不附给中枢')
    const wakes = harness.core.delivered.filter(item => item.id?.startsWith('channel-wake-'))
    assert.deepEqual(wakes.map(item => item.sessionId), [PROJECT_SESSION], '连着：叫醒的是群接的项目会话，它的回复发回群')
    const [pending] = harness.runtime.undelivered()
    assert.deepEqual([pending.sessionId, pending.main, pending.group, pending.groupName, pending.platform],
        [PROJECT_SESSION, false, true, '项目-远航', 'chat'])
})
/* ---------------------------- 按能力选路 ---------------------------- */

/** 测试聊天与微信都绑在中枢上：对方先在微信、再在测试聊天上说话。 */
async function routeHarness(t, { weixin = true, accountSends = ['text', 'image'] } = {}) {
    const harness = await createHarness({
        account: true,
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
            if (weixin) await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' })
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    // 这些用例讲的是“测试聊天发不了某种内容时怎么改道”：默认给一个只发文字和图片的测试聊天（chat 自己的声明能发文件）。
    harness.account.platform.sends = Object.freeze([...accountSends])
    await settle(harness.runtime)
    const fromWeixin = async (messageId, text = '微信') => {
        await listenOptions(harness.weixin.state).onMessage(
            { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId, text },
            anchorOf(messageId, { contextToken: `ct-${messageId}` }),
        )
        await settle(harness.runtime)
    }
    const fromQa = async (messageId, text = '测试聊天') => {
        await fromAccount(harness, messageId, text)
        await settle(harness.runtime)
    }
    const admitted = messageId => harness.ingressLog.admits.find(entry => entry.message.messageId === messageId)?.message.text
    // 附给中枢的渠道提示（没有时为空串）。
    const notice = () => harness.core.noticeOf(SESSION_ID) ?? ''
    return { harness, fromWeixin, fromQa, admitted, notice }
}

async function routeFile(name, content) {
    const dir = await mkdtemp(join(tmpdir(), 'channel-route-'))
    const file = join(dir, name)
    await writeFile(file, content)
    return file
}

test('按能力选路：测试聊天发不了 md 文件，微信现在能发就改经微信发出，附给会话说明怎么发的', async (t) => {
    const file = await routeFile('大纲.md', '# 大纲\n')
    const { harness, fromWeixin, fromQa, admitted, notice } = await routeHarness(t)
    await fromWeixin('w-1')
    harness.advance(60_000)
    await fromQa('a-1', '大纲呢')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '大纲在这里' }], presented: [file] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['大纲在这里'], '测试聊天只发文字')
    const [viaWeixin] = harness.weixin.state.sends
    assert.equal(viaWeixin.file.name, '大纲.md')
    assert.equal(viaWeixin.anchor.messageId, 'w-1', '锚定对方在微信上最近的一条')
    const detour = outgoingRows(harness).find(row => row.detour === true)
    assert.equal(detour.state, 'sent')

    assert.match(notice(), /^（渠道提示，不是对方说的：下面这些按渠道能发的内容改了发法。）\n- 第 \d+ 轮回复的「大纲\.md」：测试聊天发不了文件，改经微信发出$/)
    await fromQa('a-2', '收到')
    assert.equal(admitted('a-2'), '收到', '不接在对方的话后面')
    harness.core.takeNotices(SESSION_ID)
    await settle(harness.runtime)
    assert.equal(notice(), '', '说过的不再附')
})

test('按能力选路：同一范围里没有现在能发文件的渠道时，md 按文字分片发出；能力按平台声明（微信声明发不了文件时同样改成文字）', async (t) => {
    const file = await routeFile('设定.md', `# 设定\n${'甲'.repeat(1500)}\n`)
    for (const variant of ['no-weixin', 'weixin-no-file']) {
        const { harness, fromWeixin, fromQa, notice } = await routeHarness(t, { weixin: variant !== 'no-weixin' })
        if (variant === 'weixin-no-file') {
            // 名叫微信、声明只发文字：运行态只看声明，不看名字。
            harness.weixin.platform.sends = ['text']
            await fromWeixin('w-1')
        }
        await fromQa('a-1', '设定呢')
        harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '设定如下' }], presented: [file] })
        await settle(harness.runtime)
        await settle(harness.runtime)
        const texts = harness.account.state.sends.map(send => send.text)
        assert.equal(texts[0], '设定如下')
        const body = texts.slice(1)
        assert.match(body[0], /^设定\.md：\n\n# 设定/)
        assert.ok(body.length >= 2, '超过一片的长度分几片')
        assert.equal(body.join('').replace(/\s/g, ''), `设定.md：#设定${'甲'.repeat(1500)}`, '全文按顺序发完')
        assert.ok(harness.account.state.sends.every(send => send.file === undefined))
        assert.equal(harness.weixin.state.sends.length, 0)
        assert.ok(notice().includes(`「设定.md」：没有现在能发文件的渠道，按文字分 ${body.length} 片发出`))
    }
})

test('按能力选路：二进制文件没有渠道能发时只发一行文件在电脑上的位置，并告诉会话', async (t) => {
    const file = await routeFile('合同.pdf', Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]))
    const { harness, fromQa, notice } = await routeHarness(t, { weixin: false })
    await fromQa('a-1', '合同呢')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '合同在这里' }], presented: [file] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['合同在这里', `（文件在电脑上：${file}）`])
    assert.match(notice(), /「合同\.pdf」：没有现在能发文件的渠道，只发了它在电脑上的位置/)
})

test('按能力选路：群会话只用到达同一个群的渠道，发不了的文件不落到私聊，改成文字发回群', async (t) => {
    const file = await routeFile('进度.md', '第二章改完了\n')
    const project = createChatSession(PROJECT_SESSION)
    const harness = await createHarness({
        account: true,
        extraChats: [project],
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
            // 项目会话另外绑了微信私聊：群里的回复照样不能落到私聊。
            await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx', sessionId: PROJECT_SESSION })
        },
        admit: async (message, binding, spliceMain) => {
            const original = binding.sessionId === PROJECT_SESSION
                ? project.appendSpliced(`native-${message.messageId}`, `req-${message.messageId}`, message.text)
                : spliceMain(message.messageId, message.text)
            return { status: 'accepted', sessionId: binding.sessionId, requestId: `req-${message.messageId}`, messageId: original.id, seq: original.seq }
        },
        runtime: { resolveGroup: voyageResolver },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    // 讲的是“到达这个群的渠道发不了文件”：给一个只发文字和图片的测试聊天。
    harness.account.platform.sends = Object.freeze(['text', 'image'])
    await settle(harness.runtime)
    await listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'w-1', text: '微信' },
        anchorOf('w-1', { contextToken: 'ct-w-1' }),
    )
    await settle(harness.runtime)
    await fromGroup(harness, 'g-1', '进度呢')
    await settle(harness.runtime)
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '进度如下' }], presented: [file] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => [send.peerId, send.text]),
        [['group:777', '进度如下'], ['group:777', '进度.md：\n\n第二章改完了\n']])
    assert.equal(harness.weixin.state.sends.length, 0, '不落到私聊')
    assert.equal(outgoingRows(harness).some(row => row.detour === true), false)
})

test('按能力选路：平台声明能发文件，文件直接经它发出、不改道', async (t) => {
    const file = await routeFile('大纲.md', '# 大纲\n')
    const { harness, fromWeixin, fromQa } = await routeHarness(t, { accountSends: CHAT_DELIVERY.sends })
    assert.deepEqual([...CHAT_DELIVERY.sends].sort(), ['file', 'image', 'text'])
    await fromWeixin('w-1')
    harness.advance(60_000)
    await fromQa('a-1', '大纲呢')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '大纲在这里' }], presented: [file] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    const sends = harness.account.state.sends
    assert.deepEqual(sends.map(send => send.text), ['大纲在这里', file])
    assert.equal(sends[1].file.name, '大纲.md')
    assert.equal(harness.weixin.state.sends.length, 0, '不改经微信')
})

test('按能力选路：中途发送的文件也按能力改道，结果里写明怎么发的', async (t) => {
    const file = await routeFile('清单.md', '- 一\n')
    const { harness, fromWeixin, fromQa } = await routeHarness(t)
    await fromWeixin('w-1')
    harness.advance(60_000)
    await fromQa('a-1')
    const pushed = await harness.runtime.push({ sessionId: SESSION_ID, text: '清单发你', files: [file] })
    assert.equal(pushed.platform, 'chat')
    assert.equal(pushed.sent, 2)
    assert.deepEqual(pushed.routed, ['这次发送的「清单.md」：测试聊天发不了文件，改经微信发出'])
    assert.equal(harness.weixin.state.sends[0].file.name, '清单.md')
    assert.equal(outgoingRows(harness).find(row => row.detour === true).routeNote, undefined, '结果里说过，不再接到下一条输入')
    const sends = harness.runtime.sentBetween(SESSION_ID)
    assert.equal(sends.length, 1, '改道的片和文字是同一次发送')
    assert.match(sends[0].text, /^清单发你\n.*清单\.md$/s, '交接带的原文里有改道发出的片')
})

/** development_fake：只扩展逻辑长度，不写入大块内容。 */
async function sizedRouteFile(t, name, size) {
    const dir = await mkdtemp(join(tmpdir(), 'channel-size-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, name)
    const handle = await open(path, 'w')
    try { await handle.truncate(size) } finally { await handle.close() }
    return path
}

async function sizeHarness(t, { weixin = false } = {}) {
    const h = await routeHarness(t, { weixin, accountSends: ['text', 'image', 'file'] })
    // development_fake 平台声明文件上限 30 MB；运行态不能靠平台名识别限制。
    h.harness.account.platform.maxBytes = { file: 30 * 1024 * 1024 }
    if (weixin) await h.fromWeixin('size-w')
    h.harness.advance(60_000)
    await h.fromQa('size-a')
    return h
}

test('中途发送逐片说明微信文字、改发 QQ 的文件和未发出的文件', async (t) => {
    const relayed = await sizedRouteFile(t, 'sample-a.bin', 4)
    const failed = await sizedRouteFile(t, 'sample-b.bin', 8)
    const text = '两份测试文件'
    const textSent = /第\s*1\s*片.*文字.*已发到微信/
    const fileRelayed = /第\s*2\s*片.*文件.*(?:改发到|改从|改经).*QQ/

    for (const mode of ['工具当场回执', '提前交回后的会话提示']) {
        await t.test(mode, async (t) => {
            const early = mode === '提前交回后的会话提示'
            const { harness, time } = await orderHarness(t, {
                platforms: ['qq', 'weixin'],
                runtime: early ? { pushReturnMs: 30 } : {},
            })
            harness.qq.platform.maxBytes = { file: 4 }
            await sayOn(harness, 'qq', 'receipt-qq', 'QQ 测试输入')
            await settle(harness.runtime)
            time.now += 60_000
            await sayOn(harness, 'weixin', 'receipt-wx', '微信测试输入')
            await settle(harness.runtime)
            const accept = harness.weixin.state.sendImpl
            harness.weixin.state.sendImpl = async (request) => {
                if (request.file !== undefined) throw NOT_SENT()
                if (early && request.text === text) await new Promise(resolve => setTimeout(resolve, 80))
                return accept(request)
            }

            const result = await harness.runtime.push({ sessionId: SESSION_ID, text, files: [relayed, failed] })
            if (early) {
                assert.equal(result.status, 'sending')
                const done = () => [...harness.core.attached.values()].find(item => item.key.startsWith('queued-push-'))
                await waitReal(() => done() !== undefined, '会话收到发完提示')
                assert.match(done().text, textSent)
                assert.match(done().text, fileRelayed)
            } else {
                assert.deepEqual([result.platform, result.sent, result.failed], ['weixin', 2, 1])
                const receipt = pushedText(result, harness.runtime.labelOf(result.platform))
                assert.match(receipt, textSent)
                assert.match(receipt, fileRelayed)
                assert.match(receipt, /第\s*3\s*片.*文件.*确定没发出去/)
            }
            assert.equal(harness.weixin.state.sends.filter(send => send.text === text).length, 1)
            assert.deepEqual(harness.qq.state.sends.flatMap(send => send.file ? [send.file.name] : []), ['sample-a.bin'])
        })
    }
})

test('先提交的改道文件仍是回执第 1 片', async (t) => {
    const large = await sizedRouteFile(t, 'sample-first.bin', 32)
    const small = await sizedRouteFile(t, 'sample-second.bin', 8)
    const { harness } = await sizeHarness(t, { weixin: true })
    harness.account.platform.maxBytes = { file: 16 }
    harness.weixin.platform.maxBytes = { file: 64 }
    harness.weixin.state.sendImpl = async () => { throw REJECTED() }

    const result = await harness.runtime.push({ sessionId: SESSION_ID, files: [large, small] })
    assert.deepEqual(harness.weixin.state.sends.map(send => send.file?.name), ['sample-first.bin'])
    assert.deepEqual(harness.account.state.sends.map(send => send.file?.name), ['sample-second.bin'])
    const receipt = pushedText(result, harness.runtime.labelOf(result.platform))
    assert.match(receipt, /第 1 片文件：确定没发出去/)
    assert.match(receipt, /第 2 片文件：已发到测试聊天/)
})

test('改道回执逐片使用第三方渠道声明的显示名', async (t) => {
    const file = await sizedRouteFile(t, 'demo-label.bin', 32)
    const relay = createFakePlatform('chat')
    const id = 'demo-relay'
    const harness = await createHarness({
        runtime: { qqRelayWindowMs: 50 * 60_000 },
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { accountId: 'account-qq', senderId: 'owner-qq' })
            await seedBinding(tables, credentials, { platform: id })
        },
    })
    t.after(() => harness.runtime.close())
    harness.runtime.registerPlatform({ id, label: '样例转发', platform: relay.platform })
    harness.qq.platform.maxBytes = { file: 16 }
    await settle(harness.runtime)
    await listenOptions(relay.state).onMessage(
        { kind: 'private', platform: id, accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'demo-relay-in', text: '转发样例' },
        anchorOf('demo-relay-in'),
    )
    await settle(harness.runtime)
    harness.advance(60_000)
    await sayOn(harness, 'qq', 'demo-qq-in', '文件样例')
    await settle(harness.runtime)

    const result = await harness.runtime.push({ sessionId: SESSION_ID, files: [file], prefer: ['qq'] })
    assert.deepEqual(relay.state.sends.map(send => send.file?.name), ['demo-label.bin'])
    const receipt = pushedText(result, harness.runtime.labelOf(result.platform))
    assert.match(receipt, /^第 1 片文件：QQ发不了，改发到样例转发。$/m)
    assert.match(receipt, /改经样例转发发出/)
    assert.doesNotMatch(receipt, /demo-relay/)
})

test('合成语音超限只发了路径，语音去向仍可继续选路', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'channel-voice-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const voice = join(dir, 'sample.wav')
    await writeFile(voice, wavBytes())
    const { harness } = await orderHarness(t, { platforms: ['qq'] })
    harness.qq.platform.maxBytes = { voice: 16 }
    await sayOn(harness, 'qq', 'voice-path-anchor', '语音测试输入')
    await settle(harness.runtime)

    const result = await voiceOutput(harness.runtime).deliver({ id: SESSION_ID }, voice)
    assert.deepEqual(harness.qq.state.sends.map(send => [send.text, send.voice]), [[`（语音在电脑上：${voice}）`, undefined]])
    assert.equal(result.ok, false, '发出路径文字后，语音去向仍返回 ok: false')
    assert.match(result.detail, /只发了.*在电脑上的位置/)
})

test('文件拆成文字后按实际发出的片数写回执', async (t) => {
    const file = await routeFile('demo-chunks.md', '甲'.repeat(1500))
    const note = '这次发送的「demo-chunks.md」：没有现在能发文件的渠道，按文字分 3 片'
    for (const [name, replyLimit, rejected, sent, expected] of [
        ['额度只够首片', 2, 0, 1, [`${note}，发出了 1 片`]],
        ['全发出', 4, 0, 3, [`${note}发出`]],
        ['首片失败', 4, 1, 2, [`${note}，发出了 2 片`]],
        ['全失败', 4, 3, 0, []],
    ]) {
        await t.test(name, async (t) => {
            const { harness } = await orderHarness(t, { platforms: ['qq'] })
            Object.assign(harness.qq.platform, { sends: ['text'], replyLimit })
            await sayOn(harness, 'qq', 'demo-chunks-in', '请发附件')
            await settle(harness.runtime)
            const accept = harness.qq.state.sendImpl
            harness.qq.state.sendImpl = async request => {
                if (harness.qq.state.sends.length <= rejected) throw NOT_SENT()
                return accept(request)
            }

            const result = await harness.runtime.push({ sessionId: SESSION_ID, files: [file] })
            assert.equal(result.sent, sent)
            assert.deepEqual(result.routed ?? [], expected)
        })
    }
})

test('98 MB 文件在选路时改成位置文字，结果说明大小与 30 MB 上限，不记文件已发到', async (t) => {
    const file = await sizedRouteFile(t, 'clip.mp4', 98 * 1024 * 1024)
    const { harness } = await sizeHarness(t)
    const result = await harness.runtime.push({ sessionId: SESSION_ID, files: [file] })
    assert.deepEqual(result.routed, ['这次发送的「clip.mp4」：98 MB，超过 测试聊天的 30 MB，只发了它在电脑上的位置'])
    assert.equal(result.sent, 1, '发出的是明确说明过的位置文字')
    const [row] = outgoingRows(harness)
    assert.equal(row.kind, undefined, '不能把位置文字记作 sent 文件片')
    assert.equal(row.state, 'sent')
    assert.equal(row.text, `（文件在电脑上：${file}）`)
    assert.deepEqual(harness.account.state.sends.map(send => [send.text, send.file]), [[row.text, undefined]])
    assert.match(pushedText(result), /98 MB.*30 MB.*只发了它在电脑上的位置/)
    assert.doesNotMatch(pushedText(result), /文件已发到/)
})

test('40 MB 文件改道到同范围能承载的微信，不能承载时只发位置', async (t) => {
    const file = await sizedRouteFile(t, 'clip.mp4', 40 * 1024 * 1024)
    for (const capable of [true, false]) {
        const { harness } = await sizeHarness(t, { weixin: true })
        harness.weixin.platform.maxBytes = { file: (capable ? 45 : 35) * 1024 * 1024 }
        const result = await harness.runtime.push({ sessionId: SESSION_ID, files: [file] })
        assert.equal(result.sent, 1)
        if (capable) {
            assert.equal(harness.account.state.sends.length, 0)
            assert.equal(harness.weixin.state.sends[0].file.bytes.length, 40 * 1024 * 1024)
            assert.equal(outgoingRows(harness)[0].kind, 'file')
            assert.match(result.routed[0], /40 MB.*30 MB.*改经微信发出/)
        } else {
            assert.equal(harness.weixin.state.sends.length, 0)
            assert.equal(outgoingRows(harness)[0].kind, undefined)
            assert.match(result.routed[0], /40 MB.*30 MB.*只发了它在电脑上的位置/)
        }
    }
})

test('选路检查缺失、空文件与目录，位置说明写明原因', async (t) => {
    const empty = await sizedRouteFile(t, 'empty.bin', 0)
    for (const [file, why] of [[`${empty}.missing`, '文件不存在'], [empty, '是空文件'], [join(empty, '..'), '不是文件']]) {
        const { harness } = await sizeHarness(t)
        const result = await harness.runtime.push({ sessionId: SESSION_ID, files: [file] })
        assert.match(result.routed[0], new RegExp(why))
        assert.equal(outgoingRows(harness)[0].kind, undefined)
        assert.equal(harness.account.state.sends[0].file, undefined)
        assert.equal(harness.account.state.sends[0].text, `（文件在电脑上：${file}）`)
    }
})

test('选路以后删除文件、图片、语音，记 failed 原因码，不发送替代文字', async (t) => {
    for (const [kind, name, content, code] of [
        ['file', 'payload.bin', 'payload', 'FILE_NOT_FOUND'],
        ['image', 'picture.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), 'IMAGE_NOT_FOUND'],
        ['voice', 'speech.wav', wavBytes(), 'VOICE_NOT_FOUND'],
    ]) {
        const file = await sizedRouteFile(t, name, 1)
        await writeFile(file, content)
        const { harness, fromQa, notice } = await sizeHarness(t)
        let removed = false
        harness.tables.hooks.beforePut = async (table, key, row) => {
            if (table !== 'outgoing' || row.kind !== kind || row.state !== 'prepared' || removed) return
            removed = true
            await rm(file)
        }
        const request = kind === 'file' ? { files: [file] } : kind === 'image' ? { text: `![图](${file})` } : { voice: file }
        const result = await harness.runtime.push({ sessionId: SESSION_ID, ...request })
        assert.equal(removed, true, '删除发生在 routeParts 完成、写 prepared 的窗口')
        assert.deepEqual([result.sent, result.failed, result.unknown], [0, 1, 0])
        const [row] = outgoingRows(harness)
        assert.deepEqual([row.kind, row.state, row.errorCode, row.receipt], [kind, 'failed', code, null])
        assert.equal(harness.account.state.sends.length, 0, '不能悄悄换成文字')
        assert.equal(harness.weixin.state.sends.length, 0, '本机读取失败不当作平台拒收去改道')
        assert.match(pushedText(result), /1 片确定没发出去/)
        await fromQa(`after-${kind}`)
        await settle(harness.runtime)
        assert.match(notice(), /确定没有送到对方手机/)
    }
})

test('选路后文件变大超过平台上限，按 FILE_TOO_LARGE 失败而不是发文字', async (t) => {
    const file = await sizedRouteFile(t, 'growing.bin', 2)
    const { harness } = await sizeHarness(t)
    harness.account.platform.maxBytes = { file: 3 }
    harness.tables.hooks.beforePut = async (table, key, row) => {
        if (table === 'outgoing' && row.kind === 'file' && row.state === 'prepared') await writeFile(file, 'grown')
    }
    const result = await harness.runtime.push({ sessionId: SESSION_ID, files: [file] })
    assert.deepEqual([result.sent, result.failed], [0, 1])
    assert.equal(outgoingRows(harness)[0].errorCode, 'FILE_TOO_LARGE')
    assert.equal(harness.account.state.sends.length, 0)
})

test('未声明大小上限时小文件照发；声明大于读取上限仍受 50 MB 限制', async (t) => {
    const { harness } = await sizeHarness(t)
    delete harness.account.platform.maxBytes
    const small = await sizedRouteFile(t, 'small.bin', 8)
    const result = await harness.runtime.push({ sessionId: SESSION_ID, files: [small] })
    assert.equal(result.routed, undefined)
    assert.equal(result.sent, 1)
    assert.equal(harness.account.state.sends[0].file.bytes.length, 8)
    for (const declared of [undefined, { file: 100 * 1024 * 1024 }]) {
        harness.account.platform.maxBytes = declared
        const large = await sizedRouteFile(t, 'large.bin', 51 * 1024 * 1024)
        const fallback = await harness.runtime.push({ sessionId: SESSION_ID, files: [large] })
        assert.match(fallback.routed[0], /51 MB.*50 MB.*只发了它在电脑上的位置/)
        assert.equal(outgoingRows(harness).at(-1).kind, undefined)
    }
})

test('图片和语音选路按各自上限，语音按文件发送时也受文件声明限制，MB 留一位小数', async (t) => {
    for (const [kind, name] of [['image', 'picture.png'], ['voice', 'speech.wav']]) {
        const file = await sizedRouteFile(t, name, 1.5 * 1024 * 1024)
        const { harness } = await sizeHarness(t)
        harness.account.platform.maxBytes = kind === 'image' ? { image: 1024 * 1024 } : { file: 1024 * 1024 }
        const request = kind === 'image' ? { text: `![图](${file})` } : { voice: file }
        const result = await harness.runtime.push({ sessionId: SESSION_ID, ...request })
        assert.match(result.routed[0], /1\.5 MB.*1 MB.*只发了它在电脑上的位置/)
        assert.equal(outgoingRows(harness)[0].kind, undefined)
        assert.equal(harness.account.state.sends[0].text, `（${kind === 'image' ? '图片' : '语音'}在电脑上：${file}）`)
    }
})

test('present 和最终回复图片都经选路核大小，位置文字不记媒体已发', async (t) => {
    const file = await sizedRouteFile(t, 'clip.mp4', 98 * 1024 * 1024)
    const picture = await sizedRouteFile(t, 'picture.png', 11 * 1024 * 1024)
    const { harness, notice } = await sizeHarness(t)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-size-a' }], assistants: [{ text: `附件：![图](${picture})` }], presented: [file] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, 3)
    assert.ok(outgoingRows(harness).every(row => row.kind === undefined && row.state === 'sent'))
    assert.match(notice(), /98 MB.*30 MB/)
    assert.match(notice(), /11 MB.*10 MB/)
})

/* ------------------------- 平台确定没发出：改道与暂停 ------------------------- */

/** 平台还没发出去就失败了：确定没发出。 */
const NOT_SENT = () => Object.assign(new Error('paste not confirmed'), { code: 'NOT_SENT', notSent: true })
const PAUSE_MS = 15 * 60_000

/**
 * 测试聊天与微信都绑在中枢上；报告记在 `reports`。`reopen`（上一次的 `{ tables, credentials, chat }`）模拟重启。
 * `script(...results)`：测试聊天接下来几次发送的结果（'fail' 确定没发出、'unknown' 结果不明、'ok' 发出），用完以后照常发出。
 * `late(result)`：最早一次结果不明的发送，平台晚回确定结果（`{status:'sent'}` 或 `{status:'failed', code}`）。
 * `kinds()`：暂停、恢复两类报告，报“好了”的记成 `<类别> resolved`。
 */
async function rejectHarness(t, { reopen } = {}) {
    const reports = []
    const harness = await createHarness({
        account: true,
        ...reopen ?? {
            seed: async ({ tables, credentials }) => {
                await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
                await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' })
            },
        },
        runtime: { report: (kind, detail) => { reports.push({ kind, ...detail }) } },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const queue = []
    const lates = []
    const accept = harness.account.state.sendImpl
    harness.account.state.sendImpl = async (request) => {
        const next = queue.shift() ?? 'ok'
        if (next === 'fail') throw NOT_SENT()
        if (next === 'unknown') {
            lates.push(request.onLateResult)
            throw Object.assign(new Error('no reply'), { code: 'SEND_FAILED', resultUnknown: true })
        }
        return accept(request)
    }
    const script = (...results) => { queue.push(...results) }
    const late = async (result) => {
        lates.shift()(result)
        await settle(harness.runtime)
    }
    const fromWeixin = async (messageId, text = '微信') => {
        await listenOptions(harness.weixin.state).onMessage(
            { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId, text },
            anchorOf(messageId, { contextToken: `ct-${messageId}` }),
        )
        await settle(harness.runtime)
    }
    const fromQa = async (messageId, text = '测试聊天') => {
        await fromAccount(harness, messageId, text)
        await settle(harness.runtime)
    }
    const reply = async (messageId, text) => {
        harness.chat.addTurn({ inputs: [{ rpcId: `req-${messageId}` }], assistants: [{ text }] })
        await settle(harness.runtime)
        await settle(harness.runtime)
    }
    const push = text => harness.runtime.push({ sessionId: SESSION_ID, text })
    const notice = () => harness.core.noticeOf(SESSION_ID) ?? ''
    const kinds = () => reports.filter(item => item.kind.startsWith('channels/account-'))
        .map(item => (item.data?.resolved === true ? `${item.kind} resolved` : item.kind))
    /** 最近一条这一类的报告。 */
    const last = kind => reports.filter(item => item.kind === kind).at(-1)
    /** 对方先在微信、再在测试聊天上说了话：回复默认回测试聊天，微信现在也能发。 */
    const bothSaid = async () => {
        await fromWeixin('w-1')
        harness.advance(60_000)
        await fromQa('a-1', '图呢')
    }
    return { harness, reports, script, late, reply, push, notice, kinds, last, bothSaid }
}

const TWO_PARTS = `${'甲'.repeat(800)}\n\n${'乙'.repeat(800)}`
const NOTE = '（测试聊天没发出去，这条改从微信发。）\n'

test('改道：测试聊天确定没发出的片改从微信发、开头说明换了渠道；原来那片仍记 failed 并指向改道记录；会话收到“改道发出”而不是“没送到”', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('fail')
    await h.reply('a-1', '附件在这里，第三个已处理。')
    assert.equal(h.harness.account.state.sends.length, 1, '测试聊天试过一次')
    const [viaWeixin] = h.harness.weixin.state.sends
    assert.equal(viaWeixin.text, `${NOTE}附件在这里，第三个已处理。`)
    assert.equal(viaWeixin.anchor.messageId, 'w-1', '锚定对方在微信上最近的一条')
    const [originalId, original] = [...h.harness.tables.maps.outgoing.entries()].find(([, row]) => row.errorCode === 'NOT_SENT')
    assert.equal(original.state, 'failed', '原来那片的状态不改')
    assert.notEqual(original.reroutedTo, originalId)
    const detour = h.harness.tables.maps.outgoing.get(original.reroutedTo)
    assert.deepEqual([detour.state, detour.detour], ['sent', true])
    assert.doesNotMatch(h.notice(), /没有送到|结果不明/, '不再告诉会话没送到')
    assert.match(h.notice(), /\n- 第 \d+ 轮回复「附件在这里，第三个已处理。…」：测试聊天确定没发出去，已经改从微信发出，不用重发$/)
    assert.equal(h.harness.core.delivered.some(item => item.id?.startsWith('channel-wake-')), false, '不为它叫醒会话')
    assert.deepEqual(h.harness.runtime.undelivered(), [], 'Watchdog 也看不到未送达')
    h.harness.core.takeNotices(SESSION_ID)
    await settle(h.harness.runtime)
    assert.equal(h.notice(), '', '改道说明只说一次')
})

test('改道：一批里某片改道后，后面的片照常先经测试聊天发；重启后不重复改道、也不重发', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('fail')
    await h.reply('a-1', TWO_PARTS)
    assert.deepEqual(h.harness.weixin.state.sends.map(send => send.text.trim()), [`${NOTE}${'甲'.repeat(800)}`])
    assert.deepEqual(h.harness.account.state.sends.map(send => send.text.trim()), ['甲'.repeat(800), '乙'.repeat(800)], '第二片照常经测试聊天发出')
    await h.harness.runtime.close()

    const reopened = await rejectHarness(t, { reopen: { tables: h.harness.tables, credentials: h.harness.credentials, chat: h.harness.chat } })
    await settle(reopened.harness.runtime)
    await settle(reopened.harness.runtime)
    assert.equal(reopened.harness.account.state.sends.length, 0, '重启后不重发')
    assert.equal(reopened.harness.weixin.state.sends.length, 0, '重启后不再改道')
    assert.equal(outgoingRows(reopened.harness).filter(row => row.detour === true).length, 1)
    assert.doesNotMatch(reopened.notice(), /没有送到/)
})

test('不改道：渠道自己在发之前拦下的（来源变了）不改道、不计入暂停，照旧算没发出', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    let armed = false
    h.harness.tables.hooks.beforePut = async (table, key, value) => {
        if (table !== 'outgoing' || value.state !== 'sending' || armed) return
        armed = true
        // 发送意图记下以后，这一轮的文字从会话视图上撤下了：最后的核对会拦下它。
        h.harness.chat.state.surfaceEvents.pop()
        h.harness.chat.append('session/marker', { note: 'surface withdrawal' })
    }
    await h.reply('a-1', '撤下即停')
    assert.equal(h.harness.account.state.sends.length, 0)
    assert.equal(h.harness.weixin.state.sends.length, 0, '不改道')
    const [row] = outgoingRows(h.harness)
    assert.deepEqual([row.state, row.errorCode, row.reroutedTo], ['failed', 'SOURCE_CHANGED', undefined])
    assert.deepEqual(h.kinds(), [])
})

test('不改道：结果不明的片可能已经发出，不改道，照旧说“可能已经送到”', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('unknown')
    await h.reply('a-1', '附件在这里')
    assert.equal(h.harness.weixin.state.sends.length, 0)
    assert.equal(outgoingRows(h.harness).some(row => row.reroutedTo !== undefined || row.detour === true), false)
    assert.match(h.notice(), /可能已经送到[\s\S]*测试聊天，结果不明/)
})

test('改道：中途发送确定没发出、改从微信发又结果不明时，算结果不明，不说确定没发出（不然助手会重发，对方收到两遍）', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('fail')
    h.harness.weixin.state.sendImpl = async () => { throw new Error('connection reset') }
    const pushed = await h.push('先发你一句')
    assert.deepEqual([pushed.sent, pushed.failed, pushed.unknown], [0, 0, 1])
    assert.match(pushedText(pushed, '测试聊天'), /1 片结果不明/)
})

test('改道：中途发送确定没发出时改从微信发，发送结果算发出、写明改了道，不再另附给会话', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('fail')
    const pushed = await h.push('先发你一句')
    assert.deepEqual([pushed.platform, pushed.sent, pushed.failed], ['chat', 1, 0])
    assert.deepEqual(pushed.routed, ['中途发送「先发你一句…」：测试聊天确定没发出去，已经改从微信发出，不用重发'])
    assert.equal(h.harness.weixin.state.sends[0].text, `${NOTE}先发你一句`)
    await settle(h.harness.runtime)
    assert.doesNotMatch(h.notice(), /先发你一句/)
})

test('不改道：群里的回复确定没发出时不落到私聊（群的范围只有它自己），照旧算没送到', async (t) => {
    const project = createChatSession(PROJECT_SESSION)
    const harness = await createHarness({
        account: true,
        extraChats: [project],
        seed: async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
            // 项目会话另外绑了微信私聊：群里的回复照样不能落到私聊。
            await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx', sessionId: PROJECT_SESSION })
        },
        admit: async (message, binding, spliceMain) => {
            const original = binding.sessionId === PROJECT_SESSION
                ? project.appendSpliced(`native-${message.messageId}`, `req-${message.messageId}`, message.text)
                : spliceMain(message.messageId, message.text)
            return { status: 'accepted', sessionId: binding.sessionId, requestId: `req-${message.messageId}`, messageId: original.id, seq: original.seq }
        },
        runtime: { resolveGroup: voyageResolver },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'w-1', text: '微信' },
        anchorOf('w-1', { contextToken: 'ct-w-1' }),
    )
    await settle(harness.runtime)
    await fromGroup(harness, 'g-1', '进度呢')
    await settle(harness.runtime)
    harness.account.state.sendImpl = async () => { throw NOT_SENT() }
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '进度如下' }] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.equal(harness.weixin.state.sends.length, 0, '不落到私聊')
    assert.equal(outgoingRows(harness).some(row => row.detour === true || row.reroutedTo !== undefined), false)
    assert.match(harness.core.noticeOf(PROJECT_SESSION), /确定没有送到[\s\S]*测试聊天，NOT_SENT[\s\S]*「进度如下…」/)
})

test('暂停：连着 2 片确定没发出就暂停 15 分钟、选路跳过它；中间发出一片就重数', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('fail', 'ok', 'fail')
    assert.equal((await h.push('一')).platform, 'chat')
    assert.equal((await h.push('二')).platform, 'chat')
    assert.equal((await h.push('三')).platform, 'chat')
    assert.deepEqual(h.kinds(), [], '中间发出过一片：只算连着 1 片')
    h.script('fail')
    assert.equal((await h.push('四')).platform, 'chat')
    assert.deepEqual(h.kinds(), ['channels/account-paused'])
    const paused = h.reports.at(-1)
    assert.match(paused.text, /^测试聊天私聊暂停发送 15 分钟：连着 2 片被平台确定没发出/)
    assert.equal(paused.data.subject, h.harness.tables.maps.bindings.get('chat').bindingId)
    const tried = h.harness.account.state.sends.length
    assert.equal((await h.push('五')).platform, 'weixin', '暂停中选路跳过测试聊天')
    assert.equal(h.harness.account.state.sends.length, tried)
    assert.equal(h.harness.weixin.state.sends.at(-1).text, '五', '选路直接选到的微信不加改道说明')
})

test('暂停：到点后下一片先试测试聊天，只试这一片——又没发出就再停 15 分钟；发出就恢复', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('fail', 'fail')
    await h.push('一')
    await h.push('二')
    assert.deepEqual(h.kinds(), ['channels/account-paused'])
    h.harness.advance(PAUSE_MS)
    h.script('fail')
    const retried = await h.push('三')
    assert.deepEqual([retried.platform, retried.sent], ['chat', 1], '到点先试测试聊天，没发出就改道')
    assert.deepEqual(h.kinds(), ['channels/account-paused', 'channels/account-paused'], '试的那一片又没发出：再停')
    assert.match(h.reports.at(-1).text, /到点后试发的一片又被平台确定没发出/)
    assert.equal((await h.push('四')).platform, 'weixin')
    h.harness.advance(PAUSE_MS)
    assert.equal((await h.push('五')).platform, 'chat')
    assert.deepEqual(h.kinds(), ['channels/account-paused', 'channels/account-paused', 'channels/account-resumed', 'channels/account-paused resolved'])
    assert.match(h.last('channels/account-resumed').text, /^测试聊天私聊恢复发送：到点后试发的一片发出去了/)
    const resolved = h.reports.at(-1)
    assert.deepEqual(resolved.data, { subject: h.last('channels/account-resumed').data.subject, resolved: true }, '暂停那条同一 subject 报好了，Watchdog 能关掉它')
    h.script('fail')
    await h.push('六')
    assert.equal((await h.push('七')).platform, 'chat', '恢复后从头数：一片没发出不暂停')
})

test('暂停：另一头从断到连时清零——暂停着的恢复，没到 2 片的计数也重来', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    const live = up => listenOptions(h.harness.account.state).onLive(up)
    h.script('fail', 'fail')
    await h.push('一')
    await h.push('二')
    assert.equal((await h.push('三')).platform, 'weixin')
    live(false)
    live(true)
    assert.deepEqual(h.kinds(), ['channels/account-paused', 'channels/account-resumed', 'channels/account-paused resolved'])
    assert.match(h.last('channels/account-resumed').text, /恢复发送：另一头重新连上了/)
    assert.equal((await h.push('四')).platform, 'chat', '重连后不再跳过')
    h.script('fail')
    await h.push('五')
    live(false)
    live(true)
    h.script('fail')
    await h.push('六')
    assert.equal((await h.push('七')).platform, 'chat', '重连前的 1 片不带过来')
    assert.deepEqual(h.kinds(), ['channels/account-paused', 'channels/account-resumed', 'channels/account-paused resolved'])
})

test('改道那一条结果不明、会话已被告知“可能已经送到”后，平台晚回确定没发出：补一句后来确认没有送到（照原来那一片说）', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('fail')
    let lateWeixin
    h.harness.weixin.state.sendImpl = async (request) => {
        lateWeixin = request.onLateResult
        throw Object.assign(new Error('no reply'), { code: 'SEND_FAILED', resultUnknown: true })
    }
    await h.reply('a-1', '附件在这里')
    assert.match(h.notice(), /可能已经送到[\s\S]*第 \d+ 轮回复（测试聊天，结果不明）：「附件在这里…」/)
    h.harness.core.takeNotices(SESSION_ID)
    await settle(h.harness.runtime)
    assert.equal(h.notice(), '')
    lateWeixin({ status: 'failed', code: 'NOT_SENT' })
    await settle(h.harness.runtime)
    assert.match(h.notice(), /下面这些之前说结果不明，后来有了确定结果。）\n- 第 \d+ 轮回复（测试聊天）：「附件在这里…」之前说结果不明，后来确认没有送到，需要的话重新发。$/)
    h.harness.core.takeNotices(SESSION_ID)
    await settle(h.harness.runtime)
    assert.equal(h.notice(), '', '只补说一次')
})

test('暂停：同一绑定排着几片时，前面的片刚把它停掉，后面已经排进队的片不再试测试聊天，直接改道', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    const gate = deferred()
    let calls = 0
    h.harness.account.state.sendImpl = async () => {
        calls += 1
        if (calls === 1) await gate.promise
        throw NOT_SENT()
    }
    const pending = [h.push('一'), h.push('二'), h.push('三')]
    await waitFor(() => h.harness.account.state.sends.length === 1, '第一片在发')
    for (let index = 0; index < 20; index += 1) await flush()
    gate.resolve()
    const results = await Promise.all(pending)
    assert.ok(results.every(result => result.platform === 'chat' && result.sent === 1), '三次都先选了测试聊天、都改道发出')
    assert.equal(h.harness.account.state.sends.length, 2, '第三片轮到时测试聊天已经暂停：不试')
    assert.equal(h.harness.weixin.state.sends.length, 3)
    assert.equal(outgoingRows(h.harness).filter(row => row.errorCode === 'SEND_PAUSED').length, 1)
})

test('暂停：平台晚回的结果也计入——晚回“已发出”隔开的两次没发出不算连着；晚回“确定没发出”算一次', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('fail', 'unknown')
    await h.push('一')
    await h.push('二')
    await h.late({ status: 'sent', platformMessageId: 'pm-late' })
    h.script('fail')
    await h.push('三')
    assert.deepEqual(h.kinds(), [], '晚回发出那一片把计数清零了')
    assert.equal((await h.push('四')).platform, 'chat')

    h.script('unknown')
    await h.push('五')
    await h.late({ status: 'failed', code: 'NOT_SENT' })
    h.script('fail')
    await h.push('六')
    assert.deepEqual(h.kinds(), ['channels/account-paused'], '晚回确定没发出算一次，再一次就暂停')
    assert.equal((await h.push('七')).platform, 'weixin')
})

/* ------------------------------ 额度用完与用量提醒 ------------------------------ */

test('额度用完：对方的消息还没回时私聊说一次（北京时间、不用重发），同一次停用不再说；之后的回复照常回这条', async (t) => {
    const time = { now: bjAt(21, 19, 21) }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, now: () => time.now },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-q1', text: '那肯定' },
        anchorOf('m-q1'),
    )
    await settle(harness.runtime)
    const first = await harness.runtime.sweepQuota({ quota: limitedQuota([SESSION_ID]) })
    assert.deepEqual(first.sent.map(item => [item.kind, item.status]), [['quota', 'sent']])
    assert.equal(harness.qq.state.sends[0].text, '（5 小时额度用完了，最晚 22:30 恢复，你的消息都收着，恢复后按顺序回，不用重发。）')
    assert.equal(outgoingRows(harness)[0].system, 'quota')
    // 同一次停用：再看几次都不重复；用户又发一条也不再说。
    time.now = bjAt(21, 20, 9)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-q2', text: '等做完一起吧' },
        anchorOf('m-q2'),
    )
    await settle(harness.runtime)
    assert.deepEqual((await harness.runtime.sweepQuota({ quota: limitedQuota([SESSION_ID]) })).sent, [])
    assert.equal(harness.qq.state.sends.length, 1)
    // 没有受影响待回范围、本人仍醒着：新的停用也发一次只陈述事实的说明。
    assert.equal((await harness.runtime.sweepQuota({ quota: limitedQuota([], { outageId: 'qout2' }) })).sent[0].status, 'sent')
    assert.doesNotMatch(harness.qq.state.sends.at(-1).text, /消息都收着|按顺序回/)
    assert.deepEqual((await harness.runtime.sweepQuota({ quota: { state: 'open', windows: {}, backlog: {} } })).sent, [])
    // 恢复后的回复照常回最近这条。
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-q1' }, { rpcId: 'req-m-q2' }], assistants: [{ text: '恢复了，接着说' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.at(-1).text, '恢复了，接着说')
})

test('额度用完：群会话不在群里说，私聊告诉用户、列出受影响的群；同一个群只列一次', async (t) => {
    const time = { now: bjAt(21, 17, 0) }
    const { harness } = await groupHarness(t, { runtime: { now: () => time.now } })
    // 中枢私聊先有一来一回（有可锚定的消息、也已经回过）。
    await listenOptions(harness.account.state).onMessage(
        { kind: 'private', platform: 'chat', accountId: 'account-qa', conversationId: 'owner-qa', senderId: 'owner-qa', messageId: 'p-1', text: '晚上好' },
        anchorOf('p-1'),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-p-1' }], assistants: [{ text: '晚上好呀' }] })
    await settle(harness.runtime)
    time.now = bjAt(21, 17, 20)
    await fromGroup(harness, 'g-1', '第一章怎么写')
    await settle(harness.runtime)
    const before = harness.account.state.sends.length
    const result = await harness.runtime.sweepQuota({ quota: limitedQuota([PROJECT_SESSION]) })
    assert.deepEqual(result.sent.map(item => [item.kind, item.status]), [['quota', 'sent']])
    const sends = harness.account.state.sends.slice(before)
    assert.equal(sends.length, 1)
    assert.equal(sends[0].text, '（5 小时额度用完了，最晚 22:30 恢复，群「项目-远航」里的消息都收着，恢复后按顺序回，不用重发。）')
    assert.equal(sends[0].peerId, 'owner-qa', '发到私聊，不在群里说')
    assert.deepEqual((await harness.runtime.sweepQuota({ quota: limitedQuota([PROJECT_SESSION]) })).sent, [])
})

test('休息时段（北京时间 0–8 点）：撞上额度用完的是用户刚说的话时立即说；早先没回的话等到 8 点再说', async (t) => {
    const time = { now: bjAt(23, 50, 0) }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' }),
        runtime: { now: () => time.now },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'w-1', text: '睡前问一句' },
        anchorOf('w-1', { contextToken: 'ctx-1' }),
    )
    await settle(harness.runtime)
    // 00:40 定时提醒撞上额度用完：撞上的不是用户的话，等到 8 点。
    time.now = bjAt(0, 40, 0, 11)
    const night = limitedQuota([SESSION_ID], { since: bjAt(0, 40, 0, 11), resetsAt: bjAt(5, 40, 0, 11) })
    assert.deepEqual((await harness.runtime.sweepQuota({ quota: night })).sent, [])
    assert.equal(harness.weixin.state.sends.length, 0)
    time.now = bjAt(8, 0, 30, 11)
    const morning = await harness.runtime.sweepQuota({ quota: night })
    assert.deepEqual(morning.sent.map(item => item.status), ['sent'])
    assert.match(harness.weixin.state.sends[0].text, /^（5 小时额度用完了，最晚 05:40 恢复/)

    // 另一次停用：用户 01:10 发的话自己撞上了，立即说。
    time.now = bjAt(1, 10, 0, 12)
    await listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'w-2', text: '还醒着吗' },
        anchorOf('w-2', { contextToken: 'ctx-2' }),
    )
    await settle(harness.runtime)
    const hit = limitedQuota([SESSION_ID], { outageId: 'qout9', since: bjAt(1, 10, 5, 12), resetsAt: bjAt(6, 0, 0, 12) })
    assert.deepEqual((await harness.runtime.sweepQuota({ quota: hit })).sent.map(item => item.status), ['sent'])
    assert.match(harness.weixin.state.sends.at(-1).text, /最晚 06:00 恢复/)
})

test('用量提前提醒：5 小时与本周额度各自到 80%、90%、95% 各提醒一次；休息时段里不发，8 点只发最高的一档', async (t) => {
    const time = { now: bjAt(18, 0, 0) }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, now: () => time.now },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-u1', text: '在吗' },
        anchorOf('m-u1'),
    )
    await settle(harness.runtime)
    const windows = {
        five_hour: { utilization: 0.83, resetsAt: RESETS_AT, status: 'allowed_warning', at: time.now },
        seven_day: { utilization: 0.5, resetsAt: Date.UTC(2026, 2, 14, 0, 0), status: 'allowed', at: time.now },
    }
    const open = () => ({ state: 'open', outageId: null, windows: structuredClone(windows), backlog: {}, label: 'Claude' })
    const first = await harness.runtime.sweepQuota({ quota: open() })
    assert.deepEqual(first.sent.map(item => [item.window, item.level, item.status]), [['five_hour', 0.8, 'sent']])
    assert.equal(harness.qq.state.sends[0].text, '（提醒：Claude 5 小时额度已经用了 83%（过了 80% 这一档），22:30 重置。）')
    assert.deepEqual((await harness.runtime.sweepQuota({ quota: open() })).sent, [])
    windows.seven_day.utilization = 0.91
    const weekly = await harness.runtime.sweepQuota({ quota: open() })
    assert.deepEqual(weekly.sent.map(item => [item.window, item.level]), [['seven_day', 0.9]])
    assert.match(harness.qq.state.sends.at(-1).text, /本周额度已经用了 91%（过了 90% 这一档），3月14日 08:00 重置/)
    // 夜里本周额度涨到 92% 又到 96%：不发；8 点只发 95% 这一档，90% 已经说过、跳过的不补。
    time.now = bjAt(2, 0, 0, 11)
    windows.seven_day.utilization = 0.96
    windows.five_hour = { utilization: 0.2, resetsAt: bjAt(6, 0, 0, 11), status: 'allowed', at: time.now }
    assert.deepEqual((await harness.runtime.sweepQuota({ quota: open() })).sent, [])
    time.now = bjAt(8, 0, 0, 11)
    const morning = await harness.runtime.sweepQuota({ quota: open() })
    assert.deepEqual(morning.sent.map(item => [item.window, item.level]), [['seven_day', 0.95]])
})

test('账号用不了时的说明：原因和要做的事按执行方给的原因查，认不出的走兜底；都不含网址；群的写法照旧拼', () => {
    const now = bjAt(21, 19, 21)
    const account = reason => ({
        state: 'limited', outageId: 'qout1', since: bjAt(21, 17, 20), resetsAt: null, window: null, cause: 'account', reason, windows: {}, backlog: {},
        label: 'Claude',
    })
    const text = (reason, scopes) => quotaNoticeText(account(reason), scopes, now, 'Asia/Shanghai')
    assert.equal(text('oauth_org_not_allowed', { main: true, groups: [] }),
        '（Claude 现在用不了：这个账号的订阅暂时不能给 Claude Code 用，常见是付款逾期或账号被暂停，要你在网页版看一下账号和账单，或者换个号登录。你的消息都收着，恢复后按顺序回，不用重发。）')
    assert.equal(text('authentication_failed', { main: true, groups: [] }),
        '（Claude 现在用不了：登录失效了，要重新登录一次。你的消息都收着，恢复后按顺序回，不用重发。）')
    assert.equal(text('something_new', { main: false, groups: ['项目-远航'] }),
        '（Claude 现在用不了：账号出了问题，要你看一下账号。群「项目-远航」里的消息都收着，恢复后按顺序回，不用重发。）')
    for (const reason of ['oauth_org_not_allowed', 'authentication_failed', 'something_new']) {
        assert.doesNotMatch(text(reason, { main: true, groups: [] }), /http/, '手机上的消息出口会去掉链接，说明里不写网址')
    }
    // 群和私聊一起说：和额度用完的写法一样拼。
    assert.equal(text('billing_error', { main: true, groups: ['项目-远航', '项目-测试二'] }),
        '（Claude 现在用不了：订阅的付款出了问题，要你在网页版看一下账单。你在这里和群「项目-远航」、群「项目-测试二」里的消息都收着，恢复后按顺序回，不用重发。）')
})

test('账号用不了：有还没回的输入时私聊说一次账号那种说明，再扫一次不重发；同时窗口用量过线也不发用量提醒', async (t) => {
    const time = { now: bjAt(21, 19, 21) }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, now: () => time.now },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-a1', text: '在吗' },
        anchorOf('m-a1'),
    )
    await settle(harness.runtime)
    const quota = {
        ...limitedQuota([SESSION_ID]),
        cause: 'account', reason: 'billing_error', resetsAt: null, window: null, label: 'Claude',
        windows: { five_hour: { utilization: 0.99, resetsAt: RESETS_AT, status: 'allowed_warning', at: time.now } },
    }
    const first = await harness.runtime.sweepQuota({ quota })
    assert.deepEqual(first.sent.map(item => [item.kind, item.status]), [['quota', 'sent']])
    assert.equal(harness.qq.state.sends[0].text, '（Claude 现在用不了：订阅的付款出了问题，要你在网页版看一下账单。你的消息都收着，恢复后按顺序回，不用重发。）')
    assert.equal(harness.qq.state.sends.length, 1, '号都接不了请求，不发用量提醒')
    // 同一次停用：再扫一次不重发。
    assert.deepEqual((await harness.runtime.sweepQuota({ quota })).sent, [])
})

test('账号停用和用量提前提醒采用执行方名称，缺少名称时显示当前模型', async t => {
    for (const [name, fields] of [['agy', { label: 'agy' }], ['当前模型', {}]]) {
        await t.test(name, async t => {
            const now = bjAt(21, 19, 21)
            const harness = await createHarness({
                seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
                runtime: { qqRelayWindowMs: 50 * 60_000, now: () => now },
            })
            t.after(() => harness.runtime.close())
            await settle(harness.runtime)
            await listenOptions(harness.qq.state).onMessage(
                { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-a1', text: '在吗' },
                anchorOf('m-a1'),
            )
            await settle(harness.runtime)
            const quota = {
                ...limitedQuota([SESSION_ID]), ...fields,
                cause: 'account', reason: 'authentication_failed', resetsAt: null, window: null,
            }
            const account = await harness.runtime.sweepQuota({ quota })
            assert.deepEqual(account.sent.map(item => [item.kind, item.status]), [['quota', 'sent']])
            assert.equal(harness.qq.state.sends.at(-1).text,
                `（${name} 现在用不了：登录失效了，要重新登录一次。你的消息都收着，恢复后按顺序回，不用重发。）`)
            const usage = await harness.runtime.sweepQuota({ quota: {
                state: 'open', outageId: null, backlog: {}, ...fields,
                windows: { five_hour: { utilization: 0.83, resetsAt: RESETS_AT, status: 'allowed_warning', at: now } },
            } })
            assert.deepEqual(usage.sent.map(item => [item.kind, item.status]), [['usage', 'sent']])
            assert.equal(harness.qq.state.sends.at(-1).text,
                `（提醒：${name} 5 小时额度已经用了 83%（过了 80% 这一档），22:30 重置。）`)
        })
    }
})

/* ------------------------- 中枢每一轮的回复默认发到手机 ------------------------- */

test('改道：改道的是文件时，在它前面经同一渠道插一片说明；重启后不重复插、不重发', async (t) => {
    const file = await routeFile('大纲.md', '# 大纲\n')
    const h = await rejectHarness(t)
    await h.bothSaid()
    h.script('ok', 'fail')
    h.harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '大纲在这里' }], presented: [file] })
    await settle(h.harness.runtime)
    await settle(h.harness.runtime)
    assert.deepEqual(h.harness.account.state.sends.map(send => send.text), ['大纲在这里', file], '文字经测试聊天发出，文件试过一次')
    const viaWeixin = h.harness.weixin.state.sends
    assert.deepEqual(viaWeixin.map(send => [send.text, send.file?.name]), [['（测试聊天没发出去，下面这个文件改从微信发。）', undefined], [file, '大纲.md']])
    const inserted = outgoingRows(h.harness).find(row => row.system === 'reroute')
    assert.deepEqual([inserted.state, inserted.detour], ['sent', true], '插的那片也记在改道记录里')
    assert.doesNotMatch(h.notice(), /没有送到/)
    assert.match(h.notice(), /第 \d+ 轮回复的文件：测试聊天确定没发出去，已经改从微信发出，不用重发/)
    await h.harness.runtime.close()

    const reopened = await rejectHarness(t, { reopen: { tables: h.harness.tables, credentials: h.harness.credentials, chat: h.harness.chat } })
    await settle(reopened.harness.runtime)
    await settle(reopened.harness.runtime)
    assert.equal(reopened.harness.weixin.state.sends.length, 0, '重启后不重复插、不重发')
    assert.equal(reopened.harness.account.state.sends.length, 0)
    assert.equal(outgoingRows(reopened.harness).filter(row => row.system === 'reroute').length, 1)
})

test('改道：承载的官方 QQ 锚点只剩一次回复时，文件照改道发出、不插说明（说明不占掉文件的额度）', async (t) => {
    const file = await routeFile('大纲.md', '# 大纲\n')
    const harness = await accountHarness(t)
    await fromOfficialQQ(harness, 'q-1', 'QQ 上问')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-q-1' }], assistants: [{ text: ['甲', '乙', '丙'].map(word => word.repeat(800)).join('\n\n') }] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 3, '这条 QQ 消息已经回了 3 次，只剩 1 次')
    harness.advance(60_000)
    await fromAccount(harness, 'a-1', '大纲呢')
    await settle(harness.runtime)
    const accept = harness.account.state.sendImpl
    harness.account.state.sendImpl = async (request) => {
        if (request.file !== undefined) throw NOT_SENT()
        return accept(request)
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '大纲在这里' }], presented: [file] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    const viaQQ = harness.qq.state.sends.slice(3)
    assert.deepEqual(viaQQ.map(send => [send.text, send.file?.name]), [[file, '大纲.md']], '只发文件，用掉最后一次')
    assert.equal(outgoingRows(harness).some(row => row.system === 'reroute'), false)
})

test('时区（core.timezone）：额度说明的恢复时间、英文旁白报告的时刻都按核心给的时区写，不写死北京时间', async (t) => {
    const time = { now: bjAt(21, 19, 21) }
    const reports = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, now: () => time.now, report: (kind, detail) => { reports.push({ kind, ...detail }) } },
        fakeCore: { timezone: 'UTC' },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-q1', text: '那肯定' },
        anchorOf('m-q1'),
    )
    await settle(harness.runtime)
    await harness.runtime.sweepQuota({ quota: limitedQuota([SESSION_ID]) })
    assert.equal(harness.qq.state.sends[0].text, '（5 小时额度用完了，最晚 14:30 恢复，你的消息都收着，恢复后按顺序回，不用重发。）', '北京 22:30 即 UTC 14:30')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-q1' }], assistants: [{ text: 'Now check the outline.\n\n看完了。' }] })
    await settle(harness.runtime)
    await flush()
    const aside = reports.find(item => item.kind === 'channels/english-aside')
    assert.match(aside.text, /：2026\/3\/10 13:19:21 经QQ发出的/, '北京 21:19:21 即 UTC 13:19:21')
})

test('平台报警（onAlert）：经框架核心照报（类别、subject 是 key、正文照传）；格式不对的不照报，报一条 channels/alert-invalid', async (t) => {
    const h = await rejectHarness(t)
    const alert = data => listenOptions(h.harness.account.state).onAlert(data)
    alert({ kind: 'platform/sender-unresolved', key: 'private:1000/77', text: '认不出这条消息是谁发的' })
    alert({ invalid: '类别不合平台的约定（channels/down）' })
    assert.deepEqual(h.reports.map(({ kind, text, data }) => [kind, text, data]), [
        ['platform/sender-unresolved', '认不出这条消息是谁发的', { subject: 'private:1000/77' }],
        ['channels/alert-invalid', '测试聊天转来的报警格式不对，没有转报：类别不合平台的约定（channels/down）', { subject: 'chat' }],
    ])
})

test('压缩明确不发或等待的渠道轮，不报回复被拦', async (t) => {
    for (const [kind, text] of [['silent', '[不发]'], ['wait', '[等待]']]) {
        const time = { now: bjAt(15, 0, 0, 11) }
        const { harness, records, fromQa, close } = await mainTurnHarness(t, { time })
        await fromQa('a-1', '测试聊天上说')
        harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], reply: { kind }, assistants: [{ text }] })
        harness.chat.state.events.at(-1).time = time.now + 1
        await settle(harness.runtime)
        const assistantSeqs = new Set(harness.chat.state.events.filter(event => event.type === 'assistant/message').map(event => event.seq))
        harness.chat.state.surfaceEvents = harness.chat.state.surfaceEvents.filter(event => !assistantSeqs.has(event.seq))
        await settle(harness.runtime)
        assert.equal(records.some(item => item.kind === 'channels/reply-blocked'), false, text)
        await close()
    }
})

test('中枢被挡的渠道回复报告摘要并改投私聊', async (t) => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const { harness, records, fromQa } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '测试聊天上说')
    const reply = '这是中枢被挡后的保底原文。'
    // 排队时在桌面上改过正文：核对判成 changed，回复不回原渠道。只报这次启动之后结束的轮：结束时间放到启动之后。
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1', text: '桌面改过的输入' }], assistants: [{ text: reply }] })
    harness.chat.state.events.at(-1).time = time.now + 1
    await settle(harness.runtime)
    const blocked = records.find(item => item.kind === 'channels/reply-blocked')
    assert.match(blocked.text, /回复开头：「这是中枢被挡后的保底原文。」/)
    assert.equal(harness.account.state.sends.length, 1)
    assert.match(harness.account.state.sends[0].text, /^（这条本来要回/)
    assert.match(harness.account.state.sends[0].text, /改发到这里。）\n\n这是中枢被挡后的保底原文。$/)
})

test('接群会话被挡的回复全文转给中枢，不直接发给用户私聊', async (t) => {
    const reports = []
    const { harness, project } = await groupHarness(t, { runtime: { report: (kind, detail) => reports.push({ kind, ...detail }) } })
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    const reply = '群回复被挡的完整原文。第二行也保留。'
    project.addTurn({ inputs: [{ rpcId: 'req-g-1', text: '桌面改过的群输入' }], assistants: [{ text: reply }] })
    project.state.events.at(-1).time = Date.now() + 60_000
    await settle(harness.runtime)
    const key = `reply-blocked-${harness.tables.maps.bindings.get('chat-group-777').bindingId}-${project.state.events.at(-1).seq}`
    const notice = harness.core.delivered.find(item => item.sessionId === SESSION_ID && item.key === key)?.text ?? null
    assert.match(notice, /会话「远航·项目会话」第 0 轮的回复本来要回群「项目-远航」/)
    assert.match(notice, /进会话前正文被改过/)
    assert.match(notice, /^【测试聊天群】（消息渠道的通知）/)
    assert.ok(notice.includes(reply), '中枢提醒包含完整原文')
    assert.equal(harness.account.state.sends.length, 0, '没有把被挡回复直接发给用户私聊')
    assert.ok(reports.some(item => item.kind === 'channels/reply-blocked'))
})
test('被挡的轮只交了文件、文字只写了不发：转给中枢的是文件路径，不把那句标记当原文', async (t) => {
    const { harness, project } = await groupHarness(t)
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    project.addTurn({ inputs: [{ rpcId: 'req-g-1', text: '桌面改过的群输入' }], reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }], presented: ['D:/交付/草图.png'] })
    project.state.events.at(-1).time = Date.now() + 60_000
    await settle(harness.runtime)
    const key = `reply-blocked-${harness.tables.maps.bindings.get('chat-group-777').bindingId}-${project.state.events.at(-1).seq}`
    const notice = harness.core.delivered.find(item => item.sessionId === SESSION_ID && item.key === key)?.text ?? null
    assert.match(notice, /这一轮的文字由核心定为不发。/)
    assert.match(notice, /这一轮交付的文件：\n- D:\/交付\/草图\.png/)
    assert.doesNotMatch(notice, /原文：/)
})

test('中枢第一次建发送起点时就有被挡的轮：改发的那条不被起点当成历史跳过', async (t) => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const { harness, fromQa } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '测试聊天上说')
    // 去掉已经建好的起点：下一次对账才第一次建，起点会落在这一轮之后。
    for (const [key, row] of [...harness.tables.maps.main_turns]) if (row.kind === 'from') harness.tables.maps.main_turns.delete(key)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1', text: '桌面改过的输入' }], assistants: [{ text: '起点之前被挡的回复。' }] })
    harness.chat.state.events.at(-1).time = time.now + 1
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, 1)
    assert.match(harness.account.state.sends[0].text, /改发到这里。）\n\n起点之前被挡的回复。$/)
})

test('改道：中枢没有渠道输入的一轮选了测试聊天、测试聊天确定没发出时改从微信发；会话收到改道说明，不说没送到', async (t) => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const { harness, fromWeixin, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromWeixin('w-1', '微信上说')
    await fromQa('a-1', '测试聊天上说')
    await turn({ inputs: [{ rpcId: 'req-w-1' }, { rpcId: 'req-a-1' }], assistants: [{ text: '都收到了' }] })
    const before = { account: harness.account.state.sends.length, weixin: harness.weixin.state.sends.length }
    const accept = harness.account.state.sendImpl
    harness.account.state.sendImpl = async () => { throw Object.assign(new Error('paste not confirmed'), { code: 'NOT_SENT', notSent: true }) }
    await turn({ inputs: [{ rpcId: 'desktop-1', text: '桌面上问一句' }], assistants: [{ text: '桌面上答' }] })
    await settle(harness.runtime)
    harness.account.state.sendImpl = accept
    assert.equal(harness.account.state.sends.length, before.account + 1, '先选测试聊天、试了一次')
    assert.deepEqual(harness.weixin.state.sends.slice(before.weixin).map(send => send.text), ['（测试聊天没发出去，这条改从微信发。）\n桌面上答'])
    const notice = harness.core.noticeOf(SESSION_ID) ?? ''
    assert.doesNotMatch(notice, /没有送到/)
    assert.match(notice, /第 \d+ 轮回复「桌面上答…」：测试聊天确定没发出去，已经改从微信发出，不用重发/)
})

test('中枢每一轮的回复默认发到手机：没有渠道输入的轮发到测试聊天私聊（即使对方最近在微信上说话），有渠道输入的照旧回原渠道，同一轮不发两遍；[不发] 与 [等待] 不发', async (t) => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const { harness, records, fromWeixin, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '测试聊天上说')
    await fromWeixin('w-1', '微信上说')
    await turn({ inputs: [{ rpcId: 'req-w-1' }], assistants: [{ text: '微信上回你' }] })
    await turn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '测试聊天上回你' }] })
    assert.deepEqual(harness.weixin.state.sends.map(send => send.text), ['微信上回你'], '渠道输入回到原渠道')
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['测试聊天上回你'])

    await turn({ inputs: [{ rpcId: 'desktop-1', text: '桌面上问一句' }], assistants: [{ text: '我先查一下' }, { text: '桌面上答' }] })
    await turn({ inputs: [{ rpcId: 'external:D1', text: '【外部调用方】部署好了' }], assistants: [{ text: '收到，我去看看' }] })
    await turn({ reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }] })
    await turn({ reply: { kind: 'wait' }, assistants: [{ text: '[等待]' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['测试聊天上回你', '桌面上答', '收到，我去看看'], '只发最后一段，不重复')
    assert.ok(harness.account.state.sends.slice(1).every(send => send.anchor.messageId === 'a-1'), '借对方在测试聊天上最近一条消息的锚点')
    assert.equal(harness.weixin.state.sends.length, 1, '同一轮不再经微信发一遍')
    const rows = outgoingRows(harness).filter(row => row.mainTurn === true)
    assert.equal(rows.length, 2)
    assert.ok(rows.every(row => row.state === 'sent' && row.inputRequestIds[0] === 'req-a-1'))
    assert.deepEqual(records, [], '没有英文旁白')

    // 测试聊天断了：改走微信，开头注明；英文旁白照常发出，另经核心报一条（channels/english-aside）。
    listenOptions(harness.account.state).onLive(false)
    await turn({ assistants: [{ text: 'Now read the outline and check chapter three.\n\n大纲我看完了，第三章没问题。' }] })
    assert.equal(harness.weixin.state.sends.at(-1).text, '（测试聊天现在发不出，这条改从微信发。）\n\nNow read the outline and check chapter three.\n\n大纲我看完了，第三章没问题。')
    assert.equal(harness.account.state.sends.length, 3)
    await flush()
    assert.equal(records.length, 1)
    assert.equal(records[0].kind, 'channels/english-aside')
    assert.equal(records[0].sessionId, 'session-main-1')
    assert.match(records[0].text, /^发出去的回复里有英文旁白 · 中枢：.*经微信发出的第 \d+ 轮回复（没有渠道输入的一轮）：Now read the outline and check chapter three\.$/)
    assert.match(records[0].data.subject, /-0$/)
})

test('中枢的回复在休息时段（0–8 点）：不是用户触发的轮攒到 8 点再发；桌面上说的、接着回失败那一轮里用户的话的，立即发', async (t) => {
    const time = { now: bjAt(0, 30, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '睡前问一句')
    await turn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '用户的话照常立即回' }] })
    // 用户说完过了 30 分钟（不算醒着，S16）：不是用户触发的轮攒着。
    time.now = bjAt(1, 5, 0, 11)
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '外部调用方那边部署好了' }] })
    await turn({ assistants: [{ text: '【后台一轮】图处理好了' }] })
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['用户的话照常立即回'], '不是用户触发的攒着')
    await turn({ inputs: [{ rpcId: 'desktop-1', text: '电脑上问' }], assistants: [{ text: '桌面上问的立即回' }] })
    assert.equal(harness.account.state.sends.at(-1).text, '桌面上问的立即回')
    // 用户的话那一轮失败了（例如额度用完），恢复后唤醒的那一轮在接着回用户：立即发。
    time.now = bjAt(1, 40, 0, 11)
    await fromQa('a-2', '还醒着吗')
    await turn({ inputs: [{ rpcId: 'req-a-2' }], endKind: 'error' })
    await turn({ inputs: [{ rpcId: 'external:wake' }], assistants: [{ text: '额度恢复了，回你刚才的话' }] })
    assert.equal(harness.account.state.sends.at(-1).text, '额度恢复了，回你刚才的话')
    assert.equal(harness.account.state.sends.length, 3)

    time.now = bjAt(8, 0, 30, 11)
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, 3, '攒着的那两句，用户之后又说过话，过时了，8 点不发')
})

test('休息时段里用户本人 30 分钟内说过话就算醒着：中枢程序开的、外部调用方开的轮都当场发；过了 30 分钟照旧攒着', async (t) => {
    const time = { now: bjAt(0, 30, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '还没睡')
    await turn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '回他这句' }] })
    time.now = bjAt(0, 55, 0, 11)
    await turn({ assistants: [{ text: '【后台一轮】图处理好了' }] })
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '外部调用方那边部署好了' }] })
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['回他这句', '【后台一轮】图处理好了', '外部调用方那边部署好了'], '25 分钟前说过话：醒着，当场发')
    time.now = bjAt(1, 1, 0, 11)
    await turn({ assistants: [{ text: '【后台一轮】又一张图' }] })
    assert.equal(harness.account.state.sends.length, 3, '过了 30 分钟：照旧攒到 8 点')
})

test('中枢攒着的回复：之后用户没说过话，8 点按顺序发出；不重发', async (t) => {
    const time = { now: bjAt(0, 30, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '睡前问一句')
    await turn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '用户的话照常立即回' }] })
    // 用户说完过了 30 分钟（不算醒着，S16）：不是用户触发的轮攒着。
    time.now = bjAt(1, 5, 0, 11)
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '外部调用方那边部署好了' }] })
    await turn({ assistants: [{ text: '【后台一轮】图处理好了' }] })
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['用户的话照常立即回'], '不是用户触发的攒着')
    time.now = bjAt(8, 0, 30, 11)
    await settle(harness.runtime)
    const after = harness.account.state.sends.slice(1).map(send => send.text)
    assert.deepEqual(after.length === 0 ? (await harness.runtime.wake?.(), await settle(harness.runtime), harness.account.state.sends.slice(1).map(send => send.text)) : after, ['外部调用方那边部署好了', '【后台一轮】图处理好了'], '8 点按顺序发出攒着的')
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, 3, '不重发')
})

test('回答判定：渠道自己的固定说明（等待重试）不算回答——之后那一轮以额度用完失败时额度说明照发；中枢没有渠道输入那一轮的回复也不算', async (t) => {
    const time = { now: bjAt(21, 0, 0) }
    const { harness, turn } = await mainTurnHarness(t, { time, qq: true })
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-qq', conversationId: 'owner-qq', senderId: 'owner-qq', messageId: 'm-s1', text: '这个附件要调整' },
        anchorOf('m-s1'),
    )
    await settle(harness.runtime)
    assert.deepEqual(await harness.runtime.noticeStall({ sessionId: SESSION_ID, code: 'TRANSPORT' }), { status: 'sent', platform: 'qq' })
    assert.equal(outgoingRows(harness).at(-1).system, 'stall')
    assert.deepEqual(await harness.runtime.noticeStall({ sessionId: SESSION_ID, code: 'TRANSPORT' }), { status: 'skipped' }, '同一条只说一次')
    await turn({ inputs: [{ rpcId: 'req-m-s1' }], endKind: 'error' })
    const quota = limitedQuota([SESSION_ID], { since: bjAt(21, 1, 0) })
    const first = await harness.runtime.sweepQuota({ quota })
    assert.deepEqual(first.sent.map(item => [item.kind, item.status]), [['quota', 'sent']], '等待重试的说明不算回答，额度说明照发')
    // 测试聊天与微信上都没有说过话：借官方 QQ 那条消息发，开头注明没走测试聊天。
    assert.match(harness.qq.state.sends.at(-1).text, /^（测试聊天现在发不出，这条改从QQ 官方机器人发。）\n（5 小时额度用完了/)
    time.now = bjAt(21, 20, 0)

    // 中枢没有渠道输入的一轮的回复借了这条消息的锚点，也不算回答了它。
    await turn({ inputs: [{ rpcId: 'desktop-1', text: '桌面上随便问' }], assistants: [{ text: '桌面上答' }] })
    assert.equal(outgoingRows(harness).filter(row => row.mainTurn === true).length, 1)
    // 这条消息仍算在等回答，所以下一次停用照样要说；官方 QQ 这条消息已用掉 3 次（等待说明、额度说明、那一轮的回复），只剩 1 次，留给回复。
    const again = await harness.runtime.sweepQuota({ quota: { ...quota, outageId: 'qout2' } })
    assert.deepEqual(again.sent.map(item => [item.kind, item.status, item.reason]), [['quota', 'unavailable', 'NO_REPLIES_LEFT']])
})

test('额度说明：同中枢的回复，测试聊天私聊优先，不先借官方 QQ 的回复次数；测试聊天断开时改走微信并注明', async (t) => {
    const time = { now: bjAt(21, 0, 0) }
    const { harness, fromQa, fromWeixin } = await mainTurnHarness(t, { time, qq: true })
    await fromQa('a-1')
    await fromWeixin('w-1')
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-qq', conversationId: 'owner-qq', senderId: 'owner-qq', messageId: 'q-1', text: '最近在官方 QQ 上说' },
        anchorOf('q-1'),
    )
    await settle(harness.runtime)
    await harness.runtime.sweepQuota({ quota: limitedQuota([SESSION_ID], { since: bjAt(21, 0, 0) }) })
    assert.equal(harness.qq.state.sends.length, 0, '不借官方 QQ 的回复次数')
    assert.match(harness.account.state.sends.at(-1).text, /^（5 小时额度用完了/)
    listenOptions(harness.account.state).onLive(false)
    await harness.runtime.sweepQuota({ quota: limitedQuota([SESSION_ID], { outageId: 'qout3', since: bjAt(21, 0, 0) }) })
    assert.match(harness.weixin.state.sends.at(-1).text, /^（测试聊天现在发不出，这条改从微信发。）\n（5 小时额度用完了/)
    assert.equal(harness.qq.state.sends.length, 0)
})

test('中枢攒着的回复：7:50 停机、8:10 重启也照发——攒着的状态与起点都存着，不靠内存；再重启不重发', async (t) => {
    const time = { now: bjAt(1, 0, 0, 11) }
    const first = await mainTurnHarness(t, { time })
    await first.fromQa('a-1', '睡前说一句')
    // 用户说完过了 30 分钟，不算醒着：下面不是用户触发的轮才攒着。
    time.now = bjAt(1, 31, 0, 11)
    await first.turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '外部调用方那边部署好了' }] })
    assert.equal(first.harness.account.state.sends.length, 0, '夜里攒着')
    const held = [...first.harness.tables.maps.main_turns.values()].filter(row => row.kind === 'turn')
    assert.deepEqual(held.map(row => [row.state, row.heldUntil]), [['held', bjAt(8, 0, 0, 11)]])
    time.now = bjAt(7, 50, 0, 11)
    await first.close()

    time.now = bjAt(8, 10, 0, 11)
    const second = await mainTurnHarness(t, { time, reopen: first.saved })
    assert.deepEqual(second.harness.account.state.sends.map(send => send.text), ['外部调用方那边部署好了'])
    assert.equal(second.harness.account.state.sends[0].anchor.messageId, 'a-1')
    await second.close()

    const third = await mainTurnHarness(t, { time, reopen: first.saved })
    await settle(third.harness.runtime)
    assert.equal(third.harness.account.state.sends.length, 0, '已经发过的不重发')
})

test('development_fake 手机断连时桌面轮次未选路，重启后按已保存去向只发一次', async t => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const options = { time, platforms: ['chat'], fakeCore: { defaultRoute: null } }
    const first = await mainTurnHarness(t, options)
    await first.fromQa('prior', '手机上打个招呼')
    first.harness.account.state.listenDown = true
    first.harness.account.state.drop()
    await settle(first.harness.runtime)
    const { turn } = first.harness.chat.addTurn({
        inputs: [{ rpcId: 'desktop-offline', text: '桌面提问' }],
        assistants: [{ text: '手机重连后收到的回复' }],
        route: { to: 'origin' },
    })
    await settle(first.harness.runtime)
    const decided = () => [...first.harness.tables.maps.main_turns.values()].filter(row => row.kind === 'turn' && row.turn === turn)
    assert.deepEqual(decided(), [])
    assert.equal(first.harness.account.state.sends.length, 0)
    await first.close()

    const second = await mainTurnHarness(t, { ...options, reopen: first.saved })
    listenOptions(second.harness.account.state).onLive(true)
    await second.harness.runtime.wake()
    await settle(second.harness.runtime)
    assert.deepEqual(second.harness.account.state.sends.map(send => send.text), ['手机重连后收到的回复'])
    assert.equal(decided().length, 1)
    assert.deepEqual(second.harness.core.delivered, [], '对账无需再次唤醒会话')
    await second.close()

    const third = await mainTurnHarness(t, { ...options, reopen: first.saved })
    await third.harness.runtime.wake()
    await settle(third.harness.runtime)
    assert.deepEqual(third.harness.account.state.sends, [])
    assert.deepEqual(third.harness.core.delivered, [])
})

test('攒着的回复过时了不发：之后用户说过话', async (t) => {
    const time = { now: bjAt(1, 0, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '睡前说一句')
    // 用户说完过了 30 分钟，不算醒着：下面不是用户触发的轮才攒着。
    time.now = bjAt(1, 31, 0, 11)
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '夜里攒着的那句' }] })
    assert.equal(harness.account.state.sends.length, 0, '夜里攒着')
    time.now = bjAt(3, 0, 0, 11)
    await turn({ inputs: [{ rpcId: 'desktop-1', text: '已查看前面的测试结果' }], assistants: [{ text: '好的' }] })
    const told = harness.account.state.sends.map(send => send.text)
    assert.deepEqual(told, ['好的'], '用户说话那一轮照常立即回')
    time.now = bjAt(8, 10, 0, 11)
    await harness.runtime.wake?.()
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), told, '攒着的那句过时了，到点也不发')
    const rows = [...harness.tables.maps.main_turns.values()].filter(row => row.kind === 'turn')
    assert.ok(rows.every(row => row.state !== 'held'), '不留在攒着的状态')
    // 丢掉的要让会话知道：下一轮交给它一条提醒，写明是第几轮。
    const notes = [...harness.core.attached.values()].filter(item => item.key.startsWith('stale-held-'))
    assert.equal(notes.length, 1)
    assert.match(notes[0].text, /你 01:31 写的一段回复，开头是“夜里攒着的那句”，在休息时段里攒着，到点时已经过时.*没有发出去/, '写攒下的时刻和开头的话，会话认得出是哪段')
})

test('攒着的回复到点按核心作者判是否过时', async (t) => {
    const cached = { kind: 'user', speaker: { kind: 'user' } }
    for (const [name, source, expected] of [
        ['旧缓存', cached, ['夜里攒着的那句']],
        ['显式非本人', { ...cached, principal: { kind: 'external', name: 'dev' } }, ['夜里攒着的那句']],
        ['未加 stamp 的本人', { kind: 'user', principal: { kind: 'owner' } }, []],
    ]) {
        await t.test(name, async (t) => {
            const time = { now: bjAt(1, 0, 0, 11) }
            const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
            await fromQa('a-1', '睡前说一句')
            time.now = bjAt(1, 31, 0, 11)
            await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '夜里攒着的那句' }] })
            assert.equal(harness.account.state.sends.length, 0)
            time.now = bjAt(3, 0, 0, 11)
            harness.chat.append('user/message', { id: 'later', source: { ...source, rpcId: 'later' } })
            time.now = bjAt(8, 10, 0, 11)
            await settle(harness.runtime)
            assert.deepEqual(harness.account.state.sends.map(send => send.text), expected)
        })
    }
})

test('攒着的回复过时了不发：之后已经有话发到用户手上；没过时的到点照发', async (t) => {
    const time = { now: bjAt(1, 0, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '睡前说一句')
    // 用户说完过了 30 分钟，不算醒着：下面不是用户触发的轮才攒着。
    time.now = bjAt(1, 31, 0, 11)
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '第一句：已经被后面那句说过了' }] })
    await turn({ inputs: [{ rpcId: 'schedule-1', text: '到点了' }], assistants: [{ text: '提醒：开会' }], route: { onBehalfOfUser: true } })
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['提醒：开会'], '代用户的立即发')
    await turn({ inputs: [{ rpcId: 'external:D2' }], assistants: [{ text: '第二句：之后没人说过' }] })
    time.now = bjAt(8, 10, 0, 11)
    await harness.runtime.wake?.()
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['提醒：开会', '第二句：之后没人说过'])
})

test('攒着的回复：会话自己晚于攒下时刻的中途发送算过时；早于攒下的、外部调用方经端点发的不算', async (t) => {
    const time = { now: bjAt(1, 0, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '睡前说一句')
    // 攒下之前会话自己发的一句：不算。
    time.now = bjAt(1, 20, 0, 11)
    const own = { kind: 'session', sessionId: SESSION_ID, role: 'hub' }
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '先说一句在忙', by: own })).status, 'sent')
    time.now = bjAt(1, 31, 0, 11)
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '夜里攒着的那句' }] })
    // 外部调用方借渠道发的通知：和这一轮无关，不算。
    time.now = bjAt(2, 0, 0, 11)
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '示例通知：渠道要停一会儿', by: { kind: 'external', name: 'demo-caller' } })).status, 'sent')
    time.now = bjAt(8, 10, 0, 11)
    await harness.runtime.wake?.()
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['先说一句在忙', '示例通知：渠道要停一会儿', '夜里攒着的那句'], '到点照发')
})

test('攒着的回复到点发出：经历库记一条“到点发出”，写时刻、去向和发出几片；不重复记', async (t) => {
    const time = { now: bjAt(1, 0, 0, 11) }
    const entries = []
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time, pushed: entry => entries.push(entry) })
    await fromQa('a-1', '睡前说一句')
    time.now = bjAt(1, 31, 0, 11)
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '夜里攒着的那句' }] })
    assert.equal(entries.length, 0, '攒着的时候不记')
    time.now = bjAt(8, 10, 0, 11)
    await harness.runtime.wake?.()
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['夜里攒着的那句'])
    const held = entries.filter(entry => entry.kind === '到点发出')
    assert.equal(held.length, 1)
    assert.equal(held[0].role, 'system')
    assert.equal(held[0].thread, SESSION_ID)
    assert.match(held[0].id, /^held:session-main-1:/)
    assert.equal(held[0].text, '休息时段攒着的一段回复，开头是“夜里攒着的那句”，08:10 到点发到测试聊天：发出了 1 片。')
    await harness.runtime.wake?.()
    await settle(harness.runtime)
    assert.equal(entries.filter(entry => entry.kind === '到点发出').length, 1, '再对账不重复记')
    // 不是攒过的轮（白天直接发的）不记。
    await fromQa('a-2', '早')
    await turn({ inputs: [{ rpcId: 'external:D2' }], assistants: [{ text: '白天直接发的' }] })
    assert.equal(entries.filter(entry => entry.kind === '到点发出').length, 1)
})

test('攒着的回复：之后落了边界、从记录里枚举不到它了，到点照样发（不靠当前记录）', async (t) => {
    const time = { now: bjAt(1, 0, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '睡前说一句')
    // 用户说完过了 30 分钟，不算醒着：下面不是用户触发的轮才攒着。
    time.now = bjAt(1, 31, 0, 11)
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '夜里攒着的那句' }] })
    const [held] = [...harness.tables.maps.main_turns.values()].filter(row => row.kind === 'turn' && row.state === 'held')
    assert.ok(held.sourceSeqs.length > 0, '发送要用的存下来了')
    // 边界：这一轮的回复不在当前记录里了（日志还在），枚举不到它。
    const surface = harness.chat.state.surfaceEvents
    const reply = surface.findIndex(event => event.type === 'assistant/message' && JSON.stringify(event.data).includes('夜里攒着的那句'))
    assert.ok(reply >= 0)
    surface.splice(reply, 1)
    time.now = bjAt(8, 10, 0, 11)
    await harness.runtime.wake?.()
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['夜里攒着的那句'], '发出去了，没有因为对不上当前记录被拦下')
    assert.equal(outgoingRows(harness).at(-1).state, 'sent')
    assert.equal(outgoingRows(harness).at(-1).errorCode, null)
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, 1, '不重发')
})

test('引用：同一条重推不算冲突（引用那一行变了也一样）；太短的已发消息不按文字认', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const binding = [...harness.tables.maps.bindings.values()].map(row => row.record ?? row).find(row => row.platform === 'qq')
    const row = (text, id) => ({
        bindingId: binding.bindingId, sessionId: binding.sessionId, turn: 3, endSeq: 90, sourceSeqs: [88], inputRequestIds: ['req-x'], partIndex: 0, partCount: 1,
        text, anchorKey: 'galatea-channels/anchor-1', state: 'sent', receipt: { kind: 'platform-accepted', platformMessageId: id, clientId: null }, errorCode: null,
    })
    harness.tables.maps.outgoing.set('delivery-short', row('收到', 'short-1'))
    const options = listenOptions(harness.qq.state)
    const envelope = (id, quote) => ({ kind: 'private', platform: 'qq', accountId: binding.accountId, conversationId: binding.conversationId, senderId: binding.senderId, messageId: id, text: '嗯', quote })
    assert.equal((await options.onMessage(envelope('r1', { text: '收到：这是一段测试用的长文本' }), anchorOf('r1'))).status, 'persisted')
    await settle(harness.runtime)
    assert.equal(harness.ingressLog.admits.at(-1).message.text, '〔引用：收到：这是一段测试用的长文本〕\n嗯', '不把别人的话认成我们发的"收到"')
    // 重推：这时候投递记录里有了能对上的一条，引用那一行会不一样，但还是同一条消息。
    harness.tables.maps.outgoing.set('delivery-long', row('收到：这是一段测试用的长文本', 'long-1'))
    assert.equal((await options.onMessage(envelope('r1', { text: '收到：这是一段测试用的长文本' }), anchorOf('r1'))).status, 'duplicate')
    const [, stored] = incomingRows(harness).find(([, value]) => value.platformMessageId === 'r1')
    assert.notEqual(stored.state, 'conflict')
})

test('引用：按平台编号、ref_idx、文字认出是我们发的，只写开头和编号；对不上的写开头或"引用了一条消息"；原话还在', async (t) => {
    const LONG = '这是我们发出去的一段比较长的回复，开头四十个字以内会写进标记，后面的部分不进标记只在经历库里能查到。'
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const binding = [...harness.tables.maps.bindings.values()].map(row => row.record ?? row).find(row => row.platform === 'qq')
    const sent = {
        bindingId: binding.bindingId, sessionId: binding.sessionId, turn: 3, endSeq: 90, sourceSeqs: [88], inputRequestIds: ['req-x'], partIndex: 0, partCount: 1,
        text: LONG, anchorKey: 'galatea-channels/anchor-1', state: 'sent',
        receipt: { kind: 'platform-accepted', platformMessageId: 'sent-1', clientId: null, refIdx: 'REFIDX_1' }, errorCode: null,
    }
    harness.tables.maps.outgoing.set('delivery-quoted', sent)
    const options = listenOptions(harness.qq.state)
    const say = async (id, text, quote) => {
        await options.onMessage({ kind: 'private', platform: 'qq', accountId: binding.accountId, conversationId: binding.conversationId, senderId: binding.senderId, messageId: id, text, ...quote === undefined ? {} : { quote } }, anchorOf(id))
        await settle(harness.runtime)
        return harness.ingressLog.admits.at(-1).message.text
    }
    const id = `dsh:${binding.sessionId}:88`
    const line = `〔引用你发的：${LONG.slice(0, 40)}…，全文见 ${id}〕`
    assert.equal(await say('q1', '这个对', { platformMessageId: 'sent-1' }), `${line}\n这个对`, '微信给的编号')
    assert.equal(await say('q2', '这个也对', { refIdx: 'REFIDX_1' }), `${line}\n这个也对`, 'QQ 官方给的 ref_idx')
    assert.equal(await say('q3', '回复', { label: '助手 12:00', text: `  ${LONG}` }), `${line}\n回复`, '只有全文时按文字认')
    assert.ok(!(await say('q4', '不要全文', { text: LONG })).includes('只在经历库里能查到'), '不放全文')
    assert.equal(await say('q5', '别的', { label: '对方 12:10', text: '他自己以前说的一句话，发出去的记录里没有' }), '〔引用 对方 12:10：他自己以前说的一句话，发出去的记录里没有〕\n别的')
    assert.equal(await say('q6', '图', { refIdx: 'REFIDX_9', image: 'picture.png' }), '〔引用了一张图片（picture.png）〕\n图')
    assert.equal(await say('q7', '啥', { platformMessageId: 'unknown' }), '〔引用了一条消息〕\n啥')
    assert.equal(await say('q8', '没引用'), '没引用')
    const parsed = channelTableSchemas.outgoing.parse(sent)
    assert.equal(parsed.receipt.refIdx, 'REFIDX_1', '投递记录的结构收下 refIdx')
})

test('中枢第一次启用在夜里：启用前当夜早先结束的轮是历史，8 点也不补发；启用后攒着的照发', async (t) => {
    const chat = createChatSession()
    chat.addTurn({ inputs: [{ rpcId: 'external:early' }], assistants: [{ text: '一点钟的外部调用方回复' }] })
    chat.addTurn({ assistants: [{ text: '两点钟的后台一轮' }] })
    const time = { now: bjAt(3, 0, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time, reopen: { chat, seed: async ({ tables, credentials }) => {
        await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
    } } })
    const from = [...harness.tables.maps.main_turns.values()].find(row => row.kind === 'from')
    assert.equal(from.seq, chat.cursor(), '起点是第一次启用时会话的最后序号')
    await fromQa('a-1', '还没睡')
    await turn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '用户的话照常回' }] })
    await turn({ inputs: [{ rpcId: 'external:late' }], assistants: [{ text: '三点半的外部调用方回复' }] })
    time.now = bjAt(8, 0, 30, 11)
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['用户的话照常回', '三点半的外部调用方回复'])
})

test('中枢只有官方 QQ：回复因锚点过了窗口整批留待，对方再发消息、得到回答后换新锚补发一次，不再按普通片发第二遍', async (t) => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const { harness, turn } = await mainTurnHarness(t, { time, platforms: ['qq'] })
    const fromQQ = async (messageId, text) => {
        await fromOfficialQQ(harness, messageId, text)
        await settle(harness.runtime)
    }
    await fromQQ('q-1', '画三张')
    await turn({ inputs: [{ rpcId: 'req-q-1' }], assistants: [{ text: '开始处理' }] })
    time.now = bjAt(15, 51, 0, 11)
    await turn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '三张处理好了' }] })
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), ['开始处理'])
    assert.deepEqual(outgoingRows(harness).filter(row => row.deferred === true).map(row => [row.text, row.mainTurn]), [['三张处理好了', true]])
    await fromQQ('q-2', '好了吗')
    await turn({ inputs: [{ rpcId: 'req-q-2' }], assistants: [{ text: '好了' }] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => [send.text, send.anchor.messageId]),
        [['开始处理', 'q-1'], ['好了', 'q-2'], ['三张处理好了', 'q-2']], '补发一次，不再发第二遍')
    const decided = [...harness.tables.maps.main_turns.values()].filter(row => row.kind === 'turn')
    assert.deepEqual(decided.map(row => [row.state, row.inputRequestIds]), [['sending', ['req-q-1']]], '一轮一条决定，锚点仍是当初那条')
})

/* ------------------- 没有渠道输入的轮按核心记下的回复去向发 ------------------- */

/** 程序经核心放进会话的一条话（kind 不是 user、带 deliveryKey）。 */
const programInput = (key, text) => ({ rpcId: key, text, source: { kind: 'work', deliveryKey: key } })

test('空会话接群：程序开启的第一轮按出口去向发回群', async (t) => {
    const { harness, other } = await sessionsHarness(t, { runtime: { now: () => bjAt(14, 0, 0, 11) } })
    const result = await harness.runtime.bindGroup({ caller: SESSION_ID, group: '888', sessionId: OTHER_SESSION, sessionTitle: '示例书' })
    assert.equal(result.status, 'bound')
    const from = [...harness.tables.maps.main_turns.values()].find(row => row.kind === 'from' && row.sessionId === OTHER_SESSION)
    assert.equal(from?.seq, -1)

    other.addTurn({ inputs: [programInput('work-1', '在群里说一声')], assistants: [{ text: '初稿好了' }], route: { to: 'exit' } })
    await settle(harness.runtime)
    assert.deepEqual(sendsTo(harness, 'group:888'), [GROUP_NOTICES.bound('示例书')])

    await fromGroup(harness, 'g-1', '群里的第一条消息', { groupName: '闲聊', group: '888' })
    await settle(harness.runtime)
    assert.deepEqual(sendsTo(harness, 'group:888'), [GROUP_NOTICES.bound('示例书'), '初稿好了'])
})

test('中枢里没有渠道输入的轮按去向：休息时段里代用户的（定时提醒）立即发；{to:"none"} 的不发；没有去向记录的不发、报一次；别的留到时段结束', async (t) => {
    const time = { now: bjAt(0, 30, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time, fakeCore: { defaultRoute: null } })
    await fromQa('a-1', '睡前问一句')
    await turn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '用户的话照常立即回' }] })
    // 用户说完过了 30 分钟，不算醒着：下面不是用户触发的轮才攒着。
    time.now = bjAt(1, 1, 0, 11)
    await turn({ inputs: [{ rpcId: 'schedule-1', text: '提醒', source: { kind: 'schedule' } }], assistants: [{ text: '提醒：吃药' }], route: { onBehalfOfUser: true } })
    await turn({ inputs: [programInput('work-1', '持续工作的一轮')], assistants: [{ text: '不外发的一轮' }], route: { to: 'none' } })
    await turn({ inputs: [programInput('contact-1', '主动联系')], assistants: [{ text: '处理好了，明早看' }], route: { to: 'origin' } })
    await turn({ inputs: [programInput('old-1', '核心装上以前的')], assistants: [{ text: '没有去向记录' }] })
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['用户的话照常立即回', '提醒：吃药'], '代用户的立即发，其余不发或攒着')
    assert.deepEqual(harness.core.reports.map(item => item.kind), ['channels/no-turn-route'])

    time.now = bjAt(8, 0, 30, 11)
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(2).map(send => send.text), ['处理好了，明早看'], '时段结束只发攒着的那一轮')
    assert.equal(harness.core.reports.length, 1, '没有去向记录的轮只报一次')
})

test('接群会话里没有渠道输入的轮按去向：休息时段里代用户的立即发到群里，{to:"exit"} 的留到时段结束；别的会话开的不外发', async (t) => {
    const time = { now: bjAt(23, 0, 0, 11) }
    const { harness, project } = await groupHarness(t, { runtime: { now: () => time.now } })
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '接上了' }] })
    await settle(harness.runtime)
    time.now = bjAt(1, 0, 0, 12)
    const before = harness.account.state.sends.length
    project.addTurn({ inputs: [{ rpcId: 'schedule-1', text: '提醒', source: { kind: 'schedule' } }], assistants: [{ text: '提醒：交稿' }], route: { onBehalfOfUser: true } })
    project.addTurn({ inputs: [programInput('session-main-1', '在群里说一声')], assistants: [{ text: '初稿好了' }], route: { to: 'exit' } })
    project.addTurn({ inputs: [spokenBy('session-main-2', '你看看这个', { kind: 'session', sessionId: SESSION_ID })], assistants: [{ text: '看完了' }], route: { to: 'origin' } })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(before).map(send => [send.peerId, send.text]), [['group:777', '提醒：交稿']])
    time.now = bjAt(8, 0, 30, 12)
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(before).map(send => [send.peerId, send.text]), [['group:777', '提醒：交稿'], ['group:777', '初稿好了']], '别的会话开的那一轮始终不外发')
})

/** 带说话人的一条输入（核心把说话人写进 source.speaker）。 */
const spokenBy = (key, text, speaker, kind = 'work') => ({ rpcId: key, text, source: { kind, deliveryKey: key, speaker, speakerOrigin: 'host' } })

test('接群会话：用户在桌面上插话进别的会话开的轮，回复发群；team 面板里说的（自己声明回复不去出口）开的轮和插的话都不发群', async (t) => {
    const time = { now: bjAt(14, 0, 0, 11) }
    const { harness, project } = await groupHarness(t, { runtime: { now: () => time.now } })
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '接上了' }] })
    await settle(harness.runtime)
    const before = harness.account.state.sends.length
    const fromHub = spokenBy('main-1', '中枢转来的话', { kind: 'session', sessionId: SESSION_ID }, 'message-channels-session')
    const panel = (key, text) => ({ rpcId: key, text, source: { kind: 'user', rpcId: key, principal: { kind: 'owner' }, reply: { to: 'none' } } })
    project.addTurn({ inputs: [fromHub, { rpcId: 'desk-1', text: '桌面上插一句' }], assistants: [{ text: '回答桌面上那句' }], route: { to: 'origin' }, trigger: 'desktop-1-main-1' })
    project.addTurn({ inputs: [panel('team-panel:a', '面板里问一句')], assistants: [{ text: '面板里的回答' }], route: { to: 'none' } })
    project.addTurn({ inputs: [spokenBy('main-2', '又转来一句', { kind: 'session', sessionId: SESSION_ID }, 'message-channels-session'), panel('team-panel:b', '面板里插一句')], assistants: [{ text: '面板插话的回答' }], route: { to: 'origin' }, trigger: 'desktop-3-main-2' })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(before).map(send => send.text), ['回答桌面上那句'])
})

test('接群会话：用户那一轮出错没回完，接着一轮是别的会话开的，回复照开头说的留在会话里，不进群', async (t) => {
    const time = { now: bjAt(14, 0, 0, 11) }
    const { harness, project } = await groupHarness(t, { runtime: { now: () => time.now } })
    await fromGroup(harness, 'g-1', '帮我看看这个')
    await settle(harness.runtime)
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '看到一半' }], endKind: 'error' })
    await settle(harness.runtime)
    const before = harness.account.state.sends.length
    project.addTurn({ inputs: [spokenBy('main-9', '中枢转来的话', { kind: 'session', sessionId: SESSION_ID }, 'message-channels-session')], assistants: [{ text: '内部讨论' }], route: { to: 'origin' } })
    project.addTurn({ inputs: [spokenBy('work-9', '持续工作的一轮', { kind: 'program', plugin: 'demo-work' })], assistants: [{ text: '接着回用户' }], route: { to: 'origin' } })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(before).map(send => send.text), ['接着回用户'], '别的会话开的不发；程序开的照发')
})

test('接群会话：群解绑后又绑回来，没接着群那段时间结束的轮不补发进群', async (t) => {
    const { harness, project } = await sessionsHarness(t)
    await fromGroup(harness, 'g-1', '先说一句')
    harness.advance(30_000)
    await settle(harness.runtime)
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '收到' }] })
    await settle(harness.runtime)
    assert.equal((await harness.runtime.bindGroup({ caller: SESSION_ID, group: '777', sessionId: OTHER_SESSION, sessionTitle: '示例书·项目会话' })).status, 'rebound')
    await settle(harness.runtime)
    project.addTurn({ inputs: [spokenBy('work-1', '没接群时的一轮', { kind: 'program', plugin: 'demo-work' })], assistants: [{ text: '没接群时写的' }], route: { to: 'origin' } })
    await settle(harness.runtime)
    assert.equal((await harness.runtime.bindGroup({ caller: SESSION_ID, group: '777', sessionId: PROJECT_SESSION, sessionTitle: '远航·项目会话' })).status, 'rebound')
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.ok(!sendsTo(harness, 'group:777').includes('没接群时写的'), '绑回来以后不补发')
    project.addTurn({ inputs: [spokenBy('work-2', '绑回来以后的一轮', { kind: 'program', plugin: 'demo-work' })], assistants: [{ text: '绑回来以后写的' }], route: { to: 'origin' } })
    await settle(harness.runtime)
    assert.equal(sendsTo(harness, 'group:777').at(-1), '绑回来以后写的', '之后的照常发')
})

test('接群会话回原处的轮按谁开的：用户在桌面上说的立即发群；程序开的发群、休息时段攒着；整条 [不发] 的不发；外部调用方开的不发', async (t) => {
    const time = { now: bjAt(23, 0, 0, 11) }
    const { harness, project } = await groupHarness(t, { runtime: { now: () => time.now } })
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    project.addTurn({ inputs: [{ rpcId: 'req-g-1' }], assistants: [{ text: '接上了' }] })
    await settle(harness.runtime)
    time.now = bjAt(1, 0, 0, 12)
    const before = harness.account.state.sends.length
    project.addTurn({ inputs: [spokenBy('desk-1', '桌面上问一句', { kind: 'user' }, 'user')], assistants: [{ text: '桌面上的回答' }], route: { to: 'origin' } })
    project.addTurn({ inputs: [spokenBy('delegate-1', '派活做完了', { kind: 'program', plugin: 'demo-delegate' }, 'galatea-delegate')], assistants: [{ text: '样图三张好了' }], route: { to: 'origin' } })
    project.addTurn({ inputs: [spokenBy('work-2', '持续工作的一轮', { kind: 'program', plugin: 'demo-work' })], reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }], route: { to: 'origin' } })
    project.addTurn({ inputs: [spokenBy('external-1', '外面来的话', { kind: 'external', name: 'demo-cli' }, 'external-say')], assistants: [{ text: '回外部调用方' }], route: { to: 'origin' } })
    const delegated = { rpcId: 'agent-1', source: { kind: 'agent-message', senderSessionId: SESSION_ID, speaker: { kind: 'user' } } }
    project.addTurn({ inputs: [delegated], assistants: [{ text: '回父会话' }], route: { to: 'origin' } })
    project.addTurn({ inputs: [spokenBy('party-1', '群友说的话', { kind: 'party', exit: 'chat', name: '群友' }, 'user')], assistants: [{ text: '回群友' }], route: { to: 'origin' } })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(before).map(send => [send.peerId, send.text]), [['group:777', '桌面上的回答']], '用户本人开的立即发')
    time.now = bjAt(8, 0, 30, 12)
    await settle(harness.runtime)
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(before).map(send => send.text), ['桌面上的回答', '样图三张好了', '回群友'], '程序和群友开的到点发；[不发]、外部调用方和父会话开的始终不发')
    assert.ok(!harness.core.reports.some(item => /undelivered|no-turn-route/.test(item.kind)), '不发不算没送到，也不报')
})

async function teamQQHarness(t, saved = {}, project = createChatSession(PROJECT_SESSION)) {
    const harness = await createHarness({
        account: true,
        accountId: 'qq-account',
        extraChats: [project],
        admit: async (message, binding) => {
            const requestId = computeRequestId(binding, message.messageId, message.relayed)
            const original = project.appendSpliced(`native-${message.messageId}`, requestId, message.text)
            return { status: 'accepted', sessionId: binding.sessionId, requestId, messageId: original.id, seq: original.seq }
        },
        ...saved,
        runtime: {
            resolveGroup: voyageResolver,
            teamGroupTarget: id => id === PROJECT_SESSION ? '777' : null,
            ...saved.runtime,
        },
        seed: saved.tables ? undefined : async ({ tables, credentials }) => {
            await seedBinding(tables, credentials, { platform: 'qq-account', accountId: 'account-qa', senderId: 'owner-qa' })
            await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
        },
    })
    t.after(() => harness.runtime.close())
    await settle(harness.runtime)
    const receive = (messageId, text, fields = {}) => listenOptions(harness.account.state).onMessage({
        kind: 'group', platform: 'qq-account', accountId: 'account-qa', conversationId: 'group:777',
        senderId: 'owner-qa', groupName: '项目-远航', messageId, text, ...fields,
    }, { messageId, groupId: '777' })
    return { harness, project, receive }
}

test('QQ 小号群绑定回复逐张发送原图并附编号说明', async (t) => {
    const { pictures: [first, second], compositeDir } = await outboundPictures(t, 2)
    const { harness, project, receive } = await teamQQHarness(t, { runtime: { compositeDir } })
    await receive('g-images', '发到群里看看')
    await settle(harness.runtime)
    const [{ binding, message }] = harness.ingressLog.admits
    const requestId = computeRequestId(binding, message.messageId, message.relayed)
    const text = `群里的两张图。![初稿](${first})\n![定稿](${second})`
    project.addTurn({ inputs: [{ rpcId: requestId }], assistants: [{ text }] })
    await settle(harness.runtime)

    const sends = harness.account.state.sends
    assert.ok(sends.every(send => send.peerId === 'group:777'))
    assert.deepEqual(sends.map(send => send.image?.path ?? send.text), ['群里的两张图。', '图 1/2：初稿', first, '图 2/2：定稿', second])
    await assert.rejects(readdir(compositeDir), { code: 'ENOENT' })
})

test('团队 QQ 群改绑普通会话后，新消息与图片走新会话，回复发回群', async t => {
    const project = createChatSession(PROJECT_SESSION)
    const other = createChatSession(OTHER_SESSION)
    const teamMessages = []
    const { harness, receive } = await teamQQHarness(t, {
        extraChats: [project, other],
        admit: async (message, binding) => {
            const requestId = computeRequestId(binding, message.messageId, message.relayed)
            const original = other.appendSpliced(`native-${message.messageId}`, requestId, message.text)
            return { status: 'accepted', sessionId: binding.sessionId, requestId, messageId: original.id, seq: original.seq }
        },
        runtime: {
            teamGroupInbound: groupId => groupId === '777',
            admitTeamGroupMessage: async message => {
                teamMessages.push(message.platformMessageId)
                return { status: 'accepted' }
            },
        },
    }, project)
    await receive('before-rebind', '改绑前给团队')
    await settle(harness.runtime)
    assert.deepEqual(teamMessages, ['before-rebind'])
    assert.equal(harness.ingressLog.admits.length, 0)

    harness.account.state.groupList = [{ groupId: '777', name: '项目-远航' }]
    const moved = await harness.runtime.bindGroup({ caller: SESSION_ID, group: '777', sessionId: OTHER_SESSION })
    assert.equal(moved.status, 'rebound', moved.reason)
    const images = [PNG]
    await receive('after-rebind', '改绑后给新会话', { originalText: '  改绑后给新会话  ', images })
    await settle(harness.runtime)
    assert.deepEqual(teamMessages, ['before-rebind'])
    assert.equal(harness.ingressLog.admits.length, 1)
    const [{ binding, message }] = harness.ingressLog.admits
    assert.equal(binding.sessionId, OTHER_SESSION)
    assert.equal(message.text, '改绑后给新会话')
    assert.deepEqual(message.images, images)

    assert.equal(harness.runtime.teamGroupInbound(PROJECT_SESSION), false)
    other.addTurn({ inputs: [spokenBy('new-desk', '桌面发问', { kind: 'user' }, 'user')], assistants: [{ text: '新会话的回复' }], route: { to: 'origin' } })
    await settle(harness.runtime)
    assert.equal(sendsTo(harness, 'group:777').at(-1), '新会话的回复')
})

test('团队 QQ 群纯表情正常准入，后续带引用的消息保留引用行', async t => {
    const calls = []
    const { harness, receive } = await teamQQHarness(t, { runtime: {
        teamGroupInbound: groupId => groupId === '777',
        admitTeamGroupMessage: async ({ text, images }) => {
            calls.push({ text, images })
            return { status: text === '' ? 'blocked' : 'accepted' }
        },
    } })
    assert.equal((await receive('emoji-only', '[表情]', { originalText: '' })).status, RECEIVE.PERSISTED)
    await settle(harness.runtime)
    assert.equal((await receive('quoted', '回复', { originalText: '  回复  ', quote: { text: '上一条消息' } })).status, RECEIVE.PERSISTED)
    await settle(harness.runtime)

    assert.deepEqual(calls, [
        { text: '[表情]', images: [] },
        { text: '〔引用：上一条消息〕\n  回复  ', images: [] },
    ])
    assert.deepEqual(incomingRows(harness).map(([, row]) => row.state), ['forwarded', 'forwarded'])
    assert.equal(harness.ingressLog.admits.length, 0)
})

test('团队群入站合并 QQ 原件和图片，失败后按同一身份重试，确认后清除原件', async t => {
    const time = { now: bjAt(12, 0, 0, 11) }
    const firstReceivedAt = time.now
    const spokeAt = firstReceivedAt - 1000
    const calls = []
    let outcome = 'blocked'
    const { harness, receive } = await teamQQHarness(t, { runtime: {
        now: () => time.now,
        mergeTextMs: 1000,
        mergeImageMs: 1000,
        teamGroupInbound: groupId => groupId === '777',
        admitTeamGroupMessage: async message => {
            calls.push(message)
            if (outcome === 'throws') throw new Error('团队入口暂时不可用')
            return { status: outcome }
        },
    } })
    const groupId = '777'
    const images = [{ mediaType: 'image/png', data: 'AAAA' }]
    assert.equal(harness.runtime.teamGroupInbound(PROJECT_SESSION), false)
    const firstMessage = { time: spokeAt, originalText: '  第一句  ' }
    assert.equal((await receive('team-1', '第一句', firstMessage)).status, RECEIVE.PERSISTED)
    assert.equal(harness.runtime.teamGroupInbound(PROJECT_SESSION), true)
    assert.equal(harness.runtime.teamGroupInbound(OTHER_SESSION), false)
    time.now += 10
    assert.equal((await receive('team-2', '第二句')).status, RECEIVE.PERSISTED)
    time.now += 10
    assert.equal((await receive('team-3', '', { images })).status, RECEIVE.PERSISTED)
    await settle(harness.runtime)
    assert.equal(calls.length, 0, '合并的安静期尚未结束')

    time.now += 1000
    await settle(harness.runtime)
    const expected = {
        groupId,
        bindingId: harness.tables.maps.bindings.get('qq-account-group-777').bindingId,
        platformMessageId: 'team-1',
        text: '  第一句  \n第二句',
        images,
        spokeAt,
        receivedAt: firstReceivedAt,
    }
    assert.deepEqual(calls.at(-1), expected)
    const originals = () => incomingRows(harness).map(([, row]) => row)
    assert.deepEqual(originals().map(row => [row.state, row.text]), [['queued', '  第一句  '], ['queued', '第二句'], ['queued', '']])
    assert.deepEqual(originals()[2].images, images)

    time.now = firstReceivedAt + 5 * 60_000
    const retried = { ...expected, receivedAt: time.now }
    outcome = 'throws'
    const attempts = calls.length
    await settle(harness.runtime)
    assert.ok(calls.length > attempts)
    assert.ok(originals().every(row => row.state === 'queued'))

    outcome = 'accepted'
    await settle(harness.runtime)
    assert.deepEqual(originals().map(row => [row.state, row.text, row.images]), [
        ['forwarded', null, undefined], ['forwarded', null, undefined], ['forwarded', null, null],
    ])
    assert.ok(originals().every(row => [row.requestId, row.nativeMessageId, row.nativeSeq].every(value => value === null)))
    assert.equal(originals()[0].groupOriginalText, undefined)
    const acceptedAttempts = calls.length
    assert.ok(acceptedAttempts > attempts)
    assert.equal((await receive('team-1', '第一句')).status, RECEIVE.DUPLICATE)
    await settle(harness.runtime)
    assert.equal(calls.length, acceptedAttempts)
    for (const call of calls.slice(0, attempts)) assert.deepEqual(call, expected)
    for (const call of calls.slice(attempts)) assert.deepEqual(call, retried)
    assert.equal(harness.ingressLog.admits.length, 0)
    assert.ok(!harness.ingressLog.created.some(({ binding }) => binding.sessionId === PROJECT_SESSION))
    assert.equal(outgoingRows(harness).length, 0)
})

test('团队群入站重试单条原件时，后来到的消息保留自己的身份及正文', async t => {
    const time = { now: bjAt(12, 0, 0, 11) }
    const accepted = new Map()
    let failAfterAccept = true
    const { harness, receive } = await teamQQHarness(t, { runtime: {
        now: () => time.now,
        mergeTextMs: 1000,
        teamGroupInbound: groupId => groupId === '777',
        admitTeamGroupMessage: async ({ platformMessageId, text }) => {
            if (!accepted.has(platformMessageId)) accepted.set(platformMessageId, text)
            if (failAfterAccept) throw new Error('账本已收件，回执丢失')
            return { status: 'accepted' }
        },
    } })
    await receive('first', '第一句')
    time.now += 1000
    await settle(harness.runtime)
    assert.deepEqual([...accepted], [['first', '第一句']])
    assert.equal(incomingRows(harness)[0][1].state, 'queued')

    await receive('second', '后来的一句')
    time.now += 1000
    failAfterAccept = false
    await settle(harness.runtime)
    assert.deepEqual([...accepted], [['first', '第一句'], ['second', '后来的一句']])
    assert.ok(incomingRows(harness).every(([, row]) => row.state === 'forwarded'))
})

test('团队群入站启用时普通回合回复由团队发送，关闭时按原渠道收发', async t => {
    let enabled = true
    const { harness, project, receive } = await teamQQHarness(t, { runtime: {
        teamGroupInbound: groupId => enabled && groupId === '777',
        admitTeamGroupMessage: async () => ({ status: 'accepted' }),
    } })
    await receive('g-team-enabled', '先接群')
    await settle(harness.runtime)
    project.addTurn({ inputs: [spokenBy('team-desk', '桌面发问', { kind: 'user' }, 'user')], assistants: [{ text: '团队会话的桌面回复' }], route: { to: 'origin' } })
    project.addTurn({ inputs: [{ rpcId: 'team-program' }], assistants: [{ text: '代用户回复' }], route: { to: 'exit', onBehalfOfUser: true } })
    await settle(harness.runtime)
    assert.deepEqual(sendsTo(harness, 'group:777'), [])

    enabled = false
    await receive('g-team-disabled', '原渠道输入')
    await settle(harness.runtime)
    assert.deepEqual(harness.ingressLog.admits.map(({ message }) => message.text), ['原渠道输入'])
    project.addTurn({ inputs: [spokenBy('legacy-desk', '桌面再问', { kind: 'user' }, 'user')], assistants: [{ text: '按原渠道回复' }], route: { to: 'origin' } })
    await settle(harness.runtime)
    assert.deepEqual(sendsTo(harness, 'group:777'), ['按原渠道回复'])
})

test('程序群发等待小号的最终回执，从观察到的目标发给机器人群，重启后继续未发送的片', async t => {
    const { harness, project, receive } = await teamQQHarness(t)
    await receive('g-bind', '先接群')
    await settle(harness.runtime)
    const botGroup = 'development-fake-group'
    const botTarget = { platform: 'qq', groupOpenid: botGroup }
    const accountTarget = { platform: 'qq-account', groupId: '777', sessionId: PROJECT_SESSION }
    const send = (runtime, target, deliveryKey, text, fallback) => runtime.sendProgramGroup({ target, text, deliveryKey, fallback })
    assert.equal((await send(harness.runtime, botTarget, 'before-observation', '还未观察')).status, 'failed')
    await listenOptions(harness.qq.state).onGroupObserved({ platform: 'qq', accountId: 'account-qq', groupOpenid: botGroup })
    assert.equal(harness.ingressLog.admits.length, 1)

    const receipt = deferred()
    const ordinaryReceipt = harness.account.state.sendImpl
    harness.account.state.sendImpl = () => receipt.promise
    let final = null
    const sending = send(harness.runtime, accountTarget, 'from-program', '发给小号群').then(result => { final = result })
    await waitFor(() => harness.account.state.sends.length === 1, '小号开始发群')
    assert.equal(final, null)
    receipt.resolve(await ordinaryReceipt())
    await sending
    assert.equal(final.status, 'sent')

    const text = `第一片原文\n${'@programmer'.repeat(120)}`
    const initialReceipt = harness.qq.state.sendImpl
    harness.qq.state.sendImpl = async () => {
        if (harness.qq.state.sends.length === 2) throw Object.assign(new Error('平台拒收'), { definitelyRejected: true })
        return initialReceipt()
    }
    assert.equal((await send(harness.runtime, botTarget, 'split', text)).status, 'failed')
    const botFirst = harness.qq.state.sends[0].text
    await harness.runtime.close()
    const { harness: restored } = await teamQQHarness(t, { tables: harness.tables, credentials: harness.credentials }, project)
    assert.equal((await send(restored.runtime, botTarget, 'split', text)).status, 'failed')
    assert.equal((await send(restored.runtime, accountTarget, 'split', text, true)).status, 'sent')
    assert.equal((await send(restored.runtime, accountTarget, 'from-program', '发给小号群')).status, 'sent')
    assert.equal(restored.qq.state.sends.length, 0)
    assert.equal(botFirst + restored.account.state.sends.map(request => request.text).join(''), text)
    assert.equal((await send(restored.runtime, botTarget, 'after-restart', '机器人主动群发')).status, 'sent')
    assert.equal(restored.qq.state.sends[0].groupOpenid, botGroup)
})

test('官方 QQ 机器人群事件记录观测日志（含事件名、有无 group_openid、是否落库，不含正文与凭据）', async t => {
    const logs = []
    const { harness } = await teamQQHarness(t, { runtime: { log: line => logs.push(line) } })
    const opts = listenOptions(harness.qq.state)
    const groupOpenid = 'SECRET-GROUP-OPENID-DEMO'

    await opts.onGroupObserved({ platform: 'qq', accountId: 'account-qq', groupOpenid, eventType: 'GROUP_MESSAGE_CREATE' })
    await opts.onGroupObserved({ platform: 'qq', accountId: 'account-qq', groupOpenid, eventType: 'GROUP_AT_MESSAGE_CREATE' })
    opts.onGroupEvent({ platform: 'qq', accountId: 'account-qq', eventType: 'GROUP_AT_MESSAGE_CREATE', hasGroupOpenid: false, persisted: false, reason: 'missing-group-openid' })

    assert.deepEqual(harness.runtime.observedBotGroups(), [groupOpenid])
    assert.equal(logs.length, 3)
    assert.match(logs[0], /event=GROUP_MESSAGE_CREATE hasGroupOpenid=true persisted=true outcome=saved/)
    assert.match(logs[1], /event=GROUP_AT_MESSAGE_CREATE hasGroupOpenid=true persisted=true outcome=already-recorded/)
    assert.match(logs[2], /event=GROUP_AT_MESSAGE_CREATE hasGroupOpenid=false persisted=false outcome=missing-group-openid/)
    for (const line of logs) {
        assert.ok(!line.includes(groupOpenid), '观测日志不写 group_openid 原值')
        assert.ok(!line.includes('account-qq'), '观测日志不写账号凭据')
    }
})

test('机器人已登记群目标但监听未就绪时，群消息改走小号并继续发送', async t => {
    const { harness, receive } = await teamQQHarness(t)
    await receive('bind-offline', '先接群')
    await settle(harness.runtime)
    const groupOpenid = 'development-fake-group'
    await listenOptions(harness.qq.state).onGroupObserved({ platform: 'qq', accountId: 'account-qq', groupOpenid })
    harness.qq.state.listenDown = true
    harness.qq.state.drop()
    await waitFor(() => !channel(harness, 'qq').connected, '机器人断开')

    const target = { platform: 'qq-account', groupId: '777', sessionId: PROJECT_SESSION }
    const text = '【程序】机器人断开时的消息'
    const delivery = { deliveryKey: 'bot-disconnected', text }
    const first = await harness.runtime.sendProgramGroup({ ...delivery, target: { platform: 'qq', groupOpenid } })
    assert.equal(first.status, 'failed')
    await harness.runtime.sendProgramGroup({ ...delivery, target, fallback: true })
    await harness.runtime.sendProgramGroup({ target, deliveryKey: 'after-disconnection', text: '【制作人】后续消息' })
    assert.deepEqual(harness.qq.state.sends, [])
    assert.deepEqual(harness.account.state.sends.map(send => send.text), [text, '【制作人】后续消息'])
})

test('机器人和小号的监听均未就绪时，小号等就绪后再发送同一条群消息', async t => {
    const { harness, receive } = await teamQQHarness(t)
    await receive('bind-both-offline', '先接群')
    await settle(harness.runtime)
    const groupOpenid = 'development-fake-group'
    await listenOptions(harness.qq.state).onGroupObserved({ platform: 'qq', accountId: 'account-qq', groupOpenid })
    for (const platform of [harness.qq, harness.account]) {
        platform.state.listenDown = true
        platform.state.drop()
    }
    await waitFor(() => !channel(harness, 'qq').connected && !channel(harness, 'qq-account').connected, '两路监听断开')

    const delivery = { deliveryKey: 'both-disconnected', text: '【程序】等小号恢复的消息' }
    const bot = { ...delivery, target: { platform: 'qq', groupOpenid } }
    const account = { ...delivery, target: { platform: 'qq-account', groupId: '777', sessionId: PROJECT_SESSION }, fallback: true }
    assert.equal((await harness.runtime.sendProgramGroup(bot)).status, 'failed')
    assert.equal((await harness.runtime.sendProgramGroup(account)).status, 'unavailable')
    assert.deepEqual(sendsTo(harness, 'group:777'), [])

    harness.account.state.listenDown = false
    await harness.runtime.reconnect('qq-account')
    await waitFor(() => channel(harness, 'qq-account').connected, '小号监听恢复')
    assert.equal((await harness.runtime.sendProgramGroup(account)).status, 'sent')
    assert.deepEqual(sendsTo(harness, 'group:777'), [delivery.text])
    assert.deepEqual(harness.qq.state.sends, [])
})

test('长群消息重启补发时只重试不明片，再发送未发的尾片', async t => {
    const { harness, project, receive } = await teamQQHarness(t)
    await receive('bind-retry', '先接群')
    await settle(harness.runtime)
    const target = { platform: 'qq-account', groupId: '777', sessionId: PROJECT_SESSION }
    const text = '甲'.repeat(1000) + '乙'.repeat(1000) + '末片'
    const delivery = { target, deliveryKey: 'split-uncertain', text }
    const accept = harness.account.state.sendImpl
    harness.account.state.sendImpl = async request => {
        if (request.text.startsWith('乙')) throw new Error('发送结果不明')
        return accept(request)
    }
    assert.equal((await harness.runtime.sendProgramGroup(delivery)).status, 'unknown')
    const [first, uncertain] = harness.account.state.sends.map(send => send.text)
    assert.equal(harness.account.state.sends.length, 2)
    await harness.runtime.close()

    const { harness: restored } = await teamQQHarness(t, { tables: harness.tables, credentials: harness.credentials }, project)
    assert.equal((await restored.runtime.sendProgramGroup({ ...delivery, retry: true })).status, 'sent')
    assert.equal((await restored.runtime.sendProgramGroup({ ...delivery, retry: true })).status, 'sent')
    const resent = restored.account.state.sends.map(send => send.text)
    assert.deepEqual(resent, [uncertain, '末片'])
    assert.equal(first + resent.join(''), text)
})

test('用户引用同步卡片时，制作人收到原 QQ 引文且没有经历链接', async t => {
    const { harness, receive } = await teamQQHarness(t)
    await receive('bind-quote', '先接群')
    await settle(harness.runtime)
    const text = '【制作人】待拍板卡片的 QQ 引文保留原样\n  第二行有空格，第三行继续说明这个待拍板的问题和选项。'
    const receiptId = 'qq-synced-card'
    harness.account.state.sendImpl = async () => ({ kind: 'platform-accepted', platformMessageId: receiptId })
    const sent = await harness.runtime.sendProgramGroup({
        target: { platform: 'qq-account', groupId: '777', sessionId: PROJECT_SESSION }, deliveryKey: 'quoted-decision', text,
    })
    assert.equal(sent.status, 'sent')
    await receive('quote-synced-card', '我选 A', { quote: { platformMessageId: receiptId, label: 'QQ 小号', text } })
    await settle(harness.runtime)
    const admitted = harness.ingressLog.admits.at(-1)
    assert.ok(admitted.message.text.includes(text))
    assert.match(admitted.message.text, /QQ 小号[\s\S]*我选 A/)
    assert.doesNotMatch(admitted.message.text, /dsh:/)
})

test('接群的 team 会话只发用户开启、插话和接着回答用户的轮', async t => {
    const { harness, project, receive } = await teamQQHarness(t)
    await receive('g-turn', '先接群')
    await settle(harness.runtime)
    const turn = (key, inputs, text, route, trigger) => project.addTurn({
        inputs: [spokenBy(key, '程序叫醒', { kind: 'program', plugin: 'mind-framework-work' }), ...inputs],
        assistants: [{ text }], route, trigger,
    })
    turn('wake', [], '程序回复', { to: 'origin' })
    turn('nudge', [], '程序指定群的回复', { to: 'exit' })
    project.addTurn({ inputs: [programInput('unmarked', '没标作者的输入')], assistants: [{ text: '认不出是谁开的轮的回复' }], route: { to: 'exit' } })
    project.addTurn({ inputs: [spokenBy('peer', '别的会话转来', { kind: 'session', sessionId: 'peer-session' })], assistants: [{ text: '别的会话开的轮的回复' }], route: { to: 'exit' } })
    project.addTurn({ inputs: [{ rpcId: 'desktop', text: '桌面上开一轮' }], assistants: [{ text: '回桌面发言' }], route: { to: 'origin' } })
    turn('steer', [{ rpcId: 'user-steer', text: '用户桌面插话' }], '回插话', { to: 'none' }, 'desktop-3-steer')
    project.addTurn({ inputs: [{ rpcId: 'retry-user', text: '另一条桌面发言' }], endKind: 'error', route: { to: 'origin' } })
    turn('retry', [], '接着回用户', { to: 'origin' })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['回桌面发言', '回插话', '接着回用户'])
})

test('只从制作人本轮领走的绑定群输入取单条原文，合并和引用说明不会进入原话', async t => {
    const { harness, project, receive } = await teamQQHarness(t, { runtime: { mergeTextMs: 1000 } })
    const raw = '  选 A  \n'
    await assert.rejects(receive('other-author', '假冒', { senderId: 'not-owner' }))
    await receive('first', raw, { quote: { text: '待拍板第 1 版' } })
    await receive('second', '还有一句')
    harness.advance(1000)
    await settle(harness.runtime)
    const [admitted] = harness.ingressLog.admits
    assert.match(admitted.message.text, /待拍板第 1 版[\s\S]*选 A[\s\S]*还有一句/)
    const requestId = computeRequestId(admitted.binding, admitted.message.messageId, false)
    const input = () => harness.runtime.groupDecisionInput({ sessionId: PROJECT_SESSION, groupId: '777', quote: raw })
    assert.equal(await input(), null, '入箱后尚未领走')
    project.append('turn/start', { turn: 0 })
    project.append('user/message', { id: project.spliceOf(requestId).id, source: stampedSource(requestId) })
    assert.equal((await input()).quote, raw)
    assert.equal(await harness.runtime.groupDecisionInput({ sessionId: PROJECT_SESSION, groupId: '888', quote: raw }), null)
    assert.equal(await harness.runtime.groupDecisionInput({ sessionId: SESSION_ID, groupId: '777', quote: raw }), null)
    assert.equal(await harness.runtime.groupDecisionInput({ sessionId: PROJECT_SESSION, groupId: '777', quote: '假冒' }), null)
    project.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
    assert.equal(await input(), null)
})

test('QQ 群消息时间快两秒时，制作人仍按用户看到的版次代录', async t => {
    const { harness: createTeamHarness, ROSTER } = await import('../../team/test/team-harness.mjs')
    let now = Date.parse('2026-11-24T06:00:00Z')
    const groupId = '777'
    const { harness, project, receive } = await teamQQHarness(t, { runtime: { now: () => now } })
    await receive('bind-decision', '先接群')
    await settle(harness.runtime)

    const team = createTeamHarness({
        sessions: { [PROJECT_SESSION]: { team: 'demo', member: 'prod' } },
        groups: [PROJECT_SESSION], install: false,
        config: { groupSync: { demo: { bindingTarget: groupId, groupOpenid: 'development-fake-group' } } },
    })
    team.ctx.get = key => key === 'assistantChannels' ? harness.runtime : undefined
    team.mount()
    t.after(() => team.dispose())
    await team.call('team_roster_set', { team: 'demo', members: ROSTER })
    team.as(PROJECT_SESSION)
    const proposal = {
        question: '走北门吗？', why: '出发前确定路线',
        options: [{ id: 'A', title: '走北门', consequence: '路程更短', cost: '要过桥' }],
    }
    const waitForRevision = async revision => {
        await waitFor(() => sendsTo(harness, `group:${groupId}`).some(text => text.includes(`第 ${revision} 版`)), `待拍板第 ${revision} 版进群`)
        await settle(harness.runtime)
    }
    const card = await team.call('team_board_create', { block: 'decide', title: '出发路线', proposal })
    await waitForRevision(card.revision)

    now += 1000
    const quote = '选 A。'
    await receive('choose-route', quote, { time: now + 2000 })
    await settle(harness.runtime)
    const { binding, message } = harness.ingressLog.admits.at(-1)
    const requestId = computeRequestId(binding, message.messageId, false)
    project.append('turn/start', { turn: 0 })
    project.append('user/message', { id: project.spliceOf(requestId).id, source: stampedSource(requestId) })

    // 回复之后、QQ 时间之前，群里先改提案再发回原提案。
    now += 1000
    const changed = await team.call('team_board_update', { id: card.id, revision: card.revision, proposal: { ...proposal, question: '改走南门吗？' } })
    await waitForRevision(changed.revision)
    const restored = await team.call('team_board_update', { id: card.id, revision: changed.revision, proposal })
    await waitForRevision(restored.revision)

    const recorded = await team.call('team_decide_record', { id: card.id, expectedRevision: card.revision, kind: 'choose', choice: 'A', quote })
    assert.equal(recorded.item.status, 'done')
    assert.equal(recorded.approval.revision, card.revision)
})

test('没有渠道输入的轮，结果是"不发"但交了文件的：只发文件、不发那句不发标记；整条 [不发] 又没有文件的，什么都不发', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'channel-silent-files-'))
    const file = join(dir, '第三章.md')
    await writeFile(file, '# 第三章\n')
    const time = { now: bjAt(14, 0, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '先说一句')
    await turn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '好' }] })
    const before = harness.account.state.sends.length
    await turn({ inputs: [programInput('work-1', '持续工作的一轮')], reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }], presented: [file] })
    const sent = harness.account.state.sends.slice(before)
    assert.equal(sent.length, 1, '只发了文件')
    assert.equal(sent[0].file?.name, '第三章.md')
    assert.equal(Buffer.from(sent[0].file.bytes).toString('utf8'), '# 第三章\n')
    assert.ok(!sent.some(send => typeof send.text === 'string' && send.text.includes('不发')), '不发标记没有发出去')
    await turn({ inputs: [programInput('work-2', '又一轮')], reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }] })
    assert.equal(harness.account.state.sends.length, before + 1, '整条不发、没有文件的什么都不发')
})

test('中途发送记进经历库（来源 channel-pushes）：一次发送一条，几片合成一条；没发出去的注明；外部调用方写明名字；渠道自己的说明记成渠道提醒', async (t) => {
    const entries = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, pushed: entry => { entries.push(entry) } },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-1', text: '读完告诉我' },
        anchorOf('m-1'),
    )
    await settle(harness.runtime)
    await harness.runtime.push({ sessionId: SESSION_ID, text: '好，开始读。', by: { kind: 'session', sessionId: SESSION_ID, role: 'hub' } })
    await flush()
    assert.equal(entries.length, 1)
    const [first] = entries
    assert.match(first.id, new RegExp(`^push:${SESSION_ID}:[^:]+:\\d+$`))
    assert.deepEqual([first.thread, first.tie, first.role, first.kind, first.party, first.text], [SESSION_ID, 0, 'assistant', '中途发给用户', 'QQ', '好，开始读。'])

    harness.qq.state.sendImpl = async () => { throw Object.assign(new Error('rejected'), { code: 'SEND_REJECTED', definitelyRejected: true }) }
    await harness.runtime.push({ sessionId: SESSION_ID, text: '第二句', by: { kind: 'external', name: 'dev', readOnly: false } })
    await flush()
    assert.equal(entries[1].text, '（外部调用方 dev 经端点发的）\n第二句\n\n（没有发出去）')

    assert.deepEqual(pushEntryOf([{ sessionId: 's', bindingId: 'b', endSeq: 5, partIndex: 0, text: '（网络断了，等恢复）', state: 'sent', system: 'stall' }], '微信'),
        { id: 'push:s:b:5', thread: 's', at: 5, tie: 0, party: '微信', role: 'system', kind: '渠道提醒', text: '（网络断了，等恢复）' })
    assert.equal(pushEntryOf([{ sessionId: 's', bindingId: 'b', endSeq: 6, partIndex: 0, kind: 'image', text: 'C:/a.png', state: 'sent' }, { sessionId: 's', bindingId: 'b', endSeq: 6, partIndex: 1, kind: 'voice', text: 'C:/a.wav', state: 'sent' }], 'qq').text,
        '[图片]\n[语音]', '图片和语音不写路径')
})

test('额度现状问核心：状态和恢复时间来自 core.quota.detail(中枢)，撞了额度的会话从日志现推（最后一轮的错误码是执行方闸门管的）；渠道不认具体执行方', async (t) => {
    const time = { now: bjAt(21, 19, 21) }
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { qqRelayWindowMs: 50 * 60_000, now: () => time.now },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-q1', text: '那肯定' },
        anchorOf('m-q1'),
    )
    await settle(harness.runtime)
    harness.core.quotaDetail = { state: 'limited', since: bjAt(21, 17, 20), resetsAt: RESETS_AT, window: 'five_hour', outageId: 'qout1', windows: {} }
    assert.equal((await harness.runtime.sweepQuota()).sent[0].status, 'sent', '没有受影响范围、但本人醒着：发事实说明')
    assert.doesNotMatch(harness.qq.state.sends.at(-1).text, /消息都收着|按顺序回/)
    harness.core.quotaDetail = { ...harness.core.quotaDetail, outageId: 'qout2' }
    // 这一轮以 USAGE_LIMIT 结束（执行方闸门管的错误码）：现推出这个会话撞了额度。
    harness.chat.state.events.push({ type: 'turn/start', seq: harness.chat.state.events.length, time: 1, data: { turn: 99 } })
    harness.chat.state.events.push({ type: 'turn/end', seq: harness.chat.state.events.length, time: 2, data: { turn: 99, reason: { kind: 'error', error: { code: 'USAGE_LIMIT' } } } })
    const first = await harness.runtime.sweepQuota()
    assert.deepEqual(first.sent.map(item => [item.kind, item.status]), [['quota', 'sent']])
    assert.equal(harness.qq.state.sends.at(-1).text, '（5 小时额度用完了，最晚 22:30 恢复，你的消息都收着，恢复后按顺序回，不用重发。）')
    harness.core.quotaDetail = { ...harness.core.quotaDetail, state: 'ok' }
    assert.deepEqual((await harness.runtime.sweepQuota()).sent, [], '状态只看核心的：恢复了就不说')
})

test('消费插话空步骤：SDK 经 PostToolUse 交过的输入不盖掉同轮最后一段，渠道照常投递，重放不重发', async t => {
    const h = await createHarness({ seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}) })
    t.after(() => h.runtime.close())
    await settle(h.runtime)
    const say = async (id, text) => {
        await listenOptions(h.qq.state).onMessage({ kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: id, text }, anchorOf(id))
        await settle(h.runtime)
        const row = incomingRows(h).map(([, row]) => row).find(row => row.platformMessageId === id)
        const message = h.chat.state.events.find(event => event.type === 'agent/inbox/spliced' && event.seq === row.nativeSeq).data.inserted[0]
        return { ...message, source: stampedSource(row.requestId) }
    }
    const firstInput = await say('consume-first', '先做长活')
    const tables = new Map()
    const replies = createReplies({ table(name) {
        if (!tables.has(name)) tables.set(name, new Map())
        const map = tables.get(name)
        return { entries: () => map.entries(), put: async (key, value) => map.set(key, structuredClone(value)), delete: async key => map.delete(key) }
    } }, { readEvents: async () => h.chat.state.events })
    const hooks = createHooks({ replies, policy: () => ({ unresolvedReply: 'mark', unresolvedPrefix: '未通过检查', withheldNotice: '回复已扣下' }) })
    h.core.replyOf = (id, turn, events) => replies.replyOf(id, turn, events)
    const started = deferred()
    const release = deferred()
    let sdkOptions
    let calls = 0
    const bindings = new Map()
    let step = 1
    const adapter = new AgentSdkAdapter({ models: [{ id: 'opus' }], contextWindow: 1000, handoffChars: 10000, idleMinutes: 30, backgroundHours: 6, permissionMode: 'auto', defaultCwd: CHANNEL_CWD, retry: { maxRetries: 0, initialSeconds: 1, maxMinutes: 1 } }, {
        loadSdk: () => ({ query({ prompt, options }) {
            sdkOptions = options
            return { async *[Symbol.asyncIterator]() {
                for await (const message of prompt) {
                    calls += 1
                    started.resolve()
                    await release.promise
                    yield { type: 'assistant', parent_tool_use_id: null, session_id: 'development-fake-sdk', message: { content: [{ type: 'text', text: '过程文字' }] } }
                    yield { type: 'assistant', parent_tool_use_id: null, session_id: 'development-fake-sdk', message: { content: [{ type: 'text', text: '最后这一段才是回答' }] } }
                    yield { type: 'result', subtype: 'success', is_error: false, result: '最后这一段才是回答', session_id: 'development-fake-sdk', user_message_uuids: [message.uuid] }
                }
            }, close() {}, interrupt: async () => {} }
        } }),
        bindings: { get: id => bindings.get(id), put: (id, record) => bindings.set(id, record) },
        turns: { open: () => ({ turn: 0, step }) }, hooks,
        cwdOf: () => CHANNEL_CWD, env: () => ({}), effortOf: async () => 'high',
        resolve: h.core.provenance.resolve,
        classify: message => message.source?.kind === 'user' ? 'prompt' : 'context', sourceAudience: () => 'all',
    })
    t.after(() => adapter.close())
    h.chat.append('turn/start', { turn: 0 })
    h.chat.append('user/message', firstInput)
    const run = async messages => {
        const blocks = []
        for await (const chunk of adapter.stream({ provider: 'agent-sdk', model: 'opus', sessionId: SESSION_ID, messages })) {
            if (chunk.type === 'block-end') blocks.push(chunk.block)
        }
        const message = { id: `sdk-answer-${step}`, role: 'assistant', source: { kind: 'model', provider: 'agent-sdk', model: 'opus' }, content: blocks }
        h.chat.append('assistant/message', { turn: 0, step, message })
        return message
    }
    const first = run([firstInput])
    await started.promise
    const steered = await say('consume-steer', '插一句')
    assert.equal(adapter.noteSteer(SESSION_ID, steered), true)
    const post = await sdkOptions.hooks.PostToolUse[0].hooks[0]({ hook_event_name: 'PostToolUse' })
    assert.match(post.hookSpecificOutput.additionalContext, /插一句/)
    release.resolve()
    const answer = await first
    h.chat.append('user/message', steered)
    step = 2
    const messages = [firstInput, answer, steered]
    const empty = await run(messages)
    assert.deepEqual(empty.content.map(block => block.text), [''])
    assert.equal(calls, 1)
    step = 3
    const replay = await run(messages)
    assert.deepEqual(replay.content.map(block => block.text), [''])
    assert.equal(calls, 1, '重放消费结果也不调用 SDK')
    h.chat.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
    await settle(h.runtime)
    assert.deepEqual(h.qq.state.sends.map(item => item.text), ['最后这一段才是回答'])
    await replies.finishTurn(SESSION_ID, 0)
    assert.equal((await replies.replyOf(SESSION_ID, 0)).text, '最后这一段才是回答')
    await settle(h.runtime)
    assert.equal(h.qq.state.sends.length, 1)
})

test('零投递自查：真空回答、明确不发、等待、有普通投递均保留原行为，不报漏发', async t => {
    const reports = []
    const h = await createHarness({
        seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { report: (kind, detail) => reports.push({ kind, ...detail }), undeliveredGraceMs: 0 },
    })
    t.after(() => h.runtime.close())
    await settle(h.runtime)
    for (const [index, text] of ['', '[不发]', '[等待]', '最后的回答'].entries()) {
        const id = `old-behavior-${index}`
        await listenOptions(h.qq.state).onMessage({ kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: id, text: '问一句' }, anchorOf(id))
        await settle(h.runtime)
        h.chat.addTurn({ inputs: [{ rpcId: `req-${id}` }], assistants: [{ text }] })
        await settle(h.runtime)
    }
    await h.runtime.checkHealth()
    assert.deepEqual(h.qq.state.sends.map(item => item.text), [NO_TEXT_NOTE, '最后的回答'])
    assert.equal(reports.filter(item => item.kind === 'channels/reply-missing').length, 0)
})

test('零投递自查：回答被空步骤盖掉，宽限后只报一次；中途发送不抵消，重启持久去重，不自动补发', async t => {
    const reports = []
    const time = { now: 1000 }
    const h = await createHarness({
        seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { now: () => time.now, report: (kind, detail) => reports.push({ kind, ...detail }), undeliveredGraceMs: 2000 },
    })
    t.after(() => h.runtime.close())
    await settle(h.runtime)
    await listenOptions(h.qq.state).onMessage({ kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'zero', text: '要一个回答' }, anchorOf('zero'))
    await settle(h.runtime)
    await h.runtime.push({ sessionId: SESSION_ID, text: '中途先说一句' })
    const ended = h.chat.addTurn({ inputs: [{ rpcId: 'req-zero' }], assistants: [{ text: '真正的回答' }, { text: '' }] })
    await settle(h.runtime)
    const { push, ...otherSession } = outgoingRows(h)[0]
    await h.tables.domain.table('outgoing').put('other-session', { ...otherSession, sessionId: 'not-this-session', turn: ended.turn, endSeq: ended.endSeq })
    const alarms = () => reports.filter(item => item.kind === 'channels/reply-missing')
    await h.runtime.checkHealth()
    assert.equal(alarms().length, 0, '投递宽限内不报')
    time.now += 3000
    await Promise.all([h.runtime.checkHealth(), h.runtime.checkHealth()])
    assert.equal(alarms().length, 1)
    assert.equal(alarms()[0].sessionId, SESSION_ID)
    assert.equal(alarms()[0].data.turn, ended.turn)
    assert.equal(alarms()[0].data.endSeq, ended.endSeq)
    assert.equal(alarms()[0].data.bindingId, incomingRows(h)[0][1].bindingId)
    assert.match(alarms()[0].text, /没有普通投递.*没有明确的等待或不发决定/)
    await h.runtime.checkHealth()
    assert.equal(alarms().length, 1)
    assert.deepEqual(h.qq.state.sends.map(item => item.text), ['中途先说一句'])
    await h.runtime.close()
    const reopened = await createHarness({ tables: h.tables, credentials: h.credentials, chat: h.chat, runtime: { now: () => time.now, report: (kind, detail) => reports.push({ kind, ...detail }), undeliveredGraceMs: 2000 } })
    t.after(() => reopened.runtime.close())
    await settle(reopened.runtime)
    await reopened.runtime.checkHealth()
    assert.equal(alarms().length, 1, '重启后不重报')
    assert.equal(reopened.qq.state.sends.length, 0, '不自动补发')
})

for (const sent of [true, false]) {
    test(`图片最终回复全改道${sent ? '成功不报零投递' : '失败仍报零投递'}`, async t => {
        const time = { now: bjAt(15, 0, 0, 11) }
        const { harness, records, fromWeixin, fromQa } = await mainTurnHarness(t, { time })
        harness.account.platform.sends = ['text']
        const dir = await mkdtemp(join(tmpdir(), 'channel-zero-detour-'))
        t.after(() => rm(dir, { recursive: true, force: true }))
        const picture = join(dir, 'picture.png')
        await writeFile(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]))
        await fromWeixin('detour-anchor')
        await fromQa('detour-origin', '画一张图')
        if (!sent) harness.weixin.state.sendImpl = async () => { throw REJECTED() }
        harness.chat.addTurn({ inputs: [{ rpcId: 'req-detour-origin' }], assistants: [{ text: `![图](${picture})` }] })
        await settle(harness.runtime)
        assert.equal(harness.account.state.sends.length, 0, '原绑定没有普通片，不能靠原绑定抵消')
        assert.equal(harness.weixin.state.sends.length, 1)
        const [detour] = outgoingRows(harness)
        assert.equal(detour.detour, true)
        assert.equal(detour.state, sent ? 'sent' : 'failed')
        assert.equal(detour.bindingId, harness.tables.maps.bindings.get('weixin').bindingId)
        await harness.runtime.checkHealth()
        assert.equal(records.filter(item => item.kind === 'channels/reply-missing').length, sent ? 0 : 1)
    })
}

test('来源核对被挡、合法改发到另一个绑定成功，不报零投递', async t => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const { harness, records, fromWeixin, fromQa } = await mainTurnHarness(t, { time })
    await fromQa('detached-target')
    await fromWeixin('detached-origin', '原输入')
    const ended = harness.chat.addTurn({ inputs: [{ rpcId: 'req-detached-origin', text: '桌面改过的输入' }], assistants: [{ text: '被挡后合法改发的回答' }] })
    harness.chat.state.events.at(-1).time = time.now + 1
    await settle(harness.runtime)
    const decided = [...harness.tables.maps.main_turns.values()].find(row => row.kind === 'turn' && row.turn === ended.turn && row.endSeq === ended.endSeq)
    assert.equal(decided.detached, true)
    assert.equal(decided.bindingId, harness.tables.maps.bindings.get('chat').bindingId)
    assert.equal(harness.weixin.state.sends.length, 0)
    assert.equal(harness.account.state.sends.length, 1)
    assert.match(harness.account.state.sends[0].text, /改发到这里。）\n\n被挡后合法改发的回答$/)
    assert.ok(outgoingRows(harness).every(row => row.state === 'sent' && row.bindingId === decided.bindingId))
    time.now += 2
    await harness.runtime.checkHealth()
    assert.equal(records.filter(item => item.kind === 'channels/reply-missing').length, 0)
})

test('同一会话另一轮最近的成功投递不能抵消零投递', async t => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const { harness, records, fromQa } = await mainTurnHarness(t, { time })
    await fromQa('missing-own-turn')
    const missing = harness.chat.addTurn({ inputs: [{ rpcId: 'req-missing-own-turn' }], assistants: [{ text: '丢掉的回答' }, { text: '' }] })
    await settle(harness.runtime)
    await fromQa('recent-other-turn')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-recent-other-turn' }], assistants: [{ text: '另一轮最近的回答' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['另一轮最近的回答'])
    await harness.runtime.checkHealth()
    const alarms = records.filter(item => item.kind === 'channels/reply-missing')
    assert.equal(alarms.length, 1)
    assert.equal(alarms[0].data.turn, missing.turn)
    assert.equal(alarms[0].data.endSeq, missing.endSeq)
})

test('零投递自查：3000 行投递只报真正漏的一轮，整次低于 1 秒', async t => {
    const time = { now: 60 * 60_000 }
    const { harness, records, fromWeixin, fromQa, turn } = await mainTurnHarness(t, { time })
    const { chat, tables } = harness
    harness.account.platform.sends = ['text']
    const picture = await sizedRouteFile(t, 'sample.png', 32)
    await writeFile(picture, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]))
    await fromWeixin('health-carrier')
    await fromQa('health-detour')
    await turn({ inputs: [{ rpcId: 'req-health-detour' }], assistants: [{ text: `![样例图](${picture})` }] })
    const [detour] = outgoingRows(harness)
    assert.deepEqual([detour.detour, detour.state], [true, 'sent'])
    assert.equal(harness.account.state.sends.length, 0, '这一轮只有改道片')
    assert.equal(harness.weixin.state.sends.length, 1)

    const question = '样例提问'
    const answer = '样例回答'
    await fromQa('health-ordinary', question)
    await turn({ inputs: [{ rpcId: 'req-health-ordinary' }], assistants: [{ text: answer }] })
    const accepted = incomingRows(harness).map(([, row]) => row).find(row => row.platformMessageId === 'health-ordinary')
    const ordinary = outgoingRows(harness).find(row => row.text === answer)
    assert.equal(ordinary.state, 'sent')
    await fromQa('health-missing')
    const missing = chat.addTurn({ inputs: [{ rpcId: 'req-health-missing' }], assistants: [{ text: '样例遗漏的回答' }, { text: '' }] })
    await settle(harness.runtime)

    // development_fake：写入已经送达的历史和原生回合，自查才读取这些存量数据。
    const incoming = tables.domain.table('incoming')
    const outgoing = tables.domain.table('outgoing')
    for (let index = 0; index < 198; index += 1) {
        const id = `health-history-${index}`
        const requestId = `req-${id}`
        const native = chat.appendSpliced(`native-${id}`, requestId, question)
        const ended = chat.addTurn({ inputs: [{ rpcId: requestId }], assistants: [{ text: answer }] })
        await incoming.put(id, { ...accepted, platformMessageId: id, requestId, nativeMessageId: native.id, nativeSeq: native.seq })
        await outgoing.put(id, { ...ordinary, ...ended, inputRequestIds: [requestId], sourceSeqs: [ended.endSeq - 1] })
    }
    for (let index = 0; index < 2800; index += 1) {
        await outgoing.put(`health-unrelated-${index}`, { ...ordinary, turn: 3000 + index, endSeq: 10_000 + index })
    }
    assert.equal(outgoing.size, 3000)

    const started = performance.now()
    await harness.runtime.checkHealth()
    const elapsed = performance.now() - started
    const alarms = records.filter(item => item.kind === 'channels/reply-missing')
    assert.deepEqual(alarms.map(item => [item.sessionId, item.data.bindingId, item.data.turn, item.data.endSeq]), [
        [SESSION_ID, accepted.bindingId, missing.turn, missing.endSeq],
    ])
    assert.match(alarms[0].text, /没有普通投递/)
    assert.ok(elapsed < 1000, `零投递自查耗时 ${elapsed.toFixed(1)} ms，须低于 1000 ms`)
})

test('原渠道片与改道片同批：续发时只取本批投递', async t => {
    const time = { now: 60 * 60_000 }
    const { harness, records, fromWeixin, fromQa, turn } = await mainTurnHarness(t, { time })
    harness.account.platform.sends = ['text']
    const file = await sizedRouteFile(t, 'sample.bin', 32)
    const answer = '样例文件在这里'
    await fromWeixin('mixed-carrier')
    await fromQa('mixed-origin')
    await turn({ inputs: [{ rpcId: 'req-mixed-origin' }], assistants: [{ text: answer }], presented: [file] })

    const { tables } = harness
    const outgoing = tables.domain.table('outgoing')
    const [originalId, original] = [...outgoing.entries()].find(([, row]) => row.text === answer)
    const [detourId, detour] = [...outgoing.entries()].find(([, row]) => row.text === file)
    assert.deepEqual([original.state, detour.state, detour.detour], ['sent', 'sent', true])

    // development_fake：对账前只有原渠道片待续发，另有分片编号相同的其他批次。
    const { sentAt, ...stored } = original
    const prepared = { ...stored, state: 'prepared', receipt: null }
    await outgoing.put(originalId, prepared)
    const unrelated = [
        ['mixed-other-binding', { ...prepared, bindingId: detour.bindingId, text: '其他绑定的片' }],
        ['mixed-other-turn', { ...prepared, turn: prepared.turn + 1, text: '其他轮的片' }],
        ['mixed-other-end', { ...prepared, endSeq: prepared.endSeq + 1, text: '其他结束位置的片' }],
    ]
    for (const [key, row] of unrelated) await outgoing.put(key, row)

    const originalSends = harness.account.state.sends.length
    const detourSends = harness.weixin.state.sends.length
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.slice(originalSends).map(send => send.text), [answer])
    assert.equal(harness.weixin.state.sends.length, detourSends, '已发改道片不重发')
    assert.equal(outgoing.get(originalId).state, 'sent')
    assert.deepEqual(outgoing.get(detourId), detour)
    for (const [key, row] of unrelated) assert.deepEqual(outgoing.get(key), row)
    assert.equal(outgoing.size, detourSends + originalSends + unrelated.length)
    await harness.runtime.checkHealth()
    assert.equal(records.filter(item => item.kind === 'channels/reply-missing').length, 0)
})

/* ---------------------------- 自查（原来 Watchdog 读渠道的状态做的） ---------------------------- */

test('入站卡滞按绑定汇总，去重、恢复与解绑消警，扫描保留原件', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const createdAt = bjAt(12, 0, 0, 11)
    let now = createdAt
    const { harness, receive } = await teamQQHarness(t, { runtime: {
        now: () => now,
        staleIncomingMinutes: 1,
        teamGroupInbound: id => id === '777',
        admitTeamGroupMessage: async () => ({ status: 'blocked' }),
    } })
    await receive('stuck-queued', '待准入')
    await receive('stuck-unknown', '结果不明')
    await settle(harness.runtime)
    harness.runtime.checkStaleIncoming()
    harness.core.reports.length = 0

    const groupKey = 'qq-account-group-777'
    const binding = harness.tables.maps.bindings.get(groupKey)
    const reports = () => harness.core.reports.filter(({ kind, data }) =>
        kind === 'channels/incoming-stuck' && data.subject === binding.bindingId)
    const table = harness.tables.maps.incoming
    const [queued, unknown] = incomingRows(harness)
    table.set(unknown[0], { ...unknown[1], state: 'unknown' })
    const snapshot = incomingRows(harness)

    now += 59_999
    harness.runtime.checkStaleIncoming()
    assert.equal(reports().length, 0)
    now += 1
    t.mock.timers.tick(5 * 60_000)
    assert.deepEqual(incomingRows(harness), snapshot)
    const [opened] = reports()
    assert.equal(opened.sessionId, PROJECT_SESSION)
    assert.deepEqual(opened.data, {
        subject: binding.bindingId, persistent: true, count: 2, oldestCreatedAt: createdAt,
        states: { queued: 1, unknown: 1 }, platform: 'qq-account', conversationId: 'group:777',
    })
    assert.match(opened.text, /项目-远航.*2 条.*待准入 1 条、结果不明 1 条.*1 分钟/)
    now += 60_000
    harness.runtime.checkStaleIncoming()
    assert.equal(reports().length, 1)

    table.set(unknown[0], { ...unknown[1], state: 'conflict' })
    harness.runtime.checkStaleIncoming()
    assert.deepEqual(reports()[1].data.states, { queued: 1, unknown: 0 })
    table.set(queued[0], { ...queued[1], state: 'conflict' })
    harness.runtime.checkStaleIncoming()
    harness.runtime.checkStaleIncoming()
    const resolved = { subject: binding.bindingId, resolved: true }
    assert.equal(reports().length, 3)
    assert.deepEqual(reports()[2].data, resolved)

    table.set(queued[0], queued[1])
    harness.runtime.checkStaleIncoming()
    assert.equal(reports()[3].data.persistent, true)
    assert.equal((await harness.runtime.unbindGroup({ group: '777', by: 'settings' })).status, 'unbound')
    await settle(harness.runtime)
    assert.equal(reports().length, 5)
    assert.deepEqual(reports()[4].data, resolved)
    assert.deepEqual(table.get(queued[0]), queued[1])
    await harness.runtime.close()

    const saved = { tables: harness.tables, credentials: harness.credentials }
    const { harness: restarted } = await teamQQHarness(t, { ...saved, runtime: { now: () => now, staleIncomingMinutes: 1 } })
    restarted.runtime.checkStaleIncoming()
    const startup = restarted.core.reports.filter(({ kind }) => kind === 'channels/incoming-stuck')
    assert.deepEqual(startup.map(({ data }) => data).sort((a, b) => a.subject.localeCompare(b.subject)),
        [...harness.tables.maps.bindings.values()].map(({ bindingId }) => ({ subject: bindingId, resolved: true }))
            .sort((a, b) => a.subject.localeCompare(b.subject)))
    await restarted.runtime.close()
    const { harness: disabled } = await teamQQHarness(t, { ...saved, runtime: { now: () => now, staleIncomingMinutes: 0 } })
    disabled.runtime.checkStaleIncoming()
    assert.ok(!disabled.core.reports.some(({ kind }) => kind === 'channels/incoming-stuck'))
})

test('自查：已绑定的平台连续两次不是已连接才报 channels/down（subject 是平台），并自己重连一次；同一次断开只报一次；恢复后报 resolved；刚启动时已连接的也报一次 resolved', async (t) => {
    const time = { now: bjAt(15, 0, 0, 11) }
    const { harness, records } = await mainTurnHarness(t, { time })
    const downs = () => records.filter(item => item.kind === 'channels/down')
    await harness.runtime.checkHealth()
    assert.deepEqual(downs().map(item => [item.data.subject, item.data.resolved]).sort(), [['chat', true], ['qq', true], ['weixin', true]], '重启前可能报过，第一次看到没断开（已连接、或没绑定）就报一次好了')
    records.length = 0

    listenOptions(harness.account.state).onLive(false)
    await harness.runtime.checkHealth()
    assert.equal(downs().length, 0, '一次不算')
    const listens = harness.account.state.listens.length
    await harness.runtime.checkHealth()
    assert.equal(downs().length, 1)
    assert.equal(downs()[0].data.subject, 'chat')
    assert.equal(downs()[0].data.resolved, undefined)
    assert.match(downs()[0].text, /^消息渠道 测试聊天 不是已连接（connecting），连续 2 次；已重连一次$/)
    await settle(harness.runtime)
    assert.ok(harness.account.state.listens.length > listens, '自己重连了一次')

    listenOptions(harness.account.state).onLive(false)
    await harness.runtime.checkHealth()
    await harness.runtime.checkHealth()
    assert.equal(downs().length, 1, '同一次断开不重报、不再重连')
    listenOptions(harness.account.state).onLive(true)
    await harness.runtime.checkHealth()
    assert.deepEqual(downs().at(-1).data, { subject: 'chat', resolved: true })
    assert.equal(downs().length, 2)
})

test('自查：回复没送到、现在补不了的，每个绑定报一条 channels/undelivered（subject 是绑定）；没变不重报；告诉会话以后报 resolved', async (t) => {
    const { harness, say, failWith, recover, reports } = await failureHarness(t, () => false)
    const undelivered = () => reports.filter(item => item.kind === 'channels/undelivered')
    await say('m-a', '测试附件在哪')
    failWith(REJECTED())
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-a' }], assistants: [{ text: '附件在这里，第三个已处理。' }] })
    await settle(harness.runtime)
    await harness.runtime.checkHealth()
    assert.equal(undelivered().length, 1)
    const [first] = undelivered()
    const bindingId = harness.runtime.undelivered()[0].bindingId
    assert.equal(first.data.subject, bindingId)
    assert.equal(first.sessionId, SESSION_ID)
    assert.match(first.text, /^回复没送到 · 中枢（QQ私聊）：第 \d+ 轮回复「附件在这里，第三个已处理。…」（确定没送到）。现在不能主动补发。等对方下一条消息时告诉会话；可以经别的现在能送达的渠道告诉用户（主动联系）$/)
    await harness.runtime.checkHealth()
    assert.equal(undelivered().length, 1, '没变不重报')

    recover()
    harness.core.takeNotices(SESSION_ID, { restart: true })
    await harness.runtime.wake()
    await settle(harness.runtime)
    assert.deepEqual(harness.runtime.undelivered(), [])
    await harness.runtime.checkHealth()
    assert.deepEqual(undelivered().at(-1).data, { subject: bindingId, resolved: true })
})

/* ------------------------------------------------------------------ *
 * 平台登记、所有平台一样的后台投递与断开告警、回复先后与改道说明（preview.1）
 * ------------------------------------------------------------------ */

/** 中枢接着官方 QQ 和微信私聊（没有登记别的平台）。 */
async function qqWeixinHarness(t, runtime = {}, { qq = true } = {}) {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => {
            if (qq) await seedBinding(tables, credentials, { platform: 'qq', accountId: 'account-qq', senderId: 'owner-qq' })
            await seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' })
        },
        runtime: { qqRelayWindowMs: 50 * 60_000, downAlarmMs: 10 * 60_000, ...runtime },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    return harness
}

function fromWeixinOwner(harness, messageId, text = '微信') {
    return listenOptions(harness.weixin.state).onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId, text },
        anchorOf(messageId, { contextToken: `ct-${messageId}` }),
    )
}

test('断开告警对所有平台一样：官方 QQ 短暂断开马上重连不算；微信一直连不上超过时限，对方从官方 QQ 说话时告诉一次；恢复后复位，再断再告诉', async (t) => {
    const harness = await qqWeixinHarness(t)
    const notice = downNoticeOf('微信', false)
    const notices = () => harness.qq.state.sends.map(send => send.text).filter(text => text.includes('断开了'))

    // 官方 QQ 的连接断了、马上重连上（SDK 自己重连的不经运行态；这里是 listen 本身断了又起来）：不算断开。
    harness.qq.state.drop()
    await settle(harness.runtime)
    assert.equal(channel(harness, 'qq').connected, true, '重连上了')
    await fromWeixinOwner(harness, 'w-0', '在吗')
    harness.advance(11 * 60_000)
    await settle(harness.runtime)
    assert.ok(harness.weixin.state.sends.every(send => !send.text.includes('断开了')), '短暂重连不告警')

    // 微信一直连不上。
    harness.weixin.state.listenDown = true
    harness.weixin.state.drop()
    await settle(harness.runtime)
    assert.equal(channel(harness, 'weixin').connected, false)
    harness.advance(11 * 60_000)
    await fromOfficialQQ(harness, 'q-1', '在吗')
    await settle(harness.runtime)
    assert.deepEqual(notices(), [notice], '断开超过时限，经官方 QQ 告诉一次（微信不在回复先后的第一位：不说会自动回到它）')
    harness.advance(60_000)
    await fromOfficialQQ(harness, 'q-2', '还在吗')
    await settle(harness.runtime)
    assert.deepEqual(notices(), [notice], '一次断开只告诉一次')

    // 恢复：复位。再断开超过时限，再告诉一次。
    harness.weixin.state.listenDown = false
    await settle(harness.runtime)
    assert.equal(channel(harness, 'weixin').connected, true, '恢复了')
    harness.weixin.state.listenDown = true
    harness.weixin.state.drop()
    await settle(harness.runtime)
    harness.advance(11 * 60_000)
    await fromOfficialQQ(harness, 'q-3', '又断了？')
    await settle(harness.runtime)
    assert.deepEqual(notices(), [notice, notice], '恢复后复位：新的一次断开再告诉')
})

test('断开告警：没有别的可用渠道时不发、不报错，也不留下未送达记录', async (t) => {
    const harness = await qqWeixinHarness(t, {}, { qq: false })
    await fromWeixinOwner(harness, 'w-1', '在吗')
    await settle(harness.runtime)
    harness.weixin.state.listenDown = true
    harness.weixin.state.drop()
    await settle(harness.runtime)
    harness.advance(11 * 60_000)
    await harness.runtime.wake()
    await settle(harness.runtime)
    assert.equal(harness.weixin.state.sends.length, 0)
    assert.equal(outgoingRows(harness).filter(row => row.system === 'account').length, 0)
})

test('每个绑定在自己的后台投递里发：卡住的微信不挡官方 QQ 的收发；同一绑定的片按顺序发；结果不明的不重发', async (t) => {
    const harness = await qqWeixinHarness(t)
    await fromWeixinOwner(harness, 'w-1', '微信提问')
    await settle(harness.runtime)
    let release
    const gate = new Promise(resolve => {
        release = resolve
    })
    const accept = harness.weixin.state.sendImpl
    harness.weixin.state.sendImpl = async (request) => {
        await gate
        return accept(request)
    }
    const text = `${'甲'.repeat(1000)}${'乙'.repeat(600)}`
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-w-1' }], assistants: [{ text }] })
    const waking = harness.runtime.wake()
    try {
        await waitFor(() => harness.weixin.state.sends.length === 1, '微信第一片卡在发送里')
        harness.advance(60_000)
        fromOfficialQQ(harness, 'q-1', '官方提问').catch(() => {})
        await waitFor(() => incomingRows(harness).some(([, row]) => row.platformMessageId === 'q-1' && row.state === 'accepted'), '官方 QQ 的话已准入')
        harness.chat.addTurn({ inputs: [{ rpcId: 'req-q-1' }], assistants: [{ text: '官方的回复' }] })
        harness.runtime.wake().catch(() => {})
        await waitFor(() => harness.qq.state.sends.length === 1, '官方 QQ 的回复不等微信')
        assert.equal(harness.weixin.state.sends.length, 1, '微信还卡着')
    } finally {
        // 断言失败时也放开卡住的发送：不然关闭运行态会一直等它。
        release()
    }
    await waking
    await settle(harness.runtime)
    assert.deepEqual(harness.weixin.state.sends.map(send => send.text), splitReplyText(text, 1000), '同一绑定按顺序发完')

    // 结果不明的片照旧记 unknown、不重发（和以前在对账循环里直接发时一样）。
    harness.weixin.state.sendImpl = async () => { throw Object.assign(new Error('timeout'), { code: 'SEND_TIMEOUT', resultUnknown: true }) }
    harness.advance(60_000)
    await fromWeixinOwner(harness, 'w-2', '再问')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-w-2' }], assistants: [{ text: '第二次的回复' }] })
    await settle(harness.runtime)
    await settle(harness.runtime)
    const unknown = outgoingRows(harness).filter(row => row.text === '第二次的回复')
    assert.deepEqual(unknown.map(row => row.state), ['unknown'])
    assert.equal(harness.weixin.state.sends.filter(send => send.text === '第二次的回复').length, 1, '不重发')
})

test('登记平台：名字合规、不能重名、要有渠道名、支持群的只能有一个；渠道名进状态；撤销后停掉连接、绑定留着，再登记接着用', async (t) => {
    const harness = await accountHarness(t)
    assert.deepEqual([channel(harness, 'chat').label, channel(harness, 'chat').builtin, channel(harness, 'qq').builtin], ['测试聊天', false, true])
    const plain = { pair: async () => ({}), listen: async () => {}, send: async () => ({}) }
    assert.throws(() => harness.runtime.registerPlatform({ id: 'chat', label: '重名', platform: plain }), /已经装着了/)
    assert.throws(() => harness.runtime.registerPlatform({ id: 'Bad Name', label: '名字不对', platform: plain }), /不合规/)
    assert.throws(() => harness.runtime.registerPlatform({ id: 'other', platform: plain }), /要有 label/)
    assert.throws(() => harness.runtime.registerPlatform({ id: 'other', label: '缺 send', platform: { pair: plain.pair, listen: plain.listen } }), /pair\/listen\/send/)
    assert.throws(() => harness.runtime.registerPlatform({ id: 'other', label: '也有群', platform: { ...plain, groupList: async () => [] } }), /只能有一个/)

    await fromAccount(harness, 'a-1', '测试聊天提问')
    await settle(harness.runtime)
    const listen = listenOptions(harness.account.state)
    harness.unregister()
    await settle(harness.runtime)
    assert.equal(listen.signal.aborted, true, '停掉了它的连接')
    assert.equal(harness.runtime.status().channels.some(item => item.platform === 'chat'), false, '状态里没有它了')
    assert.ok(harness.tables.maps.bindings.get('chat') !== undefined, '绑定留着')

    const again = harness.runtime.registerPlatform({ id: 'chat', label: CHAT_LABEL, platform: harness.account.platform })
    await settle(harness.runtime)
    assert.equal(channel(harness, 'chat').connected, true, '再登记就接着用原来的绑定')
    again()
})

test('回复先后与改道说明是配置：replyOrder 空时发到对方最近说话的渠道；rerouteNote 关着时不注明', async (t) => {
    const harness = await accountHarness(t, { replyOrder: [], rerouteNote: false })
    await fromAccount(harness, 'a-1', '先在测试聊天说')
    await settle(harness.runtime)
    harness.advance(60_000)
    await fromOfficialQQ(harness, 'q-1', '后在官方 QQ 说')
    await settle(harness.runtime)
    const result = await harness.runtime.noticeUser({ sessionId: SESSION_ID, key: 'k-order', text: '一句说明' })
    assert.equal(result.platform, 'qq', '最近在官方 QQ 说的')
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), ['一句说明'], '不注明改道')
})

test('发送节奏的等待在记“发送中”之前：等的时候这一片还没记成发送中（进程这时退出，重启后照常发）', async (t) => {
    const seen = []
    const box = {}
    box.harness = await accountHarness(t, {
        sleep: async (milliseconds) => {
            if (milliseconds !== CHAT_PACE.first || box.harness === undefined) return
            const chatId = box.harness.tables.maps.bindings.get('chat')?.bindingId
            seen.push(outgoingRows(box.harness).filter(row => row.bindingId === chatId && row.text === '一句回复').map(row => row.state))
        },
    })
    const harness = box.harness
    await fromAccount(harness, 'a-1', '测试聊天提问')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '一句回复' }] })
    await settle(harness.runtime)
    assert.ok(seen.length >= 1, '按节奏等过')
    assert.ok(seen.every(states => !states.includes('sending')), `等的时候没有记成发送中：${JSON.stringify(seen)}`)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['一句回复'])
})

test('README“接新平台”的最小例子原样能用：登记、配对、收一句话、回复发出去', async (t) => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    const block = /```js\n(\/\/ demo-platform\.js\n[\s\S]*?)\n\/\/ index\.js/.exec(readme)?.[1]
    assert.ok(block !== undefined, 'README 里有 demo-platform.js 的代码')
    const dir = await mkdtemp(join(tmpdir(), 'channels-readme-'))
    await writeFile(join(dir, 'demo-platform.mjs'), block)
    const { createDemoPlatform } = await import(pathToFileURL(join(dir, 'demo-platform.mjs')).href)

    const harness = await createHarness({})
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const printed = []
    const log = console.log
    console.log = (...args) => printed.push(args.join(' '))
    t.after(() => {
        console.log = log
    })
    const platform = createDemoPlatform()
    harness.runtime.registerPlatform({ id: 'demo', label: '演示', platform })
    assert.equal(channel(harness, 'demo').label, '演示')
    await harness.runtime.beginPair('demo')
    await waitFor(() => harness.tables.maps.bindings.get('demo')?.enabled === true, '配对好了')
    await settle(harness.runtime)
    assert.equal(channel(harness, 'demo').connected, true)
    assert.deepEqual(await platform.receive('你好'), { status: 'persisted' })
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-in-1' }], assistants: [{ text: '你好呀' }] })
    await settle(harness.runtime)
    assert.deepEqual(printed, ['→ me: 你好呀'])
})

test('sentBetween：只交会话中途发到用户手上的话；外部调用方的、渠道自己的、没发出去的不算；改道发出的算一次；时间段外的不算', async (t) => {
    const h = await rejectHarness(t)
    await h.bothSaid()
    const { runtime } = h.harness
    const sends = () => runtime.sentBetween(SESSION_ID)
    assert.deepEqual(sends(), [])

    await runtime.push({ sessionId: SESSION_ID, text: '会话自己发的', by: { kind: 'session', sessionId: SESSION_ID, role: 'hub' } })
    await runtime.push({ sessionId: SESSION_ID, text: '外部调用方发的', by: { kind: 'external', name: 'cli' } })
    assert.deepEqual(sends().map(item => item.text), ['会话自己发的'])

    h.script('fail')
    await runtime.push({ sessionId: SESSION_ID, text: '改道发出的' })
    assert.deepEqual(sends().map(item => item.text), ['会话自己发的', '改道发出的'], '原来那片算发出了，改道那条不重复')

    const row = [...h.harness.tables.maps.outgoing.values()].find(item => item.push === true && item.text === '会话自己发的')
    assert.equal(sends()[0].at, row.endSeq)
    assert.deepEqual(runtime.sentBetween(SESSION_ID, row.endSeq + 1).map(item => item.text).includes('会话自己发的'), false)
    assert.deepEqual(runtime.sentBetween(SESSION_ID, 0, row.endSeq - 1), [])
    assert.deepEqual(runtime.sentBetween('session-other'), [], '别的会话的不算')

    h.harness.tables.maps.outgoing.set('channel-note', { ...row, text: '渠道自己的说明', endSeq: row.endSeq + 5, system: 'stall', partIndex: 0 })
    h.harness.tables.maps.outgoing.set('never-sent', { ...row, text: '没发出去的', endSeq: row.endSeq + 6, state: 'failed', errorCode: 'NOT_SENT', partIndex: 0 })
    h.harness.tables.maps.outgoing.set('picture', { ...row, kind: 'image', text: 'D:/x.png', endSeq: row.endSeq + 7, partIndex: 0 })
    h.harness.tables.maps.outgoing.set('half-1', { ...row, text: '发出的一半', endSeq: row.endSeq + 8, partIndex: 0, partCount: 2 })
    h.harness.tables.maps.outgoing.set('half-2', { ...row, text: '没发出的一半', endSeq: row.endSeq + 8, partIndex: 1, partCount: 2, state: 'failed', errorCode: 'NOT_SENT' })
    const texts = sends().map(item => item.text)
    assert.ok(!texts.includes('渠道自己的说明') && !texts.includes('没发出去的'))
    assert.ok(texts.includes('[图片]'))
    assert.ok(texts.includes('发出的一半\n（这次发送有一部分没发出去）'))
})

test('微信一条消息最多回 10 片：中途发送数着次数、给最终回复留一次；用完不再调平台；对方再说一句就重新算', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' }),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.weixin.state)
    const say = messageId => options.onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId, text: `说一句 ${messageId}` },
        anchorOf(messageId, { contextToken: `ct-${messageId}` }),
    )
    await say('m-1')
    await settle(harness.runtime)
    for (let index = 0; index < 9; index += 1) {
        const sent = await harness.runtime.push({ sessionId: SESSION_ID, text: `第 ${index + 1} 句` })
        assert.equal(sent.sent, 1, `第 ${index + 1} 句：${JSON.stringify(sent)}`)
        assert.equal(sent.repliesLeft, 10 - index - 1)
    }
    const calls = harness.weixin.state.sends.length
    assert.deepEqual(await harness.runtime.push({ sessionId: SESSION_ID, text: '第 10 句' }), { status: 'unavailable', reason: 'NO_REPLIES_LEFT', repliesLeft: 1 }, '留一次给最终回复')
    assert.equal(harness.weixin.state.sends.length, calls, '没有调平台去碰拒收')

    await say('m-2')
    await settle(harness.runtime)
    const again = await harness.runtime.push({ sessionId: SESSION_ID, text: '接着说' })
    assert.equal(again.sent, 1)
    assert.equal(again.repliesLeft, 9, '新消息重新算 10 次')
})

test('微信：一轮回复超过这条消息还剩的次数：发前几片，写明还有多少、什么时候接着发；对方下一条消息回完后接着发', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' }),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.weixin.state)
    await options.onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'm-long', text: '讲长一点' },
        anchorOf('m-long', { contextToken: 'ct-long' }),
    )
    await settle(harness.runtime)
    for (let index = 0; index < 8; index += 1) await harness.runtime.push({ sessionId: SESSION_ID, text: `先说第 ${index + 1} 句` })
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-long' }], assistants: [{ text: Array.from({ length: 6 }, (_, index) => `第 ${index + 1} 段：${'字'.repeat(500)}`).join('\n\n') }] })
    await settle(harness.runtime)
    const sends = harness.weixin.state.sends
    assert.equal(sends.length, 10, '正好用完 10 次，第 11 次不调平台')
    const last = JSON.stringify(sends.at(-1))
    assert.match(last, /微信 每条消息只能回 10 次/)
    assert.match(last, /下一条消息/)
    const deferred = outgoingRows(harness).filter(row => row.deferred === true && row.state === 'prepared')
    assert.ok(deferred.length > 0, '其余留着')
    await options.onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId: 'm-next', text: '继续' },
        anchorOf('m-next', { contextToken: 'ct-next' }),
    )
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-next' }], assistants: [{ text: '好' }] })
    await settle(harness.runtime)
    assert.ok(sends.length > 11, `回完下一条接着发：${sends.length}`)
    assert.equal(outgoingRows(harness).filter(row => row.deferred === true && row.state === 'prepared').length, 0)
})

test('微信比 10 次更早拒收：不靠计数，拒收本身算这条消息回不了了；不再碰平台，留到下一条消息之后；报一次，带平台的原话', async (t) => {
    const reports = []
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' }),
        runtime: { report: (kind, detail) => reports.push({ kind, ...detail }) },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.weixin.state)
    const say = messageId => options.onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId, text: `说一句 ${messageId}` },
        anchorOf(messageId, { contextToken: `ct-${messageId}` }),
    )
    await say('m-1')
    await settle(harness.runtime)
    assert.equal((await harness.runtime.push({ sessionId: SESSION_ID, text: '第一句' })).sent, 1)
    const accept = harness.weixin.state.sendImpl
    harness.weixin.state.sendImpl = async () => {
        throw Object.assign(new Error('weixin sendmessage rejected (-2)'), { code: 'SEND_REJECTED', definitelyRejected: true })
    }
    const rejected = await harness.runtime.push({ sessionId: SESSION_ID, text: '第二句' })
    assert.equal(rejected.sent, 0)
    assert.equal(rejected.held, 1, '留着，不算没送达')
    assert.equal(rejected.unsent, 0)
    assert.match(pushedText(rejected, '微信'), /1 片留着，等对方下一条消息之后自动补发，不用重发。/)
    assert.equal(rejected.failed, 0)
    harness.weixin.state.sendImpl = accept
    const ended = reports.filter(item => item.kind === 'channels/replies-ended')
    assert.equal(ended.length, 1)
    assert.match(ended[0].text, /weixin sendmessage rejected \(-2\)/)
    assert.match(ended[0].text, /已送达 1 片/)
    const calls = harness.weixin.state.sends.length
    assert.deepEqual(await harness.runtime.push({ sessionId: SESSION_ID, text: '第三句' }), { status: 'unavailable', reason: 'NO_REPLIES_LEFT', repliesLeft: 0 }, '才发了一片也算用完')
    assert.equal(harness.weixin.state.sends.length, calls, '不再碰平台')

    await say('m-2')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-2' }], assistants: [{ text: '回这一条' }] })
    await settle(harness.runtime)
    const texts = harness.weixin.state.sends.map(item => item.text)
    assert.ok(texts.includes('回这一条'))
    assert.ok(texts.includes('第二句'), '留着的那片接着发')
    assert.equal(outgoingRows(harness).filter(row => row.state === 'failed' && row.reroutedTo === undefined).length, 0, '不算未送达')
})

test('微信：补发留待片时又被拒：不丢，回去接着等；下一条消息回完接着发，不重复', async (t) => {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, { platform: 'weixin', accountId: 'account-wx', senderId: 'owner-wx' }),
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const options = listenOptions(harness.weixin.state)
    const say = messageId => options.onMessage(
        { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId, text: `说一句 ${messageId}` },
        anchorOf(messageId, { contextToken: `ct-${messageId}` }),
    )
    const accept = harness.weixin.state.sendImpl
    const REJECT = async () => {
        throw Object.assign(new Error('weixin sendmessage rejected (-2)'), { code: 'SEND_REJECTED', definitelyRejected: true })
    }
    await say('m-1')
    await settle(harness.runtime)
    harness.weixin.state.sendImpl = REJECT
    await harness.runtime.push({ sessionId: SESSION_ID, text: '留着的话' })
    const waiting = () => outgoingRows(harness).filter(row => row.deferred === true && row.state === 'prepared')
    assert.equal(waiting().length, 1)

    // 下一条消息：回复发出了，补发那一片又被拒。
    await say('m-2')
    await settle(harness.runtime)
    let calls = 0
    harness.weixin.state.sendImpl = async (request) => {
        calls += 1
        return calls === 1 ? accept(request) : REJECT()
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-2' }], assistants: [{ text: '回第二条' }] })
    await settle(harness.runtime)
    assert.equal(waiting().length, 1, '又被拒也不丢')
    assert.equal(outgoingRows(harness).filter(row => row.state === 'failed' && row.reroutedTo === undefined).length, 0)

    harness.weixin.state.sendImpl = accept
    await say('m-3')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-3' }], assistants: [{ text: '回第三条' }] })
    await settle(harness.runtime)
    assert.equal(waiting().length, 0)
    assert.equal(harness.weixin.state.sends.filter(item => item.text === '留着的话' && item.anchor.contextToken === 'ct-m-3').length, 1, '发出一次')
})

test('中途发送没发成：确定没发出去和结果不明分开计数，给助手的结果写明哪一种、渠道不会自己重发', async (t) => {
    const { harness } = await groupHarness(t)
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    // 平台在按发送之前就出错（适配器回 NOT_SENT）：确定没发出去。
    harness.account.state.sendImpl = async () => { throw Object.assign(new Error('group settings did not open'), { code: 'NOT_SENT', notSent: true }) }
    const notSent = await harness.runtime.push({ sessionId: PROJECT_SESSION, text: '进度汇报' })
    assert.deepEqual([notSent.sent, notSent.failed, notSent.unknown], [0, 1, 0])
    const notSentText = pushedText(notSent, '测试聊天')
    assert.match(notSentText, /1 片确定没发出去（在发出之前就出错了，对方没收到）；渠道不会自己重发，要发就再调用一次。/)
    assert.doesNotMatch(notSentText, /结果不明/)
    // 交给平台以后断了、没确认到：结果不明。
    harness.account.state.sendImpl = async () => { throw new Error('connection reset') }
    const unknown = await harness.runtime.push({ sessionId: PROJECT_SESSION, text: '再发一次' })
    assert.deepEqual([unknown.sent, unknown.failed, unknown.unknown], [0, 0, 1])
    assert.match(pushedText(unknown, '测试聊天'), /1 片结果不明：交给平台以后没有确认到，可能到了也可能没到；渠道不会自动重发，重发前先问对方收到没有。/)
})

/* ------------------------------------------------------------------ *
 * 同一个对象上的发送按批排队（一批发完才发下一批，不让两批的片交错）
 *        排队的停滞时限按可调时钟算，检查落在计时器上：等的地方用上面那个 waitReal。
 * ------------------------------------------------------------------ */

/**
 * 发送排队用例的装配：中枢接着 测试聊天（可加微信、官方 QQ）私聊，打开了中枢每一轮的默认发送；
 * 时钟由测试推进（北京时间 15:00 起，不在休息时段）。`records` 收渠道经核心报的异常。
 */
async function orderHarness(t, { platforms = ['chat'], runtime = {} } = {}) {
    const time = { now: bjAt(15, 0, 0, 11) }
    const records = []
    const accounts = { chat: ['account-qa', 'owner-qa'], weixin: ['account-wx', 'owner-wx'], qq: ['account-qq', 'owner-qq'] }
    const harness = await createHarness({
        account: platforms.includes('chat'),
        seed: async ({ tables, credentials }) => {
            for (const platform of platforms) {
                await seedBinding(tables, credentials, { platform, accountId: accounts[platform][0], senderId: accounts[platform][1] })
            }
        },
        runtime: {
            mainTurnReplies: true,
            qqRelayWindowMs: 50 * 60_000,
            now: () => time.now,
            report: (kind, detail) => records.push({ kind, ...detail }),
            ...runtime,
        },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    return { harness, time, records }
}

/** 平台的发送状态：测试聊天登记名是 chat（harness.account），其余是平台名（harness.qq 等）。 */
function platformState(harness, platform) {
    return platform === 'chat' ? harness.account.state : harness[platform].state
}

/** 对方在一个渠道私聊上说一句。 */
async function sayOn(harness, platform, messageId, text) {
    const [accountId, senderId] = { chat: ['account-qa', 'owner-qa'], weixin: ['account-wx', 'owner-wx'], qq: ['account-qq', 'owner-qq'] }[platform]
    await listenOptions(platformState(harness, platform)).onMessage(
        { kind: 'private', platform, accountId, conversationId: senderId, senderId, messageId, text },
        platform === 'weixin' ? anchorOf(messageId, { contextToken: `ct-${messageId}` }) : anchorOf(messageId),
    )
}

/** 平台的每一片发送都先等一会儿（慢平台）：别的发送路有时间跑到队前面来。 */
function slowdown(harness, platform, milliseconds) {
    const state = platformState(harness, platform)
    const accept = state.sendImpl
    state.sendImpl = async (request) => {
        await new Promise(resolve => setTimeout(resolve, milliseconds))
        return accept(request)
    }
}

/** 让“中枢没有渠道输入的一轮”晚一点准备好：它的准备（一轮的结果、去向）多等一会儿，先加的那一批先占上队。 */
function delayMainTurnPlan(harness, milliseconds) {
    const turnRoute = harness.core.turnRoute.bind(harness.core)
    harness.core.turnRoute = async (sessionId, turn) => {
        await new Promise(resolve => setTimeout(resolve, milliseconds))
        return turnRoute(sessionId, turn)
    }
}

test('发送按批排队：慢平台上渠道轮的两片发完才发中枢那一轮，平台收到的顺序是 A1、A2、B1（以前是 A1、B1、A2）', async (t) => {
    const { harness, records } = await orderHarness(t)
    await sayOn(harness, 'chat', 'a-1', '说一句')
    await settle(harness.runtime)
    slowdown(harness, 'chat', 15)
    // 一轮渠道输入的回答：两片（1000 字 + 500 字）。
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: `${'甲'.repeat(1000)}${'乙'.repeat(500)}` }] })
    // 中枢自己的一轮（桌面上说的），一片；拖慢它的准备，让 A 先占上这个对象。
    delayMainTurnPlan(harness, 5)
    harness.chat.addTurn({ inputs: [{ rpcId: 'desk-1', text: '桌面上问一句' }], assistants: [{ text: '中枢这一轮' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text.slice(0, 1)), ['甲', '乙', '中'], '一批发完才发下一批')
    assert.deepEqual(records, [])
    assert.ok(outgoingRows(harness).filter(row => row.state === 'sent').every(row => Number.isSafeInteger(row.sentAt)), '发出的片都记了 sentAt')
})

test('不同对象同时发互不等：一个对象上的批还没发完，另一个对象的片照发', async (t) => {
    const { harness, records } = await orderHarness(t, { platforms: ['chat', 'weixin'] })
    await sayOn(harness, 'chat', 'a-1', '测试聊天上说的')
    await settle(harness.runtime)
    await sayOn(harness, 'weixin', 'w-1', '微信上说的')
    await settle(harness.runtime)
    const timeline = []
    const acceptChat = harness.account.state.sendImpl
    harness.account.state.sendImpl = async (request) => {
        const piece = request.text.slice(0, 1)
        timeline.push(`chat:${piece}:start`)
        await new Promise(resolve => setTimeout(resolve, 40))
        timeline.push(`chat:${piece}:end`)
        return acceptChat(request)
    }
    const acceptWeixin = harness.weixin.state.sendImpl
    harness.weixin.state.sendImpl = async (request) => {
        timeline.push('weixin:start')
        return acceptWeixin(request)
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: `${'甲'.repeat(1000)}${'乙'.repeat(500)}` }] })
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-w-1' }], assistants: [{ text: '微信这一条' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text.slice(0, 1)), ['甲', '乙'])
    assert.deepEqual(harness.weixin.state.sends.map(send => send.text), ['微信这一条'])
    assert.ok(timeline.indexOf('weixin:start') >= 0, '微信那一片发了')
    assert.ok(timeline.indexOf('weixin:start') < timeline.indexOf('chat:甲:end'), '测试聊天的第一片还在发，微信那一片就发出了：两个对象互不等')
    assert.ok(timeline.indexOf('weixin:start') < timeline.indexOf('chat:乙:start'))
    assert.deepEqual(records, [])
})

test('前一批中途有片发失败：队立刻放，后一批马上发', async (t) => {
    const { harness } = await orderHarness(t)
    await sayOn(harness, 'chat', 'a-1', '说一句')
    await settle(harness.runtime)
    const accept = harness.account.state.sendImpl
    let calls = 0
    harness.account.state.sendImpl = async (request) => {
        calls += 1
        if (calls === 2) throw Object.assign(new Error('not sent'), { code: 'NOT_SENT', notSent: true })
        return accept(request)
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: `${'甲'.repeat(1000)}${'乙'.repeat(500)}` }] })
    delayMainTurnPlan(harness, 5)
    harness.chat.addTurn({ inputs: [{ rpcId: 'desk-1', text: '桌面上问一句' }], assistants: [{ text: '中枢这一轮' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text.slice(0, 1)), ['甲', '乙', '中'], '第二片没发出去，后面的批立刻接上')
    const rows = outgoingRows(harness)
    assert.equal(rows.find(row => row.text.startsWith('甲')).state, 'sent')
    assert.equal(rows.find(row => row.text.startsWith('乙')).state, 'failed')
    assert.equal(rows.find(row => row.text === '中枢这一轮').state, 'sent')
})

test('前一批卡住（平台的发送不返回）：过了 orderStallMs 后面的批照发，报 channels/send-order-timeout；之后正常放队报 resolved', async (t) => {
    const { harness, time, records } = await orderHarness(t, { runtime: { orderStallMs: 40, orderMaxHoldMs: 600_000 } })
    await sayOn(harness, 'chat', 'a-1', '说一句')
    await settle(harness.runtime)
    const stuck = deferred()
    const accept = harness.account.state.sendImpl
    let calls = 0
    harness.account.state.sendImpl = async (request) => {
        calls += 1
        if (calls === 1) await stuck.promise
        return accept(request)
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: `${'甲'.repeat(1000)}${'乙'.repeat(500)}` }] })
    delayMainTurnPlan(harness, 5)
    harness.chat.addTurn({ inputs: [{ rpcId: 'desk-1', text: '桌面上问一句' }], assistants: [{ text: '中枢这一轮' }] })
    const waking = harness.runtime.wake()
    // 断言失败也放开卡着的那片：不然关闭等它，整个文件挂住。
    try {
        await waitReal(() => harness.account.state.sends.length === 1, '第一批的第一片在发（卡着）')
        // 时钟往后走过停滞时限：等着的批接管这个对象的队。
        time.now += 50
        await waitReal(() => harness.account.state.sends.length === 2, '后面的批照发')
        const timeout = records.find(item => item.kind === 'channels/send-order-timeout' && item.data?.resolved !== true)
        assert.ok(timeout !== undefined, '报了一次 channels/send-order-timeout')
        assert.match(timeout.text, /测试聊天私聊/)
        assert.match(timeout.text, /第 0 轮回复/)
        assert.match(timeout.text, /卡住了/)
        assert.match(timeout.text, /后面还排着 \d+ 批/)
        assert.equal(timeout.data.subject, 'chat:owner-qa')
        await waitReal(() => records.some(item => item.kind === 'channels/send-order-timeout' && item.data?.resolved === true), '正常放队报 resolved')
    } finally {
        stuck.resolve()
    }
    await waking
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text.slice(0, 1)), ['甲', '中', '乙'], '被接管的那批之后再发片，排在新占队的批后面')
})

test('前一批一直有进展、但总占着超过 orderMaxHoldMs：后面的批照发并报', async (t) => {
    const { harness, time, records } = await orderHarness(t, { runtime: { orderStallMs: 100_000, orderMaxHoldMs: 40 } })
    await sayOn(harness, 'chat', 'a-1', '说一句')
    await settle(harness.runtime)
    slowdown(harness, 'chat', 10)
    // 六片，每片都发得出去、一直有进展。
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '甲'.repeat(5500) }] })
    delayMainTurnPlan(harness, 5)
    harness.chat.addTurn({ inputs: [{ rpcId: 'desk-1', text: '桌面上问一句' }], assistants: [{ text: '中枢这一轮' }] })
    const waking = harness.runtime.wake()
    await waitReal(() => harness.account.state.sends.length >= 1, '第一批开始发')
    for (let step = 0; step < 40 && harness.account.state.sends.length < 7; step += 1) {
        time.now += 20
        await new Promise(resolve => setTimeout(resolve, 5))
    }
    await waking
    const timeout = records.find(item => item.kind === 'channels/send-order-timeout' && item.data?.resolved !== true)
    assert.ok(timeout !== undefined, '总占着太久也报')
    assert.match(timeout.text, /占着这个对象太久了/)
    const texts = harness.account.state.sends.map(send => send.text)
    const at = texts.indexOf('中枢这一轮')
    assert.ok(at > 0 && at < 6, `后面的批在上一批发完之前就发了（第 ${at + 1} 片）`)
})

test('休息时段攒着的回复不挡别的批：时段结束前它没占队，另一批照常立即发', async (t) => {
    const { harness, time, records } = await orderHarness(t)
    time.now = bjAt(3, 0, 0, 11)
    // 这条只看攒着的批不占队。他说过话就算醒着、攒着的当场发另有用例，这里把醒着判定关掉。
    harness.core.provenance = { ...harness.core.provenance, userAwake: () => ({ awake: false }) }
    // 中枢自己的一轮（程序开的）：休息时段里攒到 8 点，不发。
    harness.chat.addTurn({ assistants: [{ text: '【后台一轮】攒着' }] })
    await settle(harness.runtime)
    assert.equal(harness.account.state.sends.length, 0, '攒着，还没发')
    // 对方在渠道上说一句：这一轮的回复照常立即发，不等攒着的那一轮。
    await sayOn(harness, 'chat', 'a-1', '还没睡')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '回你这一句' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['回你这一句'])
    assert.deepEqual(records, [])
})

test('留待对方下一条消息的片不占队：它还没发之前，别的批照常发', async (t) => {
    const { harness, time, records } = await orderHarness(t, { platforms: ['qq'] })
    await sayOn(harness, 'qq', 'm-1', '讲长一点')
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-1' }], assistants: [{ text: '甲'.repeat(4500) }] })
    await settle(harness.runtime)
    const deferred = () => outgoingRows(harness).filter(row => row.deferred === true && row.state === 'prepared')
    assert.equal(deferred().length, 1, '官方 QQ 的额度用完，剩下的一片留着')
    // 对方又说了一句，有了新的锚点：中枢自己的一轮（外部调用方开的）借它发，不等留着的那一片。
    time.now += 60_000
    await sayOn(harness, 'qq', 'm-2', '接着说')
    await settle(harness.runtime)
    delayMainTurnPlan(harness, 10)
    harness.chat.addTurn({ inputs: [{ rpcId: 'external:D1' }], assistants: [{ text: '中枢这一轮' }] })
    await settle(harness.runtime)
    const texts = harness.qq.state.sends.map(send => send.text.slice(0, 1))
    assert.ok(texts.includes('中'), '中枢那一轮发出去了：留着的那一片没挡住它')
    assert.ok(texts.indexOf('中') > 3, '排在原来那批的片后面，没有插进去')
    assert.equal(deferred().length, 0, '留着的那片在回复发完之后才接着发')
    assert.deepEqual(records, [])
})

test('中途发送赶上前面一批长回复：pushWaitMs 内没轮到就先回 queued，之后照常发出；给模型和语音去向的话里写着还没发出', async (t) => {
    const { harness, records } = await orderHarness(t, { runtime: { pushWaitMs: 20 } })
    await sayOn(harness, 'chat', 'a-1', '说一句')
    await settle(harness.runtime)
    slowdown(harness, 'chat', 30)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '甲'.repeat(1500) }] })
    const waking = harness.runtime.wake()
    await waitReal(() => harness.account.state.sends.length === 1, '第一批的第一片在发')
    const pushed = await harness.runtime.push({ sessionId: SESSION_ID, text: '中途插一句' })
    assert.deepEqual([pushed.status, pushed.platform], ['queued', 'chat'])
    assert.ok(pushed.waiting >= 1, '前面还排着批')
    await waking
    await waitReal(() => outgoingRows(harness).some(row => row.push === true && row.state === 'sent'), '排着的那次发送发出去了')
    const row = outgoingRows(harness).find(item => item.push === true && item.state === 'sent')
    assert.ok(Number.isSafeInteger(row.sentAt), '发出了就记 sentAt')
    assert.equal(row.text, '中途插一句')
    // 工具当时说了“发出结果稍后告诉你”：发出以后附一句给会话的下一轮。
    await waitReal(() => [...harness.core.attached.values()].some(item => item.key.startsWith('queued-push-')), '附了发出的提示')
    const done = [...harness.core.attached.values()].find(item => item.key.startsWith('queued-push-'))
    assert.equal(done.sessionId, SESSION_ID)
    assert.match(done.text, /之前回过“还没发出”的那次中途发送「中途插一句…」，排到以后已经发出 1 片，不用重发/)
    // 给模型看的话：看得出还没发出，不能写成“已发送”。
    assert.match(QUEUED_PUSH_TEXT, /还没发出/)
    assert.doesNotMatch(QUEUED_PUSH_TEXT, /已发送|已发出/)
    assert.deepEqual(records, [])
    // 语音去向的那句话同理：说清排在前面那条回复后面，会自己发。
    assert.match(QUEUED_VOICE_DETAIL, /稍后发出/)
    assert.doesNotMatch(QUEUED_VOICE_DETAIL, /已发送|已发出/)
})

test('中途发送轮到了但平台发得慢：pushReturnMs 到了还没发完就先回 sending（带编号），之后发出照样告诉会话；给模型的话写着还在发、不要重发', async (t) => {
    const { harness, records } = await orderHarness(t, { runtime: { pushReturnMs: 30 } })
    await sayOn(harness, 'chat', 'a-1', '说一句')
    await settle(harness.runtime)
    // 没有排在别人后面：一交给平台就要 80 毫秒才确认（像发一个大文件）。
    slowdown(harness, 'chat', 80)
    const pushed = await harness.runtime.push({ sessionId: SESSION_ID, text: '文件发你' })
    assert.deepEqual([pushed.status, pushed.platform], ['sending', 'chat'])
    const row = () => outgoingRows(harness).find(item => item.push === true)
    assert.equal(pushed.pushId, `push:${SESSION_ID}:${row().bindingId}:${row().endSeq}`, '编号和经历库里这次中途发送的条目一致')
    await waitReal(() => row().state === 'sent', '后台接着发完了')
    await waitReal(() => [...harness.core.attached.values()].some(item => item.key.startsWith('queued-push-')), '附了发出的提示')
    const done = [...harness.core.attached.values()].find(item => item.key.startsWith('queued-push-'))
    assert.match(done.text, /之前回过“还在发”的那次中途发送「文件发你…」，已经发出 1 片，不用重发/)
    assert.equal(harness.account.state.sends.length, 1, '只发了一次')
    assert.deepEqual(records, [])
    const text = sendingPushText(pushed.pushId)
    assert.match(text, /已交给渠道，还在发/)
    assert.match(text, /不要重发/)
    assert.ok(text.includes(pushed.pushId))
    assert.doesNotMatch(text, /已发送|已发出|超时|失败/)
    // 发得快的照旧等发完、照实返回。
    const quick = await orderHarness(t)
    await sayOn(quick.harness, 'chat', 'a-1', '说一句')
    await settle(quick.harness.runtime)
    const sent = await quick.harness.runtime.push({ sessionId: SESSION_ID, text: '马上到' })
    assert.deepEqual([sent.status, sent.sent], ['sent', 1])
})

test('渠道关闭时排着的批都放掉，不挂住关闭', async (t) => {
    const { harness } = await orderHarness(t)
    await sayOn(harness, 'chat', 'a-1', '说一句')
    await settle(harness.runtime)
    slowdown(harness, 'chat', 30)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '甲'.repeat(1500) }] })
    delayMainTurnPlan(harness, 5)
    harness.chat.addTurn({ inputs: [{ rpcId: 'desk-1', text: '桌面上问一句' }], assistants: [{ text: '中枢这一轮' }] })
    const waking = harness.runtime.wake().catch(() => {})
    await waitReal(() => harness.account.state.sends.length === 1, '第一批在发')
    const closed = harness.runtime.close().then(() => 'closed')
    const first = await Promise.race([closed, new Promise(resolve => setTimeout(() => resolve('timeout'), 3000))])
    assert.equal(first, 'closed', '关闭等到排着的批放掉就结束了')
    await waking
})

test('改道：插的说明和改道的那片是一批，两片之间不放同一对象上别的批插进来', async (t) => {
    const file = await routeFile('大纲.md', '# 大纲\n')
    const h = await rejectHarness(t)
    // 对方先在微信、再在测试聊天上说了话；回微信那一句的一轮等会儿才有。
    await h.bothSaid()
    h.script('ok', 'fail')
    // 微信的第一片（插的说明）发得慢：它还在发时，回微信那一句的一轮来了。
    const started = []
    const accept = h.harness.weixin.state.sendImpl
    h.harness.weixin.state.sendImpl = async (request) => {
        started.push(request.text)
        if (started.length === 1) await new Promise(resolve => setTimeout(resolve, 80))
        return accept(request)
    }
    h.harness.chat.addTurn({ inputs: [{ rpcId: 'req-a-1' }], assistants: [{ text: '大纲在这里' }], presented: [file] })
    const waking = h.harness.runtime.wake()
    await waitReal(() => started.length === 1, '插的说明在发')
    h.harness.chat.addTurn({ inputs: [{ rpcId: 'req-w-1' }], assistants: [{ text: '微信这一轮' }] })
    const again = h.harness.runtime.wake()
    await Promise.all([waking, again])
    await settle(h.harness.runtime)
    await settle(h.harness.runtime)
    assert.deepEqual(h.harness.weixin.state.sends.map(send => send.text), ['（测试聊天没发出去，下面这个文件改从微信发。）', file, '微信这一轮'])
})

/** 回复语言核对：用户本人在桌面上打的一句话（`source` 带请求号和说话人，没有渠道路过的 `via`）。 */
const desktopSays = (key, text) => ({ rpcId: key, text, source: { kind: 'user', rpcId: key, principal: { kind: 'owner' } } })

/** 回复语言核对：程序放进会话的一句话（经渠道的 `via`，说话人是程序）。 */
const programSays = (key, text) => ({ rpcId: key, text, source: { kind: 'user', rpcId: key, speakerOrigin: 'host', speaker: { kind: 'program', plugin: 'demo-work' }, via: { exit: 'qq', label: '示例聊天' } } })

test('回复语言核对：latestUserLanguage 从会话记录往回找用户本人最近一条看得出语言的消息，程序放进来的不算', async (t) => {
    const harness = await createHarness({})
    t.after(async () => {
        await harness.runtime.close()
    })
    harness.chat.addTurn({ inputs: [desktopSays('desk-demo-1', '帮我把构建日志看一眼')], assistants: [{ text: '好' }] })
    harness.chat.addTurn({ inputs: [programSays('work-demo-1', 'the scheduled job finished, see the log')], assistants: [{ text: '收到' }] })
    // 没有请求号的那条：出处认不出是谁说的，也不算用户本人。
    harness.chat.addTurn({ inputs: [{ rpcId: 'work-demo-2', text: 'nothing to report, all green', source: { kind: 'user' } }], assistants: [{ text: '收到' }] })
    assert.equal(await harness.runtime.latestUserLanguage(SESSION_ID), 'cjk', '程序放进来、没有请求号的都不算，往前找到桌面上那句中文')
})

test('回复语言核对：latestUserLanguage 最近一条是用户本人的英文时交 latin', async (t) => {
    const harness = await createHarness({})
    t.after(async () => {
        await harness.runtime.close()
    })
    harness.chat.addTurn({ inputs: [desktopSays('desk-demo-2', '先看看构建日志')], assistants: [{ text: '好' }] })
    harness.chat.addTurn({ inputs: [desktopSays('desk-demo-3', 'please check the build log again')], assistants: [{ text: '好' }] })
    assert.equal(await harness.runtime.latestUserLanguage(SESSION_ID), 'latin', '最近一条是用户本人的英文')
})

test('回复语言核对：latestUserLanguage 跳过看不出语言的短消息，接着往前找', async (t) => {
    const harness = await createHarness({})
    t.after(async () => {
        await harness.runtime.close()
    })
    harness.chat.addTurn({ inputs: [desktopSays('desk-demo-4', '先看看构建日志')], assistants: [{ text: '好' }] })
    harness.chat.addTurn({ inputs: [desktopSays('desk-demo-5', 'ok')], assistants: [{ text: '好' }] })
    assert.equal(await harness.runtime.latestUserLanguage(SESSION_ID), 'cjk', '“ok”看不出语言，继续往前找')
})

test('回复语言核对：latestUserLanguage 不算渠道代为放进来的等待到期提醒', async (t) => {
    const harness = await createHarness({})
    t.after(async () => {
        await harness.runtime.close()
    })
    // 收件表里这一行的平台消息身份带提醒前缀：渠道自己放进来的，不是对方在平台上发的原件。
    const nudgeRequestId = 'channel-relay:1:demo-nudge-1'
    await harness.tables.domain.table('incoming').put('incoming-demo-nudge-1', {
        bindingId: 'binding-demo-1',
        platformMessageId: `${NUDGE_ID_PREFIX}3:17`,
        platform: 'qq',
        accountId: 'account-demo',
        conversationId: 'owner-demo',
        senderId: 'owner-demo',
        fingerprint: 'a'.repeat(64),
        text: '（还在等你回复）',
        anchorKey: 'm-demo-1',
        state: 'accepted',
        requestId: nudgeRequestId,
        nativeMessageId: 'native-demo-nudge-1',
        nativeSeq: 2,
        createdAt: 1000,
    })
    harness.chat.addTurn({ inputs: [desktopSays('desk-demo-6', '先看看构建日志')], assistants: [{ text: '好' }] })
    // 这条的出处写成桌面（说话人是用户、没有 `via`）：拦下它的是收件行，不是出处。
    harness.chat.addTurn({
        inputs: [desktopSays(nudgeRequestId, 'the build is still running, nothing to report yet')],
        assistants: [{ text: '收到' }],
    })
    assert.equal(await harness.runtime.latestUserLanguage(SESSION_ID), 'cjk', '渠道代为放进来的那条不算用户本人说的')
})

/** 回复结算用的渠道输入夹具：类别由假核心明确给出，不从测试正文猜。 */
async function replyHarness(t, runtime = {}) {
    const harness = await createHarness({
        seed: async ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime,
    })
    t.after(() => harness.runtime.close())
    await settle(harness.runtime)
    await listenOptions(harness.qq.state).onMessage(
        { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: 'm-core', text: '看核心结果' },
        anchorOf('m-core'),
    )
    await settle(harness.runtime)
    return harness
}

test('类别：空轮 silent 发固定说明；普通 silent 不发；wait 登记等待，open 不登记', async (t) => {
    const harness = await replyHarness(t, { waitTimeoutMs: 60_000 })
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'silent' } })
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), [NO_TEXT_NOTE])
    const batches = extractReplyBatches(harness.chat.state.events, harness.chat.state.surfaceEvents, incomingRows(harness).map(([, row]) => row), { original, replyOf: () => ({ kind: 'silent' }) })
    assert.equal(batches[0].noText, true)
    assert.equal(batches[0].replyKind, 'silent')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }] })
    await settle(harness.runtime)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'open' }, assistants: [{ text: '[等待]' }] })
    harness.chat.append('turn/start', { turn: 99 })
    const readReply = harness.core.replyOf.bind(harness.core)
    harness.core.replyOf = async (id, turn, events) => {
        assert.notEqual(turn, 99, '还没有结束的轮不调用核心，查表才交 open')
        return readReply(id, turn, events)
    }
    await settle(harness.runtime)
    assert.equal(outgoingRows(harness).filter(row => row.kind === 'wait').length, 0)
    assert.equal(harness.qq.state.sends.length, 1, 'silent、open 不发')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'wait' }, assistants: [{ text: '这不是等待标记' }] })
    await settle(harness.runtime)
    const waits = outgoingRows(harness).filter(row => row.kind === 'wait')
    assert.equal(waits.length, 1)
    assert.equal(waits[0].waitState, 'waiting')
    assert.equal(harness.qq.state.sends.length, 1)
})

test('withheld 发核心说明与交付文件，silent 带文件只发文件，草稿不发', async (t) => {
    const harness = await replyHarness(t)
    const dir = await mkdtemp(join(tmpdir(), 'channel-core-files-'))
    const file = join(dir, '交付.md')
    await writeFile(file, '# 核心交付\n')
    const notice = '（核心扣下了正文。）'
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'withheld', notice, disposition: 'unresolved' }, assistants: [{ text: '草稿不能发' }, { text: '[照发]' }], presented: [file] })
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => send.file?.name ?? send.text), [notice, '交付.md'])
    assert.equal(Buffer.from(harness.qq.state.sends[1].file.bytes).toString(), '# 核心交付\n')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'silent' }, assistants: [{ text: '仍然不是定稿' }], presented: [file] })
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => send.file?.name ?? send.text), [notice, '交付.md', '交付.md'])
})

test('reply 即使正文是等待标记也照发，截断说明取核心；unavailable 不发事件草稿', async (t) => {
    const harness = await replyHarness(t)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'reply', text: '[等待]', truncated: true }, assistants: [{ text: '被截断的草稿' }], endKind: 'max-tokens' })
    await settle(harness.runtime)
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), ['[等待]\n\n（回复到了长度上限，后面被截断了。）'])
    assert.equal(outgoingRows(harness).some(row => row.kind === 'wait'), false)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'unavailable', cause: 'record-incomplete' }, assistants: [{ text: '没有定稿的原文' }] })
    await settle(harness.runtime)
    assert.equal(harness.qq.state.sends.length, 1)
})

test('回复表任一轮读取失败，整份 cut 不用；稍后自动叫醒重读完整表', async (t) => {
    const harness = await replyHarness(t, { cutRetryWakeMs: 30 })
    const first = harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], assistants: [{ text: '第一轮定稿' }] })
    const second = harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], assistants: [{ text: '第二轮定稿' }] })
    const readReply = harness.core.replyOf.bind(harness.core)
    const seen = []
    let broken = true
    harness.core.replyOf = async (id, turn, events) => {
        seen.push({ turn, events })
        if (broken && turn === second.turn) throw new Error('development_fake 回复读取失败')
        return readReply(id, turn, events)
    }
    await harness.runtime.wake()
    assert.equal(harness.qq.state.sends.length, 0, '第一轮读成功也不能先发')
    assert.equal(outgoingRows(harness).length, 0, '半张表不生成投递')
    assert.equal(harness.core.reports.filter(row => row.kind === 'channels/reply-unreadable').length, 1)
    assert.deepEqual(seen.map(item => item.turn), [first.turn, second.turn])
    assert.equal(seen[0].events, seen[1].events, '同份表所有核心调用共用 cut.events')
    broken = false
    await waitReal(() => harness.qq.state.sends.length === 2, '取不到快照的定时叫醒重读')
    assert.deepEqual(harness.qq.state.sends.map(send => send.text), ['第一轮定稿', '第二轮定稿'])
})

test('发送前尾部变化后重新构建回复表，新表改为 withheld 就不能发旧定稿', async (t) => {
    const harness = await replyHarness(t)
    const item = harness.chat.addTurn({ inputs: [{ rpcId: 'req-m-core' }], reply: { kind: 'reply', text: '核心旧定稿' }, assistants: [{ text: '事件草稿' }, { text: '[照发]' }] })
    const snapshots = []
    const readReply = harness.core.replyOf.bind(harness.core)
    harness.core.replyOf = async (id, turn, events) => {
        snapshots.push(events)
        if (events.some(event => event.type === 'session/marker')) return { kind: 'withheld', notice: '新快照已经扣下', disposition: 'unresolved' }
        return readReply(id, turn, events)
    }
    const final = armFinalOwnerGate(harness)
    const pending = harness.runtime.wake()
    await waitFor(() => final.state.held, '发送前 owner 核对')
    harness.chat.append('session/marker', { note: 'new snapshot' })
    final.gate.resolve()
    await pending
    assert.equal(harness.qq.state.sends.length, 0)
    assert.ok(snapshots.some(events => events.at(-1).seq === item.endSeq))
    assert.ok(snapshots.some(events => events.at(-1).seq > item.endSeq), '复核真的读了新表，不沿用旧表')
    assert.equal(outgoingRows(harness)[0].errorCode, 'SOURCE_CHANGED')
})

test('被挡的群回复只转核心定稿或扣留说明，事件草稿与照发标记不进转交正文', async (t) => {
    const { harness, project } = await groupHarness(t)
    await fromGroup(harness, 'g-1', '先接上')
    await settle(harness.runtime)
    for (const reply of [{ kind: 'reply', text: '核心最后定稿' }, { kind: 'withheld', notice: '核心扣留说明', disposition: 'unresolved' }]) {
        const item = project.addTurn({ inputs: [{ rpcId: 'req-g-1', text: '桌面改过的输入' }], assistants: [{ text: '不该转交的草稿' }, { text: '[照发]' }], reply, presented: ['D:/交付/正文.md'] })
        project.state.events.at(-1).time = Date.now() + 60_000
        await settle(harness.runtime)
        const notice = harness.core.delivered.find(row => row.key?.endsWith(`-${item.endSeq}`))?.text ?? ''
        assert.ok(notice.includes(reply.text ?? reply.notice))
        assert.ok(notice.includes('D:/交付/正文.md'))
        assert.doesNotMatch(notice, /不该转交的草稿|\[照发\]/)
    }
})

test('planTurn 从快照取 reply、withheld、silent 文件和 wait，保留去向规则', async (t) => {
    const time = { now: bjAt(14, 0, 0, 11) }
    const { harness, fromQa, turn } = await mainTurnHarness(t, { time })
    await fromQa('a-1', '先接上')
    const dir = await mkdtemp(join(tmpdir(), 'channel-plan-core-'))
    const file = join(dir, '定稿.md')
    await writeFile(file, '交付内容')
    await turn({ reply: { kind: 'reply', text: '核心定稿' }, assistants: [{ text: '事件里是草稿' }], route: { to: 'exit' } })
    await turn({ reply: { kind: 'withheld', notice: '核心扣留说明', disposition: 'unresolved' }, assistants: [{ text: '[照发]' }], presented: [file], route: { to: 'exit' } })
    await turn({ reply: { kind: 'silent' }, assistants: [{ text: '不能发的过程' }], presented: [file], route: { to: 'exit' } })
    await turn({ reply: { kind: 'wait' }, assistants: [{ text: '核心要求等用户' }], route: { to: 'exit' } })
    await turn({ reply: { kind: 'reply', text: '去向禁止外发' }, assistants: [{ text: '[等待]' }], route: { to: 'none' } })
    await turn({ reply: { kind: 'open' }, assistants: [{ text: '[等待]' }], route: { to: 'exit' } })
    assert.deepEqual(harness.account.state.sends.map(send => send.file?.name ?? send.text), ['核心定稿', '核心扣留说明', '定稿.md', '定稿.md'])
    assert.ok(harness.account.state.sends.every(send => send.anchor.messageId === 'a-1'))
    assert.equal(outgoingRows(harness).some(row => row.kind === 'wait'), false, '没有渠道输入的 wait 保留原先不投递、不借旧输入登记等待的规则')
    assert.equal([...harness.tables.maps.main_turns.values()].some(row => row.turn === 5 && row.state === 'skipped'), false, 'open 不定成永久跳过')
})

test('sending、prepared 和 unknown 都算结果不明，零项不写，全送达保留旧说法', () => {
    const entry = states => heldSentEntryOf({ sessionId: SESSION_ID, turn: 0, endSeq: 4, at: 1000 }, states.map(state => ({ state })), { label: '测试渠道', timeZone: 'Asia/Shanghai' }).text
    assert.match(entry(['sent', 'failed', 'unknown', 'sending', 'prepared']), /5 片里送达 1 片、失败 1 片、结果不明 3 片。$/)
    assert.match(entry(['sending']), /1 片里结果不明 1 片。$/)
    assert.match(entry(['failed']), /1 片里失败 1 片。$/)
    assert.match(entry(['sent', 'sent']), /发出了 2 片。$/)
})

test('改道那片结果不明，不能按原片的 failed 记成失败', async (t) => {
    const time = { now: bjAt(1, 0, 0, 11) }
    const entries = []
    const { harness, fromQa, fromWeixin, turn } = await mainTurnHarness(t, { time, pushed: entry => entries.push(entry) })
    await fromWeixin('w-1', '留个微信锚点')
    await fromQa('a-1', '睡前说一句')
    time.now = bjAt(1, 31, 0, 11)
    await turn({ assistants: [{ text: '到点后需要改道' }], route: { to: 'exit' } })
    harness.account.state.sendImpl = async () => { throw Object.assign(new Error('development_fake 确定没发出'), { notSent: true }) }
    harness.weixin.state.sendImpl = async () => { throw new Error('development_fake 改道结果不明') }
    time.now = bjAt(8, 10, 0, 11)
    await settle(harness.runtime)
    const entry = entries.find(row => row.kind === '到点发出')
    assert.match(entry?.text ?? '', /1 片里结果不明 1 片。$/)
    assert.doesNotMatch(entry.text, /失败/)
})

for (const unknown of [false, true]) {
    test(`到点发出的实际投递统计：部分送达、${unknown ? '结果不明单列' : '其余确定失败'}`, async (t) => {
        const time = { now: bjAt(1, 0, 0, 11) }
        const entries = []
        const { harness, fromQa, turn } = await mainTurnHarness(t, { time, platforms: ['chat'], pushed: entry => entries.push(entry) })
        await fromQa('a-1', '睡前说一句')
        time.now = bjAt(1, 31, 0, 11)
        await turn({ assistants: [{ text: '甲'.repeat(2000) }], route: { to: 'exit' } })
        const accept = harness.account.state.sendImpl
        let sent = 0
        harness.account.state.sendImpl = async request => {
            if (sent++ === 0) return accept(request)
            throw Object.assign(new Error('development_fake 发送结果'), unknown ? {} : { notSent: true })
        }
        time.now = bjAt(8, 10, 0, 11)
        await settle(harness.runtime)
        const entry = entries.find(row => row.kind === '到点发出')
        assert.ok(entry)
        assert.match(entry.text, unknown ? /2 片里送达 1 片、结果不明 1 片。$/ : /2 片里送达 1 片、失败 1 片。$/)
        assert.doesNotMatch(entry.text, unknown ? /失败/ : /结果不明/)
    })
}

/** development_fake：二进制附件之后的文本附件按文字发，形成文字、文件、文字、文字的最终回复。 */
async function stoppedReplyFiles(t, { extra = false } = {}) {
    const file = await sizedRouteFile(t, 'clip.mp4', 8)
    const tail = await sizedRouteFile(t, '第三片说明.md', 1)
    const body = '第四片内容'.padEnd(extra ? 1000 : 995, '甲')
    await writeFile(tail, `${body}${extra ? '第五片内容' : ''}`)
    return { file, tail, third: '第三片说明.md：\n\n', fourth: body }
}

test('停批：最终回复文件被删，后面的普通片记确定没发出并逐片提示', async (t) => {
    const { file, tail, third, fourth } = await stoppedReplyFiles(t)
    const { harness, fromQa, notice } = await sizeHarness(t)
    harness.account.platform.maxBytes = { file: 16 }
    let removed = false
    harness.tables.hooks.beforePut = async (table, key, row) => {
        if (table !== 'outgoing' || row.kind !== 'file' || row.state !== 'prepared' || removed) return
        removed = true
        await rm(file)
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-size-a' }], assistants: [{ text: '第一片文字' }], presented: [file, tail] })
    await settle(harness.runtime)
    const rows = outgoingRows(harness).sort((a, b) => a.partIndex - b.partIndex)
    assert.equal(removed, true)
    assert.deepEqual([rows[1].state, rows[1].errorCode], ['failed', 'FILE_NOT_FOUND'])
    assert.equal(rows.length, 4, '第 3、4 片也必须留下投递记录')
    assert.deepEqual(rows.slice(2).map(row => [row.partIndex, row.partCount, row.state, row.errorCode, row.receipt, row.text]), [
        [2, 4, 'failed', 'BATCH_STOPPED', null, third],
        [3, 4, 'failed', 'BATCH_STOPPED', null, fourth],
    ])
    assert.ok(rows.slice(2).every(row => typeof row.failedAt === 'number'))
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['第一片文字'])
    await fromQa('stopped-a-next')
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-stopped-a-next' }], assistants: [{ text: '下一轮回复' }] })
    await settle(harness.runtime)
    assert.deepEqual(harness.account.state.sends.map(send => send.text), ['第一片文字', '下一轮回复'])
    assert.match(notice(), /从第 2 片起没有送到：第 2 片 FILE_NOT_FOUND，后面的片因此没发/)
    assert.match(notice(), /第 2 片：文件「clip\.mp4」/)
    assert.match(notice(), /第 3 片：「第三片说明\.md/)
    assert.match(notice(), /第 4 片：「第四片内容/)
    assert.doesNotMatch(notice(), /后面还有 \d+ 片没发出去/)
})

test('停批：平台拒收且不能改道或留待，后面的片记 BATCH_STOPPED 并逐片提示', async (t) => {
    const { harness, notice } = await sizeHarness(t)
    const texts = ['第一片文字'.padEnd(1000, '甲'), '第二片被拒'.padEnd(1000, '乙'), '第三片未发'.padEnd(1000, '丙'), '第四片未发']
    const accept = harness.account.state.sendImpl
    let calls = 0
    harness.account.state.sendImpl = async request => {
        if (++calls === 2) throw REJECTED()
        return accept(request)
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-size-a' }], assistants: [{ text: texts.join('') }] })
    await settle(harness.runtime)
    const rows = outgoingRows(harness).sort((a, b) => a.partIndex - b.partIndex)
    assert.deepEqual([rows[1].state, rows[1].errorCode], ['failed', 'SEND_REJECTED'])
    assert.equal(rows.length, 4, '平台拒收停批也要记录后面的两片')
    assert.deepEqual(rows.slice(2).map(row => [row.state, row.errorCode, row.text]), texts.slice(2).map(text => ['failed', 'BATCH_STOPPED', text]))
    assert.equal(calls, 2, '后两片不再调用平台')
    assert.equal(rows.some(row => row.reroutedTo !== undefined || row.deferred === true), false)
    assert.match(notice(), /从第 2 片起没有送到：第 2 片 SEND_REJECTED，后面的片因此没发/)
    assert.match(notice(), /第 2 片：「第二片被拒/)
    assert.match(notice(), /第 3 片：「第三片未发/)
    assert.match(notice(), /第 4 片：「第四片未发/)

    // 直接发送或拒收后改道结果不明：触发片保留旧“不明”说法，后面的片确定没发；一批最多展示十片。
    for (const reroute of [false, true]) {
        const h = await sizeHarness(t, { weixin: reroute })
        const parts = Array.from({ length: 12 }, (_, index) => `内容第${index + 1}片`.padEnd(1000, '甲'))
        const acceptOne = h.harness.account.state.sendImpl
        let attempts = 0
        h.harness.account.state.sendImpl = async request => {
            if (++attempts !== 2) return acceptOne(request)
            if (reroute) throw REJECTED()
            throw new Error('development_fake 发送结果不明')
        }
        h.harness.weixin.state.sendImpl = async () => { throw new Error('development_fake 改道结果不明') }
        h.harness.chat.addTurn({ inputs: [{ rpcId: 'req-size-a' }], assistants: [{ text: parts.join('') }] })
        await settle(h.harness.runtime)
        const stopped = outgoingRows(h.harness).filter(row => row.errorCode === 'BATCH_STOPPED')
        assert.equal(stopped.length, 10)
        assert.ok(stopped.every(row => row.state === 'failed' && row.receipt === null))
        assert.equal(attempts, 2)
        const [certain, unsure] = h.notice().split('（渠道提示，不是对方说的：下面这些发出后没等到确认')
        assert.match(certain, /第 2 片结果不明，后面的片因此没发/)
        assert.match(certain, /第 3 片：「内容第3片/)
        assert.doesNotMatch(certain, /  - 第 2 片：/)
        assert.equal((certain.match(/  - 第 \d+ 片：/g) ?? []).length, 9)
        assert.match(certain, /另有 1 片/)
        assert.match(unsure, /可能已经送到对方手机[\s\S]*第 \d+ 轮回复（测试聊天，结果不明）：「内容第2片/)
    }
})

test('停批：没发出的片不带“改了发法”的说明，提示里不说“只发了位置”', async (t) => {
    const file = await sizedRouteFile(t, 'clip.mp4', 8)
    const big = await sizedRouteFile(t, 'big.bin', 32)
    const { harness, notice } = await sizeHarness(t)
    harness.account.platform.maxBytes = { file: 16 }
    let removed = false
    harness.tables.hooks.beforePut = async (table, key, row) => {
        if (table !== 'outgoing' || row.kind !== 'file' || row.state !== 'prepared' || removed) return
        removed = true
        await rm(file)
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-size-a' }], assistants: [{ text: '第一片文字' }], presented: [file, big] })
    await settle(harness.runtime)
    const stopped = outgoingRows(harness).filter(row => row.errorCode === 'BATCH_STOPPED')
    assert.equal(stopped.length, 1, '超限文件改成的位置文字排在被删的文件后面，停批时记成没发出')
    assert.match(stopped[0].text, /文件在电脑上/)
    assert.equal('routeNote' in stopped[0], false, '没发出的片不能带“只发了位置”的说明')
    assert.match(notice(), /从第 2 片起没有送到/)
    assert.doesNotMatch(notice(), /只发了它在电脑上的位置/)
})

test('停批：第 2 片发送前关闭，尾两片记失败，重启不发并逐片提示', async (t) => {
    const { harness } = await sizeHarness(t)
    const texts = ['第一片文字'.padEnd(1000, '甲'), '第二片关闭'.padEnd(1000, '乙'), '第三片未发'.padEnd(1000, '丙'), '第四片未发']
    const gate = deferred()
    let blocked = false
    harness.tables.hooks.beforePut = async (table, key, row) => {
        if (table !== 'outgoing' || row.partIndex !== 1 || row.state !== 'sending' || blocked) return
        blocked = true
        await gate.promise
    }
    // 断言失败也放开持久窗口，否则 close 会一直等这次发送。
    t.after(() => gate.resolve())
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-size-a' }], assistants: [{ text: texts.join('') }] })
    const waking = harness.runtime.wake()
    await waitFor(() => blocked, '第 2 片 sending 意图持久窗口')
    const closing = harness.runtime.close()
    gate.resolve()
    await waking
    await closing
    const rows = outgoingRows(harness).sort((a, b) => a.partIndex - b.partIndex)
    assert.deepEqual([rows[1].state, rows[1].errorCode], ['failed', 'RUNTIME_CLOSED'])
    assert.equal(rows.length, 4, '关闭中停批也要记录第 3、4 片')
    assert.deepEqual(rows.slice(2).map(row => [row.state, row.errorCode, row.receipt, row.text]),
        texts.slice(2).map(text => ['failed', 'BATCH_STOPPED', null, text]))
    assert.deepEqual(harness.account.state.sends.map(send => send.text), [texts[0]])

    const reopened = await createHarness({ account: true, tables: harness.tables, credentials: harness.credentials, chat: harness.chat })
    t.after(() => reopened.runtime.close())
    await settle(reopened.runtime)
    await reopened.runtime.wake()
    assert.equal(reopened.account.state.sends.length, 0, '同一份存储重启后也不能发第 3、4 片')
    const notice = reopened.core.noticeOf(SESSION_ID) ?? ''
    assert.match(notice, /第 2 片 RUNTIME_CLOSED/)
    assert.match(notice, /第 2 片：「第二片关闭/)
    assert.match(notice, /第 3 片：「第三片未发/)
    assert.match(notice, /第 4 片：「第四片未发/)
})

test('停批：同批文件读取失败，按能力改道但未发送的文件也记失败，不谎报改道发出', async (t) => {
    const broken = await sizedRouteFile(t, '读不出的.bin', 8)
    const detour = await sizedRouteFile(t, '改道文件.bin', 32)
    const { harness, notice } = await sizeHarness(t, { weixin: true })
    harness.account.platform.maxBytes = { file: 16 }
    harness.weixin.platform.maxBytes = { file: 64 }
    let removed = false
    harness.tables.hooks.beforePut = async (table, key, row) => {
        if (table !== 'outgoing' || row.text !== broken || row.state !== 'prepared' || removed) return
        removed = true
        await rm(broken)
    }
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-size-a' }], assistants: [{ text: '第一片文字' }], presented: [detour, broken] })
    await settle(harness.runtime)
    assert.equal(removed, true)
    assert.equal(harness.weixin.state.sends.length, 0, '停批时不发改道片')
    const row = outgoingRows(harness).find(row => row.detour === true && row.text === detour)
    assert.ok(row, '没有发出的改道文件也必须有记录')
    assert.deepEqual([row.state, row.errorCode, row.receipt, row.kind], ['failed', 'BATCH_STOPPED', null, 'file'])
    assert.equal('routeNote' in row, false, '没发出去就不能带“改经微信发出”的说明')
    assert.equal(typeof row.failedAt, 'number')
    assert.ok(notice().includes('- 改经这个渠道发的片（微信）：文件「改道文件.bin」，所属的那批回复停了，这一片没发。'))
    assert.doesNotMatch(notice(), /改经.*发出/)
    assert.doesNotMatch(notice().split('\n').find(line => line.includes('改经这个渠道发的片')) ?? '', /第 0 轮回复/)
})

/** development_fake：测试聊天只收文件，不能替微信发被拒的文字。 */
async function heldBatchProbe(t, { detour = false } = {}) {
    const { harness, time } = await orderHarness(t, { platforms: detour ? ['chat', 'weixin'] : ['weixin'] })
    if (detour) {
        harness.account.platform.sends = ['file']
        harness.weixin.platform.maxBytes = { file: 16 }
        await sayOn(harness, 'chat', 'mock-file-anchor', '测试文件入口')
        await settle(harness.runtime)
    }
    const file = detour ? await sizedRouteFile(t, '留待批改道.bin', 32) : null
    const texts = ['第一片先到'.padEnd(1000, '甲'), '第二片留待'.padEnd(1000, '乙'), '第三片留待']
    await sayOn(harness, 'weixin', 'mock-held-start', '测试主入口')
    await settle(harness.runtime)
    const received = []
    const accept = harness.weixin.state.sendImpl
    harness.weixin.state.sendImpl = async request => {
        if (request.anchor.messageId === 'mock-held-start' && request.text === texts[1]) throw REJECTED()
        received.push({ text: request.text, anchor: request.anchor.messageId })
        return accept(request)
    }
    assert.equal(harness.account.state.sends.length, 0)
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-mock-held-start' }], assistants: [{ text: texts.join('') }], presented: file === null ? [] : [file] })
    await settle(harness.runtime)
    assert.deepEqual(received.map(row => row.text), [texts[0]])
    assert.deepEqual(outgoingRows(harness).filter(row => row.deferred === true && row.state === 'prepared').map(row => row.text), texts.slice(1), '拒收的片和尾片都先留待')
    const resume = async () => {
        time.now += 60_000
        await sayOn(harness, 'weixin', 'mock-held-next', '测试补发入口')
        await settle(harness.runtime)
        harness.chat.addTurn({ inputs: [{ rpcId: 'req-mock-held-next' }], assistants: [{ text: '下一条回复' }] })
        await settle(harness.runtime)
        assert.equal(outgoingRows(harness).filter(row => row.deferred === true && row.state === 'prepared').length, 0, '下一条消息回完，留待片已全部接着发完')
        await settle(harness.runtime)
    }
    return { harness, received, texts, resume }
}

test('微信尾片以停批指针关联留待，补发一次且同批改道文件照发', async (t) => {
    const { harness, received, texts, resume } = await heldBatchProbe(t, { detour: true })
    await resume()
    const tail = outgoingRows(harness).find(row => row.text === texts[2] && row.partIndex === 2)
    const held = harness.tables.maps.outgoing.get(tail?.reroutedTo)
    assert.deepEqual([tail?.state, tail?.errorCode, held?.text, held?.state], ['failed', 'BATCH_STOPPED', texts[2], 'sent'])
    assert.equal(harness.weixin.state.sends.filter(send => send.text === texts[2]).length, 1)
    assert.deepEqual(received.map(row => [texts.indexOf(row.text) + 1, row.anchor]), [
        [1, 'mock-held-start'], [0, 'mock-held-next'], [2, 'mock-held-next'], [3, 'mock-held-next'],
    ], '原批各片只送达一次，不再用旧锚点把留待尾片发第二遍（0 是下一条回复）')
    assert.deepEqual(harness.account.state.sends.map(send => send.file?.name), ['留待批改道.bin'])
})

test('微信拒收后仍在留待的片不会提示重新发', async (t) => {
    const { harness } = await heldBatchProbe(t)
    await settle(harness.runtime)
    assert.doesNotMatch(harness.core.noticeOf(SESSION_ID) ?? '', /需要的话重新发/)
})

test('休息时段的回复留待时等结果，补发后只记一次已发经历', async (t) => {
    const time = { now: bjAt(1, 0, 0, 11) }
    const entries = []
    const { harness, fromWeixin, turn } = await mainTurnHarness(t, { time, platforms: ['weixin'], pushed: entry => entries.push(entry) })
    await fromWeixin('mock-quiet-start')
    time.now = bjAt(1, 31, 0, 11)
    const texts = ['到点回复'.padEnd(1000, '甲'), '等补发的文字'.padEnd(1000, '乙'), '等补发的尾片']
    await turn({ inputs: [{ rpcId: 'external:mock-quiet' }], assistants: [{ text: texts.join('') }] })
    assert.equal(harness.weixin.state.sends.length, 0, '休息时段先攒着')
    const accept = harness.weixin.state.sendImpl
    harness.weixin.state.sendImpl = async request => {
        if (request.text === texts[1]) throw REJECTED()
        return accept(request)
    }
    time.now = bjAt(8, 10, 0, 11)
    await settle(harness.runtime)
    assert.deepEqual(outgoingRows(harness).filter(row => row.deferred === true && row.state === 'prepared').map(row => row.text), texts.slice(1))
    const experiences = () => entries.filter(entry => entry.kind === '到点发出')
    assert.deepEqual(experiences().map(entry => entry.text), [], '留待片还没发时不记经历')

    const receipt = deferred()
    harness.weixin.state.sendImpl = async request => {
        if (request.text === texts[1]) await receipt.promise
        return accept(request)
    }
    time.now += 60_000
    await fromWeixin('mock-quiet-next')
    const replying = turn({ inputs: [{ rpcId: 'req-mock-quiet-next' }], assistants: [{ text: '接到新消息' }] })
    try {
        await waitReal(() => harness.weixin.state.sends.some(send => send.anchor.messageId === 'mock-quiet-next' && send.text === texts[1]),
            '补发已交平台，回执未到')
        assert.equal(outgoingRows(harness).find(row => row.deferred === true && row.text === texts[1]).state, 'sending')
        assert.equal(experiences().length, 0, '留待片处于 sending 时不记经历')
    } finally {
        receipt.resolve()
        await replying
    }
    await settle(harness.runtime)
    assert.equal(experiences().length, 1)
    assert.match(experiences()[0].text, /发出了 3 片。$/)
})

/** development_fake：以正常投递建立批次标识，再留下停批前可持久化的两片。 */
async function reopenIncompleteReply(t, secondPiece) {
    const { harness } = await sizeHarness(t)
    const texts = ['样例首片'.padEnd(1000, '甲'), '样例中间片'.padEnd(1000, '乙'), '样例尾片']
    harness.chat.addTurn({ inputs: [{ rpcId: 'req-size-a' }], assistants: [{ text: texts.join('') }] })
    await settle(harness.runtime)
    await harness.runtime.close()
    const { tables, credentials, chat } = harness
    const batch = [...tables.maps.outgoing.entries()].sort(([, a], [, b]) => a.partIndex - b.partIndex)
    assert.equal(batch.length, 3)
    const [[, first], [secondId, second], [lastId]] = batch
    const outgoing = tables.domain.table('outgoing')
    await outgoing.delete(lastId)
    const { sentAt, ...stored } = second
    const before = { ...stored, receipt: null, errorCode: null, ...secondPiece }
    await outgoing.put(secondId, before)
    const reopened = await createHarness({ account: true, tables, credentials, chat, runtime: { now: () => first.sentAt + 1000 } })
    t.after(() => reopened.runtime.close())
    await settle(reopened.runtime)
    assert.equal(reopened.account.state.sends.length, 0, '恢复和对账都没有重发')
    assert.equal(tables.maps.outgoing.size, 2, '未发送的尾片没有写入投递表')
    return { before, row: outgoing.get(secondId), notice: reopened.core.noticeOf(SESSION_ID) ?? '' }
}

test('崩溃恢复记录时间，并提示不明片及未发尾片', async (t) => {
    const { row, notice } = await reopenIncompleteReply(t, { state: 'sending' })
    assert.deepEqual([row.state, row.errorCode], ['unknown', 'PROCESS_INTERRUPTED'])
    assert.equal(typeof row.failedAt, 'number', '崩溃恢复登记失败时间')
    assert.match(notice, /结果不明[^\n]*样例中间片/)
    assert.match(notice, /这一轮后面还有 1 片没发出去/)
})

test('对账前来源变化，提示尚无记录的尾片没有发送', async (t) => {
    const { row, notice } = await reopenIncompleteReply(t, { state: 'prepared', text: '先前版本的样例中间片' })
    assert.deepEqual([row.state, row.errorCode], ['failed', 'SOURCE_CHANGED'])
    assert.match(notice, /这一轮后面还有 1 片没发出去/)
})

async function sharedCutHarness(t, runtime = {}) {
    const time = { now: 7 * 3600_000 }
    const { harness } = await orderHarness(t, { platforms: ['chat', 'weixin', 'qq'], runtime: { now: () => time.now, ...runtime } })
    const persist = harness.sessions.flush
    harness.sessions.flush = async (...args) => {
        await flush()
        return persist(...args)
    }
    for (const platform of ['weixin', 'qq', 'chat']) {
        await sayOn(harness, platform, `cut-${platform}`, '样例输入')
        await settle(harness.runtime)
    }
    return harness
}

test('三个私聊共用主轮的一次表层读取', async t => {
    const h = await sharedCutHarness(t)
    const before = h.chat.state.readSurfaceCalls
    h.chat.addTurn({ assistants: [{ text: '样例主轮' }] })
    await h.runtime.wake()
    assert.deepEqual(h.account.state.sends.map(piece => piece.text), ['样例主轮'])
    assert.equal(h.chat.state.readSurfaceCalls - before, 1, '主轮与发送前复核共用一次读取')
})

test('分片发送时新增会话事件不丢余片，但撤回正文会拦下余片', async t => {
    const parts = ['甲'.repeat(1000), '乙'.repeat(1000)]
    for (const rewrite of [false, true]) {
        const h = await sharedCutHarness(t)
        h.account.state.sendImpl = async piece => {
            if (piece.text === parts[0]) {
                if (rewrite) h.chat.state.surfaceEvents.pop()
                h.chat.append('session/marker', { note: '样例追加' })
            }
            return { kind: 'platform-accepted', platformMessageId: 'sample-accepted' }
        }
        h.chat.addTurn({ inputs: [{ rpcId: 'req-cut-chat' }], assistants: [{ text: parts.join('') }] })
        await h.runtime.wake()
        assert.deepEqual(h.account.state.sends.map(piece => piece.text), rewrite ? [parts[0]] : parts)
        if (rewrite) assert.equal(outgoingRows(h).find(row => row.text === parts[1])?.errorCode, 'SOURCE_CHANGED')
        await h.runtime.close()
    }
})

test('旧位置的表层读取挂住，新一轮仍只发一次', async t => {
    const h = await sharedCutHarness(t)
    h.chat.append('session/marker', { note: '样例前序' })
    const entered = deferred()
    const release = deferred()
    const readSurface = h.sessionQuery.readSurface
    const oldCursor = h.chat.cursor()
    h.sessionQuery.readSurface = async (...args) => {
        const surface = await readSurface(...args)
        if (surface.capturedThroughSeq === oldCursor) {
            entered.resolve()
            await release.promise
        }
        return surface
    }
    const checking = h.runtime.checkHealth()
    try {
        await entered.promise
        h.chat.addTurn({ assistants: [{ text: '样例新一轮' }] })
        const waking = h.runtime.wake()
        await waitFor(() => h.account.state.sends.length === 1, '旧读未返回时新一轮发出')
        await waking
    } finally {
        release.resolve()
        await checking
    }
    await settle(h.runtime)
    assert.deepEqual(h.account.state.sends.map(piece => piece.text), ['样例新一轮'])
})

test('渠道原件首次固定时刻：可信原发、无效及偏晚、重复与重启不改时刻', async t => {
    const time = { now: 30_000_000 }
    const h = await createHarness({ seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { now: () => time.now }, admit: async message => ({ status: 'unknown', sessionId: SESSION_ID, requestId: `req-${message.messageId}` }) })
    t.after(() => h.runtime.close())
    await settle(h.runtime)
    const send = (id, at) => listenOptions(h.qq.state).onMessage({ kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1', messageId: id, text: id, time: at }, anchorOf(id))
    await send('old-original', time.now - 100)
    await send('future-original', time.now + 100)
    await send('invalid-original', 'invalid')
    const times = () => Object.fromEntries(incomingRows(h).map(([, row]) => [row.platformMessageId, row.userSpokeAt]))
    assert.deepEqual(times(), { 'old-original': time.now - 100, 'future-original': time.now, 'invalid-original': time.now })
    const before = times()
    time.now += 1000
    await send('old-original', time.now)
    await settle(h.runtime)
    assert.deepEqual(times(), before)
    const restored = fakeCore()
    const again = await createHarness({ core: restored, tables: h.tables, credentials: h.credentials, chat: h.chat, runtime: { now: () => time.now } })
    t.after(() => again.runtime.close())
    await restored.provenance.initialize()
    assert.deepEqual(restored.provenance.lastUserSpoke().last, { at: time.now - 1000, entry: 'qq' })
    assert.deepEqual(times(), before)
})

test('只有晚到的本人来信在准入时带原发与收件时刻', async t => {
    const receivedAt = Date.parse('2026-11-24T01:48:05Z')
    const spokeAt = receivedAt - 26 * 60_000
    const h = await createHarness({
        seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { now: () => receivedAt },
    })
    t.after(() => h.runtime.close())
    await settle(h.runtime)
    for (const [messageId, time, relayed, times] of [
        ['late', spokeAt, false, { spokeAt, receivedAt }],
        ['live', receivedAt - 5000, false, {}],
        ['relay:sample', spokeAt, true, {}],
    ]) {
        await listenOptions(h.qq.state).onMessage({
            kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1',
            senderId: 'owner-1', messageId, text: '测试消息', time,
        }, anchorOf(messageId))
        await settle(h.runtime)
        const { message } = h.ingressLog.admits.find(item => item.message.messageId === messageId)
        assert.equal(message.relayed, relayed)
        const { speaker, via, ...originTimes } = message.origin
        assert.deepEqual(originTimes, times)
    }
})

test('夜里桌面开口即重查：没有渠道待回范围也私聊发事实说明和最高档；并发不重复', async t => {
    const time = { now: bjAt(1, 0, 0, 12) }
    const { harness: h } = await mainTurnHarness(t, { time, platforms: ['chat'] })
    await fromAccount(h, 'anchor-sample', '测试锚点')
    await settle(h.runtime)
    time.now += 31 * 60_000
    const quota = limitedQuota([], { since: time.now - 100, outageId: 'sample-outage', window: 'five_hour', windows: { seven_day: { utilization: 0.97, resetsAt: time.now + 3600_000 } } })
    assert.deepEqual((await h.runtime.sweepQuota({ quota })).sent, [], '不醒时跳过')
    h.core.quotaDetail = quota
    await h.core.provenance.userSpoke({ at: time.now, entry: '桌面', original: { sessionId: 'other-session', messageId: 'desktop-sample' } })
    await waitFor(() => h.account.state.sends.length === 2, '通知触发两种说明，不等定时器')
    const sent = h.account.state.sends.map(piece => piece.text)
    assert.doesNotMatch(sent[0], /消息都收着|按顺序回/)
    assert.match(sent[1], /95% 这一档/)
    await Promise.all([h.runtime.sweepQuota({ quota }), h.runtime.sweepQuota({ quota })])
    assert.equal(h.account.state.sends.length, 2)
})

test('not_ready 夜里不发；白天不依赖醒着判断；没有私聊绝不发群且返回 unavailable', async t => {
    const time = { now: bjAt(1, 0, 0, 12) }
    const { harness: h } = await groupHarness(t, { runtime: { now: () => time.now } })
    await fromGroup(h, 'group-quota-sample', '测试群输入')
    await settle(h.runtime)
    const savedAwake = h.core.provenance.userAwake
    const original = h.core.provenance
    h.core.provenance = { ...original, userAwake: () => ({ status: 'not_ready', reason: '测试恢复中' }) }
    const quota = limitedQuota([PROJECT_SESSION], { outageId: 'sample-group' })
    assert.deepEqual((await h.runtime.sweepQuota({ quota })).sent, [])
    time.now = bjAt(9, 0, 0, 12)
    // 私聊连接存在但没有原件锚点时不能向群兜底。
    const result = await h.runtime.sweepQuota({ quota })
    assert.equal(result.sent[0].status, 'unavailable')
    assert.equal(h.account.state.sends.length, 0)
    h.core.provenance = { ...original, userAwake: savedAwake }
})

function receiveQq(harness, messageId, text, time) {
    return listenOptions(harness.qq.state).onMessage({
        kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1',
        senderId: 'owner-1', messageId, text, time,
    }, anchorOf(messageId))
}

/** development_fake：原件已经提交，收件仍占着键；同域下一次写入可以继续。 */
function holdCommittedIncoming(tables, messageId) {
    const committed = deferred()
    const release = deferred()
    const open = tables.domain.table
    tables.domain.table = name => {
        const table = open(name)
        if (name !== 'incoming') return table
        const put = table.put
        table.put = async (key, row) => {
            const saved = await put(key, row)
            if (row.platformMessageId === messageId && row.state === 'queued') {
                committed.resolve(key)
                await release.promise
            }
            return saved
        }
        return table
    }
    return { committed, release }
}

test('userSpoke 永不返回时首收、重推和关闭照常', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const core = fakeCore()
    let calls = 0
    core.provenance = { ...core.provenance, userSpoke: () => { calls += 1; return new Promise(() => {}) } }
    const h = await createHarness({ core, seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}) })
    await settle(h.runtime)

    assert.deepEqual(await receiveQq(h, 'stuck', '本人来信'), { status: RECEIVE.PERSISTED })
    assert.deepEqual(await receiveQq(h, 'stuck', '本人来信'), { status: RECEIVE.DUPLICATE })
    assert.equal(calls, 1)
    await h.runtime.close()
    assert.equal(channel(h, 'qq').phase, 'closed')
    t.mock.timers.tick(30_000)
    assert.deepEqual(core.reports.filter(report => report.kind === 'channels/receive-slow'), [])
})

for (const fails of [false, true]) {
    test(`userSpoke 卡着也按合并安静期准入，${fails ? '报错' : '写完'}后再唤醒一次不重复准入`, async t => {
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-11-24T04:00:00Z') })
        const spoke = deferred()
        const core = fakeCore()
        core.provenance = { ...core.provenance, userSpoke: () => spoke.promise }
        const h = await createHarness({
            core, seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}),
            runtime: { now: () => Date.now(), mergeTextMs: 20_000 },
        })
        t.after(() => h.runtime.close())
        await settle(h.runtime)

        assert.deepEqual(await receiveQq(h, 'spoke-stuck', '发言记录卡着'), { status: RECEIVE.PERSISTED })
        const [[key]] = incomingRows(h)
        const slowReports = () => core.reports.filter(report => report.kind === 'channels/receive-slow').map(report => report.data)
        await flush()
        t.mock.timers.tick(19_999)
        await flush()
        assert.equal(h.ingressLog.admits.length, 0, '合并安静期内不准入')
        t.mock.timers.tick(1)
        await waitFor(() => h.ingressLog.admits.length === 1, '发言记录卡着，安静期满照常准入')
        t.mock.timers.tick(10_000)
        assert.deepEqual(slowReports(), [{ platform: 'qq', key, stage: 'userSpoke' }])

        if (fails) spoke.reject(new Error('发言记录写入失败'))
        else spoke.resolve(true)
        await waitFor(() => slowReports().length === 2, '发言记录落定后补报总耗时')
        assert.deepEqual(slowReports()[1], { platform: 'qq', key, stage: 'userSpoke', elapsedMs: 30_000 })
        await settle(h.runtime)
        assert.equal(h.ingressLog.admits.length, 1, '落定后的唤醒不重复准入')
        assert.equal(core.reports.filter(report => report.kind === 'channels/user-spoke-write-failed').length, Number(fails))
    })
}

test('已提交原件的重推在键仍被占用时回 DUPLICATE', async t => {
    const tables = createTables()
    const { committed, release } = holdCommittedIncoming(tables, 'held-receive')
    const h = await createHarness({ tables, seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}) })
    t.after(() => h.runtime.close())
    await settle(h.runtime)

    const receiving = receiveQq(h, 'held-receive', '原件')
    try {
        await committed.promise
        let duplicate
        const retry = receiveQq(h, 'held-receive', '原件').then(result => { duplicate = result })
        await waitFor(() => duplicate !== undefined, '收件键放开之前判重')
        assert.deepEqual(duplicate, { status: RECEIVE.DUPLICATE })
        await retry
    } finally {
        release.resolve()
        assert.deepEqual(await receiving, { status: RECEIVE.PERSISTED })
    }
})

for (const merged of [false, true]) {
    test(`${merged ? '连发合并' : '单条'}占键时跳过本绑定，其他出站继续`, async t => {
        const tables = createTables()
        const { committed, release } = holdCommittedIncoming(tables, 'held')
        const time = { now: 30_000_000 }
        const h = await createHarness({
            tables, account: true,
            seed: async ({ tables, credentials }) => {
                await seedBinding(tables, credentials, {})
                await seedBinding(tables, credentials, { platform: 'chat', accountId: 'account-qa', senderId: 'owner-qa' })
            },
            runtime: { now: () => time.now, mergeTextMs: 2000 },
        })
        t.after(() => h.runtime.close())
        await settle(h.runtime)
        await fromAccount(h, 'other-anchor', '给另一个绑定的来信')
        time.now += 2000
        await settle(h.runtime)
        assert.equal(h.ingressLog.admits.length, 1)

        // 发言记录一直卡着；占键的收件放开以后照常准入，后到的不插队。
        h.core.provenance = { ...h.core.provenance, userSpoke: () => new Promise(() => {}) }
        if (merged) await receiveQq(h, 'first', '最早一句')
        time.now += 1
        const receiving = receiveQq(h, 'held', '占键的一句')
        try {
            await committed.promise
            time.now += 2000
            h.chat.addTurn({ inputs: [{ rpcId: 'req-other-anchor' }], assistants: [{ text: '另一个绑定照常发' }] })
            await h.runtime.wake()
            assert.deepEqual(h.account.state.sends.map(piece => piece.text), ['另一个绑定照常发'])
            assert.equal(h.ingressLog.admits.length, 1)
            assert.ok(incomingRows(h).filter(([, row]) => row.platform === 'qq').every(
                ([, row]) => row.state === 'queued' && row.mergeKeys === undefined && row.mergedInto === undefined,
            ), '占键时不写分组')

            await receiveQq(h, 'later', '后到的一句')
            time.now += 2000
            await h.runtime.wake()
            assert.equal(h.ingressLog.admits.length, 1, '后到的一句不能插队')
        } finally {
            release.resolve()
            assert.deepEqual(await receiving, { status: RECEIVE.PERSISTED })
        }

        await waitFor(() => h.ingressLog.admits.length === 2, '链结束后自动准入')
        assert.deepEqual(h.ingressLog.admits.slice(1).map(({ message }) => [message.messageId, message.text]), [
            merged ? ['first', '最早一句\n占键的一句\n后到的一句'] : ['held', '占键的一句\n后到的一句'],
        ])
        await settle(h.runtime)
        assert.equal(h.ingressLog.admits.length, 2)
    })
}

test('时间头区分准时、桥晚推与晚准入', async t => {
    const receivedAt = Date.parse('2026-11-24T01:48:05Z')
    const time = { now: receivedAt }
    const h = await createHarness({
        seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        runtime: { now: () => time.now },
    })
    t.after(() => h.runtime.close())
    await settle(h.runtime)

    for (const [id, spokeAt, admissionDelay, expected] of [
        ['on-time', receivedAt - 1000, 0, {}],
        ['late-bridge', receivedAt - 60_000, 2000, { spokeAt: receivedAt - 60_000, receivedAt }],
        ['late-admission', receivedAt, 300_000, { spokeAt: receivedAt, receivedAt: receivedAt + 300_000 }],
    ]) {
        time.now = receivedAt
        h.core.drain.active = true
        assert.deepEqual(await receiveQq(h, id, '样例正文', spokeAt), { status: RECEIVE.PERSISTED })
        await settle(h.runtime)
        assert.ok(!h.ingressLog.admits.some(item => item.message.messageId === id))
        time.now += admissionDelay
        await h.core.drain.end()
        await settle(h.runtime)
        const { message } = h.ingressLog.admits.find(item => item.message.messageId === id)
        const { speaker, via, ...times } = message.origin
        assert.deepEqual(times, expected)
    }
})

test('确认后丢下旧运行时，同表重启恢复原件和本人发言时刻', async t => {
    const now = Date.now()
    const sentAt = now - 1234
    // 旧运行时的钟停在收件时刻，合并安静期没满，丢下时这条还没准入；新运行时在安静期满以后起来。
    const core = fakeCore()
    core.provenance = { ...core.provenance, userSpoke: () => new Promise(() => {}) }
    const before = await createHarness({ core, runtime: { now: () => now, mergeTextMs: 20_000 }, seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}) })
    await settle(before.runtime)
    assert.deepEqual(await receiveQq(before, 'restart', '完整保留的正文', sentAt), { status: RECEIVE.PERSISTED })
    await flush()
    const [[, row]] = incomingRows(before)
    assert.equal(row.state, 'queued')
    assert.equal(row.userSpokeAt, sentAt)
    assert.equal(before.ingressLog.admits.length, 0)

    const after = await createHarness({ tables: before.tables, credentials: before.credentials, chat: before.chat, runtime: { now: () => now + 20_000, mergeTextMs: 20_000 } })
    t.after(() => after.runtime.close())
    await after.core.provenance.initialize()
    await waitFor(() => after.ingressLog.admits.length === 1, '启动唤醒自动准入')
    assert.deepEqual(after.core.provenance.lastUserSpoke().last, { at: row.userSpokeAt, entry: 'qq' })
    assert.deepEqual(await receiveQq(after, 'restart', '完整保留的正文', sentAt), { status: RECEIVE.DUPLICATE })
    await settle(after.runtime)
    assert.deepEqual(after.ingressLog.admits.map(({ message }) => [message.messageId, message.text]), [['restart', '完整保留的正文']])
    assert.equal(incomingRows(after)[0][1].state, 'accepted')
})

test('开口放旧批在前：渠道输入的新回复不能抢过分片旧回复；时段结束同时触发不重发', async t => {
    const time = { now: bjAt(1, 0, 0, 12) }
    const { harness: h, fromQa, turn } = await mainTurnHarness(t, { time, platforms: ['chat'] })
    await fromQa('anchor-old', '测试锚点')
    await turn({ inputs: [{ rpcId: 'req-anchor-old' }], assistants: [{ text: '锚点答复' }] })
    time.now += 31 * 60_000
    const text = '旧回复'.repeat(2000)
    await turn({ assistants: [{ text }] })
    assert.equal([...h.tables.maps.main_turns.values()].filter(row => row.state === 'held').length, 1)
    const before = h.account.state.sends.length
    const gate = deferred()
    const accept = h.account.state.sendImpl
    let firstPiece = true
    h.account.state.sendImpl = async (...args) => { if (firstPiece) { firstPiece = false; await gate.promise }; return accept(...args) }
    time.now += 1
    await fromAccount(h, 'wake-input', '开口')
    await waitFor(() => incomingRows(h).some(([, row]) => row.platformMessageId === 'wake-input' && row.state === 'accepted'), '这句已准入')
    h.chat.addTurn({ inputs: [{ rpcId: 'req-wake-input' }], assistants: [{ text: '新回复' }] })
    const waking = h.runtime.wake()
    await flush()
    assert.ok(!h.account.state.sends.some(piece => piece.text === '新回复'), '旧批未结算，新批不能发')
    gate.resolve()
    await waking
    await settle(h.runtime)
    const actual = h.account.state.sends.slice(before).map(piece => piece.text)
    assert.ok(actual.length > 2, '旧回复确实分片')
    assert.equal(actual.at(-1), '新回复')
    assert.equal(actual.slice(0, -1).join(''), text)
    time.now = bjAt(8, 0, 0, 12)
    await Promise.all([h.runtime.wake(), h.runtime.wake()])
    await settle(h.runtime)
    assert.equal(h.account.state.sends.length, before + actual.length)
})

test('只豁免触发原件：同毫秒第二句、合并准入或发送前新输入使旧回复过时', async t => {
    const time = { now: bjAt(1, 0, 0, 12) }
    const { harness: h, fromQa, turn } = await mainTurnHarness(t, { time, platforms: ['chat'] })
    await fromQa('anchor-old', '测试锚点')
    await turn({ inputs: [{ rpcId: 'req-anchor-old' }], assistants: [{ text: '锚点答复' }] })
    time.now += 31 * 60_000
    await turn({ assistants: [{ text: '待放旧回复' }] })
    const read = h.core.readEvents
    const entered = deferred(), resume = deferred()
    h.core.readEvents = async id => { entered.resolve(); await resume.promise; return read(id) }
    time.now += 1
    await fromAccount(h, 'wake-one', '第一句')
    await entered.promise
    await fromAccount(h, 'wake-two', '同毫秒第二句')
    resume.resolve()
    await settle(h.runtime)
    assert.ok(!h.account.state.sends.some(piece => piece.text === '待放旧回复'))
    assert.ok([...h.tables.maps.main_turns.values()].some(row => row.state === 'skipped'))
})

function holdSendingIntent(h, match) {
    const entered = deferred(), resume = deferred()
    let held = false
    h.tables.hooks.beforePut = async (table, key, row) => {
        if (table !== 'outgoing' || row.state !== 'sending' || !match(row)) return
        h.tables.hooks.beforePut = null
        held = true
        entered.resolve()
        await resume.promise
    }
    return { entered, resume, held: () => held }
}

test('旧批写发送意图时本人又开口，首片不发', async t => {
    const time = { now: bjAt(1, 0, 0, 12) }
    const { harness: h, fromQa, turn } = await mainTurnHarness(t, { time, platforms: ['chat'] })
    await fromQa('anchor-old', '测试锚点')
    time.now += 31 * 60_000
    await turn({ assistants: [{ text: '准备发送的旧回复' }] })
    const { entered, resume } = holdSendingIntent(h, row => row.mainTurn === true)
    time.now += 1
    await h.core.provenance.userSpoke({ at: time.now, entry: '桌面', original: { sessionId: SESSION_ID, messageId: 'first-desktop' } })
    await entered.promise
    try {
        h.core.provenance = { ...h.core.provenance, pendingUserInputs: () => [{ at: time.now + 1, messageId: 'second-desktop' }] }
        assert.equal(h.account.state.sends.length, 0, '适配器还没有收到首片')
    } finally { resume.resolve() }
    await settle(h.runtime)
    assert.deepEqual(h.account.state.sends, [])
    assert.ok([...h.tables.maps.main_turns.values()].some(row => row.state === 'skipped'))
})

for (const nextInput of [false, true]) {
    test(`唯一新锚点准入滞后，保留触发原件，首片等待中新输入=${nextInput}`, async t => {
        const admitGate = deferred(), admitting = deferred()
        const time = { now: bjAt(1, 0, 0, 12) }
        const { harness: h, turn } = await mainTurnHarness(t, { time, platforms: ['chat'],
            admit: async (message, binding, splice) => {
                admitting.resolve()
                await admitGate.promise
                const input = splice(message.messageId, message.text)
                return { status: 'accepted', sessionId: SESSION_ID, requestId: `req-${message.messageId}`, messageId: input.id, seq: input.seq }
            } })
        // 一组非回复事件给空会话建立可用的对账起点；它不提供平台锚点。
        await turn({ reply: { kind: 'silent' }, assistants: [{ text: '[不发]' }] })
        await turn({ assistants: [{ text: '仅靠新锚点放出的旧回复' }] })
        assert.ok([...h.tables.maps.main_turns.values()].some(row => row.state === 'held'))
        const { held, resume } = holdSendingIntent(h, row => row.mainTurn === true)
        time.now += 1
        await fromAccount(h, 'first-anchor', '第一句')
        await admitting.promise
        await flush()
        const before = incomingRows(h).find(([, row]) => row.platformMessageId === 'first-anchor')?.[1].state
        admitGate.resolve()
        assert.equal(before, 'queued')
        if (nextInput) {
            await waitFor(held, '唯一新锚点已准入，旧批正在写发送意图')
            try {
                h.core.provenance = { ...h.core.provenance, pendingUserInputs: () => [{ at: time.now + 1, messageId: 'newer-desktop' }] }
                assert.equal(h.account.state.sends.length, 0)
            } finally { resume.resolve() }
        } else resume.resolve()
        await settle(h.runtime)
        assert.deepEqual(h.account.state.sends.map(piece => piece.text), nextInput ? [] : ['仅靠新锚点放出的旧回复'])
    })
}
