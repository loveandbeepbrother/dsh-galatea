/**
 * 自省：第一次醒时建后台会话、交给它事实加模板加插件交来的几行；按编号认这一轮，按结束方式定下次间隔；
 * 用户本人说话时让位，下次输入写"上次被打断"；主动联系交给中枢、待告知留言段只报新增、打开只认用户本人。
 * 核心、会话、会话控制器都是真的，模型是假的提供方，时钟由测试给。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as ReflectionModule from '../reflection/index.js'
import { ownTimeFactsText } from '../reflection/rhythm.js'
import { hostHas, createUserMessage, makeHarness, waitFor, withTimeout } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })
const CONFIG = {
    provider: 'development_fake-framework', model: 'framework-model-1', sessionTitle: '后台思考', templateFile: '后台思考.md',
    contactPhrase: '开启主动联系', tickSeconds: 3600, firstDelayMinutes: 0, quietMinutes: 0, overdueMinutes: 240,
    minMinutes: 60, defaultMinutes: 180, maxMinutes: 720, lostAfterMinutes: 180,
}

function textReply(text, reason = { kind: 'stop' }) {
    return function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason }
    }
}

function multiTextReply(texts, reason = { kind: 'stop' }) {
    return function* () {
        for (const [index, text] of texts.entries()) {
            yield { type: 'block-start', index, blockType: 'text' }
            yield { type: 'text-delta', index, text }
            yield { type: 'block-end', index, block: { type: 'text', text } }
        }
        yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
        yield { type: 'finish', reason }
    }
}

async function setup(t, config = CONFIG, previous = null, { at = 30_000_000, timezone, stateKey = 'state' } = {}) {
    const clock = { now: at }
    let root, cleanSeed
    if (previous !== null) {
        const seed = await makeHarness({ after: fn => { cleanSeed = fn } }, { core: false })
        root = seed.root
        const domain = await seed.ctx.storageDomain.open(ReflectionModule.reflectionDomainSpec)
        await domain.table('state').put(stateKey, previous)
    }
    const h = await makeHarness(t, { root, controller: true, coreConfig: { timezone }, coreDeps: { now: () => clock.now } })
    if (cleanSeed !== undefined) t.after(cleanSeed)
    const reports = []
    // 只看不接：没有消费方接手的异常照样交给后台思考。
    h.ctx.core.onReport(item => reports.push(item), { takes: [] })
    const hub = await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: BY })
    const fiber = await h.ctx.plugin({
        name: 'reflection-under-test',
        inject: ReflectionModule.inject,
        apply: child => ReflectionModule.apply(child, config, { now: () => clock.now }),
    })
    t.after(() => fiber.dispose())
    const background = () => h.ctx.core.sessions.withRole('background')[0]
    const inputs = async () => (await h.events(background())).filter(event => event.type === 'user/message' && event.data.source?.kind === 'reflection')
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
        return body.result.isError ? { error: text } : JSON.parse(text)
    }
    return { h, hub, reports, clock, background, inputs, call }
}

test('自己的时间事实段含本地时刻、最近五次结果、中枢状态和发信，省略插件贡献', () => {
    const now = Date.parse('2026-12-03T16:04:00Z')
    const history = Array.from({ length: 6 }, (_, i) => ({ at: now - (i + 1) * 60_000, outcome: 'completed', summary: `小结-${i}` }))
    const options = {
        now, last: history[0], history, hubUser: now - 2 * 60_000, hubRunning: true,
        todaySends: [now - 2 * 60_000, now - 60_000], range: { min: 180, max: 480 }, timezone: 'Asia/Shanghai',
        contributions: [{ name: 'Watchdog', lines: ['便签、项目、team'] }],
    }
    const text = ownTimeFactsText(options)
    assert.match(text, /^【自己的时间】（系统安排，不是用户发言）\n现在是 .*00:04:00。/)
    assert.match(text, /上次自己的时间结束于 .*00:03:00（completed）：小结-0/)
    for (const i of [1, 2, 3, 4]) assert.match(text, new RegExp(`小结-${i}`))
    assert.doesNotMatch(text, /小结-5|Watchdog|便签|项目|team/)
    assert.match(text, /说话是 .*00:02:00（约 2 分钟前）；主会话现在正在运行（可能在陪他聊）/)
    assert.match(text, /已给他发过 2 条私聊消息，上一条在 .*00:03:00。/)
    assert.match(text, /assistant_own_time_done.*180–480 分钟之间/)
    const first = ownTimeFactsText({ ...options, last: null, history: [], hubUser: null, hubRunning: false, todaySends: [] })
    assert.match(first, /这是第一次自己的时间。/)
    assert.match(first, /暂时没看到他最近的发言；主会话现在空闲。/)
    assert.match(first, /今天在这个会话里还没给他发过私聊消息。/)
    assert.match(ownTimeFactsText({ ...options, last: { ...history[0], outcome: 'interrupted' }, continued: true }), /上次被打断/)
    assert.match(ownTimeFactsText({ ...options, last: { ...history[0], outcome: 'lost' }, continued: true }), /上次异常结束/)
    assert.match(ownTimeFactsText({ ...options, lastSendAt: now - 60_000, repliesAfterLastSend: { items: [], more: 0 } }), /上回在 .*00:03:00 主动发给他之后，他还没在主会话里说过话。/)
    assert.match(
        ownTimeFactsText({ ...options, lastSendAt: now - 60_000, repliesAfterLastSend: { items: ['好可爱', '晚上看'], more: 2 } }),
        /上回在 .*00:03:00 主动发给他之后，他在主会话里说过的话（前 2 条，是不是接那条你自己看）：「好可爱」；「晚上看」（之后还有 2 条）。/,
    )
})

test('自己的时间默认关闭，手动触发返回 DISABLED', async t => {
    const { h } = await setup(t, { ...CONFIG, firstDelayMinutes: 1 })
    assert.equal(ReflectionModule.Config({}).ownTime.enabled, false)
    assert.equal(h.ctx.reflection.ownTimeStatus().enabled, false)
    assert.deepEqual(await h.ctx.reflection.triggerOwnTime(), { started: false, reason: 'DISABLED' })
    await h.ctx.reflection.tick()
    assert.equal(h.ctx.reflection.ownTimeStatus().sessionId, null)
})

test('自己的时间在凌晨和主会话运行时照常醒来，用户发言也不取消；结算声明、手动触发和回复小结', async t => {
    const minute = 60_000
    const midnight = Date.parse('2026-12-03T16:00:00Z')
    const { h, hub, clock, call, reports, background } = await setup(t, {
        ...CONFIG, quietMinutes: 180, ownTime: { enabled: true, firstDelayMinutes: 1 },
    }, null, { at: midnight, timezone: 'Asia/Shanghai' })
    const reflection = h.ctx.reflection
    const handoffs = await fakeContext(h, t)
    const contribution = t.mock.fn(() => ['不应出现的便签和项目'])
    reflection.contribute('Watchdog', contribution)
    h.ctx.core.report('fake/own-time-unhandled', { text: '未处理异常样本' })
    await mkdir(h.coreConfig.contentDirectory, { recursive: true })
    await writeFile(join(h.coreConfig.contentDirectory, '自己的时间.md'), '打开书桌看看手记。')
    await reflection.tick()
    assert.equal(reflection.ownTimeStatus().sessionId, null, '还没到首次唤醒')
    assert.equal(reflection.ownTimeStatus().nextAt, midnight + minute)
    await h.ctx.core.drain.begin({ by: '测试', maxMs: 60_000 })
    assert.deepEqual(await reflection.triggerOwnTime(), { started: false, reason: 'DRAINING' })
    await h.ctx.core.drain.end()
    clock.now += minute
    const hubGate = Promise.withResolvers()
    const ownGate = Promise.withResolvers()
    t.after(() => { hubGate.resolve(); ownGate.resolve() })
    h.adapter.scripts.push(async function* () { await hubGate.promise; yield* textReply('主会话回复')() })
    hub.followup(createUserMessage({ content: [{ type: 'text', text: '用户的主会话消息' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.ctx.core.provenance.latestFromUser('main')).own !== null, '主会话发言已写入日志')
    h.adapter.scripts.push(async function* () { await ownGate.promise; yield* textReply('自己的时间回复')() })
    await reflection.recordOwnTimeSend(clock.now - 1)
    await reflection.tick()
    const { sessionId, running } = reflection.ownTimeStatus()
    assert.ok(sessionId && running)
    assert.equal(background(), undefined)
    assert.equal(contribution.mock.callCount(), 0)
    assert.deepEqual(await reflection.triggerOwnTime(), { started: false, reason: 'ALREADY_RUNNING', running })
    const own = h.ctx.agents.get(sessionId)
    assert.equal(own.session.header.cwd, hub.session.header.cwd)
    assert.deepEqual(own.model.current(), hub.model.current())
    assert.equal(await h.ctx.core.effort.of(sessionId), await h.ctx.core.effort.of('main'))
    assert.equal(await h.ctx.core.effort.of(sessionId), 'xhigh')
    const prompt = async () => (await h.events(sessionId)).filter(event => event.type === 'user/message' && event.data.source?.kind === ReflectionModule.OWN_TIME_SOURCE).at(-1)
    await waitFor(async () => (await prompt()) !== undefined, '自己的时间已收到提示')
    const text = (await prompt()).data.content.map(block => block.text).join('\n')
    assert.match(text, /【自己的时间】/)
    assert.match(text, /他最近一次在主会话说话是 .*主会话现在正在运行/)
    assert.match(text, /今天在这个会话里已给他发过 1 条私聊消息/)
    assert.match(text, /打开书桌看看手记/)
    assert.doesNotMatch(text, /Watchdog|便签|项目|team|未处理异常样本/)
    assert.equal(handoffs.length, 0, '第一次没有上一次，不换新对话')

    const cancel = t.mock.method(own, 'cancel')
    await h.ctx.core.provenance.userSpoke({ at: clock.now, entry: '测试', original: { sessionId: 'main', messageId: 'development-fake-owner' } })
    await reflection.tick()
    assert.equal(cancel.mock.callCount(), 0)
    assert.equal(reflection.ownTimeStatus().running.yielding, false)
    assert.match((await call('main', 'assistant_own_time_done', { summary: '越权', nextMinutes: 180 })).error, /./)
    assert.match((await call(sessionId, 'assistant_reflection_done', { summary: '越权', nextMinutes: 180 })).error, /./)
    assert.match((await call(sessionId, 'assistant_contact_user', { text: '越权' })).error, /./)
    assert.equal((await call(sessionId, 'assistant_own_time_done', { summary: ' 写了手记。 ', nextMinutes: 999 })).nextMinutes, 480)
    clock.now += minute
    ownGate.resolve()
    hubGate.resolve()
    await waitFor(() => reflection.ownTimeStatus().running === null, 'turn/end 自动结算')
    assert.deepEqual(reflection.ownTimeStatus().last, { at: clock.now, outcome: 'completed', summary: '写了手记。' })
    assert.equal(reflection.ownTimeStatus().nextAt, clock.now + 480 * minute)
    assert.equal((await call(sessionId, 'assistant_own_time_done', { summary: '空闲', nextMinutes: 180 })).recorded, false)

    clock.now += 24 * 60 * minute
    assert.deepEqual(reflection.ownTimeStatus().todaySends, [], '按上海自然日归零')
    h.adapter.scripts.push(textReply('记'.repeat(320)))
    const triggered = await reflection.triggerOwnTime()
    assert.deepEqual(triggered, { started: true, sessionId, messageId: reflection.ownTimeStatus().running.messageId })
    await waitFor(async () => (await h.turnEnds(sessionId)).length === 2, '手动触发后第二轮结束')
    await reflection.tick()
    assert.equal(reflection.ownTimeStatus().last.summary, '记'.repeat(300))
    assert.equal(reflection.ownTimeStatus().nextAt, clock.now + 300 * minute)
    assert.match((await prompt()).data.content[0].text, /今天在这个会话里还没给他发过私聊消息/)
    assert.equal(handoffs.length, 1)
    assert.match(handoffs[0].document, /own-time-session\.md$/)
    assert.ok(reports.some(item => item.kind === 'reflection/own-time-no-done'))
})

test('自己的时间醒来时带出上回主动发给他之后他在主会话的回复摘录（没回写没回，多条只摘前两条并注明剩余）', async t => {
    const startAt = Date.now()
    const { h, hub } = await setup(t, {
        ...CONFIG, quietMinutes: 0, ownTime: { enabled: true, firstDelayMinutes: 60 },
    }, null, { at: startAt, timezone: 'Asia/Shanghai' })
    const reflection = h.ctx.reflection
    const promptOf = async (id) => (await h.events(id))
        .filter(event => event.type === 'user/message' && event.data.source?.kind === ReflectionModule.OWN_TIME_SOURCE)
        .at(-1)?.data.content.map(block => block.text).join('\n') ?? ''

    // 记录一次主动发送后、他还没回：醒来应写“还没回”。
    await reflection.recordOwnTimeSend(Date.now())
    h.adapter.scripts.push(textReply('先看看'))
    const first = await reflection.triggerOwnTime()
    assert.equal(first.started, true)
    await waitFor(async () => (await h.turnEnds(first.sessionId)).length === 1, '第一轮结束')
    await reflection.tick()
    assert.match(await promptOf(first.sessionId), /上回在 .*主动发给他之后，他还没在主会话里说过话。/)

    // 主会话收到他 3 条回复，下一次醒来应摘前 2 条并注明之后还有 1 条。
    for (const msg of ['画得真可爱！', '晚上我也看看', '明天再聊']) {
        h.adapter.scripts.push(textReply('主会话回复'))
        hub.followup(createUserMessage({ content: [{ type: 'text', text: msg }], source: { kind: 'user', principal: { kind: 'owner' } } }))
        await waitFor(async () => (await h.turnEnds('main')).length >= 1 && hub.status !== 'running', `主会话处理：${msg}`)
    }
    await waitFor(async () => (await h.turnEnds('main')).length === 3, '主会话 3 轮都结束')
    h.adapter.scripts.push(textReply('看到了'))
    const second = await reflection.triggerOwnTime()
    assert.equal(second.started, true)
    await waitFor(async () => (await h.turnEnds(first.sessionId)).length === 2, '第二轮结束')
    const secondText = await promptOf(first.sessionId)
    assert.match(secondText, /上回在 .*主动发给他之后，他在主会话里说过的话（前 2 条，是不是接那条你自己看）：「画得真可爱！」；「晚上我也看看」（之后还有 1 条）。/)
})

test('第一次醒：建后台会话（角色 background），交给它事实、起步模板和插件交来的几行；没调 done 按默认间隔并报一次', async (t) => {
    const { h, reports, clock, background, inputs } = await setup(t)
    h.ctx.reflection.contribute('Watchdog', () => ['渠道断过一次'])
    h.ctx.reflection.contribute('坏掉的', () => { throw new Error('读不出') })
    await h.ctx.reflection.tick()
    assert.ok(background(), '建了后台会话')
    await waitFor(async () => (await h.turnEnds(background())).length === 1, '后台这一轮跑完')
    const [input] = await inputs()
    const text = input.data.content.map(block => block.text).join('\n')
    assert.match(text, /【后台思考】/)
    assert.match(text, /这是第一次后台思考/)
    assert.match(text, /Watchdog：\n- 渠道断过一次/)
    assert.match(text, /坏掉的 这一轮读取失败/)
    assert.match(text, /assistant_reflection_done/, '起步模板')
    assert.ok(reports.some(item => item.kind === 'reflection/template-missing'))
    await h.ctx.reflection.tick()
    const state = h.ctx.reflection.state()
    assert.equal(state.last.outcome, 'completed')
    assert.equal(state.nextAt, clock.now + 180 * 60_000, '默认 180 分钟')
    assert.ok(reports.some(item => item.kind === 'reflection/no-done'))
})

test('兜底小结只取核心定稿：一条模型消息多个文字块时取末块', async (t) => {
    const { h, background } = await setup(t)
    h.adapter.scripts.push(async function* () { yield* multiTextReply(['前面的过程结论', '核心末块定稿'])() })
    await h.ctx.reflection.tick()
    await waitFor(async () => (await h.turnEnds(background())).length === 1, '后台这一轮跑完')
    await h.ctx.reflection.tick()
    assert.equal(h.ctx.reflection.state().last.summary, '核心末块定稿')
})

test('completed 加 withheld/unavailable/silent/wait/open：跑完但无小结，按默认间隔安排且不重跑', async (t) => {
    for (const [kind, reply, expectedText] of [
        ['withheld', { kind: 'withheld', notice: '未通过' }, '这一轮的回复没有通过检查'],
        ['unavailable', { kind: 'unavailable', cause: 'record-missing' }, '这一轮的回复取不到（记录不全）'],
        ['silent', { kind: 'silent' }, '这一轮只写了标记，没有小结'],
        ['wait', { kind: 'wait' }, '这一轮只写了标记，没有小结'],
        ['open', { kind: 'open' }, '这一轮的回复取不到（记录不全）'],
    ]) {
        const { h, reports, clock, background } = await setup(t)
        h.adapter.scripts.push(textReply('不应当成为小结的原稿'))
        const original = h.ctx.core.replyOf
        let readEvents
        h.ctx.core.replyOf = async (sessionId, turn, events) => {
            readEvents = events
            return reply
        }
        await h.ctx.reflection.tick()
        await waitFor(async () => (await h.turnEnds(background())).length === 1, '后台这一轮跑完')
        const actualEvents = await h.events(background())
        await h.ctx.reflection.tick()
        const state = h.ctx.reflection.state()
        assert.equal(state.last.outcome, 'completed', kind)
        assert.equal(state.last.summary, '', kind)
        assert.equal(state.nextAt, clock.now + 180 * 60_000, kind)
        assert.equal(state.running, undefined, kind)
        assert.ok(readEvents?.length > 0, 'replyOf 收到本轮事件快照')
        assert.deepEqual(readEvents, actualEvents, '复用同一次读出的事件')
        assert.ok(reports.some(item => item.kind === 'reflection/no-summary' && item.text === expectedText), kind)
        await h.ctx.reflection.tick()
        assert.equal((await h.turnEnds(background())).length, 1, '沒有立刻重跑')
        assert.equal(h.adapter.requests.filter(request => String(request.sessionId) === background()).length, 1, '没有再次请求后台会话')
        const internal = reports.filter(item => item.kind === 'core/internal')
        assert.equal(internal.length, kind === 'open' ? 1 : 0, kind)
        if (kind === 'open') {
            assert.equal(internal[0].sessionId, background())
            assert.match(internal[0].text, /后台思考 .*已结束，但核心回复仍是 open/)
        }
        h.ctx.core.replyOf = original
    }
})

test('max-tokens 仍按未正常结束处理：最短间隔，不读兜底回复', async (t) => {
    const { h, clock, background } = await setup(t)
    h.adapter.scripts.push(async function* () { yield* textReply('截断内容', { kind: 'max-tokens' })() })
    const original = h.ctx.core.replyOf
    let replyReads = 0
    h.ctx.core.replyOf = async (...args) => { replyReads += 1; return original(...args) }
    await h.ctx.reflection.tick()
    await waitFor(async () => (await h.turnEnds(background())).length === 1, '截断轮结束')
    await h.ctx.reflection.tick()
    assert.equal(h.ctx.reflection.state().last.outcome, 'max-tokens')
    assert.equal(h.ctx.reflection.state().last.summary, '')
    assert.equal(h.ctx.reflection.state().nextAt, clock.now + 60 * 60_000)
    assert.equal(replyReads, 0)
})

test('没有别的插件接手的异常，按类别计数交进事实段；有消费方接手的类别不交', async (t) => {
    const { h, background, inputs } = await setup(t)
    h.ctx.core.onReport(() => {}, { takes: ['handled/'] })
    const probe = await h.pluginContext('probe-plugin')
    probe.core.report('probe/broken', { text: '第一次坏了' })
    probe.core.report('probe/broken', { text: '又坏了一次' })
    probe.core.report('handled/thing', { text: '有人管的' })
    await h.ctx.reflection.tick()
    await waitFor(async () => (await inputs()).length === 1, '后台这一轮开始')
    const text = (await inputs())[0].data.content.map(block => block.text).join('\n')
    assert.match(text, /没有别的插件接手的异常（按类别）：\n(- .*\n)*- probe\/broken × 2，最近一条：又坏了一次/)
    assert.doesNotMatch(text, /handled\/thing/)
    assert.ok(background())
})

test('调过 assistant_reflection_done 的一轮正常结束：按声明间隔，小结照工具结果且不读核心回复', async (t) => {
    const { h, clock, background, call } = await setup(t)
    const replyOf = h.ctx.core.replyOf
    let replyReads = 0
    h.ctx.core.replyOf = async (...args) => { replyReads += 1; return replyOf(...args) }
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.adapter.scripts.push(async function* () {
        await gate
        yield* textReply('想完了')()
    })
    await h.ctx.reflection.tick()
    await waitFor(() => h.ctx.agents.get(background())?.status === 'running', '后台这一轮开始')
    assert.deepEqual(await call(background(), 'assistant_reflection_done', { summary: '整理了记忆', nextMinutes: 5 }), { recorded: true, nextMinutes: 60, note: '这一轮正常结束时作数' })
    assert.match((await call('main', 'assistant_reflection_done', { summary: 'x', nextMinutes: 90 })).error ?? '', /./, '中枢调不了')
    release()
    await waitFor(async () => (await h.turnEnds(background())).length === 1, '跑完')
    await h.ctx.reflection.tick()
    assert.deepEqual(h.ctx.reflection.state().last.summary, '整理了记忆')
    assert.equal(h.ctx.reflection.state().nextAt, clock.now + 60 * 60_000, '夹到最少 60 分钟')
    assert.equal(replyReads, 0, '工具结果优先，不读取 replyOf')
})

test('用户本人在中枢说话：后台这一轮让位，下次马上接着来，输入写"上次被打断"', async (t) => {
    const { h, hub, clock, background, inputs } = await setup(t)
    h.adapter.scripts.push(async function* (options) {
        await new Promise((resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(options.signal.reason ?? new Error('aborted')))
        })
        yield* textReply('不会到这里')()
    })
    await h.ctx.reflection.tick()
    await waitFor(() => h.ctx.agents.get(background())?.status === 'running', '后台这一轮开始')
    const user = { kind: 'user' }
    for (const source of [
        { kind: 'user', speaker: user },
        { kind: 'user', principal: { kind: 'account' }, speaker: user },
        { kind: 'agent-message', senderSessionId: 'work', speaker: user },
        { kind: 'subagent-settled', senderSessionId: 'work', speaker: user },
        { kind: 'user', speakerOrigin: 'host', speaker: { kind: 'party', exit: 'group' } },
    ]) {
        await hub.session.append('user/message', createUserMessage({ content: [], source }), { surfaceOp: 'append' })
    }
    await h.ctx.reflection.tick()
    assert.equal(h.ctx.reflection.state().running.yielding, false)
    hub.followup(createUserMessage({ content: [{ type: 'text', text: '我回来了' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds(background())).length === 1, '后台这一轮被打断')
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '中枢回完')
    await h.ctx.reflection.tick()
    assert.equal(h.ctx.reflection.state().last.outcome, 'yielded')
    assert.ok(h.ctx.reflection.state().nextAt <= clock.now, '马上接着来')
    await h.ctx.reflection.tick()
    await waitFor(async () => (await inputs()).length === 2, '下一轮开始')
    assert.match((await inputs())[1].data.content[0].text, /上次被打断/)
})

test('重启读到已逾期的 nextAt 仍须等启动、恢复与本人的安静时间', async t => {
    const minute = 60_000
    const previous = { nextAt: minute, running: null, last: null }
    const { h, hub, clock, background } = await setup(t, { ...CONFIG, quietMinutes: 10 }, previous)
    assert.equal(h.ctx.reflection.state().nextAt, previous.nextAt)
    await h.ctx.reflection.tick()
    assert.equal(background(), undefined, '逾期不能绕过启动等待')
    clock.now += 11 * minute
    let broken = true
    h.ctx.core.provenance.recoverSource('测试来源', () => { if (broken) throw new Error('暂不可用'); return [] })
    await h.ctx.core.provenance.initialize()
    await h.ctx.reflection.tick()
    assert.equal(background(), undefined, '逾期不能绕过恢复')
    broken = false
    await h.ctx.core.provenance.initialize()
    hub.followup(createUserMessage({ content: [{ type: 'text', text: '我回来了' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(() => h.ctx.core.provenance.lastUserSpoke().last?.at === clock.now, '真实首次入箱记下本人发言')
    await hub.whenIdle()
    await h.ctx.reflection.tick()
    assert.equal(background(), undefined, '前台已空闲，但本人刚说过话')
    clock.now += 10 * minute
    await h.ctx.reflection.tick()
    assert.ok(background())
})

test('静默时长从最后一条有本人证据的消息起算', async (t) => {
    const { h, hub, clock, background } = await setup(t, { ...CONFIG, quietMinutes: 10 })
    const minute = 60_000
    const owner = { kind: 'user', principal: { kind: 'owner' } }
    async function send(source, expectedAt) {
        hub.followup(createUserMessage({ content: [{ type: 'text', text: '测试输入' }], source }))
        await hub.whenIdle()
        await waitFor(() => h.ctx.core.provenance.lastUserSpoke().last?.at === expectedAt, '从真实入箱读本人发言时刻')
    }
    clock.now += 11 * minute
    await send(owner, clock.now)
    await h.ctx.reflection.tick()
    assert.equal(background(), undefined)

    const firstAt = clock.now
    clock.now += 11 * minute
    await send({ kind: 'user', speakerOrigin: 'host', speaker: { kind: 'user' } }, firstAt)
    await send(owner, clock.now)
    await h.ctx.reflection.tick()
    assert.equal(background(), undefined)

    const lastAt = clock.now
    clock.now += 11 * minute
    await send({ kind: 'user', speaker: { kind: 'user' } }, lastAt)
    await h.ctx.reflection.tick()
    assert.ok(background())
    await waitFor(async () => (await h.turnEnds(background())).length === 1, '后台这一轮跑完')
})

test('主动联系：留言交给中枢；待告知留言段只对中枢有内容、变化时只报新增；打开只认用户本人的口令', async (t) => {
    const { h, hub, call } = await setup(t)
    await h.createSession('work')
    await h.ctx.core.sessions.assign('work', 'worker', { by: BY })
    const left = await call('main', 'assistant_contact_user', { text: '第三章写完了' })
    assert.equal(left.state, 'relayed')
    const inbox = (await h.events('main')).flatMap(event => (event.type === 'agent/inbox/spliced' ? event.data?.inserted ?? [] : []))
    assert.ok(inbox.some(message => message.source?.kind === 'contact' && message.source?.link === left.id), '交给了中枢')
    assert.match((await call('work', 'assistant_contact_user', { text: 'x' })).error ?? '', /./, '工作会话不能留言')

    const opening = await h.ctx.core.segments.open('cc', 'main')
    assert.match(opening.find(entry => entry.name === ReflectionModule.CONTACT_SEGMENT).text, new RegExp(`- ${left.id}：第三章写完了`))
    assert.equal((await h.ctx.core.segments.open('cc-w', 'work')).find(entry => entry.name === ReflectionModule.CONTACT_SEGMENT), undefined, '只对中枢')
    await call('main', 'assistant_contact_told', { ids: [left.id] })
    assert.deepEqual(await h.ctx.core.segments.changes('cc', 'main'), [], '只少了一条，不提')
    const second = await call('main', 'assistant_contact_user', { text: '还有一件事' })
    const changes = await h.ctx.core.segments.changes('cc', 'main')
    assert.equal(changes.length, 1)
    // 整段清空以后又有了：核心按新出现的段给全文，全文里只有还没告知的，就是新增的这一条。
    assert.match(changes[0], new RegExp(`- ${second.id}：还有一件事`))
    assert.doesNotMatch(changes[0], new RegExp(left.id), '已告知的不再出现')
    const third = await call('main', 'assistant_contact_user', { text: '第三件' })
    const more = await h.ctx.core.segments.changes('cc', 'main')
    assert.deepEqual(more, [`（DSH 提示，不是用户发言）新的待告知留言：\n- ${third.id}：第三件`], '段还在时只报新增')

    assert.match((await call('main', 'assistant_contact_settings', { enabled: true })).error, /需要用户本人在这个会话里说"开启主动联系"/)
    // 前面交给中枢的留言可能还在跑轮：先等中枢空闲，再等包含本人口令的消息真正入账并跑完这一轮。
    await hub.whenIdle()
    const before = (await h.turnEnds('main')).length
    hub.followup(createUserMessage({ content: [{ type: 'text', text: '开启 主动联系 吧' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds('main')).length > before
        && (await h.userMessages('main')).some(message => message.content?.[0]?.text?.includes('开启 主动联系')), '中枢这一轮')
    assert.deepEqual(await call('main', 'assistant_contact_settings', { enabled: true }), { enabled: true })
})

test('部署前排空时不醒，排空结束后下一次检查照常醒', async (t) => {
    const { h, background } = await setup(t)
    await h.ctx.core.drain.begin({ by: '测试', maxMs: 60_000 })
    await h.ctx.reflection.tick()
    assert.equal(background(), undefined, '排空中不醒（也就没建后台会话）')
    await h.ctx.core.drain.end()
    await h.ctx.reflection.tick()
    assert.ok(background(), '排空结束后醒了')
})

test('前台空闲也看接着出口的会话：接群的会话在跑时不醒，空下来以后再醒', async (t) => {
    const { h, background } = await setup(t)
    const group = await h.createSession('grp')
    const fiber = await h.ctx.plugin({ name: 'probe-exit', inject: ['core'], apply: ctx => { ctx.core.exits.register({ id: 'probe', sessions: () => [{ sessionId: 'grp', as: 'group' }] }) } })
    t.after(() => fiber.dispose())
    let release
    const gate = new Promise(resolve => { release = resolve })
    h.adapter.scripts.push(async function* () {
        await gate
        yield* textReply('群里回完了')()
    })
    group.followup(createUserMessage({ content: [{ type: 'text', text: '群里有人说话' }], source: { kind: 'user', speakerOrigin: 'host', speaker: { kind: 'party', exit: 'group' } } }))
    await waitFor(() => group.status === 'running', '接群的会话在跑')
    await h.ctx.reflection.tick()
    assert.equal(background(), undefined, '前台在跑，不醒（也就没建后台会话）')
    release()
    await waitFor(async () => (await h.turnEnds('grp')).length === 1, '群里这一轮完了')
    await h.ctx.reflection.tick()
    assert.ok(background(), '空下来以后醒了')
})

/** 装一个假的上下文服务：记下 handoff 调用；`refuse` 给了就拒绝。 */
async function fakeContext(h, t, { refuse } = {}) {
    const calls = []
    const fiber = await h.ctx.plugin({
        name: 'fake-context',
        apply(child) {
            child.provide('context', {
                handoff: async (sessionId, document) => {
                    calls.push({ sessionId: String(sessionId), document })
                    return refuse === undefined ? { scheduled: true } : { scheduled: false, reason: refuse }
                },
            })
        },
    })
    t.after(() => fiber.dispose())
    return calls
}

/** 跑完一次后台思考（醒、跑完、收结果），再把时钟拨到下次该醒以后。 */
async function wakeOnce(h, clock, background) {
    const before = background() === undefined ? 0 : (await h.turnEnds(background())).length
    await h.ctx.reflection.tick()
    await waitFor(async () => (await h.turnEnds(background())).length === before + 1, '这一次跑完')
    await h.ctx.reflection.tick()
    clock.now = h.ctx.reflection.state().nextAt + 60_000
}

test('每次醒来开新对话：第一次不换，之后每次投放前经上下文模块换新对话；事实段列更早几次的结果和未告知留言的开头', async (t) => {
    const { h, clock, background, inputs } = await setup(t)
    const handoffs = await fakeContext(h, t)
    await wakeOnce(h, clock, background)
    assert.equal(handoffs.length, 0, '第一次没有上一次，不换')
    await wakeOnce(h, clock, background)
    assert.equal(handoffs.length, 1)
    assert.equal(handoffs[0].sessionId, background())
    assert.match(handoffs[0].document, /background-session\.md$/)
    await wakeOnce(h, clock, background)
    assert.equal(handoffs.length, 2)
    const text = (await inputs()).at(-1).data.content.map(block => block.text).join('\n')
    assert.match(text, /上次后台思考结束于/)
    assert.match(text, /最近几次里再往前的（新的在前）：\n- .*（completed）/, '更早几次列出来')
    assert.equal(h.ctx.reflection.state().history.length, 3)
})

test('上次被打断（让位）：下一次不换新对话，留在原对话接着做', async (t) => {
    const { h, hub, clock, background, inputs } = await setup(t)
    const handoffs = await fakeContext(h, t)
    await wakeOnce(h, clock, background)
    h.adapter.scripts.push(async function* (options) {
        await new Promise((resolve, reject) => {
            options.signal?.addEventListener('abort', () => reject(options.signal.reason ?? new Error('aborted')))
        })
        yield* textReply('不会到这里')()
    })
    await h.ctx.reflection.tick()
    assert.equal(handoffs.length, 1, '上次正常结束：这次换了')
    await waitFor(() => h.ctx.agents.get(background())?.status === 'running', '后台这一轮开始')
    hub.followup(createUserMessage({ content: [{ type: 'text', text: '我回来了' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds(background())).length === 2, '后台这一轮被打断')
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '中枢回完')
    await h.ctx.reflection.tick()
    assert.equal(h.ctx.reflection.state().last.outcome, 'yielded')
    await h.ctx.reflection.tick()
    await waitFor(async () => (await inputs()).length === 3, '下一轮开始')
    assert.equal(handoffs.length, 1, '上次被打断：不换')
    assert.match((await inputs())[2].data.content[0].text, /上次被打断/)
})

test('换不了新对话：照旧投进原对话，报 reflection/fresh-failed', async (t) => {
    const { h, reports, clock, background, inputs } = await setup(t)
    await fakeContext(h, t, { refuse: '还有 1 个后台任务在跑' })
    await wakeOnce(h, clock, background)
    await wakeOnce(h, clock, background)
    assert.equal((await inputs()).length, 2, '照样投进去了')
    const failed = reports.filter(item => item.kind === 'reflection/fresh-failed')
    assert.equal(failed.length, 1)
    assert.match(failed[0].text, /还有 1 个后台任务在跑/)
})

test('上次出错没做完：下一次不换新对话、接着做；连着两次出错，再下一次换', async (t) => {
    const { h, clock, background, inputs } = await setup(t)
    const handoffs = await fakeContext(h, t)
    const fail = () => h.adapter.scripts.push(async function* () { throw new Error('模型接口出错（测试）') })
    await wakeOnce(h, clock, background)
    fail()
    await wakeOnce(h, clock, background)
    assert.equal(handoffs.length, 1, '上次正常结束：这次换了')
    assert.notEqual(h.ctx.reflection.state().last.outcome, 'completed', '这次出错')
    fail()
    await wakeOnce(h, clock, background)
    assert.equal(handoffs.length, 1, '上次出错：不换，接着做')
    assert.match((await inputs()).at(-1).data.content.map(block => block.text).join('\n'), /结束、没做完；这段对话里有它做到哪/)
    await wakeOnce(h, clock, background)
    assert.equal(handoffs.length, 2, '连着两次出错：换')
})


test('后台思考首步准入时让位，撤掉刚放回的旧提示', async t => {
    const { h, hub, reports, clock, background, inputs } = await setup(t)
    const held = Promise.withResolvers()
    const entered = Promise.withResolvers()
    t.after(() => held.resolve())
    const probe = await h.pluginContext('development-fake-reflection-gate')
    let oldId, restoresClaims
    probe.on('agent/pre-step', async (payload, next) => {
        const prompt = payload.messages.find(message => message.source?.kind === 'reflection')
        if (prompt && oldId === undefined) {
            oldId = prompt.id
            restoresClaims = hostHas(payload, 'restoreClaim')
            entered.resolve()
            await held.promise
        }
        return next()
    }, { prepend: true })
    await h.ctx.reflection.tick()
    await withTimeout(entered.promise, '后台提示已领取、仍停在首步准入')
    const agent = h.ctx.agents.get(background())
    const queued = () => [...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(message => message.id)
    assert.ok(!queued().includes(oldId))
    const cancel = agent.cancel.bind(agent)
    let afterCancel
    t.mock.method(agent, 'cancel', (...args) => { cancel(...args); afterCancel = queued() })
    const remove = agent.inbox.remove.bind(agent.inbox)
    let removed
    t.mock.method(agent.inbox, 'remove', id => { const result = remove(id); if (id === oldId) removed = result; return result })
    try {
        hub.followup(createUserMessage({ content: [{ type: 'text', text: '再看一下这个样本' }], source: { kind: 'user', principal: { kind: 'owner' } } }))
        await waitFor(() => afterCancel !== undefined, '前台来信触发后台让位')
        if (restoresClaims) {
            assert.ok(afterCancel.includes(oldId), '取消返回时提示已回箱')
            assert.equal(removed, true, '紧接着撤掉的是刚回箱的提示')
        } else {
            assert.ok(!afterCancel.includes(oldId), '官方宿主取消时不放回已领走的提示')
            assert.notEqual(removed, true, '旧提示已离箱，没有重复撤掉')
        }
        assert.ok(!queued().includes(oldId))
    } finally { held.resolve() }
    await withTimeout(agent.whenIdle(), '后台中止并空闲')
    await withTimeout(hub.whenIdle(), '前台完成')
    await waitFor(() => h.ctx.reflection.state().last?.outcome === 'interrupted', '中止已记录')
    clock.now += (CONFIG.lostAfterMinutes + 1) * 60_000
    await h.ctx.reflection.tick()
    await waitFor(async () => (await h.turnEnds(background())).length === 2, '下一次后台只运行新提示')
    assert.equal(reports.some(report => report.kind === 'reflection/lost'), false)
    const [input, ...extra] = await inputs()
    assert.ok(input && input.data.id !== oldId)
    assert.deepEqual(extra, [])
})
