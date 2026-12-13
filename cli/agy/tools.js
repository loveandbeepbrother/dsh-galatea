/**
 * agy 的工具调用翻成执行方无关的 `tool`。agy 调工具前交来的 `toolCall`（`{ name, args }`，`args` 是 JSON 字符串，
 * 事件流里的 `tool_info.parameters` 已经是对象）经 `agyTool` 变成 `{ id, name, kind, input, target?, command?, mcp?, known }`，
 * 交给框架核心的 `core.hooks.run('toolBefore', …)`。guards 这类拦截按 `kind` 和 `target` 判断，翻错了拦截就会漏。
 *
 * `executorDenial` 另外给出“这一轮起一个进程、跑完就退”的用法下没法用的几样工具，执行方在 `PreToolUse` 里先拒掉，理由写给模型看。
 *
 * 对照表按 agy 1.5.8 模型实际拿到的工具写（`docs/specs/dsh-cli-executor.md` 6.4、6.5 节）。agy 换了版本，工具可能跟着变，
 * 版本核对时照它的工具声明重新核一遍这张表。
 *
 * 两个函数都是纯函数：不改原输入，算不出的字段就不写。只用 node 自带的模块，不引框架（`kind` 的取值和 `TOOL_KINDS` 一致）。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/agy/tools
 */

/**
 * agy 工具名 → 类别。取值和框架核心 `TOOL_KINDS` 一样，测试里核对。
 * 按约定只读；`Object.freeze` 管不到 `Map` 里的内容，改表只改这一处。
 */
export const AGY_TOOL_KINDS = Object.freeze(new Map([
    ['run_command', 'shell'],
    ['read_file', 'read'],
    ['write_file', 'write'],
    ['edit_file', 'edit'],
    ['search_web', 'web'],
    ['invoke_subagent', 'agent'],
    ['define_subagent', 'agent'],
    ['manage_subagents', 'other'],
    ['send_message', 'other'],
    ['manage_task', 'other'],
    ['ask_question', 'other'],
    ['schedule', 'other'],
    ['swarm', 'other'],
    ['call_mcp_tool', 'mcp'],
    ['list_resources', 'other'],
    ['read_resource', 'other'],
    ['update_steps', 'other'],
]))

/** 带 `Path` 参数、按路径管的几类。 */
const PATH_KINDS = new Set(['read', 'write', 'edit'])

/** 这一轮结束进程就退，后台命令会被一起结束。 */
const DAEMON_DENIAL = '这一轮结束进程就退，转到后台的命令会被一起结束；要跑久的命令请放在前台跑（不带 IsDaemon）。'

/** 这一轮结束就没有进程来叫醒模型。 */
const SCHEDULE_DENIAL = '这一轮结束就没有进程来叫醒你；要定时提醒请用 DSH 的定时工具（schedule_ 开头的那几个）。'

/** v1 不开多智能体群组。 */
const SWARM_DENIAL = '这里不开多智能体群组；要分头做请用子智能体（invoke_subagent）。'

/** 没有人在线回答选择题。 */
const ASK_QUESTION_DENIAL = '没有人在线回答选择题；拿不准的写进回复里问用户。'

/** 参数对象：数组不算。 */
function isArgsObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 工具参数：agy 交来的是 JSON 字符串（事件流里已经是对象）。
 * @param raw - 钩子里的 `toolCall.args`，或事件流里的 `tool_info.parameters`。
 * @returns 参数对象；解析不出来时交回 `{ raw: <原字符串> }`，没有参数时交回 `{}`。
 */
export function argsOf(raw) {
    if (isArgsObject(raw)) return raw
    if (typeof raw !== 'string') return {}
    let parsed
    try {
        parsed = JSON.parse(raw)
    } catch {
        return { raw }
    }
    return isArgsObject(parsed) ? parsed : { raw }
}

/**
 * agy 的工具调用换成统一的工具。
 * @param name - agy 的工具名。
 * @param args - 参数：JSON 字符串或已经解析好的对象。
 * @param options.id - 这次调用的编号，照传。
 * @returns `{ id, name, kind, input, target?, command?, mcp?, known }`；`name` 不是非空字符串时交回 `null`。
 *   `known` 为假表示对照表里没有这个工具，调用方据此报一次 `cli/unknown-tool`。
 */
export function agyTool(name, args, { id = null } = {}) {
    if (typeof name !== 'string' || name === '') return null
    const input = argsOf(args)
    const mapped = AGY_TOOL_KINDS.get(name)
    const kind = mapped ?? 'other'
    const tool = { id, name, kind, input, known: mapped !== undefined }
    if (PATH_KINDS.has(kind)) {
        // 原样放进 target，不规范化：核心按工作目录规范化。
        if (typeof input.Path === 'string' && input.Path !== '') tool.target = input.Path
    } else if (kind === 'shell') {
        if (typeof input.CommandLine === 'string') tool.command = input.CommandLine
    } else if (kind === 'mcp') {
        const server = input.ServerName
        const toolName = input.ToolName
        if (typeof server === 'string' && server !== '' && typeof toolName === 'string' && toolName !== '') {
            tool.mcp = { server, tool: toolName }
        }
    }
    return tool
}

/**
 * 执行方自己拒的工具：这几样在“每轮起一个进程、跑完就退”的用法下没法用。
 * @param tool - `agyTool` 交回的。
 * @returns 写给模型看的理由；不拒时 `null`。
 */
export function executorDenial(tool) {
    const name = tool?.name
    if (name === 'run_command' && tool.input?.IsDaemon === true) return DAEMON_DENIAL
    if (name === 'schedule') return SCHEDULE_DENIAL
    if (name === 'swarm') return SWARM_DENIAL
    if (name === 'ask_question') return ASK_QUESTION_DENIAL
    return null
}
