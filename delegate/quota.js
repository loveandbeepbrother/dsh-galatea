export const QUOTA_KINDS = Object.freeze(['minimax-token-plan'])

export function formatResetTime(ms, timezone = 'UTC') {
    if (!Number.isFinite(ms) || ms <= 0) return null
    const options = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
    let formatter
    try {
        formatter = new Intl.DateTimeFormat('zh-CN', { ...options, timeZone: timezone })
    } catch {
        formatter = new Intl.DateTimeFormat('zh-CN', { ...options, timeZone: 'UTC' })
    }
    const { month, day, hour, minute } = Object.fromEntries(formatter.formatToParts(ms).map(({ type, value }) => [type, value]))
    return `${month}-${day} ${hour}:${minute}`
}

export function formatRemains(ms) {
    if (!Number.isFinite(ms)) return null
    if (ms <= 0) return '0 分钟'
    const totalMinutes = Math.floor(ms / 60_000)
    if (totalMinutes === 0) return '< 1 分钟'
    const days = Math.floor(totalMinutes / 1_440)
    const hours = Math.floor(totalMinutes / 60) % 24
    const minutes = totalMinutes % 60
    if (days > 0) return `${days} 天${hours > 0 ? ` ${hours} 小时` : ''}`
    if (hours > 0) return `${hours} 小时${minutes > 0 ? ` ${minutes} 分钟` : ''}`
    return `${minutes} 分钟`
}

const numOrNull = value => Number.isFinite(value) ? value : null

function quotaWindow(window, remaining, remains, end, status, timezone) {
    const remainingPercent = numOrNull(remaining)
    const remainsMs = numOrNull(remains)
    const resetAtMs = numOrNull(end)
    return {
        window,
        remainingPercent,
        usedPercent: remainingPercent === null ? null : Math.max(0, Math.min(100, 100 - remainingPercent)),
        remainsMs,
        remainsText: formatRemains(remainsMs),
        resetAtMs,
        resetAt: formatResetTime(resetAtMs, timezone),
        status: numOrNull(status),
    }
}

export function parseMinimaxTokenPlan(body, { timezone } = {}) {
    if (body === null || typeof body !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(body))) {
        throw new Error('MiniMax Token Plan 响应应为普通对象')
    }
    if ('base_resp' in body && body.base_resp?.status_code !== 0) {
        throw new Error(`MiniMax Token Plan status_code=${body.base_resp?.status_code}，status_msg=${body.base_resp?.status_msg}`)
    }
    if (!Array.isArray(body.model_remains)) throw new Error('MiniMax Token Plan 响应的 model_remains 应为数组')
    return body.model_remains.map(item => ({
        pool: String(item.model_name ?? ''),
        interval: quotaWindow('5h', item.current_interval_remaining_percent, item.remains_time, item.end_time, item.current_interval_status, timezone),
        weekly: quotaWindow('weekly', item.current_weekly_remaining_percent, item.weekly_remains_time, item.weekly_end_time, item.current_weekly_status, timezone),
    })).sort((left, right) => Number(right.pool === 'general') - Number(left.pool === 'general'))
}

function windowSummary(label, { remainingPercent, resetAt }) {
    return `${label}余 ${remainingPercent === null ? '未知' : `${remainingPercent}%`}${resetAt ? `（重置 ${resetAt}）` : ''}`
}

export function createQuotaReader(quotasConfig, { fetchImpl = globalThis.fetch, env = process.env, now = Date.now, timezone = 'UTC' } = {}) {
    const entries = Object.entries(quotasConfig ?? {})
    const sourceName = (label, models) => models.length ? `${label}（别名：${models.join('、')}）` : label

    async function querySource([id, entry]) {
        const { kind, apiKeyEnv } = entry
        const label = entry.label || id
        const models = [...entry.models]
        const info = { id, label, kind, models }
        const failed = error => ({ ...info, ok: false, error })
        const url = URL.parse(entry.url)
        if (!url || !['http:', 'https:'].includes(url.protocol)) return failed('查询地址必须为绝对 HTTP/HTTPS URL')
        const apiKey = env?.[apiKeyEnv]?.trim()
        if (!apiKey) return failed(`环境变量 ${apiKeyEnv} 未设置`)

        let signal, body
        try {
            signal = AbortSignal.timeout(entry.timeoutMs > 0 ? entry.timeoutMs : 10_000)
            const res = await fetchImpl(entry.url, {
                method: 'GET',
                headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
                signal,
            })
            if (!res.ok) return failed(`HTTP ${res.status}`)
            body = await res.json()
        } catch (error) {
            return failed(signal?.aborted || error?.name === 'TimeoutError' ? '套餐余量查询超时' : '套餐余量请求失败')
        }

        const redact = value => value.replaceAll(apiKey, '[已隐藏]')
        let pools
        try {
            pools = parseMinimaxTokenPlan(body, { timezone })
        } catch (error) {
            return failed(redact(error.message))
        }
        for (const pool of pools) pool.pool = redact(pool.pool)
        const details = pools.map(({ pool, interval, weekly }) =>
            `${pool} ${windowSummary('5小时', interval)}、${windowSummary('周', weekly)}`).join('；')
        const summary = `${sourceName(label, models)}：${details || '无余量记录'}`.replace(/\s+/g, ' ')
        return { ...info, ok: true, pools, summary }
    }

    return {
        async query({ source } = {}) {
            if (entries.length === 0) {
                return { checkedAt: now(), sources: [], summary: '未配置外部套餐余量查询（delegate-framework.quotas）。' }
            }
            const selector = typeof source === 'string' ? source.trim() : ''
            const selected = selector ? entries.filter(([key, entry]) => key === selector || entry.models.includes(selector)) : entries
            if (selected.length === 0) {
                throw new Error(`未找到套餐余量查询源。已配置：${entries.map(([key, entry]) => sourceName(key, entry.models)).join('；')}`)
            }
            const sources = await Promise.all(selected.map(querySource))
            const summary = sources.map(result => result.ok ? result.summary : `${sourceName(result.label, result.models)}：查询失败（${result.error}）`).join('\n')
            return { checkedAt: now(), sources, summary }
        },
    }
}
