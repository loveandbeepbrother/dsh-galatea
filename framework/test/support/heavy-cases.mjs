import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createHeavyWork } from '../../executor/heavy-work.js'
import { helperScriptFile } from '../../executor/jobs.js'
import { auditFriendlyStartProcess, fakeMemoryHelper, sampleMemory } from './heavy-fixture.mjs'

const waitFor = async (read, message) => {
    for (let i = 0; i < 500; i++) {
        const value = read()
        if (value) return value
        await delay(20)
    }
    assert.fail(message)
}
const inside = (home, file) => join(home, 'heavy-work', file)
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const rows = home => readdirSync(inside(home, '.')).filter(file => /^run-.*\.json$/.test(file)).flatMap(file => {
    try { return [read(inside(home, file))] } catch (error) { if (error?.code === 'ENOENT') return []; throw error }
})
const usages = home => readFileSync(inside(home, 'usage.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const isAlive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const kill = pid => { try { process.kill(pid) } catch {} }
const ownerScript = fileURLToPath(new URL('./heavy-owner.mjs', import.meta.url))
const idle = "const fs=require('node:fs');fs.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)"
const shell = code => ({ command: process.execPath, args: ['-e', code], stdio: ['ignore', 'ignore', 'ignore'] })
const start = (home, label, mb) => {
    const child = spawn(process.execPath, [ownerScript, home, label, String(mb)], { stdio: 'inherit', windowsHide: true })
    return { child, exited: new Promise(resolve => child.on('exit', resolve)), file: suffix => join(home, `${label}.${suffix}`), label }
}

export async function checkHeavyPolicy(directory) {
    let source = readFileSync(helperScriptFile(directory), 'utf8')
    // development_fake：PS 装载与阈值、选择函数都用生产实现，仅输入用模拟内存与进程身份。
    source = source.replace("\n'@", String.raw`
public static class HeavyPolicyCheck {
    static void Check(bool condition, string label) { if (!condition) throw new Exception(label); }
    public static void Run() {
        var a = new GalateaMemJobs.Reservation { id = "a", declaredMB = 200, commitMB = 150, admittedAt = 1 };
        var b = new GalateaMemJobs.Reservation { id = "b", declaredMB = 200, commitMB = 90, admittedAt = 2 };
        var two = new [] { a, b };
        Check(GalateaMemJobs.CommitShortfall(420, 1000, new [] { a }, 140) == 0, "high current usage");
        a.commitPeakMB = 150; a.commitMB = 10;
        Check(GalateaMemJobs.CommitShortfall(420, 1000, new [] { a }, 140) == 110, "reclaimed pages are reserved again");
        a.commitMB = 120;
        Check(GalateaMemJobs.CommitShortfall(310, 1000, new [] { a }, 140) == 110, "rising usage leaves the same reservation");
        a.commitMB = null;
        Check(GalateaMemJobs.CommitShortfall(420, 1000, new [] { a }, 140) == 120, "unknown reserves full amount");
        a.commitMB = 80;
        Check(GalateaMemJobs.StopCandidate(two, 70) == b, "individually sufficient, prefer newest");
        Check(GalateaMemJobs.StopCandidate(two, 100) == b, "max commit reclaim when nobody fills the gap");
        a.commitMB = 90;
        Check(GalateaMemJobs.StopCandidate(two, 100) == b, "newest breaks a tie");
        a.commitMB = 500;
        Check(GalateaMemJobs.StopCandidate(two, 200) == a, "only one can fill the commit gap");
        a.helper = new GalateaMemJobs.Identity { pid = 100 };
        a.processes = new List<GalateaMemJobs.Identity> { new GalateaMemJobs.Identity { pid = 200 } };
        Check(!GalateaMemJobs.CanReap(a, p => p.pid == 100), "owner gone, listed process still alive");
        Check(!GalateaMemJobs.CanReap(a, p => p.pid == 200), "listed processes gone, owner still alive");
        Check(GalateaMemJobs.CanReap(a, p => true), "owner and listed processes all gone");
        var history = new List<GalateaMemJobs.Usage> { new GalateaMemJobs.Usage { name = "test", declaredMB = 200, outcome = "limit" } };
        Check(GalateaMemJobs.Estimate(history, "test", 100) == 300, "confirmed limit raises default");
        history.Add(new GalateaMemJobs.Usage { name = "test", declaredMB = 900, outcome = "unknown" });
        Check(GalateaMemJobs.Estimate(history, "test", 100) == 300, "unknown does not raise default");
        history.Add(new GalateaMemJobs.Usage { name = "test", commitPeakMB = 150, outcome = "normal" });
        Check(GalateaMemJobs.Estimate(history, "test", 100) == 180, "normal run clears limit boost and keeps sampled peak");
    }
}
'@`)
    source += '\n[HeavyPolicyCheck]::Run()\n'
    const script = join(directory, 'development_fake-policy.ps1')
    writeFileSync(script, source)
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    child.stdout.resume()
    let stderr = ''
    child.stderr.on('data', data => { stderr += data })
    assert.equal(await new Promise((res, rej) => { child.once('close', res); child.once('error', rej) }), 0, stderr)
}

export async function checkConcurrentHeavy() {
    const home = await mkdtemp(join(tmpdir(), 'heavy-allow-'))
    sampleMemory(home)
    const heavy = createHeavyWork({ home, startHelper: fakeMemoryHelper(home), startProcess: auditFriendlyStartProcess, pollMs: 25 })
    const controller = new AbortController()
    const startedFile = label => join(home, `${label}.started`)
    // 等子 Node 跑到用户脚本再停，避免它在完成发版加载审计预加载前被终止。
    const longLived = label => shell(`require('node:fs').writeFileSync(${JSON.stringify(startedFile(label))},'1');setInterval(()=>{},1000)`)
    const first = heavy.run({ name: 'sample-first', mb: 128, ...longLived('first'), signal: controller.signal })
    const second = heavy.run({ name: 'sample-second', mb: 128, ...longLived('second'), signal: controller.signal })
    try {
        await waitFor(() => existsSync(inside(home, '.')) && rows(home).length === 2
            && existsSync(startedFile('first')) && existsSync(startedFile('second')), 'two independently running reservations')
        const events = []
        const spec = { name: 'sample-third', mb: 128, ...shell('process.exit(7)') }
        sampleMemory(home, [310, 1000, 4096])
        const denied = await heavy.run({ ...spec, waitMs: 160, onWaiting: event => events.push(event) })
        assert.equal(denied.kind, 'not-started')
        assert.match(denied.failure, /排队超时.*提交量差 \d+ MB/)
        assert.ok(denied.wait.commitShortMB >= 18, 'the shortfall includes the 20% system reserve')
        assert.deepEqual(denied.wait.occupants.map(row => row.name).sort(), ['sample-first', 'sample-second'])
        assert.ok(denied.wait.occupants.every(row => row.commitMB > 0), 'current commit comes from the live job, not a stale heartbeat')
        assert.ok(events.length >= 1)
        const cancel = new AbortController()
        const canceled = await heavy.run({ ...spec, signal: cancel.signal, waitMs: 5000, onWaiting: () => cancel.abort() })
        assert.equal(canceled.kind, 'aborted')
        sampleMemory(home, null)
        const noSample = await heavy.run(spec)
        assert.equal(noSample.kind, 'not-started')
        assert.match(noSample.failure, /查不到系统内存/)
        await waitFor(() => existsSync(inside(home, 'stop.json')), 'active helpers treat missing system memory as a stop')
        sampleMemory(home, [600, 1000, 4096])
        const pending = await heavy.run(spec)
        assert.equal(pending.kind, 'not-started')
        assert.match(pending.failure, /等待停单确认/)
    } finally {
        controller.abort()
        await Promise.allSettled([first, second])
        await heavy.close()
        await rm(home, { recursive: true, force: true })
    }
}

export async function checkLowPhysicalAdmission() {
    const home = await mkdtemp(join(tmpdir(), 'heavy-low-physical-'))
    sampleMemory(home, [600, 1000, 512])
    const heavy = createHeavyWork({ home, startHelper: fakeMemoryHelper(home), startProcess: auditFriendlyStartProcess })
    try {
        const run = await heavy.run({ name: 'sample-low-physical', mb: 128, ...shell('process.exit(7)') })
        assert.equal(run.kind, 'finished', JSON.stringify(run))
        assert.equal(run.code, 7)
    } finally { await heavy.close(); await rm(home, { recursive: true, force: true }) }
}

export async function checkHeavyOwnerLoss() {
    const home = await mkdtemp(join(tmpdir(), 'heavy-owner-'))
    sampleMemory(home, [328, 1000, 4096])
    const probe = createHeavyWork({ home, startHelper: fakeMemoryHelper(home), startProcess: auditFriendlyStartProcess })
    const contenders = [start(home, 'sample-a', 128), start(home, 'sample-b', 128)]
    let target
    try {
        await waitFor(() => contenders.every(proc => existsSync(proc.file('target')) || existsSync(proc.file('result'))), 'two independent wrappers answer')
        const [winner] = contenders.filter(proc => existsSync(proc.file('target')))
        const [loser] = contenders.filter(proc => existsSync(proc.file('result')))
        assert.ok(winner && loser, 'only one wrapper wins the same budget')
        assert.equal(await loser.exited, 0)
        const refused = read(loser.file('result'))
        assert.match(refused.failure, new RegExp(`在等 ${winner.label}`))
        assert.ok(refused.wait.occupants[0].commitMB > 0, '另一进程从持有作业的助手现读提交量')
        target = Number(readFileSync(winner.file('target'), 'utf8'))
        const [reservation] = rows(home)
        assert.ok(reservation.helper.pid > 0 && reservation.helper.created)
        // 包装主人卡在 Node 里时，助手仍能独立执行停单、终止、验空和销账。
        writeFileSync(winner.file('freeze'), '')
        await waitFor(() => existsSync(winner.file('frozen')), 'wrapper freezes while target is alive')
        assert.ok(isAlive(target))
        sampleMemory(home, [149, 1000, 4096])
        await waitFor(() => !isAlive(target) && rows(home).length === 0, 'helper confirms zero even when owner is stalled')
        assert.ok(isAlive(winner.child.pid))
        assert.equal(usages(home).find(row => row.id === reservation.id).reason, '系统提交量超过 85%')
        winner.child.kill(); await winner.exited
        target = undefined

        // 主人退出和助手退出分别单测；两者均不得留下目标或无限占用。
        sampleMemory(home, [600, 1000, 4096])
        for (const lost of ['owner', 'helper']) {
            const p = start(home, `sample-${lost}`, 128)
            contenders.push(p)
            await waitFor(() => existsSync(p.file('target')), 'long-lived target started')
            target = Number(readFileSync(p.file('target'), 'utf8'))
            const row = rows(home).find(row => row.name === p.label)
            assert.ok(row)
            await waitFor(() => rows(home).find(item => item.id === row.id)?.processes.some(process => process.pid === target && process.created), 'record includes live target identity')
            if (lost === 'owner') p.child.kill()
            else kill(row.helper.pid)
            await waitFor(() => !isAlive(target), 'kill-on-close cleans target')
            assert.equal((await probe.run({ name: 'sample-probe', mb: 128, ...shell('process.exit(0)') })).code, 0)
            await p.exited
            assert.equal(rows(home).length, 0)
            assert.equal(usages(home).filter(item => item.id === row.id).length, 1)
            target = undefined
        }
    } finally {
        if (target) kill(target)
        for (const proc of contenders) if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill()
        await Promise.allSettled(contenders.map(proc => proc.exited))
        await probe.close()
        await rm(home, { recursive: true, force: true })
    }
}

export async function checkHeavyLimit() {
    const home = await mkdtemp(join(tmpdir(), 'heavy-limit-'))
    sampleMemory(home)
    const heavy = createHeavyWork({ home, startHelper: fakeMemoryHelper(home), startProcess: auditFriendlyStartProcess })
    try {
        // 留出 Node + 发版加载审计预加载的启动提交量，再经脚本分配稳定触顶。
        const eat = 'const a=[];const t=setInterval(()=>{if(a.length>=20){clearInterval(t);process.exit(7)}a.push(Buffer.alloc(30*1024*1024,1))},50)'
        const run = await heavy.run({ name: 'sample-limit', mb: 260, ...shell(eat) })
        assert.equal(run.kind, 'aborted', JSON.stringify(run))
        assert.equal(run.usage.outcome, 'limit')
        assert.ok(run.usage.commitPeakMB > 0)
        assert.ok(run.usage.workingSetPeakMB > 0)
        assert.deepEqual(usages(home), [run.usage])
        assert.equal(rows(home).length, 0)
    } finally { await heavy.close(); await rm(home, { recursive: true, force: true }) }
}
