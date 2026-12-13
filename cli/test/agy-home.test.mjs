/**
 * CLI 执行方：会话自己的 agy 用户目录、钩子配置、钩子命令和起的进程带的环境。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { agyEnv, hookCommand, hooksConfig, latestAgyProgress, sessionHome, writeHome } from '../agy/home.js'
import * as Home from '../agy/home.js'

test('agy 进展取本对话的 transcript 和任务日志时间，收到 init 前扫描会话目录', async t => {
    const home = await mkdtemp(join(tmpdir(), 'development-fake-cli-progress-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const generated = (id, ...parts) => join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', ...parts)
    assert.equal(await latestAgyProgress(home), 0)
    for (const [id, parts, at] of [
        ['current', ['logs', 'transcript.jsonl'], 1_000],
        ['current', ['logs', 'transcript_full.jsonl'], 2_000],
        ['current', ['tasks', 'task.log'], 3_000],
        ['current', ['tasks', 'other.txt'], 5_000],
        ['another', ['logs', 'transcript.jsonl'], 4_000],
    ]) {
        await mkdir(generated(id, parts[0]), { recursive: true })
        const path = generated(id, ...parts)
        await writeFile(path, '')
        await utimes(path, at / 1000, at / 1000)
    }
    assert.equal(await latestAgyProgress(home, 'current'), 3_000)
    assert.equal(await latestAgyProgress(home), 4_000)
    assert.equal(await latestAgyProgress(home, 'missing'), 0)
    assert.equal(await latestAgyProgress(home, '../another'), 0)
})

test('P7：共享环境计划追踪请求来源，实际组装保留自定义变量且不放开隔离与运行时保护', () => {
    assert.equal(typeof Home.planAgyEnv, 'function', '需要共享的纯环境计划')
    const options = { home: 'R:/development_fake/home', gitConfig: 'R:/development_fake/gitconfig',
        baseUrl: 'development_fake_base', hookUrl: 'development_fake_hook', hookToken: 'tok-1', turn: 'development_fake_turn', platform: 'win32' }
    const base = { Path: 'development_fake_base_path', NO_PROXY: 'development_fake.local' }
    for (const requested of [{}, { DEVELOPMENT_FAKE_THREADS: '2' }, { PATH: 'development_fake_requested_path' }]) {
        const plan = Home.planAgyEnv(base, requested, options)
        assert.equal(plan.sessionEnv, true)
        const env = agyEnv(base, { ...options, requested })
        for (const [key, value] of Object.entries(requested)) assert.equal(env[key], value)
        assert.equal(Object.keys(env).filter(key => key.toUpperCase() === 'PATH').length, 1)
        assert.equal(env.HOME, options.home)
        assert.equal(env.GEMINI_API_KEY, 'dsh-placeholder')
    }
    for (const requested of [{ HOME: options.home }, { home: 'development_fake_other' },
        { GEMINI_API_KEY: 'dsh-placeholder' }, { google_api_key: 'key-1' },
        { DSH_CLI_HOOK_TOKEN: options.hookToken }, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        { GIT_CONFIG_GLOBAL: options.gitConfig }, { NO_PROXY: 'development_fake.local,localhost,127.0.0.1' },
        { DEVELOPMENT_FAKE_VALUE: '1', development_fake_value: '2' }]) {
        assert.equal(Home.planAgyEnv(base, requested, options).sessionEnv, false, JSON.stringify(Object.keys(requested)))
        const env = agyEnv(base, { ...options, requested })
        assert.equal(env.HOME, options.home)
        assert.equal(env.GOOGLE_API_KEY, undefined)
        assert.equal(env.google_api_key, undefined)
        assert.equal(env.DSH_CLI_HOOK_TOKEN, options.hookToken)
    }
    const requested = { DEVELOPMENT_FAKE_VALUE: '1', development_fake_value: '2' }
    assert.equal(Home.planAgyEnv({}, requested, { ...options, platform: 'linux' }).sessionEnv, true)
    assert.equal(agyEnv({}, { ...options, platform: 'linux', requested }).development_fake_value, '2')
    assert.deepEqual(base, { Path: 'development_fake_base_path', NO_PROXY: 'development_fake.local' })
})

/** 会话编号的 sha256 前 8 位。 */
function shortHash(id) {
    return createHash('sha256').update(id).digest('hex').slice(0, 8)
}

/** 目录里还剩的 `.tmp` 文件（相对路径）：写了一半的临时文件不该留下。 */
async function temporaryFiles(dir) {
    const found = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            for (const nested of await temporaryFiles(join(dir, entry.name))) found.push(join(entry.name, nested))
        } else if (entry.name.endsWith('.tmp')) {
            found.push(entry.name)
        }
    }
    return found
}

test('会话目录：编号里原样留下 [A-Za-z0-9._-]，别的换成 _ 再接哈希；换完相同的两个编号也分得开', () => {
    const dataRoot = 'D:\\data'
    assert.equal(
        sessionHome(dataRoot, 'sess-1'),
        join(dataRoot, 'galatea-cli', 'sessions', `sess-1-${shortHash('sess-1')}`, 'home'),
    )
    // 一段编号就够：普通编号原样留着。
    assert.equal(sessionHome(dataRoot, 'sess-1').includes('sess-1-'), true)

    const odd = sessionHome(dataRoot, 'a/b:c')
    assert.equal(odd, join(dataRoot, 'galatea-cli', 'sessions', `a_b_c-${shortHash('a/b:c')}`, 'home'))

    // `a/b` 和 `a:b` 换完都是 `a_b`，靠哈希分开。
    const slash = sessionHome(dataRoot, 'a/b')
    const colon = sessionHome(dataRoot, 'a:b')
    assert.equal(slash.includes(`${'a_b'}-${shortHash('a/b')}`), true)
    assert.equal(colon.includes(`${'a_b'}-${shortHash('a:b')}`), true)
    assert.notEqual(slash, colon)
})

test('钩子命令：node 或 script 的路径里有空格时抛错，写明是哪个路径', () => {
    assert.throws(
        () => hookCommand({ node: 'C:\\Program Files\\node\\node.exe', script: 'C:\\dsh\\cli\\hook.mjs', driver: 'agy', event: 'Stop' }),
        error => error instanceof Error && error.message.includes('（node）') && error.message.includes('C:\\Program Files\\node\\node.exe'),
    )
    assert.throws(
        () => hookCommand({ node: 'C:\\node\\node.exe', script: 'C:\\my dir\\hook.mjs', driver: 'agy', event: 'Stop' }),
        error => error instanceof Error && error.message.includes('（script）') && error.message.includes('C:\\my dir\\hook.mjs'),
    )
    // 说的是哪个路径：脚本那条不提 node 的路径。
    assert.throws(
        () => hookCommand({ node: 'C:\\node\\node.exe', script: 'C:\\my dir\\hook.mjs', driver: 'agy', event: 'Stop' }),
        error => error.message.includes('C:\\node\\node.exe') === false,
    )
})

test('会话目录的三个文件：内容对；四个规则文件删掉、config/rules 不动；换令牌后文件里是新令牌；不留 .tmp', async () => {
    const home = await mkdtemp(join(tmpdir(), 'galatea-home-'))
    try {
        const rules = [['.gemini', 'AGENTS.md'], ['.gemini', 'GEMINI.md'], ['.gemini', 'config', 'AGENTS.md'], ['.gemini', 'config', 'GEMINI.md']]
        await mkdir(join(home, '.gemini', 'config', 'rules'), { recursive: true })
        for (const parts of rules) await writeFile(join(home, ...parts), '旧的规则文件\n', 'utf8')
        await writeFile(join(home, '.gemini', 'config', 'rules', 'x.md'), '用户自己的规则\n', 'utf8')

        const hooks = hooksConfig(event => `node hook.mjs agy ${event}`)
        const mcpUrl = 'http://127.0.0.1:4318/cli/mcp'
        await writeHome(home, { hooks, mcpUrl, mcpToken: 'token-one' })

        assert.deepEqual(JSON.parse(await readFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')), {
            modelProvider: 'gemini',
        })
        assert.deepEqual(JSON.parse(await readFile(join(home, '.gemini', 'config', 'hooks.json'), 'utf8')), hooks)
        assert.deepEqual(JSON.parse(await readFile(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')), {
            mcpServers: { dsh: { serverUrl: mcpUrl, headers: { Authorization: 'Bearer token-one' } } },
        })

        // 开头上下文由转发接，规则文件一个都不留。
        for (const parts of rules) await assert.rejects(readFile(join(home, ...parts), 'utf8'), { code: 'ENOENT' })
        assert.equal(await readFile(join(home, '.gemini', 'config', 'rules', 'x.md'), 'utf8'), '用户自己的规则\n')
        assert.deepEqual(await temporaryFiles(home), [])

        // 每次整份重写：第二轮换了令牌，文件里就是新令牌，旧的没了。
        await writeHome(home, { hooks, mcpUrl, mcpToken: 'token-two' })
        const written = await readFile(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')
        assert.equal(written.includes('token-two'), true)
        assert.equal(written.includes('token-one'), false)
        assert.deepEqual(await temporaryFiles(home), [])

        // 辅助请求不配工具：mcpUrl 给 null，写一份空的。
        await writeHome(home, { hooks, mcpUrl: null, mcpToken: null })
        assert.deepEqual(JSON.parse(await readFile(join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')), { mcpServers: {} })
    } finally {
        await rm(home, { recursive: true, force: true })
    }
})

test('会话 skill 按配置目录名过滤，按真实源目录分组、排序和去重', async t => {
    const root = await mkdtemp(join(tmpdir(), 'galatea-skills-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const canonical = await realpath(root)
    const profile = join(canonical, 'profile')
    const shared = join(canonical, 'shared')
    for (const dir of [join(shared, 'beta'), join(profile, 'local'), join(profile, 'synced'),
        join(shared, 'alpha'), join(profile, '.trash')]) {
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'SKILL.md'), '---\nname: test\ndescription: test\n---\n')
    }
    await mkdir(join(profile, 'no-manifest'))
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await symlink(join(shared, 'beta'), join(profile, 'b-alias'), linkType)
    await symlink(join(shared, 'alpha'), join(profile, 'z-alias'), linkType)
    await symlink(join(shared, 'alpha'), join(profile, 'a-alias'), linkType)
    const profileEntry = { path: profile.replaceAll('\\', '/'), include_only: ['local'] }
    const sharedEntry = { path: shared.replaceAll('\\', '/'), include_only: ['alpha', 'beta'] }

    assert.deepEqual(await Home.resolveSessionSkills(profile, undefined), {
        entries: [profileEntry, sharedEntry],
        roots: [join(profile, 'local'), join(shared, 'alpha'), join(shared, 'beta')],
    })
    assert.deepEqual(await Home.resolveSessionSkills(profile, []), { entries: [], roots: [] })
    assert.deepEqual(await Home.resolveSessionSkills(profile, ['z-alias', 'a-alias', 'alpha', 'B-ALIAS', 'synced', '.trash']), {
        entries: [{ ...sharedEntry, include_only: ['alpha'] }],
        roots: [join(shared, 'alpha')],
    })
})

test('缺少 skill 根目录时静默，目录联接失效时告警并继续加载', async t => {
    const root = await mkdtemp(join(tmpdir(), 'galatea-skills-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const profile = await realpath(root)
    await mkdir(join(profile, 'working'))
    await writeFile(join(profile, 'working', 'SKILL.md'), '---\nname: working\ndescription: test\n---\n')
    const missing = join(profile, 'missing')
    await symlink(missing, join(profile, 'broken'), process.platform === 'win32' ? 'junction' : 'dir')
    const warnings = []
    const logger = { warn: (...args) => warnings.push(args) }
    assert.deepEqual(await Home.resolveSessionSkills('', undefined, { logger }), { entries: [], roots: [] })
    assert.deepEqual(await Home.resolveSessionSkills(missing, undefined, { logger }), { entries: [], roots: [] })
    assert.deepEqual(warnings, [])

    assert.deepEqual(await Home.resolveSessionSkills(profile, undefined, { logger }), {
        entries: [{ path: profile.replaceAll('\\', '/'), include_only: ['working'] }],
        roots: [join(profile, 'working')],
    })
    assert.equal(warnings.length, 1)
    assert.match(warnings[0].map(String).join(' '), /broken/)
})

test('会话目录写入 skills.json，无 skill 的轮次和辅助请求清理旧配置', async t => {
    const home = await mkdtemp(join(tmpdir(), 'galatea-home-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const file = join(home, '.gemini', 'config', 'skills.json')
    const hooks = hooksConfig(event => `node hook.mjs agy ${event}`)
    const skillEntries = [{ path: 'D:/development_fake/shared', include_only: ['alpha', 'beta'] }]
    for (const next of [{ skillEntries: [] }, {}]) {
        await writeHome(home, { hooks, skillEntries })
        assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { entries: skillEntries })
        assert.deepEqual(await temporaryFiles(home), [])

        await writeHome(home, { hooks, ...next })
        await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    }
})

test('agy 的环境：NO_PROXY 接在本机两项前面，已有 localhost 时不重复，原来没有就是本机两项', () => {
    const options = { home: 'D:\\data\\home', baseUrl: 'http://127.0.0.1:1/gemini/tok', hookUrl: 'http://127.0.0.1:1/cli/hook', hookToken: 'hook-token-demo', turn: 'turn-1' }
    assert.equal(agyEnv({ NO_PROXY: 'localhost,example.com' }, options).NO_PROXY, 'localhost,example.com,127.0.0.1')
    assert.equal(agyEnv({ no_proxy: '127.0.0.1' }, options).NO_PROXY, '127.0.0.1,localhost')
    assert.equal(agyEnv({}, options).NO_PROXY, 'localhost,127.0.0.1')
    assert.equal(agyEnv({}, options).no_proxy, 'localhost,127.0.0.1')
    assert.equal(agyEnv({ NO_PROXY: ' example.com , demo.local ' }, options).NO_PROXY, 'example.com,demo.local,localhost,127.0.0.1')
})

test('agy 的环境：给了 gitConfig 才设 GIT_CONFIG_GLOBAL（换了 HOME 以后 git 找不到用户的全局配置）', () => {
    const options = { home: 'D:\\data\\home', baseUrl: 'http://127.0.0.1:1/gemini/tok', hookUrl: 'http://127.0.0.1:1/cli/hook', hookToken: 'hook-token-demo', turn: 'turn-1' }
    assert.equal(agyEnv({}, { ...options, gitConfig: 'D:\\data\\gitconfig' }).GIT_CONFIG_GLOBAL, 'D:\\data\\gitconfig')
    assert.equal(agyEnv({}, { ...options, gitConfig: '' }).GIT_CONFIG_GLOBAL, undefined)
    assert.equal(agyEnv({}, { ...options, gitConfig: undefined }).GIT_CONFIG_GLOBAL, undefined)
})
