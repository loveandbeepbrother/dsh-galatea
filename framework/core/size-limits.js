import { readFile, readdir, stat } from 'node:fs/promises'
import { join, parse, resolve } from 'node:path'

import { canonicalPath } from '../rule-review/match.js'
import { normalizePath } from './policy.js'

const defaults = {
    'notes.book': [8000, '只留当前未完待办与常驻索引，已结事项和过程记录移出归档'],
    'memory.entry': [4000, '拆成主题单一的短记忆，只留结论与约束，过程经过留经历库'],
    'mind.personality': [2000, '只写稳定人格底线，具体操作规则移入认知或 skill'],
    'mind.cognition': [7000, '合并同类原则、删掉已失效经验，只写当前生效判断'],
    'mind.standing': [9000, '只写跨会话常驻事实，临时状态移便签、项目细节移项目概述'],
    'mind.between': [1000, '保留仍影响下次对话的近况、共同经历和默契，合并重复或已过时的片段'],
    'project.overview': [8000, '只写项目当前现状、关键约定与未完项，改动经过迁入归档文档'],
    'team.agents': [6000, '只写仓库级冷启动硬约束与索引，详细流程下沉规程或 runbook'],
    'team.rules': [8000, '只写现行正式规程与验收门槛，过程讨论和废弃版本移入归档'],
    'team.role.persona': [1000, '只写角色稳定定位与底线，具体流程移规程或认知'],
    'team.role.cognition': [4000, '只写该角色长期职责与现行约束，单次任务上下文放看板或便签'],
    'team.role.standing': [3000, '只写该角色跨任务常驻事实，临时进展移看板或便签'],
    'team.common': [4000, '只写跨团队或本队公共约束，具体流程下沉规程'],
}

const lexicalPath = path => process.platform === 'win32' ? normalizePath(path, process.cwd()) : resolve(path)
const markdown = name => name.toLowerCase().endsWith('.md')
const isUnder = (path, root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)

async function statusOfError(path, error) {
    if (error.code !== 'ENOENT') return 'unreadable'
    if (process.platform === 'win32') {
        // 离线盘符或网络共享也可能报 ENOENT，先确认卷根可访问。
        try {
            await stat(parse(resolve(path)).root)
        } catch {
            return 'unreadable'
        }
    }
    return 'missing'
}

/** 枚举失败时保留目录范围，供巡检区分暂不可读和文件已删除。 */
export async function readSizeLimitDirectory(path) {
    try {
        return { entries: await readdir(path, { withFileTypes: true }) }
    } catch (error) {
        return { entries: [], status: await statusOfError(path, error) }
    }
}

export function createSizeLimits({ limits = {}, teamRules = [] } = {}, { producerSessionOf = () => null } = {}) {
    for (const [id, maxChars] of Object.entries(limits)) {
        if (!Object.hasOwn(defaults, id)) throw new TypeError(`未知文件大小类别 ${id}`)
        if (!Number.isInteger(maxChars) || maxChars <= 0) throw new TypeError(`sizeLimits.limits.${id} 必须是正整数`)
    }
    const categories = new Map(Object.entries(defaults).map(([id, [maxChars, guidance]]) => [
        id, Object.freeze({ id, maxChars: limits[id] ?? maxChars, guidance }),
    ]))
    const scanners = new Map()

    function limitOf(categoryId) {
        const limit = categories.get(categoryId)
        if (limit === undefined) throw new TypeError(`未知文件大小类别 ${categoryId}`)
        return limit
    }

    function checkText(categoryId, text) {
        const { maxChars, guidance } = limitOf(categoryId)
        const chars = Array.from(text).length
        return { exceeded: chars > maxChars, chars, maxChars, guidance }
    }

    function registerScanner(name, scanner) {
        scanners.set(name, scanner)
        return () => {
            if (scanners.get(name) === scanner) scanners.delete(name)
        }
    }

    async function scanTeamRules() {
        const candidates = []
        const unreadableRoots = []
        for (const { team, paths } of teamRules) {
            const ownerSessionId = producerSessionOf(team)
            const add = path => candidates.push({ categoryId: 'team.rules', path, ownerSessionId, ownerLabel: `${team} 制作人` })
            async function walk(directory) {
                const { entries, status } = await readSizeLimitDirectory(directory)
                if (status === 'unreadable') unreadableRoots.push(directory)
                for (const entry of entries) {
                    const path = join(directory, entry.name)
                    if (entry.isDirectory()) await walk(path)
                    else if ((entry.isFile() || entry.isSymbolicLink()) && markdown(entry.name)) add(path)
                }
            }
            for (const configuredPath of paths) {
                const path = resolve(configuredPath.replace(/([\\/])\*\*$/, '$1'))
                let info
                try {
                    info = await stat(path)
                } catch (error) {
                    if (await statusOfError(path, error) === 'unreadable') unreadableRoots.push(path)
                    continue
                }
                if (info.isDirectory()) await walk(path)
                else if (info.isFile() && markdown(path)) add(path)
            }
        }
        return { candidates, unreadableRoots }
    }

    async function scan() {
        const exceeded = []
        const okKeys = new Set()
        const unreadableKeys = new Set()
        const unreadableRoots = new Set()
        const seen = new Set()

        function markUnreadableRoot(path) {
            unreadableRoots.add(lexicalPath(path))
            try {
                unreadableRoots.add(canonicalPath(path))
            } catch {
                // 暂时无法解析链接时仍保留枚举器原路径。
            }
        }

        for (const scanner of [...scanners.values(), scanTeamRules]) {
            const result = await scanner()
            const candidates = Array.isArray(result) ? result : result.candidates
            for (const root of result.unreadableRoots ?? []) markUnreadableRoot(root)
            for (const candidate of candidates) {
                const { categoryId, path, label = path, ownerSessionId = null, ownerLabel, ownerOfText, status } = candidate
                let fileKey
                try {
                    fileKey = canonicalPath(path)
                } catch {
                    unreadableKeys.add(lexicalPath(path))
                    markUnreadableRoot(path)
                    continue
                }
                if (seen.has(fileKey)) continue
                if (status === 'unreadable') {
                    unreadableKeys.add(fileKey)
                    markUnreadableRoot(path)
                    continue
                }
                seen.add(fileKey)
                unreadableKeys.delete(fileKey)
                if (status === 'missing') {
                    okKeys.add(fileKey)
                    continue
                }
                let text
                try {
                    text = await readFile(path, 'utf8')
                } catch (error) {
                    if (await statusOfError(path, error) === 'missing') okKeys.add(fileKey)
                    else {
                        unreadableKeys.add(fileKey)
                        markUnreadableRoot(path)
                        seen.delete(fileKey)
                    }
                    continue
                }
                const { exceeded: over, ...details } = checkText(categoryId, text)
                if (over) {
                    const owner = ownerOfText === undefined ? { ownerSessionId, ownerLabel } : ownerOfText(text)
                    exceeded.push({ fileKey, categoryId, path, label, ...owner, ...details })
                }
                else okKeys.add(fileKey)
            }
        }
        return { exceeded, okKeys, unreadableKeys, unreadableRoots }
    }

    function statusOfUnseen(path, scanResult, fileKey = lexicalPath(path)) {
        const lexical = lexicalPath(path)
        for (const root of scanResult.unreadableRoots) {
            if (isUnder(lexical, root) || isUnder(fileKey, root)) return 'unreadable'
        }
        return 'missing'
    }

    return Object.freeze({ limitOf, checkText, registerScanner, scan, statusOfUnseen })
}
