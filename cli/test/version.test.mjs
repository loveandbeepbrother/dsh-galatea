/**
 * CLI 执行方：agy 的版本核对（钉住的副本）和看用户那份程序有没有更新（复制到临时目录、隔离用户目录里跑）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { agyVersion, isolatedEnv, parseVersion, verifyPinned, watchUpdate } from '../version.js'

/** 建一个临时根目录跑 `fn`，跑完删掉。 */
async function withTemp(fn) {
    const root = await mkdtemp(join(tmpdir(), 'dsh-version-test-'))
    try {
        return await fn(root)
    } finally {
        await rm(root, { recursive: true, force: true })
    }
}

/** 整份内容的 sha256，和 `sha256File` 对。 */
function hashOf(text) {
    return createHash('sha256').update(text).digest('hex')
}

test('parseVersion：认得出 1.5.8、带前后缀的和 beta 版本', () => {
    assert.equal(parseVersion('1.5.8'), '1.5.8')
    assert.equal(parseVersion('agy version 1.5.8\n'), '1.5.8')
    assert.equal(parseVersion('v10.20.30-beta'), '10.20.30')
})

test('isolatedEnv：去掉用户自己的 key 和用户目录，换成本次的目录，关掉自动更新，base 不动', () => {
    const base = {
        GEMINI_API_KEY: 'user-key',
        GOOGLE_API_KEY: 'user-key-2',
        google_gemini_base_url: 'https://example.invalid',
        UserProfile: 'D:\\demo-home\\user',
        HOME: '/home/user',
        PATH: 'C:\\Windows',
        DSH_CLI_TURN: '3',
    }
    const env = isolatedEnv(base, 'C:\\tmp\\dsh-agy-version-x')

    for (const key of Object.keys(env)) {
        assert.notEqual(key.toUpperCase(), 'GEMINI_API_KEY')
        assert.notEqual(key.toUpperCase(), 'GOOGLE_API_KEY')
        assert.notEqual(key.toUpperCase(), 'GOOGLE_GEMINI_BASE_URL')
        assert.notEqual(key, 'UserProfile')
    }
    assert.equal(env.USERPROFILE, 'C:\\tmp\\dsh-agy-version-x')
    assert.equal(env.HOME, 'C:\\tmp\\dsh-agy-version-x')
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
    assert.equal(env.PATH, 'C:\\Windows')
    assert.equal(env.DSH_CLI_TURN, '3')

    // base 没被改：原来那个大小写混写的 UserProfile 还在，也没多出新变量。
    assert.equal(base.UserProfile, 'D:\\demo-home\\user')
    assert.equal(base.USERPROFILE, undefined)
    assert.equal(base.AGY_CLI_DISABLE_AUTO_UPDATE, undefined)
})

test('agyVersion：只跑 --version，用隔离的用户目录和它自己当工作目录，跑完临时目录删掉', async () => {
    await withTemp(async root => {
        const calls = []
        const execFile = async (file, args, options) => {
            calls.push({ file, args, options })
            return { stdout: '1.5.8\n', stderr: '' }
        }
        const { version, output } = await agyVersion('C:\\tools\\agy.exe', {
            execFile,
            tmpRoot: root,
            env: { PATH: 'C:\\Windows', USERPROFILE: 'D:\\demo-home\\user', GEMINI_API_KEY: 'user-key' },
        })

        assert.equal(version, '1.5.8')
        assert.equal(output, '1.5.8')
        assert.equal(calls.length, 1)
        assert.equal(calls[0].file, 'C:\\tools\\agy.exe')
        assert.deepEqual(calls[0].args, ['--version'])
        const { env, cwd, timeout, windowsHide } = calls[0].options
        assert.equal(cwd, env.HOME)
        assert.equal(env.HOME, env.USERPROFILE)
        assert.match(basename(cwd), /^dsh-agy-version-/)
        assert.equal(cwd.startsWith(join(root, 'dsh-agy-version-')), true)
        assert.equal(env.GEMINI_API_KEY, undefined)
        assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
        assert.equal(timeout, 30000)
        assert.equal(windowsHide, true)

        // 临时用户目录删掉了。
        assert.deepEqual(await readdir(root), [])
    })
})

test('agyVersion：输出认不出版本时抛错，临时目录也删掉', async () => {
    await withTemp(async root => {
        const execFile = async () => ({ stdout: 'no version here\n', stderr: 'warning\n' })
        await assert.rejects(agyVersion('C:\\tools\\agy.exe', { execFile, tmpRoot: root }), /认不出版本：no version here\s+warning/)
        assert.deepEqual(await readdir(root), [])
    })
})

test('verifyPinned：程序跑不起来时说清是哪份、什么错', async () => {
    const versionOf = async () => {
        throw new Error('spawn C:\\tools\\agy.exe ENOENT')
    }
    const result = await verifyPinned({ path: 'C:\\tools\\agy.exe', versions: ['1.5.8'], versionOf })
    assert.deepEqual(result, {
        ok: false,
        version: null,
        reason: 'agy 程序跑不起来（C:\\tools\\agy.exe）：spawn C:\\tools\\agy.exe ENOENT',
    })
})

test('verifyPinned：版本在名单里才放行', async () => {
    const versionOf = async () => ({ version: '1.5.8', output: '1.5.8' })
    assert.deepEqual(await verifyPinned({ path: 'C:\\tools\\agy.exe', versions: ['1.5.8'], versionOf }), {
        ok: true,
        version: '1.5.8',
        reason: null,
    })
})

test('watchUpdate：那份程序不存在时标 missing，上次的结果留着', async () => {
    await withTemp(async root => {
        const last = { size: 1, mtimeMs: 2, sha256: 'abc', version: '1.5.8', checkedAt: 3 }
        const result = await watchUpdate({ watch: join(root, 'agy.exe'), last, tmpRoot: root })
        assert.deepEqual(result, { next: last, update: null, missing: true })
    })
})

test('watchUpdate：第一次看只记下底、不报新版本，跑的是临时目录里的副本', async () => {
    await withTemp(async root => {
        const watch = join(root, 'agy.exe')
        const text = 'agy 1.5.8\n'
        await writeFile(watch, text)
        const info = await stat(watch)
        const seen = []
        const versionOf = async (path, options) => {
            seen.push({ path, options, content: await readFile(path, 'utf8') })
            return { version: '1.5.8', output: '1.5.8' }
        }

        const { next, update, missing } = await watchUpdate({
            watch,
            versionOf,
            tmpRoot: root,
            now: () => 111,
        })

        assert.deepEqual(update, null)
        assert.equal(missing, false)
        assert.deepEqual(next, {
            size: Buffer.byteLength(text),
            mtimeMs: info.mtimeMs,
            sha256: hashOf(text),
            version: '1.5.8',
            checkedAt: 111,
        })

        // 跑的是复制到临时目录里的副本，不是他那份。
        assert.equal(seen.length, 1)
        assert.notEqual(seen[0].path, watch)
        assert.equal(basename(seen[0].path), basename(watch))
        assert.equal(seen[0].path.startsWith(join(root, 'dsh-agy-watch-')), true)
        assert.equal(seen[0].content, text)
        assert.equal(seen[0].options.tmpRoot, root)

        // 临时目录删掉了，他那份还在。
        assert.deepEqual(await readdir(root), [basename(watch)])
    })
})

test('watchUpdate：内容变了就报出新旧版本', async () => {
    await withTemp(async root => {
        const watch = join(root, 'agy.exe')
        await writeFile(watch, 'agy 1.5.8\n')
        const before = await stat(watch)
        const last = { size: before.size, mtimeMs: before.mtimeMs, sha256: hashOf('agy 1.5.8\n'), version: '1.5.8', checkedAt: 1 }

        // 新内容比旧的长，保证不看修改时间也会走到哈希这一步。
        await writeFile(watch, 'agy 1.6.0 build 2\n')
        const info = await stat(watch)
        const seen = []
        const versionOf = async (path, options) => {
            seen.push({ path, options, content: await readFile(path, 'utf8') })
            return { version: '1.6.0', output: '1.6.0' }
        }

        const { next, update, missing } = await watchUpdate({ watch, last, versionOf, tmpRoot: root, now: () => 444 })
        assert.deepEqual(update, { from: '1.5.8', to: '1.6.0' })
        assert.equal(missing, false)
        assert.deepEqual(next, {
            size: info.size,
            mtimeMs: info.mtimeMs,
            sha256: hashOf('agy 1.6.0 build 2\n'),
            version: '1.6.0',
            checkedAt: 444,
        })
        // 拿副本跑的，副本里是新内容。
        assert.equal(seen.length, 1)
        assert.notEqual(seen[0].path, watch)
        assert.equal(seen[0].content, 'agy 1.6.0 build 2\n')
        assert.deepEqual(await readdir(root), [basename(watch)])
    })
})

test('watchUpdate：内容变了但取版本出错时版本是 null，错误写进 update', async () => {
    await withTemp(async root => {
        const watch = join(root, 'agy.exe')
        await writeFile(watch, 'agy 1.5.8\n')
        const before = await stat(watch)
        const last = { size: before.size, mtimeMs: before.mtimeMs, sha256: hashOf('agy 1.5.8\n'), version: '1.5.8', checkedAt: 1 }

        // 新内容比旧的长，保证不看修改时间也会走到哈希这一步。
        await writeFile(watch, 'agy 1.6.0 build 2\n')
        const versionOf = async () => {
            throw new Error('复制出来的那份跑不起来')
        }

        const { next, update } = await watchUpdate({ watch, last, versionOf, tmpRoot: root, now: () => 555 })
        assert.equal(next.version, null)
        assert.deepEqual(update, { from: '1.5.8', to: null, error: '复制出来的那份跑不起来' })
        // 临时目录删掉了，他那份还在。
        assert.deepEqual(await readdir(root), [basename(watch)])
    })
})
