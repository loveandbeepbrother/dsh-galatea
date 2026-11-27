/** 发版审计：父执行者登记其直接启动的 Node/worker，预加载回执与实际加载记录实时落盘。 */
import childProcess from 'node:child_process'
import workers from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { appendFileSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const preload = `--import=${new URL('./audit-preload.mjs', import.meta.url).href}`
const workerContext = 'dsh-test-load-audit'
const prefix = 'DSH_TEST_AUDIT_'
const nodeNames = new Set(['node', 'node.exe', basename(process.execPath).toLowerCase()])

function launch({ directory, entryFile, kind }) {
    const id = randomUUID()
    writeFileSync(join(directory, `${id}.expected`), JSON.stringify({ entryFile, kind }))
    return id
}

function childEnvironment(env, context, kind) {
    const { directory, root, source, entryFile } = context
    const options = env.NODE_OPTIONS ?? ''
    return { ...env, NODE_OPTIONS: options.split(/\s+/).includes(preload) ? options : `${options} ${preload}`.trim(),
        [`${prefix}DIR`]: directory, [`${prefix}ROOT`]: root, [`${prefix}SOURCE`]: source, [`${prefix}ENTRY`]: entryFile,
        [`${prefix}ID`]: kind ? launch({ directory, entryFile, kind }) : '' }
}

export function auditEnvironment(env, directory, root) {
    return childEnvironment(env, { directory, root, source: env.DSH_SOURCE, entryFile: '' }, '测试运行器')
}

export function auditLoads() {
    const context = workers.getEnvironmentData(workerContext) ?? {
        directory: process.env[`${prefix}DIR`], root: process.env[`${prefix}ROOT`], source: process.env[`${prefix}SOURCE`],
        entryFile: process.env[`${prefix}ENTRY`] || '', id: process.env[`${prefix}ID`],
    }
    const { directory, root, source } = context
    if (!directory) return
    const id = context.id || randomUUID()
    const log = join(directory, `${id}.jsonl`)
    const roots = [root, source].map(path => realpathSync(path))
    const entryFile = context.entryFile || (process.env.NODE_TEST_CONTEXT ? process.argv[1] : '') || ''
    const record = record => appendFileSync(log, JSON.stringify(record) + '\n')
    const loaded = new Set()
    registerHooks({ load(url, info, nextLoad) {
        if (!loaded.has(url) && !url.startsWith('node:') && !url.startsWith('data:')) {
            loaded.add(url)
            const file = url.startsWith('file:') ? realpathSync(fileURLToPath(url)) : url
            const allowed = url.startsWith('file:') && roots.some(root => {
                const rel = relative(root, file)
                return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
            })
            record({ entryFile, file, allowed })
        }
        return nextLoad(url, info)
    } })

    const envFor = (env, command, args = []) => childEnvironment(env, {
        directory, root, source, entryFile: entryFile || (env.NODE_TEST_CONTEXT ? args.at(-1) : '') || '',
    }, nodeNames.has(basename(command).toLowerCase()) ? '子 Node' : undefined)
    const spawn = childProcess.ChildProcess.prototype.spawn
    childProcess.ChildProcess.prototype.spawn = function (options) {
        const env = Object.fromEntries((options.envPairs ?? []).map(pair => {
            const index = pair.indexOf('=', 1)
            return [pair.slice(0, index), pair.slice(index + 1)]
        }))
        const audited = envFor(env, options.file, options.args)
        return spawn.call(this, { ...options, envPairs: Object.entries(audited).map(([key, value]) => `${key}=${value}`) })
    }
    for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
        const original = childProcess[name]
        childProcess[name] = function (command, args, options) {
            const hasArgs = Array.isArray(args)
            const opts = (hasArgs || args == null ? options : args) ?? {}
            const audited = { ...opts, env: envFor(opts.env ?? process.env, command, hasArgs ? args : []) }
            return hasArgs ? original(command, args, audited) : original(command, audited)
        }
    }
    const Worker = workers.Worker
    workers.Worker = class extends Worker {
        constructor(filename, options = {}) {
            // 默认继承保留 Node 自己的选项过滤；把 process.execArgv 原样改作显式参数会被 Worker 拒绝。
            const explicit = options.execArgv ?? (process.env.NODE_OPTIONS?.split(/\s+/).includes(preload) ? undefined : [])
            const previous = workers.getEnvironmentData(workerContext)
            workers.setEnvironmentData(workerContext, { directory, root, source, entryFile,
                id: launch({ directory, entryFile, kind: 'worker' }) })
            try {
                super(filename, explicit === undefined || explicit.includes(preload) ? options : { ...options, execArgv: [...explicit, preload] })
            } finally {
                workers.setEnvironmentData(workerContext, previous)
            }
        }
    }
    syncBuiltinESMExports()
    record({ started: true, entryFile })
}

export function auditProblems(directory) {
    const names = readdirSync(directory), started = new Set(), stops = []
    for (const name of names.filter(name => name.endsWith('.jsonl'))) {
        try {
            for (const line of readFileSync(join(directory, name), 'utf8').split('\n').filter(Boolean)) {
                const record = JSON.parse(line)
                if (record.started === true) started.add(name.slice(0, -6))
                else if (record.allowed === false) stops.push(`${record.entryFile || '测试运行器'} 加载了导出目录及给定上游以外的文件：${record.file}`)
            }
        } catch {
            stops.push(`加载审计记录损坏：${name}`)
        }
    }
    for (const name of names.filter(name => name.endsWith('.expected'))) {
        if (!started.has(name.slice(0, -9))) {
            const { entryFile, kind } = JSON.parse(readFileSync(join(directory, name), 'utf8'))
            stops.push(`${entryFile || '测试运行器'}：${kind} 未交回加载审计记录`)
        }
    }
    return stops
}
