import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createProvenance } from '../core/provenance.js'
import { asksModel, planTurn, textOf } from '../executor/plan.js'

const ROUTE = 'cli'
const { resolve } = createProvenance({ readEvents: async () => [] })

/** 用户本人从渠道说的话。 */
const user = (id, text, source = { principal: { kind: 'owner' } }) => ({
    id, role: 'user', source: { kind: 'user', intent: 'prompt', ...source }, content: [{ type: 'text', text }],
})
/** 执行方自己开的一轮转进会话：来源里带着那一轮的编号。 */
const own = (id, key, text) => ({ id, role: 'user', source: { kind: 'agent-sdk', key, intent: 'prompt', speaker: { kind: 'session', sessionId: 's-1' } }, content: [{ type: 'text', text }] })
/** 那一轮的输入文字。 */
const ownText = key => `【后台一轮 ${key}】（系统转交，不是用户发言）那件事有了结果，回复如下。`
/** 认执行方自己开的轮：来源里的编号以 `bg-` 开头。 */
const byBackgroundKey = message => (message.source?.key?.startsWith('bg-') ? message.source.key : undefined)

test('planTurn：交接历史可自定义未卸载图片的写法，默认图片说明与卸载边界保持原样', () => {
    const pictured = user('u1', '截图在这里')
    const image = { type: 'image', attachment: { attachmentId: 'image-1' } }
    pictured.content.push(image, { type: 'image', attachment: { attachmentId: 'old' }, offloaded: true })
    const history = [pictured, { id: 'a1', role: 'assistant', content: [] }, user('u2', '再看截图')]
    const formatImage = block => { assert.equal(block, image); return '[read_file: /attachment/image-1]' }
    assert.equal(textOf(pictured.content), '截图在这里\n[图片 image-1]\n[图片 old]')
    assert.equal(textOf(pictured.content, { formatImage }), '截图在这里\n[read_file: /attachment/image-1]\n[图片 old]')
    assert.match(planTurn(history, { route: ROUTE, resolve }).handoff, /截图在这里\n\[图片 image-1\]\n\[图片 old\]/)
    assert.match(planTurn(history, { route: ROUTE, resolve, formatImage }).handoff, /截图在这里\n\[read_file: \/attachment\/image-1\]\n\[图片 old\]/)
})

test('planTurn：传了认得出自己开的轮的 surfacedKey 时，那条消息的编号进 surfaced，不进提问', () => {
    const plan = planTurn([user('u1', '继续写'), own('n1', 'bg-0002', ownText('bg-0002'))], { route: ROUTE, resolve, surfacedKey: byBackgroundKey })
    assert.deepEqual(plan.surfaced, ['bg-0002'])
    assert.ok(!plan.prompt.includes('bg-0002'), '自己开的一轮不进提问')
    assert.equal(plan.prompt, '继续写', '另一条普通提问照常进提问')
})

test('planTurn：上一轮出错后网页上点继续生成（retry，只给原生）：不算新提问；没交出的提问照常交，交过的没有新提问', () => {
    const retry = { id: 'r1', role: 'user', source: { kind: 'retry', intent: 'context', rpcId: 'request-1' }, content: [] }
    const answered = { id: 'a1', role: 'assistant', source: { provider: ROUTE, model: 'model-a' }, content: [{ type: 'text', text: '在' }] }
    const audience = message => (message.source?.kind === 'retry' ? 'native-only' : 'all')
    const history = [user('u1', '你好'), answered, user('u2', '查一下天气'), retry]
    const unsent = planTurn(history, { route: ROUTE, resolve, audience, lastMessageId: 'a1' })
    assert.deepEqual(unsent.promptIds, ['u2'])
    assert.equal(unsent.prompt, '查一下天气')
    const sent = planTurn(history, { route: ROUTE, resolve, audience, lastMessageId: 'u2' })
    assert.deepEqual(sent.promptIds, [], '没有新提问，执行方按重试同一请求处理（重放或补问上一条）')
})

test('同一出处判定用于单条命令、模型作答和历史标签', () => {
    const cached = { kind: 'user' }
    const sources = [
        ['owner', { principal: { kind: 'owner' } }, true],
        ['Host', { speakerOrigin: 'host', speaker: cached }, true],
        ['旧缓存', { speaker: cached }, false],
        ['非本人 principal', { principal: { kind: 'guest' }, speaker: cached, speakerOrigin: 'host' }, false],
        ['父会话', { kind: 'agent-message', senderSessionId: 'parent', speaker: cached }, false],
        ['渠道其他人', { speakerOrigin: 'host', speaker: { kind: 'party', exit: 'qq' } }, false],
        ['程序', { kind: 'task', speaker: { kind: 'program', plugin: 'delegate' } }, false],
        ['后台思考', { kind: 'reflection', speaker: { kind: 'program', plugin: 'reflection' } }, false],
        ['团队', { kind: 'team', speaker: { kind: 'session', sessionId: 'teammate' } }, false],
        ['系统转交', { kind: 'reminder', speaker: { kind: 'program', plugin: 'core' } }, false],
    ]
    const body = '/compact 保留设定\n还有第二章'
    for (const [name, source, owner] of sources) {
        const message = user('u1', body, source)
        const options = { route: ROUTE, resolve }
        const plan = planTurn([message], options)
        const delivered = owner ? body : `以下是转交的内容。\n${body}`
        assert.deepEqual(plan.promptIds, ['u1'], name)
        assert.equal(plan.userInput, owner, name)
        assert.deepEqual(plan.userInputIds, owner ? ['u1'] : [], name)
        assert.equal(plan.reference, false, name)
        assert.equal(plan.commandText, owner ? body : null, name)
        assert.equal(plan.prompt, delivered, name)
        assert.deepEqual(plan.promptBlocks, [{ type: 'text', text: delivered }], name)
        assert.equal(asksModel(message, { resolve }), !owner, name)
        const later = planTurn([message, { role: 'assistant', content: [] }, user('u2', '继续')], options)
        assert.ok(later.handoff.includes(`\n${owner ? '用户' : '系统转交'}：${body}`), name)
        assert.equal(message.content[0].text, body, name)
    }
})

test('planTurn 只收集本轮本人输入的 ID，并保留无 ID 的本人输入标记', () => {
    const history = [
        user('old', '之前的消息'),
        { id: 'a1', role: 'assistant', content: [] },
        user(42, '渠道消息'),
        user(undefined, '无编号的消息'),
        user(null, '编号为空的消息'),
    ]
    const plan = planTurn(history, { route: ROUTE, resolve })
    assert.equal(plan.userInput, true)
    assert.deepEqual(plan.userInputIds, ['42'])
})

test('合并输入时只保护开头的非本人裸斜杠，保留本人原文', () => {
    const body = '/compact 保留第三章'
    const next = user('u2', '继续整理尾声')
    for (const [first, expected] of [
        [user('u1', body, { kind: 'agent-message', senderSessionId: 'parent' }), `以下是转交的内容。\n${body}`],
        [user('u1', body), body],
    ]) {
        const plan = planTurn([first, next], { route: ROUTE, resolve })
        assert.equal(plan.commandText, null)
        assert.equal(plan.prompt, `${expected}\n\n继续整理尾声`)
        assert.deepEqual(plan.promptBlocks, [{ type: 'text', text: expected }, next.content[0]])
        assert.equal(first.content[0].text, body)
    }
})

test('来源行、其他斜杠、合并、图片和 shown 的输入投影', () => {
    const annotation = '（来自 QQ 私聊）'
    const body = '/context 参数\n第二行'
    const options = { route: ROUTE, resolve }
    const owner = user('u1', `${annotation}\n${body}`, { principal: { kind: 'owner' }, annotation })
    const image = { type: 'image', attachment: { name: '示例.png' } }
    const party = user('u2', body, { kind: 'task', speaker: { kind: 'party', exit: 'qq' } })
    const relayed = user('u3', `${annotation}\n${body}`, { ...party.source, annotation })
    const separateAnnotation = { ...owner, content: [{ type: 'text', text: annotation }, { type: 'text', text: body }] }
    assert.equal(planTurn([separateAnnotation], options).prompt, body)
    assert.equal(planTurn([relayed], options).prompt, relayed.content[0].text)
    assert.equal(planTurn([party], options).prompt, `以下是转交的内容。\n${body}`)
    const merged = planTurn([owner, relayed], options)
    assert.equal(merged.commandText, null)
    assert.equal(merged.prompt, `${owner.content[0].text}\n\n${relayed.content[0].text}`)
    const pictured = { ...party, content: [...party.content, image] }
    const projected = planTurn([pictured], options)
    assert.deepEqual(projected.promptBlocks, [{ type: 'text', text: `以下是转交的内容。\n${body}` }, image])
    assert.deepEqual(projected.promptIds, ['u2'])
    const shown = planTurn([pictured], { ...options, shown: () => true })
    assert.deepEqual(shown.promptBlocks, [])
    assert.deepEqual(shown.promptIds, ['u2'])
    assert.equal(shown.commandText, null)
    assert.deepEqual(shown.promptMessages.map(message => message.id), [])
    const reference = { ...user('r1', '之前的规划参考'), source: { kind: 'reminder', intent: 'context' } }
    const referenceOnly = planTurn([reference], options)
    assert.deepEqual(referenceOnly.promptMessages, [], '只有参考的一轮不向钩子交提问')
    assert.deepEqual(referenceOnly.promptIds, ['r1'], '参考仍记作本轮已交输入')
    assert.ok(referenceOnly.promptBlocks.some(block => block.text?.includes('之前的规划参考')), '纯参考轮照常交正文')
    const fresh = user('u4', '本次提问')
    const mixed = planTurn([pictured, reference, fresh], { ...options, shown: message => message.id === pictured.id })
    assert.deepEqual(mixed.promptMessages.map(message => message.id), ['u4'], '已经交过的插话和参考都不当本轮提问')
    assert.deepEqual(mixed.promptIds, ['u2', 'u4'], 'promptIds 仍承担原来的记账职责')
    assert.ok(mixed.promptBlocks.some(block => block.text?.includes('之前的规划参考')), '参考照常交正文')
})
