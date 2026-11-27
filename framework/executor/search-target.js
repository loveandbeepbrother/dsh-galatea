/**
 * 搜索类工具交给守卫的 target。joinsPattern：glob 类为 true，grep 类为 false。
 * Agent SDK 和原生执行方都用它，规则只在这里改。
 * 基础路径用字符串 path，否则用字符串 cwd；拼接模式前去掉基础路径末尾所有的 `/`、`\`。
 */
export function searchTarget({ path, pattern, cwd, joinsPattern }) {
    const base = typeof path === 'string' ? path : (typeof cwd === 'string' ? cwd : undefined)
    if (base === undefined) return undefined
    if (!joinsPattern || typeof pattern !== 'string' || pattern === '') return base
    return `${base.replace(/[\\/]+$/, '')}/${pattern}`
}
