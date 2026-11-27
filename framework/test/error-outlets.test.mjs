import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createEmbedder } from '../embedder/index.js'
import * as ExperienceModule from '../experience/index.js'
import * as SearchModule from '../search/index.js'
import { makeHarness, waitFor } from './harness.mjs'
import { aggregateError } from './error-fixture.mjs'

async function setup(t) {
    const h = await makeHarness(t, { controller: true })
    await h.createSession('development_fake-session')
    await h.ctx.core.sessions.setHub('development_fake-session', { by: { kind: 'program', plugin: 'test' } })
    let failure = await aggregateError()
    let sends = 0
    const embedder = createEmbedder({ endpoint: 'https://embed.example/v1/embeddings', model: 'development_fake', dimensions: 2, apiKey: 'k', send: async () => { sends++; throw failure } })
    const fibers = []
    fibers.push(await h.ctx.plugin({ name: 'development_fake-embedder', apply: ctx => ctx.provide('embedder', embedder) }))
    fibers.push(await h.ctx.plugin(ExperienceModule, { archiveFile: join(h.root, 'development_fake.sqlite'), pullSeconds: 0, startupDelaySeconds: 3600 }))
    t.after(async () => { for (const fiber of fibers.reverse()) await fiber.dispose() })
    return { h, fibers, sends: () => sends, failWith: value => { failure = value } }
}

const entry = id => ({ id, thread: 'development_fake-thread', at: 1000, tie: 1, role: 'user', kind: '用户', text: 'development_fake：测试条目' })

test('空 message 聚合连接错误：经历库补算告警有连接错误码', async t => {
    const { h, sends } = await setup(t)
    const reports = []
    h.ctx.core.onReport(item => reports.push(item))
    const source = h.ctx.experience.registerSource({ id: 'development-fake', label: 'development_fake', category: 'dsh' })
    source.append([entry('development_fake-first')])
    await waitFor(() => reports.some(item => item.kind === 'experience/embed-failed'), '补算失败告警')
    assert.ok(sends() > 0)
    assert.match(reports.find(item => item.kind === 'experience/embed-failed').text, /ECONNREFUSED/)
})

test('空 message 聚合连接错误：统一检索原因有连接错误码', async t => {
    const { h, fibers, sends } = await setup(t)
    fibers.push(await h.ctx.plugin({ name: 'development_fake-search', inject: SearchModule.inject,
        apply: ctx => SearchModule.apply(ctx, new SearchModule.Config({ file: join(h.root, 'development_fake-search.sqlite') }), { autoStart: false }) }))
    const endpoint = await h.ctx.core.toolEndpoint.open('development_fake-session')
    const response = await fetch(endpoint.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'assistant_search', arguments: { query: 'development_fake', sources: ['experience'] } } }) })
    const body = await response.json()
    assert.equal(body.result.isError, false)
    assert.ok(sends() > 0)
    assert.match(body.result.content[0].text, /原因：[^\n]*ECONNREFUSED/)
})
