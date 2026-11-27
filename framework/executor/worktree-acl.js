// PowerShell hosts the Win32 reads and the ACL write in one process. Node lstat
// alone cannot distinguish all Windows reparse tags from ordinary directories.
export const ACL_PATH_ENV = 'GALATEA_TEAM_ACL_PATH'
export const ACL_BLOCK_ENV = 'GALATEA_ACL_BLOCK'
export const ACL_MODE_ENV = 'GALATEA_ACL_MODE'

const SCANNER = String.raw`
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class GalateaAclTree {
    const uint DirectoryFlag = 0x10, Reparse = 0x400;
    [StructLayout(LayoutKind.Sequential)] struct Info {
        public uint Attr, C0, C1, A0, A1, W0, W1, Volume, SizeHi, SizeLo, Links, IdHi, IdLo;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint GetFileAttributesW(string path);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder name, uint size, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool DeviceIoControl(SafeFileHandle file, uint code, IntPtr input, uint inputSize, [Out] byte[] output, uint size, out uint used, IntPtr overlapped);
    static string Extended(string path) {
        if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) return path;
        return path.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
    }
    static Exception Error(string path) { return new IOException(path + ": " + new Win32Exception().Message); }
    static uint Attr(string path) {
        uint flags = GetFileAttributesW(path);
        if (flags == UInt32.MaxValue) throw Error(path);
        return flags;
    }
    static SafeFileHandle Open(string path, bool noFollow) {
        var handle = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000u | (noFollow ? 0x00200000u : 0u), IntPtr.Zero);
        if (handle.IsInvalid) { var error = Error(path); handle.Dispose(); throw error; }
        return handle;
    }
    static string FinalPath(string path) {
        using (var handle = Open(path, false)) {
            var value = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandleW(handle, value, (uint)value.Capacity, 0);
            if (length == 0 || length >= value.Capacity) throw Error(path);
            return value.ToString();
        }
    }
    static string Junction(string path) {
        using (var handle = Open(path, true)) {
            var data = new byte[16384]; uint used;
            if (!DeviceIoControl(handle, 0x900a8, IntPtr.Zero, 0, data, (uint)data.Length, out used, IntPtr.Zero)) throw Error(path);
            if (used < 16 || BitConverter.ToUInt32(data, 0) != 0xa0000003u) throw new IOException("不支持的重解析点：" + path);
            int end = 8 + BitConverter.ToUInt16(data, 4), offset = 16 + BitConverter.ToUInt16(data, 8), size = BitConverter.ToUInt16(data, 10);
            if (end > used || end > data.Length || offset + size > end || (offset | size) % 2 != 0) throw new IOException("无法解析目录联接：" + path);
            var target = new UnicodeEncoding(false, false, true).GetString(data, offset, size);
            string prefix = target.StartsWith(@"\??\Global\", StringComparison.Ordinal) ? @"\??\Global\" : @"\??\";
            if (!target.StartsWith(prefix, StringComparison.Ordinal) || target.IndexOf('\0') >= 0) throw new IOException("无法解析目录联接：" + path);
            target = target.Substring(prefix.Length);
            return @"\\?\" + target;
        }
    }
    public static Dictionary<string,string> Scan(string path, bool inventory) {
        string root = Extended(path);
        if ((Attr(root) & (DirectoryFlag | Reparse)) != DirectoryFlag) throw new IOException("传播根必须是物理目录：" + path);
        root = FinalPath(root);
        string prefix = root.TrimEnd('\\') + "\\";
        var pending = new Stack<string>(); pending.Push(root);
        var dirs = new HashSet<string>(StringComparer.Ordinal);
        var junctions = new Dictionary<string,string>(StringComparer.Ordinal);
        var examples = new List<string>(); int count = 0; bool dependencies = false;
        while (pending.Count != 0) {
            string dir = pending.Pop(); dirs.Add(dir);
            foreach (string entry in Directory.EnumerateFileSystemEntries(dir)) {
                string name = entry.Substring(prefix.Length);
                new UTF8Encoding(false, true).GetByteCount(name);
                if (name.IndexOf('\ufffd') >= 0) throw new IOException("无法无歧义解码路径：" + name);
                uint flags = Attr(entry);
                if ((flags & Reparse) != 0) {
                    if ((flags & DirectoryFlag) == 0) throw new IOException("不支持的重解析点：" + name);
                    string target = Junction(entry);
                    if (!target.StartsWith(prefix, StringComparison.Ordinal) || target != FinalPath(entry)) throw new IOException("目录联接未直接指向树内目录：" + name);
                    junctions.Add(name, target);
                } else if ((flags & DirectoryFlag) != 0) pending.Push(entry);
                else using (var handle = Open(entry, true)) {
                    Info info;
                    if (!GetFileInformationByHandle(handle, out info)) throw Error(entry);
                    if ((info.Attr & (DirectoryFlag | Reparse | 0x40u)) != 0 || info.Links == 0) throw new IOException("无法确定普通文件链接数：" + name);
                    if (!inventory && info.Links > 1) {
                        count++;
                        if (examples.Count < 5) examples.Add("\"" + name + "\"");
                        int slash = name.LastIndexOf('\\');
                        dependencies |= slash >= 0 && Array.Exists(name.Substring(0, slash).Split('\\'), part => part.Equals("node_modules", StringComparison.OrdinalIgnoreCase));
                    }
                }
            }
        }
        var relatives = new Dictionary<string,string>(StringComparer.Ordinal);
        foreach (var pair in junctions) {
            if (!dirs.Contains(pair.Value) || pair.Value == root) throw new IOException("目录联接没有指向已扫描的物理目录：" + pair.Key);
            relatives.Add(pair.Key, pair.Value.Substring(prefix.Length));
        }
        if (count != 0) throw new IOException("多链接文件 " + count + " 个（按树内路径）：" + String.Join(", ", examples) + (dependencies ? "。删除 node_modules，用复制方式重装（PNPM_CONFIG_PACKAGE_IMPORT_METHOD=copy）。" : "。拆掉额外链接，或改用独立副本。"));
        return relatives;
    }
}
`

export const FULL_CONTROL_SCRIPT = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$ErrorActionPreference = 'Stop'
try {
    $dir = New-Object System.IO.DirectoryInfo $env:${ACL_PATH_ENV}
    $mode = $env:${ACL_MODE_ENV}
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $full = [System.Security.AccessControl.FileSystemRights]::FullControl
    $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    function Test-FullControl {
        foreach ($rule in $dir.GetAccessControl().GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
            if ($rule.IdentityReference.Value -eq $me.Value -and $rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $full) -eq $full -and
                ($mode -ne 'prepare' -or ($rule.InheritanceFlags -eq $inherit -and $rule.PropagationFlags -eq 'None'))) { return $true }
        }
        return $false
    }
    if (-not $mode -and (Test-FullControl)) { 'allowed'; return }
    if ($env:${ACL_BLOCK_ENV}) { throw $env:${ACL_BLOCK_ENV} }
    Add-Type -TypeDefinition @'
${SCANNER}
'@
    $links = [GalateaAclTree]::Scan($dir.FullName, ($mode -eq 'inventory'))
    if ($mode -eq 'inventory') { ConvertTo-Json -Compress -InputObject $links; return }
    if ($mode -eq 'check' -or ($mode -eq 'prepare' -and (Test-FullControl))) { 'allowed'; return }
    $acl = $dir.GetAccessControl()
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($me, $full, $inherit, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)))
    $dir.SetAccessControl($acl)
    if (Test-FullControl) { 'allowed' } else { throw '加了以后核对仍然没有完全控制' }
} catch { 'error:不能确认 ACL 传播安全：' + $_.Exception.GetBaseException().Message }
`

export function worktreeAclCommand(path, { mode = '', block = '' } = {}) {
    const env = { [ACL_PATH_ENV]: path, [ACL_MODE_ENV]: mode, [ACL_BLOCK_ENV]: block }
    for (const key of Object.keys(process.env)) if (key.toLowerCase() === 'psmodulepath') env[key] = ''
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', FULL_CONTROL_SCRIPT], { env, timeout: 600_000 }]
}
