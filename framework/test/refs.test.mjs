/**
 * 引用的登记、查询、超时与扫描：登记后能查、注销后是 unregistered；同名重复登记抛错；
 * 解析方抛错或超时变成 error；line 超长截断；resolveAll 保序、限量并带 truncated；
 * scanRefs 的语法与按首次出现去重。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRefs, scanRefs } from '../core/refs.js'

test('登记后能查到；注销以后是 unregistered；kinds 排好序', async () => {
    const refs = createRefs()
    const offTask = refs.register('task', id => ({ state: 'open', line: `任务 ${id} 打开` }))
    refs.register('team', () => ({ state: 'ok', line: '团队 ok' }))
    assert.deepEqual(refs.kinds(), ['task', 'team'])

    assert.deepEqual(await refs.resolve({ kind: 'task', id: 'task-9ccd8ea6' }), {
        ok: true, state: 'open', line: '任务 task-9ccd8ea6 打开',
    })

    offTask()
    assert.deepEqual(await refs.resolve({ kind: 'task', id: 'task-9ccd8ea6' }), { ok: false, reason: 'unregistered' })
})

test('同名重复登记抛错；先注销再登记可以；注销函数调两次不报错，也不注销后来那份', async () => {
    const refs = createRefs()
    const offFirst = refs.register('task', () => ({ state: 'a', line: 'first' }))
    assert.throws(() => refs.register('task', () => ({ state: 'dup', line: 'dup' })), /已经有解析方/)

    offFirst()
    refs.register('task', () => ({ state: 'b', line: 'second' }))
    offFirst()
    offFirst()
    assert.deepEqual(await refs.resolve({ kind: 'task', id: 'x' }), { ok: true, state: 'b', line: 'second' })
})

test('解析方抛错得到 error，message 是原因', async () => {
    const refs = createRefs()
    refs.register('task', () => { throw new Error('解析失败') })
    assert.deepEqual(await refs.resolve({ kind: 'task', id: 'x' }), { ok: false, reason: 'error', message: '解析失败' })
})

test('超时：解析方太久不回应得到 error，message 写明超时', async () => {
    const refs = createRefs({ timeoutMs: 20 })
    refs.register('task', () => new Promise(resolve => setTimeout(() => resolve({ state: 'late', line: 'late' }), 200)))
    const result = await refs.resolve({ kind: 'task', id: 'x' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'error')
    assert.equal(result.message, '超过 20 毫秒没有结果')
})

test('line 超过 120 字被截断，末尾加 …；恰好 120 字不动', async () => {
    const refs = createRefs()
    refs.register('long', () => ({ state: 'open', line: 'a'.repeat(121) }))
    refs.register('exact', () => ({ state: 'open', line: 'x'.repeat(120) }))
    const long = await refs.resolve({ kind: 'long', id: 'x' })
    assert.equal(long.ok, true)
    assert.equal(long.line.length, 121)
    assert.equal(long.line.slice(0, 120), 'a'.repeat(120))
    assert.ok(long.line.endsWith('…'))
    const exact = await refs.resolve({ kind: 'exact', id: 'x' })
    assert.equal(exact.line, 'x'.repeat(120))
})

test('resolveAll 保持输入顺序；limit 只查前几个，truncated 是剩下的个数', async () => {
    const refs = createRefs()
    refs.register('task', id => new Promise(resolve => setTimeout(() => resolve({ state: 's', line: id }), id === 'slow' ? 30 : 1)))
    const slow = { kind: 'task', id: 'slow' }
    const fast = { kind: 'task', id: 'fast' }
    const extra = { kind: 'task', id: 'extra' }

    const results = await refs.resolveAll([slow, fast, extra], { limit: 2 })
    assert.equal(results.length, 2)
    assert.equal(results.truncated, 1)
    assert.deepEqual(results.map(entry => entry.ref), [slow, fast])
    assert.deepEqual(results.map(entry => entry.result), [
        { ok: true, state: 's', line: 'slow' },
        { ok: true, state: 's', line: 'fast' },
    ])

    const all = await refs.resolveAll([slow, fast])
    assert.equal(all.truncated, 0)
})

test('scanRefs 扫出多种引用；id 可带冒号、#、/、点、连字符；重复只留一个；不合语法的跳过', () => {
    const text = '见 〔task:task-9ccd8ea6〕、〔team:demo/merge-1〕、〔team:demo#12〕、〔msg:dsh:session-abc:15380〕、〔file:report.v3〕。'
        + '重复的 〔task:task-9ccd8ea6〕。'
        + '这些跳过：〔:x〕〔Task:x〕〔task:〕〔task:a b〕'
    assert.deepEqual(scanRefs(text), [
        { kind: 'task', id: 'task-9ccd8ea6', raw: '〔task:task-9ccd8ea6〕' },
        { kind: 'team', id: 'demo/merge-1', raw: '〔team:demo/merge-1〕' },
        { kind: 'team', id: 'demo#12', raw: '〔team:demo#12〕' },
        { kind: 'msg', id: 'dsh:session-abc:15380', raw: '〔msg:dsh:session-abc:15380〕' },
        { kind: 'file', id: 'report.v3', raw: '〔file:report.v3〕' },
    ])
})
