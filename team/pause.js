import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const steamInitReason = '正在检测游戏状态'
const steamReason = '用户在玩游戏'
const cooldownReason = '用户在玩游戏（刚退出，冷却缓冲中）'
const manualReason = '手动暂停'

export function isPauseReason(reason) {
    return reason === steamInitReason || reason === steamReason || reason === cooldownReason
        || reason === manualReason || (typeof reason === 'string' && reason.startsWith(`${manualReason}：`))
}

export async function readSteamRegistry(platform, run = exec) {
    if (platform !== 'win32') return { ok: true, appId: 0 }
    try {
        const { stdout } = await run('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'RunningAppID'], {
            windowsHide: true,
            timeout: 2000,
        })
        const value = stdout.match(/^\s*RunningAppID\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)[ \t\r]*$/im)?.[1]
        return value === undefined ? { ok: false } : { ok: true, appId: Number(value) }
    } catch (error) {
        // reg.exe uses exit code 1 for both missing entries and other registry errors.
        if (error.code === 1 && /unable to find the specified registry key or value|找不到指定的注册表项或值/i.test(error.stderr ?? '')) {
            return { ok: true, appId: 0 }
        }
        return { ok: false }
    }
}

export function createPauseController({
    config = {},
    now = Date.now,
    platform = process.platform,
    readSteamAppId = () => readSteamRegistry(platform),
    loadManual: readManual = async () => null,
    saveManual = async () => {},
    onResume = () => {},
    logger,
} = {}) {
    const { enabled = true, pollSeconds = 15, cooldownSeconds = 180 } = config
    const pollInterval = pollSeconds * 1000
    let manual = { paused: false, reason: '', by: 'hub', at: 0 }
    let initialized = !enabled
    let activeAppId = 0
    let lastPlayingAt = null
    let cooldownUntil = null
    let lastSampleStartedAt = null
    let inflight = null
    let manualWrite = Promise.resolve()
    let timer = null
    let running = false

    function sourceAndReason() {
        if (manual.paused) {
            return ['manual', manual.reason ? `${manualReason}：${manual.reason}` : manualReason]
        }
        if (!initialized) return ['steam-init', steamInitReason]
        if (activeAppId > 0) return ['steam', steamReason]
        if (cooldownUntil !== null) return ['steam-cooldown', cooldownReason]
        return [null, null]
    }

    function status() {
        const [source, reason] = sourceAndReason()
        const paused = source !== null
        return {
            paused,
            source,
            reason,
            manualPaused: manual.paused,
            effectivePaused: paused,
            manual: { ...manual },
            steam: { enabled, initialized, appId: activeAppId, lastPlayingAt, cooldownUntil },
        }
    }

    function notifyResumed(wasPaused) {
        if (wasPaused && sourceAndReason()[0] === null) {
            void Promise.resolve().then(onResume).catch(error => logger?.debug?.('team pause resume failed: %s', error?.message ?? error))
        }
    }

    function schedule() {
        if (!running || inflight !== null) return
        clearTimeout(timer)
        let delay = initialized ? pollInterval : 2000
        if (cooldownUntil !== null && lastSampleStartedAt < cooldownUntil) {
            delay = Math.min(delay, Math.max(0, cooldownUntil - now()))
        }
        timer = setTimeout(() => { void poll() }, delay)
        timer.unref?.()
    }

    function poll() {
        if (!enabled) return Promise.resolve()
        if (inflight !== null) return inflight.promise
        const startedAt = now()
        const promise = Promise.resolve().then(() => readSteamAppId()).then(result => {
            if (result?.ok !== true || !Number.isSafeInteger(result.appId) || result.appId < 0) {
                logger?.debug?.('team Steam pause sample failed')
                return
            }
            // Read the effective state at the transition, since a manual write can settle during the sample.
            const wasPaused = sourceAndReason()[0] !== null
            initialized = true
            if (result.appId > 0) {
                activeAppId = result.appId
                lastPlayingAt = now()
                cooldownUntil = null
            } else if (activeAppId > 0) {
                activeAppId = 0
                cooldownUntil = cooldownSeconds > 0 ? now() + cooldownSeconds * 1000 : null
            } else if (cooldownUntil !== null && startedAt >= cooldownUntil) {
                cooldownUntil = null
            }
            notifyResumed(wasPaused)
        }).catch(error => {
            logger?.debug?.('team Steam pause sample failed: %s', error?.message ?? error)
        }).finally(() => {
            lastSampleStartedAt = startedAt
            inflight = null
            schedule()
        })
        inflight = { startedAt, promise }
        return promise
    }

    async function waitReason() {
        if (enabled) {
            const at = now()
            const cooldownDue = cooldownUntil !== null && at >= cooldownUntil
            if (cooldownDue && inflight !== null && inflight.startedAt < cooldownUntil) {
                await inflight.promise
                if (cooldownUntil !== null && now() >= cooldownUntil) await poll()
            } else if (cooldownDue || !initialized || lastSampleStartedAt === null || at - lastSampleStartedAt > 2 * pollInterval) {
                await poll()
            }
        }
        return sourceAndReason()[1]
    }

    async function loadManual() {
        const saved = await readManual()
        if (saved) manual = { ...saved }
    }

    function setManual({ paused, reason = '', by }) {
        const write = manualWrite.then(async () => {
            const next = { paused, reason: paused ? reason : '', by, at: now() }
            await saveManual(next)
            const wasPaused = sourceAndReason()[0] !== null
            manual = next
            notifyResumed(wasPaused)
            return status()
        })
        manualWrite = write.catch(() => {})
        return write
    }

    function start() {
        if (running || !enabled) return
        running = true
        schedule()
    }

    function stop() {
        running = false
        clearTimeout(timer)
        timer = null
    }

    return { loadManual, poll, start, stop, waitReason, status, setManual }
}
