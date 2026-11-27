/**
 * 测试用的假 agy：照真 agy 1.5.8 的样子跑一轮，每一步做什么由测试写好的“剧情”决定。
 *
 * 为什么有它：`cli` 执行方每轮起一个真 agy 跑一轮，真 agy 要花钱、要联网、行为也不可控，整条流程的测试
 * 用不了。这个脚本只要一个 node，就能让“模型写了什么、调没调工具、钩子拦不拦、模型请求失败怎么收”
 * 一件件按剧情发生，测试再读它写下的日志核对。
 *
 * 跑法：`node fake-agy.mjs <真 agy 的参数…>`。参数和真 agy 一样（`--input-format`、`--output-format`、
 * `--dangerously-skip-permissions` 这些），这里只认 `--model` 和 `--conversation`，别的不管；只有一个
 * `--version` 时打印版本号就退，别的都不做。
 *
 * 剧情：`FAKE_AGY_SCENARIO` 指的 JSON（对话编号、哪些对话编号是存在的、开头发不发 `init`、依次做什么）。
 * 日志：`FAKE_AGY_LOG` 指的文件，每件事追加一行 JSON；没给就不写。会话目录在 `HOME`，钩子配置和 MCP
 * 配置从 `<HOME>/.gemini/config/` 读；模型请求打到 `GOOGLE_GEMINI_BASE_URL` 上。
 *
 * 有几样照真 agy 1.5.8 的行为，不能按“更合理”的写法改：
 * - `--conversation` 给的编号不存在时只在标准错误警告一句、悄悄开一个新对话，不报错；
 * - 模型请求 4xx、5xx 时发一条 `ERROR` 的 `result`，退出码 3；
 * - `PostToolUse` 在工具那一步结束的事件之前调；
 * - 钩子命令失败时 `PreToolUse` 当作拒绝，别的事件当没给结果。
 */

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

/** 假 agy 报的版本号。 */
const VERSION = '1.5.8'

/** 剧情没写新对话编号时用的那个。 */
const DEFAULT_CONVERSATION = 'fake-conv-new'

/** 子智能体的步没写对话编号时用的那个（剧情书里的例子）。 */
const DEFAULT_SUBAGENT_CONVERSATION = 'fake-sub-1'

/** `init` 里报给执行方的工具名。 */
const TOOL_NAMES = ['read_file', 'write_file', 'run_command']

/** 带 `matcher` 的两个钩子事件：它们说的是“哪种工具调用”，别的事件说的是“什么时候”。 */
const TOOL_HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse'])

/** 钩子配置没写 `timeout` 时等几秒，照 `cli/agy/home.js` 写进去的那份。 */
const HOOK_TIMEOUTS = Object.freeze({ PreToolUse: 30, PostToolUse: 30, PreInvocation: 30, Stop: 60 })

/** `text` 步没写 `usage` 时按这个算。 */
const DEFAULT_USAGE = Object.freeze({ input: 100, output: 10, cacheRead: 0 })

/** 写进日志的回应正文最多留几个字。 */
const LOG_BODY_LIMIT = 4000

/** 子智能体里只许这几步：别的步（发事件、退出、再开子智能体）会把主事件流搅乱。 */
const SUBAGENT_STEPS = new Set(['text', 'tool', 'sleep'])

/** 这一轮的主对话编号：第一条 `init` 里的那个，最后的 `result` 和钩子输入都用它。 */
let mainId = ''

/** 命令行里认出来的模型名。 */
let modelName = ''

/** 标准输入交来的这一轮的消息。 */
let prompt = ''

/** 主对话写下的文字段，按先来后到，最后的 `result.response` 要连起来用。 */
const mainTexts = []

/** 主对话用掉的 token：`result.usage` 是各段相加。 */
const mainUsage = { input: 0, output: 0, cacheRead: 0 }

/**
 * 这一轮到这里就结束：`line` 是最后要写到标准输出的那一行（没有是空串），`code` 是退出码。
 * 不能直接 `process.exit`：管道里的最后几行可能还没写完。`reason` 是要写进标准错误的一句话。
 */
class Fatal extends Error {
    constructor(line, code, reason) {
        super(`exit ${code}`)
        this.line = line
        this.code = code
        this.reason = reason
    }
}

/** 这一轮已经开始（开头日志写过了）：决定出错时要不要补一行 `end` 日志。 */
let started = false

/** 往标准错误写一行。用同步写：这一行常常是退出前的最后一句，异步写会被 `process.exit` 截掉。 */
function stderrLine(text) {
    try {
        writeSync(2, `${text}\n`)
    } catch {
        // 标准错误关了，没有别的地方可写。
    }
}

/** 对象（不是数组、不是 null）才当剧情里的对象用。 */
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 读一个文件，读不到是 null（不存在、不是文件、没权限都算读不到）。 */
function readText(path) {
    try {
        return readFileSync(path, 'utf8')
    } catch {
        return null
    }
}

/** 环境变量的值；没设为 null，好让日志里看得出“没给”。 */
function envOrNull(name) {
    const value = process.env[name]
    return value === undefined ? null : value
}

/** 出错的说法：尽量只留一句话。 */
function messageOf(error) {
    return String(error?.message ?? error).replace(/\s+/g, ' ')
}

/** 每件事追加一行 JSON 到日志文件。没给日志路径、写不进去都不影响这一轮，那是核对用的东西。 */
function logEvent(entry) {
    const path = process.env.FAKE_AGY_LOG
    if (path === undefined || path === '') return
    try {
        appendFileSync(path, `${JSON.stringify(entry)}\n`)
    } catch {
        // 日志写不进去不该把这一轮弄砸。
    }
}

/** 一条事件写一行到标准输出。 */
function emit(event) {
    process.stdout.write(`${JSON.stringify(event)}\n`)
}

/** `step_update` 事件：里面那层由调用方拼好。 */
function stepUpdate(stepUpdate) {
    return { event: 'step_update', step_update: stepUpdate }
}

/**
 * 这一轮的最后一行：写完就退出。标准输出是管道时写是异步的，早退会把最后几行丢掉，
 * 所以退出码放在这一行的写完回调里。
 */
function finish(line, code) {
    process.exitCode = code
    process.stdout.write(line ?? '', () => {
        logEvent({ kind: 'end', code })
        process.exit(code)
    })
}

/** 取这个对话的下一个步编号：主对话从 2 起，子智能体从 0 起，同一步的两条事件用同一个编号。 */
function nextStepIndex(ctx) {
    const index = ctx.nextStep
    ctx.nextStep += 1
    return index
}

/** 真 agy 这一轮的默认请求体。 */
function defaultBody() {
    return {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        systemInstruction: { parts: [{ text: 'fake agy system prompt' }] },
        generationConfig: {},
    }
}

/** 默认的模型请求路径。 */
function defaultModelPath() {
    return `/v1beta/models/${modelName}:streamGenerateContent?alt=sse`
}

/** 用量字段：缺了、不是数或不是正数都按 0。 */
function tokenCount(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** 这一步的用量：没写 `usage` 按默认值，写了但缺某项的按 0。 */
function usageOf(step) {
    if (!isRecord(step.usage)) return { ...DEFAULT_USAGE }
    return {
        input: tokenCount(step.usage.input),
        output: tokenCount(step.usage.output),
        cacheRead: tokenCount(step.usage.cacheRead),
    }
}

/** 事件里那份用量：`total_tokens` 是输入加输出，不算缓存读。 */
function usageEvent(usage) {
    return {
        input_tokens: usage.input,
        output_tokens: usage.output,
        thinking_tokens: 0,
        cache_read_tokens: usage.cacheRead,
        total_tokens: usage.input + usage.output,
    }
}

/** 会话目录：钩子和 MCP 配置都在它下面的 `.gemini/config/`。 */
function homeDir() {
    return process.env.HOME ?? ''
}

/** 钩子配置里的路径。 */
function hooksPath() {
    return join(homeDir(), '.gemini', 'config', 'hooks.json')
}

/** MCP 配置里的路径。 */
function mcpPath() {
    return join(homeDir(), '.gemini', 'config', 'mcp_config.json')
}

/** 读 `hooks.json`：没有、读不出、不是对象都是 null（当没配钩子）。 */
function readHooks() {
    const text = readText(hooksPath())
    if (text === null) return null
    try {
        const parsed = JSON.parse(text)
        return isRecord(parsed) ? parsed : null
    } catch {
        return null
    }
}

/** 读 `mcp_config.json`：读不到是 null，日志里也是这么记的。 */
function readMcp() {
    const text = readText(mcpPath())
    if (text === null) return null
    try {
        return JSON.parse(text)
    } catch {
        return null
    }
}

/**
 * 这个事件要跑哪几条钩子命令：顶层的每个键（不只是 `dsh`）都看；`PreToolUse`、`PostToolUse` 还要
 * `matcher` 匹配得上工具名才跑。
 */
function hooksFor(config, event, toolName) {
    const commands = []
    for (const group of Object.values(config)) {
        if (!isRecord(group)) continue
        const entries = group[event]
        if (!Array.isArray(entries)) continue
        for (const entry of entries) {
            if (!isRecord(entry)) continue
            if (TOOL_HOOK_EVENTS.has(event)) {
                const matcher = entry.matcher
                // 没写 matcher 的当全部都匹配；写了但正则不对的，当作匹配不上，不拿它去跑命令。
                if (typeof matcher === 'string' && !matchesTool(matcher, toolName)) continue
                for (const hook of Array.isArray(entry.hooks) ? entry.hooks : []) {
                    if (isRecord(hook) && typeof hook.command === 'string') commands.push(hook)
                }
                continue
            }
            if (typeof entry.command === 'string') commands.push(entry)
        }
    }
    return commands
}

/** `matcher` 当正则匹配工具名。 */
function matchesTool(matcher, toolName) {
    try {
        return new RegExp(matcher).test(toolName)
    } catch {
        return false
    }
}

/**
 * 跑一条钩子命令：输入 JSON 写进它的标准输入再关上，收标准输出；到时间还没退出就结束它，按失败算。
 * 环境原样传下去：钩子命令要读 `DSH_CLI_HOOK_URL`、`DSH_CLI_HOOK_TOKEN`、`DSH_CLI_TURN`。
 * 起不来（命令不对、环境不允许起进程）算失败，不往外抛：这一轮还得按钩子失败的规矩往下走。
 */
function callHookCommand(command, input, timeoutSeconds) {
    return new Promise((resolve) => {
        const chunks = []
        let timedOut = false
        let settled = false
        let timer = null
        /** 收尾：起不来、超时、正常退出都从这里交一次结果。 */
        const done = (exitCode) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve({ exitCode, stdout: Buffer.concat(chunks).toString('utf8') })
        }
        let child
        try {
            child = spawn(command, { shell: true, env: process.env, windowsHide: true })
        } catch {
            done(null)
            return
        }
        timer = setTimeout(() => {
            timedOut = true
            child.kill()
        }, timeoutSeconds * 1000)
        // 钩子命令先退了、不读标准输入时写会报 EPIPE：那不是这一轮的错，结果按退出码和标准输出判断。
        child.stdin?.on('error', () => {})
        child.stdout?.on('data', chunk => chunks.push(chunk))
        child.on('error', () => done(null))
        child.on('close', code => done(timedOut ? null : code))
        try {
            child.stdin.write(JSON.stringify(input))
            child.stdin.end()
        } catch {
            // 进程没起来时写它的标准输入会把起不来的错抛出来，按失败算。
            done(null)
        }
    })
}

/**
 * 钩子交回的值：退出码不是 0 或超时算失败（`PreToolUse` 当作拒绝）；标准输出 `trim()` 后是空串是 `{}`，
 * 能 `JSON.parse` 就是解析结果，都不是也当 `{}`。
 */
function hookValue(event, run) {
    if (run.exitCode !== 0) return event === 'PreToolUse' ? { decision: 'deny', reason: 'hook failed' } : {}
    const text = run.stdout.trim()
    if (text === '') return {}
    try {
        return JSON.parse(text)
    } catch {
        return {}
    }
}

/**
 * 调一次钩子：没有 `hooks.json` 时记一行 `missing`、交回 `{}`；有就依次跑，每跑一条记一行。
 * 同一事件有好几条时 `PreToolUse` 取第一个拒绝，别的取最后一条的结果。
 */
async function runHook(event, input) {
    const config = readHooks()
    if (config === null) {
        logEvent({ kind: 'hook', event, input, missing: true })
        return {}
    }
    const toolName = typeof input?.toolCall?.name === 'string' ? input.toolCall.name : ''
    const commands = hooksFor(config, event, toolName)
    let result = {}
    let denied = null
    for (const hook of commands) {
        const timeout = typeof hook.timeout === 'number' && hook.timeout > 0 ? hook.timeout : (HOOK_TIMEOUTS[event] ?? 30)
        const run = await callHookCommand(hook.command, input, timeout)
        const value = hookValue(event, run)
        logEvent({ kind: 'hook', event, input, exitCode: run.exitCode, stdout: run.stdout, result: value })
        if (denied === null && event === 'PreToolUse' && isRecord(value) && value.decision === 'deny') denied = value
        result = value
    }
    return denied ?? result
}

/**
 * 发一次模型请求：路径接在基地址后面，读完整个回应，记一行日志。
 * 状态码 400 及以上（且没有 `tolerate`）和连不上都发一条 `ERROR` 的 `result` 再退 3：真 agy 遇到 4xx、500 就是这样。
 */
async function requestModel({ path, method = 'POST', body, tolerate = false }) {
    const base = process.env.GOOGLE_GEMINI_BASE_URL ?? ''
    const url = `${base.replace(/\/+$/, '')}${path}`
    const headers = { 'content-type': 'application/json', 'x-goog-api-key': process.env.GOOGLE_API_KEY ?? '' }
    let status = 0
    let text = ''
    try {
        const response = await fetch(url, { method, headers, body })
        status = response.status
        text = await response.text()
    } catch (error) {
        const message = messageOf(error)
        logEvent({ kind: 'model', path, status, body: message.slice(0, LOG_BODY_LIMIT) })
        if (tolerate) return
        failGeneration({ code: 0, message, status: 'UNAVAILABLE' })
    }
    logEvent({ kind: 'model', path, status, body: text.slice(0, LOG_BODY_LIMIT) })
    if (status >= 400 && !tolerate) failGeneration(errorDetails(text, status))
}

/** 模型请求失败时发的那条 `result` 里的错误说法。 */
function failGeneration({ code, message, status }) {
    const error = `agent executor error: generating and executing: Error ${code}, Message: ${message}, Status: ${status}, Details: []`
    throw new Fatal(`${JSON.stringify({ event: 'result', result: { conversation_id: mainId, status: 'ERROR', error } })}\n`, 3)
}

/** 上游的错误体：`error.code`、`error.message`、`error.status`，读不出就分别用状态码、回应全文、`UNKNOWN`。 */
function errorDetails(text, status) {
    let parsed = null
    try {
        parsed = JSON.parse(text)
    } catch {
        parsed = null
    }
    const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : {}
    return {
        code: typeof error.code === 'number' ? error.code : status,
        message: typeof error.message === 'string' ? error.message : text,
        status: typeof error.status === 'string' ? error.status : 'UNKNOWN',
    }
}

/**
 * `text` 步：模型写一段文字。先过 `PreInvocation`、调一次模型，再把文字分两半发出去
 * （`ACTIVE` 带前一半，`DONE` 带后一半和用量），用量和文字记下来给最后的 `result`。
 * 子智能体里只做前面两件事：它自己的步不进主事件流。
 */
async function textStep(step, ctx) {
    const stepIndex = nextStepIndex(ctx)
    await runHook('PreInvocation', { conversationId: ctx.conversationId, stepIdx: stepIndex })
    if (step.model !== false) {
        const body = isRecord(step.model) ? JSON.stringify(step.model) : JSON.stringify(defaultBody())
        await requestModel({ path: defaultModelPath(), body })
    }
    if (ctx.subagent) return
    const text = typeof step.text === 'string' ? step.text : ''
    const usage = usageOf(step)
    // 按字符数一半：汉字和 emoji 不能被切成半个。
    const chars = Array.from(text)
    const half = Math.floor(chars.length / 2)
    if (text !== '') {
        emit(stepUpdate({
            conversation_id: mainId,
            step_index: stepIndex,
            state: 'ACTIVE',
            step_type: 'agent_response',
            text_delta: chars.slice(0, half).join(''),
        }))
    }
    const done = {
        conversation_id: mainId,
        step_index: stepIndex,
        state: 'DONE',
        step_type: 'agent_response',
    }
    if (text !== '') done.text_delta = chars.slice(half).join('')
    done.duration_seconds = 0.1
    done.usage = usageEvent(usage)
    emit(stepUpdate(done))
    mainTexts.push(text)
    mainUsage.input += usage.input
    mainUsage.output += usage.output
    mainUsage.cacheRead += usage.cacheRead
}

/**
 * `tool` 步：调一个工具。先过 `PreToolUse`，被拒就不调 `PostToolUse`、发 `ERROR`；
 * 没被拒就先调 `PostToolUse`（真 agy 在这个顺序：钩子在前，工具步结束那条在后），再发 `DONE`。
 * 子智能体里只调这两个钩子，不往标准输出写。
 */
async function toolStep(step, ctx) {
    const stepIndex = nextStepIndex(ctx)
    const name = step.name
    const args = isRecord(step.args) ? step.args : {}
    const toolCall = { name, args }
    const decision = await runHook('PreToolUse', { conversationId: ctx.conversationId, stepIdx: stepIndex, toolCall })
    const denied = isRecord(decision) && decision.decision === 'deny'
    if (!ctx.subagent) {
        emit(stepUpdate({
            conversation_id: mainId,
            step_index: stepIndex,
            state: 'ACTIVE',
            step_type: 'tool',
            tool_name: name,
            tool_info: { name, parameters: args },
        }))
    }
    if (!denied) {
        await runHook('PostToolUse', { conversationId: ctx.conversationId, stepIdx: stepIndex, toolCall, error: '' })
    }
    if (ctx.subagent) return
    const toolInfo = { name, parameters: args }
    if (denied) {
        const reason = typeof decision.reason === 'string' ? decision.reason : ''
        toolInfo.error = { type: 'TOOL_ERROR', message: `tool call denied by pre-tool hook: ${reason}` }
    } else {
        toolInfo.output = step.output === undefined ? '' : step.output
    }
    const ending = {
        conversation_id: mainId,
        step_index: stepIndex,
        state: denied ? 'ERROR' : 'DONE',
        step_type: 'tool',
        tool_name: name,
    }
    ending.duration_seconds = 0.1
    ending.tool_info = toolInfo
    emit(stepUpdate(ending))
}

/** 子智能体那一步的 `subagents`：真 agy 这一轮报的形状。 */
function subagentList() {
    return [{ type_name: 'self', role: '示例', initial_prompt: '示例' }]
}

/**
 * `subagent` 步：开一个子智能体。主事件流发 `ACTIVE`，按子智能体的规矩跑里面的步（自己的步编号从 0 起、
 * 不进主事件流），完了发 `DONE`，`subagents[0]` 补上子对话的编号。
 */
async function subagentStep(step, ctx) {
    const stepIndex = nextStepIndex(ctx)
    emit(stepUpdate({
        conversation_id: mainId,
        step_index: stepIndex,
        state: 'ACTIVE',
        step_type: 'subagent',
        tool_name: 'invoke_subagent',
        subagent_info: { subagents: subagentList() },
    }))
    const subId = typeof step.conversationId === 'string' && step.conversationId !== '' ? step.conversationId : DEFAULT_SUBAGENT_CONVERSATION
    await runSteps(step.steps, { conversationId: subId, subagent: true, nextStep: 0 })
    const done = subagentList().map(subagent => ({ ...subagent, conversation_id: subId }))
    emit(stepUpdate({
        conversation_id: mainId,
        step_index: stepIndex,
        state: 'DONE',
        step_type: 'subagent',
        tool_name: 'invoke_subagent',
        duration_seconds: 0.1,
        subagent_info: { subagents: done },
    }))
}

/**
 * `stop` 步：这一轮要停下。先过 `Stop`；它交回 `continue` 时跑 `then` 里的步，再调一次 `Stop`，
 * 第二次的结果只记日志、不再接着跑（真 agy 就是这样：拦下后的重写跑完再停一次）。
 */
async function stopStep(step, ctx) {
    const input = {
        conversationId: ctx.conversationId,
        terminationReason: typeof step.terminationReason === 'string' ? step.terminationReason : 'NO_TOOL_CALL',
        fullyIdle: step.fullyIdle === undefined ? true : step.fullyIdle,
        error: typeof step.error === 'string' ? step.error : '',
    }
    const decision = await runHook('Stop', input)
    if (!isRecord(decision) || decision.decision !== 'continue') return
    await runSteps(step.then, ctx)
    await runHook('Stop', input)
}

/**
 * `model` 步：单独发一次模型请求。`path`、`method`、`body` 都能换（认请求的地方要测别的形状），
 * `tolerate` 时失败也只记日志。
 */
async function modelStep(step) {
    const path = typeof step.path === 'string' && step.path !== '' ? step.path : defaultModelPath()
    const method = typeof step.method === 'string' && step.method !== '' ? step.method : 'POST'
    let body
    if (isRecord(step.body)) body = JSON.stringify(step.body)
    else if (typeof step.body === 'string') body = step.body
    else body = JSON.stringify(defaultBody())
    await requestModel({ path, method, body, tolerate: step.tolerate === true })
}

/** `http` 步里的地址：`mcp` 看会话目录里的 MCP 配置，`hook`、`model` 看环境变量。 */
function httpUrl(target) {
    if (target === 'mcp') {
        const server = readMcp()?.mcpServers?.dsh
        return typeof server?.serverUrl === 'string' ? server.serverUrl : null
    }
    if (target === 'hook') return envOrNull('DSH_CLI_HOOK_URL')
    if (target === 'model') return envOrNull('GOOGLE_GEMINI_BASE_URL')
    return null
}

/** `http` 步里的令牌：按种类去配置或环境里取，取不到是 null。 */
function httpToken(kind) {
    if (kind === 'mcp') {
        const value = readMcp()?.mcpServers?.dsh?.headers?.Authorization
        if (typeof value !== 'string') return null
        return value.startsWith('Bearer ') ? value.slice('Bearer '.length) : value
    }
    if (kind === 'hook') return envOrNull('DSH_CLI_HOOK_TOKEN')
    if (kind === 'model') {
        // 转发的基地址最后一段就是它的令牌。
        const base = envOrNull('GOOGLE_GEMINI_BASE_URL')
        if (base === null) return null
        return base.split('/').filter(part => part !== '').at(-1) ?? null
    }
    return null
}

/**
 * `http` 步：拿某个令牌直接请求某个地址，专门测“拿着钩子的令牌去打 MCP 端点”这类走错门的情况。
 * 不管成败都记一行日志、接着往下走：这一轮的重点在后面几步。
 */
async function httpStep(step) {
    const target = step.target
    const kind = step.token
    const url = httpUrl(target)
    const token = httpToken(kind)
    let status = 0
    let body = ''
    if (url === null || token === null) {
        body = `取不到 ${String(target)} 的地址或 ${String(kind)} 的令牌`
    } else {
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${token}`,
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify(step.body ?? {}),
            })
            status = response.status
            body = await response.text()
        } catch (error) {
            body = messageOf(error)
        }
    }
    // 日志里只记令牌的种类，不记令牌本身：那是这一轮才能用的凭据。
    logEvent({ kind: 'http', target, token: kind, status, body: body.slice(0, LOG_BODY_LIMIT) })
}

/** `sleep` 步：等一会儿，测超时、乱序的时候用。 */
async function sleepStep(step) {
    const ms = typeof step.ms === 'number' && Number.isFinite(step.ms) && step.ms > 0 ? step.ms : 0
    await new Promise(resolve => setTimeout(resolve, ms))
}

/** `hang` 步：一直挂着，等到被结束（调用方测自己的超时用）。 */
function hangStep() {
    setInterval(() => {}, 2 ** 30)
    return new Promise(() => {})
}

/** 不认识的 `do`、子智能体里不许的步：标准错误写一行原因，退出码 1。 */
function refuse(message) {
    throw new Fatal('', 1, message)
}

/**
 * 跑一步。子智能体里只许 `text`、`tool`、`sleep`：别的步会往主事件流里写东西或者改这一轮的成败。
 */
async function runStep(step, ctx) {
    const kind = isRecord(step) ? step.do : undefined
    if (ctx.subagent && !SUBAGENT_STEPS.has(kind)) {
        refuse(`子智能体里不许这一步：${String(kind)}`)
    }
    if (kind === 'text') return textStep(step, ctx)
    if (kind === 'tool') return toolStep(step, ctx)
    if (kind === 'subagent') return subagentStep(step, ctx)
    if (kind === 'stop') return stopStep(step, ctx)
    if (kind === 'model') return modelStep(step)
    if (kind === 'http') return httpStep(step)
    if (kind === 'sleep') return sleepStep(step)
    if (kind === 'noise') {
        process.stdout.write(`${step.line ?? ''}\n`)
        return
    }
    if (kind === 'stderr') {
        stderrLine(String(step.text ?? ''))
        return
    }
    if (kind === 'hang') return hangStep()
    if (kind === 'exit') throw new Fatal('', typeof step.code === 'number' ? step.code : 0)
    if (kind === 'result') {
        const result = { conversation_id: mainId, status: typeof step.status === 'string' ? step.status : 'SUCCESS' }
        if (typeof step.error === 'string') result.error = step.error
        const code = typeof step.exit === 'number' ? step.exit : 0
        throw new Fatal(`${JSON.stringify({ event: 'result', result })}\n`, code)
    }
    refuse(`不认识的步骤：${String(kind)}`)
}

/** 依次跑剧情里的步。没写（`undefined`）就是没有，不算错。 */
async function runSteps(steps, ctx) {
    if (!Array.isArray(steps)) return
    for (const step of steps) await runStep(step, ctx)
}

/**
 * 主对话的编号：没有 `--conversation` 时用剧情说的新编号；给了就在 `known` 里看，不在就警告一句、
 * 开一个新对话（真 agy 找不到对话不报错，悄悄开新的）。
 */
function mainConversationId(scenario, conversation) {
    const fresh = typeof scenario.conversationId === 'string' && scenario.conversationId !== '' ? scenario.conversationId : DEFAULT_CONVERSATION
    if (conversation === undefined) return fresh
    const known = scenario.known
    if (!Array.isArray(known) || known.includes(conversation)) return conversation
    stderrLine(`warning: conversation "${conversation}" not found`)
    return fresh
}

/** 开头那三条：`init` 加两个已经跑完的步（这一轮的用户消息、系统消息）。 */
function emitInit() {
    emit({
        event: 'init',
        conversation_id: mainId,
        init: { model: modelName, cwd: process.cwd(), tools: TOOL_NAMES },
    })
    emit(stepUpdate({ conversation_id: mainId, step_index: 0, state: 'DONE', step_type: 'user_input' }))
    emit(stepUpdate({ conversation_id: mainId, step_index: 1, state: 'DONE', step_type: 'system_message', duration_seconds: 0.0005 }))
}

/** 参数：只认 `--model`、`--conversation`，别的照真 agy 那样收下不用。 */
function parseArgs(argv) {
    const parsed = { model: '', conversation: undefined }
    for (let index = 0; index < argv.length; index += 1) {
        if (argv[index] === '--model') {
            parsed.model = argv[index + 1] ?? ''
            index += 1
        } else if (argv[index] === '--conversation') {
            parsed.conversation = argv[index + 1] ?? ''
            index += 1
        }
    }
    return parsed
}

/** 读剧情文件：没给路径、读不出、不是 JSON 对象都说清楚原因，交给上层退 1。 */
function readScenario() {
    const path = process.env.FAKE_AGY_SCENARIO
    if (path === undefined || path === '') throw new Error('FAKE_AGY_SCENARIO 没给，不知道这一轮要做什么')
    const text = readText(path)
    if (text === null) throw new Error(`剧情文件读不出来：${path}`)
    let scenario
    try {
        scenario = JSON.parse(text)
    } catch {
        throw new Error(`剧情文件不是 JSON：${path}`)
    }
    if (!isRecord(scenario)) throw new Error(`剧情文件不是对象：${path}`)
    return scenario
}

/**
 * 读标准输入：调用方写一行就关。第一行非空的是 JSON，`message.content` 是这一轮的消息。
 * 解析不出时说清是哪种情况，交给上层退 1。
 */
async function readPrompt() {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString('utf8')
    const line = text.split(/\r?\n/).find(item => item.trim() !== '')
    if (line === undefined) throw new Error('标准输入里没有消息')
    let parsed
    try {
        parsed = JSON.parse(line)
    } catch {
        throw new Error('标准输入第一行不是 JSON')
    }
    const content = parsed?.message?.content
    if (typeof content !== 'string') throw new Error('标准输入里没有 message.content')
    return content
}

/** 开头那行日志：这一轮是怎么起的、拿到什么、会话目录里配了什么。 */
function logStart(argv) {
    logEvent({
        kind: 'start',
        argv,
        prompt,
        cwd: process.cwd(),
        env: {
            home: envOrNull('HOME'),
            userprofile: envOrNull('USERPROFILE'),
            baseUrl: envOrNull('GOOGLE_GEMINI_BASE_URL'),
            apiKey: envOrNull('GOOGLE_API_KEY'),
            hookUrl: envOrNull('DSH_CLI_HOOK_URL'),
            turn: envOrNull('DSH_CLI_TURN'),
            gitConfig: envOrNull('GIT_CONFIG_GLOBAL'),
        },
        mcp: readMcp(),
        hooksFile: existsSync(hooksPath()),
    })
}

/** 全部跑完的那条 `result`：`SUCCESS`，文字连起来，用量是各段相加。 */
function finishSuccess() {
    const result = {
        event: 'result',
        result: {
            conversation_id: mainId,
            status: 'SUCCESS',
            response: mainTexts.join(''),
            duration_seconds: 0.1,
            num_turns: 1,
            usage: {
                input_tokens: mainUsage.input,
                output_tokens: mainUsage.output,
                cache_read_tokens: mainUsage.cacheRead,
                total_tokens: mainUsage.input + mainUsage.output,
            },
        },
    }
    finish(`${JSON.stringify(result)}\n`, 0)
}

/** 起一轮：读剧情和标准输入、记开头日志、发开头三条、跑剧情、收尾。 */
async function runTurn(argv) {
    const args = parseArgs(argv)
    modelName = args.model
    const scenario = readScenario()
    prompt = await readPrompt()
    logStart(argv)
    started = true
    mainId = mainConversationId(scenario, args.conversation)
    if (scenario.noInit !== true) emitInit()
    await runSteps(scenario.steps, { conversationId: mainId, subagent: false, nextStep: 2 })
    finishSuccess()
}

const argv = process.argv.slice(2)

if (argv.length === 1 && argv[0] === '--version') {
    // 真 agy 的版本查询：只报版本，别的什么都不做（不起消息、不写日志）。
    process.stdout.write(`${VERSION}\n`, () => process.exit(0))
} else {
    try {
        await runTurn(argv)
    } catch (error) {
        if (error instanceof Fatal) {
            if (error.reason !== undefined) stderrLine(error.reason)
            finish(error.line, error.code)
        } else if (started) {
            // 跑到一半出了没料到的事：说清原因、照常退 1，已经写出去的事件留着。
            stderrLine(`fake-agy: ${messageOf(error)}`)
            finish('', 1)
        } else {
            // 这一轮还没能开始（剧情、标准输入不对）：标准错误写一行原因，退 1。
            stderrLine(`fake-agy: ${messageOf(error)}`)
            process.exit(1)
        }
    }
}
