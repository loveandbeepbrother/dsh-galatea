/**
 * CLI 执行方的存储域 `galatea_cli`。
 *
 * - `bindings`：DSH 会话 → 执行绑定（规格第 4 节）。第一次请求时建；发送前记下消息编号；读到 agy 的 `init` 时记下 CLI 的
 *   对话编号、打上“在跑”；这一轮结束后记下用量、清掉标记。换驱动时对话编号作废。字段只增不删。
 * - `gates`：每个驱动一条额度闸门记录（`agy` 一条，以后 `codex` 一条），结构是框架闸门的 `gateRecordSchema`。
 * - `watches`：每个驱动一条，记上次看用户自己那份程序时的大小、修改时间、哈希和版本（规格第 9 节“发现新版本”）。
 *   存下来是为了 Host 重启以后还能比出“变了”，不会把重启期间的更新当成第一次看到。
 * - `waiters`：已持久化回箱、等待轮前容量的会话。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/store
 */

import { gateRecordSchema } from '@loveandbeepbrother/dsh-galatea/executor'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

/** 最近一轮的用量：当前上下文的 token 数、窗口大小，`epoch` 换新对话一次就变一次。 */
const usageSchema = z.object({
    tokens: z.number().int().nonnegative().nullable(),
    window: z.number().int().positive(),
    epoch: z.number().int().nonnegative(),
}).strict()

/** 上次看用户那份程序的结果。 */
export const watchSchema = z.object({
    size: z.number().int().nonnegative(),
    mtimeMs: z.number(),
    sha256: z.string(),
    version: z.string().nullable(),
    checkedAt: z.number(),
}).strict()

/** 一个会话的执行绑定。 */
export const bindingSchema = z.object({
    /** 驱动：`agy`（以后 `codex`）。 */
    driver: z.string(),
    /** 鉴权方式（可选，缺省按旧数据 `api-key` 算）：切换鉴权方式时从头交接开新对话。 */
    auth: z.enum(['api-key', 'account']).optional(),
    /** CLI 自己的对话编号（agy 的 `conversation_id`）；新对话、换驱动、交接后为 null。 */
    conversationId: z.string().nullable(),
    /** 开头上下文的对话键（核心 `segments` 按它记这段对话看到的版本），由执行方生成，新对话一个。 */
    conversationKey: z.string(),
    /** 已经交给 CLI 的最后一条消息编号。 */
    lastMessageId: z.string().nullable(),
    /** 待交出的交接文档的路径；交出后清掉。 */
    handoff: z.string().nullable(),
    /** 这段对话已经知道的 DSH 边界（压缩检查点的 compactionId）。 */
    knownBoundary: z.string().nullable(),
    usage: usageSchema.nullable(),
    /** 这一轮在跑（读到 `init` 时打上，正常结束时清掉）：Host 重启后据此补报被打断的一轮。值是开始的时间。 */
    runningSince: z.number().nullable(),
    consecutiveTimeouts: z.number().int().nonnegative().optional(),
    updatedAt: z.number(),
}).strict()

const waiterSchema = z.object({
    sessionId: z.string().min(1),
    since: z.number().nonnegative(),
    reason: z.enum(['slot', 'memory']),
}).strict()

export const cliDomainSpec = defineDomain({
    name: 'galatea_cli',
    version: 1,
    layout: 'per-record',
    tables: {
        bindings: { valueSchema: bindingSchema },
        gates: { valueSchema: gateRecordSchema },
        watches: { valueSchema: watchSchema },
        waiters: { valueSchema: waiterSchema },
    },
})

/**
 * 读写执行绑定和闸门记录的小封装。
 * @param domain - 已打开的 `cliDomainSpec` 存储域。
 * @param deps.now - 取当前时间（测试用）。
 */
export function createStore(domain, { now = Date.now } = {}) {
    const bindings = () => domain.table('bindings')
    const gates = () => domain.table('gates')
    const waiters = () => domain.table('waiters')
    return Object.freeze({
        /** 这个会话的执行绑定；没有时为 `undefined`。 */
        binding: sessionId => bindings().get(String(sessionId)),
        /** 改执行绑定的几项（没有绑定时要给全 `driver`、`conversationKey`），记下更新时间；交回新的绑定。 */
        async patch(sessionId, change) {
            const id = String(sessionId)
            const base = bindings().get(id) ?? { conversationId: null, lastMessageId: null, handoff: null, knownBoundary: null, usage: null, runningSince: null }
            const next = bindingSchema.parse({ ...base, ...change, updatedAt: now() })
            await bindings().put(id, next)
            return next
        },
        /** 还带着“在跑”标记的绑定：`[[会话, 绑定], …]`。 */
        running: () => [...bindings().entries()].filter(([, value]) => value.runningSince !== null).map(([id, value]) => [String(id), value]),
        waiters: () => [...waiters().entries()].map(([, value]) => value),
        async putWaiter(sessionId, record) {
            const id = String(sessionId)
            await waiters().put(id, waiterSchema.parse({ ...record, sessionId: id }))
        },
        deleteWaiter: sessionId => waiters().delete(String(sessionId)),
        /** 某个驱动的闸门记录读写（交给 `QuotaGate` 的 `load`、`save`）。 */
        gate: driver => ({
            load: () => gates().get(driver),
            save: record => gates().put(driver, record),
        }),
        /** 某个驱动上次看用户那份程序的结果读写。 */
        watch: driver => ({
            load: () => domain.table('watches').get(driver),
            save: async record => domain.table('watches').put(driver, watchSchema.parse(record)),
        }),
    })
}
