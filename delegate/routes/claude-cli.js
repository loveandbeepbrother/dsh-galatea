/**
 * `claude-cli` 路由：经本机 Claude Code CLI（`claude -p --output-format json`）派活，走 Claude 订阅登录与额度。
 *
 * - 每个任务起一次无会话落盘的 `claude -p --no-session-persistence --output-format json --strict-mcp-config`，
 *   复用配置的 `CLAUDE_CONFIG_DIR` 与代理环境（和现役 `agent-sdk-executor` 同一份登录与额度），题目经标准输入给。
 * - `read-only` 仅开放只读工具（`Read,Glob,Grep` + `--permission-mode dontAsk --allowedTools Read,Glob,Grep`）；
 *   `workspace-write` 开放 `Read,Edit,Write,Glob,Grep,Bash` + `--permission-mode auto`。
 * - 用量从输出 JSON 的 `usage` 和 `num_turns` 提取：`inputTokens = input_tokens + cache_creation_input_tokens`。
 * - 取消结束整棵进程树；`cleanup` 删掉临时空 MCP 配置目录。
 *
 * @module @loveandbeepbrother/dsh-galatea-delegate/routes/claude-cli
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EMPTY_USAGE, buildCliEnv, createCliProbe, spawnCliTurn, stderrTail } from './cli-common.js'

const DROPPED_ENV = [
    'ANTHROPIC_API_KEY',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
]

/** 从 `claude -p --output-format json` 输出里提取末条结果对象；解析不到时返回 null。 */
export function resultFromClaudeOutput(text) {
    const trimmed = String(text ?? '').trim()
    if (trimmed === '') return null
    try {
        const whole = JSON.parse(trimmed)
        if (whole && typeof whole === 'object' && !Array.isArray(whole)) return whole
    } catch {}
    let last = null
    for (const line of trimmed.split(/\r?\n/)) {
        const s = line.trim()
        if (!s.startsWith('{')) continue
        try {
            const parsed = JSON.parse(s)
            if (parsed?.type === 'result' || 'result' in parsed || 'is_error' in parsed) last = parsed
        } catch {}
    }
    return last
}

/** 从 `claude` 输出提取标准用量。 */
export function usageFromClaudeOutput(text) {
    const parsed = resultFromClaudeOutput(text)
    if (!parsed) return { ...EMPTY_USAGE }
    const u = parsed.usage ?? {}
    const input = Math.max(0, Number(u.input_tokens ?? 0) || 0)
    const cacheCreate = Math.max(0, Number(u.cache_creation_input_tokens ?? 0) || 0)
    const cacheRead = Math.max(0, Number(u.cache_read_input_tokens ?? 0) || 0)
    const output = Math.max(0, Number(u.output_tokens ?? 0) || 0)
    const steps = Math.max(0, Number(parsed.num_turns ?? 0) || 0)
    return {
        inputTokens: input + cacheCreate,
        cacheReadTokens: cacheRead,
        outputTokens: output,
        steps,
    }
}

/**
 * @param config - `{ command, providers, env, probe }`。
 * @param deps - 测试替换（`spawn`, `execFile`, `platform`, `mkdtemp`, `env`）。
 */
export function createClaudeCliRoute(config = {}, deps = {}) {
    const command = config.command ?? ''
    const providers = config.providers ?? ['claude-cli']
    const envOverrides = config.env ?? {}
    const platform = deps.platform ?? process.platform
    const makeTemp = deps.mkdtemp ?? mkdtemp
    const baseEnv = () => (typeof deps.env === 'function' ? deps.env() : (deps.env ?? process.env))
    const jobs = new Map()

    const probe = createCliProbe({
        label: 'Claude Code CLI (claude)',
        command,
        args: ['--version'],
        env: () => buildCliEnv(baseEnv(), { dropKeys: DROPPED_ENV, overrides: envOverrides, platform }),
        runFile: deps.execFile,
    })
    if (config.probe !== false && command) probe.probe()

    return {
        name: 'claude-cli',

        available() {
            if (!command) return { ok: false, reason: '没配置 claudeCli.command（claude 可执行文件路径）' }
            return probe.available()
        },

        async check({ provider }) {
            if (!providers.includes(provider)) {
                throw new Error(`claude-cli 路由只接提供方 ${providers.join('、')}，这次是 ${provider}；换一个模型或指定对应路由`)
            }
        },

        async start({ jobId, prompt, cwd, mode, model, signal, checkStart = () => signal.throwIfAborted() }) {
            const dir = await makeTemp(join(tmpdir(), 'galatea-claude-'))
            const mcpEmpty = join(dir, 'mcp-empty.json')
            const settingsFile = join(dir, 'settings.json')
            const entry = { dir, stdout: '' }
            jobs.set(jobId, entry)
            let spawned
            try {
                await writeFile(mcpEmpty, '{"mcpServers":{}}\n', 'utf8')
                // 禁用用户/项目 settings 里的 hooks，避免只读派活被仓库或账号钩子改盘或拦住退出。
                await writeFile(settingsFile, '{"disableAllHooks":true}\n', 'utf8')
                const env = buildCliEnv(baseEnv(), {
                    dropKeys: DROPPED_ENV,
                    overrides: envOverrides,
                    platform,
                })
                const modeArgs = mode === 'workspace-write'
                    ? ['--tools', 'Read,Edit,Write,Glob,Grep,Bash', '--permission-mode', 'auto']
                    : ['--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk', '--allowedTools', 'Read,Glob,Grep']
                const args = [
                    '-p',
                    '--model', model,
                    '--output-format', 'json',
                    '--no-session-persistence',
                    '--settings', settingsFile,
                    '--strict-mcp-config',
                    '--mcp-config', mcpEmpty,
                    ...modeArgs,
                ]
                spawned = spawnCliTurn({
                    command,
                    args,
                    cwd,
                    env,
                    stdinText: prompt,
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
                const parsed = resultFromClaudeOutput(stdout)
                const text = typeof parsed?.result === 'string' ? parsed.result.trim() : ''
                const failed = parsed && (parsed.is_error === true || (typeof parsed.subtype === 'string' && parsed.subtype !== 'success'))
                if (failed) {
                    const reason = (Array.isArray(parsed.errors) && parsed.errors.length > 0 ? parsed.errors.join('；') : null)
                        || (typeof parsed.result === 'string' && parsed.result.trim() !== '' ? parsed.result.trim() : null)
                        || parsed.subtype
                        || '不明'
                    throw Object.assign(new Error(`Claude Code 这一轮失败了：${reason}`), { partial: text })
                }
                if (code !== 0) {
                    throw Object.assign(new Error(`claude 退出码 ${code}：${stderrTail(stderr)}`), { partial: text })
                }
                if (!parsed) {
                    throw new Error(`claude 没有交回结构化结果：${stderrTail(stderr)}`)
                }
                return { text }
            })
            return { done }
        },

        async usage(record) {
            const entry = jobs.get(record.jobId)
            return entry === undefined ? record.usage ?? { ...EMPTY_USAGE } : usageFromClaudeOutput(entry.stdout)
        },

        async cleanup(record) {
            const entry = jobs.get(record.jobId)
            jobs.delete(record.jobId)
            if (entry !== undefined) await rm(entry.dir, { recursive: true, force: true })
        },
    }
}
