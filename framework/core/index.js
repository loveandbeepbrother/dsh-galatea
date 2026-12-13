/**
 * 记忆与人格框架的核心：提供服务 `core`。
 *
 * 这一版有：异常出口 `report` / `onReport`、会话角色 `sessions`、消息出处 `provenance`、消息入口 `deliver`、
 * 分类与来源标注 `classify` / `declareSource`、一轮的回复去向 `turnRoute`、一轮的结果 `outcomeOf`、
 * 附提醒 `attach` / `detach` / `pending` / `attachments`（含失败的一轮带着的输入）、上下文段 `segment` / `segments`、
 * 调用方 `caller` 与工具声明 `tool` / `declareTool` / `toolMeta`、工具端点 `toolEndpoint`、
 * 外部调用方的登记 `external`（登记、作废只走主人的设置页路由）、内容库 `content`、执行方 `executors`、钩子 `hooks`、
 * 会话收窄策略 `sessionPolicy` 与额度状态 `quota.state`。
 *
 * 认会话的输入只在一处：`agent/pre-step`。这里依次写出处、给这一步的消息分类并加来源标注，
 * 一轮第一步时还记下开启这一轮的消息和这一轮的回复去向；原生会话的 `turnStart` 也在这里调。
 * 原生的工具前后、轮末经上游的 `tools/pre-execute`、`tools/post-execute`、`agent/turn-stopping` 调 `core.hooks`，
 * 轮末的记录经 `session/event` 的 `turn/end` 交 `turnSettled`（见 `native-hooks.js`）。
 *
 * `core` 是一个 cordis Service：别的插件调 `report` 时，`this.ctx` 是调用方自己的上下文，
 * 所以知道是哪个插件报的，不用另传参数。存储先打开再提供服务，`sessions.hub()` 这类同步读一开始就能用。
 *
 * @module @loveandbeepbrother/dsh-galatea/core
 */

import { openStorageDomain, sqliteDomainPath } from './open-storage-domain.js'
import { describeError } from '../executor/errors.js'
import { createMemoryJobs } from '../executor/jobs.js'
import { createMemoryGuard, memoryGuardDomainSpec } from '../executor/memory-guard.js'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { Service } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { createAttachments, turnsDomainSpec } from './attach.js'
import { ATTACHMENT_MESSAGE_SOURCE, createClassifier } from './classify.js'
import { createDeliver, drainDisposition, hasDeliveryKey, opensTurn, undeliver } from './deliver.js'
import { createDrain, drainDomainSpec } from './drain.js'
import { createTurnGate, turnGateDomainSpec } from './turn-gate.js'
import { createWaits, waitsDomainSpec, registerWaitTool, WAIT_SOURCE } from './waits.js'
import { createEffort } from './effort.js'
import { registerSessionModels } from './models.js'
import { createContent } from './content.js'
import { createEndpoint } from './endpoint.js'
import { createExecutors, executorsDomainSpec } from './executors.js'
import { createExternal, externalDomainSpec, registerExternalRoutes } from './external.js'
import { createHooks, HOOK_EVENTS } from './hooks.js'
import { createReplies, repliesDomainSpec } from './replies.js'
import { createNativeActivity } from './native-activity.js'
import { createJobRunEvents, jobRunDomainSpec } from './job-run-events.js'
import { createNativeHooks } from './native-hooks.js'
import { createAnswerMapping } from './answer-mapping.js'
import { filterSkillCatalog } from './native-skills.js'
import { createNativeQuota, nativeQuotaDomainSpec } from './native-quota.js'
import { createSessionPolicy } from './policy.js'
import { createPrompt } from './prompt.js'
import { createProvenance, provenanceDomainSpec } from './provenance.js'
import { createExits, createQuietHours, resolveTimezone } from './quiet.js'
import { createRefs } from './refs.js'
import { createReports, reportsShared } from './report.js'
import { createSegments, segmentsDomainSpec } from './segments.js'
import { createRoutes, routeOf, physicalOpener } from './routes.js'
import { createHandoffs } from './handoffs.js'
import { createSessions, requiresAdmission, sessionsDomainSpec } from './sessions.js'
import { createSilenceNudge } from './silence-nudge.js'
import { createSizeLimits } from './size-limits.js'
import { createSettings, registerSettingsTool } from './settings.js'
import { ELAPSED_NOTE_MS, arrivalStamp, spanText } from './time.js'
import { UPSTREAM_NATIVE_ONLY_TOOLS, UPSTREAM_SHARED_TOOLS, createTools } from './tools.js'
import { GATE_CODES } from '../executor/quota.js'
import { executorGuidance } from '../executor/guidance.js'
import { STARTER_FILES } from '../starter.js'
import { jobRunStatus } from '../executor/job-run.js'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'

/** 定中枢的命令名：用户在要作中枢的会话里输入 `/hub`。 */
export const HUB_COMMAND = 'hub'

export const name = 'mind-framework-core'
export const inject = ['storageDomain', 'sessionQuery', 'sessions', 'agents', 'systemPrompt', 'tools']

const STARTUP_PLUGINS = new Map([
    ['@loveandbeepbrother/dsh-galatea-channels', 'channels'],
    ['@loveandbeepbrother/dsh-galatea-team', 'team'],
    ['@deepseek-ai/dsh-api-session-controller', 'sessionController'],
])

// Loader.await() 只等任务结算。导入失败没有 fiber，启动失败保留 FAILED fiber。
export function startupReplayStatus(ctx, drainDomain, assembled, teamAdmissionReady) {
    const storage = ctx.storageDomain
    const issues = new Map()
    const required = new Set(['drain'])
    if (storage.get(drainDomainSpec.name) !== drainDomain) issues.set('drain', '排空域未登记为当前服务实例')
    if (!ctx.get('sessionController')) issues.set('sessionController', '会话恢复服务未就绪')
    const channels = ctx.get('assistantChannels')
    const team = ctx.get('team')
    if (channels) required.add('channels')
    if (team) required.add('team')
    for (const entry of ctx.get('loader')?.entries() ?? []) {
        const dependency = STARTUP_PLUGINS.get(entry.options.name)
        if (entry.disabled || dependency === undefined) continue
        required.add(dependency)
        // Cordis FiberState.ACTIVE 编译进官方包，运行时不导出枚举。
        if (entry.fiber?.state !== 2) issues.set(dependency, `补交依赖未启动：${entry.options.name}（${entry.id}）`)
    }
    if (required.has('channels') && !issues.has('channels') && (!channels || !storage.get('galatea_channels'))) {
        issues.set('channels', '渠道恢复服务未就绪（服务或存储）')
    }
    if (required.has('team') && !issues.has('team') && (!storage.get('galatea_team') || !teamAdmissionReady)) {
        issues.set('team', team?.startupReplayError ?? '团队准入存储或登记未就绪')
    }
    return { assembled, issues, required: [...required] }
}

const STARTUP_DEPENDENCY_NAMES = {
    drain: '排空存储', channels: '渠道', team: 'team 存储和准入', sessionController: '会话恢复服务',
}

/** 原生会话的执行方说明段；参数留在核心，因为这是框架内置执行方的专属上下文。 */
export const EXECUTOR_GUIDANCE_SEGMENT = 'mind-framework-executor-guidance'

/** 外部 MCP（chrome、codex 等）的统一使用说明段，对拿到该 MCP 的所有执行方生效。 */
export const EXTERNAL_MCP_GUIDANCE_SEGMENT = 'mind-framework-external-mcp-guidance'

/** 保留的 MCP 服务器名前缀：留给产品工具端点，外部 MCP 配置不能占用。 */
const RESERVED_MCP_SERVER = 'dsh'

/**
 * 解析并过滤框架统一配置的外部 MCP（`config.sessionMcpServers`）。
 * 按角色、会话编号和团队成员筛选并覆盖服务器配置，使各执行方使用一致的工具限制与说明。
 */
export function createSessionMcpResolver(rawConfig, { roleOf = () => null, teamOf = () => null } = {}) {
    const specFields = new Set([
        'command', 'args', 'env', 'cwd', 'serverUrl', 'url', 'headers', 'timeoutSeconds', 'enabledTools', 'disabledTools',
    ])
    const toSet = values => Array.isArray(values) && values.length > 0 ? new Set(values.map(String)) : null
    function copySpec(spec) {
        const copy = { ...spec }
        for (const key of ['args', 'enabledTools', 'disabledTools']) {
            if (Array.isArray(spec[key])) copy[key] = structuredClone(spec[key])
        }
        if (spec.env && typeof spec.env === 'object') copy.env = { ...spec.env }
        if (spec.headers && typeof spec.headers === 'object') copy.headers = { ...spec.headers }
        return copy
    }

    function parseEntry({ roles, sessions, teamMembers, guidance, ...spec }) {
        return {
            spec: copySpec(spec),
            roleSet: toSet(roles),
            sessionSet: toSet(sessions),
            teamMemberSet: toSet(teamMembers),
            guidance: typeof guidance === 'string' ? guidance.trim() : '',
        }
    }

    const entries = []
    if (rawConfig !== undefined && rawConfig !== null && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
        for (const [serverName, rawSpec] of Object.entries(rawConfig)) {
            if (serverName === RESERVED_MCP_SERVER || serverName.startsWith(`${RESERVED_MCP_SERVER}__`)) {
                throw new Error(`mind-framework-core: sessionMcpServers 里不能有名为 ${serverName} 的服务器，这个名字留给产品工具端点`)
            }
            if (rawSpec === null || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) continue
            const { overrides = [], ...base } = rawSpec
            entries.push({
                name: serverName,
                ...parseEntry(base),
                overrides: overrides.map(rawOverride => {
                    const override = parseEntry(rawOverride)
                    override.spec = Object.fromEntries(Object.entries(override.spec).filter(([key]) => specFields.has(key)))
                    return override
                }),
            })
        }
    }

    function matches(entry, sessionId) {
        if (entry.sessionSet !== null && !entry.sessionSet.has(String(sessionId))) return false
        if (entry.roleSet !== null) {
            const role = roleOf(String(sessionId))
            if (role === null || role === undefined || !entry.roleSet.has(String(role))) return false
        }
        if (entry.teamMemberSet !== null) {
            const tm = teamOf(String(sessionId))
            if (!tm || !entry.teamMemberSet.has(`${tm.team}:${tm.member}`)) return false
        }
        return true
    }

    function resolveEntry(entry, sessionId) {
        if (!matches(entry, sessionId)) return null
        const override = entry.overrides.find(item => matches(item, sessionId))
        if (!override) return entry
        return {
            spec: { ...entry.spec, ...override.spec },
            guidance: override.guidance || entry.guidance,
        }
    }

    return Object.freeze({
        names: () => entries.map(entry => entry.name),
        forSession(sessionId) {
            const out = {}
            for (const entry of entries) {
                const resolved = resolveEntry(entry, sessionId)
                if (resolved) out[entry.name] = copySpec(resolved.spec)
            }
            return out
        },
        guidanceFor(sessionId) {
            const parts = []
            for (const entry of entries) {
                const resolved = resolveEntry(entry, sessionId)
                if (resolved?.guidance) parts.push(resolved.guidance)
            }
            return parts.join('\n\n')
        },
        /** 统一按 `enabledTools` / `disabledTools` 在 `toolBefore` 拦下越界外部 MCP 调用（全执行方一致）。 */
        checkTool(sessionId, tool) {
            if (tool?.kind !== 'mcp') return undefined
            const server = tool.mcp?.server
            const toolName = tool.mcp?.tool
            if (typeof server !== 'string' || typeof toolName !== 'string') return undefined
            const entry = entries.find(item => item.name === server)
            if (entry === undefined) return undefined
            const resolved = resolveEntry(entry, sessionId)
            if (!resolved) return undefined
            const enabled = resolved.spec.enabledTools
            if (Array.isArray(enabled) && !enabled.includes(toolName)) {
                return { deny: `外部 MCP 服务器 ${server} 未开放工具 ${toolName}（仅允许：${enabled.join('、') || '无'}）。` }
            }
            const disabled = resolved.spec.disabledTools
            if (Array.isArray(disabled) && disabled.includes(toolName)) {
                return { deny: `外部 MCP 服务器 ${server} 已禁用工具 ${toolName}。` }
            }
            return undefined
        },
    })
}

/** 本插件提供的服务名（暂定）。 */
export const SERVICE = 'core'

/** 调用方上下文所属的插件。 */
function callerOf(ctx) {
    return { kind: 'program', plugin: String(ctx?.fiber?.name ?? 'unknown') }
}

class Core extends Service {
    constructor(ctx, parts) {
        super(ctx, SERVICE)
        this._parts = parts
    }

    get sessions() {
        return this._parts.sessions
    }

    get sizeLimits() {
        return this._parts.sizeLimits
    }

    get dutyEnabled() {
        return this._parts.dutyEnabled
    }

    ensureDuty() {
        return this._parts.ensureDuty()
    }

    get provenance() {
        return this._parts.provenance
    }

    /** 设置项及监听跟着声明它的插件撤销；存储覆盖值保留，见 `settings.js`。 */
    get settings() {
        const { settings } = this._parts
        return {
            declare: spec => this.ctx.effect(() => settings.declare(spec), `mind-framework-core: setting ${spec?.name}`),
            resolve: (sessionId, name) => settings.resolve(sessionId, name),
            resolveSync: (sessionId, name) => settings.resolveSync(sessionId, name),
            resolveProject: (projectId, name) => settings.resolveProject(projectId, name),
            resolveProjectSync: (projectId, name) => settings.resolveProjectSync(projectId, name),
            onChange: (name, listener) => this.ctx.effect(() => settings.onChange(name, listener), `mind-framework-core: setting listener ${name}`),
        }
    }

    /** 待换模型的查询、登记与撤销；写入复用 core.model.next 的校验、串行写入和变更记录。 */
    get models() {
        return {
            /** 包含新对话目标和同执行方轮末切换；同步读取，不改当前模型。 */
            hasPending: sessionId => this._parts.modelSettings.hasPending(sessionId),
            cancelNext: async (sessionId, { source, by = callerOf(this.ctx) } = {}) => {
                const id = String(sessionId)
                try {
                    return await this._parts.modelSettings.cancelNext(id, { source, by })
                } catch (error) {
                    this.report('core/next-model-failed', { sessionId: id, text: `按来源撤销待换模型失败（${describeError(error)}）` })
                    throw error
                }
            },
            scheduleNext: async (sessionId, value, { by = callerOf(this.ctx), source } = {}) => {
                const id = String(sessionId)
                try {
                    return await this._parts.modelSettings.scheduleNext(id, value, { by, source })
                } catch (error) {
                    this.report('core/next-model-failed', { sessionId: id, text: `下一次新对话的目标模型没登记上（${describeError(error)}）` })
                    throw error
                }
            },
        }
    }

    /** 统一的新对话信号：上下文模块在交接 onSwitched 或轮末发现 epoch 变化时调用；返回 Promise<void>。 */
    async conversationStarted(sessionId) {
        const id = String(sessionId)
        try {
            await this._parts.modelSettings.conversationStarted(id)
        } catch (error) {
            this.report('core/next-model-failed', { sessionId: id, text: `新对话的待换模型没选上，目标保留（${describeError(error)}）` })
        }
    }

    /** 交接文档引用登记处，见 `refs.js`。 */
    get refs() {
        return this._parts.refs
    }

    /** 报一条异常，见 `report.js`。 */
    report(kind, detail) {
        this._parts.reports.report(kind, detail, callerOf(this.ctx))
    }

    /** 接收异常，见 `report.js`。 */
    onReport(consumer, options) {
        return this._parts.reports.onReport(consumer, options)
    }

    /** 某个时刻以后、没有消费方接手的异常，按类别归并，见 `report.js`。 */
    unhandledReports(since) {
        return this._parts.reports.unhandled(since)
    }

    /** 把一条消息放进会话，见 `deliver.js`。 */
    deliver(to, message, options) {
        return this._parts.deliver(to, message, options)
    }

    /** 叫醒会话处理已有输入；控制信号经统一投递入口，排空时暂存。 */
    wake(sessionId, options) {
        return this._parts.wake(sessionId, options)
    }

    /** 等待服务；种类声明跟随调用方模块卸载撤销，见 waits.js。 */
    get waits() {
        const { declareKind, register, ended, resultOf, cancel, list, unsettled, next, ack } = this._parts.waits
        return { register, ended, resultOf, cancel, list, unsettled, next, ack,
            declareKind: definition => this.ctx.effect(() => declareKind(definition), `mind-framework-core: wait kind ${definition?.kind}`) }
    }

    /** 交一条有明确作者的 Host 输入，见 `prompt.js`。 */
    prompt(payload, attribution, signal) {
        return this._parts.prompt(payload, attribution, signal)
    }

    /**
     * 一条还在收件箱里的消息，交给模型时会是什么样的文字：照 pre-step 的写法加上出处、来源标注和到达时刻，
     * 不改任何状态（不消耗出处声明和到达时刻）。Agent SDK 执行方轮中插话时用。
     */
    preview(sessionId, message) {
        return this._parts.preview(String(sessionId), message)
    }

    /** 消息携带的首次到达时刻，或核心观察到该会话这条消息 inserted 的时刻；只读。 */
    arrivedAt(sessionId, message) {
        return this._parts.arrivalTime(String(sessionId), message)
    }

    /**
     * 按场景的推理强度，见 `effort.js`：
     * - `declare(sessionId => 档位 | undefined)` 声明自己的会话，跟着调用方插件卸下自动注销；
     * - `of(sessionId)` 交回档位（low、medium、high、xhigh），Agent SDK 执行方每一轮前照着改；
     * - `pick(sessionId, { provider, model })` 交回这个会话用这个模型时该带的 `reasoningEffort`（替会话选模型、起子会话时带上）；
     * - `fit(sessionId)` 给管着的原生会话按它现在的模型套一次（会话不在内存里就不动）。
     */
    get effort() {
        const { effort, effortsOf, fitEffort } = this._parts
        return {
            declare: provider => this.ctx.effect(() => effort.declare(provider), 'mind-framework-core: effort provider'),
            of: sessionId => effort.of(String(sessionId)),
            pick: (sessionId, { provider, model }) => effort.pick(String(sessionId), provider, model, effortsOf),
            fit: sessionId => fitEffort(String(sessionId)),
        }
    }

    get memoryGuard() {
        return { held: this._parts.memoryGuard.held }
    }

    /**
     * 准入闸门，见 `turn-gate.js`：`register`（跟着登记它的插件撤）、`active`、`waiting`、`blockedTurn`、`pendingInput`、`wake`。
     * 判定、记空轮、轮末、对账、启动只在核心里用，不交出去。
     */
    get turnGate() {
        const { turnGate, resumeStartupReplay } = this._parts
        const { register, active, waiting, blockedTurn, pendingInput, wake } = turnGate
        return {
            register: (role, handlers) => this.ctx.effect(() => {
                const unregister = register(role, handlers)
                // team 在开域完成后才登记准入，开域可以晚于 Loader 等待。
                if (role !== 'team') return unregister
                resumeStartupReplay(true)
                return () => {
                    unregister()
                    resumeStartupReplay(false)
                }
            }, `mind-framework-core: turn gate ${role}`),
            active,
            waiting,
            blockedTurn,
            pendingInput,
            wake,
        }
    }

    /**
     * 部署前排空，见 `drain.js`。`onBegin`、`onEnded` 跟着调用方插件卸下自动注销。
     * `begin` 新打上标记时，顺带把空闲会话收件箱里还没开轮的投递挪进核心存着，返回值多一个 `moved`（挪了几条）。
     */
    get drain() {
        const { classifier, drain, stashIdleInboxes } = this._parts
        const listen = (on, label) => fn => this.ctx.effect(() => drain[on](fn), `mind-framework-core: drain ${label}`)
        return {
            get active() { return drain.active },
            status: () => drain.status(),
            unkeyedLeft: () => drain.unkeyedLeft(),
            discardable: message => drainDisposition(message, classifier.declarationOf) === 'discard',
            hasPendingHeld: sessionId => drain.hasPendingHeld(sessionId),
            blocks: drain.blocks,
            begin: async (options) => {
                const mark = await drain.begin(options)
                return mark.fresh ? { ...mark, moved: await stashIdleInboxes(mark.drainId) } : mark
            },
            end: options => drain.end(options),
            onBegin: listen('onBegin', 'begin listener'),
            onEnded: listen('onEnded', 'ended listener'),
            onStartupProgress: listen('onStartupProgress', 'startup progress listener'),
        }
    }

    /** 认一条消息是提问还是参考，见 `classify.js`。 */
    classify(message, options) {
        return this._parts.classifier.classify(message, options)
    }

    /** 这条消息给哪些执行方（`all` / `native-only`），见 `classify.js`。 */
    sourceAudience(message) {
        return this._parts.classifier.audienceOf(message)
    }

    /** 替一个 kind 登记声明，见 `classify.js`。 */
    declareSource(kind, declaration) {
        return this._parts.classifier.declareSource(kind, declaration)
    }

    /** 一个会话的全部日志事件（会话不存在时为空数组）。 */
    readEvents(sessionId) {
        return this._parts.readEvents(String(sessionId))
    }

    /** 某个会话某一轮的结构化回复结果，见 `replies.js`。 */
    replyOf(sessionId, turn, events) {
        return this._parts.replies.replyOf(String(sessionId), turn, events)
    }

    /** 出口对账：明确的等待/不发决定；真正的空回答没有这种决定。 */
    replyDecisionOf(sessionId, turn, events) {
        return this._parts.replies.decisionOf(String(sessionId), turn, events)
    }

    /** 某个会话某一轮的文字段身份副本，见 `replies.js`。 */
    replyPiecesOf(sessionId, turn) {
        return this._parts.replies.piecesOf(String(sessionId), turn)
    }

    /** 某个会话某一轮的结果：与 `replyOf` 同形，见 `replies.js`。 */
    outcomeOf(sessionId, turn) {
        return this.replyOf(sessionId, turn)
    }

    /** 给会话附一条提醒，下一轮交给模型，见 `attach.js`。 */
    attach(sessionId, key, text, options) {
        return this._parts.attachments.attach(sessionId, key, text, options)
    }

    detach(sessionId, key) {
        return this._parts.attachments.detach(sessionId, key)
    }

    pending(sessionId, key) {
        return this._parts.attachments.pending(sessionId, key)
    }

    /** 这个会话还没交到的提醒（执行方按它交给模型）。 */
    attachments(sessionId, options) {
        return this._parts.attachments.list(sessionId, options)
    }

    /**
     * 登记一类附提醒的现算方，见 `attach.js`。跟着登记它的插件：那个插件卸下时自动撤销。
     * @returns 提前撤销。
     */
    refreshAttached(prefix, refresh) {
        return this.ctx.effect(() => this._parts.attachments.registerRefresher(prefix, refresh), `mind-framework-core: attachment refresher ${prefix}`)
    }

    /** 把会话还没交到的、命中了现算方的附提醒现算一遍，见 `attach.js`。 */
    refreshAttachments(sessionId) {
        return this._parts.attachments.refresh(sessionId)
    }

    /**
     * 登记一个上下文段，见 `segments.js`。段跟着登记它的插件：那个插件卸下时自动撤销。
     * @returns 提前撤销。
     */
    segment(definition) {
        return this.ctx.effect(() => this._parts.segments.segment(definition), `mind-framework-core: segment ${definition?.name}`)
    }

    /** 调用方：从 `exec.agent` 所在的会话现算，见 `tools.js`。 */
    caller(exec) {
        return this._parts.tools.caller({ agent: exec?.agent, plugin: this.ctx?.fiber?.name })
    }

    /**
     * 注册一个工具，`allow` 等声明见 `tools.js`。工具跟着注册它的插件：那个插件卸下时自动撤销。
     * @returns 提前撤销。
     */
    tool(definition, meta, options) {
        const tools = this.ctx.get('tools')
        return this.ctx.effect(() => this._parts.tools.register(tools, definition, meta, options), `mind-framework-core: tool ${definition?.name}`)
    }

    /** 登记上游工具的声明（给谁、读还是写、谁能用）。 */
    declareTool(name, meta) {
        this._parts.tools.declareTool(name, meta)
        this._parts.reapplyRestrictions()
    }

    /** 一个工具的声明；没有声明的按默认值，并报一次。 */
    toolMeta(name) {
        return this._parts.tools.metaOf(name)
    }

    /** 子代理能否调这个核心工具；读和显式 subagent: true 的写可用，非核心工具不在此规则内。 */
    subagentAllowed(name) {
        return this._parts.tools.subagentAllowed(name)
    }

    /** 上游 MCP 工具的身份：认出时为 `{ server, tool }`；没声明或有歧义时分别带 `unresolved: 'undeclared'` 或 `'ambiguous'`。 */
    mcpIdentityOf(name) {
        return this._parts.tools.mcpIdentityOf(name)
    }

    /** 带 `mcpServer` 声明的服务器名（含框架统一配置的外部 MCP），守卫用它查自己引用的服务器有没有声明。 */
    mcpServers() {
        return [...new Set([...this._parts.tools.mcpServers(), ...(this._parts.sessionMcp?.names?.() ?? [])])].sort()
    }

    /** 按会话、角色和团队成员解析框架统一配置的外部 MCP 服务器映射（`config.sessionMcpServers`）。 */
    sessionMcpServers(sessionId) {
        return this._parts.sessionMcp?.forSession(String(sessionId)) ?? {}
    }

    /**
     * 这个会话里被同名的别的工具顶掉的核心工具名（部署后的检查用；端点自己也会把它们挡下并报异常）。
     * @returns 工具名的数组，空的表示没有。
     */
    toolsShadowed(sessionId) {
        return this._parts.endpoint.shadowedFor(String(sessionId))
    }

    /**
     * 工具端点：`open(sessionId, { readOnly, scope, guarded, instructions })` 发 `{url, token}`，`close(token)` 作废；
     * `route(name, handler)` 在同一个端口上挂 `/<name>`（跟着登记它的插件撤），见 `endpoint.js`。
     */
    get toolEndpoint() {
        // address：外部入口写发现文件用。
        const { open, close, address } = this._parts.endpoint
        const route = (routeName, handler) => this.ctx.effect(() => this._parts.endpoint.route(routeName, handler), `mind-framework-core: endpoint route ${routeName}`)
        return { open, close, address, route }
    }

    /**
     * 会话收窄策略：`add(provider)`（跟着登记它的插件撤）、`of(sessionId)`，见 `policy.js`。
     * `provider(sessionId)` 交回 `{ skills, deny: [{ kinds, under }], env, memoryLimitMB }` 或 `undefined`。
     */
    get sessionPolicy() {
        const { of, check } = this._parts.sessionPolicy
        const add = provider => this.ctx.effect(() => this._parts.sessionPolicy.add(provider), 'mind-framework-core: session policy')
        return { add, of, check }
    }

    /** 执行方登记、归属和能力查询，见 `executors.js`。 */
    get executors() {
        // gatedFailure：这一轮以这个错误码结束，是不是执行方额度闸门管的那种（持续工作据此等额度恢复再推，不算出错）。
        // activity：会话里还在跑的后台任务数、进程最后一次输出的时间（执行方的可选能力，Watchdog 看任务有没有活动用）。
        const { executorOf, executorFor, has, hasCapability, hasFor, steerState, resourceGuardOf, list, provideNative, gatedFailure, activity, queueState } = this._parts.executors
        // executorOf、has 是异步的：归属读的是会话持久的模型选择。executorFor 按给的模型选择现答（切模型时新旧各问一次）。
        const register = definition => this.ctx.effect(() => this._parts.executors.register(definition), `mind-framework-core: executor ${definition?.id}`)
        return { register, executorOf, executorFor, has, hasCapability, hasFor, steerState, resourceGuardOf, list, provideNative, gatedFailure, activity, queueState }
    }

    /**
     * 钩子：`on`（跟着登记它的插件撤）、`run`、`failed`、`beginTurn`、`bindTurn`、`detachTurn`、`abandonTurn`、`segments`、`SENTINEL`，见 `hooks.js`。
     * 消费方直接调 `core.hooks.on`，不用再包 `ctx.effect`。
     */
    get hooks() {
        const { run, failed, beginTurn, bindTurn, detachTurn, abandonTurn, segments, SENTINEL } = this._parts.hooks
        const on = (event, handler, options) => this.ctx.effect(() => this._parts.hooks.on(event, handler, options), `mind-framework-core: hook ${event}`)
        return { on, run, failed, beginTurn, bindTurn, detachTurn, abandonTurn, segments, SENTINEL }
    }

    /** 当前开轮查询，以及生产者确认已持久重排的首步输入声明。 */
    get turns() {
        return {
            open: sessionId => {
                const current = this._parts.openTurns.get(String(sessionId))
                return current === undefined ? null : { ...current }
            },
            noteRequeued: (sessionId, declaration) => {
                if (typeof sessionId !== 'string' || this._parts.openTurns.get(sessionId)?.turn !== declaration?.turn) {
                    throw new TypeError('重排声明必须属于该会话当前开着的轮')
                }
                this._parts.attachments.noteRequeued(sessionId, declaration)
            },
        }
    }

    /**
     * 额度状态：按这个会话的执行方作答，没有额度闸门的答 `unknown`（读的一方当成"可以继续"）。
     * `detail` 另交补充的字段 `{ since, resetsAt, window, outageId, windows }`（没有的是 null），见 `executors.js`。
     */
    get quota() {
        return {
            state: sessionId => this._parts.executors.quotaState(sessionId),
            detail: sessionId => this._parts.executors.quotaDetail(sessionId),
        }
    }

    /** 内容库：`read`、`list`、`write`、`prepare`，见 `content.js`。内容目录明写成空时调用会抛错。 */
    get content() {
        const content = this._parts.content
        if (content !== undefined) return content
        const missing = () => Promise.reject(new Error('核心没有配置内容目录（contentDirectory），内容库不可用'))
        return { read: missing, list: missing, write: missing, prepare: missing, root: null }
    }

    /** 外部调用方：只开放 `list`（登记、作废只走主人的设置页路由），见 `external.js`。 */
    /** 给用户和模型看的时间用的时区（IANA 名），见配置 `timezone`。只有核心这一份。 */
    get timezone() {
        return this._parts.timezone
    }

    /** 宿主是否声明 Windows 沙箱授权前检查 ACL 传播。 */
    get windowsAclGuard() {
        return this._parts.windowsAclGuard
    }

    /** 休息时段：`inQuiet(at?)`、`nextEnd(at?)`、`describe()`、`config`，见 `quiet.js`。只有核心这一份。 */
    get quietHours() {
        return this._parts.quietHours
    }

    /** 出口登记：`register`（跟着登记它的插件撤）、`servedBy`、`foreground`、`list`、`notify`、`sentBetween`，见 `quiet.js`。 */
    get exits() {
        const { servedBy, foreground, list, notify, sentBetween } = this._parts.exits
        const register = definition => this.ctx.effect(() => this._parts.exits.register(definition), `mind-framework-core: exit ${definition?.id}`)
        return { register, servedBy, foreground, list, notify, sentBetween }
    }

    get external() {
        const { list } = this._parts.external
        return { list }
    }

    /** 给执行方用的：`open`、`changes`、`declareSegment`、`audienceOf`；给体检用的 `preview`，见 `segments.js`。 */
    get segments() {
        const { open, preview, changes, declareSegment, audienceOf } = this._parts.segments
        return { open, preview, changes, declareSegment, audienceOf }
    }

    /** 某个会话某一轮的回复去向 `{ turn, trigger, route }`，没有记录时为 `null`，见 `routes.js`。 */
    async turnRoute(sessionId, turn) {
        return this._parts.routes.get(String(sessionId), turn)
    }

    get handoffs() {
        return this._parts.handoffs
    }

}

/**
 * 原生命令内存上限在核心这一侧的环境变量贡献者，拆成纯函数方便测：
 * - `resolveEnv(execution)`：按子代理所属会话给内存上限，按执行会话自身给事件口令，并可选传提示。
 * @param deps.sessionPolicy - 核心的会话收窄策略（`{ of }`）。
 * @param deps.principalOf - 会话编号 → 按谁的声明管它（子代理交回它所属的会话）。
 * @param deps.tokenOf - 从内存中同步读取会话口令。
 * @param deps.hint - 超限时给用户看的建议。
 * @param deps.onMissingToken - 会话没有口令时报告。
 */
export function createNativeMemoryGuard({ sessionPolicy, principalOf, tokenOf, hint, onMissingToken, noteEnv }) {
    function limitOf(sessionId) {
        return sessionPolicy.of(principalOf(String(sessionId))).memoryLimitMB
    }

    function resolveEnv(execution) {
        const id = execution?.agent?.session?.header?.id
        if (id === undefined || id === null) {
            if (typeof execution?.token === 'symbol') {
                noteEnv(execution.token, { token: null, limitMB: null })
            }
            return {}
        }
        const env = {}
        let limitMB = null
        try {
            const mb = limitOf(id)
            if (Number.isInteger(mb) && mb > 0) {
                limitMB = mb
                env.DSH_MEMORY_LIMIT_MB = String(mb)
            }
        } catch {
            // 没有可用上限时仍传递事件口令。
        }
        const token = tokenOf(id)
        if (token) env.DSH_JOB_RUN_TOKEN = token
        else onMissingToken(id)
        if (hint) env.DSH_JOB_RUN_HINT = hint
        if (typeof execution?.token === 'symbol') {
            noteEnv(execution.token, { token: env.DSH_JOB_RUN_TOKEN ?? null, limitMB })
        }
        return env
    }

    return Object.freeze({ resolveEnv })
}

/**
 * @param config.endpointPort - 工具端点听的本机端口，默认由系统挑一个空的。
 * @param config.externalCwd - 外部调用方会话的工作目录（用户的内容目录），默认是用户主目录。
 * @param config.contentDirectory - 内容库的根目录（用户自己的内容目录）；不给就用 DSH home 下的 `galatea/content`，明写成空串就没有内容库。
 * @param config.starter - `false` 时新建的内容库里不写起步模板（测试用）；默认写人格、长期认知、后台思考三份中性模板。
 * @param config.contentAuthor - 助手提交的作者名，默认"助手"。
 * @param config.timezone - 给用户和模型看的时间按哪个时区写（IANA 名，例如 Asia/Shanghai）；不给就用本机时区。各插件经 `core.timezone`
 *   读这一项，不各自写死或读进程环境（Host 进程的 TZ 可能是为别的用途设的）。
 * @param config.windowsAclGuard - 宿主在 Windows 沙箱授权前检查 ACL 传播时才声明 true，默认 false。
 * @param config.quietHours - 休息时段 `{ start, end, timezone }`，默认 00:00–08:00；时区不写就跟 `timezone` 走。
 * @param config.userAwakeMinutes - 本人在任意入口说过话后视为醒着的窗口，默认 30 分钟。
 * @param config.waits - 等待生产方回调上限 `{ checkTimeoutMs }`，默认 30000，须为正整数毫秒。
 * @param config.turnGate - 准入时间配置 `{ admitTimeoutMs, missingGraceMs }`，默认 10 秒、2 分钟；均为正整数毫秒，不合规时报告并使用默认值。
 * @param config.hooks - 回复核对未解决时的处置 `{ unresolvedReply, unresolvedPrefix, withheldNotice }`；默认分别为 `mark`、`（以下回复没有通过自动检查）`、`（这一轮的回复没有通过自动检查，没有发出）`。
 * @param config.toolDeclarations - 不认识框架的插件（比如开源的语音包）注册的工具的声明 `{ 工具名: { effect, alwaysLoad, … } }`，
 *   由 profile 写，核心照上游工具一样登记；工具名可以用末尾 `*` 声明一个前缀下的工具。
 * @param config.defaultModel - 新会话的默认模型 `<provider>/<model>`，默认空（沿用上游全局默认并报一次）；已有选择不动。
 * @param config.effort - 按场景的推理强度 `{ default, roles }`（档位只能是 low、medium、high、xhigh，写错了核心起不来）：
 *   `default` 是没有任何声明时的档位，默认 high；`roles` 是核心角色给的档位，默认 `{ hub: 'xhigh' }`。别的场景由各包声明。
 * @param config.nativeSystemAppend - 追加在原生执行方说明后的机器专属补充文字；非空字符串才会附加。
 * @param config.nativeQuota - 原生执行方的额度闸门 `{ probeMinutes, providers }`；`providers` 是 `提供方编号 → { product, probeModel }`，
 *   默认接 `openai-codex`（ChatGPT，`gpt-6.3-astra`）和 `deepseek-account`（DeepSeek，`deepseek-flash`），`probeMinutes` 默认 30；
 *   `providers` 写成空对象就是不接闸门。见 `native-quota.js`。
 * @param config.nativeMemoryGuard - 原生会话跑命令的内存上限 `{ enabled, dir, limitHint }`，默认 `{ enabled: false, dir: '', limitHint: '' }`。
 *   `enabled` 为真时给 `ctx.shellEnv` 登记内存上限、事件口令和可选建议；`dir` 空时用 DSH 数据根下的 `galatea/bin`（包装程序 `galatea-job-run.exe` 由部署脚本编译）。
 * @param config.memoryGuard - 会话提交量守护 `{ reclaimPercent, stopPercent, recoverPercent, reportOnly }`。
 * @param deps.logger - 测试用：换掉 Host 日志。
 * @param deps.git - 测试用：换掉 Git 命令。
 * @param deps.now - 测试用：轮次闸门的当前毫秒时间函数。
 * @param deps.timers - 测试用：轮次闸门的 `{ set, clear }` 定时器。
 * @param deps.startupSettled - 测试用：换掉"启动完成"的信号（默认等 Loader 把配置里的插件都装好）。
 * @param deps.dshHome - 测试用：换掉 DSH 运行数据根（没有中枢时给的命令里写它）。
 * @param deps.platform - 测试用：原生资源观察的平台，默认 process.platform。
 * @param deps.nativeWrapperStatus - 测试用：artifact 只读检查，不代表工具接线身份。
 */
export async function apply(ctx, config = {}, deps = {}) {
    const sizeLimits = createSizeLimits(config.sizeLimits, {
        producerSessionOf: team => ctx.get('team')?.producerSessionOf(team) ?? null,
    })
    // 内容目录：没配就用 DSH home 下的 galatea/content；明写成空串是"不要内容库"。
    // 经历库、发现文件这些运行时的数据放在上一层 galatea/，不进用户的内容库（内容库是 git 仓库，数据库进去就跟着提交）。
    const contentRoot = config?.contentDirectory === undefined
        ? (deps.dshHome === undefined ? dshHomePath('galatea', 'content') : `${deps.dshHome}/galatea/content`)
        : (config.contentDirectory || null)
    const dutyConfig = {
        enabled: false,
        sessionId: 'session-assistant-duty',
        sessionTitle: '值班',
        provider: '',
        model: '',
        ...config?.duty,
    }
    const configuredHooks = {
        unresolvedReply: config?.hooks?.unresolvedReply ?? 'mark',
        unresolvedPrefix: config?.hooks?.unresolvedPrefix ?? '（以下回复没有通过自动检查）',
        withheldNotice: config?.hooks?.withheldNotice ?? '（这一轮的回复没有通过自动检查，没有发出）',
    }
    if (!['mark', 'withhold', 'draft'].includes(configuredHooks.unresolvedReply)) throw new TypeError('config.hooks.unresolvedReply 必须是 mark、withhold 或 draft')
    if (typeof configuredHooks.unresolvedPrefix !== 'string' || configuredHooks.unresolvedPrefix.trim() === '') throw new TypeError('config.hooks.unresolvedPrefix 必须是非空字符串')
    if (typeof configuredHooks.withheldNotice !== 'string' || configuredHooks.withheldNotice.trim() === '') throw new TypeError('config.hooks.withheldNotice 必须是非空字符串')
    const hookPolicy = Object.freeze(configuredHooks)
    // 存储域在插件卸下时关掉，并等它关完：同一进程里重新装上核心时才能再打开。
    const domain = await openStorageDomain(ctx, sessionsDomainSpec, sqliteDomainPath(ctx, sessionsDomainSpec))
    ctx.effect(() => () => domain.close?.(), 'mind-framework-core: sessions domain')
    const repliesDomain = await openStorageDomain(ctx, repliesDomainSpec, sqliteDomainPath(ctx, repliesDomainSpec))
    ctx.effect(() => () => repliesDomain.close?.(), 'mind-framework-core: replies domain')
    const turnsDomain = await openStorageDomain(ctx, turnsDomainSpec, sqliteDomainPath(ctx, turnsDomainSpec))
    ctx.effect(() => () => turnsDomain.close?.(), 'mind-framework-core: turns domain')
    const routes = createRoutes(turnsDomain.table('routes'))
    const handoffs = createHandoffs(turnsDomain.table('handoffs'))
    const externalDomain = await openStorageDomain(ctx, externalDomainSpec, sqliteDomainPath(ctx, externalDomainSpec))
    ctx.effect(() => () => externalDomain.close?.(), 'mind-framework-core: external domain')
    const segmentsDomain = await openStorageDomain(ctx, segmentsDomainSpec, sqliteDomainPath(ctx, segmentsDomainSpec))
    ctx.effect(() => () => segmentsDomain.close?.(), 'mind-framework-core: segments domain')
    const executorsDomain = await openStorageDomain(ctx, executorsDomainSpec, sqliteDomainPath(ctx, executorsDomainSpec))
    ctx.effect(() => () => executorsDomain.close?.(), 'mind-framework-core: executors domain')
    const drainDomain = await openStorageDomain(ctx, drainDomainSpec, sqliteDomainPath(ctx, drainDomainSpec))
    ctx.effect(() => () => drainDomain.close?.(), 'mind-framework-core: drain domain')
    const turnGateDomain = await openStorageDomain(ctx, turnGateDomainSpec, sqliteDomainPath(ctx, turnGateDomainSpec))
    ctx.effect(() => () => turnGateDomain.close?.(), 'mind-framework-core: turn gate domain')
    const nativeQuotaDomain = await openStorageDomain(ctx, nativeQuotaDomainSpec, sqliteDomainPath(ctx, nativeQuotaDomainSpec))
    ctx.effect(() => () => nativeQuotaDomain.close?.(), 'mind-framework-core: native quota domain')
    const waitsDomain = await openStorageDomain(ctx, waitsDomainSpec, sqliteDomainPath(ctx, waitsDomainSpec))
    ctx.effect(() => () => waitsDomain.close?.(), 'mind-framework-core: waits domain')
    const provenanceDomain = await ctx.storageDomain.open(provenanceDomainSpec)
    ctx.effect(() => () => provenanceDomain.close?.(), 'mind-framework-core: provenance domain')
    const jobRunDomain = await openStorageDomain(ctx, jobRunDomainSpec, sqliteDomainPath(ctx, jobRunDomainSpec))
    ctx.effect(() => () => jobRunDomain.close?.(), 'mind-framework-core: job run domain')
    const memoryGuardDomain = await ctx.storageDomain.open(memoryGuardDomainSpec)
    ctx.effect(() => () => memoryGuardDomain.close?.(), 'mind-framework-core: memory guard domain')

    // 报告按应用共用一份留存：热重载时消费方先退订、旧核心才卸载，这中间报的异常交给新核心的消费方（report.js）。
    const logger = deps.logger ?? ctx.logger
    const reports = createReports(logger, Date.now, { shared: reportsShared(ctx.root) })
    ctx.effect(() => () => reports.dispose(), 'mind-framework-core: reports')
    const selfReport = (kind, detail) => reports.report(kind, detail, { kind: 'program', plugin: name })
    const classifier = createClassifier({ report: selfReport, hub: () => sessions.hub(), roleOf: id => sessions.roleOf(id) })
    // 启动时清掉部署留下的标记，按目标补交并放行。核心卸下时停掉定时器和补交。
    let stopped = false
    let startupFinished = false
    let startupAssembled = false
    let drainProgressSeq = 0
    const deferredAdapters = new Map()
    const wakingAdapters = new Set()
    const bootId = randomUUID()
    let startupWakeSeq = 0
    let teamAdmissionReady = false
    const reportStartupReplayError = error => selfReport('core/drain-replay-failed', { text: `重启后补交出错（${describeError(error)}）` })
    const startupStatus = () => startupReplayStatus(ctx, drainDomain, startupFinished, teamAdmissionReady)
    const channelReply = { to: 'exit' }
    async function reportStartupStall(stalled) {
        const kind = 'core/drain-replay-stalled'
        const hub = sessions.hub()
        const hubBlocked = hub === null || drain.blocks(hub)
        const privateBlocked = hub === null || drain.blocks(hub, channelReply)
        const status = startupStatus()
        const channels = status.issues.has('channels') ? undefined : ctx.get('assistantChannels')
        const rows = stalled.map(({ dependency, error, targets }) => {
            const counts = Object.entries(targets)
            const count = counts.reduce((total, [, value]) => total + value, 0)
            const recipients = counts.map(([id, value]) => `${id}（${value} 条）`).join('、')
            return `${STARTUP_DEPENDENCY_NAMES[dependency]}：${error}。受影响的核心暂存 ${count} 条${recipients ? `，发给 ${recipients}` : ''}`
        })
        if (channels) {
            const blocked = [...channels.queuedBySession()].filter(([id]) => drain.blocks(id, channelReply))
            rows.push(`渠道排队 ${blocked.reduce((total, [, count]) => total + count, 0)} 条${blocked.length ? `，发给 ${blocked.map(([id, count]) => `${id}（${count} 条）`).join('、')}` : ''}`)
        }
        const text = `启动补交满 10 分钟仍在等待依赖。\n${rows.join('\n')}\n${hub === null ? '当前没有中枢' : `中枢${hubBlocked ? '受' : '未受'}影响，私聊${privateBlocked ? '受' : '未受'}影响`}。`
        const data = { subject: stalled.map(({ dependency }) => dependency).sort().join(','), stalled, hubBlocked, privateBlocked }
        if (!hubBlocked) {
            if (stalled.some(({ dependency }) => dependency === 'channels')) logger.warn(`${kind}：${text}`)
            selfReport(kind, { text, data: { ...data, impact: 'sessions-blocked' } })
            return
        }
        let statusText
        if (!channels || hub === null) {
            statusText = hub === null ? '没有中枢可选私聊' : '渠道未就绪'
        } else {
            try {
                const result = await channels.push({ sessionId: hub, text, privateOnly: true })
                if ((result.status === 'sent' && result.sent > 0) || result.status === 'queued' || result.status === 'sending') {
                    logger.info(`${kind}：私聊直发 ${result.status}`)
                    return
                }
                statusText = result.reason ?? `${result.status}（已发 ${result.sent ?? 0} 条）`
            } catch (error) {
                statusText = describeError(error)
            }
        }
        const detail = `${text}\n私聊直发未确认送达：${statusText}。`
        logger.warn(`${kind}：${detail}`)
        selfReport(kind, { text: detail, data })
    }
    const drain = createDrain({
        table: table => drainDomain.table(table),
        deliver: (to, message, stashReplay) => deliver(to, message, undefined, stashReplay ?? {}),
        resolveTarget: to => to === 'hub' ? sessions.hub() : to === 'duty' ? (sessions.duty() ?? sessions.hub()) : to,
        declarationOf: classifier.declarationOf,
        report: selfReport,
        now: deps.now,
        timers: deps.timers,
        retryStash: (sessionId, id) => stashSession(sessionId, id),
        startupStatus,
        dependenciesOf: (sessionId, reply) => {
            const dependencies = []
            if (!ctx.agents.get(SessionId(sessionId))) dependencies.push('sessionController')
            if (sessions.roleOf(sessionId) === 'team') dependencies.push('team')
            if (reply?.to === 'exit') dependencies.push('channels')
            return dependencies
        },
        reportStartupStall,
    })
    ctx.effect(() => () => {
        stopped = true
        deferredAdapters.clear()
        drain.dispose()
    }, 'mind-framework-core: drain timers')
    const restored = await drain.start()
    function resumeStartupReplay(teamReady = teamAdmissionReady) {
        teamAdmissionReady = teamReady
        if (stopped || !startupFinished) return
        void drain.replayHeld('restart').finally(() => { drainProgressSeq += 1; flushDeferredAdapters() }).catch(reportStartupReplayError)
    }
    // 补交要等 apply 走完：没有 Loader 的组合里 startupSettled 马上就好，那时 deliver 还没建出来。
    let markApplied
    const applied = new Promise((resolve) => { markApplied = resolve })
    function isStashCandidate(message) {
        if (hasDeliveryKey(message)) return true
        return drainDisposition(message, classifier.declarationOf) === 'stash'
            && String(message.id ?? '') !== ''
            && (message.content ?? []).some(block => block.type === 'image' || (block.type === 'text' && block.text.trim() !== ''))
    }

    async function inboxWakeups(sessionId) {
        const wakeups = new Map()
        for (const event of await readEvents(sessionId)) {
            if (event.type !== 'agent/inbox/spliced') continue
            const { inserted, placement } = event.data
            for (const [index, message] of inserted.entries()) {
                const wakeup = placement?.[index]?.wakeup
                if (typeof wakeup === 'boolean') wakeups.set(String(message.id), wakeup)
            }
        }
        return wakeups
    }

    /** 单会话挪存：在登记 ticket 前同步拍快照，确保同会话的在途操作能与 end 汇合。 */
    async function stashSession(sessionId, drainId) {
        const id = String(sessionId)
        const target = sessions.isStoredDuty(id) ? 'duty' : id
        const agent = ctx.agents?.get?.(SessionId(id)) ?? ctx.agents?.list?.().find(item => String(item?.session?.id) === id)
        if (!agent?.inbox || agent.status !== 'idle') return 0
        const nextTurn = [...(agent.inbox.nextTurn ?? [])]
        const nextStep = [...(agent.inbox.nextStep ?? [])]
        const candidates = [
            ...nextStep.filter(isStashCandidate).map(message => ({ message, wake: 'none' })),
            ...nextTurn.filter(isStashCandidate).map(message => ({ message, wake: 'next-turn' })),
        ]
        const ticket = drain.registerStash(drainId, id, candidates.length)
        if (ticket === null) return 0

        let moved = 0
        let reason = null
        let wakeups
        try {
            for (let index = 0; index < candidates.length; index += 1) {
                const { message, wake } = candidates[index]
                try {
                    let unkeyed
                    if (!hasDeliveryKey(message)) {
                        wakeups ??= await inboxWakeups(id)
                        unkeyed = {
                            wakeup: wakeups.get(String(message.id)) ?? wake === 'next-turn',
                            declaration: classifier.declarationOf(message.source?.kind, message.source?.form),
                        }
                    }
                    const { stashReplay, ...delivery } = undeliver(message, wake, unkeyed)
                    await drain.hold(stashReplay?.exactTarget ? id : target, delivery, ticket.positions[index], stashReplay)
                    agent.inbox.remove(message.id)
                    moved += 1
                } catch (error) {
                    reason = describeError(error)
                    break
                }
            }
            const remainingUnkeyed = [
                ...(agent.inbox.nextTurn ?? []),
                ...(agent.inbox.nextStep ?? []),
            ].filter(message => !isStashCandidate(message) && drainDisposition(message, classifier.declarationOf) !== 'discard')
            const seen = new Set()
            const items = remainingUnkeyed.flatMap(message => {
                const messageId = message?.id === undefined || message?.id === null ? '' : String(message.id)
                if (seen.has(messageId)) return []
                if (messageId !== '') seen.add(messageId)
                const kind = message?.source?.kind
                return [{ messageId, sourceKind: typeof kind === 'string' && kind !== '' ? kind : 'unknown' }]
            })
            try {
                await drain.recordUnkeyed(ticket, items)
                if (items.length > 0) {
                    const bySource = items.reduce((counts, item) => {
                        counts[item.sourceKind] = (counts[item.sourceKind] ?? 0) + 1
                        return counts
                    }, {})
                    selfReport('core/turn-gate-drain-unkeyed', {
                        sessionId: id,
                        text: `排空时这些会话里还剩 ${items.length} 条没投递键的输入，Host 卸载时可能丢失`,
                        data: { sessionId: id, count: items.length, bySource },
                    })
                }
            } catch (error) {
                selfReport('core/turn-gate-drain-unkeyed-record-failed', {
                    sessionId: id,
                    text: `记录会话 ${id} 的无键输入证据失败（${describeError(error)}）`,
                })
            }
        } finally {
            const remaining = [...(agent.inbox.nextTurn ?? []), ...(agent.inbox.nextStep ?? [])]
                .filter(isStashCandidate).length
            drain.finishStash(ticket, { remaining, reason })
        }
        return moved
    }

    /** 排空开始时扫描空闲会话；缺少 drainId 不能接受挪存。 */
    async function stashIdleInboxes(drainId) {
        if (!drainId) return 0
        let moved = 0
        for (const agent of ctx.agents?.list?.() ?? []) {
            if (agent.status !== 'idle') continue
            moved += await stashSession(String(agent.session.id), drainId)
        }
        return moved
    }

    // agent/status 在状态切换后同步派发；立刻登记挪存，不把异步回调等待交回上游。
    ctx.on('agent/status', ({ agent, status }) => {
        if (status !== 'idle') return
        stashDuringDrain(agent)
    })

    function stashDuringDrain(agent) {
        const state = drain.status()
        if (state.phase !== 'draining' || !state.drainId) return
        const sessionId = String(agent?.session?.id ?? '')
        if (!sessionId) return
        Promise.resolve(stashSession(sessionId, state.drainId)).catch(error => {
            selfReport('core/drain-stash-failed', {
                sessionId,
                text: `挪存会话 ${sessionId} 的输入失败（${describeError(error)}）`,
                data: { sessionId, drainId: state.drainId },
            })
        })
    }

    /** 一个会话的全部日志事件；只要事件，不算投影。 */
    async function readEvents(sessionId) {
        let observation
        try {
            observation = await ctx.sessionQuery.observeSession(SessionId(sessionId), { projectionMode: 'none' })
        } catch (error) {
            if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return []
            throw error
        }
        try {
            return [...observation.events]
        } finally {
            try {
                observation?.[Symbol.dispose]?.() ?? observation?.dispose?.()
            } catch {
                // 只读观察的释放失败不影响结论。
            }
        }
    }

    /** 会话不在内存里就经上游公开的 `sessionController.resolveAgent` 恢复；它不抛错，交回 `{agent}` 或 `{error}`。 */
    async function resolveAgent(sessionId) {
        const live = ctx.agents.get(SessionId(sessionId))
        if (live !== undefined) return live
        const controller = ctx.get('sessionController')
        if (controller === undefined) throw new Error('会话不在内存里，而当前组合没有 sessionController 可以恢复它')
        const found = await controller.resolveAgent(SessionId(sessionId))
        if ('error' in found) throw found.error
        return found.agent
    }

    const sessions = createSessions(domain, {
        headerOf: id => ctx.agents.get(SessionId(id))?.session?.header,
        workspaces: () => ctx.get('workspaceRegistry')?.list() ?? [],
        excludedRoot: contentRoot,
        dutyEnabled: () => dutyConfig.enabled,
    })
    let dutyPending
    function ensureDuty() {
        if (!dutyConfig.enabled) return Promise.resolve(null)
        dutyPending ??= prepareDuty().finally(() => { dutyPending = undefined })
        return dutyPending
    }

    async function prepareDuty() {
        const existing = sessions.duty()
        if (existing !== null) {
            await resolveAgent(existing)
            return existing
        }
        const controller = ctx.get('sessionController')
        const hub = sessions.hub()
        if (controller === undefined || hub === null) return null
        const cwd = (await resolveAgent(hub)).session.header.cwd
        const { sessionId: id, sessionTitle: title, provider, model } = dutyConfig
        let agent
        try {
            agent = await resolveAgent(id)
        } catch (error) {
            if (error?.code !== 'session/not-found') throw error
            await controller.create({ cwd, sessionId: SessionId(id) })
            agent = await resolveAgent(id)
        }
        if (provider && model) {
            const selected = agent.model.current()
            if (selected?.provider !== provider || selected.model !== model) await agent.model.select({ provider, model })
        }
        try {
            await controller.rename?.({ sessionId: id, title })
        } catch (error) {
            selfReport('core/duty-rename-failed', { sessionId: id, text: `值班会话改名失败（${describeError(error)}）` })
        }
        await sessions.setDuty(id, { by: { kind: 'program', plugin: name } })
        return id
    }
    const settings = createSettings(domain, {
        sessions,
        sessionExists: async id => {
            if (ctx.agents.get(SessionId(id)) !== undefined) return true
            let observation
            try {
                observation = await ctx.sessionQuery.observeSession(SessionId(id), { projectionMode: 'none' })
            } catch (error) {
                if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return false
                throw error
            }
            observation?.[Symbol.dispose]?.() ?? observation?.dispose?.()
            return true
        },
        projectExists: id => (ctx.get('workspaceRegistry')?.list() ?? []).some(project => String(project.id) === id),
        report: selfReport,
    })
    // session/disposed（及 api-session/removed）也会在释放冷会话时触发，不是持久删除事件，不能据此删设置。
    const provenance = createProvenance({ readEvents, declarationOf: kind => classifier.declarationOf(kind),
        table: provenanceDomain.table('user_spoke'), now: deps.now ?? Date.now,
        awakeMinutes: config?.userAwakeMinutes,
        listSessions: () => ctx.sessionQuery.listSessions(), report: selfReport,
        pendingUserInputs: sessionId => {
            const inbox = ctx.agents.get(SessionId(sessionId))?.inbox
            return [...(inbox?.nextTurn ?? []), ...(inbox?.nextStep ?? [])]
                .filter(message => message.source?.kind === 'user' && message.source?.principal?.kind === 'owner')
                .map(message => ({ sessionId: String(sessionId), messageId: String(message.id), at: message.source?.arrivedAt ?? arrivalTime(sessionId, message) }))
        },
    })
    const timezone = resolveTimezone(config?.timezone)
    const refs = createRefs()
    const attachments = createAttachments(turnsDomain, {
        readEvents,
        resolve: provenance.resolve,
        hub: sessions.hub,
        duty: sessions.duty,
        dutyEnabled: () => dutyConfig.enabled,
        timezone,
        report: selfReport,
        gatedFailure: (sessionId, code) => executors.gatedFailure(sessionId, code),
    })
    const segments = createSegments(segmentsDomain, {
        systemPrompt: ctx.systemPrompt,
        report: selfReport,
        roleOf: id => sessions.roleOf(id),
    })
    ctx.effect(() => segments.segment({
        name: EXECUTOR_GUIDANCE_SEGMENT,
        order: 100,
        audience: 'native-only',
        nativeTarget: 'section',
        text: () => {
            const guidance = executorGuidance({
                opening: '你的人格、长期认知、常驻记忆、记忆目录、待告知留言和各插件的约定等在系统提示和运行时上下文里，每次请求都是最新版本；',
                toolsFrom: '名字都以 `assistant_` 开头',
                background: '放到后台的子代理或命令有了结果时，你会自己接着处理一轮；这一轮最后的那段文字同样是回复，像平常一样说就好。',
            })
            return typeof config.nativeSystemAppend === 'string' && config.nativeSystemAppend.length > 0
                ? `${guidance}\n${config.nativeSystemAppend}`
                : guidance
        },
    }), 'mind-framework-core: executor guidance segment')
    const sessionMcp = createSessionMcpResolver(config?.sessionMcpServers, {
        roleOf: id => sessions.roleOf(id),
        teamOf: id => sessions.teamOf(id),
    })
    ctx.effect(() => segments.segment({
        name: EXTERNAL_MCP_GUIDANCE_SEGMENT,
        order: 260,
        audience: 'opening',
        nativeTarget: 'section',
        onChange: 'full',
        text: ({ sessionId }) => sessionMcp.guidanceFor(sessionId),
    }), 'mind-framework-core: external mcp guidance segment')
    ctx.on('system-prompt/assemble', (_assembly, context, next) => segments.assemble(context, next))
    let external
    const tools = createTools({
        roleOf: id => sessions.roleOf(id),
        headerOf: id => ctx.agents.get(SessionId(id))?.session?.header,
        externalOf: id => external?.bySession(id),
        report: selfReport,
    })
    /**
     * 会话持久的模型选择：在内存里先读 Agent 的；不在就读日志里最后一条 `model/selection`；
     * 没记过选择的会话跟着默认模型走（上游的规矩，`session-controller/src/agent.ts:466`）；会话不存在为 `undefined`。
     */
    async function selectionOf(id) {
        const live = ctx.agents.get(SessionId(id))?.model?.current?.()
        if (live !== undefined) return live
        // 区分"会话不存在"和"会话还没有事件"：刚建的会话只有 header。
        let events
        try {
            const observation = await ctx.sessionQuery.observeSession(SessionId(id), { projectionMode: 'none' })
            try {
                events = [...observation.events]
            } finally {
                observation?.[Symbol.dispose]?.()
            }
        } catch (error) {
            if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
            throw error
        }
        const recorded = events.findLast(event => event?.type === 'model/selection')?.data
        if (recorded !== undefined) return recorded
        return ctx.get('agentDefaultModel')?.currentSelection?.()
    }
    const executors = createExecutors({ selectionOf, report: selfReport, domain: executorsDomain })
    ctx.effect(() => () => executors.dispose(), 'mind-framework-core: executor resource queries')
    // 原生会话的活动：在不在跑一轮、最后一次有输出的时刻、还在跑的后台任务数（Watchdog 看项目任务多久没活动、
    // 会话闲没闲时用，见 `native-activity.js`）。模型流和后台任务的输出由下面两处订阅记下。
    const nativeActivity = createNativeActivity({ agents: ctx.agents, jobs: () => ctx.get('jobs') })
    const nativeMemoryGuardConfig = {
        enabled: config.nativeMemoryGuard?.enabled === true,
        dir: typeof config.nativeMemoryGuard?.dir === 'string' && config.nativeMemoryGuard.dir !== ''
            ? config.nativeMemoryGuard.dir
            : (deps.dshHome === undefined ? dshHomePath('galatea', 'bin') : `${deps.dshHome}/galatea/bin`),
        limitHint: typeof config.nativeMemoryGuard?.limitHint === 'string' ? config.nativeMemoryGuard.limitHint : '',
    }
    let jobRunEvents
    const jobRunUnavailableAt = new Map()
    function noteJobRunUnavailable(cause, text) {
        const at = Date.now()
        const last = jobRunUnavailableAt.get(cause)
        if (last !== undefined && at - last < 60 * 60 * 1000) return
        jobRunUnavailableAt.set(cause, at)
        selfReport('core/native-job-run-unmonitored', { text, data: { cause } })
    }
    // 放在命令事件之前：命令事件装上时会接手上一个核心实例没核完的取消检查，检查马上要判会话是不是原生。
    /** “这个会话是不是原生”的缓存：模型流每片都来，每次去读会话的模型选择太费；1 分钟内的答案照用。 */
    const NATIVE_CACHE_MS = 60_000
    const nativeCache = new Map()
    /** 缓存里的答案；没有或过期是 undefined。 */
    function cachedNative(sessionId) {
        const cached = nativeCache.get(sessionId)
        if (cached === undefined || Date.now() - cached.at >= NATIVE_CACHE_MS) return undefined
        return cached.native
    }
    /** 这个会话归不归原生；读不出归属时当不是（下次再读）。 */
    async function isNativeSession(sessionId) {
        const id = String(sessionId)
        const cached = cachedNative(id)
        if (cached !== undefined) return cached
        let native = false
        try {
            native = (await executors.executorOf(id))?.id === 'native'
        } catch {
            native = false
        }
        nativeCache.delete(id)
        nativeCache.set(id, { native, at: Date.now() })
        while (nativeCache.size > 2000) nativeCache.delete(nativeCache.keys().next().value)
        return native
    }
    // 原生命令内存上限：口令存在存储域里，resolver 只同步读内存。先把存着的口令读进来、给已有会话补上，
    // 再订作业事件：订上以后的补扫要用口令认行；读进来之前就补发，会生成新口令盖掉存着的，已经在跑的命令就认不出了。
    if (nativeMemoryGuardConfig.enabled) {
        jobRunEvents = createJobRunEvents({
            tokens: () => jobRunDomain.table('tokens'),
            report: selfReport,
            isNativeSession,
            // 上游 `job/registered` 的 `toolCall.callId` 是起这个作业的那次调用（PTC 里是子调用），和 `tools/post-execute` 的 `exec.callId` 是同一个。
            toolCallOfJob: async (sessionId, jobId) => {
                const events = await readEvents(sessionId)
                const registered = events.find(event => event?.type === 'job/registered' && String(event.data?.jobId) === String(jobId))
                return registered?.data?.toolCall?.callId ?? null
            },
            jobRegisteredForCall: async (sessionId, toolCallId) => {
                const events = await readEvents(sessionId)
                return events.some(event => event?.type === 'job/registered' && event.data?.toolCall?.callId === toolCallId)
            },
        })
        await jobRunEvents.load()
        ctx.effect(() => () => jobRunEvents?.dispose(), 'mind-framework-core: job run events')
    }
    // 模型流只记原生会话的：别的执行方的输出它们自己算，记下来也没人读（会话换执行方的情况不常见，缓存 1 分钟）。
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (frame?.type !== 'chunk') return
        const sessionId = String(agent.session.id)
        const time = Number.isFinite(frame.time) ? frame.time : Date.now()
        const cached = cachedNative(sessionId)
        if (cached === true) {
            nativeActivity.noteOutput(sessionId, time)
            return
        }
        if (cached === false) return
        // 第一次见这个会话的流：异步认一次归属，认出来是原生才记（这一片赶不上，后面的就记得上了）。
        isNativeSession(sessionId).then((native) => {
            if (native) nativeActivity.noteOutput(sessionId, time)
        }, () => {})
    })
    // 后台任务输出记活动；原生内存上限启用时，同一订阅也读取包装程序事件。
    ctx.inject(['jobs'], (injected) => {
        const jobs = injected.get('jobs')
        if (typeof jobs?.events?.subscribe !== 'function') {
            if (nativeMemoryGuardConfig.enabled) noteJobRunUnavailable('subscription-unavailable', '原生命令作业事件订阅不可用，超限事件可能收不到')
            return
        }
        injected.effect(() => jobs.events.subscribe({ owners: 'all' }, (event) => {
            if (event?.type === 'output' && event.owner !== undefined && event.owner !== null) {
                nativeActivity.noteOutput(event.owner, Date.now())
            }
            if (nativeMemoryGuardConfig.enabled) {
                jobRunEvents?.onJobEvent(event, (id, from, owner) => jobs.readAt(id, from, owner))
            }
        }), 'mind-framework-core: native activity and job run events')
        if (nativeMemoryGuardConfig.enabled) {
            const owners = ctx.agents.list().map(agent => agent?.session?.id).filter(id => id !== undefined && id !== null).map(String)
            jobRunEvents.scan(jobs, owners)?.then?.(undefined, error => noteJobRunUnavailable('scan-failed', `补扫已有作业出错（${describeError(error)}），这之前超限的命令可能漏报`))
        }
    })?.then?.(undefined, error => {
        if (nativeMemoryGuardConfig.enabled) noteJobRunUnavailable('subscription-failed', `原生命令作业事件订阅失败（${describeError(error)}），超限事件可能收不到`)
        selfReport('core/native-activity-failed', { text: `后台任务的输出事件没订上（${describeError(error)}）` })
    })
    // 回复记录先装好；钩子只负责核对分发，最终结果统一交给 replies。
    const replies = createReplies(repliesDomain, { readEvents, report: selfReport, now: Date.now })
    // 几道程序核对的钩子：消费方登记，执行方在自己的时机调 `run`（见 `hooks.js`）。
    const hooks = createHooks({ logger: ctx.logger, report: selfReport, replies, policy: () => hookPolicy })
    // 中枢轮末串行收尾，答复映射和沉默计时共用该轮读到的回复与路由。
    const settledHubTurns = new Map()
    const answerMapping = createAnswerMapping({
        roleOf: sessions.roleOf,
        replies: { replyOf: sessionId => settledHubTurns.get(sessionId).reply },
        routes: { get: sessionId => settledHubTurns.get(sessionId).routed },
        resolveProvenance: provenance.resolve,
    })
    ctx.effect(() => hooks.on('turnStart', answerMapping.onTurnStart), 'mind-framework-core: answer mapping')
    const hookSweep = setInterval(() => hooks.sweep(), 60 * 60_000)
    hookSweep.unref?.()
    ctx.effect(() => () => clearInterval(hookSweep), 'mind-framework-core: hook sweep')
    // 会话收窄策略（team 成员、项目会话等）：别的插件登记，Claude Code 执行方翻成自家的规则，
    // 原生和 CLI 由这里登记在 toolBefore 最前面的处理函数按工具的目标路径挡（见 `policy.js`）。
    // 原生的子代理有自己的会话编号：顺着会话头里的父会话找到它所属的会话，按那个会话的声明管（最多找 8 层）。
    const principalOf = (sessionId) => {
        let current = sessionId
        for (let hops = 0; hops < 8 && sessions.roleOf(current) === 'subagent'; hops += 1) {
            const parent = ctx.agents.get(SessionId(current))?.session?.header?.parentSession
            if (parent === undefined || parent === null) break
            current = String(parent)
        }
        return current
    }
    const sessionPolicy = createSessionPolicy({ report: selfReport, principalOf, hasFor: executors.hasFor })
    hooks.on('toolBefore', input => sessionPolicy.check(input), { id: 'session-policy', blocking: true })
    hooks.on('toolBefore', input => sessionMcp.checkTool(principalOf(String(input.sessionId)), input.tool), { id: 'session-mcp-tools', blocking: true })
    // 原生执行方的额度闸门：在下面 `deliver` 建好以后才装配；`onTurnEnd` 和 `quotaGate` 里的闭包到调用时才读它。
    let nativeQuota
    const nativeMemoryGuardParts = createNativeMemoryGuard({
        sessionPolicy,
        principalOf,
        tokenOf: sessionId => jobRunEvents?.tokenOf(sessionId) ?? null,
        noteEnv: (executionToken, env) => jobRunEvents?.noteEnv(executionToken, env),
        hint: nativeMemoryGuardConfig.limitHint,
        onMissingToken: sessionId => jobRunEvents?.noteMissingToken(sessionId),
    })
    let nativeWrapperStatus = null
    let shellEnvRegistered = false
    let nativeWrapperAt = 0
    let nativeResourceStopped = false
    let nativeResourceObservation = null
    /** 只缓存 artifact 可用状态；不是工具实际接线事实，不公开给消费者。 */
    function nativeWrapperReady() {
        const at = Date.now()
        if (nativeWrapperAt === 0 || at - nativeWrapperAt >= 60_000) {
            nativeWrapperStatus = (deps.nativeWrapperStatus ?? jobRunStatus)({ dir: nativeMemoryGuardConfig.dir })
            nativeWrapperAt = at
        }
        return nativeWrapperStatus
    }
    function closeNativeResourceObservation() {
        if (nativeResourceObservation === null) return
        selfReport('core/native-memory-guard-missing', { text: '原生资源接线观察已关闭',
            data: { subject: 'native-resource-wiring', resolved: true } })
        nativeResourceObservation = null
    }
    /** 唯一只读观察出口：公开链没有工具依赖实例关联，候选路径即使匹配也不能补 true。 */
    function nativeResources() {
        if (nativeResourceStopped || !nativeMemoryGuardConfig.enabled) closeNativeResourceObservation()
        else {
            const status = nativeWrapperReady()
            const state = { platform: deps.platform ?? process.platform, enabled: nativeMemoryGuardConfig.enabled,
                artifactReady: status.ready, artifactReason: status.reason ?? null, shellEnvRegistered,
                reason: '接线无法确认（工具所用 shell/shellEnv 实例关联未获公开证明）' }
            const observation = JSON.stringify(state)
            if (observation !== nativeResourceObservation) {
                selfReport('core/native-memory-guard-missing', {
                    text: `原生资源：${state.reason}；sessionMemoryLimit 没有实现；sessionEnv 没有实现。平台 ${state.platform}，包装程序 ${status.ready ? '就绪' : `不可用（${status.reason ?? '原因未知'}）`}，核心侧环境贡献${shellEnvRegistered ? '已登记' : '未登记'}。`,
                    data: { subject: 'native-resource-wiring', ...state, persistent: true },
                })
                nativeResourceObservation = observation
            }
        }
        return { processTreeMemoryLimit: false, sessionMemoryLimit: false, sessionEnv: false }
    }
    ctx.effect(() => () => { nativeResourceStopped = true; closeNativeResourceObservation() }, 'mind-framework-core: native resource observation')
    if (nativeMemoryGuardConfig.enabled) {
        // shell-env 服务可能比核心晚装：等它到了再登记（停用时跟着撤）；启动完成时还没登记上就报一次。
        ctx.inject(['shellEnv'], (injected) => {
            const shellEnv = injected.get('shellEnv')
            if (typeof shellEnv?.register !== 'function') return
            injected.effect(() => {
                const withdraw = shellEnv.register({
                    name: 'galatea-memory-limit',
                    variables: {
                        DSH_MEMORY_LIMIT_MB: { description: '这个会话跑命令时的内存上限（MB），超了整条命令会被停掉' },
                        DSH_JOB_RUN_TOKEN: { description: '原生命令包装程序事件的会话口令' },
                        DSH_JOB_RUN_HINT: { description: '原生命令超限时给用户看的建议' },
                    },
                    resolve: execution => nativeMemoryGuardParts.resolveEnv(execution),
                })
                shellEnvRegistered = true
                nativeResources()
                return () => {
                    shellEnvRegistered = false
                    withdraw()
                    nativeResources()
                }
            }, 'mind-framework-core: native memory guard shell env')
        })
        ctx.on('tools/post-execute', (exec, result, next) => {
            jobRunEvents.onPostExecute(exec, result)
            return next()
        })
    }
    // 原生会话的钩子：上游的 `agent/pre-step`、`tools/pre-execute`、`tools/post-execute`、`agent/turn-stopping`
    // 和 `session/event` 由这里翻成 `core.hooks` 的调用（见 `native-hooks.js`）。别的执行方也走上游的 Agent 循环，
    // 会触发同样的扩展点，所以每个处理函数先认会话归谁。
    const nativeHooks = createNativeHooks({
        hooks,
        // 认不出执行方（模型选择读不出）交回 undefined：工具调用前按拒处理，不当成“不是原生”放过去。
        isNative: async (sessionId) => {
            const executor = await executors.executorOf(sessionId)
            return executor === undefined ? undefined : executor.id === 'native'
        },
        roleOf: sessionId => sessions.roleOf(sessionId),
        mcpIdentityOf: name => tools.mcpIdentityOf(name),
        original: message => provenance.original(message)
            .filter(block => block?.type === 'text' && typeof block.text === 'string')
            .map(block => block.text)
            .join('\n'),
        readEvents,
        workingDirectoryOf: session => ctx.get('workingDirectory')?.get?.(session) ?? null,
        createMessage: createUserMessage,
        logger: ctx.logger,
        onTurnEnd: (sessionId, kind) => nativeQuota?.turnEnded(sessionId, kind),
    })
    ctx.on('tools/pre-execute', (exec, next) => nativeHooks.beforeTool(exec, next))
    ctx.on('tools/post-execute', (exec, result, next) => nativeHooks.afterTool(exec, result, next))
    ctx.on('agent/turn-stopping', payload => nativeHooks.turnStopping(payload))
    ctx.on('agent/answer-boundary', ({ agent, messages }, next) => {
        const sessionId = String(agent.session.id)
        if (sessions.roleOf(sessionId) === 'subagent') return next()
        // 用刚完成的请求头；会话选择可能已改成下一步才用的模型。
        const selection = agent.session.requestHeader()?.config
        const executor = selection === undefined ? undefined : executors.executorFor(selection, sessionId)
        const readSeen = executor?.optional.steerSeen
        if (typeof readSeen !== 'function') return { keep: [] }
        try {
            const seen = readSeen(sessionId)
            if (!(seen instanceof Set)) {
                if (typeof seen?.then === 'function') void Promise.resolve(seen).catch(() => {})
                throw new TypeError('steerSeen 必须交回 Set')
            }
            return { keep: messages.filter(({ id }) => seen.has(String(id)) === true).map(({ id }) => id) }
        } catch (error) {
            const reason = describeError(error)
            selfReport('core/steer-seen-failed', {
                sessionId, text: `执行方 ${executor.id} 无法确认会话 ${sessionId} 已看过的插话（${reason}）；待领插话挪到下一轮。`,
                data: { executor: executor.id, sessionId, reason },
            })
            return { keep: [] }
        }
    })
    // 原生由核心自己登记，兜底：别的执行方都不接的会话归它。压缩、兜底阈值由上下文模块提供，那时再声明。
    ctx.effect(() => {
        const withdraw = executors.register({
            id: 'native',
            handles: () => true,
            required: {
                runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
                // 没装上下文模块的压缩引擎时：换新对话做不了、用量没有（provideNative 换成真的）。
                newConversation: () => ({ scheduled: false, reason: '原生会话不能换新对话：没有装框架的压缩引擎' }),
                usage: () => null,
            },
            // 五个钩子时机都在上游的扩展点里调（`agent/pre-step`、`tools/pre-execute`、`tools/post-execute`、
            // `agent/turn-stopping`、`session/event` 的 `turn/end`），见 `native-hooks.js`。
            // skillFilter：原生按会话收窄的 skill 名单收目录、挡调用——目录由 `agent/pre-step` 过滤（见 `native-skills.js`），
            // `skill` 工具的调用由会话收窄的 `toolBefore` 挡（见 `policy.js`）。
            optional: {
                resourceGuard: nativeResources,
                resume: true, resendAfterCompaction: true, steer: true, skillFilter: true, imageAccounting: true, hooks: [...HOOK_EVENTS],
                // 会话的活动：在跑的会话、最后一次有输出的时刻（模型流和后台任务的输出）、还在跑的后台任务数。
                activity: sessionId => nativeActivity.activity(sessionId),
                quotaGate: {
                    state: sessionId => nativeQuota.state(sessionId),
                    codes: [...GATE_CODES],
                    detail: sessionId => nativeQuota.detail(sessionId),
                    handedOver: sessionId => nativeQuota.handedOver(sessionId),
                },
            },
        }, { native: true })
        return () => { nativeResourceStopped = true; closeNativeResourceObservation(); withdraw() }
    }, 'mind-framework-core: native executor')
    // 启动完成（配置里的插件都装好了）时，原生还没有压缩引擎就报一次。不在 apply 里等：Loader 要等核心自己装完。
    const startupSettled = deps.startupSettled ?? (() => ctx.get('loader')?.await())
    // 没有中枢（新装上框架、或中枢被清掉）：报出来，告诉用户怎么定；不替用户建。
    const checkHub = () => {
        if (sessions.hub() !== null) return
        selfReport('core/no-hub', {
            text: `还没有中枢会话：消息渠道的私聊、给中枢的转交、主动联系都没有去处。在 DSH 里打开要作中枢的会话（没有就新建一个，建议置顶），输入 /${HUB_COMMAND}`,
        })
    }
    // 每次恢复都把会话全读一遍，叠着排会让一次重启连扫好几遍。
    // 所以重试等启动那次发出以后才起作用，上一次还在跑或排着就不再排。
    let recoveryStarted = false
    const settled = Promise.resolve().then(() => startupSettled())
    void Promise.all([settled.catch(() => {}), applied]).then(() => {
        startupAssembled = true
        flushDeferredAdapters()
    })
    settled.finally(() => { recoveryStarted = true }).then(() => provenance.initialize())
        .catch(error => selfReport('core/user-spoke-recover-failed', { text: describeError(error) }))
    const provenanceRetry = setInterval(() => {
        if (!stopped && recoveryStarted && provenance.lastUserSpoke().status === 'not_ready' && !provenance.initializing()) void provenance.initialize().catch(() => {})
    }, 60_000)
    provenanceRetry.unref?.()
    ctx.effect(() => () => clearInterval(provenanceRetry), 'mind-framework-core: provenance recovery')
    settled
        .then(async () => {
            if (stopped) return
            executors.checkNative()
            checkHub()
            if (nativeMemoryGuardConfig.enabled) {
                const jobs = ctx.get('jobs')
                if (!jobs) noteJobRunUnavailable('service-missing', '启动完成时没有作业服务，原生命令超限事件可能收不到')
                else if (typeof jobs.events?.subscribe !== 'function') noteJobRunUnavailable('subscription-unavailable', '作业服务没有事件订阅能力，原生命令超限事件可能收不到')
            }
            nativeResources()
        })
        .catch(error => selfReport('core/startup-check-failed', { text: `启动完成后的检查没做成（${describeError(error)}）` }))
    // 核心自身装配完成后先恢复原生额度闸门记录，再按目标检查依赖并放行健康目标，不等整个 Loader 全部结算；Loader 结算或服务就绪再补触发一次。
    ctx.on('internal/service', service => {
        if (service === 'loader' || service === 'assistantChannels' || service === 'sessionController') resumeStartupReplay()
        if (service === 'llm') flushDeferredAdapters()
    })
    ctx.on('llm/adapters-updated', () => flushDeferredAdapters())
    applied
        .then(async () => {
            if (stopped) return
            await nativeQuota.load().catch(error => selfReport('core/native-quota-load-failed', { text: `原生额度闸门读不出（${describeError(error)}）` }))
            if (stopped) return
            startupFinished = true
            if (!restored.hadMark && restored.held === 0) drain.ensureStartupReplay()
            resumeStartupReplay()
        })
        .catch(error => { if (!stopped) reportStartupReplayError(error) })
    settled
        .then(() => {
            if (stopped) return
            if (!restored.hadMark && restored.held === 0) drain.ensureStartupReplay()
            resumeStartupReplay()
        })
        .catch(() => {})
    const content = contentRoot === null
        ? undefined
        : createContent({
            root: contentRoot,
            authorName: config.contentAuthor ?? '助手',
            report: selfReport,
            starter: config.starter === false ? {} : STARTER_FILES,
            ...deps.git === undefined ? {} : { git: deps.git },
        })
    if (content !== undefined) {
        // 工具以外改的文件定时留痕：启动后一分钟一次，之后半小时一次。
        const sweep = () => content.sweep().catch(error => selfReport('core/content-sweep-failed', { text: `内容库没能提交工具以外的改动（${describeError(error)}）` }))
        const first = setTimeout(sweep, 60_000)
        const again = setInterval(sweep, 30 * 60_000)
        first.unref?.()
        again.unref?.()
        ctx.effect(() => () => {
            clearTimeout(first)
            clearInterval(again)
        }, 'mind-framework-core: content sweep')
    }
    if (content === undefined) selfReport('core/content-unavailable', { text: '内容目录（contentDirectory）明写成了空，心智与记忆的写入不可用' })
    // 启动时就准备好内容库：新建的内容库这时写进起步模板，不用等第一次写入。
    else content.prepare().catch(error => selfReport('core/content-prepare-failed', { text: `内容库没准备好（${describeError(error)}）` }))
    for (const tool of UPSTREAM_NATIVE_ONLY_TOOLS) tools.declareTool(tool, { audience: 'native-only' })
    // 外部调用方的会话不跑轮，Goal 对它没有意义。
    for (const [tool, meta] of Object.entries(UPSTREAM_SHARED_TOOLS)) tools.declareTool(tool, { audience: 'all', ...meta, allow: who => who?.kind !== 'external' })
    for (const [tool, meta] of Object.entries(config?.toolDeclarations ?? {})) tools.declareTool(tool, meta)
    /** 上游工具按 `allow` 挡掉的限制：每个 Agent 一份，角色或登记变了重新挡。 */
    const restrictions = new Map()
    function restrict(agent) {
        restrictions.get(agent)?.()
        restrictions.delete(agent)
        const known = new Set(ctx.tools.definitions().map(definition => definition.name))
        const denied = tools.deniedUpstream(agent, known)
        if (denied.length === 0) return
        try {
            restrictions.set(agent, agent.ctx.tools.restrict({ deny: denied }))
        } catch (error) {
            selfReport('core/restrict-failed', { sessionId: String(agent.session.id), text: `没能挡掉 ${denied.join('、')}（${describeError(error)}）` })
        }
    }
    let executor
    const endpoint = createEndpoint({
        tools: ctx.tools,
        createExecutor: () => (executor ??= new NativeToolExecutor(ctx)),
        agents: ctx.agents,
        resolveAgent,
        metaOf: name => tools.metaOf(name),
        isDeclared: name => tools.isDeclared(name),
        mcpIdentityOf: name => tools.mcpIdentityOf(name),
        allows: (name, meta, agent) => tools.allows(name, meta, tools.caller({ agent })),
        shadowed: schemas => tools.shadowed(schemas),
        report: selfReport,
        segmentWrites: { before: segments.beforeSelfWrite, after: segments.afterSelfWrite },
        // `guarded` 的令牌（CLI 等）调工具前由端点自己过一遍 toolBefore：模型绕过 CLI 的钩子直接请求端点时照样挡得住。
        toolBefore: (sessionId, { executor, tool }) => hooks.run('toolBefore', { sessionId, executor, tool, subagent: false }),
        port: config?.endpointPort ?? 0,
    })
    ctx.effect(() => () => endpoint.dispose(), 'mind-framework-core: tool endpoint')
    const OWNER = { kind: 'user' }
    external = createExternal(externalDomain, {
        credentials: () => ctx.get('credentials'),
        createSession: async (externalName) => {
            const controller = ctx.get('sessionController')
            if (controller === undefined) throw new Error('当前组合没有 sessionController，建不了外部调用方的会话')
            const created = await controller.create({ cwd: config?.externalCwd ?? homedir(), sessionId: SessionId(`session-external-${externalName}`) })
            return String(created.sessionId)
        },
        assignExternal: sessionId => sessions.assign(sessionId, 'external', { by: OWNER }),
        releaseRole: sessionId => sessions.release(sessionId, { by: OWNER }),
        endpoint,
        owner: name,
        report: selfReport,
    })
    const pendingExternal = ctx.inject(['credentials'], async (injected) => {
        try {
            await external.restore(injected.get('credentials'))
            if (external.list().length > 0) {
                selfReport('core/external-unavailable', { text: '凭据服务已就绪，外部调用方令牌已恢复检查', data: { resolved: true } })
            }
        } catch (error) {
            selfReport('core/external-restore-failed', { text: `外部调用方令牌恢复失败（${describeError(error)}）` })
        }
    })
    // 未配置 Loader 的组合没有启动完成信号，凭据服务仍可稍后挂载。
    if (deps.startupSettled !== undefined || ctx.get('loader') !== undefined) {
        Promise.all([settled, applied]).then(() => {
            if (stopped || ctx.get('credentials') !== undefined || external.list().length === 0) return
            selfReport('core/external-unavailable', { text: '没有凭据服务，已登记的外部调用方接不上' })
        }, () => {}) // 启动检查统一报告 settled 的异常。
    }
    await pendingExternal
    // 登记、作废只走主人的设置页路由；没有 Connection 的组合（测试、无界面）就没有这几条路由，不挡启动。
    // 定中枢：用户在要作中枢的会话里输入 /hub。命令只有用户本人能发，模型调不到，所以中枢不会被转来的话改掉。
    const pendingCommand = ctx.inject(['commands'], (injected) => {
        injected.effect(() => injected.get('commands').register({
            definitionId: CommandDefinitionId('@loveandbeepbrother/dsh-galatea/hub'),
            name: HUB_COMMAND,
            description: 'Make this session the hub (中枢) of Galatea: private chats, handoffs and the assistant\'s own messages go here',
            handler: async (invocation) => {
                if (invocation.rawInput.trim() !== '') return { kind: 'error', text: `用法：/${HUB_COMMAND}（不带参数）` }
                const sessionId = String(invocation.agent?.session?.id ?? '')
                if (sessionId === '') return { kind: 'error', text: '这里没有会话，定不了中枢' }
                const role = sessions.roleOf(sessionId)
                if (sessions.isStoredDuty(sessionId)) return { kind: 'error', text: '值班会话不能作中枢' }
                if (role === 'external' || invocation.agent?.session?.header?.parentSession !== undefined) {
                    return { kind: 'error', text: '外部调用方的会话、子代理不能作中枢' }
                }
                const previous = sessions.hub()
                if (previous === sessionId) return { kind: 'success', text: '这个会话已经是中枢了' }
                // 还没开过轮的会话 DSH 算空会话（和会话控制器同一个口径）：侧栏不列，新建会话时还会被拿去重用，定成中枢就找不回来了。
                // 这里抛错而不是交回 error 结果：命令结果显示在对话流里，空会话显示成新建会话页、没有对话流，用户看不到；
                // 抛错时 DSH 的输入框会弹出这句提示（命令日志里照样记一条失败）。
                const boundary = ctx.agents.turnBoundaryOf(invocation.agent.session)
                if (boundary.lastTurn === 0 && boundary.openTurnStartSeq === null) {
                    throw new Error(`先在这个会话里说一句话，再输入 /${HUB_COMMAND}（DSH 不显示还没开过轮的会话，新建会话时还会把它拿去重用）`)
                }
                await sessions.setHub(sessionId, { by: { kind: 'user', via: `/${HUB_COMMAND}` } })
                return { kind: 'success', text: previous === null ? '这个会话现在是中枢了' : `这个会话现在是中枢了，原来的中枢（${previous}）不再有角色` }
            },
        }), 'mind-framework-core: hub command')
    })
    pendingCommand?.then?.(undefined, error => selfReport('core/hub-command-failed', { text: `定中枢的命令 /${HUB_COMMAND} 没注册上（${describeError(error)}）` }))
    const pendingRoutes = ctx.inject(['connection'], (injected) => {
        const connection = injected.get('connection')
        if (connection?.fetch?.register === undefined) return
        injected.effect(() => registerExternalRoutes(connection, external), 'mind-framework-core: external routes')
    })
    pendingRoutes?.then?.(undefined, error => selfReport('core/external-routes-failed', { text: `外部调用方的设置页路由没挂上（${describeError(error)}）` }))
    const reapplyRestrictions = () => {
        for (const agent of ctx.agents.list()) restrict(agent)
    }
    // 角色变了全部重挡：它在内存里的子代理按父会话算调用方，也要跟着变（Agent 不多，不单挑）。
    sessions.on('changed', () => {
        reapplyRestrictions()
        endpoint.listChanged()
    })
    sessions.on('changed', ({ sessionId }) => {
        Promise.resolve(turnGate.reconcileSession(sessionId)).catch(error => {
            selfReport('core/turn-gate-reconcile-failed', {
                sessionId,
                text: `会话 ${sessionId} 的准入等待项对账失败（${describeError(error)}）`,
                data: { sessionId, error: describeError(error) },
            })
        })
    })
    // 上游工具在 Agent 建好以后才注册（插件热加载）也要挡：restrict 不收还不存在的名字，所以在全局工具的名字变了时重挡。
    // tools/change 在挡的时候也会发（restrict 改的是 Agent 自己那一层），只比全局名字，不会自己触发自己。
    let knownNames = ''
    ctx.on('tools/change', () => {
        endpoint.listChanged()
        const names = ctx.tools.definitions().map(definition => definition.name).sort().join('\u0000')
        if (names === knownNames) return
        knownNames = names
        reapplyRestrictions()
    })
    ctx.on('agent/disposed', ({ agent }) => {
        const sessionId = String(agent.session.id)
        if (deferredAdapters.get(sessionId)?.agent === agent) deferredAdapters.delete(sessionId)
        restrictions.delete(agent)
        attachments.forgetRequeued(agent.session.id)
        openTurns.delete(sessionId)
        arrivals.delete(sessionId)
    })
    const quietly = (label, job) => job.catch(error => selfReport('core/internal', { text: `${label}出错（${describeError(error)}）` }))
    /** 会话 → 消息身份 → 核心首次观察到 inserted 的时刻；不改写入箱消息。 */
    const arrivals = new Map()
    const arrivalTime = (sessionId, message) => Number.isFinite(message?.source?.arrivedAt)
        ? message.source.arrivedAt
        : arrivals.get(String(sessionId))?.get(String(message?.id))
    const forgetArrival = (sessionId, message) => {
        const facts = arrivals.get(String(sessionId))
        facts?.delete(String(message.id))
        if (facts?.size === 0) arrivals.delete(String(sessionId))
    }
    /**
     * 会话 → 模型最近看到一条消息的时刻：模型交出的回复（`assistant/message`），或者上一次交进去的提问。
     * 标头里的“距上一条”按它算，重启以后是空的（第一条不写）。
     */
    const lastVisible = new Map()
    /** 标头后面接的“距上一条”：只有这一次的第一条提问、上一条够久（`ELAPSED_NOTE_MS`）时才写。 */
    const elapsedNote = (now, sessionId, first) => {
        if (!first || sessionId === undefined) return ''
        const previous = lastVisible.get(String(sessionId))
        if (previous === undefined || now - previous < ELAPSED_NOTE_MS) return ''
        return `，距上一条 ${spanText(now - previous)}`
    }
    // 分类器的回调只传 id；在调用处绑定本次消息，统一从消息本身或所属会话的到达事实取时刻。
    function stampArrivals(messages, { triggerId = null, sessionId } = {}) {
        messages = messages.map(message => {
            const source = message.source ?? {}
            const at = arrivalTime(sessionId, message)
            return source.kind === 'user' && source.principal?.kind === 'owner' && source.arrivedAt === undefined && at !== undefined
                ? freezeMessage({ ...message, source: { ...source, arrivedAt: at } }) : message
        })
        const byId = new Map(messages.map(message => [String(message.id), message]))
        return classifier.stamp(messages, { triggerId, sessionId, arrivalOf: (id, { owner = true, first = false } = {}) => {
            const now = Date.now()
            const message = byId.get(id)
            const { spokeAt, receivedAt } = message?.source ?? {}
            return `${arrivalStamp(arrivalTime(sessionId, message) ?? now, now, timezone, { owner, spokeAt, receivedAt })}${elapsedNote(now, sessionId, first)}`
        } })
    }
    function preview(sessionId, message) {
        const [stamped] = stampArrivals(provenance.stamp([message]), { sessionId })
        // 要的就是带标注的样子：不用 messageText（它按 annotation 去掉标注）。
        return (stamped.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
    }
    const quietHours = createQuietHours({ timezone, ...config?.quietHours ?? {} })
    const exits = createExits({ report: selfReport })
    const deliver = createDeliver({
        hub: () => sessions.hub(),
        duty: sessions.duty,
        isStoredDuty: sessions.isStoredDuty,
        dutyEnabled: () => dutyConfig.enabled,
        ensureDuty,
        servedBy: id => exits.servedBy(id),
        readEvents,
        resolveAgent,
        currentAgent: id => ctx.agents.get(SessionId(id)),
        flush: session => ctx.sessions.flush(session),
        report: selfReport,
        roleOf: id => sessions.roleOf(id),
        admitImages: content => ctx.get('attachments')?.admitPromptContent?.(content),
        draining: drain.blocks,
        hold: (to, message) => drain.hold(to, message),
    })
    const silenceNudge = createSilenceNudge(config.silenceNudge, {
        hub: sessions.hub, quietHours, provenance, replies, routes, exits, readEvents, deliver, now: deps.now,
        isHubRunning: hubId => openTurns.has(hubId) || ctx.agents.get(SessionId(hubId))?.status === 'running',
    })
    ctx.effect(() => classifier.declareSource('silence-nudge', { intent: 'prompt', annotate: true }), 'mind-framework-core: silence nudge source')
    const waits = createWaits(waitsDomain, { deliver, report: selfReport, now: deps.now, timers: deps.timers, checkTimeoutMs: config?.waits?.checkTimeoutMs })
    ctx.effect(() => classifier.declareSource(WAIT_SOURCE, { intent: 'prompt', annotate: true }), 'mind-framework-core: wait source')
    ctx.effect(() => () => waits.dispose(), 'mind-framework-core: waits service')
    const prompt = createPrompt({
        controller: () => ctx.get('sessionController'), draining: drain.blocks, resolveAgent,
        currentAgent: id => ctx.agents.get(SessionId(id)),
        admitContent: content => ctx.get('attachments').admitPromptContent(content),
        modelInfo: (provider, model) => ctx.get('llm').resolveModelInfo(provider, model),
        flush: session => ctx.sessions.flush(session),
    })
    // 原生执行方的额度闸门：每个配置的提供方一个闸门，拦截点在 `llm/stream` 瀑布（见 `native-quota.js`）。
    nativeQuota = createNativeQuota({
        config: config?.nativeQuota ?? {},
        providerOf: async sessionId => (await selectionOf(sessionId))?.provider,
        executorOf: sessionId => executors.executorOf(sessionId),
        roleOf: sessionId => sessions.roleOf(sessionId),
        headerOf: sessionId => ctx.agents.get(SessionId(sessionId))?.session?.header,
        readEvents,
        resolve: provenance.resolve,
        deliver: (to, message) => deliver(to, message),
        declareSource: (kind, declaration) => classifier.declareSource(kind, declaration),
        mainSessionId: () => sessions.hub() ?? undefined,
        timezone,
        report: selfReport,
        logger: ctx.logger,
        table: name => nativeQuotaDomain.table(name),
        llm: () => ctx.get('llm'),
    })
    ctx.on('llm/stream', nativeQuota.guard, { global: true, prepend: true })
    ctx.effect(() => () => nativeQuota.stop(), 'mind-framework-core: native quota gates')
    const turnGateConfig = {}
    for (const [key, defaultValue] of Object.entries({ admitTimeoutMs: 10_000, missingGraceMs: 120_000 })) {
        const value = config?.turnGate?.[key]
        turnGateConfig[key] = Number.isInteger(value) && value > 0 ? value : defaultValue
        if (value !== undefined && turnGateConfig[key] !== value) {
            selfReport('core/turn-gate-config-invalid', {
                text: `turnGate.${key} 必须是正整数毫秒，已使用默认值 ${defaultValue}。`,
                data: { key: `turnGate.${key}`, value, defaultValue },
            })
        }
    }
    const memoryJobs = createMemoryJobs({ category: 'memory-guard', label: '内存守护', report: selfReport, platform: deps.platform })
    const memoryGuard = createMemoryGuard({
        memory: deps.memoryGuardMemory ?? memoryJobs.memory, agents: ctx.agents, sessions, turnOpen: id => openTurns.has(id),
        lastTurn: async id => (await readEvents(id)).findLast(event => event.type === 'turn/start')?.data.turn ?? 0,
        hasResumedTurn: async ({ kind, sessionId, turn, taskRequest, key }) => {
            if (kind === 'task') {
                const events = await readEvents(sessionId)
                const input = events.find(event => event.type === 'user/message' && event.data.id === taskRequest)
                if (input === undefined) return false
                const resumed = events.findLast(event => event.type === 'turn/start' && event.seq < input.seq)?.data.turn
                return events.some(event => event.type === 'step/start' && event.data.turn === resumed)
            }
            if (turnGate.waiting(sessions.roleOf(sessionId)).some(row => row.sessionId === sessionId && row.blockedTurn > turn)) return true
            const events = await readEvents(sessionId)
            if (kind === 'project' || kind === 'team') {
                const input = events.findLast(event => event.type === 'user/message' && event.data.source?.memoryResume === key)
                if (input === undefined) return false
                const resumed = events.findLast(event => event.type === 'turn/start' && event.seq < input.seq)?.data.turn
                return resumed > turn && events.some(event => event.type === 'step/start' && event.data.turn === resumed)
            }
            return events.some(event => event.type === 'step/start' && event.data.turn > turn)
        },
        sdk: () => ctx.get('agentSdkProcess'),
        team: () => ctx.get('team'),
        projectTasks: () => ctx.get('assistantProjectTasks'),
        work: () => ctx.get('work'),
        delegate: () => ctx.get('delegate'),
        titleOf: id => {
            const session = ctx.agents.get(SessionId(id))?.session
            return session === undefined ? undefined : ctx.get('sessionTitle')?.get(session)?.title
        },
        servesGroup: id => exits.servedBy(id).some(exit => exit.as === 'group'),
        resumeDeferred: async id => drain.active || (id !== undefined && await executors.quotaState(id) === 'limited'),
        deliver, wake, report: selfReport, log: text => (deps.logger ?? ctx.logger)?.info?.(`内存守护：${text}`),
        recovery: memoryGuardDomain.table('recovery'), now: deps.now, timezone,
        timers: deps.memoryGuardTimers,
    }, config.memoryGuard)
    function wake(sessionId, { key, by } = {}, deliveryOptions) {
        if (typeof by !== 'string' || by.trim() === '') throw new TypeError('wake 需要调用插件名 by')
        if (memoryGuard.held(sessionId)) return { status: 'held' }
        return deliver(sessionId, {
            key,
            text: '（核心控制信号：重新检查待处理输入。）',
            source: { kind: 'turn-gate', intent: 'context' },
            speaker: { kind: 'program', plugin: by },
            wake: 'steer',
            reply: { to: 'none' },
        }, deliveryOptions)
    }
    function isProviderRegistered(provider) {
        const llm = ctx.get('llm')
        return llm !== undefined && (typeof llm.listProviders !== 'function'
            || llm.listProviders().some(item => item?.id === provider))
    }

    function flushDeferredAdapter(sessionId) {
        const pending = deferredAdapters.get(sessionId)
        if (stopped || pending === undefined || wakingAdapters.has(sessionId)) return
        if (!startupAssembled && !isProviderRegistered(pending.provider)) return
        if (drain.blocks(sessionId)) return
        void wakeDeferredAdapter(pending)
    }

    function flushDeferredAdapters() {
        for (const sessionId of deferredAdapters.keys()) flushDeferredAdapter(sessionId)
    }

    async function wakeDeferredAdapter(pending) {
        const { sessionId, provider, agent, turn } = pending
        const seqBefore = drainProgressSeq
        wakingAdapters.add(sessionId)
        let draining = false
        const reportWakeFailure = reason => selfReport('core/startup-adapter-wake-failed', {
            sessionId, text: `会话 ${sessionId} 的提供方 ${provider} 装配后唤醒失败（${reason}）`,
            data: { sessionId, provider, turn, reason },
        })
        try {
            do {
                await agent.whenIdle()
                if (stopped || deferredAdapters.get(sessionId) !== pending || ctx.agents.get(SessionId(sessionId)) !== agent) return
            } while (agent.status === 'running')
            draining = drain.blocks(sessionId)
            if (draining) return
            const inbox = agent.inbox
            if (![...inbox.nextTurn, ...inbox.nextStep].some(message => opensTurn(message, classifier.declarationOf))) return
            const result = await wake(sessionId, {
                key: `startup-adapter-ready:${bootId}:${sessionId}:${turn}:${++startupWakeSeq}`,
                by: 'mind-framework-startup-adapter',
            }, { expectedAgent: agent })
            draining = result.cause === 'draining'
            if (!draining && (result.status === 'unavailable' || result.status === 'unknown')) {
                reportWakeFailure(result.reason ?? result.status)
            }
        } catch (error) {
            reportWakeFailure(describeError(error))
        } finally {
            if (!draining && deferredAdapters.get(sessionId) === pending) deferredAdapters.delete(sessionId)
            wakingAdapters.delete(sessionId)
            // 排空在投递期间推进或非排空原因退回且又登记了新一轮时立即复查；仍在排空时不空转。
            if (!draining || drainProgressSeq !== seqBefore) flushDeferredAdapter(sessionId)
        }
    }
    const turnGate = createTurnGate({
        domain: turnGateDomain,
        report: selfReport,
        now: deps.now,
        timers: deps.timers,
        ...turnGateConfig,
        requiresAdmission,
        roleOf: sessionId => sessions.roleOf(sessionId),
        drain: { get active() { return drain.active }, hasPendingHeld: sessionId => drain.hasPendingHeld(sessionId) },
        resolveAgent: async id => {
            try {
                return { agent: await resolveAgent(id) }
            } catch (error) {
                return { error }
            }
        },
        wakeCore: wake,
        declarationOf: classifier.declarationOf,
        // 只读查：不经 resolveAgent 恢复会话（那会挂 preset、触发 created）。只有明确查不到才算不存在；
        // 读盘出错、被别的进程占着等其余错误照样抛，闸门留着等待项，不把叫醒责任静默删掉（sol 审 P17 的 P2）。
        sessionExists: async id => {
            if (ctx.agents.get(SessionId(id)) !== undefined) return true
            let observation
            try {
                observation = await ctx.sessionQuery.observeSession(SessionId(id), { projectionMode: 'none' })
            } catch (error) {
                if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return false
                throw error
            }
            try {
                observation?.[Symbol.dispose]?.() ?? observation?.dispose?.()
            } catch {
                // 只读观察的释放失败不影响结论。
            }
            return true
        },
    })
    ctx.effect(() => () => turnGate.dispose(), 'mind-framework-core: turn gate')
    ctx.effect(() => drain.onStartupProgress(() => { drainProgressSeq += 1; flushDeferredAdapters() }), 'mind-framework-core: startup adapter wakes during drain replay')
    ctx.effect(() => drain.onEnded(() => {
        drainProgressSeq += 1
        flushDeferredAdapters()
        return quietly('排空结束后对账准入等待项', turnGate.start())
    }), 'mind-framework-core: reconcile turn gate after drain')
    // 推理强度按场景：核心按自己的角色给一档（默认主会话 xhigh），各包按会话声明，取最高；没有声明用默认档（high）。
    // 声明方可能要先扫一遍存储（项目会话按标题认），时限放宽到 5 秒。原生会话只有这里配了档位的角色由核心自动套，
    // 其余原生会话照旧不动（见下面的 `agent/pre-step`）。
    const effortRoleTiers = config?.effort?.roles ?? { hub: 'xhigh' }
    const effort = createEffort({
        defaultTier: config?.effort?.default ?? 'high',
        roleTiers: effortRoleTiers,
        roleOf: id => sessions.roleOf(String(id)),
        report: selfReport,
        timeoutMs: 5000,
    })
    /** 这个模型支持的推理强度 id（模型目录里的）；不支持推理强度、或提供方没登记时是 undefined。 */
    const effortsOf = async (provider, model) => (await ctx.get('llm')?.resolveModelInfo?.(provider, model))?.reasoning?.efforts?.map(item => item.id)
    /** 给管着的原生会话套一次推理强度（不在内存里先恢复出来；取不到就不动、报出来）。 */
    async function fitEffort(sessionId) {
        let agent
        try {
            agent = await resolveAgent(sessionId)
        } catch (error) {
            selfReport('core/effort-apply-failed', { sessionId, text: `会话 ${sessionId} 取不到，推理强度没套（${describeError(error)}）` })
            return { changed: false }
        }
        return effort.applyNative(agent, effortsOf)
    }
    /** 原生会话“上次套过的 provider/model”：同一个模型下不重复套（用户改过的强度才留得住），换了模型再套一次。 */
    const effortFitted = new Map()
    /**
     * 给角色配了档位的原生会话套一次推理强度（`config.effort.roles`，默认只有中枢）；别的原生会话照旧不动。
     * 套的动作不挡这一步：`applyNative` 自己报错，这里再兜一层。
     */
    async function applyRoleEffort(agent) {
        const sessionId = String(agent.session.id)
        const role = sessions.roleOf(sessionId)
        if (role === null || role === undefined || !Object.hasOwn(effortRoleTiers, role)) return
        const current = agent.model.current?.()
        if (current === undefined || current === null) return
        const fitted = effortFitted.get(sessionId)
        if (fitted !== undefined && fitted.provider === current.provider && fitted.model === current.model) return
        try {
            await effort.applyNative(agent, effortsOf)
        } catch (error) {
            selfReport('core/effort-apply-failed', { sessionId, text: `会话 ${sessionId} 的推理强度没套上（${describeError(error)}）` })
        }
        // 不管 `changed` 是真是假，这个模型都记成套过了：同一个模型下不再每轮试，用户在界面上改的强度留得住。
        effortFitted.set(sessionId, { provider: current.provider, model: current.model })
    }

    const defaultModel = config.defaultModel ?? ''
    if (typeof defaultModel !== 'string' || (defaultModel !== '' && !/^[^/]+\/.+$/.test(defaultModel))) throw new TypeError('core.defaultModel 要是 <provider>/<model> 或空字符串')
    ctx.effect(() => settings.declare({
        name: 'core.defaultModel',
        describe: 'new session model as <provider>/<model>, or an empty string to follow the upstream default',
        levels: [],
        validate: value => {
            if (typeof value !== 'string' || (value !== '' && !/^[^/]+\/.+$/.test(value))) throw new TypeError('要是 <provider>/<model> 或空字符串')
        },
        fallback: () => ({ value: defaultModel, source: 'default' }),
        effect: '新建且尚未选过模型的会话在第一轮之前生效；已有选择不动。',
    }), 'mind-framework-core: default model setting')
    if (defaultModel === '') selfReport('core/default-model-upstream', { text: '新会话模型仍跟上游全局默认走' })
    // 同步查投影、同步选模型；不能 await pick 后再选，免得盖掉创建方的选择。
    ctx.on('agent/created', ({ agent }) => {
        const { value } = settings.resolveSync(String(agent.session.id), 'core.defaultModel')
        if (value === '') return
        const state = ctx.get('sessionProjections')?.stateOf(agent.session, 'modelSelection')
        if (state === undefined) throw new Error('读不到 modelSelection 投影，不能同步确定新会话模型')
        if (state.pending !== null || state.lastUsed !== null) return
        // AgentModel.current() 尚无记录时读 AgentOptions；普通控制器的全局默认是 getter。
        // 派活原生路线在创建时以数据属性给模型与强度，默认不动；team 普通建会话后
        // 再显式 model.select，后选的覆盖这里的默认（turn-gate-team-e2e.test.mjs 的组合）。
        // 边界：创建方若用 getter 提供显式模型，也会被当成没有指定。
        const provider = Object.getOwnPropertyDescriptor(agent.options, 'provider')?.value
        const model = Object.getOwnPropertyDescriptor(agent.options, 'model')?.value
        if (provider && model) return
        const slash = value.indexOf('/')
        if (slash <= 0 || slash === value.length - 1) throw new TypeError('core.defaultModel 要是 <provider>/<model>')
        const selectedProvider = value.slice(0, slash)
        agent.model.select({ provider: selectedProvider, model: value.slice(slash + 1) })
        // applyNative 会在异步等待后重读当前模型，创建方选过别的模型就不再写回；冷启动缺适配器时不提前探测，免误报 effort-apply-failed。
        if (startupAssembled || (deps.startupSettled === undefined && ctx.get('loader') === undefined) || isProviderRegistered(selectedProvider)) {
            void effort.applyNative(agent, effortsOf, { preserveEffortChoice: true })
        }
    })
    const modelSettings = registerSessionModels(ctx, {
        settings, domain, resolveAgent, selectionOf, executors,
        pick: (id, selection) => effort.pick(id, selection.provider, selection.model, effortsOf),
        running: id => openTurns.has(id), report: selfReport,
    })
    // 官方首步在取走输入后才派发 pre-step；按 Agent 记下 next-step 的原归属。
    const fromNextStep = new WeakMap()
    const stepIdsOf = agent => new Set((agent.inbox?.nextStep ?? []).map(message => String(message.id)))
    for (const agent of ctx.agents.list()) fromNextStep.set(agent, stepIdsOf(agent))
    ctx.on('agent/created', async ({ agent, source }) => {
        fromNextStep.set(agent, stepIdsOf(agent))
        sessions.noteAgent(agent?.session)
        restrict(agent)
        if (source === 'resume') quietly('检查恢复前的最后一轮', attachments.noteResumed(agent.session.id))
        // 上游按顺序等这个监听（`ctx.serial`），会话跑第一条命令之前口令已经写好；`ensureToken` 不抛。
        if (nativeMemoryGuardConfig.enabled) await jobRunEvents.ensureToken(String(agent.session.id))
    })
    if (nativeMemoryGuardConfig.enabled) {
        // 先登记新建监听再补扫快照，确保两者之间没有新会话漏掉口令。
        try {
            await Promise.all(ctx.agents.list().map(agent => {
                const sessionId = agent?.session?.id
                return sessionId === undefined || sessionId === null ? undefined : jobRunEvents.ensureToken(String(sessionId))
            }))
        } catch (error) {
            try {
                selfReport('core/job-run-token-backfill-failed', { text: `已有会话的作业口令补齐失败（${describeError(error)}）` })
            } catch {
                // 补齐失败不能阻止核心装载。
            }
        }
    }
    async function continuePreStep(payload, decision, stamped, triggerId, sessionId, arrivedAt) {
        const native = await isNativeSession(sessionId)
        if (payload.step === 1 && native) await applyRoleEffort(payload.agent)
        let messages = arrivedAt === null ? stamped : stamped.map(message => {
            const at = arrivedAt.get(String(message.id))
            if (at === undefined || message.source?.intent !== 'prompt' || message.source.arrivedAt !== undefined) return message
            return freezeMessage({ ...message, source: { ...message.source, arrivedAt: at } })
        })
        messages = await narrowSkillCatalog(sessionId, messages)
        attachments.noteStamped(sessionId, payload.turn, messages)
        if (messages.some(message => message?.source?.intent === 'prompt')) lastVisible.set(sessionId, Date.now())
        if (payload.step === 1) {
            const trigger = triggerId === null ? undefined : messages.find(message => String(message.id) === triggerId)
            try {
                const route = trigger === undefined && typeof payload.restoreClaim !== 'function'
                    ? { to: 'none' } : routeOf(trigger, classifier.declarationOf)
                await routes.record(sessionId, { turn: payload.turn, trigger: triggerId, route })
            } catch (error) {
                selfReport('core/turn-route-failed', { sessionId, text: `第 ${payload.turn} 轮的回复去向没记下（${describeError(error)}）` })
            }
            const prompts = messages.filter(message => message?.source?.intent === 'prompt')
            if (prompts.length > 0 && native) {
                const provider = payload.agent.model.current?.()?.provider
                const prompt = prompts.flatMap(message => (message?.content ?? []).filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text)).join('\n')
                nativeQuota.turnStarted(sessionId, provider, prompt)
            }
        }
        const hookContext = await nativeHooks.turnStart(payload, messages)
        let admitted = hookContext === null
            ? messages
            : [...messages, ...stampArrivals(provenance.stamp([hookContext]), { triggerId, sessionId })]
        // 原生首步为空时上游会结束空轮；纯工具续步即使没领到消息也可能调模型。
        if (native && (payload.step > 1 || admitted.length > 0)) {
            await attachments.refresh(sessionId)
            payload.signal.throwIfAborted()
            attachments.deliverNative(sessionId, payload.turn, (texts, source) => {
                const text = source === undefined ? ['还没交到的提醒（这一轮正常结束才算交到）：', ...texts].join('\n\n') : texts[0]
                const message = createUserMessage({ content: [{ type: 'text', text }], source: source ?? { kind: ATTACHMENT_MESSAGE_SOURCE } })
                admitted = [...admitted, ...classifier.stamp(provenance.stamp([message]), { sessionId })]
            })
        }
        return admitted === decision.messages ? decision : { ...decision, messages: admitted }
    }

    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
        if (message?.source?.kind !== 'turn-gate') attachments.noteClaimed(agent.session.id, turn, message)
    })
    ctx.on('agent/inbox/restored', ({ agent, message, turn }) => {
        attachments.noteRestored(agent.session.id, turn, message)
    })
    // 会话事件在各会话自己的范围里派发，要用 global 才收得到所有会话的。
    // 开着的轮和步号（`core.turns.open`）：turn/start、pre-step 同步记，turn/end 同步删，执行方开轮时按它认这次请求属于哪一轮。
    const openTurns = new Map()
    ctx.on('session/event', (session, event) => {
        const sessionId = String(session.id)
        if (event?.type === 'model/selection') {
            nativeCache.delete(sessionId)
            const selection = event.data
            if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') {
                // 事件是已经提交的选择，含 core.model.next 兑现。只读本事件之前的选择，
                // 防止连续换模型时，异步读取会话现值把中间一跳漏掉。
                const previous = session.snapshotEvents?.()
                    .findLast(row => row.seq < event.seq && row.type === 'model/selection')?.data
                    ?? session.requestHeader?.()?.config
                    ?? ctx.agents.get(session.id)?.options
                executors.selectionApplied(sessionId, executors.executorFor(selection, sessionId),
                    previous?.provider && previous?.model ? executors.executorFor(previous, sessionId) : undefined)
            }
        }
        if (event?.type === 'turn/start') openTurns.set(sessionId, { turn: event.data?.turn, step: 0 })
        if (event?.type === 'request/header' && openTurns.get(sessionId)?.step === 1) {
            const used = event.data?.header?.config
            const chosen = ctx.agents.get(session.id)?.model.current()
            // 首次请求可建立没有选择事件的基线。旧轮的请求不能覆盖已经选给下一轮的模型。
            if (used && (chosen === undefined || (chosen.provider === used.provider && chosen.model === used.model))) {
                executors.selectionApplied(sessionId, executors.executorFor(used, sessionId))
            }
        }
        if (event?.type === 'turn/end') openTurns.delete(sessionId)
        const hookEndNoted = event?.type === 'turn/end' ? hooks.noteTurnEnd(sessionId, event.data?.turn) : null
        nativeHooks.onSessionEvent(session, event)
        if (event?.type === 'assistant/message') lastVisible.set(sessionId, event.time ?? Date.now())
        if (event?.type === 'user/message') forgetArrival(sessionId, event.data)
        if (event?.type === 'turn/end') {
            // 未交进历史的失败输入也已消费；只有仍在箱内等恢复的身份保留事实。
            const agent = ctx.agents.get(SessionId(sessionId))
            const pending = new Set([...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])].map(message => String(message.id)))
            for (const id of arrivals.get(sessionId)?.keys() ?? []) if (!pending.has(id)) forgetArrival(sessionId, { id })
        }
        if (event?.type === 'turn/start') attachments.noteTurnStart(session.id, event.data?.turn)
        if (event?.type === 'turn/end') {
            turnGate.turnEnded(sessionId, event.data?.turn)
            const turn = event.data?.turn
            quietly('收尾回复记录', answerMapping.queueTurnEnd(sessionId, async () => {
                await hookEndNoted
                await replies.finishTurn(sessionId, turn)
                if (sessions.roleOf(sessionId) !== 'hub') return
                const reply = await replies.replyOf(sessionId, turn)
                const routed = routes.get(sessionId, turn)
                if (reply.kind === 'reply' && typeof reply.text === 'string' && reply.text.trim() !== ''
                    && routed !== null && routed.route?.to !== 'none') {
                    silenceNudge.noteHubReply(sessionId, event.time ?? Date.now())
                }
                settledHubTurns.set(sessionId, { reply, routed })
                try {
                    await answerMapping.onTurnSettled(sessionId, turn)
                } finally {
                    settledHubTurns.delete(sessionId)
                }
            }))
            quietly('处理一轮的结束', attachments.noteTurnEnd(session.id, event))
        }
    }, { global: true })
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        const sessionId = String(agent.session.id)
        let facts = arrivals.get(sessionId)
        if (facts === undefined) arrivals.set(sessionId, facts = new Map())
        if (!facts.has(String(message.id))) {
            const at = message.source?.arrivedAt ?? (deps.now ?? Date.now)()
            facts.set(String(message.id), at)
            if (message.source?.kind === 'user' && message.source?.principal?.kind === 'owner') {
                quietly('记下本人首次入箱', provenance.userSpoke({ at, entry: '桌面', original: { sessionId, messageId: String(message.id) } }))
            }
        }
        const ids = fromNextStep.get(agent) ?? new Set()
        if (agent.inbox?.nextStep?.some(item => item.id === message.id)) ids.add(String(message.id))
        else ids.delete(String(message.id))
        fromNextStep.set(agent, ids)
        if (agent.status === 'idle' && drainDisposition(message, classifier.declarationOf) === 'stash') {
            // 上游 send() 先同步发出 agent/inbox/inserted，下一行才同步调 wakeDriver() 切 running；
            // 延后到微任务再核对状态，避免把 drain:'pass' 等带唤醒的入箱误挪存成双份。
            queueMicrotask(() => {
                if (agent.status === 'idle') stashDuringDrain(agent)
            })
        }
    })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        forgetArrival(agent.session.id, message)
        fromNextStep.get(agent)?.delete(String(message.id))
    })
    // 原生会话按会话收窄的 skill 名单收目录：名单是数组时，把 skill 目录消息里不在名单里的条目去掉；
    // 名单空时目录清空并写明。认不出的格式原样交回并报一次 core/skill-catalog-unknown（同一会话一小时一次）。
    // 调用（上游的 `skill` 工具）由会话收窄的 `toolBefore` 挡（见 `policy.js`），这里只管模型看得到的目录。
    const catalogUnknownAt = new Map()
    async function narrowSkillCatalog(sessionId, messages) {
        // 只管原生会话（和 activity 共用一份“是不是原生”的缓存；读不出归属时当不是）。
        if (!await isNativeSession(sessionId)) return messages
        let skills
        try {
            skills = sessionPolicy.of(principalOf(sessionId)).skills
        } catch (error) {
            selfReport('core/skill-catalog-filter-failed', { sessionId, text: `这个会话的收窄策略读不出来，skill 目录没过滤（${describeError(error)}）` })
            return messages
        }
        if (!Array.isArray(skills)) return messages
        return messages.map((message) => {
            const filtered = filterSkillCatalog(message, skills)
            if (filtered.unknown) {
                const now = Date.now()
                const last = catalogUnknownAt.get(sessionId) ?? 0
                if (now - last >= 3_600_000) {
                    catalogUnknownAt.set(sessionId, now)
                    selfReport('core/skill-catalog-unknown', { sessionId, text: 'skill 目录消息的格式认不出，没过滤就原样交给模型（这个会话收窄了 skill，目录可能列出名单外的 skill）' })
                }
            }
            return filtered.message
        })
    }
    ctx.on('agent/pre-step', async (payload, next) => {
        const sessionId = String(payload.agent.session.id)
        // 请求归属先同步记步号；准入拒绝时不会进入执行方，轮末仍由 turn/end 清理。
        openTurns.set(sessionId, { turn: payload.turn, step: payload.step })
        const batch = payload.messages ?? []
        const official = typeof payload.restoreClaim !== 'function'
        const stepIds = fromNextStep.get(payload.agent)
        const claimedStepIds = official ? new Set(batch.filter(message => stepIds?.has(String(message.id))).map(message => String(message.id))) : null
        for (const message of batch) stepIds?.delete(String(message.id))
        const claimed = batch.filter(message => message?.source?.kind !== 'turn-gate')
        const wakes = batch.filter(message => message?.source?.kind === 'turn-gate')
        const opener = official ? physicalOpener(batch, claimedStepIds) : payload.opener
        const restore = messages => {
            if (!official) return payload.restoreClaim(messages)
            for (const queue of ['next-turn', 'next-step']) {
                const group = messages.filter(message => claimedStepIds.has(String(message.id)) === (queue === 'next-step'))
                if (!group.length) continue
                payload.agent.inbox.splice(queue, 0, 0, group)
                for (const message of group) attachments.noteRestored(sessionId, payload.turn, message)
            }
        }
        const hadWake = wakes.length > 0
        const admissionWake = wakes.some(message => message.source?.speaker?.plugin === 'mind-framework-core')
        if (Array.isArray(payload.messages)) payload.messages.splice(0, payload.messages.length, ...claimed)
        let triggerId = payload.step === 1 && opener !== undefined ? String(opener) : null
        if (payload.step === 1) {
            const ordinaryOpener = triggerId !== null && !wakes.some(message => String(message.id) === triggerId)
            const openingInput = ordinaryOpener ? undefined : claimed.find(message => opensTurn(message, classifier.declarationOf))
            if (hadWake && !ordinaryOpener) {
                triggerId = openingInput === undefined ? null : String(openingInput.id)
            } else if (official && opener === undefined && openingInput !== undefined
                && !claimed.some(message => message !== openingInput && opensTurn(message, classifier.declarationOf))) {
                // 官方宿主可仅凭 next-step 开轮；只有明确是哪一条时才记去向。
                triggerId = String(openingInput.id)
            }
            if (!ordinaryOpener && openingInput === undefined && (hadWake || claimed.length > 0)) {
                if (claimed.length > 0) restore(claimed)
                if (admissionWake) await turnGate.recordNothing(sessionId, payload.turn)
                attachments.forgetClaimed(sessionId, payload.turn)
                // 纯叫醒消费后可以复查；放回过则必须停驱动，等空闲后再看箱里是否还有要开轮的输入。
                if (claimed.length === 0 && !official) return { kind: 'reject', recheck: true }
                if (!payload.signal?.aborted) void turnGate.wakeContext(sessionId, payload.turn, payload.agent)
                return { kind: 'reject' }
            }
        }
        // 准入前统一解释已领取和排队输入的出处；快照编号供判定期间到件排除。
        const stampedClaimed = provenance.stamp(claimed)
        const restorableMessages = () => stampedClaimed.map(message => {
            const source = message?.source ?? {}
            const arrivedAt = arrivalTime(sessionId, message)
            return arrivedAt === undefined || Number.isFinite(source.arrivedAt)
                ? message : freezeMessage({ ...message, source: { ...source, arrivedAt } })
        })
        if (payload.step === 1 && claimed.length > 0 && !startupAssembled
            && (deps.startupSettled !== undefined || ctx.get('loader') !== undefined)) {
            const { agent, turn, step } = payload
            const provider = agent.model?.current?.()?.provider ?? agent.options?.provider ?? ctx.get('agentDefaultModel')?.currentSelection?.()?.provider
            if (typeof provider === 'string' && provider.trim() !== '' && !isProviderRegistered(provider)) {
                const restorable = restorableMessages()
                restore(restorable)
                if (await ctx.sessions.flush(agent.session) !== true) throw new Error('收件箱持久化未确认成功')
                attachments.forgetClaimed(sessionId, turn)
                attachments.noteRequeued(sessionId, { turn, step, kind: 'durably-requeued', messageIds: restorable.map(message => String(message.id)) })
                logger.warn(`会话 ${sessionId} 等待提供方 ${provider} 启动装配，已退回 ${restorable.length} 条输入`)
                if (!stopped && ctx.agents.get(SessionId(sessionId)) === agent) {
                    deferredAdapters.set(sessionId, { sessionId, provider, agent, turn })
                    // 落盘期间可能已收到装配信号，登记后立刻复核。
                    flushDeferredAdapter(sessionId)
                }
                return { kind: 'reject' }
            }
        }
        const inbox = payload.agent.inbox
        const pendingRaw = [...(inbox?.nextTurn ?? []), ...(inbox?.nextStep ?? [])].filter(message => message?.source?.kind !== 'turn-gate')
        const stampedPending = provenance.stamp(pendingRaw)
        const admissionMessages = [...stampedClaimed, ...stampedPending]
        const admissionIds = new Set(admissionMessages.map(message => String(message.id)))
        const admissionInputs = admissionMessages.map(message => ({
            sourceKind: typeof message?.source?.kind === 'string' ? message.source.kind : 'unknown',
            speaker: message?.source?.speaker ?? { kind: 'unknown' },
        }))

        const role = sessions.roleOf(sessionId)
        const admit = payload.step === 1 && requiresAdmission(role)
        const executor = payload.step === 1 && (admit || claimed.length > 0) ? await executors.executorOf(sessionId, { quiet: !admit }) : undefined
        function handOverQuota(to) {
            const quotaGate = executor?.optional?.quotaGate
            if (typeof quotaGate?.handedOver !== 'function') return
            const failed = error => selfReport('core/admission-handover-failed', {
                sessionId, text: `会话 ${sessionId} 的额度恢复责任交给${to}失败（${describeError(error)}）`,
            })
            try {
                Promise.resolve(quotaGate.handedOver(sessionId)).catch(failed)
            } catch (error) {
                failed(error)
            }
        }
        async function runSlotGate(executor, nextFn) {
            const gate = executor?.optional?.slotGate
            if (payload.step !== 1 || claimed.length === 0 || typeof gate?.acquire !== 'function') return nextFn()
            const { agent, turn, step, signal } = payload
            const slot = await gate.acquire(sessionId, { turn, bypassSlots: sessions.roleOf(sessionId) === 'hub', signal })
            if (slot?.ok === true) {
                let decision
                try {
                    decision = await nextFn()
                    return decision
                } finally {
                    if (decision?.kind !== 'enter') await gate.releaseTurn?.(sessionId, turn)
                }
            }
            const restorable = restorableMessages()
            restore(restorable)
            if (await ctx.sessions.flush(agent.session) !== true) throw new Error('收件箱持久化未确认成功')
            attachments.forgetClaimed(sessionId, turn)
            attachments.noteRequeued(sessionId, { turn, step, kind: 'durably-requeued', messageIds: restorable.map(message => String(message.id)) })
            await gate.enqueue(sessionId, { reason: slot?.reason ?? 'slot', agent })
            handOverQuota('CLI 队列')
            return { kind: 'reject' }
        }

        let decision
        if (admit) {
            const claimedSources = stampedClaimed.map(message => message?.source?.kind)
            const surfaceSource = executor === undefined ? null : executors.surfaceSourceOf(executor.id)
            const bypass = stampedClaimed.some(message => message?.source?.kind === 'goal')
                ? 'goal'
                : claimedSources.length > 0 && surfaceSource !== null && claimedSources.every(source => source === surfaceSource)
                    ? 'surface'
                    : null
            const info = { turn: payload.turn, executor: executor?.id ?? null, inputs: admissionInputs }
            const seenIds = new Set(admissionIds)
            const judged = await turnGate.judge(sessionId, info, { signal: payload.signal, bypass }, () => runSlotGate(executor, next))
            if (judged.kind === 'canceled') return { kind: 'reject' }
            if (judged.kind === 'blocked') {
                restore(restorableMessages())
                attachments.forgetClaimed(sessionId, payload.turn)
                handOverQuota('准入方')
                // 拒绝后异步检查判定期间的新输入；不让补叫阻塞上游的 reject。
                Promise.resolve().then(() => turnGate.wakeArrived(sessionId, payload.turn, seenIds)).catch(error => selfReport('core/turn-gate-arrived-wake-failed', {
                    sessionId, text: `会话 ${sessionId} 判定期间到件后的补叫失败（${describeError(error)}）`,
                    data: { sessionId, turn: payload.turn, error: describeError(error) },
                }))
                return { kind: 'reject' }
            }
            if (judged.kind !== 'allowed') return { kind: 'reject' }
            decision = judged.decision
        } else {
            decision = await runSlotGate(executor, next)
        }

        if (decision?.kind !== 'enter') return decision
        const arrivedAt = payload.step > 1 ? new Map(decision.messages.map(message => [String(message.id), arrivalTime(sessionId, message)])) : null
        const claimedById = new Map(stampedClaimed.map(message => [String(message.id), message]))
        const replaced = decision.messages.map(message => claimedById.get(String(message.id)) ?? message)
        const stamped = stampArrivals(provenance.stamp(replaced), { triggerId, sessionId })
        return await continuePreStep(payload, decision, stamped, triggerId, sessionId, arrivedAt)
    })

    // 启动只恢复有回复记录的轮；恢复失败报告后仍继续提供核心服务。
    try {
        await replies.recover()
    } catch (error) {
        selfReport('core/reply-recover-failed', { text: `回复记录启动恢复失败（${describeError(error)}）` })
    }
    // nativeQuota 放进内部部件：部署后经调试口查闸门状态、手动探一次恢复用（不是对外接口）。
    await turnGate.start().catch(error => selfReport('core/turn-gate-start-failed', {
        text: `核心轮次闸门启动对账失败（${describeError(error)}）；核心继续启动`,
        data: { error: describeError(error) },
    }))
    const core = new Core(ctx, { waits, nativeQuota, reports, sessions, sizeLimits, dutyEnabled: dutyConfig.enabled, ensureDuty, settings, modelSettings, provenance, deliver, wake, drain, turnGate, memoryGuard, resumeStartupReplay, stashIdleInboxes, prompt, preview, arrivalTime, effort, effortsOf, fitEffort, classifier, attachments, routes, handoffs, refs, segments, tools, sessionMcp, endpoint, external, content, executors, hooks, replies, openTurns, sessionPolicy, reapplyRestrictions, readEvents, quietHours, exits, timezone, windowsAclGuard: config?.windowsAclGuard === true })
    registerWaitTool(core)
    registerSettingsTool(core, settings)
    await waits.start()
    if (silenceNudge.enabled === true) {
        ctx.effect(() => {
            const timer = setInterval(() => quietly('检查中枢沉默时长', silenceNudge.check()), silenceNudge.checkIntervalSeconds * 1000)
            timer.unref?.()
            return () => clearInterval(timer)
        }, 'mind-framework-core: silence nudge timer')
    }
    ctx.effect(() => {
        memoryGuard.start()
        return async () => {
            await memoryGuard.close()
            memoryJobs.close()
        }
    }, 'mind-framework-core: memory guard')
    markApplied()
}
