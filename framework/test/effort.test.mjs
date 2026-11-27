/**
 * 场景档位与按模型套推理强度：fitEffort 的取值规则与边界；createEffort 的配置校验；of 的角色、多家声明、
 * 声明失败与注销；applyNative 的模型重选、不动与失败上报。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createEffort, fitEffort } from '../core/effort.js'

/** 建一个 core.effort 实例，异常进数组，方便断言。 */
function makeEffort(options = {}) {
    const reports = []
    const effort = createEffort({
        report: (kind, detail) => reports.push({ kind, text: detail?.text, data: detail?.data }),
        ...options,
    })
    return { effort, reports }
}

/** 假原生 Agent：照上游的样子，select 以后 current 就是新的选择；记下 select 的调用。 */
function fakeAgent(initial, select) {
    const calls = []
    let current = initial
    return {
        agent: {
            session: { id: 's9' },
            model: {
                current: () => current,
                select: selection => {
                    calls.push(selection)
                    if (select !== undefined) select(selection)
                    current = selection
                },
            },
        },
        calls,
        /** 测试里模拟别处换了模型（不经 applyNative）。 */
        switchTo: (selection) => { current = selection },
    }
}

test('fitEffort 的五个例子', () => {
    assert.equal(fitEffort('xhigh', ['off', 'low', 'high', 'max']), 'high')
    assert.equal(fitEffort('medium', ['off', 'low', 'high', 'max']), 'low')
    assert.equal(fitEffort('high', ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']), 'high')
    assert.equal(fitEffort('low', ['xhigh', 'max']), 'xhigh')
    assert.equal(fitEffort('high', []), undefined)
})

test('fitEffort 不认识的档位抛 TypeError；不认识的 id 忽略', () => {
    assert.throws(() => fitEffort('ultra', ['off', 'low', 'high', 'max']), TypeError)
    assert.equal(fitEffort('high', ['off', 'low', 'ultra', 'high']), 'high')
    assert.equal(fitEffort('high', ['ultra', 'max']), 'max')
    assert.equal(fitEffort('high', ['off']), undefined)
    assert.equal(fitEffort('high', ['ultra']), undefined)
})

test('createEffort 的 defaultTier 或 roleTiers 写了不认识的档位抛 TypeError', () => {
    assert.throws(() => createEffort({ defaultTier: 'ultra', roleOf: () => null, report: () => {} }), TypeError)
    assert.throws(() => createEffort({ roleTiers: { hub: 'ultra' }, roleOf: () => null, report: () => {} }), TypeError)
})

test('of 几家声明取最高', async () => {
    const { effort } = makeEffort({ roleOf: () => null })
    effort.declare(() => 'medium')
    effort.declare(() => 'xhigh')
    assert.equal(await effort.of('s1'), 'xhigh')
})

test('of 声明给了不认识的档位报 core/effort-invalid 并忽略', async () => {
    const { effort, reports } = makeEffort({ roleOf: () => null })
    effort.declare(() => 'ultra')
    assert.equal(await effort.of('s1'), 'high')
    assert.equal(reports.length, 1)
    assert.equal(reports[0].kind, 'core/effort-invalid')
    assert.match(reports[0].text, /ultra/)
    assert.deepEqual(reports[0].data, { sessionId: 's1' })
})

test('of 声明抛错、reject、超时都报 core/effort-provider-failed 并忽略', async () => {
    const { effort, reports } = makeEffort({ roleOf: () => null, timeoutMs: 10 })
    effort.declare(() => { throw new Error('炸了') })
    effort.declare(() => Promise.reject(new Error('拒了')))
    effort.declare(() => new Promise(() => {}))
    assert.equal(await effort.of('s1'), 'high')
    assert.equal(reports.length, 3)
    assert.deepEqual(reports.map(report => report.kind), [
        'core/effort-provider-failed', 'core/effort-provider-failed', 'core/effort-provider-failed',
    ])
    assert.equal(reports[0].text, '推理强度的声明出错（炸了）')
    assert.equal(reports[1].text, '推理强度的声明出错（拒了）')
    assert.equal(reports[2].text, '推理强度的声明超时（10 毫秒）')
    assert.deepEqual(reports.map(report => report.data), [
        { sessionId: 's1' }, { sessionId: 's1' }, { sessionId: 's1' },
    ])
})

test('applyNative DeepSeek 式的支持、场景 xhigh 时选成 high', async () => {
    const { effort } = makeEffort({ roleOf: () => 'hub', roleTiers: { hub: 'xhigh' } })
    const { agent, calls } = fakeAgent({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' })
    const result = await effort.applyNative(agent, () => ['off', 'low', 'high', 'max'])
    assert.deepEqual(result, { tier: 'xhigh', want: 'high', changed: true })
    assert.deepEqual(calls, [{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }])
})

test('applyNative 等的时候模型被别处换了：不选，不把刚换的模型换回去', async () => {
    const { effort } = makeEffort({ roleOf: () => 'hub', roleTiers: { hub: 'xhigh' } })
    const fake = fakeAgent({ provider: 'deepseek', model: 'deepseek-chat' })
    const result = await effort.applyNative(fake.agent, async () => {
        fake.switchTo({ provider: 'agent-sdk', model: 'opus' })
        return ['off', 'low', 'high', 'max']
    })
    assert.equal(result.changed, false)
    assert.deepEqual(fake.calls, [])
    assert.deepEqual(fake.agent.model.current(), { provider: 'agent-sdk', model: 'opus' })
})

test('pick 按会话的档位和模型支持的档位给出要带的推理强度；模型不支持时是 undefined', async () => {
    const { effort } = makeEffort({ roleOf: id => (id === 'hub-1' ? 'hub' : null), roleTiers: { hub: 'xhigh' } })
    const gpt = () => ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    assert.equal(await effort.pick('hub-1', 'openai', 'gpt-x', gpt), 'xhigh')
    assert.equal(await effort.pick('child', 'openai', 'gpt-x', gpt), 'high')
    assert.equal(await effort.pick('child', 'agent-sdk', 'opus', () => undefined), undefined)
})

test('applyNative select 抛错时报 core/effort-apply-failed 不抛', async () => {
    const { effort, reports } = makeEffort({ roleOf: () => 'hub', roleTiers: { hub: 'xhigh' } })
    const { agent } = fakeAgent({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }, () => { throw new Error('选不了') })
    const result = await effort.applyNative(agent, () => ['off', 'low', 'high', 'max'])
    assert.deepEqual(result, { changed: false })
    assert.equal(reports.length, 1)
    assert.equal(reports[0].kind, 'core/effort-apply-failed')
    assert.match(reports[0].text, /s9/)
    assert.match(reports[0].text, /选不了/)
    assert.deepEqual(reports[0].data, { sessionId: 's9' })
})
