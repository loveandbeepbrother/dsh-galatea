import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import * as Experience from '../experience/index.js'
import * as Memory from '../memory/index.js'
import * as Mind from '../mind/index.js'
import * as Review from '../rule-review/index.js'
import * as Search from '../search/index.js'
import { createUserMessage, makeHarness, ROUTE, textReply, waitFor } from './harness.mjs'

const BY = { kind: 'program', plugin: 'development-fake-rule-review-reader' }
const PRESET = 'rule-review'
const QUERY = '紫藤'
const HUB_MEMORY_TITLE = '中枢私有的紫藤索引'
const HUB_MIND = '中枢人格样本。\n'
const TEAM_MIND = '成员人格样本。\n'

function* toolCalls(calls) {
    for (const [index, [id, name, args]] of calls.entries()) {
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } }
    }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

async function setup(t) {
    const h = await makeHarness(t, { controller: true })
    const { ctx } = h
    const content = h.coreConfig.contentDirectory
    const fibers = []
    t.after(async () => {
        for (const fiber of fibers.reverse()) await fiber.dispose()
    })
    const mount = async (plugin, config) => fibers.push(await ctx.plugin(plugin, config))
    await mkdir(join(content, 'teams', 'demo', 'writer'), { recursive: true })
    for (const [path, text] of Object.entries({
        'rules.md': '原有规矩。\n',
        'rule-review-prompt.md': '评审提示词样本。\n',
        'personality.md': HUB_MIND,
        'teams/demo/writer/persona.md': TEAM_MIND,
    })) await writeFile(join(content, path), text)

    const hub = await h.createSession('main', { cwd: content })
    const member = await h.createSession('member', { cwd: content })
    const peer = await h.createSession('peer', { cwd: content })
    await ctx.core.sessions.setHub('main', { by: BY })
    await ctx.core.sessions.assign('member', 'team', { team: 'demo', member: 'writer', by: BY })
    await ctx.core.sessions.assign('peer', 'team', { team: 'demo', member: 'peer', by: BY })
    await mount(Experience, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 3600 })
    await mount(Memory, {})
    await mount(Mind, {})
    await mount({
        name: 'rule-review-reader-search', inject: Search.inject,
        apply: child => Search.apply(child, new Search.Config({ file: join(h.root, 'search.sqlite') }), { autoStart: false }),
    })
    let reviewerId
    await mount({
        name: 'development-fake-reviewer-permissions', inject: ['agentPresets'],
        async apply(child) {
            child.provide('permissionPresets', { set() {} })
            child.provide('approval', { setPolicy() {} })
            await child.agentPresets.register({ id: PRESET, plugins: [] })
            child.on('agent/created', ({ agent }) => {
                if (agent.session.header.agentPreset === PRESET) reviewerId = String(agent.session.id)
            })
        },
    })
    await mount(Review, {
        enabled: true, reviewer: { preset: PRESET, ...ROUTE },
        rules: [{ id: '样本', audience: '每轮读规矩', paths: [join(content, 'rules.md')], exemptSmallDiff: false }],
    })

    const call = async (agent, name, args) => {
        const definition = ctx.tools.definitions().find(tool => tool.name === name)
        return JSON.parse(await definition.execute(args, { agent }))
    }
    async function experience(agent, text) {
        agent.session.append('user/message', createUserMessage({
            content: [{ type: 'text', text }], source: { kind: 'user', speaker: { kind: 'user' } },
        }), { surfaceOp: 'append' })
        const ref = `dsh:${agent.session.id}:${agent.session.snapshotEvents().at(-1).seq}`
        await ctx.experience.flush(String(agent.session.id))
        assert.equal(ctx.experience.entry(ref)?.text, text)
        return ref
    }
    const hubExp = await experience(hub, '紫藤的中枢经历')
    const teamExp = await experience(peer, '紫藤的同队经历')
    const hubMemory = await call(hub, 'assistant_memory_write', { title: HUB_MEMORY_TITLE, summary: '紫藤样本', body: '中枢记忆正文。' })
    const teamMemory = await call(member, 'assistant_memory_write', { title: '紫藤的团队索引', summary: '紫藤样本', body: '团队记忆正文。' })
    const hubNote = await call(hub, 'assistant_note_write', { action: 'add', body: '紫藤的中枢便签' })
    const teamNote = await call(member, 'assistant_note_write', { action: 'add', body: '紫藤的成员便签' })
    await ctx.search.syncNow()
    const hubIndex = (await ctx.core.segments.preview('main')).opening.find(segment => segment.name === 'memory-index')
    assert.ok(hubIndex?.text.includes(HUB_MEMORY_TITLE), '样本已进入中枢记忆目录')

    async function review(writer, calls) {
        h.adapter.scripts.push(
            () => toolCalls(calls),
            options => toolCalls([['verdict', 'rule_review_verdict', {
                verdict: 'need_info', summary: '查询完成',
                proposalDigest: /proposalDigest: ([a-f\d]{64})/.exec(JSON.stringify(options.messages))?.[1],
            }]]),
            () => textReply('查询完成'),
        )
        const draft = await call(writer, 'assistant_rule_review_submit', { files: [{ path: 'rules.md', text: '修改规矩。\n' }] })
        assert.equal(draft.status, 'reviewing')
        const outcome = () => ctx.core.waits.resultOf('rule-review', draft.reviewId + ':r1')
        await waitFor(outcome, '真实评审轮结束')
        assert.equal(outcome().status, 'need_info', outcome().text)
        const request = h.adapter.requests.find(item => JSON.stringify(item.messages).includes(draft.proposalDigest))
        assert.ok(request, '评审会话收到材料')
        for (const name of new Set(calls.map(([, tool]) => tool))) {
            assert.ok(request.tools.some(tool => tool.name === name), `${name} 对评审会话可用`)
        }
        const results = new Map((await h.events(reviewerId)).filter(event => event.type === 'tool/result')
            .map(({ data: { message } }) => [message.toolCallId, message]))
        const result = id => {
            const message = results.get(id)
            assert.ok(message, `评审原生轮执行了工具调用 ${id}`)
            return { isError: message.isError, text: message.content.map(block => block.text ?? '').join('\n') }
        }
        return { request, read(id) {
            const { isError, text } = result(id)
            assert.notEqual(isError, true, text)
            return JSON.parse(text)
        }, denied(id, pattern) {
            const { isError, text } = result(id)
            assert.equal(isError, true, text)
            assert.match(text, pattern)
        } }
    }
    return { hub, member, hubExp, teamExp, hubMemory, teamMemory, hubNote, teamNote, review }
}

const noteRef = ({ book, noteId, fileHash }) => ({ book, noteId, fileHash })
const search = ['unified', 'assistant_search', { query: QUERY, sources: ['experience', 'memory'], format: 'json' }]
const memorySearch = ['memory-search', 'assistant_memory_search', { query: QUERY }]
const notesSearch = ['notes-search', 'assistant_notes_search', { query: QUERY }]
const mindRead = ['mind-read', 'assistant_mind_read', { part: 'personality' }]
const refs = (found, source) => (found.groups.find(group => group.source === source)?.items ?? []).map(item => item.ref).sort()
const ids = found => found.hits.map(hit => hit.id).sort()

test('中枢发起的规矩评审沿用中枢的经历、记忆、便签和心智可见范围', async t => {
    const s = await setup(t)
    const { read } = await s.review(s.hub, [
        search, memorySearch, notesSearch, mindRead,
        ['memory-read', 'assistant_memory_read', { id: s.teamMemory.id }],
        ['notes-read', 'assistant_notes_read', noteRef(s.hubNote)],
        ['team-notes', 'assistant_notes_search', { query: QUERY, book: s.teamNote.book }],
        ['team-mind', 'assistant_mind_read', { part: 'personality', mind: 'team:demo:writer' }],
    ])
    assert.deepEqual(refs(read('unified'), 'experience'), [s.hubExp, s.teamExp].sort())
    assert.deepEqual(refs(read('unified'), 'memory'), [s.hubMemory.id, s.teamMemory.id].sort())
    assert.deepEqual(ids(read('memory-search')), [s.hubMemory.id, s.teamMemory.id].sort())
    assert.equal(read('memory-read').body, '团队记忆正文。')
    assert.equal(read('notes-search').book, s.hubNote.book)
    assert.deepEqual(read('notes-search').items.map(note => note.noteId), [s.hubNote.noteId])
    assert.match(read('notes-read').text, /紫藤的中枢便签/)
    assert.deepEqual(read('team-notes').items.map(note => note.noteId), [s.teamNote.noteId])
    assert.equal(read('mind-read').text, HUB_MIND)
    assert.equal(read('team-mind').text, TEAM_MIND)
})

test('团队成员发起的规矩评审只读团队范围，首轮上下文不带中枢全局记忆目录', async t => {
    const s = await setup(t)
    const { request, read, denied } = await s.review(s.member, [
        search, memorySearch, notesSearch, mindRead,
        ['memory-read', 'assistant_memory_read', { id: s.teamMemory.id }],
        ['hub-memory', 'assistant_memory_read', { id: s.hubMemory.id }],
        ['notes-read', 'assistant_notes_read', noteRef(s.teamNote)],
        ['hub-notes-search', 'assistant_notes_search', { query: QUERY, book: s.hubNote.book }],
        ['hub-notes-read', 'assistant_notes_read', noteRef(s.hubNote)],
        ['hub-mind', 'assistant_mind_read', { part: 'personality', mind: 'hub' }],
    ])
    const system = JSON.stringify(request.messages.filter(message => message.role === 'system'))
    assert.ok(system.includes(TEAM_MIND.trim()), '评审同源心智进入首轮系统提示')
    const opening = JSON.stringify(request.messages)
    assert.ok(!opening.includes(HUB_MEMORY_TITLE) && !opening.includes(s.hubMemory.id), '首轮请求没有中枢的记忆目录条目')
    assert.deepEqual(refs(read('unified'), 'experience'), [s.teamExp])
    assert.deepEqual(refs(read('unified'), 'memory'), [s.teamMemory.id])
    assert.deepEqual(ids(read('memory-search')), [s.teamMemory.id])
    assert.equal(read('memory-read').body, '团队记忆正文。')
    denied('hub-memory', /没有记忆/)
    assert.equal(read('notes-search').book, s.teamNote.book)
    assert.deepEqual(read('notes-search').items.map(note => note.noteId), [s.teamNote.noteId])
    assert.match(read('notes-read').text, /紫藤的成员便签/)
    denied('hub-notes-search', /只能看自己的便签/)
    denied('hub-notes-read', /只能看自己的便签/)
    assert.equal(read('mind-read').text, TEAM_MIND)
    denied('hub-mind', /无权.*hub.*人格/)
})
