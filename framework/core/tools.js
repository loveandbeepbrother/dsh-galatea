/**
 * 调用方 `core.caller` 与工具声明。
 *
 * 调用方：
 * - 身份跟着 Agent 走：从 `exec.agent`（或工具激活时的 `agent`）所在的会话现算。
 *   会话角色是 `external` 的，按外部调用方的登记补上 `name`、`readOnly`；其余是 `{kind:'session', sessionId, role}`；
 *   拿不到 Agent 的是 `{kind:'program', plugin}`。
 * - 子代理沿 `parentSession` 找归属，身份另带 `viaSubagent.sessionId`（实际调用的子代理会话）。
 * - 不按调用编号登记，也不用异步上下文。
 *
 * 工具声明：
 * - 框架和插件的工具经 `core.tool(definition, meta)` 注册：核心替它向上游注册，`allow` 包成上游的 `when`，
 *   所以原生按真正的调用方筛；`allow` 抛错当"不允许"并报异常（上游 `when` 抛错会让整次解析失败）。
 * - 上游的工具改不了定义，用 `core.declareTool(name, meta)` 在一处登记；登记里的 `allow` 在两处执行：
 *   - 原生：核心在每个 Agent 新建或恢复时用 `agent.ctx.tools.restrict` 挡掉（只对这个 Agent 生效），会话角色变了重新挡一遍。
 *     上游的 `restrict` 只管全局工具，preset 在 Agent 自己作用域里注册的工具（比如 Goal 工具）它挡不了；
 *   - 端点：别的执行方和外部调用方都经核心的工具端点拿工具，端点按每个工具的 `allow` 筛，作用域里的工具也挡得住。
 * - `metaOf(name)` 给端点用：精确声明优先于通配声明；都没有时默认交给所有执行方，按未声明工具处理。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/tools
 */

import { describeError } from '../executor/errors.js'
import { inProbe } from './probe.js'

export const TOOL_AUDIENCES = Object.freeze(['all', 'native-only'])

/**
 * 框架替上游登记的工具（今天 Claude Code 插件里的 NATIVE_ONLY_TOOLS 搬到这里）：只给原生执行。
 * 别的执行方有自己的同类工具（读写、搜索、shell、网页、待办、skill），或者这些工具要它调不到的原生执行
 * （子代理、团队、目标、后台任务、工作目录、计划模式、插件管理）。
 */
export const UPSTREAM_NATIVE_ONLY_TOOLS = Object.freeze([
    'read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'read_image', 'web_fetch', 'web_search', 'todo_write', 'skill',
    'ask_user_question', 'exit_plan_mode', 'working_directory', 'create_worktree', 'load_workspace_dependencies', 'plugin_manager',
    'cordis_inspect_list', 'cordis_inspect_query', 'workflow',
    'subagent', 'subagent_codex', 'subagent_fork', 'list_subagent_models', 'spawn_teammate', 'send_message', 'wait_agent',
    'interrupt_agent', 'list_agents', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
    'job_kill', 'job_list', 'job_output',
    // 上游别的内置工具（按组合启用）：shell、改文件、语言服务、持续终端、读 DSH 会话日志、电脑操作。
    // 没人声明的工具默认会交给所有执行方，这些是我们知道的、执行方有同类或者要原生执行的，显式只给原生。
    'bash', 'apply_patch', 'str_replace_editor', 'lsp',
    'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
    'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
    'cua', 'ralph',
    // 上游实验包里的子代理、浏览器和电脑操作、插件市场、动作卡片工具。
    'subagent_oar', 'plugin_market', 'propose_action', 'stagehand_*', 'cua_driver_native__*',
])
/**
 * 交给所有执行方（不给外部调用方）的上游工具和它们的声明：
 * - Goal 工具 Claude Code 没有同类，工作会话跑在 Claude Code 上也要能把 Goal 推到 complete、blocked，不然永远没有回报；
 * - `present` 是交付文档的规定出口，常驻（`alwaysLoad`）；
 * - 定时提醒 `schedule_*` 照默认延后加载。
 */
export const UPSTREAM_SHARED_TOOLS = Object.freeze({
    create_goal: { effect: 'write' },
    get_goal: { effect: 'read' },
    update_goal: { effect: 'write' },
    present: { effect: 'write', alwaysLoad: true },
    // DSH 0.2.2 的定时工具：create、list、view、edit（以前的 update、delete 合进了 edit）。
    schedule_create: { effect: 'write' },
    schedule_list: { effect: 'read' },
    schedule_view: { effect: 'read' },
    schedule_edit: { effect: 'write' },
})
export const EFFECTS = Object.freeze(['read', 'write'])

/**
 * 没人声明的工具默认交给所有执行方，按写工具处理；端点第一次交出或调用它时报告 `core/undeclared-tool`，核心每装上一次，同一工具只报一次。
 * 需要收窄的工具在核心 `toolDeclarations` 里声明；名字可用末尾 `*` 指定前缀，例如 `mcp__<服务器>__*`。
 */
const UNDECLARED_META = Object.freeze({ audience: 'all', effect: 'write', destructive: false, alwaysLoad: false, writesSegments: Object.freeze([]) })
const MAX_PARENT_DEPTH = 8

/**
 * 核对并补全工具声明。`alwaysLoad`：经 MCP 端点交给别的执行方时常驻（每次请求都带着完整定义）；
 * 默认不常驻，执行方按需经工具搜索加载，装的插件多了也不会把上下文占满。原生执行方不看这一项。
 */
export function normalizeMeta(meta = {}) {
    const { audience = 'all', effect = 'write', destructive = false, alwaysLoad = false, team = false, subagent, writesSegments = [], allow, links, mcpServer } = meta
    if (!TOOL_AUDIENCES.includes(audience)) throw new TypeError(`audience 只能是 ${TOOL_AUDIENCES.join('、')}`)
    if (!EFFECTS.includes(effect)) throw new TypeError(`effect 只能是 ${EFFECTS.join('、')}`)
    if (typeof destructive !== 'boolean') throw new TypeError('destructive 要是 true 或 false')
    if (typeof alwaysLoad !== 'boolean') throw new TypeError('alwaysLoad 要是 true 或 false')
    if (typeof team !== 'boolean') throw new TypeError('team 要是 true 或 false')
    if (subagent !== undefined && typeof subagent !== 'boolean') throw new TypeError('subagent 要是 true 或 false')
    if (!Array.isArray(writesSegments) || writesSegments.some(name => typeof name !== 'string')) throw new TypeError('writesSegments 要是段名的数组')
    if (allow !== undefined && typeof allow !== 'function') throw new TypeError('allow 要是函数')
    if (links !== undefined && typeof links !== 'function') throw new TypeError('links 要是函数')
    if (mcpServer !== undefined && (typeof mcpServer !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(mcpServer))) {
        throw new TypeError('mcpServer 要是 MCP 服务器名（字母、数字、_、-，1 到 32 个字符）')
    }
    return Object.freeze({
        audience, effect, destructive, alwaysLoad, team, writesSegments: Object.freeze([...writesSegments]),
        ...subagent === undefined ? {} : { subagent },
        ...allow === undefined ? {} : { allow },
        ...links === undefined ? {} : { links },
        ...mcpServer === undefined ? {} : { mcpServer },
    })
}

/**
 * @param deps.roleOf - 会话角色。
 * @param deps.headerOf - 会话的上游 header（会话不在内存里时为 `undefined`）。
 * @param deps.externalOf - 外部调用方会话的登记 `{ name, readOnly }`（不是外部调用方时为 `undefined`）。
 * @param deps.report - 报异常。
 */
/**
 * 工具的“长相”：说明文字加参数名。参数可能写成属性表（`{ q: {...} }`），也可能写成完整的 JSON Schema（`{ type: 'object', properties }`），
 * 两种都按参数名算，免得同一个工具因为写法不同被当成两个。
 */
export function toolSignature(description, parameters) {
    const table = parameters?.type === 'object' && parameters.properties !== null && typeof parameters.properties === 'object' ? parameters.properties : parameters ?? {}
    return `${String(description ?? '')}|${JSON.stringify(Object.keys(table).sort())}`
}

export function createTools({ roleOf, headerOf, externalOf, report = () => {} }) {
    const own = new Map()
    /** 经核心注册的工具的说明文字：会话里解析出的同名工具说明不一样，就是被别人的同名工具顶掉了（见 `shadowed`）。 */
    const ownDescriptions = new Map()
    const upstream = new Map()
    const reported = new Set()
    const reportOnce = (key, detail) => {
        if (reported.has(key)) return
        reported.add(key)
        report(key.split(':')[0], detail)
    }

    /** 从 Agent（或会话编号）现算调用方。 */
    function caller({ agent, sessionId, plugin } = {}) {
        let id = sessionId ?? (agent?.session?.id === undefined ? undefined : String(agent.session.id))
        if (id === undefined) return { kind: 'program', plugin: String(plugin ?? 'unknown') }
        let viaSubagent
        for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
            const header = depth === 0 && agent !== undefined ? agent.session.header : headerOf(id)
            if (header?.origin !== 'subagent') break
            viaSubagent ??= { sessionId: id }
            if (header.parentSession === undefined) break
            id = String(header.parentSession)
        }
        const role = roleOf(id)
        // 体检标记与子代理来源都跟着实际调用方，不改变归属会话的角色。
        const markers = { ...inProbe() ? { probe: true } : {}, ...viaSubagent === undefined ? {} : { viaSubagent } }
        if (role === 'external') {
            const registration = externalOf(id)
            if (registration !== undefined) return { kind: 'external', name: registration.name, readOnly: registration.readOnly, ...markers }
            reportOnce(`core/unregistered-external:${id}`, { sessionId: id, text: `会话 ${id} 的角色是外部调用方，却找不到它的登记，按只读处理` })
            return { kind: 'external', name: id, readOnly: true, ...markers }
        }
        return { kind: 'session', sessionId: id, role, ...markers }
    }

    /** 只管 core.tool 登记的工具；上游与执行方自己的工具不受此规则限制。 */
    function subagentAllowed(name) {
        const meta = own.get(name)
        return meta === undefined || meta.effect === 'read' || meta.subagent === true
    }

    /** `allow` 不许抛错：抛了当"不允许"，报一次。筛清单不算实际调用，不报告写入被拒。 */
    function allows(name, meta, who) {
        if (who?.viaSubagent !== undefined && !subagentAllowed(name)) return false
        if (who?.kind === 'session' && who.role === 'team' && meta?.team !== true) return false
        if (meta?.allow === undefined) return true
        try {
            return meta.allow(who) === true
        } catch (error) {
            reportOnce(`core/allow-threw:${name}`, { text: `工具 ${name} 的 allow 抛错，按不允许处理（${describeError(error)}）`, data: { subject: name, tool: name } })
            return false
        }
    }

    /**
     * 注册一个工具（在调用方插件的上下文里注册，那个插件卸下时跟着撤）。
     * @param tools - 调用方上下文里的上游 `tools` 服务。
     * @param options.when - 另外的激活条件（和 `allow` 同时成立才出现）。
     */
    function register(tools, definition, meta, options = {}) {
        const name = definition?.name
        if (typeof name !== 'string' || name === '') throw new TypeError('工具要有 name')
        const normalized = normalizeMeta(meta)
        if (own.has(name)) throw new Error(`工具 ${name} 已经经核心注册过`)
        own.set(name, normalized)
        ownDescriptions.set(name, toolSignature(definition.description, definition.parameters))
        let withdraw
        try {
            withdraw = tools.register({
                ...definition,
                async execute(args, exec) {
                    const who = caller({ agent: exec?.agent })
                    if (who.viaSubagent !== undefined && !subagentAllowed(name)) {
                        const sessionId = who.viaSubagent.sessionId
                        const text = `子代理不能调这个写工具（${name}），请让主会话自己做。`
                        reportOnce(`core/subagent-write-denied:${JSON.stringify([sessionId, name])}`, {
                            sessionId, text, data: { subject: name, tool: name },
                        })
                        throw new Error(text)
                    }
                    return definition.execute(args, exec)
                },
            }, {
                when: async (activation) => {
                    if (!allows(name, normalized, caller({ agent: activation.agent }))) return false
                    return options.when === undefined ? true : await options.when(activation)
                },
            })
        } catch (error) {
            own.delete(name)
            ownDescriptions.delete(name)
            throw error
        }
        return () => {
            if (own.get(name) === normalized) {
                own.delete(name)
                ownDescriptions.delete(name)
            }
            withdraw()
        }
    }

    /** 登记上游工具的声明。 */
    function declareTool(name, meta) {
        if (typeof name !== 'string' || name === '') throw new TypeError('declareTool 需要工具名')
        if (name.includes('*') && (!name.endsWith('*') || name.slice(0, -1).includes('*'))) {
            throw new TypeError('declareTool 只允许工具名以一个 * 结尾')
        }
        const normalized = normalizeMeta(meta)
        if (normalized.mcpServer !== undefined && name !== `mcp__${normalized.mcpServer}__*`) {
            throw new TypeError('带 mcpServer 的声明，工具名要写成 mcp__<服务器>__*')
        }
        if (normalized.mcpServer !== undefined) {
            const server = normalized.mcpServer
            for (const existing of upstream.values()) {
                const other = existing.mcpServer
                if (other === undefined || other === server) continue
                const serverPrefix = `mcp__${server}__`
                const otherPrefix = `mcp__${other}__`
                if (!serverPrefix.startsWith(otherPrefix) && !otherPrefix.startsWith(serverPrefix)) continue
                const pair = [server, other].sort()
                reportOnce(`core/tool-declaration-conflict:${pair.join(':')}`, {
                    text: `MCP 服务器 ${pair[0]} 和 ${pair[1]} 的工具名前缀互相包含，两边都对得上的工具认不出是谁的，守卫会按命中拦下`,
                })
            }
        }
        upstream.set(name, normalized)
    }

    /** 精确声明优先；没有时取匹配的最长通配前缀。 */
    function upstreamMetaOf(name) {
        const exact = upstream.get(name)
        if (exact !== undefined) return exact
        let best
        let bestLength = -1
        for (const [pattern, meta] of upstream) {
            if (!pattern.endsWith('*')) continue
            const prefix = pattern.slice(0, -1)
            if (prefix.length > bestLength && name.startsWith(prefix)) {
                best = meta
                bestLength = prefix.length
            }
        }
        return best
    }

    /** MCP 服务器名可以含 `__`，多个声明都对得上的工具名无法分辨服务器。 */
    function mcpIdentityOf(name) {
        if (typeof name !== 'string' || !name.startsWith('mcp__')) return null
        const matches = []
        for (const meta of upstream.values()) {
            if (meta.mcpServer === undefined) continue
            const prefix = `mcp__${meta.mcpServer}__`
            if (!name.startsWith(prefix) || name.slice(prefix.length) === '') continue
            matches.push({ server: meta.mcpServer, tool: name.slice(prefix.length) })
        }
        if (matches.length === 0) return { server: null, tool: null, unresolved: 'undeclared' }
        if (matches.length > 1) {
            return {
                server: null,
                tool: null,
                unresolved: 'ambiguous',
                candidates: matches.map(match => match.server).sort(),
            }
        }
        // tool 是公开名去掉前缀的那段；上游改写过的名字（替换字符、截断加哈希）不是原名。
        // 按服务器写的放行名单（如 allowTools）对不上时，按不在名单处理；这是有意的，宁可多拦。
        return matches[0]
    }

    function mcpServers() {
        return [...new Set([...upstream.values()].map(meta => meta.mcpServer).filter(server => server !== undefined))].sort()
    }

    /** 端点按它交工具：经核心注册的按自己的声明，上游的按登记；未声明的默认交给所有执行方。 */
    function metaOf(name) {
        const meta = own.get(name) ?? upstreamMetaOf(name)
        return meta ?? UNDECLARED_META
    }

    function isDeclared(name) {
        return own.has(name) || upstreamMetaOf(name) !== undefined
    }

    /**
     * 被顶掉的核心工具：会话里解析出的工具表（上游转好的 schema）里，名字是核心注册的、说明却不是核心那份的。
     * 上游按作用域去重，Agent 作用域里的同名工具（比如别的预设带的）会静默顶掉全局注册的，调用就走到别人那里，
     * 而声明（给谁、读还是写）还按核心那份算。
     */
    function shadowed(schemas) {
        // 说明文字和参数名都比：只换了实现、说明和参数却抄得一样的认不出，这种记成已知限制。
        return schemas.filter(schema => ownDescriptions.has(schema.name) && toolSignature(schema.description, schema.parameters) !== ownDescriptions.get(schema.name)).map(schema => schema.name)
    }

    /** 这个 Agent 不许用的上游工具（这个 Agent 看得到、按声明查到的 `allow` 说不行的；通配声明也算）。 */
    function deniedUpstream(agent, known) {
        const who = caller({ agent })
        return [...known].filter((name) => {
            if (own.has(name)) return false
            const meta = upstreamMetaOf(name)
            return meta !== undefined && !allows(name, meta, who)
        })
    }

    return Object.freeze({ caller, register, declareTool, metaOf, isDeclared, deniedUpstream, allows, subagentAllowed, shadowed, mcpIdentityOf, mcpServers })
}
