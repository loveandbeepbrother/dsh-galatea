/**
 * DSH 原生工具调用翻成执行方无关的 `tool` 和 `result`。上游 `tools/pre-execute` 交来的 `exec`
 * （`{ name, arguments, callId }`）经 `toolOf` 变成 `{ id, name, kind, input, target?, command?, mcp? }`；
 * `tools/post-execute` 另交来的 `result` 经 `resultOf` 取出文字、错误标记和“活只是交出去了、还没做完”。
 * `cwdOf` 算这次调用实际在哪个目录跑：pwsh、bash 的 `workdir` 按会话工作目录解开。
 *
 * 三个都是纯函数：不改原输入，算不出的字段就不写。工具的类别和字段是框架核心 `core.hooks` 的约定，
 * 和 `agent-sdk/tools.js` 同一份。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/native-tools
 */

import { describeError } from '../executor/errors.js'
import { isAbsolute, resolve } from 'node:path'
import { searchTarget } from '../executor/search-target.js'

/** 工具的类别。 */
export const TOOL_KINDS = Object.freeze(['shell', 'read', 'write', 'edit', 'search', 'web', 'agent', 'mcp', 'other'])

/** 原生工具名 → 类别；表里没有的按 `other`，`mcp__` 开头的另外切。 */
const KIND_OF_TOOL = new Map([
    ['pwsh', 'shell'],
    ['bash', 'shell'],
    ['read', 'read'],
    ['read_image', 'read'],
    ['write', 'write'],
    ['edit', 'edit'],
    ['apply_patch', 'edit'],
    ['grep', 'search'],
    ['glob', 'search'],
    ['web_search', 'web'],
    ['web_fetch', 'web'],
    ['subagent', 'agent'],
    ['subagent_fork', 'agent'],
    ['subagent_codex', 'agent'],
    ['workflow', 'agent'],
])
// send_message、interrupt_agent、list_agents 是管已经派出去的子代理的，不是派活，归 `other`：
// 复核提示按“派出去的活交回来了”附，这几个调完不该附。

/**
 * 文件类工具的路径参数。`apply_patch` 不在里面：路径写在补丁正文里，不取（按路径的规矩管不到它）。
 */
const TARGET_FIELD_OF_TOOL = new Map([
    ['read', 'file_path'],
    ['read_image', 'file_path'],
    ['write', 'file_path'],
    ['edit', 'file_path'],
])

/** 在后台跑、结果另作一条输入交回的子代理工具。 */
const PENDING_TOOLS = new Set(['subagent', 'subagent_fork', 'subagent_codex'])

function isObject(value) {
    return value !== null && typeof value === 'object'
}

/** 工具参数：不是对象时按空对象处理。 */
function toolArgsOf(exec) {
    const args = exec.arguments
    return isObject(args) ? args : {}
}

/**
 * `tools/pre-execute` 的 `exec` 换成统一的工具。
 * @param exec - 上游交来的 `{ name, arguments, callId }`。
 * @param options.cwd - 会话的工作目录（字符串或 `null`），搜索类没给 `path` 时用它。
 * @param options.mcpIdentityOf - 上游 MCP 工具名 → `{ server, tool }`（核心按声明认），认不出时带 `unresolved` 原因。
 * @returns `{ id, name, kind, input, target?, command?, mcp? }`；`exec` 不是对象、或 `name` 不是非空字符串时交回 `null`。
 */
export function toolOf(exec, { cwd = null, mcpIdentityOf = () => null } = {}) {
    if (!isObject(exec)) return null
    const name = exec.name
    if (typeof name !== 'string' || name === '') return null
    const args = toolArgsOf(exec)
    const kind = KIND_OF_TOOL.get(name) ?? 'other'
    const tool = { id: typeof exec.callId === 'string' ? exec.callId : null, name, kind, input: args }
    if (kind === 'shell') {
        if (typeof args.command === 'string') tool.command = args.command
    } else if (kind === 'search') {
        const target = searchTarget({ path: args.path, pattern: args.pattern, cwd, joinsPattern: name === 'glob' })
        if (typeof target === 'string') tool.target = target
    } else if (TARGET_FIELD_OF_TOOL.has(name)) {
        const target = args[TARGET_FIELD_OF_TOOL.get(name)]
        if (typeof target === 'string') tool.target = target
    } else if (kind === 'other' && name.startsWith('mcp__')) {
        tool.kind = 'mcp'
        tool.mcp = mcpIdentityOf(name)
    }
    return tool
}

/**
 * 这次调用实际在哪个目录跑，就是 `toolBefore`、`toolAfter` 输入里的 `cwd`。
 * pwsh、bash 带了字符串 `workdir` 时：绝对路径原样用；相对路径按会话的工作目录用 `path.resolve` 解开；
 * 会话工作目录不是字符串时 `workdir` 原样。其余工具交回会话的工作目录。
 * @param exec - 同 `toolOf`。
 * @param options.cwd - 会话的工作目录（字符串或 `null`）。
 * @returns 工作目录的路径；会话工作目录不是字符串时交回 `null`。
 */
export function cwdOf(exec, { cwd = null } = {}) {
    if (isObject(exec) && (exec.name === 'pwsh' || exec.name === 'bash')) {
        const workdir = toolArgsOf(exec).workdir
        if (typeof workdir === 'string') {
            if (isAbsolute(workdir)) return workdir
            return typeof cwd === 'string' ? resolve(cwd, workdir) : workdir
        }
    }
    return typeof cwd === 'string' ? cwd : null
}

/** 工具结果里的文字：`content` 里的文字块按 `\n` 连；没有文字块时，出错的结果用 `error.message`。 */
function resultTextOf(result, isError) {
    const blocks = Array.isArray(result.content) ? result.content.filter(block => block?.type === 'text' && typeof block.text === 'string') : []
    if (blocks.length > 0) return blocks.map(block => block.text).join('\n')
    return isError && typeof result.error?.message === 'string' ? describeError(result.error) : ''
}

/**
 * `tools/post-execute` 的结果换成统一的结果。
 * @param exec - 同 `toolOf`（用它的工具名判断子代理）。
 * @param result - 上游交来的 `{ isError, value, error?, content }`。
 * @returns `{ text, isError, pending }`：`pending` 为真表示子代理还在后台跑，活还没做完。
 */
export function resultOf(exec, result) {
    if (!isObject(result)) return { text: '', isError: false, pending: false }
    const isError = result.isError === true
    return {
        text: resultTextOf(result, isError),
        isError,
        pending: !isError && PENDING_TOOLS.has(exec?.name),
    }
}
