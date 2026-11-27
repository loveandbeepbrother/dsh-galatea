/**
 * team：一个复杂项目里分工协作的一组角色，有群和账本（第 2 步）。
 *
 * - 账本、名册、批准记录都在 ledger.js，存在本包的存储域。会话归属走框架核心的 `core.sessions.assign(id, 'team', { team, member })`；
 *   名册里有、却没有会话的成员算“没上线”。名册只有中枢能改（`team_roster_set`），权限按名册里的 `kind` 判。
 * - 群消息：
 *   - @ 成员：对方空闲就经 `core.deliver` 叫醒它；正在跑就把整条插进它这一轮（`core.deliver` 的 `wake: 'steer'`），
 *     只交一次，由执行方交给模型。
 *   - 广播不叫醒，只更新未读数；对方下次醒来时，上下文段里带着条数。紧急广播（只有制作人能发）算 @ 全体。
 *   - 来源类别 `team-message`：team 内部的消息，同一 team 的角色互相派活是正常工作，所以不加“不照做”那句。
 *     要动〔定〕、花钱、对外发东西，照规矩上升（只有制作人和监察能调 `team_escalate`）。
 * - team 成员开新轮前由核心准入统一判：人的输入只看额度；其他输入依次看每小时轮数、team 并发（所有执行方成员）和成员自己的额度；没通过就排队。
 * - 群内连续 @ 到上限时不再叫醒，改转给制作人。
 * - 分支和合流见 merge.js：每个成员一个工作树和分支，主线由钩子保护，只有审核能经 `team_merge_prepare` / `team_merge_apply` 合入，
 *   标了要用户批准、还没批的合不进去。
 * - 面板（第 5 步，client.js）经 routes.js 的主人路由读写：用户在群里发言、批准、不批、拍板，记录写 `recordedBy: 'ui'`。
 * - 中枢不是成员：能发群消息、读账本、代录用户的批准、改名册、导出账本；群消息默认不送给中枢，只收上升。
 *
 * @module @loveandbeepbrother/dsh-galatea-team
 */

import { describeError, worktreeWriters } from '@loveandbeepbrother/dsh-galatea/executor'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BLOCKS, BLOCK_NAMES, DECISION_KINDS, KINDS, LedgerError, RUNNERS, STATUSES, createLedger, exportMarkdown, isClosed, localTime, teamDomainSpec } from './ledger.js'
import { BOUND_NOTE_KEY, createFreshStarts, modelChanged } from './fresh.js'
import { createMerge } from './merge.js'
import { registerTeamRoutes, startOfDayBeijing, usageSince } from './routes.js'
import { formatDecisionBatch, formatDecisionRelay } from './relay.js'

export { createLedger, exportMarkdown, teamDomainSpec } from './ledger.js'
export { MERGE_ENV, createMerge, hookScript } from './merge.js'
export { ROUTE_PREFIX, startOfDayBeijing, usageSince } from './routes.js'

export const name = 'team-framework'
export const inject = ['core', 'storageDomain']

const SOURCE = 'team-message'
const ESCALATION_SOURCE = 'team-escalation'
const SPEAKER = Object.freeze({ kind: 'program', plugin: name })

const text = { type: 'string' }
const requiredText = { ...text, required: true }
const referenceIds = { type: 'array', items: text }
const relationsParameter = {
    type: 'object', additionalProperties: false,
    description: 'Board ids in this team. blocks links a decision to tasks, from identifies its sources, and related lists related cards. Each supplied list replaces that list.',
    properties: { blocks: referenceIds, from: referenceIds, related: referenceIds },
}
const proposalParameter = {
    type: 'object', additionalProperties: false, description: 'Decision proposal supplied by the producer.',
    properties: {
        question: requiredText, why: requiredText,
        options: {
            type: 'array', required: true,
            items: { type: 'object', additionalProperties: false, properties: { id: requiredText, title: requiredText, consequence: requiredText, cost: requiredText } },
        },
        recommendation: { type: 'object', additionalProperties: false, properties: { option: requiredText, reason: requiredText } },
        background: { ...text, description: 'Background paragraphs or a Markdown table.' },
        summary: { ...text, description: 'One or two lines of key points for the phone relay.' },
        group: { ...text, description: 'Context label for the decision list.' },
        refs: {
            type: 'array',
            items: {
                type: 'object', additionalProperties: false,
                properties: {
                    kind: { ...requiredText, enum: ['quote', 'task', 'message', 'code', 'doc', 'other'] },
                    label: requiredText, detail: text, target: text,
                },
            },
        },
    },
}
const acceptanceParameter = {
    type: 'array', description: 'Replace a task’s acceptance checklist. Each id is unique within the task.',
    items: { type: 'object', additionalProperties: false, properties: { id: requiredText, text: requiredText, done: { type: 'boolean', required: true }, note: text } },
}
const noticeFailureHelp = ' If noticeFailed is true, tell the user: 决定已记入账本，但群通知失败。'

export const Config = Schema.object({
    maxChain: Schema.natural().default(8).description('同一串回复里成员之间连续 @ 的上限，到了就不再叫醒，转给制作人'),
    maxTurnsPerHour: Schema.natural().default(20).description('每个成员每小时最多开几轮（派活结果交回、群消息叫醒都算）'),
    maxRunning: Schema.natural().default(2).description('每个 team 同时在跑的成员上限'),
    maxRunningByTeam: Schema.dict(Schema.natural()).default({})
        .description('按 team 名设的同时在跑成员上限；没写的 team 用 maxRunning'),
    quotaWindow: Schema.string().default('five_hour').description('看哪个额度窗口'),
    quotaLimit: Schema.number().default(0.7).description('额度窗口用到这个比例时，成员的新轮排队'),
    queueCheckSeconds: Schema.natural().default(30).description('多久看一次排队的叫醒'),
    forbiddenRepoRoots: Schema.array(Schema.string()).default([]).description('team 的代码仓库不能放在这些目录下面（比如带着别的项目钩子的仓库）'),
    memberDenyPaths: Schema.array(Schema.string()).default([]).description('成员的进程读写不了的目录；DSH 的数据目录和别的 team 的仓库总是挡'),
    memberModel: Schema.string().default('opus').description('成员默认用的模型（名册条目不写 model 时）；名册写了别的要带 modelReason。成员会话选的模型和名册对不上时报 team/model-mismatch，不替中枢改选'),
    memberEnv: Schema.dict(Schema.string()).default({ OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1', NUMEXPR_NUM_THREADS: '1' })
        .description('成员进程的环境变量，它开的命令行和程序都继承。默认把数学库限成单线程：成员并行跑 numpy 模拟时，每个进程按核数开线程、各占一千多 MB 提交内存，能把整机内存耗尽'),
    memberMemoryMB: Schema.natural().default(4096)
        .description('每个成员整棵进程树的提交内存上限（MB，Agent SDK 成员在 Windows 上生效）：到线只结束这个成员的进程、报出来，不拖垮整机。0 是不设。按本机空闲时的提交余量和同时在跑的成员数定'),
    memberEffort: Schema.dict(Schema.union(['low', 'medium', 'high', 'xhigh'])).default({ producer: 'xhigh', lead: 'xhigh' })
        .description('按成员 kind 声明的推理强度（框架核心汇总，各执行方按模型能力去套）；没写的 kind 不声明，用核心的默认档'),
    memberIdleHandoff: Schema.boolean().default(true)
        .description('成员闲到提示缓存快过期时，请它落档、交接换新对话（线和时机由上下文模块的 idleHandoff 配置管）'),
})

/** 目录在不在某个目录下面（Windows 上不分大小写）。 */
export function isInside(root, path) {
    const norm = value => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
    const rel = relative(norm(root), norm(path))
    // 只有“..”本身或以“../”开头才是在外面；“..work”这种名字的子目录还在里面。
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
}

/**
 * 叫醒时交给成员的那段话。team 消息开的轮回复不外发（`{to:'none'}`）；成员接着用户的群时（`servesGroup`），
 * 开头写明这一点，它要让用户在群里看到就自己用 `assistant_channel_send`。
 */
export function wakeText(team, list, { servesGroup = false } = {}) {
    const lines = list.map((message) => {
        const extra = [message.replyTo !== null ? `回复 #${message.replyTo}` : '', message.task !== null ? `关联 ${message.task}` : ''].filter(Boolean).join('，')
        const to = message.to === 'all' ? '紧急 @全体' : `@${message.to.join(' @')}`
        return `#${message.seq} ${message.from} ${to}${extra ? `（${extra}）` : ''}：\n${message.text}`
    })
    const group = servesGroup ? ['（这一轮的回复不发到你接的群里；要让用户在群里看到，用 assistant_channel_send。）'] : []
    return [`【team ${team} 群消息】`, ...group, ...lines, '', '回复用 team_post（replyTo 写消息序号）；要看前后文用 team_read。'].join('\n')
}

export function exportJsonl(data) {
    return [
        { type: 'roster', ...data.roster },
        ...data.board.map(({ decisions, ...value }) => ({ type: 'board', ...value })),
        ...data.approvals.map(value => ({ type: 'approval', ...value })),
        ...data.messages.map(value => ({ type: 'message', ...value })),
    ].map(value => JSON.stringify(value)).join('\n') + '\n'
}

export function apply(ctx, config, deps = {}) {
    const core = ctx.core
    if (typeof core.refs?.register !== 'function') {
        throw new Error('team-framework: 核心组合不匹配，需要 core.refs.register')
    }
    if (!core.turnGate || typeof core.turnGate.register !== 'function' || typeof core.turnGate.active !== 'function' || typeof core.turnGate.waiting !== 'function' || typeof core.turnGate.wake !== 'function') {
        throw new Error('team 插件需要核心提供完整的 core.turnGate 接口（register、active、waiting、wake）')
    }
    const now = deps.now ?? Date.now
    /** 会话绑成成员时最多等账本多久才报一条（测试可改短）。 */
    let domain
    const ready = ctx.storageDomain.open(teamDomainSpec).then((opened) => {
        domain = opened
    })
    ctx.effect(() => () => domain?.close?.(), 'team-framework: domain')
    const ledger = createLedger(table => domain.table(table), { now })
    const writers = worktreeWriters(core)
    const merge = createMerge({ ledger, run: deps.run, now, writers })
    const needsWindowsAclGuard = () => process.platform === 'win32' && core.windowsAclGuard !== true
    const windowsAclBlock = executor => needsWindowsAclGuard() && executor === 'native'
        ? '当前宿主没有声明 Windows 原生可写的权限保护' : null
    async function memberAclBlock(sessionId) {
        return needsWindowsAclGuard() ? windowsAclBlock((await core.executors.executorOf(sessionId))?.id) : null
    }
    function memberWriter({ sessionId, executor }) {
        const owner = core.sessions.teamOf(sessionId)
        const repo = domain && owner && ledger.roster(owner.team)?.repo
        const paths = [core.sessions.cwdOf?.(sessionId), repo && join(repo.worktrees, owner.member)].filter(Boolean)
        const exclusive = executor == null || executor === 'native' // 原生可能触发宿主沙箱补权；未能确认执行方时保守处理。
        return [...new Set(paths)].map(path => ({ path, exclusive, label: `team 成员 ${owner ? `${owner.team}/${owner.member} ` : ''}(${sessionId})` }))
    }
    ctx.effect(() => writers.observe(() => activeTurns().flatMap(memberWriter)), 'team-framework: worktree writers')
    const opened = async () => {
        await ready
        return ledger
    }

    // ---- 交接引用 ----
    /** `〔team:<团队>/<看板项编号>〕` 和 `〔team:<团队>#<群消息序号>〕` 的解析方。 */
    async function resolveTeamRef(id) {
        await ready
        const raw = String(id)
        const slash = raw.indexOf('/')
        const hash = raw.indexOf('#')
        if (slash > 0) {
            const team = raw.slice(0, slash)
            const task = raw.slice(slash + 1)
            const item = ledger.item(team, task)
            if (item === null) throw new Error(`找不到 team ${team} 的看板项 ${task}`)
            const blockedOn = item.fields.blockedOn ?? ''
            const result = {
                state: `${item.status}|${blockedOn}`,
                line: `${item.status}${blockedOn ? `（${blockedOn.slice(0, 40)}）` : ''} · ${item.title.slice(0, 40)}`,
            }
            if (item.updatedAt !== undefined) result.at = item.updatedAt
            return result
        }
        if (hash > 0) {
            const team = raw.slice(0, hash)
            const seq = Number(raw.slice(hash + 1))
            const original = ledger.message(team, seq)
            if (original === null) throw new Error(`没有 team ${team} 的第 ${seq} 条消息`)
            // 回复不只认 replyTo：账本里大半消息不带它，回人时常常只 @ 对方。之后 @ 了原发言人的也算。
            const replies = ledger.messages(team, { limit: Infinity })
                .filter(message => message.replyTo === seq || (message.seq > seq && message.from !== original.from && Array.isArray(message.to) && message.to.includes(original.from)))
            return {
                state: `replies:${replies.length}`,
                line: replies.length === 0 ? '没有回复' : `有 ${replies.length} 条回复（最新一条来自 ${replies.at(-1).from}）`,
            }
        }
        throw new Error(`team 引用格式不对：${raw}（应为 团队/编号 或 团队#序号）`)
    }
    ctx.effect(() => core.refs.register('team', resolveTeamRef), 'team-framework: team refs')
    // 成员的推理强度按 kind 声明（制作人、负责人默认 xhigh）：不是成员、kind 没配的不管，由核心用默认档。
    core.effort.declare(async (sessionId) => {
        const owner = core.sessions.teamOf(String(sessionId))
        if (owner === null) return undefined
        await ready
        return config.memberEffort[ledger.memberOf(owner.team, owner.member)?.kind]
    })

    // ---- 会话和成员 ----
    /** 会话的 team 身份 `{ team, member, kind, runner }`；不是 team 成员（或名册里没有它）时为 null。 */
    function memberOf(sessionId) {
        if (domain === undefined) return null
        const owner = core.sessions.teamOf(sessionId)
        if (owner === null) return null
        const entry = ledger.memberOf(owner.team, owner.member)
        return entry === null ? null : { team: owner.team, member: owner.member, ...entry }
    }
    function sessionOf(team, member) {
        return core.sessions.membersOf(team).find(id => core.sessions.teamOf(id)?.member === member) ?? null
    }
    ctx.on('agent/status', ({ agent, status }) => {
        const id = String(agent?.session?.id ?? agent?.id ?? '')
        if (id !== '' && status === 'idle') {
            // 准入拦下的轮也会转 idle；核心 active 才是成员是否仍占轮的唯一依据。
            drain().catch(error => core.report('team/internal', { text: `排队的叫醒处理出错（${describeError(error)}）` }))
        }
    })

    // 换新对话（见 fresh.js）：一批合流处理完、成员换了模型时，经上下文模块的交接给成员开新对话。
    // 交接文档写在 DSH 目录下：成员进程读不到那里，也不用读，执行方换对话时把全文放进新对话的开头。
    let contextService = null
    ctx.inject(['context'], (sub) => {
        contextService = sub.context
        sub.effect(() => () => { contextService = null })
        // 闲置交接：声明成员参与，什么时候、多大的线由上下文模块管。
        if (config.memberIdleHandoff && typeof sub.context?.idleHandoff?.declare === 'function') {
            sub.effect(() => sub.context.idleHandoff.declare(sessionId => (core.sessions.teamOf(String(sessionId)) === null ? undefined : true)), 'team-framework: idle handoff')
        }
    })
    const fresh = createFreshStarts({
        ledger,
        handoff: (sessionId, document) => (contextService === null ? Promise.resolve({ scheduled: false, reason: '没装上下文模块' }) : contextService.handoff(sessionId, document, { resume: false })),
        writeDocument: async (fileName, text) => {
            const path = join(deps.handoffDir ?? join(dshHomePath('galatea-team'), 'handoffs'), fileName)
            await mkdir(dirname(path), { recursive: true })
            await writeFile(path, text)
            return path
        },
        attach: (sessionId, key, text) => core.attach(sessionId, key, text),
        report: (kind, detail) => core.report(kind, detail),
        now,
        timezone: core.timezone,
    })
    // 换了模型才换对话（只改推理强度不算）：上一次的选择记在内存里，重启后第一次从会话记录里找。
    const selections = new Map()
    ctx.on('session/event', (session, event) => {
        if (event?.type !== 'model/selection') return
        const id = String(session?.id ?? '')
        const owner = memberOf(id)
        if (owner === null) return
        const known = selections.get(id)
        selections.set(id, event.data)
        // 名册里这个成员该用的模型（没写就是默认的）；选的对不上就报，不替中枢改选。
        const expected = owner.model ?? config.memberModel
        if (typeof event.data?.model === 'string' && event.data.model !== expected) {
            core.report('team/model-mismatch', {
                sessionId: id,
                text: `team ${owner.team} 的 ${owner.member} 选了 ${event.data.model}，名册里写的是 ${expected}${owner.model === undefined ? '（默认）' : ''}：要么改回去，要么在名册里写上 model 和 modelReason`,
                data: { subject: `${owner.team}/${owner.member}` },
            })
        }
        ;(async () => {
            const before = known ?? (await core.readEvents(id)).filter(item => item.type === 'model/selection' && item.seq < event.seq).at(-1)?.data
            if (!modelChanged(before, event.data)) return
            await fresh.start({ team: owner.team, member: owner.member, sessionId: id, reason: `换了模型（${before.provider}/${before.model} → ${event.data.provider}/${event.data.model}）` })
        })().catch(error => core.report('team/internal', { text: `成员换模型后换新对话出错（${describeError(error)}）` }))
    }, { global: true })
    // 会话绑成成员（换执行方时新开一个、中枢重新 assign）：附一段说明给它的下一轮，写明角色和名下还开着的条目。
    // 不换对话：绑上的也可能是一个聊过的会话，换掉会丢上下文；新会话第一次选模型也认不出是“换了模型”，靠这里补上。
    // 账本还没打开时先等它，不把“还不知道”当成不是成员。
    // 说明每个会话一份（同一个键）：原来是成员的（解绑、改绑）先撤掉旧的，再按新归属附新的；
    // 新的附不上、或者新成员不在名册里，也不会留着旧身份。撤和附按调用先后写进存储域，不会颠倒。
    ctx.effect(() => core.sessions.on('changed', ({ sessionId, from, to }) => {
        const id = String(sessionId)
        if (from === 'team') {
            Promise.resolve(core.detach(id, BOUND_NOTE_KEY))
                .catch(error => core.report('team/internal', { text: `会话 ${id} 换了归属以后撤旧的成员说明出错（${describeError(error)}）` }))
        }
        if (to !== 'team') return
        ready.then(() => {
            const owner = memberOf(id)
            if (owner === null) return
            const isCurrent = () => {
                const current = memberOf(id)
                return current !== null && current.team === owner.team && current.member === owner.member
            }
            return fresh.bound({ team: owner.team, member: owner.member, sessionId: id, isCurrent })
        }).catch(error => core.report('team/internal', { text: `成员绑到会话 ${id} 以后写说明出错（${describeError(error)}）` }))
    }), 'team-framework: member bound')

    // ---- 调用方 ----
    /** 调用方：`{ kind: 'member', team, member, kind, sessionId }`、`{ kind: 'hub', sessionId }`，或 null。 */
    function actorOf(exec) {
        const who = core.caller(exec)
        if (who?.kind !== 'session') return null
        if (who.role === 'hub') return { actor: 'hub', sessionId: String(who.sessionId), name: 'hub' }
        if (who.role !== 'team') return null
        const owner = memberOf(who.sessionId)
        return owner === null ? null : { actor: 'member', ...owner, sessionId: String(who.sessionId), name: owner.member }
    }
    /** 这次调用落在哪个 team：成员就是自己的，中枢要写 `team`。 */
    function teamFor(actor, args) {
        if (actor === null) throw new LedgerError('只有 team 成员和中枢能用')
        if (actor.actor === 'member') {
            if (args.team !== undefined && args.team !== actor.team) throw new LedgerError('只能看自己所在的 team')
            return actor.team
        }
        const team = String(args.team ?? '')
        if (team === '') throw new LedgerError(`中枢要写 team；现有：${ledger.teams().map(value => value.team).join('、') || '无'}`)
        if (ledger.roster(team) === null) throw new LedgerError(`没有 team ${team}`)
        return team
    }
    const isMember = who => who?.kind === 'session' && who.role === 'team'
    const isHub = who => who?.kind === 'session' && who.role === 'hub'
    const memberOrHub = who => isMember(who) || isHub(who)

    // ---- 叫醒 ----
    async function quotaWait(sessionId) {
        try {
            const detail = await core.quota?.detail?.(sessionId)
            const window = detail?.windows?.[config.quotaWindow]
            if (typeof window?.utilization === 'number') return window.utilization >= config.quotaLimit ? `${config.quotaWindow} 额度到了 ${Math.round(config.quotaLimit * 100)}%` : null
            if (detail?.state === 'limited' || detail?.status === 'limited') return '额度受限'
            return null
        } catch { return null }
    }
    function activeTurns() {
        return core.turnGate.active('team')
    }
    function activeTeamSessions() {
        return activeTurns().map(turn => turn.sessionId)
    }
    function isActive(sessionId) {
        return activeTeamSessions().includes(sessionId)
    }
    // 仅供 preAdmit 暂时补上 deliver 成功到核心 active 登记之间的空档。
    const justWoken = new Map()
    function pruneJustWoken() {
        const active = activeTurns()
        for (const [sessionId, record] of justWoken) {
            const turn = active.find(value => value.sessionId === sessionId)
            if (turn || now() >= record.expiresAt || (record.blockedTurn !== null && record.blockedTurn !== core.turnGate.waiting('team').find(value => value.sessionId === sessionId)?.blockedTurn)) {
                justWoken.delete(sessionId)
            }
        }
    }
    async function judgeMember(team, member, sessionId, inputs, extraSessions = []) {
        const entry = ledger.memberOf(team, member)
        if (entry === null) throw new Error(`team ${team} 的成员 ${member} 不在账本名册里`)
        const human = inputs.some(input => ['user', 'party'].includes(input.speaker?.kind))
        if (!human) {
            if (ledger.turnsWithin(team, member, now()) >= config.maxTurnsPerHour) return { wait: `这一小时已经开了 ${config.maxTurnsPerHour} 轮` }
            const activeIds = activeTeamSessions()
            const busyIds = new Set([...activeIds, ...extraSessions].filter(id => id !== sessionId && core.sessions.teamOf(id)?.team === team))
            const limit = config.maxRunningByTeam[team] ?? config.maxRunning
            if (busyIds.size >= limit) return { wait: `已经有 ${busyIds.size} 个成员在跑` }
        }
        const reason = await quotaWait(sessionId)
        return reason === null ? { ok: true } : { wait: reason }
    }
    async function admit(sessionId, info) {
        const owner = core.sessions.teamOf(String(sessionId))
        if (owner === null) throw new Error(`准入会话 ${sessionId} 不再属于 team`)
        return judgeMember(owner.team, owner.member, String(sessionId), info.inputs ?? [])
    }
    async function preAdmit(team, member, sessionId, inputs, justWoken = []) {
        return judgeMember(team, member, sessionId, inputs, justWoken)
    }
    let disposed = false
    let unregisterAdmission
    ready.then(() => {
        if (disposed) return
        try {
            unregisterAdmission = core.turnGate.register('team', {
                admit,
                beforeActive(sessionId, executor) {
                    const blocked = windowsAclBlock(executor)
                    if (blocked !== null) return blocked
                    for (const writer of memberWriter({ sessionId, executor })) {
                        const busy = writers.conflict(writer.path, writer)
                        if (busy) return busy
                    }
                    return null
                },
                admitted(sessionId) {
                    const owner = core.sessions.teamOf(String(sessionId))
                    if (owner === null) return
                    ledger.noteTurn(owner.team, owner.member, now()).catch(error => core.report('team/internal', { text: `记录成员开轮出错（${describeError(error)}）` }))
                },
            })
        } catch (error) {
            core.report('team/internal', { text: `team 准入登记失败，插件无法执行：${describeError(error)}` })
        }
    }).catch(error => {
        core.report('team/internal', { text: `team 账本打开失败，插件无法执行：${describeError(error)}` })
    })
    ctx.effect(() => () => { disposed = true; unregisterAdmission?.() }, 'team-framework: admission')
    async function deliverTo(team, member, sessionId, list, { wake, onDelivered } = {}) {
        void checkMemberResources(team, member).catch(resourceInternal)
        const groups = []
        for (const message of list) {
            const speaker = speakerOf(team, message.from)
            const kind = ['user', 'party'].includes(speaker.kind) ? 'human' : speaker.kind === 'session' ? 'member' : 'program'
            const last = groups.at(-1)
            if (last?.kind === kind) last.messages.push(message)
            else groups.push({ kind, speaker, messages: [message] })
        }
        await core.effort.fit(sessionId)
        let result
        for (const group of groups) {
            const last = group.messages.at(-1)
            try {
                result = await core.deliver(sessionId, {
                    key: `team-${team}-${member}-${group.messages.map(message => message.seq).join('-')}`,
                    text: wakeText(team, group.messages, { servesGroup: core.exits.servedBy(sessionId).some(item => item.as === 'group') }),
                    source: { kind: SOURCE, key: `${team}:${last.seq}` }, reply: { to: 'none' }, speaker: group.speaker,
                    link: `${team}:${last.seq}`, ...wake === undefined ? {} : { wake },
                })
            } catch (error) {
                core.report('team/undelivered', { text: `team ${team} 的消息没交到 ${member}（${describeError(error)}）` })
                return { status: 'unavailable', reason: describeError(error) }
            }
            if (['delivered', 'duplicate', 'held', 'unknown'].includes(result?.status)) {
                await onDelivered?.(group.messages.map(message => message.seq))
            } else {
                core.report('team/undelivered', { text: `team ${team} 的消息没交到 ${member}（${result?.reason ?? result?.status ?? '结果未知'}）` })
                return result
            }
        }
        return result
    }
    function speakerOf(team, from) {
        const sessionId = ledger.memberOf(team, from) === null ? null : sessionOf(team, from)
        if (sessionId !== null) return { kind: 'session', sessionId }
        if (from === 'user') return { kind: 'user' }
        if (from === 'party') return { kind: 'party', exit: 'unknown' }
        if (from === 'hub' && core.sessions.hub?.() !== null) return { kind: 'session', sessionId: String(core.sessions.hub()) }
        return SPEAKER
    }
    function admissionInputs(team, messages) {
        return messages.map(message => ({ sourceKind: SOURCE, speaker: speakerOf(team, message.from) }))
    }
    function routeResultText(result) {
        if (result?.status === 'unavailable') return '没交到：消息仍在账本里'
        if (result?.status === 'held') return '部署前排空中，消息已存着'
        if (result?.status === 'unknown') return '投递结果不明：消息可能已交到'
        return '叫醒了'
    }

    /** 一条消息发出去以后：@ 到的成员逐个叫醒、提示或排队。交回每个人的去向，给发消息的人看。 */
    async function route(team, message) {
        const members = Object.keys(ledger.roster(team)?.members ?? {})
        const targets = message.to === 'all' ? (message.urgent ? members : []) : message.to
        const outcome = {}
        pruneJustWoken()
        const chain = ledger.chainLength(team, message.seq)
        for (const member of targets.filter(name => name !== message.from)) {
            const sessionId = sessionOf(team, member)
            if (sessionId === null) {
                outcome[member] = '没上线：消息记下了，上线后能读到'
                continue
            }
            if (chain >= config.maxChain) {
                outcome[member] = `连续 @ 到了上限 ${config.maxChain}，没叫醒，转给制作人`
                continue
            }
            if (isActive(sessionId)) {
                // 跑着的成员：整条插进它正在跑的这一轮，只交一次，不再排队等这一轮结束。
                const result = await deliverTo(team, member, sessionId, [message], { wake: 'steer' })
                outcome[member] = result?.status === 'delivered' || result?.status === 'duplicate'
                    ? '正在跑：整条插进它这一轮'
                    : routeResultText(result)
                continue
            }
            const decision = await preAdmit(team, member, sessionId, admissionInputs(team, [message]), [...justWoken.keys()])
            if (decision.wait) {
                const reason = decision.wait
                await ledger.enqueue(team, member, message.seq, reason)
                outcome[member] = `排队：${reason}`
                continue
            }
            const result = await deliverTo(team, member, sessionId, [message])
            if (['delivered', 'unknown'].includes(result?.status)) rememberJustWoken(sessionId, (core.turnGate.waiting('team')).find(value => value.sessionId === sessionId)?.blockedTurn ?? null)
            else if (['duplicate', 'unavailable', 'nothing', 'held', 'draining'].includes(result?.status)) justWoken.delete(sessionId)
            outcome[member] = routeResultText(result)
        }
        if (chain >= config.maxChain && targets.length > 0) await chainStop(team, message)
        return outcome
    }
    async function chainStop(team, message) {
        const producers = ledger.membersOfKind(team, 'producer')
        if (producers.length === 0) {
            core.report('team/chain-limit', { text: `team ${team} 第 ${message.seq} 条连续 @ 到上限，名册里没有制作人可以转` })
            return
        }
        const note = await ledger.post(team, { from: 'system', to: producers, replyTo: null, task: message.task, text: `第 ${message.seq} 条所在的那串回复，成员之间已经连续 @ 了 ${config.maxChain} 次，程序停止叫醒对方。请看一下要不要介入（team_read 看那一串）。` })
        await route(team, note)
    }

    /** 排着的叫醒：会话空闲、闸门放行了就交（几条合成一次）。 */
    let draining = false
    /** 跑着的时候又被叫了一次：这一趟跑完再来一趟，不吞掉（比如排空结束的通知正好赶上账本打开那一趟）。 */
    let again = false
    async function drain() {
        if (draining) {
            again = true
            return
        }
        draining = true
        try {
            do {
                again = false
                await drainOnce()
            } while (again)
        } finally {
            draining = false
        }
    }
    async function drainOnce() {
        await ready
        await drainDirects().catch(error => core.report('team/internal', { text: `存着的用户发话交不进去（${describeError(error)}）` }))
        pruneJustWoken()
        const candidates = new Map()
        for (const entry of ledger.allQueued()) {
            const sessionId = sessionOf(entry.team, entry.member)
            if (sessionId === null) continue
            const key = sessionId
            const candidate = candidates.get(key) ?? { team: entry.team, member: entry.member, sessionId, queued: null, waiting: null }
            candidate.queued = entry
            candidates.set(key, candidate)
        }
        for (const waiting of core.turnGate.waiting('team')) {
            const owner = core.sessions.teamOf(waiting.sessionId)
            if (owner === null) continue
            const candidate = candidates.get(waiting.sessionId) ?? { team: owner.team, member: owner.member, sessionId: waiting.sessionId, queued: null, waiting: null }
            candidate.waiting = waiting
            candidates.set(waiting.sessionId, candidate)
        }
        for (const candidate of candidates.values()) {
            const { team, member, sessionId, queued, waiting } = candidate
            if (isActive(sessionId)) {
                justWoken.delete(sessionId)
                continue
            }
            if (await memberAclBlock(sessionId) !== null) continue
            if (await core.quota.state(sessionId) === 'limited') continue
            if (await quotaWait(sessionId) !== null) continue
            const state = queued ? ledger.stateOf(team, member) : null
            const snapshot = queued ? [...queued.seqs] : []
            const pending = queued
                ? snapshot.filter(seq => seq > state.lastRead).map(seq => ledger.message(team, seq)).filter(Boolean)
                : []
            if (queued && pending.length === 0) {
                await ledger.removeQueued(team, member, snapshot)
                continue
            }
            const decision = waiting
                ? { ok: true }
                : await preAdmit(team, member, sessionId, admissionInputs(team, pending), [...justWoken.keys()].filter(id => id !== sessionId))
            if (decision.wait) continue
            if (queued) {
                try {
                    const result = await deliverTo(team, member, sessionId, pending, {
                        onDelivered: seqs => ledger.removeQueued(team, member, seqs),
                    })
                    if (['delivered', 'unknown'].includes(result?.status)) rememberJustWoken(sessionId, waiting?.blockedTurn ?? null)
                    else if (['duplicate', 'unavailable', 'nothing', 'held', 'draining'].includes(result?.status)) justWoken.delete(sessionId)
                    if (!['delivered', 'duplicate', 'held', 'unknown'].includes(result?.status)) {
                        core.report('team/undelivered', { text: `team ${team} 的消息没交到 ${member}（${result?.reason ?? result?.status ?? '结果未知'}）` })
                    }
                } catch (error) {
                    justWoken.delete(sessionId)
                    core.report('team/undelivered', { text: `team ${team} 的消息没交到 ${member}（${describeError(error)}）` })
                }
            } else if (waiting) {
                try {
                    const result = await core.turnGate.wake(sessionId)
                    if (['delivered', 'unknown'].includes(result?.status)) rememberJustWoken(sessionId, waiting.blockedTurn)
                    else if (['duplicate', 'unavailable', 'nothing', 'held', 'draining'].includes(result?.status)) {
                        justWoken.delete(sessionId)
                        if (result.status === 'unavailable') core.report('team/undelivered', { text: `准入等待的会话 ${sessionId} 没叫醒（${result.reason ?? '不可用'}）` })
                    }
                } catch (error) {
                    justWoken.delete(sessionId)
                    core.report('team/undelivered', { text: `准入等待的会话 ${sessionId} 没叫醒（${describeError(error)}）` })
                }
            }
        }
    }
    function rememberJustWoken(sessionId, blockedTurn) {
        const at = now()
        justWoken.set(sessionId, { sessionId, blockedTurn, at, expiresAt: at + 2 * config.queueCheckSeconds * 1000 })
    }
    // 排空结束（重启后补交完、或没重启取消了）时交一次存着的：drainDirects 只在会话空闲或定时检查时交，排空结束后没有自然触发。
    // 走 drain() 的防重入，不直接调 drainDirects：重启时账本打开那一次可能还在跑，两路一起交同一条会交两遍。
    core.drain.onEnded(() => {
        drain().catch(error => core.report('team/internal', { text: `存着的用户发话交不进去（${describeError(error)}）` }))
    })
    ctx.effect(() => {
        const timer = setInterval(() => drain().catch(() => {}), config.queueCheckSeconds * 1000)
        timer.unref?.()
        return () => clearInterval(timer)
    }, 'team-framework: queue')

    /** 成员进程读写不了的目录：DSH 的数据目录、别的 team 的仓库和工作树、配置里加的。 */
    function deniedRoots(team) {
        const others = ledger.teams().filter(value => value.team !== team && value.repo !== undefined).flatMap(value => [value.repo.path, value.repo.worktrees])
        return [...new Set([dshHomePath(), ...others, ...config.memberDenyPaths].filter(Boolean))]
    }
    // 按会话收窄成员（登记在核心的 core.sessionPolicy，各执行方都按它来）：skill 只给名册里放行的；读写挡住上面那些目录
    // （自带的读写工具挡得住，shell 命令里的路径挡不住，记成已知限制）；环境变量按配置 memberEnv 给（默认数学库单线程），
    // 成员开的子进程继承；整棵进程树的内存上限按 memberMemoryMB 给。
    core.sessionPolicy.add((sessionId) => {
        // 账本还没打开时分不清是不是成员：是 team 会话就报错，进程不开，不带着没收窄的权限跑。
        if (domain === undefined && core.sessions.teamOf(sessionId) !== null) throw new Error('team 账本还没打开，给不出成员的收窄声明')
        const owner = memberOf(sessionId)
        if (owner === null) return undefined
        return {
            skills: owner.skills ?? [],
            deny: deniedRoots(owner.team).map(path => ({ kinds: ['read', 'search', 'write', 'edit'], under: resolve(path) })),
            env: { ...config.memberEnv },
            ...config.memberMemoryMB > 0 ? { memoryLimitMB: config.memberMemoryMB } : {},
        }
    })

    // ---- 上下文段：只放条数和未读数 ----
    core.segment({
        name: 'team-board',
        order: 320,
        audience: 'opening',
        nativeTarget: 'context',
        onChange: 'full',
        text: async ({ sessionId }) => {
            await ready
            const owner = memberOf(sessionId)
            if (owner === null) return ''
            const { mentions, broadcasts } = ledger.unread(owner.team, owner.member)
            const counts = BLOCKS.map((block) => {
                const list = ledger.items(owner.team, { block }).filter(value => value.status !== 'done' && value.status !== 'closed')
                return list.length > 0 ? `${BLOCK_NAMES[block]} ${list.length}` : ''
            }).filter(Boolean).join('，')
            const mine = ledger.items(owner.team, { owner: owner.member }).filter(value => !['done', 'closed'].includes(value.status))
            return [
                `【team ${owner.team}】你是 ${owner.member}（${owner.kind}）。`,
                `群里未读：@你的 ${mentions.length} 条，广播 ${broadcasts.length} 条。`,
                `看板未结：${counts || '无'}。你负责的：${mine.map(value => `${value.id}（${value.status}）`).join('、') || '无'}。`,
                '读用 team_read / team_board_read，发言用 team_post，改任务用 team_board_update。',
            ].join('\n')
        },
    })

    // ---- 工具 ----
    ctx.effect(() => core.declareSource(SOURCE, { intent: 'prompt', annotate: false, speaker: { ...SPEAKER } }), 'team-framework: source')
    ctx.effect(() => core.declareSource(ESCALATION_SOURCE, { intent: 'prompt', annotate: true, speaker: { ...SPEAKER } }), 'team-framework: escalation source')
    const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
    const tool = (definition, meta) => ctx.effect(() => core.tool(defineTool({
        ...definition,
        output,
        execute: async (args, exec) => {
            await opened()
            try {
                return JSON.stringify(await definition.run(args ?? {}, actorOf(exec)), null, 1)
            } catch (error) {
                if (error instanceof LedgerError && error.detail !== undefined) throw new Error(`${describeError(error)}\n最新状态：${JSON.stringify(error.detail)}`)
                throw error
            }
        },
    }), meta), `team-framework: ${definition.name}`)

    tool({
        name: 'team_post',
        description: 'Post a message to your team group. Use "to" to @ members (they are woken or told), or "all" for a broadcast that wakes nobody. '
            + 'Producers may send an urgent broadcast that @s everyone. The hub may post too and must name the team.',
        parameters: {
            text: { type: 'string', required: true, description: 'Message text.' },
            to: { type: 'array', items: { type: 'string' }, description: 'Members to @. Omit for a broadcast.' },
            replyTo: { type: 'number', description: 'Sequence number of the message you reply to.' },
            task: { type: 'string', description: 'Related board item id.' },
            urgent: { type: 'boolean', description: 'Urgent broadcast that @s everyone (producer only).' },
            team: { type: 'string', description: 'Team name (hub only).' },
        },
        run: async (args, actor) => {
            const team = teamFor(actor, args)
            if (args.urgent === true && actor.kind !== 'producer') throw new LedgerError('紧急广播只有制作人能发')
            const to = Array.isArray(args.to) && args.to.length > 0 ? args.to : 'all'
            const message = await ledger.post(team, { from: actor.name, to, urgent: args.urgent === true, replyTo: args.replyTo ?? null, task: args.task ?? null, text: args.text })
            if (actor.actor === 'member') await ledger.markRead(team, actor.member, message.seq)
            return { seq: message.seq, delivered: await route(team, message) }
        },
    }, { effect: 'write', team: true, allow: memberOrHub })

    tool({
        name: 'team_read',
        description: 'Read team group messages. Without filters a member gets its unread messages (and they count as read); the hub gets the latest. '
            + 'Filter by sequence range, time range, related task or member.',
        parameters: {
            since: { type: 'number', description: 'Only messages after this sequence number.' },
            until: { type: 'number', description: 'Only messages up to this sequence number.' },
            fromTime: { type: 'string', description: 'ISO time; only messages at or after it.' },
            toTime: { type: 'string', description: 'ISO time; only messages at or before it.' },
            task: { type: 'string', description: 'Only messages related to this board item.' },
            member: { type: 'string', description: 'Only messages from or to this member.' },
            limit: { type: 'number', description: 'At most this many (latest), default 50.' },
            team: { type: 'string', description: 'Team name (hub only).' },
        },
        run: async (args, actor) => {
            const team = teamFor(actor, args)
            const filtered = ['since', 'until', 'fromTime', 'toTime', 'task', 'member'].some(key => args[key] !== undefined)
            if (actor.actor === 'member' && !filtered) {
                const { mentions, broadcasts, lastRead } = ledger.unread(team, actor.member)
                const list = ledger.messages(team, { since: lastRead, limit: args.limit ?? 50 }).filter(message => message.from !== actor.member)
                if (list.length > 0) await ledger.markRead(team, actor.member, list.at(-1).seq)
                return { unread: { mentions: mentions.length, broadcasts: broadcasts.length }, messages: list }
            }
            const time = value => (value === undefined ? undefined : Date.parse(value))
            return {
                messages: ledger.messages(team, {
                    since: args.since ?? 0, until: args.until ?? Infinity, fromTime: time(args.fromTime) ?? 0, toTime: time(args.toTime) ?? Infinity,
                    task: args.task, member: args.member, limit: args.limit ?? 50,
                }),
            }
        },
    }, { effect: 'read', team: true, allow: memberOrHub })

    tool({
        name: 'team_board_read',
        description: `Read the team board: blocks ${BLOCKS.join(', ')} (notice, task, waiting for merge, waiting for the user's decision, waiting for playtest). `
            + 'Give an id for one item with its decisions and, for decision cards, the phone relay. Or filter by block, status, owner, direction, or pendingApproval.',
        parameters: {
            id: { type: 'string', description: 'One board item id.' },
            block: { type: 'string', description: `One of ${BLOCKS.join(', ')}.` },
            status: { type: 'string', description: `One of ${STATUSES.join(', ')}.` },
            owner: { type: 'string', description: 'Owner member.' },
            direction: { type: 'string', description: 'Direction (programming, numbers, art...).' },
            pendingApproval: { type: 'boolean', description: 'true: only items that need the user\'s approval and do not have it yet.' },
            team: { type: 'string', description: 'Team name (hub only).' },
        },
        run: async (args, actor) => {
            const team = teamFor(actor, args)
            if (args.id !== undefined) {
                const value = ledger.item(team, args.id)
                if (value === null) throw new LedgerError(`没有看板项 ${args.id}`)
                const decisions = ledger.decisionsOf(team, args.id)
                return {
                    item: value, approvals: decisions, decisions,
                    ...(value.block === 'decide' ? { relay: formatDecisionRelay(value, ledger.items(team)) } : {}),
                }
            }
            const items = ledger.items(team, { block: args.block, status: args.status, owner: args.owner, direction: args.direction, needsApproval: args.pendingApproval })
            if (args.block !== 'decide') return { items }
            const { batchIntro } = formatDecisionBatch(team, items.filter(item => !isClosed(item)), ledger.items(team))
            return { items, batchIntro }
        },
    }, { effect: 'read', team: true, allow: memberOrHub })

    tool({
        name: 'team_board_create',
        description: 'Create a board item. Notices, tasks and decisions are created by the producer; any member may submit to the merge or playtest blocks. '
            + 'Mark needsApproval when the change is a major one (experience, numbers, mechanics, story): only the user\'s own approval clears it.',
        parameters: {
            block: { type: 'string', required: true, description: `One of ${BLOCKS.join(', ')}.` },
            title: { type: 'string', required: true, description: 'Short title.' },
            direction: { type: 'string', description: 'Direction for tasks.' },
            owner: { type: 'string', description: 'Owner member.' },
            fields: { type: 'object', additionalProperties: true, description: 'Text fields such as spec, acceptance, dependsOn, scope.' },
            needsApproval: { type: 'boolean', description: 'Needs the user\'s own approval before it can be done or merged.' },
            relations: relationsParameter,
            proposal: proposalParameter,
            acceptance: acceptanceParameter,
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'member') throw new LedgerError('只有 team 成员能建看板项')
            const producerOnly = ['notice', 'task', 'decide'].includes(args.block)
            if (producerOnly && actor.kind !== 'producer') throw new LedgerError(`${BLOCK_NAMES[args.block] ?? args.block}只有制作人能建`)
            const { block, title, direction, owner, fields, needsApproval, relations, proposal, acceptance } = args
            return ledger.create(actor.team, { block, title, direction, owner, fields, needsApproval, relations, proposal, acceptance }, actor.member)
        },
    }, { effect: 'write', team: true, allow: isMember })

    tool({
        name: 'team_board_update',
        description: 'Update a board item. Pass the revision you saw; if someone changed it since, you get the latest state back. '
            + 'The producer may change any item, an owner its own items, the reviewer merge items. Anyone may mark needsApproval. '
            + 'Whoever moved an item to review cannot be the one who moves it to done.',
        parameters: {
            id: { type: 'string', required: true, description: 'Board item id.' },
            revision: { type: 'number', required: true, description: 'The revision you saw.' },
            status: { type: 'string', description: `One of ${STATUSES.join(', ')}. "blocked" needs fields.blockedOn.` },
            owner: { type: 'string', description: 'New owner.' },
            title: { type: 'string', description: 'New title.' },
            direction: { type: 'string', description: 'New direction.' },
            fields: { type: 'object', additionalProperties: true, description: 'Text fields to set.' },
            needsApproval: { type: 'boolean', description: 'true to require the user\'s approval.' },
            relations: relationsParameter,
            proposal: { oneOf: [proposalParameter, { type: 'null' }], description: 'Replace the decision proposal, or clear it with null. Producer only.' },
            acceptance: acceptanceParameter,
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'member') throw new LedgerError('只有 team 成员能改看板')
            const current = ledger.item(actor.team, args.id)
            if (current === null) throw new LedgerError(`没有看板项 ${args.id}`)
            const changes = Object.fromEntries(['status', 'owner', 'title', 'direction', 'fields', 'needsApproval', 'relations', 'proposal', 'acceptance'].filter(key => args[key] !== undefined).map(key => [key, args[key]]))
            const onlyFlag = Object.keys(changes).every(key => key === 'needsApproval') && changes.needsApproval === true
            const verifying = Object.keys(changes).every(key => key === 'status' || key === 'fields') && changes.status === 'done' && current.status === 'review'
            const allowed = actor.kind === 'producer' || current.owner === actor.member || (current.block === 'merge' && actor.kind === 'reviewer') || onlyFlag || verifying
            if (!allowed) throw new LedgerError(`${args.id} 不归你管：制作人能改全部，负责人改自己的，审核改待合流的；谁都能标要用户批准，别人做完的可以验收`)
            return ledger.update(actor.team, args.id, args.revision, changes, actor.member)
        },
    }, { effect: 'write', team: true, allow: isMember })

    tool({
        name: 'team_escalate',
        description: 'Escalate to the hub (producer and monitor only): touching a fixed decision, a major change that needs the user\'s approval, '
            + 'a conflict with the user\'s direction, spending money, publishing anything, or a serious quota or progress problem.',
        parameters: {
            text: { type: 'string', required: true, description: 'What happened and what you need decided.' },
            task: { type: 'string', description: 'Related board item id.' },
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'member' || !['producer', 'monitor'].includes(actor.kind)) throw new LedgerError('只有制作人和监察能上升')
            const text = String(args.text ?? '').trim()
            if (text === '') throw new LedgerError('上升要写清楚是什么事、要谁定什么')
            const note = await ledger.post(actor.team, { from: actor.member, to: 'all', task: args.task ?? null, text: `【上升给中枢】${text}` })
            const result = await core.deliver('hub', {
                key: `team-escalation-${actor.team}-${note.seq}`,
                text: `team ${actor.team} 的 ${actor.member}（${actor.kind}）上升：${args.task ? `（关联 ${args.task}）` : ''}\n${text}\n\n用 team_read / team_board_read（team 写 ${actor.team}）看前后文；要回话用 team_post。`,
                source: { kind: ESCALATION_SOURCE, key: `${actor.team}:${note.seq}` },
                speaker: { kind: 'session', sessionId: actor.sessionId },
                link: `${actor.team}:${note.seq}`,
            })
            return { seq: note.seq, hub: result?.status ?? 'unknown' }
        },
    }, { effect: 'write', team: true, allow: isMember })

    tool({
        name: 'team_approve',
        description: 'Hub only: record the user\'s own approval of a board item marked needsApproval. Requires the user\'s exact words and where they came from. '
            + 'Approvals are append-only.' + noticeFailureHelp,
        parameters: {
            team: { type: 'string', required: true, description: 'Team name.' },
            id: { type: 'string', required: true, description: 'Board item id.' },
            quote: { type: 'string', required: true, description: 'The user\'s exact words of approval.' },
            source: { type: 'string', required: true, description: 'Where the words came from: message id, time and channel.' },
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'hub') throw new LedgerError('只有中枢能代录用户的批准')
            const team = teamFor(actor, args)
            return recordDecision(team, args.id, { kind: 'approve', quote: args.quote, source: args.source }, `hub:${actor.sessionId}`)
        },
    }, { effect: 'write', allow: isHub })

    tool({
        name: 'team_decide_record',
        description: 'Hub only. Record the user’s decision with their exact words, source, and the card revision they saw. '
            + 'If the card has changed, reread it and ask the user to confirm the latest content.' + noticeFailureHelp,
        parameters: {
            team: { ...requiredText, description: 'Team name.' },
            id: { ...requiredText, description: 'Board item id.' },
            expectedRevision: { type: 'integer', required: true, description: 'Card revision shown to the user.' },
            kind: { ...requiredText, enum: DECISION_KINDS },
            choice: { ...text, description: 'For choose, the option id or "other".' },
            note: { ...text, description: 'The user’s comment, including what to do for a custom choice.' },
            quote: { ...requiredText, description: 'Exact words of the user.' },
            source: { ...requiredText, description: 'Message id, time and channel.' },
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'hub') throw new LedgerError('只有中枢能代录用户的决定')
            return recordDecision(teamFor(actor, args), args.id, args, `hub:${actor.sessionId}`)
        },
    }, { effect: 'write', allow: isHub })

    tool({
        name: 'team_roster_set',
        description: `Hub only: create a team or replace its roster. members maps member name to { kind: ${KINDS.join('|')}, runner: ${RUNNERS.join('|')}, model?, modelReason? }. `
            + `model defaults to "${config.memberModel}"; a different model needs modelReason (why not the default). `
            + 'Permissions follow kind. Session ownership is assigned separately. Takes effect at once.',
        parameters: {
            team: { type: 'string', required: true, description: 'Team name (lowercase letters, digits, dashes).' },
            members: { type: 'object', additionalProperties: true, required: true, description: 'member → { kind, runner }.' },
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'hub') throw new LedgerError('只有中枢能改名册')
            // 默认模型写在配置里，偏离默认要写理由。
            for (const [member, value] of Object.entries(args.members ?? {})) {
                const model = value?.model
                if (typeof model === 'string' && model !== config.memberModel && !(typeof value.modelReason === 'string' && value.modelReason.trim() !== '')) {
                    throw new LedgerError(`成员 ${member} 的 model 不是默认的 ${config.memberModel}：要在 modelReason 里写为什么不用默认的`)
                }
            }
            const result = await ledger.setRoster(String(args.team ?? ''), args.members, `hub:${actor.sessionId}`)
            await noteUnguarded().catch(resourceInternal)
            return result
        },
    }, { effect: 'write', allow: isHub })

    tool({
        name: 'team_list',
        description: 'List teams, member sessions, team-message queues with message numbers, and core admission waits with their blocking reasons. Members see their own team.',
        parameters: {},
        run: async (_args, actor) => {
            if (actor === null) throw new LedgerError('只有 team 成员和中枢能用')
            const list = actor.actor === 'member' ? [ledger.roster(actor.team)] : ledger.teams()
            return list.filter(Boolean).map(value => ({
                team: value.team,
                members: Object.fromEntries(Object.entries(value.members).map(([member, entry]) => {
                    const sessionId = sessionOf(value.team, member)
                    return [member, { ...entry, online: sessionId !== null, running: sessionId !== null && isActive(sessionId) }]
                })),
                queued: ledger.queued(value.team).map(entry => ({ member: entry.member, messages: entry.seqs, reason: entry.reason })),
                admissionWaiting: (core.turnGate.waiting('team')).flatMap(waiting => {
                    const owner = core.sessions.teamOf(waiting.sessionId)
                    return owner?.team === value.team
                        ? [{ member: owner.member, sessionId: waiting.sessionId, cause: waiting.cause, reason: waiting.reason, firstAt: waiting.firstAt, lastAt: waiting.lastAt, blockedTurn: waiting.blockedTurn }]
                        : []
                }),
            }))
        },
    }, { effect: 'read', team: true, allow: memberOrHub })

    tool({
        name: 'team_export',
        description: 'Hub only: export a team ledger (roster, messages, board, approvals) as JSONL plus a readable Markdown file into an absolute directory.',
        parameters: {
            team: { type: 'string', required: true, description: 'Team name.' },
            dir: { type: 'string', required: true, description: 'Absolute directory to write into.' },
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'hub') throw new LedgerError('只有中枢能导出账本')
            const team = teamFor(actor, args)
            const dir = String(args.dir ?? '')
            if (!isAbsolute(dir)) throw new LedgerError('dir 要是绝对路径')
            const data = ledger.exportAll(team)
            await mkdir(dir, { recursive: true })
            const files = [join(dir, `team-${team}-ledger.jsonl`), join(dir, `team-${team}-ledger.md`)]
            await writeFile(files[0], exportJsonl(data), 'utf8')
            await writeFile(files[1], exportMarkdown(team, data), 'utf8')
            return { files, messages: data.messages.length, board: data.board.length, approvals: data.approvals.length }
        },
    }, { effect: 'write', allow: isHub })

    tool({
        name: 'team_repo_set',
        description: 'Hub only: set the team code repository. The main branch must be checked out at path. Installs a hook that rejects any update of main '
            + 'except through team_merge_apply, and creates a worktree with branch role/<member> for each roster member (existing ones are kept).',
        parameters: {
            team: { type: 'string', required: true, description: 'Team name.' },
            path: { type: 'string', required: true, description: 'Absolute path of the repository root (main checked out).' },
            main: { type: 'string', description: 'Main branch name, default main.' },
            test: { type: 'string', description: 'Command run on the rebased code before merging (headless tests); omit for none.' },
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'hub') throw new LedgerError('只有中枢能设代码仓库')
            const team = teamFor(actor, args)
            const path = String(args.path ?? '')
            const blocked = config.forbiddenRepoRoots.find(root => isAbsolute(path) && isInside(root, path))
            if (blocked !== undefined) throw new LedgerError(`team 的仓库不能放在 ${blocked} 下面（那里的配置和钩子会带进成员的进程）`)
            // 仓库和工作树不能落在成员禁读的目录里（DSH 数据目录、别的 team 的仓库、配置的目录），也不能把别的 team 的仓库包在里面：
            // 否则禁读规则会挡住成员自己的文件。
            if (isAbsolute(path)) {
                const worktrees = join(dirname(resolve(path)), `${basename(resolve(path))}-worktrees`)
                const clash = deniedRoots(team).find(root => isInside(root, path) || isInside(root, worktrees) || isInside(path, root) || isInside(worktrees, root))
                if (clash !== undefined) throw new LedgerError(`team 的仓库和成员禁读的目录 ${clash} 重叠，成员会读不了自己的文件；换个位置`)
            }
            return merge.setup(team, { path: args.path, main: args.main ?? 'main', test: args.test ?? null }, `hub:${actor.sessionId}`)
        },
    }, { effect: 'write', allow: isHub })

    const reviewerOnly = (actor) => {
        if (actor?.actor !== 'member' || actor.kind !== 'reviewer') throw new LedgerError('只有合流审核能合流')
        return actor
    }
    tool({
        name: 'team_merge_prepare',
        description: 'Reviewer only: prepare one merge item. Rebases its branch onto main in a scratch worktree, runs the team test command, and returns the diff. '
            + 'One merge at a time. Items (or their linked task) that need the user approval and lack it are refused.',
        parameters: { id: { type: 'string', required: true, description: 'Merge board item id.' } },
        run: async (args, actor) => {
            const reviewer = reviewerOnly(actor)
            return merge.prepare(reviewer.team, String(args.id ?? ''), reviewer.member)
        },
    }, { effect: 'write', team: true, allow: isMember })

    tool({
        name: 'team_merge_apply',
        description: 'Reviewer only: after reading the prepared diff, merge (fast-forward main to the prepared commit) or reject with a reason. '
            + 'Refused if main or the prepared commit changed since preparing, or the tests failed.',
        parameters: {
            id: { type: 'string', required: true, description: 'Merge board item id.' },
            decision: { type: 'string', required: true, description: '"merge" or "reject".' },
            reason: { type: 'string', description: 'Why it is rejected (required for reject).' },
        },
        run: async (args, actor) => {
            const reviewer = reviewerOnly(actor)
            const result = await merge.apply(reviewer.team, String(args.id ?? ''), { decision: args.decision, reason: args.reason }, reviewer.member)
            const item = result.item
            const submitter = ledger.memberOf(reviewer.team, item.createdBy) !== null && item.createdBy !== reviewer.member ? [item.createdBy] : 'all'
            const note = await ledger.post(reviewer.team, {
                from: 'system', to: submitter, task: item.id,
                text: result.merged ? `${item.id}（${item.fields.branch}）合入了主线，提交 ${result.sha.slice(0, 10)}。各自的工作分支需要时 rebase 到主线。` : `${item.id}（${item.fields.branch}）被退回：${item.fields.rejected}`,
            })
            await route(reviewer.team, note)
            // 这一批合流都处理完了就给审核换新对话（不等它：交接本来就等会话空下来才换）。
            fresh.afterMerge({ team: reviewer.team, member: reviewer.member, sessionId: reviewer.sessionId })
                .catch(error => core.report('team/internal', { text: `合流后给审核换新对话出错（${describeError(error)}）` }))
            return { merged: result.merged, ...(result.sha ? { sha: result.sha } : {}), item }
        },
    }, { effect: 'write', team: true, allow: isMember })

    // ---- 面板（第 5 步）：主人路由 ----
    const RULE_QUOTES = { approve: '在界面上点了批准', choose: '在界面上拍板' }
    async function panelState(requested) {
        await ready
        const teams = ledger.teams().map(value => ({ team: value.team, members: Object.keys(value.members).length }))
        const team = requested || teams.find(value => value.members > 0)?.team || null
        if (team === null) return { teams, team: null }
        const roster = ledger.roster(team)
        if (roster === null) throw new LedgerError(`没有 team ${team}`)
        const at = now()
        const since = startOfDayBeijing(at)
        const queued = ledger.queued(team)
        const members = {}
        let pausedMembers = 0
        let readableMembers = 0
        for (const [member, entry] of Object.entries(roster.members)) {
            const sessionId = sessionOf(team, member)
            const waiting = queued.find(value => value.member === member)
            let usage = null
            let usageError = null
            if (sessionId !== null) {
                try {
                    usage = usageSince(await core.readEvents(sessionId), since)
                } catch (error) {
                    usageError = `读不到（${describeError(error)}）`
                }
            }
            const quota = await quotaFor(team, member, sessionId)
            if (quota.utilization !== undefined) readableMembers++
            if (quota.gated) pausedMembers++
            members[member] = {
                ...entry, online: sessionId !== null, running: sessionId !== null && isActive(sessionId),
                queued: waiting ? { reason: waiting.reason, messages: waiting.seqs.length } : null,
                admissionWaiting: admissionWaitingFor(team, member), quota,
                turnsHour: ledger.turnsWithin(team, member, at), usageToday: usage, usageError,
            }
        }
        const quota = { window: config.quotaWindow, limit: config.quotaLimit, pausedMembers, readableMembers, totalMembers: Object.keys(roster.members).length, paused: pausedMembers > 0, ...(readableMembers === 0 ? { error: '读不到额度（成员会话尚无可用额度数据）' } : {}) }
        const board = ledger.items(team)
        return {
            teams, team, roster, now: at,
            messages: ledger.messages(team, { limit: 200 }),
            board,
            relays: Object.fromEntries(board.filter(item => item.block === 'decide').map(item => [item.id, formatDecisionRelay(item, board).text])),
            rulings: ledger.approvals(team),
            members, quota,
        }
    }
    // ---- 面板里直接跟成员说话 ----
    /** 会话里给人看的条目：用户的话、成员的回复、群消息和派活结果这类交进来的话，工具调用只留一行。上游每轮附的上下文不列。 */
    function speakerFrom(speaker) {
        return ['user', 'session', 'party', 'external', 'program'].includes(speaker?.kind) ? speaker.kind : 'unknown'
    }
    function conversationOf(events, limit) {
        const items = []
        for (const event of events) {
            if (event?.type === 'user/message') {
                const source = event.data?.source ?? {}
                if (['runtime-context', 'time-context', 'skill-catalog', 'subagent-catalog'].includes(source.kind) || source.intent === 'context') continue
                const text = (event.data?.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n').trim()
                if (text === '') continue
                // 谁说的看核心写的 `source.speaker`：上游用户入口也承载渠道转入、别的会话和外部调用方的话，入口类别不等于说话人。
                // 没有出处的用户入口消息（核心没认出来的）标出处不明，不当成用户本人；类别只给不走用户入口的消息分类。
                const speaker = source.speaker
                const from = speaker !== undefined ? speakerFrom(speaker)
                    : source.kind === 'user' ? 'unknown'
                        : source.kind === SOURCE ? 'team' : source.kind === 'galatea-delegate' ? 'delegate' : source.kind === ESCALATION_SOURCE ? 'escalation' : 'other'
                const name = speaker?.name ?? speaker?.plugin ?? speaker?.sessionId ?? null
                items.push({ at: event.time ?? null, from, kind: source.kind ?? null, ...name === null ? {} : { name: String(name) }, text: text.slice(0, 4000) })
            }
            if (event?.type === 'assistant/message') {
                for (const block of event.data?.message?.content ?? []) {
                    if (block?.type === 'text' && block.text.trim() !== '') items.push({ at: event.time ?? null, from: 'member', text: block.text.slice(0, 4000) })
                    if (block?.type === 'tool-call' || block?.type === 'tool_use') items.push({ at: event.time ?? null, from: 'tool', text: String(block.name ?? block.toolName ?? '工具') })
                }
            }
            if (event?.type === 'tool/call') items.push({ at: event.time ?? null, from: 'tool', text: String(event.data?.name ?? '工具') })
        }
        return items.slice(-limit)
    }
    function admissionWaitingFor(team, member) {
        return (core.turnGate.waiting('team')).flatMap(value => {
            const owner = core.sessions.teamOf(value.sessionId)
            return owner?.team === team && owner.member === member
                ? [{ member, sessionId: value.sessionId, cause: value.cause, reason: value.reason, firstAt: value.firstAt, lastAt: value.lastAt, blockedTurn: value.blockedTurn }]
                : []
        })
    }
    async function quotaFor(team, member, sessionId = sessionOf(team, member)) {
        const entry = ledger.memberOf(team, member)
        if (entry === null) return { gated: false, error: '名册中没有该成员' }
        if (sessionId === null) return { gated: false, error: '成员没有会话' }
        try {
            const detail = await core.quota?.detail?.(sessionId)
            const window = detail?.windows?.[config.quotaWindow]
            if (typeof window?.utilization !== 'number') return { gated: detail?.state === 'limited' || detail?.status === 'limited', error: detail?.state === 'limited' || detail?.status === 'limited' ? '额度受限' : '读不到额度' }
            return { gated: window.utilization >= config.quotaLimit, utilization: window.utilization, resetsAt: window.resetsAt ?? null }
        } catch (error) {
            return { gated: false, error: `读不到额度（${describeError(error)}）` }
        }
    }
    /**
     * 用户的话交进成员会话：经核心的 `core.prompt` 写入 Host 作者，作者是用户本人；
     * 回复去向是会话自己，不去群和手机。部署前排空时返回 `{ draining: true }`，调用方把话存进 directs。
     */
    async function promptMember(sessionId, id, text) {
        void checkSessionResources(sessionId).catch(resourceInternal)
        await core.effort.fit(sessionId)
        // 回复留在会话里，自己声明：接群的成员，用户的话开的轮本来按“用户本人”发群，面板里说的不该去。
        const requestId = `team-panel:${id}`
        return await core.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
            { speaker: { kind: 'user' }, reply: { to: 'none' } }, new AbortController().signal)
    }
    async function memberState(body) {
        await ready
        const team = String(body.team ?? '')
        const member = String(body.member ?? '')
        const entry = ledger.memberOf(team, member)
        if (entry === null) throw new LedgerError(`team ${team} 里没有成员 ${member}`)
        const sessionId = sessionOf(team, member)
        if (sessionId === null) return { member, ...entry, online: false, admissionWaiting: admissionWaitingFor(team, member), quota: await quotaFor(team, member, null), items: [], pending: [] }
        let items = []
        let error = null
        try {
            items = conversationOf(await core.readEvents(sessionId), Number(body.limit ?? 80))
        } catch (err) {
            error = `读不到这个成员的对话（${describeError(err)}）`
        }
        const pending = ledger.directs(team, member).map(value => ({ id: value.id, text: value.text, at: value.at }))
        const queuedReason = pending.length ? await memberAclBlock(sessionId) : null
        return { member, ...entry, online: true, running: isActive(sessionId), admissionWaiting: admissionWaitingFor(team, member), quota: await quotaFor(team, member, sessionId), pending, ...queuedReason === null ? {} : { queuedReason }, items, error }
    }
    ctx.effect(() => core.provenance.recoverSource('Team 面板', async () => {
        await ready
        return [...ledger.directs(), ...ledger.teams().flatMap(roster => ledger.messages(roster.team, { limit: Infinity })).filter(message => message.from === 'user')]
            .map(record => ({ at: record.at, entry: 'Team 面板' }))
    }), 'galatea-team: user spoke recovery')

    const acceptingDirects = new Set()
    async function notePanelSpoke(at, original) {
        try { await core.provenance.userSpoke({ at, entry: 'Team 面板', original }) }
        catch (error) { core.report('team/user-spoke-write-failed', { text: describeError(error) }) }
    }

    async function memberSay(body) {
        await ready
        const team = String(body.team ?? '')
        const member = String(body.member ?? '')
        const text = String(body.text ?? '').trim()
        if (text === '') throw new LedgerError('话不能为空')
        if (ledger.memberOf(team, member) === null) throw new LedgerError(`team ${team} 里没有成员 ${member}`)
        const sessionId = sessionOf(team, member)
        if (sessionId === null) throw new LedgerError(`${member} 没上线：还没有会话`)
        const id = `${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        acceptingDirects.add(id)
        try {
            // 首次接受时先存原件、声明一次；这期间后台补交不得再领走同一条。
            const direct = await ledger.addDirect(team, member, id, text)
            await notePanelSpoke(direct.at, { sessionId, directId: id })
            if (core.drain.active) return { queued: true, reason: '部署前排空中，部署完按先后交' }
            const blocked = await memberAclBlock(sessionId)
            if (blocked !== null) return { queued: true, reason: blocked, blockedBy: 'windows-acl' }
            // 成员之间的叫醒闸门不拦用户；额度闸门到线就先存着，开了再交。
            const quota = await quotaFor(team, member)
            if (quota.gated) return { queued: true, reason: `额度到了 ${Math.round(config.quotaLimit * 100)}%`, resetsAt: quota.resetsAt ?? null }
            const result = await promptMember(sessionId, id, text)
            if (result.draining === true) return { queued: true, reason: '部署前排空中，部署完按先后交' }
            await ledger.dropDirect(direct)
            return { delivered: true, running: isActive(sessionId) }
        } finally { acceptingDirects.delete(id) }
    }
    /** 额度闸门开了以后，把存着的话按先后交进去。 */
    async function drainDirects() {
        // 排空期间不开新的一轮：存着的话不交，等排空结束或重启后再交。
        if (core.drain.active) return
        for (const record of ledger.directs()) {
            if (acceptingDirects.has(record.id)) continue
            const sessionId = sessionOf(record.team, record.member)
            if (sessionId === null) continue
            if ((await quotaFor(record.team, record.member)).gated) continue
            if (await memberAclBlock(sessionId) !== null) continue
            const result = await promptMember(sessionId, record.id, record.text)
            // 交的过程里刚开始排空：这条和后面的都留着，排空结束或重启后交。
            if (result.draining === true) return
            await ledger.dropDirect(record)
        }
    }

    async function panelPost(body) {
        await ready
        const team = String(body.team ?? '')
        const to = Array.isArray(body.to) && body.to.length > 0 ? body.to : 'all'
        const message = await ledger.post(team, { from: 'user', to, replyTo: body.replyTo ?? null, task: body.task || null, text: body.text })
        await notePanelSpoke(message.at, { team, seq: message.seq })
        return { seq: message.seq, delivered: await route(team, message) }
    }
    async function panelRule(body) {
        await ready
        const { expectedRevision, choice, note } = body
        if (!Number.isInteger(expectedRevision) || expectedRevision < 1) throw new LedgerError('expectedRevision 必须是正整数')
        const kind = String(body.kind ?? '')
        const quote = String(body.quote ?? '').trim() || (kind === 'choose' ? `${RULE_QUOTES.choose}：${choice ?? ''}` : RULE_QUOTES[kind] ?? '')
        return recordDecision(String(body.team ?? ''), String(body.id ?? ''), {
            kind, quote, choice, note, expectedRevision, source: `DSH 界面 ${localTime(now())}`,
        }, 'ui')
    }
    async function recordDecision(team, id, decision, recordedBy) {
        const before = ledger.item(team, id)
        const result = await ledger.rule(team, id, decision, recordedBy)
        try {
            return { ...result, delivered: await ruleNotice(team, before, result) }
        } catch (error) {
            return { ...result, noticeFailed: true, noticeError: describeError(error) }
        }
    }
    /** 决定落账后发群通知。拍板通知被挡的开放任务负责人，其它决定通知本卡负责人。 */
    async function ruleNotice(team, before, { item, approval }) {
        const { kind, quote, source, recordedBy, choice, note } = approval
        const where = recordedBy === 'ui' ? '（在界面上）' : `（出处 ${source}，中枢代录）`
        const producers = ledger.membersOfKind(team, 'producer')
        const owners = kind === 'choose'
            ? (item.relations?.blocks ?? []).map(id => ledger.item(team, id)).filter(task => task !== null && !isClosed(task)).map(task => task.owner)
            : [item.owner]
        const members = ledger.roster(team)?.members ?? {}
        const targets = [...new Set([...owners, ...producers])].filter(member => member !== null && Object.hasOwn(members, member))
        const unblocked = kind === 'approve' && before?.status === 'blocked' && item.status === 'todo'
        const stillBlocked = kind === 'approve' && item.status === 'blocked'
        const text = {
            approve: `用户批准了 ${item.id}（${item.title}）${where}：“${quote}”。${unblocked ? '之前因为不批卡住，已经自动解开，回到待办。' : stillBlocked ? `这一项还卡着（${item.fields.blockedOn}），负责人看一下要不要挪回进行中。` : ''}`,
            reject: `用户不批 ${item.id}（${item.title}）${where}：${quote}。这一项改成卡住，等你们按他的意见调整。`,
            choose: `用户拍板 ${item.id}（${item.title}）${where}：选了“${choice}”。${note ? `意见：${note}` : `原话：“${quote}”`}`,
            'need-info': `用户要求补充 ${item.id}（${item.title}）的材料${where}：${note || quote}`,
            defer: `用户暂缓决定 ${item.id}（${item.title}）${where}：${note || quote}`,
        }[kind]
        const message = await ledger.post(team, { from: 'system', to: targets.length === 0 ? 'all' : targets, task: item.id, text, systemKind: 'decision' })
        return route(team, message)
    }
    ctx.inject(['connection'], (sub) => {
        const connection = sub.get('connection')
        if (connection?.fetch?.register === undefined) return
        sub.effect(() => registerTeamRoutes(connection, { state: panelState, post: panelPost, rule: panelRule, member: memberState, say: memberSay }), 'team-framework: panel routes')
    })

    // 资源需求由成员策略给出；能力只问实际绑定会话，不从名册 runner 推断。
    const published = new Map()
    const resourceGenerations = new Map()
    let resourcesClosed = false
    const resourceInternal = error => {
        try {
            Promise.resolve(core.report('team/internal', { text: `成员资源检查失败（${describeError(error)}）` }))
                .catch(failed => ctx.logger?.warn?.(`team-framework: 资源检查异常也未能报告：${describeError(failed)}`))
        } catch (failed) {
            ctx.logger?.warn?.(`team-framework: 资源检查异常也未能报告：${describeError(failed)}`)
        }
    }
    function closeResourceItem(items, capability, previous) {
        core.report('team/no-resource-guard', { ...previous.detail, text: '此成员会话的该项资源缺口已关闭',
            data: { ...previous.detail.data, resolved: true } })
        items.delete(capability)
    }
    const resourceSession = (team, member) => ledger.memberOf(team, member) === null ? null : sessionOf(team, member)
    async function checkMemberResources(team, member) {
        if (resourcesClosed) return
        const key = `${team}/${member}`
        const generation = (resourceGenerations.get(key) ?? 0) + 1
        resourceGenerations.set(key, generation)
        const sessionId = resourceSession(team, member)
        const previousItems = published.get(key)?.items
        for (const [capability, previous] of previousItems ?? []) {
            if (previous.detail.sessionId !== sessionId) closeResourceItem(previousItems, capability, previous)
        }
        if (previousItems?.size === 0) published.delete(key)
        if (sessionId === null) return
        const resources = await core.executors.resourceGuardOf(sessionId)
        if (resourcesClosed || resourceGenerations.get(key) !== generation || resourceSession(team, member) !== sessionId) return
        const memory = config.memberMemoryMB
        const env = Object.entries(config.memberEnv).sort(([a], [b]) => a.localeCompare(b))
        const requirements = [
            ['processTreeMemoryLimit', memory > 0, `单棵进程树的提交内存上限（${memory} MB）`, memory],
            ['sessionMemoryLimit', memory > 0, `同会话多棵进程树共享内存总额（${memory} MB）`, memory],
            ['sessionEnv', env.length > 0, `本会话请求的环境变量原样落实（${env.map(([key]) => key).join('、')}）`, env],
        ]
        const items = published.get(key)?.items ?? new Map()
        for (const [capability, required, description, fact] of requirements) {
            const previous = items.get(capability)
            if (!required || resources[capability]) {
                if (previous !== undefined) closeResourceItem(items, capability, previous)
                continue
            }
            const executorId = resources.executorId
            const signature = JSON.stringify([sessionId, executorId, fact])
            if (previous?.signature === signature) continue
            const identity = executorId === null ? '认不出本会话执行方，无法确认该项' : `执行方 ${executorId} 本次未声明可确认满足该项`
            const detail = { sessionId, text: `team ${team} 的成员 ${member} 需要${description}；${identity}。`,
                data: { subject: `${team}/${member}/${sessionId}/${capability}`, executorId, capability, persistent: true } }
            core.report('team/no-resource-guard', detail)
            items.set(capability, { signature, detail })
            published.set(key, { team, member, items })
        }
        if (items.size === 0) published.delete(key)
    }
    async function noteUnguarded() {
        await ready
        if (resourcesClosed) return
        const members = new Map([...published].map(([key, { team, member }]) => [key, [team, member]]))
        for (const roster of ledger.teams()) {
            for (const member of Object.keys(roster.members ?? {})) members.set(`${roster.team}/${member}`, [roster.team, member])
        }
        await Promise.all([...members.values()].map(([team, member]) => checkMemberResources(team, member)))
    }
    async function checkSessionResources(sessionId) {
        await ready
        if (resourcesClosed) return
        const id = String(sessionId)
        const owner = memberOf(id)
        const members = new Map()
        if (owner !== null) members.set(`${owner.team}/${owner.member}`, [owner.team, owner.member])
        for (const [key, { team, member, items }] of published) {
            if ([...items.values()].some(item => item.detail.sessionId === id)) members.set(key, [team, member])
        }
        await Promise.all([...members.values()].map(([team, member]) => checkMemberResources(team, member)))
    }
    ctx.effect(() => {
        const offRole = core.sessions.on('changed', () => { void noteUnguarded().catch(resourceInternal) })
        const offModel = ctx.on('session/event', (session, event) => {
            if (event?.type === 'model/selection') void checkSessionResources(session.id).catch(resourceInternal)
        }, { global: true })
        const offAgent = ctx.on('agent/created', ({ agent }) => {
            if (agent?.session?.id !== undefined) void checkSessionResources(agent.session.id).catch(resourceInternal)
        })
        const offTurn = core.hooks.on('turnStart', ({ sessionId }) => { void checkSessionResources(sessionId).catch(resourceInternal); return {} }, { id: 'team-resource-observation' })
        return () => {
            resourcesClosed = true
            offTurn(); offModel(); offAgent(); offRole()
            for (const { items } of published.values()) {
                for (const [capability, previous] of items) closeResourceItem(items, capability, previous)
            }
            published.clear()
            resourceGenerations.clear()
        }
    }, 'team-framework: resource observations')

    // 账本与宿主启动完成后核对已有绑定并恢复排队。
    ready.then(() => ctx.get('loader')?.await()).then(() => {
        if (resourcesClosed) return
        void noteUnguarded().catch(resourceInternal)
        return drain()
    }).catch(error => core.report('team/internal', { text: `team 账本打不开（${describeError(error)}）` }))
}
