/**
 * Claude Code 执行方这一轮要收到的内容。
 *
 * 拆分本身是执行方共用的（框架 `executor` 子路径的 `planTurn`），这里只加 Claude Code 专有的一样：
 * 它会自己开一轮（后台任务有了结果等），那一轮转进 DSH 时的输入带编号，拆分时认出来、只取回保存的回复，不作为提问。
 * 下面导出的 `planTurn`、`asksModel` 就是配上这个认法的版本；其余照框架的原样转出。
 *
 * @module @loveandbeepbrother/dsh-galatea-agent-sdk/plan
 */

import { asksModel as sharedAsksModel, planTurn as sharedPlanTurn, textOf } from '@loveandbeepbrother/dsh-galatea/executor'

export {
    BOUNDARY_LINE_LEAD, COMPACT_COMMAND, DEFAULT_HANDOFF_CHARS, NO_QUESTION_LEAD, QUOTA_SOURCE,
    audienceOf, commandTextOf, flattenForOneShot, intentOf, snapshotSections, textOf,
} from '@loveandbeepbrother/dsh-galatea/executor'

/** Claude Code 自己开的一轮转进 DSH 时的输入来源（未绑定渠道时）。 */
export const SURFACE_SOURCE = 'agent-sdk'

/** 那一轮的输入文字首行带编号；经渠道转交时来源是 `user`，按这一行认出。 */
const SURFACE_LINE = /^【后台一轮 (cc-[0-9a-f]{8})】/m

/**
 * Claude Code 自己开的一轮在 DSH 里的输入文字。
 * @param key - 编号，适配器按它取回那一轮的回复。
 * @param cause - 起因，例如“后台任务「通读聊天记录」有了结果”。
 */
export function surfaceText(key, cause) {
    return `【后台一轮 ${key}】（系统转交，不是用户发言）${cause}，我自己接着处理了一轮，回复如下。`
}

/** 输入是 Claude Code 自己开的一轮时返回其编号。 */
export function surfacedKey(message) {
    if (message.source?.kind === SURFACE_SOURCE && typeof message.source.key === 'string') return message.source.key
    return SURFACE_LINE.exec(textOf(message.content))?.[1]
}

/** 拆分一次请求（框架的 `planTurn`，认得出 Claude Code 自己开的一轮）。选项见框架的说明。 */
export function planTurn(messages, options) {
    return sharedPlanTurn(messages, { surfacedKey, ...options })
}

/** 这条输入要模型作答（框架的 `asksModel`，Claude Code 自己开的一轮不算）。 */
export function asksModel(message, options) {
    return sharedAsksModel(message, { surfacedKey, ...options })
}
