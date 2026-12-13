# @loveandbeepbrother/dsh-galatea-cli

Galatea 的 CLI 执行方：经命令行的编码代理跑 DSH 会话，现已支持 Google 的 agy（Antigravity CLI）。会话在模型菜单里选 agy 对应条目后，每一轮起一个 agy 进程跑完再退出；DSH 照常记会话日志，框架的上下文、记忆、工具、程序核对和回复去向都照常起作用。

需要先装框架 [`@loveandbeepbrother/dsh-galatea`](../framework/)。安装见[仓库说明](../README.md)。

## 先准备

- **一份 DSH 专用的 agy。** agy 会自动更新，换了版本后事件格式和钩子行为都可能变化。把它复制一份放到 DSH 专用目录，路径写进 `drivers.agy.path`；启动进程时执行方会强制注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`。执行方启动前会核对它的版本，不在 `drivers.agy.versions` 名单里就不跑（验证失败约 5 分钟后重查），每一轮写明原因。默认名单仍是 `['1.5.8']`；使用更新版本（例如 `1.5.21`，账号模式默认模型表来自该版本）时，请把核对过的版本号写进 `drivers.agy.versions`。自己日常用的那份可写进 `drivers.agy.watch`：每天看一次变没变，变了只报 `cli/agy-update-available`，不替换。
- **选择鉴权方式（`drivers.agy.auth`）：**
  - **`api-key`（默认）：** 把 Gemini API key 放在 DSH 凭据里（默认位置 `llm-pi-ai/google`，可用 `drivers.agy.credential` 改）。key 只留在 DSH 进程里：agy 拿到的是占位 key，模型请求经 DSH 本机转发端点发出并由转发换上真 key。
  - **`account`（个人登录）：** 复用本机操作系统钥匙串里 agy 已有的个人登录态，模型请求由 agy 直接发出，不挂本机模型转发端点，也不会向 agy 注入 API key、Base URL 或 `modelProvider`。**个人登录不是复制 `~/.gemini`**：每个会话仍在 `<dataRoot>/galatea-cli/sessions/` 下使用独立的 `HOME/USERPROFILE`，不会复制或链接你自己的个人配置、规则、历史和 MCP（可共享宿主 Git 全局配置）。切换 `auth` 模式时，会话会重新建立绑定，两种模式的额度记录分开存放。
- **DSH 跑在 Electron 里时，写 `node`。** agy 的钩子是一条由 node 执行本包 `hook.mjs` 的命令。Electron 主程序跑不了它，需要填写独立的 node 可执行文件路径；路径含空格时执行方会自动换成 Windows 短路径。

`api-key` 模式最小配置示例：

```yaml
- id: cli-executor
  config:
    node: C:/Tools/node/node.exe
    drivers:
      agy:
        auth: api-key
        path: C:/Tools/dsh-agy/1.5.8/agy.exe
        versions: ['1.5.8']
        watch: C:/Tools/antigravity/bin/agy.exe
```

`account` 模式最小配置示例：

```yaml
- id: cli-executor
  config:
    node: C:/Tools/node/node.exe
    drivers:
      agy:
        auth: account
        path: C:/Tools/dsh-agy/1.5.21/agy.exe
        versions: ['1.5.21']
        watch: C:/Tools/antigravity/bin/agy.exe
```

## 工作方式

- **一轮一个进程与续接。** 消息从标准输入交给 agy，事件流逐行读回。每个 DSH 会话记录 agy 的对话编号，下一轮带上它续接，只交它没见过的新消息；如果 agy 找不到旧对话而悄悄开了新对话，执行方读到第一条事件比对编号后立即停掉，把历史从头交接给新对话（同一次请求只重来一次）。两次工具调用之间写下的每段文字各成一个文字块；哪段是最终回复由框架核心定稿，执行方在成功收尾时按需追加桌面显示段。进程退出即本轮结束，后台命令不跨轮。
- **会话隔离目录。** 每个会话在 `<dataRoot>/galatea-cli/sessions/<会话标识及哈希>/home` 下拥有独立用户目录。每轮起进程前重写 agy 的 settings、hooks、MCP 和 Skill 配置，清理指定的旧 `AGENTS.md`/`GEMINI.md`；钩子和 MCP 的令牌只在这一轮有效。
- **开头上下文与转发。**
  - **`api-key` 模式：** 人格、长期认知、常驻记忆、记忆目录等开头上下文由本机转发接在每次模型请求的系统提示末尾，始终是最新版本；执行方说明由框架的 `executorGuidance` 生成。转发只放行认得出的请求，路径、方法或系统提示形状不对时回 400、不外发并报 `cli/forward-unrecognized`；标题、压缩这类辅助请求用单独令牌识别，不接开头上下文。
  - **`account` 模式：** 不经过本机转发，首轮将开头上下文随输入送出，续接轮仅附带发生变化的段说明。
- **双向额度池回退与低额度提醒（仅 `account` 模式）。**
  - Gemini 模型和 Claude/GPT 模型各占一个独立额度池。Gemini 硬额度耗尽时自动切到 `fallbackModel`（默认 `claude-opus-5-5`），Claude/GPT 池耗尽时反向切到 `claudeFallbackModel`（默认 `gemini-4-neon`）；把对应配置设为空字符串即可关闭该方向回退，目标模型必须属于另一池。
  - 回退状态按池共享在内存中，单次执行最多跨池重试一次（已有对话则续接不重复发原输入，尚未建对话则重带输入）。已知重置时间时等到重置后 30 秒，否则等待 `fallbackCooldownMinutes`（默认 30 分钟），到期只放一个请求试探原池。
  - **单池耗尽不锁整个执行方**，只有两个池都耗尽才关闭全局额度闸门。登录或钥匙串超时、TLS/网络异常、已知模型暂时无法识别、短暂限流与服务容量不足均不按账号永久失效或硬额度耗尽处理，仅明确登录失效才关闭账号闸门。
  - 每次成功或额度报错后顺带运行一次 `agy -p /quota`（最小间隔 `quotaCheckMinutes` 默认 10 分钟，单次超时 30 秒）。任一池的 5 小时或周窗口剩余量 `<= quotaAlertRemainingPct`（默认 `5`，设 `-1` 关闭）时向中枢提醒，按池、窗口和重置时间去重；提醒本身不触发切池。
- **额度与账号恢复探测。** 闸门关闭时这一轮直接以 `USAGE_LIMIT` 或 `ACCOUNT_UNAVAILABLE` 结束、不交给 DSH 重试，输入留在会话里。`api-key` 模式每 `probeMinutes`（默认 15 分钟）由转发直连上游发一次最小请求探活；`account` 模式下登录故障用 `agy models` 探测、额度故障用 `/quota` 探测。账号不可用期间若收到新的真实用户输入且距上次探测满 60 秒，框架额度闸门会自动安排一次立即探测。恢复后按中枢优先、一次一个地唤醒积压会话。
- **图片输入。** CLI 会话支持接收图片。执行方把统一附件库中本会话可读的只读文件路径写进提示，由 agy 调用 `read_file` 看图，不直接发送图片字节；读权限仅放行这些附件文件，后续轮次与换新对话交接历史都会保留路径，找不到可读文件时记录异常并提示模型告知用户。
- **轮中插话。** 活跃、非隐藏、非压缩轮通过主执行的 `PreInvocation` 或 `Stop` 钩子把新消息交给模型（单次总预算 9000 字符），收到钩子确认回执后下一轮跳过已交消息。带图、压缩命令或超长内容留到下一轮；进入后台静等空档时插话等后台回调再交，回执会如实说明。
- **用户 Skill 与统一 MCP。** 配了 `skillsDir` 后，执行方扫描其中含可读 `SKILL.md` 的实际目录（排除隐藏目录与同步目录），按会话策略 `sessionPolicy.skills` 过滤后把路径写入 `<home>/.gemini/config/skills.json`（不复制文件；策略未指定时全加载，空数组时不加载）。MCP 会合并框架统一分发的 `sessionMcpServers` 与本插件 `mcpServers`（本地同名优先，支持 URL/headers 与 command/args/env/cwd，保留框架 `dsh` 命名空间）；辅助请求不挂会话 MCP。
- **程序核对。** agy 的钩子经本机端点翻成框架核心的 `core.hooks` 五个时机（`turnStart`、`toolBefore`、`toolAfter`、`turnEnd`、`turnSettled`）。子智能体里的工具调用同样过 `toolBefore`；未登记的工具一律拒绝并报 `cli/unknown-tool`。模型拿令牌直连 MCP 端点时端点自己也会过一遍 `toolBefore`；钩子端点无响应时工具调用一律拒绝。
- **进程槽、内存与停滞续跑。**
  - 共享进程槽最多同时跑 `maxProcesses`（默认 6）个进程；中枢（`hub`）的主对话轮不占共享进程槽、不排在 team/worker 后面，仍受内存余量闸保护（辅助请求不享受此豁免）。排队状态可查，等待超过 `slotAlertMinutes`（默认 30 分钟，0 关闭）会报告异常。
  - 起进程前检查系统内存余量（Windows 查提交量余量 `minCommitMB` 默认 1536 MB，其他系统查可用物理内存）；Windows 上每个进程树放进作业对象，提交内存上限取会话策略 `memoryLimitMB`（优先）或 `memoryMB`（默认 2048 MB）。
  - 进展判据为 stdout 输出、钩子活动、对话文件和后台任务日志的更新时间（stderr 本身不算进展）。连续 `idleMinutes`（默认 30 分钟）无进展或达到墙钟上限 `turnMinutes`（默认 480 分钟）时结束进程。对 `hub`、`team`、`worker` 会话，超时后等待会话空闲按原回复去向自动续跑；连续超时达到 `maxTimeoutResumes`（默认 3 次，第 1、2 次自动续跑，第 3 次熔断）后停止续跑并报告，成功后计数清零。
  - 网络中断、短暂限流与服务端错误走普通指数退避重试（`retry`，默认最多 40 次、30 秒起、最长间隔 10 分钟），与额度恢复、超时续跑相互独立。
- **上下文线与兜底线。** 提醒线 `context.remindFrom`（默认 500000 token）按会话→项目→角色→默认生效，由会话自己决定调框架交接换新对话；DSH 不替 CLI 会话主动压缩，`/compact` 不交给 agy。CLI 自己管理压缩，不提供 `fallbackThreshold` 设置/清除能力：若会话、项目或角色显式配置了正数兜底线或清除需求，框架会按能力缺失报告并去重，不代表框架控制了 CLI 压缩。
- **重启打断。** 上次重启时正在跑的一轮，启动后补报 `turn-failed`，并给该会话附一条提示让它先核对进度。

## 回复定稿与文字段身份

一轮回复由框架核心定稿并记录在核心存储域里；CLI 执行方把 agy 写下的原文交给 DSH，不自行换稿或补草稿。每段模型文字到达时分配 `tag` 并记录段身份；Stop 核对拦下时对应段标为 `draft`，照发标记所在段标为 `sentinel`，流结束后把实际出块的段号、角色和钩子轮交给核心。CLI 声明 `finalDisplay`：成功收尾时若定稿与模型最后一段不同则追加桌面显示段，`withheld` 时显示核心策略中的提示，中止和失败不追加。

轮账本缓存完整输出轨迹（文字、`tag`、段身份、候选钩子轮审核副本及用量）；重放时不再起 agy 进程，直接按缓存重新出块并把候选副本绑定到本次捕获的 DSH 轮，避免重复追加显示段。辅助请求继续使用一次性文字块，不记录段身份。

## 配置

在 profile 的 `cordis.patch.yml` 里给 `cli-executor` 写。

### `drivers.agy`

| 项 | 默认 | 说明 |
|---|---|---|
| `auth` | `'api-key'` | 鉴权方式：`'api-key'`（DSH 凭据 + 本机转发）或 `'account'`（本机钥匙串个人登录，不经转发） |
| `path` | 空 | DSH 专用 agy 副本路径；为空时不运行，每轮写明原因 |
| `versions` | `['1.5.8']` | 允许运行的 agy 版本白名单；不在此名单则拒绝运行 |
| `watch` | 空 | 日常使用的 agy 路径：每天检查一次变化，仅报告不替换 |
| `env` | `{}` | 附加给 agy 子进程的环境变量字典 |
| `models` | `[]` | 自定义模型菜单条目（含 `id`、`name`、`efforts`）；空数组时按 `auth` 模式使用内置默认表（见下） |
| `credential` | `'llm-pi-ai/google'` | `api-key` 模式下 Gemini API key 在 DSH 凭据中的位置 |
| `upstream` | `https://generativelanguage.googleapis.com` | `api-key` 模式下本机转发的目标上游地址 |
| `probeModel` | `'gemini-3.8-flash'` | `api-key` 模式下闸门关闭时探活用的模型 |
| `fallbackModel` | `'claude-opus-5-5'` | `account` 模式下 Gemini 池耗尽时的回退目标模型；空字符串关闭该方向 |
| `claudeFallbackModel` | `'gemini-4-neon'` | `account` 模式下 Claude/GPT 池耗尽时的回退目标模型；空字符串关闭该方向 |
| `fallbackCooldownMinutes` | `30` | `account` 模式下未知重置时间时单池回退冷却分钟数（最小 1） |
| `quotaAlertRemainingPct` | `5` | `account` 模式下低额度告警剩余百分比阈值（`-1` 至 `100`，`-1` 关闭） |
| `quotaCheckMinutes` | `10` | `account` 模式下执行 `/quota` 检查的最小间隔分钟数（最小 1） |

内置默认模型表：

- `api-key` 模式：`gemini-4-argon`、`gemini-3.8-flash`、`gemini-3.7-flash`、`gemini-3.6-flash`、`gemini-3.1-pro`
- `account` 模式：`gemini-4-neon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`claude-opus-5-5`、`claude-sonnet-5-5`

自定义条目 `efforts` 默认 `['low', 'medium', 'high']`；默认表中 Neon、Hydrogen 额外支持 `xhigh`，3.1 Pro 支持 `low`/`high`。推理强度不在此处配置：执行方每轮取框架核心的 `core.effort`，匹配最接近的可用档位（同距离取高档）拼进模型名。

### 顶层项

| 项 | 默认 | 说明 |
|---|---|---|
| `node` | 空 | 跑钩子命令的 node 可执行文件路径；DSH 跑在 Electron 里时必须指定 |
| `dataRoot` | 空（取 `DSH_HOME`，再否则 `~/.dsh`） | 会话隔离目录根路径 |
| `defaultCwd` | 空（用户目录） | 会话没有工作目录时使用的默认工作目录 |
| `skillsDir` | 空 | 用户级 skill 目录，按 `sessionPolicy.skills` 过滤后写入 `<home>/.gemini/config/skills.json`；空则不加载 |
| `mcpServers` | `{}` | 本插件附加的 MCP 服务器定义（与框架 `sessionMcpServers` 合并，本插件同名优先） |
| `maxProcesses` | `6` | 共享进程槽最大并发进程数（中枢主对话轮不占此槽） |
| `slotAlertMinutes` | `30` | 等待进程槽超时告警分钟数（`0` 关闭） |
| `minCommitMB` | `1536` | 起进程前要求的最小内存余量（MB；Windows 查提交量余量，其他系统查可用物理内存） |
| `memoryMB` | `2048` | Windows 作业对象单轮进程树提交内存上限（MB；会话策略 `memoryLimitMB` 优先） |
| `idleMinutes` | `30` | 无进展判定超时分钟数 |
| `turnMinutes` | `480` | 单轮墙钟最长运行分钟数 |
| `maxTimeoutResumes` | `3` | `hub`/`team`/`worker` 连续超时自动续跑熔断次数（第 1、2 次自动续跑，第 3 次熔断） |
| `contextWindow` | `1000000` | 报给 DSH 的上下文窗口大小 |
| `handoffChars` | `0` | 从头交接时最多携带的历史字数（`0` 使用框架默认值 24000） |
| `retry` | `{ maxRetries: 40, initialSeconds: 30, maxMinutes: 10 }` | 断网、短暂限流、服务端错误时的指数退避重试参数 |
| `probeMinutes` | `15` | 闸门关闭时定期探测恢复的间隔分钟数 |

## 不支持的

- 立即压缩（`/compact`）与 DSH 侧的兜底压缩；
- 后台命令跨轮继续执行。
