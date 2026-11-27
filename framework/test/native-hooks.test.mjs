/**
 * 原生执行方的钩子：各处理函数在什么情况下调 core.hooks、交回什么形状，以及轮末的记录。
 * 会话号、工具名、正文都是编的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import { HOOK_MESSAGE_SOURCE, STOP_SENTINEL, createHooks } from '../core/hooks.js'
import { HOOK_CONTEXT_SOURCE, createNativeHooks, nativeRecord } from '../core/native-hooks.js'

const SESSION = 's-demo'
const OTHER = 's-other'

/** 收日志的 logger。 */
function collector() {
    const warnings = []
    return { warnings, logger: { warn: text => warnings.push(text) } }
}

/** 假的原生 agent：`continueWith` 记下交进去的消息。 */
function fakeAgent(steered = [], onSteer = () => {}) {
    return { session: { id: SESSION }, continueWith(message) { onSteer(); steered.push(message) } }
}

/** 一条 pre-step 处理过、盖好分类的消息。 */
function message(text, { intent = 'prompt', kind = 'user' } = {}) {
    return { id: `m-${text}`, content: [{ type: 'text', text }], source: { kind, intent } }
}

/** 一套处理函数：真的 core.hooks，其余都是假的。 */
function setup(overrides = {}) {
    const { warnings, logger } = collector()
    const calls = []
    const replies = {
        beginHook: (...args) => calls.push(['beginHook', ...args]),
        recordCheck: async (...args) => { calls.push(['recordCheck', ...args]); return { persisted: true, quarantined: false } },
        bindTurn: async (...args) => { calls.push(['bindTurn', ...args]); return { bound: true, persisted: true, record: null } },
        segments: async (...args) => { calls.push(['segments', ...args]); return { persisted: true, quarantined: false } },
        markSettled: async (...args) => calls.push(['markSettled', ...args]),
        detachTurn: async () => null,
        abandonTurn: async () => ({ persisted: true, quarantined: false }),
    }
    const policy = Object.freeze({ unresolvedReply: 'mark', unresolvedPrefix: '（未通过）', withheldNotice: '（未发出）' })
    const hooks = createHooks({ logger, replies, policy: () => policy, report: overrides.report })
    const steered = []
    const agent = fakeAgent(steered, () => calls.push(['steer']))
    const deps = {
        hooks,
        isNative: id => id === SESSION,
        roleOf: () => 'main',
        original: input => input.content.filter(block => block.type === 'text').map(block => block.text).join('\n'),
        readEvents: async () => [],
        workingDirectoryOf: () => 'D:/示例/项目',
        createMessage: input => input,
        logger,
        ...overrides,
    }
    return { hooks, deps, native: createNativeHooks(deps), warnings, steered, agent, calls }
}

/** 等异步的日志读取和钩子跑完。 */
const flush = () => new Promise(resolve => setImmediate(resolve))

/** 会话日志：一轮的开始与结束。 */
const sawTurn = turn => ({ type: 'turn/start', data: { turn } })
const ended = (turn, kind = 'completed', time = 1000, error) => ({ type: 'turn/end', time, data: { turn, reason: { kind, ...error === undefined ? {} : { error } } } })

/** 一条模型回复（文字块）。 */
function said(turn, text, { time = 2, step = 1, usage, interrupted = false } = {}) {
    return {
        type: 'assistant/message',
        time,
        data: {
            turn,
            step,
            message: { content: [{ type: 'text', text }] },
            ...usage === undefined ? {} : { usage },
            ...interrupted ? { interrupted: true } : {},
        },
    }
}

/** 一条模型回复（自己给内容块，比如工具调用）。 */
function reply(turn, blocks, { time = 2 } = {}) {
    return { type: 'assistant/message', time, data: { turn, step: 1, message: { content: blocks } } }
}

/** 核对拦下时经 continueWith 交进去的消息。 */
const asked = () => ({ type: 'user/message', data: { role: 'user', source: { kind: HOOK_MESSAGE_SOURCE }, content: [{ type: 'text', text: '先把程序检查指出的处理完' }] } })

/** 一次工具调用的结果。 */
function toolResult(turn, callId, text, { time = 3, isError = false } = {}) {
    return { type: 'tool/result', time, data: { turn, step: 1, message: { toolCallId: callId, content: [{ type: 'text', text }], isError } } }
}

/* ------------------------------------------------------------------ 不是原生的会话 */

test('不是原生的会话：五个时机都不调 core.hooks，工具前后照常调 next 并交回它的结果', async () => {
    const seen = []
    const { hooks, native } = setup()
    for (const event of ['turnStart', 'toolBefore', 'toolAfter', 'turnEnd', 'turnSettled']) {
        hooks.on(event, () => { seen.push(event); return {} }, event === 'turnEnd' || event === 'turnSettled' ? { id: 'check' } : {})
    }
    const other = { session: { id: OTHER }, steer() { throw new Error('不该交给模型') } }
    assert.equal(await native.turnStart({ agent: other, step: 1, turn: 1 }, [message('问一句')]), null)

    let calls = 0
    const next = async () => { calls += 1; return { kind: 'allow' } }
    assert.deepEqual(await native.beforeTool({ agent: other, name: 'read', arguments: { file_path: 'a.txt' } }, next), { kind: 'allow' })
    assert.deepEqual(await native.beforeTool({}, next), { kind: 'allow' }, '没有 agent 也放行')
    assert.equal(calls, 2)

    const accept = { kind: 'accept', additionalContexts: [] }
    assert.equal(await native.afterTool({ agent: other, name: 'read', arguments: { file_path: 'a.txt' } }, { isError: false, content: [] }, async () => accept), accept)

    await native.turnStopping({ agent: other, turn: 1 })
    native.onSessionEvent({ id: OTHER }, ended(1))
    await flush()
    assert.deepEqual(seen, [])
})

/* ------------------------------------------------------------------ turnStart */

test('turnStart：只有上下文消息时不调；第 1 步普通提问 origin 是 request，prompt 是原文用空行连', async () => {
    const inputs = []
    const { hooks, native } = setup()
    hooks.on('turnStart', (input) => { inputs.push(input); return { context: '先搜一遍' } })
    assert.equal(await native.turnStart({ agent: fakeAgent(), step: 1, turn: 1 }, [message('附提醒', { intent: 'context', kind: 'reminder' })]), null)
    assert.deepEqual(inputs, [])

    const created = await native.turnStart({ agent: fakeAgent(), step: 1, turn: 1 }, [message('第一句'), message('附上下文', { intent: 'context', kind: 'reminder' }), message('第二句')])
    assert.deepEqual(inputs.map(({ messages, ...input }) => input), [{ sessionId: SESSION, executor: 'native', prompt: '第一句\n\n第二句', origin: 'request', turn: 1 }])
    assert.deepEqual(inputs[0].messages.map(message => message.id), ['m-第一句', 'm-第二句'])
    assert.deepEqual(created, { content: [{ type: 'text', text: '先搜一遍' }], source: { kind: HOOK_CONTEXT_SOURCE, form: 'notice' } })
})

test('turnStart：执行方自己开的一轮是 self，第 2 步是 steer；没有 context 时交回 null', async () => {
    const inputs = []
    const { hooks, native } = setup()
    hooks.on('turnStart', input => { inputs.push(input) })
    await native.turnStart({ agent: fakeAgent(), step: 1, turn: 1 }, [message('子代理做完了', { kind: 'subagent-settled' })])
    await native.turnStart({ agent: fakeAgent(), step: 1, turn: 2 }, [message('后台命令结束', { kind: 'tool-jobs' })])
    await native.turnStart({ agent: fakeAgent(), step: 2, turn: 2 }, [message('再补一句')])
    assert.deepEqual(inputs.map(input => input.origin), ['self', 'self', 'steer'])
    assert.deepEqual(inputs.map(input => input.messages.map(message => message.id)), [[], [], ['m-再补一句']], '自发轮交空消息，插话仍交提问')
    assert.equal(await native.turnStart({ agent: fakeAgent(), step: 1, turn: 3 }, [message('问一句')]), null)
})

test('turnStart：子代理会话不调', async () => {
    let calls = 0
    const { hooks, native } = setup({ roleOf: () => 'subagent' })
    hooks.on('turnStart', () => { calls += 1 })
    assert.equal(await native.turnStart({ agent: fakeAgent(), step: 1, turn: 1 }, [message('问一句')]), null)
    assert.equal(calls, 0)
})

/* ------------------------------------------------------------------ beforeTool */

test('beforeTool：翻调用出错时经核心 failed 拒绝，不放行', async () => {
    const failures = []
    const base = setup({ workingDirectoryOf: () => { throw new Error('工作目录读失败') } })
    const deps = {
        ...base.deps,
        hooks: {
            ...base.hooks,
            failed: (event, detail) => {
                failures.push({ event, detail })
                return { deny: '工具调用前的检查没跑成（translate），这次调用先拦下。' }
            },
        },
    }
    const native = createNativeHooks(deps)
    let nextCalls = 0
    const result = await native.beforeTool({ agent: fakeAgent(), name: 'read', arguments: { file_path: 'a.txt' } }, async () => {
        nextCalls += 1
        return { kind: 'allow' }
    })
    assert.deepEqual(result, { kind: 'deny', reason: '工具调用前的检查没跑成（translate），这次调用先拦下。' })
    assert.equal(nextCalls, 0)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].event, 'toolBefore')
    assert.equal(failures[0].detail.executor, 'native')
    assert.equal(failures[0].detail.stage, 'translate')
})

test('beforeTool：子代理会话照调、输入带 subagent: true；pwsh 带相对 workdir 时输入的 cwd 是解开后的', async () => {
    const inputs = []
    const { hooks, native } = setup({ roleOf: () => 'subagent' })
    hooks.on('toolBefore', input => { inputs.push(input) })
    const next = async () => ({ kind: 'allow' })
    await native.beforeTool({ agent: fakeAgent(), name: 'read', arguments: { file_path: 'D:/示例/a.txt' }, callId: 'call-1' }, next)
    await native.beforeTool({ agent: fakeAgent(), name: 'pwsh', arguments: { command: 'ls', workdir: '子目录' }, callId: 'call-2' }, next)

    assert.equal(inputs.length, 2)
    assert.equal(inputs[0].subagent, true)
    assert.deepEqual(inputs[0].tool, { id: 'call-1', name: 'read', kind: 'read', input: { file_path: 'D:/示例/a.txt' }, target: 'D:/示例/a.txt' })
    assert.equal(inputs[0].cwd, 'D:/示例/项目')
    assert.equal(inputs[1].tool.kind, 'shell')
    assert.equal(inputs[1].tool.command, 'ls')
    assert.equal(inputs[1].cwd, resolve('D:/示例/项目', '子目录'))
})

/* ------------------------------------------------------------------ turnStopping */

test('turnStopping：一轮最多拦两次，到了以后 turnEnd 不再调处理函数', async () => {
    let log = [sawTurn(1), said(1, '第一稿')]
    let calls = 0
    const { hooks, native, agent, steered } = setup({ readEvents: async () => log })
    hooks.on('turnEnd', (input) => { calls += 1; return input.draft === '第一稿' ? { reason: '第一次' } : undefined }, { id: 'first' })
    hooks.on('turnEnd', (input) => { calls += 1; return input.draft === '第二稿' ? { reason: '第二次' } : undefined }, { id: 'second' })
    hooks.on('turnEnd', () => { calls += 1; return { reason: '第三次' } }, { id: 'third' })

    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    assert.equal(steered.length, 1, '第一次拦下：first 和 third 都命中，合成一条')
    log = [sawTurn(1), said(1, '第一稿'), asked(), said(1, '第二稿', { time: 5 })]
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    assert.equal(steered.length, 2, '第二次拦下')
    const before = calls
    log = [...log, asked(), said(1, '第三稿', { time: 6 })]
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    assert.equal(calls, before, '到了两次，这一轮不再判')
    assert.equal(steered.length, 2)
})

test('turnStopping：第 1 步是 self 的一轮记成 self；没记到的是 request', async () => {
    const origins = []
    const { hooks, native, agent } = setup({ readEvents: async () => [sawTurn(1), said(1, '草稿')] })
    hooks.on('turnEnd', (input) => { origins.push(input.origin) }, { id: 'check' })
    await native.turnStart({ agent, step: 1, turn: 1 }, [message('后台做完的通知', { kind: 'subagent-settled' })])
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    await native.turnStart({ agent, step: 1, turn: 2 }, [message('用户问的')])
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 2 })
    assert.deepEqual(origins, ['self', 'request'])
})

test('turnStopping：子代理会话不判', async () => {
    let judged = 0
    const { hooks, native, agent, steered } = setup({ roleOf: () => 'subagent', readEvents: async () => [sawTurn(1), said(1, '草稿')] })
    hooks.on('turnEnd', () => { judged += 1; return { reason: '改一下' } }, { id: 'check' })
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    assert.equal(judged, 0)
    assert.equal(steered.length, 0)
})

test('turnStopping：草稿按最后一条未中断消息原文取；只写照发的整步交 sentinel 身份', async () => {
    let log = [sawTurn(1), said(1, '较早的', { step: 2 }), {
        type: 'assistant/message', data: { turn: 1, step: 7, message: { content: [
            { type: 'text', text: '原文[照发]' }, { type: 'text', text: '尾部' },
        ] } },
    }]
    const { hooks, native, agent, calls } = setup({ readEvents: async () => log })
    const drafts = []
    hooks.on('turnEnd', input => { drafts.push(input.draft); return { reason: '检查', sentinel: true } }, { id: 'check' })
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    assert.equal(drafts[0], '原文[照发]尾部')
    const hookTurn = calls.find(call => call[0] === 'bindTurn')[2]
    log = [...log, asked(), said(1, '  [照发]  ', { step: 8 })]
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    assert.deepEqual(calls.filter(call => call[0] === 'segments').map(call => call[2]), [
        { turn: 1, step: 7, pieces: [{ piece: null, role: 'draft', hookTurn }] },
        { turn: 1, step: 8, pieces: [{ piece: null, role: 'sentinel', hookTurn }] },
    ])
})

/* ------------------------------------------------------------------ onSessionEvent + nativeRecord */

test('onSessionEvent：拦一次后写照发标记 → record 是 pass，交出的回复是草稿', async () => {
    const base = [sawTurn(1), said(1, '草稿', { time: 10 })]
    let log = base
    const settled = []
    const { hooks, native, agent } = setup({ readEvents: async () => log })
    hooks.on('turnEnd', () => ({ reason: '把出处补上', sentinel: true }), { id: 'check' })
    hooks.on('turnSettled', input => { settled.push(input) }, { id: 'check' })

    const realNow = Date.now
    Date.now = () => 5000
    try {
        await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    } finally {
        Date.now = realNow
    }
    const end = ended(1, 'completed', 5300)
    log = [...base, asked(), said(1, STOP_SENTINEL, { time: 20 })]
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    log = [...log, end]
    native.onSessionEvent({ id: SESSION }, end)
    await flush()

    assert.equal(settled.length, 1)
    const { turn, executor, record } = settled[0]
    assert.match(turn, /^ht-/)
    assert.equal(executor, 'native')
    assert.equal(record.sessionId, SESSION)
    assert.equal(record.origin, 'request')
    assert.equal(record.ok, true)
    assert.equal(record.error, null)
    assert.equal(record.endedAt, 5300)
    assert.equal(record.durationMs, 300)
    assert.equal(record.outcome, 'pass')
    assert.equal(record.final, '草稿')
    assert.deepEqual(record.blocks.map(block => block.outcome), ['pass'])
    assert.equal(record.blocks[0].draft, '草稿')
    assert.equal(record.blocks[0].at, 5000)
    assert.deepEqual(record.blocks[0].checks, [{ id: 'check' }])
    assert.equal(record.disposition, 'pass')
    assert.equal(record.blocks[0].sentinel, true)
    assert.deepEqual(record.usage, {
        draft: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        check: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }, '拦过但日志里没有用量：两个阶段都是零')
    assert.equal(record.contextTokens, null)
    assert.deepEqual(record.toolCalls, [])
})

test('onSessionEvent：不许照发时核心再次拦截，定稿处置记 unresolved', async () => {
    const base = [sawTurn(1), said(1, '草稿', { time: 10 })]
    let log = base
    const settled = []
    const { hooks, native, agent, steered } = setup({ readEvents: async () => log })
    hooks.on('turnEnd', () => ({ reason: '整段重写', sentinel: false }), { id: 'check' })
    hooks.on('turnSettled', input => { settled.push(input.record) }, { id: 'check' })
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    log = [...base, asked(), said(1, STOP_SENTINEL, { time: 20 })]
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    assert.equal(steered.length, 2, '只写标记时核心生成第二次重写要求')
    log = [...log, asked(), said(1, STOP_SENTINEL, { time: 30 }), ended(1)]
    const end = log.at(-1)
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    native.onSessionEvent({ id: SESSION }, end)
    await flush()

    assert.equal(settled[0].disposition, 'unresolved')
    assert.equal(settled[0].blocks.every(block => block.outcome === 'pass'), true)
    assert.equal(settled[0].final, '（未通过）\n草稿')
})

test('onSessionEvent：改写 → revised；拦下以后的工具调用和用量都进记录', async () => {
    const usageDraft = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 2 }
    const usageCheck = { inputTokens: 200, outputTokens: 20, cacheReadTokens: 7 }
    const base = [sawTurn(1), said(1, '草稿', { time: 10, usage: usageDraft })]
    let log = base
    const settled = []
    const { hooks, native, agent } = setup({ readEvents: async () => log })
    hooks.on('turnEnd', () => ({ reason: '把结果里的编号写进回复', sentinel: false }), { id: 'check' })
    hooks.on('turnSettled', input => { settled.push(input.record) }, { id: 'check' })
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })

    const resultText = '结果里提到 dsh-doc-1 和 mem-abcd'
    const end = ended(1, 'completed', 2000)
    log = [...base, asked(),
        reply(1, [{ type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"file_path":"D:/示例/a.txt"}' }], { time: 30 }),
        toolResult(1, 'call-1', resultText, { time: 31 }),
        said(1, '改好的', { time: 40, usage: usageCheck }),
        end]
    native.onSessionEvent({ id: SESSION }, end)
    await flush()

    const record = settled[0]
    assert.equal(record.outcome, 'revised')
    assert.equal(record.final, '改好的')
    assert.deepEqual(record.toolCalls, [{
        block: 1,
        at: 30,
        id: 'call-1',
        name: 'read',
        input: '{"file_path":"D:/示例/a.txt"}',
        refs: ['dsh-doc-1', 'mem-abcd'],
        resultChars: resultText.length,
        isError: false,
    }])
    assert.deepEqual(record.usage, {
        draft: { requests: 1, inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 2 },
        check: { requests: 1, inputTokens: 200, outputTokens: 20, cacheReadTokens: 7, cacheWriteTokens: 0 },
    })
    assert.equal(record.contextTokens, 207)
})

test('onSessionEvent：turnSettled 只交给这一轮判过的 id，同一个 turn/end 来两次只交一次', async () => {
    const settled = []
    const { hooks, native, agent } = setup({ readEvents: async () => [sawTurn(1), said(1, '草稿'), ended(1)] })
    hooks.on('turnEnd', () => ({}), { id: 'judged' })
    hooks.on('turnSettled', input => { settled.push(input) }, { id: 'judged' })
    hooks.on('turnSettled', () => { settled.push({ never: true }) }, { id: 'never' })
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1 })
    const end = ended(1)
    native.onSessionEvent({ id: SESSION }, end)
    native.onSessionEvent({ id: SESSION }, end)
    await flush()
    await flush()
    assert.equal(settled.length, 1)
    assert.equal(settled[0].never, undefined)
})

test('beforeTool：认不出会话归哪个执行方（交回 undefined 或抛错）时拒绝，并经核心 failed 报', async () => {
    for (const isNative of [() => undefined, () => { throw new Error('模型选择读不出') }]) {
        const reports = []
        const { hooks } = setup({ report: (kind, detail) => reports.push({ kind, detail }) })
        let ran = 0
        hooks.on('toolBefore', () => {
            ran += 1
            return {}
        })
        const { native, agent } = setup({ hooks, isNative })
        const verdict = await native.beforeTool({ agent, name: 'read', arguments: { file_path: 'a.txt' } }, () => ({ kind: 'allow' }))
        assert.equal(verdict.kind, 'deny')
        assert.equal(ran, 0)
        assert.equal(reports.length, 1)
        assert.equal(reports[0].detail.data.stage, 'owner')
    }
})

/* ------------------------------------------------------------------ nativeRecord 的纯计算 */

test('nativeRecord：两次拦下各按它后面写的文字算 outcome；记录由日志现算，不改输入', () => {
    const events = [
        sawTurn(1),
        said(1, '一稿', { time: 1 }),
        asked(),
        said(1, STOP_SENTINEL, { time: 2 }),
        asked(),
        said(1, '二稿', { time: 3 }),
        ended(1, 'completed', 400),
    ]
    const state = {
        origin: 'request',
        blocks: [
            { at: 100, draft: '一稿', checks: [{ id: 'first', data: undefined }], sentinel: true, reason: '要求一' },
            { at: 200, draft: STOP_SENTINEL, checks: [], sentinel: false, reason: '要求二' },
        ],
    }
    const before = JSON.stringify(events)
    const record = nativeRecord({ sessionId: SESSION, state, events, turn: 1, end: events.at(-1), sentinel: STOP_SENTINEL })
    assert.equal(record.outcome, 'revised')
    assert.deepEqual(record.blocks.map(block => block.outcome), ['pass', 'revised'])
    assert.equal(record.final, '二稿')
    assert.equal(record.durationMs, 300)
    assert.equal(record.blocks[0].reason, '要求一')
    assert.equal(JSON.stringify(events), before, '不改日志')
})

test('turnStopping：判的时候用户停下了这一轮，不交要求、不记拦下（中止以后再 steer 会开出一轮只有这条要求的新轮）', async () => {
    const log = [sawTurn(1), said(1, '草稿')]
    const { hooks, native, agent, steered } = setup({ readEvents: async () => log })
    const controller = new AbortController()
    hooks.on('turnEnd', () => {
        controller.abort()
        return { reason: '查一下', sentinel: true }
    }, { id: 'check' })
    const settled = []
    hooks.on('turnSettled', input => { settled.push(input.record) }, { id: 'check' })
    await native.turnStopping({ agent, continueWith: agent.continueWith, turn: 1, signal: controller.signal })
    assert.equal(steered.length, 0, '中止了就不 steer')
    log.push(ended(1, 'aborted'))
    native.onSessionEvent({ id: SESSION }, log.at(-1))
    await flush()
    assert.equal(settled[0].blocks.length, 0, '没交出去的要求不记成拦下')
    assert.equal(settled[0].outcome, 'none')
})

test('nativeRecord：没正常完成的轮，拦下后什么都没写不算 empty、final 不换草稿（回复没发出去）', () => {
    const state = { origin: 'request', blocks: [{ at: 10, draft: '草稿', checks: [], sentinel: true, reason: '查一下' }] }
    const events = [sawTurn(1), said(1, '草稿'), asked(), ended(1, 'error', 50, { message: '断网了' })]
    const record = nativeRecord({ sessionId: SESSION, state, events, turn: 1, end: events.at(-1), sentinel: STOP_SENTINEL })
    assert.equal(record.ok, false)
    assert.equal(record.final, '草稿')
    assert.equal(record.outcome, 'same')
    assert.equal(record.blocks[0].outcome, 'same')
})

test('onTurnEnd：每一轮结束都交，出错结束、没走到 turn-stopping 的轮也交（额度闸门要知道它结束了）', () => {
    const ended = []
    const { native } = setup({ onTurnEnd: (sessionId, kind) => ended.push([sessionId, kind]) })
    native.onSessionEvent({ id: 'S-1' }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'error' } } })
    native.onSessionEvent({ id: 'S-2' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    native.onSessionEvent({ id: 'S-1' }, { type: 'step/end', data: {} })
    assert.deepEqual(ended, [['S-1', 'error'], ['S-2', 'completed']])
})


test('官方 Stop 载荷没有 continueWith 时经 agent.steer 交回改答要求', async () => {
    const { hooks, native, agent, steered } = setup({ readEvents: async () => [sawTurn(1), said(1, '初稿')] })
    agent.steer = agent.continueWith
    delete agent.continueWith
    hooks.on('turnEnd', () => ({ reason: '请核对示例编号' }), { id: 'compat-check' })
    await native.turnStopping({ agent, turn: 1 })
    assert.equal(steered.length, 1)
    assert.equal(steered[0].source.kind, HOOK_MESSAGE_SOURCE)
    assert.match(steered[0].content[0].text, /请核对示例编号/)
})
