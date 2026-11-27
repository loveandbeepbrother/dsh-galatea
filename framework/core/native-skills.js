/**
 * 原生会话按会话收窄的 skill 名单收目录。
 *
 * 上游 `tool-skill` 在 `agent/pre-step` 里把目录作为一条 `source.kind === 'skill-catalog'` 的消息交进模型
 * （见上游 `packages/skill/tool-skill/src/index.ts` 的 `renderCatalogMessage`、`renderCatalogUpdate`）：正文是
 * `<system-reminder>` 包住的 `<available_skills>` 列表，条目另存一份在 `source.entries`（`{ name, description }` 数组）。
 * 别的插件经 `core.sessionPolicy` 给会话声明 skill 名单（`of(sessionId).skills`，几家给的取交集，空数组是一个都不许用）。
 * 原生执行方不像 Claude Code 那样自己只交名单里的 skill，所以核心在这里把目录里不在名单里的条目去掉，目录只列名单里的；
 * 调用（上游的 `skill` 工具）由会话收窄的 `toolBefore` 挡（见 `policy.js`）。
 *
 * 只改模型看得到的正文，`source.entries` 原样留着上游给的全部条目：上游按历史里最后一条目录的 `entries` 算摘要，
 * 和这一步的全部 skill 比，不一样就再发一条“目录变了”。要是把 `entries` 也收窄，摘要每一步都对不上，上游就每一步都重发目录。
 * 代价：会话的名单中途变了，上游看不出来，要等 skill 本身有变化才会重发目录（名单只在建会话时定，可以接受）。
 *
 * `filterSkillCatalog(message, allowed)` 是纯函数：不动原消息（进来的消息可能已经冻结），要改就按 `freezeMessage`
 * 造一条新的。`allowed` 不是数组（`undefined`、`null` 等，即没人管这个会话）时原样交回；名单为空数组时目录一条都不留，
 * 消息留着、写一句"这个会话不能用 skill"；认不出目录格式时原样交回，并用 `unknown: true` 让调用方报一次异常，不要猜着删。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/native-skills
 */

import { freezeMessage } from '@deepseek-ai/dsh-llm'

/** skill 目录消息的来源 kind（上游 `tool-skill` 交的，`classify.js` 里登记成 `native-only` 参考）。 */
export const SKILL_CATALOG_KIND = 'skill-catalog'

/** 名单为空时目录正文写这一句。 */
const EMPTY_CATALOG = '<system-reminder>\n这个会话不能用 skill。\n</system-reminder>'

/** 目录条目里描述文字要转义的字符（和上游 `escapeText` 一致）。 */
function escapeText(value) {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** 认目录消息里存着的条目数组：shape 对不上（不是数组、条目不是 `{ name, description }`）交回 `undefined`。 */
function readEntries(source) {
    const entries = source?.entries
    if (!Array.isArray(entries)) return undefined
    const readable = []
    for (const entry of entries) {
        if (entry === null || typeof entry !== 'object') return undefined
        const { name, description } = entry
        if (typeof name !== 'string' || name === '' || typeof description !== 'string') return undefined
        readable.push({ name, description })
    }
    return readable
}

/** 按上游 `renderCatalogMessage` / `renderCatalogUpdate` 的格式重拼目录正文（只列 `entries` 里的）。 */
function renderCatalogText(entries, isUpdate) {
    const lines = entries.map(entry => `- \`${entry.name}\`: ${escapeText(entry.description)}`)
    const intro = isUpdate
        ? 'The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:'
        : 'A skill is a reusable set of task-specific instructions. The following skills are available in this session:'
    const guidance = isUpdate
        ? 'Use only names in this replacement catalog. If the user names a listed skill, or the task clearly matches its description, call the `skill` tool with the exact name before acting.'
        : "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions. Load all applicable skills, then follow their full instructions. This catalog contains summaries only; do not infer or follow a skill's instructions until it has been loaded."
    return [
        '<system-reminder>',
        intro,
        '',
        '<available_skills>',
        ...lines,
        '</available_skills>',
        '',
        guidance,
        'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
        '</system-reminder>',
    ].join('\n')
}

/**
 * 过滤一条 skill 目录消息：只留 `allowed` 名单里的条目。
 * @param message - `agent/pre-step` 里的一条消息（可能是冻结的）。
 * @param allowed - 这个会话还能用的 skill 名数组；不是数组时不动（没人管这个会话）。
 * @returns `{ message, unknown }`：`message` 是过滤后的新消息（冻结），没变化时是原来的那条；
 *   `unknown` 为真表示这条消息自称 skill 目录但格式认不出（原样交回，调用方报 `core/skill-catalog-unknown`）。
 */
export function filterSkillCatalog(message, allowed) {
    if (!Array.isArray(allowed)) return { message, unknown: false }
    const source = message?.source
    if (source?.kind !== SKILL_CATALOG_KIND) return { message, unknown: false }
    const entries = readEntries(source)
    if (entries === undefined) return { message, unknown: true }
    const kept = entries.filter(entry => allowed.includes(entry.name))
    if (kept.length === entries.length) return { message, unknown: false }
    const content = kept.length === 0 ? EMPTY_CATALOG : renderCatalogText(kept, source.update === true)
    return {
        // `source` 原样留着（`entries` 是上游给的全部条目），见文件头：收窄了上游会每一步重发目录。
        message: freezeMessage({ ...message, content: [{ type: 'text', text: content }] }),
        unknown: false,
    }
}
