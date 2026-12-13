import { defineDomain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { IMAGE_MEDIA_TYPES } from './media.js'

/** 平台名：小写字母开头，字母、数字、连字符。它也是绑定、凭据键里的名字，登记过就不要再改。 */
export const PLATFORM_ID = /^[a-z][a-z0-9-]*$/

/** Domain identity: renaming either half orphans stored rows. */
const DOMAIN_NAME = 'galatea_channels'
// 2：绑定的续收位置 cursor 只有用得着的平台（微信）写。新装的直接从第 2 版开始。
const DOMAIN_VERSION = 2

/* ------------------------------------------------------------------ *
 * 持久表严格 schema（Host defineDomain 复用）
 * ------------------------------------------------------------------ */

const platformSchema = z.string().regex(PLATFORM_ID)
const nonEmpty = z.string().min(1)
const createdAtSchema = z.number().int().nonnegative()

const bindingSchema = z.object({
    platform: platformSchema,
    bindingId: nonEmpty,
    accountId: nonEmpty,
    senderId: nonEmpty,
    conversationId: nonEmpty,
    sessionId: nonEmpty,
    credentialKey: nonEmpty,
    enabled: z.boolean(),
    // 平台自己的续收位置（例如微信的 `get_updates_buf`）：运行态不解析、不比较，只按平台给的原值存取；
    // 跟着绑定走（重新配对、断开时随绑定一起换掉或删掉）。用不着的平台从不写它。
    cursor: z.string().optional(),
    observedBotGroups: z.array(nonEmpty).optional(),
    createdAt: createdAtSchema,
    // 群绑定（只有支持群的平台）：挂在这个私聊绑定上，借它的连接与凭据；会话是群解析规则或中枢的工具指定的。
    // conversationId 是 `group:<群号>`，表里的键是 `<平台>-group-<群号>`。群名只用于显示；projectTitle 只在旧行里有（以前按项目名自动绑定时写的）。
    ownerBindingId: nonEmpty.optional(),
    groupName: nonEmpty.optional(),
    projectTitle: nonEmpty.optional(),
    // 群可以接任意会话。sessionTitle 是绑定时的会话标题（只用于显示与说明）；unboundAt 是用户明确解绑的时间
    // （这一行 enabled 为 false，按群名自动绑定也跳过它）；gone 表示已经在群里说过“原会话不在了”。
    sessionTitle: nonEmpty.optional(),
    unboundAt: createdAtSchema.optional(),
    gone: z.object({
        sessionId: nonEmpty,
        reason: z.enum(['archived', 'deleted']),
        at: createdAtSchema,
    }).strict().optional(),
}).strict()

const incomingSchema = z.object({
    bindingId: nonEmpty,
    platformMessageId: nonEmpty,
    platform: platformSchema,
    accountId: nonEmpty,
    conversationId: nonEmpty,
    senderId: nonEmpty,
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    // 只有图片的消息正文为空串；准入后与图片一起置空，原件留在原生会话里。
    text: z.string().nullable(),
    groupOriginalText: z.string().optional(),
    groupOriginalSpokeAt: createdAtSchema.optional(),
    images: z.array(z.object({ mediaType: z.enum(IMAGE_MEDIA_TYPES), data: nonEmpty }).strict()).nullable().optional(),
    anchorKey: nonEmpty,
    // 合并准入：首条记下同批其余原件的键与合并后正文的指纹、回复锚点；其余原件指向首条。
    mergeKeys: z.array(nonEmpty).min(1).optional(),
    mergedInto: nonEmpty.optional(),
    admittedFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    replyAnchorKey: nonEmpty.optional(),
    // 首次准入前写下的未送达说明（接在正文后面）与它所说明的投递：重试时原样沿用，准入后把这些投递记为已告知。
    notice: nonEmpty.optional(),
    noticeIds: z.array(nonEmpty).min(1).optional(),
    // forwarded：群绑定的会话已被删除或归档，这条原件已经转交中枢（正文与图片在转交行里，这里清空）。
    state: z.enum(['queued', 'accepted', 'unknown', 'conflict', 'forwarded']),
    requestId: nonEmpty.nullable(),
    nativeMessageId: nonEmpty.nullable(),
    nativeSeq: z.number().int().nonnegative().nullable(),
    createdAt: createdAtSchema,
    // 原件的固定发言时刻；旧行缺省时沿用首次收件 createdAt。
    userSpokeAt: createdAtSchema.optional(),
    // 准入时会话在跑，所以用 steer；该条可能留到下一轮，按真正处理它的那一轮记账。
    steered: z.literal(true).optional(),
    steerNoted: z.literal(true).optional(),
}).strict()

const receiptSchema = z.object({
    kind: z.literal('platform-accepted'),
    platformMessageId: nonEmpty.nullable(),
    clientId: nonEmpty.nullable(),
    // refIdx：平台用来指这条消息的另一个编号（QQ 官方引用时给的就是它）。
    refIdx: nonEmpty.optional(),
}).strict()

const outgoingSchema = z.object({
    bindingId: nonEmpty,
    sessionId: nonEmpty,
    turn: createdAtSchema,
    endSeq: createdAtSchema,
    sourceSeqs: z.array(createdAtSchema).min(1),
    inputRequestIds: z.array(nonEmpty).min(1),
    partIndex: createdAtSchema,
    partCount: z.number().int().positive(),
    // 图片、文件、语音片的 text 是本机路径；文字片不写 kind，与旧记录一致。
    // wait：助手只回复了等待标记，不发送；waitUntil 到期仍无新消息时提醒助手作答。
    kind: z.enum(['image', 'file', 'voice', 'wait']).optional(),
    waitUntil: z.number().int().nonnegative().optional(),
    // deferred：QQ 回复额度用完、留到对方下一条消息之后再发的片（deferredAt 为留下的时间）。
    // push：一轮之中由 assistant_channel_send 立即发出的片。
    deferred: z.boolean().optional(),
    deferredAt: z.number().int().nonnegative().optional(),
    push: z.boolean().optional(),
    // mainTurn：中枢里没有渠道输入的一轮的回复，借对方最近一条消息的锚点发出；同一轮只记在一个渠道名下。
    mainTurn: z.boolean().optional(),
    // system：渠道自己发的固定说明（task 任务进度，group 绑定确认与“会话不在了”，quota 额度用完与用量提醒，
    // stall 模型请求在等重试，或者重试用完、这一轮失败了，account 一个平台断开太久的告警（名字沿用旧的），reroute 改道的图片、文件、语音前面插的那片说明，
    // busy 用户本人的话在会话的一轮里排久了、渠道先回的那句“收到了”），
    // 不是绑定会话写的话：不算回答了对方的消息，不进未送达说明，经历库记为渠道提醒。
    system: z.enum(['task', 'group', 'quota', 'stall', 'account', 'reroute', 'busy', 'program']).optional(),
    programPlatform: z.enum(['qq', 'qq-account']).optional(),
    // failedAt：这一片记为失败或结果不明的时间；reportedAt：已经告诉助手的时间（附给会话的提示在一轮正常结束、
    // 模型确实跑过以后才算告诉了；以前是写进对方下一条输入，或立即开一轮告诉）。
    // nextInputOnly：以前立即开一轮告诉助手、那一轮的回复也没送到时记的（防循环）；不再开轮，旧记录照读。
    // noticeAttached：这一片写进了附给会话的渠道提示：核心那里那条提示没了，就是告诉过了（重启后靠它补认）。
    failedAt: z.number().int().nonnegative().optional(),
    reportedAt: z.number().int().nonnegative().optional(),
    nextInputOnly: z.boolean().optional(),
    noticeAttached: z.boolean().optional(),
    // by：中途发送是谁发的（`core.caller`；语音是语音合成插件）。
    by: z.object({ kind: nonEmpty }).passthrough().optional(),
    // detour：这一片的渠道发不了这种内容，改经同一范围里现在能发的渠道发出；routeNote：改了发法时告诉会话的一句，
    // 和未送达说明一起附给会话，记下 reportedAt 后不再重复。
    detour: z.boolean().optional(),
    routeNote: nonEmpty.optional(),
    // reroutedTo：这一片被平台确定没发出（state 仍是 failed），改经同一范围里别的渠道发出时那条改道记录的投递编号。
    // 送没送到看那一条；有了它就不再改道（重启后也靠它认）。
    reroutedTo: nonEmpty.optional(),
    // lateNote：记成结果不明、已经告诉会话“可能已经送到”以后，平台才回了确定结果（发出或没发出）：附给会话
    // 补一句后来的结果，说过就去掉。
    lateNote: nonEmpty.optional(),
    // sentText：0.1.0-preview.1 的投递记录可能带着它（当时平台改写了文字就记下实际发出的那一版）。存储层按结构严格校验，
    // 去掉这个字段，旧记录就打不开、整个渠道起不来，所以照旧收下；现在不再写，也不读。
    sentText: z.string().optional(),
    waitState: z.enum(['waiting', 'nudged', 'superseded', 'final']).optional(),
    text: nonEmpty,
    anchorKey: nonEmpty,
    state: z.enum(['prepared', 'sending', 'sent', 'failed', 'unknown']),
    receipt: receiptSchema.nullable(),
    errorCode: nonEmpty.nullable(),
    // sentAt：平台收下这一片的时刻（毫秒）：真正交给平台、平台回了接收回执时记，别的状态没有它。
    sentAt: createdAtSchema.optional(),
}).strict()

/**
 * 渠道自有的默认渠道会话关联：只有渠道在首次配对时自己创建的那条普通会话。
 * 不再读写（私聊绑到框架核心的中枢，渠道不再自己建会话）；表和数据留着，schema 只为打开表时校验。
 *
 * 单行（键固定 `CHANNEL_DEFAULT_KEY`）。只给最小状态，不是泛化事务框架：
 * - `requested`：create **之前**就落盘的创建请求身份（预留 id + 绝对工作目录）。此时还没有
 *   可用的会话关联，也还没有发出 create；重试、close 或重启都用同一个预留 id 核对，绝不换 id。
 * - `creating`：官方 create **调用之前**落盘的“已发出”阶段。这一行的存在本身就说明结果可能
 *   已经产生：恢复时先只读核对预留 id，核对不到就保留未确认，绝不再发出第二次 create。
 * - `created`：create 已发生，`sessionId` 是官方**实际返回的 id**（可能与预留 id 不同）。
 * 不存标题、Goal 或别的模块的私有工作根。这就是唯一的当前格式：读不到当前格式就明确失败，
 * 绝不做旧格式转换，也不重新挑一条可见根。
 */
export const channelDefaultSchema = z.object({
    state: z.enum(['requested', 'creating', 'created']),
    requestedSessionId: nonEmpty,
    sessionId: nonEmpty.nullable(),
    cwd: nonEmpty,
    createdAt: createdAtSchema,
}).strict()

/**
 * 中枢没有渠道输入的轮的发送状态：每个中枢一条起点、每一轮一条决定，重启不丢、不重复。
 * - `from`：第一次启用默认发送时读到的会话最后序号（`seq`，空会话为 -1）。这一序号及之前结束的轮是启用前的历史，一概不发；
 *   之后不再移动（不随重启、不随内存状态变化）。
 * - `turn`：这一轮怎么办，一轮只有这一条——`held` 休息时段里攒着（`heldUntil` 是攒下时那一段休息时段结束的时刻）；`skipped` 整条写了
 *   不发标记或等待标记，不发；`sending` 已经定好渠道与锚点（`bindingId`、`anchorKey`、`inputRequestIds`），这一轮的普通片与留待片
 *   都是这一条决定下的投递，续发与补发一直按当初的锚点核对，不会换锚点再发一遍。
 */
export const mainTurnSchema = z.discriminatedUnion('kind', [
    // 轮末零投递已经报告：按会话、轮、结束序号、绑定持久去重，不代表投递或重发决定。
    z.object({
        kind: z.literal('reply-missing'),
        sessionId: nonEmpty,
        turn: createdAtSchema,
        endSeq: createdAtSchema,
        bindingId: nonEmpty,
        at: createdAtSchema,
    }).strict(),
    z.object({
        kind: z.literal('from'),
        sessionId: nonEmpty,
        seq: z.number().int().min(-1),
        at: createdAtSchema,
    }).strict(),
    z.object({
        kind: z.literal('turn'),
        sessionId: nonEmpty,
        turn: createdAtSchema,
        endSeq: createdAtSchema,
        state: z.enum(['held', 'skipped', 'sending']),
        heldUntil: createdAtSchema.optional(),
        bindingId: nonEmpty.optional(),
        anchorKey: nonEmpty.optional(),
        inputRequestIds: z.array(nonEmpty).min(1).optional(),
        // 攒着时记下发送要用的：之后这一轮可能被边界换掉，从记录里再也枚举不到它，到点照样按这里发。
        sourceSeqs: z.array(createdAtSchema).min(1).optional(),
        files: z.array(z.string()).optional(),
        // detached：这一轮已经不在当前记录里（落过边界），发的是这里存的，发送前不再和当前记录比。
        detached: z.boolean().optional(),
        // 定下要发时记下的文字（按这一轮的结果，不发、只交文件的轮为空串）；以前的记录没有，发时用这一轮的文字。
        text: z.string().optional(),
        at: createdAtSchema,
    }).strict(),
])

/**
 * bindings/incoming/outgoing/channel_default/main_turns 五张表的严格 schema。
 *
 * 物理表名必须满足官方 Domain 的 `/^[a-z][a-z0-9_]*$/`（camel 键会被拒绝），
 * 因此关联表的 schema 集合 key 是 `channel_default`；模块内部变量仍沿用 camel 名。
 */
export const channelTableSchemas = Object.freeze({
    bindings: bindingSchema,
    incoming: incomingSchema,
    outgoing: outgoingSchema,
    channel_default: channelDefaultSchema,
    main_turns: mainTurnSchema,
})

export function buildChannelDomainSpec() {
    const tables = {}
    for (const table of Object.keys(channelTableSchemas)) {
        tables[table] = { valueSchema: channelTableSchemas[table] }
    }
    return defineDomain({
        name: DOMAIN_NAME,
        version: DOMAIN_VERSION,
        layout: 'per-record',
        tables: tables,
    })
}
