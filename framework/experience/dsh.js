/**
 * 经历库的内置来源：DSH 会话。
 *
 * - 条目编号照旧 `dsh:<会话>:<事件 seq>`，操作 `dsh:<会话>:<seq>:<块编号>`，`tie` 是事件 seq。
 * - **谁说的从 `user/message` 的 `source.speaker` 读**（核心在入口定好，日志里不会再变），不再查渠道收件表：
 *   用户本人记 `user`；别的会话、外部调用方、渠道上的别人记 `peer`；程序放进来的记 `system`，类别取 `source.kind`；
 *   认不出来的记"来处不明"并报一次。正文按 `source.annotation` 去掉来源标注，只留原文。
 * - 每条输入都收（旧的只收一张表里的来源，待告知留言、持续工作的回执被悄悄丢掉）。
 * - 模型消息先按 `piecesOf(turn)` 的段身份排除 `draft`、`sentinel`、`display`，再处理文字；取回段按自身身份判断，`recalled` 只是标记。
 * - 每轮最新模型消息先压着；下一条模型消息到来后，前一条记为过程。`turn/end` 时才读取核心 `replyOf(turn)`：最终回复按结构位置识别，末条其余文字合成 `:p`（`tie = seq - 0.25`）；其它模型消息按原事件编号记过程。
 * - 切换之前的旧日志没有 `speaker`：库里已经有的保留旧的分类，没有的才记成"来处不明"（见 `index.js`）。
 * - 解析要的状态（当前轮号、上一次的模型）由解析器自己带着，所以既能整份读，也能一条条喂。
 *
 * @module @loveandbeepbrother/dsh-galatea/experience/dsh
 */

import { createHash } from 'node:crypto'

import { BUILTIN_SOURCES, withoutAnnotation } from '../core/classify.js'
import { describeOp, textOfBlocks } from './parse.js'

const PARTY_LABEL = speaker => `${speaker.name ?? '渠道上的别人'}（${speaker.exit}）`
const PROVENANCE_PREFIX = 'dsh-source-v1:'
export const eventTimeOf = event => Number.isFinite(event.data?.source?.arrivedAt) ? event.data.source.arrivedAt : event.time

/** 一条用户消息的角色、类别、对方、关联编号。 */
export function meaningOf(source) {
    const speaker = source?.speaker
    const via = source?.via
    const link = typeof source?.link === 'string' && source.link !== '' ? { link: source.link } : {}
    switch (speaker?.kind) {
        case 'user': return { role: 'user', kind: '用户', party: via?.label ?? via?.exit ?? '桌面', ...link }
        case 'session': return { role: 'peer', kind: via?.label ?? '会话转来', party: `会话 ${speaker.sessionId}`, ...link }
        case 'external': return { role: 'peer', kind: via?.label ?? '外部调用方转来', party: `外部调用方 ${speaker.name}`, ...link }
        case 'party': return { role: 'peer', kind: via?.label ?? '渠道上的别人', party: PARTY_LABEL(speaker), ...link }
        case 'program': return { role: 'system', kind: via?.label ?? String(source?.kind ?? '程序转交'), party: `插件 ${speaker.plugin}`, ...link }
        case 'unknown': return { role: 'system', kind: '来处不明', ...link, unknown: true }
        default: return { role: 'system', kind: '来处不明', ...link, legacy: true }
    }
}

// 复用 entries.turn 保存原轮号和输入出处。关联 link 仍存末条序号，供已有的串联查询使用。
function turnWithProvenance(turn, source) {
    if (typeof source?.kind !== 'string') return turn
    const { kind: sourceKind, speaker } = source
    const teamSeqs = sourceKind === 'team-message' && Array.isArray(source.teamSeqs)
        && source.teamSeqs.length > 0 && source.teamSeqs.every(seq => Number.isSafeInteger(seq) && seq > 0)
        ? source.teamSeqs : undefined
    return PROVENANCE_PREFIX + JSON.stringify({ turn, sourceKind, speaker, teamSeqs })
}

/** 旧条目只保存轮号；读取时仍还原原来的值。 */
export function dshEntryProvenance(turn) {
    return turn?.startsWith(PROVENANCE_PREFIX) ? JSON.parse(turn.slice(PROVENANCE_PREFIX.length)) : { turn: turn ?? undefined }
}

/**
 * 一个会话的解析器。先按核心段身份排除草稿、照发标记和显示段；最新模型消息压到 `turn/end`，此时读取核心结果。
 * 回复块按段身份过滤后的结构位置认定，不按正文相等匹配；末条的非回复文字合成 `:p`，编号为 `dsh:<会话>:<seq>:p`、`tie` 为 `seq - 0.25`。
 * @param {string} sessionId 会话编号
 * @param {{replyOf: (turn:number)=>Promise<object>, piecesOf: (turn:number)=>Promise<Array<object>>}} readers 核心结果与段身份读取器
 * @returns `{ feed(event) → Promise<{ entries, ops }>, heldSeq() → number|null }`
 */
export function createDshParser(sessionId, { replyOf, piecesOf } = {}) {
    if (typeof replyOf !== 'function' || typeof piecesOf !== 'function') throw new TypeError('replyOf 和 piecesOf 必须是函数')
    let turn = null
    let selected
    let held
    const base = (event, entryTurn = turn) => ({ id: `dsh:${sessionId}:${event.seq}`, thread: sessionId, at: event.time, tie: event.seq, ...entryTurn === null ? {} : { turn: String(entryTurn) } })
    const blocksOf = message => Array.isArray(message.content) ? message.content : []
    const visibleBlocks = async item => {
        const identities = await piecesOf(item.turn)
        const step = item.event.data?.step
        const forStep = identities.filter(identity => identity.step === step)
        return blocksOf(item.message).filter((block, index) => {
            if (block?.type !== 'text') return true
            const identity = forStep.find(candidate => candidate.piece === index) ?? forStep.find(candidate => candidate.piece === null)
            return !identity || !['draft', 'sentinel', 'display'].includes(identity.role)
        })
    }
    const processEntry = (item, text, suffix = '') => ({ ...base(item.event, item.turn), id: `dsh:${sessionId}:${item.event.seq}${suffix}`, role: 'assistant', kind: '过程', text, ...(item.model === undefined ? {} : { model: item.model }), ...(suffix ? { tie: item.event.seq - 0.25 } : {}) })
    const takeHeldAsProcess = async entries => {
        if (!held) return
        const item = held
        const text = textOfBlocks(await visibleBlocks(item))
        if (text) entries.push(processEntry(item, text))
        held = undefined
    }
    const finalize = async entries => {
        if (!held) return
        const item = held
        const result = await replyOf(item.turn)
        const visible = await visibleBlocks(item)
        const disposition = result?.disposition
        let textBlocks = visible.filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
        const finalIsLast = !disposition || disposition === 'revised'
        // 在原始块里定位最后工具边界后的最终文字；没有最终文字或它已按身份排除时，不删前面的过程。
        const blocks = blocksOf(item.message)
        const finalBlock = blocks.slice(blocks.findLastIndex(block => block?.type === 'tool-call') + 1)
            .findLast(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
        if (['silent', 'wait', 'reply'].includes(result?.kind) && finalIsLast && finalBlock) textBlocks = textBlocks.filter(block => block !== finalBlock)
        const processText = textOfBlocks(textBlocks)
        if (processText) entries.push(processEntry(item, processText, ':p'))
        if (result?.kind === 'reply') entries.push({ ...base(item.event, item.turn), role: 'assistant', kind: '回复', text: result.text, ...(item.model === undefined ? {} : { model: item.model }) })
        else if (result?.kind === 'withheld') entries.push({ ...base(item.event, item.turn), role: 'assistant', kind: '回复', text: result.notice, ...(item.model === undefined ? {} : { model: item.model }) })
        held = undefined
    }
    return {
        async feed(event) {
            const entries = []
            const ops = []
            const data = event?.data ?? {}
            switch (event?.type) {
                case 'turn/start':
                    if (held) await takeHeldAsProcess(entries)
                    turn = data.turn ?? event.seq
                    break
                case 'user/message': {
                    if (data.source?.kind === 'mind-framework-hooks') break
                    if ((data.role ?? 'user') !== 'user' || BUILTIN_SOURCES[data.source?.kind]?.intent === 'context') break
                    const text = textOfBlocks(withoutAnnotation(data))
                    if (text) {
                        const entry = base(event)
                        entries.push({
                            ...entry, at: eventTimeOf(event), ...meaningOf(data.source), text,
                            turn: turnWithProvenance(entry.turn, data.source),
                        })
                    }
                    break
                }
                case 'assistant/message': {
                    const message = data.message ?? {}
                    const currentTurn = data.turn ?? turn
                    if (held) await takeHeldAsProcess(entries)
                    // 读到时身份可能尚未落盘；这里只验证读取路径，不缓存身份，释放时再读当前状态。
                    await piecesOf(currentTurn)
                    const source = message.source ?? {}
                    const model = source.provider === undefined ? undefined : `${source.provider}/${source.model ?? '?'}`
                    const item = { event, turn: currentTurn, message, model }
                    ;(message.content ?? []).forEach((block, index) => {
                        if (block?.type === 'tool-call') ops.push({ id: `dsh:${sessionId}:${event.seq}:${block.id ?? index}`, at: event.time, tie: event.seq, ...describeOp(block.name, block.arguments) })
                    })
                    held = item
                    break
                }
                case 'turn/end':
                    if (held && (data.turn === undefined || held.turn === data.turn)) await finalize(entries)
                    if (data.turn !== undefined) turn = data.turn
                    break
                case 'session/end-seed':
                    if (held) await takeHeldAsProcess(entries)
                    if (data.inherited !== true) entries.push({ ...base(event), role: 'system', kind: '进程重开', text: 'DSH 重新载入了这个会话（Host 重启或会话重开），之后的对话由新进程接续' })
                    break
                case 'model/selection': {
                    const now = `${data.provider ?? '?'}/${data.model ?? '?'}`
                    if (selected !== undefined && selected !== now) entries.push({ ...base(event), role: 'system', kind: '换模型', text: `模型换成 ${now}（之前是 ${selected}）`, model: now })
                    selected = now
                    break
                }
                case 'compaction/summary': entries.push({ ...base(event), role: 'system', kind: '压缩', text: 'DSH 压缩了这个会话的上下文' }); break
            }
            return { entries, ops }
        },
        heldSeq() { return held?.event.seq ?? null },
    }
}

/** 最近的会话标题。 */
export function titleOf(events) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event.type === 'session/title' && typeof event.data?.title === 'string') return event.data.title
    }
    return undefined
}

/** 按键排好序的 JSON：同样的内容不管键的先后，序列化出来都一样。 */
const stableValue = value => {
    if (Array.isArray(value)) return value.map(stableValue)
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]))
    return value
}

/**
 * 一个事件内容的摘要：类型、时刻、数据按键排序序列化后的 sha256。收录水位记它，以后核“库里的坐标还是不是这份日志的”：
 * 上游迁移会插事件、重新编号，同一个事件号对上的不一定是同一个事件。只取这三样，不取信封上别的字段，
 * 活会话里的事件和从磁盘读回来的同一个事件算出来一样。
 */
export function eventDigest(event) {
    return createHash('sha256').update(JSON.stringify(stableValue({ type: event.type, time: event.time, data: event.data }))).digest('hex')
}

/**
 * 收到一条事件时怎么办：`skip`（整份读时已经读到了，或者是子代理会话）、`feed`（正好接上一条）、
 * `reread`（第一次见到这个会话，或者 seq 接不上：`session/event` 不确认不重发，漏了就整份补读）。
 * @param state - 这个会话的 `{ lastSeq }`；没见过为 `undefined`，子代理会话为 `null`。
 */
export function nextStep(state, seq) {
    if (state === null) return 'skip'
    if (state === undefined) return 'reread'
    if (seq <= state.lastSeq) return 'skip'
    return seq === state.lastSeq + 1 ? 'feed' : 'reread'
}
