(function () {
    var PACKAGE_NAME = '@loveandbeepbrother/dsh-galatea-cli';

    window.__ModuleLoader__.load({
        id: PACKAGE_NAME,
        factory: function (require) {
            var React = require('react');
            var h = React.createElement;
            var amber = 'var(--color-amber-500, #d97706)';

            return {
                inject: ['slots'],
                apply: function (ctx) {
                    var snapshot = null;
                    var listeners = new Set();

                    function subscribe(listener) {
                        listeners.add(listener);
                        return function () { listeners.delete(listener); };
                    }
                    function getSnapshot() { return snapshot; }

                    ctx.effect(function () {
                        var timer;
                        var request;
                        async function refresh() {
                            if (request || document.visibilityState !== 'visible') return;
                            var pending = new AbortController();
                            request = pending;
                            try {
                                var response = await fetch('api/galatea-cli/queue', { credentials: 'same-origin', signal: pending.signal });
                                var next = response.ok ? await response.json() : null;
                                if (next && !pending.signal.aborted) {
                                    snapshot = next;
                                    listeners.forEach(function (listener) { listener(); });
                                }
                            } catch {
                                // 等下一次可见时轮询。
                            } finally {
                                if (request === pending) request = undefined;
                            }
                        }
                        function stop() {
                            clearInterval(timer);
                            request?.abort();
                            request = undefined;
                        }
                        function visibilityChanged() {
                            stop();
                            if (document.visibilityState !== 'visible') return;
                            void refresh();
                            timer = setInterval(refresh, 3000);
                        }
                        document.addEventListener('visibilitychange', visibilityChanged);
                        visibilityChanged();
                        return function () {
                            stop();
                            document.removeEventListener('visibilitychange', visibilityChanged);
                        };
                    }, 'galatea-cli: queue polling');

                    function mount(slot, render) {
                        ctx.effect(function () {
                            return ctx.slots.inject(slot, function () {
                                return ctx.slots.register({ name: slot, id: PACKAGE_NAME }, function QueueMark({ sessionId }) {
                                    var state = React.useSyncExternalStore(subscribe, getSnapshot);
                                    var waiter = state?.waiters.find(function (row) { return row.sessionId === sessionId; });
                                    return waiter ? render(waiter, state) : null;
                                });
                            });
                        }, 'galatea-cli: ' + slot);
                    }

                    mount('sidebar.session.row.leading', function () {
                        return h('span', { 'aria-label': '排队', style: { display: 'inline-block', width: 6, height: 6, borderRadius: '50%', background: amber } });
                    });
                    mount('sidebar.session.row.trailing', function (waiter) {
                        return h('span', { style: { color: amber, fontSize: '0.75em', whiteSpace: 'nowrap' } }, '排队 #' + waiter.position);
                    });
                    mount('sidebar.session.row.hover', function (waiter, state) {
                        var reason = waiter.reason === 'memory' ? '排队等内存' : '排队等 CLI 进程位';
                        var minutes = Math.floor((Date.now() - waiter.since) / 60000);
                        var holders = state.holders.map(function (row) { return row.title || row.sessionId; }).join('、');
                        return h('div', null, reason + ' · 第 ' + waiter.position + ' 位 · 已排 ' + minutes
                            + ' 分钟（当前 ' + state.occupied + '/' + state.maxProcesses + ' 占用' + (holders ? '：' + holders : '') + '）');
                    });
                },
            };
        },
    });
})();
