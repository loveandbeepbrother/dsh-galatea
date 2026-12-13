import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import * as MindModule from '../mind/index.js'
import { createUserMessage, makeHarness, waitFor } from './harness.mjs'

const BY = { kind: 'program', plugin: 'rule-review-mind-test' }
const HUB = { kind: 'session', role: 'hub', sessionId: 'main' }

async function setup(t, service = {}, config = {}) {
    const h = await makeHarness(t)
    const content = h.coreConfig.contentDirectory
    await mkdir(content, { recursive: true })
    const mindFiber = await h.ctx.plugin(MindModule, config)
    const reviewFiber = await h.ctx.plugin({
        name: 'development-fake-rule-review',
        apply: ctx => ctx.provide('ruleReview', {
            isReviewer: () => false,
            readerOf: () => undefined,
            isCandidateToken: () => false,
            checkMindWrite: () => {},
            personaPublished: () => {},
            ...service,
        }),
    })
    t.after(async () => {
        await reviewFiber.dispose()
        await mindFiber.dispose()
    })
    const hub = await h.createSession('main')
    await h.ctx.core.sessions.setHub('main', { by: BY })
    const endpoint = await h.ctx.core.toolEndpoint.open('main')
    const call = async (name, args) => {
        const response = await fetch(endpoint.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        const { result } = await response.json()
        const text = result.content[0].text
        return result.isError ? { error: text } : JSON.parse(text)
    }
    return { h, content, hub, call, mind: h.ctx.mind }
}

test('三个心智更新工具在落盘前提交真实基线和全文，拒绝保留评审编号', async t => {
    const calls = []
    const { h, content, call } = await setup(t, {
        checkMindWrite(plan, who) {
            calls.push({ plan, who })
            throw Object.assign(new Error('等待规矩评审 review-mind-test'), { reviewId: 'review-mind-test' })
        },
    })
    for (const [part, tool, path, kind] of [
        ['personality', 'assistant_persona_update', 'personality.md', 'stable'],
        ['cognition', 'assistant_cognition_update', 'long-term-cognition.md'],
        ['standing', 'assistant_standing_update', 'standing-memory.md'],
    ]) {
        await writeFile(join(content, path), '原文件。\n')
        const base = await h.ctx.core.content.read(path)
        const written = await call(tool, { text: '新文件。', baseHash: base.hash, kind, summary: '改一处' })
        assert.match(written.error, /review-mind-test/)
        const checked = calls.at(-1)
        assert.deepEqual(checked.plan, { path, base, text: '新文件。\n', stable: kind === 'stable', summary: '改一处' })
        assert.equal(checked.who.sessionId, 'main')
        assert.deepEqual(await h.ctx.core.content.read(path), base)
    }
    assert.deepEqual(await h.ctx.mind.candidates(), [])
    assert.ok((await call('assistant_between_us_update', { text: '共度片刻。', baseHash: '', summary: '写近况' })).hash)
    assert.equal(calls.length, 3)
})

test('评审批次使用同一个人格候选流程，水位回调在本人确认发布后触发', async t => {
    const candidateToken = Symbol('development_fake')
    const events = []
    const { h, content, hub, call, mind } = await setup(t, {
        isCandidateToken: token => token === candidateToken,
        async candidateCreated(code, reviewId) {
            assert.match((await h.ctx.core.content.read(`candidates/${code}.md`)).text, /^state: pending$/m)
            events.push(['候选', code, reviewId])
        },
        async personaPublished(code) {
            assert.equal((await h.ctx.core.content.read('hub-persona.md')).text, '变化后。\n')
            events.push(['发布', code])
        },
    }, { personaFile: 'hub-persona.md' })
    await writeFile(join(content, 'hub-persona.md'), '变化前。\n')
    const plan = await mind.prepareRuleWrite({ part: 'personality', personaKind: 'stable', edits: [{ old: '前', new: '后' }], summary: '变化' }, HUB)
    assert.equal(mind.ruleReviewTarget(), plan.path)
    await assert.rejects(mind.createRuleCandidate(plan, HUB, { token: Symbol('development_fake') }), /无权/)
    const pending = await mind.createRuleCandidate(plan, HUB, { token: candidateToken, reviewId: 'review-mind-test' })
    const code = pending.candidate
    assert.equal(pending.published, false)
    assert.deepEqual(events, [['候选', code, 'review-mind-test']])
    assert.equal((await h.ctx.core.content.read(plan.path)).text, '变化前。\n')
    assert.match((await call('assistant_persona_decide', { candidate: code, decision: 'confirm' })).error, /用户本人/)
    assert.equal(events.length, 1)
    hub.followup(createUserMessage({ content: [{ type: 'text', text: pending.confirmPhrase }], source: { kind: 'user', principal: { kind: 'owner' } } }))
    await waitFor(async () => (await h.turnEnds('main')).length === 1, '本人确认后的会话轮次')
    assert.equal((await call('assistant_persona_decide', { candidate: code, decision: 'confirm' })).state, 'confirmed')
    assert.deepEqual(events, [['候选', code, 'review-mind-test'], ['发布', code]])
})

test('评审快照使用团队成员当前心智和共用段，评审会话跳过普通心智段', async t => {
    const { h, content, mind } = await setup(t, { isReviewer: id => id === 'reviewer' })
    await h.createSession('member')
    await h.createSession('reviewer')
    await h.ctx.core.sessions.assign('member', 'team', { team: 'demo', member: 'writer', by: BY })
    await mkdir(join(content, 'teams', 'demo', 'writer'), { recursive: true })
    await mkdir(join(content, 'teams', '_common'), { recursive: true })
    await writeFile(join(content, 'personality.md'), '中枢人格。')
    await writeFile(join(content, 'between-us.md'), '共同经历。')
    await writeFile(join(content, 'teams', 'demo', 'writer', 'persona.md'), '成员人格。')
    await writeFile(join(content, 'teams', 'demo', 'writer', 'cognition.md'), '成员认知。')
    await writeFile(join(content, 'teams', 'demo', 'writer', 'standing.md'), '成员事实。')
    await writeFile(join(content, 'teams', '_common', 'rules.md'), '公共规则。')
    const team = h.ctx.core.sessions.teamOf('member')
    assert.deepEqual(await mind.ruleReviewContext('member'), {
        persona: '成员人格。', cognition: '成员认知。', standing: '成员事实。', team, common: '公共规则。',
    })
    const hub = await h.ctx.core.segments.preview('main')
    assert.equal(hub.opening.find(entry => entry.name === 'mind').text, '中枢人格。')
    assert.equal(hub.opening.find(entry => entry.name === 'between-us').text, '共同经历。')
    const reviewer = await h.ctx.core.segments.preview('reviewer')
    assert.ok(reviewer.opening.every(entry => !['mind', 'between-us', 'team-common'].includes(entry.name)))
})
