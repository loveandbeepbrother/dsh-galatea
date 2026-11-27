// @runs-on: local
/** Windows 真进程测试：只造临时文件及子进程；不调提供方。必须在沙箱外运行。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHeavyWork } from '../../framework/executor/heavy-work.js'
import { fakeMemoryHelper, sampleMemory } from '../../framework/test/support/heavy-fixture.mjs'
import { createTestRunner } from '../test-run.js'

async function fixture(t) {
    const cwd = await mkdtemp(join(tmpdir(), 'real-test-fixture-'))
    t.after(() => rm(cwd, { recursive: true, force: true }))
    const root = join(cwd, 'versions/v0.3/dsh')
    await mkdir(join(root, 'test-support'), { recursive: true })
    await mkdir(join(root, 'galatea/sample/test'), { recursive: true })
    await writeFile(join(root, 'galatea/sample/test/one.test.mjs'), '')
    sampleMemory(cwd)
    const admission = createHeavyWork({ home: cwd, startHelper: fakeMemoryHelper(cwd), pollMs: 25 })
    const heavy = { ...admission, run: spec => admission.run({ ...spec, mb: 128 }) }
    return { cwd, root, heavy }
}

test('真实作业：取消时直接子进程已退出，后代仍被结束且工具返回前已退出', { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
    const { cwd, root, heavy } = await fixture(t)
    // 非 detached 的后代会进直接父 Node 的 libuv 全局作业，父退出就被杀。
    // detached 只避开该自动作业；仍继承框架的受管作业，没有 BREAKAWAY 标志。
    await writeFile(join(root, 'test-support/run-tests.mjs'), `
        import { spawn } from 'node:child_process';
        process.stdin.once('data', () => {
            const child = spawn(process.execPath, ['-e', 'console.log(process.pid);setInterval(()=>{},1000)'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
            child.stdout.once('data', data => process.stdout.write(data, () => process.exit(0)));
            child.unref();
        });
    `)
    const controller = new AbortController()
    const task = { cwd, jobId: 'development_fake-orphan', signal: controller.signal }
    let pid, verifiedExit
    t.after(() => { try { if (pid) process.kill(pid) } catch {} })
    const runner = createTestRunner({ config: { nodePath: process.execPath, sourcePath: cwd, pythonPath: process.execPath }, taskFor: () => task, report() {},
        heavy: {
            ...heavy,
            run: spec => heavy.run({ ...spec, onStart(child) {
                let stdout = ''
                child.stdout.on('data', data => { stdout += data; pid = Number(stdout.trim()) })
                verifiedExit = new Promise((resolve, reject) => child.once('exit', code => {
                    try {
                        assert.equal(code, 0)
                        assert.ok(Number.isInteger(pid) && pid > 0)
                        assert.doesNotThrow(() => process.kill(pid, 0), '启动器退了，后代仍活着，才测试取消')
                        resolve()
                    } catch (error) { reject(error) }
                    finally { controller.abort() }
                }))
                verifiedExit.catch(() => {})
                spec.onStart(child)
            } }),
        },
    })
    t.after(() => runner.close())
    const out = await runner.run({ package: 'galatea/sample' }, { viaSubagent: { sessionId: 'development_fake-child' } })
    assert.ok(verifiedExit, JSON.stringify(out))
    await verifiedExit
    assert.equal(out.kind, 'aborted', JSON.stringify(out))
    assert.equal(out.reason, '取消')
    assert.throws(() => process.kill(pid, 0), '工具交回时后代不在了')
})

test('真实工具进程只收到环境白名单，固定入口读取后原样交回环境', { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
    const { cwd, root, heavy } = await fixture(t)
    await writeFile(join(root, 'test-support/run-tests.mjs'), `process.stdin.once('data',()=>{process.exitCode=1;console.log('@@DSH_TEST_RESULT@@'+JSON.stringify({version:1,kind:'failed',summary:['development_fake'],failures:JSON.stringify(process.env),truncated:false}))})`)
    const task = { cwd, jobId: 'development_fake-env', signal: new AbortController().signal }
    const environment = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SECRET_SAMPLE: 'excluded', NODE_OPTIONS: '--inspect' }
    let sampleTemp
    const runner = createTestRunner({ config: { nodePath: process.execPath, sourcePath: cwd, pythonPath: process.execPath }, taskFor: id => id === 'development_fake-child' ? task : undefined, report() {}, env: environment,
        heavy: { ...heavy, run: spec => { sampleTemp = spec.env.TEMP; return heavy.run(spec) } } })
    t.after(() => runner.close())
    const out = await runner.run({ package: 'galatea/sample' }, { viaSubagent: { sessionId: 'development_fake-child' } })
    assert.equal(out.kind, 'failed', JSON.stringify(out))
    const actual = JSON.parse(out.failures)
    assert.equal(dirname(sampleTemp), join(cwd, '.tmp-delegate-tests'))
    const whitelist = { PATH: environment.PATH, SystemRoot: environment.SystemRoot, DSH_SOURCE: cwd, DSH_PYTHON: process.execPath, DSH_TEST_CONCURRENCY: '1', TEMP: sampleTemp, TMP: sampleTemp }
    // libuv src/win/process.c required_vars：缺项时从启动该进程的父环境补齐，不是工具扩充白名单。
    const required = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR']
    // 发版审计在启动边界追加自己的元数据；调用方的 NODE_OPTIONS 仍不得透传。
    const audit = process.env.DSH_TEST_AUDIT_DIR ? ['NODE_OPTIONS', 'DSH_TEST_AUDIT_DIR', 'DSH_TEST_AUDIT_ROOT',
        'DSH_TEST_AUDIT_SOURCE', 'DSH_TEST_AUDIT_ENTRY', 'DSH_TEST_AUDIT_ID'] : []
    assert.deepEqual(Object.keys(actual).sort(), [...Object.keys(whitelist), ...required, ...audit].sort())
    if (audit.length) {
        assert.match(actual.NODE_OPTIONS, /^--import=file:\/\/\/\S+\/audit-preload\.mjs$/)
        for (const key of ['DSH_TEST_AUDIT_DIR', 'DSH_TEST_AUDIT_ROOT', 'DSH_TEST_AUDIT_SOURCE']) assert.equal(actual[key], process.env[key], key)
        assert.equal(actual.DSH_TEST_AUDIT_ENTRY, fileURLToPath(import.meta.url))
        assert.match(actual.DSH_TEST_AUDIT_ID, /^[a-f\d-]{36}$/)
    }
    for (const [key, value] of Object.entries(whitelist)) assert.equal(actual[key], value, key)
    for (const key of required) assert.equal(actual[key], process.env[Object.keys(process.env).find(name => name.toUpperCase() === key)], key)
})
