/**
 * CLI 执行方：agy 一轮失败的分类（`cli/agy/failure.js`）。
 *
 * 测试数据都是编的：错误体按 Google API 的格式造，报错文字是编的句子。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { describeError, ACCOUNT_UNAVAILABLE, USAGE_LIMIT } from '@loveandbeepbrother/dsh-galatea/executor'

import { ACCOUNT_REASONS, CODES, NOT_FOUND_PATTERNS, classify, probeOutcome, upstreamFailure } from '../agy/failure.js'

/** Google API 的错误体；`details` 给 `null` 时不写这一项。 */
function googleBody({ code = 400, status = null, message = '出错了', details = null } = {}) {
    const error = { code }
    if (status !== null) error.status = status
    error.message = message
    if (details !== null) error.details = details
    return JSON.stringify({ error })
}

/** `google.rpc.QuotaFailure` 那一项。 */
function quotaFailure(...quotaIds) {
    return {
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: quotaIds.map(quotaId => ({ quotaMetric: 'generate_content_free_tier_requests', quotaId })),
    }
}

/** `google.rpc.ErrorInfo` 那一项。 */
function errorInfo(reason) {
    return { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' }
}

/** 转发这一轮的记录：最后一个请求的结局和错误。 */
function forwardRecord(status, { own = null, body = '出错了', unrecognized = null } = {}) {
    return {
        requests: 1,
        statuses: [status],
        lastStatus: status,
        lastError: status >= 400 ? { status, body, own } : null,
        unrecognized,
    }
}

test('upstreamFailure：429 按天的配额是额度用完，按分钟的、没有 details 的是短暂限流；key 和账号的问题归账号，5xx 归服务端，别的认不出', () => {
    assert.equal(CODES.USAGE_LIMIT, USAGE_LIMIT)
    assert.equal(CODES.ACCOUNT_UNAVAILABLE, ACCOUNT_UNAVAILABLE)
    assert.equal(CODES.TRANSPORT, 'TRANSPORT')
    assert.equal(Object.isFrozen(CODES), true)
    assert.equal(Object.isFrozen(ACCOUNT_REASONS), true)
    assert.equal(Object.isFrozen(NOT_FOUND_PATTERNS), true)
    for (const reason of ['API_KEY_INVALID', 'API_KEY_EXPIRED', 'API_KEY_SERVICE_BLOCKED', 'BILLING_DISABLED', 'SERVICE_DISABLED', 'CONSUMER_SUSPENDED']) {
        assert.equal(ACCOUNT_REASONS.has(reason), true, `账号不能用的原因里有 ${reason}`)
    }

    const daily = upstreamFailure(429, googleBody({
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: '这一天的额度用完了',
        details: [quotaFailure('GenerateRequestsPerDayPerProjectPerModel')],
    }))
    assert.equal(daily.code, USAGE_LIMIT)
    assert.equal(daily.recognized, true)
    assert.deepEqual(daily.gate, { cause: 'usage', reason: describeError({ message: '这一天的额度用完了', code: 429 }), resetsAt: null })
    assert.equal(daily.detail.status, 429)
    assert.equal(daily.detail.googleStatus, 'RESOURCE_EXHAUSTED')

    const perMinute = upstreamFailure(429, googleBody({
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        details: [quotaFailure('GenerateRequestsPerMinutePerProjectPerModel')],
    }))
    assert.equal(perMinute.code, CODES.RATE_LIMIT)
    assert.equal(perMinute.gate, null)

    const throttled = upstreamFailure(429, '代理回的一句话：too many requests')
    assert.equal(throttled.code, CODES.RATE_LIMIT)
    assert.equal(throttled.gate, null)
    assert.equal(throttled.detail.googleStatus, null)

    const invalidKey = upstreamFailure(400, googleBody({ code: 400, message: 'API key not valid', details: [errorInfo('API_KEY_INVALID')] }))
    assert.equal(invalidKey.code, ACCOUNT_UNAVAILABLE)
    assert.deepEqual(invalidKey.gate, { cause: 'account', reason: 'API_KEY_INVALID', resetsAt: null })

    const billing = upstreamFailure(403, googleBody({ code: 403, message: '计费已停用', details: [errorInfo('BILLING_DISABLED')] }))
    assert.equal(billing.code, ACCOUNT_UNAVAILABLE)
    assert.equal(billing.gate.cause, 'account')
    assert.equal(billing.gate.reason, 'BILLING_DISABLED')

    const unauthenticated = upstreamFailure(401, googleBody({ code: 401, status: 'UNAUTHENTICATED', message: '没有登录' }))
    assert.equal(unauthenticated.code, ACCOUNT_UNAVAILABLE)
    assert.deepEqual(unauthenticated.gate, { cause: 'account', reason: 'UNAUTHENTICATED', resetsAt: null })

    for (const status of [500, 503, 504]) {
        const server = upstreamFailure(status, googleBody({ code: status, message: '服务端出错' }))
        assert.equal(server.code, CODES.SERVER, `${status} 归服务端出错`)
        assert.equal(server.recognized, true)
    }

    const invalidArgument = upstreamFailure(400, googleBody({ code: 400, status: 'INVALID_ARGUMENT', message: '请求格式不对' }))
    assert.equal(invalidArgument.code, CODES.CLI_TURN_FAILED)
    assert.equal(invalidArgument.recognized, false)
    assert.equal(invalidArgument.detail.message, describeError({ message: '请求格式不对', code: 400 }))

    const html = upstreamFailure(502, '<html><body>502 Bad Gateway</body></html>')
    assert.equal(html.code, CODES.SERVER)
    assert.equal(html.detail.googleStatus, null)
    assert.match(html.detail.message, /^<html>/)
})

test('classify 的顺序：超时最先，转发认不出是版本问题，转发自己回的四种错误各归各，上游的错误交给 upstreamFailure', () => {
    const timedOut = classify({
        forward: forwardRecord(500, { own: 'internal', body: 'DSH 转发出错：连接被重置' }),
        exitCode: null,
        result: { status: 'ERROR', error: '被打断了' },
        timedOut: true,
        version: '1.5.8',
    })
    assert.equal(timedOut.code, CODES.CLI_TIMEOUT)
    assert.match(timedOut.reason, /超过了时限/)
    const idle = classify({ exitCode: 0, answered: true, timedOut: 'idle', idleMinutes: 45 })
    assert.equal(idle.code, CODES.CLI_TIMEOUT)
    assert.match(idle.reason, /连续 45 分钟无进展/)
    const wall = classify({ exitCode: 0, answered: true, timedOut: 'wall', turnMinutes: 240 })
    assert.equal(wall.code, CODES.CLI_TIMEOUT)
    assert.match(wall.reason, /240 分钟墙钟上限/)

    const version = classify({
        forward: forwardRecord(400, { own: 'unrecognized', body: 'DSH 转发认不出这个模型请求，这一轮先不跑', unrecognized: { reason: 'path' } }),
        exitCode: 0,
        result: { status: 'ERROR' },
        version: '1.5.9',
    })
    assert.equal(version.code, CODES.CLI_VERSION)
    assert.match(version.reason, /1\.5\.9/)
    assert.deepEqual(version.detail.unrecognized, { reason: 'path' })
    assert.match(version.reason, /path/)

    const gateClosed = classify({ forward: forwardRecord(429, { own: 'gate', body: 'DSH：额度闸门关着，这个请求先不发' }), exitCode: 1, version: '1.5.8' })
    assert.equal(gateClosed.code, USAGE_LIMIT)
    assert.equal(gateClosed.gate, null)
    assert.match(gateClosed.reason, /额度闸门关着/)

    const missingKey = classify({ forward: forwardRecord(500, { own: 'key', body: 'DSH 转发拿不到 API key：凭据服务没有这个条目' }), exitCode: 1, version: '1.5.8' })
    assert.equal(missingKey.code, ACCOUNT_UNAVAILABLE)
    assert.deepEqual(missingKey.gate, { cause: 'account', reason: 'DSH 里拿不到 Gemini API key', resetsAt: null })
    assert.match(missingKey.reason, /key 或账号不能用/)

    const transport = classify({ forward: forwardRecord(502, { own: 'transport', body: 'DSH 转发连不上上游：fetch failed' }), exitCode: 1, version: '1.5.8' })
    assert.equal(transport.code, CODES.TRANSPORT)
    assert.equal(transport.gate, null)
    assert.match(transport.reason, /连不上上游/)

    const internal = classify({ forward: forwardRecord(500, { own: 'internal', body: 'DSH 转发出错：请求体没发完就断了' }), exitCode: 1, version: '1.5.8' })
    assert.equal(internal.code, CODES.CLI_TURN_FAILED)
    assert.equal(internal.recognized, true)
    assert.match(internal.reason, /转发出错/)

    const upstream = classify({
        forward: forwardRecord(429, {
            own: null,
            body: googleBody({
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: '这一天的额度用完了',
                details: [quotaFailure('GenerateRequestsPerDayPerProjectPerModel')],
            }),
        }),
        exitCode: 1,
        version: '1.5.8',
    })
    assert.equal(upstream.code, USAGE_LIMIT)
    assert.equal(upstream.gate.cause, 'usage')
    assert.match(upstream.reason, /HTTP 429，RESOURCE_EXHAUSTED/)
    assert.match(upstream.reason, /这一天的额度用完了/)
})

test('agy 自己失败：标准错误说对话找不到归 CLI_NOT_FOUND，退出码非零归认不出的失败，result.error 是对象时取它的 message', () => {
    const notFound = classify({
        forward: undefined,
        exitCode: 1,
        result: { status: 'ERROR', error: '恢复会话时出错' },
        stderr: 'warning: conversation "demo-conv-1" not found',
        version: '1.5.8',
    })
    assert.equal(notFound.code, CODES.CLI_NOT_FOUND)
    assert.match(notFound.reason, /找不到要续接的对话/)
    assert.ok(
        NOT_FOUND_PATTERNS.some(pattern => pattern.test('warning: conversation "demo-conv-1" not found')),
        '占位正则要认得出这句子',
    )

    const failed = classify({ forward: undefined, exitCode: 1, result: null, stderr: 'Error: something went wrong while writing the file', version: '1.5.8' })
    assert.equal(failed.code, CODES.CLI_TURN_FAILED)
    assert.equal(failed.recognized, false)
    assert.equal(failed.detail.sample, 'Error: something went wrong while writing the file')
    assert.match(failed.reason, /退出码 1，结局 没有/)

    const objectError = classify({ exitCode: 1, result: { status: 'ERROR', error: { message: '模型返回了空回复' } }, stderr: '', version: '1.5.8' })
    assert.equal(objectError.code, CODES.CLI_TURN_FAILED)
    assert.match(objectError.reason, /模型返回了空回复/)
})

test('账号模式：网络或登录超时可以重试，登录失效才关账号闸门', () => {
    for (const stderr of [
        'proxyconnect: dial tcp: ECONNREFUSED',
        'authentication failed or timed out',
        'auth timed out',
        'keyringAuth:  timed out',
    ]) {
        const failed = classify({ exitCode: 1, result: { error: 'not logged in' }, stderr, account: true })
        assert.equal(failed.code, CODES.TRANSPORT, stderr)
        assert.equal(failed.gate, null, stderr)
        assert.equal(failed.recognized, true, stderr)
    }

    for (const error of ['UNAUTHENTICATED', 'invalid_grant', 'needs authentication', 'login required', 'authentication required', 'not logged in']) {
        const failed = classify({ exitCode: 1, result: { error }, account: true })
        assert.equal(failed.code, ACCOUNT_UNAVAILABLE, error)
        assert.deepEqual(failed.gate, { cause: 'account', reason: error, resetsAt: null })
    }
})

test('账号模式：容量过载优先于配额信号，普通限流保持可重试', () => {
    for (const stderr of ['MODEL_CAPACITY_EXHAUSTED', 'PREFILL_QUEUE_OVERLOADED', '503', 'overloaded']) {
        const failed = classify({ exitCode: 1, result: { error: 'RESOURCE_EXHAUSTED' }, stderr, account: true })
        assert.equal(failed.code, CODES.SERVER, stderr)
        assert.equal(failed.gate, null, stderr)
    }

    for (const stderr of [
        'rate limit',
        'too many requests',
        '429',
        '429 RESOURCE_EXHAUSTED: rate limit exceeded',
        'RESOURCE_EXHAUSTED: too many requests per minute',
    ]) {
        const failed = classify({ exitCode: 1, stderr, account: true })
        assert.equal(failed.code, CODES.RATE_LIMIT, stderr)
        assert.equal(failed.gate, null, stderr)
    }
})

test('账号模式：硬配额耗尽关闭额度闸门并解析重置时间', () => {
    const now = () => Date.parse('2026-12-03T01:00:00Z')
    for (const [stderr, resetsAt] of [
        ['MODEL_QUOTA_EXHAUSTED', null],
        ['ERROR_REASON_QUOTA_EXHAUSTED', null],
        ['STOP_REASON_QUOTA_EXHAUSTED', null],
        ['GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED', null],
        ['QUOTA_EXHAUSTED', null],
        ['RESOURCE_EXHAUSTED: quota exceeded', null],
        ['429: quota exhausted, resets in 2h 30m', now() + 9_000_000],
        ['out of quota, reset after 45m', now() + 2_700_000],
        ['you have exhausted your capacity, resets in 90s', now() + 90_000],
        ['quota will reset at 2026-12-03T03:30:00Z', Date.parse('2026-12-03T03:30:00Z')],
        ['quota will reset at 2026-12-03T12:30:00.503+09:00', Date.parse('2026-12-03T03:30:00.503Z')],
        ['quota will reset at 2026-99-03T12:30:00Z', null],
        ['Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h48m2s.', now() + (3 * 3600 + 48 * 60 + 2) * 1000],
    ]) {
        const failed = classify({ exitCode: 1, stderr, account: true, now })
        assert.equal(failed.code, USAGE_LIMIT, stderr)
        assert.deepEqual(failed.gate, { cause: 'usage', reason: stderr, resetsAt })
        assert.equal(failed.recognized, true, stderr)
    }

    const failed = classify({ exitCode: 1, stderr: 'QUOTA_EXHAUSTED' })
    assert.equal(failed.code, CODES.CLI_TURN_FAILED)
    assert.equal(failed.gate, null)
})

test('probeOutcome：通了算恢复，连不上说不清，额度还没恢复和 key 不能用算还关着，短暂限流和 5xx 说不清', () => {
    assert.deepEqual(probeOutcome({ ok: true, status: 200, body: '{}' }), { status: 'allowed', via: 'probe' })
    assert.deepEqual(probeOutcome({ ok: false, status: 0, body: '连不上上游' }), { status: 'unknown', via: 'probe' })

    const exhausted = probeOutcome({
        ok: false,
        status: 429,
        body: googleBody({
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: '这一天的额度用完了',
            details: [quotaFailure('GenerateRequestsPerDayPerProjectPerModel')],
        }),
    })
    assert.deepEqual(exhausted, { status: 'rejected', via: 'probe', cause: 'usage', reason: describeError({ message: '这一天的额度用完了', code: 429 }) })

    const keyGone = probeOutcome({ ok: false, status: 400, body: googleBody({ code: 400, message: 'API key not valid', details: [errorInfo('API_KEY_INVALID')] }) })
    assert.equal(keyGone.status, 'rejected')
    assert.equal(keyGone.cause, 'account')
    assert.equal(keyGone.reason, 'API_KEY_INVALID')

    const perMinute = probeOutcome({
        ok: false,
        status: 429,
        body: googleBody({ code: 429, status: 'RESOURCE_EXHAUSTED', details: [quotaFailure('GenerateRequestsPerMinutePerProjectPerModel')] }),
    })
    assert.equal(perMinute.status, 'unknown')

    assert.equal(probeOutcome({ ok: false, status: 500, body: googleBody({ code: 500, message: '服务端出错' }) }).status, 'unknown')
})

test('classify：agy 自己说成功了，转发里最后一个请求出错也不算失败；认不出的请求照样算失败', () => {
    const forward = { requests: 3, statuses: [200, 200, 500], lastStatus: 500, lastError: { status: 500, body: '{}', own: null }, unrecognized: null }
    assert.equal(classify({ forward, exitCode: 0, result: { status: 'SUCCESS' }, stderr: '', version: '1.0.0' }), null)
    const rejected = { ...forward, lastStatus: 400, lastError: { status: 400, body: '', own: 'unrecognized' }, unrecognized: { reason: 'parts' } }
    assert.equal(classify({ forward: rejected, exitCode: 0, result: { status: 'SUCCESS' }, stderr: '', version: '1.0.0' }).code, 'CLI_VERSION')
})

test('classify：退出码非零时 answered 不算数，答完了照样失败', () => {
    const failed = classify({
        forward: forwardRecord(200),
        exitCode: 3,
        result: { status: 'ERROR', error: '某条旧错误' },
        answered: true,
        version: '1.5.8',
    })
    assert.notEqual(failed, null)
    assert.equal(failed.code, CODES.CLI_TURN_FAILED)
    assert.equal(failed.recognized, false)
    assert.match(failed.reason, /退出码 3/)
})
