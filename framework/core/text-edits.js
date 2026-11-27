/**
 * 按片段修改心智文本（人格、长期认知、常驻记忆）、记忆、便签这一类文本。
 *
 * 规则：一组 `{ old, new }` 里，每个 `old` 都必须在改动之前的原文里恰好出现一次，
 * 彼此在原文里覆盖的区间不能重叠，`old` 不能是空字符串；全部满足才一次性替换（`new` 为空字符串就是删除）。
 * 替换结果与 edits 的顺序无关，后一条的 `old` 不会去匹配前一条刚写进去的 `new`。
 * 任何一条不满足，就整批一条都不改。
 *
 * 为什么整批不改：别人改了另一处不碍事；改的正好是同一句就会被挡下，
 * 不会把一半改动写进去、留下一个前后对不上的文本。
 *
 * 换行：原文是 CRLF（Windows 上的内容库常这样）时，按 LF 比对、替换，再还原成 CRLF。模型交的片段一律是 LF，
 * 不这样跨行的片段永远对不上，new 里的换行也会和原文混用。
 *
 * 这是纯函数：不读写文件、不碰 hash，也不 import 别的模块。
 *
 * @module @loveandbeepbrother/dsh-galatea/core/text-edits
 */

/**
 * 按片段改一段文本。
 * 规则：每个 old 必须在改之前的原文里恰好出现一次，彼此在原文里的区间不能重叠，old 不能为空字符串；
 * 全部满足才一次性替换（new 为空字符串就是删除）。替换结果与 edits 的顺序无关，后一条的 old 不会去匹配前一条刚写进去的 new。
 * 任何一条不满足，就整批不改。
 * @param {string} text - 原文
 * @param {Array<{ old: string, new: string }>} edits
 * @returns {{ text: string } | { error: { index: number, reason: 'empty' | 'missing' | 'multiple' | 'overlap', old: string } }}
 *   index 是出问题的那条在 edits 里的下标（从 0 开始）；只报第一个出问题的。
 *   overlap 报的是和前面某条重叠的、下标较大的那一条。
 */
export function applyEdits(text, edits) {
    if (typeof text !== 'string') {
        throw new TypeError('text 必须是字符串')
    }
    if (text.includes('\r\n')) {
        const lf = text => text.replace(/\r\n/g, '\n')
        if (!Array.isArray(edits) || edits.some(edit => edit === null || typeof edit !== 'object' || typeof edit.old !== 'string' || typeof edit.new !== 'string')) return applyEdits(lf(text), edits)
        const result = applyEdits(lf(text), edits.map(edit => ({ old: lf(edit.old), new: lf(edit.new) })))
        return result.error === undefined ? { text: result.text.replace(/\n/g, '\r\n') } : result
    }
    if (!Array.isArray(edits) || edits.length === 0) {
        throw new TypeError('edits 必须是非空数组')
    }
    for (const edit of edits) {
        if (edit === null || typeof edit !== 'object' || Array.isArray(edit)) {
            throw new TypeError('每条 edit 都必须是 { old, new } 对象')
        }
        if (typeof edit.old !== 'string' || typeof edit.new !== 'string') {
            throw new TypeError('每条 edit 的 old 和 new 都必须是字符串')
        }
    }

    const spans = []
    for (let index = 0; index < edits.length; index++) {
        const edit = edits[index]
        const { old } = edit
        if (old === '') {
            return { error: { index, reason: 'empty', old } }
        }
        let count = 0
        let first = -1
        for (let from = 0; ;) {
            const at = text.indexOf(old, from)
            if (at === -1) break
            if (count === 0) first = at
            count += 1
            if (count > 1) break
            from = at + 1
        }
        if (count === 0) {
            return { error: { index, reason: 'missing', old } }
        }
        if (count > 1) {
            return { error: { index, reason: 'multiple', old } }
        }
        const span = { start: first, end: first + old.length, newText: edit.new }
        for (const previous of spans) {
            if (span.start < previous.end && previous.start < span.end) {
                return { error: { index, reason: 'overlap', old } }
            }
        }
        spans.push(span)
    }

    spans.sort((a, b) => a.start - b.start)
    let result = ''
    let cursor = 0
    for (const span of spans) {
        result += text.slice(cursor, span.start) + span.newText
        cursor = span.end
    }
    result += text.slice(cursor)
    return { text: result }
}

/**
 * 把 applyEdits 报出的 error 写成一句中文，给工具结果用。
 * @param {{ index: number, reason: 'empty' | 'missing' | 'multiple' | 'overlap', old: string }} error
 * @returns {string}
 */
export function describeEditError(error) {
    const n = error.index + 1
    switch (error.reason) {
        case 'empty': return `第 ${n} 条的 old 是空的`
        case 'missing': return `第 ${n} 条的 old 在当前文本里找不到`
        case 'multiple': return `第 ${n} 条的 old 在当前文本里出现了不止一次，多带几个字让它只出现一次`
        case 'overlap': return `第 ${n} 条的 old 和前面某一条改的地方重叠`
    }
}