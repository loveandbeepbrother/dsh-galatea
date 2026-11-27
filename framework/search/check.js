/**
 * 回复前核对断言：中枢一轮回复写完、发出之前，回复里有说现状的话（还没做、已部署、看不出……）就拦一下，要模型把整段里
 * 说状态的句子逐句查过再发。程序只管到时候一定查；查什么、结论怎样交给模型（和先搜再答一个思路）。
 *
 * 登记在框架核心的 `core.hooks`（`turnEnd`、`turnSettled` 时机），哪个执行方调了这两个时机就在哪个执行方上生效；和别的
 * 检查在同一时机上一并判，同一次停下都命中时由核心合成一条要求。查完不用改时模型只写照发标记，执行方把原稿发出，不用整段重写。
 *
 * 每一轮都记一行（没拦的也记，好算触发率），存在经历库的 `reply_checks` 表：命中的词、原稿、拦下后调的工具和结果编号、
 * 最终回复、改没改、耗时、分阶段的 token。汇总给触发率、改稿率、耗时和 token 的中位数、P90、总量，每个词的触发数和改稿数。
 *
 * 默认词表是中文；需要检查其他语言时可配置词表。
 * 词表放在内容库的一份文件里（`wordsFile`），模型能改，下一轮生效。
 *
 * @module @loveandbeepbrother/dsh-galatea/search/check
 */

/** 执行方检查入口里这一项的编号。 */
export const REPLY_CHECK_ID = 'reply-check'

/**
 * 默认词表匹配说现状的常见短语。“还没”只匹配列出的动作短语，不单独触发；
 * 词表也包含“走不通”“连不上”等表示当前不可用的词。
 */
export const DEFAULT_CHECK_WORDS = Object.freeze([
    '还没做', '还没定', '还没部署', '还没修', '还没上线', '还没发', '还没开始', '还没接', '还没实现', '还没动', '还没写', '还没改', '还没跑',
    '还没测', '还没验', '还没装', '还没推', '还没合',
    '没做', '没定', '没定过', '已部署', '部署好了', '已修', '修好了', '已上线', '已发布', '已完成', '早就',
    '走不通', '搜不到', '登录不上', '连不上', '用不了',
])

/**
 * 拦下时的要求。不写命中了哪些词：错句多半不含这些词，告诉模型会把它引到碰巧命中的那几句上。开头的“程序检查”说明、
 * 怎么收尾（照发或整段重写）由执行方合成反馈时加。
 */
export const DEFAULT_CHECK_HINT = '这段回复里说到了事情现在的状态。这类话常常凭印象写，而记忆和记录可能已经过时，所以先查再发：'
    + '把整段从头到尾逐句看一遍，把说状态的句子都挑出来。这一轮刚查过、刚跑过、工具结果里就有依据的不用再查；核对完原稿不用改就只写 [照发]；要改就写改好的整段回复，不带标记。'
    + '其余的每句写一两个词，用 assistant_search 一起查（放在同一步里并行调用）。'
    + '搜到的都是带日期的旧记录，看最新的那条是否仍然成立。有不对的，写改好的整段回复，不用提核对的过程。'

/** 不判的回复：渠道的不发、等待标记。 */
const SKIP_REPLIES = new Set(['[不发]', '【不发】', '[等待]', '【等待】'])

const escape = word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 判一段回复命中哪些词。一个词是另一个命中词的一部分、又只出现在那个更长的词里时不算（“没定过”不再算一次“没定”）。
 * @returns 命中的词（按词表顺序），没命中是空数组；不判的回复是 `null`。
 */
export function checkWords(text, words = DEFAULT_CHECK_WORDS) {
    const value = String(text ?? '')
    if (value.trim() === '' || SKIP_REPLIES.has(value.trim())) return null
    const found = words.filter(word => word !== '' && value.includes(word))
    return found.filter((word) => {
        const longer = found.filter(other => other !== word && other.includes(word))
        if (longer.length === 0) return true
        const rest = longer.reduce((left, other) => left.replace(new RegExp(escape(other), 'g'), ''), value)
        return rest.includes(word)
    })
}

/** 这一轮的输入来源：有用户本人的话算 `user`，有别的会话、外部调用方转来的算 `peer`，其余（定时、系统转交）算 `system`。 */
export function inputSource(events, { resolve } = {}) {
    if (typeof resolve !== 'function') throw new TypeError('inputSource 需要 resolve(message) 函数')
    let start = -1
    for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index]?.type === 'turn/start') {
            start = index
            break
        }
    }
    const inputs = events.slice(start + 1).filter(event => event?.type === 'user/message' && event.data?.source?.intent === 'prompt')
    const speakers = inputs.map(event => resolve(event.data).speaker.kind)
    if (speakers.includes('user')) return 'user'
    if (speakers.some(kind => kind === 'session' || kind === 'external')) return 'peer'
    return inputs.length > 0 ? 'system' : 'unknown'
}

/** 这一轮里经渠道中途发出去的话（`assistant_channel_send` 一类）：条数，和其中带词表里的词的条数。 */
export function midTurnSends(events, words = DEFAULT_CHECK_WORDS) {
    let start = -1
    for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index]?.type === 'turn/start') {
            start = index
            break
        }
    }
    let sends = 0
    let withWords = 0
    for (const event of events.slice(start + 1)) {
        if (event?.type !== 'assistant/message') continue
        for (const block of event.data?.message?.content ?? []) {
            if (block?.type !== 'tool-call' || !/channel_send$/.test(String(block.name ?? ''))) continue
            sends += 1
            const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})
            if ((checkWords(args, words) ?? []).length > 0) withWords += 1
        }
    }
    return { sends, withWords }
}

/** 一组数的中位数、P90、总量（空的是 `null`）。 */
export function spread(values) {
    const list = values.filter(value => Number.isFinite(value)).sort((left, right) => left - right)
    if (list.length === 0) return null
    const at = share => list[Math.min(list.length - 1, Math.ceil(share * list.length) - 1)]
    return { count: list.length, median: at(0.5), p90: at(0.9), total: list.reduce((sum, value) => sum + value, 0) }
}

const PHASES = ['draft', 'check']
const COUNTERS = ['requests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/**
 * 汇总一段时间的记录（经历库 `reply_checks` 的行，字段见 `rowOf`）。
 * 改稿率按拦下的轮算：`revised` 算改了，`pass`、`empty`、`same`、`sentinel-not-allowed` 算没改。
 */
export function summarize(rows) {
    const judged = rows.length
    const triggered = rows.filter(row => row.triggered === 1)
    const revised = triggered.filter(row => row.outcome === 'revised')
    const bySource = {}
    for (const row of rows) {
        const bucket = bySource[row.source] ??= { judged: 0, triggered: 0, revised: 0 }
        bucket.judged += 1
        if (row.triggered === 1) bucket.triggered += 1
        if (row.outcome === 'revised') bucket.revised += 1
    }
    const words = {}
    for (const row of triggered) {
        for (const word of JSON.parse(row.words ?? '[]')) {
            const bucket = words[word] ??= { triggered: 0, revised: 0 }
            bucket.triggered += 1
            if (row.outcome === 'revised') bucket.revised += 1
        }
    }
    const usages = triggered.map(row => (row.usage ? JSON.parse(row.usage) : null)).filter(Boolean)
    const tokens = {}
    for (const phase of PHASES) {
        tokens[phase] = Object.fromEntries(COUNTERS.map(counter => [counter, spread(usages.map(usage => usage[phase]?.[counter]))]))
    }
    const outcomes = {}
    for (const row of triggered) outcomes[row.outcome] = (outcomes[row.outcome] ?? 0) + 1
    return {
        judged,
        triggered: triggered.length,
        triggerRate: judged === 0 ? null : triggered.length / judged,
        revised: revised.length,
        reviseRate: triggered.length === 0 ? null : revised.length / triggered.length,
        outcomes,
        bySource,
        durationMs: spread(triggered.map(row => row.duration_ms)),
        tokens,
        usageMissing: triggered.length - usages.length,
        words: Object.fromEntries(Object.entries(words).sort((left, right) => right[1].triggered - left[1].triggered)),
        uncovered: {
            sends: rows.reduce((sum, row) => sum + (row.mid_sends ?? 0), 0),
            withWords: rows.reduce((sum, row) => sum + (row.mid_sends_hit ?? 0), 0),
        },
        failed: rows.filter(row => row.ok === 0).length,
    }
}

/** 自启动以来判了几次、拦了几次、拦下后走完了几轮（Watchdog 看钩子在不在跑用）。 */
export function createCheckStats({ enabled = true, now = Date.now } = {}) {
    const stats = { enabled, since: now(), judged: 0, triggered: 0, completed: 0, lastJudgedAt: null, lastTriggeredAt: null }
    return {
        judged({ triggered }) {
            stats.judged += 1
            stats.lastJudgedAt = now()
            if (triggered) {
                stats.triggered += 1
                stats.lastTriggeredAt = now()
            }
        },
        completed() {
            stats.completed += 1
        },
        stats: () => ({ ...stats }),
    }
}
