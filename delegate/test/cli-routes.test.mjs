// @runs-on: both
/**
 * `agy-cli`、`claude-cli` 两条 CLI 派活路由、共享骨架 `cli-common`、独立 `PreToolUse` 钩子 `agy-cli-hook`
 * 以及任务层模型别名绑定 `route` 的单元测试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Config, apply, unknownRoutes } from '../index.js'
import { buildCliEnv, shortPath } from '../routes/cli-common.js'
import { decideTool } from '../routes/agy-cli-hook.mjs'
import { AGY_HOOK_SCRIPT, createAgyCliRoute, resultFromAgyStream, usageFromAgyStream } from '../routes/agy-cli.js'
import { createClaudeCliRoute, resultFromClaudeOutput, usageFromClaudeOutput } from '../routes/claude-cli.js'
import { createWaits } from '../../framework/core/waits.js'

function fakeChild(pid = 43210) {
    const child = new EventEmitter()
    child.pid = pid
    child.exitCode = null
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.kill = () => { child.killed = true }
    let written = ''
    child.stdin.on('data', chunk => { written += String(chunk) })
    child.getWritten = () => written
    child.finish = (code = 0) => {
        child.exitCode = code
        child.stdout.end()
        child.stderr.end()
        child.emit('close', code)
    }
    return child
}

test('buildCliEnv：剥离宿主 Electron 与指定敏感键，保留显式覆盖并补齐本机 NO_PROXY', () => {
    const base = {
        PATH: 'C:\\bin',
        ELECTRON_RUN_AS_NODE: '1',
        NODE_OPTIONS: '--host-flag',
        ANTHROPIC_API_KEY: 'sk-ant-leak',
        CLAUDECODE: '1',
        NO_PROXY: 'internal.local',
    }
    const env = buildCliEnv(base, {
        dropKeys: ['ANTHROPIC_API_KEY', 'CLAUDECODE'],
        overrides: { NODE_OPTIONS: '--require=regional.cjs', HTTPS_PROXY: 'http://127.0.0.1:8081' },
        forced: { HOME: '/tmp/fake' },
        platform: 'win32',
    })
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(env.ANTHROPIC_API_KEY, undefined)
    assert.equal(env.CLAUDECODE, undefined)
    assert.equal(env.NODE_OPTIONS, '--require=regional.cjs')
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:8081')
    assert.equal(env.HOME, '/tmp/fake')
    assert.equal(env.NO_PROXY, 'internal.local,localhost,127.0.0.1')
})

test('agy-cli-hook：read-only 仅放行只读工具，workspace-write 严格校验写入路径与禁止后台/MCP/子代理', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'agy-hook-test-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const work = join(root, 'work')
    const outside = join(root, 'outside')
    await mkdir(work, { recursive: true })
    await mkdir(outside, { recursive: true })

    // read-only
    assert.equal(decideTool({ toolCall: { name: 'read_file', args: '{}' } }, { mode: 'read-only', cwd: work }).decision, 'allow')
    assert.equal(decideTool({ toolCall: { name: 'search_web', args: '{}' } }, { mode: 'read-only', cwd: work }).decision, 'allow')
    for (const blocked of ['write_file', 'edit_file', 'run_command', 'call_mcp_tool', 'invoke_subagent', 'swarm', 'schedule', 'unknown_tool']) {
        const res = decideTool({ toolCall: { name: blocked, args: '{}' } }, { mode: 'read-only', cwd: work })
        assert.equal(res.decision, 'deny', `read-only 必须拒绝 ${blocked}`)
    }

    // workspace-write：允许 cwd 内已有文件及尚未创建的嵌套新文件
    assert.equal(
        decideTool({ toolCall: { name: 'write_file', args: JSON.stringify({ Path: join(work, 'sub', 'new.txt') }) } }, { mode: 'workspace-write', cwd: work }).decision,
        'allow',
    )
    assert.equal(
        decideTool({ toolCall: { name: 'edit_file', args: JSON.stringify({ Path: 'relative.txt' }) } }, { mode: 'workspace-write', cwd: work }).decision,
        'allow',
    )
    // workspace-write：拒绝目录穿越与 cwd 外部绝对路径
    assert.equal(
        decideTool({ toolCall: { name: 'write_file', args: JSON.stringify({ Path: join(outside, 'escape.txt') }) } }, { mode: 'workspace-write', cwd: work }).decision,
        'deny',
    )
    assert.equal(
        decideTool({ toolCall: { name: 'write_file', args: JSON.stringify({ Path: '..\\outside\\escape.txt' }) } }, { mode: 'workspace-write', cwd: work }).decision,
        'deny',
    )
    // workspace-write：放行普通命令，拒绝 IsDaemon、MCP、子代理、swarm
    assert.equal(
        decideTool({ toolCall: { name: 'run_command', args: JSON.stringify({ CommandLine: 'echo hi', IsDaemon: false }) } }, { mode: 'workspace-write', cwd: work }).decision,
        'allow',
    )
    assert.equal(
        decideTool({ toolCall: { name: 'run_command', args: JSON.stringify({ CommandLine: 'server', IsDaemon: true }) } }, { mode: 'workspace-write', cwd: work }).decision,
        'deny',
    )
    for (const blocked of ['call_mcp_tool', 'invoke_subagent', 'define_subagent', 'run_workflow', 'swarm', 'schedule', 'ask_question']) {
        assert.equal(decideTool({ toolCall: { name: blocked, args: '{}' } }, { mode: 'workspace-write', cwd: work }).decision, 'deny')
    }
})

test('agy-cli 路由：隔离 home 写入配置与钩子、stdin 传题、算净输入用量、cleanup 删临时目录', async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'agy-route-cwd-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const spawnedCalls = []
    let createdHome = null
    const route = createAgyCliRoute({
        command: 'D:/tools/agy.exe',
        node: 'D:/tools/node.exe',
        env: { HTTPS_PROXY: 'http://127.0.0.1:8082' },
        probe: true,
    }, {
        platform: 'win32',
        isElectron: true,
        hookScript: 'D:/tools/agy-cli-hook.mjs',
        env: { PATH: 'C:\\Windows', GEMINI_API_KEY: 'should-drop', ELECTRON_RUN_AS_NODE: '1' },
        execFile: (_cmd, _args, _opts, cb) => cb(null, 'agy 1.5.21\n'),
        spawn: (command, args, opts) => {
            const child = fakeChild(9001)
            createdHome = opts.env.USERPROFILE
            spawnedCalls.push({ command, args, opts, child })
            queueMicrotask(() => {
                child.stdout.write('{"event":"init","conversation_id":"c1"}\n')
                // 故意把中文 UTF-8 字节拆在两个 chunk 之间，验证不会出现乱码。
                const payload = Buffer.from(`${JSON.stringify({
                    event: 'result',
                    result: {
                        status: 'SUCCESS',
                        response: '反重力里的 Claude 回复正常。',
                        num_turns: 2,
                        usage: { input_tokens: 9206, cache_read_tokens: 22723, output_tokens: 345 },
                    },
                })}\n`, 'utf8')
                const splitAt = payload.indexOf(Buffer.from('里', 'utf8')) + 1
                child.stdout.write(payload.subarray(0, splitAt))
                child.stdout.write(payload.subarray(splitAt))
                child.finish(0)
            })
            return child
        },
    })

    await new Promise(r => setImmediate(r))
    assert.deepEqual(route.available(), { ok: true })
    await assert.rejects(route.check({ provider: 'openai-codex' }), /agy-cli 路由只接提供方/)
    await route.check({ provider: 'agy' })

    const controller = new AbortController()
    const started = await route.start({
        jobId: 'job-agy-1',
        prompt: 'Analyze this',
        cwd,
        mode: 'read-only',
        model: 'claude-opus-5-5-high',
        signal: controller.signal,
    })
    const res = await started.done
    assert.equal(res.text, '反重力里的 Claude 回复正常。')
    assert.equal(spawnedCalls.length, 1)
    const call = spawnedCalls[0]
    assert.equal(call.command, 'D:/tools/agy.exe')
    assert.deepEqual(call.args, ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'claude-opus-5-5-high', '--dangerously-skip-permissions', '--disable-slash-commands'])
    assert.equal(call.opts.env.GEMINI_API_KEY, undefined)
    assert.equal(call.opts.env.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(call.opts.env.HTTPS_PROXY, 'http://127.0.0.1:8082')
    assert.equal(call.opts.env.GALATEA_DELEGATE_MODE, 'read-only')
    assert.equal(call.opts.env.GALATEA_DELEGATE_CWD, cwd)
    assert.deepEqual(JSON.parse(call.child.getWritten().trim()), { event: 'user', message: { content: 'Analyze this' } })

    // 验证隔离 home 内的三个配置文件存在且正确
    const hooksJson = JSON.parse(await readFile(join(createdHome, '.gemini', 'config', 'hooks.json'), 'utf8'))
    assert.equal(hooksJson.dsh.PreToolUse[0].hooks[0].command, 'D:/tools/node.exe D:/tools/agy-cli-hook.mjs')
    assert.deepEqual(JSON.parse(await readFile(join(createdHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')), { mcpServers: {} })
    assert.deepEqual(JSON.parse(await readFile(join(createdHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')), {})

    const usage = await route.usage({ jobId: 'job-agy-1' })
    assert.deepEqual(usage, { inputTokens: 9206, cacheReadTokens: 22723, outputTokens: 345, steps: 2 })

    await route.cleanup({ jobId: 'job-agy-1' })
    assert.equal(existsSync(createdHome), false)
})

test('agy-cli 路由：Electron 缺 node 时不可用；失败状态与取消整树终止', async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'agy-route-err-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))

    const missingNode = createAgyCliRoute({ command: 'D:/tools/agy.exe', probe: false }, { isElectron: true })
    assert.equal(missingNode.available().ok, false)
    assert.match(missingNode.available().reason, /agyCli\.node/)

    const killed = []
    let activeChild
    const route = createAgyCliRoute({ command: 'D:/tools/agy.exe', node: 'D:/tools/node.exe', probe: false }, {
        platform: 'win32',
        hookScript: 'D:/tools/agy-cli-hook.mjs',
        execFile: (cmd, args, _opts, cb) => {
            if (cmd === 'taskkill') killed.push(args)
            cb?.(null, '')
        },
        spawn: () => {
            activeChild = fakeChild(7777)
            return activeChild
        },
    })

    // 取消触发 taskkill
    const ac = new AbortController()
    const { done } = await route.start({ jobId: 'job-cancel', prompt: 'hi', cwd, mode: 'read-only', model: 'claude-opus-5-5-high', signal: ac.signal })
    ac.abort()
    activeChild.finish(1)
    await assert.rejects(done, err => err.name === 'AbortError')
    assert.deepEqual(killed, [['/PID', '7777', '/T', '/F']])
    await route.cleanup({ jobId: 'job-cancel' })

    // 退出码 0 但 status=ERROR 仍按失败算
    const ac2 = new AbortController()
    const errRun = await route.start({ jobId: 'job-err', prompt: 'hi', cwd, mode: 'read-only', model: 'claude-opus-5-5-high', signal: ac2.signal })
    activeChild.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'quota exceeded', response: 'half' } })}\n`)
    activeChild.finish(0)
    await assert.rejects(errRun.done, err => /quota exceeded/.test(err.message) && err.partial === 'half')
    await route.cleanup({ jobId: 'job-err' })
})

test('claude-cli 路由：read-only 与 workspace-write 参数隔离、环境净化、用量与失败处理', async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'claude-route-cwd-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const calls = []
    const route = createClaudeCliRoute({
        command: 'D:/tools/claude.exe',
        env: {
            CLAUDE_CONFIG_DIR: 'D:\\ClaudeProfile',
            HTTPS_PROXY: 'http://127.0.0.1:8081',
            NODE_OPTIONS: '--require=regional.cjs',
        },
        probe: true,
    }, {
        platform: 'win32',
        env: { PATH: 'C:\\Windows', ANTHROPIC_API_KEY: 'leak', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' },
        execFile: (_cmd, _args, _opts, cb) => cb(null, '2.1.312 (Claude Code)\n'),
        spawn: (command, args, opts) => {
            const child = fakeChild(8888)
            calls.push({ command, args, opts, child })
            queueMicrotask(() => {
                if (calls.length === 1) {
                    child.stdout.write(JSON.stringify({
                        type: 'result',
                        subtype: 'success',
                        is_error: false,
                        num_turns: 3,
                        result: 'Claude CLI read-only ok',
                        usage: { input_tokens: 10, cache_creation_input_tokens: 500, cache_read_input_tokens: 4000, output_tokens: 120 },
                    }))
                    child.finish(0)
                } else {
                    child.stdout.write(JSON.stringify({
                        type: 'result',
                        subtype: 'error_max_turns',
                        is_error: true,
                        num_turns: 5,
                        result: 'partial draft',
                    }))
                    child.finish(0)
                }
            })
            return child
        },
    })

    await new Promise(r => setImmediate(r))
    assert.deepEqual(route.available(), { ok: true })
    await assert.rejects(route.check({ provider: 'agy' }), /claude-cli 路由只接提供方/)

    // read-only 成功
    const run1 = await route.start({
        jobId: 'cc-1',
        prompt: 'Inspect file',
        cwd,
        mode: 'read-only',
        model: 'opus',
        signal: new AbortController().signal,
    })
    assert.equal((await run1.done).text, 'Claude CLI read-only ok')
    assert.equal(calls[0].opts.env.ANTHROPIC_API_KEY, undefined)
    assert.equal(calls[0].opts.env.CLAUDECODE, undefined)
    assert.equal(calls[0].opts.env.CLAUDE_CODE_ENTRYPOINT, undefined)
    assert.equal(calls[0].opts.env.CLAUDE_CONFIG_DIR, 'D:\\ClaudeProfile')
    assert.equal(calls[0].opts.env.NODE_OPTIONS, '--require=regional.cjs')
    assert.ok(calls[0].args.includes('--tools'))
    assert.equal(calls[0].args[calls[0].args.indexOf('--tools') + 1], 'Read,Glob,Grep')
    assert.equal(calls[0].args[calls[0].args.indexOf('--permission-mode') + 1], 'dontAsk')
    assert.equal(calls[0].child.getWritten(), 'Inspect file')
    const mcpIdx = calls[0].args.indexOf('--mcp-config')
    const mcpPath = calls[0].args[mcpIdx + 1]
    assert.deepEqual(JSON.parse(await readFile(mcpPath, 'utf8')), { mcpServers: {} })
    const settingsIdx = calls[0].args.indexOf('--settings')
    const settingsPath = calls[0].args[settingsIdx + 1]
    assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), { disableAllHooks: true })
    assert.deepEqual(await route.usage({ jobId: 'cc-1' }), { inputTokens: 510, cacheReadTokens: 4000, outputTokens: 120, steps: 3 })
    await route.cleanup({ jobId: 'cc-1' })
    assert.equal(existsSync(mcpPath), false)
    assert.equal(existsSync(settingsPath), false)

    // workspace-write 参数 + is_error 失败保留 partial
    const run2 = await route.start({
        jobId: 'cc-2',
        prompt: 'Edit file',
        cwd,
        mode: 'workspace-write',
        model: 'sonnet',
        signal: new AbortController().signal,
    })
    assert.equal(calls[1].args[calls[1].args.indexOf('--tools') + 1], 'Read,Edit,Write,Glob,Grep,Bash')
    assert.equal(calls[1].args[calls[1].args.indexOf('--permission-mode') + 1], 'auto')
    await assert.rejects(run2.done, err => /partial draft/.test(err.message) && err.partial === 'partial draft')
    await route.cleanup({ jobId: 'cc-2' })
})

test('任务层集成：模型别名绑定 route 自动选对应路由且不自动回退；unknownRoutes 查出别名错路由', async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'delegate-alias-route-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))

    const tools = new Map()
    const records = new Map()
    const waitTables = new Map()
    const waitDomain = {
        table(name) {
            if (!waitTables.has(name)) waitTables.set(name, new Map())
            const rows = waitTables.get(name)
            return { entries: () => [...rows], get: id => rows.get(id), put: async (id, row) => rows.set(id, structuredClone(row)) }
        },
    }
    const waits = createWaits(waitDomain, { now: () => 1000, timers: { set: () => 1, clear() {} }, report() {}, deliver: async () => ({ status: 'delivered' }) })
    const disposers = []
    t.after(async () => {
        for (const undo of disposers.reverse()) undo()
        await waits.dispose()
    })
    const ctx = {
        core: {
            windowsAclGuard: true,
            caller: () => ({ kind: 'session', role: 'worker', sessionId: 'ops' }),
            waits,
            tool: (definition, meta) => { tools.set(definition.name, { definition, meta }); return () => tools.delete(definition.name) },
            report() {},
            readEvents: async () => [],
            drain: { active: false, onBegin: () => () => {} },
            effort: { pick: async () => undefined },
        },
        storageDomain: { open: async () => ({ table: () => ({ entries: () => [...records], get: id => records.get(id), put: async (id, val) => records.set(id, val) }), close() {} }) },
        tools: { definitions: () => [] },
        get: () => undefined,
        on: () => {},
        effect: (fn) => { const u = fn(); if (typeof u === 'function') disposers.push(u) },
        provide: () => {},
    }

    const config = new Config({
        routes: { native: { enabled: true }, 'agy-cli': { enabled: true }, 'claude-cli': { enabled: false } },
        agyCli: { command: 'D:/tools/agy.exe', node: 'D:/tools/node.exe' },
        claudeCli: { command: 'D:/tools/claude.exe' },
        models: {
            'claude-opus': { provider: 'agy', model: 'claude-opus-5-5-high', route: 'agy-cli' },
            'cc-opus': { provider: 'claude-cli', model: 'opus', route: 'claude-cli' },
        },
    })

    // 别名错路由检查
    assert.deepEqual(
        unknownRoutes({ routes: { native: { enabled: true } }, defaultRoute: 'native', models: { bad: { provider: 'x', model: 'y', route: 'ghost' } } }, ['native', 'agy-cli']),
        ['ghost'],
    )

    let claudeProbed = false
    apply(ctx, config, {
        agyCli: {
            platform: 'win32',
            hookScript: 'D:/tools/agy-cli-hook.mjs',
            execFile: (_c, _a, _o, cb) => cb(null, '1.5.21'),
            spawn: () => {
                const child = fakeChild(1001)
                queueMicrotask(() => {
                    child.stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'from agy-cli', num_turns: 1, usage: { input_tokens: 100, cache_read_tokens: 40, output_tokens: 10 } } })}\n`)
                    child.finish(0)
                })
                return child
            },
        },
        claudeCli: {
            execFile: (_c, _a, _o, cb) => { claudeProbed = true; cb(null, '2.1.312') },
        },
    })
    await new Promise(r => setImmediate(r))
    assert.equal(claudeProbed, false, '未启用的 claude-cli 不应触发探测')

    const exec = async (args) => JSON.parse(await tools.get('assistant_delegate').definition.execute(args, {}))
    // 1. 不传 route 时，claude-opus 自动走别名绑定的 agy-cli
    const started = await exec({ model: 'claude-opus', task: 'check', cwd })
    assert.equal(started.route, 'agy-cli')
    assert.equal(started.model, 'agy/claude-opus-5-5-high')
    while (records.get(started.jobId)?.state === 'running') await new Promise(r => setTimeout(r, 10))
    assert.equal(records.get(started.jobId).state, 'done')
    assert.equal(records.get(started.jobId).result, 'from agy-cli')

    // 2. cc-opus 绑定了关闭的 claude-cli，直接报错，绝不回退到 native 或 agy-cli
    await assert.rejects(exec({ model: 'cc-opus', task: 'check', cwd }), /路由 claude-cli 没开/)
})

test('结果解析边界：空输出和混杂日志行的容错', () => {
    assert.equal(resultFromAgyStream('not json\n'), null)
    assert.deepEqual(usageFromAgyStream(''), { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 })
    assert.equal(resultFromClaudeOutput(''), null)
    assert.deepEqual(usageFromClaudeOutput('invalid'), { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 })
})

test('agy-cli-hook 真实子进程入口：stdin 决策输出且兼容短路径/大小写差异', async () => {
    const runHook = (script, payload, env) => new Promise((resolvePromise, reject) => {
        const child = execFile(process.execPath, [script], { env: { ...process.env, ...env }, windowsHide: true }, (err, stdout) => {
            if (err) reject(err)
            else resolvePromise(JSON.parse(stdout))
        })
        child.stdin.end(JSON.stringify(payload))
    })
    const script = process.platform === 'win32'
        ? shortPath(AGY_HOOK_SCRIPT).replace(/^(.*)\\([^\\]+)$/, (_m, d, f) => `${d.toUpperCase()}\\${f}`)
        : AGY_HOOK_SCRIPT
    const denied = await runHook(script, { toolCall: { name: 'write_file', args: '{"Path":"a.txt"}' } }, { GALATEA_DELEGATE_MODE: 'read-only', GALATEA_DELEGATE_CWD: tmpdir() })
    assert.equal(denied.decision, 'deny')
    const allowed = await runHook(script, { toolCall: { name: 'read_file', args: '{"Path":"a.txt"}' } }, { GALATEA_DELEGATE_MODE: 'read-only', GALATEA_DELEGATE_CWD: tmpdir() })
    assert.equal(allowed.decision, 'allow')
})
