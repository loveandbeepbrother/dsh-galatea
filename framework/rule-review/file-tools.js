import { createHash } from 'node:crypto'

import { canonicalPath } from './match.js'

const TARGET_FIELDS = new Map([
    ['Write', 'file_path'],
    ['Edit', 'file_path'],
    ['MultiEdit', 'file_path'],
    ['NotebookEdit', 'notebook_path'],
    ['write', 'file_path'],
    ['edit', 'file_path'],
    ['write_file', 'Path'],
    ['edit_file', 'Path'],
])

const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'pwsh', 'bash', 'run_command'])

const WRITE_COMMANDS = new Set([
    'add-content', 'clear-content', 'copy-item', 'export-clixml', 'export-csv', 'move-item', 'new-item',
    'out-file', 'remove-item', 'rename-item', 'set-content', 'tee-object',
    'ac', 'clc', 'cpi', 'mi', 'mv', 'ni', 'ri', 'ren', 'rni', 'sc',
    'copy', 'cp', 'dd', 'del', 'erase', 'install', 'mkdir', 'move', 'rm', 'rmdir', 'tee', 'touch', 'truncate', 'unlink',
])

const GIT_WRITE_COMMANDS = new Set(['apply', 'checkout', 'clean', 'mv', 'reset', 'restore', 'rm'])
const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source'])
const GIT_GLOBAL_SWITCHES = new Set([
    '-p', '--paginate', '-P', '--no-pager', '--bare', '--no-replace-objects', '--no-lazy-fetch',
    '--no-optional-locks', '--no-advice', '--literal-pathspecs', '--no-literal-pathspecs',
    '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
])
const CHANGE_DIRECTORY = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl'])
const SCRIPT_COMMAND = /^(?:bash|sh|zsh|pwsh|powershell|cmd|python(?:3(?:\.\d+)?)?|py|node|ruby|perl)$/
const SCRIPT_WRITE = /(?:\.(?:write(?:_?(?:all)?(?:text|bytes|lines|file)(?:sync)?)?|append(?:alltext|file)(?:sync)?|unlink(?:sync)?|rename(?:sync)?|remove|rmdir(?:sync)?|delete)\s*\(|\bopen\s*\([^,\r\n]+,\s*(?:mode\s*=\s*)?['"][wax+][^'"]*['"])/i

/** 读取钩子里指定的文件参数。只识别本门禁负责模拟的写工具。 */
export function fileTarget(tool) {
    const field = TARGET_FIELDS.get(tool?.name)
    if (field === undefined) return undefined
    const target = tool.input?.[field] ?? tool.target
    return typeof target === 'string' && target.trim() !== '' ? target : undefined
}

function requireText(value, field) {
    if (typeof value !== 'string') throw new TypeError(`${field} 必须是字符串`)
    return value
}

function requireBoolean(value, field) {
    if (value !== undefined && typeof value !== 'boolean') throw new TypeError(`${field} 必须是布尔值`)
}

function normalizeLF(text) {
    return text.replaceAll('\r\n', '\n')
}

function restoreLineEndings(before, after) {
    const sample = before.slice(0, 4096)
    const crlfCount = sample.split('\r\n').length - 1
    const lfCount = sample.split('\n').length - 1 - crlfCount
    return crlfCount > lfCount ? normalizeLF(after).replaceAll('\n', '\r\n') : after
}

function replaceLiteral(before, oldText, newText, replaceAll, claude = false) {
    const first = before.indexOf(oldText)
    if (first === -1) throw new Error('原文中找不到要替换的内容')
    if (!replaceAll && before.indexOf(oldText, first + oldText.length) !== -1) {
        throw new Error('原文有多处匹配，请提供唯一原文或明确指定全部替换')
    }
    // Claude 的 Edit 删除匹配文本时优先连同紧跟的换行一起删除。
    const needle = claude && newText === '' && !oldText.endsWith('\n') && before.includes(`${oldText}\n`)
        ? `${oldText}\n` : oldText
    return replaceAll ? before.replaceAll(needle, () => newText) : before.replace(needle, () => newText)
}

function preserveBOM(before, after) {
    return before.startsWith('\uFEFF') && after !== '' && !after.startsWith('\uFEFF') ? `\uFEFF${after}` : after
}

function claudeEdit(before, edits) {
    let after = normalizeLF(before)
    const replacements = []
    for (const edit of edits) {
        const oldText = requireText(edit?.old_string, 'old_string')
        const newText = requireText(edit?.new_string, 'new_string')
        requireBoolean(edit?.replace_all, 'replace_all')
        if (oldText === newText) throw new Error('old_string 和 new_string 必须不同')
        if (oldText === '') {
            if (after.trim() !== '') throw new Error('old_string 为空时只能写入空白文件')
            after = preserveBOM(after, newText)
        } else {
            if (replacements.some(replacement => replacement.includes(oldText))) {
                throw new Error('old_string 命中了前一项编辑的新文本')
            }
            after = replaceLiteral(after, oldText, newText, edit.replace_all, true)
        }
        replacements.push(newText)
    }
    if (after === normalizeLF(before)) throw new Error('编辑没有产生实际变化')
    return restoreLineEndings(before, after)
}

function agyEdit(before, input) {
    let edits = [input]
    if (input.Edits !== undefined) {
        if (!Array.isArray(input.Edits) || input.Edits.length === 0) throw new Error('Edits 必须是非空数组')
        if (input.Target !== undefined || input.Replacement !== undefined) throw new Error('Edits 和单次替换参数只能选一组')
        edits = input.Edits
    }
    let after = before
    for (const edit of edits) {
        const oldText = requireText(edit?.Target, 'Target')
        const newText = requireText(edit?.Replacement, 'Replacement')
        requireBoolean(edit?.AllowMultiple, 'AllowMultiple')
        if (!oldText) throw new Error('Target 必须非空')
        after = replaceLiteral(after, oldText, newText, edit.AllowMultiple)
    }
    return after
}

function notebookCellId(cells, before, index, source) {
    const ids = new Set(cells.map(cell => cell.id))
    let attempt = 0
    for (;;) {
        const id = createHash('sha256').update(JSON.stringify([before, index, source, attempt])).digest('hex').slice(0, 8)
        if (!ids.has(id)) return id
        attempt++
    }
}

function notebookEdit(before, input) {
    const { cell_id: id, cell_type: type, edit_mode: mode = 'replace' } = input
    const source = requireText(input.new_source, 'new_source')
    if (!['replace', 'insert', 'delete'].includes(mode)) throw new Error('无法识别单元格编辑模式')
    if (id !== undefined) requireText(id, 'cell_id')
    if ((type !== undefined || mode === 'insert') && type !== 'code' && type !== 'markdown') {
        throw new Error('cell_type 必须是 code 或 markdown')
    }

    const notebook = JSON.parse(before)
    const cells = notebook?.cells
    if (!Array.isArray(cells) || cells.some(cell => typeof cell?.source !== 'string'
        && !(Array.isArray(cell?.source) && cell.source.every(line => typeof line === 'string')))) {
        throw new Error('无法解析 Jupyter 单元格列表')
    }
    if (!id && mode !== 'insert') throw new Error('替换或删除单元格须提供 cell_id')
    let index = id ? cells.findIndex(cell => cell.id === id) : -1
    if (id && index === -1) {
        const number = /^cell-(\d+)$/.exec(id)?.[1]
        if (number === undefined || !cells[Number(number)]) throw new Error('找不到指定的单元格')
        index = Number(number)
    }

    if (mode === 'delete') cells.splice(index, 1)
    else if (mode === 'insert') {
        // Claude 为新版 notebook 随机生成 ID。评审和落盘用同一个确定的候选 ID。
        const hasIds = notebook.nbformat > 4 || (notebook.nbformat === 4 && notebook.nbformat_minor >= 5)
        const inserted = { cell_type: type, id: hasIds ? notebookCellId(cells, before, index + 1, source) : undefined, source, metadata: {} }
        if (type === 'code') Object.assign(inserted, { execution_count: null, outputs: [] })
        cells.splice(index + 1, 0, inserted)
    } else {
        const cell = cells[index]
        cell.source = source
        if (cell.cell_type === 'code') Object.assign(cell, { execution_count: null, outputs: [] })
        if (type !== undefined) cell.cell_type = type
    }
    return restoreLineEndings(before, JSON.stringify(notebook, null, 1))
}

/** 得到完整候选文本。参数或编辑无法确定时抛错，由调用方拦截并提示显式提交。 */
export function simulate(tool, beforeText) {
    const input = tool?.input ?? {}
    const before = requireText(beforeText, 'beforeText')
    switch (tool?.name) {
        case 'Write': return preserveBOM(before, requireText(input.content, 'content'))
        case 'write': return requireText(input.content, 'content')
        case 'write_file': return requireText(input.Content, 'Content')
        case 'Edit': return claudeEdit(before, [input])
        case 'MultiEdit': {
            if (!Array.isArray(input.edits) || input.edits.length === 0) throw new Error('edits 必须是非空数组')
            return claudeEdit(before, input.edits)
        }
        case 'edit': {
            const oldText = requireText(input.old_string, 'old_string')
            const newText = requireText(input.new_string, 'new_string')
            requireBoolean(input.replace_all, 'replace_all')
            if (!oldText || oldText === newText) throw new Error('old_string 必须非空且与 new_string 不同')
            if (before.includes('\0')) throw new Error('原文须是 UTF-8 文本')
            return restoreLineEndings(before, replaceLiteral(normalizeLF(before).replace(/^\uFEFF/, ''),
                normalizeLF(oldText), normalizeLF(newText), input.replace_all))
        }
        case 'edit_file': return agyEdit(before, input)
        case 'NotebookEdit': return notebookEdit(before, input)
        default: throw new Error('无法模拟该文件工具')
    }
}

/** 把引号路径保留成一个词，另外识别简单的命令分隔、管道和重定向。 */
function shellTokens(command) {
    return Array.from(command.matchAll(/"([^"\r\n]*)"|'([^'\r\n]*)'|(\r?\n|&&|\|\||>>|>\||[;|&()<>])|([^\s'";|&()<>]+)/g), match => {
        const [raw, double, single, operator, word] = match
        return { raw, text: double ?? single ?? word ?? operator, operator, start: match.index, end: match.index + raw.length }
    })
}

function pathArgument(word) {
    const path = word.replace(/^(?:-[\w-]+[:=]|of=)/i, '').replace(/[,]+$/, '')
    const ordinary = path.replace(/^[\\/]{2}[?.][\\/]/, '')
    return path && !/^[-@$%]/.test(path) && !/[*?<>|"\r\n]/.test(ordinary) ? path : null
}

function mentionsRule(tokens, cwd, match) {
    return tokens.some(token => {
        if (token.operator) return false
        const path = pathArgument(token.text)
        return path !== null && Boolean(match(path, cwd))
    })
}

function gitWritesRule(tokens, cwd, match) {
    // Git 的赋值选项可能把引号接在等号后，仍是同一个参数。
    const args = []
    for (const token of tokens) {
        const previous = args.at(-1)
        if (previous && !previous.operator && !token.operator && previous.end === token.start) {
            previous.text += token.text
            previous.end = token.end
        } else args.push({ ...token })
    }
    let rawWorkTree = null
    for (let i = 0; i < args.length; i++) {
        const { text: word, operator } = args[i]
        if (operator) return false
        if (GIT_GLOBAL_SWITCHES.has(word)) continue
        if (GIT_GLOBAL_VALUE_OPTIONS.has(word) || word === '--shallow-file') {
            const value = args[++i]
            if (!value || value.operator) return false
            if (word === '-C' && value.text !== '') cwd = canonicalPath(value.text, cwd)
            if (word === '--work-tree' && value.text !== '') rawWorkTree = value.text
            continue
        }
        const equals = word.indexOf('=')
        if (equals !== -1 && word.startsWith('--')) {
            const option = word.slice(0, equals)
            if (option === '--work-tree' && word.slice(equals + 1) !== '') rawWorkTree = word.slice(equals + 1)
            if (GIT_GLOBAL_VALUE_OPTIONS.has(option) || option === '--exec-path') continue
        }
        const sub = word.toLowerCase()
        if (!GIT_WRITE_COMMANDS.has(sub)) return false
        const rest = args.slice(i + 1)
        const flags = []
        for (const token of rest) {
            if (token.text === '--') break
            if (token.text.startsWith('-')) flags.push(token.text)
        }
        // restore --staged（未带 -W/--worktree）与不带 --hard/--merge/--keep 的 reset 只动暂存区，不改工作树正文。
        if (sub === 'restore' && flags.some(f => f === '-S' || f === '--staged')
            && !flags.some(f => f === '-W' || f === '--worktree')) return false
        if (sub === 'reset' && !flags.some(f => f === '--hard' || f === '--merge' || f === '--keep')) return false
        const targetCwd = rawWorkTree !== null ? canonicalPath(rawWorkTree, cwd) : cwd
        return mentionsRule(rest, targetCwd, match)
    }
    return false
}

function shellDenial(command, cwd, match, nested = false) {
    const tokens = shellTokens(command)
    let start = 0
    for (let i = 0; i <= tokens.length; i++) {
        const operator = tokens[i]?.operator
        if (i < tokens.length && !['\n', '\r\n', ';', '|', '||', '&', '&&'].includes(operator)) continue
        const args = tokens.slice(start, i)
        start = i + 1
        if (args.length === 0) continue

        const verb = args[0].text.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase()
        if (CHANGE_DIRECTORY.has(verb)) {
            const path = args.slice(1).map(token => pathArgument(token.text)).find(Boolean)
            if (path) cwd = canonicalPath(path, cwd)
        }
        const writes = WRITE_COMMANDS.has(verb)
            || ((verb === 'sed' || verb === 'perl') && args.some(token => /^-[a-z]*i|^--in-place(?:=|$)/i.test(token.text)))
        if (writes && mentionsRule(args.slice(1), cwd, match)) return true
        if (verb === 'git' && gitWritesRule(args.slice(1), cwd, match)) return true

        for (const [index, token] of args.entries()) {
            if (['>', '>>', '>|'].includes(token.operator) && mentionsRule(args.slice(index + 1, index + 2), cwd, match)) return true
        }

        if (!nested && SCRIPT_COMMAND.test(verb)) {
            const option = args.findIndex(token => /^(?:-c|-e|-p|-command|\/c)$/i.test(token.text))
            const body = option === -1 ? [] : args.slice(option + 1)
            const script = body.length === 1 ? body[0].text : body.map(token => token.raw).join(' ')
            if (script && (shellDenial(script, cwd, match, true)
                || SCRIPT_WRITE.test(script) && mentionsRule(shellTokens(script), cwd, match))) return true
        }
        if (/^\[.+\]::/.test(args[0].text)) {
            const script = args.map(token => token.text).join(' ')
            if (SCRIPT_WRITE.test(script.replace('::', '.')) && mentionsRule(args.slice(1), cwd, match)) return true
        }
    }
    return false
}

/** 对补丁头和能直接识别的 shell 改写返回拦截决定。 */
export function manualGate(tool, cwd, match) {
    if (tool?.name === 'apply_patch') {
        const patch = tool.input?.input ?? tool.input?.patch ?? tool.input?.patch_text ?? tool.input
        if (typeof patch !== 'string') return false
        for (const [, path] of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):[ \t]+(.+)\r?$/gm)) {
            if (match(path, cwd)) return true
        }
    }
    if (!SHELL_TOOLS.has(tool?.name)) return false
    const command = tool.command ?? (tool.name === 'run_command' ? tool.input?.CommandLine : tool.input?.command)
    return typeof command === 'string' && shellDenial(command, cwd, match)
}
