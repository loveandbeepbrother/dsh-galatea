import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout } from 'node:timers/promises'
import { descriptorOf } from '@deepseek-ai/dsh-storage-domain'

export function sqliteDomainPath(ctx, spec) {
    // rc.5 没有公开查询域路由和 SQLite 文件路径的接口。
    const config = ctx.storageDomain.config
    const route = config?.routes?.[spec.name] ?? config?.backend
    if (route === 'sqlite') return ctx.get('storage.backend.sqlite')?.path
}

function missingTables(path, descriptor, schemaVersion) {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 })
    try {
        if (db.prepare('PRAGMA user_version').get().user_version !== schemaVersion) return
        const lookup = db.prepare('SELECT name, type FROM sqlite_schema WHERE name = ? COLLATE NOCASE')
        for (const name of ['units', 'unit_globals']) {
            const object = lookup.get(name)
            if (object?.name !== name || object.type !== 'table') return
        }
        db.prepare('SELECT unit, value FROM unit_globals')
        const row = db.prepare('SELECT version FROM units WHERE name = ?').get(descriptor.name)
        if (row && row.version !== descriptor.version) return
        const tables = []
        for (const table of descriptor.tables) {
            const physical = `u_${descriptor.name}_${table}`
            const object = lookup.get(physical)
            if (!object) tables.push(table)
            else if (object.name !== physical || object.type !== 'table') return
            else db.prepare(`SELECT key, value FROM "${physical}"`)
        }
        if (!row || tables.length) {
            return { newDomain: !row, tables, journalMode: db.prepare('PRAGMA journal_mode').get().journal_mode }
        }
    } finally {
        db.close()
    }
}

async function createMissingTables(Backend, path, journalMode, descriptor) {
    // 上游 rc.5 没有 busy timeout 配置。释放失败连接后异步等锁，让同进程写者也能完成。
    const deadline = performance.now() + 5000
    for (;;) {
        const backend = new Backend({ path, openMode: 'create', journalMode })
        try {
            await backend.kv.open(descriptor)
            return
        } catch (error) {
            if ((error.errcode & 0xff) !== 5 || performance.now() >= deadline) throw error
        } finally {
            await backend.close()
        }
        await setTimeout(50)
    }
}

export async function openStorageDomain(ctx, spec, path) {
    try {
        return await ctx.storageDomain.open(spec)
    } catch (error) {
        if (error.code !== 'malformed-medium' || error.cause !== undefined || typeof path !== 'string' || !isAbsolute(path)) throw error
        const { SqliteStorageBackend, STORAGE_SQLITE_SCHEMA_VERSION } = await import('@deepseek-ai/dsh-storage-sqlite')
        const descriptor = descriptorOf(spec)
        let missing
        try {
            missing = missingTables(path, descriptor, STORAGE_SQLITE_SCHEMA_VERSION)
        } catch {
            throw error
        }
        if (!missing) throw error
        await createMissingTables(SqliteStorageBackend, path, missing.journalMode, descriptor)
        const detail = missing.newDomain ? '整个域' : missing.tables.join('、')
        ctx.logger.info(`SQLite 存储域 ${spec.name} 已补建：${detail}`)
        return ctx.storageDomain.open(spec)
    }
}
