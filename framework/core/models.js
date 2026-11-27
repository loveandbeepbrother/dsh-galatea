/** 会话模型的真相只在上游；设置表只保存下一次新对话要换的目标。 */
import { describeError } from '../executor/errors.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { storageKey } from './settings.js'

const NEXT = 'core.model.next'
const SOURCE = 'core.model.nextSource'
const WAIT = '跨执行方中途换会丢上下文，等下一次新对话再换'

export function registerSessionModels(ctx, { settings, domain, resolveAgent, selectionOf, executors, pick, running, report }) {
    // 推理强度在设置时算好，turn/end 同步兑现，下一轮取模型之前不再异步等待。
    const afterTurn = new Map()
    ctx.on('session/event', (session, event) => {
        if (event?.type !== 'turn/end') return
        const id = String(session.id)
        const queued = afterTurn.get(id)
        if (queued === undefined) return
        // session/event 发布期间不能重入 append；微任务先于 AgentLoop await turn() 后的下一轮。
        queueMicrotask(async () => {
            if (afterTurn.get(id) !== queued) return
            afterTurn.delete(id)
            try {
                const current = queued.agent.model.current()
                if (!isDeepStrictEqual(current, queued.before)) {
                    // 菜单和其它直接 select 的入口都以同一处上游现值为准，不覆盖后来选择。
                    const at = Date.now()
                    await domain.table('setting_changes').put(`${at}-${randomUUID()}`, {
                        by: { kind: 'program', plugin: 'mind-framework-core' }, at,
                        action: 'cancel', scope: 'session', id, name: 'core.model',
                        from: { value: `${queued.selection.provider}/${queued.selection.model}` },
                        to: { value: `${current.provider}/${current.model}` },
                        reason: '排队后会话的模型选择已变化，轮末待换目标作废，保留后来选择',
                    })
                    return
                }
                queued.agent.model.select(queued.selection)
            } catch (error) {
                report('core/next-turn-model-failed', { sessionId: id, text: `下一轮的模型没选上或作废记录没写成（${describeError(error)}）` })
            }
        })
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => afterTurn.delete(String(agent.session.id)))
    const values = () => domain.table('settings')
    const parse = value => {
        if (typeof value !== 'string' || !/^[^/]+\/.+$/.test(value)) throw new TypeError('要是 <provider>/<model>')
        const slash = value.indexOf('/')
        return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
    }
    async function validate(value) {
        const selected = parse(value)
        const controller = ctx.get('sessionController')
        if (typeof controller?.modelCatalog !== 'function') throw new Error('没有 sessionController，读不到模型菜单')
        const catalog = await controller.modelCatalog()
        const choices = catalog.groups.flatMap(group => group.models.map(model => `${group.id}/${model.id}`))
        if (!choices.includes(value)) throw new Error(`模型不在菜单里；可选：${choices.join('、') || '（空）'}`)
        return selected
    }
    async function pending(id, target) {
        const key = storageKey('session', id)
        const row = { ...values().get(key) }
        if (target === undefined) {
            delete row[NEXT]
            delete row[SOURCE]
        } else {
            row[NEXT] = target
            // 会话直接设 core.model 的跨执行方等待，不再属于此前的项目设置。
            delete row[SOURCE]
        }
        if (Object.keys(row).length === 0) await values().delete(key)
        else await values().put(key, row)
    }
    async function select(id, value, { defer = false } = {}) {
        const selection = parse(value)
        const agent = await resolveAgent(id)
        const before = agent.model.current()
        const reasoningEffort = await pick(id, selection)
        const now = agent.model.current()
        if (now?.provider !== before?.provider || now?.model !== before?.model) throw new Error('设置期间这个会话的模型被别处改过，请重试')
        const selected = { ...selection, ...reasoningEffort === undefined ? {} : { reasoningEffort } }
        // 最后的 running 检查与登记不能隔 await；选择失败时保留原有新对话目标。
        if (defer && running(id)) {
            afterTurn.set(id, { agent, selection: selected, before: structuredClone(now) })
            await pending(id, undefined)
            return true
        }
        agent.model.select(selected)
        afterTurn.delete(id)
        await pending(id, undefined)
        return false
    }
    ctx.effect(() => settings.declare({
        name: NEXT,
        describe: 'model menu item as <provider>/<model> to select at the next conversation, or null when none is pending',
        levels: ['session'], validate, sourceKey: SOURCE,
        fallback: () => ({ value: null, source: 'default' }),
        effect: `下一次新对话换上并清除；${WAIT}。可 clear 取消等待。`,
    }), 'mind-framework-core: next conversation model')
    ctx.effect(() => settings.declare({
        name: 'core.model',
        describe: 'current upstream session model menu item as <provider>/<model>',
        levels: ['session'], validate,
        read: async id => {
            const selection = await selectionOf(id)
            if (!selection?.provider || !selection?.model) throw new Error(`会话 ${id} 的上游模型选择读不到`)
            return `${selection.provider}/${selection.model}`
        },
        write: async (id, value) => {
            const previous = await executors.executorOf(id)
            const next = executors.executorFor(parse(value), id)
            if (previous === undefined || next === undefined) throw new Error('认不出模型的执行方，不能换模型')
            if (previous.id !== next.id) {
                await pending(id, value)
                return { applied: 'next-conversation', note: `${WAIT}：${value}。` }
            }
            const deferred = await select(id, value, { defer: true })
            return { applied: deferred ? 'next-turn' : 'now', note: '同一执行方，下一轮生效；上游全局默认不变。' }
        },
        effect: `同一执行方下一轮生效；${WAIT}。当前值在上游，不支持 clear；取消等待请 clear core.model.next。`,
    }), 'mind-framework-core: session model')

    // 与工具设置串行；只消费统一的新对话信号到达时已等待的目标。
    function conversationStarted(sessionId) {
        const id = String(sessionId)
        // 只消费信号发生时已经在等的目标，不能把排队期间后来设的目标误当作本次边界之前的请求。
        const target = values().get(storageKey('session', id))?.[NEXT]
        if (target === undefined) return Promise.resolve()
        return settings.serial(async () => {
            if (values().get(storageKey('session', id))?.[NEXT] !== target) return
            await validate(target)
            await select(id, target)
        })
    }
    // 与 assistant_settings 设置 core.model.next 完全同路；即使同执行方也只登记、不立即选择。
    function scheduleNext(sessionId, value, { by, source }) {
        return settings.set({ scope: 'session', id: String(sessionId), name: NEXT, value, source }, by)
    }
    function cancelNext(sessionId, { by, source }) {
        if (typeof source !== 'string' || source === '') throw new TypeError('按来源撤销要指定非空 source')
        return settings.clear({ scope: 'session', id: String(sessionId), name: NEXT, onlyIfSource: source }, by)
    }
    // 交接屏障同步取这一刻的等待状态；轮末队列不能仅凭 core.model.next 判断。
    const hasPending = sessionId => afterTurn.has(String(sessionId)) || values().get(storageKey('session', String(sessionId)))?.[NEXT] !== undefined
    return { conversationStarted, scheduleNext, cancelNext, hasPending }
}
