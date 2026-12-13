import test from 'node:test'
import assert from 'node:assert/strict'
import { createMainTextIngress } from '../channel-ingress.js'
import { makeDrain, seedHeld } from '../../framework/test/drain-harness.mjs'
import { SESSION_ID, anchorOf, createHarness, fakeCore, flush, incomingRows, listenOptions, seedBinding, settle } from './helpers/runtime-harness.mjs'

async function waitFor(predicate, label) {
    for (let index = 0; index < 80; index += 1) {
        if (predicate()) return
        await flush()
    }
    assert.fail(`等待超时：${label}`)
}

test('启动补交释放中枢时重新准入同一条 QQ 原件，只入箱和回复一次', async t => {
    const delivered = []
    const { drain, table } = makeDrain({
        startupStatus: () => ({ assembled: true, issues: new Map([['team', 'development_fake 缺表']]), required: ['team'] }),
        dependenciesOf: id => id === 'member' ? ['team'] : [],
        deliver: async (_, message) => {
            delivered.push(message.key)
            return { status: 'delivered' }
        },
    })
    t.after(() => drain.dispose())
    await seedHeld(table, SESSION_ID, { key: 'before-qq' })
    await seedHeld(table, 'member', { key: 'member-held' })
    await drain.start()
    const core = fakeCore()
    core.drain = drain
    const harness = await createHarness({
        core, createIngress: createMainTextIngress,
        seed: ({ tables, credentials }) => seedBinding(tables, credentials, {}),
    })
    t.after(() => harness.runtime.close())
    core.promptImpl = async payload => {
        assert.deepEqual(delivered, ['before-qq'])
        harness.chat.appendSpliced(`native-${payload.requestId}`, payload.requestId, payload.content[0].text)
        return { accepted: true }
    }
    await settle(harness.runtime)
    const options = listenOptions(harness.qq.state)
    const message = { kind: 'private', platform: 'qq', accountId: 'account-1', conversationId: 'owner-1',
        senderId: 'owner-1', messageId: 'queued-startup-qq', text: '启动时的原件' }
    const receive = () => options.onMessage(message, anchorOf(message.messageId))
    await receive()
    await settle(harness.runtime)
    assert.equal(incomingRows(harness)[0][1].state, 'queued')
    assert.equal(core.prompts.length, 0)

    await drain.replayHeld('restart')
    await waitFor(() => incomingRows(harness)[0][1].state === 'accepted', '目标放行后自动准入')
    const [[, original]] = incomingRows(harness)
    assert.equal(original.platformMessageId, message.messageId)
    assert.deepEqual(core.prompts.map(prompt => prompt.requestId), [original.requestId])
    harness.chat.addTurn({ inputs: [{ rpcId: original.requestId }], assistants: [{ text: '收到启动时的原件' }] })
    await settle(harness.runtime)
    await receive()
    await settle(harness.runtime)
    assert.equal(incomingRows(harness).length, 1)
    assert.deepEqual(core.prompts.map(prompt => prompt.requestId), [original.requestId])
    assert.deepEqual(harness.qq.state.sends.map(send => [send.anchor.messageId, send.text]), [[message.messageId, '收到启动时的原件']])
    assert.equal(drain.status().held, 1, '成员投递仍保留')
})
