/**
 * 记录被核心拦下的回复核对、轮次绑定与文字段身份。
 * 不写会话日志：插件日志不向仓库外插件开放，且格式迁移时只尽力保留；核心存储域能严格校验并在重启后恢复。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/replies
 */
import { describeError } from '../executor/errors.js'
import { createHash } from 'node:crypto'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { classifyReply, defaultReply, endReasonOf, turnEndOf, turnReply } from './outcome.js'

const policySchema = z.object({ unresolvedReply: z.enum(['mark', 'withhold', 'draft']), unresolvedPrefix: z.string(), withheldNotice: z.string() }).strict()
const hitSchema = z.object({ id: z.string(), reason: z.string(), sentinel: z.boolean(), data: z.unknown().nullable() }).strict()
const checkSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('pass'), at: z.number(), draft: z.string(), judged: z.array(z.string()) }).strict(),
    z.object({ kind: z.literal('block'), at: z.number(), draft: z.string(), hits: z.array(hitSchema), sentinel: z.boolean(), reason: z.string(), policy: policySchema }).strict(),
    z.object({ kind: z.literal('failed'), at: z.number(), event: z.string(), executor: z.string(), stage: z.string(), error: z.string() }).strict(),
])
const decisionSchema = z.object({ text: z.string(), disposition: z.enum(['revised', 'pass', 'unresolved']), silent: z.boolean(), withheld: z.boolean(), policy: policySchema }).strict()
const hookRecordSchema = z.object({ checks: z.array(checkSchema), decision: decisionSchema.nullable() }).strict()
const candidateSchema = z.object({ key: z.string(), hookTurn: z.string().nullable(), role: z.enum(['answer', 'recalled']), record: hookRecordSchema.nullable(), missing: z.boolean(), lost: z.boolean() }).strict()
const pieceSchema = z.object({ piece: z.number().int().nullable(), role: z.enum(['answer', 'draft', 'sentinel', 'display', 'input-consumed']), hookTurn: z.string().nullable(), recalled: z.literal(true).optional() }).strict()
const pieceRefSchema = pieceSchema.extend({ step: z.number() }).strict()
const replySchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('reply'), text: z.string(), disposition: z.enum(['revised', 'pass', 'unresolved']).optional(), truncated: z.literal(true).optional() }).strict(),
    z.object({ kind: z.literal('silent'), disposition: z.enum(['revised', 'pass', 'unresolved']).optional() }).strict(),
    z.object({ kind: z.literal('wait'), disposition: z.enum(['revised', 'pass', 'unresolved']).optional() }).strict(),
    z.object({ kind: z.literal('withheld'), notice: z.string(), disposition: z.literal('unresolved') }).strict(),
    z.object({ kind: z.literal('unavailable'), cause: z.string() }).strict(),
])
const finalSchema = z.discriminatedUnion('kind', replySchema.options.map(schema => schema.extend({ pieces: z.array(pieceRefSchema) }).strict()))

export const repliesDomainSpec = defineDomain({
    name: 'mind_framework_core_replies',
    version: 1,
    layout: 'per-record',
    tables: {
        turns: {
            valueSchema: z.object({ sessionId: z.string(), turn: z.number(), at: z.number(), candidates: z.array(candidateSchema), final: finalSchema.nullable(), incomplete: z.boolean() }).strict(),
        },
        // 物理表名使用下划线；逻辑表仍是 hookTurns。
        hook_turns: {
            valueSchema: z.object({ hookTurn: z.string(), sessionId: z.string(), at: z.number(), checks: z.array(checkSchema), decision: decisionSchema.nullable(), bindings: z.array(z.object({ turn: z.number(), role: z.enum(['answer', 'recalled']) }).strict()), ownership: z.enum(['unbound', 'bound', 'detached', 'abandoned']), abandonReason: z.string().nullable(), settledAt: z.number().nullable() }).strict(),
        },
        segments: {
            valueSchema: z.object({ sessionId: z.string(), turn: z.number(), step: z.number(), pieces: z.array(pieceSchema) }).strict(),
        },
    },
})

const clone = value => value === null || value === undefined ? value : structuredClone(value)
const recordId = (...parts) => createHash('sha256').update(parts.map(String).join('\u0000')).digest('hex')
const turnId = (sessionId, turn) => recordId('turn', sessionId, turn)
const hookId = hookTurn => recordId('hook', hookTurn)
const segmentId = (sessionId, turn, step) => recordId('segments', sessionId, turn, step)
const validTurn = turn => Number.isSafeInteger(turn) && turn >= 0
const parseParameter = (schema, value, label) => {
    try {
        return schema.parse(value)
    } catch (error) {
        throw new TypeError(`${label} 无效: ${describeError(error)}`)
    }
}

/** 将 unresolved 草稿按冻结策略处置；hooks.js 定稿和回复读取共用此函数。 */
export function applyUnresolved(draft, policy) {
    parseParameter(policySchema, policy, 'policy')
    if (typeof draft !== 'string') throw new TypeError('draft 必须是字符串')
    if (policy.unresolvedReply === 'withhold') return { text: '', disposition: 'unresolved', silent: false, withheld: true, policy: clone(policy) }
    const text = policy.unresolvedReply === 'mark' ? `${policy.unresolvedPrefix}\n${draft}` : draft
    return { text, disposition: 'unresolved', silent: false, withheld: false, policy: clone(policy) }
}

/** 创建只属于核心的回复记录服务。 */
export function createReplies(domain, { readEvents, report = () => {}, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    if (!domain?.table) throw new TypeError('domain 必须是已打开的回复存储域')
    const tables = { turns: domain.table('turns'), hookTurns: domain.table('hook_turns'), segments: domain.table('segments') }
    const cache = Object.fromEntries(Object.entries(tables).map(([name, table]) => [name, new Map([...table.entries()].map(([key, value]) => [key, clone(value)]))]))
    const queues = new Map()
    // 只有本进程改过的轮才可按内存解释；冷启动读到的 incomplete 仍须冻结。
    const changedTurns = new Set()
    // 从存储加载的 final 已经落盘；本进程新写的 final 仅在 persist 成功后加入。
    const persistedFinals = new Set([...cache.turns].filter(([, value]) => value.final !== null).map(([key]) => key))
    const finishingTurns = new Map()
    const reportedMissingCandidates = new Set()
    let quarantined = false
    let quarantineReported = false
    const detailFor = (name, value) => ({ table: name === 'hookTurns' ? 'hook_turns' : name, sessionId: value.sessionId, turn: value.turn, hookTurn: value.hookTurn })

    function reportMissingCandidate(sessionId, turn, candidate, text) {
        const key = recordId('missing', sessionId, turn, candidate.key, candidate.role)
        if (reportedMissingCandidates.has(key)) return
        reportedMissingCandidates.add(key)
        report('core/reply-record-missing', { sessionId, turn, hookTurn: candidate.hookTurn, text })
    }

    async function persist(name, key, info, markIncomplete = true) {
        if (quarantined) return { persisted: false, quarantined: true }
        const prior = queues.get(`${name}:${key}`) ?? Promise.resolve()
        let release
        const current = new Promise(resolve => { release = resolve })
        const queueKey = `${name}:${key}`
        const chain = prior.then(() => current)
        queues.set(queueKey, chain)
        await prior
        try {
            for (let attempt = 0; attempt < 4; attempt += 1) {
                try {
                    if (quarantined) return { persisted: false, quarantined: true }
                    const latest = cache[name].get(key)
                    if (latest === undefined) await tables[name].delete(key)
                    else await tables[name].put(key, clone(latest))
                    return { persisted: true, quarantined: false }
                } catch (error) {
                    if (error?.code === 'unknown-state') {
                        quarantined = true
                        if (!quarantineReported) {
                            quarantineReported = true
                            report('core/reply-storage-quarantined', { ...detailFor(name, info), text: `回复存储域已隔离（从会话 ${info.sessionId} 第 ${info.turn ?? '未知'} 轮起）；需重启 Host 才能恢复，期间拦过的轮重启后按旧规则读。` })
                        }
                        return { persisted: false, quarantined: true }
                    }
                    if (attempt < 3) await sleep([200, 1000, 3000][attempt])
                }
            }
        } finally {
            release()
            if (queues.get(queueKey) === chain) queues.delete(queueKey)
        }
        const turnLabel = info.turn === undefined ? `钩子轮 ${info.hookTurn ?? '未知'}` : `第 ${info.turn} 轮`
        report('core/reply-record-failed', { ...detailFor(name, info), text: `${detailFor(name, info).table} 写入失败，会话 ${info.sessionId}，${turnLabel}；这一轮重启后会按旧规则读，本进程里照常。` })
        if (markIncomplete && name === 'hookTurns') {
            const hook = cache.hookTurns.get(key)
            for (const binding of hook?.bindings ?? []) {
                const id = turnId(hook.sessionId, binding.turn)
                const turn = cache.turns.get(id)
                if (turn?.candidates.some(candidate => candidate.hookTurn === hook.hookTurn && candidate.record === null)) {
                    turn.incomplete = true
                    await persist('turns', id, turn, false)
                }
            }
        }
        // 释放本次同键写队列后才补写，避免 turns 等待自己；首次建记录失败没有旧候选可冻结。
        if (markIncomplete && info.sessionId && validTurn(info.turn)) {
            const id = turnId(info.sessionId, info.turn)
            const turn = cache.turns.get(id)
            if (turn && (name !== 'turns' || tables.turns.get(id) !== undefined)) {
                turn.incomplete = true
                await persist('turns', id, turn, false)
            }
        }
        return { persisted: false, quarantined: false }
    }

    function beginHook(sessionId, hookTurn) {
        if (typeof sessionId !== 'string' || !sessionId || typeof hookTurn !== 'string' || !hookTurn) throw new TypeError('sessionId 和 hookTurn 必须是非空字符串')
        const key = hookId(hookTurn)
        if (!cache.hookTurns.has(key)) cache.hookTurns.set(key, { hookTurn, sessionId, at: now(), checks: [], decision: null, bindings: [], ownership: 'unbound', abandonReason: null, settledAt: null })
    }

    async function recordCheck(sessionId, hookTurn, check, decision = null) {
        if (typeof sessionId !== 'string' || typeof hookTurn !== 'string') throw new TypeError('sessionId 和 hookTurn 无效')
        parseParameter(checkSchema, check, 'check')
        if (decision !== null) parseParameter(decisionSchema, decision, 'decision')
        const key = hookId(hookTurn)
        let record = cache.hookTurns.get(key)
        if (!record) {
            beginHook(sessionId, hookTurn)
            record = cache.hookTurns.get(key)
        }
        if (record.sessionId !== sessionId) throw new TypeError('hookTurn 不属于该 sessionId')
        record.checks.push(clone(check))
        // 定稿以后同轮的新候选又被拦：旧定稿不再是这一轮的结果，随这一笔一起清掉，没再定稿就按最新的拦截处置。
        if (check.kind === 'block') record.decision = null
        if (decision !== null) record.decision = clone(decision)
        for (const binding of record.bindings) changedTurns.add(turnId(sessionId, binding.turn))
        return persist('hookTurns', key, record)
    }

    function hookRecord(sessionId, hookTurn) {
        if (typeof sessionId !== 'string' || typeof hookTurn !== 'string') return null
        const record = cache.hookTurns.get(hookId(hookTurn))
        return !record || record.sessionId !== sessionId ? null : clone({ checks: record.checks, decision: record.decision })
    }

    async function bindTurn(sessionId, hookTurn, options = {}) {
        const { turn, role, record, lostKey } = options
        let ended = false
        if (typeof sessionId === 'string' && sessionId && validTurn(turn) && typeof readEvents === 'function') {
            try {
                const events = await readEvents(sessionId)
                ended = Array.isArray(events) && endReasonOf(events, turn) !== null
            } catch (error) {
                report('core/reply-events-unreadable', { sessionId, turn, hookTurn, text: `无法读取会话 ${sessionId} 的事件，仍按执行方给出的当前轮 ${turn} 绑定：${describeError(error)}` })
            }
        }
        if (typeof sessionId !== 'string' || !sessionId || !validTurn(turn) || !['answer', 'recalled'].includes(role) || ended) {
            report('core/reply-turn-unbound', { sessionId, turn, hookTurn, text: '绑定回复候选时 turn 无效或已结束，未绑定到其他轮。' })
            return { bound: false, persisted: false, record: null }
        }
        if (hookTurn === null && (typeof lostKey !== 'string' || !lostKey)) throw new TypeError('取回丢失时必须提供 lostKey')
        if (hookTurn !== null && (typeof hookTurn !== 'string' || !hookTurn)) throw new TypeError('hookTurn 必须是编号或 null')
        if (record !== undefined && record !== null) parseParameter(hookRecordSchema, record, 'record')
        const hook = hookTurn === null ? null : cache.hookTurns.get(hookId(hookTurn))
        if (hookTurn !== null && hook && hook.sessionId !== sessionId) throw new TypeError('hookTurn 不属于该 sessionId')
        const recordCopy = record ? clone(record) : hook && (hook.checks.length > 0 || hook.decision !== null) ? clone({ checks: hook.checks, decision: hook.decision }) : null
        if (hookTurn === null) report('core/reply-recalled-lost', { sessionId, turn, lostKey, text: `取回的钩子轮记录已丢失：${lostKey}` })
        const key = turnId(sessionId, turn)
        let turnRecord = cache.turns.get(key)
        if (!turnRecord) {
            turnRecord = { sessionId, turn, at: now(), candidates: [], final: null, incomplete: false }
            cache.turns.set(key, turnRecord)
        }
        const candidateKey = hookTurn ?? lostKey
        const duplicate = turnRecord.candidates.some(item => item.key === candidateKey && item.role === role)
        if (!duplicate) {
            const candidate = { key: candidateKey, hookTurn, role, record: recordCopy, missing: hookTurn !== null && !hook && !recordCopy, lost: hookTurn === null }
            if (candidate.missing) reportMissingCandidate(sessionId, turn, candidate, `找不到钩子轮记录 ${hookTurn}，候选按缺失记录保留。`)
            if (role === 'recalled') {
                const firstAnswer = turnRecord.candidates.findIndex(item => item.role === 'answer')
                turnRecord.candidates.splice(firstAnswer < 0 ? turnRecord.candidates.length : firstAnswer, 0, candidate)
            } else {
                turnRecord.candidates.push(candidate)
            }
            if (hook && !hook.bindings.some(item => item.turn === turn && item.role === role)) {
                hook.bindings.push({ turn, role })
                hook.ownership = 'bound'
                await persist('hookTurns', hookId(hookTurn), hook)
            }
        }
        changedTurns.add(key)
        const result = await persist('turns', key, turnRecord)
        return { bound: true, persisted: result.persisted, record: clone(recordCopy) }
    }

    async function detachTurn(sessionId, hookTurn) {
        if (typeof sessionId !== 'string' || typeof hookTurn !== 'string') throw new TypeError('sessionId 和 hookTurn 无效')
        const key = hookId(hookTurn)
        const record = cache.hookTurns.get(key)
        if (!record || record.sessionId !== sessionId) return null
        record.ownership = 'detached'
        await persist('hookTurns', key, record)
        return clone({ checks: record.checks, decision: record.decision })
    }

    async function abandonTurn(sessionId, hookTurn, reason) {
        if (typeof sessionId !== 'string' || typeof hookTurn !== 'string' || typeof reason !== 'string') throw new TypeError('放弃归属参数无效')
        const key = hookId(hookTurn)
        let record = cache.hookTurns.get(key)
        if (!record) {
            beginHook(sessionId, hookTurn)
            record = cache.hookTurns.get(key)
        }
        if (record.sessionId !== sessionId) throw new TypeError('hookTurn 不属于该 sessionId')
        record.ownership = 'abandoned'
        record.abandonReason = reason
        return persist('hookTurns', key, record)
    }

    async function segments(sessionId, { turn, step, pieces } = {}) {
        if (typeof sessionId !== 'string' || !sessionId || !validTurn(turn) || !Number.isSafeInteger(step) || step < 0 || !Array.isArray(pieces)) throw new TypeError('segments 参数无效')
        try {
            pieces.forEach(piece => pieceSchema.parse(piece))
        } catch (error) {
            throw new TypeError(`segments pieces 无效: ${describeError(error)}`)
        }
        if (pieces.some(piece => piece.piece === null) && pieces.some(piece => piece.piece !== null)) throw new TypeError('原生整步 piece:null 不能与逐块条目混用')
        if (new Set(pieces.map(piece => piece.piece)).size !== pieces.length) throw new TypeError('同一步每个 piece 最多一条')
        const key = segmentId(sessionId, turn, step)
        cache.segments.set(key, { sessionId, turn, step, pieces: clone(pieces) })
        changedTurns.add(turnId(sessionId, turn))
        return persist('segments', key, { sessionId, turn })
    }

    async function piecesOf(sessionId, turn) {
        if (typeof sessionId !== 'string' || !validTurn(turn)) throw new TypeError('sessionId 或 turn 无效')
        const tr = cache.turns.get(turnId(sessionId, turn))
        if (tr?.final) return clone(tr.final.pieces ?? [])
        const refs = []
        for (const segment of cache.segments.values()) {
            if (segment.sessionId === sessionId && segment.turn === turn) {
                for (const piece of segment.pieces) refs.push({ ...clone(piece), step: segment.step })
            }
        }
        return clone(refs.sort((a, b) => a.step - b.step || (a.piece ?? -1) - (b.piece ?? -1)))
    }

    async function markSettled(sessionId, hookTurn) {
        const key = hookId(hookTurn)
        const record = cache.hookTurns.get(key)
        if (!record || record.sessionId !== sessionId) return
        record.settledAt = now()
        await persist('hookTurns', key, record)
        for (const turn of new Set(record.bindings.map(binding => binding.turn))) {
            try {
                await finishTurn(sessionId, turn)
            } catch (error) {
                report('core/reply-finish-failed', { sessionId, turn, hookTurn, text: `收尾会话 ${sessionId} 第 ${turn} 轮失败：${describeError(error)}` })
            }
        }
    }

    function piecesFor(sessionId, turn) {
        const tr = cache.turns.get(turnId(sessionId, turn))
        if (tr?.final) return clone(tr.final.pieces ?? [])
        const refs = []
        for (const segment of cache.segments.values()) {
            if (segment.sessionId === sessionId && segment.turn === turn) {
                for (const piece of segment.pieces) refs.push({ ...clone(piece), step: segment.step })
            }
        }
        return refs.sort((a, b) => a.step - b.step || (a.piece ?? -1) - (b.piece ?? -1))
    }

    function recordFor(candidate, sessionId) {
        if (candidate.lost) return { checks: [], decision: null }
        if (candidate.record) return candidate.record
        if (candidate.hookTurn === null) return null
        return hookRecord(sessionId, candidate.hookTurn)
    }

    function resultFromRecord(record, events, turn, sessionId, hookTurn, pieces) {
        const decision = record?.decision
        if (decision) {
            if (decision.withheld) return { kind: 'withheld', notice: decision.policy.withheldNotice, disposition: 'unresolved' }
            if (decision.silent) return { kind: 'silent', disposition: decision.disposition }
            return { ...classifyReply(decision.text, { truncated: endReasonOf(events, turn) === 'max-tokens' }), disposition: decision.disposition }
        }
        const lastBlock = [...(record?.checks ?? [])].reverse().find(check => check.kind === 'block')
        if (lastBlock) {
            report('core/reply-decision-missing', { sessionId, turn, hookTurn, text: `钩子轮 ${hookTurn} 有拦截记录但没有定稿，按 unresolved 处置。` })
            const unresolved = applyUnresolved(lastBlock.draft, lastBlock.policy)
            if (unresolved.withheld) return { kind: 'withheld', notice: lastBlock.policy.withheldNotice, disposition: 'unresolved' }
            if (unresolved.silent) return { kind: 'silent', disposition: 'unresolved' }
            return { ...classifyReply(unresolved.text, { truncated: endReasonOf(events, turn) === 'max-tokens' }), disposition: 'unresolved' }
        }
        return defaultReply(events, turn, { pieces })
    }

    // 读、轮末和启动共用此唯一算法，确保三个出口对同一轮有同一解释。
    async function settle(sessionId, turn, suppliedEvents) {
        if (typeof sessionId !== 'string' || !validTurn(turn)) throw new TypeError('sessionId 或 turn 无效')
        let events = suppliedEvents
        if (events === undefined) {
            try {
                if (typeof readEvents !== 'function') throw new Error('readEvents 未配置')
                events = await readEvents(sessionId)
            } catch (error) {
                report('core/reply-events-unreadable', { sessionId, turn, text: `无法读取会话 ${sessionId} 的事件：${describeError(error)}` })
                return { reply: { kind: 'unavailable', cause: 'events-unreadable' }, pieces: piecesFor(sessionId, turn), clean: false, ended: false }
            }
        }
        if (!Array.isArray(events)) {
            report('core/reply-events-unreadable', { sessionId, turn, text: `会话 ${sessionId} 的事件读取结果无效。` })
            return { reply: { kind: 'unavailable', cause: 'events-unreadable' }, pieces: piecesFor(sessionId, turn), clean: false, ended: false }
        }
        const endEvent = turnEndOf(events, turn)
        const reason = endReasonOf(events, turn)
        const ended = Boolean(endEvent)
        const key = turnId(sessionId, turn)
        const turnRecord = cache.turns.get(key)
        const pieces = piecesFor(sessionId, turn)
        const tr = turnRecord
        let clean = pieces.every(piece => !['draft', 'sentinel', 'display', 'input-consumed'].includes(piece.role))
        let records = []
        if (tr) {
            for (const candidate of tr.candidates) {
                const record = recordFor(candidate, sessionId)
                const resolved = candidate.lost || (!candidate.missing && record !== null)
                records.push({ candidate, record, resolved })
                if (!resolved || record?.checks.some(check => check.kind === 'block')) clean = false
            }
        }
        if (!ended) return { reply: { kind: 'open' }, pieces, clean, ended: false }
        if (reason !== 'completed' && reason !== 'max-tokens') return { reply: { kind: 'unavailable', cause: reason ?? 'unknown' }, pieces, clean, ended: true }
        // 已有定稿就按定稿交：钩子记录可能已经正常回收，再查前序候选只会误报缺记录。
        if (tr?.final) {
            const { pieces: ignored, ...reply } = tr.final
            return { reply: clone(reply), pieces, clean, ended: true }
        }
        for (const item of records.slice(0, -1)) {
            if (!item.candidate.lost && (!item.resolved || item.candidate.missing)) {
                reportMissingCandidate(sessionId, turn, item.candidate, `会话 ${sessionId} 第 ${turn} 轮前序候选的钩子轮记录缺失。`)
            }
        }

        // 内存结果只来自本进程创建或修改过的记录；冷读 incomplete 则表示存储状态不完整。
        // 本进程维护着完整可变状态，不能让写失败留下的 incomplete 覆盖它；冷启动缓存则按标记冻结。
        const local = changedTurns.has(key)
        if (local) {
            if (!tr) return { reply: defaultReply(events, turn, { pieces }), pieces, clean, ended: true }
        } else if (!tr) {
            return { reply: defaultReply(events, turn, { pieces }), pieces, clean, ended: true }
        } else if (tr.incomplete) {
            report('core/reply-record-missing', { sessionId, turn, text: `会话 ${sessionId} 第 ${turn} 轮的回复记录标记为 incomplete。` })
            return { reply: { kind: 'unavailable', cause: 'record-incomplete' }, pieces, clean: false, ended: true }
        }

        if (!tr) return { reply: defaultReply(events, turn, { pieces }), pieces, clean, ended: true }
        const selected = records.at(-1)
        if (selected && (!selected.resolved || selected.candidate.missing)) {
            reportMissingCandidate(sessionId, turn, selected.candidate, `会话 ${sessionId} 第 ${turn} 轮最后候选的钩子轮记录缺失。`)
            return { reply: { kind: 'unavailable', cause: 'record-missing' }, pieces, clean: false, ended: true }
        }
        const reply = selected ? resultFromRecord(selected.record, events, turn, sessionId, selected.candidate.hookTurn, pieces) : defaultReply(events, turn, { pieces })
        return { reply, pieces, clean, ended: true }
    }

    async function replyOf(sessionId, turn, events) {
        return clone((await settle(sessionId, turn, events)).reply)
    }

    /** 明确的等待/不发决定；空回答虽归 silent，却不是一个不发决定。仅供出口对账，不决定正文。 */
    async function decisionOf(sessionId, turn, events) {
        const supplied = events ?? await readEvents(sessionId)
        const settled = await settle(sessionId, turn, supplied)
        if (settled.reply.kind === 'wait') return { kind: 'wait' }
        if (settled.reply.kind !== 'silent') return null
        const candidate = cache.turns.get(turnId(sessionId, turn))?.candidates.at(-1)
        const decision = candidate ? recordFor(candidate, sessionId)?.decision : null
        const text = decision?.text ?? turnReply(supplied, turn, { pieces: settled.pieces })?.text ?? ''
        return text.trim() !== '' && classifyReply(text).kind === 'silent' ? { kind: 'silent' } : null
    }

    async function removeTurnArtifacts(sessionId, turn) {
        let success = true
        const key = turnId(sessionId, turn)
        if (cache.turns.has(key)) {
            const prior = cache.turns.get(key)
            cache.turns.delete(key)
            const result = await persist('turns', key, { sessionId, turn }, false)
            if (!result.persisted) cache.turns.set(key, prior)
            success &&= result.persisted
        }
        for (const [key, segment] of [...cache.segments]) {
            if (segment.sessionId !== sessionId || segment.turn !== turn) continue
            cache.segments.delete(key)
            const result = await persist('segments', key, segment, false)
            if (!result.persisted) cache.segments.set(key, segment)
            success &&= result.persisted
        }
        if (success) {
            changedTurns.delete(turnId(sessionId, turn))
            persistedFinals.delete(turnId(sessionId, turn))
        }
        return success
    }

    function hooksSettled(sessionId, tr) {
        const cutoff = now() - 24 * 60 * 60 * 1000
        return tr.candidates.every(candidate => {
            if (candidate.hookTurn === null) return true
            const hook = cache.hookTurns.get(hookId(candidate.hookTurn))
            return !hook || hook.settledAt !== null || hook.at < cutoff
        })
    }

    async function finishTurnOnce(sessionId, turn, { events, skipSettled = false } = {}) {
        let supplied = events
        if (supplied === undefined) {
            try {
                if (typeof readEvents !== 'function') throw new Error('readEvents 未配置')
                supplied = await readEvents(sessionId)
            } catch (error) {
                report('core/reply-events-unreadable', { sessionId, turn, text: `无法读取会话 ${sessionId} 的事件：${describeError(error)}` })
                return { terminal: false }
            }
        }
        if (!Array.isArray(supplied)) {
            report('core/reply-events-unreadable', { sessionId, turn, text: `会话 ${sessionId} 的事件读取结果无效。` })
            return { terminal: false }
        }
        const key = turnId(sessionId, turn)
        let tr = cache.turns.get(key)
        const hasSegments = [...cache.segments.values()].some(item => item.sessionId === sessionId && item.turn === turn)
        if (!tr && !hasSegments) return { terminal: false }
        const settled = await settle(sessionId, turn, supplied)
        if (!settled.ended || settled.reply.kind === 'open') return { terminal: false }
        if (tr?.final) {
            // 只有确认 final 已落盘的轮才能删除恢复所需的段身份与钩子记录。
            if (!persistedFinals.has(key)) {
                const written = await persist('turns', key, tr, false)
                if (!written.persisted) return { terminal: false }
                persistedFinals.add(key)
            }
            let terminal = true
            for (const [segmentKey, segment] of [...cache.segments]) {
                if (segment.sessionId !== sessionId || segment.turn !== turn) continue
                cache.segments.delete(segmentKey)
                const removed = await persist('segments', segmentKey, segment, false)
                if (!removed.persisted) cache.segments.set(segmentKey, segment)
                terminal &&= removed.persisted
            }
            if (terminal) await collectHooks(sessionId, tr)
            return { terminal }
        }
        if (tr && !skipSettled && !hooksSettled(sessionId, tr)) return { terminal: false }
        // 没有 Stop 候选也要保存消费段：清掉身份后，冷读会又把最后的空消息当回答。
        if (!tr && settled.pieces.some(piece => piece.role === 'input-consumed')) {
            tr = { sessionId, turn, at: now(), candidates: [], final: null, incomplete: false }
            cache.turns.set(key, tr)
        }
        if (!tr) return { terminal: await removeTurnArtifacts(sessionId, turn) }
        if (settled.clean) {
            const terminal = await removeTurnArtifacts(sessionId, turn)
            if (terminal) await collectHooks(sessionId, tr)
            return { terminal }
        }
        const keep = settled.pieces.filter(piece => ['draft', 'sentinel', 'display', 'input-consumed'].includes(piece.role) || piece.recalled === true)
        const final = { ...clone(settled.reply), pieces: clone(keep) }
        tr.final = final
        tr.incomplete = false
        const written = await persist('turns', key, tr, false)
        if (!written.persisted) return { terminal: false }
        persistedFinals.add(key)
        for (const [segmentKey, segment] of [...cache.segments]) {
            if (segment.sessionId !== sessionId || segment.turn !== turn) continue
            cache.segments.delete(segmentKey)
            const removed = await persist('segments', segmentKey, segment, false)
            if (!removed.persisted) {
                cache.segments.set(segmentKey, segment)
                return { terminal: false }
            }
        }
        changedTurns.delete(key)
        await collectHooks(sessionId, tr)
        return { terminal: true }
    }

    function finishTurn(sessionId, turn, options) {
        const key = turnId(sessionId, turn)
        const active = finishingTurns.get(key)
        if (active) return active
        // markSettled、轮末与 recover 可能同时收尾；共用同一 Promise 才不会交错写 final 和删恢复记录。
        const pending = Promise.resolve().then(() => finishTurnOnce(sessionId, turn, options))
        finishingTurns.set(key, pending)
        return pending.finally(() => {
            if (finishingTurns.get(key) === pending) finishingTurns.delete(key)
        })
    }

    async function collectHooks(sessionId, tr) {
        for (const candidate of tr.candidates) {
            if (!candidate.hookTurn) continue
            const key = hookId(candidate.hookTurn)
            const hook = cache.hookTurns.get(key)
            if (!hook || hook.sessionId !== sessionId) continue
            const allTerminal = hook.bindings.every(binding => {
                const boundKey = turnId(sessionId, binding.turn)
                const bound = cache.turns.get(boundKey)
                // 内存 final 可能尚未写成；钩子记录承载恢复依据，只有落盘定稿才能回收。
                return !bound || (bound.final !== null && persistedFinals.has(boundKey))
            })
            if (allTerminal) {
                cache.hookTurns.delete(key)
                await persist('hookTurns', key, hook, false)
            }
        }
    }

    async function recover() {
        const sessions = new Map()
        for (const item of cache.turns.values()) {
            if (!sessions.has(item.sessionId)) sessions.set(item.sessionId, new Set())
            if (!item.final) sessions.get(item.sessionId).add(item.turn)
        }
        for (const item of cache.segments.values()) {
            if (!sessions.has(item.sessionId)) sessions.set(item.sessionId, new Set())
            const turn = cache.turns.get(turnId(item.sessionId, item.turn))
            if (!turn || turn.final) sessions.get(item.sessionId).add(item.turn)
        }
        const eventResults = new Map()
        const unreadableSessions = new Set()
        for (const [sessionId, turns] of sessions) {
            try {
                if (typeof readEvents !== 'function') throw new Error('readEvents 未配置')
                const events = await readEvents(sessionId)
                eventResults.set(sessionId, Array.isArray(events) ? events : null)
                if (!Array.isArray(events)) throw new Error('事件读取结果无效')
            } catch (error) {
                eventResults.set(sessionId, null)
                unreadableSessions.add(sessionId)
                report('core/reply-events-unreadable', { sessionId, text: `启动收尾无法读取会话 ${sessionId} 的事件：${describeError(error)}` })
                continue
            }
            for (const turn of turns) {
                try { await finishTurn(sessionId, turn, { events: eventResults.get(sessionId), skipSettled: true }) }
                catch (error) { report('core/reply-finish-failed', { sessionId, turn, text: `启动收尾会话 ${sessionId} 第 ${turn} 轮失败：${describeError(error)}` }) }
            }
        }
        const cutoff = now() - 24 * 60 * 60 * 1000
        for (const [key, hook] of [...cache.hookTurns]) {
            if (unreadableSessions.has(hook.sessionId)) continue
            try {
                const terminal = hook.bindings.every(binding => {
                    const turnKey = turnId(hook.sessionId, binding.turn)
                    const tr = cache.turns.get(turnKey)
                    // 恢复计算出的内存 final 仍可能写盘失败；保留钩子记录供下次恢复。
                    return !tr || (tr.final !== null && persistedFinals.has(turnKey))
                })
                if ((hook.bindings.length === 0 && hook.at < cutoff) || (hook.bindings.length > 0 && terminal)) {
                    cache.hookTurns.delete(key)
                    await persist('hookTurns', key, hook, false)
                }
            } catch (error) {
                report('core/reply-finish-failed', { sessionId: hook.sessionId, hookTurn: hook.hookTurn, text: `回收钩子轮 ${hook.hookTurn} 失败：${describeError(error)}` })
            }
        }
    }

    return { beginHook, recordCheck, hookRecord, bindTurn, detachTurn, abandonTurn, segments, piecesOf, markSettled, settle, replyOf, decisionOf, finishTurn, recover }
}
