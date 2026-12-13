/**
 * 便签：读写同一套解析；正文带一级、二级标题或围栏没闭合的写入被拒、文件不动；更新、删除要核对版本；每次写入一个提交。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as MemoryModule from '../memory/index.js'
import { editNotes, parseNotes } from '../memory/notes.js'
import { formatMemory } from '../memory/store.js'
import { makeHarness } from './harness.mjs'

const A = 'note-0AAAAAAAAAAAAAAAAAAAAAAAAA'
const B = 'note-0BBBBBBBBBBBBBBBBBBBBBBBBB'
const SAMPLE = `# 便签\n\n## ${A}\n\n第一条\n\n\`\`\`\n## 围栏里的标题算正文\n\`\`\`\n\n## ${B}\n\n第二条\n### 更深的标题也算正文\n`

test('解析：围栏里的标题、更深的标题算正文；不属于任何一条的二级标题、重复编号是格式错误；读的时候没闭合的围栏延续到末尾', () => {
    const { notes } = parseNotes(SAMPLE)
    assert.deepEqual(notes.map(note => note.id), [A, B])
    assert.match(notes[0].text, /## 围栏里的标题算正文/)
    assert.match(notes[1].text, /### 更深的标题也算正文/)
    assert.throws(() => parseNotes(`# 便签\n\n## 随便写的\n`), /不属于任何便签的二级标题/)
    assert.throws(() => parseNotes(`# 便签\n\n## ${A}\n\n## ${A}\n`), /重复/)
    assert.equal(parseNotes(`# 便签\n\n## ${A}\n\n\`\`\`\n没闭合\n`).notes.length, 1)
    assert.deepEqual(parseNotes('').notes, [])
})

test('编辑：增、改、删只动那一条；正文带二级标题、围栏没闭合、带 ## note- 行的都拒掉', () => {
    const C = 'note-0CCCCCCCCCCCCCCCCCCCCCCCCC'
    const added = editNotes(SAMPLE, { action: 'add', noteId: C, body: '第三条' })
    assert.deepEqual(parseNotes(added).notes.map(note => note.id), [A, B, C])
    const updated = editNotes(added, { action: 'update', noteId: A, body: '改过的第一条' })
    assert.equal(parseNotes(updated).notes[0].text, '改过的第一条')
    assert.equal(parseNotes(updated).notes[1].text, parseNotes(SAMPLE).notes[1].text, '别的条目不动')
    const removed = editNotes(updated, { action: 'remove', noteId: B })
    assert.deepEqual(parseNotes(removed).notes.map(note => note.id), [A, C])
    assert.throws(() => editNotes(SAMPLE, { action: 'add', noteId: C, body: '## 二级标题' }), /解析不过/)
    assert.throws(() => editNotes(SAMPLE, { action: 'add', noteId: C, body: '```\n没闭合' }), /代码围栏要闭合/)
    assert.throws(() => editNotes(SAMPLE, { action: 'update', noteId: A, body: `x\n\n## ${C}\ny` }), /条数不对/)
    assert.throws(() => editNotes(SAMPLE, { action: 'update', noteId: C, body: 'x' }), /没有 note-0C/)
    assert.equal(parseNotes(editNotes('', { action: 'add', noteId: C, body: '第一条' })).notes.length, 1, '空文件从头建')
})

test('工具：搜索给出版本和行号；更新、删除要带版本；每次写入一个提交；被拒的写入不动文件', async (t) => {
    const h = await makeHarness(t)
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    await mkdir(join(content, 'notes'), { recursive: true })
    await writeFile(join(content, 'notes', 'hub.md'), SAMPLE)
    const fiber = await h.ctx.plugin(MemoryModule, {})
    t.after(() => fiber.dispose())
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const call = async (name, args) => {
        const response = await fetch(endpoint.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const body = JSON.parse(await response.text())
        const text = body.result.content[0].text
        return body.result.isError ? { error: text } : JSON.parse(text)
    }
    const found = await call('assistant_notes_search', { query: '第二条' })
    assert.equal(found.items[0].noteId, B)
    assert.equal(found.items[0].hitLine, 13)
    const read = await call('assistant_notes_read', { noteId: B, fileHash: found.fileHash })
    assert.match(read.text, /^第二条/)

    const added = await call('assistant_note_write', { action: 'add', body: '新的一条' })
    assert.match(added.noteId, /^note-/)
    assert.match((await call('assistant_note_write', { action: 'update', noteId: A, body: 'x', fileHash: found.fileHash })).error, /已经变了/, '旧版本改不了')
    const commits = () => Number(execFileSync('git', ['-C', content, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim())
    const before = commits()
    await call('assistant_note_write', { action: 'remove', noteId: A, fileHash: added.fileHash })
    assert.equal(commits(), before + 1)
    assert.doesNotMatch(await readFile(join(content, 'notes', 'hub.md'), 'utf8'), new RegExp(A))
    const rejected = await call('assistant_note_write', { action: 'add', body: '# 一级标题' })
    assert.match(rejected.error, /解析不过/)
    assert.equal(commits(), before + 1, '被拒的写入不动文件、不提交')
})

test('便签按片段改：edit 只动这一条、别的条不变；old 在别的条也出现也算这一条；对不上的整批拒、文件不动', async (t) => {
    const h = await makeHarness(t)
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    await mkdir(join(content, 'notes'), { recursive: true })
    await writeFile(join(content, 'notes', 'hub.md'), `# 便签\n\n## ${A}\n\n甲句。乙句。\n\n## ${B}\n\n丙句。甲句。\n`)
    const fiber = await h.ctx.plugin(MemoryModule, {})
    t.after(() => fiber.dispose())
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const call = async (name, args) => {
        const response = await fetch(endpoint.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const body = JSON.parse(await response.text())
        const text = body.result.content[0].text
        return body.result.isError ? { error: text } : JSON.parse(text)
    }

    const first = await call('assistant_note_write', { action: 'edit', noteId: A, edits: [{ old: '乙句', new: '乙句（改）' }] })
    assert.equal(first.noteId, A)
    let file = await readFile(join(content, 'notes', 'hub.md'), 'utf8')
    assert.match(file, /乙句（改）/)
    assert.match(file, /丙句。甲句。/, '别的条不变')

    const third = await call('assistant_note_write', { action: 'edit', noteId: A, edits: [{ old: '甲句', new: '甲句（改）' }] })
    assert.equal(third.noteId, A)
    file = await readFile(join(content, 'notes', 'hub.md'), 'utf8')
    assert.match(file, /甲句（改）。乙句（改）。/)
    assert.match(file, /丙句。甲句。/, 'B 里的甲句不动')

    const before = await readFile(join(content, 'notes', 'hub.md'), 'utf8')
    const rejected = await call('assistant_note_write', { action: 'edit', noteId: A, edits: [{ old: '不存在的句子', new: 'x' }] })
    assert.match(rejected.error, /第 1 条的 old 在当前文本里找不到/)
    assert.match(rejected.error, /当前版本是 [0-9a-f]{64}/)
    assert.match(rejected.error, /甲句（改）。乙句（改）。/)
    assert.equal(await readFile(join(content, 'notes', 'hub.md'), 'utf8'), before, '对不上不动文件')
})

test('便签 edit 不看整本版本；update 仍要整本版本一致', async (t) => {
    const h = await makeHarness(t)
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    await mkdir(join(content, 'notes'), { recursive: true })
    await writeFile(join(content, 'notes', 'hub.md'), `# 便签\n\n## ${A}\n\n甲的正文。\n\n## ${B}\n\n乙的正文。\n`)
    const fiber = await h.ctx.plugin(MemoryModule, {})
    t.after(() => fiber.dispose())
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const call = async (name, args) => {
        const response = await fetch(endpoint.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const body = JSON.parse(await response.text())
        const text = body.result.content[0].text
        return body.result.isError ? { error: text } : JSON.parse(text)
    }

    const found = await call('assistant_notes_search', { query: '甲' })
    const oldHash = found.fileHash
    await call('assistant_note_write', { action: 'edit', noteId: B, edits: [{ old: '乙的正文', new: '乙的正文（改）' }] })
    const edited = await call('assistant_note_write', { action: 'edit', noteId: A, fileHash: oldHash, edits: [{ old: '甲的正文', new: '甲的正文（改）' }] })
    assert.equal(edited.noteId, A)
    let file = await readFile(join(content, 'notes', 'hub.md'), 'utf8')
    assert.match(file, /甲的正文（改）/)
    assert.match(file, /乙的正文（改）/)

    const current = await call('assistant_notes_search', { query: '甲' })
    const hashBefore = current.fileHash
    await call('assistant_note_write', { action: 'edit', noteId: A, edits: [{ old: '甲的正文（改）', new: '甲的正文（再改）' }] })
    const rejected = await call('assistant_note_write', { action: 'update', noteId: A, body: 'x', fileHash: hashBefore })
    assert.match(rejected.error, /已经变了/, 'update 仍要整本版本一致')
})

test('便签的时间：创建从编号里解出来；最后修改取它那几行的最后一次提交；有没提交的改动时取文件修改时间并写明', async (t) => {
    const h = await makeHarness(t, { coreConfig: { timezone: 'Asia/Shanghai' } })
    const content = h.coreConfig.contentDirectory
    await mkdir(join(content, 'notes'), { recursive: true })
    const fiber = await h.ctx.plugin(MemoryModule, {})
    t.after(() => fiber.dispose())
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const call = async (name, args) => {
        const response = await fetch(endpoint.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        return JSON.parse(JSON.parse(await response.text()).result.content[0].text)
    }
    const CLOCK = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}\+08:00$/
    const first = await call('assistant_note_write', { action: 'add', body: '风车第一条' })
    await call('assistant_note_write', { action: 'add', body: '风车第二条' })
    const found = await call('assistant_notes_search', { query: '风车' })
    const item = found.items.find(entry => entry.noteId === first.noteId)
    assert.match(item.created, CLOCK)
    assert.match(item.updated, CLOCK, '经工具写的已经提交')
    assert.equal(item.updatedAgo, '刚才')
    assert.equal(item.updatedNote, undefined)
    const read = await call('assistant_notes_read', { noteId: first.noteId, fileHash: found.fileHash })
    assert.equal(read.updated, item.updated)

    // 工具以外改了第一条（还没到定时提交）：这一条写明是文件修改时间，第二条照旧取提交时间。
    const path = join(content, 'notes', 'hub.md')
    await writeFile(path, (await readFile(path, 'utf8')).replace('风车第一条', '风车第一条（手改）'))
    const again = await call('assistant_notes_search', { query: '风车' })
    const edited = again.items.find(entry => entry.noteId === first.noteId)
    assert.match(edited.updated, CLOCK)
    assert.match(edited.updatedNote, /还没提交进心智仓/)
    assert.equal(again.items.find(entry => entry.noteId !== first.noteId).updatedNote, undefined)
})

test('便签和记忆写入按核心上限检查最终全文，超限照样写入并返回指引', async (t) => {
    const body = '😀'.repeat(10)
    const noteMax = Array.from(editNotes('', { action: 'add', noteId: A, body })).length
    const memory = { title: '标题', summary: '摘要', body, scope: 'global', sources: ['来源'] }
    const now = new Date().toISOString()
    const memoryMax = Array.from(formatMemory({ ...memory, created: now, updated: now })).length
    const h = await makeHarness(t, { coreConfig: { sizeLimits: { limits: { 'notes.book': noteMax, 'memory.entry': memoryMax } } } })
    const contribute = t.mock.fn(() => () => {})
    h.ctx.provide('reflection', { contribute })
    const fiber = await h.ctx.plugin(MemoryModule, {})
    t.after(() => fiber.dispose())
    const by = { kind: 'program', plugin: 'test' }
    await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by })
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const call = async (name, args) => {
        const response = await fetch(endpoint.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const result = JSON.parse(await response.text()).result
        assert.equal(result.isError ?? false, false, result.content[0].text)
        return JSON.parse(result.content[0].text)
    }
    const exactNote = await call('assistant_note_write', { action: 'add', body })
    assert.equal(exactNote.note, undefined)
    const exactMemory = await call('assistant_memory_write', memory)
    assert.doesNotMatch(exactMemory.note ?? '', /超出上限/)

    const longer = `${body}😀`
    const longNote = await call('assistant_note_write', { action: 'update', noteId: exactNote.noteId, fileHash: exactNote.fileHash, body: longer })
    const longMemory = await call('assistant_memory_write', { id: exactMemory.id, body: longer, baseHash: exactMemory.hash, sources: memory.sources })
    const content = h.coreConfig.contentDirectory
    for (const [categoryId, result, path, max] of [
        ['notes.book', longNote, join('notes', 'hub.md'), noteMax],
        ['memory.entry', longMemory, join('memories', `${exactMemory.id}.md`), memoryMax],
    ]) {
        const stored = await readFile(join(content, path), 'utf8')
        assert.ok(stored.endsWith(`${longer}\n`))
        assert.equal(Array.from(stored).length, max + 1)
        assert.ok(result.note.includes(`已 ${max + 1} 字，超出上限 ${max} 字`))
        assert.ok(result.note.includes(h.ctx.core.sizeLimits.limitOf(categoryId).guidance))
    }
    assert.match(longMemory.note, /没有向量提供方/)
    assert.equal(contribute.mock.callCount(), 0)
})

test('巡检按便签本和记忆范围解析归属，目录不可枚举时报告暂不可读', async (t) => {
    const h = await makeHarness(t, { coreConfig: { duty: { enabled: true }, sizeLimits: { limits: { 'notes.book': 20, 'memory.entry': 20 } } } })
    const notes = join(h.coreConfig.contentDirectory, 'notebooks')
    const memories = join(h.coreConfig.contentDirectory, 'memo')
    await mkdir(notes, { recursive: true })
    await mkdir(memories, { recursive: true })
    const books = new Map([
        ['hub', 'main'],
        ['duty', 'duty-session'],
        [encodeURIComponent('session-session/例'), 'session/例'],
        [encodeURIComponent('project-例/123'), 'project-session'],
        ['team-red-team-lead-dev', 'member-session'],
        ['team-red-team-missing', null],
        ['session-%', null],
    ])
    for (const book of books.keys()) await writeFile(join(notes, `${book}.md`), SAMPLE)
    const teamMemory = 'mem-0BBBBBBBBBBBBBBBBBBBBBBBBB'
    const scopes = [
        ['mem-0AAAAAAAAAAAAAAAAAAAAAAAAA', 'global', 'main'],
        [teamMemory, 'team:red-team', 'producer-session'],
        ['mem-0CCCCCCCCCCCCCCCCCCCCCCCCC', 'team:missing', null],
        ['mem-0DDDDDDDDDDDDDDDDDDDDDDDDD', 'workspace:例/123', null],
        ['mem-0EEEEEEEEEEEEEEEEEEEEEEEEE', undefined, 'main'],
    ]
    for (const [id, scope] of scopes) await writeFile(join(memories, `${id}.md`), formatMemory({ scope, body: '记忆'.repeat(30), sources: ['来源'] }))
    const fiber = await h.ctx.plugin(MemoryModule, { notesDirectory: 'notebooks', memoriesDirectory: 'memo' })
    t.after(() => fiber.dispose())
    const by = { kind: 'program', plugin: 'test' }
    await h.ctx.core.sessions.setHub('main', { by })
    await h.ctx.core.sessions.setDuty('duty-session', { by })
    await h.ctx.core.sessions.assign('archived-project-session', 'worker', { by, label: '项目会话' })
    await h.ctx.core.sessions.assign('task-session', 'worker', { by, label: '任务会话' })
    await h.ctx.core.sessions.assign('project-session', 'worker', { by, label: '项目会话' })
    h.ctx.provide('team', {
        memberSessionOf: (team, member) => team === 'red-team' && member === 'lead-dev' ? 'member-session' : null,
        producerSessionOf: team => team === 'red-team' ? 'producer-session' : null,
    })
    const workspace = { id: '例/123', sessionIds: ['archived-project-session', 'task-session', 'project-session'] }
    h.ctx.provide('workspaceRegistry', {
        archivedSessionIds: ['archived-project-session'],
        get: id => id === workspace.id ? workspace : undefined,
        list: () => [workspace],
    })

    const sizeLimits = h.ctx.core.sizeLimits
    const first = await sizeLimits.scan()
    assert.equal(first.exceeded.length, books.size + scopes.length)
    const entries = new Map(first.exceeded.map(entry => [entry.path, entry]))
    for (const [book, owner] of books) {
        const entry = entries.get(join(notes, `${book}.md`))
        assert.equal(entry.categoryId, 'notes.book')
        assert.equal(entry.ownerSessionId, owner, book)
    }
    for (const [id, , owner] of scopes) {
        const entry = entries.get(join(memories, `${id}.md`))
        assert.equal(entry.categoryId, 'memory.entry')
        assert.equal(entry.ownerSessionId, owner, id)
    }

    const hub = entries.get(join(notes, 'hub.md'))
    const teamMemoryPath = join(memories, `${teamMemory}.md`)
    await writeFile(teamMemoryPath, (await readFile(teamMemoryPath, 'utf8')).replace('scope: team:red-team', 'scope: global'))
    await rename(notes, join(h.coreConfig.contentDirectory, 'moved-notebooks'))
    await writeFile(notes, '')
    const second = await sizeLimits.scan()
    assert.equal(second.exceeded.length, scopes.length)
    assert.equal(second.exceeded.find(entry => entry.path === teamMemoryPath).ownerSessionId, 'main')
    assert.equal(sizeLimits.statusOfUnseen(hub.path, second, hub.fileKey), 'unreadable')
})
