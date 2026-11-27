/**
 * CLI 执行方的配置。
 *
 * - `drivers.agy`：Google 的 agy（Antigravity CLI）。`path` 是 DSH 用的那份钉住版本的副本，`versions` 是核对过的版本，
 *   `watch` 是用户自己用的那份（会自动更新），每天看一次它变没变，变了只报、不换。`path` 没配时这个驱动不跑，每轮写明原因。
 * - 模型菜单的条目是不带档位的模型名；档位按会话的推理强度取这个模型支持的、最接近的一档，拼进 agy 的模型名。
 * - 进程、内存、每轮时长、闸门查恢复、重试的几项见各自的说明。
 *
 * @module @loveandbeepbrother/dsh-galatea-cli/config
 */

import Schema from '@deepseek-ai/schemastery'

/** agy 在 API key 模式下能用的模型（agy 1.5.8 的 `agy models`）：编号、菜单上的名字、支持的档位。 */
export const AGY_MODELS = Object.freeze([
    { id: 'gemini-4-argon', name: 'Gemini 4 Argon（agy）', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash（agy）', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash（agy）', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash（agy）', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro（agy）', efforts: ['low', 'high'] },
])

const modelSchema = Schema.object({
    id: Schema.string().required(),
    name: Schema.string().required(),
    efforts: Schema.array(Schema.string()).default(['low', 'medium', 'high']),
})

export const Config = Schema.object({
    drivers: Schema.object({
        agy: Schema.object({
            path: Schema.string().default('')
                .description('DSH 用的 agy 程序（钉住版本的副本，不要用自己日常用、会自动更新的那份）；空就是不跑 agy'),
            versions: Schema.array(Schema.string()).default(['1.5.8'])
                .description('核对过的 agy 版本；钉住的副本不在名单里时不跑，写明原因'),
            watch: Schema.string().default('')
                .description('自己日常用的那份 agy：每天看一次变没变，变了报一条有新版本（只报不换）；空就不看'),
            models: Schema.array(modelSchema).default(AGY_MODELS.map(model => ({ ...model, efforts: [...model.efforts] })))
                .description('模型菜单的条目：编号是不带档位的模型名，efforts 是这个模型支持的档位'),
            credential: Schema.string().default('llm-pi-ai/google')
                .description('Gemini API key 在 DSH 凭据里的位置（<服务>/<名字>）；key 只在 DSH 进程里，不进 agy'),
            upstream: Schema.string().default('https://generativelanguage.googleapis.com')
                .description('转发把模型请求发到哪里'),
            probeModel: Schema.string().default('gemini-3.8-flash')
                .description('额度闸门关着时查恢复用的模型（上游 API 的模型名，不带档位）：转发直接发一个最小请求，不经 agy'),
        }).default({}),
    }).default({}),
    node: Schema.string().default('')
        .description('跑钩子命令（hook.mjs）用的 node 程序；空就用 DSH 自己的。DSH 跑在 Electron 里时必须配，路径里有空格时换成短路径'),
    dataRoot: Schema.string().default('')
        .description('会话目录放在哪（<这里>/galatea-cli/sessions/…）；空就用环境变量 DSH_HOME，再没有就是用户目录下的 .dsh'),
    defaultCwd: Schema.string().default('')
        .description('会话没有工作目录时用哪个；空就是用户目录'),
    maxProcesses: Schema.natural().min(1).default(2)
        .description('同时跑的 CLI 进程最多几个（各驱动合计），多的排队'),
    minCommitMB: Schema.natural().default(1536)
        .description('起进程前系统的提交量余量（提交上限减已提交）不到这么多（MB）就等，默认够 agy 一整轮再加一截；不是 Windows 时按可用物理内存算'),
    memoryMB: Schema.natural().min(1).default(2048)
        .description('一轮的进程树提交内存上限（MB）；会话的收窄策略给了 memoryLimitMB 时用它'),
    turnMinutes: Schema.natural().min(1).default(120)
        .description('一轮最长多少分钟，到了按超时失败'),
    contextWindow: Schema.natural().min(1).default(1_000_000)
        .description('报告给 DSH 的上下文大小；上下文和压缩归 CLI 自己管'),
    handoffChars: Schema.natural().default(0)
        .description('从头交接时最多带多少字的历史；0 用框架的默认值'),
    retry: Schema.object({
        maxRetries: Schema.natural().default(40),
        // 上游的重试策略要求间隔是正数：写 0 插件就装不上，所以最小 1。
        initialSeconds: Schema.natural().min(1).default(30),
        maxMinutes: Schema.natural().min(1).default(10),
    }).default({ maxRetries: 40, initialSeconds: 30, maxMinutes: 10 })
        .description('断网、短暂限流、服务端出错时 DSH 等多久再重试这一轮：间隔从 initialSeconds 起逐次加倍，最长 maxMinutes，共 maxRetries 次；额度用完不在此列'),
    probeMinutes: Schema.natural().min(1).default(15)
        .description('额度用完或 key 不能用期间，多久由转发直接向上游发一次最小请求查恢复'),
})
