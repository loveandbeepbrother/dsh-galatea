/**
 * 门控版“先搜再答”：中枢的一轮里有该查的输入时，在那条输入后面附一段 DSH 提示，要它先用 `assistant_search` 查一下再答。
 * 程序只管到时候一定提醒；查什么、查到的用不用，交给模型。
 *
 * 门控（默认值来自我们自己的召回实验，规则在看结果前定死）：
 * - 只看当提问的输入里，说话人是用户本人或别的会话的：外部调用方、程序（派活完成、
 *   定时提醒、任务回报等）、群里别人的多半是在回中枢自己派的活，上下文就在手边，不附。按核心解释的出处判；
 * - 输入有问题类型词，并且不少于 `minLength` 字；
 * - 不是用户本人说的（别的会话、外部调用方、群里别人转来的），还要新颖度不低于 `noveltyMin`。新颖度是消息里没在最近
 *   `recentRounds` 轮出现的词，其 IDF 占全部词 IDF 的比例。
 * - 切词用检索底座的切法（相邻两字），每条最多 256 个词；IDF 用检索索引里经历、记忆、便签的条数，`ln((N+1)/(df+1))`；
 *   最近几轮取自会话事件：每条当提问的输入起一轮，接着它的助手回复，输入去掉核心加的来源标注。
 * - 算不出新颖度（索引还没建好、出错）时只按前一半判，并报一次。
 *
 * 默认词表是中文，来自我们自己的数据；别的语言要自己配。词表放在内容库的一份文件里（`wordsFile`，一行一个，`#` 开头是注释），
 * 模型能直接改，下一轮生效；没有这个文件时用配置里的 `words`。判够 `remindEvery` 轮提醒中枢看一眼词表，改不改由它定。
 *
 * 登记在框架核心的 `core.hooks`（`turnStart` 时机），哪个执行方调了它就在哪个执行方上生效。
 *
 * @module @loveandbeepbrother/dsh-galatea/search/first
 */

import { describeError } from '../executor/errors.js'

export const SEARCH_FIRST_ID = 'search-first'

/** 默认的提示：两句是实验里写定的，中间那句是后来加的（要说某件事没有之前，把这句话本身也搜一次）。 */
export const DEFAULT_HINT = '（DSH 提示，不是用户发言：回答这条消息之前，先写 1 到 3 个搜索词，用 assistant_search 各查一次，再回答。'
    + '如果要说某件事还没做、没定过、不存在，把这句话本身也搜一次。查到的东西用不用由你判断。\n'
    + '搜到的都是旧记录，每条都带着日期。它们说的状态可能已经变了：写进回复之前，先确认它在当前上下文里仍然成立；'
    + '不要把旧状态当成现状说，也不要把一件事的核对算到另一件事上。）'

/** 默认的问题类型词（中文）：总结、状态、规划、“还有哪些”、核对旧事。实验里事先写定，不按用例调。 */
export const DEFAULT_WORDS = Object.freeze(['总结', '汇总', '梳理', '盘点', '状态', '进度', '进展', '做到哪', '做完了', '没做完', '未完成', '还剩',
    '还有哪些', '还有什么', '待办', '清单', '规划', '计划', '下一步', '接下来', '顺序', '分工', '发布', '发版', '上线', '部署', '分支', '仓库', '账号',
    '为什么', '怎么回事', '是不是', '有没有', '之前', '以前', '上次', '记得', '定过', '说过', '还记得'])

/** 词表文件：一行一个词，也可以一行写几个、用顿号或逗号隔开；`#` 开头的行是注释。 */
export function parseWords(text) {
    return [...new Set(String(text ?? '').split(/\r?\n/)
        .filter(line => !line.trim().startsWith('#'))
        .flatMap(line => line.split(/[、,，]/))
        .map(word => word.trim())
        .filter(Boolean))]
}

const escape = word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 门控的规则。
 * @param options.words - 问题类型词。
 * @param options.minLength - 至少几个字（按字符数）。
 * @param options.noveltyMin - 转来的消息新颖度的下限。
 */
export function createGate({ words = DEFAULT_WORDS, minLength = 20, noveltyMin = 0.7 } = {}) {
    const pattern = words.length === 0 ? null : new RegExp(words.map(escape).join('|'))
    const asksAbout = (text) => {
        const value = String(text ?? '')
        return pattern !== null && pattern.test(value) && Array.from(value).length >= minLength
    }
    return {
        asksAbout,
        /** 这条输入要不要提醒；`novelty` 只对不是本人说的有用，算不出时是 `undefined`（只按前一半判）。 */
        passes: ({ text, fromOwner, novelty }) => asksAbout(text) && (fromOwner || novelty === undefined || novelty >= noveltyMin),
    }
}

/** 新颖度：消息里的词（去重）中，没在最近几轮出现的那些的 IDF 之和，占全部词 IDF 之和的比例。 */
export function noveltyOf(terms, recentTerms, { total, counts }) {
    const idf = count => Math.log((total + 1) / (count + 1))
    let mass = 0
    let fresh = 0
    terms.forEach((term, index) => {
        const weight = idf(counts[index] ?? 0)
        mass += weight
        if (!recentTerms.has(term)) fresh += weight
    })
    return mass > 0 ? fresh / mass : 0
}

const textOf = blocks => (Array.isArray(blocks) ? blocks : [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
const isInput = event => event?.type === 'user/message' && event.data?.source?.intent === 'prompt'
/** 哪些说话人来问的才附提示：用户本人、别的会话。 */
const ASKERS = new Set(['user', 'session'])

/** 合格输入只看提问意图和说话人；门控和 Watchdog 共用。 */
export const isEligibleInput = (message, resolve) => message?.source?.intent === 'prompt' && ASKERS.has(resolve(message).speaker.kind)

/** 从会话事件取当前轮之前最近几轮的文字，供新颖度计算。 */
export function recentText(events, { original, rounds = 5, turn } = {}) {
    const start = events.findIndex(event => event?.type === 'turn/start' && event.data?.turn === turn)
    const groups = []
    for (const event of events.slice(0, start < 0 ? events.length : start)) {
        if (isInput(event)) groups.push([textOf(original(event.data))])
        else if (event?.type === 'assistant/message' && groups.length > 0) groups.at(-1).push(textOf(event.data?.content))
    }
    return groups.slice(-rounds).flat().join('\n')
}

/** 自启动以来判了几次、附了几次（所有会话共用一份；Watchdog 看钩子在不在跑用）。 */
export function createStats({ enabled = true, now = Date.now } = {}) {
    const stats = {
        enabled, since: now(), judged: 0, triggered: 0, lastJudgedAt: null, lastTriggeredAt: null,
        failed: 0, consecutiveFailed: 0, lastFailedAt: null, lastError: null,
    }
    return {
        record({ triggered }) {
            stats.judged += 1
            stats.consecutiveFailed = 0
            stats.lastJudgedAt = now()
            if (triggered) {
                stats.triggered += 1
                stats.lastTriggeredAt = now()
            }
        },
        recordFailure(error) {
            stats.failed += 1
            stats.consecutiveFailed += 1
            stats.lastFailedAt = now()
            stats.lastError = describeError(error)
        },
        stats: () => ({ ...stats }),
    }
}

/**
 * 一个会话的判定：每一轮最多判一次（一轮里再交来的提示不重复附），返回要附的提示或 `undefined`。
 * @param deps.isHub - 这个会话现在是不是中枢。
 * @param deps.readEvents - 读会话事件。
 * @param deps.resolve - 核心的 `provenance.resolve`，解释消息作者。
 * @param deps.original - 消息 → 去掉来源标注的内容块。
 * @param deps.gate - 现在的门控规则（`createGate`；词表改了会换，每次判的时候取）。
 * @param deps.terms - 切词（检索底座的 `terms`）。
 * @param deps.frequencies - 文档频率（检索底座的 `frequencies`）。
 * @param deps.hint - 要附的提示。
 * @param deps.report - 报异常（算不出新颖度时报一次）。
 * @param deps.onJudged - 每判完一轮调一次：`{ triggered }`。
 */
export function createSearchFirst({ isHub, readEvents, original, resolve, gate, terms, frequencies, hint = DEFAULT_HINT, rounds = 5, report = () => {}, onJudged = () => {} } = {}) {
    if (typeof resolve !== 'function') throw new TypeError('createSearchFirst 需要 resolve(message) 函数')
    let judged
    let reported = false
    /** 执行方在本轮开始或插话时交来的轮号和消息，不从日志回补本轮输入。 */
    return async function searchFirst({ turn, messages, signal } = {}) {
        if (!isHub() || turn === undefined || turn === null || turn === judged || !Array.isArray(messages)) return undefined
        const asked = messages.filter(message => isEligibleInput(message, resolve))
            .map(message => ({ text: textOf(original(message)), fromOwner: resolve(message).speaker.kind === 'user' }))
        if (asked.length === 0) return undefined
        judged = turn
        const rules = await gate()
        if (signal?.aborted) return undefined
        let recentTerms
        for (const input of asked) {
            let novelty
            if (!input.fromOwner && rules.asksAbout(input.text)) {
                try {
                    recentTerms ??= new Set(terms(recentText(await readEvents(), { original, rounds, turn }), Infinity))
                    const own = terms(input.text)
                    novelty = noveltyOf(own, recentTerms, await frequencies(own))
                } catch (error) {
                    if (!reported) report(`算不出新颖度，转来的消息只按问题类型词和字数判（${describeError(error)}）`)
                    reported = true
                }
            }
            if (rules.passes({ ...input, novelty })) {
                if (signal?.aborted) return undefined
                onJudged({ triggered: true })
                return hint
            }
        }
        if (signal?.aborted) return undefined
        onJudged({ triggered: false })
        return undefined
    }
}
