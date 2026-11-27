/**
 * 通过官方装配入口验证：框架默认启用，接管压缩但不改变官方会话装配。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import { composeEntries, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'

/** 按包 manifest 的 `dsh.bundle.patch` 取官方已发布的 patch 层，不复制其正文。 */
async function officialBundlePatches(specifier) {
    const file = fileURLToPath(import.meta.resolve(`${specifier}/cordis.patch.yml`))
    const patches = loadOptionalPatches('assistant-bundle', file)
    assert.ok(Array.isArray(patches) && patches.length > 0, `${specifier} 必须给出真实 patch 层`)
    return patches
}

/** 组合结果里唯一的一行。 */
function rowOf(entries, id) {
    const rows = entries.filter(entry => entry.id === id)
    assert.equal(rows.length, 1, `${id} 在装配结果里必须唯一`)
    return rows[0]
}

test('bundle 装配：框架接管压缩、默认启用，不改变上游会话装配', async () => {
    const official = [
        await officialBundlePatches('@deepseek-ai/dsh-base'),
        await officialBundlePatches('@deepseek-ai/dsh-web-app'),
    ]
    const ours = loadOptionalPatches('assistant-bundle', fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)))
    const skipped = []
    const baseline = composeEntries(official, message => skipped.push(message))
    const entries = composeEntries([...official, ours], message => skipped.push(message))
    assert.deepEqual(skipped, [], '每一行 patch 都必须命中真实官方行')

    for (const id of ['agent', 'session-controller', 'agent-loop', 'typert-loader', 'session-persistence-jsonl', 'session-query-sqlite', 'modules']) {
        assert.deepEqual(rowOf(entries, id), rowOf(baseline, id), `${id} 行与官方组合一致`)
    }
    assert.equal(rowOf(entries, 'compaction-basic').disabled, true, '原生压缩由框架的引擎接替')

    for (const id of ['mind-framework-core', 'mind-framework-compaction']) assert.notEqual(rowOf(entries, id).disabled, true)
    assert.ok(entries.filter(entry => entry.id.startsWith('mind-framework-')).every(entry => !entry.disabled), '框架模块装上就启用')
})
