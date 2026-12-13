import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createSizeLimits } from '../core/size-limits.js'
import { canonicalPath } from '../rule-review/match.js'

async function directory(t) {
    const root = await mkdtemp(join(tmpdir(), 'galatea-size-limits-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    return root
}

test('默认登记表及正整数覆写以 Unicode 码点计量', () => {
    const defaults = createSizeLimits()
    const expected = {
        'notes.book': 8000, 'memory.entry': 4000, 'mind.personality': 2000, 'mind.cognition': 7000,
        'mind.standing': 9000, 'mind.between': 1000, 'project.overview': 8000, 'team.agents': 6000,
        'team.rules': 8000, 'team.role.persona': 1000, 'team.role.cognition': 4000,
        'team.role.standing': 3000, 'team.common': 4000,
    }
    for (const [id, maxChars] of Object.entries(expected)) {
        assert.equal(defaults.limitOf(id).id, id)
        assert.equal(defaults.limitOf(id).maxChars, maxChars)
    }
    const id = 'mind.between'
    const guidance = '保留仍影响下次对话的近况、共同经历和默契，合并重复或已过时的片段'
    assert.equal(defaults.limitOf(id).guidance, guidance)
    const configured = createSizeLimits({ limits: { [id]: 2 } })
    assert.deepEqual(configured.checkText(id, '𠮷\n'), { exceeded: false, chars: 2, maxChars: 2, guidance })
    assert.deepEqual(configured.checkText(id, '𠮷🙂\n'), { exceeded: true, chars: 3, maxChars: 2, guidance })
    assert.throws(() => createSizeLimits({ limits: { [id]: 0 } }), /正整数/)
    assert.throws(() => createSizeLimits({ limits: { [id]: 1.5 } }), /正整数/)
})

test('按规范路径去重，确认缺失和暂不可读各自保留状态', async t => {
    const root = await directory(t)
    const over = join(root, 'over.md')
    const ok = join(root, 'ok.md')
    const missing = join(root, 'missing.md')
    const unreadable = join(root, 'directory.md')
    const offline = join(root, 'offline')
    await writeFile(over, '甲𠮷\n')
    await writeFile(ok, '甲\n')
    await mkdir(unreadable)
    const sizeLimits = createSizeLimits({ limits: { 'notes.book': 2 } })
    const remove = sizeLimits.registerScanner('test', () => ({
        candidates: [over, `${root}/./over.md`, ok, missing, unreadable].map(path => ({ categoryId: 'notes.book', path })),
        unreadableRoots: [offline],
    }))
    const scanned = await sizeLimits.scan()
    assert.deepEqual(scanned.exceeded.map(({ fileKey, chars }) => ({ fileKey, chars })), [{ fileKey: canonicalPath(over), chars: 3 }])
    assert.deepEqual(scanned.okKeys, new Set([canonicalPath(ok), canonicalPath(missing)]))
    assert.deepEqual(scanned.unreadableKeys, new Set([canonicalPath(unreadable)]))
    assert.equal(sizeLimits.statusOfUnseen(join(offline, 'old.md'), scanned), 'unreadable')
    assert.equal(sizeLimits.statusOfUnseen(join(root, 'offline-elsewhere.md'), scanned), 'missing')
    remove()
    assert.deepEqual((await sizeLimits.scan()).exceeded, [])
})

test('团队规程递归枚举 Markdown，并在每轮扫描时解析制作人', async t => {
    const root = await directory(t)
    const nested = join(root, 'nested')
    const policy = join(nested, 'rules.md')
    await mkdir(nested)
    await writeFile(policy, '规程')
    await writeFile(join(nested, 'notes.txt'), '忽略')
    let producer = null
    const sizeLimits = createSizeLimits({
        limits: { 'team.rules': 1 },
        teamRules: [{ team: 'sample', paths: [`${root}/**`, policy] }],
    }, { producerSessionOf: () => producer })
    const scan = async () => (await sizeLimits.scan()).exceeded.map(({ path, ownerSessionId }) => [path, ownerSessionId])
    assert.deepEqual(await scan(), [[policy, null]])
    producer = 'producer-session'
    assert.deepEqual(await scan(), [[policy, producer]])
})
