/**
 * 执行方共用的部分（`@loveandbeepbrother/dsh-galatea/executor`）：Claude Code 执行方和 CLI 执行方都用的那几样，只有一份。
 *
 * - `stream`：一轮写下的文字按段交给 DSH、同一会话的轮次串行；
 * - `plan`：把一次模型请求的消息历史拆成这一轮要交给执行方的内容；
 * - `quota`：额度闸门（认报错、查恢复由执行方给）；
 * - `jobs`：Windows 作业对象，给执行方起的进程树设内存上限；
 * - `ledger`：轮账本，同一条用户消息只交给模型一次（重放、补问、没开起来的从头交接）；CLI 执行方在用，Claude Code 执行方以后改过来；
 *
 * 和某个执行方绑在一起的（认 Claude Code 的报错、读 CLI 的事件流）不放这里。
 *
 * @module @loveandbeepbrother/dsh-galatea/executor
 */

export * from './errors.js'
export * from './stream.js'
export * from './guidance.js'
export * from './plan.js'
export * from './quota.js'
export * from './jobs.js'
export * from './heavy-work.js'
export * from './ledger.js'
export * from './search-target.js'
export * from './worktree-acl.js'
export * from './worktree-writers.js'
