/**
 * agy 的钩子命令：把事件原样转给 DSH 本机的端点，再把端点交回的原样写到标准输出。
 *
 * agy 调钩子时把事件 JSON 从标准输入交来，从标准输出读结果。这个脚本不解析 agy 的格式、不判断任何东西：
 * 转发、核对、拒绝都在 DSH 的端点里。附有轮中插话时，写完标准输出后再向端点确认。所以 agy 换了版本、事件里多了字段，这里
 * 不用跟着改，也不用为各家 CLI 各写一份。
 *
 * 跑法：`node hook.mjs <driver> <event>`，命令由 `agy/home.js` 的 `hookCommand` 拼出来。地址、令牌和
 * 这一轮的编号从环境变量来（`DSH_CLI_HOOK_URL`、`DSH_CLI_HOOK_TOKEN`、`DSH_CLI_TURN`），每次起进程时
 * 现写，这一轮结束就作废。
 *
 * 端点没响应（连不上、超时、状态码不是 2xx、交回的不是 `{ stdout }`、两个环境变量缺了）时不能把失败交给
 * agy：钩子命令失败会让那次工具调用算失败。所以这里一律退 0，按事件给一句兜底——工具调用拒绝并说明原因，
 * 别的事件给空对象，这一轮照跑。标准错误只写一行原因，不写令牌。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/hook
 */

/** 端点的地址、令牌、轮次。 */
const URL_ENV = 'DSH_CLI_HOOK_URL'
const TOKEN_ENV = 'DSH_CLI_HOOK_TOKEN'
const TURN_ENV = 'DSH_CLI_TURN'

/**
 * 等端点最多多久：比 agy 给这个钩子的时限（`agy/home.js` 的 `HOOK_TIMEOUTS`：`Stop` 60 秒，别的 30 秒）短 5 秒。
 * agy 先到时限会把钩子进程结束掉，那样兜底的拒绝就来不及写出去了。
 */
const TIMEOUT_MS = Object.freeze({ Stop: 55_000 })
const DEFAULT_TIMEOUT_MS = 25_000

/** 端点没响应时，工具调用先不执行。 */
const DENY = '{"decision":"deny","reason":"DSH 没响应，这次工具调用先不执行。"}'

/** 端点没响应时，别的事件给空对象。 */
const EMPTY = '{}'

/** 读标准输入，读完为止；钩子的事件可能不小（带工具参数和整段输入）。 */
async function readStdin() {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    return Buffer.concat(chunks).toString('utf8')
}

/** 交来的东西能 JSON.parse 就是事件，不能就原样包成 `{ raw }`，不猜。 */
function parseInput(text) {
    try {
        return JSON.parse(text)
    } catch {
        return { raw: text }
    }
}

/** 把原因整理成一行，令牌换成占位符。 */
function reasonOf(error, token) {
    const message = String(error?.message ?? error).replace(/\s+/g, ' ')
    return typeof token === 'string' && token !== '' ? message.split(token).join('[令牌]') : message
}

/** 端点交回的结果；不是这个样子就抛错，交给兜底。 */
async function forward({ driver, event, input }) {
    const url = process.env[URL_ENV]
    const token = process.env[TOKEN_ENV]
    if (url === undefined || url === '' || token === undefined || token === '') {
        throw new Error(`${URL_ENV} 或 ${TOKEN_ENV} 没设`)
    }
    const response = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ driver, event, turn: process.env[TURN_ENV] ?? null, input }),
        signal: AbortSignal.timeout(TIMEOUT_MS[event] ?? DEFAULT_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`DSH 端点回了 ${response.status}`)
    const result = await response.json()
    if (typeof result?.stdout !== 'string') throw new Error('DSH 端点交回的不是 { stdout }')
    return result
}

async function acknowledge(ackId) {
    try {
        await fetch(process.env[URL_ENV], {
            method: 'POST',
            headers: { Authorization: `Bearer ${process.env[TOKEN_ENV]}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: 'SteerAck', ackId }),
            signal: AbortSignal.timeout(2_000),
        })
    } catch {
        // 确认失败时，收件箱会在下一轮交付这条消息。
    }
}

const driver = process.argv[2] ?? ''
const event = process.argv[3] ?? ''

// agy 里钩子命令失败，那次工具调用会被当成失败；不管出什么事都退 0。
process.exitCode = 0

try {
    const input = parseInput(await readStdin())
    const payload = await forward({ driver, event, input })
    if (typeof payload.steerAck === 'string' && payload.steerAck !== '') {
        const written = await new Promise(resolve => process.stdout.write(payload.stdout, error => resolve(!error)))
        if (written) await acknowledge(payload.steerAck)
    } else {
        process.stdout.write(payload.stdout)
    }
} catch (error) {
    const token = process.env[TOKEN_ENV]
    console.error(`hook: ${reasonOf(error, token)}`)
    process.stdout.write(event === 'PreToolUse' ? DENY : EMPTY)
}
