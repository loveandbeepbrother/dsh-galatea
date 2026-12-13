/** 用真实 CLI 插件和本地 development_fake agy 进程验证账号模式的模型回退。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'

import { CliAdapter } from '../adapter.js'
import { Config, inject, MODEL_FALLBACK_SOURCE, wire } from '../index.js'
import { ACCOUNT_OPENING_LEAD } from '../prompt.js'
import { SessionId, createUserMessage, makeHarness, waitFor } from '../../framework/test/harness.mjs'

const FAKE_AGY = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url))
const GEMINI = 'gemini-4-neon'
const OPUS = 'claude-opus-5-5'
const COOLDOWN = 30 * 60_000
const OPENING = 'development_fake 人格开头'
const HARD_QUOTA = 'MODEL_QUOTA_EXHAUSTED'

const answer = (conversationId, text = '已继续完成。') => ({
    conversationId,
    steps: [{ do: 'text', model: false, text }, { do: 'stop' }],
})
const quotaError = (error = HARD_QUOTA) => ({ do: 'result', status: 'ERROR', error, exit: 1 })

function arg(entry, flag) {
    const index = entry.argv.indexOf(flag)
    return index === -1 ? undefined : entry.argv[index + 1]
}

function models(starts) {
    return starts.map(entry => arg(entry, '--model'))
}

function assertContinuation(entry, conversationId, original) {
    assert.equal(arg(entry, '--conversation'), conversationId)
    assert.match(entry.prompt, /额度耗尽/)
    assert.match(entry.prompt, /同一对话/)
    for (const line of [original, OPENING, ACCOUNT_OPENING_LEAD]) assert.ok(!entry.prompt.includes(line), line)
}

async function setup(t, { simulateQuotaExhausted, effort = 'xhigh', onSend } = {}) {
    const h = await makeHarness(t, { coreConfig: { effort: { default: effort } } })
    h.ctx.core.segment({ name: 'persona', order: 1, audience: 'opening', text: () => OPENING, onChange: 'full' })
    const reports = []
    t.after(h.ctx.core.onReport(entry => reports.push(entry)))
    const sent = []
    h.ctx.core.tool(defineTool({
        name: 'development_fake_channel_send',
        description: '记录一次本地测试发送',
        parameters: { text: { type: 'string' } },
        output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
        execute: async ({ text }) => {
            sent.push(text)
            await onSend?.()
            return 'development_fake 已发送'
        },
    }), { effect: 'write' })
    const scripts = new Map()
    const bound = []
    const settled = []
    let now = Date.now()
    const config = Config({
        node: process.execPath,
        dataRoot: join(h.root, 'cli-data'),
        defaultCwd: h.workDirectory,
        minCommitMB: 0,
        retry: { maxRetries: 0 },
        drivers: { agy: { auth: 'account', path: 'fake-agy', versions: ['1.5.21'] } },
    })
    const plugin = {
        name: 'cli-model-fallback-test',
        inject,
        apply: (ctx, value) => wire(ctx, value, {
            now: () => now,
            simulateQuotaExhausted,
            queryQuota: async () => ({ ok: false, entries: [] }),
            startupDelayMs: 3_600_000,
            verify: async () => ({ ok: true, version: '1.5.21' }),
            apiKey: async () => assert.fail('账号模式不读取 API key'),
            jobs: {
                prepare: async (id) => ({ args, cwd, env }) => {
                    const script = scripts.get(id)
                    const scenario = script?.remaining.shift()
                    assert.ok(scenario, `会话 ${id} 意外起进程 ${JSON.stringify(args)}`)
                    return spawn(process.execPath, [FAKE_AGY, ...args], {
                        cwd,
                        env: { ...env, FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: script.log },
                        stdio: ['pipe', 'pipe', 'pipe'],
                        windowsHide: true,
                    })
                },
                end: async () => false,
                close() {},
            },
            wrapHooks: hooks => ({
                ...hooks,
                bindTurn(sessionId, hookTurn, options) {
                    bound.push({ sessionId, hookTurn: String(hookTurn), turn: options.turn })
                    return hooks.bindTurn(sessionId, hookTurn, options)
                },
                run(event, input) {
                    if (event === 'turnSettled') settled.push({ hookTurn: String(input.turn), record: input.record })
                    return hooks.run(event, input)
                },
            }),
        }),
    }
    let fiber
    const install = async () => {
        if (fiber !== undefined) await fiber.dispose()
        fiber = await h.ctx.plugin(plugin, config)
        const adapter = h.ctx.llm.adapters.get('cli-agy').adapter
        assert.ok(adapter instanceof CliAdapter)
        return adapter
    }
    const adapter = await install()
    t.after(() => fiber.dispose())
    let index = 0
    return {
        config, adapter, install, bound, settled, sent, reports,
        now: () => now,
        setTime: value => { now = value },
        async session(id, model = GEMINI, role) {
            if (role) await h.ctx.core.sessions.assign(id, role, { by: { kind: 'program', plugin: 'test' } })
            const handle = await h.ctx.agents.create({
                sessionId: SessionId(id),
                meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' },
                agentOptions: { provider: 'cli-agy', model },
                setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') },
            })
            t.after(() => handle.dispose())
            return handle.agent
        },
        async turn(agent, message, scenarios, source = { kind: 'user' }) {
            const id = String(agent.session.id)
            const turn = ++index
            const log = join(h.root, `development_fake-agy-${turn}.jsonl`)
            const remaining = await Promise.all(scenarios.map(async (scenario, i) => {
                const path = join(h.root, `development_fake-agy-${turn}-${i}.json`)
                await writeFile(path, JSON.stringify(scenario))
                return path
            }))
            await writeFile(log, '')
            scripts.set(id, { remaining, log })
            const before = (await h.turnEnds(id)).length
            agent.followup(createUserMessage({ content: [{ type: 'text', text: message }], source }))
            await waitFor(async () => (await h.turnEnds(id)).length > before && agent.status === 'idle', `${id} 第 ${turn} 轮结束`, 400)
            const ends = await h.turnEnds(id)
            const reason = ends[before].data.reason
            const diagnostics = JSON.stringify({
                reasons: ends.slice(before).map(entry => entry.data.reason),
                reports: reports.filter(entry => entry.sessionId === id).map(entry => [entry.kind, entry.text]),
            })
            assert.equal(ends.length, before + 1, diagnostics)
            assert.equal(remaining.length, 0, diagnostics)
            const rows = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
            return { reason, starts: rows.filter(row => row.kind === 'start'), http: rows.filter(row => row.kind === 'http') }
        },
        async switchNotes(agent) {
            return [...await h.userMessages(String(agent.session.id)), ...agent.inbox.nextTurn, ...agent.inbox.nextStep]
                .filter(message => message.source?.kind === MODEL_FALLBACK_SOURCE)
                .map(message => message.content.map(block => block.text).join(''))
        },
    }
}

test('Gemini 池回退续接同一对话和 DSH 轮，按池试探并逐会话记录切换', { timeout: 60_000 }, async t => {
    const f = await setup(t)
    assert.equal(f.config.drivers.agy.fallbackModel, OPUS)
    assert.equal(f.config.drivers.agy.fallbackCooldownMinutes, 30)
    const a = await f.session('fallback-a')
    const b = await f.session('fallback-b')
    const firstInput = '发送一次进度，随后继续整理。'
    const sent = 'development_fake 进度已确认'
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'development_fake_channel_send', arguments: { text: sent },
    } }
    const first = await f.turn(a, firstInput, [
        { conversationId: 'agy-a', steps: [{ do: 'http', target: 'mcp', token: 'mcp', body: call }, quotaError()] },
        answer('agy-unexpected-new'),
    ])
    assert.equal(first.reason.kind, 'completed', JSON.stringify(first.reason))
    assert.deepEqual(models(first.starts), [`${GEMINI}-xhigh`, `${OPUS}-high`])
    const [gemini, opus] = first.starts
    assert.equal(arg(gemini, '--conversation'), undefined)
    assert.ok(gemini.prompt.includes(firstInput))
    assert.ok(gemini.prompt.includes(OPENING))
    assert.ok(gemini.prompt.includes(ACCOUNT_OPENING_LEAD))
    assertContinuation(opus, 'agy-a', firstInput)
    assert.deepEqual(f.sent, [sent])
    assert.equal(first.http.length, 1)
    assert.equal(first.http[0].status, 200)
    const hookTurns = first.starts.map(entry => entry.env.turn)
    assert.notEqual(hookTurns[0], hookTurns[1])
    assert.deepEqual(f.settled.map(entry => [entry.hookTurn, entry.record.ok]), [[hookTurns[0], false], [hookTurns[1], true]])
    const bindings = f.bound.filter(entry => hookTurns.includes(entry.hookTurn))
    assert.deepEqual(new Set(bindings.map(entry => entry.hookTurn)), new Set(hookTurns))
    assert.deepEqual(new Set(bindings.map(entry => entry.sessionId)), new Set(['fallback-a']))
    assert.ok(bindings[0].turn)
    assert.ok(bindings.every(entry => entry.turn === bindings[0].turn))
    assert.equal(f.adapter.quota.limited(), false)
    assert.equal(f.adapter.poolFallback.gemini.retryAt, f.now() + COOLDOWN)

    const opusSession = await f.session('fallback-direct-opus', OPUS)
    const direct = await f.turn(opusSession, '直接使用 Claude 池。', [answer('agy-direct-opus')])
    assert.equal(direct.reason.kind, 'completed')
    assert.deepEqual(models(direct.starts), [`${OPUS}-high`])
    assert.deepEqual(await f.switchNotes(opusSession), [])
    assert.equal(f.adapter.poolFallback.gemini.active, true)
    assert.equal(f.adapter.poolFallback.claude.active, false)

    const next = await f.turn(a, '确认会话继续。', [answer('agy-unexpected-new')])
    assert.deepEqual(models(next.starts), [`${OPUS}-high`])
    assert.equal(arg(next.starts[0], '--conversation'), 'agy-a')
    assert.ok(next.starts[0].prompt.includes('确认会话继续。'))
    const other = await f.turn(b, '在另一会话处理新任务。', [answer('agy-b')])
    assert.deepEqual(models(other.starts), [`${OPUS}-high`])
    assert.ok(other.starts[0].prompt.includes('在另一会话处理新任务。'))
    for (const agent of [a, b]) {
        const notes = await f.switchNotes(agent)
        assert.equal(notes.length, 1)
        assert.match(notes[0], /额度耗尽.*自动切换/)
    }

    f.setTime(f.adapter.poolFallback.gemini.retryAt)
    const resetsAt = f.now() + 60_000
    const probeInput = '到期试探额度。'
    const failedProbe = await f.turn(a, probeInput, [
        { steps: [quotaError(`${HARD_QUOTA}: quota will reset at ${new Date(resetsAt).toISOString()}`)] },
        answer('agy-unexpected-new'),
    ])
    assert.equal(failedProbe.reason.kind, 'completed', JSON.stringify(failedProbe.reason))
    assert.deepEqual(models(failedProbe.starts), [`${GEMINI}-xhigh`, `${OPUS}-high`])
    assert.equal(arg(failedProbe.starts[0], '--conversation'), 'agy-a')
    assertContinuation(failedProbe.starts[1], 'agy-a', probeInput)
    assert.equal(f.adapter.poolFallback.gemini.active, true)
    assert.equal(f.adapter.poolFallback.gemini.probing, false)
    assert.equal(f.adapter.poolFallback.gemini.retryAt, resetsAt + 30_000)
    assert.equal((await f.switchNotes(a)).length, 1)
    assert.equal(f.adapter.quota.limited(), false)

    f.setTime(resetsAt + 29_999)
    assert.deepEqual(models((await f.turn(a, '仍在等待额度。', [answer('agy-unexpected-new')])).starts), [`${OPUS}-high`])
    f.setTime(resetsAt + 30_000)
    const recovered = await f.turn(a, '额度到期后继续。', [answer('agy-unexpected-new')])
    assert.equal(recovered.reason.kind, 'completed')
    assert.deepEqual(models(recovered.starts), [`${GEMINI}-xhigh`])
    assert.equal(f.adapter.poolFallback.gemini.active, false)
    assert.equal(f.adapter.poolFallback.gemini.probing, false)
    const otherRecovered = await f.turn(b, '另一会话也继续。', [answer('agy-unexpected-new')])
    assert.deepEqual(models(otherRecovered.starts), [`${GEMINI}-xhigh`])
    assert.equal(arg(otherRecovered.starts[0], '--conversation'), 'agy-b')
    for (const agent of [a, b]) {
        const notes = await f.switchNotes(agent)
        assert.equal(notes.length, 2)
        assert.match(notes[1], /额度已恢复.*自动切回/)
    }
    assert.deepEqual(f.reports.filter(row => row.kind.startsWith('cli/model-fallback')).map(row => [row.kind, row.sessionId]), [
        ['cli/model-fallback', 'fallback-a'], ['cli/model-fallback', 'fallback-b'],
        ['cli/model-fallback-recovered', 'fallback-a'], ['cli/model-fallback-recovered', 'fallback-b'],
    ])
    assert.deepEqual(f.sent, [sent])
})

test('init 前硬配额保留原输入，两池都有硬配额时关闭额度闸门并返回 USAGE_LIMIT', { timeout: 60_000 }, async t => {
    const f = await setup(t)
    const agent = await f.session('fallback-both-pools')
    const preInit = await f.turn(agent, '原样送达这句。', [
        { noInit: true, steps: [{ do: 'stderr', text: HARD_QUOTA }, { do: 'exit', code: 1 }] },
        answer('agy-first-delivery'),
    ])
    assert.equal(preInit.reason.kind, 'completed', JSON.stringify(preInit.reason))
    assert.deepEqual(models(preInit.starts), [`${GEMINI}-xhigh`, `${OPUS}-high`])
    const [gemini, opus] = preInit.starts
    assert.equal(arg(opus, '--conversation'), undefined)
    assert.equal(opus.prompt, gemini.prompt)
    assert.ok(opus.prompt.includes('原样送达这句。'))
    assert.ok(opus.prompt.includes(OPENING))
    assert.equal(f.adapter.quota.limited(), false)

    f.setTime(f.adapter.poolFallback.gemini.retryAt)
    const exhausted = await f.turn(agent, '校验两池同时用尽。', [
        { steps: [quotaError()] },
        { steps: [quotaError()] },
    ])
    assert.deepEqual(models(exhausted.starts), [`${GEMINI}-xhigh`, `${OPUS}-high`])
    assertContinuation(exhausted.starts[1], 'agy-first-delivery', '校验两池同时用尽。')
    assert.equal(exhausted.reason.error?.code, 'USAGE_LIMIT', JSON.stringify(exhausted.reason))
    assert.equal(f.adapter.quota.limited(), true)
    const blocked = await f.turn(agent, '闸门关闭后的新输入。', [])
    assert.equal(blocked.reason.error?.code, 'USAGE_LIMIT', JSON.stringify(blocked.reason))
    assert.deepEqual(blocked.starts, [])
})

test('续接在 init 前撞配额且已有插话记录时，回退新对话重算输入', { timeout: 60_000 }, async t => {
    const f = await setup(t)
    const sessionId = 'fallback-unconfirmed-conversation'
    const agent = await f.session(sessionId)
    await f.turn(agent, '先建对话。', [answer('agy-old')])
    const shown = createUserMessage({ content: [{ type: 'text', text: '旧对话里交过的插话。' }], source: { kind: 'user' } })
    f.adapter.steerShown.set(sessionId, new Set([String(shown.id)]))
    const converse = f.adapter.converse.bind(f.adapter)
    f.adapter.converse = (id, options, ...rest) =>
        converse(id, { ...options, messages: [...options.messages.slice(0, -1), shown, options.messages.at(-1)] }, ...rest)

    const result = await f.turn(agent, '这轮的新输入。', [
        { noInit: true, steps: [{ do: 'stderr', text: HARD_QUOTA }, { do: 'exit', code: 1 }] },
        answer('agy-rebuilt'),
    ])
    assert.equal(result.reason.kind, 'completed', JSON.stringify(result.reason))
    const [original, rebuilt] = result.starts
    assert.equal(arg(original, '--conversation'), 'agy-old')
    assert.doesNotMatch(original.prompt, /旧对话里交过的插话/)
    assert.equal(arg(rebuilt, '--conversation'), undefined)
    assert.match(rebuilt.prompt, /旧对话里交过的插话/)
    assert.match(rebuilt.prompt, /这轮的新输入/)
    assert.match(rebuilt.prompt, new RegExp(OPENING))
    assert.deepEqual(f.adapter.steerSeen(sessionId), new Set())
})

test('进程前模拟 Gemini 硬配额，重装插件后只恢复已保存的对话', { timeout: 60_000 }, async t => {
    const calls = []
    let simulate = false
    const f = await setup(t, {
        simulateQuotaExhausted(info) {
            calls.push(info)
            return simulate && info.model === GEMINI ? HARD_QUOTA : null
        },
    })
    const agent = await f.session('fallback-restart')
    const original = await f.turn(agent, '先建立正常对话。', [answer('agy-restart')])
    assert.equal(original.reason.kind, 'completed', JSON.stringify(original.reason))
    assert.deepEqual(models(original.starts), [`${GEMINI}-xhigh`])
    simulate = true
    const injected = await f.turn(agent, '模拟失败前的新话。', [answer('agy-unexpected-new')])
    assert.equal(injected.reason.kind, 'completed', JSON.stringify(injected.reason))
    assert.deepEqual(models(injected.starts), [`${OPUS}-high`])
    assert.equal(arg(injected.starts[0], '--conversation'), 'agy-restart')
    assert.ok(injected.starts[0].prompt.includes('模拟失败前的新话。'))
    assert.deepEqual(calls, [
        { sessionId: 'fallback-restart', model: GEMINI, conversationId: null },
        { sessionId: 'fallback-restart', model: GEMINI, conversationId: 'agy-restart' },
        { sessionId: 'fallback-restart', model: OPUS, conversationId: 'agy-restart' },
    ])
    assert.equal(f.adapter.poolFallback.gemini.active, true)
    assert.equal(f.adapter.poolFallback.gemini.retryAt, f.now() + COOLDOWN)
    assert.equal(f.adapter.quota.limited(), false)

    simulate = false
    const restarted = await f.install()
    assert.notEqual(restarted, f.adapter)
    const afterRestart = await f.turn(agent, '重装后继续原对话。', [answer('agy-unexpected-new')])
    assert.equal(afterRestart.reason.kind, 'completed', JSON.stringify(afterRestart.reason))
    assert.deepEqual(models(afterRestart.starts), [`${GEMINI}-xhigh`])
    assert.equal(arg(afterRestart.starts[0], '--conversation'), 'agy-restart')
    assert.equal(restarted.poolFallback.gemini.active, false)
    assert.equal(restarted.quota.limited(), false)
    assert.equal(restarted.sessionFallback.size, 0)
    assert.equal((await f.switchNotes(agent)).length, 1)
})

test('Claude 池回退按会话档位续接 Gemini，额度恢复后各会话切回原模型', { timeout: 60_000 }, async t => {
    const f = await setup(t, { effort: 'high' })
    assert.equal(f.config.drivers.agy.claudeFallbackModel, GEMINI)
    const a = await f.session('fallback-claude-a', OPUS)
    const b = await f.session('fallback-claude-b', OPUS)
    const gemini = await f.session('fallback-direct-gemini')
    const input = '继续完成这一轮。'
    const first = await f.turn(a, input, [
        { conversationId: 'agy-claude-a', steps: [quotaError()] },
        answer('agy-unexpected-new'),
    ])
    assert.equal(first.reason.kind, 'completed')
    assert.deepEqual(models(first.starts), [`${OPUS}-high`, `${GEMINI}-high`])
    assertContinuation(first.starts[1], 'agy-claude-a', input)
    const hookTurns = first.starts.map(entry => entry.env.turn)
    assert.notEqual(hookTurns[0], hookTurns[1])
    const bindings = f.bound.filter(entry => hookTurns.includes(entry.hookTurn))
    assert.deepEqual(new Set(bindings.map(entry => entry.hookTurn)), new Set(hookTurns))
    assert.ok(bindings[0].turn)
    assert.ok(bindings.every(entry => entry.sessionId === 'fallback-claude-a' && entry.turn === bindings[0].turn))
    assert.deepEqual(f.settled.map(entry => [entry.hookTurn, entry.record.ok]), [[hookTurns[0], false], [hookTurns[1], true]])
    assert.equal(f.adapter.poolFallback.claude.active, true)
    assert.equal(f.adapter.poolFallback.claude.retryAt, f.now() + COOLDOWN)
    assert.equal(f.adapter.poolFallback.gemini.active, false)
    assert.equal(f.adapter.quota.limited(), false)

    const direct = await f.turn(gemini, '直接使用 Gemini 池。', [answer('agy-direct-gemini')])
    assert.equal(direct.reason.kind, 'completed')
    assert.deepEqual(models(direct.starts), [`${GEMINI}-high`])
    assert.deepEqual(await f.switchNotes(gemini), [])
    assert.equal(f.adapter.poolFallback.claude.active, true)
    const other = await f.turn(b, '另一会话继续工作。', [answer('agy-claude-b')])
    assert.equal(other.reason.kind, 'completed')
    assert.deepEqual(models(other.starts), [`${GEMINI}-high`])
    for (const agent of [a, b]) {
        const notes = await f.switchNotes(agent)
        assert.equal(notes.length, 1)
        assert.ok(notes[0].includes(`${OPUS} 额度耗尽`))
        assert.ok(notes[0].includes(`自动切换至同账号的 ${GEMINI}-high`))
    }

    f.setTime(f.adapter.poolFallback.claude.retryAt)
    const resetsAt = f.now() + 60_000
    const probeInput = '试探 Claude 池额度。'
    const failedProbe = await f.turn(a, probeInput, [
        { steps: [quotaError(`${HARD_QUOTA}: quota will reset at ${new Date(resetsAt).toISOString()}`)] },
        answer('agy-unexpected-new'),
    ])
    assert.equal(failedProbe.reason.kind, 'completed')
    assert.deepEqual(models(failedProbe.starts), [`${OPUS}-high`, `${GEMINI}-high`])
    assertContinuation(failedProbe.starts[1], 'agy-claude-a', probeInput)
    assert.equal(f.adapter.poolFallback.claude.retryAt, resetsAt + 30_000)
    assert.equal(f.adapter.poolFallback.claude.probing, false)
    assert.equal((await f.switchNotes(a)).length, 1)
    assert.equal(f.adapter.quota.limited(), false)

    f.setTime(resetsAt + 30_000)
    for (const [agent, conversationId] of [[a, 'agy-claude-a'], [b, 'agy-claude-b']]) {
        const recovered = await f.turn(agent, '额度恢复后继续。', [answer('agy-unexpected-new')])
        assert.equal(recovered.reason.kind, 'completed')
        assert.deepEqual(models(recovered.starts), [`${OPUS}-high`])
        assert.equal(arg(recovered.starts[0], '--conversation'), conversationId)
        assert.deepEqual(f.adapter.poolFallback.claude, { active: false, since: null, updatedAt: null, resetsAt: null, retryAt: null, reason: null, probing: false })
        const notes = await f.switchNotes(agent)
        assert.equal(notes.length, 2)
        assert.ok(notes[1].includes(`${OPUS} 额度已恢复`))
        assert.match(notes[1], /自动切回/)
    }
    assert.deepEqual(f.reports.filter(row => row.kind.startsWith('cli/model-fallback')).map(row => [row.kind, row.sessionId]), [
        ['cli/model-fallback', 'fallback-claude-a'], ['cli/model-fallback', 'fallback-claude-b'],
        ['cli/model-fallback-recovered', 'fallback-claude-a'], ['cli/model-fallback-recovered', 'fallback-claude-b'],
    ])
})

test('Claude 首次回退到 Gemini 也耗尽时关闭闸门，不记录切换', { timeout: 60_000 }, async t => {
    const f = await setup(t, { effort: 'high' })
    const agent = await f.session('fallback-claude-first', OPUS)
    const result = await f.turn(agent, '检查两池都耗尽。', [
        { conversationId: 'agy-claude-first', steps: [quotaError()] },
        { steps: [quotaError()] },
    ])
    assert.deepEqual(models(result.starts), [`${OPUS}-high`, `${GEMINI}-high`])
    assertContinuation(result.starts[1], 'agy-claude-first', '检查两池都耗尽。')
    assert.equal(result.reason.error?.code, 'USAGE_LIMIT', JSON.stringify(result.reason))
    assert.equal(f.adapter.poolFallback.claude.active, true)
    assert.equal(f.adapter.poolFallback.gemini.active, true)
    assert.equal(f.adapter.quota.limited(), true)
    assert.equal((await f.switchNotes(agent)).length, 0)
    assert.equal(f.adapter.sessionFallback.size, 0)
    assert.equal(f.adapter.quota.record.resetsAt, null)
})

test('Gemini 旧轮成功后保留并发会话更新的耗尽状态', { timeout: 60_000 }, async t => {
    const resume = Promise.withResolvers()
    const f = await setup(t, { onSend: () => resume.promise })
    const a = await f.session('fallback-concurrent-a')
    const b = await f.session('fallback-concurrent-b')
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'development_fake_channel_send', arguments: { text: 'Gemini 旧轮已开始' },
    } }
    const oldTurn = f.turn(a, '先开始 Gemini 旧轮。', [{
        conversationId: 'agy-concurrent-a',
        steps: [{ do: 'http', target: 'mcp', token: 'mcp', body: call }, ...answer('agy-concurrent-a').steps],
    }])
    const markExhausted = async () => {
        try {
            await waitFor(() => f.sent.length === 1, 'Gemini 旧轮已开始')
            f.setTime(f.now() + 1)
            const newer = await f.turn(b, '在 Gemini 旧轮运行时耗尽额度。', [
                { steps: [quotaError()] },
                answer('agy-concurrent-b'),
            ])
            assert.equal(newer.reason.kind, 'completed')
            assert.deepEqual(models(newer.starts), [`${GEMINI}-xhigh`, `${OPUS}-high`])
            assert.equal(f.adapter.poolFallback.gemini.active, true)
        } finally {
            resume.resolve()
        }
    }
    const [older] = await Promise.all([oldTurn, markExhausted()])
    assert.equal(older.reason.kind, 'completed')
    assert.deepEqual(models(older.starts), [`${GEMINI}-xhigh`])
    assert.equal(f.adapter.poolFallback.gemini.active, true)
})

test('Gemini 池尚未到期时 Claude 耗尽直接关闸，单池经 /quota 恢复后开闸', { timeout: 60_000 }, async t => {
    const f = await setup(t, { effort: 'high' })
    const gemini = await f.session('fallback-known-gemini')
    const claude = await f.session('fallback-known-claude', OPUS, 'background')
    const geminiReset = f.now() + 60_000
    const first = await f.turn(gemini, '先耗尽 Gemini 池。', [
        { conversationId: 'agy-known-gemini', steps: [quotaError(`${HARD_QUOTA}: quota will reset at ${new Date(geminiReset).toISOString()}`)] },
        answer('agy-unexpected-new'),
    ])
    assert.equal(first.reason.kind, 'completed')
    assert.equal(f.adapter.quota.limited(), false)
    const second = await f.turn(claude, '再耗尽 Claude 池。', [
        { conversationId: 'agy-known-claude', steps: [quotaError()] },
    ])
    assert.deepEqual(models(second.starts), [`${OPUS}-high`])
    assert.equal(second.reason.error?.code, 'USAGE_LIMIT', JSON.stringify(second.reason))
    assert.equal(f.adapter.quota.limited(), true)
    assert.equal(f.adapter.quota.record.resetsAt, geminiReset)

    const latestGeminiReset = geminiReset + 180_000
    const claudeReset = f.now() + 180_000
    const geminiWeekly = { poolKey: 'gemini', poolLabel: 'Gemini 模型池', windowLabel: '周额度', remainingPct: 0, resetsAt: latestGeminiReset }
    const geminiShort = { poolKey: 'gemini', poolLabel: 'Gemini 模型池', windowLabel: '5 小时额度', remainingPct: 0, resetsAt: geminiReset }
    const claudeShort = { poolKey: 'claude', poolLabel: 'Claude / GPT 模型池', windowLabel: '5 小时额度', remainingPct: 0, resetsAt: claudeReset }
    let entries = [geminiWeekly, geminiShort, claudeShort]
    let quotaProbes = 0
    f.adapter.deps.probeAccount = async () => assert.fail('额度关闸后应查询 /quota')
    f.adapter.deps.queryQuota = async () => {
        quotaProbes++
        return { ok: true, entries }
    }
    const probed = await f.adapter.probeQuota()
    assert.equal(probed.status, 'rejected')
    assert.equal(probed.cause, 'usage')
    assert.equal(probed.resetsAt, claudeReset)
    assert.equal(f.adapter.poolFallback.gemini.retryAt, latestGeminiReset + 30_000)
    assert.equal(f.adapter.poolFallback.claude.retryAt, claudeReset + 30_000)
    assert.equal(f.adapter.quota.limited(), true)

    entries = [{ ...geminiWeekly, remainingPct: 50 }, { ...geminiShort, remainingPct: 75 }, { ...claudeShort, resetsAt: null }]
    await f.adapter.quota.probe()
    assert.equal(quotaProbes, 2)
    assert.equal(f.adapter.quota.limited(), false)
    assert.equal(f.adapter.quota.record.last.via, 'probe')
    assert.deepEqual(f.adapter.poolFallback.gemini, { active: false, since: null, updatedAt: null, resetsAt: null, retryAt: null, reason: null, probing: false })
    assert.equal(f.adapter.poolFallback.claude.active, true)
    assert.equal(f.adapter.poolFallback.claude.retryAt, claudeReset + 30_000)
})

test('CLI 账号停用时首轮失败与后台输入不探测，渠道本人新消息被拦后立即探测', { timeout: 60_000 }, async t => {
    const f = await setup(t)
    const agent = await f.session('account-input-probe')
    const probe = t.mock.method(f.adapter.deps, 'probeAccount', async () => ({ status: 'unknown', via: 'probe' }))
    const prepare = t.mock.method(f.adapter.deps.jobs, 'prepare', async () => () => {
        const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
        child.stdin.on('finish', () => setImmediate(() => {
            const result = { status: 'ERROR', error: 'UNAUTHENTICATED: needs authentication' }
            child.stdout.end(JSON.stringify({ event: 'result', result }) + '\n')
            child.emit('close', 1)
        }))
        return child
    })
    const first = await f.turn(agent, '账号停用前的问题', [])
    assert.equal(first.reason.error?.code, 'ACCOUNT_UNAVAILABLE', JSON.stringify(first.reason))
    assert.equal(prepare.mock.callCount(), 1)
    assert.equal(probe.mock.callCount(), 0)

    const background = await f.turn(agent, '后台思考', [], { kind: 'reflection' })
    assert.equal(background.reason.error?.code, 'ACCOUNT_UNAVAILABLE', JSON.stringify(background.reason))
    assert.equal(probe.mock.callCount(), 0)

    const blocked = await f.turn(agent, '渠道本人重新发消息', [], { kind: 'user', principal: { kind: 'owner' } })
    assert.equal(blocked.reason.error?.code, 'ACCOUNT_UNAVAILABLE', JSON.stringify(blocked.reason))
    assert.equal(prepare.mock.callCount(), 1)
    await waitFor(() => probe.mock.callCount() === 1, '账号停用探测')
    assert.equal(f.adapter.quota.limited(), true)
})
