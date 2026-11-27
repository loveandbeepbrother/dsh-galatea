# @loveandbeepbrother/dsh-galatea-cli

Galatea 的 CLI 执行方：经命令行的编码代理跑 DSH 会话，现在支持 Google 的 agy（Antigravity CLI）。会话在模型菜单里选 “Gemini 3.8 Flash（agy）” 这类条目以后，每一轮起一个 agy 进程跑完再退出；DSH 照常记会话日志，框架的上下文、记忆、工具、程序核对和回复去向都照常起作用。

需要先装框架 [`@loveandbeepbrother/dsh-galatea`](../framework/)。安装见[仓库说明](../README.md)。

## 先准备

- **一份 DSH 专用的 agy。** agy 会自动更新，换了版本以后事件格式、钩子的行为都可能变。所以把它复制一份放到 DSH 专用的目录，把这份的路径写进 `drivers.agy.path`。执行方启动时核对它的版本，不在 `drivers.agy.versions` 里就不跑，每一轮写明原因。你自己日常用的那份可以写进 `drivers.agy.watch`：执行方每天看一次它变没变，变了只报一条 `cli/agy-update-available`，不换。换版本之前先跑一遍核对。
- **Gemini API key，放在 DSH 的凭据里**（默认位置 `llm-pi-ai/google`，可以用 `drivers.agy.credential` 改）。key 只在 DSH 进程里：agy 拿到的是一个占位 key，模型请求经 DSH 本机的转发发出，转发在那里换上真 key。不要用 agy 的个人登录：执行方给每个会话一个自己的用户目录，不读你自己的 `~/.gemini`。
- **DSH 跑在 Electron 里时，写 `node`。** agy 的钩子是一条命令，由 node 跑本包的 `hook.mjs`。Electron 的程序跑不了它，所以要写一个 node 程序的路径。路径里不能有空格；有空格时执行方先换成 Windows 的短路径。

```yaml
- id: cli-executor
  config:
    node: C:/Tools/node/node.exe
    drivers:
      agy:
        path: C:/Tools/dsh-agy/1.5.8/agy.exe
        versions: ['1.5.8']
        watch: C:/Tools/antigravity/bin/agy.exe
```

## 工作方式

- **一轮一个进程。** 消息从标准输入交给 agy，事件流一行一行读回来。两次工具调用之间写下的每段文字各成一个文字块；哪段是最终回复由框架核心定稿，执行方在成功收尾时可另追加桌面显示段。进程退出时这一轮就结束了，所以转到后台的命令不跨轮。
- **续接。** 每个 DSH 会话记着 agy 的对话编号，下一轮带上它续接，只交 agy 没见过的消息。agy 找不到要续接的对话时不会报错，而是悄悄开一段新的；执行方读到第一条事件就比对编号，对不上就当场停掉，把历史从头交接给一段新对话（同一次请求里只重来一次）。
- **会话目录。** 每个会话在 `<dataRoot>/galatea-cli/sessions/` 下有一个自己的用户目录，agy 的设置、钩子配置、MCP 配置都写在那里，每次起进程前整份重写。钩子和 MCP 的令牌只在这一轮有效。
- **开头上下文由转发接。** 人格、长期认知、常驻记忆、记忆目录这些，由转发接在每次模型请求的系统提示末尾，每次都是最新版本；执行方说明由框架的 `executorGuidance` 按 CLI 参数生成。不写进 agy 的规则文件：规则文件有总预算，超了 agy 会把最大的那份换成一个路径，人格会最先丢掉。转发只接认得出的请求。路径、方法、系统提示的形状不对时回 400，请求不往外发，报 `cli/forward-unrecognized`，这一轮按版本问题失败。标题、压缩这类辅助请求用单独登记的令牌，转发不接开头上下文。
- **程序核对。** agy 的钩子经本机端点交回 DSH，翻成框架核心的 `core.hooks`：工具调用前（guards 等）、工具调用后的提示、一轮开始、一轮结束前的核对、一轮结束后的记录，五个时机都接。子智能体里的工具调用也过 `toolBefore`；对照表里没有的工具一律拒，报 `cli/unknown-tool`。模型拿工具令牌直接请求 MCP 端点时，端点自己再过一遍 `toolBefore`。钩子端点没响应时，工具调用一律拒绝，别的照常。
- **框架的工具**（记忆、经历、便签、文档、发消息、定时提醒、交接等）经本机的 MCP 端点交给 agy，权限照框架的声明由 DSH 检查。
- **上下文大了：** 由会话自己决定换新对话（框架的交接）。提醒线 `context.remindFrom` 默认 500000 token，可按会话、项目覆盖，再继承角色和默认；框架下一次轮末按新线提醒，`remindStep` 不变。DSH 不替这些会话压缩，`/压缩` 不交给 agy，直接回一句说明。
- **兜底线不生效：** CLI 自己管压缩，不提供 `fallbackThreshold` 能力。`context.fallbackCompactAt` 默认 680000 token，按会话→项目→角色 `fallbackCompactAtRoles`→默认解析；覆盖值只收安全正整数。会话、项目或角色显式正数需求均会按缺 set 能力报告“执行方 cli 未提供兜底线设置能力，<source> 级兜底线未生效；压缩由执行方自身策略决定”。这个规则看实际能力，不看 CLI 名称；纯正数默认不新增逐会话告警。
- profile 兜底零值需要 clear；CLI 缺 clear 时报告“零值恢复未落实，旧线可能还在”。持续缺同一操作去重；需求消失、能力恢复或模块停止维护会关闭对应 finding，不代表阈值已清除。设置工具的 effect 同样写明能力边界，角色解析结果不代表框架控制了 CLI 压缩。
- **额度用完或 key 不能用：** 从转发记下的上游状态认出，关上额度闸门，不让 DSH 重试。这段时间的输入都留在 DSH。闸门关着时转发直接回 429，不起进程。每 `probeMinutes` 分钟由转发直接向上游发一次最小请求，通了就打开，按中枢优先、一次一个地唤醒有积压的会话。
- **进程和内存：** 同时跑的进程最多 `maxProcesses` 个；系统的提交量余量（提交上限减已提交）不到 `minCommitMB` 时等，可用物理内存不卡（紧时系统会换页，提交量满了进程才真起不来）；Windows 上每个进程树放进一个作业对象，提交内存上限 `memoryMB`（会话的收窄策略给了 `memoryLimitMB` 时用它）。停止能打断等待。
- **重启打断：** 上次重启时正在跑的一轮，启动后补报一条 `turn-failed`，并给那个会话附一条提示，让它先核对做到了哪一步。

## 回复定稿与文字段身份

一轮回复由框架核心定稿，并记在核心自己的存储域里；CLI 执行方把 agy 写下的原文交给 DSH，不自行换稿或补草稿。
每段模型文字到达时，适配器生成一个 `tag`，`mapText` 只记录身份并原样返回文字。
Stop 核对拦下时，`mapText` 已记录的对应段标为 `draft`；照发标记所在段标为 `sentinel`。
流结束后，适配器把实际出块的段号、角色和钩子轮通过 `segments` 交给核心。
CLI 声明 `finalDisplay`：成功收尾时按核心选中的定稿追加桌面显示段；中止和失败不追加。
定稿与模型最后一段相同时不追加；`withheld` 时显示核心策略中的 withheld notice。

轮账本缓存完整输出轨迹，包括每段文字与 `tag`、段身份、候选钩子轮的审核记录副本及用量。
重放时不再启动 agy；执行方按缓存文字重新出块，并把候选副本按这次捕获的 DSH 轮重新绑定。
流外壳按本次请求实际出块顺序重交段身份；缓存已有的显示段不会重复追加。
没有正在进行的 DSH 轮时，钩子轮会明确放弃绑定，执行方仍可完成模型请求。
显示段只表达核心定稿，不会替换会话日志中的模型原文。
核心依据实际交出的段号保存身份，执行方不猜测文本相等的块对应哪个回复。
重放绑定有记录副本时使用副本；原钩子轮收尾后被回收，也不影响这次定稿。
重放没有捕获到 DSH 开轮时，不重新绑定候选，也不写入核心段身份。
辅助请求（标题、压缩）继续使用一次性文字块，不记录段身份。

## 配置

在 profile 里给 `cli-executor` 写。

| 项 | 默认 | 说明 |
|---|---|---|
| `drivers.agy.path` | 空 | DSH 用的 agy（钉住版本的副本）；空就不跑，每轮写明原因 |
| `drivers.agy.versions` | `['1.5.8']` | 核对过的版本 |
| `drivers.agy.watch` | 空 | 自己日常用的那份 agy：每天看一次，变了只报 |
| `drivers.agy.models` | 见源码 | 模型菜单的条目：编号不带档位，`efforts` 是这个模型支持的档位 |
| `drivers.agy.credential` | `llm-pi-ai/google` | Gemini API key 在 DSH 凭据里的位置 |
| `drivers.agy.upstream` | Google 的 API 地址 | 转发把模型请求发到哪里 |
| `drivers.agy.probeModel` | `gemini-3.8-flash` | 闸门关着时查恢复用的模型 |
| `node` | 空 | 跑钩子命令的 node 程序；DSH 跑在 Electron 里时必须写 |
| `dataRoot` | `DSH_HOME`，再没有就是用户目录下的 `.dsh` | 会话目录放在哪 |
| `defaultCwd` | 用户目录 | 会话没有工作目录时用哪个 |
| `maxProcesses` / `minCommitMB` / `memoryMB` | 2 / 1536 / 2048 | 进程数、起进程前要的提交量余量（不是 Windows 时按可用物理内存）、一轮的提交内存上限 |
| `turnMinutes` | 120 | 一轮最长多少分钟 |
| `contextWindow` | 1000000 | 报给 DSH 的上下文大小 |
| `handoffChars` | 0 | 从头交接时最多带多少字历史；0 用框架的默认值 |
| `retry` / `probeMinutes` | 见源码 | 断网、短暂限流、服务端出错时的重试；闸门关着时多久查一次恢复 |

推理强度不在这里配：执行方每一轮按会话取框架核心的 `core.effort`，换成这个模型支持的、最接近的一档，拼进 agy 的模型名。

## 不支持的

- 立即压缩、DSH 侧的兜底压缩；
- 轮中插话（`steer`）：一轮里新来的消息等下一轮交；
- 图片直接交给模型：agy 的消息只收文字，图片写成附件的只读路径，由模型自己读；
- 后台命令跨轮。
