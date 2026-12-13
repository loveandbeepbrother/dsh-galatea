import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { apply, Config, REFLECTION_FACT } from '../index.js'
import { TASK_SOURCE, noticeText, progressText, redirectText, requestText, reviseText, roundOutcome, roundResult, taskIdOf, taskIdOfSession } from '../tasks.js'
import { defaultReply } from '../../framework/core/outcome.js'
import { createTools } from '../../framework/core/tools.js'
import { createSettings } from '../../framework/core/settings.js'
import { createExecutors } from '../../framework/core/executors.js'
import { createHooks } from '../../framework/core/hooks.js'
import { createReplies } from '../../framework/core/replies.js'

import { harness, sleep } from './tasks-harness.mjs'
import { RESOURCE_TRUE, registerResource, resourceReports } from './project-resources-harness.mjs'

const MAIN = 'session-main'

const SAMPLE_TASK = { taskId: 'task-sample', title: '样本任务', directory: 'sample-directory', instructions: '整理样本', deliverables: [], overviewFile: '项目概述.md' }
for (const [name, format] of [
    ['委派', enabled => requestText(SAMPLE_TASK, enabled)],
    ['返修', enabled => reviseText(SAMPLE_TASK, 2, '样本反馈', enabled)],
    ['改派', enabled => redirectText(SAMPLE_TASK, 2, '样本要求', enabled)],
]) {
    for (const enabled of [true, false]) {
        test(`${name}在便签服务${enabled ? '在' : '不在'}时使用对应的完成约定`, () => {
            const formatted = format(enabled)
            assert.doesNotMatch(formatted, /更新项目概述|当前状态、已完成、下一步、待用户决定的事项/, '不再叫执行者把进度写进概述')
            if (enabled) assert.match(formatted, /完成后把进度和下一步记进本项目的便签本，在项目的 git 仓库提交改动。/)
            else {
                assert.doesNotMatch(formatted, /便签本/)
                assert.match(formatted, /在项目的 git 仓库提交改动。/)
            }
        })
    }
}

for (const [name, notes] of [['未装', undefined], ['空服务', null], ['缺少函数', { projectBook: 'not-a-function' }]]) {
    test(`便签${name}时开头仍交代怎样回报和未收工作树，委派不要求概述记进度`, async (t) => {
        const h = await harness()
        t.after(h.dispose)
        const get = h.ctx.get
        t.mock.method(h.ctx, 'get', key => key === 'notes' ? notes : get(key))
        h.roles.set('sample-worker', 'worker')
        const expected = '收到“【项目任务】”或“【返修要求】”时，你就是该项目里的执行者：照要求做完，这一轮最后的那段文字作为报告交回发起会话验收。'
            + '报告完整写在最后一段，不要写“见上”；报告是给验收者做判断用的，先写结论，再写撑起结论的几步论证，每步给最关键的一处依据；不改变结论的细节不写，过程、全量数据和证据写进文件并在报告里给路径。'
            + '要当判断依据的报告，执行方不是 GPT 的，交回前照《复核与探索模板》第五节“报告复核兼反审”派独立 GPT 复核兼反审，按意见改一轮再交，报告末尾附一句审核结论。'
            + '交回时写明自己开过、还没收的工作树。'
        assert.equal(await h.segments.get('project-tasks').text({ sessionId: 'sample-worker' }), expected)
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本任务', instructions: '整理样本' })
        const delivered = h.agents.get(task.sessionId).inbox[0].content[0].text
        assert.doesNotMatch(delivered, /便签本|更新项目概述|当前状态、已完成、下一步、待用户决定的事项/, '服务不可用时只保留 git 提交约定')
        assert.match(delivered, /- 在项目的 git 仓库提交改动。/)
        assert.equal((await h.call('assistant_project_list', {})).projects[0].notesBook, null, '每个项目显式带 null，而不是缺字段')
        assert.deepEqual(h.reports, [])
    })
}

test('委派和列表调用时才取便签服务，后装与替换立即生效且不增加任务字段', async (t) => {
    const h = await harness()
    t.after(h.dispose)
    const get = h.ctx.get
    let notes
    t.mock.method(h.ctx, 'get', key => key === 'notes' ? notes : get(key))
    // development_fake：服务替身只用于单元测试热替换；本名一致性另挂真实记忆模块验证。
    notes = { projectBook: id => `sample-first-${id}` }
    const first = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本甲', instructions: '整理样本' })
    const record = h.records.get(first.taskId)
    assert.match(record.rounds[0].request.text, /便签本/, '插件启动后装的便签服务也影响委派')
    assert.equal((await h.call('assistant_project_list', {})).projects[0].notesBook, 'sample-first-ws-1')
    notes = { projectBook: id => `sample-second-${id}` }
    assert.equal((await h.call('assistant_project_list', {})).projects[0].notesBook, 'sample-second-ws-1', '列表不缓存启动时的服务')
    notes = undefined
    const second = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本乙', instructions: '整理样本' })
    assert.doesNotMatch(h.records.get(second.taskId).rounds[0].request.text, /便签本|更新项目概述/)
    assert.deepEqual(Object.keys(h.records.get(second.taskId)).sort(), Object.keys(record).sort(), '服务存在与否不改变任务记录结构')
    assert.equal((await h.call('assistant_project_list', {})).projects[0].notesBook, null)
    assert.match(h.tools.get('assistant_project_list').description, /notesBook[\s\S]*assistant_notes_search[\s\S]*assistant_notes_read/)
})
test('派活接受菜单里的 openai-codex 项，按选中模型取推理强度并保留理由', async t => {
    {
        const h = await harness()
        t.after(h.dispose)
        t.mock.method(h.ctx.core.effort, 'pick', async (_id, selection) => {
            assert.deepEqual(selection, { provider: 'openai-codex', model: 'sample-sol' })
            return 'high'
        })
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本', instructions: '整理', model: 'openai-codex/sample-sol', modelReason: '样本测试' })
        assert.deepEqual(h.agents.get(task.sessionId).selected, { provider: 'openai-codex', model: 'sample-sol', reasoningEffort: 'high' })
        assert.deepEqual(h.records.get(task.taskId).model, { provider: 'openai-codex', model: 'sample-sol', reason: '样本测试' })
    }

    // 可选默认：显式菜单模型无需理由，仍校验菜单、选择模型和推理强度
    {
        const h = await harness({ config: { defaultModel: '' } })
        t.after(h.dispose)
        const args = { workspaceId: 'ws-1', title: '样本', instructions: '整理' }
        await assert.rejects(h.call('assistant_task_dispatch', { ...args, model: 'missing/model' }), /模型不在菜单里/)
        assert.equal(h.records.size, 0)
        const task = await h.call('assistant_task_dispatch', { ...args, model: 'demo/demo-model' })
        assert.deepEqual(h.records.get(task.taskId).model, { provider: 'demo', model: 'demo-model' })
        assert.deepEqual(h.agents.get(task.sessionId).selected, { provider: 'demo', model: 'demo-model', reasoningEffort: 'high' })
        const reasoned = await h.call('assistant_task_dispatch', { ...args, model: 'demo/demo-model', modelReason: '说明用途' })
        assert.equal(h.records.get(reasoned.taskId).model.reason, '说明用途')
    }
})

test('不在菜单里的项被拒并列出截短选项，不创建任务', async t => {
    const h = await harness()
    t.after(h.dispose)
    t.mock.method(h.ctx.get('sessionController'), 'modelCatalog', async () => ({ groups: [{ id: 'openai-codex', models: Array.from({ length: 30 }, (_, i) => ({ id: `sample-${i}` })) }] }))
    await assert.rejects(h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本', instructions: '整理', model: 'missing/model', modelReason: '样本' }), error => {
        assert.match(error.message, /菜单[\s\S]*openai-codex\/sample-0/)
        assert.doesNotMatch(error.message, /sample-29/)
        assert.match(error.message, /…/)
        return true
    })
    assert.equal(h.records.size, 0)
})

test('项目级默认用于新任务和新项目会话；偏离项目默认必须给理由', async t => {
    {
        const h = await harness()
        t.after(h.dispose)
        const by = { kind: 'session', sessionId: MAIN, role: 'hub' }
        await h.ctx.core.settings.execute({ action: 'set', scope: 'project', id: 'ws-1', name: 'project-tasks.model', value: 'openai-codex/sample-sol' }, by)
        const args = { workspaceId: 'ws-1', title: '样本', instructions: '整理' }
        const task = await h.call('assistant_task_dispatch', args)
        assert.deepEqual(h.records.get(task.taskId).model, { provider: 'openai-codex', model: 'sample-sol' })
        const project = await h.call('assistant_project_create', { name: '示例书', directory: tmpdir() })
        assert.deepEqual(h.agents.get(project.projectSession.sessionId).selected, { provider: 'openai-codex', model: 'sample-sol' })
        await assert.rejects(h.call('assistant_task_dispatch', { ...args, model: 'agent-sdk/opus' }), /modelReason/)
        await assert.rejects(h.ctx.core.settings.execute({ action: 'set', scope: 'session', id: MAIN, name: 'project-tasks.model', value: 'agent-sdk/opus' }, by), /不允许/)
        await h.ctx.core.settings.execute({ action: 'clear', scope: 'project', id: 'ws-1', name: 'project-tasks.model' }, by)
        const fallback = await h.call('assistant_task_dispatch', args)
        assert.deepEqual(h.records.get(fallback.taskId).model, { provider: 'agent-sdk', model: 'opus' })
    }

    // 派任务选的不是默认模型：要写 modelReason，不写就拒；写了照派，理由记进任务
    {
        const h = await harness()
        t.after(h.dispose)
        await assert.rejects(
            () => h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色', model: 'agent-sdk/sonnet' }),
            /modelReason/,
        )
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色', model: 'agent-sdk/sonnet', modelReason: '只是排版，示例理由' })
        const record = await h.call('assistant_task_status', { taskId: task.taskId })
        assert.deepEqual(record.model, { provider: 'agent-sdk', model: 'sonnet', reason: '只是排版，示例理由' })
        const plain = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '校对样本文档', instructions: '按大纲校对' })
        assert.deepEqual((await h.call('assistant_task_status', { taskId: plain.taskId })).model, { provider: 'agent-sdk', model: 'opus' }, '默认模型不用写理由，也不记')
    }

    // 项目没设模型：新任务选插件默认，也能显式指定菜单项
    {
        const h = await harness({ config: { defaultModel: 'agent-sdk/opus' } })
        t.after(h.dispose)
        const tool = h.tools.get('assistant_task_dispatch')
        const exec = { agent: h.main, callId: 'call-default', signal: new AbortController().signal }
        const args = { workspaceId: 'ws-1', title: '整理笔记', instructions: '把这周的笔记按主题归类', deliverables: ['归类后的笔记'] }
        const first = JSON.parse(await tool.execute(args, exec))
        assert.equal(first.state, 'running')
        assert.deepEqual(h.agents.get(first.sessionId).selected, { provider: 'agent-sdk', model: 'opus' }, '选插件默认')
        const explicit = JSON.parse(await tool.execute({ ...args, model: 'agent-sdk/opus' }, { ...exec, callId: 'call-default-2' }))
        assert.deepEqual(h.agents.get(explicit.sessionId).selected, { provider: 'agent-sdk', model: 'opus' })
    }
})

test('旧配置启动明确拒绝并说明迁移方法', () => {
    for (const legacy of [
        { provider: 'agent-sdk', models: ['opus'], defaultModel: 'opus' },
        { provider: 'agent-sdk', defaultModel: 'agent-sdk/opus' },
        { models: [], defaultModel: 'agent-sdk/opus' },
        { defaultModel: 'opus' },
        { defaultModel: ' ' },
        { defaultModel: '/opus' },
        { defaultModel: 'agent-sdk/' },
        { provider: '' },
        { models: [] },
    ]) {
        assert.throws(() => apply({}, new Config(legacy)), error => {
            assert.match(error.message, /删除 provider、models[\s\S]*defaultModel[\s\S]*<provider>\/<model>[\s\S]*agent-sdk\/opus/)
            assert.doesNotMatch(error.message, /此项必须配置/)
            return true
        })
    }
})

test('可选默认：不选模型时派活记 null，项目设置只在选中时登记待换', async t => {
    for (const config of [{}, { defaultModel: '' }]) {
        assert.equal(new Config(config).defaultModel, '')
        const h = await harness({ config: { defaultModel: undefined, ...config } })
        t.after(h.dispose)
        t.mock.method(h.ctx.get('sessionController'), 'modelCatalog', () => assert.fail('没有选模型时不需要菜单'))
        t.mock.method(h.ctx.core.effort, 'pick', () => assert.fail('没有选模型时不需要推理强度'))
        assert.deepEqual(await h.ctx.core.settings.resolveProject('ws-1', 'project-tasks.model'), { value: null, source: 'default' })
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本', instructions: '整理' })
        assert.equal(h.records.get(task.taskId).model, null)
        assert.equal(h.agents.get(task.sessionId).selected, null)
        assert.equal(h.agents.get(task.sessionId).inbox.length, 1, '仍正常派出任务')
    }

    // 长期会话与项目设置使用独立夹具，允许查询显式模型。
    const h = await harness({ config: { defaultModel: '' } })
    t.after(h.dispose)
    const project = await h.call('assistant_project_create', { name: '示例书', directory: tmpdir() })
    assert.equal(h.agents.get(project.projectSession.sessionId).selected, null)
    const scheduled = []
    const cancelled = []
    t.mock.method(h.ctx.core.models, 'cancelNext', async (...args) => { cancelled.push(args); return { cleared: false } })
    t.mock.method(h.ctx.core.models, 'scheduleNext', async (...args) => { scheduled.push(args) })
    const by = { kind: 'session', sessionId: MAIN, role: 'hub' }
    const setting = { scope: 'project', id: 'ws-1', name: 'project-tasks.model' }
    await h.ctx.core.settings.execute({ ...setting, action: 'set', value: 'openai-codex/sample-sol' }, by)
    await sleep(0)
    assert.equal(scheduled.length, 1)
    assert.equal(scheduled[0][1], 'openai-codex/sample-sol')
    const args = { workspaceId: 'ws-1', title: '样本', instructions: '整理' }
    const task = await h.call('assistant_task_dispatch', args)
    assert.deepEqual(h.records.get(task.taskId).model, { provider: 'openai-codex', model: 'sample-sol' })
    await assert.rejects(h.call('assistant_task_dispatch', { ...args, model: 'agent-sdk/opus' }), /modelReason/)
    await h.ctx.core.settings.execute({ ...setting, action: 'clear' }, by)
    await sleep(0)
    assert.equal(scheduled.length, 1, '没有插件默认时，清除不增加待换登记')
    assert.deepEqual(cancelled, [[project.projectSession.sessionId, { source: 'project-tasks.model:ws-1', by: { kind: 'program', plugin: 'project-tasks-framework' } }]], '清除只请求撤销本项目来源')
    assert.deepEqual(await h.ctx.core.settings.resolveProject('ws-1', 'project-tasks.model'), { value: null, source: 'default' })
    const fallback = await h.call('assistant_task_dispatch', args)
    assert.equal(h.records.get(fallback.taskId).model, null)
    assert.equal(h.agents.get(fallback.sessionId).selected, null)
    assert.deepEqual(h.reports, [])
})

test('改派：进行中的一轮被中止，新要求等它结束再发，下一轮照常回报', async (t) => {
    const h = await harness()
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '写全本大纲' })
    const worker = h.agents.get(task.sessionId)
    h.startTurn(task.sessionId)
    const redirected = await h.call('assistant_task_review', { taskId: task.taskId, decision: 'revise', feedback: '只交两样，不写全本' })
    assert.equal(redirected.state, 'running')
    assert.equal(redirected.round, 2)
    assert.equal(worker.cancels, 1)
    assert.equal(worker.inbox.length, 0, '被中止的回合结束前不发')

    await h.finishTurn(task.sessionId, '写到一半', 'cancelled')
    assert.equal(h.toMain().length, 0, '被中止的一轮不回报')
    assert.equal(worker.inbox.length, 1)
    assert.match(worker.inbox[0].content[0].text, /进行中改了要求[\s\S]*git status[\s\S]*只交两样/)

    await h.finishTurn(task.sessionId, '两样交了')
    assert.equal(h.toMain().length, 1)
    assert.equal(h.toMain()[0].key, `${task.taskId}-r2`)
    const view = await h.call('assistant_task_status', { taskId: task.taskId, rounds: 'all' })
    assert.equal(view.rounds[0].report, null)
    assert.equal(view.rounds[0].review.interrupted, true)
    assert.equal(view.rounds[1].report.text, '两样交了')
})

test('内存守护接续遭拒后由守护重试，原会话下一轮只交一份报告', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let refused = false
    const received = []
    const h = await harness({ place: (to, message) => {
        if (to === MAIN || message.source.round !== 2) return
        received.push({ to, id: message.id, text: message.text })
        if (!refused) {
            refused = true
            return { status: 'unavailable', reason: '样本会话拒收' }
        }
    } })
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色', instructions: '润色样本文档' })
    const worker = h.agents.get(task.sessionId)
    h.startTurn(task.sessionId)
    worker.status = 'running'
    t.mock.method(worker, 'cancel', () => {
        worker.status = 'idle'
        h.endTurn(task.sessionId, '润色到一半', 'cancelled')
    })
    await h.provided.assistantProjectTasks.pauseForMemory(task.taskId)
    t.mock.timers.tick(500)
    await new Promise(resolve => setImmediate(resolve))

    const paused = await h.call('assistant_task_status', { taskId: task.taskId })
    assert.equal(paused.state, 'paused')
    assert.equal(paused.rounds[0].report, null)
    assert.equal(paused.rounds[0].review, null)
    assert.equal(h.toMain().length, 0)

    const resume = () => h.provided.assistantProjectTasks.resumeForMemory(task.taskId, '请接着润色后半部分')
    await resume()
    t.mock.timers.tick(60_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(worker.inbox.length, 0, '任务自己的定时核对没有补投接续要求')
    assert.equal(received.length, 1)
    assert.equal(h.toMain().length, 0)
    await resume()
    await resume()
    assert.equal(received.length, 2)
    assert.deepEqual(received[1], received[0], '重试沿用原请求编号和内容')
    assert.equal(worker.inbox.length, 1)
    assert.equal(received[1].to, task.sessionId)
    assert.match(received[1].text, /请接着润色后半部分/)

    h.endTurn(task.sessionId, '样本文档润色完成')
    t.mock.timers.tick(500)
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(5_000)
    await new Promise(resolve => setImmediate(resolve))

    const done = await h.call('assistant_task_status', { taskId: task.taskId, rounds: 'all' })
    assert.equal(done.state, 'reported')
    assert.equal(done.rounds[0].report, null)
    assert.equal(done.rounds[0].review, null)
    assert.equal(done.rounds[1].report.text, '样本文档润色完成')
    await resume()
    assert.equal(received.length, 2)
    assert.equal(h.toMain().length, 1)
    assert.match(h.toMain()[0].text, /第 2 轮已结束[\s\S]*样本文档润色完成/)
})

test('任务编号由发起会话与调用编号决定；任务会话可反查任务', () => {
    const id = taskIdOf('s', 'c')
    assert.match(id, /^task-[0-9a-f]{24}$/)
    assert.equal(taskIdOf('s', 'c'), id)
    assert.equal(taskIdOfSession(`session-${id}`), id)
    assert.equal(taskIdOfSession('session-abc'), undefined)
})

test('roundOutcome：类别映射、未结束与请求缺失', async () => {
    {
        const events = [
            { type: 'turn/start', seq: 1, data: { turn: 1 } },
            { type: 'user/message', seq: 2, data: { id: 'r1' } },
            { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
        ]
        for (const [reply, text, kind] of [
            [{ kind: 'reply', text: '正文' }, '正文', 'reply'],
            [{ kind: 'withheld', notice: '检查说明' }, '检查说明', 'withheld'],
            [{ kind: 'silent' }, '', 'silent'],
            [{ kind: 'wait' }, '', 'wait'],
            [{ kind: 'unavailable', cause: 'record-missing' }, '', 'unavailable'],
            [{ kind: 'open' }, '', 'unavailable'],
        ]) {
            let replyReads = 0
            const result = await roundOutcome(events, 'r1', async turn => {
                replyReads += 1
                assert.equal(turn, 1, '只读请求所在的已结束轮')
                return reply
            })
            assert.equal(replyReads, 1)
            assert.equal(result.outcome, 'completed', '回复类别不改写结束原因')
            assert.equal(result.text, text)
            assert.equal(result.replyKind, kind)
            assert.equal(result.replyWasOpen, reply.kind === 'open' ? true : undefined)
            assert.equal(roundResult(result.outcome, result.replyKind), kind === 'reply' ? 'done' : 'no-report')
        }
        let calls = 0
        const pending = events.slice(0, 2)
        assert.equal(await roundOutcome(pending, 'r1', async () => { calls += 1 }), null)
        assert.equal(await roundOutcome(events, 'missing', async () => { calls += 1 }), null)
        assert.equal(calls, 0)
    }

    // roundResult：结束原因与回复类别统一判定
    {
        for (const kind of ['reply', 'silent', 'wait', 'withheld', 'unavailable', 'open']) {
            assert.equal(roundResult('completed', kind), kind === 'reply' ? 'done' : 'no-report')
        }
        assert.equal(roundResult('completed'), 'done', '旧报告缺字段时按 reply')
        for (const outcome of ['max-tokens', 'error', 'interrupted']) assert.equal(roundResult(outcome, 'reply'), 'failed')
    }
})

test('noticeText：done、三种 no-report 原因、failed 与 max-tokens 正文', () => {
    const task = { title: 'T', taskId: 'task-1', workspaceTitle: 'P' }
    const format = report => noticeText(task, { round: 1, report }, { reportChars: 5 })
    assert.match(format({ outcome: 'completed', replyKind: 'reply', text: '报告' }), /已结束[\s\S]*执行报告：[\s\S]*报告/)
    assert.match(format({ outcome: 'completed', replyKind: 'withheld', text: '核心说明' }), /跑完了，但没有交出报告：没有通过检查[\s\S]*核心说明/)
    assert.match(format({ outcome: 'completed', replyKind: 'silent', text: '' }), /跑完了，但没有交出报告：只写了标记/)
    assert.match(format({ outcome: 'completed', replyKind: 'wait', text: '' }), /跑完了，但没有交出报告：只写了标记/)
    assert.match(format({ outcome: 'completed', replyKind: 'unavailable', text: '' }), /跑完了，但没有交出报告：回复记录不全，取不到报告/)
    assert.match(format({ outcome: 'error', replyKind: 'reply', text: '失败' }), /本轮没有正常结束：error/)
    const truncated = format({ outcome: 'max-tokens', replyKind: 'reply', text: 'x'.repeat(20) })
    assert.match(truncated, /本轮没有正常结束：max-tokens/)
    assert.match(truncated, /xxxxx\n（报告共 20 字/)
})

test('派发：在项目下建会话、登记成 worker（标签 task）、命名、选模型，经核心交给委派（本插件说的、回复不外发）；同一调用重试不重复派出', async (t) => {
    const h = await harness()
    t.after(h.dispose)
    const tool = h.tools.get('assistant_task_dispatch')
    const exec = { agent: h.main, callId: 'call-x', signal: new AbortController().signal }
    const args = { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色样本文档', deliverables: ['样本文档新稿'] }
    const first = JSON.parse(await tool.execute(args, exec))
    const again = JSON.parse(await tool.execute(args, exec))
    assert.equal(again.taskId, first.taskId)
    assert.equal(first.state, 'running')
    assert.equal(first.roundSent, true)
    const agent = h.agents.get(first.sessionId)
    assert.deepEqual(agent.selected, { provider: 'agent-sdk', model: 'opus' })
    assert.deepEqual(h.renamed, [{ sessionId: first.sessionId, title: '任务·润色样本文档' }])
    assert.equal(agent.inbox.length, 1, '只交给一次')
    assert.equal(agent.inbox[0].source.kind, 'galatea-task')
    assert.deepEqual(agent.inbox[0].source.speaker, { kind: 'program', plugin: 'project-tasks-framework' })
    assert.deepEqual(agent.inbox[0].source.reply, { to: 'none' }, '任务会话的回复不往外发')
    // 委派不再叫任务会话往项目概述里写进度（进度记在项目的便签本；这里没装便签服务，只留提交那句）。
    assert.match(agent.inbox[0].content[0].text, /按大纲润色样本文档[\s\S]*样本文档新稿[\s\S]*- 在项目的 git 仓库提交改动。/)
    assert.doesNotMatch(agent.inbox[0].content[0].text, /项目概述/)
    assert.equal(h.delivered[0].link, first.taskId)
    assert.deepEqual(h.assigned.map(item => [item.sessionId, item.role, item.label]), [[first.sessionId, 'worker', 'task']])
    assert.deepEqual(h.assigned[0].by, { kind: 'program', plugin: 'project-tasks-framework' })
})

test('回报：经核心放进中枢（不写回复去向，出口按中枢的规则发）；返修回到同一会话，下一轮再回报；接受后结束', async t => {
    {
        const h = await harness()
        t.after(h.dispose)
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
        await assert.rejects(h.call('assistant_task_review', { taskId: task.taskId, decision: 'accept' }), /还没有结束/)

        await h.finishTurn(task.sessionId, '第一版完成，提交 abc123')
        assert.equal(h.toMain().length, 1)
        assert.equal(h.toMain()[0].key, `${task.taskId}-r1`)
        assert.match(h.toMain()[0].text, /项目任务回报[\s\S]*第一版完成，提交 abc123/)
        assert.equal(h.toMain()[0].reply, undefined, '回复去向不写')
        assert.deepEqual(h.toMain()[0].speaker, { kind: 'program', plugin: 'project-tasks-framework' })
        assert.equal(h.main.inbox[0].id, h.toMain()[0].id, '用记下的消息编号放进去')
        const reported = await h.call('assistant_task_status', { taskId: task.taskId })
        assert.equal(reported.state, 'reported')
        assert.equal(reported.rounds[0].noticeVia, 'session')
        assert.equal(reported.rounds[0].noticeDelivered, true)

        await h.call('assistant_task_review', { taskId: task.taskId, decision: 'revise', feedback: '格式不对' })
        const agent = h.agents.get(task.sessionId)
        assert.match(agent.inbox[0].content[0].text, /返修要求[\s\S]*格式不对/)
        await h.finishTurn(task.sessionId, '格式已调整')
        assert.equal(h.toMain().length, 2)
        assert.equal(h.toMain()[1].key, `${task.taskId}-r2`)

        const verdict = { taskId: task.taskId, decision: 'accept', feedback: '可以' }
        await assert.rejects(h.call('assistant_task_review', verdict, h.main, ''), /缺少工具调用编号/)
        assert.equal(h.records.get(task.taskId).state, 'reported')
        const accept = () => h.call('assistant_task_review', verdict, h.main, 'sample-accept')
        let held = true
        t.mock.method(h.ctx.core.drain, 'hasPendingHeld', id => id === task.sessionId && held)
        const deferred = await accept()
        assert.equal(deferred.state, 'accepted')
        assert.equal(deferred.archive.reason, 'pending-input', '已交给排空的等待结局还没进模型')
        held = false
        const outcome = { id: 'sample-outcome', source: { kind: 'wait-ended', deliveryKey: 'sample-wait' } }
        for (const queue of [agent.inbox.nextTurn, agent.inbox.nextStep]) {
            queue.push(outcome)
            assert.equal((await accept()).archive.reason, 'pending-input', '收件箱里的等待结局还没进模型')
            queue.pop()
        }
        const agentGet = h.ctx.agents.get
        const coldAgent = t.mock.method(h.ctx.agents, 'get', id => id === task.sessionId ? undefined : agentGet(id))
        const disposeObservation = t.mock.fn()
        let values = { inbox: { 'next-turn': [], 'next-step': [outcome] } }
        const observe = t.mock.method(h.ctx.sessionQuery, 'observeSession', async (id, options) => {
            assert.equal(id, task.sessionId)
            assert.equal(options.projectionMode, 'all')
            return { projections: { values }, [Symbol.dispose]: disposeObservation }
        })
        const archiveCold = t.mock.method(h.workspaceRegistry, 'archiveSession')
        try {
            assert.equal((await accept()).archive.reason, 'pending-input', '冷会话持久收件箱里的结局也还没进模型')
            values = {}
            const archive = (await accept()).archive
            assert.equal(archive.status, 'deferred', '冷会话观察成功但没有收件箱投影，不能当空箱归档')
            assert.equal(archive.reason, 'pending-input')
            assert.match(JSON.stringify(archive.detail), /读不出.*收件箱|收件箱.*读不出/)
            assert.equal(archiveCold.mock.callCount(), 0, '读不出收件箱时不调用 Host 归档')
            assert.equal(disposeObservation.mock.callCount(), 2)
        } finally { archiveCold.mock.restore(); observe.mock.restore(); coldAgent.mock.restore() }
        assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [])
        agent.inbox.nextStep.push({ id: 'sample-notice', source: { kind: 'schedule', form: 'notice' } })
        const accepted = await accept()
        agent.inbox.nextStep.pop()
        assert.equal(accepted.state, 'accepted')
        assert.deepEqual(accepted.archive, { status: 'archived', alreadyArchived: false, note: '工作树请看最后一轮回报。' })
        assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [task.sessionId])
        const full = await h.call('assistant_task_status', { taskId: task.taskId, rounds: 'all' })
        assert.equal(full.rounds[0].review.decision, 'revise')
        assert.equal(full.rounds[1].report.text, '格式已调整')
        assert.equal(full.rounds[1].review.decision, 'accept')

        let failUnarchive = true
        const unarchive = h.workspaceRegistry.unarchiveSession.bind(h.workspaceRegistry)
        const unarchiveCall = t.mock.method(h.workspaceRegistry, 'unarchiveSession', async id => {
            assert.equal(id, task.sessionId)
            assert.equal(h.records.get(task.taskId).state, 'accepted')
            assert.equal(h.records.get(task.taskId).rounds.length, 2, '取消归档先于保存新一轮')
            assert.deepEqual(agent.inbox, [], '取消归档先于派发')
            if (failUnarchive) throw new Error('样本 Host 故障')
            await unarchive(id)
        })
        const revise = { taskId: task.taskId, decision: 'revise', feedback: '补上样本附录' }
        const beforeFailure = structuredClone(h.records.get(task.taskId))
        await assert.rejects(h.call('assistant_task_review', revise), /取消归档失败.*样本 Host 故障/)
        assert.deepEqual(h.records.get(task.taskId), beforeFailure)
        assert.deepEqual(agent.inbox, [])
        failUnarchive = false
        const revised = await h.call('assistant_task_review', revise)
        assert.equal(unarchiveCall.mock.callCount(), 2)
        assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [])
        assert.equal(revised.round, 3)
        assert.equal(revised.roundSent, true)
        assert.match(agent.inbox[0].content[0].text, /补上样本附录/)
        await h.finishTurn(task.sessionId, '样本附录已补上')
        const oldRegistry = h.workspaceRegistry
        const newRegistry = { ...oldRegistry, archivedSessionIds: [...oldRegistry.archivedSessionIds] }
        const oldArchive = t.mock.method(oldRegistry, 'archiveSession')
        const newArchive = t.mock.method(newRegistry, 'archiveSession')
        let currentRegistry = oldRegistry
        const get = h.ctx.get
        t.mock.method(h.ctx, 'get', name => name === 'workspaceRegistry' ? currentRegistry : get(name))
        t.mock.method(h.ctx.agents, 'get', id => id === task.sessionId ? undefined : agentGet(id))
        t.mock.method(h.ctx.sessionQuery, 'observeSession', async id => {
            assert.equal(id, task.sessionId)
            return {
                projections: { values: { inbox: { 'next-turn': [], 'next-step': [] } } },
                [Symbol.dispose]() { currentRegistry = newRegistry },
            }
        })
        assert.equal((await h.call('assistant_task_review', { taskId: task.taskId, decision: 'accept' })).archive.status, 'archived')
        assert.equal(oldArchive.mock.callCount(), 0, '读完冷会话收件箱后不用旧登记表调 Host')
        assert.deepEqual(newArchive.mock.calls.map(item => item.arguments), [[task.sessionId]])
        assert.deepEqual(newRegistry.archivedSessionIds, [task.sessionId])
    }

    for (const [caseName, reason, detail] of [
        ['后台任务（缺 busy）', 'activity', { background: 2, lastOutputAt: null }],
        ['云上还在运行', 'unsettled-waits', [{ id: 'wait-sample', kind: 'cloud-run', ref: 'run-sample', state: 'waiting' }]],
        ['结局还没交回', 'unsettled-waits', [{ id: 'wait-sample', kind: 'cloud-run', ref: 'run-sample', state: 'ended' }]],
        ['活动未知、Host 拒绝', 'session-active', { prompt: true, background: 1 }],
        ['活动未知、Host 故障', 'archive-error', '样本登记接口故障'],
    ]) {
        await t.test(caseName, async t => {
            const h = await harness()
            t.after(h.dispose)
            const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本任务', instructions: '整理样本' })
            await h.finishTurn(task.sessionId, '样本报告')
            h.ctx.core.executors = { ...h.registry, activity: async id => {
                assert.equal(id, task.sessionId)
                return reason === 'activity' ? detail : reason === 'unsettled-waits' ? { background: 0 } : null
            } }
            const waitCall = t.mock.method(h.ctx.core.waits, 'unsettled', who => {
                assert.deepEqual(who, { kind: 'session', sessionId: task.sessionId })
                return reason === 'unsettled-waits' ? detail : []
            })
            const archiveCall = t.mock.method(h.workspaceRegistry, 'archiveSession', async (...args) => {
                assert.deepEqual(args, [task.sessionId])
                if (reason === 'session-active') throw Object.assign(new Error('样本拒绝'), { rpcError: { code: 'workspace/session-active', details: detail } })
                throw new Error(detail)
            })
            const accept = () => h.call('assistant_task_review', { taskId: task.taskId, decision: 'accept' }, h.main, 'sample-accept')
            const accepted = await accept()
            assert.equal(accepted.state, 'accepted')
            assert.deepEqual(accepted.archive, { status: reason === 'archive-error' ? 'failed' : 'deferred', reason, detail, note: '工作树请看最后一轮回报。' })
            assert.equal(waitCall.mock.callCount(), reason === 'activity' ? 0 : 1)
            assert.equal(archiveCall.mock.callCount(), ['session-active', 'archive-error'].includes(reason) ? 1 : 0)
            assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [])
            assert.deepEqual(h.reports.map(item => item.kind), reason === 'archive-error' ? ['project-tasks/unarchived'] : [])
            if (reason === 'archive-error') {
                const get = h.ctx.get
                t.mock.method(h.ctx, 'get', name => {
                    if (name === 'workspaceRegistry') throw new Error('样本登记表读取失败')
                    return get(name)
                })
                const retry = (await accept()).archive
                assert.equal(retry.status, 'failed', '验收取登记表抛错仍按失败处理')
                assert.equal(retry.detail, '样本登记表读取失败')
                assert.equal(h.reports.at(-1).kind, 'project-tasks/unarchived')
                assert.equal(h.reports.at(-1).data.detail, retry.detail)
                assert.equal(archiveCall.mock.callCount(), 1, '登记表读取失败没有交给 Host')
            }
            if (reason === 'activity') {
                const unarchive = t.mock.method(h.workspaceRegistry, 'unarchiveSession')
                const revised = await h.call('assistant_task_review', { taskId: task.taskId, decision: 'revise', feedback: '换一个样本' })
                assert.equal(unarchive.mock.callCount(), 0)
                assert.equal(revised.round, 2)
                assert.equal(revised.roundSent, true)
            }
        })
    }

    // 回报：没有正常结束的一轮照样交回中枢
    {
        const h = await harness()
        t.after(h.dispose)
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
        await h.finishTurn(task.sessionId, '完成', 'error')
        assert.equal(h.main.inbox.length, 1)
        assert.equal(h.main.inbox[0].source.kind, 'galatea-task')
        assert.match(h.main.inbox[0].content[0].text, /没有正常结束：error/)
        const view = await h.call('assistant_task_status', { taskId: task.taskId })
        assert.equal(view.rounds[0].noticeVia, 'session')
        assert.equal(view.rounds[0].noticeDelivered, true)
    }
})

test('终态归档跳过可舍弃的参考通知，等待箱内或排空暂存中的静默作业结果', async t => {
    const h = await harness()
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本任务', instructions: '整理样本' })
    await h.finishTurn(task.sessionId, '样本报告')
    const accept = () => h.call('assistant_task_review', { taskId: task.taskId, decision: 'accept' }, h.main, 'sample-accept-job')
    const { nextTurn, nextStep } = h.agents.get(task.sessionId).inbox
    nextTurn.push({ source: { kind: 'working-directory' } })
    nextStep.push({ source: { kind: 'user-approval' } }, { source: { kind: 'plan-mode', form: 'notice' } })
    const job = { id: 'sample-job', source: { kind: 'tool-jobs', form: 'notice' } }
    nextStep.push(job)

    const queued = await accept()
    assert.equal(queued.state, 'accepted')
    assert.equal(queued.archive.status, 'deferred')
    assert.equal(queued.archive.reason, 'pending-input')
    assert.deepEqual(queued.archive.detail, { held: false, inbox: true })
    assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [])

    nextStep.pop()
    const held = t.mock.method(h.ctx.core.drain, 'hasPendingHeld', id => id === task.sessionId)
    const stashed = await accept()
    assert.equal(stashed.archive.status, 'deferred')
    assert.equal(stashed.archive.reason, 'pending-input')
    assert.deepEqual(stashed.archive.detail, { held: true, inbox: false })
    assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [])

    held.mock.restore()
    assert.equal((await accept()).archive.status, 'archived')
    assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [task.sessionId])
})

test('回报放不进中枢时报出来、记录停在没送达，重启核对时用同一个消息编号再交，只交一次', async (t) => {
    let refuse = true
    const h = await harness({ reconcileDelayMs: 1_000, place: to => (to === MAIN && refuse ? { status: 'unavailable', reason: '会话取不到' } : undefined) })
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
    await h.finishTurn(task.sessionId, '完成')
    assert.equal(h.main.inbox.length, 0)
    assert.deepEqual(h.reports.map(item => item.kind), ['project-tasks/notice-undelivered'])
    assert.match(h.reports[0].text, /回报没放进发起会话（会话取不到）/)
    const pending = h.records.get(task.taskId).rounds[0].notice
    assert.equal(pending.state, 'sending')
    refuse = false
    await sleep(900)
    assert.equal(h.main.inbox.length, 1)
    assert.equal(h.main.inbox[0].id, pending.messageId)
    assert.equal(h.records.get(task.taskId).rounds[0].notice.state, 'delivered')
})

test('取消：中断进行中的一轮；只有中枢能派任务（任务会话、子代理都不行）', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const h = await harness()
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
    const worker = h.agents.get(task.sessionId)
    await assert.rejects(h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'U', instructions: '再派' }, worker), /只有中枢/)
    // 原生子代理归属中枢，写调用由真实核心包装挡下。
    const sub = { ...h.main, session: { id: 'sample-sub', header: { origin: 'subagent', parentSession: MAIN } } }
    await assert.rejects(h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'V', instructions: '再派' }, sub), { message: '子代理不能调这个写工具（assistant_task_dispatch），请让主会话自己做。' })
    assert.equal(h.records.size, 1, '被拒的派发没有新增任务或任务会话')
    let activityChecks = 0
    h.ctx.core.executors = { ...h.registry, activity: async () => ({ background: 0, busy: activityChecks++ === 0 }) }
    const cancel = worker.cancel
    t.mock.method(worker, 'cancel', () => {
        cancel()
        assert.equal(h.records.get(task.taskId).state, 'running')
        // 在 cancel 写下终态前就收到 turn/end；归档需要排在 cancel 后读状态。
        h.endTurn(task.sessionId, '样本取消', 'canceled')
    })
    let entered, release
    const entering = new Promise(resolve => { entered = resolve })
    const blocking = new Promise(resolve => { release = resolve })
    const archive = h.workspaceRegistry.archiveSession.bind(h.workspaceRegistry)
    t.mock.method(h.workspaceRegistry, 'archiveSession', async id => {
        entered()
        await blocking
        await archive(id)
    })
    const canceled = await h.call('assistant_task_review', { taskId: task.taskId, decision: 'cancel' })
    assert.equal(canceled.state, 'canceled')
    assert.equal(canceled.archive.reason, 'activity')
    assert.equal(worker.cancels, 1)
    try {
        await flushArchive()
        assert.equal(activityChecks, 2, '轮末已开始归档，不等复查定时器')
        await entering
        const get = h.ctx.get
        t.mock.method(h.ctx, 'get', name => {
            if (name === 'workspaceRegistry') throw new Error('样本登记表读取失败')
            return get(name)
        })
        t.mock.timers.tick(30_000) // 首查已经排进同一任务的队列。
    } finally { release() }
    await assert.rejects(h.call('assistant_task_review', { taskId: task.taskId, decision: 'revise', feedback: 'x' }), /已取消/)
    assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [task.sessionId])
    t.mock.timers.tick(270_000) // 末查仍在定时器上，也应撤掉。
    await flushArchive()
    assert.equal(h.ctx.get.mock.calls.filter(item => item.arguments[0] === 'workspaceRegistry').length, 0)
    assert.deepEqual(h.reports, [])
    assert.deepEqual(h.delivered.filter(item => item.source.kind === 'galatea-task-archive'), [])
})

// 独立时钟用例：不产生新的 turn/end，也不用真的等两次复查。
const flushArchive = () => new Promise(resolve => setImmediate(resolve))

test('值班的项目工具只对配置的项目生效，执行时按任务真实项目复核', async t => {
    const h = await harness({ config: { dutyProjects: ['ws-1'] } })
    t.after(h.dispose)
    const dutyId = 'sample-duty'
    const duty = h.makeAgent(dutyId)
    h.roles.set(dutyId, 'duty')
    const actor = h.ctx.core.caller({ agent: duty })
    const opener = () => h.segments.get('project-tasks').text({ sessionId: dutyId })
    assert.match(await opener(), /值班项目编号：ws-1/)
    assert.equal(h.toolMeta.get('assistant_project_create').allow(actor), false)
    for (const tool of ['assistant_task_dispatch', 'assistant_task_review']) {
        assert.equal(h.toolMeta.get(tool).allow(actor), true)
    }
    await assert.rejects(h.call('assistant_project_create', { name: '样本', directory: '.' }, duty), /只有中枢能注册项目/)
    const { workspace } = await h.ctx.get('workspaceController').create({ path: resolve(tmpdir(), 'sample-outside-duty') })
    const args = { workspaceId: workspace.workspaceId, title: '样本任务', instructions: '整理样本' }
    await assert.rejects(h.call('assistant_task_dispatch', args, duty), /不在值班白名单内/)
    assert.deepEqual([...h.records.keys()], [])

    h.roles.set(dutyId, 'hub')
    const outside = await h.call('assistant_task_dispatch', args, duty, 'dispatch-as-hub')
    h.roles.set(dutyId, 'duty')
    await assert.rejects(h.call('assistant_task_dispatch', { ...args, workspaceId: 'ws-1' }, duty, 'dispatch-as-hub'),
        /不在值班白名单内/)
    await assert.rejects(h.call('assistant_task_review', {
        taskId: outside.taskId, decision: 'cancel', workspaceId: 'ws-1',
    }, duty), /不在值班白名单内/)
    assert.equal(h.records.get(outside.taskId).state, 'running')
    assert.equal(h.agents.get(outside.sessionId).cancels, 0)
    assert.equal((await h.call('assistant_task_status', { taskId: outside.taskId }, duty)).taskId, outside.taskId)

    const taskArgs = { ...args, workspaceId: 'ws-1' }
    const task = await h.call('assistant_task_dispatch', taskArgs, duty, 'dispatch-sample')
    assert.equal((await h.call('assistant_task_dispatch', taskArgs, duty, 'dispatch-sample')).taskId, task.taskId)
    assert.equal(h.records.size, 2)
    const verdict = await h.call('assistant_task_review', { taskId: task.taskId, decision: 'cancel' }, duty)
    assert.equal(verdict.state, 'canceled')
    assert.equal(h.records.get(task.taskId).rounds[0].review.by, dutyId)

    h.roles.delete(dutyId)
    assert.equal(await opener(), '')
    assert.equal(h.toolMeta.get('assistant_task_dispatch').allow(h.ctx.core.caller({ agent: duty })), false)
    await assert.rejects(h.call('assistant_task_dispatch', taskArgs, duty), /只有中枢/)
    await assert.rejects(h.call('assistant_task_review', { taskId: task.taskId, decision: 'cancel' }, duty), /只有中枢/)
})

test('值班未配置白名单时不提供项目写工具和开头段', async t => {
    const h = await harness()
    t.after(h.dispose)
    assert.deepEqual(h.config.dutyProjects, [])
    const duty = h.makeAgent('sample-duty')
    h.roles.set('sample-duty', 'duty')
    const actor = h.ctx.core.caller({ agent: duty })
    assert.equal(await h.segments.get('project-tasks').text({ sessionId: 'sample-duty' }), '')
    for (const [tool, args] of [
        ['assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本', instructions: '整理样本' }],
        ['assistant_task_review', { taskId: 'sample-task', decision: 'cancel' }],
    ]) {
        assert.equal(h.toolMeta.get(tool).allow(actor), false)
        await assert.rejects(h.call(tool, args, duty), /只有中枢/)
    }
})

for (const enabled of [true, false]) {
    test(`在途任务的回报和归档通知使用值班逻辑目标（值班${enabled ? '启用' : '关闭'}）`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const h = await harness({ config: { dutyProjects: ['ws-1'] } })
        t.after(h.dispose)
        const dutyId = 'sample-duty'
        const duty = h.makeAgent(dutyId)
        h.roles.set(dutyId, 'duty')
        // development_fake：模拟软关闭后仍保留存储角色，核心实际回退由框架用例验证。
        t.mock.method(h.ctx.core.sessions, 'isStoredDuty', id => id === dutyId)
        const deliver = h.ctx.core.deliver
        const delivery = t.mock.method(h.ctx.core, 'deliver', (to, message) =>
            deliver(to === 'duty' ? (h.roles.has(dutyId) ? dutyId : MAIN) : to, message))
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '样本', instructions: '整理样本' }, duty)
        if (!enabled) h.roles.delete(dutyId)
        h.endTurn(task.sessionId, '样本报告')
        t.mock.timers.tick(500)
        await flushArchive()
        assert.equal(h.records.get(task.taskId).rounds[0].notice.state, 'delivered')

        h.ctx.core.executors = { ...h.registry, activity: async () => ({ background: 1 }) }
        const review = await h.call('assistant_task_review', { taskId: task.taskId, decision: 'accept' }, enabled ? duty : h.main)
        assert.equal(review.state, 'accepted')
        assert.equal(review.archive.reason, 'activity')
        t.mock.timers.tick(30_000)
        await flushArchive()
        t.mock.timers.tick(270_000)
        await flushArchive()
        const key = `${task.taskId}-r1`
        const calls = delivery.mock.calls.map(({ arguments: [target, message] }) => [target, message.key])
        assert.deepEqual(calls.filter(([target]) => target === 'duty'), [
            ['duty', key], ['duty', `${key}-accepted-archive`],
        ])
        const recipient = enabled ? duty : h.main
        const other = enabled ? h.main : duty
        assert.deepEqual(recipient.inbox.map(message => message.source.kind), [TASK_SOURCE, 'galatea-task-archive'])
        assert.equal(other.inbox.length, 0)
    })
}

test('验收与取消：没有新的轮末事件时按 30 秒、5 分钟复查，同号重放不重排，仍不能归档只交中枢一条', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const hubKeys = new Set()
    const h = await harness({
        reconcileDelayMs: 10_000_000, // 本用例只走复查，启动迁移在下一用例单独验证。
        place: (to, { key }) => {
            if (to !== MAIN || !key.endsWith('-archive')) return
            // development_fake：核心会按投递键合并同一条提醒。
            if (hubKeys.has(key)) return { status: 'duplicate' }
            hubKeys.add(key)
        },
    })
    let disposed = false
    t.after(() => { if (!disposed) return h.dispose() })
    const dispatch = title => h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title, instructions: '整理样本' })
    const soon = await dispatch('样本甲')
    const late = await dispatch('样本乙')
    h.endTurn(soon.sessionId, '样本完成')
    t.mock.timers.tick(500)
    await flushArchive()
    h.startTurn(late.sessionId)
    let busy = true, waiting = true
    h.ctx.core.executors = { ...h.registry, activity: async id => id === soon.sessionId ? { background: 0, busy } : { background: 0 } }
    h.ctx.core.waits.unsettled = ({ sessionId }) => sessionId === late.sessionId && waiting
        ? [{ id: 'sample-wait', kind: 'cloud-run', ref: 'sample-run', state: 'waiting' }] : []
    const archive = h.workspaceRegistry.archiveSession.bind(h.workspaceRegistry)
    const archiveCall = t.mock.method(h.workspaceRegistry, 'archiveSession', async (...args) => {
        if (args[0] === late.sessionId) {
            throw Object.assign(new Error('样本拒绝'), { name: 'WorkspaceActiveSessionError', sessionId: late.sessionId, activity: [{ kind: 'background' }] })
        }
        await archive(...args)
    })
    const cancel = () => h.call('assistant_task_review', { taskId: late.taskId, decision: 'cancel' }, h.main, 'sample-cancel')
    assert.equal((await h.call('assistant_task_review', { taskId: soon.taskId, decision: 'accept' })).archive.reason, 'activity')
    assert.equal((await cancel()).archive.reason, 'unsettled-waits', '首次取消未安排活动复查')
    waiting = false
    assert.equal((await cancel()).archive.reason, 'session-active', '同号重放补排复查')
    assert.equal((await cancel()).archive.reason, 'session-active', '同号重放不重复排')
    assert.equal(h.agents.get(late.sessionId).cancels, 1)
    busy = false
    t.mock.timers.tick(29_999)
    await flushArchive()
    assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [])
    t.mock.timers.tick(1)
    await flushArchive()
    assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [soon.sessionId])
    const archiveNotices = () => h.toMain().filter(item => item.key.endsWith('-archive'))
    assert.equal(archiveNotices().length, 0)
    assert.deepEqual(h.reports.map(({ kind, data }) => [kind, data.taskId]), [['project-tasks/archive-deferred', late.taskId]])
    t.mock.timers.tick(269_999)
    await flushArchive()
    assert.equal(archiveNotices().length, 0)
    t.mock.timers.tick(1)
    await flushArchive()
    const [notice, ...others] = archiveNotices()
    assert.deepEqual(others, [])
    assert.equal(notice.key, `${late.taskId}-r1-canceled-archive`)
    assert.match(notice.text, new RegExp(`${late.taskId}.*仍未归档.*background.*工作树请看最后一轮回报`))
    assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [soon.sessionId])
    assert.equal(archiveCall.mock.calls.filter(item => item.arguments[0] === late.sessionId).length, 4, '两次同步尝试，两次复查')

    const accepted = await dispatch('返修样本')
    const reminders = () => archiveNotices().filter(item => item.key.startsWith(`${accepted.taskId}-`))
    const acceptedActivity = t.mock.method(h.ctx.core.executors, 'activity', async () => ({ background: 1 }))
    for (const round of [1, 2]) {
        h.endTurn(accepted.sessionId, `样本第 ${round} 轮回报`)
        t.mock.timers.tick(500)
        await flushArchive()
        const accept = () => h.call('assistant_task_review', { taskId: accepted.taskId, decision: 'accept' }, h.main, `sample-accept-${round}`)
        assert.equal((await accept()).archive.reason, 'activity')
        t.mock.timers.tick(300_000)
        await flushArchive()
        assert.equal(reminders().length, round, `第 ${round} 轮末查仍未归档，中枢应收到本轮提醒`)
        assert.equal((await accept()).archive.reason, 'activity', '同一轮重放仍暂缓')
        t.mock.timers.tick(300_000)
        await flushArchive()
        assert.equal(reminders().length, round, '同一轮重放不重复投递提醒')
        if (round === 1) await h.call('assistant_task_review', { taskId: accepted.taskId, decision: 'revise', feedback: '换一个样本' })
    }
    const acceptedNotices = reminders()
    assert.deepEqual(acceptedNotices.map(item => item.key), [1, 2].map(round => `${accepted.taskId}-r${round}-accepted-archive`))
    acceptedActivity.mock.restore()

    // 会话可以在首查或末查前消失；普通 Host 故障仍须在末查提醒。
    const rechecks = []
    for (const when of ['首查', '末查', '故障']) {
        const task = await dispatch(`样本${when}`)
        h.startTurn(task.sessionId)
        let active = true
        h.ctx.core.executors.activity = async () => ({ background: 0, busy: active })
        const check = t.mock.method(h.workspaceRegistry, 'archiveSession', async id => {
            assert.equal(id, task.sessionId)
            if (when === '故障') throw new Error('样本 Host 故障')
            throw Object.assign(new Error('样本会话不存在'), { name: 'WorkspaceUnknownSessionError', sessionId: id })
        })
        assert.equal((await h.call('assistant_task_review', { taskId: task.taskId, decision: 'cancel' })).archive.reason, 'activity')
        if (when === '首查') active = false
        t.mock.timers.tick(30_000)
        await flushArchive()
        assert.equal(check.mock.callCount(), when === '首查' ? 1 : 0)
        active = false
        t.mock.timers.tick(270_000)
        await flushArchive()
        const notices = archiveNotices().filter(item => item.key === `${task.taskId}-r1-canceled-archive`)
        rechecks.push([when, check.mock.callCount(), notices.map(item => item.text.split('复查仍未归档：')[1])])
        check.mock.restore()
    }
    assert.deepEqual(rechecks, [
        ['首查', 1, []], ['末查', 1, []], ['故障', 1, ['归档失败（样本 Host 故障）。工作树请看最后一轮回报。']],
    ], 'missing 撤掉余下复查且不提醒；普通归档故障仍提醒')
    const noticesBeforeUnload = archiveNotices()

    // 一轮结束本身也能启动复查；等它送进 Host 后卸载，迟到的故障不报告。
    const unloading = await dispatch('样本丙')
    h.startTurn(unloading.sessionId)
    let hold = true
    h.ctx.core.waits.unsettled = () => hold ? [{ id: 'sample-wait', state: 'waiting' }] : []
    assert.equal((await h.call('assistant_task_review', { taskId: unloading.taskId, decision: 'cancel' })).archive.reason, 'unsettled-waits')
    hold = false
    let active = true
    h.ctx.core.executors.activity = async () => ({ background: 0, busy: active })
    h.endTurn(unloading.sessionId, '样本取消', 'canceled')
    await flushArchive()
    assert.equal(h.reports.at(-1).data.reason, 'activity')
    active = false
    let release
    const failing = new Promise((_, reject) => { release = reject })
    const dyingCall = t.mock.method(h.workspaceRegistry, 'archiveSession', () => failing)
    try {
        t.mock.timers.tick(30_000)
        await flushArchive()
        assert.equal(dyingCall.mock.callCount(), 1, '轮末排的 30 秒复查到了 Host')
        await h.dispose()
        disposed = true
    } finally { release(new Error('样本卸载后 Host 抛错')); await failing.catch(() => {}) }
    await flushArchive()
    assert.ok(!h.reports.some(item => item.kind === 'project-tasks/unarchived' && item.data.taskId === unloading.taskId))
    t.mock.timers.tick(270_000)
    await flushArchive()
    assert.equal(dyingCall.mock.callCount(), 1)
    assert.deepEqual(archiveNotices(), noticesBeforeUnload)
})

// 独立启动用例：要控制登记表就绪时序、5 分钟宽限以及迁移与返修的串行顺序。
test('启动迁移：等登记表和启动核对，重读返修后的状态，只在有结果时交汇总', async t => {
    const tick = async (test, ms) => { test.mock.timers.tick(ms); await flushArchive() }
    async function seed(h, test, title, decision = 'accept') {
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title, instructions: '整理样本' })
        if (decision === 'accept') {
            h.endTurn(task.sessionId, '样本报告')
            await tick(test, 500)
        } else h.startTurn(task.sessionId)
        await h.call('assistant_task_review', { taskId: task.taskId, decision })
        return task
    }

    await t.test('登记表晚到；补归档、跳过、失败汇总；返修在前则不归档', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const h = await harness({ reconcileDelayMs: 5_000 })
        t.after(h.dispose)
        const legacy = await seed(h, t, '旧验收')
        const canceled = await seed(h, t, '旧取消', 'cancel')
        const done = await seed(h, t, '已归档')
        const busy = await seed(h, t, '仍在跑')
        const failed = await seed(h, t, '归档失败')
        const revised = await seed(h, t, '正在返修')
        const controller = h.ctx.get('sessionController')
        const create = t.mock.method(controller, 'create', async () => { throw new Error('样本会话未建成') })
        await assert.rejects(h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '未建成', instructions: '整理样本' }), /样本会话未建成/)
        create.mock.restore()
        const missing = [...h.records.values()].find(task => task.title === '未建成')
        assert.equal(h.agents.has(missing.sessionId), false)
        const archive = h.workspaceRegistry.archiveSession.bind(h.workspaceRegistry)
        let releaseMigration
        const migrationBlocked = new Promise(resolve => { releaseMigration = resolve })
        const archiveCall = t.mock.method(h.workspaceRegistry, 'archiveSession', async id => {
            if (id === failed.sessionId) throw Object.assign(new Error('样本另一个会话不存在'), { name: 'WorkspaceUnknownSessionError', sessionId: 'session-other-sample' })
            if (id === missing.sessionId) throw Object.assign(new Error('样本会话不存在'), { name: 'WorkspaceUnknownSessionError', sessionId: id })
            if (id === canceled.sessionId) await migrationBlocked
            await archive(id)
        })
        const missingReview = await h.call('assistant_task_review', { taskId: missing.taskId, decision: 'cancel' })
        assert.equal(missingReview.state, 'canceled')
        assert.equal(missingReview.archive.status, 'missing')
        assert.ok(!h.reports.some(item => item.kind === 'project-tasks/unarchived'))
        archiveCall.mock.resetCalls()
        h.workspaceRegistry.archivedSessionIds = [done.sessionId, revised.sessionId]
        h.ctx.core.executors = { ...h.registry, activity: async id => ({ background: id === busy.sessionId ? 1 : 0 }) }
        h.setWorkspaceRegistryReady(false)
        await tick(t, 5_000) // 启动核对触发并完成
        const scan = t.mock.method(h.records, 'entries')
        await tick(t, 300_000)
        assert.equal(scan.mock.callCount(), 0, '缺登记表时不能扫描')
        assert.equal(archiveCall.mock.callCount(), 0)
        assert.deepEqual(h.delivered.filter(item => item.to === 'hub'), [])
        h.setWorkspaceRegistryReady(true)
        await flushArchive()
        await tick(t, 299_999)
        assert.equal(archiveCall.mock.callCount(), 0, '从登记表就绪后开始计五分钟')

        let release, entered
        const blocked = new Promise(resolve => { release = resolve })
        const entering = new Promise(resolve => { entered = resolve })
        const unarchive = h.workspaceRegistry.unarchiveSession.bind(h.workspaceRegistry)
        t.mock.method(h.workspaceRegistry, 'unarchiveSession', async id => {
            entered()
            await blocked
            await unarchive(id)
        })
        const revise = h.call('assistant_task_review', { taskId: revised.taskId, decision: 'revise', feedback: '换样本' })
        try {
            await entering
            const getTask = h.records.get.bind(h.records)
            const read = t.mock.method(h.records, 'get')
            read.mock.mockImplementationOnce(id => {
                assert.equal(id, legacy.taskId)
                // 扫描入队后的单任务重读：就在串行段里、取登记表之前撤下它。
                const task = getTask(id)
                h.setWorkspaceRegistryReady(false)
                return task
            })
            await tick(t, 1)
            assert.equal(read.mock.callCount(), 1, '首个待迁移任务已在串行段重读')
            read.mock.restore()
            assert.equal(h.ctx.get('workspaceRegistry'), undefined)
            assert.equal(archiveCall.mock.callCount(), 0, '登记表在串行段内撤下，尚未交给 Host')
            assert.deepEqual(h.reports.filter(item => item.kind === 'project-tasks/unarchived'), [], '迁移未交给 Host 就被打断，不报归档失败')
            assert.deepEqual(h.delivered.filter(item => item.to === 'hub'), [], '登记表撤下期间不汇总')
            h.setWorkspaceRegistryReady(true)
            await flushArchive()
            assert.equal(h.records.get(revised.taskId).state, 'accepted', '迁移扫描时返修尚未落盘')
            assert.deepEqual(archiveCall.mock.calls.map(item => item.arguments[0]), [legacy.sessionId, canceled.sessionId])
            assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [done.sessionId, revised.sessionId, legacy.sessionId])
            h.setWorkspaceRegistryReady(false)
            h.setWorkspaceRegistryReady(true)
            await flushArchive()
            releaseMigration()
            await flushArchive()
            assert.deepEqual(archiveCall.mock.calls.map(item => item.arguments[0]), [legacy.sessionId, canceled.sessionId, failed.sessionId])
            assert.deepEqual(h.delivered.filter(item => item.to === 'hub'), [], '迁移等返修释放队列后才汇总')
        } finally { releaseMigration(); release(); await revise }
        await flushArchive()
        assert.equal(h.records.get(revised.taskId).state, 'running')
        assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [done.sessionId, legacy.sessionId, canceled.sessionId])
        assert.deepEqual(archiveCall.mock.calls.map(item => item.arguments[0]), [legacy.sessionId, canceled.sessionId, failed.sessionId, missing.sessionId])
        const summaries = h.delivered.filter(item => item.to === 'hub')
        assert.equal(summaries.length, 1)
        assert.match(summaries[0].key, /^project-tasks-archive-startup-/)
        assert.match(summaries[0].text, new RegExp(`归档 2 个.*跳过 1 个（${busy.taskId}）.*失败 1 个（${failed.taskId}）`))
        assert.ok(h.reports.some(item => item.kind === 'project-tasks/archive-deferred' && item.data.taskId === busy.taskId))
        assert.deepEqual(h.reports.filter(item => item.kind === 'project-tasks/unarchived').map(item => item.data),
            [{ taskId: failed.taskId, detail: '样本另一个会话不存在' }], 'Host 抛出的会话编号不匹配，仍算归档失败')
        const scansAfterCompletion = scan.mock.callCount()
        h.setWorkspaceRegistryReady(false)
        h.setWorkspaceRegistryReady(true)
        await flushArchive()
        await tick(t, 300_000)
        assert.equal(scan.mock.callCount(), scansAfterCompletion, '迁移完成后重新注入不再扫描')
        assert.deepEqual(h.delivered.filter(item => item.to === 'hub'), summaries)
    })

    await t.test('登记表先就绪，启动核对后才计时；只有已归档任务不发汇总', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const h = await harness({ reconcileDelayMs: 10_000 })
        t.after(h.dispose)
        const done = await seed(h, t, '已归档样本')
        const archiveCall = t.mock.method(h.workspaceRegistry, 'archiveSession')
        const scan = t.mock.method(h.records, 'entries')
        await tick(t, 9_500)
        assert.equal(scan.mock.callCount(), 1, '只有启动核对扫描')
        await tick(t, 299_999)
        assert.equal(scan.mock.callCount(), 1)
        await tick(t, 1)
        assert.equal(scan.mock.callCount(), 2)
        assert.equal(archiveCall.mock.callCount(), 0)
        assert.deepEqual(h.workspaceRegistry.archivedSessionIds, [done.sessionId])
        assert.deepEqual(h.delivered.filter(item => item.to === 'hub'), [])
    })
})

test('项目概述大小巡检沿用候选顺序和未归档长期会话，工作区不可读时保留文件状态', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'development_fake_project_size-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const h = await harness({
        projectDir: dir,
        projectSessions: [
            { id: 'archived', label: '项目会话' }, { id: 'ordinary', title: '示例书·项目会话' },
            { id: 'wrong-role', label: '项目会话' }, { id: 'migrated', label: '迁移' }, { id: 'migrated-extra', label: '迁移' }, { id: 'owner', label: '项目会话' },
        ],
        sizeLimits: { limits: { 'project.overview': 2 } },
        config: { overviewFiles: ['first.md', 'second.md'] },
    })
    const sizes = h.ctx.core.sizeLimits
    t.after(async () => {
        await h.dispose()
        assert.equal((await sizes.scan()).unreadableKeys.size, 0)
    })
    for (const id of ['archived', 'ordinary', 'migrated', 'migrated-extra', 'owner']) h.roles.set(id, 'worker')
    h.workspaceRegistry.archivedSessionIds.push('archived')
    const first = join(dir, 'first.md')
    const second = join(dir, 'second.md')
    await writeFile(second, '三字长')
    const fallback = await sizes.scan()
    assert.deepEqual(fallback.exceeded.map(({ path, ownerSessionId }) => [path, ownerSessionId]), [[second, 'owner']])
    assert.equal(fallback.okKeys.size, 1)

    await writeFile(first, '同样长')
    h.workspaceRegistry.archivedSessionIds.push('owner')
    const ambiguous = await sizes.scan()
    assert.deepEqual(ambiguous.exceeded.map(({ path, ownerSessionId }) => [path, ownerSessionId]), [[first, null]])
    h.workspaceRegistry.archivedSessionIds.push('migrated-extra')
    const migratedFallback = await sizes.scan()
    assert.deepEqual(migratedFallback.exceeded.map(({ path, ownerSessionId }) => [path, ownerSessionId]), [[first, 'migrated']])
    h.workspaceRegistry.archivedSessionIds.push('migrated')
    const preferred = await sizes.scan()
    assert.deepEqual(preferred.exceeded.map(({ path, ownerSessionId }) => [path, ownerSessionId]), [[first, null]])
    await rm(first)
    await rm(second)
    await rmdir(dir)
    const unavailable = await sizes.scan()
    assert.equal(unavailable.okKeys.size, 0)
    assert.equal(unavailable.unreadableKeys.size, 2)
    assert.equal(unavailable.unreadableKeys.has(preferred.exceeded[0].fileKey), true)
    assert.equal(await sizes.statusOfUnseen(join(dir, 'previous.md'), unavailable), 'unreadable')
})

test('项目列表默认不带概述正文：只给文件名、更新时间与长度；overview: true 才给正文', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'project-tasks-'))
    const text = '# 项目概述\n样本文档待润色，这段正文默认不该出现在列表里'
    await writeFile(join(dir, '项目概述.md'), text)
    const h = await harness({ projectDir: dir })
    t.after(h.dispose)
    const brief = (await h.call('assistant_project_list', {})).projects[0]
    assert.equal(brief.workspaceId, 'ws-1', '项目编号没丢')
    assert.equal(brief.overview.file, '项目概述.md', '文件名留着')
    assert.equal(brief.overview.text, undefined, '默认不给正文')
    assert.equal(brief.overview.totalCharacters, Array.from(text).length, '长度留着')
    assert.equal(typeof brief.overview.updatedAt, 'number')

    const full = (await h.call('assistant_project_list', { overview: true })).projects[0]
    assert.equal(full.overview.text, text, 'overview: true 时给正文')
    assert.equal(full.overview.file, '项目概述.md')
    assert.equal((await h.call('assistant_project_list', {})).projects[0].path, full.path, '目录没丢')

    // 项目列表：带概述开头、会话与任务计数
    {
        const dir = await mkdtemp(join(tmpdir(), 'project-tasks-'))
        await writeFile(join(dir, '项目概述.md'), '# 项目概述\n样本文档待润色')
        const h = await harness({ projectDir: dir })
        t.after(h.dispose)
        await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
        const { projects } = await h.call('assistant_project_list', { overview: true })
        assert.equal(projects.length, 1)
        assert.equal(projects[0].overview.file, '项目概述.md')
        assert.match(projects[0].overview.text, /样本文档待润色/)
        assert.equal(projects[0].tasks.running, 1)
        assert.equal(projects[0].sessions[0].taskId !== null, true)
        const read = await h.call('assistant_task_status', { state: 'running' })
        assert.equal(read.tasks[0].project, '示例书')
    }
})

test('任务状态默认只给最新一轮的全文，更早的每轮一行（轮次、状态、报告开头）；round 给指定一轮，rounds: all 给全部', async (t) => {
    const h = await harness()
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
    const report1 = `第一版${'很长的报告'.repeat(20)}`
    await h.finishTurn(task.sessionId, report1)
    await h.call('assistant_task_review', { taskId: task.taskId, decision: 'revise', feedback: '再改' })
    await h.finishTurn(task.sessionId, '第二版完成')

    const brief = await h.call('assistant_task_status', { taskId: task.taskId })
    assert.equal(brief.taskId, task.taskId, '任务编号没丢')
    assert.equal(brief.rounds.length, 2)
    assert.equal(typeof brief.rounds[0], 'string', '更早的一轮只给一行')
    assert.match(brief.rounds[0], /^- 第 1 轮 · revise · 报告开头：/)
    const head = Array.from(report1).slice(0, 80).join('')
    assert.ok(brief.rounds[0].endsWith(`${head}…`), '报告只给前 80 字')
    assert.equal(brief.rounds[0].includes(report1), false, '更早的一轮不带报告全文')
    assert.equal(brief.rounds[1].round, 2, '最新一轮照全给')
    assert.equal(brief.rounds[1].report.text, '第二版完成')
    assert.equal(typeof brief.rounds[1].request, 'string', '最新一轮的要求留着')

    const one = await h.call('assistant_task_status', { taskId: task.taskId, round: 1 })
    assert.equal(one.rounds.length, 1)
    assert.equal(one.rounds[0].round, 1, '指定第几轮没丢')
    assert.equal(one.rounds[0].report.text, report1, 'round: 1 时给全文')
    assert.equal(one.rounds[0].review.decision, 'revise')

    const all = await h.call('assistant_task_status', { taskId: task.taskId, rounds: 'all' })
    assert.equal(all.rounds.length, 2)
    assert.equal(all.rounds[0].report.text, report1, 'rounds: all 时每一轮都给全文')
    assert.equal(all.rounds[0].review.feedback, '再改')
    await assert.rejects(h.call('assistant_task_status', { taskId: task.taskId, round: 9 }), /没有第 9 轮/)

    const listed = await h.call('assistant_task_status', {})
    assert.equal(listed.tasks[0].taskId, task.taskId, '不带 taskId 的列表模式照旧')
})

test('注册项目：新目录注册并命名；已注册的目录原样返回；目录不存在时报错，除非要求新建', async (t) => {
    const projectDir = await mkdtemp(join(tmpdir(), 'project-tasks-'))
    const h = await harness({ projectDir })
    t.after(h.dispose)
    const fresh = await mkdtemp(join(tmpdir(), 'project-new-'))
    const made = await h.call('assistant_project_create', { name: '示例二', directory: fresh })
    assert.equal(made.created, true)
    assert.equal(made.title, '示例二')
    assert.equal(made.workspaceId, 'ws-2')
    assert.match(made.next, /assistant_task_dispatch/)
    const { projects } = await h.call('assistant_project_list', {})
    assert.deepEqual(projects.map(project => project.title), ['示例书', '示例二'])

    const again = await h.call('assistant_project_create', { name: '别的名字', directory: projectDir })
    assert.equal(again.created, false)
    assert.equal(again.workspaceId, 'ws-1')
    assert.equal(again.title, '示例书')

    const missing = join(fresh, '星图')
    await assert.rejects(h.tools.get('assistant_project_create').execute({ name: '星图', directory: missing }, { agent: h.main, callId: 'c-x' }), /不存在.*createDirectory/)
    await assert.rejects(h.tools.get('assistant_project_create').execute({ name: 'x', directory: 'relative/dir' }, { agent: h.main, callId: 'c-y' }), /绝对路径/)
    const built = await h.call('assistant_project_create', { name: '星图', directory: missing, createDirectory: true })
    assert.equal(built.created, true)
    assert.equal((await stat(missing)).isDirectory(), true)

    const task = h.makeAgent('session-task-abc')
    await assert.rejects(h.tools.get('assistant_project_create').execute({ name: 'y', directory: fresh }, { agent: task, callId: 'c-z' }), /只有中枢/)
})

test('注册项目：保证有长期的项目会话；早先登记、还没有的再调一次就补上，已有的不重复建', async (t) => {
    const projectDir = await mkdtemp(join(tmpdir(), 'project-tasks-'))
    const h = await harness({ projectDir })
    t.after(h.dispose)
    const fresh = await mkdtemp(join(tmpdir(), 'project-new-'))
    const made = await h.call('assistant_project_create', { name: '示例二', directory: fresh })
    assert.equal(made.projectSession.created, true)
    assert.equal(made.projectSession.title, '示例二·项目会话')
    assert.ok(h.renamed.some(request => request.sessionId === made.projectSession.sessionId && request.title === '示例二·项目会话'))
    assert.deepEqual(h.agents.get(made.projectSession.sessionId).selected, { provider: 'agent-sdk', model: 'opus' })
    assert.equal(h.roles.get(made.projectSession.sessionId), 'worker', '项目会话也登记成 worker')
    assert.equal(h.assigned.find(item => item.sessionId === made.projectSession.sessionId).label, '项目会话')

    const again = await h.call('assistant_project_create', { name: '示例二', directory: fresh })
    assert.equal(again.projectSession.created, false, '已有的不重复建')
    assert.equal(again.projectSession.sessionId, made.projectSession.sessionId)

    // 早先登记的「示例书」只有别的会话、没有项目会话：再调一次补上。
    const old = await h.call('assistant_project_create', { name: '示例书', directory: projectDir })
    assert.equal(old.created, false)
    assert.equal(old.projectSession.created, true)
    assert.equal(old.projectSession.title, '示例书·项目会话')
})

test('重启核对：请求已进入任务会话但未记下时不重发，只补记已发送', async (t) => {
    const h = await harness({ reconcileDelayMs: 50 })
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
    const record = h.records.get(task.taskId)
    h.records.set(task.taskId, { ...record, rounds: [{ ...record.rounds[0], sentAt: null }] })
    await sleep(700)
    assert.equal(h.agents.get(task.sessionId).inbox.length, 1, '不重复交给任务会话')
    assert.notEqual(h.records.get(task.taskId).rounds[0].sentAt, null)
})

/* ------------------------------ 任务进度发到项目的 群 ------------------------------ */

const PROJECT_SESSIONS = [{ id: 'session-other', title: '设定讨论' }, { id: 'session-project', title: '示例书·项目会话' }]

test('任务进度：派出、做完、返修、没做成、验收各经核心的出口通知发一句；项目会话排在最前、任务会话不算；键按任务、轮次与事件', async t => {
    {
        const h = await harness({ notice: async () => ({ status: 'sent', exit: 'qq' }), projectSessions: PROJECT_SESSIONS })
        t.after(h.dispose)
        const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
        await sleep(20)
        assert.equal(h.notices.length, 1)
        assert.deepEqual(h.notices[0].sessionIds, ['session-project', 'session-other'])
        assert.equal(typeof h.notices[0].at, 'number')
        assert.deepEqual([h.notices[0].key, h.notices[0].text], [`${task.taskId}-r1-start`, '【任务】开始做「T」。'])

        await h.finishTurn(task.sessionId, '完成')
        assert.deepEqual([h.notices[1].key, h.notices[1].text], [`${task.taskId}-r1-end`, '【任务】「T」做完了，等中枢验收。'])
        await h.call('assistant_task_review', { taskId: task.taskId, decision: 'revise', feedback: '再改改' })
        await sleep(20)
        assert.deepEqual([h.notices[2].key, h.notices[2].text], [`${task.taskId}-r2-start`, '【任务】「T」按验收意见返修（第 2 轮）。'])
        await h.finishTurn(task.sessionId, '没改完', 'error')
        assert.deepEqual([h.notices[3].key, h.notices[3].text], [`${task.taskId}-r2-end`, '【任务】「T」这一轮没有正常结束（出错），中枢会看。'])
        await h.call('assistant_task_review', { taskId: task.taskId, decision: 'accept' })
        await sleep(20)
        assert.deepEqual([h.notices[4].key, h.notices[4].text], [`${task.taskId}-r2-accept`, '【任务】「T」验收通过。'])
        assert.equal(h.notices.length, 5)
    }

    // 进度文字：开始、返修、改派、做完、没做成（原因译成词，不认识的照原样）、验收通过、取消；标题过长截断
    {
        const task = { title: 'T' }
        assert.equal(progressText(task, { round: 1 }, 'start'), '【任务】开始做「T」。')
        assert.equal(progressText(task, { round: 2 }, 'revise'), '【任务】「T」按验收意见返修（第 2 轮）。')
        assert.equal(progressText(task, { round: 3 }, 'redirect'), '【任务】「T」要求改了，重新开始（第 3 轮）。')
        assert.equal(progressText(task, { round: 1 }, 'done'), '【任务】「T」做完了，等中枢验收。')
        assert.equal(progressText(task, { round: 1, report: { outcome: 'error' } }, 'failed'), '【任务】「T」这一轮没有正常结束（出错），中枢会看。')
        assert.equal(progressText(task, { round: 1 }, 'no-report'), '【任务】「T」跑完了，但没交出报告，中枢会看。')
        assert.equal(progressText(task, { round: 1, report: { outcome: 'max-tokens' } }, 'failed'), '【任务】「T」这一轮没有正常结束（输出太长被截断），中枢会看。')
        assert.equal(progressText(task, { round: 1, report: { outcome: 'max_turns' } }, 'failed'), '【任务】「T」这一轮没有正常结束（max_turns），中枢会看。')
        assert.equal(progressText(task, { round: 1 }, 'accepted'), '【任务】「T」验收通过。')
        assert.equal(progressText(task, { round: 1 }, 'canceled'), '【任务】「T」已取消。')
        assert.equal(progressText({ title: '长'.repeat(50) }, { round: 1 }, 'start'), `【任务】开始做「${'长'.repeat(40)}…」。`)
    }

    // 任务进度：取消发“已取消”；改派后的一轮发“要求改了”，被中止的那一轮不发“没做成”
    {
        const h = await harness({ notice: async () => ({ status: 'sent', exit: 'qq' }), projectSessions: PROJECT_SESSIONS })
        t.after(h.dispose)
        const first = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'A', instructions: '做' })
        await h.call('assistant_task_review', { taskId: first.taskId, decision: 'cancel' })
        await sleep(20)
        assert.deepEqual(h.notices.map(item => item.key), [`${first.taskId}-r1-start`, `${first.taskId}-r1-cancel`])
        assert.equal(h.notices[1].text, '【任务】「A」已取消。')

        const second = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'B', instructions: '做' })
        h.startTurn(second.sessionId)
        await h.call('assistant_task_review', { taskId: second.taskId, decision: 'revise', feedback: '换个做法' })
        await h.finishTurn(second.sessionId, '做到一半', 'cancelled')
        const keys = h.notices.map(item => item.key)
        assert.ok(!keys.includes(`${second.taskId}-r1-end`), '被中止的一轮不发')
        assert.equal(h.notices.find(item => item.key === `${second.taskId}-r2-start`).text, '【任务】「B」要求改了，重新开始（第 2 轮）。')
    }
})

test('任务进度：出口报错不影响任务；项目里没有哪个会话接着出口时不发', async (t) => {
    const h = await harness({ notice: async () => { throw new Error('出口坏了') } })
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
    await h.finishTurn(task.sessionId, '完成')
    assert.equal(h.toMain().length, 1, '回报照常')
    assert.equal(h.notices.length, 0, '项目里只有任务会话，没有接着出口的会话')

    const failing = await harness({ notice: async () => { throw new Error('出口坏了') }, projectSessions: PROJECT_SESSIONS })
    t.after(failing.dispose)
    const other = await failing.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
    await failing.finishTurn(other.sessionId, '完成')
    assert.equal(failing.toMain().length, 1, '出口报错时回报照常')
    assert.equal(failing.notices.length, 2)

    const unserved = await harness({ notice: async () => ({ status: 'sent', exit: 'qq' }), served: [], projectSessions: PROJECT_SESSIONS })
    t.after(unserved.dispose)
    const third = await unserved.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
    await unserved.finishTurn(third.sessionId, '完成')
    assert.equal(unserved.notices.length, 0, '项目会话都没接群（项目本来就没接群）：不发，不算没发出')
})

test('任务进度：重启核对时对已发出的轮补调一次“开始”、对已回报的轮补调一次“结束”（渠道按键去重）', async (t) => {
    const h = await harness({ reconcileDelayMs: 50, notice: async () => ({ status: 'sent', exit: 'qq' }), projectSessions: PROJECT_SESSIONS })
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'T', instructions: '做' })
    await sleep(700)
    assert.equal(h.notices.filter(item => item.key === `${task.taskId}-r1-start`).length, 2, '派出时一次，启动核对补调一次（出口按键去重）')

    // 启动核对在回报之后才跑：任务停在 reported，补调一次“结束”，不补“开始”。
    const later = await harness({ reconcileDelayMs: 1_000, notice: async () => ({ status: 'sent', exit: 'qq' }), projectSessions: PROJECT_SESSIONS })
    t.after(later.dispose)
    const done = await later.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: 'U', instructions: '做' })
    await later.finishTurn(done.sessionId, '完成')
    assert.equal(later.records.get(done.taskId).state, 'reported')
    await sleep(900)
    assert.equal(later.notices.filter(item => item.key === `${done.taskId}-r1-end`).length, 2)
    assert.equal(later.notices.filter(item => item.key === `${done.taskId}-r1-start`).length, 1)
})

test('在跑的任务（Watchdog 只读查看）：任务会话最后一次活动的时间；回报后不再列出', async (t) => {
    const h = await harness()
    t.after(h.dispose)
    const before = Date.now()
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色', instructions: '润色样本文档' })
    h.startTurn(task.sessionId)
    const [running] = await h.provided.assistantProjectTasks.running()
    assert.equal(running.taskId, task.taskId)
    assert.equal(running.sessionId, task.sessionId)
    assert.equal(running.round, 1)
    assert.equal(running.project, '示例书')
    assert.ok(running.lastActivityAt >= before)
    await h.finishTurn(task.sessionId, '做完了')
    assert.deepEqual(await h.provided.assistantProjectTasks.running(), [])
})

test('额度用完（问核心 quota.state(任务会话)）：委派先不发、告诉派任务的会话会自动发出；恢复后隔一会儿再看时照常发出，只发一次', async (t) => {
    const quota = { value: { state: 'limited', outageId: 'q1' } }
    const h = await harness({ quota, config: { quotaRetryMs: 30 } })
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色' })
    assert.equal(task.roundSent, false)
    assert.match(task.note, /额度用完了，委派先留着，恢复后自动发出/)
    await sleep(80)
    assert.equal(h.agents.get(task.sessionId)?.inbox.length ?? 0, 0, '用完期间一直不发')
    quota.value = { state: 'ok' }
    await sleep(120)
    const agent = h.agents.get(task.sessionId)
    assert.equal(agent.inbox.length, 1)
    assert.equal(agent.inbox[0].source.kind, 'galatea-task')
    await sleep(80)
    assert.equal(agent.inbox.length, 1, '只发一次')
})

test('推理强度：任务会话按 taskEffort（默认 high），项目会话按 worker 加标签认出、按 projectEffort（默认 xhigh）；项目里别的会话、不是 worker 的不管', async (t) => {
    const h = await harness({ projectSessions: [{ id: 'ses-proj', title: '任意改名', label: '项目会话' }, { id: 'ses-other', title: '随手聊的' }, { id: 'ses-title-only', title: '示例书·项目会话' }, { id: 'ses-label-only', title: '示例书·项目会话', label: '项目会话' }] })
    t.after(h.dispose)
    h.roles.set('ses-proj', 'worker')
    h.roles.set('ses-other', 'worker')
    h.roles.set('ses-title-only', 'worker')
    h.roles.set('ses-label-only', 'hub')
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色' })
    const [declared] = h.efforts
    assert.equal(await declared(task.sessionId), 'high')
    assert.equal(await declared('ses-proj'), 'xhigh')
    assert.equal(await declared('ses-other'), undefined, '项目里别的会话（持续工作等）不管')
    assert.equal(await declared('ses-title-only'), undefined, '标题对得上但没有项目会话标签，不认')
    assert.equal(await declared('ses-label-only'), undefined, '标签对得上但不是 worker，也不认')
    assert.equal(await declared(MAIN), undefined, '不是 worker')
    const tuned = await harness({ projectSessions: [{ id: 'ses-proj', title: '示例书·项目会话', label: '项目会话' }], config: { projectEffort: 'high', taskEffort: 'medium' } })
    t.after(tuned.dispose)
    tuned.roles.set('ses-proj', 'worker')
    assert.equal(await tuned.efforts[0]('ses-proj'), 'high')
})

test('项目认知指针：配了目录、目录里有本项目那份时，项目会话开头写一句指向它；任务会话、没有那份、没配目录都不写', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'cognition-'))
    await writeFile(join(dir, '示例书.md'), '# 示例书\n')
    const h = await harness({
        projectSessions: [{ id: 'ses-proj', title: '示例书·项目会话', label: '项目会话' }],
        projectOf: id => (id === 'ses-proj' || id.startsWith('session-task-') ? { id: 'ws-1', title: '示例书', path: tmpdir() } : null),
        config: { projectCognitionDir: dir },
    })
    t.after(h.dispose)
    h.roles.set('ses-proj', 'worker')
    const text = async sessionId => h.segments.get('project-tasks').text({ sessionId })
    const project = await text('ses-proj')
    assert.ok(project.includes(`本项目的认知在 \`${join(dir, '示例书.md')}\``), '项目会话带上本项目那份的路径')
    assert.match(project, /README\.md/, '写明怎么维护看同目录的 README')
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色' })
    h.roles.set(task.sessionId, 'worker')
    assert.doesNotMatch(await text(task.sessionId), /本项目的认知/, '任务会话不带：认知由项目会话和中枢维护')

    const other = await harness({
        projectSessions: [{ id: 'ses-proj', title: '示例书·项目会话', label: '项目会话' }],
        projectOf: () => ({ id: 'ws-1', title: '示例书', path: tmpdir() }),
        config: { projectCognitionDir: join(dir, '没有这个目录') },
    })
    t.after(other.dispose)
    other.roles.set('ses-proj', 'worker')
    assert.doesNotMatch(await other.segments.get('project-tasks').text({ sessionId: 'ses-proj' }), /本项目的认知/, '目录里没有本项目那份：不写')
    const unset = await harness({ projectSessions: [{ id: 'ses-proj', title: '示例书·项目会话', label: '项目会话' }], projectOf: () => ({ id: 'ws-1', title: '示例书', path: tmpdir() }) })
    t.after(unset.dispose)
    unset.roles.set('ses-proj', 'worker')
    assert.doesNotMatch(await unset.segments.get('project-tasks').text({ sessionId: 'ses-proj' }), /本项目的认知/, '没配目录：不写')
})

test('替会话选支持推理强度的模型时带上场景档位：项目会话 xhigh、任务会话 high（先登记角色再选，档位才对）', async (t) => {
    const h = await harness({ config: { defaultModel: 'demo/demo-model' } })
    t.after(h.dispose)
    const made = await h.call('assistant_project_create', { name: '示例三', directory: await mkdtemp(join(tmpdir(), 'project-effort-')) })
    assert.deepEqual(h.agents.get(made.projectSession.sessionId).selected, { provider: 'demo', model: 'demo-model', reasoningEffort: 'xhigh' })
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色' })
    assert.deepEqual(h.agents.get(task.sessionId).selected, { provider: 'demo', model: 'demo-model', reasoningEffort: 'high' })
})

test('部署前排空时委派被核心存着（held）：不记发出、不报开始；隔一会儿再核对，补交进去以后按编号认出、只交一次', async (t) => {
    const draining = { value: true }
    const h = await harness({ config: { quotaRetryMs: 30 }, place: (to, message) => (draining.value && message.source?.kind === 'galatea-task' ? { status: 'held', messageId: message.id } : undefined) })
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色' })
    assert.equal(task.roundSent, false, '存着不算发出')
    await sleep(80)
    assert.equal(h.agents.get(task.sessionId)?.inbox.length ?? 0, 0)
    draining.value = false
    await sleep(120)
    const agent = h.agents.get(task.sessionId)
    assert.equal(agent.inbox.length, 1, '排空结束后再核对时交进去')
    await sleep(80)
    assert.equal(agent.inbox.length, 1, '只交一次')
})

test('工具声明：读的 3 个谁都能用（外部调用方也给）；写的 3 个按写算、只给中枢', async (t) => {
    const h = await harness()
    t.after(h.dispose)
    for (const name of ['assistant_project_list', 'assistant_task_status']) {
        assert.deepEqual(h.toolMeta.get(name), { effect: 'read' }, name)
    }
    for (const name of ['assistant_project_create', 'assistant_task_dispatch', 'assistant_task_review']) {
        const meta = h.toolMeta.get(name)
        assert.equal(meta.effect, 'write', name)
        assert.equal(meta.allow({ kind: 'session', sessionId: MAIN, role: 'hub' }), true)
        assert.equal(meta.allow({ kind: 'session', sessionId: 's', role: 'worker' }), false)
        assert.equal(meta.allow({ kind: 'session', sessionId: 's', role: 'background' }), false)
        assert.equal(meta.allow({ kind: 'external', name: 'codex', readOnly: false }), false)
    }
})

test('后台思考在时，往它醒来时的事实段交一行：去哪看各项目和任务；卸载时收回；没装后台思考也照常装上', async (t) => {
    const contributed = new Map()
    const reflection = { contribute: (name, lines) => { contributed.set(name, lines); return () => contributed.delete(name) } }
    const h = await harness({ reflection })
    assert.deepEqual(await contributed.get('项目任务')(), [REFLECTION_FACT])
    assert.match(REFLECTION_FACT, /assistant_project_list[\s\S]*assistant_task_status/)
    h.dispose()
    assert.equal(contributed.has('项目任务'), false)
    const bare = await harness()
    t.after(bare.dispose)
    assert.ok(bare.tools.has('assistant_project_list'))
})

test('项目里的会话：在核心的收窄策略里声明进程树内存上限和数学库单线程；中枢、不在项目里的 worker 不管；配置 0 就不声明上限', async () => {
    const h = await harness({ projectOf: id => (id === 'session-in-project' ? { id: 'ws-1', title: '示例', path: 'D:/demo' } : null) })
    h.roles.set('session-in-project', 'worker')
    h.roles.set('session-loose', 'worker')
    const policy = h.policies[0]
    assert.deepEqual(policy('session-in-project'), { env: { OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1', NUMEXPR_NUM_THREADS: '1' }, memoryLimitMB: 3072 })
    assert.equal(policy('session-loose'), undefined, '不在项目里的 worker 不管')
    assert.equal(policy(h.main.session.id), undefined, '中枢不管')
    const off = await harness({ projectOf: () => ({ id: 'ws-1', title: '示例', path: 'D:/demo' }), config: { workerMemoryMB: 0 } })
    off.roles.set('session-x', 'worker')
    assert.equal(off.policies[0]('session-x').memoryLimitMB, undefined)
    h.dispose()
    off.dispose()
})

test('交接引用：已登记编号解析状态，未知编号报错', async (t) => {
    const h = await harness()
    t.after(h.dispose)
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色' })
    const resolveTask = h.refs.get('task')
    assert.equal(typeof resolveTask, 'function', '登记了 task 解析方')
    const result = await resolveTask(task.taskId)
    assert.equal(result.state, 'running#1#sent')
    assert.equal(result.line, '进行中 第 1 轮 · 润色样本文档')
    assert.equal(typeof result.at, 'number')
    await assert.rejects(() => resolveTask('task-missing'), /找不到任务 task-missing/)
})

test('闲置交接：声明项目会话参与，任务会话、项目里别的会话、不是 worker 的不参与；projectIdleHandoff 关了不声明', async (t) => {
    const declared = []
    const context = { idleHandoff: { declare: (provider) => { declared.push(provider); return () => {} } } }
    const h = await harness({ projectSessions: [{ id: 'ses-proj', title: '示例书·项目会话', label: '项目会话' }, { id: 'ses-other', title: '随手聊的' }], context })
    t.after(h.dispose)
    h.roles.set('ses-proj', 'worker')
    h.roles.set('ses-other', 'worker')
    const task = await h.call('assistant_task_dispatch', { workspaceId: 'ws-1', title: '润色样本文档', instructions: '按大纲润色' })
    assert.equal(declared.length, 1)
    assert.equal(await declared[0]('ses-proj'), true)
    assert.equal(await declared[0](task.sessionId), undefined, '任务会话做完就收')
    assert.equal(await declared[0]('ses-other'), undefined)
    assert.equal(await declared[0](MAIN), undefined)
    const off = []
    const quiet = await harness({ context: { idleHandoff: { declare: (provider) => { off.push(provider); return () => {} } } }, config: { projectIdleHandoff: false } })
    t.after(quiet.dispose)
    assert.equal(off.length, 0)
})

test('R10：项目创建新/已有长期会话和绑定/模型/Agent 入口都核对真实登记', async t => {
    const h = await harness({ config: { defaultModel: 'demo/demo-model' }, projectOf: id => id === MAIN ? null : { id: 'ws-1' } })
    t.after(h.dispose)
    const queried = []
    registerResource(h, 'demo', id => { queried.push(id); return RESOURCE_TRUE })
    const created = await h.call('assistant_project_create', { name: 'development_fake_project', directory: h.ctx.get('workspaceRegistry').get('ws-1').path })
    const id = created.projectSession.sessionId
    assert.ok(queried.includes(id), '新建长期会话返回前核对')
    const before = queried.length
    await h.call('assistant_project_create', { name: 'development_fake_project', directory: h.ctx.get('workspaceRegistry').get('ws-1').path })
    assert.ok(queried.length > before, '已有长期会话返回前仍核对')
    for (const trigger of [
        () => h.ctx.core.sessions.assign(id, 'worker', { label: '项目会话' }),
        () => h.handlers.get('session/event')({ id }, { type: 'model/selection' }),
        () => h.handlers.get('agent/created')({ agent: h.agents.get(id) }),
    ]) {
        const count = queried.length
        await trigger()
        await sleep(0)
        assert.ok(queried.length > count)
    }
    assert.equal(resourceReports(h).length, 0)
})

test('R8：没有实际项目 worker 时不按插件默认模型推断资源能力', async t => {
    for (const defaultModel of ['agent-sdk/opus', 'cli-development_fake/sample', 'native-development_fake/sample']) {
        const h = await harness({ config: { defaultModel } })
        t.after(h.dispose)
        await sleep(0)
        assert.equal(resourceReports(h).length, 0)
    }
})
