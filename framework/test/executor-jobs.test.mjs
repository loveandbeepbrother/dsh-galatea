// @runs-on: both
/**
 * 会话进程树的内存上限（jobs.js）：几家声明取最小；不是 Windows 报一次、照常开；助手协议（登记好才放行标准输入、
 * 登记不成结束进程、到线回报、助手退出报出来并在下次重起）；Windows 上用真助手结束一个吃内存的进程树。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryJobs, helperScriptFile, policyMemoryLimit } from '../executor/jobs.js'
import { createHeavyWork } from '../executor/heavy-work.js'
import { checkConcurrentHeavy, checkHeavyLimit, checkHeavyOwnerLoss, checkHeavyPolicy, checkLowPhysicalAdmission } from './support/heavy-cases.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))

/** 假助手：起来就报 ready；收到“req key pid 上限”一行，按 `answer(req, key, pid)` 回 assigned 或 refused。 */
function fakeHelper(answer = () => 'assigned', reportReady = true) {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.lines = []
    child.killed = false
    child.say = line => {
        child.stdout.write(`${line}\n`)
        if (line.includes('"event":"ended"') && child.drain) {
            child.stdout.write(`${child.drain}\n`)
            child.drain = null
        }
    }
    child.kill = () => {
        child.killed = true
        return true
    }
    child.stdin.on('data', (chunk) => {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
            child.lines.push(line)
            if (line.startsWith('memory ')) {
                const [, req] = line.split(' ')
                if (child.memoryAnswer === 'silent') continue
                const ok = child.memoryAnswer !== 'fail'
                child.say(JSON.stringify({ event: 'memory', req: Number(req), ok, ...ok ? { commitFreeMB: 2048, commitLimitMB: 32000, physFreeMB: 700 } : {} }))
                continue
            }
            if (line.startsWith('end ')) {
                const [, req, key, drain] = line.split(' ')
                const reply = `{"event":"terminated","req":${req},"key":${key},"found":${child.endAnswer !== 'missing'}}`
                if (drain) child.drain = reply
                else if (child.endAnswer !== 'silent') child.say(reply)
                continue
            }
            const [req, key, pid] = line.split(' ')
            const verdict = answer(Number(req), Number(key), Number(pid))
            if (verdict === 'assigned') child.say(`{"event":"assigned","req":${req},"key":${key}}`)
            else if (verdict !== 'silent') child.say(JSON.stringify({ event: 'refused', req: Number(req), key: Number(key), error: verdict }))
        }
    })
    if (reportReady) setImmediate(() => child.say('{"event":"ready"}'))
    return child
}

/** 假的 Claude Code 进程：记下写进来的标准输入。 */
function fakeProcess(pid) {
    const child = new EventEmitter()
    child.pid = pid
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.exitCode = null
    child.received = ''
    child.stdin.on('data', (chunk) => { child.received += String(chunk) })
    child.kill = () => {
        child.killed = true
        setImmediate(() => child.emit('exit', 1, null))
        return true
    }
    return child
}

function harness({ answer, platform = 'win32', reportReady = true, readyTimeoutMs, category = 'agent-sdk', label = 'Claude Code' } = {}) {
    const reports = []
    const helpers = []
    const processes = []
    let pid = 100
    const jobs = createMemoryJobs({
        report: (kind, detail) => reports.push({ kind, ...detail }),
        category,
        label,
        platform,
        spawnHelper: () => {
            const helper = fakeHelper(answer, reportReady)
            helpers.push(helper)
            return helper
        },
        spawnProcess: () => {
            const child = fakeProcess(++pid)
            processes.push(child)
            return child
        },
        assignTimeoutMs: 200,
        readyTimeoutMs,
    })
    const options = { command: 'claude', args: [], cwd: 'D:/demo', env: {}, signal: new AbortController().signal }
    return { jobs, reports, helpers, processes, options }
}

test('development_fake 重活测试包有通用内存默认值，其他未登记任务须明确声明', async t => {
    const home = await mkdtemp(join(tmpdir(), 'heavy-defaults-'))
    const requests = []
    const heavy = createHeavyWork({ home, platform: 'win32',
        startHelper() {
            const child = fakeProcess(100)
            child.stdin.on('data', line => {
                const request = JSON.parse(String(line))
                requests.push(request)
                child.stdout.write(`${JSON.stringify({ event: 'heavy-reply', req: request.req, error: 'development_fake：不实际启动' })}\n`)
            })
            child.stdin.once('finish', () => child.emit('close', 0))
            setImmediate(() => child.stdout.write('{"event":"ready"}\n'))
            return child
        },
        startProcess: () => fakeProcess(101),
    })
    t.after(async () => {
        await heavy.close()
        await rm(home, { recursive: true, force: true })
    })
    await assert.rejects(heavy.run({ name: 'sample-task' }), /没有默认值，须写 --mb/)
    assert.deepEqual(requests, [])
    await heavy.run({ name: 'test:sample-package' })
    await heavy.run({ name: 'test:galatea/framework' })
    await heavy.run({ name: 'sample-task', mb: 256 })
    assert.deepEqual(requests.map(({ name, defaultMB, mb }) => [name, defaultMB, mb]), [
        ['test:sample-package', 1024, undefined],
        ['test:galatea/framework', 1536, undefined],
        ['sample-task', undefined, 256],
    ])
})

test('几家声明的内存上限取最小的；都没给是 undefined；不是正整数抛错（进程不开）', () => {
    assert.equal(policyMemoryLimit([{ skills: [] }, {}]), undefined)
    assert.equal(policyMemoryLimit([{ memoryLimitMB: 4096 }, { memoryLimitMB: 3072 }, {}]), 3072)
    assert.throws(() => policyMemoryLimit([{ memoryLimitMB: 0 }]), /正整数/)
    assert.throws(() => policyMemoryLimit([{ memoryLimitMB: 1.5 }]), /正整数/)
})

test('不是 Windows：报一次“不支持”，照常开进程（不给自己起进程的函数）', async () => {
    const h = harness({ platform: 'linux' })
    assert.equal(await h.jobs.prepare('s-a', 1024), undefined)
    assert.equal(await h.jobs.prepare('s-b', 1024), undefined)
    assert.deepEqual(h.reports.map(item => item.kind), ['agent-sdk/memory-limit-unsupported'])
    assert.equal(h.helpers.length, 0)
})

test('登记进作业以后才把标准输入接到进程上；登记的那一行是 req key pid 上限', async () => {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const h = harness({ answer: () => 'silent' })
    const spawn = await h.jobs.prepare('s-a', 4096)
    const proc = spawn(h.options)
    proc.stdin.write('{"type":"user"}\n')
    await tick()
    assert.equal(h.processes[0].received, '', '还没登记好：输入压着')
    assert.deepEqual(h.helpers[0].lines, [`1 1 ${h.processes[0].pid} 4096`])
    h.helpers[0].say('{"event":"assigned","req":1,"key":1}')
    await tick()
    await tick()
    assert.equal(h.processes[0].received, '{"type":"user"}\n', '登记好了：放行')
    release()
    await gate
    h.jobs.close()
})

test('登记不成：结束这个进程、报出来，输入不放行', async () => {
    const h = harness({ answer: () => '拒绝访问' })
    const spawn = await h.jobs.prepare('s-a', 4096)
    const proc = spawn(h.options)
    proc.stdin.write('{"type":"user"}\n')
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(h.processes[0].killed, true)
    assert.equal(h.processes[0].received, '')
    assert.deepEqual(h.reports.map(item => item.kind), ['agent-sdk/memory-limit-failed'])
    assert.match(h.reports[0].text, /会话 s-a .*没能放进内存上限的作业（拒绝访问）/)
    h.jobs.close()
})

test('到线：报 agent-sdk/memory-limit，写明会话、上限和峰值', async () => {
    const h = harness()
    const spawn = await h.jobs.prepare('s-a', 300)
    spawn(h.options)
    await tick()
    h.helpers[0].say('{"event":"killed","key":1,"peakMB":321}')
    await tick()
    const report = h.reports.find(item => item.kind === 'agent-sdk/memory-limit')
    assert.match(report.text, /会话 s-a 的 Claude Code 进程树提交内存到了上限 300MB（峰值 321MB），已经结束这一组进程/)
    assert.deepEqual(report.data, { subject: 's-a', limitMB: 300, peakMB: 321 })
    h.jobs.close()
})

test('助手退出：报出来；下一次开受限的进程时重起助手', async () => {
    const h = harness()
    await h.jobs.prepare('s-a', 300)
    h.helpers[0].emit('exit', 1)
    await tick()
    assert.deepEqual(h.reports.map(item => item.kind), ['agent-sdk/memory-guard-down'])
    assert.deepEqual(h.reports[0].data, { impact: 'sessions-blocked' }, '影响面由报的一方声明：受限会话都开不了轮')
    assert.match(h.reports[0].text, /项目会话、team 成员/)
    await h.jobs.prepare('s-b', 300)
    assert.equal(h.helpers.length, 2, '重起了一个')
    h.jobs.close()
})

test('助手起不来：prepare 抛错（这个进程不开）', async () => {
    const jobs = createMemoryJobs({
        report: () => {},
        category: 'agent-sdk',
        platform: 'win32',
        spawnHelper: () => {
            // 编译 C# 失败的助手：不报 ready，报 failed。
            const child = new EventEmitter()
            child.stdin = new PassThrough()
            child.stdout = new PassThrough()
            child.stderr = new PassThrough()
            child.killed = false
            child.kill = () => { child.killed = true; return true }
            setImmediate(() => child.stdout.write('{"event":"failed","error":"Add-Type 失败"}\n'))
            return child
        },
    })
    await assert.rejects(jobs.prepare('s-a', 300), /内存上限助手起不来/)
})

test('Claude Code 进程退出后，再来 killed 照样报 agent-sdk/memory-limit', async () => {
    const h = harness()
    const spawn = await h.jobs.prepare('s-a', 300)
    const proc = spawn(h.options)
    proc.stdin.write('go\n')
    for (let i = 0; i < 20 && h.processes[0].received === ''; i++) await tick()
    assert.equal(h.processes[0].received, 'go\n', '登记完成：标准输入已放行')
    h.processes[0].emit('exit', 0, null)
    await tick()
    h.helpers[0].say('{"event":"killed","key":1,"peakMB":321}')
    await tick()
    const report = h.reports.find(item => item.kind === 'agent-sdk/memory-limit')
    assert.ok(report)
    assert.match(report.text, /会话 s-a .*300MB（峰值 321MB）/)
    assert.deepEqual(report.data, { subject: 's-a', limitMB: 300, peakMB: 321 })
    h.jobs.close()
})

test('真助手（只在 Windows 上）：到线上报并停止；重活超限和正常结束通知只记一行', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
    const reports = []
    const jobs = createMemoryJobs({ report: (kind, detail) => reports.push({ kind, ...detail }), category: 'agent-sdk' })
    try {
        const spawn = await jobs.prepare('s-real', 300)
        // 进程先读一行标准输入再开始吃（像 Claude Code 等到第一条输入才开工具进程）：验证登记好才放行。
        const eat = "process.stdin.once('data',()=>{const a=[];const t=setInterval(()=>{if(a.length>=30){clearInterval(t);process.exit(7)}a.push(Buffer.alloc(50*1024*1024,1))},50)})"
        const proc = spawn({ command: process.execPath, args: ['-e', eat], cwd: process.cwd(), env: process.env, signal: new AbortController().signal })
        proc.stdin.write('go\n')
        const exit = await new Promise(resolve => proc.on('exit', code => resolve(code)))
        await new Promise(resolve => setTimeout(resolve, 500))
        assert.notEqual(exit, 7, '到了封顶还没被结束：上限没生效')
        assert.equal(exit, 0xC0000017, '按内存不足结束')
        assert.ok(reports.some(item => item.kind === 'agent-sdk/memory-limit' && item.data.subject === 's-real'))
    } finally {
        jobs.close()
    }
    await checkHeavyLimit()
})

test('真 PowerShell 助手就绪；重活预算、停单选择、身份与校准', { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'jobs-script-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const path = helperScriptFile(directory)
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const ready = await new Promise((resolve) => {
        let out = ''
        const timer = setTimeout(() => resolve(false), 20_000)
        child.stdout.on('data', (data) => {
            out += data
            if (out.includes('"event":"ready"')) {
                clearTimeout(timer)
                resolve(true)
            }
        })
        child.on('exit', () => {
            clearTimeout(timer)
            resolve(false)
        })
    })
    child.stdin.end()
    assert.equal(ready, true, '真的助手 20 秒内报 ready')
    await checkHeavyPolicy(directory)
})

test('结束整组：按会话的 key 发 end req key，助手说结束了交回 true；没有作业、助手说没有、等不到回话都交回 false', async () => {
    const h = harness()
    assert.equal(await h.jobs.end('s-none'), false, '还没起过进程的会话没有作业')
    const spawn = await h.jobs.prepare('s-end', 2048)
    spawn(h.options)
    await tick()
    assert.equal(await h.jobs.end('s-end'), true)
    assert.equal(h.helpers[0].lines.at(-1), 'end 2 1')
    h.helpers[0].endAnswer = 'missing'
    assert.equal(await h.jobs.end('s-end'), false)
    h.helpers[0].endAnswer = 'silent'
    assert.equal(await h.jobs.end('s-end'), false, '等到 assignTimeoutMs 就不等了')
    h.jobs.close()
})

test('真助手（只在 Windows 上）：end 结束整组；跨进程抢占用，主人卡住或进程退出仍收尾', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
    const jobs = createMemoryJobs({ report: () => {}, category: 'cli' })
    try {
        const spawn = await jobs.prepare('s-end-real', 1024)
        // 子进程开一个孙进程（各自睡着），把孙进程的 pid 写到标准输出。不用 detached：Node 给 detached 的进程带“脱离作业”的标志，
        // 作业不许脱离，那样起不来（模块说明里的已知缺口）。
        // 等孙进程执行到用户脚本才发 pid，避免在它还没完成发版预加载时就结束进程树。
        const parent = "const c=require('child_process').spawn(process.execPath,['-e','console.log(process.pid);setInterval(()=>{},1000)'],{stdio:['ignore','pipe','inherit']});c.stdout.once('data', data=>process.stdout.write(data));process.stdin.resume();setInterval(()=>{},1000)"
        const proc = spawn({ command: process.execPath, args: ['-e', parent], cwd: process.cwd(), env: process.env, signal: new AbortController().signal })
        proc.stdin.write('go\n')
        const grandchild = await new Promise((resolve) => {
            let out = ''
            proc.stdout.on('data', (data) => {
                out += data
                const match = out.match(/(\d+)\s/)
                if (match) resolve(Number(match[1]))
            })
        })
        const exited = new Promise(resolve => proc.on('exit', resolve))
        assert.equal(await jobs.end('s-end-real'), true)
        await exited
        await new Promise(resolve => setTimeout(resolve, 500))
        let alive = true
        try {
            process.kill(grandchild, 0)
        } catch {
            alive = false
        }
        if (alive) process.kill(grandchild)
        assert.equal(alive, false, '孙进程也在作业里，应当一起结束')
    } finally {
        jobs.close()
    }
    await checkHeavyOwnerLoss()
})

test('等整组退干净：terminated 不是 ended，直接子进程退了仍等待后代', async () => {
    const h = harness()
    const spawn = await h.jobs.prepare('development_fake-group', 4096, { killOnClose: true })
    const proc = spawn(h.options)
    proc.stdin.write('go\n')
    await tick()
    assert.match(h.helpers[0].lines[0], / 4096 1$/, '关闭即杀只由新调用方显式选择')
    h.processes[0].emit('exit', 0, null)
    let finished = false
    const ending = h.jobs.end('development_fake-group', { waitForExit: true }).then(value => { finished = true; return value })
    await tick()
    assert.equal(finished, false, 'terminated 只确认已请求结束，不能释放队列')
    h.helpers[0].say('{"event":"ended","key":1}')
    assert.equal(await ending, true)
    h.jobs.close()
})

test('查系统内存：经助手发 memory req，交回提交量余量、提交上限、可用物理内存；查不到、等不到、不是 Windows 都交回 null', async () => {
    const h = harness()
    assert.deepEqual(await h.jobs.memory(), { commitFreeMB: 2048, commitLimitMB: 32000, physFreeMB: 700 })
    assert.match(h.helpers[0].lines.at(-1), /^memory \d+$/)
    h.helpers[0].memoryAnswer = 'fail'
    assert.equal(await h.jobs.memory(), null)
    h.helpers[0].memoryAnswer = 'silent'
    assert.equal(await h.jobs.memory(), null, '等到 assignTimeoutMs 就不等了')
    h.jobs.close()
    const other = harness({ platform: 'linux' })
    assert.equal(await other.jobs.memory(), null)
    assert.equal(other.helpers.length, 0, '不是 Windows 不起助手')
})

test('真助手（只在 Windows 上）：查询系统内存；并跑、排队、取消、采样失败与待确认停单', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
    const jobs = createMemoryJobs({ report: () => {}, category: 'cli' })
    try {
        const memory = await jobs.memory()
        assert.ok(memory !== null)
        for (const value of Object.values(memory)) assert.ok(Number.isFinite(value) && value >= 0)
        assert.ok(memory.commitLimitMB > memory.commitFreeMB)
    } finally {
        jobs.close()
    }
    await checkConcurrentHeavy()
})

test('真助手（只在 Windows 上）：可用物理内存很低、提交余量足够时仍准入', { skip: process.platform !== 'win32', timeout: 60_000 }, checkLowPhysicalAdmission)
