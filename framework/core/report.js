/**
 * 异常出口 `core.report`：所有模块"记一条异常"都经这里。
 *
 * 核心热重载时，旧核心的依赖消费方会先退订，旧核心随后卸载；窗口里产生的异常因此可能没有本地消费方。
 * 在报告出口统一处理：同一应用里有消费方的其它报告实例优先接手，否则放进应用共用的留存，交给之后第一个注册消费方的实例。
 *
 * - 类别由报的一方自己起名，不设清单，没见过的类别照收。
 * - 消费方（Watchdog 等）用 `onReport` 接收，自己决定怎么归并、怎么提醒。注册时可以用 `takes` 声明自己接手哪些类别
 *   （按前缀）；不写就是全部接手。
 * - 没有消费方接手的类别，核心自己留最近 `UNHANDLED_KEPT` 条，后台思考醒来时按类别计数交进事实段
 *   （`unhandled(since)`）：没装 Watchdog 的用户，异常也不会只写进日志就悄悄没了。
 * - 没有任何实例的消费方时报的异常写进 Host 日志，并原样留下最近 `EARLY_KEPT` 条；第一个消费方注册时按先后把它们原样交给它
 *   （启动时消费方往往比报异常的模块晚装上，只交一个条数，具体是哪几条就丢了：Host 日志不落盘）。超出的条数另交一条
 *   "启动以来另有 N 条异常只写进了日志"。第一次报的时候日志里先说一句"没有装异常的消费方"。
 *   这和上一条的留存互不影响：没有消费方时报的异常既原样留给第一个消费方，也照旧记进没人接手的那份。
 * - `report` 不抛错、不等待；它自己出错（含消费方出错）只写日志，不再往回报。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/report
 */

/** 第一个消费方注册时，超出 `EARLY_KEPT`、只剩条数的那一条的类别。 */
import { describeError } from '../executor/errors.js'
export const UNCONSUMED_KIND = 'core/unconsumed'

/** 没有消费方时原样留下、等第一个消费方的异常条数。 */
export const EARLY_KEPT = 200

/** 没有消费方接手的异常，核心留最近这么多条。 */
export const UNHANDLED_KEPT = 200

// 放在进程级：上游热替换会逐出这个模块、重新求值，模块里的表就换了一张；同一个应用的核心前后要拿到同一份。
const sharedByKey = (globalThis[Symbol.for('galatea.core.reports-shared')] ??= new WeakMap())

/** 按应用根上下文取得报告实例间共用的留存。 */
export function reportsShared(key) {
    let shared = sharedByKey.get(key)
    if (!shared) {
        shared = { carry: [], unconsumed: 0, instances: [] }
        sharedByKey.set(key, shared)
    }
    return shared
}

/**
 * @param logger - Host 日志（`warn`）；没有时什么也不写。
 * @param now - 取当前时间（测试用）。
 * @param options.shared - 同一应用里报告实例共用的留存；不传时本实例独立留存。
 */
export function createReports(logger, now = Date.now, { shared } = {}) {
    shared ??= { carry: [], unconsumed: 0, instances: [] }
    /** 消费方 → 它接手的类别前缀（`null` 是全部）。 */
    const consumers = new Map()
    /** 没有消费方接手的异常，最近的在后面。 */
    const unhandledEntries = []
    let warned = false
    let disposed = false
    const warn = text => {
        try {
            logger?.warn?.(text)
        } catch {
            // 日志本身出错：没有更后面的地方可报了。
        }
    }

    /** 有没有消费方接手这个类别。 */
    function taken(kind) {
        for (const takes of consumers.values()) {
            if (takes === null || takes.some(prefix => kind.startsWith(prefix))) return true
        }
        return false
    }

    function hand(consumer, entry) {
        try {
            const result = consumer(entry)
            if (typeof result?.then === 'function') {
                result.then(undefined, error => warn(`mind-framework: 异常的消费方出错（${describeError(error)}）`))
            }
        } catch (error) {
            warn(`mind-framework: 异常的消费方出错（${describeError(error)}）`)
        }
    }

    /** 记进本实例“没有消费方接手”的那份（按本实例现在的消费方算）。 */
    function note(entry) {
        if (taken(entry.kind)) return
        unhandledEntries.push(entry)
        if (unhandledEntries.length > UNHANDLED_KEPT) unhandledEntries.shift()
    }

    /** 本实例接手一条：自己报的，或者同一应用里别的实例转来的，都在这里记账、交给消费方。 */
    function accept(entry) {
        note(entry)
        for (const consumer of [...consumers.keys()]) hand(consumer, entry)
    }

    const instance = {
        hasConsumers: () => !disposed && consumers.size > 0,
        accept,
    }
    shared.instances.push(instance)

    /**
     * 报一条异常。
     * @param kind - 类别，报的一方自己起名。
     * @param detail - `{ sessionId?, text, data? }`。
     * @param by - 报的一方（调用方）。
     */
    function report(kind, detail, by) {
        try {
            const entry = Object.freeze({
                kind: String(kind),
                at: now(),
                ...detail?.sessionId === undefined ? {} : { sessionId: String(detail.sessionId) },
                text: String(detail?.text ?? ''),
                ...detail?.data === undefined ? {} : { data: detail.data },
                by,
            })
            if (!disposed && consumers.size > 0) {
                accept(entry)
                return
            }
            // 卸载以后本实例当作没有消费方：核心卸载时它的模块还会报（命令事件做完认领了的漏收报告、排空的收尾），
            // 这些要交给同一应用里活着的实例或共用留存，不能丢。转交的由接手的实例记账。
            const receiver = [...shared.instances].reverse().find(candidate => candidate !== instance && candidate.hasConsumers())
            if (receiver) {
                receiver.accept(entry)
                return
            }
            // 本实例还在、只是没有消费方：照旧记进自己“没人接手”的那份；卸载了的不记，留存交出去时由接手的实例记。
            if (!disposed) note(entry)
            if (!warned) {
                warned = true
                warn('mind-framework: 没有装异常的消费方，异常只写进日志')
            }
            if (shared.carry.length < EARLY_KEPT) shared.carry.push({ entry, from: instance })
            else shared.unconsumed += 1
            warn(`mind-framework: 异常 ${entry.kind}${entry.sessionId === undefined ? '' : ` · ${entry.sessionId}`}：${entry.text}`)
        } catch (error) {
            warn(`mind-framework: 报异常时出错（${describeError(error)}）`)
        }
    }

    /**
     * 注册一个消费方。
     * @param consumer - 收到每一条 `{ kind, at, sessionId?, text, data?, by }`。
     * @param options.takes - 接手的类别前缀（例如 `['channels/']`）；不写是全部接手。接手的类别核心不再交给后台思考；
     *   只是看看、不处理的消费方写 `[]`。
     * @returns 取消注册。
     */
    function onReport(consumer, { takes } = {}) {
        if (disposed) return () => {}
        if (typeof consumer !== 'function') throw new TypeError('onReport 需要一个函数')
        if (takes !== undefined && (!Array.isArray(takes) || takes.some(prefix => typeof prefix !== 'string' || prefix === ''))) {
            throw new TypeError('takes 要是类别前缀的数组')
        }
        const first = consumers.size === 0
        consumers.set(consumer, takes === undefined ? null : [...takes])
        if (first) {
            // 先按先后原样交出共用留存，再交超出上限、只剩条数的那一条。
            for (const { entry, from } of shared.carry.splice(0)) {
                // 别的实例留下的，由本实例记账；本实例自己留下的，报的时候已经记过。
                if (from !== instance) note(entry)
                hand(consumer, entry)
            }
            if (shared.unconsumed > 0) {
                const count = shared.unconsumed
                shared.unconsumed = 0
                hand(consumer, Object.freeze({
                    kind: UNCONSUMED_KIND,
                    at: now(),
                    text: `启动以来另有 ${count} 条异常只写进了日志（超出原样留下的 ${EARLY_KEPT} 条）`,
                    data: { count },
                    by: { kind: 'program', plugin: 'mind-framework-core' },
                }))
            }
        }
        return () => {
            consumers.delete(consumer)
        }
    }

    /**
     * 某个时刻以后、没有消费方接手的异常，按类别归并：`[{ kind, count, lastAt, lastText }]`，最近出现的类别在前。
     * 按现在的消费方算：后来有消费方接手的类别不再列出。
     */
    function unhandled(since = 0) {
        const byKind = new Map()
        for (const entry of unhandledEntries) {
            if (entry.at <= since || taken(entry.kind)) continue
            const seen = byKind.get(entry.kind)
            byKind.set(entry.kind, { kind: entry.kind, count: (seen?.count ?? 0) + 1, lastAt: entry.at, lastText: entry.text })
        }
        return [...byKind.values()].sort((left, right) => right.lastAt - left.lastAt)
    }

    function dispose() {
        if (disposed) return
        disposed = true
        const index = shared.instances.indexOf(instance)
        if (index !== -1) shared.instances.splice(index, 1)
    }

    return Object.freeze({ report, onReport, unhandled, dispose })
}
