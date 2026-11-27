/**
 * 部署时编译原生会话的内存上限包装程序：`node build-job-run.mjs <dir> <真 pwsh 路径>`。
 *
 * 打印 `{ exe, built }` 的 JSON；编译失败把错误写到标准错误、以退出码 1 结束。部署脚本先跑它，
 * 再把 profile 里的 `pwshPath` 改成编译出来的 `galatea-job-run.exe`。
 *
 * @module @loveandbeepbrother/dsh-galatea/executor/build-job-run
 */

import { describeError } from './errors.js'
import { ensureJobRun } from './job-run.js'

const [dir, target] = process.argv.slice(2)
if (typeof dir !== 'string' || dir === '' || typeof target !== 'string' || target === '') {
    console.error('用法：node build-job-run.mjs <dir> <真 pwsh 路径>')
    process.exit(2)
}

try {
    const result = await ensureJobRun({ dir, target })
    console.log(JSON.stringify(result))
} catch (error) {
    console.error(describeError(error))
    process.exit(1)
}
