/** 将任意错误值描述成有界、非空的一行；只用于展示和记录，不用于判断或去重。 */
export function describeError(error) {
    const limit = 1200
    const seen = new Set()
    const line = value => String(value).replace(/\s+/gu, ' ').trim().slice(0, limit)
    const typeOf = value => {
        try { return line(Object.prototype.toString.call(value).slice(8, -1)) || typeof value }
        catch { return typeof value }
    }
    function describe(value, depth) {
        try {
            if (typeof value === 'string') return line(value) || '空的错误文字'
            if (value === null || value === undefined) return `没有错误对象（${value}）`
            if (typeof value !== 'object') return line(value) || typeOf(value)
            const type = typeOf(value)
            if (seen.has(value) || depth > 3) return type
            seen.add(value)
            try {
                const code = value.code == null ? '' : line(value.code)
                let text = (value.message == null ? '' : line(value.message)) || code || (value.name == null ? '' : line(value.name)) || type
                if (code && !text.includes(code)) text += `（${code}）`
                for (const key of ['address', 'port']) {
                    const detail = value[key] == null ? '' : line(value[key])
                    if (detail && !text.includes(detail)) text += ` ${detail}`
                }
                const errors = value.errors
                if (Array.isArray(errors) && errors.length > 0) {
                    const children = [...new Set(errors.slice(0, 4).map(child => describe(child, depth + 1)))]
                    text += `；${children.join('；')}`
                    if (errors.length > 4) text += `；另有 ${errors.length - 4} 个错误`
                }
                if (value.cause !== undefined) {
                    const cause = describe(value.cause, depth + 1)
                    if (!text.includes(cause)) text += `；原因：${cause}`
                }
                return line(text) || type
            } finally { seen.delete(value) }
        } catch { return typeOf(value) }
    }
    return describe(error, 0)
}
