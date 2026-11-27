// @runs-on: both
/** development_fake：准入替身只用于派活工具协议与生命周期；真实作业另测。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { createTestRunner } from '../test-run.js'
import { worktreeWriters } from '@loveandbeepbrother/dsh-galatea/executor'

const tick = () => new Promise(resolve => setImmediate(resolve))
const args = { package: 'galatea/sample' }
const signalDone = signal => signal.aborted ? Promise.resolve() : new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
const sampleWait = { text: '需要 512 MB；物理内存差 32 MB；在等 sample-build', needMB: 512, commitShortMB: 0, physicalShortMB: 32,
    occupants: [{ name: 'sample-build', declaredMB: 512, commitMB: 128 }], stop: null }
async function fixture(t, { end, admit, env, output, stdout, status, signal = null, stderr = [], hold, writers, waitMs } = {}) {
    const cwd = await mkdtemp(join(tmpdir(), 'test-run-fixture-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const root = join(cwd, 'versions/v0.3/dsh')
    await mkdir(join(root, 'galatea/sample/test'), { recursive: true })
    await mkdir(join(root, 'test-support'), { recursive: true })
    await writeFile(join(root, 'test-support/run-tests.mjs'), '')
    await writeFile(join(root, 'galatea/sample/test/one.test.mjs'), '')
    const controller = new AbortController(), started = [], ended = [], reports = [], closed = []
    const task = { cwd, jobId: 'development_fake-task', signal: controller.signal }
    const who = { viaSubagent: { sessionId: 'development_fake-child' } }
    const heavy = {
        async run(spec) {
            const refusal = await admit?.(spec)
            if (refusal) return refusal
            if (spec.signal.aborted) return { kind: 'aborted' }
            spec.beforeGo()
            const child = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }
            child.stdin.on('data', chunk => assert.equal(String(chunk), 'go\n'))
            started.push({ spec, child })
            spec.onStart(child)
            child.stderr.end(stderr.join('\n'))
            let held = await hold?.(spec)
            child.stdout.end(stdout ?? `@@DSH_TEST_RESULT@@${JSON.stringify(output ?? { version: 1, kind: 'passed', summary: ['ok sample'], failures: '', truncated: false })}\n`)
            ended.push(child)
            const ok = await end?.(child)
            await tick()
            if (ok === false) return { kind: 'not-started', cleanupFailed: true }
            return { kind: held ? 'aborted' : 'finished', reason: held, code: status ?? ({ failed: 1, 'not-run': 2, 'not-started': 1 }[output?.kind] ?? 0), signal }
        },
        close() { closed.push(true) },
    }
    const runner = createTestRunner({ config: { nodePath: process.execPath, sourcePath: cwd, pythonPath: process.execPath }, taskFor: id => id === 'development_fake-child' ? task : undefined,
        report: (...args) => reports.push(args), writers, heavy, env: env ?? { PATH: 'development_fake-bin', SystemRoot: cwd, SECRET_SAMPLE: 'not-for-child', NODE_OPTIONS: '--inspect' }, waitMs })
    t.after(() => runner.close())
    return { runner, cwd, root, task, who, started, ended, controller, reports, heavy, closed }
}

test('文件没对上回没跑到，不起进程；输入不接受路径或命令', async t => {
    const f = await fixture(t)
    assert.equal((await f.runner.run({ ...args, files: ['absent.test.mjs'] }, f.who)).kind, 'not-run')
    for (const input of [{ package: '../sample' }, { ...args, files: ['../one.test.mjs'] }, { ...args, command: 'other' }]) {
        assert.equal((await f.runner.run(input, f.who)).kind, 'not-started')
    }
    for (const name of ['--live', 'galatea/--live']) {
        await mkdir(join(f.root, name, 'test'), { recursive: true })
        await writeFile(join(f.root, name, 'test/one.test.mjs'), '')
        assert.match((await f.runner.run({ package: name }, f.who)).failures, /包名不是有效的相对包目录/)
    }
    assert.equal(f.started.length, 0)
})

test('固定入口、argv 原样过滤、环境逐项白名单；整组收尾后返回', async t => {
    const f = await fixture(t)
    const pattern = '--other ; "value" & ^sample$'
    assert.equal((await f.runner.run({ ...args, files: ['one.test.mjs'], pattern }, f.who)).kind, 'passed')
    const { spec, child } = f.started[0]
    assert.equal(spec.command, process.execPath)
    assert.deepEqual(spec.args, [join(f.root, 'test-support/run-tests.mjs'), 'galatea/sample', '--job-gate', '--file', 'one.test.mjs', '--test-name-pattern', pattern])
    assert.equal(spec.cwd, f.cwd)
    assert.equal(spec.name, 'test:galatea/sample')
    assert.equal(spec.subject, f.task.jobId)
    assert.equal(dirname(spec.env.TEMP), join(f.cwd, '.tmp-delegate-tests'))
    assert.deepEqual(spec.env, { PATH: 'development_fake-bin', SystemRoot: f.cwd, DSH_SOURCE: f.cwd, DSH_PYTHON: process.execPath, DSH_TEST_CONCURRENCY: '1', TEMP: spec.env.TEMP, TMP: spec.env.TEMP })
    assert.deepEqual(f.ended, [child])
})

test('真实路径：包、test 目录、测试文件联接到树外都拒绝', async t => {
    const f = await fixture(t), outside = await mkdtemp(join(tmpdir(), 'outside-fixture-'))
    t.after(() => rm(outside, { recursive: true, force: true }))
    await mkdir(join(outside, 'test'))
    await symlink(outside, join(f.root, 'galatea/linked'), 'junction')
    assert.match((await f.runner.run({ package: 'galatea/linked' }, f.who)).failures, /超出工作树/)
    await mkdir(join(f.root, 'galatea/directory'))
    await symlink(outside, join(f.root, 'galatea/directory/test'), 'junction')
    assert.match((await f.runner.run({ package: 'galatea/directory' }, f.who)).failures, /超出工作树/)
    await symlink(outside, join(f.root, 'galatea/sample/test/linked.test.mjs'), 'junction')
    assert.match((await f.runner.run(args, f.who)).failures, /超出工作树/)
    assert.equal(f.started.length, 0)
})

test('派活测试只共享自己的派活占位；直到整组确认退出前拒绝重新传播', { timeout: 5000 }, async t => {
    const writers = worktreeWriters({})
    const ending = Promise.withResolvers(), ended = Promise.withResolvers()
    const f = await fixture(t, { writers, end: () => { ending.resolve(); return ended.promise } })
    const foreign = writers.begin(f.cwd, 'development_fake_foreign', { exclusive: true })
    try {
        const refused = await f.runner.run(args, f.who)
        assert.equal(refused.kind, 'not-started')
        assert.match(refused.failures, /development_fake_foreign/)
        assert.equal(f.started.length, 0)
        assert.equal(existsSync(join(f.cwd, '.tmp-delegate-tests')), false)
    } finally { foreign() }
    const own = writers.begin(f.cwd, 'development_fake_own', { exclusive: true, owner: f.task.jobId })
    const running = f.runner.run(args, f.who)
    try {
        await ending.promise
        own()
        assert.match(writers.conflict(f.cwd, { exclusive: true }), /派活测试 development_fake-task/)
    } finally { own(); ended.resolve(true) }
    assert.equal((await running).kind, 'passed')
    assert.equal(writers.conflict(f.cwd, { exclusive: true }), null)
})

test('不同派活树复用 Host 目录下的助手，同棵树每组有独立临时目录', async t => {
    const f = await fixture(t), g = await fixture(t)
    const config = { nodePath: process.execPath, sourcePath: f.cwd, pythonPath: process.execPath }
    let task = f.task
    const directories = []
    const runner = createTestRunner({ config, taskFor: () => task, report() {}, createHeavy(options) {
        directories.push(options)
        return f.heavy
    } })
    t.after(() => runner.close())
    for (const sample of [f, g, g]) {
        task = sample.task
        assert.equal((await runner.run(args, sample.who)).kind, 'passed')
        assert.equal(f.started.at(-1).spec.cwd, sample.cwd)
        assert.equal(dirname(f.started.at(-1).spec.env.TEMP), join(sample.cwd, '.tmp-delegate-tests'))
    }
    assert.equal(new Set(f.started.map(row => row.spec.env.TEMP)).size, 3)
    assert.deepEqual(directories, [{ home: dshHomePath(), helperDirectory: dshHomePath('galatea-delegate', 'bin') }])
    for (const { cwd } of [f, g]) {
        const rel = relative(cwd, directories[0].helperDirectory)
        assert.ok(rel.startsWith('..') || isAbsolute(rel), '助手目录在两棵工作树外')
    }
})

test('准入允许的两组可同跑；关闭先取消排队，再等运行组收尾', { timeout: 5000 }, async t => {
    const release = Promise.withResolvers(), waiting = Promise.withResolvers()
    let requests = 0
    const f = await fixture(t, { end: () => release.promise, admit: async spec => {
        if (++requests < 3) return
        spec.onWaiting(sampleWait); waiting.resolve()
        await signalDone(spec.signal)
        return { kind: 'aborted' }
    } })
    const first = f.runner.run(args, f.who), second = f.runner.run(args, f.who)
    while (f.ended.length < 2) await tick()
    const third = f.runner.run(args, f.who)
    await waiting.promise
    const close = f.runner.close()
    try {
        assert.equal((await third).reason, '取消')
        assert.equal(f.started.length, 2)
        assert.equal(f.closed.length, 0, '两组收尾以前助手还在')
    } finally { release.resolve(true) }
    assert.deepEqual((await Promise.all([first, second])).map(out => out.kind), ['passed', 'passed'])
    await close
    assert.equal(f.closed.length, 1)
})

for (const reason of ['取消', '超时', '护栏']) test(`中止整组：${reason}`, async t => {
    const f = await fixture(t, { hold: async spec => { if (reason === '护栏') return reason; await signalDone(spec.signal) } })
    const running = f.runner.run(args, f.who)
    while (!f.started.length) await tick()
    if (reason !== '护栏') f.controller.abort(reason === '超时' ? new DOMException('development_fake', 'TimeoutError') : undefined)
    const out = await running
    assert.equal(out.kind, 'aborted'); assert.equal(out.reason, reason)
    assert.equal(f.ended.length, 1)
})

test('排队取消不启动；超时交回缺口与占用，最后放行前重新查任务', { timeout: 5000 }, async t => {
    const arrived = Promise.withResolvers()
    const f = await fixture(t, { admit: async spec => { spec.onWaiting(sampleWait); arrived.resolve(); await signalDone(spec.signal) } })
    const queued = f.runner.run(args, f.who)
    await arrived.promise
    f.controller.abort()
    assert.equal((await queued).reason, '取消')
    assert.equal(f.started.length, 0)
    const h = await fixture(t, { waitMs: 15, admit: spec => {
        assert.equal(spec.waitMs, 15)
        assert.ok(spec.waitUntil <= Date.now() + 5000)
        spec.onWaiting(sampleWait)
        return { kind: 'not-started', failure: `排队超时：${sampleWait.text}` }
    } })
    h.task.deadlineAt = Date.now() + 5000
    const progress = []
    const timeout = await h.runner.run(args, h.who, undefined, event => progress.push(event))
    assert.equal(timeout.kind, 'not-started')
    assert.match(timeout.failures, /排队超时.*在等 sample-build/)
    assert.deepEqual(timeout.waiting, progress)
    assert.equal(h.reports[0][0], 'delegate-test/waiting')
    assert.equal(h.reports[0][1].sessionId, h.who.viaSubagent.sessionId)
    assert.equal(h.started.length, 0)

    const preparing = Promise.withResolvers(), prepared = Promise.withResolvers()
    const g = await fixture(t, { admit: () => { preparing.resolve(); return prepared.promise } })
    let task = g.task
    const runner = createTestRunner({ config: { nodePath: process.execPath, sourcePath: g.cwd, pythonPath: process.execPath }, taskFor: () => task,
        report() {}, heavy: g.heavy })
    const stale = runner.run(args, g.who)
    await preparing.promise
    task = undefined
    prepared.resolve()
    assert.match((await stale).failures, /派活任务已结束/)
    assert.equal(g.started.length, 0)
    await runner.close()
})

test('失败原文截断标记；无结构化结果不猜成功；零匹配保留结果种类', async t => {
    const f = await fixture(t, { output: { version: 1, kind: 'failed', summary: ['FAIL sample'], failures: Array.from({ length: 250 }, (_, i) => `failure ${i}`).join('\n'), truncated: false } })
    const out = await f.runner.run(args, f.who)
    assert.equal(out.kind, 'failed'); assert.equal(out.truncated, true)
    assert.equal(out.failures.split('\n').length, 200)
    const g = await fixture(t, { output: { kind: 'passed' }, stderr: Array(250).fill('development_fake_stderr') })
    const failedStart = await g.runner.run(args, g.who)
    assert.equal(failedStart.kind, 'not-started')
    assert.equal(failedStart.truncated, true)
    assert.equal(failedStart.failures.split('\n').length, 200)
    const h = await fixture(t, { output: { version: 1, kind: 'not-run', summary: ['FAIL sample'], failures: '', truncated: false } })
    assert.equal((await h.runner.run({ ...args, pattern: '^absent$' }, h.who)).kind, 'not-run')

    const marker = '@@DSH_TEST_RESULT@@' + JSON.stringify({ version: 1, kind: 'passed', summary: ['ok sample'], failures: '' })
    for (const options of [{ stdout: marker + '\nentry crashed\n', status: 1 }, { stdout: marker + '\n', status: 1 }, { stdout: marker + '\n', status: 0, signal: 'SIGTERM' }]) {
        const f = await fixture(t, options)
        assert.equal((await f.runner.run(args, f.who)).kind, 'not-started')
    }
    const trailing = await fixture(t, { stdout: marker + '\n\n  \n' })
    assert.equal((await trailing.runner.run(args, trailing.who)).kind, 'passed')
})

test('无法确认测试整组退出时阻断队列，取消也必须限时返回', { timeout: 3000 }, async t => {
    const f = await fixture(t, { end: async () => false })
    const g = await fixture(t)
    assert.equal((await f.runner.run(args, f.who)).kind, 'not-started')
    const later = await g.runner.run(args, g.who)
    assert.equal(later.kind, 'not-started')
    assert.match(later.failures, /重启 Host/)
    assert.equal(g.started.length, 0)
    assert.equal(f.reports[0][0], 'delegate-test/cleanup-failed')

    const { createTestRunner: isolatedRunner } = await import('../test-run.js?development_fake_stuck')
    const stuck = await fixture(t, { hold: spec => signalDone(spec.signal), end: async () => false })
    const runner = isolatedRunner({ config: { nodePath: process.execPath, sourcePath: stuck.cwd, pythonPath: process.execPath },
        taskFor: () => stuck.task, report() {}, heavy: stuck.heavy })
    t.after(() => runner.close())
    const running = runner.run(args, stuck.who)
    while (!stuck.started.length) await tick()
    stuck.controller.abort()
    const out = await running
    assert.equal(out.kind, 'aborted')
    assert.match(out.failures, /未确认退出/)
    stuck.task.signal = new AbortController().signal
    assert.match((await runner.run(args, stuck.who)).failures, /重启 Host/)
    assert.equal(stuck.started.length, 1)
})
