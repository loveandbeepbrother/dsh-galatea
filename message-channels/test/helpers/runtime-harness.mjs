/** development_fake：渠道运行态测试共用的宿主、平台和存储装配。 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { channelTableSchemas, ChannelRuntimeError, createChannelRuntime } from '../../runtime.js'
import { createProvenance } from '../../../framework/core/provenance.js'
import { defaultReply } from '../../../framework/core/outcome.js'
import { createReplies } from '../../../framework/core/replies.js'
import { createQuietHours } from '../../../framework/core/quiet.js'
import { QQ_DELIVERY } from '../../platforms/qq.js'
import { WEIXIN_DELIVERY } from '../../platforms/weixin.js'

const SESSION_ID = 'session-main-1'
const SCOPE = 'galatea-channels'

const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

function flush() {
    return new Promise(resolve => setImmediate(resolve))
}

/**
 * 官方 session-query 的 not-found 错误形状：类名与 code 与真实 API 一致，供运行态按官方
 * code 判 absence（绝不按 message 文本推状态）。
 */
function sessionQueryNotFound(sessionId) {
    const error = new Error(`session-query: session ${sessionId} was not found`)
    error.name = 'SessionQueryError'
    error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
    return error
}

/**
 * 官方 per-record 存储的 record key 合同（storage-json/src/per-record-unit.ts 的 SAFE_KEY_RE）：
 * 只接受 `/^[a-zA-Z0-9_-]+$/`；development_fake 写入遵循同一合同。
 */
const PATH_SAFE_KEY_RE = /^[a-zA-Z0-9_-]+$/

/** 写入前按官方 key 合同校验（development_fake 的显式断言，不是生产校验）。 */
function assertPathSafeKey(table, key) {
    assert.equal(typeof key, 'string', `表 ${table} 的 key 必须是字符串`)
    assert.match(key, PATH_SAFE_KEY_RE, `表 ${table} 的 key 必须符合官方 path-safe 合同`)
}

/**
 * development_fake 持久 KV：get/entries 同步；put/delete/update 在同一条写队列上异步提交，
 * update 的 mutate 在写槽里看到最新 current（与公开 Domain 契约一致），缺失 key 在写槽内
 * reject code='missing-key'。每次写入前先按官方 path-safe key 合同校验，再按公开 schema 校验。
 */
function createTables() {
    const maps = { bindings: new Map(), incoming: new Map(), outgoing: new Map(), channel_default: new Map(), main_turns: new Map() }
    const ops = []
    const hooks = { beforePut: null }
    /** 单条队列：同一 Domain 的所有表共享提交顺序。 */
    let queue = Promise.resolve()
    function enqueue(job) {
        const started = queue.then(job)
        queue = started.then(() => undefined, () => undefined)
        return started
    }
    const domain = {
        name: 'channel_test',
        table(name) {
            const map = maps[name]
            const schema = channelTableSchemas[name]
            if (map === undefined || schema === undefined) throw new Error(`未声明表 ${name}`)
            const commit = async (key, value) => {
                assertPathSafeKey(name, key)
                if (typeof hooks.beforePut === 'function') await hooks.beforePut(name, key, value)
                map.set(key, value)
                ops.push({ op: 'put', table: name, key, value })
                return value
            }
            return {
                get: key => map.get(key),
                entries: () => [...map.entries()][Symbol.iterator](),
                keys: () => [...map.keys()][Symbol.iterator](),
                get size() {
                    return map.size
                },
                put: (key, value) => {
                    const parsed = schema.parse(value)
                    return enqueue(() => commit(key, parsed))
                },
                delete: key => enqueue(async () => {
                    assertPathSafeKey(name, key)
                    const existed = map.delete(key)
                    if (existed) ops.push({ op: 'delete', table: name, key })
                    return existed
                }),
                update: (key, mutate) => enqueue(async () => {
                    // 与公开 Domain 一致：key 是否存在、current 取值都在写槽内判定。
                    if (!map.has(key)) {
                        const error = new Error(`表 ${name} 没有可更新的记录 '${key}'`)
                        error.name = 'DomainError'
                        error.code = 'missing-key'
                        throw error
                    }
                    return commit(key, schema.parse(mutate(map.get(key))))
                }),
            }
        },
        close: async () => {
            throw new Error('domain 由 Host 在 runtime.close 之后关闭')
        },
    }
    return { domain, maps, ops, hooks }
}

/** development_fake credentials：只保存 grant record；beforeRead 供挂住真实读取窗口。 */
function createCredentials() {
    const records = new Map()
    const hooks = { beforeRead: null }
    return {
        records,
        hooks,
        readRecord: async key => {
            if (typeof hooks.beforeRead === 'function') await hooks.beforeRead(key)
            return records.get(key)
        },
        modifyRecord: async (key, mutate) => {
            const next = await mutate(records.get(key))
            if (next === undefined) return records.get(key)
            records.set(key, next)
            return next
        },
        deleteRecord: async key => {
            records.delete(key)
        },
    }
}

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

/**
 * development_fake native cut：真实 observation 形状（source/header/events/cursor + 可释放租约）。
 * 回合输入必须来自真实 agent/inbox/spliced 原件，user/message 只引用该原件的 id/rpcId。
 */
function createChatSession(sessionId = SESSION_ID) {
    const state = {
        header: { id: sessionId },
        instance: null,
        events: [],
        surfaceEvents: [],
        spliced: new Map(),
        /** development_fake：本轮由核心交出的结果，可与事件里的草稿、控制标记完全不同。 */
        replies: new Map(),
        routes: new Map(),
        flushResult: true,
        flushCalls: 0,
        capturedThroughSeqOverride: null,
        disposeCalls: 0,
        /** readSurface 调用次数：用来证明某个会话的回复根本没有被读取。 */
        readSurfaceCalls: 0,
    }
    // 公开 Session.seq 是“下一条 event 序号”（随 events.length 变化），不造静态万能值。
    state.instance = {
        header: state.header,
        get seq() {
            return state.events.length
        },
    }

    function append(type, data) {
        const seq = state.events.length
        const event = { type, seq, time: 1000 + seq, data }
        if (SURFACE_TYPES.has(type)) event.surfaceOp = 'append'
        state.events.push(event)
        if (SURFACE_TYPES.has(type)) state.surfaceEvents.push(event)
        return event
    }

    function cursor() {
        return state.events.length === 0 ? -1 : state.events[state.events.length - 1].seq
    }

    let nextTurn = 0
    return {
        state,
        append,
        cursor,
        /** 真实 Inbox 插入：返回原生 message id 与该插入事件的 seq。 */
        appendSpliced(messageId, requestId, text) {
            const message = {
                id: messageId,
                role: 'user',
                content: [{ type: 'text', text }],
                source: { kind: 'user', rpcId: requestId },
            }
            const event = append('agent/inbox/spliced', { inserted: [message] })
            state.spliced.set(requestId, { id: messageId, seq: event.seq, text })
            return { id: messageId, seq: event.seq }
        },
        spliceOf(requestId) {
            return state.spliced.get(requestId)
        },
        /**
         * 追加一个真实结构回合：spliced → turn/start → user/message → model → turn/end。
         * `route` 给了就在这一轮开头存回复去向；开启这一轮的那条（`trigger`）
         * 不给时和真核心一样取这一轮最后一条输入。
         */
        addTurn(options = {}) {
            const { inputs = [], assistants = [], presented = [], endKind = 'completed', route } = options
            const turn = nextTurn
            nextTurn += 1
            if (options.reply !== undefined) state.replies.set(turn, options.reply)
            const idOf = input => state.spliced.get(input.rpcId)?.id ?? `desktop-${turn}-${input.rpcId}`
            const trigger = options.trigger !== undefined ? options.trigger : inputs.length === 0 ? null : idOf(inputs.at(-1))
            append('turn/start', { turn })
            if (route !== undefined) state.routes.set(turn, { turn, trigger, route })
            for (const input of inputs) {
                const spliced = state.spliced.get(input.rpcId)
                const id = idOf(input)
                append('user/message', {
                    id,
                    role: 'user',
                    content: [{ type: 'text', text: input.text ?? (spliced === undefined ? '输入' : spliced.text) }],
                    source: input.source ?? stampedSource(input.rpcId),
                })
            }
            let step = 1
            for (const assistant of assistants) {
                append('assistant/message', {
                    turn,
                    step,
                    message: {
                        id: `asst-${turn}-${step}`,
                        role: 'assistant',
                        source: { kind: 'model' },
                        content: assistant.blocks ?? [{ type: 'text', text: assistant.text, source: { kind: 'model' } }],
                    },
                    stream: [],
                    ...(assistant.interrupted === true ? { interrupted: true } : {}),
                })
                step += 1
            }
            if (presented.length > 0) {
                append('deliverables/presented', { turn, callId: `call-present-${turn}`, files: presented.map(path => ({ path })) })
            }
            const end = append('turn/end', { turn, reason: { kind: endKind } })
            return { turn, endSeq: end.seq }
        },
    }
}

/**
 * 登记进来的测试平台 chat 的发送能力：连着就能主动发，没有次数与窗口；发文字、图片、文件，不发语音（语音按音频文件发）。
 * 发送节奏（`paceMs`）是固定的：第一片 1 秒，之后每片 6 秒，测试按它核对运行态在哪里等。
 */
const CHAT_DELIVERY = Object.freeze({
    sends: Object.freeze(['text', 'image', 'file']),
    canDeliverNow: ({ live }) => live === true,
})
const CHAT_PACE = Object.freeze({ first: 1000, next: 6000 })
const CHAT_LABEL = '测试聊天'

/** development_fake 平台：pair/listen/send 都由测试驱动。 */
function createFakePlatform(name) {
    const state = {
        pairImpl: async () => [],
        sendImpl: async () => ({ kind: 'platform-accepted', platformMessageId: `pm-${name}`, clientId: `cl-${name}` }),
        /** 可挂住 listen 结束时机（测试用）；读时取值，默认 null 即立即结束。 */
        holdStop: null,
        listens: [],
        sends: [],
        pairCalls: 0,
        /** 平台上的群（`groupList`）；null 表示查不了（没连上）。 */
        groupList: null,
    }
    // 发送能力取真实平台的声明（测试可以换掉）：运行态只按能力选路。chat 是登记进来的测试平台（像经手机转发的聊天软件）。
    const delivery = { qq: QQ_DELIVERY, weixin: WEIXIN_DELIVERY, chat: CHAT_DELIVERY }[name] ?? {}
    const platform = {
        ...delivery,
        async pair(options) {
            state.pairCalls += 1
            return state.pairImpl(options)
        },
        listen(options) {
            state.listens.push(options)
            return new Promise((resolve, reject) => {
                // 测试弄断这条连接：listen 以错误结束，运行态按断开处理并重连。
                state.drop = error => reject(error ?? Object.assign(new Error('connection lost'), { code: 'NETWORK' }))
                if (state.listenDown === true) {
                    setImmediate(() => reject(Object.assign(new Error('cannot connect'), { code: 'NETWORK' })))
                    return
                }
                const done = () => {
                    const hold = state.holdStop
                    if (hold === null) {
                        resolve()
                        return
                    }
                    Promise.resolve(hold()).then(resolve, resolve)
                }
                if (options.signal.aborted) {
                    done()
                    return
                }
                options.signal.addEventListener('abort', done, { once: true })
                setImmediate(() => {
                    if (!options.signal.aborted) options.onReady()
                })
            })
        },
        async send(request) {
            state.sends.push(request)
            return state.sendImpl(request)
        },
        ...name === 'qq' ? {
            async sendGroup(request) {
                state.sends.push(request)
                return state.sendImpl(request)
            },
        } : {},
        // 只有 chat 支持群、有发送节奏（运行态按有没有 groupList、paceMs 认）。
        ...name === 'chat' ? {
            paceMs: part => (part.partIndex === 0 ? CHAT_PACE.first : CHAT_PACE.next),
            async groupList() {
                if (state.groupList === null) throw Object.assign(new Error('the phone bridge is not connected'), { code: 'NO_CONNECTION', notSent: true })
                return state.groupList
            },
        } : {},
    }
    return { platform, state }
}

/**
 * 预置一条绑定与它的授权。测试自选形状合法的 key；生产 key 由 runtime 用
 * 官方 credentialKey builder 生成，测试另在配对用例里断言其真实形状。
 */
async function seedBinding(tables, credentials, options) {
    const {
        platform = 'qq',
        accountId = 'account-1',
        senderId = 'owner-1',
        cursor,
        enabled = true,
        sessionId = SESSION_ID,
        bindingId = randomUUID(),
        credential = { cookie: `secret-${platform}` },
    } = options
    const conversationId = senderId
    const key = credentialKey(SCOPE, `account-seed-${platform}`)
    await credentials.modifyRecord(key, async () => ({
        kind: 'grant',
        payload: { bindingId, platform, accountId, senderId, conversationId, credential },
    }))
    const binding = {
        platform,
        bindingId,
        accountId,
        senderId,
        conversationId,
        sessionId,
        credentialKey: key,
        enabled,
        ...cursor === undefined ? {} : { cursor },
        createdAt: 1,
    }
    await tables.domain.table('bindings').put(platform, binding)
    return { binding, credentialKey: key }
}

/**
 * 框架核心的替身：记下入口声明的出处和经 deliver 放进会话的话；去来源标注、一轮的结果、回复去向用核心真的那几份规则，
 * 从假会话读。核心装上以后每一轮都有去向记录：表里没有记录的轮按 `defaultRoute`（默认 `{to:'origin'}`；
 * 给 `null` 就和核心装上以前的轮一样，没有记录）。
 * @param eventsOf - 取一个假会话的事件。
 */
function fakeCore(eventsOf = () => [], { defaultRoute = { to: 'origin' }, deliver, hub = SESSION_ID, timezone = 'Asia/Shanghai', repliesOf = () => undefined, routesOf = () => undefined } = {}) {
    const delivered = []
    const reports = []
    const roles = { hub }
    const decisions = createReplies({ table: () => ({ entries: () => [] }) })
    /** 附提醒：`会话\u0000键` → { text, onTaken }。 */
    const attached = new Map()
    const core = {
        delivered,
        reports,
        attached,
        attach(sessionId, key, text, { onTaken } = {}) {
            attached.set(`${sessionId}\u0000${key}`, { sessionId, key, text, onTaken })
        },
        detach(sessionId, key) {
            attached.delete(`${sessionId}\u0000${key}`)
        },
        pending(sessionId, key) {
            return attached.has(`${sessionId}\u0000${key}`)
        },
        /** 这个会话还没交到的附提醒正文。 */
        noticeOf(sessionId, key = 'channel-notice') {
            return attached.get(`${sessionId}\u0000${key}`)?.text ?? null
        },
        /** 模拟这个会话的一轮正常结束、模型跑过：附提醒都交到了（`restart` 时不调回调，像重启后回调已经没了）。 */
        takeNotices(sessionId, { restart = false } = {}) {
            for (const [id, item] of [...attached]) {
                if (item.sessionId !== sessionId) continue
                attached.delete(id)
                if (!restart) item.onTaken?.()
            }
        },
        quietHours: createQuietHours({ start: '00:00', end: '08:00', timezone: 'Asia/Shanghai' }),
        /** 给人看的时间用的时区（核心的 `core.timezone`）；测试可以换。 */
        timezone,
        /** 额度现状（核心 `quota.detail` 的形状）；测试里改 `quotaDetail`。 */
        quotaDetail: { state: 'ok', since: null, resetsAt: null, window: null, outageId: null, windows: null },
        quota: { async detail() { return core.quotaDetail } },
        executors: { gatedFailure: async (sessionId, code) => code === 'USAGE_LIMIT' },
        /** 中枢（私聊绑定接的会话）；测试里换中枢就改 `core.sessions.setHub`。 */
        sessions: { hub: () => roles.hub, setHub: (id) => { roles.hub = id } },
        provenance: createProvenance({ readEvents: async id => eventsOf(id) }),
        /** 部署前排空的替身：测试里改 `drain.active`；`end()` 照核心的样子补交完才放开、再通知结束的回调。 */
        drain: {
            active: false,
            listeners: new Set(),
            blocks() { return this.active },
            onEnded(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) },
            startupListeners: new Set(),
            onStartupProgress(fn) { this.startupListeners.add(fn); return () => this.startupListeners.delete(fn) },
            async end(reason = 'manual') {
                // 照核心的样子：补交完（异步）才放开、通知结束的回调。
                await Promise.resolve()
                this.active = false
                for (const fn of [...this.listeners]) fn({ reason, replayed: 0, failed: 0, waiting: 0 })
            },
        },
        /** 上游用户入口的包装：排空中不交上游；测试要别的结果就换 `promptImpl`。 */
        async prompt(payload, attribution, signal) {
            core.prompts.push(payload)
            if (core.drain.blocks(payload.sessionId, { to: 'exit' })) return { accepted: false, draining: true }
            return core.promptImpl(payload, signal, attribution)
        },
        prompts: [],
        promptImpl: async () => ({ accepted: true }),
        async deliver(sessionId, message) {
            if (delivered.some(item => item.sessionId === sessionId && item.key === message.key)) return { status: 'duplicate' }
            const result = deliver === undefined ? { status: 'delivered', messageId: `delivered-${delivered.length + 1}` } : await deliver(sessionId, message)
            if (result.status === 'delivered') delivered.push({ sessionId, ...message })
            return result
        },
        readEvents: async sessionId => eventsOf(sessionId),
        async replyOf(sessionId, turn, events) {
            assert.ok(Array.isArray(events), '运行层要把同一份快照的事件交给核心')
            return repliesOf(sessionId)?.get(turn) ?? defaultReply(events, turn)
        },
        replyDecisionOf(sessionId, turn, events) {
            return decisions.decisionOf(sessionId, turn, events)
        },
        async turnRoute(sessionId, turn) {
            return routesOf(sessionId)?.get(turn) ?? (defaultRoute === null ? null : { turn, trigger: null, route: defaultRoute })
        },
        report(kind, detail) {
            reports.push({ kind, ...detail })
        },
    }
    void core.provenance.initialize()
    return core
}

async function createHarness(options = {}) {
    // 重开用例可复用同一份持久表与凭据：证明重启后按已保存的同一份关联核对，不重建会话。
    const tables = options.tables ?? createTables()
    const credentials = options.credentials ?? createCredentials()
    // 重开用例可复用同一个会话（事件都在），模拟 DSH 重启后会话还在、渠道运行态重新起来。
    const chat = options.chat ?? createChatSession()
    // fixture 登记的普通会话：默认只有 SESSION_ID。A/B 用例可显式登记第二个目标会话；
    // 未登记的 id 一律失败，保持“不得触碰非归属会话”的强度。
    const chats = new Map([[SESSION_ID, chat]])
    for (const fixture of options.extraChats ?? []) {
        const id = fixture.state.header.id
        assert.ok(!chats.has(id), `fixture 会话 ${id} 重复登记`)
        chats.set(id, fixture)
    }
    const chatOf = id => {
        const fixture = chats.get(id)
        assert.ok(fixture !== undefined, `fixture 未登记会话 ${id}`)
        return fixture
    }
    /** 用例中途登记一个真实存在的普通会话（例如 runtime 自己预留的默认会话 id）。 */
    const registerChat = id => {
        assert.ok(!chats.has(id), `fixture 会话 ${id} 重复登记`)
        const fixture = createChatSession(id)
        chats.set(id, fixture)
        return fixture
    }
    const qq = createFakePlatform('qq')
    const weixin = createFakePlatform('weixin')
    const account = createFakePlatform('chat')
    const ingressLog = { created: [], admits: [], closes: [] }
    const splice = (platformMessageId, text) => chat.appendSpliced(
        `native-${platformMessageId}`,
        `req-${platformMessageId}`,
        text,
    )
    const admitImpl = options.admit ?? (async (message, binding, spliceOne) => {
        const original = spliceOne(message.messageId, message.text)
        return {
            status: 'accepted',
            sessionId: SESSION_ID,
            requestId: `req-${message.messageId}`,
            messageId: original.id,
            seq: original.seq,
        }
    })
    const createIngress = options.createIngress ?? ((hostContext, binding) => {
        const pending = new Set()
        let closed = false
        const handle = {
            binding,
            isClosed: () => closed,
            admit(message) {
                if (closed) {
                    return Promise.reject(new ChannelRuntimeError('INGRESS_CLOSED', 'ingress 已关闭，不再接受准入'))
                }
                ingressLog.admits.push({ binding, message })
                return new Promise((resolve, reject) => {
                    const entry = { reject }
                    pending.add(entry)
                    Promise.resolve()
                        .then(() => admitImpl(message, binding, splice))
                        .then(
                            value => {
                                pending.delete(entry)
                                resolve(value)
                            },
                            error => {
                                pending.delete(entry)
                                reject(error)
                            },
                        )
                })
            },
            async close() {
                if (!closed) {
                    closed = true
                    ingressLog.closes.push(binding)
                    // 真实 helper 会 abort 自己的准入信号：被阻塞的 admit 立即失败。
                    for (const entry of pending) {
                        entry.reject(new ChannelRuntimeError('INGRESS_CLOSED', 'ingress 已关闭，不再接受准入'))
                    }
                    pending.clear()
                }
                if (typeof options.closeIngress === 'function') await options.closeIngress(binding)
            },
        }
        ingressLog.created.push(handle)
        return handle
    })
    // development_fake：默认会话由渠道自己 create 一次；createImpl 只在首次配对时被调用，
    // 可返回与请求不同的 id。会话是否存在只由官方 observeSession 给出：fixture 登记的会话
    // 可观察，未登记的抛官方 not-found。sessionImpl 可选地改写某个 id 的观察事实：
    // 回 null 表示该会话已消失（not-found），回 {sessionId} 异 id 表示观察到的 header 不是它。
    const createImpl = options.create ?? options.channelSession ?? (async () => ({ sessionId: SESSION_ID }))
    const sessionImpl = options.session
    // 会话列表（宿主 `sessionController.list`）：只有给了 fake 才有，用来核对忙碌标记挂太久时宿主说会话在不在跑。
    const listImpl = options.sessionList
    const hostCalls = { create: 0, createRequests: [], list: 0 }
    const sessionController = {
        calls: hostCalls,
        async create(request) {
            hostCalls.create += 1
            hostCalls.createRequests.push(request)
            return createImpl(request)
        },
        ...listImpl === undefined ? {} : {
            async list(query, signal) {
                hostCalls.list += 1
                return listImpl(query, signal)
            },
        },
    }
    const sessionQuery = {
        async observeSession(id) {
            // 官方 observeSession 对不存在的会话抛 SessionQueryError not-found：这里按真实 API 形状
            // 构造，运行态只能按官方 code 判 absence，不能把任意异常当“还没有这条会话”。
            const fixture = chats.get(id)
            if (fixture === undefined) throw sessionQueryNotFound(id)
            const fact = sessionImpl === undefined ? { sessionId: id } : await sessionImpl(id)
            if (fact === null) throw sessionQueryNotFound(id)
            fixture.state.observeCalls = (fixture.state.observeCalls ?? 0) + 1
            const events = fixture.state.events.slice()
            return {
                source: 'live',
                header: fact.sessionId === id ? fixture.state.header : { ...fixture.state.header, id: fact.sessionId },
                inheritedEventCount: 0,
                events,
                cursor: events.length === 0 ? -1 : events[events.length - 1].seq,
                [Symbol.dispose]: () => {
                    fixture.state.disposeCalls += 1
                },
            }
        },
        async readSurface(id) {
            const fixture = chatOf(id)
            fixture.state.readSurfaceCalls += 1
            return {
                session: { id: fixture.state.header.id },
                capturedThroughSeq: fixture.state.capturedThroughSeqOverride ?? (fixture.state.events.length === 0 ? null : fixture.cursor()),
                events: fixture.state.surfaceEvents.slice(),
            }
        },
    }
    const sessions = {
        get: id => chats.get(id)?.state.instance,
        flush: async instance => {
            const fixture = [...chats.values()].find(item => item.state.instance === instance)
            if (fixture === undefined) return false
            fixture.state.flushCalls += 1
            return fixture.state.flushResult
        },
    }
    if (options.seed !== undefined) await options.seed({ tables, credentials })
    const core = options.core ?? fakeCore(id => chats.get(id)?.state.events ?? [], {
        repliesOf: id => chats.get(id)?.state.replies,
        routesOf: id => chats.get(id)?.state.routes,
        ...options.fakeCore,
    })
    let clock = 1000
    const runtime = await createChannelRuntime(
        { sessionController, sessionQuery, sessions, credentials, core },
        {
            platforms: { qq: qq.platform, weixin: weixin.platform },
            createIngress,
            domain: tables.domain,
            // 渠道自己持有的绝对默认工作目录（fixture）：不依赖 process.cwd()。
            defaultCwd: process.platform === 'win32' ? 'C:/dsh-fixtures/channel-workspace' : '/dsh-fixtures/channel-workspace',
            now: () => (clock += 1),
            sleep: async () => {},
            // 回复先后与改道说明：先走 chat，其次微信；没走 chat 时开头注明。
            replyOrder: ['chat', 'weixin'],
            rerouteNote: true,
            ...options.runtime,
        },
    )
    // 测试平台 chat 只在用例要求时登记，走和外部插件一样的 registerPlatform。
    const unregister = options.account === true ? runtime.registerPlatform({ id: options.accountId ?? 'chat', label: CHAT_LABEL, platform: options.accountPlatform ?? account.platform }) : null
    return {
        /** 推进假时钟，用于合并等待。 */
        advance: milliseconds => {
            clock += milliseconds
        },
        runtime, tables, credentials, chat, qq, weixin, account, ingressLog, core,
        sessionController, sessionQuery, sessions, hostCalls, registerChat, unregister,
    }
}

/** 让初始 wake、onReady 与其触发的合并 wake 全部跑完。 */
async function settle(runtime) {
    await runtime.wake()
    await flush()
    await runtime.wake()
    await flush()
}

function listenOptions(state) {
    const options = state.listens[state.listens.length - 1]
    assert.ok(options !== undefined, '平台应已开始 listen')
    return options
}

function incomingRows(harness) {
    return [...harness.tables.maps.incoming.entries()]
}

function anchorOf(messageId, extra) {
    return { messageId, ...extra }
}

function fromAccount(harness, messageId, text = '测试聊天') {
    return listenOptions(harness.account.state).onMessage(
        { kind: 'private', platform: 'chat', accountId: 'account-qa', conversationId: 'owner-qa', senderId: 'owner-qa', messageId, text },
        anchorOf(messageId, { userId: 'owner-qa' }),
    )
}

/** 2026-03-10 北京时间某一刻（日期可调）。 */
const bjAt = (hh, mm, ss = 0, day = 10) => Date.UTC(2026, 2, day, hh - 8, mm, ss)
/** 恢复时间：2026-03-10 22:30 北京时间。 */
const RESETS_AT = 1773153000 * 1000

/** 额度闸门的现状（形状同 Claude Code 插件的 `quota()`）。 */
const limitedQuota = (sessions, extra = {}) => ({
    state: 'limited', outageId: 'qout1', since: bjAt(21, 17, 20), resetsAt: RESETS_AT, window: 'five_hour', model: 'opus',
    windows: {}, backlog: Object.fromEntries(sessions.map(id => [id, { firstAt: bjAt(21, 17, 20) }])), last: null, ...extra,
})

/**
 * 中枢接着 测试聊天与微信私聊、打开了默认发送的装配；`time.now` 可调（北京时间）。
 * `reopen`（上一次装配的 `{ tables, credentials, chat }`）模拟重启：同一份存储与会话，不再预置绑定。`platforms` 换掉预置的私聊渠道。
 */
async function mainTurnHarness(t, { time, qq = false, reopen, platforms, fakeCore, pushed, admit } = {}) {
    const records = []
    const seeded = platforms ?? ['chat', 'weixin', ...qq ? ['qq'] : []]
    const accounts = { 'chat': ['account-qa', 'owner-qa'], weixin: ['account-wx', 'owner-wx'], qq: ['account-qq', 'owner-qq'] }
    const harness = await createHarness({
        account: true,
        ...reopen ?? {
            seed: async ({ tables, credentials }) => {
                for (const platform of seeded) {
                    await seedBinding(tables, credentials, { platform, accountId: accounts[platform][0], senderId: accounts[platform][1] })
                }
            },
        },
        runtime: { mainTurnReplies: true, qqRelayWindowMs: 50 * 60_000, now: () => time.now, report: (kind, detail) => { records.push({ kind, ...detail }) }, ...pushed === undefined ? {} : { pushed } },
        fakeCore, admit,
    })
    let closed = false
    const close = async () => {
        if (closed) return
        closed = true
        await harness.runtime.close()
    }
    t.after(close)
    await settle(harness.runtime)
    const fromWeixin = async (messageId, text = '微信') => {
        await listenOptions(harness.weixin.state).onMessage(
            { kind: 'private', platform: 'weixin', accountId: 'account-wx', conversationId: 'owner-wx', senderId: 'owner-wx', messageId, text },
            anchorOf(messageId, { contextToken: `ct-${messageId}` }),
        )
        await settle(harness.runtime)
    }
    const fromQa = async (messageId, text = '测试聊天') => {
        await fromAccount(harness, messageId, text)
        await settle(harness.runtime)
    }
    const turn = async (options) => {
        harness.chat.addTurn(options)
        await settle(harness.runtime)
    }
    const saved = { tables: harness.tables, credentials: harness.credentials, chat: harness.chat }
    return { harness, records, fromWeixin, fromQa, turn, close, saved }
}

export {
    SESSION_ID, CHAT_DELIVERY, CHAT_PACE, CHAT_LABEL,
    flush, createTables, stampedSource, createChatSession, createFakePlatform, seedBinding, fakeCore,
    createHarness, settle, listenOptions, incomingRows, anchorOf, fromAccount,
    bjAt, RESETS_AT, limitedQuota, mainTurnHarness,
}
