/**
 * `agy-cli` 路由：经本机钉住的 Antigravity CLI（`agy` 个人账号登录态）派活，默认用于调用反重力里的 Claude 模型。
 *
 * - 每个任务在临时 `USERPROFILE`/`HOME` 目录里跑一次 `agy --input-format stream-json --output-format stream-json`，
 *   不碰用户日常 `~/.gemini`，不挂 MCP，题目经标准输入传（绕开 Windows 命令行 32KB 上限与引号转义）。
 * - 权限由独立零依赖 `PreToolUse` 钩子（`agy-cli-hook.mjs`）按 `read-only` / `workspace-write` 硬拦，不连 DSH 端点。
 * - 用量从 `stream-json` 最后一条 `result` 事件提取：`agy` 的 `input_tokens` 与 `cache_read_tokens` 分别报告，直接对应新输入与缓存读。
 * - 取消（超时或 `assistant_delegate_cancel`）结束整棵进程树；`cleanup` 删掉临时 `home`。
 *
 * @module @loveandbeepbrother/dsh-galatea-delegate/routes/agy-cli
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EMPTY_USAGE, buildCliEnv, createCliProbe, shortPath, spawnCliTurn, stderrTail } from './cli-common.js'

export const AGY_HOOK_SCRIPT = fileURLToPath(new URL('./agy-cli-hook.mjs', import.meta.url))

const DROPPED_ENV = [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_GEMINI_BASE_URL',
    'DSH_CLI_HOOK_URL',
    'DSH_CLI_HOOK_TOKEN',
    'DSH_CLI_TURN',
    'USERPROFILE',
    'HOME',
    'NO_PROXY',
]

/** 从 `agy --output-format stream-json` 输出里提取末条 `result` 事件；解析不到时返回 null。 */
export function resultFromAgyStream(text) {
    let last = null
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        try {
            const parsed = JSON.parse(trimmed)
            if (parsed?.event === 'result' && parsed.result && typeof parsed.result === 'object') {
                last = parsed.result
            } else if (typeof parsed?.status === 'string' && ('response' in parsed || 'error' in parsed)) {
                last = parsed
            }
        } catch {}
    }
    return last
}

/** 从 `agy` 输出的 `result` 提取标准用量（`agy` 的 `input_tokens` 本身不含 `cache_read_tokens`，分别报告）。 */
export function usageFromAgyStream(text) {
    const result = resultFromAgyStream(text)
    if (!result) return { ...EMPTY_USAGE }
    const u = result.usage ?? {}
    return {
        inputTokens: Math.max(0, Number(u.input_tokens ?? 0) || 0),
        cacheReadTokens: Math.max(0, Number(u.cache_read_tokens ?? 0) || 0),
        outputTokens: Math.max(0, Number(u.output_tokens ?? 0) || 0),
        steps: Math.max(0, Number(result.num_turns ?? 0) || 0),
    }
}

/**
 * @param config - `{ command, node, providers, env, probe }`。
 * @param deps - 测试替换（`spawn`, `execFile`, `execFileSync`, `platform`, `mkdtemp`, `env`, `isElectron`, `hookScript`）。
 */
export function createAgyCliRoute(config = {}, deps = {}) {
    const command = config.command ?? ''
    const providers = config.providers ?? ['agy']
    const envOverrides = config.env ?? {}
    const platform = deps.platform ?? process.platform
    const isElectron = deps.isElectron ?? (process.versions?.electron !== undefined)
    const rawNode = config.node ? String(config.node) : (isElectron ? '' : process.execPath)
    const hookScript = deps.hookScript ?? AGY_HOOK_SCRIPT
    const makeTemp = deps.mkdtemp ?? mkdtemp
    const baseEnv = () => (typeof deps.env === 'function' ? deps.env() : (deps.env ?? process.env))
    const jobs = new Map()

    const nodePath = () => shortPath(rawNode, { platform, exec: deps.execFileSync })
    const scriptPath = () => shortPath(hookScript, { platform, exec: deps.execFileSync })

    const probe = createCliProbe({
        label: 'Antigravity CLI (agy)',
        command,
        args: ['--version'],
        env: () => buildCliEnv(baseEnv(), { dropKeys: DROPPED_ENV, overrides: envOverrides, platform }),
        runFile: deps.execFile,
    })
    if (config.probe !== false && command) probe.probe()

    return {
        name: 'agy-cli',

        available() {
            if (!command) return { ok: false, reason: '没配置 agyCli.command（agy 可执行文件路径）' }
            if (!rawNode) return { ok: false, reason: 'DSH 跑在 Electron 里，agy-cli 路由要在 agyCli.node 配 node 路径' }
            const resolvedNode = nodePath()
            const resolvedScript = scriptPath()
            if (/\s/.test(resolvedNode) || /\s/.test(resolvedScript)) {
                return { ok: false, reason: 'agy-cli 的 node 或钩子脚本路径含空格且无法转短路径' }
            }
            return probe.available()
        },

        async check({ provider }) {
            if (!providers.includes(provider)) {
                throw new Error(`agy-cli 路由只接提供方 ${providers.join('、')}，这次是 ${provider}；换一个模型或指定对应路由`)
            }
        },

        async start({ jobId, prompt, cwd, mode, model, signal, checkStart = () => signal.throwIfAborted() }) {
            const dir = await makeTemp(join(tmpdir(), 'galatea-agy-'))
            const entry = { dir, stdout: '' }
            jobs.set(jobId, entry)
            let spawned
            try {
                await mkdir(join(dir, '.gemini', 'config'), { recursive: true })
                await mkdir(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
                const hookCmd = `${nodePath()} ${scriptPath()}`
                const hooks = {
                    dsh: {
                        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCmd, timeout: 15 }] }],
                    },
                }
                await writeFile(join(dir, '.gemini', 'antigravity-cli', 'settings.json'), '{}\n', 'utf8')
                await writeFile(join(dir, '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{}}\n', 'utf8')
                await writeFile(join(dir, '.gemini', 'config', 'hooks.json'), `${JSON.stringify(hooks, null, 2)}\n`, 'utf8')

                const env = buildCliEnv(baseEnv(), {
                    dropKeys: DROPPED_ENV,
                    overrides: envOverrides,
                    forced: {
                        USERPROFILE: dir,
                        HOME: dir,
                        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                        GALATEA_DELEGATE_MODE: mode,
                        GALATEA_DELEGATE_CWD: cwd,
                    },
                    platform,
                })
                const args = [
                    '--input-format', 'stream-json',
                    '--output-format', 'stream-json',
                    '--model', model,
                    '--dangerously-skip-permissions',
                    '--disable-slash-commands',
                ]
                const stdinText = `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
                spawned = spawnCliTurn({
                    command,
                    args,
                    cwd,
                    env,
                    stdinText,
                    signal,
                    checkStart,
                    onStdout: (chunk) => { entry.stdout += chunk },
                    spawnChild: deps.spawn,
                    runFile: deps.execFile,
                    platform,
                })
            } catch (error) {
                jobs.delete(jobId)
                await rm(dir, { recursive: true, force: true })
                throw error
            }

            const done = spawned.done.then(({ code, stdout, stderr }) => {
                const result = resultFromAgyStream(stdout)
                const text = String(result?.response ?? '').trim()
                if (result && result.status !== 'SUCCESS') {
                    const reason = result.error || `状态 ${result.status}`
                    throw Object.assign(new Error(`agy 这一轮失败了：${reason}`), { partial: text })
                }
                if (code !== 0) {
                    const reason = result?.error || stderrTail(stderr)
                    throw Object.assign(new Error(`agy 退出码 ${code}：${reason}`), { partial: text })
                }
                if (!result) {
                    throw new Error(`agy 没有交回结构化结果：${stderrTail(stderr)}`)
                }
                return { text }
            })
            return { done }
        },

        async usage(record) {
            const entry = jobs.get(record.jobId)
            return entry === undefined ? record.usage ?? { ...EMPTY_USAGE } : usageFromAgyStream(entry.stdout)
        },

        async cleanup(record) {
            const entry = jobs.get(record.jobId)
            jobs.delete(record.jobId)
            if (entry !== undefined) await rm(entry.dir, { recursive: true, force: true })
        },
    }
}
