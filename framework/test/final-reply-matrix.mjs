/** T27：development_fake 仅在模型、外部执行进程、渠道平台边界；五个读者均走生产路径。 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import * as Credentials from '@deepseek-ai/dsh-credentials-local'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import * as Experience from '../experience/index.js'
import { openArchive } from '../experience/archive.js'
import { recentTurnsText, RECENT_LEAD } from '../context/recent.js'
import { extractSessionTurns, extractReplyBatches } from '../../message-channels/replies.js'
import { createChannelRuntime, channelTableSchemas } from '../../message-channels/runtime.js'
import { createMainTextIngress } from '../../message-channels/channel-ingress.js'
import { roundOutcome, roundResult, noticeText, progressText } from '../../project-tasks/tasks.js'
import { makeHarness, withTimeout, waitFor } from './harness.mjs'

export const bounded = (promise, label, ms = 12_000) => withTimeout(promise, label, ms)
export const until = (predicate, label) => bounded(waitFor(predicate, label, 200), label)
export const PREFIX = '（development_fake：自动检查未通过）'
export const NOTICE = '（development_fake：回复被扣留）'
const A = '模型原稿甲：尚未核验的结论。'
const B = '模型重写乙：已核验的完整报告。'
const P = '过程甲：这里也有结论。'
const Q = '过程乙：这里还有发现。'
const FINAL = '完整报告第三块。\n\n这一自然段也属于同一个文字块。'
// 原生并不跳过任何场景，只对显示能力按设计 §8 采用以下明确例外。
export const EXECUTOR_NOTES = Object.freeze({
    native: '原生没有 finalDisplay，桌面保留模型原文；手机、经历、交接与任务仍断言核心定稿。',
    'agent-sdk': '只对 max-tokens 采用场景表 exceptions；其余场景包含 display 原文身份核对。',
    cli: '只对 max-tokens 采用场景表 exceptions；真实进程起不来直接失败并停止，不改测法。',
})
const unsupportedTruncation = Object.freeze({
    'agent-sdk': '生产适配器成功流固定 finish/stop，SDK 错误结果抛 LlmError；没有 max-tokens 输出合同，不能伪造 DSH 结束事件。',
    cli: '生产适配器共用流固定 finish/stop，agy 非成功结果走错误；没有 max-tokens 输出合同，不能伪造 DSH 结束事件。',
})

// 显式期望，不以 core.replyOf 的实际结果反推其他读者的答案。
const expected = (reply, { process = [], end = 'completed', blocks = [], displays = [] } = {}) => ({
    core: reply,
    channel: { kind: reply.kind, text: reply.kind === 'reply' ? reply.text : reply.kind === 'withheld' ? reply.notice : '', send: ['reply', 'withheld'].includes(reply.kind), delivery: reply.kind === 'reply' ? `${reply.text}${reply.truncated ? '\n\n（回复到了长度上限，后面被截断了。）' : ''}` : reply.kind === 'withheld' ? reply.notice : '' },
    experience: { replies: reply.kind === 'reply' ? [reply.text] : reply.kind === 'withheld' ? [reply.notice] : [], process },
    handoff: reply.kind === 'reply' ? reply.text : reply.kind === 'withheld' ? reply.notice : '',
    task: { end, kind: reply.kind, text: reply.kind === 'reply' ? reply.text : reply.kind === 'withheld' ? reply.notice : '', result: end !== 'completed' ? 'failed' : reply.kind === 'reply' ? 'done' : 'no-report' },
    blocks, displays,
})
export const MATRIX = [
    { id: 'pass', title: '允许照发', attempts: [[A], ['[照发]']], check: { sentinel: true }, expect: expected({ kind: 'reply', text: A, disposition: 'pass' }, { blocks: [A, '[照发]'], displays: [A] }) },
    { id: 'rewrite', title: '禁止照发后重写', attempts: [[A], [B]], check: { sentinel: false }, expect: expected({ kind: 'reply', text: B, disposition: 'revised' }, { blocks: [A, B] }) },
    ...['mark', 'withhold', 'draft'].map(policy => ({ id: `unresolved-${policy}`, title: `禁止照发重拦至上限：${policy}`, policy, attempts: [[A], ['[照发]'], ['[照发]']], check: { sentinel: false }, expect: expected(policy === 'withhold' ? { kind: 'withheld', notice: NOTICE, disposition: 'unresolved' } : { kind: 'reply', text: policy === 'mark' ? `${PREFIX}\n${A}` : A, disposition: 'unresolved' }, { blocks: [A, '[照发]', '[照发]'], displays: [policy === 'withhold' ? NOTICE : policy === 'mark' ? `${PREFIX}\n${A}` : A] }) })),
    { id: 'last-block', title: '三块取末块，块内自然段不切', attempts: [[P, Q, FINAL]], expect: expected({ kind: 'reply', text: FINAL }, { process: [`${P}\n${Q}`], blocks: [P, Q, FINAL] }) },
    { id: 'see-above', title: '末块见上不回拼', attempts: [[P, Q, '见上']], expect: expected({ kind: 'reply', text: '见上' }, { process: [`${P}\n${Q}`], blocks: [P, Q, '见上'] }) },
    ...[['wait', '[等待]'], ['silent', '[不发]']].flatMap(([kind, marker]) => [
        { id: kind, title: `只写 ${marker}`, attempts: [[marker]], expect: expected({ kind }, { blocks: [marker] }) },
        { id: `${kind}-process`, title: `过程块后写 ${marker}`, attempts: [[P, marker]], expect: expected({ kind }, { process: [P], blocks: [P, marker] }) },
    ]),
    { id: 'max-tokens', title: '截断仍有正文，任务不算完成', attempts: [['被截断的部分报告']], finish: 'max-tokens', exceptions: unsupportedTruncation, expect: expected({ kind: 'reply', text: '被截断的部分报告', truncated: true }, { end: 'max-tokens', blocks: ['被截断的部分报告'] }) },
    { id: 'abort', title: '流出原文后用户中止，无回复无显示', attempts: [['中止前的模型原文']], abort: true, expect: expected({ kind: 'unavailable', cause: 'aborted' }, { end: 'aborted', process: ['中止前的模型原文'], blocks: ['中止前的模型原文'] }) },
]

export async function fixture(t, scene) {
    const cleanup = []
    t.after(async () => {
        const errors = []
        for (const [label, dispose] of cleanup.reverse()) {
            try { await bounded(Promise.resolve().then(dispose), `清理：${label}`) } catch (error) { errors.push(error) }
        }
        if (errors.length) throw new AggregateError(errors, 'T27 倒序清理失败')
    })
    const h = await bounded(makeHarness({ after: dispose => cleanup.push(['Host 与临时目录', dispose]) }, { controller: true, coreConfig: { hooks: { unresolvedReply: scene.policy ?? 'mark', unresolvedPrefix: PREFIX, withheldNotice: NOTICE } } }), '建立真实核心和 AgentLoop')
    h.defer = (label, dispose) => cleanup.push([label, dispose])
    const reports = []
    h.defer('报告监听', h.ctx.core.onReport(row => reports.push(row)))
    const agent = await bounded(h.createSession('matrix'), '建立矩阵会话')
    await bounded(h.ctx.core.sessions.setHub('matrix', { by: { kind: 'program', plugin: 'development_fake-t27' } }), '指定真实中枢')
    const credentials = await bounded(h.ctx.plugin(Credentials.default ?? Credentials, { path: join(h.root, 'development_fake-credentials.yaml'), watch: false }), '装真实凭据存储')
    h.defer('凭据存储', () => credentials.dispose())
    const exp = await bounded(h.ctx.plugin(Experience, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 }), '装真实经历库插件')
    h.defer('经历库', () => exp.dispose())
    const spec = defineDomain({ name: 'development_fake_t27_channels', version: 1, layout: 'per-record', tables: Object.fromEntries(Object.entries(channelTableSchemas).map(([name, valueSchema]) => [name, { valueSchema }])) })
    const domain = await bounded(h.ctx.storageDomain.open(spec), '打开真实渠道存储域')
    h.defer('渠道域', () => domain.close())
    const sends = []
    const primary = 'development-fake'
    const secondary = 'development-fake-alt'
    const listeners = new Map()
    const platforms = Object.fromEntries((scene.extraPlatform ? [primary, secondary] : [primary]).map(platform => [platform, {
        sends: ['text', 'file', 'image'], canDeliverNow: ({ live }) => live,
        async pair() { return [{ platform, accountId: 'development-fake-account', senderId: 'owner', credential: { token: 'fake' } }] },
        listen(options) {
            listeners.set(platform, options)
            options.onReady()
            return new Promise(resolve => {
                if (options.signal.aborted) resolve()
                else options.signal.addEventListener('abort', resolve, { once: true })
            })
        },
        async send(request) { sends.push({ ...request, testPlatform: platform }); return { kind: 'platform-accepted', platformMessageId: `development_fake-${sends.length}` } },
    }]))
    const createIngress = (ctx, binding) => {
        const ingress = createMainTextIngress(ctx, binding)
        if (scene.queueMessageId === undefined) return ingress
        // 模拟调用者显式选择排队；照常经真实入口生成请求号与渠道收件记录。
        return { close: () => ingress.close(), admit: message => ingress.admit(message.messageId === scene.queueMessageId ? { ...message, steer: false } : message) }
    }
    const runtime = await bounded(createChannelRuntime(h.ctx, { domain, platforms, createIngress, mainTurnReplies: true, waitTimeoutMs: 3600_000, report: (kind, detail) => h.ctx.core.report(kind, detail) }), '建立真实渠道运行态')
    h.defer('渠道运行态', () => runtime.close())
    // 这里直接组装 runtime，没有装渠道插件入口；接上入口负责的真实会话忙闲事件。
    h.defer('真实轮次的渠道忙闲', h.ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/start') runtime.markSessionBusy(String(session.id), true)
        if (event.type === 'turn/end') runtime.markSessionBusy(String(session.id), false)
    }, { global: true }))
    for (const platform of Object.keys(platforms)) {
        await bounded(runtime.beginPair(platform), '真实渠道配对')
        try { await until(() => listeners.has(platform), '假平台接上真实监听') } catch (error) { error.message += `\n渠道诊断：${JSON.stringify({ status: runtime.status(), reports, warnings: h.warnings })}`; throw error }
    }
    const receive = async (id, text, platform = primary) => bounded(listeners.get(platform).onMessage({ kind: 'private', platform, accountId: 'development-fake-account', senderId: 'owner', conversationId: 'owner', messageId: id, text }, { messageId: id }), `渠道输入 ${id}`)
    // 真实准入产生锚点；不伪造 nativeMessageId/nativeSeq/incoming 记录。
    await receive('warmup', 'development_fake：建立渠道锚点')
    await bounded(runtime.wake(), '锚点准入')
    await until(async () => (await bounded(h.turnEnds('matrix'), '读取暖场轮')).length === 1, '暖场轮结束')
    await bounded(agent.whenIdle(), '暖场空闲')
    await bounded(runtime.wake(), '暖场渠道对账')
    // 等真实后台发送完成，之后只对受测轮取增量。
    await until(() => sends.length === 1, '暖场发送完成')
    const beforeSends = sends.length
    let judged = 0
    const audits = []
    h.defer('矩阵核对钩子', h.ctx.core.hooks.on('turnEnd', () => {
        judged += 1
        return scene.check ? { reason: 'development_fake：请核对并完整重写', sentinel: scene.check.sentinel } : {}
    }, { id: 'development-fake-matrix-check' }))
    h.defer('矩阵审核钩子', h.ctx.core.hooks.on('turnSettled', payload => { audits.push(payload.record) }, { id: 'development-fake-matrix-check' }))
    return { h, agent, runtime, domain, sends, beforeSends, receive, reports, audits, judged: () => judged }
}

export async function runScene(f, scene, mode, enqueue) {
    await bounded(enqueue(), '准备受测模型输出')
    const text = `development_fake：${scene.id} / ${mode}`
    if (mode === 'channel') {
        await bounded(f.receive('matrix-input', text), '受测渠道输入')
        await bounded(f.runtime.wake(), '受测输入准入')
    } else {
        const { createUserMessage } = await bounded(import('./harness.mjs'), '读取真实消息构造器')
        f.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: `development_fake-${scene.id}`, speaker: { kind: 'user' }, principal: { kind: 'owner' } } }))
    }
    if (scene.abort) {
        await until(async () => (await bounded(Promise.resolve(f.abortReady?.()), '读取模型流出证据')) === true, '中止前模型原文已交给流外壳')
        f.agent.cancel({ kind: 'user' }, { keepInbox: true })
    }
    await until(async () => (await bounded(f.h.turnEnds('matrix'), '读取受测轮末')).length === 2, '受测轮结束')
    await bounded(f.agent.whenIdle(), '受测 Agent 空闲')
    return withTimeout(checkReaders(f, scene, mode, text), '五读者逐项核对', 40_000)
}

export async function checkReaders(f, scene, mode, inputText) {
    const { h } = f
    const all = await bounded(h.events('matrix'), '读取真实会话事件')
    const start = all.find(event => event.type === 'turn/start' && event.data.turn === 2)
    assert.ok(start, '受测轮由真实 AgentLoop 开出')
    const events = all.filter(event => event.seq >= start.seq)
    const end = events.find(event => event.type === 'turn/end')
    const turn = end.data.turn
    const exp = scene.expect
    assert.equal(end.data.reason.kind, exp.task.end, `执行方/结束原因：${JSON.stringify(end.data.reason)}`)
    const reply = await bounded(h.ctx.core.replyOf('matrix', turn, all), '核心 replyOf')
    assert.deepEqual(reply, exp.core, '核心/设计期望')
    const pieces = await bounded(h.ctx.core.replyPiecesOf('matrix', turn), '核心段身份')
    const output = events.filter(event => event.type === 'assistant/message').flatMap(event => event.data.message.content.flatMap((block, piece) => block.type !== 'text' ? [] : [{ text: block.text, role: pieces.find(item => item.step === event.data.step && (item.piece === piece || item.piece === null))?.role }]))
    assert.deepEqual(output.filter(item => item.role !== 'display').map(item => item.text), exp.blocks, '非 display 输出逐块等于模型原文')
    assert.deepEqual(output.filter(item => item.role === 'display').map(item => item.text), f.executor === 'native' ? [] : exp.displays, 'display 只来自核心定稿；原生无此能力')
    const surface = (await bounded(h.ctx.sessionQuery.readSurface('matrix'), '读取真实 surface')).events
    const rows = [...f.domain.table('incoming').entries()].map(([, row]) => row)
    const replyTable = new Map()
    for (const event of all.filter(event => event.type === 'turn/end')) replyTable.set(event.data.turn, await bounded(h.ctx.core.replyOf('matrix', event.data.turn, all), `预读渠道回复 ${event.data.turn}`))
    const lookup = candidate => { assert.ok(replyTable.has(candidate)); return replyTable.get(candidate) }
    const noChannel = extractSessionTurns(all, surface, rows, { resolve: h.ctx.core.provenance.resolve, replyOf: lookup }).filter(item => item.turn === turn)
    const channel = extractReplyBatches(all, surface, rows, { replyOf: lookup, original: message => h.ctx.core.provenance.original(message) }).filter(item => item.turn === turn)
    const eligible = ['completed', 'max-tokens'].includes(exp.task.end)
    const chosen = mode === 'desktop' ? noChannel : channel
    assert.equal((mode === 'desktop' ? channel : noChannel).length, 0, '两条提取路径不会重复发送')
    assert.equal(chosen.length, eligible ? 1 : 0, '渠道提取/结束资格')
    if (eligible) {
        assert.equal(chosen[0].replyKind, exp.channel.kind, '渠道提取/类别')
        assert.equal(chosen[0].text, reply.kind === 'reply' ? exp.channel.text : '', '渠道提取/正文不回退草稿')
        if (reply.kind === 'withheld') assert.equal(chosen[0].notice, NOTICE)
    }
    await bounded(f.runtime.wake(), '生产 planTurn 与渠道投递')
    await until(() => {
        const outgoing = [...f.domain.table('outgoing').entries()].map(([, row]) => row).filter(row => row.turn === turn)
        if (exp.channel.send) return outgoing.some(row => row.state === 'sent' && row.kind !== 'wait')
        if (mode === 'channel' && reply.kind === 'wait') return outgoing.some(row => row.kind === 'wait' && row.waitState === 'waiting')
        if (!eligible) return true
        if (mode === 'channel') return true
        return [...f.domain.table('main_turns').entries()].some(([, row]) => row.turn === turn && row.state === 'skipped')
    }, '渠道生产判断落盘')
    assert.deepEqual(f.sends.slice(f.beforeSends).map(row => row.text), exp.channel.send ? [exp.channel.delivery] : [], '渠道真实发送端/正文（截断按原渠道合同附提示）')
    const waits = [...f.domain.table('outgoing').entries()].map(([, row]) => row).filter(row => row.turn === turn && row.kind === 'wait')
    assert.equal(waits.length, mode === 'channel' && reply.kind === 'wait' ? 1 : 0, '仅 wait 登记等待超时')

    // 断言实时插件收进库的数据，不另喂解析器；先经公开 read 口，再补核数据库坐标。
    let collected
    await until(async () => {
        const read = await bounded(h.ctx.experience.read({ sessionId: 'matrix', at: '2000-01-01', limit: 100 }, { kind: 'external', name: 'development_fake-t27' }), '经历库生产读取')
        const entries = read.entries.filter(row => row.ref.startsWith('dsh:matrix:') && Number(row.ref.split(':')[2]) >= start.seq)
        collected = entries
        return entries.some(row => row.text === inputText) && entries.filter(row => row.kind === '回复').length === exp.experience.replies.length && entries.filter(row => row.kind === '过程').length === exp.experience.process.length
    }, '真实经历收录完成')
    assert.deepEqual(collected.filter(row => row.kind === '回复').map(row => row.text), exp.experience.replies, '经历库公开读取/回复正文')
    assert.deepEqual(collected.filter(row => row.kind === '过程').map(row => row.text), exp.experience.process, '经历库公开读取/过程正文')
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    try {
        const entries = archive.db.prepare('SELECT kind, text, tie, id FROM entries WHERE session_id = ? AND origin = ? AND tie >= ? ORDER BY at, tie, id').all('matrix', 'dsh-events', start.seq)
        assert.deepEqual(entries.filter(row => row.kind === '回复').map(row => row.text), exp.experience.replies, '经历库/回复')
        assert.deepEqual(entries.filter(row => row.kind === '过程').map(row => row.text), exp.experience.process, '经历库/过程，草稿标记显示一律排除')
        const last = events.findLast(event => event.type === 'assistant/message')
        if (exp.experience.replies.length) assert.equal(entries.find(row => row.kind === '回复').id, `dsh:matrix:${last.seq}`, '回复用末模型消息锚点')
        if (exp.experience.process.length && !scene.abort) assert.equal(entries.find(row => row.kind === '过程').tie, last.seq - 0.25, '同一事件过程排在回复之前')
    } finally { archive.close() }
    const recent = recentTurnsText(events, { resolve: h.ctx.core.provenance.resolve, turns: 5, chars: 20_000, replyOf: lookup })
    assert.equal(recent, `${RECENT_LEAD}\n\n用户：${inputText}${exp.handoff ? `\n\n你：${exp.handoff}` : ''}`, '交接/最近原话')
    const request = events.find(event => event.type === 'user/message')
    const report = await bounded(roundOutcome(all, request.data.id, candidate => h.ctx.core.replyOf('matrix', candidate, all)), '任务生产 roundOutcome')
    assert.equal(report.outcome, exp.task.end, '任务/结束原因')
    assert.equal(report.replyKind, exp.task.kind, '任务/回复类别')
    assert.equal(report.text, exp.task.text, '任务/报告正文')
    assert.equal(roundResult(report.outcome, report.replyKind), exp.task.result, '任务/统一完成判断')
    const task = { title: '矩阵', taskId: 'development_fake-t27', workspaceTitle: '回归' }
    const round = { round: 1, report }
    const notice = noticeText(task, round, { reportChars: 20_000 })
    const progress = progressText(task, round, exp.task.result)
    if (exp.task.result === 'done') assert.match(progress, /做完了/)
    else if (exp.task.result === 'no-report') { assert.match(notice, /跑完了，但没有交出报告/); assert.match(progress, /没交出报告/) }
    else { assert.match(notice, /本轮没有正常结束/); assert.match(progress, /没有正常结束/) }
    if (scene.check) {
        await until(() => f.audits.length === 1, '真实审核结算')
        assert.equal(f.audits[0].disposition, exp.core.disposition)
        const unresolved = f.reports.filter(row => row.kind === 'core/reply-unresolved')
        assert.equal(unresolved.length, scene.id.startsWith('unresolved-') ? 1 : 0)
        assert.equal(f.judged(), 1, '重拦由核心内部规则处理，不重调已经命中的钩子')
    }
}

/** 原生按同一张 attempts 表流出块，真实 native-hooks 决定是否再请求。 */
export function enqueueNative(f, scene) {
    let abortReady = false
    f.abortReady = () => abortReady
    for (const [attempt, texts] of scene.attempts.entries()) f.h.adapter.scripts.push(async function* ({ signal }) {
        for (const [index, text] of texts.entries()) {
            yield { type: 'block-start', index, blockType: 'text' }
            yield { type: 'text-delta', index, text }
            yield { type: 'block-end', index, block: { type: 'text', text } }
        }
        if (scene.abort) {
            abortReady = true
            await bounded(new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }) }), '假模型等待用户中止')
            return
        }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason: { kind: attempt === scene.attempts.length - 1 ? scene.finish ?? 'stop' : 'stop' } }
    })
}

/** 一个执行方一份入口；遇到生产问题停止后续场景，不把失败放宽为兼容。 */
export async function suite(t, executor, setup) {
    if (EXECUTOR_NOTES[executor]) t.diagnostic(EXECUTOR_NOTES[executor])
    let stopped = false
    for (const scene of MATRIX) {
        for (const mode of ['desktop', 'channel']) {
            const exception = scene.exceptions?.[executor]
            await withTimeout(t.test(`${executor}/${scene.id}/${mode}：${scene.title}`, { timeout: 60_000, skip: exception ?? (stopped ? '前一场景失败，按任务停止线交回' : false) }, async child => {
                try {
                    const f = await withTimeout(fixture(child, scene), '装配场景', 45_000)
                    f.executor = executor
                    const enqueue = await bounded(setup(f, scene), '装配真实执行方')
                    await withTimeout(runScene(f, scene, mode, enqueue), `${executor}/${scene.id}/${mode}`, 45_000)
                } catch (error) {
                    stopped = true
                    error.message = `${executor}/${scene.id}/${mode}：${error.message}`
                    throw error
                }
            }), `用例 ${executor}/${scene.id}/${mode}`, 65_000)
        }
    }
}
