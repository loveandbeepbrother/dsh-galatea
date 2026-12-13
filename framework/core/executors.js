/**
 * 执行方 `core.executors`：原生、Claude Code，以及以后的第三方。
 *
 * - 登记时声明必备能力和可选能力；缺一项必备的就不能注册。可选能力没有的，报"某执行方没有某能力，所以……"，
 *   每项一条（subject 是"执行方/能力名"）；上次报过的缺失集合存起来，只报这次新缺的，原来缺、现在有了的报 resolved。
 *   每次启动都把同样几条重报一遍，会把真变化淹没。原生不在登记时报：它的可选能力由上下文模块随后补上。
 * - 一个会话归哪个执行方，是会话本身的数据，不看它当下有没有被加载：按会话持久的模型选择问各执行方的 `handles`
 *   （先问别的执行方，按登记先后；都不接的归原生，原生由核心自己登记）。模型选择读不出来的，报 `core/executor-unknown`，
 *   不归任何执行方，也不悄悄归给原生。
 * - 能力的值就是它的实现，一件事只说一遍（和额度闸门一样）：
 *   - 必备：`newConversation(sessionId, document)` 换新对话、`usage(sessionId)` 交回 `{ tokens, window, epoch }`
 *     （换新对话或压缩一次 `epoch` 就变一次）是函数；其余几项写 `true`；
 *   - 可选：`compact(sessionId, {instructions})` 是函数，兜底压缩线是 `fallbackThreshold: { set(tokens) }`，
 *     额度闸门是 `quotaGate: { state(sessionId), codes, detail?, handedOver? }`，钩子是 `hooks: ['turnStart', …]`（`HOOK_EVENTS` 里它会调的时机），
 *     后台轮来源是 `surface: { source }`，其余写 `true`；没有的能力就不写。钩子缺哪个时机按 `hooks.<时机>` 报。
 *     `detail(sessionId)` 只交补充的字段 `{ since, resetsAt, window, outageId, windows }`（`windows`：`{ <窗口>: { utilization, resetsAt } }`，
 *     `utilization` 是 0–1 的占比）；状态只从 `state` 一处来，两边不会说法不一致。
 *     会话的活动是 `activity(sessionId)` → `{ background, backgroundJobs?, lastOutputAt, busy? }`（还在跑的后台任务数和明细、进程最后一次输出的时间、是否正在跑一轮），
 *     Watchdog 看"项目任务多久没活动"时用；没有这项能力的执行方，只能看日志的时间。
 * - 原生由核心自己登记；它的换新对话、用量、主动压缩、兜底压缩线由上下文模块的压缩引擎提供（`provideNative`），
 *   没装那个引擎时，换新对话写明做不了、用量为 `null`、没有主动压缩；启动完成时还是这样就报一次 `core/native-engine-missing`
 *   （配置错了要让人看见，不等到有人调交接工具），引擎装上以后又卸下也报。
 * - 额度闸门是执行方的能力，不在核心：`core.quota.state(sessionId)` 按这个会话的执行方作答，没有闸门的答 `unknown`；
 *   读的一方一律把 `unknown` 当成"可以继续"。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/executors
 */

import { describeError } from '../executor/errors.js'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { HOOK_EVENTS } from './hooks.js'

/** 执行方登记与会话选择各自报告过的能力缺失。 */
export const executorsDomainSpec = defineDomain({
    name: 'mind_framework_core_executors',
    version: 1,
    layout: 'per-record',
    tables: {
        capabilities: {
            valueSchema: z.object({ missing: z.array(z.string()), at: z.number() }).strict(),
        },
        session_capabilities: {
            valueSchema: z.object({ executor: z.string(), missing: z.array(z.string()), at: z.number() }).strict(),
        },
    },
})

export const REQUIRED = Object.freeze({
    runTurn: '跑一轮（分好类的提问和参考、附提醒；只有参考的一轮也照常跑；交回最终文字和用量）',
    openingSegments: '开新对话时把开头的段放进开头',
    perTurnContext: '每轮附上附提醒和段的变更说明',
    toolEndpoint: '接核心的工具端点',
    interrupt: '中断',
    usage: '每轮报上下文用量和窗口大小',
    newConversation: '换新对话（开头的段加一份交接文档重新开始）',
})

/** 必备能力里值必须是函数的（其余写 `true`）。 */
export const REQUIRED_FUNCTIONS = Object.freeze(['newConversation', 'usage'])

/**
 * `surface` 的形状：`{ source }`，`source` 去掉首尾空白后非空，对象只有这一个字段。
 * 交回去掉首尾空白后的来源；不是这个形状时交回 `null`（登记时据此抛错，不当成没声明）。
 */
function surfaceSource(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    if (Object.keys(value).length !== 1 || typeof value.source !== 'string') return null
    const source = value.source.trim()
    return source === '' ? null : source
}

/** 校验明细的来源、类型和摘要，并规整可空字段。 */
function normalizeBackgroundJobs(jobs) {
    return jobs.flatMap(job => {
        if (typeof job?.source !== 'string' || job.source.trim() === ''
            || typeof job.kind !== 'string' || job.kind.trim() === '' || typeof job.summary !== 'string') return []
        return [{
            id: typeof job.id === 'string' && job.id.trim() !== '' ? job.id : null,
            source: job.source,
            kind: job.kind,
            summary: job.summary.replace(/\s+/g, ' ').trim().slice(0, 200),
            startedAt: Number.isFinite(job.startedAt) ? job.startedAt : null,
        }]
    })
}

/** 可选能力里值的样子：函数，或带某些方法的对象；其余写 `true`。 */
const OPTIONAL_SHAPES = Object.freeze({
    compact: value => typeof value === 'function',
    fallbackThreshold: value => typeof value?.set === 'function',
    quotaGate: value => typeof value?.state === 'function'
        && (value.codes === undefined || (Array.isArray(value.codes) && value.codes.every(code => typeof code === 'string')))
        && (value.detail === undefined || typeof value.detail === 'function')
        && (value.handedOver === undefined || typeof value.handedOver === 'function'),
    surface: value => surfaceSource(value) !== null,
    activity: value => typeof value === 'function',
    queueState: value => typeof value === 'function',
    slotGate: value => typeof value?.acquire === 'function' && typeof value?.enqueue === 'function'
        && (value.releaseTurn === undefined || typeof value.releaseTurn === 'function'),
    steer: value => value === true || typeof value === 'function',
    steerSeen: value => typeof value === 'function',
    boundary: value => typeof value?.landed === 'function',
    handoffTurn: value => typeof value === 'function',
    resourceGuard: value => typeof value === 'function',
})

/** 可选能力，以及没有时框架怎么办。 */
export const OPTIONAL = Object.freeze({
    resume: '每次都按换新对话处理，交接文档取最近一次的',
    compact: '压缩工具对这个执行方的会话不交',
    compactInstructions: '压缩时指定要保留的内容用不上，压缩工具的结果里写明按默认压缩',
    resendAfterCompaction: '下一轮把改过的段整段附上',
    fallbackThreshold: '兜底压缩不可控',
    steer: '附提醒等下一轮',
    steerSeen: '回答边界时把待领的插话按模型还没看过处理',
    quotaGate: '额度用完按普通失败一轮处理，额度状态答 unknown',
    'hooks.turnStart': '先搜再答、验收点提示不生效',
    'hooks.toolBefore': 'guards 不生效，违反固定规矩的工具调用挡不住',
    'hooks.toolAfter': '交回结果后的复核提示、Codex 任务登记不生效',
    'hooks.turnEnd': '回复前核对、说了没做不生效',
    'hooks.turnSettled': '回复前核对、说了没做的记录记不下',
    surface: '不支持后台自己开的一轮',
    skills: '不加载用户级外部 skill 目录',
    skillFilter: '交全部 skill',
    imageAccounting: '不做图片累计提醒',
    activity: '看不出会话里有没有后台任务在跑、进程最后一次输出在什么时候，只能看日志的时间',
    queueState: '会话没有执行方进程排队状态',
    slotGate: '开轮前不检查执行方进程容量',
    boundary: 'DSH 记录里落下边界以后执行方不知道，下一轮按从头交接处理',
    handoffTurn: '切到别的执行方、历史放不下时不能先写交接，只能用最近的记录裁剪着交过去',
    finalDisplay: '桌面上的最终答案显示模型的原文（比如 [照发]），不按定稿另显示一段；手机、经历库、交接照定稿',
    resourceGuard: '按会话查询资源保险时无法确认满足哪些需求，由需求方逐项报告降级',
    processDeny: '路径禁止规则继续由核心检查工具目标路径',
})

const UNCHECKED_OPTIONAL = new Set(['queueState', 'slotGate'])
const SESSION_CAPABILITIES = Object.freeze(['skills', 'steer', 'compact', 'surface', 'imageAccounting', 'resendAfterCompaction'])

/**
 * @param deps.selectionOf - 读会话持久的模型选择（异步；读不出来时为 `undefined`）。
 * @param deps.report - 报异常。
 * @param deps.domain - 存上次报过的缺失能力（`executorsDomainSpec`）；没有时每次登记都照报。
 * @param deps.now - 取当前时间（测试用）。
 */
export function createExecutors({ selectionOf, report, domain, now = Date.now }) {
    const registered = []
    const resourceFaults = new Map()
    // handles 是登记实例自身的故障，不随会话或查询入口重复发布。
    const handlesFaults = new WeakMap()
    const withdrawn = new WeakSet()
    let disposed = false
    let native
    /** 原生的换新对话等是不是已经由压缩引擎补上了（`provideNative` 的撤销没调过）。 */
    let nativeProvided = false
    const NATIVE_MISSING = '原生没装压缩引擎，换新对话、主动压缩都做不了'
    // 原生的其它可选能力由上下文模块补上，这里只核原生自身明确无法补齐的能力。
    const NATIVE_CHECKED = Object.freeze(['finalDisplay'])

    /** 同一执行方的核对排队依次做：上一次还没存下集合，下一次就去读，会把同样几条重报一遍（快速重复登记时）。 */
    const capabilityChecks = new Map()
    function reportCapabilities(id, missingNow) {
        const next = (capabilityChecks.get(id) ?? Promise.resolve()).then(() => checkCapabilities(id, missingNow))
        capabilityChecks.set(id, next.catch(() => {}))
        return next
    }

    /** 和上次报过的比：新缺的各报一条，原来缺、现在有了的报 resolved，没变就不报；存下这次的集合。 */
    async function checkCapabilities(id, missingNow) {
        const table = domain?.table('capabilities')
        const before = table === undefined ? null : (await table.get(id))?.missing ?? null
        const known = new Set(before ?? [])
        const added = missingNow.filter(name => !known.has(name))
        const back = [...known].filter(name => !missingNow.includes(name))
        if (added.length === 0 && back.length === 0 && before !== null) return
        // 先存后报：存不下就都不报（出错由调用方报 core/internal），下次登记照旧和存着的比，变化不会被吞掉。
        if (table !== undefined) await table.put(id, { missing: [...missingNow].sort(), at: now() })
        for (const name of added) {
            report('core/executor-capability-missing', { text: `执行方 ${id} 没有"${name}"，所以${OPTIONAL[name]}`, data: { subject: `${id}/${name}`, executor: id, capability: name, persistent: true } })
        }
        for (const name of back) {
            report('core/executor-capability-missing', { text: `执行方 ${id} 有了"${name}"`, data: { subject: `${id}/${name}`, executor: id, capability: name, resolved: true } })
        }
    }

    /**
     * 登记一个执行方。
     * @param definition - `{ id, handles(selection), required: {能力: true…}, optional: {能力: true | 对象…} }`；
     *   `optional.quotaGate` 要是 `{ state(sessionId) }`。
     * @param options.native - 核心自己登记原生用：兜底，不按 `handles` 先问。
     * @returns 撤销登记。
     */
    function register(definition, { native: isNative = false } = {}) {
        const { id, handles, required = {}, optional = {} } = definition ?? {}
        if (typeof id !== 'string' || id === '') throw new TypeError('执行方要有 id')
        if (typeof handles !== 'function') throw new TypeError(`执行方 ${id} 要有 handles`)
        const missing = Object.keys(REQUIRED).filter(name => (REQUIRED_FUNCTIONS.includes(name) ? typeof required[name] !== 'function' : required[name] !== true))
        if (missing.length > 0) throw new Error(`执行方 ${id} 缺必备能力：${missing.map(name => `${name}（${REQUIRED[name]}）`).join('；')}`)
        // `hooks.<时机>` 只是报缺失用的名字，声明时要写在 `hooks` 数组里：直接写这种键会被当成全缺、悄悄失效，所以拒掉。
        const unknown = Object.keys(optional).filter(name => name !== 'hooks' && (name.startsWith('hooks.') || !(name in OPTIONAL)))
        if (unknown.length > 0) throw new TypeError(`执行方 ${id} 声明了没有的可选能力：${unknown.join('、')}`)
        // 免判来源只认登记时的声明，所以形状不对要当场拒掉：悄悄当成没声明，判免判时就换了一套规矩；放行太宽又会让谁都能借它绕过上限。
        const surface = optional.surface === undefined ? undefined : surfaceSource(optional.surface)
        if (optional.surface !== undefined && surface === null) {
            throw new TypeError(`执行方 ${id} 的可选能力写得不对：surface 要写成 { source }（source 去掉首尾空白后非空，只写这一个字段；不用这项能力就不写）`)
        }
        const malformed = Object.entries(optional)
            .filter(([name, value]) => name !== 'hooks' && value !== false && value !== undefined && (OPTIONAL_SHAPES[name] ?? (v => v === true))(value) !== true)
            .map(([name]) => name)
        if (malformed.length > 0) {
            throw new TypeError(`执行方 ${id} 的可选能力写得不对：${malformed.join('、')}（compact、activity、queueState、handoffTurn、resourceGuard、steerSeen 是函数，steer 写 true 或函数，fallbackThreshold 要有 set，quotaGate 要有 state、handedOver 可选，slotGate 要有 acquire 和 enqueue、releaseTurn 可选，boundary 要有 landed，surface 要 { source }，其余写 true）`)
        }
        // 钩子声明的是它会调的时机：`HOOK_EVENTS` 的子集，每一项写一次。
        const hookEvents = optional.hooks === undefined || optional.hooks === false ? [] : optional.hooks
        if (!Array.isArray(hookEvents)) {
            throw new TypeError(`执行方 ${id} 的可选能力写得不对：hooks 是时机的数组（${HOOK_EVENTS.join('、')}）`)
        }
        const unknownEvents = hookEvents.filter(event => !HOOK_EVENTS.includes(event))
        if (unknownEvents.length > 0) {
            throw new TypeError(`执行方 ${id} 的可选能力写得不对：hooks 里有不认识的时机 ${unknownEvents.join('、')}（hooks 是时机的数组，时机是 ${HOOK_EVENTS.join('、')}）`)
        }
        if (new Set(hookEvents).size !== hookEvents.length) {
            throw new TypeError(`执行方 ${id} 的可选能力写得不对：hooks 里有时机重复（hooks 是时机的数组，每个时机写一次）`)
        }
        if (registered.some(item => item.id === id) || native?.id === id) throw new Error(`执行方 ${id} 已经登记过`)
        const value = { id, handles, required: { ...required }, optional: { ...optional } }
        // 免判来源复制一份、冻起来：登记以后插件再改自己那个对象，判免判时读到的还是登记时声明的那一个。
        if (surface !== undefined) value.optional.surface = Object.freeze({ source: surface })
        if (isNative) native = value
        else registered.push(value)
        // 原生的能力会由上下文模块补上（provideNative），别的执行方登记了就不变。
        if (!isNative) {
            Object.freeze(value.required)
            Object.freeze(value.optional)
        }
        // 原生的可选能力由上下文模块随后补上，登记这一刻缺的不算数。
        if (!isNative) {
            const missingNow = Object.keys(OPTIONAL).filter((name) => {
                if (UNCHECKED_OPTIONAL.has(name)) return false
                if (!name.startsWith('hooks.')) return optional[name] === undefined || optional[name] === false
                return !hookEvents.includes(name.slice('hooks.'.length))
            })
            reportCapabilities(id, missingNow).catch(error => report('core/internal', { text: `核对执行方 ${id} 的缺失能力出错（${describeError(error)}）` }))
        }
        return () => {
            withdrawn.add(value)
            if (isNative && native === value) native = undefined
            const index = registered.indexOf(value)
            if (index >= 0) registered.splice(index, 1)
            closeHandlesFault(value)
            for (const [sessionId, fault] of resourceFaults) {
                if (fault.executor === value) closeResourceFault(sessionId)
            }
        }
    }

    /** 这个会话归哪个执行方；模型选择读不出来时为 `undefined`，默认报一条（`quiet: true` 时静默）。 */
    async function executorOf(sessionId, { quiet = false } = {}) {
        return readExecutor(String(sessionId), quiet ? () => {} : report)
    }

    /** 归属只读一次，资源查询可接管诊断提交；归属算法与普通查询相同。 */
    async function readExecutor(id, diagnose) {
        let selection
        try {
            selection = await selectionOf(id)
        } catch (error) {
            diagnose('core/executor-unknown', { sessionId: id, text: `会话 ${id} 的模型选择读不出（${describeError(error)}），认不出归哪个执行方` })
            return undefined
        }
        if (selection === undefined) {
            diagnose('core/executor-unknown', { sessionId: id, text: `会话 ${id} 的模型选择读不出，认不出归哪个执行方` })
            return undefined
        }
        return executorFor(selection, id)
    }

    /** 连续故障先认领再报告；撤销或关闭后不接受迟到观察。 */
    function openHandlesFault(executor, sessionId, error) {
        if (disposed || withdrawn.has(executor) || handlesFaults.has(executor)) return
        const detail = { ...sessionId === undefined ? {} : { sessionId },
            text: `执行方 ${executor.id} 的 handles 抛错（${describeError(error)}），跳过它`,
            data: { subject: `${executor.id}/handles`, executorId: executor.id, persistent: true } }
        handlesFaults.set(executor, detail)
        report('core/executor-handles-threw', detail)
    }

    /** 实际成功、撤销和核心关闭共用原报告的 subject 及会话上下文。 */
    function closeHandlesFault(executor) {
        const detail = handlesFaults.get(executor)
        if (detail === undefined) return
        handlesFaults.delete(executor)
        report('core/executor-handles-threw', { ...detail, text: `执行方 ${executor.id} 的 handles 故障已关闭`,
            data: { ...detail.data, resolved: true } })
    }

    /**
     * 某个模型选择归哪个执行方（不看会话）：切模型时按请求头里的新旧选择各问一次。
     * @param selection - `{ provider, model }`。
     * @param sessionId - 只用在报异常里。
     */
    function executorFor(selection, sessionId) {
        for (const executor of registered) {
            let handles
            try {
                handles = executor.handles(selection)
            } catch (error) {
                openHandlesFault(executor, sessionId, error)
                continue
            }
            // true/false 都是实际调用成功；被前面候选接住而没检查的不算恢复。
            closeHandlesFault(executor)
            if (handles === true) return executor
        }
        return native
    }

    /** 这个会话的执行方有没有某项可选能力（认不出执行方的算没有）；钩子按 `hooks.<时机>` 问 `optional.hooks` 里有没有。 */
    async function has(sessionId, capability) {
        return hasCapability(await executorOf(sessionId), capability)
    }

    function hasCapability(executor, capability) {
        const optional = executor?.optional
        if (optional === undefined) return false
        if (capability.startsWith('hooks.')) {
            return Array.isArray(optional.hooks) && optional.hooks.includes(capability.slice('hooks.'.length))
        }
        const value = optional[capability]
        return value !== undefined && value !== false
    }

    /** 按本轮确切执行身份读当前登记；不调用能力回调，也不重读会话模型。 */
    function hasFor(executorId, capability) {
        return hasCapability(registeredOf(executorId), capability)
    }

    function registeredOf(executorId) {
        return registered.find(item => item.id === executorId) ?? (native?.id === executorId ? native : undefined)
    }

    /** 查询特定消息的插话状态。给出运行轮执行方时，始终按该登记查询。 */
    async function steerState(sessionId, { messageId, executorId } = {}) {
        const id = String(sessionId)
        const executor = executorId === undefined ? await executorOf(id) : registeredOf(executorId)
        const steer = executor?.optional.steer
        if (steer === true) return 'ready'
        if (typeof steer !== 'function') return 'unsupported'
        try {
            return await steer(id, { messageId, executorId })
        } catch {
            return 'unsupported'
        }
    }

    const sessionChecks = new Map()
    function selectionApplied(sessionId, next, previous) {
        if (next === undefined || domain === undefined || disposed) return
        // 派发事件时记录能力。排队期间可有后续选择，原生压缩引擎也可能装卸。
        const available = new Set(SESSION_CAPABILITIES.filter(name => hasCapability(next, name)))
        const previouslyAvailable = SESSION_CAPABILITIES.filter(name => hasCapability(previous, name))
        const pending = (sessionChecks.get(sessionId) ?? Promise.resolve())
            .then(() => checkSessionCapabilities(sessionId, next.id, available, previous?.id, previouslyAvailable))
            .catch(error => report('core/internal', { sessionId, text: `核对会话执行方的缺失能力出错（${describeError(error)}）` }))
        sessionChecks.set(sessionId, pending)
        void pending.finally(() => {
            if (sessionChecks.get(sessionId) === pending) sessionChecks.delete(sessionId)
        })
    }

    async function checkSessionCapabilities(sessionId, executor, available, previousId, previouslyAvailable) {
        const table = domain.table('session_capabilities')
        const before = await table.get(sessionId)
        const from = before?.executor ?? previousId
        const previous = from === previousId
            ? previouslyAvailable
            : SESSION_CAPABILITIES.filter(name => hasFor(from, name))
        const known = new Set(before?.missing)
        const added = from === executor ? [] : previous.filter(name => !available.has(name) && !known.has(name))
        const recovered = SESSION_CAPABILITIES.filter(name => known.has(name) && available.has(name))
        if (before?.executor === executor && added.length === 0 && recovered.length === 0) return
        const missing = SESSION_CAPABILITIES.filter(name => !available.has(name) && (known.has(name) || added.includes(name)))
        await table.put(sessionId, { executor, missing, at: now() })
        for (const capability of added) {
            report('core/executor-capability-missing', {
                sessionId, text: `会话 ${sessionId} 从 ${from} 切到 ${executor}，缺少"${capability}"，所以${OPTIONAL[capability]}`,
                data: { subject: `session:${sessionId}/${capability}`, sessionId, from, to: executor, capability, persistent: true },
            })
        }
        for (const capability of recovered) {
            report('core/executor-capability-missing', {
                sessionId, text: `会话 ${sessionId} 的执行方 ${executor} 恢复了"${capability}"`,
                data: { subject: `session:${sessionId}/${capability}`, sessionId, from, to: executor, capability, resolved: true },
            })
        }
    }

    const RESOURCE_FIELDS = Object.freeze(['processTreeMemoryLimit', 'sessionMemoryLimit', 'sessionEnv'])
    const resourceSnapshot = (executorId, value = {}) => Object.freeze({
        executorId,
        processTreeMemoryLimit: value.processTreeMemoryLimit === true,
        sessionMemoryLimit: value.sessionMemoryLimit === true,
        sessionEnv: value.sessionEnv === true,
    })

    function checkedResources(value) {
        if (value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') {
            Promise.resolve(value).catch(() => {})
            throw new TypeError('resourceGuard 要同步返回三项 boolean 的对象')
        }
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new TypeError('resourceGuard 要同步返回三项 boolean 的对象')
        }
        if (RESOURCE_FIELDS.some(key => typeof value[key] !== 'boolean')) throw new TypeError('resourceGuard 的三项值必须都是 boolean')
        if (value.sessionMemoryLimit && !value.processTreeMemoryLimit) throw new TypeError('resourceGuard 的 sessionMemoryLimit 为 true 时 processTreeMemoryLimit 必须为 true')
        return { processTreeMemoryLimit: value.processTreeMemoryLimit, sessionMemoryLimit: value.sessionMemoryLimit, sessionEnv: value.sessionEnv }
    }

    function closeResourceFault(sessionId) {
        const fault = resourceFaults.get(sessionId)
        if (fault === undefined) return
        resourceFaults.delete(sessionId)
        report(fault.kind, { sessionId, text: `会话 ${sessionId} 的资源声明查询故障已关闭`, data: { ...fault.data, resolved: true } })
    }

    function openResourceFault(sessionId, executor, reason) {
        if (resourceFaults.has(sessionId)) return
        const executorId = executor?.id ?? null
        const kind = executor === undefined ? 'core/executor-unknown' : 'core/executor-resource-guard-failed'
        const data = executor === undefined
            ? { subject: `${sessionId}/resourceGuard-owner`, executorId, reason }
            : { subject: `${sessionId}/${executorId}/resourceGuard`, executorId, reason, persistent: true }
        resourceFaults.set(sessionId, { executor, kind, data })
        report(kind, { sessionId, text: `会话 ${sessionId} 的 resourceGuard 无法确认（${reason}）`, data })
    }

    /** 每次读取实际归属，连续故障按会话和登记实例去重。 */
    async function resourceGuardOf(sessionId) {
        const id = String(sessionId)
        if (disposed) return resourceSnapshot(null)
        let diagnosis
        const executor = await readExecutor(id, (_kind, detail) => { diagnosis = detail.text })
        if (disposed) return resourceSnapshot(null)
        if (executor !== undefined && withdrawn.has(executor)) return resourceSnapshot(executor.id)
        if (resourceFaults.get(id)?.executor !== executor) closeResourceFault(id)
        if (executor === undefined) {
            openResourceFault(id, undefined, diagnosis ?? '没有已登记的执行方可接此会话')
            return resourceSnapshot(null)
        }
        let value
        try {
            const callback = executor.optional.resourceGuard
            value = typeof callback === 'function' ? checkedResources(callback(id)) : undefined
        } catch (error) {
            if (!disposed && !withdrawn.has(executor)) openResourceFault(id, executor, describeError(error))
            return resourceSnapshot(executor.id)
        }
        if (disposed || withdrawn.has(executor)) return resourceSnapshot(executor.id)
        closeResourceFault(id)
        return resourceSnapshot(executor.id, value)
    }

    /** 核心关闭时不等待挂起的归属读取；清理状态并使其迟到结果失效。 */
    function dispose() {
        if (disposed) return
        disposed = true
        for (const executor of registered) closeHandlesFault(executor)
        for (const sessionId of resourceFaults.keys()) closeResourceFault(sessionId)
    }

    /**
     * 这个执行方登记的后台轮来源（可选能力 `surface` 的 `{ source }`）：判免判时只认它，别的插件的声明和消息上的标记都不认。
     * 没登记这项能力、或没有这个执行方时为 `null`。
     * @param executorId - 执行方编号（`executorOf` 交回的那个对象的 `id`）。
     */
    function surfaceSourceOf(executorId) {
        const executor = registeredOf(executorId)
        return executor?.optional?.surface?.source ?? null
    }

    /** 额度状态：按这个会话的执行方作答，没有闸门、认不出执行方的答 `unknown`。 */
    async function quotaState(sessionId) {
        const gate = (await executorOf(sessionId))?.optional.quotaGate
        if (gate === undefined) return 'unknown'
        try {
            const state = await gate.state(String(sessionId))
            return ['ok', 'limited', 'unknown'].includes(state) ? state : 'unknown'
        } catch (error) {
            report('core/quota-state-failed', { sessionId: String(sessionId), text: `额度状态读不出（${describeError(error)}），按 unknown` })
            return 'unknown'
        }
    }

    /**
     * 额度现状加上补充的字段（出口说额度用完、用量提醒时用）：`state` 取 `quotaState`，其余取闸门的 `detail`；
     * `cause`、`reason` 说明这次停用是额度用完（`'usage'`）还是账号用不了（`'account'`，`reason` 是执行方认的错误码），
     * 没停用时都是 null。`label` 是执行方给通知用的名称。没有 `detail`、或读不出时，补充的字段都是 null。
     */
    async function quotaDetail(sessionId) {
        const state = await quotaState(sessionId)
        const empty = { since: null, resetsAt: null, window: null, outageId: null, windows: null, cause: null, reason: null, label: null }
        const gate = (await executorOf(sessionId))?.optional.quotaGate
        if (typeof gate?.detail !== 'function') return { state, ...empty }
        let detail
        try {
            detail = await gate.detail(String(sessionId))
        } catch (error) {
            report('core/quota-detail-failed', { sessionId: String(sessionId), text: `额度详情读不出（${describeError(error)}），只给状态` })
            return { state, ...empty }
        }
        const pick = key => (detail?.[key] === undefined ? null : detail[key])
        const label = detail?.label
        return {
            state, since: pick('since'), resetsAt: pick('resetsAt'), window: pick('window'), outageId: pick('outageId'),
            windows: pick('windows'), cause: pick('cause'), reason: pick('reason'),
            label: typeof label === 'string' ? label.trim() || null : null,
        }
    }

    /**
     * 会话的活动（执行方的可选能力 `activity`）：`{ background, backgroundJobs?, lastOutputAt, busy? }`，
     * `background` 是还在跑的后台任务数；旧版执行方只提供正计数时省略 `backgroundJobs`。
     * `lastOutputAt` 是进程最后一次输出的时间（没有为 null）。`busy` 是进程是否正在跑一轮，由执行方提供布尔值时返回。
     * 执行方没有这项能力、认不出执行方、或读不出时为 null。
     */
    async function activity(sessionId) {
        const read = (await executorOf(sessionId))?.optional.activity
        if (typeof read !== 'function') return null
        let value
        try {
            value = await read(String(sessionId))
        } catch (error) {
            report('core/activity-failed', { sessionId: String(sessionId), text: `会话的活动读不出（${describeError(error)}），只能看日志的时间` })
            return null
        }
        if (value === null || value === undefined) return null
        const background = Number.isInteger(value.background) && value.background > 0 ? value.background : 0
        const lastOutputAt = Number.isFinite(value.lastOutputAt) ? value.lastOutputAt : null
        const busy = value.busy
        const result = { background, lastOutputAt }
        if (typeof busy === 'boolean') result.busy = busy
        if (Array.isArray(value.backgroundJobs)) result.backgroundJobs = normalizeBackgroundJobs(value.backgroundJobs)
        else if (background === 0) result.backgroundJobs = []
        return result
    }

    /** 读取执行方当前的进程排队状态。 */
    async function queueState(sessionId) {
        try {
            const id = String(sessionId)
            const optional = (await executorOf(id))?.optional
            return typeof optional?.queueState === 'function' ? await optional.queueState(id) ?? null : null
        } catch {
            return null
        }
    }

    /**
     * 这一轮以这个错误码结束，是不是"额度用完、由执行方的闸门恢复后唤醒"的那种（这种不算失败的一轮）。
     * 执行方的 `quotaGate.codes` 列出它报额度用完时用的错误码；没有闸门的执行方，额度用完照普通失败处理。
     */
    async function gatedFailure(sessionId, code) {
        const codes = (await executorOf(sessionId))?.optional.quotaGate?.codes ?? []
        return codes.includes(code)
    }

    /**
     * 上下文模块的压缩引擎给原生补上换新对话、用量、主动压缩、兜底压缩线。
     * @returns 撤销（换回"做不了"的那一份）。
     */
    function provideNative({ newConversation, usage, compact, fallbackThreshold } = {}) {
        if (native === undefined) throw new Error('原生执行方还没登记')
        if (typeof newConversation !== 'function' || typeof usage !== 'function') throw new TypeError('provideNative 要给 newConversation 和 usage')
        const before = { required: { ...native.required }, optional: { ...native.optional } }
        if (nativeProvided) throw new Error('原生的换新对话等已经由一个压缩引擎补上了')
        const target = native
        target.required.newConversation = newConversation
        target.required.usage = usage
        if (typeof compact === 'function') target.optional.compact = compact
        if (typeof fallbackThreshold?.set === 'function') target.optional.fallbackThreshold = fallbackThreshold
        nativeProvided = true
        return () => {
            target.required = before.required
            target.optional = before.optional
            nativeProvided = false
            // 核心自己卸下时原生也跟着走，不用报；只有原生还在、引擎走了，才是"现在做不了了"。
            if (native === target) report('core/native-engine-missing', { text: `原生的压缩引擎卸下了：${NATIVE_MISSING}` })
        }
    }

    /** 启动完成时调：核原生压缩引擎和不能由上下文模块补齐的可选能力。 */
    function checkNative() {
        if (native === undefined) return
        if (!nativeProvided) report('core/native-engine-missing', { text: NATIVE_MISSING })
        const missingNow = NATIVE_CHECKED.filter(name => native.optional[name] === undefined || native.optional[name] === false)
        reportCapabilities(native.id, missingNow).catch(error => report('core/internal', { text: `核对执行方 ${native.id} 的缺失能力出错（${describeError(error)}）` }))
    }

    function list() {
        return [...registered, ...native === undefined ? [] : [native]].map(({ id, optional }) => ({ id, optional: Object.keys(optional).filter(name => optional[name] !== false) }))
    }

    return Object.freeze({ register, executorOf, executorFor, has, hasCapability, hasFor, steerState, selectionApplied, resourceGuardOf, surfaceSourceOf, quotaState, quotaDetail, activity, queueState, gatedFailure, provideNative, checkNative, list, dispose })
}
