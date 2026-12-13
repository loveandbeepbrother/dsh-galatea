/**
 * Claude Code 执行：把 Claude Code 注册为 DSH 的 `agent-sdk` 模型提供方。
 *
 * 会话在原生模型菜单选择 `agent-sdk` 的模型后，AgentLoop 照常执行并写日志，每次模型请求
 * 交给该会话常驻的 Claude Code 进程（官方 Agent SDK、DSH 自带程序、专用账号目录）。
 * 设计见仓库的 `docs/design.md`。
 *
 * @module @loveandbeepbrother/dsh-galatea-agent-sdk
 */

import { openStorageDomain, sqliteDomainPath } from '@loveandbeepbrother/dsh-galatea/storage'
import net from 'node:net'
import tls from 'node:tls'
import { pathToFileURL } from 'node:url'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { AgentSdkAdapter, EXECUTOR, IMAGE_REMIND_BYTES } from './adapter.js'
import { describeError, createMemoryJobs, gateRecordSchema } from '@loveandbeepbrother/dsh-galatea/executor'
import { createProcessParser, entrypointOf, interruptedTurns } from './transcript.js'
import { DEFAULT_HANDOFF_CHARS, QUOTA_SOURCE, SURFACE_SOURCE } from './plan.js'
import { GATE_CODES, QUOTA_DEFAULTS, sessionAfter } from './quota.js'

/** 内存上限助手起不来、受限会话的进程没开时，这一轮失败的错误码。 */
export const MEMORY_GUARD_DOWN = 'AGENT_SDK_MEMORY_GUARD'

export const name = 'agent-sdk-executor'
export const inject = ['llm', 'agents', 'storageDomain', 'tools', 'core']

/** 提供方路由名，出现在模型菜单与会话记录中。 */
export const ROUTE = 'agent-sdk'

/** 执行方自己放进会话的消息（自己开的一轮、额度恢复后的唤醒）是谁说的。 */
/** 重启前多久以内写过的记录才算这次重启打断的。 */
const INTERRUPTED_WINDOW_MS = 15 * 60_000
const SPEAKER = Object.freeze({ kind: 'program', plugin: 'agent-sdk-executor' })


/** 执行绑定：DSH 会话 → Claude Code 会话与已交给它的最后一条消息。 */
/**
 * 这里拉起的 Claude Code 进程服务哪个 DSH 会话：进程报出会话编号时写下，只追加，不覆盖，交接也不删。
 * 经历库读进程记录时按它归到 DSH 会话（这份记录自己的归属，不靠读取时绑定当下指着谁）。
 */
export const processesDomainSpec = defineDomain({
    name: 'galatea_agent_sdk_processes',
    version: 1,
    layout: 'per-record',
    tables: {
        processes: {
            valueSchema: z.object({ sessionId: z.string(), at: z.number() }).strict(),
        },
    },
})

export const bindingDomainSpec = defineDomain({
    name: 'galatea_agent_sdk',
    // 2：加上这段对话手里的会话开头上下文、自己改过还没换上的节与待交出的交接文档；旧记录没有这几项，照样能读。
    // 4（框架下的执行方）：会话开头上下文改由框架核心按对话键记版本，去掉 held、wrote，加上 conversation；
    // 失败的一轮带着的输入改由框架核心接住，去掉早先的 inflight、unanswered；
    version: 4,
    compatibleVersions: [],
    layout: 'per-record',
    tables: {
        bindings: {
            valueSchema: z.object({
                claudeSessionId: z.string().nullable(),
                lastMessageId: z.string().nullable(),
                updatedAt: z.number(),
                conversation: z.string().nullable().optional(),
                handoff: z.string().nullable().optional(),
                // 这段对话已经知道的 DSH 边界（压缩检查点的 compactionId）；表字段只增不删。
                knownBoundary: z.string().nullable().optional(),
            }).strict(),
        },
    },
})

/** 额度闸门：只有一条记录 `gate`。 */
export const quotaDomainSpec = defineDomain({
    name: 'galatea_agent_sdk_quota',
    version: 1,
    layout: 'per-record',
    tables: {
        gate: {
            valueSchema: gateRecordSchema,
        },
    },
})


export const AUTH_MODES = Object.freeze(['api-key', 'existing-login'])

/**
 * 登录方式的问题（没有问题为 `null`）。必须在配置里明确选一种，没有默认值：
 * - `api-key`：用 `env` 里的 `ANTHROPIC_API_KEY`，按 API 计费；
 * - `existing-login`：用本机 Claude Code 已有的登录。
 * 没选或选了 `api-key` 却没给 key 时，执行方照样登记（模型菜单里看得到），但每一轮都失败并写明怎么改。
 */
export function authProblem(config) {
    if (config.auth === 'existing-login') return null
    if (config.auth === 'api-key') {
        return typeof config.env?.ANTHROPIC_API_KEY === 'string' && config.env.ANTHROPIC_API_KEY !== ''
            ? null
            : 'agent-sdk-executor 的 auth 是 api-key，但 env 里没有 ANTHROPIC_API_KEY：在 profile 里给 agent-sdk-executor 的 env 写上它。'
    }
    return 'agent-sdk-executor 还没选登录方式：在 profile 里给 agent-sdk-executor 写 auth: api-key（并在 env 里写 ANTHROPIC_API_KEY），'
        + '或 auth: existing-login（用本机 Claude Code 已有的登录）。'
}

/** 绝对路径写成 Claude Code 权限规则用的形式：Windows 的 `D:\a\b` 写成 `//d/a/b`（实测 `//D:/` 那种不生效）。 */
export function ruleRoot(path) {
    const full = resolve(path).replace(/\\/g, '/')
    const drive = /^([A-Za-z]):\/(.*)$/.exec(full)
    return drive ? `//${drive[1].toLowerCase()}/${drive[2]}`.replace(/\/$/, '') : `/${full}`.replace(/\/$/, '')
}

/**
 * 核心收窄策略里和执行方无关的禁止规则（`{ kinds, under }`）翻成 Claude Code 的权限规则：
 * 读、搜翻成 `Read(<根>/**)`，写、改翻成 `Edit(<根>/**)`；同样的规则只留一条。别的类别（shell、web、mcp 等）
 * Claude Code 没有按目录写的规则，不翻（这些工具也没有目标路径，核心那边一样挡不住）。
 */
export function claudeDeny(deny) {
    const rules = []
    for (const { kinds, under } of deny) {
        const root = ruleRoot(under)
        if (kinds.includes('read') || kinds.includes('search')) rules.push(`Read(${root}/**)`)
        if (kinds.includes('write') || kinds.includes('edit')) rules.push(`Edit(${root}/**)`)
    }
    return [...new Set(rules)]
}

/** 进程的环境：`api-key` 时去掉订阅登录的令牌，只按 API key 认证。 */
export function processEnv(base, config) {
    const env = { ...base, ...config.env }
    if (config.auth === 'api-key') delete env.CLAUDE_CODE_OAUTH_TOKEN
    return env
}

/** 末端会话环境计划：按真实平台认键，单项请求覆盖父值，重名请求不能声明全保真。 */
function planSessionEnv(base, requested, platform) {
    const identity = key => platform === 'win32' ? key.toUpperCase() : key
    const entries = new Map()
    // Windows 的 Node 子进程环境按排序后的第一个等价键取值；没有请求的父变量保持该语义。
    const baseKeys = Object.keys(base)
    if (platform === 'win32') baseKeys.sort()
    for (const key of baseKeys) {
        const name = identity(key)
        if (!entries.has(name)) entries.set(name, [key, base[key]])
    }
    const requestedKeys = new Set()
    let sessionEnv = true
    for (const [key, value] of Object.entries(requested)) {
        const name = identity(key)
        if (requestedKeys.has(name)) sessionEnv = false
        requestedKeys.add(name)
        entries.set(name, [key, value])
    }
    return { env: Object.fromEntries(entries.values()), sessionEnv }
}

export const Config = Schema.object({
    auth: Schema.union(AUTH_MODES)
        .description('登录方式，必填、没有默认值：api-key 用 env 里的 ANTHROPIC_API_KEY（按 API 计费）；existing-login 用本机 Claude Code 已有的登录'),
    sdkEntry: Schema.string().default('')
        .description('官方 Agent SDK 入口（claude-agent-sdk/sdk.mjs 的路径）；空就用本包依赖装的 @anthropic-ai/claude-agent-sdk。版本决定 opus、sonnet 对应的模型'),
    defaultCwd: Schema.string().default('')
        .description('会话没有工作目录时使用的目录；空就是用户主目录'),
    permissionMode: Schema.union(['auto', 'dontAsk', 'acceptEdits', 'default']).default('auto'),
    shortCacheRoles: Schema.array(Schema.string()).default(['background', 'own-time', 'tidy', 'duty'])
        .description('提示缓存改用 5 分钟（promptCacheTtl: "5m"）的会话角色；其余角色不设，沿用 SDK 默认'),
    models: Schema.array(Schema.object({
        id: Schema.string().required(),
        name: Schema.string().required(),
    })).default([
        { id: 'opus', name: 'Claude Opus（经 Agent SDK）' },
        { id: 'sonnet', name: 'Claude Sonnet（经 Agent SDK）' },
    ]),
    contextWindow: Schema.natural().default(1_000_000)
        .description('报告给 DSH 的上下文大小；Claude Code 自己管理上下文压缩'),
    handoffChars: Schema.natural().default(DEFAULT_HANDOFF_CHARS),
    idleMinutes: Schema.natural().default(30),
    backgroundHours: Schema.natural().default(6)
        .description('还有后台任务在跑时，进程空闲多久才关闭'),
    autoCompactWindow: Schema.natural().default(680_000)
        .description('Claude Code 自动压缩线（token），只作兜底；平时由助手按提醒自己决定何时压缩'),
    disallowedTools: Schema.array(Schema.string()).default([])
        .description('另外不给模型用的 Claude Code 自带工具（例如 Workflow、ScheduleWakeup、ReportFindings）；AskUserQuestion 总是不给'),
    pluginSkills: Schema.array(Schema.string()).required(false).default(undefined)
        .description('不填时不过滤 skill（和 Claude Code 一样）；填了只放行用户级 skill 目录里的全部，加上这里按名字列出的插件 skill'),
    transcriptDirectory: Schema.string().default('')
        .description('这里拉起的 Claude Code 进程写记录的目录（下面一层是各项目的子目录）；空为 CLAUDE_CONFIG_DIR 下的 projects'),
    imageRemindBytes: Schema.natural().default(IMAGE_REMIND_BYTES)
        .description('上次压缩以来进入上下文的图片累计到这么多字节（base64）时，在下一轮开头提醒助手压缩；0 不提醒'),
    mcpServers: Schema.dict(Schema.any()).default({})
        .description('另外给 Claude Code 挂的 MCP 服务器：名字 → 配置（写法同 Agent SDK 的 mcpServers）；名字 dsh 留给产品工具'),
    strictMcpConfig: Schema.boolean().default(false)
        .description('只用这里写明的 MCP 服务器，不继承 Claude Code 自己的配置（用户级、项目级、local）。工作目录在某个仓库或它的工作树里时，那里给外部 CLI 配的服务器不会跟进来；要用的写进 mcpServers'),
    allowedTools: Schema.array(Schema.string()).default([])
        .description('另加的服务器里不用确认就能用的工具（如 mcp__chrome__take_snapshot）；其余照权限模式处理'),
    systemAppend: Schema.string().default('')
        .description('追加在系统提示末尾的说明（例如另加的工具怎么用）'),
    env: Schema.dict(Schema.string()).default({})
        .description('Claude Code 进程的环境变量，叠加在去掉凭据后的 Host 环境之上'),
    retry: Schema.object({
        maxRetries: Schema.natural().default(40),
        initialSeconds: Schema.natural().default(30),
        maxMinutes: Schema.natural().default(10),
    }).default({ maxRetries: 40, initialSeconds: 30, maxMinutes: 10 })
        .description('断网、短暂限流时 DSH 等多久再重试这一轮：间隔从 initialSeconds 起逐次加倍，最长 maxMinutes，共 maxRetries 次；额度用完不在此列'),
    quota: Schema.object({
        probeMinutes: Schema.natural().default(QUOTA_DEFAULTS.probeMinutes)
            .description('额度用完期间多久查一次恢复'),
        resetGraceSeconds: Schema.natural().default(QUOTA_DEFAULTS.resetGraceSeconds)
            .description('到了标注的恢复时间再等多少秒打开闸门、开始唤醒'),
        usageQuery: Schema.boolean().default(QUOTA_DEFAULTS.usageQuery)
            .description('先经 SDK 的用量查询看额度（不经模型）'),
        modelProbe: Schema.boolean().default(QUOTA_DEFAULTS.modelProbe)
            .description('用量查询不可用时，用被拒的模型发一次最小请求查恢复'),
        usagePollMinutes: Schema.natural().default(QUOTA_DEFAULTS.usagePollMinutes)
            .description('额度正常时经在跑的 Claude Code 进程查用量的间隔（给提前提醒用）；0 不查'),
        wakeTurnMinutes: Schema.natural().default(QUOTA_DEFAULTS.wakeTurnMinutes)
            .description('恢复后唤醒一个会话，最多等它这一轮多久再唤醒下一个'),
        wakeAttempts: Schema.natural().default(QUOTA_DEFAULTS.wakeAttempts)
            .description('一个会话最多唤醒几次（被唤醒的那一轮没有正常结束、或 Host 重启后还没答过时再交）'),
        verifyMinutes: Schema.natural().default(QUOTA_DEFAULTS.verifyMinutes)
            .description('恢复后多久核对：有积压的会话到那时还没回过一轮，报 agent-sdk/wake-unanswered'),
    }).default({ ...QUOTA_DEFAULTS })
        .description('额度用完：闸门、查恢复与恢复后的唤醒'),
})

/** 用户级 skill 目录里不算助手 skill 的子目录：claude.ai 同步下来的。 */
const SYNCED_SKILLS = 'synced'

/**
 * 助手能用的 skill：`<CLAUDE_CONFIG_DIR>/skills` 下每个含 SKILL.md 的直接子目录（跟随目录联接与符号链接，`synced` 除外），
 * 加上按名字放行的插件 skill。目录读不了时只有插件 skill。
 * @param configDir - Claude Code 的配置目录；没有设时取 `~/.claude`。
 */
export function visibleSkills(configDir, pluginSkills, logger) {
    const root = join(configDir || join(homedir(), '.claude'), 'skills')
    let own = []
    try {
        own = readdirSync(root)
            .filter(name => name !== SYNCED_SKILLS && existsSync(join(root, name, 'SKILL.md')))
            .sort()
    } catch (error) {
        if (error?.code !== 'ENOENT') logger?.warn?.(`galatea-agent-sdk: 读不了 skill 目录 ${root}：${describeError(error)}`)
    }
    return [...own, ...pluginSkills.filter(name => !own.includes(name))]
}

/** 探测出口用的地址：Claude Code 的 API 入口。 */
export const PROBE_HOST = 'api.anthropic.com'

/**
 * 经 `env` 里的代理与 `PROBE_HOST` 完成一次 TLS 握手，成功即算出口已通。没有配置代理时不探测。
 * 代理对 CONNECT 总是先答 200，所以必须等到握手完成才知道远端连上了。
 */
export function probeEgress(env, { timeoutMs = 15_000, signal } = {}) {
    const raw = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY
    if (!raw) return Promise.resolve(true)
    if (signal?.aborted) return Promise.resolve(false)
    let proxy
    try {
        proxy = new URL(raw)
    } catch {
        return Promise.resolve(true)
    }
    return new Promise((resolve) => {
        let socket
        let secure
        const finish = (ok) => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            secure?.destroy()
            socket?.destroy()
            resolve(ok)
        }
        const onAbort = () => finish(false)
        const timer = setTimeout(() => finish(false), timeoutMs)
        signal?.addEventListener('abort', onAbort, { once: true })
        socket = net.connect(Number(proxy.port || 80), proxy.hostname)
        socket.once('error', () => finish(false))
        socket.once('connect', () => socket.write(`CONNECT ${PROBE_HOST}:443 HTTP/1.1\r\nHost: ${PROBE_HOST}:443\r\n\r\n`))
        let head = ''
        const onData = (chunk) => {
            head += chunk.toString('latin1')
            if (!head.includes('\r\n\r\n')) return
            socket.off('data', onData)
            if (!/^HTTP\/1\.[01] 200/.test(head)) return finish(false)
            secure = tls.connect({ socket, servername: PROBE_HOST })
            secure.once('secureConnect', () => finish(true))
            secure.once('error', () => finish(false))
        }
        socket.on('data', onData)
    })
}

/**
 * 额度闸门的快照换成核心的通用形状（`quotaGate.detail`）：`window` 是用完的那个窗口（Claude 叫 rateLimitType），
 * `windows` 每个窗口只给用量占比和重置时间。`cause`、`reason` 说明这次停用是额度用完还是账号用不了（账号时 `reason` 是 SDK 的错误码）。
 * 状态不在这里给，核心从 `state` 取。
 */
export function quotaDetailOf(snapshot) {
    const windows = Object.fromEntries(Object.entries(snapshot?.windows ?? {})
        .filter(([, window]) => typeof window?.utilization === 'number')
        .map(([type, window]) => [type, { utilization: window.utilization, resetsAt: typeof window.resetsAt === 'number' ? window.resetsAt : null }]))
    return {
        since: snapshot?.since ?? null,
        resetsAt: snapshot?.resetsAt ?? null,
        window: snapshot?.rateLimitType ?? null,
        outageId: snapshot?.outageId ?? null,
        windows,
        cause: snapshot?.cause ?? null,
        reason: snapshot?.reason ?? null,
    }
}

/** 产品工具在 Claude Code 里的 MCP 服务器名；配置里另加的服务器不能用它。 */
export const PRODUCT_SERVER = 'dsh'

export function apply(ctx, config, { platform = process.platform } = {}) {
    // 另加的服务器名和产品工具重名或前缀冲突会混淆公开工具名：启动就报错，不静默覆盖。
    const conflictingServer = Object.keys(config.mcpServers ?? {}).find(server => server === PRODUCT_SERVER || server.startsWith(`${PRODUCT_SERVER}__`))
    if (conflictingServer !== undefined) {
        throw new Error(`galatea-agent-sdk: mcpServers 里不能有名为 ${conflictingServer} 的服务器，这个名字留给框架的产品工具；请改名`)
    }
    let sdk
    let domain
    let quotaDomain
    // 首次请求时才加载 SDK 与打开存储域，Host 启动不等待它们。
    let ready
    const ensureReady = () => {
        ready ??= Promise.all([
            import(config.sdkEntry === '' ? '@anthropic-ai/claude-agent-sdk' : pathToFileURL(config.sdkEntry).href).then((module) => { sdk = module }),
            openStorageDomain(ctx, bindingDomainSpec, sqliteDomainPath(ctx, bindingDomainSpec)).then((opened) => { domain = opened }),
            openStorageDomain(ctx, quotaDomainSpec, sqliteDomainPath(ctx, quotaDomainSpec)).then((opened) => { quotaDomain = opened }),
        ]).catch((error) => {
            ready = undefined
            throw error
        })
        return ready
    }
    const table = () => domain.table('bindings')
    // 进程归属表：启动时开始打开、不等它；用的地方等这个 Promise。
    const processesOpened = openStorageDomain(ctx, processesDomainSpec, sqliteDomainPath(ctx, processesDomainSpec))
    ctx.effect(() => () => {
        processesOpened.then(opened => opened.close?.(), () => {})
    }, 'agent-sdk-executor: processes domain')
    const processes = async () => (await processesOpened).table('processes')
    function noteProcess(sessionId, claudeSessionId) {
        processes().then((table) => {
            if (table.get(claudeSessionId) !== undefined) return
            return table.put(claudeSessionId, { sessionId: String(sessionId), at: Date.now() })
        }).catch(error => ctx.logger?.warn?.(`galatea-agent-sdk: 进程归属没记下（${claudeSessionId} → ${sessionId}）：${describeError(error)}`))
    }
    const attachments = () => {
        const store = ctx.get('attachments')
        if (store === undefined) throw new Error('galatea-agent-sdk: 当前组合没有附件服务，无法转交图片')
        return store
    }

    // 按会话收窄进程：别的插件（team、项目任务）登记在框架核心的 `core.sessionPolicy`，这里每次打开进程时现取。
    // `skills` 是这个会话还能用的 skill 名单；`deny` 是和执行方无关的禁止规则，这里翻成 Claude Code 的（`claudeDeny`）；
    // `env` 并进这个会话进程的环境（子进程继承，比如限制数学库的线程数）；`memoryLimitMB` 是整棵进程树的提交内存上限
    // （Windows 作业对象，见框架的 executor/jobs.js）。几家的怎么合在核心（见核心的 policy.js）；哪一家出错就不开进程：
    // 收窄失败时宁可不跑，也不带着没收窄的权限跑。
    // 几道核对（先搜再答、回复前核对、guards 等）登记在框架核心的 `core.hooks`，执行方在 Claude Code 的钩子里调它。
    const policyOf = sessionId => ctx.core.sessionPolicy.of(sessionId)
    const sessionEnvPlan = sessionId => planSessionEnv(processEnv(scrubbedParentEnv(), config),
        sessionId === undefined ? {} : policyOf(sessionId).env, platform)
    // 声明了内存上限的会话由它起进程、放进作业对象；助手一个执行方一个，插件卸下时关掉。
    const memoryJobs = createMemoryJobs({ category: 'agent-sdk', label: 'Claude Code', platform, report: (kind, detail) => ctx.core.report(kind, detail) })
    ctx.effect(() => () => memoryJobs.close(), 'agent-sdk-executor: memory jobs')
    const { resolve } = ctx.core.provenance
    const adapter = new AgentSdkAdapter(config.defaultCwd === '' ? { ...config, defaultCwd: homedir() } : config, {
        ready: ensureReady,
        resolve,
        // 几道核对在框架核心：执行方在自己的 Claude Code 钩子里调它，判定和合成都在核心那一侧。
        hooks: {
            run: (event, input) => ctx.core.hooks.run(event, input),
            failed: (event, detail) => ctx.core.hooks.failed(event, detail),
            beginTurn: sessionId => ctx.core.hooks.beginTurn(sessionId),
            bindTurn: (sessionId, hookTurn, options) => ctx.core.hooks.bindTurn(sessionId, hookTurn, options),
            detachTurn: (sessionId, hookTurn) => ctx.core.hooks.detachTurn(sessionId, hookTurn),
            abandonTurn: (sessionId, hookTurn, reason) => ctx.core.hooks.abandonTurn(sessionId, hookTurn, reason),
            segments: (sessionId, options) => ctx.core.hooks.segments(sessionId, options),
            SENTINEL: ctx.core.hooks.SENTINEL,
        },
        turns: { open: sessionId => ctx.core.turns.open(sessionId) },
        readFile: path => readFile(path, 'utf8'),
        loadSdk: () => sdk,
        bindings: {
            get: sessionId => table().get(sessionId),
            put: (sessionId, record) => table().put(sessionId, record),
        },
        cwdOf: sessionId => ctx.agents.get(sessionId)?.session?.header?.cwd,
        noteProcess,
        readImage: (ref, target, signal) => attachments().readImageRequest(ref, target, signal),
        imagePath: ref => attachments().imageHostPath(ref),
        // 产品工具经核心的工具端点交：哪些交、谁能调、只读、发起者都在核心那一侧。
        toolEndpoint: sessionId => ctx.core.toolEndpoint.open(sessionId, { guarded: EXECUTOR }),
        sessionMcpServers: sessionId => ctx.core.sessionMcpServers?.(sessionId) ?? {},
        mcpIdentityOf: name => ctx.core.mcpIdentityOf(name),
        subagentAllowed: name => ctx.core.subagentAllowed(name),
        closeToolEndpoint: token => ctx.core.toolEndpoint.close(token),
        // Claude Code 自己开的一轮：经框架核心唯一的入口放进会话，回复往哪去照会话的规矩。
        surface: async (sessionId, { key, text }) => {
            const result = await ctx.core.deliver(sessionId, { key, text, source: { kind: SURFACE_SOURCE, key }, speaker: SPEAKER })
            if (result.status === 'unavailable') throw new Error(`自己开的一轮没交进会话：${result.reason}`)
        },
        // 会话进程的环境再并上各家按会话声明的变量；不带会话的辅助请求只用全局的。
        env: sessionId => sessionEnvPlan(sessionId).env,
        authProblem: () => authProblem(config),
        // 每次打开进程时现读：用户新装的 skill 下一个进程就能用。
        skills: (sessionId) => {
            const limit = policyOf(sessionId).skills
            if (config.pluginSkills === undefined && limit === undefined) return undefined
            const base = visibleSkills(config.env.CLAUDE_CONFIG_DIR, config.pluginSkills ?? [], ctx.logger)
            return limit === undefined ? base : base.filter(name => limit.includes(name))
        },
        deny: sessionId => claudeDeny(policyOf(sessionId).deny),
        // 有内存上限的会话：给 Agent SDK 一个自己起进程的函数；没有上限时不给，照 SDK 的默认起法。
        spawnFor: async (sessionId) => {
            const limitMB = policyOf(sessionId).memoryLimitMB
            // 自己起进程时 SDK 不读标准错误：交给日志，和默认起法一样能看到。
            if (limitMB === undefined) return undefined
            try {
                return await memoryJobs.prepare(sessionId, limitMB, { stderr: line => ctx.logger?.debug?.(`galatea-agent-sdk: ${line}`) })
            } catch (error) {
                // 原因带进这一轮的失败（turn-failed 里能看出是一整类会话的问题，不是这一个会话偶发）。
                throw new LlmError(`内存上限助手起不来（${describeError(error)}）：设了进程内存上限的会话（项目会话、team 成员）现在都开不了轮，这一轮的进程没有开`, MEMORY_GUARD_DOWN)
            }
        },
        // 推理强度按场景定：框架核心汇总核心角色和各包的声明（见 core/effort.js），这里只照着交给进程。
        effortOf: sessionId => ctx.core.effort.of(sessionId),
        // 去节点那一段偶尔丢包，单次握手可能失败：连探两次都不通才算出口不通。
        reachable: async (signal) => {
            const env = processEnv(scrubbedParentEnv(), config)
            return await probeEgress(env, { signal }) || probeEgress(env, { signal })
        },
        readText: path => readFile(path, 'utf8'),
        writeText: (path, text) => writeFile(path, text, 'utf8'),
        // Claude Code 压缩过以后，请框架的上下文模块在 DSH 记录里落边界（没装上下文模块时不落）。
        land: (sessionId, options) => ctx.get('context')?.land?.(sessionId, { ...options, by: ROUTE }) ?? { landed: false, reason: '没装框架的上下文模块' },
        // 交接后的新对话开头带的最近几轮原文（算法在框架的上下文模块；没装时不带）。
        // 交接后的新对话开头怎么拼，只在上下文模块一处。
        // 调用时才取服务（构造这里时上下文模块可能还没登记）；没装时交回 null，适配器只交文档本身。
        handoffOpening: async (sessionId, path, options) => (await ctx.get('context')?.handoffOpening?.(sessionId, path, options)) ?? null,
        // 额度闸门：存在自己的存储域里；恢复后经框架核心的入口唤醒有积压的会话；变化时交给消息渠道发不经模型的提示。
        quotaStore: {
            load: () => quotaDomain?.table('gate').get('gate'),
            save: record => quotaDomain?.table('gate').put('gate', record),
        },
        // 额度恢复后先唤醒中枢；后台会话不唤醒（按角色，不按来源名）。
        mainSessionId: () => ctx.core.sessions.hub() ?? undefined,
        // 给用户看的时间按框架核心的时区写（不读进程环境）。
        timezone: () => ctx.core.timezone,
        roleOf: sessionId => ctx.core.sessions.roleOf(sessionId),
        wake: (sessionId, { key, text }) => ctx.core.deliver(sessionId, { key, text, source: { kind: QUOTA_SOURCE, key }, speaker: SPEAKER }),
        // 恢复后核对没接上的会话，经框架核心报出来（Watchdog 收）。
        report: (kind, detail) => ctx.core.report(kind, detail),
        // Host 重启后判断已交出的唤醒：按会话里的实际事件（恢复后有没有正常结束的一轮、唤醒的话在不在、最后一轮结束没有）。
        sessionState: async (sessionId, { since, marker }) => {
            const query = ctx.get('sessionQuery')
            if (typeof query?.observeSession !== 'function') return null
            let observation
            try {
                observation = await query.observeSession(sessionId, { projectionMode: 'none' })
                return sessionAfter([...observation.events ?? []], { since, marker, resolve })
            } catch {
                return null
            } finally {
                try {
                    observation?.[Symbol.dispose]?.() ?? observation?.dispose?.()
                } catch {
                    // 只读观察的释放失败不影响结论。
                }
            }
        },
        // 提问还是参考由框架核心认，执行方不维护来源表。
        classify: message => ctx.core.classify(message),
        // 交出前先现算（核心的附提醒现算方，比如交接时等回报的事现在怎样了），再取。
        attachments: async (sessionId) => {
            await ctx.core.refreshAttachments?.(sessionId)
            return ctx.core.attachments(sessionId, { delivering: true })
        },
        sourceAudience: message => ctx.core.sourceAudience(message),
        // 轮中插话交给 Claude Code 的文字：核心按 pre-step 的写法加上出处和到达时刻，不改任何状态。
        preview: (sessionId, message) => ctx.core.preview(sessionId, message),
        // 会话开头上下文由框架核心的上下文段给：开新对话、续接、每轮的变更说明、压缩后补发。
        segments: {
            open: (conversation, sessionId) => ctx.core.segments.open(conversation, sessionId),
            changes: (conversation, sessionId, options) => ctx.core.segments.changes(conversation, sessionId, options),
        },
        logger: ctx.logger,
    })

    ctx.provide('agentSdkProcess', {
        reclaimIdle: options => adapter.reclaimIdle(options),
        closeSession: sessionId => adapter.dispose(String(sessionId)),
    })
    // 执行方自己放进会话的两种消息：是提问（要模型作答），正文开头已经写明是系统转交，不用核心再标。
    ctx.effect(() => ctx.core.declareSource(SURFACE_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'agent-sdk-executor: surface source')
    ctx.effect(() => ctx.core.declareSource(QUOTA_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'agent-sdk-executor: quota source')
    // 登记成执行方：模型路由是 agent-sdk 的会话归它。能力的值就是实现：换新对话、用量、主动压缩、
    // 兜底压缩线给框架的上下文模块调（核心六，交接、压缩两个工具由它注册）；额度闸门在这里，核心按它答 quota.state，
    // 闸门管的两类（额度用完、账号用不了）的一轮不算失败，由闸门恢复后唤醒。
    // 经历库在时，把这里拉起的 Claude Code 进程记录注册成它的一个来源：只收发给别的会话的消息、
    // 压缩边界和操作（其余已在 DSH 会话事件里），放进这个进程服务的 DSH 会话。记录格式由执行方自己认（transcript.js），按行读文件用经历库的 parsers.readLines。
    // 归哪个 DSH 会话查进程归属表（进程报出会话编号时写下）；入口是 cli 的是用户直接运行的 Claude Code，不归这里；
    // 程序拉起的、表里查不到的不猜，报一次。
    ctx.inject(['experience'], (sub) => {
        const { parsers } = sub.experience
        const source = sub.experience.registerSource({
            id: 'agent-sdk-process',
            label: 'DSH 里的 Claude Code 进程',
            category: 'dsh',
            pull: async (cursor) => {
                // 经历库以前丢过只有操作、没有条目的批次（读取位置却走过去了）：从头重读一次补回来，条目和操作都按编号不重复。
                const files = cursor?.opsRecovered === true
                    ? { ...cursor.files }
                    : Object.fromEntries(Object.entries(cursor?.files ?? {}).filter(([, item]) => item.cli === true || item.unmapped === true))
                const owners = await processes()
                const entries = []
                const ops = []
                const root = config.transcriptDirectory || (config.env.CLAUDE_CONFIG_DIR ? join(config.env.CLAUDE_CONFIG_DIR, 'projects') : '')
                let projects = []
                if (root !== '') {
                    try {
                        projects = (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory())
                    } catch (error) {
                        if (error?.code !== 'ENOENT') throw error
                    }
                }
                for (const project of projects) {
                    for (const file of await readdir(join(root, project.name))) {
                        if (!file.endsWith('.jsonl')) continue
                        const claudeSessionId = file.slice(0, -'.jsonl'.length)
                        const path = join(root, project.name, file)
                        const before = files[path] ?? { offset: 0, size: -1 }
                        if (before.cli === true) continue
                        const { size } = await stat(path)
                        const thread = owners.get(claudeSessionId)?.sessionId
                        // 大小没变就不再扫；报过查不到归属的，归属表后来补上了照样从头收（进程可能已经结束，文件不会再变）。
                        if (before.size === size && !(before.unmapped === true && thread !== undefined)) continue
                        if (thread === undefined) {
                            const entry = await entrypointOf(path)
                            if (entry === 'cli') files[path] = { cli: true }
                            else if (entry !== undefined) {
                                // 查不到归属的程序记录（例如别的插件拉起的进程，归属表里本来就没有）不猜它属于哪个会话：报一次，
                                // 把当时的大小记进读取位置，之后文件不变就不再报、不再扫（重启也一样）；有了新内容再判断一次。
                                ctx.core.report('experience/unmapped-transcript', { text: `Claude Code 进程记录 ${path} 在进程归属表里查不到服务哪个 DSH 会话，没收进经历库`, data: { file: path } })
                                files[path] = { offset: before.offset ?? 0, size, unmapped: true }
                            }
                            continue
                        }
                        const parser = createProcessParser({ claudeSessionId })
                        const { end } = await parsers.readLines(path, before.offset, (line, offset) => parser.line(line, offset))
                        const result = parser.finish(end)
                        entries.push(...result.entries.map(item => ({ ...item, thread, part: path })))
                        ops.push(...result.ops.map(op => ({ ...op, thread, part: path })))
                        files[path] = { offset: result.resume.offset, size }
                    }
                }
                return { entries, ops, cursor: { files, opsRecovered: true } }
            },
        })
        sub.effect(() => () => source.dispose(), 'agent-sdk-executor: experience source')
    })

    // 上次重启打断的轮：补一条异常，也告诉那个会话，不然回报丢了没人知道。
    const startedAt = Date.now()
    const interruptedCheck = setTimeout(async () => {
        try {
            const root = config.transcriptDirectory || (config.env.CLAUDE_CONFIG_DIR ? join(config.env.CLAUDE_CONFIG_DIR, 'projects') : '')
            if (root === '') return
            for (const { sessionId, conversation, at } of await interruptedTurns({ root, since: startedAt - INTERRUPTED_WINDOW_MS, until: startedAt, owners: await processes() })) {
                if (ctx.core.sessions.roleOf(sessionId) === 'tidy') continue
                const when = new Date(at).toLocaleTimeString('zh-CN', { hour12: false, timeZone: ctx.core.timezone })
                const text = `上次重启打断了这个会话正在跑的一轮（记录停在 ${when}），它的回报可能丢了`
                ctx.core.report('turn-failed', { sessionId, text, data: { subject: conversation } })
                await ctx.core.attach(sessionId, `turn-interrupted:${conversation}`, `（DSH 提示，不是用户发言）${text}。先核对做到了哪一步，再决定要不要接着做。`)
            }
        } catch (error) {
            ctx.core.report('agent-sdk/interrupted-check-failed', { text: `查重启打断的轮时出错（${describeError(error)}）` })
        }
    }, 5_000)
    interruptedCheck.unref?.()
    ctx.effect(() => () => clearTimeout(interruptedCheck), 'agent-sdk-executor: interrupted check')

    ctx.on('agent/disposed', ({ agent }) => adapter.releaseSession(String(agent.session.id)))
    ctx.core.executors.register({
        id: 'agent-sdk',
        handles: selection => selection?.provider === ROUTE,
        required: {
            runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: (sessionId, document, options) => adapter.handoff(String(sessionId), document, options),
            usage: sessionId => adapter.usageOf(String(sessionId)),
        },
        optional: {
            steer: (sessionId, { messageId } = {}) => adapter.steerState(String(sessionId), messageId),
            steerSeen: sessionId => adapter.steerSeen(sessionId),
            resourceGuard: sessionId => {
                // 与实际 query 共用末端组装计划；策略读取失败直接交核心查询诊断。
                return { processTreeMemoryLimit: platform === 'win32', sessionMemoryLimit: platform === 'win32', sessionEnv: sessionEnvPlan(sessionId).sessionEnv }
            },
            processDeny: true,
            resume: true,
            compact: (sessionId, options) => adapter.compact(String(sessionId), options),
            // Claude Code 的 /compact 收要保留什么的说明。
            compactInstructions: true,
            resendAfterCompaction: true,
            fallbackThreshold: {
                set: (tokens, sessionId) => adapter.setFallbackThreshold(tokens, sessionId),
                clear: sessionId => adapter.clearFallbackThreshold(sessionId),
            },
            // 五个时机都在 Claude Code 的钩子里调：提问、工具调用前后、一轮结束前的核对、这一轮结束后的记录。
            hooks: ['turnStart', 'toolBefore', 'toolAfter', 'turnEnd', 'turnSettled'],
            // 后台自己开的一轮：取回它时盖的来源就是 `surface()` 交进会话用的那个（plan.js 的 SURFACE_SOURCE，值是 'agent-sdk'）；
            // 核心只对这个执行方、这个来源免判，别的声明都不认。
            surface: { source: SURFACE_SOURCE },
            finalDisplay: true,
            skills: true,
            skillFilter: true,
            imageAccounting: true,
            // 会话的活动：还在跑的后台任务数量和明细、进程最后一次输出的时间。
            // busy：进程正在跑一轮，包括 Claude Code 自己开的（后台任务结束时），DSH 那边看不到这种。
            activity: (sessionId) => {
                const { background, backgroundJobs, busy, lastOutputAt } = adapter.activity(String(sessionId))
                return { background, backgroundJobs, busy, lastOutputAt }
            },
            // 额度现状：状态只从 state 来；detail 给出口说额度用完、用量提醒要的补充字段（核心的通用形状）。
            // 执行方不再去调消息渠道：渠道自己在一轮结束和定时器上看（执行方不依赖渠道）。
            quotaGate: {
                state: () => (adapter.quota.limited() ? 'limited' : 'ok'),
                codes: [...GATE_CODES],
                detail: () => ({ ...quotaDetailOf(adapter.quota.snapshot()), label: 'Claude' }),
                // 被唤醒的那一轮被准入拦下时，核心调它：闸门记成 handed-over，不再等那一轮、接着唤醒下一个。
                handedOver: sessionId => adapter.quota.handedOver(String(sessionId)),
            },
            // DSH 记录里落下的边界：是这段对话已经知道的内容就记下，之后以它为锚续接（交过的最后一条被它换掉时）。
            boundary: { landed: (sessionId, info) => adapter.boundaryLanded(String(sessionId), info) },
            // 切到别的执行方、历史放不下时，先在这段对话里跑一轮看不见的交接（框架的压缩引擎调）。
            handoffTurn: (sessionId, options) => adapter.handoffTurn(String(sessionId), options),
        },
    })

    // 登录方式没选对：启动时报一次（每一轮也会照这个失败）。
    const unauthenticated = authProblem(config)
    if (unauthenticated !== null) ctx.core.report('agent-sdk/auth-unset', { text: unauthenticated })

    // 轮中插话：会话在跑一轮时插进来的输入（上游 steer，落在收件箱 next-step），是提问的交给执行方，
    // 它在 Claude Code 下一次工具调用后交过去；参考类（附提醒之类）照旧等下一步。
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (!agent?.inbox?.nextStep?.some(item => item.id === message?.id)) return
        if (message.role !== 'user') return
        const intent = ctx.core.classify(message)
        if (intent !== 'prompt') return
        adapter.noteSteer(String(agent.session.id), { ...message, source: { ...message.source, intent } })
    })

    ctx.effect(() => {
        const registration = ctx.llm.registerAdapter([ROUTE], adapter)
        // 额度闸门在 Host 启动时就读出：上次停在额度用完时立即开始查恢复，上次唤醒没做完的接着做。
        const start = setTimeout(() => {
            ensureReady().then(() => adapter.quota.load())
                .catch(error => ctx.logger?.warn?.(`galatea-agent-sdk: 额度闸门没读出来：${describeError(error)}`))
        }, 0)
        start.unref?.()
        return () => {
            clearTimeout(start)
            registration()
            adapter.close()
            domain?.close?.()
            quotaDomain?.close?.()
        }
    }, 'galatea-agent-sdk: adapter')
}
