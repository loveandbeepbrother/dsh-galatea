import test from 'node:test'
import assert from 'node:assert/strict'
import { describeError } from '../executor/index.js'
import { aggregateError } from './error-fixture.mjs'

function valid(error) {
    let text
    assert.doesNotThrow(() => { text = describeError(error) })
    assert.equal(typeof text, 'string')
    assert.ok(text.trim().length > 0)
    assert.doesNotMatch(text, /[\r\n\u2028\u2029]/u)
    assert.ok(text.length <= 4096, '描述有上限，不绑定具体格式或实现常量')
    return text
}

test('真实拒绝连接组成的空 message AggregateError 保留 code、每个地址和端口', async () => {
    const error = await aggregateError()
    assert.equal(error.message, '')
    assert.equal(error.code, 'ECONNREFUSED')
    const text = valid(error)
    assert.ok(text.includes(error.code))
    for (const child of error.errors) {
        assert.ok(text.includes(child.code))
        assert.ok(text.includes(child.address))
        assert.ok(text.includes(String(child.port)))
    }
})

test('普通错误、空值、原始值、长文字全部非空、一行且有上限', () => {
    const cyclic = new Error('development_fake')
    cyclic.cause = cyclic
    const cycle = new AggregateError([], '')
    cycle.errors.push(cycle)
    for (const error of [new Error(''), { code: 'DEVELOPMENT_FAKE' }, { name: 'DevelopmentFake' }, new Error('outer', { cause: new Error('inner') }), cyclic, cycle,
        '  development_fake\n换行  ', '', ' \t\n', null, undefined, {}, Object.create(null), 0, false, 2n, Symbol('development_fake'), 'x'.repeat(100_000)]) valid(error)
    assert.ok(valid({ code: 'DEVELOPMENT_FAKE' }).includes('DEVELOPMENT_FAKE'))
    assert.ok(valid(new Error('outer', { cause: { code: 'DEVELOPMENT_FAKE_CAUSE' } })).includes('DEVELOPMENT_FAKE_CAUSE'))
    assert.ok(valid(null).includes('null'))
    assert.ok(valid(undefined).includes('undefined'))
})
