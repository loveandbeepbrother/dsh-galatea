/**
 * team 面板（第 5 步）：左侧栏一个入口“Team”，点开在主区显示。
 *
 * - 五个标签：群、看板、待拍板、待试玩、成员。数据经 routes.js 的主人路由取，页面开着时每 5 秒刷新，收起来（页面不可见）就停。
 * - 用户在群里发言，在看板和待拍板详情中核对依据、填写意见，按锁定版次确认决定。
 * - 读不到的（用量、额度）写明“读不到”，不显示 0 或旧值；额度到线时写明 Claude 成员已暂停。
 *
 * 手写的 lazy CJS，和消息渠道、本机插件的客户端一样。所有请求路径都是相对文档的（不以 / 开头）。
 */

// DSH 把各插件的前端脚本放进同一个全局作用域、factory 稍后才执行：顶层声明会被别的插件的同名声明盖掉，
// 所以整份包在函数里，不往全局放任何名字。
(function () {
    var PACKAGE_NAME = '@loveandbeepbrother/dsh-galatea-team';

    window.__ModuleLoader__.load({
        id: PACKAGE_NAME,
        factory: function (require) {
            var React = require('react');
            var h = React.createElement;
            var useState = React.useState;
            var useEffect = React.useEffect;
            var useCallback = React.useCallback;
            var useRef = React.useRef;

            var PANEL_ID = 'galatea-team';
            var BASE = 'api/galatea-team/';
            var REFRESH_MS = 5000;
            var BLOCK_NAMES = { notice: '公告', task: '任务', merge: '待合流', decide: '待拍板', playtest: '待试玩' };
            var STATUS_NAMES = { todo: '待办', doing: '进行中', review: '待验', playtest: '待试玩', done: '完成', blocked: '卡住', closed: '关闭' };
            var KIND_NAMES = { producer: '制作人', lead: '负责人', reviewer: '审核', monitor: '监察' };
            var RUNNER_NAMES = { 'agent-sdk': 'Claude', native: '原生', cli: 'CLI' };
            var RULE_NAMES = { approve: '批准', reject: '不批', choose: '拍板', 'need-info': '要补材料', defer: '暂缓' };
            var IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'];
            var WINDOWS_PATH = /^[A-Za-z]:[\\/]/;
            // 先匹配带分隔符的引用和网址，再从其余文本识别裸路径。
            var LOCAL_REF = /!?\[[^\]]*\]\(<([^>]+)>\)|!?\[[^\]]*\]\(([^)\s]+)\)|`([A-Za-z]:[\\/][^`\r\n]+)`|https?:\/\/[^\s<>"'`]+|(?<![A-Za-z0-9_\\/])([A-Za-z]:[\\/][^\s<>"|`。，、；：！？]*)/gi;

            function request(path, body) {
                var options = body === undefined ? { credentials: 'same-origin' } : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
                return fetch(BASE + path, options).then(function (response) {
                    if (response.ok) return response.json();
                    return response.json().catch(function () { return null; }).then(function (data) {
                        var error = new Error(data && data.error ? data.error : '请求失败（' + response.status + '）');
                        error.status = response.status;
                        error.data = data;
                        throw error;
                    });
                });
            }

            function time(at) {
                var d = new Date(at);
                var pad = function (n) { return (n < 10 ? '0' : '') + n; };
                return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
            }
            function tokens(n) {
                return n >= 10000 ? (Math.round(n / 1000) / 10) + ' 万' : String(n);
            }
            function open(item) { return item.status !== 'done' && item.status !== 'closed'; }
            function pendingApproval(item) { return item.needsApproval && !item.approved && open(item); }

            function isLocalPath(path) {
                return WINDOWS_PATH.test(path) || /^\/(?!\/)/.test(path);
            }

            function localRef(path) {
                var windows = WINDOWS_PATH.test(path);
                var normalized = windows ? path.replace(/[\\/]+/g, '/') : path;
                var base = normalized.replace(/\/+$/, '');
                var name = base.split('/').pop() || normalized;
                var suffix = /\.[a-z0-9]{1,12}$/i.exec(name);
                var ext = suffix && suffix.index > 0 && !normalized.endsWith('/') ? suffix[0].toLowerCase() : '';
                return {
                    key: windows ? base.toLowerCase() : base || '/',
                    name: name, path: path, ext: ext,
                    kind: IMAGE_EXTS.indexOf(ext) >= 0 ? 'image' : ext ? 'file' : 'dir',
                };
            }

            function extractLocalRefs(text) {
                var originals = new Map();
                if (typeof text !== 'string') return [];
                for (var match of text.matchAll(LOCAL_REF)) {
                    var path = match[1] || match[2] || match[3] || (match[4] && match[4].replace(/[。，、；：！？,;:!?)）\]】'"]+$/, ''));
                    if (!path || !isLocalPath(path)) continue;
                    var ref = localRef(path);
                    if (!originals.has(ref.key)) originals.set(ref.key, ref);
                }
                return Array.from(originals.values());
            }

            function originalQuery(team, path) {
                return '?team=' + encodeURIComponent(team) + '&path=' + encodeURIComponent(path);
            }

            function originalButton(label, click, disabled) {
                return h('button', { type: 'button', className: 'gt-btn', onClick: click, disabled: disabled }, label);
            }

            function OpenOriginalButtons(props) {
                var statusHooks = useState('');
                var status = statusHooks[0], setStatus = statusHooks[1];
                var busyHooks = useState(false);
                var busy = busyHooks[0], setBusy = busyHooks[1];
                function launch(action) {
                    setBusy(true);
                    setStatus('正在打开…');
                    request('file-open', { team: props.team, path: props.path, action: action }).then(function () {
                        setStatus('');
                    }, function (error) {
                        setStatus('打开失败：' + error.message);
                    }).then(function () { setBusy(false); });
                }
                return h(React.Fragment, null,
                    props.directory ? null : originalButton(props.openLabel, function () { launch('open'); }, busy),
                    originalButton('打开文件夹', function () { launch('reveal'); }, busy),
                    status ? h('span', { className: 'gt-original-status', role: 'status' }, status) : null);
            }

            function OriginalImage(props) {
                var errorHooks = useState(false);
                var failed = errorHooks[0], setFailed = errorHooks[1];
                if (failed) return h('div', { className: 'gt-original-status' }, '无法显示原图，请检查文件是否存在或有权访问。');
                var image = h('img', { src: BASE + 'file' + originalQuery(props.team, props.entry.path), alt: props.entry.name,
                    onError: function () { setFailed(true); } });
                return props.onPreview ? h('button', { type: 'button', className: 'gt-original-preview',
                    'aria-label': '看原图 · ' + props.entry.name, onClick: props.onPreview }, image) : image;
            }

            function OriginalCard(props) {
                var entry = props.entry;
                var dirHooks = useState({ listing: null, busy: false, error: '' });
                var dir = dirHooks[0], setDir = dirHooks[1];
                var directory = entry.kind === 'dir';
                var image = entry.kind === 'image';
                function toggleDirectory() {
                    if (dir.listing) {
                        setDir({ listing: null, busy: false, error: '' });
                        return;
                    }
                    setDir({ listing: null, busy: true, error: '' });
                    request('dir' + originalQuery(props.team, entry.path)).then(function (listing) {
                        setDir({ listing: listing, busy: false, error: '' });
                    }, function (error) {
                        setDir({ listing: null, busy: false, error: '读取目录失败：' + error.message });
                    });
                }
                return h('div', { className: dir.listing ? 'gt-original-expanded' : undefined },
                    h('div', { className: 'gt-original', title: entry.path },
                        h('div', { className: 'gt-original-heading' }, h('strong', null, entry.name),
                            h('span', { className: 'gt-chip' }, directory ? '目录' : entry.ext.slice(1).toUpperCase() || '文件')),
                        image ? h(OriginalImage, { team: props.team, entry: entry, onPreview: props.onPreview }) :
                            h('div', { className: 'gt-meta gt-original-path' }, entry.path),
                        h('div', { className: 'gt-original-actions' },
                            image ? originalButton('看原图', props.onPreview) : null,
                            directory ? originalButton(dir.listing ? '收起原件' : '展开原件', toggleDirectory, dir.busy) : null,
                            h(OpenOriginalButtons, { team: props.team, path: entry.path, directory: directory, openLabel: '打开' }),
                            dir.busy || dir.error ? h('span', { className: 'gt-original-status', role: 'status' }, dir.error || '正在读取目录…') : null)),
                    dir.listing ? h('div', { className: 'gt-original-children' },
                        dir.listing.truncated ? h('div', { className: 'gt-meta' }, '共 ' + dir.listing.total + ' 项，仅显示前 100 项') : null,
                        dir.listing.entries.length ? h(OriginalCards, {
                            entries: dir.listing.entries, team: props.team, onLightbox: props.onLightbox,
                        }) : h('div', { className: 'gt-meta' }, '这个目录没有可显示的原件。')) : null);
            }

            function OriginalCards(props) {
                var entries = props.entries;
                if (!entries.length) return null;
                var images = entries.filter(function (entry) { return entry.kind === 'image'; });
                return h('div', { className: 'gt-originals' }, entries.map(function (entry) {
                    return h(OriginalCard, { key: entry.key || entry.path, entry: entry, team: props.team, onLightbox: props.onLightbox,
                        onPreview: function () { props.onLightbox(props.team, images, images.indexOf(entry)); } });
                }));
            }

            function TextOriginals(props) {
                var entries = extractLocalRefs(props.text);
                if (props.path && isLocalPath(props.path)) {
                    var ref = localRef(props.path);
                    if (!entries.some(function (entry) { return entry.key === ref.key; })) entries.unshift(ref);
                }
                return h(OriginalCards, { entries: entries, team: props.team, onLightbox: props.onLightbox });
            }

            function OriginalLightbox(props) {
                var zoomHooks = useState(false);
                var actual = zoomHooks[0], setActual = zoomHooks[1];
                var dialogRef = useRef(null);
                var group = props.group;
                var entry = group.images[group.index];
                var previous = group.index > 0;
                var next = group.index < group.images.length - 1;
                useEffect(function () {
                    var dialog = dialogRef.current;
                    if (!dialog) return;
                    dialog.showModal();
                    return function () { dialog.close(); };
                }, []);
                useEffect(function () {
                    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
                    function onKey(event) {
                        if (event.key === 'Escape') {
                            event.preventDefault();
                            props.onClose();
                        } else if ((event.key === 'ArrowLeft' && previous) || (event.key === 'ArrowRight' && next)) {
                            event.preventDefault();
                            props.onMove(event.key === 'ArrowLeft' ? -1 : 1);
                        }
                    }
                    window.addEventListener('keydown', onKey);
                    return function () { window.removeEventListener('keydown', onKey); };
                }, [previous, next, props.onClose, props.onMove]);
                return h('dialog', { ref: dialogRef, className: 'gt-lightbox', role: 'dialog', 'aria-modal': true, 'aria-label': '查看原图',
                    onClick: function (event) { if (event.target === event.currentTarget) props.onClose(); },
                    onCancel: function (event) { event.preventDefault(); props.onClose(); } },
                    h('div', { className: 'gt-lightbox-bar' },
                        h('div', { className: 'gt-lightbox-title', title: entry.path }, h('strong', null, entry.name),
                            h('div', { className: 'gt-original-path' }, entry.path)),
                        h('div', { className: 'gt-original-actions' },
                            group.images.length > 1 ? h(React.Fragment, null,
                                originalButton('上一张', function () { props.onMove(-1); }, !previous),
                                h('span', null, (group.index + 1) + ' / ' + group.images.length),
                                originalButton('下一张', function () { props.onMove(1); }, !next)) : null,
                            originalButton(actual ? '适应窗口' : '1:1 原尺寸', function () { setActual(!actual); }),
                            h(OpenOriginalButtons, { key: entry.path, team: group.team, path: entry.path, openLabel: '打开原件' }),
                            originalButton('关闭', props.onClose))),
                    h('div', { className: 'gt-lightbox-stage' + (actual ? ' actual' : ''),
                        onClick: function (event) { if (event.target === event.currentTarget) props.onClose(); } },
                        h(OriginalImage, { key: entry.path, team: group.team, entry: entry })));
            }

            var CSS = [
                // 主区可能铺着主题的背景图：面板自己要有底色，字才看得清。
                '.gt{height:100%;min-height:0;box-sizing:border-box;display:flex;flex-direction:column;font-size:13px;color:#1f2329;background:rgba(255,255,255,.93);backdrop-filter:blur(10px);}',
                '.gt-head{padding:12px 16px 0;border-bottom:1px solid var(--dsw-border-subtle,#e6e6ea);}',
                '.gt-title{display:flex;justify-content:space-between;align-items:center;}',
                '.gt-title b{font-size:15px;}',
                '.gt-controls{display:flex;align-items:center;gap:8px;}',
                '.gt-pause-active{color:var(--dsw-accent,#3b6cf6);font-weight:600;}',
                '.gt select,.gt textarea,.gt input{font:inherit;color:inherit;background:var(--dsw-surface,#fff);border:1px solid var(--dsw-border-subtle,#e6e6ea);border-radius:6px;padding:3px 6px;}',
                '.gt-tabs{display:flex;gap:16px;margin-top:8px;}',
                '.gt-tab{padding:6px 0;cursor:pointer;color:var(--dsw-text-secondary,#8a8f99);border-bottom:2px solid transparent;}',
                '.gt-tab.on{color:inherit;font-weight:600;border-color:var(--dsw-accent,#3b6cf6);}',
                '.gt-badge{display:inline-block;min-width:16px;padding:0 5px;margin-left:3px;border-radius:8px;background:#d64545;color:#fff;font-size:11px;line-height:16px;text-align:center;}',
                '.gt-badge.gray{background:#b8bcc4;}',
                '.gt-body{flex:1;min-height:0;overflow:auto;padding:10px 16px;}',
                '.gt-banner{margin:10px 16px 0;padding:8px 10px;border-radius:8px;background:#fff6ec;border:1px solid #f3d2ae;}',
                '.gt-banner b{color:#d9822b;}',
                '.gt-error{margin:10px 16px 0;padding:8px 10px;border-radius:8px;background:#fdecec;border:1px solid #f2b8b8;color:#a33;}',
                '.gt-msg{padding:7px 0;border-bottom:1px dashed var(--dsw-border-subtle,#eee);white-space:pre-wrap;word-break:break-word;}',
                '.gt-msg.sys{border:none;margin:4px 0;padding:7px 8px;border-radius:6px;background:var(--dsw-surface-sunken,#f6f6f7);color:var(--dsw-text-secondary,#666);font-size:12px;}',
                '.gt-msg.up{border:none;margin:4px 0;padding:7px 8px;border-radius:6px;background:#fff6ec;}',
                '.gt-msg.me{background:#eef4ff;border:none;margin:4px 0;padding:7px 8px;border-radius:6px;}',
                '.gt-meta{color:var(--dsw-text-secondary,#8a8f99);font-size:11.5px;}',
                '.gt-at{color:var(--dsw-accent,#3b6cf6);}',
                '.gt-chip{display:inline-block;padding:0 6px;margin-left:4px;border-radius:4px;background:#eef2ff;color:#3b4b8f;font-size:11px;}',
                '.gt-compose{border-top:1px solid var(--dsw-border-subtle,#e6e6ea);padding:8px 16px 12px;}',
                '.gt-compose textarea{width:100%;min-height:54px;box-sizing:border-box;resize:vertical;}',
                '.gt-row{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap;}',
                '.gt-btn{display:inline-block;padding:3px 10px;border-radius:6px;border:1px solid var(--dsw-border-subtle,#d9d9de);background:var(--dsw-surface,#fff);cursor:pointer;font-size:12px;color:inherit;}',
                '.gt-btn.primary{background:var(--dsw-accent,#3b6cf6);border-color:var(--dsw-accent,#3b6cf6);color:#fff;}',
                '.gt-btn.ok{background:#2e9d5b;border-color:#2e9d5b;color:#fff;}',
                '.gt-btn.bad{background:#d64545;border-color:#d64545;color:#fff;}',
                '.gt-btn[disabled]{opacity:.5;cursor:default;}',
                '.gt-group h4{margin:10px 0 4px;font-size:12px;color:var(--dsw-text-secondary,#8a8f99);}',
                '.gt-item{border:1px solid var(--dsw-border-subtle,#e6e6ea);border-radius:8px;padding:8px 10px;margin-bottom:6px;}',
                '.gt-item .t{font-weight:600;}',
                '.gt-item .s{color:var(--dsw-text-secondary,#8a8f99);font-size:11.5px;margin-top:2px;white-space:pre-wrap;}',
                '.gt-confirm{margin-top:8px;padding:8px;border-radius:6px;background:var(--dsw-surface-sunken,#f6f6f7);}',
                '.gt-mem{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px dashed var(--dsw-border-subtle,#eee);}',
                '.gt-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;vertical-align:1px;background:#b8bcc4;}',
                '.gt-dot.run{background:#2e9d5b;}.gt-dot.queue{background:#d9822b;}.gt-dot.off{background:transparent;border:1px solid #b8bcc4;}',
                '.gt-num{color:var(--dsw-text-secondary,#8a8f99);font-size:11.5px;text-align:right;}',
                '.gt-quota{margin-top:12px;padding:8px;border-radius:8px;background:var(--dsw-surface-sunken,#f6f6f7);}',
                '.gt-body.gt-detail-body{display:flex;overflow:hidden;padding:0;}',
                '.gt-detail{--gt-line:var(--dsw-border-subtle,#e0e4eb);display:grid;grid-template-columns:250px minmax(0,1fr) 210px;width:100%;min-height:0;color:#182130;line-height:1.6;}',
                '.gt-list,.gt-main,.gt-aside{min-width:0;overflow:auto;}',
                '.gt-list,.gt-aside{background:var(--dsw-surface,#fff);}',
                '.gt-list{border-right:1px solid var(--gt-line);}',
                '.gt-group-title{margin:0;padding:9px 14px 4px;color:#596578;font-size:12px;}',
                '.gt-card-link{display:block;text-align:left;font:inherit;color:inherit;width:100%;border:0;border-bottom:1px solid var(--gt-line);border-left:3px solid transparent;padding:10px 12px;background:transparent;cursor:pointer;overflow-wrap:anywhere;}',
                '.gt-card-link:hover,.gt-card-link[aria-current]{background:#edf2ff;}.gt-card-link[aria-current]{border-left-color:#3768f6;}',
                '.gt-card-link strong{display:block;line-height:1.45;}.gt-card-sub{display:block;color:#526078;font-size:11.5px;}',
                '.gt-main{display:flex;flex-direction:column;background:#f4f6f8;}.gt-content{padding:16px 20px;min-width:0;flex:1;}',
                '.gt-detail-head{display:flex;justify-content:space-between;gap:8px;align-items:flex-start;}.gt-detail-head .gt-btn{flex-shrink:0;}',
                '.gt-detail h2{margin:5px 0 8px;font-size:19px;line-height:1.4;overflow-wrap:anywhere;}',
                '.gt-detail .gt-meta{color:#536076;}.gt-detail .gt-pill{display:inline-block;border:1px solid #dce3f0;border-radius:12px;padding:0 7px;margin:2px 4px 2px 0;background:#fff;font-size:11.5px;}',
                '.gt-detail button.gt-pill{font-family:inherit;cursor:pointer;color:#214ebb;background:#edf2ff;border-color:#cddaff;}',
                '.gt-detail .gt-pill.alert{background:#fff2ef;color:#992626;border-color:#f2c6bf;}.gt-detail .gt-pill.wait{background:#fff6ea;color:#865016;border-color:#f0d2ad;}',
                '.gt-section{margin-top:12px;border:1px solid var(--gt-line);border-radius:8px;padding:11px 13px;background:var(--dsw-surface,#fff);overflow-wrap:anywhere;}',
                '.gt-section h3{margin:0 0 6px;color:#49566b;font-size:12.5px;}.gt-section p{margin:4px 0;white-space:pre-wrap;}',
                '.gt-section.gt-blocked{background:#fff7f6;border-color:#f4bab5;}.gt-table-wrap{overflow-x:auto;}.gt-section table{border-collapse:collapse;width:100%;margin:4px 0;}',
                '.gt-section th,.gt-section td{border-bottom:1px solid var(--gt-line);padding:5px 8px;text-align:left;}.gt-section th{color:#49566b;}',
                '.gt-option{margin:6px 0;display:flex;align-items:flex-start;gap:7px;padding:8px 10px;border:1px solid var(--gt-line);border-radius:7px;}',
                '.gt-option.recommended{border-color:#a8c3ff;background:#f5f8ff;}.gt-option.selected{border-color:#3768f6;background:#edf2ff;}',
                '.gt-option input{margin-top:4px;}.gt-option strong,.gt-option span{overflow-wrap:anywhere;}.gt-option p{font-size:12px;color:#43506a;}',
                '.gt-recommendation{border-left:3px solid #3768f6;padding:5px 9px;background:#f4f7fb;white-space:pre-wrap;}',
                '.gt-ref{border:1px solid var(--gt-line);border-radius:6px;margin:6px 0;}.gt-ref summary{cursor:pointer;background:#f6f7f9;padding:5px 8px;}',
                '.gt-ref-content{padding:5px 8px;}.gt-ref pre{white-space:pre-wrap;margin:4px 0;}.gt-acceptance{display:grid;gap:5px;}',
                '.gt-acceptance label{display:flex;gap:6px;align-items:baseline;}.gt-acceptance input{accent-color:#168349;}',
                '.gt-timeline{list-style:none;margin:0;padding:0 0 0 16px;border-left:2px solid var(--gt-line);}.gt-timeline li{position:relative;margin:0 0 9px;}',
                '.gt-timeline li::before{content:"";position:absolute;top:7px;left:-22px;width:9px;height:9px;border-radius:50%;background:#71809a;}',
                '.gt-timeline .decision::before{background:#7545c9;}.gt-timeline .delivery::before{background:#168349;}.gt-timeline time{margin-right:6px;color:#536076;font-size:11px;}',
                '.gt-timeline p{background:#f7f8fa;padding:5px 7px;border-radius:4px;}',
                '.gt-actions{padding:10px 13px;border-top:1px solid var(--gt-line);background:var(--dsw-surface,#fff);}.gt-actions .gt-row{justify-content:flex-start;}',
                '.gt-actions textarea,.gt-card-post textarea,.gt-legacy-choice{width:100%;box-sizing:border-box;resize:vertical;}.gt-card-post{margin-top:10px;}',
                '.gt-aside{padding:16px 13px;border-left:1px solid var(--gt-line);overflow-wrap:anywhere;}.gt-aside dl{margin:0;}',
                '.gt-aside dt{margin-top:9px;color:#536076;font-size:11.5px;}.gt-aside dd{margin:1px 0 0;}',
                '.gt-card-feedback{margin:10px 0;padding:6px 9px;border-radius:6px;background:#fff2da;color:#70420c;}.gt-card-feedback:empty{display:none;}',
                '.gt-originals{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:8px;margin:8px 0;white-space:normal;}',
                '.gt-original{display:grid;gap:6px;padding:8px;border:1px solid var(--dsw-border-subtle,#e0e4eb);border-radius:8px;background:var(--dsw-surface,#fff);}',
                '.gt-original-heading,.gt-original-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}',
                '.gt-original-heading,.gt-original-path,.gt-original-status{overflow-wrap:anywhere;}.gt-original-status{font-size:12px;}',
                '.gt-original-preview{display:grid;grid-template-columns:minmax(0,1fr);place-items:center;min-width:0;border:0;border-radius:5px;padding:0;background:var(--dsw-surface-sunken,#f6f6f7);cursor:zoom-in;}',
                '.gt-original-preview img{display:block;max-height:220px;max-width:100%;object-fit:contain;}',
                '.gt-original-expanded{grid-column:1/-1;min-width:0;}.gt-original-children{margin:8px 0 0 10px;padding-left:10px;border-left:2px solid var(--dsw-border-subtle,#e0e4eb);}',
                '.gt-lightbox{position:fixed;inset:0;box-sizing:border-box;width:100%;height:100%;max-width:none;max-height:none;margin:0;padding:0;border:0;background:transparent;color:#fff;font-size:13px;}',
                '.gt-lightbox[open]{display:flex;flex-direction:column;}.gt-lightbox::backdrop{background:rgba(15,19,25,.92);}',
                '.gt-lightbox-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;background:#222832;}.gt-lightbox-title{min-width:0;overflow-wrap:anywhere;}',
                '.gt-lightbox .gt-btn{color:#1f2329;}',
                '.gt-lightbox-stage{display:flex;flex:1;min-height:0;overflow:auto;}.gt-lightbox-stage img{display:block;flex:none;margin:auto;max-width:100%;max-height:100%;object-fit:contain;}',
                '.gt-lightbox-stage.actual img{max-width:none;max-height:none;}.gt-lightbox-stage .gt-original-status{margin:auto;}',
                '@media(max-width:959px){.gt-detail{grid-template-columns:250px minmax(0,1fr);grid-template-rows:minmax(min-content,auto) auto;overflow:auto;}.gt-list{grid-row:1 / span 2;}.gt-main{overflow:visible;}.gt-aside{grid-column:2;border:0;border-top:1px solid var(--gt-line);}}',
                '@media(max-width:620px){.gt-detail{grid-template-columns:minmax(0,1fr);}.gt-list{grid-row:auto;max-height:185px;border-right:0;border-bottom:1px solid var(--gt-line);}.gt-aside{grid-column:1;}.gt-content{padding:10px;}}',
            ].join('');

            var FIELD_NAMES = { goal: '目标', deliverables: '交付', scope: '范围', progress: '最新进度', spec: '规格', question: '要定的问题', why: '为什么现在定', options: '选项' };
            var INTERNAL_FIELDS = ['blockedOn', 'branch', 'preparedSha', 'preparedMain', 'testPassed', 'mergedSha', 'lastPrepare', 'rejected', 'userRejection', 'blockedBefore', 'choice', 'choiceNote', 'needInfo', 'deferred', 'acceptance', 'commit', 'commitSummary', 'review', 'reviewSummary', '评审'];
            var REF_NAMES = { quote: '你的原话', task: '任务', message: '群消息', code: '代码', doc: '文档', other: '其他' };

            function section(title, content, className) {
                return h('section', { key: title, className: 'gt-section' + (className ? ' ' + className : '') }, h('h3', null, title), content);
            }

            function Fields(props) {
                var fields = props.item.fields || {};
                return Object.keys(fields).filter(function (key) {
                    return fields[key] !== '' && INTERNAL_FIELDS.indexOf(key) < 0;
                }).map(function (key) {
                    return h('section', { key: key, className: 'gt-section' },
                        h('h3', null, Object.hasOwn(FIELD_NAMES, key) ? FIELD_NAMES[key] : key),
                        h('p', null, fields[key]),
                        h(TextOriginals, { text: fields[key], team: props.team, onLightbox: props.onLightbox }));
                });
            }

            function Acceptance(props) {
                var item = props.item;
                if (item.acceptance === undefined) {
                    return item.fields.acceptance ? section('验收标准', h('p', null, item.fields.acceptance)) : null;
                }
                return section('验收标准', item.acceptance.length === 0 ? h('p', { className: 'gt-meta' }, '暂无验收项') :
                    h('div', { className: 'gt-acceptance' }, item.acceptance.map(function (entry) {
                        return h('label', { key: entry.id },
                            h('input', { type: 'checkbox', checked: entry.done, disabled: true, readOnly: true }),
                            h('span', null, entry.text, entry.note ? h('small', { className: 'gt-meta' }, '（' + entry.note + '）') : null));
                    })));
            }

            function rulingText(value) {
                return (RULE_NAMES[value.kind || 'approve'] || value.kind) + (value.choice ? ' ' + value.choice : '') +
                    '：“' + value.quote + '”' + (value.note && value.note !== value.quote ? '（意见：' + value.note + '）' : '');
            }

            function rulingSource(value) {
                var recorder = value.recordedBy === 'ui' ? '界面记录' : value.recordedBy + ' 代录';
                return [value.source, recorder, value.revision !== undefined ? '第 ' + value.revision + ' 版' : ''].filter(Boolean).join(' · ');
            }

            function deliverySummary(fields) {
                return [
                    fields.branch ? '分支 ' + fields.branch : '',
                    fields.preparedSha ? '待合流提交 ' + fields.preparedSha : '',
                    fields.mergedSha ? '已合流提交 ' + fields.mergedSha : '',
                    fields.commitSummary || fields.commit ? '提交摘要：' + (fields.commitSummary || fields.commit) : '',
                    fields.reviewSummary || fields.review || fields['评审'] ? '评审摘要：' + (fields.reviewSummary || fields.review || fields['评审']) : '',
                ].filter(Boolean).join('\n');
            }

            function Timeline(props) {
                var item = props.item;
                var activity = (item.history || []).map(function (entry, index) {
                    return { key: 'history-' + index, at: entry.at, label: entry.by + ' · ' + entry.text };
                }).concat(props.rulings.map(function (value) {
                    return { key: 'ruling-' + value.n, at: value.at, kind: 'decision', label: '你' + rulingText(value), detail: rulingSource(value) };
                }), props.messages.filter(function (message) {
                    return message.task === item.id && message.systemKind !== 'decision';
                }).map(function (message) {
                    var sender = message.from === 'user' ? '你' : message.from === 'system' ? '程序' : message.from;
                    return { key: 'message-' + message.seq, at: message.at, label: sender + ' · 群 #' + message.seq, detail: message.text };
                }));
                var delivery = item.block === 'decide' ? '' : deliverySummary(item.fields);
                if (delivery) activity.push({ key: 'delivery-summary', at: item.updatedAt, kind: 'delivery', label: '当前分支 · 提交 · 评审', detail: delivery });
                activity.sort(function (a, b) { return a.at - b.at; });
                return section(item.block === 'decide' ? '前因后果' : '动态', activity.length ?
                    h('ol', { className: 'gt-timeline' }, activity.map(function (entry) {
                        return h('li', { key: entry.key, className: entry.kind }, h('time', null, time(entry.at)), entry.label,
                            entry.detail ? h('p', null, entry.detail) : null,
                            h(TextOriginals, { text: [entry.label, entry.detail].filter(Boolean).join('\n'), team: props.team, onLightbox: props.onLightbox }));
                    })) : h('p', { className: 'gt-meta' }, '暂无动态'));
            }

            function tableCells(line) {
                return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(function (cell) {
                    return cell.trim().replace(/\\\|/g, '|');
                });
            }

            function Background(props) {
                var lines = props.text.split(/\r?\n/);
                var parts = [];
                var paragraph = [];
                function flush() {
                    if (paragraph.length) parts.push(h('p', { key: parts.length }, paragraph.join('\n')));
                    paragraph = [];
                }
                for (var i = 0; i < lines.length; i += 1) {
                    var header = tableCells(lines[i]);
                    var separator = i + 1 < lines.length ? tableCells(lines[i + 1]) : [];
                    if (header.length > 1 && header.length === separator.length && separator.every(function (cell) { return /^:?-{3,}:?$/.test(cell); })) {
                        flush();
                        var rows = [];
                        i += 1;
                        while (i + 1 < lines.length && lines[i + 1].indexOf('|') >= 0) {
                            rows.push(tableCells(lines[i + 1]));
                            i += 1;
                        }
                        parts.push(h('div', { key: parts.length, className: 'gt-table-wrap' }, h('table', null,
                            h('thead', null, h('tr', null, header.map(function (cell, column) { return h('th', { key: column, scope: 'col' }, cell); }))),
                            h('tbody', null, rows.map(function (row, index) {
                                return h('tr', { key: index }, header.map(function (_, column) { return h('td', { key: column }, row[column] || ''); }));
                            })))));
                    } else if (lines[i].trim()) {
                        paragraph.push(lines[i]);
                    } else {
                        flush();
                    }
                }
                flush();
                parts.push(h(TextOriginals, { key: 'originals', text: props.text, team: props.team, onLightbox: props.onLightbox }));
                return section('背景·例子', parts);
            }

            function relationIds(item, kind) {
                return item.relations && item.relations[kind] || [];
            }

            function CardLinks(props) {
                return props.ids.map(function (id) {
                    return h('button', { key: id, type: 'button', className: 'gt-pill', 'data-gt-target': id, onClick: function () { props.onJump(id); } }, id);
                });
            }

            function References(props) {
                if (!props.refs.length) return null;
                return section('关联', props.refs.map(function (ref, index) {
                    var target = ref.target || '';
                    var seq = /^#(\d+)$/.exec(target);
                    var message = seq && props.messages.find(function (entry) { return entry.seq === Number(seq[1]); });
                    var card = props.board.find(function (item) { return item.id === target; });
                    var detail = ref.detail || (message && message.text);
                    var localTarget = isLocalPath(target);
                    return h('details', { key: index, className: 'gt-ref', open: index < 2 || localTarget || Boolean(seq && !message) },
                        h('summary', null, REF_NAMES[ref.kind] + ' · ' + ref.label, seq && ref.label.indexOf(target) < 0 ? ' · ' + target : ''),
                        detail || card || localTarget ? h('div', { className: 'gt-ref-content' },
                            detail ? h(ref.kind === 'code' ? 'pre' : 'p', null, detail) : null,
                            card ? h(CardLinks, { ids: [card.id], onJump: props.onJump }) : null,
                            h(TextOriginals, { path: localTarget ? target : null, text: detail, team: props.team, onLightbox: props.onLightbox })) : null);
                }));
            }

            function Options(props) {
                var recommendation = props.proposal.recommendation;
                return section('选项', props.proposal.options.concat([{ id: 'other', title: '其他（自定义）' }]).map(function (option) {
                    var recommended = recommendation && recommendation.option === option.id;
                    var selected = props.choice === option.id;
                    return h('label', { key: option.id, className: 'gt-option' + (recommended ? ' recommended' : '') + (selected ? ' selected' : '') },
                        h('input', { type: 'radio', name: 'gt-option', value: option.id, disabled: props.disabled, checked: selected,
                            'data-gt-choice': option.id, onChange: function () { props.onChange(option.id); } }),
                        h('span', null, h('strong', null, option.id === 'other' ? option.title : option.id + ' · ' + option.title),
                            recommended ? h('span', { className: 'gt-pill wait' }, '制作人建议') : null,
                            option.consequence ? h('p', null, '后果：' + option.consequence) : null,
                            option.cost ? h('p', null, '代价：' + option.cost) : null));
                }));
            }

            function Messages(props) {
                var list = props.messages.slice(-120);
                if (list.length === 0) return h('div', { className: 'gt-meta' }, '群里还没有消息。');
                return h('div', null, list.map(function (message) {
                    var to = message.to === 'all' ? (message.urgent ? '紧急 @全体' : '广播') : h('span', { className: 'gt-at' }, '@' + message.to.join(' @'));
                    var up = message.text.indexOf('【上升给中枢】') === 0;
                    var cls = 'gt-msg' + (message.from === 'system' ? ' sys' : up ? ' up' : message.from === 'user' ? ' me' : '');
                    return h('div', { key: message.seq, className: cls },
                        h('div', { className: 'gt-meta' }, '#' + message.seq + ' ' + time(message.at) + ' · ', to,
                            message.replyTo !== null ? ' · 回复 #' + message.replyTo : '',
                            message.task ? h('span', { className: 'gt-chip' }, message.task) : null),
                        h('b', null, message.from === 'user' ? '你' : message.from === 'system' ? '程序' : message.from), ' ', message.text,
                        h(TextOriginals, { text: message.text, team: props.team, onLightbox: props.onLightbox }));
                }));
            }

            function Compose(props) {
                var textHooks = useState('');
                var text = textHooks[0], setText = textHooks[1];
                var toHooks = useState([]);
                var to = toHooks[0], setTo = toHooks[1];
                var busyHooks = useState(false);
                var busy = busyHooks[0], setBusy = busyHooks[1];
                var members = Object.keys(props.roster.members);
                var toggle = function (member) { setTo(to.indexOf(member) >= 0 ? to.filter(function (m) { return m !== member; }) : to.concat([member])); };
                var send = function () {
                    setBusy(true);
                    props.onPost({ text: text, to: to.length > 0 ? to : 'all' }).then(function () { setText(''); setTo([]); }, function () {}).then(function () { setBusy(false); });
                };
                return h('div', { className: 'gt-compose' },
                    h('textarea', { 'data-gt': 'compose', value: text, placeholder: '在群里说点什么（以“用户”的身份）', onChange: function (event) { setText(event.target.value); } }),
                    h('div', { className: 'gt-row' },
                        h('span', null, '@ ', members.map(function (member) {
                            return h('label', { key: member, style: { marginRight: 8 } }, h('input', { type: 'checkbox', 'data-gt': 'to-' + member, checked: to.indexOf(member) >= 0, onChange: function () { toggle(member); } }), ' ' + member);
                        }), to.length === 0 ? h('span', { className: 'gt-meta' }, '不选就是广播（不叫醒任何人）') : null),
                        h('button', { 'data-gt': 'send', className: 'gt-btn primary', disabled: busy || text.trim() === '', onClick: send }, '发送')));
            }

            var FROM_NAMES = { user: '你', member: null, team: '群消息', delegate: '派活结果', escalation: '上升', other: '交进来的', tool: '调工具', session: '别的会话', party: '渠道上的人', external: '外部调用方', program: '插件', unknown: '出处不明' };

            /** 和一个成员直接说话：上面是它会话里的消息，下面是输入框。话走上游的用户入口，回复留在这里，不去群和手机。 */
            function MemberChat(props) {
                var stateHooks = useState(null);
                var state = stateHooks[0], setState = stateHooks[1];
                var errorHooks = useState(null);
                var error = errorHooks[0], setError = errorHooks[1];
                var textHooks = useState('');
                var text = textHooks[0], setText = textHooks[1];
                var busyHooks = useState(false);
                var busy = busyHooks[0], setBusy = busyHooks[1];
                var noteHooks = useState(null);
                var note = noteHooks[0], setNote = noteHooks[1];
                var load = useCallback(function () {
                    return request('member?team=' + encodeURIComponent(props.team) + '&member=' + encodeURIComponent(props.member)).then(function (value) { setState(value); setError(null); }, function (err) { setError('读不到这个成员：' + err.message); });
                }, [props.team, props.member]);
                useEffect(function () {
                    load();
                    var timer = setInterval(function () { if (document.visibilityState === 'visible') load(); }, REFRESH_MS);
                    return function () { clearInterval(timer); };
                }, [load]);
                var send = function () {
                    setBusy(true);
                    request('say', { team: props.team, member: props.member, text: text }).then(function (value) {
                        setText('');
                        setNote(value.blockedBy === 'windows-acl' ? '排队：' + value.reason : value.queued ? '额度到线（' + value.reason + '），先存着，闸门开了再交' + (value.resetsAt ? '；预计 ' + time(value.resetsAt) + ' 左右' : '；恢复时间读不到') : value.running ? '它正在跑，你的话排在这一轮之后' : '已交给它');
                        load();
                    }, function (err) { setError(err.message); }).then(function () { setBusy(false); });
                };
                var head = h('div', { className: 'gt-row', style: { marginTop: 0 } }, h('span', { className: 'gt-btn', 'data-gt': 'back', onClick: props.onBack }, '← 成员'), h('b', null, props.member));
                if (state === null) return h('div', null, head, error ? h('div', { className: 'gt-error' }, error) : h('div', { className: 'gt-meta' }, '正在读…'));
                if (!state.online) return h('div', null, head, h('div', { className: 'gt-meta' }, '没上线：还没有会话。'));
                var status = state.queuedReason ? '排队：' + state.queuedReason : state.running ? '在跑' : '空闲';
                var quota = state.quota || {};
                var quotaLine = quota.error ? '额度：' + quota.error : quota.gated ? '额度到线，Claude 成员暂停；' + (quota.resetsAt ? '预计 ' + time(quota.resetsAt) + ' 左右恢复' : '恢复时间读不到') : null;
                return h('div', null,
                    head,
                    h('div', { className: 'gt-meta' }, (KIND_NAMES[state.kind] || state.kind) + ' · ' + status + (state.pending.length > 0 ? ' · 存着没交的话 ' + state.pending.length + ' 条' : '')),
                    quotaLine ? h('div', { className: 'gt-banner', style: { margin: '6px 0' } }, quotaLine) : null,
                    error ? h('div', { className: 'gt-error', style: { margin: '6px 0' } }, error) : null,
                    state.error ? h('div', { className: 'gt-error', style: { margin: '6px 0' } }, state.error) : null,
                    h('div', { 'data-gt': 'chat-items' }, state.items.length === 0 ? h('div', { className: 'gt-meta' }, '还没有对话。') : (function () {
                        var seenKeys = Object.create(null);
                        return state.items.map(function (item) {
                            var baseKey = String(item.at || 0) + ':' + String(item.from || '') + ':' + String(item.name || '') + ':' + String(item.text || '').slice(0, 32);
                            var nth = (seenKeys[baseKey] || 0) + 1;
                            seenKeys[baseKey] = nth;
                            var label = item.from === 'member' ? props.member : (FROM_NAMES[item.from] || item.from) + (item.name ? '（' + item.name + '）' : '');
                            var cls = 'gt-msg' + (item.from === 'user' ? ' me' : item.from === 'tool' ? ' sys' : item.from === 'member' ? '' : ' sys');
                            return h('div', { key: baseKey + '#' + nth, className: cls }, h('div', { className: 'gt-meta' }, (item.at ? time(item.at) + ' · ' : '') + label), item.text,
                                h(TextOriginals, { text: item.text, team: props.team, onLightbox: props.onLightbox }));
                        });
                    })()),
                    state.pending.map(function (item) {
                        return h('div', { key: item.id, className: 'gt-msg me' },
                            h('div', { className: 'gt-meta' }, state.queuedReason ? '你 · 排队' : '你 · 存着，等额度'), item.text,
                            h(TextOriginals, { text: item.text, team: props.team, onLightbox: props.onLightbox }));
                    }),
                    note ? h('div', { className: 'gt-meta', 'data-gt': 'chat-note' }, note) : null,
                    h('div', { className: 'gt-compose', style: { padding: '8px 0 0' } },
                        h('textarea', { 'data-gt': 'chat-text', value: text, placeholder: '直接对 ' + props.member + ' 说（以你本人的身份，回复留在这里，不去群和手机）', onChange: function (event) { setText(event.target.value); } }),
                        h('div', { className: 'gt-row' }, h('span', { className: 'gt-meta' }, '它想告诉全组时会自己发群消息。'),
                            h('button', { 'data-gt': 'chat-send', className: 'gt-btn primary', disabled: busy || text.trim() === '', onClick: send }, '发送'))));
            }

            function Members(props) {
                var data = props.data;
                var quota = data.quota;
                return h('div', null,
                    Object.keys(data.members).map(function (member) {
                        var m = data.members[member];
                        var dot = !m.online ? 'off' : m.running ? 'run' : m.queued || m.admissionWaiting && m.admissionWaiting.length ? 'queue' : '';
                        var showAdmission = (!m.queued || m.queued.messages !== 0) && m.admissionWaiting && m.admissionWaiting.length;
                        var status = !m.online ? '没上线' : m.running ? '在跑' : showAdmission ? '准入等待：' + m.admissionWaiting.map(function (item) { return item.reason || item.cause || '原因未知'; }).join('、') : m.queued ? '排队：' + m.queued.reason + (m.queued.messages === 0 ? '' : '（' + m.queued.messages + ' 条等着交）') : '空闲';
                        var memberQuota = m.quota || {};
                        var quotaText = memberQuota.error ? '额度：' + memberQuota.error : typeof memberQuota.utilization === 'number' && isFinite(memberQuota.utilization) ? '额度 ' + Math.round(memberQuota.utilization * 100) + '%' + (memberQuota.gated ? '（已暂停）' : '') : '额度：读不到';
                        var usage = m.usageError ? '今天用量' + m.usageError : m.usageToday ? '今天 新输入 ' + tokens(m.usageToday.inputTokens) + ' · 缓存读 ' + tokens(m.usageToday.cacheReadTokens) + ' · 输出 ' + tokens(m.usageToday.outputTokens) : '今天用量：没上线，读不到';
                        return h('div', { key: member, className: 'gt-mem', 'data-gt-member': member, style: { cursor: 'pointer' }, onClick: function () { props.onOpen(member); } },
                            h('span', null, h('span', { className: 'gt-dot ' + dot }), h('b', null, member), ' · ' + (KIND_NAMES[m.kind] || m.kind) + ' · ' + (RUNNER_NAMES[m.runner] || m.runner)),
                            h('span', { className: 'gt-num' }, status + ' · 本小时 ' + m.turnsHour + ' 轮 · ' + quotaText, h('br'), usage));
                    }),
                    h('div', { className: 'gt-meta', style: { marginTop: 6 } }, '点一个成员，可以直接跟它说话。'),
                    h('div', { className: 'gt-quota' },
                        h('span', null, '团队额度汇总：暂停 ' + quota.pausedMembers + ' / ' + quota.totalMembers + '，可读 ' + quota.readableMembers + ' / ' + quota.totalMembers + (quota.paused ? ' · 有成员已暂停' : ' · 未暂停') + (quota.error ? ' · ' + quota.error : ''))));
            }

            function newest(a, b) { return b.updatedAt - a.updatedAt; }

            function activeBlockers(board) {
                var result = new Map();
                board.filter(function (item) { return item.block === 'decide' && open(item); }).forEach(function (item) {
                    relationIds(item, 'blocks').forEach(function (id) {
                        if (!result.has(id)) result.set(id, []);
                        result.get(id).push(item.id);
                    });
                });
                return result;
            }

            function cardGroups(data, decide, blockers) {
                if (decide) {
                    var cards = data.board.filter(function (item) { return item.block === 'decide'; });
                    var choices = new Map(data.rulings.filter(function (value) { return value.kind === 'choose'; }).map(function (value) { return [value.task, value.n]; }));
                    return [
                        ['待拍板', cards.filter(function (item) { return open(item) && !choices.has(item.id); })],
                        ['已拍板', cards.filter(function (item) { return choices.has(item.id); }).sort(function (a, b) { return choices.get(b.id) - choices.get(a.id); }).slice(0, 10)],
                        ['已关闭', cards.filter(function (item) { return !open(item) && !choices.has(item.id); }).sort(newest)],
                    ];
                }
                var groups = [['要你批准', []], ['卡住', []], ['进行中', []], ['待合流', []], ['公告', []], ['已完成（最近 5 项）', []]];
                data.board.filter(function (item) { return item.block !== 'decide'; }).forEach(function (item) {
                    var index = pendingApproval(item) ? 0 : item.status === 'blocked' || blockers.has(item.id) ? 1 : !open(item) ? 5
                        : item.block === 'notice' ? 4 : item.block === 'merge' ? 3 : 2;
                    groups[index][1].push(item);
                });
                groups[5][1] = groups[5][1].sort(newest).slice(0, 5);
                return groups;
            }

            function cardStatus(item, rulings) {
                if (item.block === 'decide') {
                    if (rulings.some(function (value) { return value.kind === 'choose'; })) return '已拍板';
                    return open(item) ? '待拍板' : '已关闭';
                }
                return STATUS_NAMES[item.status] || item.status;
            }

            function CardList(props) {
                var groups = props.groups;
                if (!groups.some(function (group) { return group[1].some(function (item) { return item.id === props.selected; }); })) {
                    groups = [['当前卡片', [props.item]]].concat(groups);
                }
                return h('nav', { className: 'gt-list', 'aria-label': props.decide ? '拍板列表' : '看板列表' },
                    groups.map(function (group) {
                        if (group[1].length === 0) return null;
                        return h('div', { key: group[0] }, h('h3', { className: 'gt-group-title' }, group[0]), group[1].map(function (item) {
                            var recommendation = item.proposal && item.proposal.recommendation;
                            var blocks = relationIds(item, 'blocks');
                            var blockedBy = props.blockers.get(item.id) || [];
                            var meta = props.decide ? [blocks.length ? '挡住 ' + blocks.join('、') : '', item.proposal && item.proposal.group]
                                : [item.owner, blockedBy.length ? '等 ' + blockedBy.join('、') : STATUS_NAMES[item.status]];
                            return h('button', { type: 'button', key: item.id, className: 'gt-card-link', 'aria-current': item.id === props.selected ? 'true' : undefined,
                                'data-gt-item': item.id, onClick: function () { props.onJump(item.id); } },
                            h('span', { className: 'gt-card-sub' }, [item.id].concat(meta).filter(Boolean).join(' · ')),
                            h('strong', null, item.title),
                            recommendation ? h('span', { className: 'gt-card-sub' }, '制作人建议 ' + recommendation.option + ' · ' + recommendation.reason) : null);
                        }));
                    }));
            }

            function CardAside(props) {
                var item = props.item;
                var proposal = item.proposal;
                var summary = [];
                function line(label, content) {
                    if (content) summary.push(h('div', { key: label }, h('dt', null, label), h('dd', null, content)));
                }
                function relation(label, ids) {
                    if (ids.length) line(label, h(CardLinks, { ids: ids, onJump: props.onJump }));
                }
                line('状态', props.status);
                if (props.decide) {
                    line('提出', item.createdBy + ' · ' + time(item.createdAt));
                    line('制作人建议', proposal && proposal.recommendation && proposal.recommendation.option);
                    relation('挡住', relationIds(item, 'blocks'));
                } else {
                    line('负责人', item.owner || '未分配');
                    relation('被挡', props.blockedBy);
                }
                relation('来自', relationIds(item, 'from'));
                relation('相关', relationIds(item, 'related'));
                if (props.decide) {
                    line('拍板以后', '记进账本，通知制作人和被挡任务负责人。解不解除卡住由制作人定。');
                } else {
                    line('分支·提交', [item.fields.branch, item.fields.preparedSha, item.fields.mergedSha].filter(Boolean).join(' · '));
                    line('要用户批准', item.needsApproval ? (item.approved ? '已批准' : '是') : '否');
                }
                return h('aside', { className: 'gt-aside', 'aria-label': '卡片信息' }, h('dl', null, summary));
            }

            function CopyRelay(props) {
                var copiedHooks = useState(false);
                var copied = copiedHooks[0], setCopied = copiedHooks[1];
                var errorHooks = useState(false);
                var failed = errorHooks[0], setFailed = errorHooks[1];
                useEffect(function () {
                    if (!copied) return;
                    var timer = setTimeout(function () { setCopied(false); }, 1800);
                    return function () { clearTimeout(timer); };
                }, [copied]);
                async function copy() {
                    setFailed(false);
                    try {
                        await navigator.clipboard.writeText(props.text);
                        setCopied(true);
                    } catch (_) {
                        setFailed(true);
                    }
                }
                return h('div', null, h('button', { type: 'button', className: 'gt-btn', onClick: copy }, copied ? '已复制' : '复制手机文字'),
                    failed ? h('div', { className: 'gt-card-feedback', role: 'status' }, '复制失败') : null);
            }

            function DecisionActions(props) {
                var draft = props.draft || { note: '', choice: '', kind: '' };
                var option = draft.choice;
                var note = draft.note.trim();
                var confirming = Boolean(draft.kind);
                var mode = (props.decide ? ['choose'] : ['approve', 'reject']).concat(['need-info', 'defer']);
                function allowed(kind) {
                    if (kind === 'choose') return option.trim() !== '' && (!props.item.proposal || option !== 'other' || note !== '');
                    return kind === 'approve' || note !== '';
                }
                var legacyOptions = props.decide && !props.item.proposal ?
                    [...new Set(String(props.item.fields.options || '').split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean))] : null;
                return h('div', { className: 'gt-actions' },
                    legacyOptions ? h(React.Fragment, null,
                        h('input', { className: 'gt-legacy-choice', value: option, 'aria-label': '选了哪一项', placeholder: '选了哪一项', disabled: confirming,
                            list: 'gt-legacy-options', 'data-gt': 'legacy-choice', onChange: function (event) { props.onChange({ choice: event.target.value }); } }),
                        h('datalist', { id: 'gt-legacy-options' }, legacyOptions.map(function (value) { return h('option', { key: value, value: value }); }))) : null,
                    h('textarea', { 'data-gt': 'note', value: draft.note, 'aria-label': '意见或原因', placeholder: '填写意见、要补的材料或暂缓原因',
                        disabled: confirming, onChange: function (event) { props.onChange({ note: event.target.value }); } }),
                    confirming ? h('div', { className: 'gt-confirm', 'data-gt': 'confirm-bar' },
                        h('strong', null, RULE_NAMES[draft.kind] + (draft.kind === 'choose' ? ' · ' + option : ''), ' · ', props.item.title),
                        h('div', { className: 'gt-meta' }, '确认后写入账本，不能撤回。提交版次 第 ' + draft.revision + ' 版。'),
                        h('div', { className: 'gt-row' },
                            h('button', { type: 'button', className: 'gt-btn', disabled: props.busy, onClick: props.onCancel }, '取消'),
                            h('button', { type: 'button', 'data-gt': 'confirm', className: 'gt-btn ' + (draft.kind === 'reject' ? 'bad' : 'primary'),
                                disabled: props.busy || !allowed(draft.kind), onClick: props.onSubmit }, '确认' + RULE_NAMES[draft.kind]))) :
                        h('div', { className: 'gt-row' }, mode.map(function (kind) {
                            return h('button', { type: 'button', key: kind, 'data-gt': kind, className: 'gt-btn' + (kind === 'choose' || kind === 'approve' ? ' primary' : ''),
                                disabled: !allowed(kind), onClick: function () { props.onChange({ kind: kind }); } }, RULE_NAMES[kind]);
                        }), props.draft ? h('button', { type: 'button', className: 'gt-btn', onClick: props.onCancel }, '清空草稿') : null));
            }

            function CardPost(props) {
                var textHooks = useState('');
                var text = textHooks[0], setText = textHooks[1];
                var busyHooks = useState(false);
                var busy = busyHooks[0], setBusy = busyHooks[1];
                function send() {
                    setBusy(true);
                    props.onPost({ text: text.trim(), to: 'all', task: props.id }).then(function () { setText(''); }, function () {}).then(function () { setBusy(false); });
                }
                var label = '在这张卡下面说一句（发到群里，挂在 ' + props.id + ' 上）';
                return h('div', { className: 'gt-card-post' },
                    h('textarea', { 'data-gt': 'card-text', value: text, 'aria-label': label, placeholder: label + '……',
                        disabled: busy, onChange: function (event) { setText(event.target.value); } }),
                    h('button', { type: 'button', className: 'gt-btn', 'data-gt': 'card-send', disabled: busy || !text.trim(), onClick: send }, '发到群里'));
            }

            function CardDetail(props) {
                var draftHooks = useState(null);
                var draft = draftHooks[0], setDraft = draftHooks[1];
                var busyHooks = useState(false);
                var busy = busyHooks[0], setBusy = busyHooks[1];
                var feedbackHooks = useState('');
                var feedback = feedbackHooks[0], setFeedback = feedbackHooks[1];
                // 用户填写期间保留实际看过的依据。轮询照常更新 props.item。
                var item = draft ? draft.item : props.item;
                var team = props.data.team;
                var proposal = item.proposal;
                var decide = item.block === 'decide';
                var status = cardStatus(item, props.rulings);
                var blockedOn = item.status === 'blocked' && item.fields.blockedOn;
                var blockIds = relationIds(item, 'blocks');
                var fromIds = relationIds(item, 'from');
                var actions = decide ? open(item) : pendingApproval(item);
                function change(patch) {
                    setFeedback('');
                    setDraft(function (current) {
                        var base = current || { item: item, team: props.data.team, id: item.id, revision: item.revision, relay: props.data.relays && props.data.relays[item.id], choice: '', note: '', kind: '' };
                        return Object.assign({}, base, patch);
                    });
                }
                function submit() {
                    var note = draft.note.trim();
                    var choice = draft.kind === 'choose' ? draft.choice.trim() : undefined;
                    var quote = note || (choice ? '在界面上拍板：' + choice : '在界面上点了批准');
                    setBusy(true);
                    props.onRule({ team: draft.team, id: draft.id, expectedRevision: draft.revision, kind: draft.kind, quote: quote, note: note || undefined, choice: choice })
                        .then(function (value) {
                            setDraft(null);
                            if (value.noticeFailed) setFeedback('决定已记入账本，但群通知失败');
                        }, function (error) {
                            if (error.status !== 409) {
                                setFeedback(error.message);
                                return;
                            }
                            var latest = error.data && error.data.latest;
                            setDraft(null);
                            setFeedback(latest ? '卡片已更新到第 ' + latest.revision + ' 版，请核对最新内容后再重新确认。' : '卡片已更新，请核对最新内容后再重新确认。');
                            props.refreshCard(draft.team, latest);
                        }).then(function () { setBusy(false); });
                }
                var copy = decide && (draft ? draft.relay : props.data.relays && props.data.relays[item.id]);
                var meta = [status, decide && blockIds.length ? '挡住 ' + blockIds.join('、') : '', !decide && item.owner ? '负责 ' + item.owner : '',
                    item.createdBy + '提出 · ' + time(item.createdAt), '第 ' + item.revision + ' 版'].filter(Boolean);
                return h(React.Fragment, null,
                    h('div', { className: 'gt-main', 'data-gt': 'card-detail' },
                        h('div', { className: 'gt-content' },
                            h('div', { className: 'gt-detail-head' },
                                h('div', null, h('div', { className: 'gt-meta' }, (decide ? '待拍板' : '看板 / ' + BLOCK_NAMES[item.block]) + ' / ' + item.id,
                                    fromIds.length ? ' · 来自 ' : null, h(CardLinks, { ids: fromIds, onJump: props.onJump })),
                                h('h2', null, item.title)),
                                copy ? h(CopyRelay, { text: copy }) : null),
                            meta.map(function (label, i) { return h('span', { key: i, className: 'gt-pill' + (i === 0 ? (decide && actions ? ' wait' : item.status === 'blocked' ? ' alert' : '') : '') }, label); }),
                            h('div', { className: 'gt-card-feedback', role: 'status' }, feedback),
                            !decide && (blockedOn || props.blockedBy.length > 0) ? section('卡在哪', h('div', null,
                                blockedOn ? h('p', null, blockedOn) : null,
                                props.blockedBy.length > 0 ? h('div', null, '等你拍板 ', h(CardLinks, { ids: props.blockedBy, onJump: props.onJump })) : null), 'gt-blocked') : null,
                            item.fields.needInfo ? section('要补材料', h('p', null, item.fields.needInfo)) : null,
                            item.fields.deferred ? section('暂缓', h('p', null, item.fields.deferred)) : null,
                            proposal ? [
                                section('要定的问题', h('p', null, h('strong', null, proposal.question))),
                                section('为什么现在定', h('p', null, proposal.why)),
                                proposal.background ? h(Background, { key: 'background', text: proposal.background, team: team, onLightbox: props.onLightbox }) : null,
                                h(Options, { key: 'options', proposal: proposal, choice: draft ? draft.choice : item.fields.choice,
                                    disabled: !actions || Boolean(draft && draft.kind), onChange: function (choice) { change({ choice: choice }); } }),
                                proposal.recommendation ? section('制作人的建议', h('div', { className: 'gt-recommendation' },
                                    h('strong', null, '选 ' + proposal.recommendation.option), ' · ' + proposal.recommendation.reason)) : null,
                                h(References, { key: 'refs', refs: proposal.refs || [], board: props.data.board, messages: props.data.messages,
                                    onJump: props.onJump, team: team, onLightbox: props.onLightbox }),
                            ] : h(Fields, { item: item, team: team, onLightbox: props.onLightbox }),
                            !decide ? h(Acceptance, { item: item }) : null,
                            h(Timeline, { item: item, rulings: props.rulings, messages: props.data.messages, team: team, onLightbox: props.onLightbox }),
                            !decide ? h(CardPost, { id: item.id, onPost: props.onPost }) : null),
                        actions ? h(DecisionActions, { draft: draft, item: item, decide: decide, busy: busy,
                            onChange: change, onCancel: function () { setDraft(function (current) { return current ? Object.assign({}, current, { kind: '' }) : null; }); }, onSubmit: submit }) : null),
                    h(CardAside, { item: item, decide: decide, status: status, blockedBy: props.blockedBy, onJump: props.onJump }));
            }

            function Details(props) {
                var data = props.data;
                var blockers = activeBlockers(data.board);
                var groups = cardGroups(data, props.decide, blockers);
                var selected = data.board.find(function (item) { return item.id === props.selected && (item.block === 'decide') === props.decide; });
                var first = groups.find(function (group) { return group[1].length > 0; });
                if (!selected && first) selected = first[1][0];
                var id = selected ? selected.id : null;
                useEffect(function () {
                    if (id && !props.selected) props.onSelect(id);
                }, [id, props.selected, props.onSelect]);
                if (!selected) return h('div', { className: 'gt-body' }, props.decide ? '没有待拍板的卡片。' : '看板是空的。');
                return h('div', { className: 'gt-detail', 'data-gt': props.decide ? 'decision-columns' : 'board-columns' },
                    h(CardList, { groups: groups, selected: selected.id, item: selected, decide: props.decide, blockers: blockers, onJump: props.onJump }),
                    h(CardDetail, { key: JSON.stringify([data.team, selected.id]), item: selected, data: data, blockedBy: blockers.get(selected.id) || [],
                        rulings: data.rulings.filter(function (value) { return value.task === selected.id; }), onJump: props.onJump,
                        onRule: props.onRule, refreshCard: props.refreshCard, onPost: props.onPost, onLightbox: props.onLightbox }));
            }

            function Playtests(props) {
                var list = props.data.board.filter(function (item) { return item.block === 'playtest'; });
                var pending = list.filter(open);
                var closed = list.filter(function (item) { return !open(item); }).slice(-5);
                function renderItem(item) {
                    var rulings = props.data.rulings.filter(function (value) { return value.task === item.id; });
                    var meta = [item.direction, item.owner ? '负责 ' + item.owner : '', STATUS_NAMES[item.status], '第 ' + item.revision + ' 版'].filter(Boolean).join(' · ');
                    return h('div', { key: item.id, className: 'gt-item', 'data-gt-item': item.id },
                        h('div', { className: 't' }, item.id + ' ' + item.title), h('div', { className: 's' }, meta),
                        item.status === 'blocked' && item.fields.blockedOn ? h('div', { className: 's' }, '卡住：' + item.fields.blockedOn) : null,
                        open(item) ? h(Fields, { item: item, team: props.data.team, onLightbox: props.onLightbox }) : null,
                        rulings.map(function (value) { return h('div', { className: 's', key: value.n }, rulingText(value), '（', rulingSource(value), ' · ', time(value.at), '）'); }));
                }
                return h('div', null,
                    pending.length === 0 ? h('div', { className: 'gt-meta' }, '没有待处理的。') : null,
                    pending.map(renderItem),
                    closed.length ? h('div', { className: 'gt-group' }, h('h4', null, '已处理（最近 5 项）'), closed.map(renderItem)) : null);
            }

            function TeamPage() {
                var dataHooks = useState(null);
                var data = dataHooks[0], setData = dataHooks[1];
                var errorHooks = useState(null);
                var error = errorHooks[0], setError = errorHooks[1];
                var tabHooks = useState('chat');
                var tab = tabHooks[0], setTab = tabHooks[1];
                var chatHooks = useState(null);
                var chatWith = chatHooks[0], setChatWith = chatHooks[1];
                var selectionHooks = useState({});
                var selection = selectionHooks[0], setSelection = selectionHooks[1];
                var lightboxHooks = useState(null);
                var lightbox = lightboxHooks[0], setLightbox = lightboxHooks[1];
                var stateRequest = useRef({ team: '', ticket: 0, applied: 0, active: false });
                var pauseHooks = useState(false);
                var pauseSaving = pauseHooks[0], setPauseSaving = pauseHooks[1];

                var showLightbox = useCallback(function (team, images, index) { setLightbox({ team: team, images: images, index: index }); }, []);
                var closeLightbox = useCallback(function () { setLightbox(null); }, []);
                var moveLightbox = useCallback(function (offset) {
                    setLightbox(function (current) {
                        if (!current) return current;
                        var index = current.index + offset;
                        return index >= 0 && index < current.images.length ? Object.assign({}, current, { index: index }) : current;
                    });
                }, []);
                var load = useCallback(function () {
                    var current = stateRequest.current;
                    if (!current.active) return;
                    var ticket = ++current.ticket;
                    return request('state' + (current.team ? '?team=' + encodeURIComponent(current.team) : '')).then(function (value) {
                        if (!current.active || ticket <= current.applied) return;
                        current.applied = ticket;
                        setData(value);
                        setError(null);
                    }, function (err) {
                        if (current.active && ticket === current.ticket && ticket > current.applied) setError('读不到 team 数据：' + err.message);
                    });
                }, []);
                useEffect(function () {
                    var current = stateRequest.current;
                    current.active = true;
                    load();
                    var timer = setInterval(function () { if (document.visibilityState === 'visible') load(); }, REFRESH_MS);
                    return function () {
                        current.active = false;
                        current.applied = current.ticket;
                        clearInterval(timer);
                    };
                }, [load]);

                function refreshCard(team, latest, approval) {
                    stateRequest.current.applied = stateRequest.current.ticket;
                    if (latest) {
                        setData(function (current) {
                            if (!current || current.team !== team) return current;
                            var board = current.board.map(function (item) { return item.id === latest.id && item.revision < latest.revision ? latest : item; });
                            var rulings = current.rulings.slice();
                            var additions = (approval ? [approval] : []).concat((latest.decisions || []).map(function (entry) {
                                return Object.assign({ team: latest.team, task: latest.id }, entry);
                            }));
                            additions.forEach(function (entry) {
                                if (!rulings.some(function (value) { return value.n === entry.n; })) rulings.push(entry);
                            });
                            rulings.sort(function (a, b) { return a.n - b.n; });
                            return Object.assign({}, current, { board: board, rulings: rulings });
                        });
                    }
                    load();
                }
                function onRule(body) {
                    return request('rule', body).then(function (value) {
                        refreshCard(body.team, value.item, value.approval);
                        return value;
                    });
                }
                function onPost(body) {
                    return request('post', Object.assign({ team: data.team }, body)).then(function (value) {
                        load();
                        return value;
                    }, function (err) { setError(err.message); throw err; });
                }
                function select(targetTab, id) {
                    setSelection(function (previous) { return Object.assign({}, previous, { [targetTab]: id }); });
                }
                function onJump(id) {
                    var item = data.board.find(function (entry) { return entry.id === id; });
                    if (!item) return;
                    var targetTab = item.block === 'decide' ? 'decide' : 'board';
                    select(targetTab, id);
                    setTab(targetTab);
                }

                if (data === null) return h('div', { className: 'gt' }, error ? h('div', { className: 'gt-error' }, error) : h('div', { className: 'gt-body' }, '正在读…'));
                var pause = data.pause;
                var manualPaused = pause && pause.source === 'manual';
                var pauseControl = pause && h('div', { className: 'gt-controls' },
                    pause.paused && !manualPaused ? h('span', { className: 'gt-pause-active', title: pause.reason },
                        pause.source === 'steam' ? '游戏中自动暂停' : pause.reason) : null,
                    h('button', { type: 'button', className: 'gt-btn' + (manualPaused ? ' gt-pause-active' : ''),
                        title: manualPaused ? pause.reason : undefined, disabled: pauseSaving, onClick: function () {
                            setPauseSaving(true);
                            request('pause', { paused: !manualPaused }).then(load, function (err) {
                                setError('更新暂停状态失败：' + err.message);
                            }).finally(function () { setPauseSaving(false); });
                        } }, manualPaused ? '已暂停 · 恢复' : '暂停'));
                if (data.team === null) return h('div', { className: 'gt' },
                    h('div', { className: 'gt-head' }, h('div', { className: 'gt-title' }, h('b', null, 'Team'), pauseControl)),
                    error ? h('div', { className: 'gt-error' }, error) : null,
                    h('div', { className: 'gt-body' }, '还没有 team。中枢用 team_roster_set 建。'));
                var pending = data.board.filter(function (item) { return item.block !== 'decide' && pendingApproval(item); });
                var decides = data.board.filter(function (i) { return i.block === 'decide' && open(i); });
                var playtests = data.board.filter(function (i) { return i.block === 'playtest' && open(i); });
                var tabs = [
                    ['chat', '群', null],
                    ['board', '看板', pending.length],
                    ['decide', '待拍板', decides.length],
                    ['playtest', '待试玩', playtests.length],
                    ['members', '成员', null],
                ];
                var detailTab = tab === 'board' || tab === 'decide';
                var body = detailTab ? h(Details, { key: JSON.stringify([data.team, tab]), data: data, decide: tab === 'decide',
                    selected: selection[tab], onSelect: function (id) { select(tab, id); }, onJump: onJump, onRule: onRule,
                    refreshCard: refreshCard, onPost: onPost, onLightbox: showLightbox })
                    : tab === 'chat' ? h(Messages, { messages: data.messages, team: data.team, onLightbox: showLightbox })
                        : tab === 'playtest' ? h(Playtests, { data: data, onLightbox: showLightbox })
                            : chatWith ? h(MemberChat, { team: data.team, member: chatWith, onLightbox: showLightbox,
                                onBack: function () { setChatWith(null); } }) : h(Members, { data: data, onOpen: setChatWith });
                return h('div', { className: 'gt' },
                    h('div', { className: 'gt-head' },
                        h('div', { className: 'gt-title' }, h('b', null, 'Team'),
                            h('div', { className: 'gt-controls' }, h('select', { value: data.team, onChange: function (event) {
                                stateRequest.current.team = event.target.value;
                                stateRequest.current.applied = stateRequest.current.ticket;
                                setData(null);
                                setError(null);
                                setSelection({});
                                setChatWith(null);
                                closeLightbox();
                                load();
                            } },
                                data.teams.map(function (value) { return h('option', { key: value.team, value: value.team }, value.team + (value.members === 0 ? '（已解散）' : '')); })),
                                pauseControl)),
                        h('div', { className: 'gt-tabs' }, tabs.map(function (entry) {
                            return h('span', { key: entry[0], 'data-gt-tab': entry[0], className: 'gt-tab' + (tab === entry[0] ? ' on' : ''), onClick: function () { setTab(entry[0]); } }, entry[1],
                                entry[2] ? h('span', { className: 'gt-badge' + (entry[0] === 'playtest' ? ' gray' : '') }, entry[2]) : null);
                        }))),
                    error ? h('div', { className: 'gt-error' }, error) : null,
                    pending.length > 0 && tab !== 'board' ? h('div', { className: 'gt-banner' }, h('b', null, '要你批准 ' + pending.length + ' 项'), '：' + pending.map(function (i) { return i.id + ' ' + i.title; }).join('、') + ' ',
                        h('span', { className: 'gt-btn', onClick: function () { setTab('board'); } }, '去看板')) : null,
                    h('div', { className: 'gt-body' + (detailTab ? ' gt-detail-body' : '') }, body),
                    tab === 'chat' ? h(Compose, { roster: data.roster, onPost: onPost }) : null,
                    lightbox ? h(OriginalLightbox, { group: lightbox, onClose: closeLightbox, onMove: moveLightbox }) : null);
            }

            function TeamIcon() {
                return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
                    h('circle', { cx: 5.5, cy: 5.5, r: 2.2 }), h('circle', { cx: 11, cy: 6, r: 1.8 }),
                    h('path', { d: 'M1.8 13c.4-2.2 2-3.4 3.7-3.4s3.3 1.2 3.7 3.4M9.6 12.6c.3-1.7 1.3-2.6 2.4-2.6 1.2 0 2.1.9 2.4 2.6' }));
            }

            return {
                test: { renderMembers: function (data) { return Members({ data: data, onOpen: function () {} }); } },
                inject: ['slots'],
                apply: function (ctx) {
                    ctx.effect(function () {
                        if (typeof document === 'undefined') return function () {};
                        var tag = document.createElement('style');
                        tag.dataset.plugin = PACKAGE_NAME;
                        tag.dataset.pluginCss = PACKAGE_NAME + '/client.js';
                        tag.textContent = CSS;
                        document.head.appendChild(tag);
                        return function () { tag.remove(); };
                    }, 'galatea-team: styles');
                    ctx.effect(function () {
                        return ctx.slots.inject('main', function () {
                            return ctx.slots.register({ name: 'main', key: PANEL_ID }, TeamPage);
                        });
                    }, 'galatea-team: page');
                    ctx.effect(function () {
                        return ctx.slots.inject('sidebar.panellist', function () {
                            return ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: function () { return 'Team'; } }, TeamIcon);
                        });
                    }, 'galatea-team: sidebar entry');
                },
            };
        },
    });
})();
