import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, sep } from 'node:path'
import { assertNoControlChars, hashOf } from '../core/content.js'
import { applyEdits, describeEditError } from '../core/text-edits.js'
import { describeError } from '../executor/errors.js'
import { diffOf } from './diff.js'
import { fileTarget, manualGate, simulate } from './file-tools.js'
import { canonicalPath, createMatcher, createRuleMatcher } from './match.js'
import { collectQuotes, formatQuotes } from './quotes.js'
import { makeReviewer, proposalText, reviewSystem } from './reviewer.js'
import { openReviewStore, verdictSchema } from './store.js'

export const name = 'mind-framework-rule-review'
export const inject = ['core', 'storageDomain', 'tools', 'agents', 'systemPrompt']
export const Config = Schema.object({
    enabled: Schema.boolean().default(false),
    promptFile: Schema.string().default('rule-review-prompt.md'),
    smallDiffMaxChars: Schema.natural().default(30),
    projectInstructionFiles: Schema.array(Schema.string()).default(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']),
    projectInstructionRoots: Schema.array(Schema.string()).default([]),
    reviewer: Schema.object({
        preset: Schema.string().default('rule-review'),
        provider: Schema.string().default('openai-codex'),
        model: Schema.string().default('gpt-6.3-astra'),
        timeoutMinutes: Schema.number().min(0.001).default(15),
    }).default({}),
    rules: Schema.array(Schema.object({
        id: Schema.string().required(), paths: Schema.array(Schema.string()).required(),
        audience: Schema.string().required(), exemptSmallDiff: Schema.boolean().default(true),
    })).default([]),
})

const WAIT = 'rule-review'
const VERDICT = 'rule_review_verdict'
const SUBMIT = 'assistant_rule_review_submit'
const REPLY = 'assistant_rule_review_reply'
const APPLY = 'assistant_rule_review_apply'
const ESCALATE = 'assistant_rule_review_escalate'
const ANSWERABLE = ['rejected', 'need_info', 'failed']
const SPEAKER = { kind: 'program', plugin: name }
const MANUAL = '受保护的规矩文件请使用标准写工具或 ' + SUBMIT + ' 提交。'
const SUBAGENT_DENY = '子代理不能修改受保护的规矩文件，请由主会话提交。'
const refOf = (row, round = row.round) => row.reviewId + ':r' + round
const canWrite = who => who?.kind === 'session' || (who?.kind === 'external' && !who.readOnly)
const sameWriter = (a, b) => a.kind === b.kind && (a.kind === 'session' ? a.sessionId === b.sessionId : a.name === b.name)

function registerProvider(providers, id, provider) {
    const entry = { provider }
    providers.set(id, entry)
    return () => {
        if (providers.get(id) === entry) providers.delete(id)
    }
}

function contentRelative(root, path) {
    const rel = relative(root, path)
    return !rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ? null : rel.split(sep).join('/')
}

const describeBatch = batch => ({
    reviewId: batch.reviewId, proposalDigest: batch.currentDigest, changedChars: batch.changedChars, status: 'reviewing',
})
const waiting = result => '已拦下直接写入。评审单 ' + result.reviewId + ' 正在独立评审，结束后会唤醒本会话并告知下一步。'

async function beforeTimeout(work, signal) {
    const { promise, reject } = Promise.withResolvers()
    const abort = () => reject(signal.reason)
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([work(), promise]) }
    finally { signal.removeEventListener('abort', abort) }
}

export async function apply(ctx, config) {
    if (!config.enabled) return
    const core = ctx.core
    const content = core.content
    const root = canonicalPath(content.root)
    const promptPath = canonicalPath(config.promptFile, root)
    const match = createMatcher(config.rules, promptPath, root, config.projectInstructionFiles)
    const ruleProviders = new Map(), rootProviders = new Map()
    const safeCanonical = path => {
        if (typeof path !== 'string' || path === '') return null
        try { return canonicalPath(path, root) }
        catch { return null }
    }
    const configuredRoots = config.projectInstructionRoots.map(safeCanonical).filter(Boolean)
    let workspaceRoots = []

    function applyWorkspaceRecords(records) {
        if (!Array.isArray(records)) return
        workspaceRoots = records.map(item => safeCanonical(item?.path ?? item?.record?.path)).filter(Boolean)
    }

    async function refreshWorkspaceRoots() {
        try {
            const raw = ctx.get('workspaceRegistry')?.list?.()
            const records = raw && typeof raw.then === 'function' ? await raw : raw
            applyWorkspaceRecords(records)
        } catch {
            // 登记表暂时读不到时继续使用上次成功的快照。
        }
    }

    function refreshWorkspaceRootsSync() {
        try {
            const raw = ctx.get('workspaceRegistry')?.list?.()
            if (Array.isArray(raw)) applyWorkspaceRecords(raw)
        } catch {
            // 登记表暂时读不到时继续使用上次成功的快照。
        }
    }

    function currentProtection() {
        const dynamicRules = []
        for (const { provider } of ruleProviders.values()) {
            try { dynamicRules.push(...provider()) } catch {}
        }
        const providedRoots = []
        for (const { provider } of rootProviders.values()) {
            try {
                for (const path of provider()) {
                    const resolved = safeCanonical(path)
                    if (resolved) providedRoots.push(resolved)
                }
            } catch {}
        }
        return {
            dynamicRules,
            projectRoots: [...new Set([...configuredRoots, ...workspaceRoots, ...providedRoots])],
        }
    }

    function currentMatcher() {
        const { dynamicRules, projectRoots } = currentProtection()
        const protection = { projectRoots, matchDynamic: createRuleMatcher(dynamicRules, root) }
        return (target, cwd) => match(target, cwd, protection)
    }
    const store = await openReviewStore(ctx)
    ctx.effect(() => () => store.close?.(), 'mind-framework-rule-review: store')
    const reviews = store.table('reviews'), watermarks = store.table('watermarks'), candidates = store.table('candidates')
    const reviewer = makeReviewer(ctx, config.reviewer)
    const token = Symbol('rule-review candidate')
    const activeRounds = new Map(), starts = new Map(), operations = new Map()
    const reviewerIds = new Map([...reviews.entries()].map(([, row]) => [row.reviewerSessionId, row.reviewId]))
    let writes = Promise.resolve()
    const put = row => reviews.put(row.reviewId, row)
    const mind = () => ctx.get('mind')
    const writerId = who => who.kind === 'session' ? who.sessionId : core.external.list().find(x => x.name === who.name)?.sessionId
    const whoFor = sessionId => ({ kind: 'session', sessionId: String(sessionId), role: core.sessions.roleOf(sessionId) })
    const own = who => who.kind === 'session' ? whoFor(who.sessionId) : { kind: 'external', name: who.name, readOnly: false }
    const writable = who => canWrite(who) && !reviewerIds.has(who.sessionId)
    const report = (row, suffix, text) => core.report('rule-review/' + suffix, { sessionId: row.writerSessionId, text, data: { reviewId: row.reviewId, round: row.round } })

    function operate(reviewId, work) {
        const pending = (operations.get(reviewId) ?? Promise.resolve()).catch(() => {}).then(work)
        operations.set(reviewId, pending)
        return pending.finally(() => {
            if (operations.get(reviewId) === pending) operations.delete(reviewId)
        })
    }

    async function read(path, contentPath) {
        if (contentPath !== null) return await content.read(contentPath) ?? { hash: null, text: '' }
        try {
            const bytes = await readFile(path)
            return { hash: hashOf(bytes), text: bytes.toString('utf8') }
        } catch (error) {
            if (error.code === 'ENOENT') return { hash: null, text: '' }
            throw error
        }
    }

    function part(hit, base, afterText, stable) {
        assertNoControlChars(afterText)
        return {
            path: hit.path, contentPath: contentRelative(root, hit.path), baseHash: base.hash, afterHash: hashOf(afterText),
            beforeText: base.text, afterText, audience: hit.rule.audience, stable,
            ...diffOf(base.text, afterText, hit.path), exempt: hit.rule.exemptSmallDiff !== false,
        }
    }

    function batchOf(parts, summary) {
        if (!parts.length || new Set(parts.map(file => file.path)).size !== parts.length) throw new Error('请提交非空批次，每个目标只提交一次。')
        const changedChars = parts.reduce((total, file) => total + file.changedChars, 0)
        const exempt = changedChars <= config.smallDiffMaxChars && parts.every(file => file.exempt)
        const files = parts.map(({ changedChars: count, exempt: small, ...file }) => file)
        const identities = files.map(file => [file.path, file.baseHash, file.afterHash, file.stable])
            .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
        return { files, changedChars, exempt, summary, currentDigest: hashOf(JSON.stringify(identities)) }
    }

    function preparePathMindWrite(path, args, who) {
        const target = mind().ruleWriteTarget(path)
        if (!target) return
        const personaKind = args.personaKind ?? (target.mind === 'hub' && target.part === 'persona' ? 'stable' : undefined)
        return mind().prepareRuleWrite({ ...args, ...target, personaKind }, who)
    }

    function checkWritePolicy(who, path, cwd) {
        if (who?.kind !== 'session') return
        const verdict = core.sessionPolicy?.check?.({
            sessionId: who.sessionId,
            executor: 'rule-review',
            tool: { name: SUBMIT, kind: 'write', target: path, input: {} },
            cwd,
            subagent: false,
        })
        if (verdict?.deny) throw new Error(verdict.deny)
    }

    async function prepare(files, summary, who, cwd) {
        if (!Array.isArray(files)) throw new Error('files 必须是提案数组。')
        await refreshWorkspaceRoots()
        const match = currentMatcher()
        const parts = []
        for (const file of files) {
            const byPath = typeof file.path === 'string'
            if (byPath === (file.part !== undefined)) throw new Error('在 path 与心智 part 中选择一项。')
            let plan
            if (!byPath) plan = await mind().prepareRuleWrite({ ...file, summary }, who)
            const hit = match(plan?.path ?? file.path, plan ? root : cwd)
            if (!hit) throw new Error('目标未列入规矩文件：' + (plan?.path ?? file.path))
            if (byPath) plan = await preparePathMindWrite(hit.path, { ...file, summary }, who)
            if (plan) {
                parts.push(part(hit, plan.base, plan.text, plan.stable))
                continue
            }
            checkWritePolicy(who, hit.path, cwd)
            const base = await read(hit.path, contentRelative(root, hit.path))
            if (file.baseHash !== undefined && file.baseHash !== (base.hash ?? '')) throw new Error('基线已变，请基于当前内容重新提交：' + hit.path)
            const full = typeof file.text === 'string'
            if (full === Array.isArray(file.edits)) throw new Error('在 text 与 edits 中选择一项。')
            let afterText = file.text
            if (!full) {
                const result = applyEdits(base.text, file.edits)
                if (result.error) throw new Error(describeEditError(result.error))
                afterText = result.text
            }
            parts.push(part(hit, base, afterText, false))
        }
        return batchOf(parts, summary)
    }

    function findOwn(reviewId, who, states) {
        const row = reviews.get(reviewId)
        if (!row || !sameWriter(row.writer, who)) throw new Error('没有这张由当前会话发起的评审单。')
        if (!states.includes(row.state)) throw new Error('评审单当前状态不允许此操作：' + row.state)
        return row
    }

    function ended(row, outcome) {
        const { verdict, opinion, error } = outcome
        const summary = verdict?.summary
        const issues = verdict?.issues?.map(({ file, reason }) => '- ' + (file ? file + '：' : '') + reason).join('\n')
        const text = ['结论：' + (verdict?.verdict ?? outcome.state), summary ?? error, issues,
            opinion.trim() && opinion.trim() !== summary ? opinion : ''].filter(Boolean).join('\n\n')
        return core.waits.ended(WAIT, refOf(row, outcome.round), {
            status: outcome.state,
            text,
            notice: '规矩评审 ' + row.reviewId + ' 第 ' + outcome.round + ' 轮：' + outcome.state + '。'
                + (outcome.state === 'passed' ? ' 调用 ' + APPLY + ' 落盘。' : ' 调用 ' + REPLY + ' 继续评审或 ' + ESCALATE + ' 转交中枢。'),
            data: { reviewId: row.reviewId, round: outcome.round, proposalDigest: outcome.proposalDigest },
        })
    }

    async function finish(row, outcome) {
        const updated = { ...row, state: outcome.state,
            approvedDigest: outcome.state === 'passed' ? row.currentDigest : null,
            rounds: [...row.rounds, outcome] }
        await put(updated)
        if (outcome.error) report(row, 'failed', outcome.error)
        await ended(updated, outcome)
    }

    function launch(row, rebuttal) {
        const call = { row, verdict: undefined }
        activeRounds.set(row.reviewerSessionId, call)
        void Promise.resolve().then(async () => {
            const signal = AbortSignal.timeout(Math.ceil(config.reviewer.timeoutMinutes * 60_000))
            let opinion = '', verdict, error
            try {
                const getContext = async () => {
                    const nominated = row.files.find(file => file.path === promptPath)
                    const prompt = nominated
                        ? { text: nominated.beforeText, hash: nominated.baseHash }
                        : await read(promptPath, contentRelative(root, promptPath))
                    if (!prompt.hash || !prompt.text.trim()) throw new Error('现役评审提示词缺失：' + config.promptFile)
                    const current = await mind().ruleReviewContext(row.writerSessionId)
                    const experience = ctx.get('experience')
                    const quotes = await collectQuotes({ experience, team: ctx.get('team'), hubId: core.sessions.hub(),
                        sessionId: row.writerSessionId, watermark: watermarks.get(row.writerSessionId) })
                    return { system: reviewSystem(prompt.text, current), input: [
                        ...row.round > 1 ? ['起草人第 ' + row.round + ' 轮答辩/新版本\n' + (rebuttal ?? '')] : [],
                        proposalText(row.files, row.currentDigest),
                        '### 用户原话\n' + formatQuotes(quotes),
                    ].join('\n\n') }
                }
                const materials = await beforeTimeout(getContext, signal)
                signal.throwIfAborted()
                opinion = await reviewer.run(row, { ...materials, signal })
                if (!call.verdict) throw new Error('轮末没有收到匹配当前批次的结构化裁决。')
                verdict = call.verdict
            } catch (caught) {
                opinion = caught.opinion ?? opinion
                error = '规矩评审失败：' + describeError(caught)
            } finally {
                activeRounds.delete(row.reviewerSessionId)
            }
            await finish(row, { round: row.round, proposalDigest: row.currentDigest, opinion,
                state: verdict ? { pass: 'passed', reject: 'rejected', need_info: 'need_info' }[verdict.verdict] : 'failed',
                ...verdict ? { verdict } : { error } })
        }).catch(error => report(row, 'settlement-failed', describeError(error)))
    }

    function start(batch, who, cwd) {
        const id = writerId(who)
        if (!id) throw new Error('评审需要已登记的发起会话。')
        const key = JSON.stringify([id, batch.currentDigest])
        const starting = starts.get(key)
        if (starting) return starting
        const existing = [...reviews.entries()].map(([, row]) => row).find(row => row.state === 'reviewing' && row.writerSessionId === id && row.currentDigest === batch.currentDigest)
        if (existing) return Promise.resolve(describeBatch(existing))
        const { exempt, ...proposal } = batch
        const row = { ...proposal, reviewId: randomUUID(), reviewerSessionId: 'session-' + randomUUID(), writer: own(who),
            writerSessionId: id, cwd, state: 'reviewing', round: 1, rounds: [], approvedDigest: null }
        const work = (async () => {
            await put(row)
            reviewerIds.set(row.reviewerSessionId, row.reviewId)
            await registerRound(row)
            launch(row)
            return describeBatch(row)
        })().finally(() => starts.delete(key))
        starts.set(key, work)
        return work
    }

    async function registerRound(row) {
        try {
            await core.waits.register({ kind: WAIT, ref: refOf(row) }, row.writer)
        } catch (error) {
            await finish(row, { round: row.round, proposalDigest: row.currentDigest, state: 'failed', opinion: '',
                error: '登记评审等待失败：' + describeError(error) })
            throw error
        }
    }

    async function purge(row) {
        try { await reviewer.purge(row) }
        catch (error) { report(row, 'cleanup-failed', describeError(error)) }
    }

    async function writeBatch(batch, who, reviewId) {
        const task = writes.then(async () => {
            const { files, summary } = batch
            const drifted = []
            for (const file of files) {
                if (canonicalPath(file.path) !== file.path || (await read(file.path, file.contentPath)).hash !== file.baseHash) drifted.push(file.path)
            }
            if (drifted.length) return { status: 'base_changed', drifted, message: '请基于当前文件重新提交。' }
            const applied = [], failed = []
            const versioning = {}
            let candidate, commit
            const ordinary = files.filter(file => file.contentPath !== null && !file.stable)
            const stable = files.find(file => file.stable)
            const external = files.filter(file => file.contentPath === null && !file.stable)
            assertNoControlChars(summary)
            if (ordinary.length) {
                const notes = []
                try {
                    const written = await content.write(ordinary.map(file => ({ path: file.contentPath, text: file.afterText, baseHash: file.baseHash })), { message: summary, by: who })
                    commit = written.commit
                    const skipped = new Set(written.untracked)
                    const untracked = ordinary.filter(file => skipped.has(file.contentPath)).map(file => file.path)
                    if (untracked.length) {
                        versioning.untracked = untracked
                        notes.push('以下文件已落盘，所在目录未入版本库，已跳过提交：' + untracked.join('、'))
                    }
                    if (written.nestedCommits?.length) versioning.nestedCommits = written.nestedCommits
                    applied.push(...ordinary.map(file => file.path))
                } catch (error) {
                    return { status: 'write_failed', applied, failed: ordinary.map(file => ({ path: file.path, error: describeError(error) })),
                        pending: [...stable ? [stable.path] : [], ...external.map(file => file.path)] }
                }
                for (const file of ordinary) {
                    const note = mind()?.sizeNoteForPath?.(file.contentPath, file.afterText)
                    if (note) notes.push(`${file.contentPath}：${note}`)
                }
                if (notes.length) versioning.note = notes.join('\n')
            }
            for (const file of external) {
                try {
                    await mkdir(dirname(file.path), { recursive: true })
                    await writeFile(file.path, file.afterText, { flag: file.baseHash === null ? 'wx' : 'w' })
                    applied.push(file.path)
                } catch (error) {
                    failed.push({ path: file.path, error: describeError(error) })
                }
            }
            if (failed.length) return { status: 'write_failed', applied, failed, ...stable ? { pending: [stable.path] } : {}, ...versioning }
            if (stable) {
                try {
                    candidate = await mind().createRuleCandidate({ path: mind().ruleReviewTarget(), stable: true,
                        base: { hash: stable.baseHash }, text: stable.afterText, summary }, who, { token, reviewId })
                } catch (error) {
                    failed.push({ path: stable.path, error: describeError(error) })
                }
            }
            return { status: failed.length ? 'write_failed' : candidate ? 'candidate_created' : 'applied',
                applied, failed, ...candidate ? { candidate } : {}, ...commit ? { commit } : {}, ...versioning }
        })
        writes = task.catch(() => {})
        return task
    }

    function advance(id) {
        return watermarks.put(id, Date.now())
    }

    const cwdFor = (id, cwd) => cwd || core.sessions.cwdOf(id) || root
    const verdictCall = (sessionId, digest) => {
        const call = activeRounds.get(String(sessionId))
        return call && call.row.state === 'reviewing' && !call.verdict
            && (digest === undefined || call.row.currentDigest === digest) ? call : undefined
    }
    const service = {
        registerRules: (id, provider) => registerProvider(ruleProviders, id, provider),
        registerProjectRoots: (id, provider) => registerProvider(rootProviders, id, provider),
        describeProtection() {
            refreshWorkspaceRootsSync()
            const { dynamicRules, projectRoots } = currentProtection()
            const copyRules = rules => rules.map(rule => ({ ...rule, paths: [...rule.paths] }))
            return {
                staticRules: copyRules(config.rules), dynamicRules: copyRules(dynamicRules),
                projectInstructionFiles: [...config.projectInstructionFiles], projectRoots,
            }
        },
        isReviewer: id => reviewerIds.has(id),
        // 首轮没有对话继承。主动查询时沿用发起方已经拥有的可见范围。
        readerOf(id) {
            const writer = activeRounds.get(id)?.row.writer
            return writer?.kind === 'session' ? whoFor(writer.sessionId) : writer
        },
        isCandidateToken: given => given === token,
        async checkMindWrite(plan, who) {
            const hit = currentMatcher()(plan.path, root)
            if (!hit) return
            const batch = batchOf([part(hit, plan.base, plan.text, plan.stable)], plan.summary)
            if (batch.exempt) return
            const result = await start(batch, who, cwdFor(writerId(who)))
            throw Object.assign(new Error(waiting(result)), result)
        },
        async candidateCreated(code, reviewId) {
            const row = reviews.get(reviewId)
            if (!row || row.state !== 'passed') throw new Error('人格候选没有关联到已通过的评审。')
            await candidates.put(code, { writerSessionId: row.writerSessionId })
        },
        async personaPublished(code) {
            const candidate = candidates.get(code)
            if (!candidate) return
            await advance(candidate.writerSessionId)
            await candidates.delete(code)
        },
    }
    ctx.provide('ruleReview', service)

    core.waits.declareKind({
        kind: WAIT, describe: '规矩写入评审', refIsUnique: true,
        validate: (ref, who) => {
            const row = reviews.get(ref.split(':')[0])
            return Boolean(row && ref === refOf(row) && sameWriter(row.writer, who))
        },
        fullText: ref => '评审 ' + ref + ' 的摘要与后续操作随等待结局交回。',
    })
    ctx.effect(() => core.declareSource('rule-review', { intent: 'prompt', annotate: false, speaker: SPEAKER }), 'rule-review: source')
    core.hooks.on('toolBefore', async ({ tool, cwd, sessionId }) => {
        if (tool.name === VERDICT) {
            return verdictCall(sessionId, tool.input?.proposalDigest) && typeof tool.input?.proposalDigest === 'string'
                ? {} : { deny: '只有当前 Astra 评审会话能裁决当前批次。' }
        }
        cwd = cwdFor(sessionId, cwd)
        await refreshWorkspaceRoots()
        let hit
        try {
            const match = currentMatcher()
            if (manualGate(tool, cwd, match)) return { deny: MANUAL }
            const target = fileTarget(tool)
            hit = target && match(target, cwd)
        } catch (error) {
            if (error instanceof TypeError) return { deny: describeError(error) }
            throw error
        }
        if (!hit) return {}
        const before = await read(hit.path, contentRelative(root, hit.path))
        const who = whoFor(sessionId)
        const summary = '修改规矩文件 ' + hit.path
        let afterText
        try {
            afterText = simulate(tool, before.text)
            assertNoControlChars(afterText)
            assertNoControlChars(summary)
        } catch (error) {
            return { deny: describeError(error) }
        }
        let batch
        if (who.role === 'subagent') {
            batch = batchOf([part(hit, before, afterText, false)], summary)
            if (!batch.exempt) return { deny: SUBAGENT_DENY }
        }
        let plan
        try {
            plan = await preparePathMindWrite(hit.path, { text: afterText, baseHash: before.hash, summary }, who)
        } catch (error) {
            if (error.code === 'MIND_WRITE') return { deny: describeError(error) }
            throw error
        }
        if (plan) batch = batchOf([part(hit, plan.base, plan.text, plan.stable)], summary)
        else batch ??= batchOf([part(hit, before, afterText, false)], summary)
        if (batch.exempt) {
            if (!plan?.stable) return {}
            const result = await writeBatch(batch, who)
            return { deny: '人格稳定变化需本人确认。' + JSON.stringify(result) }
        }
        if (who.role === 'subagent') return { deny: SUBAGENT_DENY }
        return { deny: waiting(await start(batch, who, cwd)) }
    }, { id: 'rule-review-gate', blocking: true })

    function tool(toolName, description, parameters, execute, options = {}) {
        const { allow = writable, deferred = true, writesSegments } = options
        const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
        core.tool(defineTool({ name: toolName, description, parameters, output, deferLoading: deferred,
            execute: async (args, exec) => {
                const who = core.caller(exec)
                if (!allow(who)) throw new Error('当前调用方无权执行此评审操作。')
                return JSON.stringify(await execute(args, who))
            },
        }), { effect: 'write', team: true, allow, subagent: !deferred, audience: deferred ? 'all' : 'native-only', writesSegments })
    }
    const string = { type: 'string' }, required = { ...string, required: true }
    const files = { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        path: string, part: string, mind: string, personaKind: string, baseHash: string, text: string,
        edits: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { old: required, new: required } } },
    } } }
    tool(SUBMIT, '提交整批规矩文件。每项给 path 或心智 part（personality、cognition、standing），以及全文 text 或局部 edits。心智全文须带 baseHash，人格变更须带 personaKind。', { files: { ...files, required: true }, summary: string }, async (args, who) => {
        const cwd = cwdFor(writerId(who))
        const batch = await prepare(args.files, args.summary?.trim() || '修改规矩文件', who, cwd)
        if (!batch.exempt) return start(batch, who, cwd)
        const result = await writeBatch(batch, who)
        if (['applied', 'candidate_created'].includes(result.status)) result.status += '_exempt'
        return result
    }, { writesSegments: ['mind', 'team-common'] })
    tool(REPLY, '向同一个评审会话提交答辩、证据或新版本。', { reviewId: required, rebuttal: string, files }, (args, who) => operate(args.reviewId, async () => {
        const row = findOwn(args.reviewId, who, ANSWERABLE)
        if (!args.rebuttal?.trim() && args.files === undefined) throw new Error('请提交答辩或新版本。')
        const batch = args.files === undefined ? null : await prepare(args.files, row.summary, who, row.cwd)
        const { exempt, ...proposal } = batch ?? {}
        const updated = { ...row, ...proposal, state: 'reviewing', approvedDigest: null, round: row.round + 1 }
        await put(updated)
        await registerRound(updated)
        launch(updated, args.rebuttal)
        return describeBatch(updated)
    }))
    tool(APPLY, '落盘 Astra 已通过且基线未变的整批规矩文件。', { reviewId: required }, (args, who) => operate(args.reviewId, async () => {
        const row = findOwn(args.reviewId, who, ['passed'])
        if (row.approvedDigest !== row.currentDigest) throw new Error('通过裁决与当前批次摘要不匹配。')
        const result = await writeBatch(row, who, row.reviewId)
        if (result.failed?.length || result.status === 'base_changed') return result
        await put({ ...row, state: 'applied' })
        if (result.applied.length) await advance(row.writerSessionId)
        await purge(row)
        return result
    }), { writesSegments: ['mind', 'team-common'] })
    tool(ESCALATE, '把整批改动和历轮意见交给中枢转用户定夺。', { reviewId: required, reason: required }, (args, who) => operate(args.reviewId, async () => {
        const row = findOwn(args.reviewId, who, ANSWERABLE)
        if (!args.reason.trim()) throw new Error('请填写交中枢定夺的理由。')
        const delivered = await core.deliver('hub', { key: 'rule-review:' + row.reviewId,
            source: { kind: 'rule-review' }, speaker: SPEAKER,
            text: ['规矩评审 ' + row.reviewId + ' 请用户定夺。', 'proposalDigest: ' + row.currentDigest,
                ...row.files.map(file => file.diff),
                ...row.rounds.map(round => 'Astra 第 ' + round.round + ' 轮（' + round.proposalDigest + '）\n'
                    + (round.verdict ? JSON.stringify(round.verdict) + '\n' : (round.error ?? '') + '\n') + round.opinion),
                '起草人理由：\n' + args.reason].join('\n\n') })
        if (!['delivered', 'duplicate', 'held'].includes(delivered.status)) throw new Error('中枢未收到评审：' + (delivered.reason ?? delivered.status))
        await put({ ...row, state: 'escalated' })
        await purge(row)
        return { status: 'escalated', reviewId: row.reviewId }
    }))
    tool(VERDICT, '记录本轮 Astra 对当前提案摘要的结构化裁决。', {
        verdict: { ...required, enum: ['pass', 'reject', 'need_info'] }, proposalDigest: required, summary: required,
        issues: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { file: string, reason: required } } },
    }, (args, who) => {
        const verdict = verdictSchema.parse(args)
        const current = verdictCall(who.sessionId, verdict.proposalDigest)
        if (!current) throw new Error('评审会话或提案摘要不匹配。')
        current.verdict = verdict
        return { recorded: true }
    }, { deferred: false, allow: who => Boolean(verdictCall(who.sessionId)) })

    for (const [, row] of reviews.entries()) {
        if (row.state === 'reviewing') {
            await finish(row, { round: row.round, proposalDigest: row.currentDigest, state: 'failed', opinion: '',
                error: 'Host 重启中断，未获通过' })
        }
        for (const round of row.rounds) {
            if (core.waits.resultOf(WAIT, refOf(row, round.round)) === null) await ended(row, round)
        }
        if (['applied', 'escalated'].includes(row.state)) await purge(row)
    }
}
