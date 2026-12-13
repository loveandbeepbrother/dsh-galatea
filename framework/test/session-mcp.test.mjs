// @runs-on: both
/**
 * 框架层统一外部 MCP 解析器 `createSessionMcpResolver` 的单元测试：
 * - 按角色、会话编号和团队成员过滤并覆盖；
 * - 统一聚合 `guidance`；
 * - 禁止占用保留名 `dsh` / `dsh__*`；
 * - 复制配置字段，防止调用方修改污染原配置。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSessionMcpResolver } from '../core/index.js'

test('createSessionMcpResolver：按角色与会话过滤，聚合 guidance，保护保留名 dsh', () => {
    assert.throws(() => createSessionMcpResolver({ dsh: { command: 'node' } }), /保留|产品工具端点/)
    assert.throws(() => createSessionMcpResolver({ dsh__extra: { command: 'node' } }), /保留|产品工具端点/)

    const roles = new Map([
        ['s-hub', 'hub'],
        ['s-prod', 'team'],
        ['s-worker', 'worker'],
        ['s-other', null],
    ])
    const resolver = createSessionMcpResolver({
        chrome: {
            command: 'node',
            args: ['chrome-mcp.js'],
            env: { NODE_OPTIONS: '' },
            enabledTools: ['new_page', 'take_snapshot'],
            guidance: 'chrome 只读浏览说明',
        },
        codex: {
            command: 'node',
            args: ['codex.mjs'],
            timeoutSeconds: 900,
            roles: ['hub', 'worker', 'team'],
            guidance: 'codex 说明',
        },
        special: {
            serverUrl: 'http://127.0.0.1:9999/mcp',
            sessions: ['s-prod'],
        },
    }, { roleOf: id => roles.get(id) ?? null })

    assert.deepEqual(resolver.names(), ['chrome', 'codex', 'special'])

    const prod = resolver.forSession('s-prod')
    assert.deepEqual(Object.keys(prod).sort(), ['chrome', 'codex', 'special'])
    assert.equal(prod.chrome.guidance, undefined)
    assert.equal(prod.chrome.roles, undefined)
    assert.deepEqual(prod.chrome.enabledTools, ['new_page', 'take_snapshot'])
    assert.equal(resolver.guidanceFor('s-prod'), 'chrome 只读浏览说明\n\ncodex 说明')

    // 改返回值不影响下次读取
    prod.chrome.args.push('--mutated')
    assert.deepEqual(resolver.forSession('s-prod').chrome.args, ['chrome-mcp.js'])

    // 无角色会话拿不到限定 roles 的 codex，也拿不到限定 sessions 的 special
    const other = resolver.forSession('s-other')
    assert.deepEqual(Object.keys(other), ['chrome'])
    assert.equal(resolver.guidanceFor('s-other'), 'chrome 只读浏览说明')

    // toolBefore 统一拦截：enabledTools 白名单对所有执行方强制生效
    assert.equal(resolver.checkTool('s-prod', { kind: 'mcp', mcp: { server: 'chrome', tool: 'new_page' } }), undefined)
    assert.match(resolver.checkTool('s-prod', { kind: 'mcp', mcp: { server: 'chrome', tool: 'click' } })?.deny ?? '', /未开放工具 click/)
    assert.equal(resolver.checkTool('s-prod', { kind: 'mcp', mcp: { server: 'dsh', tool: 'team_post' } }), undefined)
})

test('Chrome 仅为指定团队美术成员覆盖参数、白名单和说明', () => {
    const artistOverride = {
        teamMembers: ['demo-team:artist'],
        args: ['chrome-mcp.js'],
        enabledTools: ['take_snapshot', 'click', 'fill', 'upload_file'],
        disabledTools: ['evaluate_script'],
        guidance: '可以点击、输入和上传文件，禁止执行脚本。',
    }
    const resolver = createSessionMcpResolver({
        chrome: {
            command: 'node',
            args: ['chrome-mcp.js', '--read-only'],
            enabledTools: ['new_page', 'take_snapshot'],
            disabledTools: ['click', 'upload_file', 'evaluate_script'],
            guidance: '浏览器只读。',
            overrides: [artistOverride],
        },
    }, {
        teamOf: id => id === 's-artist' ? { team: 'demo-team', member: 'artist' } : null,
    })
    const check = (sessionId, tool) => resolver.checkTool(sessionId, { kind: 'mcp', mcp: { server: 'chrome', tool } })

    assert.deepEqual(resolver.forSession('s-other').chrome, {
        command: 'node',
        args: ['chrome-mcp.js', '--read-only'],
        enabledTools: ['new_page', 'take_snapshot'],
        disabledTools: ['click', 'upload_file', 'evaluate_script'],
    })
    assert.equal(resolver.guidanceFor('s-other'), '浏览器只读。')
    for (const tool of ['click', 'fill', 'upload_file', 'evaluate_script']) {
        assert.match(check('s-other', tool)?.deny ?? '', new RegExp(`未开放工具 ${tool}`))
    }

    const chrome = resolver.forSession('s-artist').chrome
    assert.deepEqual(chrome, {
        command: 'node',
        args: artistOverride.args,
        enabledTools: artistOverride.enabledTools,
        disabledTools: artistOverride.disabledTools,
    })
    assert.equal(resolver.guidanceFor('s-artist'), artistOverride.guidance)
    for (const tool of ['click', 'fill', 'upload_file']) assert.equal(check('s-artist', tool), undefined)
    assert.match(check('s-artist', 'evaluate_script')?.deny ?? '', /未开放工具 evaluate_script/)
    assert.match(check('s-artist', 'new_page')?.deny ?? '', /未开放工具 new_page/)

    chrome.args.push('--mutated')
    chrome.enabledTools.push('evaluate_script')
    chrome.disabledTools.push('click')
    assert.deepEqual(resolver.forSession('s-artist').chrome.args, ['chrome-mcp.js'])
    assert.match(check('s-artist', 'evaluate_script')?.deny ?? '', /未开放工具 evaluate_script/)
    assert.equal(check('s-artist', 'click'), undefined)
})

test('服务器与覆盖项各自要求所有作用域匹配，按顺序使用首个匹配覆盖项', () => {
    const resolver = createSessionMcpResolver({
        chrome: {
            roles: ['team'],
            teamMembers: ['demo-team:artist'],
            guidance: '浏览器只读。',
            enabledTools: ['take_snapshot'],
            overrides: [
                { roles: ['hub'], args: ['--hub'] },
                { sessions: ['s-artist'], teamMembers: ['demo-team:artist'], args: ['--artist'], guidance: ' ' },
                { roles: ['team'], args: ['--team'] },
            ],
        },
    }, {
        roleOf: id => id === 's-hub' ? 'hub' : 'team',
        teamOf: id => id === 's-producer' ? { team: 'demo-team', member: 'producer' } : { team: 'demo-team', member: 'artist' },
    })

    assert.deepEqual(resolver.forSession('s-hub'), {})
    assert.deepEqual(resolver.forSession('s-producer'), {})
    assert.equal(resolver.guidanceFor('s-hub'), '')
    assert.deepEqual(resolver.forSession('s-artist').chrome.args, ['--artist'])
    assert.equal(resolver.guidanceFor('s-artist'), '浏览器只读。')
    assert.deepEqual(resolver.forSession('s-artist-other').chrome.args, ['--team'])
})
