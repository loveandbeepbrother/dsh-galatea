/**
 * 项目任务：中枢把任务派给项目，由项目里的助手亲自推进，结果回到中枢验收。
 *
 * 每项任务在目标项目下新建一条会话（在框架核心里登记成 worker，标签 task），委派以一条输入交给它；
 * 会话一轮结束时取最后的回复作为执行报告，交回中枢。验收的接受、返修与取消由中枢调用工具完成。
 * 接在框架核心上：委派与回报经 `core.deliver`，回复往哪发由出口按中枢的规则定；进度发到项目接的群经
 * `core.exits.notify`；额度问 `core.quota.state`；工具经 `core.tool` 声明谁能用。
 *
 * @module @loveandbeepbrother/dsh-galatea-project-tasks
 */

import { openStorageDomain, sqliteDomainPath } from '@loveandbeepbrother/dsh-galatea/storage'
import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { randomUUID } from 'node:crypto'
import { mkdir, opendir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import {
    TASK_SOURCE, noticeText, progressText, redirectText, requestText, resumeText, reviseText, roundOutcome, roundResult,
    sessionIdOf, taskIdOf, taskIdOfSession, turnOpen,
} from './tasks.js'

export const name = 'project-tasks-framework'
export const inject = ['agents', 'sessionQuery', 'storageDomain', 'tools', 'core']

/** 委派、回报都是本插件放进会话的（程序），不是哪个会话说的。 */
const SPEAKER = Object.freeze({ kind: 'program', plugin: name })
const ARCHIVE_SOURCE = 'galatea-task-archive'
const WORKTREE_NOTE = '工作树请看最后一轮回报。'
const ARCHIVE_RECHECK_DELAYS = [30_000, 300_000]
const STARTUP_ARCHIVE_DELAY = 300_000
const ARCHIVE_INTERRUPTED = Symbol('archive migration interrupted')
const isTerminal = task => task?.state === 'accepted' || task?.state === 'canceled'
const isArchived = (registry, sessionId) => registry.archivedSessionIds.some(id => String(id) === sessionId)
const needsArchiveRecheck = result => ['activity', 'session-active', 'pending-input'].includes(result?.reason)
/**
 * `core.deliver` 的这几种结果都算已经放进去：`unknown` 是进了收件箱、落盘没成，重来时按消息编号认得出，不会重复；
 * `held` 是部署前排空时核心持久收下了，排空结束或重启后按同一个编号交。
 */
const PLACED = Object.freeze(['delivered', 'duplicate', 'unknown', 'held'])

const STATES = ['running', 'paused', 'reported', 'accepted', 'canceled']
const memoryResumeCall = pausedRound => `memory-guard-${pausedRound}`

const roundSchema = z.object({
    round: z.number().int().positive(),
    request: z.object({ id: z.string(), text: z.string() }).strict(),
    sentAt: z.number().nullable(),
    pausedByMemoryAt: z.number().optional(),
    resumeCallId: z.string().optional(),
    report: z.object({
        outcome: z.string(),
        replyKind: z.enum(['reply', 'silent', 'wait', 'withheld', 'open', 'unavailable']).optional(),
        text: z.string(),
        turn: z.number().int(),
        endSeq: z.number().int(),
        at: z.number(),
    }).strict().nullable(),
    notice: z.object({
        state: z.enum(['pending', 'sending', 'delivered']),
        via: z.enum(['channel', 'session']).nullable(),
        messageId: z.string().nullable(),
        platform: z.string().nullable(),
        at: z.number(),
    }).strict().nullable(),
    review: z.object({
        decision: z.enum(['accept', 'revise', 'cancel']),
        feedback: z.string(),
        by: z.string(),
        callId: z.string(),
        at: z.number(),
        /** 本轮进行中被改派，没有执行报告。 */
        interrupted: z.boolean().optional(),
    }).strict().nullable(),
}).strict()

/** 任务记录：键为任务编号。 */
export const taskDomainSpec = defineDomain({
    name: 'galatea_project_tasks',
    version: 1,
    layout: 'per-record',
    tables: {
        tasks: {
            valueSchema: z.object({
                taskId: z.string(),
                originId: z.string(),
                callId: z.string(),
                workspaceId: z.string(),
                workspaceTitle: z.string(),
                directory: z.string(),
                overviewFile: z.string(),
                sessionId: z.string(),
                title: z.string(),
                instructions: z.string(),
                deliverables: z.array(z.string()),
                // reason：派任务时选的不是默认模型，写的理由（偏离默认才要说）。
                model: z.object({ provider: z.string(), model: z.string(), reason: z.string().optional() }).strict().nullable(),
                state: z.enum(STATES),
                rounds: z.array(roundSchema).min(1),
                createdAt: z.number(),
                updatedAt: z.number(),
            }).strict(),
        },
    },
})

export const Config = Schema.object({
    dutyProjects: Schema.array(Schema.string()).default([])
        .description('值班会话可以派发和验收任务的项目编号（workspaceId）'),
    overviewFiles: Schema.array(Schema.string()).default(['项目概述.md'])
        .description('项目概述文件名，按顺序取第一个存在的；都不存在时任务会新建第一个'),
    overviewChars: Schema.natural().default(1500).description('项目列表中每份概述的字数上限'),
    reportChars: Schema.natural().default(6000).description('转交回报中执行报告的字数上限'),
    defaultModel: Schema.string().default('').description('项目未设 project-tasks.model 时，新派任务与新建项目会话用的模型菜单项，格式 <provider>/<model>；空则不替会话选模型，沿用核心新会话默认或上游默认'),
    reconcileDelayMs: Schema.natural().default(15_000).description('Host 启动后多久核对未完成的任务'),
    redirectWaitMs: Schema.natural().default(60_000).description('改派后等被中止的回合结束的最长时间，到时直接发出新要求'),
    quotaRetryMs: Schema.natural().default(300_000).description('任务会话的执行方额度用完时委派先不发，隔多久再看一次（毫秒）'),
    workerMemoryMB: Schema.natural().default(3072)
        .description('项目里的会话（项目会话和任务会话）整棵进程树的提交内存上限（MB，Agent SDK 执行方在 Windows 上生效）：到线只结束这个会话的进程、报出来，不拖垮整机。0 是不设。按本机空闲时的提交余量和同时在跑的重活数定'),
    workerEnv: Schema.dict(Schema.string()).default({ OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1', NUMEXPR_NUM_THREADS: '1' })
        .description('项目里的会话的进程环境变量，它开的命令行和程序都继承。默认把数学库限成单线程（每个进程按核数开线程会占掉一千多 MB 提交内存）'),
    projectEffort: Schema.union(['low', 'medium', 'high', 'xhigh']).default('xhigh')
        .description('项目会话（「<项目>·项目会话」）的推理强度（框架核心汇总，各执行方按模型能力去套）'),
    taskEffort: Schema.union(['low', 'medium', 'high', 'xhigh']).default('high')
        .description('任务会话的推理强度'),
    projectIdleHandoff: Schema.boolean().default(true)
        .description('项目会话闲到提示缓存快过期时，请它落档、交接换新对话（线和时机由上下文模块的 idleHandoff 配置管）'),
    projectCognitionDir: Schema.string().default('')
        .description('各项目的认知文件所在的目录：每个项目一份「<项目名>.md」（几个项目共用的认识另写一份，各项目那份指过去），同目录的 README.md 写怎么维护。项目会话所属的项目在这里有那份文件时，开头段落写一句指向它；空就不写'),
})

/** 中枢会话的开头段落：怎么派任务、怎么验收、验收过的产出怎么交给用户。 */
export const HUB_GUIDANCE = [
    '用户的创作与开发项目注册为 DSH 项目。需要在某个项目里推进较长的工作时，先用 `assistant_project_list` 看各项目的概述，',
    '再用 `assistant_task_dispatch` 派给该项目；做完会以“【项目任务回报】”转交给你，按交付要求验收后用 `assistant_task_review`',
    '接受、返修或取消，并简要告诉用户。验收过的项目任务产出（文档、报告等）用 `present`（Claude Code 里是 `mcp__dsh__present`）交给用户。',
    '项目接着聊天群时，进度也会发到那个群，完整回报仍交给你。',
].join('')
const DUTY_GUIDANCE = '用 `assistant_project_list` 核对项目编号。对白名单内的项目，用 `assistant_task_dispatch` 派任务；'
    + '回报交回本会话后，用 `assistant_task_review` 接受、返修或取消。白名单外的项目和任务可以查看，需要操作时转交中枢。'
/** 项目会话、任务会话的开头段落。 */
export const WORKER_GUIDANCE = '收到“【项目任务】”或“【返修要求】”时，你就是该项目里的执行者：照要求做完，这一轮最后的那段文字作为报告交回发起会话验收。'
    + '报告完整写在最后一段，不要写“见上”；报告是给验收者做判断用的，先写结论，再写撑起结论的几步论证，每步给最关键的一处依据；不改变结论的细节不写，过程、全量数据和证据写进文件并在报告里给路径。'
    + '要当判断依据的报告，执行方不是 GPT 的，交回前照《复核与探索模板》第五节“报告复核兼反审”派独立 GPT 复核兼反审，按意见改一轮再交，报告末尾附一句审核结论。'
    + '交回时写明自己开过、还没收的工作树。'
/** 后台思考醒来时的事实段里，本插件交的一行（框架的后台思考模板不写插件的事）。 */
export const REFLECTION_FACT = '可以用 assistant_project_list、assistant_task_status 看各项目和任务'

class TaskError extends Error {
    constructor(message) {
        super(message)
        this.name = 'TaskError'
    }
}

/** 释放一次只读观察。 */
function dispose(observation) {
    try {
        if (typeof observation?.[Symbol.dispose] === 'function') observation[Symbol.dispose]()
        else observation?.dispose?.()
    } catch {
        // 只读观察的释放失败不影响结论。
    }
}

/** 按码点截取。 */
function clip(text, limit) {
    const points = Array.from(text)
    return points.length > limit ? `${points.slice(0, limit).join('')}…` : text
}

const isModelItem = value => typeof value === 'string' && /^[^/\s]+\/[^\s]+$/.test(value)
function parseModel(value) {
    if (!isModelItem(value)) throw new TaskError('model 要是模型菜单里的 <provider>/<model>')
    const slash = value.indexOf('/')
    return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}

export function apply(ctx, config) {
    const pluginDefaultModel = config.defaultModel ?? ''
    const dutyProjects = config.dutyProjects ?? []
    // 破坏性配置升级必须在登记服务、工具和监听之前拒绝，不能静默沿用旧白名单。
    if (Object.hasOwn(config, 'provider') || Object.hasOwn(config, 'models') || (pluginDefaultModel !== '' && !isModelItem(pluginDefaultModel))) {
        throw new TypeError('project-tasks 配置已变更：删除 provider、models，把 defaultModel 改成模型菜单里的 <provider>/<model>，例如 defaultModel: agent-sdk/opus。')
    }
    let domain
    let ready
    let closed = false
    let timer
    let finishStartupReconcile
    const startupReconciled = new Promise(resolve => { finishStartupReconcile = resolve })
    const archiveRechecks = new Map()
    const archiveMigration = {
        scanned: new Set(), archived: 0, skipped: [], failed: [], started: false, done: false, running: null,
        key: `project-tasks-archive-startup-${randomUUID()}`,
    }
    const chains = new Map()
    // 创建动作选完模型前，角色/Agent 事件不能抢先按默认模型发布资源结论。
    const preparingResources = new Set()

    const open = () => {
        ready ??= openStorageDomain(ctx, taskDomainSpec, sqliteDomainPath(ctx, taskDomainSpec)).then((opened) => { domain = opened }).catch((error) => {
            ready = undefined
            throw error
        })
        return ready
    }
    const table = () => domain.table('tasks')
    const now = () => Date.now()
    const service = (serviceName) => {
        const found = ctx.get(serviceName)
        if (found === undefined) throw new TaskError(`当前组合没有 ${serviceName} 服务`)
        return found
    }
    const sessionController = () => service('sessionController')
    async function validateModel(value) {
        const selected = parseModel(value)
        const catalog = await sessionController().modelCatalog()
        const choices = catalog.groups.flatMap(group => group.models.map(model => `${group.id}/${model.id}`))
        if (!choices.includes(value)) {
            const listed = choices.slice(0, 8).map(item => clip(item, 100)).join('、')
            throw new TaskError(`模型不在菜单里；可选：${listed || '（空）'}${choices.length > 8 ? '…' : ''}`)
        }
        return selected
    }
    ctx.core.settings.declare({
        name: 'project-tasks.model',
        describe: 'model menu item as <provider>/<model> for new project tasks and project sessions',
        levels: ['project'],
        validate: validateModel,
        fallback: () => ({ value: pluginDefaultModel || null, source: 'default' }),
        effect: '新派的任务立即按新值；已经开着的项目会话等下一次新对话再换，同一执行方也不当场换；清除后回到插件默认，没有插件默认就不替新会话选模型，也不登记待换。',
    })
    // 便签模块可后装、重装：每次使用时取，旧服务没有 projectBook 也按未装处理。
    const notesService = () => {
        const notes = ctx.get('notes')
        return typeof notes?.projectBook === 'function' ? notes : null
    }

    /** 同一任务的动作依次进行。 */
    function serial(key, job) {
        const previous = chains.get(key) ?? Promise.resolve()
        const next = previous.catch(() => {}).then(job)
        const tail = next.catch(() => {})
        chains.set(key, tail)
        tail.then(() => {
            if (chains.get(key) === tail) chains.delete(key)
        })
        return next
    }

    const readTask = taskId => table().get(taskId)
    const allTasks = () => [...table().entries()].map(([, value]) => value)
    async function saveTask(task) {
        const next = { ...task, updatedAt: now() }
        await table().put(task.taskId, next)
        return next
    }
    const latest = task => task.rounds[task.rounds.length - 1]
    const withRound = (task, round) => ({
        ...task,
        rounds: task.rounds.map(item => (item.round === round.round ? round : item)),
    })

    /** 任务状态的中文说法；交接引用的一行里给人看。 */
    const STATE_WORDS = Object.freeze({
        running: '进行中',
        paused: '被内存守护暂停',
        reported: '已回报',
        accepted: '已验收',
        canceled: '已取消',
    })

    /** 最后一轮自己的阶段：已验收/已回报/已发出/还没发出。值短且稳定，供交接引用比对。 */
    function roundPhase(round) {
        if (round.review !== null) return round.review.decision
        if (round.pausedByMemoryAt !== undefined) return 'paused'
        if (round.report !== null) return 'reported'
        return round.sentAt === null ? 'pending' : 'sent'
    }

    /** 最后一轮的更新时间：验收、暂停、回报、发出里最近的一个；一个都没有就不给。 */
    function roundAt(round) {
        return round.review?.at ?? round.pausedByMemoryAt ?? round.report?.at ?? round.sentAt ?? undefined
    }

    /** 交接文档里 〔task:编号〕 的解析方：按编号读任务现状。 */
    async function resolveTask(id) {
        await open()
        const task = readTask(id)
        if (task === undefined) throw new Error(`找不到任务 ${id}`)
        const round = latest(task)
        return {
            state: `${task.state}#${round.round}#${roundPhase(round)}`,
            line: `${STATE_WORDS[task.state]} 第 ${round.round} 轮 · ${clip(task.title, 30)}`,
            ...(roundAt(round) === undefined ? {} : { at: roundAt(round) }),
        }
    }

    const canRegisterProject = who => who?.kind === 'session' && who.role === 'hub'
    const canManageTasks = who => who?.kind === 'session' && (who.role === 'hub'
        || (who.role === 'duty' && dutyProjects.length > 0))

    /** 工具执行时再核对调用方；子代理的写调用由核心包装统一拒绝。 */
    function callerOf(exec, allow, message = '只有中枢或获授权的值班会话能派发、验收项目任务') {
        const who = ctx.core.caller(exec)
        if (who?.kind !== 'session') throw new TaskError('无法确定调用会话')
        if (!allow(who)) throw new TaskError(message)
        return who
    }

    function requireTaskWorkspace(who, workspaceId) {
        if (who.role === 'duty' && !dutyProjects.includes(workspaceId)) {
            throw new TaskError(`项目 ${workspaceId} 不在值班白名单内，请转交中枢`)
        }
    }

    function originTargetOf(originId) {
        return ctx.core.sessions.isStoredDuty(originId) ? 'duty' : originId
    }

    function requireTask(taskId) {
        const task = typeof taskId === 'string' ? readTask(taskId) : undefined
        if (task === undefined) throw new TaskError(`没有任务 ${taskId}`)
        return task
    }

    async function readEvents(sessionId) {
        let observation
        try {
            observation = await ctx.sessionQuery.observeSession(SessionId(sessionId))
        } catch (error) {
            if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return []
            throw error
        }
        try {
            return [...observation.events]
        } finally {
            dispose(observation)
        }
    }

    async function overviewOf(directory) {
        for (const file of config.overviewFiles) {
            const path = join(directory, file)
            try {
                const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)])
                const points = Array.from(text)
                return {
                    file,
                    updatedAt: info.mtimeMs,
                    text: points.slice(0, config.overviewChars).join(''),
                    totalCharacters: points.length,
                }
            } catch {
                // 下一个候选。
            }
        }
        return null
    }

    /** 取会话的 Agent（在内存里的直接用，否则经公开的 `sessionController.resolveAgent` 恢复）；取不到时为 null。 */
    async function findAgent(sessionId) {
        const live = ctx.agents.get(SessionId(sessionId))
        if (live !== undefined) return live
        const found = await sessionController().resolveAgent(SessionId(sessionId))
        return 'error' in found ? null : found.agent
    }

    async function requireAgent(sessionId) {
        const agent = await findAgent(sessionId)
        if (agent === null) throw new TaskError(`会话 ${sessionId} 取不到`)
        return agent
    }

    /** 在核心里登记成 worker（会话是什么写成数据）；已经是的不重写。 */
    async function markWorker(sessionId, label) {
        if (ctx.core.sessions.roleOf(sessionId) === 'worker' && ctx.core.sessions.labelOf(sessionId) === label) return
        await ctx.core.sessions.assign(sessionId, 'worker', { label, by: SPEAKER })
    }

    /** 取得任务会话的 Agent；会话还不存在时在项目下新建、登记角色、命名并选好模型。 */
    async function taskAgent(task) {
        preparingResources.add(task.sessionId)
        try {
            const found = await findAgent(task.sessionId)
            if (found !== null) {
                // 建好、还没登记角色就停了机的，这时补上；已有会话不重新选模型。
                await markWorker(task.sessionId, 'task')
                return found
            }
            const controller = sessionController()
            await controller.create({ workspaceId: task.workspaceId, sessionId: task.sessionId })
            await markWorker(task.sessionId, 'task')
            const agent = await requireAgent(task.sessionId)
            if (task.model !== null) await selectWithEffort(agent, task.sessionId, task.model.provider, task.model.model)
            await controller.rename({ sessionId: task.sessionId, title: `任务·${task.title}` })
            return agent
        } finally {
            preparingResources.delete(task.sessionId)
        }
    }

    /**
     * 项目里可以接收任务进度的会话，按优先顺序：先是「<项目>·项目会话」，再是其余未归档、非任务的会话。
     * 渠道取第一个接了群的。
     */
    async function projectSessionsOf(task) {
        const registry = ctx.get('workspaceRegistry')
        const workspace = typeof registry?.get === 'function' ? registry.get(task.workspaceId) : undefined
        if (workspace === undefined) return []
        const archived = new Set((registry.archivedSessionIds ?? []).map(String))
        const ids = workspace.sessionIds.map(String).filter(id => !archived.has(id) && taskIdOfSession(id) === undefined)
        if (ids.length === 0) return []
        const { items } = await sessionController().list({}, AbortSignal.timeout(20_000))
        const titles = new Map(items.map(item => [String(item.sessionId), item.projections?.values?.title]))
        const project = `${workspace.title}·项目会话`
        return [...ids.filter(id => titles.get(id) === project), ...ids.filter(id => titles.get(id) !== project)]
    }

    /** 这一轮发出时的说法：开始、接续、改派或验收后返修。 */
    function startEvent(task, round) {
        if (round.round === 1) return 'start'
        if (round.resumeCallId !== undefined) return 'resume'
        const previous = task.rounds.find(item => item.round === round.round - 1)
        return previous?.review?.interrupted === true ? 'redirect' : 'revise'
    }

    /**
     * 任务进度发到项目接着的群：一句固定的话，经核心的出口通知（`core.exits.notify`），不等结果，绝不影响任务本身。
     * 去重（同一键只发一次）、过期、每群上限由出口判断；没发出由核心报（`core/notify-undeliverable`）。
     * 项目里没有哪个会话接着出口（项目本来就没接群）时不发，这不算没发出。
     */
    function noticeProgress(task, round, event, at) {
        const kind = { start: 'start', revise: 'start', redirect: 'start', resume: 'start', done: 'end', 'no-report': 'end', failed: 'end', accepted: 'accept', canceled: 'cancel' }[event]
        const job = (async () => {
            const sessionIds = await projectSessionsOf(task)
            if (!sessionIds.some(id => ctx.core.exits.servedBy(id).length > 0)) return
            await ctx.core.exits.notify(sessionIds, {
                key: `${task.taskId}-r${round.round}-${kind}`,
                text: progressText(task, round, event),
                at,
            })
        })()
        job.catch((error) => {
            ctx.logger.warn(`project-tasks-framework: ${task.taskId} 进度没有发到群里：${describeError(error)}`)
        })
    }

    function messageOf(task, round, id, text) {
        const source = { kind: TASK_SOURCE, taskId: task.taskId, round }
        const content = [{ type: 'text', text }]
        return id === undefined
            ? createUserMessage({ content, source })
            : freezeMessage({ id, role: 'user', content, source })
    }

    /**
     * 把最新一轮的请求交给任务会话；已经进入会话的不重发。改派后被中止的回合还没结束时先不发，
     * 等它的 turn/end 触发核对再发，免得新要求混进正在中止的回合；`force` 用于等不到结束时。
     */
    async function sendRound(taskId, { force = false, backfill = false, memoryResume = false } = {}) {
        let task = readTask(taskId)
        if (task === undefined || task.state !== 'running') return
        const round = latest(task)
        if (round.sentAt !== null) {
            // 启动核对：发出后、进度发到群之前停过机的，补一次（渠道按键去重，过期的不发）。
            if (backfill) noticeProgress(task, round, startEvent(task, round), round.sentAt)
            return
        }
        // 守护接续的请求由守护复核水位后投递。任务的定时核对只收它的报告。
        if (!memoryResume && round.resumeCallId === memoryResumeCall(round.round - 1)) return
        const agent = await taskAgent(task)
        void checkResources(task.sessionId)
        // 额度用完：委派先不发，留着，隔一会儿再看；恢复后照常发出。不能直接发进去等闸门恢复：
        // 那一轮会以额度错误结束，回报会被当成"没做成"交回去。额度按任务会话的执行方问（会话要先建好）。
        if (await quotaDeferred(task)) {
            if (!memoryResume) reconcileLater(taskId, config.quotaRetryMs)
            return
        }
        const events = await readEvents(task.sessionId)
        if (!force && turnOpen(events)) return
        // 经核心放进任务会话：按请求的消息编号认出已经进入会话的，不重发；任务会话的回复不往外发。
        const result = await ctx.core.deliver(task.sessionId, {
            key: `${task.taskId}-r${round.round}-request`,
            id: round.request.id,
            text: round.request.text,
            source: { kind: TASK_SOURCE, taskId: task.taskId, round: round.round },
            speaker: SPEAKER,
            reply: { to: 'none' },
            link: task.taskId,
        }, memoryResume ? { expectedAgent: agent } : undefined)
        // 部署前排空时核心先存着：还没交进去，不记发出、不往群里发"开始"；隔一会儿再核对，补交以后按同一个编号认出已交过。
        if (result.status === 'held') {
            if (!memoryResume) reconcileLater(taskId, config.quotaRetryMs)
            return
        }
        if (memoryResume && result.status === 'unavailable') {
            if (result.cause !== 'draining') return { status: 'rejected', reason: result.reason }
            return
        }
        if (!PLACED.includes(result.status)) throw new TaskError(`委派没有放进任务会话：${result.reason ?? result.status}`)
        task = readTask(taskId)
        const saved = await saveTask(withRound(task, { ...latest(task), sentAt: now() }))
        noticeProgress(saved, latest(saved), startEvent(saved, latest(saved)), latest(saved).sentAt)
    }

    /** 任务会话的执行方额度用完了（框架核心按会话的执行方作答）：委派先不发。 */
    async function quotaDeferred(task) {
        return await ctx.core.quota.state(task.sessionId) === 'limited'
    }

    /** 任务会话一轮结束：用同一份事件读核心定稿，记录报告并转交。 */
    async function collectRound(taskId) {
        const task = readTask(taskId)
        if (task === undefined || task.state !== 'running') return
        const round = latest(task)
        if (round.sentAt === null || round.report !== null) return
        const events = await readEvents(task.sessionId)
        const outcome = await roundOutcome(events, round.request.id, turn => ctx.core.replyOf(task.sessionId, turn, events))
        if (outcome === null) return
        const result = roundResult(outcome.outcome, outcome.replyKind)
        if (outcome.replyWasOpen === true) {
            ctx.core.report('core/internal', {
                sessionId: task.sessionId,
                text: `任务 ${task.taskId} 第 ${round.round} 轮已结束，但核心回复仍标为 open，按 unavailable 处理`,
                data: { taskId: task.taskId, round: round.round, turn: outcome.turn },
            })
        }
        if (outcome.replyKind === 'withheld') {
            ctx.core.report('project-tasks/report-withheld', {
                sessionId: task.sessionId,
                text: `任务 ${task.taskId} 第 ${round.round} 轮的报告未通过检查：${outcome.text}`,
                data: { taskId: task.taskId, round: round.round },
            })
        } else if (result === 'no-report' && outcome.replyKind === 'unavailable') {
            ctx.core.report('project-tasks/report-unavailable', {
                sessionId: task.sessionId,
                text: `任务 ${task.taskId} 第 ${round.round} 轮已跑完，但回复记录不全，取不到报告`,
                data: { taskId: task.taskId, round: round.round },
            })
        }
        const saved = await saveTask({
            ...withRound(task, {
                ...round,
                report: { ...outcome, at: now() },
                notice: { state: 'pending', via: null, messageId: null, platform: null, at: now() },
            }),
            state: 'reported',
        })
        const reported = latest(saved)
        noticeProgress(saved, reported, result, reported.report.at)
        await deliverNotice(taskId)
    }

    /** 把最新一轮的回报放进发起会话（中枢）；回复照中枢的规则由出口发。 */
    async function deliverNotice(taskId) {
        let task = readTask(taskId)
        if (task === undefined) return
        let round = latest(task)
        if (round.report === null || round.notice === null || round.notice.state === 'delivered') return
        const text = noticeText(task, round, { reportChars: config.reportChars })
        const key = `${task.taskId}-r${round.round}`

        // 放进会话时用的消息编号先记下：交出后、记下“已送达”前停了机，重来时按它认出已经交过的。
        if (round.notice.messageId === null) {
            task = await saveTask(withRound(task, {
                ...round,
                notice: { ...round.notice, state: 'sending', messageId: String(messageOf(task, round.round, undefined, text).id), at: now() },
            }))
            round = latest(task)
        }
        // 回复出口由接收会话的规则决定。
        // 记录里 via 一律是 session、platform 为 null；旧记录里的 channel 当历史留着。
        const result = await ctx.core.deliver(originTargetOf(task.originId), {
            key,
            id: round.notice.messageId,
            text,
            source: { kind: TASK_SOURCE, taskId: task.taskId, round: round.round },
            speaker: SPEAKER,
            link: task.taskId,
        })
        if (!PLACED.includes(result.status)) {
            ctx.core.report('project-tasks/notice-undelivered', {
                sessionId: task.originId,
                text: `任务 ${task.taskId} 第 ${round.round} 轮的回报没放进发起会话（${result.reason ?? result.status}），重启核对时再试`,
                data: { taskId: task.taskId, round: round.round },
            })
            return
        }
        const notice = { state: 'delivered', via: 'session', messageId: round.notice.messageId, platform: null, at: now() }
        await saveTask(withRound(readTask(taskId), { ...round, notice }))
    }

    /** 核对一项任务：补发未送出的请求，补收已结束的回合，补交未送达的回报。 */
    async function reconcile(taskId, options) {
        await open()
        const task = readTask(taskId)
        if (task === undefined) return
        if (task.state === 'running') {
            if (latest(task).sentAt === null) await sendRound(taskId, options)
            else {
                if (options?.backfill === true) await sendRound(taskId, options)
                await collectRound(taskId)
            }
        } else if (task.state === 'reported') {
            // 启动核对：回报前停过机、结束的进度还没发到群的，补一次（渠道按键去重）。
            if (options?.backfill === true) {
                const round = latest(task)
                noticeProgress(task, round, roundResult(round.report.outcome, round.report.replyKind), round.report.at)
            }
            await deliverNotice(taskId)
        }
    }

    function reconcileLater(taskId, delay, options) {
        const handle = setTimeout(() => {
            if (closed) return
            serial(taskId, () => reconcile(taskId, options)).catch((error) => {
                ctx.logger.warn(`project-tasks-framework: ${taskId} 核对失败：${describeError(error)}`)
            })
        }, delay)
        handle.unref?.()
    }

    /** 冷会话按 Host 的持久收件箱投影读，不恢复 Agent。 */
    async function readColdInbox(sessionId) {
        let observation
        try {
            observation = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'all' })
            const inbox = observation.projections?.values?.inbox
            if (!inbox) return { status: 'unreadable' }
            return { status: 'read', inbox: { nextTurn: inbox['next-turn'], nextStep: inbox['next-step'] } }
        } catch (error) {
            if (error?.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
            return { status: 'missing' }
        } finally { dispose(observation) }
    }

    /** 调用方已占用任务串行段；只有启动迁移传入注入有效性判据。 */
    async function archiveTerminal(taskId, isCurrent = () => true) {
        if (closed) return null
        if (!isCurrent()) return ARCHIVE_INTERRUPTED
        const task = readTask(taskId)
        if (!isTerminal(task)) return null
        const { sessionId } = task
        const result = details => ({ ...details, note: WORKTREE_NOTE })
        const archived = alreadyArchived => {
            clearArchiveRecheck(taskId)
            return result({ status: 'archived', alreadyArchived })
        }
        try {
            if (isArchived(service('workspaceRegistry'), sessionId)) return archived(true)
            const activity = await ctx.core.executors.activity(sessionId)
            if (closed) return null
            if (!isCurrent()) return ARCHIVE_INTERRUPTED
            if (activity?.background > 0 || activity?.busy === true) {
                return result({ status: 'deferred', reason: 'activity', detail: activity })
            }
            const waits = ctx.core.waits.unsettled({ kind: 'session', sessionId })
            if (waits.length > 0) {
                const detail = waits.map(({ id, kind, ref, state }) => ({ id, kind, ref, state }))
                return result({ status: 'deferred', reason: 'unsettled-waits', detail })
            }
            const id = SessionId(sessionId)
            const live = ctx.agents.get(id)
            const cold = live === undefined ? await readColdInbox(id) : undefined
            if (closed) return null
            if (!isCurrent()) return ARCHIVE_INTERRUPTED
            const drain = ctx.core.drain
            const held = drain.hasPendingHeld(sessionId)
            const inbox = (live ?? ctx.agents.get(id))?.inbox ?? cold?.inbox
            const unreadable = inbox === undefined && cold?.status === 'unreadable'
            const queued = [...(inbox?.nextTurn ?? []), ...(inbox?.nextStep ?? [])].some(message => !drain.discardable(message))
            if (held || queued || unreadable) {
                const detail = unreadable ? { held, inboxUnreadable: '读不出收件箱' } : { held, inbox: queued }
                return result({ status: 'deferred', reason: 'pending-input', detail })
            }
            const registry = service('workspaceRegistry')
            try {
                await registry.archiveSession(id)
            } catch (error) {
                if (closed) return null
                if (error?.name === 'WorkspaceUnknownSessionError' && error.sessionId === sessionId) {
                    clearArchiveRecheck(taskId)
                    return result({ status: 'missing', reason: 'session-missing', detail: { sessionId } })
                }
                if (error?.rpcError?.code === 'workspace/session-active') {
                    return result({ status: 'deferred', reason: 'session-active', detail: error.rpcError.details ?? describeError(error) })
                }
                // 同进程登记表抛的是 Host 异常；rpcError.code 是客户端 RPC 包装的形状。
                if (error?.name === 'WorkspaceActiveSessionError' && error.sessionId === sessionId && Array.isArray(error.activity)) {
                    return result({ status: 'deferred', reason: 'session-active', detail: { sessionId, activity: error.activity } })
                }
                throw error
            }
            return archived(false)
        } catch (error) {
            if (closed) return null
            if (!isCurrent()) return ARCHIVE_INTERRUPTED
            const detail = describeError(error)
            ctx.core.report('project-tasks/unarchived', {
                sessionId, text: `任务 ${taskId} 的会话归档失败（${detail}）。${WORKTREE_NOTE}`,
                data: { taskId, detail },
            })
            return result({ status: 'failed', reason: 'archive-error', detail })
        }
    }

    function archiveIssue(result) {
        const reason = { activity: '执行方还有活动', 'session-active': 'Host 拒绝归档活动中的会话',
            'unsettled-waits': '还有没了结的等待', 'pending-input': result.detail?.inboxUnreadable ?? '还有没进模型的输入',
            'session-missing': '会话不存在', 'archive-error': '归档失败' }[result.reason]
        return `${reason}（${typeof result.detail === 'string' ? result.detail : JSON.stringify(result.detail)}）`
    }

    async function archiveInBackground(taskId, isCurrent) {
        await open()
        const result = await archiveTerminal(taskId, isCurrent)
        if (!closed && result?.status === 'deferred') {
            ctx.core.report('project-tasks/archive-deferred', {
                sessionId: readTask(taskId).sessionId,
                text: `任务 ${taskId} 暂未归档：${archiveIssue(result)}。${WORKTREE_NOTE}`,
                data: { taskId, ...result },
            })
        }
        return result
    }

    async function deliverArchiveNotice(target, key, text) {
        const result = await ctx.core.deliver(target, { key, text, source: { kind: ARCHIVE_SOURCE }, speaker: SPEAKER })
        if (!PLACED.includes(result.status)) throw new TaskError(`归档报告没有交给 ${target}：${result.reason ?? result.status}`)
    }

    function archiveWarning(error) {
        ctx.logger.warn(`project-tasks-framework: ${describeError(error)}`)
    }

    function clearArchiveRecheck(taskId) {
        for (const handle of archiveRechecks.get(taskId) ?? []) clearTimeout(handle)
        archiveRechecks.delete(taskId)
    }

    function scheduleArchiveRecheck(taskId, result) {
        if (closed || !needsArchiveRecheck(result) || archiveRechecks.has(taskId)) return
        const handles = []
        archiveRechecks.set(taskId, handles)
        for (const [index, delay] of ARCHIVE_RECHECK_DELAYS.entries()) {
            const handle = setTimeout(() => {
                if (closed) return
                serial(taskId, async () => {
                    // 定时器已入队时，轮末等其他路径仍可能先归档并撤掉这份安排。
                    if (closed || archiveRechecks.get(taskId) !== handles) return
                    const result = await archiveInBackground(taskId)
                    if (closed || archiveRechecks.get(taskId) !== handles || index !== ARCHIVE_RECHECK_DELAYS.length - 1) return
                    clearArchiveRecheck(taskId)
                    if (result?.status !== 'deferred' && result?.status !== 'failed') return
                    const task = readTask(taskId)
                    const decision = task.state === 'accepted' ? '验收' : '取消'
                    await deliverArchiveNotice(originTargetOf(task.originId), `${taskId}-r${latest(task).round}-${task.state}-archive`,
                        `任务 ${taskId} ${decision}后复查仍未归档：${archiveIssue(result)}。${WORKTREE_NOTE}`)
                }).catch(archiveWarning)
            }, delay)
            handles.push(handle)
            handle.unref?.()
        }
    }

    async function archiveAfterReview(taskId) {
        const result = await archiveTerminal(taskId)
        scheduleArchiveRecheck(taskId, result)
        return result
    }

    async function migrateArchives(isCurrent) {
        const migration = archiveMigration
        migration.started = true
        for (const { taskId } of allTasks().filter(isTerminal)) {
            if (!isCurrent()) return
            if (migration.scanned.has(taskId)) continue
            await serial(taskId, async () => {
                if (!isCurrent()) return
                const result = await archiveInBackground(taskId, isCurrent)
                // 旧注入被打断的任务留给新扫描；Host 的成功、暂缓和 missing 仍然入账。
                if (result === ARCHIVE_INTERRUPTED) return
                migration.scanned.add(taskId)
                if (result?.status === 'archived' && !result.alreadyArchived) migration.archived++
                if (result?.status === 'deferred') migration.skipped.push(taskId)
                if (result?.status === 'failed') migration.failed.push(taskId)
            })
        }
        if (!isCurrent()) return
        migration.done = true
        const { archived, skipped, failed, key } = migration
        if (archived === 0 && skipped.length === 0 && failed.length === 0) return
        const listIds = ids => ids.length > 0 ? `（${ids.join('、')}）` : ''
        await deliverArchiveNotice('hub', key,
            `项目任务会话归档核对：归档 ${archived} 个，因仍有活动、等待或待处理输入跳过 ${skipped.length} 个${listIds(skipped)}，失败 ${failed.length} 个${listIds(failed)}。${WORKTREE_NOTE}`)
    }

    /* ------------------------------ 工具主体 ------------------------------ */

    /** 项目概述：默认只给文件名、更新时间与长度，正文要 `overview: true` 才给（省上下文）。 */
    function overviewView(overview, full) {
        if (overview === null || full) return overview
        return { file: overview.file, updatedAt: overview.updatedAt, totalCharacters: overview.totalCharacters }
    }

    async function listProjects({ overview = false } = {}) {
        const registry = service('workspaceRegistry')
        const archived = new Set(registry.archivedSessionIds.map(String))
        const { items } = await sessionController().list({}, AbortSignal.timeout(20_000))
        const summaries = new Map(items.map(item => [String(item.sessionId), item]))
        const tasks = allTasks()
        const notes = notesService()
        const projects = await Promise.all(registry.list().map(async (workspace) => {
            const own = tasks.filter(task => task.workspaceId === String(workspace.id))
            const counts = Object.fromEntries(STATES.map(state => [state, own.filter(task => task.state === state).length]))
            const sessions = workspace.sessionIds.map(String).filter(id => !archived.has(id)).map((id) => {
                const summary = summaries.get(id)
                return {
                    sessionId: id,
                    title: summary?.projections?.values?.title ?? null,
                    running: summary?.running ?? false,
                    updatedAt: summary?.updatedAt ?? null,
                    taskId: taskIdOfSession(id) ?? null,
                }
            })
            return {
                workspaceId: String(workspace.id),
                title: workspace.title,
                path: workspace.path,
                overview: overviewView(await overviewOf(workspace.path), overview === true),
                notesBook: notes === null ? null : notes.projectBook(String(workspace.id)),
                sessions,
                tasks: counts,
            }
        }))
        return { projects }
    }

    /**
     * 项目会话的编号：按创建时核心登记的 worker + 项目会话标签认，标题只用于显示。
     * 扫得慢、扫失败时这期间按默认档；Agent SDK 执行方每一轮前重取档位，扫出来以后下一轮就对了。
     */
    const projectSessionIds = new Set()
    const isProjectSession = id => ctx.core.sessions.roleOf(id) === 'worker' && ctx.core.sessions.labelOf(id) === '项目会话'
    const activeProjectSession = (workspace, archived) => (workspace?.sessionIds ?? []).map(String)
        .find(id => !archived.has(id) && isProjectSession(id)) ?? null
    const overviewOwnerSession = (workspace, archived) => {
        const ids = (workspace?.sessionIds ?? []).map(String).filter(id => !archived.has(id))
        const project = ids.find(isProjectSession)
        if (project !== undefined) return project
        const migrated = ids.filter(id => ctx.core.sessions.roleOf(id) === 'worker' && ctx.core.sessions.labelOf(id) === '迁移')
        return migrated.length === 1 ? migrated[0] : null
    }
    async function scanProjectOverviews() {
        const registry = ctx.get('workspaceRegistry')
        const archived = new Set((registry?.archivedSessionIds ?? []).map(String))
        const candidates = []
        const unreadableRoots = []
        for (const workspace of registry?.list() ?? []) {
            const ownerSessionId = overviewOwnerSession(workspace, archived)
            const ownerLabel = `${workspace.title}·项目会话`
            let workspaceReadable = true
            try {
                await (await opendir(workspace.path)).close()
            } catch {
                workspaceReadable = false
                unreadableRoots.push(workspace.path)
            }
            for (const file of config.overviewFiles) {
                const path = join(workspace.path, file)
                const candidate = { categoryId: 'project.overview', path, label: file, ownerSessionId, ownerLabel }
                if (!workspaceReadable) {
                    candidates.push({ ...candidate, status: 'unreadable' })
                    continue
                }
                try {
                    if ((await stat(path)).isFile()) {
                        candidates.push(candidate)
                        break
                    }
                    candidates.push({ ...candidate, status: 'unreadable' })
                } catch (error) {
                    candidates.push({ ...candidate, status: error?.code === 'ENOENT' ? 'missing' : 'unreadable' })
                }
            }
        }
        return { candidates, unreadableRoots }
    }
    let projectSessionsScan
    function scanProjectSessions() {
        projectSessionsScan ??= (async () => {
            const workspaces = ctx.get('workspaceRegistry')?.list?.() ?? []
            // 还没有项目（或项目登记处还没装好）：不记成扫过，下次再扫。
            if (workspaces.length === 0) {
                projectSessionsScan = undefined
                return
            }
            for (const workspace of workspaces) {
                for (const id of (workspace.sessionIds ?? []).map(String)) if (isProjectSession(id)) projectSessionIds.add(id)
            }
        })().catch((error) => {
            // 下次再扫；这期间项目会话用核心的默认档。
            projectSessionsScan = undefined
            ctx.core.report('project-tasks/project-sessions-scan-failed', { text: `没扫出项目会话（${describeError(error)}），推理强度先按默认档` })
        })
        return projectSessionsScan
    }
    // 设置通知按项目串行，保持快速 set/clear 的次序；只给长期项目会话登记待换，不动已派任务。
    ctx.core.settings.onChange('project-tasks.model', event => serial(`project-model:${event.id}`, async () => {
        const target = event.value ?? pluginDefaultModel
        const registry = ctx.get('workspaceRegistry')
        const workspace = registry?.get(event.id)
        const archived = new Set((registry?.archivedSessionIds ?? []).map(String))
        const ids = (workspace?.sessionIds ?? []).map(String).filter(id => !archived.has(id) && isProjectSession(id))
        if (ids.length === 0) {
            ctx.core.report('project-tasks/project-session-unidentified', { text: `项目 ${event.id} 的长期会话没有稳定身份或已不在登记中，模型变更未传给长期会话`, data: { workspaceId: event.id } })
            return
        }
        const source = `project-tasks.model:${event.id}`
        for (const id of ids) {
            projectSessionIds.add(id)
            if (target === '') await ctx.core.models.cancelNext(id, { by: SPEAKER, source })
            else await ctx.core.models.scheduleNext(id, target, { by: SPEAKER, source })
        }
    }))
    // 推理强度：任务会话按 taskEffort，项目会话按 projectEffort；项目里别的会话（持续工作等）不管。
    ctx.core.effort.declare(async (sessionId) => {
        const id = String(sessionId)
        if (taskIdOfSession(id) !== undefined) return config.taskEffort
        if (ctx.core.sessions.roleOf(id) !== 'worker') return undefined
        await scanProjectSessions()
        return projectSessionIds.has(id) ? config.projectEffort : undefined
    })

    /**
     * 项目的长期会话「<项目>·项目会话」：项目群接的、任务进度发往的就是它。没有（或都已归档）时在项目下新建、命名，有项目或插件默认时选好模型。
     */
    async function ensureProjectSession(workspaceId, projectTitle) {
        const registry = ctx.get('workspaceRegistry')
        const workspace = typeof registry?.get === 'function' ? registry.get(workspaceId) : undefined
        const archived = new Set((registry?.archivedSessionIds ?? []).map(String))
        const name = `${projectTitle}·项目会话`
        const controller = sessionController()
        const found = activeProjectSession(workspace, archived)
        if (found !== null) {
            projectSessionIds.add(found)
            void checkResources(found)
            return { sessionId: found, created: false }
        }
        const { value } = await ctx.core.settings.resolveProject(workspaceId, 'project-tasks.model')
        const selection = value === null ? null : await validateModel(value)
        const sessionId = `session-${randomUUID()}`
        preparingResources.add(sessionId)
        try {
            await controller.create({ workspaceId, sessionId })
            // 项目会话和任务会话在权限表里是同一列，所以项目里的会话也登记成 worker。
            await markWorker(sessionId, '项目会话')
            projectSessionIds.add(sessionId)
            if (selection !== null) {
                const agent = await requireAgent(sessionId)
                await selectWithEffort(agent, sessionId, selection.provider, selection.model)
            }
            await controller.rename({ sessionId, title: name })
        } finally {
            preparingResources.delete(sessionId)
        }
        void checkResources(sessionId)
        return { sessionId, created: true }
    }

    /** 替会话选模型时带上按场景的推理强度（模型不支持推理强度时不带）。角色和项目会话要先登记好，档位才对。 */
    async function selectWithEffort(agent, sessionId, provider, model) {
        const reasoningEffort = await ctx.core.effort.pick(sessionId, { provider, model })
        agent.model.select({ provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } })
    }

    /**
     * 注册一个新项目：目录已登记为项目时直接返回它，不重复建、不改名。目录不存在时只在明确要求时新建。
     * 两种情况都保证项目有一个长期的项目会话（早先登记、还没有项目会话的，这时补上）。
     */
    async function createProject(exec, args) {
        callerOf(exec, canRegisterProject, '只有中枢能注册项目')
        const title = String(args.name ?? '').trim()
        const directory = String(args.directory ?? '').trim()
        if (title === '' || directory === '') throw new TaskError('name 与 directory 不能为空')
        if (!isAbsolute(directory)) throw new TaskError(`directory 必须是本机绝对路径：${directory}`)
        const info = await stat(directory).catch(() => null)
        if (info === null) {
            if (args.createDirectory !== true) {
                throw new TaskError(`目录 ${directory} 不存在；确实要新建这个目录时传 createDirectory: true`)
            }
            await mkdir(directory, { recursive: true })
        } else if (!info.isDirectory()) {
            throw new TaskError(`${directory} 不是目录`)
        }
        const controller = service('workspaceController')
        let { workspace, created } = await controller.create({ path: directory })
        if (created && workspace.title !== title) {
            try {
                ({ workspace } = await controller.rename({ workspaceId: workspace.workspaceId, title }))
            } catch (error) {
                throw new TaskError(`项目已按目录名「${workspace.title}」注册（${workspace.workspaceId}），改名为「${title}」失败：${describeError(error)}`)
            }
        }
        const projectSession = await ensureProjectSession(String(workspace.workspaceId), workspace.title)
        return {
            workspaceId: String(workspace.workspaceId),
            title: workspace.title,
            path: workspace.path,
            created,
            projectSession: { sessionId: projectSession.sessionId, title: `${workspace.title}·项目会话`, created: projectSession.created },
            next: created
                ? `项目已注册。可以用 assistant_task_dispatch 给它派任务，比如先通读目录、写一份 ${config.overviewFiles[0]}。`
                : '这个目录早已注册为项目，没有重复建；用 assistant_project_list 查看它的概述与会话。',
        }
    }

    async function dispatch(exec, args) {
        const who = callerOf(exec, canManageTasks)
        const originId = who.sessionId
        const callId = String(exec.callId ?? '')
        if (callId === '') throw new TaskError('缺少工具调用编号')
        const title = String(args.title ?? '').trim()
        const instructions = String(args.instructions ?? '').trim()
        if (title === '' || instructions === '') throw new TaskError('title 与 instructions 不能为空')
        const deliverables = (args.deliverables ?? []).map(item => String(item).trim()).filter(item => item !== '')
        const taskId = taskIdOf(originId, callId)
        await serial(taskId, async () => {
            const existing = readTask(taskId)
            if (existing !== undefined) {
                requireTaskWorkspace(who, existing.workspaceId)
                return
            }
            const workspace = service('workspaceRegistry').get(args.workspaceId)
            if (workspace === undefined) throw new TaskError(`没有项目 ${args.workspaceId}；用 assistant_project_list 查看已注册的项目`)
            const workspaceId = String(workspace.id)
            requireTaskWorkspace(who, workspaceId)
            // 任务会话尚未创建，只按项目解析；每次新派任务现取有效默认。
            const { value: defaultModel } = await ctx.core.settings.resolveProject(workspaceId, 'project-tasks.model')
            const model = args.model ?? defaultModel
            const selection = model === null ? null : await validateModel(model)
            const modelReason = String(args.modelReason ?? '').trim()
            if (defaultModel !== null && model !== defaultModel && modelReason === '') throw new TaskError(`model 不是默认的 ${defaultModel}：要在 modelReason 里写为什么不用默认的`)
            const overview = await overviewOf(workspace.path)
            const base = {
                taskId,
                originId,
                callId,
                workspaceId,
                workspaceTitle: workspace.title,
                directory: workspace.path,
                overviewFile: overview?.file ?? config.overviewFiles[0],
                sessionId: sessionIdOf(taskId),
                title,
                instructions,
                deliverables,
                model: selection === null ? null : { ...selection, ...model !== defaultModel && modelReason !== '' ? { reason: modelReason } : {} },
                state: 'running',
                createdAt: now(),
            }
            const text = requestText(base, notesService() !== null)
            const message = messageOf(base, 1, undefined, text)
            await saveTask({
                ...base,
                rounds: [{
                    round: 1,
                    request: { id: String(message.id), text },
                    sentAt: null,
                    report: null,
                    notice: null,
                    review: null,
                }],
            })
            await sendRound(taskId)
        })
        const task = readTask(taskId)
        const parallel = allTasks().filter(other => other.workspaceId === task.workspaceId
            && other.taskId !== taskId && other.state === 'running')
        const notes = [
            ...parallel.length > 0 ? [`该项目还有 ${parallel.length} 项任务在进行，同时改同一批文件可能冲突`] : [],
            ...latest(task).sentAt === null && await quotaDeferred(task) ? ['额度用完了，委派先留着，恢复后自动发出'] : [],
        ]
        return {
            ...summaryOf(task),
            ...notes.length > 0 ? { note: notes.join('；') } : {},
        }
    }

    async function review(exec, args) {
        const who = callerOf(exec, canManageTasks)
        const callId = String(exec.callId ?? '')
        if (callId === '') throw new TaskError('缺少工具调用编号')
        const decision = args.decision
        if (!['accept', 'revise', 'cancel'].includes(decision)) throw new TaskError('decision 只能是 accept、revise 或 cancel')
        const feedback = String(args.feedback ?? '').trim()
        if (decision === 'revise' && feedback === '') throw new TaskError('返修需要写明 feedback')
        const taskId = requireTask(args.taskId).taskId
        return serial(taskId, async () => {
            const task = readTask(taskId)
            requireTaskWorkspace(who, task.workspaceId)
            const round = latest(task)
            if (task.rounds.some(item => item.review?.callId === callId || item.resumeCallId === callId)) {
                const archive = round.review?.callId === callId ? await archiveAfterReview(taskId) : null
                return { ...summaryOf(task), ...(archive && { archive }) }
            }
            const verdict = { decision, feedback, by: who.sessionId, callId, at: now() }
            if (decision === 'cancel') {
                if (isTerminal(task)) throw new TaskError(`任务已${task.state === 'accepted' ? '接受' : '取消'}`)
                ctx.agents.get(SessionId(task.sessionId))?.cancel({ kind: 'user' })
                const canceled = await saveTask({ ...withRound(task, { ...round, review: verdict }), state: 'canceled' })
                noticeProgress(canceled, latest(canceled), 'canceled', verdict.at)
                const archive = await archiveAfterReview(taskId)
                return { ...summaryOf(canceled), archive }
            }
            // 进行中的一轮可以改派：中止它，新要求等它结束后发出。
            const redirect = decision === 'revise' && task.state === 'running'
            const resume = decision === 'revise' && task.state === 'paused'
            if (task.state === 'paused' && !resume) {
                throw new TaskError('任务被内存守护暂停，请用 revise 接续，完成后再验收')
            }
            if (task.state !== 'reported' && !redirect && !resume && !(decision === 'revise' && task.state === 'accepted')) {
                throw new TaskError(task.state === 'running'
                    ? '这一轮还没有结束，等回报后再接受；要改要求就用 revise 改派'
                    : `任务已${task.state === 'accepted' ? '接受' : '取消'}`)
            }
            if (decision === 'accept') {
                const accepted = await saveTask({ ...withRound(task, { ...round, review: verdict }), state: 'accepted' })
                noticeProgress(accepted, latest(accepted), 'accepted', verdict.at)
                return { ...summaryOf(accepted), archive: await archiveAfterReview(taskId) }
            }
            return summaryOf(await reviseRound(task, verdict))
        })
    }

    /** 在任务自己的串行段内，为同一个会话开下一轮。 */
    async function reviseRound(task, verdict, { memoryResume = false } = {}) {
        const { taskId } = task
        const round = latest(task)
        const redirect = task.state === 'running'
        const resume = task.state === 'paused'
        if (task.state === 'accepted') {
            const registry = service('workspaceRegistry')
            if (isArchived(registry, task.sessionId)) {
                try {
                    await registry.unarchiveSession(SessionId(task.sessionId))
                } catch (error) {
                    throw new TaskError(`任务 ${taskId} 的会话取消归档失败：${describeError(error)}`)
                }
            }
        }
        if (redirect && round.sentAt !== null) {
            ctx.agents.get(SessionId(task.sessionId))?.cancel({ kind: 'user' })
        }
        if (!memoryResume && (redirect || resume) && round.sentAt !== null) reconcileLater(taskId, config.redirectWaitMs, { force: true })
        const next = round.round + 1
        const hasNotes = notesService() !== null
        const textForRound = resume ? resumeText : redirect ? redirectText : reviseText
        const text = textForRound(task, next, verdict.feedback, hasNotes)
        const message = messageOf(task, next, undefined, text)
        const reviewed = resume ? task : withRound(task, { ...round, review: redirect ? { ...verdict, interrupted: true } : verdict })
        await saveTask({
            ...reviewed,
            state: 'running',
            rounds: [
                ...reviewed.rounds,
                {
                    round: next,
                    request: { id: String(message.id), text },
                    sentAt: null, report: null, notice: null, review: null,
                    ...(resume ? { resumeCallId: verdict.callId } : {}),
                },
            ],
        })
        if (task.state === 'accepted') clearArchiveRecheck(taskId)
        if (!memoryResume) await sendRound(taskId)
        return readTask(taskId)
    }

    function summaryOf(task) {
        const round = latest(task)
        return {
            taskId: task.taskId,
            title: task.title,
            project: task.workspaceTitle,
            workspaceId: task.workspaceId,
            sessionId: task.sessionId,
            state: task.state,
            round: round.round,
            roundSent: round.sentAt !== null,
            reportOutcome: round.report?.outcome ?? null,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
        }
    }

    /** 一轮的完整内容。 */
    function roundView(round) {
        return {
            round: round.round,
            request: round.round === 1 ? null : clip(round.request.text, 2000),
            sent: round.sentAt !== null,
            ...(round.pausedByMemoryAt === undefined ? {} : { pausedByMemoryAt: round.pausedByMemoryAt }),
            report: round.report,
            noticeVia: round.notice?.via ?? null,
            noticeDelivered: round.notice?.state === 'delivered',
            review: round.review === null ? null : {
                decision: round.review.decision,
                feedback: round.review.feedback,
                at: round.review.at,
                ...round.review.interrupted ? { interrupted: true } : {},
            },
        }
    }

    /** 更早的一轮只给一行：轮次号、状态、报告的前 80 字；全文用 `round: <轮次>` 取。 */
    function roundLine(round) {
        const report = round.report === null ? '没有报告' : `报告开头：${clip(round.report.text, 80)}`
        return `- 第 ${round.round} 轮 · ${roundPhase(round)} · ${report}`
    }

    /**
     * 一项任务：最新一轮照全给，更早的每一轮一行；`round: <轮次>` 给那一轮的全的，`rounds: 'all'` 给全部轮次的全的。
     */
    function readTaskView(taskId, { round, rounds } = {}) {
        const task = requireTask(taskId)
        const views = task.rounds.map(item => roundView(item))
        let listed = views
        if (round !== undefined) {
            const picked = views.find(item => item.round === round)
            if (picked === undefined) throw new TaskError(`任务 ${task.taskId} 没有第 ${round} 轮`)
            listed = [picked]
        } else if (rounds !== 'all') {
            listed = [...task.rounds.slice(0, -1).map(item => roundLine(item)), views[views.length - 1]]
        }
        return {
            ...summaryOf(task),
            directory: task.directory,
            overviewFile: task.overviewFile,
            model: task.model,
            instructions: task.instructions,
            deliverables: task.deliverables,
            rounds: listed,
        }
    }

    /**
     * 在跑的任务（一轮已派出、还没回报）与任务会话最后一次活动的时间，供别的插件（例如看门狗一类的监视插件）只读查看。
     * 最后活动取任务会话最后一个事件的时间、这一轮发出的时间与任务记录更新时间中最晚的。
     */
    async function runningTasks() {
        await open()
        const found = []
        for (const task of allTasks().filter(item => item.state === 'running')) {
            const round = latest(task)
            const events = await readEvents(task.sessionId)
            const lastEventAt = events.reduce((last, event) => (typeof event?.time === 'number' && event.time > last ? event.time : last), 0)
            found.push({
                taskId: task.taskId,
                title: task.title,
                project: task.workspaceTitle,
                sessionId: task.sessionId,
                directory: task.directory,
                round: round.round,
                lastActivityAt: Math.max(lastEventAt, round.sentAt ?? 0, task.updatedAt),
            })
        }
        return found
    }

    async function memoryCandidates() {
        await open()
        return allTasks().filter(task => task.state === 'running').map(({ taskId, sessionId }) => ({ taskId, sessionId }))
    }

    async function pauseForMemory(taskId) {
        await open()
        return serial(taskId, async () => {
            const task = readTask(taskId)
            if (task?.state !== 'running') return false
            const sessionId = SessionId(task.sessionId)
            const agent = ctx.agents.get(sessionId)
            if (agent?.status !== 'running') return false
            const round = latest(task)
            if (round.sentAt === null) return false
            // 先落盘再中止，回合结束触发的核对排在这个串行段后面。
            await saveTask({ ...withRound(task, { ...round, pausedByMemoryAt: now() }), state: 'paused' })
            if (ctx.agents.get(sessionId) !== agent || agent.status !== 'running') {
                // 落盘期间可能已自然结束，还原任务，使原轮次照常交回报告。
                await table().put(taskId, task)
                return false
            }
            try {
                agent.cancel({ kind: 'hook', reason: '内存守护' }, { keepInbox: true })
            } catch (error) {
                await table().put(taskId, task)
                throw error
            }
            return { round: round.round }
        })
    }

    /** 接上指定的内存暂停。守护重试和人工接续核对沿用任务记录里的请求编号。 */
    async function resumeForMemory(taskId, text, pausedRound) {
        if (typeof text !== 'string' || text.trim() === '') throw new TaskError('任务接续需要说明从哪里继续')
        await open()
        return serial(taskId, async () => {
            let task = requireTask(taskId)
            const pauseIndex = task.rounds.findLastIndex(round => round.pausedByMemoryAt !== undefined
                && (pausedRound === undefined || round.round === pausedRound))
            if (pauseIndex === -1) throw new TaskError(`任务 ${taskId} 没有被内存守护暂停`)
            if (task.state === 'canceled') return { status: 'canceled' }
            let round = task.rounds[pauseIndex + 1]
            const callId = memoryResumeCall(task.rounds[pauseIndex].round)
            if (task.state === 'paused' && round === undefined) {
                task = await reviseRound(task, { feedback: text, callId }, { memoryResume: true })
                round = latest(task)
            } else if (round?.resumeCallId === undefined) {
                throw new TaskError(`任务 ${taskId} 没有可核对的接续轮`)
            }
            if (round.sentAt === null) {
                if (round !== latest(task)) return { status: 'superseded' }
                if (round.resumeCallId === callId) {
                    const rejected = await sendRound(taskId, { memoryResume: true })
                    if (rejected !== undefined) return rejected
                    round = latest(readTask(taskId))
                }
            }
            return round.sentAt === null ? { status: 'deferred' } : { status: 'sent', messageId: round.request.id }
        })
    }

    async function memoryResumeExit(taskId, requestId) {
        await open()
        const task = requireTask(taskId)
        if (isTerminal(task)) return task.state
        if (latest(task).request.id !== requestId) return 'superseded'
    }

    /* ------------------------------ 注册 ------------------------------ */

    const output = {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
    }
    const json = value => JSON.stringify(value, null, 1)
    const run = body => async (args, exec) => {
        await open()
        return json(await body(args ?? {}, exec))
    }

    // 读工具也给外部调用方；写工具按项目操作分配权限。
    const core = ctx.core
    const READ = { effect: 'read' }
    const REGISTER_PROJECT = { effect: 'write', allow: canRegisterProject }
    const MANAGE_TASKS = { effect: 'write', allow: canManageTasks }
    ctx.effect(() => core.sizeLimits.registerScanner('project-overview', scanProjectOverviews), 'project-tasks-framework: overview sizes')
    ctx.effect(() => core.declareSource(TASK_SOURCE, { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'project-tasks-framework: task source')
    ctx.effect(() => core.declareSource(ARCHIVE_SOURCE, { intent: 'prompt', annotate: true, speaker: SPEAKER }), 'project-tasks-framework: archive source')
    // 怎么派、怎么做任务，由本插件经会话开头段落交代（执行方的系统提示里不写）：装了才出现。
    ctx.effect(() => core.segment({
        name: 'project-tasks',
        order: 9_400,
        audience: 'opening',
        nativeTarget: 'section',
        text: async ({ sessionId }) => {
            const role = core.sessions.roleOf(String(sessionId))
            if (role === 'hub') return HUB_GUIDANCE
            if (role === 'duty' && dutyProjects.length > 0) {
                return `${DUTY_GUIDANCE}\n值班项目编号：${dutyProjects.join('、')}。`
            }
            if (role !== 'worker') return ''
            const guidance = notesService() === null ? WORKER_GUIDANCE
                : `${WORKER_GUIDANCE}\n项目的待办、进度、等用户定的事记在本项目的便签本里（assistant_note_write，不用填 book）；项目概述只写项目是什么、文件在哪、怎么跑、决定记录在哪。`
            const pointer = await cognitionPointer(String(sessionId))
            return pointer === null ? guidance : `${guidance}\n${pointer}`
        },
    }), 'project-tasks-framework: guidance segment')
    /**
     * 项目会话的项目认知指针：配了 `projectCognitionDir`、这是「<项目>·项目会话」、目录里有「<项目名>.md」时交回一句，
     * 否则为 null。任务会话不带（认知由项目会话和中枢维护）。项目名里有路径分隔符的不拼路径。
     */
    async function cognitionPointer(sessionId) {
        if (!config.projectCognitionDir) return null
        await scanProjectSessions()
        if (!projectSessionIds.has(sessionId)) return null
        const title = core.sessions.projectOf(sessionId)?.title
        if (typeof title !== 'string' || title === '' || /[\\/:*?"<>|]/.test(title)) return null
        const file = join(config.projectCognitionDir, `${title}.md`)
        const found = await stat(file).then(info => info.isFile(), () => false)
        return found ? `本项目的认知在 \`${file}\`：和用户讨论作品或方向时先读它，有了新的理解就改进去，怎么写见同目录的 README.md。` : null
    }
    // 交接文档里 〔task:编号〕 的现状由本包解析：交接那一刻和醒来那一轮各查一次再比对。旧核心没有 refs 就不登记。
    if (typeof core.refs?.register === 'function') {
        ctx.effect(() => core.refs.register('task', resolveTask), 'project-tasks-framework: task refs')
    }
    // 需求只来自本模块的策略；声明与形状校验由核心负责，缺项是可见降级，不拦派送。
    core.sessionPolicy.add((sessionId) => {
        if (core.sessions.roleOf(sessionId) !== 'worker' || core.sessions.projectOf(sessionId) === null) return undefined
        return { env: { ...config.workerEnv }, ...config.workerMemoryMB > 0 ? { memoryLimitMB: config.workerMemoryMB } : {} }
    })
    const published = new Map()
    const resourceGenerations = new Map()
    let resourcesClosed = false
    const resourceScope = id => core.sessions.roleOf(id) === 'worker' ? core.sessions.projectOf(id) : null
    const resourceInternal = error => {
        try {
            Promise.resolve(core.report('project-tasks/internal', { text: `项目会话资源检查失败（${describeError(error)}）` }))
                .catch(failed => ctx.logger.warn(`project-tasks-framework: 资源检查异常也未能报告：${describeError(failed)}`))
        } catch (failed) {
            ctx.logger.warn(`project-tasks-framework: 资源检查异常也未能报告：${describeError(failed)}`)
        }
    }
    function closeResourceItem(items, capability, previous) {
        core.report('project-tasks/no-resource-guard', { ...previous.detail, text: '此会话的该项资源缺口已关闭',
            data: { ...previous.detail.data, resolved: true } })
        items.delete(capability)
    }
    async function checkResources(sessionId) {
        const id = String(sessionId)
        if (resourcesClosed || preparingResources.has(id)) return
        const generation = (resourceGenerations.get(id) ?? 0) + 1
        resourceGenerations.set(id, generation)
        try {
            const scope = resourceScope(id)
            const resources = scope === null ? null : await core.executors.resourceGuardOf(id)
            if (resourcesClosed || preparingResources.has(id) || resourceGenerations.get(id) !== generation || resourceScope(id)?.id !== scope?.id) return
            const memory = config.workerMemoryMB
            const env = Object.entries(config.workerEnv).sort(([a], [b]) => a.localeCompare(b))
            const requirements = [
                ['processTreeMemoryLimit', memory > 0, `单棵进程树的提交内存上限（${memory} MB）`, memory],
                ['sessionMemoryLimit', memory > 0, `同会话多棵进程树共享内存总额（${memory} MB）`, memory],
                ['sessionEnv', env.length > 0, `本会话请求的环境变量原样落实（${env.map(([key]) => key).join('、')}）`, env],
            ]
            const items = published.get(id) ?? new Map()
            for (const [capability, required, description, fact] of requirements) {
                const previous = items.get(capability)
                if (resources === null || !required || resources[capability]) {
                    if (previous !== undefined) closeResourceItem(items, capability, previous)
                    continue
                }
                const executorId = resources.executorId
                const signature = JSON.stringify([executorId, fact])
                if (previous?.signature === signature) continue
                const identity = executorId === null ? '认不出本会话执行方，无法确认该项' : `执行方 ${executorId} 本次未声明可确认满足该项`
                const detail = { sessionId: id, text: `项目会话 ${id} 需要${description}；${identity}。`,
                    data: { subject: `${id}/${capability}`, executorId, capability, persistent: true } }
                core.report('project-tasks/no-resource-guard', detail)
                items.set(capability, { signature, detail })
                published.set(id, items)
            }
            if (items.size === 0) published.delete(id)
        } catch (error) {
            resourceInternal(error)
        }
    }
    function checkWorkerResources() {
        if (resourcesClosed) return Promise.resolve()
        // 持久角色投影足够，不调用上游全量 list 或项目会话扫描。
        return Promise.all([...new Set([...core.sessions.withRole('worker'), ...published.keys()])].map(checkResources))
    }
    ctx.effect(() => {
        const offRole = core.sessions.on('changed', ({ sessionId }) => { void checkResources(sessionId) })
        const offAgent = ctx.on('agent/created', ({ agent }) => { if (agent?.session?.id !== undefined) void checkResources(agent.session.id) })
        const offModel = ctx.on('session/event', (session, event) => {
            if (event?.type === 'model/selection') void checkResources(session.id)
        }, { global: true })
        const offTurn = core.hooks.on('turnStart', ({ sessionId }) => { void checkResources(sessionId); return {} }, { id: 'project-tasks-resource-observation' })
        Promise.resolve().then(() => ctx.get('loader')?.await()).then(checkWorkerResources).catch(resourceInternal)
        return () => {
            resourcesClosed = true
            offTurn(); offModel(); offAgent(); offRole()
            for (const items of published.values()) {
                for (const [capability, previous] of items) closeResourceItem(items, capability, previous)
            }
            published.clear()
            resourceGenerations.clear()
        }
    }, 'project-tasks-framework: resource observations')
    // 闲置交接：声明项目会话参与，什么时候、多大的线由上下文模块管。任务会话做完就收，不参与。
    ctx.inject(['context'], (sub) => {
        if (!config.projectIdleHandoff || typeof sub.context.idleHandoff?.declare !== 'function') return
        sub.effect(() => sub.context.idleHandoff.declare(async (sessionId) => {
            const id = String(sessionId)
            if (taskIdOfSession(id) !== undefined || ctx.core.sessions.roleOf(id) !== 'worker') return undefined
            await scanProjectSessions()
            return projectSessionIds.has(id) ? true : undefined
        }), 'project-tasks-framework: idle handoff')
    })
    // 后台思考醒来时告诉它去哪看各项目和任务。没装后台思考时这个注入一直不成，什么也不做。
    ctx.inject(['reflection'], (sub) => {
        const off = sub.reflection.contribute('项目任务', async () => [REFLECTION_FACT])
        sub.effect(() => off, 'project-tasks-framework: reflection facts')
    })
    // 两个前提都满足后才计时，留出 Watchdog 导入等待登记的时间。不装登记表就不扫。
    ctx.inject(['workspaceRegistry'], (sub) => {
        sub.effect(() => {
            let canceled = false, handle
            const isCurrent = () => !closed && !canceled
            const resume = async () => {
                if (!isCurrent() || archiveMigration.done) return
                try {
                    await open()
                    // 上一次注入可能还有一项在 Host 里，等它记完结果再从断点继续。
                    await archiveMigration.running
                    if (!isCurrent() || archiveMigration.done) return
                    archiveMigration.running = migrateArchives(isCurrent).catch(archiveWarning).finally(() => {
                        archiveMigration.running = null
                    })
                } catch (error) { archiveWarning(error) }
            }
            void startupReconciled.then(() => {
                if (!isCurrent() || archiveMigration.done) return
                if (archiveMigration.started) { void resume(); return }
                handle = setTimeout(resume, STARTUP_ARCHIVE_DELAY)
                handle.unref?.()
            })
            return () => { canceled = true; clearTimeout(handle) }
        }, 'project-tasks-framework: archive migration')
    })
    core.tool(defineTool({
        name: 'assistant_project_list',
        description: 'List every registered DSH project (Workspace): id, title, directory, its overview file (by default 项目概述.md) as file name, update time and length, its open sessions, and task counts by state. Pass overview: true to include the overview text itself. notesBook is the project\'s notes book for to-dos and progress (null when unavailable); use assistant_notes_search / assistant_notes_read to read it. Read-only.',
        parameters: {
            overview: { type: 'boolean', description: 'Include the text of each project overview. Default false: only its file name, update time and length.' },
        },
        output,
        execute: run(args => listProjects(args)),
    }), READ)
    core.tool(defineTool({
        name: 'assistant_project_create',
        description: 'Register a local directory as a new DSH project (Workspace) so tasks can be dispatched to it, and make sure it has its long-lived project session "<title>·项目会话" (created when missing — also for an already-registered project, so calling this again fixes a project without one; a QQ group can then be bound to that session). If the directory is already a project, that project is returned unchanged instead of creating a duplicate. A missing directory is an error unless createDirectory is true. Returns the project id, title, directory and whether it was newly created.',
        parameters: {
            name: { type: 'string', required: true, description: 'Project display name.' },
            directory: { type: 'string', required: true, description: 'Absolute local path of the project directory.' },
            createDirectory: { type: 'boolean', description: 'Create the directory (recursively) when it does not exist. Default false.' },
        },
        output,
        execute: run((args, exec) => createProject(exec, args)),
    }), REGISTER_PROJECT)
    core.tool(defineTool({
        name: 'assistant_task_dispatch',
        description: 'Dispatch a task to a project. A new session is created inside that project and works on it in the project directory; when its turn ends, its final reply comes back to the calling session as a 【项目任务回报】 for review with assistant_task_review. Retrying the same tool call does not dispatch twice. Avoid running two tasks that edit the same files of one project at the same time.',
        parameters: {
            workspaceId: { type: 'string', required: true, description: 'Project id from assistant_project_list.' },
            title: { type: 'string', required: true, description: 'Short task title, used as the task session name.' },
            instructions: { type: 'string', required: true, description: 'What to do, with enough context to work without asking the user.' },
            deliverables: { type: 'array', items: { type: 'string' }, description: 'Concrete acceptance criteria checked at review.' },
            model: { type: 'string', description: `Any model menu item as <provider>/<model>. Omit to use the project's project-tasks.model setting, falling back to the plugin default "${pluginDefaultModel}". If neither is set, leave model selection to the core new-session default or upstream default. Items not in the model menu are rejected with a shortened list of available choices.` },
            modelReason: { type: 'string', description: 'Required only when an effective project setting or plugin default exists and model differs from it: why this task should use a different model. Optional when neither default is set. Recorded with the task.' },
        },
        output,
        execute: run((args, exec) => dispatch(exec, args)),
    }), MANAGE_TASKS)
    core.tool(defineTool({
        name: 'assistant_task_status',
        description: 'Read project tasks. With taskId: one task (instructions, deliverables, the latest round with its complete report and review, and one line per earlier round with round number, state and the first 80 characters of the report); pass round: <number> for that round in full, or rounds: "all" for every round in full. '
            + 'Without taskId: the list of tasks, newest first; optional filters workspaceId and state (running, paused, reported, accepted, canceled). '
            + '"paused" means the memory guard paused the task. "reported" means the latest round has ended and awaits review.',
        parameters: {
            taskId: { type: 'string', description: 'Task id; omit to list.' },
            round: { type: 'integer', description: 'With taskId: return this round in full.' },
            rounds: { type: 'string', description: 'With taskId: "all" returns every round in full. Default gives only the latest round in full and one line per earlier round.' },
            workspaceId: { type: 'string', description: 'When listing: only tasks of this project.' },
            state: { type: 'string', description: 'When listing: only tasks in this state.' },
        },
        output,
        execute: run(args => (typeof args.taskId === 'string' && args.taskId !== ''
            ? readTaskView(args.taskId, { round: Number.isInteger(args.round) ? args.round : undefined, rounds: args.rounds })
            : {
                tasks: allTasks()
                    .filter(task => args.workspaceId === undefined || task.workspaceId === args.workspaceId)
                    .filter(task => args.state === undefined || task.state === args.state)
                    .sort((left, right) => right.createdAt - left.createdAt)
                    .map(summaryOf),
            })),
    }), READ)
    core.tool(defineTool({
        name: 'assistant_task_review',
        description: 'Review a project task. After its report arrives: "accept" closes it; "revise" sends feedback back into the same task session for another round (also allowed after accept). While a round is still running, "revise" redirects it: the round is interrupted and the feedback becomes the next round, so use it as soon as the user changes the requirements instead of waiting for the report. Use "revise" to resume a memory-paused task in its original session. "cancel" stops the task and interrupts a running round. Accept and cancel return the task session\'s archive result; active work, pending waits or queued inputs can defer archiving. Revising an accepted task unarchives its session first if needed. The executor\'s report and this review are stored separately.',
        parameters: {
            taskId: { type: 'string', required: true, description: 'Task id.' },
            decision: { type: 'string', required: true, description: '"accept", "revise" or "cancel".' },
            feedback: { type: 'string', description: 'Review notes; required for "revise" and sent to the task session verbatim.' },
        },
        output,
        execute: run((args, exec) => review(exec, args)),
    }), MANAGE_TASKS)

    ctx.effect(() => {
        // 任务会话一轮结束时收取报告；稍候再读，确保该回合的事件已经可见，读不到时再补一次。
        const off = ctx.on('session/event', (session, event) => {
            if (closed || event?.type !== 'turn/end') return
            const taskId = taskIdOfSession(session?.id === undefined ? undefined : String(session.id))
            if (taskId === undefined) return
            // 先入队再读状态：cancel 可能尚未落盘，但已占用这项任务的串行段。
            serial(taskId, async () => {
                const result = await archiveInBackground(taskId)
                scheduleArchiveRecheck(taskId, result)
            }).catch(archiveWarning)
            reconcileLater(taskId, 500)
            reconcileLater(taskId, 5_000)
        }, { global: true })

        // Host 重启后核对：补发未送出的请求、补收重启期间结束的回合、补交未送达的回报。
        timer = setTimeout(async () => {
            // 顺带先扫出项目会话：推理强度的声明要用，别等第一次开进程时才扫（核心等声明有时限）。
            void scanProjectSessions()
            try {
                await open()
                if (closed) return
                const ids = allTasks().filter(task => !isTerminal(task)).map(task => task.taskId)
                await Promise.all(ids.map(taskId => serial(taskId, () => {
                    if (!closed) return reconcile(taskId, { backfill: true })
                }).catch(error => {
                    ctx.logger.warn(`project-tasks-framework: ${taskId} 核对失败：${describeError(error)}`)
                })))
            } catch (error) {
                ctx.logger.warn(`project-tasks-framework: 启动核对失败：${describeError(error)}`)
            } finally { finishStartupReconcile() }
        }, config.reconcileDelayMs)
        timer.unref?.()

        return () => {
            closed = true
            clearTimeout(timer)
            finishStartupReconcile()
            for (const taskId of archiveRechecks.keys()) clearArchiveRecheck(taskId)
            off()
            return domain?.close?.()
        }
    }, 'project-tasks-framework')

    ctx.provide('assistantProjectTasks', { running: runningTasks, memoryCandidates, pauseForMemory, resumeForMemory, memoryResumeExit })
}
