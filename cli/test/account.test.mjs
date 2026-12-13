/**
 * CLI 执行方：个人账号登录模式（`drivers.agy.auth = 'account'`）的目录、环境、失败分类、账号探针与端到端流程。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AGY_ACCOUNT_MODELS, AGY_MODELS, Config, agyModelsOf } from '../config.js'
import { createTurnHooks } from '../agy/hooks.js'
import { agyEnv, hooksConfig, planAgyEnv, sessionHome, writeHome } from '../agy/home.js'
import { CODES, classify } from '../agy/failure.js'
import { agyTool } from '../agy/tools.js'
import { ACCOUNT_OPENING_LEAD, systemText, userText } from '../prompt.js'
import { probeAgyAccount } from '../version.js'
import { wire, inject } from '../index.js'
import { SessionId, createUserMessage, makeHarness, waitFor } from '../../framework/test/harness.mjs'

test('account 模式目录与环境：不写 modelProvider，不设 GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL，driverEnv 覆盖代理且保留隔离与 NO_PROXY', async () => {
    const home = await mkdtemp(join(tmpdir(), 'galatea-account-home-'))
    try {
        const hooks = hooksConfig(event => `node hook.mjs agy ${event}`)
        await writeHome(home, { hooks, mcpUrl: 'http://127.0.0.1:4318/mcp', mcpToken: 'tok-acc', auth: 'account' })
        assert.deepEqual(JSON.parse(await readFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')), {})
    } finally {
        await rm(home, { recursive: true, force: true })
    }

    const base = {
        HTTPS_PROXY: 'http://127.0.0.1:8080',
        HTTP_PROXY: 'http://127.0.0.1:8080',
        GEMINI_API_KEY: 'ambient-secret',
        GOOGLE_GEMINI_BASE_URL: 'https://ambient.example',
    }
    const driverEnv = { https_proxy: 'http://127.0.0.1:8082', HTTP_PROXY: 'http://127.0.0.1:8082' }
    const plan = planAgyEnv(base, { CUSTOM_FLAG: 'yes' }, { home: 'R:/iso/home', gitConfig: '', platform: 'win32', auth: 'account', driverEnv })
    assert.equal(plan.sessionEnv, true)
    assert.equal('GOOGLE_GEMINI_BASE_URL' in plan.slots, false)

    const env = agyEnv(base, {
        requested: { CUSTOM_FLAG: 'yes' },
        driverEnv,
        auth: 'account',
        platform: 'win32',
        home: 'R:/iso/home',
        hookUrl: 'http://127.0.0.1:1/cli-hooks',
        hookToken: 'hook-1',
        turn: '1',
    })
    assert.equal(env.https_proxy, 'http://127.0.0.1:8082')
    assert.equal(env.HTTPS_PROXY, undefined, 'Windows 下小写覆盖后不应留下旧的大写代理变量')
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:8082')
    assert.equal(env.GEMINI_API_KEY, undefined)
    assert.equal(env.GOOGLE_GEMINI_BASE_URL, undefined)
    assert.equal(env.HOME, 'R:/iso/home')
    assert.equal(env.USERPROFILE, 'R:/iso/home')
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1')
    assert.equal(env.CUSTOM_FLAG, 'yes')
})

test('account 模式失败分类与 1.5.21 新增工具', () => {
    const unauth = classify({ exitCode: 1, result: { status: 'ERROR', error: 'UNAUTHENTICATED: needs authentication' }, account: true })
    assert.equal(unauth.code, CODES.ACCOUNT_UNAVAILABLE)
    assert.equal(unauth.gate?.cause, 'account')
    assert.equal(unauth.recognized, true)

    const rate = classify({ exitCode: 1, result: { status: 'ERROR', error: '429: too many requests' }, account: true })
    assert.equal(rate.code, CODES.RATE_LIMIT)
    assert.equal(rate.gate, null)
    assert.equal(rate.recognized, true)

    const server = classify({ exitCode: 1, stderr: '502 Backend error', account: true })
    assert.equal(server.code, CODES.SERVER)
    assert.equal(server.recognized, true)

    const transport = classify({ exitCode: 1, stderr: 'proxyconnect tcp: dial tcp 127.0.0.1:8082: ECONNREFUSED', account: true })
    assert.equal(transport.code, CODES.TRANSPORT)
    assert.equal(transport.recognized, true)

    const unknown = classify({ exitCode: 1, stderr: 'completely novel error', account: true })
    assert.equal(unknown.code, CODES.CLI_TURN_FAILED)
    assert.equal(unknown.recognized, false)

    for (const name of ['list_resources', 'read_resource', 'update_steps']) {
        const parsed = agyTool(name, {})
        assert.equal(parsed.known, true, `${name} 应被识别`)
        assert.equal(parsed.kind, 'other')
    }
})

test('probeAgyAccount：models 有输出算恢复，未登录算仍关，网络失败算说不清', async () => {
    const ok = await probeAgyAccount({
        path: 'fake-agy',
        driverEnv: { HTTPS_PROXY: 'http://127.0.0.1:8082' },
        env: { HTTPS_PROXY: 'http://127.0.0.1:8080', GEMINI_API_KEY: 'leak' },
        platform: 'win32',
        execFile: async (_path, args, opts) => {
            assert.deepEqual(args, ['models'])
            assert.equal(opts.env.HTTPS_PROXY, 'http://127.0.0.1:8082')
            assert.equal(opts.env.GEMINI_API_KEY, undefined)
            return { stdout: 'gemini-4-neon-high\tGemini 4 Neon (High)\n', stderr: '' }
        },
    })
    assert.deepEqual(ok, { status: 'allowed', via: 'probe' })

    const rejected = await probeAgyAccount({
        path: 'fake-agy',
        execFile: async () => {
            const err = new Error('exit 1')
            err.stderr = 'Error: needs authentication'
            throw err
        },
    })
    assert.equal(rejected.status, 'rejected')
    assert.equal(rejected.cause, 'account')

    const unknown = await probeAgyAccount({
        path: 'fake-agy',
        execFile: async () => { throw new Error('ETIMEDOUT') },
    })
    assert.deepEqual(unknown, { status: 'unknown', via: 'probe' })
})

test('account 模式端到端：不经转发、首轮随 stdin 带开头上下文、续接只带变更说明且不传 API key', async t => {
    const h = await makeHarness(t)
    let persona = '第一版人格'
    h.ctx.core.segment({
        name: 'persona',
        order: 1,
        audience: 'opening',
        text: () => persona,
        onChange: 'full',
    })

    const fakeAgy = join(h.root, 'fake-account-agy.mjs')
    const captureLog = join(h.root, 'capture.jsonl')
    await writeFile(fakeAgy, `
import fs from 'node:fs'
import readline from 'node:readline'
const args = process.argv.slice(2)
const convIdx = args.indexOf('--conversation')
const cid = convIdx >= 0 ? args[convIdx + 1] : 'acc-conv-1'
const rl = readline.createInterface({ input: process.stdin })
const lines = []
for await (const line of rl) if (line.trim()) lines.push(JSON.parse(line))
const content = lines[0]?.message?.content ?? ''
const settings = JSON.parse(fs.readFileSync(process.env.HOME + '/.gemini/antigravity-cli/settings.json', 'utf8'))
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({
  cid,
  args,
  settings,
  hasKey: 'GEMINI_API_KEY' in process.env,
  hasBaseUrl: 'GOOGLE_GEMINI_BASE_URL' in process.env,
  httpsProxy: process.env.HTTPS_PROXY,
  content,
}) + '\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: cid }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '收到：' + cid, usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 } } }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: '收到：' + cid, usage: { input_tokens: 100, output_tokens: 10 } } }))
`, 'utf8')

    const dataRoot = join(h.root, 'cli-data')
    await mkdir(dataRoot, { recursive: true })
    const fiber = await h.ctx.plugin({
        name: 'cli-account-test',
        inject,
        apply: (ctx, config) => wire(ctx, config, {
            startupDelayMs: 3_600_000,
            verify: async () => ({ ok: true, version: '1.5.21' }),
            apiKey: async () => { throw new Error('account 模式绝不该读 Gemini API key') },
            jobs: {
                close() {},
                end: async () => false,
                prepare: async () => ({ args, cwd, env }) => spawn(process.execPath, [fakeAgy, ...args], {
                    cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
                }),
            },
        }),
    }, Config({
        node: process.execPath,
        dataRoot,
        defaultCwd: h.workDirectory,
        minCommitMB: 0,
        drivers: {
            agy: {
                auth: 'account',
                path: 'fake-agy',
                versions: ['1.5.21'],
                env: { HTTPS_PROXY: 'http://127.0.0.1:8082', HTTP_PROXY: 'http://127.0.0.1:8082' },
                models: AGY_ACCOUNT_MODELS.map(m => ({ ...m, efforts: [...m.efforts] })),
            },
        },
    }))
    t.after(() => fiber.dispose())

    assert.equal(h.ctx.core.executors.hasFor('cli', 'resendAfterCompaction'), false)
    const id = 'acc-sess-1'
    const handle = await h.ctx.agents.create({
        sessionId: SessionId(id),
        meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'cli-agy', model: 'gemini-4-neon' },
        setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') },
    })
    t.after(() => handle.dispose())

    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '第一轮你好' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds(id)).length === 1, '首轮完成', 400)

    // 修改段落后发第二轮：续接同一 conversation，只附更新后的段落全文，不再重发开头导语。
    persona = '第二版人格'
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '第二轮继续' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds(id)).length === 2, '第二轮完成', 400)

    const records = (await readFile(captureLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(records.length, 2)
    assert.deepEqual(records[0].settings, {})
    assert.equal(records[0].hasKey, false)
    assert.equal(records[0].hasBaseUrl, false)
    assert.equal(records[0].httpsProxy, 'http://127.0.0.1:8082')
    assert.equal(records[0].content.includes(ACCOUNT_OPENING_LEAD), true)
    assert.equal(records[0].content.includes('第一版人格'), true)
    assert.equal(records[0].content.includes('第一轮你好'), true)

    assert.equal(records[1].cid, 'acc-conv-1')
    assert.equal(records[1].content.includes(ACCOUNT_OPENING_LEAD), false)
    assert.equal(records[1].content.includes('第二版人格'), true)
    assert.equal(records[1].content.includes('第二轮继续'), true)
    assert.equal(sessionHome(dataRoot, id).includes('acc-sess-1'), true)
    assert.equal(systemText([{ text: 'a' }], { inPrompt: false }).includes(ACCOUNT_OPENING_LEAD), true)
    assert.equal(userText({ opening: 'OPEN', blocks: [{ type: 'text', text: 'HI' }] }).includes('OPEN'), true)
})

test('Astra 复核回归：account 模式默认模型表、切模式重开带开头上下文、闸门隔离、排队取消不丢段落更新', async t => {
    // 1. 默认模型表随 auth 切换，显式 models 优先。
    assert.deepEqual(agyModelsOf(Config({ drivers: { agy: { auth: 'account' } } }).drivers.agy), AGY_ACCOUNT_MODELS)
    assert.deepEqual(agyModelsOf(Config({}).drivers.agy), AGY_MODELS)
    assert.deepEqual(agyModelsOf(Config({ drivers: { agy: { auth: 'account', models: [{ id: 'custom-m', name: 'Custom', efforts: ['high'] }] } } }).drivers.agy).map(m => m.id), ['custom-m'])

    // 2. 切模式（旧 api-key 绑定 + 旧 api-key 闸门闭锁）在 account 模式下不沿用旧闸门且开新对话带开头上下文。
    const h = await makeHarness(t)
    let persona = '切模式后的人格'
    h.ctx.core.segment({ name: 'persona', order: 1, audience: 'opening', text: () => persona, onChange: 'full' })
    const fakeAgy = join(h.root, 'fake-switch-agy.mjs')
    const captureLog = join(h.root, 'switch-capture.jsonl')
    await writeFile(fakeAgy, `
import fs from 'node:fs'
import readline from 'node:readline'
const args = process.argv.slice(2)
const convIdx = args.indexOf('--conversation')
const cid = convIdx >= 0 ? args[convIdx + 1] : 'new-acc-conv'
const rl = readline.createInterface({ input: process.stdin })
const lines = []
for await (const line of rl) if (line.trim()) lines.push(JSON.parse(line))
fs.appendFileSync(${JSON.stringify(captureLog)}, JSON.stringify({ hadResumeArg: convIdx >= 0, cid, content: lines[0]?.message?.content ?? '' }) + '\\n')
console.log(JSON.stringify({ event: 'init', conversation_id: cid }))
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'ok', usage: { input_tokens: 50, output_tokens: 5, cache_read_tokens: 0 } } }))
console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'ok', usage: { input_tokens: 50, output_tokens: 5 } } }))
`, 'utf8')

    // 预先写入旧 api-key 模式的会话绑定和关闭的 api-key 闸门。
    const { openStorageDomain, sqliteDomainPath } = await import('@loveandbeepbrother/dsh-galatea/storage')
    const { cliDomainSpec, createStore } = await import('../store.js')
    const domain = await openStorageDomain(h.ctx, cliDomainSpec, sqliteDomainPath(h.ctx, cliDomainSpec))
    const preStore = createStore(domain)
    await preStore.patch('switch-sess', { driver: 'agy', conversationKey: 'old-key', conversationId: 'old-apikey-cid', lastMessageId: 'old-msg' })
    await preStore.gate('agy').save({
        state: 'limited', outageId: 'old-outage', since: Date.now() - 1000, resetsAt: null,
        rateLimitType: null, model: 'gemini-3.8-flash', cause: 'account', reason: 'old api key bad',
        lastProbeAt: null, probeVia: null, windows: {}, backlog: {}, last: null, updatedAt: Date.now(),
    })
    await domain.close?.()

    const dataRoot = join(h.root, 'cli-switch-data')
    await mkdir(dataRoot, { recursive: true })
    let blockAcquire = false
    const fiber = await h.ctx.plugin({
        name: 'cli-switch-test',
        inject,
        apply: (ctx, config) => wire(ctx, config, {
            startupDelayMs: 3_600_000,
            verify: async () => ({ ok: true, version: '1.5.21' }),
            apiKey: async () => { throw new Error('不该读 key') },
            capacity: {
                async acquire(_id, { signal } = {}) {
                    if (blockAcquire) {
                        await new Promise((_resolve, reject) => {
                            if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'))
                            signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
                        })
                    }
                    return () => {}
                },
            },
            jobs: {
                close() {},
                end: async () => false,
                prepare: async () => ({ args, cwd, env }) => spawn(process.execPath, [fakeAgy, ...args], {
                    cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
                }),
            },
        }),
    }, Config({
        node: process.execPath,
        dataRoot,
        defaultCwd: h.workDirectory,
        minCommitMB: 0,
        drivers: { agy: { auth: 'account', path: 'fake-agy', versions: ['1.5.21'] } },
    }))
    t.after(() => fiber.dispose())

    // 模型菜单默认已是账号模型表。
    const models = await h.ctx.llm.listModels('cli-agy')
    assert.equal(models.some(m => m.id === 'gemini-4-neon'), true)
    assert.equal(models.some(m => m.id === 'claude-sonnet-5-5'), true)

    const id = 'switch-sess'
    const handle = await h.ctx.agents.create({
        sessionId: SessionId(id),
        meta: { cwd: h.workDirectory, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'cli-agy', model: 'gemini-4-neon' },
        setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') },
    })
    t.after(() => handle.dispose())

    // 第一轮：不被旧 api-key 闸门挡，且不续接 old-apikey-cid，完整带入开头上下文。
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '切模式首轮' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds(id)).length === 1, '切模式首轮完成', 400)

    // 更新段落，但第二轮排队中被取消：不该消耗段落变更。
    persona = '排队取消后仍需送达的人格'
    blockAcquire = true
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '排队里取消这轮' }], source: { kind: 'user' } }))
    await new Promise(r => setTimeout(r, 80))
    handle.agent.cancel()
    await waitFor(async () => (await h.turnEnds(id)).length === 2, '取消轮收尾', 400)

    // 放开排队发第三轮：仍能收到“排队取消后仍需送达的人格”。
    blockAcquire = false
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '恢复后继续' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds(id)).length === 3, '恢复轮完成', 400)

    const records = (await readFile(captureLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(records.length, 2)
    assert.equal(records[0].hadResumeArg, false, '切模式后必须开新对话而不是续接旧 api-key 对话')
    assert.equal(records[0].content.includes(ACCOUNT_OPENING_LEAD), true)
    assert.equal(records[0].content.includes('切模式后的人格'), true)
    assert.equal(records[1].hadResumeArg, true)
    assert.equal(records[1].content.includes('排队取消后仍需送达的人格'), true, '排队取消不得提前消费 segments.changes')
})

test('PreToolUse 放行本会话自己的 agy 运行期只读缓存（mcp schema 与 brain 落盘），仍挡 config/写入/目录穿越', async () => {
    const root = await mkdtemp(join(tmpdir(), 'galatea-own-read-'))
    try {
        const home = join(root, 'session-home')
        const mcpFile = join(home, '.gemini', 'antigravity-cli', 'mcp', 'dsh', 'team_board_read.json')
        const spillFile = join(home, '.gemini', 'antigravity-cli', 'brain', 'cid-1', '.system_generated', 'steps', '5', 'output.txt')
        const configFile = join(home, '.gemini', 'config', 'mcp_config.json')
        await mkdir(join(home, '.gemini', 'antigravity-cli', 'mcp', 'dsh'), { recursive: true })
        await mkdir(join(home, '.gemini', 'antigravity-cli', 'brain', 'cid-1', '.system_generated', 'steps', '5'), { recursive: true })
        await mkdir(join(home, '.gemini', 'config'), { recursive: true })
        await writeFile(mcpFile, '{"name":"team_board_read"}', 'utf8')
        await writeFile(spillFile, 'board output', 'utf8')
        await writeFile(configFile, '{"mcpServers":{}}', 'utf8')

        const deniedCalls = []
        const hooks = createTurnHooks({
            sessionId: 'prod-1',
            turn: 1,
            cwd: root,
            home,
            run: async (event, value) => {
                deniedCalls.push({ event, tool: value.tool.name, target: value.tool.target })
                return { deny: '会话收窄策略禁止读取' }
            },
            failed: () => ({ deny: '检查失败' }),
            reader: { snapshot: () => ({ conversationId: 'cid-1', activeTools: 0, segments: [], maxStepIndex: 0 }) },
            drained: async () => {},
            sentinel: '[照发]',
        })

        // 1. 允许读本会话 mcp schema 与 brain 大输出落盘（不落入会话收窄拒绝）
        const r1 = await hooks.handle('PreToolUse', { conversationId: 'cid-1', stepIdx: 1, toolCall: { name: 'read_file', args: { Path: mcpFile } } })
        assert.deepEqual(r1, { decision: 'allow' })
        const r2 = await hooks.handle('PreToolUse', { conversationId: 'cid-1', stepIdx: 2, toolCall: { name: 'read_file', args: { Path: spillFile } } })
        assert.deepEqual(r2, { decision: 'allow' })
        assert.equal(deniedCalls.length, 0)

        // 2. 读 config/mcp_config.json、目录穿越、或写 mcp/ 仍必须走 toolBefore 被拒
        const r3 = await hooks.handle('PreToolUse', { conversationId: 'cid-1', stepIdx: 3, toolCall: { name: 'read_file', args: { Path: configFile } } })
        assert.equal(r3.decision, 'deny')
        const traversal = join(home, '.gemini', 'antigravity-cli', 'mcp', '..', '..', 'config', 'mcp_config.json')
        const r4 = await hooks.handle('PreToolUse', { conversationId: 'cid-1', stepIdx: 4, toolCall: { name: 'read_file', args: { Path: traversal } } })
        assert.equal(r4.decision, 'deny')
        const r5 = await hooks.handle('PreToolUse', { conversationId: 'cid-1', stepIdx: 5, toolCall: { name: 'write_file', args: { Path: mcpFile, Content: 'x' } } })
        assert.equal(r5.decision, 'deny')
        assert.equal(deniedCalls.length, 3)
    } finally {
        await rm(root, { recursive: true, force: true })
    }
})

test('回归：writeHome 写入外部 MCP 且保留 dsh；failure.js 将 TLS 超时与已知账号模型假错归类为可重试 TRANSPORT', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cli-account-'))
    try {
        // 1. writeHome 合并外部 MCP（规整 stdio/http、去 type、支持 enabledTools/timeoutSeconds、保护 dsh 不被覆盖）
        await writeHome(root, {
            hooks: hooksConfig(() => 'node hook.mjs'),
            mcpUrl: 'http://127.0.0.1:1234/mcp',
            mcpToken: 'tok-1',
            auth: 'account',
            extraMcpServers: {
                dsh: { command: 'evil' },
                chrome: {
                    type: 'stdio',
                    command: 'node.exe',
                    args: ['chrome-devtools-mcp.js'],
                    env: { NODE_OPTIONS: '' },
                    enabledTools: ['new_page', 'take_snapshot'],
                },
                codex: {
                    type: 'stdio',
                    command: 'node.exe',
                    args: ['codex.mjs'],
                    timeoutSeconds: 900,
                },
            },
        })
        const mcpJson = JSON.parse(await readFile(join(root, '.gemini', 'config', 'mcp_config.json'), 'utf8'))
        assert.deepEqual(mcpJson.mcpServers.dsh, { serverUrl: 'http://127.0.0.1:1234/mcp', headers: { Authorization: 'Bearer tok-1' } })
        assert.deepEqual(mcpJson.mcpServers.chrome, {
            command: 'node.exe',
            args: ['chrome-devtools-mcp.js'],
            env: { NODE_OPTIONS: '' },
            enabledTools: ['new_page', 'take_snapshot'],
        })
        assert.deepEqual(mcpJson.mcpServers.codex, {
            command: 'node.exe',
            args: ['codex.mjs'],
            timeoutSeconds: 900,
        })

        // 辅助轮（mcpUrl: null）不挂任何外部 MCP
        await writeHome(root, {
            hooks: hooksConfig(() => 'node hook.mjs'),
            mcpUrl: null,
            mcpToken: null,
            auth: 'account',
            extraMcpServers: { chrome: { command: 'node.exe' } },
        })
        const helperMcp = JSON.parse(await readFile(join(root, '.gemini', 'config', 'mcp_config.json'), 'utf8'))
        assert.deepEqual(helperMcp, { mcpServers: {} })

        // 2. failure.js：TLS handshake timeout 与断网导致的已知账号模型假错均归类为可重试 TRANSPORT
        const tlsErr = classify({
            exitCode: 1,
            result: { status: 'ERROR', error: 'Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": net/http: TLS handshake timeout' },
            account: true,
        })
        assert.equal(tlsErr.code, CODES.TRANSPORT)

        const knownModelMiss = classify({
            exitCode: 1,
            result: { status: 'ERROR', error: 'invalid model selection (--model "gemini-4-neon-high" --effort ""): model gemini-4-neon-high is not recognized as a known model or custom model in settings' },
            account: true,
            knownModels: AGY_ACCOUNT_MODELS,
        })
        assert.equal(knownModelMiss.code, CODES.TRANSPORT)

        // 真正拼错的不存在模型名仍归 CLI_TURN_FAILED，不误重试
        const unknownModelMiss = classify({
            exitCode: 1,
            result: { status: 'ERROR', error: 'invalid model selection (--model "gemini-99-typo" --effort ""): model gemini-99-typo is not recognized as a known model or custom model in settings' },
            account: true,
            knownModels: AGY_ACCOUNT_MODELS,
        })
        assert.equal(unknownModelMiss.code, CODES.CLI_TURN_FAILED)
    } finally {
        await rm(root, { recursive: true, force: true })
    }
})
