/**
 * CLI 执行方每一轮交给 agy 的两种文字（`cli/prompt.js`）。
 *
 * 测试数据都是编的：路径、文件、交接文档和提示都是随手写的句子。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { ACCOUNT_PRODUCT_NOTE, CONTEXT_LEAD, NOTE_LEAD, PRODUCT_NOTE, imageLine, isCompactCommand, userText } from '../prompt.js'

test('isCompactCommand：认单独一条 /compact 与 /压缩，不认别的写法、参考轮和没有命令文字的轮', () => {
    assert.equal(isCompactCommand({ commandText: '/compact' }), true)
    assert.equal(isCompactCommand({ commandText: ' /压缩 ' }), true)
    assert.equal(isCompactCommand({ commandText: '/compact 保留文件列表' }), true)
    assert.equal(isCompactCommand({ commandText: '/COMPACT' }), true)

    assert.equal(isCompactCommand({ commandText: '/compacting' }), false)
    assert.equal(isCompactCommand({ commandText: '请 /compact' }), false)
    assert.equal(isCompactCommand({ commandText: '/compact', reference: true }), false)
    assert.equal(isCompactCommand({ commandText: null }), false)
    assert.equal(isCompactCommand({}), false)
})

test('userText：只有输入时就是输入本身，系统转交的按序排在开头顶一句后面，补问代替输入，图片写路径，空的不留空行', () => {
    const blocks = [{ type: 'text', text: '把 forward.js 那段读一下' }]
    assert.equal(userText({ blocks }), '把 forward.js 那段读一下')

    const full = userText({
        blocks,
        handoff: '（交接）上次在改 forward.js，还没跑测试。',
        history: '以下是这段对话在交给你之前的记录：\n用户：先看 forward.js',
        attachments: ['附提醒：这条消息是十分钟前发的。'],
        started: '这一轮开始时的提示。',
        notes: ['「常驻记忆」改过了。', ''],
    })
    const expectedSystem = [
        '（交接）上次在改 forward.js，还没跑测试。',
        '以下是这段对话在交给你之前的记录：\n用户：先看 forward.js',
        '附提醒：这条消息是十分钟前发的。',
        '这一轮开始时的提示。',
        `${NOTE_LEAD}「常驻记忆」改过了。`,
    ].join('\n\n')
    assert.equal(full, `${CONTEXT_LEAD}\n${expectedSystem}\n\n把 forward.js 那段读一下`)
    assert.equal(full.includes(`${NOTE_LEAD}${NOTE_LEAD}`), false)
    assert.equal(full.includes('\n\n\n'), false)

    const reasked = userText({ blocks, reask: '请回答我的上一条消息。' })
    assert.equal(reasked, '请回答我的上一条消息。')

    const withImage = userText({
        blocks: [{ type: 'image', attachment: { name: 'img.png' } }, { type: 'text', text: '这张图里是什么' }],
        imagePath: () => 'D:\\demo\\img.png',
    })
    assert.equal(withImage, '[图片附件（只读，请用 read_file 读取查看内容）：D:\\demo\\img.png]\n\n这张图里是什么')

    const emptyParts = userText({ blocks, handoff: '', history: '', attachments: ['', undefined], started: '', notes: [] })
    assert.equal(emptyParts, '把 forward.js 那段读一下')
})

test('imageLine：提示先用 read_file，取不到路径时说明原因并调用报告回调', () => {
    const block = { type: 'image', attachment: { name: 'development_fake.png' } }
    const missing = []
    const report = (...args) => missing.push(args)
    assert.equal(imageLine(block, () => 'D:\\demo\\img.png', report), '[图片附件（只读，请用 read_file 读取查看内容）：D:\\demo\\img.png]')
    assert.deepEqual(missing, [])
    assert.equal(imageLine(block, () => '', report), '[图片附件读取失败：取不到可读的附件文件；请直接告知用户这张图片未能送达，不要假装看到了图片]')
    assert.deepEqual(missing, [[block, '取不到可读的附件文件']])
    assert.match(userText({ blocks: [{ type: 'image' }] }), /图片附件读取失败：消息缺少图片附件引用/)
    for (const note of [PRODUCT_NOTE, ACCOUNT_PRODUCT_NOTE]) assert.match(note, /先用 read_file 读取该路径查看图片内容再回答/)
})
