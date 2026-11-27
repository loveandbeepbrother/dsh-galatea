/**
 * agy 事件流的读取器。
 *
 * CLI 执行方每轮起一个 agy 进程（`agy --output-format stream-json …`），它的标准输出一行一个 JSON 事件。
 * 这个模块只管“读”：一行一行喂进来，更新这一轮的状态、调回调。不起进程、不调核心、不碰存储；
 * 起进程、把文字交给渠道、把工具步交给核心的都在别处。
 *
 * 事件的样子按 agy 1.5.8 实测写（`init`、`step_update`、`result`；样本见 `cli/test/fixtures/agy-turn.jsonl`），
 * 版本换了要跟着核对一遍再改这里的取值。
 *
 * 用量有两处，别混：
 * - 当前上下文是这一轮主对话最后一次调模型的 `input_tokens + cache_read_tokens`（`contextTokens()`）；
 * - `result.usage` 是整段对话从头到现在的累计（续接时包括以前各轮），**不能**当这一轮用量，所以不用它。
 *   这一轮主对话输出的 token 数由各步 `output_tokens` 相加（`snapshot().outputTokens`）。
 *
 * 主对话和别处的步分开：`step_update.conversation_id` 不是第一条 `init` 里那个的，一律当别处来的
 * （子智能体自己的步不进这个流，这里只防备以后版本混进来）。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/agy/events
 */

/** 一个步结束的两种状态。 */
const ENDED = new Set(['DONE', 'ERROR'])

/** 主对话里不是写文字的几种步：判这一次运行是不是以文字收尾时，最后一段文字要在它们之后。 */
const ACTIONS = new Set(['tool', 'subagent', 'error_message'])

/** 用量字段：缺了或不是正数按 0。 */
function tokenCount(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 对象（不是数组、不是 null）才当事件或事件里的那段。 */
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 一个工具步或子智能体步用的是哪个工具：`tool_name` 优先，其次 `tool_info.name`。 */
function toolNameOf(update, info) {
    if (typeof update.tool_name === 'string' && update.tool_name !== '') return update.tool_name
    if (typeof info.name === 'string' && info.name !== '') return info.name
    return null
}

/**
 * 建一个事件读取器：喂行，读状态。
 *
 * @param handlers - 回调（都可省）：
 *   `now` 取当前时间；`onInit(conversationId)` 读到第一条 `init`；
 *   `onText({ stepIndex, text })` 主对话写完一段文字；`onToolDone({ stepIndex, name, parameters, output, error })`
 *   主对话一个工具步结束；`onModelCall({ stepIndex, usage })` 主对话一次调模型结束（`usage` 是 agy 的原字段）；
 *   `onSubagent({ stepIndex, state, conversationIds })` 一个子智能体步结束；
 *   `onResult(result)` 读到 `result`；`onForeign(stepUpdate)` 别的对话编号的步；
 *   `onNoise(line)` 不是 JSON 的行、重复的 `init`、认识的 `event` 之外的行。
 * @returns `push`、`snapshot`、`contextTokens`、`textsAfter`。
 */
export function createEventReader(handlers = {}) {
    /** 主对话的编号：第一条 `init` 的那个；还没来是 null。 */
    let conversationId = null
    /** 第一条 `init` 已经来过（它的编号能不能用都不再来第二条）。 */
    let started = false
    /** 见过的主对话最大 `step_index`；一个没见过是 -1。`step_index` 会跳号，所以记最大值。 */
    let maxStepIndex = -1
    /** 这一轮主对话最后一次调模型的用量：`{ input, cacheRead }`。 */
    let lastUsage = null
    /** 这一轮主对话输出的 token 数：各步 `output_tokens` 相加。 */
    let outputTokens = 0
    /** `result` 事件里那个对象。 */
    let result = null
    /** 最后喂进来一行的时间。 */
    let lastLineAt = null
    /** 主对话写完的文字段，按先来后到。 */
    const segments = []
    /** 还没写完的 `agent_response` 步的文字：`step_index` → 接起来的文字。 */
    const pendingText = new Map()
    /** 还没结束的工具步和子智能体步：`step_index` → `{ name, parameters }`。 */
    const activeTools = new Map()
    /**
     * 这一次运行主对话的出错步（`error_message`，比如调模型时流断了）：个数和最后一个的 `step_index`（没有是 -1）。
     * `result` 是整段对话的累计，以前出过的错会一直挂在上面，判这一次成败要看这里。
     */
    let errorSteps = 0
    let lastErrorStep = -1
    /** 这一次运行主对话最后一个工具步、子智能体步或出错步的 `step_index`（不论状态，没结束的也算；没有是 -1）。 */
    let lastActionStep = -1

    const clock = () => handlers.now?.() ?? Date.now()
    const noise = line => handlers.onNoise?.(line)

    /**
     * 一个主对话的 `agent_response` 步：`ACTIVE` 时陆续带 `text_delta`，`DONE` 时接起来算一段，
     * 并带上这一次调模型的用量。没写文字只调了工具的步，`DONE` 时没有 `text_delta`，不交。
     */
    function agentResponse(stepIndex, update) {
        const delta = typeof update.text_delta === 'string' ? update.text_delta : ''
        if (delta !== '') pendingText.set(stepIndex, (pendingText.get(stepIndex) ?? '') + delta)
        if (update.state !== 'DONE') return
        if (isRecord(update.usage)) {
            lastUsage = {
                input: tokenCount(update.usage.input_tokens),
                cacheRead: tokenCount(update.usage.cache_read_tokens),
            }
            outputTokens += tokenCount(update.usage.output_tokens)
            handlers.onModelCall?.({ stepIndex, usage: update.usage })
        }
        const written = pendingText.get(stepIndex) ?? ''
        pendingText.delete(stepIndex)
        if (written.trim() === '') return
        segments.push({ stepIndex, text: written })
        handlers.onText?.({ stepIndex, text: written })
    }

    /** 一个主对话的 `tool` 步：`ACTIVE` 开始，`DONE`（带输出）或 `ERROR`（带错误）结束。 */
    function toolStep(stepIndex, update) {
        const info = isRecord(update.tool_info) ? update.tool_info : {}
        if (update.state === 'ACTIVE') {
            activeTools.set(stepIndex, { name: toolNameOf(update, info), parameters: info.parameters })
            return
        }
        if (!ENDED.has(update.state)) return
        const startedStep = activeTools.get(stepIndex)
        activeTools.delete(stepIndex)
        handlers.onToolDone?.({
            stepIndex,
            name: toolNameOf(update, info) ?? startedStep?.name ?? null,
            parameters: info.parameters ?? startedStep?.parameters,
            output: info.output,
            error: isRecord(info.error) ? info.error.message : undefined,
        })
    }

    /**
     * 一个主对话的 `subagent` 步：`ACTIVE` 开始，`DONE`/`ERROR` 结束，结束时才交出去。
     * 子智能体自己的步走别处，这里只拿它那一串对话编号。
     */
    function subagentStep(stepIndex, update) {
        const info = isRecord(update.subagent_info) ? update.subagent_info : {}
        if (update.state === 'ACTIVE') {
            activeTools.set(stepIndex, { name: toolNameOf(update, info), parameters: undefined })
            return
        }
        if (!ENDED.has(update.state)) return
        activeTools.delete(stepIndex)
        const subagents = Array.isArray(info.subagents) ? info.subagents : []
        const conversationIds = subagents
            .map(subagent => (isRecord(subagent) ? subagent.conversation_id : undefined))
            .filter(id => typeof id === 'string' && id !== '')
        handlers.onSubagent?.({ stepIndex, state: update.state, conversationIds })
    }

    /** 一个 `step_update`：先分主对话和别处，再按步型处理。 */
    function stepUpdate(update, line) {
        if (conversationId === null || update.conversation_id !== conversationId) {
            handlers.onForeign?.(update)
            return
        }
        const stepIndex = update.step_index
        if (!Number.isInteger(stepIndex)) {
            noise(line)
            return
        }
        if (stepIndex > maxStepIndex) maxStepIndex = stepIndex
        if (ACTIONS.has(update.step_type) && stepIndex > lastActionStep) lastActionStep = stepIndex
        if (update.step_type === 'agent_response') agentResponse(stepIndex, update)
        else if (update.step_type === 'tool') toolStep(stepIndex, update)
        else if (update.step_type === 'subagent') subagentStep(stepIndex, update)
        else if (update.step_type === 'error_message' && ENDED.has(update.state)) {
            errorSteps += 1
            if (stepIndex > lastErrorStep) lastErrorStep = stepIndex
        }
    }

    /**
     * 这一次运行主对话是不是以写完的文字收尾：最后一段写完的文字在所有工具步、子智能体步、出错步之后，
     * 后面也没有还没写完的文字。`result` 是整段对话的累计，判这一次成败靠这个。
     */
    function answered() {
        const lastText = segments.reduce((last, segment) => Math.max(last, segment.stepIndex), -1)
        if (lastText < 0) return false
        return lastActionStep < lastText && [...pendingText.keys()].every(stepIndex => stepIndex < lastText)
    }

    return Object.freeze({
        /**
         * 喂一行（字符串，可能带行尾的 `\r`）。空行跳过；不是 JSON 的、重复的 `init`、认识的 `event`
         * 之外的行交给 `onNoise`，不抛错。每喂一行都记下时间。
         */
        push(line) {
            lastLineAt = clock()
            const text = String(line ?? '').replace(/\r+$/, '')
            if (text.trim() === '') return
            let event
            try {
                event = JSON.parse(text)
            } catch {
                noise(text)
                return
            }
            if (!isRecord(event) || typeof event.event !== 'string') {
                noise(text)
                return
            }
            if (event.event === 'init') {
                if (started) {
                    noise(text)
                    return
                }
                started = true
                conversationId = typeof event.conversation_id === 'string' && event.conversation_id !== '' ? event.conversation_id : null
                handlers.onInit?.(conversationId)
                return
            }
            if (event.event === 'step_update') {
                if (!isRecord(event.step_update)) {
                    noise(text)
                    return
                }
                stepUpdate(event.step_update, text)
                return
            }
            if (event.event === 'result') {
                if (!isRecord(event.result)) {
                    noise(text)
                    return
                }
                result = event.result
                handlers.onResult?.(result)
                return
            }
            noise(text)
        },

        /** 这一轮现在的样子（冻结的普通对象，给别处看、记日志用）。 */
        snapshot() {
            return Object.freeze({
                conversationId,
                maxStepIndex,
                activeTools: activeTools.size,
                segments: Object.freeze(segments.map(segment => Object.freeze({ stepIndex: segment.stepIndex, text: segment.text }))),
                lastUsage: lastUsage === null ? null : Object.freeze({ ...lastUsage }),
                outputTokens,
                result,
                lastLineAt,
                errorSteps,
                lastErrorStep,
                lastActionStep,
                answered: answered(),
            })
        },

        /** 当前上下文的 token 数：最后一次调模型的输入加缓存读（规格 2.4）；还没调过是 null。 */
        contextTokens() {
            return lastUsage === null ? null : lastUsage.input + lastUsage.cacheRead
        },

        /** `stepIndex` 之后写的那几段文字，按先后（照发标记要用：被拦下以后写的）。 */
        textsAfter(stepIndex) {
            return segments.filter(segment => segment.stepIndex > stepIndex).map(segment => segment.text)
        },
    })
}
