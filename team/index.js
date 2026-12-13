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
 * - 分支和合流见 merge.js：每个成员一个工作树和分支，主线由钩子保护，审核和符合条件的作者可经 `team_merge_prepare` / `team_merge_apply` 合入，
 *   标了要用户批准、还没批的合不进去。
 * - 面板（第 5 步，client.js）经 routes.js 的主人路由读写：用户在群里发言、批准、不批、拍板，记录写 `recordedBy: 'ui'`。
 * - 中枢不是成员：能发群消息、读账本、代录用户的批准、改名册、导出账本；群消息默认不送给中枢，只收上升。
 *
 * @module @loveandbeepbrother/dsh-galatea-team
 */

import { openStorageDomain, sqliteDomainPath } from '@loveandbeepbrother/dsh-galatea/storage'
import { describeError, worktreeWriters } from '@loveandbeepbrother/dsh-galatea/executor'
import { mkdir, opendir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BLOCKS, BLOCK_NAMES, DECISION_KINDS, KINDS, LedgerError, OUTSIDERS, RUNNERS, STATUSES, createLedger, exportMarkdown, isClosed, localTime, teamDomainSpec } from './ledger.js'
import { BOUND_NOTE_KEY, createFreshStarts, modelChanged } from './fresh.js'
import { createMerge } from './merge.js'
import { OriginalRouteError, registerTeamRoutes, startOfDayBeijing, usageSince } from './routes.js'
import { formatDecisionBatch, formatDecisionRelay } from './relay.js'
import { createGroupSync } from './group-sync.js'
import { createPauseController, isPauseReason } from './pause.js'

export { createLedger, exportMarkdown, teamDomainSpec } from './ledger.js'
export { MERGE_ENV, createMerge, hookScript } from './merge.js'
export { ROUTE_PREFIX, startOfDayBeijing, usageSince } from './routes.js'

export const name = 'team-framework'
export const inject = ['core', 'storageDomain']

const SOURCE = 'team-message'
const STEER_RECEIPTS = Object.freeze({
    ready: '正在跑：整条插进它这一轮',
    queued: '正在跑：已交入本轮，下一步给模型',
    'waiting-background': '正在跑：对方在等后台任务，任务回来时交入',
    deferred: '正在跑（本条未能插进本轮）：已入箱，等下一轮交',
    unsupported: '正在跑（当前执行方不支持轮中插话）：已入箱，等下一轮交',
})
const ESCALATION_SOURCE = 'team-escalation'
const SPEAKER = Object.freeze({ kind: 'program', plugin: name })
const LATE_RECEIPT_MS = 60_000
const MAX_ORIGINAL_BYTES = 50 * 1024 * 1024
const MAX_ORIGINAL_ENTRIES = 100
const ORIGINAL_MIME = new Map([
    ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'], ['.gif', 'image/gif'], ['.bmp', 'image/bmp'], ['.svg', 'image/svg+xml'],
    ['.mp4', 'video/mp4'], ['.webm', 'video/webm'],
])
const ORIGINAL_ORDER = { image: 0, file: 1, dir: 2 }
const originalNames = new Intl.Collator('zh-CN', { numeric: true })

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
function sameAcceptanceItems(currentList, nextList) {
    return currentList?.length > 0 && Array.isArray(nextList) && currentList.length === nextList.length
        && currentList.every((item, index) => item.id === nextList[index]?.id && item.text === nextList[index]?.text)
}

const noticeFailureHelp = ' If noticeFailed is true, tell the user: 决定已记入账本，但群通知失败。'

export const Config = Schema.object({
    maxPostChars: Schema.natural().default(800).description('team_post 和 team_escalate 正文的字数上限（按 Unicode 字符数，超了报错退回不截断；0 为不限）'),
    maxChain: Schema.natural().default(8).description('同一串回复里成员之间连续 @ 的上限，到了就不再叫醒，转给制作人'),
    maxTurnsPerHour: Schema.natural().default(20).description('每个成员每小时最多开几轮（派活结果交回、群消息叫醒都算）'),
    maxRunning: Schema.natural().default(2).description('每个 team 同时在跑的 Claude 成员上限'),
    maxRunningByTeam: Schema.dict(Schema.natural()).default({})
        .description('按 team 名设的同时在跑的 Claude 成员上限；没写的 team 用 maxRunning'),
    quotaWindow: Schema.string().default('five_hour').description('看哪个额度窗口'),
    quotaLimit: Schema.number().default(0.7).description('额度窗口用到这个比例时，成员的新轮排队'),
    queueCheckSeconds: Schema.natural().default(30).description('多久看一次排队的叫醒'),
    gamePause: Schema.object({
        enabled: Schema.boolean().default(true).description('检测 Windows Steam RunningAppID != 0 时自动暂停 team 非用户触发的新轮'),
        pollSeconds: Schema.natural().min(5).default(15).description('检测 Steam 游戏状态的间隔（秒）'),
        cooldownSeconds: Schema.natural().default(180).description('游戏退出后等待多少秒再自动放行排队轮次'),
    }).default({}),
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
    groupSync: Schema.dict(Schema.object({
        bindingTarget: Schema.string().required(),
        groupOpenid: Schema.string().required(),
        names: Schema.dict(Schema.string()).default({})
            .description('成员显示名映射；未写按默认角色或成员名'),
        inbound: Schema.object({
            enabled: Schema.boolean().default(false)
                .description('把 QQ 群用户原话记入 team 账本，按点名或默认名单叫醒成员'),
            defaultWake: Schema.union([Schema.const('all'), Schema.const('producer'), Schema.array(Schema.string())]).default('all')
                .description('用户未点名时叫醒全员、制作人或指定成员名单'),
            aliases: Schema.dict(Schema.array(Schema.string())).default({})
                .description('成员的 @ 点名别名，大小写不敏感，自动包含成员 ID 和显示名'),
            maxMemberWakesSinceUser: Schema.natural().default(6)
                .description('用户上次发言后成员互相 @ 叫醒的上限，0 为不限'),
        }).default({}),
    })).default({})
        .description('按 team 名设 QQ 群同步目标。bindingTarget 填已绑制作人会话的 QQ 群号，groupOpenid 填官方机器人观察到的同一群的 openid'),
})

/** 目录在不在某个目录下面（Windows 上不分大小写）。 */
export function isInside(root, path) {
    const norm = value => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
    const rel = relative(norm(root), norm(path))
    // 只有“..”本身或以“../”开头才是在外面；“..work”这种名字的子目录还在里面。
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
}

export function resolveGroupInboundTargets(text, roster, groupConfig) {
    const members = Object.keys(roster.members)
    const aliases = new Map()
    for (const member of members) {
        const names = [member, groupConfig.names?.[member], ...(groupConfig.inbound?.aliases?.[member] ?? [])]
        for (const name of names) {
            const alias = name?.trim().toLowerCase()
            if (!alias) continue
            if (!aliases.has(alias)) aliases.set(alias, new Set())
            aliases.get(alias).add(member)
        }
    }
    const ordered = [...aliases.keys()].sort((a, b) => b.length - a.length)
    const input = String(text ?? '')
    const mentioned = new Set()
    for (const match of input.matchAll(/(?<![a-zA-Z0-9_])[@＠]/g)) {
        const tail = input.slice(match.index + 1)
        if (/^(?:全体|all|所有人)(?![a-z0-9])/i.test(tail)) return members
        const lower = tail.toLowerCase()
        const alias = ordered.find(name => lower.startsWith(name)
            && (!/[a-z0-9]$/.test(name) || !/[a-zA-Z0-9]/.test(tail.charAt(name.length))))
        if (alias !== undefined) for (const member of aliases.get(alias)) mentioned.add(member)
    }
    if (mentioned.size > 0) return members.filter(member => mentioned.has(member))
    const defaultWake = groupConfig.inbound?.defaultWake ?? 'all'
    let targets = members
    if (defaultWake === 'producer') targets = members.filter(member => roster.members[member].kind === 'producer')
    if (Array.isArray(defaultWake)) targets = [...new Set(defaultWake)].filter(member => Object.hasOwn(roster.members, member))
    return targets.length > 0 ? targets : members
}

/** 叫醒时交给成员的群消息及本轮回复方式。 */
export function wakeText(team, list, { servesGroup = false, groupInbound = false } = {}) {
    const lines = list.map((message) => {
        const extra = [message.replyTo !== null ? `回复 #${message.replyTo}` : '', message.task !== null ? `关联 ${message.task}` : ''].filter(Boolean).join('，')
        const to = message.to === 'all' ? '紧急 @全体' : `@${message.to.join(' @')}`
        return `#${message.seq} ${message.from} ${to}${extra ? `（${extra}）` : ''}：\n${message.text}`
    })
    const group = servesGroup && !groupInbound ? ['（这一轮的回复不发到你接的群里；要让用户在群里看到，用 assistant_channel_send。）'] : []
    const userReply = groupInbound && list.some(message => message.from === 'user')
        ? ['回复用户请用 team_post（to 写 ["user"]，replyTo 写消息序号），也可直接在本轮写出回复（系统会自动带你的名字前缀发进 QQ 群）；需要追问其他成员再 @ 对应成员名。']
        : []
    return [`【team ${team} 群消息】`, ...group, ...lines, '', '回复用 team_post（replyTo 写消息序号）；要看前后文用 team_read。', ...userReply].join('\n')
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
    const groupMappings = config.groupSync ?? {}
    const groupMapping = team => Object.hasOwn(groupMappings, team) && groupMappings[team]?.bindingTarget ? groupMappings[team] : null
    const syncTeams = Object.keys(groupMappings).filter(team => /^[a-z0-9-]+$/.test(team) && groupMapping(team))
    /** 会话绑成成员时最多等账本多久才报一条（测试可改短）。 */
    let domain
    const ready = openStorageDomain(ctx, teamDomainSpec, sqliteDomainPath(ctx, teamDomainSpec)).then(async (opened) => {
        domain = opened
        await pauseController.loadManual()
        await pauseController.poll()
        if (!disposed) pauseController.start()
        if (syncTeams.length > 0) return Promise.all(syncTeams.map(team => ledger.initializeGroupSync(team)))
    })
    ctx.effect(() => () => domain?.close?.(), 'team-framework: domain')
    let groupSyncStarted = false
    const ledger = createLedger(table => domain.table(table), {
        now,
        groupTarget: team => groupMapping(team)?.bindingTarget ?? null,
        groupChanged: team => { if (groupSyncStarted) groupSync.request(team) },
    })
    ctx.inject(['ruleReview'], sub => {
        const ruleReview = sub.get('ruleReview')
        if (ruleReview === undefined) return
        sub.effect(() => ruleReview.registerRules('team-templates', () => [{
            id: 'team-templates', paths: ['teams/_templates/**'],
            audience: 'team 建新成员或重置角色时用作角色模板；修改会影响后续新建团队成员的初始设定与规矩。',
        }]), 'team-framework: rule-review templates')
        sub.effect(() => ruleReview.registerProjectRoots('team-repos', () => domain ? ledger.teams()
            .filter(team => Object.keys(team.members).length > 0)
            .flatMap(({ repo }) => repo ? [repo.path, repo.worktrees] : []) : []), 'team-framework: rule-review roots')
    })
    const pauseController = createPauseController({
        config: config.gamePause, now, readSteamAppId: deps.readSteamAppId,
        loadManual: () => ledger.pauseState(),
        saveManual: record => ledger.setPauseState(record),
        onResume: () => {
            if (!disposed && unregisterAdmission) {
                drain().catch(error => ctx.logger?.debug?.(`team-framework: 恢复叫醒队列失败（${describeError(error)}）`))
            }
        },
        logger: ctx.logger,
    })
    ctx.effect(() => () => pauseController.stop(), 'team-framework: pause')
    function groupAccountSession(team) {
        const producers = core.sessions.membersOf(team).filter(id => memberOf(String(id))?.kind === 'producer').map(String)
        return producers.find(id => core.exits.servedBy(id).some(item => item.as === 'group')) ?? (producers.length === 1 ? producers[0] : null)
    }
    const groupSync = createGroupSync({
        ledger,
        configOf: groupMapping,
        accountSession: groupAccountSession,
        channels: () => core.drain.active ? null : ctx.get('assistantChannels'),
        async reportNotices(team, key, text) {
            const result = await core.deliver('hub', {
                key: `team-group-sync-${team}-${groupMapping(team).bindingTarget}-${key}`,
                text: `team ${team} 的 QQ 群同步\n${text}`,
                source: { kind: ESCALATION_SOURCE, key: `${team}:${key}` }, reply: { to: 'none' }, speaker: SPEAKER,
            })
            return result?.status === 'delivered' || result?.status === 'duplicate'
        },
        logUnknown: (team, label) => ctx.logger.warn(`team ${team} 的 QQ 群同步补发后结果不明：${label}`),
        reportError: (team, error) => core.report('team/group-sync', { text: `team ${team} 的 QQ 群同步出错（${describeError(error)}）` }),
    })
    function groupSyncTarget(sessionId) {
        const owner = memberOf(String(sessionId))
        if (owner?.kind !== 'producer') return null
        return ledger.groupState(owner.team)?.bindingTarget ?? null
    }
    const inboundTeams = syncTeams.filter(team => groupMapping(team).inbound?.enabled === true)
    const inboundTeam = groupId => inboundTeams.find(team => groupMapping(team).bindingTarget === String(groupId))
    const hasGroupInbound = groupId => inboundTeam(groupId) !== undefined
    async function notifyGroupImageFailure(team, sourceKey, text) {
        const mapping = groupMapping(team)
        const deliveryKey = `team-${team}-qq-${mapping.bindingTarget}-image-${sourceKey}`
        let reason
        try {
            const channels = ctx.get('assistantChannels')
            let result = await channels?.sendProgramGroup?.({ target: { platform: 'qq', groupOpenid: mapping.groupOpenid }, text, deliveryKey })
            if (result?.status === 'failed') {
                const sessionId = groupAccountSession(team)
                if (sessionId !== null) {
                    result = await channels.sendProgramGroup({
                        target: { platform: 'qq-account', groupId: mapping.bindingTarget, sessionId }, text, deliveryKey, fallback: true,
                    })
                }
            }
            if (result?.status === 'sent') return
            reason = result?.status ?? '渠道服务不可用'
        } catch (error) {
            reason = describeError(error)
        }
        core.report('team/group-image-notice-failed', {
            text: `team ${team} 的群图片失败通知发送结果：${reason}`,
            data: { team, sourceKey, reason },
        })
    }
    async function admitGroupMessage({ groupId, bindingId, platformMessageId, text, images = [], spokeAt, receivedAt }) {
        await ready
        const team = inboundTeam(groupId)
        if (team === undefined) return null
        const roster = ledger.roster(team)
        if (roster === null || Object.keys(roster.members).length === 0) return { status: 'failed', reason: 'team 名册未就绪' }
        const sourceKey = `group-in:${bindingId}:${platformMessageId}`
        const mapping = groupMapping(team)
        let admittedImages = []
        if (images.length > 0) {
            try {
                const input = images.map(({ mediaType, data }) => ({ type: 'image', mediaType, data }))
                const blocks = await ctx.get('attachments')?.admitPromptContent?.(input)
                if (blocks === undefined) throw new Error('附件服务不可用，无法保存图片')
                admittedImages = blocks.map(({ attachment }) => ({ attachment }))
            } catch (error) {
                const reason = `图片准入失败（${describeError(error)}）`
                const body = String(text ?? '').trim() === ''
                    ? `刚才的图片未能送达：${reason}；请检查图片或分批重发。`
                    : `刚才的消息（含文字和图片）未能送达：${reason}；请调整图片后连同文字一起重发。`
                await notifyGroupImageFailure(team, sourceKey, body)
                return { status: 'accepted', imageFailed: true, reason }
            }
        }
        const targets = resolveGroupInboundTargets(text, roster, mapping)
        const message = await ledger.post(team, { from: 'user', to: targets, text: text ?? '', raw: true, sourceKey, allowEmptyText: admittedImages.length > 0 })
        const imageFailures = []
        const timing = Number.isSafeInteger(spokeAt) && spokeAt >= 0
            && Number.isSafeInteger(receivedAt) && receivedAt >= 0
            && receivedAt - spokeAt >= LATE_RECEIPT_MS ? { spokeAt, receivedAt } : undefined
        await route(team, message, {
            images: admittedImages,
            onImageFailure: admittedImages.length === 0 ? undefined : failure => imageFailures.push(failure),
            timing,
        })
        if (imageFailures.length > 0) {
            const reason = imageFailures.map(({ member, reason }) => {
                const displayName = Object.hasOwn(mapping.names, member) ? mapping.names[member] : member
                return `${displayName || member}（${reason}）`
            }).join('、')
            await notifyGroupImageFailure(team, sourceKey, `以下成员暂未收到刚才的图片：${reason}。请在成员上线或恢复后重发图片。`)
        }
        return { status: 'accepted', team, seq: message.seq, targets: message.to }
    }
    if (syncTeams.length > 0) {
        ctx.provide('assistantTeam', Object.freeze({ groupSyncTarget, hasGroupInbound, admitGroupMessage }))
        ctx.effect(() => groupSync.close, 'team-framework: QQ group sync')
    }
    function requestGroupSync() {
        if (groupSyncStarted) for (const team of syncTeams) groupSync.request(team)
    }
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
    function beforeActive(sessionId, executor) {
        const blocked = memoryWait(sessionId) ?? windowsAclBlock(executor)
        if (blocked !== null) return blocked
        for (const writer of memberWriter({ sessionId, executor })) {
            const busy = writers.conflict(writer.path, writer)
            if (busy) return busy
        }
        return null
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
    function memberSessionOf(team, member) {
        if (domain === undefined || !Object.hasOwn(ledger.roster(team)?.members ?? {}, member)) return null
        return sessionOf(team, member)
    }
    function producerSessionOf(team) {
        if (domain === undefined) return null
        const ids = ledger.membersOfKind(team, 'producer').map(member => sessionOf(team, member)).filter(id => id !== null)
        return ids.length === 1 ? ids[0] : null
    }
    async function scanTeamDocs() {
        await ready
        const candidates = []
        const unreadableRoots = []
        for (const { team, repo } of ledger.teams()) {
            if (repo === undefined) continue
            const ownerSessionId = producerSessionOf(team)
            const ownerLabel = `${team} 制作人`
            let status
            try {
                await (await opendir(repo.path)).close()
            } catch {
                status = 'unreadable'
                unreadableRoots.push(repo.path)
            }
            for (const file of ['AGENTS.md', 'CLAUDE.md']) {
                const candidate = { categoryId: 'team.agents', path: join(repo.path, file), label: file, ownerSessionId, ownerLabel }
                candidates.push(status === undefined ? candidate : { ...candidate, status })
            }
        }
        return { candidates, unreadableRoots }
    }
    const activeTurnBySession = new Map()
    const postedTurns = new Set()
    if (inboundTeams.length > 0) {
        ctx.on('session/event', (session, event) => {
            if (event?.type !== 'turn/start' && event?.type !== 'turn/end') return
            const sessionId = String(session.id)
            const turn = event.data.turn
            const owner = memberOf(sessionId)
            if (event.type === 'turn/start') {
                if (owner !== null && inboundTeams.includes(owner.team)) activeTurnBySession.set(sessionId, turn)
                return
            }
            if (activeTurnBySession.get(sessionId) !== turn) return
            activeTurnBySession.delete(sessionId)
            const posted = postedTurns.delete(`${sessionId}:${turn}`)
            if (posted || event.data.reason?.kind !== 'completed' || owner === null || !inboundTeams.includes(owner.team)) return
            void postTurnReply(sessionId, turn, owner).catch(error => {
                core.report('team/group-sync', { sessionId, text: `team ${owner.team} 的回复代发失败（${describeError(error)}）` })
            })
        }, { global: true })
    }
    async function postTurnReply(sessionId, turn, { team, member }) {
        const routed = await core.turnRoute(sessionId, turn)
        if (!routed?.trigger) return
        const events = await core.readEvents(sessionId)
        const source = events.find(event => event.type === 'user/message' && event.data.id === routed.trigger)?.data.source
        if (source?.kind !== SOURCE || !source.key?.startsWith(`${team}:`)) return
        const triggerSeq = Number(source.key.slice(team.length + 1))
        const trigger = ledger.message(team, triggerSeq)
        if (trigger?.from !== 'user' || !trigger.sourceKey?.startsWith('group-in:')) return
        const reply = await core.replyOf(sessionId, turn, events)
        if (reply.kind !== 'reply' || reply.text.trim() === '') return
        await ledger.post(team, { from: member, to: ['user'], replyTo: triggerSeq, text: reply.text, sourceKey: `turn-reply:${sessionId}:${turn}` })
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
    // 核心等待记录只有轮号，恢复时靠这份记录保留用户发话的准入待遇。
    const admissionTurns = new Map()
    ctx.on('agent/disposed', ({ agent }) => admissionTurns.delete(String(agent.session.id)))
    // 会话绑成成员（换执行方时新开一个、中枢重新 assign）：附一段说明给它的下一轮，写明角色和名下还开着的条目。
    // 不换对话：绑上的也可能是一个聊过的会话，换掉会丢上下文；新会话第一次选模型也认不出是“换了模型”，靠这里补上。
    // 账本还没打开时先等它，不把“还不知道”当成不是成员。
    // 说明每个会话一份（同一个键）：原来是成员的（解绑、改绑）先撤掉旧的，再按新归属附新的；
    // 新的附不上、或者新成员不在名册里，也不会留着旧身份。撤和附按调用先后写进存储域，不会颠倒。
    ctx.effect(() => core.sessions.on('changed', ({ sessionId, from, to }) => {
        const id = String(sessionId)
        if (from === 'team') {
            admissionTurns.delete(id)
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
    function memoryWait(sessionId) {
        return core.memoryGuard?.held(sessionId) ? '内存守护暂缓开轮，等待提交量降回恢复线' : null
    }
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
            if (turn || memoryWait(sessionId) !== null || now() >= record.expiresAt || (record.blockedTurn !== null && record.blockedTurn !== core.turnGate.waiting('team').find(value => value.sessionId === sessionId)?.blockedTurn)) {
                justWoken.delete(sessionId)
            }
        }
    }
    async function isClaudeMember(sessionId) {
        const executor = await core.executors.executorOf(sessionId)
        if (executor === undefined || executor.id === 'agent-sdk') return true
        try {
            const { value } = await core.settings.resolve(sessionId, 'core.model')
            const slash = value.indexOf('/')
            const provider = value.slice(0, slash)
            const model = value.slice(slash + 1)
            return provider === 'agent-sdk' || /^anthropic(?:$|[-_.])/i.test(provider) || /^claude(?:$|[-_.])/i.test(model)
        } catch { return true }
    }
    const isHumanSpeaker = speaker => ['user', 'party'].includes(speaker?.kind)
    async function judgeMember(team, member, sessionId, human, extraSessions = []) {
        const held = memoryWait(sessionId)
        if (held !== null) return { wait: held }
        const quotaReason = await quotaWait(sessionId)
        if (quotaReason !== null) return { wait: quotaReason }
        const entry = ledger.memberOf(team, member)
        if (entry === null) throw new Error(`team ${team} 的成员 ${member} 不在账本名册里`)
        if (!human) {
            const pauseReason = await pauseController.waitReason()
            if (pauseReason !== null) return { wait: pauseReason }
            if (ledger.turnsWithin(team, member, now()) >= config.maxTurnsPerHour) return { wait: `这一小时已经开了 ${config.maxTurnsPerHour} 轮` }
            if (await isClaudeMember(sessionId)) {
                const busyIds = new Set([...activeTeamSessions(), ...extraSessions].filter(id => id !== sessionId && core.sessions.teamOf(id)?.team === team))
                const running = (await Promise.all([...busyIds].map(isClaudeMember))).filter(Boolean).length
                const limit = config.maxRunningByTeam[team] ?? config.maxRunning
                if (running >= limit) return { wait: `已经有 ${running} 个 Claude 成员在跑` }
            }
        }
        return { ok: true }
    }
    async function admit(sessionId, info) {
        const id = String(sessionId)
        const owner = core.sessions.teamOf(id)
        if (owner === null) throw new Error(`准入会话 ${sessionId} 不再属于 team`)
        const human = (info.inputs ?? []).some(input => isHumanSpeaker(input.speaker))
        admissionTurns.set(id, { turn: info.turn, human })
        return judgeMember(owner.team, owner.member, id, human)
    }
    async function preAdmit(team, member, sessionId, human, justWoken = []) {
        return judgeMember(team, member, sessionId, human, justWoken)
    }
    let disposed = false
    let unregisterAdmission
    let startupReplayError
    ready.then(() => {
        if (disposed) return
        try {
            unregisterAdmission = core.turnGate.register('team', {
                admit,
                beforeActive,
                admitted(sessionId) {
                    const owner = core.sessions.teamOf(String(sessionId))
                    if (owner === null) return
                    ledger.noteTurn(owner.team, owner.member, now()).catch(error => core.report('team/internal', { text: `记录成员开轮出错（${describeError(error)}）` }))
                },
            })
        } catch (error) {
            startupReplayError = `team 准入登记失败，插件无法执行：${describeError(error)}`
            core.report('team/internal', { text: startupReplayError })
        }
    }).catch(error => {
        startupReplayError = `team 账本打开失败，插件无法执行：${describeError(error)}`
        core.report('team/internal', { text: startupReplayError })
    })
    ctx.effect(() => () => { disposed = true; unregisterAdmission?.() }, 'team-framework: admission')
    async function resumeForMemory(sessionId, text, { key, release }) {
        await ready
        const owner = memberOf(sessionId)
        if (owner === null) return { status: 'unavailable', reason: '会话已不在 team 名册里' }
        await core.effort.fit(sessionId)
        const result = await core.deliver(sessionId, {
            key,
            text: `【team ${owner.team} 通知】\n${text}`,
            source: { kind: SOURCE, memoryResume: key }, speaker: SPEAKER, reply: { to: 'none' },
            // 先放到下一步，和被保留的输入进同一轮。这里仍暂缓开轮。
            wake: 'none',
        })
        if (result.status !== 'delivered' && result.status !== 'duplicate') return result
        release()
        return core.wake(sessionId, { key: `${key}-wake`, by: name })
    }
    /** 按投递序号取账本原件；逐条依据账本发言人分类，查询不会推进已读位置。 */
    async function readMessages(team, seqs) {
        await ready
        const messages = []
        for (const seq of seqs) {
            const original = ledger.message(team, seq)
            if (original === null) continue
            const { from, at, text, sourceKey } = original
            messages.push({ seq, from, at, text, sourceKey, speaker: speakerOf(team, from) })
        }
        return messages
    }
    ctx.provide('team', { resumeForMemory, readMessages, producerSessionOf, memberSessionOf, get startupReplayError() { return startupReplayError } })
    ctx.effect(() => core.sizeLimits.registerScanner('team-docs', scanTeamDocs), 'team-framework: repository document sizes')

    async function deliverTo(team, member, sessionId, list, { wake, onDelivered, images, timing } = {}) {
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
            const held = memoryWait(sessionId)
            const last = group.messages.at(-1)
            if (held !== null && !last.sourceKey?.startsWith('group-in:')) return { status: 'memory-wait', reason: held }
            const teamSeqs = group.messages.map(message => message.seq)
            try {
                result = await core.deliver(sessionId, {
                    key: `team-${team}-${member}-${teamSeqs.join('-')}`,
                    text: wakeText(team, group.messages, {
                        groupInbound: groupMapping(team)?.inbound?.enabled === true,
                        servesGroup: core.exits.servedBy(sessionId).some(item => item.as === 'group')
                            && !ctx.get('assistantChannels')?.teamGroupReplies?.(sessionId),
                    }),
                    source: { kind: SOURCE, key: `${team}:${last.seq}`, teamSeqs }, reply: { to: 'none' }, speaker: group.speaker,
                    link: `${team}:${last.seq}`, ...wake === undefined ? {} : { wake },
                    ...images?.length ? { images } : {},
                    ...timing,
                })
            } catch (error) {
                core.report('team/undelivered', { text: `team ${team} 的消息没交到 ${member}（${describeError(error)}）` })
                return { status: 'unavailable', reason: describeError(error) }
            }
            if (['delivered', 'duplicate', 'held', 'unknown'].includes(result?.status)) {
                await onDelivered?.(teamSeqs)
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
        const hubId = from === 'hub' ? core.sessions.hub?.() : null
        if (hubId != null) return { kind: 'session', sessionId: String(hubId) }
        return SPEAKER
    }
    function routeResultText(result, delivered = '叫醒了') {
        if (result?.status === 'unavailable') return '没交到：消息仍在账本里'
        if (result?.status === 'held') return '部署前排空中，消息已存着'
        if (result?.status === 'unknown') return '投递结果不明：消息可能已交到'
        return delivered
    }

    /** 一条消息发出去以后：@ 到的成员逐个叫醒、提示或排队。交回每个人的去向，给发消息的人看。 */
    async function route(team, message, { wake, images, onImageFailure, timing } = {}) {
        // `none`：不叫醒，并进对方下一次开轮（跑着时赶得上就进这一轮），不单独占一轮。
        const quiet = wake === 'none'
        const members = Object.keys(ledger.roster(team)?.members ?? {})
        const targets = message.to === 'all' ? (message.urgent ? members : []) : message.to.filter(name => name !== 'user')
        const outcome = {}
        pruneJustWoken()
        const chain = ledger.chainLength(team, message.seq)
        const inbound = groupMapping(team)?.inbound
        const maxWakes = inbound?.enabled === true ? inbound.maxMemberWakesSinceUser ?? 6 : 0
        let remaining = maxWakes > 0 && !OUTSIDERS.includes(message.from)
            ? Math.max(0, maxWakes - ledger.memberWakesSinceUser(team, { beforeSeq: message.seq }))
            : Infinity
        let chainBlocked = false
        const groupInput = message.sourceKey?.startsWith('group-in:')
        for (const member of targets.filter(name => name !== message.from)) {
            if (remaining === 0) {
                outcome[member] = `距用户上次发言已达成员互叫上限（${maxWakes} 次），本条已入账但不自动叫醒，等用户发言后重置`
                continue
            }
            remaining -= 1
            const sessionId = sessionOf(team, member)
            if (sessionId === null) {
                outcome[member] = '没上线：消息记下了，上线后能读到'
                onImageFailure?.({ member, reason: '未上线' })
                continue
            }
            if (chain >= config.maxChain) {
                chainBlocked = true
                outcome[member] = `连续 @ 到了上限 ${config.maxChain}，没叫醒；正常推进的话，不带 replyTo 另发一条即可（已通知制作人）`
                continue
            }
            const held = memoryWait(sessionId)
            const activeTurn = activeTurns().find(row => row.sessionId === sessionId)
            const activeExecutor = activeTurn?.executor ?? null
            const steer = !groupInput && !quiet && held === null && activeTurn !== undefined
            // 群来信以用户输入开启一轮，排队交核心准入，图片也随输入保留。
            const decision = groupInput ? { wait: null } : steer || quiet ? { wait: held }
                : await preAdmit(team, member, sessionId, isHumanSpeaker(speakerOf(team, message.from)), [...justWoken.keys()])
            const result = decision.wait ? undefined : await deliverTo(team, member, sessionId, [message], { wake: steer ? 'steer' : wake, images, timing })
            if (result?.status === 'unavailable') onImageFailure?.({ member, reason: result.reason })
            const wait = decision.wait ?? (result?.status === 'memory-wait' ? result.reason : null)
            if (wait !== null) {
                if (quiet) {
                    outcome[member] = `消息留在账本：${wait}`
                    continue
                }
                await ledger.enqueue(team, member, message.seq, wait)
                outcome[member] = `排队：${wait}`
                continue
            }
            if (steer) {
                if (result?.status === 'duplicate') {
                    outcome[member] = '此前已投递'
                } else if (result?.status === 'delivered') {
                    const state = await core.executors.steerState(sessionId, { messageId: result.messageId, executorId: activeExecutor ?? undefined })
                    outcome[member] = STEER_RECEIPTS[state]
                } else {
                    outcome[member] = routeResultText(result)
                }
                continue
            }
            if (quiet) {
                outcome[member] = routeResultText(result, '不叫醒：随它下一轮一起看到')
                continue
            }
            if (['delivered', 'unknown'].includes(result?.status)) rememberJustWoken(sessionId, (core.turnGate.waiting('team')).find(value => value.sessionId === sessionId)?.blockedTurn ?? null)
            else if (['duplicate', 'unavailable', 'nothing', 'held', 'draining'].includes(result?.status)) justWoken.delete(sessionId)
            outcome[member] = routeResultText(result)
        }
        if (chainBlocked || (maxWakes === 0 && chain >= config.maxChain && targets.length > 0)) await chainStop(team, message)
        return outcome
    }
    async function chainStop(team, message) {
        const producers = ledger.membersOfKind(team, 'producer')
        if (producers.length === 0) {
            core.report('team/chain-limit', { text: `team ${team} 第 ${message.seq} 条连续 @ 到上限，名册里没有制作人可以转` })
            return
        }
        const note = await ledger.post(team, { from: 'system', to: producers, replyTo: null, task: message.task, text: `第 ${message.seq} 条所在的那串回复，成员之间已经连续 @ 了 ${config.maxChain} 次，程序停止叫醒对方。正常推进的话，下一个该动的人不带 replyTo 另发一条即可；制作人只在来回打转时介入（team_read 看那一串）。` })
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
        const orderTime = candidate => Math.min(candidate.queued?.since ?? Infinity, candidate.waiting?.firstAt ?? Infinity)
        for (const candidate of [...candidates.values()].sort((a, b) => orderTime(a) - orderTime(b))) {
            const { team, member, sessionId, queued, waiting } = candidate
            try {
                if (memoryWait(sessionId) !== null || isActive(sessionId)) {
                    justWoken.delete(sessionId)
                    continue
                }
                if (!waiting && await memberAclBlock(sessionId) !== null) continue
                if (await core.quota.state(sessionId) === 'limited') continue
                if (await quotaWait(sessionId) !== null) continue
                const state = queued ? ledger.stateOf(team, member) : null
                const snapshot = queued ? [...queued.seqs] : []
                const pending = queued
                    ? snapshot.filter(seq => seq > state.lastRead).map(seq => ledger.message(team, seq)).filter(Boolean)
                    : []
                if (queued && pending.length === 0) {
                    await ledger.removeQueued(team, member, snapshot)
                    if (!waiting) continue
                }
                const admission = admissionTurns.get(sessionId)
                const unknownWaiting = waiting !== null && (admission === undefined || admission.turn !== waiting.blockedTurn)
                const human = (waiting !== null && !unknownWaiting && admission.human)
                    || pending.some(message => isHumanSpeaker(speakerOf(team, message.from)))
                const recoverWaiting = !human && await pauseController.waitReason() !== null
                if (recoverWaiting) {
                    // 重启后由核心用保留的输入重判身份，这一步只叫醒核心等待。
                    if (!unknownWaiting) continue
                } else {
                    const decision = await preAdmit(team, member, sessionId, human, [...justWoken.keys()].filter(id => id !== sessionId))
                    if (decision.wait || memoryWait(sessionId) !== null) {
                        if (decision.wait && pending.length > 0 && queued && isPauseReason(queued.reason) && !isPauseReason(decision.wait)) {
                            await ledger.enqueue(team, member, pending[0].seq, decision.wait)
                        }
                        continue
                    }
                }
                if (waiting && beforeActive(sessionId, (await core.executors.executorOf(sessionId))?.id) !== null) continue
                if (pending.length > 0 && !recoverWaiting) {
                    try {
                        const result = await deliverTo(team, member, sessionId, pending, {
                            onDelivered: seqs => ledger.removeQueued(team, member, seqs),
                        })
                        if (result?.status === 'memory-wait') continue
                        if (['delivered', 'unknown'].includes(result?.status)) rememberJustWoken(sessionId, waiting?.blockedTurn ?? null)
                        else if (['duplicate', 'unavailable', 'nothing', 'held', 'draining'].includes(result?.status)) justWoken.delete(sessionId)
                        if (!['delivered', 'duplicate', 'held', 'unknown'].includes(result?.status)) {
                            core.report('team/undelivered', { text: `team ${team} 的消息没交到 ${member}（${result?.reason ?? result?.status ?? '结果未知'}）` })
                        }
                        // 重复投递没有唤醒核心，仍按原顺序处理该会话的等待项。
                        if (result?.status !== 'duplicate' || !waiting) continue
                    } catch (error) {
                        justWoken.delete(sessionId)
                        core.report('team/undelivered', { text: `team ${team} 的消息没交到 ${member}（${describeError(error)}）` })
                        continue
                    }
                }
                if (waiting) {
                    try {
                        const result = await core.turnGate.wake(sessionId)
                        if (['delivered', 'unknown'].includes(result?.status)) rememberJustWoken(sessionId, waiting.blockedTurn)
                        else if (['duplicate', 'unavailable', 'nothing', 'held', 'draining'].includes(result?.status)) {
                            justWoken.delete(sessionId)
                            if (result.status === 'unavailable' && !recoverWaiting) core.report('team/undelivered', { text: `准入等待的会话 ${sessionId} 没叫醒（${result.reason ?? '不可用'}）` })
                        }
                    } catch (error) {
                        justWoken.delete(sessionId)
                        if (recoverWaiting) ctx.logger?.debug?.(`team-framework: 重判 ${sessionId} 的准入失败（${describeError(error)}）`)
                        else core.report('team/undelivered', { text: `准入等待的会话 ${sessionId} 没叫醒（${describeError(error)}）` })
                    }
                }
            } catch (error) {
                core.report('team/internal', { text: `team ${team} 的成员 ${member} 排队叫醒处理出错（${describeError(error)}）` })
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
        requestGroupSync()
        drain().catch(error => core.report('team/internal', { text: `存着的用户发话交不进去（${describeError(error)}）` }))
    })
    core.drain.onStartupProgress?.(() => {
        requestGroupSync()
        drain().catch(error => core.report('team/internal', { text: `存着的用户发话交不进去（${describeError(error)}）` }))
    })
    ctx.effect(() => {
        const timer = setInterval(() => {
            requestGroupSync()
            drain().catch(() => {})
        }, config.queueCheckSeconds * 1000)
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

    /** 群发言接收方必须显式指定：非空成员名单，或明写 `'all'`（兼容 `['all']`）。不再把缺省 `to` 静默落成广播。 */
    function requirePostTarget(raw) {
        if (typeof raw === 'string' && raw.trim().toLowerCase() === 'all') return 'all'
        if (Array.isArray(raw)) {
            const list = raw.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
            if (list.length === 1 && list[0].toLowerCase() === 'all') return 'all'
            if (list.some(item => item.toLowerCase() === 'all')) {
                throw new LedgerError('to 不能同时混写 "all" 和成员名；发广播请只写 "all"，@ 成员请只写成员名单')
            }
            if (list.length > 0) return list
        }
        throw new LedgerError('必须填 to：写要 @ 的成员名单（如 ["programmer"]），或明写 "all" 发广播（非紧急广播不叫醒任何人）')
    }

    function checkPostLength(text) {
        if (config.maxPostChars <= 0) return
        const body = String(text ?? '').trim()
        const count = Array.from(body).length
        if (count > config.maxPostChars) {
            throw new LedgerError(`消息过长：当前 ${count} 字，超过上限 ${config.maxPostChars} 字（超出 ${count - config.maxPostChars} 字），未发送。细节写进文件或任务卡，群里只写要谁做什么、结论和路径。`)
        }
    }

    const postLengthHelp = config.maxPostChars > 0
        ? ` 正文上限为 ${config.maxPostChars} 个 Unicode 字符。细节写进文件或任务卡，群里只写要谁做什么、结论和路径。`
        : ''

    tool({
        name: 'team_post',
        description: 'Post a message to your team group. "to" is required: pass a non-empty list of members to @ (they are woken or told), or explicitly pass "all" for a broadcast (non-urgent broadcasts wake nobody). '
            + 'For a team synced to QQ, use to: ["user"] to address the user there. Producers may send an urgent broadcast that @s everyone. The hub may post too and must name the team.',
        parameters: {
            text: { type: 'string', required: true, description: 'Message text.' + postLengthHelp },
            to: {
                required: true,
                oneOf: [
                    { type: 'array', items: { type: 'string' } },
                    { type: 'string', const: 'all' },
                ],
                description: 'Required. Non-empty list of member names to @ (wakes them), or "all" for a broadcast (non-urgent broadcast wakes nobody).',
            },
            replyTo: { type: 'number', description: 'Sequence number of the message you reply to.' },
            task: { type: 'string', description: 'Related board item id.' },
            urgent: { type: 'boolean', description: 'Urgent broadcast that @s everyone (producer only).' },
            team: { type: 'string', description: 'Team name (hub only).' },
        },
        run: async (args, actor) => {
            const team = teamFor(actor, args)
            if (args.urgent === true && actor.kind !== 'producer') throw new LedgerError('紧急广播只有制作人能发')
            const to = requirePostTarget(args.to)
            const urgent = args.urgent === true
            const turn = activeTurnBySession.get(actor.sessionId)
            checkPostLength(args.text)
            const message = await ledger.post(team, { from: actor.name, to, urgent, replyTo: args.replyTo ?? null, task: args.task ?? null, text: args.text })
            if (turn !== undefined) postedTurns.add(`${actor.sessionId}:${turn}`)
            if (actor.actor === 'member') await ledger.markRead(team, actor.member, message.seq)
            return {
                seq: message.seq,
                delivered: await route(team, message),
                ...to === 'all' && !urgent ? { note: '这条广播没有叫醒任何人' } : {},
            }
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
            + 'Any member may check off a task’s existing acceptance items and mark the task done once its nonempty checklist is complete. '
            + 'Reviewers and authors who merged their own changes may also update fields on the task linked to that merge. '
            + 'Members may update acceptance and fields when moving an item from review to done. '
            + 'Only the producer and task owner may change checklist IDs, wording, or order. '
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
            const keys = Object.keys(changes)
            const canEdit = actor.kind === 'producer' || current.owner === actor.member
            const keepsAcceptance = changes.acceptance === undefined || sameAcceptanceItems(current.acceptance, changes.acceptance)
            const onlyFlag = keys.every(key => key === 'needsApproval') && changes.needsApproval === true
            const verifying = keys.length > 0 && keys.every(key => key === 'status' || key === 'fields' || key === 'acceptance') && changes.status === 'done' && current.status === 'review'
            const acceptance = changes.acceptance ?? current.acceptance
            const signerClosingTask = current.block === 'task'
                && keys.length > 0 && keys.every(key => key === 'acceptance' || key === 'status')
                && (changes.status === undefined || (changes.status === 'done' && Array.isArray(acceptance)
                    && acceptance.length > 0 && acceptance.every(item => item?.done === true)))
            const mergerClosingMergedTask = current.block === 'task'
                && keys.length > 0 && keys.every(key => key === 'acceptance' || key === 'fields' || key === 'status')
                && (changes.status === undefined || changes.status === 'done')
                && ledger.items(actor.team, { block: 'merge', status: 'done' }).some(m => m.fields.task === current.id && m.fields.mergedSha
                    && (actor.kind === 'reviewer' || (m.createdBy === actor.member && m.updatedBy === actor.member)))
            const allowed = canEdit || (keepsAcceptance && ((current.block === 'merge' && actor.kind === 'reviewer')
                || onlyFlag || verifying || mergerClosingMergedTask || signerClosingTask))
            if (!allowed) throw new LedgerError(`${args.id} 不归你管：制作人能改全部，负责人改自己的，审核改待合流项。成员可勾选已有验收项，全勾后可结卡。待验项的验收人、已合入的关联任务卡的审核员或自合入作者也可更新 fields 并结卡。成员均可标要用户批准`)
            return ledger.update(actor.team, args.id, args.revision, changes, actor.member)
        },
    }, { effect: 'write', team: true, allow: isMember })

    tool({
        name: 'team_escalate',
        description: 'Escalate to the hub (producer and monitor only): touching a fixed decision, a major change that needs the user\'s approval, '
            + 'a conflict with the user\'s direction, spending money, publishing anything, or a serious quota or progress problem.',
        parameters: {
            text: { type: 'string', required: true, description: 'What happened and what you need decided.' + postLengthHelp },
            task: { type: 'string', description: 'Related board item id.' },
        },
        run: async (args, actor) => {
            if (actor?.actor !== 'member' || !['producer', 'monitor'].includes(actor.kind)) throw new LedgerError('只有制作人和监察能上升')
            const text = String(args.text ?? '').trim()
            if (text === '') throw new LedgerError('上升要写清楚是什么事、要谁定什么')
            checkPostLength(text)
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
        description: 'Record the user’s decision with their exact words and the card revision they saw. '
            + 'A producer may only record a decision for an open decide card from the user’s QQ group input this turn. Copy one message exactly, including leading and trailing whitespace. '
            + 'If the proposal changed, ask the user to reply again after the latest revision reaches the group.' + noticeFailureHelp,
        parameters: {
            team: { ...text, description: 'Team name, required for the hub.' },
            id: { ...requiredText, description: 'Board item id.' },
            expectedRevision: { type: 'integer', required: true, description: 'Card revision shown to the user.' },
            kind: { ...requiredText, enum: DECISION_KINDS },
            choice: { ...text, description: 'For choose, the option id or "other".' },
            note: { ...text, description: 'The user’s comment, including what to do for a custom choice.' },
            quote: { ...requiredText, description: 'Exact words of the user.' },
            source: { ...text, description: 'Hub only: required message id, time and channel. Derived from the original group message for producers.' },
        },
        run: async (args, actor) => {
            const team = teamFor(actor, args)
            if (actor.actor === 'hub') return recordDecision(team, args.id, args, `hub:${actor.sessionId}`)
            if (actor.kind !== 'producer') throw new LedgerError('只有中枢和制作人能代录用户的决定')
            const groupId = groupMapping(team)?.bindingTarget
            if (groupId === undefined) throw new LedgerError(`team ${team} 尚未配置 QQ 群同步（groupSync），制作人暂时不能代录，请交中枢代录`)
            const original = await ctx.get('assistantChannels')?.groupDecisionInput?.({ sessionId: actor.sessionId, groupId, quote: args.quote })
            if (!original) throw new LedgerError('只可代录本轮交给你的、用户在本 team QQ 群里发的单条原话')
            return recordDecision(team, args.id, { ...args, ...original }, `${actor.member}:${actor.sessionId}`, actor.member)
        },
    }, { effect: 'write', team: true, allow: who => isHub(who) || (isMember(who) && memberOf(who.sessionId)?.kind === 'producer') })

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
        name: 'team_pause',
        description: 'Read team pause status, pause team, or resume from manual pause.',
        parameters: { action: { ...requiredText, enum: ['status', 'pause', 'resume'] }, reason: text },
        run: ({ action, reason }) => action === 'status'
            ? pauseController.status()
            : pauseController.setManual({ paused: action === 'pause', reason: action === 'pause' ? reason : undefined, by: 'hub' }),
    }, { effect: 'write', allow: isHub })

    function pauseSummary() {
        const { paused, source, reason, steam } = pauseController.status()
        return { paused, source, reason, appId: steam.appId, cooldownUntil: steam.cooldownUntil }
    }
    function projectPauseReason(reason, pause) {
        return pause.paused && isPauseReason(reason) ? pause.reason : reason
    }
    function queueReasonText({ reason, position, occupied, maxProcesses }) {
        const label = reason === 'memory' ? '等 CLI 内存余量' : '等 CLI 进程位'
        return `${label}（第 ${position} 位，${occupied}/${maxProcesses} 占用）`
    }

    tool({
        name: 'team_list',
        description: 'List teams, member sessions, CLI queues, team-message queues with message numbers, and core admission waits with their blocking reasons. Members see their own team.',
        parameters: {},
        run: async (_args, actor) => {
            if (actor === null) throw new LedgerError('只有 team 成员和中枢能用')
            const list = actor.actor === 'member' ? [ledger.roster(actor.team)] : ledger.teams()
            const pause = pauseSummary()
            return Promise.all(list.filter(Boolean).map(async value => ({
                team: value.team,
                members: Object.fromEntries(await Promise.all(Object.entries(value.members).map(async ([member, entry]) => {
                    const sessionId = sessionOf(value.team, member)
                    const queue = sessionId === null ? null : await core.executors.queueState(sessionId)
                    const queued = queue === null ? {} : {
                        queued: { reason: queue.reason, since: queue.since, position: queue.position, occupied: queue.occupied, maxProcesses: queue.maxProcesses },
                    }
                    return [member, { ...entry, online: sessionId !== null, running: queue === null && sessionId !== null && isActive(sessionId), ...queued }]
                }))),
                pause,
                queued: ledger.queued(value.team).map(entry => ({ member: entry.member, messages: entry.seqs, reason: projectPauseReason(entry.reason, pause) })),
                admissionWaiting: (core.turnGate.waiting('team')).flatMap(waiting => {
                    const owner = core.sessions.teamOf(waiting.sessionId)
                    return owner?.team === value.team
                        ? [{ member: owner.member, sessionId: waiting.sessionId, cause: waiting.cause, reason: projectPauseReason(waiting.reason, pause), firstAt: waiting.firstAt, lastAt: waiting.lastAt, blockedTurn: waiting.blockedTurn }]
                        : []
                }),
            })))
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
            + 'except through team_merge_apply, and creates a worktree with branch role/<member> for each roster member (existing ones are kept). '
            + 'Set reviewPaths to enable author merges for changes outside those paths.',
        parameters: {
            team: { type: 'string', required: true, description: 'Team name.' },
            path: { type: 'string', required: true, description: 'Absolute path of the repository root (main checked out).' },
            main: { type: 'string', description: 'Main branch name, default main.' },
            test: { type: 'string', description: 'Command run on the rebased code before merging (headless tests); omit for none.' },
            reviewPaths: {
                oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }],
                description: 'Repository-relative files or directories (end directory prefixes with /) requiring review. Omit to keep, pass null or [] to clear.',
            },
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
            return merge.setup(team, { path: args.path, main: args.main ?? 'main', test: args.test ?? null, reviewPaths: args.reviewPaths }, `hub:${actor.sessionId}`)
        },
    }, { effect: 'write', allow: isHub })

    tool({
        name: 'team_commit',
        description: 'Commit all changes in your team worktree to your own role/<member> branch. Returns the commit SHA, branch and stat.',
        parameters: { message: { type: 'string', required: true, description: 'Commit message.' } },
        run: async (args, actor) => {
            if (actor?.actor !== 'member') throw new LedgerError('只有 team 成员能提交')
            return merge.commit(actor.team, actor.member, args.message)
        },
    }, { effect: 'write', team: true, allow: isMember })

    function selfMergeFor(actor, id, decision) {
        if (actor?.actor === 'member') {
            if (actor.kind === 'reviewer') return false
            if (decision === 'merge' && ledger.item(actor.team, id)?.createdBy === actor.member
                && ledger.roster(actor.team)?.repo?.reviewPaths?.length > 0) return true
        }
        throw new LedgerError('合流审核可准备、合入或退回；配置审核路径后，提交人可准备并合入自己的卡')
    }
    tool({
        name: 'team_merge_prepare',
        description: 'Prepare a merge item as a reviewer or as its author when reviewPaths are configured and the changes pass the self-merge checks. '
            + 'Rebases its branch onto main in a scratch worktree, runs the team test command, and returns the diff. '
            + 'One merge at a time. Items (or their linked task) that need the user approval and lack it are refused.',
        parameters: { id: { type: 'string', required: true, description: 'Merge board item id.' } },
        run: async (args, actor) => {
            const id = String(args.id ?? '')
            const selfMerge = selfMergeFor(actor, id, 'merge')
            return merge.prepare(actor.team, id, actor.member, { selfMerge })
        },
    }, { effect: 'write', team: true, allow: isMember })

    tool({
        name: 'team_merge_apply',
        description: 'Reviewers may merge or reject with a reason. When reviewPaths are configured, authors may merge their own items after a fresh self-merge check. '
            + 'Merging fast-forwards main to the prepared commit. '
            + 'Refused if main or the prepared commit changed since preparing, or the tests failed. '
            + 'A successful merge returns the linked task as linkedTask when present. Use team_board_update to check off acceptance and set the task to done.',
        parameters: {
            id: { type: 'string', required: true, description: 'Merge board item id.' },
            decision: { type: 'string', required: true, description: '"merge" or "reject".' },
            reason: { type: 'string', description: 'Why it is rejected (required for reject).' },
        },
        run: async (args, actor) => {
            const id = String(args.id ?? '')
            const selfMerge = selfMergeFor(actor, id, args.decision)
            const result = await merge.apply(actor.team, id, { decision: args.decision, reason: args.reason }, actor.member, { selfMerge })
            const item = result.item
            const submitter = ledger.memberOf(actor.team, item.createdBy) !== null && item.createdBy !== actor.member ? [item.createdBy] : 'all'
            const mergedText = selfMerge ? `由作者 ${actor.member} 自合入了主线` : '合入了主线'
            const note = await ledger.post(actor.team, {
                from: 'system', to: submitter, task: item.id,
                text: result.merged ? `${item.id}（${item.fields.branch}）${mergedText}，提交 ${result.sha.slice(0, 10)}。各自的工作分支需要时 rebase 到主线。` : `${item.id}（${item.fields.branch}）被退回：${item.fields.rejected}`,
            })
            await route(actor.team, note, result.merged ? { wake: 'none' } : undefined)
            // 这一批合流都处理完了就给审核换新对话（不等它：交接本来就等会话空下来才换）。
            if (!selfMerge) {
                fresh.afterMerge({ team: actor.team, member: actor.member, sessionId: actor.sessionId })
                    .catch(error => core.report('team/internal', { text: `合流后给审核换新对话出错（${describeError(error)}）` }))
            }
            const linkedTask = result.merged === true && item.fields.task ? ledger.item(actor.team, item.fields.task) : null
            return { merged: result.merged, ...(result.sha ? { sha: result.sha } : {}), item, ...(linkedTask ? { linkedTask } : {}), ...(selfMerge ? { selfMerge } : {}) }
        },
    }, { effect: 'write', team: true, allow: isMember })

    // ---- 面板（第 5 步）：主人路由 ----
    async function allowedRoots(team) {
        await ready
        const roster = typeof team === 'string' && team !== '' ? ledger.roster(team) : null
        if (roster === null) throw new OriginalRouteError(404, '找不到该团队')
        const paths = new Set([roster.repo?.path, roster.repo?.worktrees])
        const agents = ctx.get('agents')
        for (const sessionId of core.sessions.membersOf(team)) {
            const owner = core.sessions.teamOf(sessionId)
            if (owner?.team === team && Object.hasOwn(roster.members, owner.member)) {
                paths.add(agents?.get(sessionId)?.session?.header?.cwd)
            }
        }
        const roots = new Set()
        for (const path of paths) {
            if (typeof path !== 'string' || !isAbsolute(path)) continue
            try {
                roots.add(await realpath(path))
            } catch {
                // 离线或已删除的工作目录无法作为原件根。
            }
        }
        return roots
    }
    async function resolveTeamPath(team, rawPath, roots) {
        if (typeof rawPath !== 'string' || rawPath.trim() === ''
            || (!isAbsolute(rawPath) && !/^[a-z]:[\\/]/i.test(rawPath))) {
            throw new OriginalRouteError(400, '请提供本机绝对路径')
        }
        const allowed = roots ?? await allowedRoots(team)
        try {
            const real = await realpath(rawPath)
            if (![...allowed].some(root => isInside(root, real))) {
                throw new OriginalRouteError(403, '这个路径不在当前 team 的工作目录内，不允许访问')
            }
            return { real, stat: await stat(real) }
        } catch (error) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new OriginalRouteError(404, '找不到这个文件或文件夹')
            throw error
        }
    }
    async function panelFile({ team, path }) {
        const original = await resolveTeamPath(team, path)
        if (!original.stat.isFile()) throw new OriginalRouteError(400, '该路径不是常规文件')
        if (original.stat.size > MAX_ORIGINAL_BYTES) {
            throw new OriginalRouteError(413, '文件超过 50MB，请直接用本机程序打开')
        }
        const type = ORIGINAL_MIME.get(extname(original.real).toLowerCase()) ?? 'application/octet-stream'
        return new Response(await readFile(original.real), { headers: {
            'content-type': type,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
            ...type === 'image/svg+xml' ? { 'content-security-policy': 'sandbox' } : {},
            ...type === 'application/octet-stream' ? { 'content-disposition': 'attachment' } : {},
        } })
    }
    async function panelDir({ team, path }) {
        const roots = await allowedRoots(team)
        const original = await resolveTeamPath(team, path, roots)
        if (!original.stat.isDirectory()) throw new OriginalRouteError(400, '该路径不是目录')
        const entries = []
        for (const { name } of await readdir(original.real, { withFileTypes: true })) {
            if (name.startsWith('.')) continue
            const entryPath = join(original.real, name)
            let info
            try {
                ({ stat: info } = await resolveTeamPath(team, entryPath, roots))
            } catch {
                continue
            }
            const ext = info.isDirectory() ? '' : extname(name).toLowerCase()
            const kind = info.isDirectory() ? 'dir' : ORIGINAL_MIME.get(ext)?.startsWith('image/') ? 'image' : 'file'
            entries.push({ name, path: entryPath, kind, ext, size: info.size })
        }
        entries.sort((a, b) => ORIGINAL_ORDER[a.kind] - ORIGINAL_ORDER[b.kind] || originalNames.compare(a.name, b.name))
        return { entries: entries.slice(0, MAX_ORIGINAL_ENTRIES), total: entries.length, truncated: entries.length > MAX_ORIGINAL_ENTRIES }
    }
    async function panelFileOpen({ team, path, action = 'open' }, signal) {
        if (action !== 'open' && action !== 'reveal') throw new OriginalRouteError(400, '打开操作必须是 open 或 reveal')
        const original = await resolveTeamPath(team, path)
        const controller = ctx.get('sessionController')
        if (controller?.workspaceDesktop?.()?.available !== true) {
            throw new OriginalRouteError(409, '当前不是本机桌面端，无法打开本机文件或文件夹')
        }
        const effectiveAction = original.stat.isDirectory() ? 'open' : action
        await controller.openWorkspacePath(action === 'open' ? { path: original.real } : { path: original.real, action: effectiveAction }, signal)
        return { ok: true, path: original.real, action: effectiveAction }
    }
    const RULE_QUOTES = { approve: '在界面上点了批准', choose: '在界面上拍板' }
    async function panelState(requested) {
        await ready
        const teams = ledger.teams().map(value => ({ team: value.team, members: Object.keys(value.members).length }))
        const team = requested || teams.find(value => value.members > 0)?.team || null
        if (team === null) return { teams, team: null, pause: pauseSummary() }
        const roster = ledger.roster(team)
        if (roster === null) throw new LedgerError(`没有 team ${team}`)
        const at = now()
        const since = startOfDayBeijing(at)
        const queued = ledger.queued(team)
        const pause = pauseSummary()
        const members = {}
        let pausedMembers = 0
        let readableMembers = 0
        for (const [member, entry] of Object.entries(roster.members)) {
            const sessionId = sessionOf(team, member)
            const waiting = queued.find(value => value.member === member)
            const queue = sessionId === null ? null : await core.executors.queueState(sessionId)
            let memberQueue = waiting ? { reason: projectPauseReason(waiting.reason, pause), messages: waiting.seqs.length } : null
            if (queue !== null) {
                const reason = queueReasonText(queue)
                memberQueue = {
                    reason: memberQueue ? `${memberQueue.reason}；${reason}` : reason,
                    since: queue.since,
                    messages: memberQueue?.messages ?? 0,
                }
            }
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
                ...entry, online: sessionId !== null, running: queue === null && sessionId !== null && isActive(sessionId),
                queued: memberQueue,
                admissionWaiting: admissionWaitingFor(team, member), quota,
                turnsHour: ledger.turnsWithin(team, member, at), usageToday: usage, usageError,
            }
        }
        const quota = { window: config.quotaWindow, limit: config.quotaLimit, pausedMembers, readableMembers, totalMembers: Object.keys(roster.members).length, paused: pausedMembers > 0, ...(readableMembers === 0 ? { error: '读不到额度（成员会话尚无可用额度数据）' } : {}) }
        const board = ledger.items(team)
        for (const member of Object.values(members)) {
            for (const waiting of member.admissionWaiting) waiting.reason = projectPauseReason(waiting.reason, pause)
        }
        return {
            teams, team, roster, now: at,
            messages: ledger.messages(team, { limit: 200 }),
            board,
            relays: Object.fromEntries(board.filter(item => item.block === 'decide').map(item => [item.id, formatDecisionRelay(item, board).text])),
            rulings: ledger.approvals(team),
            members, quota, pause,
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
     * 回复留在成员会话里。内存守护暂缓或部署前排空时，调用方把话留在 directs。
     */
    async function promptMember(sessionId, id, text) {
        void checkSessionResources(sessionId).catch(resourceInternal)
        await core.effort.fit(sessionId)
        const held = memoryWait(sessionId)
        if (held !== null) return { memoryWait: held }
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
        const queue = await core.executors.queueState(sessionId)
        const queuedReason = queue !== null ? queueReasonText(queue) : pending.length ? memoryWait(sessionId) ?? await memberAclBlock(sessionId) : null
        return { member, ...entry, online: true, running: queue === null && isActive(sessionId), admissionWaiting: admissionWaitingFor(team, member), quota: await quotaFor(team, member, sessionId), pending, ...queuedReason === null ? {} : { queuedReason }, items, error }
    }
    ctx.effect(() => core.provenance.recoverSource('Team 面板', async () => {
        await ready
        const panelMessages = ledger.teams().flatMap(roster => ledger.messages(roster.team, { limit: Infinity }))
            .filter(message => message.from === 'user' && !message.sourceKey?.startsWith('group-in:'))
        return [...ledger.directs(), ...panelMessages]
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
            if (core.drain.blocks?.(sessionId) ?? core.drain.active) return { queued: true, reason: '部署前排空中，部署完按先后交' }
            const held = memoryWait(sessionId)
            if (held !== null) return { queued: true, reason: held }
            const blocked = await memberAclBlock(sessionId)
            if (blocked !== null) return { queued: true, reason: blocked, blockedBy: 'windows-acl' }
            // 成员之间的叫醒闸门不拦用户；额度闸门到线就先存着，开了再交。
            const quota = await quotaFor(team, member)
            if (quota.gated) return { queued: true, reason: `额度到了 ${Math.round(config.quotaLimit * 100)}%`, resetsAt: quota.resetsAt ?? null }
            const result = await promptMember(sessionId, id, text)
            if (result.memoryWait) return { queued: true, reason: result.memoryWait }
            if (result.draining === true) return { queued: true, reason: '部署前排空中，部署完按先后交' }
            await ledger.dropDirect(direct)
            return { delivered: true, running: isActive(sessionId) }
        } finally { acceptingDirects.delete(id) }
    }
    /** 条件允许开轮以后，把存着的话按先后交进去。 */
    async function drainDirects() {
        for (const record of ledger.directs()) {
            if (acceptingDirects.has(record.id)) continue
            const sessionId = sessionOf(record.team, record.member)
            if (sessionId === null || memoryWait(sessionId) !== null) continue
            if (core.drain.blocks?.(sessionId) ?? core.drain.active) continue
            if ((await quotaFor(record.team, record.member)).gated) continue
            if (await memberAclBlock(sessionId) !== null) continue
            const result = await promptMember(sessionId, record.id, record.text)
            if (result.memoryWait) continue
            if (result.draining === true) continue
            await ledger.dropDirect(record)
        }
    }

    async function panelPost(body) {
        await ready
        const team = String(body.team ?? '')
        const to = requirePostTarget(body.to)
        const message = await ledger.post(team, { from: 'user', to, replyTo: body.replyTo ?? null, task: body.task || null, text: body.text })
        await notePanelSpoke(message.at, { team, seq: message.seq })
        return {
            seq: message.seq,
            delivered: await route(team, message),
            ...to === 'all' ? { note: '这条广播没有叫醒任何人' } : {},
        }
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
    async function recordDecision(team, id, decision, recordedBy, producer) {
        const before = ledger.item(team, id)
        const result = await ledger.rule(team, id, decision, recordedBy, { producer })
        try {
            return { ...result, delivered: await ruleNotice(team, before, result, producer) }
        } catch (error) {
            return { ...result, noticeFailed: true, noticeError: describeError(error) }
        }
    }
    /** 决定落账后发群通知。拍板通知被挡的开放任务负责人，其它决定通知本卡负责人。 */
    async function ruleNotice(team, before, { item, approval }, producer) {
        const { kind, quote, source, recordedBy, choice, note } = approval
        const where = recordedBy === 'ui' ? '（在界面上）' : `（出处 ${source}，${producer ?? '中枢'}代录）`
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
        sub.effect(() => registerTeamRoutes(connection, {
            state: panelState, post: panelPost, rule: panelRule, member: memberState, say: memberSay,
            pause: async ({ paused, reason }) => {
                await ready
                return pauseController.setManual({ paused, reason, by: 'ui' })
            },
            file: panelFile, dir: panelDir, fileOpen: panelFileOpen,
        }), 'team-framework: panel routes')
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
        core.report(previous.kind, { ...previous.detail, text: '此成员会话的该项资源缺口已关闭',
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
        const skills = ledger.memberOf(team, member)?.skills ?? []
        const [resources, executor] = await Promise.all([
            core.executors.resourceGuardOf(sessionId),
            skills.length > 0 ? core.executors.executorOf(sessionId) : undefined,
        ])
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
            items.set(capability, { signature, detail, kind: 'team/no-resource-guard' })
        }
        const skillItem = items.get('skills')
        if (skills.length === 0 || core.executors.hasCapability(executor, 'skills')) {
            if (skillItem !== undefined) closeResourceItem(items, 'skills', skillItem)
        } else {
            const executorId = executor?.id ?? null
            const signature = JSON.stringify([sessionId, executorId, skills])
            if (skillItem?.signature !== signature) {
                const kind = 'core/executor-capability-missing'
                const identity = executorId === null ? '当前执行方未知' : `当前执行方 ${executorId} 未声明 skills 能力`
                const detail = { sessionId, text: `team ${team} 的成员 ${member}（会话 ${sessionId}）需要用户级 skill ${skills.join('、')}，${identity}。`,
                    data: { subject: `team-skill:${sessionId}`, team, member, executor: executorId, capability: 'skills', skills, persistent: true } }
                core.report(kind, detail)
                items.set('skills', { signature, detail, kind })
            }
        }
        if (items.size === 0) published.delete(key)
        else published.set(key, { team, member, items })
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
        groupSyncStarted = true
        requestGroupSync()
        void noteUnguarded().catch(resourceInternal)
        return drain()
    }).catch(error => core.report('team/internal', { text: `team 账本打不开（${describeError(error)}）` }))
}
