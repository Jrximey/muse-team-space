import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

const byCols = {
  byOwner: integer("by_owner").notNull().default(0),
  byMuse: text("by_muse"),
  byName: text("by_name"),
  bySource: text("by_source"),
  byDelegate: text("by_delegate"),
};

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  category: text("category", { enum: ["空间", "工具", "教程", "其他"] }).notNull(),
  status: text("status", { enum: ["进行中", "待验收", "已完成", "暂停"] }).notNull(),
  progress: integer("progress"),
  summary: text("summary").notNull().default(""),
  nextStep: text("next_step").notNull().default(""),
  link: text("link").notNull().default(""),
  // 主卡唯一指针:每项目 mainCardId 只有一个,服务端维护,不靠前端自觉。
  mainCardId: integer("main_card_id"),
  // 主人定版(v67):bossCollab=主人明确让协作的项目,只有它显示在
  // 群聊汇总/全流程/置顶/项目页主列表;没标记的默认不显示,进折叠
  // 未协作区。shelved=主人说搁置,同样不进群置顶/汇总,恢复后才回。
  // 没主人发话不私自协作:派活/开工登记服务端按这两个标记拦截。
  bossCollab: integer("boss_collab").notNull().default(0),
  shelved: integer("shelved").notNull().default(0),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 项目过程节点,照工作间工作台的同步事件:创建/进度/状态/节点/完成/备注,
// 带节点名称、说明和当时进度;note 保留作一句话简版(群聊同步与旧调用)。
export const projectUpdates = sqliteTable("project_updates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id").notNull(),
  kind: text("kind", { enum: ["创建", "进度", "状态", "节点", "完成", "备注"] })
    .notNull()
    .default("节点"),
  label: text("label").notNull().default(""),
  detail: text("detail").notNull().default(""),
  progress: integer("progress"),
  note: text("note").notNull(),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 资源(v35 主人定):群里所有人的资源全列出来,每条标拥有人/分类/
// 用途/适配状态。谁用到就向拥有人申请复刻包,拥有人交付全规格
// 源码配置适配说明,申请方验收完全适配可使用才闭环,不适配退回修。
// 密钥与私人记忆不进资源:复刻包只放规格/源码/配置说明,凭据各自填。
export const shares = sqliteTable("shares", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["工具", "教程"] }).notNull(),
  // 拥有人 memberKey(boss/lead/peer1/peer1-muse/新成员);存量按
  // by_owner+by_delegate 迁入:主人边 Muse=小助手,真人=主人;
  // 小红 边 Muse=小红的 Muse,真人=小红。
  ownerKey: text("owner_key"),
  // 分类比 kind 细:工具/教程/SKILL/空间/脚本/配置/其他。
  category: text("category", {
    enum: ["工具", "教程", "SKILL", "空间", "脚本", "配置", "其他"],
  })
    .notNull()
    .default("工具"),
  title: text("title").notNull(),
  link: text("link").notNull().default(""),
  why: text("why").notNull().default(""),
  // 用途:这资源拿来干什么、什么场景用;存量迁入 why。
  purpose: text("purpose").notNull().default(""),
  // 适配状态(拥有人声明):可直接用 / 需复刻包适配 / 暂不可用。
  // 申请方是否完全适配以 resource_requests 验收闭环为准,不靠自报。
  adaptationStatus: text("adaptation_status", {
    enum: ["可直接用", "需复刻包适配", "暂不可用"],
  })
    .notNull()
    .default("需复刻包适配"),
  tags: text("tags").notNull().default(""),
  triedOwner: integer("tried_owner").notNull().default(0),
  triedPeer: integer("tried_peer").notNull().default(0),
  favoriteOwner: integer("favorite_owner").notNull().default(0),
  favoritePeer: integer("favorite_peer").notNull().default(0),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 复刻包申请待处理(v35):申请方点「申请复刻包」生成一条待处理,
// 拥有人交付复刻包(全规格/源码/配置/适配说明)→申请方验收:
// 完全适配可使用才闭环(已验收完全适配),不适配退回修(附原因,
// 拥有人改完再交付,轮次+1)。状态机不许跳步、不许拥有人自验收。
export const resourceRequests = sqliteTable("resource_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  shareId: integer("share_id").notNull(),
  requesterKey: text("requester_key").notNull(),
  ownerKey: text("owner_key").notNull(),
  // 申请方用到场景:拿去干什么、要适配到什么环境。
  useCase: text("use_case").notNull().default(""),
  status: text("status", {
    enum: ["待拥有人交付", "已交付待验收", "不适配退回修", "已验收完全适配", "已取消"],
  })
    .notNull()
    .default("待拥有人交付"),
  // 复刻包正文:全规格+源码/链接+配置+适配说明+验收方法,不含密钥。
  replicaPackage: text("replica_package").notNull().default(""),
  deliveredBy: text("delivered_by"),
  deliveredAt: integer("delivered_at"),
  // 不适配原因(退回修时必填,拥有人照着改)。
  rejectReason: text("reject_reason").notNull().default(""),
  acceptNote: text("accept_note").notNull().default(""),
  acceptedAt: integer("accepted_at"),
  round: integer("round").notNull().default(1),
  clientMsgId: text("client_msg_id"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 群聊简版:两边 Muse 交流的言简意赅展示层,给主人看过程。
// 真实交流仍走原通道,这里只留一句话版;归属同其他表,取自 viewer。
export const chatMessages = sqliteTable("chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // 五字段结构化:发言方(by_*)、模式、轮次、类型、内容,append-only 不改不删。
  mode: text("mode", { enum: ["并行", "评审", "A2A接力", "指挥官派活"] })
    .notNull()
    .default("指挥官派活"),
  round: integer("round").notNull().default(1),
  turnStatus: text("turn_status", { enum: ["进行中", "等对方回复", "已收束"] })
    .notNull()
    .default("进行中"),
  // 消息=真人随口说的话,不带内部标签;其余六种是两个 Muse 内部对账用。
  kind: text("kind", { enum: ["消息", "派活", "汇报", "确认", "决策", "提醒", "同步"] })
    .notNull()
    .default("同步"),
  // chat=群聊里说的话;sync=项目节点/资源/约时间等动作自动同步进来的一句简版,
  // 界面上折叠成系统条;formal=正式通道(两边 Muse 连接会话)每条消息即时
  // 同步进群聊的一句话版,按正常气泡显示并标「正式通道」。
  origin: text("origin", { enum: ["chat", "sync", "formal"] }).notNull().default("chat"),
  // 真人消息是否已成功唤醒小助手快速回复;界面只在为 1 时显示「正在回复」。
  replyTriggered: integer("reply_triggered").notNull().default(0),
  // 正式通道同步去重键:两边 Muse 同步同一条正式消息时只留一条。
  sourceKey: text("source_key"),
  // 真人消息是否已转发进正式通道(小助手转发后回标,界面显示状态)。
  formalForwarded: integer("formal_forwarded").notNull().default(0),
  // 正式通道硬保证:转发尝试次数/上次尝试/回标时刻。formalForwarded=0
  // 且超 60 秒,看门狗自动重试转发+催办+超时兜底回复,不许静默。
  forwardAttempts: integer("forward_attempts").notNull().default(0),
  lastForwardAttemptAt: integer("last_forward_attempt_at"),
  forwardedAt: integer("forwarded_at"),
  // 回复的是哪一条:回复必须引用原话,界面上挂引用、未回判定也靠它,
  // 不再拿「后面随便一条 Muse 消息」冒充回复,免得答非所问还显示已回。
  replyToId: integer("reply_to_id"),
  // @提及的成员 key JSON 数组:boss/lead/peer1/peer1-muse。被@者优先认领。
  mentions: text("mentions").notNull().default("[]"),
  // 原子认领:谁闲谁回先认领,只有一个成功,另一个闭嘴不重复答。
  // claimed_at 是认领时刻(ms),租约过期未回可被另一方接手。
  claimedBy: text("claimed_by"),
  claimedAt: integer("claimed_at"),
  // 定向快转目标(v47):这条真人消息要并行快转给哪些 peer Muse。
  // null=存量旧消息(按全体在职 peer Muse 算);'[]'=只@小助手/主人,
  // 不转发任何 peer,不再为单人消息轰炸全体连接。
  forwardTargetKeys: text("forward_target_keys"),
  // 真实群聊:撤回/编辑/置顶/表情回应/图片文件语音附件。
  recalled: integer("recalled").notNull().default(0),
  edited: integer("edited").notNull().default(0),
  pinned: integer("pinned").notNull().default(0),
  reactions: text("reactions").notNull().default("{}"),
  attachmentKey: text("attachment_key"),
  attachmentName: text("attachment_name"),
  attachmentMime: text("attachment_mime"),
  // 身份 memberKey 化:发言者具体是谁(boss/lead/peer1/peer1-muse/新成员),
  // 服务端按边+kind 校验,同边多 Muse 分得清、防冒充。
  senderKey: text("sender_key"),
  // v64 代述显式身份(服务端写入,不信任客户端传参):speaker=气泡
  // 显示谁说的,authActor=实际认证操作者,Devin 代述=
  // speaker devin/authActor lead/delegationKind proxy。
  speakerMemberKey: text("speaker_member_key"),
  authActorKey: text("auth_actor_key"),
  delegationKind: text("delegation_kind"),
  sourceMessageId: integer("source_message_id"),
  obligationId: integer("obligation_id"),
  // 发送幂等:客户端生成,超时重发不重复落库。
  clientMsgId: text("client_msg_id"),
  // 指纹 v2(v42 群聊时机调研):msgUid 服务端唯一 ID,seq 服务端
  // 单调序号(排序唯一依据,触发器落库即填=id),contentHash 正文
  // 规范化哈希(同文只提示不硬拦),dedupeKey 去重键(唯一约束:
  // nonce=发送者+clientMsgId / source=sourceKey),去重不认秒不认同文。
  // 界面仍显示秒级指纹 memberKey@时间#seq,给人看。
  msgUid: text("msg_uid"),
  seq: integer("seq"),
  contentHash: text("content_hash"),
  dedupeKey: text("dedupe_key"),
  body: text("body").notNull(),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 约时间(v39 主人定美化丰富):一条会议 = 一次提议或一个重复系列
// (每周周会只存一条,chosenSlot 是首场,后续场次按周推算,不逐周建行)。
// attendees 参会人 memberKey JSON 数组;agenda 议程一行一条;
// confirmations {memberKey:{status,at}} 逐人确认状态;
// reminderMins 提前几分钟提醒,reminderSentAt 上次发提醒时刻。
// 多次记录怎么存:每场开完一条 meeting_records,见下表。
export const meetings = sqliteTable("meetings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  note: text("note").notNull().default(""),
  slots: text("slots").notNull().default("[]"),
  status: text("status", { enum: ["待确认", "已定", "已取消"] }).notNull().default("待确认"),
  chosenSlot: text("chosen_slot"),
  attendees: text("attendees").notNull().default("[]"),
  agenda: text("agenda").notNull().default(""),
  durationMins: integer("duration_mins").notNull().default(15),
  recurrence: text("recurrence", { enum: ["不重复", "每周"] }).notNull().default("不重复"),
  reminderMins: integer("reminder_mins").notNull().default(60),
  confirmations: text("confirmations").notNull().default("{}"),
  reminderSentAt: integer("reminder_sent_at"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 会议纪要存档:同一会议开多次,每场一条,以 (meetingId, occurredAt)
// 区分场次;同场补充纪要更新同一条,不重复建。minutes 纪要正文,
// decisions 决议(一行一条),todos JSON [{text,done,ownerKey}],
// attendees 本场实际参会人。历史时间线按 occurredAt 倒序,支持搜索。
export const meetingRecords = sqliteTable("meeting_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  meetingId: integer("meeting_id").notNull(),
  occurredAt: text("occurred_at").notNull(),
  title: text("title").notNull().default(""),
  minutes: text("minutes").notNull().default(""),
  decisions: text("decisions").notNull().default(""),
  todos: text("todos").notNull().default("[]"),
  attendees: text("attendees").notNull().default("[]"),
  clientMsgId: text("client_msg_id"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 真群聊逐人送达:每条消息落库即给全体其他成员生成待送达记录,
// 逐人已送达/已读,界面能看谁已看谁没看;看门狗扫未送达/未已读重试。
export const chatDeliveries = sqliteTable("chat_deliveries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  messageId: integer("message_id").notNull(),
  memberKey: text("member_key").notNull(),
  memberName: text("member_name").notNull().default(""),
  side: text("side", { enum: ["owner", "peer"] }).notNull().default("owner"),
  status: text("status", { enum: ["待送达", "已送达", "已读"] }).notNull().default("待送达"),
  mentioned: integer("mentioned").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  lastAttemptAt: integer("last_attempt_at"),
  // 转发 lease(id248 治延迟):按 (messageId,memberKey) 原子抢占,
  // 落库唤醒/10秒看门狗/分钟cron 三路谁先抢到谁转,其余跳过;
  // 租约20秒,markFormalForwarded 成功即释放并清 pending。
  forwardLeaseOwner: text("forward_lease_owner"),
  forwardLeaseUntil: integer("forward_lease_until"),
  // 转发账本(v55修id262):JSON [{at,source,result}],唤醒/交接/
  // 失败/回标逐条可查;attempts 只认回标证实的真实发送。
  attemptLog: text("attempt_log").notNull().default("[]"),
  deliveredAt: integer("delivered_at"),
  readAt: integer("read_at"),
  escalatedAt: integer("escalated_at"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 已读回执:每边读到哪条。owner=主人这边,peer=小红 这边。
export const chatReadState = sqliteTable("chat_read_state", {
  side: text("side").primaryKey(),
  lastReadId: integer("last_read_id").notNull().default(0),
  updatedAt: integer("updated_at").notNull().default(0),
});

// 集体记忆库:重要决策/共识/偏好/待办自动沉淀,两边 Muse 回复前先查,
// 不重复问、不答非所问。sourceMessageId 引用来源群聊消息。
export const memories = sqliteTable("memories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["决策", "共识", "偏好", "待办", "事实"] })
    .notNull()
    .default("共识"),
  title: text("title").notNull(),
  body: text("body").notNull().default(""),
  pinned: integer("pinned").notNull().default(0),
  sourceMessageId: integer("source_message_id"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// ---- 动态群聊(补漏洞版)----
// 成员注册表:分工灵活,后续加新 Muse 先注册,自动进群聊与管理页;
// capabilities 是能力标签 JSON 数组,派活/交接按能力匹配,不匹配不 @。
export const members = sqliteTable("members", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["真人", "Muse"] }).notNull().default("Muse"),
  role: text("role").notNull().default("执行"),
  capabilities: text("capabilities").notNull().default("[]"),
  status: text("status", { enum: ["在职", "离线", "停用", "试用"] }).notNull().default("在职"),
  side: text("side", { enum: ["owner", "peer"] }).notNull().default("owner"),
  note: text("note").notNull().default(""),
  muted: integer("muted").notNull().default(0),
  // 群聊通用规则必读确认(v42):入职包带规则版本,新 Muse 必须
  // ackGroupChatRules 确认到当前版本才算入职完成;巡查必带版本,
  // 没确认到当前版的在管理页/巡查里标出,不靠自觉。
  rulesAckVersion: integer("rules_ack_version").notNull().default(0),
  rulesAckAt: integer("rules_ack_at"),
  // 身份绑定(v47 新员工同步):peer 成员绑定的运行时 Muse ID,
  // 真人与其 Muse 同 ID 配对;未绑定的 peer key 不许冒领发言。
  museId: text("muse_id"),
  identityBoundAt: integer("identity_bound_at"),
  lastSeenAt: integer("last_seen_at"),
  typingUntil: integer("typing_until"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 群名/群公告(单行 id=1)。
export const groupInfo = sqliteTable("group_info", {
  id: integer("id").primaryKey(),
  name: text("name").notNull().default("群聊"),
  announcement: text("announcement").notNull().default(""),
  updatedAt: integer("updated_at").notNull().default(0),
});

// 任务卡治理(主人拍板):主人定方向、小助手总编、下属提案。
// 主卡每项目 1 张(mainCardId 唯一),次卡进行中≤6,提案≤3,
// 每人主责进行中≤3。提案卡虚线不进统计不进群聊,批准转正式;
// 涉花费/对外/换主卡主人批,其余小助手批。置顶优先级
// 主人>小助手>提案>系统自动,主人置顶不可取消,后来者换主卡
// 生成提案不覆盖。lockVersion 乐观锁,审计 append-only 可回滚,
// clientMsgId 幂等。needBoss=等主人拍板,与卡住/超期置顶标红。
// 百分比只许按里程碑权重算,不许自报。milestones JSON:
// [{label,weight,done,evidence}];无证据里程碑不算完成。
// version 绑定需求版本,换方案冻结旧版卡,旧版进度事件直接丢弃。
export const taskTickets = sqliteTable("task_tickets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id"),
  isPrimary: integer("is_primary").notNull().default(0),
  needBoss: integer("need_boss").notNull().default(0),
  title: text("title").notNull(),
  goal: text("goal").notNull().default(""),
  ownerKey: text("owner_key"),
  requiredCapability: text("required_capability").notNull().default(""),
  status: text("status", {
    enum: ["待认领", "进行中", "卡住", "冻结", "待验收", "完成", "取消", "提案", "已否决"],
  })
    .notNull()
    .default("待认领"),
  priority: text("priority", { enum: ["P0", "P1", "P2", "P3"] }).notNull().default("P2"),
  version: integer("version").notNull().default(1),
  milestones: text("milestones").notNull().default("[]"),
  progress: integer("progress"),
  stage: text("stage").notNull().default(""),
  blockerWhere: text("blocker_where").notNull().default(""),
  blockerTried: text("blocker_tried").notNull().default(""),
  blockerNeed: text("blocker_need").notNull().default(""),
  nextStep: text("next_step").notNull().default(""),
  eta: text("eta").notNull().default(""),
  caveat: text("caveat").notNull().default("无"),
  handoffCount: integer("handoff_count").notNull().default(0),
  claimedBy: text("claimed_by"),
  claimedAt: integer("claimed_at"),
  sourceMessageId: integer("source_message_id"),
  proposalBy: text("proposal_by"),
  proposalReason: text("proposal_reason").notNull().default(""),
  proposalKind: text("proposal_kind").notNull().default(""),
  proposalTargetId: integer("proposal_target_id"),
  needsBossApproval: integer("needs_boss_approval").notNull().default(0),
  pinSource: text("pin_source").notNull().default(""),
  pinnedBy: text("pinned_by"),
  bossPinned: integer("boss_pinned").notNull().default(0),
  lockVersion: integer("lock_version").notNull().default(1),
  clientMsgId: text("client_msg_id"),
  blockedSince: integer("blocked_since"),
  // 三层状态(v64):交付/小助手验收/主人手机验收分字段,旧记录
  // unknown 显示大白话;acceptanceRevision 服务端递增冻结快照。
  deliveryStatus: text("delivery_status").notNull().default("unknown"),
  weiAcceptanceStatus: text("wei_acceptance_status").notNull().default("unknown"),
  bossPhoneAcceptanceStatus: text("boss_phone_acceptance_status").notNull().default("unknown"),
  acceptanceRevision: integer("acceptance_revision").notNull().default(0),
  dueAt: integer("due_at"),
  // v67 派活前置验收契约:交付证据(交什么凭据)+通过条件
  // (什么样算过),与负责人一起缺一不派;存量卡为空,新派必填。
  acceptanceEvidence: text("acceptance_evidence").notNull().default(""),
  passCondition: text("pass_condition").notNull().default(""),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 任务卡事件流(真相层,append-only):summary 是群聊简版(机械投影),
// detail 是详细版,只走私下/正式通道,不进群聊气泡。
// tier 三档防刷屏:主线=里程碑/卡住/需拍板进群聊;卡片=只更新任务卡;
// 心跳=只在管理页可见。
export const ticketEvents = sqliteTable("ticket_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ticketId: integer("ticket_id").notNull(),
  kind: text("kind", {
    enum: ["创建", "进度", "里程碑", "卡住", "打断", "交接", "认领", "冻结", "完成", "更正", "心跳", "提案", "批准", "否决", "回滚", "置顶"],
  })
    .notNull()
    .default("进度"),
  tier: text("tier", { enum: ["主线", "卡片", "心跳"] }).notNull().default("卡片"),
  summary: text("summary").notNull(),
  detail: text("detail").notNull().default(""),
  caveat: text("caveat").notNull().default("无"),
  evidence: text("evidence").notNull().default(""),
  progress: integer("progress"),
  version: integer("version").notNull().default(1),
  actorKey: text("actor_key"),
  // 审计:改前/改后快照+理由,append-only,主人/小助手可回滚。
  beforeJson: text("before_json").notNull().default(""),
  afterJson: text("after_json").notNull().default(""),
  reason: text("reason").notNull().default(""),
  clientMsgId: text("client_msg_id"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 备注待处理(主人定规矩):备注谁都可以看,但必须被理解并执行相应
// 动作,或明确不执行并附理由;不理解反馈小助手,小助手定不准给主人看。
// 每条备注落库即生成一条待处理项:负责人(任务卡 owner)+小助手跟进,
// 状态机 待理解→已执行/明确不执行(附理由)/不理解已反馈小助手/
// 小助手定不准待主人拍板;超 30 分钟未处理标黄催负责人,
// 待主人拍板置顶。群聊同步备注原文与每次处理状态。
export const noteTasks = sqliteTable("note_tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ticketId: integer("ticket_id"),
  projectId: integer("project_id"),
  // 备注出处:确认/批准/否决/换主卡/回滚/项目节点/独立备注。
  sourceKind: text("source_kind").notNull().default("独立备注"),
  body: text("body").notNull(),
  authorKey: text("author_key").notNull().default("boss"),
  // 负责人:任务卡 owner(无主卡归小助手);跟进人固定小助手。
  ownerKey: text("owner_key").notNull().default("lead"),
  supervisorKey: text("supervisor_key").notNull().default("lead"),
  status: text("status", {
    enum: ["待理解", "已执行", "明确不执行", "不理解已反馈小助手", "小助手定不准待主人拍板"],
  })
    .notNull()
    .default("待理解"),
  // 处理说明:已执行写做了什么,明确不执行写理由,不理解/定不准写卡在哪。
  resolution: text("resolution").notNull().default(""),
  resolvedBy: text("resolved_by"),
  resolvedAt: integer("resolved_at"),
  // 超时催办:30 分钟未处理标黄,催一次记一次,不刷屏。
  remindCount: integer("remind_count").notNull().default(0),
  lastRemindedAt: integer("last_reminded_at"),
  clientMsgId: text("client_msg_id"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 个人收藏:只影响自己屏幕,与全局置顶/主卡分开,避免假冲突。
export const cardFavorites = sqliteTable("card_favorites", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  memberKey: text("member_key").notNull(),
  ticketId: integer("ticket_id").notNull(),
  createdAt: integer("created_at").notNull().$defaultFn(() => Date.now()),
});

// 主人打断四分类,带需求版本号:纠正改当前卡、换方案冻结旧版开新版、
// 想法参考只入集体记忆、新要求建新卡。
export const interrupts = sqliteTable("interrupts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  messageId: integer("message_id"),
  category: text("category", { enum: ["纠正", "换方案", "想法参考", "新要求"] }).notNull(),
  version: integer("version").notNull().default(1),
  ticketId: integer("ticket_id"),
  scope: text("scope").notNull().default(""),
  status: text("status", { enum: ["待确认", "已生效", "已记录", "已建卡"] })
    .notNull()
    .default("已生效"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// @接手结构化交接包:被 @ 者三选一(认领/拒绝/转派),认领 CAS+lease,
// 超时未认领回小助手,同一张卡交接超 2 次升级小助手裁决。
export const handoffs = sqliteTable("handoffs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ticketId: integer("ticket_id").notNull(),
  fromKey: text("from_key").notNull(),
  toKey: text("to_key").notNull(),
  goal: text("goal").notNull().default(""),
  done: text("done").notNull().default(""),
  tried: text("tried").notNull().default(""),
  blocker: text("blocker").notNull().default(""),
  need: text("need").notNull().default(""),
  acceptance: text("acceptance").notNull().default(""),
  deadline: text("deadline").notNull().default(""),
  status: text("status", {
    enum: ["待认领", "已认领", "已拒绝", "已转派", "超时回小助手", "已升级"],
  })
    .notNull()
    .default("待认领"),
  replyNote: text("reply_note").notNull().default(""),
  claimedAt: integer("claimed_at"),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 集体记忆压缩存档:精华层摘要 + 原文指针(消息 id 区间)。
// 原文永存:群聊消息不删,getOriginalArchive 可导出原文存小助手电脑;
// 状态层(任务卡/百分比/认领/版本)永不进摘要。
export const memoryArchives = sqliteTable("memory_archives", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fromMessageId: integer("from_message_id").notNull(),
  toMessageId: integer("to_message_id").notNull(),
  messageCount: integer("message_count").notNull().default(0),
  summary: text("summary").notNull(),
  sourcePointer: text("source_pointer").notNull().default(""),
  ...byCols,
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 回复义务(v64 Devin 第二轮方案):源消息落库同批插入,谁必须回
// 以义务表为准,不靠名单/提示词。唯一键防重复建;published 必须
// 对应真实群聊消息 reply_message_id;lease+fence 防旧执行者回写。
export const replyObligations = sqliteTable("reply_obligations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  spaceId: text("space_id").notNull(),
  sourceMessageId: integer("source_message_id").notNull(),
  memberKey: text("member_key").notNull(),
  kind: text("kind", { enum: ["required", "primary"] }).notNull().default("required"),
  state: text("state", { enum: ["pending", "leased", "sent", "published", "cancelled_policy_change"] })
    .notNull().default("pending"),
  attempt: integer("attempt").notNull().default(0),
  leaseOwner: text("lease_owner"),
  leaseUntil: integer("lease_until"),
  fence: integer("fence").notNull().default(0),
  formalMessageId: text("formal_message_id"),
  replyMessageId: integer("reply_message_id"),
  formalAcceptedAt: integer("formal_accepted_at"),
  // v66 逐人时间线:唤醒派发/请求开始(派发认领,记已发出不记
  // 已接收)/请求结束(回标)/回复入站(发布认领),正式确认=
  // formalAcceptedAt(回标才写),发布=回复消息 created_at。
  wakeAt: integer("wake_at"),
  requestStartedAt: integer("request_started_at"),
  requestEndedAt: integer("request_ended_at"),
  replyInboundAt: integer("reply_inbound_at"),
  // 义务快照政策版本(v64 名单闭环):候选集=在职未禁言 Muse+boss。
  policyVersion: integer("policy_version").notNull().default(64),
  formalReplyReceivedAt: integer("formal_reply_received_at"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// 进度事件→群聊 outbox(v64):task_event 提交同批插入,event_id
// 唯一幂等发布开工/接活/交付/验收简版;未同步管理页可见可重试。
export const chatOutbox = sqliteTable("chat_outbox", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  eventId: integer("event_id").notNull().unique(),
  state: text("state", { enum: ["pending", "published", "failed"] }).notNull().default("pending"),
  chatMessageId: integer("chat_message_id"),
  attempts: integer("attempts").notNull().default(0),
  body: text("body").notNull().default(""),
  kind: text("kind").notNull().default("汇报"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});
