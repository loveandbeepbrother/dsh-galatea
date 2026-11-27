/** development_fake 值提供者；真实设置服务和严格存储 schema，不联网。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createSettings, settingsTables } from '../core/settings.js'

function setup() {
    const tables = Object.fromEntries(Object.entries(settingsTables).map(([name, spec]) => {
        const rows = new Map()
        return [name, { get: key => rows.get(key), put: async (key, value) => { rows.set(key, spec.valueSchema.parse(value)) }, delete: async key => rows.delete(key), rows }]
    }))
    const settings = createSettings({ table: name => tables[name] }, { sessions: { projectOf: () => null }, sessionExists: () => true, projectExists: () => true, report() {} })
    let value = 'development_fake/old'
    const spec = { name: 'sample.model', describe: 'model menu item as <provider>/<model>', levels: ['session'], effect: '下一轮或下一次新对话生效。', validate: () => {}, read: () => value, write: (_id, next) => { value = next; return { applied: 'now', note: '下一轮生效。' } } }
    const by = { kind: 'session', role: 'hub', sessionId: 'hub' }
    return { settings, tables, spec, set: next => settings.execute({ action: 'set', scope: 'session', id: 'sample', name: spec.name, value: next }, by), by }
}

test('read/write 项只读真相源，不写设置表，set 留一条带 applied 的变更', async () => {
    const { settings, tables, spec, set, by } = setup()
    settings.declare(spec)
    assert.deepEqual(await settings.resolve('sample', spec.name), { value: 'development_fake/old', source: 'session' })
    assert.equal(settings.resolveSync('sample', spec.name).value, 'development_fake/old')
    const result = await set('development_fake/new')
    assert.equal(result.applied, 'now')
    assert.equal(result.note, '下一轮生效。')
    assert.equal((await settings.execute({ action: 'show', scope: 'session', id: 'sample' }, by)).items[0].value, 'development_fake/new')
    assert.equal(tables.settings.rows.size, 0)
    assert.deepEqual([...tables.setting_changes.rows.values()].map(({ from, to, applied }) => ({ from, to, applied })), [{ from: { value: 'development_fake/old' }, to: { value: 'development_fake/new' }, applied: 'now' }])
})

test('read/write 必须成对、都是函数且只能是会话级，clear 明确拒绝', async () => {
    const { settings, spec, by } = setup()
    for (const patch of [{ read: undefined }, { write: undefined }, { read: 1 }, { write: 1 }, { levels: [] }, { levels: ['project'] }, { levels: ['session', 'project'] }]) {
        assert.throws(() => settings.declare({ ...spec, ...patch }), /read|write|会话/)
    }
    settings.declare(spec)
    await assert.rejects(settings.execute({ action: 'clear', scope: 'session', id: 'sample', name: spec.name }, by), /不支持清除/)
})

test('异步 read 使用 resolve/show，resolveSync 拒绝；write 失败不通知且无 applied 成功记录', async () => {
    const { settings, tables, spec, set, by } = setup()
    settings.declare({ ...spec, read: async () => 'development_fake/live', write: async () => { throw new Error('development_fake write failure') } })
    assert.throws(() => settings.resolveSync('sample', spec.name), /read.*异步/)
    assert.equal((await settings.execute({ action: 'show', scope: 'session', id: 'sample' }, by)).items[0].value, 'development_fake/live')
    const events = []
    settings.onChange(spec.name, event => events.push(event))
    await assert.rejects(set('development_fake/new'), /write failure/)
    assert.deepEqual(events, [])
    assert.equal(tables.settings.rows.size, 0)
    assert.ok([...tables.setting_changes.rows.values()].every(row => row.applied === undefined))
})
