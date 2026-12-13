// @runs-on: both
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import test from 'node:test'
import { createLedger } from '../index.js'
import { registerTeamRoutes, ROUTE_PREFIX } from '../routes.js'
import { harness, ROSTER } from './team-harness.mjs'

// 两帧 GIF 使用不同帧时长，逐字节校验同时保留两帧和原时序。
const gif = Buffer.from('R0lGODlhAQABAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQABwAAACwAAAAAAQABAAACAkQBACH5BAAOAAAALAAAAAABAAEAAAICTAEAOw==', 'base64')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aC1sAAAAASUVORK5CYII=', 'base64')
const desktopUnavailable = '当前不是本机桌面端，无法打开本机文件或文件夹'
const originalsRoutes = [['file', 'GET'], ['dir', 'GET'], ['file-open', 'POST']]

function connectionFixture() {
    const routes = new Map()
    const connection = { fetch: { register(route) {
        assert.equal(routes.has(route.path), false)
        routes.set(route.path, route)
        return () => routes.delete(route.path)
    } } }
    return { connection, routes }
}

async function originalsFixture(t, { withDesktop = true } = {}) {
    const base = await mkdtemp(join(tmpdir(), 'development_fake_team_originals-'))
    t.after(() => rm(base, { recursive: true, force: true }))
    const repo = join(base, 'repo')
    const worktrees = join(base, 'worktrees')
    const online = join(base, 'online-member')
    const offline = join(base, 'offline-member')
    const removed = join(base, 'removed-member')
    const sibling = join(base, 'repo-evil')
    await Promise.all([repo, worktrees, online, offline, removed, sibling].map(path => mkdir(path)))

    const h = harness({ install: false, sessions: {
        'ses-code': { team: 'demo', member: 'code' },
        'ses-art': { team: 'demo', member: 'art' },
        'ses-removed': { team: 'demo', member: 'removed' },
        'ses-other': { team: 'other', member: 'code' },
    } })
    t.after(() => h.dispose())
    const ledger = createLedger(h.tables)
    await ledger.setRoster('demo', ROSTER, 'hub')
    await ledger.setRepo('demo', { path: repo, main: 'main', test: null, worktrees }, 'hub')
    await ledger.setRoster('other', ROSTER, 'hub')

    // development_fake：按宿主边界提供在线会话、Connection 注册口与桌面打开服务。
    const agents = new Map([
        ['ses-code', { session: { header: { cwd: online } } }],
        ['ses-removed', { session: { header: { cwd: removed } } }],
        ['ses-other', { session: { header: { cwd: sibling } } }],
    ])
    const cwds = new Map([...agents].map(([id, agent]) => [id, agent.session.header.cwd]))
    cwds.set('ses-art', offline)
    h.ctx.core.sessions.cwdOf = id => cwds.get(id)
    const opened = []
    const desktop = { available: true }
    const controller = withDesktop ? {
        workspaceDesktop: () => desktop,
        async openWorkspacePath(input, signal) {
            assert.ok(signal instanceof AbortSignal)
            opened.push(input)
            return { opened: true }
        },
    } : undefined
    h.ctx.get = key => ({ agents, sessionController: controller })[key]

    const { connection, routes } = connectionFixture()
    const inject = h.ctx.inject
    h.ctx.inject = (keys, setup) => inject(keys, sub => setup({
        ...sub,
        get: key => key === 'connection' ? connection : sub.get(key),
    }))
    h.mount()

    const request = (method, endpoint, body) => {
        const routePath = `${ROUTE_PREFIX}/${endpoint}`
        const route = routes.get(routePath)
        assert.ok(route?.methods.includes(method), `${method} ${routePath} 应注册在 Connection`)
        const url = new URL(`http://127.0.0.1${routePath}`)
        const params = { team: 'demo', ...body }
        if (method === 'GET') {
            url.search = new URLSearchParams(params).toString()
            return route.fetch(new Request(url))
        }
        return route.fetch(new Request(url, { method, body: JSON.stringify(params), headers: { 'content-type': 'application/json' } }))
    }
    return {
        repo, worktrees, online, offline, removed, sibling, ledger, routes, desktop, opened,
        file: (path, team) => request('GET', 'file', { path, ...(team === undefined ? {} : { team }) }),
        dir: path => request('GET', 'dir', { path }),
        fileOpen: (path, action) => request('POST', 'file-open', { path, action }),
        unbind: () => h.unbind('ses-code'),
    }
}

async function expectError(responsePromise, status, message) {
    const response = await responsePromise
    assert.equal(response.status, status)
    const { error } = await response.json()
    assert.equal(typeof error, 'string')
    assert.ok(error.length > 0)
    if (message !== undefined) assert.equal(error, message)
}

test('原件接口由 Connection 注册，缺少桌面服务时仍可查看文件和目录', async t => {
    const f = await originalsFixture(t, { withDesktop: false })
    for (const [endpoint, method] of originalsRoutes) {
        const route = f.routes.get(`${ROUTE_PREFIX}/${endpoint}`)
        assert.deepEqual(route?.methods, [method])
        assert.equal(route.requestBody, 'buffered')
    }
    const path = join(f.repo, 'original.png')
    await writeFile(path, png)
    const file = await f.file(path)
    assert.equal(file.status, 200)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), png)
    assert.equal((await f.dir(f.repo)).status, 200)
    await expectError(f.fileOpen(path, 'open'), 409, desktopUnavailable)
    assert.deepEqual(f.opened, [])
})

test('旧调用方省略原件处理器时保留现有面板路由，三个原件接口均返回 404', async t => {
    const { connection, routes } = connectionFixture()
    const dispose = registerTeamRoutes(connection, { state: team => ({ team }) })
    t.after(() => {
        dispose()
        assert.equal(routes.size, 0)
    })
    const base = `http://127.0.0.1${ROUTE_PREFIX}`
    const state = await routes.get(`${ROUTE_PREFIX}/state`).fetch(new Request(`${base}/state?team=demo`))
    assert.equal(state.status, 200)
    assert.deepEqual(await state.json(), { team: 'demo' })
    for (const [endpoint, method] of originalsRoutes) {
        const route = routes.get(`${ROUTE_PREFIX}/${endpoint}`)
        await expectError(route.fetch(new Request(`${base}/${endpoint}`, { method })), 404, '原件接口不可用')
    }
})

test('文件路由原样返回 GIF、PNG，按内容类型给出预览保护和下载响应头', async t => {
    const f = await originalsFixture(t)
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
    for (const [name, bytes, mime] of [
        ['动图 & #1.GIF', gif, 'image/gif'],
        ['原图.png', png, 'image/png'],
        ['矢量.svg', svg, 'image/svg+xml'],
        ['说明.html', Buffer.from('<h1>原件</h1>'), null],
    ]) {
        const path = join(f.repo, name)
        await writeFile(path, bytes)
        const response = await f.file(path)
        assert.equal(response.status, 200, name)
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff', name)
        assert.equal(response.headers.get('cache-control'), 'no-store', name)
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes, name)
        if (mime === null) assert.match(response.headers.get('content-disposition') ?? '', /^attachment\b/)
        else assert.equal(response.headers.get('content-type')?.split(';')[0], mime)
        if (mime === 'image/svg+xml') assert.match(response.headers.get('content-security-policy') ?? '', /\bsandbox\b/)
    }
})

test('文件和目录路由校验对象类型并拒绝超过 50 MB 的原件', async t => {
    const f = await originalsFixture(t)
    const oversized = join(f.repo, 'oversized.png')
    const file = await open(oversized, 'w')
    try { await file.truncate(50 * 1024 * 1024 + 1) }
    finally { await file.close() }
    await expectError(f.file(oversized), 413, '文件超过 50MB，请直接用本机程序打开')
    await expectError(f.file(f.repo), 400)
    await expectError(f.dir(oversized), 400)
})

test('目录只列直属可见项，按图片、文件和目录分组后自然排序并截取 100 项', async t => {
    const f = await originalsFixture(t)
    const samples = ['z10.GIF', 'z2.png', 'a10.txt', 'a2.txt', '.hidden.png']
    await Promise.all(samples.map(name => writeFile(join(f.repo, name), 'x')))
    await Promise.all(['b10', 'b2', '.hidden-dir', '.git'].map(name => mkdir(join(f.repo, name))))
    await writeFile(join(f.repo, 'b2', 'nested.png'), png)

    const response = await f.dir(f.repo)
    assert.equal(response.status, 200)
    const { entries, total, truncated } = await response.json()
    assert.equal(total, 6)
    assert.equal(truncated, false)
    assert.deepEqual(entries.map(({ name, kind }) => [name, kind]), [
        ['z2.png', 'image'], ['z10.GIF', 'image'], ['a2.txt', 'file'], ['a10.txt', 'file'], ['b2', 'dir'], ['b10', 'dir'],
    ])
    assert.deepEqual(entries[1], {
        name: 'z10.GIF', path: await realpath(join(f.repo, 'z10.GIF')), kind: 'image', ext: '.gif', size: 1,
    })

    await Promise.all(Array.from({ length: 100 }, (_, index) => writeFile(join(f.repo, `file${index + 1}.txt`), '')))
    const capped = await f.dir(f.repo)
    assert.equal(capped.status, 200)
    const listing = await capped.json()
    assert.equal(listing.total, 106)
    assert.equal(listing.truncated, true)
    assert.equal(listing.entries.length, 100)
    assert.equal(listing.entries[99].name, 'file96.txt')
})

test('仓库、工作树和在线成员 cwd 分别授权原件，失效根和其他会话不扩权', async t => {
    const f = await originalsFixture(t)
    const dirs = [f.repo, f.worktrees, f.online, f.offline, f.removed, f.sibling]
    const paths = dirs.map(dir => join(dir, 'original.png'))
    await Promise.all(paths.map(path => writeFile(path, png)))
    for (const path of paths.slice(0, 3)) {
        const response = await f.file(path)
        assert.equal(response.status, 200, path)
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
    }
    for (const path of paths.slice(3)) await expectError(f.file(path), 403)
    const noRepo = await f.file(paths[5], 'other')
    assert.equal(noRepo.status, 200)
    assert.deepEqual(Buffer.from(await noRepo.arrayBuffer()), png)
    if (process.platform === 'win32') {
        const differentlyCased = await f.file(paths[0].toUpperCase())
        assert.equal(differentlyCased.status, 200)
        assert.deepEqual(Buffer.from(await differentlyCased.arrayBuffer()), png)
    }

    await f.ledger.setRepo('demo', { path: f.repo, main: 'main', test: null, worktrees: join(f.worktrees, 'missing') }, 'hub')
    assert.equal((await f.file(paths[0])).status, 200)
    await expectError(f.file(join(f.repo, 'missing.png')), 404)
    await expectError(f.file(paths[0], 'missing'), 404)
    f.unbind()
    await expectError(f.file(paths[2]), 403)
})

test('三个原件接口拒绝路径向上越界、相邻前缀目录、链接目标和不存在的对象', async t => {
    const f = await originalsFixture(t)
    const escaped = join(f.sibling, 'outside.png')
    await writeFile(escaped, png)
    const traversal = [f.repo, '..', basename(f.sibling), basename(escaped)].join(sep)
    const link = join(f.repo, 'outside-link')
    await symlink(f.sibling, link, process.platform === 'win32' ? 'junction' : 'dir')
    for (const path of [escaped, traversal, join(link, basename(escaped))]) {
        await expectError(f.file(path), 403, '这个路径不在当前 team 的工作目录内，不允许访问')
        await expectError(f.fileOpen(path, 'reveal'), 403)
    }
    await expectError(f.dir(f.sibling), 403)
    await expectError(f.dir(link), 403)
    const missing = join(f.repo, 'missing.png')
    await expectError(f.file(missing), 404, '找不到这个文件或文件夹')
    await expectError(f.dir(missing), 404)
    await expectError(f.fileOpen(missing, 'open'), 404)
    await expectError(f.file('original.png'), 400)
    assert.deepEqual(f.opened, [])
})

test('桌面打开文件与高亮定位走宿主 API，目录两种动作均直接打开', async t => {
    const f = await originalsFixture(t)
    const file = join(f.repo, 'original.png')
    await writeFile(file, png)
    const realFile = await realpath(file)
    const realDir = await realpath(f.repo)
    for (const [path, action, resolved, effectiveAction] of [
        [file, undefined, realFile, 'open'],
        [file, 'open', realFile, 'open'],
        [file, 'reveal', realFile, 'reveal'],
        [f.repo, 'open', realDir, 'open'],
        [f.repo, 'reveal', realDir, 'open'],
    ]) {
        const response = await f.fileOpen(path, action)
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), { ok: true, path: resolved, action: effectiveAction })
    }
    assert.deepEqual(f.opened, [
        { path: realFile }, { path: realFile }, { path: realFile, action: 'reveal' }, { path: realDir }, { path: realDir, action: 'open' },
    ])
    await expectError(f.fileOpen(file, 'unsupported'), 400)
    f.desktop.available = false
    await expectError(f.fileOpen(file, 'open'), 409, desktopUnavailable)
    f.desktop.available = 'true'
    await expectError(f.fileOpen(file, 'open'), 409, desktopUnavailable)
    assert.equal(f.opened.length, 5)
})
