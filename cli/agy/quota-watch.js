/**
 * Antigravity（agy 账号模式）剩余额度查询与低额度告警。
 *
 * - 经 `agy -p "/quota"` 读真实余量（官方只读斜杠命令，零模型 token，返回 Tab 分隔的池子/窗口/剩余百分比/重置时间）。
 * - 既给 5% 低额度告警用（在每轮 cli-agy 结束后后台节流顺手查一次，不另起常驻进程），
 *   也给双池耗尽关闸后的 `probeQuota()` 用（避免拿只测登录态的 `agy models` 误判额度已恢复）。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/agy/quota-watch
 */

import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { execFile as execFileCallback } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { ACCOUNT_AUTH_PATTERN } from './failure.js'
import { isolatedEnv } from '../version.js'

const defaultExecFile = promisify(execFileCallback)
const HOUR_MS = 3_600_000

/** 池子标识与中文名。 */
export function poolInfo(rawPool) {
    const text = String(rawPool ?? '').trim()
    if (/gemini/i.test(text)) return { poolKey: 'gemini', poolLabel: 'Gemini 模型池' }
    if (/claude|gpt/i.test(text)) return { poolKey: 'claude', poolLabel: 'Claude / GPT 模型池' }
    const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unknown'
    return { poolKey: slug, poolLabel: text || '未知模型池' }
}

/** 窗口标识与中文名。 */
export function windowInfo(rawWindow) {
    const text = String(rawWindow ?? '').trim()
    if (/weekly/i.test(text)) return { windowKey: 'weekly', windowLabel: '周额度' }
    if (/five\s*hour|5\s*hour/i.test(text)) return { windowKey: 'five-hour', windowLabel: '5 小时额度' }
    const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'window'
    return { windowKey: slug, windowLabel: text || '窗口额度' }
}

/**
 * 解析 `agy -p "/quota"` 的标准输出（每行 4 列 Tab 分隔：池子、窗口、剩余百分比、ISO 重置时间）。
 * @param stdout - `agy -p "/quota"` 输出。
 * @returns 解析出的条目数组；无法解析任何条目时返回空数组。
 */
export function parseAgyQuota(stdout) {
    if (typeof stdout !== 'string' || stdout.trim() === '') return []
    const entries = []
    for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (line === '') continue
        const parts = line.split('\t').map(part => part.trim())
        if (parts.length < 3) continue
        const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(parts[2])
        if (pctMatch === null) continue
        const remainingPct = Number(pctMatch[1])
        if (!Number.isFinite(remainingPct)) continue
        const parsedReset = parts[3] ? Date.parse(parts[3]) : NaN
        const resetsAt = Number.isFinite(parsedReset) ? parsedReset : null
        const { poolKey, poolLabel } = poolInfo(parts[0])
        const { windowKey, windowLabel } = windowInfo(parts[1])
        entries.push({
            pool: parts[0],
            poolKey,
            poolLabel,
            window: parts[1],
            windowKey,
            windowLabel,
            remainingPct,
            resetsAt,
        })
    }
    return entries
}

/** 合并驱动环境变量（Windows 不分大小写覆盖）。 */
function mergeDriverEnv(env, driverEnv, platform) {
    const merged = { ...env }
    for (const [key, value] of Object.entries(driverEnv ?? {})) {
        if (platform === 'win32') {
            const upper = key.toUpperCase()
            for (const existing of Object.keys(merged)) {
                if (existing.toUpperCase() === upper) delete merged[existing]
            }
        }
        merged[key] = value
    }
    return merged
}

/**
 * 在隔离临时目录运行 `agy -p "/quota"` 读取真实剩余额度（零 token，不碰用户主目录）。
 */
export async function queryAgyQuota({
    path,
    driverEnv = {},
    env = process.env,
    execFile = defaultExecFile,
    tmpRoot = tmpdir(),
    timeoutMs = 30_000,
    platform = process.platform,
} = {}) {
    if (typeof path !== 'string' || path === '') return { ok: false, entries: [], reason: '未配置 agy 路径' }
    const home = await mkdtemp(join(tmpRoot, 'dsh-agy-quota-'))
    try {
        const merged = mergeDriverEnv(env, driverEnv, platform)
        const { stdout, stderr } = await execFile(path, ['-p', '/quota'], {
            env: isolatedEnv(merged, home),
            cwd: home,
            timeout: timeoutMs,
            windowsHide: true,
        })
        const entries = parseAgyQuota(stdout)
        if (entries.length === 0) {
            const sample = `${stdout ?? ''}\n${stderr ?? ''}`.trim().slice(0, 200)
            return { ok: false, entries: [], authError: ACCOUNT_AUTH_PATTERN.test(sample), reason: sample || 'agy /quota 没有返回额度数据' }
        }
        return { ok: true, entries }
    } catch (error) {
        const output = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${describeError(error)}`.trim()
        return { ok: false, entries: [], authError: ACCOUNT_AUTH_PATTERN.test(output), reason: output.slice(0, 200) }
    } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {})
    }
}

/**
 * 按 `/quota` 真实读数判断额度闸门是否可以打开：
 * - 任一池子（Gemini 或 Claude/GPT）的所有窗口都 > 0%：返回 `allowed`；
 * - 所有已知池子都仍有窗口为 0%：返回 `rejected`，附最早重置时间；
 * - 读不到或网络出错：返回 `unknown`。
 */
export function probeOutcomeFromQuota(result) {
    if (!result?.ok || !Array.isArray(result.entries) || result.entries.length === 0) {
        return { status: 'unknown', via: 'quota' }
    }
    const byPool = new Map()
    for (const entry of result.entries) {
        const list = byPool.get(entry.poolKey) ?? []
        list.push(entry)
        byPool.set(entry.poolKey, list)
    }
    let earliestPoolReady = null
    for (const items of byPool.values()) {
        if (items.every(item => item.remainingPct > 0)) {
            return { status: 'allowed', via: 'quota' }
        }
        // 一个池子要等它所有 0% 窗口全部重置才可用（取该池 0% 窗口的最大重置时间）；全局取各池可用时间的最小值。
        const blocked = items.filter(item => item.remainingPct <= 0)
        if (blocked.every(item => item.resetsAt !== null)) {
            const poolReadyAt = Math.max(...blocked.map(item => item.resetsAt))
            if (earliestPoolReady === null || poolReadyAt < earliestPoolReady) {
                earliestPoolReady = poolReadyAt
            }
        }
    }
    const summary = result.entries
        .filter(item => item.remainingPct <= 0)
        .map(item => `${item.poolLabel}${item.windowLabel} 0%`)
        .join('、')
    return {
        status: 'rejected',
        via: 'quota',
        cause: 'usage',
        reason: summary || 'Antigravity 各模型池额度仍为 0%',
        resetsAt: earliestPoolReady,
    }
}

/** 重置时间按指定时区格式化成 `MM-DD HH:MM`。 */
export function formatResetClock(resetsAt, timezone = 'Asia/Shanghai') {
    if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) return '重置时间未知'
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(new Date(resetsAt)).map(part => [part.type, part.value]))
    return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

/** 按小时取整的重置周期桶：规避接口返回时间几百毫秒漂移导致同周期重报。 */
export function resetCycleBucket(resetsAt) {
    return typeof resetsAt === 'number' && Number.isFinite(resetsAt)
        ? String(Math.round(resetsAt / HOUR_MS))
        : 'none'
}

/** 生成报给中枢的低额度告警文案（重置时间固定按 Asia/Shanghai 输出，与标签“北京时间”严格一致）。 */
export function lowQuotaAlertText(entry) {
    const pct = Number.isInteger(entry.remainingPct) ? `${entry.remainingPct}%` : `${entry.remainingPct.toFixed(1)}%`
    const reset = entry.resetsAt !== null ? `，将于 ${formatResetClock(entry.resetsAt, 'Asia/Shanghai')}（北京时间）重置` : ''
    return `【反重力额度告警】Antigravity「${entry.poolLabel}」${entry.windowLabel}仅剩 ${pct}${reset}。请转告用户。`
}

/**
 * 低额度盯梢器（无常驻进程，由每轮 cli-agy 结束时节流顺手触发）。
 * 每个 `<池子>:<窗口>` 在同一重置周期只报一次；恢复高于阈值或进入下个重置周期后重新起算。
 */
export function createQuotaWatcher({
    thresholdPct = () => 5,
    checkMinutes = () => 10,
    query,
    alert,
    timezone = () => 'Asia/Shanghai',
    now = Date.now,
    logger,
} = {}) {
    let lastCheckedAt = 0
    let inFlight = null
    /** `<poolKey>:<windowKey>` -> `{ resetBucket }` */
    const alerted = new Map()

    async function runCheck() {
        const threshold = Number(thresholdPct())
        if (!Number.isFinite(threshold) || threshold < 0 || typeof query !== 'function') return []
        const result = await query()
        if (!result?.ok || !Array.isArray(result.entries)) return []
        const sent = []
        const tz = timezone?.() || 'Asia/Shanghai'
        for (const entry of result.entries) {
            const slotKey = `${entry.poolKey}:${entry.windowKey}`
            const bucket = resetCycleBucket(entry.resetsAt)
            if (entry.remainingPct > threshold) {
                alerted.delete(slotKey)
                continue
            }
            if (alerted.get(slotKey)?.resetBucket === bucket) continue
            const key = `agy-quota-low:${entry.poolKey}:${entry.windowKey}:${bucket}`
            const text = lowQuotaAlertText(entry, tz)
            try {
                const delivered = await alert?.({ key, text, entry })
                if (delivered?.status !== 'unavailable' && delivered?.status !== 'unknown') {
                    alerted.set(slotKey, { resetBucket: bucket })
                    sent.push({ key, text, entry, status: delivered?.status ?? 'delivered' })
                }
            } catch (error) {
                logger?.warn?.(`galatea-cli: 发送反重力低额度告警失败（${slotKey}）：${describeError(error)}`)
            }
        }
        return sent
    }

    function maybeCheck({ force = false } = {}) {
        const threshold = Number(thresholdPct())
        if (!Number.isFinite(threshold) || threshold < 0) return null
        if (inFlight !== null) return inFlight
        const minGap = Math.max(0, Number(checkMinutes()) || 0) * 60_000
        const current = now()
        if (!force && lastCheckedAt > 0 && current - lastCheckedAt < minGap) return null
        lastCheckedAt = current
        inFlight = runCheck().catch((error) => {
            logger?.warn?.(`galatea-cli: 查反重力剩余额度失败：${describeError(error)}`)
            return []
        }).finally(() => {
            inFlight = null
        })
        return inFlight
    }

    return Object.freeze({ maybeCheck, alerted })
}
