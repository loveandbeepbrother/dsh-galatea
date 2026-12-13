/**
 * 额度用完与用量提前提醒的固定说明：不经模型，时间按调用方给的时区写（框架核心的 `core.timezone`）。
 *
 * - 额度用完：有来自渠道、还没回的真实输入时，每次额度用完、每个渠道范围只说一次；群会话不在群里说，私聊告诉用户、列出受影响的群。
 * - 账号用不了时也发这句说明（原因和要做的事按执行方给的原因查 `ACCOUNT_WORDS`），规则相同（每次停用、每个范围只说一次；
 *   休息时段里只有用户刚说的话撞上时立即说）。
 * - 用量提前提醒：5 小时与按周的额度各自到 80%、90%、95% 时各提醒一次（每个窗口按它的重置时间区分）。
 * - 休息时段（框架核心的一份 `core.quietHours`）：用户自己刚说的话撞上额度用完时照样立即说；
 *   其余等到时段结束，那时只说最高的一档。
 *
 * @module @loveandbeepbrother/dsh-galatea-channels/quota-notices
 */

/** 提醒的默认配置。 */
export const QUOTA_NOTICE_DEFAULTS = Object.freeze({
    usageWarnLevels: Object.freeze([0.8, 0.9, 0.95]),
    usageWarnWindows: Object.freeze(['five_hour', 'seven_day']),
})

/** 限额类型的说法。 */
const WINDOW_WORDS = Object.freeze({
    five_hour: '5 小时额度',
    seven_day: '本周额度',
    seven_day_opus: '本周 Opus 额度',
    seven_day_sonnet: '本周 Sonnet 额度',
    seven_day_overage_included: '本周额度',
})

function zonedParts(time, timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(time)).map(part => [part.type, part.value]))
    return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), hh: parts.hour, mm: parts.minute }
}

/**
 * 按给定时区的“HH:MM”；与 `now` 不在同一天时写成“M月D日 HH:MM”。
 * @param timeZone - IANA 时区名（框架核心的 `core.timezone`，由调用方传进来；这里不读环境）。
 */
export function localClock(time, now, timeZone) {
    const at = zonedParts(time, timeZone)
    const today = zonedParts(now, timeZone)
    const clock = `${at.hh}:${at.mm}`
    return at.y === today.y && at.m === today.m && at.d === today.d ? clock : `${at.m}月${at.d}日 ${clock}`
}

/** 账号用不了的说法：按执行方给的 SDK 错误码查原因和要做的事。 */
const ACCOUNT_WORDS = Object.freeze({
    oauth_org_not_allowed: Object.freeze({
        why: '这个账号的订阅暂时不能给 Claude Code 用，常见是付款逾期或账号被暂停',
        todo: '要你在网页版看一下账号和账单，或者换个号登录',
    }),
    account_on_hold: Object.freeze({
        why: '账号被暂停了',
        todo: '要你在网页版看一下账号，或者换个号登录',
    }),
    billing_error: Object.freeze({
        why: '订阅的付款出了问题',
        todo: '要你在网页版看一下账单',
    }),
    authentication_failed: Object.freeze({
        why: '登录失效了',
        todo: '要重新登录一次',
    }),
    verification_required: Object.freeze({
        why: '账号要先完成验证',
        todo: '要你在网页版完成验证',
    }),
    cloud_credential_error: Object.freeze({
        why: '云端凭据出了问题',
        todo: '要你看一下云端的凭据配置',
    }),
})

/** 认不出的原因（也可能没有）：按“账号出了问题”说。 */
const ACCOUNT_FALLBACK = Object.freeze({ why: '账号出了问题', todo: '要你看一下账号' })

const labelOf = label => (typeof label === 'string' && label.trim() !== '' ? label.trim() : '当前模型')

/**
 * 额度用完（或账号用不了）的说明。
 * @param quota - 额度现状（核心 `core.quota.detail` 的形状：`resetsAt`、`window`，账号用不了时 `cause` 是 `'account'`、
 *   `reason` 是执行方给的错误码）。
 * @param scopes - 这次要说的范围：`{ main: boolean, groups: string[] }`（群名）。
 * @param timeZone - 恢复时间按哪个时区写（`core.timezone`）。
 */
export function quotaNoticeText(quota, { main, groups, desktopOnly = false }, now, timeZone) {
    const where = groups.map(name => `群「${name}」`).join('、')
    const whose = main && groups.length > 0 ? `你在这里和${where}里的消息都收着`
        : main ? '你的消息都收着'
            : `${where}里的消息都收着`
    if (quota.cause === 'account') {
        const words = ACCOUNT_WORDS[quota.reason] ?? ACCOUNT_FALLBACK
        return desktopOnly ? `（${labelOf(quota?.label)} 现在用不了：${words.why}，${words.todo}。）`
            : `（${labelOf(quota?.label)} 现在用不了：${words.why}，${words.todo}。${whose}，恢复后按顺序回，不用重发。）`
    }
    const what = WINDOW_WORDS[quota.window] ?? '额度'
    const when = typeof quota.resetsAt === 'number' ? `最晚 ${localClock(quota.resetsAt, now, timeZone)} 恢复` : '恢复时间还不知道'
    return desktopOnly ? `（${what}用完了，${when}。）` : `（${what}用完了，${when}，${whose}，恢复后按顺序回，不用重发。）`
}

/** 用量提前提醒的说明；重置时间按 `timeZone`（`core.timezone`）写。 */
export function usageWarningText(type, window, level, now, timeZone, label = null) {
    const what = WINDOW_WORDS[type] ?? '额度'
    const used = Math.min(100, Math.round(window.utilization * 100))
    return `（提醒：${labelOf(label)} ${what}已经用了 ${used}%（过了 ${Math.round(level * 100)}% 这一档），${localClock(window.resetsAt, now, timeZone)} 重置。）`
}

/** 用量提醒的去重键：哪个窗口（按重置时间到分钟）、哪一档。 */
export function usageKey(type, resetsAt, level) {
    return `usage-${type}-${Math.round(resetsAt / 60_000)}-${Math.round(level * 100)}`
}

/** 额度用完说明的去重键：这次停用的编号，加上这一条说到的范围（中枢为 `main`，群为绑定编号）。 */
export function quotaKey(outageId, scopes) {
    return `quota-${outageId}-${[...scopes].sort().join('|')}`
}

/** 从额度说明的去重键读回说到的范围；不是这次停用的返回 `null`。 */
export function scopesOfKey(key, outageId) {
    const prefix = `quota-${outageId}-`
    return key.startsWith(prefix) ? key.slice(prefix.length).split('|') : null
}

/**
 * 某个窗口这次该提醒的一档：用量过了的最高一档，且这一档及更高的都还没说过；不该提醒时为 `undefined`。
 * @param said - 某一档是否已经说过（按去重键查）。
 */
export function warningLevel(type, window, levels, said) {
    if (typeof window?.utilization !== 'number' || typeof window.resetsAt !== 'number') return undefined
    const passed = [...levels].sort((left, right) => left - right).filter(level => window.utilization >= level)
    if (passed.length === 0) return undefined
    const level = passed.at(-1)
    if (levels.filter(other => other >= level).some(other => said(usageKey(type, window.resetsAt, other)))) return undefined
    return level
}
