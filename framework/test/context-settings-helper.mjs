/** 经真实 MCP 端点调中枢设置工具；仅创建 development_fake 测试会话。 */
export async function settingsCall(h, args) {
    const id = 'development-fake-settings-hub'
    if (h.ctx.core.sessions.hub() !== id) {
        await h.createSession(id)
        await h.ctx.core.sessions.setHub(id, { by: { kind: 'program', plugin: 'development_fake' } })
    }
    const endpoint = await h.ctx.core.toolEndpoint.open(id)
    const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'assistant_settings', arguments: args } }),
    })
    const body = JSON.parse(await response.text())
    if (body.error) throw new Error(body.error.message)
    const text = body.result.content.map(part => part.text ?? '').join('\n')
    if (body.result.isError) throw new Error(text)
    return JSON.parse(text)
}
