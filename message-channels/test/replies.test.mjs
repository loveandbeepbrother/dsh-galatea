import assert from 'node:assert/strict'
import test from 'node:test'
import { englishAsides, extractReplyBatches, extractSessionTurns, incomingFingerprintOf, inputOrigin, latestDesktopInput, replyLanguageOf, userLanguageOf } from '../replies.js'
import { defaultReply } from '../../framework/core/outcome.js'
import { createProvenance } from '../../framework/core/provenance.js'

const { resolve } = createProvenance({ readEvents: async () => [] })

/**
 * 像框架核心一样给输入写出处：渠道准入的带 `via`（用户本人说的是 user，渠道自己放进来的是渠道插件），
 * 外部调用方经外部入口说的是外部调用方，其余带请求号的是用户本人在桌面上说的。
 */
function stampedSource(rpcId) {
    const via = { exit: 'qq', label: 'QQ 私聊' }
    const source = { kind: 'user', rpcId, speakerOrigin: 'host' }
    if (rpcId.startsWith('channel-relay:1:')) return { ...source, speaker: { kind: 'program', plugin: 'message-channels-framework' }, via }
    if (rpcId.startsWith('channel-ingress:1:') || rpcId.startsWith('req-')) return { ...source, speaker: { kind: 'user' }, via }
    if (rpcId.startsWith('external:')) return { ...source, speaker: { kind: 'external', name: 'dev' } }
    return { ...source, speaker: { kind: 'user' } }
}

const message = (seq, rpcId, kind = 'user') => ({ type: 'user/message', seq, time: seq * 1000, data: { source: kind === 'user' ? stampedSource(rpcId) : { kind, rpcId, speaker: { kind: 'program', plugin: kind } } } })

/** 普通回复按框架核心的完整默认规则读取。 */
const eventReply = (events, turn) => defaultReply(events, turn)

test('桌面输入：渠道转入、外部调用方转来的消息和非用户来源都不算，只认用户在桌面上发的', () => {
    const events = [
        message(1, 'desktop-1'),
        message(2, 'channel-ingress:1:abc'),
        message(3, 'external:0f1e'),
        message(4, 'gemini', 'other-plugin'),
    ]
    assert.deepEqual(latestDesktopInput(events, [{ requestId: 'channel-ingress:1:abc' }], { resolve }), { seq: 1, time: 1000 })
    assert.equal(latestDesktopInput(events.slice(1), [{ requestId: 'channel-ingress:1:abc' }], { resolve }), null)
})

/** 一串真实形状的会话事件：每轮 turn/start → 输入 → 模型文字 → turn/end。 */
function sessionEvents(turns) {
    const events = []
    const push = (type, data) => {
        const event = { type, seq: events.length, time: 1000 + events.length, data }
        events.push(event)
        return event
    }
    turns.forEach(({ inputs = [], texts = [], end = 'completed' }, turn) => {
        push('turn/start', { turn })
        for (const rpcId of inputs) push('user/message', { id: `u-${turn}-${rpcId}`, role: 'user', content: [{ type: 'text', text: '话' }], source: stampedSource(rpcId) })
        texts.forEach((text, step) => push('assistant/message', { turn, message: { id: `a-${turn}-${step}`, role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text, source: { kind: 'model' } }] } }))
        push('turn/end', { turn, reason: { kind: end } })
    })
    return events
}

test('中枢没有渠道输入的轮：用户的话所在那一轮失败、之后还没有哪一轮正常结束时，接着的一轮算用户触发（例如额度恢复后的唤醒）；转交那一轮失败不算', () => {
    const events = sessionEvents([
        { inputs: ['req-user'], end: 'error' },
        { inputs: ['quota-wake'].map(() => 'external:wake'), texts: ['接着回你'] },
        { texts: ['之后的后台一轮'] },
        { inputs: ['req-relay'], end: 'error' },
        { texts: ['转交失败之后'] },
    ])
    const records = [{ requestId: 'req-user', platformMessageId: 'm-9' }, { requestId: 'req-relay', platformMessageId: 'relay:task-1' }]
    assert.deepEqual(extractSessionTurns(events, events, records, { resolve, replyOf: turn => eventReply(events, turn) }).map(item => [item.text, item.byUser]),
        [['接着回你', true], ['之后的后台一轮', false], ['转交失败之后', false]])
})

test('出口检查：一两行、完全不含中文的句子算英文旁白；代码、命令、路径、网址、引用和夹着中文的不算', () => {
    const text = [
        'Now read the config file and check the proxy.',
        '',
        '好的，配置我看完了。',
        '',
        '```\nconst a = 1 // some english comment here\n```',
        '',
        'git commit -m "fix the thing now"',
        '',
        '> The quick brown fox jumps over the lazy dog.',
        '',
        '"To be or not to be, that is the question."',
        '',
        'D:\\work\\dsh\\packages',
        '',
        'See https://example.com/docs for details',
        '',
        'Let me check this 文件 first.',
        '',
        'line one of three english words here',
        'line two of three english words here',
        'line three of three english words here',
    ].join('\n')
    assert.deepEqual(englishAsides(text), ['Now read the config file and check the proxy.'])
    assert.deepEqual(englishAsides('全是中文的回复。'), [])
})

test('输入从哪来：渠道收件表识别原件，核心解析作者', () => {
    const via = { exit: 'qq', label: 'QQ 私聊' }
    const cached = { kind: 'user', speaker: { kind: 'user' } }
    const owner = { kind: 'user', principal: { kind: 'owner' } }
    const host = { ...cached, speakerOrigin: 'host' }
    const party = { ...host, speaker: { kind: 'party', exit: 'qq', name: '群友' } }
    const nonOwner = { ...host, principal: { kind: 'external', name: 'dev' } }
    const channel = new Map([['original', true], ['relayed', false]])
    const origin = source => inputOrigin(source, channel, { resolve })
    assert.deepEqual(origin({ ...owner, rpcId: 'original' }), { from: 'channel', own: true })
    assert.deepEqual(origin({ ...owner, rpcId: 'relayed', via }), { from: 'channel', own: false })
    for (const source of [cached, nonOwner, party]) {
        assert.deepEqual(origin({ ...source, rpcId: 'original' }), { from: 'channel', own: false })
        assert.deepEqual(origin({ ...source, rpcId: 'fresh', via }), { from: 'channel', own: false })
        assert.equal(origin({ ...source, rpcId: 'desktop' }), null)
    }
    assert.deepEqual(origin({ ...host, rpcId: 'fresh', via }), { from: 'channel', own: true })
    assert.deepEqual(origin({ ...owner, rpcId: 'desktop' }), { from: 'desktop', own: true })
    assert.deepEqual(origin({ ...host, rpcId: 'desktop' }), { from: 'desktop', own: true })
    assert.equal(origin({ kind: 'message-channels-session', deliveryKey: 'group-moved-1', speaker: { kind: 'session', sessionId: 'hub' }, via }), null)
    assert.equal(origin({ kind: 'user', rpcId: 'old-1' }), null)
    assert.equal(origin(undefined), null)
})

test('会话回合使用核心作者，并保持本地回复和接续规则', () => {
    const events = sessionEvents([
        { inputs: ['req-unowned'], end: 'error' },
        { texts: ['后台回合'] },
        { inputs: ['cached', 'external', 'owner', 'local', 'delegated', 'party'], texts: ['正常回复'] },
    ])
    const cached = { kind: 'user', speaker: { kind: 'user' } }
    const owner = { kind: 'user', principal: { kind: 'owner' } }
    const sources = {
        'req-unowned': cached,
        cached,
        external: { ...cached, principal: { kind: 'external', name: 'dev' } },
        owner,
        local: { ...owner, reply: { to: 'none' } },
        delegated: { ...cached, kind: 'agent-message', senderSessionId: 'parent' },
        party: { kind: 'user', speakerOrigin: 'host', speaker: { kind: 'party', exit: 'qq' } },
    }
    for (const event of events.filter(item => item.type === 'user/message')) {
        const { rpcId } = event.data.source
        event.data.source = { ...sources[rpcId], rpcId }
    }
    const records = [{ requestId: 'req-unowned', platformMessageId: 'original' }]
    const turns = extractSessionTurns(events, events, records, { resolve, replyOf: turn => eventReply(events, turn) })
    assert.deepEqual(turns.map(item => [item.byUser, item.desktop]), [[false, false], [true, true]])
    assert.deepEqual(turns[1].speakers, {
        'u-2-cached': 'unknown', 'u-2-external': 'unknown', 'u-2-owner': 'user',
        'u-2-local': 'user', 'u-2-delegated': 'session', 'u-2-party': 'party',
    })
    const ownerEvent = events.find(event => event.data.id === 'u-2-owner')
    const ownerIndex = events.indexOf(ownerEvent)
    assert.deepEqual(latestDesktopInput(events.slice(0, ownerIndex + 1), records, { resolve }), { seq: ownerEvent.seq, time: ownerEvent.time })
    const withoutOwner = events.filter(event => event !== ownerEvent)
    assert.deepEqual(extractSessionTurns(withoutOwner, withoutOwner, records, { resolve, replyOf: turn => eventReply(events, turn) })
        .map(item => [item.byUser, item.desktop]), [[false, false], [false, false]])
})

/* ------------------------------------------------------------------ 核心结果驱动的两条回复提取路径 */

/**
 * 一轮渠道会话：渠道输入「提问」→ 步骤 → turn/end，并给出与原件对得上的收件表。
 * `steps` 的每项 `{ text }` 是模型写的一段。
 */
function channelTurn(steps, turn) {
    const events = []
    const push = (type, data) => {
        const event = { type, seq: events.length, time: 1000 + events.length, data }
        events.push(event)
        return event
    }
    const inserted = push('agent/inbox/spliced', {
        inserted: [{ id: 'native-1', role: 'user', content: [{ type: 'text', text: '提问' }], source: { kind: 'user', rpcId: 'req-1' } }],
    })
    push('turn/start', { turn })
    push('user/message', { id: 'native-1', role: 'user', content: [{ type: 'text', text: '提问' }], source: { kind: 'user', rpcId: 'req-1' } })
    steps.forEach(({ text }, index) => {
        const content = [{ type: 'text', text, source: { kind: 'model' } }]
        push('assistant/message', { turn, message: { id: `asst-${index}`, role: 'assistant', source: { kind: 'model' }, content } })
    })
    push('turn/end', { turn, reason: { kind: 'completed' } })
    const base = {
        platform: 'qq', accountId: 'account-1', conversationId: 'owner-1', senderId: 'owner-1',
        platformMessageId: 'm-1', bindingId: 'binding-1', requestId: 'req-1', nativeMessageId: 'native-1',
        nativeSeq: inserted.seq, anchorKey: 'anchor-1', state: 'accepted', text: null,
    }
    const incoming = [{ ...base, fingerprint: incomingFingerprintOf({ ...base, text: '提问' }) }]
    return { events, surface: events, incoming }
}

const originalOf = message => message.content

function channelExtract(data, reply) {
    return extractReplyBatches(data.events, data.surface, data.incoming, { original: originalOf, replyOf: () => reply })
}

test('过程文字与回复同文时仍按结束位置归轮、按输入归属', () => {
    const data = channelTurn([{ text: '完全相同' }, { text: '完全相同' }], 7)
    const [batch] = channelExtract(data, { kind: 'reply', text: '完全相同' })
    assert.equal(batch.turn, 7)
    assert.deepEqual(batch.inputRequestIds, ['req-1'])
    assert.deepEqual(batch.sourceSeqs, [data.events.filter(event => event.type === 'assistant/message').at(-1).seq])
})

/* ------------------------------------------------------------------ 回复语言核对 */

test('回复语言：整段英文回复要命中，数字和文件名不算成能命中的英文', () => {
    const text = [
        'The background job has finished and the results are below.',
        'Three metrics stayed the same, and one moved by about 2 percent.',
        'I wrote the details to result.json.',
        'Next I plan to re-run the check and compare the two runs.',
    ].join('\n')
    assert.equal(replyLanguageOf(text).english, true)
    assert.equal(replyLanguageOf('one two three four five six seven 42 result.json').english, false)
})

test('回复语言：中文里夹行内代码、包名、路径、网址、驼峰函数名、缩写和几个英文词不命中', () => {
    const text = [
        '这次改动我看过了：`@demo/pkg` 的入口没变，D:\\demo\\a.js 和 src/app/main.ts 也只是挪了位置。',
        '接口 API 和命令行 CLI 都还调得通，https://example.com/docs 上的说明和现在一致。',
        '剩下的 review 和 fail-closed 两处，等我改完 readFile 再看一遍。',
    ].join('\n')
    assert.equal(replyLanguageOf(text).english, false)
})

test('回复语言：代码块、引用行和引号中的英文原文不算正文', () => {
    const excerpt = 'The next build will use the new input and log the result to the console'
    assert.equal(replyLanguageOf(excerpt).english, true)
    for (const text of [`\`\`\`js\n// ${excerpt}\n\`\`\``, `> ${excerpt}`, `“${excerpt}”`]) {
        assert.equal(replyLanguageOf(text).english, false)
    }
})

test('回复语言：中文里夹一段没加引号的英文（提交说明、报错原文、歌名）不命中：按单词比，不按字母比', () => {
    const commits = '最近提交：\n- Fix race in message queue handling when session restarts\n- Add retry for upload failures in the channel runtime\n共两条，都已合并。'
    const error = '报错是 Cannot read properties of undefined when reading the session table during startup and the plugin fails to load 所以我先回退了'
    const songs = '你要的几首：Rainy Window Song, Paper Harbor Lights, The Long Bus Home, Quiet Lantern Street，都在歌单里。'
    for (const text of [commits, error, songs]) {
        assert.equal(replyLanguageOf(text).english, false, text)
    }
})

test('回复语言：英文至少 8 个单词，并且多于汉字的 2 倍才拦', () => {
    const wordRun = count => Array(count).fill('word').join(' ')
    for (const [han, words, expected] of [['', 7, false], ['', 8, true], ['这是中文', 8, false], ['这是中文', 9, true]]) {
        assert.equal(replyLanguageOf(`${han} ${wordRun(words)}`).english, expected)
    }
    assert.equal(replyLanguageOf(`${' '.repeat(10_000)}${wordRun(8)}`).english, false, '只检查开头一万个字符')
})

test('用户语言：有汉字算中文，至少 8 个拉丁字母算拉丁文字，看不出交 null', () => {
    assert.equal(userLanguageOf('好的，就这么办'), 'cjk')
    assert.equal(userLanguageOf('他说 “The build is green” 然后就下线了。'), 'cjk')
    assert.equal(userLanguageOf('please check the build log again'), 'latin')
    for (const text of ['ok', '👍', '123', '']) {
        assert.equal(userLanguageOf(text), null, text)
    }
    assert.equal(userLanguageOf('https://example.com/x D:\\demo\\file.txt'), null)
    assert.equal(userLanguageOf(undefined), null)
    assert.equal(userLanguageOf(42), null)
})

test('用户语言：开头渠道加的引用行不算用户自己写的', () => {
    assert.equal(userLanguageOf('〔引用你发的：The research is underway…，全文见 dsh:s-1:9〕\n同意'), 'cjk')
    assert.equal(userLanguageOf('〔引用：一段中文〕\nsounds good to me, go ahead'), 'latin')
})
