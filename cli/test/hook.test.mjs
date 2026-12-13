/**
 * CLI 执行方：钩子命令 `hook.mjs`——把事件转给本机端点，把结果写出来，端点出问题时给兜底且照样退 0。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { listenAvoidingBadPorts } from '../../framework/core/endpoint.js'

const HOOK = fileURLToPath(new URL('../hook.mjs', import.meta.url))

/** 测试用的令牌，故意写成看得出来的假值。 */
const TOKEN = 'hook-token-demo'

/** 端点没响应时，工具调用先不执行。 */
const DENY = '{"decision":"deny","reason":"DSH 没响应，这次工具调用先不执行。"}'

/** 起一个本机端点，记下收到的每个请求，由 `respond` 决定怎么回。 */
function startEndpoint(respond) {
    const requests = []
    const server = createServer((request, response) => {
        const chunks = []
        request.on('data', chunk => chunks.push(chunk))
        request.on('end', () => {
            const record = {
                method: request.method,
                url: request.url,
                headers: request.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }
            requests.push(record)
            respond(record, response)
        })
    })
    // 系统挑的端口可能是 fetch 拒绝的（6000、6665 这类），避开：和核心工具端点一样。
    return listenAvoidingBadPorts(server, 0, '127.0.0.1').then(port => ({ server, requests, url: `http://127.0.0.1:${port}/cli/hook` }))
}

/** 关掉端点，等它真的关上（不然端口还在监听，下一句连得上）。 */
function stop(server) {
    return new Promise(resolve => server.close(resolve))
}

/** 跑脚本用的环境：去掉可能从这台机器带进来的同类变量，测试自己给。 */
function baseEnv() {
    const inherited = new Set(['DSH_CLI_HOOK_URL', 'DSH_CLI_HOOK_TOKEN', 'DSH_CLI_TURN', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
    const env = {}
    for (const [key, value] of Object.entries(process.env)) {
        if (inherited.has(key.toUpperCase())) continue
        env[key] = value
    }
    return env
}

/** 指向端点的环境。 */
function endpointEnv(url, { token = TOKEN, turn = 'turn-demo' } = {}) {
    return { ...baseEnv(), DSH_CLI_HOOK_URL: url, DSH_CLI_HOOK_TOKEN: token, DSH_CLI_TURN: turn }
}

/** 跑一次钩子：`node hook.mjs agy <事件>`，标准输入给它，收回标准输出、标准错误和退出码。 */
function runHook(event, stdin, env) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [HOOK, 'agy', event], { env, stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', chunk => { stdout += chunk })
        child.stderr.on('data', chunk => { stderr += chunk })
        child.on('error', reject)
        child.on('close', code => resolve({ code, stdout, stderr }))
        child.stdin.end(stdin)
    })
}

test('正常一轮：请求头和正文对（driver、event、turn、input 原样），端点交回的 stdout 原样写出来，退出码 0', { timeout: 20_000 }, async () => {
    const endpoint = await startEndpoint((request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ stdout: '{"decision":"allow"}' }))
    })
    try {
        const input = { tool_name: 'run_command', toolCall: { name: 'run_command', args: '{"CommandLine":"echo demo"}' } }
        const result = await runHook('PreToolUse', JSON.stringify(input), endpointEnv(endpoint.url))

        assert.equal(result.code, 0)
        assert.equal(result.stdout, '{"decision":"allow"}')
        assert.equal(endpoint.requests.length, 1)
        const request = endpoint.requests[0]
        assert.equal(request.method, 'POST')
        assert.equal(request.url, '/cli/hook')
        assert.equal(request.headers.authorization, `Bearer ${TOKEN}`)
        assert.equal(request.headers['content-type'], 'application/json')
        assert.deepEqual(JSON.parse(request.body), { driver: 'agy', event: 'PreToolUse', turn: 'turn-demo', input })
    } finally {
        await stop(endpoint.server)
    }
})

test('标准输入不是 JSON：端点收到 { raw: <原文> }，什么内容都没丢', { timeout: 20_000 }, async () => {
    const endpoint = await startEndpoint((request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ stdout: '{}' }))
    })
    try {
        const stdin = '{"tool_name": "x", 这段不是 JSON'
        const result = await runHook('PreInvocation', stdin, endpointEnv(endpoint.url))
        assert.equal(result.code, 0)
        assert.equal(result.stdout, '{}')
        assert.deepEqual(JSON.parse(endpoint.requests[0].body).input, { raw: stdin })
    } finally {
        await stop(endpoint.server)
    }
})

test('插话响应多发一次确认，确认失败不影响主输出', { timeout: 20_000 }, async () => {
    const stdout = '{"decision":"continue","reason":"新指令"}'
    const endpoint = await startEndpoint((request, response) => {
        if (JSON.parse(request.body).event === 'SteerAck') {
            response.writeHead(500)
            response.end()
            return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ stdout, steerAck: 'batch-1' }))
    })
    try {
        assert.deepEqual(await runHook('Stop', '{}', endpointEnv(endpoint.url)), { code: 0, stdout, stderr: '' })
        assert.equal(endpoint.requests.length, 2)
        assert.deepEqual(JSON.parse(endpoint.requests[1].body), { event: 'SteerAck', ackId: 'batch-1' })
        assert.equal(endpoint.requests[1].headers.authorization, `Bearer ${TOKEN}`)
    } finally {
        await stop(endpoint.server)
    }
})

test('端点写出插话响应但客户端未读到完整正文时超时，不发确认', { timeout: 35_000 }, async () => {
    const payload = JSON.stringify({ stdout: '{"decision":"continue","reason":"新指令"}', steerAck: 'batch-1' })
    const endpoint = await startEndpoint((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) + 1 })
        response.write(payload)
    })
    try {
        const result = await runHook('PreInvocation', '{}', endpointEnv(endpoint.url))
        assert.equal(result.code, 0)
        assert.equal(result.stdout, '{}')
        assert.match(result.stderr, /timeout/i)
        assert.equal(endpoint.requests.length, 1)
    } finally {
        endpoint.server.closeAllConnections()
        await stop(endpoint.server)
    }
})

test('端点回 500：工具事件输出拒绝那一句，Stop 输出 {}，退出码都是 0', { timeout: 20_000 }, async () => {
    const endpoint = await startEndpoint((request, response) => {
        response.writeHead(500, { 'content-type': 'text/plain' })
        response.end('boom')
    })
    try {
        const pre = await runHook('PreToolUse', '{}', endpointEnv(endpoint.url))
        assert.equal(pre.code, 0)
        assert.equal(pre.stdout, DENY)
        assert.equal(pre.stderr.includes(TOKEN), false)

        const stopResult = await runHook('Stop', '{}', endpointEnv(endpoint.url))
        assert.equal(stopResult.code, 0)
        assert.equal(stopResult.stdout, '{}')
    } finally {
        await stop(endpoint.server)
    }
})
