import { SessionId } from '@deepseek-ai/dsh-session'
import { basename, dirname, join, resolve } from 'node:path'
import { realpath, rm, rmdir } from 'node:fs/promises'

const READ_TOOLS = new Set([
    'assistant_search', 'assistant_history_search', 'assistant_history_read', 'assistant_history_thread',
    'assistant_memory_search', 'assistant_memory_read', 'assistant_notes_search', 'assistant_notes_read',
    'assistant_mind_read', 'rule_review_verdict',
])
const PRESET_TOOLS = new Set(['read', 'grep', 'glob'])

export function proposalText(files, digest) {
    const materials = files.map(file => [
        '### ' + file.path,
        '读者与读取时机：' + file.audience,
        '改动：\n' + file.diff,
        '改前全文：\n' + file.beforeText,
    ].join('\n\n'))
    return ['proposalDigest: ' + digest, ...materials].join('\n\n')
}

export function reviewSystem(prompt, mind) {
    return [prompt, [
        '## 写入方同源只读心智（不含写入方任何对话记录）',
        '### 人格\n' + mind.persona,
        '### 长期认知\n' + mind.cognition,
        '### 常驻记忆\n' + mind.standing,
        ...mind.team ? ['### 团队公共说明\n' + mind.common] : [],
    ].join('\n\n')].join('\n\n')
}

export function makeReviewer(ctx, config) {
    async function run(row, { system, input, signal }) {
        const id = SessionId(row.reviewerSessionId)
        const persistence = ctx.get('sessionPersistence')
        const exists = row.round > 1 && await persistence.stat(id)
        signal.throwIfAborted()
        const options = {
            agentOptions: { provider: config.provider, model: config.model },
            signal,
            setup: async (scope, agent) => {
                await ctx.get('agentPresets').mount(scope, config.preset)
                await ctx.get('permissionPresets').set(agent.session, 'read-only')
                await ctx.get('approval').setPolicy(agent, 'never')
                // 预设是 Agent 的上级作用域。保留它实际注册的读工具，全局只保留框架查询和裁决。
                const global = new Map(ctx.tools.definitions().map(def => [def.name, def]))
                const preset = scope.tools.definitions(agent).filter(def => global.get(def.name) !== def)
                const unexpected = preset.map(def => def.name).filter(name => !PRESET_TOOLS.has(name))
                if (unexpected.length) throw new Error('评审预设含有未授权工具：' + unexpected.join('、'))
                const allow = [...global.keys()].filter(name => READ_TOOLS.has(name)).concat(preset.map(def => def.name))
                scope.tools.restrict({ allow })
                scope.systemPrompt.section({ name: 'rule-review', order: 100, text: system })
            },
        }
        // origin 让经历库排除评审日志。这里不设父会话和 seed，也不从写入方 fork。
        const handle = exists
            ? await ctx.agents.resume({ ...options, resumeSessionId: id })
            : await ctx.agents.create({ ...options, sessionId: id, meta: { cwd: row.cwd, agentPreset: config.preset, origin: 'subagent' } })
        const { agent } = handle
        const { promise, resolve: finish, reject } = Promise.withResolvers()
        promise.catch(() => {})
        const abort = () => reject(signal.reason)
        let end
        const chunks = []
        try {
            agent.ctx.on('session/event', (session, event) => {
                if (session !== agent.session) return
                if (event.type === 'assistant/message') {
                    for (const block of event.data.message?.content ?? []) {
                        if (block.type === 'text') chunks.push(block.text)
                    }
                }
                if (event.type === 'turn/end') end = event.data.reason
            })
            agent.ctx.on('agent/status', ({ agent: changed, status }) => {
                if (changed === agent && status === 'idle' && end) finish(end)
            })
            agent.ctx.on('agent/error', ({ agent: changed, error }) => {
                if (changed === agent && !end) reject(error)
            })
            signal.throwIfAborted()
            signal.addEventListener('abort', abort, { once: true })
            const delivered = await ctx.core.deliver(String(id), {
                key: 'rule-review:' + row.reviewId + ':r' + row.round,
                text: input,
                source: { kind: 'rule-review', intent: 'prompt' },
                speaker: { kind: 'program', plugin: 'mind-framework-rule-review' },
            }, { expectedAgent: agent, signal })
            if (delivered.status !== 'delivered') {
                throw new Error('评审输入投递失败：' + (delivered.reason ?? delivered.status))
            }
            const reason = await promise
            if (reason.kind !== 'completed') {
                throw new Error('Astra 轮次结束：' + (reason.error?.message ?? reason.kind))
            }
            return chunks.join('\n')
        } catch (error) {
            throw Object.assign(new Error(error?.message ?? String(error)), { opinion: chunks.join('\n') })
        } finally {
            signal.removeEventListener('abort', abort)
            await handle.dispose()
        }
    }

    async function purge(row) {
        const id = SessionId(row.reviewerSessionId)
        const persistence = ctx.get('sessionPersistence')
        const workspaces = ctx.get('workspaceRegistry')
        const live = () => ctx.agents.get(id) || ctx.get('sessions')?.get(id)
        if (live()) throw new Error('评审会话仍在内存中：' + id)
        const snapshot = await persistence.stat(id)
        if (snapshot) {
            if (snapshot.location?.kind !== 'jsonl') throw new Error('评审会话没有 JSONL 会话目录：' + id)
            const directory = dirname(resolve(snapshot.location.path))
            const bucket = dirname(directory)
            const root = resolve(persistence.config.root)
            const comparable = path => process.platform === 'win32' ? path.toLowerCase() : path
            if (basename(directory) !== id || comparable(dirname(bucket)) !== comparable(root)
                || comparable(await realpath(directory)) !== comparable(join(await realpath(root), basename(bucket), id))) {
                throw new Error('评审会话目录越界：' + directory)
            }
            await workspaces.archiveSession(id)
            if (live()) throw new Error('评审会话清理前已重新加载：' + id)
            await rm(directory, { recursive: true, force: true })
            await rmdir(bucket).catch(error => {
                if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
            })
        }
        await workspaces.unarchiveSession(id)
    }

    return { run, purge }
}
