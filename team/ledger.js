/**
 * team 的账本：名册、群消息、看板、批准记录、各成员的读到哪、叫醒排队。全部存在本包的存储域 `galatea_team`，
 * 一个 team 的记录键都以 `<team>_` 开头（存储键只能用字母、数字、`_` 和 `-`，team 名和成员名里没有 `_`）。
 *
 * - 账本是唯一事实，工具和界面都是它的视图。内容库只放角色的人格、长期认知和 team-common。
 * - 群消息只追加，不改不删。看板项带 `revision`：更新时带上看到的 revision，不一致就退回，并带回最新状态。
 * - 新决定与生效后的卡片一起写入。读取时合并保留的批准历史。
 * - 名册只有中枢（和以后的界面）能改：权限按名册里的 `kind` 判，不按成员名字判。
 *
 * 这里只管读写和规则，不碰会话、叫醒和工具；那些在 index.js。
 *
 * @module @loveandbeepbrother/dsh-galatea-team/ledger
 */

import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { formatDecisionRelay } from './relay.js'

export const KINDS = Object.freeze(['producer', 'lead', 'reviewer', 'monitor'])
/** 常见的执行方名字（只用在说明里）：名册里的 runner 是执行方自己的名字，不限于这几个。 */
export const RUNNERS = Object.freeze(['agent-sdk', 'native', 'cli'])
/** 看板的块：公告、任务、待合流、待拍板、待试玩。 */
export const BLOCKS = Object.freeze(['notice', 'task', 'merge', 'decide', 'playtest'])
export const BLOCK_NAMES = Object.freeze({ notice: '公告', task: '任务', merge: '待合流', decide: '待拍板', playtest: '待试玩' })
/** 任务的状态。`blocked` 随时能进，要写明在等谁。 */
export const STATUSES = Object.freeze(['todo', 'doing', 'review', 'playtest', 'done', 'blocked', 'closed'])
/** 不是成员、也能出现在群里的发言人。 */
export const OUTSIDERS = Object.freeze(['user', 'hub', 'system'])
/** 只能由程序写的看板字段：合流工具写的几栏，和用户不批时记下的卡住原因（批准时据它判断能不能自动解开）。 */
export const MERGE_FIELDS = Object.freeze(['preparedSha', 'preparedMain', 'testPassed', 'mergedSha', 'lastPrepare', 'rejected', 'userRejection', 'blockedBefore'])
export const DECISION_FIELDS = Object.freeze(['choice', 'choiceNote', 'needInfo', 'deferred'])
export const DECISION_KINDS = Object.freeze(['approve', 'reject', 'choose', 'need-info', 'defer'])
const DECISION_NAMES = Object.freeze({ approve: '批准', reject: '不批', choose: '拍板', 'need-info': '要补材料', defer: '暂缓' })

const NAME = /^[a-z0-9-]+$/
const RELATION_NAMES = { blocks: '挡住', from: '来自', related: '相关' }

export function isClosed(item) {
    return item.status === 'done' || item.status === 'closed'
}

function pendingApproval(item) {
    return item.block !== 'decide' && item.needsApproval && !item.approved && !isClosed(item)
}

/** `skills`：这个成员的进程能用的 skill（不写就一个不给）。 */
// model、modelReason：名册写这个成员该用的模型，不写就是 team 配置的默认（memberModel）；偏离默认要写理由，由 team_roster_set 查。
const memberSchema = z.object({ kind: z.enum(KINDS), runner: z.string().regex(/^[a-z0-9-]+$/), skills: z.array(z.string()).optional(), model: z.string().min(1).optional(), modelReason: z.string().min(1).optional() }).strict()
/** team 的代码仓库：主线分支在 `path` 这个工作树里检出；`test` 是合流前在待合入的代码上跑的命令（可以没有）。 */
const repoSchema = z.object({
    path: z.string(), main: z.string(), test: z.string().nullable(), worktrees: z.string(),
    reviewPaths: z.array(z.string()).optional(),
}).strict()
const rosterSchema = z.object({
    team: z.string(),
    members: z.record(z.string(), memberSchema),
    repo: repoSchema.optional(),
    updatedAt: z.number(),
    updatedBy: z.string(),
}).strict()
const messageSchema = z.object({
    team: z.string(),
    seq: z.number(),
    from: z.string(),
    /** `all` 是广播；数组是 @ 的成员。 */
    to: z.union([z.literal('all'), z.array(z.string())]),
    urgent: z.boolean(),
    replyTo: z.number().nullable(),
    task: z.string().nullable(),
    text: z.string(),
    at: z.number(),
    systemKind: z.literal('decision').optional(),
    sourceKey: z.string().optional(),
}).strict()
const relationsSchema = z.object({
    blocks: z.array(z.string()).optional(),
    from: z.array(z.string()).optional(),
    related: z.array(z.string()).optional(),
}).strict()
const proposalSchema = z.object({
    question: z.string().min(1),
    why: z.string().min(1),
    options: z.array(z.object({
        id: z.string().min(1), title: z.string().min(1), consequence: z.string(), cost: z.string(),
    }).strict()).min(1),
    recommendation: z.object({ option: z.string().min(1), reason: z.string().min(1) }).strict().optional(),
    background: z.string().optional(),
    summary: z.string().optional(),
    group: z.string().optional(),
    refs: z.array(z.object({
        kind: z.enum(['quote', 'task', 'message', 'code', 'doc', 'other']),
        label: z.string().min(1), detail: z.string().optional(), target: z.string().optional(),
    }).strict()).optional(),
}).strict()
const acceptanceSchema = z.array(z.object({
    id: z.string(), text: z.string(), done: z.boolean(), note: z.string().optional(),
}).strict())
const historySchema = z.object({
    at: z.number(), by: z.string(), kind: z.enum(['created', 'status', 'owner', 'acceptance', 'proposal']), text: z.string(),
}).strict()
const decisionSchema = z.object({
    n: z.number(),
    by: z.literal('user'),
    kind: z.enum(DECISION_KINDS),
    choice: z.string().optional(),
    note: z.string().optional(),
    quote: z.string(),
    source: z.string(),
    recordedBy: z.string(),
    at: z.number(),
    revision: z.number(),
}).strict()
const groupProposalSchema = z.object({
    title: z.string().optional(),
    question: z.string().optional(),
    options: z.union([z.string(), proposalSchema.shape.options]).optional(),
    recommendation: z.union([z.string(), proposalSchema.shape.recommendation]).optional(),
}).strict()
const groupDecisionSchema = z.object({
    id: z.string(), revision: z.number(), afterSeq: z.number(), queuedAt: z.number(), text: z.string(),
    proposal: groupProposalSchema.optional(),
    redelivery: z.number().optional(),
}).strict()
const itemSchema = z.object({
    team: z.string(),
    id: z.string(),
    block: z.enum(BLOCKS),
    title: z.string(),
    /** 任务的方向（程序、数值、美术……），别的块可以空。 */
    direction: z.string().nullable(),
    owner: z.string().nullable(),
    status: z.enum(STATUSES),
    /** 规格、验收标准、依赖、改动范围、卡在哪这类正文，按名字存。 */
    fields: z.record(z.string(), z.string()),
    /** 把状态改成 review（待验）的人，验收不能是他。 */
    doneBy: z.string().nullable(),
    needsApproval: z.boolean(),
    approved: z.boolean(),
    revision: z.number(),
    createdBy: z.string(),
    createdAt: z.number(),
    updatedBy: z.string(),
    updatedAt: z.number(),
    relations: relationsSchema.optional(),
    proposal: proposalSchema.optional(),
    acceptance: acceptanceSchema.optional(),
    decisions: z.array(decisionSchema).optional(),
    history: z.array(historySchema).optional(),
    groupSync: z.object({ bindingTarget: z.string(), pending: z.array(groupDecisionSchema) }).strict().optional(),
}).strict()
const approvalSchema = z.object({
    team: z.string(),
    task: z.string(),
    n: z.number(),
    /** 决定人：这一版只有用户本人。 */
    by: z.literal('user'),
    /** 决定的种类：批准、不批、拍板（选了一项）。旧记录没有这一栏，都是批准。 */
    kind: z.enum(['approve', 'reject', 'choose']).optional(),
    /** 拍板时选的那一项。 */
    choice: z.string().optional(),
    quote: z.string(),
    source: z.string(),
    recordedBy: z.string(),
    at: z.number(),
}).strict()
const stateSchema = z.object({
    team: z.string(),
    member: z.string(),
    /** 读到的最后一条消息序号。 */
    lastRead: z.number(),
    /** 提示过或读到的最大序号。现在没有地方读它，留着是因为存储结构是严格的、已存的记录里有这个字段。它不表示比它小的消息都交过：队列项按每批自己的序号删，不能拿它删。 */
    hintedUpTo: z.number(),
    /** 这个成员最近开过的轮次的时刻（只留一小时内的）。 */
    turns: z.array(z.number()),
}).strict()
const metaSchema = z.object({ team: z.string(), nextSeq: z.number(), nextTask: z.number(), nextApproval: z.number() }).strict()
const groupSyncSchema = z.object({
    bindingTarget: z.string(),
    through: z.number(),
    initialCards: z.array(groupDecisionSchema),
    cards: z.record(z.string(), z.object({
        settled: z.number(), sent: z.number().optional(), redelivery: z.number().optional(),
        deliveries: z.array(z.object({ revision: z.number(), sentAt: z.number(), proposal: groupProposalSchema.optional() }).strict()).optional(),
    }).strict()),
    attempt: z.object({
        work: z.union([
            z.object({ seq: z.number() }).strict(),
            z.object({ id: z.string(), revision: z.number() }).strict(),
        ]),
        route: z.enum(['account', 'bot', 'fallback']),
        text: z.string(),
        retry: z.literal(true).optional(),
    }).strict().nullable(),
    notices: z.array(z.object({ id: z.string(), status: z.enum(['failed', 'unknown']) }).strict()),
    reporting: z.number().optional(),
}).strict()
/** 用户在面板里直接对某个成员说的话：额度闸门到线时先存着，开了再交（不走成员之间的叫醒闸门）。 */
const directSchema = z.object({ team: z.string(), member: z.string(), id: z.string(), text: z.string(), at: z.number() }).strict()
const queueSchema = z.object({
    team: z.string(),
    member: z.string(),
    /** 等着叫醒的消息序号。 */
    seqs: z.array(z.number()),
    reason: z.string(),
    since: z.number(),
}).strict()
const pauseSchema = z.object({
    paused: z.boolean(),
    reason: z.string(),
    by: z.enum(['hub', 'ui']),
    at: z.number(),
}).strict()

export const teamDomainSpec = defineDomain({
    name: 'galatea_team',
    version: 1,
    layout: 'per-record',
    tables: {
        rosters: { valueSchema: rosterSchema },
        messages: { valueSchema: messageSchema },
        board: { valueSchema: itemSchema },
        approvals: { valueSchema: approvalSchema },
        states: { valueSchema: stateSchema },
        meta: { valueSchema: metaSchema },
        group_sync: { valueSchema: groupSyncSchema },
        queue: { valueSchema: queueSchema },
        directs: { valueSchema: directSchema },
        control: { valueSchema: pauseSchema },
    },
})

const pad = n => String(n).padStart(8, '0')
export const messageKey = (team, seq) => `${team}_${pad(seq)}`
const stateKey = (team, member) => `${team}_${member}`

/** 账本自己的错：消息直接给调用方看。 */
export class LedgerError extends Error {
    constructor(message, detail) {
        super(message)
        this.name = 'LedgerError'
        if (detail !== undefined) this.detail = detail
    }
}

/**
 * @param tables - `name => table`，table 有 `entries()`、`get(id)`、`put(id, value)`。
 * @param deps.now - 当前时刻。
 */
export function createLedger(tables, { now = Date.now, groupTarget = () => null, groupChanged = () => {} } = {}) {
    // 同一个 team 的写入排成一队：序号、revision 都靠它不乱。
    const chains = new Map()
    const serial = (team, work) => {
        const previous = chains.get(team) ?? Promise.resolve()
        const next = previous.then(work, work)
        chains.set(team, next.catch(() => {}))
        return next
    }
    const all = (table, team) => [...tables(table).entries()].map(([, value]) => value).filter(value => value.team === team)

    async function meta(team) {
        const current = tables('meta').get(team) ?? { team, nextSeq: 1, nextTask: 1, nextApproval: 1 }
        let nextSeq = current.nextSeq
        // 消息已写入时，下一次读账本也能越过中断前占用的序号。
        while (message(team, nextSeq) !== null) nextSeq += 1
        return nextSeq === current.nextSeq ? current : { ...current, nextSeq }
    }

    // 群消息读原账本。拍板卡会变版，须在同一次写卡里保存发出去的版次和文案。
    function groupState(team) {
        const bindingTarget = groupTarget(team)
        if (!bindingTarget) return null
        const state = tables('group_sync').get(team)
        return state?.bindingTarget === bindingTarget ? state : null
    }
    function writeGroupState(team, state) {
        return serial(team, () => tables('group_sync').put(team, state))
    }
    function groupDecision(card, afterSeq, boardItems) {
        const { id, revision, text } = formatDecisionRelay(card, boardItems)
        return { id, revision, afterSeq, queuedAt: card.updatedAt, text, proposal: groupProposal(card) }
    }
    function initializeGroupSync(team) {
        return serial(team, async () => {
            const bindingTarget = groupTarget(team)
            if (!bindingTarget) return null
            const existing = groupState(team)
            if (existing !== null) return existing
            const through = messages(team, { limit: 1 })[0]?.seq ?? 0
            const board = items(team)
            const initialCards = board.filter(card => card.block === 'decide' && !isClosed(card))
                .map(card => groupDecision(card, through, board))
            const state = { bindingTarget, through, initialCards, cards: {}, attempt: null, notices: [] }
            await tables('group_sync').put(team, state)
            return state
        })
    }
    function isPendingGroupDecision(work, cardState) {
        return work.revision > (cardState?.settled ?? 0)
            || (work.revision === cardState?.settled && (work.redelivery ?? 0) > (cardState.redelivery ?? 0))
    }
    function nextGroupDecision(team, state, resume) {
        if (state.initialCards.length) return state.initialCards[0]
        const board = resume === undefined ? all('board', team) : [tables('board').get(`${team}_${resume.id}`)]
        return board.filter(card => card?.groupSync?.bindingTarget === state.bindingTarget)
            .flatMap(card => card.groupSync.pending.filter(work => isPendingGroupDecision(work, state.cards[work.id])))
            .filter(work => resume === undefined || work.revision === resume.revision)
            .sort((a, b) => a.afterSeq - b.afterSeq || a.queuedAt - b.queuedAt || a.id.localeCompare(b.id, undefined, { numeric: true }) || a.revision - b.revision)[0] ?? null
    }
    function publicCard(card) {
        if (card.groupSync === undefined) return card
        const { groupSync, ...value } = card
        return value
    }
    async function writeCard(card, { relay = false, afterSeq, redelivery } = {}) {
        const { team, id } = card
        const key = `${team}_${id}`
        const table = tables('board')
        const existing = table.get(key)?.groupSync
        const state = groupState(team)
        if (state === null) {
            await table.put(key, existing ? { ...card, groupSync: existing } : card)
            return
        }
        const pending = existing?.bindingTarget === state.bindingTarget
            ? existing.pending.filter(work => isPendingGroupDecision(work, state.cards[id])) : []
        if (relay) pending.push({ ...groupDecision(card, afterSeq, items(team)), redelivery })
        const groupSync = pending.length ? { bindingTarget: state.bindingTarget, pending } : undefined
        await table.put(key, groupSync ? { ...card, groupSync } : card)
        if (relay) groupChanged(team)
    }

    // ---- 名册 ----
    function roster(team) {
        return tables('rosters').get(team) ?? null
    }
    function teams() {
        return [...tables('rosters').entries()].map(([, value]) => value)
    }
    /** 整份替换名册（只给中枢和界面用）。`members` 为空等于解散，记录照留。 */
    async function setRoster(team, members, by) {
        if (!NAME.test(team)) throw new LedgerError('team 名只能用小写字母、数字和连字符')
        const parsed = {}
        for (const [member, value] of Object.entries(members ?? {})) {
            if (!NAME.test(member)) throw new LedgerError(`成员名 ${member} 只能用小写字母、数字和连字符`)
            if (OUTSIDERS.includes(member)) throw new LedgerError(`成员名不能用 ${member}`)
            const result = memberSchema.safeParse(value)
            if (!result.success) throw new LedgerError(`成员 ${member} 的设定不对：kind 取 ${KINDS.join('、')}，runner 写执行方的名字（比如 ${RUNNERS.join('、')}）`)
            parsed[member] = result.data
        }
        return serial(team, async () => {
            const previous = roster(team)
            const record = { team, members: parsed, ...(previous?.repo ? { repo: previous.repo } : {}), updatedAt: now(), updatedBy: by }
            await tables('rosters').put(team, record)
            return record
        })
    }
    /** 设 team 的代码仓库（只给中枢用）。 */
    async function setRepo(team, { reviewPaths, ...repo }, by) {
        return serial(team, async () => {
            const current = roster(team)
            if (current === null) throw new LedgerError(`没有 team ${team}`)
            const paths = reviewPaths === undefined ? current.repo?.reviewPaths : reviewPaths
            if (paths != null && (!Array.isArray(paths) || paths.length > 0)) repo.reviewPaths = paths
            const record = { ...current, repo: repoSchema.parse(repo), updatedAt: now(), updatedBy: by }
            await tables('rosters').put(team, record)
            return record
        })
    }
    function memberOf(team, member) {
        return roster(team)?.members?.[member] ?? null
    }
    function membersOfKind(team, kind) {
        return Object.entries(roster(team)?.members ?? {}).filter(([, value]) => value.kind === kind).map(([member]) => member)
    }

    // ---- 群消息 ----
    async function post(team, { from, to = 'all', urgent = false, replyTo = null, task = null, text, systemKind, sourceKey, raw = false, allowEmptyText = false }) {
        return serial(team, async () => {
            const existing = messageBySourceKey(team, sourceKey)
            if (existing !== null) return existing
            const body = String(text ?? '')
            if (!allowEmptyText && body.trim() === '') throw new LedgerError('消息不能为空')
            const current = roster(team)
            if (current === null) throw new LedgerError(`没有 team ${team}`)
            const members = current.members
            const targets = to === 'all' ? 'all' : [...new Set((Array.isArray(to) ? to : [to]).map(String))]
            if (targets !== 'all') {
                const unknown = targets.filter(member => members[member] === undefined && !(member === 'user' && groupTarget(team)))
                if (unknown.length > 0) throw new LedgerError(`名册里没有 ${unknown.join('、')}；成员有：${Object.keys(members).join('、') || '无'}`)
                if (targets.length === 0) throw new LedgerError('@ 的对象不能为空；要广播就写 all')
            }
            if (replyTo !== null && tables('messages').get(messageKey(team, replyTo)) === undefined) throw new LedgerError(`没有第 ${replyTo} 条消息`)
            if (task !== null && tables('board').get(`${team}_${task}`) === undefined) throw new LedgerError(`没有看板项 ${task}`)
            const m = await meta(team)
            const message = { team, seq: m.nextSeq, from, to: targets, urgent: urgent === true, replyTo, task, text: raw ? body : body.trim(), at: now() }
            if (systemKind !== undefined) message.systemKind = systemKind
            if (sourceKey !== undefined) message.sourceKey = sourceKey
            await tables('messages').put(messageKey(team, message.seq), message)
            await tables('meta').put(team, { ...m, nextSeq: m.nextSeq + 1 })
            if (groupTarget(team)) groupChanged(team)
            return message
        })
    }
    function message(team, seq) {
        return tables('messages').get(messageKey(team, seq)) ?? null
    }
    function messageBySourceKey(team, sourceKey) {
        if (sourceKey === undefined) return null
        return all('messages', team).find(item => item.sourceKey === sourceKey) ?? null
    }
    /** 按条件筛消息，序号从小到大。 */
    function messages(team, { since = 0, until = Infinity, fromTime = 0, toTime = Infinity, task, member, limit = 50 } = {}) {
        const list = all('messages', team)
            .filter(item => item.seq > since && item.seq <= until && item.at >= fromTime && item.at <= toTime)
            .filter(item => task === undefined || item.task === task)
            .filter(item => member === undefined || item.from === member || item.to === 'all' || item.to.includes(member))
            .sort((left, right) => left.seq - right.seq)
        return limit === Infinity ? list : list.slice(-limit)
    }
    /** 从指定消息之前回溯，本次用户或中枢发言后的成员间叫醒数。 */
    function memberWakesSinceUser(team, { beforeSeq = Infinity } = {}) {
        const members = Object.keys(roster(team)?.members ?? {})
        const list = messages(team, { limit: Infinity }).reverse()
        let count = 0
        for (const item of list) {
            if (item.seq >= beforeSeq) continue
            if (item.from === 'user' || item.from === 'hub') break
            if (OUTSIDERS.includes(item.from)) continue
            const targets = item.to === 'all' ? (item.urgent ? members : []) : item.to
            count += targets.filter(member => member !== 'user' && member !== item.from).length
        }
        return count
    }
    /** 一串回复里，从这一条往上数，成员之间连续 @ 了多少次（遇到用户、中枢、程序发的就停）。 */
    function chainLength(team, seq) {
        let count = 0
        let current = message(team, seq)
        const seen = new Set()
        while (current !== null && !seen.has(current.seq)) {
            seen.add(current.seq)
            if (OUTSIDERS.includes(current.from) || current.to === 'all') break
            count += 1
            current = current.replyTo === null ? null : message(team, current.replyTo)
        }
        return count
    }

    // ---- 读到哪 ----
    const memberTurns = new Map()
    function stateOf(team, member) {
        return tables('states').get(stateKey(team, member)) ?? { team, member, lastRead: 0, hintedUpTo: 0, turns: [] }
    }
    function turnsOf(team, member) {
        const key = stateKey(team, member)
        if (!memberTurns.has(key)) memberTurns.set(key, [...stateOf(team, member).turns])
        return memberTurns.get(key)
    }
    /**
     * 改一个成员的状态：读、改、写排成一队。轮次、提示到哪、读到哪会在几毫秒里先后来改（叫醒以后马上开轮），
     * 各自先读再写的话，后写的会用旧状态盖掉先写的（轮次记不上就是这样来的）。
     */
    function updateState(team, member, mutate) {
        turnsOf(team, member)
        return serial(`state:${team}:${member}`, async () => {
            const next = mutate({ ...stateOf(team, member) })
            next.turns = [...turnsOf(team, member)]
            await tables('states').put(stateKey(team, member), next)
            return next
        })
    }
    /** 这个成员没读的：@ 它的、广播（不含它自己发的）。 */
    function unread(team, member) {
        const state = stateOf(team, member)
        const list = all('messages', team).filter(item => item.seq > state.lastRead && item.from !== member)
        const mentions = list.filter(item => item.to !== 'all' || item.urgent).filter(item => item.to === 'all' || item.to.includes(member))
        const broadcasts = list.filter(item => item.to === 'all' && !item.urgent)
        return { mentions, broadcasts, lastRead: state.lastRead }
    }
    function markRead(team, member, upTo) {
        return updateState(team, member, state => (upTo > state.lastRead ? { ...state, lastRead: upTo, hintedUpTo: Math.max(state.hintedUpTo, upTo) } : state))
    }
    function noteTurn(team, member, at, windowMs = 3600_000) {
        // 下一次准入不会等写盘，必须当场记入内存，避免连着放行时读到旧轮数。
        memberTurns.set(stateKey(team, member), [...turnsOf(team, member).filter(time => at - time < windowMs), at])
        return updateState(team, member, state => state)
    }
    function turnsWithin(team, member, at, windowMs = 3600_000) {
        return turnsOf(team, member).filter(time => at - time < windowMs).length
    }

    // ---- 看板 ----
    function item(team, id) {
        const card = tables('board').get(`${team}_${id}`)
        return card ? publicCard(card) : null
    }
    function items(team, { block, status, owner, direction, needsApproval } = {}) {
        return all('board', team)
            .filter(value => block === undefined || value.block === block)
            .filter(value => status === undefined || value.status === status)
            .filter(value => owner === undefined || value.owner === owner)
            .filter(value => direction === undefined || value.direction === direction)
            .filter(value => needsApproval === undefined || (value.needsApproval && !value.approved) === needsApproval)
            .sort((left, right) => left.createdAt - right.createdAt)
            .map(publicCard)
    }
    function applyCardDetails(next, changes, by) {
        if (changes.relations !== undefined) {
            const requested = parseCardDetail(relationsSchema, changes.relations, 'relations')
            const relations = { ...next.relations }
            for (const [key, refs] of Object.entries(requested)) {
                if (refs === undefined) continue
                const ids = [...new Set(refs)]
                for (const id of ids) {
                    if (id === next.id) throw new LedgerError(`${key} 不能引用本卡 ${id}`)
                    const target = item(next.team, id)
                    if (target === null) throw new LedgerError(`本 team 没有看板项 ${id}`)
                    if (key === 'blocks' && (next.block !== 'decide' || target.block !== 'task')) throw new LedgerError('blocks 只能从待拍板指向任务卡')
                }
                relations[key] = ids
            }
            next.relations = relations
        }
        if (changes.proposal !== undefined) {
            if (next.block !== 'decide') throw new LedgerError('只有待拍板卡能写 proposal')
            if (memberOf(next.team, by)?.kind !== 'producer') throw new LedgerError('只有制作人能写 proposal')
            if (changes.proposal === null) delete next.proposal
            else next.proposal = normalizeProposal(changes.proposal)
        }
        if (changes.acceptance !== undefined) {
            if (next.block !== 'task') throw new LedgerError('只有任务卡能写 acceptance')
            const acceptance = parseCardDetail(acceptanceSchema, changes.acceptance, 'acceptance')
            if (new Set(acceptance.map(entry => entry.id)).size !== acceptance.length) throw new LedgerError('acceptance 的 id 不能重复')
            next.acceptance = acceptance
        }
    }
    async function create(team, changes, by) {
        const { block, title, direction = null, owner = null, fields = {}, needsApproval = false } = changes
        validateCardWrites(changes)
        if (!BLOCKS.includes(block)) throw new LedgerError(`没有这一块：${block}；有 ${BLOCKS.join('、')}`)
        if (String(title ?? '').trim() === '') throw new LedgerError('标题不能为空')
        return serial(team, async () => {
            if (owner !== null && memberOf(team, owner) === null) throw new LedgerError(`名册里没有 ${owner}`)
            const m = await meta(team)
            const id = `${block}-${m.nextTask}`
            const at = now()
            const record = {
                team, id, block, title: String(title).trim(), direction, owner, status: 'todo', fields: stringFields(fields),
                doneBy: null, needsApproval: needsApproval === true, approved: false, revision: 1,
                createdBy: by, createdAt: at, updatedBy: by, updatedAt: at,
                history: [{ at, by, kind: 'created', text: '创建看板项' }],
            }
            applyCardDetails(record, changes, by)
            await writeCard(record, { relay: block === 'decide', afterSeq: m.nextSeq - 1 })
            await tables('meta').put(team, { ...m, nextTask: m.nextTask + 1 })
            return record
        })
    }
    /**
     * 改一项。带上看到的 revision，不一致就退回最新状态。规则：
     * - 状态改成 `review`（待验）时记下是谁做的；从 `review` 改成 `done`（验收）的不能是他；
     * - 标了要用户批准、还没批准的，改不成 `done`；
     * - `needsApproval` 只能从 false 改成 true（谁都能标），去掉它只能靠批准。
     */
    async function update(team, id, revision, changes, by, { internal = false } = {}) {
        validateCardWrites(changes, internal)
        return serial(team, async () => {
            const current = item(team, id)
            if (current === null) throw new LedgerError(`没有看板项 ${id}`)
            if (revision !== current.revision) throw new LedgerError(`看板项 ${id} 已经改过了（你看到的是第 ${revision} 版，现在是第 ${current.revision} 版），先看最新状态再改`, { latest: current })
            const next = { ...current }
            if (changes.title !== undefined) next.title = String(changes.title).trim()
            if (changes.owner !== undefined) {
                if (changes.owner !== null && memberOf(team, changes.owner) === null) throw new LedgerError(`名册里没有 ${changes.owner}`)
                next.owner = changes.owner
            }
            if (changes.direction !== undefined) next.direction = changes.direction
            if (changes.fields !== undefined) next.fields = { ...current.fields, ...stringFields(changes.fields) }
            applyCardDetails(next, changes, by)
            if (changes.needsApproval !== undefined) {
                if (changes.needsApproval !== true && current.needsApproval && !current.approved) throw new LedgerError('“要用户批准”只能靠用户的批准解开，不能直接去掉')
                if (changes.needsApproval === true) next.needsApproval = true
            }
            if (changes.status !== undefined) {
                const status = changes.status
                if (!STATUSES.includes(status)) throw new LedgerError(`没有这个状态：${status}；有 ${STATUSES.join('、')}`)
                if (!internal && current.block === 'decide') {
                    if (status === 'done') throw new LedgerError('待拍板卡须经用户拍板才能完成')
                    if (status === 'closed' && memberOf(team, by)?.kind !== 'producer') throw new LedgerError('只有制作人能关闭待拍板卡')
                }
                if (status === 'review') next.doneBy = by
                if (status === 'done') {
                    if (current.status === 'review' && current.doneBy === by) throw new LedgerError('做的人不能自己验收，请别的成员验')
                    if (next.needsApproval && !next.approved) throw new LedgerError(`${id} 标了要用户批准，他还没批，不能改成完成`)
                }
                if (status === 'blocked' && String(next.fields.blockedOn ?? '').trim() === '') throw new LedgerError('改成卡住要在 fields.blockedOn 写明在等谁')
                next.status = status
            }
            next.revision = current.revision + 1
            next.updatedBy = by
            next.updatedAt = now()
            const history = cardChanges(current, next)
            if (history.length > 0) next.history = [...(current.history ?? []), ...history].slice(-50)
            const relay = next.block === 'decide' && !isClosed(next) && decisionProposalChanged(current, next)
            await writeCard(next, { relay, afterSeq: relay && groupTarget(team) ? (await meta(team)).nextSeq - 1 : undefined })
            return next
        })
    }

    // ---- 决定 ----
    async function rule(team, id, { kind = 'approve', quote, source, choice, note, expectedRevision, spokeAt }, recordedBy, { producer } = {}) {
        if (!DECISION_KINDS.includes(kind)) throw new LedgerError(`决定只能是${Object.values(DECISION_NAMES).join('、')}`)
        const userQuote = producer === undefined ? String(quote ?? '').trim() : String(quote ?? '')
        const origin = String(source ?? '').trim()
        const opinion = String(note ?? '').trim()
        if (userQuote.trim() === '') throw new LedgerError(kind === 'reject' ? '不批要写原因' : '要附上用户的原话')
        if (origin === '') throw new LedgerError('要附上原话的出处（消息编号、时间和渠道）')
        return serial(team, async () => {
            const current = item(team, id)
            if (current === null) throw new LedgerError(`没有看板项 ${id}`)
            if (producer !== undefined) {
                if (current.block !== 'decide' || isClosed(current)) throw new LedgerError('制作人只能代录本 team 仍待拍板的卡片')
                const state = groupState(team)
                const cardState = state?.cards[id]
                const delivery = cardState?.deliveries?.findLast(receipt => receipt.sentAt < spokeAt)
                const sameProposal = delivery?.proposal !== undefined && isDeepStrictEqual(delivery.proposal, groupProposal(current))
                if (!sameProposal || delivery.revision !== expectedRevision) {
                    const needsDelivery = state && !cardState?.deliveries?.some(receipt => receipt.revision === current.revision)
                    if (needsDelivery) {
                        const pending = tables('board').get(`${team}_${id}`).groupSync
                        const sameRevision = work => work.id === id && work.revision === current.revision
                        if (!state.initialCards.some(sameRevision) && !(pending?.bindingTarget === state.bindingTarget
                            && pending.pending.some(work => sameRevision(work) && isPendingGroupDecision(work, cardState)))) {
                            const redelivery = current.revision === cardState?.settled ? (cardState.redelivery ?? 0) + 1 : undefined
                            await writeCard(current, { relay: true, afterSeq: (await meta(team)).nextSeq - 1, redelivery })
                        }
                    }
                    const requestNewReply = `请等 ${id} 第 ${current.revision} 版同步进群后，用 team_post @user 请他按这一版重新回复`
                    if (!sameProposal) throw new LedgerError(`用户发话前看到的提案与当前版不符或无法核实。${requestNewReply}`, { latest: current })
                    if (needsDelivery) throw new LedgerError(`代录版次与用户发话前在群里看到的第 ${delivery.revision} 版不符。${requestNewReply}`, { latest: current })
                    throw new LedgerError(`请用用户发话前在群里看到的第 ${delivery.revision} 版代录`)
                }
            } else if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision !== current.revision)) {
                throw new LedgerError(`看板项 ${id} 已经改过了（你看到的是第 ${expectedRevision} 版，现在是第 ${current.revision} 版），先核对最新内容再决定`, { latest: current })
            }
            validateDecisionTarget(current, kind)
            const proposedChoice = kind === 'choose' ? normalizeChoice(current, choice, userQuote, opinion) : undefined
            const m = await meta(team)
            const record = {
                n: m.nextApproval, by: 'user', kind, quote: userQuote, source: origin, recordedBy, at: now(), revision: expectedRevision ?? current.revision,
            }
            if (proposedChoice !== undefined) record.choice = proposedChoice
            if (opinion !== '') record.note = opinion
            const next = {
                ...current, fields: { ...current.fields }, decisions: [...(current.decisions ?? []), record],
                revision: current.revision + 1, updatedBy: recordedBy, updatedAt: record.at,
            }
            applyDecision(next, record)
            await tables('meta').put(team, { ...m, nextApproval: m.nextApproval + 1 })
            await writeCard(next)
            return { approval: { team, task: id, ...record }, item: next }
        })
    }
    /** 记一条用户的批准（`rule` 的批准那一种）。 */
    function approve(team, id, { quote, source }, recordedBy) {
        return rule(team, id, { kind: 'approve', quote, source }, recordedBy)
    }
    function approvals(team, id) {
        const legacy = all('approvals', team)
            .filter(value => id === undefined || value.task === id)
            .map(value => ({ ...value, kind: value.kind ?? 'approve' }))
        const cards = id === undefined ? items(team) : [item(team, id)].filter(Boolean)
        const decisions = cards.flatMap(card => (card.decisions ?? []).map(value => ({ team, task: card.id, ...value })))
        return [...legacy, ...decisions].sort((left, right) => left.n - right.n)
    }

    // ---- 叫醒排队 ----
    function queued(team) {
        return all('queue', team)
    }
    function allQueued() {
        return [...tables('queue').entries()].map(([, value]) => value)
    }
    function enqueue(team, member, seq, reason) {
        return serial(`queue:${team}:${member}`, async () => {
            const key = stateKey(team, member)
            const current = tables('queue').get(key)
            await tables('queue').put(key, { team, member, seqs: [...new Set([...(current?.seqs ?? []), seq])], reason, since: current?.since ?? now() })
        })
    }
    function directs(team, member) {
        return [...tables('directs').entries()].map(([, value]) => value)
            .filter(value => (team === undefined || value.team === team) && (member === undefined || value.member === member))
            .sort((left, right) => left.at - right.at)
    }
    async function addDirect(team, member, id, text) {
        const record = { team, member, id, text, at: now() }
        await tables('directs').put(`${team}_${member}_${id}`, record)
        return record
    }
    async function dropDirect(record) {
        await tables('directs').delete(`${record.team}_${record.member}_${record.id}`)
    }
    /** 只删本次看到的序号，期间新排进来的消息留给下一轮。 */
    function removeQueued(team, member, seqs) {
        return serial(`queue:${team}:${member}`, async () => {
            const key = stateKey(team, member)
            const current = tables('queue').get(key)
            if (current === undefined) return null
            const remaining = current.seqs.filter(seq => !seqs.includes(seq))
            if (remaining.length === 0) {
                await tables('queue').delete(key)
                return null
            }
            const next = { ...current, seqs: remaining }
            await tables('queue').put(key, next)
            return next
        })
    }

    function pauseState() {
        return tables('control').get('pause') ?? { paused: false, reason: '', by: 'hub', at: 0 }
    }
    async function setPauseState(record) {
        await tables('control').put('pause', record)
    }

    /** 导出整本账：名册、消息、看板、批准，原样的记录。 */
    function exportAll(team) {
        return {
            roster: roster(team),
            messages: messages(team, { limit: Infinity }),
            board: items(team),
            approvals: approvals(team),
        }
    }

    return {
        roster, teams, setRoster, setRepo, memberOf, membersOfKind,
        post, message, messageBySourceKey, messages, memberWakesSinceUser, chainLength,
        stateOf, unread, markRead, noteTurn, turnsWithin, updateState,
        item, items, create, update,
        groupState, writeGroupState, initializeGroupSync, nextGroupDecision,
        approve, rule, approvals, decisionsOf: approvals,
        queued, allQueued, enqueue, removeQueued, directs, addDirect, dropDirect,
        pauseState, setPauseState,
        exportAll,
    }
}

function decisionProposalChanged(current, next) {
    return !isDeepStrictEqual(groupProposal(current), groupProposal(next))
}

function groupProposal(card) {
    const { question, options, recommendation } = card.proposal ?? card.fields
    return {
        ...(!card.proposal ? { title: card.title } : {}),
        ...(question !== undefined ? { question } : {}),
        ...(options !== undefined ? { options } : {}),
        ...(recommendation !== undefined ? { recommendation } : {}),
    }
}

function stringFields(fields) {
    const out = {}
    for (const [key, value] of Object.entries(fields ?? {})) if (value !== undefined && value !== null) out[key] = String(value)
    return out
}

function validateCardWrites(changes, internal = false) {
    const reserved = ['decisions', 'history'].filter(key => Object.hasOwn(changes, key))
    if (!internal) reserved.push(...Object.keys(changes.fields ?? {}).filter(key => MERGE_FIELDS.includes(key) || DECISION_FIELDS.includes(key)))
    if (reserved.length > 0) throw new LedgerError(`${reserved.join('、')} 只能由程序写（合流工具或用户的决定）`)
}

function parseCardDetail(schema, value, label) {
    const parsed = schema.safeParse(value)
    if (!parsed.success) {
        const issues = parsed.error.issues.map(issue => `${[label, ...issue.path].join('.')}：${issue.message}`)
        throw new LedgerError(issues.join('；'))
    }
    return parsed.data
}

const optionKey = id => id.trim().toLowerCase()

function normalizeProposal(value) {
    const proposal = parseCardDetail(proposalSchema, value, 'proposal')
    const options = new Map()
    for (const { id } of proposal.options) {
        const key = optionKey(id)
        if (key === '') throw new LedgerError('proposal.options 的 id 不能为空白')
        if (key === 'other') throw new LedgerError('proposal.options 的 other 留给用户自由填写')
        if (options.has(key)) throw new LedgerError(`proposal.options 的 id 重复：${id}`)
        options.set(key, id)
    }
    if (proposal.recommendation !== undefined) {
        const option = options.get(optionKey(proposal.recommendation.option))
        if (option === undefined) throw new LedgerError('proposal.recommendation.option 必须对应一个选项')
        proposal.recommendation.option = option
    }
    return proposal
}

function cardChanges(current, next) {
    const changes = []
    const add = (kind, text) => changes.push({ at: next.updatedAt, by: next.updatedBy, kind, text })
    if (current.status !== next.status) add('status', `状态从 ${current.status} 改为 ${next.status}`)
    if (current.owner !== next.owner) add('owner', next.owner === null ? `取消负责人 ${current.owner}` : `负责人改为 ${next.owner}`)
    if (current.acceptance !== next.acceptance) {
        const previous = new Map((current.acceptance ?? []).filter(entry => entry.done).map(entry => [entry.id, entry.text]))
        const checked = new Map((next.acceptance ?? []).filter(entry => entry.done).map(entry => [entry.id, entry.text]))
        const changes = []
        for (const [id, title] of checked) if (!previous.has(id)) changes.push(`勾选「${title}」`)
        for (const [id, title] of previous) if (!checked.has(id)) changes.push(`取消勾选「${title}」`)
        if (changes.length > 0) add('acceptance', changes.join('，'))
    }
    if (current.proposal !== next.proposal && JSON.stringify(current.proposal) !== JSON.stringify(next.proposal)) {
        add('proposal', next.proposal === undefined ? '清空提案' : '更新提案')
    }
    return changes
}

function validateDecisionTarget(card, kind) {
    if (kind === 'choose') {
        if (card.block !== 'decide') throw new LedgerError(`${card.id} 不在待拍板`)
        if (isClosed(card)) throw new LedgerError(`${card.id} 已关闭，不能拍板`)
    }
    if ((kind === 'approve' || kind === 'reject') && (card.block === 'decide' || !card.needsApproval)) {
        throw new LedgerError(`${card.id} 不是要用户批准的看板项`)
    }
    if (kind === 'need-info' || kind === 'defer') {
        const awaitingDecision = card.block === 'decide' ? !isClosed(card) : pendingApproval(card)
        if (!awaitingDecision) throw new LedgerError(`${card.id} 当前无需用户决定`)
    }
}

function normalizeChoice(card, choice, quote, note) {
    const text = String(choice ?? '').trim()
    if (text === '') throw new LedgerError('拍板要写选了哪一项')
    if (card.proposal === undefined) return text
    const key = optionKey(text)
    if (key === 'other') {
        if (note === '' && /^在界面上拍板(?:：\s*other)?$/i.test(quote)) throw new LedgerError('选择其他时要写上用户实际填写的说明')
        return 'other'
    }
    const option = card.proposal.options.find(option => optionKey(option.id) === key)
    if (option === undefined) throw new LedgerError(`proposal 里没有选项 ${text}`)
    return option.id
}

function applyDecision(next, { kind, choice, quote, note }) {
    const fields = next.fields
    const explanation = note || quote
    if (kind === 'need-info') {
        fields.needInfo = explanation
        return
    }
    if (kind === 'defer') {
        fields.deferred = explanation
        return
    }
    delete fields.needInfo
    delete fields.deferred

    if (kind === 'choose') {
        next.status = 'done'
        fields.choice = choice
        fields.choiceNote = explanation
        return
    }
    if (kind === 'approve') {
        next.approved = true
        // 仍卡在原来的拒批原因时，恢复拒批前的依赖或回到待办。
        if (next.status === 'blocked' && fields.userRejection && fields.blockedOn === fields.userRejection) {
            fields.blockedOn = fields.blockedBefore ?? ''
            if (fields.blockedOn === '') next.status = 'todo'
        }
        fields.userRejection = ''
        fields.blockedBefore = ''
        return
    }
    // 记录拒批之前的阻塞原因，批准时可以放回去。
    const blockedBefore = next.status === 'blocked' && fields.blockedOn && fields.blockedOn !== fields.userRejection
        ? fields.blockedOn
        : fields.blockedBefore ?? ''
    const blockedOn = blockedBefore ? `用户不批：${quote}；原来卡在：${blockedBefore}` : `用户不批：${quote}`
    Object.assign(fields, { blockedOn, userRejection: blockedOn, blockedBefore })
    next.approved = false
    next.status = 'blocked'
}

/** 带本机时区偏移的时刻，比如 `2026-01-02 03:04:05 +08:00`（给人看的导出用）。 */
export function localTime(at) {
    const date = new Date(at)
    const offset = -date.getTimezoneOffset()
    const shifted = new Date(at + offset * 60_000).toISOString().slice(0, 19).replace('T', ' ')
    const sign = offset >= 0 ? '+' : '-'
    const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0')
    const minutes = String(Math.abs(offset) % 60).padStart(2, '0')
    return `${shifted} ${sign}${hours}:${minutes}`
}

export function exportMarkdown(team, data, { formatTime = localTime } = {}) {
    const lines = [`# team ${team} 的账本`, '']
    lines.push('## 名册', '')
    for (const [member, value] of Object.entries(data.roster?.members ?? {})) lines.push(`- ${member}：${value.kind}，${value.runner}${value.model === undefined ? '' : `，${value.model}${value.modelReason === undefined ? '' : `（${value.modelReason}）`}`}`)
    for (const block of BLOCKS) {
        const list = data.board.filter(value => value.block === block)
        if (list.length === 0) continue
        lines.push('', `## ${BLOCK_NAMES[block]}`, '')
        for (const value of list) {
            const approval = value.needsApproval ? (value.approved ? '，用户已批准' : '，要用户批准，未批') : ''
            lines.push(`### ${value.id} ${value.title}`, '', `状态 ${value.status}${value.owner ? `，负责 ${value.owner}` : ''}${value.direction ? `，方向 ${value.direction}` : ''}${approval}；第 ${value.revision} 版`)
            for (const [key, text] of Object.entries(value.fields)) lines.push('', `**${key}**：${text}`)
            for (const [key, ids] of Object.entries(value.relations ?? {})) {
                if (ids.length > 0) lines.push('', `**${RELATION_NAMES[key]}**：${ids.join('、')}`)
            }
            if (value.proposal !== undefined) {
                const { question, why, options, recommendation, background } = value.proposal
                lines.push('', `**要定的问题**：${question}`, '', `**为什么现在定**：${why}`, '', '**选项**', '')
                for (const option of options) lines.push(`- ${option.id} ${option.title}（后果：${option.consequence}。代价：${option.cost}）`)
                if (recommendation !== undefined) lines.push('', `**制作人的建议**：${recommendation.option}（${recommendation.reason}）`)
                if (background !== undefined) lines.push('', '**背景**', '', background)
            }
            if (value.acceptance !== undefined) {
                lines.push('', '**验收清单**', '')
                for (const entry of value.acceptance) lines.push(`- [${entry.done ? 'x' : ' '}] ${entry.text}${entry.note ? `（${entry.note}）` : ''}`)
            }
            lines.push('')
        }
    }
    if (data.approvals.length > 0) {
        lines.push('', '## 批准/决定记录', '')
        for (const value of data.approvals) {
            const action = DECISION_NAMES[value.kind ?? 'approve']
            const choice = value.choice === undefined ? '' : ` ${value.choice}`
            const note = value.note === undefined ? '' : `（意见：${value.note}）`
            const revision = value.revision === undefined ? '' : `，第 ${value.revision} 版`
            lines.push(`- ${formatTime(value.at)} ${value.task} ${action}${choice}：“${value.quote}”${note}（出处 ${value.source}，${value.recordedBy} 代录${revision}）`)
        }
    }
    lines.push('', '## 群消息', '')
    for (const value of data.messages) {
        const to = value.to === 'all' ? (value.urgent ? '紧急 @全体' : '广播') : `@${value.to.join(' @')}`
        const extra = [value.replyTo !== null ? `回复 #${value.replyTo}` : '', value.task !== null ? `关联 ${value.task}` : ''].filter(Boolean).join('，')
        lines.push(`- #${value.seq} ${formatTime(value.at)} ${value.from} → ${to}${extra ? `（${extra}）` : ''}：${value.text.replace(/\n/g, ' / ')}`)
    }
    return lines.join('\n') + '\n'
}
