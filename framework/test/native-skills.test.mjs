/**
 * 核心：原生会话按名单收 skill 目录。`filterSkillCatalog` 只留名单里的条目、空名单清空并写明、
 * 没人管的会话（名单不是数组）不动、认不出的格式原样交回并标记。会话号、skill 名、正文都是编的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { filterSkillCatalog, SKILL_CATALOG_KIND } from '../core/native-skills.js'

/** 三条编造的目录条目。 */
const ENTRIES = [
    { name: 'demo-a', description: '第一个示例 skill' },
    { name: 'demo-b', description: '第二个示例 skill & 说明' },
    { name: 'demo-c', description: '第三个示例 skill' },
]

/** 按上游 `tool-skill` 的真实格式造一条目录消息。 */
function catalogMessage(entries, { update = false } = {}) {
    const lines = entries.map(entry => `- \`${entry.name}\`: ${entry.description}`)
    const text = [
        '<system-reminder>',
        update
            ? 'The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:'
            : 'A skill is a reusable set of task-specific instructions. The following skills are available in this session:',
        '',
        '<available_skills>',
        ...lines,
        '</available_skills>',
        '',
        update
            ? 'Use only names in this replacement catalog. If the user names a listed skill, or the task clearly matches its description, call the `skill` tool with the exact name before acting.'
            : "If the user names a skill, or the task clearly matches a skill's description, call the `skill` tool with the exact skill name before taking task actions.",
        'A user may also invoke a skill directly; its <skill_content> block then appears in this conversation. Follow it, and do not call the `skill` tool again for that skill.',
        '</system-reminder>',
    ].join('\n')
    return {
        id: 'm-catalog',
        content: [{ type: 'text', text }],
        source: { kind: SKILL_CATALOG_KIND, form: 'catalog', ...update === false ? {} : { update: true }, entries },
    }
}

/** 目录消息正文的文字。 */
function textOf(message) {
    return message.content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
}

test('filterSkillCatalog：名单内的留下、名单外的去掉，原文不动、目录消息的字样留着', () => {
    const original = catalogMessage(ENTRIES)
    const result = filterSkillCatalog(original, ['demo-a', 'demo-c'])
    assert.equal(result.unknown, false)
    assert.deepEqual(result.message.source.entries, ENTRIES, 'entries 留着全部条目：上游按它算摘要，收窄了会每一步重发目录')
    const text = textOf(result.message)
    assert.ok(text.includes('`demo-a`'), '名单内的还在')
    assert.ok(text.includes('`demo-c`'), '名单内的还在')
    assert.ok(!text.includes('demo-b'), '名单外的去掉了')
    assert.ok(text.includes('<available_skills>') && text.includes('</available_skills>'), '目录的框子还在')
    // 原文没被改，交回的是新消息。
    assert.equal(result.message !== original, true)
    assert.deepEqual(original.source.entries, ENTRIES)
})

test('filterSkillCatalog：空名单一条不留，消息留着、写明这个会话不能用 skill', () => {
    const result = filterSkillCatalog(catalogMessage(ENTRIES), [])
    assert.equal(result.unknown, false)
    assert.deepEqual(result.message.source.entries, ENTRIES)
    assert.ok(textOf(result.message).includes('这个会话不能用 skill'))
})

test('filterSkillCatalog：名单是 undefined（没人管这个会话）不动，原样交回', () => {
    const original = catalogMessage(ENTRIES)
    const result = filterSkillCatalog(original, undefined)
    assert.equal(result.unknown, false)
    assert.equal(result.message, original)
})

test('filterSkillCatalog：认不出的格式原样交回并标记 unknown（条目不是数组、条目缺字段）', () => {
    const noEntries = {
        id: 'm-1',
        content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }],
        source: { kind: SKILL_CATALOG_KIND, form: 'catalog', entries: '不是数组' },
    }
    const badEntry = {
        id: 'm-2',
        content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }],
        source: { kind: SKILL_CATALOG_KIND, form: 'catalog', entries: [{ name: 'demo-a' }] },
    }
    for (const message of [noEntries, badEntry]) {
        const result = filterSkillCatalog(message, ['demo-a'])
        assert.equal(result.unknown, true, JSON.stringify(message.source))
        assert.equal(result.message, message, '认不出就原样交回，不猜着删')
    }
})

test('filterSkillCatalog：更新目录（update）也照名单收，描述里的 & 转义不丢', () => {
    const result = filterSkillCatalog(catalogMessage(ENTRIES, { update: true }), ['demo-b'])
    assert.equal(result.unknown, false)
    assert.deepEqual(result.message.source.entries, ENTRIES)
    assert.equal(result.message.source.update, true)
    const text = textOf(result.message)
    assert.ok(text.includes('`demo-b`'))
    assert.ok(text.includes('第二个示例 skill &amp; 说明'), '描述里的 & 按上游规则转义')
    assert.ok(text.includes('The available skill catalog changed'), '更新目录的开头留着')
})
