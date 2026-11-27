import test from 'node:test'
import assert from 'node:assert/strict'

import { executorGuidance } from '../executor/guidance.js'

const params = {
    opening: '编出的开头上下文说明',
    toolsFrom: '编出的工具来源',
    background: '编出的后台结果说明',
}

test('executorGuidance 把执行方的上下文、工具和后台说明交给模型，专属说明附在末尾', () => {
    const extra = '执行方专属说明'
    const text = executorGuidance({ ...params, extra: [extra] })
    for (const instruction of Object.values(params)) assert.ok(text.includes(instruction))
    assert.ok(text.endsWith(`\n${extra}`))
})
