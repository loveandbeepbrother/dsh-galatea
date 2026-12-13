import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import test from 'node:test'

import { agyTool } from '../../cli/agy/tools.js'
import { toolOf as nativeTool } from '../core/native-tools.js'
import { diffOf } from '../rule-review/diff.js'
import { fileTarget, manualGate, simulate } from '../rule-review/file-tools.js'
import { canonicalPath, createMatcher } from '../rule-review/match.js'

function tempRoot(t) {
    const base = realpathSync.native(tmpdir())
    const root = mkdtempSync(join(base, 'galatea-rule-match-'))
    t.after(() => {
        assert.equal(dirname(root), base)
        rmSync(root, { recursive: true, force: true })
    })
    return root
}

function claude(name, input) {
    return { name, input, target: input.file_path ?? input.notebook_path }
}

test('规则按会话目录匹配，支持 * 和 **，不可免审的提示词优先', t => {
    const root = tempRoot(t)
    const common = { id: 'team-common', paths: ['teams/_common/**'] }
    const member = { id: 'member', paths: ['teams/*/*/standing.md'] }
    const skills = { id: 'skills', paths: ['workspace/*skill*/**', 'workspace/**/SKILL.md'] }
    const match = createMatcher([common, member, skills], 'teams/_common/review-prompt.md', root)

    const hit = match('member/../member/standing.md', join(root, 'teams', 'x'))
    assert.deepEqual(hit, { path: canonicalPath(join(root, 'teams', 'x', 'member', 'standing.md')), rule: member })
    assert.equal(match('teams/x/y/z/standing.md', root), null)
    assert.equal(match('teams/x/standing.md', root), null)
    assert.equal(match('workspace/SKILL.md', root).rule, skills)
    assert.equal(match('workspace/sub/nested/SKILL.md', root).rule, skills)
    assert.equal(match('workspace/team-skills-dir/nested/guide.md', root).rule, skills)
    assert.equal(match('workspace/team-skills-dir-old.md', root), null)
    assert.equal(match('teams/_common-extra/rules.md', root), null)
    assert.equal(match('teams/_common/guide.md', root).rule, common)
    const prompt = match('review-prompt.md', join(root, 'teams', '_common'))
    assert.equal(prompt.rule.id, 'rule-review-prompt')
    assert.equal(prompt.rule.exemptSmallDiff, false)

    if (process.platform === 'win32') {
        const absolute = join(root, 'TEAMS', '_COMMON', 'review-PROMPT.md')
        assert.equal(match(absolute.replaceAll('\\', '/'), root).path, prompt.path)
        assert.equal(match(`\\\\?\\${absolute}`, root).path, prompt.path)
    }
})

test('仓级规矩按文件名和目录边界匹配，静态规则和评审提示词优先', t => {
    const root = tempRoot(t)
    const staticRule = { id: 'static', paths: ['novels/book1/AGENTS.md'], exemptSmallDiff: false }
    const match = createMatcher([staticRule], 'novels/CLAUDE.md', root, ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'])
    const projectRoots = ['novels/book1', 'book-worktrees'].map(path => canonicalPath(path, root))
    const hit = path => match(path, root, { projectRoots })
    for (const path of ['novels/AGENTS.md', 'novels/book1/CLAUDE.md', 'novels/book1/nested/GeMiNi.Md',
        'book-worktrees/member/AGENTS.md']) {
        assert.equal(hit(path).rule.id, 'project-instruction-files', path)
        assert.equal(hit(path).rule.exemptSmallDiff, true, path)
    }
    for (const path of ['novels/book10/AGENTS.md', 'book-worktrees-old/AGENTS.md', 'novels/book1/GEMINI.md.bak',
        'novels/book1/node_modules/dependency/AGENTS.md', 'novels/book1/.git/hooks/CLAUDE.md',
        join(parse(root).root, 'CLAUDE.md')]) {
        assert.equal(hit(path), null, path)
    }
    assert.equal(hit('novels/book1/AGENTS.md').rule, staticRule)
    assert.equal(hit('novels/CLAUDE.md').rule.id, 'rule-review-prompt')
    assert.equal(hit('novels/CLAUDE.md').rule.exemptSmallDiff, false)
})

test('目录联接或符号链接指向受保护目录时，已有文件和待创建的后代都命中', t => {
    const root = tempRoot(t)
    const actual = join(root, 'actual')
    mkdirSync(actual)
    writeFileSync(join(actual, 'old.md'), '规矩')
    symlinkSync(actual, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    const rule = { id: 'linked-rules', paths: ['alias/**'] }
    const match = createMatcher([rule], 'prompt.md', root)

    const old = match('alias/old.md', root)
    assert.deepEqual(old, { path: canonicalPath(join(actual, 'old.md')), rule })
    assert.equal(match('actual/old.md', root).path, old.path)
    assert.equal(match('alias/new-parent/new.md', root).path, canonicalPath('new-parent/new.md', actual))

    mkdirSync(join(root, 'teams'))
    symlinkSync(actual, join(root, 'teams', 'alpha'), process.platform === 'win32' ? 'junction' : 'dir')
    const wildcard = createMatcher([{ id: 'team', paths: ['teams/*/old.md'] }], 'prompt.md', root)
    assert.equal(wildcard('teams/alpha/old.md', root).path, old.path)
})

test('Claude、native、agy 适配后的写工具使用各自的路径和正文参数', () => {
    const sdk = claude('Write', { file_path: 'rule.md', content: '新版规则' })
    const native = nativeTool({ name: 'write', arguments: { file_path: 'rule.md', content: '新版规则' } })
    const cli = agyTool('write_file', { Path: 'rule.md', Content: '新版规则' })
    for (const tool of [sdk, native, cli]) {
        assert.equal(fileTarget(tool), 'rule.md')
        assert.equal(simulate(tool, '旧版规则'), '新版规则')
    }
    assert.equal(fileTarget(claude('NotebookEdit', { notebook_path: 'demo.ipynb' })), 'demo.ipynb')
    assert.equal(fileTarget(nativeTool({ name: 'read', arguments: { file_path: 'rule.md' } })), undefined)
    assert.equal(fileTarget(agyTool('read_file', { Path: 'rule.md' })), undefined)
    assert.equal(fileTarget({ name: 'apply_patch', target: 'rule.md' }), undefined)
    assert.equal(simulate(claude('Write', { file_path: 'rule.md', content: '规则' }), '\uFEFF原文'), '\uFEFF规则')
    assert.equal(simulate(nativeTool({ name: 'write', arguments: { file_path: 'rule.md', content: '' } }), '规则'), '')
    assert.throws(() => simulate(agyTool('write_file', { Path: 'rule.md' }), '规则'), /Content/)
})

test('单次替换按工具规则处理歧义、全替换、换行和字面替换值', () => {
    const native = (old_string, new_string, replace_all) => nativeTool({ name: 'edit', arguments: {
        file_path: 'rule.md', old_string, new_string, replace_all,
    } })
    assert.equal(fileTarget(native('a', 'b')), 'rule.md')
    assert.throws(() => simulate(native('旧', '新'), '旧旧'), /多处匹配/)
    assert.throws(() => simulate(native('错', '新'), '旧'), /找不到/)
    assert.throws(() => simulate(native('', '新'), '旧'), /非空/)
    assert.equal(simulate(native('旧', '$&', true), '旧旧'), '$&$&')
    assert.equal(simulate(native('旧\n', '新\n'), '旧\r\n规则\r\n'), '新\r\n规则\r\n')
    assert.equal(simulate(native('旧', ''), '旧\n规则\n'), '\n规则\n')
    assert.equal(simulate(claude('Edit', { old_string: '旧', new_string: '' }), '旧\n规则\n'), '规则\n')
    assert.equal(simulate(claude('Edit', { old_string: '', new_string: '规则' }), ''), '规则')
    assert.throws(() => simulate(claude('Edit', { old_string: '', new_string: '规则' }), '原文'), /空白文件/)

    const cli = agyTool('edit_file', { Path: 'rule.md', Target: '旧', Replacement: '新', AllowMultiple: true })
    assert.equal(fileTarget(cli), 'rule.md')
    assert.equal(simulate(cli, '旧旧'), '新新')
    assert.throws(() => simulate(agyTool('edit_file', { Path: 'rule.md', Target: '旧', Replacement: '新' }), '旧旧'), /多处匹配/)
})

test('MultiEdit 和 agy 的 Edits 顺序模拟，在某项不明确时拒绝整批', () => {
    const first = { old_string: '甲', new_string: '新甲' }
    const second = { old_string: '乙', new_string: '新乙' }
    const claudeBatch = edits => claude('MultiEdit', { file_path: 'rule.md', edits })
    assert.equal(simulate(claudeBatch([first, second]), '甲与乙'), '新甲与新乙')
    assert.throws(() => simulate(claudeBatch([first, second]), '甲与丙'), /找不到/)
    assert.throws(() => simulate(claudeBatch([first, { old_string: '新甲', new_string: '新新甲' }]), '甲与乙'), /前一项/)

    const agyBatch = Edits => agyTool('edit_file', { Path: 'rule.md', Edits })
    const left = { Target: '甲', Replacement: '新甲' }
    assert.equal(simulate(agyBatch([left, { Target: '新甲和', Replacement: '旧甲和' }]), '甲和乙'), '旧甲和乙')
    assert.throws(() => simulate(agyBatch([left, { Target: '丙', Replacement: '新丙' }]), '甲与乙'), /找不到/)
})

test('NotebookEdit 处理替换、代码输出清空、老格式插入及删除', () => {
    const notebook = JSON.stringify({ nbformat: 4, nbformat_minor: 4, cells: [
        { id: 'first', cell_type: 'code', source: ['old\n'], outputs: [{ text: ['old'] }], execution_count: 1 },
        { cell_type: 'markdown', source: 'before' },
    ] }, null, 1)
    const edit = input => simulate(claude('NotebookEdit', { notebook_path: 'rules.ipynb', ...input }), notebook)
    const replaced = JSON.parse(edit({ cell_id: 'first', new_source: 'fresh' }))
    assert.deepEqual(replaced.cells[0], { id: 'first', cell_type: 'code', source: 'fresh', outputs: [], execution_count: null })
    const deleted = JSON.parse(edit({ cell_id: 'cell-1', new_source: '', edit_mode: 'delete' }))
    assert.equal(deleted.cells.length, 1)
    const inserted = JSON.parse(edit({ cell_id: 'first', cell_type: 'markdown', new_source: 'more', edit_mode: 'insert' }))
    assert.deepEqual(inserted.cells[1], { cell_type: 'markdown', source: 'more', metadata: {} })
    assert.throws(() => edit({ cell_id: 'missing', new_source: 'fresh' }), /找不到/)
})

test('NotebookEdit 新版插入有稳定的候选 ID，最小单元格也超过默认免审阈值', () => {
    const before = JSON.stringify({ nbformat: 4, nbformat_minor: 5, cells: [] }, null, 1)
    const tool = claude('NotebookEdit', { notebook_path: 'rules.ipynb', cell_type: 'markdown', new_source: '', edit_mode: 'insert' })
    const after = simulate(tool, before)
    assert.equal(after, simulate(tool, before))
    assert.match(JSON.parse(after).cells[0].id, /^[0-9a-f]{8}$/)
    assert.ok(diffOf(before, after, 'rules.ipynb').changedChars > 30)
})

test('补丁头检查目标与重命名目的地，读操作及未受保护的补丁放行', t => {
    const root = tempRoot(t)
    const match = createMatcher([{ id: 'rules', paths: ['rules/AGENTS.md'] }], 'prompt.md', root)
    const gate = patch => manualGate(nativeTool({ name: 'apply_patch', arguments: { input: patch } }), root, match)
    for (const action of ['Add File', 'Update File', 'Delete File']) {
        assert.equal(gate(`*** Begin Patch\n*** ${action}: rules/AGENTS.md\n*** End Patch`), true)
    }
    assert.equal(gate('*** Begin Patch\r\n*** Update File: other.md\r\n*** Move to: rules/AGENTS.md\r\n*** End Patch\r\n'), true)
    assert.equal(gate('*** Begin Patch\n*** Add File: other.md\n+*** Update File: rules/AGENTS.md\n*** End Patch'), false)
})

test('显式写、删、重命名和重定向命中规则，各执行方只读查看放行', t => {
    const root = tempRoot(t)
    const match = createMatcher([{ id: 'rules', paths: ['AGENTS.md', 'rule dir/guide.md'] }], 'prompt.md', root)
    const examples = [
        [claude('Bash', { command: 'sed -Ei s/旧/新/ AGENTS.md' }), true],
        [claude('Bash', { command: `python -c "from pathlib import Path; Path('AGENTS.md').write_text('新')"` }), true],
        [claude('PowerShell', { command: `Set-Content -LiteralPath 'rule dir/guide.md' -Value 新` }), true],
        [claude('PowerShell', { command: `[IO.File]::WriteAllText('AGENTS.md','新')` }), true],
        [nativeTool({ name: 'pwsh', arguments: { command: `Rename-Item -LiteralPath 'rule dir/guide.md' -NewName other.md` } }), true],
        [nativeTool({ name: 'bash', arguments: { command: 'printf 新 >> ./AGENTS.md' } }), true],
        [nativeTool({ name: 'bash', arguments: { command: 'printf 新 >| ./AGENTS.md' } }), true],
        [agyTool('run_command', { CommandLine: 'rm ./AGENTS.md' }), true],
        [agyTool('run_command', { CommandLine: 'cmd /c del "rule dir/guide.md"' }), true],
        [agyTool('run_command', { CommandLine: `cd 'rule dir' && rm guide.md` }), true],
        [agyTool('run_command', { CommandLine: 'git restore -- AGENTS.md' }), true],
        [agyTool('run_command', { CommandLine: 'cat AGENTS.md' }), false],
        [nativeTool({ name: 'pwsh', arguments: { command: `Get-Content 'rule dir/guide.md' | sls 'Remove-Item'` } }), false],
        [claude('Bash', { command: `echo 'example > AGENTS.md'` }), false],
        [claude('Bash', { command: 'cat AGENTS.md > copy.md' }), false],
        [agyTool('run_command', { CommandLine: 'git fetch && git pull' }), false],
        [agyTool('run_command', { CommandLine: 'rm unprotected.md' }), false],
    ]
    for (const [tool, expected] of examples) {
        assert.equal(manualGate(tool, root, match), expected, JSON.stringify(tool.input))
    }
})

test('Git 全局选项后的写操作按连续的 -C 目录匹配规则', t => {
    const root = tempRoot(t)
    const repo = join(root, 'rule repo')
    mkdirSync(repo)
    const match = createMatcher([{ id: 'rules', paths: ['rule repo/AGENTS.md'] }], 'prompt.md', root)
    const examples = [
        [`git -C "${repo}" restore -- AGENTS.md`, true],
        ["git -C . -c core.editor='editor -w' --no-pager -C 'rule repo' restore -- AGENTS.md", true],
        ["git -C 'rule repo' -C '' --git-dir .git --work-tree . --namespace demo --config-env core.bare=OS --super-prefix refs/ restore -- AGENTS.md", true],
        ["git --git-dir='.git dir' --work-tree=. --namespace=demo --config-env=core.bare=OS --super-prefix=refs/ --no-optional-locks -C 'rule repo' restore -- AGENTS.md", true],
        ["git -C 'rule repo' --no-pager diff -- AGENTS.md", false],
        ["git -C 'rule repo' restore --staged -- AGENTS.md", false],
        ["git -C 'rule repo' restore -S -W -- AGENTS.md", true],
        ["git --work-tree='rule repo' restore -- AGENTS.md", true],
        ["git -C 'rule repo' reset HEAD -- AGENTS.md", false],
        ["git -C 'rule repo' -C .. restore -- AGENTS.md", false],
        ["git -C 'rule repo' status && rm AGENTS.md", false],
        ["git -C 'rule repo' status > AGENTS.md", false],
    ]
    for (const [command, expected] of examples) {
        assert.equal(manualGate(claude('Bash', { command }), root, match), expected, command)
    }
})
