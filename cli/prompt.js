/**
 * CLI 执行方每一轮交给 agy 的两种文字：接在系统提示末尾的产品说明与会话开头上下文，和这一轮的用户消息。
 *
 * 这里只拼字符串，纯函数，不碰进程、令牌和事件流：起进程前，执行方把前者交给模型转发（每个模型请求接在系统提示末尾），
 * 把后者写进 agy 的标准输入。
 *
 * 产品说明和开头上下文接在系统提示里而不写 agy 的规则文件：规则文件按字节有上限，超了从最大的一份降起，人格最先被降掉（规格 3.2 节）。
 * 图片写成附件的只读路径：agy 的消息只收文字，图片要它自己用按路径读取的工具去看（规格 3.1 节）。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/prompt
 */

import { executorGuidance } from '@loveandbeepbrother/dsh-galatea/executor'

const IMAGE_GUIDANCE = '消息里出现 [图片附件（只读，请用 read_file 读取查看内容）：…] 时，先用 read_file 读取该路径查看图片内容再回答。'

/** 接在每次模型请求的系统提示末尾的产品说明，在开头上下文之前。 */
export const PRODUCT_NOTE = executorGuidance({
    opening: '以“（DSH 会话开头上下文”开头的是你的人格、长期认知、常驻记忆、记忆目录、待告知留言和各插件的约定等，接在系统提示末尾，每次都是最新版本；',
    toolsFrom: '由名为 dsh 的 MCP 服务器提供',
    background: '这一轮结束，这个命令行进程就退出：要跑久的命令放在前台跑，不要转到后台。',
    extra: [
        IMAGE_GUIDANCE,
        '程序检查有时会在回复发出前拦下它、写明要先处理什么；说明里写了可以照发的，处理完原稿不用改时，最后只写 [照发]，原稿会原样发出；要改就写改好的整段回复，不带标记。',
    ],
})

/** 账号登录模式（不经转发）：产品说明在新对话首轮附上，变动时另行说明。 */
export const ACCOUNT_PRODUCT_NOTE = executorGuidance({
    opening: '以“（DSH 会话开头上下文”开头的是你的人格、长期认知、常驻记忆、记忆目录、待告知留言和各插件的约定等，在新对话开始时是最新版本，中途由别处改动时另行附上；',
    toolsFrom: '由名为 dsh 的 MCP 服务器提供',
    background: '这一轮结束，这个命令行进程就退出：要跑久的命令放在前台跑，不要转到后台。',
    extra: [
        IMAGE_GUIDANCE,
        '程序检查有时会在回复发出前拦下它、写明要先处理什么；说明里写了可以照发的，处理完原稿不用改时，最后只写 [照发]，原稿会原样发出；要改就写改好的整段回复，不带标记。',
    ],
})

/** 账号登录模式的开头上下文首句。 */
export const ACCOUNT_OPENING_LEAD = '（DSH 会话开头上下文，不是用户发言：人格、长期认知、常驻记忆、记忆目录、渠道约定与待告知留言等。'
    + '新对话开始时是最新版本；中途由别处改动时另行附上，自己改的不重复提醒。）'

/** 会话开头上下文的开头一句（各段接在后面）。 */
export const OPENING_LEAD = '（DSH 会话开头上下文，不是用户发言：人格、长期认知、常驻记忆、记忆目录、渠道约定与待告知留言等。'
    + '每次请求都带着最新版本；中途由别处改动时另行提醒，自己改的不提醒。）'

/** 每条变更说明前的一句（说明由框架核心按各段的 onChange 给出）。 */
export const NOTE_LEAD = '（DSH 提示，不是用户发言）'

/** agy 已接收本轮输入时，在原对话里交给备选模型的续跑提示。 */
export function fallbackContinuation(fromModel, toModel) {
    return `${NOTE_LEAD}上一轮使用 ${fromModel} 中途遇到额度耗尽，已自动切至 Antigravity 的 ${toModel} 在同一对话继续。\n`
        + '你刚才的对话与已完成的工具调用都在当前上下文中，请先核对哪些动作已经做过。'
        + '已经发过的消息、改过的文件或执行过的命令绝不重复执行，只继续完成剩余未做的部分并回复。'
}

/** 系统转交给这一轮、放在用户的话前面的几样东西的开头。 */
export const CONTEXT_LEAD = '（DSH 附加上下文，不是用户发言。）'

/** 这一轮只是单独一条压缩命令时交给用户的回复：CLI 的上下文不在 DSH 手里，压缩换成交接。 */
export const COMPACT_REPLY = 'CLI 会话不支持立即压缩，上下文长了用交接换新对话。'

/** 认压缩命令用的两种写法。 */
const COMPACT_COMMANDS = ['/compact', '/压缩']

/**
 * 接在系统提示末尾的整份文字：产品说明、开头说明，后面是各段原文。
 * @param entries - 核心 `segments.open` 交回的、或 `segments.changes(…, { inPrompt: true })` 交回的 `current`（每项有 `text`）；
 *   不是字符串或是空串的项跳过。
 * @returns 各段用空行隔开的一段文字；没有段时只有产品说明和开头说明。
 */
export function systemText(entries = [], { inPrompt = true } = {}) {
    const texts = entries
        .map(entry => entry?.text)
        .filter(text => typeof text === 'string' && text !== '')
    const note = inPrompt ? PRODUCT_NOTE : ACCOUNT_PRODUCT_NOTE
    const lead = inPrompt ? OPENING_LEAD : ACCOUNT_OPENING_LEAD
    return [note, lead, ...texts].join('\n\n')
}

/**
 * 这一轮是不是单独一条压缩命令。参考轮的输入不是用户发的，不算；只有单独一条提问时才认（`commandText` 为空）。
 * @param plan - `planTurn` 交回的计划（用 `reference`、`commandText`）。
 */
export function isCompactCommand(plan) {
    if (plan?.reference === true) return false
    const command = plan?.commandText
    if (typeof command !== 'string') return false
    const text = command.trim().toLowerCase()
    return COMPACT_COMMANDS.some(name => text === name || text.startsWith(`${name} `))
}

/** 图片块在用户消息里的写法：附件的只读路径，取不到时明说。 */
export function imageLine(block, imagePath, onMissing) {
    const path = imagePath?.(block.attachment)
    if (typeof path === 'string' && path !== '') return `[图片附件（只读，请用 read_file 读取查看内容）：${path}]`
    const reason = block.attachment ? '取不到可读的附件文件' : '消息缺少图片附件引用'
    onMissing?.(block, reason)
    return `[图片附件读取失败：${reason}；请直接告知用户这张图片未能送达，不要假装看到了图片]`
}

/** 这一轮输入的内容块拼成一段文字：文字块取原文，图片块写附件的只读路径。 */
function blocksText(blocks, imagePath, onMissingImage) {
    return blocks
        .map(block => (block?.type === 'image' ? imageLine(block, imagePath, onMissingImage) : String(block?.text ?? '')))
        .filter(text => text !== '')
        .join('\n\n')
}

/**
 * 这一轮的用户消息：系统转交的几样排在前，开头写明不是用户发言，后面是这一轮的输入。
 * @param blocks - 这一轮的输入块（`plan.promptBlocks`），文字块取 `text`，图片块写附件的只读路径。
 * @param reask - 补问：给了就用它代替输入（上次失败或中断，请它回答上一条）。
 * @param attachments - 附提醒的文字。
 * @param started - `turnStart` 附的提示（可能空）。
 * @param notes - 开头上下文的变更说明，每条前面加 `NOTE_LEAD`。
 * @param handoff - 交接文档（已带“（交接”开头，可能空）。
 * @param history - 从头交接的历史（`plan.handoff`，可能空）。
 * @param imagePath - 图片附件的本机只读路径，取不到时交回 `undefined`。
 * @param onMissingImage - 取不到路径时，接收图片块与原因。
 * @returns 这一轮写进 agy 标准输入的文字；系统转交的都在时前面加 `CONTEXT_LEAD`。
 */
export function userText({
    blocks = [],
    reask = '',
    opening = '',
    attachments = [],
    started = '',
    notes = [],
    handoff = '',
    history = '',
    imagePath,
    onMissingImage,
} = {}) {
    const explained = notes
        .filter(note => typeof note === 'string' && note !== '')
        .map(note => `${NOTE_LEAD}${note}`)
    const system = [opening, handoff, history, ...attachments, started, ...explained]
        .filter(part => typeof part === 'string' && part !== '')
    const input = typeof reask === 'string' && reask !== ''
        ? reask
        : blocksText(blocks, imagePath, onMissingImage)
    return system.length === 0 ? input : `${CONTEXT_LEAD}\n${system.join('\n\n')}\n\n${input}`
}
