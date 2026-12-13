/**
 * CLI 执行方里 agy 一轮的失败分类。
 *
 * - 管什么：一轮结束后把失败归成 `CODES` 里的九类，DSH 据此决定等一会儿整轮重试（连不上上游、短暂限流、服务端出错）、
 *   关上额度闸门等恢复后唤醒会话（额度用完、key 或账号不能用）、从头交接再跑一次（续接的对话找不到），
 *   或者直接作为这一轮失败。这个模块只认，不动作。
 * - 为什么先看转发：agy 的模型请求都经 DSH 的转发（`cli/forward.js`）发出，转发记下了每个请求的状态码和出错时的正文，
 *   比 agy 转述的报错准。所以 `classify` 先看转发这一轮的记录（`lastStatus`、`lastError`、`unrecognized`），
 *   转发没问题才看 agy 自己的退出码、结局和标准错误。
 * - 转发按 HTTP 状态码、Google API 错误体里的 `error.status` 和 `details` 分类。账号模式不经转发，从 agy 的报错识别
 *   明确的网络、登录、容量和额度信号。续接的对话找不到时 agy 的标准错误也有对应信号。
 * - 认不出的归 `CLI_TURN_FAILED`，`recognized` 是 `false`，执行方据此报一条 `cli/unrecognized-error`。
 * - 真 key 不会出现在这里的任何输入里：`lastError.body` 是上游回给转发、转发原样留存的正文，转发自己造的错误只写状态码和说法，
 *   所以这个模块不用脱敏。
 *
 * 转发的记录形状（`forwarder.close(token)` 交回的）：`{ requests, statuses, lastStatus, lastError, unrecognized, usage,
 * lastPrompt, lastCached, systemChars }`；`lastError` 是 `{ status, body, own, transport? }`，`own` 是转发自己回的错误
 * （`unrecognized`、`gate`、`key`、`transport`、`internal`），上游回的是 `null`。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/agy/failure
 */

import { describeError, ACCOUNT_UNAVAILABLE, USAGE_LIMIT } from '@loveandbeepbrother/dsh-galatea/executor'
import { AGY_ACCOUNT_MODELS } from '../config.js'

/**
 * 一轮失败的类别。前三类由 DSH 等一会儿整轮重试；额度用完和账号不能用交给额度闸门，恢复后唤醒会话；
 * 找不到对话按从头交接再跑一次；其余（含超时、版本不对）作为这一轮失败。
 */
export const CODES = Object.freeze({
    TRANSPORT: 'TRANSPORT',
    RATE_LIMIT: 'RATE_LIMIT',
    SERVER: 'SERVER',
    USAGE_LIMIT,
    ACCOUNT_UNAVAILABLE,
    CLI_NOT_FOUND: 'CLI_NOT_FOUND',
    CLI_TIMEOUT: 'CLI_TIMEOUT',
    CLI_VERSION: 'CLI_VERSION',
    CLI_TURN_FAILED: 'CLI_TURN_FAILED',
})

/**
 * Google API 错误体里认得出来是“key 或账号不能用”的 `reason`（`google.rpc.ErrorInfo` 的）。
 * 这些都不是等一会儿能好的，要人去换 key、换号、处理计费。
 */
export const ACCOUNT_REASONS = Object.freeze(new Set([
    'API_KEY_INVALID',
    'API_KEY_EXPIRED',
    'API_KEY_SERVICE_BLOCKED',
    'BILLING_DISABLED',
    'SERVICE_DISABLED',
    'CONSUMER_SUSPENDED',
]))

/**
 * 认“续接的对话找不到”的报错文字。
 * agy 1.5.8 实测：`--conversation` 给的对话不在时它不报错，在标准错误里写一句 `warning: conversation "<编号>" not found`，
 * 然后开一段新对话照常跑（`init` 里是新编号，结局 SUCCESS）。所以执行方主要靠“`init` 的编号和要续接的不一样”当场认出来、
 * 停掉这一轮；这里的文字只是兜底（比如 `init` 之前就退了）。
 */
export const NOT_FOUND_PATTERNS = Object.freeze([
    /warning: conversation "[^"\n]*" not found/i,
])

/** 个人账号登录模式（不经转发）下从 agy 报错文字识别出的几类明确错误。 */
export const ACCOUNT_AUTH_PATTERN = /\bUNAUTHENTICATED\b|needs authentication|not logged in|login required|authentication required|invalid_grant/i
const ACCOUNT_AUTH_TIMEOUT_PATTERN = /authentication failed or timed out|auth timed out|keyringAuth:\s*timed out/i
const ACCOUNT_CAPACITY_PATTERN = /\b(?:MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|overloaded)\b|(?<!\.)\b503\b/i
const ACCOUNT_HARD_QUOTA_PATTERN = /\b(?:MODEL_QUOTA_EXHAUSTED|ERROR_REASON_QUOTA_EXHAUSTED|STOP_REASON_QUOTA_EXHAUSTED|GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED|QUOTA_EXHAUSTED)\b|\bquota exhausted\b|\bquota reached\b|\bout of quota\b|\byou have exhausted your capacity\b|\bquota will reset\b/i
const ACCOUNT_TRANSIENT_RATE_PATTERN = /rate[- ]?limit|too many requests|per[- ]?minute|\b(?:rpm|tpm)\b/i
const ACCOUNT_QUOTA_PATTERN = /\bRESOURCE_EXHAUSTED\b/i
const ACCOUNT_RATE_PATTERN = /rate[- ]?limit|too many requests|quota exceeded|\b429\b/i
const ACCOUNT_SERVER_PATTERN = /\b(?:UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\b|backend error|bad gateway|service unavailable|gateway timeout|\b50[024]\b/i
const ACCOUNT_TRANSPORT_PATTERN = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|dial tcp|proxyconnect|unexpected EOF|connection reset|connection refused|tls:|x509:|TLS handshake timeout|i\/o timeout|context deadline exceeded/i
const QUOTA_RESET_ISO_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})\b/i
const QUOTA_RESET_DELAY_PATTERN = /\bresets?\s+(?:in|after)\s+((?:\d+\s*[hms]\s*)+)\b/i
const RESET_UNIT_MS = { h: 3_600_000, m: 60_000, s: 1_000 }

/** 账号额度的重置时间用 epoch 毫秒表示。 */
function accountQuotaResetsAt(text, now) {
    const absolute = QUOTA_RESET_ISO_PATTERN.exec(text)
    const timestamp = absolute === null ? NaN : Date.parse(absolute[0])
    if (Number.isFinite(timestamp)) return timestamp

    const relative = QUOTA_RESET_DELAY_PATTERN.exec(text)
    if (relative === null) return null
    let delay = 0
    for (const [, quantity, unit] of relative[1].matchAll(/(\d+)\s*([hms])/gi)) {
        delay += Number(quantity) * RESET_UNIT_MS[unit.toLowerCase()]
    }
    const resetsAt = now() + delay
    return Number.isFinite(resetsAt) ? resetsAt : null
}

/**
 * 账号模式下，agy 启动拉取模型列表遇到短暂网络/TLS 超时时，会把有效模型误报为
 * `invalid model selection (...): model <id> is not recognized as a known model or custom model in settings`。
 * 只有捕获到的 `<id>` 属于已知模型表（或其档位后缀）时，才归类为可重试的 `TRANSPORT`；真正拼错的模型名仍归 `CLI_TURN_FAILED`。
 */
const ACCOUNT_MODEL_NOT_RECOGNIZED_PATTERN = /invalid model selection[\s\S]*?model\s+["']?([a-z0-9._-]+)["']?\s+is not recognized as a known model or custom model in settings/i

function knownModelSlugs(models) {
    const slugs = new Set()
    for (const entry of Array.isArray(models) && models.length > 0 ? models : AGY_ACCOUNT_MODELS) {
        if (typeof entry?.id !== 'string' || entry.id === '') continue
        const id = entry.id.toLowerCase()
        slugs.add(id)
        for (const effort of Array.isArray(entry.efforts) ? entry.efforts : []) {
            if (typeof effort === 'string' && effort !== '') slugs.add(`${id}-${effort.toLowerCase()}`)
        }
    }
    return slugs
}

/** 普通对象：不是数组、不是 null。 */
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 正文的前若干字；不是字符串时是空字符串。 */
function head(text, length) {
    return typeof text === 'string' ? text.slice(0, length) : ''
}

/** `retryDelay` 这种时长换成毫秒：`"20s"`、`"1.5s"`；认不出时是 `null`。 */
function retryDelayMs(value) {
    if (typeof value !== 'string') return null
    const match = /^(\d+(?:\.\d+)?)s$/.exec(value)
    return match === null ? null : Math.round(Number(match[1]) * 1000)
}

/** `type.googleapis.com/...` 这种 `@type` 是不是某一项。 */
function typeEndsWith(item, name) {
    return typeof item['@type'] === 'string' && item['@type'].endsWith(`google.rpc.${name}`)
}

/**
 * 从 Google API 的错误体里取出结构化信号。
 *
 * @param body - 上游回的正文（字符串）。
 * @returns `{ code, status, message, quotaIds, reasons, retryDelayMs }`；不是能解析成带 `error` 对象的 JSON 时是 `null`。
 */
export function googleError(body) {
    if (typeof body !== 'string') return null
    let parsed
    try {
        parsed = JSON.parse(body)
    } catch {
        return null
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.error)) return null
    const error = parsed.error
    const details = Array.isArray(error.details) ? error.details.filter(isPlainObject) : []
    const quotaIds = []
    const reasons = []
    let retryDelay = null
    for (const item of details) {
        if (typeEndsWith(item, 'QuotaFailure')) {
            for (const violation of Array.isArray(item.violations) ? item.violations : []) {
                if (isPlainObject(violation) && typeof violation.quotaId === 'string') quotaIds.push(violation.quotaId)
            }
        } else if (typeEndsWith(item, 'ErrorInfo')) {
            if (typeof item.reason === 'string') reasons.push(item.reason)
        } else if (typeEndsWith(item, 'RetryInfo') && retryDelay === null) {
            retryDelay = retryDelayMs(item.retryDelay)
        }
    }
    return {
        code: typeof error.code === 'number' ? error.code : null,
        status: typeof error.status === 'string' ? error.status : null,
        message: typeof error.message === 'string' ? error.message : null,
        quotaIds,
        reasons,
        retryDelayMs: retryDelay,
    }
}

/** Google 的错误体里当服务端出错处理的几种 `status`。 */
const SERVER_STATUSES = Object.freeze(['INTERNAL', 'UNAVAILABLE', 'DEADLINE_EXCEEDED'])

/**
 * 只看一个上游回的错误（`lastError.own === null` 那种）。
 *
 * @param status - HTTP 状态码。
 * @param body - 上游正文（可能不是 JSON）。
 * @returns `{ code, gate, recognized, detail }`；`gate` 是框架闸门要的 `{ cause, reason, resetsAt }`，不用关闸门时为 `null`。
 */
export function upstreamFailure(status, body) {
    const e = googleError(body)
    const detail = { status, googleStatus: e?.status ?? null, message: e?.message != null ? describeError(e) : describeError(head(body, 300)) }
    const httpStatus = typeof status === 'number' ? status : null
    const quotaIds = e?.quotaIds ?? []
    const reasons = e?.reasons ?? []

    if (httpStatus === 429 || e?.status === 'RESOURCE_EXHAUSTED') {
        if (quotaIds.some(id => /PerDay|PerMonth/i.test(id))) {
            return { code: USAGE_LIMIT, gate: { cause: 'usage', reason: detail.message, resetsAt: null }, recognized: true, detail }
        }
        return { code: CODES.RATE_LIMIT, gate: null, recognized: true, detail }
    }
    const accountReason = reasons.find(reason => ACCOUNT_REASONS.has(reason)) ?? null
    if (accountReason !== null || e?.status === 'UNAUTHENTICATED') {
        const reason = accountReason ?? 'UNAUTHENTICATED'
        return { code: ACCOUNT_UNAVAILABLE, gate: { cause: 'account', reason, resetsAt: null }, recognized: true, detail }
    }
    if ((httpStatus !== null && httpStatus >= 500) || SERVER_STATUSES.includes(e?.status)) {
        return { code: CODES.SERVER, gate: null, recognized: true, detail }
    }
    return { code: CODES.CLI_TURN_FAILED, gate: null, recognized: false, detail }
}

/** 各类的中文说法：写进理由给人和模型看。 */
const CODE_WORDS = Object.freeze({
    [CODES.TRANSPORT]: '连不上上游',
    [CODES.RATE_LIMIT]: '短暂限流',
    [CODES.SERVER]: '服务端出错',
    [CODES.USAGE_LIMIT]: '额度用完',
    [CODES.ACCOUNT_UNAVAILABLE]: 'key 或账号不能用',
})

/** 转发这一轮出错时的理由：`agy 这一轮失败：<说法>（HTTP <状态码>[，Google 的 status]：<message 前 200 字>）`。 */
function httpReason(detail, word) {
    const google = typeof detail.googleStatus === 'string' && detail.googleStatus !== '' ? `，${detail.googleStatus}` : ''
    const message = typeof detail.message === 'string' ? detail.message.slice(0, 200) : ''
    return `agy 这一轮失败：${word}（HTTP ${detail.status}${google}：${message}）`
}

/** `result.error` 的说法：字符串原样，对象取它的 `message`，其余是空字符串。 */
function errorText(error) {
    if (typeof error === 'string') return error
    if (isPlainObject(error) && typeof error.message === 'string') return error.message
    return ''
}

/**
 * 每条失败的 `detail` 都要有的几样：HTTP 状态、退出码、结局、认不出时报告用的原文（前 300 字，取
 * `lastError.body`、`result.error`、`stderr` 里第一个非空的）。
 */
function baseDetail({ forward, exitCode, result, stderr } = {}) {
    const lastError = forward?.lastError ?? null
    const first = [lastError?.body, errorText(result?.error), stderr]
        .find(text => typeof text === 'string' && text !== '') ?? ''
    return {
        status: typeof forward?.lastStatus === 'number' ? forward.lastStatus : null,
        exitCode: exitCode ?? null,
        resultStatus: result?.status ?? null,
        sample: first.slice(0, 300),
    }
}

/**
 * 一轮失败的原因。
 *
 * @param input.forward - 转发这一轮的记录（`forwarder.close(token)` 交回的），没发过请求时为 `undefined`。
 * @param input.exitCode - 进程退出码（被结束时可能是 `null`）。
 * @param input.result - 事件流的 `result` 对象，没有为 `null`。
 * @param input.stderr - 标准错误的最后一段，可能是空字符串。
 * @param input.timedOut - 超时标识，支持 `false`、`true`、`idle` 和 `wall`。
 * @param input.idleMinutes - 无进展时限（分钟）。
 * @param input.turnMinutes - 墙钟时限（分钟）。
 * @param input.version - agy 版本（写进理由）。
 * @param input.answered - 这一次运行主对话以写完的文字收尾：最后一段文字在所有工具步、子智能体步、出错步之后
 *   （事件读取器 `snapshot().answered`）。
 * @param input.now - 读取当前 epoch 毫秒的函数，用于换算账号额度的相对重置时间。
 * @returns 失败时 `{ code, reason, gate, recognized, detail }`；这一轮没失败时 `null`。
 */
export function classify(input = {}) {
    const {
        forward, exitCode = null, result = null, stderr = '', timedOut = false,
        idleMinutes = 30, turnMinutes = 480, version = '', answered = false, account = false, knownModels, now = Date.now,
    } = input ?? {}
    const detail = baseDetail(input ?? {})
    const lastError = forward?.lastError ?? null

    // 1. 被结束的一轮：别的都往后排。
    if (timedOut === 'idle' || timedOut === 'wall' || timedOut === true) {
        const reason = timedOut === 'idle' ? `agy 连续 ${idleMinutes} 分钟无进展，判定挂死，已结束这一轮`
            : `agy 这一轮超过了时限（${turnMinutes} 分钟墙钟上限），已结束`
        return { code: CODES.CLI_TIMEOUT, reason, gate: null, recognized: true, detail }
    }

    // 2. 转发认不出 agy 的模型请求：这一轮根本没跑，先核对版本和请求格式。
    const unrecognized = forward?.unrecognized ?? null
    if (unrecognized !== null) {
        return {
            code: CODES.CLI_VERSION,
            reason: `DSH 转发认不出 agy ${version} 的模型请求（${unrecognized.reason ?? '原因不明'}），这一轮先不跑；要先核对这个版本的请求格式`,
            gate: null,
            recognized: true,
            detail: { ...detail, unrecognized },
        }
    }

    // 这一次运行正常结束：转发里最后一个请求出错也不算这一轮失败（比如子智能体的请求重试完放弃了，主对话照样答完）。
    // 认不出的请求不在此列，上面已经按失败交回：那种请求根本没发出去，要让人看见。
    // `result` 是整段对话的累计：续接时以前出过的错一直挂在 `status`、`error` 上，所以不能只看它。
    // 进程退出码 0、这一次主对话以写完的文字收尾（在所有工具步、子智能体步、出错步之后），也算成功：
    // 中途出错、agy 自己接着答完的也在内。被取消、到了上限的一次停在工具步或没写完的文字上，不算答完。
    if (exitCode === 0 && (result?.status === 'SUCCESS' || answered === true)) return null

    // 3. 转发这一轮最后一个请求是出错的：按转发自己写的种类，或上游回的错误分。
    if (detail.status !== null && detail.status >= 400) {
        const own = lastError?.own ?? null
        const body = typeof lastError?.body === 'string' ? lastError.body : ''
        if (own === 'gate') {
            return { code: USAGE_LIMIT, reason: '额度闸门关着，这一轮先不跑', gate: null, recognized: true, detail }
        }
        if (own === 'key') {
            const reason = 'DSH 里拿不到 Gemini API key'
            return {
                code: ACCOUNT_UNAVAILABLE,
                reason: httpReason({ ...detail, message: body }, CODE_WORDS[ACCOUNT_UNAVAILABLE]),
                gate: { cause: 'account', reason, resetsAt: null },
                recognized: true,
                detail,
            }
        }
        if (own === 'transport') {
            return { code: CODES.TRANSPORT, reason: httpReason({ ...detail, message: body }, CODE_WORDS[CODES.TRANSPORT]), gate: null, recognized: true, detail }
        }
        if (own === 'internal') {
            return {
                code: CODES.CLI_TURN_FAILED,
                reason: httpReason({ ...detail, message: body }, '转发出错'),
                gate: null,
                recognized: true,
                detail,
            }
        }
        const upstream = upstreamFailure(lastError?.status ?? detail.status, body)
        const merged = { ...detail, ...upstream.detail }
        return {
            code: upstream.code,
            reason: httpReason(merged, CODE_WORDS[upstream.code] ?? '认不出的错误'),
            gate: upstream.gate,
            recognized: upstream.recognized,
            detail: merged,
        }
    }

    // 4. 转发没问题（或账号模式不经转发）：看 agy 自己。
    const stderrText = typeof stderr === 'string' ? stderr : ''
    const reported = errorText(result?.error) || stderrText
    if (NOT_FOUND_PATTERNS.some(pattern => pattern.test(stderrText) || pattern.test(reported))) {
        return { code: CODES.CLI_NOT_FOUND, reason: 'agy 找不到要续接的对话', gate: null, recognized: true, detail }
    }
    if (account === true) {
        const combined = [reported, stderrText].filter(text => text !== '').join('\n')
        const brief = (reported || stderrText).slice(-200)
        if (ACCOUNT_TRANSPORT_PATTERN.test(combined) || ACCOUNT_AUTH_TIMEOUT_PATTERN.test(combined)) {
            return { code: CODES.TRANSPORT, reason: `agy 网络连接失败或登录超时：${brief}`, gate: null, recognized: true, detail }
        }
        if (ACCOUNT_AUTH_PATTERN.test(combined)) {
            return {
                code: ACCOUNT_UNAVAILABLE,
                reason: `agy 账号登录失效或未登录：${brief}`,
                gate: { cause: 'account', reason: brief || 'agy 需要重新登录', resetsAt: null },
                recognized: true,
                detail,
            }
        }
        if (ACCOUNT_CAPACITY_PATTERN.test(combined)) {
            return { code: CODES.SERVER, reason: `agy 上游容量不足：${brief}`, gate: null, recognized: true, detail }
        }
        const isHardQuota = ACCOUNT_HARD_QUOTA_PATTERN.test(combined)
            || (ACCOUNT_QUOTA_PATTERN.test(combined) && !ACCOUNT_TRANSIENT_RATE_PATTERN.test(combined))
        if (isHardQuota) {
            return {
                code: USAGE_LIMIT,
                reason: `agy 模型额度用完：${brief}`,
                gate: { cause: 'usage', reason: brief || 'agy 模型额度用完', resetsAt: accountQuotaResetsAt(combined, now) },
                recognized: true,
                detail,
            }
        }
        if (ACCOUNT_RATE_PATTERN.test(combined)) {
            return { code: CODES.RATE_LIMIT, reason: `agy 限流或额度紧张：${brief}`, gate: null, recognized: true, detail }
        }
        if (ACCOUNT_SERVER_PATTERN.test(combined)) {
            return { code: CODES.SERVER, reason: `agy 上游服务端出错：${brief}`, gate: null, recognized: true, detail }
        }
        const modelMiss = ACCOUNT_MODEL_NOT_RECOGNIZED_PATTERN.exec(combined)
        if (modelMiss !== null && knownModelSlugs(knownModels).has(modelMiss[1].toLowerCase())) {
            return {
                code: CODES.TRANSPORT,
                reason: `agy 启动拉取模型列表疑似网络超时，已知模型 ${modelMiss[1]} 暂时未被识别，将自动重试：${brief}`,
                gate: null,
                recognized: true,
                detail,
            }
        }
    }
    return {
        code: CODES.CLI_TURN_FAILED,
        reason: `agy 这一轮失败（退出码 ${exitCode}，结局 ${result?.status ?? '没有'}）：${reported.slice(-300)}`,
        gate: null,
        recognized: false,
        detail,
    }
}

/**
 * 额度闸门查恢复时的一步：`forwarder.probe(model)` 交回的 `{ ok, status, body }` 换成框架闸门要的
 * `{ status, via, cause?, reason? }`。连不上（`status === 0`）时说不清，不算恢复也不算还关着。
 */
export function probeOutcome(probe = {}) {
    if (probe?.ok === true) return { status: 'allowed', via: 'probe' }
    if (probe?.status === 0) return { status: 'unknown', via: 'probe' }
    const failure = upstreamFailure(probe?.status, probe?.body)
    if (failure.gate !== null) return { status: 'rejected', via: 'probe', cause: failure.gate.cause, reason: failure.gate.reason }
    return { status: 'unknown', via: 'probe' }
}
