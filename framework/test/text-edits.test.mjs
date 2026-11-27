/**
 * text-edits：按片段改文本。每个 old 恰好一次才替换，整批要么全改要么全不改，不二次替换，保留 CRLF。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { applyEdits } from '../core/text-edits.js'

test('new 为空：等于删除', () => {
    assert.deepEqual(
        applyEdits('盒子里有一支笔和一块橡皮。', [{ old: '一支笔和', new: '' }]),
        { text: '盒子里有一块橡皮。' },
    )
})

test('old 出现多次：报 multiple', () => {
    assert.deepEqual(
        applyEdits('风来风去风还在。', [{ old: '风', new: '雨' }]),
        { error: { index: 0, reason: 'multiple', old: '风' } },
    )
})

test('多条里有一条对不上：整批不改，index 指向那一条', () => {
    const text = '小鸟停在枝头，小猫睡在门口。'
    const result = applyEdits(text, [
        { old: '小鸟', new: '燕子' },
        { old: '小兔', new: '白兔' },
        { old: '小猫', new: '花猫' },
    ])
    assert.deepEqual(result, { error: { index: 1, reason: 'missing', old: '小兔' } })
    assert.equal(text, '小鸟停在枝头，小猫睡在门口。')
})

test('两条在原文里重叠：报 overlap，下标较大的那一条', () => {
    assert.deepEqual(
        applyEdits('晨雾还没散开。', [
            { old: '晨雾还没散', new: '雾散了' },
            { old: '还没散开', new: '已经放晴' },
        ]),
        { error: { index: 1, reason: 'overlap', old: '还没散开' } },
    )
})

test('old 为空：报 empty', () => {
    assert.deepEqual(
        applyEdits('随便一句。', [{ old: '', new: '空' }]),
        { error: { index: 0, reason: 'empty', old: '' } },
    )
})

test('前一条的 new 里含有后一条的 old：不会被二次替换', () => {
    assert.deepEqual(
        applyEdits('甲乙丙丁。', [
            { old: '甲', new: '乙' },
            { old: '乙', new: '二' },
        ]),
        { text: '乙二丙丁。' },
    )
})

test('原文是 CRLF：跨行的片段按 LF 比对也能对上，改完仍是 CRLF，new 里的换行跟着变成 CRLF', () => {
    const text = '第一节\r\n旧的一句\r\n第三节\r\n'
    const result = applyEdits(text, [{ old: '旧的一句\n第三节', new: '新的一句\n补一行\n第三节' }])
    assert.equal(result.text, '第一节\r\n新的一句\r\n补一行\r\n第三节\r\n')
    assert.equal(applyEdits(text, [{ old: '不存在', new: 'x' }]).error.reason, 'missing')
})
