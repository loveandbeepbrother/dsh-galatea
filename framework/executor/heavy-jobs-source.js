// 与 GalateaMemJobs 共用 Win32 作业原语。账本、系统采样和决策始终在取得互斥体的线程内完成。
export const HEAVY_JOB_SOURCE = String.raw`
public static partial class GalateaMemJobs {
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationJobObject(IntPtr job, int infoClass, out JobMemory memory, uint length, IntPtr returned);
    [DllImport("psapi.dll", SetLastError = true)] static extern bool GetProcessMemoryInfo(IntPtr process, out ProcessMemory memory, uint length);
    [StructLayout(LayoutKind.Sequential)] struct JobMemory { public ulong Current, Peak; }
    [StructLayout(LayoutKind.Sequential)] struct ProcessMemory {
        public uint Size, PageFaults;
        public UIntPtr PeakWorkingSet, WorkingSet, PeakPaged, Paged, PeakNonPaged, NonPaged, Pagefile, PeakPagefile;
    }
    public class Identity { public int pid { get; set; } public string created { get; set; } }
    public class Reservation {
        public string id { get; set; } public string name { get; set; } public string subject { get; set; } public long declaredMB { get; set; }
        public Identity helper { get; set; } public List<Identity> processes { get; set; }
        public long admittedAt { get; set; } public long? commitMB { get; set; } public long? commitPeakMB { get; set; }
        public long? workingSetMB { get; set; } public long? workingSetPeakMB { get; set; }
        public bool unverified { get; set; }
    }
    public class Usage {
        public string id { get; set; } public string name { get; set; } public string subject { get; set; } public long declaredMB { get; set; }
        public long? commitPeakMB { get; set; } public long? workingSetPeakMB { get; set; }
        public string outcome { get; set; } public string reason { get; set; } public long? exitCode { get; set; }
        public long durationMs { get; set; } public long at { get; set; }
    }
    public class StopOrder { public string id { get; set; } public string reason { get; set; } }
    public class HeavyRequest {
        public string op { get; set; } public long req { get; set; } public string directory { get; set; }
        public string id { get; set; } public string name { get; set; } public string subject { get; set; } public int pid { get; set; }
        public long? mb { get; set; } public long? defaultMB { get; set; } public long? exitCode { get; set; }
        public string reason { get; set; }
    }
    class HeavyJob {
        public Reservation Row; public IntPtr Handle; public long Key; public string Directory;
        public readonly object QueryLock = new object();
        public NamedPipeServerStream CommitPipe;
        public long? ExitCode; public string Reason; public bool Finishing, OverLimit, Terminated, Exited;
    }
    static readonly Dictionary<long, HeavyJob> HeavyJobs = new Dictionary<long, HeavyJob>();
    static readonly Mutex HeavyMutex = new Mutex(false, @"Local\dsh-heavy-work");
    static readonly BlockingCollection<string> HeavyOutput = new BlockingCollection<string>();
    static volatile string heavyDirectory;
    static long heavyKey;
    static bool heavyClosing;
    static long NowMs() { return (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000L; }
    static void UnderHeavyLock(Action action, string requestedDirectory = null) {
        bool abandoned = false;
        try { HeavyMutex.WaitOne(); } catch (AbandonedMutexException) { abandoned = true; }
        try {
            string directory = requestedDirectory ?? heavyDirectory;
            if (abandoned && directory != null) ReconcileStop(directory, ReadRows(directory));
            action();
        } finally { HeavyMutex.ReleaseMutex(); }
    }
    static JavaScriptSerializer HeavyJson() { return new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue }; }
    // 读取方卡住时输出管道可能堵塞；写回话不占用互斥体。
    static void SendHeavy(object value) { HeavyOutput.Add(HeavyJson().Serialize(value)); }
    static string RowPath(string dir, string id) { return Path.Combine(dir, "run-" + id + ".json"); }
    static string StopPath(string dir) { return Path.Combine(dir, "stop.json"); }
    static string UsagePath(string dir) { return Path.Combine(dir, "usage.jsonl"); }
    static string CommitPipeName(string id) { return "dsh-heavy-work-commit-" + id; }
    static void Publish(string path, object value) {
        string tmp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            File.WriteAllText(tmp, HeavyJson().Serialize(value), new UTF8Encoding(false));
            if (File.Exists(path)) File.Replace(tmp, path, null); else File.Move(tmp, path);
        } finally { File.Delete(tmp); }
    }
    static T ReadHeavy<T>(string path) { return HeavyJson().Deserialize<T>(File.ReadAllText(path)); }
    static StopOrder ReadStop(string dir) { return File.Exists(StopPath(dir)) ? ReadHeavy<StopOrder>(StopPath(dir)) : null; }
    // 只有明确查到死亡、身份不符或不存在才算 gone；访问被拒绝不算。
    public static bool CanReap(Reservation row, Func<Identity, bool> gone) {
        return gone(row.helper) && row.processes.All(gone);
    }
    static Identity ProcessIdentity(IntPtr process, int pid) {
        long created, exited, kernel, user;
        return new Identity { pid = pid, created = GetProcessTimes(process, out created, out exited, out kernel, out user) ? created.ToString() : null };
    }
    static bool ProcessGone(Identity identity) {
        IntPtr process = OpenProcess(0x1000 | 0x100000, false, identity.pid);
        if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87;
        try {
            if (WaitForSingleObject(process, 0) == 0) return true;
            string created = ProcessIdentity(process, identity.pid).created;
            return identity.created != null && created != null && identity.created != created;
        } finally { CloseHandle(process); }
    }
    static int[] ProcessIds(IntPtr job) {
        for (int capacity = 16; ; capacity *= 2) {
            int size = 8 + capacity * IntPtr.Size;
            IntPtr buf = Marshal.AllocHGlobal(size);
            try {
                if (QueryInformationJobObject(job, 3, buf, (uint)size, IntPtr.Zero)) {
                    int[] pids = new int[Marshal.ReadInt32(buf, 4)];
                    for (int i = 0; i < pids.Length; i++) pids[i] = (int)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64();
                    return pids;
                }
                if (Marshal.GetLastWin32Error() != 234 || capacity >= 65536) return null;
            } finally { Marshal.FreeHGlobal(buf); }
        }
    }
    static long? ReadCommit(IntPtr job) {
        JobMemory value;
        // 第 28 类返回当前作业提交量；读取失败时不借用上次采样或峰值。
        if (NtQueryInformationJobObject(job, 28, out value, (uint)Marshal.SizeOf(typeof(JobMemory)), IntPtr.Zero) < 0) return null;
        return (long)(value.Current / 1048576UL);
    }
    static void StartCommitServer(HeavyJob job) {
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        using (var user = WindowsIdentity.GetCurrent()) acl.AddAccessRule(new PipeAccessRule(user.User, PipeAccessRights.FullControl, AccessControlType.Allow));
        var pipe = new NamedPipeServerStream(CommitPipeName(job.Row.id), PipeDirection.Out, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 0, 64, acl);
        job.CommitPipe = pipe;
        var reader = new Thread(() => {
            while (true) {
                try {
                    pipe.WaitForConnection();
                    long value;
                    // 查询线程不拿账本锁，避免与正在等它回话的放行方互等。
                    lock (job.QueryLock) value = job.Handle == IntPtr.Zero ? -1 : ReadCommit(job.Handle) ?? -1;
                    byte[] bytes = BitConverter.GetBytes(value);
                    pipe.Write(bytes, 0, bytes.Length);
                    pipe.WaitForPipeDrain();
                } catch (ObjectDisposedException) { return; }
                catch (IOException) { }
                catch (InvalidOperationException) { return; }
                if (pipe.IsConnected) try { pipe.Disconnect(); } catch (InvalidOperationException) { return; } catch (IOException) { return; }
            }
        });
        reader.IsBackground = true;
        reader.Start();
    }
    static void CloseHeavyJob(HeavyJob job) {
        if (job.CommitPipe != null) job.CommitPipe.Dispose();
        lock (job.QueryLock) {
            CloseHandle(job.Handle);
            job.Handle = IntPtr.Zero;
        }
    }
    static long? ReadOwnerCommit(Reservation row) {
        try {
            using (var client = new NamedPipeClientStream(".", CommitPipeName(row.id), PipeDirection.In, PipeOptions.Asynchronous)) {
                client.Connect(200);
                var buf = new byte[8];
                var read = client.ReadAsync(buf, 0, buf.Length);
                if (!read.Wait(200) || read.Result != buf.Length) return null;
                long value = BitConverter.ToInt64(buf, 0);
                return value < 0 ? (long?)null : value;
            }
        } catch (IOException) { return null; }
        catch (TimeoutException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (AggregateException) { return null; }
    }
    static void Sample(HeavyJob job) {
        var row = job.Row;
        row.commitMB = ReadCommit(job.Handle);
        long peak = PeakMB(job.Handle);
        if (peak >= 0) row.commitPeakMB = peak;
        int[] pids = ProcessIds(job.Handle);
        if (pids == null) { row.workingSetMB = null; return; }
        var identities = new List<Identity>();
        ulong total = 0;
        bool measured = true;
        foreach (int pid in pids) {
            IntPtr handle = OpenProcess(0x1000, false, pid);
            if (handle == IntPtr.Zero) {
                identities.Add(row.processes.Find(p => p.pid == pid) ?? new Identity { pid = pid });
                measured = false;
                continue;
            }
            try {
                identities.Add(ProcessIdentity(handle, pid));
                ProcessMemory info;
                if (GetProcessMemoryInfo(handle, out info, (uint)Marshal.SizeOf(typeof(ProcessMemory)))) total += info.WorkingSet.ToUInt64();
                else measured = false;
            } finally { CloseHandle(handle); }
        }
        row.processes = identities;
        row.workingSetMB = measured ? (long?)(total / 1048576UL) : null;
        if (pids.Length > 0 && row.workingSetMB.HasValue)
            row.workingSetPeakMB = Math.Max(row.workingSetPeakMB ?? 0, row.workingSetMB.Value);
    }
    static Usage UsageOf(Reservation row, string outcome, string reason, long? exitCode) {
        long now = NowMs();
        return new Usage { id = row.id, name = row.name, subject = row.subject, declaredMB = row.declaredMB, commitPeakMB = row.commitPeakMB,
            workingSetPeakMB = row.workingSetPeakMB, outcome = outcome, reason = reason, exitCode = exitCode, durationMs = now - row.admittedAt, at = now };
    }
    static IEnumerable<Usage> History(string dir) {
        string path = UsagePath(dir);
        if (!File.Exists(path)) yield break;
        foreach (string line in File.ReadLines(path)) {
            Usage usage;
            try { usage = HeavyJson().Deserialize<Usage>(line); }
            catch (ArgumentException) { continue; }
            catch (InvalidOperationException) { continue; }
            if (usage != null) yield return usage;
        }
    }
    static void AppendUsage(string dir, Usage usage) {
        string path = UsagePath(dir);
        using (var stream = new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read)) {
            // 异常退出留下的末尾半行不是一次运行。把它与下一行隔开。
            if (stream.Length > 0) {
                stream.Seek(-1, SeekOrigin.End);
                if (stream.ReadByte() != 10) stream.WriteByte(10);
            }
            var line = Encoding.UTF8.GetBytes(HeavyJson().Serialize(usage) + "\n");
            stream.Write(line, 0, line.Length);
            stream.Flush(true);
        }
    }
    static List<Reservation> ReadRows(string dir) {
        var rows = new List<Reservation>();
        foreach (string file in Directory.GetFiles(dir, "run-*.json")) {
            var row = ReadHeavy<Reservation>(file);
            bool ownerGone = ProcessGone(row.helper);
            if (ownerGone && CanReap(row, ProcessGone)) {
                if (!History(dir).Any(item => item.id == row.id)) AppendUsage(dir, UsageOf(row, "unknown", "助手退出，按进程身份确认已清理", null));
                File.Delete(file);
                continue;
            }
            row.unverified = ownerGone;
            var local = HeavyJobs.Values.FirstOrDefault(job => job.Row.id == row.id);
            row.commitMB = ownerGone ? null : local != null ? ReadCommit(local.Handle) : ReadOwnerCommit(row);
            rows.Add(row);
        }
        return rows;
    }
    public static long Estimate(IEnumerable<Usage> history, string name, long baseline) {
        var entries = history.Where(row => row.name == name).Reverse().ToArray();
        var normal = entries.Where(row => row.outcome == "normal").Take(5);
        foreach (var row in normal) baseline = Math.Max(baseline, (long)Math.Ceiling((row.commitPeakMB ?? 0) * 1.2));
        foreach (var row in entries.TakeWhile(row => row.outcome != "normal").Where(row => row.outcome == "limit"))
            baseline = Math.Max(baseline, (long)Math.Ceiling(row.declaredMB * 1.5));
        return baseline;
    }
    public static long CommitShortfall(long free, long limit, IEnumerable<Reservation> rows, long need) {
        return Math.Max(0, (limit + 4) / 5 + need + rows.Sum(row => Math.Max(0, row.declaredMB - (row.commitMB ?? 0))) - free);
    }
    public static long PhysicalShortfall(long free, IEnumerable<Reservation> rows, long need) {
        return Math.Max(0, 2000 + need + rows.Sum(row => row.declaredMB) - free);
    }
    public static Reservation StopCandidate(IEnumerable<Reservation> rows, bool commit, long deficit) {
        Func<Reservation, long> reclaim = row => (commit ? row.commitMB : row.workingSetMB) ?? 0;
        var choices = rows.ToArray();
        var sufficient = choices.Where(row => reclaim(row) >= deficit).OrderByDescending(row => row.admittedAt).ThenBy(row => row.id).FirstOrDefault();
        return sufficient ?? choices.OrderByDescending(reclaim).ThenByDescending(row => row.admittedAt).ThenBy(row => row.id).FirstOrDefault();
    }
    static bool MemoryReading(out long free, out long limit, out long physical) {
        free = limit = physical = 0;
        PerfInfo info;
        if (!GetPerformanceInfo(out info, (uint)Marshal.SizeOf(typeof(PerfInfo)))) return false;
        ulong page = info.PageSize.ToUInt64();
        ulong total = info.CommitTotal.ToUInt64();
        ulong limitPages = info.CommitLimit.ToUInt64();
        limit = (long)(limitPages * page / 1048576UL);
        free = (long)((limitPages > total ? limitPages - total : 0UL) * page / 1048576UL);
        physical = (long)(info.PhysicalAvailable.ToUInt64() * page / 1048576UL);
        return limit > 0;
    }
    static StopOrder ReconcileStop(string directory, List<Reservation> rows) {
        var order = ReadStop(directory);
        if (order != null && !rows.Any(row => row.id == order.id)) { File.Delete(StopPath(directory)); return null; }
        return order;
    }
    static void Admit(HeavyRequest request) {
        if (heavyClosing || (heavyDirectory != null && heavyDirectory != request.directory)) throw new InvalidOperationException("助手的账本根不一致或正在关闭");
        heavyDirectory = request.directory;
        long earlyFree, earlyLimit, earlyPhysical;
        if (!MemoryReading(out earlyFree, out earlyLimit, out earlyPhysical)) throw new InvalidOperationException("查不到系统内存，未启动重活");
        var rows = ReadRows(heavyDirectory);
        var order = ReconcileStop(heavyDirectory, rows);
        long need = request.mb ?? Estimate(History(heavyDirectory), request.name, request.defaultMB.Value);
        long free, limit, physical;
        if (!MemoryReading(out free, out limit, out physical)) throw new InvalidOperationException("查不到系统内存，未启动重活");
        // 整机采样夹住跨作业读取；任一端余量变少均不放宽这次结果。
        long commit = Math.Max(CommitShortfall(earlyFree, earlyLimit, rows, need), CommitShortfall(free, limit, rows, need));
        long phys = PhysicalShortfall(Math.Min(earlyPhysical, physical), rows, need);
        if (order != null || commit > 0 || phys > 0) {
            SendHeavy(new { @event = "heavy-reply", req = request.req, admitted = false, needMB = need,
                commitShortMB = commit, physicalShortMB = phys, occupants = rows, stop = order });
            return;
        }
        IntPtr handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        HeavyJob job = null;
        bool owned = false;
        try {
            var limits = new ExtendedLimit();
            limits.Basic.LimitFlags = LimitJobMemory | 0x2000U;
            limits.JobMemoryLimit = new UIntPtr((ulong)need * 1048576UL);
            Set(handle, ExtendedLimitClass, limits);
            long key = --heavyKey;
            Set(handle, AssociatePortClass, new AssociatePort { CompletionKey = new IntPtr(key), CompletionPort = port });
            Identity launcher;
            IntPtr process = OpenProcess(0x1000 | 0x0100 | 0x0001, false, request.pid);
            if (process == IntPtr.Zero) throw new Win32Exception();
            try {
                launcher = ProcessIdentity(process, request.pid);
                if (!AssignProcessToJobObject(handle, process)) throw new Win32Exception();
            } finally { CloseHandle(process); }
            Identity self;
            using (var current = System.Diagnostics.Process.GetCurrentProcess()) self = ProcessIdentity(current.Handle, current.Id);
            var row = new Reservation { id = request.id, name = request.name, subject = request.subject, declaredMB = need,
                admittedAt = NowMs(), helper = self, processes = new List<Identity> { launcher } };
            job = new HeavyJob { Row = row, Handle = handle, Key = key, Directory = heavyDirectory };
            StartCommitServer(job);
            Sample(job);
            Publish(RowPath(heavyDirectory, row.id), row);
            HeavyJobs.Add(key, job);
            owned = true;
            SendHeavy(new { @event = "heavy-reply", req = request.req, admitted = true, needMB = need });
        } finally {
            if (!owned) {
                if (job != null) CloseHeavyJob(job); else CloseHandle(handle);
            }
        }
    }
    static void FinishIfEmpty(HeavyJob job) {
        if (!job.Finishing || ActiveCount(job.Handle) != 0) return;
        long peak = PeakMB(job.Handle);
        var usage = UsageOf(job.Row, job.OverLimit ? "limit" : job.Reason == null && job.ExitCode == 0 ? "normal" : "unknown", job.Reason, job.ExitCode);
        // 最终查询失败不把心跳峰值当作实际峰值。
        usage.commitPeakMB = peak < 0 ? (long?)null : peak;
        if (!job.Exited) { AppendUsage(job.Directory, usage); job.Exited = true; }
        File.Delete(RowPath(job.Directory, job.Row.id));
        var order = ReadStop(job.Directory);
        if (order != null && order.id == job.Row.id) File.Delete(StopPath(job.Directory));
        HeavyJobs.Remove(job.Key);
        CloseHeavyJob(job);
        SendHeavy(new { @event = "heavy-finished", id = job.Row.id, usage = usage });
    }
    static void TerminateHeavy(HeavyJob job, string reason) {
        job.Finishing = true;
        if (reason != null && job.Reason == null) {
            job.Reason = reason;
            SendHeavy(new { @event = "heavy-stopping", id = job.Row.id, reason = reason });
        }
        if (!job.Terminated && ActiveCount(job.Handle) != 0)
            job.Terminated = TerminateJobObject(job.Handle, job.OverLimit ? 0xC0000017U : 1U);
    }
    static void HeavyMessage(long key, uint message) {
        try { UnderHeavyLock(() => {
            HeavyJob job;
            if (!HeavyJobs.TryGetValue(key, out job) || message != MsgJobMemoryLimit) return;
            job.OverLimit = true;
            TerminateHeavy(job, "作业提交量超限");
        }); } catch (Exception error) { Console.Error.WriteLine(error.Message); }
    }
    public static void HeavyCommand(string line) {
        HeavyRequest request = HeavyJson().Deserialize<HeavyRequest>(line);
        try { UnderHeavyLock(() => {
            if (request.op == "admit") Admit(request);
            else if (request.op == "end") {
                var job = HeavyJobs.Values.FirstOrDefault(item => item.Row.id == request.id);
                if (job == null) {
                    SendHeavy(new { @event = "heavy-finished", id = request.id, notAssigned = true });
                    return;
                }
                job.ExitCode = request.exitCode;
                TerminateHeavy(job, request.reason);
                // 给完成端口留出交付可能已在途的超限通知的时间。
            }
        }, request.directory); } catch (Exception error) { SendHeavy(new { @event = "heavy-reply", req = request.req, error = error.Message }); }
    }
    static void HeavyTick() {
        if (heavyDirectory == null || HeavyJobs.Count == 0 || heavyClosing) return;
        var order = ReadStop(heavyDirectory);
        foreach (var job in HeavyJobs.Values.ToArray()) {
            if (order != null && order.id == job.Row.id) TerminateHeavy(job, order.reason);
            bool alreadyFinishing = job.Finishing;
            if (job.Finishing) TerminateHeavy(job, null);
            if (alreadyFinishing) FinishIfEmpty(job);
            if (!HeavyJobs.ContainsKey(job.Key)) continue;
            Sample(job);
            Publish(RowPath(job.Directory, job.Row.id), job.Row);
        }
        // 有停单时本轮只执行，不再发第二张。下一轮重新采样以后才作下一次决定。
        var rows = ReadRows(heavyDirectory);
        if (order != null) { ReconcileStop(heavyDirectory, rows); return; }
        long free, limit, physical;
        bool measured = MemoryReading(out free, out limit, out physical);
        long commitGap = measured ? (long)Math.Ceiling(limit * 0.15 - free) : 1;
        long physGap = measured ? 1536 - physical : 0;
        if (commitGap <= 0 && physGap <= 0) return;
        bool commit = commitGap > 0;
        var target = StopCandidate(rows.Where(row => !row.unverified), commit, commit ? commitGap : physGap);
        if (target == null) return;
        string reason = !measured ? "运行中查不到系统内存" : commit ? "系统提交量超过 85%" : "可用物理内存低于 1536 MB";
        Publish(StopPath(heavyDirectory), new StopOrder { id = target.id, reason = reason });
        var local = HeavyJobs.Values.FirstOrDefault(job => job.Row.id == target.id);
        if (local != null) TerminateHeavy(local, reason);
    }
    static void StartHeavyWatch() {
        var writer = new Thread(() => {
            try { foreach (string line in HeavyOutput.GetConsumingEnumerable()) Emit(line); }
            catch (IOException) { } // 主人断开不妨碍助手自行收尾。
        });
        writer.IsBackground = true;
        writer.Start();
        var timer = new Thread(() => {
            while (true) {
                Thread.Sleep(2000);
                if (heavyDirectory == null) continue;
                try { UnderHeavyLock(HeavyTick); }
                catch (Exception error) { Console.Error.WriteLine(error.Message); }
            }
        });
        timer.IsBackground = true;
        timer.Start();
    }
    public static void CloseHeavy() {
        if (heavyDirectory == null) return;
        for (int i = 0; i < 80; i++) {
            bool done = false;
            try { UnderHeavyLock(() => {
                heavyClosing = true;
                foreach (var job in HeavyJobs.Values.ToArray()) {
                    TerminateHeavy(job, "主人断开");
                    FinishIfEmpty(job);
                }
                done = HeavyJobs.Count == 0;
            }); } catch (Exception error) { Console.Error.WriteLine(error.Message); }
            if (done) return;
            Thread.Sleep(100);
        }
        // 归零未证实：保留账本，进程退出时由 kill-on-close 清理，下一位持锁者核对后销账。
    }
}
`
