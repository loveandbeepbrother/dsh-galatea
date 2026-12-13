import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createNativeQuota, gateSignalOf } from '../core/native-quota.js'
import { createProvenance } from '../core/provenance.js'

/** 编造的固定时刻（毫秒），不随本机时间变。 */
const NOW = 1_700_000_000_000

/** 一条 user 消息（测试用）。 */
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })

/** 把异步生成器全部读完，交回块的数组。 */
async function drain(iterable) {
    const chunks = []
    for await (const chunk of iterable) chunks.push(chunk)
    return chunks
}

/** 内存存储表：`get` 同步、`put`/`delete` 异步、`entries` 可迭代。 */
function memoryTable() {
    const map = new Map()
    return {
        get: id => map.get(id),
        put: async (id, value) => { map.set(id, structuredClone(value)) },
        delete: async id => { map.delete(id) },
        entries: () => map.entries(),
    }
}

/**
 * 装一个原生额度闸门集合，全用假的依赖。`stream` 是假的 LlmRuntime 交出的块（默认一次成功）。
 */
function makeQuota(overrides = {}) {
    const tables = new Map([['gates', memoryTable()]])
    const streamFn = overrides.stream ?? (async function* () {
        yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const fakeRuntime = { stream: streamFn }
    const reports = []
    const woken = []
    const declares = []
    const readEvents = overrides.readEvents ?? (async () => [])
    const h = createNativeQuota({
        config: overrides.config ?? { probeMinutes: 30, providers: { 'openai-codex': { product: 'ChatGPT', probeModel: 'gpt-6-luna' } } },
        providerOf: overrides.providerOf ?? (async () => 'openai-codex'),
        executorOf: overrides.executorOf ?? (async () => ({ id: 'native' })),
        roleOf: overrides.roleOf ?? (() => 'worker'),
        headerOf: overrides.headerOf ?? (() => undefined),
        readEvents,
        resolve: createProvenance({ readEvents }).resolve,
        deliver: overrides.deliver ?? (async (sessionId, message) => { woken.push({ sessionId, message }); return { status: 'delivered' } }),
        declareSource: overrides.declareSource ?? ((kind, declaration) => { declares.push({ kind, declaration }) }),
        mainSessionId: overrides.mainSessionId ?? (() => 'S-1'),
        timezone: overrides.timezone ?? 'Asia/Shanghai',
        report: overrides.report ?? ((kind, detail) => { reports.push({ kind, ...detail }) }),
        logger: overrides.logger,
        table: overrides.table ?? (name => tables.get(name)),
        llm: overrides.llm ?? (() => fakeRuntime),
        now: overrides.now ?? (() => NOW),
    })
    return { h, reports, woken, declares, fakeRuntime, tables }
}

test('gateSignalOf：deepseek-account 余额不足', () => {
    const signal = gateSignalOf('deepseek-account', { code: 'ACCOUNT_QUOTA', status: 402, message: 'Insufficient Balance (request_id: abc)' }, NOW)
    assert.equal(signal.cause, 'account')
    assert.match(signal.reason, /DeepSeek 余额不足/)
    assert.match(signal.reason, /Insufficient Balance/)
})

test('gateSignalOf：ChatGPT usage limit (pro) 带 ~42 min 算出 resetsAt', () => {
    const signal = gateSignalOf('openai-codex', { code: 'QUOTA', message: 'You have hit your ChatGPT usage limit (pro). Try again in ~42 min.' }, NOW)
    assert.equal(signal.cause, 'usage')
    assert.equal(signal.resetsAt, NOW + 42 * 60_000)
})

test('gateSignalOf：单独的 RATE_LIMIT 交 null，别的提供方交 null', () => {
    assert.equal(gateSignalOf('openai-codex', { code: 'RATE_LIMIT', message: 'rate limited' }, NOW), null)
    assert.equal(gateSignalOf('deepseek-account', { code: 'RATE_LIMIT', message: 'rate limited' }, NOW), null)
    assert.equal(gateSignalOf('claude-code', { code: 'QUOTA', message: 'The usage limit has been reached' }, NOW), null)
})

test('闸门开着时上游交来额度用完：关闸门、reject 记 delivered、块改写成 USAGE_LIMIT', async () => {
    const { h } = makeQuota()
    await h.load()
    const gate = h.gate('openai-codex')
    const next = async function* () {
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'Codex error: The usage limit has been reached' } } }
    }
    const chunks = await drain(h.guard({ provider: 'openai-codex', model: 'gpt-6-luna', sessionId: 'S-1', messages: [user('hi')] }, next))
    assert.equal(chunks[0].type, 'text-delta', '出错前的块照转交')
    const finish = chunks.find(chunk => chunk.type === 'finish')
    assert.equal(finish.reason.failure.code, 'USAGE_LIMIT')
    assert.equal(finish.reason.failure.status, 429)
    assert.match(finish.reason.failure.message, /额度用完/)
    assert.match(finish.reason.failure.message, /恢复后自动接着处理/)
    assert.equal(gate.limited(), true)
    assert.equal(gate.snapshot().backlog['S-1'].delivered, 1)
})

test('闸门关着时原生会话请求：不调 next、交 USAGE_LIMIT、reject 记 pending（末尾两条 user 消息）', async () => {
    const { h } = makeQuota()
    await h.load()
    const gate = h.gate('openai-codex')
    gate.close({ cause: 'usage', reason: 'x', resetsAt: null })
    let calledNext = false
    const next = async function* () { calledNext = true; yield { type: 'finish', reason: { kind: 'stop' } } }
    const messages = [user('a'), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, user('b'), user('c')]
    const chunks = await drain(h.guard({ provider: 'openai-codex', model: 'gpt-6-luna', sessionId: 'S-1', messages }, next))
    assert.equal(calledNext, false, '没调 next')
    const finish = chunks.find(chunk => chunk.type === 'finish')
    assert.equal(finish.reason.failure.code, 'USAGE_LIMIT')
    assert.equal(gate.snapshot().backlog['S-1'].pending, 2)
})

test('账号用不了：交 ACCOUNT_UNAVAILABLE，文字里有原因', async () => {
    const { h } = makeQuota()
    await h.load()
    const next = async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'Your authentication token has expired. Please try refreshing it.' } } }
    }
    const chunks = await drain(h.guard({ provider: 'openai-codex', model: 'gpt-6-luna', sessionId: 'S-1', messages: [user('hi')] }, next))
    const finish = chunks.find(chunk => chunk.type === 'finish')
    assert.equal(finish.reason.failure.code, 'ACCOUNT_UNAVAILABLE')
    assert.equal(finish.reason.failure.status, 403)
    assert.match(finish.reason.failure.message, /账号用不了/)
    assert.match(finish.reason.failure.message, /重新登录/)
})

test('原生账号停用：首轮失败登记用户消息，后台带出旧消息不探测，无 ID 的新用户输入仍能触发', async t => {
    const { h } = makeQuota()
    t.after(() => h.stop())
    await h.load()
    const gate = h.gate('openai-codex')
    const schedule = t.mock.method(gate, 'schedule')
    const input = { ...user('在吗'), id: 'u1', source: { kind: 'user', principal: { kind: 'owner' } } }
    const guard = (messages, next = async function* () { assert.fail('预拦时不调用上游') }) =>
        drain(h.guard({ provider: 'openai-codex', sessionId: 'S-1', messages }, next))
    const first = await guard([input], async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'Your authentication token has expired. Please try refreshing it.' } } }
    })
    assert.equal(first.at(-1).reason.failure.code, 'ACCOUNT_UNAVAILABLE')
    assert.equal(gate.record.backlog['S-1'].delivered, 1)
    assert.deepEqual(schedule.mock.calls.map(call => call.arguments), [[]])

    const reflection = { ...user('后台思考'), id: 'r1', source: { kind: 'reflection' } }
    await guard([input, reflection])
    assert.equal(schedule.mock.callCount(), 1)
    const blocked = await guard([input, { role: 'assistant' }, { ...input, id: undefined }])
    assert.equal(blocked.at(-1).reason.failure.code, 'ACCOUNT_UNAVAILABLE')
    assert.deepEqual(schedule.mock.calls.map(call => call.arguments), [[], [{ probeNow: true }]])
})

test('提供方不在配置、执行方不是原生：原样放过，闸门不动', async () => {
    const { h } = makeQuota({ executorOf: async () => ({ id: 'agent-sdk' }) })
    await h.load()
    const gate = h.gate('openai-codex')
    const next = async function* () { yield { type: 'finish', reason: { kind: 'stop' } } }
    let chunks = await drain(h.guard({ provider: 'openai-codex', model: 'gpt-6-luna', sessionId: 'S-1', messages: [user('hi')] }, next))
    assert.equal(chunks.length, 1, '执行方不是原生，原样放过')
    chunks = await drain(h.guard({ provider: 'other', model: 'x', sessionId: 'S-1', messages: [user('hi')] }, next))
    assert.equal(chunks.length, 1, '提供方不在配置，原样放过')
    assert.equal(gate.limited(), false)
})

test('state、detail：有闸门开着、有闸门关着、没有闸门', async () => {
    const { h } = makeQuota()
    await h.load()
    const gate = h.gate('openai-codex')
    assert.equal(await h.state('S-1'), 'ok')
    assert.equal((await h.detail('S-1')).cause, null)
    gate.close({ cause: 'usage', reason: 'x', resetsAt: null })
    assert.equal(await h.state('S-1'), 'limited')
    assert.equal((await h.detail('S-1')).cause, 'usage')
    const { h: h2 } = makeQuota({ providerOf: async () => 'other' })
    await h2.load()
    assert.equal(await h2.state('S-1'), 'unknown')
    assert.equal(await h2.detail('S-1'), null)
})

test('子会话的 roleOf 交 background', () => {
    const { h } = makeQuota({
        headerOf: id => (id === 'S-2' ? { parentSession: 'S-1' } : undefined),
        roleOf: () => 'worker',
    })
    assert.equal(h.roleOf('S-1'), 'worker')
    assert.equal(h.roleOf('S-2'), 'background')
    const { h: h2 } = makeQuota({
        headerOf: () => ({ delegationDepth: 1 }),
        roleOf: () => 'worker',
    })
    assert.equal(h2.roleOf('S-3'), 'background')
})

test('probe：假的 LlmRuntime 交成功 → 恢复', async () => {
    const { h, fakeRuntime } = makeQuota()
    await h.load()
    const gate = h.gate('openai-codex')
    gate.close({ cause: 'usage', reason: 'x', resetsAt: null })
    assert.equal(gate.limited(), true)
    fakeRuntime.stream = async function* () { yield { type: 'finish', reason: { kind: 'stop' } } }
    await gate.probe()
    assert.equal(gate.limited(), false)
})

test('probe：交额度失败 → 仍关着', async () => {
    const { h, fakeRuntime } = makeQuota()
    await h.load()
    const gate = h.gate('openai-codex')
    gate.close({ cause: 'usage', reason: 'x', resetsAt: null })
    fakeRuntime.stream = async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', message: 'The usage limit has been reached' } } }
    }
    await gate.probe()
    assert.equal(gate.limited(), true)
})

test('development_fake 重启后复查额度积压：非本人 /compact 算已答，本人 /compact 仍需唤醒', async (t) => {
    const provider = 'openai-codex'
    const gates = memoryTable()
    const { h: previous } = makeQuota({
        table: () => gates,
        deliver: async () => {
            previous.stop()
            return { status: 'delivered' }
        },
    })
    t.after(() => previous.stop())
    await previous.load()
    const gate = previous.gate(provider)
    gate.close({ cause: 'usage', reason: 'x', resetsAt: null })
    gate.reject('S-1', { pending: 1 })
    gate.reject('S-2', { pending: 1 })
    gate.recover('probe')
    await gate.waking

    const woken = []
    const resumed = makeQuota({
        table: () => gates,
        readEvents: async id => [
            { type: 'turn/start', time: NOW + 1, data: { turn: 1 } },
            { type: 'user/message', time: NOW + 2, data: {
                ...user('/compact 保留第三章'),
                source: id === 'S-1'
                    ? { kind: 'agent-message', intent: 'prompt', senderSessionId: 'development_fake-parent' }
                    : { kind: 'user', intent: 'prompt', principal: { kind: 'owner' } },
            } },
            { type: 'turn/end', time: NOW + 3, data: { turn: 1, reason: { kind: 'completed' } } },
        ],
        deliver: async id => { woken.push(id); return { status: 'unavailable' } },
    }).h
    t.after(() => resumed.stop())
    await resumed.load()
    const restored = resumed.gate(provider)
    await restored.waking
    const sessions = restored.snapshot().last.sessions
    assert.equal(sessions['S-1'].answeredAt, NOW + 3)
    assert.equal(sessions['S-1'].wake, 'answered')
    assert.equal(sessions['S-2'].answeredAt, null)
    assert.deepEqual(woken, ['S-2'])
})

test('handedOver：遍历全部提供方的闸门，不只看会话当前的那一个', async () => {
    const providers = {
        'openai-codex': { product: 'ChatGPT', probeModel: 'gpt-6-luna' },
        'deepseek-account': { product: 'DeepSeek', probeModel: 'deepseek-flash' },
    }
    const { h } = makeQuota({
        config: { probeMinutes: 30, providers },
        providerOf: async () => 'openai-codex',
        // 恢复后的唤醒交不出去：记成 unavailable，不占着等待。
        deliver: async () => ({ status: 'unavailable', reason: 'NO_DELIVERY' }),
    })
    await h.load()
    for (const provider of Object.keys(providers)) {
        const gate = h.gate(provider)
        gate.close({ resetsAt: null })
        gate.reject('S-9', { pending: 1 })
        gate.recover('probe')
        await gate.waking
        assert.equal(gate.snapshot().last.sessions['S-9'].wake, 'unavailable', provider)
    }
    assert.equal(typeof h.handedOver, 'function', '交回的接口里有它')
    await h.handedOver('S-9')
    for (const provider of Object.keys(providers)) {
        assert.equal(h.gate(provider).snapshot().last.sessions['S-9'].wake, 'handed-over', provider)
    }
})
