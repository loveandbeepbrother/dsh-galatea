// @runs-on: both
/** development_fake：只造工作树登记文件，不起 git、不碰真实仓库或提供方。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, copyFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createNativeRoute, createWorktreeChecker } from '../routes/native.js'

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'development-fake-worktree-'))
    // root 是本测试刚创建的绝对临时目录，只清理这一棵。
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const parent = join(root, 'trees')
    mkdirSync(parent)
    function tree(name) {
        const cwd = join(parent, name)
        const registration = join(root, 'repository', 'worktrees', name)
        mkdirSync(cwd)
        mkdirSync(registration, { recursive: true })
        writeFileSync(join(cwd, '.git'), `gitdir: ${registration}\n`)
        writeFileSync(join(registration, 'gitdir'), `${join(cwd, '.git')}\n`)
        return { cwd, registration }
    }
    const routeFor = (config = {}, deps = {}) => createNativeRoute({ core: { windowsAclGuard: true }, on() {} },
        { worktreeParent: parent, ...config }, { checkAcl: async () => ({ ok: true }), ...deps })
    return { root, parent, tree, route: routeFor(), routeFor }
}

const windows = { skip: process.platform !== 'win32' }
test('专用工作树：位置、.git 与登记回指的拒绝边界', windows, async t => {
    // 专用工作树：工作树的子目录被拒
    {
        const f = fixture(t)
        const { cwd } = f.tree('sample')
        const child = join(cwd, 'source')
        mkdirSync(child)
        await assert.rejects(f.route.check({ cwd: child, mode: 'workspace-write' }), /位置检查未过/)
    }

    // 专用工作树：.git 是链接被拒
    await (async () => {
        const f = fixture(t)
        const original = f.tree('original')
        const copied = join(f.parent, 'linked')
        mkdirSync(copied)
        try { symlinkSync(join(original.cwd, '.git'), join(copied, '.git'), 'file') }
        catch (error) {
            if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error
            t.diagnostic(`文件链接创建不可用：${error.code} ${error.message}`)
            return
        }
        await assert.rejects(f.route.check({ cwd: copied, mode: 'workspace-write' }), /登记回指检查未过/)
    })()

    // 专用工作树：主树的 .git 目录被拒
    {
        const f = fixture(t), cwd = join(f.parent, 'main')
        mkdirSync(join(cwd, '.git'), { recursive: true })
        await assert.rejects(f.route.check({ cwd, mode: 'workspace-write' }), /\.git 文件检查未过：.git 不是文件/)
    }

    // 专用工作树：专用父目录以外已登记的工作树被拒
    {
        const f = fixture(t), original = f.tree('sample'), cwd = join(f.root, 'outside')
        mkdirSync(cwd)
        copyFileSync(join(original.cwd, '.git'), join(cwd, '.git'))
        writeFileSync(join(original.registration, 'gitdir'), join(cwd, '.git'))
        await assert.rejects(f.route.check({ cwd, mode: 'workspace-write' }), /位置检查未过/)
    }

    // 专用工作树：复制的 .git 回指别处被拒
    {
        const f = fixture(t), original = f.tree('original'), cwd = join(f.parent, 'copied')
        mkdirSync(cwd)
        copyFileSync(join(original.cwd, '.git'), join(cwd, '.git'))
        await assert.rejects(f.route.check({ cwd, mode: 'workspace-write' }), /登记回指检查未过：gitdir 指回的工作树不是 cwd/)
    }

    // 专用工作树：缺文件、坏内容、失效登记和失效回指各自拒绝
    {
        const f = fixture(t), cwd = join(f.parent, 'empty')
        mkdirSync(cwd)
        await assert.rejects(f.route.check({ cwd, mode: 'workspace-write' }), /\.git 文件检查未过/)
        writeFileSync(join(cwd, '.git'), 'not a gitdir')
        await assert.rejects(f.route.check({ cwd, mode: 'workspace-write' }), /\.git 文件检查未过：内容不是/)
        writeFileSync(join(cwd, '.git'), `gitdir: ${join(f.root, 'absent')}\n`)
        await assert.rejects(f.route.check({ cwd, mode: 'workspace-write' }), /\.git 文件检查未过/)
        const tree = f.tree('broken')
        writeFileSync(join(tree.registration, 'gitdir'), '')
        await assert.rejects(f.route.check({ cwd: tree.cwd, mode: 'workspace-write' }), /登记回指检查未过：gitdir 内容不是单个路径/)
        writeFileSync(join(tree.registration, 'gitdir'), join(f.root, 'absent', '.git'))
        await assert.rejects(f.route.check({ cwd: tree.cwd, mode: 'workspace-write' }), /登记回指检查未过：gitdir 回指无法读取或解析/)
        writeFileSync(join(tree.registration, 'gitdir'), join(tree.cwd, 'missing.git'))
        await assert.rejects(f.route.check({ cwd: tree.cwd, mode: 'workspace-write' }), /登记回指检查未过：gitdir 回指无法读取或解析/)
    }
})

test('专用工作树：登记回指先取父目录，末项文件链接不改变登记根', windows, async t => {
    const f = fixture(t), original = f.tree('original'), cwd = join(f.parent, 'registered')
    mkdirSync(cwd)
    try { symlinkSync(join(original.cwd, '.git'), join(cwd, '.git'), 'file') }
    catch (error) {
        if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error
        t.skip(`文件链接创建不可用：${error.code} ${error.message}`)
        return
    }
    writeFileSync(join(original.registration, 'gitdir'), `${join(cwd, '.git')}\n`)
    await f.route.check({ cwd, mode: 'workspace-write' })
    await assert.rejects(f.route.check({ cwd: original.cwd, mode: 'workspace-write' }), /登记回指检查未过：gitdir 指回的工作树不是 cwd/)
})

test('专用工作树：有效根、大小写、相对路径与 ACL 次序', windows, async t => {
    // 专用工作树：父目录下的工作树根能过，随后才查 ACL
    {
        const f = fixture(t), { cwd } = f.tree('sample')
        const calls = []
        const route = f.routeFor({}, { checkAcl: async path => { calls.push(path); return { ok: true } } })
        await route.check({ cwd, mode: 'workspace-write' })
        assert.deepEqual(calls, [cwd])
        await assert.rejects(route.check({ cwd: f.root, mode: 'workspace-write' }), /位置检查未过/)
        assert.deepEqual(calls, [cwd], '工作树没过就不查 ACL')
    }

    // 专用工作树：与盘上大小写不同的 cwd、父目录和登记路径能过
    {
        const f = fixture(t), { cwd, registration } = f.tree('MixedCase')
        assert.notEqual(cwd.toUpperCase(), realpathSync.native(cwd))
        writeFileSync(join(cwd, '.git'), `gitdir: ${registration.toUpperCase()}\n`)
        writeFileSync(join(registration, 'gitdir'), join(cwd, '.git').toUpperCase())
        await f.routeFor({ worktreeParent: f.parent.toUpperCase() }).check({ cwd: cwd.toUpperCase(), mode: 'workspace-write' })
    }

    // 专用工作树：.git 和 gitdir 的相对路径各从自己规定的基准解析
    {
        const f = fixture(t), { cwd, registration } = f.tree('sample')
        writeFileSync(join(cwd, '.git'), `gitdir: ${relative(cwd, registration)}\r\n`)
        writeFileSync(join(registration, 'gitdir'), `${relative(registration, join(cwd, '.git'))}\r\n`)
        await f.route.check({ cwd, mode: 'workspace-write' })
    }

    // 专用工作树：.git / gitdir 相对路径的首个目录名前导空格保留
    {
        for (const source of ['.git', 'gitdir']) {
            const f = fixture(t)
            let tree, registration
            try {
                tree = f.tree(' sample')
                registration = source === '.git' ? join(tree.cwd, ' registration') : f.parent
                if (source === '.git') mkdirSync(registration)
            } catch (error) {
                if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error
                t.diagnostic(`前导空格目录创建不可用：${error.code} ${error.message}`)
                continue
            }
            writeFileSync(join(tree.cwd, '.git'), `gitdir: ${relative(tree.cwd, registration)}\r\n`)
            writeFileSync(join(registration, 'gitdir'), `${relative(registration, join(tree.cwd, '.git'))}\r\n`)
            await f.route.check({ cwd: tree.cwd, mode: 'workspace-write' })
        }
    }
})

test('专用工作树：缺配置和非法配置分别说明，含 Low 后果及修复办法', windows, async t => {
    const f = fixture(t), { cwd } = f.tree('sample')
    await assert.rejects(f.routeFor({ worktreeParent: '' }).check({ cwd, mode: 'workspace-write' }),
        /没配置专用工作树目录[\s\S]*Low 完整性标签[\s\S]*沙箱外启动[\s\S]*先配置 native.worktreeParent[\s\S]*read-only/)
    await assert.rejects(f.routeFor({ worktreeParent: 'relative' }).check({ cwd, mode: 'workspace-write' }), /位置检查未过：[\s\S]*绝对路径/)
    await assert.rejects(f.routeFor({ worktreeParent: '\\trees' }).check({ cwd, mode: 'workspace-write' }), /位置检查未过：native.worktreeParent 必须是绝对路径/)
    assert.match(f.parent, /^[a-z]:\\/i, '成功场景使用带盘符的完整路径')
    await f.route.check({ cwd, mode: 'workspace-write' })
    await f.routeFor({ worktreeParent: f.parent.replaceAll('\\', '/') }).check({ cwd, mode: 'workspace-write' })
    const missing = join(f.root, 'absent')
    await assert.rejects(f.routeFor({ worktreeParent: missing }).check({ cwd, mode: 'workspace-write' }), /位置检查未过：路径无法解析/)
})

test('专用工作树：联接拼写的 cwd 和父目录能过；联接不能把外面的目录伪装成子项', windows, async t => {
    const f = fixture(t), { cwd } = f.tree('sample')
    const alias = join(f.root, 'alias')
    symlinkSync(f.parent, alias, 'junction')
    await f.routeFor({ worktreeParent: alias }).check({ cwd: join(alias, 'sample'), mode: 'workspace-write' })
    const outer = join(f.root, 'outside')
    mkdirSync(outer)
    const disguised = join(f.parent, 'disguised')
    symlinkSync(outer, disguised, 'junction')
    await assert.rejects(f.route.check({ cwd: disguised, mode: 'workspace-write' }), /位置检查未过/)
})

test('专用工作树：非 Windows 不配目录也照常跳过检查', () => {
    for (const platform of ['linux', 'darwin']) {
        assert.deepEqual(createWorktreeChecker({ platform })('development_fake_missing'), { ok: true })
    }
})


test('Windows 未声明 ACL 保护时，原生可写在查工作树前拒绝，只读照旧', windows, async () => {
    const route = createNativeRoute({ core: { windowsAclGuard: false }, on() {} }, {}, {
        checkWorktree: () => assert.fail('不应查工作树'), checkAcl: () => assert.fail('不应查 ACL'),
    })
    await assert.rejects(route.check({ cwd: tmpdir(), mode: 'workspace-write' }), /没有声明 Windows 原生可写沙箱的权限保护/)
    await route.check({ cwd: tmpdir(), mode: 'read-only' })
})
