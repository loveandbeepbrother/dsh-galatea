/** 搜索 target 的共用规则：输入与期望逐行列出，不补全或规范化基础路径。 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { searchTarget } from '../executor/search-target.js'

const cases = [
    ['绝对路径加模式，path 优先于 cwd', { path: '/a/b', pattern: '*.js', cwd: '/ignored', joinsPattern: true }, '/a/b/*.js'],
    ['相对路径保持相对', { path: 'relative/dir', pattern: '*.js', cwd: '/work', joinsPattern: true }, 'relative/dir/*.js'],
    ['没有 path 时用 cwd', { pattern: '*.js', cwd: '/work', joinsPattern: true }, '/work/*.js'],
    ['path 和 cwd 都没有', { pattern: '*.js', joinsPattern: true }, undefined],
    ['末尾混合正反斜杠', { path: 'D:\\a\\b\\/\\//', pattern: 'src/**/*.js', joinsPattern: true }, 'D:\\a\\b/src/**/*.js'],
    ['空模式保留基础路径原样', { path: '/a///', pattern: '', joinsPattern: true }, '/a///'],
    ['grep 只交基础路径，末尾分隔符不动', { path: 'D:\\a\\b\\/\\//', pattern: 'src/**/*.js', joinsPattern: false }, 'D:\\a\\b\\/\\//'],
    ['只有根分隔符时按原规则拼接', { path: '/', pattern: '*.js', joinsPattern: true }, '/*.js'],
]

for (const [name, input, expected] of cases) {
    test(`searchTarget：${name}`, () => {
        assert.equal(searchTarget(Object.freeze(input)), expected)
    })
}
