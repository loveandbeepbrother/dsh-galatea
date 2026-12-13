/**
 * 派活：把一件写清了规格的活交给另一个模型去做（写代码、跑命令、出复核意见），做完把结果交回派活的会话。
 *
 * - 分两层。任务层在这里：任务号、记录、并发上限、超时和取消、用量、结果交回、Host 重启标 lost。路由层各管各的：怎么起、
 *   派前查什么、用量怎么算、结束后清理什么。任务层不认识具体路由，新增路由不改这里。
 * - 路由是一个接口（见下面的 `Route`），经服务 `delegate.registerRoute` 登记。内置两条：`native`（DSH 原生子代理，
 *   见 routes/native.js）和 `codex-cli`（本机的 Codex CLI，默认关，见 routes/codex-cli.js）。别的插件也能登记自己的路由。
 *   一条路由要已登记、配置 `routes.<名字>.enabled` 打开、`available()` 说能用，才能派。不自动换路由。
 * - 取消只有一条路：任务层给每个任务一个 AbortController，超时和 `assistant_delegate_cancel` 都调它，路由只响应 signal。
 * - 派前钩子 `delegate.addCheck`：别的插件（比如 team）按调用方限定能给的 cwd 这类规矩放在钩子里，本包不认识调用方是什么角色。
 * - 建任务时替发起者登记 `delegate-job` 等待，结束（做完、失败、取消、重启丢失）统一经 `core.waits.ended` 交回。
 *   中枢跟随角色，普通会话固定身份，外部调用方从等待收件箱取。全文保存在核心等待结局，所有路由从同一个状态工具读取。
 *
 * @module @loveandbeepbrother/dsh-galatea-delegate
 */

import { openStorageDomain, sqliteDomainPath } from '@loveandbeepbrother/dsh-galatea/storage'
import { describeError, worktreeWriters } from '@loveandbeepbrother/dsh-galatea/executor'
import { createHash, randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { createNativeRoute } from './routes/native.js'
import { createCodexCliRoute } from './routes/codex-cli.js'
import { createAgyCliRoute } from './routes/agy-cli.js'
import { createClaudeCliRoute } from './routes/claude-cli.js'
import { createTestRunner } from './test-run.js'
import { QUOTA_KINDS, createQuotaReader } from './quota.js'

export { ACL_PATH_ENV, createAclChecker, usageOf } from './routes/native.js'

export const name = 'delegate-framework'
export const inject = ['core', 'storageDomain', 'tools']

/**
 * 路由接口。
 * @typedef {object} Route
 * @property {string} name - 路由名。
 * @property {() => ({ ok: true } | { ok: false, reason: string })} available - 这个 DSH 上能不能用。
 * @property {(input: { cwd, mode, provider, model }, context: { otherRoutes: string[] }) => Promise<void>} check
 *   派前检查，不通过就抛 Error（消息给派活方看）。`otherRoutes` 是此刻另外能用的路由名，报错里提示换路由时用。
 * @property {(input: { jobId, prompt, cwd, mode, provider, model, label, signal, checkStart, recordSessions, warn }) => Promise<{ sessions?: { child?: string, parent?: string }, done: Promise<{ text: string }> }>} start
 *   起一个任务。真正开跑前同步调用 `checkStart()`（排空或中止时抛错），启动底层继续传 `signal`。
 *   `done` 做完 resolve、失败 reject、`signal` 中止时 reject。自己抛错时，已经建出的东西由路由自己清理。
 *   可选 `startup: { submitted, sessions, cleanup?, confirmStop? }` 随返回值或启动错误交回。
 *   `cleanup` 是 `{ id, status: 'archived' | 'missing' | 'failed', error?, stopped? }[]`；路由 cleanup 返回相同结果。
 *   `confirmStop` 交回是否已确认子会话停下，供内存守护在归档后核对。
 * @property {(record) => Promise<{ inputTokens, cacheReadTokens, outputTokens, steps }>} usage - 按任务记录算用量。
 * @property {(record) => Promise<void>} cleanup - 任务结束后清理；出错就抛，任务层只报一条。
 * @property {(record, cleanupResult?, options?: { keepChild?: boolean }) => Promise<void>} [purge] - 等待结局落盘后清理已释放的会话。
 */

const WAIT_KIND = 'delegate-job'
const fullTextHint = jobId => `assistant_delegate_status({ jobId: ${JSON.stringify(jobId)}, fullText: true })`
const MODES = Object.freeze(['read-only', 'workspace-write'])
const STATES = Object.freeze(['running', 'done', 'failed', 'cancelled', 'lost'])
const ENDED = { done: '完成', failed: '失败', cancelled: '取消了', lost: '被打断（Host 重启）' }
/** 全部状态的中文说法：running 补一个，其余照用 ENDED。 */
const STATE_TEXT = Object.freeze({ running: '在跑', ...ENDED })
/** 用时：整秒写“N 秒”，够一分钟写“N 分钟”，带零头写“N 分钟 M 秒”。 */
function durationText(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000))
    if (seconds < 60) return `${seconds} 秒`
    const minutes = Math.floor(seconds / 60)
    const rest = seconds % 60
    return rest === 0 ? `${minutes} 分钟` : `${minutes} 分钟 ${rest} 秒`
}
/** 启动后多久核对配置里的路由名都已登记（别的插件的路由可能晚一点登记）。 */
export const ROUTE_CHECK_DELAY_MS = 60_000
/** 取消或超时以后，等路由收尾最多多久；过了就直接按取消结束（路由停不下来时任务不会一直挂着）。 */
export const CANCEL_GRACE_MS = 30_000
const ROUTE_METHODS = ['available', 'check', 'start', 'usage', 'cleanup']

const usageSchema = z.object({ inputTokens: z.number(), cacheReadTokens: z.number(), outputTokens: z.number(), steps: z.number() }).strict()
const jobSchema = z.object({
    jobId: z.string(),
    /** `hub`：派活时是中枢；等待登记跟随中枢角色，中枢换了会话也交得到。 */
    caller: z.object({ kind: z.enum(['session', 'external']), id: z.string(), hub: z.boolean().optional() }).strict(),
    route: z.string(),
    provider: z.string(),
    model: z.string(),
    mode: z.enum(MODES),
    cwd: z.string(),
    /** 任务描述的开头（前 200 字）：交接引用显示用。旧记录没有，按空。 */
    task: z.string().default(''),
    /** 路由建出的 DSH 会话（native 有；别的路由可能没有）。 */
    childSessionId: z.string().optional(),
    parentSessionId: z.string().optional(),
    memoryStop: z.object({
        status: z.enum(['requested', 'stopped', 'unconfirmed']), taskDigest: z.string(), at: z.number().optional(),
    }).strict().optional(),
    memoryResumeLaunched: z.literal(true).optional(),
    state: z.enum(STATES),
    startedAt: z.number(),
    endedAt: z.number().nullable(),
    result: z.string(),
    truncated: z.boolean().default(false),
    /** Unicode 码点数。旧任务未记录时由 result 计算。 */
    totalChars: z.number().int().nonnegative().optional(),
    error: z.string().nullable(),
    usage: usageSchema,
    warnings: z.array(z.string()),
}).strict()

export const delegateDomainSpec = defineDomain({ name: 'galatea_delegate', version: 1, layout: 'per-record', tables: { jobs: { valueSchema: jobSchema } } })

export const Config = Schema.object({
    routes: Schema.dict(Schema.object({
        enabled: Schema.boolean().default(false).description('打开这条路由'),
    })).default({ native: { enabled: true } }).description('路由开关（路由名 → 开关）。内置 native、codex-cli、agy-cli、claude-cli（CLI 路由默认关）；别的插件登记的路由也在这里开'),
    defaultRoute: Schema.string().default('native').description('不指定路由且模型别名未绑定路由时用哪条'),
    codexCli: Schema.object({
        command: Schema.string().default('codex').description('Codex CLI 的命令'),
        providers: Schema.array(Schema.string()).default(['openai-codex']).description('codex-cli 路由接哪些提供方的模型（Codex 自己的）'),
    }).default({}).description('codex-cli 路由'),
    agyCli: Schema.object({
        command: Schema.string().default('').description('Antigravity CLI（agy）的可执行文件路径'),
        node: Schema.string().default('').description('跑 PreToolUse 权限钩子用的 node 路径；DSH 跑在 Electron 里时必填'),
        providers: Schema.array(Schema.string()).default(['agy']).description('agy-cli 路由接哪些提供方的模型'),
        env: Schema.dict(Schema.string()).default({}).description('传给 agy 的附加环境变量（如 HTTPS_PROXY）'),
    }).default({}).description('agy-cli 路由（Antigravity 个人账号，默认用于调用反重力里的 Claude）'),
    claudeCli: Schema.object({
        command: Schema.string().default('').description('Claude Code CLI（claude）的可执行文件路径'),
        providers: Schema.array(Schema.string()).default(['claude-cli']).description('claude-cli 路由接哪些提供方的模型'),
        env: Schema.dict(Schema.string()).default({}).description('传给 claude 的附加环境变量（如 CLAUDE_CONFIG_DIR、HTTPS_PROXY）'),
    }).default({}).description('claude-cli 路由（本机 Claude Code 订阅）'),
    native: Schema.object({
        worktreeParent: Schema.string().default('').description('专用工作树的父目录（绝对路径）；Windows 原生可写派活未配置就拒绝，只读和其他平台不查'),
        preset: Schema.string().default('delegate').description('子会话用的预设：只带文件和命令工具'),
        allowTools: Schema.array(Schema.string()).default([]).description('全局注册的工具里，子会话还能用的（默认一个不给）'),
    }).default({}).description('native 路由'),
    testRun: Schema.object({
        nodePath: Schema.string().default('').description('测试 Node 解释器的绝对路径；不配就不运行'),
        sourcePath: Schema.string().default('').description('测试 DSH_SOURCE 的绝对路径'),
        pythonPath: Schema.string().default('').description('测试 DSH_PYTHON 的绝对路径'),
    }).default({}).description('派活测试工具（仍需 native.allowTools 显式放行）'),
    models: Schema.dict(Schema.object({
        provider: Schema.string().required().description('DSH 里的提供方'),
        model: Schema.string().required().description('模型'),
        modes: Schema.array(Schema.union(MODES)).default([]).description('允许的模式；空是都允许（比如只拿来复核的模型只给 read-only）'),
        route: Schema.string().description('未显式指定路由时这个别名默认走哪条路由（不做自动回退）'),
    })).default({}).description('模型别名（别名 → 提供方、模型与可选默认路由）；调用时也能直接写 provider/model'),
    quotas: Schema.dict(Schema.object({
        kind: Schema.union(QUOTA_KINDS).required().description('套餐余量接口类型'),
        url: Schema.string().required().description('查询地址（绝对 HTTP/HTTPS URL）'),
        apiKeyEnv: Schema.string().required().description('存放 API Key 的环境变量名；不把密钥写进配置'),
        label: Schema.string().default('').description('展示名称，留空使用键名'),
        models: Schema.array(Schema.string()).default([]).description('对应的派活模型别名列表'),
        timeoutMs: Schema.natural().default(10_000).description('单次查询超时（毫秒）'),
    })).default({}).description('外部模型套餐余量查询（键名 → 配置），供 assistant_delegate_quota 在派活前查看'),
    maxConcurrent: Schema.natural().default(3).description('同时在跑的任务上限'),
    timeoutMinutes: Schema.natural().default(60).description('一个任务最长跑多久'),
    outputChars: Schema.natural().default(20_000).description('任务记录的结果最多几个字；截断时标记总字数，全文从核心等待结局取'),
})

/** 交回派活会话的那段话。 */
export function reportText(job, { includeResult = true } = {}) {
    const usage = `新输入 ${job.usage.inputTokens}、缓存读 ${job.usage.cacheReadTokens}、输出 ${job.usage.outputTokens}，${job.usage.steps} 步`
    const head = `派出去的任务 ${job.jobId}（${job.provider}/${job.model}，${job.mode}，工作目录 ${job.cwd}）${ENDED[job.state] ?? job.state}。用量：${usage}。`
    const cut = job.truncated ? `\n（截了，共 ${job.totalChars} 字；取全文：${fullTextHint(job.jobId)}）` : ''
    if (job.state === 'done') return `${head}\n这是另一个模型的执行结果，核对过再用。${includeResult ? `\n\n${job.result || '（它没有写结果）'}${cut}` : ''}`
    // 没做完的可写任务可能已经改了一半文件，取消和重启也要提醒。
    const touched = job.mode === 'workspace-write' && (job.usage.steps > 0 || ['cancelled', 'lost'].includes(job.state)) ? '\n工作目录里的文件可能改了一半，先查再重派。' : ''
    const partial = job.result ? `\n\n停下前写到一半的输出（核对过再用）：${includeResult ? `\n\n${job.result}${cut}` : ''}` : ''
    const restart = job.state === 'lost' ? '\n没有自动重开，要不要重派由你决定。' : ''
    return `${head}\n${job.error ?? ''}${restart}${touched}${partial}`
}

/** 配置里提到、却没登记的路由名（`routes` 的键、`defaultRoute` 与别名绑定的 `route`）。 */
export function unknownRoutes(config, registered) {
    const modelRoutes = Object.values(config.models ?? {}).map(item => item?.route).filter(route => typeof route === 'string' && route !== '')
    return [...new Set([...Object.keys(config.routes), config.defaultRoute, ...modelRoutes])].filter(route => !registered.includes(route))
}

export function apply(ctx, config, deps = {}) {
    const core = ctx.core
    const now = deps.now ?? Date.now
    const quotaReader = createQuotaReader(config.quotas, { fetchImpl: deps.fetch, env: deps.env, now, timezone: core.timezone })
    let domain
    const ready = openStorageDomain(ctx, delegateDomainSpec, sqliteDomainPath(ctx, delegateDomainSpec)).then((opened) => {
        domain = opened
    })
    ctx.effect(() => () => domain?.close?.(), 'delegate-framework: domain')
    const jobs = async () => {
        await ready
        return domain.table('jobs')
    }
    /** 交接引用 `〔delegate:<任务号>〕` 的解析方：查这个任务此刻的状态，给一行给人看的现状。 */
    async function resolveJob(id) {
        const table = await jobs()
        const job = table.get(String(id))
        if (job === undefined) throw new Error(`找不到派活任务 ${id}`)
        const head = `${STATE_TEXT[job.state] ?? job.state} · ${job.model} · ${String(job.task ?? '').slice(0, 30)}`
        const at = job.endedAt ?? job.startedAt
        const line = job.endedAt === null || job.endedAt === undefined
            ? head
            : `${head} · 用时 ${durationText(job.endedAt - job.startedAt)}`
        return { state: job.state, line, at }
    }

    // ---- 路由登记和派前钩子 ----
    /** @type {Map<string, Route>} */
    const routes = new Map()
    const checks = new Set()
    function registerRoute(route) {
        const routeName = String(route?.name ?? '')
        if (routeName === '') throw new TypeError('路由要有名字')
        for (const method of ROUTE_METHODS) if (typeof route[method] !== 'function') throw new TypeError(`路由 ${routeName} 缺 ${method}`)
        if (routes.has(routeName)) throw new Error(`路由 ${routeName} 已经登记过`)
        routes.set(routeName, route)
        return () => {
            if (routes.get(routeName) === route) routes.delete(routeName)
        }
    }
    function addCheck(check) {
        if (typeof check !== 'function') throw new TypeError('addCheck 要一个函数：({ who, route, cwd, mode, provider, model }) => void')
        checks.add(check)
        return () => checks.delete(check)
    }
    /** 一条路由此刻的情况：`{ registered, enabled, available, reason }`。 */
    function routeState(routeName) {
        const route = routes.get(routeName)
        const enabled = config.routes[routeName]?.enabled === true
        if (route === undefined) return { registered: false, enabled, available: false, reason: '没登记' }
        // 没开的路由不去问它能不能用：问一次可能就要起进程（比如探 Codex CLI）。
        if (!enabled) return { registered: true, enabled, available: false, reason: '没开' }
        let availability
        try {
            availability = route.available()
        } catch (error) {
            availability = { ok: false, reason: describeError(error) }
        }
        return { registered: true, enabled, available: availability?.ok === true, reason: availability?.ok === true ? null : availability?.reason ?? '不明' }
    }
    const usable = routeName => routeState(routeName).enabled && routeState(routeName).available
    const listRoutes = () => [...routes.keys()].map(routeName => ({ name: routeName, ...routeState(routeName) }))
    ctx.provide('delegate', { registerRoute, addCheck, routes: listRoutes, memoryCandidates, memoryTarget,
        cancelForMemory, memoryStopStatus, resumeForMemory, memoryResumeStatus, quota: args => quotaReader.query(args) })

    const builtIn = deps.routes ?? [
        createNativeRoute(ctx, config.native, { checkWorktree: deps.checkWorktree, checkAcl: deps.checkAcl, stopWaitMs: deps.nativeStopWaitMs }),
        createCodexCliRoute({ ...config.codexCli, probe: config.routes['codex-cli']?.enabled === true }, deps.codexCli),
        createAgyCliRoute({ ...config.agyCli, probe: config.routes['agy-cli']?.enabled === true }, deps.agyCli),
        createClaudeCliRoute({ ...config.claudeCli, probe: config.routes['claude-cli']?.enabled === true }, deps.claudeCli),
    ]
    for (const route of builtIn) ctx.effect(() => registerRoute(route), `delegate-framework: route ${route.name}`)

    // 别的插件的路由可能晚一点登记，所以等一会儿再核对配置里的路由名。
    ctx.effect(() => {
        const timer = setTimeout(() => {
            for (const routeName of unknownRoutes(config, [...routes.keys()])) {
                core.report('delegate/unknown-route', { text: `派活配置里的路由 ${routeName} 没有登记（已登记：${[...routes.keys()].join('、') || '无'}）` })
            }
        }, ROUTE_CHECK_DELAY_MS)
        timer.unref?.()
        return () => clearTimeout(timer)
    }, 'delegate-framework: route check')

    // ---- 任务层 ----
    const canDelegate = who => (who?.kind === 'session' && ['hub', 'worker', 'team'].includes(who.role)) || (who?.kind === 'external' && !who.readOnly)
    const canRead = who => (who?.kind === 'session' && ['hub', 'worker', 'team'].includes(who.role)) || who?.kind === 'external'
    const callerOf = who => (who.kind === 'session'
        ? { kind: 'session', id: String(who.sessionId ?? who.id), ...(who.role === 'hub' ? { hub: true } : {}) }
        : { kind: 'external', id: String(who.name ?? who.id ?? '') })
    const isHub = who => who?.kind === 'hub' || (who?.kind === 'session' && who.role === 'hub')
    const owns = (who, job) => {
        if (isHub(who)) return true
        const mine = callerOf(who)
        return job.caller.kind === mine.kind && job.caller.id === mine.id
    }
    /** 已预留启动额度及在跑的任务：任务号 → `{ controller, cancelledBy, drainError }`；只在本次 Host 内计数。 */
    const running = new Map()
    const recoveringStops = new Set()
    const failedStopObservations = new Set()
    const writers = worktreeWriters(core)
    ctx.effect(() => writers.observe(() => [...running.values()].flatMap(entry => entry.writer ? [entry.writer] : [])), 'delegate-framework: worktree writers')
    const testRunner = createTestRunner({ config: config.testRun, report: (...args) => core.report(...args), writers, ...deps.testRun,
        taskFor(sessionId) {
            if (!sessionId) return undefined
            const task = routes.get('native')?.taskForChild?.(sessionId)
            return task?.mode === 'workspace-write' && running.has(task.jobId) && !task.signal.aborted ? task : undefined
        },
    })
    ctx.effect(() => () => testRunner.close(), 'delegate-framework: test runner')

    function modelOf(key) {
        const alias = config.models[key]
        if (alias !== undefined) {
            const bound = typeof alias.route === 'string' && alias.route.trim() !== '' ? alias.route.trim() : undefined
            return { provider: alias.provider, model: alias.model, modes: alias.modes ?? [], ...(bound ? { route: bound } : {}), alias: key }
        }
        const match = /^([^/\s]+)\/([^/\s]+)$/.exec(String(key ?? ''))
        if (match !== null) return { provider: match[1], model: match[2], modes: [], alias: key }
        const aliases = Object.keys(config.models)
        throw new Error(`没有模型 ${key}。配置的别名：${aliases.join('、') || '还没配'}；也可以直接写 provider/model。`
            + '别名在 delegate-framework 配置的 models 里加，例如 coder: { provider: <提供方>, model: <模型> }。')
    }

    function pickRoute(requested) {
        const routeName = String(requested ?? config.defaultRoute)
        const state = routeState(routeName)
        if (!state.registered) throw new Error(`没有路由 ${routeName}；已登记的：${[...routes.keys()].join('、') || '无'}`)
        if (!state.enabled) throw new Error(`路由 ${routeName} 没开（delegate-framework 配置 routes.${routeName}.enabled）`)
        if (!state.available) throw new Error(`路由 ${routeName} 现在用不了：${state.reason}`)
        return routes.get(routeName)
    }

    const jobWrites = new Map()
    function writeJob(jobId, update) {
        const previous = jobWrites.get(jobId) ?? Promise.resolve()
        const writing = previous.catch(() => {}).then(async () => {
            const table = await jobs()
            const job = update(table.get(jobId))
            await table.put(jobId, job)
            return job
        })
        jobWrites.set(jobId, writing)
        return writing.finally(() => { if (jobWrites.get(jobId) === writing) jobWrites.delete(jobId) })
    }

    function save(job) {
        return writeJob(job.jobId, current => ({ ...job, ...(current?.memoryStop ? { memoryStop: current.memoryStop } : {}) }))
    }

    async function readableJob(ref, who) {
        const job = (await jobs()).get(ref)
        if (job === undefined || !owns(who, job)) throw new Error(`没有任务 ${ref}，或者不是你派的`)
        return job
    }
    ctx.effect(() => core.waits.declareKind({
        kind: WAIT_KIND, refIsUnique: true,
        describe: '派活模块',
        validate: async (ref, who) => { await readableJob(ref, who); return true },
        fullText: ref => fullTextHint(ref),
    }), 'delegate-framework: wait kind')

    function resultFields(text) {
        const chars = Array.from(String(text ?? ''))
        return { result: chars.slice(0, config.outputChars).join(''), truncated: chars.length > config.outputChars, totalChars: chars.length }
    }

    function assistantMessageText(event) {
        return (event?.data?.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
    }

    function lastAssistantText(events) {
        let last = ''
        for (const event of events ?? []) {
            if (event.type !== 'assistant/message') continue
            const text = assistantMessageText(event)
            if (text.trim()) last = text
        }
        return last
    }

    /** 仅重建尚未写入等待结局的存量终态；子会话日志解压由核心负责。 */
    async function recoverFullText(job) {
        if (!job.childSessionId) {
            if (!job.truncated) return job.result
            throw new Error(`任务 ${job.jobId} 没有子会话日志，路由 ${job.route} 的全文不可用（记录已截断，共 ${job.totalChars} 字）`)
        }
        const last = lastAssistantText(await core.readEvents(job.childSessionId))
        if (!last) throw new Error(`子会话 ${job.childSessionId} 的日志里没有模型文字`)
        return last
    }

    // 结局中的生产方数据只保存终态投影所需的元数据；正文仍只有 result.text 一处真相。
    const endingDataSchema = jobSchema.pick({ state: true, endedAt: true, error: true, warnings: true })
        .extend({ fullTextUnavailable: z.string().optional() })
    async function projectEnding(job, result) {
        const data = result.data === undefined
            ? { state: STATES.includes(result.status) ? result.status : job.state, endedAt: job.endedAt, error: job.error, warnings: job.warnings }
            : endingDataSchema.parse(result.data)
        const { fullTextUnavailable, ...outcome } = data
        return save({ ...job, ...outcome, usage: result.usage ?? job.usage,
            ...(fullTextUnavailable ? {} : resultFields(result.text)) })
    }

    /** 所有终态共用一个出口：完整结局先落盘，再生成可重建的任务投影。 */
    async function ended(job, fullText, fullTextUnavailable) {
        let result = core.waits.resultOf(WAIT_KIND, job.jobId)
        if (result === null) {
            const text = fullText ?? (job.truncated ? await recoverFullText(job) : job.result)
            const data = endingDataSchema.parse({ state: job.state, endedAt: job.endedAt, error: job.error, warnings: job.warnings,
                ...(fullTextUnavailable ? { fullTextUnavailable } : {}) })
            await core.waits.ended(WAIT_KIND, job.jobId, {
                status: fullTextUnavailable ? 'recovery_failed' : job.state, text,
                notice: reportText({ ...job, result: text, truncated: false }, { includeResult: false }),
                usage: job.usage, data,
            })
            result = core.waits.resultOf(WAIT_KIND, job.jobId)
        }
        return projectEnding(job, result)
    }

    function resultFullText(job) {
        const result = core.waits.resultOf(WAIT_KIND, job.jobId)
        if (result?.data?.fullTextUnavailable) throw new Error(`任务 ${job.jobId} 取不到全文：${result.data.fullTextUnavailable}`)
        if (result === null) throw new Error(`任务 ${job.jobId} 的完整等待结局尚不可用`)
        return result.text
    }

    async function cleanup(route, job) {
        if (route === undefined) {
            core.report('delegate/cleanup-failed', { text: `派活任务 ${job.jobId} 的路由 ${job.route} 没登记，没清理` })
            return
        }
        try {
            return await route.cleanup(job)
        } catch (error) {
            core.report('delegate/cleanup-failed', { text: `派活任务 ${job.jobId} 没清理干净（${describeError(error)}）` })
        }
    }

    async function purge(route, job, cleanupResult, options) {
        try {
            await route?.purge?.(job, cleanupResult, options)
        } catch (error) {
            core.report('delegate/cleanup-failed', { text: `派活任务 ${job.jobId} 没清理干净（${describeError(error)}）` })
        }
    }

    async function usageOfJob(route, job) {
        try {
            return { usage: await route.usage(job) }
        } catch (error) {
            core.report('delegate/usage-failed', { text: `派活任务 ${job.jobId} 的用量没算出来（${describeError(error)}）` })
            return { usage: job.usage, keepChild: true }
        }
    }

    /** 启动与运行期共用中止原因；排空不是用户取消，按第一次中止的原因结算。 */
    function abortOutcome(entry, signal, startup) {
        if (signal.reason === entry.drainError) return { state: 'failed', error: startup?.submitted ? '部署前排空中' : entry.drainError.message }
        if (entry.cancelledBy !== null) return { state: 'cancelled', error: `被 ${entry.cancelledBy} 取消了` }
        return { state: 'cancelled', error: `超过 ${config.timeoutMinutes} 分钟，取消了` }
    }

    function releaseWriter(jobId, entry, startup, cleanupResult) {
        if (entry.writer?.exclusive && startup?.submitted && !cleanupResult?.some(row => row.id === startup.sessions?.child && row.status === 'archived' && row.stopped === true)) {
            entry.finished = true // 未确认子会话停下：不再占并发额度，仍占工作树直到 Host 重启。
            return
        }
        running.delete(jobId)
    }

    /** 启动提交与清理由路由交结构化事实；不能用“没开跑”诱导重复执行可写任务。 */
    function withStartup(outcome, startup, mode) {
        if (!startup?.submitted) return outcome
        const child = startup.cleanup?.find(item => item.id === startup.sessions?.child)
        const stopped = child?.status === 'archived'
            ? child.stopped === false
                ? `子会话已归档，但未确认停下${mode === 'workspace-write' ? '；工作树占用到 Host 重启' : ''}`
                : '子会话已按停下并归档处理'
            : `子会话未能停下并归档（${child?.error ?? (child?.status === 'missing' ? '会话不存在' : '未取得清理结果')}）`
        const parent = startup.cleanup?.find(item => item.id === startup.sessions?.parent)
        const carrier = parent?.status === 'archived' ? '父会话已归档' : `父会话未归档（${parent?.error ?? '会话不存在或未取得清理结果'}）`
        return { ...outcome, error: `${outcome.error}；首条提示已提交，已经开跑后被中止；${stopped}，${carrier}；重派之前先看工作树。` }
    }
    const sessionFields = sessions => ({
        ...(typeof sessions?.child === 'string' ? { childSessionId: sessions.child } : {}),
        ...(typeof sessions?.parent === 'string' ? { parentSessionId: sessions.parent } : {}),
    })

    async function start(args, exec, replay) {
        const who = replay?.who ?? core.caller(exec)
        if (!canDelegate(who)) throw new Error('这个会话不能派活')
        // 部署前排空时不派：子会话的轮次由路由直接开，核心拦不到，会把排空拖到超时。
        if (core.drain.active) throw new Error('部署前排空中（十来分钟内部署完），这会儿不派活；部署完再派')
        const controller = new AbortController()
        const entry = { controller, cancelledBy: null, drainError: new Error('部署前排空中，没开跑；部署完再派') }
        const onDrain = () => controller.abort(entry.drainError)
        let unsubscribe = core.drain.onBegin(onDrain)
        const stopDrainWatch = () => { unsubscribe?.(); unsubscribe = undefined }
        let signal = controller.signal
        // 路由在真正开跑前调用；排空状态只在任务层读取，路由只消费中止信号。
        const checkStart = () => {
            if (core.drain.active) onDrain()
            signal.throwIfAborted()
        }
        const warnings = []
        let jobId, route, job, started, startup, handedOff = false
        let stage = '保存任务失败，没派出去'
        try {
            if (core.drain.active) onDrain()
            const explicitRoute = typeof args.route === 'string' && args.route.trim() !== '' ? args.route : undefined
            if (explicitRoute !== undefined) route = pickRoute(explicitRoute)
            const model = replay?.model ?? modelOf(args.model)
            route ??= pickRoute(model.route)
            const mode = args.mode ?? 'read-only'
            if (!MODES.includes(mode)) throw new Error('mode 只能是 read-only 或 workspace-write')
            if (model.modes.length > 0 && !model.modes.includes(mode)) throw new Error(`${args.model} 只能用 ${model.modes.join('、')}`)
            const task = String(args.task ?? '').trim()
            if (task === '') throw new Error('task 不能为空：写清要做什么、做到什么程度、怎么验收')
            const cwd = String(args.cwd ?? '')
            if (!isAbsolute(cwd)) throw new Error('cwd 要是绝对路径')
            const info = await stat(cwd).catch(() => null)
            if (info === null || !info.isDirectory()) throw new Error(`工作目录 ${cwd} 不存在或不是目录`)
            const input = { cwd, mode, provider: model.provider, model: model.model }
            for (const check of checks) await check({ who, route: route.name, ...input })
            await route.check(input, { otherRoutes: [...routes.keys()].filter(other => other !== route.name && usable(other)) })
            await ready
            // 检查与预留同一步完成；存储、登记、路由启动都属于这份额度。历史恢复不占额度。
            const count = [...running.values()].filter(value => !value.finished).length
            if (count >= config.maxConcurrent) throw new Error(`已经有 ${count} 个任务在跑（上限 ${config.maxConcurrent}），等一个做完再派`)
            jobId = replay?.jobId ?? `dlg-${now().toString(36)}-${randomUUID().slice(0, 8)}`
            if (mode === 'workspace-write') {
                const writer = { path: cwd, label: `派活 ${jobId}`, owner: jobId, exclusive: route.name === 'native' }
                const busy = writers.conflict(cwd, writer)
                if (busy) throw new Error(busy)
                entry.writer = writer
            }
            entry.memoryTarget = { jobId, mode, route: route.name, cwd, provider: model.provider, model: model.model, task }
            running.set(jobId, entry)
            job = await save({
                // 任务描述只留交接引用所需的开头。
                jobId, caller: callerOf(who), route: route.name, provider: model.provider, model: model.model, mode, cwd, task: Array.from(task).slice(0, 200).join(''),
                state: 'running', startedAt: now(), endedAt: null, ...resultFields(''), error: null,
                usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 }, warnings: [],
            })
            stage = '等待登记失败，没派出去'
            await core.waits.register({ kind: WAIT_KIND, ref: jobId, note: job.task }, who)
            const prompt = [
                `这是派来的一件活。工作目录：${cwd}。模式：${mode}${mode === 'read-only' ? '（只能读，不能改文件）' : '（可以改工作目录里的文件）'}。`,
                '只做这件事；做完用几句话报告做了什么、结果怎样、有没有没做完的。',
                '', task,
            ].join('\n')
            const timeoutMs = config.timeoutMinutes * 60_000
            const deadlineAt = Date.now() + timeoutMs
            signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
            stage = '没起来'
            checkStart()
            const recordSessions = async (sessions) => {
                job = await save({ ...job, ...sessionFields(sessions) })
            }
            started = await route.start({ jobId, prompt, ...input, label: model.alias, signal, deadlineAt, checkStart, recordSessions, warn: text => warnings.push(text) })
            // 保存会话投影也可能失败，先观察路由的拒绝，异常出口负责中止和清理。
            Promise.resolve(started.done).catch(() => {})
            const sessions = sessionFields(started.sessions)
            job = { ...job, ...sessions, ...(replay ? { memoryResumeLaunched: true } : {}) }
            // 最后一次检查仍在订阅范围内；覆盖 begin 已置 active、尚未通知的交回微任务。
            checkStart()
            stopDrainWatch()
            stage = '保存启动信息失败'
            await save(job)
            finish(route, job, started, entry, warnings, signal).catch(error => core.report('delegate/internal', { text: `派活任务 ${jobId} 收尾出错（${describeError(error)}）` }))
            handedOff = true
            return { jobId, ...sessions, route: route.name, model: `${model.provider}/${model.model}`, mode, note: '已替发起者登记等待；结束交回一次。外部调用方用 assistant_wait next 取、ack 确认' }
        } catch (error) {
            startup = started?.startup ?? error?.startup
            let outcome = signal.aborted ? abortOutcome(entry, signal, startup)
                : { state: 'failed', error: `${startup?.submitted && stage === '没起来' ? '首条提示提交后启动失败' : stage}：${describeError(error)}` }
            controller.abort()
            if (startup?.sessions && job) job = { ...job, ...sessionFields(startup.sessions) }
            if (started) {
                const result = await cleanup(route, job)
                if (startup) startup.cleanup = result
            }
            outcome = withStartup(outcome, startup, job?.mode)
            if (job) {
                try {
                    const { usage, keepChild } = job.route === 'native' && job.childSessionId
                        ? await usageOfJob(route, job) : { usage: job.usage }
                    const finalJob = await ended({ ...job, ...outcome, endedAt: now(), warnings, usage })
                    await purge(route, finalJob, startup?.cleanup, { keepChild })
                } finally { observeMemoryStop(job.jobId, entry, outcome, startup) }
            }
            if (startup?.submitted) throw Object.assign(new Error(outcome.error), { name: error?.name ?? 'Error' })
            throw error
        } finally {
            stopDrainWatch()
            // 成功后由 finish 接管；提交后的失败要等确认子会话停下。
            if (!handedOff) releaseWriter(jobId, entry, startup, startup?.cleanup)
        }
    }

    async function finish(route, job, started, entry, warnings, signal) {
        const { done, startup } = started
        let outcome, fullText = ''
        let routeSettled = false
        try {
            const giveUp = new Promise((resolve, reject) => {
                const later = () => {
                    const timer = setTimeout(() => reject(Object.assign(new Error('路由没在限时内停下'), { name: 'AbortError' })), deps.cancelGraceMs ?? CANCEL_GRACE_MS)
                    timer.unref?.()
                }
                if (signal.aborted) later()
                else signal.addEventListener('abort', later, { once: true })
            })
            giveUp.catch(() => {})
            const result = await Promise.race([Promise.resolve(done).finally(() => { routeSettled = true }), giveUp])
            fullText = String(result?.text ?? '')
            outcome = { state: 'done', error: null }
        } catch (error) {
            const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError' || entry.controller.signal.aborted
            fullText = String(error?.partial ?? '')
            if (!aborted) outcome = { state: 'failed', error: describeError(error) }
            else outcome = abortOutcome(entry, signal, startup)
        } finally {
            if (!entry.writer) running.delete(job.jobId)
        }
        const stoppedByRoute = routeSettled
        const native = route.name === 'native'
        const normal = native && outcome.state === 'done' && !signal.aborted
        const usageBeforeCleanup = !native || normal ? await usageOfJob(route, job) : undefined
        if (normal && !signal.aborted) {
            const { usage, keepChild } = usageBeforeCleanup
            let finalJob, result
            const ending = { ...job, ...outcome, endedAt: now(), usage, warnings }
            try {
                finalJob = await ended(ending, fullText)
            } finally {
                result = await cleanup(route, ending)
                releaseWriter(job.jobId, entry, startup, result)
                observeMemoryStop(job.jobId, entry, outcome, startup, stoppedByRoute)
            }
            await purge(route, finalJob, result, { keepChild })
            return
        }
        const result = await cleanup(route, { ...job, ...outcome })
        releaseWriter(job.jobId, entry, startup, result)
        const usageResult = native ? await usageOfJob(route, job) : usageBeforeCleanup
        const { usage } = usageResult
        let keepChild = usageResult.keepChild
        if (native && fullText === '' && job.childSessionId) {
            try {
                fullText = lastAssistantText(await core.readEvents(job.childSessionId))
            } catch (error) {
                keepChild = true
                core.report('delegate/recovery-failed', { text: `派活任务 ${job.jobId} 的子会话正文没读出来（${describeError(error)}）` })
            }
        }
        if (signal.aborted || outcome.state === 'cancelled') {
            if (startup) startup.cleanup = result
            outcome = withStartup(abortOutcome(entry, signal, startup), startup, job.mode)
        }
        try {
            const finalJob = await ended({ ...job, ...outcome, endedAt: now(), usage, warnings }, fullText)
            await purge(route, finalJob, result, { keepChild })
        } finally { observeMemoryStop(job.jobId, entry, outcome, startup, stoppedByRoute) }
    }

    function observeMemoryStop(jobId, entry, outcome, startup, routeSettled = true) {
        if (entry.memoryStop === undefined) return
        Promise.resolve().then(async () => {
            const child = startup?.cleanup?.find(item => item.id === startup.sessions?.child)
            const stopped = outcome.state === 'cancelled' && (startup?.submitted
                ? child?.status === 'archived' && (child.stopped ?? await startup.confirmStop?.()) === true
                : routeSettled)
            await writeJob(jobId, job => ({ ...job, memoryStop: {
                ...job.memoryStop, ...(stopped ? { status: 'stopped', at: now() } : { status: 'unconfirmed' }),
            } }))
            return stopped
        }).then(entry.memoryStop.resolve, error => {
            failedStopObservations.add(jobId)
            entry.memoryStop.resolve(false)
            core.report('delegate/cleanup-failed', { text: `派活任务 ${jobId} 未能保存停下的结果（${describeError(error)}）` })
        })
    }

    function cancelJob(jobId, entry, by) {
        if (!entry.controller.signal.aborted) {
            entry.cancelledBy = by
            entry.controller.abort()
        }
        return { jobId, cancelling: true }
    }

    const hubJob = job => job?.state === 'running' && job.caller.kind === 'session' && job.caller.hub === true
    const cancellable = entry => entry !== undefined && !entry.finished && !entry.controller.signal.aborted
    const digest = text => createHash('sha256').update(text).digest('hex')

    async function memoryCandidates() {
        const table = await jobs()
        return [...running].filter(([jobId, entry]) => hubJob(table.get(jobId)) && cancellable(entry))
            .map(([jobId]) => jobId)
    }

    async function memoryTarget(jobId) {
        const table = await jobs()
        const entry = running.get(jobId)
        return hubJob(table.get(jobId)) && cancellable(entry) ? { ...entry.memoryTarget } : null
    }

    async function cancelForMemory(jobId) {
        const table = await jobs()
        const entry = running.get(jobId)
        if (!hubJob(table.get(jobId)) || !cancellable(entry) || entry.memoryStopRequested) return null
        entry.memoryStopRequested = true
        try {
            await writeJob(jobId, job => ({ ...job, memoryStop: { status: 'requested', taskDigest: digest(entry.memoryTarget.task) } }))
            if (running.get(jobId) !== entry || !cancellable(entry)) {
                await writeJob(jobId, ({ memoryStop, ...job }) => job)
                return null
            }
            entry.memoryStop = Promise.withResolvers()
            return { ...cancelJob(jobId, entry, '内存守护'), stopped: entry.memoryStop.promise }
        } finally { entry.memoryStopRequested = false }
    }

    async function memoryStopStatus(jobId) {
        const job = (await jobs()).get(jobId)
        if (job?.memoryStop?.status === 'stopped') return { status: 'stopped', at: job.memoryStop.at }
        if (failedStopObservations.has(jobId)) return { status: 'failed' }
        if (job?.memoryStop?.status === 'requested' || recoveringStops.has(jobId)) return { status: 'stopping' }
        if (hubJob(job) && cancellable(running.get(jobId))) return { status: 'running' }
        return { status: 'failed' }
    }

    const resumedJobId = jobId => `dlg-resume-${digest(jobId).slice(0, 24)}`
    const redispatching = new Map()

    async function resumeForMemory(jobId, original) {
        if (redispatching.has(jobId)) return redispatching.get(jobId)
        const replaying = (async () => {
            const table = await jobs()
            const source = table.get(jobId)
            if (source?.caller.kind !== 'session' || source.caller.hub !== true || source.mode !== 'read-only'
                || (await memoryStopStatus(jobId)).status !== 'stopped') throw new Error(`派活任务 ${jobId} 无法由内存守护重派`)
            if (typeof original?.task !== 'string' || original.jobId !== jobId
                || ['cwd', 'mode', 'provider', 'model', 'route'].some(key => source[key] !== original[key])
                || digest(original.task) !== source.memoryStop.taskDigest) throw new Error(`派活任务 ${jobId} 的原参数无法核对`)
            const id = resumedJobId(jobId)
            const existing = table.get(id)
            if (existing) {
                if (existing.state === 'running' || existing.state === 'done') return { jobId: id, childSessionId: existing.childSessionId, parentSessionId: existing.parentSessionId }
                throw new Error(`重派任务 ${id} 已经是 ${existing.state}`)
            }
            const who = { kind: 'session', role: 'hub', sessionId: source.caller.id }
            const model = { provider: source.provider, model: source.model, modes: [], alias: `${source.provider}/${source.model}` }
            return start(original, undefined, { jobId: id, who, model })
        })()
        redispatching.set(jobId, replaying)
        try { return await replaying }
        finally { redispatching.delete(jobId) }
    }

    async function memoryResumeStatus(jobId) {
        const id = resumedJobId(jobId)
        const job = (await jobs()).get(id)
        if (!job) return { status: 'pending' }
        const fields = { jobId: id, childSessionId: job.childSessionId, parentSessionId: job.parentSessionId }
        if (job.state === 'done') return { status: 'started', ...fields }
        if (job.childSessionId) {
            if (core.turnGate?.waiting('subagent').some(row => row.sessionId === job.childSessionId)) return { status: 'started', ...fields }
            if ((await core.readEvents(job.childSessionId)).some(event => event?.type === 'turn/start')) return { status: 'started', ...fields }
        }
        if (job.route !== 'native' && !job.childSessionId && job.memoryResumeLaunched) return { status: 'started', ...fields }
        return { status: job.state === 'running' ? 'pending' : 'failed', ...fields }
    }

    function cancel(args, exec) {
        const who = core.caller(exec)
        if (!canDelegate(who)) throw new Error('这个会话不能取消派活')
        return jobs().then((table) => {
            const job = table.get(String(args.jobId ?? ''))
            if (job === undefined || !owns(who, job)) throw new Error(`没有任务 ${args.jobId}，或者不是你派的`)
            const entry = running.get(job.jobId)
            if (job.state !== 'running' || entry === undefined) throw new Error(`任务 ${job.jobId} 已经是 ${job.state}，不用取消`)
            return cancelJob(job.jobId, entry, who.kind === 'session' ? String(who.sessionId) : String(who.name ?? '外部调用方'))
        })
    }

    async function recoverMemoryStop(job) {
        const result = await cleanup(routes.get(job.route), job)
        // 原生子代理在旧 Host 内运行。新 Host 清理已记录的子会话和输入后，旧 activation 无需续等。
        const stopped = !job.childSessionId || (core.turns?.open(job.childSessionId) == null
            && result?.some(row => row.id === job.childSessionId && ['archived', 'missing'].includes(row.status)))
        await writeJob(job.jobId, current => ({ ...current, memoryStop: {
            ...current.memoryStop, ...(stopped ? { status: 'stopped', at: now() } : { status: 'unconfirmed' }),
        } }))
    }

    async function recoverJob(job) {
        if (core.waits.resultOf(WAIT_KIND, job.jobId) !== null) {
            await ended(job) // 结局已存但投影可能仍为 running；先修投影，不能误标 lost。
            return
        }
        if (job.state !== 'running') {
            let text
            try { text = job.truncated ? await recoverFullText(job) : job.result }
            catch (error) {
                const reason = describeError(error)
                core.report('delegate/recovery-failed', { text: `派活任务 ${job.jobId} 恢复失败：${reason}` })
                // 明示这是失败和摘要；全文工具按结构化标记拒绝，不把摘要当全文。
                await ended({ ...job, error: `恢复失败：${reason}` }, `恢复失败：取不到全文（${reason}）\n可用摘要：\n${job.result}`, reason)
                return
            }
            await ended(job, text)
            return
        }
        if (running.has(job.jobId)) return
        const route = routes.get(job.route)
        const usageResult = route ? await usageOfJob(route, job) : { usage: job.usage, keepChild: false }
        let text
        let keepChild = usageResult.keepChild
        if (job.route === 'native' && job.childSessionId) {
            try { text = lastAssistantText(await core.readEvents(job.childSessionId)) }
            catch (error) {
                keepChild = true
                core.report('delegate/recovery-failed', { text: `派活任务 ${job.jobId} 的子会话正文没读出来（${describeError(error)}）` })
            }
        }
        if (keepChild) keepChildOnSweep.add(job.jobId)
        if (job.memoryStop?.status === 'stopped' || (job.route === 'native' && job.memoryStop?.status === 'requested')) {
            await ended({ ...job, state: 'cancelled', error: '被 内存守护 取消了', endedAt: now(), usage: usageResult.usage }, text)
            return
        }
        const lost = { ...job, state: 'lost', endedAt: now(), usage: usageResult.usage }
        core.report('delegate/lost', { text: `派活任务 ${job.jobId} 被 Host 重启打断，没有自动重开` })
        try { await ended(lost, text) }
        finally { await cleanup(route, lost) }
    }
    const keepChildOnSweep = new Set()
    // 每条独立恢复；历史坏记录不阻断其它恢复，也不成为新派活的启动前提。
    const recovery = ready.then(async () => {
        const records = [...(await jobs()).entries()]
        await Promise.all(records.map(async ([, job]) => {
            const needsStop = job.route === 'native' && ['requested', 'unconfirmed'].includes(job.memoryStop?.status)
            if (needsStop) recoveringStops.add(job.jobId)
            try {
                await recoverJob(job)
                const current = (await jobs()).get(job.jobId)
                if (needsStop && current.memoryStop?.status !== 'stopped' && ['cancelled', 'lost'].includes(current.state)) await recoverMemoryStop(current)
                else if (current.memoryStop?.status === 'requested') await writeJob(job.jobId, item => ({ ...item, memoryStop: { ...item.memoryStop, status: 'unconfirmed' } }))
            } catch (error) {
                if (job.memoryStop?.status === 'requested') failedStopObservations.add(job.jobId)
                core.report('delegate/internal', { text: `派活任务 ${job.jobId} 恢复出错（${describeError(error)}）` })
            } finally { recoveringStops.delete(job.jobId) }
        }))
        return records.filter(([, job]) => job.route === 'native').map(([id]) => id)
    }).catch(error => core.report('delegate/internal', { text: `派活存储打开失败（${describeError(error)}）` }))

    async function sweepNativeSessions(jobIds) {
        const route = routes.get('native')
        const query = ctx.get('sessionQuery')
        if (!route?.purge || !query) return
        const sessions = await query.listSessions()
        const onDisk = new Set(sessions.filter(row => row.persisted).map(row => row.header.id))
        const table = await jobs()
        for (const jobId of jobIds) {
            const job = table.get(jobId)
            if (job?.route !== 'native' || job.state === 'running') continue
            const childSessionId = onDisk.has(job.childSessionId) ? job.childSessionId : undefined
            const parentSessionId = onDisk.has(job.parentSessionId) ? job.parentSessionId : undefined
            if (childSessionId || parentSessionId) await purge(route, { ...job, childSessionId, parentSessionId }, undefined, { keepChild: keepChildOnSweep.has(jobId) })
        }
    }

    ctx.effect(() => {
        let timer, disposed = false
        recovery.then(jobIds => {
            // 本次启动的任务由各自收尾负责，包括保留未确认停下的会话。
            if (disposed || !jobIds?.length) return
            timer = setTimeout(() => {
                sweepNativeSessions(jobIds).catch(error => core.report('delegate/cleanup-failed', { text: `派活会话启动清理失败（${describeError(error)}）` }))
            }, deps.sweepDelayMs ?? 15_000)
            timer.unref?.()
        })
        return () => { disposed = true; clearTimeout(timer) }
    }, 'delegate-framework: native session sweep')

    async function status(args, exec) {
        const who = core.caller(exec)
        if (!canRead(who)) throw new Error('这个会话不能看派活记录')
        const all = [...(await jobs()).entries()].map(([, { memoryStop, memoryResumeLaunched, ...job }]) => job).filter(job => owns(who, job))
        if (args.jobId !== undefined && args.jobId !== '') {
            const job = all.find(item => item.jobId === args.jobId)
            if (job === undefined) throw new Error(`没有任务 ${args.jobId}，或者不是你派的`)
            if (args.fullText === true) {
                const text = await resultFullText(job)
                return { ...job, result: text, truncated: false, totalChars: Array.from(text).length }
            }
            return { ...job, truncated: job.truncated ?? false, totalChars: job.totalChars ?? Array.from(job.result).length }
        }
        if (args.fullText === true) throw new Error('取全文要给 jobId')
        return all.sort((left, right) => right.startedAt - left.startedAt).slice(0, 20)
            .map(({ result, ...job }) => ({ ...job, truncated: job.truncated ?? false, totalChars: job.totalChars ?? Array.from(result).length, preview: result.slice(0, 200) }))
    }

    if (typeof core.refs?.register === 'function') {
        ctx.effect(() => core.refs.register('delegate', resolveJob), 'delegate-framework: delegate refs')
    }
    const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
    ctx.effect(() => core.tool(defineTool({
        name: 'assistant_test_run',
        description: '运行当前原生可写派活任务工作树的测试。整包含打包检查及扫描；给文件或用例过滤时只测试。结果区分过、不过、没跑到、没起来、被中止；失败原文最多 200 行，截断有标记。',
        parameters: {
            package: { type: 'string', required: true, description: '相对产品 dsh 根的包名，例如 galatea/framework。' },
            files: { type: 'array', items: { type: 'string' }, description: '包 test 下的测试文件名，可多个；不收路径。' },
            pattern: { type: 'string', description: '原样传给 --test-name-pattern 的用例名过滤。' },
        },
        output,
        execute: async (args, exec) => JSON.stringify(await testRunner.run(args ?? {}, core.caller(exec), exec.signal, event => {
            try { exec.agent?.session?.append('delegate-test/waiting', { callId: exec.callId, ...event }, { ignorable: true }) }
            catch (error) { core.report('delegate-test/waiting-event-failed', { text: `未能记录测试排队事件：${describeError(error)}` }) }
        }), null, 1),
    }), { effect: 'write', subagent: true, allow: testRunner.allowed }), 'delegate-framework: test run tool')
    ctx.effect(() => core.tool(defineTool({
        name: 'assistant_delegate',
        description: 'Hand one well-specified task to another model (for example writing code, running commands, or a second-opinion review) and get the result back. '
            + 'Returns a job id at once and automatically registers a delegate-job wait for the caller; the wait service returns the ending once (outside callers use assistant_wait next and ack). '
            + 'The worker starts from an empty conversation: write the task so it stands alone, with the goal, the files involved and how to check the result. '
            + 'For workspace-write tasks, hand over one file or one function at a time and spell out the target shape (signatures, behaviour, what must not change). '
            + 'Analysis and decisions stay with you; check the result before using it.'
            + (Object.keys(config.quotas ?? {}).length > 0 ? ' Call assistant_delegate_quota before dispatching to inspect live remaining plan quotas.' : ''),
        parameters: {
            model: { type: 'string', required: true, description: `A configured alias (${Object.keys(config.models).join(', ') || 'none configured'}) or provider/model.` },
            task: { type: 'string', required: true, description: 'The complete task, self-contained.' },
            cwd: { type: 'string', required: true, description: 'Absolute working directory the worker operates in.' },
            mode: { type: 'string', description: '"read-only" (default) or "workspace-write".' },
            route: { type: 'string', description: 'Route name; defaults to the alias route or config defaultRoute. There is no automatic fallback to another route.' },
        },
        output,
        execute: async (args, exec) => JSON.stringify(await start(args ?? {}, exec), null, 1),
    }), { effect: 'write', team: true, allow: canDelegate }), 'delegate-framework: delegate tool')
    ctx.effect(() => core.tool(defineTool({
        name: 'assistant_delegate_status',
        description: 'Delegated task records: with jobId, the record including the saved result, truncated flag, totalChars and token usage; without, your latest 20 tasks. Add fullText: true with jobId to read the complete result from the saved wait ending. Only tasks you dispatched (the hub sees all).',
        parameters: {
            jobId: { type: 'string', description: 'The job id returned by assistant_delegate.' },
            fullText: { type: 'boolean', description: 'Read the complete saved result for any route; requires jobId. Fails explicitly if the ending is unavailable.' },
        },
        output,
        execute: async (args, exec) => JSON.stringify(await status(args ?? {}, exec), null, 1),
    }), { effect: 'read', team: true, allow: canRead }), 'delegate-framework: status tool')
    ctx.effect(() => core.tool(defineTool({
        name: 'assistant_delegate_quota',
        description: 'Read live remaining quotas and reset times for configured external model plans.',
        parameters: {
            source: { type: 'string', description: 'Optional quota source key or delegated model alias (for example "m4"). Omit to query all configured quota sources.' },
        },
        output,
        execute: async (args, exec) => {
            if (!canRead(core.caller(exec))) throw new Error('这个会话不能查看外部套餐余量')
            return JSON.stringify(await quotaReader.query(args ?? {}), null, 1)
        },
    }), { effect: 'read', team: true, allow: canRead }), 'delegate-framework: quota tool')
    ctx.effect(() => core.tool(defineTool({
        name: 'assistant_delegate_cancel',
        description: 'Cancel a running delegated task. Only tasks you dispatched (the hub can cancel any). Returns at once; the task then ends as cancelled and its record and result notice follow as usual.',
        parameters: { jobId: { type: 'string', required: true, description: 'The job id returned by assistant_delegate.' } },
        output,
        execute: async (args, exec) => JSON.stringify(await cancel(args ?? {}, exec), null, 1),
    }), { effect: 'write', team: true, allow: canDelegate }), 'delegate-framework: cancel tool')
}
