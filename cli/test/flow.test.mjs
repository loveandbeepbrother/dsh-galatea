/**
 * CLI 执行方的整条流程：框架真实的核心和上游设施（`framework/test/harness.mjs`），插件照装上 DSH 时那样接（`wire`），
 * 只换掉四样：起进程换成起假 agy（`test/fake-agy.mjs`，按剧情吐 agy 1.5.8 格式的事件、调钩子命令、发模型请求），
 * 版本核对直接算过，真 key 是一个编的值，启动后的检查不等。模型请求经真的转发发到本机的桩服务。
 *
 * 钩子命令是真的 `hook.mjs`，经真的工具端点（`/cli-hooks`）回到适配器；工具调用前的核对、工具后的提示、一轮结束前的核对
 * 都登记在核心真的 `core.hooks` 上。假 agy 每轮写一份日志，测试读日志核对它看到了什么、钩子交回了什么。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as RetryModule from '@deepseek-ai/dsh-llm-retry'

import { wire, inject } from '../index.js'
import * as ContextModule from '../../framework/context/index.js'
import { AGY_MODELS, Config } from '../config.js'
import { agyModel, TIMEOUT_RESUME_SOURCE } from '../adapter.js'
import { COMPACT_REPLY, OPENING_LEAD } from '../prompt.js'
import { cliDomainSpec } from '../store.js'
import { REASK_PROMPT } from '@loveandbeepbrother/dsh-galatea/executor'
import { sessionHome } from '../agy/home.js'
import { SessionId, createUserMessage, makeHarness, waitFor, withTimeout } from '../../framework/test/harness.mjs'
import { listenAvoidingBadPorts } from '../../framework/core/endpoint.js'

const FAKE = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url))
/** 编的真 key：哪里都不该出现，除了上游收到的请求头。 */
const REAL_KEY = 'demo-real-key-7f3a9c41e2'
const MODEL = 'gemini-3.8-flash'
const PRESET = 'plain-preset'
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

/** 上游桩服务：记下每个请求；`queue` 里排着的回应先用，没有就回一段带用量的 SSE。 */
async function startUpstream(t) {
    const requests = []
    const queue = []
    const server = createServer(async (req, res) => {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
        const reply = queue.shift() ?? sse()
        res.writeHead(reply.status, { 'content-type': reply.type ?? 'text/event-stream' })
        res.end(reply.body)
    })
    // 系统挑的端口可能是 fetch 拒绝的（6000、6665 这类），避开：和核心工具端点一样。
    const port = await listenAvoidingBadPorts(server, 0, '127.0.0.1')
    t.after(() => new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
    }))
    return { url: `http://127.0.0.1:${port}`, requests, queue }
}

function sse(usage = { promptTokenCount: 50, cachedContentTokenCount: 20, candidatesTokenCount: 5 }) {
    return { status: 200, body: `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: usage })}\n\n` }
}

function googleError(status, statusText, message, details = []) {
    return { status, type: 'application/json', body: JSON.stringify({ error: { code: status, message, status: statusText, details } }) }
}

/** 按天的配额用完：Google 在 QuotaFailure 里写配额编号，带 PerDay。 */
const PER_DAY = [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }]

/** 读一份 JSONL（没有就是空数组）。 */
async function readLog(path) {
    let text
    try {
        text = await readFile(path, 'utf8')
    } catch {
        return []
    }
    return text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
}

/** 目录下全部文件的内容连起来（找真 key 用）。 */
async function allText(dir) {
    let out = ''
    let names
    try {
        names = await readdir(dir)
    } catch {
        return out
    }
    for (const name of names) {
        const path = join(dir, name)
        const info = await stat(path)
        out += info.isDirectory() ? await allText(path) : await readFile(path, 'utf8')
    }
    return out
}

/**
 * 搭一套：框架设施、上游桩、装好的 CLI 执行方。
 * @param options.overrides - 换给 `wire` 的（默认换掉 jobs、verify、apiKey、startupDelayMs）。
 * @param options.before - 装执行方之前做的事（预先写存储）。
 */
async function setup(t, { config = {}, overrides = {}, before, controller = false } = {}) {
    const h = await makeHarness(t, { controller })
    const upstream = await startUpstream(t)
    const dir = join(h.root, 'fake')
    await mkdir(dir, { recursive: true })
    const reports = []
    const hookTurns = new Map()
    h.ctx.core.onReport(entry => reports.push(entry))
    /** 每次起进程：`{ key, args, cwd, env }`。 */
    const spawned = []
    const jobs = {
        prepare: async key => ({ args, cwd, env }) => {
            spawned.push({ key, args, cwd, env })
            return spawn(process.execPath, [FAKE, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        },
        end: async () => false,
        close() {},
    }
    /** 会话 → 这一轮用的剧情文件和日志文件。 */
    const current = new Map()
    h.ctx.core.sessionPolicy.add((sessionId) => {
        const files = current.get(String(sessionId))
        return files === undefined ? undefined : { env: { FAKE_AGY_SCENARIO: files.scenario, FAKE_AGY_LOG: files.log } }
    })
    await before?.(h)
    const dataRoot = join(h.root, 'cli-data')
    const parsed = Config({
        node: process.execPath,
        dataRoot,
        defaultCwd: h.workDirectory,
        // 测试不看本机的内存余量。
        minCommitMB: 0,
        ...config,
        drivers: { agy: { path: 'fake-agy', upstream: upstream.url, ...config.drivers?.agy } },
    })
    const fiber = await h.ctx.plugin({
        name: 'cli-executor',
        inject,
        apply: (ctx, value) => wire(ctx, value, {
            jobs,
            verify: async () => ({ ok: true, version: '1.5.8', reason: null }),
            apiKey: async () => REAL_KEY,
            startupDelayMs: 0,
            ...overrides,
            wrapHooks: hooks => ({
                ...hooks,
                // 原样转交、不改返回形态：真门面的 beginTurn 是同步的，包成 async 会把 Promise 当编号存进记录。
                beginTurn: sessionId => {
                    const hookTurn = hooks.beginTurn(sessionId)
                    hookTurns.set(hookTurn, { sessionId, begin: (hookTurns.get(hookTurn)?.begin ?? 0) + 1, settled: 0 })
                    return hookTurn
                },
                run: (event, input) => {
                    if (event === 'turnSettled') {
                        const counts = hookTurns.get(input.turn)
                        if (counts) counts.settled += 1
                    }
                    return hooks.run(event, input)
                },
            }),
        }),
    }, parsed)
    t.after(() => fiber.dispose())

    let counter = 0
    const flow = {
        h, upstream, spawned, reports, dataRoot, hookTurns,
        /** 开一个走 cli-agy 的会话。 */
        async session(id) {
            const handle = await withTimeout(h.ctx.agents.create({
                sessionId: SessionId(id),
                meta: { cwd: h.workDirectory, agentPreset: PRESET },
                agentOptions: { provider: 'cli-agy', model: MODEL },
                setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, PRESET) },
            }), `create ${id}`)
            t.after(() => handle.dispose())
            return handle
        },
        /**
         * 发一条用户消息、按剧情跑完一轮（等到这一轮结束）。
         * @returns `{ log, events }`：假 agy 这一轮的日志（这一轮起了几次进程就有几份 start），会话的全部事件。
         */
        async turn(handle, input, scenario, source = { kind: 'user' }) {
            const id = String(handle.agent.session.id)
            counter += 1
            const files = { scenario: join(dir, `scenario-${counter}.json`), log: join(dir, `log-${counter}.jsonl`) }
            await writeFile(files.scenario, JSON.stringify(scenario))
            current.set(id, files)
            const before = (await h.turnEnds(id)).length
            const content = typeof input === 'string' ? [{ type: 'text', text: input }] : input
            handle.agent.followup(createUserMessage({ content, source }))
            try {
                await waitFor(async () => (await h.turnEnds(id)).length > before, `${id} 第 ${counter} 轮结束`, 400)
            } catch (error) {
                // 等不到这一轮结束：把假 agy 的日志、报告、Host 日志和会话事件一起带出来，好排错。
                const detail = {
                    log: await readLog(files.log),
                    spawned: spawned.map(item => item.args),
                    reports: reports.map(entry => [entry.kind, entry.text]),
                    warnings: h.warnings,
                    events: (await h.events(id)).map(event => event.type),
                }
                throw new Error(`${error.message}\n${JSON.stringify(detail, null, 1).slice(0, 6000)}`)
            }
            return { log: await readLog(files.log), events: await h.events(id), logFile: files.log }
        },
    }
    return flow
}

test('M3 development_fake CLI 实际构造：默认和非默认重试全字段、官方错误标签', async t => {
    for (const [retry, maxRetries, initialDelayMs, maxDelayMs] of [
        [undefined, 40, 30_000, 600_000],
        [{ maxRetries: 3, initialSeconds: 2, maxMinutes: 4 }, 3, 2000, 240_000],
        [{ maxRetries: 0, initialSeconds: 1, maxMinutes: 1 }, 0, 1000, 60_000],
    ]) {
        const flow = await setup(t, { config: retry === undefined ? {} : { retry } })
        const adapter = flow.h.ctx.llm.adapters.get('cli-agy').adapter
        assert.deepEqual(adapter.providerRetryPolicy('cli-agy'), {
            mode: 'normal', maxRetries, retryableCodes: ['TRANSPORT', 'RATE_LIMIT', 'SERVER'],
            initialDelayMs, maxDelayMs, jitterRatio: 0.1,
        })
        assert.equal(adapter.providerRetryPolicy('cli-agy').retryableCodes.includes('USAGE_LIMIT'), false)
        assert.equal(adapter.providerRetryPolicy('cli-agy').retryableCodes.includes('ACCOUNT_UNAVAILABLE'), false)
        assert.equal(flow.spawned.length, 0, '构造回归不启动外部进程')
        assert.throws(() => new adapter.constructor({
            ...adapter.config, retry: Config({ retry: { maxRetries: 3, initialSeconds: 120, maxMinutes: 1 } }).retry,
        }, adapter.deps), /galatea-cli\.retry\.backoff\.initialDelayMs must be less than or equal to maxDelayMs/)
    }
})

/** 会话里模型交出的文字块（按先后）。 */
function replyTexts(events) {
    const texts = []
    for (const event of events) {
        const content = event?.data?.message?.content ?? event?.data?.content
        if (!event.type.startsWith('assistant') && !event.type.startsWith('model')) continue
        for (const block of Array.isArray(content) ? content : []) if (block?.type === 'text') texts.push(block.text)
    }
    return texts
}

/** 最后一轮的结束事件。 */
function lastTurnEnd(events) {
    return events.filter(event => event.type === 'turn/end').at(-1)
}

/**
 * 核心回复存储域里这个会话还没结算的钩子轮。直接读 storage-json 的记录文件，不另开存储域（核心开着它，再开会被拒）。
 * 不经 `turnSettled` 处理项看：处理项只收到这一轮判过的项，停止、起进程前失败、续接找不到的轮没有判过，收不到。
 */
async function unsettledHookTurns(flow, sessionId) {
    const root = join(flow.h.root, 'home', 'storages')
    const found = []
    const visit = (value) => {
        if (Array.isArray(value)) return value.forEach(visit)
        if (value === null || typeof value !== 'object') return
        if (typeof value.hookTurn === 'string' && value.sessionId === sessionId && 'settledAt' in value) {
            if (value.settledAt === null) found.push(value.hookTurn)
            return
        }
        Object.values(value).forEach(visit)
    }
    for (const file of await readdir(root, { recursive: true })) {
        if (!file.endsWith('.json')) continue
        // 核心收尾时会删掉已了结的记录：列目录和读文件之间被删的，不算没了结。
        const text = await readFile(join(root, file), 'utf8').catch(error => (error?.code === 'ENOENT' ? null : Promise.reject(error)))
        if (text !== null) visit(JSON.parse(text))
    }
    return found
}

function assertHookTurnsSettled(flow, sessionId, expectedCount) {
    const turns = [...flow.hookTurns.values()].filter(item => item.sessionId === sessionId)
    if (expectedCount !== undefined) assert.equal(turns.length, expectedCount, '观察到预期数量的钩子轮')
    assert.ok(turns.length > 0, `会话 ${sessionId} 建立了钩子轮`)
    for (const turn of turns) {
        assert.equal(turn.begin, 1, '每个钩子轮只 begin 一次')
        assert.equal(turn.settled, 1, '每个钩子轮只交 turnSettled 一次')
    }
}

const ok = (overrides = {}) => ({ conversationId: 'conv-a', steps: [], ...overrides })

test('CLI 无进展截断后等失败轮退出再续接，第三次仅报熔断，本人或中枢输入复位', async t => {
    const conversation = 'development-fake-timeout'
    const attempts = []
    let now = Date.now()
    const jobs = {
        close() {},
        end: async () => false,
        prepare: async () => ({ args }) => {
            const child = new EventEmitter()
            child.stdin = new PassThrough()
            child.stdout = new PassThrough()
            const emit = value => child.stdout.write(`${JSON.stringify(value)}\n`)
            const finish = code => { child.stdout.end(); child.emit('close', code, null) }
            child.kill = () => finish(null)
            const attempt = { args, succeed: () => {
                emit({ event: 'step_update', step_update: { conversation_id: conversation, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '继续完成。' } })
                emit({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS' } })
                finish(0)
            } }
            child.stdin.on('data', chunk => { attempt.prompt = JSON.parse(chunk).message.content })
            child.stdin.on('finish', () => emit({ event: 'init', conversation_id: conversation }))
            attempts.push(attempt)
            return child
        },
    }
    const flow = await setup(t, { overrides: { jobs, now: () => now } })
    const id = 'cli-timeout-hub'
    const handle = await flow.session(id)
    const { core, llm } = flow.h.ctx
    await core.sessions.setHub(id, { by: { kind: 'program', plugin: 'test' } })
    const adapter = llm.adapters.get('cli-agy').adapter
    assert.equal(adapter.config.idleMinutes, 30)
    assert.equal(adapter.config.turnMinutes, 480)
    assert.equal(adapter.config.maxTimeoutResumes, 3)
    // 只加速测试进程的无进展检查，Host 仍运行真实轮驱动和投递。
    adapter.config = { ...adapter.config, idleMinutes: 0.001 }
    const idleGates = []
    adapter.deps.agentOf = () => ({ whenIdle: () => {
        let release
        const gate = new Promise(resolve => { release = resolve })
        idleGates.push(release)
        return handle.agent.whenIdle().then(() => gate)
    } })
    const deliveries = []
    const deliver = adapter.deps.deliver
    adapter.deps.deliver = async (...args) => {
        deliveries.push(args)
        return await deliver(...args)
    }
    const binding = () => adapter.deps.store.binding(id)
    const start = text => handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text }], source: { kind: 'user', principal: { kind: 'owner' } },
    }))
    const started = count => waitFor(() => attempts.length === count && binding()?.runningSince === now, `CLI 第 ${count} 次启动`)

    start('从当前断点继续')
    for (let count = 1; count <= 3; count++) {
        await started(count)
        if (count === 1) {
            const { hookToken } = adapter.activeSteer.get(id)
            const { handle: run } = adapter.running.get(id)
            const touch = run.touch
            const progress = []
            run.touch = at => { progress.push(at); touch(at) }
            now += 55
            await adapter.hookEvent(hookToken, { event: 'PreInvocation', input: { conversationId: conversation } })
            assert.deepEqual(progress, [now])
            assert.equal(adapter.activity(id).lastOutputAt, now)
            const ackId = 'development-fake-steer-ack'
            adapter.pendingAcks.set(ackId, { hookToken, sessionId: id, messageIds: [] })
            now += 20
            adapter.ackSteer('development-fake-stale-token', ackId)
            assert.equal(progress.length, 1)
            adapter.ackSteer(hookToken, ackId)
            assert.deepEqual(progress, [now - 20, now])
            assert.equal(adapter.activity(id).lastOutputAt, now)
        } else {
            assert.ok(attempts.at(-1).args.includes('--conversation'))
            assert.match(attempts.at(-1).prompt, new RegExp(`第 ${count - 1}/2 次自动续跑`))
        }
        now += 1000
        await waitFor(async () => (await flow.h.turnEnds(id)).length === count, `第 ${count} 次无进展截断`)
        assert.equal(binding().consecutiveTimeouts, count)
        assert.equal(binding().conversationId, conversation)
        if (count < 3) {
            await waitFor(() => idleGates.length === count, '等失败轮退出')
            assert.equal(deliveries.length, count - 1)
            idleGates.at(-1)()
        }
    }
    const open = flow.reports.filter(entry => entry.kind === 'cli/timeout-circuit-open' && !entry.data.resolved)
    assert.equal(open.length, 1)
    assert.equal(open[0].data.count, 3)
    assert.equal(open[0].data.persistent, true)
    assert.match(open[0].data.reason, /无进展/)
    assert.equal(deliveries.length, 2)
    assert.equal(idleGates.length, 2)
    for (const [sessionId, payload] of deliveries) {
        assert.equal(sessionId, id)
        assert.equal(payload.source.kind, TIMEOUT_RESUME_SOURCE)
        assert.equal(payload.wake, 'now')
    }
    assert.notEqual(deliveries[0][1].key, deliveries[1][1].key)

    start('本人核对过了，现在接着处理')
    await started(4)
    assert.equal(binding().consecutiveTimeouts, 0)
    assert.ok(flow.reports.some(entry => entry.kind === 'cli/timeout-circuit-open' && entry.data.resolved))
    attempts.at(-1).succeed()
    await waitFor(async () => (await flow.h.turnEnds(id)).length === 4, '人工恢复完成')

    await adapter.writeBinding(id, binding(), { consecutiveTimeouts: 1 })
    start('正常完成一轮后也清零')
    await started(5)
    assert.equal(binding().consecutiveTimeouts, 1)
    attempts.at(-1).succeed()
    await waitFor(async () => (await flow.h.turnEnds(id)).length === 5, '正常轮完成')
    assert.equal(binding().consecutiveTimeouts, 0)
    assert.equal(flow.reports.filter(entry => entry.kind === 'cli/timeout-circuit-open' && entry.data.resolved).length, 2)

    const hubId = 'cli-timeout-new-hub'
    await flow.session(hubId)
    const by = { kind: 'program', plugin: 'test' }
    await core.sessions.setHub(hubId, { by })
    await core.sessions.assign(id, 'worker', { by })
    await adapter.writeBinding(id, binding(), { consecutiveTimeouts: 3 })
    handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: '中枢确认，从断点继续' }],
        source: { kind: 'agent-message', senderSessionId: hubId, intent: 'prompt' },
    }))
    await started(6)
    assert.equal(binding().consecutiveTimeouts, 0)
    assert.equal(flow.reports.filter(entry => entry.kind === 'cli/timeout-circuit-open' && entry.data.resolved).length, 3)
    attempts.at(-1).succeed()
    await waitFor(async () => (await flow.h.turnEnds(id)).length === 6, '中枢恢复完成')

    adapter.deps.deliver = async () => ({ status: 'unavailable', reason: 'development-fake-unavailable' })
    start('续跑投递不可用')
    await started(7)
    now += 1000
    await waitFor(() => idleGates.length === 3, '等投递失败测试轮退出')
    idleGates.at(-1)()
    await waitFor(() => flow.reports.some(entry => entry.kind === 'cli/timeout-resume-failed' && entry.data.reason === 'development-fake-unavailable'), '续跑投递失败上报')
    assert.equal(binding().consecutiveTimeouts, 1)

    await core.sessions.assign(id, 'external', { by })
    start('外部会话超时保持原计数')
    await started(8)
    now += 1000
    await waitFor(async () => (await flow.h.turnEnds(id)).length === 8, '外部会话超时')
    assert.equal(binding().consecutiveTimeouts, 1)

    await core.sessions.assign(id, 'worker', { by })
    start('由用户停止')
    await started(9)
    handle.agent.cancel({ kind: 'user' })
    await waitFor(async () => (await flow.h.turnEnds(id)).length === 9, '用户停止轮结束')
    assert.equal(binding().consecutiveTimeouts, 1)
    assert.equal(idleGates.length, 3)
})

test('development_fake CLI 图片：本轮与新对话历史带路径，续接可复看，未交付和卸载的图片无只读权限', async t => {
    const exchanges = []
    let imagePath
    let neighbor
    const jobs = {
        close() {},
        end: async () => false,
        prepare: async () => ({ args, cwd, env }) => {
            const child = new EventEmitter()
            child.stdin = new PassThrough()
            child.stdout = new PassThrough()
            const resumed = args.includes('--conversation')
            const conversation = resumed ? args[args.indexOf('--conversation') + 1] : `conv-images-${exchanges.length}`
            const exchange = { resumed, decisions: [] }
            exchanges.push(exchange)
            const emit = event => child.stdout.write(`${JSON.stringify(event)}\n`)
            child.stdin.on('data', chunk => { exchange.prompt = JSON.parse(chunk).message.content })
            child.stdin.on('finish', async () => {
                try {
                    emit({ event: 'init', conversation_id: conversation })
                    for (const [stepIdx, path] of [imagePath, neighbor].entries()) {
                        const response = await fetch(env.DSH_CLI_HOOK_URL, {
                            method: 'POST',
                            headers: { Authorization: `Bearer ${env.DSH_CLI_HOOK_TOKEN}`, 'Content-Type': 'application/json' },
                            body: JSON.stringify({ event: 'PreToolUse', input: {
                                conversationId: conversation, cwd, stepIdx,
                                toolCall: { name: 'read_file', args: JSON.stringify({ Path: path }) },
                            } }),
                        })
                        exchange.decisions.push(JSON.parse((await response.json()).stdout).decision)
                    }
                    emit({ event: 'step_update', step_update: { conversation_id: conversation, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '收到。' } })
                    emit({ event: 'result', result: { conversation_id: conversation, status: 'SUCCESS' } })
                    child.stdout.on('end', () => child.emit('close', 0, null))
                    child.stdout.end()
                } catch (error) {
                    child.emit('error', error)
                }
            })
            return child
        },
    }
    const flow = await setup(t, { controller: true, overrides: { jobs } })
    const { attachments, core, llm } = flow.h.ctx
    const adapter = llm.adapters.get('cli-agy').adapter
    const models = await adapter.listModels('cli-agy')
    assert.ok(models.some(model => model.id === MODEL))
    for (const model of models) assert.deepEqual(model.inputModalities, ['text', 'image'])
    assert.deepEqual((await adapter.resolveModel('cli-agy', MODEL)).inputModalities, ['text', 'image'])
    const [image] = await attachments.admitPromptContent([{
        type: 'image', mediaType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC',
    }])
    imagePath = await realpath(attachments.imageHostPath(image.attachment))
    neighbor = join(dirname(imagePath), 'development_fake_neighbor')
    await writeFile(neighbor, 'development_fake')
    t.after(core.sessionPolicy.add(() => ({ deny: [{ kinds: ['read'], under: dirname(imagePath) }] })))
    const id = 'cli-images'
    const handle = await flow.session(id)
    const turn = async (session, input) => {
        const { events } = await flow.turn(session, input, ok())
        assert.equal(lastTurnEnd(events).data.reason.kind, 'completed')
        return exchanges.at(-1)
    }
    const hint = `[图片附件（只读，请用 read_file 读取查看内容）：${imagePath}]`
    const first = await turn(handle, [{ type: 'text', text: '请看图' }, image])
    assert.ok(first.prompt.includes(hint))
    assert.deepEqual(first.decisions, ['allow', 'deny'])

    const second = await turn(handle, '再看上一轮那张图')
    assert.equal(second.resumed, true)
    assert.equal(second.prompt.includes(hint), false)
    assert.deepEqual(second.decisions, ['allow', 'deny'])

    const binding = adapter.deps.store.binding(id)
    await adapter.writeBinding(id, binding, { conversationId: null, lastMessageId: null, knownBoundary: null })
    const third = await turn(handle, '换新对话再看')
    assert.equal(third.resumed, false)
    assert.match(third.prompt, /以下是这段对话在交给你之前的记录/)
    assert.ok(third.prompt.includes(hint))
    assert.deepEqual(third.decisions, ['allow', 'deny'])

    const offloaded = await turn(await flow.session('cli-offloaded-image'), [{ type: 'text', text: '卸载后' }, { ...image, offloaded: true }])
    assert.equal(offloaded.prompt.includes(hint), false)
    assert.deepEqual(offloaded.decisions, ['deny', 'deny'])

    await rm(imagePath)
    const missing = await turn(handle, [{ type: 'text', text: '文件已经移除' }, image])
    assert.match(missing.prompt, /图片附件读取失败：取不到可读的附件文件/)
    assert.deepEqual(missing.decisions, ['deny', 'deny'])
    assert.equal(flow.reports.find(entry => entry.kind === 'cli/image-unavailable')?.data.attachmentId, image.attachment.attachmentId)
})

test('CLI 知会：下一轮带入，成功后签收，后续轮不再收到', async t => {
    const prompts = []
    const conversation = 'conv-notice'
    const jobs = {
        close() {},
        end: async () => false,
        prepare: async () => () => {
            const child = new EventEmitter()
            child.stdin = new PassThrough()
            child.stdout = new PassThrough()
            child.stdin.on('data', chunk => prompts.push(JSON.parse(chunk).message.content))
            child.stdin.on('finish', () => {
                const events = [
                    { event: 'init', conversation_id: conversation },
                    { event: 'step_update', step_update: { conversation_id: conversation, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '好了' } },
                    { event: 'result', result: { conversation_id: conversation, status: 'SUCCESS' } },
                ]
                child.stdout.on('end', () => child.emit('close', 0, null))
                child.stdout.end(events.map(event => JSON.stringify(event) + '\n').join(''))
            })
            return child
        },
    }
    const flow = await setup(t, { overrides: { jobs } })
    const id = 'cli-notice'
    const handle = await flow.session(id)
    const core = flow.h.ctx.core
    await core.sessions.setHub(id, { by: { kind: 'program', plugin: 'test' } })
    await core.attach('hub', 'notice', 'development_fake CLI 知会正文', {
        speaker: { kind: 'session', sessionId: 'development-fake-member' },
    })
    assert.deepEqual(prompts, [])
    const first = await flow.turn(handle, '第一轮', ok())
    assert.equal(lastTurnEnd(first.events).data.reason.kind, 'completed')
    assert.match(prompts[0], /development_fake CLI 知会正文/)
    await waitFor(() => !core.pending('hub', 'notice'), 'CLI 知会已签收')
    const second = await flow.turn(handle, '第二轮', ok())
    assert.equal(lastTurnEnd(second.events).data.reason.kind, 'completed')
    assert.doesNotMatch(prompts[1], /development_fake CLI 知会正文/)
    assert.match(prompts[0], /^（以下来自会话 development-fake-member，[^\n]*不是用户本人发言[^\n]*\n[^\n]*知会[^\n]*不用回[^\n]*\ndevelopment_fake CLI 知会正文$/m)
    assert.doesNotMatch(prompts[0], /【知会·/)
})

test('交接 resume true：CLI 换完对话自动收到提示，新进程不续接旧编号且带整理后的文档', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const { h } = flow
    const context = await h.ctx.plugin(ContextModule, { remindFrom: 0 })
    t.after(() => context.dispose())
    const handle = await flow.session('cli-resume')
    const first = await flow.turn(handle, '先做一轮', ok({ steps: [{ do: 'text', text: '旧对话' }, { do: 'stop' }] }))
    assert.equal(lastTurnEnd(first.events).data?.reason?.kind, 'completed', JSON.stringify({ reports: flow.reports, warnings: h.warnings }))
    const document = join(h.root, '交接.md')
    await writeFile(document, '整理之前')
    let release
    const ready = new Promise(resolve => { release = resolve })
    assert.deepEqual(await h.ctx.context.handoff('cli-resume', document, { ready, resume: true }), { scheduled: true })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(flow.spawned.length, 1, 'ready 未结束，不起新进程')
    await writeFile(document, '整理之后：继续推')
    release()
    await waitFor(async () => (await h.turnEnds('cli-resume')).length === 2, '新对话自动一轮', 400)
    assert.equal(flow.spawned.length, 2)
    assert.equal(flow.spawned[1].args.includes('--conversation'), false, '不续接旧对话')
    const start = (await readLog(first.logFile)).filter(item => item.kind === 'start').at(-1)
    assert.ok(start.prompt.includes('已换新对话') && start.prompt.includes(document))
    assert.ok(start.prompt.includes('整理之后：继续推') && !start.prompt.includes('整理之前'))
    const message = (await h.userMessages('cli-resume')).find(item => item.source.kind === ContextModule.HANDOFF_RESUME_SOURCE)
    assert.equal(message.source.kind, ContextModule.HANDOFF_RESUME_SOURCE)
    assert.equal(message.source.speaker.kind, 'program')
})

test('一轮：多段文字按段交出、最后一段是回复；用量取最后一次调模型的；会话目录、环境、转发换 key 和接开头上下文；真 key 哪里都没有', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-basic')
    const starts = []
    flow.h.ctx.core.hooks.on('turnStart', input => { starts.push(input) })
    const { log, events } = await flow.turn(handle, '看一眼示例目录', ok({
        steps: [
            { do: 'text', text: '先看一下。', usage: { input: 7000, output: 400, cacheRead: 0 } },
            { do: 'tool', name: 'run_command', args: { CommandLine: 'echo demo' }, output: 'demo' },
            { do: 'text', text: '结果如下：好。', usage: { input: 2251, output: 1134, cacheRead: 5554 } },
            { do: 'stop' },
        ],
    }))
    // 先看清这一轮会话里写了什么（排错时用）。
    t.diagnostic(JSON.stringify(events.map(event => event.type)))

    assert.equal(starts.length, 1)
    assert.equal(starts[0].turn, events.find(event => event.type === 'turn/start').data.turn)
    assert.deepEqual(starts[0].messages.map(message => message.id), events.filter(event => event.type === 'user/message' && event.data.source?.intent === 'prompt').map(event => event.data.id))
    assert.equal(flow.spawned.length, 1)
    const args = flow.spawned[0].args
    assert.equal(args[args.indexOf('--model') + 1], agyModel(MODEL, await flow.h.ctx.core.effort.of('cli-basic'), AGY_MODELS), '档位按会话的推理强度取')
    assert.equal(args.includes('--conversation'), false, '第一轮开新对话')
    assert.ok(args.includes('--dangerously-skip-permissions'))

    const start = log.find(entry => entry.kind === 'start')
    assert.ok(start, '假 agy 起来了')
    assert.equal(start.env.home, sessionHome(flow.dataRoot, 'cli-basic'))
    assert.equal(start.env.userprofile, start.env.home)
    assert.notEqual(start.env.apiKey, REAL_KEY, 'agy 只拿占位 key')
    assert.ok(typeof start.env.gitConfig === 'string' && start.env.gitConfig.endsWith('.gitconfig'))
    assert.ok(start.hooksFile, '写了 hooks.json')
    assert.match(start.mcp.mcpServers.dsh.serverUrl, /\/mcp$/)
    assert.match(start.prompt, /看一眼示例目录/)
    assert.equal(start.cwd, flow.h.workDirectory)

    assert.equal(flow.upstream.requests.length, 2, '两段文字各调一次模型')
    for (const request of flow.upstream.requests) {
        assert.equal(request.headers['x-goog-api-key'], REAL_KEY, '上游收到真 key')
        const parts = JSON.parse(request.body).systemInstruction.parts
        assert.match(parts.at(-1).text, new RegExp(OPENING_LEAD.slice(0, 12).replace(/[（）]/g, '.')), '开头上下文接在系统提示末尾')
    }

    const texts = replyTexts(events)
    assert.ok(texts.includes('先看一下。'), JSON.stringify(texts))
    assert.equal(texts.at(-1), '结果如下：好。')
    assert.equal(lastTurnEnd(events).data?.reason?.kind, 'completed')

    const homeText = await allText(join(flow.dataRoot, 'galatea-cli'))
    assert.equal(homeText.includes(REAL_KEY), false, '会话目录里没有真 key')
    assert.equal((await readFile(join(flow.h.root, 'fake', 'log-1.jsonl'), 'utf8')).includes(REAL_KEY), false, '假 agy 看到的都没有真 key')
    assert.equal(JSON.stringify(events).includes(REAL_KEY), false, 'DSH 会话日志里没有真 key')
    assert.equal(JSON.stringify(flow.reports).includes(REAL_KEY), false, '报告里没有真 key')
})

test('续接带对话编号、只交新的消息；对话找不到时 agy 悄悄开新的：当场停掉、从头交接再跑一次，之后续接新的编号', { timeout: 90_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-resume')
    await flow.turn(handle, '第一条：示例甲', ok({ steps: [{ do: 'text', text: '收到甲。' }, { do: 'stop' }] }))
    const second = await flow.turn(handle, '第二条：示例乙', ok({ steps: [{ do: 'text', text: '收到乙。' }, { do: 'stop' }] }))
    const resumed = flow.spawned[1].args
    assert.equal(resumed[resumed.indexOf('--conversation') + 1], 'conv-a')
    const prompt = second.log.find(entry => entry.kind === 'start').prompt
    assert.match(prompt, /示例乙/)
    assert.doesNotMatch(prompt, /示例甲/, '续接只交新的消息')

    const third = await flow.turn(handle, '第三条：示例丙', { conversationId: 'conv-b', known: [], steps: [{ do: 'sleep', ms: 300 }, { do: 'text', text: '收到丙。' }, { do: 'stop' }] })
    const starts = third.log.filter(entry => entry.kind === 'start')
    assert.equal(starts.length, 2, '停掉以后从头再起一次')
    assert.ok(starts[0].argv.includes('--conversation'))
    assert.equal(starts[1].argv.includes('--conversation'), false, '第二次开新对话')
    assert.match(starts[1].prompt, /示例甲/, '从头交接带上前面的历史')
    assert.match(starts[1].prompt, /示例丙/)
    assert.equal(replyTexts(third.events).at(-1), '收到丙。')
    assert.equal(lastTurnEnd(third.events).data?.reason?.kind, 'completed')
    const thirdTurn = lastTurnEnd(third.events).data.turn
    assert.deepEqual(await flow.h.ctx.core.replyOf('cli-resume', thirdTurn), { kind: 'reply', text: '收到丙。' }, '取重来那次钩子轮的定稿')
    await waitFor(async () => (await unsettledHookTurns(flow, 'cli-resume')).length === 0, '磁盘记录不再显示未结算轮')
    assertHookTurnsSettled(flow, 'cli-resume')

    await flow.turn(handle, '第四条：示例丁', ok({ conversationId: 'conv-b', steps: [{ do: 'text', text: '收到丁。' }, { do: 'stop' }] }))
    const fourth = flow.spawned.at(-1).args
    assert.equal(fourth[fourth.indexOf('--conversation') + 1], 'conv-b')
})

test('guards：主对话和子智能体里都拒；拿工具令牌直接请求 /mcp 照样拒；令牌不能串用；这一轮结束都失效', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const executed = []
    flow.h.ctx.core.tool(defineTool({
        name: 'probe_open', description: '打开一个文件', parameters: { path: { type: 'string' } }, output,
        execute: (args) => {
            executed.push(args.path)
            return '打开了'
        },
    }), { effect: 'read' })
    const seen = []
    const off = flow.h.ctx.core.hooks.on('toolBefore', (input) => {
        seen.push(input)
        return JSON.stringify(input.tool ?? {}).includes('secret-log') ? { deny: '示例日志不许读' } : {}
    })
    t.after(off)
    const handle = await flow.session('cli-guards')
    const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe_open', arguments: { path: 'D:/demo/secret-log.txt' } } }
    const { log } = await flow.turn(handle, '读一下', ok({
        steps: [
            { do: 'tool', name: 'read_file', args: { AbsolutePath: 'D:/demo/secret-log.txt' } },
            { do: 'subagent', conversationId: 'conv-sub', steps: [{ do: 'tool', name: 'read_file', args: { AbsolutePath: 'D:/demo/secret-log.txt' } }] },
            { do: 'tool', name: 'read_file', args: { AbsolutePath: 'D:/demo/ok.txt' }, output: '内容' },
            { do: 'http', target: 'mcp', token: 'mcp', body: rpc },
            { do: 'http', target: 'mcp', token: 'hook', body: rpc },
            { do: 'http', target: 'hook', token: 'mcp', body: { event: 'PreToolUse', input: {} } },
            { do: 'text', text: '读不了那份。' },
            { do: 'stop' },
        ],
    }))
    const pre = log.filter(entry => entry.kind === 'hook' && entry.event === 'PreToolUse')
    assert.deepEqual(pre.map(entry => entry.result.decision), ['deny', 'deny', 'allow'])
    assert.equal(pre[0].result.reason, '示例日志不许读')
    assert.equal(pre[1].input.conversationId, 'conv-sub', '第二次是子智能体的')
    assert.equal(seen.find(input => input.subagent === true)?.executor, 'cli', '子智能体的调用也交 toolBefore')

    const http = log.filter(entry => entry.kind === 'http')
    assert.equal(http[0].status, 200)
    assert.match(http[0].body, /示例日志不许读/, '直接请求 /mcp 也过 guards')
    assert.deepEqual(executed, [], '被拒的工具没执行')
    assert.equal(http[1].status, 401, '钩子令牌调不了 /mcp')
    assert.equal(http[2].status, 401, '工具令牌调不了 /cli-hooks')

    // 这一轮结束：三种令牌都作废。
    const start = log.find(entry => entry.kind === 'start')
    const mcpToken = start.mcp.mcpServers.dsh.headers.Authorization
    const after = await fetch(start.mcp.mcpServers.dsh.serverUrl, {
        method: 'POST',
        headers: { authorization: mcpToken, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify(rpc),
    })
    assert.equal(after.status, 401)
    const model = await fetch(`${start.env.baseUrl}/v1beta/models/${MODEL}-medium:streamGenerateContent?alt=sse`, { method: 'POST', body: '{}' })
    assert.ok(model.status === 401 || model.status === 400, `模型令牌作废：${model.status}`)
})

test('工具后的提示在下一次调模型前交出、只交一次；Stop 只在 fullyIdle 时判；照发原文保留并另追加核心定稿显示段', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const offs = [
        flow.h.ctx.core.hooks.on('toolAfter', ({ tool }) => (JSON.stringify(tool).includes('echo demo') ? { context: '工具后的提示：示例' } : {})),
        flow.h.ctx.core.hooks.on('turnEnd', ({ draft }) => (draft.includes('马上去') ? { reason: '先写清楚什么时候做', sentinel: true } : {}), { id: 'flow-check' }),
    ]
    const ends = []
    const settled = []
    offs.push(flow.h.ctx.core.hooks.on('turnEnd', ({ draft }) => {
        ends.push(draft)
        return {}
    }, { id: 'flow-count' }))
    offs.push(flow.h.ctx.core.hooks.on('turnSettled', ({ record }) => { settled.push(record) }, { id: 'flow-check' }))
    t.after(() => { for (const off of offs) off() })
    const handle = await flow.session('cli-stop')
    const { log, events } = await flow.turn(handle, '改一下', ok({
        steps: [
            { do: 'tool', name: 'run_command', args: { CommandLine: 'echo demo' }, output: 'demo' },
            { do: 'text', text: '查好了，我马上去改。', usage: { input: 900, output: 50, cacheRead: 300 } },
            { do: 'stop', fullyIdle: false },
            { do: 'stop', fullyIdle: true, then: [{ do: 'tool', name: 'run_command', args: { CommandLine: 'echo check' }, output: 'check' }, { do: 'text', text: '[照发]', usage: { input: 1000, output: 5, cacheRead: 900 } }] },
        ],
    }))
    const invocations = log.filter(entry => entry.kind === 'hook' && entry.event === 'PreInvocation')
    assert.match(JSON.stringify(invocations[0].result), /工具后的提示：示例/, '工具后的下一次调模型前交出')
    assert.deepEqual(invocations[1].result, {}, '只交一次')

    const stops = log.filter(entry => entry.kind === 'hook' && entry.event === 'Stop')
    assert.deepEqual(stops[0].result, {}, 'fullyIdle: false 不判')
    assert.equal(stops[1].result.decision, 'continue')
    assert.equal(ends[0], '查好了，我马上去改。')
    assert.equal(ends.length, 2, 'fullyIdle: false 那次不判；拦下以后再停一次时再判（拦过的那项不再判）')
    assert.equal(stops[2].result.decision, undefined, '拦过的那项不再拦')

    const texts = replyTexts(events)
    assert.ok(texts.includes('[照发]'), '交给 DSH 的模型原文保留照发标记')
    assert.equal(texts.at(-1), '查好了，我马上去改。', '最后另追加草稿定稿显示段')
    const end = lastTurnEnd(events)
    const turn = end.data.turn
    assert.deepEqual(await flow.h.ctx.core.replyOf('cli-stop', turn), { kind: 'reply', text: '查好了，我马上去改。', disposition: 'pass' })
    const pieces = await flow.h.ctx.core.replyPiecesOf('cli-stop', turn)
    assert.deepEqual(pieces.map(piece => piece.role), ['draft', 'sentinel', 'display'])
    assert.deepEqual(pieces.map(piece => [piece.step, piece.piece]), [[1, 0], [1, 1], [1, 2]], '块号对应实际出块顺序')
    assert.equal(new Set(pieces.map(piece => piece.hookTurn)).size, 1, '本轮身份引用同一钩子轮')

    await waitFor(() => settled.length > 0, 'turnSettled 交了')
    assertHookTurnsSettled(flow, 'cli-stop')
    const record = settled[0]
    assert.equal(record.ok, true)
    assert.equal(record.blocks.length, 1)
    assert.equal(record.final, '[照发]', '审核记录取模型最后写的文字')
    assert.equal(record.outcome, 'pass', '照发')
    assert.equal(record.disposition, 'pass')
    assert.ok(record.usage !== null && typeof record.usage === 'object', '用量分了阶段')
    assert.deepEqual(record.toolCalls.map(call => call.name), ['run_command'], '只记拦下以后调的工具')
})

test('中止不追加显示段，仍结算审核轮', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-aborted')
    const pending = flow.turn(handle, '停止这轮', ok({ steps: [{ do: 'hang' }] }))
    await waitFor(async () => flow.spawned.length === 1 && (await readLog(flow.spawned[0].env.FAKE_AGY_LOG)).some(entry => entry.kind === 'start'), '假 agy 已读到本轮输入')
    await waitFor(() => [...flow.hookTurns.values()].some(item => item.sessionId === 'cli-aborted'), '停止前钩子轮已 begin')
    handle.agent.cancel({ kind: 'user' }, { keepInbox: true })
    const { events } = await pending
    assert.notEqual(lastTurnEnd(events).data?.reason?.kind, 'completed')
    assert.equal(replyTexts(events).some(text => text.includes('display')), false)
    await waitFor(() => [...flow.hookTurns.values()].filter(item => item.sessionId === 'cli-aborted').every(item => item.settled === 1), '中止钩子轮结算了')
    assertHookTurnsSettled(flow, 'cli-aborted')
    assert.deepEqual(await unsettledHookTurns(flow, 'cli-aborted'), [], '磁盘记录仅作补充核对')
})

test('提前退出不悬着：起进程前 capacity 抛错，钩子轮照样结算', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t, { overrides: { capacity: { acquire: async () => { throw new Error('capacity boom') } } } })
    const handle = await flow.session('cli-early-exit')
    const { events } = await flow.turn(handle, '触发提前退出', ok())
    assert.notEqual(lastTurnEnd(events).data?.reason?.kind, 'completed')
    await waitFor(() => [...flow.hookTurns.values()].some(item => item.sessionId === 'cli-early-exit' && item.settled === 1), '起进程前失败的钩子轮已结算')
    assertHookTurnsSettled(flow, 'cli-early-exit')
    assert.deepEqual(await unsettledHookTurns(flow, 'cli-early-exit'), [], '磁盘记录仅作补充核对')
})

test('版本核对没过：不起进程，这一轮写明原因失败', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t, { overrides: { verify: async () => ({ ok: false, version: '9.9.9', reason: 'agy 是 9.9.9 版，还没核对过，先不跑' }) } })
    const handle = await flow.session('cli-version')
    const { events } = await flow.turn(handle, '试一下', ok({ steps: [{ do: 'text', text: '不该到这里' }] }))
    assert.equal(flow.spawned.length, 0)
    assert.notEqual(lastTurnEnd(events).data?.reason?.kind, 'completed')
    assert.match(JSON.stringify(lastTurnEnd(events)), /9\.9\.9/)
})

test('转发认不出的模型请求：回 400、不往外发、报 cli/forward-unrecognized，这一轮按版本问题失败', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-unrecognized')
    const { log, events } = await flow.turn(handle, '试一下', ok({ steps: [{ do: 'model', path: `/v1beta/models/${MODEL}:generateContent` }] }))
    const model = log.find(entry => entry.kind === 'model')
    assert.equal(model.status, 400)
    assert.equal(flow.upstream.requests.length, 0, '没往外发')
    assert.ok(flow.reports.some(entry => entry.kind === 'cli/forward-unrecognized'))
    assert.match(JSON.stringify(lastTurnEnd(events)), /CLI_VERSION|版本|认不出/)
})

test('短暂限流（429 不是按天的配额）：不关闸门，DSH 重试这一轮', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t, { config: { retry: { maxRetries: 2, initialSeconds: 1, maxMinutes: 1 } } })
    // 重试由上游的 llm-retry 插件按提供方的重试策略做，框架的测试设施默认不装。
    const retry = await flow.h.ctx.plugin(RetryModule.default ?? RetryModule, {})
    t.after(() => retry.dispose())
    const handle = await flow.session('cli-rate')
    flow.upstream.queue.push(googleError(429, 'RESOURCE_EXHAUSTED', 'Rate limited for demo metric'))
    const { events, log } = await flow.turn(handle, '试一下', ok({ steps: [{ do: 'text', text: '第二次好了。' }, { do: 'stop' }] }))
    assert.equal(flow.spawned.length, 2, '重试起了第二个进程')
    // 第一次已经开了对话、消息已经交出去：重试续接那段对话，只补一句请它回答，不把消息再发一遍。
    const starts = log.filter(entry => entry.kind === 'start')
    assert.ok(starts[1].argv.includes('--conversation'))
    assert.equal(starts[1].prompt.includes('试一下'), false, '同一条消息不发第二次')
    assert.match(starts[1].prompt, new RegExp(REASK_PROMPT.slice(0, 6)))
    assert.equal(await flow.h.ctx.core.quota.state('cli-rate'), 'ok')
    assert.equal(replyTexts(events).at(-1), '第二次好了。')
})

test('额度用完（按天的配额）：闸门关上，下一条消息不起进程', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-gate')
    flow.upstream.queue.push(googleError(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded for demo metric', PER_DAY))
    await flow.turn(handle, '试一下', ok({ steps: [{ do: 'text', text: '不该到这里' }] }))
    assert.equal(await flow.h.ctx.core.quota.state('cli-gate'), 'limited')
    const count = flow.spawned.length
    await flow.turn(handle, '再试', ok({ steps: [{ do: 'text', text: '不该到这里' }] }))
    assert.equal(flow.spawned.length, count, '闸门关着不起进程')
})

test('本人 /compact 直接回一句，旧缓存 /compact 委托进入 agy 模型请求', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-compact')
    const { events } = await flow.turn(handle, '/compact', ok(), { kind: 'user', principal: { kind: 'owner' } })
    assert.equal(flow.spawned.length, 0)
    assert.equal(replyTexts(events).at(-1), COMPACT_REPLY)

    const body = '/compact 保留第三章\n也保留尾声'
    const delegated = await flow.turn(handle, body, ok({ steps: [{ do: 'text', text: '已处理委托' }] }),
        { kind: 'user', speaker: { kind: 'user' } })
    assert.equal(flow.spawned.length, 1)
    const reason = lastTurnEnd(delegated.events).data.reason
    assert.equal(reason.kind, 'completed', JSON.stringify(reason))
    const prompt = delegated.log.find(entry => entry.kind === 'start').prompt
    assert.ok(prompt.includes(body))
    assert.ok(!prompt.startsWith('/'))
    assert.equal(flow.upstream.requests.length, 1)
    assert.equal(replyTexts(delegated.events).at(-1), '已处理委托')
})

test('重启打断：带着在跑标记的绑定，启动后补报 turn-failed、附一条提示、清掉标记', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t, {
        before: async (h) => {
            const domain = await h.ctx.storageDomain.open(cliDomainSpec)
            await domain.table('bindings').put('cli-interrupted', {
                driver: 'agy', conversationKey: 'key-1', conversationId: 'conv-old', lastMessageId: null, handoff: null,
                knownBoundary: null, usage: null, runningSince: Date.now() - 60_000, updatedAt: Date.now() - 60_000,
            })
            await domain.close?.()
        },
    })
    await waitFor(() => flow.reports.some(entry => entry.kind === 'turn-failed' && entry.sessionId === 'cli-interrupted'), '补报了')
    const attached = await flow.h.ctx.core.attachments('cli-interrupted')
    assert.match(JSON.stringify(attached), /重启打断/, '附了一条提示')
})

test('开头上下文改了以后续接：转发接的是最新的版本，这一轮的消息带变更说明；子智能体的工具后提示经 PostToolUse 交给子智能体', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    let persona = '示例人格：甲版'
    flow.h.ctx.core.segment({ name: '示例人格', order: 1, audience: 'opening', text: () => persona })
    const off = flow.h.ctx.core.hooks.on('toolAfter', ({ subagent }) => (subagent ? { context: '子智能体的提示：示例' } : {}))
    t.after(off)
    const handle = await flow.session('cli-segments')
    await flow.turn(handle, '第一条', ok({ steps: [{ do: 'text', text: '好。' }, { do: 'stop' }] }))
    assert.match(JSON.parse(flow.upstream.requests[0].body).systemInstruction.parts.at(-1).text, /甲版/)

    persona = '示例人格：乙版'
    const { log } = await flow.turn(handle, '第二条', ok({
        steps: [
            { do: 'subagent', conversationId: 'conv-sub', steps: [{ do: 'tool', name: 'run_command', args: { CommandLine: 'echo sub' } }, { do: 'text', text: '子智能体写完了' }] },
            { do: 'text', text: '好。' },
            { do: 'stop' },
        ],
    }))
    const latest = JSON.parse(flow.upstream.requests.at(-1).body).systemInstruction.parts.at(-1).text
    assert.match(latest, /乙版/, '续接时接的是最新的版本')
    assert.doesNotMatch(latest, /甲版/)
    assert.match(log.find(entry => entry.kind === 'start').prompt, /示例人格/, '这一轮的消息带变更说明')

    const invocations = log.filter(entry => entry.kind === 'hook' && entry.event === 'PreInvocation')
    const sub = invocations.find(entry => entry.input.conversationId === 'conv-sub')
    assert.match(JSON.stringify(sub.result), /子智能体的提示：示例/, '子智能体的下一次调模型前交出')
    const main = invocations.filter(entry => entry.input.conversationId !== 'conv-sub')
    assert.equal(main.some(entry => JSON.stringify(entry.result).includes('子智能体的提示')), false, '不交给主对话')
})

test('辅助请求（标题）：临时目录、不配工具、工具调用一律拒、转发不接开头上下文', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    // 辅助请求不走会话的收窄策略，剧情从 Host 的环境交给假 agy（底子环境取自 Host 进程）。
    const dir = join(flow.h.root, 'fake')
    const scenario = join(dir, 'helper-scenario.json')
    const logFile = join(dir, 'helper-log.jsonl')
    await writeFile(scenario, JSON.stringify(ok({ steps: [{ do: 'tool', name: 'read_file', args: { AbsolutePath: 'D:/demo/a.txt' } }, { do: 'text', text: '示例标题' }] })))
    process.env.FAKE_AGY_SCENARIO = scenario
    process.env.FAKE_AGY_LOG = logFile
    t.after(() => {
        delete process.env.FAKE_AGY_SCENARIO
        delete process.env.FAKE_AGY_LOG
    })
    const chunks = []
    for await (const chunk of flow.h.ctx.llm.stream({
        provider: 'cli-agy',
        model: MODEL,
        purpose: 'session-title',
        sessionId: 'cli-helper',
        system: '给这段对话起个标题',
        messages: [createUserMessage({ content: [{ type: 'text', text: '示例对话' }], source: { kind: 'user' } })],
    })) chunks.push(chunk)
    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.equal(text, '示例标题', JSON.stringify(chunks.at(-1)))

    const log = await readLog(logFile)
    const start = log.find(entry => entry.kind === 'start')
    assert.match(start.cwd, /dsh-cli-helper-/, '临时目录')
    assert.deepEqual(start.mcp, { mcpServers: {} }, '不配工具')
    assert.equal(log.find(entry => entry.kind === 'hook' && entry.event === 'PreToolUse').result.decision, 'deny')
    const parts = JSON.parse(flow.upstream.requests.at(-1).body).systemInstruction.parts
    assert.equal(parts.some(part => part.text.includes('DSH 会话开头上下文')), false, '辅助请求不接开头上下文')
    await assert.rejects(stat(start.cwd), '临时目录用完删掉')
})

test('agy 开起对话之前就失败（没读到 init）：消息不算交出，下一轮连同它一起交，不是补问', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-preinit')
    await flow.turn(handle, '第一条：示例戊', ok({ steps: [{ do: 'text', text: '收到戊。' }, { do: 'stop' }] }))
    const failed = await flow.turn(handle, '第二条：示例己', ok({ noInit: true, steps: [{ do: 'exit', code: 1 }] }))
    assert.notEqual(lastTurnEnd(failed.events).data?.reason?.kind, 'completed')
    const { log } = await flow.turn(handle, '第三条：示例庚', ok({ steps: [{ do: 'text', text: '收到己和庚。' }, { do: 'stop' }] }))
    const prompt = log.find(entry => entry.kind === 'start').prompt
    assert.match(prompt, /示例己/, '没交出去的那条这次一起交')
    assert.match(prompt, /示例庚/)
    assert.doesNotMatch(prompt, /示例戊/, '交出去过的不再交')
})

/** 原样往标准输出写的一行：主对话的一个 `error_message` 步（这一次运行中途的一次出错，比如调模型时流断了）。 */
function errorStepLine(conversationId, stepIndex) {
    return JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: conversationId, step_index: stepIndex, state: 'DONE', step_type: 'error_message' },
    })
}

test('续接的对话以前出过错：结局挂着旧错误，这一轮照样算成功，也不报认不出的错', { timeout: 90_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-old-error')
    await flow.turn(handle, '第一条：示例甲', ok({ steps: [{ do: 'text', text: '收到甲。' }, { do: 'stop' }] }))
    const { events } = await flow.turn(handle, '第二条：示例乙', ok({
        steps: [
            { do: 'text', text: '好的。' },
            { do: 'stop' },
            // agy 的 `result` 是整段对话的累计：这段对话以前出过错，这一轮没出错也挂着那条旧错误。
            { do: 'result', status: 'ERROR', error: 'The stream was interrupted earlier.', exit: 0 },
        ],
    }))
    assert.equal(flow.spawned.length, 2)
    const resumed = flow.spawned[1].args
    assert.equal(resumed[resumed.indexOf('--conversation') + 1], 'conv-a', '第二轮续接那段对话')
    assert.equal(replyTexts(events).at(-1), '好的。', '文字照常交出来')
    assert.equal(lastTurnEnd(events).data?.reason?.kind, 'completed', '这一轮成功')
    assert.equal(flow.reports.some(entry => entry.kind === 'cli/unrecognized-error'), false, '也不报认不出的错')
})

test('出错以后没再写文字：这一轮按失败结束，错误码 CLI_TURN_FAILED', { timeout: 60_000 }, async (t) => {
    const flow = await setup(t)
    const handle = await flow.session('cli-error-last')
    const { events } = await flow.turn(handle, '答一半', ok({
        steps: [
            { do: 'text', text: '先写了一段的。' },
            { do: 'noise', line: errorStepLine('conv-a', 9) },
            { do: 'result', status: 'ERROR', error: 'The stream was interrupted midway.', exit: 0 },
        ],
    }))
    const end = lastTurnEnd(events)
    assert.equal(end?.data?.reason?.kind, 'error', '这一轮按失败结束')
    assert.equal(end?.data?.reason?.error?.code, 'CLI_TURN_FAILED', '真失败照旧按这一轮的失败处理')
    const texts = replyTexts(events)
    if (texts.length > 0) assert.equal(texts.at(-1), '先写了一段的。', '失败时不追加最终显示段')
})
