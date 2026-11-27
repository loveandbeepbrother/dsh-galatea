/** 一件活结束只交一次；种类由生产方声明，投递只经 core.deliver。 */
import { describeError } from '../executor/errors.js'
import { createHash, randomUUID } from 'node:crypto'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

export const WAIT_TOOL = 'assistant_wait'
export const WAIT_SOURCE = 'wait-ended'
const BATCH_MS = 10_000
const RETRY_MS = 300_000
const MISSING_MS = 600_000
const STALE_MS = 7 * 86400_000
const WAIT_PAGE_BYTES = 24 * 1024
const ownerSchema = z.object({ kind: z.enum(['hub', 'session', 'external']), id: z.string().optional() }).strict()
const resultSchema = z.object({ status: z.string().min(1), text: z.string(), usage: z.unknown().optional(), notice: z.string().optional(), silent: z.boolean().optional(), data: z.unknown().optional() }).strict()
const batchSchema = z.object({ ids: z.array(z.string()), key: z.string(), text: z.string(), to: z.string(), fallback: z.boolean() }).strict()

// 照 external.js：核心自己持有、per-record、strict schema 的独立存储域。
export const waitsDomainSpec = defineDomain({
    name: 'mind_framework_core_waits', version: 1, layout: 'per-record',
    tables: {
        endings: { valueSchema: z.object({ kind: z.string(), ref: z.string(), result: resultSchema, endedAt: z.number() }).strict() },
        waits: { valueSchema: z.object({
            id: z.string(), kind: z.string(), ref: z.string(), refIsUnique: z.boolean().optional(), describe: z.string(), owner: ownerSchema, note: z.string(),
            registeredAt: z.number(), state: z.enum(['waiting', 'ended', 'delivered', 'abandoned', 'undeliverable', 'canceled']),
            result: resultSchema.nullable(), endedAt: z.number().nullable(), deliveredAt: z.number().nullable(),
            attempts: z.number(), unknowns: z.number(), retryAt: z.number(), pollAt: z.number(),
            deliveryKey: z.string(), customKey: z.boolean(), fullText: z.string(), batch: batchSchema.nullable(),
            staleReportedAt: z.number().nullable(), staleRetryAt: z.number(), staleAttempts: z.number(),
            pendingError: z.object({ phase: z.string(), reason: z.string(), retryAt: z.number() }).strict().optional(),
        }).strict() },
    },
})

function ownerOf(caller) {
    if (caller?.viaSubagent) throw new Error('子代理不能调用等待写工具，请让主会话自己做。')
    if (caller?.kind === 'external') {
        if (caller.readOnly) throw new Error('只读外部调用方不能登记或确认等待')
        return { kind: 'external', id: caller.name ?? caller.id }
    }
    if (caller?.kind === 'hub' || caller?.role === 'hub') return { kind: 'hub' }
    if (caller?.kind === 'session' && (caller.sessionId ?? caller.id)) return { kind: 'session', id: caller.sessionId ?? caller.id }
    throw new Error('等待需要会话或外部调用方身份')
}
const sameOwner = (a, b) => a.kind === b.kind && a.id === b.id
const pending = row => row.state !== 'canceled' && row.result !== null && row.deliveredAt === null && !row.result.silent
const ownerText = owner => owner.kind === 'hub' ? '中枢' : `${owner.kind}:${owner.id}`
const terminal = row => row.state !== 'waiting'

/** now/timers 可注入；落盘迁移串行，生产方回调和 next 挂起均不占队列。 */
export function createWaits(domain, { deliver, report, now = Date.now, timers = { set: setTimeout, clear: clearTimeout }, checkTimeoutMs = 30_000 }) {
    if (!Number.isInteger(checkTimeoutMs) || checkTimeoutMs <= 0) throw new TypeError('checkTimeoutMs 要是正整数毫秒')
    const table = () => domain.table('waits')
    const rows = () => [...table().entries()].map(([, row]) => row)
    const kinds = new Map()
    const listeners = new Set()
    const checking = new Set(), calls = new Set(), timedOut = new Map()
    const recoveryRetries = new Map()
    const endingKey = (kind, ref) => createHash('sha256').update(JSON.stringify([kind, ref])).digest('hex')
    // 无声明的旧登记先等生产方声明；新登记把 ref 语义一同保存，恢复不依赖模块装载顺序。
    const endingOf = row => (kinds.get(row.kind)?.refIsUnique ?? row.refIsUnique) === true
        ? domain.table('endings').get(endingKey(row.kind, row.ref)) : undefined
    let chain = Promise.resolve(), timer, timerAt, stopped = false, started = false
    const bootAt = now()
    const serial = job => {
        if (stopped) return Promise.reject(new Error('等待服务已停止'))
        const next = chain.then(async () => {
            try { return await job() }
            finally { schedule() }
        })
        chain = next.catch(() => {})
        return next
    }
    const notify = () => { for (const listener of [...listeners]) listener() }
    const put = row => table().put(row.id, row)

    // 回调在队列外执行；超时后忽略迟到结果，下一次轮询重新检查。
    async function producerCall(definition, method, ...args) {
        if (stopped) throw new Error('等待服务已停止')
        const callKey = JSON.stringify([method, args[0]])
        let timeout, cancel
        const boundary = new Promise((_, reject) => {
            cancel = () => reject(new Error('等待服务已停止'))
            timeout = timers.set(() => {
                const failures = timedOut.get(definition.kind) ?? new Set()
                if (!failures.size) report('core/wait-check-timeout', {
                    text: `等待种类 ${definition.kind} 的 ${method} 超过 ${checkTimeoutMs} 毫秒，稍后重试。`,
                    data: { kind: definition.kind, method, timeoutMs: checkTimeoutMs },
                })
                failures.add(callKey); timedOut.set(definition.kind, failures)
                reject(Object.assign(new Error(`等待种类 ${definition.kind} 的 ${method} 超时`), { code: 'WAIT_CHECK_TIMEOUT' }))
            }, checkTimeoutMs)
        })
        calls.add(cancel)
        try {
            const value = await Promise.race([Promise.resolve().then(() => definition[method](...args)), boundary])
            const failures = timedOut.get(definition.kind)
            failures?.delete(callKey)
            if (failures?.size === 0) timedOut.delete(definition.kind)
            return value
        } finally { timers.clear(timeout); calls.delete(cancel) }
    }

    function declareKind(definition) {
        const { kind, describe, validate, check, pollSec = 30, fullText, refIsUnique } = definition ?? {}
        if (typeof kind !== 'string' || !kind || typeof describe !== 'string' || !describe) throw new TypeError('种类需要 kind、describe')
        if (typeof validate !== 'function' || typeof fullText !== 'function') throw new TypeError('种类需要 validate、fullText 函数')
        if (check !== undefined && typeof check !== 'function') throw new TypeError('check 要是函数')
        if (refIsUnique === false && typeof check !== 'function') throw new TypeError('可复用条件必须声明 check')
        if (!Number.isFinite(pollSec) || pollSec <= 0) throw new TypeError('pollSec 要是正数')
        if (typeof refIsUnique !== 'boolean') throw new TypeError('种类必须声明 refIsUnique：ref 是否唯一标识一件活')
        if (kinds.has(kind)) throw new Error(`种类 ${kind} 已声明`)
        const declared = { ...definition, pollSec }
        kinds.set(kind, declared)
        // 声明也是恢复入口；推送种类没有轮询，不能指望下一次扫描碰巧补齐。
        if (rows().some(row => row.kind === kind && row.state === 'waiting'
            && (row.refIsUnique === undefined || endingOf(row)))) {
            serial(() => recoverEndings(kind)).catch(error => {
                if (!stopped) report('core/wait-recovery-failed', { text: `恢复等待种类 ${kind} 失败（${describeError(error)}）`, data: { kind } })
            })
        } else schedule()
        return () => {
            if (kinds.get(kind) === declared) { kinds.delete(kind); schedule() }
        }
    }

    async function finish(row, result, state = 'ended', endedAt = now()) {
        const parsed = resultSchema.parse(result)
        await put({ ...row, state: parsed.silent ? 'delivered' : state, result: parsed, endedAt,
            deliveredAt: parsed.silent ? now() : null, retryAt: endedAt + BATCH_MS })
        notify()
    }

    /** 持久登记/批次本身就是冻结清单；失败保留待办及原因，单项存储也不可写时经报告出口交回。 */
    async function eachPending(items, phase, work) {
        let firstError
        for (const item of [...items]) {
            const ids = item.ids ?? [item.id]
            try {
                await work(item)
                for (const id of ids) {
                    const current = table().get(id)
                    if (!current || (current.state === 'waiting' && phase !== '恢复')) continue
                    if (current.pendingError) {
                        const { pendingError, ...recovered } = current
                        await put(recovered)
                    }
                    recoveryRetries.delete(id)
                }
            } catch (error) {
                firstError ??= error
                const pendingError = { phase, reason: describeError(error), retryAt: now() + RETRY_MS }
                for (const id of ids) {
                    const current = table().get(id)
                    if (current?.state === 'waiting') recoveryRetries.set(id, pendingError.retryAt)
                    if (current) {
                        try { await put({ ...current, pendingError }) }
                        catch { /* 存储故障也挡住诊断字段时，原待办仍在；下面必须报告。 */ }
                    }
                }
                report('core/wait-item-pending', { text: `等待 ${ids.join('、')} ${phase}失败，保留待处理（${pendingError.reason}）`,
                    data: { subject: ids.join(','), waitId: ids[0], waitIds: ids, ...pendingError } })
            }
        }
        return firstError
    }
    async function recoverEndings(kind) {
        await eachPending(rows().filter(row => row.state === 'waiting' && (kind === undefined || row.kind === kind)), '恢复', async row => {
            const definition = kinds.get(row.kind)
            if (row.refIsUnique === undefined && definition) {
                row = { ...row, refIsUnique: definition.refIsUnique }
                await put(row)
            }
            const ending = endingOf(row)
            if (ending) await finish(row, ending.result, 'ended', ending.endedAt)
        })
    }

    async function register({ kind, ref, note = '' } = {}, caller, { legacyDeliveryKey } = {}) {
        const owner = ownerOf(caller)
        const definition = kinds.get(kind)
        if (!definition) throw new Error(`等不了 ${kind}：声明这个种类的模块没开`)
        if (typeof ref !== 'string' || !ref || typeof note !== 'string') throw new TypeError('ref 要是非空字符串，note 要是字符串')
        const validated = await producerCall(definition, 'validate', ref, caller)
        if (validated !== undefined && validated !== true && validated?.ok !== true) throw new Error(`等待验证未通过：${validated?.reason ?? (typeof validated === 'string' ? validated : kind)}`)
        const id = randomUUID()
        const fullText = await producerCall(definition, 'fullText', ref)
        if (typeof fullText !== 'string' || !fullText) throw new Error('种类没有提供取全文的办法')
        const key = legacyDeliveryKey ?? `wait-${id}`
        if (typeof key !== 'string' || !key) throw new Error('旧登记的 legacyDeliveryKey 要是非空字符串')
        const row = await serial(async () => {
            if (kinds.get(kind) !== definition) throw new Error(`等不了 ${kind}：声明这个种类的模块没开或已变更`)
            const row = { id, kind, ref, refIsUnique: definition.refIsUnique, describe: definition.describe, owner, note, registeredAt: now(), state: 'waiting',
                result: null, endedAt: null, deliveredAt: null, attempts: 0, unknowns: 0, retryAt: 0, pollAt: now(),
                deliveryKey: key, customKey: legacyDeliveryKey !== undefined, fullText, batch: null, staleReportedAt: null, staleRetryAt: 0, staleAttempts: 0 }
            await put(row)
            const ending = endingOf(row)
            if (ending) await finish(row, ending.result, 'ended', ending.endedAt)
            return table().get(id)
        })
        if (definition.check && row.state === 'waiting') await checkOne(row, definition)
        return id
    }

    async function checkOne(row, definition) {
        const reserved = await serial(async () => {
            const current = table().get(row.id)
            if (current?.state !== 'waiting' || checking.has(row.id) || kinds.get(row.kind) !== definition) return false
            await put({ ...current, pollAt: now() + definition.pollSec * 1000 })
            checking.add(row.id)
            return true
        })
        if (!reserved) return
        try {
            const result = await producerCall(definition, 'check', row.ref)
            if (result !== null && result !== undefined && kinds.get(row.kind) === definition) {
                if (definition.refIsUnique) await ended(row.kind, row.ref, result)
                else await serial(async () => {
                    // 可复用条件的检查只结束本次登记，不能把检查期间的新登记也算成已满足。
                    const current = table().get(row.id)
                    if (current?.state === 'waiting') await finish(current, result)
                })
            }
        } catch (error) {
            if (!stopped && error?.code !== 'WAIT_CHECK_TIMEOUT') report('core/wait-check-failed', { text: `检查等待 ${row.id} 失败（${describeError(error)}）`, data: { waitId: row.id, kind: row.kind } })
        } finally { checking.delete(row.id); schedule() }
    }

    function ended(kind, ref, result) {
        return serial(async () => {
            const definition = kinds.get(kind)
            if (!definition) throw new Error(`结束等待需要先声明种类 ${kind}`)
            const parsed = resultSchema.parse(result), key = endingKey(kind, ref)
            if (!definition.refIsUnique) throw new Error(`可复用条件 ${kind} 由每次登记的 check 结束，不接受跨登记 ended`)
            // 一件活一条结束记录，先写它，再逐条更新登记；重复结束不覆盖首次结局。
            let ending = domain.table('endings').get(key)
            if (!ending) {
                ending = { kind, ref, result: parsed, endedAt: now() }
                await domain.table('endings').put(key, ending)
            }
            const failure = await eachPending(rows().filter(row => row.kind === kind && row.ref === ref && row.state === 'waiting'),
                '补齐结局', row => finish(row, ending.result, 'ended', ending.endedAt))
            // 显式生产方调用仍收到失败，但其它登记已独立推进；完整结局始终留作重试事实。
            if (failure) throw failure
        })
    }

    function listFor(caller, filter) {
        const owner = ownerOf(caller)
        return rows().filter(row => (owner.kind === 'hub' || sameOwner(row.owner, owner)) && filter(row)).map(row => structuredClone(row))
    }

    const list = caller => listFor(caller, () => true)
    /** 还在等待，或结局已出但有待投递；身份范围与 list 相同。 */
    const unsettled = caller => listFor(caller, row => row.state === 'waiting' || pending(row))

    function cancel(waitId, caller) {
        return serial(async () => {
            const owner = ownerOf(caller), row = table().get(waitId)
            if (!row || !sameOwner(row.owner, owner)) throw new Error('只能撤销自己的等待登记')
            if (row.batch) throw new Error('结果已经交投递，不能撤销')
            if (row.deliveredAt !== null || row.state === 'canceled') return false
            await put({ ...row, state: 'canceled', result: { status: 'canceled', text: '登记者撤销了等待', silent: true }, endedAt: now(), deliveredAt: null })
            notify()
            return true
        })
    }

    function view(row) {
        const chars = Array.from(row.result.notice === undefined ? row.result.text : `${row.result.notice}\n\n${row.result.text}`)
        const text = chars.length > 20000 ? `${chars.slice(0, 20000).join('')}\n（截了，共 ${chars.length} 字；取全文：${row.fullText}）` : chars.join('')
        return { id: row.id, kind: row.kind, ref: row.ref, note: row.note, state: row.state,
            status: row.result.status, text, usage: row.result.usage,
            elapsedMs: Math.max(0, row.endedAt - row.registeredAt), fullText: row.fullText }
    }
    function inbox(owner) {
        return rows().filter(row => sameOwner(row.owner, owner) && pending(row)).sort((a, b) => a.endedAt - b.endedAt).map(view)
    }

    async function next(caller, { timeoutMs = 50000 } = {}) {
        const owner = ownerOf(caller)
        if (owner.kind !== 'external') throw new Error('next 只给外部调用方')
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError('timeoutMs 要是非负数')
        // 不等写队列：生产方 check/validate 卡住时，next 仍须在 50 秒内返回。
        if (stopped) return []
        const ready = inbox(owner)
        if (ready.length || timeoutMs === 0) return ready
        return new Promise(resolve => {
            let waitTimer
            const finish = result => { listeners.delete(wake); if (waitTimer !== undefined) timers.clear(waitTimer); resolve(result) }
            const wake = () => { const found = inbox(owner); if (found.length || stopped) finish(found) }
            listeners.add(wake)
            waitTimer = timers.set(() => finish(inbox(owner)), Math.min(50000, timeoutMs))
            // 先订阅再复查，关闭登记结束与挂起之间的窗口。
            wake()
        })
    }

    function ack(ids, caller) {
        return serial(async () => {
            const owner = ownerOf(caller)
            if (owner.kind !== 'external') throw new Error('ack 只给外部调用方')
            if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new TypeError('ack 要收一组登记编号 ids')
            const selected = [...new Set(ids)].map(id => table().get(id))
            if (selected.some(row => !row || !sameOwner(row.owner, owner))) throw new Error('只能确认自己的等待登记')
            if (selected.some(row => row.state === 'canceled')) throw new Error('等待已撤销，不能确认交出')
            if (selected.some(row => !terminal(row))) throw new Error('等待还没结束，不能确认')
            for (const row of selected) if (row.deliveredAt === null) await put({ ...row, state: row.state === 'ended' ? 'delivered' : row.state, deliveredAt: now() })
            return ids
        })
    }

    function body(group) {
        return group.map(row => {
            const value = view(row)
            return `【等待结束】${value.id} · ${value.kind} · ${value.note || value.ref}\n结局：${value.status}；用时 ${Math.round(value.elapsedMs / 1000)} 秒\n${value.text}`
        }).join('\n\n')
    }
    async function deliverBatch(batch) {
        const group = batch.ids.map(id => table().get(id)).filter(Boolean)
        if (group.every(row => row.deliveredAt !== null)) return
        // 转中枢只要有一条已落盘，就以新目标为准，不能被残留的旧批次带回原会话。
        const fallback = group.find(row => row.batch?.fallback)?.batch
        if (!batch.fallback && fallback) return deliverBatch(fallback)
        // 批次先存后交。崩在批次逐条落盘中间，重启按批次里的完整编号补齐。
        for (const row of group) if (row.deliveredAt === null && (!row.batch || row.batch.key !== batch.key)) {
            await put({ ...row, batch, state: batch.fallback ? 'undeliverable' : row.state })
        }
        const active = group.filter(row => row.deliveredAt === null)
        if (!active.length || Math.max(...active.map(row => row.retryAt)) > now()) return
        for (const row of active) await put({ ...table().get(row.id), attempts: row.attempts + 1, retryAt: now() + RETRY_MS })
        let answer
        try {
            answer = await deliver(batch.to, { key: batch.key, text: batch.text, source: { kind: WAIT_SOURCE }, speaker: { kind: 'program', plugin: 'mind-framework-core' } })
        } catch (error) { answer = { status: 'unknown', reason: describeError(error) } }
        if (answer?.status === 'unavailable' && !batch.fallback) {
            const fallback = { ...batch, key: `${batch.key}-undeliverable-${batch.ids[0]}`, to: 'hub', fallback: true,
                text: `交不到原登记者 ${ownerText(active[0].owner)}：${answer.reason ?? '会话不可用'}\n${batch.text}` }
            for (const row of active) await put({ ...table().get(row.id), state: 'undeliverable', batch: fallback, retryAt: now(), unknowns: 0 })
            return deliverBatch(fallback)
        }
        const ok = ['delivered', 'duplicate', 'held'].includes(answer?.status)
        for (const old of active) {
            const row = table().get(old.id)
            const unknowns = ok ? 0 : row.unknowns + 1
            const done = ok || unknowns >= 3
            await put({ ...row, unknowns, deliveredAt: done ? now() : null,
                state: done && row.state === 'ended' ? 'delivered' : row.state })
            if (!ok && done) report('core/wait-delivery-unknown', { text: `等待 ${row.id} 连续 3 次投递结果不明，已标交出，请核查（${answer?.reason ?? answer?.status}）`, data: { waitId: row.id, owner: row.owner } })
        }
    }

    async function scan() {
        await recoverEndings()
        await eachPending(rows().filter(row => row.state === 'waiting'), '缺声明恢复', async row => {
            const definition = kinds.get(row.kind)
            if (!definition && now() - bootAt >= MISSING_MS) await finish(row, { status: 'abandoned', text: `等不下去了：${row.describe}（${row.kind}）没开` }, 'abandoned')
        })
        await eachPending(rows().filter(row => row.owner.kind === 'external' && pending(row) && row.staleReportedAt === null
            && row.staleRetryAt <= now() && now() - row.endedAt >= STALE_MS), '外部未取告警', async row => {
            // 原登记继续留在收件箱；告警也用持久键和 5 分钟重试间隔。
            const updated = { ...row, staleRetryAt: now() + RETRY_MS, staleAttempts: row.staleAttempts + 1 }
            await put(updated)
            let answer
            try {
                answer = await deliver('hub', { key: `wait-${row.id}-stale`, text: `外部调用方 ${row.owner.id} 的等待 ${row.id} 已结束 7 天没来取，登记仍保留。\n${body([row])}`, source: { kind: WAIT_SOURCE }, speaker: { kind: 'program', plugin: 'mind-framework-core' } })
            } catch (error) { answer = { status: 'unknown', reason: describeError(error) } }
            const ok = ['delivered', 'duplicate', 'held'].includes(answer?.status)
            if (ok || updated.staleAttempts >= 3) await put({ ...updated, staleReportedAt: now() })
            if (!ok && updated.staleAttempts >= 3) report('core/wait-stale-report-failed', { text: `外部等待 ${row.id} 的 7 天未取告警连续 3 次交不到中枢`, data: { waitId: row.id, owner: row.owner } })
        })
        const candidates = rows().filter(row => row.owner.kind !== 'external' && pending(row))
        const batches = new Map(candidates.filter(row => row.batch).map(row => [row.batch.ids[0], row.batch]))
        await eachPending(batches.values(), '持久批次投递', deliverBatch)
        const unbatched = rows().filter(row => row.owner.kind !== 'external' && pending(row) && !row.batch).sort((a, b) => a.endedAt - b.endedAt)
        const picked = new Set()
        await eachPending(unbatched, '合批投递', async first => {
            if (picked.has(first.id) || first.retryAt > now()) return
            // 旧机制的键逐条保留：多个独立旧键无法用一个 deliver 键表示，不能合并而破坏迁移去重。
            const group = unbatched.filter(row => !picked.has(row.id) && sameOwner(row.owner, first.owner)
                && row.endedAt <= first.endedAt + BATCH_MS && (first.customKey ? row.id === first.id : !row.customKey))
            for (const row of group) picked.add(row.id)
            const batch = { ids: group.map(row => row.id), key: first.deliveryKey, text: body(group),
                to: first.owner.kind === 'hub' ? 'hub' : first.owner.id, fallback: false }
            // 同批较晚结束的等待不用再多等 10 秒。
            for (const row of group) await put({ ...row, batch, retryAt: now() })
            await deliverBatch(batch)
        })
    }
    async function sweep() {
        // 每个检查独立推进；慢检查既不挡其他检查，也不挡已结束的投递。
        const checks = rows().filter(row => row.state === 'waiting' && !checking.has(row.id) && now() >= row.pollAt)
            .map(row => [row, kinds.get(row.kind)]).filter(([, definition]) => definition?.check)
        await Promise.all([serial(scan), ...checks.map(async ([row, definition]) => {
            await checkOne(row, definition)
            if (!stopped) await serial(scan)
        })])
    }
    function schedule() {
        if (stopped || !started) return
        // 只为实际待办排下一次扫描：轮询、缺声明宽限、投递或外部未取告警。
        let due = Infinity
        for (const row of rows()) {
            if (row.state === 'waiting') {
                if (row.pendingError) due = Math.min(due, row.pendingError.retryAt)
                if (recoveryRetries.has(row.id)) due = Math.min(due, recoveryRetries.get(row.id))
                const definition = kinds.get(row.kind)
                if (!definition) due = Math.min(due, bootAt + MISSING_MS)
                else if (definition.check && !checking.has(row.id)) due = Math.min(due, row.pollAt)
            }
            if (!pending(row)) continue
            if (row.owner.kind !== 'external') due = Math.min(due, row.retryAt)
            else if (row.staleReportedAt === null) due = Math.min(due, Math.max(row.endedAt + STALE_MS, row.staleRetryAt))
        }
        const at = Number.isFinite(due) ? Math.max(now() + 1000, due) : undefined
        if (timer !== undefined && timerAt === at) return
        if (timer !== undefined) timers.clear(timer)
        timer = undefined; timerAt = at
        if (at === undefined) return
        timer = timers.set(() => {
            timer = undefined; timerAt = undefined
            return sweep().catch(error => { if (!stopped) report('core/wait-sweep-failed', { text: `等待服务扫描失败（${describeError(error)}）` }) })
                .finally(schedule)
        }, at - now())
        timer?.unref?.()
    }
    async function start() {
        if (started) return
        started = true
        await serial(async () => {
            await recoverEndings()
            await eachPending(rows().filter(row => pending(row) && row.batch && row.unknowns === 0), '恢复投递批次', row => put({ ...row, retryAt: now() }))
        })
        schedule()
    }
    async function dispose() {
        stopped = true
        if (timer !== undefined) timers.clear(timer)
        for (const cancel of calls) cancel()
        notify()
        await chain
        kinds.clear()
    }
    // 生产模块读取自己提交的唯一任务结局；对外权限仍由模块的正式工具检查。
    const resultOf = (kind, ref) => structuredClone(domain.table('endings').get(endingKey(kind, ref))?.result ?? null)
    return Object.freeze({ declareKind, register, ended, resultOf, cancel, list, unsettled, next, ack, start, sweep, dispose })
}

function clipChars(str, max) {
    const chars = Array.from(str)
    return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : str
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8')

function listPage(active) {
    const page = { waits: [], pendingCount: active.length, truncated: active.length > 0 }
    for (const { id, kind, ref, state, owner, note, registeredAt, endedAt, result } of active) {
        page.waits.push({ id, kind, ref: clipChars(ref, 200), state, owner, note: clipChars(note, 200), registeredAt, endedAt, status: result?.status ?? null })
        page.truncated = page.waits.length < active.length
        if (jsonBytes(page) <= WAIT_PAGE_BYTES) continue
        page.waits.pop()
        page.truncated = true
        break
    }
    return page
}

function fitFirstWait(page, chars, hint) {
    const [item] = page.waits
    const preview = item.text
    item.text = hint
    if (jsonBytes(page) > WAIT_PAGE_BYTES) {
        delete item.usage
        item.text = preview
        if (jsonBytes(page) <= WAIT_PAGE_BYTES) return
        item.text = hint
    }
    let available = WAIT_PAGE_BYTES - jsonBytes(page)
    let prefix = ''
    for (const char of chars) {
        available -= jsonBytes(char) - 2 // 去掉 JSON 字符串两侧的引号，只计转义后的字符。
        if (available < 0) break
        prefix += char
    }
    item.text = prefix + hint
}

function nextPage(all) {
    const page = { waits: [], remaining: all.length }
    for (const item of all) {
        const fullText = clipChars(item.fullText, 1000)
        const chars = Array.from(item.text).slice(0, 8000)
        const prefix = chars.join('')
        const hint = `\n（截了；取全文：${fullText}）`
        page.waits.push({ ...item, note: clipChars(item.note, 200), ref: clipChars(item.ref, 200), fullText,
            text: prefix.length < item.text.length ? prefix + hint : prefix })
        page.remaining--
        if (jsonBytes(page) <= WAIT_PAGE_BYTES) continue
        if (page.waits.length === 1) {
            fitFirstWait(page, chars, hint)
            continue
        }
        page.waits.pop()
        page.remaining++
        break
    }
    return page
}

/** 接线留在此处，核心 index 只建服务、登记工具。 */
export function registerWaitTool(core) {
    const allow = who => (who?.kind === 'session' || (who?.kind === 'external' && !who.readOnly
        && (core.external.list().find(item => item.name === who.name)?.tools ?? []).includes(WAIT_TOOL)))
    return core.tool(defineTool({
        name: WAIT_TOOL,
        description: '登记一件活结束后交回一次；查看或撤销自己的等待。外部调用方用 next 等结果、ack 确认（没确认会重取）。子代理不能调用。',
        parameters: {
            action: { type: 'string', required: true, enum: ['register', 'list', 'cancel', 'next', 'ack'] },
            kind: { type: 'string', description: '生产模块声明的活的种类。' },
            ref: { type: 'string', description: '活的编号。' }, note: { type: 'string', description: '一句说明。' },
            waitId: { type: 'string', description: '要撤销的登记编号。' },
            ids: { type: 'array', items: { type: 'string' }, description: '已取完、要确认的一组登记编号。' },
            timeoutMs: { type: 'number', description: 'next 最多等待的毫秒数，上限 50000。' },
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async (args, exec) => {
            const who = core.caller(exec)
            if (!allow(who)) throw new Error('此调用方没有 assistant_wait 权限')
            let result
            switch (args.action) {
                case 'register': result = { id: await core.waits.register(args, who) }; break
                case 'list': result = listPage(core.waits.unsettled(who)); break
                case 'cancel': result = { cancelled: await core.waits.cancel(args.waitId, who) }; break
                case 'next': result = nextPage(await core.waits.next(who, { timeoutMs: args.timeoutMs })); break
                case 'ack': result = { ids: await core.waits.ack(args.ids, who) }; break
                default: throw new Error('未知等待动作')
            }
            return JSON.stringify(result)
        },
    }), { effect: 'write', team: true, allow })
}
