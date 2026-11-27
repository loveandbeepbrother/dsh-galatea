/**
 * 按场景给会话定推理强度 `core.effort`。
 *
 * - 场景只定一个抽象档位（low、medium、high、xhigh，和 Claude Code 的 effortLevel 一致）：核心按角色给一档
 *   （`roleTiers`），各包用 `declare` 声明自己的会话；几家都给时取最高的一档。声明出错、超时、给了不认识的
 *   档位都报出来，不挡。
 * - 落到具体模型上取模型支持的、不高于这一档的最高一档（DeepSeek 只有 off、low、high、max，xhigh 就用 high）；
 *   模型不支持推理强度的不动。谁管会话谁去落，核心不替所有会话改模型选择（那样会盖掉用户在界面上选的、
 *   把跟着默认模型走的会话钉死）：
 *   - Agent SDK 执行方每一轮开始前取档位，变了就现改（进程不用重开）；
 *   - 替会话选模型、起子会话的一方用 `pick` 带上；管着原生会话的一方（team 的原生成员）用 `applyNative` 套；
 *   - 原生会话里，核心只给角色配了档位的（`roleTiers`，默认只有中枢）套：每轮第一步、每次换了模型套一次，
 *     同一个模型下用户改过的不每轮改回来；其余原生会话照旧不动，管它的那一方要用就自己 `applyNative`。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/effort
 */

/** 场景档位，和 Claude Code 的 effortLevel 一致。 */
import { describeError } from '../executor/errors.js'
export const EFFORT_TIERS = Object.freeze(['low', 'medium', 'high', 'xhigh'])
/** 各家模型推理强度的高低顺序（模型目录里的 id）。 */
const LADDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * 把场景档位套到一个模型支持的推理强度上。
 * @param tier - 场景档位（EFFORT_TIERS 之一）。
 * @param supported - 模型支持的推理强度 id 数组，不在 LADDER 里的忽略。
 * @returns 模型支持的、不高于 tier 的最高档（不取 off）；没有不高于 tier 的就取除 off 外最低的；没得挑是 undefined。
 */
export function fitEffort(tier, supported) {
    if (!EFFORT_TIERS.includes(tier)) throw new TypeError(`不认识的场景档位：${tier}`)
    const tierIndex = LADDER.indexOf(tier)
    // 每个支持的 id 换成 LADDER 里的位置；不认识的（-1）和 off（0）都不要：场景档位最低是 low，不会是关掉。
    const indexes = supported.map(id => LADDER.indexOf(id)).filter(index => index > 0)
    if (indexes.length === 0) return undefined
    // 先取不高于 tier 又最高的；没有才取最低的（只有 xhigh、max 时 low 也得挑 xhigh，总不能不给强度）。
    const capped = indexes.filter(index => index <= tierIndex)
    const chosen = capped.length > 0 ? Math.max(...capped) : Math.min(...indexes)
    return LADDER[chosen]
}

/**
 * @param deps.defaultTier - 没有任何声明时的档位。
 * @param deps.roleTiers - 核心角色给的档位（`{ hub: 'xhigh' }` 这样）。
 * @param deps.roleOf - 会话的核心角色，同步。
 * @param deps.report - 报异常。
 * @param deps.timeoutMs - 每个声明方的时限，超时当没给。
 */
export function createEffort({ defaultTier = 'high', roleTiers = {}, roleOf, report, timeoutMs = 2000 }) {
    if (!EFFORT_TIERS.includes(defaultTier)) throw new TypeError(`不认识的默认档位：${defaultTier}`)
    for (const [role, tier] of Object.entries(roleTiers)) {
        if (!EFFORT_TIERS.includes(tier)) throw new TypeError(`角色 ${role} 的档位不合法：${tier}`)
    }
    const providers = new Set()

    /** 一个声明方在 timeoutMs 里交回的结果；超时、出错都报 core/effort-provider-failed，当没给。 */
    async function readProvider(provider, sessionId) {
        let timedOut = false
        let timer
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                timedOut = true
                reject(new Error('timeout'))
            }, timeoutMs)
        })
        try {
            const value = await Promise.race([Promise.resolve().then(() => provider(sessionId)), timeout])
            clearTimeout(timer)
            if (value === undefined || value === null) return undefined
            if (!EFFORT_TIERS.includes(value)) {
                report('core/effort-invalid', { text: `推理强度的声明给了不认识的档位：${value}`, data: { sessionId } })
                return undefined
            }
            return value
        } catch (error) {
            clearTimeout(timer)
            const text = timedOut ? `推理强度的声明超时（${timeoutMs} 毫秒）` : `推理强度的声明出错（${describeError(error)}）`
            report('core/effort-provider-failed', { text, data: { sessionId } })
            return undefined
        }
    }

    /**
     * 登记一个声明方：`sessionId => 档位 | undefined`，可以返回 Promise；`undefined` 或 `null` 是“不管这个会话”。
     * @returns 注销函数，调几次都安全。
     */
    function declare(provider) {
        if (typeof provider !== 'function') throw new TypeError('推理强度的声明方要是函数')
        providers.add(provider)
        let live = true
        return () => {
            if (!live) return
            live = false
            providers.delete(provider)
        }
    }

    /** 这个会话的档位：角色给的加各家声明（一起问，不一个等一个），按 EFFORT_TIERS 的顺序取最高的；一个都没有就用默认档位。 */
    async function of(sessionId) {
        const roleTier = roleTiers[roleOf(sessionId)]
        const declared = await Promise.all([...providers].map(provider => readProvider(provider, sessionId)))
        const candidates = [roleTier, ...declared].filter(tier => tier !== undefined)
        if (candidates.length === 0) return defaultTier
        return candidates.reduce((best, tier) => EFFORT_TIERS.indexOf(tier) > EFFORT_TIERS.indexOf(best) ? tier : best)
    }

    /** 这个会话用这个模型时该带的推理强度 id；模型不支持推理强度时是 undefined。给替会话选模型、起子会话的一方用。 */
    async function pick(sessionId, provider, model, resolveEfforts) {
        const [tier, supported] = await Promise.all([of(sessionId), resolveEfforts(provider, model)])
        return fitEffort(tier, supported ?? [])
    }

    /**
     * 给一个原生执行方的会话套推理强度：取档位、按模型支持的档位落一个具体的，和现在不同才重选。
     * 只给管着这个会话的一方调（team 的原生成员、项目任务的会话），核心不替所有会话改选择：
     * 用户在界面上选的、跟着默认模型走的会话不动。等完以后重读一次选择，模型换过了就不选（不把刚换的模型换回去）。
     * @param options.preserveEffortChoice - 新会话默认模型补强度时使用：等待期间创建方另选了强度也不覆盖。
     * @returns `{ tier, want, changed }`；不动时 `changed` 是 false，`want` 可能是 undefined。
     */
    async function applyNative(agent, resolveEfforts, { preserveEffortChoice = false } = {}) {
        const id = String(agent.session.id)
        try {
            const current = agent.model.current()
            if (current === undefined || current === null) return { tier: undefined, want: undefined, changed: false }
            const { provider, model } = current
            const tier = await of(id)
            const supported = await resolveEfforts(provider, model) ?? []
            const want = fitEffort(tier, supported)
            const now = agent.model.current()
            if (now?.provider !== provider || now?.model !== model) return { tier, want, changed: false }
            if (preserveEffortChoice && now.reasoningEffort !== current.reasoningEffort) return { tier, want, changed: false }
            if (want === undefined || want === now.reasoningEffort) return { tier, want, changed: false }
            agent.model.select({ provider, model, reasoningEffort: want })
            return { tier, want, changed: true }
        } catch (error) {
            report('core/effort-apply-failed', {
                text: `会话 ${id} 的推理强度没套上（${describeError(error)}）`,
                data: { sessionId: id },
            })
            return { changed: false }
        }
    }

    return Object.freeze({ declare, of, pick, applyNative })
}
