/**
 * agy 的会话目录：每个 DSH 会话一个自己的“用户目录”，agy 的设置、钩子、MCP 配置都从那里读。
 *
 * 为什么要自己一份：用户日常那份 agy 有自己的登录和配置，DSH 不该去改它——换 key、塞钩子、换 MCP 配置
 * 都会和用户自己的用法互相踩。所以每个会话把进程的 `USERPROFILE`、`HOME` 指到
 * `<dataRoot>/galatea-cli/sessions/<目录名>/home`（`sessionHome`），agy 读写的都是这一份。
 *
 * 配置文件每次起进程前整份重写（`writeHome`）：钩子命令和 MCP 配置里带着这一轮才有效的令牌，轮结束就
 * 作废，上一次写下的不能留着用；agy 换了字段名时也在这里一次改掉，不用去清旧目录里的残留。
 *
 * 不放规则文件：开头上下文（人格、记忆目录、这一轮的交接）由 DSH 的转发接在系统提示末尾，比 agy 的规则
 * 文件靠得住（规则文件有总预算，超了 agy 先把最大的那份换成一个路径，人格会第一个丢），所以这里不写
 * `AGENTS.md`、`GEMINI.md`，每次顺手把旧的删掉。`config/rules/` 不动。
 *
 * `agyEnv` 给出起进程该带的环境：换掉用户目录，去掉用户自己的 key（agy 只拿占位 key，真 key 在 DSH 的
 * 转发里换上），并把这一轮的钩子地址、令牌、轮次写进去。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/agy/home
 */

import { createHash } from 'node:crypto'
import { access, constants, mkdir, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** 目录名里原样留下的字符；别的换成 `_`。 */
const NAME_SAFE = /[^A-Za-z0-9._-]/g

/** 原样留下的字符换完以后可能重名（`a/b` 和 `a:b` 都成 `a_b`），所以再接一段编号的哈希。 */
function shortHash(text) {
    return createHash('sha256').update(text).digest('hex').slice(0, 8)
}

/**
 * 会话自己的用户目录。
 * @param dataRoot - DSH 的数据根目录。
 * @param sessionId - 会话编号。
 * @returns `<dataRoot>/galatea-cli/sessions/<目录名>/home`：会话编号里 `[A-Za-z0-9._-]` 原样留下、别的
 *   换成 `_`，再接 `-` 和编号 sha256 的前 8 位。
 */
export function sessionHome(dataRoot, sessionId) {
    const id = String(sessionId)
    const name = `${id.replace(NAME_SAFE, '_')}-${shortHash(id)}`
    return join(dataRoot, 'galatea-cli', 'sessions', name, 'home')
}

/** 读取这一轮最近的 transcript 或任务日志时间；收到 init 前按会话目录扫描。 */
export async function latestAgyProgress(home, conversationId) {
    if (typeof home !== 'string' || home === '') return 0
    const brain = join(home, '.gemini', 'antigravity-cli', 'brain')
    let directories
    if (conversationId == null) {
        const entries = await readdir(brain, { withFileTypes: true }).catch(() => [])
        directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
    } else {
        if (typeof conversationId !== 'string' || !/^[^/\\:]+$/.test(conversationId) || conversationId === '.' || conversationId === '..') return 0
        directories = [conversationId]
    }
    const progress = await Promise.all(directories.map(async directory => {
        const generated = join(brain, directory, '.system_generated')
        const paths = [join(generated, 'logs', 'transcript.jsonl'), join(generated, 'logs', 'transcript_full.jsonl')]
        const tasks = await readdir(join(generated, 'tasks'), { withFileTypes: true }).catch(() => [])
        for (const task of tasks) {
            if (task.isFile() && task.name.endsWith('.log')) paths.push(join(generated, 'tasks', task.name))
        }
        const times = await Promise.all(paths.map(async path => {
            const info = await stat(path).catch(() => null)
            return info?.isFile() ? info.mtimeMs : 0
        }))
        return times.reduce((latest, at) => Math.max(latest, at), 0)
    }))
    return progress.reduce((latest, at) => Math.max(latest, at), 0)
}

/** agy 叫钩子的四个事件。 */
export const HOOK_EVENTS = Object.freeze(['PreToolUse', 'PostToolUse', 'PreInvocation', 'Stop'])

/** 带 matcher 的两个事件：它们说“哪种工具调用”，别的说“什么时候”。 */
const TOOL_HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse'])

/** 等钩子最多几秒。`Stop` 要等事件流和几道核对，给得多一点。 */
const HOOK_TIMEOUTS = Object.freeze({ PreToolUse: 30, PostToolUse: 30, PreInvocation: 30, Stop: 60 })

/**
 * 写进 `hooks.json` 的钩子配置。
 * @param commandOf - `(event) => string`：那个事件要执行的命令（一般由 `hookCommand` 拼）。
 * @returns `{ dsh: { PreToolUse: [...], PostToolUse: [...], PreInvocation: [...], Stop: [...] } }`：
 *   工具的两个事件带 `matcher: '.*'`，另外两个不带，`timeout` 单位是秒。
 */
export function hooksConfig(commandOf) {
    const hooks = {}
    for (const event of HOOK_EVENTS) {
        const hook = { type: 'command', command: commandOf(event), timeout: HOOK_TIMEOUTS[event] }
        hooks[event] = TOOL_HOOK_EVENTS.has(event) ? [{ matcher: '.*', hooks: [hook] }] : [hook]
    }
    return { dsh: hooks }
}

/** 拼进命令的路径不能有空格：agy 会把命令里的引号转义坏，只能靠短路径。 */
function checkedPath(path, name) {
    if (typeof path === 'string' && /\s/.test(path)) {
        throw new Error(`钩子命令里有空格的路径（${name}）：${path}；调用方先换成 Windows 短路径再来`)
    }
    return path
}

/**
 * agy 调钩子的那条命令。
 * @param options.node - node 程序的路径。
 * @param options.script - `hook.mjs` 的路径。
 * @param options.driver - 驱动名（`agy`）。
 * @param options.event - 事件名。
 * @returns `<node> <script> <driver> <event>`，用空格连，不加引号。
 */
export function hookCommand({ node, script, driver, event }) {
    return `${checkedPath(node, 'node')} ${checkedPath(script, 'script')} ${driver} ${event}`
}

/** 在就删，不在不管。 */
async function removeIfPresent(path) {
    try {
        await unlink(path)
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error
    }
}

/** 先写同目录下的 `<名字>.tmp` 再改名，不留写了一半的文件。 */
async function writeFileAtomic(path, text) {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.tmp`
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, path)
}

/** 配置文件相对会话目录的位置。 */
const SETTINGS = ['.gemini', 'antigravity-cli', 'settings.json']
const HOOKS = ['.gemini', 'config', 'hooks.json']
const MCP = ['.gemini', 'config', 'mcp_config.json']
const SKILLS = ['.gemini', 'config', 'skills.json']

/** 按会话授权解析用户级 skill，并按真实父目录生成 agy 的扫描条目。 */
export async function resolveSessionSkills(skillsDir, allowedNames, { logger } = {}) {
    const entries = []
    const roots = new Set()
    if (typeof skillsDir !== 'string' || skillsDir.trim() === '') return { entries, roots: [] }
    const filtered = Array.isArray(allowedNames)
    if (filtered && allowedNames.length === 0) return { entries, roots: [] }

    let names
    try {
        names = await readdir(skillsDir)
    } catch (error) {
        if (error.code !== 'ENOENT') logger?.warn?.(`galatea-cli: 读取 skill 目录 ${skillsDir} 失败：${error.message}`)
        return { entries, roots: [] }
    }

    const groups = new Map()
    for (const name of names.sort()) {
        if (name === 'synced' || name.startsWith('.') || (filtered && !allowedNames.includes(name))) continue
        const directory = join(skillsDir, name)
        const skill = join(directory, 'SKILL.md')
        let realDir
        try {
            const info = await stat(skill).catch(error => {
                if (error.code !== 'ENOENT') throw error
            })
            if (info === undefined) {
                // 父目录也无法解析时，单独报告坏链。
                await realpath(directory)
                continue
            }
            if (!info.isFile()) continue
            await access(skill, constants.R_OK)
            realDir = await realpath(directory)
            if (!(await stat(realDir)).isDirectory()) continue
        } catch (error) {
            if (error.code !== 'ENOTDIR') logger?.warn?.(`galatea-cli: 读取 skill ${directory} 失败：${error.message}`)
            continue
        }
        roots.add(realDir)
        const parent = dirname(realDir)
        if (!groups.has(parent)) groups.set(parent, new Set())
        groups.get(parent).add(basename(realDir))
    }
    for (const parent of [...groups.keys()].sort()) {
        entries.push({ path: parent.replace(/\\/g, '/'), include_only: [...groups.get(parent)].sort() })
    }
    return { entries, roots: [...roots].sort() }
}

/** 开头上下文由转发接，规则文件每次删掉。 */
const RULE_FILES = [
    ['.gemini', 'AGENTS.md'],
    ['.gemini', 'GEMINI.md'],
    ['.gemini', 'config', 'AGENTS.md'],
    ['.gemini', 'config', 'GEMINI.md'],
]

/** 把框架或配置里的外部 MCP 服务器条目规整成 agy `mcp_config.json` 接受的格式。 */
export function formatAgyMcpServer(spec) {
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) return null
    const out = {}
    const url = typeof spec.serverUrl === 'string' && spec.serverUrl !== ''
        ? spec.serverUrl
        : (typeof spec.url === 'string' && spec.url !== '' ? spec.url : null)
    if (url !== null) {
        out.serverUrl = url
        if (spec.headers && typeof spec.headers === 'object' && !Array.isArray(spec.headers)) out.headers = { ...spec.headers }
    } else if (typeof spec.command === 'string' && spec.command !== '') {
        out.command = spec.command
        if (Array.isArray(spec.args)) out.args = spec.args.map(String)
        if (spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)) out.env = { ...spec.env }
        if (typeof spec.cwd === 'string' && spec.cwd !== '') out.cwd = spec.cwd
    } else {
        return null
    }
    if (typeof spec.timeoutSeconds === 'number' && Number.isFinite(spec.timeoutSeconds)) out.timeoutSeconds = spec.timeoutSeconds
    if (Array.isArray(spec.enabledTools)) out.enabledTools = spec.enabledTools.map(String)
    if (Array.isArray(spec.disabledTools)) out.disabledTools = spec.disabledTools.map(String)
    if (typeof spec.disabled === 'boolean') out.disabled = spec.disabled
    return out
}

/**
 * 把这一轮的配置写进会话目录（每次都整份重写）。
 * @param home - `sessionHome` 交回的目录。
 * @param options.hooks - `hooksConfig` 交回的对象。
 * @param options.mcpUrl - MCP 端点的地址；辅助请求不配工具时给 null。
 * @param options.mcpToken - 这一轮用的令牌。
 * @param options.extraMcpServers - 本会话挂的外部 MCP 服务器映射（如 chrome、codex）；保留名 `dsh` 不会被覆盖。
 * @param options.skillEntries - 本轮的 skill 扫描条目；为空时清理旧配置。
 * @returns 写完了的 Promise。
 */
export async function writeHome(home, { hooks, mcpUrl, mcpToken, auth = 'api-key', extraMcpServers = {}, skillEntries = [] }) {
    await mkdir(join(home, '.gemini', 'config'), { recursive: true })
    for (const parts of RULE_FILES) await removeIfPresent(join(home, ...parts))
    // 个人账号登录模式（account）不写 modelProvider，让 agy 直接使用本机钥匙串里的自身登录态。
    const settings = auth === 'account' ? {} : { modelProvider: 'gemini' }
    await writeFileAtomic(join(home, ...SETTINGS), `${JSON.stringify(settings, null, 2)}\n`)
    await writeFileAtomic(join(home, ...HOOKS), `${JSON.stringify(hooks, null, 2)}\n`)
    // agy 不展开配置里的环境变量，令牌只能写进文件。辅助请求（标题、压缩这类）不配工具：`mcpUrl` 给 null，写一份空的。
    let mcpServers = {}
    if (mcpUrl !== null) {
        if (extraMcpServers && typeof extraMcpServers === 'object' && !Array.isArray(extraMcpServers)) {
            for (const [serverName, spec] of Object.entries(extraMcpServers)) {
                if (serverName === 'dsh' || serverName.startsWith('dsh__')) continue
                const formatted = formatAgyMcpServer(spec)
                if (formatted !== null) mcpServers[serverName] = formatted
            }
        }
        mcpServers.dsh = { serverUrl: mcpUrl, headers: { Authorization: `Bearer ${mcpToken}` } }
    }
    await writeFileAtomic(join(home, ...MCP), `${JSON.stringify({ mcpServers }, null, 2)}\n`)
    const skillsPath = join(home, ...SKILLS)
    if (Array.isArray(skillEntries) && skillEntries.length > 0) {
        await writeFileAtomic(skillsPath, `${JSON.stringify({ entries: skillEntries }, null, 2)}\n`)
    } else {
        await removeIfPresent(skillsPath)
    }
}

/** 换掉、去掉的环境变量（Windows 的环境变量不分大小写，按大写比）。 */
const DROPPED = new Set([
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_GEMINI_BASE_URL',
    'DSH_CLI_HOOK_URL',
    'DSH_CLI_HOOK_TOKEN',
    'DSH_CLI_TURN',
    'USERPROFILE',
    'HOME',
    'NO_PROXY',
])

/** 不分大小写找一个变量的值。 */
function lookup(base, name) {
    for (const [key, value] of Object.entries(base)) {
        if (key.toUpperCase() === name) return value
    }
    return undefined
}

/** 本机地址一定直连：agy 打的是 DSH 本机的转发和钩子端点，走代理会连不上。 */
const LOCAL = ['localhost', '127.0.0.1']

/** `NO_PROXY` 的值：原来的顺序留着，本机两项补在后面，重复的不加。 */
function noProxy(base) {
    const existing = lookup(base, 'NO_PROXY')
    const entries = typeof existing === 'string' ? existing.split(',').map(entry => entry.trim()).filter(entry => entry !== '') : []
    for (const entry of LOCAL) {
        if (!entries.some(item => item.toLowerCase() === entry)) entries.push(entry)
    }
    return entries.join(',')
}

/**
 * 起 agy 进程时的环境。
 * @param base - 现在这份环境（不改）。
 * @param options.home - 会话目录。
 * @param options.gitConfig - 用户的 git 全局配置：改了 `HOME` 以后 git 找不到它，给了才设。
 * @param options.baseUrl - 模型转发的地址。
 * @param options.hookUrl - 钩子端点的地址。
 * @param options.hookToken - 这一轮的钩子令牌。
 * @param options.turn - 这一轮的轮次（`DSH_CLI_TURN`）。
 * @returns 新的环境对象。
 */
export function agyEnv(base, options) {
    const { env, slots } = planAgyEnv(base, options.requested ?? {}, options)
    // 槽位只取本轮的值；过滤、覆盖和请求保真规则全部在计划内。
    for (const [key, source] of Object.entries(slots)) env[key] = String(options[source])
    return env
}

/**
 * 起进程和资源声明共用的纯环境计划。声明阶段不需要端点、令牌或会话目录写入。
 * `sessionEnv` 跟踪来源而非比较碰巧相等的强制值；Windows 同名键只留最终一项。
 */
export function planAgyEnv(base, requested, { home, gitConfig, platform = process.platform, auth = 'api-key', driverEnv = {} }) {
    const canonical = key => platform === 'win32' ? key.toUpperCase() : key
    const merged = {}
    const keys = new Map()
    const requestedKeys = new Set()
    let sessionEnv = true
    const put = (key, value) => {
        const name = canonical(key)
        const previous = keys.get(name)
        if (previous !== undefined) delete merged[previous]
        keys.set(name, key)
        merged[key] = value
    }
    for (const [key, value] of Object.entries(base)) put(key, value)
    for (const [key, value] of Object.entries(driverEnv ?? {})) put(key, value)
    for (const [key, value] of Object.entries(requested)) {
        const name = canonical(key)
        if (requestedKeys.has(name)) sessionEnv = false
        requestedKeys.add(name)
        put(key, value)
    }
    const env = {}
    for (const [key, value] of Object.entries(merged)) {
        if (DROPPED.has(key.toUpperCase())) continue
        env[key] = value
    }
    if (Object.keys(requested).some(key => DROPPED.has(key.toUpperCase()))) sessionEnv = false
    const account = auth === 'account'
    // 静态强制值和运行时槽位同处声明，不再另抄一份受保护变量名单。
    const slots = account
        ? { DSH_CLI_HOOK_URL: 'hookUrl', DSH_CLI_HOOK_TOKEN: 'hookToken', DSH_CLI_TURN: 'turn' }
        : { GOOGLE_GEMINI_BASE_URL: 'baseUrl', DSH_CLI_HOOK_URL: 'hookUrl', DSH_CLI_HOOK_TOKEN: 'hookToken', DSH_CLI_TURN: 'turn' }
    const proxy = noProxy(merged)
    const forced = {
        USERPROFILE: home,
        HOME: home,
        ...account ? {} : { GEMINI_API_KEY: 'dsh-placeholder' },
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        NO_PROXY: proxy,
        no_proxy: proxy,
    }
    if (typeof gitConfig === 'string' && gitConfig !== '') forced.GIT_CONFIG_GLOBAL = gitConfig
    for (const key of [...Object.keys(forced), ...Object.keys(slots)]) {
        const name = canonical(key)
        if (requestedKeys.has(name)) sessionEnv = false
        for (const existing of Object.keys(env)) if (canonical(existing) === name) delete env[existing]
    }
    Object.assign(env, forced)
    return { env, slots, sessionEnv }
}
