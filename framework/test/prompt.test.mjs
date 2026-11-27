import assert from 'node:assert/strict'
import test from 'node:test'

import { createPrompt } from '../core/prompt.js'

const owner = { speaker: { kind: 'user' } }

test('Host prompt 把作者和回复去向随原请求交给上游', async () => {
    // development_fake 控制器仅记录包装传入的参数。
    const result = { accepted: true }
    const controller = {
        promptWithSource(payload, source, signal) {
            assert.equal(this, controller)
            assert.equal(payload, request)
            assert.equal(signal, abort.signal)
            assert.deepEqual(source, { speakerOrigin: 'host', speaker: owner.speaker, via, link: 'link-1', reply: { to: 'none' } })
            return result
        },
    }
    const prompt = createPrompt({ controller: () => controller, draining: () => false })
    const abort = new AbortController()
    const request = { sessionId: 'session-1', requestId: 'request-1', mode: 'steer', content: [{ type: 'image', mediaType: 'image/png', data: 'AA==' }] }
    const via = { exit: 'test', label: '测试入口' }
    assert.equal(await prompt(request, {
        ...owner, via, link: 'link-1', reply: { to: 'none' },
        speakerOrigin: 'remote', kind: 'agent-message', rpcId: 'other', clientTimeZone: 'other', principal: { kind: 'owner' },
    }, abort.signal), result)
})

test('Host prompt 拒绝缺失或不合法的归属', async () => {
    const prompt = createPrompt({ controller: () => assert.fail('不应查询控制器'), draining: () => false })
    const rejected = { name: 'TypeError', code: 'INVALID_PROMPT_ATTRIBUTION' }
    await assert.rejects(prompt({}, undefined), { ...rejected, message: /speaker/ })
    await assert.rejects(prompt({}, { speaker: { kind: 'party' } }), { ...rejected, message: /speaker/ })
    await assert.rejects(prompt({}, { ...owner, via: { exit: 'test' } }), { ...rejected, message: /via/ })
    await assert.rejects(prompt({}, { ...owner, link: 12 }), { ...rejected, message: /link/ })
    await assert.rejects(prompt({}, { ...owner, reply: { to: 'exit' } }), { ...rejected, message: /reply/ })
})

test('旧控制器缺 Host prompt 接口且没有装配框架入箱时报错，排空时不投递', async () => {
    // development_fake 旧控制器，用于证明没有其他入口时也不会调旧入口。
    const old = createPrompt({ controller: () => ({ prompt: () => assert.fail('不应调用旧入口') }), draining: () => false })
    await assert.rejects(old({}, owner), { code: 'PROMPT_WITH_SOURCE_UNAVAILABLE', message: /sessionController\.promptWithSource/ })
    const draining = createPrompt({ controller: () => assert.fail('排空时不应查询控制器'), draining: () => true })
    assert.deepEqual(await draining({}, owner), { accepted: false, draining: true })
})


test('官方兼容回执只认当前会话持久的 splice，并按请求号串行', async () => {
    const request = { sessionId: 'session-1', requestId: 'shared-id', mode: 'steer', content: [{ type: 'text', text: '新正文' }] }
    const events = [{ type: 'agent/inbox/spliced', seq: 0, data: { inserted: [{
        id: 'parent-id', role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text: '父会话正文' }],
    }] } }]
    const session = { inheritedEventCount: 1, snapshotEvents: from => events.slice(from) }
    const agent = {
        session,
        steer(message) { events.push({ type: 'agent/inbox/spliced', seq: events.length, data: { inserted: [message] } }) },
    }
    let durable = false
    const prompt = createPrompt({
        controller: () => ({ prompt: () => assert.fail('不应调用裸 prompt') }), draining: () => false,
        resolveAgent: async () => agent, currentAgent: () => agent, admitContent: async parts => parts, flush: async () => durable,
    })
    await assert.rejects(prompt(request, owner), { code: 'PROMPT_RECEIPT_UNCONFIRMED' })
    durable = true
    assert.deepEqual(await Promise.all([prompt(request, owner), prompt(request, owner)]), [{ accepted: true }, { accepted: true }])
    assert.equal(events.length, 2)
    assert.deepEqual(events[1].data.inserted[0].source, { kind: 'user', rpcId: 'shared-id', speakerOrigin: 'host', speaker: owner.speaker })
    await assert.rejects(prompt({ ...request, content: [{ type: 'text', text: '相同请求号的另一句话' }] }, owner), { code: 'INPUT_CONFLICT' })
})
