/** 平台经渠道通知中枢（development_fake）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { SESSION_ID, createChatSession, createHarness, incomingRows, listenOptions, seedBinding, settle } from './helpers/runtime-harness.mjs'

test('平台通知：发信人未确认的消息经核心唤醒中枢，完整消息编号去重，绕过群绑定', async (t) => {
    const projectId = 'session-paper-boat'
    const harness = await createHarness({
        account: true,
        extraChats: [createChatSession(projectId)],
        seed: async ({ tables, credentials }) => {
            const { binding } = await seedBinding(tables, credentials, { platform: 'chat' })
            await tables.domain.table('bindings').put('chat-group-777', {
                ...binding,
                bindingId: 'group-paper-boat',
                ownerBindingId: binding.bindingId,
                conversationId: 'group:777',
                groupName: '纸船小组',
                sessionId: projectId,
            })
        },
    })
    t.after(() => harness.runtime.close())
    await settle(harness.runtime)
    assert.equal(harness.tables.maps.bindings.get('chat-group-777').sessionId, projectId)
    const before = incomingRows(harness)
    const notice = { id: 'group:777/10002', content: '发信人未确认，原文：“样例一”。' }
    const other = { id: 'private:owner-qa/10002', content: '发信人未确认，原文：“样例二”。' }
    const ctx = listenOptions(harness.account.state)

    assert.equal((await ctx.noticeHub(notice)).status, 'delivered')
    assert.equal((await ctx.noticeHub({ ...notice })).status, 'duplicate')
    assert.equal((await ctx.noticeHub(other)).status, 'delivered')
    await settle(harness.runtime)

    assert.deepEqual(harness.core.delivered.map(item => ({
        sessionId: item.sessionId,
        text: item.text,
        source: item.source.kind,
        speaker: item.speaker?.kind,
        wake: item.wake ?? 'now',
        onBehalfOfUser: item.reply?.onBehalfOfUser === true,
    })), [notice, other].map(({ content }) => ({
        sessionId: SESSION_ID,
        text: content,
        source: 'channel-notice',
        speaker: 'program',
        wake: 'now',
        onBehalfOfUser: false,
    })))
    assert.deepEqual(incomingRows(harness), before, '通知不进入群或私聊收件')
})

test('平台通知：中枢未设置时不可交付，设置中枢后同一个消息编号可以重推', async (t) => {
    const harness = await createHarness({
        seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}),
        fakeCore: { hub: null },
    })
    t.after(async () => {
        await harness.runtime.close()
    })
    await settle(harness.runtime)
    const notice = { id: 'group:888/10003', content: '发信人未确认，原文：“样例三”。' }
    assert.equal((await listenOptions(harness.qq.state).noticeHub(notice)).status, 'unavailable')
    assert.deepEqual(harness.core.delivered, [])

    harness.core.sessions.setHub(SESSION_ID)
    await settle(harness.runtime)
    assert.equal((await listenOptions(harness.qq.state).noticeHub(notice)).status, 'delivered')
    assert.deepEqual(harness.core.delivered.map(item => [item.sessionId, item.text]), [[SESSION_ID, notice.content]])
})
