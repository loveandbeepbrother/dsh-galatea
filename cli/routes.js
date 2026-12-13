/** 只读排队快照，主人鉴权由上游 Connection 负责。 */
export function registerQueueRoute(connection, snapshot) {
    return connection.fetch.register({
        path: '/api/galatea-cli/queue',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => Response.json(snapshot(), { headers: { 'cache-control': 'no-store' } }),
    })
}
