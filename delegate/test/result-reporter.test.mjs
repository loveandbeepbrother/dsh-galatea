/** development_fake：从结构化事件取得结果，不依赖 spec 的本地化输出。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import reporter from '../../test-support/result-reporter.mjs'

async function render(events) {
    let text = ''
    for await (const chunk of reporter((async function* () { yield* events })())) text += chunk
    return JSON.parse(text.trim().split('\n').at(-1).replace('@@DSH_TEST_EVENTS@@', ''))
}
test('报告器保留零执行计数；按 summary 事件区分跳过与通过', async () => {
    const counts = { tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0, topLevel: 0 }
    assert.deepEqual(await render([{ type: 'test:summary', data: { counts, duration_ms: 1 } }]), { counts, duration_ms: 1, files: [], failures: '', truncated: false })
})
test('零匹配：使用文件内 summary，不把成功加载文件的包装测试算执行', async () => {
    const empty = { tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0, suites: 0, topLevel: 0 }
    const out = await render([
        { type: 'test:summary', data: { file: 'development_fake.test.mjs', counts: empty, duration_ms: 1 } },
        { type: 'test:summary', data: { counts: { ...empty, tests: 1, passed: 1, topLevel: 1 }, duration_ms: 2 } },
    ])
    assert.deepEqual(out.counts, empty)
})
test('报告器从失败事件保留错误原文及堆栈，超过 200 行注明截断', async () => {
    const error = new Error('development_fake_error\n' + 'detail\n'.repeat(250))
    const data = { name: 'development_fake_case', testNumber: 1, nesting: 0, details: { type: 'test', duration_ms: 1, error } }
    const result = await render([{ type: 'test:fail', data }, { type: 'test:summary', data: { counts: { failed: 1, passed: 0 }, duration_ms: 1 } }])
    assert.match(result.failures, /development_fake_case\nError: development_fake_error/)
    assert.equal(result.failures.split('\n').length, 200)
    assert.equal(result.truncated, true)
})
