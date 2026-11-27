/** 通用等待脚本；本地假外部入口只提供 development_fake 数据。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runWait } from '../external/wait.mjs'

async function setup(t, handler) {
    const root = await mkdtemp(join(tmpdir(), 'sample-wait-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const calls = []
    const server = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk
        const rpc = JSON.parse(raw)
        calls.push({ args: rpc.params.arguments, auth: req.headers.authorization, resultOnly: req.headers['x-mind-framework-result-only'] })
        const value = await handler(rpc.params.arguments, req, res)
        if (res.writableEnded) return
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    const discovery = join(root, 'endpoint.json')
    await writeFile(discovery, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/mcp` }))
    return { root, discovery, calls }
}
const sample = { id: 'sample-wait-id', kind: 'sample-job', note: '编出的说明', status: 'success', text: '编出的正文' }

test('真实本地 HTTP：next、打印各字段、ack，CLI 退出 0（不用管道）', async t => {
    const s = await setup(t, args => args.action === 'next' ? { waits: [sample] } : { ids: args.ids })
    const output = await open(join(s.root, 'stdout.txt'), 'w')
    const child = spawn(process.execPath, [fileURLToPath(new URL('../external/wait.mjs', import.meta.url)), '--discovery', s.discovery, '--token-env', 'SAMPLE_WAIT_TOKEN', '--max-minutes', '1'],
        { env: { ...process.env, SAMPLE_WAIT_TOKEN: 'tok-1' }, stdio: ['ignore', output.fd, output.fd] })
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
    await output.close()
    assert.equal(code, 0)
    const text = await readFile(join(s.root, 'stdout.txt'), 'utf8')
    for (const value of Object.values(sample)) assert.ok(text.includes(value), value)
    assert.deepEqual(s.calls.map(x => x.args.action), ['next', 'ack'])
    assert.deepEqual(s.calls[1].args.ids, [sample.id])
    assert.equal(s.calls[0].auth, 'Bearer tok-1')
    assert.deepEqual(s.calls.map(item => item.resultOnly), ['1', '1'])
})

test('连不上 DSH 隔 30 秒重试，每次重新读发现文件，恢复后交结果', async t => {
    const s = await setup(t, args => args.action === 'next' ? { waits: [sample] } : { ids: args.ids })
    const valid = await readFile(s.discovery, 'utf8')
    await writeFile(s.discovery, JSON.stringify({ url: 'http://127.0.0.1:1/mcp' }))
    const delays = [], printed = []
    const code = await runWait({ discovery: s.discovery, tokenEnv: 'SAMPLE_WAIT_TOKEN' }, {
        env: { SAMPLE_WAIT_TOKEN: 'tok-1' }, print: text => printed.push(text), warn() {},
        sleep: async ms => { delays.push(ms); await writeFile(s.discovery, valid) },
    })
    assert.equal(code, 0); assert.deepEqual(delays, [30000]); assert.equal(printed.length, 1)
})

for (const [name, handler, warning] of [
    ['响应 JSON 无效', (_args, _req, res) => res.end('{'), /响应 JSON/],
    ['工具文本 JSON 无效', (_args, _req, res) => res.end(JSON.stringify({
        jsonrpc: '2.0', result: { content: [{ type: 'text', text: '{' }] },
    })), /工具结果 JSON/],
    ['next 缺少 waits 数组', () => ({}), /waits 数组/],
]) {
    test(`${name}时立即退出 1`, async t => {
        const s = await setup(t, handler)
        const warnings = []
        const code = await runWait({ discovery: s.discovery, tokenEnv: 'SAMPLE_WAIT_TOKEN' }, {
            env: { SAMPLE_WAIT_TOKEN: 'tok-1' }, warn: message => warnings.push(message),
            print: () => assert.fail('协议错误后不应打印'),
            sleep: () => assert.fail('协议错误后不应等待重试'),
        })
        assert.equal(code, 1)
        assert.deepEqual(s.calls.map(item => item.args.action), ['next'])
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], warning)
    })
}

test('到点未取到结果退出 2，等待超时收紧到剩余额度', async t => {
    const s = await setup(t, () => ({ waits: [] }))
    let clock = 0
    const code = await runWait({ discovery: s.discovery, tokenEnv: 'SAMPLE_WAIT_TOKEN', maxMinutes: 1 }, {
        env: { SAMPLE_WAIT_TOKEN: 'tok-1' }, now: () => { clock += 10000; return clock }, print() {}, warn() {},
    })
    assert.equal(code, 2); assert.ok(s.calls.length > 0); assert.ok(s.calls.every(x => x.args.timeoutMs <= 50000))
})

test('断线重试不越过 max-minutes；没有地址或令牌不写死个人默认值', async () => {
    let time = 0; const delays = []
    assert.equal(await runWait({ discovery: 'sample-missing.json', tokenEnv: 'SAMPLE_WAIT_TOKEN', maxMinutes: 0.1 }, {
        env: {}, now: () => time, warn() {}, sleep: async ms => { delays.push(ms); time += ms },
    }), 2)
    assert.deepEqual(delays, [6000])
    await assert.rejects(runWait({}, { env: {} }), /discovery|发现/)
})

test('打印抛错退出 1、不 ack；重起仍取得相同编号并重新打印', async t => {
    let acknowledged = false
    const s = await setup(t, args => {
        if (args.action === 'next') return { waits: acknowledged ? [] : [sample] }
        acknowledged = true; return { ids: args.ids }
    })
    const warnings = []
    const deps = { env: { SAMPLE_WAIT_TOKEN: 'tok-1' }, warn: text => warnings.push(text), sleep: async () => {} }
    const options = { discovery: s.discovery, tokenEnv: 'SAMPLE_WAIT_TOKEN' }
    assert.equal(await runWait(options, { ...deps, print() { throw new Error('development_fake 输出失败') } }), 1)
    assert.deepEqual(s.calls.map(item => item.args.action), ['next'])
    assert.match(warnings.join('\n'), /输出失败/)
    const printed = []
    assert.equal(await runWait(options, { ...deps, print: text => printed.push(text) }), 0)
    assert.match(printed[0], new RegExp(sample.id))
    assert.deepEqual(s.calls.map(item => item.args.action), ['next', 'next', 'ack'])
})

test('异步打印真正完成以后才 ack；异步失败不确认', async t => {
    const s = await setup(t, args => args.action === 'next' ? { waits: [sample] } : { ids: args.ids })
    const options = { discovery: s.discovery, tokenEnv: 'SAMPLE_WAIT_TOKEN' }
    const deps = { env: { SAMPLE_WAIT_TOKEN: 'tok-1' }, warn() {}, sleep: async () => {} }
    let release, printing
    const printed = new Promise(resolve => { printing = resolve })
    const running = runWait(options, { ...deps, print: () => { printing(); return new Promise(resolve => { release = resolve }) } })
    await printed
    try {
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.deepEqual(s.calls.map(item => item.args.action), ['next'])
    } finally { release(); await running }
    assert.equal(await running, 0)
    const before = s.calls.length
    const warnings = []
    assert.equal(await runWait(options, { ...deps, warn: text => warnings.push(text), print: async () => { throw new Error('development_fake 异步写失败') } }), 1)
    assert.deepEqual(s.calls.slice(before).map(item => item.args.action), ['next'])
    assert.match(warnings.join('\n'), /异步写失败/)
})

test('ack 已提交但响应丢失：只重试原 ack，不重取也不重印', async t => {
    let attempts = 0, acknowledged = false
    const s = await setup(t, (args, _req, res) => {
        if (args.action === 'next') return { waits: acknowledged ? [] : [sample] }
        acknowledged = true
        if (++attempts === 1) res.destroy()
        return { ids: args.ids }
    })
    const printed = []
    assert.equal(await runWait({ discovery: s.discovery, tokenEnv: 'SAMPLE_WAIT_TOKEN', maxMinutes: 1 }, {
        env: { SAMPLE_WAIT_TOKEN: 'tok-1' }, print: text => printed.push(text), warn() {}, sleep: async () => {},
        now: (() => { let time = 0; return () => time += 1000 })(),
    }), 0)
    assert.equal(printed.length, 1)
    assert.ok(printed.every(text => text.includes(sample.id)))
    assert.deepEqual(s.calls.filter(item => item.args.action === 'ack').map(item => item.args.ids), [[sample.id], [sample.id]])
    assert.deepEqual(s.calls.map(item => item.args.action), ['next', 'ack', 'ack'])
})

test('等待脚本把 elapsedMs 打印成人能读的用时，且分页有剩余时提示继续取', async t => {
    const s = await setup(t, args => args.action === 'next' ? { waits: [{ ...sample, elapsedMs: 90061000 }], remaining: 2 } : { ids: args.ids })
    const printed = []
    assert.equal(await runWait({ discovery: s.discovery, tokenEnv: 'SAMPLE_WAIT_TOKEN' }, {
        env: { SAMPLE_WAIT_TOKEN: 'tok-1' }, print: text => printed.push(text), warn() {},
    }), 0)
    assert.match(printed[0], /用时：1 天 1 小时 1 分 1 秒/)
    assert.ok(!printed[0].includes('90061000'))
    assert.match(printed[1], /还有 2 条已完成等待未取/)
})

test('真实 CLI 标准输出不可写时退出 1，标准错误说明原因且不 ack', async t => {
    const s = await setup(t, args => args.action === 'next' ? { waits: [sample] } : { ids: args.ids })
    const stdoutFile = join(s.root, 'readonly-output.txt'), stderrFile = join(s.root, 'stderr.txt')
    await writeFile(stdoutFile, '')
    const output = await open(stdoutFile, 'r'), errors = await open(stderrFile, 'w')
    try {
        const child = spawn(process.execPath, [fileURLToPath(new URL('../external/wait.mjs', import.meta.url)), '--discovery', s.discovery, '--token-env', 'SAMPLE_WAIT_TOKEN', '--max-minutes', '1'],
            { env: { ...process.env, SAMPLE_WAIT_TOKEN: 'tok-1' }, stdio: ['ignore', output.fd, errors.fd] })
        const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
        assert.equal(code, 1)
    } finally { await output.close(); await errors.close() }
    assert.deepEqual(s.calls.map(item => item.args.action), ['next'])
    assert.match(await readFile(stderrFile, 'utf8'), /未确认收件/)
})
