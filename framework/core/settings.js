/** 模块声明设置项；核心只保存会话、项目覆盖值，角色和默认值由声明方读取。 */
import { describeError } from '../executor/errors.js'
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

const nameSchema = z.string().regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/)
const scopeSchema = z.enum(['session', 'project'])
const jsonSchema = z.json()
// null 表示这一层没有覆盖；{ value: null } 则是明确设置为 JSON null。
const slotSchema = z.object({ value: jsonSchema }).strict().nullable()
export const settingsTables = {
    settings: { valueSchema: z.record(nameSchema, jsonSchema) },
    setting_changes: {
        valueSchema: z.object({
            by: z.object({ kind: z.string() }).passthrough(),
            at: z.number(),
            action: z.enum(['set', 'clear', 'cancel']),
            reason: z.string().optional(),
            scope: scopeSchema,
            id: z.string(),
            name: nameSchema,
            from: slotSchema,
            to: slotSchema,
            applied: z.enum(['now', 'next-turn', 'next-conversation']).optional(),
        }).strict(),
    },
}

const copy = value => value === undefined ? undefined : structuredClone(value)
const hubOnly = who => who?.kind === 'session' && who.role === 'hub'
// 逻辑键仍是 session:<编号> / project:<编号>；per-record 后端的文件名只收路径安全字符。
export const storageKey = (scope, id) => Buffer.from(`${scope}:${id}`, 'utf8').toString('base64url')

/**
 * declare({ name, describe, validate(value), levels, fallback(sessionId), effect }) -> 撤销函数。
 * describe 用一句英文说明值的形状；fallback 交回 { value, source: 'role' | 'default' }，可异步；levels 可以为空。
 * 可选 read(sessionId)、write(sessionId, value) 成对提供时只允许 session 级，值由声明方持有，不要求 fallback。
 * write 交回 { applied: 'now' | 'next-turn' | 'next-conversation', note }；这类项不支持 clear，变更记录仍写并记下 applied。
 * resolve(sessionId, name) -> Promise<{ value, source }>；resolveSync 同步返回，拒绝异步 read/fallback。
 * resolveProject(projectId, name) / resolveProjectSync(projectId, name) -> { value, source }（异步版返回 Promise）。
 * 项目须登记且项须允许 project；只取项目覆盖或 fallback(null)，后者必须交回 default，不取会话和角色。
 * onChange(name, listener) -> 撤销函数；清除时事件的 value 为 undefined。
 */
export function createSettings(domain, { sessions, sessionExists, projectExists, report }) {
    const declarations = new Map()
    const values = () => domain.table('settings')
    const changes = () => domain.table('setting_changes')
    let busy = Promise.resolve()
    const serial = job => {
        const next = busy.then(job)
        busy = next.catch(() => {})
        return next
    }

    function declared(name) {
        const entry = declarations.get(name)
        if (entry === undefined) throw new Error(`设置项 ${name} 没有登记（模块可能未启用）`)
        return entry
    }

    function declare(spec) {
        if (!nameSchema.safeParse(spec?.name).success) throw new TypeError('设置项 name 要是 <模块>.<项>')
        if (declarations.has(spec.name)) throw new Error(`设置项 ${spec.name} 已登记`)
        if (typeof spec.describe !== 'string' || spec.describe.trim() === '') throw new TypeError('设置项 describe 要用一句英文说明值的形状')
        if (typeof spec.validate !== 'function') throw new TypeError('设置项 validate 要是函数')
        const adapted = spec.read !== undefined || spec.write !== undefined
        if (adapted && (typeof spec.read !== 'function' || typeof spec.write !== 'function')) throw new TypeError('设置项 read、write 要成对提供函数')
        if (adapted && (spec.levels?.length !== 1 || spec.levels[0] !== 'session')) throw new TypeError('read/write 设置项只允许会话级')
        if (!adapted && typeof spec.fallback !== 'function') throw new TypeError('设置项 fallback 要是函数')
        if (!Array.isArray(spec.levels) || spec.levels.some(level => !scopeSchema.safeParse(level).success) || new Set(spec.levels).size !== spec.levels.length) {
            throw new TypeError('设置项 levels 要是 session、project 的子集')
        }
        if (typeof spec.effect !== 'string' || spec.effect.trim() === '') throw new TypeError('设置项 effect 要写明什么时候生效')
        const entry = { ...spec, levels: [...spec.levels], listeners: new Set() }
        declarations.set(spec.name, entry)
        return () => {
            if (declarations.get(spec.name) === entry) declarations.delete(spec.name)
            entry.listeners.clear()
        }
    }

    function onChange(name, listener) {
        const entry = declared(name)
        if (typeof listener !== 'function') throw new TypeError('设置项的 listener 要是函数')
        entry.listeners.add(listener)
        return () => entry.listeners.delete(listener)
    }

    function stored(scope, id, name) {
        const row = values().get(storageKey(scope, id))
        return row !== undefined && Object.hasOwn(row, name) ? { value: copy(row[name]), source: scope } : null
    }

    function override(id, name, entry) {
        if (entry.levels.includes('session')) {
            const result = stored('session', id, name)
            if (result !== null) return result
        }
        if (entry.levels.includes('project')) {
            const project = sessions.projectOf(id)
            const result = project === null ? null : stored('project', project.id, name)
            if (result !== null) return result
        }
        return null
    }

    function fallbackResult(name, result, project = false) {
        if (project && result?.source !== 'default') throw new TypeError(`设置项 ${name} 的 fallback(null) 要交回 { value, source: 'default' }`)
        if (!['role', 'default'].includes(result?.source) || !Object.hasOwn(result, 'value')) {
            throw new TypeError(`设置项 ${name} 的 fallback 要交回 { value, source: 'role' | 'default' }`)
        }
        return { value: copy(result.value), source: result.source }
    }

    async function resolve(sessionId, name) {
        const entry = declared(name)
        const id = String(sessionId)
        if (entry.read !== undefined) return { value: copy(await entry.read(id)), source: 'session' }
        return override(id, name, entry) ?? fallbackResult(name, await entry.fallback(id))
    }

    function resolveSync(sessionId, name) {
        const entry = declared(name)
        const id = String(sessionId)
        if (entry.read !== undefined) {
            const value = entry.read(id)
            if (typeof value?.then === 'function') {
                Promise.resolve(value).catch(() => {})
                throw new TypeError(`设置项 ${name}：read 是异步的，用 resolve`)
            }
            return { value: copy(value), source: 'session' }
        }
        const result = override(id, name, entry)
        if (result !== null) return result
        const fallback = entry.fallback(id)
        if (typeof fallback?.then === 'function') {
            // 调用已经产生了 Promise；接住其拒绝，调用方只收到下面的同步合同错误。
            Promise.resolve(fallback).catch(() => {})
            throw new TypeError(`设置项 ${name}：这一项的 fallback 是异步的，用 resolve`)
        }
        return fallbackResult(name, fallback)
    }

    function projectEntry(projectId, name) {
        const entry = declared(name)
        if (!entry.levels.includes('project')) throw new Error(`设置项 ${name} 不允许在 project 级解析`)
        if (typeof projectId !== 'string' || projectId.trim() === '') throw new TypeError('id 要是项目编号')
        if (!projectExists(projectId)) throw new Error(`项目 ${projectId} 未在 workspaceRegistry 登记`)
        return entry
    }

    async function resolveProject(projectId, name) {
        const entry = projectEntry(projectId, name)
        return stored('project', projectId, name) ?? fallbackResult(name, await entry.fallback(null), true)
    }

    function resolveProjectSync(projectId, name) {
        const entry = projectEntry(projectId, name)
        const result = stored('project', projectId, name)
        if (result !== null) return result
        const fallback = entry.fallback(null)
        if (typeof fallback?.then === 'function') {
            Promise.resolve(fallback).catch(() => {})
            throw new TypeError(`设置项 ${name}：这一项的 fallback 是异步的，用 resolveProject`)
        }
        return fallbackResult(name, fallback, true)
    }

    async function checkTarget(scope, id, allowStoredProject = false) {
        if (!scopeSchema.safeParse(scope).success) throw new TypeError('scope 只能是 session 或 project')
        if (typeof id !== 'string' || id.trim() === '') throw new TypeError('id 要是会话编号或项目编号')
        if (scope === 'session' && !await sessionExists(id)) throw new Error(`会话 ${id} 不存在`)
        if (scope === 'project' && !projectExists(id)) {
            const row = allowStoredProject ? values().get(storageKey(scope, id)) : undefined
            if (row === undefined || Object.keys(row).length === 0) throw new Error(`项目 ${id} 未在 workspaceRegistry 登记`)
            return true
        }
        return false
    }

    async function show(scope, id) {
        const projectMissing = await checkTarget(scope, id, true)
        const items = []
        for (const [name, entry] of declarations) {
            // 项目没有角色；只列该项目确实存着、当前仍登记且允许在此层设置的值。
            const result = scope === 'session' ? await resolve(id, name) : entry.levels.includes('project') ? stored(scope, id, name) : null
            if (result !== null) items.push({ name, ...result, describe: entry.describe, effect: entry.effect })
        }
        return { scope, id, ...projectMissing ? { projectMissing: true } : {}, items }
    }

    function notify(entry, event) {
        for (const listener of [...entry.listeners]) {
            try {
                Promise.resolve(listener(copy(event))).catch(error => failed(error))
            } catch (error) {
                failed(error)
            }
        }
        function failed(error) {
            report('core/settings-listener-failed', { text: `设置项 ${event.name} 的变更通知失败（${describeError(error)}）`, data: { scope: event.scope, id: event.id, name: event.name } })
        }
    }

    function checkValue(name, value) {
        let json
        try {
            json = JSON.stringify(value)
        } catch {
            throw new TypeError(`设置项 ${name} 的 value 要是 JSON 值`)
        }
        if (json === undefined) throw new TypeError(`设置项 ${name} 的 value 要是 JSON 值`)
        if (json.length > 4096) throw new TypeError(`设置项 ${name} 的 value 序列化后不能超过 4096 个字符`)
        // 对象或数组各算一层，标量不增加嵌套层数。
        function checkDepth(item, depth) {
            if (item === null || typeof item !== 'object') return
            if (depth > 8) throw new TypeError(`设置项 ${name} 的 value 嵌套不能超过 8 层`)
            for (const child of Object.values(item)) checkDepth(child, depth + 1)
        }
        checkDepth(value, 1)
        const parsed = jsonSchema.safeParse(value)
        if (!parsed.success) throw new TypeError(`设置项 ${name} 的 value 要是 JSON 值`)
        return copy(parsed.data)
    }

    async function execute(args, by) {
        if (!hubOnly(by)) throw new Error('assistant_settings 只给中枢使用')
        const { action, scope, id } = args
        if (!['show', 'set', 'clear'].includes(action)) throw new TypeError('action 只能是 show、set 或 clear')
        if (action === 'show') return show(scope, id)
        return mutate(args, by)
    }

    // 模块内部的设置写入与工具复用同一校验、队列、审计及通知；权限仍由各公开入口负责。
    function mutate(args, by) {
        const { action, scope, id, name } = args
        // 写操作按顺序读旧值和写新值，防止同一行上两个项互相盖掉。
        return serial(async () => {
            await checkTarget(scope, id, action === 'clear')
            const entry = declared(name)
            if (!entry.levels.includes(scope)) throw new Error(`设置项 ${name} 不允许在 ${scope} 级设置`)
            if (entry.read !== undefined && action === 'clear') throw new Error(`设置项 ${name} 的当前值由上游保存，不支持清除`)
            let value
            if (action === 'set') {
                if (!Object.hasOwn(args, 'value')) throw new TypeError('set 要写 value')
                value = checkValue(name, args.value)
                try {
                    await entry.validate(copy(value))
                } catch (error) {
                    throw new TypeError(`设置项 ${name} 的值不合法：${describeError(error)}`)
                }
            }
            if (declarations.get(name) !== entry) throw new Error(`设置项 ${name} 已撤销登记`)
            if (entry.read !== undefined) {
                const at = Date.now()
                const key = `${at}-${randomUUID()}`
                const audit = { by: copy(by), at, action, scope, id, name, from: { value: copy(await entry.read(id)) }, to: { value: copy(value) } }
                // 先留痕；只有 write 成功且交回结构化结果，才记 applied、发通知。
                await changes().put(key, audit)
                const outcome = await entry.write(id, copy(value))
                if (!['now', 'next-turn', 'next-conversation'].includes(outcome?.applied) || typeof outcome.note !== 'string') throw new TypeError(`设置项 ${name} 的 write 要交回 { applied: 'now' | 'next-turn' | 'next-conversation', note }`)
                const { applied, note } = outcome
                await changes().put(key, { ...audit, applied })
                notify(entry, { scope, id, name, value, applied })
                return { scope, id, name, ...await resolve(id, name), effect: entry.effect, applied, note }
            }
            const key = storageKey(scope, id)
            const row = { ...values().get(key) }
            // 模块登记的伴随来源与值原子更新；工具单设不带来源，覆盖时也会清掉旧来源。
            // 条件撤销也在同一队列内比对，不能删掉排队期间会话自己另设的目标。
            if (args.onlyIfSource !== undefined && (entry.sourceKey === undefined || row[entry.sourceKey] !== args.onlyIfSource)) return { cleared: false }
            const from = Object.hasOwn(row, name) ? { value: copy(row[name]) } : null
            if (action === 'set') row[name] = value
            else delete row[name]
            if (entry.sourceKey !== undefined) {
                if (action === 'set' && args.source !== undefined) {
                    if (typeof args.source !== 'string' || args.source === '') throw new TypeError('设置来源要是非空字符串')
                    row[entry.sourceKey] = args.source
                } else delete row[entry.sourceKey]
            }
            // 存储域只提供单条 put/update 和同表 deleteMany，没有跨表事务。
            // 先留痕再写覆盖：后一步失败时最多留下未生效的记录，不会改了却没记录。
            const at = Date.now()
            await changes().put(`${at}-${randomUUID()}`, {
                by: copy(by), at, action, scope, id, name, from,
                to: action === 'set' ? { value: copy(value) } : null,
            })
            if (Object.keys(row).length === 0) await values().delete(key)
            else await values().put(key, row)
            notify(entry, { scope, id, name, value })
            const result = scope === 'session' ? await resolve(id, name) : stored(scope, id, name) ?? { value: null, source: null }
            return { scope, id, name, ...result, effect: entry.effect }
        })
    }

    // 核心内部的待换模型兑现与工具写入共用一把队列，避免同一设置行互相覆盖；不对模块公开。
    return Object.freeze({ declare, resolve, resolveSync, resolveProject, resolveProjectSync, onChange, execute, serial,
        set: (args, by) => mutate({ ...args, action: 'set' }, by),
        clear: (args, by) => mutate({ ...args, action: 'clear' }, by),
    })
}

/** 经核心登记工具：原生、其他执行方和外部端点都走同一套权限。 */
export function registerSettingsTool(core, settings) {
    core.tool(defineTool({
        name: 'assistant_settings',
        description: 'Show, set or clear module-declared session and project settings. Hub only. Session values inherit from project, role, then default. Project show lists only stored project overrides, including unregistered projects with retained settings (projectMissing: true); clear can remove those retained settings, but set requires a registered project. Clearing a project override returns null value/source because inheritance depends on the session. Each item\'s value shape is documented in show results under describe. Session items with read/write adapters read their owner\'s current value instead of storing a copy, reject clear, and return applied (now, next-turn or next-conversation) plus note when set. Values must serialize to at most 4096 JSON characters and nest at most 8 object/array levels. Results include the module\'s exact effect statement. Modules must declare settings before they can be used.',
        parameters: {
            action: { type: 'string', enum: ['show', 'set', 'clear'], required: true, description: 'Operation to perform.' },
            scope: { type: 'string', enum: ['session', 'project'], required: true, description: 'Override level or target to inspect.' },
            id: { type: 'string', required: true, description: 'An existing session ID or workspace project ID; show/clear also accept an unregistered project with retained settings.' },
            name: { type: 'string', description: 'Declared setting name (<module>.<item>); required for set and clear.' },
            value: { type: 'json', description: 'A JSON value (for example, a number of tokens or a provider/model string) accepted by the declared validator; required for set.' },
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async (args, exec) => JSON.stringify(await settings.execute(args ?? {}, core.caller(exec))),
    }), { effect: 'write', allow: hubOnly })
}
