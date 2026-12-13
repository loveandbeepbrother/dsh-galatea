/**
 * 记忆模块：谁能写、能查什么；语义加关键词检索；向量随记忆删、载入时清掉对不上的；记忆目录和它的变更说明；
 * 用户原地改文件、文件名不合规。核心、会话、内容库（真的 Git）、项目登记都是真的，向量提供方是固定向量的假的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as CredentialsLocalModule from '@deepseek-ai/dsh-credentials-local'
import * as MemoryModule from '../memory/index.js'
import { NotesError } from '../memory/notes.js'
import { describeIndexChange, indexText } from '../memory/store.js'
import { makeHarness } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })

/** 固定向量：含"猫"的文本朝一个方向，其余朝另一个方向。 */
function fakeEmbedder(calls) {
    return {
        name: 'test-embedder',
        apply(ctx) {
            ctx.provide('embedder', {
                id: 'fake', model: 'fake-model', dimensions: 2,
                async embed(texts) {
                    calls.push(texts.length)
                    return texts.map(text => Float32Array.from(/猫|喵/.test(text) ? [1, 0] : [0, 1]))
                },
            })
        },
    }
}

async function setup(t, { embedder = true, memoryConfig = {}, coreConfig } = {}) {
    const h = await makeHarness(t, { controller: true, coreConfig })
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const embedCalls = []
    if (embedder) {
        const fiber = await h.ctx.plugin(fakeEmbedder(embedCalls))
        t.after(() => fiber.dispose())
    }
    const content = h.coreConfig.contentDirectory
    const novel = join(h.workDirectory, 'novel')
    const garden = join(h.workDirectory, 'garden')
    for (const path of [content, novel, garden]) await mkdir(path, { recursive: true })
    const book = await h.ctx.workspaceRegistry.create(novel, '小说')
    const yard = await h.ctx.workspaceRegistry.create(garden, '园子')
    await h.createSession('main', { cwd: content })
    await h.createSession('idle', { cwd: content })
    await h.createSession('writer', { cwd: novel })
    await h.createSession('gardener', { cwd: garden })
    await h.ctx.core.sessions.setHub('main', { by: BY })
    await h.ctx.core.sessions.assign('idle', 'background', { by: BY })
    await h.ctx.core.sessions.assign('writer', 'worker', { by: BY })
    await h.ctx.core.sessions.assign('gardener', 'worker', { by: BY })
    await new Promise(resolve => setTimeout(resolve, 50))
    const memoryFiber = await h.ctx.plugin(MemoryModule, memoryConfig)
    t.after(() => memoryFiber.dispose())
    const endpoints = {}
    const call = async (id, name, args) => {
        endpoints[id] ??= await h.ctx.core.toolEndpoint.open(id)
        const response = await fetch(endpoints[id].url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoints[id].token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name === null ? 'tools/list' : 'tools/call', params: name === null ? {} : { name, arguments: args } }),
        })
        const body = JSON.parse(await response.text())
        if (name === null) return body.result.tools.map(tool => tool.name)
        const text = body.result.content[0].text
        return body.result.isError ? { error: text } : JSON.parse(text)
    }
    return { h, reports, content, book, yard, call, embedCalls, memoryFiber }
}

test('谁能写、能查什么：中枢写全局，工作会话默认写本项目、写不了全局；工作会话只查得到全局和本项目，中枢、后台思考查全部', async (t) => {
    const { h, content, book, call } = await setup(t)
    const shared = await call('main', 'assistant_memory_write', { title: '猫的样本', summary: '样本里有一只猫', body: '猫叫甲。' })
    assert.match(shared.id, /^mem-/)
    const file = await readFile(join(content, 'memories', `${shared.id}.md`), 'utf8')
    assert.match(file, /^scope: global$/m)
    assert.match(file, /^sources:\n {2}- 会话 main（hub）$/m, '不传来源时写调用方')

    const chapter = await call('writer', 'assistant_memory_write', { title: '线索甲', summary: '钥匙在甲处', body: '钥匙放在甲处。' })
    assert.match(await readFile(join(content, 'memories', `${chapter.id}.md`), 'utf8'), new RegExp(`^scope: workspace:${book.id}$\\n^project: 小说$`, 'm'))
    assert.match((await call('writer', 'assistant_memory_write', { title: 'x', summary: 'x', body: 'x', scope: 'global' })).error, /不能写范围 global/)
    await call('gardener', 'assistant_memory_write', { title: '番茄', summary: '番茄要搭架子', body: '番茄长到半米要搭架子。' })

    const titles = async id => (await call(id, 'assistant_memory_search', { query: '番茄 钥匙 猫甲' })).hits.map(hit => hit.title).sort()
    assert.deepEqual(await titles('writer'), ['猫的样本', '线索甲'], '工作会话看不到别的项目')
    assert.deepEqual(await titles('main'), ['猫的样本', '番茄', '线索甲'])
    assert.deepEqual(await titles('idle'), ['猫的样本', '番茄', '线索甲'])
    assert.match((await call('writer', 'assistant_memory_read', { id: (await call('main', 'assistant_memory_search', { query: '番茄' })).hits[0].id })).error, /没有记忆/)

    assert.match((await call('idle', 'assistant_memory_write', { title: 'x', summary: 'x', body: 'x', scope: 'project' })).error, /不在项目里/)
    const index = (await h.ctx.core.segments.open('cc', 'writer')).find(entry => entry.name === MemoryModule.INDEX_SEGMENT).text
    assert.match(index, /共 2 条/)
    assert.match(index, /［小说］线索甲：钥匙在甲处/)
})

test('值班能读取全局和项目记忆以及其他便签本，只能写值班便签本', async (t) => {
    const { h, content, book, call } = await setup(t, { embedder: false, coreConfig: { duty: { enabled: true } } })
    await h.createSession('duty-operator', { cwd: content })
    await h.ctx.core.sessions.setDuty('duty-operator', { by: BY })
    const duty = (name, args) => call('duty-operator', name, args)
    const global = await call('main', 'assistant_memory_write', { title: '全局样本', summary: '摘要', body: '正文' })
    const project = await call('writer', 'assistant_memory_write', { title: '项目样本', summary: '摘要', body: '正文' })
    assert.equal((await duty('assistant_memory_read', { id: global.id })).scope, 'global')
    assert.equal((await duty('assistant_memory_read', { id: project.id })).scope, `workspace:${book.id}`)
    const tools = await duty(null)
    assert.ok(!tools.includes('assistant_memory_write'))
    assert.ok(!tools.includes('assistant_memory_forget'))

    const note = await call('main', 'assistant_note_write', { action: 'add', body: '中枢便签样本' })
    const matches = await duty('assistant_notes_search', { query: '样本', book: 'hub' })
    const read = await duty('assistant_notes_read', { noteId: note.noteId, fileHash: matches.fileHash, book: 'hub' })
    assert.equal(read.book, 'hub')
    const ownNote = await duty('assistant_note_write', { action: 'add', body: '值班便签样本' })
    assert.equal(ownNote.book, 'duty')
    assert.match(await readFile(join(content, 'notes', 'duty.md'), 'utf8'), /值班便签样本/)
    assert.match((await duty('assistant_note_write', { action: 'add', book: 'hub', body: '写错本子' })).error, /只有中枢能写别的本子/)
})

test('自己的时间只读写和列出全局记忆，项目目录里的便签也不加载', async (t) => {
    const { h, book, call } = await setup(t, { embedder: false })
    const projectMemory = await call('writer', 'assistant_memory_write', { title: '样本项目', summary: '样本进度', body: '样本钥匙在甲处。' })
    const note = await call('writer', 'assistant_note_write', { action: 'add', body: '样本项目待办。' })
    assert.match(note.noteId, /^note-/)
    const previous = await h.ctx.core.segments.open('worker-opening', 'writer')
    assert.match(previous.find(entry => entry.name === 'project-notes').text, /样本项目待办/)
    await h.ctx.core.sessions.assign('writer', 'own-time', { by: BY })
    assert.equal(h.ctx.core.sessions.projectOf('writer')?.id, String(book.id))
    const own = { kind: 'session', sessionId: 'writer', role: 'own-time' }

    const input = { title: '样本全局', summary: '样本事实', body: '样本猫叫甲。' }
    const shared = await call('writer', 'assistant_memory_write', input)
    assert.equal((await call('writer', 'assistant_memory_read', { id: shared.id })).scope, 'global')
    assert.match((await call('writer', 'assistant_memory_read', { id: projectMemory.id })).error, /没有记忆/)
    assert.match((await call('writer', 'assistant_memory_write', { ...input, scope: `workspace:${book.id}` })).error, /不能写范围/)
    assert.deepEqual((await call('writer', 'assistant_memory_search', { query: '样本' })).hits.map(hit => hit.id), [shared.id])
    assert.deepEqual(await h.ctx.memory.scopesFor(own), ['memory:global'])

    const opening = await h.ctx.core.segments.open('own-time-opening', 'writer')
    const index = opening.find(entry => entry.name === MemoryModule.INDEX_SEGMENT).text
    assert.match(index, /样本全局/)
    assert.doesNotMatch(index, /样本项目/)
    assert.ok(!opening.some(entry => entry.name === 'project-notes'))
    const tools = await call('writer', null)
    for (const name of ['assistant_notes_search', 'assistant_notes_read', 'assistant_note_write']) assert.ok(!tools.includes(name), name)
    assert.deepEqual(h.ctx.notes.scopesFor(own), [])
    await assert.rejects(h.ctx.notes.search('样本', {}, own), /自己的时间会话不使用便签/)
    await assert.rejects(h.ctx.notes.add('样本新便签。', own), /自己的时间会话不使用便签/)
})

test('检索：语义加关键词；没有关键词命中也能按意思查到；没有向量提供方只按关键词并写明', async (t) => {
    const { call, embedCalls } = await setup(t)
    await call('main', 'assistant_memory_write', { title: '样本动物', summary: '样本里有只猫', body: '猫甲。' })
    await call('main', 'assistant_memory_write', { title: '天气', summary: '下雨', body: '今天下雨。' })
    const found = await call('main', 'assistant_memory_search', { query: '喵星人' })
    assert.deepEqual(found.hits.map(hit => hit.title), ['样本动物'], '没有字面命中，按意思找到')
    assert.equal(found.hits[0].keywordMatch, 0)
    assert.ok(found.hits[0].similarity > 0.9)
    assert.ok(embedCalls.length >= 1)

    const bare = await setup(t, { embedder: false })
    const written = await bare.call('main', 'assistant_memory_write', { title: '样本动物', summary: '样本里有只猫', body: '猫甲。' })
    assert.match(written.note, /没有向量提供方/)
    const plain = await bare.call('main', 'assistant_memory_search', { query: '有只猫' })
    assert.deepEqual(plain.hits.map(hit => hit.title), ['样本动物'])
    assert.match(plain.note, /只按关键词/)
    assert.deepEqual((await bare.call('main', 'assistant_memory_search', { query: '喵星人' })).hits, [])
})

test('删记忆连向量一起删；用户原地改文件，目录和检索都看得到；文件名不合规的报一次', async (t) => {
    const { h, reports, content, call, memoryFiber } = await setup(t)
    const written = await call('main', 'assistant_memory_write', { title: '猫', summary: '样本猫', body: '猫甲。' })
    const kept = await call('main', 'assistant_memory_write', { title: '狗', summary: '邻居的狗', body: '旺财。' })
    const read = await call('main', 'assistant_memory_read', { id: written.id })
    assert.equal(read.hash, written.hash)
    const CLOCK = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}[+-]\d{2}:\d{2}$/
    assert.match(read.created, CLOCK, '时间按核心的时区写、带偏移')
    assert.match(read.updated, CLOCK)
    assert.equal(read.updatedAgo, '刚才')
    const hit = (await call('main', 'assistant_memory_search', { query: '样本猫' })).hits.find(item => item.id === written.id)
    assert.equal(hit.updated, read.updated)
    assert.equal(hit.updatedAgo, '刚才')
    const path = join(content, 'memories', `${written.id}.md`)
    await writeFile(path, (await readFile(path, 'utf8')).replace('summary: 样本猫', 'summary: 用户手改过的摘要'))
    const index = (await h.ctx.core.segments.open('cc', 'main')).find(entry => entry.name === MemoryModule.INDEX_SEGMENT).text
    assert.match(index, /猫：用户手改过的摘要/, '原地改文件也看得到')
    assert.match((await call('main', 'assistant_memory_forget', { id: written.id, baseHash: written.hash })).error, /已经变了/, '用户改过以后旧哈希删不了')
    const fresh = await call('main', 'assistant_memory_read', { id: written.id })
    assert.equal((await call('main', 'assistant_memory_forget', { id: written.id, baseHash: fresh.hash, reason: '不准了' })).removed, true)
    await writeFile(join(content, 'memories', 'random.md'), '随手放的')
    await call('main', 'assistant_memory_search', { query: '随手' })
    await call('main', 'assistant_memory_search', { query: '随手' })
    assert.equal(reports.filter(entry => entry.kind === 'memory/bad-file').length, 1)
    // 存储域由记忆模块占着：卸下它再打开核对。
    await memoryFiber.dispose()
    const domain = await h.ctx.storageDomain.open(MemoryModule.vectorsDomainSpec)
    try {
        assert.equal(domain.table('vectors').get(written.id), undefined, '向量跟着删了')
        assert.notEqual(domain.table('vectors').get(kept.id), undefined, '别的向量还在')
    } finally {
        await domain.close?.()
    }
})

test('记忆目录的变更说明按编号比：新增或修改、删掉了、被挤出目录分开说', () => {
    const memory = (id, title, updated) => ({ id: `mem-${id}`, title, summary: '摘要', scope: 'global', updated })
    const A = '0AAAAAAAAAAAAAAAAAAAAAAAAA'
    const B = '0BBBBBBBBBBBBBBBBBBBBBBBBB'
    const C = '0CCCCCCCCCCCCCCCCCCCCCCCCC'
    const before = indexText([memory(A, '甲', '1'), memory(B, '乙', '2')], 1000)
    const after = indexText([memory(B, '乙改', '3'), memory(C, '丙', '4')], 1000)
    const note = describeIndexChange(before, after, id => id === `mem-${A}` ? false : true)
    assert.match(note, /新增或修改：\n- mem-0C+ 丙：摘要\n- mem-0B+ 乙改：摘要/)
    assert.match(note, new RegExp(`已删掉：mem-${A}`))
    const squeezed = describeIndexChange(before, after, () => true)
    assert.match(squeezed, new RegExp(`目录满了没再列出（记忆还在，可以检索）：mem-${A}`))
})

test('便签分本：项目会话写自己项目那本，别的项目看不到；中枢和后台思考共用一本，读得到项目那本；写只写自己那本', async (t) => {
    const { content, book, call } = await setup(t)
    const projectBook = `project-${book.id}`
    const written = await call('writer', 'assistant_note_write', { action: 'add', body: '小说的进度' })
    assert.equal(written.book, projectBook)
    assert.match(await readFile(join(content, 'notes', `${projectBook}.md`), 'utf8'), /小说的进度/)

    const own = await call('writer', 'assistant_notes_search', { query: '小说的进度' })
    assert.equal(own.items.length, 1)
    assert.equal(own.books, undefined, '项目会话不列别的本子')
    assert.equal((await call('gardener', 'assistant_notes_search', { query: '小说的进度' })).items.length, 0, '别的项目搜不到')
    assert.match((await call('gardener', 'assistant_notes_search', { query: '小说的进度', book: projectBook })).error, /只能看自己的便签/)
    assert.match((await call('writer', 'assistant_notes_search', { query: '指向', book: 'hub' })).error, /只能看自己的便签/)

    await call('main', 'assistant_note_write', { action: 'add', body: '指向：小说的进度在项目那本' })
    assert.equal((await call('idle', 'assistant_notes_search', { query: '指向' })).items.length, 1, '后台思考和中枢同一本')
    assert.equal((await call('main', 'assistant_notes_search', { query: '小说的进度' })).items[0].snippet.includes('指向'), true, '中枢默认只搜自己那本')
    const other = await call('main', 'assistant_notes_search', { query: '小说的进度', book: projectBook })
    assert.deepEqual(other.books, ['hub', projectBook].sort())
    const read = await call('main', 'assistant_notes_read', { noteId: other.items[0].noteId, fileHash: other.fileHash, book: projectBook })
    assert.match(read.text, /^小说的进度/)
    assert.match((await call('main', 'assistant_notes_search', { query: 'x', book: '../personality' })).error, /没有便签本/, '不能跳出目录')
    assert.match((await call('main', 'assistant_note_write', { action: 'update', noteId: other.items[0].noteId, body: '改', fileHash: other.fileHash })).error, /已经变了|没有/, '写只写自己那本')
    assert.match(await readFile(join(content, 'notes', `${projectBook}.md`), 'utf8'), /小说的进度/)
})

/** 经真实登记路由建立可写的外部调用方；连接只承载本测试的设置路由，不连接现役。 */
async function registerExternalFixture(t, h) {
    const credentials = await h.ctx.plugin(CredentialsLocalModule.default ?? CredentialsLocalModule, { path: join(h.root, 'credentials.json'), dshHome: h.root, watch: false })
    t.after(() => credentials.dispose())
    const routes = new Map()
    const connection = await h.ctx.plugin({
        name: 'development_fake-notes-sample-connection',
        apply(child) {
            child.provide('connection', { fetch: { register: route => { routes.set(`${route.methods[0]} ${route.path}`, route); return () => routes.delete(`${route.methods[0]} ${route.path}`) } } })
        },
    })
    t.after(() => connection.dispose())
    const route = routes.get('POST /api/mind-framework/external/register')
    assert.ok(route, '外部调用方的登记路由已装配')
    const response = await route.fetch(new Request(`http://localhost${route.path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'sample-notes-client', readOnly: false }),
    }))
    assert.equal(response.status, 200)
    return (await response.json()).sessionId
}

const projectNotesOf = async (h, sessionId, conversation = `notes-sample-${sessionId}`) =>
    (await h.ctx.core.segments.open(conversation, sessionId)).find(entry => entry.name === 'project-notes')?.text ?? ''

/** MCP 只序列化错误文字；在同一个工具实现上另核 NotesError 的结构化 code。 */
async function rejectsNoteWrite(h, sessionId, args, code) {
    await assert.rejects(h.ctx.tools.get('assistant_note_write').execute(args, { agent: h.ctx.agents.get(sessionId) }), error => {
        assert.ok(error instanceof NotesError)
        assert.equal(error.code, code)
        return true
    })
}

test('中枢指定已登记项目的本子，增改删和局部编辑保留并发保护，项目会话读得到', async (t) => {
    const { h, content, book, call } = await setup(t)
    const target = `project-${book.id}`
    const added = await call('main', 'assistant_note_write', { action: 'add', book: target, body: '样本项目待办甲' })
    assert.equal(added.book, target, '中枢的 book 应指向项目本子，而不是 hub')
    const found = await call('writer', 'assistant_notes_search', { query: '待办甲' })
    assert.equal(found.items[0].noteId, added.noteId)
    const updated = await call('main', 'assistant_note_write', { action: 'update', book: target, noteId: added.noteId, body: '样本项目进度乙', fileHash: found.fileHash })
    assert.equal(updated.book, target)
    for (const action of ['update', 'remove']) {
        const args = { action, book: target, noteId: added.noteId, body: '不应写入', fileHash: found.fileHash }
        const rejected = await call('main', 'assistant_note_write', args)
        assert.match(rejected.error, /已经变了/)
        await rejectsNoteWrite(h, 'main', args, 'REFERENCE_ERROR')
    }
    const another = await call('writer', 'assistant_note_write', { action: 'add', body: '另一条也有进度乙' })
    const edited = await call('main', 'assistant_note_write', { action: 'edit', book: target, noteId: added.noteId, fileHash: updated.fileHash, edits: [{ old: '进度乙', new: '进度丙' }] })
    assert.equal(edited.book, target, 'edit 不核过时的整本版本，只核这一条')
    const own = await call('writer', 'assistant_notes_read', { noteId: added.noteId, fileHash: edited.fileHash })
    assert.equal(own.text, '样本项目进度丙')
    const mismatched = { action: 'edit', book: target, noteId: added.noteId, edits: [{ old: '进度乙', new: '不应写入' }] }
    assert.match((await call('main', 'assistant_note_write', mismatched)).error, /old 在当前文本里找不到/)
    await rejectsNoteWrite(h, 'main', mismatched, 'REFERENCE_ERROR')
    const removed = await call('main', 'assistant_note_write', { action: 'remove', book: target, noteId: added.noteId, fileHash: edited.fileHash })
    assert.equal(removed.book, target)
    const remaining = await call('writer', 'assistant_notes_search', { query: '进度乙 进度丙' })
    assert.deepEqual(remaining.items.map(item => item.noteId), [another.noteId], '删的只是一条，别的条不变')
    assert.doesNotMatch(await readFile(join(content, 'notes', `${target}.md`), 'utf8'), /进度丙/)
})

test('中枢能写已存在的普通本子，不能创建未登记项目或不存在的普通本子，名字不能越目录', async (t) => {
    const { h, content, call } = await setup(t)
    await h.createSession('sample-loose')
    const existing = await call('sample-loose', 'assistant_note_write', { action: 'add', body: '普通本子的样本' })
    for (const [target, reason] of [['project-unregistered-sample', /未登记|没有登记|没有项目|未注册/], ['missing-sample-book', /不存在|没有便签本/], ['../outside', /没有便签本|本名/], ['.hidden', /没有便签本|本名/], ['nested/book', /没有便签本|本名/], ['nested\\book', /没有便签本|本名/], ['project-%ZZ', /没有便签本|未登记|编号/]]) {
        await t.test(`拒绝目标 ${target}`, async () => {
            const args = { action: 'add', book: target, body: '不应写入' }
            const rejected = await call('main', 'assistant_note_write', args)
            assert.match(rejected.error, reason)
            await rejectsNoteWrite(h, 'main', args, 'INVALID_ARGUMENT')
        })
    }
    assert.equal((await readFile(join(content, 'notes', 'hub.md'), 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error))), '')
    const written = await call('main', 'assistant_note_write', { action: 'add', book: existing.book, body: '中枢写已有本子' })
    assert.equal(written.book, existing.book, '已存在的非项目本子也可写')
})

test('后台思考、交接整理、项目、team 和外部调用方不能指定别的本子，不带 book 仍写原来的本子', async (t) => {
    const { h, content, book, call } = await setup(t)
    await h.createSession('sample-tidy', { cwd: book.path })
    await h.ctx.core.sessions.assign('sample-tidy', 'tidy', { by: BY })
    await h.createSession('sample-team', { cwd: book.path })
    await h.ctx.core.sessions.assign('sample-team', 'team', { team: 'sample', member: 'author', by: BY })
    const external = await registerExternalFixture(t, h)
    for (const [id, expected] of [['idle', 'hub'], ['sample-tidy', 'hub'], ['writer', `project-${book.id}`], ['sample-team', 'team-sample-author'], [external, 'hub']]) {
        await t.test(`${id} 的写入边界`, async () => {
            const args = { action: 'add', book: 'other-sample-book', body: '不应写入' }
            const rejected = await call(id, 'assistant_note_write', args)
            assert.match(rejected.error, /只有中枢能写别的本子/)
            await rejectsNoteWrite(h, id, args, 'INVALID_ARGUMENT')
            const own = await call(id, 'assistant_note_write', { action: 'add', body: `自用样本 ${id}` })
            assert.equal(own.book, expected, '省略 book 时保留原来的分本行为')
            const same = await call(id, 'assistant_note_write', { action: 'add', book: expected, body: `同本名样本 ${id}` })
            assert.equal(same.book, expected, '显式指定自己那本，按同本名例外保留原行为')
        })
    }
    assert.equal((await h.ctx.core.content.list('notes')).some(entry => entry.path.endsWith('/other-sample-book.md')), false)
    assert.ok((await readFile(join(content, 'notes', 'hub.md'), 'utf8')).includes('自用样本'))
})

test('开头段给项目会话全文和说明，别处更新只给通知，自己写的不重复通知', async (t) => {
    const { h, content, book, call } = await setup(t)
    const written = await call('writer', 'assistant_note_write', { action: 'add', body: '样本待办甲\n进度乙\n等用户定的事丙' })
    await call('writer', 'assistant_memory_write', { title: '样本目录', summary: '用于核对开头段顺序', body: '开发样本。' })
    const text = await projectNotesOf(h, 'writer')
    assert.match(text, /本项目的便签本/, '项目会话的开头应带本项目的本子')
    assert.ok(text.includes(`project-${book.id}`))
    assert.match(text, /待办、进度、等用户定的事记在这里/)
    assert.ok(text.endsWith(await readFile(join(content, 'notes', `${written.book}.md`), 'utf8')), '包含本子全文，不只是命中片段')
    assert.equal(text, `这是本项目的便签本（${written.book}），待办、进度、等用户定的事记在这里。\n${await readFile(join(content, 'notes', `${written.book}.md`), 'utf8')}`, '不截断时逐字保留原来的段落文字')
    const opening = await h.ctx.core.segments.open('notes-sample-order', 'writer')
    assert.ok(opening.find(entry => entry.name === 'project-notes').order < opening.find(entry => entry.name === MemoryModule.INDEX_SEGMENT).order)
    await call('writer', 'assistant_note_write', { action: 'edit', noteId: written.noteId, edits: [{ old: '进度乙', new: '进度丁' }] })
    assert.deepEqual(await h.ctx.core.segments.changes('notes-sample-writer', 'writer'), [], '会话自己改的不说成由别处更新')
    const current = await call('writer', 'assistant_notes_search', { query: '进度丁' })
    await call('main', 'assistant_note_write', { action: 'update', book: written.book, noteId: written.noteId, fileHash: current.fileHash, body: '中枢移来的样本进度' })
    const changes = await h.ctx.core.segments.changes('notes-sample-writer', 'writer')
    assert.equal(changes.length, 1)
    assert.match(changes[0], /本项目的便签本已由别处更新/)
    assert.match(changes[0], /assistant_notes_search/)
    assert.doesNotMatch(changes[0], /中枢移来的样本进度/, '通知不重发全文')
})

test('开头段按 Unicode 字符截断正文，写明剩余字数和看全的方法', async (t) => {
    const max = 80
    const { h, content, call } = await setup(t, { memoryConfig: { projectNotesChars: max } })
    const written = await call('writer', 'assistant_note_write', { action: 'add', body: '🚀'.repeat(90) })
    const full = await readFile(join(content, 'notes', `${written.book}.md`), 'utf8')
    const characters = Array.from(full)
    const text = await projectNotesOf(h, 'writer')
    assert.ok(text.includes(characters.slice(0, max).join('')), '截断后的内容仍保留完整 Unicode 字符')
    assert.ok(!text.includes(characters.slice(0, max + 1).join('')), '正文严格按配置的字符上限截断')
    assert.match(text, new RegExp(`还有 ${characters.length - max} 字`))
    assert.match(text, /assistant_notes_search/)
})

test('notes.projectBook 与项目会话的本名共用拼法，包括需要编码的项目编号', async (t) => {
    const { h, book, call } = await setup(t)
    assert.equal(typeof h.ctx.notes.projectBook, 'function', '服务交出纯函数 projectBook')
    assert.equal(h.ctx.notes.projectBook(book.id), (await call('writer', 'assistant_note_write', { action: 'add', body: '普通编号样本' })).book)
    // development_fake：仅替换登记查询的编号投影，目录和会话归属仍由真实 core.sessions.projectOf 判定。
    const encodedId = 'sample/甲 %\\🚀'
    const list = h.ctx.workspaceRegistry.list.bind(h.ctx.workspaceRegistry)
    t.mock.method(h.ctx.workspaceRegistry, 'list', () => list().map(item => item.id === book.id ? { id: encodedId, path: item.path, title: item.title, sessionIds: item.sessionIds } : item))
    const expected = encodeURIComponent(`project-${encodedId}`)
    const get = h.ctx.workspaceRegistry.get.bind(h.ctx.workspaceRegistry)
    t.mock.method(h.ctx.workspaceRegistry, 'get', id => id === encodedId ? { id: encodedId, path: book.path, title: book.title, sessionIds: book.sessionIds } : get(id))
    assert.equal(h.ctx.notes.projectBook(encodedId), expected)
    const fromHub = await call('main', 'assistant_note_write', { action: 'add', book: expected, body: '中枢编码样本' })
    assert.equal(fromHub.book, expected, '中枢查登记时应还原编码过的项目编号')
    const written = await call('writer', 'assistant_note_write', { action: 'add', body: '编码编号样本' })
    assert.equal(written.book, expected)
    const text = await projectNotesOf(h, 'writer')
    assert.ok(text.includes(expected))
    assert.match(text, /编码编号样本/)
    assert.equal(h.ctx.notes.projectBook(encodedId), expected, '计算本名不依赖本子是否存在')
})

test('检索写明搜了什么：记忆和便签都带 searched，空结果写明没搜到不代表没有；便签按空白分词', async (t) => {
    const { h, call } = await setup(t)
    await call('main', 'assistant_memory_write', { title: '猫的样本', summary: '样本里有一只猫', body: '猫叫甲。' })
    const ok = await call('main', 'assistant_memory_search', { query: '猫的样本' })
    assert.deepEqual(ok.searched, { keyword: true, semantic: 'ok' })
    assert.equal(ok.note, undefined)
    assert.equal((await h.ctx.memory.sample()).query, '猫的样本')

    const nothing = await call('main', 'assistant_notes_search', { query: '这个词不存在' })
    assert.deepEqual(nothing.searched, { keyword: true, semantic: 'none' })
    assert.match(nothing.note, /^没搜到不代表没有/)
    await call('main', 'assistant_note_write', { action: 'add', body: '框架的进度' })
    await call('main', 'assistant_note_write', { action: 'add', body: '框架和规划都提到' })
    const words = await call('main', 'assistant_notes_search', { query: '框架 规划' })
    assert.equal(words.items.length, 2, '按空白分词，只命中一个词也算')
    assert.equal(words.items[0].wordsMatched, 2, '命中词多的在前')
    assert.equal((await h.ctx.notes.sample()).id, words.items.find(item => item.wordsMatched === 1).noteId)
})

test('改已有记忆交 edits：只改那一句，title、summary 不变，不给 baseHash 也成功', async (t) => {
    const { call, content } = await setup(t)
    const written = await call('main', 'assistant_memory_write', { title: '样本', summary: '样本摘要', body: '第一句。第二句。第三句。' })
    const edited = await call('main', 'assistant_memory_write', { id: written.id, edits: [{ old: '第二句', new: '第二句（改）' }] })
    assert.match(edited.id, /^mem-/)
    const read = await call('main', 'assistant_memory_read', { id: written.id })
    assert.equal(read.title, '样本')
    assert.equal(read.summary, '样本摘要')
    assert.equal(read.body, '第一句。第二句（改）。第三句。')
    const file = await readFile(join(content, 'memories', `${written.id}.md`), 'utf8')
    assert.match(file, /第二句（改）/)
    assert.doesNotMatch(file, /第二句。/)
})

test('便签拒收正文和替换片段中的非法控制字符，CRLF 本子照常编辑', async (t) => {
    const { call, content } = await setup(t)
    const added = await call('main', 'assistant_note_write', { action: 'add', body: '原句。\n第二行。' })
    const path = join(content, 'notes', 'hub.md')
    const before = (await readFile(path, 'utf8')).replace(/\r?\n/g, '\r\n')
    await writeFile(path, before)
    for (const [bad, code] of [['\u0082', '0082'], ['\v', '000B'], ['\r路径', '000D']]) {
        for (const args of [
            { action: 'add', body: bad + '新增' },
            { action: 'edit', noteId: added.noteId, edits: [{ old: '原句。', new: bad + '改句。' }] },
        ]) {
            const rejected = await call('main', 'assistant_note_write', args)
            assert.ok(rejected.error?.includes('U+' + code + '（疑似反斜杠路径被当成转义，路径请改用正斜杠）'), rejected.error)
            assert.equal(await readFile(path, 'utf8'), before)
        }
    }
    const edited = await call('main', 'assistant_note_write', {
        action: 'edit', noteId: added.noteId, edits: [{ old: '原句。\n第二行。', new: '改句。\r\n第二行。' }],
    })
    assert.equal(edited.noteId, added.noteId)
    assert.equal(await readFile(path, 'utf8'), before.replace('原句。', '改句。'))
})

test('记忆拒收标题、摘要、正文和替换片段中的非法控制字符', async (t) => {
    const { call, content } = await setup(t)
    const written = await call('main', 'assistant_memory_write', { title: '样本', summary: '摘要', body: '正文' })
    const path = join(content, 'memories', written.id + '.md')
    const before = await readFile(path, 'utf8')
    for (const [args, code] of [
        [{ title: '\v标题', body: '重写正文' }, '000B'],
        [{ summary: '摘要\v', body: '重写正文' }, '000B'],
        [{ summary: '单行\f摘要', body: '重写正文' }, '000C'],
        [{ body: '重写正文\v' }, '000B'],
        [{ edits: [{ old: '正文', new: '路径\u0082' }] }, '0082'],
    ]) {
        const rejected = await call('main', 'assistant_memory_write', { id: written.id, baseHash: written.hash, ...args })
        assert.ok(rejected.error?.includes('U+' + code + '（疑似反斜杠路径被当成转义，路径请改用正斜杠）'), rejected.error)
        assert.equal(await readFile(path, 'utf8'), before)
    }
})

test('改已有记忆交 edits 有一条对不上：整批拒、文件不变；新建交 edits 报错；改已有交 body 不给 baseHash 照旧被拒', async (t) => {
    const { call, content } = await setup(t)
    const written = await call('main', 'assistant_memory_write', { title: '样本', summary: '样本摘要', body: '第一句。第二句。' })
    const before = await readFile(join(content, 'memories', `${written.id}.md`), 'utf8')
    const rejected = await call('main', 'assistant_memory_write', { id: written.id, edits: [{ old: '不存在的句子', new: 'x' }] })
    assert.match(rejected.error, /第 1 条的 old 在当前文本里找不到/)
    assert.match(rejected.error, /这一批一条都没改/)
    assert.equal(await readFile(join(content, 'memories', `${written.id}.md`), 'utf8'), before, '对不上不动文件')
    assert.match((await call('main', 'assistant_memory_write', { title: 'x', summary: 'x', edits: [{ old: 'a', new: 'b' }] })).error, /新建记忆要交 body/)
    assert.match((await call('main', 'assistant_memory_write', { id: written.id, body: '整条重写' })).error, /已经变了/, '交 body 不给 baseHash 照旧被拒')
})
