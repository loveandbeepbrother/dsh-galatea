/** 真实核心、等待存储域和会话日志；路由及日志内容显式为 development_fake，不调用提供方。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import * as Delegate from '../index.js'
import { makeHarness, waitFor } from '../../framework/test/harness.mjs'

const BY = { kind: 'program', plugin: 'development_fake-delegate-test' }

test('真实装配：自动登记先于路由启动，严格存储保存截断标记，完整结果经状态工具读取，模块重开不新增交回', async t => {
    {
        const h = await makeHarness(t, { controller: true })
        const owner = await h.createSession('sample-delegate-owner')
        await h.ctx.core.sessions.setHub('sample-delegate-owner', { by: BY })
        const child = await h.createSession('sample-delegate-child')
        const text = '😀编出的全文'.repeat(20)
        child.session.append('turn/start', { turn: 1 })
        child.session.append('assistant/message', { turn: 1, step: 1,
            message: { role: 'assistant', content: [{ type: 'text', text }] },
        }, { surfaceOp: 'append' })
        child.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        assert.equal(await h.ctx.sessions.flush(child.session), true)
        const who = h.ctx.core.caller({ agent: owner })
        let finish
        const route = {
            name: 'development_fake-route', available: () => ({ ok: true }), async check() {},
            async start({ jobId }) {
                const rows = h.ctx.core.waits.list(who)
                assert.equal(rows.length, 1, '登记在路由开始之前就落盘')
                assert.equal(rows[0].ref, jobId)
                assert.equal(rows[0].state, 'waiting')
                return { sessions: { child: 'sample-delegate-child' }, done: new Promise(resolve => { finish = resolve }) }
            },
            usage: async () => ({ inputTokens: 1, cacheReadTokens: 2, outputTokens: 3, steps: 1 }),
            async cleanup() {},
        }
        const mount = () => h.ctx.plugin({ ...Delegate,
            apply: (ctx, config) => Delegate.apply(ctx, config, { routes: [route] }),
        }, {
            routes: { [route.name]: { enabled: true } }, defaultRoute: route.name, outputChars: 5,
            models: { sample: { provider: 'development_fake', model: 'sample-model' } },
        })
        let fiber = await mount()
        const call = async (name, args) => JSON.parse(await h.ctx.tools.get(name).execute(args, { agent: owner }))
        const started = await call('assistant_delegate', { model: 'sample', task: '编出的集成测试任务', cwd: h.workDirectory })
        finish({ text })
        await waitFor(() => h.ctx.core.waits.list(who)[0]?.state === 'ended', '派活结束持久化到等待登记')
        const row = h.ctx.core.waits.list(who)[0]
        assert.equal(row.kind, 'delegate-job')
        assert.deepEqual(row.result.usage, { inputTokens: 1, cacheReadTokens: 2, outputTokens: 3, steps: 1 })
        assert.ok(row.result.text.includes(text), '等待服务收到全文，不受任务记录摘要长度限制')
        const saved = await call('assistant_delegate_status', { jobId: started.jobId })
        assert.equal(saved.truncated, true)
        assert.equal(saved.totalChars, Array.from(text).length)
        assert.equal(saved.result, Array.from(text).slice(0, 5).join(''))
        assert.equal((await call('assistant_delegate_status', { jobId: started.jobId, fullText: true })).result, text)
        await fiber.dispose()
        fiber = await mount()
        t.after(() => fiber.dispose())
        await waitFor(async () => (await call('assistant_delegate_status', { jobId: started.jobId })).state === 'done', '任务存储重开')
        assert.equal((await call('assistant_delegate_status', { jobId: started.jobId, fullText: true })).result, text)
        assert.equal(h.ctx.core.waits.list(who).length, 1)
        assert.equal(h.ctx.core.waits.list(who)[0].id, row.id)
    }

    // 无子会话路由清理后，按实际等待通知提示取到全文，重开模块仍可取
    {
        let time = Date.now()
        const h = await makeHarness(t, { controller: true, coreDeps: { now: () => time, timers: { set: () => 1, clear() {} } } })
        const owner = await h.createSession('development_fake-no-child-owner')
        await h.ctx.core.sessions.assign('development_fake-no-child-owner', 'worker', { by: BY })
        const who = h.ctx.core.caller({ agent: owner })
        const text = '😀完整正文'.repeat(5000) + '唯一结尾'
        let cleanups = 0
        const route = { name: 'development_fake-no-child', available: () => ({ ok: true }), async check() {},
            start: async () => ({ done: Promise.resolve({ text }) }),
            usage: async () => ({ inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, steps: 1 }),
            async cleanup() { cleanups++ },
        }
        const mount = () => h.ctx.plugin({ ...Delegate, apply: (ctx, config) => Delegate.apply(ctx, config, { routes: [route] }) }, {
            routes: { [route.name]: { enabled: true } }, defaultRoute: route.name, outputChars: 3,
            models: { sample: { provider: 'development_fake', model: 'sample-model' } },
        })
        let fiber = await mount()
        t.after(() => fiber.dispose())
        const call = async args => JSON.parse(await h.ctx.tools.get('assistant_delegate_status').execute(args, { agent: owner }))
        const job = JSON.parse(await h.ctx.tools.get('assistant_delegate').execute({ model: 'sample', task: '无日志路由全文回归', cwd: h.workDirectory }, { agent: owner }))
        await waitFor(() => cleanups === 1 && h.ctx.core.waits.list(who)[0]?.state === 'ended', '清理后等待结局持久化')
        time += 10000
        await h.ctx.core._parts.waits.sweep()
        const messages = await h.inputMessages('development_fake-no-child-owner')
        const notice = messages.flatMap(message => message.content).filter(block => block.type === 'text').map(block => block.text).join('\n')
        const hint = /assistant_delegate_status\(\{ jobId: ("[^"]+"), fullText: true \}\)/.exec(notice)
        assert.ok(hint, '真正投递到发起会话的截断提示')
        assert.equal(JSON.parse(hint[1]), job.jobId)
        const args = { jobId: JSON.parse(hint[1]), fullText: true }
        assert.equal((await call(args)).result, text)
        assert.equal((await call({ jobId: job.jobId })).result, Array.from(text).slice(0, 3).join(''))
        await fiber.dispose(); fiber = await mount()
        assert.equal((await call(args)).result, text)
        assert.equal(h.ctx.core.waits.list(who).length, 1)
        assert.equal(cleanups, 1)
    }
})
