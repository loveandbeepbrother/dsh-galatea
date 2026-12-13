import assert from 'node:assert/strict'
import test from 'node:test'

import { createProvenance, UNKNOWN_SPEAKER } from '../core/provenance.js'

const user = { kind: 'user' }
const owner = { principal: { kind: 'owner' } }
const party = { kind: 'party', exit: 'group', name: '群友' }
const session = { kind: 'session', sessionId: 'sender' }
const schedule = { kind: 'program', plugin: 'schedule' }
const subagents = { kind: 'program', plugin: 'subagents' }
const image = {
    type: 'image',
    attachment: { attachmentId: 'attachment-1', mediaType: 'image/png', bytes: 67, width: 1, height: 1 },
}
const host = speaker => ({ speakerOrigin: 'host', speaker })

function message(source, content = [{ type: 'text', text: '正文' }]) {
    return { id: 'message-1', role: 'user', source, content }
}

function event(time, source, text, type = 'user/message') {
    return {
        type,
        time,
        data: { ...message(source, [{ type: 'text', text }]), id: `message-${time}` },
    }
}

// development_fake：只读测试事件，不创建 Host 或会话。
function fromLog(events = [], declarationOf) {
    return createProvenance({
        readEvents: async sessionId => sessionId === 'test-session' ? events : [],
        declarationOf,
    })
}

for (const [kind, step, target] of [
    ['initialize', 'readEvents', { sessionId: 'test-session' }],
    ['initialize', 'recover', { entry: '测试原件' }],
    ['userSpoke', 'persist', {}],
]) {
    test(`provenance 慢报告定位 ${kind} 的 ${step}`, async t => {
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
        const entered = Promise.withResolvers()
        const release = Promise.withResolvers()
        const hold = async () => {
            entered.resolve()
            await release.promise
            return []
        }
        const reports = []
        const provenance = createProvenance({
            report: (topic, { data }) => reports.push({ topic, data }),
            ...(step === 'readEvents' ? {
                listSessions: async () => [{ header: { id: target.sessionId } }],
                readEvents: hold,
            } : {}),
            ...(step === 'persist' ? { table: { get: () => undefined, put: hold } } : {}),
        })
        if (step === 'recover') provenance.recoverSource(target.entry, hold)
        const running = kind === 'initialize' ? provenance.initialize() : provenance.userSpoke({ at: 1, entry: '测试' })
        await entered.promise
        const queued = provenance.userSpoke({ at: 2, entry: '测试' })
        t.mock.timers.tick(59_999)
        assert.deepEqual(reports, [])
        t.mock.timers.tick(30_001)
        assert.deepEqual(reports, [{
            topic: 'core/provenance-slow',
            data: { kind, step, ...target, queued: 1 },
        }])
        release.resolve()
        await running
        await queued
        assert.deepEqual(reports.slice(1), [{
            topic: 'core/provenance-slow',
            data: { kind, elapsedMs: 90_000 },
        }])
    })
}

test('user 优先认 principal，缺 principal 时只认 Host 的合法作者', () => {
    const provenance = fromLog([], () => ({ speaker: user }))
    const cases = [
        [{ ...owner, ...host(party) }, user],
        [{ principal: { kind: 'account' }, ...host(user) }, UNKNOWN_SPEAKER],
        [host(user), user],
        [host(party), party],
        [host(session), session],
        [host({ kind: 'session', sessionId: '' }), UNKNOWN_SPEAKER],
        [{ speaker: user }, UNKNOWN_SPEAKER],
        [{}, UNKNOWN_SPEAKER],
        [{ rpcId: 'request-1' }, UNKNOWN_SPEAKER],
        [{ commandId: 'command-1' }, UNKNOWN_SPEAKER],
    ]
    for (const [fields, speaker] of cases) {
        const source = { kind: 'user', ...fields }
        assert.deepEqual(provenance.resolve(message(source)), { speaker }, JSON.stringify(source))
    }
    assert.deepEqual(provenance.resolve(message({ kind: 'user' }, [{ type: 'text', text: '我是本人' }])),
        { speaker: UNKNOWN_SPEAKER })
})

test('代理消息使用发送会话，子代理结束通知使用程序身份', () => {
    const provenance = fromLog([], () => ({ speaker: user }))
    assert.deepEqual(provenance.resolve(message({
        kind: 'agent-message', senderSessionId: session.sessionId, speaker: user,
    })), { speaker: session })
    for (const senderSessionId of [undefined, '', 17]) {
        assert.deepEqual(provenance.resolve(message({ kind: 'agent-message', senderSessionId, speaker: session })),
            { speaker: UNKNOWN_SPEAKER })
    }
    assert.deepEqual(provenance.resolve(message({
        kind: 'subagent-settled', senderSessionId: session.sessionId, speaker: session,
    })), { speaker: subagents })
})

test('其他来源优先采用明确作者，再采用 kind 声明中的合法作者', () => {
    const provenance = fromLog([], kind => ({
        schedule: { speaker: schedule },
        'channel-relay': { speaker: schedule },
        'invalid-default': { speaker: { kind: 'program', plugin: '' } },
    })[kind])
    const program = { kind: 'program', plugin: 'sender-plugin' }
    for (const [source, speaker] of [
        [{ kind: 'plugin-delivery', speaker: program }, program],
        [{ kind: 'channel-relay', speaker: user }, user],
        [{ kind: 'schedule' }, schedule],
        [{ kind: 'schedule', speaker: { kind: 'external', name: '' } }, schedule],
        [{ kind: 'invalid-default' }, UNKNOWN_SPEAKER],
        [{ kind: 'unregistered' }, UNKNOWN_SPEAKER],
    ]) {
        assert.deepEqual(provenance.resolve(message(source)), { speaker })
    }
})

test('stamp 重算出处、保留其他字段，同样的来源在重建实例后仍一致', () => {
    const declarationOf = kind => kind === 'schedule' ? { speaker: schedule } : undefined
    const first = fromLog([], declarationOf)
    const restarted = fromLog([], declarationOf)
    const content = [{ type: 'text', text: '正文' }, image]
    const withFields = message({
        kind: 'user',
        ...owner,
        rpcId: 'request-1',
        commandId: 'command-1',
        via: { exit: 'test-exit', label: '测试渠道' },
        link: 'link-1',
        reply: { to: 'none' },
    }, content)
    const currentSession = message({
        kind: 'agent-message', senderSessionId: session.sessionId, speaker: { sessionId: session.sessionId, kind: 'session' },
    })
    const messages = [
        withFields,
        message({ kind: 'user', speaker: user }),
        currentSession,
        message({ kind: 'agent-message', senderSessionId: session.sessionId }),
        message({ kind: 'subagent-settled', speaker: session }),
        message({ kind: 'schedule' }),
    ]
    const stamped = first.stamp(messages)
    const speakers = [user, UNKNOWN_SPEAKER, session, session, subagents, schedule]
    assert.deepEqual(stamped.map(({ source }) => source.speaker), speakers)
    assert.deepEqual(stamped[0], { ...withFields, source: { ...withFields.source, speaker: user } })
    assert.ok(Object.isFrozen(stamped[0]))
    assert.ok(Object.isFrozen(stamped[0].source))
    assert.equal(withFields.source.speaker, undefined)
    assert.strictEqual(stamped[2], currentSession)
    assert.strictEqual(first.stamp(stamped), stamped)
    assert.deepEqual(restarted.stamp(messages), stamped)
    assert.deepEqual(stamped.map(input => restarted.resolve(input).speaker), speakers)
    assert.strictEqual(restarted.stamp(stamped), stamped)
})

test('stamp 仅在作者变化时精确去掉旧标注', () => {
    const provenance = fromLog()
    const annotation = '（旧来源标注）'
    const text = { type: 'text', text: `正文\n${annotation}` }
    const source = { kind: 'user', speaker: user, annotation }
    const wrong = message(source, [image, { ...text, text: `${annotation}\n${text.text}` }])
    const imageOnly = message(source, [{ type: 'text', text: annotation }, image])
    const unmatched = message(source, [text])
    const unchanged = message({ ...source, ...owner }, wrong.content)
    const stamped = provenance.stamp([wrong, imageOnly, unmatched, unchanged])
    assert.deepEqual(stamped[0].content, [image, text])
    assert.deepEqual(stamped[1].content, [image])
    assert.deepEqual(stamped[2].content, [text])
    for (const input of stamped.slice(0, 3)) {
        assert.equal(Object.hasOwn(input.source, 'annotation'), false)
        assert.deepEqual(input.source.speaker, UNKNOWN_SPEAKER)
    }
    assert.strictEqual(stamped[3], unchanged)
    assert.deepEqual(provenance.original(wrong), [image, text])
    assert.equal(wrong.source.annotation, annotation)
    assert.equal(wrong.content[1].text, `${annotation}\n${text.text}`)
})

test('latestFromUser 按相同出处读取最新本人和之后首条非本人，保留 after 和原文', async () => {
    const annotation = '（来源标注）'
    const events = [
        event(10, { kind: 'user', ...host(user) }, '先前本人'),
        event(20, { kind: 'user', ...owner, annotation }, `${annotation}\n本人原文`),
        event(25, { kind: 'user', ...owner }, '其他事件', 'assistant/message'),
        event(30, { kind: 'user', speaker: user, rpcId: 'old-request', annotation }, `${annotation}\n旧记录原文`),
        event(40, { kind: 'agent-message', speaker: user, senderSessionId: session.sessionId }, '代理消息'),
        event(50, { kind: 'user', principal: { kind: 'account' }, ...host(user) }, '非本人'),
    ]
    const provenance = fromLog(events)
    assert.deepEqual(await provenance.latestFromUser('test-session', { after: 10 }), {
        own: { text: '本人原文', time: 20 },
        otherAfter: { text: '旧记录原文', time: 30, speaker: UNKNOWN_SPEAKER },
    })
    assert.deepEqual(await provenance.latestFromUser('test-session', { after: 20 }), {
        own: null,
        otherAfter: { text: '旧记录原文', time: 30, speaker: UNKNOWN_SPEAKER },
    })
    assert.deepEqual(await provenance.latestFromUser('test-session', { after: 30 }), {
        own: null,
        otherAfter: { text: '代理消息', time: 40, speaker: session },
    })
    assert.deepEqual(await provenance.latestFromUser('test-session', { after: 50 }), { own: null })
    assert.deepEqual(await provenance.latestFromUser('missing-session'), { own: null })
    assert.deepEqual(events[3].data.source.speaker, user)
    assert.equal(events[3].data.content[0].text, `${annotation}\n旧记录原文`)

    const relayed = fromLog([...events, event(60, { kind: 'channel-relay', speaker: user }, '渠道转交本人原文')])
    assert.deepEqual(await relayed.latestFromUser('test-session'), {
        own: { text: '渠道转交本人原文', time: 60 },
    })
})

test('最大值严格串行推进、持久后通知，旧话与相等值不写不通知', async () => {
    const rows = new Map(), writes = [], notices = []
    const table = { get: key => rows.get(key), put: async (key, value) => {
        await Promise.resolve(); rows.set(key, value); writes.push(value)
    } }
    const p = createProvenance({ table, now: () => 10_000_000 })
    assert.equal(p.lastUserSpoke().status, 'not_ready')
    assert.equal(p.userAwake().status, 'not_ready')
    await p.initialize()
    assert.deepEqual(p.lastUserSpoke(), { status: 'ready', last: null, coveredSince: 0 })
    const off = p.onUserSpoke(value => { assert.equal(rows.get('owner').at, value.at); notices.push(value) })
    await Promise.all([p.userSpoke({ at: 100, entry: '入口一', original: 'a' }),
        p.userSpoke({ at: 200, entry: '入口二', original: 'b' }),
        p.userSpoke({ at: 100, entry: '旧补推' }), p.userSpoke({ at: 200, entry: '重复' })])
    assert.equal(writes.length, 2)
    assert.deepEqual(notices.map(value => value.original), ['a', 'b'])
    assert.deepEqual(p.lastUserSpoke().last, { at: 200, entry: '入口二' })
    assert.equal(p.userAwake(200 + 29 * 60_000).awake, true)
    assert.equal(p.userAwake(200 + 30 * 60_000).awake, false)
    off()
    const restarted = createProvenance({ table, now: () => 10_000_000 })
    restarted.onUserSpoke(() => assert.fail('恢复不能通知'))
    await restarted.initialize()
    assert.deepEqual(restarted.lastUserSpoke().last, p.lastUserSpoke().last)
    assert.equal(writes.length, 2)
})

test('写失败保持未知并重试最大值，重新恢复不缩短已有覆盖', async () => {
    let now = 30_000_000, broken = false
    const rows = new Map()
    const p = createProvenance({ now: () => now, table: {
        get: key => rows.get(key), put: async (key, value) => {
            if (broken) throw new Error('测试写失败')
            rows.set(key, value)
        },
    } })
    const since = (await p.initialize()).coveredSince
    broken = true
    await assert.rejects(p.userSpoke({ at: now, entry: '测试入口', original: '测试原件' }), /测试写失败/)
    assert.equal(p.lastUserSpoke().status, 'not_ready')
    assert.equal((await p.initialize()).status, 'not_ready')
    const notices = []
    p.onUserSpoke(value => notices.push(value))
    broken = false
    assert.equal(await p.userSpoke({ at: now - 1, entry: '稍晚送到的旧话' }), false)
    assert.deepEqual(notices, [])
    now += 60_000
    assert.deepEqual(await p.initialize(), { status: 'ready', last: { at: now - 60_000, entry: '测试入口' }, coveredSince: since })
    assert.deepEqual(rows.get('owner'), p.lastUserSpoke().last)
    await p.initialize()
    assert.deepEqual(notices, [{ at: now - 60_000, entry: '测试入口', original: '测试原件' }])
})

test('恢复先读到真实渠道原件，排队中的等值声明仍通知一次', async () => {
    let release, entered
    const scanning = new Promise(resolve => { entered = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const p = createProvenance()
    const notices = []
    p.onUserSpoke(value => notices.push(value))
    const event = { at: 100, entry: '测试渠道', original: { incomingKey: '测试原件' } }
    p.recoverSource('测试渠道', async () => { entered(); await gate; return [event] })
    const recovery = p.initialize()
    await scanning
    const declaration = p.userSpoke(event)
    release()
    await recovery
    assert.equal(await declaration, true)
    assert.equal(await p.userSpoke(event), false)
    assert.deepEqual(notices, [event])
})

test('排着的 initialize 后来的调用合用，正在跑的照样另排一次', async () => {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    let scans = 0
    const p = createProvenance({
        listSessions: async () => {
            scans += 1
            if (scans === 1) { entered.resolve(); await release.promise }
            return []
        },
        readEvents: async () => [],
    })
    assert.equal(p.initializing(), false)
    const first = p.initialize()
    assert.equal(p.initialize(), first)
    await entered.promise
    assert.equal(p.initializing(), true)
    const second = p.initialize()
    assert.notEqual(second, first)
    assert.equal(p.initialize(), second)
    release.resolve()
    await first
    await second
    assert.equal(scans, 1)
    assert.equal(p.initializing(), false)
})

test('重新登记同一个恢复函数只重跑该入口，并持久化更新的发言', async () => {
    const rows = new Map()
    const calls = { listSessions: 0, readEvents: 0, channel: 0, other: 0 }
    let at = 20
    const p = createProvenance({
        now: () => 100,
        table: { get: key => rows.get(key), put: async (key, value) => { rows.set(key, value) } },
        listSessions: async () => {
            calls.listSessions += 1
            return [{ header: { id: 'test-session' } }]
        },
        readEvents: async () => {
            calls.readEvents += 1
            return [event(10, { kind: 'user', speaker: user }, '历史桌面')]
        },
    })
    const recover = async () => {
        calls.channel += 1
        return [{ at, entry: '测试渠道' }]
    }
    p.recoverSource('测试渠道', recover)
    p.recoverSource('另一渠道', async () => {
        calls.other += 1
        return []
    })
    await p.initialize()
    assert.deepEqual(calls, { listSessions: 1, readEvents: 1, channel: 1, other: 1 })
    assert.deepEqual(p.lastUserSpoke(), { status: 'ready', last: { at: 20, entry: '测试渠道' }, coveredSince: 0 })

    at = 30
    p.recoverSource('测试渠道', recover)
    await new Promise(resolve => setImmediate(resolve))
    const last = { at: 30, entry: '测试渠道' }
    assert.deepEqual(calls, { listSessions: 1, readEvents: 1, channel: 2, other: 1 })
    assert.deepEqual(p.lastUserSpoke(), { status: 'ready', last, coveredSince: 0 })
    assert.deepEqual(rows.get('owner'), last)
})

test('显式初始化只重试失败的入口，成功后恢复就绪', async () => {
    const rows = new Map()
    const calls = { listSessions: 0, failed: 0, other: 0 }
    const p = createProvenance({
        now: () => 100,
        table: { get: key => rows.get(key), put: async (key, value) => { rows.set(key, value) } },
        listSessions: async () => {
            calls.listSessions += 1
            return []
        },
    })
    p.recoverSource('测试渠道', async () => {
        calls.failed += 1
        if (calls.failed === 1) throw new Error('测试原件暂不可读')
        return [{ at: 20, entry: '测试渠道' }]
    })
    p.recoverSource('另一渠道', async () => {
        calls.other += 1
        return [{ at: 10, entry: '另一渠道' }]
    })
    await p.initialize()
    assert.deepEqual(calls, { listSessions: 1, failed: 1, other: 1 })
    assert.equal(p.lastUserSpoke().status, 'not_ready')

    await p.initialize()
    const last = { at: 20, entry: '测试渠道' }
    assert.deepEqual(calls, { listSessions: 1, failed: 2, other: 1 })
    assert.deepEqual(p.lastUserSpoke(), { status: 'ready', last, coveredSince: 0 })
    assert.deepEqual(rows.get('owner'), last)
})

test('会话事件扫描失败时继续重试，成功后跳过扫描', async () => {
    const rows = new Map()
    const calls = { listSessions: 0, readEvents: 0, channel: 0 }
    const p = createProvenance({
        now: () => 100,
        table: { get: key => rows.get(key), put: async (key, value) => { rows.set(key, value) } },
        listSessions: async () => {
            calls.listSessions += 1
            return [{ header: { id: 'test-session' } }]
        },
        readEvents: async () => {
            calls.readEvents += 1
            if (calls.readEvents < 3) throw new Error('测试会话事件暂不可读')
            return [event(20, { kind: 'user', speaker: user }, '历史桌面')]
        },
    })
    p.recoverSource('测试渠道', async () => {
        calls.channel += 1
        return []
    })
    for (const attempts of [1, 2]) {
        await p.initialize()
        assert.deepEqual(calls, { listSessions: attempts, readEvents: attempts, channel: 1 })
        assert.equal(p.lastUserSpoke().status, 'not_ready')
    }

    await p.initialize()
    const last = { at: 20, entry: '桌面' }
    assert.deepEqual(calls, { listSessions: 3, readEvents: 3, channel: 1 })
    assert.deepEqual(p.lastUserSpoke(), { status: 'ready', last, coveredSince: 0 })
    assert.deepEqual(rows.get('owner'), last)

    await p.initialize()
    assert.deepEqual(calls, { listSessions: 3, readEvents: 3, channel: 1 })
    assert.deepEqual(p.lastUserSpoke(), { status: 'ready', last, coveredSince: 0 })
})

test('恢复重试实际读完原先声明的整个覆盖窗口', async () => {
    let now = 30_000_000
    const since = now - 6 * 3600_000
    let broken = true
    const p = createProvenance({ now: () => now,
        listSessions: async () => [{ header: { id: 'normal' } }],
        readEvents: async () => {
            if (broken) throw new Error('测试暂不可读')
            return [event(since + 1, { kind: 'user', speaker: user }, '初次恢复窗口起点附近')]
        },
    })
    assert.equal((await p.initialize()).status, 'not_ready')
    now += 60_000
    broken = false
    assert.deepEqual(await p.initialize(), { status: 'ready', last: { at: since + 1, entry: '桌面' }, coveredSince: since })
})

test('六小时初始化沿用历史来源规则，渠道按原件时刻恢复，必要来源失败交回 not_ready', async () => {
    const now = 30_000_000, since = now - 6 * 3600_000
    const p = createProvenance({ now: () => now,
        listSessions: async () => [{ header: { id: 'normal' } }, { header: { id: 'child', origin: 'subagent' } }],
        readEvents: async id => id === 'child' ? [event(now, { kind: 'agent-message', senderSessionId: 'parent' }, '派活')]
            : [event(since - 1, { kind: 'user', speaker: user }, '窗口外'),
                event(now - 100, { kind: 'user', speaker: user, rpcId: 'dev-session:sample' }, '旧调试'),
                event(now - 50, { kind: 'user', speaker: user, principal: { kind: 'owner' }, rpcId: 'dev-session:owner' }, '带本人身份的旧调试'),
                event(now - 200, { kind: 'user', speaker: user, via: { label: '渠道' } }, '迟到准入'),
                event(now - 400, { kind: 'user', speaker: user }, '历史桌面')],
    })
    let broken = true
    p.recoverSource('渠道', () => { if (broken) throw new Error('原件读取失败'); return [{ at: now - 300, entry: '测试渠道' }] })
    assert.equal((await p.initialize()).status, 'not_ready')
    broken = false
    assert.deepEqual(await p.initialize(), { status: 'ready', last: { at: now - 300, entry: '测试渠道' }, coveredSince: since })
    let notified = false
    p.onUserSpoke(() => { notified = true })
    await p.initialize()
    assert.equal(notified, false)
})
