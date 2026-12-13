import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatDecisionBatch, formatDecisionRelay } from '../relay.js'

const decide = {
    id: 'decide-18',
    revision: 3,
    title: '内劲翻倍',
    proposal: {
        question: '被破韧时内劲是否翻倍？',
        why: '任务里的文档和代码对不上。',
        options: [
            { id: 'A', title: '改成翻倍', consequence: '处决的伤害提高', cost: '改代码并重新测试' },
            { id: 'B', title: '维持现在', consequence: '处决的伤害不变', cost: '补一行文档' },
        ],
        recommendation: { option: 'A', reason: '符合原来定下的规则' },
    },
}

test('手机文字按原型排列问题、选项、建议、要点和被挡任务', () => {
    const item = {
        ...decide,
        proposal: {
            ...decide.proposal,
            summary: '现在扣 404 气血，选 A 后扣 808。',
            background: '| 现在 | 改后 |\n| --- | --- |\n| 404 | 808 |',
        },
        relations: { blocks: ['task-15', 'task-16', 'task-missing'] },
    }
    const board = [{ id: 'task-16', title: '更新说明' }, { id: 'task-15', title: '落实伤害计算' }]

    assert.deepEqual(formatDecisionRelay(item, board), {
        id: 'decide-18', shortId: '18', revision: 3,
        text: [
            '【待拍板 18】被破韧时内劲是否翻倍？（第 3 版）',
            '为什么现在定：任务里的文档和代码对不上。',
            '',
            'A 改成翻倍 · 制作人建议',
            '后果：处决的伤害提高',
            '代价：改代码并重新测试',
            'B 维持现在',
            '后果：处决的伤害不变',
            '代价：补一行文档',
            '',
            '要点：现在扣 404 气血，选 A 后扣 808。',
            '挡住：task-15 落实伤害计算，task-16 更新说明',
            '全文见桌面 Team 面板。',
        ].join('\n'),
    })
})

test('摘要缺省时只取背景纯文本首 160 字，有表格时省略要点', () => {
    const prose = '伤害🌟'.repeat(70)
    const item = { ...decide, proposal: { ...decide.proposal, background: `## **${prose}**` } }
    const extract = item => formatDecisionRelay(item).text.split('\n').find(line => line.startsWith('要点：'))
    assert.equal(extract(item), `要点：${[...prose].slice(0, 160).join('')}`)
    for (const table of ['| 现在 | 改后 |\n| --- | --- |', '现在 | 改后\n:--- | ---:', '| 现在 |\n| --- |']) {
        assert.equal(extract({ ...decide, proposal: { ...decide.proposal, background: table } }), undefined)
    }
})

test('转发将 Markdown 转成纯文字，并移除本机路径和引用目标', () => {
    const item = {
        ...decide,
        proposal: {
            ...decide.proposal,
            question: '## **要在 C# 中调整吗？**',
            why: String.raw`看D:\内部\草案.md，检查 /home/prod/private.md 和 \\server\share\notes.txt。`,
            background: '[变更说明](file:///C:/work/private.md) 已写好。https://example.com/team 可公开查看。',
            refs: [{ kind: 'code', label: '调整细节', target: 'Z:/work/references.md' }],
        },
    }
    const { text } = formatDecisionRelay(item)
    assert.match(text, /【待拍板 18】要在 C# 中调整吗？（第 3 版）/)
    assert.match(text, /要点：变更说明 已写好。https:\/\/example\.com\/team 可公开查看。/)
    assert.doesNotMatch(text, /##|\*\*|file:\/\/|内部|草案\.md|private\.md|notes\.txt|references\.md/)
})

test('旧卡按标题、问题、原因和按行写的选项生成纯文本', () => {
    const item = {
        id: 'decide-legacy', revision: 7, title: '旧卡标题',
        fields: { question: '要继续使用这套数值吗？', why: '已经到了联调。', options: '- **A 保留**\r\n\r\n- B 调整' },
    }
    assert.deepEqual(formatDecisionRelay(item), {
        id: 'decide-legacy', shortId: 'decide-legacy', revision: 7,
        text: '【待拍板 decide-legacy】旧卡标题（第 7 版）\n要定的问题：要继续使用这套数值吗？\n为什么现在定：已经到了联调。\n\nA 保留\nB 调整\n\n全文见桌面 Team 面板。',
    })
})

test('批次开场按转发顺序列紧凑编号并给出可用的回复示例', () => {
    const items = [decide, { ...decide, id: 'decide-19' }]
    const batch = formatDecisionBatch('示例项目', items)
    assert.equal(batch.batchIntro, '示例项目 有 2 条要你拍板：18、19。一条回一个字母就行，可以一起回，比如“18A 19B”；想加意见就跟在后面。')
    assert.deepEqual(batch.relays, items.map(item => formatDecisionRelay(item)))

    const legacy = { id: 'decide-old', revision: 1, title: '旧卡' }
    const legacyBatch = formatDecisionBatch('示例项目', [legacy])
    assert.match(legacyBatch.batchIntro, /1 条要你拍板：decide-old。一条回一个选项或写下你的决定/)
    assert.deepEqual(legacyBatch.relays, [formatDecisionRelay(legacy)])
    assert.deepEqual(formatDecisionBatch('示例项目', []), { batchIntro: '示例项目 没有要你拍板的事项。', relays: [] })
})
