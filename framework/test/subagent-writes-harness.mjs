/** 原生子代理的核心写工具边界；所有会话与内容均为 development_fake 样本。 */
import assert from 'node:assert/strict'
import { mkdir, open, readdir, readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import * as Memory from '../memory/index.js'
import * as Mind from '../mind/index.js'
import * as Experience from '../experience/index.js'
import * as Search from '../search/index.js'
import * as Reflection from '../reflection/index.js'
import * as Work from '../work/index.js'
import * as Tasks from '../../project-tasks/index.js'
import * as Channels from '../../message-channels/index.js'
import * as Team from '../../team/index.js'
import * as Delegate from '../../delegate/index.js'
import { makeHarness, ROUTE, SessionId } from './harness.mjs'

const BY = { kind: 'program', plugin: 'development_fake-subagent-writes' }
const denied = name => `子代理不能调这个写工具（${name}），请让主会话自己做。`

async function childOf(t, h, parent, id = 'sample-subagent') {
    const handle = await h.ctx.agents.create({
        sessionId: SessionId(id),
        meta: { cwd: h.workDirectory, agentPreset: 'plain-preset', origin: 'subagent', parentSession: parent },
        agentOptions: { ...ROUTE },
        setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') },
    })
    t.after(() => handle.dispose())
    await h.ctx.sessions.flush(handle.agent.session)
    return handle.agent
}

async function setup(t) {
    const h = await makeHarness(t, { controller: true, goal: true })
    const oldHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(h.root, 'development-fake-home')
    t.after(() => { if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome })
    await mkdir(h.coreConfig.contentDirectory, { recursive: true })
    const hub = await h.createSession('sample-hub')
    await h.ctx.core.sessions.setHub('sample-hub', { by: BY })
    const projectPath = join(h.workDirectory, 'sample-project')
    await mkdir(projectPath, { recursive: true })
    const project = await h.ctx.workspaceRegistry.create(projectPath, '样本项目')
    const child = await childOf(t, h, 'sample-hub')
    const memory = await h.ctx.plugin(Memory, {})
    t.after(() => memory.dispose())
    return { h, hub, child, project }
}

async function mountAll(t, h) {
    const credentials = await h.ctx.plugin({ name: 'development_fake-credentials', apply(ctx) {
        ctx.provide('credentials', { readRecord: async () => undefined, modifyRecord: async (_key, fn) => fn(undefined), deleteRecord: async () => {} })
    } })
    t.after(() => credentials.dispose())
    for (const [module, config] of [
        [Mind, {}], [Experience, { archiveFile: join(h.root, 'experience.sqlite') }],
        [Reflection, { tickSeconds: 3600, firstDelayMinutes: 3600 }],
        [Work, { tickSeconds: 3600, startupDelaySeconds: 3600 }],
        [Tasks, { reconcileDelayMs: 3_600_000 }],
        [Channels, { health: { checkMinutes: 0 }, quotaNotices: { sweepMinutes: 0 } }],
        [Team, { queueCheckSeconds: 3600 }], [Delegate, { routes: {} }],
    ]) {
        const fiber = await h.ctx.plugin(module, config)
        t.after(() => fiber.dispose())
    }
    const search = await h.ctx.plugin({ name: 'subagent-search-under-test', inject: Search.inject,
        apply: ctx => Search.apply(ctx, new Search.Config({ file: join(h.root, 'search.sqlite') }), { autoStart: false }),
    })
    t.after(() => search.dispose())
}

/** 工作文件与存储文件的内容快照；Git 内部索引不属于业务副作用。 */
async function filesUnder(root) {
    const result = {}
    async function walk(path, relative = '') {
        for (const entry of await readdir(path, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error })) {
            if (entry.name === '.git') continue
            const key = relative ? `${relative}/${entry.name}` : entry.name
            if (entry.isDirectory()) await walk(join(path, entry.name), key)
            else if (entry.isFile()) result[key] = createHash('sha256').update(await readFile(join(path, entry.name))).digest('hex')
        }
    }
    await walk(root)
    return result
}

/** 等初始化完成，只比较工作文件与提交编号，不比较后台 Git 操作会刷新的 index。 */
async function contentSnapshot(h) {
    const repo = await h.ctx.core.content.prepare()
    let commits = null
    if (repo.ok) {
        // 输出直接写临时文件，不用命名管道；沙箱不允许捕获子进程的管道输出。
        const path = join(h.root, 'content-commits.txt')
        const file = await open(path, 'w')
        try {
            const result = spawnSync('git', ['-C', h.coreConfig.contentDirectory, 'log', '--all', '--format=%H'], {
                stdio: ['ignore', file.fd, 'inherit'], windowsHide: true,
            })
            assert.ifError(result.error)
            assert.equal(result.status, 0, '内容库的提交列表必须可读')
        } finally {
            await file.close()
        }
        commits = (await readFile(path, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    }
    // 核心已明确 Git 不可用时，工作文件仍必比；不把无法读取的提交假装成空列表。
    return { files: await filesUnder(h.coreConfig.contentDirectory), commits, repository: repo }
}

const call = (h, agent, name, args = {}) => h.ctx.tools.get(name).execute(args, {
    agent, callId: `sample-${name}`, signal: new AbortController().signal,
})

// 现状核对里的公开工具；assistant_settings 不在本基线，可选私有包另测（公开发行时可缺省）。
const WRITES = [
    'assistant_work', 'assistant_memory_write', 'assistant_memory_forget', 'assistant_note_write',
    'assistant_persona_update', 'assistant_cognition_update', 'assistant_standing_update', 'assistant_between_us_update',
    'assistant_contact_user', 'assistant_contact_told', 'assistant_favorite', 'assistant_experience_set_boundary',
    'assistant_channel_send', 'assistant_session_send', 'assistant_channel_group', 'assistant_delegate', 'assistant_delegate_cancel',
    'team_post', 'team_approve', 'team_roster_set', 'team_export', 'team_repo_set',
    'assistant_task_dispatch', 'assistant_task_review',
]

async function visible(h, agent) {
    const resolved = await h.ctx.tools.resolve({ agent, modelSelection: agent.model.current(), signal: AbortSignal.timeout(30_000) })
    try { return h.ctx.tools.schemas(agent, resolved).map(tool => tool.name) }
    finally { resolved.dispose() }
}


export { setup, mountAll, contentSnapshot, filesUnder, call, visible, childOf, BY, denied, WRITES }
