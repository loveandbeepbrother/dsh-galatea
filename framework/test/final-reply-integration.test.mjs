/** T27 原生：真核心、真 AgentLoop、真 native-hooks；唯一假模型由 harness 提供。 */
import test from 'node:test'
import { suite, enqueueNative, bounded } from './final-reply-matrix.mjs'

test('0446 T27：原生同一定稿矩阵与五读者', { timeout: 170_000 }, async t => {
    await bounded(suite(t, 'native', async (f, scene) => () => enqueueNative(f, scene)), '原生完整矩阵', 165_000)
})
