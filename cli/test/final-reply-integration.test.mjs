/** T27：真 wire、真 CLI adapter/agy 钩子；外部边界用 flow.test.mjs 的现成假 agy。 */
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
import { suite, bounded } from '../../framework/test/final-reply-matrix.mjs'

const FAKE = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url))

function stepsOf(scene, index = 0) {
    const texts = scene.attempts[index].map(text => ({ do: 'text', text }))
    if (scene.abort) return [...texts, { do: 'hang' }]
    // 现成 fake-agy 在 then 后还会 Stop 一次；最深层 Stop 完成定稿，外层复查不新增模型段。
    return [...texts, { do: 'stop', ...(index + 1 < scene.attempts.length ? { then: stepsOf(scene, index + 1) } : {}) }]
}

test('T27 CLI 同一定稿矩阵与五读者', { timeout: 170_000 }, async t => {
    await bounded(suite(t, 'cli', async (f, scene) => {
        const server = createServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'development_fake' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } })}\n\n`)
        })
        const port = await bounded(listenAvoidingBadPorts(server, 0, '127.0.0.1'), '启动假 agy 模型服务')
        f.h.defer('假模型服务', () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
        const script = join(f.h.root, 'development_fake-agy-matrix.json')
        const log = join(f.h.root, 'development_fake-agy-matrix.jsonl')
        await bounded(writeFile(script, JSON.stringify({ conversationId: 'development-fake-matrix', steps: stepsOf(scene) })), '写同一场景的假 agy 剧情')
        f.h.defer('CLI 会话环境', f.h.ctx.core.sessionPolicy.add(() => ({ env: { FAKE_AGY_SCENARIO: script, FAKE_AGY_LOG: log } })))
        const children = []
        const spawnErrors = []
        const jobs = {
            prepare: async () => ({ args, cwd, env }) => {
                // 保持套件的三条管道；spawn EPERM 就交回，不绕沙箱改启动法。
                const child = spawn(process.execPath, [FAKE, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
                children.push(child)
                child.on('error', error => { spawnErrors.push({ code: error.code, message: error.message }) })
                return child
            },
            end: async () => false,
            close() {},
        }
        f.h.defer('假 agy 子进程', async () => {
            for (const child of [...children].reverse()) {
                if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue
                const exited = once(child, 'exit')
                child.kill()
                await bounded(exited, `假 agy PID ${child.pid} 退出`)
            }
        })
        const fiber = await bounded(f.h.ctx.plugin({ name: 'cli-executor', inject, apply: (ctx, value) => wire(ctx, value, {
            jobs, verify: async () => ({ ok: true, version: '1.5.8', reason: null }),
            apiKey: async () => 'development_fake-key', startupDelayMs: 0,
        }) }, Config({ node: process.execPath, dataRoot: join(f.h.root, 'cli-data'), defaultCwd: f.h.workDirectory, minCommitMB: 0, drivers: { agy: { path: 'fake-agy', upstream: `http://127.0.0.1:${port}` } } })), '装真实 CLI 插件')
        f.h.defer('CLI 插件', () => fiber.dispose())
        const adapter = f.h.ctx.llm.adapters.get('cli-agy').adapter
        assert.ok(adapter instanceof CliAdapter)
        await bounded(adapter.deps.ready(), 'CLI 真存储就绪')
        f.h.defer('CLI 额度计时器', () => adapter.quota.stop())
        f.agent.model.select({ provider: 'cli-agy', model: 'gemini-3.8-flash' })
        assert.equal((await bounded(f.h.ctx.core.executors.executorOf('matrix'), '确认 CLI 真实能力')).id, 'cli')
        if (scene.id.startsWith('unresolved-')) f.h.defer('T27b 假 agy Stop 实际日志核对', async () => {
            const rows = (await bounded(readFile(log, 'utf8'), '读取假 agy Stop 证据')).trim().split(/\r?\n/).map(line => JSON.parse(line))
            const stops = rows.filter(row => row.kind === 'hook' && row.event === 'Stop')
            assert.equal(stops.length, 5, '三层 stop/then：两次拦下、最深层定稿、两次外层复查')
            assert.deepEqual(stops.map(row => [row.input.fullyIdle, row.input.terminationReason, row.input.error]), Array.from({ length: 5 }, () => [true, 'NO_TOOL_CALL', '']))
            assert.deepEqual(stops.map(row => row.result.decision ?? 'end'), ['continue', 'continue', 'end', 'end', 'end'])
            t.diagnostic(`T27b ${scene.id}：实际 Stop=5，全部 fullyIdle=true/NO_TOOL_CALL；两次 continue 后三次正常结束`)
        })
        // 中止时等现成假进程确实完成文本步骤（下一条 PreInvocation/Stop 未发生也不伪造持久事件）。
        f.abortReady = async () => {
            assert.deepEqual(spawnErrors, [], 'CLI 子进程启动失败')
            try {
                const text = await bounded(readFile(log, 'utf8'), '读假 agy 进程证据')
                return text.includes('"kind":"model"')
            } catch (error) { if (error.code === 'ENOENT') return false; throw error }
        }
        return async () => {}
    }), 'CLI 完整矩阵', 165_000)
})
