/** 验证 agy /quota 解析、双池闸门探针与 5% 低额度告警（含同周期去重、恢复重计与中枢投递）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
    createQuotaWatcher,
    lowQuotaAlertText,
    parseAgyQuota,
    probeOutcomeFromQuota,
    resetCycleBucket,
} from '../agy/quota-watch.js'
import { Config, inject, QUOTA_ALERT_SOURCE, wire } from '../index.js'
import { SessionId, createUserMessage, makeHarness, waitFor } from '../../framework/test/harness.mjs'

const FAKE_AGY = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url))

const DEMO_SAMPLE = [
    'Gemini Models\tWeekly Limit Remaining\t10%\t2026-01-15T06:00:00Z',
    'Gemini Models\tFive Hour Limit Remaining\t75%\t2026-01-10T07:00:00Z',
    'Claude and GPT models\tWeekly Limit Remaining\t50%\t2026-01-16T09:00:00Z',
    'Claude and GPT models\tFive Hour Limit Remaining\t5%\t2026-01-10T08:00:00Z',
].join('\n')

test('parseAgyQuota 解析模拟 /quota TSV，区分 Gemini 与 Claude 池及双窗口', () => {
    const rows = parseAgyQuota(DEMO_SAMPLE)
    assert.equal(rows.length, 4)
    assert.deepEqual(rows.map(row => [row.poolKey, row.windowKey, row.remainingPct]), [
        ['gemini', 'weekly', 10],
        ['gemini', 'five-hour', 75],
        ['claude', 'weekly', 50],
        ['claude', 'five-hour', 5],
    ])
    assert.equal(rows[0].resetsAt, Date.parse('2026-01-15T06:00:00Z'))
    assert.equal(rows[3].resetsAt, Date.parse('2026-01-10T08:00:00Z'))
    assert.match(lowQuotaAlertText(rows[0], 'Asia/Shanghai'), /Gemini 模型池.*周额度.*10%.*01-15 14:00（北京时间）重置/)
    assert.match(lowQuotaAlertText(rows[3], 'Asia/Shanghai'), /Claude \/ GPT 模型池.*5 小时额度.*5%.*01-10 16:00（北京时间）重置/)
})

test('probeOutcomeFromQuota：双池全空按每池最晚窗口取最早可用池时间，任一池有余量才允许开闸', () => {
    // Gemini 5h(10:00Z) 与周额度(次日 06:00Z) 均 0% -> Gemini 要到次日才可用；Claude 5h(12:00Z) 0% -> Claude 12:00Z 可用；全局应取 12:00Z 而非 10:00Z。
    const bothEmpty = parseAgyQuota([
        'Gemini Models\tWeekly Limit Remaining\t0%\t2026-01-11T06:00:00Z',
        'Gemini Models\tFive Hour Limit Remaining\t0%\t2026-01-10T10:00:00Z',
        'Claude and GPT models\tWeekly Limit Remaining\t50%\t2026-01-16T09:00:00Z',
        'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-01-10T12:00:00Z',
    ].join('\n'))
    const rejected = probeOutcomeFromQuota({ ok: true, entries: bothEmpty })
    assert.equal(rejected.status, 'rejected')
    assert.equal(rejected.cause, 'usage')
    assert.equal(rejected.resetsAt, Date.parse('2026-01-10T12:00:00Z'))

    // Gemini 两窗口都 > 0%：允许开闸
    const geminiReady = probeOutcomeFromQuota({ ok: true, entries: parseAgyQuota(DEMO_SAMPLE) })
    assert.deepEqual(geminiReady, { status: 'allowed', via: 'quota' })

    // 查不到时返回 unknown，不误开也不误延
    assert.deepEqual(probeOutcomeFromQuota({ ok: false, entries: [] }), { status: 'unknown', via: 'quota' })
})

test('createQuotaWatcher：5% 告警同周期不重报（容忍毫秒漂移），恢复或新周期后重新计，带时间节流', async () => {
    let now = Date.parse('2026-01-10T05:00:00Z')
    const reset1 = Date.parse('2026-01-15T06:00:00.000Z')
    const reset1Drift = Date.parse('2026-01-15T06:00:00.450Z')
    const reset2 = Date.parse('2026-01-22T06:00:00.000Z')
    let rows = [{ pool: 'Gemini Models', poolKey: 'gemini', poolLabel: 'Gemini 模型池', window: 'Weekly Limit Remaining', windowKey: 'weekly', windowLabel: '周额度', remainingPct: 5, resetsAt: reset1 }]
    let queries = 0
    const alerts = []
    const watcher = createQuotaWatcher({
        thresholdPct: () => 5,
        checkMinutes: () => 10,
        query: async () => { queries += 1; return { ok: true, entries: rows } },
        alert: async payload => { alerts.push(payload); return { status: 'delivered' } },
        now: () => now,
    })

    await watcher.maybeCheck()
    assert.equal(queries, 1)
    assert.equal(alerts.length, 1)
    assert.equal(alerts[0].key, `agy-quota-low:gemini:weekly:${resetCycleBucket(reset1)}`)

    // 未满 10 分钟节流跳过
    now += 5 * 60_000
    assert.equal(watcher.maybeCheck(), null)
    assert.equal(queries, 1)

    // 满 10 分钟再查，同一周期且带 450ms 漂移：不重报
    now += 6 * 60_000
    rows = [{ ...rows[0], remainingPct: 3, resetsAt: reset1Drift }]
    await watcher.maybeCheck()
    assert.equal(queries, 2)
    assert.equal(alerts.length, 1)

    // 额度恢复到 80%，再掉到 4% 或新重置周期：重新告警
    now += 11 * 60_000
    rows = [{ ...rows[0], remainingPct: 80, resetsAt: reset2 }]
    await watcher.maybeCheck()
    assert.equal(alerts.length, 1)

    now += 11 * 60_000
    rows = [{ ...rows[0], remainingPct: 4, resetsAt: reset2 }]
    await watcher.maybeCheck()
    assert.equal(alerts.length, 2)
    assert.equal(alerts[1].key, `agy-quota-low:gemini:weekly:${resetCycleBucket(reset2)}`)
})

test('隔离环境端到端：调高告警阈值在 cli-agy 轮末真实触发告警并送达中枢会话', { timeout: 60_000 }, async t => {
    const h = await makeHarness(t)
    const reports = []
    t.after(h.ctx.core.onReport(entry => reports.push(entry)))
    const scenarioPath = join(h.root, 'quota-alert-turn.json')
    const logPath = join(h.root, 'quota-alert-turn.jsonl')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(scenarioPath, JSON.stringify({
        conversationId: 'agy-alert-conv',
        steps: [{ do: 'text', model: false, text: '已答完。' }, { do: 'stop' }],
    }))
    await writeFile(logPath, '')

    // 先建一个中枢会话（承接告警），再建一个 cli-agy 工作会话
    const hubAgent = await h.createSession('hub')
    await h.ctx.core.sessions.setHub('hub', { by: { kind: 'program', plugin: 'test' } })

    const config = Config({
        node: process.execPath,
        dataRoot: join(h.root, 'cli-data'),
        defaultCwd: h.workDirectory,
        minCommitMB: 0,
        retry: { maxRetries: 0 },
        drivers: {
            agy: {
                auth: 'account',
                path: 'fake-agy',
                versions: ['1.5.21'],
                // 调高阈值到 15%，使模拟样本里剩 10% 的 Gemini 周额度与 5% 的 Claude 5 小时额度立刻触发告警
                quotaAlertRemainingPct: 15,
                quotaCheckMinutes: 10,
            },
        },
    })
    const fiber = await h.ctx.plugin({
        name: 'cli-quota-alert-test',
        inject,
        apply: (ctx, value) => wire(ctx, value, {
            startupDelayMs: 3_600_000,
            verify: async () => ({ ok: true, version: '1.5.21' }),
            queryQuota: async () => ({ ok: true, entries: parseAgyQuota(DEMO_SAMPLE) }),
            jobs: {
                prepare: async () => ({ args, cwd, env }) => spawn(process.execPath, [FAKE_AGY, ...args], {
                    cwd,
                    env: { ...env, FAKE_AGY_SCENARIO: scenarioPath, FAKE_AGY_LOG: logPath },
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true,
                }),
                end: async () => false,
                close() {},
            },
        }),
    }, config)
    t.after(() => fiber.dispose())

    const worker = await h.ctx.agents.create({
        sessionId: SessionId('worker-quota-alert'),
        meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'cli-agy', model: 'gemini-4-neon' },
        setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') },
    })
    t.after(() => worker.dispose())

    worker.agent.followup(createUserMessage({ content: [{ type: 'text', text: '跑一轮顺手查额度' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds('worker-quota-alert')).length >= 1, '工作会话跑完一轮', 300)
    await waitFor(async () => {
        const msgs = [...await h.userMessages('hub'), ...hubAgent.inbox.nextTurn, ...hubAgent.inbox.nextStep]
        return msgs.filter(m => m.source?.kind === QUOTA_ALERT_SOURCE).length >= 2
    }, '中枢收到两条低额度告警', 300)

    const hubAlerts = [...await h.userMessages('hub'), ...hubAgent.inbox.nextTurn, ...hubAgent.inbox.nextStep]
        .filter(m => m.source?.kind === QUOTA_ALERT_SOURCE)
        .map(m => m.content.map(b => b.text).join(''))
    assert.ok(hubAlerts.some(text => /Gemini 模型池.*周额度.*10%/.test(text)), JSON.stringify(hubAlerts))
    assert.ok(hubAlerts.some(text => /Claude \/ GPT 模型池.*5 小时额度.*5%/.test(text)), JSON.stringify(hubAlerts))
    assert.equal(reports.filter(r => r.kind === 'cli/quota-low').length, 2)
})
