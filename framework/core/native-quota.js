/**
 * 原生执行方的额度闸门：把执行方共用的 `QuotaGate` 接上 DSH 原生执行方（上游 Agent 循环 + pi-ai 提供方）。
 *
 * - 拦截点在 `llm/stream` 瀑布：核心登记一个监听（`guard`），对配置了闸门的提供方、且会话是原生（或没有 `sessionId` 的
 *   插件自发的请求）在交给模型之前拦一道；闸门关着就短路、拒掉，输入留在 DSH，恢复后按顺序唤醒。
 * - 每个配置的提供方一个 `QuotaGate`（`category: 'native'`），认报错交给纯函数 `gateSignalOf`：只认结构化错误码和
 *   已知的报错文字；`RATE_LIMIT` 单独出现不算，交给 DSH 照常重试。
 * - 探测用 LlmRuntime 发一次最小请求（`maxTokens` 16、不带 `sessionId`）。探测请求带一个内部标记（`PROBE`），监听看到就
 *   原样放过：否则闸门关着时探测请求会被自己的短路挡住、到不了提供方，永远恢复不了。
 * - 闸门记录存核心的存储域 `mind_framework_native_quota`（一张 `gates` 表，键是提供方编号，值用框架闸门的
 *   `gateRecordSchema`）。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/native-quota
 */

import { describeError } from '../executor/errors.js'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'

import {
    ACCOUNT_UNAVAILABLE, QuotaGate, USAGE_LIMIT, clockText, gateRecordSchema, sessionAfter,
} from '../executor/quota.js'

/** 额度恢复后唤醒会话的那条消息的来源。 */
export const NATIVE_QUOTA_SOURCE = 'mind-framework-native-quota'

/** 探测请求上的内部标记：监听看到就原样放过。 */
const PROBE = Symbol('native-quota-probe')

/** 原生额度闸门的存储域：一张 `gates` 表，键是提供方编号，值是框架闸门的 `gateRecordSchema`。 */
export const nativeQuotaDomainSpec = defineDomain({
    name: 'mind_framework_native_quota',
    version: 1,
    layout: 'per-record',
    tables: {
        gates: { valueSchema: gateRecordSchema },
    },
})

/** 不配 `nativeQuota.providers` 时接闸门的提供方。`providers` 写成空对象就是不接闸门。 */
export const NATIVE_QUOTA_PROVIDERS = Object.freeze({
    'openai-codex': { product: 'ChatGPT', probeModel: 'gpt-6.3-astra' },
    'deepseek-account': { product: 'DeepSeek', probeModel: 'deepseek-flash' },
})

/** 失败正文的前 120 个字，接在 reason 后面方便人看；没有正文时是空串。 */
function tailText(message) {
    const text = typeof message === 'string' ? message.slice(0, 120) : ''
    return text === '' ? '' : `：${text}`
}

/**
 * 认一次失败是不是这个提供方的额度闸门管的事。
 *
 * @param provider - 提供方编号（配置里列了的才进来）。
 * @param failure - 上游交回的 `LlmFailure`（`{ message, code, status }`）。
 * @param now - 当前时间（毫秒）。
 * @returns `null`（不是闸门管的，交给 DSH 照常重试），或 `{ cause, reason, resetsAt }`：
 *   `cause` 是 `'usage'`（额度用完）或 `'account'`（账号用不了）；`reason` 给人看；`resetsAt` 是标注的最晚恢复时间（没有为 null）。
 */
export function gateSignalOf(provider, failure, now) {
    const code = failure?.code ?? null
    const status = failure?.status ?? null
    const message = typeof failure?.message === 'string' ? failure.message : ''
    if (provider === 'openai-codex') {
        const usage = code === 'QUOTA' || code === 'ACCOUNT_QUOTA'
            || /usage limit (has been )?reached|usage_limit_reached|usage_not_included|hit your (chatgpt )?usage limit/i.test(message)
        if (usage) {
            let resetsAt = null
            const match = /Try again in ~(\d+) min/i.exec(message)
            if (match !== null) resetsAt = now + Number(match[1]) * 60_000
            return { cause: 'usage', reason: message === '' ? null : message.slice(0, 120), resetsAt }
        }
        const account = code === 'AUTH' || code === 'INVALID_CREDENTIAL' || status === 401
            || /authentication token has expired|refresh(ing)? (the |your )?token|invalid_grant/i.test(message)
        if (account) {
            return { cause: 'account', reason: `ChatGPT 登录过期或账号用不了，要在 DSH 设置里重新登录${tailText(message)}`, resetsAt: null }
        }
        return null
    }
    if (provider === 'deepseek-account') {
        if (code === 'ACCOUNT_QUOTA' || code === 'QUOTA' || status === 402 || /insufficient balance/i.test(message)) {
            return { cause: 'account', reason: `DeepSeek 余额不足，要充值${tailText(message)}`, resetsAt: null }
        }
        if (code === 'AUTH' || code === 'INVALID_CREDENTIAL' || status === 401) {
            return { cause: 'account', reason: `DeepSeek key 用不了${tailText(message)}`, resetsAt: null }
        }
        return null
    }
    return null
}

/** 原生额度闸门的详情不分窗口；核心另取闸门状态。 */
function quotaDetailOf(snapshot) {
    return {
        since: snapshot?.since ?? null,
        resetsAt: snapshot?.resetsAt ?? null,
        window: null,
        outageId: snapshot?.outageId ?? null,
        windows: {},
        cause: snapshot?.cause ?? null,
        reason: snapshot?.reason ?? null,
    }
}

/** 统计最后一条 assistant 消息之后的 user 消息条数（至少 1）、来源和本人输入。 */
function tailPrompts(messages, resolve) {
    let lastAssistant = -1
    for (const [index, message] of (messages ?? []).entries()) {
        if (message?.role === 'assistant') lastAssistant = index
    }
    const tail = (messages ?? []).slice(lastAssistant + 1).filter(message => message?.role === 'user')
    const userInputs = typeof resolve === 'function' ? tail.filter(message => resolve(message).speaker.kind === 'user') : []
    const userInputIds = userInputs.filter(message => message.id !== undefined && message.id !== null).map(message => String(message.id))
    return {
        count: Math.max(1, tail.length),
        sources: [...new Set(tail.map(message => message?.source?.kind).filter(kind => typeof kind === 'string' && kind !== ''))],
        userInput: userInputs.length > 0,
        ...userInputs.length > 0 && userInputIds.length === 0 ? {} : { userInputIds },
    }
}

/**
 * 原生执行方的额度闸门集合：每个配置的提供方一个 `QuotaGate`，加上 `llm/stream` 监听和查恢复的探测。
 *
 * @param deps.config - 核心配置里的 `nativeQuota`：`{ probeMinutes?, providers? }`；`providers` 是 `提供方编号 → { product, probeModel }`，
 *   不写就用 `NATIVE_QUOTA_PROVIDERS`，写成空对象就是不接闸门。
 * @param deps.providerOf - `(sessionId) => 提供方编号 | undefined`（读会话当前的模型选择，异步）。
 * @param deps.executorOf - `(sessionId) => 执行方 | undefined`（异步；`id === 'native'` 才算原生）。
 * @param deps.roleOf - `(sessionId) => 会话角色`（核心的 `sessions.roleOf`）。
 * @param deps.headerOf - `(sessionId) => 上游会话 header | undefined`。
 * @param deps.readEvents - `(sessionId) => 事件`（核心的 `readEvents`，异步）。
 * @param deps.resolve - 核心的消息出处解析函数。
 * @param deps.deliver - `(sessionId, message) => 结果`（核心的 `deliver`）。
 * @param deps.declareSource - `(kind, declaration) => 撤销`（核心的 `classifier.declareSource`）。
 * @param deps.mainSessionId - `() => 中枢会话 | undefined`。
 * @param deps.timezone - 时区（IANA 名，函数或字符串；给用户看的时间按它写）。
 * @param deps.report - 报异常。
 * @param deps.logger - Host 日志。
 * @param deps.table - `(表名) => 存储表`（`get` 同步、`put` 异步、`entries` 可迭代）。
 * @param deps.llm - `() => LlmRuntime`（探测用；还没在 `llm/stream` 里记下时用）。
 * @param deps.now - 取当前时间（测试用）。
 */
export function createNativeQuota(deps) {
    const {
        config = {},
        providerOf,
        executorOf,
        roleOf,
        headerOf,
        readEvents,
        resolve,
        deliver,
        declareSource,
        mainSessionId,
        timezone,
        report,
        logger,
        table,
        llm,
        now = Date.now,
    } = deps
    if (typeof resolve !== 'function') throw new TypeError('resolve 必须是消息出处解析函数')

    const probeMinutes = Number.isInteger(config.probeMinutes) && config.probeMinutes > 0 ? config.probeMinutes : 30
    const providers = config.providers ?? NATIVE_QUOTA_PROVIDERS
    const tz = typeof timezone === 'function' ? timezone : () => timezone

    /** 额度提示的署名（和 CLI 一样，写一个说明“这是 DSH 的额度提示”的插件名）。 */
    const SPEAKER = Object.freeze({ kind: 'program', plugin: 'mind-framework-core' })

    /** 提供方 → `{ gate, product, probeModel }`。 */
    const entries = new Map()
    /** 第一次进 `llm/stream` 监听时记下的 LlmRuntime，探测用；还没记下时用 `deps.llm`。 */
    let runtime = null

    function warn(what, error) {
        try {
            logger?.warn?.(`mind-framework: 原生额度闸门：${what}（${describeError(error)}）`)
        } catch {
            // 日志本身出错没有更后面的地方可报。
        }
    }

    /** 派活的子会话（会话头里有父会话，或 delegationDepth > 0）交 'background'：恢复后不去唤醒它们，派活早就按失败交回派活方了。 */
    function roleOfSession(sessionId) {
        const header = headerOf?.(sessionId)
        if (header?.parentSession !== undefined || (header?.delegationDepth ?? 0) > 0) return 'background'
        return roleOf?.(sessionId)
    }

    /** 按会话里的实际事件判断它恢复后的情况；读不出时交 null。 */
    async function sessionStateOf(sessionId, { since, marker }) {
        try {
            return sessionAfter(await readEvents(sessionId), { since, marker, resolve })
        } catch {
            return null
        }
    }

    /** 闸门管着的失败交回给 DSH 的 finish 块里的 `failure`。 */
    function gateFailure(record, product) {
        if (record.cause === 'account') {
            return {
                code: ACCOUNT_UNAVAILABLE,
                status: 403,
                message: `${product} 账号用不了（${record.reason ?? '原因不明'}），新的输入都留着，恢复后自动接着处理`,
            }
        }
        const recovery = record.resetsAt !== null
            ? `最晚 ${clockText(record.resetsAt, now(), tz())} 恢复`
            : `恢复时间不明，每 ${probeMinutes} 分钟查一次`
        return {
            code: USAGE_LIMIT,
            status: 429,
            message: `${product} 额度用完（${record.reason ?? '原因不明'}），${recovery}，恢复后自动接着处理`,
        }
    }

    /** 查一次这个提供方恢复没有：发一次最小请求，成功交 allowed，认得出的额度信号交 rejected，其余 unknown。 */
    async function probeOne(provider, probeModel) {
        const runtimeRef = runtime ?? llm?.()
        if (runtimeRef === undefined || runtimeRef === null || typeof runtimeRef.stream !== 'function') {
            return { status: 'unknown', via: 'probe' }
        }
        let finished = null
        try {
            for await (const chunk of runtimeRef.stream({
                provider,
                model: probeModel,
                messages: [{ role: 'user', content: [{ type: 'text', text: 'ok' }] }],
                maxTokens: 16,
                [PROBE]: true,
            })) {
                if (chunk?.type === 'finish') {
                    finished = chunk
                    break
                }
            }
        } catch (error) {
            warn(`查 ${provider} 恢复没成`, error)
            return { status: 'unknown', via: 'probe' }
        }
        const reason = finished?.reason
        if (finished === null || (reason?.kind !== 'error' && reason?.kind !== 'aborted')) {
            return { status: 'allowed', via: 'probe' }
        }
        const signal = gateSignalOf(provider, reason.failure, now())
        if (signal !== null) {
            return { status: 'rejected', via: 'probe', cause: signal.cause, reason: signal.reason, resetsAt: signal.resetsAt }
        }
        // 认不出的失败（探测请求本身写得不对、网络不通等）：闸门只能等下一次，记下原文，免得一直关着没人知道为什么。
        warn(`查 ${provider} 恢复时失败、认不出是不是还在限额（${reason.failure?.code ?? '无错误码'}）`, reason.failure?.message != null ? describeError(reason.failure) : '无原文')
        return { status: 'unknown', via: 'probe' }
    }

    for (const [provider, spec] of Object.entries(providers)) {
        const product = typeof spec?.product === 'string' && spec.product !== '' ? spec.product : provider
        const probeModel = typeof spec?.probeModel === 'string' ? spec.probeModel : ''
        const gate = new QuotaGate({ probeMinutes, usageQuery: false, usagePollMinutes: 0 }, {
            category: 'native',
            product,
            load: () => table?.('gates').get(provider),
            save: record => table?.('gates').put(provider, record),
            probe: () => probeOne(provider, probeModel),
            mainSessionId: () => mainSessionId?.(),
            timezone: tz,
            roleOf: roleOfSession,
            wake: (sessionId, { key, text }) => deliver?.(sessionId, { key, text, source: { kind: NATIVE_QUOTA_SOURCE, key }, speaker: SPEAKER }),
            sessionState: sessionStateOf,
            report,
            logger,
            now,
        })
        entries.set(provider, { gate, product, probeModel })
    }
    declareSource?.(NATIVE_QUOTA_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER })

    /**
     * `llm/stream` 监听（`this` 是 LlmRuntime）。异步生成器：闸门关着时短路，开着时转交上游的块、认出额度信号就关上闸门
     * 并改写这一块。`options` 冻结，只读不改。
     */
    async function* guard(options, next) {
        if (runtime === null) runtime = this
        const entry = typeof options?.provider === 'string' ? entries.get(options.provider) : undefined
        if (entry === undefined) {
            yield* next()
            return
        }
        // 探测请求原样放过：闸门关着时探测要到提供方查一次，不能又被自己的短路挡住。
        if (options[PROBE] === true) {
            yield* next()
            return
        }
        const sessionId = options.sessionId === undefined || options.sessionId === null ? null : String(options.sessionId)
        if (sessionId !== null) {
            let executor
            try {
                executor = await executorOf(sessionId)
            } catch (error) {
                warn(`判断 ${sessionId} 的执行方没成`, error)
                yield* next()
                return
            }
            if (executor?.id !== 'native') {
                yield* next()
                return
            }
        }
        const { gate, product } = entry
        const startedAt = now()
        if (gate.limited()) {
            if (sessionId !== null) {
                const { count, ...tail } = tailPrompts(options.messages, resolve)
                try {
                    gate.reject(sessionId, { pending: count, ...tail })
                } catch (error) {
                    warn(`记下 ${sessionId} 被拦的输入没成`, error)
                }
            }
            yield { type: 'finish', reason: { kind: 'error', failure: gateFailure(gate.record, product) } }
            return
        }
        for await (const chunk of next()) {
            if (chunk?.type === 'finish' && chunk?.reason?.kind === 'error') {
                const signal = gateSignalOf(options.provider, chunk.reason.failure, now())
                if (signal !== null) {
                    try {
                        gate.close({ cause: signal.cause, reason: signal.reason, resetsAt: signal.resetsAt, model: options.model })
                    } catch (error) {
                        warn(`关 ${options.provider} 的闸门没成`, error)
                        yield chunk
                        continue
                    }
                    if (sessionId !== null) {
                        const { count, ...tail } = tailPrompts(options.messages, resolve)
                        try {
                            gate.reject(sessionId, { delivered: count, ...tail })
                        } catch (error) {
                            warn(`记下 ${sessionId} 已交出的输入没成`, error)
                        }
                    }
                    yield { type: 'finish', reason: { kind: 'error', failure: gateFailure(gate.record, product) } }
                    continue
                }
            } else if (chunk?.type === 'finish' && chunk?.reason?.kind !== 'aborted') {
                try {
                    gate.succeeded(sessionId ?? '', startedAt)
                    if (sessionId !== null) gate.turnCarries(sessionId)
                } catch (error) {
                    warn('记一轮成功没成', error)
                }
            }
            yield chunk
        }
    }

    /** 这个会话当前的提供方有没有闸门、现在关没关着。 */
    async function state(sessionId) {
        const provider = await providerOf(sessionId)
        const entry = typeof provider === 'string' ? entries.get(provider) : undefined
        if (entry === undefined) return 'unknown'
        return entry.gate.limited() ? 'limited' : 'ok'
    }

    /** 这个会话对应闸门的补充字段；没有闸门交 null。 */
    async function detail(sessionId) {
        const provider = await providerOf(sessionId)
        const entry = typeof provider === 'string' ? entries.get(provider) : undefined
        if (entry === undefined) return null
        return quotaDetailOf(entry.gate.snapshot())
    }

    /** 一轮开始：按会话当前的提供方找到闸门，记下这一轮的提问。闸门关着时也照记（`turnStarted` 自己不管开关）。 */
    function turnStarted(sessionId, provider, prompt) {
        const entry = typeof provider === 'string' ? entries.get(provider) : undefined
        if (entry === undefined) return
        try {
            entry.gate.turnStarted(sessionId, prompt)
        } catch (error) {
            warn('记一轮开始没成', error)
        }
    }

    /** 一轮结束：对这个会话所有闸门都记。 */
    function turnEnded(sessionId, kind) {
        for (const entry of entries.values()) {
            try {
                entry.gate.turnFinished(sessionId, kind === 'completed')
            } catch (error) {
                warn('记一轮结束没成', error)
            }
        }
    }

    async function load() {
        for (const entry of entries.values()) await entry.gate.load()
    }

    function stop() {
        for (const entry of entries.values()) entry.gate.stop()
    }

    /** 某个提供方的闸门（测试用）。 */
    function gate(provider) {
        return entries.get(provider)?.gate
    }

    /**
     * 这个会话恢复后的唤醒交给了准入方（核心把被唤醒的那一轮拦在准入上时调）：遍历配置的全部提供方的闸门，
     * 不能只看会话当前的提供方——会话中途换过提供方时，旧提供方那一批恢复会留下等不到的等待。
     */
    async function handedOver(sessionId) {
        const id = String(sessionId)
        await Promise.all([...entries.values()].map(entry => entry.gate.handedOver(id)))
    }

    return Object.freeze({ guard, state, detail, turnStarted, turnEnded, load, handedOver, stop, gate, roleOf: roleOfSession })
}
