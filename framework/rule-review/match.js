import { readlinkSync, realpathSync } from 'node:fs'
import { posix, win32 } from 'node:path'

import { normalizePath } from '../core/policy.js'

const MISSING_PATH = new Set(['ENOENT', 'ENOTDIR'])

function usesWindowsPath(target, cwd) {
    return process.platform === 'win32' || /^[a-z]:|^[\\/]{2}[^\\/]/i.test(target)
        || (!posix.isAbsolute(target) && /^[a-z]:|^[\\/]{2}[^\\/]/i.test(cwd))
}

function absolutePath(target, cwd, windows) {
    if (typeof target !== 'string' || !target.trim() || target.includes('\0')) throw new TypeError('规矩文件路径必须是非空路径')
    return windows ? normalizePath(target, cwd) : posix.resolve(cwd, target)
}

function resolveRealTarget(absolute, paths, seen = new Set()) {
    const tail = []
    let cursor = absolute
    for (;;) {
        try {
            return paths.join(realpathSync.native(cursor), ...tail.reverse())
        } catch (error) {
            if (!MISSING_PATH.has(error.code)) throw error
        }

        const parent = paths.dirname(cursor)
        if (parent === cursor) return absolute

        // 若链接指向尚未创建的目标，依然用目标位置匹配，避免把链接名当作待建文件。
        let link
        try {
            link = readlinkSync(cursor)
        } catch (error) {
            if (!MISSING_PATH.has(error.code) && error.code !== 'EINVAL' && error.code !== 'UNKNOWN') throw error
        }
        if (link !== undefined) {
            if (seen.has(cursor)) throw new Error(`无法解析循环链接 ${cursor}`)
            seen.add(cursor)
            return resolveRealTarget(paths.join(paths.resolve(parent, link), ...tail.reverse()), paths, seen)
        }

        tail.push(paths.basename(cursor))
        cursor = parent
    }
}

/** 使用会话目录解析路径，再跟随链接。未创建的部分接回实际父目录。 */
export function canonicalPath(target, cwd) {
    const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
    const windows = usesWindowsPath(target, base)
    const absolute = absolutePath(target, base, windows)
    if (windows !== (process.platform === 'win32')) return absolute
    const real = resolveRealTarget(absolute, windows ? win32 : posix)
    return windows ? normalizePath(real) : real
}

function realPattern(pattern) {
    const star = pattern.indexOf('*')
    if (star === -1) return canonicalPath(pattern)

    // 通配符是配置语法。只有首个通配符前的目录可解析成文件系统路径。
    const slash = pattern.lastIndexOf('/', star)
    const prefix = canonicalPath(pattern.slice(0, slash + 1))
    return `${prefix.endsWith('/') ? prefix : `${prefix}/`}${pattern.slice(slash + 1)}`
}

function globRegExp(pattern) {
    const segments = pattern.split('/').map((segment, index, all) => {
        if (segment === '**') return index === all.length - 1 ? '(?:/[^/]+)+' : '(?:/[^/]+)*'
        const escaped = segment.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*+/g, '[^/]*')
        return index === 0 ? escaped : `/${escaped}`
    })
    return new RegExp(`^${segments.join('')}$`)
}

function patternMatches(pattern) {
    if (!pattern.includes('*')) return path => pattern === path
    const regexp = globRegExp(pattern)
    return path => regexp.test(path)
}

export function createRuleMatcher(rules, root) {
    const configured = rules.flatMap(rule => rule.paths.map(path => {
        const lexical = absolutePath(path, root, usesWindowsPath(path, root))
        return { rule, rawMatch: patternMatches(lexical), realMatch: patternMatches(realPattern(lexical)) }
    }))
    return (path, lexical) => {
        let found = null
        for (const { rule, rawMatch, realMatch } of configured) {
            // 通配段里可能有目录联接。按调用路径和真实路径都核对，返回真实目标。
            if (!rawMatch(lexical) && !rawMatch(path) && !realMatch(path)) continue
            if (rule.exemptSmallDiff === false) return rule
            found ??= rule
        }
        return found
    }
}

const projectInstructionRule = {
    id: 'project-instruction-files',
    audience: '在对应项目仓或其工作树开会话/派活时作为仓级冷启动规矩加载，约束该仓后续工作。',
    exemptSmallDiff: true,
}
const excludedDirectory = /\/(?:node_modules|\.git)\//
const directoryPrefix = path => path.endsWith('/') ? path : path + '/'

function matchesProjectCandidate(candidate, names, roots) {
    if (excludedDirectory.test(candidate)) return false
    const split = candidate.lastIndexOf('/') + 1
    if (!names.has(candidate.slice(split).toLowerCase())) return false
    const dir = candidate.slice(0, split)
    const paths = usesWindowsPath(candidate, '') ? win32 : posix
    const isRoot = dir === paths.parse(candidate).root
    return roots.some(root => {
        const prefix = directoryPrefix(root)
        return dir.startsWith(prefix) || (!isRoot && prefix.startsWith(dir))
    })
}

function matchesProjectInstruction(path, lexical, names, roots) {
    if (excludedDirectory.test(path) || excludedDirectory.test(lexical)) return false
    return matchesProjectCandidate(path, names, roots) || matchesProjectCandidate(lexical, names, roots)
}

/** 评审提示词优先，其次是插件登记的现役模板、静态清单、仓级规矩。 */
export function createMatcher(rules, promptPath, root = process.cwd(), projectInstructionFiles = []) {
    const promptRule = {
        id: 'rule-review-prompt',
        paths: [promptPath],
        audience: '独立 Astra 评审会话开轮时读取现役版本，作为规矩修改的评审依据。',
        exemptSmallDiff: false,
    }
    const prompt = canonicalPath(promptPath, root)
    const configured = createRuleMatcher(rules, root)
    const names = new Set(projectInstructionFiles.map(name => name.toLowerCase()))
    return (target, cwd, { matchDynamic, projectRoots = [] } = {}) => {
        const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
        const lexical = absolutePath(target, base, usesWindowsPath(target, base))
        const path = canonicalPath(lexical)
        if (path === prompt) return { path, rule: promptRule }
        const rule = matchDynamic?.(path, lexical) ?? configured(path, lexical)
        if (rule) return { path, rule }
        return matchesProjectInstruction(path, lexical, names, projectRoots) ? { path, rule: projectInstructionRule } : null
    }
}
