// development_fake：独立包装进程，目标只写自己的 PID，随后等待系统收尾。
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHeavyWork } from '../../executor/heavy-work.js'
import { auditFriendlyStartProcess, fakeMemoryHelper } from './heavy-fixture.mjs'

const [home, label, mb] = process.argv.slice(2)
const marker = suffix => join(home, `${label}.${suffix}`)
const heavy = createHeavyWork({ home, startHelper: fakeMemoryHelper(home), startProcess: auditFriendlyStartProcess })
const timer = setInterval(() => {
    if (!existsSync(marker('freeze'))) return
    writeFileSync(marker('frozen'), '')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
}, 30)
try {
    const target = "require('fs').writeFileSync(process.argv[1], String(process.pid));setInterval(()=>{},1000)"
    const out = await heavy.run({ name: label, mb: Number(mb), command: process.execPath, args: ['-e', target, marker('target')], stdio: ['ignore', 'ignore', 'ignore'] })
    writeFileSync(marker('result'), JSON.stringify(out))
} finally { clearInterval(timer); await heavy.close() }
