/**
 * 项目任务接到框架核心上：真的核心、上游真的会话控制器和项目登记、真的工具解析。
 * 中枢的模型调 assistant_task_dispatch 派任务，任务会话做完一轮，回报回到中枢。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import * as WorkspaceControllerModule from '@deepseek-ai/dsh-api-workspace-controller'

import * as TasksModule from '../index.js'
import * as MemoryModule from '../../framework/memory/index.js'
import { TASK_SOURCE, taskIdOf } from '../tasks.js'
import { ROUTE, SessionId, createUserMessage, makeHarness as makeFrameworkHarness, memoryPressure, waitFor, withTimeout } from '../../framework/test/harness.mjs'

async function makeHarness(t, options) {
    const h = await makeFrameworkHarness(t, options)
    // development_fake 提供方现在必须能列模型，派活使用真实上游 modelCatalog 校验。
    h.adapter.listModels = async provider => [{ provider, id: ROUTE.model, name: ROUTE.model }]
    return h
}

const BY = Object.freeze({ kind: 'program', plugin: 'test' })

/** 与记忆模块的测试一样，经真实 MCP 端点调工具；不连接现役。 */
async function callSessionTool(h, sessionId, name, args) {
    const endpoint = await h.ctx.core.toolEndpoint.open(sessionId)
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const body = await response.json()
    assert.equal(body.result.isError, false, JSON.stringify(body))
    return JSON.parse(body.result.content[0].text)
}

test('记忆模块后装和重装时，worker 开头按当前便签服务补约定', async (t) => {
    const h = await makeHarness(t, { controller: true })
    await mkdir(h.coreConfig.contentDirectory, { recursive: true })
    await h.createSession('sample-worker')
    await h.ctx.core.sessions.assign('sample-worker', 'worker', { by: BY })
    const tasks = await h.ctx.plugin(TasksModule, { defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000 })
    t.after(() => tasks.dispose())
    const opening = async () => (await h.ctx.core.segments.open('sample-opening', 'sample-worker')).find(entry => entry.name === 'project-tasks').text
    const original = '收到“【项目任务】”或“【返修要求】”时，你就是该项目里的执行者：照要求做完，这一轮最后的那段文字作为报告交回发起会话验收。'
        + '报告完整写在最后一段，不要写“见上”；报告是给验收者做判断用的，先写结论，再写撑起结论的几步论证，每步给最关键的一处依据；不改变结论的细节不写，过程、全量数据和证据写进文件并在报告里给路径。'
        + '要当判断依据的报告，执行方不是 GPT 的，交回前照《复核与探索模板》第五节“报告复核兼反审”派独立 GPT 复核兼反审，按意见改一轮再交，报告末尾附一句审核结论。'
        + '交回时写明自己开过、还没收的工作树。'
    assert.equal(await opening(), original, '没有便签服务时只交代任务回报')
    let memory = await h.ctx.plugin(MemoryModule, {})
    t.after(() => memory.dispose())
    const expected = `${original}\n项目的待办、进度、等用户定的事记在本项目的便签本里（assistant_note_write，不用填 book）；项目概述只写项目是什么、文件在哪、怎么跑、决定记录在哪。`
    assert.equal(await opening(), expected, '后装便签服务后，开头补全进度与概述的分工')
    await memory.dispose()
    assert.equal(await opening(), original, '卸下便签服务后恢复原段落')
    memory = await h.ctx.plugin(MemoryModule, {})
    assert.equal(await opening(), expected, '重装后不沿用旧服务')
})

test('项目列表本名来自真实记忆模块，与项目会话省略 book 写入及按本检索一致（编码编号）', async (t) => {
    const h = await makeHarness(t, { controller: true })
    const directory = join(h.workDirectory, 'sample-notes')
    await mkdir(directory, { recursive: true })
    await mkdir(h.coreConfig.contentDirectory, { recursive: true })
    const project = await h.ctx.workspaceRegistry.create(directory, '样本项目')
    await h.createSession('sample-hub')
    await h.createSession('sample-project', { cwd: directory })
    await h.ctx.core.sessions.setHub('sample-hub', { by: BY })
    await h.ctx.core.sessions.assign('sample-project', 'worker', { by: BY })
    // development_fake：只替换登记查询的编号投影；项目归属仍由真实核心按目录判定。
    const encodedId = 'sample 空间'
    const list = h.ctx.workspaceRegistry.list.bind(h.ctx.workspaceRegistry)
    t.mock.method(h.ctx.workspaceRegistry, 'list', () => list().map(item => item.id === project.id ? { id: encodedId, path: item.path, title: item.title, sessionIds: item.sessionIds } : item))
    const get = h.ctx.workspaceRegistry.get.bind(h.ctx.workspaceRegistry)
    t.mock.method(h.ctx.workspaceRegistry, 'get', id => id === encodedId ? { id: encodedId, path: project.path, title: project.title, sessionIds: project.sessionIds } : get(id))
    const tasks = await h.ctx.plugin(TasksModule, { defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000 })
    t.after(() => tasks.dispose())
    const memory = await h.ctx.plugin(MemoryModule, {})
    t.after(() => memory.dispose())
    const written = await callSessionTool(h, 'sample-project', 'assistant_note_write', { action: 'add', body: '样本进度线索甲' })
    assert.equal(written.book, h.ctx.get('notes').projectBook(encodedId))
    assert.match(written.book, /%/, '样本项目编号确实经过编码')
    const { projects } = await callSessionTool(h, 'sample-hub', 'assistant_project_list', {})
    const listed = projects.find(item => item.workspaceId === encodedId)
    assert.equal(listed.notesBook, written.book, '列表返回实际写入的便签本名')
    const found = await callSessionTool(h, 'sample-hub', 'assistant_notes_search', { query: '样本进度线索甲', book: listed.notesBook })
    assert.deepEqual(found.items.map(item => item.noteId), [written.noteId], '中枢按列表本名能搜到项目写下的便签')
})
const SPEAKER = Object.freeze({ kind: 'program', plugin: 'project-tasks-framework' })

function* text(body, reason = 'stop') {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: reason } }
}

function* toolCall(id, name, args) {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

async function memoryTaskHarness(t) {
    const pressure = memoryPressure()
    const h = await makeHarness(t, { controller: true, coreDeps: pressure.deps, coreConfig: { memoryGuard: { reportOnly: false } } })
    const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
    t.after(() => titles.dispose())
    const project = await h.ctx.workspaceRegistry.create(h.workDirectory, '样本项目')
    const hub = await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: BY })
    const tasks = await h.ctx.plugin(TasksModule, { defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000 })
    t.after(() => tasks.dispose())
    let calls = 0
    const call = async (name, args) => JSON.parse(await h.ctx.tools.get(name).execute(args, {
        agent: hub, callId: `memory-task-${++calls}`, signal: new AbortController().signal,
    }))

    async function stopTask(title) {
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        t.after(release.resolve)
        h.adapter.scripts.push(async function* () {
            entered.resolve()
            await release.promise
            yield* text('原轮完成')
        })
        const task = await call('assistant_task_dispatch', { workspaceId: String(project.id), title, instructions: '处理样本任务' })
        await withTimeout(entered.promise, '原轮开轮')
        await pressure.tick()
        release.resolve()
        await waitFor(async () => (await h.turnEnds(task.sessionId)).at(-1)?.data.reason.kind === 'aborted', '任务轮被守护中止')
        await h.ctx.agents.get(SessionId(task.sessionId)).whenIdle()
        return task
    }

    return { h, pressure, call, stopTask }
}

async function memoryGuardNotices(h) {
    return (await h.events('main'))
        .flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
        .map(message => message.content[0].text)
        .filter(text => text?.startsWith('【内存守护】'))
}

test('守护认可高水位时人工开过的项目任务接续轮，继续接上下一项', async t => {
    const { h, pressure, call, stopTask } = await memoryTaskHarness(t)
    const first = await stopTask('先停的任务')
    const second = await stopTask('后停的任务')
    await call('assistant_task_review', { taskId: second.taskId, decision: 'revise', feedback: '人工接续当前任务' })
    await waitFor(async () => (await h.turnEnds(second.sessionId)).length === 2, '人工接续轮在降回前结束')
    assert.equal((await h.turnEnds(first.sessionId)).length, 1)

    await pressure.cool()
    await pressure.tick()
    await waitFor(async () => (await h.turnEnds(first.sessionId)).length === 2, '守护接上名单里的下一项')
    assert.equal((await h.turnEnds(second.sessionId)).length, 2, '人工接过的任务没有再开一轮')
    assert.match((await h.inputMessages(first.sessionId)).at(-1).content[0].text, /从断处接着做/)
})

test('守护投递遭拒后，水位重新降回才用原请求号开轮', async t => {
    const { h, pressure, stopTask } = await memoryTaskHarness(t)
    const task = await stopTask('试接任务')
    const agent = h.ctx.agents.get(SessionId(task.sessionId))
    const followup = agent.followup.bind(agent)
    const requests = []
    t.mock.method(agent, 'followup', message => {
        requests.push(message.id)
        if (requests.length === 1) throw new Error('样本拒收一次')
        return followup(message)
    })
    await pressure.cool()
    assert.equal(requests.length, 1)
    pressure.free = 100
    await pressure.tick()
    await pressure.tick(60_000)
    assert.equal(requests.length, 1, '水位回升后继续暂缓')
    assert.equal((await h.turnEnds(task.sessionId)).length, 1)

    await pressure.cool()
    await waitFor(async () => (await h.turnEnds(task.sessionId)).length === 2, '任务完成接续轮')
    assert.deepEqual(requests, [requests[0], requests[0]])
    await pressure.tick()
    await pressure.tick()
    assert.deepEqual(await memoryGuardNotices(h), [], '中枢没有收到人工接续求助')
})

test('守护遇到三次会话拒收后继续接下一项，接完只向中枢报告失败项', async t => {
    const { h, pressure, stopTask } = await memoryTaskHarness(t)
    const next = await stopTask('排在后面接续的任务')
    const refused = await stopTask('持续拒收的任务')
    let attempts = 0
    t.mock.method(h.ctx.agents.get(SessionId(refused.sessionId)), 'followup', () => {
        attempts += 1
        throw new Error('样本会话持续拒收')
    })

    await pressure.cool()
    assert.equal(attempts, 1)
    await h.ctx.core.drain.begin({ by: '测试', maxMs: 60_000 })
    for (let index = 0; index < 3; index += 1) await pressure.tick()
    assert.equal(attempts, 1, '排空期间没有尝试入箱')
    await h.ctx.core.drain.end()
    await pressure.tick()
    assert.equal(attempts, 2)
    assert.equal((await h.turnEnds(next.sessionId)).length, 1)
    await pressure.tick()
    assert.equal(attempts, 3)
    assert.deepEqual(await memoryGuardNotices(h), [], '接完名单前中枢没有收到汇总')

    await pressure.tick()
    await waitFor(async () => (await h.turnEnds(next.sessionId)).length === 2, '守护接上下一项')
    assert.match((await h.inputMessages(next.sessionId)).at(-1).content[0].text, /从断处接着做/)
    await pressure.tick()
    await pressure.tick()
    await pressure.tick()
    assert.equal(attempts, 3, '失败项退出名单')
    assert.equal((await h.turnEnds(refused.sessionId)).length, 1)
    const notices = await memoryGuardNotices(h)
    assert.equal(notices.length, 1)
    assert.match(notices[0], new RegExp(`${refused.taskId}，停于 .*接续出错.*样本会话持续拒收`))
    assert.ok(!notices[0].includes(next.taskId))
})

test('等待投递的任务被人工取消或改派后，守护接上下一项且不报中枢', async t => {
    for (const decision of ['cancel', 'revise']) {
        await t.test(decision, async t => {
            const { h, pressure, call, stopTask } = await memoryTaskHarness(t)
            const next = await stopTask('排在后面接续的任务')
            const pending = await stopTask('等待接续投递的任务')
            const agent = h.ctx.agents.get(SessionId(pending.sessionId))
            const followup = agent.followup.bind(agent)
            let attempts = 0
            t.mock.method(agent, 'followup', message => {
                if (!message.content[0].text.includes('从断处接着做')) return followup(message)
                attempts += 1
                throw new Error('样本会话暂时拒收')
            })
            await pressure.cool()
            assert.equal(attempts, 1, '守护的接续还没入箱')

            const result = await call('assistant_task_review', { taskId: pending.taskId, decision, feedback: '按人工的新要求继续' })
            if (decision === 'revise') {
                await waitFor(async () => (await h.turnEnds(pending.sessionId)).length === 2, '人工改派正常开轮')
                assert.match((await h.inputMessages(pending.sessionId)).at(-1).content[0].text, /按人工的新要求继续/)
            } else {
                assert.equal(result.state, 'canceled')
            }

            await pressure.tick()
            await pressure.tick()
            await waitFor(async () => (await h.turnEnds(next.sessionId)).length === 2, '守护接上下一项')
            assert.match((await h.inputMessages(next.sessionId)).at(-1).content[0].text, /从断处接着做/)
            await pressure.tick()
            await pressure.tick()
            await pressure.tick()
            assert.equal(attempts, 1, '守护结束旧项')
            assert.deepEqual(await memoryGuardNotices(h), [], '中枢没有收到守护求助')
        })
    }
})

test('接续已入箱且还未进模型的任务被人工取消或改派后，守护接上下一项且不报中枢', async t => {
    for (const decision of ['cancel', 'revise']) {
        await t.test(decision, async t => {
            const reached = Promise.withResolvers()
            const release = Promise.withResolvers()
            t.after(release.resolve)
            const { h, pressure, call, stopTask } = await memoryTaskHarness(t)
            const next = await stopTask('排在后面接续的任务')
            const pending = await stopTask('接续已入箱的任务')
            t.after(h.ctx.on('agent/pre-step', async (payload, proceed) => {
                if (String(payload.agent.session.id) === pending.sessionId && payload.messages.some(message =>
                    message.content.some(block => block.text?.includes('从断处接着做')))) {
                    reached.resolve()
                    await release.promise
                }
                return proceed()
            }, { prepend: true }))

            await pressure.cool()
            await withTimeout(reached.promise, '接续请求已到首步前')
            const result = await call('assistant_task_review', { taskId: pending.taskId, decision, feedback: '按人工的新要求继续' })
            assert.equal(result.state, decision === 'cancel' ? 'canceled' : 'running')
            await pressure.tick()
            await pressure.tick()
            await waitFor(async () => (await h.turnEnds(next.sessionId)).length === 2, '守护接上下一项')
            assert.match((await h.inputMessages(next.sessionId)).at(-1).content[0].text, /从断处接着做/)
            await pressure.tick()
            await pressure.tick()
            await pressure.tick()
            assert.deepEqual(await memoryGuardNotices(h), [], '中枢没有收到守护求助')
        })
    }
})

test('中枢派任务：任务会话建在项目里、登记成 worker；委派是本插件说的、回复不外发；做完的回报放回中枢；写的工具只交给中枢', async (t) => {
    const h = await makeHarness(t, { controller: true })
    // 任务会话要改名（任务·标题），真实 DSH 里由上游的会话标题服务做。
    const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
    t.after(() => titles.dispose())
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    // 注册时先原样交来核心启动时报的（设施里替身执行方缺的能力、还没定中枢），这些在派任务之前，不算。
    const startup = reports.length
    const novel = join(h.workDirectory, 'novel')
    await mkdir(novel, { recursive: true })
    const project = await h.ctx.workspaceRegistry.create(novel, '小说')
    const main = await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: BY })
    const fiber = await h.ctx.plugin(TasksModule, {
        defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000,
    })
    t.after(() => fiber.dispose())

    // 模型按会话作答：中枢第一次调派任务的工具，任务会话交报告，其余回一句。
    let dispatched = false
    const route = function* (options) {
        const sessionId = String(options.sessionId)
        if (sessionId === 'main' && !dispatched) {
            dispatched = true
            yield* toolCall('call-dispatch', 'assistant_task_dispatch', { workspaceId: String(project.id), title: '润色第三章', instructions: '按大纲润色第三章' })
            return
        }
        if (sessionId.startsWith('session-task-')) {
            yield* text('第三章改完了，提交 abc123')
            return
        }
        yield* text('好')
    }
    h.adapter.scripts.push(...Array.from({ length: 12 }, () => route))
    main.followup(createUserMessage({ content: [{ type: 'text', text: '派个任务' }], source: { kind: 'user' } }))

    const reportsToHub = async () => (await h.events('main')).flatMap(event => (event.type === 'agent/inbox/spliced' ? event.data?.inserted ?? [] : []))
        .filter(message => message.source?.kind === TASK_SOURCE)
    await waitFor(async () => (await reportsToHub()).length === 1, '回报放回中枢', 300)

    const [report] = await reportsToHub()
    assert.deepEqual(report.source.speaker, SPEAKER)
    assert.equal(report.source.reply, undefined, '回复去向不写，出口按中枢的规则发')
    assert.match(report.content[0].text, /项目任务回报[\s\S]*第三章改完了，提交 abc123/)

    const taskSession = h.adapter.requests.map(request => String(request.sessionId)).find(id => id.startsWith('session-task-'))
    assert.ok(taskSession !== undefined, '任务会话跑过一轮')
    assert.equal(h.ctx.core.sessions.roleOf(taskSession), 'worker')
    assert.ok(h.ctx.workspaceRegistry.get(project.id).sessionIds.map(String).includes(taskSession), '任务会话建在项目里')
    const [request] = (await h.userMessages(taskSession)).filter(message => message.source?.kind === TASK_SOURCE)
    assert.deepEqual(request.source.speaker, SPEAKER)
    assert.deepEqual(request.source.reply, { to: 'none' })
    assert.match(request.content[0].text, /按大纲润色第三章/)

    // 工具：中枢的请求里有写的工具；任务会话（worker）只看得到读的。
    const toolsOf = sessionId => (h.adapter.requests.find(item => String(item.sessionId) === sessionId)?.tools ?? []).map(tool => tool.name)
    assert.ok(toolsOf('main').includes('assistant_task_dispatch'))
    assert.ok(toolsOf(taskSession).includes('assistant_task_status'))
    assert.ok(!toolsOf(taskSession).includes('assistant_task_dispatch'), '任务会话看不到派任务的工具')
    assert.equal(h.ctx.core.toolMeta('assistant_task_status').effect, 'read')
    assert.equal(h.ctx.core.toolMeta('assistant_task_review').effect, 'write')
    // 实际任务会话使用未声明资源的原生执行方；每项当前需求独立报告，不按插件默认启动报警。
    assert.deepEqual(reports.slice(startup).map(item => item.kind).filter(kind => !['project-tasks/no-resource-guard', 'core/executor-capability-missing'].includes(kind)), [], '没有说话人缺失、没声明的工具、通知没发出这类异常')
    const resourceReports = () => reports.filter(item => item.kind === 'project-tasks/no-resource-guard' && !item.data.resolved)
    await waitFor(() => resourceReports().length >= 3, '项目任务的资源缺口已上报')
    const resources = resourceReports()
    assert.deepEqual(resources.map(item => item.data.capability).sort(), ['processTreeMemoryLimit', 'sessionEnv', 'sessionMemoryLimit'])
    assert.ok(resources.every(item => item.sessionId === taskSession && item.data.executorId === 'native' && item.data.subject === `${taskSession}/${item.data.capability}` && item.data.persistent === true))

    // 替身模型挂住一轮，核对同进程 Host 登记表（不是客户端 RPC）的结构化拒绝。
    let release
    const blocking = new Promise(resolve => { release = resolve })
    let entered = false
    h.adapter.scripts.length = 0
    h.adapter.scripts.push(async function* () {
        entered = true
        await blocking
        yield* text('样本后续轮结束')
    })
    h.ctx.agents.get(taskSession).followup(createUserMessage({ content: [{ type: 'text', text: '样本后续轮' }], source: { kind: 'user' } }))
    try {
        await waitFor(() => entered, '样本后续轮启动')
        const core = h.ctx.core
        const executors = core.executors
        const activity = t.mock.fn(async () => null)
        const replaceActivity = t.mock.getter(core, 'executors', () => ({ ...executors, activity }))
        try {
            const { tasks } = await callSessionTool(h, 'main', 'assistant_task_status', {})
            const verdict = await callSessionTool(h, 'main', 'assistant_task_review', { taskId: tasks[0].taskId, decision: 'accept' })
            assert.equal(verdict.state, 'accepted')
            assert.equal(verdict.archive.status, 'deferred')
            assert.equal(verdict.archive.reason, 'session-active')
            assert.deepEqual(verdict.archive.detail, { sessionId: taskSession, activity: [{ kind: 'turn' }] })
            assert.deepEqual(activity.mock.calls.map(call => call.arguments), [[taskSession]])
        } finally { replaceActivity.mock.restore() }
    } finally { release() }
    await waitFor(() => h.ctx.workspaceRegistry.archivedSessionIds.includes(taskSession), '样本后续轮结束后归档', 300)
})

test('怎么派、怎么做任务由本插件经会话开头段落交代：中枢看到派任务和交付的说明，项目会话看到执行者的说明，别的会话没有', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('main')
    await h.createSession('work')
    await h.createSession('other')
    await h.ctx.core.sessions.setHub('main', { by: BY })
    await h.ctx.core.sessions.assign('work', 'worker', { by: BY })
    const fiber = await h.ctx.plugin(TasksModule, { defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000 })
    t.after(() => fiber.dispose())
    const textOf = async sessionId => (await h.ctx.core.segments.open(`check-${sessionId}`, sessionId)).map(entry => entry.text).join('\n')
    const hub = await textOf('main')
    assert.ok(hub.includes(TasksModule.HUB_GUIDANCE))
    assert.match(TasksModule.HUB_GUIDANCE, /验收过的项目任务产出[^。]*present/, '验收过的产出用 present 交给用户')
    assert.ok((await textOf('work')).includes(TasksModule.WORKER_GUIDANCE))
    assert.ok((await textOf('work')).includes('报告完整写在最后一段，不要写“见上”；报告是给验收者做判断用的，先写结论，再写撑起结论的几步论证，每步给最关键的一处依据；不改变结论的细节不写，过程、全量数据和证据写进文件并在报告里给路径。'))
    const other = await textOf('other')
    assert.ok(!other.includes(TasksModule.HUB_GUIDANCE) && !other.includes(TasksModule.WORKER_GUIDANCE))
})

test('即时收集与重启补交：done、no-report、failed 的进度键和正文一致', async (t) => {
    for (const scenario of [
        { outcome: 'done', reason: 'stop', replyKind: 'reply', reportText: 'done', notice: /执行报告：\ndone/, progress: '【任务】「done」做完了，等中枢验收。' },
        { outcome: 'no-report', reason: 'stop', replyKind: 'unavailable', reportText: '', reply: { kind: 'unavailable', cause: 'record-missing' }, notice: /跑完了，但没有交出报告：回复记录不全，取不到报告。/, progress: '【任务】「no-report」跑完了，但没交出报告，中枢会看。' },
        { outcome: 'failed', reason: 'error', replyKind: 'reply', reportText: '失败前的内容', reply: { kind: 'reply', text: '失败前的内容' }, notice: /本轮没有正常结束：error。/, progress: '【任务】「failed」这一轮没有正常结束（出错），中枢会看。' },
        { outcome: 'no-report', reason: 'stop', replyKind: 'withheld', reportText: '核心扣留说明', reply: { kind: 'withheld', notice: '核心扣留说明' }, notice: /跑完了，但没有交出报告：没有通过检查。/, progress: '【任务】「no-report」跑完了，但没交出报告，中枢会看。' },
        { outcome: 'failed', reason: 'max-tokens', replyKind: 'reply', reportText: '被截断的报告正文', reply: { kind: 'reply', text: '被截断的报告正文', truncated: true }, notice: /本轮没有正常结束：max-tokens。/, progress: '【任务】「failed」这一轮没有正常结束（输出太长被截断），中枢会看。' },
    ]) {
        const h = await makeHarness(t, { controller: true })
        const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
        t.after(() => titles.dispose())
        const projectDir = join(h.workDirectory, scenario.outcome)
        await mkdir(projectDir, { recursive: true })
        const project = await h.ctx.workspaceRegistry.create(projectDir, scenario.outcome)
        const mainId = `main-${scenario.outcome}`
        const main = await h.createSession(mainId)
        await h.ctx.core.sessions.setHub(mainId, { by: BY })
        const progressSession = `session-project-${scenario.outcome}`
        await h.ctx.get('sessionController').create({ workspaceId: String(project.id), sessionId: progressSession })
        await h.ctx.core.sessions.assign(progressSession, 'worker', { label: '项目会话', by: SPEAKER })
        await h.ctx.get('sessionController').rename({ sessionId: progressSession, title: `${scenario.outcome}·项目会话` })
        const progress = []
        const unregExit = h.ctx.core.exits.register({
            id: `test-progress-${scenario.outcome}`,
            sessions: () => h.ctx.workspaceRegistry.list().flatMap(workspace => workspace.sessionIds).map(sessionId => ({ sessionId, as: 'group' })),
            notify: async message => { progress.push({ key: message.key, text: message.text }); return { status: 'sent' } },
        })
        t.after(unregExit)
        let fiber = await h.ctx.plugin(TasksModule, {
            defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000,
        })
        t.after(() => fiber.dispose())
        // 类别和正文只从核心 replyOf 给；结束原因由提供方脚本经真实核心落入 turn/end。
        if (scenario.reply) t.mock.method(h.ctx.core, 'replyOf', async () => scenario.reply)
        const notices = []
        const deliver = h.ctx.core.deliver.bind(h.ctx.core)
        t.mock.method(h.ctx.core, 'deliver', async (sessionId, options) => {
            if (String(sessionId) === mainId && options.source?.kind === TASK_SOURCE) notices.push({ key: options.key, text: options.text })
            return deliver(sessionId, options)
        })
        let dispatched = false
        const route = function* (options) {
            const sessionId = String(options.sessionId)
            if (sessionId === mainId && !dispatched) {
                dispatched = true
                yield* toolCall('call-dispatch', 'assistant_task_dispatch', { workspaceId: String(project.id), title: scenario.outcome, instructions: '执行任务' })
            } else if (sessionId.startsWith('session-task-')) {
                yield* text(scenario.outcome, scenario.reason)
            } else yield* text('好')
        }
        h.adapter.scripts.push(...Array.from({ length: 10 }, () => route))
        main.followup(createUserMessage({ content: [{ type: 'text', text: '派任务' }], source: { kind: 'user' } }))
        const taskId = taskIdOf(mainId, 'call-dispatch')
        await waitFor(() => progress.some(item => item.key === `${taskId}-r1-end`), `${scenario.outcome} 即时进度`)
        const immediate = progress.find(item => item.key === `${taskId}-r1-end`)
        assert.deepEqual(immediate, { key: `${taskId}-r1-end`, text: scenario.progress })
        const storedTask = () => h.ctx.storageDomain.get('galatea_project_tasks').table('tasks').get(taskId)
        await waitFor(() => storedTask()?.rounds[0].notice?.state === 'delivered', '即时通知已交出并落盘')
        const collected = storedTask()
        assert.equal(collected.state, 'reported')
        assert.equal(collected.rounds.length, 1)
        assert.equal(collected.rounds[0].report.outcome, scenario.reason === 'stop' ? 'completed' : scenario.reason)
        assert.equal(collected.rounds[0].report.replyKind, scenario.replyKind)
        assert.equal(collected.rounds[0].report.text, scenario.reportText, '即时收集不借事件原稿作为报告')
        assert.equal(notices.length, 1)
        assert.equal(notices[0].key, `${taskId}-r1`)
        assert.match(notices[0].text, scenario.notice)
        assert.ok(notices[0].text.includes(`执行报告：\n${scenario.reportText || '（没有文字回复）'}`))
        if (scenario.outcome === 'done') assert.doesNotMatch(notices[0].text, /没有交出报告|本轮没有正常结束/)
        else if (scenario.outcome === 'no-report') assert.doesNotMatch(notices[0].text, /本轮没有正常结束/)
        else assert.doesNotMatch(notices[0].text, /跑完了，但没有交出报告/)

        await fiber.dispose()
        // 模拟已经收下报告、通知尚未交出的停机窗口，同时验证启动补交通知和群进度。
        const store = await h.ctx.storageDomain.open(TasksModule.taskDomainSpec)
        await store.table('tasks').put(taskId, {
            ...collected,
            rounds: [{ ...collected.rounds[0], notice: { ...collected.rounds[0].notice, state: 'pending', messageId: null } }],
        })
        await store.close()
        fiber = await h.ctx.plugin(TasksModule, {
            defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 0,
        })
        await waitFor(() => progress.filter(item => item.key === immediate.key).length >= 2 && notices.length >= 2 && storedTask()?.rounds[0].notice?.state === 'delivered', `${scenario.outcome} 重启补交`)
        assert.deepEqual(progress.findLast(item => item.key === immediate.key), immediate)
        assert.equal(progress.filter(item => item.key === immediate.key).length, 2, '启动补交复用同一键和正文')
        assert.equal(notices.length, 2)
        assert.deepEqual(notices[1], notices[0], '启动补交通知和即时通知的键、结论、正文完全一致')
        assert.deepEqual(storedTask().rounds[0].report, collected.rounds[0].report, '启动补交不改收集结果')
        assert.equal(storedTask().state, 'reported')
        assert.equal(storedTask().rounds.length, 1)
        assert.equal(h.adapter.requests.filter(request => String(request.sessionId) === `session-${taskId}`).length, 1, '即时与启动补交均不重跑任务')
    }
})

test('延迟关闭存储时，卸载返回后能立即重开任务存储域', async (t) => {
    const h = await makeHarness(t)
    await h.createSession('sample-close-hub')
    await h.ctx.core.sessions.setHub('sample-close-hub', { by: BY })
    const fiber = await h.ctx.plugin(TasksModule, { defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000 })
    t.after(() => fiber.dispose())
    await callSessionTool(h, 'sample-close-hub', 'assistant_task_status', {})
    const domain = h.ctx.storageDomain.get(TasksModule.taskDomainSpec.name)
    assert.ok(domain, '真实任务存储域已打开')
    // development_fake：只给真实存储后端的关闭加延迟，域的占名与释放仍由上游真实设施管理。
    const close = domain.unit.close.bind(domain.unit)
    let closeFinished = false
    t.mock.method(domain.unit, 'close', async () => {
        await new Promise(resolve => setTimeout(resolve, 100))
        await close()
        closeFinished = true
    })
    try {
        await fiber.dispose()
        assert.equal(closeFinished, true, '卸载返回时，延迟的存储关闭必须已完成')
        const reopened = await h.ctx.storageDomain.open(TasksModule.taskDomainSpec)
        try {
            assert.notEqual(reopened, domain, '卸载后立即重开得到新的存储域')
        } finally {
            await reopened.close()
        }
    } finally {
        await domain.close()
    }
})

test('旧报告缺少 replyKind：插件重启读取通过并按 reply 补发 done 进度', async (t) => {
    const h = await makeHarness(t, { controller: true })
    const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
    t.after(() => titles.dispose())
    const projectDir = join(h.workDirectory, 'legacy-report')
    await mkdir(projectDir, { recursive: true })
    const project = await h.ctx.workspaceRegistry.create(projectDir, 'legacy-report')
    const mainId = 'main-legacy-report'
    const main = await h.createSession(mainId)
    await h.ctx.core.sessions.setHub(mainId, { by: BY })
    const progressSession = 'session-project-legacy-report'
    await h.ctx.get('sessionController').create({ workspaceId: String(project.id), sessionId: progressSession })
    await h.ctx.core.sessions.assign(progressSession, 'worker', { label: '项目会话', by: SPEAKER })
    await h.ctx.get('sessionController').rename({ sessionId: progressSession, title: 'legacy-report·项目会话' })
    const progress = []
    const unregExit = h.ctx.core.exits.register({
        id: 'test-progress-legacy-report',
        sessions: () => h.ctx.workspaceRegistry.list().flatMap(workspace => workspace.sessionIds).map(sessionId => ({ sessionId, as: 'group' })),
        notify: async message => { progress.push({ key: message.key, text: message.text }); return { status: 'sent' } },
    })
    t.after(unregExit)
    let fiber = await h.ctx.plugin(TasksModule, {
        defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000,
    })
    t.after(() => fiber.dispose())
    let dispatched = false
    const route = function* (options) {
        const sessionId = String(options.sessionId)
        if (sessionId === mainId && !dispatched) {
            dispatched = true
            yield* toolCall('call-dispatch', 'assistant_task_dispatch', { workspaceId: String(project.id), title: '旧报告', instructions: '执行任务' })
        } else if (sessionId.startsWith('session-task-')) yield* text('旧报告正文')
        else yield* text('好')
    }
    h.adapter.scripts.push(...Array.from({ length: 10 }, () => route))
    main.followup(createUserMessage({ content: [{ type: 'text', text: '派任务' }], source: { kind: 'user' } }))
    const taskId = taskIdOf(mainId, 'call-dispatch')
    await waitFor(() => progress.some(item => item.key === `${taskId}-r1-end`), '旧报告即时结束进度')
    await fiber.dispose()

    const store = await h.ctx.storageDomain.open(TasksModule.taskDomainSpec)
    const table = store.table('tasks')
    const oldRecord = table.get(taskId)
    assert.equal(oldRecord.rounds[0].report.replyKind, 'reply')
    const { replyKind: _removed, ...legacyReport } = oldRecord.rounds[0].report
    await table.put(taskId, { ...oldRecord, rounds: [{ ...oldRecord.rounds[0], report: legacyReport }] })
    await store.close()

    fiber = await h.ctx.plugin(TasksModule, {
        defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 0,
    })
    await waitFor(() => progress.filter(item => item.key === `${taskId}-r1-end`).length >= 2, '旧报告启动补交')
    assert.deepEqual(progress.findLast(item => item.key === `${taskId}-r1-end`), {
        key: `${taskId}-r1-end`, text: '【任务】「旧报告」做完了，等中枢验收。',
    })
    assert.equal(progress.filter(item => item.key === `${taskId}-r1-end`).length, 2)
})

test('可选默认：不配插件默认时沿用核心默认，任务记录 null；显式和项目模型仍可覆盖', async t => {
    {
        const inherited = `${ROUTE.provider}/development-fake-core-default`
        const h = await makeHarness(t, { controller: true, coreConfig: { defaultModel: inherited } })
        h.adapter.listModels = async provider => [ROUTE.model, 'development-fake-core-default'].map(id => ({ provider, id, name: id }))
        const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
        t.after(() => titles.dispose())
        const workspaces = await h.ctx.plugin(WorkspaceControllerModule.default ?? WorkspaceControllerModule, {})
        t.after(() => workspaces.dispose())
        await h.createSession('sample-hub')
        await h.ctx.core.sessions.setHub('sample-hub', { by: BY })
        const fiber = await h.ctx.plugin(TasksModule, { reconcileDelayMs: 3_600_000 })
        t.after(() => fiber.dispose())
        const directory = join(h.workDirectory, 'development-fake-optional-model')
        await mkdir(directory)
        const project = await callSessionTool(h, 'sample-hub', 'assistant_project_create', { name: '样本模型项目', directory })
        const agent = h.ctx.agents.get(project.projectSession.sessionId)
        assert.equal(agent.model.current().model, 'development-fake-core-default')
        assert.deepEqual(await h.ctx.core.settings.resolveProject(project.workspaceId, 'project-tasks.model'), { value: null, source: 'default' })
        const args = { workspaceId: project.workspaceId, title: '样本', instructions: '整理' }
        const task = await callSessionTool(h, 'sample-hub', 'assistant_task_dispatch', args)
        const read = await callSessionTool(h, 'sample-hub', 'assistant_task_status', { taskId: task.taskId })
        assert.equal(read.model, null, '真实任务存储仍接受 null')
        assert.equal(h.ctx.agents.get(task.sessionId).model.current().model, 'development-fake-core-default')
        const explicit = `${ROUTE.provider}/${ROUTE.model}`
        const chosen = await callSessionTool(h, 'sample-hub', 'assistant_task_dispatch', { ...args, model: explicit })
        assert.equal(h.ctx.agents.get(chosen.sessionId).model.current().model, ROUTE.model, '没有默认可偏离，不要求理由')
        const failures = []
        h.ctx.core.onReport(report => { if (['core/settings-listener-failed', 'core/next-model-failed'].includes(report.kind)) failures.push(report) })
        const settings = action => callSessionTool(h, 'sample-hub', 'assistant_settings', { action, scope: 'project', id: project.workspaceId, name: 'project-tasks.model', ...action === 'set' ? { value: explicit } : {} })
        await settings('set')
        await waitFor(async () => (await h.ctx.core.settings.resolve(project.projectSession.sessionId, 'core.model.next')).value === explicit, '项目模型登记待换')
        await h.ctx.core.conversationStarted(project.projectSession.sessionId)
        assert.equal(agent.model.current().model, ROUTE.model)
        await settings('clear')
        // onChange 是异步通知；等待其串行回调跑完，再核对没有登记空目标或失败报告。
        await new Promise(resolve => setImmediate(resolve))
        assert.equal((await h.ctx.core.settings.resolve(project.projectSession.sessionId, 'core.model.next')).value, null)
        assert.deepEqual(failures, [], '清除没有尝试登记空模型而产生失败报告')
        assert.equal(agent.model.current().model, ROUTE.model, '清除不改变已有会话的当前模型')
        assert.deepEqual(await h.ctx.core.settings.resolveProject(project.workspaceId, 'project-tasks.model'), { value: null, source: 'default' })
        const cleared = await callSessionTool(h, 'sample-hub', 'assistant_task_dispatch', args)
        assert.equal(h.ctx.agents.get(cleared.sessionId).model.current().model, 'development-fake-core-default')
    }

    // assistant_settings 项目默认影响新任务；已开项目会话只在新对话换，清除回插件默认
    {
        const h = await makeHarness(t, { controller: true })
        // development_fake：上游真实菜单和 effort.pick 使用这个适配器公开的模型能力。
        h.ctx.llm.registerAdapter(['openai-codex'], h.adapter)
        h.adapter.listModels = async provider => ['framework-model-1', 'sample-sol', 'same-executor'].map(id => ({ provider, id, name: id }))
        h.adapter.resolveModel = async (provider, model) => ({ provider, id: model, name: model, reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } })
        const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
        t.after(() => titles.dispose())
        await h.createSession('sample-hub')
        await h.ctx.core.sessions.setHub('sample-hub', { by: BY })
        const fiber = await h.ctx.plugin(TasksModule, { defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000 })
        t.after(() => fiber.dispose())
        const workspaces = await h.ctx.plugin(WorkspaceControllerModule.default ?? WorkspaceControllerModule, {})
        t.after(() => workspaces.dispose())
        const directory = join(h.workDirectory, 'development-fake-model-project')
        await mkdir(directory)
        const project = await callSessionTool(h, 'sample-hub', 'assistant_project_create', { name: '样本模型项目', directory })
        const agent = h.ctx.agents.get(project.projectSession.sessionId)
        assert.equal(agent.model.current().model, ROUTE.model)
        const settings = (action, value) => callSessionTool(h, 'sample-hub', 'assistant_settings', { action, scope: 'project', id: project.workspaceId, name: 'project-tasks.model', ...value === undefined ? {} : { value } })
        const target = 'openai-codex/sample-sol'
        const changed = await settings('set', target)
        assert.match(changed.effect, /新派[\s\S]*下一次新对话/)
        await waitFor(async () => (await h.ctx.core.settings.resolve(project.projectSession.sessionId, 'core.model.next')).value === target, '项目会话已登记待换')
        assert.equal(agent.model.current().model, ROUTE.model)
        const task = await callSessionTool(h, 'sample-hub', 'assistant_task_dispatch', { workspaceId: project.workspaceId, title: '样本任务', instructions: '整理' })
        const worker = h.ctx.agents.get(task.sessionId)
        assert.deepEqual(worker.model.current(), { provider: 'openai-codex', model: 'sample-sol', reasoningEffort: 'high' })
        await h.ctx.core.conversationStarted(project.projectSession.sessionId)
        assert.deepEqual(agent.model.current(), { provider: 'openai-codex', model: 'sample-sol', reasoningEffort: 'high' })
        assert.equal((await h.ctx.core.settings.resolve(project.projectSession.sessionId, 'core.model.next')).value, null)
        const same = 'openai-codex/same-executor'
        await settings('set', same)
        await waitFor(async () => (await h.ctx.core.settings.resolve(project.projectSession.sessionId, 'core.model.next')).value === same, '同执行方也登记待换')
        assert.equal(agent.model.current().model, 'sample-sol')
        await h.ctx.core.conversationStarted(project.projectSession.sessionId)
        assert.equal(agent.model.current().model, 'same-executor')
        await settings('clear')
        const fallback = `${ROUTE.provider}/${ROUTE.model}`
        await waitFor(async () => (await h.ctx.core.settings.resolve(project.projectSession.sessionId, 'core.model.next')).value === fallback, '清除后登记插件默认')
        assert.equal(agent.model.current().model, 'same-executor')
        assert.equal(worker.model.current().model, 'sample-sol', '已派任务不跟着换')
        await h.ctx.core.conversationStarted(project.projectSession.sessionId)
        assert.equal(agent.model.current().model, ROUTE.model)
        const next = await callSessionTool(h, 'sample-hub', 'assistant_task_dispatch', { workspaceId: project.workspaceId, title: '回退样本', instructions: '整理' })
        assert.equal(h.ctx.agents.get(next.sessionId).model.current().model, ROUTE.model)
    }
})

test('旧任务记录样本的 provider/model/reason 原样读取，无需迁移', async t => {
    const h = await makeHarness(t)
    await h.createSession('sample-hub')
    await h.ctx.core.sessions.setHub('sample-hub', { by: BY })
    const store = await h.ctx.storageDomain.open(TasksModule.taskDomainSpec)
    const fixture = {
        taskId: 'task-development-fake-legacy', originId: 'sample-hub', callId: 'old-call', workspaceId: 'old-project', workspaceTitle: '旧项目',
        directory: h.workDirectory, overviewFile: '项目概述.md', sessionId: 'session-task-development-fake-legacy', title: '旧任务', instructions: '旧要求', deliverables: [],
        model: { provider: 'agent-sdk', model: 'sonnet', reason: '旧版理由' }, state: 'accepted', createdAt: 1, updatedAt: 2,
        rounds: [{ round: 1, request: { id: 'legacy-request', text: '旧请求' }, sentAt: 1, report: { outcome: 'completed', text: '旧报告', turn: 1, endSeq: 3, at: 2 }, notice: null, review: { decision: 'accept', feedback: '', by: 'sample-hub', callId: 'legacy-review', at: 2 } }],
    }
    await store.table('tasks').put(fixture.taskId, fixture)
    await store.close()
    const fiber = await h.ctx.plugin(TasksModule, { defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000 })
    t.after(() => fiber.dispose())
    const read = await callSessionTool(h, 'sample-hub', 'assistant_task_status', { taskId: fixture.taskId })
    assert.deepEqual(read.model, fixture.model)
    assert.equal(read.rounds[0].report.text, '旧报告')
    assert.equal(read.state, 'accepted')
})

test('完成轮遇到 withheld/unavailable/open 时按无报告通知、报错且不重试', async (t) => {
    for (const scenario of [
        { name: 'withheld', reply: { kind: 'withheld', notice: '这一轮没有通过自动检查，没有发出' }, reportKind: 'project-tasks/report-withheld', noticeText: '这一轮跑完了，但没有交出报告：没有通过检查。' },
        { name: 'unavailable', reply: { kind: 'unavailable', cause: 'record-missing' }, reportKind: 'project-tasks/report-unavailable', noticeText: '这一轮跑完了，但没有交出报告：回复记录不全，取不到报告。' },
        { name: 'open', reply: { kind: 'open' }, reportKind: 'project-tasks/report-unavailable', noticeText: '这一轮跑完了，但没有交出报告：回复记录不全，取不到报告。' },
    ]) {
        const h = await makeHarness(t, { controller: true })
        const titles = await h.ctx.plugin(SessionTitleService, { fallbackMaxWords: 12, fallbackMaxBytes: 120, maxTitleBytes: 200 })
        t.after(() => titles.dispose())
        const errors = []
        h.ctx.core.onReport(item => errors.push(item))
        await mkdir(join(h.workDirectory, scenario.name), { recursive: true })
        const project = await h.ctx.workspaceRegistry.create(join(h.workDirectory, scenario.name), scenario.name)
        const main = await h.createSession(`main-${scenario.name}`)
        await h.ctx.core.sessions.setHub(`main-${scenario.name}`, { by: BY })
        const fiber = await h.ctx.plugin(TasksModule, { defaultModel: `${ROUTE.provider}/${ROUTE.model}`, reconcileDelayMs: 3_600_000 })
        t.after(() => fiber.dispose())
        t.mock.method(h.ctx.core, 'replyOf', async () => scenario.reply)
        let dispatched = false
        const route = function* (options) {
            const sessionId = String(options.sessionId)
            if (sessionId === `main-${scenario.name}` && !dispatched) {
                dispatched = true
                yield* toolCall('call-dispatch', 'assistant_task_dispatch', { workspaceId: String(project.id), title: scenario.name, instructions: '执行任务' })
            } else if (sessionId.startsWith('session-task-')) yield* text('执行已结束')
            else yield* text('好')
        }
        h.adapter.scripts.push(...Array.from({ length: 10 }, () => route))
        main.followup(createUserMessage({ content: [{ type: 'text', text: '派任务' }], source: { kind: 'user' } }))
        const taskId = taskIdOf(`main-${scenario.name}`, 'call-dispatch')
        await waitFor(async () => (await h.userMessages(`main-${scenario.name}`)).some(message => message.source?.kind === TASK_SOURCE), `${scenario.name} 回报`)
        const taskSession = `session-${taskId}`
        const stored = h.ctx.storageDomain.get('galatea_project_tasks').table('tasks').get(taskId)
        assert.equal(stored.state, 'reported', '跑完但没交报告，不记成失败重试')
        assert.equal(stored.rounds.length, 1)
        assert.equal(stored.rounds[0].report.outcome, 'completed')
        assert.equal(stored.rounds[0].report.replyKind, scenario.name === 'open' ? 'unavailable' : scenario.name)
        assert.equal(stored.rounds[0].report.text, scenario.reply.notice ?? '', '不回读事件原稿交报告')
        const internal = errors.filter(item => item.kind === 'core/internal')
        assert.equal(internal.length, scenario.name === 'open' ? 1 : 0)
        if (scenario.name === 'open') {
            assert.equal(stored.rounds[0].report.replyWasOpen, true)
            assert.equal(internal[0].sessionId, taskSession)
            assert.deepEqual(internal[0].data, { taskId, round: 1, turn: stored.rounds[0].report.turn })
            assert.match(internal[0].text, /第 1 轮已结束，但核心回复仍标为 open，按 unavailable 处理/)
        }
        const reportMessage = (await h.userMessages(`main-${scenario.name}`)).find(message => message.source?.kind === TASK_SOURCE)
        assert.ok(reportMessage)
        assert.ok(reportMessage.content[0].text.includes(scenario.noticeText))
        assert.doesNotMatch(reportMessage.content[0].text, /执行已结束|做完了|本轮没有正常结束/, '无报告通知不夹带原稿、不宣称做完或失败')
        assert.ok(errors.some(item => item.kind === scenario.reportKind && item.text.includes(taskId) && item.text.includes('第 1 轮')))
        assert.equal(h.adapter.requests.filter(request => String(request.sessionId) === taskSession).length, 1, '这一轮结束后没有重试任务会话')
    }
})
