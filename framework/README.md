# @loveandbeepbrother/dsh-galatea

Galatea 的框架本体。完整说明见仓库 README：https://github.com/loveandbeepbrother/dsh-galatea

![Galatea 是怎么工作的](https://raw.githubusercontent.com/loveandbeepbrother/dsh-galatea/main/docs/images/overview.png)

![记忆的分层](https://raw.githubusercontent.com/loveandbeepbrother/dsh-galatea/main/docs/images/memory-layers.png)

一个包里有十一个插件入口，每个入口是一个模块、提供一个服务，模块之间只经服务接口调用。装上以后全部启用；不要哪个，在 profile 里按 id 写 `disabled: true`，依赖它的地方会报出"某某没有加载，所以某某不可用"。

中枢可用 `assistant_settings` 设置会话模型 `core.model`（菜单里的 `<provider>/<model>`），当前值只读上游；同一执行方下一轮生效，不改上游全局默认。跨执行方的目标保存在 `core.model.next`，成功压缩或交接确认换新对话后选上并清除，`clear core.model.next` 可取消等待（当前模型不支持 clear）。核心配置 `defaultModel` 默认为空，可设新会话默认模型；对应只读的默认级设置 `core.defaultModel`。核心在 `agent/created` 同步检查 `modelSelection.pending/lastUsed`，只有两者皆空才同步选模型；推理强度用现有机制异步补，期间创建方另选的模型或强度不覆盖。没配时保留上游行为、启动报一次。设置声明可成对提供仅会话级的 `read(sessionId)`、`write(sessionId, value)`：不复制当前值到设置表，写结果及变更记录带 `applied: 'now' | 'next-conversation'`，结果另带 `note`；`resolveSync` 拒绝异步 read。`assistant_settings` 现为整工具 write 声明，子代理的 show、set、clear 均按写工具规则拒绝。

原生子代理沿父会话取得归属与读权限，`core.caller(exec)` 另带 `viaSubagent: { sessionId }` 标明实际子代理。经 `core.tool` 登记的写工具默认不给子代理；工具声明 `subagent: true` 才放开，读工具照常。核心在清单筛选与执行前共用此规则，被拒调用以固定原因报错，同一子代理、同一工具在本次核心运行中只报一次 `core/subagent-write-denied`。执行方可用 `core.subagentAllowed(name: string): boolean` 查询：读或显式放开的写为 `true`，其余核心写工具为 `false`；不经 `core.tool` 登记的上游、执行方与未知工具返回 `true`，不归此规则管理。Agent SDK 与 CLI 已接入子代理识别钩子，在调用前查询同一规则并拒绝未放开的写工具。子代理和父会话共用 MCP 令牌，端点自身无法区分实际调用者；这两种执行方只拦得住经过钩子的正常调用。

## 交接等待与输入恢复

内置交接整理由自省模块管理一个总预算，默认 `tidyMaxMinutes: 5`。
预算从初始化前开始，包含建会话、投递、等整轮结束、取 usage 和附上整理结果。
`assistant_tidy_done` 只是声明小结；整轮和结果处理结束才释放交接的 `ready`。
失败、总预算到期或自省卸载时，生产者报告 `reflection/tidy-failed`、尽力取消整理并释放等待。
取消、清理和失败提醒本身挂住也不阻止释放；迟到结果不再次结算。
整理结算即结束本次运行，包括总预算到期和卸载。结算前，新安排立即以“上一轮整理还没退出”报告整理失败，交接照常。
取消只针对本次整理已取得且仍在会话中的 Agent。
第三方 `ready` 的有界结算同样由其生产者负责，上下文不另设整理 watchdog。

有待换模型的交接才拦输入，每个会话只保留一个当前屏障。新的拦截交接获准后替换旧屏障。
切换阶段仍为 120 秒，起点是 `ready` settle 与首次实际拦输入的较晚者。
未给 `ready` 视为整理等待已结束；fulfilled 和 rejected 都结束该阶段。
无人输入时不启动切换屏障计时，多条输入不续期，也不承诺固定七分钟 SLA。
正常交接先写标记与边界，经核心兑现模型并清 next，然后释放输入和可选的继续提示。
超时会放开输入并报告交接失败；尚未进入的迟到回调不再兑现 next。
已经进入的模型兑现（例如正在等目录校验）允许完成，同一 next 仍只消费一次。
这条超时路径不保证首个恢复请求已经使用目标模型。

屏障将领取的原消息写回 durable inbox，并等待 `sessions.flush(agent.session)` 严格返回 `true` 后才调用：

```js
core.turns.noteRequeued(sessionId, {
    turn, step: 1, kind: 'durably-requeued', messageIds: ['original-message-id'],
})
```

同步入口验证当前会话轮次、首步、非空唯一 id 集合，保存副本；同轮相同集合幂等，不同集合拒绝。
生产者负责 flush 的真实性。声明不是插件权限边界，核心不按插件名或自然语言猜测重排。
只有对应实时轮以 `blocked` 结束，且实际 claimed 集合与声明精确相等，才免失败表、失败提醒和 `turn-failed` 报告。
该轮不冒充 completed，也不消费模型尚未收到的普通附提醒。未声明的 blocked 和真实错误仍正常报告。
声明不持久化；强杀恢复出的 interrupted 按原规则保守报错。桌面仍可能显示上游的“被拦”。

屏障释放且原轮 idle 后，若另有屏障拦着，由当前屏障接管等待。否则经 `core.wake` 叫醒处理既有输入，不移出、不重发，保留收件箱 FIFO。
即使排空已挪空收件箱，也提交一次叫醒；排空期间它暂存，补交输入后再叫醒。未交到、未暂存或抛错时报告 `context/handoff-input-failed`。
屏障只回箱真实输入，控制信号不回箱；回箱或 flush 确认抛错仍记失败轮。已取消的输入不复活。
核心观察首次 inserted 时按“会话＋消息身份”记录到达事实，不通过 replace 改写活消息。
`core.arrivedAt(sessionId, message)` 只读消息携带的 `source.arrivedAt`，没有时读取该会话这条消息的到达事实。
屏障重建排队消息时才携带首次时刻，不改写活消息；恢复不搬运仍在箱内的输入，预览和模型时间标注通过同一读取入口沿用首次到达事实。
输入消费、丢弃或 Agent 卸载后清理对应的内存到达事实。

交接恢复自身不再发 `agent/inbox/discarded`；排空挪存仍可能产生该事件。
屏障拦下 Goal 预订的自动轮时，Goal 仍可能在恢复前暂停，失去预订的队首也可能挡住后续用户输入；首步拒绝后的预订结算另单处理。

主动配置不整理（角色不适用、空角色列表或零分钟）是正常配置，不创建整理 ready。
自省模块未加载或需要的整理能力缺失时仍可交接，工具明确说明“这次没整理”及原因，统一出口对该安排报告一次。
缺少原生压缩引擎、上下文卸载或执行方失败仍经原出口可见，不由重排声明掩盖。

## 模块

| 条目 id | 服务 | 管什么 |
|---|---|---|
| `mind-framework-core` | `core` | 会话角色（中枢、工作会话、后台、外部调用方）、消息入口 `deliver` 与出处、分类与来源标注、每一轮的回复去向、附在下一轮的提醒、会话开头的上下文段、执行方登记、钩子 `hooks`（几道程序核对登记在这里，执行方在自己的时机调）、工具端点（MCP）、内容库、休息时段、异常出口 `report` |
| `mind-framework-context` | `context` | 用量提醒、交接与换新对话（会话一级：DSH 记录跟着落边界）、兜底压缩线、`land`（执行方压缩过以后请它落边界，要用 `by` 写明是哪个执行方；它已经切走就不落）、`recentTurns`（交接以后带的最近几轮原文，配置 `recentTurns`、`recentChars`） |
| `mind-framework-compaction` | `compaction` | 原生会话的压缩引擎（接管上游的 `compaction-basic`，包括 web 预设里各带的那几份）；替所有执行方在 DSH 记录里落边界，交接截止点写进核心存储域；外部执行方的会话不做 DSH 侧压缩，从它们切到原生时先写交接 |
| `mind-framework-mind` | `mind` | 人格、长期认知、常驻记忆、人格候选与确认（每一轮固定一个版本）；“我们之间”（单独一段，接在心智段后面） |
| `mind-framework-embedder` | `embedder` | 向量服务（OpenAI 兼容的 embeddings 接口）；不配就只用关键词检索 |
| `mind-framework-memory` | `memory`、`notes` | 具体记忆（一条一个文件、注明来源）、便签、检索 |
| `mind-framework-experience` | `experience` | 经历库：按会话记录输入、回复和过程文字；支持来源注册、检索、收藏和使用统计（`assistant_usage`）；DSH 会话回复由核心定稿，分界以后按新规则收录 |
| `mind-framework-search` | `search`、`searchFirst`、`replyCheck` | 一张派生索引（`search.sqlite`，能重建）、统一入口 `assistant_search`：经历、记忆、便签、文档、工具轨迹一起搜，关键词和向量两路合并，按来源分组；先搜再答（门控版，见 `search/first.js`）；回复前核对断言（见 `search/check.js`，每轮记录在经历库，工具 `assistant_reply_checks` 汇总和读原文） |
| `mind-framework-reflection` | `reflection`、`contact` | 后台思考的节奏、主动留言、交接整理 |
| `mind-framework-work` | `work` | 持续工作：一个目标跨轮、跨重启地推进，做完或卡住时回报发起方 |
| `mind-framework-external` | `externalEntry` | 把框架的工具经本机 MCP 端点开给外部 CLI |

## 输入与出处

渠道和 Team 面板用 `core.prompt(payload, { speaker, via?, link?, reply? }, signal)` 提交 Host 输入。核心调用上游 `sessionController.promptWithSource`，由上游将 `speakerOrigin: 'host'`、作者和可选归属写入消息的 `source`。`reply: { to: 'none' }` 让回复留在会话里。部署排空时入口返回 `{ accepted: false, draining: true }`，由调用方留存待交输入。程序消息使用 `core.deliver`。

`core.wake(sessionId, { key, by })` 叫醒会话处理收件箱已有输入，返回 `core.deliver` 的结果；`key` 是调用方给的去重键，`by` 是发起插件名。控制信号不带 `expectedAgent`，排空时暂存。其 `source.kind: 'turn-gate'` 是历史名称，如今表示通用核心叫醒，发起者看 `source.speaker.plugin`。核心在分类前滤掉控制信号，失败输入记账也排除它。纯交接叫醒空拒绝不动准入记录和等待表；只有准入自己（`mind-framework-core`）的空叫醒记一次 `nothing`。正常空拒绝不记失败，首步之前的真实错误仍报告。

步前预览、准入和领取共用同一套出处解释。`user` 来源按显式的 `principal.kind: 'owner'` 或 Host 记录的作者认定归属，证据不足时记为 `unknown`。`core.provenance.latestFromUser` 按同一规则读取历史中的本人输入。

## 准入与部署排空

受准入管理的会话（目前只有 `team` 成员）在每轮开始前由核心询问登记的准入方是否放行。未放行的轮会显示为被拦，输入留在收件箱；准入方认为可以继续时，可请求核心叫醒会话重新检查。

### 准入方接口

准入方通过 `core.turnGate.register(role, { admit, admitted? })` 登记，得到的函数可提前注销；插件卸载时也会自动注销。一个需要准入的角色只能登记一个准入方，非受管角色不能登记。准入方应在自己的状态读好后再登记。

`admit(sessionId, info)` 只作判断，不占名额、不投递消息、不写账。`info` 为 `{ turn, executor, inputs }`：`turn` 是当前轮次，`executor` 是执行方编号（无法识别时为 `null`），`inputs` 包含本轮领取输入和仍在收件箱排队的输入，每项为 `{ sourceKind, speaker }`。严格交回 `{ ok: true }` 表示放行，或 `{ wait: '原因' }` 表示暂不放行；抛错、返回其他结构或超过默认 10 秒的 `admitTimeoutMs` 都会拒绝本轮。超时后迟到的结果不再采用。

核心在同角色内串行判定，并在放行后登记活动轮；下游确实进入轮次后才调用可选的 `admitted(sessionId, info)`。它用于记录已放行轮次，核心不等待异步结果，回调出错只报告、不撤销放行。

- `core.turnGate.waiting(role)` 返回该角色等待准入的会话记录副本；`core.turnGate.active(role)` 返回当前进程中该角色的活动轮副本，轮次结束后移除。
- `core.turnGate.wake(sessionId)` 请求重查并叫醒指定会话，返回 `core.deliver` 的投递结果（`delivered`、`duplicate`、`unknown`、`unavailable`），或 `held`、`draining`、`nothing`、`disposed`。有收件箱输入时，它先等会话空闲，再复核等待记录和输入；只有排空存储中有待处理输入时返回 `held`，没有待处理输入时清除等待记录并返回 `nothing`。叫醒本身是核心控制信号，不作为模型输入。

### 哪些轮不判

只有核心角色定义中受管的会话才判；目前是 `team`。两种轮免判：输入里有 `goal` 来源的目标轮；全部由当前执行方声明的 `surface` 来源组成的纯取回轮。取回轮里混有别的输入就照常判。免判的轮仍登记为活动轮，`judged: false`。目标轮免判是为了避免目标驱动把被拒的轮记成卡住。

判定发生在核心 pre-step 的第一步、执行方收到请求之前。若更内层的归档会话闸门随后拒绝，核心会多走一轮准入判断与叫醒流程；归档闸门仍负责最终拒绝，不会因此放行归档会话。

### 部署排空

`core.drain.begin({ by, maxMs?, deadlineAt? })` 建立部署期间的输入屏障；新投递会暂存而不进入会话，首次建立屏障时核心还会挪存空闲会话收件箱里带投递键的输入。`core.drain.end({ reason?, drainId? })` 关闭本次屏障并补交暂存输入；省略 `drainId` 时使用调用时的当前编号。`core.drain.status()` 可查看屏障阶段、暂存和等待补交数量、在途挪存及不安全挪存会话。`core.drain.discardable(message)` 认生产方声明可随停机舍弃的输入（定时变更通知 `form: 'notice'`、没有投递键），部署查忙据此放行。屏障期间会话转为空闲时，核心会再挪存其中带投递键的输入；重启后核心建立屏障，待启动就绪后补交已存投递。

补交按 `(at, order)` 排序：挪存的旧输入排在屏障期间存下的新投递之前；同一次挪存保持收件箱中的先后（先 `next-turn`，再 `next-step`）。这是尽力排序，不代表完整的真实到达顺序。合法旁路（例如显式标为 `drain: 'pass'` 的投递或上游直接插入收件箱）可能使屏障之后进箱的输入被排到较早存下的新投递前面；通过入口检查后才落箱的投递按旧输入处理；同一目标会话在前两档退避（1 分钟、5 分钟，合计约 6 分钟）中保持先后，不影响别的会话。第三次失败进入长退避时开始放行后续输入，每条报告一次 `core/drain-replay-delayed`；试满次数放弃或 `unknown` 时不自动重交，分别报告放弃或结果不明。`unknown` 报告带原文并提示先核对会话。

放行期间，只有本趟实际交出的后续投递带叫醒，才改写先前仍待补交记录里的 `message.wake`：`next-turn` 改为 `now`、`none` 改为 `steer`；已经会叫醒或未写（默认 `now`）的不动。补交直接使用存储里的方式；旧代码也能读这些记录，回退后欠的叫醒仍有效。`now` 在空闲时开轮、忙时排下一轮，`steer` 可能进入当前轮续步；没欠叫醒的保持原方式。`duplicate` 本趟没有叫醒，只终结自身。改写先落盘，后终结已交的叫醒记录；改写失败保留该记录退避，但重试命中去重不补记欠叫醒。

已知缺口：没有投递键的排队输入无法挪存，Host 卸载 agent 时可能被清掉。每次挪存后核心会记录当时剩余的无键输入（可舍弃的定时变更通知除外），并报告 `core/turn-gate-drain-unkeyed`；启动时若发现上次排空留下的证据，也会报告可能已丢失的输入。该统计只覆盖挪存时仍在箱里的输入，之后由第三方直接送入的无键输入可能不在其中。

### 存储

`mind_framework_core_turn_gate` 保存被拦轮记录及各会话等待准入的记录；活动轮只在当前进程内存中。`mind_framework_drain` 保存排空标记、待补交消息、补交终结标记和无键输入证据；屏障阶段、排空编号及在途状态只在当前进程内存中。

### 回退到不带准入的版本

回退前先处理核心等待表中的会话：旧版不会判准入，也不会替它们叫醒；逐个确认对应会话仍有输入，并在回退后各发一条叫醒。新版写入额度记录的 `held`、`handed-over` 状态旧版不接受；停机转换时将 `handed-over` 改为 `deferred`、将 `held` 改为 `delivered`，再用旧版 schema 确认存储可读。排空存储中的旧表结构保持兼容，旧版若重放已交到的投递，会由投递键去重。

执行方共用的部分不是条目，是一个子路径 `@loveandbeepbrother/dsh-galatea/executor`，写执行方的插件直接引：统一说明正文 `executorGuidance`（各执行方提供开头上下文、工具来源和后台处理方式）、每轮拆分 `planTurn`、额度闸门 `QuotaGate`、Windows 作业对象 `createMemoryJobs`、按段交文字块和同一会话串行的外壳。原生执行方跑命令的内存上限由这个子路径的 `job-run.js` 提供：`ensureJobRun` 编译一个很小的包装程序 `galatea-job-run.exe`，profile 把 `pwshPath` 指向它，核心按会话给 `DSH_MEMORY_LIMIT_MB`，到线的整条命令被停掉。包装程序通过带会话口令的结构化事件报告超限、上限未套上、启动失败和监测不完整；读取源码中的文字不会误报。它只覆盖经 `pwsh` 工具一次跑完的命令；持续开着的 pwsh 终端，以及不带会话编号的调用，都不在覆盖范围内。Host 重启后无法接回重启前的作业，重启期间发生的事件也无法补回。会话口令只用于避免把其他输出误认成事件，不防有意伪造。超限建议由 `nativeMemoryGuard.limitHint` 配置，默认不提供。事件口令保存在新存储域 `mind_framework_job_run`。和某个执行方绑在一起的（认哪家的报错、读哪家的事件流）由执行方自己写，构造时配进去，例子见 Agent SDK 执行方的 `plan.js`、`quota.js`。

异常：各模块经核心的 `report` 报。装了 Watchdog 这类消费方（`core.onReport`，可以用 `takes` 声明接手哪些类别），由它归并、提醒；没有消费方接手的类别，核心留最近 200 条，后台思考醒来时按类别计数交进事实段，不会只写进日志就没了。

`/hub` 命令由核心注册：在要作中枢的会话里输入它，这个会话就成为中枢。只有用户本人能发命令，模型调不到。还没开过轮的会话不行（DSH 不显示它，新建会话时还会拿它重用），要先在里面说一句话。

## 会话与项目设置

模块用 `core.settings.declare({ name, describe, validate(value), levels, fallback(sessionId), effect })` 登记设置项，返回撤销函数：`name` 为 `<模块>.<项>`，必填的 `describe` 用一句英文说明值的形状（如 `positive integer token count`），`levels` 是 `session`、`project` 的子集，`validate` 对不合法的值抛错，`fallback` 返回 `{ value, source: 'role' | 'default' }`（可异步），`effect` 写明生效时机。同名重复登记报错；声明与 `onChange` 监听随登记方插件卸载撤销，已存覆盖值保留，重新登记后恢复可读。

`core.settings.resolve(sessionId, name)` 异步返回 `{ value, source }`，依次取允许级别的会话、项目覆盖，再调模块的角色/默认回退；`source` 为 `session`、`project`、`role` 或 `default`。项目归属统一用 `core.sessions.projectOf`。`core.settings.resolveSync(sessionId, name)` 同步返回同样的值和出处；无覆盖值时要求同步 fallback，返回 Promise 就抛错，提示改用 `resolve`。`core.settings.onChange(name, listener)` 返回撤销函数，设/清成功后各通知一次 `{ scope, id, name, value }`，清除时 `value` 为 `undefined`。

中枢工具 `assistant_settings({ action: 'show' | 'set' | 'clear', scope: 'session' | 'project', id, name?, value? })` 要求目标会话存在或项目已登记。项目已注销但仍有设置条目时，`show` 照列已存覆盖并带 `projectMissing: true`，`clear` 可清理，`set` 仍拒绝。`set`、`clear` 要写 `name`，`set` 还要写 `value`。`value` 用上游 `type: 'json'`，数字与字符串保持原类型；核心先检查 JSON 序列化不超过 4096 个字符、嵌套不超过 8 层，再交模块校验。对象或数组各算一层，标量不增加层数。会话 `show` 列有效值和出处，项目 `show` 只列已存覆盖，每项带 `describe` 说明值的形状；设/清返回值、出处和模块原样的 `effect`，项目清除后返回 `value: null, source: null`（回退取决于具体会话）。

核心的 `mind_framework_core_sessions` 域增加 `settings` 和 `setting_changes` 表。设置的逻辑键为 `session:<编号>` 或 `project:<编号>`，物理键用 UTF-8 base64url 编码以满足 `per-record` 后端的路径安全要求，值为项名到 JSON 值的映射。变更记录写调用方、时间、操作、级别、编号、项名和该层旧/新值；无跨表事务，先写记录、再写覆盖，后一步失败可能留下一条未生效记录。上游没有持久删除会话的事件，暂不自动删除其设置；释放冷会话不算删除。

### 两条上下文线

上下文模块登记 `context.remindFrom`（提醒线，默认 500000 token）和 `context.fallbackCompactAt`（兜底压缩线，默认 680000 token）。两项都按**会话→项目→角色→默认**解析。角色字典分别是 `remindFromRoles` 和 `fallbackCompactAtRoles`，默认均为空。每次解析读取当前会话角色；纯项目解析没有角色，只取项目覆盖或默认。

中枢用 `assistant_settings` 在会话级或项目级设/清覆盖值。覆盖值只收安全正整数 token 数，不接受 0。角色字典只在 profile 配置，不是新的 settings scope；清掉高层覆盖后回到当前角色或默认。

profile 的两条线及角色字典值由 Schemastery 的自然数 schema 校验，允许 0，角色字典默认均为 `{}`。

提醒线 0 表示不提醒。兜底线 0 调执行方的可选 `clear(sessionId)`：原生撤掉会话专设线、沿用上游配置；SDK 之后新 query 不传 `autoCompactWindow`。清覆盖继承到 0 也一样，不调 set(0)，不保证关闭执行方自动压缩。缺 clear 时会报告“零值恢复未落实，旧线可能还在”。

```yaml
# development_fake：中性配置示例，不代表部署政策
remindFromRoles:
  team: 120000
fallbackCompactAtRoles:
  team: 280000
```

- 提醒线在完成轮末现取；提醒正文的兜底数字也来自同一设置解析。
- 加载、usage、设置变更和角色变更时刷新已加载会话的兜底线。首步获准通行且没有成功缓存时异步补设，步骤立即继续。
- 工具的能力查询只读。交接屏障拒绝输入时先持久退回收件箱。
- 原生在设线后的下一次压力检查使用新值，仍受窗口比例封顶。SDK 只影响以后新建的 query；已开 query 不变，“下一轮”不保证新建 query。
- 所有执行方按实际 set/clear 能力处理，不按名字分支。正数会话/项目/角色需求缺 set 时报告未生效；纯正数默认不新增逐会话告警。CLI 是缺能力的例子。缺能力/调用失败都不记成功，可由后续刷新重试；持续缺同一操作只报一次。
- 缺能力时用 `data.persistent: true` 开启 finding。需求消失、能力恢复或停止维护时，用同 kind、同 `data.subject` 的 `data.resolved` 关闭；原因改变则关旧再开新。

真实调用显式传 `set(tokens, sessionId)` 或 `clear(sessionId)`。有效值经 `core.settings.resolve` 读取，成功去重同时认会话、能力对象和值。同一会话只有最新刷新可写成功缓存。

模块停用时释放交接屏障、清缓存并关闭缺能力 finding。覆盖值保留，执行方可能沿用最后的线。Loader 按 update→restart 重载时，新实例遍历已加载会话刷新兜底线。

## 内容库

人格、长期认知、常驻记忆、记忆、便签和后台思考的模板都是内容库里的普通文件。内容库是一个 git 仓库，每次写入都提交一次，提交说明里写明是谁改的；工具以外的改动（你手改的，或者会话直接改了文件）程序分不出是谁做的，所以单独提交一次、作者写成“工具外改动”：要么在下次经工具写这个文件之前，要么等定时的整理（启动后一分钟一次，之后每半小时一次），先到哪个算哪个。

第一次启动、内容库还不是仓库时，框架建好仓库，写进四份中性的起步模板（`personality.md`、`long-term-cognition.md`、`后台思考.md`、`交接整理.md`）。常驻记忆 `standing-memory.md` 可以没有，按空算，也不报异常。已经是仓库的内容库不会被改动；文件缺了照常按"缺"处理，并报出来。

## 在官方 DSH 上的差异

使用官方 DSH 0.2.2-rc.5 时，有以下行为差异：

- 助手收尾时，尚未交给模型的输入可能接进当前轮，而不是等下一轮。这包括回答刚写完才到的插话、回答期间尚未交给模型的插话、只作背景的输入，以及回复核对期间的新插话。助手可能多答一步，覆盖刚写好的回复。
- 框架无法确认桌面上的发言是你本人说的。后台思考可能不会立即让位；渠道的休息时段、积压回复、额度提醒，以及读取最近本人发言或识别本人命令的功能，都无法把这条发言算作本人发言。
- 原生子代理收到的第一份任务，作者会显示为未知。
- 定时任务的变更通知可能让会话显示为忙碌，也可能被当成提问，多出一次回复。部署排空时，留在收件箱里的这类通知也会算进“可能已丢失的输入”（`core/turn-gate-drain-unkeyed`），不代表你的消息丢了。
- 交接换模型时，如果用户发言和只作背景的输入一起到，背景可能单独开一轮，用户发言推迟到下一轮才答。
- Windows 上不能派发原生可写任务，Team 的原生成员不会开轮，发给它们的消息留在队列里。见下文[配置](#配置)中的 `windowsAclGuard`。
- 如果工具准入在框架接手前出错，已领走的输入不会退回收件箱。正文和图片都需要重发。
- 准入尚未完成时点“停止生成”，还在收件箱里的输入会保留，已经领走的那条不会退回，需要重发。

## 配置

只列常改的项，其余见各模块源码里的 `Config`。

**核心** `mind-framework-core`

| 项 | 默认 | 说明 |
|---|---|---|
| `hooks` | `{ unresolvedReply: 'mark', unresolvedPrefix: '（以下回复没有通过自动检查）', withheldNotice: '（这一轮的回复没有通过自动检查，没有发出）' }` | 回复核对无法解决时的处置，见“核心定稿” |
| `contentDirectory` | DSH home 下的 `galatea/content` | 内容库目录；写成空字符串就不要内容库。经历库、发现文件放在上一层，不进内容库 |
| `nativeSystemAppend` | 无 | 追加在原生执行方统一说明后的机器专属文字；仅非空字符串会追加 |
| `memoryGuard` | `{ reclaimPercent: 95, stopPercent: 98, recoverPercent: 90, reportOnly: true }` | 会话内存守护。三个值按 Windows 当前提交上限的百分比计。每 15 秒读一次，停一个后等 20 秒再读 |
| `nativeMemoryGuard` | `{ enabled: false, dir: '', limitHint: '' }` | 原生会话跑命令的内存上限：`enabled` 为真时按会话收窄策略的 `memoryLimitMB` 给 pwsh 命令套上限（经 `ctx.shellEnv` 给 `DSH_MEMORY_LIMIT_MB`，包装程序 `galatea-job-run.exe` 由部署脚本编译到 `dir`；`dir` 空用 DSH home 下的 `galatea/bin`），超了整条命令连同它起的进程被停掉；包装程序事件分开报告超限、上限未套上、pwsh 启动失败、监测不完整，源码文字不再触发误报。`limitHint` 是超限建议，默认空；事件口令存于 `mind_framework_job_run` 域 |
| `windowsAclGuard` | `false` | 只有宿主在授权前检查 Windows ACL 传播时才设 `true`。官方 DSH 0.2.2-rc.5 没有这项检查；不声明时，Windows 原生可写派活和 Team 原生成员开轮均关闭。 |
| `quietHours` | 00:00–08:00，本机时区 | `{ start, end, timezone }`：不是用户发起的回复攒到时段结束再发 |
| `toolDeclarations` | 无 | 不认识框架的插件注册的工具的声明 `{ 工具名: { effect: read｜write, alwaysLoad } }`：工具名可用末尾 `*` 声明一个前缀；MCP 通配声明可带 `mcpServer` 明写服务器名，如 `'mcp__chrome__*': { mcpServer: 'chrome' }`；没人声明的工具默认交给所有执行方并报 `core/undeclared-tool`；`alwaysLoad: true` 让它常驻，不写就延后加载 |
| `turnGate` | `{ admitTimeoutMs: 10000, missingGraceMs: 120000 }` | 准入判定超时、启动后缺少准入方的报告宽限，均为正整数毫秒；不合规时报告并用默认值，宽限内仍拒绝开轮 |
| `waits` | `{ checkTimeoutMs: 30000 }` | 生产方每次 `check`、`validate`、`fullText` 调用的超时上限，正整数毫秒；回调不占状态迁移队列，检查超时按尚未结束处理，下次轮询再查，同一种类连续超时只报一次 `core/wait-check-timeout` |
| `externalCwd` | 用户主目录 | 外部调用方会话的工作目录 |

会话内存守护沿用重活准入的 Windows 提交量读数。默认只报，列出会收的空闲 Claude Code 子进程、会停的目标和顺序，记录过线时间、峰值和回落时间。超线期间每次采样更新候选名单，变更汇入回落报告。只报时读不到提交量也向中枢报告。中枢核对第一份真实过线报告后，可将 `memoryGuard.reportOnly` 改为 `false`。

启用真停后，达到回收线时由 Agent SDK 收空闲子进程。达到停轮线时依次选 team 成员、项目任务、持续工作或中枢派活、项目会话，每次处理一个。已停轮会话的 SDK 子进程由 SDK 定向关闭。守护保护中枢、开发会话及其派活、Host、渠道的桥接进程和用户的程序。

提交量连续五分钟低于恢复线后，守护按停下的反序逐个接续。已用 `revise` 人工接续并开轮的项目任务会被确认接上。项目会话在原会话开轮，沿用原有回复去向。守护在日志里记录停止与接续，接续结束后只向中枢汇报需要人工接续的事项。

**向量** `mind-framework-embedder`：`endpoint`、`model`、`dimensions`、`apiKeyEnv`（密钥所在的环境变量名）。不配就只用关键词检索。

**经历库** `mind-framework-experience`

| 项 | 默认 | 说明 |
|---|---|---|
| `archiveFile` | DSH home 下的 `galatea/experience.sqlite` | 经历库文件 |

经历库默认收录 DSH 会话。别的插件可以经服务 `experience` 的 `registerSource({ id, label, category?, pull? })` 登记来源：推送式来源调用 `append(entries, { replaceFrom?, ops? })`；拉取式来源提供 `pull(cursor)`，经历库定时读取并保存游标。读 JSONL 文件可以用 `parsers.readLines(path, offset, onLine)`。别的来源的条目显示为“<来源的 label>「标题」（地方）”；条目带 `title` 时，这条时间线较早的条目跟着改成这个标题。

### 收录规则

- 一轮结束后，经历库读取 `core.replyOf(sessionId, turn)` 作为回复条目的唯一依据。
- 同一条消息中不属于回复的文字合成一条过程条目，编号带 `:p`；其它非回复消息仍按各自事件收为过程条目。
- `reply` 收正文；`withheld` 收核心给的说明；`silent`、`wait` 不收控制标记，但同一消息里其他文字仍可成为过程条目；`unavailable` 不收回复条目，文字作为过程收录。
- `draft`、`sentinel`、`display` 段在任何位置都排除。取回的段保留原身份；`recalled` 是来源标记，不是排除身份。
- 子代理会话不收；分叉会话只收本地事件。

### 旧条目与分界

- 安装新规则以前已经收录的条目保持原样。检索、按时间读取、前后文和收藏都不区分新旧条目。
- 旧条目可能把同一消息里的多个文字块拼成一条回复，也可能把只写 `[不发]` 或 `[等待]` 的轮记成回复。以前被核对拦过的轮，也可能保存原生草稿，或 Agent SDK 说明段之后的文字；这些历史内容不会回头重算。
- 首次读取一个会话时，经历库把分界持久写在 `cursors` 中的 `dsh-frozen:<sessionId>`。依据为 `collected`（旧收录水位核验通过）、`empty`（库中无旧条目和操作）、`upgraded`（旧坐标与会话事件核验通过）或 `manual`（人工重定）。分界以前冻结，之后按新规则收录。
- 分界坐标或摘要对不上会暂停该会话：`coordinate-mismatch` 表示旧条目与事件坐标对不上；`digest-mismatch` 表示保存的水位事件内容变化；`generation-changed` 表示会话日志格式代际改变。暂停时不新增、不更新、不替换该会话的条目和操作，并在启动时报告。
- 人核对会话后，中枢可调用 `assistant_experience_set_boundary` 在线重定分界并立即补读。指定 `sessionId` 可重定单个会话，`through` 可选、默认日志末尾；省略 `sessionId` 会把所有同格式暂停会话定到各自日志末尾。工具拒绝 `generation-changed`，此类问题需等对应格式升级处理。
- 整份补读时收藏的条目编号保持不变；收藏文件读不出时，本批不写入，修好后重启 Host 由整份补读补回。实时收录只写成功读到的增量，漏批次由下一次整份补读补回。
- 读会话失败会报告 `experience/session-read-failed`，不改变分界；收录解析或写入失败会报告 `experience/ingest-failed`，本批不写入。核心读会话事件失败时，`core.replyOf` 返回 `unavailable`，原因是 `events-unreadable`。

### 回退

回退到旧版时不删除经历条目。新版新增的 `:p` 可能被旧版再次收成过程文字，因此回退期间可能出现重复；这是回退时的已知降级。旧条目和收藏继续保留，重新装新版后仍按已保存的分界收录。

**心智** `mind-framework-mind`：`personaFile`（`personality.md`）、`cognitionFile`（`long-term-cognition.md`）、`standingFile`（`standing-memory.md`）、`personaMaxChars`、`cognitionMaxChars`（0 是不限）、`standingMaxChars`（默认 3000，超了照样写、返回值里写明；0 是不限）、`confirmTemplate`（确认人格候选的口令，默认"确认人格 {code}"）。

**后台思考** `mind-framework-reflection`

| 项 | 默认 | 说明 |
|---|---|---|
| `provider` / `model` | 空 | 后台思考会话用的模型；空就用 DSH 设的默认模型 |
| `templateFile` | `后台思考.md` | 后台思考的模板 |
| `defaultMinutes` / `minMinutes` / `maxMinutes` | 180 / 60 / 720 | 两次醒来的间隔：助手每次自己定，夹在范围里 |
| `contactPhrase` | 开启主动联系 | 用户本人说这句话，才打开主动留言 |

**外部入口** `mind-framework-external`：`discoveryFile`（默认 DSH home 下的 `galatea/endpoint.json`，桥按它找到端点）、`tokenEnvPrefix`（令牌所在环境变量的前缀，默认 `MIND_FRAMEWORK_TOKEN_`）。

外部调用方的登记需设 `readOnly: false`，并在存好的 `tools` 清单里显式加入 `assistant_wait`。工具支持 `register`（`kind`、`ref`、`note`）、`list`、`cancel`（`waitId`）；只有外部调用方能用 `next`（最多挂 50 秒，返回 `{ waits: [...] }`）、`ack`（`ids` 数组）。结果带同一个登记编号，未确认的可重复取得，确认后不再返回。中枢能看全部没了结的等待，其他调用方只看自己的；子代理不能调用这个写工具。

通用等待脚本随包提供在 `external/wait.mjs`，无需 MCP 子进程：

```sh
node external/wait.mjs --discovery /path/to/endpoint.json --token-env MIND_FRAMEWORK_TOKEN_SAMPLE_CLIENT --max-minutes 60
```

也可用 `MIND_FRAMEWORK_DISCOVERY` 指定发现文件、`MIND_FRAMEWORK_TOKEN_ENV` 指定存着令牌的环境变量名。令牌值只从该环境变量读取。脚本循环取结果，逐条打印登记编号、种类、说明、结局、人能读的用时和正文，等标准输出写入回调成功后再确认并退出 0。打印失败时不确认，标准错误写明原因，退出 1；打印成功后若确认响应丢失，只重试同一组 `ack`，不再取件或重印；进程重起时仍可重新打印未确认的同编号结果。连不上时每 30 秒重试（每次重读发现文件）。`--max-minutes` 可选，到期仍未完成取件确认时退出 2。登记保存在 DSH，脚本无本地状态。

生产模块用 `core.waits.declareKind({ kind, refIsUnique, describe, validate, check?, pollSec?, fullText })` 声明种类，模块卸载自动撤销。`describe` 是模块说明，`validate(ref, caller)` 抛错或返回 `false` / 原因文字 / `{ ok: false, reason }` 拒绝，返回 `true`、`undefined` 或 `{ ok: true }` 通过。`check(ref)` 返回 `null` / `undefined` 表示还没结束，返回 `{ status, text, notice?, usage?, silent? }` 表示结束；`pollSec` 默认 30。`text` 保存结果正文，`notice` 可附交回说明，展示时由核心组合并统一截断。`fullText(ref)` 返回取全文的操作说明。`ref` 是字符串；生产方必须用 `refIsUnique` 明确声明它是否唯一标识一件活，与是否轮询无关。唯一任务号可复用首次结局；可复用条件必须声明 `check`，每次登记各自检查，只结束该条登记。

模块替发起者登记时调用 `core.waits.register({ kind, ref, note }, core.caller(exec))`，返回登记编号；推送结束调用 `core.waits.ended(kind, ref, result)`。中枢登记跟随角色，其余身份在登记时固定。唯一任务先按种类和活编号保存首次结束记录，再逐条更新登记；新登记保存 `refIsUnique`，启动时可据此恢复半落盘结果，不依赖模块装载顺序。未保存这一声明的旧登记等生产方重新声明后再恢复。可复用条件不保存跨登记结局，也不接受 `ended` 推送。生产模块通过 `core.waits.resultOf(kind, ref)` 读取已保存的唯一任务结局；正式读取工具由该模块校验调用者权限。登记与结束记录分别保存在核心存储域 `mind_framework_core_waits` 的 `waits`、`endings` 表。

所有新登记默认用 `wait-<登记编号>`，同一登记者按首件结束后的 10 秒窗口合批。只有导入旧登记时，生产模块用 `register` 的第三个参数 `{ legacyDeliveryKey }` 保留旧键；旧键逐条交，避免合批破坏去重。这个参数不对外部工具开放。结果正文超过 20000 字标总字数和取全文办法；`silent: true` 终结不叫醒。撤销使用独立终态 `canceled`，不叫醒、不进入 `next` 收件箱，也不计作已交（`deliveredAt` 保持空）；撤销只停止等待，不取消实际的活。

`core.waits.list(caller)` 返回可见的全部登记副本。`core.waits.unsettled(caller)` 只返回还在 `waiting`，或已出结局、尚待投递的登记副本；已交、已撤销及静默结束的不列。两者的身份范围相同（中枢看全体，其余只看自己）；`assistant_wait list` 对 `unsettled` 的同一结果给出分页摘要。

## 工具怎么交给别的执行方

框架和插件的工具经核心登记，再经本机 MCP 端点交给别的执行方（比如 Agent SDK 执行方里的 Claude Code）：

- **默认延后加载。** 端点只让执行方知道工具名，模型要用时经工具搜索按名字或用途加载，插件装多了也不会把每段对话的开头占满。`initialize` 交回一段服务器说明（不到 600 字），告诉模型这组工具管什么、什么时候去搜。
- **声明了 `alwaysLoad: true` 的常驻**，每次请求都带着完整定义。框架自己只标了最常用的几个：`assistant_channel_send`、`assistant_session_send`、`assistant_note_write`、`assistant_search`、`assistant_context_handoff`，以及 DSH 的 `present`。统一搜索也常驻，藏起来模型容易不查就去问用户。
- **没人声明的工具默认交给所有执行方，并报出来。** 端点仍按声明中的 `audience`、`effect`、`allow` 筛选；没人声明的默认 `audience: 'all'`、`effect: 'write'`，端点第一次真交出去（列出来或被直接调用）时报一次 `core/undeclared-tool`，核心每装上一次同一工具只报一次。只读端点不会交出这类默认写工具。要收窄上游工具（例如不希望执行方经端点拿到某个 MCP 服务器的工具），在核心的 `toolDeclarations` 里写声明；MCP 通配声明需用 `mcpServer` 明写服务器名，例如 `'mcp__chrome__*': { audience: 'native-only', mcpServer: 'chrome' }`。原生和端点按核心的 `mcpServer` 声明认服务器；Agent SDK 按 Claude Code 每次调用交来的服务器来源（原名和定义来源）认，不按工具名猜，没带来源的按认不出处理。没声明的上游 MCP 工具身份为 `{ server: null, tool: null }`。上游改写过的工具名（替换字符、截断加哈希）里的 `tool` 不是原名，按原名写的放行名单对不上时按不在名单处理。
- 别的插件的工具一律走默认（延后）；要常驻就在核心的 `toolDeclarations` 里给它写 `alwaysLoad: true`。
- **升级以后，已经在进行中的对话沿用它原来的工具清单。** Claude Code 续接一段对话时，把这段对话原有的工具定义整份照旧发出：原来常驻的仍然常驻，不按新的延后设置重排；改了描述或参数的同名工具还是旧定义；已经删掉或改了名的工具也还在清单里，调用时服务端会报找不到。新加的工具照常按延后列出。换新对话（框架的交接）以后才按新的来，所以升级改了工具的版本以后，让在用的会话交接一次。
- **原生执行方不看这一项。** 原生能不能延后加载由 DSH 上游按模型提供方决定：DeepSeek 提供方把上游的 `deferLoading` 交给接口，pi-ai 的 Anthropic 路由在会话里补加；路由不支持增量更新时上游一律直接交出全部工具。框架不改原生的行为。

## 核心定稿

`core.replyOf(sessionId, turn, events?)` 是一轮回复的统一读取接口；`core.outcomeOf` 与它交回相同结果。结果类别如下：

- `reply`：有正文，正文可能带 `truncated: true`，表示输出因长度限制截断。
- `silent`：助手选择不回复，通常对应 `[不发]`。
- `wait`：这一轮正常结束，但回复只有 `[等待]`。
- `withheld`：正文被扣下；带有面向用户的 `notice`。
- `open`：这一轮尚未结束。
- `unavailable`：无法提供有效回复，例如轮次异常结束、记录缺失，或读取会话事件失败。

回复核对有定稿时，结果来自核心记录；没有核对定稿时，核心按默认规则读取最后一个文字块。执行方声明为 `input-consumed` 的段只消费已经交过的输入，不参与回答选择；真正的空回答仍能覆盖前文，不回退到最后非空文字。结束原因优先：异常结束的轮次仍为 `unavailable`，即使内存里有定稿。`max-tokens` 会交回截断正文。

`core.replyDecisionOf(sessionId, turn, events?)` 供出口对账，交回明确的 `{ kind: 'silent' }`、`{ kind: 'wait' }` 或 `null`。空回答归为 `silent`，但不是明确的不发决定；出口无需再从正文识别控制标记。

已知限制：fork 出来的子会话不带父会话的回复记录，继承的被拦轮按默认末块规则读取，不是父会话的核对定稿。

`core.replyPiecesOf(sessionId, turn)` 返回文字块身份副本。段角色为：`answer` 是普通文字，`draft` 是被拦下的草稿，`sentinel` 是去掉首尾空白后正好等于 `[照发]` 的控制回复。`display` 是执行方为桌面追加的定稿显示，`input-consumed` 是执行方声明的纯输入消费段。取回段另有 `recalled: true` 标记，保留原段角色。未结束时可读到各步 `segments`；最终记录只保留 `draft`、`sentinel`、`display`、`input-consumed` 和带 `recalled` 的身份。没有 Stop 候选的消费段也保存，重启后仍按同一回答读取。普通 `answer` 不留在最终记录，因为它本身不需要排除，保留会徒增持久记录；经历库只需知道哪些段不能收录。

核心在 `mind_framework_core_replies` 存储核对、绑定和段身份。`hooks.unresolvedReply` 决定核对最终仍未解决时的处置：`mark` 在草稿前加 `unresolvedPrefix`；`withhold` 不交正文、改交 `withheldNotice`；`draft` 直接交草稿。默认是 `mark`。策略随该次核对记录冻结，日后改配置不改写历史定稿。

存储写入失败会按 200 毫秒、1 秒、3 秒间隔重试，仍失败时报告 `core/reply-record-failed`；存储域被隔离时报告一次 `core/reply-storage-quarantined`。本进程仍按内存记录继续处理；事件读取失败会报告 `core/reply-events-unreadable`，`replyOf` 交回 `unavailable`。

### 钩子轮

执行方通过 `core.hooks` 管理钩子轮；钩子轮编号与 DSH 的轮号不同，绑定时必须由执行方明确交出 DSH `turn` 和角色。

- 一次执行开始时调用 `beginTurn(sessionId)`，取得钩子轮编号。它只创建钩子轮，不建立 DSH 轮归属。
- 执行方确认回复属于哪一轮后，调用 `bindTurn(sessionId, hookTurn, { turn, role })`。`role` 是 `answer` 或 `recalled`。原生在轮末绑定；CLI 在开始本轮执行时绑定；Agent SDK 在请求进入时记下轮号，在认领成功结果时绑定。
- 后台回复脱离原轮、稍后供另一轮取回时调用 `detachTurn(sessionId, hookTurn)`，并把返回的记录副本和后台回复一起保存。中止或退休失败、且没有可绑定结果时调用 `abandonTurn(sessionId, hookTurn, reason)`。
- 每一步输出结束后调用 `segments(sessionId, { turn, step, pieces })`，交出实际输出块的编号、段角色和钩子轮编号。重放也要按这次实际出块重新交身份。
- 轮末由执行方调用 `core.hooks.run('turnEnd', input)`。核心合并核对结果、记录拦截和定稿；最多拦两次。核心等记录写完（或重试完）再交回结果；写失败时照样交回核对结果（拦下的要求或定稿），这一轮照常往下走，只报告失败。重启后：这一轮没建成记录的，按默认读法读；记录建了但标着不全、连定稿也没写成的，`replyOf` 交回 `unavailable`（原因 `record-incomplete`）。
- 一轮结束后执行方调用 `core.hooks.run('turnSettled', input)`，把审核结算交给这一轮判过的核对项。核心在归属确定、审核结算完成后清理内存状态。

先搜再答、回复前核对等程序核对登记在核心，不应另挂上游 `Stop` 钩子。消费方用 `core.hooks.on('turnEnd', handler, { id })` 登记回复前检查；登记随插件卸载撤销。`turnEnd` 处理函数交回 `{ reason, sentinel, data }` 可要求模型继续处理；`turnSettled` 处理函数接收结束后的整轮记录。两处用同一个 `id`。其它时机包括 `turnStart`、`toolBefore`、`toolAfter`，用于轮首上下文、工具前拒绝和工具后上下文。

工具和结果共用统一形状：`tool = { id, name, kind, input, target, command, mcp }`，`kind` 是 shell、read、write、edit、search、web、agent、mcp、other 之一；路径目标在 `target`，命令文字在 `command`，MCP 工具信息在 `mcp: { server, tool }`。`result = { text, isError, pending }`。规则按 `kind` 编写，不依赖执行方工具名。

执行方在自己的时机调用 `core.hooks.run(event, input)`，并将返回值翻译成自身格式。工具调用的前后检查也可用于子代理，输入带 `subagent: true`；子代理不运行 `turnStart`、`turnEnd`。执行方声明会调用的时机；未声明的时机会报告能力缺失。

原生执行方由核心接入上游钩子：轮首在 `agent/pre-step`，工具前后在 `tools/pre-execute`、`tools/post-execute`，轮末在 `agent/turn-stopping`，结束后交 `turnSettled`。其它执行方不另挂 `Stop` 钩子，而通过核心门面共享定稿。原生会话也按会话收窄的 skill 名单过滤目录并阻止不允许的调用；推理强度由核心按角色配置。

## 测试

跑在真实的上游会话、AgentLoop 和存储上，只有模型是假的（不联网）：

```bash
export DSH_SOURCE=/path/to/deepseek-harness
node test-support/run-tests.mjs framework
```

## 许可

MIT
