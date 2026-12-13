import assert from 'node:assert/strict'
import test from 'node:test'

import { createClassifier } from '../core/classify.js'
import { drainDisposition } from '../core/deliver.js'

test('来源可以单独声明 onDrain，form 可覆盖顶层，非法处置抛错', () => {
    const { declareSource, declarationOf } = createClassifier({ report: assert.fail })
    const undo = declareSource('development_fake', { onDrain: 'stash', forms: { notice: { onDrain: 'discard' } } })
    assert.equal(declarationOf('development_fake').onDrain, 'stash')
    assert.equal(declarationOf('development_fake', 'notice').onDrain, 'discard')
    for (const onDrain of ['drop', null, true]) {
        assert.throws(() => declareSource('development_fake', { onDrain }), { name: 'TypeError', message: /onDrain/ })
        assert.throws(() => declareSource('development_fake', { onDrain: 'stash', forms: { notice: { onDrain } } }),
            { name: 'TypeError', message: /onDrain/ })
    }
    undo()
    assert.equal(declarationOf('development_fake'), undefined)
})

test('内置来源的排空处置区分通知和实际输入，投递键优先', () => {
    const { declarationOf } = createClassifier({ report: assert.fail })
    const disposition = source => drainDisposition({ source }, declarationOf)
    assert.deepEqual(declarationOf('tool-jobs', 'notice'), {
        annotate: false, speaker: { kind: 'program', plugin: 'tool-jobs' }, onDrain: 'stash',
    })
    assert.equal(disposition({ kind: 'tool-jobs', form: 'notice' }), 'stash')
    for (const source of [
        { kind: 'agent-instructions' }, { kind: 'working-directory' }, { kind: 'user-approval' },
        { kind: 'plan-mode', form: 'notice' }, { kind: 'schedule', form: 'notice' },
    ]) {
        assert.equal(disposition(source), 'discard')
        assert.equal(disposition({ ...source, deliveryKey: 'development_fake-key' }), 'stash')
    }
    for (const kind of ['schedule', 'plan-mode', 'ptc-mode', 'cordis-host-runner', 'development_fake']) {
        assert.equal(disposition({ kind }), 'unkeyed')
    }
})
