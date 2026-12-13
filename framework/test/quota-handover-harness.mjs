/** 额度交接回归的共用真实装配；只有模型/外部执行进程由各套件提供 development_fake。 */
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import * as Team from '../../team/index.js'
import * as Work from '../work/index.js'
import { makeHarness, textReply, waitFor, withTimeout } from './harness.mjs'

const BY = { kind: 'program', plugin: 'development_fake-quota-handover' }
export const bounded = (promise, label) => withTimeout(promise, label, 10_000)
export const until = (predicate, label) => bounded(waitFor(predicate, label, 160), label)

/** 把所有清理倒序执行：先放模型，再停 agent/插件，最后关 Host 和持久目录。 */
export async function fixture(t) {
    const cleanup = []
    t.after(async () => {
        const errors = []
        for (const [label, dispose] of cleanup.reverse()) {
            try { await bounded(Promise.resolve().then(dispose), `清理：${label}`) } catch (error) { errors.push(error) }
        }
        if (errors.length) throw new AggregateError(errors, '测试设施清理失败')
    })
    const scope = { after: dispose => cleanup.push(['Host', dispose]) }
    const h = await bounded(makeHarness(scope, { controller: true, goal: true }), '建立真实 Host')
    h.defer = (label, dispose) => cleanup.push([label, dispose])
    const reports = []
    h.defer('报告监听', h.ctx.core.onReport(entry => reports.push(entry)))
    return { h, reports }
}

async function tool(h, name, args) {
    const endpoint = await bounded(h.ctx.core.toolEndpoint.open('quota-hub'), '打开 team 工具端点')
    try {
        const response = await bounded(fetch(endpoint.url, {
            method: 'POST', signal: AbortSignal.timeout(8000),
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        }), name)
        const body = JSON.parse(await bounded(response.text(), `${name} 响应正文`))
        assert.equal(body.error, undefined)
        assert.notEqual(body.result.isError, true, JSON.stringify(body))
        return body.result
    } finally {
        h.ctx.core.toolEndpoint.close(endpoint.token)
    }
}

/** 工作由真实 work.start 创建，再 disarm Goal 自动续跑；程序输入不带目标轮免判。 */
export async function teamAndWork(h, runner, provider, model) {
    await bounded(h.createSession('quota-hub'), '建立中枢')
    await bounded(h.ctx.core.sessions.setHub('quota-hub', { by: BY }), '指定中枢')
    const workFiber = await bounded(h.ctx.plugin(Work, { tickSeconds: 3600, startupDelaySeconds: 3600 }), '装持续工作')
    h.defer('持续工作', () => workFiber.dispose())
    await bounded(mkdir(join(h.workDirectory, 'project'), { recursive: true }), '建临时受管项目目录')
    const project = await bounded(h.ctx.workspaceRegistry.create(join(h.workDirectory, 'project'), '额度交接回归'), '注册受管项目')
    const actor = { kind: 'session', sessionId: 'quota-hub', role: 'hub' }
    const started = await bounded(h.ctx.work.start({ objective: 'development_fake 额度交接', workspace: String(project.id), key: 'quota-handover' }, actor), '创建真实持续工作')
    const agent = h.ctx.agents.get(started.sessionId)
    h.ctx.goals.disarm(agent)
    await bounded(agent.whenIdle(), '初始工作轮空闲')
    // 初始轮使用 harness 的假模型；之后才切换至受测的真实执行方路由。
    agent.model.select({ provider, model })
    const busy = await bounded(h.createSession('busy'), '建立占位成员')
    // team 只数跑在 Claude 上的成员：占位成员换成 claude- 开头的模型名才占名额，应答仍走假模型。
    busy.model.select({ provider: busy.model.current().provider, model: `claude-${busy.model.current().model}` })
    const next = await bounded(h.createSession('next-waiting'), '建立下一积压会话')
    next.model.select({ provider, model })
    const fiber = await bounded(h.ctx.plugin(Team, {
        maxRunning: 1, maxRunningByTeam: { demo: 1 }, maxTurnsPerHour: 100,
        queueCheckSeconds: 1, memberMemoryMB: 0, gamePause: { enabled: false },
    }), '装真实 team')
    h.defer('team', () => fiber.dispose())
    await tool(h, 'team_roster_set', { team: 'demo', members: {
        busy: { kind: 'lead', runner: 'native' }, target: { kind: 'lead', runner }, next: { kind: 'lead', runner },
    } })
    for (const [id, member] of [['busy', 'busy'], [started.sessionId, 'target'], ['next-waiting', 'next']]) {
        await bounded(h.ctx.core.sessions.assign(id, 'team', { team: 'demo', member, by: BY }), `绑定成员 ${member}`)
    }
    return { agent, busy, next, id: started.sessionId }
}

const queued = agent => [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
const text = message => (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
const workRecord = h => [...h.ctx.storageDomain.get('mind_framework_work').table('works').entries()].map(([, value]) => value).find(row => row.workId === 'quota-handover')

export async function scenario(t, h, reports, members, quota, executor, processed) {
    const { busy, agent, id } = members
    const core = h.ctx.core
    const beforeErrors = workRecord(h).errors
    assert.equal(beforeErrors, 0)
    assert.equal(workRecord(h).pausedBy, null, '工作未由用户暂停，错误计数断言必须走到准入 blocked 分支')
    const beforeAttachments = await bounded(core.attachments(id), '读取初始附提醒')
    let release
    const hold = new Promise(resolve => { release = resolve })
    h.defer('释放占位模型', release)
    h.adapter.scripts.push(async function* () {
        await bounded(hold, '等待测试放开占位模型')
        yield* textReply('占位轮完成')
    })
    assert.equal((await bounded(core.deliver('busy', {
        key: 'busy', text: '占住一个 team 名额', source: { kind: 'development_fake-task', intent: 'prompt' }, speaker: BY,
    }), '启动占位轮')).status, 'delivered')
    await until(() => core.turnGate.active('team').some(row => row.sessionId === 'busy'), '占位成员进入真实 active')
    const token = `${executor}-原输入只处理一次`
    assert.equal((await bounded(core.deliver(id, {
        key: 'original-input', text: token, source: { kind: 'development_fake-task', intent: 'prompt' }, speaker: BY, wake: 'none',
    }), '排入真实原输入')).status, 'delivered')
    quota.close({ cause: 'usage', reason: 'development_fake outage', resetsAt: null })
    quota.reject(id, { pending: 1, sources: ['development_fake-task'] })
    quota.reject('next-waiting', { pending: 1, sources: ['development_fake-task'] })
    quota.recover('probe')
    const outage = quota.snapshot().last.outageId
    try {
        await until(() => quota.snapshot().last.sessions[id].wake === 'handed-over', `${executor} 真实能力交接`)
        await until(() => quota.snapshot().last.sessions['next-waiting'].wake === 'handed-over', '等待释放后继续下一积压会话')
        await bounded(quota.waking, '额度恢复唤醒循环结束（不能等满 wakeTurnMinutes）')
        await bounded(agent.whenIdle(), '交接轮结束')
        const waiting = core.turnGate.waiting('team').find(row => row.sessionId === id)
        assert.ok(waiting, `${executor} 交接后仍在准入等待中`)
        assert.equal(waiting.cause, 'wait')
        assert.equal(waiting.reason, '已经有 1 个 Claude 成员在跑', '确实被同团队并发上限拦下，不是额度或小时轮数')
        assert.ok(core.turnGate.blockedTurn(id, waiting.blockedTurn))
        assert.equal(queued(agent).filter(message => text(message) === token).length, 1, '原输入仍在真实收件箱且只有一条')
        assert.equal(await bounded(Promise.resolve(processed(token)), '读取外部执行方处理记录'), 0, '被拦时执行方没有处理输入')
        quota.verify()
        await bounded(quota.writes, '额度交接和核对落盘')
        const stored = await bounded(Promise.resolve(quota.deps.load()), '重读执行方真实额度存储')
        assert.equal(stored.last.sessions[id].wake, 'handed-over', 'handed-over 已进入插件自己的恢复记录')
        assert.equal(stored.last.sessions['next-waiting'].wake, 'handed-over')
        assert.equal(quota.endWaiters.size, 0, '恢复等待全部释放')
        assert.equal(quota.nextWake(), undefined, '已交接会话不再进入额度唤醒队列')
        assert.equal(reports.some(row => row.kind.includes('wake-unanswered') && row.data?.resolved !== true), false, '不报唤醒失败')
        assert.deepEqual(await bounded(core.attachments(id), '交接后的附提醒'), beforeAttachments, '不新增失败提醒')
        // Work 的 turn/end 是异步串行消费；相同 start 键读取已有工作构成队列屏障。
        const record = workRecord(h)
        await bounded(h.ctx.work.start({ objective: record.objective, workspace: record.workspaceId, key: record.workId }, { kind: 'session', sessionId: 'quota-hub' }), '等待持续工作收尾')
        assert.equal(workRecord(h).errors, beforeErrors, '准入 blocked 不增加持续工作错误')
        assert.equal(reports.some(row => row.kind === 'work/turn-end-failed'), false)

        t.diagnostic(`${executor}：旧恢复 handed-over、下一会话续唤醒、waiting/原输入保留、无失败副作用均已核验`)
        // 旧恢复仍为 handed-over 时建立新 outage；这一次调用不得把新 backlog 也认成交接完。
        quota.close({ cause: 'usage', reason: 'development_fake second outage', resetsAt: null })
        quota.reject(id, { pending: 1, sources: ['development_fake-task'] })
        const newer = quota.snapshot().outageId
        assert.notEqual(newer, outage)
        await bounded((await bounded(core.executors.executorOf(id), '读取真实执行方能力')).optional.quotaGate.handedOver(id), '新 outage 再调真实 handedOver')
        const snapshot = quota.snapshot()
        assert.equal(snapshot.outageId, newer)
        assert.equal(snapshot.backlog[id].wake, null, '未恢复的新 outage 仍是未唤醒积压，不继承旧 handed-over')
        assert.equal(snapshot.backlog[id].pending, 1)
        assert.equal(snapshot.last.outageId, outage)
        assert.equal(snapshot.last.sessions[id].wake, 'handed-over', '核验时旧恢复确实仍为交接结果')
        await bounded(quota.writes, '新 outage 持久化完成')
        quota.recover('probe')
        await until(() => quota.snapshot().last.outageId === newer && quota.snapshot().last.sessions[id].wake === 'handed-over', '新恢复必须自己走真实准入才交接')
        await bounded(quota.waking, '新恢复的独立唤醒循环结束')
        t.diagnostic(`${executor}：新 outage 未继承旧交接，新恢复也独立经过真实接线`)
        release()
        await bounded(busy.whenIdle(), '占位轮真实结束')
        // 不直接调 turnGate.wake：等真实 team 的队列定时器消费等待表并放行。
        await until(async () => {
            const ends = await h.turnEnds(id)
            const failure = ends.find(end => end.data.turn > waiting.blockedTurn && end.data.reason?.kind === 'error')
            if (failure) throw new Error(`放行后的执行方失败：${JSON.stringify(failure.data.reason)}`)
            return ends.some(end => end.data.turn > waiting.blockedTurn && end.data.reason?.kind === 'completed')
        }, 'team 放行后真实执行完成')
        await until(async () => (await h.turnEnds('next-waiting')).some(end => end.data.reason?.kind === 'completed'), '下一积压会话也处理完成')
        await bounded(agent.whenIdle(), '放行后的输入空闲')
        assert.equal(await bounded(Promise.resolve(processed(token)), '读取外部执行方处理记录'), 1, '原输入由真实执行方处理且只处理一次')
        assert.equal((await bounded(h.userMessages(id), '读取已处理输入')).filter(message => message.source?.deliveryKey === 'original-input').length, 1, '真实消息编号/投递键只被领取一次')
        assert.equal(core.turnGate.waiting('team').some(row => row.sessionId === id), false)
        assert.equal(queued(agent).some(message => text(message) === token), false)
        assert.equal((await bounded(core.deliver(id, { key: 'original-input', text: token, source: { kind: 'development_fake-task' }, speaker: BY }), '重放原投递键')).status, 'duplicate')
        assert.equal(await bounded(Promise.resolve(processed(token)), '读取外部执行方处理记录'), 1, '重放键不重复处理')

    } finally {
        release()
        quota.stop()
        await bounded(quota.waking, '停止额度循环')
    }
}
