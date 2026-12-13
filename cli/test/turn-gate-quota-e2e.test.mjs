/** 额度准入集成回归：flow.test.mjs 的真 wire + 假 agy 进程 + 本机模型服务。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Config, inject, wire } from '../index.js'
import { CliAdapter } from '../adapter.js'
import { listenAvoidingBadPorts } from '../../framework/core/endpoint.js'
import { fixture, bounded, teamAndWork, scenario } from '../../framework/test/quota-handover-harness.mjs'

const FAKE = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url))

test('CLI：真实插件额度恢复被 team 拦下，交接/续唤醒/无失败副作用/恰好处理一次/新 outage 隔离', { timeout: 90_000 }, async t => {
    const { h, reports } = await fixture(t)
    const server = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'development_fake 已处理' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } })}\n\n`)
    })
    const port = await bounded(listenAvoidingBadPorts(server, 0, '127.0.0.1'), '启动本机假模型服务')
    h.defer('假模型服务', () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
    const log = join(h.root, 'development_fake-agy.jsonl')
    const script = join(h.root, 'development_fake-agy.json')
    await bounded(writeFile(script, JSON.stringify({ conversationId: 'conv-quota', steps: [{ do: 'text', text: 'development_fake 已处理' }, { do: 'stop' }] })), '写入假 agy 剧情')
    h.ctx.core.sessionPolicy.add(() => ({ env: { FAKE_AGY_SCENARIO: script, FAKE_AGY_LOG: log } }))
    const children = []
    const spawnErrors = []
    const jobs = {
        prepare: async () => ({ args, cwd, env }) => {
            // 和 flow.test.mjs 同一假进程/stdio，不为沙箱改成另一条启动路径。
            const child = spawn(process.execPath, [FAKE, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
            children.push(child)
            child.on('error', error => spawnErrors.push({ code: error.code, message: error.message }))
            return child
        },
        end: async () => false,
        close() {},
    }
    h.defer('假 agy 子进程', async () => {
        for (const child of children) {
            if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue
            const exited = once(child, 'exit')
            child.kill()
            await bounded(exited, `假 agy PID ${child.pid} 退出`)
        }
    })
    const fiber = await bounded(h.ctx.plugin({ name: 'cli-executor', inject, apply: (ctx, value) => wire(ctx, value, {
        jobs, verify: async () => ({ ok: true, version: '1.5.8', reason: null }),
        apiKey: async () => 'development_fake-key', startupDelayMs: 0,
    }) }, Config({ node: process.execPath, dataRoot: join(h.root, 'cli-data'), defaultCwd: h.workDirectory, minCommitMB: 0,
        drivers: { agy: { path: 'fake-agy', upstream: `http://127.0.0.1:${port}`, models: [{ id: 'claude-sonnet-5-5', name: 'Claude', efforts: ['low', 'medium', 'high'] }] } },
    })), '装真实 CLI 插件')
    h.defer('CLI 插件', () => fiber.dispose())
    const adapter = h.ctx.llm.adapters.get('cli-agy').adapter
    assert.ok(adapter instanceof CliAdapter)
    await bounded(adapter.deps.ready(), 'CLI 真实存储就绪')
    await bounded(adapter.quota.load(), 'CLI 插件自有额度闸门加载')
    h.defer('CLI 额度计时器', () => adapter.quota.stop())
    // 模型名以 claude- 开头，team 才把它算作占名额的 Claude 成员。
    const members = await teamAndWork(h, 'cli', 'cli-agy', 'claude-sonnet-5-5')
    assert.equal((await bounded(h.ctx.core.executors.executorOf(members.id), '确认真实 CLI 执行方')).id, 'cli')
    const processed = async token => {
        let lines
        try { lines = await bounded(readFile(log, 'utf8'), '读取假 agy 实际日志') } catch (error) { if (error.code === 'ENOENT') return 0; throw error }
        return lines.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.kind === 'start' && row.prompt.includes(token)).length
    }
    try {
        await scenario(t, h, reports, members, adapter.quota, 'cli', processed)
        assert.equal(spawnErrors.length, 0)
        await bounded(Promise.all(children.filter(child => child.exitCode === null && child.pid !== undefined).map(child => once(child, 'exit'))), '所有假 agy 正常退出')
    } catch (error) {
        error.message += `\nCLI 诊断：${JSON.stringify({ spawnErrors, reports: reports.map(row => [row.kind, row.text]), warnings: h.warnings, waiting: h.ctx.core.turnGate.waiting('team'), ends: await bounded(h.turnEnds(members.id), '失败时读取轮末证据') })}`
        throw error
    }
})
