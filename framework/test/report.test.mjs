/**
 * 核心异常出口的独立留存与热重载转交。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createReports } from '../core/report.js'

test('卸载以后本实例报的照样送到：有消费方的别的实例接手，没有就进共用留存，不交给自己没退订的消费方', () => {
    const shared = { carry: [], unconsumed: 0, instances: [] }
    const oldReports = createReports(null, () => 1, { shared })
    const oldReceived = []
    oldReports.onReport(entry => oldReceived.push(entry.kind))
    oldReports.dispose()
    oldReports.report('probe/late-carry', { text: '卸载后报的，还没有新实例' })
    assert.deepEqual(shared.carry.map(item => item.entry.kind), ['probe/late-carry'])

    const newReports = createReports(null, () => 2, { shared })
    const newReceived = []
    newReports.onReport(entry => newReceived.push(entry.kind))
    oldReports.report('probe/late-forward', { text: '卸载后报的，新实例已有消费方' })
    assert.deepEqual(newReceived, ['probe/late-carry', 'probe/late-forward'])
    assert.deepEqual(oldReceived, [])
    newReports.dispose()
})

test('转交的那条由接手的实例记进“没人接手”；卸载的实例不记；留存交出去时由接手的实例记', () => {
    const shared = { carry: [], unconsumed: 0, instances: [] }
    const oldReports = createReports(null, () => 1, { shared })
    oldReports.report('probe/carried', { text: '没有任何消费方时报的' })
    assert.deepEqual(oldReports.unhandled().map(item => item.kind), ['probe/carried'])
    oldReports.dispose()

    const newReports = createReports(null, () => 2, { shared })
    const watched = []
    newReports.onReport(entry => watched.push(entry.kind), { takes: [] })
    assert.deepEqual(watched, ['probe/carried'])
    assert.deepEqual(newReports.unhandled().map(item => item.kind), ['probe/carried'])

    oldReports.report('probe/forwarded', { text: '卸载以后报的' })
    assert.deepEqual(watched, ['probe/carried', 'probe/forwarded'])
    assert.deepEqual(newReports.unhandled().map(item => item.kind).sort(), ['probe/carried', 'probe/forwarded'])
    assert.deepEqual(oldReports.unhandled().map(item => item.kind), ['probe/carried'])
    newReports.dispose()
})
