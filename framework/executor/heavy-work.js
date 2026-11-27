import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, parse } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { spawnHelper } from './jobs.js'
import defaults from './test-support/heavy-defaults.json' with { type: 'json' }

const launchScript = fileURLToPath(new URL('./heavy-launch.mjs', import.meta.url))
export const isHeavyAbsolutePath = path => typeof path === 'string' && isAbsolute(path)
    && (process.platform !== 'win32' || !['\\', '/'].includes(parse(path).root))
const positiveMB = n => Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff
const label = row => row.subject ? `${row.name} · ${row.subject}` : row.name
const helperEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP'].includes(key.toUpperCase())))

export function describeHeavyWait({ needMB, commitShortMB, physicalShortMB, occupants, stop }) {
    const gaps = [commitShortMB && `提交量差 ${commitShortMB} MB`, physicalShortMB && `物理内存差 ${physicalShortMB} MB`].filter(Boolean)
    const owners = occupants.map(row => `${label(row)}（声明 ${row.declaredMB} MB，当前提交 ${row.commitMB === null ? '未知' : `${row.commitMB} MB`}，已运行 ${Math.max(0, Math.floor((Date.now() - row.admittedAt) / 1000))} 秒${row.unverified ? '，待核实' : ''}）`)
    const stopping = stop && occupants.find(row => row.id === stop.id)
    if (stop) gaps.push(`等待停单确认：${stopping ? label(stopping) : stop.id}（${stop.reason}）`)
    return `需要 ${needMB} MB；${gaps.join('、')}；${owners.length ? `在等 ${owners.join('；')}` : '系统余量不足'}`
}

// 时间不用于判断原因改变；提交量变化只有影响缺口时才重复通知。
const waitKey = ({ needMB, commitShortMB, physicalShortMB, occupants, stop }) => JSON.stringify([
    needMB, commitShortMB, physicalShortMB, occupants.map(row => [row.id, row.declaredMB, row.unverified]).sort(), stop,
])

export function createHeavyWork({ home, helperDirectory, helperEnv, pollMs = 3000, timeoutMs = 30_000,
    startHelper = spawnHelper, startProcess = spawn, platform = process.platform } = {}) {
    let current, closed = false
    let requestId = 0

    async function start() {
        if (platform !== 'win32') throw new Error('重活内存准入只支持 Windows')
        if (!isHeavyAbsolutePath(home)) throw new Error('重活内存准入需要已解析的 DSH 绝对数据根')
        const root = await realpath(home)
        if (!(await stat(root)).isDirectory()) throw new Error('DSH 数据根不是目录')
        const directory = join(root, 'heavy-work')
        const bin = helperDirectory ?? join(directory, 'bin')
        await mkdir(bin, { recursive: true })
        await mkdir(directory, { recursive: true })
        if (closed) throw new Error('重活内存助手已关闭')
        const ready = Promise.withResolvers(), exited = Promise.withResolvers()
        const pending = new Map(), running = new Map()
        const child = startHelper(bin, helperEnv ?? helperEnvironment())
        const state = { child, running, directory, exited: exited.promise, alive: true }
        const fail = error => {
            state.alive = false
            clearTimeout(timer)
            ready.reject(error)
            for (const reply of pending.values()) reply.reject(error)
            for (const entry of running.values()) entry.finish.resolve(null)
        }
        const timer = setTimeout(() => { fail(new Error('重活内存助手未就绪')); child.kill() }, timeoutMs)
        child.once('error', fail)
        child.once('close', code => { fail(new Error(`重活内存助手退出（${code}）`)); exited.resolve() })
        child.stderr?.resume()
        child.stdin.on('error', fail)
        const lines = createInterface({ input: child.stdout })
        lines.on('line', line => {
            let event
            try { event = JSON.parse(line) } catch { return }
            if (event.event === 'ready') { clearTimeout(timer); ready.resolve(state) }
            if (event.event === 'failed') { fail(new Error(`重活内存助手未就绪：${event.error}`)); child.stdin.end() }
            if (event.event === 'heavy-reply') {
                const reply = pending.get(event.req)
                if (event.error) reply?.reject(Object.assign(new Error(event.error), { notAdmitted: true })); else reply?.resolve(event)
            }
            if (event.event === 'heavy-finished') running.get(event.id)?.finish.resolve(event.notAssigned ? { notAssigned: true } : event.usage)
            if (event.event === 'heavy-stopping') {
                const entry = running.get(event.id)
                if (entry) entry.stopReason ??= event.reason
            }
        })
        state.request = async (op, data) => {
            if (!state.alive) throw new Error('重活内存助手已退出')
            const req = ++requestId
            const reply = Promise.withResolvers()
            pending.set(req, reply)
            const timer = setTimeout(() => reply.reject(new Error('重活内存助手未确认准入')), timeoutMs)
            try {
                child.stdin.write(`${JSON.stringify({ op, req, ...data })}\n`)
                return await reply.promise
            } finally { clearTimeout(timer); pending.delete(req) }
        }
        state.end = ({ id, exitCode, reason }) => {
            if (state.alive) child.stdin.write(`${JSON.stringify({ op: 'end', req: ++requestId, id, exitCode, reason })}\n`)
        }
        try { return await ready.promise } catch (error) { child.stdin.end(); throw error }
    }

    async function run({ name, subject, mb, waitMs = 0, waitUntil = Infinity, signal, beforeGo, onWaiting, onStart, ...target }) {
        if (closed) throw new Error('重活内存助手已关闭')
        if (typeof name !== 'string' || !name.trim()) throw new Error('重活必须声明名字')
        const defaultMB = Object.hasOwn(defaults, name) ? defaults[name] : name.startsWith('test:') ? defaults['test:*'] : undefined
        if (mb === undefined && defaultMB === undefined) throw new Error(`重活「${name}」没有默认值，须写 --mb`)
        if (mb !== undefined && !positiveMB(mb)) throw new Error('--mb 须为正整数 MB')
        if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error('--wait 须为非负秒数')
        if (signal?.aborted) return { kind: 'aborted' }
        const deadline = Math.min(Date.now() + waitMs, waitUntil)
        const initializing = current ??= start()
        let state
        try { state = await initializing } catch (error) { if (current === initializing) current = undefined; throw error }
        if (signal?.aborted) return { kind: 'aborted' }
        if (!state.alive) {
            if (current === initializing) current = undefined
            throw new Error('重活内存助手已退出')
        }
        const id = randomUUID()
        const stdio = target.stdio ?? ['inherit', 'inherit', 'inherit']
        const child = startProcess(target.nodePath ?? process.execPath, [launchScript, target.command, ...(target.args ?? [])], {
            cwd: target.cwd, env: target.env, stdio: [...stdio, 'ipc'], windowsHide: true,
        })
        const exited = Promise.withResolvers(), drained = Promise.withResolvers()
        child.once('exit', (code, signal) => exited.resolve({ code, signal }))
        child.once('error', error => exited.resolve({ code: null, error }))
        child.once('close', drained.resolve)
        child.stdin?.on('error', () => {})
        const entry = { finish: Promise.withResolvers() }
        state.running.set(id, entry)
        let admitted, insideRequest = false, started = false, ending = false, latest, lastKey, finishing
        const abort = () => { if (started) end(null, '调用方中止') }
        const end = (code, reason) => {
            if (ending) return
            ending = true
            state.end({ id, exitCode: code, reason })
        }
        const finish = () => finishing ??= (async () => {
            let timer
            try { return await Promise.race([entry.finish.promise, new Promise(resolve => { timer = setTimeout(resolve, 10_000, null) })]) }
            finally { clearTimeout(timer) }
        })()
        signal?.addEventListener('abort', abort, { once: true })
        try {
            if (!child.pid) throw (await exited.promise).error ?? new Error('无法启动重活门闩')
            for (;;) {
                if (signal?.aborted) return { kind: 'aborted', wait: latest }
                if (latest && Date.now() >= deadline) return { kind: 'not-started', wait: latest, failure: `排队超时：${latest.text}` }
                if (waitUntil <= Date.now()) return { kind: 'not-started', wait: latest, failure: `排队时限已到${latest ? `：${latest.text}` : ''}` }
                insideRequest = true
                const response = await state.request('admit', { id, name, subject, mb, defaultMB, pid: child.pid, directory: state.directory })
                insideRequest = false
                if (response.admitted === true) { admitted = true; break }
                const { needMB, commitShortMB, physicalShortMB, occupants, stop } = response
                latest = { needMB, commitShortMB, physicalShortMB, stop, occupants: occupants.map(({ id, name, subject, declaredMB, commitMB, admittedAt, unverified }) =>
                    ({ id, name, subject, declaredMB, commitMB, admittedAt, unverified })), text: describeHeavyWait(response) }
                if (!waitMs) return { kind: 'not-started', wait: latest, failure: latest.text }
                const key = waitKey(response)
                if (key !== lastKey) { lastKey = key; onWaiting?.(latest) }
                const remaining = deadline - Date.now()
                if (remaining > 0) await delay(Math.min(pollMs, remaining), undefined, { signal }).catch(error => { if (!signal?.aborted) throw error })
            }
            if (signal?.aborted) { end(null, '调用方中止'); return { kind: 'aborted', wait: latest } }
            if (waitUntil <= Date.now() || (latest && Date.now() >= deadline)) {
                end(null, '排队时限已到')
                return { kind: 'not-started', wait: latest, failure: `排队超时${latest ? `：${latest.text}` : ''}` }
            }
            if (!state.alive || entry.stopReason) throw new Error(entry.stopReason ?? '重活内存助手已退出')
            beforeGo?.()
            started = true
            onStart?.(child)
            await new Promise((resolve, reject) => child.send('go', error => error ? reject(error) : resolve()))
            const exit = await Promise.race([exited.promise, entry.finish.promise.then(usage => ({ usage }))])
            end(exit.code ?? null, exit.error?.message ?? (exit.signal ? `目标收到 ${exit.signal}` : exit.usage === null ? '助手退出' : null))
            const usage = await finish()
            if (!usage) return { kind: 'not-started', cleanupFailed: true, wait: latest, failure: '重活作业未确认整组退出' }
            await drained.promise
            return { kind: signal?.aborted || entry.stopReason ? 'aborted' : exit.error ? 'not-started' : 'finished',
                code: exit.code ?? usage.exitCode, signal: exit.signal, reason: entry.stopReason ?? usage.reason,
                failure: exit.error?.message, usage, wait: latest }
        } catch (error) {
            if (error.notAdmitted) insideRequest = false
            return { kind: signal?.aborted ? 'aborted' : 'not-started', wait: latest, failure: error.message }
        } finally {
            signal?.removeEventListener('abort', abort)
            if (!started && child.connected) child.disconnect()
            let unconfirmed = false
            if (admitted || insideRequest) {
                // 超时可能已在助手侧登记；end 与 admit 在同一管道上，不能把未回话当作未入组。
                end(null, '未能放行目标')
                unconfirmed = !await finish()
            } else if (child.exitCode === null) child.kill()
            state.running.delete(id)
            if (unconfirmed) return { kind: 'not-started', cleanupFailed: true, wait: latest, failure: '重活作业未确认整组退出' }
        }
    }

    return { run, async close() {
        closed = true
        const state = await current?.catch(() => undefined)
        if (state) { state.child.stdin.end(); await state.exited }
    } }
}
