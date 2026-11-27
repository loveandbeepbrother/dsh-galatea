/**
 * Claude 订阅额度的闸门：额度用完时所有会话的请求在交给 Claude Code 之前就拒绝，积压的输入原样留在 DSH，
 * 恢复后按顺序逐个唤醒有积压的会话。
 *
 * 闸门的状态机（存储、到点打开、积压、逐个唤醒、恢复后核对）是执行方共用的（框架 `executor` 子路径的 `QuotaGate`），
 * 这里只放 Claude Code 专有的部分，下面导出的 `QuotaGate`、`wakeText`、`sessionAfter` 就是配上这些的版本：
 *
 * - 识别只读结构化信号：`rate_limit_event` 的 `status`、助手消息上的 `apiError`、`quotaLimits`、`error`；
 *   SDK 的 `USAGE_LIMIT_ERROR_PREFIXES` 只作兜底（认报错文字的开头）。普通的短暂 429 不归这里，照旧由 DSH 重试。
 * - 账号用不了（订阅付款逾期、账号被暂停、登录失效等）也归闸门：只认助手消息上的 SDK 错误码（`ACCOUNT_ERRORS`）。
 * - Claude Code 报来的 `rate_limit_event` 换成框架闸门收的通用信号（`observeEvent` → `observe`）；限额类型的说法（`WINDOW_WORDS`）、
 *   产品名、报告类别的前缀（`agent-sdk`）在构造时配进去。
 * - 认“要模型作答的输入”时，Claude Code 自己开的一轮不算（`plan.js` 的 `asksModel`）。
 *
 * @module @loveandbeepbrother/dsh-galatea-agent-sdk/quota
 */

import {
    QuotaGate as SharedQuotaGate, reportKinds, sessionAfter as sharedSessionAfter, wakeText as sharedWakeText,
} from '@loveandbeepbrother/dsh-galatea/executor'
import { asksModel } from './plan.js'

export {
    ACCOUNT_UNAVAILABLE, GATE_CODES, QUOTA_DEFAULTS, USAGE_LIMIT, clockText, openState, partsIn, wakeMarker,
} from '@loveandbeepbrother/dsh-galatea/executor'

/**
 * SDK 的 `SDKAssistantMessageError` 里属于“账号用不了”的那几个：订阅、账号或登录本身的问题。
 * `rate_limit`、`overloaded`、`server_error`、`invalid_request`、`model_not_found`、`max_output_tokens`、`unknown`
 * 都不归这一类，照旧处理。
 */
export const ACCOUNT_ERRORS = Object.freeze([
    'authentication_failed',
    'oauth_org_not_allowed',
    'account_on_hold',
    'verification_required',
    'billing_error',
    'cloud_credential_error',
])

/** 恢复后核对报告的类别。 */
export const WAKE_UNANSWERED = reportKinds('agent-sdk').wakeUnanswered

/** 报给框架核心的类别：账号用不了（以及恢复）。 */
export const ACCOUNT_REPORT = reportKinds('agent-sdk').account

/** 限额类型的说法。 */
export const WINDOW_WORDS = Object.freeze({
    five_hour: '5 小时额度',
    seven_day: '本周额度',
    seven_day_opus: '本周 Opus 额度',
    seven_day_sonnet: '本周 Sonnet 额度',
    seven_day_overage_included: '本周额度',
    overage: '额外用量',
})

/** Claude Code 报来的秒级时间戳转毫秒；没有时为 `null`。 */
function secondsToMs(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : null
}

/**
 * 一条 SDK 输出里的额度信号。
 * @returns `{ kind: 'usage', resetsAt, rateLimitType }`（额度用完）、`{ kind: 'account', reason }`（账号用不了，
 *   `reason` 是 SDK 的错误码）、`{ kind: 'rate' }`（短暂限流）、`{ kind: 'server' }`、
 *   `{ kind: 'other', error }`，或 `null`（不是报错的消息）。
 */
export function limitSignal(value, prefixes = []) {
    if (value?.type !== 'assistant') return null
    const info = value.quotaLimits ?? value.apiErrorParams?.rate_limit_info ?? null
    const text = (value.message?.content ?? []).filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n')
    if (value.apiError === 'usage_limit_reached' || info?.status === 'rejected'
        || (value.error === 'rate_limit' && startsWithAny(text, prefixes))) {
        return { kind: 'usage', resetsAt: secondsToMs(info?.resetsAt), rateLimitType: info?.rateLimitType ?? null }
    }
    // 只认结构化字段：SDK 报来的账号错误码，不看报错文字。
    if (value.error !== undefined && value.error !== null && ACCOUNT_ERRORS.includes(String(value.error))) {
        return { kind: 'account', reason: String(value.error) }
    }
    if (value.error === 'rate_limit' || value.apiErrorStatus === 429) return { kind: 'rate' }
    if (value.error === 'overloaded' || value.error === 'server_error' || (value.apiErrorStatus ?? 0) >= 500) return { kind: 'server' }
    if (value.error !== undefined && value.error !== null) return { kind: 'other', error: String(value.error) }
    return null
}

/** 文字是否以其中一个前缀开头（忽略开头空白）。 */
export function startsWithAny(text, prefixes) {
    const trimmed = String(text ?? '').trimStart()
    return prefixes.some(prefix => trimmed.startsWith(prefix))
}

/**
 * `rate_limit_event` 里的各个窗口：`unifiedWindows` 每次都带全部窗口（内部字段，新版 CLI 才有）；没有时只有当前起限制作用的那个。
 * 用量一律按占比（0–1）。
 * @returns `{ [rateLimitType]: { utilization, resetsAt, status } }`
 */
export function eventWindows(info) {
    const windows = {}
    if (info?.unifiedWindows !== null && typeof info?.unifiedWindows === 'object') {
        for (const [type, window] of Object.entries(info.unifiedWindows)) {
            if (window === null || typeof window !== 'object' || typeof window.utilization !== 'number') continue
            windows[type] = { utilization: window.utilization, resetsAt: secondsToMs(window.resetsAt), status: window.status ?? null }
        }
    }
    if (typeof info?.rateLimitType === 'string' && typeof info.utilization === 'number' && windows[info.rateLimitType] === undefined) {
        windows[info.rateLimitType] = { utilization: info.utilization, resetsAt: secondsToMs(info.resetsAt), status: info.status ?? null }
    }
    return windows
}

/**
 * SDK 用量查询（`/usage` 背后的数据）的各窗口；`rate_limits_available` 不为真时为 `null`。用量按占比（0–1）。
 */
export function usageWindows(response) {
    if (response?.rate_limits_available !== true || response.rate_limits === null || typeof response.rate_limits !== 'object') return null
    const windows = {}
    for (const [type, window] of Object.entries(response.rate_limits)) {
        if (window === null || typeof window !== 'object' || Array.isArray(window) || typeof window.utilization !== 'number') continue
        const resetsAt = Date.parse(window.resets_at)
        windows[type] = { utilization: window.utilization / 100, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, status: null }
    }
    return windows
}

/** 构造闸门时配进去的 Claude Code 专有的几样。认“要模型作答的输入”不在这里：闸门经 `deps.sessionState` 问，`index.js` 用的是下面配好的 `sessionAfter`。 */
export const CLAUDE_GATE = Object.freeze({ category: 'agent-sdk', product: 'Claude', windowWords: WINDOW_WORDS })

/** 恢复后交给有积压的会话的一段话（框架的 `wakeText`，按 Claude 的产品名和限额类型的说法写）。 */
export function wakeText(ledger, info, now, timezone) {
    return sharedWakeText(ledger, info, now, timezone, { product: CLAUDE_GATE.product, windowWords: WINDOW_WORDS })
}

/** 按会话里的实际事件判断它恢复后的情况（框架的 `sessionAfter`，Claude Code 自己开的一轮不算作答）。 */
export function sessionAfter(events, options) {
    return sharedSessionAfter(events, { asksModel, ...options })
}

/** Claude Code 执行方的额度闸门：框架的闸门配上 Claude 专有的几样。`deps` 见框架的说明。 */
export class QuotaGate extends SharedQuotaGate {
    constructor(config = {}, deps = {}) {
        super(config, { ...CLAUDE_GATE, ...deps })
    }

    /** Claude Code 报来的 `rate_limit_event`：换成通用信号交给 `observe`（记下用量；`rejected` 关上闸门，额度用完期间报来“允许”就恢复）。 */
    observeEvent(info, model) {
        if (info === null || typeof info !== 'object') return
        this.observe({ windows: eventWindows(info), status: info.status, resetsAt: secondsToMs(info.resetsAt), rateLimitType: info.rateLimitType ?? null }, model)
    }
}
