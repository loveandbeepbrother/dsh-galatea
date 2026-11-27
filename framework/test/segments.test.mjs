/**
 * 核心：上下文段。原生走上游真实的 system-prompt 组装；别的执行方的开头与变更说明按核心记下的版本比。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { executorGuidance } from '../executor/guidance.js'
import { EXECUTOR_GUIDANCE_SEGMENT } from '../core/index.js'
import { createUserMessage, makeHarness, waitFor } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'test' })

function promptMessage(text) {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

async function runTurn(h, sessionId, agent, text) {
    const before = (await h.turnEnds(sessionId)).length
    agent.followup(promptMessage(text))
    await waitFor(async () => (await h.turnEnds(sessionId)).length === before + 1, `${sessionId} 第 ${before + 1} 轮`)
    return (await h.turnEnds(sessionId)).at(-1)
}

/**
 * 最近一次模型请求里的运行时快照。
 */
function runtimeSnapshots(h) {
    // 按来源认快照：上游 0.2.2-rc.5 改了快照的开头文字，包进 <system-reminder>。
    return h.adapter.requests.at(-1).messages
        .filter(message => message.role === 'user' && message.source?.kind === 'runtime-context')
        .map(message => message.content.map(block => block.text ?? '').join(''))
}

function systemPrompt(h) {
    return h.adapter.requests.at(-1).messages
        .filter(message => message.role === 'system')
        .flatMap(message => message.content.map(block => block.text ?? '')).join('\n\n')
}

test('执行方说明：原生系统提示包含说明和配置补充，别的执行方开对话不带这段', async (t) => {
    const nativeParams = {
        opening: '你的人格、长期认知、常驻记忆、记忆目录、待告知留言和各插件的约定等在系统提示和运行时上下文里，每次请求都是最新版本；',
        toolsFrom: '名字都以 `assistant_` 开头',
        background: '放到后台的子代理或命令有了结果时，你会自己接着处理一轮；这一轮最后的那段文字同样是回复，像平常一样说就好。',
    }
    const guidance = executorGuidance(nativeParams)
    const append = '原生专属的编出补充'
    const h = await makeHarness(t, { coreConfig: { nativeSystemAppend: append } })
    const agent = await h.createSession('native-guidance')
    const opening = await h.ctx.core.segments.open('other-executor', 'hub')
    assert.equal(opening.some(entry => entry.name === EXECUTOR_GUIDANCE_SEGMENT), false)

    await runTurn(h, 'native-guidance', agent, '编出的输入')
    const normalized = text => text.replace(/\s+/g, ' ').trim()
    assert.ok(normalized(systemPrompt(h)).includes(normalized(`${guidance}\n${append}`)))
    assert.equal(systemPrompt(h).includes(`${append}\n\n`), false, '附加文字后没有多余空行')

    const withoutAppend = await makeHarness(t)
    const plainAgent = await withoutAppend.createSession('native-guidance-plain')
    await runTurn(withoutAppend, 'native-guidance-plain', plainAgent, '另一条编出输入')
    assert.ok(normalized(systemPrompt(withoutAppend)).includes(normalized(executorGuidance(nativeParams))), '没有配置时原生段正好是共用说明')
})

test('原生：段按会话异步现算、空的不交，每一步都是最新的；登记它的插件卸下时段跟着撤掉', async (t) => {
    const h = await makeHarness(t)
    const hub = await h.createSession('hub')
    const work = await h.createSession('work')
    await h.ctx.core.sessions.setHub('hub', { by: BY })
    const probe = await h.pluginContext('probe-segments')
    let version = 1
    probe.core.segment({
        name: 'probe-messages',
        order: 9_000,
        audience: 'opening',
        text: async ({ sessionId, role }) => {
            await new Promise(resolve => setTimeout(resolve, 5))
            return role === 'hub' ? `待告知留言 v${version}（${sessionId}）` : ''
        },
    })
    assert.throws(() => probe.core.segment({ name: 'probe-messages', order: 1, audience: 'opening', text: () => '' }), /已经登记过/)

    await runTurn(h, 'hub', hub, '一')
    assert.ok(systemPrompt(h).includes('待告知留言 v1（hub）'), '中枢有这段')
    await runTurn(h, 'work', work, '一')
    assert.ok(!systemPrompt(h).includes('待告知留言 v1'), '别的会话算出来是空，不交')

    version = 2
    await runTurn(h, 'hub', hub, '二')
    assert.ok(systemPrompt(h).includes('待告知留言 v2'), '每一步重新算')

    await probe.fiber.dispose()
    await runTurn(h, 'hub', hub, '三')
    assert.ok(!systemPrompt(h).includes('待告知留言 v2'), '插件卸下，段跟着撤')
})

test('段算的时候出错：note 写一句读取失败并报异常；fail 让这一步失败', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    const withdraw = h.ctx.core.segment({ name: '记忆目录', order: 9_100, audience: 'opening', text: () => { throw new Error('目录文件坏了') } })
    await runTurn(h, 'main', agent, '一')
    assert.ok(systemPrompt(h).includes('（记忆目录 这一轮读取失败）'), '不给空串')
    assert.ok(reports.some(entry => entry.kind === 'core/segment-failed' && entry.text.includes('目录文件坏了')))
    withdraw()

    h.ctx.core.segment({ name: '心智', order: 9_200, audience: 'opening', onError: 'fail', text: async () => { throw new Error('人格文件读不出') } })
    const failed = await runTurn(h, 'main', agent, '二')
    assert.equal(failed.data.reason.kind, 'error')
    assert.match(JSON.stringify(failed.data.reason), /心智 读取失败/)
})

test('原生分开组装静态段和动态段，附提醒的出现、更新和清空均不重贴快照', async (t) => {
    const h = await makeHarness(t)
    const agent = await h.createSession('main')
    const persona = 'development_fake 静态心智 {{literal}}'
    let memory = 'development_fake 记忆目录 v1'
    h.ctx.core.segment({ name: 'mind', order: 300, audience: 'opening', nativeTarget: 'section', text: async () => persona })
    h.ctx.core.segment({ name: 'between-us', order: 200, audience: 'opening', text: () => 'development_fake 我们之间' })
    h.ctx.core.segment({ name: 'empty-section', order: 400, audience: 'opening', text: () => '' })
    h.ctx.core.segment({ name: 'memory-index', order: 9_400, audience: 'opening', nativeTarget: 'context', text: async () => memory })
    assert.throws(() => h.ctx.core.segment({ name: 'bad-target', order: 1, audience: 'opening', nativeTarget: 'other', text: () => '' }), /nativeTarget/)
    const assemble = () => h.ctx.systemPrompt.assemble({ agent, scope: agent })
    const baseline = await assemble()
    const names = baseline.sections.map(entry => entry.name)
    assert.deepEqual(names.filter(name => ['mind', 'between-us', 'memory-index', 'empty-section'].includes(name)), ['between-us', 'mind'])
    assert.deepEqual(baseline.sections.find(entry => entry.name === 'mind'), { name: 'mind', text: persona, interpolate: false })
    assert.deepEqual(baseline.contexts, [{ name: 'memory-index', text: memory, interpolate: false }])

    await runTurn(h, 'main', agent, '基线')
    const snapshots = runtimeSnapshots(h)
    assert.equal(snapshots.length, 1)
    assert.match(snapshots[0], /记忆目录 v1/)
    for (const [label, change] of [
        ['出现', () => h.ctx.core.attach('main', 'usage', 'development_fake 用量 v1')],
        ['更新', () => h.ctx.core.attach('main', 'usage', 'development_fake 用量 v2')],
        ['清空', () => h.ctx.core.detach('main', 'usage')],
    ]) {
        await change()
        const current = await assemble()
        assert.deepEqual(current.sections, baseline.sections, label)
        assert.deepEqual(current.contexts, baseline.contexts, label)
    }
    await h.ctx.core.attach('main', 'usage', 'development_fake 下一条提醒')
    await runTurn(h, 'main', agent, '交付提醒')
    assert.deepEqual(runtimeSnapshots(h), snapshots)
    await waitFor(() => !h.ctx.core.pending('main', 'usage'), '提醒签收')
    await runTurn(h, 'main', agent, '提醒已清空')
    assert.deepEqual(runtimeSnapshots(h), snapshots)
    memory = 'development_fake 记忆目录 v2'
    await runTurn(h, 'main', agent, '动态段更新')
    assert.ok(systemPrompt(h).includes(persona))
    assert.match(runtimeSnapshots(h).at(-1), /记忆目录 v2/)
    assert.ok(runtimeSnapshots(h).every(text => !text.includes(persona)))
    assert.equal((await h.events('main')).filter(event => event.type === 'user/message' && event.data.source?.kind === 'runtime-context').length, 2)
})

test('别的执行方：open 给开头的全文；changes 按 onChange 给变更说明，没了的作废，压缩后补全文；重启不丢', async (t) => {
    const h = await makeHarness(t)
    const texts = { persona: '人格 v1', memory: '记忆目录：A', messages: '留言：一条', native: '原生运行环境' }
    const register = () => [
        h.ctx.core.segment({ name: '人格', order: 1, audience: 'opening', onChange: 'notice', noticeText: '（人格已更新，要看全文用 mind_read）', text: () => texts.persona }),
        h.ctx.core.segment({ name: '记忆目录', order: 2, audience: 'opening', onChange: (prev, next) => `记忆目录从「${prev}」变成「${next}」`, text: () => texts.memory }),
        h.ctx.core.segment({ name: '待告知留言', order: 3, audience: 'opening', text: () => texts.messages }),
        h.ctx.core.segment({ name: '原生环境', order: 4, audience: 'native-only', text: () => texts.native }),
    ]
    register()
    const opening = await h.ctx.core.segments.open('cc-conv-1', 'hub')
    assert.deepEqual(opening.map(entry => entry.name), ['人格', '记忆目录', '待告知留言'], '只给开头要有的')
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv-1', 'hub'), [], '没变不提')

    texts.persona = '人格 v2'
    texts.memory = '记忆目录：A、B'
    texts.messages = ''
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv-1', 'hub'), [
        '（人格已更新，要看全文用 mind_read）',
        '记忆目录从「记忆目录：A」变成「记忆目录：A、B」',
        '（待告知留言已经没有了，以前给你的旧版本作废）',
    ])

    texts.memory = '记忆目录：A、B、C'
    assert.deepEqual(await h.ctx.core.segments.changes('cc-conv-1', 'hub'), ['记忆目录从「记忆目录：A、B」变成「记忆目录：A、B、C」'], '会话自己改的不提，由核心按端点的调用算，见 endpoint.test.mjs')

    // 重启核心：每个对话看到的版本存在核心的存储里。
    await h.unmountCore()
    await h.mountCore()
    register()
    texts.messages = '留言：又一条'
    const compacted = await h.ctx.core.segments.changes('cc-conv-1', 'hub', { compacted: true })
    assert.deepEqual(compacted, [
        '【人格（对话开始以来改过，压缩后补全文）】\n人格 v2',
        '【记忆目录（对话开始以来改过，压缩后补全文）】\n记忆目录：A、B、C',
        '【待告知留言（对话开始以来改过，压缩后补全文）】\n留言：又一条',
    ])
    const fresh = await h.ctx.core.segments.changes('cc-conv-2', 'hub')
    assert.equal(fresh.length, 3, '没 open 过的对话按刚开对话处理，给开头的全文')
})

test('上游的段：登记了给谁的按登记的，没登记的当开头要有的照交，报一次', async (t) => {
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(entry => reports.push(entry))
    h.ctx.core.segments.declareSegment('sandbox:policy', { audience: 'native-only' })
    assert.equal(h.ctx.core.segments.audienceOf('sandbox:policy'), 'native-only')
    assert.equal(h.ctx.core.segments.audienceOf('somebody:new'), 'opening')
    assert.equal(h.ctx.core.segments.audienceOf('somebody:new'), 'opening')
    assert.equal(reports.filter(entry => entry.kind === 'core/undeclared-segment').length, 1)
    assert.equal(h.ctx.core.segments.audienceOf(EXECUTOR_GUIDANCE_SEGMENT), 'native-only', '框架自己的段按自己的 audience')
})

test('读取失败不算内容变了：成功、失败一轮、恢复，三轮的说明；开对话时就失败的段恢复后给全文', async (t) => {
    const h = await makeHarness(t)
    let broken = false
    let memory = '记忆目录：A'
    let persona = '人格 v1'
    let personaBroken = true
    h.ctx.core.segment({ name: '记忆目录', order: 1, audience: 'opening', onChange: (prev, next) => `记忆目录从「${prev}」变成「${next}」`, text: () => {
        if (broken) throw new Error('目录文件坏了')
        return memory
    } })
    h.ctx.core.segment({ name: '人格', order: 2, audience: 'opening', onChange: 'notice', text: () => {
        if (personaBroken) throw new Error('人格文件读不出')
        return persona
    } })

    const opening = await h.ctx.core.segments.open('conv', 'hub')
    assert.deepEqual(opening.map(entry => entry.text), ['记忆目录：A', '（人格 这一轮读取失败）'], '开对话时失败的照样交出失败那句')

    broken = true
    assert.deepEqual(await h.ctx.core.segments.changes('conv', 'hub'), [
        '（记忆目录这一轮读取失败，沿用之前的版本）',
        '（人格这一轮读取失败）',
    ], '失败一轮：只说读取失败，不说已更新')

    broken = false
    personaBroken = false
    assert.deepEqual(await h.ctx.core.segments.changes('conv', 'hub'), [
        '【人格已更新，下面是全文】\n人格 v1',
    ], '恢复：记忆目录没变不提；开对话时就失败的人格按新出现的段给全文')

    broken = true
    memory = '记忆目录：A、B'
    assert.deepEqual(await h.ctx.core.segments.changes('conv', 'hub', { compacted: true }), [
        '（记忆目录这一轮读取失败，沿用之前的版本）',
        '【人格（对话开始以来改过，压缩后补全文）】\n人格 v1',
    ], '压缩后补全文时跳过读取失败的段')
    broken = false
    assert.deepEqual(await h.ctx.core.segments.changes('conv', 'hub'), ['记忆目录从「记忆目录：A」变成「记忆目录：A、B」'], '恢复后按真内容比')
})
