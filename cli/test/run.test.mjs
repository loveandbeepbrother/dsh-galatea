/**
 * CLI 执行方：一轮一个进程（`cli/run.js`）。
 *
 * 真起子进程：用 `process.execPath` 跑 `-e` 小脚本代替 agy。测的是进程这一层——标准输入怎么写进去、
 * 标准输出怎么一行一行交出来、标准错误的尾巴、时限和中止、结束整组优先于只结束这一个进程、`drained`
 * 的安静窗口和上限、起不来的交回、调用方给的起进程函数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { startRun } from '../run.js'

/** 用 node 跑一段小脚本：`-e` 交来的脚本代替 agy。 */
function nodeScript(source) {
    return { command: process.execPath, args: ['-e', source] }
}

/**
 * 替身起进程：真用 node 的 `spawn` 起同一个进程，但记下 `kill` 调了几次，测试据此看结束整组以后有没有再杀这一个。
 *
 * @param kills - 每次 `kill` 往里记一个参数（没给参数时是 `undefined`）。
 * @returns `spawn` 函数，参数形状和 `jobs.prepare` 交回的一样。
 */
function spySpawn(kills) {
    return ({ command, args, cwd, env }) => {
        const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        const wrapped = {
            stdin: child.stdin,
            stdout: child.stdout,
            stderr: child.stderr,
            pid: child.pid,
            get exitCode() { return child.exitCode },
            get signalCode() { return child.signalCode },
            kill(signal) {
                kills.push(signal)
                return child.kill(signal)
            },
            on: (event, listener) => { child.on(event, listener); return wrapped },
            once: (event, listener) => { child.once(event, listener); return wrapped },
            off: (event, listener) => { child.off(event, listener); return wrapped },
        }
        return wrapped
    }
}

test('标准输入收到一行 JSON（event 是 user、内容原样），标准输入关了；标准输出逐行按顺序交出并去掉 \\r，done 的退出码和 stoppedBy 对', { timeout: 20_000 }, async () => {
    const script = `const chunks = []
process.stdin.on('data', chunk => chunks.push(chunk))
process.stdin.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8')
    process.stdout.write(JSON.stringify({ text }) + '\\r\\n')
    process.stdout.write('第一行\\r\\n第二行\\n')
    process.exitCode = 3
})`
    const input = '第一段\n第二段带着「引号」和\t制表符'
    const lines = []
    const run = startRun({
        ...nodeScript(script),
        input,
        onLine: line => lines.push(line),
    })
    assert.equal(typeof run.pid, 'number', '起进程的句柄里就要有进程编号')
    const result = await run.done

    assert.equal(result.exitCode, 3)
    assert.equal(result.stoppedBy, null)
    assert.equal(result.stderr, '')
    assert.equal(lines.length, 3, '一行回声、两行输出')
    const echo = JSON.parse(lines[0])
    const expected = `${JSON.stringify({ event: 'user', message: { content: input } })}\n`
    assert.equal(echo.text, expected, '标准输入收到的整份内容')
    assert.equal(echo.text.split('\n').length, 2, '消息里的换行被转义，物理上只有一行；结尾那次换行之后标准输入就关了')
    assert.deepEqual(lines.slice(1), ['第一行', '第二行'])
    for (const line of lines) assert.equal(line.endsWith('\r'), false, `行尾的 \\r 要去掉：${JSON.stringify(line)}`)
})

const waitingScript = "console.log('development_fake_ready');setInterval(() => {}, 1000)"

function childReady() {
    let ready
    const started = new Promise(resolve => { ready = resolve })
    return { started, onLine: line => { if (line === 'development_fake_ready') ready() } }
}

test('超过时限：到时限就 stop(timeout)，进程结束', { timeout: 20_000 }, async t => {
    const { started, onLine } = childReady()
    // 用时钟触发约定的 300ms 回调，而不是拿 300ms 当子 Node 启动预算。
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const run = startRun({
        ...nodeScript(waitingScript),
        input: '一直算',
        timeoutMs: 300,
        onLine,
    })
    try {
        await started
        t.mock.timers.tick(300)
    } finally {
        t.mock.timers.reset()
    }
    const result = await run.done
    assert.equal(result.stoppedBy, 'timeout')
    assert.equal(result.spawnError, undefined)
})

function idleRun(t, options = {}) {
    let now = 0
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.kill = () => child.emit('close', null, null)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const run = startRun({ spawn: () => child, now: () => now, idleTimeoutMs: 200, ...options })
    return {
        run,
        stdout: child.stdout,
        async advance(ms) {
            now += ms
            t.mock.timers.tick(ms)
            await Promise.resolve()
        },
    }
}

for (const progress of ['stdout', 'touch', 'probeProgress']) {
    test(`无进展计时：${progress} 推迟判定，之后静默仍会超时`, async t => {
        let mtime = 0
        const { run, stdout, advance } = idleRun(t, { probeProgress: async () => mtime })
        const outcomes = []
        run.done.then(outcome => outcomes.push(outcome))
        await advance(150)
        if (progress === 'stdout') stdout.write('尚无换行的数据')
        if (progress === 'touch') run.touch()
        if (progress === 'probeProgress') mtime = 150
        await advance(100)
        assert.equal(outcomes.length, 0)
        await advance(150)
        assert.equal((await run.done).stoppedBy, 'idle-timeout')
    })
}

test('无进展计时：探测文件失败时按静默超时，挂起的探测不挡墙钟', async t => {
    await t.test('探测抛错', async t => {
        const { run, advance } = idleRun(t, { probeProgress: async () => { throw new Error('development_fake') } })
        await advance(200)
        assert.equal((await run.done).stoppedBy, 'idle-timeout')
    })
    await t.test('探测尚未返回', async t => {
        let resolveProbe
        const probe = new Promise(resolve => { resolveProbe = resolve })
        const { run, advance } = idleRun(t, { timeoutMs: 300, probeProgress: () => probe })
        await advance(200)
        await advance(100)
        assert.equal((await run.done).stoppedBy, 'timeout')
        resolveProbe(300)
    })
})

test('用户中止：signal 中止以后 stoppedBy 是 abort', { timeout: 20_000 }, async () => {
    const controller = new AbortController()
    const { started, onLine } = childReady()
    const run = startRun({
        ...nodeScript(waitingScript),
        input: '一直算',
        signal: controller.signal,
        onLine,
    })
    await started
    controller.abort()
    const result = await run.done
    assert.equal(result.stoppedBy, 'abort')
})

test('stop 先交给 end：end 真的结束了整组就不再调 child.kill，end 交回 false 时调 child.kill，stop 调两次只生效一次', { timeout: 20_000 }, async () => {
    // end 自己把进程结束了：不该再只杀这一个。
    const kills = []
    const ends = []
    let first
    const firstReady = childReady()
    first = startRun({
        ...nodeScript(waitingScript),
        input: '一等',
        onLine: firstReady.onLine,
        spawn: spySpawn(kills),
        end: async () => {
            ends.push(1)
            process.kill(first.pid)
            return true
        },
    })
    await firstReady.started
    await first.stop('resume-mismatch')
    const firstResult = await first.done
    assert.equal(ends.length, 1)
    assert.equal(kills.length, 0, 'end 结束了整组')
    assert.equal(firstResult.stoppedBy, 'resume-mismatch')

    // end 说没结束掉：退到 child.kill；再 stop 一次不重复做事。
    const killsAgain = []
    let second
    const secondReady = childReady()
    second = startRun({
        ...nodeScript(waitingScript),
        input: '一等',
        onLine: secondReady.onLine,
        spawn: spySpawn(killsAgain),
        end: async () => false,
    })
    await secondReady.started
    await second.stop('timeout')
    await second.stop('abort')
    const secondResult = await second.done
    assert.equal(killsAgain.length, 1, '只杀一次')
    assert.equal(secondResult.stoppedBy, 'timeout', '第一次的 reason 留着')
})

test('起不来：done 交回 spawnError，不抛', { timeout: 20_000 }, async () => {
    const run = startRun({
        command: join(tmpdir(), `dsh-galatea-cli-no-such-program-${process.pid}.exe`),
        args: [],
        input: '喂',
        timeoutMs: 5000,
    })
    const result = await run.done
    assert.equal(result.exitCode, null)
    assert.equal(result.signalCode, null)
    assert.equal(result.stoppedBy, null)
    assert.equal(typeof result.spawnError, 'string')
    assert.ok(result.spawnError.length > 0)
})

test('进程退了、管道被它开的子孙进程占着：等一会儿交给 end，再等一会儿按退出收尾，不卡到时限', { timeout: 20_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'development-fake-cli-ready-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const ready = join(dir, 'ready')
    // 父进程开一个继承标准输出的孙进程（一直挂着），写下孙进程的编号就退出。
    const script = `const { spawn } = require('node:child_process')
const child = spawn(process.execPath, ['-e', 'process.stdout.write("development_fake_ready\\\\n");setInterval(() => {}, 1000)'], { stdio: 'inherit' })
process.stdout.write(String(child.pid) + '\\n');
// 让孙进程完成预加载，同时保留它继承的 stdout；用独立握手文件，不由父进程消费管道。
const { existsSync } = require('node:fs');
const timer = setInterval(() => { if (existsSync(process.argv[1])) { clearInterval(timer); process.exit(0) } }, 10)`
    const lines = []
    const ends = []
    const begin = Date.now()
    const run = startRun({
        ...nodeScript(script),
        args: ['-e', script, ready],
        input: '喂',
        exitGraceMs: 200,
        timeoutMs: 15_000,
        onLine: line => {
            if (line === 'development_fake_ready') writeFileSync(ready, '')
            else lines.push(line)
        },
        end: async () => {
            ends.push(Date.now() - begin)
            return false
        },
    })
    try {
        const result = await run.done
        assert.equal(result.exitCode, 0)
        assert.equal(result.stoppedBy, null, '不算超时')
        assert.ok(Date.now() - begin < 10_000, '没有卡到时限')
        assert.ok(ends.length >= 1, '交给过 end')
    } finally {
        const pid = Number(lines[0])
        if (Number.isInteger(pid) && pid > 0) {
            try {
                process.kill(pid)
            } catch {
                // 已经退了。
            }
        }
    }
})
