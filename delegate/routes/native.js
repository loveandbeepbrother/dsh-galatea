/**
 * native 路由：DSH 原生子代理（上游子代理服务 `subagents` 的 `spawn` 提供方，`delivery: 'caller'`，结果交回本包）。
 *
 * - 父会话不是派活方。上游的子会话继承父会话的工作区（`header.cwd`），沙箱的可写根就是这个目录，`request.cwd` 只是命令的
 *   起始目录；拿派活方当父会话，可写的就成了派活方的工作区（中枢的是内容库）。所以每个任务新建一个工作区就是 `cwd` 的空会话
 *   当父会话：它不跑轮，也不进任何工作区列表。这样可写根只有 `cwd`，和派活方是谁无关；目录权限检查查的也是这个目录。
 * - 子会话一建好（`agent/created`，同步，在它第一轮之前）就设三样：
 *   - 权限预设（`read-only` / `workspace-write`）；
 *   - 审批 `never`（套预设会把它改回 ask，所以放在预设后面）；
 *   - 用 `restrict` 挡掉全局注册的工具（框架的 `assistant_*` 都在里面）。
 *   预设作用域里的工具挡不住，所以另给子会话指定精简预设（配置 `native.preset`，默认 `delegate`，见 cordis.patch.yml）。
 * - Windows 上原生可写沙箱会留下 Low 完整性标签，所以先认专用父目录下登记回指一致的工作树，再查当前用户的完全控制。
 *   任一项不符都在建会话前拒绝，不自动改已有目录的权限。`read-only` 不用授权（实测没有完全控制的目录照样能读），不查。
 * - 任务结束后归档并释放子会话和空父会话。等待结局落盘后，清理已释放的会话目录和归档占位。
 * - 子会话的来源是 subagent：经历库不收，也不接渠道。
 *
 * @module @loveandbeepbrother/dsh-galatea-delegate/routes/native
 */

import { SessionId } from '@deepseek-ai/dsh-session'
import { describeError } from '@loveandbeepbrother/dsh-galatea/executor'
import { randomUUID } from 'node:crypto'
import { execFile as execFileCallback } from 'node:child_process'
import { realpathSync, statSync, readFileSync } from 'node:fs'
import { realpath, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

/** 交给 PowerShell 的目录经这个环境变量传：`-Command` 后面的参数不会进 `$args`，会被拼到脚本末尾。 */
export const ACL_PATH_ENV = 'GALATEA_DELEGATE_ACL_PATH'

/**
 * 查权限的 PowerShell 脚本：只用 .NET（`DirectoryInfo.GetAccessControl`），不用 Get-Acl 这类要加载模块的命令：从 PowerShell 7 里起
 * Windows PowerShell 时模块路径会被带偏，Get-Acl 加载不了。按 SID 比对当前用户，不比名字（大小写、本地化都会不一样）。
 * 输出 `allowed`、`missing`，或 `error:<原因>`。
 */
const ACL_SCRIPT = [
    '$ErrorActionPreference = "Stop"',
    'try {',
    `  $acl = (New-Object System.IO.DirectoryInfo $env:${ACL_PATH_ENV}).GetAccessControl()`,
    '  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '  $full = [System.Security.AccessControl.FileSystemRights]::FullControl',
    '  $found = $false',
    '  foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {',
    '    if ($rule.IdentityReference.Value -eq $me -and $rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and (($rule.FileSystemRights -band $full) -eq $full)) { $found = $true }',
    '  }',
    '  if ($found) { "allowed" } else { "missing" }',
    '} catch { "error:" + $_.Exception.Message }',
].join('\n')

/**
 * Windows 上：当前用户对这个目录有没有允许的完全控制（原生沙箱给可写的工作区授权要它）。别的系统不查。
 * @returns `{ ok: true }`、`{ ok: false }`（缺权限），或 `{ ok: false, error }`（检查本身出错，和缺权限分开报）。
 */
export function createAclChecker({ platform = process.platform, execFile = promisify(execFileCallback), env = process.env } = {}) {
    return async (cwd) => {
        if (platform !== 'win32') return { ok: true }
        const childEnv = { ...env, [ACL_PATH_ENV]: cwd }
        // 模块路径别从调用方带过去（见上面的说明）。
        for (const key of Object.keys(childEnv)) if (key.toLowerCase() === 'psmodulepath') delete childEnv[key]
        let stdout
        try {
            ({ stdout } = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ACL_SCRIPT], { windowsHide: true, env: childEnv }))
        } catch (error) {
            const lines = String(error?.stderr ?? describeError(error)).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
            return { ok: false, error: lines[0] ?? '不明' }
        }
        const out = String(stdout).trim()
        if (out === 'allowed') return { ok: true }
        if (out === 'missing') return { ok: false }
        return { ok: false, error: out.startsWith('error:') ? out.slice('error:'.length).trim() || '不明' : `看不懂的输出：${out.slice(0, 200)}` }
    }
}

/** Windows 可写根：只认专用目录的直接子项、.git 文件、登记回指；只读文件，不起 git。 */
export function createWorktreeChecker({ worktreeParent = '', platform = process.platform } = {}) {
    const real = path => realpathSync.native(path)
    const same = (left, right) => left.toLowerCase() === right.toLowerCase()
    return (cwd) => {
        if (platform !== 'win32') return { ok: true }
        if (!worktreeParent) return { ok: false, reason: '没配置专用工作树目录（native.worktreeParent）' }
        if (!/^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/i.test(worktreeParent)) return { ok: false, reason: '位置检查未过：native.worktreeParent 必须是绝对路径' }
        let root, parent
        try {
            root = real(cwd)
            parent = real(worktreeParent)
            if (!same(real(dirname(root)), parent)) return { ok: false, reason: '位置检查未过：cwd 的上一级不是专用工作树目录' }
        } catch (error) {
            return { ok: false, reason: `位置检查未过：路径无法解析（${describeError(error)}）` }
        }
        let registration
        try {
            const gitFile = real(join(root, '.git'))
            if (!statSync(gitFile).isFile()) return { ok: false, reason: '.git 文件检查未过：.git 不是文件' }
            const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(gitFile, 'utf8'))
            if (!match || !match[1]) return { ok: false, reason: '.git 文件检查未过：内容不是 gitdir: <路径>' }
            registration = real(resolve(root, match[1]))
        } catch (error) {
            return { ok: false, reason: `.git 文件检查未过：文件或 gitdir 路径无法读取（${describeError(error)}）` }
        }
        try {
            const backFile = real(join(registration, 'gitdir'))
            const back = readFileSync(backFile, 'utf8').replace(/\r?\n$/, '')
            if (!back || /[\r\n]/.test(back)) return { ok: false, reason: '登记回指检查未过：gitdir 内容不是单个路径' }
            const backPath = resolve(registration, back)
            statSync(backPath)
            if (!same(real(dirname(backPath)), root)) return { ok: false, reason: '登记回指检查未过：gitdir 指回的工作树不是 cwd' }
        } catch (error) {
            return { ok: false, reason: `登记回指检查未过：gitdir 回指无法读取或解析（${describeError(error)}）` }
        }
        return { ok: true }
    }
}

/** 子会话事件里的用量（每次请求一条模型消息）。 */
export function usageOf(events) {
    const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 }
    for (const event of events ?? []) {
        if (event?.type !== 'assistant/message') continue
        usage.steps += 1
        const u = event.data?.usage ?? {}
        usage.inputTokens += Number(u.inputTokens ?? 0)
        usage.cacheReadTokens += Number(u.cacheReadTokens ?? 0)
        usage.outputTokens += Number(u.outputTokens ?? 0)
    }
    return usage
}

/** 子会话没做完时的结束原因（上游 `SubagentStopReason`，后端可以再加，没列的照原样写）。 */
const STOPPED = Object.freeze({ error: '模型或传输出错', aborted: '被中止', 'max-tokens': '到了输出长度上限', refusal: '模型拒绝了' })

/** 本路由要的上游服务，少一个就不能用。 */
const SERVICES = ['subagents', 'permissionPresets', 'approval']

/**
 * @param ctx - 派活包的上下文（`core`、`tools`、`get`、`on`）。
 * @param config - 本路由的配置 `{ preset, allowTools, worktreeParent }`。
 * @param deps.checkWorktree - 专用工作树检查（测试替换）。
 * @param deps.checkAcl - 目录权限检查（测试替换）。
 */
export function createNativeRoute(ctx, config, deps = {}) {
    const core = ctx.core
    const checkWorktree = deps.checkWorktree ?? createWorktreeChecker({ worktreeParent: config.worktreeParent })
    const checkAcl = deps.checkAcl ?? createAclChecker()
    /** 子会话编号 → `{ jobId, mode, warn }`：在它建好的那一刻设权限（见下面的 agent/created）。 */
    const pending = new Map()
    // 每次激活共用一份幂等清理：中止、启动失败与任务层收尾不会重复归档。
    const cleanups = new Map()
    const service = (key) => {
        const value = ctx.get(key)
        if (value === undefined || value === null) throw new Error(`这个 DSH 没有 ${key} 服务，native 路由用不了`)
        return value
    }

    async function confirmDisposed(dispose) {
        let timer
        const limit = new Promise(resolve => { timer = setTimeout(() => resolve(false), deps.stopWaitMs ?? 30_000); timer.unref?.() })
        const stopped = Promise.resolve().then(dispose).then(() => true, () => false)
        try { return await Promise.race([stopped, limit]) }
        finally { clearTimeout(timer) }
    }

    async function stopCarrier(jobId, dispose) {
        const stopped = await confirmDisposed(dispose)
        if (!stopped) core.report('delegate/cleanup-failed', { text: `派活任务 ${jobId} 未确认父会话停下` })
        return stopped
    }

    /** 父会话的工作区决定沙箱的可写根。 */
    async function carrierFor(cwd, jobId) {
        const agents = ctx.get('agents')
        let sessionId, agent, dispose = () => {}
        try {
            if (typeof agents?.create === 'function') {
                sessionId = SessionId(`session-${randomUUID()}`)
                const defaults = ctx.get('agentDefaultModel')
                const handle = await agents.create({
                    sessionId,
                    agentOptions: {
                        get provider() { return defaults?.currentSelection().provider },
                        get model() { return defaults?.currentSelection().model },
                        get reasoningEffort() { return defaults?.currentSelection().reasoningEffort },
                    },
                    meta: { cwd, ...(config.preset ? { agentPreset: config.preset } : {}) },
                })
                agent = handle.agent
                dispose = () => handle.dispose()
            } else {
                const controller = service('sessionController')
                const created = await controller.create({ cwd, agentPreset: config.preset })
                sessionId = created.sessionId
                const found = await controller.resolveAgent(sessionId)
                if (found == null || 'error' in found) throw new Error(`给任务建的父会话 ${sessionId} 取不到：${found?.error == null ? '不明' : describeError(found.error)}`)
                agent = found.agent
            }
            const root = agent.session?.header?.cwd
            if (typeof root !== 'string' || resolve(root) !== resolve(cwd)) {
                throw new Error(`给任务建的父会话工作区是 ${root}，不是 ${cwd}；可写范围会对不上，没派出去`)
            }
            return { agent, dispose }
        } catch (error) {
            if (!sessionId) throw error
            const stopped = await stopCarrier(jobId, dispose)
            const id = String(sessionId)
            const cleanup = await archive([id], '父会话创建失败 ')
            cleanup[0].stopped = stopped
            throw Object.assign(error instanceof Error ? error : new Error(describeError(error)), {
                startup: { submitted: false, sessions: { parent: id }, cleanup },
            })
        }
    }

    /** 归档这几个会话。不存在的跳过（子会话没起来）；别的错只报一条。 */
    async function archive(ids, label, stopActivity = false) {
        const results = []
        const registry = ctx.get('workspaceRegistry')
        if (registry === undefined || registry === null) {
            const error = '这个 DSH 没有 workspaceRegistry 服务'
            core.report('delegate/unarchived', { text: `${error}，${label}的会话没归档` })
            return ids.map(id => ({ id, status: 'failed', error }))
        }
        for (const id of ids) {
            try {
                await registry.archiveSession(id, stopActivity ? { stopActivity: true } : undefined)
                results.push({ id, status: 'archived' })
            } catch (error) {
                if (error?.name === 'WorkspaceUnknownSessionError') {
                    results.push({ id, status: 'missing' })
                    continue
                }
                const detail = describeError(error)
                results.push({ id, status: 'failed', error: detail })
                core.report('delegate/unarchived', { text: `${label}的会话 ${id} 没归档（${detail}）` })
            }
        }
        return results
    }

    /** 子会话最后一轮结束事件里的错误原文（带错误码）；没有或读不到时是 undefined。 */
    async function lastTurnError(childId) {
        const events = await core.readEvents(childId).catch(() => [])
        const error = events.findLast(event => event?.type === 'turn/end')?.data?.reason?.error
        if (!error?.message) return undefined
        return describeError(error)
    }

    // 子会话建好的那一刻（第一轮之前）设权限。这里必须同步做完：先 await 别的，第一轮可能已经带着全部工具开跑了。
    ctx.on('agent/created', ({ agent }) => {
        const setup = pending.get(String(agent?.session?.id))
        if (setup === undefined) return
        const failed = (label, error) => {
            setup.failures.push(`${label}没设上：${describeError(error)}`)
            setup.warn(`${label}没设上：${describeError(error)}`)
            core.report('delegate/setup-failed', { text: `派活任务 ${setup.jobId} 的子会话${label}没设上（${describeError(error)}）` })
        }
        const steps = [
            ['权限预设', () => service('permissionPresets').set(agent.session, setup.mode)],
            ['审批', () => service('approval').setPolicy(agent, 'never')],
            ['工具', () => agent.ctx.tools.restrict({ deny: ctx.tools.definitions().map(definition => definition.name).filter(tool => !config.allowTools.includes(tool)) })],
        ]
        for (const [label, step] of steps) {
            try {
                const result = step()
                if (typeof result?.then === 'function') setup.waits.push(result.then(undefined, error => failed(label, error)))
            } catch (error) {
                failed(label, error)
            }
        }
    })

    return {
        name: 'native',
        // 激活前已绑定；不依赖任务记录稍后补写的 childSessionId。
        taskForChild: sessionId => pending.get(sessionId),

        available() {
            const missing = SERVICES.filter(key => ctx.get(key) === undefined || ctx.get(key) === null)
            if (typeof ctx.get('agents')?.create !== 'function' && ctx.get('sessionController') == null) missing.push('sessionController')
            return missing.length === 0 ? { ok: true } : { ok: false, reason: `这个 DSH 没有 ${missing.join('、')} 服务` }
        },

        // 只有可写要沙箱给工作区授权；只读不查（实测没有完全控制的目录照样能读）。
        async check({ cwd, mode }, { otherRoutes = [] } = {}) {
            if (mode !== 'workspace-write') return
            if (process.platform === 'win32' && core.windowsAclGuard !== true) {
                throw new Error('当前 DSH 没有声明 Windows 原生可写沙箱的权限保护，任务没有派出；可以改用只读，或者用已配置的 Codex 路由。')
            }
            const instead = otherRoutes.length > 0 ? `；也可以改用 ${otherRoutes.join('、')} 路由` : ''
            const worktree = await checkWorktree(cwd)
            if (!worktree.ok) {
                throw new Error(`工作目录 ${cwd} 不是专用工作树：${worktree.reason}，没派出去。`
                    + '原生可写沙箱会在这个目录留下 Low 完整性标签，里面的程序以后在沙箱外启动也会跑在低完整性。'
                    + `修复：${config.worktreeParent ? '' : '先配置 native.worktreeParent，再'}在 ${config.worktreeParent || '<native.worktreeParent>'} 下给仓库建一个工作树再派；`
                    + `只读的活可以改用 mode "read-only"${instead}。`)
            }
            const acl = await checkAcl(cwd)
            if (acl.error !== undefined) throw new Error(`查不了工作目录 ${cwd} 的权限（${acl.error}），没派出去；只读的活可以改用 mode "read-only"${instead}`)
            if (!acl.ok) {
                throw new Error(`工作目录 ${cwd} 缺当前用户的完全控制，可写的原生子会话在这里跑不了命令（沙箱给工作区授权会失败）。`
                    + '修复：用 DSH 自带的 diagnose-windows-sandbox-acl skill 给这个目录补上（它改的是这个目录的 Windows 权限，能回退）；'
                    + `只读的活可以改用 mode "read-only"${instead}。`)
            }
        },

        async start({ jobId, prompt, cwd, mode, provider, model, label, signal, deadlineAt, checkStart = () => signal.throwIfAborted(), recordSessions, warn }) {
            const subagents = service('subagents')
            service('permissionPresets')
            service('approval')
            const { agent: parent, dispose: carrierDispose } = await carrierFor(cwd, jobId)
            const parentId = String(parent.session.id)
            const childId = `session-${randomUUID()}`
            const setup = { jobId, cwd, mode, signal, deadlineAt, warn, failures: [], waits: [] }
            pending.set(childId, setup)
            let activation, cleaning, interrupted = false
            // 归档只保证已发出停轮请求，等本次 activation 释放才确认子会话停下。
            const confirmStop = () => confirmDisposed(() => activation.dispose())
            const startup = { submitted: false, sessions: { child: childId, parent: parentId }, confirmStop }
            const aborted = Promise.withResolvers()
            aborted.promise.catch(() => {})
            const clean = () => {
                signal.removeEventListener('abort', stop)
                pending.delete(childId)
                cleaning ??= archive([childId, parentId], `派活任务 ${jobId} `, startup.submitted).then(async rows => {
                    const [child, carrier] = rows
                    if (startup.submitted) {
                        child.stopped = child.status === 'archived' && await confirmStop()
                        if (!child.stopped) {
                            const detail = mode === 'workspace-write'
                                ? `${child.status === 'archived' ? '已归档，但未确认' : '未确认'}子会话停下；工作树占用到 Host 重启`
                                : '未确认子会话停下'
                            core.report('delegate/cleanup-failed', { text: `派活任务 ${jobId} ${detail}` })
                        }
                    }
                    carrier.stopped = await stopCarrier(jobId, carrierDispose)
                    return rows
                })
                return cleaning
            }
            cleanups.set(jobId, clean)
            // interrupt 保留 inbox；停下并归档必须走 Host 的 stopActivity 入口。
            const stop = () => {
                if (!interrupted) {
                    interrupted = true
                    try {
                        subagents.interrupt(childId, { kind: 'ancestor', agent: parent })
                    } catch (error) {
                        core.report('delegate/cancel-failed', { text: `派活任务 ${jobId} 的子会话停不下来（${describeError(error)}）` })
                    }
                }
                aborted.reject(signal.reason ?? Object.assign(new Error('取消了'), { name: 'AbortError' }))
                clean().catch(error => core.report('delegate/cleanup-failed', { text: `派活任务 ${jobId} 停下并归档失败（${describeError(error)}）` }))
            }
            try {
                // 开轮前保存会话编号，使 Host 重启后能归档原会话并观察重派的首轮。
                await recordSessions?.(startup.sessions)
                // 推理强度按场景，第一步就带上；取档与放行检查都在同一清理范围内。
                const reasoningEffort = await core.effort.pick(childId, { provider, model })
                checkStart()
                activation = await subagents.startActivation({
                    provider: 'spawn',
                    label: `派活 ${label}`,
                    childId,
                    cwd,
                    prompt: [{ type: 'text', text: prompt }],
                    parent,
                    agentPreset: config.preset,
                    agentOptions: { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } },
                    signal,
                    delivery: 'caller',
                })
                // rc.5 返回 activation 时首条提示已经同步提交；立刻接管中止，不等权限 Promise。
                startup.submitted = true
                Promise.resolve(activation.result).catch(() => {})
                signal.addEventListener('abort', stop, { once: true })
                if (signal.aborted) stop()
                checkStart()
                // 权限预设、审批、工具限制是必备的：有一样没设上就停下。
                await Promise.race([Promise.all(setup.waits), aborted.promise])
                if (setup.failures.length > 0) throw new Error(`子会话的权限没设好，停下了：${setup.failures.join('；')}`)
                checkStart()
            } catch (error) {
                signal.removeEventListener('abort', stop)
                if (activation) stop()
                pending.delete(childId)
                startup.cleanup = await clean()
                cleanups.delete(jobId)
                throw Object.assign(error instanceof Error ? error : new Error(describeError(error)), { startup })
            }
            const done = Promise.race([activation.result, aborted.promise]).then(async (result) => {
                // 被打断时上游照样交回这一轮写到一半的结果，这里按取消算。
                if (signal.aborted) throw Object.assign(new Error('取消了'), { name: 'AbortError' })
                const text = (result?.output ?? []).filter(item => item?.type === 'text').map(item => item.text).join('\n').trim()
                // 子会话出错（模型或传输失败、额度用完）、到了长度上限、拒绝了：上游照常交回、不抛错，结束原因在 stopReason 里。
                // 不是 completed 就按没做完算，写到一半的输出留着。原因的原文：上游给了诊断用诊断，本地子会话不给，
                // 就取它最后一轮结束事件里的错误（比如“Insufficient Balance”、ACCOUNT_QUOTA）。
                const reason = result?.stopReason ?? 'completed'
                if (reason !== 'completed') {
                    const why = STOPPED[reason] ?? `结束原因 ${reason}`
                    const detail = result?.diagnostic ?? await lastTurnError(childId)
                    throw Object.assign(new Error(`子会话没做完：${why}${detail ? `（${detail}）` : ''}`), { partial: text })
                }
                return { text }
            }).finally(() => {
                signal.removeEventListener('abort', stop)
                pending.delete(childId)
            })
            return { sessions: startup.sessions, startup, done }
        },

        async usage(record) {
            if (typeof record.childSessionId !== 'string' || record.childSessionId === '') return usageOf([])
            return usageOf(await core.readEvents(record.childSessionId))
        },

        async cleanup(record) {
            const clean = cleanups.get(record.jobId)
            try {
                if (clean) return await clean()
                return await archive([record.childSessionId, record.parentSessionId].filter(id => typeof id === 'string' && id !== ''), `派活任务 ${record.jobId} `, true)
            } finally { cleanups.delete(record.jobId) }
        },

        async purge(job, cleanupResult, { keepChild } = {}) {
            if (job.state === 'running') return
            const ending = core.waits.resultOf('delegate-job', job.jobId)
            if (ending === null || ending.data?.fullTextUnavailable) return
            const sp = ctx.get('sessionPersistence')
            if (!sp) return
            const live = id => ctx.get('agents')?.get(id) || ctx.get('sessions')?.get(id)
            const childId = keepChild || (job.memoryResumeLaunched === true && job.state !== 'done')
                ? undefined : job.childSessionId
            const comparablePath = process.platform === 'win32' ? path => path.toLowerCase() : path => path
            for (const id of [childId, job.parentSessionId]) {
                if (!id || cleanupResult?.some(row => row.id === id && row.stopped === false) || live(id)) continue
                try {
                    const snap = await sp.stat(SessionId(id))
                    if (live(id)) continue
                    if (snap === undefined) {
                        // 启动轻扫只处理仍在磁盘上的会话。
                        if (cleanupResult === undefined) continue
                    } else {
                        if (snap?.location?.kind !== 'jsonl' || typeof snap.location.path !== 'string') continue
                        const sessDir = dirname(resolve(snap.location.path))
                        const cwdBucket = dirname(sessDir)
                        const root = resolve(sp.config.root)
                        if (basename(sessDir) !== id || comparablePath(dirname(cwdBucket)) !== comparablePath(root)
                            || comparablePath(await realpath(sessDir)) !== comparablePath(join(await realpath(root), basename(cwdBucket), id))) {
                            throw new Error(`会话路径不在指定的 sessions 目录下或目录名与会话 ID 不符：${sessDir}`)
                        }
                        if (live(id)) continue
                        await rm(sessDir, { recursive: true, force: true })
                        await rmdir(cwdBucket).catch(error => {
                            if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) {
                                core.report('delegate/cleanup-failed', { text: `派活任务 ${job.jobId} 未能清理会话上级目录（${describeError(error)}）` })
                            }
                        })
                    }
                    await ctx.get('workspaceRegistry')?.unarchiveSession(id)
                } catch (error) {
                    core.report('delegate/cleanup-failed', { text: `派活任务 ${job.jobId} 未能清理会话 ${id}（${describeError(error)}）` })
                }
            }
        },
    }
}
