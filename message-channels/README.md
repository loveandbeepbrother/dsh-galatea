# Galatea 消息渠道

`@loveandbeepbrother/dsh-galatea-channels`：让你在手机上经 QQ、微信和 DSH 里的助手说话。手机上的私聊接着框架的**中枢会话**，
和 DSH 桌面上是同一段聊天、同一个人格和记忆；助手在中枢里的回复按框架定的去向发回手机。

需要先装框架 `@loveandbeepbrother/dsh-galatea`，并定好中枢（在一个说过话的会话里输入 `/hub`）。

## 两个内置渠道

| 渠道 | 怎么接 | 能收 | 限制 |
| --- | --- | --- | --- |
| QQ 官方机器人 | 设置页扫码连接你在 QQ 开放平台建的机器人 | 本人私聊 | 平台限制：每条用户消息只能回 4 次、60 分钟内有效 |
| 微信 | 设置页扫码连接（iLink Bot） | 本人私聊 | 平台限制：每条用户消息最多回 10 片、24 小时内有效 |

文字、图片都能收发；文件按各渠道能力发，发不了的改走能发的渠道，或者发成文字、发路径。

别的聊天软件可以由插件接进来，见下面“接新平台”。群接会话由支持群绑定的平台提供，例如支持群绑定的第三方插件。官方机器人的群目标只用于程序主动发送。

### 连接 QQ 官方机器人、微信

1. 在 DSH 插件详情页找到本插件，点对应连接卡上的“连接”。
2. 用手机扫二维码并确认；有多个机器人账号时选一个，要验证码就在页面上填。
3. 看到“已连接”后，在手机上给机器人发一条消息，看看回复。

“断开连接”只停这个渠道，不动 DSH 里的会话。登录凭据存在本机的 DSH 凭据里，页面不回显密钥。

### 接收 team 同步的 QQ 群

把官方机器人加进群并允许主动发送，在群里 @ 机器人一次。渠道只记录群 ID，机器人不会回复这次 @，也不会把这条群消息交给会话。可从渠道服务 `observedBotGroups()` 或 `/api/galatea-channels/status` 的 QQ 条目 `observedGroupOpenids` 取得群 ID，填到 [Team 的 `groupSync`](../team/README.md#qq-群同步)。用户在群里说的话仍由 QQ 小号交给已绑定的制作人会话。

程序经 `assistantChannels.sendProgramGroup` 指定小号的群号和绑定会话，或指定已观察到的机器人群 ID。长文字按纯文本分片，返回值代表最终结果。小号要等平台回报群里出现了新气泡才算发出。

### 分几条发的话

渠道准入将 `origin` 随 `core.prompt` 提交，作者和入口随消息入箱。已配对本人记为 `user`；接群会话收到的群友消息记为 `party`。准入仍以会话事件和持久屏障确认结果。

手机上一个想法常分几条发。渠道等最后一条之后安静 `mergeWaitSeconds`（默认 20 秒），把这几条合成一条交给助手；中间又来一条就再等一轮，从第一条算起最多等 2 分钟。助手在一轮里时到的你本人的话插进正在跑的这一轮（上游的 steer）：执行方在这一轮里把整条交给助手，只交一次，日志里也只记一次，助手能在这一轮之中就回你（用 `assistant_channel_send`，或写进这一轮最后的回复）。排过 `busyNoticeMinutes`（默认 10 分钟）还没交进会话，渠道先直接回你一句“收到了”。这样插进来、那一轮被核心定为不发又没中途回你的，渠道在数据目录 `galatea-channels/steered-unanswered.jsonl` 里记一笔（会话、哪一轮、原话开头），只用来按周看，不报异常。

这个时长因人而异：分条发得慢、常被拆成两轮回，就调大；嫌回得慢，就调小；0 不等。**代为安装的 agent 装完本包后，要明确告诉用户现在等多久、怎么改（profile 里本包条目的 `mergeWaitSeconds`），请用户按自己打字的节奏先调。** 读消息本身就慢的平台可以自己声明更长的等待（见“接新平台”的 `mergeTextMs`），但用户配过的总是优先：按平台配的 `mergeWaitPlatforms` 最先，其次是 `mergeWaitSeconds`，用户都没配时才用平台声明的，再没有就是 20 秒。

### 群

接了支持群的平台以后，你在群里第一次说话时，中枢会收到一条说明：这个群还没接会话。告诉助手要接到哪个会话，它用 `assistant_channel_group`
绑定；之后群里你说的话进那个会话，回复发回群里。群里别人说的话不收。一个群只接一个会话，一个会话只接一个群；查看、改绑、解绑也在中枢里说，
接着群的会话自己不能解绑。想让某类群自动接上（例如按群名接到对应的会话），由别的插件经 `setGroupResolver` 设一条规则，见下面。

**当心群里的别人**：接群的会话和中枢读的是同一份记忆（包括你私下聊过、记下来的事），它的回复又发进群里，群里的人都看得到。群里有别人时，别让它接触私事；这一版还没有把私密记忆和群隔开。

## 回复发到哪

- 你从手机发来的话，回到你发来的那个渠道。
- 中枢里别的轮（你在桌面上说的、定时提醒、后台思考转来的、别的会话转来的）的回复也发到手机：按配置的先后（`replyOrder`）走，
  没配时发到你最近说话的渠道；都发不了时用你最近说话的渠道。开了 `rerouteNote` 时，没走排在第一位的渠道，消息开头会注明。
  助手判断不用告诉你时整条只写 `[不发]`，核心将它定为 `silent`，渠道按这个类别处理。
- 框架的休息时段里（默认开，00:00–08:00、本机时区，在框架核心的 `quietHours` 里改），不是你自己说话开始的那一轮，回复攒到时段结束再发。
- 接着群的会话：回复发回它的群。
- 手机上的话常分几条发：渠道先等一会儿再一起交给助手；助手觉得你没说完时可以回 `[等待]` 再等你。
- 回复语言：中枢和接群的会话一轮要交出的回复主要是英文，而你最近一条看得出语言的话是中文时，回复发出前拦一次，要助手用中文重写，代码、命令、路径和引用的原文照原样保留。登记在框架核心 `core.hooks` 的 `turnEnd` 上（id `channels-reply-language`），每轮最多拦一次；核心没有 `core.hooks` 时不登记。只看开头一万个字符，去掉成对的代码块、引用行、加引号的原文、网址、路径和像标识符的词以后，英文单词至少 8 个、而且多于汉字的 2 倍，算主要是英文。一轮中途经 `assistant_channel_send` 发的不归它管。

### 回复内容与等待

回复正文由框架核心的 `core.replyOf(sessionId, turn, events)` 统一决定。
渠道先用同一份会话快照读完各轮结果，再同步核对输入归属、原件引用与当前视图。
发送前重新取快照时，也重新读那份快照自己的结果表；表没读完整就不用这份快照，准备阶段稍后重试。
渠道不从事件里另选草稿，也不靠正文里的标记文字决定发不发。

- `reply`：发核心的正文；输出被截断时，在末尾注明。
- `withheld`：正文没有通过检查，发核心给的说明（`notice`），本轮交付的文件照常发。
- `silent`：不发正文；有文件就只发文件。
- 渠道输入的一轮没有回复文字、也没有交付文件时，仍发固定说明“（这一轮没有另外写回复，过程在电脑上可以看到。）”（`NO_TEXT_NOTE`）。升级前早已结束的空轮不补发；只写了 `[不发]` 的轮不是空轮，不发这句说明。
- `wait`：这一轮已经正常结束，核心认定助手在等你继续说（例如只写了 `[等待]`）。
  渠道输入的轮登记等待超时；期间没有新消息，到期提醒助手接着回，标记本身不发给你。
- `open`：这一轮还没有结束，什么都不发，也不登记等待超时。
- `unavailable`：取不到有效回复，不回头发送事件里的草稿。

因输入归属或当前视图核对不过而转交的回复，也只取核心定稿或扣留说明，文件路径一起转交。
休息时段攒着的回复到点投递后，记录分别统计送达、确定失败和结果不明。
全部送达仍写“发出了 N 片”；其余写“N 片里送达 a 片、失败 b 片、结果不明 c 片”，零项省略。
还在发送中、未拿到定论的片归结果不明，不算失败，也不会自动重发。

**改道**：一片消息被平台确定没发出时，渠道改走同一范围里别的渠道发出，开头注明。
**暂停**：同一个绑定连着几片被确定没发出（默认 2 片），就暂停它一阵（默认 15 分钟），这段时间选路跳过它；到点后先试一片，发出就恢复。
暂停和恢复经框架核心报出来。点过发送却没核对到的（结果不明）不重发、不改道，下一轮会告诉助手“可能已经送到”。
**断开告警**：一个渠道连不上超过 `downAlarmMinutes`（默认 10 分钟），经别的渠道告诉你一次；短暂断开马上重连上的不算，恢复后重新计。
没有别的渠道能发时就不说。

一轮之中助手可以用 `assistant_channel_send` 先发一句、先发图，不必等这一轮结束。每个绑定（每个私聊、每个群）的回复在自己的后台投递里按顺序发，
一个渠道慢不会拖住别的渠道。往同一个对象（一个私聊或一个群）发的东西按批排队：一轮的回复、一次中途发送、一条渠道说明、一次改道
（说明和改道的那片）、一次留待片补发各是一批，一批开始发以后这个对象只放这一批的片，发完才轮到下一批；攒着的、留待的在真正发之前不占队。
前面那批卡住超过 `orderStallMs` 或占着超过 `orderMaxHoldMs`，后面的批照发，经框架核心报 `channels/send-order-timeout`。
中途发送最多等 `pushWaitMs`，真排在队里、到点还没轮到时工具先回“还没发出”，发送在后台接着排，发出了附一句给会话的下一轮，没送到的照未送达告诉会话。轮到了也不会一直等：从调用起到 `pushReturnMs` 还没发完（有的平台发一个文件要半分钟以上），工具先回“已交给渠道，还在发”并附这次发送的编号，之后同样附一句或照未送达告诉会话。文字照原文发，网址也不改写。

## 给模型的工具

| 工具 | 谁能用 | 做什么 |
| --- | --- | --- |
| `assistant_channel_send` | 中枢、接群的会话、可写的外部调用方 | 一轮之中立即发到手机 |
| `assistant_session_send` | 中枢、工作会话、后台会话 | 会话之间互转：别的会话只能发给中枢；中枢可以发给指定的会话、项目会话或接群的会话 |
| `assistant_channel_group` | 中枢 | 查看、绑定、解绑群（要接了支持群的平台） |

接着渠道的会话，开头上下文里会多一段渠道约定（这个会话接着哪个渠道、回复怎么发、图片和分片的规矩），装了本包才有。

## 配置

在 profile 的 `cordis.patch.yml` 里按条目 id `message-channels-framework` 写 `config`。

| 项 | 默认 | 说明 |
| --- | --- | --- |
| `mergeWaitSeconds` | 不配（按 20 秒） | 分几条发的话合成一条再交：最后一条之后安静这么多秒，来一条顺延一次，从第一条起最多 2 分钟；0 不等。不配时是 20 秒，平台自己声明了的按平台的；配了就所有平台都按这里的。见上面“分几条发的话” |
| `mergeWaitPlatforms` | `{}` | 按平台单独配合并等待（平台名 → 秒），比 `mergeWaitSeconds` 优先，例如 `{ qq-account: 45 }` |
| `replyOrder` | 无 | 中枢发到手机时渠道的先后（平台名，例如 `[weixin, qq]`）；没配就发到你最近说话的渠道 |
| `rerouteNote` | `false` | 中枢的话没走 `replyOrder` 第一位时，在消息开头注明是从哪个渠道改发的 |
| `downAlarmMinutes` | 10 | 一个渠道连不上多久后经别的渠道告诉你一次；0 不告诉 |
| `busyNoticeMinutes` | 10 | 你本人的话赶上会话正在跑一轮：过了这么多分钟还没交进会话，渠道先回你一句“收到了”；0 不发；最多 1440 |
| `quotaNotices.usageWarnLevels` | `[0.8, 0.9, 0.95]` | 用量提前提醒的几档 |
| `quotaNotices.usageWarnWindows` | `['five_hour', 'seven_day']` | 看哪些额度窗口 |
| `quotaNotices.sweepMinutes` | 5 | 多久检查一次要不要发额度说明、用量提醒 |
| `health.checkMinutes` | 10 | 多久自查一次；0 不查 |
| `health.downChecks` | 2 | 已绑定的平台连续几次不是“已连接”才算断开 |
| `health.undeliveredGraceMinutes` | 2 | 回复没送到、又没能告诉会话，以及完成轮零投递的告警宽限 |
| `sendPause.rejects` | 2 | 连着几片确定没发出就暂停这个绑定；0 不暂停 |
| `sendPause.minutes` | 15 | 暂停多久 |
| `orderStallMs` | 90000 | 往同一个对象发的批，前面那批这么久没有进展（一片发完以后一直没动，或交给平台以后一直没回来）就让后面的批发；毫秒 |
| `orderMaxHoldMs` | 600000 | 一批占着同一个对象最多这么久，超过就让后面的批发（一直有进展也让）；毫秒 |
| `pushWaitMs` | 20000 | 中途发送排在别的批后面时最多等这么久，没轮到就先回“还没发出”；毫秒，0 不等 |
| `pushReturnMs` | 120000 | 中途发送从调用起最多等这么久就交回结果，还没发完就先回“已交给渠道，还在发”；毫秒 |

**额度说明**：会话的执行方报告额度用完时（目前是 Agent SDK 执行方），渠道发一句固定说明（最晚几点恢复、消息都收着、不用重发），
不经模型；5 小时和本周额度过了上面几档各提醒一次。休息时段里只有你刚说的话撞上额度用完时立即说，其余等时段结束。
执行方报告账号用不了（订阅付款逾期、账号被暂停、登录失效等）时也说一句，说法按执行方给的原因换（要做什么跟着换），
规则相同：每次停用、每个范围只说一次；账号用不了期间不再报用量提醒。不写网址。

**自查**：已绑定的平台连续断开时自己重连一次，并经框架核心报 `channels/down`；回复没送到、现在补不了的报 `channels/undelivered`。
恢复后各报一条带 `resolved` 的。没有别的插件接手这些类别时，框架的后台思考会看到它们。

同一次自查在完成轮经过投递宽限后，按“会话 + 轮 + 结束序号 + 绑定”核对：有渠道输入、有模型回答文字，却没有普通投递记录，也没有核心给出的明确等待或不发决定时，经 `core.report` 报一次 `channels/reply-missing`，由 Watchdog 接收。报告写明“有渠道输入和回答文字，但没有普通投递，也没有明确的等待或不发决定”，附会话、轮、结束序号与绑定，要求先核对投递记录。`main_turns` 的 `reply-missing` 行持久去重，重启也不重报。中途 `assistant_channel_send` 和渠道系统说明不抵消最终回复的义务；普通投递已经建单但发送失败的仍归 `channels/undelivered`。这项检查只告警，不自动重发。渠道需与提供 `core.replyDecisionOf` 的框架一起升级。

## 给别的插件留的接口

渠道提供服务 `assistantChannels`（插件里写 `inject: ['assistantChannels']`）。

- `registerPlatform({ id, label, platform, hints? })`：接一个新平台，见下面“接新平台”。返回撤销函数。
- `setGroupResolver(resolve)`：群第一次说话、还没接会话时，渠道调 `resolve({ platform, groupId, groupName })` 问要接哪个会话。
  返回 `{ sessionId, sessionTitle? }` 就接上；返回 `{ reason }`（一句说明）或 `null` 就不接，渠道把原因告诉中枢，由中枢问你以后用工具绑定；
  抛错表示这次查不了，群消息稍后重送再问。要接的会话打不开、已经接了别的群时照样不接。同一时间只能有一条规则，已有时再设会报错；
  返回撤销函数，插件停用时调用。
- 写适配器用得上的小件从 `@loveandbeepbrother/dsh-galatea-channels/media` 导入，例如 `inboundImageOf(...)`（收到的图片转成渠道认的
  `{ mediaType, data }`）。

### 接新平台

一个平台就是一个**适配器对象**，经 `registerPlatform` 登记：

```js
const dispose = ctx.assistantChannels.registerPlatform({
    id: 'demo',                                  // 平台名：小写字母开头，字母、数字、连字符；也是绑定、凭据里的名字，登记过就不要改
    label: { zh: '演示', en: 'Demo' },           // 渠道名（字符串也行）：设置页、给你看的说明里都用它
    platform: adapter,                           // 适配器，见下表
    hints: { zh: { waiting: '…', needVerify: '…' }, en: { … } },  // 可选：设置页配对时的提示，不给就用通用的
})
```

平台名已经装着、少了必需的方法、没给渠道名、已经有一个支持群的平台时再登记一个支持群的，登记都直接报错。撤销登记时渠道停掉它的连接；
绑定照旧留着，再登记同名平台接着用。设置页按登记的平台多画一张连接卡；`hints` 只认两个键：`waiting`（配对开始、等用户操作时的提示）
和 `needVerify`（等用户填验证码时的提示）。

一个平台同一时间只有一个账户（一个本人绑定），渠道同一时间只对它调一个 `listen`：上一个结束（断开或撤销）以后才会再调。

适配器要实现的：

| 成员 | 必需 | 渠道怎么用 |
| --- | --- | --- |
| `pair({ signal, onQr, onState, getVerifyCode })` | 是 | 设置页点“连接”时调。要扫码就调 `onQr(文本)`（会画成二维码），扫完调 `onState('scanned')`（渠道只认这一个状态）；要验证码就 `await getVerifyCode({ signal })` 拿用户填的码（字符串）。返回账户数组 `[{ platform, accountId, senderId, credential }]`：`senderId` 是本人（只收用户的话），`credential` 是字符串或可存成 JSON 的对象，存进 DSH 凭据，之后原样交给 `listen`、`send`。返回几个账户时设置页让用户选。配对失败就抛错，错误的 `code`（如 `BAD_VERIFY_CODE`）显示在设置页上，用户再点“连接”重来；`signal` 中止时结束即可 |
| `listen({ credential, cursor, onMessage, onReady, onLive?, onAlert?, onCursor?, signal })` | 是 | 连上并收件，一直到 `signal` 中止才结束（返回的 Promise 那时才完成）。连上了调 `onReady()`。每条本人的消息调 `onMessage(信封, 回复锚点)`，**等它返回 `{ status }`** 再向平台确认：`persisted`、`duplicate`、`rejected`、`conflict` 都算处理完，`retry` 表示没存下、稍后重送；它抛错时停止收件、把错误抛出来。连接断了就让 Promise 以错误结束，渠道按断开处理并重连。连接还在、但另一头暂时不通的，用 `onLive(false/true)` 报；不报就按连着算。`onAlert({ kind, key, text })` 把平台自己发现的异常经框架核心报出去（`kind` 是类别，`key` 是同一件事的标识）；格式核不过时传 `onAlert({ invalid: 说明 })`。`cursor`、`onCursor(下一个位置)` 给需要续收位置的平台用：`cursor` 是上次存下的字符串，收到一批之后调 `onCursor` 存新的 |
| `send({ credential, peerId, anchor, text, image?, file?, voice?, deliveryId, signal, onLateResult? })` | 是 | 发一片。`peerId` 是对方（私聊是本人 `senderId`，群是 `group:<群号>`），`anchor` 是那条消息的回复锚点。图片、文件、语音片的 `image`/`file`/`voice` 带 `bytes`（文件还有 `name`），`text` 是本机路径。成功返回 `{ kind: 'platform-accepted', platformMessageId, clientId }`：`platformMessageId` 是平台给这条的编号，`clientId` 是你自己的发送编号，没有就填 `null`。确定没发出抛带 `notSent: true` 的错误（例如还没连上），平台明确拒收抛带 `definitelyRejected: true` 的：两种都算“确定没发出”，渠道改道、计入暂停；别的错误记成结果不明，**永不自动重发**。结果不明以后才知道确定结果的，调 `onLateResult({ status: 'sent', platformMessageId })` 或 `onLateResult({ status: 'failed', code })`。渠道不会把 `sends` 里没有的内容交给它 |
| `sends` | 否 | 能发的内容：`['text', 'image', 'file', 'voice']` 的子集；不给按都能发。发不了的渠道改走别的渠道或改成文字 |
| `maxBytes` | 否 | 每种内容这个平台收得下的最大字节数，例如 `{ file: 30 * 1024 * 1024 }`（键是 `image`、`file`、`voice`）。渠道选路时先看文件多大：超过就改走同范围里收得下的别的渠道，都不行就只发一行位置说明、在工具结果里写明大小和上限。有效上限取这里的声明和渠道自己的读取上限中较小的；不给就按读取上限，平台再拒收就记确定没发出。语音发不了、改按文件发时取 `file` 的上限 |
| `canDeliverNow({ live, lastInputAt, repliesLeft, repliesNeeded, now })` | 否 | 现在能不能主动发给这个人（不是回刚收到的话）；不给就当不能，只回对方的话。`live`：连着、又没报断开；`lastInputAt`：对方最近一条消息的时间（毫秒），没有时为 `null`；`now`：现在（毫秒）；`repliesLeft`、`repliesNeeded`：按条限回复次数的平台用（官方 QQ），别的平台不用管 |
| `holdsUntilNextMessage` | 否 | `true`：现在发不了的内容可以留到对方下一条消息之后再发 |
| `paceMs(part, random)` | 否 | 这一片发出前至少等多久（毫秒）。`part` 有 `partIndex`（这一批里第几片，从 0 起）、`text`（文字，或图片、文件的本机路径）、`kind`（文字片没有；`image`、`file`、`voice`）。第一片等这么久，不扣已经过去的时间；之后的从上一片发出时算。渠道在发送前的最后核对之前等：等的时候回复被撤回就不发；进程这时退出，这一片重启后照常发。所以别在 `send` 里自己等。`random` 是 [0,1) 的随机数函数 |
| `mergeTextMs`、`mergeImageMs` | 否 | 这个平台自己的合并等待（毫秒，后者是只有图片时）：读消息本身就慢的平台（比如要在手机上翻屏读）等得久一点。用户配了 `mergeWaitSeconds` 或给这个平台配了 `mergeWaitPlatforms` 时以用户的为准，都没配才用这里的 |
| `groupList({ credential })` | 否 | 提供它就算**支持群**：返回本人所在的群 `[{ groupId, name }]`（`groupId` 是裸群号，不带 `group:`）。这一版最多一个支持群的平台 |

信封（`onMessage` 的第一个参数）：`{ kind, platform, accountId, conversationId, senderId, messageId, text, images?, groupName? }`。

- 私聊：`kind: 'private'`，`conversationId` 就是本人的 `senderId`。
- 群：`kind: 'group'`，`conversationId` 是 `group:<群号>`，`senderId` 仍是本人（群里别人的话不要交），要带 `groupName`（还不知道群名时不带，
  渠道答 `retry`，稍后重送）。
- `accountId`、`senderId` 要和配对时的一样；`images` 是 `[{ mediaType, data }]`（base64）；只有图片时 `text` 可以是空串。

回复锚点（第二个参数）是一个字段都是字符串的对象，原样存下、发送时交回 `send`，可以放平台回复时要的任何东西；带 `messageId`
字段时要和信封的 `messageId` 一致。

最小的例子：一个本机演示平台，消息从 `receive()` 进来，发出去的打印出来。

```js
// demo-platform.js
export function createDemoPlatform() {
    let deliver = null
    let count = 0
    return {
        sends: ['text'],
        canDeliverNow: ({ live }) => live !== false,
        // 不扫码也不要验证码：直接认定本人。真实平台在这里调 onQr 或 getVerifyCode。
        async pair() {
            return [{ platform: 'demo', accountId: 'demo-bot', senderId: 'me', credential: { token: 'demo' } }]
        },
        listen({ onMessage, onReady, signal }) {
            return new Promise((resolve) => {
                deliver = onMessage
                onReady()
                signal.addEventListener('abort', () => {
                    deliver = null
                    resolve()
                }, { once: true })
            })
        },
        async send({ peerId, text }) {
            if (deliver === null) throw Object.assign(new Error('not connected'), { code: 'NO_CONNECTION', notSent: true })
            console.log(`→ ${peerId}: ${text}`)
            count += 1
            return { kind: 'platform-accepted', platformMessageId: `out-${count}`, clientId: null }
        },
        // 演示用：模拟本人发来一句话；返回渠道的处理结果 { status }。
        async receive(text) {
            count += 1
            const messageId = `in-${count}`
            return deliver({ kind: 'private', platform: 'demo', accountId: 'demo-bot', conversationId: 'me', senderId: 'me', messageId, text }, { messageId })
        },
    }
}

// index.js：一个 DSH 插件，把它登记进渠道
import { createDemoPlatform } from './demo-platform.js'

export const name = 'demo-platform'
export const inject = ['assistantChannels']

export function apply(ctx) {
    ctx.effect(() => ctx.assistantChannels.registerPlatform({ id: 'demo', label: '演示', platform: createDemoPlatform() }), 'demo platform')
}
```

装上以后设置页多一张“演示”的连接卡，点“连接”就配对好了。

## 存储与运行

- 存储域 `galatea_channels`（绑定、收件、发件、中枢每一轮的发送状态）；凭据存在 DSH 的凭据里，域名 `galatea-channels`。
- 拼图缓存放在 DSH home 下的 `galatea-channels/composites`。同一个 DSH home 只能有一个 Host 跑渠道（进程租约），第二个会启动失败，免得同一条消息回两遍。
- QQ 小号（`qq-account`）私聊与群的多图按顺序逐张发送原图，每张前附编号，有说明时一并附上。微信（`weixin`）与 QQ 官方机器人（`qq`）保持拼图。
- 设置页调用的路由挂在 `/api/galatea-channels/` 下，只认 DSH 的主人。
- 装了语音合成服务（`ttsSay`）时，渠道注册一个“发到聊天”的去向：能发语音的平台（官方 QQ）发语音条，别的发音频文件。

## 测试

在本目录先装依赖，再在仓库根目录跑：

```bash
pnpm install --prod --config.auto-install-peers=false   # 对等依赖由 DSH 和框架提供，不用装
node test-support/run-tests.mjs message-channels
```

第三方来源与许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
