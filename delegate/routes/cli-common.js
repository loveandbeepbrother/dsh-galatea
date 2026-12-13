/**
 * CLI 派活路由共用骨架：进程拉起与整树结束、`--version` 探测、环境净化、Windows 8.3 短路径。
 *
 * `agy-cli`、`claude-cli` 这类一次性外部 CLI 路由共享这里，避免重复写子进程生命周期和取消清理逻辑。
 *
 * @module @loveandbeepbrother/dsh-galatea-delegate/routes/cli-common
 */

import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { basename, dirname, join } from 'node:path'

export const EMPTY_USAGE = Object.freeze({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 })

const LOCAL_NO_PROXY = ['localhost', '127.0.0.1']

/**
 * 净化并合并子进程环境：
 * - 先剔除宿主泄漏项（`ELECTRON_*`、`NODE_OPTIONS`）与调用方指定的 `dropKeys`；
 * - 再合并 `overrides`（配置里的项如 `NODE_OPTIONS`、`HTTPS_PROXY` 可显式写回）；
 * - 最后叠加 `forced`（本轮强制隔离项如 `USERPROFILE`/`HOME`），并确保 `NO_PROXY` 包含本机直连地址。
 */
export function buildCliEnv(base = process.env, { dropKeys = [], overrides = {}, forced = {}, platform = process.platform, ensureLocalNoProxy = true } = {}) {
    const canonical = key => (platform === 'win32' ? key.toUpperCase() : key)
    const dropped = new Set(dropKeys.map(key => key.toUpperCase()))
    const merged = {}
    const keyMap = new Map()
    const put = (key, value) => {
        if (value === undefined || value === null) return
        const norm = canonical(key)
        const prev = keyMap.get(norm)
        if (prev !== undefined) delete merged[prev]
        keyMap.set(norm, key)
        merged[key] = String(value)
    }

    for (const [key, value] of Object.entries(base ?? {})) {
        if (typeof value !== 'string') continue
        const upper = key.toUpperCase()
        if (upper.startsWith('ELECTRON_') || upper === 'NODE_OPTIONS' || dropped.has(upper)) continue
        put(key, value)
    }
    for (const [key, value] of Object.entries(overrides ?? {})) put(key, value)
    for (const [key, value] of Object.entries(forced ?? {})) put(key, value)

    if (ensureLocalNoProxy) {
        const existing = keyMap.has(canonical('NO_PROXY')) ? merged[keyMap.get(canonical('NO_PROXY'))] : ''
        const entries = String(existing).split(',').map(item => item.trim()).filter(Boolean)
        for (const host of LOCAL_NO_PROXY) {
            if (!entries.some(item => item.toLowerCase() === host)) entries.push(host)
        }
        const value = entries.join(',')
        put('NO_PROXY', value)
        if (platform !== 'win32') put('no_proxy', value)
    }
    return merged
}

/** Windows 含空格路径转 8.3 短路径（文件名本身不含空格时仅转目录，保留小写 `.mjs` 扩展名防 Node ESM 拒绝）；失败原样返回。 */
export function shortPath(target, { platform = process.platform, exec = execFileSync } = {}) {
    if (typeof target !== 'string' || !/\s/.test(target) || platform !== 'win32') return target
    const file = basename(target)
    const dir = dirname(target)
    const query = !/\s/.test(file) && dir !== target ? dir : target
    try {
        const out = String(exec('cmd.exe', ['/d', '/c', `for %I in ("${query}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true })).trim()
        if (out === '') return target
        return query === dir ? join(out, file) : out
    } catch {
        return target
    }
}

/** 结束子进程树：Windows 用 taskkill `/T /F`，非 Windows 发 SIGTERM。 */
export function killProcessTree(child, { platform = process.platform, runFile = execFile } = {}) {
    if (!child || child.exitCode !== null) return
    if (platform === 'win32' && child.pid !== undefined) {
        runFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
    } else {
        try { child.kill('SIGTERM') } catch {}
    }
}

/**
 * 惰性探测 CLI 版本：只在路由启用后调用，启动时探一次并缓存结果。
 */
export function createCliProbe({ label, command, args = ['--version'], env, timeoutMs = 30_000, runFile = execFile }) {
    let status = null
    let probing = null
    function probe() {
        probing ??= new Promise((resolve) => {
            if (typeof command !== 'string' || command.trim() === '') {
                status = { ok: false, reason: `没配置 ${label} 的可执行路径` }
                resolve(status)
                return
            }
            const resolvedEnv = typeof env === 'function' ? env() : env
            runFile(command, args, { env: resolvedEnv, windowsHide: true, timeout: timeoutMs }, (error, stdout) => {
                status = error
                    ? { ok: false, reason: `起不来 ${label}（${describeError(error)}）` }
                    : { ok: true, version: String(stdout ?? '').trim().split(/\r?\n/).at(-1) || '' }
                resolve(status)
            })
        })
        return probing
    }
    function available() {
        if (status === null) {
            probe()
            return { ok: false, reason: `还在探 ${label}，稍后再试` }
        }
        return status.ok ? { ok: true } : status
    }
    return { probe, available }
}

/**
 * 拉起一个一次性 CLI 子进程，写入 `stdinText` 后关闭标准输入，收集 stdout 与 stderr 尾部，
 * 并在 `signal` 中止时结束整个进程树。
 */
export function spawnCliTurn({
    command,
    args,
    cwd,
    env,
    stdinText,
    signal,
    checkStart = () => signal.throwIfAborted(),
    onStdout,
    spawnChild = spawn,
    runFile = execFile,
    platform = process.platform,
    stderrKeep = 4000,
}) {
    checkStart()
    const child = spawnChild(command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stdout += text
        onStdout?.(text)
    })
    child.stderr?.on('data', (chunk) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stderr = (stderr + text).slice(-stderrKeep)
    })
    child.stdin?.on('error', () => {})

    const stop = () => killProcessTree(child, { platform, runFile })
    const done = new Promise((resolve, reject) => {
        child.on('error', (error) => {
            signal.removeEventListener('abort', stop)
            reject(error)
        })
        child.on('close', (code) => {
            signal.removeEventListener('abort', stop)
            if (signal.aborted) {
                reject(Object.assign(new Error('取消了'), { name: 'AbortError' }))
                return
            }
            resolve({ code, stdout, stderr })
        })
    })

    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    else child.stdin?.end(stdinText)

    return { child, done }
}

/** 提炼 stderr 末尾几行用于报错。 */
export function stderrTail(stderr, lines = 3) {
    return String(stderr ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-lines).join(' / ') || '没有输出'
}
