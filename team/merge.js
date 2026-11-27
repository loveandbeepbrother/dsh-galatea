/**
 * team 的分支和合流（第 4 步）。
 *
 * - 每个成员一个长期工作树和分支 `role/<成员>`，放在仓库旁边的 `<仓库名>-worktrees/<成员>`。任务级的分支由成员自己管。
 * - 主线受保护：仓库装一个 `reference-transaction` 钩子，主线分支的更新一律拒绝，除非带着合流工具设的环境变量。
 *   这是程序卡住，不靠自觉。成员能用命令行删掉钩子，这条记进文件层隔离。
 * - 合流一次一个：成员把分支提交到看板的“待合流”（`fields.branch`，可选 `fields.task` 关联任务）。
 *   - 审核先 `prepare`：在临时工作树里把分支 rebase 到主线上，跑测试命令，交回 diff；
 *   - 审核看过之后 `apply`：合入（主线快进到准备好的那一版），或者退回并写明原因。
 *   - 标了要用户批准、还没批准的，合流项本身或它关联的任务，`prepare` 和 `apply` 都拒绝。
 * - 合入时主线必须还是准备时那一版，准备好的分支也没变过；变了就要重新准备。
 *
 * git 和测试命令都经 `run(command, args, { cwd, env, shell, timeout })` 跑，测试时换成真 git 跑临时仓库。
 *
 * @module @loveandbeepbrother/dsh-galatea-team/merge
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { ACL_PATH_ENV, worktreeAclCommand, worktreeWriters } from '@loveandbeepbrother/dsh-galatea/executor'
import { LedgerError } from './ledger.js'

export { ACL_PATH_ENV }

/**
 * 合流工具更新主线时设的环境变量。光有它不够：钩子还要它和仓库里的一次性口令文件对上才放行。口令每次合入现生成、
 * 合完就删，成员自己给 git 设这个变量过不去（只看变量是否非空的话，成员自己设一个就过了）。
 * 口令文件在仓库目录里，同一个系统用户在合入的那一两秒里读得到；彻底挡住要靠文件层隔离，记成已知限制。
 */
export const MERGE_ENV = 'GALATEA_TEAM_MERGE'
/** 一次性口令文件，放在仓库的公共 git 目录里。 */
export const TOKEN_FILE = 'galatea-merge-token'
/** 没配测试命令时，合流项里测试结论记的值。 */
export const NO_TEST = '没配测试'
const HOOK_MARK = '# galatea-team: main is protected'
const DIFF_CHARS = 30_000
const TEST_OUTPUT_CHARS = 4_000

/** 保护主线的钩子脚本。 */
export function hookScript(main, tokenPath) {
    const token = tokenPath.replace(/\\/g, '/')
    return [
        '#!/bin/sh',
        HOOK_MARK,
        '# 主线只能由合流审核经 team_merge_apply 合入；这个钩子由 team 包装上。',
        '[ "$1" = "prepared" ] || exit 0',
        `if [ -n "$${MERGE_ENV}" ] && [ -f "${token}" ] && [ "$${MERGE_ENV}" = "$(cat "${token}")" ]; then exit 0; fi`,
        'while read old new ref; do',
        `  if [ "$ref" = "refs/heads/${main}" ]; then echo "${main} 受保护：只能由合流审核用 team_merge_apply 合入" >&2; exit 1; fi`,
        'done',
        'exit 0',
        '',
    ].join('\n')
}

/** 默认的命令执行：不经 shell 跑 git；测试命令要 shell。失败时带上 stdout/stderr。 */
export function defaultRun(command, args, { cwd, env, shell = false, timeout = 600_000 } = {}) {
    return new Promise((resolvePromise) => {
        execFile(command, args, { cwd, env: { ...process.env, ...env }, shell, timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
            resolvePromise({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), killed: error?.killed === true })
        })
    })
}

export function createMerge({ ledger, run = defaultRun, now = Date.now, platform = process.platform, writers = worktreeWriters(ledger) }) {
    const git = async (cwd, args, env) => {
        const result = await run('git', args, { cwd, env })
        return result
    }
    const must = async (cwd, args, env) => {
        const result = await git(cwd, args, env)
        if (result.code !== 0) throw new LedgerError(`git ${args.join(' ')} 失败：${(result.stderr || result.stdout).trim().split('\n').slice(-3).join(' / ')}`)
        return result.stdout.trim()
    }
    const repoOf = (team) => {
        const repo = ledger.roster(team)?.repo
        if (repo === undefined) throw new LedgerError(`team ${team} 还没设代码仓库（中枢用 team_repo_set）`)
        return repo
    }
    /**
     * 工作树目录给当前用户完全控制：DSH 原生执行方的命令行沙箱要给工作目录授权，目录缺当前用户的完全控制就开不了可写沙箱，
     * 成员一步 git 都跑不了。加在工作树的上一级、可继承，已有的工作树一并补上。别的系统不用。
     * 成功返回 null，失败返回原因（不在这里抛，抛不抛由 setup 按名册里有没有原生执行方决定）。
     */
    async function ensureFullControl(dir) {
        if (platform !== 'win32') return null
        let release, block
        try { release = writers.begin(dir, 'team 工作树补权', { exclusive: true }) }
        catch (error) { block = error.message }
        try {
            // 正在忙时仍允许已有权限的快路径；脚本在真正补权的分支才消费 block。
            const result = await run(...worktreeAclCommand(dir, { block }))
            const out = result.stdout.trim()
            if (result.code === 0 && out === 'allowed') return null
            const why = out.startsWith('error:') ? out.slice('error:'.length).trim() : (result.stderr || out).trim().split('\n')[0]
            return why || '不明'
        } finally { release?.() }
    }
    const scratch = repo => join(repo.worktrees, '_merge')
    const scratchBranch = id => `galatea-merge/${id}`

    /**
     * 设仓库：核对是 git 仓库、主线检出在这里；装保护钩子；给名册里每个成员建工作树和分支（已有的不动）。
     * @returns 设好的仓库和每个成员工作树的情况。
     */
    async function setup(team, { path, main = 'main', test = null }, by) {
        if (!isAbsolute(String(path ?? ''))) throw new LedgerError('path 要是绝对路径')
        const root = resolve(path)
        const top = await must(root, ['rev-parse', '--show-toplevel'])
        if (resolve(top) !== root) throw new LedgerError(`${root} 不是仓库根（根在 ${top}）`)
        const head = await must(root, ['symbolic-ref', '--short', 'HEAD'])
        if (head !== main) throw new LedgerError(`${root} 现在检出的是 ${head}，要检出主线 ${main}`)
        const common = resolve(root, await must(root, ['rev-parse', '--git-common-dir']))
        // 先把工作树目录的权限弄好：有原生执行方的成员时，做不到就报错，钩子不装、什么都不登记；没有就记警告照常设。
        const worktrees = join(dirname(root), `${basename(root)}-worktrees`)
        await mkdir(worktrees, { recursive: true })
        const needsSandbox = Object.values(ledger.roster(team)?.members ?? {}).some(member => member.runner === 'native')
        const warnings = []
        const aclFailure = await ensureFullControl(worktrees)
        if (aclFailure !== null) {
            if (needsSandbox) throw new LedgerError(`工作树目录 ${worktrees} 给不了当前用户完全控制（${aclFailure}）：成员在原生执行方上开不了可写的沙箱。仓库没设，先解决权限再设`)
            warnings.push(`工作树目录 ${worktrees} 给不了当前用户完全控制（${aclFailure}）；名册里没有原生执行方的成员，先照常设好；以后加原生成员要先解决权限再设一次`)
        }
        const hookPath = join(common, 'hooks', 'reference-transaction')
        const existing = await readFile(hookPath, 'utf8').catch(() => null)
        if (existing !== null && !existing.includes(HOOK_MARK)) throw new LedgerError(`${hookPath} 已经有别的钩子，没覆盖；请先合并或挪走`)
        await mkdir(dirname(hookPath), { recursive: true })
        await writeFile(hookPath, hookScript(main, join(common, TOKEN_FILE)), { encoding: 'utf8', mode: 0o755 })
        const record = await ledger.setRepo(team, { path: root, main, test: test === '' ? null : test, worktrees }, by)
        const members = {}
        for (const member of Object.keys(record.members)) {
            const dir = join(worktrees, member)
            const branch = `role/${member}`
            const listed = await must(root, ['worktree', 'list', '--porcelain'])
            if (listed.split('\n').some(line => line.startsWith('worktree ') && resolve(line.slice('worktree '.length)) === resolve(dir))) {
                members[member] = { dir, branch, created: false }
                continue
            }
            const exists = (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0
            await must(root, exists ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, main])
            members[member] = { dir, branch, created: true }
        }
        return { repo: record.repo, members, warnings }
    }

    /** 合流前的卡口：批准门、只能一个在准备。 */
    function gateItem(team, item) {
        if (item === null) throw new LedgerError('没有这一项')
        if (item.block !== 'merge') throw new LedgerError(`${item.id} 不在待合流`)
        if (['done', 'closed'].includes(item.status)) throw new LedgerError(`${item.id} 已经是 ${item.status}`)
        if (item.needsApproval && !item.approved) throw new LedgerError(`${item.id} 标了要用户批准，他还没批，不能合回主线`)
        const linked = item.fields.task ? ledger.item(team, item.fields.task) : null
        if (item.fields.task && linked === null) throw new LedgerError(`${item.id} 关联的任务 ${item.fields.task} 不存在`)
        if (linked?.needsApproval && !linked.approved) throw new LedgerError(`${item.id} 关联的任务 ${linked.id} 标了要用户批准，他还没批，不能合回主线`)
        if (String(item.fields.branch ?? '').trim() === '') throw new LedgerError(`${item.id} 没写要合的分支（fields.branch）`)
    }

    async function clearScratch(repo, id) {
        const dir = scratch(repo)
        await git(repo.path, ['worktree', 'remove', '--force', dir])
        await rm(dir, { recursive: true, force: true })
        await git(repo.path, ['worktree', 'prune'])
        if (id !== undefined) await git(repo.path, ['branch', '-D', scratchBranch(id)])
    }

    /** 准备：rebase 到主线、跑测试、交回 diff。结果记进这一项的 fields。 */
    async function prepare(team, id, by) {
        const repo = repoOf(team)
        const item = ledger.item(team, id)
        gateItem(team, item)
        const busy = ledger.items(team, { block: 'merge' }).find(other => other.id !== id && other.fields.preparedSha && !['done', 'closed'].includes(other.status))
        if (busy !== undefined) throw new LedgerError(`一次只合一个：${busy.id} 已经准备好了，先合入或退回它`)
        const branch = item.fields.branch
        if ((await git(repo.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code !== 0) throw new LedgerError(`没有分支 ${branch}`)
        const mainSha = await must(repo.path, ['rev-parse', repo.main])
        await clearScratch(repo, id)
        await mkdir(repo.worktrees, { recursive: true })
        const dir = scratch(repo)
        await must(repo.path, ['worktree', 'add', '-B', scratchBranch(id), dir, branch])
        const rebased = await git(dir, ['rebase', repo.main])
        if (rebased.code !== 0) {
            await git(dir, ['rebase', '--abort'])
            await clearScratch(repo, id)
            const latest = ledger.item(team, id)
            await ledger.update(team, id, latest.revision, { fields: { preparedSha: '', preparedMain: '', lastPrepare: `rebase 到 ${repo.main} 有冲突，没准备好` } }, by, { internal: true })
            return { ok: false, conflict: true, detail: (rebased.stderr || rebased.stdout).trim().split('\n').slice(-12).join('\n') }
        }
        const sha = await must(dir, ['rev-parse', 'HEAD'])
        // 没配测试命令时写明“没配测试”，不记成通过（看的人会以为测过了）。
        let test = { ran: false, passed: null, output: '', note: '没配测试' }
        if (repo.test !== null) {
            const release = writers.begin(dir, `team ${team} 合流测试 ${id}`)
            const result = await run(repo.test, [], { cwd: dir, shell: true, timeout: 30 * 60_000 })
            // execFile 超时只确认 shell 被杀，不能确认孙进程也退出；留到 Host 重启。
            if (!result.killed) release()
            const output = `${result.stdout}\n${result.stderr}`.trim()
            test = { ran: true, passed: result.code === 0, output: output.slice(-TEST_OUTPUT_CHARS), ...(result.killed ? { timedOut: true } : {}) }
        }
        const stat = await must(dir, ['diff', '--stat', `${repo.main}...HEAD`])
        const diff = await must(dir, ['diff', `${repo.main}...HEAD`])
        const latest = ledger.item(team, id)
        await ledger.update(team, id, latest.revision, {
            fields: { preparedSha: sha, preparedMain: mainSha, testPassed: test.ran ? String(test.passed) : NO_TEST, lastPrepare: `${new Date(now()).toISOString()} 由 ${by} 准备` },
        }, by, { internal: true })
        return { ok: true, branch, rebasedSha: sha, main: mainSha, test, stat, diff: diff.length > DIFF_CHARS ? `${diff.slice(0, DIFF_CHARS)}\n…（diff 太长，截到 ${DIFF_CHARS} 字；完整的在 ${dir} 里看）` : diff }
    }

    /** 合入或退回。合入时主线快进到准备好的那一版。 */
    async function apply(team, id, { decision, reason = '' }, by) {
        const repo = repoOf(team)
        const item = ledger.item(team, id)
        gateItem(team, item)
        if (decision === 'reject') {
            if (String(reason).trim() === '') throw new LedgerError('退回要写明原因')
            await clearScratch(repo, id)
            const updated = await ledger.update(team, id, item.revision, { status: 'todo', fields: { preparedSha: '', preparedMain: '', rejected: String(reason).trim() } }, by, { internal: true })
            return { merged: false, item: updated }
        }
        if (decision !== 'merge') throw new LedgerError('decision 只能是 merge 或 reject')
        if (!item.fields.preparedSha) throw new LedgerError(`${id} 还没准备，先用 team_merge_prepare`)
        if (item.fields.testPassed === 'false') throw new LedgerError(`${id} 的测试没过，不能合入；修好后重新准备`)
        const mainSha = await must(repo.path, ['rev-parse', repo.main])
        if (mainSha !== item.fields.preparedMain) throw new LedgerError(`${repo.main} 在准备之后动过了，请重新准备`)
        const scratchSha = (await git(repo.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${scratchBranch(id)}`])).stdout.trim()
        if (scratchSha !== item.fields.preparedSha) throw new LedgerError('准备好的那一版变了，请重新准备')
        const head = await must(repo.path, ['symbolic-ref', '--short', 'HEAD'])
        if (head !== repo.main) throw new LedgerError(`${repo.path} 现在检出的不是 ${repo.main}`)
        const dirty = await must(repo.path, ['status', '--porcelain', '--untracked-files=no'])
        if (dirty !== '') throw new LedgerError(`${repo.path} 有没提交的改动，合不进去`)
        const common = resolve(repo.path, await must(repo.path, ['rev-parse', '--git-common-dir']))
        const tokenPath = join(common, TOKEN_FILE)
        const token = randomUUID()
        await writeFile(tokenPath, token, 'utf8')
        try {
            await must(repo.path, ['merge', '--ff-only', scratchBranch(id)], { [MERGE_ENV]: token })
        } finally {
            await rm(tokenPath, { force: true })
        }
        await clearScratch(repo, id)
        const updated = await ledger.update(team, id, item.revision, { status: 'done', fields: { mergedSha: item.fields.preparedSha, preparedSha: '', preparedMain: '' } }, by, { internal: true })
        return { merged: true, sha: updated.fields.mergedSha, item: updated }
    }

    const inScratch = operation => async (team, id, ...args) => {
        const repo = repoOf(team), label = `team ${team} 合流 ${id}`
        const releaseScratch = writers.begin(scratch(repo), label)
        let releaseRepo
        try {
            releaseRepo = writers.begin(repo.path, label)
            return await operation(team, id, ...args)
        } finally { releaseRepo?.(); releaseScratch() }
    }
    return { setup, prepare: inScratch(prepare), apply: inScratch(apply) }
}
