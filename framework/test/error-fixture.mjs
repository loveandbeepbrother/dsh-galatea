// development_fake：仅本机已关闭的临时端口，错误来自真实 TCP 连接。
import { createServer, createConnection } from 'node:net'
import { once } from 'node:events'

export async function connectionError(host = '127.0.0.1') {
    const server = createServer()
    server.listen(0, host)
    await once(server, 'listening')
    const { port } = server.address()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    return new Promise((resolve, reject) => {
        const socket = createConnection({ host, port })
        socket.once('error', resolve)
        socket.once('connect', () => { socket.destroy(); reject(new Error('临时端口意外被占用')) })
    })
}

export async function aggregateError() {
    const errors = [await connectionError(), await connectionError('127.0.0.2')]
    return Object.assign(new AggregateError(errors, ''), { code: errors[0].code })
}
