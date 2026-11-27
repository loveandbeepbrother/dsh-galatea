// @runs-on: local
import assert from 'node:assert/strict'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { test } from 'node:test'
import { worktreeAclCommand } from '@loveandbeepbrother/dsh-galatea/executor'
import { defaultRun } from '../merge.js'

function fixture(t) {
    const base = mkdtempSync(join(tmpdir(), 'product-acl-'))
    t.after(() => rmSync(base, { recursive: true, force: true }))
    const root = join(base, 'root'), outer = join(base, 'outer')
    mkdirSync(root); mkdirSync(outer)
    return { root, outer }
}
async function scan(root) {
    const result = await defaultRun(...worktreeAclCommand(root, { mode: 'check' }))
    assert.equal(result.code, 0, result.stderr)
    return result.stdout.trim()
}
const windows = { skip: process.platform !== 'win32' }

test('普通文件及 .git 指针扫描但不跟随正文', windows, async t => {
    const { root } = fixture(t)
    writeFileSync(join(root, '.git'), 'gitdir: ../missing')
    writeFileSync(join(root, 'a.txt'), 'development_fake')
    assert.equal(await scan(root), 'allowed')
})

test('已有 Windows 扩展路径前缀时不再附加前缀', windows, async t => {
    const { root } = fixture(t)
    writeFileSync(join(root, 'ordinary.txt'), 'development_fake')
    assert.equal(await scan(toNamespacedPath(root)), 'allowed')
})

test('依赖复制件与内联接可过；依赖硬链接只计物理路径并提示复制重装', windows, async t => {
    const { root, outer } = fixture(t)
    const target = join(root, 'node_modules', '.pnpm', 'package'), installed = join(target, 'index.js')
    const original = join(outer, 'original.js')
    mkdirSync(target, { recursive: true })
    symlinkSync(target, join(root, 'node_modules', 'package'), 'junction')
    writeFileSync(original, 'development_fake')
    copyFileSync(original, installed)
    assert.notEqual(lstatSync(installed, { bigint: true }).ino, lstatSync(original, { bigint: true }).ino)
    assert.equal(await scan(root), 'allowed')
    rmSync(installed); linkSync(original, installed)
    assert.match(await scan(root), /多链接文件 1 个.*\.pnpm.*index\.js.*删除 node_modules，用复制方式重装/)
})

test('树外硬链接、树内双名及多链 .git 指针按路径报数，均不提示装依赖', windows, async t => {
    const { root, outer } = fixture(t)
    const original = join(outer, 'original'), note = join(root, 'note.txt'), git = join(root, '.git')
    writeFileSync(original, 'gitdir: ../missing')
    linkSync(original, note)
    const noteError = await scan(root)
    assert.match(noteError, /多链接文件 1 个.*note\.txt/)
    assert.doesNotMatch(noteError, /node_modules/)
    rmSync(note); linkSync(original, git)
    assert.match(await scan(root), /多链接文件 1 个.*"\.git"/)
    rmSync(git); mkdirSync(git)
    writeFileSync(note, 'development_fake')
    linkSync(note, join(git, 'entry'))
    const two = await scan(root)
    assert.match(two, /多链接文件 2 个/)
    assert.match(two, /\.git\\entry/)
    assert.match(two, /note\.txt/)
    assert.doesNotMatch(two, /node_modules/)
})

test('拒绝树外、失效和非 mount-point 联接', windows, async t => {
    const { root, outer } = fixture(t)
    const alias = join(root, 'alias')
    symlinkSync(outer, alias, 'junction')
    assert.match(await scan(root), /^error:.*目录联接.*alias/)
    rmSync(alias); symlinkSync(join(root, 'missing'), alias, 'junction')
    assert.match(await scan(root), /^error:.*alias/)
    rmSync(alias)
    await t.test('非 mount-point 目录重解析点', async t => {
        try { symlinkSync(outer, alias, 'dir') }
        catch (error) { if (error.code === 'EPERM') return t.skip('系统不允许创建目录符号链接'); throw error }
        assert.match(await scan(root), /^error:.*不支持的重解析点.*alias/)
    })
})

test('元数据或解码不完整时关闭', windows, async t => {
    const { root } = fixture(t)
    assert.match(await scan(join(root, 'missing')), /^error:.*missing/)
    writeFileSync(join(root, 'ambiguous-\ufffd'), 'development_fake')
    assert.match(await scan(root), /^error:.*无法无歧义解码路径/)
})
