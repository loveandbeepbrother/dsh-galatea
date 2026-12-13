/**
 * 先搜再答（门控版）：门控的正例、反例（用户本人的、转来的都有），词表文件的写法，从会话事件取历史；
 * 接真模块时，显式输入经核心的 `core.hooks`（`turnStart`）判定并附提示，执行方自己开的一轮不判，判够轮数提醒
 * 中枢看词表，词表改了下一轮生效，插件停用后不再判。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

import { createProvenance } from '../core/provenance.js'
import * as ExperienceModule from '../experience/index.js'
import * as SearchModule from '../search/index.js'
import { DEFAULT_HINT, createGate, createSearchFirst, createStats, parseWords, recentText } from '../search/first.js'
import { makeHarness, waitFor } from './harness.mjs'

const OWNER_ASKS = '之前定过的发布顺序是什么，帮我盘点一下还剩哪些没做'
const OWNER_SHORT = '部署了吗？'
const OWNER_CHAT = '今天晚饭吃了点面条，味道还挺不错的，你觉得呢哈哈哈'
const RELAYED = '【项目会话】第二章的修改已经交了，三处批注的状态请你看一下，下一步是排版'

test('门控：用户本人的，有问题类型词且够长就提醒；太短、没有类型词的不提醒；转来的还要够新；算不出新颖度只按前一半', () => {
    const gate = createGate()
    assert.ok(gate.passes({ text: OWNER_ASKS, fromOwner: true }))
    assert.ok(!gate.passes({ text: OWNER_SHORT, fromOwner: true }), '有类型词但不到 20 字')
    assert.ok(!gate.passes({ text: OWNER_CHAT, fromOwner: true }), '够长但没有类型词')
    assert.ok(gate.passes({ text: RELAYED, fromOwner: false, novelty: 0.7 }))
    assert.ok(!gate.passes({ text: RELAYED, fromOwner: false, novelty: 0.5 }), '最近几轮正在谈的事')
    assert.ok(gate.passes({ text: RELAYED, fromOwner: false, novelty: undefined }))
    const custom = createGate({ words: ['why', 'status'], minLength: 10 })
    assert.ok(custom.passes({ text: 'what is the status now', fromOwner: true }), '别的语言自己配词表')
    assert.ok(!custom.passes({ text: OWNER_ASKS, fromOwner: true }))
    assert.ok(!createGate({ words: [] }).passes({ text: OWNER_ASKS, fromOwner: true }), '空词表谁都不提醒')
})

test('词表文件：一行一个，也可以顿号逗号隔开；# 开头是注释；去重', () => {
    assert.deepEqual(parseWords('# 问题类型词\n进度\n状态、规划,下一步\n\n进度\n  # 缩进的注释\n'), ['进度', '状态', '规划', '下一步'])
})

const input = (text, { source = { kind: 'user', principal: { kind: 'owner' } }, annotation = '[development_fake annotation]' } = {}) => ({
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: `${annotation}\n${text}` }], source: { ...source, intent: 'prompt', annotation } },
})
const reply = text => ({ type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text }] } })
const turn = n => ({ type: 'turn/start', data: { turn: n } })
const { original, resolve } = createProvenance({ readEvents: async () => [] })

test('从会话事件取：只保留当前轮之前最近几轮的输入和回复，去掉来源标注', () => {
    const events = []
    for (let n = 1; n <= 7; n += 1) events.push(turn(n), input(`第 ${n} 轮的问题`), reply(`第 ${n} 轮的回答`))
    events.push(turn(8), input(OWNER_ASKS))
    assert.throws(() => createSearchFirst({ original }), { name: 'TypeError', message: /需要 resolve/ })
    const expected = ['3', '4', '5', '6', '7'].map(n => `第 ${n} 轮的问题\n第 ${n} 轮的回答`).join('\n')
    assert.equal(recentText(events, { original, turn: 8 }), expected)
    assert.equal(recentText(events.slice(0, -2), { original, turn: 8 }), expected, '快照缺本轮标记时，上一轮历史不丢')
    assert.equal(recentText([...events, reply('本轮回复'), turn(9)], { original, turn: 8 }), expected, '按显式轮号截，不按最后一个开轮标记截')
})

test('接真模块：提示经核心的钩子附在中枢那一轮；执行方自己开的一轮不判；判够轮数提醒中枢看词表；词表文件改了下一轮生效', async (t) => {
    const h = await makeHarness(t, { controller: true })
    const dir = await mkdtemp(join(tmpdir(), 'search-first-'))
    const fibers = []
    t.after(async () => {
        for (const fiber of fibers) await fiber.dispose()
        await new Promise(resolve => setTimeout(resolve, 50))
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    await h.createSession('main', { cwd: content })
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    fibers.push(await h.ctx.plugin(ExperienceModule, { archiveFile: join(dir, 'experience.sqlite') }))
    fibers.push(await h.ctx.plugin({
        name: 'search-under-test',
        inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(dir, 'search.sqlite'), searchFirst: { remindEvery: 2 } }), { autoStart: false }),
    }))
    let number = 0
    const hook = (prompt, origin = 'request') => h.ctx.core.hooks.run('turnStart', {
        sessionId: 'main', executor: 'test', prompt, origin, turn: ++number, messages: [input(prompt).data],
    })
    assert.deepEqual(await hook(OWNER_ASKS, 'self'), {}, '执行方自己开的一轮不判')
    assert.deepEqual(await hook(OWNER_ASKS), { context: DEFAULT_HINT })
    // 钩子不等待后台计数写入；本例模拟前一轮已完成，再开始下一轮，不靠机器速度。
    const counters = new DatabaseSync(join(dir, 'search.sqlite'), { readOnly: true })
    try {
        await waitFor(() => Number(counters.prepare('select value from cursors where key = ?').get('searchFirst.triggered')?.value) === 1, '上一轮提示计数落盘')
    } finally { counters.close() }
    assert.deepEqual(await hook(OWNER_CHAT), {}, '闲聊不附')
    await waitFor(async () => (await h.ctx.core.attachments('main')).some(item => item.key === 'search-first-words'), '维护提醒落下')
    const reminder = (await h.ctx.core.attachments('main')).find(item => item.key === 'search-first-words')
    assert.match(reminder.text, /判了 2 轮，附了 1 次提示（50%）/, '判够两轮提醒中枢看词表')
    assert.equal(h.ctx.searchFirst.stats().judged, 2)
    assert.equal(h.ctx.searchFirst.isEligibleInput(input(OWNER_SHORT).data), true, '服务交出同一个合格判据，短句也算')
    await writeFile(join(content, 'search-first-words.md'), '# 只剩一个词\n晚饭\n')
    assert.deepEqual(await hook('晚饭这件事我想再问一下你今天的安排是怎样的'), { context: DEFAULT_HINT }, '词表改了下一轮生效')
})

async function failureHarness(t, searchFirst = {}) {
    const h = await makeHarness(t, { controller: true })
    await h.createSession('main')
    await h.createSession('work')
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    const reports = []
    const off = h.ctx.core.onReport(entry => {
        if (entry.kind === 'search-first/failed') reports.push(entry)
    })
    const fiber = await h.ctx.plugin({
        name: 'search-under-test',
        inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, SearchModule.Config({ file: join(h.root, 'search.sqlite'), searchFirst }), { autoStart: false }),
    })
    t.after(async () => {
        off()
        await fiber.dispose()
    })
    let number = 0
    const hook = (message = input(OWNER_ASKS).data, sessionId = 'main') => h.ctx.core.hooks.run('turnStart', {
        sessionId, executor: 'test', prompt: OWNER_ASKS, origin: 'request', turn: ++number, messages: [message],
    })
    return { h, hook, reports, stats: h.ctx.searchFirst.stats }
}

test('词表读取失败：合格轮附提示并上报，真正判完一轮后关闭异常', async (t) => {
    const { h, hook, reports, stats } = await failureHarness(t)
    const content = h.ctx.core.content
    let fail = true
    t.mock.getter(Object.getPrototypeOf(h.ctx.core), 'content', () => ({
        ...content,
        async read(path) {
            if (fail && path === 'search-first-words.md') throw new Error('development_fake 词表读取失败')
            return content.read(path)
        },
    }))
    assert.deepEqual(await hook(), { context: DEFAULT_HINT })
    assert.deepEqual(reports[0].data, { subject: 'search-first' })
    assert.match(reports[0].text, /已按附提示兜底.*词表读取失败/)
    assert.equal(stats().failed, 1)
    assert.equal(stats().consecutiveFailed, 1)
    assert.equal(stats().judged, 0)

    const external = input(OWNER_ASKS, { source: { kind: 'deliver', speaker: { kind: 'external', name: 'development_fake' } } }).data
    assert.deepEqual(await hook(external), {})
    assert.deepEqual(await hook(input(OWNER_ASKS).data, 'work'), {})
    assert.equal(reports.length, 1)
    assert.equal(stats().consecutiveFailed, 1)

    fail = false
    assert.deepEqual(await hook(input(OWNER_CHAT).data), {})
    assert.deepEqual(reports.map(entry => entry.data), [{ subject: 'search-first' }, { subject: 'search-first', resolved: true }])
    assert.equal(stats().judged, 1)
    assert.equal(stats().failed, 1)
    assert.equal(stats().consecutiveFailed, 0)
})

test('判定超时：读词表仍在等待时已附提示并上报，晚到的结果不计为判定成功', async (t) => {
    const { h, hook, reports, stats } = await failureHarness(t, { timeoutMs: 30 })
    const content = h.ctx.core.content
    let finished = false
    t.mock.getter(Object.getPrototypeOf(h.ctx.core), 'content', () => ({
        ...content,
        async read(path) {
            if (path !== 'search-first-words.md') return content.read(path)
            await delay(150)
            finished = true
            return null
        },
    }))
    assert.deepEqual(await hook(), { context: DEFAULT_HINT })
    assert.equal(finished, false)
    assert.equal(reports.length, 1)
    assert.deepEqual(reports[0].data, { subject: 'search-first' })
    assert.match(reports[0].text, /超过 30 毫秒未完成/)
    assert.equal(stats().failed, 1)
    assert.equal(stats().consecutiveFailed, 1)
    assert.equal(stats().judged, 0)
    await delay(200)
    assert.equal(finished, true)
    assert.equal(stats().judged, 0)
    assert.equal(stats().consecutiveFailed, 1)
    assert.equal(reports.length, 1)
})

test('失败统计保留累计次数和最近错误，成功判定清零连续失败次数', () => {
    let now = 1
    const stats = createStats({ now: () => now })
    assert.deepEqual(stats.stats(), {
        enabled: true, since: 1, judged: 0, triggered: 0, lastJudgedAt: null, lastTriggeredAt: null,
        failed: 0, consecutiveFailed: 0, lastFailedAt: null, lastError: null,
    })
    now = 2
    stats.recordFailure(new Error('development_fake 词表读取失败'))
    now = 3
    stats.recordFailure(new Error('development_fake 判定超时'))
    assert.equal(stats.stats().consecutiveFailed, 2)
    now = 4
    stats.record({ triggered: true })
    assert.deepEqual(stats.stats(), {
        enabled: true, since: 1, judged: 1, triggered: 1, lastJudgedAt: 4, lastTriggeredAt: 4,
        failed: 2, consecutiveFailed: 0, lastFailedAt: 3, lastError: 'development_fake 判定超时',
    })
})

test('插件停用后不再判：登记跟着插件撤', async (t) => {
    const h = await makeHarness(t, { controller: true })
    const dir = await mkdtemp(join(tmpdir(), 'search-first-'))
    const fibers = []
    t.after(async () => {
        for (const fiber of fibers) await fiber.dispose()
        await new Promise(resolve => setTimeout(resolve, 50))
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    await h.createSession('main', { cwd: content })
    await h.ctx.core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    const searchFiber = await h.ctx.plugin({
        name: 'search-under-test',
        inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(dir, 'search.sqlite') }), { autoStart: false }),
    })
    fibers.push(searchFiber)
    let number = 0
    const hook = () => h.ctx.core.hooks.run('turnStart', { sessionId: 'main', executor: 'test', prompt: OWNER_ASKS, origin: 'request', turn: ++number, messages: [input(OWNER_ASKS).data] })
    assert.deepEqual(await hook(), { context: DEFAULT_HINT }, '停用前照判')
    await searchFiber.dispose()
    fibers.splice(fibers.indexOf(searchFiber), 1)
    assert.deepEqual(await hook(), {}, '插件停用，登记跟着撤')
})

test('只有用户本人、别的会话来问的才附：外部调用方、程序、群里别人的不附，按出处声明判', async () => {
    const grams = text => [...new Set(Array.from(String(text).replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '')).map((char, index, all) => char + (all[index + 1] ?? '')).slice(0, -1))]
    const judge = async (source) => {
        const events = [turn(1), input(OWNER_ASKS, { source })]
        const searchFirst = createSearchFirst({
            isHub: () => true, readEvents: async () => events, original, resolve, gate: async () => createGate(),
            terms: grams, frequencies: async terms => ({ total: 1000, counts: terms.map(() => 0) }),
        })
        return searchFirst({ turn: 1, messages: [events.at(-1).data] })
    }
    const user = { kind: 'user' }
    assert.equal(await judge({ kind: 'user', principal: { kind: 'owner' } }), DEFAULT_HINT, '未 stamp 的 owner principal')
    assert.equal(await judge({ kind: 'user', speakerOrigin: 'host', speaker: user }), DEFAULT_HINT, 'Host 本人')
    assert.equal(await judge({ kind: 'user', speaker: user }), undefined, '旧缓存')
    assert.equal(await judge({ kind: 'user', principal: { kind: 'account' }, speaker: user }), undefined, '非本人 principal')
    assert.equal(await judge({ kind: 'agent-message', senderSessionId: 'work-1', speaker: user }), DEFAULT_HINT, '别的会话来问')
    assert.equal(await judge({ kind: 'deliver', speaker: { kind: 'external', name: 'dev' } }), undefined, '外部调用方')
    assert.equal(await judge({ kind: 'delegate', speaker: { kind: 'program', plugin: 'delegate-framework' } }), undefined, '普通派活')
    assert.equal(await judge({ kind: 'subagent-settled', senderSessionId: 'work-1', speaker: user }), undefined, '子代理结束通知')
    assert.equal(await judge({ kind: 'user', speakerOrigin: 'host', speaker: { kind: 'party', exit: 'qq-group' } }), undefined, '群里别人')
})


test('新颖度：快照缺本轮开头时仍用前轮历史，读日志失败只报一次并按词表字数判', async () => {
    const relayed = input(RELAYED, { source: { kind: 'agent-message', senderSessionId: 'development-fake-session' } }).data
    const events = [turn(1), input(RELAYED), reply('development_fake_reply')]
    const deps = { isHub: () => true, original, resolve, gate: async () => createGate(),
        terms: text => text.split('\n'), frequencies: async terms => ({ total: 100, counts: terms.map(() => 0) }) }
    const search = createSearchFirst({ ...deps, readEvents: async () => events })
    assert.equal(await search({ turn: 2, messages: [relayed] }), undefined, '缺本轮标记也能认出重复提问')
    const reports = []
    const judged = []
    let reads = 0
    const degraded = createSearchFirst({ ...deps, readEvents: async () => { reads++; throw new Error('development_fake 日志读取失败') },
        report: text => reports.push(text), onJudged: result => judged.push(result) })
    assert.equal(await degraded({ turn: 2, messages: [relayed] }), DEFAULT_HINT)
    assert.equal(await degraded({ turn: 3, messages: [relayed] }), DEFAULT_HINT)
    for (const [number, text] of [[4, OWNER_SHORT], [5, OWNER_CHAT]]) {
        const message = input(text, { source: relayed.source }).data
        assert.equal(await degraded({ turn: number, messages: [message] }), undefined, '降级仍要求词表和字数')
    }
    assert.equal(reads, 2, '只有命中且够长的转来消息读历史')
    assert.equal(reports.length, 1)
    assert.match(reports[0], /只按问题类型词和字数判.*development_fake 日志读取失败/)
    assert.deepEqual(judged, [{ triggered: true }, { triggered: true }, { triggered: false }, { triggered: false }])
})

test('合格轮计数：外部输入不占去重，随后本人插话能判；混合轮只计一次；短句和未命中照计', async () => {
    const stats = createStats()
    const searchFirst = createSearchFirst({
        isHub: () => true, original, resolve, gate: async () => createGate(), onJudged: result => stats.record(result),
        readEvents: async () => assert.fail('本人输入不需要读新颖度历史'),
    })
    const external = input(OWNER_ASKS, { source: { kind: 'deliver', speaker: { kind: 'external', name: 'development_fake' } } }).data
    const owner = input(OWNER_ASKS).data
    assert.equal(await searchFirst({ turn: 1, messages: [external] }), undefined)
    assert.equal(stats.stats().judged, 0)
    assert.equal(await searchFirst({ turn: 1, messages: [owner] }), DEFAULT_HINT)
    assert.equal(await searchFirst({ turn: 1, messages: [owner] }), undefined)
    assert.equal(stats.stats().judged, 1)
    assert.equal(await searchFirst({ turn: 2, messages: [external, owner] }), DEFAULT_HINT)
    assert.equal(await searchFirst({ turn: 3, messages: [input(OWNER_SHORT).data] }), undefined)
    assert.equal(await searchFirst({ turn: 4, messages: [input(OWNER_CHAT).data] }), undefined)
    assert.equal(await searchFirst({ turn: 5, messages: [{ ...owner, source: { ...owner.source, intent: 'context' } }] }), undefined)
    assert.equal(stats.stats().judged, 4)
    assert.equal(stats.stats().triggered, 2)
})
