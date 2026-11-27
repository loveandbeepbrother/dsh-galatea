/** development_fake：正式 SDK 登记，本地离线 query；真实角色、设置与 fiber.update，不联网、不读登录。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as Executor from '../index.js'
import * as Context from '../../framework/context/index.js'
import { createUserMessage, makeHarness, SessionId, waitFor } from '../../framework/test/harness.mjs'
import { settingsCall } from '../../framework/test/context-settings-helper.mjs'

const BY = { kind: 'program', plugin: 'development_fake' }
async function setup(t) {
    const h = await makeHarness(t, { coreConfig: { contentDirectory: '', starter: false } })
    const key = `__development_fake_sdk_${Math.random().toString(36).slice(2)}`
    const seen = { queries: [], active: 0, finish: false }
    globalThis[key] = seen
    t.after(() => { delete globalThis[key] })
    const path = join(h.root, 'development-fake-fallback-sdk.mjs')
    await writeFile(path, `// development_fake 离线 query，正常 result 后可继续同一个query或自然结束。
export async function* query({ prompt, options }) {
    const seen = globalThis[${JSON.stringify(key)}];
    const record = { settings: structuredClone(options.settings), prompts: 0, ended: false };
    seen.queries.push(record); seen.active++;
    try { for await (const message of prompt) {
        record.prompts++;
        yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: 'development_fake 答复' }], usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: 'result', subtype: 'success', is_error: false, result: 'development_fake 答复', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } };
        if (seen.finish) return;
    } } finally { record.ended = true; seen.active--; }
}`)
    const executor = await h.ctx.plugin(Executor.default ?? Executor, { sdkEntry: path, defaultCwd: h.root, auth: 'existing-login', autoCompactWindow: 777_000 })
    t.after(() => executor.dispose())
    const config = { remindFrom: 0, fallbackCompactAt: 670_000, fallbackCompactAtRoles: { team: 290_000, background: 0 } }
    const context = await h.ctx.plugin(Context, config)
    t.after(() => context.dispose())
    const probe = await h.pluginContext('development-fake-sdk-roles')
    const admit = probe.core.turnGate.register('team', { admit: () => ({ ok: true }) }); t.after(admit)
    const agents = new Map()
    const create = async (id, role) => {
        if (role) await h.ctx.core.sessions.assign(id, role, { by: BY, ...role === 'team' ? { team: 'development-fake-sdk-team', member: id } : {} })
        const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: h.root, agentPreset: 'plain-preset' }, agentOptions: { provider: 'agent-sdk', model: 'development-fake-model' }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
        t.after(() => handle.dispose()); agents.set(id, handle.agent)
        await h.ctx.sessions.flush(handle.agent.session)
        await h.ctx.context.usage(id)
        return handle.agent
    }
    const turn = async id => {
        const before = (await h.turnEnds(id)).length, agent = agents.get(id)
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'development_fake SDK 输入' }], source: { kind: 'user' } }))
        await waitFor(async () => agent.status === 'idle' && (await h.turnEnds(id)).length > before, 'development_fake SDK轮末')
    }
    return { h, config, context, seen, create, turn }
}
test('development_fake F20 正式SDK两个会话新query分别收到角色线和默认线', async t => {
    const e = await setup(t); e.seen.finish = true
    await e.create('development-fake-sdk-role', 'team'); await e.create('development-fake-sdk-plain')
    await e.turn('development-fake-sdk-role'); await e.turn('development-fake-sdk-plain')
    assert.deepEqual(e.seen.queries.map(x => x.settings.autoCompactWindow), [290_000, 670_000])
})
test('development_fake F21 热更新不改变已开query；自然结束之后新query用新线', async t => {
    const e = await setup(t), id = 'development-fake-sdk-hot'
    await e.create(id, 'team'); await e.turn(id)
    const old = e.seen.queries[0]
    assert.equal(old.settings.autoCompactWindow, 290_000); assert.equal(old.ended, false)
    await e.context.update({ ...e.config, fallbackCompactAtRoles: { team: 340_000 } })
    assert.equal(e.seen.queries.length, 1); assert.equal(old.ended, false); assert.equal(old.settings.autoCompactWindow, 290_000)
    e.seen.finish = true
    await e.turn(id)
    assert.equal(old.prompts, 2, '已有query继续处理，不被实现强关')
    await waitFor(() => old.ended, 'development_fake query正常结束')
    await e.turn(id)
    assert.deepEqual(e.seen.queries.map(x => x.settings.autoCompactWindow), [290_000, 340_000])
})
test('development_fake F22 清覆盖回角色零值，新query不传参数、不回SDK非零默认', async t => {
    const e = await setup(t), id = 'development-fake-sdk-zero'; e.seen.finish = true
    await e.create(id, 'background')
    await settingsCall(e.h, { action: 'set', scope: 'session', id, name: 'context.fallbackCompactAt', value: 130_000 })
    await e.h.ctx.context.usage(id); await e.turn(id)
    await settingsCall(e.h, { action: 'clear', scope: 'session', id, name: 'context.fallbackCompactAt' })
    await e.h.ctx.context.usage(id); await e.turn(id)
    assert.deepEqual(e.seen.queries.map(x => x.settings.autoCompactWindow), [130_000, undefined])
    assert.equal(Object.hasOwn(e.seen.queries[1].settings, 'autoCompactWindow'), false)
})
