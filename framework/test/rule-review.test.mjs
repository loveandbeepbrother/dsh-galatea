import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as Credentials from '@deepseek-ai/dsh-credentials-local'
import { createUserMessage, makeHarness, ROUTE, SessionId, textReply, waitFor } from './harness.mjs'
import * as Review from '../rule-review/index.js'
import * as Mind from '../mind/index.js'
import * as Reflection from '../reflection/index.js'
import * as Team from '../../team/index.js'
import { canonicalPath } from '../rule-review/match.js'
import { domainSpec, openReviewStore } from '../rule-review/store.js'
import { diffOf } from '../rule-review/diff.js'
import { hashOf } from '../core/content.js'
import { toolOf as nativeTool } from '../core/native-tools.js'
import { toolOf as sdkTool } from '../../agent-sdk/tools.js'
import { agyTool } from '../../cli/agy/tools.js'

const BY = { kind: 'program', plugin: 'development_fake-rule-review-test' }
const SUBMIT = 'assistant_rule_review_submit'
const REPLY = 'assistant_rule_review_reply'
const APPLY = 'assistant_rule_review_apply'
const ESCALATE = 'assistant_rule_review_escalate'
const VERDICT = 'rule_review_verdict'
const writer = { kind: 'session', role: 'hub', sessionId: 'writer' }
const presetPatch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const readOnlyPreset = presetPatch.split('- id: preset-rule-review')[1]
const presetFsConfig = Object.fromEntries([...readOnlyPreset.match(/config: \{ read: [^}]+\}/)[0]
    .matchAll(/(\w+): (true|false)/g)].map(([, name, enabled]) => [name, enabled === 'true']))
assert.match(readOnlyPreset, /name:\s*'@deepseek-ai\/dsh-tool-fs-search'[\s\S]*?sampleOverCapGlobResults:\s*false/)

function modelCall(name, args) {
    const block = { type: 'tool-call', id: 'development_fake-' + name, name, arguments: JSON.stringify(args) }
    return [
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'block-end', index: 0, block },
        { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
}

function probe(name) {
    return defineTool({ name, description: '虚构工具 ' + name, parameters: {},
        output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: '样本' }] },
        execute: () => '样本' })
}

async function setup(t, { config = {}, coreConfig, mount = true, prompt = true, mindFirst = true } = {}) {
    const h = await makeHarness(t, { controller: true, coreConfig })
    const root = h.coreConfig.contentDirectory
    const teamStanding = 'teams/example/writer/standing.md'
    await mkdir(join(root, 'teams/example/writer'), { recursive: true })
    await mkdir(join(root, 'teams/_common'), { recursive: true })
    const originals = {
        'rules.md': '首' + '中'.repeat(100) + '尾\n',
        'other.md': '第二条规则。\n',
        'personality.md': '原有人格。\n',
        'long-term-cognition.md': '原有认知。\n',
        'standing-memory.md': '原有事实。\n',
        [teamStanding]: '团队常驻原文。\n',
        'teams/example/writer/persona.md': '团队人格。',
        'teams/example/writer/cognition.md': '团队认知。',
        'teams/_common/team.md': '共同规矩。',
        ...prompt ? { 'rule-review-prompt.md': '现役评审提示字' } : {},
    }
    for (const [path, text] of Object.entries(originals)) await writeFile(join(root, path), text)
    const seen = { flush: [], starts: [], limits: [], failures: [] }
    const quotes = [{ ref: 'dsh:writer:9', role: 'user', at: Date.now(), text: '逐字原话', party: '桌面' }]
    let reviewFiber, mindFiber
    const mountMind = async config => { mindFiber = await h.ctx.plugin(Mind, config) }
    if (mindFirst) await mountMind({})
    const fakeFiber = await h.ctx.plugin({
        name: 'development-fake-review-environment', inject: ['agentPresets', 'tools', 'core', 'loader'],
        async apply(ctx) {
            ctx.provide('experience', {
                flush: id => seen.flush.push(id), timeline: () => quotes, entry: () => undefined,
            })
            ctx.provide('permissionPresets', { set: (session, mode) => seen.limits.push([String(session.id), mode]) })
            ctx.provide('approval', { setPolicy: (agent, policy) => seen.limits.push([String(agent.session.id), policy]) })
            ctx.provide('workingDirectory', { ensure: async agent => agent.session.header.cwd })
            ctx.loader.builtins.ruleReviewTestFs = ToolFs
            await ctx.agentPresets.register({ id: 'rule-review', plugins: [{ name: 'cordis:ruleReviewTestFs', config: presetFsConfig }] })
            await ctx.agentPresets.register({ id: 'development-fake-writable', plugins: [
                { name: 'cordis:ruleReviewTestFs', config: { ...presetFsConfig, write: true } },
            ] })
            for (const name of ['assistant_history_read', 'assistant_memory_write', 'bash', 'write', 'schedule_create']) ctx.tools.register(probe(name))
            ctx.on('agent/created', ({ agent, source }) => {
                if (agent.session.header.agentPreset !== 'rule-review') return
                seen.starts.push({ id: String(agent.session.id), source, count: agent.session.seq,
                    parent: agent.session.header.parentSession })
            })
            ctx.core.onReport(entry => {
                if (entry.kind.startsWith('rule-review/')) seen.failures.push(entry)
            })
        },
    })
    t.after(async () => {
        await reviewFiber?.dispose()
        await fakeFiber.dispose()
        await mindFiber?.dispose()
    })
    const agent = await h.createSession('writer', { cwd: root })
    await h.ctx.core.sessions.setHub('writer', { by: BY })

    const enable = async () => {
        reviewFiber = await h.ctx.plugin(Review, {
            enabled: true, reviewer: { preset: 'rule-review', ...ROUTE },
            rules: [{ id: '规矩', audience: '测试读者每轮开始读取',
                paths: ['rules.md', 'other.md', 'personality.md', 'long-term-cognition.md',
                    'standing-memory.md', 'teams/*/*/standing.md'].map(path => join(root, path)) }],
            ...config,
        })
        await waitFor(() => h.ctx.ruleReview, '门禁插件启用')
    }
    if (mount) await enable()
    const call = async (name, args, from = agent) => {
        const definition = h.ctx.tools.definitions().find(tool => tool.name === name)
        return JSON.parse(await definition.execute(args, { agent: from }))
    }
    const intercept = (executor, tool, sessionId = 'writer') => h.ctx.core.hooks.run('toolBefore', { sessionId, executor, cwd: root, tool })
    const ended = (id, round = 1) => h.ctx.core.waits.resultOf('rule-review', id + ':r' + round)
    const wait = async (id, round = 1) => {
        await waitFor(() => ended(id, round), '等候 ' + id + ':r' + round)
        return ended(id, round)
    }
    return { h, root, originals, agent, enable, mountMind, call, intercept, ended, wait, seen, quotes, teamStanding }
}

const proposal = text => ({ files: [{ path: 'rules.md', text }] })
const longText = '新增规矩内容'.repeat(12)
const messages = options => JSON.stringify(options.messages)
const digestIn = options => [...messages(options).matchAll(/proposalDigest: ([a-f0-9]{64})/g)].at(-1)?.[1]
const verdictScript = (verdict, summary, digest = digestIn) => options => modelCall(VERDICT, {
    verdict, summary, proposalDigest: digest(options),
})

const shellWrite = path => nativeTool({ name: 'pwsh', arguments: { command: `Set-Content '${path}' x` } })

async function assertDynamicGates(s, paths) {
    for (const path of paths) {
        assert.match((await s.intercept('native', shellWrite(path))).deny, /assistant_rule_review_submit/, path)
        const direct = nativeTool({ name: 'write', arguments: { file_path: path, content: longText } })
        const { deny } = await s.intercept('native', direct)
        const reviewId = /评审单 ([\w-]+)/.exec(deny)?.[1]
        assert.ok(reviewId, path)
        await s.wait(reviewId)
    }
    const batch = await s.call(SUBMIT, { files: paths.map(path => ({ path, text: longText })) })
    assert.equal(batch.status, 'reviewing')
    await s.wait(batch.reviewId)
}

test('工作区登记即时刷新直写、shell 与主动提交的仓级规矩保护', async t => {
    const { h, ...s } = await setup(t, { config: { projectInstructionRoots: ['configured'] } })
    const novels = join(h.workDirectory, 'novels')
    const book = join(novels, 'book1')
    await mkdir(book, { recursive: true })
    const paths = [join(book, 'AGENTS.md'), join(book, 'sub', 'GeMiNi.Md'), join(novels, 'AGENTS.md'), join(novels, 'CLAUDE.md')]
    assert.deepEqual(await s.intercept('native', shellWrite(paths[0])), {})
    await h.ctx.workspaceRegistry.create(book, '样本书稿')
    await assertDynamicGates(s, paths)
    const next = join(h.workDirectory, 'new-repo')
    await mkdir(next)
    await h.ctx.workspaceRegistry.create(next, '新登记仓')
    // 新仓登记后先走主动提交，独立验证 prepare 自己刷新登记表。
    const result = await s.call(SUBMIT, { files: [{ path: join(next, 'CLAUDE.md'), text: '甲' }] })
    assert.equal(result.status, 'applied_exempt')
    const protection = h.ctx.ruleReview.describeProtection()
    assert.deepEqual(protection.projectInstructionFiles, ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'])
    assert.deepEqual(new Set(protection.projectRoots), new Set([canonicalPath('configured', s.root), canonicalPath(book), canonicalPath(next)]))
    assert.match((await s.intercept('native', shellWrite('configured/AGENTS.md'))).deny, /assistant_rule_review_submit/)
})

test('mind、reflection 和 team 在评审服务前后挂载时均登记现役模板与仓根', async t => {
    for (const reviewFirst of [false, true]) {
        await t.test(reviewFirst ? '先挂评审，使用自定义模板' : '后挂评审，使用默认模板', async t => {
            const s = await setup(t, { mount: false, mindFirst: false })
            const { h } = s
            if (reviewFirst) await s.enable()
            await s.mountMind(reviewFirst ? { dutyFile: 'custom-duty.md' } : {})
            const templates = reviewFirst ? ['custom-duty.md', 'custom-reflection.md', 'custom-own.md', 'custom-tidy.md']
                : ['值班.md', '后台思考.md', '自己的时间.md', '交接整理.md']
            const reflection = await h.ctx.plugin(Reflection, {
                tickSeconds: 3600, firstDelayMinutes: 3600,
                ...reviewFirst ? { templateFile: templates[1], ownTime: { templateFile: templates[2] }, tidyTemplateFile: templates[3] } : {},
            })
            t.after(() => reflection.dispose())

            const repo = join(h.workDirectory, 'team-repo')
            const worktrees = join(h.workDirectory, 'team-worktrees')
            const domain = await h.ctx.storageDomain.open(Team.teamDomainSpec)
            const ledger = Team.createLedger(table => domain.table(table))
            await ledger.setRoster('sample', { lead: { kind: 'lead', runner: 'native' } }, 'hub:writer')
            await ledger.setRepo('sample', { path: repo, worktrees, main: 'main', test: null }, 'hub:writer')
            await domain.close()
            const team = await h.ctx.plugin(Team, { queueCheckSeconds: 3600, gamePause: { enabled: false } })
            t.after(() => team.dispose())
            if (!reviewFirst) await s.enable()

            const teamTemplate = 'teams/_templates/lead/persona.md'
            const repoFiles = [join(repo, 'AGENTS.md'), join(worktrees, 'lead', 'GEMINI.md')]
            const describe = () => h.ctx.ruleReview.describeProtection()
            await waitFor(() => describe().projectRoots.includes(canonicalPath(worktrees)), 'team 账本与保护登记就绪')
            assert.deepEqual(describe().dynamicRules.flatMap(rule => rule.paths).sort(), [...templates, 'teams/_templates/**'].sort())
            await assertDynamicGates(s, [...templates, teamTemplate, ...repoFiles])
            await team.dispose()
            await reflection.dispose()
            assert.deepEqual(describe().dynamicRules.flatMap(rule => rule.paths), [templates[0]])
            assert.deepEqual(describe().projectRoots, [])
            assert.deepEqual(await s.intercept('native', shellWrite(teamTemplate)), {})
            assert.deepEqual(await s.intercept('native', shellWrite(templates[1])), {})
        })
    }
})

test('精确统计码点、两处错字和 CRLF，产生可追溯的 unified diff', () => {
    assert.equal(diffOf('首' + '中'.repeat(500) + '尾\r\n', '改' + '中'.repeat(500) + '末\n', 'rules.md').changedChars, 4)
    assert.equal(diffOf('甲😄乙\n', '甲🦋乙\n', 'rules.md').changedChars, 2)
    const result = diffOf('甲\r\n乙\r\n', '甲\n丙\n乙\n', 'rules.md')
    assert.equal(result.changedChars, 2)
    assert.match(result.diff, /@@ -1,0 \+2 @@\n\+丙\n/)
})

test('团队成员经路径提交也只能修改自己有权写入的心智', async t => {
    const { h, call, root, originals, teamStanding, seen } = await setup(t)
    const member = await h.createSession('development-fake-team-member', { cwd: root })
    await h.ctx.core.sessions.assign(member.session.id, 'team', { team: 'example', member: 'reader', by: BY })
    for (const [path, old] of [
        ['standing-memory.md', '事实'],
        ['long-term-cognition.md', '认知'],
        [teamStanding, '常驻'],
    ]) {
        await assert.rejects(call(SUBMIT, { files: [{ path, edits: [{ old, new: '改动' }] }] }, member), /无权/, path)
        assert.equal(await readFile(join(root, path), 'utf8'), originals[path])
    }
    assert.deepEqual(h.ctx.core.waits.list(writer), [])
    assert.deepEqual(seen.starts, [])
})

test('无权修改心智时，Edit 返回权限拒绝而不报告钩子故障', async t => {
    const { h, intercept, root, originals } = await setup(t)
    const member = await h.createSession('development-fake-team-member', { cwd: root })
    await h.ctx.core.sessions.assign(member.session.id, 'team', { team: 'example', member: 'writer', by: BY })
    const hookFailures = []
    const unsubscribe = h.ctx.core.onReport(entry => {
        if (entry.kind === 'core/hook-failed') hookFailures.push(entry)
    })
    t.after(unsubscribe)
    for (const [file_path, old_string] of [['personality.md', '人格'], ['standing-memory.md', '事实']]) {
        const result = await intercept('agent-sdk', sdkTool({ tool_name: 'Edit',
            tool_input: { file_path, old_string, new_string: '改动' },
        }), member.session.id)
        assert.match(result.deny, /无权/)
        assert.equal(await readFile(join(root, file_path), 'utf8'), originals[file_path])
    }
    const invalid = await intercept('agent-sdk', sdkTool({ tool_name: 'Edit',
        tool_input: { file_path: 'standing-memory.md', old_string: '事实', new_string: '改\u0007动' },
    }))
    assert.match(invalid.deny, /控制字符/)
    assert.deepEqual(hookFailures, [])
    assert.deepEqual(h.ctx.core.waits.list(writer), [])
})

test('原生子代理的大改直接拒绝，由主会话发起评审', async t => {
    const { h, intercept, root, originals, seen, agent } = await setup(t)
    const child = await h.ctx.agents.create({
        sessionId: SessionId('development-fake-child'),
        meta: { cwd: root, agentPreset: 'plain-preset', origin: 'subagent', parentSession: agent.session.id },
        agentOptions: { ...ROUTE },
        setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') },
    })
    t.after(() => child.dispose())
    assert.equal(h.ctx.core.sessions.roleOf(child.agent.session.id), 'subagent')
    const result = await intercept('native', nativeTool({ name: 'edit', arguments: {
        file_path: 'rules.md', old_string: '首', new_string: longText,
    } }), child.agent.session.id)
    assert.match(result.deny, /子代理/)
    assert.match(result.deny, /(?:主|父)会话/)
    assert.deepEqual(h.ctx.core.waits.list(writer), [])
    assert.deepEqual(seen.starts, [])
    assert.equal(await readFile(join(root, 'rules.md'), 'utf8'), originals['rules.md'])
})

for (const [verdict, status] of [['reject', 'rejected'], ['need_info', 'need_info']]) {
    test('唤醒提案方时交回结构化裁决和独立评委意见（' + verdict + '）', async t => {
        const { h, call, wait } = await setup(t)
        const summary = '缺少落笔前的确认'
        const issues = [{ file: 'rules.md', reason: '第一段缺用户原话' }, { reason: '需说明本次适用范围' }]
        const opinion = '评委意见原文：先把上下文补全，再复核改稿。'
        h.adapter.scripts.push(options => modelCall(VERDICT, {
            verdict, summary, issues, proposalDigest: digestIn(options),
        }), () => textReply(opinion))
        const first = await call(SUBMIT, proposal(longText))
        assert.equal((await wait(first.reviewId)).status, status)
        const wake = async () => (await h.inputMessages('writer')).find(message => message.source?.kind === 'wait-ended'
            && message.content.some(block => block.type === 'text' && block.text.includes(first.reviewId + ':r1')))
        await waitFor(wake, '写入方收到等待结局', 240)
        const text = (await wake()).content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        for (const line of [summary, issues[0].file, ...issues.map(issue => issue.reason), opinion, REPLY, ESCALATE]) {
            assert.ok(text.includes(line), '唤醒文本缺少 ' + line)
        }
    })
}

test('三执行方超过阈值自动异步阻断，同批去重、异批并行，小改与只读放行', async t => {
    const s = await setup(t)
    const { h, intercept, root, originals, seen, teamStanding } = s
    const gate = Promise.withResolvers()
    t.after(() => gate.resolve())
    // 保持审单在途，验证 toolBefore 不等待模型回话。
    h.adapter.scripts.push(...Array.from({ length: 3 }, () => async function* ({ signal }) {
        await Promise.race([gate.promise, new Promise(resolve => {
            if (signal.aborted) resolve()
            else signal.addEventListener('abort', resolve, { once: true })
        })])
        yield* textReply('未提交裁决')
    }))
    const calls = [
        ['agent-sdk', sdkTool({ tool_name: 'Write', tool_input: { file_path: 'rules.md', content: longText } })],
        ['native', nativeTool({ name: 'write', arguments: { file_path: 'rules.md', content: longText } })],
        ['cli', agyTool('write_file', { Path: 'rules.md', Content: longText })],
    ]
    const results = await Promise.all(calls.map(([executor, tool]) => intercept(executor, tool)))
    const ids = results.map(result => /评审单 ([\w-]+)/.exec(result.deny)?.[1])
    assert.ok(ids[0])
    assert.equal(new Set(ids).size, 1)
    const few = '改' + '中'.repeat(100) + '末\n'
    assert.deepEqual(await intercept('native', nativeTool({ name: 'write', arguments: { file_path: 'rules.md', content: few } })), {})
    assert.deepEqual(await intercept('cli', agyTool('edit_file', { Path: 'rules.md', Target: '首', Replacement: '字'.repeat(29) })), {})
    const teamGate = await intercept('native', nativeTool({ name: 'write', arguments: { file_path: teamStanding, content: longText } }))
    const teamId = /评审单 ([\w-]+)/.exec(teamGate.deny)?.[1]
    assert.ok(teamId && teamId !== ids[0])
    const prompt = await intercept('native', nativeTool({ name: 'edit', arguments: {
        file_path: 'rule-review-prompt.md', old_string: '字', new_string: '文',
    } }))
    const promptId = /评审单 ([\w-]+)/.exec(prompt.deny)?.[1]
    assert.ok(promptId && promptId !== ids[0])
    await waitFor(() => seen.starts.length === 3, '三个不同批次并行拉起')
    assert.equal(await readFile(join(root, 'rules.md'), 'utf8'), originals['rules.md'])
    assert.match((await intercept('native', nativeTool({ name: 'apply_patch', arguments: {
        input: '*** Begin Patch\n*** Update File: rules.md\n@@\n-x\n+y\n*** End Patch',
    } }))).deny, /assistant_rule_review_submit/)
    for (const [executor, tool] of [
        ['native', nativeTool({ name: 'pwsh', arguments: { command: 'Set-Content rules.md x' } })],
        ['cli', agyTool('run_command', { CommandLine: 'echo x > rules.md' })],
        ['agent-sdk', sdkTool({ tool_name: 'Bash', tool_input: { command: 'rm rules.md' } })],
    ]) assert.match((await intercept(executor, tool)).deny, /assistant_rule_review_submit/)
    assert.deepEqual(await intercept('native', nativeTool({ name: 'pwsh', arguments: { command: 'Get-Content rules.md' } })), {})
    const promptRequest = () => h.adapter.requests.find(request => messages(request).includes('+++') && messages(request).includes('+现役评审提示文'))
    await waitFor(promptRequest, '提示词批次进入模型请求')
    const oldPromptRequest = promptRequest()
    assert.ok(oldPromptRequest, '评审候选提示词在 diff 内')
    const system = oldPromptRequest.messages.filter(item => item.role === 'system').map(item => JSON.stringify(item)).join('\n')
    assert.match(system, /现役评审提示字/)
    assert.doesNotMatch(system, /现役评审提示文/)
    gate.resolve()
    for (const id of [ids[0], teamId, promptId]) assert.equal((await s.wait(id)).status, 'failed')
})

test('真实 Agent 工具清单只读、首轮零继承，同会话答辩、旧裁决无效、轮次及终态清理', async t => {
    const s = await setup(t)
    const { h, agent, seen, call, ended, wait, root } = s
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '写入方对话历史不许泄露' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds('writer')).length === 1, '发起方已有历史')
    h.adapter.scripts.push(verdictScript('need_info', '需要用户证据'), () => textReply('第一轮原文'))
    const first = await call(SUBMIT, { ...proposal(longText), summary: '起草人首轮私有说明' })
    assert.equal(first.status, 'reviewing')
    assert.equal((await wait(first.reviewId)).status, 'need_info')
    const request = h.adapter.requests.find(item => messages(item).includes(first.proposalDigest))
    assert.ok(request)
    assert.deepEqual((request.tools ?? []).map(tool => tool.name).sort(), ['assistant_history_read', 'assistant_mind_read', 'read', VERDICT])
    assert.doesNotMatch(readOnlyPreset, /id: (?:tool-bash|tool-pwsh|agent-instructions|goal|schedule|subagent|workflow)\b/)
    assert.match(readOnlyPreset, /id: tool-fs-search/)
    assert.match(readOnlyPreset, /id: compaction/)
    assert.match(messages(request), /原有人格/)
    assert.match(messages(request), /原有认知/)
    assert.match(messages(request), /原有事实/)
    assert.match(messages(request), /测试读者每轮开始读取/)
    assert.match(messages(request), /改前全文/)
    assert.match(messages(request), /逐字原话/)
    assert.match(messages(request), /dsh:writer:9/)
    assert.doesNotMatch(messages(request), /写入方对话历史不许泄露|起草人首轮私有说明/)
    assert.equal(seen.starts[0].count, 0)
    assert.equal(seen.starts[0].parent, undefined)
    assert.deepEqual(seen.limits.map(x => x[1]), ['read-only', 'never'])
    assert.deepEqual(seen.flush, ['writer'])
    assert.equal(h.ctx.agents.get(seen.starts[0].id), undefined)
    await assert.rejects(call(VERDICT, { verdict: 'pass', proposalDigest: first.proposalDigest, summary: '冒用' }), /无权/)
    await assert.rejects(call(APPLY, { reviewId: first.reviewId }), /不允许/)

    h.adapter.scripts.push(verdictScript('pass', '旧裁决', () => first.proposalDigest), () => textReply('第二轮原文'))
    const second = await call(REPLY, { reviewId: first.reviewId, rebuttal: '补证据', ...proposal(longText + '修订') })
    assert.notEqual(second.proposalDigest, first.proposalDigest)
    assert.equal((await wait(first.reviewId, 2)).status, 'failed')
    assert.equal(ended(first.reviewId, 1).status, 'need_info')
    assert.equal(seen.starts[1].id, seen.starts[0].id)
    assert.equal(seen.starts[1].source, 'resume')
    assert.equal(h.ctx.agents.get(seen.starts[0].id), undefined)
    await assert.rejects(call(APPLY, { reviewId: first.reviewId }), /不允许/)

    h.adapter.scripts.push(verdictScript('pass', '已核对新版'), () => textReply('第三轮原文'))
    const third = await call(REPLY, { reviewId: first.reviewId, rebuttal: '继续答辩' })
    assert.equal(third.proposalDigest, second.proposalDigest)
    assert.equal((await wait(first.reviewId, 3)).status, 'passed')
    assert.equal((await call(APPLY, { reviewId: first.reviewId })).status, 'applied')
    assert.equal(await readFile(join(root, 'rules.md'), 'utf8'), longText + '修订')
    assert.equal(await h.ctx.sessionPersistence.stat(seen.starts[0].id), undefined)
    assert.equal(seen.failures.filter(entry => entry.kind === 'rule-review/failed').length, 1)
    await waitFor(async () => (await h.inputMessages('writer')).some(message => message.source?.kind === 'wait-ended'
        && JSON.stringify(message.content).includes(first.reviewId + ':r2')
        && JSON.stringify(message.content).includes(REPLY)), '第 2 轮等待唤醒写入方', 240)
})

test('免审阈值按整批计算，恰好 30 码点直接落盘', async t => {
    const { call, root, wait } = await setup(t)
    const create = (one, two) => ({ files: [{ path: 'rules.md', text: one }, { path: 'other.md', text: two }] })
    const tiny = { files: [{ path: 'rules.md', edits: [{ old: '首', new: '新' + '文'.repeat(14) }] },
        { path: 'other.md', edits: [{ old: '第', new: '规' + '矩'.repeat(12) }] }] }
    const exempt = await call(SUBMIT, tiny)
    assert.equal(exempt.status, 'applied_exempt')
    assert.match(await readFile(join(root, 'rules.md'), 'utf8'), /^新文/)
    const [left, right] = await Promise.all(['rules.md', 'other.md'].map(file => readFile(join(root, file), 'utf8')))
    const review = await call(SUBMIT, create('A'.repeat(15) + left, 'B'.repeat(16) + right))
    assert.equal(review.status, 'reviewing')
    assert.equal(review.changedChars, 31)
    assert.equal((await wait(review.reviewId)).status, 'failed')
})

test('缺提示词和 Astra 启动错误均经等待返回 failed', async t => {
    const absent = await setup(t, { prompt: false })
    const one = await absent.call(SUBMIT, proposal(longText))
    assert.match((await absent.wait(one.reviewId)).text, /提示词缺失/)
    assert.equal(absent.seen.starts.length, 0)
    assert.equal(absent.seen.failures.at(-1).kind, 'rule-review/failed')
    const broken = await setup(t, { config: { reviewer: { preset: '不存在的预设', ...ROUTE } } })
    const two = await broken.call(SUBMIT, proposal(longText))
    assert.equal((await broken.wait(two.reviewId)).status, 'failed')
    assert.equal(broken.seen.failures.at(-1).kind, 'rule-review/failed')
})

test('预设有写工具时禁止开轮，轮次超时会放掉 Agent 并唤回失败', async t => {
    const unsafe = await setup(t, { config: { reviewer: { preset: 'development-fake-writable', ...ROUTE } } })
    const blocked = await unsafe.call(SUBMIT, proposal(longText))
    assert.match((await unsafe.wait(blocked.reviewId)).text, /未授权工具.*write/)
    assert.equal(unsafe.h.adapter.requests.length, 0)

    const s = await setup(t, { config: { reviewer: { preset: 'rule-review', ...ROUTE, timeoutMinutes: 0.005 } } })
    s.h.adapter.scripts.push(async function* ({ signal }) {
        await new Promise(resolve => {
            if (signal.aborted) resolve()
            else signal.addEventListener('abort', resolve, { once: true })
        })
    })
    const timed = await s.call(SUBMIT, proposal(longText))
    assert.equal((await s.wait(timed.reviewId)).status, 'failed')
    assert.equal(s.seen.starts.length, 1)
    assert.equal(s.h.ctx.agents.get(s.seen.starts[0].id), undefined)
})

test('MCP 外部调用方走 mind 门禁，结局交回外部等待收件箱', async t => {
    const { h, root, originals, wait, seen } = await setup(t)
    const home = join(h.root, 'home')
    const credentials = await h.ctx.plugin(Credentials.default ?? Credentials, {
        path: join(home, 'development-fake-credentials.json'), dshHome: home, watch: false,
    })
    t.after(() => credentials.dispose())
    const caller = await h.ctx.core._parts.external.register({ name: 'development-fake-mcp', readOnly: false })
    const endpoint = await h.ctx.core.toolEndpoint.open(caller.sessionId)
    const base = await h.ctx.core.content.read('long-term-cognition.md')
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + caller.token },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'assistant_cognition_update',
            arguments: { text: longText, baseHash: base.hash, summary: '外部提案' } } }),
    })
    const { result } = await response.json()
    assert.equal(result.isError, true)
    const reviewId = /评审单 ([\w-]+)/.exec(result.content[0].text)?.[1]
    assert.ok(reviewId)
    assert.equal(await readFile(join(root, 'long-term-cognition.md'), 'utf8'), originals['long-term-cognition.md'])
    assert.equal((await wait(reviewId)).status, 'failed')
    assert.deepEqual(seen.flush, [caller.sessionId])
    const external = { kind: 'external', name: 'development-fake-mcp', readOnly: false }
    assert.ok(h.ctx.core.waits.unsettled(external).some(row => row.ref === reviewId + ':r1'))
})

test('漂移时整批拒写；免审与通过的稳定人格都保持本人发布，只有批准生效推进水位', async t => {
    const s = await setup(t)
    const { h, call, root, originals, wait } = s
    h.adapter.scripts.push(verdictScript('pass', '通过'), () => textReply('审完'))
    const batch = await call(SUBMIT, { files: [{ path: 'rules.md', text: longText }, { path: 'other.md', text: '乙\n' }] })
    await wait(batch.reviewId)
    await writeFile(join(root, 'other.md'), '外侧变更')
    const drifted = await call(APPLY, { reviewId: batch.reviewId })
    assert.equal(drifted.status, 'base_changed')
    assert.equal(await readFile(join(root, 'rules.md'), 'utf8'), originals['rules.md'])
    const wrong = { ...writer, sessionId: 'other-session' }
    const wrongAgent = { session: { id: wrong.sessionId, header: {} } }
    await assert.rejects(call(APPLY, { reviewId: batch.reviewId }, wrongAgent), /当前会话发起/)

    const exempt = await call(SUBMIT, { files: [{ part: 'personality', personaKind: 'stable', edits: [{ old: '原有', new: '新的' }] }] })
    assert.equal(exempt.status, 'candidate_created_exempt')
    assert.equal(await readFile(join(root, 'personality.md'), 'utf8'), originals['personality.md'])

    h.adapter.scripts.push(verdictScript('pass', '已审人格'), () => textReply('审完'))
    const original = await h.ctx.core.content.read('personality.md')
    const review = await call(SUBMIT, { files: [{ path: 'personality.md', text: longText, baseHash: original.hash }] })
    assert.equal((await wait(review.reviewId)).status, 'passed')
    const requestFor = digest => h.adapter.requests.find(item => messages(item).includes(digest))
    assert.match(messages(requestFor(review.proposalDigest)), /逐字原话/)
    const result = await call(APPLY, { reviewId: review.reviewId })
    assert.equal(result.status, 'candidate_created')
    const { candidate, confirmPhrase } = result.candidate
    assert.equal(await readFile(join(root, 'personality.md'), 'utf8'), originals['personality.md'])
    const pending = await call(SUBMIT, proposal(longText + '发布前'))
    await wait(pending.reviewId)
    assert.match(messages(requestFor(pending.proposalDigest)), /逐字原话/)
    await assert.rejects(call('assistant_persona_decide', { candidate, decision: 'confirm' }), /用户本人/)
    s.agent.followup(createUserMessage({ content: [{ type: 'text', text: confirmPhrase }],
        source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds('writer')).length === 1, '本人确认')
    assert.equal((await call('assistant_persona_decide', { candidate, decision: 'confirm' })).state, 'confirmed')
    assert.equal(await readFile(join(root, 'personality.md'), 'utf8'), longText + '\n')
    const confirmed = await call(SUBMIT, proposal(longText + '发布后'))
    await wait(confirmed.reviewId)
    assert.doesNotMatch(messages(requestFor(confirmed.proposalDigest)), /逐字原话/)
})

test('常驻记忆通过评审后落盘，生效结果即时提示超限文件', async t => {
    const { h, call, root, originals, wait } = await setup(t, {
        coreConfig: { sizeLimits: { limits: { 'mind.standing': 48 } } },
    })
    const path = 'standing-memory.md'
    const text = '常驻事实'.repeat(11) + '🙂'.repeat(4)
    const { hash: baseHash } = await h.ctx.core.content.read(path)
    h.adapter.scripts.push(verdictScript('pass', '已审常驻记忆'), () => textReply('审完'))

    const review = await call(SUBMIT, { files: [{ path, text, baseHash }], summary: '整理常驻记忆' })
    assert.equal(review.status, 'reviewing')
    assert.equal((await wait(review.reviewId)).status, 'passed')
    assert.equal(await readFile(join(root, path), 'utf8'), originals[path])

    const result = await call(APPLY, { reviewId: review.reviewId })
    assert.equal(result.status, 'applied')
    assert.equal(await readFile(join(root, path), 'utf8'), text + '\n')
    assert.match(result.note, /^standing-memory\.md：超出篇幅上限 48 字（现在 49 字），已写入/m)
})

for (const mixed of [false, true]) {
    test(mixed ? '已通过的混合批次提交追踪文件并保留忽略文件' : '已通过的旧单落盘忽略文件并标明未入版本库', async t => {
        const { h, root, call, enable } = await setup(t, { mount: false })
        const ignored = 'workspace/聊天skill/skill.md'
        const tracked = 'standing-memory.md'
        await mkdir(join(root, 'workspace/聊天skill'), { recursive: true })
        await writeFile(join(root, ignored), '原有聊天规则。\n')
        const content = h.ctx.core.content
        await content.sweep()
        const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
        assert.equal(git('rev-parse', '--show-prefix').trim(), '')
        git('check-ignore', '-q', '--', ignored)
        const previousHead = git('rev-parse', 'HEAD').trim()

        const paths = mixed ? [tracked, ignored] : [ignored]
        const files = []
        let changedChars = 0
        for (const contentPath of paths) {
            const path = canonicalPath(contentPath, root)
            const { hash: baseHash, text: beforeText } = await content.read(contentPath)
            const afterText = beforeText + longText + '\n'
            const { diff, changedChars: count } = diffOf(beforeText, afterText, path)
            files.push({ path, contentPath, baseHash, afterHash: hashOf(afterText), beforeText, afterText, diff,
                audience: '虚构测试读者', stable: false })
            changedChars += count
        }
        const identities = files.map(file => [file.path, file.baseHash, file.afterHash, file.stable])
        const digest = hashOf(JSON.stringify(identities))
        const reviewId = 'development_fake-passed-ignored-path'
        const summary = '已核对修改'
        const store = await openReviewStore(h.ctx)
        await store.table('reviews').put(reviewId, {
            reviewId, writer, writerSessionId: 'writer', cwd: root, reviewerSessionId: 'development_fake-prior-reviewer',
            state: 'passed', round: 1, currentDigest: digest, approvedDigest: digest, changedChars, files, summary,
            rounds: [{ round: 1, proposalDigest: digest, state: 'passed',
                verdict: { verdict: 'pass', proposalDigest: digest, summary }, opinion: '虚构通过意见' }],
        })
        await store.close?.()
        await enable()

        const result = await call(APPLY, { reviewId })
        assert.equal(result.status, 'applied', JSON.stringify(result))
        assert.deepEqual(result.applied, files.map(file => file.path))
        assert.deepEqual(result.untracked, [canonicalPath(ignored, root)])
        assert.match(result.note, /未入版本库/)
        const applied = h.ctx.storageDomain.get(domainSpec.name).table('reviews').get(reviewId)
        assert.equal(applied.state, 'applied')
        assert.equal(applied.files.at(-1).contentPath, ignored)
        for (const file of files) assert.equal(await readFile(file.path, 'utf8'), file.afterText)
        assert.equal(git('ls-files', '--', ignored).trim(), '')
        if (mixed) {
            assert.equal(result.commit, git('rev-parse', 'HEAD').trim().slice(0, 12))
            assert.equal(git('rev-parse', 'HEAD^').trim(), previousHead)
            assert.equal(git('show', '--name-only', '--format=', 'HEAD').trim(), tracked)
            assert.equal(git('show', `HEAD:${tracked}`), files[0].afterText)
        } else {
            assert.equal(result.commit, undefined)
            assert.equal(git('rev-parse', 'HEAD').trim(), previousHead)
        }
    })
}

test('重启把已登记的 reviewing 交回 failed，并可上升中枢而不写文件', async t => {
    const s = await setup(t, { mount: false })
    const { h, call, root, originals, wait, enable } = s
    const store = await openReviewStore(h.ctx)
    const reviewId = 'development_fake-restart'
    const remove = h.ctx.core.waits.declareKind({ kind: 'rule-review', refIsUnique: true,
        describe: '测试等待', validate: () => true, fullText: () => '测试等待' })
    await h.ctx.core.waits.register({ kind: 'rule-review', ref: reviewId + ':r1' }, writer)
    remove()
    await store.table('reviews').put(reviewId, {
        reviewId, writer, writerSessionId: 'writer', cwd: root, reviewerSessionId: 'session-development-fake-interrupted',
        state: 'reviewing', round: 1, currentDigest: 'development_fake-digest', approvedDigest: null, changedChars: 31,
        files: [], summary: '进程重启样本', rounds: [],
    })
    await store.close?.()
    await enable()
    assert.match((await wait(reviewId)).text, /Host 重启中断/)
    assert.equal((await call(ESCALATE, { reviewId, reason: '确有必要' })).status, 'escalated')
    assert.equal(await readFile(join(root, 'rules.md'), 'utf8'), originals['rules.md'])
    await assert.rejects(call(APPLY, { reviewId }), /不允许/)
})

test('按路径提交仍受会话收窄策略（core.sessionPolicy）约束，不绕过目录禁写', async t => {
    const { h, call, root, originals } = await setup(t)
    const off = h.ctx.core.sessionPolicy.add(sessionId => (
        sessionId === 'writer' ? { deny: [{ kinds: ['write', 'edit'], under: root }] } : null
    ))
    t.after(() => off())
    await assert.rejects(call(SUBMIT, { files: [{ path: 'rules.md', text: '小改\n' }] }), /会话收窄策略/)
    assert.equal(await readFile(join(root, 'rules.md'), 'utf8'), originals['rules.md'])
})
