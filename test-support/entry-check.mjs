/**
 * 入口检查：往会话里放输入、开新一轮的上游入口，只许框架核心的两个文件调用。
 *
 * - 程序的消息走 `core.deliver`（core/deliver.js），用户本人的话走 `core.prompt`（core/prompt.js）。部署前排空、
 *   出处标注、去重都在这两处；新加的调用绕开它们，排空时就会悄悄开轮。
 * - 不看接收者叫什么：`.prompt(`、`.followup(`、不带依赖清单的 `.inject(`、三个参数带布尔值的 `.send(` 都算，
 *   只有接收者是 `core`（`core.prompt`）、`work`（持续工作的 followup）、`slots`（界面插槽）、`_parts`（核心转给自己的实现）时不算。
 * - 另外几样会开轮、核心拦不到的上游入口（Goal 续跑、起子会话、steer）只许出现在登记过的地方：
 *   那里要自己处理排空（持续工作排空时停 Goal、不开工；派活排空时不派）。
 * - 上游入口规则扫公开包组和声明 `dsh` 的顶层插件，不扫测试和测试工具。按行匹配，宁可多报。
 * - 公开树路径规则单独扫描 `galatea/`，包括测试和测试工具；其相对引用不得依赖私有树。
 *
 * @module dsh/test-support/entry-check
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CORE_ENTRIES = new Set(['galatea/framework/core/deliver.js', 'galatea/framework/core/prompt.js'])
const SKIP_DIRS = new Set(['node_modules', 'test', 'tests', 'test-support', '.git'])
// `_parts` 是核心对外方法转给自己的实现（`core.prompt` → prompt.js）。
const ALLOWED_RECEIVERS = new Set(['core', 'work', 'slots', '_parts'])
const RECEIVER = String.raw`([\w$#]+|\))\s*\??\.\s*`
const CALL = String.raw`\s*(?:\?\.)?\(`
const UPSTREAM = [
    [new RegExp(`${RECEIVER}prompt${CALL}`, 'g'), '上游用户入口 prompt'],
    [new RegExp(`${RECEIVER}followup${CALL}`, 'g'), '上游 agent.followup'],
    [new RegExp(`${RECEIVER}inject${CALL}(?!\\s*\\[)`, 'g'), '上游 agent.inject'],
    [new RegExp(`${RECEIVER}send\\s*\\([^()\\n]*,[^()\\n]*,\\s*(?:true|false)\\s*\\)`, 'g'), '上游 agent.send（排进收件箱）'],
]
/** 会开轮、核心拦不到的上游入口：只许出现在这里登记的文件里。 */
const TURN_STARTERS = [
    [/\bgoals\s*\.\s*resume\s*\(/, 'Goal 续跑 goals.resume', new Set(['galatea/framework/work/index.js'])],
    [/\bstartActivation\s*\(/, '起子会话 startActivation', new Set(['galatea/delegate/routes/native.js'])],
    // 核心的 `core.deliver` 带 `wake: 'steer'` 时插进正在跑的这一轮（排空照 deliver 的规矩）。
    // 原生执行方的轮末核对拦下时，把要求交回正在结束的这一轮（`native-hooks.js` 的 `turnStopping`）：不开新轮，排空时正在跑的轮本来就等它跑完。
    [/\.\s*steer\s*\(/, 'steer', new Set(['galatea/framework/core/deliver.js', 'galatea/framework/core/native-hooks.js'])],
]

function* sources(dir, skip = SKIP_DIRS, extension = /\.(?:js|mjs)$/) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (!skip.has(entry.name)) yield* sources(join(dir, entry.name), skip, extension)
        } else if (extension.test(entry.name)) {
            yield join(dir, entry.name)
        }
    }
}

function* upstreamSources(root) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
        const path = join(root, entry.name)
        if (!entry.isDirectory()) {
            if (/\.(?:js|mjs)$/.test(entry.name)) yield path
            continue
        }
        if (SKIP_DIRS.has(entry.name)) continue
        if (entry.name !== 'galatea') {
            const manifest = join(path, 'package.json')
            if (!existsSync(manifest) || !Object.hasOwn(JSON.parse(readFileSync(manifest, 'utf8')) ?? {}, 'dsh')) continue
        }
        yield* sources(path)
    }
}

// 声明可跨行；注释、普通字符串和模板中的示例文字不算引用。
const GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)*`
const LITERAL = String.raw`(?:'((?:\\[\s\S]|[^'\\\r\n])*)'|"((?:\\[\s\S]|[^"\\\r\n])*)")`
const BINDINGS = String.raw`[\w$\s,*]*(?:\{[^}]*\}${GAP})?`
const REFERENCES = new RegExp([
    String.raw`\b(?:import|export)${GAP}${BINDINGS}\bfrom${GAP}${LITERAL}`,
    String.raw`\bimport${GAP}${LITERAL}`,
    String.raw`\bimport${GAP}\(${GAP}${LITERAL}${GAP}[,)]`,
    String.raw`\bnew\s+URL${GAP}\(${GAP}${LITERAL}${GAP},${GAP}import\.meta\.url${GAP},?${GAP}\)`,
    String.raw`\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"|` + '`(?:\\\\[\\s\\S]|[^`\\\\])*`',
].join('|'), 'g')
const PUBLIC_SKIP_DIRS = new Set(['node_modules'])

function* publicPathProblems(root) {
    if (!existsSync(root)) return
    for (const file of sources(root, PUBLIC_SKIP_DIRS, /\.(?:js|mjs|cjs|ts)$/)) {
        const path = 'galatea/' + relative(root, file).split(sep).join('/')
        const text = readFileSync(file, 'utf8')
        const base = pathToFileURL(file)
        for (const match of text.matchAll(REFERENCES)) {
            const specifier = match.slice(1).find(value => value !== undefined)
            if (!specifier?.startsWith('.')) continue
            let target
            try { target = fileURLToPath(new URL(specifier, base)) } catch { continue }
            const rel = relative(root, target)
            if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) continue
            const line = text.slice(0, match.index).split('\n').length
            yield `${path}:${line} 公开文件引用了 galatea/ 以外的路径：${match[0]}`
        }
    }
}

/** 注释行（JSDoc、行注释）不算：说明文字里常写到这些名字。 */
const isComment = line => /^\s*(?:\*|\/\/|\/\*)/.test(line)

/**
 * @param root - 日常入口传 `dsh/`；公开入口传 `galatea/` 并带 `galatea/` 前缀。
 * @returns 问题列表，每条一句。
 */
export function entryProblems(root, prefix = '') {
    const problems = []
    if (!existsSync(root)) return problems
    const files = prefix === 'galatea/' ? sources(root) : upstreamSources(root)
    for (const file of files) {
        const path = prefix + relative(root, file).split(sep).join('/')
        readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
            if (isComment(line)) return
            const where = `${path}:${index + 1}`
            if (!CORE_ENTRIES.has(path)) {
                for (const [pattern, what] of UPSTREAM) {
                    for (const match of line.matchAll(pattern)) {
                        if (!ALLOWED_RECEIVERS.has(match[1])) problems.push(`${where} 直接调了${what}：程序的消息走 core.deliver，用户本人的话走 core.prompt`)
                    }
                }
            }
            for (const [pattern, what, allowed] of TURN_STARTERS) {
                if (pattern.test(line) && !allowed.has(path)) problems.push(`${where} 调了${what}：会开轮、核心拦不到；要在这里自己处理部署前排空，再登记进 entry-check 的 TURN_STARTERS`)
            }
        })
    }
    problems.push(...publicPathProblems(prefix === 'galatea/' ? root : join(root, 'galatea')))
    return problems
}
