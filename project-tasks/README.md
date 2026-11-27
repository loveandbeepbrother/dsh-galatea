# Galatea 项目任务

`@loveandbeepbrother/dsh-galatea-project-tasks`：中枢把要花时间的活派给 DSH 项目。插件在项目下新建一个任务会话，项目里的助手在项目目录里
亲自推进；这一轮结束时，核心定稿的最后一个文字块作为执行报告交回中枢，中枢按交付要求验收：接受、返修或取消，再简要告诉用户。

需要先装框架 `@loveandbeepbrother/dsh-galatea`，并定好中枢（在一个会话里输入 `/hub`）。

## 怎么用

一般不用你直接调工具，跟中枢说就行，例如“把第三章按新大纲改一遍，交一份改动说明”。中枢会：

1. 用 `assistant_project_list` 看各项目的概述，挑出要派给的项目（目录还没注册成项目时，先用 `assistant_project_create` 注册）。
2. 用 `assistant_task_dispatch` 派出：写清要求和交付要求。插件在项目下建一个「任务·<标题>」会话，把任务交给它。
3. 任务会话做完一轮，报告以“【项目任务回报】”转交回中枢。中枢验收后用 `assistant_task_review` 接受、返修（同一个任务会话接着做下一轮）或取消；
   已接受的任务也能返修；若会话已归档，会先取消归档，再发出下一轮。一轮还在做时用返修改要求，会中止正在做的那一轮。
4. 验收过的产出（文档、报告等），中枢用 `present` 交给你。

任务会话收到的说明里写着：在这个会话里亲自完成（机械性的批量工作可以交给子代理或别的工具）；做完把进度和下一步记进本项目的便签本（装了便签服务时）、在项目的 git 仓库提交；
用户不在这个会话里，不提问，需要用户决定的事写进报告。

## 回报与完成状态

核心定稿本轮最后一个文字块，作为执行报告。
前面的文字块不会拼进报告。
一个文字块中即使有多个自然段，也会整块保留。
请把报告完整写在最后一段，不要写“见上”。
过程里的发现如果报告要用，也要在最后一段重述。交回时写明自己开过、还没收的工作树。

接受或取消后，插件自动归档任务会话，任务记录仍可查询。会话还有活动、没了结的等待或没进模型的输入时暂不归档；冷会话存在但读不出收件箱时，也暂不归档。`assistant_task_review` 的 `archive` 返回归档结果和原因。
一轮结束后会再试；因活动或待处理输入暂缓的，也会延迟复查，末次仍未归档就按任务轮次提醒中枢。同一轮的重复提醒会合并。启动核对也会补扫未归档的已接受、已取消任务，登记表重新就绪后会接着扫描。

核心回复类别为 `reply` 且结束原因为 `completed` 时，任务进入“做完、等中枢验收”。
中枢检查交付要求后接受、返修或取消。
`completed` 但没有可用报告（例如回复被扣下、只写了静默/等待标记、报告记录不可用）时，任务仍是一轮已跑完，但不算交出报告。
这种情况会明确通知“跑完了，但没交出报告”，并报告具体原因。
群进度也不说“做完了”。
中枢按没交报告处理并查看详情，不会自动重跑这一轮。
`withheld` 会把核心给出的说明交给中枢，并报告 `project-tasks/report-withheld`。
回复记录不可用会报告 `project-tasks/report-unavailable`。
结束原因不是 `completed` 时，按没有正常结束通知。
其中 `max-tokens` 仍算没有正常结束，正文仍随回报保留供中枢查看。
异常结束和没交报告都不会自动重跑本轮。

装了本包以后，中枢、项目里的会话开头上下文里各多一段说明（中枢：怎么派、怎么验收、验收过的产出怎么交；项目会话：收到任务时就是执行者）；
后台思考醒来时的事实段里多一行“可以用 assistant_project_list、assistant_task_status 看各项目和任务”。没装后台思考时这一行不交，也不报错。

装了消息渠道包、项目会话接着一个群时，任务的开始、做完、验收这些进度会各发一句固定的话到那个群，完整回报仍交给中枢。

## 工具

| 工具 | 算读还是写 | 谁能用 | 做什么 |
| --- | --- | --- | --- |
| `assistant_project_list` | 读 | 所有会话、外部调用方 | 列出已注册的项目：目录、概述开头、便签本名 `notesBook`（无便签服务时为 `null`）、会话、各状态的任务数 |
| `assistant_task_status` | 读 | 所有会话、外部调用方 | 带 taskId 读一个任务的全部：要求、交付要求、每一轮的报告和验收；不带就列出任务，可按项目（workspaceId）、状态（state）筛 |
| `assistant_project_create` | 写 | 只有中枢 | 把本机目录注册成项目，并保证它有一个长期的「<项目名>·项目会话」 |
| `assistant_task_dispatch` | 写 | 只有中枢 | 派任务；同一次工具调用重试不会派两次 |
| `assistant_task_review` | 写 | 只有中枢 | 验收：`accept`、`revise`（带意见）、`cancel` |

子代理不能派发、验收任务。任务状态：`running`（在做）、`reported`（这一轮做完、等验收）、`accepted`、`canceled`。

## 配置

在 profile 的 `cordis.patch.yml` 里按条目 id `project-tasks-framework` 写 `config`。

| 项 | 默认 | 说明 |
| --- | --- | --- |
| `overviewFiles` | `['项目概述.md']` | 项目概述文件名，按顺序取第一个存在的，项目列表里给中枢看 |
| `overviewChars` | 1500 | 项目列表里每份概述的字数上限 |
| `reportChars` | 6000 | 回报里执行报告的字数上限，超过的让中枢用 `assistant_task_status` 读全文 |
| `defaultModel` | 空串 | 可选的模型菜单项 `<provider>/<model>`，如 `agent-sdk/opus`；项目没设 `project-tasks.model` 时用它；两项都没配就不替新任务和新项目会话选模型，由核心新会话默认或上游默认决定 |
| `reconcileDelayMs` | 15000 | Host 启动后多久核对没做完的任务（补发没送出的委派、补收重启期间结束的一轮、补交没送达的回报） |
| `redirectWaitMs` | 60000 | 改要求后等被中止的那一轮结束的最长时间，到时直接发出新要求 |
| `quotaRetryMs` | 300000 | 任务会话的执行方额度用完时，委派先不发，隔多久再看一次 |
| `workerMemoryMB` | 3072 | 项目里的会话（项目会话和任务会话）整棵进程树的提交内存上限（MB，登记在核心的收窄策略里，Agent SDK 和 CLI 执行方在 Windows 上生效），到线只结束这个会话的进程；0 是不设 |
| `workerEnv` | 四个数学库线程数变量都是 `1` | 项目里的会话的进程环境变量，它开的命令行和程序都继承 |
| `projectCognitionDir` | 空 | 各项目的认知文件所在的目录：每个项目一份「<项目名>.md」，几个项目共用的认识另写一份、各项目那份指过去，同目录的 README.md 写怎么维护。项目会话所属的项目在这里有那份文件时，开头段落写一句指向它（任务会话不带）；空就不写 |

例如让任务会话跑在 Agent SDK 执行方上：

```yaml
- id: project-tasks-framework
  config:
    defaultModel: agent-sdk/opus
```

升级旧配置时删除 `provider`、`models`；需要插件默认模型时，把裸模型名的 `defaultModel` 改成完整菜单项。旧字段或格式错误的非空默认值会在启动时明确报迁移错误；`defaultModel` 可以省略或留空。

### 项目默认与派活选模型

中枢用 `assistant_settings({ action: 'set', scope: 'project', id: '<项目编号>', name: 'project-tasks.model', value: 'openai-codex/<菜单里的模型编号>' })` 设置项目默认；该项只允许项目级，清除后回到插件的 `defaultModel`。

`assistant_task_dispatch.model` 可以写模型菜单里的任一项 `<provider>/<model>`。不写就按项目设置、插件默认逐级取；两项都没配时任务记录 `model: null`，不替会话选模型，由核心新会话默认或上游默认决定。存在项目或插件默认且偏离它时必须写 `modelReason`；两项都没配时，显式选模型无需理由。理由随任务记录保存。菜单以 DSH 的 `sessionController.modelCatalog()` 为准；不在菜单里的项会被拒并附截短的可选项列表。推理强度仍按选中模型支持的档位取。

新建长期项目会话也用项目默认，两项都没配时不替它选模型。设置或清除项目默认后，已经开着的长期项目会话只登记 `core.model.next`，下一次新对话时换上并清除；同一执行方也不在会话中途换。清除后没有插件默认时，不登记待换。已经派出的任务保持原模型，历史任务记录中的 `{provider, model, reason}` 或 `null` 原样读取。

## 接在框架上的几处

- 委派经框架核心的 `core.deliver` 放进任务会话（说话人是本插件，回复不往外发）；回报经它放进中枢，回复照中枢的规则由出口发（休息时段里攒着）。
  放不进中枢时报 `project-tasks/notice-undelivered`，重启核对时再交。
- 任务会话、项目会话建好就在核心里登记成 `worker`。
- 额度按任务会话的执行方问核心（`core.quota.state`）：用完了委派先留着，恢复后自动发出。
- 进度发到项目接的群经 `core.exits.notify`；没发出由核心报。
- 存储域 `galatea_project_tasks`。对外提供只读的 `assistantProjectTasks.running()`：在跑的任务和任务会话最后活动的时间，给监视类插件用。

## 依赖

注入 `agents`、`sessionQuery`、`storageDomain`、`tools`、`core`；运行时取 DSH 的 `workspaceRegistry`、`workspaceController`、`sessionController`
（建项目、建会话、命名、列会话）。可选：框架的后台思考（`reflection`）。
