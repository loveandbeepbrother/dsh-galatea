/** 原生子代理的核心写工具边界；所有会话与内容均为 development_fake 样本。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { join } from 'node:path'

import { setup, mountAll, contentSnapshot, filesUnder, call, visible, childOf, denied, WRITES } from './subagent-writes-harness.mjs'

test('中枢的原生子代理不能带 book 写项目便签，没有文件变更或留痕', async t => {
    const { h, hub, child, project } = await setup(t)
    const args = { action: 'add', book: h.ctx.notes.projectBook(project.id), body: '样本进度' }
    const before = await h.ctx.core.content.list()
    await assert.rejects(call(h, child, 'assistant_note_write', args), { message: denied('assistant_note_write') })
    assert.deepEqual(await h.ctx.core.content.list(), before)
    const result = JSON.parse(await call(h, hub, 'assistant_note_write', args))
    assert.equal(result.book, args.book, '中枢本人仍能写项目本子')
})

test('现状核对：24 个已装公开写工具逐个挡调用、隐藏清单，无副作用或留痕，每会话每工具只报告第一次', async t => {
    const { h, hub, child } = await setup(t)
    await mountAll(t, h)
    const reports = []
    h.ctx.core.onReport(entry => { if (entry.kind === 'core/subagent-write-denied') reports.push(entry) })
    const hubTools = await visible(h, hub)
    const childTools = await visible(h, child)
    assert.equal(reports.length, 0, '筛清单不是一次实际的写工具调用')
    const before = await contentSnapshot(h)
    const storesBefore = await filesUnder(join(h.root, 'home', 'storages'))
    const hubEvents = hub.session.snapshotEvents()
    for (const name of WRITES) {
        assert.equal(h.ctx.core.toolMeta(name).effect, 'write', `${name} 的真实声明是写`)
        assert.equal(h.ctx.core.subagentAllowed(name), false, `${name} 默认不给子代理`)
        assert.ok(hubTools.includes(name), `${name} 仍交给中枢`)
        assert.ok(!childTools.includes(name), `${name} 不交给子代理`)
        // 参数校验之前就挡：不把模块的参数报错误算成权限拒绝。
        for (let attempt = 0; attempt < 2; attempt++) {
            await assert.rejects(call(h, child, name), { message: denied(name) })
            assert.equal(reports.filter(entry => entry.data.tool === name).length, 1)
        }
        const report = reports.find(entry => entry.data.tool === name)
        assert.equal(report.sessionId, 'sample-subagent', '报告记实际子代理而非中枢')
        assert.equal(report.text, denied(name))
    }
    assert.deepEqual(await contentSnapshot(h), before, '工作文件与提交列表不变')
    assert.equal(reports.length, WRITES.length)
    assert.deepEqual(await filesUnder(join(h.root, 'home', 'storages')), storesBefore, '项目任务、team、心智等存储没有变更留痕')
    assert.deepEqual(hub.session.snapshotEvents(), hubEvents, '没有向中枢投递或记录副作用')
    assert.deepEqual(JSON.parse(await call(h, hub, 'assistant_work_status')), [], '没有启动持续工作')
    assert.deepEqual(JSON.parse(await call(h, hub, 'assistant_task_status')).tasks, [], '没有派发任务')
    assert.deepEqual(JSON.parse(await call(h, hub, 'assistant_delegate_status')), [], '没有创建派活记录')
    assert.deepEqual(JSON.parse(await call(h, hub, 'team_list')), [], '没有名册、消息或批准记录')
    const another = await childOf(t, h, 'sample-hub', 'sample-subagent-two')
    await assert.rejects(call(h, another, 'assistant_note_write'), { message: denied('assistant_note_write') })
    assert.equal(reports.filter(entry => entry.data.tool === 'assistant_note_write').length, 2, '另一个会话有自己的首次报告')
})

test('子代理沿中枢身份，能从工具清单找到并读回中枢的记忆', async t => {
    const { h, hub, child } = await setup(t)
    const memory = JSON.parse(await call(h, hub, 'assistant_memory_write', { title: '样本记忆', summary: '公开测试样本', body: '样本正文' }))
    const name = 'assistant_memory_read'
    assert.ok((await visible(h, child)).includes(name))
    assert.equal(JSON.parse(await call(h, child, name, { id: memory.id })).body, '样本正文')
})

const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }

test('核心身份保留实际子代理；显式放开写可调用，默认写本人可调，上游与执行方工具不受影响', async t => {
    const { h, hub, child } = await setup(t)
    assert.deepEqual(h.ctx.core.caller({ agent: child }), {
        kind: 'session', sessionId: 'sample-hub', role: 'hub', viaSubagent: { sessionId: 'sample-subagent' },
    })
    const nested = await childOf(t, h, 'sample-subagent', 'sample-nested')
    assert.deepEqual(h.ctx.core.caller({ agent: nested }), {
        kind: 'session', sessionId: 'sample-hub', role: 'hub', viaSubagent: { sessionId: 'sample-nested' },
    })
    assert.deepEqual(h.ctx.core.caller({ agent: hub }), { kind: 'session', sessionId: 'sample-hub', role: 'hub' })
    const plugin = await h.pluginContext('development_fake-subagent-tools')
    const hits = []
    for (const [name, meta] of [
        ['sample_read', { effect: 'read' }],
        ['sample_write', { effect: 'write' }],
        ['sample_allowed_write', { effect: 'write', subagent: true }],
    ]) plugin.core.tool(defineTool({ name, description: name, parameters: {}, output, execute: () => { hits.push(name); return 'ok' } }), meta)
    assert.throws(() => plugin.core.tool(defineTool({ name: 'sample_bad', description: 'bad', parameters: {}, output, execute: () => 'bad' }), { subagent: 'true' }), /subagent/)
    assert.equal(h.ctx.core.subagentAllowed('sample_read'), true)
    assert.equal(h.ctx.core.subagentAllowed('sample_write'), false)
    assert.equal(h.ctx.core.subagentAllowed('sample_allowed_write'), true)
    const list = await visible(h, child)
    assert.ok(list.includes('sample_allowed_write'))
    assert.ok(!list.includes('sample_write'))
    await assert.rejects(call(h, child, 'sample_write'), { message: denied('sample_write') })
    assert.deepEqual(hits, [], '被拒没有运行工具实现')
    assert.equal(await call(h, child, 'sample_allowed_write'), 'ok')
    assert.equal(await call(h, child, 'sample_read'), 'ok')
    assert.equal(await call(h, hub, 'sample_write'), 'ok')
    let upstream
    await h.ctx.plugin({ name: 'development_fake-upstream', inject: ['tools'], apply(ctx) {
        ctx.tools.register(defineTool({ name: 'sample_upstream_write', description: '上游样本', parameters: {}, output, execute: () => { upstream = true; return 'ok' } }))
    } })
    plugin.core.declareTool('sample_upstream_write', { effect: 'write' })
    assert.equal(h.ctx.core.subagentAllowed('sample_upstream_write'), true, '只管 core.tool 注册的工具')
    assert.equal(h.ctx.core.subagentAllowed('sample_executor_own_tool'), true, '未知执行方工具不受影响')
    assert.ok((await visible(h, child)).includes('sample_upstream_write'))
    assert.equal(await call(h, child, 'sample_upstream_write'), 'ok')
    assert.equal(upstream, true)
    const orphan = { session: { id: 'sample-orphan', header: { origin: 'subagent' } } }
    await assert.rejects(call(h, orphan, 'sample_write'), { message: denied('sample_write') })
})
