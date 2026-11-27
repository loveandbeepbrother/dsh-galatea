#!/usr/bin/env node
/** 无状态外部收件箱等待器；地址读发现文件，令牌只从环境变量读。 */
import { describeError } from '../executor/errors.js'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms))

class WaitProtocolError extends Error {}

async function call(discovery, token, args, timeoutMs) {
    const { url } = JSON.parse(await readFile(discovery, 'utf8'))
    const response = await fetch(url, {
        method: 'POST', signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
        headers: {
            authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json',
            'x-mind-framework-client': 'wait-script', 'x-mind-framework-result-only': '1',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name: 'assistant_wait', arguments: args } }),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    let answer
    try {
        answer = await response.json()
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        throw new WaitProtocolError(`响应 JSON 解析失败：${describeError(error)}`)
    }
    if (answer.error) throw new Error(answer.error.message != null ? describeError(answer.error) : '工具端点报错')
    const text = (answer.result?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')
    if (answer.result?.isError) throw new Error(text)
    try {
        return JSON.parse(text)
    } catch (error) {
        throw new WaitProtocolError(`工具结果 JSON 解析失败：${describeError(error)}`)
    }
}

/** write 的回调完成才算打印成功（包括背压）；不能用 console.log 的返回值确认。 */
export function writeOutput(text, stream = process.stdout) {
    return new Promise((resolve, reject) => {
        const failed = error => { stream.off('error', failed); reject(error) }
        stream.once('error', failed)
        try {
            stream.write(`${text}\n`, error => {
                // 写失败时流随后还会发 error，保留一次性监听器接住它。
                if (error) { reject(error); return }
                stream.off('error', failed); resolve()
            })
        } catch (error) { failed(error) }
    })
}

function elapsedText(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '未知'
    if (ms < 1000) return `${Math.floor(ms)} 毫秒`
    let seconds = Math.floor(ms / 1000)
    const parts = []
    for (const [unit, size] of [['天', 86400], ['小时', 3600], ['分', 60], ['秒', 1]]) {
        const value = Math.floor(seconds / size)
        if (value) parts.push(`${value} ${unit}`)
        seconds %= size
    }
    return parts.join(' ')
}

/** 返回进程退出码；依赖注入只用于低成本本地测试，不改变公开 CLI 默认间隔。 */
export async function runWait(options = {}, { env = process.env, now = Date.now, sleep = sleepDefault, print = writeOutput, warn = console.error } = {}) {
    const discovery = options.discovery ?? env.MIND_FRAMEWORK_DISCOVERY
    const tokenEnv = options.tokenEnv ?? env.MIND_FRAMEWORK_TOKEN_ENV
    if (!discovery) throw new Error('用 --discovery 或 MIND_FRAMEWORK_DISCOVERY 指定发现文件')
    if (!tokenEnv) throw new Error('用 --token-env 或 MIND_FRAMEWORK_TOKEN_ENV 指定令牌的环境变量名')
    const maxMinutes = options.maxMinutes === undefined ? Infinity : Number(options.maxMinutes)
    if (!(maxMinutes > 0)) throw new Error('--max-minutes 要是正数')
    const deadline = now() + maxMinutes * 60000
    let pendingAck = null
    for (;;) {
        const remaining = deadline - now()
        if (remaining <= 0) return 2
        try {
            const token = env[tokenEnv]
            if (!token) throw new Error(`环境变量 ${tokenEnv} 里没有令牌`)
            if (pendingAck !== null) {
                await call(discovery, token, { action: 'ack', ids: pendingAck }, Math.min(60000, remaining))
                return 0
            }
            const answer = await call(discovery, token, { action: 'next', timeoutMs: Math.min(50000, remaining) }, Math.min(60000, remaining))
            if (!Array.isArray(answer?.waits)) throw new WaitProtocolError('next 没交回 waits 数组')
            if (answer.waits.length === 0) continue
            try {
                for (const item of answer.waits) await print(`登记编号：${item.id}\n种类：${item.kind}\n说明：${item.note || item.ref || ''}\n结局：${item.status}\n用时：${elapsedText(item.elapsedMs)}\n${item.text}`)
                if (Number.isInteger(answer.remaining) && answer.remaining > 0) {
                    await print(`（还有 ${answer.remaining} 条已完成等待未取，再次运行本脚本继续取）`)
                }
            } catch (error) {
                warn(`打印等待结果失败，未确认收件：${describeError(error)}`)
                return 1
            }
            // 打印成功后只重试同一组幂等 ack；响应丢失不能回到 next。
            pendingAck = answer.waits.map(item => item.id)
        } catch (error) {
            if (error instanceof WaitProtocolError) {
                warn(`等待 DSH 协议错误：${describeError(error)}`)
                return 1
            }
            warn(`等待 DSH：${describeError(error)}；30 秒后重试。`)
            const left = deadline - now()
            if (left <= 0) return 2
            await sleep(Math.min(30000, left))
        }
    }
}

function parseArgs(args) {
    const options = {}
    const names = { '--discovery': 'discovery', '--token-env': 'tokenEnv', '--max-minutes': 'maxMinutes' }
    for (let index = 0; index < args.length; index += 2) {
        const key = names[args[index]]
        if (!key || !args[index + 1]) throw new Error('用法：node wait.mjs --discovery <发现文件> --token-env <令牌环境变量名> [--max-minutes <分钟>]')
        options[key] = args[index + 1]
    }
    return options
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    try { process.exitCode = await runWait(parseArgs(process.argv.slice(2))) }
    catch (error) { console.error(describeError(error)); process.exitCode = 1 }
}
