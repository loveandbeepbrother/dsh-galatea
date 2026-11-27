/**
 * 按会话给执行方起的进程树设提交内存上限（Windows 作业对象）。
 *
 * - 别的插件经核心的 `core.sessionPolicy` 声明 `memoryLimitMB`（几家都给时取最小的）；执行方打开这个会话的进程时，由本模块起进程
 *   （Agent SDK 的 `spawnClaudeCodeProcess`），起来后放进一个新的作业对象。作业管整棵进程树：它之后开的命令行、
 *   python 都在里面，整组提交内存到线时系统通知，助手结束这一组进程，只杀这个会话的进程树，并回报峰值。
 * - Node 没有作业对象的接口：一个执行方只起一个常驻的小助手（Windows PowerShell 加 C#），经标准输入登记、标准输出回报，
 *   一行一个 JSON。用 `-EncodedCommand` 启动可能卡住并在就绪前被终止，因此把脚本写进临时文件，再用 `-File` 启动。
 *   助手不设"句柄关了就结束组内进程"：助手自己退出了，作业靠组里的进程撑着，上限照样由系统执行，
 *   只是到线时不再由它结束、回报。退出会报出来；下一次开受限的进程时重起助手，起不来就不开那个进程。
 * - 进程起来到放进作业之间有空档：交给 SDK 的标准输入先压着，登记好才放行，第一条输入到之前它不开工具进程。
 * - 测试出口可显式选 `prepare(..., { killOnClose: true })` 和 `end(..., { waitForExit: true })`：关助手即杀作业，结束回话等活动进程归零（最多 8 秒，失败交回 false）。默认协议和 Agent SDK 行为不变。
 * - 按需结束整组：`end(sessionId)` 让助手结束这个会话的整个作业（停止、超时、一轮结束时用），作业里的子孙进程一个不留，
 *   不靠按父进程找进程树（父进程先退了的孙进程按进程树找不到）。
 * - 查系统内存：`memory()` 经同一个助手查提交量余量和可用物理内存（`GetPerformanceInfo`），给起进程前判断够不够的一方用。
 * - 已知缺口：进程启动时自己跑的 git 之类短命令可能落在空档里；作业不允许脱离，它的直接子进程用脱离作业的标志会启动失败，孙进程最多脱离到这一层作业为止（这一条按 Windows 文档推断，没实测）；
 *   只在 Windows 上做，别的系统报一次"不支持"、照常开进程。
 * - 受限会话的子孙进程都在作业链里，也就在 Node 的全局作业里，DSH 退出时会被一起结束，后台跑着的长任务活不过 DSH 重启。
 *
 * @module @loveandbeepbrother/dsh-galatea/executor/jobs
 */

import { describeError } from './errors.js'
import { HEAVY_JOB_SOURCE } from './heavy-jobs-source.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'

/** 几家按会话声明的内存上限取最小的；都没给时为 `undefined`。给了不是正整数的就抛错（进程不开）。 */
export function policyMemoryLimit(policies) {
    let limit
    for (const policy of policies) {
        const value = policy?.memoryLimitMB
        if (value === undefined || value === null) continue
        if (!Number.isInteger(value) || value <= 0) throw new TypeError(`会话策略里的 memoryLimitMB 要是正整数：${value}`)
        limit = limit === undefined ? value : Math.min(limit, value)
    }
    return limit
}

/** 助手的 C# 部分：每个会话一个作业，上限是整组的提交内存；到线、组里没进程了，都经完成端口通知。 */
const HELPER_SOURCE = String.raw`
using System;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;
public static partial class GalateaMemJobs {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, UIntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint bytes, out UIntPtr key, out IntPtr overlapped, uint milliseconds);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool GetPerformanceInfo(out PerfInfo info, uint size);
    [StructLayout(LayoutKind.Sequential)] struct PerfInfo { public uint Size; public UIntPtr CommitTotal, CommitLimit, CommitPeak, PhysicalTotal, PhysicalAvailable, SystemCache, KernelTotal, KernelPaged, KernelNonpaged, PageSize; public uint HandleCount, ProcessCount, ThreadCount; }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimit { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit { public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
    [StructLayout(LayoutKind.Sequential)] struct AssociatePort { public IntPtr CompletionKey; public IntPtr CompletionPort; }
    [StructLayout(LayoutKind.Sequential)] struct Accounting { public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime; public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses; }
    const uint LimitJobMemory = 0x200;
    const int ExtendedLimitClass = 9, AssociatePortClass = 7, AccountingClass = 1;
    const uint MsgActiveProcessZero = 4, MsgJobMemoryLimit = 10;
    static readonly object OutLock = new object();
    static readonly ConcurrentDictionary<long, IntPtr> Jobs = new ConcurrentDictionary<long, IntPtr>();
    static IntPtr port;
    public static void Emit(string line) { lock (OutLock) { Console.Out.WriteLine(line); Console.Out.Flush(); } }
    static void Set<T>(IntPtr job, int infoClass, T value) {
        int size = Marshal.SizeOf(typeof(T));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try { Marshal.StructureToPtr(value, buffer, false); if (!SetInformationJobObject(job, infoClass, buffer, (uint)size)) throw new Win32Exception(); }
        finally { Marshal.FreeHGlobal(buffer); }
    }
    static long PeakMB(IntPtr job) {
        int size = Marshal.SizeOf(typeof(ExtendedLimit));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            if (!QueryInformationJobObject(job, ExtendedLimitClass, buffer, (uint)size, IntPtr.Zero)) return -1;
            return (long)(((ExtendedLimit)Marshal.PtrToStructure(buffer, typeof(ExtendedLimit))).PeakJobMemoryUsed.ToUInt64() / 1048576UL);
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    static long ActiveCount(IntPtr job) {
        int size = Marshal.SizeOf(typeof(Accounting));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            if (!QueryInformationJobObject(job, AccountingClass, buffer, (uint)size, IntPtr.Zero)) return -1;
            return ((Accounting)Marshal.PtrToStructure(buffer, typeof(Accounting))).ActiveProcesses;
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    public static void Start() {
        port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
        if (port == IntPtr.Zero) throw new Win32Exception();
        Thread watcher = new Thread(Watch);
        watcher.IsBackground = true;
        watcher.Start();
        StartHeavyWatch();
    }
    public static void Assign(long key, int pid, long limitMB, bool killOnClose) {
        IntPtr job;
        bool hasJob = Jobs.TryGetValue(key, out job);
        if (!hasJob) {
            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception();
        }
        try {
            ExtendedLimit limit = new ExtendedLimit();
            limit.Basic.LimitFlags = LimitJobMemory | (killOnClose ? 0x2000U : 0U);
            limit.JobMemoryLimit = new UIntPtr((ulong)limitMB * 1048576UL);
            Set(job, ExtendedLimitClass, limit);
            if (!hasJob) {
                AssociatePort associate = new AssociatePort();
                associate.CompletionKey = new IntPtr(key);
                associate.CompletionPort = port;
                Set(job, AssociatePortClass, associate);
            }
            IntPtr process = OpenProcess(0x0100 | 0x0001, false, pid);
            if (process == IntPtr.Zero) throw new Win32Exception();
            try { if (!AssignProcessToJobObject(job, process)) throw new Win32Exception(); }
            finally { CloseHandle(process); }
            if (!hasJob) Jobs[key] = job;
        } catch {
            if (!hasJob) CloseHandle(job);
            throw;
        }
    }
    // 系统的提交量余量（提交上限减已提交）和可用物理内存，单位 MB：起进程前判断够不够。提交量满了子进程起不来，物理内存紧时系统还能换页。
    public static void Memory(long req) {
        PerfInfo info;
        if (!GetPerformanceInfo(out info, (uint)Marshal.SizeOf(typeof(PerfInfo)))) { Emit("{\"event\":\"memory\",\"req\":" + req + ",\"ok\":false}"); return; }
        ulong page = info.PageSize.ToUInt64();
        ulong limit = info.CommitLimit.ToUInt64(), total = info.CommitTotal.ToUInt64();
        ulong commitFree = limit > total ? (limit - total) * page / 1048576UL : 0UL;
        ulong physFree = info.PhysicalAvailable.ToUInt64() * page / 1048576UL;
        Emit("{\"event\":\"memory\",\"req\":" + req + ",\"ok\":true,\"commitFreeMB\":" + commitFree + ",\"commitLimitMB\":" + (limit * page / 1048576UL) + ",\"physFreeMB\":" + physFree + "}");
    }
    // 自己回话、不交回值：Windows PowerShell 5.1 调交回 bool 的静态方法会在动态绑定里报类型转换错。
    public static void End(long req, long key, bool waitForExit) {
        IntPtr job;
        bool found = Jobs.TryGetValue(key, out job) && TerminateJobObject(job, 1);
        if (waitForExit) {
            // 直接父进程可能早已退出：只看作业的活动计数，不按 PID 找后代。
            int tries = 0;
            while (Jobs.ContainsKey(key) && ActiveCount(job) != 0 && tries++ < 800) Thread.Sleep(10);
            found = !Jobs.ContainsKey(key) || ActiveCount(job) == 0;
        }
        Emit("{\"event\":\"terminated\",\"req\":" + req + ",\"key\":" + key + ",\"found\":" + (found ? "true" : "false") + "}");
    }
    static void Watch() {
        while (true) {
            uint message; UIntPtr completionKey; IntPtr overlapped;
            if (!GetQueuedCompletionStatus(port, out message, out completionKey, out overlapped, 0xFFFFFFFF)) continue;
            long key = unchecked((long)completionKey.ToUInt64());
            if (key < 0) { HeavyMessage(key, message); continue; }
            IntPtr job;
            if (!Jobs.TryGetValue(key, out job)) continue;
            if (message == MsgJobMemoryLimit) {
                long peak = PeakMB(job);
                TerminateJobObject(job, 0xC0000017);
                Emit("{\"event\":\"killed\",\"key\":" + key + ",\"peakMB\":" + peak + "}");
            } else if (message == MsgActiveProcessZero) {
                if (ActiveCount(job) > 0) continue;
                long peak = PeakMB(job);
                if (Jobs.TryRemove(key, out job)) CloseHandle(job);
                Emit("{\"event\":\"ended\",\"key\":" + key + ",\"peakMB\":" + peak + "}");
            }
        }
    }
}
`

/** 助手的 PowerShell 部分：编译上面的 C#，报 ready，然后一行一行读登记。 */
const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
try {
    Add-Type -ReferencedAssemblies 'System.dll','System.Core.dll','System.Web.Extensions.dll' -TypeDefinition @'
${HELPER_SOURCE}
${HEAVY_JOB_SOURCE}
'@
    [GalateaMemJobs]::Start()
} catch {
    [Console]::Out.WriteLine((@{ event = 'failed'; error = $_.Exception.Message } | ConvertTo-Json -Compress))
    exit 1
}
[GalateaMemJobs]::Emit('{"event":"ready"}')
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ($line.StartsWith('{')) { [GalateaMemJobs]::HeavyCommand($line); continue }
    # 一行四个数：req key pid 上限（MB）。不解析 JSON，登记越快，进程在作业外的空档越短。
    # 结束整组是另一种：end req key。查系统内存：memory req。
    $parts = $line.Split(' ')
    if ($parts[0] -eq 'memory') {
        try { [GalateaMemJobs]::Memory([long]$parts[1]) }
        catch { [GalateaMemJobs]::Emit('{"event":"memory","req":' + [long]$parts[1] + ',"ok":false}') }
        continue
    }
    if ($parts[0] -eq 'end') {
        try { [GalateaMemJobs]::End([long]$parts[1], [long]$parts[2], ($parts.Length -gt 3)) }
        catch { [GalateaMemJobs]::Emit('{"event":"terminated","req":' + [long]$parts[1] + ',"key":' + [long]$parts[2] + ',"found":false}') }
        continue
    }
    try {
        [GalateaMemJobs]::Assign([long]$parts[1], [int]$parts[2], [long]$parts[3], ($parts.Length -gt 4))
        [GalateaMemJobs]::Emit('{"event":"assigned","req":' + [long]$parts[0] + ',"key":' + [long]$parts[1] + '}')
    } catch {
        [GalateaMemJobs]::Emit((@{ event = 'refused'; req = [long]$parts[0]; key = [long]$parts[1]; error = $_.Exception.Message } | ConvertTo-Json -Compress))
    }
}
[GalateaMemJobs]::CloseHeavy()
`

/**
 * 助手脚本落到临时目录里的文件（文件名带内容的哈希，内容对上就不重写；先写临时文件再改名，几个进程同时写也不会读到半份）。
 * 开头带 BOM：Windows PowerShell 5.1 读没有 BOM 的文件按本机代码页解，脚本里的中文注释会乱。
 * @param directory - 放在哪个目录（`createMemoryJobs` 的 `helperDirectory`）。
 * @returns 文件路径。
 */
export function helperScriptFile(directory) {
    const content = `\ufeff${HELPER_SCRIPT}`
    const hash = createHash('sha256').update(content).digest('hex').slice(0, 16)
    const path = join(directory, `memory-jobs-${hash}.ps1`)
    try {
        if (readFileSync(path, 'utf8') === content) return path
    } catch {
        // 还没有：下面写。
    }
    mkdirSync(directory, { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, content, 'utf8')
    renameSync(temp, path)
    return path
}

/**
 * 起常驻助手的默认做法：Windows PowerShell（每台 Windows 都有），隐藏窗口，脚本写成文件用 `-File` 起（见模块说明）。
 * @param directory - 助手脚本放哪个目录。
 * @returns 子进程（`stdin`、`stdout` 是管道）。
 */
export function spawnHelper(directory, env = undefined) {
    return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperScriptFile(directory)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env,
    })
}

/**
 * @param deps.report - 报异常（`core.report`）。
 * @param deps.category - 报告类别的前缀，必填，不带斜杠的字符串（例如 `'agent-sdk'`）：报出来的是 `${category}/memory-limit` 这样。
 * @param deps.label - 报告文字里怎么称呼这个执行方起的进程（例如 `'Claude Code'`，写成“会话 … 的 Claude Code 进程树”），默认“执行方”。
 * @param deps.helperDirectory - 助手脚本放哪个目录（默认临时目录里的 `galatea-${category}`）。
 * @param deps.platform - 运行的系统（测试用，默认 `process.platform`）。
 * @param deps.spawnHelper - 起助手（测试用）。
 * @param deps.spawnProcess - 起执行方的进程（测试用，默认 Node 的 `spawn`）。
 * @param deps.readyTimeoutMs - 等助手报 ready 多久（编译 C# 要一两秒）。
 * @returns `{ prepare(sessionId, limitMB, { stderr }), end(sessionId), memory(), close() }`。
 */
export function createMemoryJobs({ report, category, label = '执行方', helperDirectory = join(tmpdir(), `galatea-${category}`), platform = process.platform, spawnHelper: startHelper = spawnHelper, spawnProcess = spawn, readyTimeoutMs = 30_000, assignTimeoutMs = 10_000 } = {}) {
    if (typeof category !== 'string' || category.length === 0) {
        throw new TypeError(`createMemoryJobs 要传 category：报告类别的前缀，是不带斜杠的非空字符串，例如 'agent-sdk'；收到的是 ${String(category)}`)
    }
    let helper = null
    let closing = false
    let unsupportedReported = false
    let nextKey = 0
    let nextReq = 0
    /** sessionId → key：同一个会话的进程共用一个作业，直到收到 ended。 */
    const sessionKeys = new Map()
    /** 登记过、作业还没 ended 的会话：key → { sessionId, limitMB, killed }。 */
    const tracked = new Map()
    /** 等待中的登记：req → settle。 */
    const pending = new Map()
    /** 等待中的内存查询：req → resolve。 */
    const asked = new Map()
    /** 每个 key 还没登记完的进程数：这时收到 ended（旧进程刚退、新进程还在登记）不删映射，免得新作业到线时找不到会话。 */
    const registering = new Map()

    function onLine(line) {
        let message
        try {
            message = JSON.parse(line)
        } catch {
            return
        }
        if (message.event === 'assigned' || message.event === 'refused') {
            const settle = pending.get(Number(message.req))
            settle?.(message.event === 'assigned' ? null : new Error(message.error ?? '助手没说原因'))
            return
        }
        if (message.event === 'memory') {
            asked.get(Number(message.req))?.(message)
            return
        }
        if (message.event === 'terminated') {
            pending.get(Number(message.req))?.(message.found === true ? null : new Error('没有这个作业'))
            return
        }
        const entry = tracked.get(Number(message.key))
        if (entry === undefined) return
        if (message.event === 'killed') {
            entry.killed = true
            report(`${category}/memory-limit`, {
                sessionId: entry.sessionId,
                text: `会话 ${entry.sessionId} 的 ${label} 进程树提交内存到了上限 ${entry.limitMB}MB（峰值 ${message.peakMB}MB），已经结束这一组进程；别的会话不受影响。这一轮按进程异常结束收尾`,
                data: { subject: entry.sessionId, limitMB: entry.limitMB, peakMB: message.peakMB },
            })
        }
        if (message.event === 'ended' && !(registering.get(Number(message.key)) > 0)) {
            tracked.delete(Number(message.key))
            sessionKeys.delete(entry.sessionId)
        }
    }

    /** 起助手并等它 ready；已经在跑就直接用。起不来抛错。 */
    function ensureHelper() {
        if (helper !== null) return helper.ready
        const child = startHelper(helperDirectory)
        const state = { child, ready: null, alive: true }
        helper = state
        state.ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                child.kill()
                reject(new Error(`内存上限助手 ${readyTimeoutMs / 1000} 秒内没有就绪`))
            }, readyTimeoutMs)
            timer.unref?.()
            const lines = createInterface({ input: child.stdout })
            lines.on('line', (line) => {
                if (line.includes('"event":"ready"')) {
                    clearTimeout(timer)
                    resolve()
                    return
                }
                if (line.includes('"event":"failed"')) {
                    clearTimeout(timer)
                    child.kill()
                    reject(new Error(`内存上限助手起不来：${line}`))
                    return
                }
                onLine(line)
            })
            child.stderr?.resume()
            // 助手退出后再写登记会报管道错误：由下面的 exit 统一处理。
            child.stdin.on('error', () => {})
            child.on('error', (error) => {
                clearTimeout(timer)
                reject(error)
                // 进程本身没起来（找不到 powershell.exe 之类）时不一定有 exit：在这里报。
                if (!closing && state.alive) {
                    state.alive = false
                    if (helper === state) helper = null
                    report(`${category}/memory-guard-down`, {
                        text: `内存上限助手起不来（${describeError(error)}）。设了进程内存上限的会话（项目会话、team 成员）现在都开不了轮；下一次开受限会话时再起一次`,
                        data: { impact: 'sessions-blocked' },
                    })
                }
            })
            child.on('exit', (code) => {
                clearTimeout(timer)
                reject(new Error(`内存上限助手退出了（退出码 ${code}）`))
                state.alive = false
                if (helper === state) helper = null
                for (const settle of pending.values()) settle(new Error('内存上限助手退出了'))
                for (const settle of asked.values()) settle(null)
                // 已经在跑的进程还在作业里，上限照样由系统执行；只是到线时不再由助手结束、回报。
                if (!closing) {
                    // 影响面由报的一方声明：受限会话都开不了轮，Watchdog 见到就马上交给中枢。
                    report(`${category}/memory-guard-down`, {
                        text: `内存上限助手退出了（退出码 ${code}）。设了进程内存上限的会话（项目会话、team 成员）在助手重新起来之前都开不了新进程；已经在跑的上限照旧由系统执行，但到线时不再结束、回报。下一次开受限会话时重起助手，起不来就不开`,
                        data: { impact: 'sessions-blocked' },
                    })
                }
            })
        })
        state.ready.catch(() => {
            if (helper === state) helper = null
        })
        return state.ready
    }

    /** 起进程并登记进作业；登记不成就结束这个进程（宁可不跑，也不带着没设上限的进程跑）。 */
    function limitedSpawn(sessionId, limitMB, options, stderr, killOnClose) {
        const child = spawnProcess(options.command, options.args, {
            cwd: options.cwd,
            env: options.env,
            signal: options.signal,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        })
        // 进程的标准错误不读会把管道塞满。
        if (typeof stderr === 'function') {
            createInterface({ input: child.stderr }).on('line', stderr)
        } else {
            child.stderr?.resume()
        }
        let key = sessionKeys.get(sessionId)
        if (key === undefined) {
            key = ++nextKey
            sessionKeys.set(sessionId, key)
        }
        let entry = tracked.get(key)
        if (entry === undefined) {
            entry = { sessionId, limitMB, killed: false }
            tracked.set(key, entry)
        } else {
            entry.limitMB = limitMB
        }
        let exitedEarly = false
        let settled = false
        let settleRegistration = null
        const assigned = new Promise((resolve, reject) => {
            const req = ++nextReq
            const timer = setTimeout(() => settleRegistration(new Error(`${assignTimeoutMs / 1000} 秒内没有登记进作业`)), assignTimeoutMs)
            timer.unref?.()
            registering.set(key, (registering.get(key) ?? 0) + 1)
            settleRegistration = (error) => {
                if (settled) return
                clearTimeout(timer)
                pending.delete(req)
                registering.set(key, registering.get(key) - 1)
                if (registering.get(key) <= 0) registering.delete(key)
                settled = true
                if (error === null) resolve()
                else reject(error)
            }
            pending.set(req, settleRegistration)
            if (helper?.alive !== true || child.pid === undefined) settleRegistration(new Error(child.pid === undefined ? '进程没有起来' : '内存上限助手不在'))
            else helper.child.stdin.write(`${req} ${key} ${child.pid} ${limitMB}${killOnClose ? ' 1' : ''}\n`)
        })
        assigned.catch((error) => {
            child.kill()
            if (!exitedEarly) {
                report(`${category}/memory-limit-failed`, {
                    sessionId,
                    text: `会话 ${sessionId} 的 ${label} 进程没能放进内存上限的作业（${describeError(error)}），已经结束这个进程，这一轮不跑`,
                    data: { subject: sessionId },
                })
            }
        })
        child.on('exit', () => {
            if (!settled) {
                exitedEarly = true
                settleRegistration(new Error('进程在登记进作业之前就退出了'))
            }
        })
        // 交给 SDK 的标准输入先压着，登记进作业以后才接到进程上：第一条输入到之前进程不开工具进程，
        // 命令行、python 这些就一定开在作业里（只有它启动时自己跑的 git 之类短命令可能落在空档里）。
        const stdin = new PassThrough()
        child.stdin.on('error', () => {})
        assigned.then(() => stdin.pipe(child.stdin), () => stdin.resume())
        const gated = {
            stdin,
            stdout: child.stdout,
            pid: child.pid,
            get killed() { return child.killed },
            get exitCode() { return child.exitCode },
            get signalCode() { return child.signalCode },
            kill: signal => child.kill(signal),
            on: (event, listener) => { child.on(event, listener); return gated },
            once: (event, listener) => { child.once(event, listener); return gated },
            off: (event, listener) => { child.off(event, listener); return gated },
        }
        return gated
    }

    /**
     * 结束这个会话的整个作业（作业里的进程全部结束）。
     * @returns 交回是否真的结束了一个作业：这个会话没有作业、助手不在、或者等不到回话时为 `false`，调用方自己再结束它起的进程。
     */
    function end(sessionId, { waitForExit = false } = {}) {
        const key = sessionKeys.get(sessionId)
        if (key === undefined) return Promise.resolve(waitForExit)
        if (helper?.alive !== true) return Promise.resolve(false)
        return new Promise((resolve) => {
            const req = ++nextReq
            const settle = (error) => {
                clearTimeout(timer)
                pending.delete(req)
                resolve(error === null)
            }
            const timer = setTimeout(() => settle(new Error('timeout')), assignTimeoutMs)
            timer.unref?.()
            pending.set(req, settle)
            helper.child.stdin.write(`end ${req} ${key}${waitForExit ? ' drain' : ''}\n`)
        })
    }

    /**
     * 系统现在的内存（只在 Windows 上，经常驻助手查）：`{ commitFreeMB, commitLimitMB, physFreeMB }`。提交量余量是提交上限减已提交，
     * 它满了子进程就起不来；可用物理内存紧时系统还能换页，只作参考。不是 Windows、助手起不来、查不到或等不到回话时交回 `null`，
     * 调用方自己退回别的办法。
     */
    async function memory() {
        if (platform !== 'win32') return null
        try {
            await ensureHelper()
        } catch {
            return null
        }
        if (helper?.alive !== true) return null
        return new Promise((resolve) => {
            const req = ++nextReq
            const settle = (message) => {
                clearTimeout(timer)
                asked.delete(req)
                const ok = message?.ok === true && [message.commitFreeMB, message.commitLimitMB, message.physFreeMB].every(Number.isFinite)
                resolve(ok ? { commitFreeMB: message.commitFreeMB, commitLimitMB: message.commitLimitMB, physFreeMB: message.physFreeMB } : null)
            }
            const timer = setTimeout(() => settle(null), assignTimeoutMs)
            timer.unref?.()
            asked.set(req, settle)
            helper.child.stdin.write(`memory ${req}\n`)
        })
    }

    return {
        end,
        memory,
        /**
         * 给要设上限的会话准备起进程的函数（交给 Agent SDK 的 `spawnClaudeCodeProcess`）。不是 Windows 时报一次、返回 `undefined`
         * （照常开进程）；助手起不来时抛错（进程不开）。
         */
        async prepare(sessionId, limitMB, { stderr, killOnClose = false } = {}) {
            if (platform !== 'win32') {
                if (!unsupportedReported) {
                    unsupportedReported = true
                    report(`${category}/memory-limit-unsupported`, { text: `会话的进程内存上限只在 Windows 上做；这里是 ${platform}，声明了上限的会话照常开进程，没有上限` })
                }
                return undefined
            }
            await ensureHelper()
            return options => limitedSpawn(sessionId, limitMB, options, stderr, killOnClose)
        },
        close() {
            closing = true
            helper?.child.stdin.end()
            helper = null
        },
    }
}
