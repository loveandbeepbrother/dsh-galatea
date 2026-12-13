/**
 * team 面板（第 5 步）用的 Host 路由。只走上游 Connection 的精确路由：Host、Origin、Cookie 和主人身份由 Connection 核对，
 * 所以这里的“用户”就是 DSH 的主人本人，记录里写 `recordedBy: 'ui'`，和中枢代录（`hub`）分得开。
 *
 * - `GET  state?team=`：面板要的全部数据：team 列表、名册、消息、看板、决定记录、成员状态和用量、额度闸门。
 *   读不到的写明读不到（`error`），不给 0 或旧值。
 * - `POST post`：用户在群里发言（from `user`），照常叫醒被 @ 的成员。
 * - `POST rule`：按用户看到的版次追加批准、不批、拍板、要补材料或暂缓。之后发群通知。
 * - `GET  member?team=&member=`：一个成员的对话（它会话里的消息）、在不在跑、存着没交的话、额度。
 * - `POST say`：用户直接对一个成员说话，走上游的用户入口交进它的会话；回复留在会话里，不去群和手机。
 * - `GET file`、`GET dir`、`POST file-open`：查看团队路径下的本机原件。
 *
 * @module @loveandbeepbrother/dsh-galatea-team/routes
 */

import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { LedgerError } from './ledger.js'

export const ROUTE_PREFIX = '/api/galatea-team'

export class OriginalRouteError extends Error {
    constructor(status, message) {
        super(message)
        this.status = status
    }
}

/**
 * @param connection - 上游 Connection（只读 `fetch.register`）。
 * @param api - 面板的各路由处理器，出错消息给页面看。
 * @returns 撤销函数。
 */
export function registerTeamRoutes(connection, api) {
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
    const readJson = async (request) => {
        try {
            return await request.json()
        } catch {
            return undefined
        }
    }
    const guard = run => async (request) => {
        try {
            const result = await run(request)
            return result instanceof Response ? result : json(200, result)
        } catch (error) {
            if (error instanceof LedgerError && error.detail?.latest !== undefined) {
                return json(409, { error: describeError(error), latest: error.detail.latest })
            }
            return json(error instanceof OriginalRouteError ? error.status : 400, { error: describeError(error) })
        }
    }
    const original = (name, read) => guard(async (request) => {
        if (typeof api[name] !== 'function') throw new OriginalRouteError(404, '原件接口不可用')
        return api[name](await read(request), request.signal)
    })
    const originalQuery = (request) => {
        const params = new URL(request.url).searchParams
        return { team: params.get('team'), path: params.get('path') }
    }
    const routes = [
        { path: `${ROUTE_PREFIX}/state`, method: 'GET', fetch: guard(request => api.state(new URL(request.url).searchParams.get('team'))) },
        { path: `${ROUTE_PREFIX}/pause`, method: 'POST', fetch: guard(async request => {
            const { paused, reason } = await readJson(request) ?? {}
            if (typeof paused !== 'boolean') throw new LedgerError('paused 必须是布尔值')
            if (reason !== undefined && typeof reason !== 'string') throw new LedgerError('reason 必须是字符串')
            return api.pause({ paused, reason })
        }) },
        { path: `${ROUTE_PREFIX}/post`, method: 'POST', fetch: guard(async request => api.post(await readJson(request) ?? {})) },
        { path: `${ROUTE_PREFIX}/rule`, method: 'POST', fetch: guard(async request => api.rule(await readJson(request) ?? {})) },
        { path: `${ROUTE_PREFIX}/member`, method: 'GET', fetch: guard((request) => { const params = new URL(request.url).searchParams; return api.member({ team: params.get('team'), member: params.get('member'), limit: params.get('limit') ?? 80 }) }) },
        { path: `${ROUTE_PREFIX}/say`, method: 'POST', fetch: guard(async request => api.say(await readJson(request) ?? {})) },
        { path: `${ROUTE_PREFIX}/file`, method: 'GET', fetch: original('file', originalQuery) },
        { path: `${ROUTE_PREFIX}/dir`, method: 'GET', fetch: original('dir', originalQuery) },
        { path: `${ROUTE_PREFIX}/file-open`, method: 'POST', fetch: original('fileOpen', async request => await readJson(request) ?? {}) },
    ]
    const disposers = routes.map(route => connection.fetch.register({ path: route.path, methods: [route.method], requestBody: 'buffered', fetch: route.fetch }))
    return () => {
        for (const dispose of disposers) dispose()
    }
}

/** 北京时间今天零点的时刻（“今天的用量”按北京时间算）。 */
export function startOfDayBeijing(at) {
    const offset = 8 * 3600_000
    return Math.floor((at + offset) / 86_400_000) * 86_400_000 - offset
}

/** 一个会话从某个时刻起的模型用量（每条模型消息带的 usage 累加）。 */
export function usageSince(events, since) {
    const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 }
    for (const event of events ?? []) {
        if (event?.type !== 'assistant/message') continue
        const at = Number(event.at ?? event.time ?? event.timestamp ?? NaN)
        if (Number.isFinite(at) && at < since) continue
        const u = event.data?.usage ?? {}
        usage.steps += 1
        usage.inputTokens += Number(u.inputTokens ?? 0)
        usage.cacheReadTokens += Number(u.cacheReadTokens ?? 0)
        usage.outputTokens += Number(u.outputTokens ?? 0)
    }
    return usage
}
