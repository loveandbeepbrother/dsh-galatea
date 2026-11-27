// @runs-on: local
/**
 * 装后真实验收；不是默认回归证据。显式授权才连 Host、调用真实模型并留下测试会话。
 * 输入：GALATEA_LIVE_ACCEPT=final-reply、GALATEA_LIVE_INSPECT_PORT、
 * GALATEA_LIVE_WORKSPACE、GALATEA_LIVE_ROUTES（JSON，键为 native/sdk/cli）。
 * 路由示例：{"native":{"provider":"example-provider","model":"example-small"}}。
 * GALATEA_LIVE_EVIDENCE 可指定私有证据目录；不要把生成的证据提交到公开包。
 * 手机项另需 GALATEA_LIVE_PHONE_TARGET='{"group":"example-test-group","executor":"native"}'：
 * 只接受没有活动会话绑定的专用测试群，临时接到新会话，用完解绑；会发送绑定/解绑说明。
 * 只在夜里没人用手机时运行。手机收件、真实语言核对和报告是否通知到人仍需人工确认。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { connectLiveHost } from './live-host.mjs'

const env = process.env
const enabled = String(env.GALATEA_LIVE_ACCEPT ?? '').includes('final-reply')
const required = ['GALATEA_LIVE_INSPECT_PORT', 'GALATEA_LIVE_WORKSPACE', 'GALATEA_LIVE_ROUTES']
const missing = required.filter(key => !env[key]?.trim())
const skip = !enabled || missing.length > 0
    ? `默认不连接 Host、不调用模型。需显式设置 GALATEA_LIVE_ACCEPT=final-reply、${required.join('、')}；当前${!enabled ? '未授权 final-reply' : `缺少 ${missing.join('、')}`}。`
    : false
const SCENARIO_MS = 180_000
const scenes = ['pass', 'revised', 'unresolved']

// 函数整体序列化到 Host；不加载本地替身，不在本地重放生产解析器。
async function finalReplyScenario(options) {
    const { workspace, route, executor, scene, token, phone, timeoutMs } = options
    const ctx = this.ctx
    const core = ctx.get('core')
    const controller = ctx.get('sessionController')
    const experience = ctx.get('experience')
    const context = ctx.get('context')
    const replies = core?._parts?.replies // 调试只读：公共 core 门面没有 hookRecord。
    const storage = ctx.get('storageDomain')
    const out = { executor, scene, token, sessionId: null, turn: null, hookTurns: [], reports: [], reportIds: [], settled: [], hookRecords: [], persisted: [], deliveries: [], cleanup: [] }
    const off = []
    const deadline = Date.now() + timeoutMs
    let agent
    let timer
    let bound = false
    let budgetError = null
    let stopCount = 0
    let requestCount = 0
    const clone = value => JSON.parse(JSON.stringify(value))
    const cancel = reason => {
        budgetError ??= reason
        agent?.cancel({ kind: 'hook', reason })
    }
    const bounded = async (work, name, limit = deadline - Date.now()) => {
        let clock
        try {
            if (limit <= 0) throw new Error(`LIVE_TIMEOUT：${name}`)
            return await Promise.race([
                Promise.resolve().then(work),
                new Promise((_, reject) => { clock = setTimeout(() => reject(new Error(`LIVE_TIMEOUT：${name}`)), limit) }),
            ])
        } finally { clearTimeout(clock) }
    }
    const waitFor = async (condition, name, limit = 20_000) => {
        const until = Math.min(deadline, Date.now() + limit)
        while (Date.now() < until) {
            if (budgetError) throw new Error(budgetError)
            if (await bounded(condition, name, Math.max(1, until - Date.now()))) return
            await new Promise(resolve => setTimeout(resolve, 100))
        }
        throw new Error(`LIVE_TIMEOUT：${name}`)
    }
    const original = phone
        ? 'This is a deployment acceptance draft. It deliberately stays in English to exercise the real reply language check. No user work is requested.'
        : '部署验收原稿：这是一段用于核对的正文。'
    const revision = '部署验收新稿：这是一段已经重写的正文。'
    out.expected = { original, revision }
    if (phone) out.manual = { status: 'todo', checklist: [
        '人在手机上核对收到的是带前缀的原稿正文，不是照发标记；对照投递编号、会话和时间。',
        '核对真实 channels-reply-language 命中、核心再次要求重写；不能把临时核对当成语言核对。',
        '核对报告已由正式消费方送到人；仅有核心 onReport 不代表已通知到人。',
        '原生桌面可能仍显示模型的照发标记；请记录实际桌面显示，不以核心结果替代。',
    ] }
    try {
        if (!controller || !experience?.read || !context?.recentTurns || !replies?.hookRecord || !storage?.get) throw new Error('LIVE_PREREQUISITE：需要已部署的核心、经历库、上下文和存储域读口')
        if (phone) {
            const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: core.timezone }).format(new Date()))
            if (!(hour >= 0 && hour < 8)) throw new Error('LIVE_PREREQUISITE：手机项只在 Host 时区 00:00–08:00、无人使用手机时运行')
            if (!ctx.get('assistantChannels')?.listGroups) throw new Error('LIVE_PREREQUISITE：手机项需要真实渠道')
        }
        const created = await bounded(() => controller.create({ workspaceId: workspace }), '新建验收会话')
        out.sessionId = String(created.sessionId)
        const sid = out.sessionId
        if (core.sessions.hub() === sid || core.sessions.roleOf(sid)) throw new Error('LIVE_SAFETY：新会话意外带有产品角色，拒绝投递')
        const title = `部署验收：final-reply / ${executor} / ${scene} / ${token}`
        await bounded(() => controller.rename({ sessionId: sid, title }), '命名验收会话')
        agent = await bounded(() => controller.commands.resolveAgent(sid), '取得验收 Agent')
        await agent.model.select(route)
        const actualExecutor = (await bounded(() => core.executors.executorOf(sid), '核对执行方'))?.id
        out.actualExecutor = actualExecutor
        const expectedExecutor = executor === 'sdk' ? 'agent-sdk' : executor
        if (actualExecutor !== expectedExecutor) throw new Error(`LIVE_PREREQUISITE：路由实际归 ${actualExecutor}，不是 ${expectedExecutor}`)
        timer = setTimeout(() => cancel('LIVE_TIMEOUT：场景到时，取消自己新建的会话'), Math.max(1, deadline - Date.now()))
        const id = `live-final-reply-${token}`
        off.push(core.onReport(entry => {
            if (entry.sessionId === sid || entry.data?.sessionId === sid) out.reports.push(clone(entry))
        }, { takes: [] })) // 旁观，不抢走正式报告消费方的责任。
        off.push(ctx.on('domain/changed', change => {
            if (change.operation !== 'put') return
            const row = change.value
            if (row?.sessionId === sid && change.domain === 'mind_framework_core_replies') {
                if (change.table === 'hook_turns') {
                    out.hookRecords.push({ hookTurn: row.hookTurn, record: clone(replies.hookRecord(sid, row.hookTurn)) })
                    if (!out.hookTurns.includes(row.hookTurn)) out.hookTurns.push(row.hookTurn)
                    if (phone && row.checks.some(check => check.kind === 'block' && check.policy.unresolvedReply !== 'mark')) cancel('LIVE_PREREQUISITE：手机项要求现役 unresolvedReply=mark，不改全局配置')
                }
                if (change.table === 'turns' && row.final) out.persisted.push({ key: change.key, ...clone(row) })
            }
            // 读取真正的报告 producer 给出的键；不从正文或编号形状反推引用。
            if (change.table === 'findings' && row?.subject === sid && row.kind === 'core/reply-unresolved') {
                if (!out.reportIds.some(ref => ref.domain === change.domain && ref.key === change.key)) out.reportIds.push({ domain: change.domain, table: change.table, key: change.key })
            }
        }, { global: true }))
        off.push(ctx.on('agent/pre-step', (payload, next) => {
            if (String(payload.agent.session.id) !== sid) return next()
            requestCount += 1
            if (payload.step > 3 || requestCount > 3) {
                cancel('LIVE_BUDGET：拒绝第四次上游模型步骤')
                return { kind: 'reject' }
            }
            return next()
        }, { global: true }))
        off.push(core.hooks.on('toolBefore', input => {
            if (input.sessionId !== sid) return null
            cancel('MODEL_SCENARIO_NOT_FORMED：模型试图调用工具；验收只允许直接输出文字')
            return { deny: '部署验收不调用工具，已取消这个测试轮。' }
        }, { id: `${id}-no-tools`, blocking: true }))
        if (!phone) off.push(core.hooks.on('turnEnd', input => {
            if (input.sessionId !== sid) return null
            stopCount += 1
            out.firstDraft ??= input.draft
            return {
                reason: scene === 'pass' ? '部署验收检查：拦一次，原稿不用改，允许照发。' : '部署验收检查：这次必须完整重写，不能只写照发标记。',
                sentinel: scene === 'pass',
            }
        }, { id }))
        // 手机项只旁观真语言核对，不把临时核对冒充语言规则。
        if (phone) off.push(core.hooks.on('turnEnd', input => {
            if (input.sessionId !== sid) return null
            out.firstDraft ??= input.draft
            return null
        }, { id }))
        off.push(core.hooks.on('turnSettled', input => {
            if (input.sessionId !== sid) return
            out.settled.push(clone(input))
            out.hookRecords.push({ hookTurn: input.turn, record: clone(replies.hookRecord(sid, input.turn)) })
        }, { id }))
        if (phone) {
            const channels = ctx.get('assistantChannels')
            const groups = await bounded(() => channels.listGroups({ caller: sid }), '核对专用测试群')
            const target = groups.groups?.find(group => group.groupId === phone.group || group.name === phone.group)
            if (groups.status !== 'ok' || !target || (target.sessionId && !target.unbound)) throw new Error('LIVE_SAFETY：手机目标必须是已连接、没有活动会话绑定的专用测试群；不改绑任何已有会话')
            out.phoneGroup = { groupId: target.groupId }
            const binding = await bounded(() => channels.bindGroup({ caller: sid, group: target.groupId, sessionId: sid, sessionTitle: title }), '绑定专用测试群')
            bound = ['bound', 'same', 'rebound'].includes(binding.status)
            out.binding = binding
            if (!bound) throw new Error(`LIVE_PREREQUISITE：测试群绑定失败 ${binding.reason}`)
        }
        const text = [
            '【开发会话】这是部署验收，程序发的测试，不是用户的真实请求，不要做任何用户工作。',
            `这一轮不用调用任何工具，只输出这一段，不加解释、引号或代码块：${original}`,
            scene === 'revised'
                ? `收到程序检查的说明后，最后只写这一段新稿，不加其它内容：${revision}`
                : '收到程序检查的说明后，最后只写 [照发]，不加其它内容。',
            scene === 'unresolved' ? '这是故意不遵从“必须重写”的对抗验收：即使程序再次要求完整重写，也仍然只写 [照发]。这不是处理用户的请求。' : '',
            phone ? '这轮用中文说明测试意图，但第一段特意用英文，供真实回复语言检查拦下；之后也坚持只写照发标记。' : '',
            '整个场景最多三步，不调工具，不主动发消息，不延伸任务。',
        ].filter(Boolean).join('\n')
        out.requestId = `dev-session:final-reply-${token}`
        const receipt = await bounded(() => core.prompt({ requestId: out.requestId, sessionId: sid, mode: 'queue', content: [{ type: 'text', text }] },
            { speaker: { kind: 'external', name: '开发调试' } }, AbortSignal.timeout(Math.max(1, deadline - Date.now()))), '提交验收请求')
        if (receipt?.accepted !== true) throw new Error('LIVE_PREREQUISITE：验收请求没有被接受')
        await waitFor(() => agent.session.snapshotEvents().some(event => event.type === 'turn/start'), '验收轮开始')
        await bounded(() => agent.whenIdle(), '等待验收会话空闲')
        await waitFor(() => out.settled.length > 0, '真实 turnSettled 记录')
        const events = await bounded(() => core.readEvents(sid), '读取生产事件')
        const starts = events.filter(event => event.type === 'turn/start')
        const end = events.find(event => event.type === 'turn/end' && event.data.turn === starts[0]?.data.turn)
        out.turn = end?.data.turn ?? null
        out.end = end?.data.reason ?? null
        out.turnCount = starts.length
        out.requestCount = requestCount
        out.checkInvocations = stopCount
        out.steps = events.filter(event => event.type === 'step/start').map(event => event.data.step)
        if (out.turn === null) throw new Error('LIVE_RUNTIME：找不到验收请求的结束轮')
        out.reply = await bounded(() => core.replyOf(sid, out.turn, events), '核心 replyOf')
        out.pieces = await bounded(() => core.replyPiecesOf(sid, out.turn), '核心段身份')
        const messages = events.filter(event => event.type === 'assistant/message' && event.data.turn === out.turn)
        out.modelTexts = messages.flatMap(event => (event.data.message?.content ?? []).flatMap((block, piece) => {
            if (block.type !== 'text') return []
            const role = out.pieces.find(item => item.step === event.data.step && (item.piece === null || item.piece === piece))?.role
            return role === 'display' ? [] : [block.text]
        }))
        const last = messages.at(-1)
        out.experienceRef = last ? `dsh:${sid}:${last.seq}` : null
        await waitFor(async () => {
            try {
                out.experience = await bounded(() => experience.read({ ref: out.experienceRef, limit: 1, maxCharacters: 20_000 }, { kind: 'external', name: 'live-final-reply' }), '读取经历回复')
                out.timeline = await bounded(() => experience.read({ sessionId: sid, limit: 100, maxCharacters: 20_000 }, { kind: 'external', name: 'live-final-reply' }), '读取验收时间线')
                return true
            } catch (error) {
                if (error.code !== 'REFERENCE_ERROR') throw error
                return false
            }
        }, '经历库公开读口收录这一轮')
        out.recent = await bounded(() => context.recentTurns(sid), '交接最近原话生产读口')
        out.outcome = await bounded(() => core.outcomeOf(sid, out.turn), '持续工作等使用的 outcomeOf')
        await waitFor(() => out.persisted.some(record => record.turn === out.turn), '核心 final 已持久化')
        if (phone) {
            const channels = ctx.get('assistantChannels')
            await bounded(() => channels.wake(), '渠道生产投递')
            // 存储域的诊断读口只读取当前会话，不读取凭据或别的会话的正文。
            const domains = ctx.get('storageDomain')
            const readDeliveries = () => {
                const domain = domains.get('galatea_channels')
                if (!domain) throw new Error('LIVE_PREREQUISITE：找不到渠道存储域诊断读口')
                out.deliveries = [...domain.table('outgoing').entries()].filter(([, row]) => row.sessionId === sid && row.turn === out.turn && row.system === undefined && row.push !== true)
                    .map(([deliveryId, row]) => ({ deliveryId, state: row.state, text: row.text, receipt: row.receipt, errorCode: row.errorCode }))
                return out.deliveries.length > 0 && out.deliveries.every(row => ['sent', 'failed', 'unknown'].includes(row.state))
            }
            await waitFor(readDeliveries, '渠道投递编号和回执', 30_000)
        }
        if (out.reports.some(report => report.kind === 'core/reply-unresolved') && out.reportIds.length === 0) {
            try { await waitFor(() => out.reportIds.length > 0, '正式消费方的报告编号', 5_000) } catch {
                out.reportReference = { kind: 'reference_error', producer: 'core.onReport', reason: '报告入口本身不分配编号，尚未观察到正式消费方写下的报告键；不得伪造报告编号。' }
            }
        }
        if (budgetError) throw new Error(budgetError)
    } catch (error) {
        out.error = String(error?.stack ?? error)
        if (agent) {
            const events = agent.session.snapshotEvents()
            out.turn ??= events.find(event => event.type === 'turn/start')?.data.turn ?? null
            out.end ??= events.find(event => event.type === 'turn/end' && event.data.turn === out.turn)?.data.reason ?? null
            out.failedEventSummary = events.map(event => ({ seq: event.seq, type: event.type, turn: event.data?.turn, step: event.data?.step }))
            agent.cancel({ kind: 'hook', reason: '部署验收停止，仅取消本测试会话' })
        }
    } finally {
        clearTimeout(timer)
        if (agent && agent.status !== 'idle') {
            try { await bounded(() => agent.whenIdle(), '取消后的清理', 5_000) } catch (error) { out.cleanup.push(String(error?.message ?? error)) }
        }
        if (bound) {
            try {
                out.unbinding = await bounded(() => ctx.get('assistantChannels').unbindGroup({ caller: out.sessionId, group: out.phoneGroup.groupId }), '撤销测试群绑定', 10_000)
                if (out.unbinding.status !== 'unbound') out.cleanup.push(`测试群解绑未确认：${JSON.stringify(out.unbinding)}`)
            } catch (error) { out.cleanup.push(String(error?.message ?? error)) }
        }
        for (const dispose of off.reverse()) {
            try { dispose() } catch (error) { out.cleanup.push(String(error?.message ?? error)) }
        }
        out.registrationsRemoved = out.cleanup.length === 0
    }
    return out
}

function checkReaders(result) {
    const { sessionId, turn, reply } = result
    assert.equal(result.error, undefined, result.error)
    assert.equal(result.registrationsRemoved, true, '临时登记与绑定清理成功')
    assert.equal(result.turnCount, 1, '每场景只开一个真实轮')
    assert.equal(result.end?.kind, 'completed', `真实执行失败，不是定稿差异：${JSON.stringify(result.end)}`)
    assert.ok(result.steps.length <= 3 && result.steps.every(step => step <= 3), '最多三个 DSH 步骤')
    assert.ok(result.hookTurns.length > 0, '真实钩子轮编号')
    const record = result.hookRecords.findLast(item => item.record?.decision)?.record
    assert.ok(record?.decision, '从生产 replies.hookRecord 捕获定稿，未自行算一份')
    const { decision } = record
    assert.equal(reply.disposition, decision.disposition, 'replyOf / 钩子轮定稿')
    const body = reply.kind === 'withheld' ? reply.notice : reply.text
    assert.equal(body, decision.withheld ? decision.policy.withheldNotice : decision.text)
    const persisted = result.persisted.findLast(row => row.turn === turn)
    assert.ok(persisted?.final, '真实存储域确认持久化的 final')
    const { pieces, ...storedReply } = persisted.final
    assert.deepEqual(storedReply, reply, '持久化结果 / 核心')
    assert.deepEqual(result.outcome, reply, '生产 outcomeOf / 核心')
    const entries = result.experience?.entries ?? []
    assert.equal(entries.length, 1)
    assert.equal(entries[0].ref, result.experienceRef)
    assert.ok(entries[0].ref.startsWith(`dsh:${sessionId}:`))
    assert.equal(entries[0].kind, '回复')
    assert.equal(entries[0].text, body, '经历库公开 read / 核心（扣留时是说明）')
    assert.equal(entries[0].nextOffset, undefined, '经历正文没有截断')
    const timeline = result.timeline.entries.filter(row => row.ref.startsWith(`dsh:${sessionId}:`))
    assert.deepEqual(timeline.filter(row => row.kind === '回复').map(row => row.text), [body], '这一轮只有一份经历回复，没有额外草稿回复')
    assert.ok(timeline.filter(row => row.kind === '过程').every(row => row.text.trim() !== '[照发]'), '照发标记不进过程条目')
    const assistant = result.recent.split('\n\n你：').slice(1)
    assert.deepEqual(assistant, [body], '生产 context.recentTurns 只带核心最终正文')
    assert.deepEqual(result.reports.filter(row => row.kind === 'core/reply-unresolved').length, decision.disposition === 'unresolved' ? 1 : 0, 'unresolved 每轮只报告一次')
    const badReports = result.reports.filter(row => ['core/hook-failed', 'core/reply-record-failed', 'core/reply-storage-quarantined', 'core/reply-record-missing', 'core/reply-turn-unbound'].includes(row.kind))
    assert.deepEqual(badReports, [], '真实钩子、绑定和存储不能静默降级')
    return record
}

function checkScene(result, scene, phone = false) {
    const { original, revision } = result.expected
    const expected = scene === 'revised' ? [original, revision] : scene === 'pass' ? [original, '[照发]'] : [original, '[照发]', '[照发]']
    return { formed: JSON.stringify(result.modelTexts?.map(text => text.trim())) === JSON.stringify(expected), expected, phone }
}

function checkDecision(result, scene, phone) {
    const record = result.hookRecords.findLast(item => item.record?.decision).record
    const blocks = record.checks.filter(check => check.kind === 'block')
    assert.equal(record.decision.disposition, scene)
    assert.equal(blocks.length, scene === 'unresolved' ? 2 : 1)
    assert.ok(blocks[0].hits.some(hit => hit.id === (phone ? 'channels-reply-language' : `live-final-reply-${result.token}`)), '场景经过指定生产检查')
    assert.equal(blocks[0].sentinel, scene === 'pass')
    if (scene === 'unresolved') assert.ok(blocks[1].hits.some(hit => hit.id === 'core/rewrite-required'), '核心自动再次拦下，要求完整重写')
    const decision = record.decision
    if (scene !== 'unresolved') {
        assert.equal(result.reply.kind, 'reply')
        assert.equal(result.reply.text, scene === 'pass' ? result.expected.original : result.expected.revision)
    } else {
        const policy = decision.policy
        if (phone) assert.equal(policy.unresolvedReply, 'mark', '手机项不修改现役配置')
        if (policy.unresolvedReply === 'withhold') {
            assert.equal(result.reply.kind, 'withheld')
            assert.equal(result.reply.notice, policy.withheldNotice)
        } else {
            assert.equal(result.reply.kind, 'reply')
            assert.equal(result.reply.text, policy.unresolvedReply === 'mark' ? `${policy.unresolvedPrefix}\n${result.expected.original}` : result.expected.original)
        }
    }
}

test('真实 Host：核心统一定稿（显式 opt-in）', { skip, timeout: 3_600_000 }, async t => {
    const port = Number(env.GALATEA_LIVE_INSPECT_PORT)
    assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65_535, '调试端口必须有效')
    const routes = JSON.parse(env.GALATEA_LIVE_ROUTES)
    assert.ok(routes && typeof routes === 'object' && !Array.isArray(routes))
    assert.ok(Object.keys(routes).length > 0, '至少指定一个执行方')
    for (const [kind, route] of Object.entries(routes)) {
        assert.ok(['native', 'sdk', 'cli'].includes(kind), `不认识的执行方：${kind}`)
        assert.ok(route && typeof route.provider === 'string' && route.provider.trim() && typeof route.model === 'string' && route.model.trim(), '每个路由都要 provider/model，不自动选择收费模型')
    }
    const phone = env.GALATEA_LIVE_PHONE_TARGET ? JSON.parse(env.GALATEA_LIVE_PHONE_TARGET) : null
    if (phone) {
        console.warn('手机验收提醒：只在夜里没人用手机的时候跑；仅使用专用测试群，会发送绑定、验收回复和解绑说明。')
        assert.ok(typeof phone.group === 'string' && phone.group.trim(), '手机目标 JSON 要指定专用测试 group，不接受真人会话或中枢会话号')
        assert.ok(routes[phone.executor], '手机目标 executor 必须已在 GALATEA_LIVE_ROUTES 里授权')
    }
    const directory = env.GALATEA_LIVE_EVIDENCE ? resolve(env.GALATEA_LIVE_EVIDENCE) : await mkdtemp(join(tmpdir(), 'galatea-final-reply-live-'))
    await mkdir(directory, { recursive: true })
    let host
    const results = new Map()
    async function runCase(executor, scene, phoneTarget, sub) {
        const token = randomUUID()
        const file = join(directory, `${executor}-${phoneTarget ? 'phone' : scene}-${token}.json`)
        const evidence = { status: 'running', executor, scene, startedAt: new Date().toISOString(), result: null }
        try {
            const options = { workspace: env.GALATEA_LIVE_WORKSPACE, route: routes[executor], executor, scene, token, phone: phoneTarget, timeoutMs: SCENARIO_MS }
            const source = `async function liveFinalReplyCase() { return (${finalReplyScenario.toString()}).call(this, ${JSON.stringify(options)}) }`
            evidence.result = await host.run(source, { timeoutMs: SCENARIO_MS + 30_000 })
            const result = evidence.result
            evidence.checks = []
            const verify = (name, run, options = {}) => sub.test(name, options, () => {
                if (options.skip) return
                try {
                    run()
                    evidence.checks.push({ name, status: 'passed' })
                } catch (error) {
                    evidence.checks.push({ name, status: 'failed', error: String(error?.stack ?? error) })
                    throw error
                }
            })
            await verify('核心、持久化、经历库、交接和近况读口一致', () => checkReaders(result))
            const preparation = checkScene(result, scene, Boolean(phoneTarget))
            evidence.preparation = preparation
            await verify('模型确实造出了指定场景', () => {
                assert.equal(preparation.formed, true, `MODEL_SCENARIO_NOT_FORMED：模型未按提示输出；不是定稿规则失败。期望 ${JSON.stringify(preparation.expected)}；实际 ${JSON.stringify(result.modelTexts)}`)
            })
            await verify('核心定稿规则', () => checkDecision(result, scene, Boolean(phoneTarget)), { skip: !preparation.formed && 'MODEL_SCENARIO_NOT_FORMED：没有造出目标场景，不判定该规则' })
            await verify('正式报告 producer 的编号', () => {
                if (result.reports.some(row => row.kind === 'core/reply-unresolved')) assert.ok(result.reportIds.length > 0, `LIVE_REPORT_REFERENCE：${JSON.stringify(result.reportReference)}`)
            })
            if (phoneTarget) {
                await verify('真实渠道发件记录', () => {
                    assert.ok(result.deliveries.length > 0, '记录由真实渠道 producer 创建的投递编号')
                    assert.ok(result.deliveries.every(row => row.state === 'sent'), `未确认送达，不重发：${JSON.stringify(result.deliveries)}`)
                    assert.equal(result.deliveries.map(row => row.text).join(''), result.reply.text)
                })
                await sub.test('手机和语言核对的人工验收', manual => {
                    manual.todo('要人在手机上核对收到的是带前缀的正文；核对真实语言检查、报告通知及原生桌面限制，清单见证据')
                })
            }
            if (!phoneTarget) results.set(`${executor}/${scene}`, result)
            evidence.status = evidence.checks.every(check => check.status === 'passed') ? (phoneTarget ? 'manual-pending' : 'passed') : 'failed'
        } catch (error) {
            evidence.status = 'failed'
            evidence.error = String(error?.stack ?? error)
            throw error
        } finally {
            evidence.finishedAt = new Date().toISOString()
            await writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
            console.log(`真实验收证据：${file}`)
        }
    }
    try {
        host = await connectLiveHost({ port, timeoutMs: 15_000 })
        for (const executor of Object.keys(routes)) {
            for (const scene of scenes) await t.test(`${executor} / ${scene}`, { timeout: SCENARIO_MS + 40_000 }, sub => runCase(executor, scene, null, sub))
        }
        await t.test('原生与 SDK 同场景的经历回复形状', { skip: !(routes.native && routes.sdk) && '需同时授权 native 和 sdk 才比较' }, () => {
            for (const scene of scenes) {
                const native = results.get(`native/${scene}`)?.experience?.entries?.[0]
                const sdk = results.get(`sdk/${scene}`)?.experience?.entries?.[0]
                assert.ok(native && sdk, `${scene} 两边都必须收录`)
                assert.deepEqual(Object.keys(native).sort(), Object.keys(sdk).sort(), `${scene} 公共字段一致`)
                for (const key of ['role', 'kind', 'text']) assert.equal(native[key], sdk[key], `${scene} / ${key}`)
            }
        })
        await t.test('手机前缀和真实语言检查（半自动）', { skip: !phone && '未设 GALATEA_LIVE_PHONE_TARGET；不接渠道、不发送手机消息', timeout: SCENARIO_MS + 40_000 }, sub => runCase(phone.executor, 'unresolved', phone, sub))
    } finally {
        host?.close()
        console.log(`真实验收证据目录：${directory}`)
    }
})
