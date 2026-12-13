// @runs-on: both
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { apply, Config } from '../index.js'
import { createQuotaReader, formatRemains, formatResetTime, parseMinimaxTokenPlan } from '../quota.js'

const key = 'fake-secret-token-xyz'
const env = { QUOTA_TEST_KEY: ` ${key} ` }
const url = 'https://quota.example.invalid/v1/token_plan/remains'
const timezone = 'Asia/Shanghai'
const now = () => 1234
const intervalEnd = Date.UTC(2026, 11, 4, 12)
const weeklyEnd = Date.UTC(2026, 11, 6, 16)
const quota = {
    kind: 'minimax-token-plan', url, apiKeyEnv: 'QUOTA_TEST_KEY', label: 'MiniMax Token Plan', models: ['m4'],
}
const record = {
    end_time: intervalEnd, remains_time: 15_828_398,
    weekly_end_time: weeklyEnd, weekly_remains_time: 203_028_398,
    current_interval_status: 1, current_weekly_status: 3,
}
const body = {
    model_remains: [
        { ...record, model_name: 'video', current_interval_remaining_percent: 100, current_weekly_remaining_percent: 100 },
        { ...record, model_name: 'general', current_interval_remaining_percent: 99, current_weekly_remaining_percent: 100 },
    ],
    base_resp: { status_code: 0, status_msg: 'success' },
}
const response = (value = body) => ({ ok: true, json: async () => value })
const securityCheck = result => assert.equal(JSON.stringify(result).includes(key), false)

test('规整 general 和 video 的两档余量，并生成按时区显示的摘要', async () => {
    const reader = createQuotaReader({ plan: quota }, {
        env, now, timezone,
        fetchImpl: async (requestUrl, options) => {
            assert.equal(requestUrl, url)
            assert.equal(options.method, 'GET')
            assert.equal(options.headers.Authorization === `Bearer ${key}`, true)
            assert.equal(options.headers.Accept, 'application/json')
            assert.ok(options.signal instanceof AbortSignal)
            return response()
        },
    })
    const result = await reader.query()
    const [plan] = result.sources
    const interval = {
        window: '5h', remainingPercent: 99, usedPercent: 1, remainsMs: 15_828_398,
        remainsText: '4 小时 23 分钟', resetAtMs: intervalEnd, resetAt: '12-04 20:00', status: 1,
    }
    const weekly = {
        window: 'weekly', remainingPercent: 100, usedPercent: 0, remainsMs: 203_028_398,
        remainsText: '2 天 8 小时', resetAtMs: weeklyEnd, resetAt: '12-07 00:00', status: 3,
    }
    assert.equal(result.checkedAt, 1234)
    assert.deepEqual(plan, {
        id: 'plan', label: 'MiniMax Token Plan', kind: 'minimax-token-plan', models: ['m4'], ok: true,
        pools: [
            { pool: 'general', interval, weekly },
            { pool: 'video', interval: { ...interval, remainingPercent: 100, usedPercent: 0 }, weekly },
        ],
        summary: 'MiniMax Token Plan（别名：m4）：general 5小时余 99%（重置 12-04 20:00）、周余 100%（重置 12-07 00:00）；video 5小时余 100%（重置 12-04 20:00）、周余 100%（重置 12-07 00:00）',
    })
    assert.equal(result.summary, plan.summary)
    securityCheck(result)
})

test('格式化短余量和无效值，非法时区按 UTC 显示', () => {
    assert.equal(formatRemains(15 * 60_000), '15 分钟')
    assert.equal(formatRemains(1), '< 1 分钟')
    assert.equal(formatRemains(-1), '0 分钟')
    assert.equal(formatRemains(Infinity), null)
    assert.equal(formatResetTime(intervalEnd, 'Bad/Timezone'), '12-04 12:00')
    assert.equal(formatResetTime(0, timezone), null)
    assert.equal(formatResetTime(NaN, timezone), null)
})

test('校验响应形状，保留其他池原序并裁剪已使用百分比', () => {
    assert.throws(() => parseMinimaxTokenPlan([]), /普通对象/)
    assert.throws(() => parseMinimaxTokenPlan({ model_remains: {} }), /model_remains.*数组/)
    const pools = parseMinimaxTokenPlan({ model_remains: [
        { model_name: 'video', current_interval_remaining_percent: -10, current_weekly_remaining_percent: 110 },
        { model_name: 'audio' },
        { model_name: 'general' },
    ] })
    assert.deepEqual(pools.map(pool => pool.pool), ['general', 'video', 'audio'])
    assert.equal(pools[1].interval.usedPercent, 100)
    assert.equal(pools[1].weekly.usedPercent, 0)
    assert.deepEqual(pools[2].interval, {
        window: '5h', remainingPercent: null, usedPercent: null, remainsMs: null,
        remainsText: null, resetAtMs: null, resetAt: null, status: null,
    })
})

test('按源名或别名选择，省略时并发查询全部源', async () => {
    const urls = []
    const otherUrl = 'https://quota.example.invalid/other'
    const reader = createQuotaReader({ plan: quota, other: { ...quota, url: otherUrl, label: '', models: ['other-model'] } }, {
        env,
        fetchImpl: requestUrl => { urls.push(requestUrl); return Promise.resolve(response()) },
    })
    assert.deepEqual((await reader.query({ source: ' plan ' })).sources.map(item => item.id), ['plan'])
    assert.deepEqual((await reader.query({ source: 'other-model' })).sources.map(item => item.id), ['other'])
    assert.deepEqual(urls.splice(0), [url, otherUrl])
    const pending = reader.query()
    assert.deepEqual(urls, [url, otherUrl])
    const result = await pending
    assert.deepEqual(result.sources.map(item => item.label), ['MiniMax Token Plan', 'other'])
    assert.equal(result.summary, result.sources.map(item => item.summary).join('\n'))
    await assert.rejects(reader.query({ source: 'unknown' }), /未找到.*plan（别名：m4）.*other（别名：other-model）/)
})

test('单源缺少环境变量时，同批已配置源仍成功', async () => {
    const reader = createQuotaReader({ missing: { ...quota, apiKeyEnv: 'QUOTA_TEST_MISSING' }, plan: quota }, {
        env, fetchImpl: async () => response(),
    })
    const result = await reader.query()
    assert.deepEqual(result.sources.map(item => item.ok), [false, true])
    assert.equal(result.sources[0].error, '环境变量 QUOTA_TEST_MISSING 未设置')
    assert.match(result.summary, /查询失败.*QUOTA_TEST_MISSING.*\n.*5小时余 99%/)
    securityCheck(result)
})

test('HTTP 错误只显示状态码', async () => {
    const reader = createQuotaReader({ plan: quota }, {
        env, fetchImpl: async () => ({ ok: false, status: 500, statusText: key, json: async () => assert.fail('读取了错误响应正文') }),
    })
    const result = await reader.query()
    assert.equal(result.sources[0].ok, false)
    assert.equal(result.sources[0].error, 'HTTP 500')
    securityCheck(result)
})

test('接口错误保留状态码和状态说明，遮蔽响应回显的密钥', async () => {
    const reader = createQuotaReader({ plan: quota }, {
        env, fetchImpl: async () => response({ ...body, base_resp: { status_code: 401, status_msg: `denied ${key}` } }),
    })
    const result = await reader.query()
    assert.equal(result.sources[0].ok, false)
    assert.match(result.sources[0].error, /status_code=401.*status_msg=denied \[已隐藏\]/)
    securityCheck(result)
})

test('成功响应里的池名和摘要也遮蔽密钥回显', async () => {
    const reader = createQuotaReader({ plan: quota }, {
        env, fetchImpl: async () => response({ model_remains: [{ ...record, model_name: key }] }),
    })
    const result = await reader.query()
    assert.equal(result.sources[0].pools[0].pool, '[已隐藏]')
    securityCheck(result)
})

test('非法 URL 不会发出请求', async () => {
    const reader = createQuotaReader({
        relative: { ...quota, url: '/remaining' }, scheme: { ...quota, url: 'ftp://quota.example.invalid/remaining' },
    }, { env, fetchImpl: async () => assert.fail('发出了非法请求') })
    const result = await reader.query()
    assert.deepEqual(result.sources.map(item => [item.ok, item.error]), [
        [false, '查询地址必须为绝对 HTTP/HTTPS URL'], [false, '查询地址必须为绝对 HTTP/HTTPS URL'],
    ])
    securityCheck(result)
})

test('请求异常和超时作为单源错误返回，外部异常正文不会回显', async () => {
    const timeoutUrl = 'https://quota.example.invalid/slow'
    const reader = createQuotaReader({ plan: quota, slow: { ...quota, url: timeoutUrl, timeoutMs: 1 } }, {
        env,
        fetchImpl: async (requestUrl, { signal }) => {
            if (requestUrl === timeoutUrl) await delay(1_000, undefined, { signal }).catch(() => { throw new Error(key) })
            throw new Error(key)
        },
    })
    const result = await reader.query()
    assert.deepEqual(result.sources.map(item => [item.ok, item.error]), [
        [false, '套餐余量请求失败'], [false, '套餐余量查询超时'],
    ])
    securityCheck(result)
})

test('未配置时返回空列表和提示', async () => {
    const reader = createQuotaReader(undefined, { env, now, fetchImpl: async () => assert.fail('发出了未配置的请求') })
    assert.deepEqual(await reader.query(), {
        checkedAt: 1234, sources: [], summary: '未配置外部套餐余量查询（delegate-framework.quotas）。',
    })
})

function harness(t, config) {
    const tools = new Map()
    const provided = {}
    const disposers = []
    let requests = 0
    const ctx = {
        core: {
            timezone,
            caller: exec => exec.who,
            tool: (definition, meta) => tools.set(definition.name, { definition, meta }),
            waits: { declareKind() {} },
            report() {},
        },
        storageDomain: { open: async () => ({ table: () => new Map() }) },
        effect: setup => {
            const dispose = setup()
            if (typeof dispose === 'function') disposers.push(dispose)
        },
        provide: (name, service) => { provided[name] = service },
    }
    apply(ctx, new Config(config), { routes: [], fetch: async () => { requests++; return response() }, env, now })
    t.after(async () => { for (const dispose of disposers.reverse()) await dispose() })
    return { tools, delegate: provided.delegate, requests: () => requests }
}

test('apply 注册只读工具、执行时复核调用方，并提供 delegate.quota', async t => {
    const h = harness(t, { quotas: { plan: quota } })
    const { definition, meta } = h.tools.get('assistant_delegate_quota')
    assert.equal(meta.effect, 'read')
    assert.equal(meta.team, true)
    assert.equal(meta.allow, h.tools.get('assistant_delegate_status').meta.allow)
    const expected = await h.delegate.quota({ source: 'm4' })
    assert.equal(expected.sources[0].pools[0].interval.resetAt, '12-04 20:00')
    const allowed = [
        ...['hub', 'worker', 'team'].map(role => ({ kind: 'session', role })),
        { kind: 'external' }, { kind: 'external', readOnly: true },
    ]
    for (const who of allowed) {
        assert.equal(meta.allow(who), true)
        assert.deepEqual(JSON.parse(await definition.execute({ source: 'm4' }, { who })), expected)
    }
    const denied = { kind: 'session', role: 'background' }
    assert.equal(meta.allow(denied), false)
    await assert.rejects(definition.execute({}, { who: denied }), /不能查看外部套餐余量/)
    assert.equal(h.requests(), 1 + allowed.length)
    securityCheck(expected)
})

test('仅配置了余量源时，派活工具描述包含查询提示', t => {
    const hint = 'Call assistant_delegate_quota before dispatching to inspect live remaining plan quotas.'
    assert.ok(harness(t, { quotas: { plan: quota } }).tools.get('assistant_delegate').definition.description.endsWith(hint))
    assert.equal(harness(t, {}).tools.get('assistant_delegate').definition.description.includes(hint), false)
})
