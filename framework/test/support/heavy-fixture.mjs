/** development_fake：仅替换隔离助手的整机内存读数；作业、提交量和进程表均查询 Windows。 */
import { spawn } from 'node:child_process'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { helperScriptFile } from '../../executor/jobs.js'

export function sampleMemory(directory, values = [600, 1000, 4096]) {
    const file = join(directory, 'development_fake-memory')
    writeFileSync(`${file}.tmp`, values === null ? '' : values.join(','))
    renameSync(`${file}.tmp`, file)
}

export function auditFriendlyStartProcess(command, args, options) {
    const child = spawn(command, args, options)
    if (!process.env.DSH_TEST_AUDIT_DIR) return child
    const realKill = child.kill.bind(child)
    child.kill = (...killArgs) => {
        // 门闩进程在父方断连后，跑完发版加载审计预加载就会于入口行自行退出；稍等以免预加载未落盘即被强杀。
        if (!child.connected && child.exitCode === null && child.signalCode === null) {
            const timer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) realKill(...killArgs)
            }, 3000)
            timer.unref?.()
            child.once('exit', () => clearTimeout(timer))
            return true
        }
        return realKill(...killArgs)
    }
    return child
}

export function fakeMemoryHelper(directory) {
    const name = join(directory, `development_fake-helper-${process.pid}.ps1`)
    const marker = 'static bool MemoryReading(out long free, out long limit, out long physical) {'
    const original = readFileSync(helperScriptFile(directory), 'utf8')
    if (!original.includes(marker)) throw new Error('development_fake 系统内存注入点未找到')
    const body = original.replace(marker, `${marker}
        string source = Environment.GetEnvironmentVariable("DSH_TEST_HEAVY_MEMORY");
        if (source != null) {
            System.Threading.Thread.Sleep(150);
            var values = File.ReadAllText(source).Split(',');
            if (values.Length != 3) { free = limit = physical = 0; return false; }
            free = Int64.Parse(values[0]); limit = Int64.Parse(values[1]); physical = Int64.Parse(values[2]); return true;
        }`)
    writeFileSync(name, body)
    return () => spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', name], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: { ...process.env, DSH_TEST_HEAVY_MEMORY: join(directory, 'development_fake-memory') },
    })
}
