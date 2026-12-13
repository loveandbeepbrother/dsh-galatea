/**
 * `agy-cli` 派活路由的独立 `PreToolUse` 钩子脚本（零外部依赖，不连 DSH 端点）。
 *
 * 按环境变量 `GALATEA_DELEGATE_MODE`（`read-only` / `workspace-write`）与
 * `GALATEA_DELEGATE_CWD` 判定每一步工具调用：
 * - `read-only`：仅放行只读工具（`read_file`、`search_web`、`list_resources`、`read_resource`、`update_steps`）；
 * - `workspace-write`：在只读工具之上额外放行 `write_file`、`edit_file`（目标路径必须在 `cwd` 内，含父目录 `realpath` 复核）、
 *   `run_command`（禁止 `IsDaemon: true`）和 `manage_task`；
 * - 其余工具（`call_mcp_tool`、`invoke_subagent`、`define_subagent`、`run_workflow`、`swarm`、`schedule`、`ask_question` 及未知工具）一律拒绝。
 *
 * @module @loveandbeepbrother/dsh-galatea-delegate/routes/agy-cli-hook
 */

import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const READ_ONLY_TOOLS = new Set(['read_file', 'search_web', 'list_resources', 'read_resource', 'update_steps'])
const WRITE_PATH_TOOLS = new Set(['write_file', 'edit_file'])
const WORKSPACE_WRITE_EXTRA = new Set(['run_command', 'manage_task'])

function parseArgs(raw) {
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
    if (typeof raw !== 'string') return {}
    try {
        const parsed = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
        return {}
    }
}

/** 按操作系统比较路径 `candidate` 是否位于 `root` 之内（含 `root` 本身）。 */
function isInsideOrEqual(candidate, root, platform = process.platform) {
    const a = platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate)
    const b = platform === 'win32' ? resolve(root).toLowerCase() : resolve(root)
    const rel = relative(b, a)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 解析目标路径的真实位置：若文件或其子目录尚未创建，向上找到最近存在的祖先做 `realpathSync`，再拼回剩余段。
 */
function resolveRealTarget(targetPath, realpathFn = realpathSync) {
    const abs = resolve(targetPath)
    const tail = []
    let cursor = abs
    for (;;) {
        try {
            const realBase = realpathFn(cursor)
            return tail.length === 0 ? realBase : join(realBase, ...tail.reverse())
        } catch (error) {
            if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
            const parent = dirname(cursor)
            if (parent === cursor) return abs
            tail.push(relative(parent, cursor))
            cursor = parent
        }
    }
}

/** 纯决策函数，便于单测直接验证。 */
export function decideTool(payload, { mode = 'read-only', cwd = '', platform = process.platform, realpathFn = realpathSync } = {}) {
    const name = payload?.toolCall?.name
    if (typeof name !== 'string' || name === '') {
        return { decision: 'deny', reason: '无法识别工具调用，已拒绝。' }
    }
    const args = parseArgs(payload?.toolCall?.args)
    if (READ_ONLY_TOOLS.has(name)) return { decision: 'allow' }
    if (mode !== 'workspace-write') {
        return { decision: 'deny', reason: `只读派活（read-only）禁止调用 ${name}，请仅使用只读工具完成分析并返回结果。` }
    }
    if (WRITE_PATH_TOOLS.has(name)) {
        const target = args.Path
        if (typeof target !== 'string' || target.trim() === '') {
            return { decision: 'deny', reason: `${name} 缺少 Path，已拒绝。` }
        }
        if (typeof cwd !== 'string' || cwd.trim() === '') {
            return { decision: 'deny', reason: '未指定工作目录，拒绝写入。' }
        }
        const candidate = isAbsolute(target) ? resolve(target) : resolve(cwd, target)
        try {
            const realCwd = realpathFn(cwd)
            const realTarget = resolveRealTarget(candidate, realpathFn)
            if (!isInsideOrEqual(realTarget, realCwd, platform)) {
                return { decision: 'deny', reason: `可写派活只允许修改工作目录（${cwd}）内的文件，拒绝写入 ${target}。` }
            }
        } catch {
            return { decision: 'deny', reason: `无法核验写入路径 ${target}，已拒绝。` }
        }
        return { decision: 'allow' }
    }
    if (WORKSPACE_WRITE_EXTRA.has(name)) {
        if (name === 'run_command' && args.IsDaemon === true) {
            return { decision: 'deny', reason: '一次性派活禁止启动后台常驻命令（IsDaemon: true）。' }
        }
        return { decision: 'allow' }
    }
    return { decision: 'deny', reason: `派活任务禁止调用工具 ${name}。` }
}

async function main() {
    const chunks = []
    for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    let payload = {}
    try {
        payload = raw.trim() === '' ? {} : JSON.parse(raw)
    } catch {
        process.stdout.write(JSON.stringify({ decision: 'deny', reason: '钩子输入解析失败，已拒绝。' }))
        return
    }
    const verdict = decideTool(payload, {
        mode: process.env.GALATEA_DELEGATE_MODE || 'read-only',
        cwd: process.env.GALATEA_DELEGATE_CWD || '',
    })
    process.stdout.write(JSON.stringify(verdict))
}

function isMainEntry() {
    if (!process.argv[1]) return false
    const selfPath = fileURLToPath(import.meta.url)
    try {
        const a = realpathSync.native(process.argv[1])
        const b = realpathSync.native(selfPath)
        return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
    } catch {
        const a = resolve(process.argv[1])
        const b = resolve(selfPath)
        return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
    }
}

if (isMainEntry()) {
    main().catch(() => {
        process.stdout.write(JSON.stringify({ decision: 'deny', reason: '派活钩子执行异常，已拒绝。' }))
    })
}
