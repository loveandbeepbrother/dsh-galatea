/**
 * 会话收窄策略 `core.sessionPolicy`：别的插件按会话声明 skill 名单、读写禁止的目录、环境变量和进程内存上限；
 * 框架核心在这一层合并各家声明，并在工具调用前（`core.hooks` 的 `toolBefore`）按工具的目标路径挡。
 * 声明和禁止规则的写法与执行方无关，各执行方自己决定怎么落：
 * 声明 `processDeny` 的执行方把 `deny` 翻成权限规则交给进程，其余执行方经 `check` 由核心挡。
 *
 * - 登记：`add(provider)`，`provider` 是 `sessionId => { skills, deny, env, memoryLimitMB }`，交回 `undefined`、`null`
 *   是不管这个会话；交回注销函数。哪一家抛错，这个会话的声明就整个读不出来（`of` 照样抛出去）：
 *   收窄失败时宁可不跑，也不带着没收窄的权限跑。
 * - 四条合并规矩（按登记先后）：
 *   - `skills`：给了数组的取交集（保持第一家的顺序）；没人给是 `undefined`。给了不是数组的当没给；空数组是
 *     "一个 skill 都不许用"，交集也就是空的。
 *   - `deny`：各家的数组接在一起；每条是 `{ kinds, under }`，`kinds` 是非空数组、每项是 `TOOL_KINDS` 之一，
 *     `under` 是绝对路径（Windows 或 POSIX 写法）。不合规就抛 `TypeError`，消息里写明是第几条。
 *   - `env`：各家的对象合在一起，值要是字符串；同名变量值不同就抛 `Error`（几家给的同名变量值不同，不开进程）。
 *     结果里总带 `DSH_SESSION_ID`（这个会话的编号）：和 DSH 原生 shell 每次调用带的内置事实同名同义，执行方开的进程
 *     （Claude Code、CLI）也都经这里拿到，进程里跑的程序（例如云上运行的入口）据此知道是哪个会话在调；声明方不能给这个名字。
 *   - `memoryLimitMB`：取最小，要是正整数；没人给是 `undefined`。
 * - `check(input)` 是 `toolBefore` 的处理函数，`input` 是 `{ sessionId, executor, tool, cwd, subagent }`：
 *   - 先读这个会话的声明，读不出来（哪一家抛错）就报 `core/policy-failed` 并拒绝这次调用。
 *   - 上游的 `skill` 工具：入参里的 skill 名字不在这个会话的 `skills` 名单里（没人给名单是 `undefined`，不限）就拒；
 *     空名单是一个都不许用。目录由核心的 `agent/pre-step` 过滤（见 `native-skills.js`），这里挡调用。
 *   - 本轮 `executor` 当前登记了 `processDeny` 时，仅跳过路径重复检查；策略读取和 skill 检查照常。
 *   - 工具没有非空字符串的目标路径时放行，已知限制见下。
 *   - `tool.kind` 在某条规则的 `kinds` 里、且规范化后的 `target` 落在规范化后的 `under` 下面（等于 `under`
 *     也算，`D:/a/bc` 不算在 `D:/a/b` 下面），就交回 `{ deny }` 拒掉这次调用。搜索类另外看反过来的：
 *     搜索范围是 `under` 的上一级（会搜进去）也拒。
 *   - 目标是相对路径、又没有 `cwd` 可接时，判断不了，拒掉（只在有管这个类别的规则时）。
 *   - 原生的子代理有自己的会话编号：按 `principalOf` 找到它所属的会话，取那个会话的声明。
 * - 路径规范化见 `normalizePath`：去掉 `\\?\`、`\\.\` 前缀，按 `cwd` 接成绝对（没有盘符的根路径补盘符），解开 `.`、`..`，
 *   每段末尾的点和空格去掉，反斜杠统一成正斜杠，去掉末尾的斜杠（根目录除外），转小写（Windows 不分大小写）。
 *   用 `node:path` 的 `win32` 解析，和 DSH 跑在 Windows 上一致。
 *
 * 已知限制：
 * - shell 命令里的路径挡不住（工具没有目标路径，和 Claude Code 的 Bash 一样）：`pwsh`、`bash` 交回放行。
 * - `apply_patch` 补丁正文里的路径、mcp 工具和别的工具没有目标路径，同样挡不住。
 * - 路径只按文字规范化，不查磁盘：符号链接、目录联接、8.3 短文件名（`DSHDAT~1`）、管理共享（`\\localhost\d$\…`）
 *   换了条路径就绕过去了。
 * - `under` 也认 POSIX 写法（`/d/x`），但只按字面比较，和 Windows 写法的目标路径对不上：
 *   声明方照 Windows 写法给（`D:\x`），这是 DSH 跑在 Windows 上的前提。
 * - 只挡给得出的目标路径；工具内部再开的路（外部程序）按各自有没有目标路径算。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/policy
 */

import { describeError } from '../executor/errors.js'
import { posix, win32 } from 'node:path'

import { TOOL_KINDS } from './native-tools.js'

/** 类别 → 拒绝理由里的动作。 */
const ACTION_OF_KIND = new Map([
    ['read', '读'],
    ['search', '读'],
    ['write', '写'],
    ['edit', '写'],
])

/** 两个都是绝对路径：Windows 写法（`D:\x`、`\\server\share`）或 POSIX 写法（`/d/x`），任一成立就算。 */
function isAbsoluteAny(path) {
    return win32.isAbsolute(path) || posix.isAbsolute(path)
}

/**
 * 路径规范化：去掉 Win32 的 `\\?\`、`\\.\` 前缀（`\\?\UNC\` 换回 `\\`）；有 `cwd` 时按它接成绝对路径
 * （相对路径接上，没有盘符的根路径 `\x` 补上它的盘符）；解开 `.`、`..`；每一段末尾的点和空格去掉（Windows 打开文件时也这样）；
 * 反斜杠统一成正斜杠，去掉末尾的斜杠（根目录除外），转成小写。
 * @param path - 要规范化的路径。
 * @param cwd - 相对路径的基准目录；不是非空字符串时不接，相对路径规范化以后仍是相对的。
 * @returns 规范化后的路径：`d:/data/dsh/x.txt`、`d:/` 这样。
 */
export function normalizePath(path, cwd) {
    let raw = String(path)
    if (/^[\\/]{2}[?.][\\/]unc[\\/]/i.test(raw)) raw = `\\\\${raw.slice(8)}`
    else if (/^[\\/]{2}[?.][\\/]/.test(raw)) raw = raw.slice(4)
    // 每一段末尾的点和空格去掉（`.`、`..` 两段除外）：`D:\data.\x`、`D:\data \x` 打开的就是 `D:\data\x`。
    raw = raw.split(/([\\/])/).map(part => (part === '.' || part === '..' || part === '\\' || part === '/' ? part : part.replace(/[. ]+$/, ''))).join('')
    const based = typeof cwd === 'string' && cwd !== ''
    // win32.resolve：相对路径按 cwd 接上；`\x` 这种没有盘符的根路径补上 cwd 的盘符；本来就完整的原样规范化。
    // 没有 cwd 时只解开 . 和 ..，不借当前进程的目录。
    const full = based ? win32.resolve(cwd, raw) : win32.normalize(raw)
    const slashed = full.replace(/\\/g, '/')
    // 末尾的斜杠去掉；根目录（`d:/`、`/`）留着。
    const isRoot = slashed === '/' || /^[A-Za-z]:\/$/.test(slashed)
    const trimmed = isRoot ? slashed : slashed.replace(/\/+$/, '')
    return trimmed.toLowerCase()
}

/** 规范化以后是完整的路径：带盘符（`d:/…`）或网络路径（`//server/…`）。 */
function isComplete(normalized) {
    return /^[a-z]:\//.test(normalized) || /^\/\/[^/]/.test(normalized)
}

/** `target` 落在 `under` 下面：等于它，或在它下一层（`d:/a/bc` 不在 `d:/a/b` 下面）。两个都应是规范化过的。 */
function isUnder(target, under) {
    if (target === under) return true
    // 根目录（`d:/`、`/`）本身以斜杠结尾。
    return target.startsWith(under.endsWith('/') ? under : `${under}/`)
}

/** 拒绝理由里的动作：读、写，别的类别是“用工具碰”。 */
function actionOfKind(kind) {
    return ACTION_OF_KIND.get(kind) ?? '用工具碰'
}

/** 一条禁止规则合不合规：`{ kinds, under }`。不合规抛 `TypeError`，消息里写明是第几条、哪里不对。 */
function denyRuleOf(rule, index) {
    const where = `会话策略里的第 ${index + 1} 条禁止规则`
    if (rule === null || typeof rule !== 'object') throw new TypeError(`${where}要是 { kinds, under }：${JSON.stringify(rule)}`)
    const { kinds, under } = rule
    if (!Array.isArray(kinds) || kinds.length === 0) throw new TypeError(`${where}的 kinds 要是非空数组：${JSON.stringify(kinds)}`)
    for (const kind of kinds) {
        if (!TOOL_KINDS.includes(kind)) throw new TypeError(`${where}的 kinds 里有不认识的工具类别：${String(kind)}`)
    }
    if (typeof under !== 'string' || under === '' || !isAbsoluteAny(under)) {
        throw new TypeError(`${where}的 under 要是绝对路径：${String(under)}`)
    }
    return rule
}

/** 各家给的 `skills` 取交集，保持第一家的顺序；没人给是 `undefined`。 */
function skillsOf(policies) {
    const lists = policies.map(policy => policy?.skills).filter(Array.isArray)
    if (lists.length === 0) return undefined
    return lists.reduce((kept, list) => kept.filter(name => list.includes(name)))
}

/** 各家给的 `deny` 接在一起；每条现验。 */
function denyOf(policies) {
    const rules = []
    for (const policy of policies) {
        const list = policy?.deny
        if (list === undefined || list === null) continue
        if (!Array.isArray(list)) throw new TypeError(`会话策略里的 deny 要是数组：${JSON.stringify(list)}`)
        for (const rule of list) rules.push(denyRuleOf(rule, rules.length))
    }
    return rules
}

/** 每个会话的进程环境里由核心给的会话编号，和 DSH 原生 shell 的内置事实同名。 */
export const SESSION_ID_ENV = 'DSH_SESSION_ID'

/** 各家给的 `env` 合在一起；同一个变量给了不同的值就抛错（进程不开）。 */
function envOf(policies) {
    const env = {}
    for (const policy of policies) {
        const given = policy?.env
        if (given === undefined || given === null) continue
        if (typeof given !== 'object' || Array.isArray(given)) throw new TypeError(`会话策略里的 env 要是对象：${JSON.stringify(given)}`)
        for (const [name, value] of Object.entries(given)) {
            if (typeof value !== 'string') throw new TypeError(`会话策略里的环境变量 ${name} 要是字符串`)
            if (name === SESSION_ID_ENV) throw new Error(`会话策略不能给 ${SESSION_ID_ENV}：它由核心按会话给`)
            if (Object.hasOwn(env, name) && env[name] !== value) {
                throw new Error(`会话策略给环境变量 ${name} 的值不一致：${env[name]}、${value}（几家给的同名变量值不同，不开进程）`)
            }
            env[name] = value
        }
    }
    return env
}

/** 各家给的 `memoryLimitMB` 取最小的；都没给时是 `undefined`。给了不是正整数的就抛错（进程不开）。 */
function memoryLimitOf(policies) {
    let limit
    for (const policy of policies) {
        const value = policy?.memoryLimitMB
        if (value === undefined || value === null) continue
        if (!Number.isInteger(value) || value <= 0) {
            throw new TypeError(`会话策略里的 memoryLimitMB 要是正整数：${value}`)
        }
        limit = limit === undefined ? value : Math.min(limit, value)
    }
    return limit
}

/**
 * @param deps.report - 报异常（`core.report`）；`check` 读不出声明时报 `core/policy-failed`。
 * @param deps.principalOf - 会话编号 → 按谁的声明管它（原生的子代理交回它所属的会话），默认就是它自己。
 * @param deps.hasFor - 当前执行身份的静态能力查询，默认没有进程自挡声明。
 */
export function createSessionPolicy({ report, principalOf = id => id, hasFor = () => false } = {}) {
    /** 登记过的收窄声明，按登记先后。 */
    const providers = new Set()

    /** 报一条异常；报本身出错不再往回报。 */
    function reportFailure(sessionId, text) {
        if (typeof report !== 'function') return
        try {
            report('core/policy-failed', { sessionId, text })
        } catch {
            // 报异常本身出错：没有更后面的地方可报了（core.report 本来就不抛错）。
        }
    }

    /**
     * 登记一个声明方。
     * @param provider - `sessionId => { skills, deny, env, memoryLimitMB }`；交回 `undefined`、`null` 是不管这个会话。
     * @returns 注销函数，调几次都行。
     */
    function add(provider) {
        if (typeof provider !== 'function') throw new TypeError('add 要一个函数：sessionId => { skills, deny, env, memoryLimitMB }')
        providers.add(provider)
        return () => {
            providers.delete(provider)
        }
    }

    /**
     * 这个会话的收窄声明：按登记先后调各家，丢掉不管这个会话的，按四条规矩合并。
     * 哪一家抛错就照样抛出去（收窄失败时宁可不跑）。
     * @returns `{ skills, deny, env, memoryLimitMB }`：没人给的字段是 `undefined`、`[]`、`{}`。
     */
    function of(sessionId) {
        const id = String(sessionId)
        const policies = []
        for (const provider of [...providers]) {
            const policy = provider(id)
            if (policy !== undefined && policy !== null) policies.push(policy)
        }
        return {
            skills: skillsOf(policies),
            deny: denyOf(policies),
            env: { ...envOf(policies), [SESSION_ID_ENV]: id },
            memoryLimitMB: memoryLimitOf(policies),
        }
    }

    /**
     * `core.hooks` 的 `toolBefore` 处理函数：按工具的目标路径挡住这个会话不能读写的目录。
     * @param input - `{ sessionId, executor, tool, cwd, subagent }`。
     * @returns `{}` 放行，`{ deny: 理由 }` 拒绝这次调用。
     */
    function check(input) {
        const sessionId = input?.sessionId
        let policy
        try {
            // 原生的子代理有自己的会话编号：按它所属的会话（principalOf 顺着父会话找）取声明。
            policy = of(principalOf(String(sessionId)))
        } catch (error) {
            reportFailure(sessionId, `这个会话的收窄策略读不出来：${describeError(error)}`)
            return { deny: '这个会话的收窄策略读不出来，工具调用先不执行。' }
        }
        const tool = input?.tool
        // 上游的 `skill` 工具（工具名和执行方无关，原生翻过来的 `tool.name` 就是 `skill`）：入参里的 skill 名字
        // 不在这个会话的名单里就拒。目录由核心的 `agent/pre-step` 过滤（见 `native-skills.js`），这里挡调用。
        if (tool?.name === 'skill' && Array.isArray(policy.skills) && typeof tool.input?.name === 'string' && tool.input.name !== '' && !policy.skills.includes(tool.input.name)) {
            const list = policy.skills.length === 0 ? '没有' : policy.skills.join('、')
            return { deny: `这个会话只能用这些 skill：${list}。${tool.input.name} 不在里面。` }
        }
        // 只豁免路径重复检查：不借会话后来选择的执行方，也不读工具入参中的能力标记。
        if (hasFor(input?.executor, 'processDeny') === true) return {}
        const target = tool?.target
        // shell 命令里的路径、apply_patch 的补丁正文、mcp 和别的工具没有目标路径：挡不住，放行。
        if (typeof target !== 'string' || target === '') return {}
        const rules = policy.deny.filter(rule => rule.kinds.includes(tool.kind))
        if (rules.length === 0) return {}
        const normalized = normalizePath(target, input?.cwd)
        // 相对路径又没有工作目录可接：判断不了在不在禁止的目录里，不放过去。
        if (!isComplete(normalized)) {
            return { deny: `工具的路径 ${target} 是相对的，这个会话又没有工作目录，判断不了在不在禁止的目录里（会话收窄策略）；请写完整的路径。` }
        }
        for (const rule of rules) {
            const under = normalizePath(rule.under)
            if (isUnder(normalized, under)) {
                return { deny: `这个会话不能${actionOfKind(tool.kind)} ${rule.under} 下的文件（会话收窄策略）。` }
            }
            // 搜索从上一级目录搜下去，也会搜进禁止的目录。
            if (tool.kind === 'search' && isUnder(under, normalized)) {
                return { deny: `这次搜索的范围 ${target} 包住了这个会话不能读的 ${rule.under}（会话收窄策略）；请把搜索范围缩到别的目录。` }
            }
        }
        return {}
    }

    return Object.freeze({ add, of, check })
}
