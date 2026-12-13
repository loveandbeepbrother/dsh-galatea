// @runs-on: both
/**
 * 执行方接到框架核心上：装上框架真实的核心和上游真实的设施，看执行方登记了什么、核心怎么认它。
 * 需要开轮的用例给 Agent SDK 一段模拟输出，其余用例使用占位 SDK。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as ExecutorModule from '../index.js'
import { QUOTA_SOURCE, SURFACE_SOURCE } from '../plan.js'
import { repliesDomainSpec } from '../../framework/core/replies.js'
import { SessionId, createUserMessage, makeHarness, memoryPressure, waitFor, withTimeout } from '../../framework/test/harness.mjs'

import * as ContextModule from '../../framework/context/index.js'
import * as SearchModule from '../../framework/search/index.js'
import { DEFAULT_HINT } from '../../framework/search/first.js'
import { settingsCall } from '../../framework/test/context-settings-helper.mjs'

const sdkEntry = fileURLToPath(new URL('./fixtures/placeholder-sdk.mjs', import.meta.url))
const BY = Object.freeze({ kind: 'program', plugin: 'test' })

async function withExecutor(t, config = { auth: 'existing-login' }) {
    const h = await makeHarness(t)
    const fiber = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry, defaultCwd: h.root, ...config })
    t.after(() => fiber.dispose())
    return h
}

test('内存守护 95% 保留有后台任务的 SDK 进程，98% 只关闭被停会话的进程', async t => {
    const pressure = memoryPressure()
    const h = await makeHarness(t, { coreDeps: pressure.deps, coreConfig: { memoryGuard: { reportOnly: false } } })
    const sdkPath = join(h.root, 'development-fake-memory-guard-sdk.mjs')
    await writeFile(sdkPath, `
export const closed = []

export function query({ prompt, options }) {
    const interrupted = Promise.withResolvers()
    async function* outputs() {
        yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'development-fake-background' }] }
        let turns = 0
        for await (const { uuid } of prompt) {
            turns += 1
            if (options.model === 'opus' && turns === 2) await interrupted.promise
            yield { type: 'result', subtype: 'success', result: '好了', user_message_uuids: [uuid] }
        }
    }
    return Object.assign(outputs(), {
        async interrupt() { interrupted.resolve() },
        close() {
            closed.push(options.model)
            interrupted.resolve()
        },
    })
}
`)
    const sdk = await import(pathToFileURL(sdkPath).href)
    const fiber = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => fiber.dispose())
    const send = (agent, text) => agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    const agents = new Map()
    for (const [id, model] of [['cc-stop', 'opus'], ['cc-keep', 'sonnet']]) {
        const handle = await h.ctx.agents.create({
            sessionId: SessionId(id), meta: { cwd: h.root, agentPreset: 'plain-preset' },
            agentOptions: { provider: 'agent-sdk', model },
            setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, 'plain-preset') },
        })
        t.after(() => handle.dispose())
        await h.ctx.core.sessions.assign(id, 'worker', { label: '项目会话', by: BY })
        agents.set(id, handle.agent)
        send(handle.agent, '开始后台工作')
        await waitFor(async () => (await h.turnEnds(id)).at(-1)?.data.reason.kind === 'completed', `${id} 首轮完成`)
        await handle.agent.whenIdle()
        const { busy, background, backgroundJobs } = await h.ctx.core.executors.activity(id)
        assert.deepEqual({ busy, background, backgroundJobs }, {
            busy: false,
            background: 1,
            backgroundJobs: [{ id: 'development-fake-background', source: 'agent-sdk', kind: 'task', summary: '', startedAt: null }],
        })
    }

    pressure.free = 40
    await pressure.tick()
    assert.deepEqual(sdk.closed, [])

    send(agents.get('cc-stop'), '等到本轮被中止')
    await waitFor(async () => (await h.ctx.core.executors.activity('cc-stop')).busy, '目标 SDK 已开始下一轮')
    pressure.free = 10
    await pressure.tick()
    await waitFor(async () => (await h.turnEnds('cc-stop')).at(-1)?.data.reason.kind === 'aborted', '目标会话轮被中止')
    await waitFor(() => sdk.closed.length > 0, '目标 SDK 进程关闭')
    assert.deepEqual(sdk.closed, ['opus'])
    assert.equal((await h.ctx.core.executors.activity('cc-keep')).background, 1)
})

test('SDK 知会：下一轮带入，成功后签收，后续轮不再收到', async (t) => {
    const h = await makeHarness(t)
    const sdkPath = join(h.root, 'notice-sdk.mjs')
    const seen = []
    globalThis.__noticeSdkInputs = seen
    t.after(() => { delete globalThis.__noticeSdkInputs })
    await writeFile(sdkPath, [
        'export async function* query({ prompt, options }) {',
        '    for await (const message of prompt) {',
        '        const submit = options.hooks.UserPromptSubmit[0].hooks[0]',
        "        const submitted = await submit({ prompt: 'development_fake SDK 提问' })",
        "        globalThis.__noticeSdkInputs.push(submitted.hookSpecificOutput?.additionalContext ?? '')",
        "        yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: '好了' }], usage: { input_tokens: 1, output_tokens: 1 } } }",
        "        yield { type: 'result', subtype: 'success', is_error: false, result: '好了', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }",
        '    }',
        '}',
    ].join('\n'))
    const fiber = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => fiber.dispose())
    const id = 'cc-notice'
    const handle = await h.ctx.agents.create({
        sessionId: SessionId(id), meta: { cwd: h.root, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'agent-sdk', model: 'opus' },
        setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, 'plain-preset') },
    })
    t.after(() => handle.dispose())
    await h.ctx.core.sessions.setHub(id, { by: BY })
    await h.ctx.core.attach('hub', 'notice', 'development_fake SDK 知会正文', {
        speaker: { kind: 'external', name: 'development-fake-external' },
    })
    assert.equal(seen.length, 0)
    for (const [index, input] of ['第一轮', '第二轮'].entries()) {
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: input }], source: { kind: 'user' } }))
        await waitFor(async () => (await h.turnEnds(id)).length === index + 1, input)
        await handle.agent.whenIdle()
        assert.equal((await h.turnEnds(id)).at(-1).data.reason.kind, 'completed')
        assert.equal(seen[index].includes('development_fake SDK 知会正文'), index === 0)
        await waitFor(() => !h.ctx.core.pending('hub', 'notice'), 'SDK 知会已签收')
    }
    assert.match(seen[0], /^（以下来自外部调用方 development-fake-external，[^\n]*不是用户本人发言[^\n]*\n[^\n]*知会[^\n]*不用回[^\n]*\ndevelopment_fake SDK 知会正文$/m)
    assert.doesNotMatch(seen[0], /【知会·/)
})

test('设置变更接 SDK 正式登记能力：已加载会话下一次 query 用新线，另一个会话不变', async t => {
    const h = await makeHarness(t)
    const sdkPath = join(h.root, 'development-fake-settings-sdk.mjs')
    globalThis.__contextSettingsQueries = []
    t.after(() => { delete globalThis.__contextSettingsQueries })
    await writeFile(sdkPath, [
        'export async function* query({ prompt, options }) {',
        '    globalThis.__contextSettingsQueries.push(options.settings.autoCompactWindow)',
        '    for await (const message of prompt) {',
        "        yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: '好了' }], usage: { input_tokens: 1, output_tokens: 1 } } }",
        "        yield { type: 'result', subtype: 'success', is_error: false, result: '好了', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }",
        '        return',
        '    }',
        '}',
    ].join('\n'))
    const executor = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => executor.dispose())
    const context = await h.ctx.plugin(ContextModule, { fallbackCompactAt: 0 })
    t.after(() => context.dispose())
    const agents = new Map()
    for (const id of ['cc-a', 'cc-b']) {
        const handle = await h.ctx.agents.create({
            sessionId: SessionId(id), meta: { cwd: h.root, agentPreset: 'plain-preset' },
            agentOptions: { provider: 'agent-sdk', model: 'opus' },
            setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, 'plain-preset') },
        })
        t.after(() => handle.dispose())
        agents.set(id, handle.agent)
        await h.ctx.sessions.flush(handle.agent.session)
        await h.ctx.context.usage(id)
    }
    const set = (id, value) => settingsCall(h, { action: 'set', scope: 'session', id, name: 'context.fallbackCompactAt', value })
    const turn = async id => {
        await new Promise(resolve => setTimeout(resolve, 30))
        const before = (await h.turnEnds(id)).length
        agents.get(id).followup(createUserMessage({ content: [{ type: 'text', text: `测试 ${before}` }], source: { kind: 'user' } }))
        await waitFor(async () => (await h.turnEnds(id)).length === before + 1, 'SDK 轮末')
    }
    await turn('cc-a')
    await turn('cc-b')
    assert.deepEqual(globalThis.__contextSettingsQueries, [undefined, undefined], 'profile 零兜底线保持 SDK 不传 autoCompactWindow 的原语义')
    globalThis.__contextSettingsQueries.length = 0
    await set('cc-a', 120_000)
    await set('cc-b', 240_000)
    await turn('cc-a')
    await turn('cc-b')
    assert.deepEqual(globalThis.__contextSettingsQueries, [120_000, 240_000])
    await set('cc-a', 180_000)
    await turn('cc-a')
    await turn('cc-b')
    assert.deepEqual(globalThis.__contextSettingsQueries, [120_000, 240_000, 180_000, 240_000])
    await settingsCall(h, { action: 'clear', scope: 'session', id: 'cc-a', name: 'context.fallbackCompactAt' })
    await turn('cc-a')
    await turn('cc-b')
    assert.deepEqual(globalThis.__contextSettingsQueries.slice(-2), [undefined, 240_000], '清覆盖继承 profile 零值，不残留旧正整数线，也不串到另一个会话')
})

test('交接 resume true：Agent SDK 真换绑定并等 ready 后，新对话自动收到提示和整理后的文档', async (t) => {
    const h = await makeHarness(t)
    const sdkPath = join(h.root, 'development-fake-resume-sdk.mjs')
    globalThis.__handoffResumeSeen = []
    t.after(() => { delete globalThis.__handoffResumeSeen })
    await writeFile(sdkPath, [
        'export async function* query({ prompt, options }) {',
        '    for await (const message of prompt) {',
        "        const context = await options.hooks.UserPromptSubmit[0].hooks[0]({ hook_event_name: 'UserPromptSubmit', prompt: message.message.content })",
        '        globalThis.__handoffResumeSeen.push({ message, context })',
        "        yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: '继续了' }], usage: { input_tokens: 1, output_tokens: 1 } } }",
        "        yield { type: 'result', subtype: 'success', is_error: false, result: '继续了', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }",
        '        return',
        '    }',
        '}',
    ].join('\n'))
    const executor = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => executor.dispose())
    const context = await h.ctx.plugin(ContextModule, { remindFrom: 0 })
    t.after(() => context.dispose())
    const handle = await withTimeout(h.ctx.agents.create({
        sessionId: SessionId('cc-resume'),
        meta: { cwd: h.root, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'agent-sdk', model: 'opus' },
        setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, 'plain-preset') },
    }), 'create cc-resume')
    t.after(() => handle.dispose())
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '先做一轮' }], source: { kind: 'user' } }))
    await waitFor(async () => (await h.turnEnds('cc-resume')).length === 1, '旧对话一轮')
    globalThis.__handoffResumeSeen.length = 0
    const document = join(h.root, '交接.md')
    await writeFile(document, '整理之前')
    let release
    const ready = new Promise(resolve => { release = resolve })
    assert.deepEqual(await h.ctx.context.handoff('cc-resume', document, { ready, resume: true }), { scheduled: true })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal((await h.userMessages('cc-resume')).filter(item => item.source.kind === ContextModule.HANDOFF_RESUME_SOURCE).length, 0, '整理未完成，不交提示')
    await writeFile(document, '整理之后：继续推')
    release()
    await waitFor(async () => (await h.turnEnds('cc-resume')).length === 2, '新对话自动一轮')
    const messages = (await h.userMessages('cc-resume')).filter(item => item.source.kind === ContextModule.HANDOFF_RESUME_SOURCE)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].source.kind, ContextModule.HANDOFF_RESUME_SOURCE)
    const text = messages[0].content.map(block => block.text).join('\n')
    assert.ok(text.includes(document) && text.includes('已换新对话'))
    const transcript = JSON.stringify(await h.events('cc-resume'))
    assert.ok(transcript.includes('继续了'))
    const received = JSON.stringify(globalThis.__handoffResumeSeen)
    assert.ok(received.includes('整理之后：继续推') && received.includes('已换新对话') && received.includes(document.replaceAll('\\', '\\\\')), received)
    assert.ok(!received.includes('整理之前'))
})

test('正式 SDK 声明与实际 query 的末端自定义环境保真一致', async t => {
    for (const platform of ['win32', 'linux']) {
        const h = await makeHarness(t)
        const sdkPath = join(h.root, `development_fake_env_${platform}.mjs`)
        globalThis.__developmentFakeResourceEnv = null
        t.after(() => { delete globalThis.__developmentFakeResourceEnv })
        await writeFile(sdkPath, [
            'export async function* query({ prompt, options }) {',
            '  globalThis.__developmentFakeResourceEnv = options.env.DEVELOPMENT_FAKE_CUSTOM;',
            '  for await (const message of prompt) {',
            "    yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: 'development_fake_reply' }], usage: { input_tokens: 1, output_tokens: 1 } } }",
            "    yield { type: 'result', subtype: 'success', is_error: false, result: 'development_fake_reply', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }",
            '    return', '  }', '}',
        ].join('\n'))
        const fiber = await h.ctx.plugin({ name: `development_fake_sdk_${platform}`, inject: ExecutorModule.inject,
            apply: ctx => ExecutorModule.apply(ctx, ExecutorModule.Config({ sdkEntry: sdkPath, auth: 'existing-login', defaultCwd: h.root }), { platform }) })
        t.after(() => fiber.dispose())
        const id = `development_fake_sdk_${platform}`
        h.ctx.core.sessionPolicy.add(candidate => candidate === id ? { env: { DEVELOPMENT_FAKE_CUSTOM: 'development_fake_value' } } : undefined)
        const handle = await h.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: h.root, agentPreset: 'plain-preset' },
            agentOptions: { provider: 'agent-sdk', model: 'opus' }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
        t.after(() => handle.dispose())
        assert.deepEqual(await h.ctx.core.executors.resourceGuardOf(id), { executorId: 'agent-sdk', processTreeMemoryLimit: platform === 'win32', sessionMemoryLimit: platform === 'win32', sessionEnv: true })
        assert.equal(h.ctx.core.executors.hasFor('agent-sdk', 'processDeny'), true)
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'development_fake_prompt' }], source: { kind: 'user' } }))
        await waitFor(async () => (await h.turnEnds(id)).length === 1, 'development_fake SDK query 完成')
        assert.equal(globalThis.__developmentFakeResourceEnv, 'development_fake_value')
        await fiber.dispose()
    }
})

test('执行方登记：agent-sdk 路由的会话归它，并登记轮中插话和用户级 skill 能力', async (t) => {
    const h = await withExecutor(t)
    const listed = h.ctx.core.executors.list().find(entry => entry.id === 'agent-sdk')
    assert.ok(listed, '登记了')
    assert.ok(listed.optional.includes('quotaGate') && !listed.optional.includes('endCheck') && listed.optional.includes('resume'))
    // 免判来源：后台自己开的一轮用的就是 surface() 交进会话时盖的那个来源（plan.js 的 SURFACE_SOURCE）。
    assert.ok(listed.optional.includes('surface'))
    // 五个时机的核对都由执行方自己在 Claude Code 的钩子里调，所以都在可选能力里声明。
    assert.ok(listed.optional.includes('hooks'), '登记了 hooks')
    assert.ok(listed.optional.includes('finalDisplay'), '登记了定稿显示能力')
    for (const capability of ['steer', 'steerSeen', 'skills', 'skillFilter']) assert.ok(listed.optional.includes(capability), capability)
    assert.ok(listed.optional.includes('boundary') && listed.optional.includes('handoffTurn'), '认得 DSH 边界、切走前能写交接')

    const handle = await withTimeout(h.ctx.agents.create({
        sessionId: SessionId('cc-session'),
        meta: { cwd: h.root, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'agent-sdk', model: 'opus' },
        setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, 'plain-preset') },
    }), 'create cc-session')
    t.after(() => handle.dispose())
    assert.equal((await h.ctx.core.executors.executorOf('cc-session')).id, 'agent-sdk')
    assert.equal((await h.ctx.core.executors.executorOf('cc-session')).optional.surface.source, SURFACE_SOURCE, '免判来源就是它交进会话用的那个')
    assert.equal(await h.ctx.core.quota.state('cc-session'), 'ok', '闸门没关')
    assert.equal(await h.ctx.core.executors.has('cc-session', 'steer'), true)
    assert.equal(await h.ctx.core.executors.steerState('cc-session', { messageId: 'not-queued' }), 'deferred')
    for (const event of ['turnStart', 'toolBefore', 'toolAfter', 'turnEnd', 'turnSettled']) {
        assert.equal(await h.ctx.core.executors.has('cc-session', `hooks.${event}`), true, event)
    }
})

test('登录方式必填、没有默认值：没选或选了 api-key 却没给 key 时照样登记，但启动时报一次；api-key 时去掉订阅令牌', async (t) => {
    const { authProblem, processEnv } = ExecutorModule
    assert.match(authProblem({ env: {} }), /还没选登录方式/)
    assert.match(authProblem({ auth: 'api-key', env: {} }), /没有 ANTHROPIC_API_KEY/)
    assert.equal(authProblem({ auth: 'api-key', env: { ANTHROPIC_API_KEY: 'sk-test' } }), null)
    assert.equal(authProblem({ auth: 'existing-login', env: {} }), null)
    const keyed = processEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'o' }, { auth: 'api-key', env: { ANTHROPIC_API_KEY: 'sk-test' } })
    assert.deepEqual(keyed, { ANTHROPIC_API_KEY: 'sk-test' }, 'api-key 时只按 key 认证')
    assert.deepEqual(processEnv({ X: '1' }, { auth: 'existing-login', env: { Y: '2' } }), { X: '1', Y: '2' })
    assert.deepEqual(ExecutorModule.claudeDeny([]), [])

    const reports = []
    const h = await makeHarness(t)
    h.ctx.core.onReport(entry => reports.push(entry))
    const fiber = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry, defaultCwd: h.root })
    t.after(() => fiber.dispose())
    assert.ok(h.ctx.core.executors.list().some(entry => entry.id === 'agent-sdk'), '照样登记')
    assert.ok(reports.some(entry => entry.kind === 'agent-sdk/auth-unset' && /还没选登录方式/.test(entry.text)))
})

test('Windows 禁止规则翻成 Claude Code 路径，读/搜与写/改去重', { skip: process.platform !== 'win32' }, () => {
    const { claudeDeny, ruleRoot } = ExecutorModule
    assert.equal(ruleRoot('D:\\demo\\home\\'), '//d/demo/home')
    assert.equal(ruleRoot('D:/demo/home'), '//d/demo/home')
    assert.deepEqual(claudeDeny([
        { kinds: ['read', 'search', 'write', 'edit'], under: 'D:\\demo\\home' },
        { kinds: ['search'], under: 'D:\\demo\\other' },
        { kinds: ['edit'], under: 'D:/demo/home' },
        { kinds: ['shell'], under: 'D:\\demo\\third' },
    ]), ['Read(//d/demo/home/**)', 'Edit(//d/demo/home/**)', 'Read(//d/demo/other/**)'])
})

test('核心的会话收窄策略传到 SDK：skill 名单、禁读写规则和环境变量', async (t) => {
    const h = await makeHarness(t)
    // development_fake SDK 收到启动选项后正常答一轮。
    const sdkPath = join(h.root, 'policy-sdk.mjs')
    await writeFile(sdkPath, [
        'export async function* query({ prompt, options }) {',
        '    for await (const message of prompt) {',
        '        globalThis.__policySeen = { permissions: options.settings?.permissions ?? null, threads: options.env?.OMP_NUM_THREADS ?? null, skills: options.skills }',
        "        yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: '好' }], usage: { input_tokens: 1, output_tokens: 1 } } }",
        "        yield { type: 'result', subtype: 'success', is_error: false, result: '好', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }",
        '        return',
        '    }',
        '}',
    ].join('\n'))
    const allowedSkill = 'development-fake:review'
    const fiber = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, {
        sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login',
        env: { CLAUDE_CONFIG_DIR: h.root }, pluginSkills: [allowedSkill, 'development-fake:draft'],
    })
    t.after(() => fiber.dispose())
    const under = join(h.root, 'kept-away')
    const deny = [{ kinds: ['read', 'search', 'write', 'edit'], under }]
    h.ctx.core.sessionPolicy.add(sessionId => (sessionId === 'cc-policy'
        ? { skills: [allowedSkill], deny, env: { OMP_NUM_THREADS: '2' } }
        : undefined))
    t.after(() => { delete globalThis.__policySeen })
    delete globalThis.__policySeen
    const handle = await withTimeout(h.ctx.agents.create({
        sessionId: SessionId('cc-policy'),
        meta: { cwd: h.root, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'agent-sdk', model: 'opus' },
        setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, 'plain-preset') },
    }), 'create cc-policy')
    t.after(() => handle.dispose())
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '看一眼' }], source: { kind: 'user' } }))
    await waitFor(() => globalThis.__policySeen !== undefined, '一轮跑到 SDK')
    assert.deepEqual(globalThis.__policySeen, {
        permissions: { deny: ExecutorModule.claudeDeny(deny) }, threads: '2', skills: [allowedSkill],
    })
})

test('执行方自己放进会话的两种消息登记成提问、不用核心再标；额度恢复后先唤醒的是核心的中枢', async (t) => {
    const h = await withExecutor(t)
    for (const kind of [SURFACE_SOURCE, QUOTA_SOURCE]) {
        assert.equal(h.ctx.core.classify({ source: { kind } }), 'prompt', kind)
        assert.equal(h.ctx.core.sourceAudience({ source: { kind } }), 'all')
    }
    await h.ctx.core.sessions.setHub('main', { by: BY })
    assert.equal(h.ctx.core.sessions.hub(), 'main')
})

test('经历库在时，执行方把它拉起的进程记录注册成来源：按进程归属表放进它服务的 DSH 会话；查不到的程序记录报出来，用户直接运行的 Claude Code 的记录不管', async (t) => {
    const { mkdir, writeFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const ExperienceModule = await import('../../framework/experience/index.js')
    const h = await makeHarness(t)
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    const domain = await h.ctx.storageDomain.open(ExecutorModule.processesDomainSpec)
    await domain.table('processes').put('claude-abc', { sessionId: 'dsh-main', at: 1 })
    await domain.close?.()
    const project = join(h.root, 'cc-projects', 'D--work')
    await mkdir(project, { recursive: true })
    const at = second => new Date(Date.parse('2026-11-05T10:00:00+08:00') + second * 1000).toISOString()
    await writeFile(join(project, 'claude-abc.jsonl'), [
        { type: 'assistant', uuid: 'a1', timestamp: at(1), message: { content: [{ type: 'tool_use', id: 'tu1', name: 'SendMessage', input: { to: 'work-1', message: '第三章交给你' } }] } },
        { type: 'user', uuid: 'r1', timestamp: at(2), message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '{"msg_id":"m-77"}' }] } },
        { type: 'system', subtype: 'compact_boundary', uuid: 'c1', timestamp: at(3), compactMetadata: { trigger: 'auto', preTokens: 500000 } },
    ].map(line => JSON.stringify(line)).join('\n') + '\n')
    const head = entrypoint => `${JSON.stringify({ type: 'user', uuid: 'x', timestamp: at(1), entrypoint, message: { content: 'hi' } })}\n`
    await writeFile(join(project, 'claude-unknown.jsonl'), head('sdk-ts'))
    await writeFile(join(project, 'dev-session.jsonl'), head('cli'))
    const experience = await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'experience.sqlite'), pullSeconds: 0, startupDelaySeconds: 0 })
    t.after(() => experience.dispose())
    const fiber = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry, defaultCwd: h.root, transcriptDirectory: join(h.root, 'cc-projects') })
    t.after(() => fiber.dispose())
    const HUB = { kind: 'external', name: 'test', readOnly: true }
    const read = async () => {
        await h.ctx.experience.refresh()
        try {
            return (await h.ctx.experience.read({ sessionId: 'dsh-main', at: '2000-01-01' }, HUB)).entries
        } catch {
            return []
        }
    }
    let entries = []
    for (let attempt = 0; attempt < 40 && entries.length < 2; attempt += 1) {
        entries = await read()
        if (entries.length < 2) await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.deepEqual(entries.map(item => [item.ref, item.kind]), [['cc:claude-abc:tu1', '发给会话'], ['cc:claude-abc:c1', '压缩']])
    assert.equal(entries[0].link, 'm-77')
    const unmapped = reports.filter(item => item.kind === 'experience/unmapped-transcript')
    assert.equal(unmapped.length, 1, '只报程序拉起、又查不到的那一个，用户直接运行的不报')
    assert.match(unmapped[0].text, /claude-unknown\.jsonl/)

    // 报过的记在读取位置里：执行方重启（经历库的读取位置还在）以后文件没变就不再报；有了新内容再判断一次。
    await fiber.dispose()
    const again = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry, defaultCwd: h.root, transcriptDirectory: join(h.root, 'cc-projects') })
    t.after(() => again.dispose())
    await h.ctx.experience.refresh()
    await h.ctx.experience.refresh()
    assert.equal(reports.filter(item => item.kind === 'experience/unmapped-transcript').length, 1, '重启后同一个没变的文件不再报')
    const { appendFile } = await import('node:fs/promises')
    await appendFile(join(project, 'claude-unknown.jsonl'), head('sdk-ts'))
    await h.ctx.experience.refresh()
    assert.equal(reports.filter(item => item.kind === 'experience/unmapped-transcript').length, 2, '有了新内容再判断一次')

    // 先写记录、后补归属（进程已经结束、文件不再变）：补上以后照样从头收进它服务的会话。
    await writeFile(join(project, 'claude-late.jsonl'), [
        { type: 'user', uuid: 'x2', timestamp: at(5), entrypoint: 'sdk-ts', message: { content: 'hi' } },
        { type: 'system', subtype: 'compact_boundary', uuid: 'c2', timestamp: at(6), compactMetadata: { trigger: 'auto', preTokens: 400000 } },
    ].map(line => JSON.stringify(line)).join('\n') + '\n')
    await h.ctx.experience.refresh()
    assert.equal(reports.filter(item => item.kind === 'experience/unmapped-transcript').length, 3, '先报一次查不到')
    await again.dispose()
    const late = await h.ctx.storageDomain.open(ExecutorModule.processesDomainSpec)
    await late.table('processes').put('claude-late', { sessionId: 'dsh-main', at: 2 })
    await late.close?.()
    const third = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry, defaultCwd: h.root, transcriptDirectory: join(h.root, 'cc-projects') })
    t.after(() => third.dispose())
    let refs = []
    for (let attempt = 0; attempt < 40 && !refs.includes('cc:claude-late:c2'); attempt += 1) {
        refs = (await read()).map(item => item.ref)
        if (!refs.includes('cc:claude-late:c2')) await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.ok(refs.includes('cc:claude-late:c2'), '归属补上以后收进来了')
})

test('经 harness 接上核心的钩子：core.hooks 上登记的拒绝，执行方在 Claude Code 的 PreToolUse 里交回 deny', async (t) => {
    const h = await makeHarness(t)
    // 最小的 Agent SDK：收下一轮输入时调一次 Claude Code 的 PreToolUse，记下交回值，再交出一轮回复。
    const sdkPath = join(h.root, 'hooks-sdk.mjs')
    await writeFile(sdkPath, [
        'export async function* query({ prompt, options }) {',
        '    for await (const message of prompt) {',
        '        const before = options.hooks?.PreToolUse?.[0]?.hooks?.[0]',
        "        globalThis.__hookAnswer = before === undefined ? null : await before({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'del a.txt' }, cwd: 'D:/cwd' })",
        "        yield { type: 'assistant', parent_tool_use_id: null, user_message_uuids: [message.uuid], message: { content: [{ type: 'text', text: '先不动手' }], usage: { input_tokens: 1, output_tokens: 1 } } }",
        "        yield { type: 'result', subtype: 'success', is_error: false, result: '先不动手', user_message_uuids: [message.uuid], usage: { input_tokens: 1, output_tokens: 1 } }",
        '        return',
        '    }',
        '}',
    ].join('\n'))
    const fiber = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => fiber.dispose())
    const off = h.ctx.core.hooks.on('toolBefore', () => ({ deny: '下载目录不许删' }))
    t.after(off)
    // 假 SDK 把交回值记在全局上（同一条测试进程里两个模块共用）。
    t.after(() => { delete globalThis.__hookAnswer })
    delete globalThis.__hookAnswer
    const handle = await withTimeout(h.ctx.agents.create({
        sessionId: SessionId('cc-hooks'),
        meta: { cwd: h.root, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'agent-sdk', model: 'opus' },
        setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, 'plain-preset') },
    }), 'create cc-hooks')
    t.after(() => handle.dispose())
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '把下载目录清一下' }], source: { kind: 'user' } }))
    await waitFor(() => globalThis.__hookAnswer !== undefined, '一轮跑到 PreToolUse')
    assert.deepEqual(globalThis.__hookAnswer, {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: '下载目录不许删' },
    })
})


test('外部输入开轮，本人插话经 PostToolUse 触发同轮先搜；下一整轮注入不变', async t => {
    const h = await makeHarness(t)
    let release
    const state = { waiting: new Promise(resolve => { release = resolve }), started: [], after: [] }
    globalThis.__developmentFakeSearchInputs = state
    t.after(() => { release(); delete globalThis.__developmentFakeSearchInputs })
    const sdkPath = join(h.root, 'development-fake-search-sdk.mjs')
    await writeFile(sdkPath, `
export async function* query({ prompt, options }) {
    const state = globalThis.__developmentFakeSearchInputs
    for await (const message of prompt) {
        state.started.push(await options.hooks.UserPromptSubmit[0].hooks[0]({ source: 'user', prompt: message.message.content }))
        await state.waiting
        state.after.push(await options.hooks.PostToolUse[0].hooks[0]({ tool_name: 'Read', tool_input: { file_path: 'development-fake.txt' }, tool_response: {} }))
        const stamp = { user_message_uuids: [message.uuid] }
        yield { type: 'assistant', ...stamp, message: { content: [{ type: 'text', text: 'development_fake_reply' }] } }
        yield { type: 'result', ...stamp, subtype: 'success', result: 'development_fake_reply' }
    }
}
`)
    const executor = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => executor.dispose())
    const handle = await h.ctx.agents.create({ sessionId: SessionId('development-fake-search'), meta: { cwd: h.root, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'agent-sdk', model: 'opus' }, setup: async ctx => { await h.ctx.agentPresets.mount(ctx, 'plain-preset') } })
    t.after(() => handle.dispose())
    await h.ctx.core.sessions.setHub('development-fake-search', { by: BY })
    const search = await h.ctx.plugin({ name: 'development-fake-search', inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(h.root, 'search.sqlite') }), { autoStart: false }) })
    t.after(() => search.dispose())
    const seen = []
    h.ctx.core.hooks.on('turnStart', input => { seen.push(input) })
    const external = createUserMessage({ content: [{ type: 'text', text: '之前的目录整理计划还有哪些工作没有完成，请帮忙核对清楚' }], source: { kind: 'deliver', speaker: { kind: 'external', name: 'development_fake' } } })
    handle.agent.followup(external)
    await waitFor(() => state.started.length === 1, '整轮提问钩子')
    assert.deepEqual(state.started[0], {}, '外部输入不附提示')
    assert.equal(h.ctx.searchFirst.stats().judged, 0)
    const question = createUserMessage({ content: [{ type: 'text', text: '之前的目录整理计划还有哪些步骤没有完成，请帮忙盘点清楚' }], source: { kind: 'user', principal: { kind: 'owner' } } })
    const short = createUserMessage({ content: [{ type: 'text', text: '进度呢' }], source: { kind: 'user', principal: { kind: 'owner' } } })
    handle.agent.steer(short)
    handle.agent.steer(question)
    await waitFor(() => [short, question].every(input => handle.agent.inbox.nextStep.some(message => message.id === input.id)), '同批两条插话在收件箱')
    for (const message of [short, question]) {
        assert.equal(await h.ctx.core.executors.steerState('development-fake-search', { messageId: message.id, executorId: 'agent-sdk' }), 'queued')
    }
    assert.equal(short.source.intent, undefined, '短句原件也不被改写')
    assert.equal(question.source.intent, undefined, '入口不改收件箱原件')
    release()
    await waitFor(async () => (await h.turnEnds('development-fake-search')).length === 1, '插话轮结束')
    assert.ok(state.after[0].hookSpecificOutput.additionalContext.includes(DEFAULT_HINT), '真实 PostToolUse 交出先搜提示')
    const context = state.after[0].hookSpecificOutput.additionalContext
    assert.equal(context.split(DEFAULT_HINT).length - 1, 1, '同批只附一次提示')
    assert.ok(context.includes('进度呢') && context.includes('盘点清楚'), '两条插话正文都交出')
    assert.ok(context.indexOf('进度呢') < context.indexOf('盘点清楚'), '两条正文按收件顺序交出')
    assert.ok(context.indexOf('盘点清楚') < context.indexOf(DEFAULT_HINT), '提示在整批正文后面')
    assert.equal(h.ctx.searchFirst.stats().judged, 1)
    const logged = await h.events('development-fake-search')
    const firstTurn = logged.find(event => event.type === 'turn/start').data.turn
    assert.deepEqual(seen.map(input => [input.origin, input.turn, input.messages.map(message => message.id)]), [
        ['request', firstTurn, [external.id]], ['steer', firstTurn, [short.id, question.id]],
    ])
    assert.deepEqual(seen[1].messages.map(message => message.source.intent), ['prompt', 'prompt'], '整批都带收件箱入口的分类')
    assert.ok(seen[1].prompt.includes('进度呢') && seen[1].prompt.includes('盘点清楚'), '门控收到的是整批正文')
    const next = createUserMessage({ content: [{ type: 'text', text: '接下来的目录整理计划和分工是什么，请帮忙再核对一遍' }], source: { kind: 'user', principal: { kind: 'owner' } } })
    handle.agent.followup(next)
    await waitFor(async () => (await h.turnEnds('development-fake-search')).length === 2, '下一整轮结束')
    assert.ok(state.started[1].hookSpecificOutput.additionalContext.includes(DEFAULT_HINT), 'UserPromptSubmit 注入照常')
    const secondTurn = (await h.events('development-fake-search')).filter(event => event.type === 'turn/start')[1].data.turn
    assert.equal(seen[2].turn, secondTurn)
    assert.deepEqual(seen[2].messages.map(message => message.id), [next.id], '旧插话和参考不重当本轮提问')
})

test('真实核心门面：慢 bindTurn 持久化贯穿 pump/observe，完成后真实 segments 与 turns.open 对齐', async t => {
    const h = await makeHarness(t, { core: false })
    let release
    const waiting = new Promise(resolve => { release = resolve })
    t.after(() => release())
    let writing = false
    const storage = h.ctx.storageDomain
    const open = storage.open.bind(storage)
    // 唯一延迟是回复域 turns 表的真实写入；核心、钩子、依赖门面和上游 AgentLoop 都照常运行。
    storage.open = async (...args) => {
        const domain = await open(...args)
        if (args[0].name !== repliesDomainSpec.name) return domain
        return new Proxy(domain, { get(target, key) {
            if (key !== 'table') {
                const value = Reflect.get(target, key)
                return typeof value === 'function' ? value.bind(target) : value
            }
            return name => {
                const table = target.table(name)
                if (name !== 'turns') return table
                return new Proxy(table, { get(target, key) {
                    if (key === 'put') return async (...args) => {
                        if (!writing && args[1].candidates.length > 0 && args[1].final === null) {
                            writing = true
                            await waiting
                        }
                        return await target.put(...args)
                    }
                    const value = Reflect.get(target, key)
                    return typeof value === 'function' ? value.bind(target) : value
                } })
            }
        } })
    }
    t.after(() => { storage.open = open })
    await h.mountCore()
    const sdkPath = join(h.root, 'development-fake-final-sdk.mjs')
    await writeFile(sdkPath, `
export async function* query({ prompt, options }) {
    for await (const message of prompt) {
        const stop = options.hooks.Stop[0].hooks[0]
        const stamp = { user_message_uuids: [message.uuid] }
        yield { type: 'assistant', ...stamp, message: { content: [{ type: 'text', text: '原始草稿' }] } }
        const blocked = await stop({ last_assistant_message: '原始草稿' })
        yield { type: 'user', message: { content: 'Stop hook feedback: ' + blocked.reason } }
        yield { type: 'assistant', ...stamp, message: { content: [{ type: 'text', text: '[照发]' }] } }
        await stop({ last_assistant_message: '[照发]' })
        yield { type: 'result', ...stamp, subtype: 'success', result: '[照发]' }
        globalThis.__sampleReadAfterResult = true
    }
}
`)
    delete globalThis.__sampleReadAfterResult
    t.after(() => { delete globalThis.__sampleReadAfterResult })
    const fiber = await h.ctx.plugin(ExecutorModule.default ?? ExecutorModule, { sdkEntry: sdkPath, defaultCwd: h.root, auth: 'existing-login' })
    t.after(() => fiber.dispose())
    h.ctx.core.hooks.on('turnEnd', () => ({ reason: '核对草稿', sentinel: true }), { id: 'final-check' })
    const audits = []
    h.ctx.core.hooks.on('turnSettled', ({ record }) => { audits.push(record) }, { id: 'final-check' })
    const handle = await withTimeout(h.ctx.agents.create({
        sessionId: SessionId('cc-final'),
        meta: { cwd: h.root, agentPreset: 'plain-preset' },
        agentOptions: { provider: 'agent-sdk', model: 'opus' },
        setup: async agentCtx => { await h.ctx.agentPresets.mount(agentCtx, 'plain-preset') },
    }), 'create cc-final')
    t.after(() => handle.dispose())
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: '问' }], source: { kind: 'user' } }))
    await waitFor(() => writing, 'bindTurn 写到真实存储表')
    const captured = h.ctx.core.turns.open('cc-final')
    assert.ok(captured)
    assert.equal(captured.step, 1)
    assert.equal(globalThis.__sampleReadAfterResult, undefined, 'observe 尚未完成，pump 不读取下条输出')
    assert.equal((await h.turnEnds('cc-final')).length, 0, 'waiter 还没 settle')
    assert.equal(audits.length, 0)
    release()
    await waitFor(async () => (await h.turnEnds('cc-final')).length === 1, '真实轮末')
    await waitFor(() => audits.length === 1, '审核交回')
    assert.deepEqual(await h.ctx.core.replyOf('cc-final', captured.turn), { kind: 'reply', text: '原始草稿', disposition: 'pass' })
    const pieces = await h.ctx.core.replyPiecesOf('cc-final', captured.turn)
    assert.deepEqual(pieces.map(p => [p.step, p.piece, p.role]), [[1, 0, 'draft'], [1, 1, 'sentinel'], [1, 2, 'display']])
    assert.ok(pieces[0].hookTurn.startsWith('ht-'))
    assert.ok(pieces.every(p => p.hookTurn === pieces[0].hookTurn))
    assert.equal(h.ctx.core.turns.open('cc-final'), null)
    assert.equal(audits[0].disposition, 'pass')
    assert.equal(await h.ctx.core.executors.has('cc-final', 'finalDisplay'), true)
})
