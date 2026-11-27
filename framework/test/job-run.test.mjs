// @runs-on: both
/**
 * 原生会话跑命令的内存上限（job-run.js）：编译与复用、参数原样转交、没上限直通、有上限到线停掉、
 * `.target` 丢了报 9009；以及核心这一侧的到线提醒（toolAfter）和 shellEnv 贡献者（按会话、子代理按父会话）。
 *
 * 编译和跑 exe 的用例只在 Windows 上、`csc.exe` 在的时候跑；target 用当前 node（`process.execPath`）代替 pwsh，
 * 不起 pwsh。分配内存的用例自己封顶（最多 1 GB），不会失控。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureJobRun, jobRunStatus } from '../executor/job-run.js'
import { createNativeMemoryGuard } from '../core/index.js'

const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
const skipBuild = process.platform !== 'win32' ? '需 Windows' : !existsSync(CSC) && '本机缺少 csc.exe'

/** 一个临时目录，收尾时删掉。 */
async function buildDir(t) {
    const dir = await mkdtemp(join(tmpdir(), 'development_fake-job-run-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    return dir
}

test('M8 真实编译：source hash 失效重编、显式 csc、编译失败合同', { skip: skipBuild, timeout: 60_000 }, async t => {
    const dir = await buildDir(t)
    assert.equal((await ensureJobRun({ dir, target: process.execPath, csc: CSC })).built, true)
    const targetFile = join(dir, 'galatea-job-run.target')
    const targetText = await readFile(targetFile, 'utf8')
    await writeFile(targetFile, `${process.execPath}\ndevelopment_fake_stale_hash\n`)
    assert.equal(jobRunStatus({ dir }).ready, false)
    assert.equal((await ensureJobRun({ dir, target: process.execPath, csc: CSC })).built, true)
    assert.equal(await readFile(targetFile, 'utf8'), targetText)
    // 真失败：换一组 defines 强制重编，显式 csc 指向 Git，它不认编译参数并失败退出。
    await assert.rejects(ensureJobRun({ dir, target: process.execPath, csc: 'git', defines: ['DEVELOPMENT_FAKE_FAIL'] }), /编译 galatea-job-run\.exe 失败：/)
    assert.equal(await readFile(targetFile, 'utf8'), targetText, '编译失败不覆盖 target/hash')
})

/** 编译一个 target 指向当前 node 的包装程序。 */
async function buildExe(t) {
    const dir = await buildDir(t)
    const { exe } = await ensureJobRun({ dir, target: process.execPath })
    return { exe, dir }
}

/** 跑包装程序，收标准输出、标准错误和退出码。 */
function run(exe, args, env = {}) {
    return spawnSync(exe, args, { encoding: 'utf8', env: { ...process.env, ...env } })
}

test('没设上限：参数原样转交（引号和空格都在），退出码原样', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const { exe } = await buildExe(t)
    const script = "process.stdout.write('ok:' + process.argv.slice(1).join('|')); process.exit(7)"
    const r = run(exe, ['-e', script, 'a b', 'c'])
    assert.equal(r.status, 7)
    assert.equal(r.stdout, 'ok:a b|c')
})

/** 从标准错误中取出某个口令对应的事件行并解析 JSON。 */
function eventRows(stderr, token = 'tok-1') {
    const prefix = `[galatea-job-run#${token}] `
    return stderr.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)))
}

/** 触发 128 MB 上限的 node 脚本。 */
const overLimitScript = "const a=[]; const t=setInterval(()=>{ if(a.length>=32){ clearInterval(t); process.exit(0) } a.push(Buffer.alloc(32*1024*1024,1)) },50)"

/** 流式收集输出并记录首次事件行和 exit 事件时间；超时后杀进程。 */
function runStreaming(exe, args, env = {}, timeoutMs = 60_000) {
    return new Promise((resolve) => {
        const child = spawn(exe, args, { env: { ...process.env, ...env }, windowsHide: true })
        let stdout = ''
        let stderr = ''
        let eventAt = null
        let exitAt = null
        let timedOut = false
        let error = null
        const timer = setTimeout(() => {
            timedOut = true
            child.kill()
        }, timeoutMs)
        child.stdout.on('data', chunk => { stdout += chunk.toString() })
        child.stderr.on('data', chunk => {
            const text = chunk.toString()
            stderr += text
            if (eventAt === null && stderr.split('\n').some(line => line.replace(/\r$/, '').startsWith('[galatea-job-run#tok-1] '))) eventAt = Date.now()
        })
        child.on('error', value => { error = value })
        child.on('exit', () => { exitAt = Date.now() })
        child.on('close', (status, signal) => {
            clearTimeout(timer)
            resolve({ stdout, stderr, status, signal, eventAt, exitAt, timedOut, error })
        })
    })
}

test('设上限 128、只用 64 MB：退出码原样，带口令也不写事件', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const { exe } = await buildExe(t)
    const script = "const a=Buffer.alloc(64*1024*1024,1); setImmediate(()=>process.exit(0))"
    const r = run(exe, ['-e', script], { DSH_MEMORY_LIMIT_MB: '128', DSH_JOB_RUN_TOKEN: 'tok-1' })
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    assert.deepEqual(eventRows(r.stderr), [])
})

test('0454：真实包装程序终止超限进程，写结构化事件并退出 1', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const { exe } = await buildExe(t)
    const r = run(exe, ['-e', overLimitScript], { DSH_MEMORY_LIMIT_MB: '128', DSH_JOB_RUN_TOKEN: 'tok-1' })
    assert.equal(r.status, 1, `stdout: ${r.stdout}\nstderr: ${r.stderr}`)
    assert.match(r.stderr, /\[galatea-job-run\] 内存超过 128 MB/)
    const [event] = eventRows(r.stderr)
    assert.ok(event, `缺事件行: ${r.stderr}`)
    assert.equal(event.kind, 'limit-hit')
    assert.equal(event.limitMB, 128)
    assert.equal(event.terminated, true)
    assert.equal(typeof event.pid, 'number')
    assert.ok(event.runId)
    assert.match(event.command, /-e/)
    assert.equal(typeof event.startedAt, 'number')
})

test('2. 超限未传口令时只写给人看的行', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const { exe } = await buildExe(t)
    const r = run(exe, ['-e', overLimitScript], { DSH_MEMORY_LIMIT_MB: '128' })
    assert.equal(r.status, 1, `stderr: ${r.stderr}`)
    assert.match(r.stderr, /\[galatea-job-run\] 内存超过 128 MB/)
    assert.doesNotMatch(r.stderr, /\[galatea-job-run#/)
})

test('4. .target 缺失写 spawn-failed，连续启动 runId 不同', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const { exe, dir } = await buildExe(t)
    await rm(join(dir, 'galatea-job-run.target'), { force: true })
    const events = []
    for (let i = 0; i < 2; i++) {
        const r = run(exe, ['-e', 'process.exit(0)'], { DSH_MEMORY_LIMIT_MB: '128', DSH_JOB_RUN_TOKEN: 'tok-1' })
        assert.equal(r.status, 9009)
        assert.match(r.stderr, /galatea-job-run\.target/)
        const [event] = eventRows(r.stderr)
        assert.equal(event.kind, 'spawn-failed')
        assert.equal(event.limitMB, null)
        assert.equal(event.pid, null)
        events.push(event)
    }
    assert.notEqual(events[0].runId, events[1].runId)
})

test('5. 超限提示采用环境变量，未传提示不含云上', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const { exe } = await buildExe(t)
    const hinted = run(exe, ['-e', overLimitScript], { DSH_MEMORY_LIMIT_MB: '128', DSH_JOB_RUN_HINT: '去云上跑' })
    assert.equal(hinted.status, 1, `stderr: ${hinted.stderr}`)
    const humanHinted = hinted.stderr.split('\n').map(line => line.replace(/\r$/, '')).find(line => line.startsWith('[galatea-job-run]'))
    assert.ok(humanHinted?.endsWith('去云上跑'), hinted.stderr)
    const plain = run(exe, ['-e', overLimitScript], { DSH_MEMORY_LIMIT_MB: '128' })
    assert.equal(plain.status, 1, `stderr: ${plain.stderr}`)
    const humanPlain = plain.stderr.split('\n').map(line => line.replace(/\r$/, '')).find(line => line.startsWith('[galatea-job-run]'))
    assert.ok(humanPlain)
    assert.doesNotMatch(humanPlain, /云上/)
})

test('6. 终止失败事件在线到达，早于目标进程退出至少 2 秒', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const dir = await buildDir(t)
    const { exe } = await ensureJobRun({ dir, target: process.execPath, defines: ['GALATEA_JOB_RUN_TEST'] })
    const script = "try { const a=[]; while(true) a.push(Buffer.alloc(32*1024*1024,1)) } catch {} setTimeout(()=>process.exit(0),3000)"
    const r = await runStreaming(exe, ['-e', script], { DSH_MEMORY_LIMIT_MB: '128', DSH_JOB_RUN_TOKEN: 'tok-1', DSH_JOB_RUN_TEST_TERMINATE: 'fail' })
    assert.equal(r.error, null, String(r.error))
    assert.equal(r.timedOut, false, `stderr: ${r.stderr}`)
    const [event] = eventRows(r.stderr)
    assert.equal(event.kind, 'limit-hit')
    assert.equal(event.terminated, false)
    assert.equal(event.errorCode, 5)
    assert.ok(r.eventAt !== null && r.exitAt !== null)
    assert.ok(r.exitAt - r.eventAt >= 2000, `事件与退出相差 ${r.exitAt - r.eventAt}ms`)
})

test('7. 监测线程挂起时报告不完整和未知终止状态，并在 10 秒内退出', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const dir = await buildDir(t)
    const { exe } = await ensureJobRun({ dir, target: process.execPath, defines: ['GALATEA_JOB_RUN_TEST'] })
    const script = "try { const a=[]; while(true) a.push(Buffer.alloc(32*1024*1024,1)) } catch {} setTimeout(()=>process.exit(0),30000)"
    let targetPid = null
    t.after(() => {
        if (targetPid !== null) {
            try { process.kill(targetPid) } catch {}
        }
    })
    const started = Date.now()
    const r = await runStreaming(exe, ['-e', script], { DSH_MEMORY_LIMIT_MB: '128', DSH_JOB_RUN_TOKEN: 'tok-1', DSH_JOB_RUN_TEST_TERMINATE: 'hang' }, 10_000)
    assert.equal(r.error, null, String(r.error))
    assert.equal(r.timedOut, false, `超过 10 秒: ${r.stderr}`)
    assert.ok(Date.now() - started < 10_000)
    const events = eventRows(r.stderr)
    const hits = events.filter(event => event.kind === 'limit-hit')
    const incomplete = events.filter(event => event.kind === 'monitor-incomplete')
    assert.equal(hits.length, 1, r.stderr)
    assert.equal(hits[0].terminated, null)
    assert.equal(typeof hits[0].pid, 'number')
    targetPid = hits[0].pid
    assert.equal(incomplete.length, 1, r.stderr)
    assert.equal(r.status, 1, r.stderr)
})

test('9. 测试 defines 编译在 jobRunStatus 中不是正式 ready', { skip: skipBuild, timeout: 60_000 }, async (t) => {
    const dir = await buildDir(t)
    await ensureJobRun({ dir, target: process.execPath, defines: ['GALATEA_JOB_RUN_TEST'] })
    assert.equal(jobRunStatus({ dir }).ready, false)
})

test('shellEnv 贡献者：上限按父会话，口令按执行会话，提示可选', () => {
    const limits = { 's-parent': 4096 }
    const tokens = { 's-parent': 'tok-parent', 's-sub': 'tok-sub' }
    const missing = []
    const noted = []
    const sessionPolicy = { of: id => ({ memoryLimitMB: limits[id] }) }
    const guard = createNativeMemoryGuard({
        sessionPolicy,
        principalOf: id => (id === 's-sub' ? 's-parent' : id),
        tokenOf: id => tokens[id] ?? null,
        hint: '',
        onMissingToken: id => missing.push(id),
        noteEnv: (...args) => noted.push(args),
    })
    const exec = (id, token) => ({ agent: { session: { header: { id } } }, ...(token === undefined ? {} : { token }) })
    const parentToken = Symbol('parent execution')
    assert.deepEqual(guard.resolveEnv(exec('s-parent', parentToken)), {
        DSH_MEMORY_LIMIT_MB: '4096',
        DSH_JOB_RUN_TOKEN: 'tok-parent',
    })
    assert.deepEqual(noted, [[parentToken, { token: 'tok-parent', limitMB: 4096 }]])
    assert.deepEqual(guard.resolveEnv(exec('s-sub')), {
        DSH_MEMORY_LIMIT_MB: '4096',
        DSH_JOB_RUN_TOKEN: 'tok-sub',
    }, '子代理上限取父会话，口令取子代理自己')
    const missingToken = Symbol('missing session execution')
    assert.deepEqual(guard.resolveEnv(exec('s-none', missingToken)), {})
    assert.deepEqual(noted[1], [missingToken, { token: null, limitMB: null }])
    assert.deepEqual(missing, ['s-none'])
    guard.resolveEnv(exec('s-parent'))
    assert.equal(noted.length, 2, '没有 execution.token 时不记录环境')
    const hinted = createNativeMemoryGuard({
        sessionPolicy,
        principalOf: id => id,
        tokenOf: id => tokens[id] ?? null,
        hint: '改用云端',
        onMissingToken: id => missing.push(id),
    })
    assert.deepEqual(hinted.resolveEnv(exec('s-parent')), {
        DSH_MEMORY_LIMIT_MB: '4096',
        DSH_JOB_RUN_TOKEN: 'tok-parent',
        DSH_JOB_RUN_HINT: '改用云端',
    })
    assert.deepEqual(hinted.resolveEnv({ agent: undefined }), {})
})
