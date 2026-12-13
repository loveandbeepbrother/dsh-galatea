/**
 * 经历库（第一块）：来源注册（推送、拉取、编号重复拒收、重算只动自己的）、按调用方限制能查的范围、串联不经过看不见的时间线、
 * 语义检索。核心、项目登记、SQLite 都是真的，向量提供方是固定向量的假的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createRefs } from '../core/refs.js'
import { registerHooks } from 'node:module'

import * as ExperienceModule from '../experience/index.js'
import { openArchive } from '../experience/archive.js'
import { eventDigest } from '../experience/dsh.js'
import { createUserMessage, makeHarness, waitFor } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })
const T0 = Date.parse('2026-11-05T10:00:00+08:00')
const entry = (id, thread, minute, role, kind, text, extra = {}) => ({ id, thread, at: T0 + minute * 60_000, tie: minute, role, kind, text, ...extra })

async function setup(t, { embedder = false, coreConfig } = {}) {
    const h = await makeHarness(t, { controller: true, coreConfig })
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    if (embedder) {
        const fake = await h.ctx.plugin({
            name: 'test-embedder',
            apply: ctx => ctx.provide('embedder', {
                id: 'fake', model: 'fake', dimensions: 2,
                embed: async texts => texts.map(text => Float32Array.from(/猫|喵/.test(text) ? [1, 0] : [0, 1])),
            }),
        })
        t.after(() => fake.dispose())
    }
    const content = h.coreConfig.contentDirectory
    const novel = join(h.workDirectory, 'novel')
    for (const path of [content, novel]) await mkdir(path, { recursive: true })
    await h.ctx.workspaceRegistry.create(novel, '小说')
    for (const [id, cwd] of [['main', content], ['writer', novel], ['editor', novel], ['stranger', h.workDirectory]]) await h.createSession(id, { cwd })
    await h.ctx.core.sessions.setHub('main', { by: BY })
    for (const id of ['writer', 'editor', 'stranger']) await h.ctx.core.sessions.assign(id, 'worker', { by: BY })
    await new Promise(resolve => setTimeout(resolve, 50))
    const fiber = await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
    t.after(() => fiber.dispose())
    const who = id => ({ kind: 'session', sessionId: id, role: h.ctx.core.sessions.roleOf(id) })
    return { h, reports, who }
}

async function mountExperienceFresh(t, h) {
    const fiber = await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
    t.after(() => fiber.dispose())
    return fiber
}

const say = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', speaker: { kind: 'user' } } })

async function readThread(h, sessionId) {
    return (await h.ctx.experience.read({ sessionId, at: '2000-01-01', limit: 100 }, { kind: 'external', name: 'test' })).entries
}

async function callTool(h, callerId, name, args) {
    const endpoint = await h.ctx.core.toolEndpoint.open(callerId)
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const body = JSON.parse(await response.text())
    if (body.error !== undefined) return { error: body.error.message }
    const text = body.result.content[0].text
    return body.result.isError ? { error: text } : JSON.parse(text)
}

test('不留缝：水位 9 后旧条目 11–20 整段替换，10 的缺口由新规则补收', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('gap')
    for (let index = 0; index < 25; index += 1) agent.session.append('session/title', { title: `事件${index}` })
    const events = agent.session.snapshotEvents()
    const watermarkEvent = events.find(event => event.seq === 9)
    assert.ok(watermarkEvent)
    const oldEvents = events.filter(event => event.seq >= 11 && event.seq <= 20)
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.setCursor('dsh-collected:gap', { through: 9, format: agent.session.header.version, digest: eventDigest(watermarkEvent), at: Date.now() })
    archive.write({ source: 'dsh', sessionId: 'gap', origin: 'dsh-events' }, oldEvents.map(event => ({ id: `dsh:gap:${event.seq}`, at: event.time, tie: event.seq, role: 'system', kind: '旧条目', text: `旧${event.seq}` })))
    archive.close()
    agent.session.append('user/message', say('缺口之后按新规则收录'), { surfaceOp: 'append' })
    await mountExperienceFresh(t, h)
    await waitFor(() => {
        const db = openArchive(join(h.root, 'experience.sqlite'))
        try { return db.cursor('dsh-frozen:gap')?.basis === 'collected' } finally { db.close() }
    }, '建立收录分界')
    await waitFor(async () => (await readThread(h, 'gap')).some(item => item.text === '缺口之后按新规则收录'), '补收缺口之后的新条目')
    const db = openArchive(join(h.root, 'experience.sqlite'))
    try {
        const frozen = db.cursor('dsh-frozen:gap')
        assert.equal(frozen.through, 9)
        assert.equal(db.db.prepare("select count(*) as n from entries where session_id = 'gap' and tie > 9 and tie <= 20 and kind = '旧条目'").get().n, 0)
    } finally { db.close() }
})

test('不留缝：回复事件压着时分界取回复前，下一控制标记旧条目被整段替换', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('held-gap')
    agent.followup(say('回复压着期间装入'))
    await waitFor(async () => (await h.turnEnds('held-gap')).length === 1, '轮结束')
    const priorEvents = agent.session.snapshotEvents()
    const replyEvent = priorEvents.find(event => event.type === 'assistant/message')
    const watermarkEvent = priorEvents.find(event => event.seq === replyEvent.seq - 1)
    agent.session.append('model/selection', { provider: 'test', model: 'first' })
    agent.session.append('model/selection', { provider: 'test', model: 'second' })
    const markerEvent = agent.session.snapshotEvents().at(-1)
    assert.equal(markerEvent.type, 'model/selection')
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.setCursor('dsh-collected:held-gap', { through: watermarkEvent.seq, format: agent.session.header.version, digest: eventDigest(watermarkEvent), at: Date.now() })
    archive.write({ source: 'dsh', sessionId: 'held-gap', origin: 'dsh-events' }, [{ id: `dsh:held-gap:${markerEvent.seq}`, at: markerEvent.time, tie: markerEvent.seq, role: 'system', kind: '旧标记', text: '旧版已经写下的标记' }])
    archive.close()
    await mountExperienceFresh(t, h)
    await waitFor(() => {
        const db = openArchive(join(h.root, 'experience.sqlite'))
        try { return db.cursor('dsh-frozen:held-gap')?.basis === 'collected' } finally { db.close() }
    }, '建立回复前分界')
    await waitFor(async () => (await readThread(h, 'held-gap')).some(item => item.kind === '换模型'), '过程标记被重写')
    const db = openArchive(join(h.root, 'experience.sqlite'))
    try {
        const frozen = db.cursor('dsh-frozen:held-gap')
        assert.equal(frozen.through, watermarkEvent.seq)
        assert.equal(db.get(`dsh:held-gap:${markerEvent.seq}`).kind, '换模型')
        assert.notEqual(db.get(`dsh:held-gap:${markerEvent.seq}`).text, '旧版已经写下的标记')
        assert.ok(db.get(`dsh:held-gap:${replyEvent.seq}`), '回复在分界后补收')
    } finally { db.close() }
})

test('不留缝：日志末尾是控制事件时冻结到末尾且不补收', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('control-tail')
    agent.followup(say('控制事件尾部样本'))
    await waitFor(async () => (await h.turnEnds('control-tail')).length === 1, '轮结束')
    agent.session.append('session/title', { title: '末尾控制事件' })
    const events = agent.session.snapshotEvents()
    const logEnd = events.at(-1)
    assert.equal(logEnd.type, 'session/title')
    const reply = events.find(event => event.type === 'assistant/message')
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.setCursor('dsh-collected:control-tail', { through: logEnd.seq, format: agent.session.header.version, digest: eventDigest(logEnd), at: Date.now() })
    archive.write({ source: 'dsh', sessionId: 'control-tail', origin: 'dsh-events' }, [{ id: `dsh:control-tail:${reply.seq}`, at: reply.time, tie: reply.seq, role: 'assistant', kind: '旧回复', text: '冻结的旧条目' }])
    archive.close()
    await mountExperienceFresh(t, h)
    await waitFor(() => {
        const db = openArchive(join(h.root, 'experience.sqlite'))
        try { return db.cursor('dsh-frozen:control-tail')?.basis === 'collected' } finally { db.close() }
    }, '建立分界')
    const db = openArchive(join(h.root, 'experience.sqlite'))
    try {
        const frozen = db.cursor('dsh-frozen:control-tail')
        assert.equal(frozen.through, logEnd.seq)
        assert.equal(db.get(`dsh:control-tail:${reply.seq}`).text, '冻结的旧条目')
    } finally { db.close() }
})

// N6 只在解析器产出边界注入 development_fake 延迟操作；收录入口、分界过滤、写入和 SQLite 保持真实。
// 局部加载钩子只匹配本次唯一入口 URL；import 后立即撤销，不改现有模块或默认生产装配。
let probeNumber = 0
async function experienceProbe({ delayed = false } = {}) {
    const target = new URL(`../experience/index.js?development_fake-i03=${++probeNumber}`, import.meta.url).href
    const archiveUrl = new URL('../experience/archive.js', import.meta.url).href
    const parserUrl = new URL('../experience/dsh.js', import.meta.url).href
    const asModule = source => `data:text/javascript,${encodeURIComponent(source)}`
    const archiveModule = asModule(`
        import { openArchive as realOpen } from ${JSON.stringify(archiveUrl)};
        export * from ${JSON.stringify(archiveUrl)};
        export const writes = []; // development_fake probe ${probeNumber}
        export const opened = [];
        export const closed = [];
        export function openArchive(...args) {
            opened.push(args[0]);
            const archive = realOpen(...args);
            return { ...archive, close() { closed.push(args[0]); return archive.close(); }, write(scope, entries, ops, options) {
                const result = archive.write(scope, entries, ops, options);
                writes.push(structuredClone({ scope, entries, ops }));
                return result;
            } };
        }
    `)
    const parserModule = asModule(`
        import { createDshParser as realParser } from ${JSON.stringify(parserUrl)};
        export * from ${JSON.stringify(parserUrl)};
        export const outputs = []; // development_fake probe ${probeNumber}
        export function createDshParser(...args) {
            const parser = realParser(...args);
            return { ...parser, async feed(event) {
                const parsed = await parser.feed(event);
                const extra = event.data?.development_fake_delayed;
                if (extra) { parsed.entries.push(...extra.entries); parsed.ops.push(...extra.ops); }
                outputs.push(structuredClone({ seq: event.seq, parsed }));
                return parsed;
            } };
        }
    `)
    const hook = registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL === target && specifier === './archive.js') return { url: archiveModule, shortCircuit: true }
        if (delayed && context.parentURL === target && specifier === './dsh.js') return { url: parserModule, shortCircuit: true }
        return next(specifier, context)
    } })
    try {
        const archive = await import(archiveModule)
        return { module: await import(target), writes: archive.writes, opened: archive.opened, closed: archive.closed, outputs: delayed ? (await import(parserModule)).outputs : [] }
    } finally { hook.deregister() }
}
const dshRows = (h, sessionId) => {
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    try {
        return Object.fromEntries(['entries', 'ops'].map(table => [table,
            archive.db.prepare(`select * from ${table} where session_id = ? order by at, tie, id`).all(sessionId),
        ]))
    } finally { archive.close() }
}

test('N6 写出口按产出自己的事件号过滤：触发在分界后，分界内条目和延迟操作都不写', async (t) => {
    const h = await makeHarness(t)
    const sessionId = 'development_fake-op-filter'
    const agent = await h.createSession(sessionId)
    while (agent.session.seq <= 40) agent.session.append('session/title', { title: 'development_fake：分界前控制事件' })
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.setCursor(`dsh-frozen:${sessionId}`, { through: 40, format: agent.session.header.version, basis: 'manual', logEnd: 40, refilled: 0, replaced: 0, keptFavorites: 0 })
    archive.close()
    const probe = await experienceProbe({ delayed: true })
    const fiber = await h.ctx.plugin(probe.module, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
    t.after(() => fiber.dispose())
    await waitFor(() => probe.writes.some(row => row.scope.replaceFrom === 40.5), '先建立真实整份解析状态')
    const at = Date.now()
    const entries = [40, 41].map(seq => ({ id: `dsh:${sessionId}:${seq}`, thread: sessionId, at, tie: seq, role: 'assistant', kind: '过程', text: `development_fake：延迟条目 ${seq}` }))
    const ops = [40, 41].map(seq => ({ id: `dsh:${sessionId}:${seq}:delayed-op`, at, tie: seq, tool: 'read_file', detail: `path=${seq}.txt` }))
    // 当前解析器的工具操作即时交出；显式构造延迟产出合同，不能用碰巧同号的工具事件冒充这条边界验证。
    agent.session.append('session/title', { title: 'development_fake：分界后触发', development_fake_delayed: { entries, ops } })
    const trigger = agent.session.snapshotEvents().at(-1)
    assert.equal(trigger.seq, 41)
    assert.ok(trigger.seq > 40 && ops[0].tie <= 40)
    await waitFor(() => probe.writes.some(row => row.ops.some(op => op.id === ops[1].id)), '真实实时出口写成分界外操作')
    assert.deepEqual(probe.outputs.find(row => row.seq === trigger.seq).parsed, { entries, ops }, '先证明产出确实同时含分界内外条目及操作，没在替身里提前过滤')
    const rows = dshRows(h, sessionId)
    assert.deepEqual(rows.entries.map(row => [row.id, row.tie, row.text]), [[entries[1].id, 41, entries[1].text]])
    assert.deepEqual(rows.ops.map(row => [row.id, row.tie, row.tool, row.detail]), [[ops[1].id, 41, ops[1].tool, ops[1].detail]], '分界内操作确实没进库，分界外操作作为阳性对照')
    const liveWrites = probe.writes.filter(row => row.ops.some(op => op.id === ops[1].id))
    assert.equal(liveWrites.length, 1)
    assert.equal(Object.hasOwn(liveWrites[0].scope, 'replaceFrom'), false, '实时写入范围没有后缀替换参数')
})

test('N6 实时只增改：已有 41–52 条目和操作，53 增量及随后空增量均逐整行保留', async (t) => {
    const h = await makeHarness(t)
    const sessionId = 'development_fake-live-increment'
    const agent = await h.createSession(sessionId)
    while (agent.session.seq <= 52) agent.session.append('session/usage', { development_fake: true })
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.setCursor(`dsh-frozen:${sessionId}`, { through: 40, format: agent.session.header.version, basis: 'manual', logEnd: 52, refilled: 0, replaced: 0, keptFavorites: 0 })
    archive.close()
    const probe = await experienceProbe()
    const fiber = await h.ctx.plugin(probe.module, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
    t.after(() => fiber.dispose())
    await waitFor(() => probe.writes.some(row => row.scope.replaceFrom === 40.5), '启动完整后缀读取完毕，lastSeq=52')
    const seed = openArchive(join(h.root, 'experience.sqlite'))
    const seqs = Array.from({ length: 12 }, (_unused, index) => 41 + index)
    seed.write({ source: 'dsh', sessionId, origin: 'dsh-events' }, seqs.map(seq => ({ id: `dsh:${sessionId}:${seq}`, at: T0 + seq, tie: seq, role: 'assistant', kind: '过程', text: `已收好的 ${seq}` })), seqs.map(seq => ({ id: `dsh:${sessionId}:${seq}:old-op`, at: T0 + seq, tie: seq, tool: 'read_file', detail: `path=${seq}.txt` })))
    seed.close()
    const before = dshRows(h, sessionId)
    assert.equal(before.entries.length, 12)
    assert.equal(before.ops.length, 12)
    probe.writes.length = 0
    agent.session.append('user/message', say('只产出 53 的增量'), { surfaceOp: 'append' })
    assert.equal(agent.session.snapshotEvents().at(-1).seq, 53)
    await waitFor(() => probe.writes.some(row => row.entries.some(item => item.tie === 53)), '53 真实实时增量写成')
    const after53 = dshRows(h, sessionId)
    assert.deepEqual(after53.entries.filter(row => row.tie <= 52), before.entries)
    assert.deepEqual(after53.ops, before.ops, '53 增量不能删 41–52 的操作')
    assert.equal(after53.entries.length, 13)
    agent.session.append('session/usage', { development_fake: '空增量' })
    assert.equal(agent.session.snapshotEvents().at(-1).seq, 54)
    // 后继同链写入充当完成屏障，避免只等空增量 feed 开始、尚未走写出口就误判通过。
    agent.session.append('user/message', say('空增量之后的完成屏障'), { surfaceOp: 'append' })
    await waitFor(() => probe.writes.some(row => row.entries.some(item => item.tie === 55)), '空增量已经完成整条实时链')
    const afterEmpty = dshRows(h, sessionId)
    assert.deepEqual(afterEmpty.entries.filter(row => row.tie <= 53), after53.entries, '包含 hash、类别、正文、坐标的此前整行全保留')
    assert.deepEqual(afterEmpty.ops, after53.ops, '空增量不删除任何旧操作')
    assert.deepEqual(probe.writes.map(row => row.entries.map(item => item.tie)), [[53], [55]], '空增量本身没有写入或后缀删除，53 没有退成整份补读')
    for (const { scope } of probe.writes) assert.equal(Object.hasOwn(scope, 'replaceFrom'), false, '实时写出口实际没有 replaceFrom')
})

test('推送式来源：按时间线写入；别的来源用过的编号拒收并报出来；replaceFrom 只删这个来源、这条时间线里 tie 不小于它的', async (t) => {
    const { h, reports, who } = await setup(t)
    const a = h.ctx.experience.registerSource({ id: 'test-a', label: '甲来源', category: 'dsh' })
    const b = h.ctx.experience.registerSource({ id: 'test-b', label: '乙来源', category: 'dsh' })
    a.append([entry('a1', 'main', 1, 'user', '用户·桌面', '今天写第三章'), entry('a2', 'main', 2, 'assistant', '回复', '好的，先列提纲')])
    b.append([entry('b1', 'main', 3, 'peer', '项目会话转来', '第三章初稿好了')])
    assert.equal(b.append([entry('a1', 'main', 9, 'user', '用户·桌面', '冒名的')]), 0)
    assert.match(reports.find(item => item.kind === 'experience/duplicate-id').text, /a1 已经属于来源 test-a/)
    a.append([entry('a2', 'main', 2, 'assistant', '回复', '改过的回复')], { replaceFrom: { thread: 'main', tie: 2 } })
    a.append([], { replaceFrom: { thread: 'main', tie: 2 } })
    const read = await h.ctx.experience.read({ sessionId: 'main', at: '2026-11-05' }, who('main'))
    assert.deepEqual(read.entries.map(item => item.ref), ['a1', 'b1'], '甲的 a2 删了，乙的 b1 不动')
    assert.throws(() => a.append([{ id: 'x', thread: 'main' }]), /缺 at、tie、role、kind 或 text/)
})

test('在线重定分界排队后补读；格式代际变更拒绝，rebuild/reset 已删除', async (t) => {
    const { h } = await setup(t)
    const archivePath = join(h.root, 'experience.sqlite')
    const cursor = () => {
        const archive = openArchive(archivePath)
        try { return archive.cursor('dsh-frozen:main') } finally { archive.close() }
    }
    await waitFor(() => cursor() !== undefined, '初次分界建立')
    const agent = h.ctx.agents.get('main')
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '手调样本过程 A' }, { type: 'text', text: '手调样本回复 B' }] } }, { surfaceOp: 'append' })
    const reply = agent.session.snapshotEvents().at(-1)
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    agent.session.append('user/message', say('调低分界后应当补回的输入'), { surfaceOp: 'append' })
    const input = agent.session.snapshotEvents().at(-1)
    const logEnd = input.seq
    await waitFor(() => {
        const archive = openArchive(archivePath)
        try { return archive.get(`dsh:main:${input.seq}`) !== undefined } finally { archive.close() }
    }, '真实拆分条目和输入入库')
    const rows = () => {
        const archive = openArchive(archivePath)
        try { return archive.db.prepare("select * from entries where session_id = 'main' order by at, tie, id").all() } finally { archive.close() }
    }
    const complete = rows()
    assert.deepEqual(complete.filter(row => row.tie <= reply.seq).map(row => [row.id, row.tie, row.kind, row.text]), [
        [`dsh:main:${reply.seq}:p`, reply.seq - 0.25, '过程', '手调样本过程 A'],
        [`dsh:main:${reply.seq}`, reply.seq, '回复', '手调样本回复 B'],
    ])
    // 模拟分界内一条历史输入漏收；调高时不补它，调低时才按新规则补回。
    const missing = openArchive(archivePath)
    missing.db.prepare('delete from entries where id = ?').run(`dsh:main:${input.seq}`)
    missing.close()
    const beforeRaise = rows()
    const denied = await callTool(h, 'writer', 'assistant_experience_set_boundary', { sessionId: 'main' })
    assert.ok(denied.error, '项目会话不能调用重定分界工具')
    const allowed = await callTool(h, 'main', 'assistant_experience_set_boundary', { sessionId: 'main' })
    assert.equal(allowed.results[0].ok, true, '中枢工具可以在线重定')
    assert.equal(cursor().through, logEnd)
    assert.ok(reply.seq - 0.25 <= cursor().through && reply.seq <= cursor().through, ':p 与回复都落入冻结范围')
    assert.deepEqual(rows(), beforeRaise, '调高后含小数 tie、hash 的整行原样保留，冻结范围不补收')
    const lowered = await h.ctx.experience.setBoundary('main', -1)
    assert.equal(lowered.results[0].ok, true)
    assert.equal(cursor().basis, 'manual')
    assert.equal(cursor().through, -1)
    assert.deepEqual(rows(), complete, '调低后补回漏收输入，过程与回复的整行和补收前一致')
    const raised = await h.ctx.experience.setBoundary('main')
    assert.equal(raised.results[0].ok, true)
    assert.equal(cursor().through, logEnd, '省略 through 时冻结当前日志末尾')
    assert.deepEqual(rows(), complete, '再次调高仍保留所有已有条目的整行')
    const archive = openArchive(archivePath)
    archive.setCursor('dsh-frozen:main', { ...cursor(), format: cursor().format - 1, basis: 'paused', reason: 'generation-changed' })
    archive.close()
    const rejected = await h.ctx.experience.setBoundary('main')
    assert.equal(rejected.results[0].reason, 'generation-changed')
    assert.equal(typeof h.ctx.experience.rebuild, 'undefined')
    const check = openArchive(archivePath)
    try { assert.equal(typeof check.reset, 'undefined') } finally { check.close() }
})

test('存储写入：收藏编号在替换时保留且不改写；不传 keep 时照常删除', async (t) => {
    const { h } = await setup(t)
    const archive = openArchive(join(h.root, 'archive-keep.sqlite'))
    const scope = { source: 'test', sessionId: 'main', origin: 'test', replaceFrom: 1 }
    const row = (id, tie, text) => ({ id, tie, at: T0 + tie, role: 'user', kind: '用户', text })
    try {
        archive.write({ ...scope, replaceFrom: undefined }, [row('kept-old', 1, '收藏原文'), row('removed', 2, '待删除'), row('kept-updated', 3, '旧内容')])
        const result = archive.write(scope, [row('kept-updated', 3, '新内容'), row('new', 4, '新增内容')], [], { keep: new Set(['kept-old', 'kept-updated']) })
        assert.deepEqual(result, { changed: 2, rejected: [] }, '只计删除的旧条目和新增条目')
        const kept = archive.db.prepare('select id, text from entries where session_id = ? order by tie').all('main').map(item => [item.id, item.text])
        assert.deepEqual(kept, [['kept-old', '收藏原文'], ['kept-updated', '旧内容'], ['new', '新增内容']])

        archive.write({ ...scope, replaceFrom: undefined }, [row('ordinary', 5, '普通条目')])
        archive.write({ ...scope, replaceFrom: 5 }, [])
        assert.deepEqual(archive.db.prepare('select id from entries where session_id = ? order by tie').all('main').map(item => item.id), ['kept-old', 'kept-updated', 'new'], '未传 keep 时范围内普通条目照常删除')
    } finally {
        archive.close()
    }
})

test('拉取式来源：启动后问一次，位置存进库里，下次带着位置问', async (t) => {
    const { h, who } = await setup(t)
    const asked = []
    h.ctx.experience.registerSource({
        id: 'test-pull', label: '拉取', category: 'claude-code',
        pull: async (cursor) => {
            asked.push(cursor)
            const next = (cursor ?? 0) + 1
            return { entries: [entry(`p${next}`, 'cc-1', next, 'user', '用户', `第 ${next} 条`)], cursor: next }
        },
    })
    await waitFor(() => asked.length >= 1, '第一次拉')
    await h.ctx.experience.refresh()
    assert.deepEqual(asked.slice(0, 2), [undefined, 1])
    const read = await h.ctx.experience.read({ sessionId: 'cc-1', at: '2026-11-05' }, who('main'))
    assert.deepEqual(read.entries.map(item => item.ref), ['p1', 'p2'])
})

test('文件型来源：一次拉取里逐份 append（各带 replaceFrom、ops），只交回位置；条目带标题时整条时间线跟着改；别的来源按 label 显示', async (t) => {
    const { h, who } = await setup(t)
    const asked = []
    let source
    source = h.ctx.experience.registerSource({
        id: 'test-files', label: '外部记录', category: 'notes-app',
        pull: async (cursor) => {
            asked.push(cursor)
            if (cursor !== undefined) {
                // 第二份文件重算：只动它自己那一部分；标题改了，前面的条目跟着改。
                source.append([entry('f2', 'doc-1', 2, 'assistant', '回复', '重算后的回复', { part: 'b.jsonl', title: '新标题' })],
                    { replaceFrom: { thread: 'doc-1', part: 'b.jsonl', tie: 0 }, ops: [{ id: 'op-2', thread: 'doc-1', part: 'b.jsonl', at: T0 + 120_000, tie: 2, tool: 'Read', detail: 'file_path=b.md' }] })
                return { entries: [], cursor: { files: 2 } }
            }
            source.append([entry('f1', 'doc-1', 1, 'user', '用户', '第一份', { part: 'a.jsonl', title: '旧标题' })], { replaceFrom: { thread: 'doc-1', part: 'a.jsonl', tie: 0 } })
            source.append([entry('f2', 'doc-1', 2, 'assistant', '回复', '第二份', { part: 'b.jsonl', title: '旧标题' })], { replaceFrom: { thread: 'doc-1', part: 'b.jsonl', tie: 0 } })
            return { entries: [], cursor: { files: 1 } }
        },
    })
    await waitFor(() => asked.length >= 1, '第一次拉')
    await h.ctx.experience.refresh()
    assert.deepEqual(asked.slice(0, 2), [undefined, { files: 1 }], '位置照样存')
    const read = await h.ctx.experience.read({ sessionId: 'doc-1', at: '2026-11-05' }, who('main'))
    assert.deepEqual(read.entries.map(item => [item.ref, item.text]), [['f1', '第一份'], ['f2', '重算后的回复']])
    assert.equal(read.where, '外部记录「新标题」（doc-1）', '按来源的 label 显示，标题整条时间线跟着改')
    assert.ok(read.entries[1].ops?.some(line => line.includes('b.md')), 'append 带的操作记下了')
})

test('能查的范围：中枢看全部；工作会话只看本项目的会话；串联不经过看不见的时间线，只写数目', async (t) => {
    const { h, who } = await setup(t, { coreConfig: { duty: { enabled: true } } })
    const s = h.ctx.experience.registerSource({ id: 'test-s', label: '会话', category: 'dsh' })
    s.append([
        entry('w1', 'writer', 1, 'out', '发给编辑', '第三章请审', { link: 'L1' }),
        entry('e1', 'editor', 2, 'peer', '作者转来', '第三章请审', { link: 'L1' }),
        entry('e2', 'editor', 3, 'out', '发给中枢', '第三章审完了', { link: 'L2' }),
        entry('m1', 'main', 4, 'peer', '编辑转来', '第三章审完了', { link: 'L2' }),
        entry('x1', 'stranger', 5, 'user', '用户', '第三章不相干的事'),
    ])
    const refs = async id => (await h.ctx.experience.search({ query: '第三章' }, who(id))).items.map(item => item.ref).sort()
    // 同一次发送的两份（关联相同）只留一条；串联（thread）照样看得到两边。
    const linksOf = async id => (await h.ctx.experience.search({ query: '第三章' }, who(id))).items.map(item => item.link ?? item.ref).sort()
    assert.deepEqual(await linksOf('main'), ['L1', 'L2', 'x1'])
    assert.deepEqual(await linksOf('writer'), ['L1', 'L2'], '同一项目的两个会话，别的看不到')
    assert.deepEqual(await refs('stranger'), ['x1'], '不在项目里的工作会话只看自己')
    await assert.rejects(h.ctx.experience.read({ sessionId: 'main' }, who('writer')), /看不到会话 main/)
    await assert.rejects(h.ctx.experience.read({ ref: 'm1' }, who('writer')), /没有 m1/)

    const fromWriter = await h.ctx.experience.thread({ ref: 'w1' }, who('writer'))
    assert.deepEqual(fromWriter.items.map(item => item.ref), ['w1', 'e1', 'e2'], '中枢那一段看不到，也不从它往下走')
    assert.equal(fromWriter.note, '另有 1 处关联在你看不到的会话里')
    const fromHub = await h.ctx.experience.thread({ ref: 'w1' }, who('main'))
    assert.deepEqual(fromHub.items.map(item => item.ref), ['w1', 'e1', 'e2', 'm1'])
    assert.equal(fromHub.note, undefined)

    await h.ctx.core.sessions.setDuty('stranger', { by: BY })
    assert.deepEqual(await linksOf('stranger'), ['L1', 'L2', 'x1'])
    assert.equal((await h.ctx.experience.read({ ref: 'm1' }, who('stranger'))).entries[0].text, '第三章审完了')
})

test('自己的时间只查自己的时间线和当前中枢，即使它在项目目录里', async (t) => {
    const { h, who } = await setup(t)
    await h.ctx.core.sessions.assign('writer', 'own-time', { by: BY })
    await h.ctx.core.sessions.assign('stranger', 'team', { by: BY, team: 'test-team', member: 'member' })
    assert.equal(h.ctx.core.sessions.projectOf('writer')?.title, '小说')
    const source = h.ctx.experience.registerSource({ id: 'own-time-test', label: '会话', category: 'dsh' })
    source.append([
        entry('own', 'writer', 1, 'assistant', '回复', '样本个人'),
        entry('hub', 'main', 2, 'user', '用户', '样本中枢'),
        entry('project', 'editor', 3, 'assistant', '回复', '样本项目'),
        entry('team', 'stranger', 4, 'assistant', '回复', '样本 team'),
    ])
    const personal = who('writer')
    assert.deepEqual(h.ctx.experience.visibleThreads(personal), ['writer', 'main'])
    const found = await h.ctx.experience.search({ query: '样本' }, personal)
    assert.deepEqual(found.items.map(item => item.ref).sort(), ['hub', 'own'])
    assert.equal((await h.ctx.experience.read({ ref: 'hub' }, personal)).entries[0].text, '样本中枢')
    await assert.rejects(h.ctx.experience.read({ ref: 'project' }, personal), /没有 project/)
    await assert.rejects(h.ctx.experience.read({ sessionId: 'stranger' }, personal), /看不到会话 stranger/)
    await h.ctx.core.sessions.release('main', { by: BY })
    assert.deepEqual(h.ctx.experience.visibleThreads(personal), ['writer'])
})

test('读经历：默认文本预算 6000 字，显式传 maxCharacters 照用，上限仍是 32000', async (t) => {
    const { h, who } = await setup(t)
    const s = h.ctx.experience.registerSource({ id: 'test-budget', label: '会话', category: 'dsh' })
    s.append([entry('long', 'main', 1, 'user', '用户', '长'.repeat(40_000))])
    const brief = await h.ctx.experience.read({ ref: 'long' }, who('main'))
    assert.equal(brief.entries[0].text.length, 6_000, '默认预算 6000 字')
    assert.equal(brief.entries[0].nextOffset, 6_000, '读到这里接着读')
    assert.equal(brief.entries[0].totalCharacters, 40_000)
    const picked = await h.ctx.experience.read({ ref: 'long', maxCharacters: 12_000 }, who('main'))
    assert.equal(picked.entries[0].text.length, 12_000, '显式传的预算照用')
    const wide = await h.ctx.experience.read({ ref: 'long', maxCharacters: 99_999 }, who('main'))
    assert.equal(wide.entries[0].text.length, 32_000, '上限仍是 32000 字')
    assert.equal(wide.entries[0].nextOffset, 32_000)
})

test('时间：结果按核心的时区写、带偏移，另给多久以前；给出的 at 原样传回 since、until 是同一刻；不带偏移的按核心的时区', async (t) => {
    const { h, who } = await setup(t, { coreConfig: { timezone: 'America/New_York' } })
    const s = h.ctx.experience.registerSource({ id: 'test-s', label: '会话', category: 'dsh' })
    s.append([
        entry('a1', 'main', 1, 'user', '用户', '第一句关于风车'),
        entry('a2', 'main', 2, 'user', '用户', '第二句关于风车'),
        entry('a3', 'main', 3, 'user', '用户', '第三句关于风车'),
    ])
    const search = async args => (await h.ctx.experience.search({ query: '风车', ...args }, who('main'))).items
    const items = await search({})
    const second = items.find(item => item.ref === 'a2')
    assert.equal(second.at, '2026-11-04 21:02-05:00', 'T0 是北京 11-05 10:00，纽约是前一天 21:00')
    assert.match(second.ago, /前$/)
    assert.deepEqual((await search({ since: second.at })).map(item => item.ref).sort(), ['a2', 'a3'], 'since 含那一刻')
    assert.deepEqual((await search({ until: second.at })).map(item => item.ref), ['a1'], 'until 不含那一刻')
    assert.deepEqual((await search({ since: '2026-11-04 21:03' })).map(item => item.ref), ['a3'], '不带偏移的按核心的时区（纽约）')
    assert.deepEqual((await search({ since: '2026-11-05T02:03:00Z' })).map(item => item.ref), ['a3'], 'UTC 写法照认')
    const read = await h.ctx.experience.read({ ref: 'a2', limit: 1 }, who('main'))
    assert.equal(read.entries[0].at, second.at, '读原文的时间写法一样')
})

test('标题：后来一条条收进来、没写标题的条目沿用这个会话已有的标题（重启以后的增量不再显示成会话编号）', async (t) => {
    const { h, who } = await setup(t)
    const s = h.ctx.experience.registerSource({ id: 'test-s', label: '会话', category: 'dsh' })
    s.append([entry('t1', 'main', 1, 'user', '用户', '第一句关于钟楼', { title: '日常对话' })])
    s.append([entry('t2', 'main', 2, 'user', '用户', '第二句关于钟楼')])
    s.append([entry('t3', 'writer', 3, 'user', '用户', '别的会话关于钟楼')])
    const where = Object.fromEntries((await h.ctx.experience.search({ query: '钟楼' }, who('main'))).items.map(item => [item.ref, item.where]))
    assert.match(where.t2, /「日常对话」/)
    assert.doesNotMatch(where.t3, /日常对话/, '别的会话不沾')
})

test('同一消息拆出的过程 A 和回复 B 都能关键词、确定性语义检索，类别不同', async (t) => {
    const { h, who } = await setup(t, { embedder: true })
    const agent = h.ctx.agents.get('main')
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '过程 A：样本里的猫' }, { type: 'text', text: '回复 B：明天要下雨' }] } }, { surfaceOp: 'append' })
    const seq = agent.session.snapshotEvents().at(-1).seq
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitFor(() => h.ctx.experience.stats().vectors === 2, 'A/B 两条真实拆分条目的向量补算完')
    const expected = [[`dsh:main:${seq}:p`, '过程', '过程 A：样本里的猫'], [`dsh:main:${seq}`, '回复', '回复 B：明天要下雨']]
    assert.deepEqual((await readThread(h, 'main')).map(row => [row.ref, row.kind, row.text]), expected)
    for (const [index, keyword, semantic] of [[0, '样本里的猫', '喵星人'], [1, '明天要下雨', '降水预报']]) {
        const literal = await h.ctx.experience.search({ query: keyword }, who('main'))
        assert.deepEqual(literal.items.map(row => [row.ref, row.kind, row.match]), [[expected[index][0], expected[index][1], 'both']], '关键词和向量两路均命中同一条目')
        const meaning = await h.ctx.experience.search({ query: semantic }, who('main'))
        assert.equal(meaning.searched.semantic, 'ok')
        assert.deepEqual(meaning.items.map(row => [row.ref, row.kind, row.match, row.similarity]), [[expected[index][0], expected[index][1], 'semantic', 1]], '无字面交集时仅确定性向量命中，保留过程/回复类别')
    }
})

test('语义检索：向量后台补算；没有字面命中也能按意思找到；没有向量提供方只按关键词并写明', async (t) => {
    const { h, who } = await setup(t, { embedder: true })
    const s = h.ctx.experience.registerSource({ id: 'test-s', label: '会话', category: 'dsh' })
    s.append([entry('c1', 'main', 1, 'user', '用户', '样本里的猫叫甲'), entry('c2', 'main', 2, 'user', '用户', '明天要下雨')])
    await waitFor(() => h.ctx.experience.stats().vectors === 2, '向量补算完')
    const found = await h.ctx.experience.search({ query: '喵星人' }, who('main'))
    assert.deepEqual(found.items.map(item => item.ref), ['c1'])
    assert.equal(found.items[0].match, 'semantic')
    assert.match(found.note, /关键词、语义各取前 30 名合并/)

    const bare = await setup(t)
    bare.h.ctx.experience.registerSource({ id: 'test-s', label: '会话', category: 'dsh' }).append([entry('c1', 'main', 1, 'user', '用户', '家里的样本猫')])
    const plain = await bare.h.ctx.experience.search({ query: '样本猫' }, bare.who('main'))
    assert.deepEqual(plain.items.map(item => item.ref), ['c1'])
    assert.match(plain.note, /没有向量提供方，只做了关键词检索/)
})

test('交接整理的摘录：从上次边界起，只要说的话；截短、带编号，超上限留最新的；快照和系统条目不要', async (t) => {
    const { h } = await setup(t)
    const source = h.ctx.experience.registerSource({ id: 'digest', label: '来源', category: 'dsh' })
    source.append([
        entry('d0', 'main', 1, 'user', '用户·桌面', '边界之前说的'),
        entry('d1', 'main', 2, 'system', '交接', '交接到新对话'),
        entry('d2', 'main', 3, 'user', '用户·桌面', `用户说的长话${'字'.repeat(2500)}`),
        entry('d3', 'main', 4, 'system', '系统', 'Current runtime context. 一大段快照'),
        entry('d4', 'main', 5, 'user', '用户·桌面', 'Current runtime context. 混在用户条目里的快照'),
        entry('d5', 'main', 6, 'assistant', '回复', '助手的回复'),
        entry('d6', 'main', 7, 'assistant', '思考', '助手的思考'),
        entry('d7', 'main', 8, 'out', '发往手机', '发到手机的话'),
        entry('d8', 'main', 9, 'peer', '项目会话转来', '项目回报'),
    ])
    const all = h.ctx.experience.digest('main', { maxChars: 60_000 })
    assert.equal(all.entries, 4)
    assert.equal(all.omitted, 0)
    assert.doesNotMatch(all.text, /边界之前|一大段快照|混在用户条目|助手的思考/)
    assert.match(all.text, /……（共 2506 字）/)
    assert.ok(all.text.indexOf('用户说的长话') < all.text.indexOf('项目回报'), '按时间顺序')
    assert.match(all.text, /d5\] 助手的回复/)

    const capped = h.ctx.experience.digest('main', { maxChars: 200 })
    assert.equal(capped.entries, 3, '放不下的最旧的那条不放')
    assert.equal(capped.omitted, 1)
    assert.equal(capped.oldestRef, 'd2')
    assert.doesNotMatch(capped.text, /用户说的长话/)
})

test('只有操作、没有条目的一批：操作不丢（记录里一段只有工具调用，读取位置已经往前走了，丢了就补不回来）', async (t) => {
    const { h, who } = await setup(t)
    let batch = 0
    const source = h.ctx.experience.registerSource({
        id: 'test-ops-only', label: '只有操作', category: 'dsh',
        pull: async () => {
            batch += 1
            if (batch === 1) return { entries: [entry('o1', 'doc-ops', 1, 'user', '用户', '先查一下')], cursor: { n: 1 } }
            if (batch === 2) return { entries: [], ops: [{ id: 'op-only', thread: 'doc-ops', at: T0 + 120_000, tie: 2, tool: 'Grep', detail: '只有工具调用的一批' }], cursor: { n: 2 } }
            return { entries: [entry('o2', 'doc-ops', 3, 'assistant', '回复', '查完了')], cursor: { n: 3 } }
        },
    })
    t.after(() => source.dispose?.())
    await waitFor(() => batch >= 1, '第一次拉')
    await h.ctx.experience.refresh()
    await h.ctx.experience.refresh()
    const read = await h.ctx.experience.read({ sessionId: 'doc-ops', at: '2026-11-05' }, who('main'))
    const reply = read.entries.find(item => item.ref === 'o2')
    assert.ok(reply.ops?.some(line => line.includes('只有工具调用的一批')), JSON.stringify(reply))
})

test('向量补算：失败报一次，写进 searched；恢复时报 resolved，searched 不再带错误；之后再坏再报', async (t) => {
    const { h, who, reports } = await setup(t)
    let failing = true
    const fake = await h.ctx.plugin({
        name: 'test-flaky-embedder',
        apply: ctx => ctx.provide('embedder', {
            id: 'flaky', model: 'flaky', dimensions: 2,
            embed: async (texts) => {
                if (failing && texts.some(text => text.includes('补算'))) throw new Error('connect ETIMEDOUT')
                return texts.map(() => Float32Array.from([1, 0]))
            },
        }),
    })
    t.after(() => fake.dispose())
    const source = h.ctx.experience.registerSource({ id: 'test-embed', label: '来源', category: 'dsh' })
    const kinds = () => reports.filter(item => item.kind === 'experience/embed-failed')
    source.append([entry('e1', 'main', 1, 'user', '用户·桌面', '要补算的第一句')])
    await waitFor(() => kinds().length === 1, '失败报了')
    const degraded = await h.ctx.experience.search({ query: '第一句' }, who('main'))
    assert.equal(degraded.searched.backfillError, 'connect ETIMEDOUT')

    failing = false
    source.append([entry('e2', 'main', 2, 'user', '用户·桌面', '要补算的第二句')])
    await waitFor(() => kinds().some(item => item.data?.resolved === true), '恢复时关掉')
    await waitFor(async () => (await h.ctx.experience.search({ query: '第一句' }, who('main'))).searched.backfillError === undefined, '不再带错误')

    failing = true
    source.append([entry('e3', 'main', 3, 'user', '用户·桌面', '要补算的第三句')])
    await waitFor(() => kinds().filter(item => item.data?.resolved !== true).length === 2, '再坏再报')
})

test('msg 引用：之后只有压缩、交接、进程重开这类标记和渠道提醒时仍算没有新条目', async (t) => {
    const { h } = await setup(t)
    const source = h.ctx.experience.registerSource({ id: 'test-msg', label: '来源', category: 'dsh' })
    source.append([
        entry('m1', 'chat-1', 1, 'assistant', '回复', '先做到这里'),
        entry('m2', 'chat-1', 2, 'system', '压缩', 'DSH 压缩了这个会话的上下文'),
        entry('m3', 'chat-1', 3, 'system', '交接', '交接到新对话'),
        entry('m4', 'chat-1', 4, 'system', '进程重开', 'DSH 重新载入了这个会话'),
        entry('m5', 'chat-1', 5, 'system', '渠道提醒', '有一条消息还没回'),
    ])
    assert.equal((await h.ctx.core.refs.resolve({ kind: 'msg', id: 'm1' })).state, 'after:none')

    source.append([entry('m6', 'chat-1', 6, 'user', '用户', '接着来')])
    const moved = await h.ctx.core.refs.resolve({ kind: 'msg', id: 'm1' })
    assert.equal(moved.state, 'after:some')
    assert.equal(moved.line, '之后有 1 条新条目（紧接着的一条：用户 接着来）')
})

test('msg 引用编号不存在时报错', async (t) => {
    const { h } = await setup(t)
    const result = await h.ctx.core.refs.resolve({ kind: 'msg', id: 'no-such-entry' })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'error')
    assert.equal(result.message, '经历库里没有 no-such-entry')
})

async function experienceHost(t) {
    const h = await makeHarness(t, { core: false })
    const refs = createRefs()
    const registrations = []
    const tools = []
    const reports = []
    // 只替换与本场景无关的核心出口；refs、SQLite、Loader、Fiber、effect 均为生产实现。
    const core = {
        timezone: 'Asia/Shanghai',
        refs: { ...refs, register(kind, resolver) {
            const unregister = refs.register(kind, resolver)
            registrations.push({ kind, resolver, unregister })
            return unregister
        } },
        tool: definition => { tools.push(definition); return () => {} },
        report: (...args) => reports.push(args),
        sessions: { projectOf: () => null, teamOf: () => null, membersOf: () => [] },
    }
    await h.ctx.plugin({ name: 'development_fake-experience-core', apply(ctx) { ctx.provide('core', core) } })
    const logs = []
    const states = []
    h.ctx.logger.exporter({ export: message => logs.push(message) })
    h.ctx.on('internal/status', (fiber, oldState) => states.push({ uid: fiber.uid, state: fiber.state, oldState }))
    let healthyCleaned = false
    await h.ctx.plugin({ name: 'development_fake-healthy', apply(ctx) {
        ctx.provide('developmentFakeHealthy', { echo: text => `development_fake:${text}` })
        ctx.effect(() => () => { healthyCleaned = true }, 'development_fake: healthy cleanup')
    } })
    const healthy = () => {
        assert.equal(h.ctx.get('developmentFakeHealthy').echo('ok'), 'development_fake:ok')
        assert.equal(healthyCleaned, false)
    }
    const mount = (module = ExperienceModule) => {
        const fiber = h.ctx.plugin(module, { archiveFile: join(h.root, 'development_fake.sqlite'), startupDelaySeconds: 3600, pullSeconds: 0 })
        t.after(() => fiber.dispose())
        return fiber
    }
    return { ...h, refs, registrations, tools, reports, core, mount, logs, states, healthy }
}

test('msg 真实登记、查询、重复拒绝、卸载重装和旧注销身份保护', async t => {
    const h = await experienceHost(t)
    const first = h.mount()
    await first.await()
    assert.deepEqual(h.refs.kinds(), ['msg'])
    assert.deepEqual(h.registrations.map(row => row.kind), ['msg'])
    const old = h.registrations[0]
    assert.throws(() => h.refs.register('msg', () => ({ state: 'duplicate', line: 'development_fake' })), /已经有解析方/)
    const source = h.ctx.experience.registerSource({ id: 'development-fake', label: 'development_fake', category: 'dsh' })
    source.append([entry('development_fake-first', 'development_fake-thread', 0, 'user', '用户', 'development_fake：正文')])
    const result = { ok: true, state: 'after:none', line: '这一条之后同一线程还没有新条目', at: T0 }
    assert.deepEqual(await h.refs.resolve({ kind: 'msg', id: 'development_fake-first' }), result)
    await first.dispose()
    assert.equal(h.ctx.get('experience'), undefined, '真实 Host 撤掉服务')
    assert.deepEqual(await h.refs.resolve({ kind: 'msg', id: 'development_fake-first' }), { ok: false, reason: 'unregistered' })
    const second = h.mount()
    await second.await()
    assert.deepEqual(h.registrations.map(row => row.kind), ['msg', 'msg'])
    assert.notEqual(h.registrations[1].resolver, old.resolver)
    old.unregister()
    assert.deepEqual(await h.refs.resolve({ kind: 'msg', id: 'development_fake-first' }), result, '重开真实 SQLite 且旧注销不伤新登记')
    await second.dispose()
    assert.deepEqual(h.refs.kinds(), [])
})
