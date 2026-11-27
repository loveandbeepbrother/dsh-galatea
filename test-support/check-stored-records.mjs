/**
 * 升级核对：拿一个已经用过的 DSH home 里渠道存储域的全部记录，用当前代码的严格结构逐条校验。
 * 结构是严格的（`.strict()`），删了已发布的字段或收窄了取值，旧记录就过不了，渠道整个起不来；
 * 发布前用一个带旧数据的 home 跑一遍，命中 0 条才算过。
 *
 * 用法：node --import ./test-support/register.mjs test-support/check-stored-records.mjs <DSH home>
 * 装后核对也可传 --json <渠道域目录> 或 --sqlite <活路由的数据库路径>。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { channelTableSchemas } from '../message-channels/runtime.js'

const [source, path] = process.argv.slice(2)
if (source === undefined || (source.startsWith('--') && (!['--json', '--sqlite'].includes(source) || !path))) {
    throw new Error('用法：check-stored-records.mjs <DSH home> | --json <渠道域目录> | --sqlite <数据库路径>')
}

let checked = 0
const failures = []

function check(table, key, record) {
    const result = channelTableSchemas[table].safeParse(record)
    checked += 1
    if (!result.success) failures.push(`${table}/${key}：${result.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('；')}`)
}

function checkJson(root) {
    const entries = new Set(readdirSync(root))
    for (const table of Object.keys(channelTableSchemas)) {
        if (!entries.has(table)) continue
        const dir = join(root, table)
        for (const name of readdirSync(dir)) {
            if (!name.endsWith('.json')) continue
            const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'))
            check(table, name, raw && Object.hasOwn(raw, 'record') ? raw.record : raw)
        }
    }
}

function checkSqlite(path) {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
        db.exec('BEGIN')
        if (!db.prepare('SELECT version FROM units WHERE name = ?').get('galatea_channels')) {
            throw new Error(`没有渠道存储域：${path}`)
        }
        for (const table of Object.keys(channelTableSchemas)) {
            for (const { key, value } of db.prepare(`SELECT key, value FROM "u_galatea_channels_${table}"`).iterate()) {
                check(table, key, JSON.parse(value))
            }
        }
    } finally {
        db.close()
    }
}

if (source === '--sqlite') checkSqlite(path)
else checkJson(source === '--json' ? path : join(source, 'storages', 'galatea_channels'))
console.log(`核对 ${checked} 条记录，过不了的 ${failures.length} 条`)
for (const line of failures.slice(0, 20)) console.log('  ' + line)
process.exit(failures.length === 0 ? 0 : 1)
