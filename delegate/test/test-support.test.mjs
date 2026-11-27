/** development_fake：公开布局、环境隔离与真实 Node 文件结果。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { entryProblems } from '../../test-support/entry-check.mjs'

const support = fileURLToPath(new URL('../../test-support/', import.meta.url))
function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'public-layout-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    cpSync(support, join(root, 'test-support'), { recursive: true })
    mkdirSync(join(root, 'sample/test'), { recursive: true })
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const run = (script, { preload = true } = {}) => spawnSync(process.execPath, [
        ...(preload ? ['--import', pathToFileURL(join(root, 'test-support/register.mjs')).href] : []),
        '--input-type=module', '--experimental-import-meta-resolve', '-e', script,
    ], { encoding: 'utf8', env })
    return { root, run, env }
}
test('公开克隆任意目录名：按包清单和 exports 解析框架 executor，未导出路径仍拒绝', t => {
    const f = fixture(t)
    mkdirSync(join(f.root, 'framework'))
    writeFileSync(join(f.root, 'framework/package.json'), JSON.stringify({ name: '@loveandbeepbrother/dsh-galatea', type: 'module', exports: { './executor': './executor.js' } }))
    writeFileSync(join(f.root, 'framework/executor.js'), 'export const sample = 42')
    // 只给解析器一个虚拟的父 URL，不在导出树外写入或加载文件，也不会向上经过导出根的 hoisted 安装。
    const parent = pathToFileURL(join(parse(f.root).root, 'development_fake_isolated_caller.mjs')).href
    const resolveFrom = (name, from = parent) => `import.meta.resolve(${JSON.stringify(`@loveandbeepbrother/dsh-galatea/${name}`)}, ${JSON.stringify(from)})`
    const script = resolve => `console.log((await import(${resolve})).sample)`
    const plain = f.run(script(resolveFrom('executor')), { preload: false })
    assert.notEqual(plain.status, 0)
    assert.match(plain.stderr, /ERR_MODULE_NOT_FOUND/)
    const out = f.run(script(resolveFrom('executor')))
    assert.equal(out.status, 0, out.stderr)
    assert.equal(out.stdout.trim(), '42')
    const missing = f.run(script(resolveFrom('not-exported')))
    assert.notEqual(missing.status, 0)
    assert.match(missing.stderr, /ERR_PACKAGE_PATH_NOT_EXPORTED/)

    const packageDir = join(f.root, 'node_modules/@loveandbeepbrother/dsh-galatea')
    mkdirSync(packageDir, { recursive: true })
    cpSync(join(f.root, 'framework/package.json'), join(packageDir, 'package.json'))
    writeFileSync(join(packageDir, 'executor.js'), 'export const sample = 43')
    const local = script(resolveFrom('executor', pathToFileURL(join(f.root, 'sample/caller.mjs')).href))
    for (const preload of [false, true]) {
        const preferred = f.run(local, { preload })
        assert.equal(preferred.status, 0, preferred.stderr)
        assert.equal(preferred.stdout.trim(), '43')
    }
})
test('公开入口隔离用户 home、Git 与 DSH，并在测试子 Node 被强杀后回收', t => {
    const f = fixture(t), fake = join(f.root, 'fake-live'), report = join(f.root, 'isolation.json')
    mkdirSync(fake)
    const fakeConfig = join(fake, '.gitconfig')
    writeFileSync(fakeConfig, '[development]\n    sample = development_fake\n')
    const crash = join(f.root, 'sample/crash.mjs')
    writeFileSync(crash, `import { writeFileSync } from 'node:fs';
        writeFileSync(process.argv[2], process.env.DSH_HOME); setInterval(() => {}, 1000)`)
    writeFileSync(join(f.root, 'sample/test/isolation.test.mjs'), `
        import test from 'node:test'; import assert from 'node:assert/strict';
        import { spawn, execFileSync } from 'node:child_process'; import { once } from 'node:events';
        import { homedir } from 'node:os'; import { join } from 'node:path';
        import { existsSync, readFileSync, writeFileSync } from 'node:fs';
        import { setTimeout } from 'node:timers/promises';
        test('development_fake: isolated environment', async () => {
            const ready = ${JSON.stringify(join(f.root, 'child-ready'))};
            const child = spawn(process.execPath, ['--import', ${JSON.stringify(pathToFileURL(join(f.root, 'test-support/register.mjs')).href)},
                ${JSON.stringify(crash)}, ready], { stdio: 'inherit' });
            const exit = once(child, 'exit');
            try {
                for (let n = 0; n < 200 && !existsSync(ready); n++) await setTimeout(25);
                assert.ok(existsSync(ready));
                const childHome = readFileSync(ready, 'utf8');
                assert.ok(existsSync(childHome));
                assert.notEqual(childHome, process.env.DSH_HOME);
                const git = execFileSync('git', ['config', '--global', '--list'], { encoding: 'utf8' });
                const env = Object.fromEntries(['DSH_HOME', 'DSH_AGENTS_HOME', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL',
                    'DSH_SESSION_ID', 'DSH_SOURCE', 'DSH_TEST_CONCURRENCY', 'DSH_PYTHON'].map(name => [name, process.env[name]]));
                writeFileSync(${JSON.stringify(report)}, JSON.stringify({ env, home: homedir(), git, childHome }));
            } finally {
                assert.equal(child.kill('SIGKILL'), true);
                await exit;
            }
        });`)
    const out = spawnSync(process.execPath, [join(f.root, 'test-support/run-tests.mjs'), 'sample'], { encoding: 'utf8', env: {
        ...f.env, DSH_HOME: fake, DSH_AGENTS_HOME: fake, LOCALAPPDATA: fake, HOME: fake, USERPROFILE: fake, GIT_CONFIG_GLOBAL: fakeConfig,
        DSH_SESSION_ID: 'fake-session', DSH_TEST_CONCURRENCY: '2', DSH_PYTHON: 'fake-python',
    } })
    assert.equal(out.status, 0, out.stdout + out.stderr)
    const { env, home, git, childHome } = JSON.parse(readFileSync(report, 'utf8'))
    for (const name of ['DSH_HOME', 'DSH_AGENTS_HOME', 'LOCALAPPDATA', 'HOME', 'USERPROFILE']) {
        assert.notEqual(env[name], fake)
        assert.match(env[name], /dsh-test-env-/)
        assert.equal(existsSync(env[name]), false)
    }
    assert.equal(home, env.HOME)
    assert.equal(home, env.USERPROFILE)
    assert.equal(env.GIT_CONFIG_GLOBAL, join(home, '.gitconfig'))
    assert.equal(git, '')
    assert.equal(existsSync(childHome), false)
    assert.equal(env.DSH_SESSION_ID, undefined)
    assert.equal(env.DSH_SOURCE, process.env.DSH_SOURCE)
    assert.equal(env.DSH_TEST_CONCURRENCY, '2')
    assert.equal(env.DSH_PYTHON, 'fake-python')
})
test('真实 Node：缺失导入和顶层退出均归文件失败，断言失败不误报为零用例', t => {
    const f = fixture(t)
    const cases = {
        'missing.test.mjs': "import './absent.mjs'",
        'exit.test.mjs': "process.stderr.write('fake-early-exit\\n'); process.exit(1)",
        'assert.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; test('fake-assert',()=>assert.equal(1,2))",
        'pass.test.mjs': "import test from 'node:test'; test('fake-pass',()=>{})",
    }
    for (const [file, body] of Object.entries(cases)) writeFileSync(join(f.root, 'sample/test', file), body)
    const report = join(f.root, 'report.json')
    const out = spawnSync(process.execPath, [join(f.root, 'test-support/run-tests.mjs'), 'sample', '--report', report], { encoding: 'utf8', env: f.env })
    assert.equal(out.status, 1, out.stdout + out.stderr)
    assert.doesNotMatch(out.stdout, /@@DSH_TEST_(EVENTS|RESULT)@@/)
    const result = JSON.parse(readFileSync(report, 'utf8')).packages[0]
    const get = name => result.files.find(file => file.file.endsWith(name))
    for (const name of ['missing.test.mjs', 'exit.test.mjs']) {
        assert.equal(get(name).results, 0)
        assert.equal(get(name).diagnostic, '文件失败，未收到用例结果')
    }
    assert.match(get('exit.test.mjs').stderr, /fake-early-exit/)
    assert.match(get('missing.test.mjs').stderr, /absent/)
    assert.equal(get('assert.test.mjs').failed, 1)
    assert.equal(get('assert.test.mjs').diagnostic, '')
    assert.equal(get('pass.test.mjs').passed, 1)
})
test('公开布局固定前缀放行核心，私有同尾路径不获许可', t => {
    const f = fixture(t)
    for (const name of ['framework/core', 'other/framework/core']) mkdirSync(join(f.root, name), { recursive: true })
    writeFileSync(join(f.root, 'framework/core/deliver.js'), 'agent.followup(message)')
    writeFileSync(join(f.root, 'other/framework/core/deliver.js'), 'agent.followup(message)')
    const problems = entryProblems(f.root, 'galatea/')
    assert.equal(problems.length, 1)
    assert.match(problems[0], /^galatea\/other\/framework\/core\/deliver.js/)
})
