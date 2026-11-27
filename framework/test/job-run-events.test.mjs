/**
 * 原生命令事件模块：校验口令行、同步读取作业 stderr、串行报告，并覆盖前台结果与热重载扫描。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createJobRunEvents, parseJobRunLine } from '../core/job-run-events.js'

const TOKEN = 'token-s1'
const sessionId = 's-1'
const valid = (overrides = {}) => ({
    runId: 'run-1', kind: 'limit-hit', limitMB: 128, errorCode: null, pid: 7,
    startedAt: 100, terminated: true, command: 'demo.ps1', ...overrides,
})
const line = (event, token = TOKEN) => `[galatea-job-run#${token}] ${JSON.stringify(event)}`
const turn = () => new Promise(resolve => setImmediate(resolve))

function setup(options = {}) {
    const shared = options.shared ?? { env: new WeakMap(), seen: new Map(), lossyJobs: new Set() }
    const reports = []
    const rows = new Map()
    if (!options.noToken) rows.set('seed', { sessionId, token: TOKEN, at: 0 })
    const chunksByJob = new Map()
    const reads = []
    const table = {
        get: key => rows.get(key),
        put: async (key, value) => {
            if (options.writeFails) throw new Error('disk full')
            rows.set(key, value)
        },
        delete: key => rows.delete(key),
        entries: () => rows.entries(),
    }
    const module = createJobRunEvents({
        tokens: () => table,
        report: (kind, detail) => reports.push({ kind, ...detail }),
        isNativeSession: async id => {
            if (options.nativeGate) await options.nativeGate()
            return id.startsWith('s-')
        },
        toolCallOfJob: options.toolCallOfJob ?? (async (_owner, jobId) => options.toolCalls?.[jobId] ?? null),
        jobRegisteredForCall: async (_owner, callId) => options.registeredCalls?.has(callId) ?? false,
        now: options.now ?? (() => 10_000),
        shared,
    })
    const readAt = (id, from, owner) => {
        reads.push({ id, from, owner })
        const job = chunksByJob.get(id)
        if (!job) throw new Error(`unknown job ${id}`)
        if (job.owner !== undefined && job.owner !== owner) throw new Error(`job ${id} belongs to another session`)
        return { chunks: job.chunks, next: job.next, lossy: job.lossy ?? false }
    }
    async function loaded() {
        await module.load()
        if (!options.noToken) await module.ensureToken(sessionId)
        return module
    }
    function output({ id = 'pwsh-1', owner = sessionId, chunks, lossy = false }) {
        chunksByJob.set(id, { owner, chunks, next: chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text), 0), lossy })
        module.onJobEvent({ type: 'registered', job: { id, owner } }, readAt)
        module.onJobEvent({ type: 'output', id, owner, total: 1 }, readAt)
        return id
    }
    return { module, reports, rows, table, chunksByJob, reads, readAt, loaded, output, shared }
}

test('存储域存口令记录；解析只认口令对得上的行，并校验事件字段', () => {
    assert.equal(parseJobRunLine(line(valid()), TOKEN).ok, true)
    assert.equal(parseJobRunLine(line(valid(), 'other'), TOKEN), null)
    assert.equal(parseJobRunLine('[galatea-job-run] plain', TOKEN), null)
    assert.equal(parseJobRunLine(line(valid()), null), null)
    assert.equal(parseJobRunLine(`[galatea-job-run#${TOKEN}] {bad`, TOKEN).ok, false)
    assert.match(parseJobRunLine(`[galatea-job-run#${TOKEN}] {bad`, TOKEN).reason, /JSON/)
    assert.match(parseJobRunLine(line(valid({ kind: 'other' })), TOKEN).reason, /kind/)
    assert.match(parseJobRunLine(line(valid({ limitMB: null })), TOKEN).reason, /limitMB/)
    assert.match(parseJobRunLine(line(valid({ kind: 'spawn-failed', limitMB: null, pid: 12, terminated: undefined })), TOKEN).reason, /pid/)
    assert.match(parseJobRunLine(line(valid({ kind: 'guard-missing', limitMB: 128, terminated: undefined })), TOKEN).reason, /limitMB/)
    assert.match(parseJobRunLine(line(valid({ kind: 'spawn-failed', limitMB: 128, pid: null, terminated: undefined })), TOKEN).reason, /limitMB/)
    assert.match(parseJobRunLine(line(valid({ terminated: undefined })), TOKEN).reason, /terminated/)
})

test('stdout 中看似事件的带口令行不报告；stderr 缺口令或口令不符也不报告', async t => {
    const x = setup()
    await x.loaded()
    x.output({ chunks: [
        { text: `${line(valid())}\n`, channel: 'stdout' },
        { text: '[galatea-job-run] plain\n', channel: 'stderr' },
        { text: `${line(valid(), 'wrong')}\n`, channel: 'stderr' },
    ] })
    await turn()
    assert.deepEqual(x.reports, [])
})

test('跨 output 拼完整行、单作业多事件及 pid 相同但 startedAt 不同各自报告', async t => {
    const x = setup({ toolCalls: { 'pwsh-1': 'call-1' } })
    await x.loaded()
    const first = line(valid())
    x.chunksByJob.set('pwsh-1', { owner: sessionId, chunks: [{ text: first.slice(0, 20), channel: 'stderr' }], next: 20 })
    x.module.onJobEvent({ type: 'registered', job: { id: 'pwsh-1', owner: sessionId } }, x.readAt)
    x.module.onJobEvent({ type: 'output', id: 'pwsh-1', owner: sessionId }, x.readAt)
    x.chunksByJob.set('pwsh-1', { owner: sessionId, chunks: [{ text: `${first.slice(20)}\n`, channel: 'stderr' }], next: Buffer.byteLength(first) })
    x.module.onJobEvent({ type: 'output', id: 'pwsh-1', owner: sessionId }, (id, from, owner) => {
        assert.equal(from, 20)
        return { chunks: x.chunksByJob.get(id).chunks, next: x.chunksByJob.get(id).next, lossy: false }
    })
    const other = valid({ runId: 'run-2', startedAt: 101, pid: 7, command: 'other.ps1' })
    x.chunksByJob.set('pwsh-1', { owner: sessionId, chunks: [{ text: `${line(other)}\n`, channel: 'stderr' }], next: 999 })
    x.module.onJobEvent({ type: 'output', id: 'pwsh-1', owner: sessionId }, (id, from) => ({ chunks: x.chunksByJob.get(id).chunks, next: 999, lossy: false }))
    await turn()
    const rows = x.reports.filter(item => item.kind === 'core/native-memory-limit-hit')
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map(item => item.data.command), ['demo.ps1', 'other.ps1'])
    assert.equal(rows[0].data.toolCallId, 'call-1')
    assert.notEqual(rows[0].data.subject, rows[1].data.subject)
    assert.equal(Object.hasOwn(rows[0], 'subject'), false)
    assert.equal(Object.hasOwn(rows[1], 'subject'), false)
})

test('同一作业两行分开报告；损坏 JSON、未知 kind 和矛盾事件报 bad-event', async t => {
    const x = setup()
    await x.loaded()
    const badRows = [
        `[galatea-job-run#${TOKEN}] {bad`,
        line(valid({ kind: 'mystery' })),
        line(valid({ limitMB: null })),
    ]
    const good = [valid({ runId: 'one', pid: 2 }), valid({ runId: 'two', pid: 3 })]
    x.output({ chunks: [{ text: [...badRows, ...good.map(event => line(event))].join('\n') + '\n', channel: 'stderr' }] })
    await turn()
    assert.equal(x.reports.filter(item => item.kind === 'core/native-job-run-bad-event').length, 3)
    assert.equal(x.reports.filter(item => item.kind === 'core/native-memory-limit-hit').length, 2)
})

test('同一作业 lossy 只报告一次；gapBefore 清空半行，超长无换行 stderr 报 lossy', async t => {
    const x = setup()
    await x.loaded()
    x.output({ id: 'gap', lossy: true, chunks: [
        { text: line(valid()).slice(0, 10), channel: 'stderr' },
        { text: `${line(valid({ runId: 'after-gap' }))}\n`, channel: 'stderr', gapBefore: true },
    ] })
    x.module.onJobEvent({ type: 'output', id: 'gap', owner: sessionId }, x.readAt)
    x.module.onJobEvent({ type: 'output', id: 'gap', owner: sessionId }, x.readAt)
    x.chunksByJob.set('long', { owner: sessionId, chunks: [{ text: 'x'.repeat(64 * 1024 + 1), channel: 'stderr' }], next: 70000 })
    x.module.onJobEvent({ type: 'registered', job: { id: 'long', owner: sessionId } }, x.readAt)
    x.module.onJobEvent({ type: 'output', id: 'long', owner: sessionId }, x.readAt)
    await turn()
    const lossy = x.reports.filter(item => item.kind === 'core/native-job-run-lossy')
    assert.equal(lossy.length, 2)
    assert.equal(lossy.find(item => item.data.jobId === 'gap').data.reason, '作业输出被裁掉')
    assert.equal(x.reports.filter(item => item.kind === 'core/native-memory-limit-hit').length, 1)
})

test('前台作业 output 与 post-execute 两入口按 runId 去重；stderr 结果及 truncated 均处理', async t => {
    const x = setup()
    await x.loaded()
    const eventLine = `${line(valid())}\n`
    x.output({ id: 'foreground', chunks: [{ text: eventLine, channel: 'stderr' }] })
    x.module.onPostExecute({ name: 'pwsh', callId: 'call-1', agent: { id: sessionId } }, { value: { stderr: { text: eventLine, truncated: false } } })
    x.module.onPostExecute({ name: 'pwsh', callId: 'call-2', agent: { id: sessionId } }, { value: { stderr: { text: 'partial', truncated: true } } })
    await turn()
    assert.equal(x.reports.filter(item => item.kind === 'core/native-memory-limit-hit').length, 1)
    assert.ok(x.reports.some(item => item.kind === 'core/native-job-run-lossy' && item.data.toolCallId === 'call-2'))
})

test('只有 ABORTED 且本次执行交过口令与上限才报告可能漏收', async t => {
    const x = setup({ registeredCalls: new Set(['registered']) })
    await x.loaded()
    const exec = (callId, token = Symbol(callId)) => ({ name: 'pwsh', callId, token, agent: { id: sessionId } })
    const cancelled = exec('cancelled')
    x.module.noteEnv(cancelled.token, { token: TOKEN, limitMB: 128 })
    x.module.onPostExecute(cancelled, { error: { info: { code: 'ABORTED' } } })
    const before = exec('before')
    x.module.noteEnv(before.token, { token: TOKEN, limitMB: 128 })
    x.module.onPostExecute(before, { error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } })
    const other = exec('other')
    x.module.noteEnv(other.token, { token: TOKEN, limitMB: 128 })
    x.module.onPostExecute(other, { error: { info: { code: 'FAILED' } } })
    x.module.onPostExecute(exec('no-env'), { error: { info: { code: 'ABORTED' } } })
    const noLimit = exec('no-limit')
    x.module.noteEnv(noLimit.token, { token: TOKEN, limitMB: null })
    x.module.onPostExecute(noLimit, { error: { info: { code: 'ABORTED' } } })
    const registered = exec('registered')
    x.module.noteEnv(registered.token, { token: TOKEN, limitMB: 128 })
    x.module.onPostExecute(registered, { error: { info: { code: 'ABORTED' } } })
    const invalid = exec('invalid', 'not-a-symbol')
    x.module.noteEnv(invalid.token, { token: TOKEN, limitMB: 128 })
    x.module.onPostExecute(invalid, { error: { info: { code: 'ABORTED' } } })
    await turn()
    const rows = x.reports.filter(item => item.kind === 'core/native-job-run-lossy')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].data.toolCallId, 'cancelled')
})

test('核心重载后，旧实例记下的执行环境由新实例接手', async t => {
    const old = setup()
    await old.loaded()
    const exec = { name: 'pwsh', callId: 'across-reload', token: Symbol('across-reload'), agent: { id: sessionId } }
    old.module.noteEnv(exec.token, { token: TOKEN, limitMB: 128 })
    old.module.dispose()
    const fresh = setup({ shared: old.shared })
    await fresh.loaded()
    fresh.module.onPostExecute(exec, { error: { info: { code: 'ABORTED' } } })
    await turn()
    assert.equal(fresh.reports.filter(item => item.kind === 'core/native-job-run-lossy').length, 1)
    assert.equal(old.reports.length, 0)
})

test('去重标记跨实例保留', async t => {
    const old = setup({ toolCalls: { 'prior-loss': 'c' } })
    await old.loaded()
    old.output({ id: 'prior-loss', lossy: true, chunks: [] })
    await turn()
    assert.ok(old.shared.seen.has(`lossy:call:${sessionId}:c`))
    old.module.dispose()
    const fresh = setup({ shared: old.shared })
    await fresh.loaded()
    const exec = { name: 'pwsh', callId: 'c', token: Symbol('c'), agent: { id: sessionId } }
    fresh.module.noteEnv(exec.token, { token: TOKEN, limitMB: 128 })
    fresh.module.onPostExecute(exec, { error: { info: { code: 'ABORTED' } } })
    await turn()
    assert.equal(fresh.reports.filter(item => item.kind === 'core/native-job-run-lossy').length, 0)
})

test('查作业是哪次调用出错或一直不回，漏收照报，不挡后面的事件', async t => {
    const failing = setup({ toolCallOfJob: async () => { throw new Error('读事件失败') } })
    await failing.loaded()
    failing.output({ id: 'lookup-fails', lossy: true, chunks: [{ text: `${line(valid())}
`, channel: 'stderr' }] })
    await turn()
    assert.equal(failing.reports.filter(item => item.kind === 'core/native-job-run-lossy').length, 1)
    assert.equal(failing.reports.filter(item => item.kind === 'core/native-memory-limit-hit').length, 1)
    assert.equal(failing.reports.filter(item => item.kind === 'core/native-job-run-unmonitored').length, 0)

    t.mock.timers.enable({ apis: ['setTimeout'] })
    let lookups = 0
    const hanging = setup({ toolCallOfJob: () => { lookups++; return new Promise(() => {}) } })
    await hanging.loaded()
    hanging.output({ id: 'lookup-hangs', lossy: true, chunks: [] })
    hanging.chunksByJob.set('lookup-hangs', { owner: sessionId, chunks: [
        { text: `${line(valid({ runId: 'after-1' }))}\n${line(valid({ runId: 'after-2' }))}\n`, channel: 'stderr' },
    ], next: 1000 })
    hanging.module.onJobEvent({ type: 'output', id: 'lookup-hangs', owner: sessionId }, hanging.readAt)
    await turn()
    t.mock.timers.tick(5000)
    await turn()
    await turn()
    assert.equal(hanging.reports.filter(item => item.kind === 'core/native-job-run-lossy').length, 1)
    assert.equal(hanging.reports.filter(item => item.kind === 'core/native-memory-limit-hit').length, 2)
    assert.equal(lookups, 1)
})

test('卸载以后，已经排着的报告不再发出', async t => {
    const x = setup()
    await x.loaded()
    x.output({ id: 'queued', lossy: true, chunks: [{ text: `${line(valid())}\n`, channel: 'stderr' }] })
    x.module.dispose()
    await turn()
    assert.equal(x.reports.length, 0)
})

test('口令并发生成只写一次，写盘失败不抛且交 null，重载维持同一口令', async () => {
    const x = setup()
    const [first, second] = await Promise.all([x.module.ensureToken(sessionId), x.module.ensureToken(sessionId)])
    assert.equal(first, second)
    assert.equal(x.module.tokenOf(sessionId), first)
    const restarted = createJobRunEvents({
        tokens: () => x.table,
        report: (kind, detail) => x.reports.push({ kind, ...detail }),
        isNativeSession: async () => true,
        toolCallOfJob: async () => null,
        jobRegisteredForCall: async () => false,
    })
    await restarted.load()
    assert.equal(await restarted.ensureToken(sessionId), first)
    const failed = setup({ writeFails: true })
    assert.equal(await failed.module.ensureToken(sessionId), null)
    assert.equal(failed.module.tokenOf(sessionId), null)
    assert.ok(failed.reports.some(item => item.kind === 'core/native-job-run-no-token' && item.data.cause === 'write-failed'))
})

test('noteMissingToken 每会话一小时一次；unknown-job 按 removed 处理，其他 read 错误报 unmonitored', async t => {
    let now = 100_000
    const x = setup({ noToken: true, now: () => now })
    await x.loaded()
    x.module.noteMissingToken(sessionId)
    x.module.noteMissingToken(sessionId)
    assert.equal(x.reports.filter(item => item.kind === 'core/native-job-run-no-token').length, 1)
    now += 60 * 60 * 1000
    x.module.noteMissingToken(sessionId)
    assert.equal(x.reports.filter(item => item.kind === 'core/native-job-run-no-token').length, 2)
    x.module.onJobEvent({ type: 'output', id: 'gone', owner: sessionId }, () => { throw new Error('unknown job gone') })
    x.module.onJobEvent({ type: 'output', id: 'broken', owner: sessionId }, () => { throw new Error('storage unavailable') })
    assert.equal(x.reports.filter(item => item.kind === 'core/native-job-run-unmonitored').length, 1)
})

test('同一作业多块输出报告顺序一致；spawn-failed 的不同 runId 与不同 subject 不合并', async t => {
    const x = setup()
    await x.loaded()
    const ev = [
        valid({ kind: 'spawn-failed', limitMB: null, pid: null, runId: 'failed-a', terminated: undefined, command: 'a.ps1' }),
        valid({ kind: 'spawn-failed', limitMB: null, pid: null, runId: 'failed-b', terminated: undefined, command: 'b.ps1' }),
    ]
    x.output({ chunks: ev.map(item => ({ text: `${line(item)}\n`, channel: 'stderr' })) })
    await turn()
    const failed = x.reports.filter(item => item.kind === 'core/native-job-run-failed')
    assert.deepEqual(failed.map(item => item.data.runId), ['failed-a', 'failed-b'])
    assert.notEqual(failed[0].data.subject, failed[1].data.subject)
    assert.equal(Object.hasOwn(failed[0], 'subject'), false)
    assert.equal(Object.hasOwn(failed[1], 'subject'), false)
})
