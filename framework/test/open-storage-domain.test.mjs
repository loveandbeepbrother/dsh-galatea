import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { z } from 'zod'
import { openStorageDomain, sqliteDomainPath } from '../core/open-storage-domain.js'

let Sqlite = null
try {
    Sqlite = await import('@deepseek-ai/dsh-storage-sqlite')
} catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
}

const table = Domain.domainTable(z.string())
const oldSpec = Domain.defineDomain({ name: 'sample', version: 1, tables: { old: table } })
const spec = Domain.defineDomain({ name: 'sample', version: 1, tables: { old: table, added: table } })
const other = Domain.defineDomain({ name: 'another', version: 1, tables: { added: table } })

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-open-storage-'))
    const ctx = new Context()
    const logs = []
    t.after(async () => {
        try { await ctx.fiber.dispose() }
        finally { rmSync(dir, { recursive: true, force: true }) }
    })
    const path = join(dir, 'data.sqlite')
    const host = async (database = path) => {
        await ctx.plugin(Storage)
        await ctx.plugin(Sqlite, { path: database, openMode: 'existing' })
        await ctx.plugin(Domain, { backend: 'sqlite' })
        let consumer
        await ctx.plugin({ inject: ['storageDomain'], apply: scope => { consumer = scope } })
        return {
            storageDomain: consumer.storageDomain,
            get: consumer.get.bind(consumer),
            logger: { info: message => logs.push(message) },
        }
    }
    return { dir, path, host, logs }
}

async function seed(path, spec = oldSpec) {
    const backend = new Sqlite.SqliteStorageBackend({ path, openMode: 'create', journalMode: 'wal' })
    try {
        await backend.kv.open(Domain.descriptorOf(spec))
        const db = new DatabaseSync(path)
        try { db.prepare('INSERT INTO u_sample_old VALUES (?, ?)').run('old-key', '"kept"') }
        finally { db.close() }
    } finally {
        await backend.close()
    }
}

function hasTable(path, name) {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
        return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name))
    } finally {
        db.close()
    }
}

test('非 SQLite 后端时 sqliteDomainPath 返回 undefined，openStorageDomain 正常打开域', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-open-storage-json-'))
    const ctx = new Context()
    t.after(async () => {
        try { await ctx.fiber.dispose() }
        finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) }
    })
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root: dir })
    await ctx.plugin(Domain, { backend: 'json' })
    let consumer
    await ctx.plugin({ inject: ['storageDomain'], apply: scope => { consumer = scope } })
    const hostCtx = { storageDomain: consumer.storageDomain, get: consumer.get.bind(consumer), logger: { info() {} } }
    assert.equal(sqliteDomainPath(hostCtx, spec), undefined)
    const opened = await openStorageDomain(hostCtx, spec, undefined)
    await opened.table('old').put('k', 'v')
    assert.equal(opened.table('old').get('k'), 'v')
})

test('现有域的缺表补建后重新打开，旧记录保留', async t => {
    if (!Sqlite) return t.skip('官方 DSH 未安装 @deepseek-ai/dsh-storage-sqlite')
    const { path, host, logs } = fixture(t)
    await seed(path)
    const ctx = await host()
    const opened = await openStorageDomain(ctx, spec, sqliteDomainPath(ctx, spec))
    assert.equal(opened.table('old').get('old-key'), 'kept')
    assert.equal(hasTable(path, 'u_sample_added'), true)
    assert.deepEqual(logs, ['SQLite 存储域 sample 已补建：added'])
})

test('缺整个域时补建单位和表', async t => {
    if (!Sqlite) return t.skip('官方 DSH 未安装 @deepseek-ai/dsh-storage-sqlite')
    const { path, host, logs } = fixture(t)
    await seed(path)
    const ctx = await host()
    await openStorageDomain(ctx, other, path)
    assert.equal(hasTable(path, 'u_another_added'), true)
    assert.deepEqual(logs, ['SQLite 存储域 another 已补建：整个域'])
})

test('域版本不符时报原错，保留库文件', async t => {
    if (!Sqlite) return t.skip('官方 DSH 未安装 @deepseek-ai/dsh-storage-sqlite')
    const { path, host, logs } = fixture(t)
    await seed(path, Domain.defineDomain({ ...oldSpec, version: 2 }))
    const before = readFileSync(path)
    const ctx = await host()
    await assert.rejects(openStorageDomain(ctx, spec, path), { code: 'version-mismatch' })
    assert.deepEqual(readFileSync(path), before)
    assert.deepEqual(logs, [])
})

test('库缺失时报原错，保留缺失状态', async t => {
    if (!Sqlite) return t.skip('官方 DSH 未安装 @deepseek-ai/dsh-storage-sqlite')
    const { path, host } = fixture(t)
    await assert.rejects(openStorageDomain(await host(), spec, path), { code: 'malformed-medium' })
    assert.equal(existsSync(path), false)
})

test('主后端已在使用同一库时等写锁释放再补表', async t => {
    if (!Sqlite) return t.skip('官方 DSH 未安装 @deepseek-ai/dsh-storage-sqlite')
    const { path, host } = fixture(t)
    await seed(path)
    const ctx = await host()
    await ctx.storageDomain.open(oldSpec).then(domain => domain.close())
    const writer = new DatabaseSync(path)
    writer.exec('BEGIN IMMEDIATE')
    const release = setTimeout(150).then(() => writer.exec('COMMIT'))
    try {
        await openStorageDomain(ctx, spec, path)
        assert.equal(writer.isTransaction, false)
        assert.equal(hasTable(path, 'u_sample_added'), true)
    } finally {
        await release
        writer.close()
    }
})

test('传副本路径时，只补副本', async t => {
    if (!Sqlite) return t.skip('官方 DSH 未安装 @deepseek-ai/dsh-storage-sqlite')
    const { dir, path, host } = fixture(t)
    await seed(path)
    const before = readFileSync(path)
    const copy = join(dir, 'copy.sqlite')
    copyFileSync(path, copy)
    await openStorageDomain(await host(copy), spec, copy)
    assert.equal(hasTable(copy, 'u_sample_added'), true)
    assert.deepEqual(readFileSync(path), before)
})

test('缺上游元数据表不是可补建的域缺表', async t => {
    if (!Sqlite) return t.skip('官方 DSH 未安装 @deepseek-ai/dsh-storage-sqlite')
    const { path, host } = fixture(t)
    await seed(path)
    const db = new DatabaseSync(path)
    db.exec('DROP TABLE unit_globals')
    db.close()
    const before = readFileSync(path)
    await assert.rejects(openStorageDomain(await host(), spec, path), { code: 'malformed-medium' })
    assert.deepEqual(readFileSync(path), before)
})
