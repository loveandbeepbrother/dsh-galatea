/**
 * 上下文模块：交接、换新对话、主动压缩、用量提醒、兜底压缩线。提供服务 `context`。
 *
 * 不碰具体执行方：只用核心认出的这个会话的执行方，和它的能力（能力的值就是实现，`core.executors`），以及核心的 `attach`、`tool`。
 * - 交接：文档要存在且非空；执行方的 `newConversation` 再看它自己的条件（后台任务没跑完等），通过就等会话空下来换新对话。
 *   新对话的开头是核心的开头段，第一轮输入的最前面是交接文档（由执行方摆）。
 * - 主动压缩：执行方的 `compact`；没有的执行方，压缩工具不交给它的会话。
 * - 用量提醒：每一轮结束时问执行方的 `usage`（`{ tokens, window, epoch }`），过 `remindFrom` 提醒一次，之后每涨 `remindStep` 再提醒；
 *   `remindFromRoles` 按会话角色改这条线（比如中枢要连贯、提醒得早一些）；
 *   `epoch` 变了（执行方换了新对话或压缩过）就重计，不按用量的涨落去猜。提醒经核心的 `attach` 交给会话，原生会话也一样。
 * - 两条线由本模块向 `core.settings` 登记，会话覆盖项目、角色和默认；提醒线轮末现取，`remindStep` 不变。
 * - 兜底压缩：会话→项目→角色 `fallbackCompactAtRoles`→默认；加载、usage、设置/角色变更时刷新，首步缺缓存时异步补设。成功才记已设，能力查询只读。
 * - 闲置交接（`idle.js`）：各包声明参与的会话闲到缓存快过期（`idleHandoffMinutes`）、上下文够大（`idleHandoffMinTokens`）时，
 *   投一条程序提示请它落档、交接；服务 `context.idleHandoff.declare` 收声明。
 * - **交接标记**：本模块是经历库的一个推送式来源（`context-handoff`）。执行方真换过新对话以后经 `onSwitched`
 *   回来，这里往经历库推一条"交接"标记，编号照旧 `marker:<会话>:handoff:<时刻>`。没装经历库时不推。
 * - **边界**：交接是会话一级的事。DSH 里一个会话一直是同一个会话，换的只是执行方那边的对话；所以执行方换过新对话以后，
 *   这里请压缩引擎在 DSH 记录里也落一个交接边界（交接文档换掉之前的记录，不调模型），DSH 侧的上下文跟着一起换掉。
 *   原生的换新对话本身就是落边界，不再落第二次。执行方自己压缩过上下文时，也经 `land` 请这里落一个边界（服务 `context.land`）。
 *   没装本模块的压缩引擎时边界落不下，报出来。
 * - 原生会话的这几样由本模块的压缩引擎提供（`context/engine.js`，另一个插件入口，经 `core.executors.provideNative`）；没装时原生交接写明做不了。
 *
 * @module @loveandbeepbrother/dsh-galatea/context
 */

import { openStorageDomain, sqliteDomainPath } from '../core/open-storage-domain.js'
import { describeError } from '../executor/errors.js'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { defineTool, parameterSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { statusSection, snapshotSection } from './handoff-status.js'
import { HANDOFF_LEAD } from './engine.js'
import { recentTurnsText } from './recent.js'
import { IDLE_HANDOFF_SOURCE, createIdleHandoff } from './idle.js'
import { scanRefs } from '../core/refs.js'

export const name = 'mind-framework-context'
export const inject = ['core', 'storageDomain', 'sessions']

export const SERVICE = 'context'
/** 用量提醒在附提醒里的键。 */
export const USAGE_REMINDER_KEY = 'context-usage'
/** 换新对话后继续工作的程序提示来源。 */
export const HANDOFF_RESUME_SOURCE = 'context-handoff-resume'
export const COMPACT_RESUME_SOURCE = 'context-compact-resume'

export const Config = Schema.object({
    remindFrom: Schema.natural().default(500_000).description('上下文超过这么多 token 时提醒一次；0 不提醒'),
    remindStep: Schema.natural().default(100_000).description('之后每再涨这么多 token 再提醒一次'),
    remindFromRoles: Schema.dict(Schema.natural()).default({}).description('按会话角色改提醒线，比如 { hub: 300000 }；没写的角色用 remindFrom'),
    recentTurns: Schema.natural().default(5).description('交接换新对话以后带最近几轮原文；0 不带'),
    recentChars: Schema.natural().default(8_000).description('带的原文的上限（字），超了从最旧的截；0 不带'),
    fallbackCompactAt: Schema.natural().default(680_000).description('兜底压缩线（token）：执行方能调的就设到这里，只作兜底'),
    fallbackCompactAtRoles: Schema.dict(Schema.natural()).default({}).description('按会话角色覆盖兜底线，未配置角色继承 fallbackCompactAt；生效仍取决于执行方能力'),
    idleHandoffMinutes: Schema.natural().default(54).description('闲置交接：声明参与的会话最后一轮结束后闲了这么多分钟（提示缓存 1 小时，留点余量）就请它交接；0 不做'),
    idleHandoffMinTokens: Schema.natural().default(200_000).description('闲置交接：最后一次请求的上下文不到这么多 token 的不做；0 不做'),
}).default({})

/** 交接文档引用的现状快照：只存本模块自己的存储域，不写进内容目录。 */
export const contextDomainSpec = defineDomain({
    name: 'mind_framework_context',
    version: 1,
    layout: 'per-record',
    tables: {
        handoff_refs: {
            valueSchema: z.object({
                sessionId: z.string(),
                document: z.string(),
                at: z.number(),
                refs: z.array(z.object({ kind: z.string(), id: z.string(), raw: z.string() }).strict()),
                results: z.array(z.object({}).passthrough()),
                truncated: z.number(),
            }).strict(),
        },
    },
})

/** 存储域的键按会话和时刻；不是路径安全字符的换成 `_`。 */
const keyFor = (sessionId, at) => `${sessionId}_${at}`.replace(/[^A-Za-z0-9_-]/g, '_')

const wan = value => `${Math.round(value / 10_000)} 万`

/** 上下文大了时附在下一轮的提醒。 */
export function usageReminder(tokens, fallback) {
    return `（DSH 提示，不是用户发言）上下文已到约 ${wan(tokens)} token${fallback ? `（自动压缩线 ${wan(fallback)}，只作兜底）` : ''}。`
        + '每次请求都要带着它，越大越慢。手头的事告一段落时，可以写交接文档、调用 `assistant_context_handoff` 换新对话'
        + '（来不及时用 `assistant_context_compact` 压缩，团队/项目会话默认压完续跑，也可显式传 `resume`）；之前先把还没落地的约定、决定写进记忆或便签。什么时候换由你决定。'
}

/** 执行方的压缩不收额外要求时，压缩工具的结果和服务的结果里写的话。 */
export const INSTRUCTIONS_IGNORED = '这个会话的压缩不收额外要求，会按默认压缩，指定要保留的内容没用上'

const HANDOFF_SCHEDULED = '已安排：这一轮结束后换新对话，交接文档随用户下一条消息交给新对话。'

/** 交接整理的结果写给接手的对话的话。 */
export function tidyNote(tidied) {
    const lead = '（DSH 提示，不是用户发言）交接整理'
    if (tidied.status === 'skipped') return `${lead}这次没跑。`
    if (tidied.status === 'failed') return `${lead}没做完（${tidied.reason}），已写的留着，已经报了。`
    const cost = `用时 ${tidied.seconds} 秒${tidied.tokens === null ? '' : `，上下文约 ${tidied.tokens} token`}`
    return `${lead}（${cost}）：${tidied.summary}${tidied.gaps === '' ? '' : `\n要你知道的：${tidied.gaps}`}`
}

const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }

const SPEAKER = Object.freeze({ kind: 'program', plugin: 'mind-framework-context' })

/** 第三参仅用于注入屏障时钟；生产装配使用系统计时器。 */
export async function apply(ctx, config, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    const policy = Object.freeze({ remindFrom: config.remindFrom, remindFromRoles: { ...config.remindFromRoles }, remindStep: config.remindStep, fallbackCompactAt: config.fallbackCompactAt, fallbackCompactAtRoles: { ...config.fallbackCompactAtRoles } })
    const core = ctx.core
    const domain = await openStorageDomain(ctx, contextDomainSpec, sqliteDomainPath(ctx, contextDomainSpec))
    ctx.effect(() => () => domain.close?.(), 'mind-framework-context: handoff refs domain')
    const handoffRefs = () => domain.table('handoff_refs')

    core.refreshAttached('handoff-refs:', async (sessionId, key) => {
        const at = Number(key.slice('handoff-refs:'.length))
        const snapshot = handoffRefs().get(keyFor(String(sessionId), at))
        if (snapshot === undefined) {
            // 交出去的是快照原文，表头写明没能重查；这里再报一声，查得到为什么。
            core.report('context/handoff-refs-missing', { sessionId: String(sessionId), text: `交接现状的快照找不到（${key}），交出去的是交接时的原文，没有重查` })
            return null
        }
        const before = snapshot.refs.slice(0, snapshot.results.length).map((ref, index) => ({ ref, result: snapshot.results[index] }))
        const after = await core.refs.resolveAll(snapshot.refs, { limit: 30 })
        return statusSection({ before, after, handoffAt: snapshot.at, now: Date.now(), timezone: core.timezone, truncated: snapshot.truncated })
    })
    /** 每个会话最后看到的执行方 epoch；独立于提醒开关、阈值和 token 用量。 */
    const epochs = new Map()
    /** 每个会话已经提醒到第几档、上次看到的用量。 */
    const reminded = new Map()
    const validateTokens = value => {
        if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('要是正整数 token 数')
    }
    const roleDefault = (defaultKey, rolesKey) => sessionId => {
        const value = sessionId === null ? undefined : config[rolesKey][core.sessions.roleOf(sessionId)]
        return value === undefined ? { value: config[defaultKey], source: 'default' } : { value, source: 'role' }
    }
    ctx.effect(() => core.settings.declare({
        name: 'context.remindFrom', levels: ['session', 'project'], validate: validateTokens,
        describe: 'positive integer token count; context reminders start at this size',
        fallback: roleDefault('remindFrom', 'remindFromRoles'),
        effect: '下一次轮末检查按新提醒线生效。',
    }), 'mind-framework-context: reminder setting')
    ctx.effect(() => core.settings.declare({
        name: 'context.fallbackCompactAt', levels: ['session', 'project'], validate: validateTokens,
        describe: 'positive integer token count; the executor compacts at this size if nothing else did',
        fallback: roleDefault('fallbackCompactAt', 'fallbackCompactAtRoles'),
        effect: '原生：下一次压力检查；Agent SDK：下一次起 query（已开着的不变）；缺少对应 set/clear 能力时不会落实，零值恢复失败可能留下旧线；CLI 未提供能力时不生效。',
    }), 'mind-framework-context: fallback setting')
    /** 能力由执行方共用，成功记录必须同时认会话、能力对象和值；重装引擎会换对象。 */
    const thresholdsSet = new Map()
    const thresholdSeq = new Map()
    const unavailableReported = new Map()
    const unloaded = new WeakSet()
    let active = true
    const agentIsCurrent = (id, agent) => agent !== undefined && !unloaded.has(agent) && ctx.get('agents')?.get?.(SessionId(id)) === agent
    const reportThresholdFailure = (sessionId, error) => core.report('context/fallback-threshold-failed', { sessionId, text: `兜底压缩线没设上（${describeError(error)}）` })
    function closeUnavailable(sessionId, reason, stoppedMaintaining = false) {
        if (!unavailableReported.has(sessionId)) return
        core.report('context/fallback-threshold-unavailable', { sessionId,
            text: stoppedMaintaining ? '本模块已停止维护此需求，不代表旧阈值已清除' : reason === 'capability-restored' ? '兜底线所需能力已恢复；落实结果另行核验' : '原兜底线能力需求已结束',
            data: { subject: sessionId, resolved: true, reason } })
        unavailableReported.delete(sessionId)
    }
    function unavailable(sessionId, executor, { source, value: tokens }, reason) {
        if (unavailableReported.get(sessionId) === reason) return
        closeUnavailable(sessionId, 'demand-removed')
        unavailableReported.set(sessionId, reason)
        const text = reason === 'set-missing'
            ? `执行方 ${executor.id} 未提供兜底线设置能力，${source} 级兜底线未生效；压缩由执行方自身策略决定`
            : `执行方 ${executor.id} 未提供兜底线清除能力，${source} 级零值恢复未落实，旧线可能还在；压缩由执行方自身策略决定`
        core.report('context/fallback-threshold-unavailable', { sessionId, text, data: { subject: sessionId, resolved: false, persistent: true, executor: executor.id, source, tokens, reason } })
    }

    async function setThreshold(sessionId, { force = false } = {}) {
        if (!active) return
        const agent = ctx.get('agents')?.get?.(SessionId(sessionId))
        if (!agentIsCurrent(sessionId, agent)) return
        const seq = (thresholdSeq.get(sessionId) ?? 0) + 1
        thresholdSeq.set(sessionId, seq)
        const current = () => active && agentIsCurrent(sessionId, agent) && thresholdSeq.get(sessionId) === seq
        try {
            const { executor, caps, threshold } = await capabilitiesOf(sessionId)
            if (!current()) return
            const resolved = await core.settings.resolve(sessionId, 'context.fallbackCompactAt')
            if (!current()) return
            if (executor === undefined) { thresholdsSet.delete(sessionId); closeUnavailable(sessionId, 'demand-removed'); return }
            const operation = resolved.value === 0 ? 'clear' : 'set'
            const reason = `${operation}-missing`
            const explicit = resolved.value === 0 || resolved.source !== 'default'
            const method = caps.fallbackThreshold?.[operation]
            if (typeof method !== 'function') {
                thresholdsSet.delete(sessionId)
                if (explicit) unavailable(sessionId, executor, resolved, reason)
                else closeUnavailable(sessionId, 'demand-removed')
                return
            }
            const oldReason = unavailableReported.get(sessionId)
            closeUnavailable(sessionId, oldReason === reason ? 'capability-restored' : 'demand-removed')
            const before = thresholdsSet.get(sessionId)
            if (!force && before?.threshold === threshold && before.value === resolved.value) return
            await (operation === 'set' ? method(resolved.value) : method())
            if (current()) thresholdsSet.set(sessionId, { threshold, value: resolved.value })
            else thresholdsSet.delete(sessionId)
        } catch (error) {
            thresholdsSet.delete(sessionId)
            reportThresholdFailure(sessionId, error)
        }
    }

    /** 这个会话的执行方，以及要用的几项能力（值就是实现）。兜底线按会话绑定。 */
    async function capabilitiesOf(sessionId) {
        const executor = await core.executors.executorOf(sessionId)
        const caps = {
            newConversation: executor?.required?.newConversation,
            usage: executor?.required?.usage,
            compact: typeof executor?.optional?.compact === 'function' ? executor.optional.compact : undefined,
            compactInstructions: executor?.optional?.compactInstructions === true,
            fallbackThreshold: executor?.optional?.fallbackThreshold,
            // 闲置交接到点再核用：会话的活动（后台任务数、是否在一轮之中）。
            activity: typeof executor?.optional?.activity === 'function' ? executor.optional.activity : undefined,
        }
        const threshold = caps.fallbackThreshold
        // 核心登记对象由执行方共用；会话能力绑定目标，消费方只调 set(tokens)。
        caps.fallbackThreshold = {
            set: typeof threshold?.set === 'function' ? tokens => threshold.set(tokens, sessionId) : undefined,
            clear: typeof threshold?.clear === 'function' ? () => threshold.clear(sessionId) : undefined,
        }
        return { executor, caps, threshold }
    }

    const cannot = (executor, what) => `执行方 ${executor?.id ?? '（认不出）'} 不能${what}`

    /** 经历库在时，交接标记往这里推。 */
    let markers
    ctx.inject(['experience'], (sub) => {
        const source = sub.experience.registerSource({ id: 'context-handoff', label: '交接标记', category: 'dsh' })
        markers = source
        sub.effect(() => () => {
            source.dispose()
            if (markers === source) markers = undefined
        }, 'mind-framework-context: handoff markers')
    })

    function markHandoff(sessionId, document, at) {
        if (markers === undefined) return
        try {
            markers.append([{ id: `marker:${sessionId}:handoff:${at}`, thread: sessionId, at, tie: 0, role: 'system', kind: '交接', text: `交接到新对话，交接文档：${document}` }])
        } catch (error) {
            core.report('context/handoff-marker-failed', { sessionId, text: `交接标记没进经历库（${describeError(error)}）` })
        }
    }

    /** 交接安排成功以后：等整理跑完，把交接文档里的引用现状记一份快照，再附一条现算提醒。 */
    function snapshotRefs(id, document, ready) {
        return (async () => {
            await Promise.resolve(ready).catch(() => {})
            const current = await readFile(document, 'utf8').then(value => value.trim()).catch(() => '')
            const refs = current === '' ? [] : scanRefs(current)
            if (refs.length === 0) return
            const resolved = await core.refs.resolveAll(refs, { limit: 30 })
            const results = resolved.map(({ result }) => result)
            const truncated = resolved.truncated
            const at = Date.now()
            await handoffRefs().put(keyFor(id, at), { sessionId: id, document, at, refs, results, truncated })
            for (const item of core.attachments(id)) {
                if (item.key.startsWith('handoff-refs:')) await core.detach(id, item.key)
            }
            const before = refs.slice(0, results.length).map((ref, index) => ({ ref, result: results[index] }))
            const section = snapshotSection({ before, handoffAt: at, now: at, timezone: core.timezone, truncated })
            if (section !== '') await core.attach(id, `handoff-refs:${at}`, section)
        })()
    }

    // 只有交接时有待换模型才拦首步：第一步已固定旧路由，单等 SDK 串行链还不够。
    // 无待换模型的普通交接保留用户抢先开轮的行为；有待换时收尾后重新取模型。
    const handoffs = new Map()
    ctx.effect(() => () => {
        active = false
        for (const barrier of handoffs.values()) barrier.fail('上下文模块已卸载')
        thresholdsSet.clear()
        thresholdSeq.clear()
        for (const id of unavailableReported.keys()) closeUnavailable(id, 'demand-removed', true)
    }, 'mind-framework-context: release handoffs and thresholds')
    // 只在重建副本时读取核心的权威首次时刻，删除前读取，活消息保持不变。
    const queuedCopy = (id, message) => {
        const arrivedAt = core.arrivedAt(id, message)
        return arrivedAt === undefined || Number.isFinite(message.source?.arrivedAt)
            ? message
            : { ...message, source: { ...message.source, arrivedAt } }
    }
    // 首步拦截与恢复交接都在实际挡住输入时登记；ready 门槛和一次起算由屏障自己维护。
    function noteInputBlocked(barrier, agent) {
        barrier.agent ??= agent
        barrier.inputBlocked = true
        barrier.startTimeout()
    }
    ctx.on('agent/pre-step', async (payload, next) => {
        if (payload.step !== 1) return next()
        const id = String(payload.agent.session.id)
        const barrier = handoffs.get(id)
        if (barrier === undefined) {
            if (!thresholdsSet.has(id)) void setThreshold(id)
            return next()
        }
        const real = payload.messages.filter(message => message?.source?.kind !== 'turn-gate')
        if (real.length === 0) return next()
        // 只有确实拦过输入且整理等待已结束，才开始切换阶段的预算。
        noteInputBlocked(barrier, payload.agent)
        const messages = real.map(message => queuedCopy(id, message))
        // 先按领取前的归属放回，再确认写盘；等候期间输入以收件箱为准。
        try {
            if (typeof payload.restoreClaim === 'function') payload.restoreClaim(messages)
            else payload.agent.inbox.splice('next-turn', 0, 0, messages)
            if (await ctx.sessions.flush(payload.agent.session) !== true) throw new Error('收件箱持久化未确认成功')
            if (!unloaded.has(payload.agent)) core.turns.noteRequeued(id, {
                turn: payload.turn, step: payload.step, kind: 'durably-requeued',
                messageIds: messages.map(message => String(message.id)),
            })
        } catch (error) {
            core.report('context/handoff-input-failed', { sessionId: id, text: `交接排队输入回箱、持久化确认或声明失败（${describeError(error)}）` })
            throw error
        }
        return { kind: 'reject' }
    }, { prepend: true })

    /** 等原轮退出后经核心叫醒；输入始终留在持久收件箱或排空存储。 */
    function recoverInputs(id, barrier) {
        return barrier.done.then(async () => {
            const agent = barrier.agent
            if (!barrier.inputBlocked || agent === undefined || unloaded.has(agent)) return
            await agent.whenIdle()
            if (unloaded.has(agent)) return
            const current = handoffs.get(id)
            if (current !== undefined && current !== barrier) {
                noteInputBlocked(current, agent)
                return
            }
            const result = await core.wake(id, { key: barrier.wakeKey, by: 'mind-framework-context' })
            if (result?.status !== 'delivered' && result?.status !== 'held') {
                core.report('context/handoff-input-failed', {
                    sessionId: id, text: `交接后叫醒没交到（${result?.status}：${result?.reason ?? '无原因'}）`,
                    data: { status: result?.status, reason: result?.reason },
                })
            }
        }).catch(error => core.report('context/handoff-input-failed', {
            sessionId: id, text: `交接后叫醒失败（${describeError(error)}）`,
        }))
    }

    /**
     * @param options.ready - 换对话要等它（交接之前的整理）；不给就不等。
     * @param options.resume - 必填布尔：换完对话是否立即继续工作。
     */
    async function handoff(sessionId, document, { ready, resume } = {}) {
        let barrier
        let readySettled = ready === undefined
        const settled = () => { readySettled = true; barrier?.startTimeout() }
        // 必须早于读文档、能力查询等任何 await；两个分支均兑现，不留下派生拒绝。
        ready = ready === undefined ? undefined : Promise.resolve(ready).then(settled, settled)
        const id = String(sessionId)
        if (typeof resume !== 'boolean') return { scheduled: false, reason: '要填 resume（true 或 false），声明换完对话是否立即接着做' }
        if (typeof document !== 'string' || document.trim() === '' || !isAbsolute(document)) return { scheduled: false, reason: '要给交接文档的绝对路径' }
        let text
        try {
            text = (await readFile(document, 'utf8')).trim()
        } catch (error) {
            return { scheduled: false, reason: `交接文档读不到：${describeError(error)}` }
        }
        if (text === '') return { scheduled: false, reason: '交接文档是空的' }
        const { executor, caps } = await capabilitiesOf(id)
        if (typeof caps.newConversation !== 'function') {
            core.report('context/handoff-unavailable', { sessionId: id, text: `${cannot(executor, '换新对话')}，这次交接没做` })
            return { scheduled: false, reason: cannot(executor, '换新对话') }
        }
        let switched = false
        let switchedAt
        let staleCleared = false
        const clearStaleCutoff = async () => {
            if (staleCleared) return
            staleCleared = true
            try {
                await core.handoffs.clear(id, document)
            } catch (error) {
                core.report('context/boundary-record-failed', { sessionId: id, text: `旧交接截止点没清掉（${describeError(error)}）` })
            }
        }
        const onSwitched = async ({ at, landed = false } = {}) => {
            if (switched) return
            switched = true
            switchedAt = at
            markHandoff(id, document, switchedAt)
            if (!landed) {
                await clearStaleCutoff()
                // 交接之前的整理可能往文档后面补过：换的时候再读。
                const current = await readFile(document, 'utf8').then(value => value.trim()).catch(() => text)
                // 等边界落下或失败以后再交提示，免得新一轮排到边界前面。
                // 用户若抢先开了一轮，等它结束再开继续轮：它可能只回答用户，多开一轮比停几个小时好。
                await land(id, { kind: 'handoff', text: current === '' ? text : current, document, executor })
                    .catch(error => core.report('context/boundary-failed', { sessionId: id, text: `DSH 记录里的交接边界没落下（${describeError(error)}）` }))
            }
            if (finished) return
            // 交接比轮末更早确认新对话；与 epoch 变化共用消费方，续接投递前先兑现待换模型。
            await core.conversationStarted(id)
            if (finished) return
            // 模型已兑现，继续提示自己开的轮也必须能越过屏障。
            finish()
            if (resume !== true) return
            const key = `handoff-resume:${document}@${switchedAt}`
            try {
                const result = await core.deliver(id, {
                    key, id: key,
                    text: `（DSH 提示，不是用户发言）已换新对话：先核对交接文档里进行中、等回报的事，接着做。交接文档：${document}`,
                    source: { kind: HANDOFF_RESUME_SOURCE },
                    speaker: SPEAKER,
                    wake: 'steer',
                })
                if (result?.status === 'unavailable' || result?.status === 'unknown') {
                    core.report('context/handoff-resume-failed', { sessionId: id, text: `换新对话后的继续提示没交成：${result.reason ?? result.status}` })
                }
            } catch (error) {
                core.report('context/handoff-resume-failed', { sessionId: id, text: `换新对话后的继续提示没交成（${describeError(error)}）` })
            }
        }
        let release
        let timer
        let finished = false
        barrier = { wakeKey: `handoff-${id}-${randomUUID()}`, inputBlocked: false, blocking: core.models.hasPending(id), done: new Promise(resolve => { release = resolve }) }
        const finish = () => {
            if (finished) return false
            finished = true
            if (timer !== undefined) clearTimer(timer)
            if (handoffs.get(id) === barrier) handoffs.delete(id)
            release()
            return true
        }
        // 执行方异步失败与生命周期取消共用一次完成通知，迟到的回调不能再换模型或续接。
        barrier.fail = reason => {
            if (finish()) core.report('context/handoff-failed', { sessionId: id, text: `交接没做成：${reason}` })
        }
        barrier.startTimeout = () => {
            if (timer !== undefined || finished || !barrier.blocking || !barrier.inputBlocked || !readySettled) return
            timer = setTimer(() => barrier.fail('交接屏障超时放开：整理等待已结束，切换阶段等待 120 秒后放开，输入照常开轮'), 120_000)
            timer?.unref?.()
        }
        const agent = barrier.blocking ? ctx.get('agents')?.get?.(SessionId(id)) : undefined
        if (barrier.blocking) {
            // 已在工作的屏障继续拦输入，直到执行方接受新安排。
            if (!handoffs.has(id)) handoffs.set(id, barrier)
            void recoverInputs(id, barrier)
        }
        let result
        try {
            result = await caps.newConversation(id, document, {
                ready,
                // 只在输入屏障生效时要求执行方等回调；放开屏障也必须放开其串行链。
                ...barrier.blocking ? { switchRelease: barrier.done } : {},
                onFailed: barrier.fail,
                onSwitched: async info => {
                    // 重复回调不拥有原回调的收尾权，不能提前释放或取消其继续提示。
                    if (finished || switched) return
                    try { await onSwitched(info) } finally { finish() }
                },
            })
        } catch (error) {
            barrier.fail(describeError(error))
            throw error
        }
        if (result?.scheduled !== true) finish()
        else if (barrier.blocking && !finished) {
            if (!active) barrier.fail('上下文模块已卸载')
            else if (unloaded.has(agent)) barrier.fail('Agent 已卸载')
            else {
                const existing = handoffs.get(id)
                handoffs.set(id, barrier)
                if (existing !== barrier) existing?.fail('交接被新的安排替代')
            }
        }
        idle.noteHandoff(id, result)
        if (result?.scheduled !== true) core.report('context/handoff-refused', { sessionId: id, text: `交接没做：${result?.reason ?? '执行方没说原因'}` })
        if (result?.scheduled === true) {
            if (!switched) await clearStaleCutoff()
            snapshotRefs(id, document, ready).catch(error => core.report('context/handoff-refs-failed', { sessionId: id, text: `交接文档引用的现状快照没存成（${describeError(error)}）` }))
            return { scheduled: true }
        }
        return { scheduled: false, reason: String(result?.reason ?? '执行方没说原因') }
    }

    /**
     * 请压缩引擎在 DSH 记录里落一个边界（等会话空下来），等到落下或失败；失败由引擎报。
     * @param options - `{ kind, text, document?, conversation?, executor?, by? }`；没给执行方时按会话现认；
     *   执行方自己压缩的（`auto-compact`、`compact`）要写 `by`：写这份摘要的执行方的编号。
     * @returns 落没落下：`{ landed: true, compactionId }` 或 `{ landed: false, reason }`。
     */
    async function land(sessionId, { kind, text, document, conversation, executor, by } = {}) {
        const id = String(sessionId)
        const engine = ctx.get('compaction')
        if (typeof engine?.landBoundary !== 'function') {
            const reason = '没装上下文模块的压缩引擎，DSH 记录里落不了边界'
            core.report('context/boundary-unavailable', { sessionId: id, text: reason })
            return { landed: false, reason }
        }
        const owner = executor ?? (await core.executors.executorOf(id))
        return engine.landBoundary(id, { kind, text, document, conversation, executor: owner, by })
    }

    /**
     * 交接换新对话以后带的最近几轮原文（见 `recent.js`）：只有一处算法，各执行方自己决定放在新对话的哪里。
     * @param options.before - 这一轮要交的输入的编号，它们和之后的不算。
     * @param options.handoffDocument - 这份交接的边界落下之后的记录不算。
     */
    async function recentTurns(sessionId, { before, handoffDocument } = {}) {
        // 交接整理、后台思考、自己的时间每次都是全新的一段，上一次的内容不带。
        if (['tidy', 'background', 'own-time'].includes(core.sessions.roleOf(String(sessionId)))) return ''
        const id = String(sessionId)
        const handoffCompactionId = handoffDocument === undefined ? null : core.handoffs.compactionOf(id, handoffDocument)
        const { sends, unread } = await core.exits.sentBetween(id)
        const events = await core.readEvents(id)
        const turns = new Set(events.filter(event => event?.type === 'assistant/message').map(event => event.data?.turn).filter(turn => turn !== undefined && turn !== null))
        const replies = new Map()
        for (const turn of turns) {
            try {
                replies.set(turn, await core.replyOf(id, turn, events))
            } catch (error) {
                replies.set(turn, { kind: 'unavailable', cause: 'reply-read-failed' })
                core.report('context/recent-reply-unavailable', { sessionId: id, text: `交接原话读取第 ${turn} 轮定稿失败，这一轮按没有回复处理（${describeError(error)}）` })
            }
        }
        return recentTurnsText(events, { turns: config.recentTurns, chars: config.recentChars, before, handoffCompactionId, sends, sendsUnread: unread, resolve: core.provenance.resolve, replyOf: turn => replies.get(turn) ?? { kind: 'open' } })
    }

    /**
     * 给 Agent SDK 执行方开新对话用：交接说明加文档全文，再接最近几轮原文（拿得到的话）。
     * @param options.before - 这一轮要交的输入的编号，它们和之后的不算。
     */
    async function handoffOpening(sessionId, document, { before } = {}) {
        const id = String(sessionId)
        let opening
        try {
            opening = `${HANDOFF_LEAD}（${document}）\n\n${(await readFile(document, 'utf8')).trim()}`
        } catch (error) {
            opening = `${HANDOFF_LEAD}（${document}）\n\n（交接文档读不到：${describeError(error)}。需要时去经历库查上一段对话的结尾。）`
        }
        let recent = ''
        try {
            recent = await recentTurns(id, { before, handoffDocument: document })
        } catch (error) {
            core.report('context/recent-turns-failed', { sessionId: id, text: `交接没带上最近几轮原文（${describeError(error)}）` })
            return opening
        }
        return recent === '' ? opening : `${opening}\n\n${recent}`
    }

    async function compact(sessionId, options = {}) {
        const id = String(sessionId)
        const { resume = false } = options
        if (typeof resume !== 'boolean') return { compacted: false, reason: 'resume 要是布尔值（true 或 false）' }
        const { executor, caps } = await capabilitiesOf(id)
        if (typeof caps.compact !== 'function') return { compacted: false, reason: cannot(executor, '主动压缩') }
        const instructions = String(options.instructions ?? '').trim()
        // 执行方的压缩不收额外要求：照默认压，结果里写明，不悄悄丢掉。
        const ignored = instructions !== '' && !caps.compactInstructions
        const compacted = await caps.compact(id, { instructions: ignored ? '' : instructions })
        const result = ignored ? { ...compacted, note: INSTRUCTIONS_IGNORED } : compacted
        if (result?.compacted === true && resume === true && active) {
            const agent = ctx.get('agents')?.get?.(SessionId(id))
            // 有些执行方先回压缩结果，等原轮收尾再投续跑提示。
            if (agent !== undefined && !unloaded.has(agent)) await agent.whenIdle()
            if (!active || (agent !== undefined && unloaded.has(agent))) return result
            const key = `compact-resume:${id}@${Date.now()}-${randomUUID()}`
            try {
                const delivery = await core.deliver(id, {
                    key, id: key,
                    text: '（DSH 提示，不是用户发言）上下文已压缩完成：请核对压缩摘要里进行中、待推进的事，接着继续做。',
                    source: { kind: COMPACT_RESUME_SOURCE },
                    speaker: SPEAKER,
                    wake: 'steer',
                })
                if (delivery?.status === 'unavailable' || delivery?.status === 'unknown') {
                    core.report('context/compact-resume-failed', { sessionId: id, text: `压缩后的继续提示没交成：${delivery.reason ?? delivery.status}` })
                }
            } catch (error) {
                core.report('context/compact-resume-failed', { sessionId: id, text: `压缩后的继续提示没交成（${describeError(error)}）` })
            }
        }
        return result
    }

    /** `{ tokens, window, epoch }`；执行方报不出时为 `null`。 */
    async function usage(sessionId) {
        await setThreshold(String(sessionId))
        const { caps } = await capabilitiesOf(String(sessionId))
        return typeof caps.usage === 'function' ? (await caps.usage(String(sessionId))) ?? null : null
    }

    // 闲置交接：谁参与由各包声明，计时挂在下面那个“轮开始、轮结束”的监听上。
    const idle = createIdleHandoff({
        core,
        usage,
        capabilities: async sessionId => (await capabilitiesOf(sessionId)).caps,
        agentOf: sessionId => ctx.get('agents')?.get?.(SessionId(sessionId)),
        defaults: { minutes: config.idleHandoffMinutes, minTokens: config.idleHandoffMinTokens },
        speaker: SPEAKER,
    })
    ctx.effect(() => () => idle.close(), 'mind-framework-context: idle handoff timers')
    ctx.effect(() => core.declareSource(IDLE_HANDOFF_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'mind-framework-context: idle handoff source')
    ctx.effect(() => core.declareSource(HANDOFF_RESUME_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'mind-framework-context: handoff resume source')
    ctx.effect(() => core.declareSource(COMPACT_RESUME_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'mind-framework-context: compact resume source')

    /** 一轮结束：epoch 变化统一交给核心；首次只记基线，同一次变化只交一次。 */
    async function checkUsage(sessionId, completed) {
        const now = await usage(sessionId)
        if (now?.epoch !== undefined && now.epoch !== null) {
            const changed = epochs.has(sessionId) && epochs.get(sessionId) !== now.epoch
            // 调核心前先记下，重复轮末检查不会重复发信号；失败保留目标，等下一次新对话。
            epochs.set(sessionId, now.epoch)
            if (changed) await core.conversationStarted(sessionId)
        }
        if (!completed) return
        const { value: from } = await core.settings.resolve(String(sessionId), 'context.remindFrom')
        if (from === 0) return
        const tokens = now?.tokens
        if (typeof tokens !== 'number') return
        const state = reminded.get(sessionId) ?? { level: -1, epoch: now.epoch, from }
        if (now.epoch !== state.epoch || state.from !== from) {
            state.level = -1
            state.epoch = now.epoch
            state.from = from
        }
        reminded.set(sessionId, state)
        if (tokens < from) return
        const level = Math.floor((tokens - from) / Math.max(policy.remindStep, 1))
        if (level <= state.level) return
        state.level = level
        const { value: fallback } = await core.settings.resolve(String(sessionId), 'context.fallbackCompactAt')
        await core.attach(sessionId, USAGE_REMINDER_KEY, usageReminder(tokens, fallback))
    }

    // 会话一加载就显式刷新：设失败不记成功，下次加载还会重试。
    const loaded = ({ agent }) => {
        const sessionId = String(agent?.session?.id ?? '')
        if (sessionId === '') return
        return setThreshold(sessionId).catch(error => reportThresholdFailure(sessionId, error))
    }
    ctx.on('agent/created', loaded)
    ctx.on('agent/disposed', ({ agent }) => {
        const sessionId = String(agent.session.id)
        unloaded.add(agent)
        handoffs.get(sessionId)?.fail('Agent 已卸载')
        thresholdsSet.delete(sessionId)
        thresholdSeq.delete(sessionId)
        closeUnavailable(sessionId, 'demand-removed', true)
        epochs.delete(sessionId)
        reminded.delete(sessionId)
    })
    ctx.effect(() => core.settings.onChange('context.fallbackCompactAt', async ({ scope, id }) => {
        for (const agent of ctx.get('agents')?.list?.() ?? []) {
            const sessionId = String(agent.session.id)
            if (scope === 'session' ? sessionId !== id : core.sessions.projectOf(sessionId)?.id !== id) continue
            await setThreshold(sessionId, { force: true }).catch(error => reportThresholdFailure(sessionId, error))
        }
    }), 'mind-framework-context: fallback changes')
    ctx.effect(() => core.sessions.on('changed', ({ sessionId }) => {
        if (!active || ctx.get('agents')?.get?.(SessionId(sessionId)) === undefined) return
        setThreshold(sessionId).catch(error => reportThresholdFailure(sessionId, error))
    }), 'mind-framework-context: role changes')
    // 模块重载时会话可能已经在内存里。
    for (const agent of ctx.get('agents')?.list?.() ?? []) await loaded({ agent })

    ctx.on('session/event', (session, event) => {
        if (event?.type === 'model/selection') {
            thresholdsSet.delete(String(session.id))
            void setThreshold(String(session.id))
            return
        }
        if (event?.type === 'turn/start') idle.turnStarted(String(session.id))
        if (event?.type !== 'turn/end') return
        idle.turnEnded(String(session.id), event).catch(error => core.report('context/idle-handoff-failed', { sessionId: String(session.id), text: `闲置交接的计时出错（${describeError(error)}）` }))
        return checkUsage(String(session.id), event.data?.reason?.kind === 'completed').catch(error => core.report('context/usage-check-failed', { sessionId: String(session.id), text: `用量没查成（${describeError(error)}）` }))
    }, { global: true })

    // 外部调用方的会话不跑轮，交接、压缩对它没有意义。
    const notExternal = who => who?.kind !== 'external'
    // 压缩工具只在会话的执行方有主动压缩时出现（没有的能力，对应工具不交）；换新对话是必备能力，交接工具一直在。
    const offers = capability => async (activation) => {
        const { caps } = await capabilitiesOf(String(activation.agent.session.id))
        return typeof caps[capability] === 'function'
    }

    function defaultCompactResume(sessionId) {
        const role = core.sessions.roleOf(sessionId)
        return role === 'team' || role === 'worker' || (role === null && core.sessions.projectOf(sessionId) !== null)
    }

    core.tool(defineTool({
        name: 'assistant_context_compact',
        description: 'Compact this session\'s context after the current turn ends. Earlier conversation is replaced by a summary, and old images stop being re-uploaded with every request. Use when the user asks or a large context slows replies. Set resume to true to start a new turn right after compaction. It defaults to true for team, worker and project sessions, and false for other sessions.',
        parameters: {
            instructions: { type: 'string', description: 'What the summary must keep (optional).' },
            resume: { type: 'boolean', description: 'true: start a new turn right after compaction finishes to keep working without waiting for another message; false: wait for the next message. Defaults to true for team, worker and project sessions, and false for hub and other sessions. Pass false if you are only waiting on user input or delegated results.' },
        },
        output,
        execute: async (args, exec) => {
            const sessionId = String(exec?.agent?.session?.id ?? '')
            if (sessionId === '') throw new Error('无法确定调用会话')
            const resume = typeof args?.resume === 'boolean' ? args.resume : defaultCompactResume(sessionId)
            const { caps } = await capabilitiesOf(sessionId)
            const ignored = String(args?.instructions ?? '').trim() !== '' && !caps.compactInstructions
            const resumeFailure = resume ? '（原计划压完自动续跑，未开新轮）' : ''
            // 不等结果：压缩要排在这一轮之后，等它就会等到自己。
            compact(sessionId, { instructions: args?.instructions, resume })
                .then(result => { if (result?.compacted !== true) core.report('context/compact-failed', { sessionId, text: `压缩没做成：${result?.reason ?? '未知'}${resumeFailure}` }) })
                .catch(error => core.report('context/compact-failed', { sessionId, text: `压缩出错（${describeError(error)}）${resumeFailure}` }))
            const scheduled = resume ? '已安排：这一轮结束后立即压缩上下文，压完立即开一轮接着做。' : '已安排：这一轮结束后立即压缩上下文。'
            return `${scheduled}${ignored ? `${INSTRUCTIONS_IGNORED}。` : ''}`
        },
    }), { effect: 'write', team: true, allow: notExternal }, { when: offers('compact') })
    // schema 仍声明必填；不用 defineTool 的执行前校验，让手动交接与工具交接统一由 handoff 返回拒绝原因。
    core.tool({
        name: 'assistant_context_handoff',
        description: 'Start a fresh conversation from your handoff document instead of compacting. First save lasting facts to memory, notes and project documents; then write in workspace 交接 only state the opening context lacks: ongoing work and stage, unsaved decisions, questions for the user, changed files, recent discussion, and the experience-archive entry to continue. Refused while background tasks run. Runs after the current turn ends; the new conversation opens with persona, cognition, memory index, channel rules and the handoff document. resume: true opens it at once to carry on work only you will push, not waiting on delegated results or reminders; if unsure choose true, an extra turn costs less than hours idle. resume: false waits for the next user message.',
        parameters: parameterSchemaSpecToJsonSchema({
            document: { type: 'string', required: true, description: 'Absolute path of the handoff document.' },
            resume: { type: 'boolean', required: true, description: 'true: open the new conversation at once and keep working without the user (not for delegated results or reminders); if unsure choose true. false: wait for the next user message.' },
        }),
        output,
        execute: async (args, exec) => {
            const sessionId = String(exec?.agent?.session?.id ?? '')
            if (sessionId === '') throw new Error('无法确定调用会话')
            const document = args?.document
            const reflection = ctx.get('reflection')
            const missing = reflection === undefined ? '自省模块未加载' : typeof reflection.tidyApplies !== 'function' ? '自省模块缺少 tidyApplies 能力' : reflection.tidyApplies(sessionId) === true && typeof reflection.tidy !== 'function' ? '自省模块缺少 tidy 能力' : undefined
            const tidies = missing === undefined && reflection.tidyApplies(sessionId) === true
            // 工具一次调用有时限（Claude Code 的 HTTP MCP 是 60 秒），整理不能等在这里：立刻返回，换对话等整理跑完，结果放进下一轮。
            let release = () => {}
            const ready = tidies ? new Promise((resolve) => { release = resolve }) : undefined
            const result = await handoff(sessionId, document, { ready, resume: args?.resume })
            if (!result.scheduled) {
                release()
                return `没有交接：${result.reason}`
            }
            const scheduled = args?.resume === true ? '已安排：这一轮结束后换新对话，交接文档交给新对话，立即开一轮接着做。' : HANDOFF_SCHEDULED
            if (!tidies) {
                if (missing === undefined) return scheduled
                core.report('context/tidy-unavailable', { sessionId, text: `这次没整理：${missing}；交接照常` })
                return `${scheduled}这次没整理：${missing}。`
            }
            // 结果附加由整理生产者纳入同一总预算，工具本身不等待。
            reflection.tidy(sessionId, { document, onResult: tidied => core.attach(sessionId, `handoff-tidy-${Date.now()}`, tidyNote(tidied)) })
                .catch(error => core.report('context/tidy-note-failed', { sessionId, text: `交接整理的结果没交给会话（${describeError(error)}）` }))
                .finally(release)
            return `${scheduled}交接整理在后台跑，${args?.resume === true ? '整理结束后再换对话并接着做' : '用户的下一条消息最多等它跑完再开新对话'}；结果会放在新对话的开头。`
        },
    }, { effect: 'write', allow: notExternal, alwaysLoad: true, team: true })

    ctx.provide(SERVICE, { handoff, compact, usage, land, recentTurns, handoffOpening, policy, idleHandoff: { declare: idle.declare } })
}
