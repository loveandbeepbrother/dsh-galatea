const normalize = text => text.replaceAll('\r\n', '\n')
const lines = text => normalize(text).match(/[^\n]*\n|[^\n]+$/g) ?? []

// Myers 的双向波前在中点相交，只保留两条波前，避免为长替换保存每一步的轨迹。
function middle(a, b) {
    const limit = Math.ceil((a.length + b.length) / 2)
    const offset = limit + 1
    const forward = new Int32Array(2 * limit + 3).fill(-1)
    const backward = forward.slice()
    forward[offset + 1] = backward[offset + 1] = 0
    const delta = a.length - b.length
    const odd = (delta & 1) !== 0
    for (let d = 0; d <= limit; d += 1) {
        for (const reverse of [false, true]) {
            const own = reverse ? backward : forward
            const other = reverse ? forward : backward
            for (let k = -d; k <= d; k += 2) {
                const i = offset + k
                let x = k === -d || (k !== d && own[i - 1] < own[i + 1]) ? own[i + 1] : own[i - 1] + 1
                let y = x - k
                while (x < a.length && y < b.length && (reverse ? a[a.length - 1 - x] === b[b.length - 1 - y] : a[x] === b[y])) {
                    x += 1
                    y += 1
                }
                own[i] = x
                const opposite = delta - k
                if (odd === !reverse && Math.abs(opposite) <= (reverse ? d : d - 1)
                    && other[offset + opposite] >= 0 && x + other[offset + opposite] >= a.length) {
                    return reverse ? [a.length - x, b.length - y] : [x, y]
                }
            }
        }
    }
}

function myers(a, b, emit) {
    let prefix = 0
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
    if (prefix) emit(' ', a.slice(0, prefix))
    let endA = a.length, endB = b.length
    while (endA > prefix && endB > prefix && a[endA - 1] === b[endB - 1]) {
        endA -= 1
        endB -= 1
    }
    const left = a.slice(prefix, endA), right = b.slice(prefix, endB)
    const alphabet = new Set(left)
    if (!right.some(value => alphabet.has(value))) {
        if (left.length) emit('-', left)
        if (right.length) emit('+', right)
    } else {
        const [x, y] = middle(left, right)
        myers(left.slice(0, x), right.slice(0, y), emit)
        myers(left.slice(x), right.slice(y), emit)
    }
    if (endA < a.length) emit(' ', a.slice(endA))
}

export function diffOf(before, after, path) {
    let deleted = [], added = [], oldLine = 1, newLine = 1, changedChars = 0
    const hunks = []
    const flush = () => {
        if (!deleted.length && !added.length) return
        myers(Array.from(deleted.join('')), Array.from(added.join('')), (op, values) => {
            if (op !== ' ') changedChars += values.length
        })
        const range = (line, count) => count === 1 ? String(line) : count === 0 ? (line - 1) + ',0' : line + ',' + count
        hunks.push('@@ -' + range(oldLine, deleted.length) + ' +' + range(newLine, added.length) + ' @@\n')
        for (const [sign, list] of [['-', deleted], ['+', added]]) {
            for (const line of list) hunks.push(sign + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'))
        }
        oldLine += deleted.length
        newLine += added.length
        deleted = []
        added = []
    }
    myers(lines(before), lines(after), (op, values) => {
        if (op === '-') deleted = deleted.concat(values)
        else if (op === '+') added = added.concat(values)
        else {
            flush()
            oldLine += values.length
            newLine += values.length
        }
    })
    flush()
    return { changedChars, diff: hunks.length ? '--- ' + path + '\n+++ ' + path + '\n' + hunks.join('') : '' }
}
