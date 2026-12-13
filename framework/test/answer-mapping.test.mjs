import test from 'node:test'
import assert from 'node:assert/strict'
import { createAnswerMapping, detectPendingDecisions, formatAnswerMappingHint } from '../core/answer-mapping.js'

const FOUR_DECISIONS = [
    '这几处我自己定了：用灰色封面，页码放右下角。',
    '',
    '要你定的四件：',
    '1. 要印几份？',
    '2. 用多大的纸？',
    '3. 周几送到？',
    '4. 要不要额外留一份？',
].join('\n')
const HINT = '（程序提示，不是用户发言）他这条可能是在回答你上一条里的 4 件事。先逐件写下他的原话和你的读法；没答到的，或者有两种读法的，回去问他，不要替他定；转给别的会话时附上他的原话。'
const OWNER = { source: { kind: 'user', principal: { kind: 'owner' }, intent: 'prompt' } }
const NEW_INPUT = { sessionId: 'main', origin: 'request', messages: [OWNER] }

test('编号与提示文案精确匹配', () => {
    assert.deepEqual(detectPendingDecisions(FOUR_DECISIONS), { count: 4 })
    assert.equal(formatAnswerMappingHint(4), HINT)
    assert.deepEqual(detectPendingDecisions([
        '请确认： **1、 纸张**',
        '    颜色不限。',
        '',
        '  2) 日期',
        '  **3） 份数**',
        '  4. 尺寸',
    ].join('\r\n')), { count: 4 })
    assert.deepEqual(detectPendingDecisions([
        '要你定的两件：',
        '1. 封面',
        '  1. 蓝色',
        '  2. 白色',
        '2. 交付日期',
    ].join('\n')), { count: 2 })
})

test('只保留最后一个合格组，不跨编号断点、标题或中间引导行', () => {
    assert.deepEqual(detectPendingDecisions([
        FOUR_DECISIONS,
        '请你确认：\n1. 蓝色\n2. 绿色\n4. 白色\n3. 灰色',
        '改动如下：\n1. 甲\n2. 乙\n3. 丙',
    ].join('\n\n')), { count: 2 })
    for (const heading of ['## 其他事项', '**其他事项**', '其他事项：']) {
        assert.equal(detectPendingDecisions(`待拍板：\n1. 纸张\n${heading}\n2. 日期`), null)
    }
    assert.equal(detectPendingDecisions('等你定：\n另附背景\n1. 纸张\n2. 日期'), null)
})

test('日常聊天、工作汇报、自定事项和单项编号不匹配', () => {
    for (const text of [
        '午饭吃过了，下午见。',
        '我排查了几个问题：\n1. 字号\n2. 颜色',
        '几个问题：\n1. 字号\n2. 颜色',
        '请你看一下今天的进展：\n1. 印封面\n2. 装订',
        '今天做了三件事：\n1. 排版\n2. 打样\n3. 装订',
        '下面是你确认过的两项安排：\n1. 封面\n2. 纸张',
        '你定好的两件事：\n1. 封面\n2. 纸张',
        '有几件事已经确定：\n1. 封面\n2. 纸张',
        '这几处我自己定了，请你确认收到：\n1. 字号\n2. 颜色',
        '要你定：\n1. 纸张',
        '请确认：\n2. 纸张\n3. 日期',
    ]) assert.equal(detectPendingDecisions(text), null, text)
})

test('下轮等待已排队的收尾，失败和迟到的旧轮不覆盖待答事项', async () => {
    const reads = []
    const mapping = createAnswerMapping({
        roleOf: id => id === 'main' ? 'hub' : id,
        replies: { replyOf(_id, turn) {
            reads.push(turn)
            return { kind: 'reply', text: turn === 2 ? FOUR_DECISIONS : '已经装订好了。' }
        } },
        routes: { get: () => ({ route: { to: 'origin' } }) },
        resolveProvenance: () => ({ speaker: { kind: 'user' } }),
    })
    const { promise, resolve } = Promise.withResolvers()
    const settled = mapping.queueTurnEnd('main', async () => {
        await promise
        await mapping.onTurnSettled('main', 2)
    })
    const previous = mapping.queueTurnEnd('main', () => mapping.onTurnSettled('main', 1))
    const failed = mapping.queueTurnEnd('main', () => { throw new Error('收尾失败') })
    const started = mapping.onTurnStart(NEW_INPUT)
    assert.deepEqual(await mapping.onTurnStart({ ...NEW_INPUT, origin: 'self' }), {})
    assert.deepEqual(reads, [])
    resolve()
    await settled
    await previous
    await assert.rejects(failed, /收尾失败/)
    assert.deepEqual(await started, { context: HINT })
    assert.deepEqual(reads, [2])
    for (const sessionId of ['team', 'worker', 'duty']) {
        await mapping.onTurnSettled(sessionId, 3)
        assert.deepEqual(await mapping.onTurnStart({ ...NEW_INPUT, sessionId }), {})
    }
    assert.deepEqual(reads, [2])
})

test('等待、无定稿、空文本和没有去向的轮保留待答事项', async () => {
    let reply = { kind: 'reply', text: FOUR_DECISIONS }
    let routed = { route: { to: 'origin' } }
    const mapping = createAnswerMapping({
        roleOf: () => 'hub',
        replies: { replyOf: () => reply },
        routes: { get: () => routed },
        resolveProvenance: () => ({ speaker: { kind: 'user' } }),
    })
    await mapping.onTurnSettled('main', 1)
    for (const [index, result] of [
        { kind: 'wait' }, { kind: 'unavailable' }, { kind: 'reply', text: ' ' },
    ].entries()) {
        reply = result
        await mapping.onTurnSettled('main', index + 2)
        assert.deepEqual(await mapping.onTurnStart(NEW_INPUT), { context: HINT })
    }
    reply = { kind: 'reply', text: '装订完了。' }
    routed = null
    await mapping.onTurnSettled('main', 5)
    assert.deepEqual(await mapping.onTurnStart(NEW_INPUT), { context: HINT })
})

async function hubHarness(t) {
    const { createUserMessage, makeHarness, textReply, waitFor } = await import('./harness.mjs')
    const { ownerPromptMessage } = await import('./helpers/prompt-message.mjs')
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const { core } = h.ctx
    await core.sessions.setHub('main', { by: { kind: 'program', plugin: 'test' } })
    let rounds = 0
    async function runTurn(input, ...outputs) {
        h.adapter.scripts.push(...outputs.map(text => () => textReply(text)))
        agent.followup(input)
        rounds += 1
        await waitFor(async () => (await h.turnEnds('main')).length === rounds, `第 ${rounds} 轮结束`)
        await agent.whenIdle()
        const end = (await h.turnEnds('main')).at(-1)
        assert.equal(end.data.reason.kind, 'completed')
        return end.data.turn
    }
    const start = (messages, origin = 'request') => core.hooks.run('turnStart', {
        sessionId: 'main', executor: 'development_fake', turn: rounds + 1, prompt: '输入', messages, origin,
    })
    return { h, core, runTurn, start, ownerPromptMessage, createUserMessage }
}

test('核心集成：内部轮保留待答事项，本人合批与分批连发均附提示，普通回复清除状态', async t => {
    const { h, core, runTurn, start, ownerPromptMessage, createUserMessage } = await hubHarness(t)
    const questionTurn = await runTurn(ownerPromptMessage('印样怎么安排？'), FOUR_DECISIONS)
    assert.equal((await core.outcomeOf('main', questionTurn)).text, FOUR_DECISIONS)
    const internal = createUserMessage({
        content: [{ type: 'text', text: '草稿已同步' }],
        source: { kind: 'agent-message', senderSessionId: 'worker', reply: { to: 'none' } },
    })
    const internalTurn = await runTurn(internal, '内部记录已更新。')
    assert.deepEqual((await core.turnRoute('main', internalTurn)).route, { to: 'none' })
    assert.equal((await core.outcomeOf('main', internalTurn)).kind, 'reply')
    assert.deepEqual(await start([OWNER]), { context: HINT })

    const dutyNotice = createUserMessage({
        content: [{ type: 'text', text: '样品已送达。' }],
        source: { kind: 'agent-message', senderSessionId: 'duty', reply: { to: 'origin' } },
    })
    const silentTurn = await runTurn(dutyNotice, '[不发]')
    assert.deepEqual((await core.turnRoute('main', silentTurn)).route, { to: 'origin' })
    assert.equal((await core.outcomeOf('main', silentTurn)).kind, 'silent')

    const followup = { source: { kind: 'user', speakerOrigin: 'host', speaker: { kind: 'user' }, intent: 'prompt' } }
    const otherSources = [
        { kind: 'agent-message', senderSessionId: 'duty' },
        { kind: 'team-up', speaker: { kind: 'session', sessionId: 'team' } },
        { kind: 'schedule', speaker: { kind: 'program', plugin: 'schedule' } },
        { kind: 'notice', speaker: { kind: 'program', plugin: 'test' } },
        { kind: 'user', principal: { kind: 'external' }, speaker: { kind: 'user' } },
    ]
    for (const source of otherSources) assert.deepEqual(await start([{ source: { ...source, intent: 'prompt' } }]), {})
    assert.deepEqual(await start([{ source: { ...OWNER.source, intent: 'context' } }]), {})
    assert.deepEqual(await start([OWNER], 'self'), {})
    assert.deepEqual(await start([OWNER]), { context: HINT })
    assert.deepEqual(await start([OWNER, followup]), { context: HINT })
    for (const message of [OWNER, followup, OWNER, followup]) {
        assert.deepEqual(await start([message]), { context: HINT })
    }

    await runTurn(ownerPromptMessage('纸用 A4。'), '纸张记下了。')
    assert.ok(h.adapter.requests.at(-1).messages.some(message => message.content.some(block => block.text === HINT)))
    assert.deepEqual(await start([OWNER]), {})
})

test('核心集成：[照发] 采用四题草稿作为定稿并附提示', async t => {
    const { core, runTurn, start, ownerPromptMessage } = await hubHarness(t)
    core.hooks.on('turnEnd', () => ({ reason: '请再核对纸张选项', sentinel: true }), { id: 'test-check' })
    const turn = await runTurn(ownerPromptMessage('还有哪些要定？'), FOUR_DECISIONS, '[照发]')
    assert.deepEqual(await core.outcomeOf('main', turn), { kind: 'reply', text: FOUR_DECISIONS, disposition: 'pass' })
    assert.deepEqual(await start([OWNER]), { context: HINT })
})
