// @runs-on: both
/**
 * team 的分支和合流：用真 git 在临时目录里建仓库，验保护主线的钩子、成员工作树、准备（rebase、测试、diff）、合入、退回、
 * 批准门、主线在准备后动过、测试没过、冲突。例子都是编造的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MERGE_ENV, createLedger, createMerge } from '../index.js'
import { defaultRun, TOKEN_FILE } from '../merge.js'
import { ACL_BLOCK_ENV, worktreeWriters } from '@loveandbeepbrother/dsh-galatea/executor'

function memoryTables() {
    const tables = new Map()
    return (name) => {
        if (!tables.has(name)) {
            const rows = new Map()
            tables.set(name, {
                entries: () => [...rows],
                get: id => rows.get(id),
                put: async (id, value) => {
                    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`per-record key '${id}' is not path-safe`)
                    rows.set(id, structuredClone(value))
                },
                delete: async (id) => { rows.delete(id) },
            })
        }
        return tables.get(name)
    }
}

// git 提交要一个作者邮箱：拼出来，免得发版硬词扫描把它当成真邮箱。
const EMAIL = ['demo', 'example.invalid'].join('@')
const ENV = { GIT_AUTHOR_NAME: 'demo', GIT_AUTHOR_EMAIL: EMAIL, GIT_COMMITTER_NAME: 'demo', GIT_COMMITTER_EMAIL: EMAIL }
const git = (cwd, args, env = {}) => execFileSync('git', args, { cwd, env: { ...process.env, ...ENV, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const gitFails = (cwd, args) => {
    try {
        git(cwd, args)
        return null
    } catch (error) {
        return String(error.stderr ?? error.message)
    }
}

/** 照合流工具的做法更新主线：现写一次性口令文件，带着同一个口令跑 git，跑完删掉。 */
async function asMergeTool(repo, args) {
    const token = 'demo-token-' + Math.random().toString(36).slice(2)
    const file = join(repo, '.git', TOKEN_FILE)
    await writeFile(file, token)
    try {
        git(repo, args, { [MERGE_ENV]: token })
    } finally {
        await rm(file, { force: true })
    }
}

const testNode = code => `"${process.execPath}" -e "${code}"`
async function setupRepo({ test: testCommand = testNode('process.exit(0)') } = {}) {
    const base = await mkdtemp(join(tmpdir(), 'team-merge-'))
    const repo = join(base, 'game')
    git(base, ['init', '-b', 'main', repo])
    await writeFile(join(repo, 'README.md'), '示例游戏\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', '起点'])
    const ledger = createLedger(memoryTables(), { now: () => 1_000 })
    await ledger.setRoster('demo', { prod: { kind: 'producer', runner: 'native' }, code: { kind: 'lead', runner: 'native' }, review: { kind: 'reviewer', runner: 'native' } }, 'hub')
    const merge = createMerge({ ledger, run: (command, args, options) => import('../merge.js').then(m => m.defaultRun(command, args, { ...options, env: { ...ENV, ...options?.env } })) })
    const setup = await merge.setup('demo', { path: repo, main: 'main', test: testCommand }, 'hub')
    return { base, repo, ledger, merge, setup }
}

async function commitOn(dir, file, text, message) {
    await writeFile(join(dir, file), text)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-m', message])
    return git(dir, ['rev-parse', 'HEAD'])
}

test('设仓库：装保护主线的钩子，成员各有工作树和 role/ 分支；再设一次不动已有的', async () => {
    const { repo, merge, setup } = await setupRepo()
    assert.deepEqual(Object.keys(setup.members).sort(), ['code', 'prod', 'review'])
    assert.equal(setup.members.code.branch, 'role/code')
    assert.ok(existsSync(join(setup.members.code.dir, 'README.md')))
    assert.match(await readFile(join(repo, '.git', 'hooks', 'reference-transaction'), 'utf8'), /main is protected/)
    const again = await merge.setup('demo', { path: repo, main: 'main', test: null }, 'hub')
    assert.equal(again.members.code.created, false)
    // 主线受保护：直接在主线上提交、从成员工作树改主线，都被钩子挡住。
    assert.match(gitFails(repo, ['commit', '--allow-empty', '-m', '偷偷提交']) ?? '', /受保护/)
    assert.match(gitFails(setup.members.code.dir, ['branch', '-f', 'main', 'role/code']) ?? '', /受保护|cannot force update the branch/)
    // 光设环境变量过不去：要和一次性口令文件对上。
    assert.match((() => { try { git(repo, ['commit', '--allow-empty', '-m', '自己设变量'], { [MERGE_ENV]: '1' }); return '' } catch (error) { return String(error.stderr) } })(), /受保护/)
    await asMergeTool(repo, ['commit', '--allow-empty', '-m', '合流工具提交'])
})

test('设仓库：不是仓库根、主线没检出、已有别的钩子都报错', async () => {
    const { repo, ledger } = await setupRepo()
    const merge = createMerge({ ledger })
    await assert.rejects(merge.setup('demo', { path: join(repo, 'sub'), main: 'main' }, 'hub'), /失败|不是仓库根/)
    await assert.rejects(merge.setup('demo', { path: repo, main: 'trunk' }, 'hub'), /要检出主线 trunk/)
    await writeFile(join(repo, '.git', 'hooks', 'reference-transaction'), '#!/bin/sh\nexit 0\n')
    await assert.rejects(merge.setup('demo', { path: repo, main: 'main' }, 'hub'), /已经有别的钩子/)
})

test('设仓库：Windows 上先给工作树目录当前用户完全控制；给不了就报错，钩子不装、仓库不登记、工作树不建', async () => {
    // 一个还没设过的仓库（setupRepo 会顺手设好，这里不用它）。
    const base = await mkdtemp(join(tmpdir(), 'team-acl-'))
    const repo = join(base, 'game')
    git(base, ['init', '-b', 'main', repo])
    await writeFile(join(repo, 'README.md'), '示例游戏\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', '起点'])
    const ledger = createLedger(memoryTables(), { now: () => 1_000 })
    await ledger.setRoster('demo', { prod: { kind: 'producer', runner: 'native' }, code: { kind: 'lead', runner: 'native' } }, 'hub')
    const calls = []
    const real = (await import('../merge.js')).defaultRun
    const run = (command, args, options) => {
        if (command === 'powershell.exe') {
            calls.push(options.env.GALATEA_TEAM_ACL_PATH)
            return Promise.resolve({ code: 0, stdout: 'error:拒绝访问\r\n', stderr: '' })
        }
        return real(command, args, { ...options, env: { ...ENV, ...options?.env } })
    }
    const merge = createMerge({ ledger, run, platform: 'win32' })
    await assert.rejects(merge.setup('demo', { path: repo, main: 'main' }, 'hub'), /工作树目录 .*game-worktrees 给不了当前用户完全控制（拒绝访问）/)
    assert.equal(calls.length, 1)
    assert.match(calls[0], /game-worktrees$/, '加在工作树的上一级，已有的工作树一并继承')
    assert.equal(existsSync(join(repo, '.git', 'hooks', 'reference-transaction')), false, '钩子不装')
    assert.equal(ledger.roster('demo').repo, undefined, '仓库不登记')
    assert.equal(existsSync(join(repo, '..', 'game-worktrees', 'code')), false, '工作树不建')
    // 给得了：照常设好。
    const granted = createMerge({ ledger, run: (command, args, options) => (command === 'powershell.exe' ? Promise.resolve({ code: 0, stdout: 'allowed\r\n', stderr: '' }) : run(command, args, options)), platform: 'win32' })
    const done = await granted.setup('demo', { path: repo, main: 'main' }, 'hub')
    assert.equal(done.members.code.created, true)
    assert.deepEqual(done.warnings, [])
})

test('设仓库：名册里全是 agent-sdk 成员，给不了授权只记警告，照常设好', async () => {
    // 一个还没设过的仓库（setupRepo 会顺手设好，这里不用它）。
    const base = await mkdtemp(join(tmpdir(), 'team-acl-sdk-'))
    const repo = join(base, 'game')
    git(base, ['init', '-b', 'main', repo])
    await writeFile(join(repo, 'README.md'), '示例游戏\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', '起点'])
    const ledger = createLedger(memoryTables(), { now: () => 1_000 })
    await ledger.setRoster('demo', { prod: { kind: 'producer', runner: 'agent-sdk' }, code: { kind: 'lead', runner: 'agent-sdk' } }, 'hub')
    const real = (await import('../merge.js')).defaultRun
    const run = (command, args, options) => {
        if (command === 'powershell.exe') {
            return Promise.resolve({ code: 0, stdout: 'error:拒绝访问\r\n', stderr: '' })
        }
        return real(command, args, { ...options, env: { ...ENV, ...options?.env } })
    }
    const merge = createMerge({ ledger, run, platform: 'win32' })
    const done = await merge.setup('demo', { path: repo, main: 'main' }, 'hub')
    assert.equal(done.warnings.length, 1)
    assert.match(done.warnings[0], /拒绝访问/)
    assert.equal(done.members.code.created, true)
    assert.ok(ledger.roster('demo').repo, '仓库已登记')
})

test('team 补权与合流准备互斥，忙时报告写入者，完成后再放行', { timeout: 30000 }, async t => {
    const { base, repo, setup, ledger } = await setupRepo({ test: 'development_fake_merge_test' })
    t.after(() => rm(base, { recursive: true, force: true }))
    const writers = worktreeWriters(ledger)
    const entering = Promise.withResolvers(), testEnds = Promise.withResolvers()
    const aclEntering = Promise.withResolvers(), aclEnds = Promise.withResolvers()
    let pauseAcl = false, hasAcl = false
    const merge = createMerge({ ledger, writers, platform: 'win32', run(command, args, options) {
        if (command === 'powershell.exe') {
            const block = options.env[ACL_BLOCK_ENV]
            if (!hasAcl && block) return { code: 0, stdout: `error:${block}`, stderr: '' }
            if (pauseAcl) { aclEntering.resolve(); return aclEnds.promise }
            return { code: 0, stdout: 'allowed', stderr: '' }
        }
        if (command === 'development_fake_merge_test') { entering.resolve(); return testEnds.promise }
        return defaultRun(command, args, { ...options, env: { ...ENV, ...options?.env } })
    } })
    await commitOn(setup.members.code.dir, 'change.txt', 'development_fake', '示例改动')
    const item = await ledger.create('demo', { block: 'merge', title: '示例', fields: { branch: 'role/code' } }, 'code')
    const args = { path: repo, test: 'development_fake_merge_test' }
    const prep = merge.prepare('demo', item.id, 'review')
    await entering.promise
    try {
        await assert.rejects(merge.setup('demo', args, 'hub'), /写入者：team demo 合流.*merge-1/)
        assert.match(writers.conflict(join(setup.repo.worktrees, '_merge'), { exclusive: true }), /合流.*merge-1/)
        hasAcl = true
        // 用快路径替身：冲突只拒绝可能传播的分支。
        assert.deepEqual((await merge.setup('demo', args, 'hub')).warnings, [])
    } finally { testEnds.resolve({ code: 0, stdout: '', stderr: '' }); await prep }
    hasAcl = false; pauseAcl = true
    const grant = merge.setup('demo', args, 'hub')
    await aclEntering.promise
    try {
        await assert.rejects(merge.prepare('demo', item.id, 'review'), /写入者：team 工作树补权/)
        assert.match(writers.conflict(setup.members.code.dir, { exclusive: true }), /team 工作树补权/)
    } finally { aclEnds.resolve({ code: 0, stdout: 'allowed', stderr: '' }); await grant }
    assert.equal((await merge.prepare('demo', item.id, 'review')).test.passed, true)
})

test('合流同时占用主仓和 _merge，快进结束后释放', { timeout: 30000 }, async t => {
    const { base, repo, setup, ledger, merge: existing } = await setupRepo({ test: null })
    t.after(() => rm(base, { recursive: true, force: true }))
    const writers = worktreeWriters(ledger), scratch = join(setup.repo.worktrees, '_merge')
    const entering = Promise.withResolvers(), finish = Promise.withResolvers()
    let pause = false
    const merge = createMerge({ ledger, writers, async run(command, args, options) {
        if (pause && command === 'git' && args[0] === 'merge' && args[1] === '--ff-only') { entering.resolve(); await finish.promise }
        return defaultRun(command, args, { ...options, env: { ...ENV, ...options?.env } })
    } })
    await commitOn(setup.members.code.dir, 'change.txt', 'development_fake', '示例改动')
    const item = await ledger.create('demo', { block: 'merge', title: '示例', fields: { branch: 'role/code' } }, 'code')
    assert.equal((await existing.prepare('demo', item.id, 'review')).ok, true)
    const apply = () => merge.apply('demo', item.id, { decision: 'merge' }, 'review')
    const freeRepo = writers.begin(repo, 'development_fake_repo_writer', { exclusive: true })
    try { await assert.rejects(apply(), /development_fake_repo_writer/) }
    finally { freeRepo() }
    assert.equal(writers.conflict(scratch, { exclusive: true }), null)

    pause = true
    const applied = apply()
    try {
        await Promise.race([entering.promise, applied])
        assert.match(writers.conflict(repo, { exclusive: true }), /合流/)
        assert.match(writers.conflict(scratch, { exclusive: true }), /合流/)
    } finally { finish.resolve(); await applied }
    assert.equal((await applied).merged, true)
    for (const path of [repo, scratch]) assert.equal(writers.conflict(path, { exclusive: true }), null)
})

test('合流：准备时 rebase 到主线、跑测试、交回 diff；合入后主线就是准备好的那一版，临时工作树清掉', async () => {
    const { repo, ledger, merge, setup } = await setupRepo()
    await commitOn(setup.members.code.dir, 'combat.txt', '伤害 = 攻击 - 防御\n', '伤害公式')
    const item = await ledger.create('demo', { block: 'merge', title: '伤害公式', fields: { branch: 'role/code' } }, 'code')
    const prepared = await merge.prepare('demo', item.id, 'review')
    assert.equal(prepared.ok, true)
    assert.equal(prepared.test.ran, true)
    assert.equal(prepared.test.passed, true)
    assert.match(prepared.stat, /combat\.txt/)
    assert.match(prepared.diff, /\+伤害 = 攻击 - 防御/)
    const applied = await merge.apply('demo', item.id, { decision: 'merge' }, 'review')
    assert.equal(applied.merged, true)
    assert.equal(git(repo, ['rev-parse', 'main']), prepared.rebasedSha)
    assert.equal((await readFile(join(repo, 'combat.txt'), 'utf8')).replace(/\r\n/g, '\n'), '伤害 = 攻击 - 防御\n', '主线的工作树也跟着更新了（Windows 上 git 可能换成 CRLF）')
    assert.equal(ledger.item('demo', item.id).status, 'done')
    assert.ok(!existsSync(join(setup.repo?.worktrees ?? join(repo, '..', 'game-worktrees'), '_merge')))
})

test('合流：标了要用户批准没批的（本身或关联的任务）准备和合入都拒绝；一次只准备一个', async () => {
    const { ledger, merge, setup } = await setupRepo()
    await commitOn(setup.members.code.dir, 'combat.txt', '暴击 3 倍\n', '暴击倍率')
    const task = await ledger.create('demo', { block: 'task', title: '暴击倍率', owner: 'code', needsApproval: true }, 'prod')
    const item = await ledger.create('demo', { block: 'merge', title: '暴击倍率', fields: { branch: 'role/code', task: task.id } }, 'code')
    await assert.rejects(merge.prepare('demo', item.id, 'review'), /关联的任务 task-1 标了要用户批准/)
    await ledger.approve('demo', task.id, { quote: '可以', source: '示例出处' }, 'hub')
    assert.equal((await merge.prepare('demo', item.id, 'review')).ok, true)
    const other = await ledger.create('demo', { block: 'merge', title: '另一个', fields: { branch: 'role/prod' } }, 'prod')
    await assert.rejects(merge.prepare('demo', other.id, 'review'), /一次只合一个/)
    const flagged = await ledger.create('demo', { block: 'merge', title: '要批准的', fields: { branch: 'role/prod' }, needsApproval: true }, 'prod')
    await assert.rejects(merge.apply('demo', flagged.id, { decision: 'merge' }, 'review'), /标了要用户批准/)
})

test('合流：准备之后主线动过、测试没过都不能合入；退回要写原因，清掉准备的结果', async () => {
    const { repo, ledger, merge, setup } = await setupRepo()
    await commitOn(setup.members.code.dir, 'a.txt', '一\n', '改一')
    const item = await ledger.create('demo', { block: 'merge', title: '改一', fields: { branch: 'role/code' } }, 'code')
    await merge.prepare('demo', item.id, 'review')
    await asMergeTool(repo, ['commit', '--allow-empty', '-m', '别的合入'])
    await assert.rejects(merge.apply('demo', item.id, { decision: 'merge' }, 'review'), /准备之后动过了/)
    await assert.rejects(merge.apply('demo', item.id, { decision: 'reject' }, 'review'), /写明原因/)
    const rejected = await merge.apply('demo', item.id, { decision: 'reject', reason: '先等主线的改动' }, 'review')
    assert.equal(rejected.merged, false)
    assert.equal(rejected.item.status, 'todo')
    assert.equal(rejected.item.fields.preparedSha, '')

    const failing = await setupRepo({ test: testNode('process.exit(3)') })
    await commitOn(failing.setup.members.code.dir, 'b.txt', '二\n', '改二')
    const bad = await failing.ledger.create('demo', { block: 'merge', title: '改二', fields: { branch: 'role/code' } }, 'code')
    const prepared = await failing.merge.prepare('demo', bad.id, 'review')
    assert.equal(prepared.test.passed, false)
    await assert.rejects(failing.merge.apply('demo', bad.id, { decision: 'merge' }, 'review'), /测试没过/)
})

test('合流：rebase 有冲突就交回冲突，不留临时工作树', async () => {
    const { repo, ledger, merge, setup } = await setupRepo()
    await commitOn(setup.members.code.dir, 'README.md', '成员改的\n', '成员改说明')
    await writeFile(join(repo, 'README.md'), '主线改的\n')
    git(repo, ['add', '.'])
    await asMergeTool(repo, ['commit', '-m', '主线改说明'])
    const item = await ledger.create('demo', { block: 'merge', title: '改说明', fields: { branch: 'role/code' } }, 'code')
    const prepared = await merge.prepare('demo', item.id, 'review')
    assert.equal(prepared.ok, false)
    assert.equal(prepared.conflict, true)
    assert.match(ledger.item('demo', item.id).fields.lastPrepare, /冲突/)
    assert.ok(!existsSync(join(repo, '..', 'game-worktrees', '_merge')))
})

test('合流字段只能由合流工具写：负责人改不了测试结论', async () => {
    const { ledger } = await setupRepo()
    const item = await ledger.create('demo', { block: 'merge', title: '改一', owner: 'code', fields: { branch: 'role/code' } }, 'code')
    await assert.rejects(ledger.update('demo', item.id, item.revision, { fields: { testPassed: 'true' } }, 'code'), /只能由程序写/)
    await assert.rejects(ledger.update('demo', item.id, item.revision, { fields: { preparedSha: 'abc' } }, 'code'), /只能由程序写/)
    const ok = await ledger.update('demo', item.id, item.revision, { fields: { note: '普通字段照常能改' } }, 'code')
    assert.equal(ok.fields.note, '普通字段照常能改')
})

test('没配测试命令：合流项里写明“没配测试”，不记成通过，照常能合入', async () => {
    const { ledger, merge, setup } = await setupRepo({ test: null })
    await commitOn(setup.members.code.dir, 'c.txt', '三\n', '改三')
    const item = await ledger.create('demo', { block: 'merge', title: '改三', fields: { branch: 'role/code' } }, 'code')
    const prepared = await merge.prepare('demo', item.id, 'review')
    assert.deepEqual({ ran: prepared.test.ran, passed: prepared.test.passed, note: prepared.test.note }, { ran: false, passed: null, note: '没配测试' })
    assert.equal(ledger.item('demo', item.id).fields.testPassed, '没配测试')
    assert.equal((await merge.apply('demo', item.id, { decision: 'merge' }, 'review')).merged, true)
})
