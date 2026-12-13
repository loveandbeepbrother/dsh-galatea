/**
 * CLI 执行方插件（`@loveandbeepbrother/dsh-galatea-cli`）：经命令行编码代理跑 DSH 会话，现在是 Google 的 agy。
 *
 * 登记存储、模型提供方、工具端点、排队快照和执行方能力。启动时核对 agy 版本、补报中断轮并恢复等待队列。
 * 一轮怎么跑见 `adapter.js`。
 *
 * 合同：`docs/specs/dsh-cli-executor.md`；决定：ADR-0009。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli
 */

import { openStorageDomain, sqliteDomainPath } from '@loveandbeepbrother/dsh-galatea/storage'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { freemem, homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { describeError, GATE_CODES, createMemoryJobs, sessionAfter } from '@loveandbeepbrother/dsh-galatea/executor'

import { CliAdapter, DRIVER, EXECUTOR, ROUTE, TIMEOUT_RESUME_SOURCE } from './adapter.js'
import { queryAgyQuota } from './agy/quota-watch.js'
import { createCapacity } from './capacity.js'
import { Config } from './config.js'
import { createForwarder } from './forward.js'
import { registerQueueRoute } from './routes.js'
import { cliDomainSpec, createStore } from './store.js'
import { agyVersion, probeAgyAccount, verifyPinned, watchUpdate } from './version.js'

export const name = 'cli-executor'
export const inject = ['llm', 'agents', 'storageDomain', 'core']
export { Config, TIMEOUT_RESUME_SOURCE }

/** 钩子命令跑的脚本：随包带的 `hook.mjs`。 */
export const HOOK_SCRIPT = fileURLToPath(new URL('./hook.mjs', import.meta.url))

/** 额度恢复后唤醒会话的那条消息的来源。 */
export const QUOTA_SOURCE = 'galatea-cli-quota'
export const MODEL_FALLBACK_SOURCE = 'galatea-cli-fallback'
export const QUOTA_ALERT_SOURCE = 'galatea-cli-quota-alert'

/** 执行方自己放进会话的消息署名。 */
const SPEAKER = Object.freeze({ kind: 'program', plugin: name })

/** 多久看一次用户自己那份 agy。 */
const WATCH_INTERVAL_MS = 24 * 3600_000

/** 版本核对没过时，隔多久才再核一次（启动时一次 --version 超时，比如杀毒软件在扫程序，不该让这个驱动一直不能用）。 */
const VERIFY_RETRY_MS = 5 * 60_000

/** 启动以后多久做那几件后台的事（不挡 Host 启动）。 */
const STARTUP_DELAY_MS = 5_000

/** 凭据记录里的 key：`readRecord` 交回的记录各家写法不一，认 `key`、`payload.key`。 */
export function keyOf(record) {
    const key = record?.key ?? record?.payload?.key
    return typeof key === 'string' && key !== '' ? key : null
}

/**
 * 交给 agy 的底子环境：去掉凭据（和 Agent SDK 执行方一样用官方的 `scrubbedParentEnv`），再去掉只对 DSH 自己有意义、
 * 漏给 agy 开的命令会出事的几项（Electron 当 node 跑的开关、node 的启动参数）。
 */
export function baseEnvOf(env = scrubbedParentEnv()) {
    const out = {}
    for (const [key, value] of Object.entries(env)) {
        if (typeof value !== 'string') continue
        if (/^ELECTRON_/i.test(key) || /^NODE_OPTIONS$/i.test(key)) continue
        out[key] = value
    }
    return out
}

/**
 * Windows 短路径：路径里有空格时换成 8.3 的写法（agy 会把钩子命令里的引号转义坏，命令不能加引号）。拿不到就原样交回，
 * 拼钩子命令时会抛错、报出来。
 */
export function shortPath(path, { platform = process.platform, exec = execFileSync } = {}) {
    if (typeof path !== 'string' || !/\s/.test(path) || platform !== 'win32') return path
    try {
        const out = String(exec('cmd.exe', ['/d', '/c', `for %I in ("${path}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true })).trim()
        return out === '' ? path : out
    } catch {
        return path
    }
}

/** Gemini API 的额度详情不分窗口；核心另取闸门状态。 */
export function quotaDetailOf(snapshot) {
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

/** 读完一个请求体（钩子事件不大）。 */
function readJson(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            } catch (error) {
                reject(error)
            }
        })
        req.on('error', reject)
    })
}

export function apply(ctx, config) {
    wire(ctx, config)
}

/**
 * `apply` 的全部内容。测试经 `overrides` 换掉四样：起进程的作业（`jobs`，换成起假 CLI）、钉住版本的核对（`verify`）、
 * 取真 key（`apiKey`）、启动延时（`startupDelayMs`）和容量闸（`capacity`）。测试也可用 `wrapHooks` 观测真实钩子门面的调用。
 */
export function wire(ctx, config, overrides = {}) {
    const report = (kind, detail) => ctx.core.report(kind, detail)

    // 钩子命令用的 node：DSH 跑在 Electron 里时 process.execPath 是 Electron，拿它跑脚本会开出一个应用，所以那时必须配。
    const node = config.node !== '' ? config.node : (process.versions.electron === undefined ? process.execPath : '')
    if (node === '') report('cli/hook-path', { text: 'DSH 跑在 Electron 里，CLI 执行方要在配置 node 里写跑钩子命令用的 node 程序；没配之前 CLI 会话不跑' })
    const dataRoot = config.dataRoot !== '' ? config.dataRoot : (process.env.DSH_HOME || join(homedir(), '.dsh'))

    // 存储域：首次请求时打开，Host 启动不等它。
    let store
    let domain
    let ready
    const ensureReady = () => {
        ready ??= openStorageDomain(ctx, cliDomainSpec, sqliteDomainPath(ctx, cliDomainSpec)).then((opened) => {
            domain = opened
            store = createStore(opened)
        }).catch((error) => {
            ready = undefined
            throw error
        })
        return ready
    }
    const storeView = {
        // 存储还没打开时（Host 刚启动、还没有过一轮）读不到绑定：先交回没有，同时开始打开。写的一方先等它打开。
        binding: (sessionId) => {
            if (store === undefined) {
                ensureReady().catch(() => {})
                return undefined
            }
            return store.binding(sessionId)
        },
        patch: async (sessionId, change) => {
            await ensureReady()
            return store.patch(sessionId, change)
        },
        running: () => store.running(),
        gate: driver => store.gate(driver),
        watch: driver => store.watch(driver),
    }

    // 钉住的 agy：启动后核对一次版本。过了就一直记着（换了副本要重启 DSH）；没过时这个驱动的轮都写明原因失败，
    // 隔 VERIFY_RETRY_MS 再核一次，同样的原因只报一次。跑 --version 用去掉凭据的环境。
    const versionOf = (path, options = {}) => agyVersion(path, { ...options, env: baseEnvOf() })
    let pinned
    let pinnedAt = 0
    let reportedReason = null
    const verify = overrides.verify ?? (() => {
        if (node === '') return Promise.resolve({ ok: false, version: null, reason: 'DSH 跑在 Electron 里，CLI 执行方要配 node（跑钩子命令用的 node 程序），没配之前不跑' })
        if (pinned === undefined || (pinned.settled?.ok === false && Date.now() - pinnedAt >= VERIFY_RETRY_MS)) {
            pinnedAt = Date.now()
            const checking = verifyPinned({ path: config.drivers.agy.path, versions: config.drivers.agy.versions, versionOf }).then((result) => {
                checking.settled = result
                if (!result.ok && result.reason !== reportedReason) {
                    reportedReason = result.reason
                    report('cli/unverified-version', { text: result.reason, data: { driver: DRIVER, version: result.version } })
                }
                return result
            })
            pinned = checking
        }
        return pinned
    })

    const isAccount = config.drivers.agy.auth === 'account'
    let adapter
    const forwarder = createForwarder({
        // 真 key 只在 DSH 进程里过一下：从凭据服务读，交给转发换进请求头。
        apiKey: overrides.apiKey ?? (async () => {
            const credentials = ctx.get('credentials')
            if (credentials === undefined) throw new Error('当前组合没有凭据服务')
            const key = keyOf(await credentials.readRecord(config.drivers.agy.credential))
            if (key === null) throw new Error(`凭据 ${config.drivers.agy.credential} 里没有 key`)
            return key
        }),
        upstream: config.drivers.agy.upstream,
        report,
        gateOpen: () => adapter?.quota.limited() !== true,
    })

    const platform = overrides.platform ?? process.platform
    const jobs = overrides.jobs ?? createMemoryJobs({ category: EXECUTOR, label: 'agy', platform, report })
    ctx.effect(() => () => jobs.close(), 'cli-executor: memory jobs')
    // 内存余量看 Windows 的提交量余量（经作业对象的常驻助手查）；查不到（不是 Windows、助手起不来）退回可用物理内存。
    const capacity = overrides.capacity ?? createCapacity({
        maxProcesses: () => config.maxProcesses,
        minFreeMB: () => config.minCommitMB,
        slotAlertMinutes: () => config.slotAlertMinutes,
        freeMB: async () => (await jobs.memory?.())?.commitFreeMB ?? Math.floor(freemem() / 1048576),
        bypassSlotsOf: sessionId => ctx.core.sessions.roleOf(sessionId) === 'hub',
        pendingInput: sessionId => ctx.core.turnGate.pendingInput(sessionId),
        titleOf: sessionId => {
            const session = ctx.agents.get(sessionId)?.session
            if (session !== undefined) return ctx.get('sessionTitle')?.get(session)?.title
        },
        onWake: (sessionId, { key }) => ctx.core.wake(sessionId, { key, by: name }),
        store: {
            waiters: async () => {
                await ensureReady()
                return store.waiters()
            },
            putWaiter: async (sessionId, record) => {
                await ensureReady()
                return store.putWaiter(sessionId, record)
            },
            deleteWaiter: async sessionId => {
                await ensureReady()
                return store.deleteWaiter(sessionId)
            },
        },
        report,
    })
    const restoreWaiters = () => capacity.restoreWaiters?.().catch(error => {
        ctx.logger?.warn?.(`galatea-cli: 恢复 CLI 排队时出错（${describeError(error)}）`)
    })
    ctx.core.drain.onEnded(restoreWaiters)
    ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/end') capacity.releaseTurn?.(String(session.id), event.data.turn)
    })
    ctx.on('agent/disposed', ({ agent }) => capacity.disposeSession?.(String(agent.session.id)))
    ctx.inject(['connection'], sub => {
        sub.effect(() => registerQueueRoute(sub.get('connection'), () => capacity.snapshot()), 'cli-executor: queue route')
    })

    const hooks = {
        run: (event, input) => ctx.core.hooks.run(event, input),
        failed: (event, detail) => ctx.core.hooks.failed(event, detail),
        beginTurn: sessionId => ctx.core.hooks.beginTurn(sessionId),
        bindTurn: (sessionId, hookTurn, options) => ctx.core.hooks.bindTurn(sessionId, hookTurn, options),
        abandonTurn: (sessionId, hookTurn, reason) => ctx.core.hooks.abandonTurn(sessionId, hookTurn, reason),
        segments: (sessionId, options) => ctx.core.hooks.segments(sessionId, options),
        SENTINEL: ctx.core.hooks.SENTINEL,
    }
    const { resolve } = ctx.core.provenance
    adapter = new CliAdapter(config, {
        ready: ensureReady,
        resolve,
        store: storeView,
        forwarder,
        hooks: overrides.wrapHooks?.(hooks) ?? hooks,
        subagentAllowed: name => ctx.core.subagentAllowed(name),
        turns: { open: sessionId => ctx.core.turns.open(sessionId) },
        endpoint: {
            open: (sessionId, options) => ctx.core.toolEndpoint.open(sessionId, options),
            close: token => ctx.core.toolEndpoint.close(token),
        },
        segments: {
            open: (conversation, sessionId) => ctx.core.segments.open(conversation, sessionId),
            changes: (conversation, sessionId, options) => ctx.core.segments.changes(conversation, sessionId, options),
        },
        classify: message => ctx.core.classify(message),
        preview: (sessionId, message) => ctx.core.preview(sessionId, message),
        sourceAudience: message => ctx.core.sourceAudience(message),
        attachments: async (sessionId) => {
            await ctx.core.refreshAttachments?.(sessionId)
            return ctx.core.attachments(sessionId, { delivering: true })
        },
        imagePath: ref => {
            if (!ref) return undefined
            try {
                return ctx.get('attachments')?.imageHostPath?.(ref)
            } catch {
                return undefined
            }
        },
        handoffOpening: async (sessionId, path, options) => (await ctx.get('context')?.handoffOpening?.(sessionId, path, options)) ?? null,
        readText: path => readFile(path, 'utf8'),
        effortOf: sessionId => ctx.core.effort.of(sessionId),
        cwdOf: sessionId => ctx.agents.get(sessionId)?.session?.header?.cwd,
        defaultCwd: config.defaultCwd !== '' ? config.defaultCwd : homedir(),
        policyOf: sessionId => ctx.core.sessionPolicy.of(sessionId),
        sessionMcpServers: sessionId => ({ ...(ctx.core.sessionMcpServers?.(sessionId) ?? {}), ...(config.mcpServers ?? {}) }),
        platform,
        jobs,
        capacity,
        verify,
        probeAccount: overrides.probeAccount ?? (() => probeAgyAccount({
            path: config.drivers.agy.path,
            driverEnv: config.drivers.agy.env ?? {},
            env: baseEnvOf(),
            platform,
        })),
        queryQuota: overrides.queryQuota ?? (() => queryAgyQuota({
            path: config.drivers.agy.path,
            driverEnv: config.drivers.agy.env ?? {},
            env: baseEnvOf(),
            platform,
        })),
        alertQuota: overrides.alertQuota ?? (async ({ key, text, entry }) => {
            report('cli/quota-low', { text, data: entry })
            return await ctx.core.deliver('hub', {
                key,
                text,
                source: { kind: QUOTA_ALERT_SOURCE, key },
                speaker: SPEAKER,
            })
        }),
        dataRoot,
        node: shortPath(node),
        hookScript: shortPath(HOOK_SCRIPT),
        // 改了 HOME 以后 git 找不到用户的全局配置：指回原来那份，会话里的提交用用户的身份。
        gitConfig: join(homedir(), '.gitconfig'),
        baseEnv: () => baseEnvOf(),
        quotaStore: {
            load: () => store?.gate(isAccount ? `${DRIVER}:account` : DRIVER).load(),
            save: record => store?.gate(isAccount ? `${DRIVER}:account` : DRIVER).save(record),
        },
        mainSessionId: () => ctx.core.sessions.hub() ?? undefined,
        timezone: () => ctx.core.timezone,
        roleOf: sessionId => ctx.core.sessions.roleOf(sessionId),
        routeOf: async (sessionId, turn) => (await ctx.core.turnRoute?.(sessionId, turn))?.route ?? null,
        agentOf: sessionId => ctx.agents.get(sessionId),
        deliver: (sessionId, message) => ctx.core.deliver(sessionId, message),
        speaker: SPEAKER,
        wake: (sessionId, { key, text }) => ctx.core.deliver(sessionId, { key, text, source: { kind: QUOTA_SOURCE, key }, speaker: SPEAKER }),
        noteSwitch: async (sessionId, { key, text }) => {
            const agent = ctx.agents.get(sessionId)
            if (!agent?.session?.append) return { status: 'unavailable', reason: `会话 ${sessionId} 当前未加载` }
            const message = createUserMessage({
                content: [{ type: 'text', text }],
                source: { kind: MODEL_FALLBACK_SOURCE, form: 'notice', intent: 'context', deliveryKey: key, speaker: SPEAKER },
            })
            agent.session.append('user/message', message, { surfaceOp: 'append' })
            if (typeof agent.session.flush === 'function') await agent.session.flush()
            return { status: 'delivered', messageId: String(message.id) }
        },
        simulateQuotaExhausted: overrides.simulateQuotaExhausted,
        now: overrides.now,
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
        report,
        logger: ctx.logger,
    })

    ctx.effect(() => ctx.core.declareSource(QUOTA_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'cli-executor: quota source')
    ctx.effect(() => ctx.core.declareSource(MODEL_FALLBACK_SOURCE, { intent: 'context', form: 'notice', annotate: false, audience: 'native-only', speaker: SPEAKER }), 'cli-executor: model fallback source')
    ctx.effect(() => ctx.core.declareSource(QUOTA_ALERT_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'cli-executor: quota alert source')
    ctx.effect(() => ctx.core.declareSource(TIMEOUT_RESUME_SOURCE, { intent: 'prompt', form: 'notice', annotate: true, speaker: SPEAKER }), 'cli-executor: timeout resume source')

    // 端点上的两条路径：令牌和用途由端点核对，到这里时已经认出是哪个会话。账号登录模式不经模型转发，不挂 /gemini。
    if (!isAccount) ctx.core.toolEndpoint.route('gemini', (req, res, context) => forwarder.handle(req, res, context))
    ctx.core.toolEndpoint.route('cli-hooks', async (req, res, { sessionId, token }) => {
        let body = null
        let unreadable = null
        try {
            body = await readJson(req)
        } catch (error) {
            unreadable = error
        }
        if (body === null || typeof body !== 'object' || typeof body.event !== 'string') {
            // 认不出是哪个时机：按工具调用前处理，拒绝并经核心报。
            const verdict = ctx.core.hooks.failed('toolBefore', { sessionId, executor: EXECUTOR, stage: 'endpoint', error: unreadable ?? new Error('钩子请求里没有事件名') })
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ stdout: JSON.stringify({ decision: 'deny', reason: verdict.deny }) }))
            return
        }
        if (body.event === 'SteerAck') {
            adapter.ackSteer(token, body.ackId)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{}')
            return
        }
        let result
        let steerAck
        try {
            const hook = await adapter.hookEvent(token, { event: body.event, input: body.input })
            steerAck = hook.steerAck
            result = steerAck === undefined ? hook : hook.result
        } catch (error) {
            // 和别的执行方一样经核心报、由核心定拒绝理由；agy 的事件名换成核心的时机。
            const event = { PreToolUse: 'toolBefore', PostToolUse: 'toolAfter', PreInvocation: 'turnStart', Stop: 'turnEnd' }[body.event] ?? String(body.event)
            const verdict = ctx.core.hooks.failed(event, { sessionId, executor: EXECUTOR, stage: 'endpoint', error })
            result = event === 'toolBefore' ? { decision: 'deny', reason: verdict.deny } : {}
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ stdout: JSON.stringify(result ?? {}), steerAck }))
    })

    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (!agent?.inbox?.nextStep?.some(item => item.id === message?.id)) return
        if (message.role !== 'user') return
        const intent = ctx.core.classify(message)
        if (intent !== 'prompt') return
        adapter.noteSteer(String(agent.session.id), { ...message, source: { ...message.source, intent } })
    })

    ctx.core.executors.register({
        id: EXECUTOR,
        handles: selection => selection?.provider === ROUTE,
        required: {
            runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            newConversation: (sessionId, document, options) => adapter.handoff(String(sessionId), document, options),
            usage: sessionId => adapter.usageOf(String(sessionId)),
        },
        optional: {
            resourceGuard: sessionId => adapter.resourceGuard(String(sessionId)),
            resume: true,
            ...config.skillsDir.trim() === '' ? {} : { skills: true, skillFilter: true },
            steer: (sessionId, { messageId } = {}) => adapter.steerState(String(sessionId), messageId),
            steerSeen: sessionId => adapter.steerSeen(sessionId),
            // API key 模式下开头上下文每次请求都由转发接在系统提示里，压缩不会丢；账号模式只在首轮和变更时附。
            ...isAccount ? {} : { resendAfterCompaction: true },
            hooks: ['turnStart', 'toolBefore', 'toolAfter', 'turnEnd', 'turnSettled'],
            finalDisplay: true,
            quotaGate: {
                state: () => (adapter.quota.limited() ? 'limited' : 'ok'),
                codes: [...GATE_CODES],
                detail: () => ({ ...quotaDetailOf(adapter.quota.snapshot()), label: DRIVER }),
                // 被唤醒的那一轮被准入拦下时，核心调它：闸门记成 handed-over，不再等那一轮、接着唤醒下一个。
                handedOver: sessionId => adapter.quota.handedOver(String(sessionId)),
            },
            boundary: { landed: (sessionId, info) => adapter.boundaryLanded(String(sessionId), info) },
            activity: sessionId => adapter.activity(String(sessionId)),
            queueState: sessionId => adapter.queueState(String(sessionId)),
            ...capacity.tryReserveForTurn === undefined ? {} : { slotGate: {
                acquire: (sessionId, options) => capacity.tryReserveForTurn(sessionId, options),
                enqueue: (sessionId, options) => capacity.enqueueWaiter(sessionId, options),
                releaseTurn: (sessionId, turn) => capacity.releaseTurn(sessionId, turn),
            } },
        },
    })

    // 启动后核对版本、处理重启中断和排队等待项，再每天查一次 agy 更新。
    const startedAt = Date.now()
    let watchTimer
    const watchOnce = async () => {
        if (config.drivers.agy.watch === '') return
        try {
            await ensureReady()
            const slot = store.watch(DRIVER)
            const { next, update, missing } = await watchUpdate({ watch: config.drivers.agy.watch, last: await slot.load(), versionOf })
            if (next !== null) await slot.save(next)
            if (missing) ctx.logger?.debug?.(`galatea-cli: 要看的 agy（${config.drivers.agy.watch}）不在`)
            if (update !== null) {
                report('cli/agy-update-available', {
                    text: `agy 有新版本：${update.from ?? '不明'} → ${update.to ?? '不明'}${update.error ? `（新版本跑 --version 出错：${update.error}）` : ''}。DSH 还用钉住的那份，换版本要先跑探针和 guards 的拒绝用例`,
                    data: { driver: DRIVER, from: update.from, to: update.to },
                })
            }
        } catch (error) {
            ctx.logger?.warn?.(`galatea-cli: 看 agy 新版本时出错：${describeError(error)}`)
        }
    }
    const startup = setTimeout(async () => {
        verify().catch(error => ctx.logger?.warn?.(`galatea-cli: 核对 agy 版本出错：${describeError(error)}`))
        try {
            await ensureReady()
            await adapter.quota.load()
            for (const [sessionId, binding] of store.running()) {
                if (binding.runningSince === null || binding.runningSince >= startedAt) continue
                const when = new Date(binding.runningSince).toLocaleTimeString('zh-CN', { hour12: false, timeZone: ctx.core.timezone })
                const text = `上次重启打断了这个会话正在跑的一轮（${when} 开始），它的回报可能丢了`
                report('turn-failed', { sessionId, text, data: { subject: binding.conversationId ?? sessionId } })
                await ctx.core.attach(sessionId, `turn-interrupted:${binding.conversationId ?? binding.runningSince}`, `（DSH 提示，不是用户发言）${text}。先核对做到了哪一步，再决定要不要接着做。`)
                await store.patch(sessionId, { runningSince: null })
            }
        } catch (error) {
            report('cli/interrupted-check-failed', { text: `查重启打断的轮时出错（${describeError(error)}）` })
        }
        await restoreWaiters()
        await watchOnce()
        watchTimer = setInterval(watchOnce, WATCH_INTERVAL_MS)
        watchTimer.unref?.()
    }, overrides.startupDelayMs ?? STARTUP_DELAY_MS)
    startup.unref?.()

    ctx.effect(() => {
        const registration = ctx.llm.registerAdapter([ROUTE], adapter)
        return () => {
            clearTimeout(startup)
            clearInterval(watchTimer)
            registration()
            adapter.close()
            capacity.close?.()
            domain?.close?.()
        }
    }, 'cli-executor: adapter')
}
