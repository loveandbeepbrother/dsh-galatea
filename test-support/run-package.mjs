/** 两个入口共用：spec 直接显示，结构化结果走单独的文件。 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditEnvironment } from './audit-load.mjs'

export function runPackage(cwd, files, { registerUrl, pattern, env = process.env, tempRoot = tmpdir(), audit } = {}) {
    const temp = mkdtempSync(join(tempRoot, 'test-result-'))
    const eventsPath = join(temp, 'events'), stderrPath = join(temp, 'stderr')
    const stderrFd = openSync(stderrPath, 'w')
    const concurrency = env.DSH_TEST_CONCURRENCY ?? ''
    const childEnv = { ...(audit ? auditEnvironment(env, audit.directory, audit.root) : env),
        DSH_TEST_ENV_ROOT: temp, TEMP: temp, TMP: temp, TMPDIR: temp }
    delete childEnv.NODE_TEST_CONTEXT
    try {
        const run = spawnSync(process.execPath, ['--import', registerUrl, '--test', '--test-timeout=180000',
            ...(/^[1-9]\d*$/.test(concurrency) ? [`--test-concurrency=${concurrency}`] : []),
            '--test-reporter=spec', '--test-reporter-destination=stdout',
            '--test-reporter', new URL('./result-reporter.mjs', import.meta.url).href, '--test-reporter-destination', eventsPath,
            ...(pattern === undefined ? [] : [`--test-name-pattern=${pattern}`]), ...files],
        { cwd, env: childEnv, windowsHide: true, stdio: ['ignore', 'inherit', stderrFd] })
        closeSync(stderrFd)
        const stderr = readFileSync(stderrPath, 'utf8')
        if (stderr) process.stderr.write(stderr)
        let events
        try { events = JSON.parse(readFileSync(eventsPath, 'utf8').trim().replace(/^@@DSH_TEST_EVENTS@@/, '')) } catch {}
        return { status: run.status, error: run.error, events, stderr, truncated: false }
    } finally {
        try { closeSync(stderrFd) } catch {}
        rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
    }
}

export function fileDiagnostics(events, cwd) {
    return (events?.files ?? []).filter(file => file.wrapperFailed || file.failed)
        .map(file => `${file.file.startsWith(cwd) ? file.file.slice(cwd.length + 1) : file.file}：${file.diagnostic || '用例失败'}`)
}
