import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// 走插件真实注册入口，用最小 Hook 宿主驱动面板事件、重渲染和定时轮询。
function mount(fetch) {
    const hooksByPath = new Map()
    const intervals = new Map()
    const copied = []
    const fragment = Symbol('Fragment')
    let component, current, definition, rendered, css
    let dirty = true
    let effects = []
    let visited = new Set()

    function nextHook() {
        const { slots } = current
        const index = current.index++
        return slots[index] ??= {}
    }
    function withDeps(deps) {
        const slot = nextHook()
        const changed = !deps || !slot.deps || deps.length !== slot.deps.length || deps.some((value, index) => !Object.is(value, slot.deps[index]))
        slot.deps = deps
        return { slot, changed }
    }
    const React = {
        Fragment: fragment,
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState(value) {
            const slot = nextHook()
            if (!Object.hasOwn(slot, 'value')) slot.value = value
            return [slot.value, next => {
                const value = typeof next === 'function' ? next(slot.value) : next
                if (!Object.is(slot.value, value)) {
                    slot.value = value
                    dirty = true
                }
            }]
        },
        useRef(value) {
            const slot = nextHook()
            return slot.ref ??= { current: value }
        },
        useCallback(fn, deps) {
            const { slot, changed } = withDeps(deps)
            if (changed) slot.callback = fn
            return slot.callback
        },
        useEffect(fn, deps) {
            const { slot, changed } = withDeps(deps)
            if (changed) effects.push(() => {
                slot.cleanup?.()
                slot.cleanup = fn()
            })
        },
    }
    const document = {
        visibilityState: 'visible',
        createElement: () => ({ dataset: {} }),
        head: { appendChild: tag => { css = tag.textContent } },
    }
    runInNewContext(source, {
        window: { __ModuleLoader__: { load: value => { definition = value } } },
        fetch, document,
        navigator: { clipboard: { writeText: async text => { copied.push(text) } } },
        setTimeout: () => 1,
        clearTimeout() {},
        setInterval: (callback, ms) => {
            const timer = Symbol()
            intervals.set(timer, { callback, ms })
            return timer
        },
        clearInterval: timer => intervals.delete(timer),
    })
    const plugin = definition.factory(() => React)
    plugin.apply({
        effect: fn => fn(),
        slots: {
            inject: (_slot, fn) => fn(),
            register(config, render) {
                if (config.name === 'main') component = render
            },
        },
    })

    function render(node, path) {
        if (Array.isArray(node)) return node.map((child, index) => render(child, path + '/' + (child?.props?.key ?? index)))
        if (!node || typeof node !== 'object') return node
        const { type, props, children } = node
        if (typeof type !== 'function') return type === fragment ? render(children, path) : { type, props, children: render(children, path) }
        const identity = path + ':' + type.name
        if (!hooksByPath.has(identity)) hooksByPath.set(identity, [])
        visited.add(identity)
        current = { slots: hooksByPath.get(identity), index: 0 }
        return render(type(props), identity)
    }
    async function settle() {
        do {
            if (dirty) {
                dirty = false
                effects = []
                visited = new Set()
                rendered = render(React.createElement(component), 'panel')
                for (const [path, slots] of hooksByPath) {
                    if (visited.has(path)) continue
                    for (const slot of slots) slot.cleanup?.()
                    hooksByPath.delete(path)
                }
                effects.forEach(run => run())
            }
            await new Promise(resolve => setImmediate(resolve))
        } while (dirty)
    }
    return {
        settle, copied, css,
        get tree() { return rendered },
        async click(node) {
            assert.ok(node && !node.props.disabled, '目标按钮可用')
            node.props.onClick()
            await settle()
        },
        async input(node, value) {
            assert.ok(node && !node.props.disabled, '目标输入框可用')
            node.props.onChange({ target: { value } })
            await settle()
        },
        async poll(visible = true) {
            document.visibilityState = visible ? 'visible' : 'hidden'
            assert.deepEqual([...intervals.values()].map(entry => entry.ms), [5000])
            intervals.forEach(entry => entry.callback())
            await settle()
        },
    }
}

function nodes(tree, match) {
    if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, match))
    if (!tree || typeof tree !== 'object') return []
    return (match(tree) ? [tree] : []).concat(nodes(tree.children, match))
}
function text(tree) {
    if (Array.isArray(tree)) return tree.map(text).join('')
    if (tree && typeof tree === 'object') return text(tree.children)
    return typeof tree === 'string' || typeof tree === 'number' ? String(tree) : ''
}
function find(tree, prop, value) {
    return nodes(tree, node => node.props[prop] === value)[0]
}
function card(id, block, changes = {}) {
    return {
        id, team: 'development_fake', block, title: id, status: 'todo', fields: {}, owner: null, needsApproval: false,
        approved: false, createdAt: 1, updatedAt: 1, createdBy: '制作人', revision: 1, ...changes,
    }
}
function proposal() {
    return {
        question: '选哪条路？', why: '任务在等这个决定',
        background: '先看两种情形\n\n| 情形 | 结果 |\n| --- | --- |\n| 一 | 好 |\n\n最后复核数字',
        options: [{ id: 'A', title: '甲方案', consequence: '先交付', cost: '多一天' }],
        recommendation: { option: 'A', reason: '赶得上本周' }, group: '产品',
        refs: [
            { kind: 'quote', label: '讨论原话', detail: '先跑一轮看看' },
            { kind: 'doc', label: '规格', detail: '看完整文档' },
            { kind: 'message', label: '旧消息', target: '#7', detail: '近两百条之外的原话' },
            { kind: 'task', label: '已结束的任务', target: 'task-old' },
        ],
    }
}
function panel(board, changes = {}) {
    return { team: 'development_fake', teams: [{ team: 'development_fake', members: 1 }], board, roster: { members: {} },
        messages: [], rulings: [], relays: {}, ...changes }
}
function reply(data, status = 200) {
    return { ok: status < 400, status, json: async () => data }
}

test('待拍板三栏渲染结构化依据、闭单分组、手机文字及旧卡输入', async () => {
    const decide = card('decide-18', 'decide', { proposal: proposal(), relations: { blocks: ['task-15'] } })
    const legacy = card('decide-old', 'decide', { fields: { question: '旧卡问题', options: '甲\n乙' } })
    const chosen = card('decide-chosen', 'decide', { status: 'done' })
    const closed = card('decide-closed', 'decide', { status: 'closed' })
    const task = card('task-15', 'task')
    const relay = '服务端生成的手机文案\n保持原样'
    const app = mount(async () => reply(panel([decide, legacy, chosen, closed, task], {
        relays: { [decide.id]: relay },
        rulings: [{ task: chosen.id, n: 1, kind: 'choose', choice: 'A', quote: '同意', at: 3, source: '界面', recordedBy: 'ui' }],
    })))
    await app.settle()
    await app.click(find(app.tree, 'data-gt-tab', 'decide'))
    assert.ok(find(app.tree, 'data-gt', 'decision-columns'))
    assert.match(app.css, /grid-template-columns:250px minmax\(0,1fr\) 210px/)
    assert.match(app.css, /@media\(max-width:959px\).*\.gt-aside\{grid-column:2/)
    assert.match(text(find(app.tree, 'className', 'gt-list')), /产品.*制作人建议 A.*已拍板.*decide-chosen.*已关闭.*decide-closed/)
    assert.match(text(find(app.tree, 'className', 'gt-aside')), /制作人建议A.*挡住task-15.*拍板以后/)
    assert.match(text(nodes(app.tree, node => node.type === 'table')[0]), /情形结果一好/)
    assert.match(text(app.tree), /先看两种情形.*最后复核数字/)
    const refs = nodes(app.tree, node => node.type === 'details')
    assert.equal(refs[0].props.open, true)
    assert.equal(refs[2].props.open, true)
    assert.match(text(refs[2]), /#7.*近两百条之外的原话/)
    assert.equal(refs[3].props.open, false)
    await app.click(nodes(app.tree, node => node.type === 'button' && text(node) === '复制手机文字')[0])
    assert.deepEqual(app.copied, [relay])
    assert.match(text(app.tree), /已复制/)
    await app.input(find(app.tree, 'data-gt-choice', 'other'), '')
    assert.equal(find(app.tree, 'data-gt', 'choose').props.disabled, true)
    await app.input(find(app.tree, 'data-gt', 'note'), '自定义决定')
    assert.equal(find(app.tree, 'data-gt', 'choose').props.disabled, false)

    await app.click(find(app.tree, 'data-gt-item', legacy.id))
    assert.match(text(app.tree), /旧卡问题/)
    assert.ok(find(app.tree, 'data-gt', 'legacy-choice'))
    assert.ok(find(app.tree, 'value', '乙'))
})

test('看板展示互斥分组、反向阻塞、只读验收，关系可打开列表之外的卡片', async () => {
    const target = card('task-15', 'task', {
        fields: { goal: '同步说明', acceptance: '已弃用的标准', branch: 'feature', preparedSha: '123abc', reviewSummary: '审核通过' },
        acceptance: [{ id: 'checked', text: '说明更新', done: true, note: '123abc' }, { id: 'waiting', text: '待补测试', done: false }],
        history: [{ by: '制作人', at: 2, kind: 'created', text: '创建任务' }],
        updatedAt: 5,
    })
    const blocker = card('decide-18', 'decide', { relations: { blocks: [target.id], related: ['task-old'] }, proposal: proposal() })
    const old = card('task-old', 'task', { status: 'done', fields: { acceptance: '旧验收' } })
    const done = Array.from({ length: 6 }, (_, i) => card('task-done-' + i, 'task', { status: 'done', updatedAt: i + 3 }))
    const messages = [
        { task: target.id, seq: 9, at: 4, from: 'system', to: 'all', replyTo: null, text: '新式自动通知', systemKind: 'decision' },
        { task: target.id, seq: 8, at: 3, from: 'system', to: 'all', replyTo: null, text: '旧式普通消息' },
    ]
    const rulings = [{ task: target.id, n: 1, at: 4, quote: '旧决定', source: '以前', recordedBy: 'hub' }]
    const app = mount(async () => reply(panel([target, blocker, old, ...done], { messages, rulings })))
    await app.settle()
    await app.click(find(app.tree, 'data-gt-tab', 'board'))
    assert.ok(find(app.tree, 'data-gt', 'board-columns'))
    assert.match(text(find(app.tree, 'className', 'gt-section gt-blocked')), /卡在哪等你拍板 decide-18/)
    const checklist = nodes(app.tree, node => node.type === 'input' && node.props.type === 'checkbox')
    assert.deepEqual(checklist.map(({ props }) => [props.checked, props.readOnly, props.disabled]), [[true, true, true], [false, true, true]])
    assert.doesNotMatch(text(app.tree), /已弃用的标准|新式自动通知/)
    assert.match(text(find(app.tree, 'className', 'gt-timeline')), /创建任务.*旧式普通消息.*你批准：“旧决定”.*123abc.*审核通过/s)
    assert.equal(nodes(app.tree, node => node.props['data-gt-item'] === target.id).length, 1)
    assert.equal(find(app.tree, 'data-gt-item', old.id), undefined)
    await app.click(find(app.tree, 'data-gt-target', blocker.id))
    assert.ok(find(app.tree, 'data-gt', 'decision-columns'))
    await app.click(find(app.tree, 'data-gt-target', old.id))
    assert.ok(find(app.tree, 'data-gt', 'board-columns'))
    assert.equal(find(app.tree, 'data-gt-item', old.id).props['aria-current'], 'true')
    assert.match(text(app.tree), /验收标准旧验收/)
})

test('填写时锁定版次，可见轮询保留草稿，409 后加载最新内容并关闭确认', async () => {
    const start = card('decide-18', 'decide', { proposal: proposal(), revision: 4 })
    let state = panel([start])
    let stateReads = 0
    const posts = []
    const app = mount(async (path, options) => {
        if (path.endsWith('/rule')) {
            posts.push(JSON.parse(options.body))
            const latest = { ...start, revision: 6, title: '冲突后最新标题', proposal: { ...start.proposal, question: '冲突后最新问题' } }
            state = panel([latest])
            return reply({ latest, error: '版次发生变化' }, 409)
        }
        stateReads++
        return reply(state)
    })
    await app.settle()
    await app.click(find(app.tree, 'data-gt-tab', 'decide'))
    await app.input(find(app.tree, 'data-gt-choice', 'A'), '')
    await app.input(find(app.tree, 'data-gt', 'note'), '这条意见对应第 4 版')
    state = panel([card('decide-first', 'decide'), { ...start, revision: 5, title: '轮询后的标题' }])
    await app.poll(false)
    assert.equal(stateReads, 1)
    await app.poll()
    assert.equal(stateReads, 2)
    assert.match(text(find(app.tree, 'className', 'gt-list')), /轮询后的标题/)
    assert.match(text(find(app.tree, 'data-gt', 'card-detail')), /第 4 版/)
    await app.click(find(app.tree, 'data-gt', 'choose'))
    assert.match(text(find(app.tree, 'data-gt', 'confirm-bar')), /提交版次 第 4 版/)
    await app.poll()
    assert.match(text(find(app.tree, 'data-gt', 'confirm-bar')), /提交版次 第 4 版/)
    await app.click(find(app.tree, 'data-gt', 'confirm'))
    assert.deepEqual(posts, [{ team: start.team, id: start.id, kind: 'choose', expectedRevision: 4, choice: 'A',
        note: '这条意见对应第 4 版', quote: '这条意见对应第 4 版' }])
    assert.equal(stateReads, 4)
    assert.equal(find(app.tree, 'data-gt', 'confirm-bar'), undefined)
    assert.match(text(app.tree), /卡片已更新到第 6 版，请核对最新内容后再重新确认。.*冲突后最新问题/)
})

test('看板批准使用原版次，群通知失败仍展示决定，快捷发言关联当前卡', async () => {
    const task = card('task-1', 'task', { needsApproval: true })
    let state = panel([task])
    const sent = {}
    const app = mount(async (path, options) => {
        if (path.endsWith('/rule')) {
            sent.rule = JSON.parse(options.body)
            const item = { ...state.board[0], revision: 2, approved: true }
            const approval = { task: task.id, n: 1, at: 2, kind: 'approve', quote: sent.rule.quote, recordedBy: 'ui' }
            state = { ...state, board: [item], rulings: [approval] }
            return reply({ item, approval, noticeFailed: true })
        }
        if (path.endsWith('/post')) {
            sent.post = JSON.parse(options.body)
            state = { ...state, messages: [{ task: task.id, seq: 1, at: 3, from: 'user', text: sent.post.text }] }
            return reply({ seq: 1 })
        }
        return reply(state)
    })
    await app.settle()
    await app.click(find(app.tree, 'data-gt-tab', 'board'))
    for (const kind of ['reject', 'need-info', 'defer']) assert.equal(find(app.tree, 'data-gt', kind).props.disabled, true)
    await app.click(find(app.tree, 'data-gt', 'approve'))
    assert.match(text(find(app.tree, 'data-gt', 'confirm-bar')), /提交版次 第 1 版/)
    await app.click(find(app.tree, 'data-gt', 'confirm'))
    assert.equal(sent.rule.expectedRevision, 1)
    assert.match(text(app.tree), /决定已记入账本，但群通知失败.*你批准：/)
    await app.input(find(app.tree, 'data-gt', 'card-text'), '任务群消息')
    await app.click(find(app.tree, 'data-gt', 'card-send'))
    assert.deepEqual(sent.post, { team: task.team, task: task.id, text: '任务群消息' })
    assert.match(text(find(app.tree, 'className', 'gt-timeline')), /群 #1任务群消息/)
})
