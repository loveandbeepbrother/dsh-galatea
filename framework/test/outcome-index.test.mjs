/**
 * 核心：按轮读回复的索引。同一份日志问遍每一轮时不再每轮从头扫，且日志追加后结果会更新。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { defaultReply, endReasonOf, turnReply } from '../core/outcome.js'
import { HOOK_MESSAGE_SOURCE, STOP_SENTINEL } from '../core/hooks.js'

/** 固定种子的伪随机数，失败时能复现。 */
function random(seed) {
    let state = seed >>> 0
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0
        return state / 2 ** 32
    }
}

const reply = (turn, step, text, extra = {}) => ({ type: 'assistant/message', data: { turn, step, message: { role: 'assistant', content: text === null ? [] : [{ type: 'text', text }] }, ...extra } })
const toolReply = (turn, step) => ({ type: 'assistant/message', data: { turn, step, message: { role: 'assistant', content: [{ type: 'text', text: '先查一下' }, { type: 'tool-call', id: `call-${turn}-${step}` }] } } })
const hookMessage = turn => ({ type: 'user/message', data: { turn, source: { kind: HOOK_MESSAGE_SOURCE } } })
const userMessage = turn => ({ type: 'user/message', data: { turn, source: { kind: 'desktop' } } })
const end = (turn, kind) => ({ type: 'turn/end', data: { turn, reason: { kind } } })

/** 编一份日志：轮次大体按顺序，夹着乱序、重复结束、拦截、空回答、半截回答和不带轮次的事件。 */
function makeLog(seed, turns) {
    const next = random(seed)
    const pick = list => list[Math.floor(next() * list.length)]
    const events = []
    for (let turn = 0; turn < turns; turn += 1) {
        if (next() < 0.1) events.push(end(turn, 'completed'))
        events.push(userMessage(turn))
        const steps = 1 + Math.floor(next() * 4)
        for (let step = 0; step < steps; step += 1) {
            const roll = next()
            if (roll < 0.15) events.push(toolReply(turn, step))
            else if (roll < 0.25) events.push(reply(turn, step, null))
            else if (roll < 0.35) events.push(reply(turn, step, `半截 ${turn}-${step}`, { interrupted: true }))
            else if (roll < 0.45) events.push(reply(turn, step, STOP_SENTINEL))
            else events.push(reply(turn, step, `回答 ${turn}-${step}`))
            if (next() < 0.2) events.push(hookMessage(turn))
            if (next() < 0.1) events.push({ type: 'model/selection', data: {} })
            if (turn > 0 && next() < 0.05) events.push(reply(turn - 1, 9, `迟到 ${turn}`))
        }
        if (next() < 0.9) events.push(end(turn, pick(['completed', 'completed', 'max-tokens', 'aborted', 'error'])))
        if (next() < 0.05) events.push(end(turn, 'completed'))
    }
    events.push(undefined, null, { type: 'turn/end' })
    return events
}

test('同一份数组读过以后又追加了事件，读到的是追加后的', () => {
    const events = [userMessage(0), reply(0, 0, '第一段')]
    assert.equal(endReasonOf(events, 0), null)
    assert.deepEqual(defaultReply(events, 0), { kind: 'open' })
    events.push(hookMessage(0), reply(0, 1, '第二段'), end(0, 'completed'))
    assert.equal(endReasonOf(events, 0), 'completed')
    assert.deepEqual(turnReply(events, 0), { text: '第二段', final: '第二段', drafts: ['第一段'] })
})

test('问遍几千轮时，每一轮只读自己那一段，总读取量和日志长度同阶', () => {
    const plain = makeLog(5, 3000)
    let reads = 0
    const events = new Proxy(plain, {
        get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1
            return Reflect.get(target, key, receiver)
        },
    })
    for (let turn = 0; turn < 3000; turn += 1) defaultReply(events, turn)
    // 逐轮全扫时这里是轮数乘日志长度（约四千万次）；按轮索引只建一次，再加每轮自己的几条。
    assert.ok(reads < plain.length * 4, `读了 ${reads} 次，日志 ${plain.length} 条`)
})
