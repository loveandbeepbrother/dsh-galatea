/** 公开树入口；解析、隔离、报告与私有日常入口共用。 */
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { entryProblems } from './entry-check.mjs'
import { packProblems } from './pack-check.mjs'
import { runPackage, fileDiagnostics } from './run-package.mjs'
import { auditProblems } from './audit-load.mjs'

const here = dirname(fileURLToPath(import.meta.url)), root = dirname(here)
const registerUrl = pathToFileURL(join(here, 'register.mjs')).href
const args = process.argv.slice(2), requested = []
let reportPath, audit = false
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--report') {
        reportPath = args[++i]
        if (!reportPath) throw new Error('--report 缺值')
    } else if (args[i] === '--audit') audit = true
    else requested.push(args[i])
}
const releasePackages = ['agent-sdk', 'cli', 'delegate', 'framework', 'message-channels', 'project-tasks', 'team']
const candidates = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'test')))
    .map(entry => entry.name)
const unknown = requested.filter(name => !candidates.includes(name))
if (unknown.length) {
    console.error(`未知插件包：${unknown.join(', ')}；可选：${candidates.join(', ')}`)
    process.exit(2)
}
const results = [], stops = []
function coverageProblem(cwd, files, events) {
    const fields = ['tests', 'passed', 'failed', 'cancelled', 'skipped', 'todo']
    const valid = counts => counts && fields.every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0)
        && counts.tests === fields.slice(1).reduce((sum, key) => sum + counts[key], 0)
    if (!valid(events?.counts) || events.counts.tests === 0 || !Array.isArray(events.files)) return '未收到有效的包用例计数'
    const expected = new Set(files.map(file => resolve(cwd, file)))
    if (events.files.length !== expected.size || !events.files.every(file => typeof file?.file === 'string'
        && expected.delete(resolve(cwd, file.file)) && valid(file.counts) && file.results > 0)
        || fields.some(key => events.files.reduce((sum, file) => sum + file.counts[key], 0) !== events.counts[key])) {
        return '逐文件结果与测试入口或包计数不一致'
    }
}
const auditDirectory = audit ? mkdtempSync(join(tmpdir(), 'test-loads-')) : undefined
// 模块夹具也属于被检查的导出树；不能把正常临时模块当成外部依赖。
const testTemp = audit ? mkdtempSync(join(root, '.test-temp-')) : undefined
try {
    for (const name of requested.length ? requested : audit ? releasePackages : candidates) {
        const cwd = join(root, name)
        const testDir = join(cwd, 'test')
        const hasTestDir = statSync(testDir, { throwIfNoEntry: false })?.isDirectory()
        const files = hasTestDir ? readdirSync(testDir, { withFileTypes: true })
            .filter(file => file.isFile() && file.name.endsWith('.test.mjs')).map(file => join('test', file.name)) : []
        console.log(`\n== ${name} (${files.length} files)`)
        const run = files.length ? runPackage(cwd, files, {
            registerUrl, tempRoot: testTemp, audit: audit && { directory: auditDirectory, root },
        }) : { status: 0 }
        const coverage = audit && (!hasTestDir ? '缺测试目录' : !files.length ? '没有测试文件' : coverageProblem(cwd, files, run.events))
        if (coverage) stops.push(`${name}：${coverage}`)
        const problems = existsSync(join(cwd, 'package.json')) ? packProblems(cwd) : []
        for (const problem of problems) console.error(`打包检查：${problem}`)
        const diagnostics = fileDiagnostics(run.events, cwd)
        stops.push(...problems.map(problem => `${name}：${problem}`), ...diagnostics.map(line => `${name}/${line}`))
        if (run.status !== 0 && !diagnostics.length) stops.push(`${name} 测试未通过：${run.error?.message ?? run.stderr ?? run.status}`)
        results.push({ name, status: problems.length || coverage ? 1 : run.status, counts: run.events?.counts,
            duration_ms: run.events?.duration_ms, files: run.events?.files ?? [], diagnostics })
    }
    if (testTemp) rmSync(testTemp, { recursive: true, force: true })
    const entry = entryProblems(root, 'galatea/')
    for (const problem of entry) console.error(`入口检查：${problem}`)
    stops.push(...entry)
    if (audit) stops.push(...auditProblems(auditDirectory))
    console.log('\n== summary')
    for (const result of results) {
        console.log(`${result.status === 0 ? 'ok  ' : 'FAIL'} ${result.name}`)
        for (const line of result.diagnostics) console.log(line)
    }
    console.log(`${entry.length ? 'FAIL' : 'ok  '} 入口检查`)
    const uniqueStops = [...new Set(stops)]
    for (const stop of uniqueStops) console.error(stop)
    if (reportPath) writeFileSync(resolve(reportPath), JSON.stringify({ packages: results, stops: uniqueStops }, null, 2))
    process.exitCode = results.every(result => result.status === 0) && !uniqueStops.length ? 0 : 1
} finally {
    if (testTemp) rmSync(testTemp, { recursive: true, force: true })
    if (auditDirectory) rmSync(auditDirectory, { recursive: true, force: true })
}
