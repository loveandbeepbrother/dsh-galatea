import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeHarness, withTimeout } from './harness.mjs'

const BY = Object.freeze({ kind: 'program', plugin: 'turn-gate-restart-test' })
const teamRole = { team: 'restart-test', member: 'member', by: BY }
const drainOptions = { by: '真实重启测试', maxMs: 60_000 }
const bounded = (promise, label) => withTimeout(promise, label, 10_000)
const until = (predicate, label) => bounded(waitReal(predicate, label), label)
const queued = agent => [...agent.inbox.nextTurn, ...agent.inbox.nextStep]

function latch() {
    let release
    const promise = new Promise(resolve => { release = resolve })
    return { promise, release }
}

async function restartFixture(t, WatchdogModule) {
    const root = await bounded(mkdtemp(join(tmpdir(), 'turn-gate-g06-')), '建立 G06 重启临时根')
    assert.ok(root.startsWith(join(tmpdir(), 'turn-gate-g06-')), '清理只针对本测试创建的绝对临时根')
    const cleanup = [['临时根', () => rm(root, { recursive: true, force: true, maxRetries: 3 })]]
    t.after(async () => {
        const errors = []
        for (const [label, dispose] of cleanup.reverse()) {
            try { await bounded(Promise.resolve().then(dispose), `清理 ${label}`) } catch (error) { errors.push(error) }
        }
        if (errors.length) throw new AggregateError(errors, 'G06 重启测试清理失败')
    })
    return {
        root,
        defer: (label, dispose) => cleanup.push([label, dispose]),
        async open(options) {
            const host = await bounded(boot(t, root, { ...options, WatchdogModule }), '启动真实重启 Host')
            cleanup.push(['完整 Host', () => host.close()])
            return host
        },
    }
}

async function boot(t, root, { core = true, coreDeps = {}, WatchdogModule } = {}) {
    const cleanups = []
    const h = await bounded(makeHarness({ after: cleanup => cleanups.push(cleanup) }, { root, controller: true, core, coreDeps }), '装配真实重启 Host')
    let watchdogFiber
    let watchdog
    return {
        h,
        get watchdog() { return watchdog },
        async mountWatchdog() {
            watchdogFiber = await h.ctx.plugin({
                name: WatchdogModule.name,
                inject: WatchdogModule.inject,
                apply: async child => { watchdog = await WatchdogModule.apply(child, new WatchdogModule.Config({
                    firstDelaySeconds: 3600,
                    intervalMinutes: 60,
                    codexWakeSeconds: 0,
                    cloudWakeSeconds: 0,
                    capabilityMinutes: 0,
                    proxies: [],
                    phoneBridge: { port: 0, restartCommand: '', maintenanceFile: '' },
                    backupLog: '',
                })) },
            })
            cleanups.push(() => watchdogFiber.dispose())
        },
        async close() {
            const errors = []
            for (const cleanup of cleanups.splice(0).reverse()) {
                try { await bounded(Promise.resolve().then(cleanup), '卸载真实重启 Host 设施') } catch (error) { errors.push(error) }
            }
            if (errors.length) throw new AggregateError(errors, '真实重启 Host 卸载失败')
        },
    }
}

async function waitReal(predicate, label, limitMs = 10_000) {
    const deadline = Date.now() + limitMs
    while (Date.now() < deadline) {
        if (await bounded(Promise.resolve().then(predicate), `轮询 ${label}`)) return
        await bounded(new Promise(resolve => setImmediate(resolve)), `调度 ${label}`)
    }
    throw new Error(`timeout: ${label}`)
}

function textOf(message) {
    return message.content?.map(block => block.text ?? '').join('') ?? ''
}

async function reportView(watchdog) {
    return (await watchdog.list({ include: 'all' })).open.filter(item => item.kind === 'core/drain-replay-unknown')
}

function recordId(...parts) {
    return createHash('sha256').update(parts.map(String).join('\u0000')).digest('hex')
}


export { BY, teamRole, drainOptions, bounded, until, queued, latch, restartFixture, boot, waitReal, textOf, reportView, recordId }
