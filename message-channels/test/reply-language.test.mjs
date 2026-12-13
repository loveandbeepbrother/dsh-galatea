/**
 * 回复语言核对：`turnEnd` 上拦下主要是英文的草稿，以及它在 `core.hooks` 上的登记与注销。
 *
 * development_fake：运行态是普通对象（`exitSessions`、`latestUserLanguage` 按测试交回值），
 * 假宿主、假域与 host.test.mjs 同形；平台工厂与存储都不联网。
 *
 * 平台工厂或 peer 包在本树里不可解析时明确 skip，而不是伪造覆盖。
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeContext, createFakeDomain, ownedHome } from './helpers/fake-host.mjs'

const probe = await import('../index.js').then(
    (module) => ({ module: module }),
    (error) => ({ error: error }),
)
if (probe.error !== undefined && probe.error.code !== 'ERR_MODULE_NOT_FOUND') throw probe.error
const unavailable = probe.error === undefined
    ? null
    : '平台工厂或 peer 包在本树不可解析（ERR_MODULE_NOT_FOUND），回复语言核对测试跳过'
const languageTest = unavailable === null
    ? test
    : (name, fn) => test(name, { skip: unavailable }, fn)

const apply = probe.module?.apply
const replyLanguageCheck = probe.module?.replyLanguageCheck

/** 一段编造的英文草稿：四句、带两个数字。 */
const ENGLISH_DRAFT = 'The nightly job finished a little after two. Three checks stayed flat and the fourth one moved: the export step now takes 41 seconds instead of 12, so we should look at it. I traced it to the demo fixture being read once per row, and the next step is to read it a single time and keep it in memory. Nothing else looks wrong and the report is ready when you want it.'

/** 同一件事用中文写。 */
const CHINESE_DRAFT = '后台任务跑完了，三项指标没变，第四项慢了不少：导出那一步现在要 41 秒，以前是 12 秒。我看了一下，是每一行都重读一遍演示用的样例文件，下一步改成只读一次、留在内存里。别的都没问题，报告也整理好了。'

/** 渠道接着的两个会话：一个接群，一个是中枢。 */
const EXITS = [{ sessionId: 's-group', as: 'group' }, { sessionId: 's-hub', as: 'hub' }]

function fakeRuntime(language) {
    return { exitSessions: () => EXITS, latestUserLanguage: async () => language }
}

languageTest('用户最近用中文时，中枢和接群会话拦下英文草稿，未接渠道的会话不拦', async () => {
    const runtime = fakeRuntime('cjk')
    for (const { sessionId } of EXITS) {
        const result = await replyLanguageCheck(runtime, { sessionId, draft: ENGLISH_DRAFT })
        assert.match(result?.reason ?? '', /用中文写/)
    }
    assert.equal(await replyLanguageCheck(runtime, { sessionId: 's-other', draft: ENGLISH_DRAFT }), undefined)
})

languageTest('草稿已是中文，或用户最近没有用中文时，不拦', async () => {
    assert.equal(await replyLanguageCheck(fakeRuntime('cjk'), { sessionId: 's-group', draft: CHINESE_DRAFT }), undefined)
    for (const language of ['latin', null]) {
        assert.equal(await replyLanguageCheck(fakeRuntime(language), { sessionId: 's-group', draft: ENGLISH_DRAFT }), undefined)
    }
})

languageTest('回复语言核对：核心有 hooks 时在 turnEnd 上登记一次，插件停用时注销', async (t) => {
    await ownedHome(t)
    const ctx = createFakeContext({ domain: createFakeDomain() })
    const registrations = []
    const disposals = []
    ctx.core.hooks = {
        failed() {
            return {}
        },
        on(event, handler, options) {
            registrations.push({ event: event, handler: handler, options: options })
            return () => {
                disposals.push(event)
            }
        },
    }

    await apply(ctx)
    assert.deepEqual(registrations.filter(({ event }) => event === 'turnEnd').map(({ options }) => options.id), ['channels-reply-language'])
    assert.deepEqual(disposals, [])

    await ctx.dispose()
    assert.equal(disposals.filter(event => event === 'turnEnd').length, 1)
})
