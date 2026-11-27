/**
 * Claude Code 的钩子输入翻成执行方无关的 `tool` 和 `result`。`toolOf` 收 PreToolUse 交来的 `tool_name`、
 * `tool_input`，交回 `{ id, name, kind, input, target?, command?, mcp? }`；`resultOf` 从 PostToolUse 的
 * `tool_response` 取出文字、错误标记和“活只是交出去了、还没做完”（子代理在后台跑）。
 *
 * 两个都是纯函数：不改原输入，算不出的字段就不写。工具的类别和字段是框架核心 `core.hooks` 的约定，各执行方一样。
 *
 * @module @loveandbeepbrother/dsh-galatea-agent-sdk/tools
 */

import { searchTarget } from '@loveandbeepbrother/dsh-galatea/executor'

/** 工具的类别。 */
export const TOOL_KINDS = Object.freeze(['shell', 'read', 'write', 'edit', 'search', 'web', 'agent', 'mcp', 'other'])

/** Claude Code 的工具名 → 类别；表里没有的按 `other`，`mcp__` 开头的另外切。 */
const KIND_OF_TOOL = new Map([
    ['Bash', 'shell'],
    ['PowerShell', 'shell'],
    ['Read', 'read'],
    ['Write', 'write'],
    ['Edit', 'edit'],
    ['MultiEdit', 'edit'],
    ['NotebookEdit', 'edit'],
    ['Grep', 'search'],
    ['Glob', 'search'],
    ['WebFetch', 'web'],
    ['WebSearch', 'web'],
    ['Agent', 'agent'],
    ['Task', 'agent'],
])

/** 文件类工具的路径参数。 */
const TARGET_FIELD_OF_TOOL = new Map([
    ['Read', 'file_path'],
    ['Write', 'file_path'],
    ['Edit', 'file_path'],
    ['MultiEdit', 'file_path'],
    ['NotebookEdit', 'notebook_path'],
])

/** 工具参数：不是对象时按空对象处理。 */
function toolArgsOf(input) {
    const args = input?.tool_input
    return args !== null && typeof args === 'object' ? args : {}
}

/**
 * Claude Code 公开工具名里的服务器段：不是字母、数字、`_`、`-` 的字符换成 `_`；claude.ai 连接器
 * （名字以 `claude.ai ` 开头）再把连续的 `_` 并成一个、去掉首尾的 `_`。照随包 Claude Code 的规则写。
 */
export function serverSegmentOf(server) {
    const segment = server.replace(/[^A-Za-z0-9_-]/g, '_')
    return server.startsWith('claude.ai ') ? segment.replace(/_+/g, '_').replace(/^_|_$/g, '') : segment
}

/**
 * MCP 工具的服务器身份只认 Claude Code 每次调用交来的 `mcp_server`（配置里的原名和定义来源），不按工具名猜：
 * 名字会被规范化、会撞前缀，SDK 的说明也要求信来源、不信名字。只有名为 `dsh`、来源 `dynamic`（DSH 经 SDK 选项交给进程的）
 * 才是产品端点。没带 `mcp_server`、形状不对、工具名和它对不上的，一律当成认不出（守卫按认不出拦）。
 */
function mcpOf(input, { mcpIdentityOf = () => null } = {}) {
    const name = input.tool_name
    if (!name.startsWith('mcp__')) return null
    const provenance = input.mcp_server
    if (provenance === null || typeof provenance !== 'object'
        || typeof provenance.name !== 'string' || provenance.name === ''
        || typeof provenance.source !== 'string' || provenance.source === '') {
        return { server: null, tool: null, unresolved: 'undeclared' }
    }
    const server = provenance.name
    const prefix = `mcp__${serverSegmentOf(server)}__`
    if (!name.startsWith(prefix) || name.slice(prefix.length) === '') {
        return { server: null, tool: null, unresolved: 'ambiguous', candidates: [server] }
    }
    const tool = name.slice(prefix.length)
    if (server === 'dsh' && provenance.source === 'dynamic') {
        if (tool.startsWith('mcp__')) {
            const identity = mcpIdentityOf(tool)
            return identity === null
                ? { server: null, tool: null, unresolved: 'undeclared' }
                : { ...identity, endpoint: 'dsh' }
        }
        return { server, tool, endpoint: 'dsh' }
    }
    return { server, tool }
}

/**
 * PreToolUse 的输入换成统一的工具。
 * @param input - Claude Code 交来的钩子输入（`tool_name`、`tool_input`、`tool_use_id`、`cwd`）。
 * @returns `{ id, name, kind, input, target?, command?, mcp? }`；`tool_name` 不是非空字符串时交回 null。
 */
export function toolOf(input, options = {}) {
    const name = input?.tool_name
    if (typeof name !== 'string' || name === '') return null
    const args = toolArgsOf(input)
    const kind = KIND_OF_TOOL.get(name) ?? 'other'
    const tool = { id: typeof input?.tool_use_id === 'string' ? input.tool_use_id : null, name, kind, input: args }
    if (kind === 'shell') {
        tool.command = typeof args.command === 'string' ? args.command : ''
    } else if (kind === 'search') {
        const target = searchTarget({ path: args.path, pattern: args.pattern, cwd: input?.cwd, joinsPattern: name === 'Glob' })
        if (typeof target === 'string') tool.target = target
    } else if (TARGET_FIELD_OF_TOOL.has(name)) {
        const target = args[TARGET_FIELD_OF_TOOL.get(name)]
        if (typeof target === 'string') tool.target = target
    } else if (kind === 'other' && name.startsWith('mcp__')) {
        tool.kind = 'mcp'
        tool.mcp = mcpOf(input, options)
    }
    return tool
}

/** 工具结果里的文字：字符串原样；文字块用 `\n` 连；Bash 的 `stdout`、`stderr` 两段不空时用 `\n` 连，否则取不空的那段。 */
function responseTextOf(response) {
    if (typeof response === 'string') return response
    const blocks = Array.isArray(response) ? response : Array.isArray(response?.content) ? response.content : null
    if (blocks !== null) {
        return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
    }
    if (response === null || typeof response !== 'object') return ''
    const stdout = typeof response.stdout === 'string' ? response.stdout : ''
    const stderr = typeof response.stderr === 'string' ? response.stderr : ''
    if (stdout !== '' && stderr !== '') return `${stdout}\n${stderr}`
    return stdout !== '' ? stdout : stderr
}

/**
 * PostToolUse 的输入换成统一的结果。
 * @param input - Claude Code 交来的钩子输入（`tool_name`、`tool_response`）。
 * @returns `{ text, isError, pending }`：`pending` 为真表示子代理还在后台跑，活还没做完。
 */
export function resultOf(input) {
    const response = input?.tool_response
    return {
        text: responseTextOf(response),
        isError: response !== null && typeof response === 'object' && (response.is_error === true || response.isError === true),
        pending: KIND_OF_TOOL.get(input?.tool_name) === 'agent' && response?.status !== 'completed',
    }
}
