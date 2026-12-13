/**
 * CLI 执行方的模型提供方（`cli-agy` 路由）：DSH 的 Agent 循环每次要模型回复时交到这里，这里起一个 agy 进程跑完一轮再交回。
 *
 * 一轮的全过程（规格 `docs/specs/dsh-cli-executor.md` 第 2、3、5、6 节）：
 * 1. 拆分：`planTurn` 按执行绑定里记的最后一条消息拆出这一轮要交的；轮账本（`ledger`）判断是重放、补问还是正常交。
 * 2. 开头上下文：新对话向核心 `segments.open`，续接向 `segments.changes(…, { inPrompt: true })`；全文交给转发接在每次
 *    模型请求的系统提示末尾，变更说明放进这一轮的消息前面。
 * 3. 三种令牌各开一个（工具、钩子、模型），只在这一轮有效；会话目录的三个配置文件按这一轮重写。
 * 4. 能不能起（进程数、内存），起进程放进作业，消息从标准输入交；事件流一行一行读，写完一段交出一段。
 * 5. 钩子：agy 的钩子命令经 `/cli-hooks` 交到 `hookEvent`，由这一轮的 `createTurnHooks` 翻成 `core.hooks`。
 * 6. 收尾：先看转发记下的状态再看 agy 自己，分类失败；成功时读取核心定稿供流外壳追加显示段、记用量并交 `turnSettled`。
 *
 * 续接的对话找不到时 agy 不报错、悄悄开新对话，所以读到 `init` 就比对编号，对不上当场停掉、重置绑定、
 * 从头交接再跑一次（只一次）。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/adapter
 */

import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import {
    ACCOUNT_UNAVAILABLE, QuotaGate, REASK_PROMPT, RETRYABLE_CODES, USAGE_LIMIT,
    commandTextOf, createSerial, createTurnLedger, flattenForOneShot, messageIdToSave, planTurn, streamText, textBlock, textOf, taggedFeed,
} from '@loveandbeepbrother/dsh-galatea/executor'

import { createEventReader } from './agy/events.js'
import { CODES, classify, probeOutcome } from './agy/failure.js'
import { createTurnHooks } from './agy/hooks.js'
import { agyEnv, hookCommand, hooksConfig, latestAgyProgress, planAgyEnv, resolveSessionSkills, sessionHome, writeHome } from './agy/home.js'
import { createQuotaWatcher, probeOutcomeFromQuota } from './agy/quota-watch.js'
import { agyModelsOf } from './config.js'
import { COMPACT_REPLY, NOTE_LEAD, fallbackContinuation, imageLine, isCompactCommand, systemText, userText } from './prompt.js'
import { startRun } from './run.js'

/** 模型菜单的路由。 */
export const ROUTE = 'cli-agy'

/** 驱动名：执行绑定、闸门记录、钩子命令里都用它。 */
export const DRIVER = 'agy'

/** 交给框架核心 `core.hooks` 的输入里的执行方编号。 */
export const EXECUTOR = 'cli'
export const TIMEOUT_RESUME_SOURCE = 'galatea-cli-timeout-resume'

const RESUMABLE_ROLES = new Set(['hub', 'team', 'worker'])
const TIMEOUT_CIRCUIT = 'cli/timeout-circuit-open'

/**
 * 工具端点给 agy 的服务器说明。Claude Code 那份讲“用工具搜索按名字加载”，agy 没有这个：它把每个工具的说明写成文件，用到时才读。
 */
export const CLI_INSTRUCTIONS = '这是 DSH 的工具：经历、记忆、便签和文档检索，发消息，定时提醒，交付文档，交接换新对话等。'
    + '要回忆以前的事、拿不准自己记得对不对时，先用 assistant_search，它一次搜全部。'

/** 档位从低到高。 */
const EFFORT_RANK = Object.freeze({ low: 0, medium: 1, high: 2, xhigh: 3, max: 4 })

/** 标准错误留多少字给失败分类。 */
const STDERR_LIMIT = 8000

const HOOK_CONTEXT_CHARS = 9_000
const STEER_LEAD = '（这一轮跑着时新交进来的消息，原文和出处在下面。这条不会再交第二次，请在这一轮里处理、回复。）'

function timeoutKind(stoppedBy) {
    if (stoppedBy === 'idle-timeout') return 'idle'
    return stoppedBy === 'timeout' ? 'wall' : false
}

export function poolOfModel(model) {
    if (/^gemini(?:$|[-_.])/i.test(model)) return 'gemini'
    if (/^(?:claude|gpt)(?:$|[-_.])/i.test(model)) return 'claude'
    return null
}

export function otherPool(pool) {
    if (pool === 'gemini') return 'claude'
    if (pool === 'claude') return 'gemini'
    return null
}

const emptyPoolState = () => ({ active: false, since: null, updatedAt: null, resetsAt: null, retryAt: null, reason: null, probing: false })

/**
 * agy 的模型名：不带档位的编号接上这个模型支持的、和会话推理强度最接近的一档（一样近取高的）。
 * @param id - 菜单上的编号（如 `gemini-3.8-flash`）。
 * @param effort - 会话的推理强度（`core.effort.of`），认不出时按 `medium`。
 * @param models - 配置里的模型表（`{ id, efforts }`）。
 */
export function agyModel(id, effort, models) {
    const supported = models.find(model => model.id === id)?.efforts ?? ['low', 'medium', 'high']
    const want = EFFORT_RANK[effort] ?? EFFORT_RANK.medium
    let best = supported[0] ?? 'medium'
    for (const option of supported) {
        const distance = Math.abs((EFFORT_RANK[option] ?? 1) - want)
        const bestDistance = Math.abs((EFFORT_RANK[best] ?? 1) - want)
        if (distance < bestDistance || (distance === bestDistance && (EFFORT_RANK[option] ?? 1) > (EFFORT_RANK[best] ?? 1))) best = option
    }
    return `${id}-${best}`
}

/** 一段文字和用量作为辅助请求的结果。 */
function* textChunks(text, usage) {
    yield* textBlock(0, text)
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
}

/** 事件读取者的快照换成 DSH 的用量：输入和缓存取这一轮最后一次调模型的（就是当前上下文），输出按整轮相加。 */
function turnUsage(snapshot) {
    if (snapshot.lastUsage === null) return undefined
    const usage = { inputTokens: snapshot.lastUsage.input, outputTokens: snapshot.outputTokens }
    if (snapshot.lastUsage.cacheRead > 0) usage.cacheReadTokens = snapshot.lastUsage.cacheRead
    return usage
}

/**
 * 报告里带的转发记录：各请求的状态码（最后 20 个）、上游中途断了几次和最后一次的说明、最后一次系统提示的字数。
 * 拿不到这一轮的转发记录时为 null；开了转发、一个请求都没发时各项是空的。说明里的 key 转发记录时已经换掉。
 */
function forwardFacts(forward) {
    if (forward === undefined || forward === null) return null
    return { statuses: forward.statuses.slice(-20), broken: forward.broken, lastBroken: forward.lastBroken, systemChars: forward.systemChars }
}

/** 失败的类别对应给 DSH 的状态码（只有闸门两类要）。 */
function statusOf(code) {
    if (code === USAGE_LIMIT) return { status: 429 }
    if (code === ACCOUNT_UNAVAILABLE) return { status: 403 }
    return undefined
}

/** 本轮可交给 agy 的附件路径。取真实的可读文件，供提示和钩子使用同一份结果。 */
async function readableImagePaths(messages, imagePath) {
    const refs = new Set()
    for (const message of messages) {
        for (const block of message.content ?? []) {
            if (block.type === 'image' && block.offloaded !== true && block.attachment) refs.add(block.attachment)
        }
    }
    const paths = new Map()
    await Promise.all([...refs].map(async ref => {
        try {
            const path = imagePath?.(ref)
            if (typeof path !== 'string' || !isAbsolute(path)) return
            const canonical = await realpath(path)
            if (!(await stat(canonical)).isFile()) return
            await access(canonical, constants.R_OK)
            paths.set(ref, canonical)
        } catch {
            // 渲染这张图片时告知模型和报告出口。
        }
    }))
    return paths
}

export class CliAdapter extends LlmAdapter {
    /**
     * @param config - 插件配置（`config.js` 的 `Config`）。
     * @param deps - 宿主给的服务，见 `index.js`：`ready`（打开存储域）、`store`、`forwarder`、`hooks`（`run`、`beginTurn`、`bindTurn`、`abandonTurn`、`segments`、`SENTINEL`）、`turns.open`、`endpoint`（`open`、
     *   `close`）、`segments`（`open`、`changes`）、`classify`、`preview`、`sourceAudience`、`attachments`、`imagePath`、`handoffOpening`、`readText`、
     *   `effortOf`、`cwdOf`、`defaultCwd`、`policyOf`、`jobs`、`capacity`、`verify`、`dataRoot`、`node`、`hookScript`、`gitConfig`、`baseEnv`、
     *   `quotaStore`、`mainSessionId`、`timezone`、`roleOf`、`wake`、`agentOf`、`deliver`、`speaker`、`sessionState`、`report`、`logger`、`now`、`subagentAllowed`（核心工具查询）。
     */
    /** 当前是否用 agy 自身缓存的个人账号登录（不经 DSH 模型转发、不设 API key）。 */
    get isAccount() {
        return this.config.drivers.agy.auth === 'account'
    }

    /** 声明与真实启动共用环境来源及计划；策略错误交核心查询出口，不伪造空请求。 */
    resourceGuard(sessionId) {
        const deps = this.deps
        const policy = deps.policyOf(sessionId)
        const platform = deps.platform ?? process.platform
        const agyConfig = this.config.drivers.agy
        const plan = planAgyEnv(deps.baseEnv(), policy.env ?? {}, {
            home: sessionHome(deps.dataRoot, sessionId),
            gitConfig: deps.gitConfig,
            platform,
            auth: agyConfig.auth,
            driverEnv: agyConfig.env ?? {},
        })
        return { processTreeMemoryLimit: platform === 'win32', sessionMemoryLimit: platform === 'win32', sessionEnv: plan.sessionEnv }
    }

    constructor(config, deps) {
        super()
        this.config = config
        this.deps = deps
        this.now = deps.now ?? Date.now
        this.serial = createSerial()
        this.ledger = createTurnLedger()
        this.poolFallback = { gemini: emptyPoolState(), claude: emptyPoolState() }
        this.sessionFallback = new Map()
        this.quotaWatcher = createQuotaWatcher({
            thresholdPct: () => this.config.drivers.agy.quotaAlertRemainingPct,
            checkMinutes: () => this.config.drivers.agy.quotaCheckMinutes,
            query: deps.queryQuota,
            alert: deps.alertQuota,
            timezone: () => deps.timezone?.() || 'Asia/Shanghai',
            now: this.now,
            logger: deps.logger,
        })
        /** 同一实际子代理、同一工具跨轮只报告首次拒绝。 */
        this.subagentWriteDenied = new Set()
        /** 钩子令牌 → 这一轮的 `{ hooks, emit }`：`/cli-hooks` 按令牌找到这一轮。 */
        this.turns = new Map()
        this.steerShown = new Map()
        this.activeSteer = new Map()
        this.pendingAcks = new Map()
        /** 会话 → 在跑的这一轮 `{ handle, startedAt, lastOutputAt }`。 */
        this.running = new Map()
        /** 在跑的辅助请求的进程：关闭时一起停。 */
        this.helpers = new Set()
        this.closed = false
        this.quota = new QuotaGate({ probeMinutes: config.probeMinutes, usageQuery: false, usagePollMinutes: 0 }, {
            category: EXECUTOR,
            product: config.drivers.agy.auth === 'account' ? 'Antigravity（agy 账号）' : 'Gemini API',
            load: () => deps.quotaStore?.load(),
            save: record => deps.quotaStore?.save(record),
            probe: () => this.probeQuota(),
            mainSessionId: () => deps.mainSessionId?.(),
            timezone: () => deps.timezone?.(),
            roleOf: sessionId => deps.roleOf?.(sessionId),
            wake: deps.wake,
            sessionState: deps.sessionState,
            report: deps.report,
            logger: deps.logger,
        })
        this.retryPolicy = resolveRetryPolicy({
            mode: 'normal',
            maxRetries: config.retry.maxRetries,
            retryableCodes: [...RETRYABLE_CODES],
            backoff: { initialDelayMs: config.retry.initialSeconds * 1000, maxDelayMs: config.retry.maxMinutes * 60_000 },
        }, 'galatea-cli.retry')
    }

    fallbackTargetFor(model) {
        if (!this.isAccount) return null
        const pool = poolOfModel(model)
        if (pool === null) return null
        const { fallbackModel, claudeFallbackModel } = this.config.drivers.agy
        const target = pool === 'gemini' ? fallbackModel : claudeFallbackModel
        return target && target !== model && poolOfModel(target) === otherPool(pool) ? target : null
    }

    canFallback(model) {
        return this.fallbackTargetFor(model) !== null
    }

    otherPoolExhaustedNow(model) {
        const other = otherPool(poolOfModel(model))
        if (other === null) return false
        const state = this.poolFallback[other]
        return state.active && (this.now() < state.retryAt || state.probing)
    }

    /** 当前池报额度耗尽，另一池也耗尽时关闭全局闸门。 */
    shouldCloseGateForUsage(model, { provedBoth = false } = {}) {
        if (!this.isAccount) return true
        const other = otherPool(poolOfModel(model))
        return other !== null && this.poolFallback[other].active && (provedBoth || this.now() < this.poolFallback[other].retryAt)
    }

    closeGateForFailure(model, gate, options) {
        const closeGate = gate !== null && (gate.cause !== 'usage' || this.shouldCloseGateForUsage(model, options))
        if (!closeGate) return false
        let resetsAt = gate.resetsAt
        if (this.isAccount && gate.cause === 'usage') {
            const now = this.now()
            const resetTimes = [gate.resetsAt, ...Object.values(this.poolFallback).map(state => state.resetsAt)]
                .filter(at => Number.isFinite(at) && at > now)
            resetsAt = resetTimes.length > 0 ? Math.min(...resetTimes) : null
        }
        this.quota.close({ cause: gate.cause, reason: gate.reason, resetsAt, model: this.config.drivers.agy.probeModel })
        return true
    }

    /** 账号模式下每轮结束后后台节流顺手查一次 `/quota`，剩 ≤5% 时提醒中枢（不挡本轮返回）。 */
    scheduleQuotaCheck(options = {}) {
        if (!this.isAccount || this.closed || typeof this.deps.queryQuota !== 'function') return
        this.quotaWatcher.maybeCheck(options)
    }

    activateFallback(model, failure) {
        const pool = poolOfModel(model)
        if (pool === null) return
        const state = this.poolFallback[pool]
        const now = this.now()
        const cooldownMs = this.config.drivers.agy.fallbackCooldownMinutes * 60_000
        const resetsAt = Number.isFinite(failure.gate?.resetsAt) && failure.gate.resetsAt > now ? failure.gate.resetsAt : null
        Object.assign(state, {
            active: true,
            since: state.since ?? now,
            updatedAt: now,
            resetsAt,
            retryAt: resetsAt !== null ? resetsAt + 30_000 : now + cooldownMs,
            reason: failure.gate.reason,
        })
    }

    clearPoolFallback(pool) {
        this.poolFallback[pool] = emptyPoolState()
    }

    clearPoolFallbackIfUnchanged(pool, startedAt) {
        const state = this.poolFallback[pool]
        if (state.active && (state.updatedAt === null || startedAt >= state.updatedAt)) this.clearPoolFallback(pool)
    }

    syncPoolsFromQuota(result) {
        if (!this.isAccount || !result.ok) return
        const now = this.now()
        for (const [pool, state] of Object.entries(this.poolFallback)) {
            const windows = result.entries.filter(entry => entry.poolKey === pool)
            if (windows.length === 0) continue
            const blocked = windows.filter(entry => entry.remainingPct <= 0)
            if (blocked.length === 0) {
                this.clearPoolFallback(pool)
                continue
            }
            const maxReset = blocked.every(entry => entry.resetsAt !== null) ? Math.max(...blocked.map(entry => entry.resetsAt)) : null
            const resetsAt = maxReset !== null && maxReset > now ? maxReset : null
            const retryAt = resetsAt !== null
                ? resetsAt + 30_000
                : (state.retryAt !== null && state.retryAt > now ? state.retryAt : now + this.config.drivers.agy.fallbackCooldownMinutes * 60_000)
            Object.assign(state, {
                active: true,
                since: state.since ?? now,
                updatedAt: now,
                resetsAt,
                retryAt,
                reason: blocked.map(entry => `${entry.poolLabel}${entry.windowLabel} 0%`).join('、'),
            })
        }
    }

    async noteModelSwitch(sessionId, fromModel, toModel, recovered) {
        const kind = recovered ? 'cli/model-fallback-recovered' : 'cli/model-fallback'
        const text = NOTE_LEAD + (recovered
            ? `Antigravity 的 ${toModel} 额度已恢复，本会话已自动切回原模型继续执行。`
            : `Antigravity 的 ${fromModel} 额度耗尽，本会话已自动切换至同账号的 ${toModel} 继续执行，待额度恢复后将自动切回。`)
        this.deps.report?.(kind, { sessionId, text, data: { fromModel, toModel } })
        try {
            const result = await this.deps.noteSwitch?.(sessionId, { key: randomUUID(), text })
            if (result?.status === 'unavailable' || result?.status === 'unknown') throw new Error(result.reason)
        } catch (error) {
            this.deps.logger?.warn?.(`galatea-cli: ${sessionId} 写模型切换提示失败：${describeError(error)}`)
        }
    }

    providerInfo(provider) {
        return { id: provider, name: this.isAccount ? 'Antigravity（经 agy）' : 'Gemini（经 agy）' }
    }

    providerRetryPolicy() {
        return this.retryPolicy
    }

    /** CLI 模型通过只读附件路径调用 read_file 查看图片。 */
    listModels(provider) {
        return Promise.resolve(agyModelsOf(this.config.drivers.agy).map(model => ({ provider, id: model.id, name: model.name, inputModalities: ['text', 'image'] })))
    }

    resolveModel(provider, model) {
        const known = agyModelsOf(this.config.drivers.agy).find(entry => entry.id === model)
        return Promise.resolve({
            provider,
            id: model,
            name: known?.name ?? model,
            inputModalities: ['text', 'image'],
            context: { contextWindow: this.config.contextWindow },
        })
    }

    async *stream(options) {
        if (this.closed) throw new LlmError('CLI 提供方已关闭', 'CLI_CLOSED')
        const helper = options.purpose !== undefined || options.sessionId === undefined
        const sessionId = helper ? null : String(options.sessionId)
        // 在首次 await 前捕获这次请求所属的 DSH 轮，不能等排队结束再查。
        const opened = helper ? null : this.deps.turns?.open(sessionId)
        const dshTurn = opened === null || opened === undefined ? null : { ...opened }
        const tagInfo = new Map()
        let completed
        // 存储域首次请求时才打开：执行绑定和闸门记录都在里面。
        await this.deps.ready?.()
        await this.quota.load()
        if (helper) {
            yield* await this.helper(options)
            return
        }
        // 每段交给 DSH 的都是模型原文；定稿显示段只在成功收尾时由共用流外壳追加。
        const feed = taggedFeed()
        const run = this.serial(sessionId, () => this.converse(sessionId, options, item => feed.push(item), { dshTurn, tagInfo })).then(
            (outcome) => {
                completed = outcome
                this.quota.turnFinished(sessionId, true)
                return outcome
            },
            (error) => {
                this.quota.turnFinished(sessionId, false)
                // 这一轮失败或中止：说不准 agy 有没有答完轮中交过去的话，不再记着，之后照新输入交（多交一次比丢好）。
                this.steerShown.delete(sessionId)
                throw error
            },
        )
        run.then(() => feed.close(), () => feed.close())
        const requestTail = options.messages.at(-1)?.id ?? null
        yield* streamText({
            feed, run, tagInfo,
            tail: (outcome) => { completed = outcome; return null },
            display: outcome => {
                if (options.signal?.aborted) return null
                const selected = outcome.candidates?.at(-1)
                const decision = selected?.record?.decision
                if (!decision) return null
                if (outcome.pieces.some(item => tagInfo.get(item.tag)?.role === 'display' && tagInfo.get(item.tag)?.hookTurn === selected.hookTurn)) return null
                const text = decision.withheld ? decision.policy.withheldNotice : decision.text
                const lastModel = outcome.pieces.findLast(item => tagInfo.get(item.tag)?.role !== 'display')
                if (!decision.withheld && text === (lastModel?.text ?? '')) return null
                const item = { text, tag: randomUUID() }
                tagInfo.set(item.tag, { role: 'display', hookTurn: selected.hookTurn })
                outcome.pieces.push(item)
                outcome.text = outcome.pieces.map(piece => piece.text).join('\n\n')
                return item
            },
            complete: async mapping => {
                const pieces = mapping.map(({ piece, tag, ...info }) => ({ piece, ...info, ...tagInfo.get(tag) }))
                if (completed) {
                    const byTag = new Map(completed.pieces.map(item => [item.tag, item]))
                    completed.pieces = mapping.map(({ tag }) => byTag.get(tag) ?? { text: '', tag })
                    completed.text = completed.pieces.map(item => item.text).join('\n\n')
                    completed.tags = mapping.map(({ tag }, index) => {
                        const { piece, ...info } = pieces[index]
                        return [tag, info]
                    })
                    this.ledger.amend(sessionId, { requestTail, outcome: completed })
                }
                if (dshTurn !== null) await this.deps.hooks.segments(sessionId, { ...dshTurn, pieces })
            },
        })
    }

    /**
     * 一轮：拆分、判断交不交、跑 agy、收尾。`onText` 收到这一轮依次写下的各段文字。
     * @param retried - 续接的对话找不到、已经从头交接重来过一次。
     */
    async converse(sessionId, options, onText, { retried = false, dshTurn = null, tagInfo = new Map() } = {}) {
        const stored = this.deps.store.binding(sessionId)
        // 换了驱动（以后的 cli-codex）或换了鉴权方式（api-key <-> account）：旧对话编号作废，按从头交接开新对话。
        const currentAuth = this.config.drivers.agy.auth ?? 'api-key'
        const own = stored?.driver === DRIVER && (stored.auth ?? 'api-key') === currentAuth ? stored : null
        if (own === null || own.conversationId === null || own.handoff) this.invalidateSteer(sessionId)
        const pinned = await this.deps.verify()
        if (!pinned.ok) throw new LlmError(pinned.reason, CODES.CLI_VERSION)
        const route = options.provider
        const handoffChars = this.config.handoffChars > 0 ? this.config.handoffChars : undefined
        const imagePaths = await readableImagePaths(options.messages, this.deps.imagePath)
        const resolveImagePath = ref => imagePaths.get(ref)
        const missingImages = new Set()
        const onMissingImage = (block, reason) => {
            if (missingImages.has(block)) return
            missingImages.add(block)
            this.deps.report?.('cli/image-unavailable', {
                sessionId,
                text: `图片附件读取失败：${reason}`,
                data: { attachmentId: block.attachment?.attachmentId, reason },
            })
        }
        const judged = {
            resolve: this.deps.resolve,
            formatImage: block => imageLine(block, resolveImagePath, onMissingImage),
            ...this.deps.classify === undefined ? {} : { classify: this.deps.classify },
            ...this.deps.sourceAudience === undefined ? {} : { audience: this.deps.sourceAudience },
        }
        const lastMessageId = own?.lastMessageId ?? null
        const shown = message => this.steerShown.get(sessionId)?.has(String(message.id)) === true
        const planInput = (lastId, knownBoundary = null) =>
            planTurn(options.messages, { route, lastMessageId: lastId, knownBoundary, handoffChars, shown, ...judged })
        const planned = planInput(lastMessageId, own?.knownBoundary)
        const requestTail = options.messages.at(-1)?.id ?? null
        const decision = this.ledger.decide(sessionId, {
            plan: planned,
            requestTail,
            lastMessageId,
            conversationId: own?.conversationId ?? null,
            handoff: own?.handoff ?? null,
            replan: () => planInput(null),
        })
        if (decision.kind === 'replay') {
            if (options.signal?.aborted) throw options.signal.reason ?? new LlmError('这一轮已停止', 'CLI_ABORTED')
            const outcome = decision.outcome
            for (const candidate of outcome.candidates ?? []) {
                if (dshTurn === null) continue
                const bindOptions = { role: candidate.role, turn: dshTurn.turn }
                if (candidate.record !== undefined && candidate.record !== null) bindOptions.record = candidate.record
                if (candidate.lostKey !== undefined) bindOptions.lostKey = candidate.lostKey
                await this.deps.hooks.bindTurn(sessionId, candidate.hookTurn, bindOptions)
            }
            for (const [tag, info] of outcome.tags ?? []) tagInfo.set(tag, { ...info })
            for (const item of outcome.pieces ?? []) onText(item)
            return outcome
        }
        if (decision.kind === 'none') throw new LlmError('没有新的用户输入可交给 agy', 'CLI_NO_INPUT')
        let plan = decision.plan
        const pieces = []
        const emit = (text, tag = randomUUID()) => {
            const item = { text, tag }
            pieces.push(item)
            onText(item)
        }
        const finish = outcome => {
            const completed = this.ledger.finish(sessionId, {
                plan, requestTail, pieces,
                outcome: {
                    ...outcome,
                    candidates: outcome.candidates ?? [],
                    tags: [...tagInfo].map(([tag, info]) => [tag, { ...info }]),
                },
            })
            this.forgetShown(sessionId, plan.promptIds)
            return completed
        }

        if (plan.promptIds.length > 0 && plan.promptBlocks.length === 0 && options.messages.some(shown)) {
            plan = { ...plan, lastMessageId: plan.lastInputId }
            await this.writeBindingAndResolveTimeout(sessionId, stored, { lastMessageId: plan.lastInputId })
            const tag = randomUUID()
            tagInfo.set(tag, { role: 'input-consumed', hookTurn: null })
            emit('', tag)
            return finish({ text: '', usage: undefined })
        }

        // 整条是压缩命令：不交给 agy（它可能当成自己的斜杠命令），直接回一句。
        if (decision.kind === 'send' && isCompactCommand(plan)) {
            await this.writeBindingAndResolveTimeout(sessionId, stored, { lastMessageId: plan.lastMessageId })
            const tag = randomUUID()
            tagInfo.set(tag, { role: 'answer', hookTurn: null })
            emit(COMPACT_REPLY, tag)
            return finish({ text: COMPACT_REPLY, usage: undefined })
        }

        // 闸门关着：不交给 agy，也不记“已交到哪一条”，积压的输入原样留在 DSH，恢复后一起带上。
        if (this.quota.limited()) {
            this.quota.reject(sessionId, {
                pending: plan.promptIds.length, sources: plan.sources, userInput: plan.userInput, userInputIds: plan.userInputIds,
            })
            throw this.gateError()
        }
        this.quota.turnStarted(sessionId, plan.prompt)
        if (plan.promptBlocks.length > 0) this.quota.turnCarries(sessionId)

        const primaryPool = poolOfModel(options.model)
        const target = this.fallbackTargetFor(options.model)
        const primaryState = primaryPool ? this.poolFallback[primaryPool] : null
        const probing = target !== null && primaryState !== null && primaryState.active && !primaryState.probing && this.now() >= primaryState.retryAt
        let model = target !== null && primaryState?.active && !probing ? target : options.model
        const turnOptions = {
            stored, own, plan, reask: decision.kind === 'reask', options, emit, pieces, version: pinned.version, dshTurn, tagInfo,
            imagePaths, onMissingImage,
        }
        let outcome
        if (probing) primaryState.probing = true
        let startedAt = this.now()
        try {
            outcome = await this.runTurn(sessionId, { ...turnOptions, model })
        } finally {
            if (probing) primaryState.probing = false
        }
        if (outcome.quotaExhausted) {
            let attempt = outcome.quotaExhausted
            if (attempt.conversationId === null) {
                const hadShown = this.steerShown.get(sessionId)?.size > 0
                this.invalidateSteer(sessionId)
                if (hadShown) {
                    plan = planInput(null)
                    attempt = { ...attempt, input: undefined }
                }
            }
            model = attempt.target
            startedAt = this.now()
            outcome = await this.runTurn(sessionId, {
                ...turnOptions,
                stored: this.deps.store.binding(sessionId),
                plan,
                model,
                attempt,
            })
            // 原话已经入对话时，续接失效也不能从头重发。
            if (outcome.resumeMissing && attempt.conversationId !== null) {
                this.invalidateSteer(sessionId)
                throw new LlmError('agy 找不到已接收本轮输入的对话，无法切换模型继续', CODES.CLI_NOT_FOUND)
            }
        }
        if (outcome.resumeMissing === true) {
            this.invalidateSteer(sessionId)
            if (retried) throw new LlmError('agy 找不到要续接的对话，从头交接以后还是不行', CODES.CLI_NOT_FOUND)
            // 续接的对话找不到：重置绑定，这一批随全部历史重新交接（在同一次请求里，这一轮不算失败）。
            this.deps.logger?.warn?.(`galatea-cli: ${sessionId} 续接 ${own?.conversationId} 找不到，改为新对话从头交接`)
            this.ledger.forget(sessionId)
            await this.writeBinding(sessionId, this.deps.store.binding(sessionId), { conversationId: null, lastMessageId: null, knownBoundary: null, runningSince: null })
            return await this.converse(sessionId, options, onText, { retried: true, dshTurn, tagInfo })
        }
        const ranPool = poolOfModel(model)
        if (ranPool) this.clearPoolFallbackIfUnchanged(ranPool, startedAt)
        if (model === options.model && this.sessionFallback.has(sessionId)) {
            const previous = this.sessionFallback.get(sessionId)
            this.sessionFallback.delete(sessionId)
            if (previous.fromModel === options.model) await this.noteModelSwitch(sessionId, previous.toModel, options.model, true)
        }
        this.scheduleQuotaCheck()
        return finish(outcome)
    }

    /**
     * 跑一个 agy 进程。成功时交回 `{ text, usage }`，找不到对话时交回 `{ resumeMissing: true }`，
     * 可回退的 Gemini 硬配额错误交回 `{ quotaExhausted }`，其余失败抛 `LlmError`。
     */
    async runTurn(sessionId, {
        stored, own, plan, reask, options, emit, pieces, version, dshTurn = null, tagInfo = new Map(), model = options.model, attempt,
        imagePaths = new Map(), onMissingImage,
    }) {
        const deps = this.deps
        const agyConfig = this.config.drivers.agy
        const isAccount = agyConfig.auth === 'account'
        const continuing = attempt !== undefined && attempt.conversationId !== null
        const pendingHandoff = continuing ? null : (own?.handoff ?? null)
        const rebuilding = attempt !== undefined && !continuing && attempt.input === undefined
        const buildInput = attempt === undefined || rebuilding
        const fresh = !continuing && (rebuilding || own === null || own.conversationId === null || pendingHandoff !== null)
        const resumeId = continuing ? attempt.conversationId : (fresh ? null : own.conversationId)
        const conversationKey = (rebuilding ? undefined : attempt?.conversationKey) ?? (fresh ? randomUUID() : own.conversationKey)
        const epoch = (rebuilding ? undefined : attempt?.epoch) ?? ((own?.usage?.epoch ?? 0) + (fresh ? 1 : 0))
        const firstPiece = pieces.length

        // 消息编号等 agy 读到消息、开起对话（读到 init）才记：之后失败也不退回，消息可能已经在 agy 自己的记录里、执行了一半；
        // 在那之前出的事（排队时停止、起不来、内存助手不在等）agy 没收到，下次原样重发。补问不动它。
        const previous = own?.lastMessageId ?? null
        // 工作目录读取可能依赖宿主状态，放在开钩子轮之前，避免失败时留下未结算轮。
        const cwd = deps.cwdOf(sessionId) ?? deps.defaultCwd
        const home = typeof deps.dataRoot === 'string' && deps.dataRoot !== '' ? sessionHome(deps.dataRoot, sessionId) : undefined
        // 开钩子轮后立即声明归属；登记失败只报告，不阻断用户这一轮。
        const turn = deps.hooks.beginTurn(sessionId)
        if (dshTurn !== null) {
            try {
                await deps.hooks.bindTurn(sessionId, turn, { role: 'answer', turn: dshTurn.turn })
            } catch (error) {
                deps.hooks.failed('turnEnd', { sessionId, executor: EXECUTOR, stage: 'adapter', error, turn })
            }
        } else {
            try {
                await deps.hooks.abandonTurn(sessionId, turn, 'no-dsh-turn')
            } catch (error) {
                deps.hooks.failed('turnEnd', { sessionId, executor: EXECUTOR, stage: 'adapter', error, turn })
            }
        }
        let handle = null
        let resumeMissing = false
        let release = () => {}
        const tokens = []
        let hookToken = null
        let modelToken = null
        const turnHooks = { current: null }
        let allowedSkillRoots = []
        const allowedImagePaths = new Set(imagePaths.values())
        const entry = { sessionId, hooks: null, stopping: false }
        const reader = createEventReader({
            now: this.now,
            onInit: (conversationId) => {
                if (resumeId !== null && conversationId !== resumeId) {
                    resumeMissing = true
                    entry.stopping = true
                    this.invalidateSteer(sessionId)
                    handle?.stop('resume-mismatch')
                    return
                }
                if (conversationId === null) return
                initWrite = this.writeBinding(sessionId, this.deps.store.binding(sessionId), {
                    conversationId,
                    runningSince: this.now(),
                    ...continuing ? {} : { lastMessageId: reask ? previous : messageIdToSave({ plan, previous, handoff: pendingHandoff, delivered: true, opened: true }) },
                    ...pendingHandoff === null ? {} : { handoff: null },
                }).catch(error => deps.logger?.warn?.(`galatea-cli: ${sessionId} 记对话编号失败：${describeError(error)}`))
            },
            onText: ({ stepIndex, text }) => {
                if (resumeMissing) return
                const tag = randomUUID()
                tagInfo.set(tag, { role: 'answer', hookTurn: turn })
                emit(turnHooks.current.mapText({ stepIndex, text, tag }), tag)
            },
            onToolDone: step => turnHooks.current.toolDone(step),
            onSubagent: step => turnHooks.current?.subagentDone(step),
            onModelCall: call => turnHooks.current.noteModelCall(call),
            onNoise: line => deps.logger?.debug?.(`galatea-cli: ${sessionId} agy 输出了不是事件的一行：${String(line).slice(0, 200)}`),
        })
        turnHooks.current = createTurnHooks({
            sessionId, turn, cwd, home, platform: deps.platform, origin: 'request',
            takeSteer: () => this.takeSteer(sessionId, hookToken),
            waitingBackground: (waiting) => {
                const state = this.activeSteer.get(sessionId)
                if (state?.hookToken === hookToken) state.waitingBackground = waiting
            },
            closeSteer: () => {
                const state = this.activeSteer.get(sessionId)
                if (state?.hookToken !== hookToken) return
                state.steerable = false
                for (const message of state.pending.splice(0)) {
                    const id = String(message.id)
                    state.acceptedIds.delete(id)
                    state.deferredIds.add(id)
                }
            },
            allowedSkillRoots: () => allowedSkillRoots,
            allowedImagePaths: () => allowedImagePaths,
            run: (event, value) => deps.hooks.run(event, value),
            subagentAllowed: deps.subagentAllowed,
            subagentWriteDenied: this.subagentWriteDenied,
            failed: (event, detail) => deps.hooks.failed(event, detail),
            reader,
            drained: () => handle?.drained() ?? Promise.resolve(),
            onUnknownTool: name => deps.report?.('cli/unknown-tool', { sessionId, text: `agy 调了对照表里没有的工具 ${name}，这一轮拒了它；版本核对时补进对照表`, data: { tool: name, version } }),
            report: (kind, detail) => deps.report?.(kind, detail),
            sentinel: deps.hooks.SENTINEL,
        })
        let settled = false
        const updateRoles = () => {
            for (const [tag, role] of turnHooks.current.roles()) tagInfo.set(tag, { role, hookTurn: turn })
        }
        const record = part => {
            updateRoles()
            return turnHooks.current.record({ ...part, final: pieces.length > firstPiece ? pieces.at(-1).text : '', contextTokens: reader.contextTokens() })
        }
        const settleOnce = part => {
            if (settled) return
            settled = true
            return this.settle(sessionId, turn, record(part))
        }
        let initWrite = Promise.resolve()
        let live = null
        let timeoutResume = null
        try {
            if ((stored?.consecutiveTimeouts ?? 0) >= this.config.maxTimeoutResumes && this.hasTimeoutRecoveryInput(plan.promptMessages)) {
                await this.writeBindingAndResolveTimeout(sessionId, stored, {})
            }
            live = { startedAt: this.now(), lastOutputAt: this.now(), handle: null }
            // 这一轮的消息：系统转交的几样放在用户的话前面。
            const started = buildInput
                ? (await this.runHook('turnStart', { sessionId, turn: dshTurn?.turn, messages: reask ? [] : plan.promptMessages, prompt: reask ? REASK_PROMPT : plan.prompt, origin: 'request' })).context
                : undefined
            const attachments = buildInput ? ((await deps.attachments?.(sessionId)) ?? []).map(item => item.text) : []
            const handoffText = buildInput && pendingHandoff !== null ? await this.handoffBlock(sessionId, pendingHandoff, plan.promptIds) : ''

            await this.writeBinding(sessionId, stored, {
                driver: DRIVER,
                auth: agyConfig.auth ?? 'api-key',
                conversationKey,
                conversationId: resumeId,
                ...own === null && attempt === undefined ? { lastMessageId: null, handoff: null, knownBoundary: null, usage: null } : {},
            })

            const claimed = dshTurn === null ? null : deps.capacity.claimTurn?.(sessionId, dshTurn.turn)
            release = claimed ?? await deps.capacity.acquire(sessionId, {
                signal: options.signal,
                bypassSlots: deps.roleOf?.(sessionId) === 'hub',
            })
            // 排队、等内存可能等很久：这期间插件关了、或者别的会话把闸门关了，就不起进程。
            if (this.closed) throw new LlmError('CLI 提供方已关闭', 'CLI_CLOSED')
            if (this.quota.limited()) {
                this.quota.reject(sessionId, {
                    pending: plan.promptIds.length, sources: plan.sources, userInput: plan.userInput, userInputIds: plan.userInputIds,
                })
                throw this.gateError()
            }

            // 拿到进程位并确认可跑后再读段落，避免排队取消或被闸门拒掉时提前消费 segments.changes。
            let entries = []
            let notes = []
            if (buildInput) {
                if (fresh) {
                    entries = await deps.segments.open(conversationKey, sessionId)
                } else if (isAccount) {
                    const changed = await deps.segments.changes(conversationKey, sessionId, { inPrompt: false })
                    notes = Array.isArray(changed) ? changed : (changed?.notes ?? [])
                } else {
                    const changed = await deps.segments.changes(conversationKey, sessionId, { inPrompt: true })
                    entries = changed.current
                    notes = changed.notes
                }
                if ((fresh || !isAccount) && (!Array.isArray(entries) || entries.length === 0)) {
                    deps.report?.('cli/opening-empty', { sessionId, text: `会话 ${sessionId} 这一轮没有任何开头上下文（人格、记忆等一段都没有），agy 只拿到产品说明` })
                }
            }
            const effort = await deps.effortOf(sessionId)
            const actualModel = agyModel(model, effort, agyModelsOf(agyConfig))
            // 同一对话只发续跑提示；init 前没有跳过旧插话时可复用原输入。
            const input = continuing ? userText({ reask: fallbackContinuation(attempt.model, actualModel) }) : (attempt?.input ?? userText({
                blocks: plan.promptBlocks,
                reask: reask ? REASK_PROMPT : undefined,
                opening: isAccount && fresh ? systemText(entries, { inPrompt: false }) : '',
                attachments,
                started: typeof started === 'string' ? started : '',
                notes,
                handoff: handoffText,
                history: plan.handoff,
                imagePath: ref => imagePaths.get(ref),
                onMissingImage,
            }))
            const mcp = await deps.endpoint.open(sessionId, { guarded: EXECUTOR, instructions: CLI_INSTRUCTIONS })
            tokens.push(mcp.token)
            const hook = await deps.endpoint.open(sessionId, { scope: 'cli-hooks' })
            tokens.push(hook.token)
            hookToken = hook.token
            let baseUrl
            if (!isAccount) {
                const model = await deps.endpoint.open(sessionId, { scope: 'gemini' })
                tokens.push(model.token)
                modelToken = model.token
                deps.forwarder.open(model.token, { sessionId, driver: DRIVER, version, opening: systemText(entries), helper: false })
                baseUrl = `${model.url}/${model.token}`
            }

            let hooks
            try {
                hooks = hooksConfig(event => hookCommand({ node: deps.node, script: deps.hookScript, driver: DRIVER, event }))
            } catch (error) {
                deps.report?.('cli/hook-path', { sessionId, text: `钩子命令拼不出来：${describeError(error)}` })
                throw new LlmError(`agy 的钩子命令拼不出来，这一轮不跑：${describeError(error)}`, CODES.CLI_TURN_FAILED)
            }
            const policy = deps.policyOf(sessionId) ?? {}
            const skills = await resolveSessionSkills(this.config.skillsDir, policy.skills, { logger: deps.logger })
            allowedSkillRoots = skills.roots
            await writeHome(home, {
                hooks,
                mcpUrl: mcp.url,
                mcpToken: mcp.token,
                auth: agyConfig.auth,
                extraMcpServers: deps.sessionMcpServers?.(sessionId) ?? {},
                skillEntries: skills.entries,
            })

            const env = agyEnv(deps.baseEnv(), {
                requested: policy.env ?? {},
                driverEnv: agyConfig.env ?? {},
                auth: agyConfig.auth,
                platform: deps.platform,
                home,
                gitConfig: deps.gitConfig,
                ...baseUrl === undefined ? {} : { baseUrl },
                hookUrl: hook.url,
                hookToken: hook.token,
                turn: String(turn),
            })
            const args = [
                '--input-format', 'stream-json', '--output-format', 'stream-json',
                '--model', actualModel,
                '--dangerously-skip-permissions',
                ...resumeId === null ? [] : ['--conversation', resumeId],
            ]
            let stderr = ''
            const onStderr = (line) => {
                stderr = `${stderr}${line}\n`.slice(-STDERR_LIMIT)
            }
            const simulated = this.canFallback(model)
                ? deps.simulateQuotaExhausted?.({ sessionId, model, conversationId: resumeId })
                : null
            let done
            if (simulated) {
                done = { exitCode: 1, stderr: simulated }
            } else {
                const spawn = await deps.jobs.prepare(sessionId, policy.memoryLimitMB ?? this.config.memoryMB, { stderr: onStderr })
                // 钩子身份已在建轮后创建；Stop 只更新 tag 身份，不再向模型流插说明块。
                entry.hooks = turnHooks.current
                this.turns.set(hook.token, entry)
                this.activeSteer.set(sessionId, {
                    hookToken, dshTurn, pending: [], waitingBackground: false,
                    steerable: dshTurn !== null && dshTurn.hidden !== true && dshTurn.compact !== true,
                    acceptedIds: new Set(), deferredIds: new Set(),
                })
                handle = startRun({
                    command: agyConfig.path,
                    args,
                    cwd,
                    env,
                    input,
                    spawn,
                    end: () => deps.jobs.end(sessionId),
                    onLine: (line) => {
                        live.lastOutputAt = this.now()
                        reader.push(line)
                    },
                    onStderr,
                    timeoutMs: this.config.turnMinutes * 60_000,
                    idleTimeoutMs: this.config.idleMinutes * 60_000,
                    probeProgress: async () => {
                        const at = await latestAgyProgress(home, reader.snapshot().conversationId)
                        live.lastOutputAt = Math.max(live.lastOutputAt, at)
                        return at
                    },
                    signal: options.signal,
                    now: this.now,
                })
                live.handle = handle
                this.running.set(sessionId, live)
                done = await handle.done
            }
            this.running.delete(sessionId)
            this.closeSteerTurn(sessionId, hook.token)
            hookToken = null
            const forward = modelToken === null ? undefined : deps.forwarder.close(modelToken)
            modelToken = null
            await initWrite
            const snapshot = reader.snapshot()

            if (resumeMissing) {
                settleOnce({ ok: false, error: '续接的对话找不到，从头交接重来' })
                return { resumeMissing: true }
            }

            if (done.stoppedBy === 'abort' || options.signal?.aborted) {
                await this.writeBinding(sessionId, deps.store.binding(sessionId), { runningSince: null })
                settleOnce({ ok: false, error: '用户停止' })
                throw options.signal?.reason ?? new LlmError('这一轮已停止', 'CLI_ABORTED')
            }

            let failure = classify({
                forward, exitCode: done.exitCode, result: snapshot.result, stderr: stderr || done.stderr || '',
                timedOut: timeoutKind(done.stoppedBy), idleMinutes: this.config.idleMinutes, turnMinutes: this.config.turnMinutes,
                version, answered: snapshot.answered, account: isAccount, knownModels: agyModelsOf(agyConfig), now: this.now,
            })
            if (done.spawnError !== undefined) {
                failure = { code: CODES.CLI_TURN_FAILED, reason: `agy 起不来：${done.spawnError}`, gate: null, recognized: true, detail: { spawnError: done.spawnError } }
            }
            if (failure !== null && failure.code === CODES.CLI_NOT_FOUND && resumeId !== null) {
                settleOnce({ ok: false, error: '续接的对话找不到，从头交接重来' })
                return { resumeMissing: true }
            }

            const patch = {
                runningSince: null,
                ...snapshot.conversationId === null ? {} : { conversationId: snapshot.conversationId },
            }
            if (failure !== null) {
                if (failure.code === USAGE_LIMIT) {
                    if (isAccount) this.activateFallback(model, failure)
                    this.scheduleQuotaCheck()
                }
                const target = failure.code === USAGE_LIMIT && attempt === undefined ? this.fallbackTargetFor(model) : null
                if (target !== null && !this.otherPoolExhaustedNow(model)) {
                    await this.writeBinding(sessionId, deps.store.binding(sessionId), patch)
                    await settleOnce({ ok: false, error: failure.reason })
                    return { quotaExhausted: {
                        conversationId: snapshot.conversationId,
                        conversationKey,
                        epoch,
                        input: snapshot.conversationId === null ? input : undefined,
                        model: actualModel,
                        outputTokens: snapshot.outputTokens,
                        target,
                    } }
                }
                const closeGate = this.closeGateForFailure(model, failure.gate, { provedBoth: attempt !== undefined })
                if (closeGate) {
                    this.quota.reject(sessionId, {
                        delivered: plan.promptIds.length, sources: plan.sources, userInput: plan.userInput, userInputIds: plan.userInputIds,
                    })
                }
                if (!failure.recognized) {
                    deps.report?.('cli/unrecognized-error', {
                        sessionId,
                        text: `agy 这一轮的失败认不出，按 ${failure.code} 处理：${String(failure.detail?.sample ?? '').slice(0, 300)}`,
                        data: { driver: DRIVER, version, status: failure.detail?.status ?? null, exitCode: done.exitCode, sample: String(failure.detail?.sample ?? '').slice(0, 300), forward: forwardFacts(forward) },
                    })
                }
                const current = deps.store.binding(sessionId)
                if (failure.code === CODES.CLI_TIMEOUT && !this.closed && RESUMABLE_ROLES.has(deps.roleOf?.(sessionId))) {
                    patch.consecutiveTimeouts = (current?.consecutiveTimeouts ?? 0) + 1
                }
                await this.writeBinding(sessionId, current, patch)
                if (patch.consecutiveTimeouts !== undefined) {
                    timeoutResume = { count: patch.consecutiveTimeouts, reason: failure.reason, turn: dshTurn?.turn ?? this.now() }
                }
                settleOnce({ ok: false, error: failure.reason })
                // 单池耗尽未关全局闸门时，不能抛 USAGE_LIMIT（否则渠道误以为闸门已接管积压而跳过失败通知）。
                const thrownCode = failure.code === USAGE_LIMIT && !closeGate ? CODES.CLI_TURN_FAILED : failure.code
                throw new LlmError(failure.reason, thrownCode, statusOf(thrownCode))
            }

            const contextTokens = reader.contextTokens()
            await this.writeBindingAndResolveTimeout(sessionId, deps.store.binding(sessionId), {
                ...patch,
                usage: { tokens: contextTokens, window: this.config.contextWindow, epoch },
            })
            this.quota.succeeded(sessionId, live.startedAt)
            if (model !== options.model && this.sessionFallback.get(sessionId)?.fromModel !== options.model) {
                this.sessionFallback.set(sessionId, { fromModel: options.model, toModel: actualModel, pool: poolOfModel(options.model), switchedAt: this.now() })
                await this.noteModelSwitch(sessionId, options.model, actualModel, false)
            }
            let replyRecord = null
            if (dshTurn !== null) {
                try {
                    replyRecord = (await deps.hooks.bindTurn(sessionId, turn, { role: 'answer', turn: dshTurn.turn }))?.record ?? null
                } catch (error) {
                    deps.hooks.failed('turnEnd', { sessionId, executor: EXECUTOR, stage: 'adapter', error, turn })
                }
            }
            settleOnce({ ok: true })
            const usage = turnUsage(snapshot)
            const priorOutputTokens = attempt?.outputTokens ?? 0
            const mergedUsage = usage !== undefined
                ? { ...usage, outputTokens: usage.outputTokens + priorOutputTokens }
                : (priorOutputTokens > 0 ? { inputTokens: 0, outputTokens: priorOutputTokens } : undefined)
            return { text: '', usage: mergedUsage, candidates: dshTurn === null ? [] : [{ hookTurn: turn, role: 'answer', record: replyRecord }] }
        } catch (error) {
            if (reader.snapshot().conversationId === null) this.invalidateSteer(sessionId)
            settleOnce({ ok: false, error: describeError(error) })
            throw error
        } finally {
            updateRoles()
            if (!settled) settleOnce({ ok: false, error: '这一轮提前退出，没有完成执行' })
            release()
            this.running.delete(sessionId)
            if (hookToken !== null) this.closeSteerTurn(sessionId, hookToken)
            if (modelToken !== null) deps.forwarder.close(modelToken)
            for (const token of tokens) {
                try {
                    deps.endpoint.close(token)
                } catch {
                    // 令牌关不掉只会多活到 Host 重启：授权表在内存里。
                }
            }
            if (timeoutResume !== null && !options.signal?.aborted && !this.closed) this.scheduleTimeoutResume(sessionId, timeoutResume)
        }
    }

    hasTimeoutRecoveryInput(messages) {
        const hub = this.deps.mainSessionId?.()
        return messages.some(message => {
            if (message.source?.kind === TIMEOUT_RESUME_SOURCE) return false
            const { speaker } = this.deps.resolve(message)
            if (speaker.kind === 'user') return true
            return hub != null && speaker.kind === 'session' && String(speaker.sessionId) === String(hub)
        })
    }

    async writeBindingAndResolveTimeout(sessionId, current, patch) {
        const reset = (current?.consecutiveTimeouts ?? 0) > 0
        await this.writeBinding(sessionId, current, { ...patch, ...(reset ? { consecutiveTimeouts: 0 } : {}) })
        if (reset) this.deps.report?.(TIMEOUT_CIRCUIT, { sessionId, data: { subject: sessionId, resolved: true } })
    }

    scheduleTimeoutResume(sessionId, { count, reason, turn }) {
        const { agentOf, deliver, report, speaker } = this.deps
        const limit = this.config.maxTimeoutResumes
        if (count >= limit) {
            report?.(TIMEOUT_CIRCUIT, {
                sessionId, text: `CLI 会话 ${sessionId} 已连续超时 ${count} 次，暂停自动续跑。最近一次：${reason}`,
                data: { subject: sessionId, persistent: true, count, reason },
            })
            return
        }
        const key = `cli-timeout-resume:${sessionId}:${turn}`
        const text = `${reason}。这是第 ${count}/${limit - 1} 次自动续跑。请先核对工作区改动、文件产物、后台任务和群消息，从断点继续，避免重复已完成的动作。`
        const reportFailure = failure => report?.('cli/timeout-resume-failed', {
            sessionId, text: `CLI 会话 ${sessionId} 的自动续跑投递失败：${failure}`,
            data: { subject: sessionId, count, key, reason: failure },
        })
        setImmediate(async () => {
            try {
                if (this.closed) return
                const agent = agentOf?.(sessionId)
                await agent?.whenIdle?.()
                if (this.closed) return
                const reply = typeof turn === 'number' ? await this.deps.routeOf?.(sessionId, turn).catch(() => null) : null
                const result = await deliver(sessionId, {
                    key, text, source: { kind: TIMEOUT_RESUME_SOURCE, form: 'notice', intent: 'prompt' }, speaker, wake: 'now',
                    ...reply ? { reply } : {},
                })
                if (result?.status === 'unavailable' || result?.status === 'unknown') reportFailure(result.reason ?? result.status)
            } catch (error) {
                reportFailure(describeError(error))
            }
        })
    }

    noteSteer(sessionId, message) {
        const state = this.activeSteer.get(sessionId)
        if (state === undefined) return false
        const id = String(message.id)
        const content = message.content ?? []
        if (!state.steerable || content.some(block => block?.type === 'image')
            || isCompactCommand({ commandText: commandTextOf(message, { resolve: this.deps.resolve }) })
            || textOf(content).length > HOOK_CONTEXT_CHARS) {
            state.deferredIds.add(id)
            return false
        }
        if (state.deferredIds.has(id)) return false
        if (state.acceptedIds.has(id)) return true
        state.pending.push(message)
        state.acceptedIds.add(id)
        return true
    }

    async takeSteer(sessionId, hookToken) {
        const state = this.activeSteer.get(sessionId)
        if (!state?.steerable || state.hookToken !== hookToken || state.pending.length === 0) return
        const pending = state.pending.splice(0)
        const pieces = []
        const messages = []
        let size = STEER_LEAD.length
        for (const message of pending) {
            const text = (await this.deps.preview?.(sessionId, message)) ?? textOf(message.content ?? [])
            if (size + 2 + text.length > HOOK_CONTEXT_CHARS) {
                const id = String(message.id)
                state.acceptedIds.delete(id)
                state.deferredIds.add(id)
                continue
            }
            size += 2 + text.length
            pieces.push(text)
            messages.push(message)
        }
        if (pieces.length === 0) return
        const text = [STEER_LEAD, ...pieces].join('\n\n')
        const { context } = await this.runHook('turnStart', {
            sessionId, prompt: pieces.join('\n\n'), origin: 'steer', turn: state.dshTurn?.turn, messages,
        })
        if (this.activeSteer.get(sessionId) !== state || !state.steerable) return
        const ackId = randomUUID()
        this.pendingAcks.set(ackId, { hookToken, sessionId, messageIds: messages.map(message => String(message.id)) })
        return { text: context && size + 2 + context.length <= HOOK_CONTEXT_CHARS ? `${text}\n\n${context}` : text, ackId }
    }

    ackSteer(hookToken, ackId) {
        const ack = this.pendingAcks.get(ackId)
        if (ack === undefined || ack.hookToken !== hookToken || !this.turns.has(hookToken)) return
        this.noteHookProgress(ack.sessionId)
        this.pendingAcks.delete(ackId)
        const shown = this.steerShown.get(ack.sessionId) ?? new Set()
        for (const id of ack.messageIds) shown.add(id)
        this.steerShown.set(ack.sessionId, shown)
    }

    steerSeen(sessionId) {
        return new Set(this.steerShown.get(String(sessionId)))
    }

    steerState(sessionId, messageId) {
        const state = this.activeSteer.get(sessionId)
        const id = String(messageId)
        if (state?.deferredIds.has(id)) return 'deferred'
        if (this.steerShown.get(sessionId)?.has(id) || state?.acceptedIds.has(id)) {
            return state?.waitingBackground ? 'waiting-background' : 'queued'
        }
        return 'deferred'
    }

    forgetShown(sessionId, messageIds) {
        const shown = this.steerShown.get(sessionId)
        if (shown === undefined) return
        for (const id of messageIds) shown.delete(String(id))
        if (shown.size === 0) this.steerShown.delete(sessionId)
    }

    invalidateSteer(sessionId) {
        this.steerShown.delete(sessionId)
        const state = this.activeSteer.get(sessionId)
        if (state !== undefined) {
            state.pending.length = 0
            state.steerable = false
        }
        for (const [id, ack] of this.pendingAcks) if (ack.sessionId === sessionId) this.pendingAcks.delete(id)
    }

    closeSteerTurn(sessionId, hookToken) {
        this.turns.delete(hookToken)
        if (this.activeSteer.get(sessionId)?.hookToken === hookToken) this.activeSteer.delete(sessionId)
        for (const [id, ack] of this.pendingAcks) if (ack.hookToken === hookToken) this.pendingAcks.delete(id)
    }

    /**
     * `/cli-hooks` 交来的一次钩子：按令牌找到这一轮，交给它翻译。这一轮已经结束（令牌作废）时工具调用一律拒。
     * 被一轮结束前的核对拦下时，只更新段身份，不改动交给 DSH 的模型原文。
     * @returns 写回 agy 标准输出的对象。
     */
    async hookEvent(token, { event, input }) {
        const entry = this.turns.get(token)
        if (entry === undefined) return event === 'PreToolUse' ? { decision: 'deny', reason: '这一轮已经结束，DSH 不认这个钩子了，这次工具调用先不执行。' } : {}
        if (entry.stopping === true) return event === 'PreToolUse' ? { decision: 'deny', reason: '这一轮正在停下，这次工具调用先不执行。' } : {}
        this.noteHookProgress(entry.sessionId)
        return await entry.hooks.handle(event, input) ?? {}
    }

    noteHookProgress(sessionId) {
        const live = this.running.get(sessionId)
        if (live === undefined) return
        live.lastOutputAt = this.now()
        live.handle?.touch?.(live.lastOutputAt)
    }

    /** 交 `turnSettled`：这一轮判过哪些由核心记着；出错不影响这一轮。 */
    settle(sessionId, turn, record) {
        return this.runHook('turnSettled', { sessionId, turn, record })
    }

    /** 调 `core.hooks`：外围出错交给核心统一报告和处置（工具调用前交回拒绝）。 */
    async runHook(event, input) {
        try {
            return (await this.deps.hooks.run(event, { executor: EXECUTOR, ...input })) ?? {}
        } catch (error) {
            return this.deps.hooks.failed(event, { sessionId: input?.sessionId, executor: EXECUTOR, stage: 'adapter', error })
        }
    }

    /** 改执行绑定：还没有绑定（或是别的驱动的）时补上驱动和对话键。 */
    writeBinding(sessionId, current, change) {
        const base = current === undefined || current === null || current.driver !== DRIVER
            ? { driver: DRIVER, conversationKey: change.conversationKey ?? randomUUID(), conversationId: null, handoff: null, knownBoundary: null, usage: null }
            : {}
        return this.deps.store.patch(sessionId, { ...base, ...change })
    }

    /** 交接文档放进新对话第一条消息的样子：上下文模块给的开头（带最近几轮原文），没有就只交文档本身。 */
    async handoffBlock(sessionId, path, promptIds = []) {
        const opening = await this.deps.handoffOpening?.(sessionId, path, { before: promptIds })
        if (typeof opening === 'string' && opening !== '') return opening
        try {
            return `（交接文档：${path}）\n\n${(await this.deps.readText(path)).trim()}`
        } catch (error) {
            return `（交接文档：${path}，读不到：${describeError(error)}）`
        }
    }

    /**
     * 交接换新对话（必备能力 `newConversation`）：核对交接文档，一接受就记下（之后 DSH 重启，下一条消息照样开新对话）。
     * CLI 的后台任务不跨轮，不用核对“还有没有在跑的后台任务”。
     */
    async handoff(sessionId, document, { onSwitched, ready } = {}) {
        if (typeof document !== 'string' || document.trim() === '') return { scheduled: false, reason: '没有给出交接文档的路径' }
        let text
        try {
            text = (await this.deps.readText(document)).trim()
        } catch (error) {
            return { scheduled: false, reason: `交接文档读不到：${describeError(error)}` }
        }
        if (text === '') return { scheduled: false, reason: '交接文档是空的' }
        await this.deps.ready?.()
        await this.writeBinding(sessionId, this.deps.store.binding(sessionId), { handoff: document })
        this.serial(sessionId, async () => {
            await Promise.resolve(ready).catch(() => {})
            this.invalidateSteer(sessionId)
            await this.writeBinding(sessionId, this.deps.store.binding(sessionId), { conversationId: null })
            try {
                onSwitched?.({ at: this.now() })
            } catch (error) {
                this.deps.logger?.warn?.(`galatea-cli: ${sessionId} 交接后的回调出错：${describeError(error)}`)
            }
        }).catch(error => this.deps.logger?.warn?.(`galatea-cli: ${sessionId} 交接失败：${describeError(error)}`))
        return { scheduled: true }
    }

    /** DSH 记录里落下的边界：是这段对话知道的内容就记下（可选能力 `boundary.landed`）。 */
    boundaryLanded(sessionId, { compactionId, kind, conversation } = {}) {
        return this.serial(sessionId, async () => {
            await this.deps.ready?.()
            const binding = this.deps.store.binding(sessionId)
            const mine = kind === 'handoff' || (typeof conversation === 'string' && conversation === binding?.conversationId)
            if (!mine || typeof compactionId !== 'string') return { known: false }
            await this.writeBinding(sessionId, binding, { knownBoundary: compactionId })
            return { known: true }
        })
    }

    /** 最近一轮的用量（必备能力 `usage`）：进程每轮都退，读执行绑定里存的。 */
    usageOf(sessionId) {
        const usage = this.deps.store.binding(sessionId)?.usage
        if (usage === null || usage === undefined || typeof usage.tokens !== 'number') return null
        return { tokens: usage.tokens, window: usage.window, epoch: usage.epoch }
    }

    /** 会话的活动（可选能力 `activity`）：一轮里 DSH 日志没有动静，Watchdog 和空闲判断靠它。 */
    activity(sessionId) {
        const live = this.running.get(sessionId)
        return { background: 0, busy: live !== undefined, lastOutputAt: live?.lastOutputAt ?? null }
    }

    queueState(sessionId) {
        return this.deps.capacity.queueOf?.(sessionId) ?? null
    }

    /**
     * 标题、压缩这类辅助请求：也起一个 agy 进程，新对话、临时用户目录、不配工具、钩子拒掉所有工具调用，转发不接开头上下文。
     */
    async helper(options) {
        const primaryPool = poolOfModel(options.model)
        const target = this.fallbackTargetFor(options.model)
        const primaryState = primaryPool ? this.poolFallback[primaryPool] : null
        const probing = target !== null && primaryState !== null && primaryState.active && !primaryState.probing && this.now() >= primaryState.retryAt
        const model = target !== null && primaryState?.active && !probing ? target : options.model
        let result
        if (probing) primaryState.probing = true
        const startedAt = this.now()
        try {
            result = await this.runHelper(options, model, { startedAt })
        } finally {
            if (probing) primaryState.probing = false
        }
        if (result.quotaExhausted) return await this.runHelper(options, result.quotaExhausted.target, { startedAt: this.now(), allowFallback: false })
        return result
    }

    async runHelper(options, model, { startedAt, allowFallback = true }) {
        if (this.quota.limited()) throw this.gateError()
        const pinned = await this.deps.verify()
        if (!pinned.ok) throw new LlmError(pinned.reason, CODES.CLI_VERSION)
        const deps = this.deps
        const agyConfig = this.config.drivers.agy
        const isAccount = agyConfig.auth === 'account'
        const key = `helper:${options.sessionId ?? 'none'}:${randomUUID()}`
        const owner = String(options.sessionId ?? 'cli-helper')
        const release = await deps.capacity.acquire(owner, { signal: options.signal })
        const tokens = []
        let root = null
        let modelToken = null
        let running = null
        try {
            if (this.closed) throw new LlmError('CLI 提供方已关闭', 'CLI_CLOSED')
            root = await mkdtemp(join(tmpdir(), 'dsh-cli-helper-'))
            const hook = await deps.endpoint.open(owner, { scope: 'cli-hooks' })
            tokens.push(hook.token)
            let baseUrl
            if (!isAccount) {
                const endpoint = await deps.endpoint.open(owner, { scope: 'gemini' })
                tokens.push(endpoint.token)
                deps.forwarder.open(endpoint.token, { sessionId: owner, driver: DRIVER, version: pinned.version, opening: null, helper: true })
                modelToken = endpoint.token
                baseUrl = `${endpoint.url}/${endpoint.token}`
            }
            this.turns.set(hook.token, {
                hooks: { handle: async event => (event === 'PreToolUse' ? { decision: 'deny', reason: '辅助请求不调工具，直接写结果。' } : {}) },
            })
            const home = join(root, 'home')
            await writeHome(home, { hooks: hooksConfig(event => hookCommand({ node: deps.node, script: deps.hookScript, driver: DRIVER, event })), mcpUrl: null, mcpToken: null, auth: agyConfig.auth })
            const env = agyEnv(deps.baseEnv(), {
                driverEnv: agyConfig.env ?? {},
                auth: agyConfig.auth,
                platform: deps.platform,
                home,
                gitConfig: deps.gitConfig,
                ...baseUrl === undefined ? {} : { baseUrl },
                hookUrl: hook.url,
                hookToken: hook.token,
                turn: key,
            })
            let stderr = ''
            const onStderr = (line) => {
                stderr = `${stderr}${line}\n`.slice(-STDERR_LIMIT)
            }
            const spawn = await deps.jobs.prepare(key, this.config.memoryMB, { stderr: onStderr })
            const reader = createEventReader({ now: this.now })
            const handle = startRun({
                command: agyConfig.path,
                args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', agyModel(model, 'low', agyModelsOf(agyConfig)), '--dangerously-skip-permissions'],
                cwd: root,
                env,
                input: flattenForOneShot(options.messages, options.system),
                spawn,
                end: () => deps.jobs.end(key),
                onLine: line => reader.push(line),
                onStderr,
                timeoutMs: this.config.turnMinutes * 60_000,
                idleTimeoutMs: this.config.idleMinutes * 60_000,
                probeProgress: () => latestAgyProgress(home, reader.snapshot().conversationId),
                signal: options.signal,
                now: this.now,
            })
            running = handle
            this.helpers.add(handle)
            const done = await handle.done
            this.turns.delete(hook.token)
            const forward = modelToken === null ? undefined : deps.forwarder.close(modelToken)
            modelToken = null
            if (done.stoppedBy === 'abort' || options.signal?.aborted) throw options.signal?.reason ?? new LlmError('辅助请求已停止', 'CLI_ABORTED')
            const snapshot = reader.snapshot()
            const failure = done.spawnError !== undefined
                ? { code: CODES.CLI_TURN_FAILED, reason: `agy 起不来：${done.spawnError}`, gate: null }
                : classify({
                    forward, exitCode: done.exitCode, result: snapshot.result, stderr: stderr || done.stderr || '',
                    timedOut: timeoutKind(done.stoppedBy), idleMinutes: this.config.idleMinutes, turnMinutes: this.config.turnMinutes,
                    version: pinned.version, answered: snapshot.answered, account: isAccount, knownModels: agyModelsOf(agyConfig), now: this.now,
                })
            if (failure !== null) {
                if (failure.code === USAGE_LIMIT) {
                    if (isAccount) this.activateFallback(model, failure)
                    this.scheduleQuotaCheck()
                }
                const target = failure.code === USAGE_LIMIT && allowFallback ? this.fallbackTargetFor(model) : null
                if (target !== null && !this.otherPoolExhaustedNow(model)) return { quotaExhausted: { target } }
                if (this.closeGateForFailure(model, failure.gate, { provedBoth: !allowFallback })) throw this.gateError()
                const thrownCode = failure.code === USAGE_LIMIT ? CODES.CLI_TURN_FAILED : failure.code
                throw new LlmError(`agy 辅助请求失败：${failure.reason}`, thrownCode, statusOf(thrownCode))
            }
            const ranPool = poolOfModel(model)
            if (ranPool) this.clearPoolFallbackIfUnchanged(ranPool, startedAt)
            this.scheduleQuotaCheck()
            const text = snapshot.segments.at(-1)?.text ?? snapshot.result?.response ?? ''
            return textChunks(text, turnUsage(snapshot))
        } finally {
            release()
            if (running !== null) this.helpers.delete(running)
            if (modelToken !== null) deps.forwarder.close(modelToken)
            for (const token of tokens) {
                this.turns.delete(token)
                try {
                    deps.endpoint.close(token)
                } catch {
                    // 同上。
                }
            }
            if (root !== null) await rm(root, { recursive: true, force: true }).catch(() => {})
        }
    }

    /** 闸门关着时查恢复：API key 模式由转发发最小请求；账号模式按关闸原因区分——额度关闸查 `agy -p /quota` 真实余量，账号关闸查 `agy models` 登录态。 */
    async probeQuota() {
        if (this.isAccount) {
            if (this.quota.record?.cause === 'usage') {
                if (!this.deps.queryQuota) return { status: 'unknown', via: 'quota' }
                const result = await this.deps.queryQuota()
                this.syncPoolsFromQuota(result)
                return probeOutcomeFromQuota(result)
            }
            return this.deps.probeAccount ? await this.deps.probeAccount() : { status: 'unknown', via: 'probe' }
        }
        return probeOutcome(await this.deps.forwarder.probe(this.config.drivers.agy.probeModel))
    }

    /** 闸门关着时这一轮的错误：写明原因，DSH 不重试，恢复后由闸门唤醒。 */
    gateError() {
        const record = this.quota.record
        const product = this.isAccount ? 'Antigravity（agy 账号）' : 'Gemini API'
        if (record.cause === 'account') {
            return new LlmError(`${product} 登录或账号用不了（${record.reason ?? '原因不明'}），等人处理，恢复后自动接着处理`, ACCOUNT_UNAVAILABLE, { status: 403 })
        }
        return new LlmError(`${product} 额度用完（${record.reason ?? '原因不明'}），恢复后自动接着处理`, USAGE_LIMIT, { status: 429 })
    }

    close() {
        this.closed = true
        this.quota.stop()
        for (const live of this.running.values()) live.handle?.stop('close')
        for (const handle of this.helpers) handle.stop('close')
    }
}
