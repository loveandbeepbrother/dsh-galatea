// @runs-on: both
/** 内容库自己的 .git 消失时，真实 Git 也不能把提交落到外层仓库。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { createContent } from '../core/content.js'

const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Boundary test', '-c', 'user.email=boundary@example.com', ...args], { encoding: 'utf8' })
const canonical = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
const snapshot = root => ({ commits: git(root, 'rev-list', '--count', 'HEAD').trim(), index: git(root, 'ls-files', '--stage', '-z') })

async function outerRepository(t) {
    const outer = await mkdtemp(join(tmpdir(), 'content-git-boundary-'))
    t.after(() => rm(outer, { recursive: true, force: true }))
    git(outer, 'init', '-q', '-b', 'main')
    await writeFile(join(outer, 'tracked.md'), '外层已经提交的文件')
    git(outer, 'add', 'tracked.md')
    git(outer, 'commit', '-q', '-m', '外层初始提交')
    await writeFile(join(outer, 'staged.md'), '外层原本暂存的文件')
    git(outer, 'add', 'staged.md')
    await writeFile(join(outer, 'untracked.md'), '外层未暂存的文件')
    const root = join(outer, '内容库 with spaces')
    await mkdir(root)
    // 不设置 Git ceiling；先证明当前环境确实允许 Git 从内容库找到这个外层仓库。
    assert.equal(canonical(git(root, 'rev-parse', '--show-toplevel').trim()), canonical(outer))
    return { outer, root }
}

test('内容库 .git 已被收尾删除，排队的 write 和 sweep 失败且外层提交数和暂存区不变', async (t) => {
    const { outer, root } = await outerRepository(t)
    const content = createContent({ root, report: () => {} })
    assert.deepEqual(await content.prepare(), { ok: true })
    await writeFile(join(root, 'pending.md'), '后台尚未提交的文件')
    // 缓存的 repository 仍是 ok；复现收尾先删 .git、后台任务随后才执行的时序。
    await rm(join(root, '.git'), { recursive: true, force: true })
    assert.equal(canonical(git(root, 'rev-parse', '--show-toplevel').trim()), canonical(outer))
    const before = snapshot(outer)
    const results = await Promise.allSettled([
        content.write([{ path: 'new.md', text: '排队的写入', baseHash: null }], { message: '后台写入' }),
        content.sweep(),
    ])
    assert.deepEqual(snapshot(outer), before, '外层的提交数和完整暂存区都不能变化')
    assert.equal(results[0].status, 'rejected')
    assert.match(results[0].reason.message, /git status 失败/, '写入沿现有错误路径拒绝')
    assert.equal(results[1].status, 'rejected')
    assert.match(results[1].reason.message, /git add 失败/, '沿现有错误路径拒绝后台提交')
})

test('内容库只是外层仓库的子目录时，初始化建立自己的仓库和起步提交', async (t) => {
    const { outer, root } = await outerRepository(t)
    const before = snapshot(outer)
    const content = createContent({ root, report: () => {}, starter: { 'notes.md': '起步模板' } })
    assert.deepEqual(await content.prepare(), { ok: true })
    assert.equal(existsSync(join(root, '.git')), true)
    assert.equal(canonical(git(root, 'rev-parse', '--show-toplevel').trim()), canonical(root))
    assert.equal(git(root, 'rev-list', '--count', 'HEAD').trim(), '1')
    assert.match(git(root, 'log', '-1', '--format=%s'), /初始化内容库/)
    const result = await content.write([{ path: 'new.md', text: '内容库自己的写入', baseHash: null }], { message: '写入内容库' })
    assert.ok(result.commit)
    assert.deepEqual(snapshot(outer), before, '初始化和写入均不改外层的提交数及暂存区')
})

test('内容库目录链接指向外层仓库子目录，删除 .git 后 write 和 sweep 失败且外层不变', async (t) => {
    const { outer, root: target } = await outerRepository(t)
    const directory = await mkdtemp(join(tmpdir(), 'content-git-link-boundary-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const root = join(directory, 'linked content')
    // 链接的字面父目录在外层仓库之外，Git 实际查找仓库时会先解析到 target。
    symlinkSync(target, root, process.platform === 'win32' ? 'junction' : 'dir')
    const content = createContent({ root, report: () => {} })
    assert.deepEqual(await content.prepare(), { ok: true })
    await writeFile(join(root, 'pending.md'), '后台尚未提交的文件')
    await rm(join(target, '.git'), { recursive: true, force: true })
    assert.equal(canonical(git(root, 'rev-parse', '--show-toplevel').trim()), canonical(outer))
    const before = snapshot(outer)
    const results = await Promise.allSettled([
        content.write([{ path: 'new.md', text: '排队的写入', baseHash: null }], { message: '后台写入' }),
        content.sweep(),
    ])
    assert.deepEqual(snapshot(outer), before, '经链接调用也不能改变外层的提交数和完整暂存区')
    assert.equal(results[0].status, 'rejected')
    assert.match(results[0].reason.message, /git status 失败/)
    assert.equal(results[1].status, 'rejected')
    assert.match(results[1].reason.message, /git add 失败/)
    assert.equal(existsSync(join(target, 'new.md')), false, '写入在落盘前就应被拒绝')
})
