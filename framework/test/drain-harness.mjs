/**
 * 部署前排空 `core.drain` 的守门测试：用内存假表、假定时器和可控投递，覆盖打标记/重复标记、去重存投递、
 * 按序补交、失败退避重试与放弃、unknown 与删记录失败、补交期间 active、补交中再排空、并发 end 排队、
 * 启动停滞兜底、回调注销与出错隔离、dispose、参数校验。
 */
import { createDrain } from '../core/drain.js'
import { createClassifier } from '../core/classify.js'

const { declarationOf } = createClassifier({ report() {} })

/** 内存假表：键不满足 /^[A-Za-z0-9_-]+$/ 就抛错；put/delete 先等一个微任务再改 Map，写完才看得到；值先 JSON 往返再存。 */
function makeTableOf() {
    const tables = new Map()
    return (name) => {
        if (!tables.has(name)) {
            const stored = new Map()
            const check = (key) => {
                if (!/^[A-Za-z0-9_-]+$/.test(String(key))) throw new Error(`存储域键不合法：${key}`)
            }
            tables.set(name, {
                get: (key) => { check(key); return stored.get(key) },
                put: async (key, value) => { check(key); await Promise.resolve(); stored.set(key, JSON.parse(JSON.stringify(value))) },
                delete: async (key) => { check(key); await Promise.resolve(); stored.delete(key) },
                entries: () => stored.entries(),
            })
        }
        return tables.get(name)
    }
}

/** 搭一套 drain：可控 now、deliver、假定时器（只记下回调，不真等）和异常收集。 */
function makeDrain({ deliver, now, retryStash, resolveTarget, table: sharedTable, startupStatus, dependenciesOf, reportStartupStall } = {}) {
    const reports = []
    const timers = []
    const table = sharedTable ?? makeTableOf()
    const drain = createDrain({
        table,
        declarationOf,
        deliver: deliver ?? (async () => ({ status: 'delivered' })),
        report: (kind, detail) => reports.push({ kind, ...detail }),
        now: now ?? (() => 0),
        retryStash,
        resolveTarget,
        startupStatus,
        dependenciesOf,
        reportStartupStall,
        timers: {
            set: (fn, ms) => {
                const timer = { fn, ms, unref() { this.unrefed = true } }
                timers.push(timer)
                return timer
            },
            clear: (timer) => { if (timer !== null && timer !== undefined) timer.cleared = true },
        },
    })
    return { drain, reports, timers, table }
}

function startupClock(at = 0) {
    const pending = new Set()
    return {
        now: () => at,
        timers: {
            set(fn, delay) {
                const timer = { fn, at: at + delay }
                pending.add(timer)
                return timer
            },
            clear: timer => pending.delete(timer),
        },
        async advance(duration) {
            at += duration
            for (const timer of [...pending].sort((a, b) => a.at - b.at)) {
                if (timer.at <= at && pending.delete(timer)) timer.fn()
            }
            await settle()
        },
    }
}

/** 让到点自动解除触发的那次补交跑完（全程是微任务，setImmediate 前会先清空微任务队列）。 */
const settle = () => new Promise(resolve => setImmediate(resolve))

let seededRow = 0
async function seedHeld(table, to, message, { nextAt = 0, attempts = 0 } = {}) {
    const id = `seed-${++seededRow}`
    await table('held').put(id, { to, key: message.key, message, at: seededRow, order: seededRow, attempts, nextAt })
    return id
}

export { makeTableOf, makeDrain, settle, seedHeld, startupClock }
