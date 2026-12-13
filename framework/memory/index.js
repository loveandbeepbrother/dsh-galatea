/**
 * 记忆模块：具体记忆和便签。提供服务 `memory`、`notes`，上下文段 `memory-index`，七个工具。
 *
 * - 便签：一个会话一本，都在同一个目录（配置）下，读和写用 `notes.js` 的同一套解析。中枢、后台思考、外部调用方共用
 *   `hub` 这一本（外部调用方只读时不能写）；项目里的会话一个项目一本，别的会话一个会话一本。中枢能写已有本子和已登记项目的本子，
 *   其余调用方只写自己那本。中枢、后台思考、外部调用方可以读别的本子；别的会话只读自己的。项目会话开头带本项目的本子。
 *
 * - 一条一个文件，在核心内容库的 `memories/` 下（目录是配置），格式和旧的 mind-writes 相同；编号 `mem-<ULID>`。
 *   写入、删除经 `core.content.write`（留痕、用户手改的提交由内容库做）。
 * - 范围照旧写成 `scope: global` 或 `scope: workspace:<项目编号>`，另有 `project:` 存项目标题；
 *   会话属于哪个项目问 `core.sessions.projectOf`。
 * - **谁能写、能查什么**（默认配置）：
 *   中枢写全局和任何项目的，后台思考、外部调用方写全局的，工作会话写自己项目的；没定角色的按工作会话算。
 *   中枢、后台思考、外部调用方查全部（外部调用方按它绑定的中枢算），工作会话查全局加本项目。
 * - **来源**必须有：不传时写调用方。
 * - **检索**：语义加 0.3 倍关键词命中率；没有向量提供方或者调用失败时只按关键词并写明。向量存在本模块的存储域，
 *   按"模型@维度"区分，换了就重算；删记忆时连向量一起删，载入时清掉对不上文件的。
 * - **记忆目录段**：全局的加上这个会话所在项目的，按更新时间倒序，截到上限。变更说明按编号比，
 *   区分新增或修改、删掉了、被挤出目录。缓存按每个文件的修改时间和大小，用户原地改文件也看得到。
 *   文件名不合规、解析不出来的记忆文件报一次。
 *
 * @module @loveandbeepbrother/dsh-galatea/memory
 */

import { describeError } from '../executor/errors.js'
import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { assertNoControlChars, callerLabel } from '../core/content.js'
import { readSizeLimitDirectory } from '../core/size-limits.js'
import { agoText, clockText } from '../core/time.js'
import { applyEdits, describeEditError } from '../core/text-edits.js'
import { cosine, decodeVector, encodeVector } from '../embedder/index.js'
import { NotesError, editNotes, excerpt, literalRanges, parseNotes, snippetAround, textWindow } from './notes.js'
import { MEMORY_ID, NOTE_ID, describeIndexChange, formatMemory, indexFit, indexText, parseMemory, ulid, ulidTime } from './store.js'

export const name = 'mind-framework-memory'
export const inject = ['core', 'storageDomain']
export const SERVICE = 'memory'
export const INDEX_SEGMENT = 'memory-index'
const PROJECT_NOTES_SEGMENT = 'project-notes'
const WRITES = Object.freeze([INDEX_SEGMENT])

/** 中枢那一本。 */
export const HUB_BOOK = 'hub'
const DUTY_BOOK = 'duty'

export const Config = Schema.object({
    memoriesDirectory: Schema.string().default('memories').description('具体记忆的目录（相对内容库）'),
    notesDirectory: Schema.string().default('notes').description('便签的目录（相对内容库），一个会话一本'),
    projectNotesChars: Schema.natural().default(6000).description('项目会话开头所带本项目便签正文的篇幅上限（Unicode 字符），超出时截断并提示检索'),
    indexChars: Schema.natural().default(4000).description('记忆目录的篇幅上限（字）'),
    keywordWeight: Schema.number().default(0.3).description('检索时关键词命中率的权重'),
    minSimilarity: Schema.number().default(0.3).description('没有关键词命中时，语义相似度至少这么高才列出'),
})

export const vectorsDomainSpec = defineDomain({
    name: 'mind_framework_memory_vectors',
    version: 1,
    layout: 'per-record',
    tables: {
        vectors: {
            valueSchema: z.object({ hash: z.string(), model: z.string(), dimensions: z.number(), vector: z.string() }).strict(),
        },
    },
})

export class MemoryError extends Error {
    constructor(message, current) {
        super(current === undefined ? message : `${message}\n\n当前内容：\n${current}`)
        this.code = 'MEMORY'
    }
}

/**
 * 调用方对记忆的权限（默认配置）。
 * @param project - 调用方会话所在的项目（`projectOf` 的结果）。
 * @returns `{ readAll, readable(scope), writable(scope) }`。
 */
export function memoryAccess(who, project, team = null) {
    const own = project === null || project === undefined ? null : `workspace:${project.id}`
    const ownOnly = { readAll: false, readable: scope => scope === 'global' || scope === own, writable: scope => own !== null && scope === own }
    if (who?.kind === 'external') return { readAll: true, readable: () => true, writable: scope => !who.readOnly && scope === 'global' }
    if (who?.kind === 'program') return { readAll: false, readable: scope => scope === 'global', writable: () => false }
    if (who?.kind !== 'session') return { readAll: false, readable: () => false, writable: () => false }
    if (who.role === 'team') {
        const ownTeam = team?.team ? `team:${team.team}` : null
        return { readAll: false, readable: scope => ownTeam !== null && scope === ownTeam, writable: scope => ownTeam !== null && scope === ownTeam }
    }
    switch (who.role) {
        case 'hub': return { readAll: true, readable: () => true, writable: scope => scope === 'global' || /^workspace:\S+$/.test(scope) }
        case 'duty': return { readAll: true, readable: () => true, writable: () => false }
        case 'own-time': return { readAll: false, readable: scope => scope === 'global', writable: scope => scope === 'global' }
        case 'background':
        case 'tidy': return { readAll: true, readable: () => true, writable: scope => scope === 'global' }
        default: return ownOnly
    }
}

const sha256 = text => createHash('sha256').update(text).digest('hex')
const embeddedText = memory => `${memory.title ?? ''}\n${memory.summary ?? ''}\n${memory.body ?? ''}`

export async function apply(ctx, config) {
    const core = ctx.core
    const domain = await ctx.storageDomain.open(vectorsDomainSpec)
    ctx.effect(() => () => domain.close?.(), 'mind-framework-memory: vectors domain')
    const vectors = () => domain.table('vectors')
    const directory = config.memoriesDirectory
    const pathOf = id => `${directory}/${id}.md`
    const reported = new Set()
    const reportOnce = (key, detail) => {
        if (reported.has(key)) return
        reported.add(key)
        core.report(key.split(':')[0], detail)
    }

    /* ------------------------------------------------------------------ 载入 */

    /** 文件名 → `{ mtimeMs, size, memory }`。 */
    const cache = new Map()
    /** 最近一次载入的：编号 → 记忆。 */
    let current = new Map()

    async function load() {
        const root = core.content.root
        if (root === null) throw new MemoryError('核心没有配置内容目录，记忆不可用')
        const full = join(root, directory)
        let names
        try {
            names = await readdir(full)
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error
            names = []
        }
        const next = new Map()
        const seen = new Set()
        for (const fileName of names) {
            if (!fileName.endsWith('.md')) continue
            seen.add(fileName)
            const id = fileName.slice(0, -3)
            if (!MEMORY_ID.test(id)) {
                reportOnce(`memory/bad-file:${fileName}`, { text: `记忆目录里的 ${fileName} 文件名不合规（要是 mem-<ULID>.md），没收进记忆` })
                continue
            }
            const info = await stat(join(full, fileName))
            let entry = cache.get(fileName)
            if (entry === undefined || entry.mtimeMs !== info.mtimeMs || entry.size !== info.size) {
                const bytes = await readFile(join(full, fileName))
                const memory = parseMemory(bytes.toString('utf8'))
                entry = { mtimeMs: info.mtimeMs, size: info.size, memory: { ...memory, id, hash: sha256(bytes) } }
                cache.set(fileName, entry)
            }
            if (!entry.memory.ok) {
                reportOnce(`memory/unparsed:${fileName}:${entry.mtimeMs}`, { text: `记忆 ${fileName} 解析不出文件头，没收进记忆目录和检索` })
                continue
            }
            next.set(id, entry.memory)
        }
        for (const fileName of [...cache.keys()]) if (!seen.has(fileName)) cache.delete(fileName)
        current = next
        return next
    }

    // 载入时清掉对不上文件的向量。
    try {
        const memories = await load()
        for (const [id] of vectors().entries()) if (!memories.has(id)) await vectors().delete(id)
    } catch (error) {
        core.report('memory/load-failed', { text: `记忆载入失败（${describeError(error)}）` })
    }

    /* ------------------------------------------------------------------ 权限 */

    const readerOf = who => ctx.get('ruleReview')?.readerOf(who?.sessionId) ?? who
    const projectOfCaller = who => (who?.kind === 'session' && who.role !== 'own-time' ? core.sessions.projectOf(who.sessionId) : null)
    const accessOf = who => memoryAccess(who, projectOfCaller(who), who?.kind === 'session' && who.role === 'team' ? core.sessions.teamOf(who.sessionId) : null)

    function titleOfProject(id) {
        const own = ctx.get('workspaceRegistry')?.list().find(item => String(item.id) === id)
        return own === undefined ? undefined : String(own.title ?? id)
    }

    /** `global`、`project`（调用方自己的项目）、`workspace:<编号>` → 存进文件的范围。 */
    function resolveScope(scope, who) {
        const project = projectOfCaller(who)
        if ((scope === undefined || scope === '' || scope === null || scope === 'project') && who?.kind === 'session' && who.role === 'team') {
            const team = core.sessions.teamOf(who.sessionId)
            if (team === null) throw new MemoryError('team 会话没有所属 team')
            return `team:${team.team}`
        }
        if (scope === undefined || scope === '' || scope === null) return project === null ? 'global' : `workspace:${project.id}`
        if (scope === 'global') return 'global'
        if (scope === 'project') {
            if (project === null) throw new MemoryError('这个会话不在项目里，没有"本项目"；写全局的用 scope "global"')
            return `workspace:${project.id}`
        }
        if (/^workspace:\S+$/.test(scope) || /^team:[a-z0-9-]+$/.test(scope)) return scope
        throw new MemoryError('scope 只能是 global、project 或 workspace:<项目编号>')
    }

    function requireVisible(id, who) {
        if (!MEMORY_ID.test(String(id ?? ''))) throw new MemoryError('id 应为 mem-<ULID>')
        const memory = current.get(id)
        if (memory === undefined || !accessOf(who).readable(memory.scope ?? 'global')) throw new MemoryError(`没有记忆 ${id}`)
        return memory
    }

    /* ------------------------------------------------------------------ 向量 */

    const vectorModel = embedder => `${embedder.model}@${embedder.dimensions}`

    async function refreshVectors(memories, embedder) {
        const stale = memories.filter((memory) => {
            const stored = vectors().get(memory.id)
            return stored === undefined || stored.hash !== sha256(embeddedText(memory)) || `${stored.model}@${stored.dimensions}` !== vectorModel(embedder)
        })
        if (stale.length === 0) return
        const made = await embedder.embed(stale.map(embeddedText))
        for (const [index, memory] of stale.entries()) {
            await vectors().put(memory.id, { hash: sha256(embeddedText(memory)), model: embedder.model, dimensions: embedder.dimensions, vector: encodeVector(made[index]) })
        }
    }

    /* ------------------------------------------------------------------ 服务 */

    function sizeHint(categoryId, text, label) {
        const { exceeded, chars, maxChars, guidance } = core.sizeLimits.checkText(categoryId, text)
        if (exceeded) return `${label} 已 ${chars} 字，超出上限 ${maxChars} 字；已照样写入。${guidance}`
    }

    async function write(args, who) {
        assertNoControlChars(args.title)
        assertNoControlChars(args.summary)
        assertNoControlChars(args.body)
        if (Array.isArray(args.edits)) for (const edit of args.edits) assertNoControlChars(edit?.new)
        await load()
        const existing = args.id === undefined || args.id === null || args.id === '' ? undefined : requireVisible(String(args.id), who)
        const hasEdits = args.edits !== undefined && args.edits !== null
        const bodyProvided = String(args.body ?? '').trim() !== ''
        let body
        if (existing === undefined) {
            if (hasEdits) throw new MemoryError('新建记忆要交 body，edits 只用于改已有的记忆')
            if (String(args.title ?? '').trim() === '' || String(args.summary ?? '').trim() === '' || !bodyProvided) throw new MemoryError('title、summary、body 都不能为空')
            body = String(args.body ?? '').trim()
        } else if (hasEdits && bodyProvided) {
            throw new MemoryError('body 和 edits 二选一：局部改动用 edits，整条重写才交 body')
        } else if (hasEdits) {
            let applied
            try {
                applied = applyEdits(existing.body, args.edits)
            } catch (error) {
                if (error instanceof TypeError) throw new MemoryError(describeError(error))
                throw error
            }
            if (applied.error !== undefined) {
                throw new MemoryError(`${describeEditError(applied.error)}，这一批一条都没改。基于下面的当前内容重新给 edits`, formatMemory(existing))
            }
            body = applied.text
            if (body === '') throw new MemoryError(`改完的 body 不能是空的，基于下面的当前内容重新给 edits`, formatMemory(existing))
        } else if (bodyProvided) {
            body = String(args.body ?? '').trim()
        } else {
            throw new MemoryError('改已有的记忆要交 body 或 edits')
        }
        if (existing !== undefined && !hasEdits && String(args.baseHash ?? '') !== existing.hash) {
            throw new MemoryError(`记忆 ${existing.id} 在你读取以后已经变了，基于下面的当前内容重新改`, formatMemory(existing))
        }
        // 改已有的记忆：标题、摘要没给或给了空的，保持原来的（以前空的会被拒，不能悄悄写成空标题）。
        const keep = (given, current) => (String(given ?? '').trim() === '' ? current : String(given).trim())
        const title = existing === undefined ? String(args.title ?? '').trim() : keep(args.title, existing.title)
        const summary = existing === undefined ? String(args.summary ?? '').trim() : keep(args.summary, existing.summary)
        const access = accessOf(who)
        const scope = resolveScope(args.scope ?? existing?.scope, who)
        if (!access.writable(scope)) throw new MemoryError(`这个会话不能写范围 ${scope} 的记忆`)
        if (existing !== undefined && !access.writable(existing.scope ?? 'global')) throw new MemoryError(`这个会话不能改范围 ${existing.scope} 的记忆`)
        const sources = (Array.isArray(args.sources) ? args.sources : []).map(String).map(item => item.trim()).filter(item => item !== '')
        const now = new Date().toISOString()
        const id = existing?.id ?? `mem-${ulid()}`
        const project = scope === 'global' ? undefined : (projectOfCaller(who)?.id === scope.slice('workspace:'.length) ? projectOfCaller(who).title : titleOfProject(scope.slice('workspace:'.length)))
        const text = formatMemory({
            title, summary, scope, project, created: existing?.created ?? now, updated: now,
            sources: sources.length > 0 ? sources : [callerLabel(who)], body,
        })
        const sizeNote = sizeHint('memory.entry', text, `记忆 ${id}`)
        const written = await core.content.write([{ path: pathOf(id), text, baseHash: existing?.hash ?? null }], { message: `${existing === undefined ? '新增' : '修改'}记忆：${title}`, by: who })
        ctx.get('search')?.touch?.('memory')
        const memories = await load()
        let note
        const embedder = ctx.get('embedder')
        if (embedder === undefined) note = '没有向量提供方：这条记忆只能按关键词检索到'
        else {
            try {
                await refreshVectors([memories.get(id)].filter(Boolean), embedder)
            } catch (error) {
                note = `向量没算出来（${describeError(error)}），下次检索时再算`
            }
        }
        note = [sizeNote, note].filter(Boolean).join('\n')
        return { id, hash: written.hashes[pathOf(id)] ?? null, commit: written.commit ?? null, ...note === '' ? {} : { note } }
    }

    async function read(id, who) {
        await load()
        const memory = requireVisible(String(id), readerOf(who))
        const { ok: _ok, ...rest } = memory
        return rest
    }

    async function forget(id, { baseHash, reason } = {}, who) {
        await load()
        const memory = requireVisible(String(id), who)
        if (!accessOf(who).writable(memory.scope ?? 'global')) throw new MemoryError(`这个会话不能删范围 ${memory.scope} 的记忆`)
        if (String(baseHash ?? '') !== memory.hash) throw new MemoryError(`记忆 ${memory.id} 在你读取以后已经变了，先重新读`, formatMemory(memory))
        const why = String(reason ?? '').trim()
        const written = await core.content.write([{ path: pathOf(memory.id), text: null, baseHash: memory.hash }], { message: `删除记忆：${memory.title ?? memory.id}${why ? `（${why}）` : ''}`, by: who })
        ctx.get('search')?.touch?.('memory')
        if (vectors().get(memory.id) !== undefined) await vectors().delete(memory.id)
        await load()
        return { id: memory.id, removed: true, commit: written.commit ?? null }
    }

    async function search(query, { limit = 10 } = {}, who) {
        const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
        if (words.length === 0) throw new MemoryError('query 不能为空')
        const count = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 30)
        const access = accessOf(readerOf(who))
        const candidates = [...(await load()).values()].filter(memory => access.readable(memory.scope ?? 'global'))
        let similarity = new Map()
        let note
        const searched = { keyword: true, semantic: 'ok' }
        const embedder = ctx.get('embedder')
        if (embedder === undefined) {
            note = '没有向量提供方，只按关键词检索'
            searched.semantic = 'none'
        } else {
            try {
                await refreshVectors(candidates, embedder)
                const [asked] = await embedder.embed([String(query)])
                similarity = new Map(candidates.map(memory => [memory.id, cosine(asked, decodeVector(vectors().get(memory.id).vector))]))
            } catch (error) {
                note = `语义检索失败（${describeError(error)}），只按关键词检索`
                searched.semantic = 'failed'
                searched.reason = describeError(error)
            }
        }
        const hits = candidates.map((memory) => {
            const haystack = embeddedText(memory).toLowerCase()
            const keywordMatch = words.filter(word => haystack.includes(word)).length / words.length
            const semantic = similarity.get(memory.id)
            return { memory, keywordMatch, similarity: semantic, score: (semantic ?? 0) + config.keywordWeight * keywordMatch }
        }).filter(hit => hit.keywordMatch > 0 || (hit.similarity ?? 0) >= config.minSimilarity)
            .sort((left, right) => right.score - left.score)
            .slice(0, count)
            .map(({ memory, keywordMatch, similarity: semantic }) => ({
                id: memory.id, title: memory.title, summary: memory.summary, scope: memory.scope, project: memory.project, updated: memory.updated,
                ...semantic === undefined ? {} : { similarity: Math.round(semantic * 1000) / 1000 },
                keywordMatch: Math.round(keywordMatch * 1000) / 1000,
            }))
        if (hits.length === 0 && searched.semantic !== 'ok') note = `没搜到不代表没有：${note}`
        return { hits, searched, ...note === undefined ? {} : { note } }
    }

    /** 体检用：最新的一条全局记忆和能搜回它的说法；没有记忆时是 `null`。 */
    async function sample() {
        const newest = [...(await load()).values()].filter(memory => (memory.scope ?? 'global') === 'global')
            .sort((left, right) => String(right.updated).localeCompare(String(left.updated)))[0]
        return newest === undefined ? null : { id: newest.id, query: newest.title }
    }

    /** 给检索底座：每条记忆一行。 */
    async function indexRows() {
        return [...(await load()).values()].map((memory) => {
            const text = embeddedText(memory)
            return {
                ref: memory.id,
                scope: `memory:${memory.scope ?? 'global'}`,
                at: Date.parse(memory.updated) || 0,
                title: memory.title,
                summary: memory.summary,
                hash: sha256(text),
                text,
            }
        })
    }

    /** 这个调用方看得到的范围；`null` 是全部。 */
    async function scopesFor(who) {
        who = readerOf(who)
        const access = accessOf(who)
        if (who?.kind === 'session' && who.role === 'team') {
            const team = core.sessions.teamOf(who.sessionId)
            return team === null ? [] : [`memory:team:${team.team}`]
        }
        if (access.readAll) return null
        const scopes = new Set([...(await load()).values()].map(memory => memory.scope ?? 'global'))
        return [...scopes].filter(scope => access.readable(scope)).map(scope => `memory:${scope}`)
    }

    /** 向量最近的记忆编号（检索底座的向量一路）。 */
    async function nearest(target, { who, limit = 15 } = {}) {
        const access = accessOf(readerOf(who))
        const embedder = ctx.get('embedder')
        const model = embedder === undefined ? null : vectorModel(embedder)
        const scored = []
        for (const memory of (await load()).values()) {
            if (!access.readable(memory.scope ?? 'global')) continue
            const stored = vectors().get(memory.id)
            if (stored === undefined || `${stored.model}@${stored.dimensions}` !== model) continue
            const similarity = cosine(target, decodeVector(stored.vector))
            if (similarity >= config.minSimilarity) scored.push({ id: memory.id, similarity })
        }
        return scored.sort((left, right) => right.similarity - left.similarity).slice(0, limit).map(item => item.id)
    }

    ctx.provide(SERVICE, { write, read, forget, search, sample, indexRows, scopesFor, nearest })

    /* ------------------------------------------------------------------ 便签 */

    const pathOfBook = book => `${config.notesDirectory}/${book}.md`
    const projectBook = projectId => encodeURIComponent(`project-${projectId}`)
    const teamBook = (team, member) => encodeURIComponent(`team-${team}-${member}`)
    const allowNotes = who => who?.kind !== 'session' || who.role !== 'own-time'
    const readsEveryBook = who => who?.kind !== 'session' || ['hub', 'background', 'tidy', 'duty'].includes(who.role)
    /** 调用方自己的那本。不是某个会话调的（外部调用方、程序）算中枢那本。 */
    function ownBook(who) {
        if (!allowNotes(who)) throw new NotesError('INVALID_ARGUMENT', '自己的时间会话不使用便签')
        if (who?.kind === 'session' && who.role === 'duty') return DUTY_BOOK
        if (readsEveryBook(who)) return HUB_BOOK
        if (who.role === 'team') {
            const team = core.sessions.teamOf(who.sessionId)
            if (team === null) throw new NotesError('INVALID_ARGUMENT', '这个 team 会话没有登记所属的 team，用不了便签')
            return teamBook(team.team, team.member)
        }
        const project = core.sessions.projectOf(who.sessionId)
        return project === null ? encodeURIComponent(`session-${who.sessionId}`) : projectBook(project.id)
    }
    /** 这次要看的本子：不写就是自己的；有跨本阅读权限时可指定别的本子。 */
    function bookFor(book, who) {
        const own = ownBook(who)
        const wanted = book === undefined || book === null || book === '' ? own : String(book)
        if (wanted !== own && !readsEveryBook(who)) throw new NotesError('INVALID_ARGUMENT', `这个会话只能看自己的便签（${own}）`)
        if (!/^[^/\\.][^/\\]*$/.test(wanted)) throw new NotesError('INVALID_ARGUMENT', `没有便签本 "${wanted}"`)
        return wanted
    }
    async function listBooks() {
        const entries = await core.content.list(config.notesDirectory)
        const directory = join(core.content.root, config.notesDirectory)
        return entries.map(({ path }) => /^([^/\\]+)\.md$/.exec(relative(directory, join(core.content.root, path)))?.[1]).filter(book => book !== undefined).sort()
    }

    /** 写别的本子只由中枢发起；已有本子可写，新的只认上游登记过的项目。 */
    async function writableBook(book, who) {
        const own = ownBook(who)
        if (book === undefined || book === null || book === '' || book === own) return own
        if (who?.kind !== 'session' || who.role !== 'hub') throw new NotesError('INVALID_ARGUMENT', '只有中枢能写别的本子')
        const wanted = String(book)
        if (!/^[^/\\.][^/\\]*$/.test(wanted)) throw new NotesError('INVALID_ARGUMENT', `没有便签本 "${wanted}"`)
        if ((await listBooks()).includes(wanted)) return wanted
        if (wanted.startsWith('project-')) {
            let projectId
            try {
                projectId = decodeURIComponent(wanted.slice('project-'.length))
            } catch {
                throw new NotesError('INVALID_ARGUMENT', `便签本 "${wanted}" 的项目编号编码无效`)
            }
            if (projectId !== '' && projectBook(projectId) === wanted && ctx.get('workspaceRegistry')?.get(projectId) !== undefined) return wanted
            throw new NotesError('INVALID_ARGUMENT', `项目 "${projectId}" 未登记，不能新建便签本 "${wanted}"；用 assistant_project_list 查看已登记项目`)
        }
        throw new NotesError('INVALID_ARGUMENT', `便签本 "${wanted}" 不存在；只能写已有的本子或已登记项目的本子`)
    }

    const notesCache = new Map()
    /** 每本每行最后一次提交的时刻，按文件版本缓存；有还没提交的行时过一分钟再取（定时 sweep 可能已经提交了）。 */
    const lineTimesCache = new Map()
    async function lineTimesOf(book, fileHash) {
        const cached = lineTimesCache.get(book)
        if (cached?.fileHash === fileHash && (!cached.pending || Date.now() - cached.at < 60_000)) return cached
        const path = pathOfBook(book)
        let times = null
        let reason
        try {
            times = await core.content.lineTimes?.(path) ?? null
            if (times === null) reason = '心智仓里没有这本的提交记录'
        } catch (error) {
            reason = `取提交记录失败（${describeError(error)}）`
        }
        const mtime = await stat(join(core.content.root, path)).then(info => info.mtimeMs).catch(() => undefined)
        const entry = { fileHash, times, mtime, reason, pending: times?.includes(null) ?? false, at: Date.now() }
        lineTimesCache.set(book, entry)
        return entry
    }

    /**
     * 一条便签的时间：`created` 从编号（ULID）里解出来；`updated` 是它那几行里最晚的一次提交。
     * 有还没提交的行时取文件修改时间并写明；取不到写“未知”和原因。
     */
    function noteTimes(note, lines) {
        const created = ulidTime(note.id.slice('note-'.length))
        const out = Number.isFinite(created) ? { created: clockText(created, core.timezone) } : {}
        const unknown = reason => ({ ...out, updated: '未知', updatedNote: reason })
        if (lines.times === null) return unknown(lines.reason ?? '取不到提交记录')
        const own = lines.times.slice(note.headingLine - 1, note.bodyEndLine)
        if (own.length === 0) return unknown('提交记录里没有这几行')
        if (own.includes(null)) {
            if (lines.mtime === undefined) return unknown('这条有还没提交进心智仓的改动，文件修改时间也取不到')
            return { ...out, updated: clockText(lines.mtime, core.timezone), updatedAgo: agoText(lines.mtime), updatedNote: '这条有还没提交进心智仓的改动，时间取文件修改时间（可能比这条实际改的晚）' }
        }
        const latest = Math.max(...own)
        return { ...out, updated: clockText(latest, core.timezone), updatedAgo: agoText(latest) }
    }
    /** 这一本现在的样子：`{ fileHash, text, notes }`；文件不存在时是空的。 */
    async function currentNotes(book) {
        const path = pathOfBook(book)
        const stored = await core.content.read(path)
        const text = stored?.text ?? ''
        const fileHash = stored?.hash ?? null
        if (notesCache.get(book)?.fileHash !== fileHash || !notesCache.has(book)) {
            notesCache.set(book, { fileHash, text, notes: parseNotes(text, { label: `${path} ` }).notes })
        }
        return notesCache.get(book)
    }

    const clamp = (value, min, max, fallback) => {
        if (value === undefined || value === null) return fallback
        const number = Math.trunc(Number(value))
        return Number.isFinite(number) ? Math.min(Math.max(number, min), max) : fallback
    }

    async function notesSearch(query, { limit, book } = {}, who) {
        who = readerOf(who)
        const literal = String(query ?? '').trim()
        if (literal === '') throw new NotesError('INVALID_ARGUMENT', 'query 不能为空')
        const target = bookFor(book, who)
        const parsed = await currentNotes(target)
        const words = [...new Set(literal.split(/\s+/))]
        const items = []
        const lines = await lineTimesOf(target, parsed.fileHash)
        for (const note of parsed.notes) {
            const hits = words.map(word => ({ id: literalRanges(note.id, word), body: literalRanges(note.text, word) }))
            const wordsMatched = hits.filter(ranges => ranges.id.length + ranges.body.length > 0).length
            if (wordsMatched === 0) continue
            const matchCount = hits.reduce((sum, ranges) => sum + ranges.id.length + ranges.body.length, 0)
            const hit = hits.flatMap(ranges => ranges.body).sort((left, right) => left.index - right.index)[0]
            items.push({
                noteId: note.id,
                headingLine: note.headingLine,
                startLine: note.startLine,
                endLine: note.bodyEndLine,
                hitLine: hit === undefined ? note.headingLine : note.startLine + note.text.slice(0, hit.index).split('\n').length - 1,
                matchCount,
                wordsMatched,
                snippet: hit === undefined ? excerpt(note.text) : snippetAround(note.text, hit.index, hit.length),
                ...noteTimes(note, lines),
            })
        }
        items.sort((left, right) => right.wordsMatched - left.wordsMatched || right.matchCount - left.matchCount || left.headingLine - right.headingLine)
        return {
            book: target,
            path: pathOfBook(target),
            fileHash: parsed.fileHash,
            query: literal,
            items: items.slice(0, clamp(limit, 1, 20, 10)),
            searched: { keyword: true, semantic: 'none' },
            ...items.length === 0 ? { note: `没搜到不代表没有：便签 ${target} 只按字面搜，换个说法，或者去搜记忆和经历` } : {},
            ...readsEveryBook(who) ? { books: await listBooks() } : {},
        }
    }

    async function notesRead(noteId, { fileHash, offset, maxCharacters, book } = {}, who) {
        const target = bookFor(book, readerOf(who))
        const parsed = await currentNotes(target)
        if (parsed.fileHash !== fileHash) throw new NotesError('REFERENCE_ERROR', `${pathOfBook(target)} 的当前版本 ${parsed.fileHash} 和引用的版本 ${fileHash} 不同；请重新搜索`)
        const note = parsed.notes.find(entry => entry.id === noteId)
        if (note === undefined) throw new NotesError('REFERENCE_ERROR', `当前版本里没有便签 "${noteId}"；请重新搜索`)
        return {
            book: target,
            path: pathOfBook(target),
            fileHash: parsed.fileHash,
            noteId: note.id,
            headingLine: note.headingLine,
            startLine: note.startLine,
            endLine: note.bodyEndLine,
            ...noteTimes(note, await lineTimesOf(target, parsed.fileHash)),
            ...textWindow(note.text, clamp(offset, 0, Number.MAX_SAFE_INTEGER, 0), clamp(maxCharacters, 1, 32_000, 12_000)),
        }
    }

    async function notesEdit(action, { noteId, body, fileHash, edits } = {}, who, target) {
        if (!['add', 'update', 'remove', 'edit'].includes(action)) throw new NotesError('INVALID_ARGUMENT', 'action 只能是 add、update、remove 或 edit')
        assertNoControlChars(body)
        if (Array.isArray(edits)) for (const edit of edits) assertNoControlChars(edit?.new)
        if ((action === 'add' || action === 'update') && String(body ?? '').trim() === '') throw new NotesError('INVALID_ARGUMENT', 'body 不能为空')
        const book = target ?? ownBook(who)
        const path = pathOfBook(book)
        const parsed = await currentNotes(book)
        // add 不要调用方给版本（照旧）；内容库按这里读到的哈希写，读和写之间被别人改了照样会拒。edit 只认这一条，不要求整本版本一致。
        if ((action === 'update' || action === 'remove') && parsed.fileHash !== fileHash) throw new NotesError('REFERENCE_ERROR', `${path} 在你读取以后已经变了；请重新搜索`)
        const id = action === 'add' ? `note-${ulid()}` : String(noteId ?? '')
        if (action !== 'add' && !NOTE_ID.test(id)) throw new NotesError('INVALID_ARGUMENT', 'noteId 应为 note-<ULID>')
        let text
        if (action === 'edit') {
            const note = parsed.notes.find(entry => entry.id === id)
            if (note === undefined) throw new NotesError('NOTE_MISSING', `便签里没有 ${id}`)
            let applied
            try {
                applied = applyEdits(note.text, edits)
            } catch (error) {
                if (error instanceof TypeError) throw new NotesError('INVALID_ARGUMENT', describeError(error))
                throw error
            }
            if (applied.error !== undefined) {
                throw new NotesError('REFERENCE_ERROR', `${describeEditError(applied.error)}；便签本 ${path} 当前版本是 ${parsed.fileHash}，这条便签 ${id} 的当前正文：\n${note.text}`)
            }
            text = editNotes(parsed.text, { action: 'update', noteId: id, body: applied.text })
        } else {
            text = editNotes(parsed.text, { action, noteId: id, body })
        }
        const note = sizeHint('notes.book', text, `便签 ${book}`)
        const label = { add: '新增', update: '修改', remove: '删除', edit: '修改' }[action]
        const written = await core.content.write([{ path, text, baseHash: parsed.fileHash }], { message: `${label}便签 ${id}`, by: who })
        ctx.get('search')?.touch?.('notes')
        return { noteId: id, book, fileHash: written.hashes[path] ?? null, commit: written.commit ?? null, ...note === undefined ? {} : { note } }
    }

    function noteOwner(book) {
        const unknown = { ownerSessionId: null, ownerLabel: `便签本 ${book} 的所属会话` }
        if (book === HUB_BOOK) return { ownerSessionId: core.sessions.hub(), ownerLabel: '中枢' }
        if (book === DUTY_BOOK) return { ownerSessionId: core.sessions.duty(), ownerLabel: '值班' }
        let decoded
        try {
            decoded = decodeURIComponent(book)
        } catch {
            return unknown
        }
        if (encodeURIComponent(decoded) !== book) return unknown
        if (decoded.startsWith('session-')) {
            const id = decoded.slice('session-'.length)
            return id === '' ? unknown : { ownerSessionId: id, ownerLabel: `会话 ${id}` }
        }
        if (decoded.startsWith('project-')) {
            const id = decoded.slice('project-'.length)
            const registry = ctx.get('workspaceRegistry')
            const archived = new Set((registry?.archivedSessionIds ?? []).map(String))
            const sessionIds = registry?.get(id)?.sessionIds ?? []
            const ownerSessionId = sessionIds.map(String).find(sessionId => !archived.has(sessionId)
                && core.sessions.roleOf(sessionId) === 'worker' && core.sessions.labelOf(sessionId) === '项目会话') ?? null
            return { ownerSessionId, ownerLabel: `项目 ${id} 的长期项目会话` }
        }
        if (!decoded.startsWith('team-')) return unknown
        const teamService = ctx.get('team')
        if (typeof teamService?.memberSessionOf !== 'function') return unknown
        const suffix = decoded.slice('team-'.length)
        let owner = null
        // 队名和成员名都可能含连字符，逐一核对已登记的成员会话。
        for (let split = suffix.indexOf('-'); split !== -1; split = suffix.indexOf('-', split + 1)) {
            const team = suffix.slice(0, split)
            const member = suffix.slice(split + 1)
            if (team === '' || member === '') continue
            const ownerSessionId = teamService.memberSessionOf(team, member)
            if (ownerSessionId === null) continue
            if (owner !== null) return unknown
            owner = { ownerSessionId, ownerLabel: `${team} 的 ${member}` }
        }
        return owner ?? unknown
    }

    function memoryOwner(text) {
        const unknown = { ownerSessionId: null, ownerLabel: '记忆所属会话' }
        const memory = parseMemory(text)
        if (!memory.ok) return unknown
        const scope = memory.scope ?? 'global'
        if (scope === 'global') return { ownerSessionId: core.sessions.hub(), ownerLabel: '中枢' }
        const team = /^team:([a-z0-9-]+)$/.exec(scope)?.[1]
        if (team === undefined) return unknown
        const ownerSessionId = ctx.get('team')?.producerSessionOf?.(team) ?? null
        return { ownerSessionId, ownerLabel: `${team} 制作人` }
    }

    ctx.effect(() => core.sizeLimits.registerScanner('memory', async () => {
        const root = core.content.root
        const candidates = []
        const unreadableRoots = []
        if (root === null) return { candidates, unreadableRoots }
        const notesRoot = join(root, config.notesDirectory)
        const memoriesRoot = join(root, directory)
        const notes = await readSizeLimitDirectory(notesRoot)
        const memories = await readSizeLimitDirectory(memoriesRoot)
        if (notes.status === 'unreadable') unreadableRoots.push(notesRoot)
        if (memories.status === 'unreadable') unreadableRoots.push(memoriesRoot)
        for (const entry of notes.entries) {
            if (!entry.isFile() || !entry.name.endsWith('.md')) continue
            const book = entry.name.slice(0, -3)
            candidates.push({ categoryId: 'notes.book', path: join(notesRoot, entry.name), label: `便签 ${book}`, ...noteOwner(book) })
        }
        for (const entry of memories.entries) {
            if (!entry.isFile() || !entry.name.endsWith('.md')) continue
            const path = join(memoriesRoot, entry.name)
            const id = entry.name.slice(0, -3)
            candidates.push({ categoryId: 'memory.entry', path, label: `记忆 ${id}`, ownerOfText: memoryOwner })
        }
        return { candidates, unreadableRoots }
    }), 'mind-framework-memory: size limit scanner')

    ctx.provide('notes', {
        search: notesSearch,
        read: notesRead,
        books: listBooks,
        projectBook,
        /** 体检用：这一本里的第一条便签；空的时候是 `null`。 */
        /** 给检索底座：每本的每条便签一行。 */
        indexRows: async () => {
            const rows = []
            for (const book of await listBooks()) {
                const parsed = await currentNotes(book)
                const lines = await lineTimesOf(book, parsed.fileHash)
                for (const note of parsed.notes) {
                    rows.push({
                        ref: `${book}/${note.id}`,
                        scope: `notes:${book}`,
                        title: Array.from(note.text.trim().split(/\r?\n/)[0] ?? '').slice(0, 40).join(''),
                        hash: sha256(note.text),
                        text: note.text,
                        book,
                        noteId: note.id,
                        fileHash: parsed.fileHash,
                        // 给检索结果显示的时间；不进 hash：只是提交了、正文没变的不算改了这条。
                        times: noteTimes(note, lines),
                    })
                }
            }
            return rows
        },
        /** 这个调用方看得到的本子；`null` 是全部。 */
        scopesFor(who) {
            who = readerOf(who)
            if (!allowNotes(who)) return []
            return readsEveryBook(who) ? null : [`notes:${ownBook(who)}`]
        },
        sample: async (book = HUB_BOOK) => {
            const first = (await currentNotes(book)).notes[0]
            if (first === undefined) return null
            // 用正文去搜（第一行去掉 Markdown 记号，取前 30 字）：拿编号搜编号只证明工具活着。
            const line = first.text.split(/\r?\n/).map(text => text.replace(/[*_`#>\[\]]/g, '').trim()).find(Boolean) ?? ''
            return { id: first.id, query: Array.from(line).slice(0, 30).join('') || first.id }
        },
        add: (body, who) => notesEdit('add', { body }, who),
        update: (noteId, body, fileHash, who) => notesEdit('update', { noteId, body, fileHash }, who),
        remove: (noteId, fileHash, who) => notesEdit('remove', { noteId, fileHash }, who),
    })

    /* ------------------------------------------------------------------ 段 */

    core.segment({
        name: PROJECT_NOTES_SEGMENT,
        order: 9390,
        audience: 'opening',
        nativeTarget: 'context',
        onChange: 'notice',
        noticeText: '本项目的便签本已由别处更新，需要时用 assistant_notes_search 看最新。',
        text: async ({ sessionId, role }) => {
            if (ctx.get('ruleReview')?.isReviewer(sessionId)) return ''
            const who = { kind: 'session', sessionId, role }
            if (!allowNotes(who)) return ''
            const book = ownBook(who)
            if (!book.startsWith('project-')) return ''
            const parsed = await currentNotes(book)
            if (parsed.text.trim() === '' || parsed.notes.length === 0) return ''
            const characters = Array.from(parsed.text)
            const body = characters.slice(0, config.projectNotesChars).join('')
            const remaining = characters.length - config.projectNotesChars
            const notice = remaining > 0 ? `\n（还有 ${remaining} 字没放进来，用 assistant_notes_search 看全；全本版本 ${sha256(parsed.text).slice(0, 8)}。）` : ''
            return `这是本项目的便签本（${book}），待办、进度、等用户定的事记在这里。\n${body}${notice}`
        },
    })

    core.segment({
        name: INDEX_SEGMENT,
        order: 9400,
        audience: 'opening',
        nativeTarget: 'context',
        text: async ({ sessionId, role }) => {
            if (ctx.get('ruleReview')?.isReviewer(sessionId)) return ''
            // team 角色只列自己 team 的记忆，不列全局的（全局里有中枢的事）。
            const team = core.sessions.teamOf(sessionId)
            if (team !== null) {
                const teamScope = `team:${team.team}`
                return indexText([...(await load()).values()].filter(memory => memory.scope === teamScope), config.indexChars)
            }
            const project = projectOfCaller({ kind: 'session', sessionId, role })
            const own = project === null ? null : `workspace:${project.id}`
            const memories = [...(await load()).values()].filter(memory => (memory.scope ?? 'global') === 'global' || memory.scope === own)
            return indexText(memories, config.indexChars)
        },
        onChange: (previous, next) => describeIndexChange(previous, next, id => current.has(id)),
    })

    /* ------------------------------------------------------------------ 工具 */

    const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
    const tool = ({ execute, ...definition }, meta) => core.tool(defineTool({
        ...definition,
        output,
        execute: async (args, exec) => JSON.stringify(await execute(args ?? {}, core.caller(exec)), null, 1),
    }), meta)
    const canWriteSomewhere = (who) => {
        const access = accessOf(who)
        const project = projectOfCaller(who)
        const team = who?.kind === 'session' && who.role === 'team' ? core.sessions.teamOf(who.sessionId) : null
        return access.writable('global') || (project !== null && access.writable(`workspace:${project.id}`)) || (team !== null && access.writable(`team:${team.team}`))
    }

    /** 存的 ISO 时刻换成给模型看的（核心的时区、带偏移），另给离现在多久；认不出的原样。 */
    const shownTimes = (record) => {
        const out = { ...record }
        for (const field of ['created', 'updated']) {
            const ms = Date.parse(record?.[field])
            if (!Number.isFinite(ms)) continue
            out[field] = clockText(ms, core.timezone)
            out[`${field}Ago`] = agoText(ms)
        }
        return out
    }

    const noteUsage = (who, source, refs, kind) => ctx.get('experience')?.noteUsage?.(who, source, refs, kind)

    /** 写完以后目录还列得全吗：中枢那份（全局记忆）列不全时，写明有几条不再列出。不静默截断。 */
    async function indexReminder() {
        const memories = [...(await load()).values()].filter(memory => (memory.scope ?? 'global') === 'global')
        const { lines, total } = indexFit(memories, config.indexChars)
        if (lines.length >= total) return undefined
        return `记忆目录到了上限 ${config.indexChars} 字，只列得下最近更新的 ${lines.length} 条，较早的 ${total - lines.length} 条不再列出（还能搜到）；整理时合并或删掉过时的`
    }

    tool({
        name: 'assistant_memory_write',
        description: 'Save a specific memory: a concrete past fact worth recalling later, with where it came from (who said it in which conversation). scope "global" is visible in every session; "project" only in sessions of the current project (default inside a project). To change an existing memory locally, pass id and edits (baseHash optional; title and summary keep their values unless given); pass body only to rewrite it (baseHash required). Every session lists the titles and summaries of the memories in its scope.',
        parameters: {
            title: { type: 'string', description: 'Short title.' },
            summary: { type: 'string', description: 'One-line gist shown in the memory index.' },
            body: { type: 'string', description: 'The memory itself.' },
            // 上游不许同名工具按调用方各登记一份，说明只能所有人看到同一句。
            scope: { type: 'string', description: '"global" or "project" (the current project). The hub session is not in any project: to write a memory of a specific project it uses "workspace:<project id>", with the id from assistant_project_list.' },
            sources: { type: 'array', items: { type: 'string' }, description: 'Where it came from, e.g. "session <id> seq <n>" or a file path; defaults to the calling session.' },
            id: { type: 'string', description: 'Existing memory id to revise.' },
            baseHash: { type: 'string', description: 'hash from assistant_memory_read; required when rewriting body of an existing memory, optional with edits.' },
            edits: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { old: { type: 'string', required: true }, new: { type: 'string', required: true } } }, description: 'Local changes to an existing memory: each old must appear exactly once in the current body.' },
        },
        execute: async (args, who) => {
            const written = await write(args, who)
            const reminder = await indexReminder()
            return reminder === undefined ? written : { ...written, note: [written.note, reminder].filter(Boolean).join('；') }
        },
    }, { effect: 'write', writesSegments: WRITES, team: true, allow: canWriteSomewhere })
    tool({
        name: 'assistant_memory_search',
        description: 'Search specific memories by meaning (semantic embedding) and keywords within what this session may see; each item reports its similarity and keyword match rate.',
        parameters: {
            query: { type: 'string', required: true, description: 'What to look for.' },
            limit: { type: 'integer', description: '1-30, default 10.' },
        },
        execute: async (args, who) => {
            const found = await search(args.query, { limit: args.limit }, who)
            noteUsage(who, 'memory', found.hits.map(hit => hit.id), 'shown')
            return { ...found, hits: found.hits.map(shownTimes) }
        },
    }, { effect: 'read', team: true })
    tool({
        name: 'assistant_memory_read',
        description: 'Read one specific memory in full with its sources and version hash.',
        parameters: { id: { type: 'string', required: true, description: 'Memory id.' } },
        execute: async (args, who) => {
            const memory = shownTimes(await read(args.id, who))
            noteUsage(who, 'memory', [memory.id], 'opened')
            return memory
        },
    }, { effect: 'read', team: true })
    tool({
        name: 'assistant_notes_search',
        description: 'Search your notes book literally (case-insensitive, short Chinese terms work; words separated by spaces match separately, notes with more of them first). The hub and background reflection share the hub book, duty uses the duty book, and each project has its own book. The hub, duty, background reflection, tidying sessions and outside callers can search another book with book, and the result lists the books. Returns the current file version hash plus note ids and line numbers for assistant_notes_read and assistant_note_write.',
        parameters: {
            query: { type: 'string', required: true, description: 'Literal text to find.' },
            limit: { type: 'integer', description: '1-20, default 10.' },
            book: { type: 'string', description: 'Another book to search; default is your own.' },
        },
        execute: async (args, who) => {
            const found = await notesSearch(args.query, { limit: args.limit, book: args.book }, who)
            noteUsage(who, 'notes', found.items.map(item => `${found.book}/${item.noteId}`), 'shown')
            return found
        },
    }, { effect: 'read', team: true, allow: allowNotes })
    tool({
        name: 'assistant_notes_read',
        description: 'Read one note from the file version returned by assistant_notes_search. A changed file fails with REFERENCE_ERROR; search again then.',
        parameters: {
            noteId: { type: 'string', required: true, description: 'note id: "note-" plus a 26-character ULID.' },
            fileHash: { type: 'string', required: true, description: 'fileHash from assistant_notes_search.' },
            offset: { type: 'integer', description: 'Unicode code point offset, default 0.' },
            maxCharacters: { type: 'integer', description: '1-32000, default 12000.' },
            book: { type: 'string', description: 'The book from assistant_notes_search; default is your own.' },
        },
        execute: async (args, who) => {
            const note = await notesRead(String(args.noteId ?? ''), { fileHash: args.fileHash, offset: args.offset, maxCharacters: args.maxCharacters, book: args.book }, who)
            noteUsage(who, 'notes', [`${note.book}/${note.noteId}`], 'opened')
            return note
        },
    }, { effect: 'read', team: true, allow: allowNotes })
    tool({
        name: 'assistant_note_write',
        description: 'Add, update, remove or edit one note in your own book (recent leads and to-dos). A project\'s progress belongs in the project\'s book, and the hub keeps only a pointer to it. The hub can use book to write a project\'s book, named "project-" plus the URI-encoded project id from assistant_project_list, to keep project matters in that project\'s own book; other callers can only write their own book. update and remove need the fileHash from assistant_notes_search. To change one note locally, use action "edit" with noteId and edits (fileHash optional); "update" replaces the whole note body. The body must not contain level-1 or level-2 headings, and code fences must be closed.',
        parameters: {
            action: { type: 'string', required: true, description: '"add", "update", "remove" or "edit".' },
            noteId: { type: 'string', description: 'note id for update/remove/edit.' },
            body: { type: 'string', description: 'Note text for add/update.' },
            book: { type: 'string', description: 'Target book; defaults to your own. Only the hub can write another book: an existing book, or "project-" plus the URI-encoded id of a registered project from assistant_project_list.' },
            fileHash: { type: 'string', description: 'fileHash from assistant_notes_search, for update/remove.' },
            edits: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { old: { type: 'string', required: true }, new: { type: 'string', required: true } } }, description: 'Local changes to one note: each old must appear exactly once in that note\'s current body.' },
        },
        execute: async (args, who) => notesEdit(String(args.action ?? ''), args, who, args.book === undefined ? undefined : await writableBook(args.book, who)),
    }, { effect: 'write', alwaysLoad: true, writesSegments: [PROJECT_NOTES_SEGMENT], team: true, allow: allowNotes })
    tool({
        name: 'assistant_memory_forget',
        description: 'Delete a specific memory that is wrong or no longer worth keeping. The deletion stays in the history.',
        parameters: {
            id: { type: 'string', required: true, description: 'Memory id.' },
            baseHash: { type: 'string', required: true, description: 'hash from assistant_memory_read.' },
            reason: { type: 'string', description: 'Why it is removed.' },
        },
        execute: (args, who) => forget(args.id, { baseHash: args.baseHash, reason: args.reason }, who),
    }, { effect: 'write', destructive: true, writesSegments: WRITES, team: true, allow: canWriteSomewhere })
}
