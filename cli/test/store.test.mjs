/**
 * CLI 执行方：配置的默认值、存储域的执行绑定和闸门记录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { bindingSchema, createStore } from '../store.js'

/** 内存里的存储域：表是 Map。 */
function memoryDomain() {
    const tables = new Map()
    return {
        table(name) {
            if (!tables.has(name)) tables.set(name, new Map())
            const table = tables.get(name)
            return {
                get: id => table.get(id),
                put: async (id, value) => { table.set(id, value) },
                delete: async id => { table.delete(id) },
                entries: () => table.entries(),
            }
        },
    }
}

test('执行绑定：第一次建时补齐空的几项，之后只改给的几项、记下更新时间；结构不对就抛错', async () => {
    let clock = 1000
    const store = createStore(memoryDomain(), { now: () => clock })
    assert.equal(store.binding('s-1'), undefined)
    const first = await store.patch('s-1', { driver: 'agy', conversationKey: 'key-1' })
    assert.deepEqual(first, { driver: 'agy', conversationKey: 'key-1', conversationId: null, lastMessageId: null, handoff: null, knownBoundary: null, usage: null, runningSince: null, updatedAt: 1000 })
    clock = 2000
    const second = await store.patch('s-1', { conversationId: 'conv-1', runningSince: 1500 })
    assert.equal(second.conversationKey, 'key-1', '没给的项不动')
    assert.equal(second.conversationId, 'conv-1')
    assert.equal(second.updatedAt, 2000)
    assert.deepEqual(store.binding('s-1'), second)
    await assert.rejects(store.patch('s-2', { conversationKey: 'key-2' }), '没有绑定时要给 driver')
    await assert.rejects(store.patch('s-1', { surprise: true }), '不认识的字段不收')
    assert.equal(bindingSchema.safeParse({ ...second, usage: { tokens: 12, window: 1_000_000, epoch: 0 } }).success, true)
})

test('连续超时计数兼容旧绑定，支持复位，拒绝负数或小数', async () => {
    const store = createStore(memoryDomain())
    const base = await store.patch(1, { driver: 'agy', conversationKey: 'key', conversationId: 'conv' })
    assert.equal(base.consecutiveTimeouts, undefined)
    await store.patch(1, { consecutiveTimeouts: 2 })
    assert.equal(store.binding('1').consecutiveTimeouts, 2)
    const reset = await store.patch('1', { consecutiveTimeouts: 0 })
    assert.equal(reset.conversationId, 'conv')
    assert.equal(reset.consecutiveTimeouts, 0)
    await assert.rejects(store.patch('1', { consecutiveTimeouts: -1 }))
    await assert.rejects(store.patch('1', { consecutiveTimeouts: 1.5 }))
})

test('等待项以会话为键保存，重开接口仍可读取和删除', async () => {
    const domain = memoryDomain()
    const store = createStore(domain)
    await store.putWaiter(1, { since: 100, reason: 'slot' })
    await store.putWaiter(1, { since: 100, reason: 'memory' })
    await assert.rejects(store.putWaiter(2, { since: 110, reason: 'turn' }))
    const reopened = createStore(domain)
    assert.deepEqual(reopened.waiters(), [{ sessionId: '1', since: 100, reason: 'memory' }])
    await reopened.deleteWaiter('1')
    assert.deepEqual(store.waiters(), [])
})
