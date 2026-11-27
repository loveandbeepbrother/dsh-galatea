/**
 * 入口检查（test-support/entry-check.mjs）的规则：上游入口不看变量名都认得出；core、work、界面插槽、依赖注入不误报；
 * 会开轮的上游入口只许出现在登记过的文件里；注释、测试目录不扫。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { entryProblems } from '../../test-support/entry-check.mjs'

async function tree(t, files) {
    const root = await mkdtemp(join(tmpdir(), 'entry-check-'))
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
    for (const [path, text] of Object.entries(files)) {
        await mkdir(join(root, path, '..'), { recursive: true })
        await writeFile(join(root, path), text)
    }
    return root
}

test('会开轮的上游入口只许出现在登记过的文件里', async (t) => {
    const root = await tree(t, {
        'galatea/framework/work/index.js': 'ctx.goals.resume(agent, view)',
        'galatea/delegate/index.js': 'await agent.followup(message)',
        'plugin-c/package.json': '{"dsh": {}}',
        'plugin-c/index.js': 'ctx.goals.resume(agent, view)\nawait subagents.startActivation(spec)',
        'workspace-tool/package.json': '{"dependencies": {"dsh": "*"}}',
        'workspace-tool/index.js': 'await agent.followup(message)',
        'scripts/index.js': 'await agent.followup(message)',
    })
    const problems = entryProblems(root)
    assert.equal(problems.length, 3)
    assert.match(problems[0], /^galatea\/delegate\/index\.js:1 直接调了上游 agent.followup/)
    assert.match(problems[1], /^plugin-c\/index\.js:1 调了Goal 续跑/)
    assert.match(problems[2], /^plugin-c\/index\.js:2 调了起子会话/)
})

test('公开测试文件不能引用公开树外的路径', async t => {
    const statement = "import { sample } from '../../../outside.mjs'"
    const root = await tree(t, {
        'outside.mjs': 'export const sample = true',
        'galatea/sample/test/source.test.mjs': `\n${statement}\n`,
    })
    const path = 'galatea/sample/test/source.test.mjs:2'
    for (const problems of [entryProblems(root), entryProblems(join(root, 'galatea'), 'galatea/')]) {
        assert.equal(problems.length, 1, `应拦下 ${path} ${statement}`)
        assert.ok(problems[0].startsWith(`${path} `), problems[0])
        assert.ok(problems[0].includes(statement), problems[0])
    }
})

test('公开树内路径和包名放行；忽略依赖目录及示例文字', async t => {
    const root = await tree(t, {
        'galatea/sample/a.js': [
            "import './inside.mjs'",
            "import pkg from 'sample-package'",
            "export { sample } from '../other/inside.mjs'",
            "await import('../other/inside.mjs')",
            "new URL('../other/inside.mjs', import.meta.url)",
            "// export * from '../../outside.mjs'",
            `const example = "import('../../outside.mjs')"`,
        ].join('\n'),
        'galatea/sample/inside.mjs': '',
        'galatea/other/inside.mjs': 'export const sample = true',
        'galatea/sample/node_modules/dependency/index.js': "import '../../../../outside.mjs'",
    })
    for (const problems of [entryProblems(root), entryProblems(join(root, 'galatea'), 'galatea/')]) {
        assert.deepEqual(problems, [])
    }
})

test('入口检查拦下越界 URL、动态 import 和换行 re-export', async t => {
    const url = "new URL('../../outside.mjs', import.meta.url)"
    const dynamic = "import('../../outside.mjs')"
    const reexport = "export {\n    sample,\n} from '../../galatea-other/outside.mjs'"
    const root = await tree(t, {
        'galatea/sample/paths.cjs': `const path = ${url}\nvoid ${dynamic}\n`,
        'galatea/sample/source.ts': `\n${reexport}\n`,
    })
    for (const problems of [entryProblems(root), entryProblems(join(root, 'galatea'), 'galatea/')]) {
        assert.equal(problems.length, 3)
        for (const [path, statement] of [
            ['paths.cjs:1', url], ['paths.cjs:2', dynamic], ['source.ts:2', reexport],
        ]) {
            assert.ok(problems.some(problem => problem.startsWith(`galatea/sample/${path} `) && problem.includes(statement)), problems.join('\n'))
        }
    }
})
