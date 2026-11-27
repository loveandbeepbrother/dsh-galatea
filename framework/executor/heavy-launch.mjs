// 控制走 IPC，目标命令的 fd 0/1/2 不经过控制协议。
import { spawn } from 'node:child_process'

if (!process.connected) process.exit(1)
process.once('disconnect', () => process.exit(1))
process.once('message', message => {
    if (message !== 'go') process.exit(1)
    process.removeAllListeners('disconnect')
    process.disconnect()
    const [command, ...args] = process.argv.slice(2)
    const child = spawn(command, args, { windowsHide: true, stdio: 'inherit' })
    child.once('error', error => { console.error(`未能启动目标：${error.message}`); process.exitCode = 1 })
    child.once('exit', code => { process.exitCode = code ?? 1 })
})
