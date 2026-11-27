/** 共享测试环境隔离和解析注册；仅在测试子进程内调用。 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function registerTests(extraPackages = [], resolver = new URL('./resolve-dsh.mjs', import.meta.url)) {
const root = process.env.DSH_SOURCE
if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('dsh/test-support: 请把 DSH_SOURCE 设为 DSH 官方源码工作区根目录')
}

const KEEP = new Set(['DSH_SOURCE', 'DSH_PYTHON'])
for (const name of Object.keys(process.env)) {
    const upper = name.toUpperCase()
    if (upper.startsWith('DSH_') && !KEEP.has(upper) && !upper.startsWith('DSH_TEST_')) delete process.env[name]
}
const ownedRoot = process.env.DSH_TEST_ENV_ROOT
const isolated = mkdtempSync(join(ownedRoot || tmpdir(), 'dsh-test-env-'))
// Git 到临时根就停；收尾删掉 .git 时也不能找到外层仓库。
process.env.GIT_CEILING_DIRECTORIES = [process.env.GIT_CEILING_DIRECTORIES, dirname(isolated)].filter(Boolean).join(delimiter)
for (const [name, dir] of [['DSH_HOME', 'dsh-home'], ['DSH_AGENTS_HOME', 'agents-home'], ['LOCALAPPDATA', 'local-app-data'],
    ['HOME', 'home'], ['APPDATA', 'app-data'], ['XDG_CONFIG_HOME', 'xdg-config']]) {
    process.env[name] = join(isolated, dir)
    mkdirSync(process.env[name])
}
process.env.USERPROFILE = process.env.HOME
process.env.GIT_CONFIG_GLOBAL = join(process.env.HOME, '.gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'
// 全局配置隔离以后，属主不同的被测仓库会被 Git 拒读；只把被测仓库本身信任回来。
const repo = sourceRepo(dirname(fileURLToPath(import.meta.url)))
writeFileSync(process.env.GIT_CONFIG_GLOBAL, repo ? `[safe]\n\tdirectory = ${repo.replaceAll('\\', '/')}\n` : '')
// 独立 --import 仍可用；正规入口由包的父进程清理，强杀测试子进程也能回收。
if (!ownedRoot) process.on('exit', () => rmSync(isolated, { recursive: true, force: true }))

register(resolver, { data: { root: root.trim(), extraPackages } })
}

function sourceRepo(dir) {
    for (let at = dir; ; at = dirname(at)) {
        if (existsSync(join(at, '.git'))) return at
        if (dirname(at) === at) return null
    }
}
