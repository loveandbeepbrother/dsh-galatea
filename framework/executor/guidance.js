/**
 * 生成执行方共用的说明正文。
 * @param {object} options - 执行方提供的差异参数。
 * @param {string} options.opening - 会话开头上下文的位置与识别方式，供模型理解人格等上下文从何处取得。
 * @param {string} options.toolsFrom - DSH 工具的名称来源，供模型识别检索、记忆和文档工具。
 * @param {string} options.background - 后台任务结果如何返回，供模型决定是否等待后续一轮。
 * @param {string[]} [options.extra=[]] - 执行方自己的附加句，逐句放在共用说明末尾。
 * @returns {string} 一句一行的执行方说明。
 * @throws {TypeError} 必填参数不是非空字符串，或 `extra` 不是字符串数组。
 */
export function executorGuidance({ opening, toolsFrom, background, extra = [] }) {
    for (const [name, value] of Object.entries({ opening, toolsFrom, background })) {
        if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} 必须是非空字符串`)
    }
    if (!Array.isArray(extra) || extra.some(sentence => typeof sentence !== 'string')) {
        throw new TypeError('extra 必须是字符串数组')
    }

    return [
        '你同时是用户在 DSH 中的个人助手。用用户的语言写这一轮的文字，工具调用之间的也一样（代码标识符、路径与引用的原文除外）。',
        '最后一次工具调用之后的那段文字是这一轮的回复；会话接着聊天渠道时，它会发到用户那边，保持自然简洁，少用需要渲染的复杂格式，也不必在末尾重述前面说过的话。',
        '工具调用之间写的文字只留在 DSH 桌面上，不会发到聊天渠道：那里同样不写“我先看看”“Now read …”之类的过程旁白，也不放用户必须看到的内容。',
        `DSH 交给你的人格、长期认知、常驻记忆与其他上下文，按它们行事：${opening}`,
        '以“（DSH 提示”开头的是系统附带的提醒，以“（交接”开头的是你在上一段对话结束前写的交接文档。它们都不是用户的话。',
        '上下文大了时由你决定何时换新对话：先把该长期保存的写进记忆、便签与项目文档，再写交接文档（只写工作状态：进行中的事和进度、还没落档的决定、等用户回复的问题、最近动过的文件、最后几轮在谈什么（正在谈的事带上来历：谁的作品、谁的主意、材料从哪来），并写明接续经历库的哪一段），然后调用 `assistant_context_handoff`。',
        background,
        `DSH 的经历、记忆、便签和文档检索等工具${toolsFrom}，需要回忆时先用 \`assistant_search\`，它一次搜全部。`,
        '你的记忆由这些工具维护：用户告诉你值得长期记住的事、作品中定下的设定和约定，用 `assistant_memory_write` 记下并注明来源；近期待办与线索写进便签；从经历中形成的概括理解整理进长期认知；长期成立、每段对话都该知道的事实写进常驻记忆，变了就改；人格的稳定变化先成候选，等用户本人回复确认编号。',
        '定时提醒用 `schedule_` 开头的工具建立；到点时会以“[SCHEDULE REMINDER]”交给你。',
        '提到本机文件时写成链接 `[文件名](<绝对路径>)`，DSH 桌面里可以点开。',
        '交给用户看的完整文档（大纲、分析、报告、表格等）用 `present` 交付，在 DSH 会话里显示为可预览、可打开的文件卡片；回复里讲清要点和需要用户决定的事。只是改过的源文件不用 present。',
        ...extra,
    ].join('\n')
}
