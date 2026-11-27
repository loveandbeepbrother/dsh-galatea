/** 只收结构化结果；显示交给 Node spec，内部标记写到独立 destination。 */
import { inspect } from 'node:util'

export async function collect(source) {
    let counts = null, fileCounts = null, duration_ms = 0
    const files = new Map(), failures = []
    const fileOf = path => {
        if (!files.has(path)) files.set(path, { file: path, passed: 0, failed: 0, results: 0, wrapperFailed: false, stderr: '' })
        return files.get(path)
    }
    for await (const { type, data } of source) {
        if (type === 'test:summary') {
            if (data.file) {
                fileCounts ??= {}
                for (const [key, value] of Object.entries(data.counts)) fileCounts[key] = (fileCounts[key] ?? 0) + value
                fileOf(data.file).counts = data.counts
            } else { counts = data.counts; duration_ms = data.duration_ms }
        }
        if (type === 'test:stderr' && (data.entryFile ?? data.file)) fileOf(data.entryFile ?? data.file).stderr += data.message
        if (type === 'test:pass' || type === 'test:fail') {
            // entryFile 是转发的用例结果；只有 file 的是父进程的文件包装结果。
            if (data.entryFile) {
                const file = fileOf(data.entryFile)
                file.results++
                file[type === 'test:pass' ? 'passed' : 'failed']++
            } else if (data.file && type === 'test:fail') fileOf(data.file).wrapperFailed = true
            if (type === 'test:fail') failures.push(`${data.entryFile ?? data.file ?? ''} ${data.name}\n${inspect(data.details?.error, { depth: 8, colors: false })}`)
        }
    }
    const entries = [...files.values()].map(file => ({ ...file,
        diagnostic: file.wrapperFailed && file.results === 0 ? '文件失败，未收到用例结果' : '',
    }))
    for (const file of entries) if (file.diagnostic) failures.unshift(`${file.file}：${file.diagnostic}${file.stderr ? '\n' + file.stderr : ''}`)
    const lines = failures.join('\n').split('\n')
    return { counts: fileCounts ?? counts, duration_ms, files: entries, failures: lines.slice(0, 200).join('\n'), truncated: lines.length > 200 }
}

export default async function* reporter(source) {
    yield `@@DSH_TEST_EVENTS@@${JSON.stringify(await collect(source))}\n`
}
