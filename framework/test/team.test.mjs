/** Team 角色的工具白名单、独立心智和公共内容。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as CredentialsLocalModule from '@deepseek-ai/dsh-credentials-local'

import * as ExperienceModule from '../experience/index.js'
import * as MemoryModule from '../memory/index.js'
import * as MindModule from '../mind/index.js'
import * as SearchModule from '../search/index.js'
import { makeHarness } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'team-test' })
const TEAM_META_TOOLS = Object.freeze([
    'assistant_mind_read', 'assistant_cognition_update', 'assistant_standing_update', 'assistant_memory_write',
    'assistant_memory_search', 'assistant_memory_read', 'assistant_memory_forget', 'assistant_notes_search',
    'assistant_notes_read', 'assistant_note_write', 'assistant_history_search', 'assistant_history_read',
    'assistant_history_thread', 'assistant_search', 'assistant_wait',
])
const TEAM_TOOLS = Object.freeze([
    'assistant_mind_read', 'assistant_cognition_update', 'assistant_standing_update',
    'assistant_memory_write', 'assistant_memory_search', 'assistant_memory_read', 'assistant_memory_forget',
    'assistant_notes_search', 'assistant_notes_read', 'assistant_note_write',
    'assistant_history_search', 'assistant_history_read', 'assistant_history_thread',
    'assistant_search', 'assistant_wait',
])

async function setup(t) {
    const h = await makeHarness(t, { controller: true })
    const dir = await mkdtemp(join(tmpdir(), 'team-'))
    const fibers = []
    t.after(async () => {
        for (const fiber of fibers) await fiber.dispose()
        await new Promise(resolve => setTimeout(resolve, 50))
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    for (const id of ['main', 'numeric', 'art']) await h.createSession(id, { cwd: content })
    await h.ctx.core.sessions.setHub('main', { by: BY })
    await h.ctx.core.sessions.assign('numeric', 'team', { team: 'demo', member: 'numeric', label: '数值', by: BY })
    await h.ctx.core.sessions.assign('art', 'team', { team: 'demo', member: 'art', label: '美术', by: BY })
    fibers.push(await h.ctx.plugin(ExperienceModule, { archiveFile: join(dir, 'experience.sqlite') }))
    fibers.push(await h.ctx.plugin(MemoryModule, {}))
    fibers.push(await h.ctx.plugin(MindModule, { personaFile: 'hub-persona.md' }))
    fibers.push(await h.ctx.plugin({
        name: 'team-search-under-test',
        inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(dir, 'search.sqlite') }), { autoStart: false }),
    }))

    const endpoints = {}
    const call = async (id, name, args, token) => {
        endpoints[id] ??= await h.ctx.core.toolEndpoint.open(id)
        const response = await fetch(endpoints[id].url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token ?? endpoints[id].token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name === null ? 'tools/list' : 'tools/call', params: name === null ? {} : { name, arguments: args } }),
        })
        const body = JSON.parse(await response.text())
        if (name === null) return body.result.tools.map(tool => tool.name)
        if (body.error !== undefined) return { error: body.error.message }
        const text = body.result.content[0].text
        // 统一搜索给一条一行的文字，不是 JSON。
        if (name === 'assistant_search') return body.result.isError ? { error: text } : text
        return body.result.isError ? { error: text } : JSON.parse(text)
    }
    return { h, call, content }
}

test('team 角色需要合法 team/member，归属能查到成员会话', async (t) => {
    const { h } = await setup(t)
    assert.throws(() => h.ctx.core.sessions.assign('missing', 'team', { member: 'numeric', by: BY }), /需要 team 和 member/)
    assert.throws(() => h.ctx.core.sessions.assign('missing', 'team', { team: 'demo', by: BY }), /需要 team 和 member/)
    assert.throws(() => h.ctx.core.sessions.assign('missing', 'team', { team: 'Bad', member: 'numeric', by: BY }), /只能包含小写字母/)
    assert.throws(() => h.ctx.core.sessions.assign('missing', 'team', { team: 'demo', member: 'bad_name', by: BY }), /只能包含小写字母/)
    assert.deepEqual(h.ctx.core.sessions.teamOf('numeric'), { team: 'demo', member: 'numeric', label: '数值' })
    assert.deepEqual(h.ctx.core.sessions.membersOf('demo'), ['numeric', 'art'])
    assert.equal(h.ctx.core.sessions.teamOf('main'), null)
    // 一个成员同一时刻只绑一个会话；同一个会话重新绑自己可以，先 release 旧的再换。
    await assert.rejects(h.ctx.core.sessions.assign('main', 'team', { team: 'demo', member: 'numeric', by: BY }), /已经绑在会话 numeric/)
    await h.ctx.core.sessions.assign('numeric', 'team', { team: 'demo', member: 'numeric', label: '数值', by: BY })
})

test('team 工具端点只列团队白名单中的已装工具，中枢仍可见其余工具', async (t) => {
    const { h, call } = await setup(t)
    for (const name of TEAM_META_TOOLS) assert.equal(h.ctx.core.toolMeta(name).team, true, `${name} 登记为 team 工具`)
    const teamTools = await call('numeric', null)
    assert.deepEqual([...teamTools].sort(), [...TEAM_TOOLS].sort())
    const hubTools = await call('main', null)
    assert.ok(hubTools.length > teamTools.length)
    assert.ok(hubTools.includes('assistant_persona_update'))
})

test('team 心智段使用成员文件，team-common 只给 team；hub 心智和 between-us 保持原样', async (t) => {
    const { h, content } = await setup(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    await mkdir(join(content, 'teams', 'demo', 'numeric'), { recursive: true })
    await mkdir(join(content, 'teams', '_common'), { recursive: true })
    await writeFile(join(content, 'hub-persona.md'), '中枢人格。\n')
    await writeFile(join(content, 'teams', 'demo', 'numeric', 'persona.md'), '数值角色人格。\n')
    await writeFile(join(content, 'teams', '_common', 'a.md'), '公共规则甲。')
    await writeFile(join(content, 'teams', '_common', 'b.md'), '公共规则乙。')
    await writeFile(join(content, 'between-us.md'), '中枢之间的记忆。\n')

    const team = await h.ctx.core.segments.preview('numeric')
    assert.equal(team.opening.find(entry => entry.name === 'mind').text, '数值角色人格。')
    assert.equal(team.opening.find(entry => entry.name === 'team-common').text, '公共规则甲。\n\n公共规则乙。')
    assert.equal(team.opening.find(entry => entry.name === 'between-us'), undefined)
    assert.deepEqual(reports.filter(entry => entry.kind === 'mind/file-missing'), [], 'team 缺失的认知、常驻记忆不报缺文件')

    const hub = await h.ctx.core.segments.preview('main')
    assert.equal(hub.opening.find(entry => entry.name === 'mind').text, '中枢人格。')
    assert.equal(hub.opening.find(entry => entry.name === 'team-common'), undefined)
    assert.equal(hub.opening.find(entry => entry.name === 'between-us').text, '中枢之间的记忆。')
})

test('team 只能读写自己的常驻记忆；中枢能读写 team 人格、长期认知和常驻记忆', async (t) => {
    const { call, content } = await setup(t)
    const mind = 'team:demo:numeric'
    const directory = 'teams/demo/numeric'
    await mkdir(join(content, directory), { recursive: true })
    await writeFile(join(content, directory, 'persona.md'), '原始数值人格。\n')

    const standing = await call('numeric', 'assistant_mind_read', { part: 'standing' })
    const updated = await call('numeric', 'assistant_standing_update', { text: '只属于数值角色的事实。', baseHash: standing.hash ?? '', summary: '记下 team 事实' })
    assert.equal(await readFile(join(content, directory, 'standing.md'), 'utf8'), '只属于数值角色的事实。\n')
    const otherMind = 'team:demo:art'
    assert.match((await call('numeric', 'assistant_mind_read', { part: 'standing', mind: otherMind })).error, /无权.*team:demo:art.*读取常驻记忆/)
    assert.match((await call('numeric', 'assistant_standing_update', { mind: otherMind, text: '不许改', baseHash: '', summary: '越权' })).error, /无权.*team:demo:art.*修改常驻记忆/)
    assert.match((await call('numeric', 'assistant_mind_read', { part: 'personality', mind: 'hub' })).error, /无权.*hub.*人格/)
    assert.match((await call('numeric', 'assistant_persona_update', { mind: 'hub', text: '不许改', baseHash: '', kind: 'daily', summary: '越权' })).error, /无权|不可用|不能调/)

    const read = await call('main', 'assistant_mind_read', { part: 'personality', mind })
    assert.equal(read.text, '原始数值人格。\n')
    const persona = await call('main', 'assistant_persona_update', { mind, text: '中枢写入的数值人格。', baseHash: read.hash, kind: 'daily', summary: '写 team 人格' })
    assert.equal(persona.published, true)
    assert.equal(await readFile(join(content, directory, 'persona.md'), 'utf8'), '中枢写入的数值人格。\n')

    const cognition = await call('main', 'assistant_mind_read', { part: 'cognition', mind })
    assert.equal(cognition.text, '')
    const written = await call('main', 'assistant_cognition_update', { mind, text: '先验证数值，再记录结论。', baseHash: cognition.hash ?? '', summary: '写 team 认知' })
    assert.equal(await readFile(join(content, directory, 'cognition.md'), 'utf8'), '先验证数值，再记录结论。\n')
    const edited = await call('main', 'assistant_cognition_update', { mind, edits: [{ old: '验证数值', new: '核对范围' }], summary: '调整 team 认知' })
    assert.equal(await readFile(join(content, directory, 'cognition.md'), 'utf8'), '先核对范围，再记录结论。\n')

    const teamStanding = await call('main', 'assistant_mind_read', { part: 'standing', mind })
    assert.equal(teamStanding.text, '只属于数值角色的事实。\n')
    const hubWrite = await call('main', 'assistant_standing_update', { mind, text: '中枢补充的数值事实。', baseHash: teamStanding.hash, summary: '补充 team 事实' })
    assert.equal(await readFile(join(content, directory, 'standing.md'), 'utf8'), '中枢补充的数值事实。\n')
    const commits = [updated, persona, written, edited, hubWrite].map(result => result.commit)
    for (const commit of commits) assert.match(commit, /^[0-9a-f]{12}$/)
    assert.equal(new Set(commits).size, commits.length)
})

test('外部工具端点按登记权限开放 team 认知和常驻记忆写入', async (t) => {
    const { h, call, content } = await setup(t)
    const credentials = await h.ctx.plugin(CredentialsLocalModule.default ?? CredentialsLocalModule, {
        path: join(h.root, 'home', 'credentials.json'), dshHome: join(h.root, 'home'), watch: false,
    })
    t.after(() => credentials.dispose())
    const external = h.ctx.core._parts.external
    const writer = await external.register({ name: 'team-writer', readOnly: false })
    const reader = await external.register({ name: 'team-reader', readOnly: true })
    const writerTools = await call(writer.sessionId, null, undefined, writer.token)
    const readerTools = await call(reader.sessionId, null, undefined, reader.token)
    const mind = 'team:demo:numeric'
    const directory = 'teams/demo/numeric'
    const update = { text: '外部调用方记录的内容。', baseHash: '', summary: '更新 team 心智' }
    for (const part of ['cognition', 'standing']) {
        const tool = `assistant_${part}_update`
        assert.ok(writerTools.includes(tool))
        assert.ok(!readerTools.includes(tool))
        const result = await call(writer.sessionId, tool, { ...update, mind }, writer.token)
        assert.ok(result.hash)
        const denied = await call(reader.sessionId, tool, { ...update, mind, text: '不许改', baseHash: result.hash }, reader.token)
        assert.match(denied.error, /不能调/)
        assert.equal(await readFile(join(content, directory, `${part}.md`), 'utf8'), `${update.text}\n`)
    }
    for (const args of [update, { ...update, mind: 'hub' }]) {
        const denied = await call(writer.sessionId, 'assistant_standing_update', args, writer.token)
        assert.match(denied.error, /无权.*hub.*修改常驻记忆/)
    }
})

test('team 记忆只在 team 作用域读写；中枢可读 team 记忆但不能写入', async (t) => {
    const { call } = await setup(t)
    const hub = await call('main', 'assistant_memory_write', { title: '全局旧地图', summary: 'global词', body: 'global正文' })
    const team = await call('numeric', 'assistant_memory_write', { title: '团队新地图', summary: 'team词', body: 'team正文' })
    assert.equal((await call('numeric', 'assistant_memory_read', { id: team.id })).scope, 'team:demo')
    assert.deepEqual((await call('numeric', 'assistant_memory_search', { query: 'global词' })).hits, [])
    assert.deepEqual((await call('numeric', 'assistant_memory_search', { query: 'team词' })).hits.map(x => x.id), [team.id])
    assert.match((await call('main', 'assistant_memory_write', { title: '不准写', summary: 'x', body: 'x', scope: 'team:demo' })).error, /不能写范围 team:demo/)
    assert.equal((await call('main', 'assistant_memory_search', { query: 'team词' })).hits[0].id, team.id)
    assert.notEqual(hub.id, team.id)
})

test('team 记忆目录和便签只暴露自己的范围与本子', async (t) => {
    const { h, call, content } = await setup(t)
    await call('main', 'assistant_memory_write', { title: '全局书签', summary: 'globalseed', body: 'hub内容' })
    const teamMemory = await call('numeric', 'assistant_memory_write', { title: '团队书签', summary: 'teamseed', body: 'team内容' })
    const index = await readFile(join(content, 'memories', `${teamMemory.id}.md`), 'utf8')
    assert.match(index, /scope: team:demo/)
    const teamIndex = (await h.ctx.core.segments.preview('numeric')).opening.find(entry => entry.name === 'memory-index').text
    assert.match(teamIndex, new RegExp(teamMemory.id))
    assert.doesNotMatch(teamIndex, /全局书签/)
    const notes = await call('numeric', 'assistant_note_write', { action: 'add', body: '团队便签独有' })
    assert.equal(notes.book, 'team-demo-numeric')
    assert.match((await call('numeric', 'assistant_notes_search', { query: '便签', book: 'hub' })).error, /只能看自己的便签/)
    const hubRead = await call('main', 'assistant_notes_search', { query: '团队便签独有', book: 'team-demo-numeric' })
    assert.ok(JSON.stringify(hubRead).includes('团队便签独有'), '中枢能读 team 的本子')
    assert.equal((await call('main', 'assistant_note_write', { action: 'add', body: '中枢便签' })).book, 'hub')
})

test('team 经历搜索只返回同一 team 会话，不返回中枢会话', async (t) => {
    const { h, call } = await setup(t)
    const source = h.ctx.experience.registerSource({ id: 'team-visibility-test', label: '合成经历', category: 'dsh' })
    const entry = (id, thread, tie, text) => ({ id, thread, at: Date.now(), tie, role: 'user', kind: 'user', speaker: '测试者', text })
    source.append([entry('demo-entry', 'art', 1, '紫藤的样本资料'), entry('hub-entry', 'main', 2, '紫藤的中枢资料')])
    await h.ctx.search.syncNow()
    const history = await call('numeric', 'assistant_history_search', { query: '紫藤', limit: 20 })
    assert.deepEqual(history.items.map(item => item.ref), ['demo-entry'])
    const unified = await call('numeric', 'assistant_search', { query: '紫藤', sources: ['experience'], perSource: 20 })
    assert.match(unified, /^- demo-entry · /m)
    assert.doesNotMatch(unified, /hub-entry/)
})
