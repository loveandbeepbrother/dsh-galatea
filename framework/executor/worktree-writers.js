import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const byHost = new WeakMap()
function physical(path) {
    try { return realpathSync.native(path) }
    catch (error) {
        const parent = dirname(path)
        if (error.code !== 'ENOENT' || parent === path) throw error
        return join(physical(parent), basename(path))
    }
}
const inside = (root, path) => {
    const rel = relative(root, path)
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
const overlaps = (a, b) => inside(a, b) || inside(b, a)

/** Host 内同步准入。现有业务登记按需读取；只有没有现有登记的活跃命令在这里临时占位。 */
export function worktreeWriters(host) {
    // Cordis 给插件自己的 core 包装；sessions 是 Core 持有的 Host 实例，而非按插件绑定的 façade。
    host = host.sessions ?? host
    if (byHost.has(host)) return byHost.get(host)
    const transient = new Set(), sources = new Set()
    function conflict(path, { exclusive = false, owner } = {}) {
        path = resolve(path)
        let root
        for (const row of [...transient, ...[...sources].flatMap(read => read())]) {
            if ((!exclusive && !row.exclusive) || (owner !== undefined && owner === row.owner)) continue
            const other = resolve(row.path)
            if (overlaps(path, other) || overlaps(root ??= physical(path), physical(other))) return `工作树有写入者：${row.label}，等它结束再试`
        }
        return null
    }
    const guard = {
        observe(read) { sources.add(read); return () => sources.delete(read) },
        conflict,
        begin(path, label, options = {}) {
            const busy = conflict(path, options)
            if (busy) throw new Error(busy)
            const row = { path: resolve(path), label, ...options }
            transient.add(row)
            return () => transient.delete(row)
        },
    }
    byHost.set(host, guard)
    return guard
}
