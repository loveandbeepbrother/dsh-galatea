/**
 * CLI 执行方：起一个 CLI 进程跑一轮，跑完就退。
 *
 * - 管什么：起进程、把这一轮的消息写进标准输入、把标准输出一行一行交出去、收标准错误的尾巴、到时限或用户停止时结束
 *   整组进程、等它退出。读事件、调钩子、记绑定都在执行方的适配器里，这里不认 agy 的事件格式：交出去的就是一行文字，
 *   行里是什么由调用方解析。
 * - 为什么标准输入只写一行就关：一行 `user` 事件交完这一轮，agy 跑完自己退（规格 2.1 节）。放命令行会撞上 Windows
 *   32767 个字符的上限，带附加上下文的消息会超；而且进程要先放进作业对象再开始干活，消息从标准输入交进去才排在
 *   登记进作业之后。
 * - 为什么先结束整组：进程会开命令、子智能体这些子孙进程，父进程退了孙进程还在。作业对象能整组结束，一个不留；
 *   只结束父进程时子孙会留下来。所以 `stop` 先把这一轮交回给 `end`（`jobs.end(会话)`），它没结束掉才退到
 *   `child.kill()`，3 秒还没退再 `killTree(pid)`。
 * - `drained()`：管道里还剩多少数据读不到，所以按“安静了 `quietMs` 毫秒没有新数据”算：每收到一块标准输出记下时间，
 *   每 10 毫秒看一次，离最后一次收到数据满 `quietMs` 就兑现，最多等 `drainMaxMs` 也兑现；进程已经关掉标准输出时马上兑现。
 *   agy 先把一步写进事件流、再调钩子，钩子命令起来要零点几秒，所以到钩子时这一轮的数据早就在管道里了，一个 50 毫秒的
 *   安静窗口足够。
 * - 标准错误：默认起的进程逐行交给 `onStderr`，尾巴留在 `done.stderr` 里（最后 8000 个字符）。`jobs.js` 的 `prepare`
 *   交回的起进程函数没有标准错误流——标准错误由它自己收、按它 `prepare(sessionId, limitMB, { stderr })` 的回调交——
 *   这时这里读不到，`done.stderr` 是空字符串。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/run
 */

import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { spawn as spawnProcess } from 'node:child_process'
import { createInterface } from 'node:readline'

/** `done.stderr` 留最后多少个字符。 */
const STDERR_KEEP = 8000

/** 交给 `end` 以后等进程退多久，还没退就用 `killTree` 结束整组。 */
const KILL_GRACE_MS = 3000

/** 进程退了以后等管道关多久；还没关（后台子孙进程占着）就结束整组，再等这么久还没关就按退出收尾。 */
const EXIT_GRACE_MS = 5000

/** `drained()` 隔多久看一次。 */
const DRAIN_POLL_MS = 10

/**
 * 默认的结束整组：Windows 上 `taskkill /T /F`（连子孙一起），别的系统给进程发 `SIGKILL`。出错不管。
 *
 * @param pid - 进程编号。
 */
function defaultKillTree(pid) {
    if (process.platform === 'win32') {
        try {
            spawnProcess('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true }).on('error', () => {})
        } catch {
            // 结束不掉这一个就只能算了：进程本来就要退的，3 秒后还不行也只是留下子孙。
        }
        return
    }
    try {
        process.kill(pid, 'SIGKILL')
    } catch {
        // 同上。
    }
}

/**
 * 默认起进程：标准输入、输出、错误都是管道，不弹窗口。
 *
 * @param options - `{ command, args, cwd, env }`。
 * @returns 子进程。
 */
function defaultSpawn({ command, args, cwd, env }) {
    return spawnProcess(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
}

/**
 * 起一个 CLI 进程跑一轮，同步交回句柄。进程起来以后马上把这一轮的消息写进标准输入并关掉它。
 *
 * @param options.command - 要跑的程序的命令行。
 * @param options.args - 命令行的参数。
 * @param options.cwd - 工作目录。
 * @param options.env - 环境变量。
 * @param options.input - 这一轮交给 CLI 的消息文字。
 * @param options.spawn - 起进程的函数（`jobs.prepare` 交回的那种），不给时用 Node 的 `spawn`。
 * @param options.end - `() => Promise<boolean>`，结束整组（`jobs.end(会话)`），可以不给。
 * @param options.onLine - 标准输出的每一行（去掉行尾 `\r`）。
 * @param options.onStderr - 标准错误的每一行，可选。
 * @param options.timeoutMs - 一轮最长多久，到了 `stop('timeout')`。
 * @param options.idleTimeoutMs - 最长允许多久无进展，到了 `stop('idle-timeout')`。
 * @param options.probeProgress - 临近无进展超时时确认最新进展的时间（epoch 毫秒）。
 * @param options.signal - 可选的 `AbortSignal`，中止时 `stop('abort')`。
 * @param options.killTree - `(pid) => void`，3 秒还没退时结束整组。
 * @param options.exitGraceMs - 进程退了以后等管道关多久（测试用），默认 5 秒。
 * @param options.quietMs - `drained()` 的安静窗口，默认 50。
 * @param options.drainMaxMs - `drained()` 最多等多久，默认 2000。
 * @param options.now - 默认 `Date.now`。
 * @returns `{ pid, drained, stop, touch, done }`。`touch(at?)` 记录进展，`done` 在进程退出、输出读完后兑现结果。
 */
export function startRun(options = {}) {
    const {
        command,
        args = [],
        cwd,
        env,
        input = '',
        spawn: startProcess = defaultSpawn,
        end,
        onLine,
        onStderr,
        timeoutMs,
        idleTimeoutMs,
        probeProgress,
        signal,
        killTree = defaultKillTree,
        exitGraceMs = EXIT_GRACE_MS,
        quietMs = 50,
        drainMaxMs = 2000,
        now = Date.now,
    } = options

    const startedAt = now()
    /** 最后一次收到标准输出数据的时间：`drained()` 按真实墙钟算管道安静时长，不受假时钟冻结影响。 */
    let lastDataAt = Date.now()
    let lastProgressAt = startedAt
    /** 标准输出已经关了：`drained()` 马上兑现。 */
    let stdoutEnded = false
    /** 进程已经结束（`close` 到了，或者进程根本没起来）。 */
    let closed = false
    let exited = false
    /** 这一轮被谁结束的；没结束过是 `null`。 */
    let stoppedBy = null
    let stopPromise = null
    let spawnError = null
    let exitCode = null
    let signalCode = null
    let stderrText = ''
    let timeoutTimer = null
    let idleTimer = null
    let killTimer = null
    let exitTimer = null
    let settleClose = () => {}

    let child = null
    try {
        child = startProcess({ command, args, cwd, env }) ?? null
    } catch (error) {
        // 起进程本身抛错（权限不够、程序是个目录之类）：和 error 事件一样由 done 交回，不抛，
        // 因为调用方拿到句柄才能按这一轮失败收尾。
        spawnError = describeError(error)
    }
    if (child === null) stdoutEnded = true

    /** 标准错误：尾巴留着，给了 `onStderr` 就逐行交出去。 */
    const stderr = child?.stderr
    if (stderr !== undefined && stderr !== null) {
        stderr.setEncoding?.('utf8')
        stderr.on('error', () => {})
        stderr.on('data', (chunk) => { stderrText = (stderrText + chunk).slice(-STDERR_KEEP) })
        if (typeof onStderr === 'function') {
            createInterface({ input: stderr, crlfDelay: Infinity }).on('line', (line) => onStderr(line.replace(/\r$/, '')))
        }
    }

    function touch(at = now()) {
        if (Number.isFinite(at) && at > lastProgressAt) lastProgressAt = at
    }

    const noteStdout = () => {
        lastDataAt = Date.now()
        touch(now())
    }
    /** 标准输出：收到数据就记进展和管道活动，完整行再交给调用方。 */
    const stdout = child?.stdout
    if (stdout !== undefined && stdout !== null) {
        stdout.on('error', () => {})
        stdout.on('data', noteStdout)
        const lines = createInterface({ input: stdout, crlfDelay: Infinity })
        lines.on('line', (line) => {
            noteStdout()
            if (typeof onLine === 'function') onLine(line.replace(/\r$/, ''))
        })
        lines.on('close', () => { stdoutEnded = true })
        stdout.on('end', () => { stdoutEnded = true })
        stdout.on('close', () => { stdoutEnded = true })
    } else {
        stdoutEnded = true
    }

    /** 标准输入：一行 `user` 事件交完这一轮，然后关掉。进程没起来时写不进去，`done` 里会带 `spawnError`。 */
    const stdin = child?.stdin
    if (stdin !== undefined && stdin !== null) {
        stdin.on('error', () => {})
        try {
            stdin.write(`${JSON.stringify({ event: 'user', message: { content: input } })}\n`)
            stdin.end()
        } catch {
            // 交给 `done` 报。
        }
    }

    /** 进程结束：`close` 到了，或者根本没起来（这时不会再有输出要读）。 */
    const closedPromise = new Promise((resolve) => {
        settleClose = () => {
            if (closed) return
            closed = true
            clearDeadlineTimers()
            clearTimeout(killTimer)
            killTimer = null
            clearTimeout(exitTimer)
            exitTimer = null
            resolve()
        }
        if (child === null) {
            settleClose()
            return
        }
        child.on('close', (code, exitSignal) => {
            exitCode = code ?? null
            signalCode = exitSignal ?? null
            settleClose()
        })
        // 进程退了，管道可能还被它开的后台子孙进程占着（继承了句柄）：等一会儿还没关，就结束整组；再等一会儿还没关，按退出收尾。
        child.on('exit', (code, exitSignal) => {
            if (closed) return
            exited = true
            clearDeadlineTimers()
            exitCode = code ?? null
            signalCode = exitSignal ?? null
            exitTimer = setTimeout(async () => {
                if (closed) return
                try {
                    await end?.()
                } catch {
                    // 结束不了也照样收尾。
                }
                exitTimer = setTimeout(() => settleClose(), exitGraceMs)
            }, exitGraceMs)
        })
    })

    // 进程没起来（找不到程序之类）：记下原因，`done` 带上 `spawnError`，不抛。
    child?.on('error', (error) => {
        if (child.pid !== undefined) return
        spawnError = describeError(error)
        settleClose()
    })

    /**
     * 结束这一轮：只有第一次生效。先交给 `end` 结束整组，它没结束掉才退到只杀这一个进程；
     * 3 秒还没退就 `killTree(pid)`（Windows 上连子孙一起）。
     *
     * @param reason - 为什么结束（`timeout`、`abort`，或调用方自己的原因）。
     * @returns Promise：整组结束掉时为 `true`，退到只杀这一个进程时为 `false`。
     */
    function stop(reason) {
        if (stoppedBy !== null) return stopPromise ?? Promise.resolve(false)
        stoppedBy = typeof reason === 'string' && reason !== '' ? reason : 'stopped'
        clearDeadlineTimers()
        stopPromise = (async () => {
            let ended = false
            if (typeof end === 'function') {
                try {
                    ended = (await end()) === true
                } catch {
                    ended = false
                }
            }
            if (!ended && child !== null) {
                try {
                    child.kill()
                } catch {
                    // 已经退了。
                }
            }
            if (!closed && child?.pid !== undefined) {
                killTimer = setTimeout(() => {
                    killTimer = null
                    if (closed) return
                    try {
                        killTree(child.pid)
                    } catch {
                        // 出错不管。
                    }
                }, KILL_GRACE_MS)
            }
            return ended
        })()
        return stopPromise
    }

    function clearDeadlineTimers() {
        clearTimeout(timeoutTimer)
        clearTimeout(idleTimer)
        timeoutTimer = null
        idleTimer = null
    }

    const idlePollMs = Math.min(60_000, Math.max(50, Math.floor(idleTimeoutMs / 4)))
    function watchIdle() {
        if (closed || exited || stoppedBy !== null) return
        idleTimer = setTimeout(async () => {
            idleTimer = null
            if (now() - lastProgressAt >= idleTimeoutMs) {
                try {
                    const at = await probeProgress?.()
                    if (at !== undefined) touch(at)
                } catch {
                    // 文件进展探测失败时仍按已知进展判定。
                }
                if (closed || exited || stoppedBy !== null) return
                if (now() - lastProgressAt >= idleTimeoutMs) {
                    void stop('idle-timeout')
                    return
                }
            }
            watchIdle()
        }, idlePollMs)
    }

    /**
     * 标准输出“此刻管道里已有的都读完了”时兑现：安静了 `quietMs` 没有新数据，或者等满 `drainMaxMs`，
     * 或者标准输出已经关了。
     *
     * @returns Promise<void>。
     */
    function drained() {
        if (stdoutEnded) return Promise.resolve()
        return new Promise((resolve) => {
            const deadline = Date.now() + drainMaxMs
            const check = () => {
                if (stdoutEnded) {
                    resolve()
                    return
                }
                const time = Date.now()
                if (time - lastDataAt >= quietMs || time >= deadline) {
                    resolve()
                    return
                }
                setTimeout(check, DRAIN_POLL_MS)
            }
            setTimeout(check, DRAIN_POLL_MS)
        })
    }

    /** 中止：经 `stop` 结束这一轮，作业里整组一起结束。 */
    const onAbort = () => { void stop('abort') }

    const done = closedPromise.then(async () => {
        // 没被结束过的一轮：进程退了，作业里可能还留着它开的子孙进程，也交回一次。
        if (stoppedBy === null && typeof end === 'function') {
            try {
                await end()
            } catch {
                // 这一轮已经结束，结束不了也不改变结果。
            }
        }
        clearTimeout(killTimer)
        killTimer = null
        if (signal !== undefined && signal !== null) signal.removeEventListener('abort', onAbort)
        const failed = spawnError !== null
        const result = {
            exitCode: failed ? null : exitCode,
            signalCode: failed ? null : signalCode,
            stoppedBy,
            stderr: stderrText.slice(-STDERR_KEEP),
            startedAt,
            endedAt: now(),
        }
        if (failed) result.spawnError = spawnError
        return result
    })

    if (!closed && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timeoutTimer = setTimeout(() => { void stop('timeout') }, timeoutMs)
    }
    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) watchIdle()
    if (signal !== undefined && signal !== null) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
    }

    return { pid: child?.pid, drained, stop, touch, done }
}
