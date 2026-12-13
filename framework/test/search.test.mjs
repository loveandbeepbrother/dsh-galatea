/** 检索底座接真模块：真的核心、真的工具端点、真的记忆和经历、真的 worker。向量是假的。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as ExperienceModule from '../experience/index.js'
import * as MemoryModule from '../memory/index.js'
import * as SearchModule from '../search/index.js'
import { makeHarness, waitFor } from './harness.mjs'
import { createEmbedder } from '../embedder/index.js'
import { aggregateError } from './error-fixture.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })
const T0 = Date.parse('2026-11-05T10:00:00+08:00')
const entry = (id, thread, minute, role, kind, text) => ({ id, thread, at: T0 + minute * 60_000, tie: minute, role, kind, text })

async function setup(t, { embed, documents = [], coreConfig } = {}) {
    const h = await makeHarness(t, { controller: true, coreConfig })
    const dir = await mkdtemp(join(tmpdir(), 'search-'))
    const fibers = []
    t.after(async () => {
        for (const fiber of fibers) await fiber.dispose()
        await new Promise(resolve => setTimeout(resolve, 50))
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    if (embed !== undefined) {
        fibers.push(await h.ctx.plugin({
            name: 'test-embedder',
            apply: ctx => ctx.provide('embedder', { id: 'fake', model: 'fake', dimensions: 2, embed }),
        }))
    }
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    const novel = join(h.workDirectory, 'novel')
    await mkdir(novel, { recursive: true })
    const book = await h.ctx.workspaceRegistry.create(novel, '小说')
    for (const [id, cwd] of [['main', content], ['writer', novel], ['stranger', content]]) await h.createSession(id, { cwd })
    await h.ctx.core.sessions.setHub('main', { by: BY })
    await h.ctx.core.sessions.assign('writer', 'worker', { by: BY })
    await h.ctx.core.sessions.assign('stranger', 'worker', { by: BY })
    fibers.push(await h.ctx.plugin(ExperienceModule, { archiveFile: join(dir, 'experience.sqlite') }))
    fibers.push(await h.ctx.plugin(MemoryModule, {}))
    fibers.push(await h.ctx.plugin({
        name: 'search-under-test',
        inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(dir, 'search.sqlite'), documents, exclude: ['私人草稿'] }), { autoStart: false }),
    }))
    const endpoints = {}
    const call = async (id, name, args) => {
        endpoints[id] ??= await h.ctx.core.toolEndpoint.open(id)
        const response = await fetch(endpoints[id].url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoints[id].token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const body = JSON.parse(await response.text())
        if (body.error !== undefined) return { error: body.error.message }
        const text = body.result.content[0].text
        // 统一搜索给一条一行的文字，不是 JSON。
        if (name === 'assistant_search') return body.result.isError ? { error: text } : text
        return body.result.isError ? { error: text } : JSON.parse(text)
    }
    return { h, dir, call, book }
}

/** 统一搜索的文字拆成组：`{ label, hint, items: [{ ref, line }] }`，末几行是查过什么、降级说明。 */
function parseSearch(text) {
    const lines = text.split('\n')
    const groups = []
    let current = null
    for (const line of lines.slice(1)) {
        const head = /^【([^】]+)】(.*)$/.exec(line)
        if (head !== null) {
            current = { label: head[1], hint: head[2], items: [] }
            groups.push(current)
        } else if (line.startsWith('- ') && current !== null) {
            current.items.push({ ref: /^- (\S+) · /.exec(line)?.[1], line })
        }
    }
    const after = lines.slice(1).findIndex(line => line.startsWith('【'))
    const from = after === -1 ? 1 : after + 1
    const tail = lines.slice(from).filter(line => !line.startsWith('- ') && !line.startsWith('【'))
    return { query: lines[0].replace(/^搜：/, ''), lines, groups, tail }
}

const groupOf = (text, label) => parseSearch(text).groups.find(group => group.label === label)

test('统一入口：经历、记忆、便签、文档、工具轨迹一起搜，按来源分组，写明怎么读；七个词也不返回 0 条；系统条目不进', async (t) => {
    const docs = await mkdtemp(join(tmpdir(), 'search-docs-'))
    t.after(() => rm(docs, { recursive: true, force: true }))
    await mkdir(join(docs, '私人草稿'), { recursive: true })
    await writeFile(join(docs, '规划.md'), '# 花园改造计划\n周末直接做的事\n')
    await writeFile(join(docs, '私人草稿', '一.md'), '# 花园改造计划\n不该读\n')
    const { h, call } = await setup(t, { documents: [{ path: docs, label: '笔记' }] })
    const source = h.ctx.experience.registerSource({ id: 'test-search', label: '来源', category: 'dsh' })
    source.append([
        entry('e1', 'main', 1, 'user', '用户·桌面', '花园改造具体先做什么'),
        entry('e2', 'main', 2, 'system', '来处不明', '花园改造 这是注入的提醒'),
    ], { ops: [{ id: 'op1', thread: 'main', at: T0 + 180_000, tie: 3, tool: 'Grep', detail: '花园改造 令牌 FakeToken0Example1Fake2Token3x' }] })
    await call('main', 'assistant_memory_write', { title: '花园改造的方向', summary: '先做检索', body: '正文' })
    await call('main', 'assistant_note_write', { action: 'add', body: '花园改造的便签' })
    await h.ctx.search.syncNow()

    const found = await call('main', 'assistant_search', { query: '花园改造 计划 下一步 周末 待办 花盆分区 改造方向' })
    assert.deepEqual(parseSearch(found).groups.map(group => group.label).sort(), ['便签', '工具轨迹', '文档', '经历', '记忆'].sort(), '一条一行、按来源分组')
    assert.equal(parseSearch(found).query, '花园改造 计划 下一步 周末 待办 花盆分区 改造方向')
    const of = name => groupOf(found, name)
    assert.equal(of('经历').items.length, 1, '系统条目不进')
    assert.match(of('经历').hint, /读原文：assistant_history_read，ref 填各条开头的编号/)
    assert.match(of('记忆').hint, /读原文：assistant_memory_read，id 填各条开头的编号/)
    assert.match(of('便签').hint, /读原文：assistant_notes_read，book 和 noteId 填各条末尾的便签本和编号/)
    assert.match(of('文档').hint, /读原文：Read，file 和 line 填各条末尾的文件路径和行号/)
    assert.equal(of('文档').items.length, 1, '私人草稿没进')
    assert.match(of('文档').items[0].line, /规划\.md，第 1 行）$/)
    assert.doesNotMatch(found, /FakeToken0Example1Fake2Token3x/, '令牌不出来')
    assert.match(parseSearch(found).tail[0], /^查过：只有关键词（没有向量提供方）$/)
    assert.equal(parseSearch(found).tail[1], '这次只走了关键词（没有向量提供方）：意思相近、字面不同的找不到', '有结果也写明降级')

    const only = await call('main', 'assistant_search', { query: '花园', sources: ['memory'] })
    assert.deepEqual(parseSearch(only).groups.map(group => group.label), ['记忆'])
    const nothing = await call('main', 'assistant_search', { query: '绝对没有这个说法zzqq' })
    assert.deepEqual(parseSearch(nothing).groups, [])
    assert.match(parseSearch(nothing).tail.at(-1), /^没搜到不代表没有：这次只走了关键词/)
    assert.equal(parseSearch(nothing).tail.at(-1), '没搜到不代表没有：这次只走了关键词（没有向量提供方）：意思相近、字面不同的找不到')
})

test('可见范围：项目会话只看本项目的经历和记忆、自己的便签；中枢的文档看不到，共用的看得到', async (t) => {
    const docs = await mkdtemp(join(tmpdir(), 'search-docs-'))
    t.after(() => rm(docs, { recursive: true, force: true }))
    await writeFile(join(docs, 'hub.md'), '# 中枢文档\n共同词\n')
    const shared = await mkdtemp(join(tmpdir(), 'search-shared-'))
    t.after(() => rm(shared, { recursive: true, force: true }))
    await writeFile(join(shared, 'all.md'), '# 共用文档\n共同词\n')
    const { h, call } = await setup(t, {
        documents: [{ path: docs, label: '私', scope: 'hub' }, { path: shared, label: '公', scope: 'shared' }],
        coreConfig: { duty: { enabled: true } },
    })
    const source = h.ctx.experience.registerSource({ id: 'test-scope', label: '来源', category: 'dsh' })
    source.append([entry('s-main', 'main', 1, 'user', '用户', '共同词 中枢说的'), entry('s-writer', 'writer', 2, 'user', '用户', '共同词 项目里说的')], {
        ops: [{ id: 's-op', thread: 'main', at: T0 + 180_000, tie: 3, tool: 'Grep', detail: '共同词 工具轨迹' }],
    })
    await call('main', 'assistant_memory_write', { title: '共同词 全局', summary: '摘要', body: '正文' })
    await call('writer', 'assistant_memory_write', { title: '共同词 项目', summary: '摘要', body: '正文' })
    await call('main', 'assistant_note_write', { action: 'add', body: '共同词 中枢便签' })
    await call('writer', 'assistant_note_write', { action: 'add', body: '共同词 项目便签' })
    await h.ctx.search.syncNow()

    const hub = await call('main', 'assistant_search', { query: '共同词', perSource: 20 })
    const refs = (text, label) => groupOf(text, label)?.items.map(item => item.ref) ?? []
    assert.equal(refs(hub, '经历').length, 2)
    assert.equal(refs(hub, '文档').length, 2)
    assert.equal(refs(hub, '便签').length, 2)

    const worker = await call('writer', 'assistant_search', { query: '共同词', perSource: 20 })
    assert.deepEqual(refs(worker, '经历'), ['s-writer'])
    assert.equal(refs(worker, '文档').length, 1)
    assert.match(groupOf(worker, '文档').items[0].line, /all\.md/)
    assert.equal(refs(worker, '便签').length, 1)
    assert.match(groupOf(worker, '便签').items[0].line, /项目便签/)
    assert.equal(refs(worker, '记忆').length, 2, '全局和本项目记忆看得到')

    await h.ctx.core.sessions.setDuty('stranger', { by: BY })
    const duty = await call('stranger', 'assistant_search', { query: '共同词', perSource: 20 })
    for (const label of ['经历', '工具轨迹', '记忆', '便签', '文档']) {
        assert.ok(refs(hub, label).length > 0, label)
        assert.deepEqual(refs(duty, label).sort(), refs(hub, label).sort(), label)
    }
})

test('向量：两路合并；向量挂了退回关键词并写明；连续失败熔断，不再等；文档算向量，只算一次', async (t) => {
    let failing = false
    const calls = []
    const embed = async (texts) => {
        calls.push(texts)
        if (failing) throw new Error('connect ETIMEDOUT')
        return texts.map(text => Float32Array.from(/猫|喵|毛茸茸/.test(text) ? [1, 0] : [0, 1]))
    }
    const docs = await mkdtemp(join(tmpdir(), 'search-docs-'))
    t.after(() => rm(docs, { recursive: true, force: true }))
    await writeFile(join(docs, '猫.md'), '# 喵星人\n它喜欢晒太阳\n')
    const { h, call } = await setup(t, { embed, documents: [{ path: docs, label: '文档', vectors: true }] })
    await h.ctx.search.syncNow()
    const embeddedDocs = calls.flat().filter(text => text.includes('晒太阳')).length
    assert.equal(embeddedDocs, 1)
    await h.ctx.search.syncNow()
    assert.equal(calls.flat().filter(text => text.includes('晒太阳')).length, 1, '没变不重算')

    const semantic = await call('main', 'assistant_search', { query: '毛茸茸的', sources: ['documents'] })
    assert.match(parseSearch(semantic).tail[0], /^查过：关键词和语义$/)
    assert.match(groupOf(semantic, '文档').items[0].line, /喵星人/, '没有共同词，靠向量找到')
    assert.deepEqual(parseSearch(semantic).tail, ['查过：关键词和语义'], '两路都走了、有结果：不写说明')
    const none = await call('main', 'assistant_search', { query: 'zzqq 不存在的说法', sources: ['notes'] })
    assert.deepEqual(parseSearch(none).groups, [])
    assert.deepEqual(parseSearch(none).tail, ['查过：关键词和语义', '能查的都查了（没有降级），没有相关的'], '确实没有和降级分开写')

    failing = true
    const first = await call('main', 'assistant_search', { query: '晒太阳 第一次', sources: ['documents'] })
    assert.match(parseSearch(first).tail[0], /^查过：只有关键词（语义那一路没成）；原因：.*ETIMEDOUT/)
    assert.match(groupOf(first, '文档').items[0].line, /晒太阳/, '退回关键词')
    assert.match(parseSearch(first).tail[1], /^这次只走了关键词（.*ETIMEDOUT.*）：意思相近、字面不同的找不到$/, '有结果也写明降级')
    await call('main', 'assistant_search', { query: '晒太阳 第二次', sources: ['documents'] })
    const before = calls.length
    const third = await call('main', 'assistant_search', { query: '晒太阳 第三次', sources: ['documents'] })
    assert.equal(calls.length, before, '熔断了，不再调')
    assert.match(parseSearch(third).tail[0], /暂时不试/)
    assert.match(parseSearch(third).tail[1], /^这次只走了关键词（.*暂时不试.*）：意思相近、字面不同的找不到$/)
})

test('文档算向量：空 message 聚合错误按原值去重，成功后再次失败会再报', async (t) => {
    const { errors } = await aggregateError()
    const failures = errors.map(error => Object.assign(new AggregateError([error], ''), { code: error.code }))
    assert.notEqual(errors[0].address, errors[1].address)
    assert.ok(failures.every(error => error.message === ''))
    let failure = failures[0]
    let sends = 0
    const embedder = createEmbedder({
        endpoint: 'https://embed.example/v1/embeddings', model: 'development_fake', dimensions: 2, apiKey: 'k',
        send: async (_endpoint, _apiKey, body) => {
            sends++
            if (failure !== null) throw failure
            return { data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) }
        },
    })
    const docs = await mkdtemp(join(tmpdir(), 'search-docs-'))
    t.after(() => rm(docs, { recursive: true, force: true }))
    const file = join(docs, 'development-fake.md')
    await writeFile(file, '# development_fake\n编出的文档第一版\n')
    const { h, call } = await setup(t, { embed: embedder.embed, documents: [{ path: docs, label: 'development_fake', vectors: true }] })
    const reports = []
    h.ctx.core.onReport(item => { if (item.kind === 'search/document-vectors-failed') reports.push(item) })

    await h.ctx.search.syncNow()
    failure = failures[1]
    await h.ctx.search.syncNow()
    assert.equal(sends, 2, '两次对账都尝试算向量')
    assert.equal(reports.length, 1, '子错误地址不同的同一次故障只报一次')
    assert.match(reports[0].text, /ECONNREFUSED/)
    assert.equal(reports[0].data.subject, '', '去重键保留原始空 message')

    failure = null
    await h.ctx.search.syncNow()
    assert.equal(sends, 3, '成功一次清除去重键')
    await writeFile(file, '# development_fake\n编出的文档第二版\n')
    failure = failures[1]
    await h.ctx.search.syncNow()
    assert.equal(sends, 4, '文档更新后再次失败')
    assert.equal(reports.length, 2, '成功后再次失败会重新报告')
    assert.match(reports[1].text, /ECONNREFUSED/)
    failure = null // 查询向量恢复，但文档尚未重算：单独覆盖文档语义降级。
    const found = await call('main', 'assistant_search', { query: 'development_fake', sources: ['documents'] })
    assert.match(found, /文档的语义索引出错：[^\n]*ECONNREFUSED/, '检索结果保留可读描述，不使用去重键')
    const description = parseSearch(found).tail[0].split('文档的语义索引出错：')[1]
    assert.ok(description.includes('ECONNREFUSED'))
    assert.equal(parseSearch(found).tail[1], `文档的语义一路出错，文档只按关键词（${description}）`)
})

test('经历检索的关键词也走新索引：不要求每个词都出现；索引没建好时退回旧表', async (t) => {
    const { h, call } = await setup(t)
    const source = h.ctx.experience.registerSource({ id: 'test-history', label: '来源', category: 'dsh' })
    source.append([entry('h1', 'main', 1, 'user', '用户', '花园改造具体先做什么')])
    const before = await call('main', 'assistant_history_search', { query: '花园改造', context: 0 })
    assert.equal(before.items.length, 1, '索引没建好：旧表')
    await h.ctx.search.syncNow()
    const after = await call('main', 'assistant_history_search', { query: '花园改造 另一个完全不相干的词', context: 0 })
    assert.equal(after.items.length, 1, 'OR：七个词不再返回 0 条')
    assert.equal(after.items[0].ref, 'h1')
})

test('跨会话副本：同一次发送在两边各一份，折叠成一条，写明还有几份；前几名不被占满；没有关联的不靠文字猜', async (t) => {
    const { h, call } = await setup(t)
    const source = h.ctx.experience.registerSource({ id: 'test-copies', label: '来源', category: 'dsh' })
    const copy = (id, thread, minute, role, kind, text, link) => ({ ...entry(id, thread, minute, role, kind, text), ...link === undefined ? {} : { link } })
    source.append([
        ...Array.from({ length: 6 }, (_, index) => [
            copy(`sent-${index}`, 'writer', index + 1, 'out', '发给中枢', `副本内容 第 ${index} 次`, `l-${index}`),
            copy(`got-${index}`, 'main', index + 1, 'peer', '转来', `副本内容 第 ${index} 次`, `l-${index}`),
        ]).flat(),
        copy('other', 'main', 20, 'user', '用户', '副本内容 另一件事'),
        copy('same-text', 'writer', 21, 'user', '用户', '副本内容 另一件事'),
    ])
    await h.ctx.search.syncNow()
    const found = await call('main', 'assistant_search', { query: '副本内容', sources: ['experience'], perSource: 20 })
    const items = groupOf(found, '经历').items
    assert.equal(items.length, 8, '6 次发送各一条，加两条没有关联的')
    assert.equal(items.filter(item => item.line.includes('（同样内容 2 份）')).length, 6, '写明还有几份')
    assert.ok(items.some(item => item.ref === 'other') && items.some(item => item.ref === 'same-text'), '没有关联的文字一样也不折')
    const limited = await call('main', 'assistant_search', { query: '副本内容', sources: ['experience'], perSource: 3 })
    assert.equal(groupOf(limited, '经历').items.length, 3, '切条数在折叠之后')

    const history = await call('main', 'assistant_history_search', { query: '副本内容 第', context: 0, limit: 30 })
    const links = history.items.map(item => item.link).filter(Boolean)
    assert.equal(new Set(links).size, links.length, '经历检索的关键词一路也折叠')

    const worker = await call('writer', 'assistant_search', { query: '第 3 次', sources: ['experience'], perSource: 20 })
    assert.deepEqual(groupOf(worker, '经历').items.filter(item => item.ref === 'got-3'), [], '折叠不会让人看到别的时间线')
    assert.ok(groupOf(worker, '经历').items.some(item => item.ref === 'sent-3'), '看不到的那份不算，看得到的那份还在')
    assert.ok(groupOf(worker, '经历').items.every(item => !item.line.includes('同样内容')), '看不到的那份也不算进副本份数')

    const seen = await call('main', 'assistant_search', { query: '第 3 次', sources: ['experience'], perSource: 20 })
    const third = groupOf(seen, '经历').items.find(item => item.line.includes('第 3 次'))
    assert.equal(third.ref, 'sent-3', '两份都看得到：交发送方那份')
    assert.match(third.line, /（同样内容 2 份）$/)

    const received = await call('main', 'assistant_history_search', { query: '第 3 次', role: 'peer', context: 0, limit: 30 })
    assert.ok(received.items.some(item => item.ref === 'got-3'), '按角色查，查到符合角色的那一份')
})

test('副本正文不同也只算一条：能看到两份的折叠成一条，只有接收方有的通知也搜得到', async (t) => {
    const { h, call } = await setup(t)
    const source = h.ctx.experience.registerSource({ id: 'test-wrapped', label: '来源', category: 'dsh' })
    source.append([
        { ...entry('sent', 'writer', 1, 'out', '发给中枢', '第三章审完了'), link: 'w1' },
        { ...entry('got', 'main', 1, 'peer', '转来', '第三章审完了\n（回复次数已经用完）'), link: 'w1' },
    ])
    await h.ctx.search.syncNow()
    const both = await call('main', 'assistant_search', { query: '第三章审完了', sources: ['experience'], perSource: 20 })
    assert.equal(groupOf(both, '经历').items.length, 1, '看得到两份，折叠成一条')
    assert.match(groupOf(both, '经历').items[0].line, /（同样内容 2 份）$/)
    const notice = await call('main', 'assistant_search', { query: '回复次数', sources: ['experience'] })
    assert.equal(groupOf(notice, '经历').items[0].ref, 'got')
    const writer = await call('writer', 'assistant_search', { query: '回复次数', sources: ['experience'] })
    assert.deepEqual(parseSearch(writer).groups, [], '发送方的时间线没有这段话，也查不到接收方那份')
})

test('超过 12 个词的普通句子：不因为别的词更稀就丢掉目标的词，两个搜索都一样', async (t) => {
    const { h, call } = await setup(t)
    const source = h.ctx.experience.registerSource({ id: 'test-long-query', label: '来源', category: 'dsh' })
    // 句子里 13 个词各只在一条无关条目里出现一次，目标的两个词更常见（各出现 3 次）。
    const rare = Array.from({ length: 13 }, (_, index) => String.fromCodePoint(0x5000 + index * 2, 0x5001 + index * 2))
    source.append([
        entry('target', 'main', 1, 'user', '用户', '部署窗口'),
        entry('common-1', 'main', 2, 'user', '用户', '部署 别的事情'),
        entry('common-2', 'main', 3, 'user', '用户', '部署 别的事情'),
        entry('common-3', 'main', 4, 'user', '用户', '窗口 另一件事'),
        entry('common-4', 'main', 5, 'user', '用户', '窗口 另一件事'),
        ...rare.map((word, index) => entry(`rare-${index}`, 'main', 6 + index, 'user', '用户', word)),
    ])
    await h.ctx.search.syncNow()
    const query = [...rare, '部署', '窗口'].join(' ')
    const found = await call('main', 'assistant_search', { query, sources: ['experience'], perSource: 20 })
    assert.ok(groupOf(found, '经历').items.some(item => item.ref === 'target'), 'assistant_search 搜得到')
    const history = await call('main', 'assistant_history_search', { query, context: 0, limit: 30 })
    assert.ok(history.items.some(item => item.ref === 'target'), 'assistant_history_search 搜得到')
})

test('发给会话的条目和工具轨迹同编号：两边都搜得到；按来源核对条数，对不上就报；再对账不重算', async (t) => {
    const { h, call } = await setup(t)
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    const source = h.ctx.experience.registerSource({ id: 'test-same-id', label: '来源', category: 'dsh' })
    source.append([entry('shared-id', 'main', 1, 'out', '发给会话', '只有发送方一份的独有词语')], {
        ops: [{ id: 'shared-id', thread: 'main', at: T0 + 60_000, tie: 1, tool: 'assistant_session_send', detail: '轨迹里的另一个词语' }],
    })
    await h.ctx.search.syncNow()
    const sent = await call('main', 'assistant_search', { query: '独有词语', sources: ['experience'] })
    assert.equal(groupOf(sent, '经历').items[0].ref, 'shared-id', '条目没被工具轨迹盖掉')
    const operation = await call('main', 'assistant_search', { query: '轨迹里的另一个', sources: ['operations'] })
    assert.equal(groupOf(operation, '工具轨迹').items[0].ref, 'shared-id')

    await h.ctx.search.syncNow()
    const { lastSync } = h.ctx.search.stats()
    for (const name of ['experience', 'operations', 'memory', 'notes']) {
        assert.equal(lastSync[name].indexed, lastSync[name].expected, `${name} 条数对上`)
        assert.equal(lastSync[name].stale, 0, `${name} 第二轮对账不重算`)
        assert.equal(lastSync[name].removed, 0)
    }
    assert.equal(reports.filter(item => item.kind === 'search/count-mismatch').length, 0)
})

test('向量一路也按一条算：同一次发送的两份只占一个名次，和关键词命中的那份算同一条', async (t) => {
    const embed = async texts => texts.map(() => Float32Array.from([1, 0]))
    const { h, call } = await setup(t, { embed })
    const source = h.ctx.experience.registerSource({ id: 'test-vector-copies', label: '来源', category: 'dsh' })
    const copy = (id, thread, minute, role, kind, text, link) => ({ ...entry(id, thread, minute, role, kind, text), ...link === undefined ? {} : { link } })
    source.append(Array.from({ length: 5 }, (_, index) => [
        copy(`sent-${index}`, 'writer', index + 1, 'out', '发给中枢', `向量副本 第 ${index} 次`, `v-${index}`),
        copy(`got-${index}`, 'main', index + 1, 'peer', '转来', `向量副本 第 ${index} 次`, `v-${index}`),
    ]).flat())
    await h.ctx.experience.refresh()
    await h.ctx.search.syncNow()
    const nearest = h.ctx.experience.nearest(Float32Array.from([1, 0]), 'fake@2', { who: { kind: 'session', sessionId: 'main', role: 'hub' }, limit: 5 })
    assert.equal(nearest.length, 5, '5 个名次是 5 次发送，不是 2 次半')
    const found = await call('main', 'assistant_search', { query: '向量副本', sources: ['experience'], perSource: 10 })
    const items = groupOf(found, '经历').items
    assert.equal(items.length, 5)
    assert.equal(new Set(items.map(item => item.ref)).size, 5, '同一次发送只占一个名次')
})

test('写入后马上进索引；重算过的经历、删掉的记忆，对账时跟上', async (t) => {
    const { h, call } = await setup(t)
    await h.ctx.search.syncNow()
    const written = await call('main', 'assistant_memory_write', { title: '刚写的', summary: '摘要', body: '正文' })
    // 不手动同步：写入以后自己重扫。
    await waitFor(async () => groupOf(await call('main', 'assistant_search', { query: '刚写的', sources: ['memory'] }), '记忆')?.items[0]?.ref === written.id, '写入后进了索引')
    await h.ctx.memory.forget(written.id, { reason: '测试', baseHash: (await h.ctx.memory.read(written.id, { kind: 'session', sessionId: 'main', role: 'hub' })).hash }, { kind: 'session', sessionId: 'main', role: 'hub' })
    await h.ctx.search.syncNow()
    assert.deepEqual(parseSearch(await call('main', 'assistant_search', { query: '刚写的', sources: ['memory'] })).groups, [])
})

test('统一搜索的结果够用来读原文：五种来源各一条，只用结果里写的编号和别的信息，真的读回原文', async (t) => {
    const docs = await mkdtemp(join(tmpdir(), 'search-docs-'))
    t.after(() => rm(docs, { recursive: true, force: true }))
    await writeFile(join(docs, '花园.md'), '# 花园改造计划\n周末先翻土，再按花盆分区\n')
    const { h, call } = await setup(t, { documents: [{ path: docs, label: '文档' }] })
    const source = h.ctx.experience.registerSource({ id: 'test-readback', label: '会话', category: 'dsh' })
    source.append([
        entry('back-1', 'main', 1, 'user', '用户·桌面', '花园改造的具体安排：先翻土'),
        entry('back-2', 'main', 3, 'assistant', '回复', '好的，就按花园改造的清单来'),
    ], { ops: [{ id: 'op-back', thread: 'main', at: T0 + 120_000, tie: 2, tool: 'Read', detail: '被搜到的花园工具轨迹' }] })
    const memory = await call('main', 'assistant_memory_write', { title: '花园改造', summary: '花园改造先翻土', body: '花园改造的正文' })
    const note = await call('main', 'assistant_note_write', { action: 'add', body: '花园改造的便签' })
    await h.ctx.search.syncNow()

    const found = await call('main', 'assistant_search', { query: '花园改造', perSource: 20 })
    assert.deepEqual(parseSearch(found).groups.map(group => group.label).sort(), ['便签', '工具轨迹', '文档', '经历', '记忆'].sort(), '五种来源各一条')

    // 经历：编号在行首，就是 assistant_history_read 的 ref。
    const experienceItem = groupOf(found, '经历').items.find(item => item.ref === 'back-1')
    assert.ok(experienceItem !== undefined)
    const entryRead = await call('main', 'assistant_history_read', { ref: experienceItem.ref })
    assert.equal(entryRead.entries[0].ref, experienceItem.ref)
    assert.match(entryRead.entries[0].text, /花园改造的具体安排/)

    // 工具轨迹：会话 id 和时刻在行尾，就是 assistant_history_read 的 sessionId 和 at。
    const operationLine = groupOf(found, '工具轨迹').items[0].line
    const operation = /（会话 (\S+)，时刻 ([^）]+)）/.exec(operationLine)
    assert.ok(operation !== null, '会话 id 和时刻都写了')
    const operationRead = await call('main', 'assistant_history_read', { sessionId: operation[1], at: operation[2] })
    assert.ok(operationRead.entries.some(item => (item.ops ?? []).some(line => line.includes('花园工具轨迹'))), '按会话和时刻读到那条工具轨迹')

    // 记忆：编号在行首，就是 assistant_memory_read 的 id。
    const memoryItem = groupOf(found, '记忆').items.find(item => item.ref === memory.id)
    assert.ok(memoryItem !== undefined)
    const memoryRead = await call('main', 'assistant_memory_read', { id: memoryItem.ref })
    assert.match(JSON.stringify(memoryRead), /花园改造的正文/)

    // 便签：便签本、编号和文件版本在行尾，就是 assistant_notes_read 的 book、noteId、fileHash。
    const noteLine = groupOf(found, '便签').items.find(item => item.line.includes(note.noteId)).line
    const noteTail = /（便签本 (.*)，noteId (\S+)，fileHash (\S+)）$/.exec(noteLine)
    assert.ok(noteTail !== null, '便签本、编号、文件版本都写了')
    const noteRead = await call('main', 'assistant_notes_read', { book: noteTail[1], noteId: noteTail[2], fileHash: noteTail[3] })
    assert.match(JSON.stringify(noteRead), /花园改造的便签/)

    // 文档：文件路径和行号在行尾。上游的 Read 工具不在这套测试设施里，按同样的路径和行号直接读文件。
    const documentItem = groupOf(found, '文档').items[0]
    const fileTail = /（文件 (.*)，第 (\d+) 行）$/.exec(documentItem.line)
    assert.ok(fileTail !== null, '文件路径和行号都写了')
    const lines = (await readFile(fileTail[1], 'utf8')).split(/\r?\n/)
    assert.match(lines.slice(Number(fileTail[2]) - 1, Number(fileTail[2]) + 60).join('\n'), /花园改造计划/)
})
