/**
 * CLI 执行方：agy 的钩子翻成核心 `core.hooks` 的调用（`cli/agy/hooks.js`）。
 *
 * 用替身：`run` 记下每次调用、按测试要的交回；读取者是一个能手动改 `snapshot()` 交回值的小对象；
 * `drained` 默认马上兑现。交回给 agy 的结果逐个事件核对。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'

import { createTurnHooks } from '../agy/hooks.js'
import * as CoreHooks from '../../framework/core/hooks.js'
import { createReplies } from '../../framework/core/replies.js'
import { createDshParser } from '../../framework/experience/dsh.js'

/** 主对话和子智能体的编号。 */
const MAIN = 'conv-main'
const SUB = 'conv-sub'

/** 造这一轮的替身：`calls` 记 `run` 的每次调用，`reports` 记报的异常，`state` 是读取者现在交回的样子。 */
function makeTurn(overrides = {}) {
    const calls = []
    const reports = []
    const unknown = []
    const state = { conversationId: MAIN, segments: [], activeTools: 0, maxStepIndex: 7 }
    /** `run` 按事件交回什么：一个值，或者拿到调用参数再算的函数。 */
    const answers = new Map()
    let clock = 1000
    const hooks = createTurnHooks({
        sessionId: 'sess-demo',
        turn: 'turn-demo',
        cwd: 'D:\\demo\\work',
        origin: 'request',
        run: async (event, input) => {
            calls.push({ event, input })
            const answer = answers.get(event)
            return typeof answer === 'function' ? answer(event, input) : (answer ?? {})
        },
        reader: { snapshot: () => ({ ...state, segments: state.segments.map(segment => ({ ...segment })) }) },
        drained: async () => {},
        onUnknownTool: name => unknown.push(name),
        report: (kind, detail) => reports.push({ kind, detail }),
        failed: (event, detail) => {
            reports.push({ kind: 'core/hook-failed', detail: { sessionId: detail.sessionId, data: { event, executor: detail.executor, stage: detail.stage, failure: 'outside', ...(detail.turn === undefined ? {} : { turn: detail.turn }) } } })
            return event === 'toolBefore' ? { deny: `检查失败（${detail.stage}）` } : {}
        },
        sentinel: '[照发]',
        now: () => (clock += 100),
        ...overrides,
    })
    return { hooks, calls, reports, unknown, state, answers }
}

/** 钩子输入：默认是主对话的、工作目录 `D:\demo\work`。 */
function hookInput(event, fields = {}) {
    return { hookEventName: event, conversationId: MAIN, cwd: 'D:\\demo\\work', stepIdx: 1, ...fields }
}

/** `Stop` 的钩子输入：默认是主对话正常停、已经没有别的事在跑。 */
function stopInput(fields = {}) {
    return hookInput('Stop', { terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true, executionNum: 1, ...fields })
}

/** `PreInvocation` 的钩子输入。 */
function invocationInput(conversationId = MAIN) {
    return hookInput('PreInvocation', { conversationId, invocationNum: 0 })
}

test('只有主对话交插话，PreInvocation 合并 toolAfter 上下文，后台空档由主对话钩子复位', async () => {
    const batch = { text: '新指令', ackId: 'ack-1' }
    const queue = [batch]
    const waiting = []
    const turn = makeTurn({ takeSteer: () => queue.shift(), waitingBackground: value => waiting.push(value) })
    turn.answers.set('toolAfter', { context: '工具后的提示' })
    await turn.hooks.toolDone({ name: 'run_command', stepIndex: 4, parameters: {}, output: '结果' })
    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput(SUB)), {})
    assert.deepEqual(await turn.hooks.handle('Stop', stopInput({ conversationId: SUB })), {})
    assert.equal(queue.length, 1)
    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput()), {
        result: { injectSteps: [{ systemMessage: { systemMessage: '工具后的提示\n\n新指令' } }] },
        steerAck: batch.ackId,
    })
    await turn.hooks.handle('Stop', stopInput({ fullyIdle: false }))
    await turn.hooks.handle('PreToolUse', hookInput('PreToolUse'))
    await turn.hooks.handle('Stop', stopInput({ fullyIdle: false }))
    await turn.hooks.handle('PreInvocation', invocationInput())
    assert.deepEqual(waiting, [false, true, false, true, false])
})

test('两个 Stop 时机都先交出插话，只在完全空闲且无插话时核对定稿', async () => {
    const queue = ['后台尚未完成', '完全空闲'].map(text => ({ text, ackId: text }))
    const turn = makeTurn({ takeSteer: () => queue.shift() })
    for (const [fullyIdle, reason] of [[false, '后台尚未完成'], [true, '完全空闲']]) {
        assert.deepEqual(await turn.hooks.handle('Stop', stopInput({ fullyIdle })), {
            result: { decision: 'continue', reason }, steerAck: reason,
        })
        assert.deepEqual(turn.calls, [])
    }
    assert.deepEqual(await turn.hooks.handle('Stop', stopInput()), {})
    assert.deepEqual(await turn.hooks.handle('Stop', stopInput()), {})
    assert.deepEqual(turn.calls.map(call => call.event), ['turnEnd'])
})

test('PreToolUse：toolBefore 拒了交回 deny 和理由，放行交回 allow，工具的字段和子智能体都对', async () => {
    const turn = makeTurn()
    turn.answers.set('toolBefore', { deny: '这个目录不在这一轮的范围内' })
    const refused = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        stepIdx: 4,
        toolCall: { name: 'write_file', args: JSON.stringify({ Path: 'D:\\demo\\work\\a.txt', Content: 'demo' }) },
    }))
    assert.deepEqual(refused, { decision: 'deny', reason: '这个目录不在这一轮的范围内' })
    assert.equal(turn.calls.length, 1)
    assert.equal(turn.calls[0].event, 'toolBefore')
    assert.equal(turn.calls[0].input.sessionId, 'sess-demo')
    assert.equal(turn.calls[0].input.executor, 'cli')
    assert.equal(turn.calls[0].input.subagent, false)
    assert.equal(turn.calls[0].input.cwd, 'D:\\demo\\work')
    assert.deepEqual(turn.calls[0].input.tool, {
        id: 'conv-main:4',
        name: 'write_file',
        kind: 'write',
        input: { Path: 'D:\\demo\\work\\a.txt', Content: 'demo' },
        target: 'D:\\demo\\work\\a.txt',
        known: true,
    })

    turn.answers.set('toolBefore', {})
    const allowed = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        toolCall: { name: 'run_command', args: JSON.stringify({ CommandLine: 'echo demo' }) },
    }))
    assert.deepEqual(allowed, { decision: 'allow' })
    assert.equal(turn.calls[1].input.tool.kind, 'shell')
    assert.equal(turn.calls[1].input.tool.command, 'echo demo')
    assert.equal(turn.calls[1].input.tool.id, 'conv-main:1')

    // 子智能体的调用：编号不是主对话的，`subagent` 为真，工作目录用钩子输入里的。
    const fromSubagent = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        conversationId: SUB,
        cwd: 'D:\\demo\\other',
        toolCall: { name: 'read_file', args: JSON.stringify({ Path: 'D:\\demo\\other\\b.txt' }) },
    }))
    assert.deepEqual(fromSubagent, { decision: 'allow' })
    assert.equal(turn.calls[2].input.subagent, true)
    assert.equal(turn.calls[2].input.cwd, 'D:\\demo\\other')
    assert.equal(turn.calls[2].input.tool.id, 'conv-sub:1')

    // 钩子输入没带 cwd 时用会话的工作目录。
    await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        cwd: undefined,
        toolCall: { name: 'read_file', args: JSON.stringify({ Path: 'D:\\demo\\work\\c.txt' }) },
    }))
    assert.equal(turn.calls[3].input.cwd, 'D:\\demo\\work')
})

test('执行方自己拒的几样工具：不调 toolBefore，理由写给模型', async () => {
    const turn = makeTurn()
    const refusals = [
        await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
            toolCall: { name: 'run_command', args: JSON.stringify({ CommandLine: 'npm run dev', IsDaemon: true }) },
        })),
        await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', { toolCall: { name: 'schedule', args: '{}' } })),
        await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', { toolCall: { name: 'swarm', args: '{}' } })),
        await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', { toolCall: { name: 'ask_question', args: '{}' } })),
    ]
    for (const refusal of refusals) {
        assert.equal(refusal.decision, 'deny')
        assert.equal(typeof refusal.reason, 'string')
        assert.notEqual(refusal.reason, '')
    }
    assert.ok(refusals[0].reason.includes('IsDaemon'), '后台命令要说明白是 IsDaemon 那一条')
    assert.equal(turn.calls.length, 0, '执行方自己拒的不交 toolBefore')
})

test('PreToolUse：skill 目录只放行真实目录内的读取，其他工具仍由 toolBefore 判断', async t => {
    const root = await mkdtemp(join(tmpdir(), 'galatea-skill-hooks-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const skill = join(await realpath(root), 'skill')
    const other = join(root, 'skill-other')
    const skillFile = join(skill, 'references', 'guide.md')
    const otherFile = join(other, 'SKILL.md')
    await mkdir(join(skill, 'references'), { recursive: true })
    await mkdir(other)
    await writeFile(skillFile, 'guide')
    await writeFile(otherFile, 'other')
    await symlink(other, join(skill, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

    const pathsOutsideSkill = [
        otherFile,
        `${skill}/../skill-other/SKILL.md`,
        join(skill, 'linked', 'SKILL.md'),
        skill,
    ]
    for (const allowedSkillRoots of [[skill], () => [skill]]) {
        const turn = makeTurn({ allowedSkillRoots })
        const denied = { decision: 'deny', reason: '不在文件访问范围内' }
        turn.answers.set('toolBefore', { deny: denied.reason })
        const decide = (name, args) => turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
            cwd: root,
            toolCall: { name, args: JSON.stringify(args) },
        }))
        assert.deepEqual(await decide('read_file', { Path: skillFile }), { decision: 'allow' })
        assert.deepEqual(turn.calls, [])

        for (const Path of pathsOutsideSkill) {
            assert.deepEqual(await decide('read_file', { Path }), denied, Path)
        }
        assert.deepEqual(await decide('write_file', { Path: skillFile, Content: 'demo' }), denied)
        assert.deepEqual(await decide('edit_file', { Path: skillFile, Target: 'guide', Replacement: 'demo' }), denied)
        assert.deepEqual(await decide('run_command', { CommandLine: 'echo demo', Cwd: skill }), denied)
        assert.deepEqual(turn.calls.map(({ event, input }) => [event, input.tool.name]), [
            ...pathsOutsideSkill.map(() => ['toolBefore', 'read_file']),
            ['toolBefore', 'write_file'],
            ['toolBefore', 'edit_file'],
            ['toolBefore', 'run_command'],
        ])
    }

    await rm(skill, { recursive: true })
    await symlink(other, skill, process.platform === 'win32' ? 'junction' : 'dir')
    const turn = makeTurn({ allowedSkillRoots: [skill] })
    turn.answers.set('toolBefore', { deny: 'skill 根目录已更换' })
    assert.deepEqual(await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        toolCall: { name: 'read_file', args: JSON.stringify({ Path: join(skill, 'SKILL.md') }) },
    })), { decision: 'deny', reason: 'skill 根目录已更换' })
})

test('PreToolUse：只放行已交付图片的真实单文件，链接逃逸、邻居和写入走原有检查', async t => {
    const root = await mkdtemp(join(tmpdir(), 'galatea-image-hooks-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const attachments = join(root, 'attachments')
    const outside = join(root, 'outside')
    await mkdir(attachments)
    await mkdir(outside)
    const path = join(attachments, 'development_fake_delivered')
    const other = join(attachments, 'development_fake_other')
    const linked = join(attachments, 'linked')
    for (const file of [path, other, join(outside, 'development_fake_delivered')]) await writeFile(file, 'development_fake')
    await symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir')

    const allowedImagePaths = new Set([await realpath(path)])
    const turn = makeTurn({ allowedImagePaths: () => allowedImagePaths })
    const denied = { decision: 'deny', reason: '附件目录受保护' }
    turn.answers.set('toolBefore', { deny: denied.reason })
    const decide = (name, args) => turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        cwd: attachments,
        toolCall: { name, args: JSON.stringify(args) },
    }))
    for (const Path of [path, 'development_fake_delivered']) {
        assert.deepEqual(await decide('read_file', { Path }), { decision: 'allow' })
    }
    assert.deepEqual(turn.calls, [])
    for (const Path of [attachments, other, join(linked, 'development_fake_delivered')]) {
        assert.deepEqual(await decide('read_file', { Path }), denied)
    }
    assert.deepEqual(await decide('write_file', { Path: path, Content: 'demo' }), denied)
    assert.deepEqual(await decide('edit_file', { Path: path, Target: 'development_fake', Replacement: 'demo' }), denied)
    assert.deepEqual(await decide('run_command', { CommandLine: 'echo demo', Cwd: attachments }), denied)
    for (const name of ['glob', 'grep']) assert.equal((await decide(name, { Path: path })).decision, 'deny')

    const uppercase = (await realpath(path)).toUpperCase()
    for (const [platform, expected] of [['win32', { decision: 'allow' }], ['linux', denied]]) {
        const sameFile = makeTurn({ allowedImagePaths: () => new Set([uppercase]), platform })
        sameFile.answers.set('toolBefore', { deny: denied.reason })
        assert.deepEqual(await sameFile.hooks.handle('PreToolUse', hookInput('PreToolUse', {
            toolCall: { name: 'read_file', args: JSON.stringify({ Path: path }) },
        })), expected)
    }
})

test('调 dsh 服务器的 call_mcp_tool 直接放行、不调 toolBefore；调别的 MCP 服务器照常调', async () => {
    const turn = makeTurn()
    const toDsh = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        toolCall: { name: 'call_mcp_tool', args: JSON.stringify({ ServerName: 'dsh', ToolName: 'assistant_search', Args: {} }) },
    }))
    assert.deepEqual(toDsh, { decision: 'allow' })
    assert.equal(turn.calls.length, 0, '端点自己会过一遍 toolBefore，这里不再调')

    turn.answers.set('toolBefore', {})
    const toOther = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        toolCall: { name: 'call_mcp_tool', args: JSON.stringify({ ServerName: 'weather', ToolName: 'forecast', Args: {} }) },
    }))
    assert.deepEqual(toOther, { decision: 'allow' })
    assert.equal(turn.calls.length, 1)
    assert.equal(turn.calls[0].input.tool.kind, 'mcp')
    assert.deepEqual(turn.calls[0].input.tool.mcp, { server: 'weather', tool: 'forecast' })
})

test('不认识的工具：拒掉、不交 toolBefore，onUnknownTool 只调一次；toolCall 缺名字时也拒', async () => {
    const turn = makeTurn()
    turn.answers.set('toolBefore', {})
    const args = { Path: 'D:\\demo\\work\\a.txt' }
    const first = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        toolCall: { name: 'brand_new_tool', args: JSON.stringify(args) },
    }))
    const second = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        toolCall: { name: 'brand_new_tool', args: JSON.stringify(args) },
    }))
    assert.equal(first.decision, 'deny')
    assert.match(first.reason, /brand_new_tool/)
    assert.deepEqual(second, first)
    assert.deepEqual(turn.unknown, ['brand_new_tool'], '同一个名字只报一次')
    assert.equal(turn.calls.length, 0, '不认识的不交 toolBefore')

    const nameless = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', { toolCall: { args: '{}' } }))
    const missing = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {}))
    assert.deepEqual(nameless, { decision: 'deny', reason: '看不懂这次工具调用，先不执行。' })
    assert.deepEqual(missing, { decision: 'deny', reason: '看不懂这次工具调用，先不执行。' })
    assert.equal(turn.calls.length, 0, '看不懂的调用不交 toolBefore')
})

test('run 抛错：PreToolUse 拒，并经核心报告外围失败', async () => {
    const turn = makeTurn({
        run: async () => {
            throw new Error('钩子的输入不对')
        },
    })
    const refused = await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        toolCall: { name: 'run_command', args: JSON.stringify({ CommandLine: 'echo demo' }) },
    }))
    assert.deepEqual(refused, { decision: 'deny', reason: '检查失败（adapter）' })
    assert.equal(turn.reports.length, 1)
    assert.equal(turn.reports[0].kind, 'core/hook-failed')
    assert.equal(turn.reports[0].detail.sessionId, 'sess-demo')
    assert.deepEqual(turn.reports[0].detail.data, { event: 'toolBefore', executor: 'cli', stage: 'adapter', failure: 'outside' })
})

test('主对话的 toolAfter：toolDone 驱动，结果取 output、出错时取 error，附的上下文在下一次 PreInvocation 交出一次', async () => {
    const turn = makeTurn()
    turn.answers.set('toolAfter', { context: '写完记得核对一遍引用' })
    await turn.hooks.toolDone({
        stepIndex: 6,
        name: 'run_command',
        parameters: { CommandLine: 'echo demo' },
        output: 'Command exited with code 0.\n\nCommand output:\ndemo\r\n',
    })
    assert.equal(turn.calls.length, 1)
    assert.equal(turn.calls[0].event, 'toolAfter')
    assert.equal(turn.calls[0].input.subagent, false)
    assert.equal(turn.calls[0].input.cwd, 'D:\\demo\\work')
    assert.equal(turn.calls[0].input.tool.id, 'conv-main:6')
    assert.equal(turn.calls[0].input.tool.name, 'run_command')
    assert.equal(turn.calls[0].input.tool.kind, 'shell')
    assert.deepEqual(turn.calls[0].input.result, { text: 'Command exited with code 0.\n\nCommand output:\ndemo\r\n', isError: false })

    turn.answers.set('toolAfter', {})
    await turn.hooks.toolDone({
        stepIndex: 8,
        name: 'read_file',
        parameters: { Path: 'D:\\demo\\work\\a.txt' },
        error: '打不开这个文件',
    })
    assert.deepEqual(turn.calls[1].input.result, { text: '打不开这个文件', isError: true })
    assert.equal(turn.calls[1].input.tool.id, 'conv-main:8')

    // 主对话的 PostToolUse 什么都不做：toolAfter 已经由事件流驱动过了。
    const ignored = await turn.hooks.handle('PostToolUse', hookInput('PostToolUse', {
        toolCall: { name: 'run_command', args: JSON.stringify({ CommandLine: 'echo demo' }) },
        error: '',
    }))
    assert.deepEqual(ignored, {})
    assert.equal(turn.calls.length, 2, '主对话的 PostToolUse 不调 toolAfter')

    const once = await turn.hooks.handle('PreInvocation', invocationInput())
    assert.deepEqual(once, { injectSteps: [{ systemMessage: { systemMessage: '写完记得核对一遍引用' } }] })
    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput()), {}, '交过一次就没有了')
})

test('子智能体的 toolAfter：PostToolUse 调，上下文存它的编号下，只在它的 PreInvocation 交出', async () => {
    const turn = makeTurn()
    turn.answers.set('toolAfter', { context: '子智能体的提醒' })
    const answered = await turn.hooks.handle('PostToolUse', hookInput('PostToolUse', {
        conversationId: SUB,
        stepIdx: 3,
        toolCall: { name: 'read_file', args: JSON.stringify({ Path: 'D:\\demo\\work\\a.txt' }) },
        error: '',
    }))
    assert.deepEqual(answered, {}, 'agy 的 PostToolUse 交不回内容')
    assert.equal(turn.calls.length, 1)
    assert.equal(turn.calls[0].event, 'toolAfter')
    assert.equal(turn.calls[0].input.subagent, true)
    assert.equal(turn.calls[0].input.tool.id, 'conv-sub:3')
    assert.deepEqual(turn.calls[0].input.result, { text: '', isError: false })

    turn.answers.set('toolAfter', { context: '这条结果读不到，换条路' })
    await turn.hooks.handle('PostToolUse', hookInput('PostToolUse', {
        conversationId: SUB,
        stepIdx: 5,
        toolCall: { name: 'run_command', args: JSON.stringify({ CommandLine: 'echo demo' }) },
        error: '权限不够',
    }))
    assert.deepEqual(turn.calls[1].input.result, { text: '权限不够', isError: true })

    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput(MAIN)), {}, '主对话拿不到子智能体的上下文')
    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput(SUB)), {
        injectSteps: [{ systemMessage: { systemMessage: '子智能体的提醒\n\n这条结果读不到，换条路' } }],
    })
    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput(SUB)), {}, '交过一次就没有了')
})

test('PreInvocation 等到工具后提示才交；达到等待上限时继续并报告', async () => {
    let release
    let drained = false
    const turn = makeTurn({
        drained: async () => { drained = true },
        reader: { snapshot: () => {
            if (drained) release?.({ context: '等到了' })
            return { conversationId: MAIN, activeTools: 0, segments: [] }
        } },
    })
    turn.answers.set('toolAfter', () => new Promise(resolve => { release = resolve }))
    const after = turn.hooks.toolDone({ stepIndex: 6, name: 'read_file', parameters: { Path: 'D:\\demo\\work\\a.txt' }, output: 'demo' })
    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput()), {
        injectSteps: [{ systemMessage: { systemMessage: '等到了' } }],
    })
    await after

    const blocked = makeTurn({ waitMs: 0 })
    blocked.state.activeTools = 2
    assert.deepEqual(await blocked.hooks.handle('PreInvocation', invocationInput()), {})
    const report = blocked.reports.find(entry => entry.kind === 'cli/hook-wait')
    assert.equal(report?.detail.sessionId, 'sess-demo')
    assert.equal(report?.detail.data.activeTools, 2)
})

test('PreInvocation 放行运行中的后台工具步，收到 PostToolUse 后等待结束事件', async () => {
    const turn = makeTurn({ waitMs: 0 })
    turn.state.activeTools = 1
    const fields = { stepIdx: 4, toolCall: { name: 'run_command', args: '{"CommandLine":"echo demo"}' } }
    assert.deepEqual(await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', fields)), { decision: 'allow' })
    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput()), {})
    assert.deepEqual(turn.reports, [])

    assert.deepEqual(await turn.hooks.handle('PostToolUse', hookInput('PostToolUse', fields)), {})
    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput()), {})
    assert.deepEqual(turn.reports.map(entry => entry.kind), ['cli/hook-wait'])
    assert.equal(turn.reports[0].detail.data.activeTools, 1)
})

test('Stop(fullyIdle: true) 等读取者的活跃工具步归零才调用 turnEnd', async () => {
    const turn = makeTurn()
    turn.state.activeTools = 1
    assert.deepEqual(await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        stepIdx: 4, toolCall: { name: 'invoke_subagent', args: '{}' },
    })), { decision: 'allow' })

    const stopped = turn.hooks.handle('Stop', stopInput())
    await setImmediate()
    assert.deepEqual(turn.calls.map(call => call.event), ['toolBefore'])
    turn.state.activeTools = 0
    assert.deepEqual(await stopped, {})
    assert.deepEqual(turn.calls.map(call => call.event), ['toolBefore', 'turnEnd'])
    assert.deepEqual(turn.reports, [])
})

test('PreToolUse 拒绝的工具步仍让 PreInvocation 等待结束事件', async () => {
    const turn = makeTurn({ waitMs: 0 })
    turn.state.activeTools = 1
    turn.answers.set('toolBefore', { deny: '不批准这次调用' })
    assert.equal((await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        stepIdx: 4, toolCall: { name: 'run_command', args: '{"CommandLine":"echo demo"}' },
    }))).decision, 'deny')

    assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput()), {})
    assert.deepEqual(turn.reports.map(entry => entry.kind), ['cli/hook-wait'])
})

test('toolDone 和 subagentDone 清理未收到 PostToolUse 的工具步', async () => {
    for (const [done, toolCall] of [
        ['toolDone', { name: 'call_mcp_tool', args: '{"ServerName":"dsh","ToolName":"assistant_search","Args":{}}' }],
        ['subagentDone', { name: 'invoke_subagent', args: '{}' }],
    ]) {
        const turn = makeTurn({ waitMs: 0 })
        assert.deepEqual(await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
            stepIdx: 4, toolCall,
        })), { decision: 'allow' })
        turn.state.activeTools = 1
        assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput()), {})
        assert.deepEqual(turn.reports, [])

        await turn.hooks[done]({ stepIndex: 4, name: toolCall.name, parameters: JSON.parse(toolCall.args) })
        assert.deepEqual(await turn.hooks.handle('PreInvocation', invocationInput()), {})
        assert.deepEqual(turn.reports.map(entry => entry.kind), ['cli/hook-wait'], done)
    }
})

test('后台工具步运行时，PreInvocation 仍等待已开始的 toolAfter 并带出上下文', async () => {
    const turn = makeTurn()
    turn.state.activeTools = 1
    assert.deepEqual(await turn.hooks.handle('PreToolUse', hookInput('PreToolUse', {
        stepIdx: 4, toolCall: { name: 'invoke_subagent', args: '{}' },
    })), { decision: 'allow' })

    let release
    turn.answers.set('toolAfter', () => new Promise(resolve => { release = resolve }))
    const after = turn.hooks.toolDone({ stepIndex: 3, name: 'read_file', output: 'demo' })
    const invocation = turn.hooks.handle('PreInvocation', invocationInput())
    await setImmediate()
    release({ context: '工具后的提示' })

    assert.deepEqual(await invocation, {
        injectSteps: [{ systemMessage: { systemMessage: '工具后的提示' } }],
    })
    await after
    assert.deepEqual(turn.reports, [])
})

test('Stop：子智能体、不是正常停、有错、没有 fullyIdle 的都不判；正常时交 turnEnd，草稿取最后一段', async () => {
    const turn = makeTurn()
    const normalStop = stopInput()
    assert.deepEqual(await turn.hooks.handle('Stop', { ...normalStop, conversationId: SUB }), {})
    assert.deepEqual(await turn.hooks.handle('Stop', { ...normalStop, terminationReason: 'MAX_INVOCATIONS' }), {})
    assert.deepEqual(await turn.hooks.handle('Stop', { ...normalStop, error: '额度用完了' }), {})
    assert.deepEqual(await turn.hooks.handle('Stop', { ...normalStop, fullyIdle: false }), {})
    assert.equal(turn.calls.length, 0, '这几种都不调 turnEnd')
    assert.deepEqual(turn.hooks.blocks, [])

    turn.state.segments = [{ stepIndex: 7, text: '前半段说明。\n' }, { stepIndex: 9, text: '结果如下。\n' }]
    turn.state.maxStepIndex = 9
    turn.answers.set('turnEnd', {})
    assert.deepEqual(await turn.hooks.handle('Stop', normalStop), {})
    assert.equal(turn.calls.length, 1)
    assert.deepEqual(turn.calls[0].input, {
        sessionId: 'sess-demo',
        executor: 'cli',
        turn: 'turn-demo',
        draft: '结果如下。\n',
        origin: 'request',
    })
    assert.deepEqual(turn.hooks.blocks, [], '没拦下就不记')

})

test('T27b：核心交回定稿或没拦过的空结果后，重复 Stop 不再调 turnEnd', async () => {
    for (const result of [{}, { reply: { text: 'PREFIX\n原稿', disposition: 'unresolved', silent: false, withheld: false } }, { reply: { text: '', disposition: 'unresolved', withheld: true, notice: 'NOTICE' } }]) {
        const turn = makeTurn()
        turn.answers.set('turnEnd', result)
        await turn.hooks.handle('Stop', stopInput())
        const final = turn.hooks.reply
        turn.answers.set('turnEnd', { continue: '不应再次核对' })
        turn.state.segments = [{ stepIndex: 10, text: '迟到的正文' }]
        for (let index = 0; index < 2; index += 1) assert.deepEqual(await turn.hooks.handle('Stop', stopInput()), {})
        assert.equal(turn.calls.filter(call => call.event === 'turnEnd').length, 1)
        assert.deepEqual(turn.hooks.reply, final)
        assert.deepEqual(turn.hooks.blocks, [])
    }
})

test(`agy：只写照发标记，定稿原样且不收过程`, async () => {
    const tables = new Map()
    const replies = createReplies({ table: name => {
        if (!tables.has(name)) tables.set(name, new Map())
        const rows = tables.get(name)
        return { entries: () => rows.entries(), put: async (key, value) => rows.set(key, structuredClone(value)), delete: async key => rows.delete(key) }
    } })
    const core = CoreHooks.createHooks({ replies, policy: () => ({ unresolvedReply: 'draft', unresolvedPrefix: 'PREFIX', withheldNotice: 'NOTICE' }) })
    const turn = core.beginTurn('sess-demo')
    core.on('turnEnd', () => ({ reason: 'development_fake：核对', sentinel: true }), { id: 'demo-check' })
    const f = makeTurn({ run: (event, input) => core.run(event, { ...input, turn }) })
    const original = '原稿甲。\n\n原稿乙。'
    const marker = '[照发]'
    f.hooks.mapText({ tag: 'draft', stepIndex: 7, text: original })
    f.state.segments = [{ stepIndex: 7, text: original }]
    await f.hooks.handle('Stop', stopInput())
    assert.equal(f.hooks.mapText({ tag: 'marker', stepIndex: 8, text: marker }), marker)
    f.state.segments.push({ stepIndex: 8, text: marker })
    f.state.maxStepIndex = 8
    await f.hooks.handle('Stop', stopInput())
    const record = f.hooks.record({ ok: true, final: marker })
    assert.equal(record.blocks[0].outcome, 'pass')
    assert.equal(f.hooks.reply.text, original)
    const roles = f.hooks.roles()
    const parser = createDshParser('sess-demo', { replyOf: async () => ({ kind: 'reply', ...f.hooks.reply }), piecesOf: async () => [{ step: 1, piece: 0, role: roles.get('draft') }, { step: 1, piece: 1, role: roles.get('marker') }] })
    const events = [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [original, marker].map(text => ({ type: 'text', text })) } } },
        { seq: 3, type: 'turn/end', data: { turn: 1 } },
    ]
    const entries = []
    for (const event of events) entries.push(...(await parser.feed(event)).entries)
    assert.deepEqual(entries.filter(row => row.kind === '过程'), [])
    assert.deepEqual(entries.filter(row => row.kind === '回复').map(row => row.text), [original])
})

test('定稿、失败轮编号和记录 outcome/disposition', async () => {
    const noReply = makeTurn()
    assert.equal(noReply.hooks.reply, null)
    noReply.answers.set('turnEnd', { reply: { text: '定稿', disposition: 'revised' } })
    assert.deepEqual(await noReply.hooks.handle('Stop', stopInput()), {})
    assert.deepEqual(noReply.hooks.reply, { text: '定稿', disposition: 'revised' })
    const replyCopy = noReply.hooks.reply
    replyCopy.text = '被改的副本'
    assert.equal(noReply.hooks.reply.text, '定稿')
    assert.equal(noReply.hooks.record({ ok: true, final: '末段' }).disposition, 'revised')
    assert.equal('disposition' in makeTurn().hooks.record({ ok: true }), false)

    const failedTurn = makeTurn({
        run: async (event, input) => {
            if (event === 'turnEnd') throw new Error('turnEnd failed')
            return {}
        },
    })
    await failedTurn.hooks.handle('Stop', stopInput())
    assert.equal(failedTurn.reports[0].detail.data.turn, 'turn-demo')

    const maxed = makeTurn()
    maxed.answers.set('turnEnd', { continue: '第一次' })
    await maxed.hooks.handle('Stop', stopInput())
    maxed.state.maxStepIndex = 8
    maxed.answers.set('turnEnd', { continue: '第二次' })
    await maxed.hooks.handle('Stop', stopInput())
    maxed.state.maxStepIndex = 9
    maxed.answers.set('turnEnd', { reply: { text: '到上限仍定稿', disposition: 'pass' } })
    assert.deepEqual(await maxed.hooks.handle('Stop', stopInput()), {})
    assert.deepEqual(maxed.hooks.reply, { text: '到上限仍定稿', disposition: 'pass' })
    assert.equal(maxed.hooks.record({ ok: true, final: '' }).disposition, 'pass')
})
