/**
 * 经历库的内置来源 DSH 会话：谁说的按 source.speaker 记、去掉来源标注；启动时按磁盘修订补读，之后一条条收；seq 接不上整份补读；
 * 旧日志没有 speaker 的保留库里的旧分类；DSH 解析器先按核心段身份排除草稿、标记与显示段，再在轮末按核心结果拆回复和过程。
 * 甲留下的 `dsh-collected` 只用于首次校验；新版将 `dsh-frozen` 永久作为写入分界，失败后重交完整后缀，收藏编号不改写。
 * 核心、会话、SQLite 都是真的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { interruptedTurnClosers } from '@deepseek-ai/dsh-session'

import * as ExperienceModule from '../experience/index.js'
import { openArchive } from '../experience/archive.js'
import { createDshParser, eventDigest } from '../experience/dsh.js'
import { ROUTE, SessionId, createUserMessage, makeHarness, waitFor } from './harness.mjs'
import { repliesDomainSpec } from '../core/replies.js'
import { MATRIX } from './final-reply-matrix.mjs'

const say = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

const archiveRows = (h, sessionId) => {
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    try {
        return Object.fromEntries(['entries', 'ops'].map(table => [table,
            archive.db.prepare(`select * from ${table} where session_id = ? order by at, tie, id`).all(sessionId),
        ]))
    } finally { archive.close() }
}
const boundaryFields = ({ sessionId, through, basis, logEnd }) => ({ sessionId, through, basis, logEnd })

async function mountExperience(t, h) {
    const fiber = await mountNow(h)
    t.after(() => fiber.dispose())
    return fiber
}

const HUB = { kind: 'external', name: 'test', readOnly: true }
const entriesOf = async (h, sessionId) => {
    try {
        return (await h.ctx.experience.read({ sessionId, at: '2000-01-01', limit: 100 }, HUB)).entries
    } catch (error) {
        if (/没有条目/.test(error.message)) return []
        throw error
    }
}

/** 只挂上经历库、不登记收尾：要重新挂载（模拟 Host 重启后的整份补读）的用例自己收。 */
function mountNow(h) {
    return h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
}

/** 游标从另一个 SQLite 连接读取，确认已经持久化。 */
function cursorOf(h, sessionId, kind = 'frozen') {
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    try {
        return archive.cursor(`dsh-${kind}:${sessionId}`)
    } finally {
        archive.close()
    }
}

async function mountAfterStartup(t, h) {
    const fiber = await mountExperience(t, h)
    let pulled = false
    // 启动依次补读会话再拉来源；`pullSeconds` 为 0，测试也不手动触发 refresh。
    h.ctx.experience.registerSource({ id: 'development-fake-startup', label: '测试启动屏障', pull: () => { pulled = true } })
    await waitFor(() => pulled, '启动补读已结束')
    return fiber
}

/** 直接往会话日志里追加一句用户的话：不跑一轮，事件号就是会话的下一个号，用来精确对准某一条。
 *  核心的入口这一步不走，所以要自己把 `speaker` 放好（没有 speaker 会被当成旧日志，见 `settleDsh`）。 */
const appendSaid = (agent, text) => agent.session.append('user/message',
    createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', speaker: { kind: 'user' } } }),
    { surfaceOp: 'append' })

const preset = 'plain-preset'
const agentOptionsFor = h => ({
    agentOptions: { ...ROUTE },
    setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, preset) },
})

async function createColdSession(h, sessionId, text, origin) {
    // 核心也会在启动时观察磁盘会话，先等它完成，后续 spy 只计经历库的补读。
    await waitFor(() => h.ctx.core.provenance.lastUserSpoke().status === 'ready', '核心启动恢复已结束')
    const handle = await h.ctx.agents.create({
        sessionId: SessionId(sessionId),
        meta: { cwd: h.workDirectory, agentPreset: preset, ...(origin === undefined ? {} : { origin }) },
        ...agentOptionsFor(h),
    })
    try {
        appendSaid(handle.agent, text)
        assert.equal(await h.ctx.sessions.flush(handle.agent.session), true, '会话日志已持久化')
    } finally {
        await handle.dispose()
    }
    assert.equal(h.ctx.agents.get(SessionId(sessionId)), undefined, '启动时从磁盘发现会话')
}

async function diskRevision(h, sessionId) {
    const snapshot = await h.ctx.sessionPersistence.stat(SessionId(sessionId))
    assert.ok(typeof snapshot?.revision === 'string' && snapshot.revision !== '', '磁盘会话有修订号')
    return snapshot.revision
}

test('启动从磁盘发现子代理会话时跳过整份读取', async (t) => {
    const h = await makeHarness(t)
    const sessionId = 'development_fake-cold-subagent'
    await createColdSession(h, sessionId, '子代理会话里的话', 'subagent')
    const record = (await h.ctx.sessionQuery.listSessions()).find(item => item.header.id === sessionId)
    assert.equal(record?.header.origin, 'subagent')
    assert.equal(record.live, false)
    const reads = t.mock.method(h.ctx.sessionQuery, 'observeSession')
    await mountAfterStartup(t, h)
    assert.equal(reads.mock.callCount(), 0)
    assert.equal(cursorOf(h, sessionId), undefined)
    assert.equal(cursorOf(h, sessionId, 'rev'), undefined)
    assert.deepEqual(await entriesOf(h, sessionId), [])
})

test('冷会话成功补读后记住修订号，同修订重启可读可查，恢复会话后从内存续收', async (t) => {
    const h = await makeHarness(t)
    const sessionId = 'development_fake-cold-resume'
    const original = '风车旁边的一句话'
    await createColdSession(h, sessionId, original)
    const revision = await diskRevision(h, sessionId)
    const reads = t.mock.method(h.ctx.sessionQuery, 'observeSession')
    const first = await mountAfterStartup(t, h)
    assert.equal(reads.mock.callCount(), 1)
    assert.equal(cursorOf(h, sessionId, 'rev'), revision)
    const archived = (await entriesOf(h, sessionId)).map(({ ref, text }) => [ref, text])
    assert.deepEqual(archived.map(([, text]) => text), [original])
    await first.dispose()

    reads.mock.resetCalls()
    await mountAfterStartup(t, h)
    assert.equal(reads.mock.callCount(), 0, '同一份 SQLite 库跳过修订未变的冷日志')
    assert.deepEqual((await entriesOf(h, sessionId)).map(({ ref, text }) => [ref, text]), archived)
    const found = await h.ctx.experience.search({ sessionId, query: '风车旁边' }, HUB)
    assert.deepEqual(found.items.map(item => item.ref), [archived[0][0]])

    const handle = await h.ctx.agents.resume({ resumeSessionId: SessionId(sessionId), ...agentOptionsFor(h) })
    t.after(() => handle.dispose())
    reads.mock.resetCalls()
    appendSaid(handle.agent, '恢复后接着说的第一句')
    appendSaid(handle.agent, '恢复后接着说的第二句')
    await waitFor(async () => (await entriesOf(h, sessionId)).some(item => item.text === '恢复后接着说的第二句'), '恢复后的真实会话事件已入库')
    const entries = await entriesOf(h, sessionId)
    const spoken = entries.filter(item => item.role === '用户')
    assert.deepEqual(spoken.map(item => item.text), [original, '恢复后接着说的第一句', '恢复后接着说的第二句'])
    assert.equal(spoken[0].ref, archived[0][0])
    assert.equal(reads.mock.callCount(), 0, '实时续收读取已恢复的内存日志')
    assert.equal(cursorOf(h, sessionId, 'rev'), revision, '实时收录不更新冷读修订号')
})

test('磁盘修订变更后重启重新补读并收录后来写入的条目', async (t) => {
    const h = await makeHarness(t)
    const sessionId = 'development_fake-cold-changed'
    await createColdSession(h, sessionId, '第一次启动前写入的话')
    const first = await mountAfterStartup(t, h)
    const previous = await diskRevision(h, sessionId)
    assert.equal(cursorOf(h, sessionId, 'rev'), previous)
    await first.dispose()

    const handle = await h.ctx.agents.resume({ resumeSessionId: SessionId(sessionId), ...agentOptionsFor(h) })
    try {
        appendSaid(handle.agent, '经历库停用时写进磁盘的话')
        assert.equal(await h.ctx.sessions.flush(handle.agent.session), true)
    } finally {
        await handle.dispose()
    }
    const changed = await diskRevision(h, sessionId)
    assert.notEqual(changed, previous)
    const reads = t.mock.method(h.ctx.sessionQuery, 'observeSession')
    await mountAfterStartup(t, h)
    assert.equal(reads.mock.callCount(), 1)
    assert.deepEqual((await entriesOf(h, sessionId)).filter(item => item.role === '用户').map(item => item.text), ['第一次启动前写入的话', '经历库停用时写进磁盘的话'])
    assert.equal(cursorOf(h, sessionId, 'rev'), changed)
})

test('列磁盘修订失败时退回逐个补读，不取消整批启动收录', async (t) => {
    const h = await makeHarness(t)
    const sessionId = 'development_fake-cold-list-fail'
    const original = '修订号列举失败仍要补读的话'
    await createColdSession(h, sessionId, original)
    const originalList = h.ctx.sessionPersistence.list.bind(h.ctx.sessionPersistence)
    let listCalls = 0
    t.mock.method(h.ctx.sessionPersistence, 'list', async (...args) => {
        listCalls += 1
        if (listCalls >= 2) throw new Error('模拟修订列举失败')
        return originalList(...args)
    })
    const reads = t.mock.method(h.ctx.sessionQuery, 'observeSession')
    await mountAfterStartup(t, h)
    assert.equal(reads.mock.callCount(), 1)
    assert.deepEqual((await entriesOf(h, sessionId)).map(item => item.text), [original])
    assert.equal(cursorOf(h, sessionId, 'rev'), undefined)
})

test('冷读后写库失败只保留待补分界，同修订重启会重读并补上条目', async (t) => {
    const h = await makeHarness(t)
    const sessionId = 'development_fake-cold-retry'
    const original = '需要在重启后补回的话'
    await createColdSession(h, sessionId, original)
    const revision = await diskRevision(h, sessionId)
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    try {
        archive.db.exec(`create trigger test_fail_cold_write before insert on entries when new.session_id = '${sessionId}' begin select raise(abort, '冷读写库失败（测试替身）'); end;`)
        const reports = []
        h.ctx.core.onReport(item => reports.push(item))
        const reads = t.mock.method(h.ctx.sessionQuery, 'observeSession')
        const first = await mountAfterStartup(t, h)
        assert.equal(reads.mock.callCount(), 1)
        assert.ok(reports.some(item => item.kind === 'experience/ingest-failed' && /冷读写库失败（测试替身）/.test(item.text)))
        assert.equal(cursorOf(h, sessionId)?.pending, true)
        assert.equal(cursorOf(h, sessionId, 'rev'), undefined)
        assert.deepEqual(await entriesOf(h, sessionId), [])
        await first.dispose()

        archive.db.exec('drop trigger test_fail_cold_write')
        assert.equal(await diskRevision(h, sessionId), revision)
        reads.mock.resetCalls()
        await mountAfterStartup(t, h)
        assert.equal(reads.mock.callCount(), 1)
        assert.deepEqual((await entriesOf(h, sessionId)).map(item => item.text), [original])
        assert.equal(cursorOf(h, sessionId)?.pending, false)
        assert.equal(cursorOf(h, sessionId, 'rev'), revision)
    } finally {
        archive.close()
    }
})

test('谁说的按 source.speaker 记，来源标注去掉；启动时整份读，之后的一轮一条条收进来', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '我本人说的' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '第一轮')
    await mountExperience(t, h)
    await waitFor(async () => h.ctx.experience.stats().entries >= 2, '启动时整份读')
    await h.ctx.core.deliver('main', { key: 'k1', text: '项目会话转来的话', source: { kind: 'assistant-session' }, speaker: { kind: 'session', sessionId: 'work-1' }, link: 'L9' })
    await waitFor(async () => (await h.turnEnds('main')).length === 2, '第二轮')
    await waitFor(async () => (await entriesOf(h, 'main')).length === 4, '第二轮一条条收进来')
    const entries = await entriesOf(h, 'main')
    assert.deepEqual(entries.map(item => [item.role, item.kind]), [['用户', '用户'], ['助手', '回复'], ['会话转来', '会话转来'], ['助手', '回复']])
    assert.equal(entries[0].party, '桌面')
    assert.equal(entries[2].party, '会话 work-1')
    assert.equal(entries[2].link, 'L9')
    assert.equal(entries[2].text, '项目会话转来的话', '来源标注去掉，只留原文')
    assert.match(entries[0].ref, /^dsh:main:\d+$/, '编号照旧')
})

test('首次整份补读无旧经历时建立 empty 分界且不再写收录水位', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('watermark')
    agent.followup(say('用来核对水位的一句话'))
    await waitFor(async () => (await h.turnEnds('watermark')).length === 1, '会话结束')
    await mountExperience(t, h)
    await waitFor(async () => h.ctx.experience.stats().entries >= 2, '经历收录')
    const events = await h.events('watermark')
    const last = events.at(-1)
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    try {
        const cursor = archive.cursor(`dsh-frozen:watermark`)
        assert.equal(cursor.through, -1)
        assert.equal(cursor.format, agent.session.header.version)
        assert.equal(cursor.basis, 'empty')
        assert.equal(cursor.logEnd, last.seq)
        assert.equal(archive.cursor('dsh-collected:watermark'), undefined, '新版不再更新旧水位')
    } finally {
        archive.close()
    }
})

test('实时逐条收录与重启后的整份补读条目一致', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('same-path')
    let fiber = await mountNow(h)
    await waitFor(() => cursorOf(h, 'same-path')?.basis === 'empty', '先定空分界')
    agent.followup(say('实时与补读一致性样本'))
    await waitFor(async () => (await h.turnEnds('same-path')).length === 1, '实时轮结束')
    await waitFor(async () => (await entriesOf(h, 'same-path')).some(item => item.kind === '回复'), '实时回复入库')
    const snapshot = async () => (await entriesOf(h, 'same-path')).map(({ ref, tie, role, kind, text }) => ({ ref, tie, role, kind, text }))
    const live = await snapshot()
    await fiber.dispose()
    fiber = await mountNow(h)
    t.after(() => fiber.dispose())
    await waitFor(async () => (await snapshot()).length === live.length, '整份补读完成')
    assert.deepEqual(await snapshot(), live)
})

// N4 的文字只从 T27 场景表取；两块与取回形态投影同一份 attempts，不再复制样本正文。
const matrixScene = id => {
    const scene = MATRIX.find(item => item.id === id)
    assert.ok(scene, `T27 场景 ${id} 存在`)
    return scene
}
for (const shape of ['two-blocks', 'recalled-new', 'silent', 'wait', 'interrupted']) {
    test(`N4 干净记录清理后同组事件实时与新实例整份补读逐行一致：${shape}`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), 'development_fake-i03-clean-'))
        const cleanup = []
        t.after(async () => {
            for (const close of cleanup.reverse()) await close()
            await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        })
        const lifecycle = { after: close => cleanup.push(close) }
        const h = await makeHarness(lifecycle, { root })
        const sessionId = `development_fake-clean-${shape}`
        const agent = await h.createSession(sessionId)
        let fiber = await mountNow(h)
        cleanup.push(() => fiber.dispose())
        const reports = []
        h.ctx.core.onReport(row => reports.push(row))
        await h.ctx.experience.refresh()
        await waitFor(() => cursorOf(h, sessionId)?.pending === false, '首次整份读取已经完成')
        const texts = ['silent', 'wait'].includes(shape) ? matrixScene(shape).attempts[0]
            : shape === 'interrupted' ? matrixScene('abort').attempts[0]
                : matrixScene('last-block').attempts[0].slice(-2)
        const chunks = shape === 'recalled-new' ? texts.map(text => [text]) : [texts]
        agent.session.append('turn/start', { turn: 1 })
        const hookTurns = []
        const messages = []
        for (const [index, chunk] of chunks.entries()) {
            agent.session.append('step/start', { turn: 1, step: index + 1 })
            const hookTurn = h.ctx.core.hooks.beginTurn(sessionId)
            hookTurns.push(hookTurn)
            await h.ctx.core.hooks.run('turnEnd', { sessionId, turn: hookTurn, draft: chunk.at(-1) })
            assert.equal((await h.ctx.core.hooks.bindTurn(sessionId, hookTurn, { turn: 1, role: shape === 'recalled-new' && index === 0 ? 'recalled' : 'answer' })).bound, true)
            await h.ctx.core.hooks.segments(sessionId, { turn: 1, step: index + 1, pieces: chunk.map((_text, piece) => ({ piece, role: 'answer', hookTurn, ...(shape === 'recalled-new' && index === 0 ? { recalled: true } : {}) })) })
            agent.session.append('assistant/message', { turn: 1, step: index + 1, stream: [], message: createAssistantMessage({ content: chunk.map(text => ({ type: 'text', text })), source: { provider: 'development_fake', model: 'i03' } }) }, { surfaceOp: 'append' })
            messages.push(agent.session.snapshotEvents().at(-1))
            agent.session.append('step/end', { turn: 1, step: index + 1 })
        }
        const domain = h.ctx.storageDomain.get(repliesDomainSpec.name)
        const records = table => [...domain.table(table).entries()].map(([, row]) => row).filter(row => row.sessionId === sessionId)
        assert.equal(records('turns').length, 1, '先证明 turns 确实建成，不能拿从未有记录冒充已清理')
        assert.equal(records('segments').length, chunks.length)
        assert.equal(records('hook_turns').length, chunks.length)
        for (const turn of hookTurns) await h.ctx.core.hooks.run('turnSettled', { sessionId, turn, record: {} })
        let reason = { kind: 'completed' }
        if (shape === 'interrupted') {
            assert.equal(await h.ctx.sessions.flush(agent.session), true)
            const closers = interruptedTurnClosers(agent.session.snapshotEvents())
            const end = closers.find(event => event.type === 'turn/end' && event.data.turn === 1)
            assert.equal(end?.data.reason.kind, 'interrupted', '有文字但无轮末的日志由上游真实恢复 producer 补出 interrupted')
            reason = end.data.reason
        }
        agent.session.append('turn/end', { turn: 1, reason })
        // 同链后继输入是处理完成屏障：silent/wait 没有任何回复或过程行，也必须等轮末真的收完。
        appendSaid(agent, 'development_fake：轮末处理屏障')
        await waitFor(async () => (await entriesOf(h, sessionId)).some(row => row.text === 'development_fake：轮末处理屏障'), '实时轮末已处理')
        await waitFor(() => ['turns', 'segments', 'hook_turns'].every(table => records(table).length === 0), '干净轮三个表均已清理')
        const expected = shape === 'two-blocks' ? [[`dsh:${sessionId}:${messages[0].seq}:p`, '过程', texts[0]], [`dsh:${sessionId}:${messages[0].seq}`, '回复', texts[1]]]
            : shape === 'recalled-new' ? [[`dsh:${sessionId}:${messages[0].seq}`, '过程', texts[0]], [`dsh:${sessionId}:${messages[1].seq}`, '回复', texts[1]]]
                : shape === 'interrupted' ? [[`dsh:${sessionId}:${messages[0].seq}:p`, '过程', texts[0]]] : []
        const contents = rows => rows.filter(row => ['回复', '过程'].includes(row.kind)).map(row => [row.id, row.kind, row.text])
        const live = contents(archiveRows(h, sessionId).entries)
        assert.deepEqual(live, expected, '实时编号、类别、正文各自有独立期望，空场景不混收控制标记')
        const events = agent.session.snapshotEvents()
        const liveReply = await h.ctx.core.replyOf(sessionId, 1, events)
        assert.equal(liveReply.kind, shape === 'interrupted' ? 'unavailable' : ['silent', 'wait'].includes(shape) ? shape : 'reply')
        await fiber.dispose()
        cleanup.pop()
        await cleanup.pop()()
        // 清掉经历副本，防止新实例没有实际补读、只是读到旧行也碰巧相等；日志与回复域不改。
        const archive = openArchive(join(root, 'experience.sqlite'))
        archive.db.prepare('delete from entries where session_id = ?').run(sessionId)
        archive.close()
        const restarted = await makeHarness(lifecycle, { root })
        assert.equal(restarted.ctx.agents.get(SessionId(sessionId)), undefined, '新 Host 无活会话，确实走冷日志整份读取')
        const rereadEvents = (await restarted.ctx.sessionQuery.readSession(SessionId(sessionId))).events
        // readSession 每读一份先把全部会话列一遍，启动收录逐份读会成平方级；冷读只能走不列全部的那条路。
        const listingReads = t.mock.method(restarted.ctx.sessionQuery, 'readSession')
        const reopened = restarted.ctx.storageDomain.get(repliesDomainSpec.name)
        for (const table of ['turns', 'segments', 'hook_turns']) assert.equal([...reopened.table(table).entries()].length, 0, '新实例从真实持久域确认记录已经删除')
        fiber = await mountNow(restarted)
        cleanup.push(() => fiber.dispose())
        await waitFor(async () => (await entriesOf(restarted, sessionId)).some(row => row.text === 'development_fake：轮末处理屏障'), '新实例重建经历条目')
        assert.equal(listingReads.mock.callCount(), 0, '重启后整份补读不经 readSession')
        assert.deepEqual(rereadEvents, events, '实时与重启补读使用同一组完整事件')
        assert.deepEqual(await restarted.ctx.core.replyOf(sessionId, 1, rereadEvents), liveReply, '记录删除后核心默认读法也不漂移')
        assert.deepEqual(contents(archiveRows(restarted, sessionId).entries), live, '逐行比较回复和过程的编号、类别与正文')
        assert.ok(!reports.some(row => row.kind === 'experience/ingest-failed'))
    })
}

test('整份补读遇到冻结分界时保留分界内旧条目，只收分界后的产出', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('frozen')
    agent.followup(say('边界测试里的新话'))
    await waitFor(async () => (await h.turnEnds('frozen')).length === 1, '会话结束')
    const events = await h.events('frozen')
    const through = events.find(event => event.type === 'assistant/message').seq - 1
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.write({ source: 'dsh', sessionId: 'frozen', origin: 'dsh-events' }, [{ id: `dsh:frozen:${through}`, at: events.at(-2).time, tie: through, role: 'user', kind: '用户', text: '冻结前的原文' }])
    archive.setCursor('dsh-frozen:frozen', { through, format: agent.session.header.version, basis: 'manual' })
    archive.close()
    await mountExperience(t, h)
    await waitFor(async () => h.ctx.experience.stats().entries >= 2, '分界后收录')
    const entries = await entriesOf(h, 'frozen')
    assert.ok(entries.some(item => item.text === '冻结前的原文'), '冻结分界内的内容原样保留')
    assert.ok(entries.some(item => item.role === '助手'), '分界后的回复照常收录')
    const seqOf = item => Number(String(item.ref).split(':').at(-1))
    assert.deepEqual(entries.filter(item => seqOf(item) <= through).map(item => item.ref), [`dsh:frozen:${through}`], '分界以前只有预先放进去的那一条，没有补收')
})

test('没有收录水位但旧条目坐标对得上时升级并冻结旧历史', async (t) => {
    const h = await makeHarness(t, { core: false })
    const agent = await h.createSession('main')
    agent.followup(say('核心装上之前说的一'))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '第一轮')
    agent.followup(say('核心装上之前说的二'))
    await waitFor(async () => (await h.turnEnds('main')).length === 2, '第二轮')
    await h.mountCore()
    const [first] = (await h.events('main')).filter(event => event.type === 'user/message')
    // 旧插件收录过第一句（分类是"用户·QQ"），迁移后 origin 改成 dsh-events。
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.write({ source: 'dsh', sessionId: 'main', origin: 'dsh-events' }, [{ id: `dsh:main:${first.seq}`, at: first.time, tie: first.seq, role: 'user', kind: '用户', party: 'QQ', text: '核心装上之前说的一' }])
    archive.close()
    await mountExperience(t, h)
    await waitFor(() => cursorOf(h, 'main')?.basis === 'upgraded', '启动时建立升级分界')
    const inputs = (await entriesOf(h, 'main')).filter(item => item.kind !== '回复')
    assert.deepEqual(inputs.map(item => [item.text, item.kind, item.party ?? null]), [['核心装上之前说的一', '用户', 'QQ']])
    assert.equal(cursorOf(h, 'main').basis, 'upgraded')
    assert.equal(cursorOf(h, 'main').through, (await h.events('main')).at(-1).seq, '升级分界冻结完整旧日志')
})

test('无水位历史含轮中插话时按 arrivedAt 升级，不暂停', async (t) => {
    const h = await makeHarness(t, { core: false })
    const agent = await h.createSession('upgrade-interjection')
    const arrivedAt = 3000
    agent.session.append('user/message', {
        role: 'user',
        source: { kind: 'user', speaker: { kind: 'user' }, arrivedAt },
        content: [{ type: 'text', text: '轮中插话的历史条目' }],
    }, { surfaceOp: 'append' })
    const [event] = await h.events('upgrade-interjection')
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.write({ source: 'dsh', sessionId: 'upgrade-interjection', origin: 'dsh-events' }, [{ id: `dsh:upgrade-interjection:${event.seq}`, at: arrivedAt, tie: event.seq, role: 'user', kind: '用户', text: '轮中插话的历史条目' }])
    archive.close()
    await h.mountCore()
    await mountExperience(t, h)
    await waitFor(() => cursorOf(h, 'upgrade-interjection')?.basis === 'upgraded', '建立升级分界')
    assert.equal(cursorOf(h, 'upgrade-interjection').basis, 'upgraded')
    assert.notEqual(cursorOf(h, 'upgrade-interjection').basis, 'paused')
})

test('插进正在跑的一轮的话：条目时间用它实际到达的时刻（source.arrivedAt），编号和 tie 照旧按日志', async () => {
    const parser = parserOf()
    const [entry] = (await parser.feed({ type: 'user/message', seq: 40, time: 5000, data: { role: 'user', source: { kind: 'user', speaker: { kind: 'user' }, arrivedAt: 3000 }, content: [{ type: 'text', text: '轮中插的一句' }] } })).entries
    assert.equal(entry.at, 3000)
    assert.equal(entry.tie, 40)
    assert.equal(entry.id, 'dsh:S:40')
    const [plain] = (await parser.feed({ type: 'user/message', seq: 41, time: 6000, data: { role: 'user', source: { kind: 'user', speaker: { kind: 'user' } }, content: [{ type: 'text', text: '平常的一句' }] } })).entries
    assert.equal(plain.at, 6000)
})

test('上游每轮附给模型的上下文（运行时快照、时间采样、skill 目录）不进经历库；插件转交和来处不明的照收', async () => {
    const parser = parserOf()
    const message = (seq, source, text) => ({ type: 'user/message', seq, time: 1000 + seq, data: { role: 'user', source, content: [{ type: 'text', text }] } })
    const events = [
        message(1, { kind: 'runtime-context', form: 'snapshot' }, 'Current runtime context. 一段快照'),
        message(2, { kind: 'time-context', form: 'snapshot' }, 'Time sampled while preparing turn 3'),
        message(3, { kind: 'skill-catalog', form: 'catalog' }, '可用的 skill 列表'),
        message(4, { kind: 'schedule', speaker: { kind: 'program', plugin: 'schedule' } }, '定时提醒：给花浇水'),
        message(5, { kind: 'something-old' }, '旧日志里没有 speaker 的一句'),
    ]
    const kept = (await Promise.all(events.map(event => parser.feed(event)))).flatMap(result => result.entries).map(entry => entry.text)
    assert.deepEqual(kept, ['定时提醒：给花浇水', '旧日志里没有 speaker 的一句'])
})

// C14：解析器直接使用核心替身验证回复与段身份。
const beginOf = (seq, turn = 1) => ({ type: 'turn/start', seq, time: 1000 + seq, data: { turn } })
const replyEvent = (seq, content, step = seq, turn = 1) => ({ type: 'assistant/message', seq, time: 1000 + seq, data: { turn, step, message: { content: content.map(text => ({ type: 'text', text })) } } })
const endOf = (seq, turn = 1) => ({ type: 'turn/end', seq, time: 1000 + seq, data: { turn } })
const parserOf = (reply = { kind: 'reply', text: 'default' }, pieces = []) => createDshParser('S', { replyOf: async () => reply, piecesOf: async () => pieces })
test('轮末才收回复，前序模型消息在下条模型消息到来时按过程释放', async () => {
    const parser = parserOf({ kind: 'reply', text: 'C' })
    await parser.feed(beginOf(1)); await parser.feed(replyEvent(2, ['A']))
    assert.equal(parser.heldSeq(), 2)
    const prior = await parser.feed(replyEvent(3, ['B', 'C']))
    assert.deepEqual(prior.entries.map(x => [x.id, x.kind, x.text]), [['dsh:S:2', '过程', 'A']])
    assert.equal(parser.heldSeq(), 3)
    assert.deepEqual((await parser.feed(endOf(4))).entries.map(x => [x.id, x.kind, x.text]), [['dsh:S:3:p', '过程', 'B'], ['dsh:S:3', '回复', 'C']])
    assert.equal(parser.heldSeq(), null)
})
test(':p 按最后文字块的位置分出定稿；同文过程块不会被误删', async () => {
    const parser = parserOf({ kind: 'reply', text: 'same' })
    await parser.feed(beginOf(1)); await parser.feed(replyEvent(7, ['same', 'B', 'same']))
    assert.deepEqual((await parser.feed(endOf(8))).entries.map(x => [x.id, x.kind, x.text, x.tie]), [['dsh:S:7:p', '过程', 'same\nB', 6.75], ['dsh:S:7', '回复', 'same', 7]])
})
test('被拦轮末条只有照发标记仍收 withheld 定稿说明', async () => {
    const parser = parserOf({ kind: 'withheld', notice: '本轮回复已扣留', disposition: 'unresolved' }, [{ step: 8, piece: null, role: 'sentinel' }])
    await parser.feed(beginOf(1))
    await parser.feed(replyEvent(8, ['[照发]'], 8))
    const result = await parser.feed(endOf(9))
    assert.deepEqual(result.entries.map(entry => [entry.kind, entry.text]), [['回复', '本轮回复已扣留']])
})

test('原生草稿身份晚到时释放前重读；实时与整份补读结果一致', async () => {
    // replyOf/piecesOf 是核心读取接口的最小替身；原生段身份在事件处理后才补入，模拟 stop 核对时序。
    const events = [
        beginOf(1, 1), replyEvent(2, ['被拦原生草稿'], 11, 1), replyEvent(3, ['后续过程'], 12, 1), replyEvent(4, ['[照发]'], 13, 1), endOf(5, 1),
        beginOf(6, 2), replyEvent(7, ['[照发]'], 21, 2), endOf(8, 2),
    ]
    const finalIdentities = [
        { step: 11, piece: null, role: 'draft' }, { step: 13, piece: null, role: 'sentinel' }, { step: 21, piece: null, role: 'sentinel' },
    ]
    const run = async lateIdentity => {
        const identities = lateIdentity ? [] : [...finalIdentities]
        const parser = createDshParser('S', {
            replyOf: async turn => turn === 2
                ? { kind: 'withheld', notice: '扣留说明', disposition: 'unresolved' }
                : { kind: 'reply', text: '核心定稿', disposition: 'pass' },
            piecesOf: async () => identities,
        })
        const output = []
        for (const event of events) {
            output.push(...(await parser.feed(event)).entries)
            if (lateIdentity && event.type === 'assistant/message' && event.data.step === 11) identities.push(finalIdentities[0])
            if (lateIdentity && event.type === 'assistant/message' && event.data.step === 13) identities.push(finalIdentities[1])
            if (lateIdentity && event.type === 'assistant/message' && event.data.step === 21) identities.push(finalIdentities[2])
        }
        return output.map(({ id, tie, kind, text }) => ({ id, tie, kind, text }))
    }
    const live = await run(true)
    const reread = await run(false)
    assert.deepEqual(live, reread)
    assert.deepEqual(live.map(item => [item.kind, item.text]), [['过程', '后续过程'], ['回复', '核心定稿'], ['回复', '扣留说明']])
})
test('silent/wait 标记不收，withheld 用核心 notice；unavailable 全记过程', async () => {
    for (const kind of ['silent', 'wait']) {
        const parser = parserOf({ kind })
        await parser.feed(beginOf(1)); await parser.feed(replyEvent(5, ['留存文字', kind === 'silent' ? '[不发]' : '[等待]']))
        assert.deepEqual((await parser.feed(endOf(6))).entries.map(x => x.text), ['留存文字'])
    }
    const held = parserOf({ kind: 'withheld', notice: '核心通知', disposition: 'unresolved' })
    await held.feed(beginOf(1)); await held.feed(replyEvent(5, ['正文']))
    assert.deepEqual((await held.feed(endOf(6))).entries.map(x => x.text), ['正文', '核心通知'])
    const unavailable = parserOf({ kind: 'unavailable', cause: 'interrupted' })
    await unavailable.feed(beginOf(1)); await unavailable.feed(replyEvent(5, ['过程']))
    assert.deepEqual((await unavailable.feed(endOf(6))).entries.map(x => [x.kind, x.text]), [['过程', '过程']])
})
test('silent 没有最终文字时保留工具边界前的过程，不把最后非空文字当控制标记', async () => {
    for (const tail of [[], [{ type: 'text', text: '   ' }]]) {
        const parser = parserOf({ kind: 'silent' })
        await parser.feed(beginOf(1))
        const event = replyEvent(5, ['工具前的过程文字'])
        event.data.message.content.push({ type: 'tool-call', id: 'c1', name: 'read_file', arguments: { file_path: 'a.txt' } }, ...tail)
        const pending = await parser.feed(event)
        assert.deepEqual(pending.ops.map(op => [op.id, op.tie, op.tool]), [['dsh:S:5:c1', 5, 'read_file']])
        const result = await parser.feed(endOf(6))
        assert.deepEqual(result.entries.map(entry => [entry.id, entry.kind, entry.text, entry.tie]), [['dsh:S:5:p', '过程', '工具前的过程文字', 4.75]])
    }
})
test('未结束轮遇 turn/start 或 session/end-seed 时按过程放出；原生 piece:null 整步排除', async () => {
    const parser = parserOf({ kind: 'unavailable', cause: 'interrupted' }, [{ step: 2, piece: 0, role: 'draft' }, { step: 4, piece: null, role: 'sentinel' }])
    await parser.feed(beginOf(1)); await parser.feed(replyEvent(2, ['draft'], 2))
    await parser.feed(replyEvent(4, ['blocked'], 4))
    assert.deepEqual((await parser.feed(beginOf(5, 2))).entries.map(x => x.text), [])
    await parser.feed(replyEvent(6, ['unclosed'], 6, 2))
    assert.equal((await parser.feed({ type: 'session/end-seed', seq: 7, time: 1007, data: {} })).entries[0].text, 'unclosed')
})
test('段身份在任意位置过滤，原生 piece:null 整步排除，recalled 不改变自己的身份', async () => {
    const pieces = [
        { step: 2, piece: 0, role: 'draft' },
        { step: 4, piece: null, role: 'sentinel' },
        { step: 5, piece: 0, role: 'answer', recalled: true },
        { step: 5, piece: 1, role: 'draft', recalled: true },
    ]
    const parser = parserOf({ kind: 'unavailable', cause: 'x' }, pieces)
    await parser.feed(beginOf(1))
    await parser.feed(replyEvent(2, ['草稿'], 2))
    await parser.feed(replyEvent(4, ['原生整步'], 4))
    await parser.feed(replyEvent(5, ['取回 answer', '取回 draft'], 5))
    assert.deepEqual((await parser.feed(endOf(6))).entries.map(x => x.text), ['取回 answer'])
})
test('mind-framework-hooks 不丢草稿；工具操作编号和 tie 照旧', async () => {
    const parser = parserOf({ kind: 'unavailable', cause: 'x' })
    await parser.feed(beginOf(1)); await parser.feed(replyEvent(2, ['draft']))
    await parser.feed({ type: 'user/message', seq: 3, time: 1003, data: { role: 'user', source: { kind: 'mind-framework-hooks' }, content: [] } })
    assert.equal(parser.heldSeq(), 2)
    const result = await parser.feed({ type: 'assistant/message', seq: 4, time: 1004, data: { turn: 1, step: 4, message: { content: [{ type: 'text', text: 'next' }, { type: 'tool-call', id: 'c1', name: 'read_file', arguments: { file_path: 'a.txt' } }] } } })
    assert.deepEqual(result.ops.map(x => [x.id, x.tie, x.tool]), [['dsh:S:4:c1', 4, 'read_file']])
    assert.equal(result.entries[0].kind, '过程')
})

/* ------------------------------------------------------------------ 收录水位、收藏、冻结分界 */

test('实时收录写库抛错就停住：冻结分界不动，重新整份补读写成以后追到末尾', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('realtime')
    agent.followup(say('先收进来的一轮'))
    await waitFor(async () => (await h.turnEnds('realtime')).length === 1, '这一轮结束')
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    await mountNow(h)
    await waitFor(async () => (await entriesOf(h, 'realtime')).length >= 2, '启动时整份读')
    const before = cursorOf(h, 'realtime').through
    // 测试替身不动实现：另开一条 SQLite 连接，用触发器让下一条事件的条目插不进去（写库抛错）。
    const failing = Number(agent.session.seq)
    const locked = openArchive(join(h.root, 'experience.sqlite'))
    locked.db.exec(`create trigger test_fail_write before insert on entries when new.id = 'dsh:realtime:${failing}' begin select raise(abort, '写库失败（测试替身）'); end;`)
    appendSaid(agent, '这条写不进去')
    await waitFor(() => reports.some(item => item.kind === 'experience/ingest-failed'), '报写库失败')
    assert.match(String(reports.find(item => item.kind === 'experience/ingest-failed').text), /写库失败（测试替身）/, '确实是写库抛的错')
    assert.equal(cursorOf(h, 'realtime').through, before, '写不成，水位停在出错那条之前')
    // 收藏/写入失败后不让实时增量越过缺口；下一事件触发整份补读。
    locked.db.exec('drop trigger test_fail_write')
    locked.close()
    appendSaid(agent, '这条写得进去')
    await waitFor(async () => (await entriesOf(h, 'realtime')).some(item => item.text === '这条写得进去'), '后一条触发整份补读')
    assert.equal(cursorOf(h, 'realtime').through, before, '新版分界不会被实时推进')
    assert.ok((await entriesOf(h, 'realtime')).some(item => item.text === '这条写不进去'), '失败的后缀在整份补读中补回')
})

test('分叉会话没有本地事件时水位是继承来的最后一个事件号；子代理会话不收、不记水位', async (t) => {
    const h = await makeHarness(t)
    const parent = await h.createSession('parent')
    parent.followup(say('父会话里说过的一句'))
    await waitFor(async () => (await h.turnEnds('parent')).length === 1, '父会话这一轮结束')
    const fork = h.ctx.sessions.fork(parent.session, undefined, SessionId('fork'))
    assert.equal(await h.ctx.sessions.flush(fork), true, '分叉已持久')
    const preset = parent.session.header.agentPreset
    const subagent = await h.ctx.agents.create({
        sessionId: SessionId('subagent'),
        meta: { cwd: h.workDirectory, agentPreset: preset, origin: 'subagent' },
        agentOptions: { ...ROUTE },
        setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, preset) },
    })
    assert.equal(await h.ctx.sessions.flush(subagent.agent.session), true, '子代理会话已持久')
    await mountExperience(t, h)
    await waitFor(async () => h.ctx.experience.stats().entries >= 2, '启动时整份读')
    // 分界按完整日志坐标保存，但 fork 没有本地事件可写入。
    assert.equal(cursorOf(h, 'fork').through, -1)
    assert.equal(cursorOf(h, 'fork').basis, 'empty')
    assert.deepEqual(await entriesOf(h, 'fork'), [], '继承来的事件不算本地产出')
    assert.equal(cursorOf(h, 'subagent'), undefined, '子代理会话不记水位')
    assert.deepEqual(await entriesOf(h, 'subagent'), [], '子代理会话不收')
})

test('收藏的编号整份补读时不被改写：库里那条保持改过的内容', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('kept-favorite')
    agent.followup(say('会变成收藏的一句'))
    await waitFor(async () => (await h.turnEnds('kept-favorite')).length === 1, '这一轮结束')
    let fiber = await mountNow(h)
    await waitFor(async () => (await entriesOf(h, 'kept-favorite')).length >= 2, '启动时整份读')
    const reply = (await h.events('kept-favorite')).find(event => event.type === 'assistant/message')
    const ref = `dsh:kept-favorite:${reply.seq}`
    // 收藏文件照 favorites.js 的格式：一行一条 `{ id, at, ref?, excerpt?, quote?, why? }`，收藏的是回复的编号。
    await mkdir(h.coreConfig.contentDirectory, { recursive: true })
    await writeFile(join(h.coreConfig.contentDirectory, 'favorites.jsonl'), `${JSON.stringify({ id: 'fav-01JZ8Q4K2M3N4P5R6S7T8V9W0X', at: Date.now(), ref, excerpt: '会变成收藏的一句' })}\n`)
    await fiber.dispose()
    // 模拟“之后的规则改写了这条”：库里这一条换成别的内容；整份补读重收时它不该被写回去。
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.write({ source: 'dsh', sessionId: 'kept-favorite', origin: 'dsh-events' }, [{ id: ref, at: reply.time, tie: reply.seq, role: 'assistant', kind: '回复', text: '之后规则改写过的内容' }])
    archive.close()
    appendSaid(agent, '补读这一批里新的一句')
    fiber = await mountNow(h)
    t.after(() => fiber.dispose())
    await waitFor(async () => (await entriesOf(h, 'kept-favorite')).some(item => item.text === '补读这一批里新的一句'), '整份补读')
    const kept = (await entriesOf(h, 'kept-favorite')).find(item => item.ref === ref)
    assert.equal(kept.text, '之后规则改写过的内容', '收藏的编号保留库里改过的内容')
})

test('收藏文件读不出：这一批不写、冻结分界不动，报 experience/favorites-unreadable', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('bad-favorites')
    agent.followup(say('收藏文件坏掉之前的一句'))
    await waitFor(async () => (await h.turnEnds('bad-favorites')).length === 1, '这一轮结束')
    let fiber = await mountNow(h)
    await waitFor(async () => (await entriesOf(h, 'bad-favorites')).length >= 2, '启动时整份读')
    const before = cursorOf(h, 'bad-favorites')
    await fiber.dispose()
    appendSaid(agent, '坏掉以后补读该写进来的一句')
    await mkdir(h.coreConfig.contentDirectory, { recursive: true })
    await writeFile(join(h.coreConfig.contentDirectory, 'favorites.jsonl'), '这一行不是 JSON\n')
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    fiber = await mountNow(h)
    t.after(() => fiber.dispose())
    await waitFor(() => reports.some(item => item.kind === 'experience/favorites-unreadable'), '报收藏文件读不出')
    assert.equal(reports.filter(item => item.kind === 'experience/favorites-unreadable').length, 1, '每个进程只报一次')
    assert.equal(cursorOf(h, 'bad-favorites').through, before.through, '冻结分界不动')
    assert.ok(!(await entriesOf(h, 'bad-favorites')).some(item => item.text === '坏掉以后补读该写进来的一句'), '这一批不写')
})

test('无水位坐标不符、摘要不符、格式变化分别持久暂停', async (t) => {
    const h = await makeHarness(t)
    const cases = []
    for (const [sessionId, reason] of [['coord-pause', 'coordinate-mismatch'], ['digest-pause', 'digest-mismatch'], ['format-pause', 'generation-changed']]) {
        const agent = await h.createSession(sessionId)
        agent.followup(say(`暂停测试 ${sessionId}`))
        await waitFor(async () => (await h.turnEnds(sessionId)).length === 1, `${sessionId} 轮结束`)
        cases.push({ sessionId, reason, agent, events: await h.events(sessionId) })
    }
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    for (const item of cases) {
        const event = item.events.find(row => row.type === 'user/message')
        if (item.reason === 'coordinate-mismatch') {
            archive.write({ source: 'dsh', sessionId: item.sessionId, origin: 'dsh-events' }, [{ id: `dsh:${item.sessionId}:${event.seq}`, at: event.time + 1, tie: event.seq, role: 'user', kind: '用户', text: '坐标对不上' }])
        } else if (item.reason === 'digest-mismatch') {
            archive.setCursor(`dsh-collected:${item.sessionId}`, { through: event.seq, format: item.agent.session.header.version, digest: 'wrong-digest', at: Date.now() })
        } else {
            archive.setCursor(`dsh-collected:${item.sessionId}`, { through: event.seq, format: item.agent.session.header.version - 1, digest: eventDigest(event), at: Date.now() })
        }
    }
    archive.close()
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    await mountExperience(t, h)
    await waitFor(() => cases.every(item => cursorOf(h, item.sessionId)?.basis === 'paused'), '三种暂停都落盘')
    for (const item of cases) {
        assert.equal(cursorOf(h, item.sessionId).reason, item.reason)
        assert.ok(reports.some(report => report.kind === 'experience/boundary-paused' && report.sessionId === item.sessionId), `${item.sessionId} 有暂停报告`)
    }
    const rows = await entriesOf(h, 'coord-pause')
    assert.deepEqual(rows.map(row => row.text), ['坐标对不上'], '暂停会话已有条目原样不动')
})

test('N2 批量重定：两个同格式暂停各定到自己的末尾并恢复补读，跨代会话拒绝且整库行不变', async (t) => {
    const h = await makeHarness(t)
    const cases = []
    for (const [index, reason] of ['coordinate-mismatch', 'digest-mismatch', 'generation-changed'].entries()) {
        const sessionId = `development_fake-batch-${index}`
        const agent = await h.createSession(sessionId)
        for (let n = 0; n <= index; n += 1) appendSaid(agent, `暂停前 ${index}/${n}`)
        cases.push({ sessionId, agent, reason, logEnd: agent.session.snapshotEvents().at(-1).seq })
    }
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    for (const { sessionId, agent, reason, logEnd } of cases) {
        archive.setCursor(`dsh-frozen:${sessionId}`, { through: -1, format: agent.session.header.version - (reason === 'generation-changed' ? 1 : 0), basis: 'paused', reason, logEnd, refilled: 0, replaced: 0, keptFavorites: 0 })
        archive.write({ source: 'dsh', sessionId, origin: 'dsh-events' }, [{ id: `dsh:${sessionId}:0`, at: 1, tie: 0, role: 'user', kind: '用户', text: 'development_fake：冻结的历史行' }], [{ id: `dsh:${sessionId}:0:old-op`, at: 1, tie: 0, tool: 'read_file', detail: 'path=old.txt' }])
    }
    archive.close()
    const reports = []
    h.ctx.core.onReport(row => reports.push(row))
    await mountExperience(t, h)
    await waitFor(() => reports.filter(row => row.kind === 'experience/boundary-paused').length === 3, '三个暂停入口都处理完')
    const before = cases.map(({ sessionId }) => ({ rows: archiveRows(h, sessionId), cursor: cursorOf(h, sessionId) }))
    const result = await h.ctx.experience.setBoundary()
    assert.equal(result.results.length, 3, '调用真实无参数批量分支，不漏暂停会话')
    for (const [index, { sessionId, agent, reason, logEnd }] of cases.entries()) {
        const one = result.results.find(row => row.sessionId === sessionId)
        if (reason === 'generation-changed') {
            assert.equal(one.ok, false)
            assert.equal(one.reason, reason)
            assert.equal(one.recordedFormat, agent.session.header.version - 1)
            assert.equal(one.currentFormat, agent.session.header.version)
            assert.deepEqual(cursorOf(h, sessionId), before[index].cursor)
        } else {
            assert.equal(one.ok, true, '同链的整份补读确实写成，不只是改游标')
            assert.equal(one.result.written, true)
            assert.equal(one.through, logEnd)
            assert.deepEqual(boundaryFields({ sessionId, ...cursorOf(h, sessionId) }), { sessionId, through: logEnd, basis: 'manual', logEnd })
        }
        assert.deepEqual(archiveRows(h, sessionId), before[index].rows, '定到末尾不补历史；跨代更不能改条目或操作')
        appendSaid(agent, `恢复后 ${index}`)
    }
    for (const { sessionId, reason } of cases) {
        if (reason !== 'generation-changed') await waitFor(async () => (await entriesOf(h, sessionId)).some(row => row.text.startsWith('恢复后')), `${sessionId} 恢复收录`)
    }
    // 在线操作在每条会话链中排队；再调一次被拒的单会话操作，等跨代实时事件处理完。
    assert.equal((await h.ctx.experience.setBoundary(cases[2].sessionId)).results[0].ok, false)
    assert.deepEqual(archiveRows(h, cases[2].sessionId), before[2].rows)
    assert.deepEqual(cursorOf(h, cases[2].sessionId), before[2].cursor)
})

test('暂停状态跨重启保持关闭，只有在线手动重定后恢复收录', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('paused-resume')
    agent.followup(say('暂停后由手动重定补回'))
    await waitFor(async () => (await h.turnEnds('paused-resume')).length === 1, '轮结束')
    const archive = openArchive(join(h.root, 'experience.sqlite'))
    archive.setCursor('dsh-frozen:paused-resume', { through: -1, format: agent.session.header.version, basis: 'paused', reason: 'coordinate-mismatch', logEnd: -1, refilled: 0, replaced: 0, keptFavorites: 0 })
    archive.close()
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    let fiber = await mountNow(h)
    await waitFor(() => reports.some(item => item.kind === 'experience/boundary-paused'), '第一次启动报告暂停')
    assert.deepEqual(await entriesOf(h, 'paused-resume'), [], '暂停时不收任何内容')
    await fiber.dispose()
    fiber = await mountNow(h)
    t.after(() => fiber.dispose())
    await waitFor(() => reports.filter(item => item.kind === 'experience/boundary-paused').length >= 2, '重启再次报告暂停')
    assert.deepEqual(await entriesOf(h, 'paused-resume'), [], '条件变化不会自动放行')
    const resumed = await h.ctx.experience.setBoundary('paused-resume', -1)
    assert.equal(resumed.results[0].ok, true)
    assert.equal(cursorOf(h, 'paused-resume').basis, 'manual')
    assert.ok((await entriesOf(h, 'paused-resume')).some(item => item.text === '暂停后由手动重定补回'))
})

for (const [label, incomingSeq] of [['低 seq 150 不能先 skip', 150], ['断号 1200 不能先 reread', 1200]]) {
    test(`已有活解析状态后格式变化：${label}，旧库到 1000 的条目和操作原样不动`, async (t) => {
        const h = await makeHarness(t)
        const agent = await h.createSession('migrated-live')
        while (agent.session.seq < 997) agent.session.append('session/title', { title: '格式迁移前的控制事件' })
        agent.session.append('turn/start', { turn: 1 })
        agent.session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '迁移前工具边界前的过程' }, { type: 'tool-call', id: 'old-op', name: 'read_file', arguments: { file_path: 'before.txt' } }] } }, { surfaceOp: 'append' })
        agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        appendSaid(agent, '旧库最后一条在 1000')
        assert.equal(agent.session.snapshotEvents().at(-1).seq, 1000)
        const reports = []
        h.ctx.core.onReport(item => reports.push(item))
        const listeners = []
        const stopObserving = h.ctx.on('internal/listener', (name, listener) => {
            if (name === 'session/event') listeners.push(listener)
        })
        await mountExperience(t, h)
        stopObserving()
        assert.equal(listeners.length, 1, '只捕获经历库真实注册的实时入口，不伪造其解析状态')
        await waitFor(() => cursorOf(h, 'migrated-live')?.pending === false, '先完成整份读取，建立 lastSeq=1000 的活解析状态')
        const rows = () => {
            const archive = openArchive(join(h.root, 'experience.sqlite'))
            try {
                return {
                    entries: archive.db.prepare("select * from entries where session_id = 'migrated-live' order by at, tie, id").all(),
                    ops: archive.db.prepare("select * from ops where session_id = 'migrated-live' order by at, tie, id").all(),
                }
            } finally { archive.close() }
        }
        const before = rows()
        assert.equal(before.entries.at(-1).tie, 1000)
        assert.equal(before.ops.length, 1, '比较对象确实包含旧操作')
        const oldFormat = agent.session.header.version
        const incoming = { type: 'assistant/message', seq: incomingSeq, time: Date.now(), data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '迁移后不得收录的过程' }, { type: 'tool-call', id: 'new-op', name: 'read_file', arguments: { file_path: 'after.txt' } }] } } }
        // 上游迁移后的事件信封：头与事件配对，前 201 条已重编号；断号分支再模拟后来跳到 1200 的事件。
        const migratedEvents = agent.session.snapshotEvents().slice(0, 201)
        if (incomingSeq <= 200) migratedEvents[incomingSeq] = incoming
        else migratedEvents.push(incoming)
        let snapshots = 0
        const migrated = { id: agent.session.id, header: { ...agent.session.header, version: oldFormat + 1 }, snapshotEvents: () => { snapshots += 1; return migratedEvents } }
        // 仅向经历库真实入口交迁移后的信封；不把故意改号的 fixture 广播给上游 JSONL 持久化。
        listeners[0](migrated, incoming)
        await waitFor(() => cursorOf(h, 'migrated-live')?.basis === 'paused', '低号或断号事件也必须先触发格式暂停')
        const paused = cursorOf(h, 'migrated-live')
        assert.equal(paused.reason, 'generation-changed')
        assert.equal(paused.through, -1, '原冻结分界不移动')
        assert.equal(paused.logEnd, 1000, '不拿迁移后的事件号改旧坐标')
        assert.deepEqual(rows(), before, '所有条目和操作的整行不删、不改、不增')
        assert.equal(snapshots, 0, '经历库暂停闸早于 nextStep/reread，不读取改号后的日志')
        const notices = reports.filter(item => item.kind === 'experience/boundary-paused')
        assert.equal(notices.length, 1)
        assert.equal(paused.recordedFormat, oldFormat)
        assert.equal(notices[0].text, `经历库暂停收录会话 migrated-live（generation-changed；记下格式 ${oldFormat}，当前格式 ${oldFormat + 1}）`)
    })
}
