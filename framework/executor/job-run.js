/**
 * 原生会话跑命令用的内存上限包装程序：一个很小的 exe（`galatea-job-run.exe`），profile 把 `pwshPath` 指向它。
 *
 * - 每条原生命令都是 `[pwshPath, '-NoLogo', …]` 起的，上游把每个进程放进只设了“关闭即杀”的作业对象，没有给插件的口子。
 *   唯一能插手的是 `pwshPath`：指向这个包装程序以后，它按环境变量 `DSH_MEMORY_LIMIT_MB` 决定这一条命令要不要套内存上限。
 * - 没有上限（或不是正整数）就直接启动真的 pwsh，原样转交参数和退出码；有上限就新建一个嵌套作业（Windows 8 以后支持嵌套作业，
 *   包装程序自己已经在上游的作业里），把真的 pwsh 放进去，整棵进程树共用这个上限，到线时经完成端口收到通知、停掉整组，
 *   在标准错误写一行说明。
 * - 上限没套上时不硬跑：写一行“内存上限没套上（错误码）”，照样跑这条命令，退出码照实交回——不能因为包装程序的问题让所有命令都跑不了。
 *
 * 参数原样转交：取 `Environment.CommandLine`，去掉第一个记号（自己的路径，可能带引号），剩下的部分一个字符都不改，
 * 拼在带引号的真 pwsh 路径后面交给 `CreateProcess`。不重新拼 args 数组（会丢引号）。
 *
 * @module @loveandbeepbrother/dsh-galatea/executor/job-run
 */

import { describeError } from './errors.js'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const EXE_NAME = 'galatea-job-run.exe'
const CS_NAME = 'galatea-job-run.cs'
const TARGET_NAME = 'galatea-job-run.target'

/** 包装程序的 C# 源码。不引第三方程序集，只用 .NET Framework 4 自带的和 P/Invoke。 */
export const JOB_RUN_SOURCE = String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class GalateaJobRun {
    const int STD_INPUT_HANDLE = -10;
    const int STD_OUTPUT_HANDLE = -11;
    const int STD_ERROR_HANDLE = -12;
    const uint STARTF_USESTDHANDLES = 0x100;
    const uint CREATE_SUSPENDED = 0x4;
    const uint INFINITE = 0xFFFFFFFF;
    const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x200;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectExtendedLimitInformation = 9;
    const int JobObjectAssociateCompletionPortInformation = 7;
    const uint JOB_OBJECT_MSG_JOB_MEMORY_LIMIT = 10;

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, UIntPtr key, uint threads);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint bytes, out UIntPtr key, out IntPtr overlapped, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string applicationName, string commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory, ref STARTUPINFO startupInfo, out PROCESS_INFORMATION processInformation);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
        public IntPtr CompletionKey;
        public IntPtr CompletionPort;
    }

    sealed class RunState {
        public bool Stop;
        public bool LimitHit;
        public int LimitMB;
        public string Termination = "none";
        public int TerminationError;
        public int MonitorError;
    }

    static string JsonString(string value) {
        if (value == null) return "null";
        StringBuilder result = new StringBuilder("\"");
        for (int i = 0; i < value.Length; i++) {
            char c = value[i];
            if (c == '"') result.Append("\\\"");
            else if (c == '\\') result.Append("\\\\");
            else if (c < 0x20) result.Append("\\u00" + ((int)c).ToString("X2"));
            else result.Append(c);
        }
        result.Append('"');
        return result.ToString();
    }

    static void Error(string text) {
        try {
            byte[] bytes = Encoding.UTF8.GetBytes(text + "\r\n");
            IntPtr handle = GetStdHandle(STD_ERROR_HANDLE);
            if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return;
            using (FileStream stream = new FileStream(new SafeFileHandle(handle, false), FileAccess.Write)) {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush();
            }
        } catch { }
    }

    static string EventJson(string runId, string kind, int? limitMB, int? errorCode, int? pid, long startedAt, string terminated, string command) {
        // terminated 只在 limit-hit 里有（核心按 kind 校验，别的 kind 带了算坏事件）。
        string terminatedField = kind == "limit-hit" ? ",\"terminated\":" + (terminated ?? "null") : "";
        return "{\"runId\":" + JsonString(runId)
            + ",\"kind\":" + JsonString(kind)
            + ",\"limitMB\":" + (limitMB.HasValue ? limitMB.Value.ToString() : "null")
            + ",\"errorCode\":" + (errorCode.HasValue ? errorCode.Value.ToString() : "null")
            + ",\"pid\":" + (pid.HasValue ? pid.Value.ToString() : "null")
            + ",\"startedAt\":" + startedAt.ToString()
            + terminatedField
            + ",\"command\":" + JsonString(command) + "}";
    }

    static void Report(string human, string token, string runId, string kind, int? limitMB, int? errorCode, int? pid, long startedAt, string terminated, string command) {
        Error(human);
        if (!string.IsNullOrEmpty(token)) Error("[galatea-job-run#" + token + "] " + EventJson(runId, kind, limitMB, errorCode, pid, startedAt, terminated, command));
    }

    static void Watch(IntPtr port, IntPtr job, RunState state, ManualResetEvent terminationFailed, ManualResetEvent limitSeen) {
        uint message; UIntPtr key; IntPtr overlapped;
        while (true) {
            bool received = GetQueuedCompletionStatus(port, out message, out key, out overlapped, 200);
            int error = received ? 0 : Marshal.GetLastWin32Error();
            if (!received && error == 258) {
                lock (state) { if (state.Stop) return; }
                continue;
            }
            if (!received) { lock (state) { state.MonitorError = error; } return; }
            if (message != JOB_OBJECT_MSG_JOB_MEMORY_LIMIT) continue;
            lock (state) { state.LimitHit = true; state.Termination = "terminating"; }
            limitSeen.Set();
#if GALATEA_JOB_RUN_TEST
            string testTerminate = Environment.GetEnvironmentVariable("DSH_JOB_RUN_TEST_TERMINATE");
            if (testTerminate == "hang") Thread.Sleep(Timeout.Infinite);
            bool terminated = testTerminate == "fail" ? false : TerminateJobObject(job, 1);
            int terminateError = testTerminate == "fail" ? 5 : (terminated ? 0 : Marshal.GetLastWin32Error());
#else
            bool terminated = TerminateJobObject(job, 1);
            int terminateError = terminated ? 0 : Marshal.GetLastWin32Error();
#endif
            lock (state) { state.Termination = terminated ? "terminated" : "failed"; state.TerminationError = terminateError; }
            if (!terminated) terminationFailed.Set();
            return;
        }
    }

    // 建作业、设提交内存上限、挂完成端口；哪一步没成就交回失败和错误码，调用方不带上限照常跑。
    static bool SetupGuard(int limitMB, ref IntPtr job, ref IntPtr port, ref int error) {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) { error = Marshal.GetLastWin32Error(); return false; }
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        limit.JobMemoryLimit = new UIntPtr((ulong)limitMB * 1048576UL);
        int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            Marshal.StructureToPtr(limit, buffer, false);
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)size)) { error = Marshal.GetLastWin32Error(); return false; }
        } finally {
            Marshal.FreeHGlobal(buffer);
        }
        port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
        if (port == IntPtr.Zero) { error = Marshal.GetLastWin32Error(); return false; }
        JOBOBJECT_ASSOCIATE_COMPLETION_PORT associate = new JOBOBJECT_ASSOCIATE_COMPLETION_PORT();
        associate.CompletionKey = IntPtr.Zero;
        associate.CompletionPort = port;
        int asize = Marshal.SizeOf(typeof(JOBOBJECT_ASSOCIATE_COMPLETION_PORT));
        IntPtr abuffer = Marshal.AllocHGlobal(asize);
        try {
            Marshal.StructureToPtr(associate, abuffer, false);
            if (!SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, abuffer, (uint)asize)) { error = Marshal.GetLastWin32Error(); return false; }
        } finally {
            Marshal.FreeHGlobal(abuffer);
        }
        return true;
    }

    static int Run(string target, string rest, int limitMB, string token, string runId, long startedAt) {
        string command = rest.TrimStart();
        if (command.Length > 2000) command = command.Substring(0, 2000);
        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        si.dwFlags = (int)STARTF_USESTDHANDLES;
        si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        PROCESS_INFORMATION pi;
        string commandLine = "\"" + target + "\"" + rest;
        uint flags = limitMB > 0 ? CREATE_SUSPENDED : 0;
        if (!CreateProcess(null, commandLine, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref si, out pi)) {
            int err = Marshal.GetLastWin32Error();
            Report("[galatea-job-run] 起不动真的 pwsh（错误码 " + err + "）", token, runId, "spawn-failed", null, err, null, startedAt, null, command);
            return err == 0 ? 1 : err;
        }
        IntPtr job = IntPtr.Zero;
        IntPtr port = IntPtr.Zero;
        bool guardReady = false;
        int guardError = 0;
        RunState state = new RunState();
        ManualResetEvent terminationFailed = new ManualResetEvent(false);
        ManualResetEvent limitSeen = new ManualResetEvent(false);
        bool limitReported = false;
        Thread watcher = null;
        if (limitMB > 0) {
            guardReady = SetupGuard(limitMB, ref job, ref port, ref guardError);
            if (guardReady && !AssignProcessToJobObject(job, pi.hProcess)) { guardError = Marshal.GetLastWin32Error(); guardReady = false; }
            if (!guardReady) {
                Report("[galatea-job-run] 内存上限没套上（错误码 " + guardError + "），这条命令不带上限跑", token, runId, "guard-missing", null, guardError, pi.dwProcessId, startedAt, null, command);
            } else {
                state.LimitMB = limitMB;
                watcher = new Thread(() => Watch(port, job, state, terminationFailed, limitSeen));
                watcher.IsBackground = true;
                watcher.Start();
            }
            ResumeThread(pi.hThread);
        }
        WaitHandle processWait = new EventWaitHandle(false, EventResetMode.ManualReset);
        processWait.SafeWaitHandle = new SafeWaitHandle(pi.hProcess, false);
        WaitHandle[] waits = new WaitHandle[] { processWait, terminationFailed, limitSeen };
        if (guardReady) {
            int firstWait = WaitHandle.WaitAny(waits);
            if (firstWait == 1) {
                lock (state) { limitReported = state.LimitHit; }
                if (limitReported) Report("[galatea-job-run] 内存超过 " + limitMB + " MB，上限终止失败（错误码 " + state.TerminationError + "）" + Hint(), token, runId, "limit-hit", limitMB, state.TerminationError, pi.dwProcessId, startedAt, "false", command);
                WaitForSingleObject(pi.hProcess, INFINITE);
            } else if (firstWait == 2) {
                int afterLimit = WaitHandle.WaitAny(new WaitHandle[] { processWait, terminationFailed }, 5000);
                if (afterLimit == WaitHandle.WaitTimeout) {
                    lock (state) { limitReported = state.LimitHit; }
                    if (limitReported) Report("[galatea-job-run] 内存超过 " + limitMB + " MB，停没停掉不知道" + Hint(), token, runId, "limit-hit", limitMB, null, pi.dwProcessId, startedAt, "null", command);
                    Report("[galatea-job-run] 监测线程没按时结束，超限事件可能漏了", token, runId, "monitor-incomplete", limitMB, null, pi.dwProcessId, startedAt, null, command);
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                    if (job != IntPtr.Zero) CloseHandle(job);
                    if (port != IntPtr.Zero) CloseHandle(port);
                    return 1;
                }
                if (afterLimit == 1) {
                    lock (state) { limitReported = state.LimitHit; }
                    if (limitReported) Report("[galatea-job-run] 内存超过 " + limitMB + " MB，上限终止失败（错误码 " + state.TerminationError + "）" + Hint(), token, runId, "limit-hit", limitMB, state.TerminationError, pi.dwProcessId, startedAt, "false", command);
                    WaitForSingleObject(pi.hProcess, INFINITE);
                }
            }
        }
        uint exitCode;
        WaitForSingleObject(pi.hProcess, INFINITE);
        if (guardReady) {
            lock (state) { state.Stop = true; }
            bool joined = watcher.Join(2000);
            if (joined) {
                uint pending; UIntPtr pendingKey; IntPtr pendingOverlapped;
                while (GetQueuedCompletionStatus(port, out pending, out pendingKey, out pendingOverlapped, 0)) {
                    if (pending == JOB_OBJECT_MSG_JOB_MEMORY_LIMIT) {
                        bool shouldTerminate;
                        lock (state) { shouldTerminate = !state.LimitHit; state.LimitHit = true; state.Termination = shouldTerminate ? "terminating" : state.Termination; }
                        if (shouldTerminate) {
                            bool stopped = TerminateJobObject(job, 1);
                            int err = stopped ? 0 : Marshal.GetLastWin32Error();
                            lock (state) { state.Termination = stopped ? "terminated" : "failed"; state.TerminationError = err; }
                        }
                    }
                }
            }
            bool hit; string termination; int terminationError; int monitorError;
            lock (state) { hit = state.LimitHit; termination = state.Termination; terminationError = state.TerminationError; monitorError = state.MonitorError; }
            if (hit && !limitReported) {
                string terminated = termination == "terminated" ? "true" : termination == "failed" ? "false" : "null";
                string human = terminated == "true" ? "已经全部停掉" : terminated == "false" ? "没停掉（错误码 " + terminationError + "）" : "停没停掉不知道";
                Report("[galatea-job-run] 内存超过 " + limitMB + " MB，" + human + Hint(), token, runId, "limit-hit", limitMB, termination == "failed" ? (int?)terminationError : null, pi.dwProcessId, startedAt, terminated, command);
            }
            if (!joined || monitorError != 0) Report("[galatea-job-run] 监测线程没按时结束，超限事件可能漏了", token, runId, "monitor-incomplete", limitMB, monitorError == 0 ? null : (int?)monitorError, pi.dwProcessId, startedAt, null, command);
        }
        GetExitCodeProcess(pi.hProcess, out exitCode);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return state.LimitHit ? 1 : (int)exitCode;
    }

    static string Hint() {
        string hint = Environment.GetEnvironmentVariable("DSH_JOB_RUN_HINT");
        return string.IsNullOrEmpty(hint) ? "" : hint;
    }

    // 去掉自己的路径（第一个记号，可能带引号），剩下的参数一个字符都不改。
    static string RestArgs() {
        string line = Environment.CommandLine;
        int i = 0;
        int n = line.Length;
        while (i < n && (line[i] == ' ' || line[i] == '\t')) i++;
        if (i < n && line[i] == '"') {
            i++;
            while (i < n && line[i] != '"') i++;
            if (i < n) i++;
        } else {
            while (i < n && line[i] != ' ' && line[i] != '\t') i++;
        }
        return line.Substring(i);
    }

    public static int Main() {
        string runId = Guid.NewGuid().ToString("N");
        long startedAt = (long)(DateTime.UtcNow - new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc)).TotalMilliseconds;
        string token = Environment.GetEnvironmentVariable("DSH_JOB_RUN_TOKEN");
        string command = RestArgs().TrimStart();
        if (command.Length > 2000) command = command.Substring(0, 2000);
        int limitMB = 0;
        string raw = Environment.GetEnvironmentVariable("DSH_MEMORY_LIMIT_MB");
        int parsed;
        if (!string.IsNullOrEmpty(raw) && int.TryParse(raw, out parsed) && parsed > 0) limitMB = parsed;
        string target;
        try {
            string[] lines = File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "galatea-job-run.target"));
            if (lines.Length == 0 || lines[0] == null || lines[0].Length == 0) throw new IOException("empty target");
            target = lines[0];
        } catch {
            Report("[galatea-job-run] 找不到真的 pwsh 路径：同目录的 galatea-job-run.target 读不到或第一行是空的", token, runId, "spawn-failed", null, null, null, startedAt, null, command);
            return 9009;
        }
        return Run(target, RestArgs(), limitMB, token, runId, startedAt);
    }
}
`

/** 源码的 sha256，`galatea-job-run.target` 第二行写它。 */
function sourceHash(defines = []) {
    return createHash('sha256').update(JOB_RUN_SOURCE + [...defines].sort().join(';')).digest('hex')
}

/** `dir` 下各文件的路径。 */
function pathsOf(dir) {
    return {
        cs: join(dir, CS_NAME),
        exe: join(dir, EXE_NAME),
        target: join(dir, TARGET_NAME),
    }
}

/** 读 `dir` 下已有的 `.target`：`{ target, hash }`；读不到或格式不对是 `null`。 */
function currentTarget(dir) {
    try {
        const lines = readFileSync(pathsOf(dir).target, 'utf8').split(/\r?\n/)
        return { target: lines[0] ?? '', hash: lines[1] ?? '' }
    } catch {
        return null
    }
}

/**
 * 这个目录的包装程序现在是不是可用的：exe 和 `.target` 都在、`.target` 第二行的哈希和当前源码一致。
 * @param param.dir - 放 exe 的目录。
 * @returns `{ ready: true, exe, target }` 或 `{ ready: false, reason }`。
 */
export function jobRunStatus({ dir }) {
    const { exe, target: targetFile } = pathsOf(dir)
    let existing
    try {
        existing = currentTarget(dir)
    } catch {
        existing = null
    }
    if (existing === null) return { ready: false, reason: `没有 ${TARGET_NAME}（还没编译过）` }
    if (existing.hash !== sourceHash()) return { ready: false, reason: '源码变了，还没重编' }
    if (existing.target === '') return { ready: false, reason: `${TARGET_NAME} 第一行是空的` }
    try {
        if (!statSync(exe).isFile()) return { ready: false, reason: `没有 ${EXE_NAME}` }
    } catch {
        return { ready: false, reason: `没有 ${EXE_NAME}` }
    }
    return { ready: true, exe, target: existing.target }
}

/** 用 `csc` 编译源码；失败时抛出带编译器输出的错。 */
function compile(csc, dir, defines = []) {
    const { cs, exe } = pathsOf(dir)
    const args = ['/nologo', '/target:exe', '/optimize', `/out:${exe}`]
    if (defines.length > 0) args.push(`/define:${defines.join(';')}`)
    args.push(cs)
    return new Promise((resolve, reject) => {
        execFile(csc, args, { windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
            if (error !== null) {
                const output = `${stderr ?? ''}\n${stdout ?? ''}`.trim()
                reject(new Error(`编译 ${EXE_NAME} 失败：${output === '' ? (describeError(error)) : output}`))
                return
            }
            resolve()
        })
    })
}

/**
 * 编译（或复用）包装程序：`.cs` 写进 `dir`，用 `csc` 编译成 `galatea-job-run.exe`，旁边写 `.target`
 * （第一行是真的 pwsh 路径，第二行是源码的 sha256）。exe 和 `.target` 都在、路径和哈希都对得上就不重编。
 * @param param.dir - 放 exe 的目录。
 * @param param.target - 真的 pwsh 的完整路径。
 * @param param.csc - 编译器路径，默认 .NET Framework 4 的 `csc.exe`。
 * @returns `{ exe, built: true | false }`；编译失败抛错（带编译器输出）。
 */
export async function ensureJobRun({ dir, target, csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', defines = [] }) {
    if (typeof dir !== 'string' || dir === '') throw new TypeError('ensureJobRun 要一个非空的 dir')
    if (typeof target !== 'string' || target === '') throw new TypeError('ensureJobRun 要一个非空的 target（真的 pwsh 路径）')
    mkdirSync(dir, { recursive: true })
    const { cs, exe, target: targetFile } = pathsOf(dir)
    const hash = sourceHash(defines)
    const existing = currentTarget(dir)
    let exeExists = false
    try {
        exeExists = statSync(exe).isFile()
    } catch {
        exeExists = false
    }
    if (existing !== null && existing.target === target && existing.hash === hash && exeExists) {
        return { exe, built: false }
    }
    writeFileSync(cs, JOB_RUN_SOURCE, 'utf8')
    await compile(csc, dir, defines)
    writeFileSync(targetFile, `${target}\n${hash}\n`, 'utf8')
    return { exe, built: true }
}
