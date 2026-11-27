/** 原生派活专用测试出口：固定入口、任务绑定、重活准入和整树收尾。 */
import { createHeavyWork } from '@loveandbeepbrother/dsh-galatea/executor'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { mkdir, mkdtemp, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { createInterface } from 'node:readline'

const blocked = new AbortController()
const blockedText = '上一组尚未确认退出，测试队列已停止；需重启 Host 才能恢复'
const labels = { passed: '过', failed: '不过', 'not-run': '没跑到', 'not-started': '没起来', aborted: '被中止' }
const result = (kind, detail = {}) => ({ kind, result: labels[kind], summary: [], failures: '', truncated: false, ...detail })
const inside = (root, path) => { const rel = relative(root, path); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) }
const abortReason = signal => signal.reason?.name === 'TimeoutError' ? '超时' : '取消'

export function createTestRunner({ config = {}, taskFor, report, writers, heavy: injectedHeavy, createHeavy = createHeavyWork,
    home = dshHomePath(), env = process.env, waitMs = 20 * 60_000 }) {
    const queued = new Set(), running = new Set()
    let heavy = injectedHeavy, closing = false, closed
    const allowed = who => taskFor(who?.viaSubagent?.sessionId) !== undefined

    async function run(args, who, toolSignal, progress) {
        const sessionId = who?.viaSubagent?.sessionId
        const task = taskFor(sessionId)
        if (!task) throw new Error('只有正在跑的原生 workspace-write 派活子会话能跑测试')
        if (closing) return result('aborted', { reason: '取消' })
        if (blocked.signal.aborted) return result('not-started', { failures: blockedText })
        const queue = new AbortController(), done = Promise.withResolvers()
        const request = { queue, done: done.promise }
        queued.add(request)
        const signal = AbortSignal.any([task.signal, ...(toolSignal ? [toolSignal] : []), queue.signal])
        const stopQueue = () => { if (queued.has(request)) queue.abort() }
        blocked.signal.addEventListener('abort', stopQueue, { once: true })
        let release, cleanupFailed = false, started = false, lastLine, stderr = [], stderrTruncated = false
        const waiting = []
        const detail = () => waiting.length ? { waiting } : {}
        const stopped = usage => {
            if (!started && blocked.signal.aborted) return result('not-started', { ...detail(), failures: blockedText })
            const last = waiting.at(-1)
            if (!started && last && (task.signal.reason?.name === 'TimeoutError' || task.deadlineAt <= Date.now())) {
                return result('not-started', { ...detail(), failures: `排队超时：${last.text}` })
            }
            return result('aborted', { ...detail(), reason: abortReason(signal), ...(usage ? { usage } : {}) })
        }
        try {
            if (signal.aborted) return stopped()
            for (const key of ['nodePath', 'sourcePath', 'pythonPath']) {
                if (!config[key] || !isAbsolute(config[key])) return result('not-started', { failures: `没配置：testRun.${key} 要是绝对路径` })
            }
            if (Object.keys(args).some(key => !['package', 'files', 'pattern'].includes(key))) throw new Error('只收包、文件和用例名过滤')
            if (typeof args.package !== 'string' || !/^\w[\w-]*(?:\/\w[\w-]*)?$/.test(args.package)) throw new Error('包名不是有效的相对包目录')
            if (args.pattern !== undefined && typeof args.pattern !== 'string') throw new Error('用例名过滤要是字符串')
            if (args.files !== undefined && (!Array.isArray(args.files) || args.files.length === 0 || args.files.some(file => typeof file !== 'string' || !/^[^/\\:]+\.test\.mjs$/.test(file) || file.includes('..')))) throw new Error('文件只收 test 下的测试文件名')
            const cwd = await realpath(task.cwd)
            const root = join(cwd, 'versions', 'v0.3', 'dsh')
            const pkg = await realpath(join(root, args.package))
            const entry = await realpath(join(root, 'test-support', 'run-tests.mjs'))
            if (![pkg, entry].every(path => inside(cwd, path))) throw new Error('包或入口真实路径超出工作树')
            const testDir = await realpath(join(pkg, 'test'))
            if (!inside(cwd, testDir)) throw new Error('测试真实路径超出工作树')
            const files = (await readdir(testDir)).filter(file => file.endsWith('.test.mjs') && (args.files === undefined || args.files.includes(file)))
            for (const file of files) if (!inside(cwd, await realpath(join(testDir, file)))) throw new Error('测试文件真实路径超出工作树')
            if (!files.length) return result('not-run', { summary: ['没有匹配的测试文件'] })
            if (signal.aborted) return stopped()
            release = writers?.begin(cwd, `派活测试 ${task.jobId}`, { owner: task.jobId })
            const tempRoot = join(cwd, '.tmp-delegate-tests')
            await mkdir(tempRoot, { recursive: true })
            if (!inside(cwd, await realpath(tempRoot))) throw new Error('测试临时目录真实路径超出工作树')
            const temp = await mkdtemp(join(tempRoot, 'run-'))
            const childEnv = {}
            for (const key of ['PATH', 'SystemRoot']) {
                const source = Object.keys(env).find(name => name.toLowerCase() === key.toLowerCase())
                if (source !== undefined) childEnv[key] = env[source]
            }
            Object.assign(childEnv, { DSH_SOURCE: config.sourcePath, DSH_PYTHON: config.pythonPath, DSH_TEST_CONCURRENCY: '1', TEMP: temp, TMP: temp })
            heavy ??= createHeavy({ home, helperDirectory: join(home, 'galatea-delegate', 'bin') })
            const argv = [entry, args.package, '--job-gate', ...(args.files ?? []).flatMap(file => ['--file', file]), ...(args.pattern === undefined ? [] : ['--test-name-pattern', args.pattern])]
            const out = await heavy.run({ name: `test:${args.package}`, subject: task.jobId, waitMs, waitUntil: task.deadlineAt, signal,
                nodePath: config.nodePath, command: config.nodePath, args: argv, cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'],
                beforeGo() {
                    if (signal.aborted || closing) throw new Error('测试已取消')
                    if (blocked.signal.aborted) throw new Error(blockedText)
                    if (taskFor(sessionId) !== task) throw new Error('派活任务已结束，未启动测试')
                    queued.delete(request)
                    running.add(request)
                },
                onWaiting(wait) {
                    const event = { at: Date.now(), ...wait }
                    waiting.push(event)
                    report('delegate-test/waiting', { sessionId, text: event.text, data: { ...event, jobId: task.jobId } })
                    progress?.(event)
                },
                onStart(child) {
                    started = true
                    createInterface({ input: child.stdout }).on('line', line => { if (line.trim()) lastLine = line })
                    createInterface({ input: child.stderr }).on('line', line => { if (stderr.length < 200) stderr.push(line); else stderrTruncated = true })
                    // 此行是旧测试入口的数据；目标是否能启动由启动器的独立控制通道决定。
                    child.stdin.end('go\n')
                },
            })
            if (out.cleanupFailed) {
                cleanupFailed = true
                blocked.abort()
                report('delegate-test/cleanup-failed', { sessionId, text: '测试作业没有确认整组退出，已停止后续测试' })
                return result(signal.aborted && started ? 'aborted' : 'not-started', { ...detail(),
                    ...(signal.aborted && started ? { reason: abortReason(signal) } : {}), failures: blockedText })
            }
            if (signal.aborted) return stopped(out.usage)
            if (out.kind === 'aborted') return result('aborted', { ...detail(), reason: out.reason ?? '护栏', usage: out.usage })
            if (out.kind === 'not-started') throw new Error(out.failure)
            const output = lastLine?.startsWith('@@DSH_TEST_RESULT@@') ? JSON.parse(lastLine.slice('@@DSH_TEST_RESULT@@'.length)) : undefined
            if (output?.version !== 1 || !['passed', 'failed', 'not-run', 'not-started'].includes(output.kind) || !Array.isArray(output.summary) || typeof output.failures !== 'string') throw new Error('测试入口没有交回有效的结构化结果')
            if (out.signal || out.code !== ({ passed: 0, failed: 1, 'not-run': 2, 'not-started': 1 }[output.kind])) throw new Error('测试入口结果与退出码或信号不一致')
            const failureLines = output.failures.split('\n')
            return result(output.kind, { ...detail(), usage: out.usage, summary: output.summary, targeted: output.targeted, failures: failureLines.slice(0, 200).join('\n'), truncated: output.truncated === true || failureLines.length > 200 })
        } catch (error) {
            if (signal.aborted) return stopped()
            const lines = [error.message, ...stderr].join('\n').split('\n')
            return result('not-started', { ...detail(), failures: lines.slice(0, 200).join('\n'), truncated: stderrTruncated || lines.length > 200 })
        } finally {
            if (!cleanupFailed) release?.()
            blocked.signal.removeEventListener('abort', stopQueue)
            queued.delete(request)
            running.delete(request)
            done.resolve()
        }
    }
    return { allowed, run, close() {
        if (closed) return closed
        closing = true
        for (const request of queued) request.queue.abort()
        return closed = Promise.all([...queued, ...running].map(request => request.done)).then(() => heavy?.close())
    } }
}
