// T28c：只替换外部模型/SDK，核心、AgentLoop、会话持久化和存储域均为真实设施。
// 强退只针对本测试创建的子进程；标记文件只传观察值，不创建或修补产品记录。
import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createReplies, repliesDomainSpec } from '../core/replies.js'
import { AgentSdkAdapter } from '../../agent-sdk/adapter.js'
import { bindingDomainSpec } from '../../agent-sdk/index.js'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { makeHarness, textReply, waitFor, withTimeout } from './harness.mjs'

const DAY = 24 * 60 * 60 * 1000
const resources = new WeakMap()
const prompt = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const poll = (predicate, label, ms = 30000) => withTimeout(waitFor(predicate, label, Math.ceil(ms / 50)), label, ms + 1000)
const rows = (host, name) => [...host.replyDomain.table(name).entries()].map(([, row]) => structuredClone(row))
const turnRow = (host, id, turn) => rows(host, 'turns').find(row => row.sessionId === id && (turn === undefined || row.turn === turn))
const deferred = () => {
    let release
    const promise = new Promise(resolve => { release = resolve })
    return { promise, release }
}

async function openHost(t, root, { beforeCore, ...options } = {}) {
    const cleanups = []
    const h = await withTimeout(makeHarness({ after: cleanup => cleanups.push(cleanup) }, { root, controller: true, core: false, ...options }), '装配真实 Host')
    let closed = false
    const host = {
        ...h,
        cleanups,
        async close() {
            if (closed) return
            closed = true
            for (const cleanup of cleanups.splice(0).reverse()) await withTimeout(Promise.resolve().then(cleanup), '关闭真实 Host', 60000)
        },
    }
    resources.get(t)?.hosts.push(host)
    if (beforeCore) await withTimeout(beforeCore(host), '启动核心前安装观察/故障注入')
    await withTimeout(h.mountCore(), '装载核心并完成启动收尾', 60000)
    host.replyDomain = h.ctx.storageDomain.get(repliesDomainSpec.name)
    return host
}

async function newRoot(t) {
    const root = await withTimeout(mkdtemp(join(tmpdir(), 'mind-framework-final-reply-recovery-')), '创建独立持久根目录')
    if (!resources.has(t)) {
        const entry = { hosts: [], roots: [], children: [] }
        resources.set(t, entry)
        t.after(async () => {
            for (const { child, exit } of entry.children) {
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
                await withTimeout(exit, '删除临时根目录前确认故障进程退出')
            }
            for (const host of entry.hosts.reverse()) await withTimeout(host.close(), '测试结束时关闭真实 Host', 60000)
            for (const path of entry.roots) {
                assert.equal(dirname(resolve(path)), resolve(tmpdir()), '只删除本测试创建的临时根目录')
                assert.ok(basename(path).startsWith('mind-framework-final-reply-recovery-'))
                await withTimeout(rm(path, { recursive: true, force: true, maxRetries: 3 }), '删除本测试临时根目录')
            }
        })
    }
    resources.get(t).roots.push(root)
    return root
}

async function coldReply(host, id, turn) {
    const events = await withTimeout(host.ctx.core.readEvents(id), `${id} 冷读真实事件`)
    return withTimeout(host.ctx.core.replyOf(id, turn, events), `${id} 冷读回复`)
}

async function runNative(host, id, { draft = '草稿', final = '完整重写', block = true, finalGate } = {}) {
    const agent = await withTimeout(host.createSession(id), `${id} 创建会话`)
    if (block) host.ctx.core.hooks.on('turnEnd', input => input.sessionId === id && input.draft === draft ? { reason: 'development_fake：请重写', sentinel: false } : undefined, { id: `stop-${id}` })
    host.adapter.scripts.push(() => textReply(draft))
    if (block) host.adapter.scripts.push(async function* () {
        if (finalGate) await withTimeout(finalGate, `${id} 等待继续重写`)
        yield* textReply(final)
    })
    agent.followup(prompt(`问题-${id}`))
    await poll(async () => (await withTimeout(host.turnEnds(id), `${id} 查询轮末`)).length === 1, `${id} 轮结束`)
    const [end] = await withTimeout(host.turnEnds(id), `${id} 读取轮末`)
    assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason))
    assert.equal(await withTimeout(host.ctx.sessions.flush(agent.session), `${id} 刷出真实日志`), true)
    return { turn: end.data.turn, reply: await withTimeout(host.ctx.core.replyOf(id, end.data.turn), `${id} 实时读回复`) }
}

// SDK 是外部世界的 development_fake。AgentSdkAdapter（包括缓存、Stop、绑定、出块）不替换。
function developmentSdk() {
    const calls = []
    function query({ prompt: input, options }) {
        const queue = []
        let wake
        let closed = false
        const emit = value => { queue.push(value); wake?.(); wake = undefined }
        const call = { sent: [], failure: null }
        calls.push(call)
        const iterator = input[Symbol.asyncIterator]()
        const closing = deferred()
        call.running = (async () => {
            while (!closed) {
                const next = await withTimeout(Promise.race([iterator.next(), closing.promise.then(() => ({ done: true }))]), 'development_fake SDK 等输入', 60000)
                if (next.done) break
                const message = next.value
                call.sent.push(message)
                let last
                for (const text of ['SDK 原稿', 'SDK 完整重写']) {
                    last = text
                    emit({ type: 'assistant', parent_tool_use_id: null, session_id: 'development-fake-cc', user_message_uuid: message.uuid, message: { content: [{ type: 'text', text }] } })
                    const results = []
                    for (const group of options.hooks?.Stop ?? []) for (const hook of group.hooks) {
                        results.push(await withTimeout(hook({ hook_event_name: 'Stop', last_assistant_message: text }), 'development_fake SDK Stop', 60000))
                    }
                    const blocks = results.filter(result => result?.decision === 'block')
                    if (!blocks.length) break
                    for (const block of blocks) emit({ type: 'user', message: { content: `Stop hook feedback:\n${block.reason}` } })
                }
                emit({ type: 'result', subtype: 'success', is_error: false, result: last, session_id: 'development-fake-cc', user_message_uuid: message.uuid, user_message_uuids: [message.uuid], usage: { input_tokens: 3, output_tokens: 2 } })
            }
        })().catch(error => { call.failure = error; emit(null) })
        return {
            async next() {
                while (!queue.length && !closed) await withTimeout(new Promise(resolve => { wake = resolve }), 'development_fake SDK 等输出', 60000)
                const value = queue.shift()
                return value == null ? { done: true } : { done: false, value }
            },
            [Symbol.asyncIterator]() { return this },
            close() { closed = true; closing.release(); emit(null) },
            async interrupt() { this.close() },
        }
    }
    return { query, calls }
}

async function sdkSession(host, id, { retryOriginalInput = false } = {}) {
    const sdk = developmentSdk()
    const domain = await withTimeout(host.ctx.storageDomain.open(bindingDomainSpec), '打开真实 SDK 绑定域')
    const adapter = new AgentSdkAdapter({ models: [{ id: 'opus', name: 'Opus' }], contextWindow: 100000, handoffChars: 10000, idleMinutes: 30, backgroundHours: 6, permissionMode: 'auto', defaultCwd: host.workDirectory, retry: { maxRetries: 0, initialSeconds: 30, maxMinutes: 10 } }, {
        loadSdk: () => sdk,
        bindings: domain.table('bindings'),
        hooks: host.ctx.core.hooks,
        turns: host.ctx.core.turns,
        effortOf: sessionId => host.ctx.core.effort.of(sessionId),
        resolve: host.ctx.core.provenance.resolve,
        classify: message => host.ctx.core.classify(message),
        sourceAudience: message => host.ctx.core.sourceAudience(message),
        cwdOf: () => host.workDirectory,
        env: () => ({}),
    })
    host.cleanups.push(async () => {
        adapter.close()
        for (const call of sdk.calls) await withTimeout(call.running, '关闭 development_fake SDK 输入循环')
        await withTimeout(domain.close(), '关闭真实 SDK 绑定域')
    })
    const provider = 'development_fake-sdk-recovery'
    const requests = []
    // development_fake 模型边界可在新 DSH 轮里重送原请求；不替换真实 adapter 的任何方法。
    const boundary = new class extends LlmAdapter {
        resolveModel(...args) { return adapter.resolveModel(...args) }
        stream(options) {
            requests.push(options)
            return adapter.stream({ ...options, messages: retryOriginalInput ? requests[0].messages : options.messages })
        }
    }()
    host.ctx.llm.registerAdapter([provider], boundary)
    host.ctx.core.executors.register({
        id: 'agent-sdk-recovery', handles: selection => selection.provider === provider,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true, usage: sessionId => adapter.usage(sessionId), newConversation: (sessionId, document) => adapter.newConversation(sessionId, document) },
        optional: { hooks: ['turnStart', 'toolBefore', 'toolAfter', 'turnEnd', 'turnSettled'], finalDisplay: true },
    })
    const agent = await withTimeout(host.createSession(id), `${id} 创建真实 SDK 会话`)
    agent.model.select({ provider, model: 'opus' })
    host.ctx.core.hooks.on('turnEnd', input => input.sessionId === id && input.draft === 'SDK 原稿' ? { reason: 'development_fake：重写 SDK 原稿', sentinel: false } : undefined, { id: `sdk-check-${id}` })
    return { agent, adapter, sdk, provider, requests }
}

async function startCrash(t, root, mode) {
    const child = spawn(process.execPath, ['--import', new URL('../../test-support/register.mjs', import.meta.url).href, fileURLToPath(import.meta.url)], {
        stdio: 'inherit', env: { ...process.env, FINAL_REPLY_RECOVERY_CHILD_ROOT: root, FINAL_REPLY_RECOVERY_CHILD_MODE: mode },
    })
    const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })) })
    exit.catch(() => {})
    resources.get(t).children.push({ child, exit })
    let snapshot
    await poll(async () => {
        if (child.exitCode !== null) throw new Error(`故障进程提前退出：${child.exitCode}`)
        try { snapshot = JSON.parse(await withTimeout(readFile(join(root, 'crash-ready.json'), 'utf8'), '读取故障进程观察值')); return true }
        catch (error) { if (error.code === 'ENOENT') return false; throw error }
    }, `故障进程 ${mode} 准备完成`, 60000)
    assert.equal(child.kill('SIGKILL'), true, '只终止本测试启动的故障进程')
    await withTimeout(exit, '确认故障进程已经退出')
    return snapshot
}

async function publishCrash(root, value) {
    await withTimeout(writeFile(join(root, 'crash-ready.json'), JSON.stringify(value)), '交出强退前观察值')
    await withTimeout(new Promise(() => {}), '故障进程等待父测试强退', 90000)
}

if (process.env.FINAL_REPLY_RECOVERY_CHILD_ROOT) {
    test('development_fake：真实故障进程，由父测试按观察条件强退', async t => {
        const root = process.env.FINAL_REPLY_RECOVERY_CHILD_ROOT
        const mode = process.env.FINAL_REPLY_RECOVERY_CHILD_MODE
        const host = await withTimeout(openHost(t, root), '故障进程启动真实 Host')
        const held = deferred()
        t.after(async () => { held.release(); await withTimeout(host.close(), '故障进程异常清理', 60000) })
        if (mode === 'held-write') {
            const agent = await withTimeout(host.createSession('held-write'), '创建挂起写入会话')
            host.ctx.core.hooks.on('turnEnd', () => ({ reason: '拦截', sentinel: false }), { id: 'held-write-check' })
            host.adapter.scripts.push(() => textReply('草稿'), () => textReply('模型不得看到拦下'))
            const table = host.replyDomain.table('hook_turns')
            const put = table.put.bind(table)
            const entered = deferred()
            t.mock.method(table, 'put', async (...args) => {
                if (args[1].checks.some(check => check.kind === 'block')) { entered.release(); await withTimeout(held.promise, '挂起 block 写入', 90000); throw new Error('development_fake：进程退出未落盘') }
                return put(...args)
            })
            agent.followup(prompt('挂起写入'))
            await withTimeout(entered.promise, 'block 已经进入挂起写入')
            assert.equal(await withTimeout(host.ctx.sessions.flush(agent.session), '退出前刷出日志'), true)
            const events = await withTimeout(host.events('held-write'), '退出前观察事件')
            await withTimeout(publishCrash(root, { requests: host.adapter.requests.length, ended: events.some(event => event.type === 'turn/end'), blockedOnDisk: rows(host, 'hook_turns').some(row => row.checks.some(check => check.kind === 'block')), turn: events.find(event => event.type === 'turn/start').data.turn }), '等待父测试强退', 95000)
        } else if (mode === 'cold') {
            const agent = await withTimeout(host.createSession('cold-interrupted'), '创建冷读中断会话')
            host.ctx.core.hooks.on('turnEnd', () => ({ reason: '重写', sentinel: false }), { id: 'cold-check' })
            host.adapter.scripts.push(() => textReply('已经输出的草稿'), async function* () { await withTimeout(held.promise, '第二次模型请求等待被强退', 90000) })
            agent.followup(prompt('中断轮'))
            await poll(() => host.adapter.requests.length === 2 && rows(host, 'segments').length > 0, 'block 和草稿身份已落盘')
            assert.equal(await withTimeout(host.ctx.sessions.flush(agent.session), '刷出未结束轮的真实日志'), true)
            assert.equal((await withTimeout(host.turnEnds('cold-interrupted'), '观察轮仍未结束')).length, 0)
            await withTimeout(publishCrash(root, { turn: turnRow(host, 'cold-interrupted').turn, before: rows(host, 'turns'), hooks: rows(host, 'hook_turns'), pieces: rows(host, 'segments') }), '等待冷读中断强退', 95000)
        } else if (mode === 'startup') {
            const existing = await withTimeout(runNative(host, 'already-final'), '创建已有 final 的轮')
            await poll(() => turnRow(host, 'already-final')?.final && rows(host, 'hook_turns').length === 0, '已有 final 已落盘并收尾')
            const fixedTable = host.replyDomain.table('segments')
            const fixedPut = fixedTable.put.bind(fixedTable)
            t.mock.method(fixedTable, 'put', async (...args) => {
                if (args[1].sessionId === 'incomplete-fixed' && args[1].pieces.some(piece => piece.role === 'draft')) throw new Error('development_fake：草稿身份写失败')
                return fixedPut(...args)
            })
            const rewriteGate = deferred()
            t.after(() => rewriteGate.release())
            const fixing = runNative(host, 'incomplete-fixed', { finalGate: rewriteGate.promise })
            fixing.catch(() => {})
            await poll(() => turnRow(host, 'incomplete-fixed')?.incomplete === true, '真实 producer 已标 incomplete')
            assert.equal(turnRow(host, 'incomplete-fixed').final, null)
            assert.ok(rows(host, 'hook_turns').some(row => row.sessionId === 'incomplete-fixed'), 'incomplete 本身不是回收钩子轮的终结条件')
            rewriteGate.release()
            const fixed = await withTimeout(fixing, 'incomplete 之后 final 补写成功', 45000)
            await poll(() => turnRow(host, 'incomplete-fixed')?.final && !turnRow(host, 'incomplete-fixed').incomplete, '后续 final 已补写并清掉 incomplete')
            assert.ok(host.warnings.some(line => line.includes('reply-record-failed') && line.includes('incomplete-fixed')))
            const turns = host.replyDomain.table('turns')
            const put = turns.put.bind(turns)
            const del = turns.delete.bind(turns)
            const pending = new Set()
            t.mock.method(turns, 'put', async (...args) => {
                const row = args[1]
                if (row.final && ['startup-final', 'last-missing'].includes(row.sessionId)) { pending.add(row.sessionId); await withTimeout(held.promise, 'final 写入前挂住', 90000); throw new Error('development_fake：final 尚未落盘') }
                return put(...args)
            })
            t.mock.method(turns, 'delete', async key => {
                if (turns.get(key)?.sessionId === 'clean') { pending.add('clean'); await withTimeout(held.promise, '干净轮删除前挂住', 90000); throw new Error('development_fake：尚未删干净轮') }
                return del(key)
            })
            const blocked = await withTimeout(runNative(host, 'startup-final'), '核对绑定 completed 均落盘但 final 挂住')
            const clean = await withTimeout(runNative(host, 'clean', { block: false, draft: '干净回复' }), '干净轮 completed 已落盘')
            host.ctx.core.hooks.on('turnEnd', async input => {
                if (input.sessionId !== 'last-missing') return
                const { turn } = host.ctx.core.turns.open('last-missing')
                await withTimeout(host.ctx.core.hooks.bindTurn('last-missing', 'ht-development-fake-missing', { turn, role: 'answer' }), '真实绑定最后一个缺记录候选')
            }, { id: 'missing-candidate' })
            const missing = await withTimeout(runNative(host, 'last-missing', { block: false, draft: '不能退回这段' }), '最后候选缺记录轮')
            await poll(() => ['startup-final', 'clean', 'last-missing'].every(id => pending.has(id)), '三类轮已经到达挂起写入点')
            for (const id of ['startup-final', 'clean', 'last-missing']) assert.equal(turnRow(host, id).final, null)
            await withTimeout(publishCrash(root, { at: Date.now(), blocked, clean, missing, existing, fixed, turns: rows(host, 'turns'), hooks: rows(host, 'hook_turns'), segments: rows(host, 'segments') }), '等待启动收尾场景强退', 95000)
        } else throw new Error(`未知故障模式 ${mode}`)
    })
} else {

test('T28-1 写入挂住时真实强退：重启冷读 interrupted，模型未收到拦下', async t => {
    const root = await withTimeout(newRoot(t), '创建场景 1 根目录')
    const before = await withTimeout(startCrash(t, root, 'held-write'), '执行挂起写入并强退', 70000)
    assert.equal(before.requests, 1)
    assert.equal(before.ended, false)
    assert.equal(before.blockedOnDisk, false)
    const host = await withTimeout(openHost(t, root), '强退后同根重开 Host')
    const [end] = await withTimeout(host.turnEnds('held-write'), '冷读补出的轮末')
    assert.equal(end.data.reason.kind, 'interrupted')
    assert.equal(end.data.turn, before.turn)
    assert.deepEqual(await withTimeout(coldReply(host, 'held-write', before.turn), '挂起写入轮的冷读结果'), { kind: 'unavailable', cause: 'interrupted' })
    assert.equal(host.adapter.requests.length, 0)
})

for (const failHookBinding of [false, true]) test(`T28-2${failHookBinding ? 'b' : 'a'} turns 持续写失败，hookTurns ${failHookBinding ? '绑定也失败：未绑定保留至 24 小时' : '绑定写成：启动立即回收'}`, async t => {
    const root = await withTimeout(newRoot(t), '创建绑定失败根目录')
    let clock = Date.now()
    t.mock.method(Date, 'now', () => clock)
    let host = await withTimeout(openHost(t, root), '启动绑定失败 Host')
    const id = 'bind-failed'
    const { agent, sdk } = await withTimeout(sdkSession(host, id), '接上真实 SDK 执行方')
    const turns = host.replyDomain.table('turns')
    const failedPut = t.mock.method(turns, 'put', async () => { throw new Error('development_fake：turns 持续写失败') })
    const hooks = host.replyDomain.table('hook_turns')
    const originalHookPut = hooks.put.bind(hooks)
    const hookPut = failHookBinding ? t.mock.method(hooks, 'put', async (...args) => {
        if (args[1].bindings.length) throw new Error('development_fake：hookTurns 绑定未落盘')
        return originalHookPut(...args)
    }) : null
    agent.followup(prompt('SDK 绑定失败'))
    await poll(async () => (await withTimeout(host.turnEnds(id), '绑定失败轮末查询')).length === 1, '写失败也 completed', 45000)
    const [end] = await withTimeout(host.turnEnds(id), '读取绑定失败轮末')
    assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason))
    const live = await withTimeout(host.ctx.core.replyOf(id, end.data.turn), '本进程照内存读')
    assert.deepEqual(live, { kind: 'reply', text: 'SDK 完整重写', disposition: 'revised' })
    await poll(() => host.warnings.filter(line => line.includes('reply-record-failed')).length >= (failHookBinding ? 3 : 2), '绑定与 final 失败均已报告', 45000)
    assert.ok(host.warnings.some(line => line.includes('reply-record-failed') && line.includes(id) && line.includes('旧规则读')))
    assert.equal(rows(host, 'turns').length, 0)
    const [before] = rows(host, 'hook_turns')
    assert.ok(before.checks.some(check => check.kind === 'block'))
    assert.equal(before.decision.text, live.text)
    assert.deepEqual(before.bindings, failHookBinding ? [] : [{ turn: end.data.turn, role: 'answer' }])
    assert.equal(before.ownership, failHookBinding ? 'unbound' : 'bound')
    assert.equal(await withTimeout(host.ctx.sessions.flush(agent.session), '刷出 completed 日志'), true)
    assert.ok(sdk.calls.every(call => call.failure === null))
    await withTimeout(host.close(), '保持故障直到关闭 Host', 60000)
    failedPut.mock.restore()
    hookPut?.mock.restore()
    host = await withTimeout(openHost(t, root), '同根重开绑定失败 Host')
    assert.deepEqual(await withTimeout(coldReply(host, id, end.data.turn), '重启后按默认读法读'), { kind: 'reply', text: live.text })
    assert.equal(rows(host, 'hook_turns').length, failHookBinding ? 1 : 0)
    assert.equal(host.warnings.some(line => /reply-(?:record|finish|recover|events)-/.test(line)), false, '重启默认读和回收不报错')
    const resumed = await withTimeout(host.ctx.sessionController.resolveAgent(id), '上游真实恢复会话')
    if ('error' in resumed) throw resumed.error
    assert.ok(resumed.agent)
    assert.equal(host.adapter.requests.length, 0)
    await withTimeout(host.close(), '推进时钟前关闭 Host')
    clock += DAY + 1
    host = await withTimeout(openHost(t, root), '超过 24 小时后再次真实重开')
    assert.equal(rows(host, 'hook_turns').length, 0)
    assert.deepEqual(await withTimeout(coldReply(host, id, end.data.turn), '回收以后默认读不变'), { kind: 'reply', text: live.text })
})

test('T28-3 启动先收尾：25 小时后才写 final，干净轮删；已有 final 和活轮不动', async t => {
    const root = await withTimeout(newRoot(t), '创建启动恢复根目录')
    const before = await withTimeout(startCrash(t, root, 'startup'), '准备真实 completed 未落盘 final', 80000)
    let clock = before.at + 25 * 60 * 60 * 1000
    t.mock.method(Date, 'now', () => clock)
    const writeGate = deferred()
    const entered = deferred()
    let recovering
    const opening = openHost(t, root, { beforeCore: async h => {
        const open = h.ctx.storageDomain.open.bind(h.ctx.storageDomain)
        t.mock.method(h.ctx.storageDomain, 'open', async (...args) => {
            const domain = await withTimeout(open(...args), '核心打开真实存储域')
            if (args[0].name === repliesDomainSpec.name) {
                const table = domain.table('turns')
                const put = table.put.bind(table)
                t.mock.method(table, 'put', async (...values) => {
                    if (values[1].sessionId === 'startup-final' && values[1].final) { recovering = domain; entered.release(); await withTimeout(writeGate.promise, '启动 final 延迟写入') }
                    return put(...values)
                })
            }
            return domain
        })
    } })
    opening.catch(() => {})
    t.after(() => writeGate.release())
    await withTimeout(entered.promise, '25 小时后启动已经算出 final，写入仍挂住')
    const stored = [...recovering.table('turns').entries()].map(([, row]) => row).find(row => row.sessionId === 'startup-final')
    assert.equal(stored.final, null, '未交回的真实写入不算落盘')
    assert.ok([...recovering.table('hook_turns').entries()].some(([, row]) => row.sessionId === 'startup-final'), '延迟写入时恢复依据尚未回收')
    writeGate.release()
    const host = await withTimeout(opening, '延迟写入完成后核心才启动完')
    assert.deepEqual(await withTimeout(coldReply(host, 'startup-final', before.blocked.turn), '启动恢复出的定稿'), before.blocked.reply)
    assert.ok(turnRow(host, 'startup-final').final)
    assert.equal(turnRow(host, 'clean'), undefined)
    assert.deepEqual(await withTimeout(coldReply(host, 'clean', before.clean.turn), '干净轮删除后默认读'), before.clean.reply)
    assert.deepEqual(turnRow(host, 'already-final'), before.turns.find(row => row.sessionId === 'already-final'), '已有 final 整行不改')
    assert.equal(rows(host, 'segments').length, 0)
    assert.equal(rows(host, 'hook_turns').length, 0)
    // 真重开后的活 AgentLoop：先输出一稿被拦，第二次请求挂住；recover 读活会话，不将它补成 interrupted。
    const active = await withTimeout(host.createSession('still-open'), '建立真实活会话')
    const pending = deferred()
    t.after(() => pending.release())
    host.ctx.core.hooks.on('turnEnd', input => input.sessionId === 'still-open' ? { reason: '活轮重写', sentinel: false } : undefined, { id: 'still-open-check' })
    host.adapter.scripts.push(() => textReply('活轮草稿'), async function* () { await withTimeout(pending.promise, '活轮第二次请求等待'); yield* textReply('活轮完整重写') })
    active.followup(prompt('活轮'))
    await poll(() => host.adapter.requests.length === 2 && rows(host, 'segments').some(row => row.sessionId === 'still-open'), '活轮核对和绑定已落盘')
    const unchanged = { turns: rows(host, 'turns'), hooks: rows(host, 'hook_turns'), segments: rows(host, 'segments') }
    const { turn } = host.ctx.core.turns.open('still-open')
    // 这一补充分支保留真实活 AgentLoop，只重装核心以走真正的启动入口；不把它叫作 Host 重启。
    // 前面的强退、25 小时恢复才是完整 Host 重启；完整退出后旧轮本来就会冷读补 interrupted。
    await withTimeout(host.unmountCore(), '保留真实活会话并卸载核心')
    await withTimeout(host.mountCore(), '活会话已存在时核心真实启动并收尾')
    host.replyDomain = host.ctx.storageDomain.get(repliesDomainSpec.name)
    assert.deepEqual({ turns: rows(host, 'turns'), hooks: rows(host, 'hook_turns'), segments: rows(host, 'segments') }, unchanged)
    assert.deepEqual(await withTimeout(host.ctx.core.replyOf('still-open', turn), '活轮仍 open'), { kind: 'open' })
    pending.release()
    await poll(async () => (await withTimeout(host.turnEnds('still-open'), '活轮收尾')).length === 1, '活轮结束')
})

test('T28-4 真强退后冷读补 interrupted，启动收尾持久化 unavailable 和草稿身份', async t => {
    const root = await withTimeout(newRoot(t), '创建冷读根目录')
    const before = await withTimeout(startCrash(t, root, 'cold'), '准备有核对和绑定的未结束轮', 70000)
    const host = await withTimeout(openHost(t, root), '冷读中断轮同根重开')
    const [end] = await withTimeout(host.turnEnds('cold-interrupted'), '冷读补 interrupted')
    assert.equal(end.data.reason.kind, 'interrupted')
    const expected = { kind: 'unavailable', cause: 'interrupted' }
    assert.deepEqual(await withTimeout(coldReply(host, 'cold-interrupted', before.turn), '冷读 interrupted 结果'), expected)
    const { pieces, ...reply } = turnRow(host, 'cold-interrupted').final
    assert.deepEqual(reply, expected)
    assert.ok(pieces.some(piece => piece.role === 'draft'))
    assert.equal(rows(host, 'hook_turns').length, 0)
    assert.equal(rows(host, 'segments').length, 0)
    assert.equal(host.adapter.requests.length, 0)
})

test('T28-5 真实 SDK 跨轮缓存重放：原 hookTurns 回收后绑定缓存副本，重启仍读定稿', async t => {
    const root = await withTimeout(newRoot(t), '创建跨轮重放根目录')
    let host = await withTimeout(openHost(t, root), '启动跨轮重放 Host')
    const id = 'replay-cross-turn'
    const { agent, adapter, sdk, requests } = await withTimeout(sdkSession(host, id, { retryOriginalInput: true }), '装配真实 SDK 缓存路径')
    agent.followup(prompt('重放同一条 SDK 请求'))
    await poll(async () => (await withTimeout(host.turnEnds(id), '第 1 轮轮末')).length === 1 && rows(host, 'hook_turns').length === 0, '第 1 轮定稿并回收原钩子记录')
    const [firstEnd] = await withTimeout(host.turnEnds(id), '读取第 1 轮轮末')
    const first = await withTimeout(host.ctx.core.replyOf(id, firstEnd.data.turn), '第 1 轮定稿')
    const cached = structuredClone(adapter.answered.get(id))
    assert.ok(cached.outcome.candidates[0].record.decision)
    const calls = sdk.calls.reduce((n, call) => n + call.sent.length, 0)
    // AgentLoop 用新输入开第 2 轮；进入模型边界时重送原请求，实现真正的 adapter 缓存命中。
    // 不改 AgentLoop 的事件/输入身份，也不伪造核心的 turns.open。
    agent.followup(prompt('development_fake：重试原请求'))
    await poll(async () => (await withTimeout(host.turnEnds(id), '第 2 轮轮末')).length === 2 && rows(host, 'hook_turns').length === 0, '第 2 轮缓存重放并收尾')
    const secondEnd = (await withTimeout(host.turnEnds(id), '读取第 2 轮轮末'))[1]
    assert.equal(requests.length, 2, '两个真实 AgentLoop 轮都已进入模型边界')
    assert.notEqual(secondEnd.data.turn, firstEnd.data.turn)
    assert.ok(sdk.calls.every(call => call.failure === null))
    assert.equal(sdk.calls.reduce((n, call) => n + call.sent.length, 0), calls, '缓存重放没有新模型调用')
    const second = await withTimeout(host.ctx.core.replyOf(id, secondEnd.data.turn), '第 2 轮读缓存定稿')
    assert.deepEqual(second, first)
    // 现行 bindTurn 只向仍存在的 hookTurns 追加 bindings；原记录回收后不会凭副本重建它。
    // 此时跨轮的两项引用由两条 turns.candidates 承载，设计的“bindings 两项”需限定到原记录尚在时。
    const candidateBindings = rows(host, 'turns').flatMap(row => row.candidates.filter(candidate => candidate.hookTurn === cached.outcome.candidates[0].hookTurn).map(candidate => ({ turn: row.turn, role: candidate.role })))
    assert.deepEqual(candidateBindings, [{ turn: firstEnd.data.turn, role: 'answer' }, { turn: secondEnd.data.turn, role: 'answer' }])
    assert.equal(rows(host, 'hook_turns').length, 0, '已回收的钩子轮不因缓存重绑重建；两轮候选各自保存副本')
    assert.equal(await withTimeout(host.ctx.sessions.flush(agent.session), '刷出两轮真实日志'), true)
    await withTimeout(host.close(), '关闭跨轮重放 Host')
    host = await withTimeout(openHost(t, root), '同根重开跨轮缓存结果')
    assert.deepEqual(await withTimeout(coldReply(host, id, firstEnd.data.turn), '重启读第 1 轮'), first)
    assert.deepEqual(await withTimeout(coldReply(host, id, secondEnd.data.turn), '重启读第 2 轮'), first)
    assert.equal(host.warnings.some(line => line.includes('reply-record-missing')), false)
})

test('T28-6 配置改变不改历史：冻结 unresolved policy；incomplete 改配置仍 unavailable', async t => {
    const root = await withTimeout(newRoot(t), '创建配置历史根目录')
    const oldPolicy = { unresolvedReply: 'mark', unresolvedPrefix: '旧前缀', withheldNotice: '旧说明' }
    let host = await withTimeout(openHost(t, root, { coreConfig: { hooks: oldPolicy } }), '启动旧配置 Host')
    let decisionPolicy
    host.ctx.core.hooks.on('turnEnd', input => input.sessionId === 'policy-frozen' ? { reason: '不能照发', sentinel: false } : undefined, { id: 'policy-check' })
    host.ctx.core.hooks.on('turnSettled', input => {
        if (input.sessionId === 'policy-frozen') decisionPolicy = rows(host, 'hook_turns').find(row => row.hookTurn === input.turn)?.decision?.policy
    }, { id: 'policy-check' })
    const agent = await withTimeout(host.createSession('policy-frozen'), '创建冻结策略会话')
    host.adapter.scripts.push(() => textReply('策略原稿'), () => textReply('[照发]'), () => textReply('[照发]'))
    agent.followup(prompt('冻结配置'))
    await poll(() => turnRow(host, 'policy-frozen')?.final, 'unresolved final 已落盘')
    assert.deepEqual(decisionPolicy, oldPolicy, 'decision.policy 是定稿时的配置')
    const frozen = turnRow(host, 'policy-frozen')
    const expected = { kind: 'reply', text: '旧前缀\n策略原稿', disposition: 'unresolved' }
    assert.deepEqual(await withTimeout(host.ctx.core.replyOf('policy-frozen', frozen.turn), '旧策略定稿'), expected)
    assert.equal(await withTimeout(host.ctx.sessions.flush(agent.session), '刷出策略轮日志'), true)
    // 绑定后的段身份写失败，真实 producer 标 incomplete；之后 final 一直写失败，盘上保留该标记。
    const turns = host.replyDomain.table('turns')
    const put = turns.put.bind(turns)
    const finalFailure = t.mock.method(turns, 'put', async (...args) => {
        if (args[1].sessionId === 'policy-incomplete' && args[1].final) throw new Error('development_fake：final 写失败')
        return put(...args)
    })
    const segments = host.replyDomain.table('segments')
    const segmentPut = segments.put.bind(segments)
    const segmentFailure = t.mock.method(segments, 'put', async (...args) => {
        if (args[1].sessionId === 'policy-incomplete') throw new Error('development_fake：段身份持续写失败')
        return segmentPut(...args)
    })
    const incomplete = await withTimeout(runNative(host, 'policy-incomplete'), '创建真实 incomplete 记录', 45000)
    await poll(() => host.warnings.some(line => line.includes('reply-record-failed') && line.includes('turns') && line.includes('policy-incomplete')), 'incomplete 轮 final 写失败已报告', 45000)
    assert.equal(turnRow(host, 'policy-incomplete').incomplete, true)
    assert.equal(turnRow(host, 'policy-incomplete').final, null)
    assert.deepEqual(incomplete.reply, { kind: 'reply', text: '完整重写', disposition: 'revised' })
    await withTimeout(host.close(), '保持写失败直到 Host 关闭', 60000)
    finalFailure.mock.restore()
    segmentFailure.mock.restore()
    const changed = { unresolvedReply: 'withhold', unresolvedPrefix: '新前缀', withheldNotice: '新说明' }
    host = await withTimeout(openHost(t, root, { coreConfig: { hooks: changed } }), '改配置后同根重开')
    assert.deepEqual(await withTimeout(coldReply(host, 'policy-frozen', frozen.turn), '旧轮仍旧前缀'), expected)
    assert.deepEqual(turnRow(host, 'policy-frozen'), frozen)
    // 原生在判前绑定，候选无副本；通过原始 hook 记录也核验定稿时 policy，不能只检查输出字符串。
    const unavailable = { kind: 'unavailable', cause: 'record-incomplete' }
    assert.deepEqual(await withTimeout(coldReply(host, 'policy-incomplete', incomplete.turn), 'incomplete 不按新配置重判'), unavailable)
    assert.deepEqual(turnRow(host, 'policy-incomplete').final, { ...unavailable, pieces: [] })
    assert.equal(turnRow(host, 'policy-incomplete').incomplete, false)
    assert.ok(host.warnings.some(line => line.includes('reply-record-missing') && line.includes('policy-incomplete')))
    await withTimeout(host.close(), '再次修改配置前关闭 Host')
    host = await withTimeout(openHost(t, root, { coreConfig: { hooks: { ...changed, unresolvedReply: 'draft' } } }), '再次改配置重开')
    assert.deepEqual(await withTimeout(coldReply(host, 'policy-incomplete', incomplete.turn), '冻结 unavailable 仍不变'), unavailable)
    assert.deepEqual(await withTimeout(coldReply(host, 'policy-frozen', frozen.turn), '冻结 unresolved 仍不变'), expected)
})

test('T28-7 同一份真实持久记录：无本进程内存的 replyOf、轮末 finishTurn、启动收尾逐字段相等', async t => {
    const source = await withTimeout(newRoot(t), '创建三处结算源根目录')
    const before = await withTimeout(startCrash(t, source, 'startup'), '准备三处同源的真实记录', 80000)
    const ids = ['startup-final', 'clean', 'last-missing', 'incomplete-fixed']
    const expected = Object.fromEntries(ids.map(id => [id, before[{ 'startup-final': 'blocked', clean: 'clean', 'last-missing': 'missing', 'incomplete-fixed': 'fixed' }[id]].reply]))
    assert.deepEqual(expected['last-missing'], { kind: 'unavailable', cause: 'record-missing' })
    const observed = {}
    const identities = {}
    for (const mode of ['read', 'end', 'startup']) {
        const root = await withTimeout(newRoot(t), `创建 ${mode} 同源副本目录`)
        await withTimeout(cp(source, root, { recursive: true }), `复制关闭后的真实存储和会话给 ${mode}`)
        observed[mode] = {}
        identities[mode] = {}
        const host = await withTimeout(openHost(t, root, { beforeCore: async h => {
            if (mode === 'startup') return
            const domain = await withTimeout(h.ctx.storageDomain.open(repliesDomainSpec), `${mode} 打开真实回复域`)
            // 全新服务只装载磁盘记录，changedTurns 为空；不清理旧 Host 内存来冒充重启。
            const replies = createReplies(domain, { readEvents: id => h.events(id) })
            for (const id of ids) {
                const tr = [...domain.table('turns').entries()].map(([, row]) => row).find(row => row.sessionId === id)
                assert.ok(tr)
                const rawBefore = structuredClone([...domain.table('turns').entries()])
                observed[mode][id] = await withTimeout(replies.replyOf(id, tr.turn), `${mode} ${id} 无本进程内存计算`)
                assert.deepEqual([...domain.table('turns').entries()], rawBefore, 'replyOf 只读不写')
                identities[mode][id] = await withTimeout(replies.piecesOf(id, tr.turn), `${mode} ${id} 段身份`)
                if (mode === 'end') {
                    assert.equal((await withTimeout(replies.finishTurn(id, tr.turn), `${id} 轮末真实 finishTurn`)).terminal, true)
                    const after = [...domain.table('turns').entries()].map(([, row]) => row).find(row => row.sessionId === id)
                    if (id === 'clean') assert.equal(after, undefined)
                    else { const { pieces, ...reply } = after.final; assert.deepEqual(reply, observed[mode][id]); assert.deepEqual(pieces, identities[mode][id]) }
                }
            }
            await withTimeout(domain.close(), `${mode} 关闭独立读取的存储域，再交给核心重开`)
        } }), `${mode} 同根重开真实 Host`, 60000)
        if (mode === 'startup') for (const id of ids) {
            const tr = before.turns.find(row => row.sessionId === id)
            observed[mode][id] = await withTimeout(coldReply(host, id, tr.turn), `启动结算后读 ${id}`)
            identities[mode][id] = await withTimeout(host.ctx.core.replyPiecesOf(id, tr.turn), `启动收尾后 ${id} 段身份`)
        }
        if (mode !== 'read') {
            assert.equal(turnRow(host, 'clean'), undefined)
            assert.ok(turnRow(host, 'last-missing').final)
            assert.equal(turnRow(host, 'incomplete-fixed').incomplete, false)
        }
        await withTimeout(host.close(), `${mode} 计算完关闭真实 Host`)
    }
    assert.deepEqual(observed.read, expected)
    assert.deepEqual(observed.end, observed.read)
    assert.deepEqual(observed.startup, observed.read)
    assert.deepEqual(identities.end, identities.read)
    assert.deepEqual(identities.startup, identities.read)
})

}
