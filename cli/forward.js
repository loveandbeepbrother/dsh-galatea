/**
 * CLI 执行方的模型请求转发：挂在核心工具端点的 `/gemini` 路径上（`core.toolEndpoint.route('gemini', handler)`），
 * agy 这一轮的每个模型请求都经它发到上游。
 *
 * - 管什么：把请求头里的假 key 换成真 key；把会话开头上下文（人格、记忆目录）接在每次请求的系统提示末尾
 *   （agy 自己的规则文件放不下）；读回应里的用量，留下 4xx、5xx 的原文给失败分类和额度闸门用；
 *   额度闸门关着时直接回 429，不往外发（agy 自己会重试）。
 * - 为什么认不出就拒：请求格式变了、或者根本不是模型请求时，原样放过去的话会话会在没有人格的状态下照跑，
 *   谁都不知道。所以认不出就回 400、报 `cli/forward-unrecognized`，请求绝不往外发。
 * - 真 key 的规矩：真 key 只在 `deps.apiKey()` 的返回值里过一下，换进 `x-goog-api-key` 请求头发给上游；
 *   不进任何日志、报告、错误消息和记录。交回 agy 的回应、`lastError`、报告里只有状态码和上游/系统给的说法。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/forward
 */

import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'

/** agy 1.5.8 的模型请求：`POST <基地址>/v1beta/models/<模型>:streamGenerateContent?alt=sse`。 */
const STREAM_PATH = /^\/v1beta\/models\/[A-Za-z0-9._-]+:streamGenerateContent\?alt=sse$/

/** 转发自己回的几种错误：状态码对应 Google 错误体里的 `status`。 */
const ERROR_STATUS = Object.freeze({ 400: 'FAILED_PRECONDITION', 429: 'RESOURCE_EXHAUSTED', 500: 'INTERNAL', 502: 'UNAVAILABLE' })

/**
 * 不转给上游的请求头：由上游或这次转发自己定（`accept-encoding` 去掉，免得收到压缩过的回应读不了用量）。
 * 逐跳的几个（`transfer-encoding`、`keep-alive` 等）也去掉：请求体是转发重新拼的，node 的 `fetch` 见到它们会直接抛错。
 */
const DROP_HEADERS = new Set([
    'host', 'content-length', 'connection', 'accept-encoding', 'authorization', 'x-goog-api-key',
    'transfer-encoding', 'keep-alive', 'upgrade', 'expect', 'te', 'trailer', 'proxy-connection', 'proxy-authorization',
])

const MISSING_TURN = 'DSH 转发找不到这一轮的登记，这个请求先不发'
const UNRECOGNIZED = 'DSH 转发认不出这个模型请求，这一轮先不跑'
const GATE_CLOSED = 'DSH：额度闸门关着，这个请求先不发'

/** 普通的 JSON 对象：不是数组、不是 null。 */
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 键名（排好序）；不是普通对象时是空数组：报告里只说形状，不说内容。 */
function keysOf(value) {
    return isPlainObject(value) ? Object.keys(value).sort() : []
}

/** 路径只留查询参数的名字（`?alt=sse` 写成 `?alt=…`）：报告里不带参数值。 */
function pathShape(rest) {
    const at = rest.indexOf('?')
    if (at < 0) return rest
    const names = rest.slice(at + 1).split('&').filter(name => name !== '').map((name) => {
        const eq = name.indexOf('=')
        return `${eq < 0 ? name : name.slice(0, eq)}=…`
    })
    return names.length === 0 ? rest.slice(0, at) : `${rest.slice(0, at)}?${names.join('&')}`
}

/**
 * 认一次模型请求：`{ ok: true, request }` 或 `{ ok: false, reason, method, path, keys, systemKeys, partKeys }`。
 * 认不出时交回的几样只描述形状（键名、路径），不带请求内容。`reason` 取 `method`、`path`、`json`、`system`、`parts`。
 */
export function recognize(method, rest, body) {
    const path = pathShape(typeof rest === 'string' ? rest : '')
    const shaped = { ok: false, method, path, keys: [], systemKeys: [], partKeys: [] }
    if (method !== 'POST') return { ...shaped, reason: 'method' }
    if (typeof rest !== 'string' || !STREAM_PATH.test(rest)) return { ...shaped, reason: 'path' }
    let request
    try {
        request = JSON.parse(body)
    } catch {
        return { ...shaped, reason: 'json' }
    }
    if (!isPlainObject(request)) return { ...shaped, reason: 'json' }
    const system = request.systemInstruction
    const parts = isPlainObject(system) ? system.parts : undefined
    const details = {
        ...shaped,
        keys: Object.keys(request).sort(),
        systemKeys: keysOf(system),
        partKeys: Array.isArray(parts) ? parts.map(keysOf) : [],
    }
    if (!isPlainObject(system)) return { ...details, reason: 'system' }
    if (!Array.isArray(parts) || parts.length === 0) return { ...details, reason: 'parts' }
    for (const part of parts) {
        if (!isPlainObject(part)) return { ...details, reason: 'parts' }
        const names = Object.keys(part)
        if (names.length !== 1 || names[0] !== 'text' || typeof part.text !== 'string') return { ...details, reason: 'parts' }
    }
    return { ok: true, request }
}

/** 一行 SSE 里的用量；不是用量行、或者解析不出时是 `null`。 */
function usageOfLine(line) {
    if (!line.startsWith('data:') || !line.includes('usageMetadata')) return null
    let data
    try {
        data = JSON.parse(line.slice(5).trim())
    } catch {
        return null
    }
    const usage = isPlainObject(data) ? data.usageMetadata : undefined
    if (!isPlainObject(usage)) return null
    const count = (name) => {
        const value = usage[name]
        return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
    }
    return {
        prompt: count('promptTokenCount'),
        cached: count('cachedContentTokenCount'),
        output: count('candidatesTokenCount'),
        thoughts: count('thoughtsTokenCount'),
    }
}

/** 真 key 要是混进文字里就换掉，不进日志、报告和错误消息；上游正文保留原有长度。 */
function redact(raw, key) {
    const withoutKey = typeof key === 'string' && key !== '' ? raw.split(key).join('[key]') : raw
    return withoutKey.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[key]').replace(/([?&\s]key=)[^&\s"'`]*/gi, '$1[key]')
}

/** 读完请求体（整段对话可能好几 MB，不限大小）。 */
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        req.on('error', reject)
        req.on('close', () => {
            if (req.complete !== true) reject(new Error('请求体没发完就断了'))
        })
    })
}

/** 转发自己回的错误：Google 的错误体，agy 认得。 */
function reply(res, status, message) {
    if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
    }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: status, status: ERROR_STATUS[status], message } }))
}

/**
 * 把上游的回应按块原样交回 agy（边收边写，不等全部收完），同时读用量、留下出错时的原文。
 * 按行切，跨块的行接上；用量行可能很长（带思考签名），不能只看末尾。
 * 上游中途断了（不是 agy 先断）：不补正常的结尾，直接断开交给 agy 的连接，agy 按网络错误处理，不会把半截回应当成完整的；
 * 记成转发自己的 502（`transport`），失败分类按连不上上游算。
 * @param key - 真 key：上游的错误正文存下前把它换掉（上游是配置项，换成会回显请求头的中转时可能带出来）。
 */
async function relay(response, res, record, key) {
    const status = response.status
    const contentType = response.headers.get('content-type')
    if (!res.headersSent) res.writeHead(status, contentType === null ? {} : { 'content-type': contentType })
    record.requests += 1
    record.statuses.push(status)
    record.lastStatus = status

    let lastUsage = null
    let errorText = ''
    let broken = null
    let tail = ''
    const decoder = new TextDecoder()
    const onLine = (line) => {
        const usage = usageOfLine(line)
        if (usage !== null) lastUsage = usage
    }

    try {
        for await (const chunk of response.body ?? []) {
            if (res.writableEnded || res.destroyed) break
            const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
            res.write(bytes)
            const text = decoder.decode(bytes, { stream: true })
            if (status >= 400 && errorText.length < 8000) errorText += text
            tail += text
            const lines = tail.split('\n')
            tail = lines.pop() ?? ''
            for (const line of lines) onLine(line.endsWith('\r') ? line.slice(0, -1) : line)
        }
        if (!res.destroyed) {
            const rest = decoder.decode()
            if (status >= 400 && errorText.length < 8000) errorText += rest
            tail += rest
            if (tail !== '') onLine(tail.endsWith('\r') ? tail.slice(0, -1) : tail)
        }
    } catch (error) {
        // agy 先断了（交给它的连接已经关了）不算上游的错；否则是上游中途断了。
        if (!res.destroyed && !res.writableEnded) broken = error
    } finally {
        if (lastUsage !== null) {
            record.usage.prompt += lastUsage.prompt
            record.usage.cached += lastUsage.cached
            record.usage.output += lastUsage.output
            record.usage.thoughts += lastUsage.thoughts
            record.lastPrompt = lastUsage.prompt
            record.lastCached = lastUsage.cached
        }
        if (status >= 400) record.lastError = { status, body: errorText === '' ? '' : redact(errorText.slice(0, 4000), key), own: null }
        if (broken !== null) {
            record.lastStatus = 502
            record.lastError = { status: 502, body: `DSH 转发：上游回应中途断了（${redact(describeError(broken), key)}）`, transport: true, own: 'transport' }
            record.broken += 1
            record.lastBroken = record.lastError.body
            res.destroy()
        } else if (!res.writableEnded) {
            res.end()
        }
    }
}

/**
 * 一轮的记录：请求数、状态码、最后一个请求的结局、最后的错误、认不出的形状、累计用量、最后一次的系统提示字数。
 * - `lastStatus`：交回 agy 的最后一个状态码（转发自己回的也算）。agy 自己会重试，前面的请求出错、后面成功了，
 *   `lastError` 还留着，失败分类看 `lastStatus` 才知道最后一个请求是不是出错了。
 * - `lastError.own`：转发自己回的错误写明是哪种（`unrecognized`、`gate`、`key`、`transport`、`internal`），上游回的是 `null`。
 */
function newRecord() {
    return {
        requests: 0,
        statuses: [],
        lastStatus: null,
        lastError: null,
        unrecognized: null,
        usage: { prompt: 0, cached: 0, output: 0, thoughts: 0 },
        lastPrompt: null,
        lastCached: null,
        systemChars: null,
        // 上游回应中途断了几次、最后一次的说明（已去掉 key）：agy 先断开的不算。分清流是谁断的。
        broken: 0,
        lastBroken: null,
    }
}

/**
 * 造一个转发。
 *
 * @param deps.apiKey - 异步取真 key（字符串）；拿不到时抛错。真 key 只在这里过一下。
 * @param deps.upstream - 上游地址，如 `https://generativelanguage.googleapis.com`（不带末尾斜杠）。
 * @param deps.fetch - 发请求的函数，签名同全局 `fetch`（默认 `globalThis.fetch`；测试里换成桩服务）。
 * @param deps.report - 报异常（`core.report`）。
 * @param deps.gateOpen - `(driver)`：闸门开着交回 `true`，关着交回 `false`（查不出来按关着算）。
 * @param deps.now - 取时间（默认 `Date.now`）。
 */
export function createForwarder(deps = {}) {
    const { apiKey, upstream, fetch: send = globalThis.fetch, report = () => {}, gateOpen, now = Date.now } = deps
    const base = typeof upstream === 'string' ? upstream.replace(/\/+$/, '') : ''
    if (base === '') throw new TypeError('转发要 dep 给 upstream：上游地址（不带末尾斜杠）')
    if (typeof apiKey !== 'function') throw new TypeError('转发要 dep 给 apiKey：异步取真 key 的函数')
    if (typeof gateOpen !== 'function') throw new TypeError('转发要 dep 给 gateOpen：判闸门开没开的函数')
    if (typeof send !== 'function') throw new TypeError('转发要 dep 给 fetch：发请求的函数')
    if (typeof report !== 'function') throw new TypeError('转发要 dep 给 report：报异常的函数')

    /** 每个令牌一条：这一轮的信息和它的记录。 */
    const turns = new Map()

    /** 登记一轮。`turn` 是 `{ sessionId, driver, version, opening, helper }`。 */
    function open(token, turn) {
        if (typeof token !== 'string' || token === '') throw new TypeError('转发登记要给令牌（非空字符串）')
        if (!isPlainObject(turn)) throw new TypeError('转发登记要给这一轮的信息（turn）')
        if (typeof turn.driver !== 'string' || turn.driver === '') throw new TypeError('这一轮要给驱动名（driver）')
        if (typeof turn.version !== 'string') throw new TypeError('这一轮要给驱动版本（version，字符串）')
        const helper = turn.helper === true
        if (!helper && (typeof turn.opening !== 'string' || turn.opening === '')) {
            throw new TypeError('普通一轮要给开头上下文（opening，非空字符串）；标题、压缩这类辅助请求写 helper: true')
        }
        turns.set(token, {
            sessionId: String(turn.sessionId),
            driver: turn.driver,
            version: turn.version,
            opening: helper ? null : turn.opening,
            helper,
            openedAt: now(),
            record: newRecord(),
        })
    }

    /** 去掉登记，交回这一轮的记录（没有就 `undefined`）。 */
    function close(token) {
        const turn = turns.get(token)
        if (turn === undefined) return undefined
        turns.delete(token)
        return turn.record
    }

    /** 交回这一轮记录的一份拷贝（没有就 `undefined`）。 */
    function record(token) {
        const turn = turns.get(token)
        return turn === undefined ? undefined : structuredClone(turn.record)
    }

    /** 端点的处理函数：`handle(req, res, { sessionId, token, rest })`。 */
    async function handle(req, res, context) {
        // agy 先断开时 res 会发 error：接住它，免得没人接把进程带下去。
        res.on('error', () => {})
        try {
            await forward(req, res, context ?? {})
        } catch (error) {
            const message = `DSH 转发出错：${redact(describeError(error))}`
            const turn = context?.token === undefined ? undefined : turns.get(context.token)
            if (turn !== undefined && !res.headersSent) {
                turn.record.lastStatus = 500
                turn.record.lastError = { status: 500, body: message, own: 'internal' }
            }
            if (!res.headersSent) reply(res, 500, message)
            else if (!res.writableEnded) res.end()
        }
    }

    async function forward(req, res, { sessionId, token, rest }) {
        // 1. 先认登记：没有这一轮、或者会话对不上，一律不往外发。
        const turn = token === undefined ? undefined : turns.get(token)
        if (turn === undefined || turn.sessionId !== String(sessionId)) {
            report('cli/forward-unrecognized', {
                sessionId: String(sessionId ?? ''),
                text: MISSING_TURN,
                data: { reason: 'no-turn', driver: turn?.driver ?? null, version: turn?.version ?? null },
            })
            req.resume()
            reply(res, 400, MISSING_TURN)
            return
        }

        // 2. 认请求：认不出就拒掉、报出来，绝不原样放过去。
        const body = await readBody(req)
        const found = recognize(req.method, rest, body)
        if (found.ok !== true) {
            const shape = { reason: found.reason, method: found.method, path: found.path, keys: found.keys, systemKeys: found.systemKeys, partKeys: found.partKeys }
            turn.record.unrecognized = shape
            turn.record.lastStatus = 400
            turn.record.lastError = { status: 400, body: UNRECOGNIZED, own: 'unrecognized' }
            report('cli/forward-unrecognized', {
                sessionId: turn.sessionId,
                text: UNRECOGNIZED,
                data: { driver: turn.driver, version: turn.version, ...shape },
            })
            reply(res, 400, UNRECOGNIZED)
            return
        }

        // 3. 额度闸门关着就不往外发：agy 自己会重试，这里直接回 429。
        let gate
        try {
            gate = await gateOpen(turn.driver)
        } catch (error) {
            report('cli/forward-gate-failed', { sessionId: turn.sessionId, text: `额度闸门查不出状态（${redact(describeError(error))}），这个请求先不发` })
            gate = false
        }
        if (gate === false) {
            turn.record.statuses.push(429)
            turn.record.lastStatus = 429
            turn.record.lastError = { status: 429, body: GATE_CLOSED, own: 'gate' }
            reply(res, 429, GATE_CLOSED)
            return
        }

        // 4. 接开头上下文：普通一轮加在系统提示末尾，辅助请求不加。
        const request = found.request
        if (turn.helper !== true) request.systemInstruction.parts.push({ text: turn.opening })
        turn.record.systemChars = request.systemInstruction.parts.reduce((sum, part) => sum + part.text.length, 0)

        // 5. 换真 key 发出去。真 key 只在 send 的请求头里出现。
        let key
        try {
            key = await apiKey()
            if (typeof key !== 'string' || key === '') throw new Error('拿到的 key 不是非空字符串')
        } catch (error) {
            const message = `DSH 转发拿不到 API key：${redact(describeError(error))}`
            turn.record.lastStatus = 500
            turn.record.lastError = { status: 500, body: message, own: 'key' }
            report('cli/forward-key-missing', { sessionId: turn.sessionId, text: message })
            reply(res, 500, message)
            return
        }

        const headers = {}
        for (const [name, value] of Object.entries(req.headers)) {
            if (value === undefined || DROP_HEADERS.has(name.toLowerCase())) continue
            headers[name] = value
        }
        headers['x-goog-api-key'] = key
        headers['content-type'] = 'application/json'

        // agy 先断开（超时、被结束）时，上游那个请求也一起停掉，不白等、不白花。
        const abort = new AbortController()
        res.on('close', () => {
            if (!res.writableFinished) abort.abort()
        })
        let response
        try {
            response = await send(base + rest, { method: 'POST', headers, body: JSON.stringify(request), signal: abort.signal })
        } catch (error) {
            const message = `DSH 转发连不上上游：${redact(describeError(error), key)}`
            turn.record.lastStatus = 502
            turn.record.lastError = { status: 502, body: message, transport: true, own: 'transport' }
            reply(res, 502, message)
            return
        }

        // 6. 原样交回，边收边写。
        await relay(response, res, turn.record, key)
    }

    /**
     * 查恢复用的最小请求，不经 agy：`POST <上游>/v1beta/models/<模型>:generateContent`，带真 key。
     * @returns `{ ok, status, body }`（`body` 是回应正文的前 4000 字；连不上时 `ok: false`、`status: 0`）。
     */
    async function probe(model) {
        let key
        try {
            key = await apiKey()
            if (typeof key !== 'string' || key === '') throw new Error('拿到的 key 不是非空字符串')
        } catch (error) {
            return { ok: false, status: 0, body: redact(describeError(error)) }
        }
        let response
        try {
            response = await send(`${base}/v1beta/models/${model}:generateContent`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
                body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } }),
            })
        } catch (error) {
            return { ok: false, status: 0, body: redact(describeError(error), key) }
        }
        try {
            const text = await response.text()
            return { ok: response.status >= 200 && response.status < 300, status: response.status, body: text.slice(0, 4000) }
        } catch (error) {
            return { ok: false, status: response.status, body: redact(describeError(error), key) }
        }
    }

    return Object.freeze({ open, close, record, handle, probe })
}
