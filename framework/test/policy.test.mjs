/**
 * 核心：会话收窄策略。登记与注销、四条合并规矩、`check` 按目标路径挡（含等价路径）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createSessionPolicy } from '../core/policy.js'
import { createExecutors } from '../core/executors.js'
import { toolOf as nativeToolOf } from '../core/native-tools.js'
import { toolOf as sdkToolOf } from '../../agent-sdk/tools.js'

/** 被禁止的目录：测试数据不写真实的名字。 */
const DENIED = 'D:\\Data\\DSH'

/** 一个目标路径都在 `DENIED` 下面、读、写都挡的声明。 */
function makePolicy(deps) {
    const policy = createSessionPolicy(deps)
    policy.add(() => ({
        deny: [
            { kinds: ['read', 'search'], under: DENIED },
            { kinds: ['write', 'edit'], under: DENIED },
        ],
    }))
    return policy
}

/** 一个工具调用：`target` 不写时就是这个工具没有目标路径。 */
function toolOf(kind, target, name = kind) {
    return { id: 't-1', name, kind, ...target === undefined ? {} : { target } }
}

/** development_fake：能力夹具只经真实执行方登记，不手写 hasFor。 */
function declaredPolicyFixture() {
    let provider = 'development_fake_declared'
    const registry = createExecutors({ selectionOf: () => ({ provider }), report() {} })
    const register = (id, optional = {}) => registry.register({
        id, handles: selection => selection.provider === id,
        required: { runTurn: true, openingSegments: true, perTurnContext: true, toolEndpoint: true, interrupt: true,
            usage: () => null, newConversation: () => ({ scheduled: false, reason: 'development_fake' }) },
        optional,
    })
    const reports = []
    const policy = createSessionPolicy({ hasFor: registry.hasFor, report: (kind, detail) => reports.push({ kind, ...detail }) })
    policy.add(() => ({ deny: [{ kinds: ['read', 'search', 'write', 'edit'], under: 'R:/development_fake/project' }], skills: ['development_fake_allowed'] }))
    const input = executor => ({ sessionId: 'development_fake_session', executor,
        tool: { id: 'development_fake_tool', name: 'read', kind: 'read', target: 'R:/development_fake/project/secret.txt' } })
    return { registry, policy, register, reports, input, select: next => { provider = next } }
}

test('D1：任意执行方真实声明 processDeny，只豁免重复路径检查', () => {
    const f = declaredPolicyFixture()
    f.register('development_fake_declared', { processDeny: true })
    for (const kind of ['read', 'search', 'write', 'edit']) {
        const input = f.input('development_fake_declared')
        input.tool.kind = kind
        assert.deepEqual(f.policy.check(input), {})
    }
})

test('D2：agent-sdk 同名无声明、false、撤销或伪造入参，全部仍由核心挡', () => {
    const f = declaredPolicyFixture()
    for (const optional of [{}, { processDeny: false }, { processDeny: true }]) {
        const off = f.register('agent-sdk', optional)
        if (optional.processDeny === true) off()
        assert.match(f.policy.check({ ...f.input('agent-sdk'), processDeny: true }).deny, /不能读/)
        off()
    }
    assert.match(f.policy.check(f.input('development_fake_unknown')).deny, /不能读/)
    const noDependency = createSessionPolicy()
    noDependency.add(() => ({ deny: [{ kinds: ['read'], under: 'R:/development_fake/project' }] }))
    assert.match(noDependency.check(f.input('agent-sdk')).deny, /不能读/)
})

test('D3：会话换模型不能借新执行方的 processDeny，按正在执行的旧轮身份', async () => {
    const f = declaredPolicyFixture()
    f.register('development_fake_declared', { processDeny: true })
    f.register('development_fake_other')
    f.select('development_fake_other')
    assert.equal((await f.registry.executorOf('development_fake_session')).id, 'development_fake_other')
    assert.deepEqual(f.policy.check(f.input('development_fake_declared')), {})
    assert.match(f.policy.check(f.input('development_fake_other')).deny, /不能读/)
    f.select('development_fake_declared')
    assert.match(f.policy.check(f.input('development_fake_other')).deny, /不能读/)
})

test('D4-skill：processDeny 声明不豁免 skill 名单', () => {
    for (const executorId of ['development_fake_declared', 'agent-sdk']) {
        const f = declaredPolicyFixture()
        f.register(executorId, { processDeny: true })
        const input = f.input(executorId)
        assert.match(f.policy.check({ ...input, tool: { ...input.tool, name: 'skill', input: { name: 'development_fake_outside' } } }).deny, /不在里面/)
    }
})

test('D4-policy：processDeny 声明不豁免策略读取失败', () => {
    for (const executorId of ['development_fake_declared', 'agent-sdk']) {
        const f = declaredPolicyFixture()
        f.register(executorId, { processDeny: true })
        const input = f.input(executorId)
        f.policy.add(() => { throw new Error('development_fake_policy_failed') })
        assert.match(f.policy.check(input).deny, /读不出来/)
        assert.equal(f.reports.length, 1)
        assert.equal(f.reports[0].kind, 'core/policy-failed')
        assert.equal(f.reports[0].sessionId, 'development_fake_session')
        assert.match(f.reports[0].text, /development_fake_policy_failed/)
    }
})

/* ------------------------------------------------------------------ 登记 */

test('add：不是函数抛 TypeError（消息写明要什么），注销以后不再算它、调几次注销都行', () => {
    const policy = createSessionPolicy()
    assert.throws(() => policy.add('不是函数'), error => error instanceof TypeError && /sessionId => \{ skills, deny, env, memoryLimitMB \}/.test(error.message))
    assert.throws(() => policy.add(undefined), TypeError)
    const off = policy.add(() => ({ skills: ['demo-a'] }))
    assert.deepEqual(policy.of('s-1').skills, ['demo-a'])
    off()
    off()
    assert.equal(policy.of('s-1').skills, undefined)
})

/* ------------------------------------------------------------------ 合并 */

test('of：四条合并规矩——skills 取交集、deny 接在一起、env 合并、memoryLimitMB 取最小；没人的给空值', () => {
    const policy = createSessionPolicy()
    policy.add(() => ({
        skills: ['a', 'b', 'c'],
        deny: [{ kinds: ['read'], under: 'D:\\one' }],
        env: { OMP_NUM_THREADS: '1', ONLY_FIRST: 'yes' },
        memoryLimitMB: 4096,
    }))
    policy.add(() => ({
        skills: ['c', 'b', 'd'],
        deny: [{ kinds: ['write', 'edit'], under: 'D:\\two' }],
        env: { OMP_NUM_THREADS: '1' },
        memoryLimitMB: 2048,
    }))
    const merged = policy.of('s-1')
    // 交集保持第一家的顺序。
    assert.deepEqual(merged.skills, ['b', 'c'])
    // deny 按登记先后接在一起，每条原样留着。
    assert.deepEqual(merged.deny, [{ kinds: ['read'], under: 'D:\\one' }, { kinds: ['write', 'edit'], under: 'D:\\two' }])
    // 同名同值的 env 不抛，合并成一个。
    // 核心总给 DSH_SESSION_ID（这个会话的编号）。
    assert.deepEqual(merged.env, { OMP_NUM_THREADS: '1', ONLY_FIRST: 'yes', DSH_SESSION_ID: 's-1' })
    // 内存上限取最小的。
    assert.equal(merged.memoryLimitMB, 2048)

    // 同名不同值抛错，消息写明变量名。
    const clashing = createSessionPolicy()
    clashing.add(() => ({ env: { OMP_NUM_THREADS: '1' } }))
    clashing.add(() => ({ env: { OMP_NUM_THREADS: '4' } }))
    assert.throws(() => clashing.of('s-1'), error => error instanceof Error && error.message.includes('OMP_NUM_THREADS'))

    // 给正数的取最小，只一家给就是它。
    const one = createSessionPolicy()
    one.add(() => ({ memoryLimitMB: 1024 }))
    assert.equal(one.of('s-1').memoryLimitMB, 1024)

    // 照原来 agent-sdk 的规矩：内存上限要是正整数，环境变量的值要是字符串，不合规就不开进程。
    for (const bad of [0, -1, 1.5]) {
        const limit = createSessionPolicy()
        limit.add(() => ({ memoryLimitMB: bad }))
        assert.throws(() => limit.of('s-1'), /正整数/, String(bad))
    }
    const numeric = createSessionPolicy()
    numeric.add(() => ({ env: { OMP_NUM_THREADS: 1 } }))
    assert.throws(() => numeric.of('s-1'), /要是字符串/)
    // DSH_SESSION_ID 只由核心给：声明方给了就抛错，不开进程。
    const owned = createSessionPolicy()
    owned.add(() => ({ env: { DSH_SESSION_ID: 'other' } }))
    assert.throws(() => owned.of('s-1'), /不能给 DSH_SESSION_ID/)

    // 交回 undefined、null 的 provider 不算：四样都是空值。
    const empty = createSessionPolicy()
    empty.add(() => undefined)
    empty.add(() => null)
    assert.deepEqual(empty.of('s-1'), { skills: undefined, deny: [], env: { DSH_SESSION_ID: 's-1' }, memoryLimitMB: undefined })
})

/* ------------------------------------------------------------------ 校验 */

test('of：deny 不合规（kinds 空、类别不认识、under 是相对路径）抛 TypeError，消息写上是第几条', () => {
    const withRule = rule => {
        const policy = createSessionPolicy()
        policy.add(() => ({ deny: [rule] }))
        return policy
    }
    assert.throws(() => withRule({ kinds: [], under: 'D:\\a' }).of('s-1'), TypeError)
    assert.throws(() => withRule({ kinds: ['teleport'], under: 'D:\\a' }).of('s-1'), TypeError)
    assert.throws(() => withRule({ kinds: ['read'], under: 'relative\\dir' }).of('s-1'), TypeError)
    assert.throws(() => withRule({ kinds: ['read'] }).of('s-1'), TypeError)
    assert.throws(() => withRule('读 D:\\a').of('s-1'), TypeError)

    // 第 1 条合规、第 2 条不合规：消息里说的是第 2 条。
    const second = createSessionPolicy()
    second.add(() => ({ deny: [{ kinds: ['read'], under: 'D:\\a' }, { kinds: [], under: 'D:\\b' }] }))
    assert.throws(() => second.of('s-1'), error => error instanceof TypeError && error.message.includes('第 2 条'))
})

/* ------------------------------------------------------------------ check */

test('check：真实声明 processDeny 的任意名字只跳路径；无声明含 agent-sdk 仍拒；原路径类别和范围不变', () => {
    const f = declaredPolicyFixture()
    f.register('development_fake_declared', { processDeny: true })
    const declared = makePolicy({ hasFor: f.registry.hasFor })
    for (const kind of ['read', 'search', 'write', 'edit']) {
        const verdict = declared.check({ sessionId: 's-1', executor: 'development_fake_declared', tool: toolOf(kind, 'D:\\Data\\DSH\\x.txt') })
        assert.deepEqual(verdict, {})
    }
    // 没有声明的执行方由核心挡：读被拒，理由里有“读”和那个目录。
    for (const executor of ['native', 'cli', 'agent-sdk']) {
        const verdict = makePolicy().check({ sessionId: 's-1', executor, tool: toolOf('read', 'D:\\Data\\DSH\\x.txt'), cwd: 'D:\\Data\\work' })
        assert.match(verdict.deny, /读/)
        assert.ok(verdict.deny.includes(DENIED))
        // 搜索也是读。
        assert.match(makePolicy().check({ sessionId: 's-1', executor, tool: toolOf('search', 'D:\\Data\\DSH') }).deny, /读/)
    }
    // 写、改被拒，理由里有“写”。
    for (const kind of ['write', 'edit']) {
        const verdict = makePolicy().check({ sessionId: 's-1', executor: 'native', tool: toolOf(kind, 'D:\\Data\\DSH\\x.txt') })
        assert.match(verdict.deny, /写/)
    }
    // 类别不在 kinds 里的放行。
    assert.deepEqual(makePolicy().check({ sessionId: 's-1', executor: 'native', tool: toolOf('mcp', 'D:\\Data\\DSH\\x.txt', 'mcp__demo__read') }), {})
    assert.deepEqual(makePolicy().check({ sessionId: 's-1', executor: 'native', tool: toolOf('shell', undefined, 'pwsh') }), {})
    // under 外面的放行。
    assert.deepEqual(makePolicy().check({ sessionId: 's-1', executor: 'native', tool: toolOf('read', 'D:\\Data\\Other\\x.txt') }), {})
    // 工具没有目标路径时放行（shell 命令里的路径挡不住，是已知限制）。
    assert.deepEqual(makePolicy().check({ sessionId: 's-1', executor: 'native', tool: toolOf('read') }), {})
    assert.deepEqual(makePolicy().check({ sessionId: 's-1', executor: 'native', tool: toolOf('read', '') }), {})
    assert.deepEqual(makePolicy().check({ sessionId: 's-1', executor: 'native', tool: { id: 't-1', name: 'apply_patch', kind: 'edit' } }), {})
    // 没有登记的会话：照样放行。
    assert.deepEqual(createSessionPolicy().check({ sessionId: 's-1', executor: 'native', tool: toolOf('read', 'D:\\Data\\DSH\\x.txt') }), {})
})

test('check：两种执行方翻译的 grep、glob target 都命中同一条禁止读目录的规则', () => {
    const policy = createSessionPolicy()
    policy.add(() => ({ deny: [{ kinds: ['read', 'search'], under: DENIED }] }))
    const cwd = 'D:\\Data\\work'
    const args = { path: '..\\DSH\\', pattern: 'src/**/*.js' }
    const tools = [
        sdkToolOf({ tool_name: 'Grep', tool_input: args, cwd }),
        sdkToolOf({ tool_name: 'Glob', tool_input: args, cwd }),
        nativeToolOf({ name: 'grep', arguments: args }, { cwd }),
        nativeToolOf({ name: 'glob', arguments: args }, { cwd }),
    ]
    // 这里验证两种翻译给出的 target；统一走核心判路径的入口。
    // 此处不登记 processDeny，验证核心路径检查，不借执行方名字豁免。
    for (const tool of tools) {
        const verdict = policy.check({ sessionId: 's-1', executor: 'native', tool, cwd })
        assert.match(verdict.deny, /读/, tool.name)
        assert.ok(verdict.deny.includes(DENIED), tool.name)
    }
})

/* ------------------------------------------------------------------ 绕不过去 */

test('check：换写法、换大小写、绕上一级、相对路径都挡得住，邻近名字的目录不受牵连', () => {
    const denied = target => makePolicy().check({ sessionId: 's-1', executor: 'native', tool: toolOf('read', target), cwd: 'D:\\Data\\work' }).deny !== undefined
    assert.ok(denied('D:\\Data\\DSH\\x.txt'), '原样')
    assert.ok(denied('d:/data/dsh/x.txt'), '换大小写和斜杠')
    assert.ok(denied('D:\\Data\\Other\\..\\DSH\\x.txt'), '绕上一级')
    assert.ok(denied('..\\DSH\\x.txt'), '相对路径')
    assert.equal(denied('D:\\Data\\DSHX\\x.txt'), false, '邻近名字：不在 under 下面')
    // under 本身（读目录）也被拒。
    assert.ok(denied('D:\\Data\\DSH'), 'under 本身')
    assert.ok(denied('D:/data/dsh/'), 'under 本身换个写法')
})

/* ------------------------------------------------------------------ 路径规范化 */

test('check：搜索范围包住了禁止的目录也拒（从上一级搜下去会搜进去）；读上一级目录本身不拒', () => {
    const policy = makePolicy()
    const run = (kind, target, cwd = 'D:\\Data\\work') => policy.check({ sessionId: 's-1', executor: 'cli', tool: toolOf(kind, target), cwd })
    assert.match(run('search', 'D:\\Data').deny, /包住了/)
    assert.match(run('search', 'D:\\').deny, /包住了/)
    assert.match(run('search', '..', 'D:\\Data\\work').deny, /包住了/, '相对的搜索范围按 cwd 接上再比')
    assert.deepEqual(run('search', 'D:\\Data\\work'), {}, '旁边的目录照搜')
    assert.deepEqual(run('read', 'D:\\Data'), {}, '读（列）上一级目录不会读到禁止目录里的文件内容')
})

test('check：前缀、末尾点号空格、没有盘符的根路径都挡得住；相对路径又没有 cwd 时拒', () => {
    const policy = makePolicy()
    const run = (target, cwd = 'D:\\Data\\work') => policy.check({ sessionId: 's-1', executor: 'native', tool: toolOf('read', target), cwd })
    for (const target of ['\\\\?\\D:\\Data\\DSH\\x.txt', '\\\\.\\D:\\Data\\DSH\\x.txt', 'D:\\Data\\DSH.\\x.txt', 'D:\\Data\\DSH \\x.txt', '\\Data\\DSH\\x.txt']) {
        assert.ok(run(target).deny !== undefined, target)
    }
    assert.match(run('..\\DSH\\x.txt', null).deny, /相对的/)
    assert.deepEqual(run('D:\\Data\\work\\a.txt', null), {}, '完整的路径照常判断')
    // 没有管这个类别的规则时，相对路径照常放行（不为它拒）。
    assert.deepEqual(policy.check({ sessionId: 's-1', executor: 'native', tool: toolOf('web', 'x'), cwd: null }), {})
})

test('check：under 是根目录时整盘都挡', () => {
    const policy = createSessionPolicy()
    policy.add(() => ({ deny: [{ kinds: ['write'], under: 'E:\\' }] }))
    const run = target => policy.check({ sessionId: 's-1', executor: 'native', tool: toolOf('write', target), cwd: 'D:\\work' })
    assert.ok(run('E:\\a\\b.txt').deny !== undefined)
    assert.ok(run('E:\\').deny !== undefined)
    assert.deepEqual(run('D:\\work\\a.txt'), {})
})

test('check：原生的子代理按它所属的会话取声明（principalOf）', () => {
    const asked = []
    const policy = createSessionPolicy({ principalOf: id => (id === 'sub-1' ? 'member-1' : id) })
    policy.add((sessionId) => {
        asked.push(sessionId)
        return sessionId === 'member-1' ? { deny: [{ kinds: ['read'], under: DENIED }] } : undefined
    })
    const verdict = policy.check({ sessionId: 'sub-1', executor: 'native', tool: toolOf('read', 'D:\\Data\\DSH\\x.txt'), cwd: 'D:\\work', subagent: true })
    assert.ok(verdict.deny !== undefined)
    assert.deepEqual(asked, ['member-1'])
})

/* ------------------------------------------------------------------ skill 工具 */

/** 上游的 `skill` 工具（名字和执行方无关）：入参里的 skill 名字在 `input.name`。 */
const skillTool = name => ({ id: 't-1', name: 'skill', kind: 'other', input: { name } })

/** 一个只声明 skill 名单的收窄策略。 */
function skillsPolicy(skills) {
    const policy = createSessionPolicy()
    policy.add(() => ({ skills }))
    return policy
}

test('check：调名单外的 skill 拒（理由写明只能用哪些和不在里面的名字），名单内放行', () => {
    const policy = skillsPolicy(['demo-a', 'demo-b'])
    const outside = policy.check({ sessionId: 's-1', executor: 'native', tool: skillTool('demo-c') })
    assert.equal(outside.deny, '这个会话只能用这些 skill：demo-a、demo-b。demo-c 不在里面。')
    assert.deepEqual(policy.check({ sessionId: 's-1', executor: 'native', tool: skillTool('demo-a') }), {})
    assert.deepEqual(policy.check({ sessionId: 's-1', executor: 'native', tool: skillTool('demo-b') }), {})
})

test('check：空名单一个 skill 都不许用（理由写“没有”），没人给名单放行', () => {
    const empty = skillsPolicy([])
    assert.equal(empty.check({ sessionId: 's-1', executor: 'native', tool: skillTool('demo-a') }).deny, '这个会话只能用这些 skill：没有。demo-a 不在里面。')
    // 没人给名单：skills 是 undefined，不限。
    assert.deepEqual(createSessionPolicy().check({ sessionId: 's-1', executor: 'native', tool: skillTool('demo-a') }), {})
})

test('check：子代理调 skill 按它所属会话的名单管；没有适用名单的会话放行', () => {
    const policy = createSessionPolicy({ principalOf: id => (id === 'sub-1' ? 'member-1' : id) })
    policy.add(sessionId => (sessionId === 'member-1' ? { skills: ['demo-a'] } : undefined))
    assert.equal(policy.check({ sessionId: 'sub-1', executor: 'native', tool: skillTool('demo-b'), subagent: true }).deny, '这个会话只能用这些 skill：demo-a。demo-b 不在里面。')
    assert.deepEqual(policy.check({ sessionId: 'sub-1', executor: 'native', tool: skillTool('demo-a'), subagent: true }), {})
    // s-1 不受 member-1 的名单约束；SDK 受适用名单约束的反例见 D4-skill。
    assert.deepEqual(policy.check({ sessionId: 's-1', executor: 'agent-sdk', tool: skillTool('demo-b') }), {})
})
