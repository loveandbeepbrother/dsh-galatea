# Galatea 派活

可选的独立包，不装就没有。它把一件写清了规格的活交给另一个模型去做，比如写代码、跑命令，或者请它出一份复核意见；做完把结果交回派活的会话。分析和决定留在派活的会话里，结果要核对过再用。

## 工具

- **`assistant_delegate`**：参数是 `model`、`task`、`cwd`，可选 `mode` 和 `route`。调用后马上交回任务号，不等活做完。
  - `model`：配置里的别名，或者直接写 `provider/model`；
  - `task`：要能自己读懂。干活的那一方从空对话开始，所以要写清目标、涉及哪些文件、怎么验收；
  - `cwd`：工作目录，必须是绝对路径；
  - `mode`：`read-only`（默认，只能读）或 `workspace-write`（可以改工作目录里的文件）；
  - `route`：路由名，不写就用配置里的默认路由。
  - 建任务时自动替发起者登记 `delegate-job` 等待，不用另外登记。完成、失败、取消、重启丢失都经核心等待服务交回一次，同一登记者 10 秒内结束的几件会合成一条。中枢派的活交给当时的中枢；普通会话固定交给发起会话。
  - 外部调用方用 `assistant_wait` 的 `next` 取结果、`ack` 确认；未确认的同编号结果可以重取。外部入口要显式授权这个工具，也可使用框架的 `external/wait.mjs` 等待脚本。
- **`assistant_delegate_status`**：给任务号，看一个任务的完整记录，包括保存的结果、`truncated`（记录是否截断）、`totalChars`（原结果的 Unicode 字数）和用量；不给就列出最近 20 个。只能看自己派的，中枢能看全部。带 `jobId` 和 `fullText: true` 时，从子会话日志读取最后一条非空模型文字，不改已保存的摘要。日志缺失或读不出会明确报错。没有子会话的路由（如 `codex-cli`）可返回未截断的记录，记录截断后无法从子会话日志补全文。
- **`assistant_delegate_quota`**：派活前后可查询外部模型套餐的 5 小时和周余量及重置时间。可选 `source` 接受余量源的键名或模型别名，省略时查询全部配置源。工具权限与状态查询相同。
- **`assistant_delegate_cancel`**：取消一个在跑的任务。只能取消自己派的，中枢能取消全部。调用后马上返回；任务随后以“取消了”结束，记录和结果通知照常走，里面写明是谁取消的。

中枢、项目会话、team 角色、外部调用方都能派活和取消；只读登记的外部调用方可查询状态和套餐余量。

框架的 `memoryGuard` 把中枢发起的派活列入第三档。只报模式会列出候选任务号，启用真停后复用取消入口，分别报告已发取消和实际停下的结果。中枢可按任务号重派。派活原有的等待回报照常交回发起者。

## 派活子会话自己跑测试（Windows）

`assistant_test_run({ package, files?, pattern? })` 只给正在跑的原生 `workspace-write` 派活子会话使用。调用方不能报工作树，工具从激活前绑定的任务取 `cwd`。包相对 `versions/v0.3/dsh`，文件是包 `test/` 下的测试文件名数组，过滤原样作为 `--test-name-pattern` 的值。

先配置 `testRun.nodePath`、`testRun.sourcePath`（`DSH_SOURCE`）、`testRun.pythonPath`（`DSH_PYTHON`），三项都必须是绝对路径；默认空，缺项明确回“没配置”。再把 `assistant_test_run` 加进 `native.allowTools`；默认放行清单不变。

工具只起工作树的 `run-tests.mjs`。整包含打包检查及扫描；给文件或过滤时只跑测试，结果标 `targeted: true`。每条测试默认 180 秒超时，测试自身显式设置的超时仍由 Node 处理。工具环境只有 `PATH`、`SystemRoot`、上述两个测试路径、串行参数和工作树 `.tmp-delegate-tests` 临时目录（仓库忽略规则应包含 `.tmp-*/`）。

Windows 上 Node/libuv 的 `src/win/process.c`（`required_vars`）还会在缺项时从父进程补入 `HOMEDRIVE`、`HOMEPATH`、`LOGONSERVER`、`SYSTEMDRIVE`、`USERDOMAIN`、`USERNAME`、`USERPROFILE`、`WINDIR`；工具没有主动传这八项。环境测试严格核对“白名单加这一组”，不允许其它变量。

Host 内所有测试共用一个队列；进程登记进作业以后才放行入口，结束时等整组进程归零。任务取消、超时或系统提交量超过 85% 时结束整组。无法确认退出时立即交回、停止后续测试并报告，重启 Host 才能恢复。交回 `kind`（`passed`、`failed`、`not-run`、`not-started`、`aborted`）、中文结果、入口汇总及最多 200 行失败原文，截断时有 `truncated` 标记；中止另有 `reason`。没有结果行时交回限长 stderr，注明是否截断；结果只认 stdout 最后非空行，并与退出码、信号核对。不保存全文日志。新增结果行、报告器和“没跑到”判定只在工具的 `--job-gate` 调用模式启用；开发会话原来的整包、多包、`--live` 输出和退出码保持原样。

测试代码会以 Host 账号在沙箱外执行。路径核验只约束选中的入口和文件，不限制测试代码本身读文件或起程序；审核要另查测试是否碰真实运行态。

## 写任务的建议

- 一个任务只给一个文件或一个函数，写出目标形状（接口、结构、要改成什么样）。实测有的执行模型接到跨好几个文件的大改动时，改两三处就收尾、报“未完成”，中间没有报错。
- 写明验收办法，结果交回后自己核对；分析和决定留在派活的一方。
- 改文件前先把行尾统一（比如都转成 LF），免得补丁对不上；有的执行模型补丁一对不上就停下。

## 路由

本包分两层：
- **任务层**：管任务号、记录、并发上限、超时和取消、用量、结果交回，以及 Host 重启后标 `lost`；
- **路由层**：管怎么起、派前查什么、用量怎么算、结束后清理什么。

任务层不认识具体路由，新增路由不用改它。内置四条路由：

| 路由 | 说明 |
|---|---|
| `native`（默认） | DSH 原生子代理，不用额外安装 |
| `codex-cli` | 本机的 Codex CLI（`codex exec`），默认关；只接 Codex 自己的模型 |
| `agy-cli` | 本机钉住的 Antigravity CLI（`agy`，个人账号登录态），默认关；独立临时 `home` + `PreToolUse` 钩子隔离读写 |
| `claude-cli` | 本机 Claude Code CLI（`claude -p`，复用订阅登录态），默认关；无落盘、空 MCP、按模式限制工具集 |

模型别名可在配置中附可选 `route` 字段（如 `claude-opus` 绑定 `agy-cli`、`cc-opus` 绑定 `claude-cli`）；调用未显式传 `route` 时采用别名绑定路由，仍不做跨路由自动回退。

一条路由要同时满足三条才能派：已经登记；配置里 `routes.<名字>.enabled` 打开；路由自己说现在能用。调用时可以指定路由，但不会自动换路：指定的路由用不了就直接报错，报错里会提示此刻还有哪些路由能用。

任务层给每个任务一个 `AbortSignal`，超时、`assistant_delegate_cancel` 和启动期间的部署排空都会触发它。启动早拒之后到路由交回，任务层持续订阅排空，并在退订前最后检查 `drain.active`。排空记 `failed`；首条提示未提交时写明“部署前排空中，没开跑；部署完再派”。原生首条提示已经提交的，说明已经开跑后被中止、父子会话的清理结果，并提醒重派之前先看工作树。用户取消照常记 `cancelled`，提交后同样说明清理结果。路由交回后不再订阅排空，也不把 codex-cli 加入部署等待集合。

### 别的插件登记路由、加派前钩子

本包提供服务 `delegate`：
- `registerRoute(route)`：登记一条路由，交回注销函数；
- `addCheck(fn)`：加一个派前钩子，交回注销函数；
- `routes()`：列出已登记的路由，以及各自开没开、能不能用。

```js
export const inject = ['delegate']
export function apply(ctx) {
    ctx.effect(() => ctx.delegate.registerRoute({
        name: 'my-cli',
        available: () => ({ ok: true }),                     // 这台机器上能不能用
        async check({ cwd, mode }, { otherRoutes }) {},      // 派前检查，不通过就抛 Error
        async start({ jobId, prompt, cwd, mode, provider, model, signal, checkStart, warn }) {
            checkStart()                                        // 真正开跑前同步放行；准备阶段有 await 时，放在 await 后
            return { done: runMyCli(prompt, cwd, signal) }   // done：做完 resolve({ text })，失败 reject，signal 中止时 reject
        },
        async usage(record) { return { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, steps: 0 } },
        async cleanup(record) {},                            // 任务结束后清理
    }))
}
```

路由可在 `start` 返回值或抛出的错误上附 `startup: { submitted, sessions, cleanup? }`。`submitted` 表示首条提示已经提交，`sessions` 沿用 `{ child, parent }`；`cleanup` 是 `{ id, status: 'archived' | 'missing' | 'failed', error? }[]`，正常交回后由路由的 `cleanup(record)` 返回。任务层据此区分“未开跑”和“已开跑被中止”，不会从错误文字猜状态。路由启动失败时仍由路由自己清理。

登记以后，还要在配置里打开：`routes: { my-cli: { enabled: true } }`。配置里写了、却没有登记的路由名，启动一分钟后会报出来。

派前钩子 `fn({ who, route, cwd, mode, provider, model })` 不通过就抛 Error，这次派活就不派，也不存记录。按调用方限定能给哪些 `cwd` 这类规矩，放在钩子里做；本包本身不按角色判断。

## codex-cli 路由怎么跑

每个任务起一个 `codex exec --json`：
- 工作目录用 `--cd`，模式交给 Codex 自己的沙箱（`read-only` / `workspace-write`）；
- 不留 Codex 的会话记录（`--ephemeral`），题目经标准输入给，最后一段回复就是结果；
- 用量从 `--json` 的 `turn.completed` 里取：新输入按“总输入减缓存读”算，步数按完成的条目算；
- 取消就结束这个进程树（Windows 上用 taskkill）。

只接 `codexCli.providers` 里的提供方（默认 `openai-codex`），别的模型会直接报错，提示换模型或换路由。没有 DSH 会话，所以记录里没有子会话编号。路由没开时不会去探 Codex CLI。

## native 路由怎么跑

native 用 DSH 上游的子代理服务起一个子会话去做。

父会话不是派活方。上游的子会话继承父会话的工作区，沙箱的可写根就是这个工作区。所以每个任务都新建一个工作区就是 `cwd` 的空会话当父会话：它不跑轮，也不进任何工作区列表。这样可写的只有 `cwd`（外加系统临时目录），和派活方是谁无关。读不受这个限制：DSH 的沙箱只管写。

子会话建好的那一刻（第一轮之前）就设好三样：
- 权限预设：按 `mode` 设成 `read-only` 或 `workspace-write`；
- 审批 `never`：需要批准的操作自动拒绝，不会卡在等人批；
- 工具：全局注册的工具一律挡掉（包括 `assistant_*` 这类框架工具，比如发消息、写记忆），只留配置 `native.allowTools` 里的。

子会话用精简预设 `delegate`（由本包的 `cordis.patch.yml` 插进来），只带命令行、文件读写和搜索、压缩，没有定时任务、目标、技能、子代理、工作流。

子会话的来源是 subagent：经历库不收子代理会话，它也不接手机渠道。

拿到原生 activation 时首条提示已提交，此时立即接管中止信号；等待权限设置的 Promise 也能被中止唤醒。提交后的子会话使用 `workspaceRegistry.archiveSession(id, { stopActivity: true })` 停下并归档，避免 `interrupt` 保留的 inbox 再开轮。中止、完成和任务层收尾共用一次清理，父子会话不重复归档。该 Host 接口完成持久归档并发出停止请求，不等待当前轮退出；归档失败会报告给调用方。原生可写任务在归档后还等本次 activation 确认释放；失败或超时会归还并发额度，但工作树仍占用到 Host 重启。

任务结束（做完、失败、取消、被打断）后，子会话和那个空父会话都归档：不留在会话列表里，也不会再被叫醒。子会话的记录还在，可以拿来分析，`assistant_delegate_status` 也照样能读到结果和用量。

任务记在本包的存储域里，内容有：谁派的、路由、模型、模式、工作目录、状态、结果摘要、截断标记、总字数、用量（新输入、缓存读、输出、步数）。Host 重启时还在跑的任务会标成 `lost`，经等待服务交回，不自动重开。已经保存终态、尚未登记结束的任务会在启动时补交 `ended`，等待服务保持只交一次。

任务记录按 `outputChars` 截摘要；交给等待服务的正文保留完整输出，由等待服务独立按 20000 字上限截断，并附总字数和取全文的调用方法。手动取全文例如：`assistant_delegate_status({ jobId: '<任务号>', fullText: true })`。所有路由的完整结果以核心等待结局为准，状态工具从同一处读取，不依赖清理后的路由文件或子会话日志。重启补交时先认回已有结局；只有终态已保存但结局尚未写入时，才用完整任务记录或子会话日志重建。重建不了会明确报告，不拿摘要冒充全文。

## 配置

| 配置 | 默认值 | 说明 |
|---|---|---|
| `routes` | `{ native: { enabled: true } }` | 路由开关：`路由名: { enabled }`。没写的路由算关着 |
| `defaultRoute` | `native` | 不指定路由时用哪条 |
| `codexCli.command` | `codex` | Codex CLI 的命令 |
| `codexCli.providers` | `[openai-codex]` | codex-cli 路由接哪些提供方的模型 |
| `native.worktreeParent` | `''` | 专用工作树父目录的绝对路径。Windows 原生可写派活只接受它的直接子工作树；未配置全拒，防止沙箱 Low 标签污染其它目录。只读、非 Windows 和 codex-cli 不查 |
| `native.preset` | `delegate` | native 子会话用的预设 |
| `native.allowTools` | `[]` | 全局注册的工具里，native 子会话还能用的 |
| `models` | `{}` | 模型别名：`别名: { provider, model, modes }`。`modes` 为空表示都允许，只拿来复核的模型可以只给 `[read-only]` |
| `quotas` | `{}` | 外部套餐余量源，按源名配置。当前支持 `minimax-token-plan` |
| `maxConcurrent` | `3` | 同时在跑的任务上限 |
| `timeoutMinutes` | `60` | 一个任务最长跑多久，超了就取消 |
| `outputChars` | `20000` | 任务记录的结果摘要最多几个 Unicode 字；完整输出交给等待服务按其上限截，所有路由全文从核心等待结局取 |

`models` 默认是空的：提供方要看你在 DSH 里登录了什么。示例：

```yaml
- id: delegate-framework
  config:
    models:
      coder: { provider: openai-codex, model: gpt-6-luna }
      reviewer: { provider: openai-codex, model: gpt-6-sol, modes: [read-only] }
```

接入新的外部模型时，在 `llm-pi-ai` 中添加模型配置，再在 `delegate-framework.models` 中添加对应别名即可。

启用余量查询时，为 `delegate-framework.quotas` 中每个源填写 `kind`、绝对 HTTP/HTTPS `url` 和 `apiKeyEnv`（存放密钥的环境变量名）。MiniMax Token Plan 使用 `kind: minimax-token-plan` 和 `url: https://api.minimaxi.com/v1/token_plan/remains`。可选的 `label` 默认为源名，`models` 列出可用来查询该源的派活别名，`timeoutMs` 默认为 `10000` 毫秒。

## Windows 上的可写根和目录权限（native）

升级后必须先配置 `native.worktreeParent`，否则 Windows 上的原生 `workspace-write` 派活全部拒绝。它指定专门存放沙箱可写工作树的父目录；在它下面给仓库建立工作树，再把工作树根作为 `cwd`。不要把需要在沙箱外运行的程序放进这些可写根：沙箱会留下 Low 完整性标签，目录里的程序以后在沙箱外启动也会跑在低完整性。

派前先只读核对三条：`cwd` 的上一级就是配置目录；根下 `.git` 是包含 `gitdir: <路径>` 的文件；登记目录的 `gitdir` 回指的工作树就是 `cwd`。路径解析联接、短名并按 Windows 规则不分大小写比较；`.git` 的相对路径从 `cwd` 算，登记回指的相对路径从登记目录算。主树、工作树子目录、父目录以外的工作树、复制的 `.git` 和指向其它工作树 `.git` 的链接都会拒绝。拒绝时不建父子会话、不存任务记录，也不改权限。只读、非 Windows 及 codex-cli 路由不受这项检查影响。

工作树检查通过后，再检查当前用户对这个目录是否有完全控制。缺了这项权限，可写的子会话一启动命令就会失败；派前直接报错，不去改已有目录的权限。权限检查本身出错（比如 PowerShell 起不来）会单独说明。`read-only` 不用授权，所以两项都不检查：没有完全控制的目录照样能读。

工作树已通过、但权限不足时，修复办法有三种：
- 用 DSH 自带的 `diagnose-windows-sandbox-acl` skill 给这个目录补上权限（它改的是这个目录的 Windows 权限，能回退）；
- 只读的活改用 `read-only`；
- 换一条能用的路由。

## 已知限制

- native 子会话的权限靠上面那三样收窄；预设作用域里的工具只能靠精简预设去掉。
- native 子会话能读的不限于 `cwd`：DSH 的沙箱只管写，读哪里都行。
- 还没验过长任务会不会触发压缩、触发后走哪一份压缩。长活先拆成小任务。
