/**
 * 心智模块：按轮固定版本、谁能写哪一层、候选转交中枢、确认只认用户本人、新人格和候选状态一次提交。
 * 核心、会话、内容库（真的 Git）都是真的，模型是假的提供方。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as MindModule from '../mind/index.js'
import { createUserMessage, makeHarness, ROUTE, SessionId, textReply, waitFor } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })

async function setup(t, config = {}, coreConfig) {
    const h = await makeHarness(t, { coreConfig })
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    await writeFile(join(content, 'personality.md'), '我是人格第一版。\n')
    await writeFile(join(content, 'long-term-cognition.md'), '认知第一版。\n')
    const fiber = await h.ctx.plugin(MindModule, config)
    t.after(() => fiber.dispose())
    const agents = {}
    for (const id of ['main', 'work', 'idle']) agents[id] = await h.createSession(id)
    await h.ctx.core.sessions.setHub('main', { by: BY })
    await h.ctx.core.sessions.assign('work', 'worker', { by: BY })
    await h.ctx.core.sessions.assign('idle', 'background', { by: BY })
    const turn = async (id, text) => {
        const before = (await h.turnEnds(id)).length
        agents[id].followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', principal: { kind: 'owner' } } }))
        await waitFor(async () => (await h.turnEnds(id)).length === before + 1, `${id} 这一轮`)
    }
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
    const systemPrompt = () => h.adapter.requests.at(-1).messages
        .filter(message => message.role === 'system')
        .flatMap(message => message.content.map(block => block.text)).join('\n\n')
    return { h, content, agents, turn, call, systemPrompt }
}

test('按轮固定版本：写入从下一轮生效；记下的那一轮的版本查得到', async (t) => {
    const { h, content, turn, call, systemPrompt } = await setup(t)
    await turn('main', '你好')
    assert.ok(systemPrompt().includes('我是人格第一版。') && systemPrompt().includes('认知第一版。'))
    const read = await call('main', 'assistant_mind_read', { part: 'personality' })
    const written = await call('main', 'assistant_persona_update', { text: '我是人格第二版。', baseHash: read.hash, kind: 'daily', summary: '换一版' })
    assert.equal(written.published, true)
    assert.equal(await readFile(join(content, 'personality.md'), 'utf8'), '我是人格第二版。\n')
    await turn('main', '再来')
    assert.ok(systemPrompt().includes('我是人格第二版。') && !systemPrompt().includes('我是人格第一版。'))
    const firstTurn = (await h.events('main')).find(event => event.type === 'turn/start')
    const pinned = await h.ctx.mind.snapshot('main', { turn: firstTurn.seq })
    assert.match(pinned.persona, /第一版/, '第一轮绑定的还是第一版')
    const stale = await call('main', 'assistant_persona_update', { text: '第三版', baseHash: read.hash, kind: 'daily', summary: '用旧哈希' })
    assert.match(stale.error, /已经变了[\s\S]*我是人格第二版/, '基于旧版本改不了，并带回当前内容')
})

test('中枢与团队成员心智按最终落盘全文提示，并按写权限分派巡检归属', async t => {
    const hubParts = [
        ['personality', 'assistant_persona_update', 'mind.personality', 'personality.md'],
        ['cognition', 'assistant_cognition_update', 'mind.cognition', 'long-term-cognition.md'],
        ['standing', 'assistant_standing_update', 'mind.standing', 'standing-memory.md'],
        ['between_us', 'assistant_between_us_update', 'mind.between', 'between-us.md'],
    ]
    const teamParts = [
        ['personality', 'assistant_persona_update', 'team.role.persona', 'teams/sample/writer/persona.md'],
        ['cognition', 'assistant_cognition_update', 'team.role.cognition', 'teams/sample/writer/cognition.md'],
        ['standing', 'assistant_standing_update', 'team.role.standing', 'teams/sample/writer/standing.md'],
    ]
    const limits = Object.fromEntries([...hubParts, ...teamParts].map(([, , category]) => [category, 2]))
    limits['team.common'] = 2
    const { h, content, call, turn } = await setup(t, {}, { sizeLimits: { limits } })
    await h.ctx.core.sessions.assign('work', 'team', { team: 'sample', member: 'writer', by: BY })
    const memberMind = 'team:sample:writer'
    for (const parts of [hubParts, teamParts]) {
        for (const [part, tool, category, path] of parts) {
            const target = parts === teamParts ? { mind: memberMind } : {}
            const args = { ...target, summary: '验证篇幅', ...(part === 'personality' ? { kind: 'daily' } : {}) }
            const current = await call('main', 'assistant_mind_read', { ...target, part })
            const atLimit = await call('main', tool, { ...args, text: '𠮷', baseHash: current.hash ?? '' })
            assert.ok(atLimit.hash, atLimit.error)
            assert.equal(atLimit.note, undefined)
            const result = await call('main', tool, { ...args, text: '𠮷𠮷', baseHash: atLimit.hash })
            assert.match(result.note, /上限 2 字（现在 3 字）/)
            assert.ok(result.note.includes(h.ctx.core.sizeLimits.limitOf(category).guidance))
            assert.equal(await readFile(join(content, path), 'utf8'), '𠮷𠮷\n')
        }
    }

    for (const folder of ['_common', '_templates', 'sample']) {
        const directory = join(content, 'teams', folder)
        await mkdir(directory, { recursive: true })
        await writeFile(join(directory, 'common.md'), '超过上限\n')
    }
    const scan = await h.ctx.core.sizeLimits.scan()
    const ownerOf = path => scan.exceeded.find(item => item.path === join(content, path))?.ownerSessionId
    for (const [, , , path] of hubParts) assert.equal(ownerOf(path), 'main')
    assert.equal(ownerOf('teams/sample/writer/persona.md'), 'main')
    assert.equal(ownerOf('teams/sample/writer/cognition.md'), 'work')
    assert.equal(ownerOf('teams/sample/writer/standing.md'), 'work')
    assert.equal(ownerOf('teams/_common/common.md'), 'main')
    assert.equal(ownerOf('teams/sample/common.md'), null)
    assert.equal(ownerOf('teams/_templates/common.md'), undefined)

    const persona = await call('main', 'assistant_mind_read', { part: 'personality' })
    const proposed = await call('main', 'assistant_persona_update', {
        text: '🙂🙂', baseHash: persona.hash, kind: 'stable', summary: '验证确认后计数',
    })
    await turn('main', proposed.confirmPhrase)
    const confirmed = await call('main', 'assistant_persona_decide', { candidate: proposed.candidate, decision: 'confirm' })
    assert.equal(confirmed.state, 'confirmed')
    assert.match(confirmed.note, /上限 2 字（现在 3 字）/)
    assert.equal(await readFile(join(content, 'personality.md'), 'utf8'), '🙂🙂\n')
})

test('子会话第一轮沿用父会话正在跑的那一轮的版本：按会话头里的父会话找，不看文件现在是什么', async (t) => {
    const { h, content, agents, systemPrompt } = await setup(t)
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.adapter.scripts.push(async function* () { await gate; yield* textReply('ok') })
    const before = h.adapter.requests.length
    agents.main.followup(createUserMessage({ content: [{ type: 'text', text: '派个子会话' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(() => h.adapter.requests.length === before + 1, 'main 这一轮已组装好、停在模型请求')
    try {
        await writeFile(join(content, 'personality.md'), '我是人格第二版。\n')
        const child = await h.ctx.agents.create({ sessionId: SessionId('sample-child'), meta: { cwd: h.workDirectory, agentPreset: 'plain-preset', origin: 'subagent', parentSession: 'main' }, agentOptions: { ...ROUTE }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
        t.after(() => child.dispose())
        child.agent.followup(createUserMessage({ content: [{ type: 'text', text: '子会话的任务' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
        await waitFor(async () => (await h.turnEnds('sample-child')).length === 1, 'sample-child 第一轮')
        assert.equal(h.adapter.requests.length, before + 2, '子会话这一轮发出了请求')
        assert.ok(systemPrompt().includes('我是人格第一版。') && !systemPrompt().includes('我是人格第二版。'), '子会话拿的是 main 这一轮绑定的第一版')
    } finally {
        release()
    }
    await waitFor(async () => (await h.turnEnds('main')).length === 1, 'main 这一轮')
})

test('谁能写：工作会话看不到写人格、认知的工具；后台思考只能提候选，由心智模块转交中枢', async (t) => {
    const { h, call } = await setup(t)
    const workTools = await call('work', null)
    assert.ok(workTools.includes('assistant_mind_read'))
    for (const name of ['assistant_persona_update', 'assistant_cognition_update', 'assistant_persona_decide']) assert.ok(!workTools.includes(name), `工作会话不该有 ${name}`)
    const idleTools = await call('idle', null)
    assert.ok(idleTools.includes('assistant_persona_update') && idleTools.includes('assistant_cognition_update') && !idleTools.includes('assistant_persona_decide'))

    const read = await call('idle', 'assistant_mind_read', { part: 'personality' })
    assert.match((await call('idle', 'assistant_persona_update', { text: '新的', baseHash: read.hash, kind: 'daily', summary: '试试' })).error, /只能用 kind "stable" 提候选/)
    const proposed = await call('idle', 'assistant_persona_update', { text: '更沉稳的人格。', baseHash: read.hash, kind: 'stable', summary: '性格更沉稳' })
    assert.equal(proposed.published, false)
    // 排进中枢的下一轮，不叫醒它：后台思考的提议不打断中枢手头的事。
    const inbox = async () => (await h.events('main')).flatMap(event => (event.type === 'agent/inbox/spliced' ? event.data?.inserted ?? [] : []))
    await waitFor(async () => (await inbox()).some(message => message.source?.kind === MindModule.CANDIDATE_SOURCE), '转交到中枢')
    const handed = (await inbox()).find(message => message.source?.kind === MindModule.CANDIDATE_SOURCE)
    assert.match(JSON.stringify(handed.content), new RegExp(`会话 idle提出了一个人格的稳定变化候选 ${proposed.candidate}`))
    assert.deepEqual(handed.source.speaker, { kind: 'program', plugin: MindModule.name })
    const cognition = await call('idle', 'assistant_mind_read', { part: 'cognition' })
    assert.ok((await call('idle', 'assistant_cognition_update', { text: '后台整理过的认知。', baseHash: cognition.hash, summary: '整理' })).commit !== undefined)
})

test('值班读取共享心智，专属开头段在文件缺失或为空时静默跳过', async (t) => {
    const { h, content, call } = await setup(t, {}, { duty: { enabled: true } })
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    await h.ctx.core.sessions.setDuty('work', { by: BY })
    const opening = id => h.ctx.core.segments.open(`duty-opening-${id}`, id)
    const dutySegment = async id => (await opening(id)).find(entry => entry.name === 'duty')

    assert.equal(await dutySegment('work'), undefined)
    await writeFile(join(content, '值班.md'), ' \n')
    assert.equal(await dutySegment('work'), undefined)
    assert.deepEqual(reports.filter(item => item.kind === 'mind/file-missing'), [])
    await writeFile(join(content, '值班.md'), '值班交接内容\n')
    assert.equal((await dutySegment('work')).text, '值班交接内容')
    assert.equal(await dutySegment('main'), undefined)
    await writeFile(join(content, '值班.md'), '更新后的交接内容\n')
    assert.deepEqual(await h.ctx.core.segments.changes('duty-opening-work', 'work'), ['（duty已更新）'])
    await writeFile(join(content, '值班.md'), '')
    assert.deepEqual(await h.ctx.core.segments.changes('duty-opening-work', 'work'), [])

    const mindTools = (await call('work', null)).filter(name => MindModule.MIND_TOOLS.includes(name))
    assert.deepEqual(mindTools, ['assistant_mind_read'])
    assert.match((await call('work', 'assistant_mind_read', { part: 'personality' })).text, /人格第一版/)
})

test('自己的时间共享中枢心智，可以更新事实与提人格候选', async (t) => {
    const { h, call } = await setup(t)
    await h.createSession('personal')
    await h.ctx.core.sessions.assign('personal', 'own-time', { by: BY })
    const tools = await call('personal', null)
    for (const name of MindModule.MIND_TOOLS) assert.equal(tools.includes(name), name !== 'assistant_persona_decide', name)
    const persona = await call('personal', 'assistant_mind_read', { part: 'personality' })
    assert.equal(persona.text, '我是人格第一版。\n')
    const update = { text: '人格候选。', baseHash: persona.hash, summary: '调整表达' }
    assert.match((await call('personal', 'assistant_persona_update', { ...update, kind: 'daily' })).error, /只能用 kind "stable" 提候选/)
    const candidate = await call('personal', 'assistant_persona_update', { ...update, kind: 'stable' })
    assert.equal(candidate.published, false)
    assert.equal((await call('main', 'assistant_mind_read', { part: 'personality' })).text, persona.text)

    const updates = [
        ['cognition', 'assistant_cognition_update', '自己的时间更新的认知。'],
        ['standing', 'assistant_standing_update', '自己的时间记下的事实。'],
        ['between_us', 'assistant_between_us_update', '一起度过的片刻。'],
    ]
    for (const [part, tool, text] of updates) {
        const { hash } = await call('personal', 'assistant_mind_read', { part })
        assert.ok((await call('personal', tool, { text, baseHash: hash ?? '', summary: '更新' })).hash)
        assert.equal((await call('main', 'assistant_mind_read', { part })).text, `${text}\n`)
    }
    const opening = await h.ctx.core.segments.open('own-time-opening', 'personal')
    const mind = opening.find(entry => entry.name === MindModule.SEGMENT).text
    for (const text of [persona.text.trim(), updates[0][2], updates[1][2]]) assert.ok(mind.includes(text))
    assert.equal(opening.find(entry => entry.name === MindModule.BETWEEN_SEGMENT).text, updates[2][2])
})

test('确认人格只认用户本人：转交来的口令不算；本人回复以后新人格和候选状态一次提交；人格先变了候选作废', async (t) => {
    const { h, content, turn, call } = await setup(t)
    const read = await call('main', 'assistant_mind_read', { part: 'personality' })
    const proposed = await call('main', 'assistant_persona_update', { text: '确认后的人格。', baseHash: read.hash, kind: 'stable', summary: '大改' })
    const code = proposed.candidate
    assert.equal(proposed.confirmPhrase, `确认人格 ${code}`)
    assert.deepEqual((await call('main', 'assistant_mind_read', { part: 'candidates' })).pending.map(item => item.candidate), [code])

    await h.ctx.core.deliver('main', { key: 'relay', text: `确认人格 ${code}`, source: { kind: 'assistant-session' }, speaker: { kind: 'session', sessionId: 'work' } })
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '转交的那一轮')
    assert.match((await call('main', 'assistant_persona_decide', { candidate: code, decision: 'confirm' })).error, /不是用户本人发的/)

    await turn('main', `确认人格 ${code.toLowerCase()}`)
    const before = execFileSync('git', ['-C', content, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()
    const decided = await call('main', 'assistant_persona_decide', { candidate: code, decision: 'confirm' })
    assert.equal(decided.state, 'confirmed')
    assert.equal(await readFile(join(content, 'personality.md'), 'utf8'), '确认后的人格。\n')
    assert.match(await readFile(join(content, 'candidates', `${code}.md`), 'utf8'), /^state: confirmed$/m)
    const after = execFileSync('git', ['-C', content, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()
    assert.equal(Number(after) - Number(before), 1, '新人格和候选状态是一次提交')

    const again = await call('main', 'assistant_mind_read', { part: 'personality' })
    const second = await call('main', 'assistant_persona_update', { text: '再改。', baseHash: again.hash, kind: 'stable', summary: '再改' })
    await call('main', 'assistant_persona_update', { text: '日常小改。', baseHash: again.hash, kind: 'daily', summary: '小改' })
    await turn('main', `确认人格 ${second.candidate}`)
    assert.match((await call('main', 'assistant_persona_decide', { candidate: second.candidate, decision: 'confirm' })).error, /已被修改，候选 .* 作废/)
    assert.match(await readFile(join(content, 'candidates', `${second.candidate}.md`), 'utf8'), /^state: stale$/m)
})

test('别的执行方（Claude Code）开对话时心智段在开头；别处改了认知，下一轮只收到一句"已由别处更新"；自己改的不提', async (t) => {
    const { h, call } = await setup(t)
    const opening = await h.ctx.core.segments.open('cc-conv', 'main')
    const mind = opening.find(entry => entry.name === MindModule.SEGMENT)
    assert.ok(mind.text.includes('我是人格第一版。') && mind.text.includes('认知第一版。'))
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'main'), [], '没变不提')

    const cognition = await call('idle', 'assistant_mind_read', { part: 'cognition' })
    await call('idle', 'assistant_cognition_update', { text: '后台改过的认知。', baseHash: cognition.hash, summary: '后台整理' })
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'main'), ['人格、长期认知或常驻记忆已由别处更新；需要时用 `assistant_mind_read` 读最新版本。'])

    const mine = await call('main', 'assistant_mind_read', { part: 'cognition' })
    await call('main', 'assistant_cognition_update', { text: '中枢自己改的认知。', baseHash: mine.hash, summary: '自己整理' })
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'main'), [], '经端点、声明了 writesSegments 的工具，自己改的不提')
})

test('人格文件不存在按空处理，报一次写明是哪个文件；文件有了以后再没了再报', async (t) => {
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    await writeFile(join(content, 'long-term-cognition.md'), '认知。\n')
    const fiber = await h.ctx.plugin(MindModule, { personaFile: '配错的/人格.md' })
    t.after(() => fiber.dispose())
    const missing = () => reports.filter(entry => entry.kind === 'mind/file-missing')
    assert.deepEqual(await h.ctx.mind.read('persona'), { text: '', hash: null })
    await h.ctx.mind.read('persona')
    assert.equal(missing().length, 1, '只报一次')
    assert.match(missing()[0].text, /人格文件 配错的\/人格.md 不存在，按空处理/)
    await mkdir(join(content, '配错的'), { recursive: true })
    await writeFile(join(content, '配错的', '人格.md'), '有了。\n')
    assert.equal((await h.ctx.mind.read('persona')).text, '有了。\n')
    const { rm } = await import('node:fs/promises')
    await rm(join(content, '配错的', '人格.md'))
    await h.ctx.mind.read('persona')
    assert.equal(missing().length, 2, '有了以后再没了再报')
})

test('常驻记忆是可选的一层：没有文件按空、不报异常；中枢写了从下一轮生效，放在长期认知后面，这一轮还是原来的版本', async (t) => {
    const { h, content, turn, call, systemPrompt } = await setup(t)
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    await turn('main', '你好')
    assert.deepEqual(reports.filter(item => item.kind === 'mind/file-missing'), [])
    const empty = await call('main', 'assistant_mind_read', { part: 'standing' })
    assert.deepEqual(empty, { file: 'standing-memory.md', hash: null, text: '' })

    const written = await call('main', 'assistant_standing_update', { text: '事实第一版。', baseHash: '', summary: '开始记' })
    assert.ok(written.commit !== undefined)
    assert.equal(await readFile(join(content, 'standing-memory.md'), 'utf8'), '事实第一版。\n')
    const firstTurn = (await h.events('main')).find(event => event.type === 'turn/start')
    assert.equal((await h.ctx.mind.snapshot('main', { turn: firstTurn.seq })).standing, '', '已经绑定的那一轮不变')

    await turn('main', '再来')
    const request = systemPrompt()
    assert.ok(request.includes('事实第一版。'))
    assert.ok(request.indexOf('认知第一版。') < request.indexOf('事实第一版。'), '在长期认知之后')
    const read = await call('main', 'assistant_mind_read', { part: 'standing' })
    assert.equal(read.text, '事实第一版。\n')
    const stale = await call('main', 'assistant_standing_update', { text: '第二版。', baseHash: '', summary: '用旧哈希' })
    assert.match(stale.error, /常驻记忆在你读取以后已经变了[\s\S]*事实第一版/)
})

test('谁能写常驻记忆：中枢和后台思考写，不走候选；工作会话只读；外部调用方只读', async (t) => {
    const { call } = await setup(t)
    const workTools = await call('work', null)
    assert.ok(workTools.includes('assistant_mind_read') && !workTools.includes('assistant_standing_update'))
    assert.ok((await call('idle', null)).includes('assistant_standing_update'))
    const read = await call('idle', 'assistant_mind_read', { part: 'standing' })
    const written = await call('idle', 'assistant_standing_update', { text: '后台记的事实。', baseHash: read.hash ?? '', summary: '补一条' })
    assert.equal(written.candidate, undefined, '改了就是事实变了，不走候选')
    assert.equal((await call('work', 'assistant_mind_read', { part: 'standing' })).text, '后台记的事实。\n')
    assert.equal(MindModule.permissions({ kind: 'external', name: 'cli', readOnly: false }).standing, false)
    assert.equal(MindModule.permissions({ kind: 'external', name: 'cli', readOnly: false }).read, true)
    assert.equal(MindModule.permissions({ kind: 'session', role: 'worker' }).standing, false)
    assert.equal(MindModule.permissions({ kind: 'session', role: 'hub' }).standing, true)
})

test('常驻记忆默认上限为 9000 字，超限保留全文并提示', async (t) => {
    const { content, call } = await setup(t)
    const long = '事'.repeat(9000)
    const over = await call('main', 'assistant_standing_update', { text: long, baseHash: '', summary: '很长' })
    assert.match(over.note, /超出篇幅上限 9000 字（现在 9001 字），已写入/)
    assert.equal(await readFile(join(content, 'standing-memory.md'), 'utf8'), `${long}\n`)
    const read = await call('main', 'assistant_mind_read', { part: 'standing' })
    assert.equal((await call('main', 'assistant_standing_update', { text: '事'.repeat(8999), baseHash: read.hash, summary: '压回去' })).note, undefined)
})

test('别处改了常驻记忆：别的执行方下一轮只收到一句；开新对话（交接、切模型）带上最新的；自己改的不提', async (t) => {
    const { h, call } = await setup(t)
    await h.ctx.core.segments.open('cc-conv', 'main')
    await call('idle', 'assistant_standing_update', { text: '后台记的事实。', baseHash: '', summary: '补一条' })
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'main'), ['人格、长期认知或常驻记忆已由别处更新；需要时用 `assistant_mind_read` 读最新版本。'])
    const read = await call('main', 'assistant_mind_read', { part: 'standing' })
    await call('main', 'assistant_standing_update', { text: '中枢改的事实。', baseHash: read.hash, summary: '自己改' })
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv', 'main'), [], '自己改的不提')
    const opening = await h.ctx.core.segments.open('cc-conv-2', 'main')
    assert.ok(opening.find(entry => entry.name === MindModule.SEGMENT).text.includes('中枢改的事实。'))
})

test('存储里没有常驻记忆字段的旧版本照常读：绑定它的那一轮常驻记忆是空的', async (t) => {
    const { h, content, turn, call } = await setup(t)
    await writeFile(join(content, 'personality.md'), '旧版本的人格。\n')
    await turn('main', '第一轮')
    const firstTurn = (await h.events('main')).find(event => event.type === 'turn/start')
    const old = await h.ctx.mind.snapshot('main', { turn: firstTurn.seq })
    assert.equal(old.standing, '')
    await call('main', 'assistant_standing_update', { text: '有了事实。', baseHash: '', summary: '开始记' })
    await turn('main', '第二轮')
    const second = (await h.events('main')).filter(event => event.type === 'turn/start').at(-1)
    const now = await h.ctx.mind.snapshot('main', { turn: second.seq })
    assert.equal(now.standing, '有了事实。\n')
    assert.notEqual(now.versionId, old.versionId)
    assert.equal(now.persona, old.persona, '另外两份没变')
})

test('长期认知用 edits 改一句：不给 baseHash，写进去，别的段落一个字没变', async (t) => {
    const { content, call } = await setup(t)
    const read = await call('main', 'assistant_mind_read', { part: 'cognition' })
    await call('main', 'assistant_cognition_update', { text: '第一段：甲。\n\n第二段：乙。\n\n第三段：丙。\n', baseHash: read.hash, summary: '写三段' })
    const written = await call('main', 'assistant_cognition_update', { summary: '改一句话', edits: [{ old: '乙。', new: '丁。' }] })
    assert.ok(written.hash && written.commit !== undefined, '写进去并返回新 hash')
    assert.equal(await readFile(join(content, 'long-term-cognition.md'), 'utf8'), '第一段：甲。\n\n第二段：丁。\n\n第三段：丙。\n')
    const after = await call('main', 'assistant_mind_read', { part: 'cognition' })
    assert.equal(after.hash, written.hash)
})

test('edits 里有一条对不上：报第几条、带当前全文，文件一个字没变', async (t) => {
    const { content, call } = await setup(t)
    const read = await call('main', 'assistant_mind_read', { part: 'cognition' })
    await call('main', 'assistant_cognition_update', { text: '甲句。\n乙句。\n', baseHash: read.hash, summary: '写两句' })
    const before = await readFile(join(content, 'long-term-cognition.md'), 'utf8')
    const failed = await call('main', 'assistant_cognition_update', { summary: '改一句', edits: [{ old: '甲句。', new: '甲改。' }, { old: '不存在的句子。', new: 'x' }] })
    assert.match(failed.error, /第 2 条/)
    assert.match(failed.error, /乙句。/, '错误里带着当前全文')
    assert.equal(await readFile(join(content, 'long-term-cognition.md'), 'utf8'), before, '文件一个字没变')
})

test('人格 kind stable 用 edits：候选里存的是展开后的完整全文', async (t) => {
    const { content, call } = await setup(t)
    const read = await call('main', 'assistant_mind_read', { part: 'personality' })
    await call('main', 'assistant_persona_update', { text: '第一段：甲。\n\n第二段：乙。\n', baseHash: read.hash, kind: 'daily', summary: '写两段' })
    const proposed = await call('main', 'assistant_persona_update', { kind: 'stable', summary: '改一句', edits: [{ old: '乙。', new: '丙。' }] })
    assert.equal(proposed.published, false)
    const candidate = await readFile(join(content, 'candidates', `${proposed.candidate}.md`), 'utf8')
    assert.match(candidate, /第一段：甲。/)
    assert.match(candidate, /第二段：丙。/)
    assert.doesNotMatch(candidate, /第二段：乙。/)
})

test('常驻记忆文件还不存在时用 edits：报找不到，不创建文件', async (t) => {
    const { content, call } = await setup(t)
    const failed = await call('main', 'assistant_standing_update', { summary: '改', edits: [{ old: '某句。', new: '改。' }] })
    assert.match(failed.error, /找不到/)
    await assert.rejects(readFile(join(content, 'standing-memory.md'), 'utf8'), /ENOENT|no such file/)
})

test('心智更新拒收正文、摘要和替换片段中的非法控制字符，CRLF 文件照常编辑', async (t) => {
    const { h, content, call } = await setup(t)
    for (const [tool, part, file, extra] of [
        ['assistant_cognition_update', 'cognition', 'long-term-cognition.md', {}],
        ['assistant_standing_update', 'standing', 'standing-memory.md', {}],
        ['assistant_persona_update', 'personality', 'personality.md', { kind: 'stable' }],
        ['assistant_between_us_update', 'between_us', 'between-us.md', {}],
    ]) {
        const path = join(content, file)
        const before = '原句。\r\n第二行。\r\n'
        await writeFile(path, before)
        const { hash } = await call('main', 'assistant_mind_read', { part })
        assert.ok(hash, part)
        for (const [args, code] of [
            [{ text: '新正文\r路径' }, '000D'],
            [{ summary: '改写\v', text: '新正文' }, '000B'],
            [{ edits: [{ old: '原句。', new: '路径\u0082' }] }, '0082'],
        ]) {
            const rejected = await call('main', tool, { baseHash: hash, summary: '改写', ...extra, ...args })
            assert.ok(rejected.error?.includes('U+' + code + '（疑似反斜杠路径被当成转义，路径请改用正斜杠）'), rejected.error ?? tool)
            assert.equal(await readFile(path, 'utf8'), before)
        }
        assert.deepEqual(await h.ctx.core.content.list('candidates'), [])
        const edited = await call('main', tool, {
            summary: '改一句', ...part === 'personality' ? { kind: 'daily' } : {},
            edits: [{ old: '原句。\n第二行。', new: '改句。\r\n第二行。' }],
        })
        assert.ok(edited.hash, edited.error ?? tool)
        assert.equal(await readFile(path, 'utf8'), before.replace('原句。', '改句。'))
    }
})
