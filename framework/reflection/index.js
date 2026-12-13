/**
 * 自省：后台思考什么时候醒、醒来交给它什么、一轮的结果怎么认，以及主动联系。
 * 提供服务 `reflection`、`contact`，上下文段 `contact-pending`，四个工具。
 *
 * - **后台思考会话**按角色认（`background`）。没有时，第一次要用时在中枢的工作目录建一个，定好角色和模型。
 * - **醒**要同时满足：没有进行中的一轮；到了 `nextAt`；后台会话的额度不是 `limited`（`unknown` 当可以继续）；
 *   前台空闲，即用户本人（核心的出处）最近一次说话超过 `quietMinutes`，而且中枢和接着出口的会话
 *   （`core.exits.foreground()`，比如接群的会话）都没有在跑。工作会话、后台会话、子代理不算前台。
 *   逾期：过了 `nextAt` 又过了 `overdueMinutes`，直接进入启动检查；启动条件不变。
 * - **每次醒来开一段新对话**：投放任务之前经上下文模块换新对话（和交接整理同一条路），接续靠模板、便签和事实段；
 *   上次被打断（让位、领走了没跑）时不换，留在原对话接着做。换不了（执行方拒绝等）照旧投进原对话，报 `reflection/fresh-failed`。
 * - **交给它什么**：框架填的事实（现在时刻、最近几次的结果和小结、主动联系、还没告知的留言（每条开头一行）、间隔范围、各插件经
 *   `contribute` 交来的几行），加上用户内容目录里的模板（`templateFile`）。没有模板文件时用框架自带的中性起步模板，
 *   并报一次。经 `core.deliver` 放进后台会话，编号先定好，记进 `running.messageId`。
 * - **一轮的结果**按编号在日志里找那条 `user/message`，看它所在那一轮的 `turn/end`。只在后台会话的 `turn/end` 之后、
 *   或者它空闲时判。间隔：
 *   - `completed` 并调过 `assistant_reflection_done`：按它声明的分钟数（夹在范围里）。
 *   - `completed` 没调：`defaultMinutes`，兜底小结读取核心定稿（最后一个文字块）的前 300 字；没有可用回复时记空小结并报一次。
 *   - 自省自己让位，或者这条领走了却一步没跑：0，下次输入写"上次被打断"。
 *   - 别的结束原因：`minMinutes`。
 *   - 超过 `lostAfterMinutes` 还没有结果：当作丢失，`nextAt` 改成现在，报一次。
 * - **让位**：用户本人在别的会话说话时，先记下 `yielding`，再 `cancel({kind:'user'}, {keepInbox: true})`。
 * - **交接整理**（`tidy`）：主动交接时跑一次，和后台思考分开：一个角色是 `tidy` 的会话，每次开新对话。交给它事实、程序筛过的经历摘录
 *   （读量有上限）、交接文档路径和模板。交接工具立刻返回；换对话等整理出结果，或在总预算到期、失败、卸载时放行。重启打断的整理在下次启动时报告。
 * - **主动联系**：留言存下以后马上经 `core.deliver('hub')` 交给中枢，休息时段也照交（发到手机那一下由出口管）。
 *   交不出的留着，下一次检查再交。打开主动联系只认用户本人的话（`latestFromUser`），口令是配置。
 *   待告知留言段只对中枢有内容，变化时只报新增的几条；`told` 不声明 `writesSegments`（标记之后可能又有新留言）。
 *   留言作为经历库的来源（`reflection-contact`）记进留言的会话的时间线。
 *
 * @module @loveandbeepbrother/dsh-galatea/reflection
 */

import { openStorageDomain, sqliteDomainPath } from '../core/open-storage-domain.js'
import { describeError } from '../executor/errors.js'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { STARTER_TEMPLATE, TIDY_TEMPLATE, clampMinutes, factsText, ownTimeFactsText, turnOutcome } from './rhythm.js'

export const name = 'mind-framework-reflection'
export const inject = ['core', 'storageDomain', 'agents', 'sessionQuery']
export const REFLECTION_SOURCE = 'reflection'
export const OWN_TIME_SOURCE = 'own-time'
export const CONTACT_SOURCE = 'contact'
export const TIDY_SOURCE = 'handoff-tidy'
export const CONTACT_SEGMENT = 'contact-pending'
const SPEAKER = Object.freeze({ kind: 'program', plugin: name })
/** 事实段里每类异常最近一条的说明留多少字。 */
const UNHANDLED_TEXT_CHARS = 200
/** 事实段里列最近几次后台思考的结果。 */
const HISTORY_RUNS = 5
/** 每次醒来开新对话时交的文档：任务在随后的那条消息里。 */
const FRESH_BACKGROUND_TEXT = '这个会话专门做后台思考：每次醒来开一段新对话，接续靠模板、便签和任务开头的事实段，任务在下一条消息里。\n'
const FRESH_OWN_TIME_TEXT = '这是你自己的时间：每次醒来开一段新对话，接续靠书桌和开头给你的事实，提示在下一条消息里。\n'

const runningSchema = z.object({
    messageId: z.string(),
    startedAt: z.number(),
    yielding: z.boolean(),
    declared: z.object({ nextMinutes: z.number(), summary: z.string() }).strict().nullable(),
}).strict()
export const reflectionDomainSpec = defineDomain({
    name: 'mind_framework_reflection',
    version: 1,
    layout: 'per-record',
    tables: {
        state: {
            valueSchema: z.object({
                nextAt: z.number(),
                running: runningSchema.nullable(),
                last: z.object({ at: z.number(), outcome: z.string(), summary: z.string() }).strict().nullable(),
                /** 最近几次的结果（新的在前，含 `last`），交给事实段：新对话里看得出“连着几次”。 */
                history: z.array(z.object({ at: z.number(), outcome: z.string(), summary: z.string() }).strict()).optional(),
                proactiveSends: z.array(z.number()).optional(),
            }).strict(),
        },
        contact: { valueSchema: z.object({ enabled: z.boolean(), updatedAt: z.number() }).strict() },
        messages: {
            valueSchema: z.object({
                text: z.string(),
                reason: z.string(),
                by: z.string(),
                state: z.enum(['pending', 'relayed', 'told']),
                createdAt: z.number(),
                settledAt: z.number().nullable(),
            }).strict(),
        },
    },
})

const OwnTimeConfig = Schema.object({
    enabled: Schema.boolean().default(false).description('是否启用「自己的时间」定时会话'),
    provider: Schema.string().default('').description('新建会话时用的模型提供方；空就跟随中枢或默认模型'),
    model: Schema.string().default('').description('新建会话时用的模型'),
    effort: Schema.string().default('').description('推理强度档位（low/medium/high/xhigh）；空就跟随中枢'),
    sessionTitle: Schema.string().default('助手·自己的时间'),
    templateFile: Schema.string().default('自己的时间.md').description('模板路径（相对内容库）'),
    firstDelayMinutes: Schema.natural().default(60),
    minMinutes: Schema.natural().default(180),
    defaultMinutes: Schema.natural().default(300),
    maxMinutes: Schema.natural().default(480),
    lostAfterMinutes: Schema.natural().default(180),
}).default({})

export const Config = Schema.object({
    ownTime: OwnTimeConfig,
    provider: Schema.string().default('').description('新建后台思考会话时用的模型提供方；空就不选，用 DSH 设的默认模型'),
    model: Schema.string().default(''),
    sessionTitle: Schema.string().default('后台思考'),
    templateFile: Schema.string().default('后台思考.md').description('后台思考的模板（相对内容库）'),
    contactPhrase: Schema.string().default('开启主动联系').description('用户本人打开主动联系要说的话'),
    tickSeconds: Schema.natural().default(60),
    firstDelayMinutes: Schema.natural().default(30),
    quietMinutes: Schema.natural().default(20),
    overdueMinutes: Schema.natural().default(240).description('过了该醒的时间这么久还没醒，直接进入启动检查'),
    minMinutes: Schema.natural().default(60),
    defaultMinutes: Schema.natural().default(180),
    maxMinutes: Schema.natural().default(720),
    lostAfterMinutes: Schema.natural().default(180),
    tidyRoles: Schema.array(Schema.string()).default(['hub']).description('哪些角色的会话交接时先跑一次整理；空的不跑'),
    tidyMaxMinutes: Schema.natural().default(5).description('交接整理最多跑多久（这期间用户的下一条消息在等）；超时取消，已写的留着，交接照常'),
    tidyDigestChars: Schema.natural().default(60_000).description('交给交接整理的经历摘录的上限（字），超了留最新的'),
    tidyTemplateFile: Schema.string().default('交接整理.md').description('交接整理的模板（相对内容库）'),
    tidySessionTitle: Schema.string().default('交接整理'),
    tidyProvider: Schema.string().default('').description('交接整理用的模型提供方；空就不选，用 DSH 设的默认模型'),
    tidyModel: Schema.string().default(''),
})

const minutes = value => value * 60_000

/** 上一次没正常做完、也不是被打断（出错、丢失等）。 */
const failedRun = run => run !== undefined && run !== null && !['completed', 'yielded', 'interrupted'].includes(run.outcome)

/**
 * 这次醒来是不是留在原对话接着上一次做：上一次被打断（让位、领走没跑）的接着做；上一次出错的接着做一次，
 * 再前一次也出错就不接了（换新对话）。`history` 新的在前，可以含上一次本身。
 */
export function continuesLast(last, history) {
    if (last === null) return false
    if (last.outcome === 'yielded' || last.outcome === 'interrupted') return true
    if (!failedRun(last)) return false
    return !failedRun(history.find(item => item.at !== last.at))
}

/** @param deps.now - 换掉时钟（测试用）。 */
export async function apply(ctx, config, deps = {}) {
    const core = ctx.core
    const now = deps.now ?? Date.now
    const domain = await openStorageDomain(ctx, reflectionDomainSpec, sqliteDomainPath(ctx, reflectionDomainSpec))
    let closed = false
    ctx.effect(() => () => {
        closed = true
        domain.close?.()
    }, 'mind-framework-reflection: domain')
    const table = name => domain.table(name)
    const started = now()
    const reported = new Set()
    const reportOnce = (kind, key, detail) => {
        if (reported.has(`${kind}:${key}`)) return
        reported.add(`${kind}:${key}`)
        core.report(kind, detail)
    }
    let chain = Promise.resolve()
    const serial = (job) => {
        const next = chain.catch(() => {}).then(job)
        chain = next.catch(() => {})
        return next
    }
    const policy = Object.freeze({
        tickSeconds: config.tickSeconds, firstDelayMinutes: config.firstDelayMinutes, quietMinutes: config.quietMinutes,
        overdueMinutes: config.overdueMinutes, minMinutes: config.minMinutes, defaultMinutes: config.defaultMinutes,
        maxMinutes: config.maxMinutes, lostAfterMinutes: config.lostAfterMinutes,
    })
    const range = { min: config.minMinutes, max: config.maxMinutes }
    const ownTime = OwnTimeConfig(config.ownTime ?? {})
    ctx.inject(['ruleReview'], sub => {
        sub.effect(() => sub.ruleReview.registerRules('reflection-templates', () => [
            { id: 'reflection-template', paths: [config.templateFile],
                audience: '后台思考会话每次唤醒开新对话时作为任务模板加载；约束后台思考的范围与行为。' },
            { id: 'reflection-own-time-template', paths: [ownTime.templateFile],
                audience: '「自己的时间」定时独立会话每次唤醒开新对话时作为模板加载；约束该会话的节奏与边界。' },
            { id: 'reflection-tidy-template', paths: [config.tidyTemplateFile],
                audience: '交接整理会话每次主动交接开新对话时作为方法模板加载；约束整理和沉淀规则。' },
        ].filter(rule => rule.paths[0])), 'mind-framework-reflection: rule-review templates')
    })
    const ownRange = { min: ownTime.minMinutes, max: ownTime.maxMinutes }
    const ownDate = new Intl.DateTimeFormat('sv-SE', { timeZone: core.timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
    const ownSessionId = () => core.sessions.withRole('own-time')[0] ?? null
    const ownState = () => table('state').get('own-time') ?? { nextAt: started + minutes(ownTime.firstDelayMinutes), running: null, last: null }

    ctx.effect(() => core.effort.declare(async sessionId => {
        if (core.sessions.roleOf(String(sessionId)) !== 'own-time') return undefined
        const hub = core.sessions.hub()
        return ownTime.effort || (hub ? await core.effort.of(hub) : 'xhigh')
    }), 'mind-framework-reflection: own-time effort')

    const state = () => table('state').get('state') ?? { nextAt: started + minutes(config.firstDelayMinutes), running: null, last: null }
    /** 写状态；`last` 换了一次就记进最近几次（`HISTORY_RUNS` 条），别处只写 nextAt/running/last 也不会丢掉历史。 */
    const saveState = (value, key = 'state') => {
        const current = table('state').get(key)
        const kept = current?.history ?? (current?.last ? [current.last] : [])
        const history = value.last !== null && value.last !== undefined && value.last.at !== current?.last?.at
            ? [value.last, ...kept].slice(0, HISTORY_RUNS)
            : kept
        return table('state').put(key, { ...value, ...history.length > 0 ? { history } : {} })
    }
    const saveOwnState = value => {
        const cutoff = now() - minutes(72 * 60)
        const sorted = [...(value.proactiveSends ?? [])].filter(Number.isFinite).sort((a, b) => a - b)
        const recent = sorted.filter(at => at >= cutoff)
        const proactiveSends = recent.length > 0 ? recent : sorted.slice(-1)
        return saveState({ ...value, proactiveSends }, 'own-time')
    }
    const todaySends = (current, at) => {
        const today = ownDate.format(at)
        return (current.proactiveSends ?? []).filter(sentAt => ownDate.format(sentAt) === today).sort((a, b) => a - b)
    }
    let ownChain = Promise.resolve()
    const serialOwn = job => {
        const next = ownChain.then(job)
        ownChain = next.catch(() => {})
        return next
    }
    const contactSettings = () => table('contact').get('settings') ?? { enabled: false, updatedAt: 0 }
    const messages = () => [...table('messages').entries()]
    const pendingMessages = () => messages().filter(([, message]) => message.state !== 'told')

    async function readEvents(sessionId) {
        let observation
        try {
            observation = await ctx.sessionQuery.observeSession(SessionId(sessionId), { projectionMode: 'none' })
            return [...observation.events]
        } catch (error) {
            if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return []
            throw error
        } finally {
            try {
                observation?.[Symbol.dispose]?.() ?? observation?.dispose?.()
            } catch {
                // 只读观察的释放失败不影响结论。
            }
        }
    }

    /* ------------------------------------------------------------------ 后台会话 */

    /** 后台思考会话：角色是 background 的那一个（存储里的，不在内存里也认得出）；有几个时取第一个并报一次。 */
    function backgroundSessionId() {
        const found = core.sessions.withRole('background')
        if (found.length > 1) reportOnce('reflection/many-background', found.join(','), { text: `有 ${found.length} 个后台会话（${found.join('、')}），后台思考用第一个` })
        return found[0] ?? null
    }

    async function resolveAgent(sessionId) {
        const live = ctx.agents.get(SessionId(sessionId))
        if (live !== undefined) return live
        const controller = ctx.get('sessionController')
        if (controller === undefined) throw new Error('当前组合没有 sessionController，后台会话不在内存里时取不到')
        const found = await controller.resolveAgent(SessionId(sessionId))
        if ('error' in found) throw found.error
        return found.agent
    }

    /** 后台会话的编号；没有就建一个（在中枢的工作目录）。 */
    async function ensureBackground() {
        const existing = backgroundSessionId()
        if (existing !== null && existing !== undefined) return existing
        const controller = ctx.get('sessionController')
        const hub = core.sessions.hub()
        if (controller === undefined || hub === null) throw new Error(hub === null ? '没有中枢会话，建不了后台思考会话' : '当前组合没有 sessionController，建不了后台思考会话')
        const cwd = ctx.agents.get(SessionId(hub))?.session?.header?.cwd
        const created = await controller.create({ ...cwd === undefined ? {} : { cwd } })
        const sessionId = String(created?.sessionId ?? created?.session?.id ?? created?.id)
        await core.sessions.assign(sessionId, 'background', { by: SPEAKER })
        const agent = await resolveAgent(sessionId)
        if (config.provider !== '') agent.model?.select?.({ provider: config.provider, model: config.model })
        // 起名可有可无：没有会话标题服务时照样用。
        try {
            await controller.rename?.({ sessionId, title: config.sessionTitle })
        } catch (error) {
            reportOnce('reflection/rename-failed', sessionId, { sessionId, text: `后台思考会话没能起名（${describeError(error)}），照样用` })
        }
        return sessionId
    }

    /* ------------------------------------------------------------------ 醒 */

    const contributors = new Map()
    function contribute(name, lines) {
        if (typeof name !== 'string' || name === '' || typeof lines !== 'function') throw new TypeError('contribute 要名字和交几行的函数')
        const entry = { name, lines }
        contributors.set(name, entry)
        return () => {
            if (contributors.get(name) === entry) contributors.delete(name)
        }
    }

    /** 各插件交来的几行；读不出的那一项标出来。 */
    async function contributed() {
        const collected = []
        for (const { name, lines } of contributors.values()) {
            try {
                collected.push({ name, lines: (await lines(ctx)).map(String) })
            } catch {
                collected.push({ name, lines: null })
            }
        }
        return collected
    }

    async function template() {
        const read = await core.content.read(config.templateFile).catch(() => null)
        if (read !== null && read.text.trim() !== '') return read.text.trim()
        reportOnce('reflection/template-missing', config.templateFile, { text: `后台思考的模板 ${config.templateFile} 不在用户内容目录里，用的是框架自带的起步模板` })
        return STARTER_TEMPLATE
    }

    function canStart() {
        if (closed || core.drain.active) return false
        const spoke = core.provenance.lastUserSpoke()
        if (now() - started < minutes(config.quietMinutes) || spoke.status !== 'ready'
            || (spoke.last !== null && now() - spoke.last.at < minutes(config.quietMinutes))) return false
        const front = new Set(core.exits.foreground())
        const hub = core.sessions.hub()
        if (hub !== null) front.add(hub)
        return [...front].every(sessionId => ctx.agents.get(SessionId(sessionId))?.status !== 'running')
    }

    async function start() {
        if (!canStart()) return
        const sessionId = await ensureBackground()
        const current = state()
        const contributions = []
        // 没有别的插件接手的异常由核心留着，按类别计数交进来；装了 Watchdog 这类消费方、它接手的类别就不在这里。
        const unhandled = core.unhandledReports(current.last?.at ?? 0)
        if (unhandled.length > 0) {
            contributions.push({
                name: '上次后台思考以后、没有别的插件接手的异常（按类别）',
                lines: unhandled.map(item => `${item.kind} × ${item.count}，最近一条：${item.lastText.slice(0, UNHANDLED_TEXT_CHARS)}`),
            })
        }
        contributions.push(...await contributed())
        const pending = pendingMessages().map(([, message]) => message.text)
        // 每次醒来开一段新对话：上次被打断、或上次出错没做完的，留在原对话接着做（只有原对话知道做到哪）；
        // 连着两次出错就换（可能是这段对话本身坏了）。
        const continued = continuesLast(current.last, current.history ?? [])
        const facts = factsText({ now: now(), last: current.last, continued, history: current.history ?? [], contact: contactSettings(), pendingContacts: pending.length, pendingTexts: pending, range, contributions, timezone: core.timezone })
        const text = `${facts}\n\n${await template()}`
        if (current.last !== null && !continued) {
            try {
                await freshConversation(sessionId, FRESH_BACKGROUND_TEXT, dshHomePath('galatea', 'background-session.md'))
            } catch (error) {
                core.report('reflection/fresh-failed', { sessionId, text: `后台思考这次没能开新对话（${describeError(error)}），照旧投进原来的对话`, data: { subject: sessionId } })
            }
        }
        if (!canStart()) return
        const messageId = `reflection-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        await saveState({ ...current, running: { messageId, startedAt: now(), yielding: false, declared: null } })
        if (!canStart()) {
            await saveState(current)
            return
        }
        const result = await core.deliver(sessionId, {
            key: messageId, id: messageId, text,
            source: { kind: REFLECTION_SOURCE, intent: 'prompt', key: messageId },
            speaker: SPEAKER,
            reply: { to: 'none' },
        })
        if (result.status === 'unavailable') {
            await saveState({ ...current, running: null, nextAt: now() + minutes(config.minMinutes) })
            core.report('reflection/deliver-failed', { sessionId, text: `后台思考没能开始：${result.reason}` })
        }
    }

    /** 这一轮的结果；还没法判的时候什么也不做。 */
    async function collect(sessionId) {
        const current = state()
        const running = current.running
        if (running === null) return
        const agent = ctx.agents.get(SessionId(sessionId))
        // 只在空闲时判：领走到写进日志之间隔着好几个 await，在跑时判会把刚开始的一轮当成没跑。
        if (agent?.status === 'running') return
        const events = await readEvents(sessionId)
        const result = turnOutcome(events, running.messageId)
        const at = now()
        const finish = (minutesLater, outcome, summary) => saveState({ nextAt: at + minutes(minutesLater), running: null, last: { at: running.startedAt, outcome, summary } })
        if (!result.found || !result.ended) {
            const waiting = agent?.inbox?.nextTurn?.some(message => String(message.id) === running.messageId)
                || agent?.inbox?.nextStep?.some(message => String(message.id) === running.messageId)
            // 部署前排空时这一条可能被核心存着（检查过排空、交出去之前刚好开始）：排空结束才会补交，先不判中断。
            if (!result.found && !waiting && agent !== undefined && !core.drain.active) return finish(0, 'interrupted', '')
            if (at - running.startedAt > minutes(config.lostAfterMinutes)) {
                core.report('reflection/lost', { sessionId, text: `后台思考 ${running.messageId} 过了 ${config.lostAfterMinutes} 分钟还没有结果，当作丢失，重新安排` })
                return saveState({ nextAt: at, running: null, last: { at: running.startedAt, outcome: 'lost', summary: '' } })
            }
            return
        }
        if (running.yielding) return finish(0, 'yielded', '')
        if (result.outcome === 'completed') {
            if (running.declared !== null) return finish(clampMinutes(running.declared.nextMinutes, range), 'completed', running.declared.summary)
            reportOnce('reflection/no-done', running.messageId, { sessionId, text: `后台思考 ${running.messageId} 结束时没有调 assistant_reflection_done，按默认间隔` })
            let reply = await core.replyOf(sessionId, result.turn, events)
            if (reply.kind === 'open') {
                core.report('core/internal', { sessionId, text: `后台思考 ${running.messageId} 已结束，但核心回复仍是 open` })
                reply = { kind: 'unavailable', cause: 'unexpected-open' }
            }
            if (reply.kind === 'reply') return finish(config.defaultMinutes, 'completed', Array.from(reply.text).slice(0, 300).join(''))
            const note = reply.kind === 'withheld'
                ? '这一轮的回复没有通过检查'
                : reply.kind === 'unavailable'
                    ? '这一轮的回复取不到（记录不全）'
                    : '这一轮只写了标记，没有小结'
            reportOnce('reflection/no-summary', running.messageId, { sessionId, text: note })
            return finish(config.defaultMinutes, 'completed', '')
        }
        return finish(config.minMinutes, result.outcome, '')
    }

    /* ------------------------------------------------------------------ 自己的时间 */

    async function ensureOwnTime() {
        const existing = ownSessionId()
        if (existing !== null) return existing
        const hub = core.sessions.hub()
        const controller = ctx.get('sessionController')
        if (hub === null || controller === undefined) throw new Error('需要中枢会话和 sessionController 才能创建自己的时间会话')
        const hubAgent = ctx.agents.get(SessionId(hub))
        const cwd = hubAgent?.session?.header?.cwd
        const created = await controller.create({ ...cwd === undefined ? {} : { cwd } })
        const sessionId = String(created?.sessionId ?? created?.session?.id ?? created?.id)
        await core.sessions.assign(sessionId, 'own-time', { by: SPEAKER })
        const hubCurrent = hubAgent?.model?.current?.()
        const selection = ownTime.provider !== ''
            ? { provider: ownTime.provider, model: ownTime.model }
            : hubCurrent ? { provider: hubCurrent.provider, model: hubCurrent.model } : null
        if (selection) {
            const reasoningEffort = typeof core.effort?.pick === 'function'
                ? await core.effort.pick(sessionId, selection).catch(() => undefined)
                : undefined
            ;(await resolveAgent(sessionId)).model?.select?.({
                ...selection,
                ...reasoningEffort === undefined ? {} : { reasoningEffort },
            })
        }
        try {
            await controller.rename?.({ sessionId, title: ownTime.sessionTitle })
        } catch (error) {
            reportOnce('reflection/own-time-rename-failed', sessionId, { sessionId, text: `自己的时间会话没能起名（${describeError(error)}），照样用` })
        }
        return sessionId
    }

    async function ownTimeTemplate() {
        const read = await core.content.read(ownTime.templateFile).catch(() => null)
        if (read !== null && read.text.trim() !== '') return read.text.trim()
        reportOnce('reflection/own-time-template-missing', ownTime.templateFile, { text: `自己的时间模板 ${ownTime.templateFile} 不在用户内容目录里，用的是框架自带的起步模板` })
        return '这是你可以自由安排的一段时间。可以接着做自己的事，或留下一点记录。'
    }

    /** 上一次本会话主动给他发私聊之后，他在主会话里紧接着回复的原话（最多摘前 2 条）。 */
    async function hubRepliesAfterLastSend(hub, lastSendAt) {
        if (hub === null || lastSendAt === null) return null
        const events = await readEvents(hub)
        const replies = []
        for (const event of events) {
            if (event?.type !== 'user/message' || !(event.time > lastSendAt)) continue
            const data = event.data
            if (data?.source?.intent === 'context') continue
            if (core.provenance.resolve?.(data)?.speaker?.kind !== 'user') continue
            const blocks = typeof core.provenance.original === 'function' ? core.provenance.original(data) : (Array.isArray(data?.content) ? data.content : [])
            const text = blocks.filter(block => block?.type === 'text').map(block => block.text).join(' ').replace(/\s+/g, ' ').trim()
            const excerpt = text === '' ? '（发了图片或附件）' : Array.from(text).slice(0, 100).join('')
            replies.push(excerpt)
        }
        return { items: replies.slice(0, 2), more: Math.max(0, replies.length - 2) }
    }

    async function startOwnTime() {
        const sessionId = await ensureOwnTime()
        const current = ownState()
        const hub = core.sessions.hub()
        const hubUser = hub === null ? null : (await core.provenance.latestFromUser(hub)).own?.time ?? null
        const hubRunning = hub !== null && ctx.agents.get(SessionId(hub))?.status === 'running'
        const sortedSends = [...(current.proactiveSends ?? [])].filter(Number.isFinite).sort((a, b) => a - b)
        const lastSendAt = sortedSends.length > 0 ? sortedSends.at(-1) : null
        const repliesAfterLastSend = await hubRepliesAfterLastSend(hub, lastSendAt)
        const continued = continuesLast(current.last, current.history ?? [])
        const at = now()
        const facts = ownTimeFactsText({
            now: at, last: current.last, continued, history: current.history, hubUser, hubRunning,
            todaySends: todaySends(current, at), lastSendAt, repliesAfterLastSend, range: ownRange, timezone: core.timezone,
        })
        const text = `${facts}\n\n${await ownTimeTemplate()}`
        if (current.last !== null && !continued) {
            try {
                await freshConversation(sessionId, FRESH_OWN_TIME_TEXT, dshHomePath('galatea', 'own-time-session.md'))
            } catch (error) {
                core.report('reflection/own-time-fresh-failed', { sessionId, text: `自己的时间没能开新对话（${describeError(error)}），照旧投进原来的对话`, data: { subject: sessionId } })
            }
        }
        if (core.drain.active) return { started: false, reason: 'DRAINING' }
        const messageId = `own-time-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        await saveOwnState({ ...ownState(), running: { messageId, startedAt: now(), yielding: false, declared: null } })
        const result = await core.deliver(sessionId, {
            key: messageId, id: messageId, text,
            source: { kind: OWN_TIME_SOURCE, intent: 'prompt', key: messageId },
            speaker: SPEAKER,
            reply: { to: 'none' },
        })
        if (result.status === 'unavailable') {
            await saveOwnState({ ...ownState(), running: null, nextAt: now() + minutes(ownTime.minMinutes) })
            core.report('reflection/own-time-deliver-failed', { sessionId, text: `自己的时间没能开始：${result.reason}` })
            return { started: false, reason: result.reason }
        }
        return { started: true, sessionId, messageId }
    }

    async function collectOwnTime(sessionId) {
        const current = ownState()
        const running = current.running
        if (running === null) return
        const agent = ctx.agents.get(SessionId(sessionId))
        if (agent?.status === 'running') return
        const events = await readEvents(sessionId)
        const result = turnOutcome(events, running.messageId)
        const at = now()
        const finish = (delay, outcome, summary = '') => saveOwnState({
            ...current, nextAt: at + minutes(delay), running: null, last: { at, outcome, summary },
        })
        if (!result.found || !result.ended) {
            const waiting = agent?.inbox?.nextTurn?.some(message => String(message.id) === running.messageId)
                || agent?.inbox?.nextStep?.some(message => String(message.id) === running.messageId)
            if (!result.found && !waiting && agent !== undefined && !core.drain.active) return finish(0, 'interrupted')
            if (at - running.startedAt > minutes(ownTime.lostAfterMinutes)) {
                core.report('reflection/own-time-lost', { sessionId, text: `自己的时间 ${running.messageId} 过了 ${ownTime.lostAfterMinutes} 分钟还没有结果，当作丢失，重新安排` })
                return finish(0, 'lost')
            }
            return
        }
        if (result.outcome !== 'completed') return finish(ownTime.minMinutes, result.outcome)
        if (running.declared !== null) return finish(clampMinutes(running.declared.nextMinutes, ownRange), 'completed', running.declared.summary)
        reportOnce('reflection/own-time-no-done', running.messageId, { sessionId, text: '自己的时间结束时没有调 assistant_own_time_done，按默认间隔' })
        const reply = await core.replyOf(sessionId, result.turn, events)
        const summary = reply.kind === 'reply' ? Array.from(reply.text).slice(0, 300).join('') : ''
        return finish(ownTime.defaultMinutes, 'completed', summary)
    }

    async function tickOwnTime() {
        if (closed) return
        const current = ownState()
        const sessionId = ownSessionId()
        if (current.running !== null) {
            if (sessionId !== null) await collectOwnTime(sessionId)
            return
        }
        if (now() < current.nextAt || core.drain.active) return
        const quota = sessionId === null ? 'unknown' : await core.quota.state(sessionId)
        if (quota !== 'limited') await startOwnTime()
    }

    /* ------------------------------------------------------------------ 交接整理 */

    /** 正在跑的一次：`{ target, messageId, declared, resolve }`。 */
    let tidyRun = null
    let tidyActive = null
    let tidyChecked = false
    ctx.effect(() => () => tidyActive?.stop('自省模块已卸载'), 'mind-framework-reflection: release tidy')

    /** 交接整理的会话：角色是 tidy 的那一个；没有时在中枢的工作目录建一个。 */
    async function ensureTidy() {
        const existing = core.sessions.withRole('tidy')[0]
        if (existing !== undefined) return String(existing)
        const controller = ctx.get('sessionController')
        const hub = core.sessions.hub()
        if (controller === undefined || hub === null) throw new Error(hub === null ? '没有中枢会话' : '当前组合没有 sessionController')
        const cwd = ctx.agents.get(SessionId(hub))?.session?.header?.cwd
        const created = await controller.create({ ...cwd === undefined ? {} : { cwd } })
        const sessionId = String(created?.sessionId ?? created?.session?.id ?? created?.id)
        await core.sessions.assign(sessionId, 'tidy', { by: SPEAKER })
        try {
            await controller.rename?.({ sessionId, title: config.tidySessionTitle })
        } catch (error) {
            reportOnce('reflection/rename-failed', sessionId, { sessionId, text: `交接整理会话没能起名（${describeError(error)}），照样用` })
        }
        return sessionId
    }

    /**
     * 这个会话开一段新对话：交的文档只说这个会话做什么，任务本身在随后的那条消息里。交接整理和后台思考都走这条路。
     * 没装上下文模块时什么也不做（照旧在原对话里）。
     */
    async function freshConversation(sessionId, text = '这个会话专门做交接整理：每次交接开一段新对话，任务在下一条消息里。\n', document = deps.tidyDocument ?? dshHomePath('galatea', 'tidy-session.md')) {
        const context = ctx.get('context')
        if (typeof context?.handoff !== 'function') return
        await mkdir(dirname(document), { recursive: true })
        await writeFile(document, text)
        const result = await context.handoff(sessionId, document, { resume: false })
        if (result?.scheduled !== true) throw new Error(`开不了新对话：${result?.reason ?? '没说原因'}`)
    }

    async function tidyBrief(sessionId, document) {
        const excerpt = ctx.get('experience')?.digest?.(sessionId, { maxChars: config.tidyDigestChars, now: now() })
        const read = await core.content.read(config.tidyTemplateFile).catch(() => null)
        if (read === null) reportOnce('reflection/template-missing', config.tidyTemplateFile, { text: `交接整理的模板 ${config.tidyTemplateFile} 不存在，用框架自带的起步模板` })
        const lines = (await contributed()).filter(({ lines }) => lines === null || lines.length > 0)
            .map(({ name, lines }) => `${name}：\n${lines === null ? '- 读取失败' : lines.map(line => `- ${line}`).join('\n')}`)
        return [
            '【交接整理】',
            `要交接的会话：${sessionId}`,
            `交接文档：${document}`,
            `时间上限：${config.tidyMaxMinutes} 分钟，到点取消，已写的留着。`,
            ...lines,
            excerpt === undefined
                ? '经历摘录：没有装经历库，只能看交接文档。'
                : `经历摘录（${excerpt.entries} 条${excerpt.omitted > 0 ? `，更早的 ${excerpt.omitted} 条超过上限没放，最早一条是 ${excerpt.oldestRef}` : ''}）：\n${excerpt.text}`,
            read?.text ?? TIDY_TEMPLATE,
        ].join('\n\n')
    }

    /** 这一轮跑完了就交回结果。 */
    async function settleTidy(run) {
        if (run !== tidyRun) return
        const events = await readEvents(run.target)
        if (run !== tidyRun) return
        const result = turnOutcome(events, run.messageId)
        if (!result.found || !result.ended) return
        if (result.outcome !== 'completed') return run.resolve({ failure: `这一轮以 ${result.outcome} 结束` })
        if (run.declared !== null) return run.resolve(run.declared)
        let reply = await core.replyOf(run.target, result.turn, events)
        if (run !== tidyRun) return
        if (reply.kind === 'open') {
            core.report('core/internal', { sessionId: run.target, text: `交接整理 ${run.messageId} 已结束，但核心回复仍是 open` })
            reply = { kind: 'unavailable', cause: 'unexpected-open' }
        }
        if (reply.kind === 'reply') return run.resolve({ summary: Array.from(reply.text).slice(0, 300).join(''), gaps: '' })
        const reason = reply.kind === 'withheld'
            ? '回复没有通过检查'
            : reply.kind === 'unavailable'
                ? '回复记录不全'
                : '只写了标记，没有整理结果'
        run.resolve({ failure: reason })
    }

    /** 这个会话交接时要不要跑整理。 */
    const tidyApplies = sessionId => config.tidyMaxMinutes > 0 && config.tidyRoles.includes(core.sessions.roleOf(String(sessionId)))

    /**
     * 交接之前跑一次整理。不抛错，也不挡交接。
     * @param options.document - 交接文档的绝对路径。
     * @returns `{ status: 'skipped' }`（这个角色不跑）；`{ status: 'done', summary, gaps, seconds, tokens }`；`{ status: 'failed', reason, seconds }`。
     */
    async function tidy(sessionId, { document, onResult } = {}) {
        const id = String(sessionId)
        if (!tidyApplies(id)) return { status: 'skipped' }
        const startedAt = Date.now()
        const seconds = () => Math.round((Date.now() - startedAt) / 1000)
        const fail = reason => {
            core.report('reflection/tidy-failed', { sessionId: id, text: `交接整理没做完（${reason}），交接照常；已写的留着`, data: { subject: id } })
            return { status: 'failed', reason, seconds: seconds() }
        }
        if (tidyActive !== null) {
            const result = fail('上一轮整理还没退出')
            Promise.resolve().then(() => onResult?.(result)).catch(() => {})
            return result
        }
        let live = true
        const delivery = new AbortController()
        let run
        let agent
        let attached = false
        let release
        const stopped = new Promise(resolve => { release = resolve })
        const stop = reason => {
            if (!live) return
            live = false
            delivery.abort()
            release({ failure: reason })
            run?.resolve({ failure: reason })
            if (agent !== undefined) {
                void Promise.resolve().then(() => {
                    if (ctx.agents.get(agent.id) === agent) return agent.cancel({ kind: 'user' })
                }).catch(() => {})
            }
        }
        tidyActive = { stop }
        const setTimer = deps.setTimer ?? setTimeout
        const clearTimer = deps.clearTimer ?? clearTimeout
        // 唯一总预算：在初始化前建立，投递、整轮、usage 和结果附加共用它。
        const timer = setTimer(() => stop(`超过 ${config.tidyMaxMinutes} 分钟`), deps.tidyLimitMs ?? minutes(config.tidyMaxMinutes))
        timer?.unref?.()
        const work = (async () => {
            const target = await ensureTidy()
            if (!live) return stopped
            agent = await resolveAgent(target)
            const quota = await core.quota.state(target)
            if (!live) return stopped
            if (quota === 'limited') throw new Error('额度用完了')
            if (config.tidyProvider !== '') {
                agent.model?.select?.({ provider: config.tidyProvider, model: config.tidyModel })
            }
            // 新建原生整理会话没有先前请求可供压缩，已是新对话。外部执行方仍可用文档开场。
            const pristineNative = agent.session.requestHeader() === undefined && (await core.executors.executorOf(target))?.id === 'native'
            if (!live) return stopped
            if (!pristineNative) await freshConversation(target)
            const text = await tidyBrief(id, document)
            if (!live) return stopped
            const messageId = `tidy-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
            const finished = new Promise(resolve => { run = tidyRun = { target, messageId, declared: null, resolve } })
            const delivered = await core.deliver(target, {
                key: messageId, id: messageId, text,
                source: { kind: TIDY_SOURCE, intent: 'prompt', key: messageId },
                speaker: SPEAKER, reply: { to: 'none' }, drain: 'pass',
            }, { expectedAgent: agent, signal: delivery.signal })
            // stop 已禁止尚未入箱的投递，并取消了一次实际运行；迟到的 flush 不再取消。
            if (!live) return stopped
            if (delivered.status === 'unavailable') throw new Error(delivered.reason)
            const outcome = await finished
            if (!live) return stopped
            await agent.whenIdle()
            if (!live) return stopped
            if (outcome.failure !== undefined) throw new Error(outcome.failure)
            const usage = await Promise.resolve(ctx.get('context')?.usage?.(target)).catch(() => null)
            if (!live) return stopped
            const result = { status: 'done', summary: outcome.summary, gaps: outcome.gaps, seconds: seconds(), tokens: usage?.tokens ?? null }
            attached = true
            await onResult?.(result)
            return result
        })().catch(error => ({ failure: describeError(error) }))
        try {
            const outcome = await Promise.race([work, stopped])
            if (outcome.failure === undefined) return outcome
            stop(outcome.failure)
            const result = fail(outcome.failure)
            // 失败提醒尽力附加；挂住或迟到不能阻塞失败结算，也不重复附已经开始的结果。
            if (!attached) void Promise.resolve().then(() => onResult?.(result)).catch(() => {})
            return result
        } finally {
            live = false
            clearTimer(timer)
            tidyRun = null
            tidyActive = null
        }
    }

    /** 上次启动时跑到一半的整理（重启打断的）：启动后报一次。 */
    async function reportInterruptedTidy() {
        if (tidyChecked) return
        tidyChecked = true
        const target = core.sessions.withRole('tidy')[0]
        if (target === undefined || ctx.agents.get(SessionId(target))?.status === 'running') return
        const events = await readEvents(String(target))
        const last = events.filter(event => event?.type === 'user/message' && event.data?.source?.kind === TIDY_SOURCE).at(-1)
        if (last === undefined) return
        const result = turnOutcome(events, String(last.data.id))
        if (result.found && !result.ended) core.report('reflection/tidy-failed', { sessionId: String(target), text: '上次的交接整理被重启打断了，没做完；交接照常', data: { subject: String(target) } })
    }

    async function tick() {
        await reportInterruptedTidy()
        if (closed) return
        const sessionId = backgroundSessionId()
        const current = state()
        if (current.running !== null) {
            if (sessionId !== null && sessionId !== undefined) await collect(sessionId)
            await relayContacts()
            return
        }
        // 部署前排空时不开始：nextAt 不动，排空结束后下一次检查自然醒（见 core/drain.js）。
        if (now() >= current.nextAt && !core.drain.active) {
            const target = sessionId ?? null
            const quota = target === null ? 'unknown' : await core.quota.state(target)
            const overdue = now() >= current.nextAt + minutes(config.overdueMinutes)
            if (quota !== 'limited' && (overdue || canStart())) {
                try {
                    await start()
                } catch (error) {
                    reportOnce('reflection/start-failed', String(error?.message ?? error), { text: `后台思考没能开始：${describeError(error)}` })
                }
            }
        }
        await relayContacts()
    }

    async function requestSoon({ reason = '', by } = {}) {
        return serial(async () => {
            const current = state()
            if (current.running !== null) return { status: 'running' }
            if (current.nextAt <= now()) return { status: 'due' }
            await saveState({ ...current, nextAt: now() })
            ctx.logger?.info?.(`mind-framework: 后台思考提前（${reason || '没写原因'}，${by?.plugin ?? by?.kind ?? '?'}）`)
            return { status: 'scheduled' }
        })
    }

    async function yieldNow() {
        const current = state()
        if (current.running === null || current.running.yielding) return
        await saveState({ ...current, running: { ...current.running, yielding: true } })
        const sessionId = backgroundSessionId()
        const agent = sessionId ? ctx.agents.get(SessionId(sessionId)) : undefined
        if (agent === undefined) return
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        // 如果还在首步准入，取消返回时本批已回箱；只撤后台思考自己的提示。
        agent.inbox.remove(current.running.messageId)
    }

    ctx.on('session/event', (session, event) => {
        if (closed) return
        const sessionId = String(session?.id ?? '')
        if (sessionId === tidyRun?.target) {
            const run = tidyRun
            if (event?.type === 'turn/end') setTimeout(() => settleTidy(run).catch(() => {}), 200).unref?.()
            return
        }
        if (sessionId === backgroundSessionId()) {
            if (event?.type === 'turn/end') setTimeout(() => serial(() => collect(sessionId)).catch(() => {}), 200).unref?.()
            return
        }
        if (ownTime.enabled && event?.type === 'turn/end' && sessionId === ownSessionId() && ownState().running !== null) {
            setTimeout(() => serialOwn(() => collectOwnTime(sessionId)).catch(() => {}), 200).unref?.()
        }
    }, { global: true })

    ctx.effect(() => core.provenance.onUserSpoke(({ at }) => {
        if (now() - at <= minutes(config.quietMinutes)) return serial(yieldNow).catch(() => {})
    }), 'mind-framework-reflection: user spoke')

    const tickBoth = () => {
        const background = serial(tick)
        if (!ownTime.enabled) return background
        const own = serialOwn(tickOwnTime).catch(error => reportOnce('reflection/own-time-tick-failed', String(error?.message ?? error), { text: `自己的时间检查出错（${describeError(error)}）` }))
        return Promise.all([background, own]).then(() => undefined)
    }
    const timer = setInterval(() => {
        tickBoth().catch(error => reportOnce('reflection/tick-failed', String(error?.message ?? error), { text: `后台思考的检查出错（${describeError(error)}）` }))
    }, config.tickSeconds * 1000)
    timer.unref?.()
    ctx.effect(() => () => clearInterval(timer), 'mind-framework-reflection: timer')

    ctx.provide('reflection', {
        tidy,
        tidyApplies,
        requestSoon,
        state: () => {
            const { nextAt, running, last, history } = state()
            return { nextAt, ...running === null ? {} : { running: { messageId: running.messageId, startedAt: running.startedAt, yielding: running.yielding } }, ...last === null ? {} : { last }, ...history === undefined ? {} : { history } }
        },
        contribute,
        policy,
        tick: tickBoth,
        recordOwnTimeSend: (at = now()) => serialOwn(() => {
            const current = ownState()
            return saveOwnState({ ...current, proactiveSends: [...(current.proactiveSends ?? []), at] })
        }),
        ownTimeStatus: () => {
            const current = ownState()
            return { enabled: ownTime.enabled, sessionId: ownSessionId(), nextAt: current.nextAt, running: current.running, last: current.last, todaySends: todaySends(current, now()) }
        },
        triggerOwnTime: () => serialOwn(async () => {
            if (!ownTime.enabled) return { started: false, reason: 'DISABLED' }
            const { running } = ownState()
            if (running !== null) return { started: false, reason: 'ALREADY_RUNNING', running }
            if (core.drain.active) return { started: false, reason: 'DRAINING' }
            return startOwnTime()
        }),
    })

    /* ------------------------------------------------------------------ 主动联系 */

    let contactMarks
    ctx.inject(['experience'], (sub) => {
        const source = sub.experience.registerSource({ id: 'reflection-contact', label: '主动联系的留言', category: 'dsh' })
        contactMarks = source
        sub.effect(() => () => {
            source.dispose()
            if (contactMarks === source) contactMarks = undefined
        }, 'mind-framework-reflection: experience source')
    })

    const relayText = message => ['【主动联系】（后台转交，不是用户发言）你想主动告诉用户：', message.text, '', '请用自然的口吻发给用户，可以按当前语境润色，不必提到这是转交。'].join('\n')

    async function relayContacts() {
        for (const [id, message] of messages()) {
            if (message.state !== 'pending') continue
            const result = await core.deliver('hub', { key: `contact-${id}`, text: relayText(message), source: { kind: CONTACT_SOURCE, key: id }, speaker: SPEAKER, link: id })
            if (result.status === 'unavailable') return
            await table('messages').put(id, { ...message, state: 'relayed', settledAt: now() })
        }
    }

    const callerLabel = by => (by?.kind === 'session' ? by.sessionId : by?.kind === 'external' ? `external:${by.name}` : String(by?.plugin ?? 'unknown'))

    async function leave({ text, reason = '', by } = {}) {
        const body = String(text ?? '').trim()
        if (body === '') throw new Error('text 不能为空')
        const id = `c${now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
        const record = { text: body, reason: String(reason).trim(), by: callerLabel(by), state: 'pending', createdAt: now(), settledAt: null }
        await table('messages').put(id, record)
        if (contactMarks !== undefined && by?.kind === 'session') {
            try {
                contactMarks.append([{ id: `contact:${id}`, thread: by.sessionId, at: record.createdAt, tie: 0, role: 'out', kind: '留言给用户', party: '用户', link: id, text: body }])
            } catch (error) {
                core.report('reflection/contact-archive-failed', { text: `留言 ${id} 没进经历库（${describeError(error)}）` })
            }
        }
        await serial(relayContacts)
        return { id, state: table('messages').get(id).state }
    }

    const pending = () => pendingMessages().map(([id, message]) => ({ id, text: message.text, at: message.createdAt, by: message.by }))

    async function told(ids, { by } = {}) {
        const known = []
        const unknown = []
        for (const id of (ids ?? []).map(String)) {
            const message = table('messages').get(id)
            if (message === undefined) {
                unknown.push(id)
                continue
            }
            await table('messages').put(id, { ...message, state: 'told', settledAt: now() })
            known.push(id)
        }
        if (unknown.length > 0) core.report('reflection/told-unknown', { text: `标记已告知时有不存在的留言编号：${unknown.join('、')}（${callerLabel(by)}）` })
        return { told: known, ...unknown.length > 0 ? { unknown } : {} }
    }

    const compact = text => String(text ?? '').replace(/\s+/g, '')
    async function change({ enabled }, { by } = {}) {
        const current = contactSettings()
        if (enabled === true && !current.enabled) {
            if (by?.kind !== 'session') throw new Error('主动联系只能由用户本人在会话里开启')
            const { own } = await core.provenance.latestFromUser(by.sessionId)
            if (own === null || !compact(own.text).includes(compact(config.contactPhrase))) {
                throw new Error(`主动联系只能由用户本人开启：需要用户本人在这个会话里说"${config.contactPhrase}"`)
            }
        }
        const next = { enabled: typeof enabled === 'boolean' ? enabled : current.enabled, updatedAt: now() }
        await table('contact').put('settings', next)
        return { enabled: next.enabled }
    }

    ctx.provide('contact', { leave, pending, told, settings: () => ({ enabled: contactSettings().enabled }), change })

    /* ------------------------------------------------------------------ 段与工具 */

    core.segment({
        name: CONTACT_SEGMENT,
        order: 9450,
        audience: 'opening',
        nativeTarget: 'context',
        text: ({ sessionId }) => {
            if (sessionId !== core.sessions.hub()) return ''
            const list = pending()
            if (list.length === 0) return ''
            return ['你在后台留下、还没告诉用户的话（找合适的时机自然地说，说完用 assistant_contact_told 标记）：', ...list.map(item => `- ${item.id}：${item.text}`)].join('\n')
        },
        // 全告知了、整段清空是中枢自己标的，不用提。
        onRemove: 'silent',
        // 只报新增的几条：标记已告知以后又有新留言，整段比对会把新留言一起吞掉。
        onChange: (previous, next) => {
            const ids = text => new Set([...String(text ?? '').matchAll(/^- (c[0-9a-z]+)：/gm)].map(match => match[1]))
            const before = ids(previous)
            const added = String(next ?? '').split('\n').filter(line => /^- c[0-9a-z]+：/.test(line) && !before.has(/^- (c[0-9a-z]+)：/.exec(line)[1]))
            return added.length === 0 ? '' : ['（DSH 提示，不是用户发言）新的待告知留言：', ...added].join('\n')
        },
    })

    ctx.effect(() => core.declareSource(REFLECTION_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'mind-framework-reflection: reflection source')
    ctx.effect(() => core.declareSource(OWN_TIME_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'mind-framework-reflection: own-time source')
    ctx.effect(() => core.declareSource(TIDY_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'mind-framework-reflection: tidy source')
    ctx.effect(() => core.declareSource(CONTACT_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'mind-framework-reflection: contact source')

    const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
    const tool = ({ execute, ...definition }, meta) => core.tool(defineTool({
        ...definition,
        output,
        execute: async (args, exec) => JSON.stringify(await execute(args ?? {}, core.caller(exec)), null, 1),
    }), meta)
    const role = (...roles) => who => who?.kind === 'session' && roles.includes(who.role)

    tool({
        name: 'assistant_reflection_done',
        description: 'Finish this background-thinking turn: say in one or two sentences what you did, and in how many minutes the next one should come. Counts only if the turn completes normally.',
        parameters: {
            summary: { type: 'string', required: true, description: 'What this turn did.' },
            nextMinutes: { type: 'integer', required: true, description: `Minutes until the next background thinking, ${config.minMinutes}-${config.maxMinutes}.` },
        },
        execute: async (args, who) => serial(async () => {
            const current = state()
            if (current.running === null) return { recorded: false, reason: '现在没有进行中的后台思考' }
            const nextMinutes = clampMinutes(Number(args.nextMinutes), range)
            await saveState({ ...current, running: { ...current.running, declared: { nextMinutes, summary: String(args.summary ?? '').trim() } } })
            return { recorded: true, nextMinutes, note: '这一轮正常结束时作数' }
        }),
    }, { effect: 'write', allow: role('background') })
    tool({
        name: 'assistant_own_time_done',
        description: 'Finish this own-time turn: say in one or two sentences what you did and set when to return. Counts only if the turn completes normally.',
        parameters: {
            summary: { type: 'string', required: true, description: 'What this turn did.' },
            nextMinutes: { type: 'number', required: true, description: `Minutes until the next own-time turn, ${ownRange.min}-${ownRange.max}.` },
        },
        execute: args => serialOwn(async () => {
            const current = ownState()
            if (current.running === null) return { recorded: false, reason: '现在没有进行中的自己的时间' }
            const nextMinutes = clampMinutes(args.nextMinutes, ownRange)
            await saveOwnState({ ...current, running: { ...current.running, declared: { nextMinutes, summary: args.summary.trim() } } })
            return { recorded: true, nextMinutes, note: '这一轮正常结束时作数' }
        }),
    }, { effect: 'write', allow: role('own-time') })
    tool({
        name: 'assistant_tidy_done',
        description: 'Finish this handoff tidy: say in one or two sentences what you changed, and what the handoff document gained or the hub should know.',
        parameters: {
            summary: { type: 'string', required: true, description: 'What changed.' },
            gaps: { type: 'string', description: 'What was added to the handoff document, or what the hub should know.' },
        },
        execute: async (args) => {
            if (tidyRun === null) return { recorded: false, reason: '现在没有在跑的交接整理' }
            tidyRun.declared = { summary: String(args.summary ?? ''), gaps: String(args.gaps ?? '') }
            return { recorded: true }
        },
    }, { effect: 'write', allow: role('tidy') })
    tool({
        name: 'assistant_contact_user',
        description: 'Leave a message you want to tell the user on your own initiative (a finding, a decision the user needs to make, a thought of your own). It is handed to the hub session, which tells the user.',
        parameters: {
            text: { type: 'string', required: true, description: 'What to tell the user.' },
            reason: { type: 'string', description: 'Why it is worth telling now.' },
        },
        execute: (args, who) => leave({ text: args.text, reason: args.reason, by: who }),
    }, { effect: 'write', allow: role('hub', 'background') })
    tool({
        name: 'assistant_contact_settings',
        description: `Read or change proactive contact. Turning it on requires the user to have personally said "${config.contactPhrase}" in this session; turning it off is always allowed. Call with no arguments to read.`,
        parameters: { enabled: { type: 'boolean', description: 'true to enable, false to disable.' } },
        execute: (args, who) => (args.enabled === undefined ? { enabled: contactSettings().enabled } : change({ enabled: args.enabled }, { by: who })),
    }, { effect: 'write', allow: role('hub') })
    tool({
        name: 'assistant_contact_told',
        description: 'Mark kept messages as told after you have passed them on to the user in conversation.',
        parameters: { ids: { type: 'array', items: { type: 'string' }, required: true, description: 'Message ids from the pending list.' } },
        execute: (args, who) => told(args.ids, { by: who }),
    }, { effect: 'write', allow: role('hub') })
}
