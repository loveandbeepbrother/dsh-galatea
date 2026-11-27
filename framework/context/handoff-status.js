/**
 * 交接文档里的 `〔种类:编号〕` 引用，交接那一刻和醒来那一轮各查一次现状，把两次结果比成一段文字给模型。
 *
 * - 查询由 `core/refs.js` 负责；这里只做比对和排版，不 import 别的模块、不读文件、不调接口。
 * - 变化只看 `state`（短而稳定）；`line` 是给人看的一行，只出现在箭头两边，不参与比对。
 *   `line` 里可能有“3 分钟前”这类随时间变化的字样，拿它比对会次次都判成“有变化”。
 * - 没有内容的小节整节省略；超过 `maxChars` 时从末尾往前删整行，并在末尾写明还有几条没列出。
 *
 * @module @loveandbeepbrother/dsh-galatea/context/handoff-status
 */

const formatters = new Map()

/** 一个时刻在给定时区里的年、月、日、时、分（小时按 0-23）。 */
function partsOf(ms, timezone) {
    let formatter = formatters.get(timezone)
    if (formatter === undefined) {
        formatter = new Intl.DateTimeFormat('en-US', {
            timeZone: timezone,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        })
        formatters.set(timezone, formatter)
    }
    return Object.fromEntries(formatter.formatToParts(new Date(ms)).map(part => [part.type, part.value]))
}

/** `HH:mm`；跨天时前面加 `MM-DD `。 */
function clockText(ms, timezone, withDate) {
    const p = partsOf(ms, timezone)
    const time = `${p.hour}:${p.minute}`
    return withDate ? `${p.month}-${p.day} ${time}` : time
}

/** 两个时刻在给定时区里是不是同一天。 */
function sameDay(left, right, timezone) {
    const a = partsOf(left, timezone)
    const b = partsOf(right, timezone)
    return a.year === b.year && a.month === b.month && a.day === b.day
}

/** 一项查询结果给人看的一行：ok 用 line；unregistered 写“没有登记解析方”；error 写“查不到：message”。 */
function describe(result) {
    if (result.ok) return result.line
    if (result.reason === 'unregistered') return '没有登记解析方'
    return `查不到：${result.message}`
}

/** 一项引用的比对结果：changed / unchanged / missing。 */
function compare(beforeResult, afterResult) {
    if (beforeResult.ok && afterResult.ok) return beforeResult.state === afterResult.state ? 'unchanged' : 'changed'
    if (!beforeResult.ok && !afterResult.ok) return 'missing'
    return 'changed'
}

/** after 里找不到对应项时，当作一次出错。 */
const MISSING_AFTER = { ok: false, reason: 'error', message: '这次没有查' }

/** 整段超过上限时，从末尾往前删整行，并统计删掉的条目数；末尾加“还有 N 条放不下”。 */
function fitToMax(lines, maxChars) {
    const text = lines.join('\n')
    if (text.length <= maxChars) return text
    let kept = lines.length
    let removed = 0
    while (kept > 0) {
        const dropped = lines[kept - 1]
        kept -= 1
        if (dropped.startsWith('- ')) removed += 1
        const prefix = lines.slice(0, kept).join('\n')
        const footer = `（还有 ${removed} 条放不下，没有列出）`
        const candidate = prefix === '' ? footer : `${prefix}\n${footer}`
        if (candidate.length <= maxChars) return candidate
    }
    return ''
}

/**
 * @param {object} input
 * @param {Array<{ ref, result }>} input.before - 交接时的快照（顺序就是文档里出现的先后）
 * @param {Array<{ ref, result }>} input.after - 醒来时再查的结果（同一批引用；按 ref.kind + ref.id 和 before 对上）
 * @param {number} input.handoffAt - 交接时刻（毫秒）
 * @param {number} input.now - 现在（毫秒）
 * @param {string} input.timezone - 给人看的时间按哪个时区写，IANA 名，比如 'Asia/Shanghai'
 * @param {number} [input.truncated=0] - 超过查询上限、没有查的引用个数
 * @param {number} [input.maxChars=3000] - 整段的字数上限
 * @returns {string} 一段文字；before 为空时返回 ''
 */
export function statusSection(input) {
    const { before = [], after = [], handoffAt, now, timezone, truncated = 0, maxChars = 3000, rechecked = true } = input
    if (before.length === 0) return ''

    const afterByKey = new Map()
    for (const entry of after) afterByKey.set(`${entry.ref.kind}\u0000${entry.ref.id}`, entry.result)

    const changed = []
    const unchanged = []
    const missing = []
    for (const { ref, result } of before) {
        const afterResult = afterByKey.get(`${ref.kind}\u0000${ref.id}`) ?? MISSING_AFTER
        const category = compare(result, afterResult)
        if (category === 'changed') changed.push({ ref, beforeResult: result, afterResult })
        else if (category === 'unchanged') unchanged.push({ ref, beforeResult: result, afterResult })
        else missing.push({ ref, beforeResult: result, afterResult })
    }

    const crossDay = !sameDay(handoffAt, now, timezone)
    // 表头不写“现在几点”：原生每一步都把这段放进系统提示，带上时刻就隔几十秒变一次，前缀缓存反复失效；
    // 内容只在状态真变了时才变。
    const lines = [rechecked
        ? `（程序核对交接文档里的引用：交接时 ${clockText(handoffAt, timezone, crossDay)} 记了快照，交给你之前刚重查过）`
        : `（交接文档里的引用在交接时 ${clockText(handoffAt, timezone, crossDay)} 的快照，交出前没能重查：下面的“没变化”只是交接时的样子，现在怎样要自己去查）`]
    if (changed.length > 0) {
        lines.push('有变化（交接以后变了）：')
        for (const item of changed) lines.push(`- ${item.ref.raw} ${describe(item.beforeResult)} → ${describe(item.afterResult)}`)
    }
    if (unchanged.length > 0) {
        // 写明是和交接时比：比如“之后有 34 条新条目”放在这里，意思是交接时就已经有了，不是没有新消息。
        lines.push('没变化（和交接时一样）：')
        for (const item of unchanged) lines.push(`- ${item.ref.raw} ${describe(item.afterResult)}`)
    }
    if (missing.length > 0) {
        lines.push('查不到：')
        for (const item of missing) lines.push(`- ${item.ref.raw} ${describe(item.afterResult)}`)
    }
    if (truncated > 0) lines.push(`（文档里还有 ${truncated} 个引用超过上限，没有查）`)

    return fitToMax(lines, maxChars)
}

/**
 * 交接那一刻、还没再查时用（附提醒的初始正文）：把 before 当成 after，所有项都落在“没变化”或“查不到”。
 * 交出前现算没跑成（上下文模块不在、快照丢了）时交出去的就是这一份，表头写明没能重查，不让“没变化”被当真。
 */
export function snapshotSection(input) {
    return statusSection({ ...input, after: input.before, rechecked: false })
}