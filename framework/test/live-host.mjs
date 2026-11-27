/**
 * 现役 Host 的显式调试入口。仅调用 connectLiveHost 才连接；没有默认端口。
 * run 在 mind-framework-core 插件作用域执行函数，this 是该插件的 FIBER。
 * 调用超时不等于远端取消；有副作用的函数必须自行限时并在 finally 清理。
 */
export async function connectLiveHost({ port, timeoutMs = 10_000 } = {}) {
    const positive = (value, name) => {
        if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${name} 必须是正整数`)
        return value
    }
    positive(port, 'port')
    if (port > 65_535) throw new TypeError('port 超出范围')
    positive(timeoutMs, 'timeoutMs')
    const deadline = Date.now() + timeoutMs
    const remaining = () => Math.max(1, deadline - Date.now())
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(remaining()) })
    if (!response.ok) throw new Error(`Host 调试目标列表：HTTP ${response.status}`)
    const targets = await response.json()
    if (!Array.isArray(targets)) throw new Error('Host 调试目标列表不是数组')
    const errors = []
    for (const target of targets) {
        if (Date.now() >= deadline) break
        if (typeof target?.webSocketDebuggerUrl !== 'string') continue
        // 调试列表是外部数据：连接仍限定到显式给出的本机端口。
        const url = new URL(target.webSocketDebuggerUrl)
        if (!['ws:', 'wss:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || Number(url.port) !== port) continue
        let socket
        const pending = new Map()
        let sequence = 0
        let runSequence = 0
        let closed = false
        const failPending = error => {
            for (const entry of pending.values()) {
                clearTimeout(entry.timer)
                entry.reject(error)
            }
            pending.clear()
        }
        const close = () => {
            if (closed) return
            closed = true
            failPending(new Error('Host 调试连接已关闭'))
            socket?.close()
        }
        try {
            socket = new WebSocket(url)
            socket.addEventListener('message', event => {
                let message
                try { message = JSON.parse(String(event.data)) } catch { return }
                const entry = pending.get(message.id)
                if (!entry) return
                pending.delete(message.id)
                clearTimeout(entry.timer)
                if (message.error) entry.reject(new Error(`${entry.name}：${message.error.message ?? JSON.stringify(message.error)}`))
                else entry.resolve(message.result)
            })
            socket.addEventListener('close', () => {
                closed = true
                failPending(new Error('Host 调试连接断开'))
            })
            socket.addEventListener('error', () => failPending(new Error('Host WebSocket 出错')))
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => finish(new Error('Host WebSocket 连接超时')), remaining())
                const opened = () => finish()
                const failed = () => finish(new Error('Host WebSocket 连接失败'))
                function finish(error) {
                    clearTimeout(timer)
                    socket.removeEventListener('open', opened)
                    socket.removeEventListener('error', failed)
                    socket.removeEventListener('close', failed)
                    if (error) reject(error)
                    else resolve()
                }
                socket.addEventListener('open', opened, { once: true })
                socket.addEventListener('error', failed, { once: true })
                socket.addEventListener('close', failed, { once: true })
            })
            const call = (method, params, name, limit) => new Promise((resolve, reject) => {
                if (closed) return reject(new Error(`${name}：连接已关闭`))
                const id = ++sequence
                const timer = setTimeout(() => {
                    pending.delete(id)
                    reject(new Error(`${name}：超过 ${limit} 毫秒（远端函数未必已停止）`))
                }, limit)
                pending.set(id, { resolve, reject, timer, name })
                try { socket.send(JSON.stringify({ id, method, params })) } catch (error) {
                    pending.delete(id)
                    clearTimeout(timer)
                    reject(error)
                }
            })
            const valueOf = (result, name) => {
                if (result?.exceptionDetails) {
                    const detail = result.exceptionDetails
                    throw new Error(`${name}：Host 抛错：${detail.exception?.description ?? detail.text}`)
                }
                if (!result?.result) throw new Error(`${name}：Host 没有返回值描述`)
                return result.result.value
            }
            const document = await call('DOM.getDocument', { depth: -1 }, '查找 Host FIBER', remaining())
            if (!document?.root) throw new Error('Host 没有调试文档')
            const nodes = [document.root]
            let objectId
            while (nodes.length && Date.now() < deadline) {
                const node = nodes.shift()
                nodes.push(...node.children ?? [])
                if (node.nodeName !== 'FIBER') continue
                const resolved = await call('DOM.resolveNode', { nodeId: node.nodeId }, '解析 Host FIBER', remaining())
                const candidate = resolved?.object?.objectId
                if (!candidate) continue
                const result = await call('Runtime.callFunctionOn', {
                    objectId: candidate,
                    functionDeclaration: 'function livePluginName() { return this.name }',
                    awaitPromise: true,
                    returnByValue: true,
                }, '识别核心插件', remaining())
                if (valueOf(result, '识别核心插件') === 'mind-framework-core') {
                    objectId = candidate
                    break
                }
            }
            if (!objectId) throw new Error('调试目标中没有 mind-framework-core FIBER')
            return {
                async run(fnSource, { timeoutMs: limit = timeoutMs } = {}) {
                    positive(limit, 'run.timeoutMs')
                    if (typeof fnSource !== 'string' || !/^\s*(?:async\s+)?function\b/.test(fnSource)) throw new TypeError('run 需要 function 表达式源码')
                    const name = /function\s+([\w$]+)/.exec(fnSource)?.[1] ?? `liveRun${++runSequence}`
                    const result = await call('Runtime.callFunctionOn', {
                        objectId,
                        functionDeclaration: fnSource,
                        awaitPromise: true,
                        returnByValue: true,
                    }, name, limit)
                    return valueOf(result, name)
                },
                close,
            }
        } catch (error) {
            close()
            errors.push(String(error?.message ?? error))
        }
    }
    throw new Error(`无法连接含核心插件的 Host：${errors.join('；') || '没有可用的本机调试目标'}`)
}
