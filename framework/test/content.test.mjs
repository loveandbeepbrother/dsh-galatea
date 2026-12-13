/**
 * 核心：内容库。真的在临时目录里建 Git 仓库、提交；"没有 Git"用一个不存在的命令模拟。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeHarness } from './harness.mjs'
import { assertNoControlChars, createContent, hashOf } from '../core/content.js'
import { STARTER_FILES } from '../starter.js'

test('错误判断不变：真实 Git 的遗留 index.lock 仍清理后重试一次', async t => {
    const root = await mkdtemp(join(tmpdir(), 'development_fake-lock-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const reports = []
    const content = createContent({ root, report: (kind, detail) => reports.push({ kind, ...detail }) })
    await content.prepare()
    const lock = join(root, '.git', 'index.lock')
    await writeFile(lock, 'development_fake')
    await content.write([{ path: 'development_fake.md', text: 'development_fake：编造正文', baseHash: null }], { message: 'development_fake', by: { kind: 'program', plugin: 'test' } })
    assert.equal(reports.filter(item => item.kind === 'core/content-stale-lock').length, 1)
    await assert.rejects(access(lock), { code: 'ENOENT' })
    assert.equal((await content.read('development_fake.md')).text, 'development_fake：编造正文')
})

const BY = Object.freeze({ kind: 'session', sessionId: 'main', role: 'hub' })
const gitLog = (root, ...args) => execFileSync('git', ['-C', root, 'log', '--format=%an|%s|%b', ...args], { encoding: 'utf8' })

test('内容库拒收非法控制字符，允许中文、制表符和 LF、CRLF 换行', async (t) => {
    const { ctx: { core: { content } } } = await makeHarness(t)
    const path = 'control-chars.md'
    const text = '中文\t第一行\n第二行\r\n第三行'
    const options = { message: '写入中文', by: BY }
    assert.doesNotThrow(() => assertNoControlChars(text))
    assert.doesNotThrow(() => assertNoControlChars(null))
    const written = await content.write([{ path, text, baseHash: null }], options)
    assert.equal(await readFile(join(content.root, path), 'utf8'), text)

    for (const [bad, code] of [
        ['\x00', '0000'], ['\v', '000B'], ['\f', '000C'], ['demo-tools\review', '000D'],
        ['\x7f', '007F'], ['\u0082', '0082'], ['\u009f', '009F'],
    ]) {
        const error = new RegExp('包含控制字符 U\\+' + code + '（疑似反斜杠路径被当成转义，路径请改用正斜杠）')
        assert.throws(() => assertNoControlChars(bad), error)
        await assert.rejects(content.write([
            { path, text: '不应修改', baseHash: written.hashes[path] },
            { path: 'invalid.md', text: bad, baseHash: null },
        ], options), error)
        assert.equal(await readFile(join(content.root, path), 'utf8'), text)
        assert.equal(await content.read('invalid.md'), null)
    }
})

test('读、列、一次写几个文件提交成一次；提交说明带调用方；text: null 是删除', async (t) => {
    const h = await makeHarness(t)
    const { content } = h.ctx.core
    assert.equal(await content.read('personality.md'), null)
    const first = await content.write([
        { path: 'personality.md', text: '人格 v1', baseHash: null },
        { path: 'candidates/1.md', text: '候选：已确认', baseHash: null },
    ], { message: '确认人格', by: BY })
    assert.ok(first.commit, '提交了')
    assert.equal(first.hashes['personality.md'], hashOf(Buffer.from('人格 v1')))
    const root = content.root
    assert.match(gitLog(root, '-1'), /^助手\|确认人格\|调用方：会话 main（hub）/, '一次提交，作者是助手，说明里带调用方')
    const changed = execFileSync('git', ['-C', root, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }).trim().split(/\r?\n/).sort()
    assert.deepEqual(changed, ['candidates/1.md', 'personality.md'])

    assert.deepEqual(await content.read('personality.md'), { text: '人格 v1', hash: first.hashes['personality.md'] })
    assert.deepEqual((await content.list('candidates')).map(entry => entry.path), ['candidates/1.md'])
    await content.write([{ path: 'candidates/1.md', text: null, baseHash: first.hashes['candidates/1.md'] }], { message: '删候选', by: { kind: 'external', name: 'demo-client' } })
    assert.equal(existsSync(join(root, 'candidates', '1.md')), false)
    assert.match(gitLog(root, '-1'), /调用方：外部调用方 demo-client/)
})

test('新建的内容库在启动时写进起步模板（人格、长期认知、后台思考）；已经是仓库的内容库缺文件也不补', async (t) => {
    const h = await makeHarness(t, { coreConfig: { starter: undefined } })
    const root = h.ctx.core.content.root
    await h.ctx.core.content.prepare()
    for (const [path, text] of Object.entries(STARTER_FILES)) assert.equal(await readFile(join(root, path), 'utf8'), text, path)
    assert.match(gitLog(root, '-1'), /初始化内容库（框架自带的起步模板：/, '和建仓库是同一次提交')

    const existing = await mkdtemp(join(tmpdir(), 'galatea-content-'))
    t.after(() => rm(existing, { recursive: true, force: true }))
    execFileSync('git', ['-C', existing, 'init', '-q'])
    await createContent({ root: existing, report: () => {}, starter: STARTER_FILES }).prepare()
    assert.equal(existsSync(join(existing, 'personality.md')), false, '已有的内容库不悄悄补文件')
})

test('baseHash 对不上就拒绝、什么都不改；同一版本的两次写入只有先到的过；跳出内容库的路径不收', async (t) => {
    const h = await makeHarness(t)
    const { content } = h.ctx.core
    const { hashes } = await content.write([{ path: 'notes.md', text: '一', baseHash: null }], { message: '一', by: BY })
    const base = hashes['notes.md']
    const results = await Promise.allSettled([
        content.write([{ path: 'notes.md', text: '二（甲）', baseHash: base }], { message: '甲', by: BY }),
        content.write([{ path: 'notes.md', text: '二（乙）', baseHash: base }], { message: '乙', by: BY }),
    ])
    assert.equal(results[0].status, 'fulfilled')
    assert.equal(results[1].status, 'rejected')
    assert.equal(results[1].reason.code, 'CONTENT_CONFLICT')
    assert.equal((await content.read('notes.md')).text, '二（甲）', '后到的没覆盖先到的')
    await assert.rejects(content.write([{ path: '../outside.md', text: 'x', baseHash: null }], { message: 'x', by: BY }), /跳出了内容库/)
    await assert.rejects(content.write([{ path: '.git/config', text: 'x', baseHash: null }], { message: 'x', by: BY }), /跳出了内容库/)
})

test('工具外改过的文件，写之前先单独提交一次，写明是工具外改动', async (t) => {
    const h = await makeHarness(t)
    const { content } = h.ctx.core
    const { hashes } = await content.write([{ path: 'memories/a.md', text: '原来的', baseHash: null }], { message: '写记忆', by: BY })
    await writeFile(join(content.root, 'memories', 'a.md'), '用户改过的')
    const userHash = hashOf(Buffer.from('用户改过的'))
    assert.notEqual(userHash, hashes['memories/a.md'])
    await content.write([{ path: 'memories/a.md', text: '助手再改', baseHash: userHash }], { message: '再改', by: BY })
    const log = gitLog(content.root, '-3').split(/\r?\n/).filter(line => line.includes('|'))
    assert.match(log[0], /^助手\|再改/)
    assert.ok(log.some(line => /^工具外改动|工具外改动：memories\|用户编辑：memories\/a\.md/.test(line)), '工具外的改动单独提交')
})

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
const head = root => git(root, 'rev-parse', 'HEAD')
const ignoredPath = 'workspace/聊天skill/SKILL.md'
const writeOptions = { message: '更新规矩', by: BY }

async function preparedContent(t) {
    const root = await mkdtemp(join(tmpdir(), 'development_fake-content-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const content = createContent({ root })
    assert.deepEqual(await content.prepare(), { ok: true })
    return content
}

async function nestedRepository(root, ...args) {
    const nested = join(root, 'workspace/聊天skill')
    await mkdir(nested, { recursive: true })
    git(nested, 'init', '-q', '-b', 'main', ...args)
    return nested
}

test('被主内容库忽略的中文路径照常落盘，跳过提交', async t => {
    const content = await preparedContent(t)
    const before = head(content.root)
    const written = await content.write([{ path: ignoredPath, text: '规矩', baseHash: null }], writeOptions)
    assert.deepEqual(written, {
        hashes: { [ignoredPath]: hashOf(Buffer.from('规矩')) },
        untracked: [ignoredPath],
    })
    assert.equal(await readFile(join(content.root, ignoredPath), 'utf8'), '规矩')
    assert.equal(head(content.root), before)
})

test('混合批次只提交追踪文件，即使忽略规则也匹配该文件', async t => {
    const content = await preparedContent(t)
    const tracked = 'standing-memory.md'
    const { hashes } = await content.write([{ path: tracked, text: '原规矩', baseHash: null }], writeOptions)
    const ignore = join(content.root, '.gitignore')
    await writeFile(ignore, (await readFile(ignore, 'utf8')) + tracked + '\n')
    const written = await content.write([
        { path: tracked, text: '新规矩', baseHash: hashes[tracked] },
        { path: ignoredPath, text: '技能规矩', baseHash: null },
    ], writeOptions)
    assert.equal(written.commit, head(content.root).slice(0, 12))
    assert.equal(git(content.root, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), tracked)
    assert.equal(git(content.root, 'show', 'HEAD:' + tracked), '新规矩')
    assert.deepEqual(written.untracked, [ignoredPath])
    assert.equal(await readFile(join(content.root, ignoredPath), 'utf8'), '技能规矩')
})

test('主内容库忽略目录里以 .git 文件指向的嵌套仓库独立完成首次提交', async t => {
    const content = await preparedContent(t)
    const before = head(content.root)
    const nested = await nestedRepository(content.root, '--separate-git-dir', join(content.root, 'workspace', 'nested-git-dir'))
    const written = await content.write([{ path: ignoredPath, text: '技能规矩', baseHash: null }], writeOptions)
    assert.deepEqual(written, {
        hashes: { [ignoredPath]: hashOf(Buffer.from('技能规矩')) },
        nestedCommits: [{ root: nested, commit: head(nested).slice(0, 12), paths: ['SKILL.md'] }],
    })
    assert.equal(git(nested, 'show', 'HEAD:SKILL.md'), '技能规矩')
    assert.equal(head(content.root), before)
})

test('嵌套仓库也忽略该路径时照常落盘，两库均不提交', async t => {
    const content = await preparedContent(t)
    const before = head(content.root)
    const nested = await nestedRepository(content.root)
    await writeFile(join(nested, '.gitignore'), 'SKILL.md\n')
    const written = await content.write([{ path: ignoredPath, text: '技能规矩', baseHash: null }], writeOptions)
    assert.deepEqual(written, {
        hashes: { [ignoredPath]: hashOf(Buffer.from('技能规矩')) },
        untracked: [ignoredPath],
    })
    assert.equal(await readFile(join(nested, 'SKILL.md'), 'utf8'), '技能规矩')
    assert.equal(git(nested, 'for-each-ref', 'refs/heads'), '')
    assert.equal(head(content.root), before)
})

test('嵌套仓库提交失败只退回未提交的入库文件，保留已提交和忽略文件', async t => {
    const content = await preparedContent(t)
    const nested = await nestedRepository(content.root)
    await writeFile(join(nested, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const tracked = 'standing-memory.md'
    const untracked = 'workspace/ignored.md'
    await assert.rejects(content.write([
        { path: tracked, text: '已提交', baseHash: null },
        { path: ignoredPath, text: '应退回', baseHash: null },
        { path: untracked, text: '照常落盘', baseHash: null },
    ], writeOptions), /提交失败，文件已退回/)
    assert.equal(git(content.root, 'show', 'HEAD:' + tracked), '已提交')
    assert.equal(await readFile(join(content.root, untracked), 'utf8'), '照常落盘')
    await assert.rejects(access(join(nested, 'SKILL.md')), { code: 'ENOENT' })
    assert.equal(git(nested, 'ls-files', '--stage'), '')
})

test('提交失败就用原始字节退回、退暂存区；没有提交', async (t) => {
    const h = await makeHarness(t)
    const { content } = h.ctx.core
    const { hashes } = await content.write([{ path: 'personality.md', text: '人格 v1\r\n带 CRLF 的原字节', baseHash: null }], { message: '一', by: BY })
    const head = () => execFileSync('git', ['-C', content.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const before = head()
    await writeFile(join(content.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho hook-rejects >&2\nexit 1\n', { mode: 0o755 })
    await assert.rejects(content.write([{ path: 'personality.md', text: '人格 v2', baseHash: hashes['personality.md'] }], { message: '二', by: BY }), /提交失败，文件已退回/)
    assert.equal(hashOf(await readFile(join(content.root, 'personality.md'))), hashes['personality.md'], '原始字节退回，baseHash 还对得上')
    assert.equal(head(), before)
    assert.equal(execFileSync('git', ['-C', content.root, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim(), '', '暂存区退干净了')
})

test('没有 Git：照常写入，第一次报"内容库没有留痕"', async (t) => {
    const h = await makeHarness(t, { coreDeps: { git: 'git-that-does-not-exist' } })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const { content } = h.ctx.core
    const written = await content.write([{ path: 'a.md', text: '一', baseHash: null }], { message: '一', by: BY })
    assert.equal(written.commit, undefined)
    assert.deepEqual(written.untracked, ['a.md'])
    assert.equal((await content.read('a.md')).text, '一')
    await content.write([{ path: 'a.md', text: '二', baseHash: written.hashes['a.md'] }], { message: '二', by: BY })
    const untracked = reports.filter(entry => entry.kind === 'core/content-untracked')
    assert.equal(untracked.length, 1)
    assert.match(untracked[0].text, /找不到 Git/)
})

test('没有配置内容目录：内容库的调用都报错，启动时报一条', async (t) => {
    const h = await makeHarness(t, { coreConfig: { contentDirectory: '' } })
    await assert.rejects(h.ctx.core.content.read('a.md'), /没有配置内容目录/)
    assert.ok(h.warnings.some(line => line.includes('core/content-unavailable')))
})

test('工具以外改的、新放进来的文件：sweep 提交，写明是工具外改动；中文文件名写得清楚；忽略的不进；没有改动不提交', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'content-sweep-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const content = createContent({ root, starter: {} })
    await content.write([{ path: 'a.md', text: '原文', baseHash: null }], { message: '写一个', by: { kind: 'program', plugin: 'test' } })
    await writeFile(join(root, 'a.md'), '手改过')
    await writeFile(join(root, '交接整理.md'), '新放进来的模板')
    await writeFile(join(root, '后台思考.md.bak-20260301'), '备份')
    assert.deepEqual((await content.sweep()).paths.sort(), ['a.md', '交接整理.md'].sort())
    const subject = execFileSync('git', ['-C', root, 'log', '-1', '--format=%an|%s'], { encoding: 'utf8' }).trim()
    assert.match(subject, /^工具外改动\|工具外改动：/)
    assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '')
    assert.deepEqual((await content.sweep()).paths, [])
})
