/**
 * CLI 执行方：模型请求转发（`cli/forward.js`）。真的起两个本机 HTTP 服务：一个当端点（直接调
 * `forwarder.handle`，`rest` 从路径里切），一个当上游桩（记下收到的请求，按测试要的回 SSE 或错误）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'

import { createForwarder } from '../forward.js'
import { listenAvoidingBadPorts } from '../../framework/core/endpoint.js'

/** 测试用的真 key：整份测试里都要核对它不外泄。 */
const KEY = 'test-key-not-real'
/** agy 环境里那个假占位 key。 */
const FAKE = 'fake-placeholder'
const STREAM_PATH = '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse'
const SYSTEM_TEXT = '原来的系统提示：照规则做事。'
const TURN = Object.freeze({ sessionId: 's-1', driver: 'agy', version: '1.5.8', opening: '【人格】你是示例助手。', helper: false })

/** 起一个本机服务，交回地址和关掉它的函数；测试结束自动关。 */
async function listen(t, server) {
    // 系统挑的端口可能是 fetch 拒绝的（6000、6665 这类），避开：和核心工具端点一样。
    const port = await listenAvoidingBadPorts(server, 0, '127.0.0.1')
    const url = `http://127.0.0.1:${port}`
    const close = () => new Promise((done) => {
        server.closeAllConnections()
        server.close(() => done())
    })
    t.after(close)
    return { url, close }
}

/** 上游桩：记下收到的每个请求，按 `respond(req, res, request, seen)` 回。 */
async function makeUpstream(t, respond) {
    const seen = []
    const server = createServer((req, res) => {
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
            const request = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }
            seen.push(request)
            respond(req, res, request, seen)
        })
    })
    const bound = await listen(t, server)
    return { seen, url: bound.url, close: bound.close }
}

/** 当端点用：从路径里切出令牌和剩下的部分（开头只有一个 `/`），交给转发。 */
async function makeEndpoint(t, forwarder, sessionId = TURN.sessionId) {
    const server = createServer((req, res) => {
        const token = new URL(req.url, 'http://127.0.0.1').pathname.split('/')[2] ?? ''
        const rest = req.url.slice('/gemini/'.length + token.length)
        forwarder.handle(req, res, { sessionId, token, rest }).catch(() => {})
    })
    return listen(t, server)
}

/** 像 agy 那样发一个模型请求：假 key 放请求头。 */
function postModel(endpoint, token, { path = STREAM_PATH, method = 'POST', body, headers = {} } = {}) {
    const init = {
        method,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE, ...headers },
    }
    if (method !== 'GET' && body !== undefined) init.body = body
    return fetch(`${endpoint.url}/gemini/${token}${path}`, init)
}

/** agy 发来的请求体：顶层是 `contents`、`generationConfig`、`systemInstruction`、`tools`。 */
function modelRequest({ systemText = SYSTEM_TEXT, text = '这一轮的话' } = {}) {
    return JSON.stringify({
        contents: [{ role: 'user', parts: [{ text }] }],
        systemInstruction: { role: 'system', parts: [{ text: systemText }] },
        generationConfig: { temperature: 1, thinkingConfig: { thinkingBudget: 1024 } },
        tools: [{ functionDeclarations: [] }],
    })
}

/** 一段 SSE：一行一个 `data: {…}`，最后一块带用量。 */
function sse(chunks) {
    return chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')
}

const USAGE = Object.freeze({ promptTokenCount: 101, cachedContentTokenCount: 7, candidatesTokenCount: 21, thoughtsTokenCount: 3, totalTokenCount: 132 })

/** 一套转发：报告收进数组，真 key 用测试值，上游指向桩。 */
function makeForwarder({ upstream, reports = [], apiKey = async () => KEY, gateOpen = async () => true } = {}) {
    return createForwarder({
        apiKey,
        upstream,
        fetch: (...args) => fetch(...args),
        report: (kind, detail) => reports.push({ kind, detail }),
        gateOpen,
    })
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('普通一轮：换成真 key，开头上下文接在系统提示末尾，SSE 原样交回，用量和字数记进记录', async (t) => {
    const upstreamBody = sse([
        { candidates: [{ content: { parts: [{ text: '你' }] } }] },
        { candidates: [{ content: { parts: [{ text: '好' }] } }], usageMetadata: USAGE },
    ])
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(upstreamBody)
    })
    const reports = []
    const forwarder = makeForwarder({ upstream: upstream.url, reports })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-1', TURN)
    const requestBody = modelRequest()

    const response = await postModel(endpoint, 'tok-1', { body: requestBody })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    assert.equal(await response.text(), upstreamBody, 'SSE 逐字节原样交回')

    assert.equal(upstream.seen.length, 1)
    const sent = upstream.seen[0]
    assert.equal(sent.method, 'POST')
    assert.equal(sent.url, STREAM_PATH)
    assert.equal(sent.headers['x-goog-api-key'], KEY, '假 key 换成了真 key')
    assert.equal(JSON.stringify(sent.headers).includes(FAKE), false, '假 key 没有发到上游')
    const forwarded = JSON.parse(sent.body)
    assert.deepEqual(forwarded.contents, JSON.parse(requestBody).contents, 'contents 等别的字段原样')
    assert.equal(forwarded.systemInstruction.parts.length, 2, '末尾多了一项')
    assert.equal(forwarded.systemInstruction.parts[0].text, SYSTEM_TEXT, '原来那项不变')
    assert.deepEqual(forwarded.systemInstruction.parts[1], { text: TURN.opening }, '末尾加的是开头上下文')

    const record = forwarder.record('tok-1')
    assert.equal(record.requests, 1)
    assert.deepEqual(record.statuses, [200])
    assert.equal(record.lastStatus, 200)
    assert.deepEqual(record.usage, { prompt: 101, cached: 7, output: 21, thoughts: 3 }, '最后一块的用量加进去了')
    assert.equal(record.lastPrompt, 101)
    assert.equal(record.lastCached, 7)
    assert.equal(record.systemChars, SYSTEM_TEXT.length + TURN.opening.length, '系统提示的总字数是两项之和')
    assert.equal(record.lastError, null)
    assert.equal(record.unrecognized, null)
    assert.deepEqual(reports, [])
})

test('用量：最后一块很长（一行超过 100 KB）、一行拆在两块里，也读得到', async (t) => {
    const big = {
        candidates: [{ content: { parts: [{ text: 'x'.repeat(110 * 1024) }] } }],
        usageMetadata: { promptTokenCount: 11, cachedContentTokenCount: 12, candidatesTokenCount: 13, thoughtsTokenCount: 14 },
    }
    const whole = sse([{ candidates: [{ content: { parts: [{ text: '开始' }] } }] }, big])
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const cut = whole.indexOf('usageMetadata') - 20
        res.write(whole.slice(0, cut))
        // 停一下，让这一行确实分两块到转发那边。
        setTimeout(() => {
            res.write(whole.slice(cut))
            res.end()
        }, 20)
    })
    const forwarder = makeForwarder({ upstream: upstream.url })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-long', TURN)

    const response = await postModel(endpoint, 'tok-long', { body: modelRequest() })
    assert.equal(response.status, 200)
    assert.equal(await response.text(), whole, '这么长也原样交回')

    const record = forwarder.record('tok-long')
    assert.deepEqual(record.usage, { prompt: 11, cached: 12, output: 13, thoughts: 14 })
    assert.equal(record.lastPrompt, 11)
    assert.equal(record.lastCached, 12)
    assert.equal(record.requests, 1)
})

test('辅助请求（helper: true）：不加开头上下文，照常转发', async (t) => {
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"candidates":[]}')
    })
    const forwarder = makeForwarder({ upstream: upstream.url })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-helper', { ...TURN, opening: null, helper: true })

    const response = await postModel(endpoint, 'tok-helper', { body: modelRequest() })
    assert.equal(response.status, 200)
    assert.equal(await response.text(), '{"candidates":[]}')
    const forwarded = JSON.parse(upstream.seen[0].body)
    assert.deepEqual(forwarded.systemInstruction.parts, [{ text: SYSTEM_TEXT }], '系统提示原样，没加开头上下文')
    const record = forwarder.record('tok-helper')
    assert.equal(record.requests, 1)
    assert.equal(record.systemChars, SYSTEM_TEXT.length)
})

test('认不出就拒：每种都回 400、记下原因、报一条，报告里没有请求内容，桩一次都没收到', async (t) => {
    const MARKER = '请勿外泄的私事-7f3a9c'
    const cases = [
        { name: '路径不对（:generateContent）', reason: 'path', path: '/v1beta/models/gemini-3.8-flash:generateContent?alt=sse', body: modelRequest({ text: MARKER }) },
        { name: '方法不对（GET）', reason: 'method', method: 'GET' },
        { name: '坏 JSON', reason: 'json', body: `{"contents": [${MARKER}` },
        { name: '没有 systemInstruction', reason: 'system', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: MARKER }] }] }) },
        {
            name: 'parts 里有 inlineData',
            reason: 'parts',
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: MARKER }] }], systemInstruction: { parts: [{ text: '规则' }, { inlineData: { mimeType: 'image/png', data: MARKER } }] } }),
        },
    ]
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('')
    })
    const reports = []
    const forwarder = makeForwarder({ upstream: upstream.url, reports })
    const endpoint = await makeEndpoint(t, forwarder)

    for (const item of cases) {
        const token = `tok-${item.reason}`
        forwarder.open(token, TURN)
        const response = await postModel(endpoint, token, { path: item.path, method: item.method, body: item.body })
        assert.equal(response.status, 400, item.name)
        const body = await response.json()
        assert.deepEqual(body, { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'DSH 转发认不出这个模型请求，这一轮先不跑' } }, item.name)
        assert.equal(forwarder.record(token).unrecognized.reason, item.reason, item.name)
        assert.equal(forwarder.record(token).lastError.own, 'unrecognized', item.name)
        const reported = reports.at(-1)
        assert.equal(reported.kind, 'cli/forward-unrecognized', item.name)
        assert.equal(reported.detail.data.reason, item.reason, item.name)
        assert.equal(upstream.seen.length, 0, `${item.name}：不往外发`)
    }

    // 认不出时记下的几样只描述形状：键名、路径，不带内容。
    const shaped = forwarder.record('tok-parts').unrecognized
    assert.deepEqual(shaped.keys, ['contents', 'systemInstruction'])
    assert.deepEqual(shaped.systemKeys, ['parts'])
    assert.deepEqual(shaped.partKeys, [['text'], ['inlineData']])
    assert.equal(JSON.stringify(reports).includes(MARKER), false, '报告里找不到请求里的字')
    assert.equal(JSON.stringify([...reports]).includes('规则'), false, '也不带系统提示的内容')
})

test('令牌没登记、登记的会话对不上：回 400，不往外发，各报一条', async (t) => {
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200)
        res.end('不该到这儿')
    })
    const reports = []
    const forwarder = makeForwarder({ upstream: upstream.url, reports })
    const endpoint = await makeEndpoint(t, forwarder, 's-1')

    const unknown = await postModel(endpoint, 'tok-never-opened', { body: modelRequest() })
    assert.equal(unknown.status, 400)
    assert.deepEqual(await unknown.json(), { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'DSH 转发找不到这一轮的登记，这个请求先不发' } })
    assert.equal(reports.at(-1).kind, 'cli/forward-unrecognized')
    assert.equal(reports.at(-1).detail.data.reason, 'no-turn')
    assert.equal(upstream.seen.length, 0)

    forwarder.open('tok-other', { ...TURN, sessionId: 's-other' })
    const mismatch = await postModel(endpoint, 'tok-other', { body: modelRequest() })
    assert.equal(mismatch.status, 400, '登记的会话和端点给的不一样')
    assert.equal((await mismatch.json()).error.status, 'FAILED_PRECONDITION')
    assert.equal(reports.at(-1).detail.data.reason, 'no-turn')
    assert.equal(upstream.seen.length, 0)
    assert.equal(reports.length, 2)
})

test('闸门关着：回 429，不往外发，记录里记一次 429', async (t) => {
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200)
        res.end('不该到这儿')
    })
    const drivers = []
    const forwarder = makeForwarder({
        upstream: upstream.url,
        gateOpen: async (driver) => {
            drivers.push(driver)
            return false
        },
    })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-gate', TURN)

    const response = await postModel(endpoint, 'tok-gate', { body: modelRequest() })
    assert.equal(response.status, 429)
    assert.deepEqual(await response.json(), { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'DSH：额度闸门关着，这个请求先不发' } })
    assert.deepEqual(drivers, ['agy'], '按驱动查闸门')
    assert.equal(upstream.seen.length, 0)
    const record = forwarder.record('tok-gate')
    assert.deepEqual(record.statuses, [429])
    assert.equal(record.lastStatus, 429)
    assert.equal(record.lastError.own, 'gate')
    assert.equal(record.requests, 0)
})

test('上游回 429、500：状态码和正文原样交回，lastError 记下状态和正文前 4000 字', async (t) => {
    const quota = JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: '额度用完' } })
    const long = '上游出错的原文'.repeat(1000)
    const upstream = await makeUpstream(t, (req, res, request, seen) => {
        if (seen.length === 1) {
            res.writeHead(429, { 'content-type': 'application/json' })
            res.end(quota)
            return
        }
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(long)
    })
    const forwarder = makeForwarder({ upstream: upstream.url })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-error', TURN)

    const first = await postModel(endpoint, 'tok-error', { body: modelRequest() })
    assert.equal(first.status, 429)
    assert.equal(first.headers.get('content-type'), 'application/json')
    assert.equal(await first.text(), quota)
    assert.deepEqual(forwarder.record('tok-error').lastError, { status: 429, body: quota, own: null })

    const second = await postModel(endpoint, 'tok-error', { body: modelRequest() })
    assert.equal(second.status, 500)
    assert.equal(second.headers.get('content-type'), 'text/plain')
    assert.equal(await second.text(), long)
    const record = forwarder.record('tok-error')
    assert.deepEqual(record.lastError, { status: 500, body: long.slice(0, 4000), own: null }, '只留前 4000 字')
    assert.deepEqual(record.statuses, [429, 500])
    assert.equal(record.lastStatus, 500)
    assert.equal(record.requests, 2)
    assert.equal(record.usage.prompt, 0, '出错时没有用量')
})

test('上游连不上：回 502，lastError 标明是连不上', async (t) => {
    const dead = createServer(() => {})
    const bound = await listen(t, dead)
    const upstreamUrl = bound.url

    const forwarder = makeForwarder({ upstream: upstreamUrl })
    // 端点先起好，再关掉上游的桩：刚关掉的端口不会被端点拿去。
    const endpoint = await makeEndpoint(t, forwarder)
    await bound.close()
    forwarder.open('tok-dead', TURN)

    const response = await postModel(endpoint, 'tok-dead', { body: modelRequest() })
    assert.equal(response.status, 502)
    const body = await response.json()
    assert.equal(body.error.code, 502)
    assert.equal(body.error.status, 'UNAVAILABLE')
    assert.match(body.error.message, /^DSH 转发连不上上游：/)
    const record = forwarder.record('tok-dead')
    assert.equal(record.lastError.status, 502)
    assert.equal(record.lastError.body, body.error.message)
    assert.equal(record.lastError.transport, true)
    assert.equal(record.lastError.own, 'transport')
    assert.equal(record.lastStatus, 502)
})

test('apiKey 抛错：回 500，报 cli/forward-key-missing，不往外发', async (t) => {
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200)
        res.end('不该到这儿')
    })
    const reports = []
    const forwarder = makeForwarder({
        upstream: upstream.url,
        reports,
        apiKey: async () => {
            throw new Error('凭据库里没有 llm-pi-ai/google')
        },
    })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-key', TURN)

    const response = await postModel(endpoint, 'tok-key', { body: modelRequest() })
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.equal(body.error.code, 500)
    assert.equal(body.error.status, 'INTERNAL')
    assert.equal(body.error.message, 'DSH 转发拿不到 API key：凭据库里没有 llm-pi-ai/google')
    assert.equal(upstream.seen.length, 0)
    assert.deepEqual(reports.map(report => report.kind), ['cli/forward-key-missing'])
    const record = forwarder.record('tok-key')
    assert.equal(record.lastError.status, 500)
    assert.equal(record.lastError.own, 'key')
    assert.equal(record.requests, 0)
})

test('真 key 不外泄：各种情况里报告、记录、交回给 agy 的回应正文都找不到它', async (t) => {
    let keyMode = 'ok'
    let gate = true
    let streams = 0
    const upstream = await makeUpstream(t, (req, res) => {
        if (req.url.includes(':generateContent')) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('{"candidates":[{"content":{"parts":[{"text":"pong"}]}}]}')
            return
        }
        streams += 1
        if (streams === 1) {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.end(sse([{ candidates: [], usageMetadata: USAGE }]))
            return
        }
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('上游出错：额度用完')
    })
    const reports = []
    const forwarder = makeForwarder({
        upstream: upstream.url,
        reports,
        apiKey: async () => {
            if (keyMode === 'missing') throw new Error('凭据里没有这个 key')
            return KEY
        },
        gateOpen: async () => gate,
    })
    const endpoint = await makeEndpoint(t, forwarder)
    const bodies = []

    forwarder.open('tok-ok', TURN)
    const ok = await postModel(endpoint, 'tok-ok', { body: modelRequest() })
    assert.equal(ok.status, 200)
    bodies.push(await ok.text())

    forwarder.open('tok-500', TURN)
    const failed = await postModel(endpoint, 'tok-500', { body: modelRequest() })
    assert.equal(failed.status, 500)
    bodies.push(await failed.text())

    keyMode = 'missing'
    forwarder.open('tok-key', TURN)
    const noKey = await postModel(endpoint, 'tok-key', { body: modelRequest() })
    assert.equal(noKey.status, 500)
    bodies.push(await noKey.text())

    keyMode = 'ok'
    gate = false
    forwarder.open('tok-429', TURN)
    const gated = await postModel(endpoint, 'tok-429', { body: modelRequest() })
    assert.equal(gated.status, 429)
    bodies.push(await gated.text())

    gate = true
    forwarder.open('tok-bad', TURN)
    const unrecognized = await postModel(endpoint, 'tok-bad', { path: '/v1beta/models/x:generateContent?alt=sse', body: modelRequest() })
    assert.equal(unrecognized.status, 400)
    bodies.push(await unrecognized.text())

    const noTurn = await postModel(endpoint, 'tok-missing', { body: modelRequest() })
    assert.equal(noTurn.status, 400)
    bodies.push(await noTurn.text())

    const probed = await forwarder.probe('gemini-3.8-flash')
    assert.equal(probed.ok, true)

    // 真 key 确实用上了：每个到上游的请求头里都是它。下面才有意义。
    assert.equal(upstream.seen.length, 3, '两个模型请求和一个 probe；闸门、认不出、没登记的那几次没往外发')
    assert.equal(upstream.seen.every(request => request.headers['x-goog-api-key'] === KEY), true)

    const records = ['tok-ok', 'tok-500', 'tok-key', 'tok-429', 'tok-bad'].map(token => forwarder.record(token))
    const everything = JSON.stringify({ reports, records, bodies, probed })
    assert.equal(everything.includes(KEY), false, '报告、记录、回应正文里都没有真 key')
    assert.equal(JSON.stringify(reports).includes('AIza'), false, '也没有像 key 的东西')
})

test('probe：桩收到最小请求、带真 key；交回 ok 和 status；桩关掉时 status 0', async (t) => {
    const replyBody = JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] })
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(replyBody)
    })
    const forwarder = makeForwarder({ upstream: upstream.url })

    const result = await forwarder.probe('gemini-3.8-flash')
    assert.deepEqual(result, { ok: true, status: 200, body: replyBody })
    assert.equal(upstream.seen.length, 1)
    const sent = upstream.seen[0]
    assert.equal(sent.method, 'POST')
    assert.equal(sent.url, '/v1beta/models/gemini-3.8-flash:generateContent')
    assert.equal(sent.headers['x-goog-api-key'], KEY)
    assert.deepEqual(JSON.parse(sent.body), { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } })

    const dead = createServer(() => {})
    const bound = await listen(t, dead)
    const deadUrl = bound.url
    await bound.close()
    const offline = makeForwarder({ upstream: deadUrl })
    const missing = await offline.probe('gemini-3.8-flash')
    assert.equal(missing.ok, false)
    assert.equal(missing.status, 0)
    assert.equal(typeof missing.body, 'string')
    assert.notEqual(missing.body, '')
})

test('请求体分块发来、带逐跳请求头：照常转发，这几个头不转给上游', async (t) => {
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(sse([{ candidates: [], usageMetadata: USAGE }]))
    })
    const forwarder = makeForwarder({ upstream: upstream.url })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-chunked', TURN)
    const body = modelRequest()

    const status = await new Promise((resolve, reject) => {
        const req = httpRequest(`${endpoint.url}/gemini/tok-chunked${STREAM_PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE, 'keep-alive': 'timeout=5' },
        }, (res) => {
            res.resume()
            res.on('end', () => resolve(res.statusCode))
        })
        req.on('error', reject)
        req.write(body.slice(0, 40))
        req.end(body.slice(40))
    })

    assert.equal(status, 200)
    assert.equal(upstream.seen.length, 1)
    const sent = upstream.seen[0].headers
    assert.equal(sent['keep-alive'], undefined)
    assert.equal(sent['x-goog-api-key'], KEY)
    assert.equal(JSON.parse(upstream.seen[0].body).systemInstruction.parts.length, 2)
})

test('agy 中途断开：上游那个请求也一起停掉', async (t) => {
    let upstreamClosed = false
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(sse([{ candidates: [] }]))
        res.on('close', () => { upstreamClosed = true })
    })
    const forwarder = makeForwarder({ upstream: upstream.url })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-abort', TURN)

    const abort = new AbortController()
    const response = await fetch(`${endpoint.url}/gemini/tok-abort${STREAM_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': FAKE },
        body: modelRequest(),
        signal: abort.signal,
    })
    const reader = response.body.getReader()
    await reader.read()
    abort.abort()
    for (let waited = 0; !upstreamClosed && waited < 2000; waited += 20) await sleep(20)
    assert.equal(upstreamClosed, true)
    await sleep(50)
    assert.equal(forwarder.record('tok-abort').broken, 0, 'agy 先断开的不算上游中途断了')
    assert.equal(forwarder.record('tok-abort').lastBroken, null)
})

test('上游回应中途断了：交给 agy 的连接也断掉，记录里 broken 加一、lastBroken 记下说明，说明里没有真 key', async (t) => {
    const upstream = await makeUpstream(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(sse([{ candidates: [] }]))
        setTimeout(() => res.socket.destroy(), 50)
    })
    const forwarder = makeForwarder({ upstream: upstream.url })
    const endpoint = await makeEndpoint(t, forwarder)
    forwarder.open('tok-broken', TURN)

    for (let round = 1; round <= 2; round += 1) {
        const response = await postModel(endpoint, 'tok-broken', { body: modelRequest() })
        assert.equal(response.status, 200, '状态码已经交回去了')
        await assert.rejects(response.text(), '交给 agy 的回应没正常收尾')
        for (let waited = 0; forwarder.record('tok-broken').broken < round && waited < 2000; waited += 20) await sleep(20)
        const record = forwarder.record('tok-broken')
        assert.equal(record.broken, round, `第 ${round} 次断了记第 ${round} 次`)
        assert.match(record.lastBroken, /^DSH 转发：上游回应中途断了/)
        assert.equal(record.lastBroken, record.lastError.body)
        assert.equal(record.lastStatus, 502)
        assert.equal(record.lastBroken.includes(KEY), false)
    }
})
