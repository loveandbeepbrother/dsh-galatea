/**
 * 原生会话的活动：在跑、空闲、不存在的会话；后台任务按主人和状态算；拿不到 jobs 服务；最后一次输出的时刻取较大的，没记过是 null。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createNativeActivity } from '../core/native-activity.js'

/** 假 Agent 注册表：`statuses` 里有的会话交回带 `status` 的 Agent，没有的是不存在。 */
function fakeAgents(statuses) {
    return { get: id => (Object.hasOwn(statuses, String(id)) ? { session: { id }, status: statuses[String(id)] } : undefined) }
}

/** 假后台任务服务：一个会话的后台任务由 `listOf` 给。 */
function fakeJobs(listOf) {
    return { list: sessionId => listOf(String(sessionId)) }
}

test('在跑的会话 busy 是 true，空闲的和不存在的是 false', () => {
    const activity = createNativeActivity({ agents: fakeAgents({ 'S-1': 'running', 'S-2': 'idle' }), jobs: () => undefined })
    assert.deepEqual(activity.activity('S-1'), { background: 0, backgroundJobs: [], lastOutputAt: null, busy: true })
    assert.deepEqual(activity.activity('S-2'), { background: 0, backgroundJobs: [], lastOutputAt: null, busy: false })
    assert.deepEqual(activity.activity('S-3'), { background: 0, backgroundJobs: [], lastOutputAt: null, busy: false })
})

test('后台任务只数主人是这个会话、还在跑的：running、stopping 算，别的会话、没有主人、已经结束的都不算', () => {
    const jobs = () => fakeJobs(id => id !== 'S-1' ? [] : [
        { id: 'job-1', owner: 'S-1', status: 'running', kind: 'shell', label: ` 命令\r\n${'x'.repeat(205)}`, startedAt: 1000 },
        { id: 2, owner: 'S-1', status: 'stopping', startedAt: Infinity },
        { id: 'job-3', owner: 'S-1', status: 'completed' },
        { id: 'job-4', owner: 'S-1', status: 'killed' },
        { id: 'job-5', owner: 'S-1', status: 'failed' },
        { id: 'job-6', owner: 'S-2', status: 'running' },
        { id: 'job-7', status: 'running' },
    ])
    const activity = createNativeActivity({ agents: fakeAgents({ 'S-1': 'idle' }), jobs })
    assert.deepEqual(activity.activity('S-1'), {
        background: 2,
        backgroundJobs: [
            { id: 'job-1', source: 'jobs-local', kind: 'shell', summary: `命令 ${'x'.repeat(196)}…`, startedAt: 1000 },
            { id: '2', source: 'jobs-local', kind: 'job', summary: '', startedAt: null },
        ],
        lastOutputAt: null,
        busy: false,
    })
    assert.deepEqual(activity.activity('S-2'), { background: 0, backgroundJobs: [], lastOutputAt: null, busy: false })
})

test('noteOutput 取较大的时刻；没记过和忘掉以后是 null', () => {
    const activity = createNativeActivity({ agents: fakeAgents({}), jobs: () => undefined, now: () => 500 })
    activity.noteOutput('S-1', 1000)
    assert.equal(activity.activity('S-1').lastOutputAt, 1000)
    activity.noteOutput('S-1', 700)
    assert.equal(activity.activity('S-1').lastOutputAt, 1000, '小的时刻不盖掉大的')
    activity.noteOutput('S-1', 1200)
    assert.equal(activity.activity('S-1').lastOutputAt, 1200)
    activity.noteOutput('S-2', undefined)
    assert.equal(activity.activity('S-2').lastOutputAt, 500, '没给时刻时用现在')
    activity.forget('S-1')
    assert.equal(activity.activity('S-1').lastOutputAt, null)
})
