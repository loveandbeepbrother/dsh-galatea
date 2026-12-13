/**
 * agy 程序的版本核对和“发现新版本”（规格第 9 节）。
 *
 * DSH 起会话进程用一份**钉住版本的副本**（配置 `drivers.agy.path`），起进程时关掉自动更新：agy 会自己升安装
 * 目录里的程序，而 DSH 依赖它的事件格式、钩子格式和模型请求格式，换一版可能全变。执行方启动时用这份副本跑
 * 一次 `agy --version`，版本不在核对过的名单（`drivers.agy.versions`）里就不跑这个驱动，每轮写明原因
 * （`verifyPinned`）。
 *
 * 用户自己日常用的那份（`drivers.agy.watch`）照常自动更新。执行方每天看一次它的大小、修改时间和哈希，变了就
 * 报一条“有新版本”，只报不换（`watchUpdate`）。
 *
 * 看他那份时**复制一份到临时目录、在临时的隔离用户目录里跑**（`agyVersion`）：直接跑他那份会动他的
 * `~/.gemini`，还可能顺手再升一次；复制出来的副本跑 `--version` 不改任何东西。第一次看只记下底、不报“新版本”，
 * 否则装上插件的第一天就会报一条假的。
 *
 * 两者都用隔离的环境（`isolatedEnv`）：去掉用户自己的 key 和用户目录，不然测到的是他那份的配置，还可能把 key
 * 交出去。sha256 用流读（一份约 240 MB），不整份读进内存。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/version
 */

import { ACCOUNT_AUTH_PATTERN } from './agy/failure.js'
import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

/** 默认的 `execFile`：交回 `{ stdout, stderr }`。 */
const defaultExecFile = promisify(execFileCallback)

/** 三段版本号，前后不紧挨数字或点：四段的（`11.2.3.4`）不算。 */
const VERSION_PATTERN = /(?<![\d.])\d+\.\d+\.\d+(?![\d.])/

/** 起进程前去掉的变量（Windows 的环境变量不分大小写，按大写比）。 */
const DROPPED = new Set(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'USERPROFILE', 'HOME'])

/**
 * 取输出里的版本号。
 * @param text - `agy --version` 的输出。
 * @returns 第一个三段版本号（`1.5.8`、`v10.20.30-beta` 都认得出）；没有时 `null`。
 */
export function parseVersion(text) {
    if (typeof text !== 'string') return null
    return text.match(VERSION_PATTERN)?.[0] ?? null
}

/**
 * 跑 `--version` 时的环境：隔离用户目录，去掉用户自己的 key。
 * @param base - 现在这份环境（不改）。
 * @param home - 这一步的临时用户目录。
 * @returns 新的环境对象：去掉用户目录和 key，`USERPROFILE`、`HOME` 指到 `home`，关掉自动更新，别的变量原样。
 */
export function isolatedEnv(base, home) {
    const env = {}
    for (const [key, value] of Object.entries(base)) {
        if (DROPPED.has(key.toUpperCase())) continue
        env[key] = value
    }
    env.USERPROFILE = home
    env.HOME = home
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
    return env
}

/**
 * 跑一次 `agy --version`，读出它的版本。
 * @param path - 要跑的那份 agy 程序的路径。
 * @param options.execFile - 跑程序的办法，默认 `promisify(execFile)`（交回 `{ stdout, stderr }`）。
 * @param options.tmpRoot - 临时目录建在哪，默认系统的临时目录。
 * @param options.timeoutMs - 最多等几毫秒，默认 30000。
 * @param options.env - 拿哪份环境当底，默认 `process.env`。
 * @returns `{ version, output }`：`output` 是 stdout 和 stderr 接起来再 `trim`，`version` 从它里面取。
 *   认不出版本时抛错，`execFile` 的错原样往外抛；不管成败，临时用户目录都删掉。
 */
export async function agyVersion(path, { execFile = defaultExecFile, tmpRoot = tmpdir(), timeoutMs = 30000, env = process.env } = {}) {
    const home = await mkdtemp(join(tmpRoot, 'dsh-agy-version-'))
    try {
        const { stdout, stderr } = await execFile(path, ['--version'], {
            env: isolatedEnv(env, home),
            cwd: home,
            timeout: timeoutMs,
            windowsHide: true,
        })
        const output = `${stdout ?? ''}${stderr ?? ''}`.trim()
        const version = parseVersion(output)
        if (version === null) throw new Error(`agy --version 的输出认不出版本：${output.slice(0, 200)}`)
        return { version, output }
    } finally {
        await rm(home, { recursive: true, force: true })
    }
}

/**
 * 钉住的那份副本能不能用：跑得起来，版本在核对过的名单里。
 * @param options.path - 配置 `drivers.agy.path`。
 * @param options.versions - 配置 `drivers.agy.versions`：核对过的版本名单。
 * @param options.versionOf - 取版本的办法（测试用），默认 `agyVersion`。
 * @returns `{ ok, version, reason }`：不能跑时 `ok` 是 `false`，`reason` 是这一轮要写进回复的原因。
 */
export async function verifyPinned({ path, versions, versionOf = agyVersion }) {
    if (typeof path !== 'string' || path === '') {
        return { ok: false, version: null, reason: '没有配置 DSH 用的 agy 程序（drivers.agy.path），先不跑' }
    }
    let version
    try {
        version = (await versionOf(path)).version
    } catch (error) {
        return { ok: false, version: null, reason: `agy 程序跑不起来（${path}）：${describeError(error)}` }
    }
    const known = Array.isArray(versions) ? versions : []
    if (!known.includes(version)) return { ok: false, version, reason: `agy 是 ${version} 版，还没核对过，先不跑` }
    return { ok: true, version, reason: null }
}

/**
 * 一份文件的 sha256。
 * @param path - 文件路径。
 * @returns 十六进制的哈希。用流读，程序约 240 MB，不整份读进内存。
 */
export async function sha256File(path) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex')
}

/**
 * 看他那份程序变没变：变了就报“有新版本”，只报不换。
 * @param options.watch - 配置 `drivers.agy.watch`：他日常用的那份程序。
 * @param options.last - 上次看的结果 `{ size, mtimeMs, sha256, version, checkedAt }`。
 * @param options.versionOf - 取版本的办法，默认 `agyVersion`；**只拿副本路径去跑**。
 * @param options.hashOf - 算哈希的办法，默认 `sha256File`。
 * @param options.tmpRoot - 临时目录建在哪，默认系统的临时目录。
 * @param options.now - 取当前时间，默认 `Date.now`。
 * @returns `{ next, update, missing }`：`next` 是这次要存下的结果；`update` 是 `{ from, to }`（第一次看是
 *   `null`，只记下底不报；取版本出错时多一项 `error`）；`missing` 说他那份程序不在。
 */
export async function watchUpdate({ watch, last, versionOf = agyVersion, hashOf = sha256File, tmpRoot = tmpdir(), now = Date.now }) {
    if (typeof watch !== 'string' || watch === '') return { next: last ?? null, update: null, missing: false }
    let info
    try {
        info = await stat(watch)
    } catch (error) {
        if (error?.code === 'ENOENT') return { next: last ?? null, update: null, missing: true }
        throw error
    }
    const size = info.size
    const mtimeMs = info.mtimeMs
    if (last && last.size === size && last.mtimeMs === mtimeMs) {
        return { next: { ...last, checkedAt: now() }, update: null, missing: false }
    }
    const sha256 = await hashOf(watch)
    if (last && last.sha256 === sha256) {
        return { next: { ...last, size, mtimeMs, checkedAt: now() }, update: null, missing: false }
    }
    // 第一次看，或者哈希变了：复制一份到临时目录，用临时的隔离用户目录跑，绝不直接跑他那份。
    const dir = await mkdtemp(join(tmpRoot, 'dsh-agy-watch-'))
    try {
        const copy = join(dir, basename(watch))
        await copyFile(watch, copy)
        let version = null
        let failure = null
        try {
            version = (await versionOf(copy, { tmpRoot })).version
        } catch (error) {
            failure = describeError(error)
        }
        const next = { size, mtimeMs, sha256, version, checkedAt: now() }
        let update = null
        if (last) {
            update = { from: last.version, to: version }
            if (failure !== null) update.error = failure
        }
        return { next, update, missing: false }
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

/**
 * 账号登录模式下查恢复：在临时隔离目录里跑一次 `agy models`（不耗额度），核对本机钥匙串登录态是否恢复。
 */
export async function probeAgyAccount({
    path,
    driverEnv = {},
    env = process.env,
    execFile = defaultExecFile,
    tmpRoot = tmpdir(),
    timeoutMs = 30000,
    platform = process.platform,
} = {}) {
    if (typeof path !== 'string' || path === '') return { status: 'unknown', via: 'probe' }
    const home = await mkdtemp(join(tmpRoot, 'dsh-agy-probe-'))
    try {
        const merged = { ...env }
        for (const [key, value] of Object.entries(driverEnv ?? {})) {
            if (platform === 'win32') {
                const upper = key.toUpperCase()
                for (const existing of Object.keys(merged)) {
                    if (existing.toUpperCase() === upper) delete merged[existing]
                }
            }
            merged[key] = value
        }
        const { stdout } = await execFile(path, ['models'], {
            env: isolatedEnv(merged, home),
            cwd: home,
            timeout: timeoutMs,
            windowsHide: true,
        })
        if (typeof stdout === 'string' && stdout.trim() !== '') return { status: 'allowed', via: 'probe' }
        return { status: 'unknown', via: 'probe' }
    } catch (error) {
        const output = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${describeError(error)}`.trim()
        if (ACCOUNT_AUTH_PATTERN.test(output)) {
            return { status: 'rejected', via: 'probe', cause: 'account', reason: output.slice(0, 200) }
        }
        return { status: 'unknown', via: 'probe' }
    } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {})
    }
}
