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

/** agy 在个人账号登录模式下的常用模型（agy 1.5.21 的 `agy models`）。 */
export const AGY_ACCOUNT_MODELS = Object.freeze([
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon（agy）', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon（agy）', efforts: ['low', 'medium', 'high'] },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen（agy）', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5（agy）', efforts: ['low', 'medium', 'high'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5（agy）', efforts: ['low', 'medium', 'high'] },
])

/** 生效的模型表：显式配置了就用配置的；留空时按鉴权方式取对应默认表。 */
export function agyModelsOf(agyConfig) {
    if (Array.isArray(agyConfig?.models) && agyConfig.models.length > 0) return agyConfig.models
    return agyConfig?.auth === 'account' ? AGY_ACCOUNT_MODELS : AGY_MODELS
}

const modelSchema = Schema.object({
    id: Schema.string().required(),
    name: Schema.string().required(),
    efforts: Schema.array(Schema.string()).default(['low', 'medium', 'high']),
})

export const Config = Schema.object({
    drivers: Schema.object({
        agy: Schema.object({
            auth: Schema.union(['api-key', 'account']).default('api-key')
                .description('鉴权方式：api-key 走 DSH 转发换真 key；account 直接用 agy 自己在本机钥匙串缓存的个人账号登录（不设 API key、不经转发）'),
            path: Schema.string().default('')
                .description('DSH 用的 agy 程序（钉住版本的副本，不要用自己日常用、会自动更新的那份）；空就是不跑 agy'),
            versions: Schema.array(Schema.string()).default(['1.5.8'])
                .description('核对过的 agy 版本；钉住的副本不在名单里时不跑，写明原因'),
            watch: Schema.string().default('')
                .description('自己日常用的那份 agy：每天看一次变没变，变了报一条有新版本（只报不换）；空就不看'),
            env: Schema.dict(Schema.string()).default({})
                .description('起 agy 进程时附带的环境变量（如独立出口代理 HTTPS_PROXY / HTTP_PROXY），会覆盖 Host 继承的同名变量，但不放开 HOME/NO_PROXY 等运行时保护'),
            models: Schema.array(modelSchema).default([])
                .description('模型菜单的条目：留空时按 auth 自动取默认模型表（api-key 或 account）；编号是不带档位的模型名，efforts 是这个模型支持的档位'),
            credential: Schema.string().default('llm-pi-ai/google')
                .description('Gemini API key 在 DSH 凭据里的位置（<服务>/<名字>）；key 只在 DSH 进程里，不进 agy'),
            upstream: Schema.string().default('https://generativelanguage.googleapis.com')
                .description('转发把模型请求发到哪里'),
            probeModel: Schema.string().default('gemini-3.8-flash')
                .description('额度闸门关着时查恢复用的模型（上游 API 的模型名，不带档位）：转发直接发一个最小请求，不经 agy'),
            fallbackModel: Schema.string().default('claude-opus-5-5')
                .description('账号模式下 Gemini 池硬配额耗尽时使用的同账号 Claude/GPT 模型，空串关闭此方向回退'),
            claudeFallbackModel: Schema.string().default('gemini-4-neon')
                .description('账号模式下 Claude/GPT 池硬配额耗尽时使用的同账号 Gemini 模型，空串关闭此方向回退'),
            fallbackCooldownMinutes: Schema.natural().min(1).default(30)
                .description('任一模型池未给出未来额度重置时间时，等待多少分钟再试探该池是否恢复'),
            quotaAlertRemainingPct: Schema.number().min(-1).max(100).default(5)
                .description('账号模式下任一模型池（Gemini 或 Claude/GPT）的剩余额度降到该百分比及以下时向中枢告警；-1 关闭'),
            quotaCheckMinutes: Schema.natural().min(1).default(10)
                .description('账号模式下两次顺手查询 agy /quota 的最小间隔（分钟），不另起常驻进程'),
        }).default({}),
    }).default({}),
    node: Schema.string().default('')
        .description('跑钩子命令（hook.mjs）用的 node 程序；空就用 DSH 自己的。DSH 跑在 Electron 里时必须配，路径里有空格时换成短路径'),
    dataRoot: Schema.string().default('')
        .description('会话目录放在哪（<这里>/galatea-cli/sessions/…）；空就用环境变量 DSH_HOME，再没有就是用户目录下的 .dsh'),
    defaultCwd: Schema.string().default('')
        .description('会话没有工作目录时用哪个；空就是用户目录'),
    skillsDir: Schema.string().default('')
        .description('用户级 skill 目录，按会话 sessionPolicy.skills 过滤后写入 <home>/.gemini/config/skills.json；空则不加载'),
    mcpServers: Schema.dict(Schema.any()).default({})
        .description('额外挂给 CLI 会话的外部 MCP 服务器（会与框架核心的 sessionMcpServers 合并）；保留名 dsh 留给产品工具'),
    maxProcesses: Schema.natural().min(1).default(6)
        .description('同时跑的 CLI 进程最多几个（各驱动合计），多的排队'),
    slotAlertMinutes: Schema.natural().default(30)
        .description('排队等 CLI 进程位多少分钟后报 Watchdog；0 关闭'),
    minCommitMB: Schema.natural().default(1536)
        .description('起进程前系统的提交量余量（提交上限减已提交）不到这么多（MB）就等，默认够 agy 一整轮再加一截；不是 Windows 时按可用物理内存算'),
    memoryMB: Schema.natural().min(1).default(2048)
        .description('一轮的进程树提交内存上限（MB）；会话的收窄策略给了 memoryLimitMB 时用它'),
    idleMinutes: Schema.natural().min(1).default(30)
        .description('agy 连续多少分钟没有事件流、钩子或对话文件进展时结束这一轮'),
    turnMinutes: Schema.natural().min(1).default(480)
        .description('一轮的墙钟上限（分钟），有进展时也适用'),
    maxTimeoutResumes: Schema.natural().min(1).default(3)
        .description('连续超时达到多少次后停止自动续跑并报 Watchdog'),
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
