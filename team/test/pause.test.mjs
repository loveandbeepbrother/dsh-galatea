import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPauseController, isPauseReason, readSteamRegistry } from '../pause.js'

const sample = appId => ({ ok: true, appId })

test('首探失败和异常都保留检测中状态，首次成功才恢复', async () => {
    const debug = []
    let reads = 0
    let resumes = 0
    const pause = createPauseController({
        readSteamAppId: () => {
            reads++
            if (reads === 1) return { ok: false }
            if (reads === 2) throw Error('timeout')
            return sample(0)
        },
        onResume: () => resumes++,
        logger: { debug: (...args) => debug.push(args) },
    })

    assert.equal(pause.status().reason, '正在检测游戏状态')
    await pause.poll()
    assert.equal(await pause.waitReason(), '正在检测游戏状态')
    assert.equal(resumes, 0)
    assert.equal(debug.length, 2)
    assert.equal(await pause.waitReason(), null)
    assert.equal(pause.status().steam.initialized, true)
    assert.equal(await pause.waitReason(), null)
    assert.equal(resumes, 1)
})

test('游戏重启取消冷却，采样失败保留已有状态', async () => {
    let now = 0
    let result = sample(11)
    let resumes = 0
    const pause = createPauseController({
        config: { cooldownSeconds: 10 },
        now: () => now,
        readSteamAppId: () => result,
        onResume: () => resumes++,
    })

    await pause.poll()
    assert.equal(await pause.waitReason(), '用户在玩游戏')
    now = 1000
    result = { ok: false }
    await pause.poll()
    assert.equal(pause.status().steam.appId, 11)
    result = sample(0)
    await pause.poll()
    assert.equal(await pause.waitReason(), '用户在玩游戏（刚退出，冷却缓冲中）')
    assert.equal(pause.status().steam.cooldownUntil, 11_000)
    now = 5000
    result = sample(22)
    await pause.poll()
    assert.equal(pause.status().steam.cooldownUntil, null)
    assert.equal(pause.status().steam.lastPlayingAt, 5000)
    assert.equal(await pause.waitReason(), '用户在玩游戏')
    assert.equal(resumes, 0)
})

test('冷却期内发起的采样无法解除冷却，到期准入共用一次新采样', async () => {
    let now = 0
    const reads = []
    let resumes = 0
    const pause = createPauseController({
        config: { cooldownSeconds: 10 },
        now: () => now,
        readSteamAppId: () => new Promise(resolve => reads.push(resolve)),
        onResume: () => resumes++,
    })

    const startup = pause.poll()
    await Promise.resolve()
    reads[0](sample(11))
    await startup
    const exit = pause.poll()
    await Promise.resolve()
    reads[1](sample(0))
    await exit
    now = 9999
    const early = pause.poll()
    assert.equal(pause.poll(), early)
    await Promise.resolve()
    now = 10_000
    const first = pause.waitReason()
    const second = pause.waitReason()
    reads[2](sample(0))
    await early
    assert.equal(pause.status().source, 'steam-cooldown')
    await Promise.resolve()
    assert.equal(reads.length, 4)
    reads[3]({ ok: false })
    assert.deepEqual(await Promise.all([first, second]), [pause.status().reason, pause.status().reason])
    assert.equal(pause.status().source, 'steam-cooldown')
    assert.equal(resumes, 0)

    const retry = pause.waitReason()
    await Promise.resolve()
    reads[4](sample(0))
    assert.equal(await retry, null)
    assert.equal(resumes, 1)
})

test('上次采样过期时，并发准入一起等待同一次 Steam 读取', async () => {
    let now = 0
    let read = () => sample(0)
    let count = 0
    const pause = createPauseController({
        now: () => now,
        readSteamAppId: () => {
            count++
            return read()
        },
    })
    await pause.poll()
    now = 30_001
    let release
    read = () => new Promise(resolve => { release = resolve })
    const first = pause.waitReason()
    const second = pause.waitReason()
    await Promise.resolve()
    release(sample(37))
    assert.deepEqual(await Promise.all([first, second]), ['用户在玩游戏', '用户在玩游戏'])
    assert.equal(count, 2)
})

test('后台首探失败后两秒重试，并在冷却到期时采样', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    let reads = 0
    let resumes = 0
    const results = [{ ok: false }, sample(37), sample(0), sample(0)]
    const pause = createPauseController({
        config: { cooldownSeconds: 2 },
        now: () => Date.now(),
        readSteamAppId: () => results[reads++],
        onResume: () => resumes++,
    })
    t.after(() => pause.stop())
    await pause.poll()
    pause.start()
    t.mock.timers.tick(1999)
    assert.equal(reads, 1)
    t.mock.timers.tick(1)
    await Promise.resolve()
    assert.equal(reads, 2)
    await pause.poll()
    assert.equal(pause.status().source, 'steam')

    t.mock.timers.tick(15_000)
    await Promise.resolve()
    assert.equal(reads, 3)
    await pause.poll()
    assert.equal(pause.status().source, 'steam-cooldown')
    t.mock.timers.tick(1999)
    assert.equal(reads, 3)
    t.mock.timers.tick(1)
    await Promise.resolve()
    assert.equal(reads, 4)
    await pause.poll()
    assert.equal(pause.status().paused, false)
    assert.equal(resumes, 1)

    pause.stop()
    t.mock.timers.tick(15_000)
    await Promise.resolve()
    assert.equal(reads, 4)
})

test('手动状态落盘后生效，重启后恢复仍尊重 Steam 暂停', async () => {
    let saved = null
    const first = createPauseController({
        config: { enabled: false },
        now: () => 100,
        readSteamAppId: () => assert.fail('Steam 探测已关闭'),
        saveManual: async value => { saved = value },
    })
    await first.loadManual()
    await first.poll()
    const manual = await first.setManual({ paused: true, reason: '专注', by: 'ui' })
    assert.equal(manual.reason, '手动暂停：专注')
    assert.deepEqual(saved, { paused: true, reason: '专注', by: 'ui', at: 100 })
    assert.equal(isPauseReason(manual.reason), true)
    assert.equal(isPauseReason('额度暂不足'), false)

    let resumes = 0
    let steam = 37
    const restarted = createPauseController({
        config: { cooldownSeconds: 0 },
        loadManual: async () => saved,
        saveManual: async value => { saved = value },
        readSteamAppId: () => sample(steam),
        onResume: () => resumes++,
    })
    await restarted.loadManual()
    await restarted.poll()
    assert.equal(restarted.status().reason, '手动暂停：专注')
    const resumed = await restarted.setManual({ paused: false, by: 'hub' })
    assert.equal(resumed.manualPaused, false)
    assert.equal(resumed.effectivePaused, true)
    assert.equal(resumed.reason, '用户在玩游戏')
    assert.equal(resumes, 0)
    steam = 0
    await restarted.poll()
    assert.equal(resumes, 1)
    await restarted.setManual({ paused: true, by: 'hub' })
    await restarted.setManual({ paused: false, by: 'hub' })
    assert.equal(resumes, 2)
})

test('手动落盘失败保留原状态，随后写入可以重试', async () => {
    let fail = true
    const pause = createPauseController({
        config: { enabled: false },
        saveManual: () => {
            if (fail) throw Error('write failed')
        },
    })
    await assert.rejects(pause.setManual({ paused: true, by: 'hub' }), /write failed/)
    assert.equal(pause.status().paused, false)
    fail = false
    assert.equal((await pause.setManual({ paused: true, by: 'hub' })).paused, true)
})

test('非 Windows 上默认探测确认没有游戏', async () => {
    const pause = createPauseController({ platform: 'linux' })
    await pause.poll()
    assert.equal(pause.status().paused, false)
    assert.deepEqual(pause.status().steam, {
        enabled: true, initialized: true, appId: 0, lastPlayingAt: null, cooldownUntil: null,
    })
})

test('Windows 注册表命令解析十六进制或十进制 DWORD', async () => {
    for (const raw of ['0x1a', '26']) {
        assert.deepEqual(await readSteamRegistry('win32', async (...args) => {
            assert.deepEqual(args, ['reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'RunningAppID'], {
                windowsHide: true, timeout: 2000,
            }])
            return { stdout: `\r\n    RunningAppID    REG_DWORD    ${raw}\r\n` }
        }), sample(26))
    }
})

test('Windows 缺少键或值视为无游戏，超时和意外错误保留未知状态', async () => {
    const readError = (code, stderr) => async () => { throw Object.assign(new Error(stderr), { code, stderr }) }
    for (const stderr of ['ERROR: The system was unable to find the specified registry key or value.', '错误: 系统找不到指定的注册表项或值。']) {
        assert.deepEqual(await readSteamRegistry('win32', readError(1, stderr)), sample(0))
    }
    assert.deepEqual(await readSteamRegistry('win32', readError(1, 'Access is denied.')), { ok: false })
    assert.deepEqual(await readSteamRegistry('win32', readError(null, 'timeout')), { ok: false })
    assert.deepEqual(await readSteamRegistry('win32', async () => ({ stdout: 'RunningAppID REG_SZ 26' })), { ok: false })
})
