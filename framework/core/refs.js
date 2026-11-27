/**
 * 交接文档里的 `〔种类:编号〕` 引用登记处，加扫描引用、批量查询两个工具。
 *
 * - 某一种引用由谁解释，由拥有它的插件自己登记，框架不维护种类清单。
 * - 没登记的引用不报错，结果写成 `unregistered`，使用方据此显示“没有登记解析方”，降级是看得见的。
 * - 每个查询都有时限，一个卡住的解析方不会拖住别的查询。
 * - 这里只做登记和查现状；排版、交接与醒来后的比对由别的模块负责。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/refs
 */

const KIND_RE = /^[a-z][a-z0-9-]*$/
const REF_RE = /〔([^〔〕\s]+)〕/g
const LINE_MAX = 120

/** 超时文案里的时长：整秒写“3 秒”，其余写“20 毫秒”这种。 */
function durationText(ms) {
    if (ms % 1000 === 0) return `${ms / 1000} 秒`
    return `${ms} 毫秒`
}

/** 解析方给的值变成统一结果；line 超长就截断，末尾加 …。 */
function resultOf(value) {
    const state = value?.state
    const line = value?.line
    if (typeof state !== 'string' || state === '' || typeof line !== 'string' || line === '') {
        return { ok: false, reason: 'error', message: '解析方返回了不合约定的结果（state 或 line 不是非空字符串）' }
    }
    const result = { ok: true, state, line: line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line }
    if (value.at !== undefined) result.at = value.at
    return result
}

/** 从一段文字里扫出全部引用，按第一次出现的先后去重。 */
import { describeError } from '../executor/errors.js'
export function scanRefs(text) {
    const found = []
    const seen = new Set()
    for (const match of text.matchAll(REF_RE)) {
        const raw = match[0]
        const colon = match[1].indexOf(':')
        const kind = colon < 0 ? '' : match[1].slice(0, colon)
        const id = colon < 0 ? '' : match[1].slice(colon + 1)
        if (!KIND_RE.test(kind) || id === '') continue
        const key = `${kind}\u0000${id}`
        if (seen.has(key)) continue
        seen.add(key)
        found.push({ kind, id, raw })
    }
    return found
}

export function createRefs({ now = Date.now, timeoutMs = 3000 } = {}) {
    const registrations = new Map()

    function register(kind, resolve) {
        if (!KIND_RE.test(kind)) throw new TypeError(`引用种类 ${kind} 不合规则`)
        if (typeof resolve !== 'function') throw new TypeError('解析方必须是函数')
        if (registrations.has(kind)) throw new Error(`引用种类 ${kind} 已经有解析方`)
        registrations.set(kind, resolve)
        let live = true
        return () => {
            if (!live) return
            live = false
            if (registrations.get(kind) === resolve) registrations.delete(kind)
        }
    }

    function kinds() {
        return Array.from(registrations.keys()).sort()
    }

    function resolve(ref) {
        const resolver = registrations.get(ref.kind)
        if (resolver === undefined) return Promise.resolve({ ok: false, reason: 'unregistered' })
        let timer
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`超过 ${durationText(timeoutMs)}没有结果`)), timeoutMs)
            timer.unref()
        })
        const query = Promise.resolve().then(() => resolver(ref.id))
        return Promise.race([query, timeout])
            .then(value => resultOf(value), error => ({ ok: false, reason: 'error', message: describeError(error) }))
            .finally(() => clearTimeout(timer))
    }

    function resolveAll(refs, { limit = 30 } = {}) {
        const batch = refs.slice(0, limit)
        return Promise.all(batch.map(ref => resolve(ref).then(result => ({ ref, result })))).then(results => {
            results.truncated = refs.length - batch.length
            return results
        })
    }

    return Object.freeze({ register, kinds, resolve, resolveAll })
}
