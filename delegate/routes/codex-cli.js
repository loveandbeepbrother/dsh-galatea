/**
 * codex-cli 路由：经本机的 Codex CLI（`codex exec`）派活。
 *
 * - 每个任务起一个 `codex exec --json`：工作目录用 `--cd`，模式用 Codex 自己的沙箱（`read-only` / `workspace-write`），
 *   不留会话记录（`--ephemeral`），题目经标准输入给，最后一段回复写进临时文件。
 * - 用量从 `--json` 的 `turn.completed` 事件里取：`input_tokens` 含缓存读，新输入按“总输入减缓存读”算；步数按完成的条目
 *   （回复、命令、改文件）算，不算 Codex 自己报的配置提示。
 * - 只接 Codex 自己的模型（配置 `codexCli.providers`，默认 `openai-codex`）：别的提供方要在 Codex 的配置里另接，这里不管。
 * - 取消（超时或 `assistant_delegate_cancel`）就结束这个进程树；Windows 上用 taskkill。
 * - 没有 DSH 会话：记录里没有 childSessionId，执行过程只有 Codex 自己的输出；`cleanup` 删掉临时文件。
 *
 * @module @loveandbeepbrother/dsh-galatea-delegate/routes/codex-cli
 */

import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const EMPTY_USAGE = Object.freeze({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 })

/**
 * Windows 上 npm 装的 codex 是 .cmd，要经 cmd 起：每个参数都加双引号，`&`、`|` 这类在引号里就不再是命令分隔符。
 * cmd 的引号里 `%` 照样展开、`"` 会提前结束引号，所以含这两个字符的参数不经 shell 传，直接报错。
 */
export function quote(arg) {
    if (/["%]/.test(arg)) throw new Error(`参数里有 " 或 %，经 Windows 的 cmd 传会被改掉：${arg}`)
    return `"${arg}"`
}

/** 从 `codex exec --json` 的输出里算用量。 */
export function usageFromEvents(text) {
    const usage = { ...EMPTY_USAGE }
    for (const line of String(text ?? '').split(/\r?\n/)) {
        if (!line.startsWith('{')) continue
        let event
        try {
            event = JSON.parse(line)
        } catch {
            continue
        }
        if (event.type === 'turn.completed' && event.usage) {
            const cached = Number(event.usage.cached_input_tokens ?? 0)
            usage.inputTokens += Math.max(0, Number(event.usage.input_tokens ?? 0) - cached)
            usage.cacheReadTokens += cached
            usage.outputTokens += Number(event.usage.output_tokens ?? 0)
        }
        if (event.type === 'item.completed' && event.item?.type !== 'error') usage.steps += 1
    }
    return usage
}

/** `codex exec --json` 报的这一轮失败（`turn.failed`）的原因；没有失败时是 null。 */
export function failureFromEvents(text) {
    for (const line of String(text ?? '').split(/\r?\n/)) {
        if (!line.startsWith('{')) continue
        try {
            const event = JSON.parse(line)
            if (event.type === 'turn.failed') return event.error?.message != null ? describeError(event.error) : '没写原因'
        } catch {}
    }
    return null
}

/**
 * @param config - `{ command, providers }`。
 * @param deps.spawn、deps.execFile、deps.platform、deps.mkdtemp - 测试替换。
 */
export function createCodexCliRoute(config = {}, deps = {}) {
    const command = config.command ?? 'codex'
    const providers = config.providers ?? ['openai-codex']
    const platform = deps.platform ?? process.platform
    const spawnChild = deps.spawn ?? spawn
    const runFile = deps.execFile ?? execFile
    const makeTemp = deps.mkdtemp ?? mkdtemp
    const shell = platform === 'win32'
    /** 任务号 → `{ dir, events }`：用量和临时文件，任务结束后清掉。 */
    const jobs = new Map()
    let version = null
    let probing = null

    // 能不能用：起一次 `codex --version`，记下结果（启动时就探，available 只读结果）。
    function probe() {
        probing ??= new Promise((resolve) => {
            runFile(shell ? quote(command) : command, ['--version'], { shell, windowsHide: true, timeout: 30_000 }, (error, stdout) => {
                version = error ? { ok: false, reason: `起不来 ${command}（${describeError(error)}）` } : { ok: true, version: String(stdout).trim().split(/\r?\n/).at(-1) }
                resolve(version)
            })
        })
        return probing
    }
    // 没开这条路由就不探，免得每次启动都起一个进程。
    if (config.probe !== false) probe()

    function kill(child) {
        if (child.exitCode !== null) return
        if (platform === 'win32') runFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
        else child.kill('SIGTERM')
    }

    return {
        name: 'codex-cli',

        available() {
            if (version === null) {
                probe()
                return { ok: false, reason: '还在探 Codex CLI，稍后再试' }
            }
            return version.ok ? { ok: true } : version
        },

        async check({ provider }) {
            if (!providers.includes(provider)) throw new Error(`codex-cli 路由只接 Codex 自己的模型（提供方 ${providers.join('、')}），这次是 ${provider}；换一个模型，或者改用 native 路由`)
        },

        async start({ jobId, prompt, cwd, mode, model, signal, checkStart = () => signal.throwIfAborted() }) {
            const dir = await makeTemp(join(tmpdir(), 'galatea-codex-'))
            const answer = join(dir, 'answer.md')
            const args = ['exec', '--json', '--sandbox', mode, '--cd', cwd, '--model', model, '--skip-git-repo-check', '--ephemeral', '--output-last-message', answer, '-']
            const entry = { dir, events: '' }
            jobs.set(jobId, entry)
            let child
            try {
                checkStart()
                child = shell
                    ? spawnChild([command, ...args].map(quote).join(' '), [], { cwd, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
                    : spawnChild(command, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
            } catch (error) {
                jobs.delete(jobId)
                await rm(dir, { recursive: true, force: true })
                throw error
            }
            let stderr = ''
            child.stdout.on('data', (chunk) => { entry.events += chunk })
            child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
            const stop = () => kill(child)
            const done = new Promise((resolve, reject) => {
                child.on('error', reject)
                child.on('close', async (code) => {
                    signal.removeEventListener('abort', stop)
                    if (signal.aborted) return reject(Object.assign(new Error('取消了'), { name: 'AbortError' }))
                    if (code !== 0) return reject(new Error(`codex exec 退出码 ${code}：${stderr.trim().split('\n').slice(-3).join(' / ') || '没有输出'}`))
                    // 退出码是 0 也可能没做完（额度用完这类）：Codex 自己报了这一轮失败就按失败算。
                    const text = (await readFile(answer, 'utf8').catch(() => '')).trim()
                    const failed = failureFromEvents(entry.events)
                    if (failed !== null) return reject(Object.assign(new Error(`Codex 这一轮失败了：${failed}`), { partial: text }))
                    resolve({ text })
                })
            })
            // 先接好退出事件；补处理已中止信号时 kill 可能立即触发 close。
            signal.addEventListener('abort', stop, { once: true })
            if (signal.aborted) stop()
            else child.stdin.end(prompt)
            return { done }
        },

        async usage(record) {
            const entry = jobs.get(record.jobId)
            return entry === undefined ? record.usage ?? { ...EMPTY_USAGE } : usageFromEvents(entry.events)
        },

        async cleanup(record) {
            const entry = jobs.get(record.jobId)
            jobs.delete(record.jobId)
            if (entry !== undefined) await rm(entry.dir, { recursive: true, force: true })
        },
    }
}
