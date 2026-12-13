// @runs-on: local
/**
 * 装后真实验收：仅显式 opt-in 才连接 Host、调用真实 native / Agent SDK、保留验收会话。
 * GALATEA_LIVE_ACCEPT 包含 turn-gate；还需 GALATEA_LIVE_INSPECT_PORT、
 * GALATEA_LIVE_WORKSPACE（专用测试工作区）、GALATEA_LIVE_ROUTES（JSON，native/sdk 都必填，
 * 可加 cli，每项为 {provider,model}；例如 native 使用 example-provider/example-small）。
 * GALATEA_LIVE_ADMIN_SESSION：已存在的中枢，仅作为 team_roster_set 的授权调用方；
 * 不向它投递、不 prompt、不改角色，也不读取它的对话。所有投递目标均为本次新建会话。
 * GALATEA_LIVE_EVIDENCE：私有证据目录；省略时用系统临时目录，证据不得提交到公开包。
 * GALATEA_LIVE_MAX_MEMBERS：本次最多创建的并发成员数，默认 8；有效上限+1 超过它就报前置不足，
 * 不修改现役配置。每个成员每个场景最多三步；占位轮在 llm/stream 入口等待后取消，不调用模型。
 * GALATEA_LIVE_TEAM_RESTART=confirmed：另行确认无人使用、允许影响所有 team 后，列人工重启清单。
 * 本文件不自动停插件：Host 没有带原装配所有权的独立、可撤销重启服务，不能 dispose 后另装副本。
 * 桌面 blocked、重启宽限/告警由人工复核，TODO 清单同样写入证据，不当作自动通过。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { connectLiveHost } from './live-host.mjs'

const env = process.env
const enabled = String(env.GALATEA_LIVE_ACCEPT ?? '').includes('turn-gate')
const required = ['GALATEA_LIVE_INSPECT_PORT', 'GALATEA_LIVE_WORKSPACE', 'GALATEA_LIVE_ROUTES', 'GALATEA_LIVE_ADMIN_SESSION']
const missing = required.filter(key => !env[key]?.trim())
const skip = !enabled || missing.length > 0
    ? `默认不连接端口、不调用模型。设置 GALATEA_LIVE_ACCEPT=turn-gate、${required.join('、')}；GALATEA_LIVE_EVIDENCE 可选。当前${!enabled ? '未授权 turn-gate' : `缺少 ${missing.join('、')}`}。`
    : false
const SCENARIO_MS = 240_000
const desktopChecklist = [
    '在桌面打开证据中 target.sessionId，对照 blocked.turn：该轮显示“被拦”，没有模型请求。',
    '对照 blocked.inbox 和核心持久记录：原消息仍排着，身份、投递键与消息编号相同。',
    '对照 recovered.turn、trigger 和消息编号：原输入随后处理一次，核心叫醒不出现在历史正文。',
    '保存截图或人工复核记录到私有证据目录；自动 JSON 不替代桌面验收。',
]
const restartChecklist = [
    '先获明确同意并确认所有 team 无人使用；本步骤影响所有 team，只停用/重启 team 插件，不重启 DSH。',
    '用专用测试工作区的新会话和临时名册造等待；记录会话号、原投递键、DSH 轮次、waiting/active 前后快照。',
    '宽限按核心启动时刻算，不按 team 停用时刻重置；在一次已授权的核心启动后的默认两分钟内停用 team 并投递测试输入。若宽限已过，记 SCENARIO_NOT_FORMED，不修改时钟或重启 DSH 凑场景。',
    '宽限内测试轮 blocked/cause=missing，输入保留；core/admission-unavailable 没有新增。',
    '过宽限再给新建测试成员投递程序输入，核对只报一次；再触发拒绝仍不重复报（同角色同原因一小时限频）。已有同类限频记录会使场景不成立，不能当成没有告警。',
    '记录正式消费方的报告域/表/键，核对告警到人；拿不到 producer 编号标 reference_error，不自编编号。',
    '通过原部署管理入口重启同一个 team 插件；只靠插件启动/周期扫描接上 waiting 的测试成员，不手工 wake，不额外投递。',
    '按原输入编号断言只处理一次，撤销测试登记、清空临时名册并释放测试成员角色；留会话及有辨识度的验收标题。',
]

// 整体序列化给 Host。只用已安装的生产服务，不 import 本地生产副本或替身。
async function liveTurnGateScenario(options) {
    const { workspace, routes, adminSession, scene, executor, token, timeoutMs, maxMembers } = options
    const ctx = this.ctx
    const core = ctx.get('core')
    const controller = ctx.get('sessionController')
    const storage = ctx.get('storageDomain')
    const out = { scene, executor, token, sessions: [], deliveryKeys: [], reports: [], reportIds: [], snapshots: [], checks: [], cleanup: [], quota: [] }
    const agents = new Map()
    const off = []
    const endpoints = []
    const holds = new Map()
    const requests = new Map()
    const requestInputs = []
    const uncertain = new Map()
    const allowedTools = new Set()
    const by = { kind: 'program', plugin: 'turn-gate-live-acceptance' }
    const deadline = Date.now() + timeoutMs
    let team = null
    let rosterAttempted = false
    let latch
    let watchdog
    let stopped = false
    let budgetError = null
    const clone = value => JSON.parse(JSON.stringify(value))
    const check = (condition, message) => {
        out.checks.push({ message, passed: Boolean(condition) })
        if (!condition) throw new Error(`LIVE_ASSERTION：${message}`)
    }
    const bounded = async (work, name, limit = deadline - Date.now()) => {
        let timer
        let running
        try {
            if (limit <= 0) throw new Error(`LIVE_TIMEOUT：${name}`)
            running = Promise.resolve().then(work)
            running.then(() => uncertain.delete(running), () => uncertain.delete(running))
            return await Promise.race([running, new Promise((_, reject) => {
                timer = setTimeout(() => {
                    uncertain.set(running, name)
                    reject(new Error(`LIVE_TIMEOUT：${name}；远端副作用未必取消`))
                }, limit)
            })])
        } finally { clearTimeout(timer) }
    }
    const waitFor = async (condition, name) => {
        while (Date.now() < deadline) {
            if (budgetError) throw new Error(budgetError)
            if (await bounded(condition, name)) return
            await new Promise(done => setTimeout(done, 50))
        }
        throw new Error(`LIVE_TIMEOUT：${name}`)
    }
    const deferred = () => {
        let release
        const promise = new Promise(done => { release = done })
        return { promise, release }
    }
    const stop = reason => {
        stopped = true
        for (const [sessionId, agent] of agents) {
            try { agent.cancel({ kind: 'hook', reason }) } catch (error) { out.cleanup.push({ name: `取消 ${sessionId}`, error: String(error?.message ?? error) }) }
        }
        for (const hold of holds.values()) hold.release()
        latch?.release()
    }
    const snapshot = label => {
        const ids = new Set(agents.keys())
        const value = { label, at: Date.now(), active: core.turnGate.active('team').filter(row => ids.has(row.sessionId)), waiting: core.turnGate.waiting('team').filter(row => ids.has(row.sessionId)) }
        out.snapshots.push(clone(value))
        return value
    }
    const inboxOf = agent => clone([...agent.inbox.nextTurn, ...agent.inbox.nextStep])
    const eventsOf = sid => bounded(() => core.readEvents(sid), '读取测试会话事件')
    const deliveredInput = (events, key) => events.filter(event => event.type === 'user/message' && event.data.source?.deliveryKey === key)
    async function createMember(kind, member = null) {
        // 即使 create 迟于调用方超时返回，也记下新编号供证据/清理，不将既有会话当成测试目标。
        const created = await bounded(async () => {
            const created = await controller.create({ workspaceId: workspace })
            out.sessions.push({ sessionId: String(created.sessionId), executor: kind, member })
            return created
        }, '新建验收会话')
        const sid = String(created.sessionId)
        check(sid !== core.sessions.hub() && core.sessions.roleOf(sid) === null, '仅使用没有既有角色的新会话')
        const agent = await bounded(() => controller.commands.resolveAgent(sid), '取得验收 Agent')
        agents.set(sid, agent)
        await bounded(() => controller.rename({ sessionId: sid, title: `部署验收：turn-gate / ${scene} / ${kind} / ${token}` }), '命名验收会话')
        await bounded(() => agent.model.select(routes[kind]), '选择显式授权模型')
        const actual = (await bounded(() => core.executors.executorOf(sid), '读取真实执行方'))?.id
        check(actual === (kind === 'sdk' ? 'agent-sdk' : kind), `路由确实归 ${kind}，实际 ${actual}`)
        if (member !== null) await bounded(() => core.sessions.assign(sid, 'team', { team, member, by }), '登记测试成员角色')
        const detail = await bounded(() => core.quota.detail(sid), '只读成员额度')
        out.quota.push({ sessionId: sid, executor: actual, detail: clone(detail) })
        return { sid, agent, member, executor: kind }
    }
    async function tool(sid, name, args, cleanup = false) {
        const key = `${sid}/${name}`
        const limit = cleanup ? 10_000 : Math.max(1, deadline - Date.now())
        allowedTools.add(key)
        try {
            return await bounded(async () => {
                const endpoint = await core.toolEndpoint.open(sid)
                endpoints.push(endpoint.token)
                const response = await fetch(endpoint.url, {
                    method: 'POST', signal: AbortSignal.timeout(limit),
                    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
                    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
                })
                if (!response.ok) throw new Error(`LIVE_PREREQUISITE：${name} HTTP ${response.status}`)
                const result = await response.json()
                if (result.error || result.result?.isError) throw new Error(`LIVE_PREREQUISITE：${name} ${JSON.stringify(result)}`)
                return JSON.parse(result.result.content[0].text)
            }, name, limit)
        } finally { allowedTools.delete(key) }
    }
    async function deliver(member, message) {
        check(agents.has(member.sid), '程序投递仅限本次新会话')
        out.deliveryKeys.push(message.key)
        const result = await bounded(() => core.deliver(member.sid, message), '生产投递入口')
        check(result.status === 'delivered', `首投必须落盘，实际 ${result.status}；unknown 不自动重试`)
        return result
    }
    async function finish(member, key) {
        await waitFor(() => deliveredInput(member.agent.session.snapshotEvents(), key).length > 0, '原输入进入真实处理历史')
        await bounded(() => member.agent.whenIdle(), '等待模型轮结束')
        const events = await eventsOf(member.sid)
        const inputs = deliveredInput(events, key)
        check(inputs.length === 1, '原投递键在处理历史恰好出现一次')
        // user/message 的 data 就是消息，不带 turn；轮次取它之前最近的真实 turn/start，不能自行编号。
        const turn = events.findLast(event => event.type === 'turn/start' && event.seq < inputs[0].seq)?.data.turn
        check(Number.isSafeInteger(turn), '原输入能解析到真实 DSH 轮次')
        const end = events.find(event => event.type === 'turn/end' && event.data.turn === turn)
        check(end?.data.reason?.kind === 'completed', `真实执行完成；失败结局 ${JSON.stringify(end?.data.reason)}`)
        const route = await bounded(() => core.turnRoute(member.sid, turn), '读取生产开启输入')
        check(route?.trigger === String(inputs[0].data.id), '开轮 trigger 是原输入编号')
        check(!events.some(event => event.type === 'user/message' && event.data.source?.kind === 'turn-gate'), '核心控制叫醒不进 user/message')
        check((requests.get(member.sid) ?? 0) > 0 && (requests.get(member.sid) ?? 0) <= 3, '真实执行方有请求且不超过三步')
        const modelInputs = requestInputs.filter(row => row.sessionId === member.sid)
        check(modelInputs.some(row => row.messages.some(message => message.deliveryKey === key)), '实际执行方请求包含原投递键')
        check(!modelInputs.some(row => row.messages.some(message => message.kind === 'turn-gate')), '核心叫醒不进入执行方模型输入')
        const texts = events.filter(event => event.type === 'assistant/message' && event.data.turn === turn)
            .flatMap(event => (event.data.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text.trim()))
        out.modelPreparation = { formed: texts.includes(`验收完成 ${token}`), texts }
        return { sessionId: member.sid, turn, trigger: route.trigger, messageId: String(inputs[0].data.id), events: clone(events), requests: requests.get(member.sid) }
    }
    const instruction = `这是程序发的部署验收，不是用户工作。不调用工具、不发消息、不做后续工作，只回复：验收完成 ${token}`
    try {
        if (!controller || !storage?.get || !core?.turnGate?.blockedTurn || !core?.turnRoute || !core?.hooks?.on) throw new Error('LIVE_PREREQUISITE：需要已装核心、会话控制、钩子和存储域读口')
        if (core.drain.active) throw new Error('LIVE_PREREQUISITE：正在部署排空，不制造场景，不取消别人的排空')
        off.push(core.onReport(entry => {
            if (agents.has(entry.sessionId) || (team && entry.data?.subject?.includes(team))) out.reports.push(clone(entry))
        }, { takes: [] }))
        off.push(ctx.on('domain/changed', change => {
            const row = change.value
            if (change.operation === 'put' && change.table === 'findings' && (agents.has(row?.subject) || (team && String(row?.subject ?? '').includes(team)))) {
                out.reportIds.push({ domain: change.domain, table: change.table, key: change.key })
            }
        }, { global: true }))
        off.push(core.hooks.on('toolBefore', input => {
            if (!agents.has(input.sessionId) || allowedTools.has(`${input.sessionId}/${input.tool?.name}`)) return null
            budgetError = 'MODEL_SCENARIO_NOT_FORMED：模型试图调用工具；不是准入规则失败'
            stop(budgetError)
            return { deny: '部署验收不调用模型工具；取消本测试轮。' }
        }, { id: `live-turn-gate-${token}`, blocking: true }))
        // 位于核心准入外层：只暂停候选的首次 pre-step，造出“预判通过、正式准入时已满”的真实竞争。
        // 不能在核心 next() 里挂起占位者，否则会一直持有同角色准入串行链。
        let paused = false
        let candidateId = null
        latch = deferred()
        off.push(ctx.on('agent/pre-step', async (payload, next) => {
            const sid = String(payload.agent.session.id)
            if (!agents.has(sid)) return next()
            if (sid === candidateId && !paused && payload.step === 1) {
                paused = true
                await bounded(() => latch.promise, '群消息预判后等待占满并发')
            }
            if (stopped || payload.step > 3) return { kind: 'reject' }
            return next()
        }, { global: true, prepend: true }))
        off.push(ctx.on('llm/stream', async function* (request, next) {
            const sid = String(request.sessionId ?? '')
            if (!agents.has(sid)) { yield* next(); return }
            const hold = holds.get(sid)
            if (hold) {
                hold.entered = true
                // 不调用 next，执行方和 provider 均未启动；放行在此处意为取消占位轮，不生成假回复。
                await hold.promise
                return
            }
            if (stopped) return
            const count = (requests.get(sid) ?? 0) + 1
            requests.set(sid, count)
            if (count > 3) {
                budgetError = 'LIVE_BUDGET：拒绝第四次模型步骤'
                stop(budgetError)
                return
            }
            requestInputs.push({ sessionId: sid, provider: request.provider, model: request.model, messages: (request.messages ?? []).map(message => ({ id: String(message.id), kind: message.source?.kind ?? null, deliveryKey: message.source?.deliveryKey ?? null })) })
            yield* next()
        }, { global: true, prepend: true }))
        watchdog = setTimeout(() => stop('LIVE_TIMEOUT：仅取消本次验收会话'), Math.max(1, deadline - Date.now()))

        if (scene === 'quota' || scene === 'restart-snapshot') {
            for (const kind of Object.keys(routes)) await createMember(kind)
            snapshot('只读现状；未主动制造额度限制')
            return out
        }
        if (scene === 'replay') {
            const member = await createMember(executor)
            snapshot('before')
            // 与云端结束回报 wakeSession 相同的生产交回路线：core.deliver，key/id 相同，程序身份，cloud-run 来源。
            // 只验该交回入口幂等，不伪造云作业、不写通知文件、不扫描或重投任何真实云结果。
            const key = `cloud-run-live-${token}`
            const message = { key, id: key, text: instruction, source: { kind: 'cloud-run', intent: 'prompt', key }, speaker: { kind: 'program', plugin: 'example-cloud-run' }, reply: { to: 'none' } }
            out.first = await deliver(member, message)
            out.second = await bounded(() => core.deliver(member.sid, message), '重放同一交回投递键')
            check(out.second.status === 'duplicate', '相同投递键第二次交回 duplicate')
            out.recovered = await finish(member, key)
            check(out.recovered.events.filter(event => event.type === 'turn/start').length === 1, '重放没有额外开轮')
            snapshot('after')
        } else if (scene === 'capacity') {
            if (adminSession !== core.sessions.hub()) throw new Error('LIVE_SAFETY：ADMIN_SESSION 必须是当前中枢，只授权调用名册工具，绝不投递')
            // team 插件里 ctx.inject 生成的子实例也叫 team-framework，只数装配的顶层实例。
            const fibers = [...ctx.registry.values()].flatMap(runtime => [...runtime.fibers]).filter(fiber => fiber.name === 'team-framework' && fiber.state === 2 && fiber.parent?.fiber?.name !== 'team-framework')
            if (fibers.length !== 1) throw new Error('LIVE_PREREQUISITE：需唯一已激活 team 插件；不猜测装配实例')
            const config = fibers[0].effectiveConfig
            team = `live-turn-gate-${token}`
            const domain = storage.get('galatea_team')
            if (!domain || domain.table('rosters').get(team)) throw new Error('LIVE_SAFETY：临时 team 名冲突或生产名册不可读')
            const limit = config?.maxRunningByTeam?.[team] ?? config?.maxRunning
            out.team = team
            out.config = { maxRunning: config?.maxRunning, override: config?.maxRunningByTeam?.[team] ?? null, effectiveLimit: limit, queueCheckSeconds: config?.queueCheckSeconds }
            if (!Number.isSafeInteger(limit) || limit < 1 || limit + 1 > maxMembers) throw new Error('LIVE_PREREQUISITE：有效并发上限不可造满；不改全局配置，检查 MAX_MEMBERS 授权')
            const members = {}
            for (let index = 0; index <= limit; index++) {
                const kind = index === limit ? executor : index % 2 === 0 ? (executor === 'native' ? 'sdk' : 'native') : executor
                members[`member-${index}`] = { kind: index === 0 ? 'producer' : 'lead', runner: kind === 'sdk' ? 'agent-sdk' : kind, model: routes[kind].model, modelReason: '显式授权的真实执行方部署验收' }
            }
            rosterAttempted = true
            out.roster = await tool(adminSession, 'team_roster_set', { team, members })
            const created = []
            for (const [member, entry] of Object.entries(members)) created.push(await createMember(entry.runner === 'agent-sdk' ? 'sdk' : entry.runner, member))
            const target = created.at(-1)
            out.target = { sessionId: target.sid, member: target.member, executor }
            candidateId = target.sid
            // 新会话不应已到额度线；到线时报告环境前置，不把额度拒绝错判为并发规则失败。
            for (const quota of out.quota) {
                const utilization = quota.detail.windows?.[config.quotaWindow]?.utilization
                if (quota.detail.state === 'limited' || (typeof utilization === 'number' && utilization >= config.quotaLimit)) throw new Error('LIVE_PREREQUISITE：测试成员当前额度不允许；不主动耗尽或修改额度')
            }
            snapshot('before')
            out.post = await tool(created[0].sid, 'team_post', { text: instruction, to: [target.member] })
            await waitFor(() => paused, 'team @ 已通过预判并走到核心外层')
            for (const member of created.slice(0, -1)) {
                const hold = deferred()
                holds.set(member.sid, hold)
                await deliver(member, { key: `live-occupy-${token}-${member.member}`, text: instruction, source: { kind: 'live-turn-gate', intent: 'prompt' }, speaker: by, reply: { to: 'none' } })
                await waitFor(() => hold.entered && core.turnGate.active('team').some(row => row.sessionId === member.sid && row.judged), '占位轮真实准入且仍在跑，未启动 provider')
            }
            check(snapshot('full').active.length === limit, '临时 team 达到读出的有效并发上限')
            latch.release()
            await waitFor(() => core.turnGate.waiting('team').some(row => row.sessionId === target.sid), '候选被核心拒绝并登记 waiting')
            await bounded(() => target.agent.whenIdle(), '被拦轮确实结束')
            // 扫描可能已再叫过一次；在同一同步片段取“已结束”的真实轮，不能把更新中的 waiting 轮号拼给旧事件。
            const events = target.agent.session.snapshotEvents()
            const end = events.findLast(event => event.type === 'turn/end' && event.data.reason?.kind === 'blocked')
            if (!end) throw new Error('LIVE_RUNTIME：waiting 已出现但找不到被拦结束事件')
            const turn = end.data.turn
            const waiting = core.turnGate.waiting('team').find(row => row.sessionId === target.sid)
            const record = core.turnGate.blockedTurn(target.sid, turn)
            const persisted = [...storage.get('mind_framework_core_turn_gate').table('blocked').entries()].find(([, row]) => row.sessionId === target.sid && row.turn === turn)
            const key = `team-${team}-${target.member}-${out.post.seq}`
            out.deliveryKeys.push(key)
            const inbox = inboxOf(target.agent)
            const input = inbox.find(message => message.source?.deliveryKey === key)
            out.blocked = { turn, waiting: clone(waiting), end: clone(end), record: clone(record), persisted: persisted ? { key: persisted[0], row: clone(persisted[1]) } : null, inbox, requests: requests.get(target.sid) ?? 0 }
            check(end?.data.reason?.kind === 'blocked', '群消息这一轮以 blocked 结束')
            check(record?.cause === 'wait' && /成员在跑/.test(record.reason), '拒绝原因确实是并发，不是额度/小时数/插件未就绪')
            check(Boolean(persisted) && JSON.stringify(persisted[1]) === JSON.stringify(record), '核心被拦记录已由真实存储产生')
            check(Boolean(input), '原群输入仍在收件箱')
            check((requests.get(target.sid) ?? 0) === 0 && !events.some(event => event.type === 'step/start'), '被拦轮没有模型请求或模型步骤')
            snapshot('blocked')
            // 只取消一个本测试占位轮；不调用 turnGate.wake、drainOnce，不制造额外触发消息。
            const freed = created[0]
            freed.agent.cancel({ kind: 'hook', reason: '部署验收：释放一个无模型请求的占位轮' })
            holds.get(freed.sid).release()
            await bounded(() => freed.agent.whenIdle(), '等待占位轮真实结束')
            out.recovered = await finish(target, key)
            check(out.recovered.messageId === String(input.id), '扫描接上的仍是原来那条输入，不是重新投递的副本')
            check(out.recovered.turn > turn, '恢复轮在原被拦轮之后')
            check(!snapshot('recovered').waiting.some(row => row.sessionId === target.sid), '正常进入后 waiting 已清')
            out.occupiers = created.slice(0, -1).map(member => ({ sessionId: member.sid, providerCalls: requests.get(member.sid) ?? 0 }))
            check(out.occupiers.every(member => member.providerCalls === 0), '全部占位者没有实际执行方/provider 调用')
        } else throw new Error('LIVE_PREREQUISITE：未知场景')
        if (budgetError) throw new Error(budgetError)
    } catch (error) {
        out.error = String(error?.stack ?? error)
        out.failedEvents = [...agents].map(([sessionId, agent]) => ({ sessionId, events: clone(agent.session.snapshotEvents()) }))
    } finally {
        clearTimeout(watchdog)
        stop('部署验收清理：仅取消本次新建会话')
        const cleanup = async (name, work) => {
            try { await bounded(work, name, 10_000) } catch (error) { out.cleanup.push({ name, error: String(error?.message ?? error) }) }
        }
        for (const [sid, agent] of agents) {
            await cleanup(`等待 ${sid} 空闲`, () => agent.whenIdle())
            // 先清本测试收件箱，再释放角色；避免 release 自动叫醒剩余输入。
            await cleanup(`清理 ${sid} 剩余输入`, () => {
                agent.inbox.splice('next-turn', 0, agent.inbox.nextTurn.length, [])
                agent.inbox.splice('next-step', 0, agent.inbox.nextStep.length, [])
            })
            if (core.sessions.teamOf(sid)?.team === team) await cleanup(`释放 ${sid} 测试角色`, () => core.sessions.release(sid, { by }))
        }
        if (rosterAttempted) await cleanup('清空临时名册（解散）', async () => {
            out.dissolved = await tool(adminSession, 'team_roster_set', { team, members: {} }, true)
            if (Object.keys(out.dissolved.members).length) throw new Error('临时名册仍有成员')
        })
        for (const dispose of off.reverse()) await cleanup('撤销临时监听/核对', () => dispose())
        for (const endpointToken of endpoints) await cleanup('关闭本次工具端点令牌', () => core.toolEndpoint.close(endpointToken))
        if (core?.turnGate) snapshot('after-cleanup')
        out.requestInputs = requestInputs
        out.remaining = {
            team, sessionsRetained: out.sessions.map(row => row.sessionId),
            ledgerRetained: rosterAttempted, // 空名册、群消息和轮次账本按生产合同留存，不直接删存储行。
            roles: [...agents.keys()].flatMap(sessionId => core.sessions.teamOf(sessionId) ? [{ sessionId, ...core.sessions.teamOf(sessionId) }] : []),
            inbox: [...agents].map(([sessionId, agent]) => ({ sessionId, messages: inboxOf(agent) })),
            uncertainOperations: [...uncertain.values()], cleanupErrors: out.cleanup.length,
        }
        if (out.reports.length && !out.reportIds.length) out.reportReference = { kind: 'reference_error', reason: 'onReport 本身没有编号；未观察到正式 findings producer 的键，不能自编报告号' }
        out.registrationsRemoved = out.cleanup.length === 0 && uncertain.size === 0 && out.remaining.roles.length === 0
    }
    return out
}

// 默认仅注册一个 skipped 测试；不解析路由、不建目录、不调用连接器。
test('真实 Host：核心准入、投递幂等与 team 恢复（显式 opt-in）', { skip, timeout: 3_600_000 }, async t => {
    const port = Number(env.GALATEA_LIVE_INSPECT_PORT)
    assert.ok(Number.isSafeInteger(port) && port > 0 && port <= 65_535, '必须显式指定有效调试端口')
    const routes = JSON.parse(env.GALATEA_LIVE_ROUTES)
    assert.ok(routes && typeof routes === 'object' && !Array.isArray(routes) && routes.native && routes.sdk, '需要同时授权 native 和 sdk；不能用同一个执行方冒充混用')
    for (const [kind, route] of Object.entries(routes)) {
        assert.ok(['native', 'sdk', 'cli'].includes(kind), `未知执行方 ${kind}`)
        assert.ok(route && typeof route.provider === 'string' && route.provider.trim() && typeof route.model === 'string' && route.model.trim(), '每项必须显式指定 provider/model')
    }
    const maxMembers = Number(env.GALATEA_LIVE_MAX_MEMBERS ?? 8)
    assert.ok(Number.isSafeInteger(maxMembers) && maxMembers >= 2, 'MAX_MEMBERS 至少为 2')
    const directory = env.GALATEA_LIVE_EVIDENCE ? resolve(env.GALATEA_LIVE_EVIDENCE) : await mkdtemp(join(tmpdir(), 'galatea-turn-gate-live-'))
    await mkdir(directory, { recursive: true })
    let host
    let cleanupUncertain = false
    async function runCase(sub, scene, executor) {
        if (cleanupUncertain) return sub.skip('LIVE_SAFETY：前例清理或远端结果不明，暂停后续真实场景，先核对证据里的 remaining')
        const token = randomUUID()
        const file = join(directory, `${scene}-${executor ?? 'all'}-${token}.json`)
        const evidence = { scene, executor, startedAt: new Date().toISOString(), status: 'running', result: null }
        if (scene === 'capacity') evidence.manual = { status: 'todo', gap: 'live-turn-gate-desktop', checklist: desktopChecklist }
        if (scene === 'restart-snapshot') evidence.manual = { status: 'todo', gap: 'live-turn-gate-team-restart', reason: '没有带原装配所有权的独立可撤销重启入口；不直接 dispose 配置管理器持有的 Fiber', checklist: restartChecklist }
        try {
            const options = { workspace: env.GALATEA_LIVE_WORKSPACE, adminSession: env.GALATEA_LIVE_ADMIN_SESSION, routes, scene, executor, token, timeoutMs: SCENARIO_MS, maxMembers }
            evidence.result = await host.run(`async function liveTurnGateCase() { return (${liveTurnGateScenario.toString()}).call(this, ${JSON.stringify(options)}) }`, { timeoutMs: SCENARIO_MS + 120_000 })
            const result = evidence.result
            cleanupUncertain = result?.registrationsRemoved !== true
            assert.ok(result, 'Host 必须交回结构化证据')
            assert.equal(result.registrationsRemoved, true, `清理未完成：${JSON.stringify(result.cleanup)}；残留见 remaining`)
            assert.equal(result.error, undefined, result.error)
            if (result.modelPreparation) {
                await sub.test('模型造出直接回复场景', () => {
                    assert.equal(result.modelPreparation.formed, true, `MODEL_SCENARIO_NOT_FORMED：模型没有输出指定验收短句，不等同于准入/幂等失败；${JSON.stringify(result.modelPreparation)}`)
                })
            }
            if (scene === 'capacity') await sub.test('桌面 blocked 人工核对', manual => manual.todo(desktopChecklist.join(' ')))
            if (scene === 'restart-snapshot') await sub.test('仅重启 team：宽限、告警与恢复', manual => manual.todo(restartChecklist.join(' ')))
            evidence.status = result.modelPreparation?.formed === false ? 'model-scenario-not-formed' : evidence.manual ? 'manual-pending' : 'passed'
        } catch (error) {
            if (!evidence.result) cleanupUncertain = true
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
        await t.test('只读各执行方额度，不主动制造限制', sub => runCase(sub, 'quota'))
        for (const executor of ['native', 'sdk']) await t.test(`team 上限：${executor} 被拦后由自身扫描接上`, sub => runCase(sub, 'capacity', executor))
        for (const executor of Object.keys(routes)) await t.test(`同键云结果交回只处理一次：${executor}`, sub => runCase(sub, 'replay', executor))
        const restart = env.GALATEA_LIVE_TEAM_RESTART === 'confirmed'
        if (restart) console.warn('警告：停用/重启 team 会影响所有 team。仅在无人使用且获得明确同意的时段执行人工清单；本测试不会自动停插件或重启 DSH。')
        await t.test('停用/重启 team（另行授权的人工清单）', { skip: !restart && '需另设 GALATEA_LIVE_TEAM_RESTART=confirmed；会影响所有 team，仅无人使用且明确同意后进行' }, sub => runCase(sub, 'restart-snapshot'))
    } finally {
        host?.close()
        console.log(`真实验收证据目录：${directory}`)
    }
})
