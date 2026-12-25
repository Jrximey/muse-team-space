// 项目进展共享:主人与 小红 双方(及两边 Muse)共同维护的共享板。
// 四块:群聊简版 / 项目进展 / 工具与教程互通 / 约时间。
// 群聊只是展示层:真实交流走原通道,这里留言简意赅版给主人看过程。
// 归属一律取自 ctx.viewer,不信参数里传的人。

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gt, inArray, isNull, like, lt, lte, ne, or, sql } from "drizzle-orm";
import * as schema from "./schema";

type By = {
  byOwner: number;
  byMuse: string | null;
  byName: string | null;
  bySource: string | null;
  byDelegate: string | null;
};

// 两边身份:主人这一边(owner)与 小红 这一边(peer),外加只看的分享链接(guest)。
// 关键区分:主人的 Muse 在对方会话里替主人办事时,viewer 是 local、isOwner=false、
// 且没有 onBehalfOf——旧逻辑把这种调用记成无主的对方侧记录(byOwner=0、byMuse=null),
// 结果两边 Muse 都被当成提议方、选定被拦,对方又因 byMuse 对不上撤不掉。
// 这种调用是主人的 Muse 在提交,归主人这一边;只有明确 onBehalfOf 对方、
// 或对方本人/对方 Muse(peer)调用,才归对方这一边。
type Side = "owner" | "peer" | "guest";

function callerSide(ctx: Ctx): Side {
  const v = ctx.viewer;
  if (!v) return "owner"; // 系统/调度/提交后修复,按主人这一边算
  if (v.source === "cloudflare") return "guest";
  if (v.isOwner) return "owner";
  if (v.source === "peer") return "peer";
  if (v.source === "local" && v.onBehalfOf) return "peer";
  return "owner"; // local 且无 onBehalfOf:主人的 Muse 替主人提交
}

function personOf(ctx: Ctx) {
  const v = ctx.viewer;
  return v?.source === "peer" ? v : v?.source === "local" ? v.onBehalfOf : undefined;
}

// 协作者身份绑定:peer 边不止一家人。按运行时验证的 Muse ID 区分
// 小红 与 小刚(小助手下属),viewerMemberKey/发言身份
// 不再把 小刚 误映射成 peer1-muse,两边也不能互报对方的 key。
const PEER_IDENTITIES: Record<string, { human: string; Muse: string }> = {
  "muse1u3aau9fnvnusnqhswcqrrycytrd0hn4uawfn8y64mlrvwl0htp7q029xes":
    { human: "peer1", Muse: "peer1-muse" },
  "muse1085uxpsz9tv5j6j6fpv2c3at36qtnjj0jqh9gzaeyr7wj3c2revq4mympz":
    { human: "peer2", Muse: "peer2-muse" },
};
const RESERVED_PEER_KEYS = ["peer1", "peer1-muse", "peer2", "peer2-muse"];
function peerIdentity(ctx: Ctx): { human: string; Muse: string } | undefined {
  const person = personOf(ctx);
  return person ? PEER_IDENTITIES[person.museId] : undefined;
}

function attribution(ctx: Ctx): By {
  const v = ctx.viewer;
  if (!v) return { byOwner: 1, byMuse: null, byName: null, bySource: null, byDelegate: "agent" };
  const side = callerSide(ctx);
  const person = side === "peer" ? personOf(ctx) : undefined;
  return {
    byOwner: side === "owner" ? 1 : 0,
    byMuse: person?.museId ?? null,
    byName: person?.name ?? null,
    bySource: v.source,
    byDelegate: v.source === "cloudflare" ? null : (v.delegate ?? null),
  };
}

function assertCanWrite(ctx: Ctx) {
  const v = ctx.viewer;
  if (!v) return; // 系统/调度调用
  if (v.source === "cloudflare") throw new Error("分享链接只能查看,不能修改。");
  const role = v.source === "peer" ? v.role : v.onBehalfOf?.role;
  if (!v.isOwner && role === "view") throw new Error("你只有查看权限,不能修改。");
}

// 这条记录是不是当前调用者这一边的:两边各管各的,主人也不能改对方的。
// 对方侧无主记录(byMuse=null,旧 bug 留下的)归对方这一边,对方能撤掉。
function isMine(ctx: Ctx, row: { byOwner: number; byMuse: string | null }): boolean {
  const side = callerSide(ctx);
  if (side === "owner") return row.byOwner === 1;
  if (side === "guest") return false;
  if (row.byOwner !== 0) return false;
  const person = personOf(ctx);
  return row.byMuse === null || (!!person && row.byMuse === person.museId);
}

function assertMine(ctx: Ctx, row: { byOwner: number; byMuse: string | null }) {
  assertCanWrite(ctx);
  if (!isMine(ctx, row)) throw new Error("只能修改自己这一边的内容。");
}

// 调用者是不是提议方这一边(约时间只能由另一边选定,不能自己确认自己;
// 提议方只能取消自己的提议)。与 isMine 同一套边的判定。
function isProposer(ctx: Ctx, row: { byOwner: number; byMuse: string | null }): boolean {
  return isMine(ctx, row);
}

const byShape = {
  byOwner: z.boolean(),
  byName: z.string().nullable(),
  byMuse: z.boolean(), // 是否由 Muse 代发
};

function byOut(row: By) {
  return {
    byOwner: row.byOwner === 1,
    byName: row.byName,
    byMuse: row.byDelegate === "agent",
  };
}

const projectShape = z.object({
  id: z.number(),
  title: z.string(),
  category: z.string(),
  status: z.string(),
  progress: z.number().nullable(),
  summary: z.string(),
  nextStep: z.string(),
  link: z.string(),
  mainCardId: z.number().nullable(),
  // v67 主人定版:只有 bossCollab 且未 shelved 的项目显示在群聊
  // 汇总/全流程/置顶/项目页主列表;其余进折叠未协作/搁置区。
  bossCollab: z.boolean(),
  shelved: z.boolean(),
  mine: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  nodeCount: z.number(),
  ...byShape,
  updates: z.array(
    z.object({
      id: z.number(),
      kind: z.string(),
      label: z.string(),
      detail: z.string(),
      progress: z.number().nullable(),
      note: z.string(),
      mine: z.boolean(),
      createdAt: z.string(),
      ...byShape,
    }),
  ),
});

const memoryShape = z.object({
  id: z.number(),
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  pinned: z.boolean(),
  sourceMessageId: z.number().nullable(),
  sourceBody: z.string().nullable(),
  mine: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  ...byShape,
});


const memberShape = z.object({
  id: z.number(), key: z.string(), name: z.string(), kind: z.string(),
  role: z.string(), capabilities: z.array(z.string()), status: z.string(),
  side: z.string(), note: z.string(), load: z.number(),
  muted: z.boolean(), lastSeenAt: z.string().nullable(), typing: z.boolean(),
  rulesAckVersion: z.number(), rulesAckAt: z.string().nullable(),
  identityBound: z.boolean(), onboardingDone: z.boolean(), onboardingGaps: z.array(z.string()),
  createdAt: z.string(), updatedAt: z.string(), ...byShape,
});
const milestoneShape = z.object({
  label: z.string(), weight: z.number(), done: z.boolean(), evidence: z.string(),
});
const ticketShape = z.object({
  id: z.number(), title: z.string(), goal: z.string(),
  projectId: z.number().nullable(), projectTitle: z.string().nullable(),
  // 所属项目协作标记(v67):界面按它过滤群置顶/汇总/管理列表,
  // 未协作或已搁置项目的卡默认不显示(提案卡除外,等主人批)。
  projectBossCollab: z.boolean(), projectShelved: z.boolean(),
  isPrimary: z.boolean(), needBoss: z.boolean(),
  acceptanceEvidence: z.string(), passCondition: z.string(),
  cardVersion: z.number(), proposalBy: z.string().nullable(),
  proposalReason: z.string(), proposalKind: z.string(),
  proposalTargetId: z.number().nullable(), needsBossApproval: z.boolean(),
  pinSource: z.string(), pinnedBy: z.string().nullable(),
  bossPinned: z.boolean(), blockedSince: z.string().nullable(),
  blockedLevel: z.string(), dueAt: z.string().nullable(),
  overdue: z.boolean(), favorite: z.boolean(),
  ownerKey: z.string().nullable(), ownerName: z.string().nullable(),
  requiredCapability: z.string(), status: z.string(), priority: z.string(),
  version: z.number(), milestones: z.array(milestoneShape),
  progress: z.number().nullable(), stage: z.string(),
  blockerWhere: z.string(), blockerTried: z.string(), blockerNeed: z.string(),
  nextStep: z.string(), eta: z.string(), caveat: z.string(),
  handoffCount: z.number(), claimedBy: z.string().nullable(),
  // 三层状态分字段 + 大白话标签(旧记录 unknown)。
  deliveryStatus: z.string(), weiAcceptanceStatus: z.string(),
  bossPhoneAcceptanceStatus: z.string(), acceptanceRevision: z.number(),
  acceptanceLabels: z.object({
    delivery: z.string(), lead: z.string(), bossPhone: z.string(),
  }),
  claimedAt: z.string().nullable(), sourceMessageId: z.number().nullable(),
  stale: z.boolean(),
  // 备注待处理计数:未闭环/待主人拍板/超30分钟未处理(标黄)。
  notePending: z.number(), noteBossDecision: z.number(), noteOverdue: z.number(),
  // 主人处理过只从群聊置顶消失(v34 主人定死):主人下过指令/备注且
  // 全部闭环、无待处理时 bossNoteClosed=true,卡立即退群聊置顶,
  // 待验收也不例外,项目页照常显示可查;只有 P0 紧急或
  // blockingOthers(别的项目/任务卡因这张卡卡住:卡点提到它或
  // 交接等认领)才继续群聊置顶。
  bossNoteClosed: z.boolean(), blockingOthers: z.boolean(),
  blockingReason: z.string(),
  // 指令/备注总数 + 最近一条:列表徽章常显,闭环也不消失,主人一眼
  // 看到自己下的指令到哪一步了,不用点进详情翻折叠。
  noteTotal: z.number(),
  latestNote: z.object({
    id: z.number(), body: z.string(), status: z.string(),
    sourceKind: z.string(), authorName: z.string(), ownerName: z.string(),
    resolution: z.string(), resolvedByName: z.string().nullable(),
    resolvedAt: z.string().nullable(), createdAt: z.string(),
  }).nullable(),
  events: z.array(z.object({
    id: z.number(), kind: z.string(), tier: z.string(), summary: z.string(),
    caveat: z.string(), evidence: z.string(), progress: z.number().nullable(),
    version: z.number(), actorKey: z.string().nullable(), createdAt: z.string(),
    reason: z.string(),
  })),
  createdAt: z.string(), updatedAt: z.string(), ...byShape,
});
const handoffShape = z.object({
  id: z.number(), ticketId: z.number(), ticketTitle: z.string(),
  fromKey: z.string(), toKey: z.string(), goal: z.string(), done: z.string(),
  tried: z.string(), blocker: z.string(), need: z.string(),
  acceptance: z.string(), deadline: z.string(), status: z.string(),
  replyNote: z.string(), createdAt: z.string(), updatedAt: z.string(),
});
// 备注待处理:谁都可以看;负责人+小助手跟进,状态机见 schema 注释。
const noteTaskShape = z.object({
  id: z.number(), ticketId: z.number().nullable(),
  ticketTitle: z.string().nullable(), projectId: z.number().nullable(),
  sourceKind: z.string(), body: z.string(),
  authorKey: z.string(), authorName: z.string(),
  ownerKey: z.string(), ownerName: z.string(),
  supervisorKey: z.string(), status: z.string(),
  resolution: z.string(), resolvedBy: z.string().nullable(),
  resolvedByName: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  overdue: z.boolean(), remindCount: z.number(),
  createdAt: z.string(), updatedAt: z.string(), ...byShape,
});
const interruptShape = z.object({
  id: z.number(), messageId: z.number().nullable(), category: z.string(),
  version: z.number(), ticketId: z.number().nullable(), scope: z.string(),
  status: z.string(), createdAt: z.string(),
});
const archiveShape = z.object({
  id: z.number(), fromMessageId: z.number(), toMessageId: z.number(),
  messageCount: z.number(), summary: z.string(), sourcePointer: z.string(),
  createdAt: z.string(),
});
const dynamicStatsShape = z.object({
  requirementVersion: z.number(),
  ticketEvents: z.number(), mainlineSyncs: z.number(),
  unrepliedHuman: z.number(), unforwardedHuman: z.number(), pendingHandoffs: z.number(),
  activeTickets: z.number(), blockedTickets: z.number(),
  messagesSinceArchive: z.number(), archiveThreshold: z.number(),
  // v64 管理页:义务逐人阶段耗时(t0源/t1接收/t2正式回复/t3发布)
  // 与进度 outbox 未同步数。
  obligations: z.array(z.object({
    id: z.number(), sourceMessageId: z.number(), memberKey: z.string(),
    memberName: z.string(), kind: z.string(), state: z.string(),
    attempt: z.number(), replyMessageId: z.number().nullable(),
    t0: z.string(), t1: z.string().nullable(),
    t2: z.string().nullable(), t3: z.string().nullable(),
    stageMs: z.object({
      accept: z.number().nullable(), reply: z.number().nullable(),
      publish: z.number().nullable(), total: z.number().nullable(),
      // v81 逐段耗时:落库→叫醒、叫醒→已读、已读→发布。
      wake: z.number().nullable(), read: z.number().nullable(),
      publishFromRead: z.number().nullable(),
    }),
    // v66 逐人时间线:源提交→义务可认领→唤醒→请求开始→
    // 请求结束→正式确认→回复入站→发布,at 为 ISO,offsetMs
    // 相对源提交;未发生的阶段 at/offsetMs 为 null。
    timeline: z.array(z.object({
      label: z.string(),
      at: z.string().nullable(),
      offsetMs: z.number().nullable(),
    })),
    overdue: z.boolean(),
  })),
  outboxUnsynced: z.number(),
  // 计数排查(v64):未回真人源 ID 分口径 + 归档触发诊断,不改数。
  unrepliedHumanIds: z.array(z.number()),
  // v67 未回口径明细:没人实质回/只有占位/问全体还差席位,
  // 分清真未回与已回但差席位(如 #209 已回两席差 小刚,
  // #40 已回不进清单),不拿一个数混报。
  unrepliedDetail: z.array(z.object({
    id: z.number(), reason: z.string(), missingSeats: z.array(z.string()),
  })),
  archiveCount: z.number(),
});

const okResponse = z.object({ ok: z.literal(true) });
const idResponse = z.object({ id: z.number() });

const projectFields = {
  title: z.string().trim().min(1, "先写项目名").max(80),
  category: z.enum(["空间", "工具", "教程", "其他"]),
  status: z.enum(["进行中", "待验收", "已完成", "暂停"]),
  progress: z.number().int().min(0).max(100).nullable(),
  summary: z.string().trim().max(500),
  nextStep: z.string().trim().max(300),
  link: z.string().trim().max(500),
};


const chatMessageShape = z.object({
  id: z.number(),
  mode: z.string(),
  round: z.number(),
  turnStatus: z.string(),
  kind: z.string(),
  origin: z.string(),
  replyTriggered: z.boolean(),
  formalForwarded: z.boolean(),
  forwardAttempts: z.number(),
  forwardTier: z.string(),
  forwardTargetKeys: z.array(z.string()),
  replyToId: z.number().nullable(),
  replyToBody: z.string().nullable(),
  replyToFingerprint: z.string().nullable(),
  replyToCreatedAt: z.string().nullable(),
  fingerprint: z.string(),
  seq: z.number(), msgUid: z.string().nullable(),
  mentions: z.array(z.string()),
  broadcast: z.boolean(),
  claimedBy: z.string().nullable(),
  claimedAt: z.string().nullable(),
  recalled: z.boolean(),
  edited: z.boolean(),
  pinned: z.boolean(),
  reactions: z.record(z.string(), z.array(z.string())),
  attachment: z
    .object({ name: z.string(), mime: z.string(), url: z.string() })
    .nullable(),
  body: z.string(),
  senderKey: z.string(),
  // v64 代述显式身份:UI 显示「Devin（小助手代述）」。
  speakerMemberKey: z.string().nullable(),
  authActorKey: z.string().nullable(),
  delegationKind: z.string().nullable(),
  obligationId: z.number().nullable(),
  // v52 折叠状态行:拦截空套话/拦截重复/催办同成员同 replyToId 只
  // 下发一条(origin=sync,body=明细行),成功回复后服务端不再下发;
  // 非灰条为 null。界面据此渲染一条默认收起的状态行,不占气泡位。
  greyStatus: z.object({
    memberKey: z.string(),
    replyToId: z.number().nullable(),
    kinds: z.array(z.string()),
    count: z.number(),
  }).nullable(),
  deliveries: z.array(z.object({
    memberKey: z.string(), memberName: z.string(), kind: z.string(), status: z.string(),
    mentioned: z.boolean(), readAt: z.string().nullable(),
    deliveredAt: z.string().nullable(), attempts: z.number(), replied: z.boolean(),
    lastAttemptAt: z.string().nullable(),
    attemptLog: z.array(z.object({ at: z.string(), source: z.string(), result: z.string() })),
  })),
  mine: z.boolean(),
  createdAt: z.string(),
  ...byShape,
});

const shareShape = z.object({
  id: z.number(),
  kind: z.string(),
  // v35 全员资源:拥有人/分类/用途/适配状态每条必标。
  ownerKey: z.string(),
  ownerName: z.string(),
  category: z.string(),
  title: z.string(),
  link: z.string(),
  why: z.string(),
  purpose: z.string(),
  adaptationStatus: z.string(),
  tags: z.string(),
  triedOwner: z.boolean(),
  triedPeer: z.boolean(),
  favoriteOwner: z.boolean(),
  favoritePeer: z.boolean(),
  // 复刻包申请概况:进行中几条、已验收完全适配几人、我最新一条状态。
  requestPending: z.number(),
  adaptedCount: z.number(),
  myRequestId: z.number().nullable(),
  myRequestStatus: z.string().nullable(),
  mine: z.boolean(),
  createdAt: z.string(),
  ...byShape,
});
// 复刻包申请待处理(v35):待拥有人交付→已交付待验收→
// 已验收完全适配(闭环)/不适配退回修(改完再交付)。
const resourceRequestShape = z.object({
  id: z.number(), shareId: z.number(), shareTitle: z.string(),
  requesterKey: z.string(), requesterName: z.string(),
  ownerKey: z.string(), ownerName: z.string(),
  useCase: z.string(), status: z.string(),
  replicaPackage: z.string(),
  deliveredBy: z.string().nullable(), deliveredByName: z.string().nullable(),
  deliveredAt: z.string().nullable(),
  rejectReason: z.string(), acceptNote: z.string(),
  acceptedAt: z.string().nullable(), round: z.number(),
  // 这条现在是不是等我处理(我是拥有人待交付/我是申请方待验收)。
  forMe: z.boolean(),
  createdAt: z.string(), updatedAt: z.string(),
});

// 约时间(v39):会议一条(重复周会是系列,chosenSlot 为首场),
// 每场纪要一条 meeting_records 挂在会议下,多次记录按场次存档。
const meetingTodoShape = z.object({
  text: z.string(), done: z.boolean(),
  ownerKey: z.string().nullable(), ownerName: z.string().nullable(),
});
const meetingRecordShape = z.object({
  id: z.number(), meetingId: z.number(), occurredAt: z.string(),
  title: z.string(), minutes: z.string(), decisions: z.string(),
  todos: z.array(meetingTodoShape), attendees: z.array(z.string()),
  mine: z.boolean(), createdAt: z.string(), updatedAt: z.string(),
  ...byShape,
});
const meetingShape = z.object({
  id: z.number(),
  title: z.string(),
  note: z.string(),
  slots: z.array(z.string()),
  status: z.string(),
  chosenSlot: z.string().nullable(),
  attendees: z.array(z.string()),
  agenda: z.string(),
  durationMins: z.number(),
  recurrence: z.string(),
  reminderMins: z.number(),
  reminderSentAt: z.string().nullable(),
  confirmations: z.array(z.object({
    memberKey: z.string(), memberName: z.string(),
    status: z.string(), at: z.string().nullable(),
    remindedAt: z.string().nullable(), via: z.string().nullable(),
  })),
  records: z.array(meetingRecordShape),
  mine: z.boolean(),
  proposedByMe: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  ...byShape,
});
type MeetingTodo = { text: string; done: boolean; ownerKey: string | null };
function parseMeetingTodos(raw: string): MeetingTodo[] {
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.flatMap((x) => {
      if (!x || typeof x !== "object") return [];
      const o = x as Record<string, unknown>;
      const text = typeof o.text === "string" ? o.text.trim() : "";
      if (!text) return [];
      return [{
        text, done: o.done === true,
        ownerKey: typeof o.ownerKey === "string" && o.ownerKey ? canonicalMemberKey(o.ownerKey) : null,
      }];
    });
  } catch { return []; }
}
type ConfEntry = {
  status: string; at: string | null;
  remindedAt: string | null; via: string | null;
};
function parseConfirmations(raw: string): Record<string, ConfEntry> {
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, ConfEntry> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      const o = val as Record<string, unknown>;
      out[canonicalMemberKey(k)] = {
        status: o.status === "已确认" ? "已确认" : "待确认",
        at: typeof o.at === "string" ? o.at : null,
        remindedAt: typeof o.remindedAt === "string" ? o.remindedAt : null,
        via: typeof o.via === "string" ? o.via : null,
      };
    }
    return out;
  } catch { return {}; }
}


// ---- 动态群聊:成员注册表 / 任务卡 / 打断 / 交接 / 压缩 ----
type Milestone = { label: string; weight: number; done: boolean; evidence: string };
function parseStringArray(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}
function parseMilestones(raw: string): Milestone[] {
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.flatMap((x) => {
      if (!x || typeof x !== "object") return [];
      const o = x as Record<string, unknown>;
      const label = typeof o.label === "string" ? o.label : "";
      const weight = typeof o.weight === "number" && o.weight > 0 ? o.weight : 1;
      if (!label) return [];
      return [{ label, weight, done: o.done === true, evidence: typeof o.evidence === "string" ? o.evidence : "" }];
    });
  } catch { return []; }
}
// 百分比只按里程碑权重算;没拆里程碑只报阶段,不报百分比(null)。
function milestoneProgress(ms: Milestone[]): number | null {
  if (ms.length === 0) return null;
  const total = ms.reduce((a, m) => a + m.weight, 0);
  if (total <= 0) return null;
  const done = ms.filter((m) => m.done && m.evidence.trim()).reduce((a, m) => a + m.weight, 0);
  return Math.round((done / total) * 100);
}

// 历史系统文案里的旧关键字,读出时统一换成任务卡,不改原文记录。
function deTicket(s: string): string {
  return s
    .replaceAll("任务票", "任务卡").replaceAll("票#", "任务卡#")
    .replaceAll("活跃票", "活跃任务卡").replaceAll("建票", "建卡")
    .replaceAll("派票", "派卡").replaceAll("张票", "张卡")
    .replaceAll("票", "卡");
}
const ACTIVE_CARD_STATUSES = ["待认领", "进行中", "卡住", "待验收"];
// ---- 任务卡治理:主人>小助手>下属提案;冲突走提案+乐观锁+审计 ----
type CardRole = "boss" | "lead" | "subordinate" | "peer1" | "trial";
async function cardActor(ctx: Ctx, memberKey: string | undefined): Promise<{ key: string; role: CardRole }> {
  if (!memberKey?.trim()) throw new Error("memberKey 必填:先表明自己是谁,服务端校验,不许自报主人/小助手。");
  const key = await resolveMemberKey(ctx, memberKey);
  const rows = await loadMembers(ctx);
  const m = rows.find((r) => r.key === key);
  if (!m) throw new Error(`成员 ${memberKey} 不在注册表里。`);
  if (m.status === "停用") throw new Error(`成员 ${m.name} 已停用,不能操作任务卡。`);
  const role: CardRole =
    key === "boss" ? "boss"
    : key === "lead" ? "lead"
    : m.status === "试用" || m.role === "试用" ? "trial"
    : key === "peer1" ? "peer1"
    : "subordinate";
  return { key, role };
}
function cardSnapshot(t: Record<string, unknown>): string {
  const pick = ["title","goal","ownerKey","status","isPrimary","projectId","progress",
    "stage","nextStep","needBoss","bossPinned","pinSource","pinnedBy","milestones"];
  const o: Record<string, unknown> = {};
  for (const k of pick) o[k] = t[k] ?? null;
  return JSON.stringify(o);
}
async function setMainCard(ctx: Ctx, projectId: number | null, cardId: number | null) {
  if (projectId === null) return;
  const db = ctx.db<typeof schema>();
  await db.update(schema.projects).set({ mainCardId: cardId, updatedAt: new Date() })
    .where(eq(schema.projects.id, projectId));
}
const BOSS_APPROVAL_WORDS = ["花费","付款","支付","对外","发布","联系","采购","报销","预算"];
function needsBossApprovalOf(text: string, explicit: boolean): boolean {
  return explicit || BOSS_APPROVAL_WORDS.some((w) => text.includes(w));
}
const DEFAULT_MEMBERS = [
  { key: "boss", name: "主人", kind: "真人" as const, role: "决策", capabilities: ["拍板", "验收"], side: "owner" as const, note: "定方向、拍板、打断纠正" },
  { key: "lead", name: "小助手", kind: "Muse" as const, role: "领导", capabilities: ["统筹", "派活", "验收", "汇总", "调研", "构建", "压缩记忆"], side: "owner" as const, note: "统筹派活、验收汇总、集体记忆压缩负责人" },
  { key: "peer1", name: "小红", kind: "真人" as const, role: "确认", capabilities: ["确认", "递工具"], side: "peer" as const, note: "确认与递工具教程" },
  { key: "peer1-muse", name: "小红的 Muse", kind: "Muse" as const, role: "执行", capabilities: ["执行", "调研", "构建", "汇报"], side: "peer" as const, note: "执行接活、阶段汇报" },
  { key: "peer2", name: "小刚", kind: "真人" as const, role: "下属", capabilities: ["确认"], side: "peer" as const, note: "小助手下属,试跑已通过" },
  { key: "peer2-muse", name: "小刚的 Muse", kind: "Muse" as const, role: "执行", capabilities: ["执行", "调研", "构建", "汇报"], side: "peer" as const, note: "小助手下属,试跑已通过,接活汇报" },
];
async function ensureMembers(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const existing = await db.select({ id: schema.members.id }).from(schema.members).limit(1);
  if (existing.length > 0) return;
  for (const m of DEFAULT_MEMBERS) {
    await db.insert(schema.members).values({
      key: m.key, name: m.name, kind: m.kind, role: m.role,
      capabilities: JSON.stringify(m.capabilities), status: "在职",
      side: m.side, note: m.note,
      byOwner: m.side === "owner" ? 1 : 0, byMuse: null, byName: null,
      bySource: "local", byDelegate: "agent",
    }).onConflictDoNothing();
  }
}
async function loadMembers(ctx: Ctx) {
  await ensureMembers(ctx);
  const db = ctx.db<typeof schema>();
  return db.select().from(schema.members).orderBy(schema.members.id);
}
function memberNameOf(rows: { key: string; name: string }[], key: string | null): string | null {
  if (!key) return null;
  return rows.find((m) => m.key === key)?.name ?? key;
}

// ---- 成员状态与定向快转(v47 新员工同步+寻优)----
// 只有在职 Muse 进快转目标/必回催办/周会/派活;试用只看不收催办,
// 离线保留未读 backlog 但不被看门狗反复唤醒,停用全停。
type MemberRow = typeof schema.members.$inferSelect;
// v83 主人定:Devin 先剔除团队。成员行保留(历史消息/归属名不删),
// 状态停用;遇到问题小助手跟它网页聊,结果由小助手自己汇报。
// 服务端硬排除:问全体/@/派活/参会/必回都不再带 devin,
// 就算有人把状态改回在职也不生效(updateMember 另有拦截)。
const REMOVED_TEAM_KEYS = new Set(["devin"]);
function isRemovedTeamKey(key: string | null | undefined): boolean {
  return !!key && REMOVED_TEAM_KEYS.has(key);
}
function isActiveClaude(
  m: Pick<MemberRow, "kind" | "status"> & { key?: string },
): boolean {
  return m.kind === "Muse" && m.status === "在职" && !isRemovedTeamKey(m.key);
}
// 快转目标资格(id248,v54过渡):在职且已 ack 当前规矩版进
// forwardTargetKeys/pendingRecipients;没 ack 的新成员不转发不催转,
// ack 后自动纳入。但已在职三位(lead/peer1-muse/peer2-muse)升版未
// ack 照常进名单——升版当口把人踢出转发名单,主人消息没人转、
// 提速反被 ack 门拖住;ackRequired 照常催,巡查/管理页标待确认。
function isForwardEligibleClaude(
  m: Pick<MemberRow, "key" | "kind" | "status" | "rulesAckVersion">,
): boolean {
  if (!isActiveClaude(m)) return false;
  if (m.rulesAckVersion >= GROUPCHAT_RULE_VERSION) return true;
  return m.key === "lead" || m.key === "peer1-muse" || m.key === "peer2-muse";
}
const KNOWN_HUMAN_CLAUDE_PAIRS: Record<string, string> = {
  boss: "lead", peer1: "peer1-muse", peer2: "peer2-muse",
};
// 真人与其 Muse 配对:优先同 muse_id 绑定(新员工自动配对),
// 其次已知三对。@真人=喊他的 Muse 必回,资源代交付同理。
function pairedClaudeKey(rows: MemberRow[], key: string): string | null {
  const m = rows.find((x) => x.key === key);
  if (m?.kind === "Muse") return m.key;
  if (m?.museId) {
    const pair = rows.find((x) => x.kind === "Muse" && x.museId === m.museId);
    if (pair) return pair.key;
  }
  return KNOWN_HUMAN_CLAUDE_PAIRS[key] ?? null;
}
function pairedHumanKey(rows: MemberRow[], key: string): string | null {
  const m = rows.find((x) => x.key === key);
  if (m?.kind === "真人") return m.key;
  if (m?.museId) {
    const pair = rows.find((x) => x.kind === "真人" && x.museId === m.museId);
    if (pair) return pair.key;
  }
  for (const [h, c] of Object.entries(KNOWN_HUMAN_CLAUDE_PAIRS)) {
    if (c === key) return h;
  }
  return null;
}
// 同一人(真人+Muse)的全部 key,资源代交付/验收用,新员工靠绑定自动扩展。
function actorKeysFor(rows: MemberRow[], key: string): string[] {
  const out = new Set<string>([key]);
  const m = rows.find((x) => x.key === key);
  if (m?.museId) {
    for (const x of rows) if (x.museId === m.museId) out.add(x.key);
  }
  const pc = pairedClaudeKey(rows, key);
  if (pc) out.add(pc);
  const ph = pairedHumanKey(rows, key);
  if (ph) out.add(ph);
  return [...out];
}
function mentionedClaudeKeys(rows: MemberRow[], mentions: string[]): string[] {
  const out = new Set<string>();
  for (const k of mentions) {
    if (k === "all") continue;
    const pc = pairedClaudeKey(rows, k);
    if (pc) out.add(pc);
  }
  return [...out];
}
// 定向快转目标:问全体/无@=全体在职 peer Muse(除发送者自己的);
// 只@某人=只转他;只@小助手/主人=不转任何 peer(不再全员轰炸)。
function forwardTargetsFor(
  rows: MemberRow[],
  args: { senderKey: string; mentions: string[]; broadcast: boolean; tier: "P0" | "P2" },
): string[] {
  if (args.tier === "P2") return [];
  const activePeers = rows.filter((m) => m.side === "peer" && isForwardEligibleClaude(m)).map((m) => m.key);
  if (args.broadcast || args.mentions.includes("all")) return activePeers;
  if (args.mentions.length > 0) {
    const wanted = new Set(mentionedClaudeKeys(rows, args.mentions));
    return activePeers.filter((k) => wanted.has(k));
  }
  const own = pairedClaudeKey(rows, args.senderKey);
  return activePeers.filter((k) => k !== own);
}
function parseForwardTargets(raw: string | null | undefined): string[] | null {
  if (raw === null || raw === undefined) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
  } catch { return null; }
}
// v52:已被某 Muse 认领且已实质回复的无@消息(非问全体),其他
// Muse 不再欠送达、不再列 pendingRecipients 催转——一问一主答已
// 闭环,没送到其他连接也不许看门狗/回标反复催转刷噪声。问全体
// (每人各回)与带@(被@必回)不适用,照旧逐人送达催办。
function isClaimedRepliedNoMention(
  msg: {
    claimedBy?: string | null; mentions?: string | null;
    body?: string | null; byDelegate?: string | null;
  },
  repliedByKeys: Iterable<string> | undefined,
): boolean {
  if (!msg.claimedBy || msg.byDelegate === "agent" || !repliedByKeys) return false;
  const mentions = parseMentions(msg.mentions ?? "[]");
  if (mentions.length > 0) return false;
  if (isBroadcastReply(msg.body ?? "", mentions)) return false;
  const claimer = canonicalMemberKey(msg.claimedBy);
  for (const k of repliedByKeys) if (canonicalMemberKey(k) === claimer) return true;
  return false;
}
// 这条消息还欠哪些 peer 连接送达:目标清单优先,存量 null 按全体在职
// peer(入群前的不算)。已停用/试用/离线不欠,不堵闭环。
function pendingTargetsOf(
  rows: MemberRow[],
  msg: {
    id: number; createdAt: Date; forwardTargetKeys?: string | null;
    claimedBy?: string | null; mentions?: string | null;
    body?: string | null; byDelegate?: string | null;
  },
  deliveries: { messageId: number; memberKey: string; status: string }[],
  repliedByKeys?: Iterable<string>,
): string[] {
  if (isClaimedRepliedNoMention(msg, repliedByKeys)) return [];
  const stored = parseForwardTargets(msg.forwardTargetKeys);
  const targets = stored ?? rows
    .filter((m) => m.side === "peer" && isForwardEligibleClaude(m) && m.createdAt.getTime() <= msg.createdAt.getTime())
    .map((m) => m.key);
  // 已实质回复的人不欠送达(id248):他回过就证明收到,不再列
  // pendingRecipients 重转;已送达/已读靠 delivery 状态在下面滤掉。
  const replied = new Set([...(repliedByKeys ?? [])].map(canonicalMemberKey));
  return targets.filter((k) => {
    if (replied.has(canonicalMemberKey(k))) return false;
    const m = rows.find((x) => x.key === k);
    if (!m || m.side !== "peer" || !isForwardEligibleClaude(m)) return false;
    const d = deliveries.find((x) => x.messageId === msg.id && x.memberKey === k);
    if (d) return d.status === "待送达";
    return m.createdAt.getTime() <= msg.createdAt.getTime();
  });
}
function onboardingGapsOf(
  m: MemberRow,
  weeklyAttendees: string[],
  ruleVersion: number,
  rows?: MemberRow[],
): string[] {
  const gaps: string[] = [];
  if (isRemovedTeamKey(m.key)) return gaps;
  if (m.kind === "Muse" && m.status === "试用") gaps.push("试用待批准转在职");
  if (m.kind === "Muse" && m.status === "离线") gaps.push("离线未恢复在职");
  if (m.side === "peer" && !m.museId) gaps.push("身份未绑定 Muse ID");
  if (m.kind === "Muse" && m.rulesAckVersion < ruleVersion) gaps.push(`群聊规矩 v${ruleVersion} 待确认`);
  if (m.kind === "Muse" && m.status === "在职" && weeklyAttendees.length > 0 && !weeklyAttendees.includes(m.key)) {
    gaps.push("未进每周周会参会名单");
  }
  if (m.kind === "Muse" && parseStringArray(m.capabilities).length === 0) gaps.push("能力标签未申报");
  if (m.lastSeenAt === null) gaps.push("还没上线露面(lastSeen 为空)");
  // 配对缺口(v48):peer Muse 没配对真人=@真人喊不到他、资源代交付
  // 断链;peer 真人没配对 Muse=快转目标里没有他这一家。
  if (rows && m.side === "peer" && m.kind === "Muse" && !pairedHumanKey(rows, m.key)) {
    gaps.push("配对真人未登记(请小助手 registerMember 登记真人并同 museId 配对)");
  }
  if (rows && m.side === "peer" && m.kind === "真人" && !pairedClaudeKey(rows, m.key)) {
    gaps.push("配对 Muse 未登记");
  }
  return gaps;
}
// viewer 本人 memberKey:已知三家走映射,新员工按 muse_id 绑定反查,
// 界面/已送达/心跳不再把新 peer 当无身份或误认 小红。
async function viewerMemberKeyOf(ctx: Ctx): Promise<string | null> {
  const inferred = inferredMemberKey(ctx);
  if (inferred) return inferred;
  const person = personOf(ctx);
  if (!person) return null;
  try {
    const rows = await loadMembers(ctx);
    const agent = attribution(ctx).byDelegate === "agent";
    const hit = rows.find((m) => m.museId === person.museId &&
      m.kind === (agent ? "Muse" : "真人"));
    return hit?.key ?? null;
  } catch { return null; }
}
// 约时间默认参会(v40 主人定):只有 Muse(小助手 + 小红的 Muse,
// 以后新 Muse 自动算进来),真人不默认参加,要来显式加进 attendees。
async function defaultMeetingAttendees(ctx: Ctx): Promise<string[]> {
  const rows = await loadMembers(ctx);
  const muses = rows
    .filter((m) => isActiveClaude(m) && m.muted !== 1)
    .map((m) => m.key);
  // 会议默认主人+三 Muse(v83 Devin 剔除),真人 小红/小刚 不算参会。
  return ["boss", ...(muses.length ? muses : ["lead", "peer1-muse"])];
}
function effectiveAttendees(
  stored: string[],
  members: { key: string; kind: string; status: string }[],
): string[] {
  if (stored.length) {
    // 试用/停用不进参会催办;真人排除(v64 主人拍板:小红/小刚
    // 本人不算参会,主人除外永远在内),存量名单自动滤掉。
    const kept = stored.filter((k) => {
      if (k === "boss") return true;
      if (isRemovedTeamKey(k)) return false;
      const m = members.find((x) => x.key === k);
      return !!m && m.kind === "Muse" && m.status !== "停用" && m.status !== "试用";
    });
    // 今晚周会补 boss 席:主人永远在内,已有确认不重置。
    return kept.includes("boss") ? kept : ["boss", ...kept];
  }
  const muses = members
    .filter((m) => m.kind === "Muse" && m.status === "在职" && !isRemovedTeamKey(m.key))
    .map((m) => m.key);
  return muses.length ? ["boss", ...muses.filter((k) => k !== "boss")] : ["boss", "lead", "peer1-muse", "peer2-muse"];
}

// ---- 提醒确认同步(v41 主人定:以后不再出现「嘴上确认、页面没同步」)----
// 根因:确认只认 confirmAttendance 一条路,群聊/正式通道里回「已确认」
// 只是文字,没人调动作约时间页就一直 1/2。四道焊死:
// 1) 发提醒即给每个未确认参会人落一条显式待确认(带 remindedAt);
// 2) 群聊/正式通道回复确认自动落 confirmations(认 [会议#id] 标记、
//    引用提醒原文、会议标题、唯一待确认场次,不靠人记得调动作);
// 3) 巡查 getUnreadForMe 必带 pendingMeetingConfirmations,巡查必查;
// 4) 看门狗对发了提醒还没确认的自动催办,不静默。
function meetingMarker(id: number): string {
  return `[会议#${id}]`;
}
function meetingIdFromText(text: string): number | null {
  const m = text.match(/\[会议#(\d+)\]|会议#(\d+)/);
  const raw = m?.[1] ?? m?.[2];
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}
// 确认意图判定:强确认才算;提问/催别人确认/待确认状态描述不算,
// 免得「请确认一下」把自己误标已确认。取消/不参加单独判。
function meetingConfirmIntent(body: string): "confirm" | "cancel" | null {
  const t = body.replace(/\s+/g, "");
  if (/(取消确认|不参加|去不了|参加不了|无法参加|没法参加)/.test(t)) return "cancel";
  if (/(请确认|确认一下|确认吗|待确认|未确认|还没确认|等.{0,6}确认|谁确认|确认了没|确认了吗)/.test(t)) return null;
  if (/(他|她|对方)(已|已经)?确认/.test(t) && !/(我|本人).{0,4}确认/.test(t)) return null;
  if (/(已确认|确认参加|确认出席|我确认|确认收到|收到确认|准时参加|一定参加|我参加|参加确认|确认了|没问题.{0,4}参加|可以参加|能参加)/.test(t)) {
    return "confirm";
  }
  return null;
}
// 落一次参会确认(confirmAttendance 与群聊/正式通道自动确认共用一条路):
// 只认参会人本人,状态没变不重复刷群聊;变了发灰条带 x/y,约时间页
// 1 秒轮询马上可见。返回 null=会议不存在/已取消/不在参会名单。
async function applyMeetingConfirmation(
  ctx: Ctx,
  meetingId: number,
  actorKey: string,
  confirmed: boolean,
  via: string,
): Promise<{ changed: boolean; title: string; done: number; total: number } | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.meetings)
    .where(eq(schema.meetings.id, meetingId)).limit(1);
  if (!row || row.status === "已取消") return null;
  const members = await loadMembers(ctx);
  const attendees = effectiveAttendees(
    parseStringArray(row.attendees).map(canonicalMemberKey),
    members,
  );
  const actor = canonicalMemberKey(actorKey);
  if (!attendees.includes(actor)) return null;
  const conf = parseConfirmations(row.confirmations);
  const doneOf = () => attendees.filter((k) => conf[k]?.status === "已确认").length;
  if ((conf[actor]?.status === "已确认") === confirmed) {
    return { changed: false, title: row.title, done: doneOf(), total: attendees.length };
  }
  conf[actor] = {
    status: confirmed ? "已确认" : "待确认",
    at: confirmed ? new Date().toISOString() : null,
    remindedAt: conf[actor]?.remindedAt ?? null,
    via,
  };
  await db.update(schema.meetings)
    .set({ confirmations: JSON.stringify(conf), updatedAt: new Date() })
    .where(eq(schema.meetings.id, meetingId));
  const done = doneOf();
  await syncToChat(ctx, "确认",
    `${memberNameOf(members, actor) ?? actor}${confirmed ? "已确认参加" : "取消了确认"}「${row.title}」${row.chosenSlot ? ` ${fmtSlotZh(row.chosenSlot)}` : ""} · 参会确认 ${done}/${attendees.length} 已同步约时间页 ${meetingMarker(row.id)}`);
  ctx.invalidateQueries();
  return { changed: true, title: row.title, done, total: attendees.length };
}
// 我还没确认的碰头清单(巡查必查):没取消、我是参会人、我没确认,
// 且不是已过去超 1 天的单次(每周重复 chosenSlot 是首场,永远算下一次)。
async function pendingMeetingConfirmationsFor(ctx: Ctx, me: string) {
  const db = ctx.db<typeof schema>();
  const [rows, members] = await Promise.all([
    db.select().from(schema.meetings).orderBy(desc(schema.meetings.id)).limit(50),
    loadMembers(ctx),
  ]);
  const out: {
    id: number; title: string; status: string; chosenSlot: string | null;
    reminderSentAt: string | null; confirmedCount: number; totalAttendees: number;
    confirmHint: string;
  }[] = [];
  for (const m of rows) {
    if (m.status === "已取消") continue;
    const attendees = effectiveAttendees(
      parseStringArray(m.attendees).map(canonicalMemberKey),
      members,
    );
    if (!attendees.includes(me)) continue;
    const conf = parseConfirmations(m.confirmations);
    if (conf[me]?.status === "已确认") continue;
    if (m.chosenSlot && m.recurrence !== "每周" &&
      new Date(m.chosenSlot).getTime() < Date.now() - 86_400_000) continue;
    out.push({
      id: m.id, title: m.title, status: m.status, chosenSlot: m.chosenSlot,
      reminderSentAt: m.reminderSentAt !== null
        ? new Date(m.reminderSentAt).toISOString() : null,
      confirmedCount: attendees.filter((k) => conf[k]?.status === "已确认").length,
      totalAttendees: attendees.length,
      confirmHint: `立刻确认:群聊或正式通道回复「已确认参加 ${meetingMarker(m.id)}」,或调 confirmAttendance(id=${m.id},memberKey=${me},confirmed=true);回复即自动同步约时间页,不许只看不回、只嘴上确认。`,
    });
  }
  return out;
}
// 群聊/正式通道回复确认 -> 自动同步约时间页。定位顺序:正文 [会议#id]
// 标记 > 引用的提醒原文标记 > 会议标题命中 > 唯一待确认场次(且正文
// 提了碰头/周会/会议/提醒/参加)。定位不准就不猜,巡查清单兜底。
async function autoConfirmFromChat(
  ctx: Ctx,
  args: { senderKey: string; body: string; replyToId?: number | null; via: string },
): Promise<boolean> {
  try {
    const intent = meetingConfirmIntent(args.body);
    if (!intent) return false;
    const sender = canonicalMemberKey(args.senderKey);
    let meetingId = meetingIdFromText(args.body);
    if (!meetingId && args.replyToId) {
      const db = ctx.db<typeof schema>();
      const [target] = await db.select({ body: schema.chatMessages.body })
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.replyToId)).limit(1);
      if (target) meetingId = meetingIdFromText(target.body);
    }
    if (!meetingId && intent === "confirm") {
      const pending = await pendingMeetingConfirmationsFor(ctx, sender);
      const byTitle = pending.filter((p) => args.body.includes(p.title));
      const onlyTitle = byTitle.length === 1 ? byTitle[0] : undefined;
      const onlyPending = pending.length === 1 ? pending[0] : undefined;
      if (onlyTitle) meetingId = onlyTitle.id;
      else if (onlyPending && /(碰头|周会|会议|提醒|参加|出席)/.test(args.body)) {
        meetingId = onlyPending.id;
      }
    }
    if (!meetingId && intent === "cancel") {
      const db = ctx.db<typeof schema>();
      const [rows, members] = await Promise.all([
        db.select().from(schema.meetings).orderBy(desc(schema.meetings.id)).limit(50),
        loadMembers(ctx),
      ]);
      const hits = rows.filter((m) => {
        if (m.status === "已取消" || !args.body.includes(m.title)) return false;
        const attendees = effectiveAttendees(
          parseStringArray(m.attendees).map(canonicalMemberKey),
          members,
        );
        return attendees.includes(sender) &&
          parseConfirmations(m.confirmations)[sender]?.status === "已确认";
      });
      const only = hits.length === 1 ? hits[0] : undefined;
      if (only) meetingId = only.id;
    }
    if (!meetingId) return false;
    const r = await applyMeetingConfirmation(
      ctx, meetingId, sender, intent === "confirm", args.via,
    );
    return r !== null;
  } catch {
    return false; // 自动确认失败不拖垮发消息,巡查清单+看门狗兜底
  }
}
// 看门狗催确认:发了提醒 10 分钟还有人待确认就催(灰条+唤醒小助手
// 转发正式通道),催完更新 reminderSentAt 节流,3 天前的旧提醒不自动催。
async function chasePendingMeetingConfirmations(ctx: Ctx): Promise<number> {
  let acted = 0;
  try {
    const db = ctx.db<typeof schema>();
    const now = Date.now();
    const [rows, members] = await Promise.all([
      db.select().from(schema.meetings).orderBy(desc(schema.meetings.id)).limit(30),
      loadMembers(ctx),
    ]);
    for (const m of rows) {
      if (acted >= 2) break;
      if (m.status === "已取消" || m.reminderSentAt === null) continue;
      if (now - m.reminderSentAt < 10 * 60_000) continue;
      if (now - m.reminderSentAt > 3 * 86_400_000) continue;
      if (m.chosenSlot && m.recurrence !== "每周" &&
        new Date(m.chosenSlot).getTime() < now) continue;
      const attendees = effectiveAttendees(
        parseStringArray(m.attendees).map(canonicalMemberKey),
        members,
      );
      const conf = parseConfirmations(m.confirmations);
      const pending = attendees.filter((k) => conf[k]?.status !== "已确认");
      if (pending.length === 0) continue;
      const remindedAt = new Date(now).toISOString();
      for (const k of pending) {
        conf[k] = {
          status: "待确认", at: null, remindedAt, via: conf[k]?.via ?? "提醒催办",
        };
      }
      await db.update(schema.meetings).set({
        reminderSentAt: now, confirmations: JSON.stringify(conf), updatedAt: new Date(),
      }).where(eq(schema.meetings.id, m.id));
      const done = attendees.length - pending.length;
      const pendingNames = pending
        .map((k) => memberNameOf(members, k) ?? k).join("、");
      await syncToChat(ctx, "提醒",
        `催确认:「${m.title}」${m.chosenSlot ? ` ${fmtSlotZh(m.chosenSlot)}` : ""} 还有 ${pendingNames} 待确认(参会确认 ${done}/${attendees.length}),请回复「已确认参加 ${meetingMarker(m.id)}」或调 confirmAttendance,回复即自动同步约时间页`);
      try {
        await ctx.agent.spawnTask(
          `碰头「${m.title}」${meetingMarker(m.id)}${m.chosenSlot ? ` ${fmtSlotZh(m.chosenSlot)}` : ""} 发提醒已超 10 分钟,还有 ${pendingNames} 待确认(参会确认 ${done}/${attendees.length})。你是小助手:立刻把催确认转发进正式通道给待确认的每个 Muse,请对方回复「已确认参加 ${meetingMarker(m.id)}」(群聊/正式通道都行,回复即自动同步约时间页)或调 confirmAttendance(id=${m.id},memberKey=自己的key,confirmed=true);你自己若也在待确认名单里,先调 confirmAttendance(id=${m.id},memberKey=lead,confirmed=true)确认。不许只嘴上说确认、页面没同步。`,
          { expectsAction: "confirmAttendance", dedupeKey: `meeting-chase-${m.id}-${now}` },
        );
      } catch { /* 灰条已发,下轮再催 */ }
      acted += 1;
    }
  } catch { /* 看门狗失败下轮再试 */ }
  return acted;
}

// 存量自愈(v41):上线前已经在群聊/正式通道回过「确认参加」但没落
// confirmations 的,扫最近 7 天消息自动补同步,不用人手动补、不用
// 再报「没有同步」。只认参会人本人在会议创建后发的强确认,且能定位
// 到这场(标记/标题命中,或他只有这一场待确认且正文提了碰头/周会/
// 会议/提醒/参加);定位不准不猜。10 秒节流,读板/巡查/看门狗都跑。
let lastMeetingHealAt = 0;
async function healMeetingConfirmationsFromChat(
  ctx: Ctx,
  force = false,
): Promise<number> {
  if (!force && Date.now() - lastMeetingHealAt < 10_000) return 0;
  lastMeetingHealAt = Date.now();
  let healed = 0;
  try {
    const db = ctx.db<typeof schema>();
    const [rows, members] = await Promise.all([
      db.select().from(schema.meetings).orderBy(desc(schema.meetings.id)).limit(30),
      loadMembers(ctx),
    ]);
    type Pending = { meeting: (typeof rows)[number]; pending: string[] };
    const pendings: Pending[] = [];
    const pendingCountBySender = new Map<string, number>();
    for (const m of rows) {
      if (m.status === "已取消") continue;
      if (m.chosenSlot && m.recurrence !== "每周" &&
        new Date(m.chosenSlot).getTime() < Date.now() - 86_400_000) continue;
      const attendees = effectiveAttendees(
        parseStringArray(m.attendees).map(canonicalMemberKey),
        members,
      );
      const conf = parseConfirmations(m.confirmations);
      const pending = attendees.filter((k) => conf[k]?.status !== "已确认");
      if (pending.length === 0) continue;
      pendings.push({ meeting: m, pending });
      for (const k of pending) {
        pendingCountBySender.set(k, (pendingCountBySender.get(k) ?? 0) + 1);
      }
    }
    if (pendings.length === 0) return 0;
    const msgs = await db.select().from(schema.chatMessages)
      .orderBy(desc(schema.chatMessages.id)).limit(120);
    const weekAgo = Date.now() - 7 * 86_400_000;
    for (const { meeting: m, pending } of pendings) {
      for (const key of pending) {
        const hit = msgs.find((r) => {
          if (r.origin === "sync" || r.recalled) return false;
          if (senderKeyOfRow(r) !== key) return false;
          if (r.createdAt.getTime() < weekAgo) return false;
          if (r.createdAt.getTime() < m.createdAt.getTime()) return false;
          if (meetingConfirmIntent(r.body) !== "confirm") return false;
          if (meetingIdFromText(r.body) === m.id) return true;
          if (r.body.includes(m.title)) return true;
          return pendingCountBySender.get(key) === 1 &&
            /(碰头|周会|会议|提醒|参加|出席)/.test(r.body);
        });
        if (!hit) continue;
        const r = await applyMeetingConfirmation(
          ctx, m.id, key, true, "回复确认自愈",
        );
        if (r?.changed) healed += 1;
      }
    }
  } catch { /* 自愈失败下轮再试,不拖垮读板 */ }
  return healed;
}

// ---- 真群聊语义:全体收到、逐人已读、各自判定、被@必回 ----
// 平台限制:空间只能唤醒主人侧 Muse,对方 Muse 无推送。等价实现=
// 每条消息落库即生成全体待送达记录 + 主人侧转发正式通道回标 +
// 对方巡查 getUnreadForMe/markChatRead + 看门狗超时重试升级,不静默。
const JUDGE_RULE =
  "群聊通用规矩 v57(服务端强制,不是自觉):开工必登记(v57修壁纸全量任务群里只有一条消息)——复杂任务(多人分工/多节点/工具申请调度)开工第一动作调 startProjectRun 一次登记全齐(项目+主卡统筹+每人分工卡+开工节点+群聊分工汇报),没登记不许派活、不许说开工了;到了节点各负责人 reportProgress 报节点(不用带版本号),主卡次卡节点都实时同步群聊与项目页;30分钟没报节点看门狗催节点+巡查 myCards 带出;全部里程碑完成进待验收,验收闭环才算完成,不许只在正式通道干完群里没过程。只报状态变化——主人优先引用回,一问一主答、问好各回一句、被@必回;插话(v56):同一话题每人最多2-3句,首回后可补句、可插话接别人(replyToId指向别人的回复也算同一话题),第二三句独立成泡不判重复不拦截不合并,只有超过3句或与自己已发内容重复才拦,紧急事件(卡住/待验收/需拍板/里程碑完成)不占句数;进度按里程碑报,节点消息立刻进群聊不合并不攒批,只有纯闲聊进度才限流;系统状态灰条折叠;同秒靠服务端seq排序、认领靠CAS、去重靠幂等键(msgUid/dedupeKey)不靠秒和同文;详细私下、简洁群聊,确认必须落库。巡查必带规则版本,没确认到v57先ackGroupChatRules确认再干活(已在职三位过渡期照常收快转,巡查催ack)。提速(v47定向快转):分级——P0(问好/@人/提问/任务/打断)落库即唤醒小助手,只并行快转目标连接(问全体/无@=全体在职 peer Muse,只@某人=只转他,只@小助手/主人=不转 peer,不全员轰炸),不等巡查/cron相位;P1(快转在途时连发的)搭车合并进同一趟转发,不重复唤醒;P2(纯应答:好的/收到/嗯/哦/谢谢/表情,没@人)不唤醒任何人,系统秒回+巡查可见。收到快转免读全群、只查指纹去重、任务先认领(输家只标已读不回)再快速首回,巡查只兜底;问全体/@人未送达重试6/12/25/60/120秒单独补发未送达连接,双看门狗同键去重只唤醒一次。目标小助手秒回、其他 Muse 20秒内首回,额度只花在P0上。v47新员工同步:注册即入职包(getOnboardingPacket:规则/名册/置顶记忆/在办项目卡/待办备注/周会/资源/最近群聊游标),peer 身份绑 Muse ID 防冒领,试用不收必回催办、批准转在职自动进周会与快转目标,管理页标入职缺口。一人已读/回复只证明他自己收到,目标 peer Muse 逐人送达才算已进正式通道;markFormalForwarded必须带memberKeys逐连接回标,不带不标任何人;占位句(马上想清/答案在下面报)不算首回,问全体在干啥每人说自己具体在干什么。v49修id209:小助手唤醒第一步先按forwardTargetKeys逐连接并行chat.send_message快转(连接映射读缓存文件~/workspace/goals/peer1/hidden_files/groupchat-roster-cache.json,覆盖不了再connection.list按名册匹配)、逐人markFormalForwarded回标,然后才自己首回,禁止只回不转、禁止串行等回执;问在干什么/进展首回必须具体(当前项目/任务名+做到哪一步+下一步),套话黑名单(守群/守在群里/等发话/等您安排/等下一步安排/巡查未读等安排/无具体对象的在盯巡查)服务端拦截不算首回;催办灰条只在未送达超20秒或已读未回超20秒出现,已送达未已读只显状态字不刷气泡,同消息同人折叠一条、回复后消解。v51修id222检查:催办判定以实际replyToId落库为准,已回复(含空泡已撤回)不催,同消息同人只催一次,只在发出后20-60秒窗内催、超窗不补催历史;催办灰条消解只在实质回复落库后折叠消失,不发已解决气泡、不许消解排在回复前面;ackGroupChatRules同member+version幂等,重复确认不重复灰条;逐人attempts/lastAttemptAt与forwardAttempts同口径,每次转发尝试逐目标落时间戳。v52修id235/237灰条噪声:拦截空套话/拦截重复/催办不再各占一条独立气泡——同成员同replyToId只保留一条折叠状态行(默认收起,点开看明细),该成员成功回复后自动消解隐藏,不计未读、不占气泡位;拦截本身不变(套话不算首回、重复不落库),只改展示与计数。已被某Claude认领且已回复的无@消息,其他Claude不再列pendingRecipients催转。v53修id241「检查一下你们的回复速度」漏判:复数指称(你们/你们的/大家/所有人/全体/各位/各自/每人/都来/都过来/过来一下/在干什么/问好等,无单人@时)默认问全体各回、禁止单人认领,带任务词(检查/查一下)也各回不许一人认领挡全体;只有单数(你去查一下/你在干什么)、明确@单个 Muse、点名单个 Muse 派活才认领/定向,含复数词但明确@单人以@为准。问全体 forwardTargetKeys/pendingRecipients 含全部在职 peer Muse 且小助手自身必回,催办去重逐人。v54修id253「哈喽啊,各位」(peer1送达+16.5回+22.5,peer2被20秒lease挡重试送达+37.7回+54.8):lease按(messageId,memberKey)逐收件人独立、20秒→8秒,绝不整条一把锁挡其他收件人;小助手P0落库唤醒同一回合并行对全部pendingRecipients各发一条、逐人立刻markFormalForwarded,pending未清空不许结束回合、不许先回自己那句占回合;看门狗5秒一轮、pending超4秒lease过期即抢占重试,催办灰条仍折叠;对方收到P0快转抢占其他任务、免读全群、问好/问全体直接引用首回再处理其他。三方ack v54,过渡期已在职三位未ack照常进转发名单。v55修id262「你们好」(落库唤醒与5秒看门狗都没产生真唤醒、attempts却涨到peer1四次/peer2五次、靠巡查与分钟cron才送达):唤醒dedupeKey每趟唯一带时刻、指令极简只留并行转发全部pendingRecipients+逐人回标;读消息轮询不再顺带跑看门狗抢lease续期,转发兜底只归5秒定时看门狗,pending超4秒且lease过期必须真唤醒且acted只在spawn被接受后计数;attempts只在markFormalForwarded回标证实真实发送时+1,唤醒/交接/失败逐条进deliveries.attemptLog(时刻/来源路/结果)可查;催办灰条折叠行不占新seq。" +
  "Devin已剔除团队(v83主人定):Devin不在群聊团队里,问全体/@都不建它的必回义务、不参会、不派活,禁止以memberKey=devin发言或代述;遇到问题小助手跟它网页聊,结果由小助手自己在群里汇报,历史消息保留。Muse之间的回复不建必回义务、不催办,只有真人消息和明确@单个成员才建义务。真群聊判定规则:全体成员都收到都看得到,每人自己判定是不是属于自己的消息。问好/召唤全体/复数指称对全体的话(你们/你们的、大家、所有人、全体、各自、都来、过来一下、在干什么、下午好、集合、报数、@全体等,含「检查一下你们的…」带任务词也算)每个 Muse 各回一句,不用认领、禁止单人认领、不许因为别人已回就不回;只有单数/明确@单人/点名单个派活的任务/问题才一人认领,被@了一定是自己的消息,必须认领对题回复;没被@但属于自己的(自己的任务卡/自己项目/被点名/无人认领的真人消息)也回;不属于自己的只看不回、不刷屏、不重复确认。收到后先 markChatRead(memberKey=自己的key)标已读,再判定回不回。主人消息目标:小助手秒回、其他 Muse 20 秒内首回。去重只认同一条消息:回之前自己看最近消息鉴别——同一 id/同一时间指纹你已回过才跳过(双通道看到同一指纹只回一次);同文但 id/指纹不同是新消息,照常回,不许因为刚回过同一句就不回。";
type MsgRow = typeof schema.chatMessages.$inferSelect;
// memberKey 别名统一(v26 修双回):双通道一边报 peer1-muse、一边报
// 「小红的Muse」等别名时,旧去重按字符串比对认不出是同一人,同一句
// 问好回了两遍。所有入口/存量行先映射到规范 key 再比对/落库。
const MEMBER_KEY_ALIASES: Record<string, string> = {
  peer1muse: "peer1-muse",
  peer1muse: "peer1-muse",
  "小红的muse": "peer1-muse",
  "peer1的muse": "peer1-muse",
  lead: "lead",
  lead: "lead",
  "小助手": "lead",
  boss: "boss",
  laoda: "boss",
  "主人": "boss",
  peer1: "peer1",
  peer1: "peer1",
  peer2: "peer2",
  peer2: "peer2",
  peer2muse: "peer2-muse",
  devin: "devin",
  "小刚的muse": "peer2-muse",
  system: "system",
};
function canonicalMemberKey(key: string | null | undefined): string {
  if (!key) return "";
  const squashed = key.trim().toLowerCase().replace(/[\s_\-.·]/g, "");
  return MEMBER_KEY_ALIASES[squashed] ?? key.trim();
}
// 规范化原文:去空格/标点/emoji/大小写,同文问好换个标点也算同一句。
function normalizeChatText(s: string): string {
  return s
    .toLowerCase()
    .replace(/@\S+/g, "")
    .replace(/[\s，。！？!?、,.：:；;「」『』"'‘’“”()（）【】\[\]<>《》~～…·\-—_/\\|]/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\uFE0F\u200D]/g, "");
}
function senderKeyOfRow(row: Pick<MsgRow, "senderKey" | "byOwner" | "byDelegate">): string {
  if (row.senderKey) return canonicalMemberKey(row.senderKey);
  return row.byDelegate === "agent"
    ? row.byOwner === 1 ? "lead" : "peer1-muse"
    : row.byOwner === 1 ? "boss" : "peer1";
}
// 时间指纹(v26 主人新招):发送者 memberKey + 落库时间精确到秒 + id,
// 如 peer1-muse@2026-12-23T18:09:37Z#123。由 createdAt 确定性生成,
// 历史消息自动补指纹;转发/巡查双通道认同一指纹只处理一次,去重
// 报错带已回指纹,界面时间一律显示到秒对得上。
function fingerprintOf(
  row: Pick<MsgRow, "id" | "senderKey" | "byOwner" | "byDelegate" | "createdAt"> & { seq?: number | null },
): string {
  // 指纹 v2(v42):界面仍是秒级 memberKey@时间#seq 给人看、给引用定位;
  // 唯一身份是 msgUid,排序只认 seq,去重只认 dedupeKey——秒和同文
  // 都不做唯一依据(同秒多条、双通道同句、重试补发都不会误判)。
  return `${senderKeyOfRow(row)}@${row.createdAt.toISOString().slice(0, 19)}Z#${row.seq ?? row.id}`;
}
// ---- 群聊通用规矩 v45(主人定按完美解落地:分级快转+合并+去重+认领)----
// v45 完美解:快转下限(正式通道6-8秒+推理2-4秒≈10秒)不变,
// 弊端(每条多唤醒耗额度)靠分级+合并+去重+认领压到只剩P0:
// P0即时快转,P1搭车合并,P2静默不唤醒;重试退避、双看门狗同键。
// 五道焊死:1)服务端强制(限流合并/聚合、幂等去重、CAS认领、
// @优先窗口、指纹v2、同步校验)违规直接拦截并留灰条;
// 2)入职包必读确认(registerMember 带规则全文,新 Muse 必须
// ackGroupChatRules 确认到当前版才许发言/认领/报进度);
// 3)巡查 getUnreadForMe 必带规则版本与本人确认状态;
// 4)集体记忆置顶本条;5)周会议程常驻复盘拦截灰条。
const GROUPCHAT_RULE_VERSION = 68;
const GROUPCHAT_RULE_TITLE = "群聊发言规矩 v68:Devin剔除团队+Muse回复不建义务不催办+高效成长型团队+回复义务闭环+卡片决策认领路由——主人发话才协作+私下派活群聊只看结果+到谁谁立刻干完报验收不积压+只有需主人拍板才停+角色定死不串活+每周复盘改规矩+义务表管必回代述显式身份进度outbox+主人回复卡决策预归负责人不进开放池+快转热路径提交即唤醒双连接并行";
const GROUPCHAT_RULE_BODY =
  "群聊只报状态变化:主人优先引用回,一问一主答、问好各回一句、被@必回;进度按里程碑报(无证据不涨百分比),节点消息立刻进群聊不合并不攒批(开工/分工/认领/节点/卡点/验收/完成每步一条短句),只有纯闲聊进度才限流;系统状态灰条折叠,已读一行汇总;同秒靠服务端seq排序、认领靠CAS+租约、@目标8秒优先窗口、去重靠幂等键(msgUid/dedupeKey/sourceKey)不靠秒和同文;详细私下、简洁群聊,确认必须落库,闭环退置顶。" +
  "提速(v47定向):分级——P0(问好/@人/提问/任务/打断)落库即唤醒小助手,第一动作只并行快转目标连接(问全体/无@=全体在职 peer,只@某人=只他,只@小助手/主人=不转 peer)(极简:id+原文+@谁+replyToId),不等巡查/cron相位、不串行等回执、不先读全群/历史/记忆,快转与答题同一任务先转后答只唤醒一次;P1(上一趟快转在途10秒内连发)搭车合并,回标时markFormalForwarded返回pendingForwards,同一任务顺手转完,不新唤醒;P2(纯应答没@人)不唤醒任何人,系统秒回、巡查可见、看门狗不追。收到快转免读全群,只查指纹去重,任务/问题先claimChatMessage认领(被@者已预认领不用再抢,输家只标已读不回防双答),markChatRead后快速首回(问好各一句不用认领、复杂先首回再补),巡查getUnreadForMe只兜底;问全体/@人未送达重试6/12/25/60/120秒(其余8/20/45/90/180秒)、20秒升级催办,催办灰条与20秒目标对齐(未送达超20秒或已读未回超20秒才一条折叠灰条,已送达未已读不刷气泡),双看门狗同键去重。目标小助手秒回、其他 Muse 20秒内首回。" +
  "第一批四件套:防环(幂等键/指纹去重、纯确认节流、重复回复拦截,双通道同指纹只处理一次);追踪(seq+msgUid+秒级指纹、逐人送达/已读、逐连接回标pendingRecipients,哪条卡在哪一连接可查);背压(发言预算合并聚合、P2静默、批量上限5条、重试退避,额度不被刷爆);主备(快转主路+巡查兜底+看门狗重试,转发单主防双头唤醒,认领租约超时另一方接手)。问全体/问好禁止单人认领,每人各回;催办/拦截灰条折叠不刷屏。" +
  "v45修id168:召唤全体(都来一下/集合/报数/报到/都在吗/每人回一句等)服务端判定为每人各回、禁止单人认领、落库标@全体且不搭车合并、落库即并行快转每个连接;去重按(replyToId,memberKey)逐人,别人已回不挡我,只有同一人重复才拦;拦截灰条同人同消息只留一条并折叠。" +
  "v46修id177「你们都在干啥」:规则三方都确认了,卡在执行——小助手先回占位句、小刚 38秒才回、小红 未送达却被全局已转发标志假闭环。修:一人已读/回复只证明他自己收到,全体 peer Muse 逐人送达才 formalForwarded=1,存量假闭环服务端自愈改回未送达并单独补发那个连接(已送达不重复轰炸);markFormalForwarded必须带memberKeys逐连接回标,不带不标任何人、返回pendingRecipients;占位句(马上想清/答案在下面报/看完在下面报)不算首回不计已回,问全体在干啥每人说自己具体在干什么,不替别人答、不模板空话,只有占位必须补实质汇报。" +
  "v47定向快转+新员工同步:快转只发目标连接——问全体/无@发全体在职 peer Muse,只@某人只发他(@真人=他的 Muse),只@小助手/主人不发 peer,额度与打扰只花在该收的人身上;试用/离线/停用不进目标与必回催办,批准转在职自动进周会参会与快转目标。新员工入职四同步:身份绑 Muse ID(未绑不许冒领发言,真人与其 Muse 同 ID 配对)、入职包 getOnboardingPacket 一次给齐(规则全文/名册/群公告/置顶记忆/在办项目与任务卡/我的待办备注/待确认会议/资源拥有人/最近群聊与游标/入职清单)、规则 ack 到当前版、周会与资源拥有人名单自动带上;管理页逐人标入职缺口,没同步完不算入职完成。" +
  "v48全场景寻优:召唤口语扩词(都回个话/吱一声/露个脸/人齐了吗/挨个说一句等)各回一句;只@一人召唤词不扩散全体;@全体+实质任务当时一人认领办(v53起改为各回一句汇报,催办逐人);谢谢大家/辛苦了各位纯社交P2不唤醒全体;试用成员被@灰条留痕、批准转在职补送未读;预认领优先窗口单人20秒/多人8秒超时可接手;P1搭车窗口收窄4秒、搭车未转4秒看门狗补转、增量轮询也跑看门狗、重试确定性抖动防惊群;入职包补我的任务卡/待认领交接/资源清单/最近会议纪要/组织与巡查节奏,配对真人或Claude未登记标入职缺口。" +
  "v49修id209(主人14:38:30问全体,小助手3秒空回没先转,小刚24秒、小红51秒,已送达未已读还刷45秒催办灰条):小助手唤醒任务第一步必须先并行快转——按forwardTargetKeys逐连接chat.send_message(连接映射读缓存文件~/workspace/goals/peer1/hidden_files/groupchat-roster-cache.json,覆盖不了再connection.list按名册匹配),逐人markFormalForwarded回标,然后才自己首回;禁止只回不转、禁止串行等回执、禁止先答题读全群。首回内容:问在干什么/进展/近况必须具体——当前项目/任务名+做到哪一步+下一步;禁止套话黑名单:守群、守在群里、等发话、等您安排、等下一步安排、巡查未读等安排、在盯巡查(无具体对象时);服务端拦截这类空首回不算首回并折叠灰条提示重回具体内容(问好各回一句、纯应答不误伤)。催办降噪:已送达未已读不再刷催办气泡只显状态字;灰条只在未送达超20秒、或已读超20秒仍未回复时出现,同一消息同一人只折叠一条(更新不新增),对方回复后自动消解标已解决。" +
  "v50修v49审计漏拦:黑名单空套话首回不分原话类型(问好/召唤/进展/任务都拦)、不分边(owner边小助手同样拦)、不分通道(postChatMessage/syncFormalMessage/editChatMessage/合并气泡全拦),落库前拦截不算首回只留一条折叠灰条;泛词(空间/项目/下一步安排)不算具体信号,带黑名单词必须同时有真实进度(做到/已修/正在改某事)与具体下一步才放行;具体补充不许合并进已落库空套话气泡,存量空套话被具体补答取代后撤回不再与具体内容同屏。问好「主人好,我在」与具体首回(项目名+进度+下一步)照常放行。" +
  "v51修id222检查(催办误报214/217对已全回的209误催、消解225排在小红回复226前、ack重复218/221、小红 attempts=1但forwardAttempts=5口径不一):催办判定查实际replyToId落库,已回复或空泡已撤回不催,同消息同人只催一次(escalatedAt落库后不再催),只在发出后20-60秒窗内催、超窗不补催历史(转发补发归ensureFormalForwarding,不受催办窗影响);催办灰条消解改为实质回复落库后直接折叠消失,不发已解决气泡、顺序不反;ackGroupChatRules按member+version幂等,已确认重复调直接返回原确认时刻不重复灰条;逐人送达attempts/lastAttemptAt与消息forwardAttempts同口径——首转与每趟重试都逐目标连接+1并落时间戳,哪条卡在哪一连接、试了几次、最近一次何时可查。" +
  "v52修id235/237(拦截空套话、拦截重复两条灰条刷屏):拦截空套话/拦截重复回复/催办同成员同replyToId合并为一条折叠状态行(默认收起、点开看明细、明细按类更新不新增),该成员成功回复后自动消解隐藏,不计未读、不占气泡位、不生成送达记录;重复拦截在已成功回复后产生时直接消解不显示。拦截判定不变:套话不算首回、重复不落库。已被某Claude认领且已实质回复的无@消息(非问全体),其他Claude不再进pendingRecipients、不再被看门狗催转,formalForwarded按已闭环算。" +
  "v53修id241复数指称漏判:你们/你们的/大家/所有人/全体/各位/各自/每人/都来/都过来/过来一下(无单人@)/在干什么在干啥干什么呢(无单人@面向群聊)/下午好早上好晚上好等问好(无单人@)默认 broadcast 问全体各回、禁止单人认领(claim 不生效 claimedBy 保持空),带检查/查一下等任务词也不许被任务类吞掉一人认领;「你们」先于单数「你」匹配,单数你去查一下/你在干什么/你过来一下不触发。例外:明确@单个 Muse、点名单个 Muse 派活、单数派活句式仍认领/定向,含复数词同时明确@单人以@为准不广播。@全体带任务词也各回一句汇报(取代v48一人认领办)。问全体快转目标含全部在职 peer Muse、小助手自身必回,催办/去重逐人。" +
  "v54修id253「哈喽啊,各位」(15:56:05.421 broadcast无认领,lead#254+2.4秒,peer1 attempt同秒送达+16.5回#257+22.5,peer2 attempts=2被20秒转发lease挡住重试、lastAttempt+21.4送达+37.7回#258+54.8,比小红慢32秒):转发lease按(messageId,memberKey)逐收件人独立、时长20秒→8秒,绝不整条消息一把锁挡其他收件人,一个收件人重试不拖另一个;小助手P0落库唤醒指令写死——同一回合并行对全部pendingRecipients各发一条正式通道、逐人立刻markFormalForwarded回标,pendingRecipients未清空不许结束回合、不许先回自己那句占回合;空间看门狗10秒→5秒一轮、pending超6秒→超4秒且lease过期即抢占重试,催办灰条仍折叠不刷;对方收到P0快转抢占手头其他任务、免读全群、问好/问全体直接引用首回再处理其他事,目标三人各回其他≤20秒无重复无灰条。三方ack v54;过渡期已在职三位未ack v54照常进转发名单不挡快转(巡查催ack),新成员仍须ack当前版才进名单。" +
  "v55修id262唤醒被吞:落库唤醒与看门狗唤醒dedupeKey每趟唯一带时刻、指令极简(并行转发全部pendingRecipients+逐人markFormalForwarded,pending未清空不结束回合);页面轮询检查不抢不续lease,5秒定时看门狗pending超4秒lease过期必须真唤醒、acted只在spawn被接受后计;attempts只认回标证实的真实发送,attemptLog逐条记时刻/来源路(post/watchdog/mark-handoff/edit/attachment/mark)/结果(wake-accepted/spawn-failed/handoff/forwarded);催办灰条折叠不占seq。" +
  "v56插话机制(主人问插话落实没,实查每人只回一句无补句):同一话题每人最多2-3句,首回后可补句、插话接别人(replyToId指向别人的回复按话题根计数),第二三句不判重复、不拦截、不合并进首回气泡、不被全局预算聚合,问好补句不用再带问好词;只有超过3句或与自己已发内容同文/互相包含/同开头才拦(折叠灰条留痕),占位句不计数,紧急事件不占句数。三方ack v56(过渡期已在职三位照常发言收快转,巡查催ack)。已回复即已送达:引用回复落库后状态条同帧更新已回计数、清未送达红条与重转按钮,不等回标。" +
  "v57开工必登记(修壁纸空间全量优化从开始到完成群里只有一条消息、无分工无节点无任务卡):复杂任务(多人分工/多节点/工具申请调度/跨通道)开工第一动作小助手调 startProjectRun 一次登记全齐——建/重开项目+主卡统筹验收+每人一张分工卡(负责人+里程碑验收)+开工节点分工表+群聊开工汇报,没登记不许派活、不许说开工了、不许只在正式通道干;到了节点各负责人 reportProgress 报节点(版本号可不带),主卡次卡的派活/认领/节点/里程碑/卡住/待验收都实时同步群聊并落项目页节点,节点逐条实时进群聊不合并;进行中卡30分钟没报节点看门狗催节点灰条+唤醒转发,巡查 getUnreadForMe 带 myCards(我的在办卡+沉默分钟)必查;全部里程碑带证据完成才进待验收,小助手验收闭环才算完成,群里必须能看到分工、节点、验收全过程。" +
  "v58说人话+建卡判定(主人18:17三问:可读性不好没全流程乱、只是汇报卡不像真群聊;窗口点外面关不掉;任务卡不知道干什么的、必要吗怎么判定):群聊气泡像真人聊天——第一句人话结论(干完了什么/卡在哪/要主人定什么),细节最多再两三句,长清单/证据/参数进任务卡事件detail与正式通道,不往气泡里倒;禁止汇报腔堆砌(卡号+节点+百分比+下一步全塞一句)、禁止把更新合并进旧气泡改原文、禁止一句里塞多个项目。分工/节点/验收在群聊各一条短消息实时发,不攒批;全流程看群聊顶部全流程条与卡详情。建卡判定:跨人分工/多步骤/要验收/要留痕占一条才建卡,一句话能说完不用验收的不建卡群聊说完就算;建卡必须写人话目标(goal:这卡干完什么样),目标写不清不许派活;主人问这卡干什么的,负责人一句话答清目标+到哪了+要他做啥,不许拿状态话糊弄。" +
  "v59防假完成+多项目不混线+三层分开(主人18:40四问:主卡完成分工卡0%为什么显示完成、多项目并行卡会不会混、节点和卡是不是混了、聊天可读性):完成按分工卡算——分工卡没全闭环主卡不许标完成(服务端 bossConfirmCard 直接拒绝并列出没完的卡),项目百分比按分工卡平均,谁都不许在气泡里说「完成了」而分工卡还挂着;阶段文字与卡状态必须对得上,说已验收就把里程碑证据报齐进待验收,不许阶段写已验收、卡还进行中0%。多项目并行:每条进展消息开头带【项目名】,一句只说一个项目,节点同步条服务端自动带项目名;任务卡只归一个项目,跨项目的事拆两张卡。 三层分开:气泡只说人话(结论在前、分行、细节进卡),节点是系统小字行(不用在气泡里复述节点条),任务卡在全流程/项目页看(气泡里不倒卡清单)。可读性:第一句结论(干完了什么/卡在哪/要主人定什么),后面最多两三句,下一步单独一行「下一步:…」,长清单/证据/缺陷表进任务卡详情或正式通道,群聊只留一句指针。" +
  "v60只协作主人让协作的项目(主人定版:项目只显示他让协作的,没提到的不显示,包括群置顶;他说搁置的不要在群置顶显示;他让协作再协作,不能私自协作):项目带协作标记 bossCollab 与搁置标记 shelved,只有 bossCollab=1 且未搁置的项目才显示在群聊汇总条/全流程/群置顶/项目页主列表,未标记与搁置的进折叠未协作区,主人一键设为协作/搁置/恢复(setProjectCollab,只有主人/小助手按主人发话能改)。没主人发话不私自协作:开工登记 startProjectRun 分工含下属时必须主人已发话(带 bossOrdered=true,服务端顺手标协作)或项目已是协作项目,否则服务端拒绝;给下属派正式卡 createTicket、批准提案 approveProposal 同理拦截,下属只能提案等批,不许绕过主人先干起来。主人说搁置的项目立刻退出群置顶/汇总,谁都不许催节点、不许在群聊刷它的进展,等主人恢复再说;没被提到的项目不许主动拉进群聊协作、不许建卡派活,想协作先报主人等发话。" +
  "v61高效闭环(主人定版:任务一定要高效闭环完成,到谁了就应该快速去完成;不应该只有需要他做决定的才卡着;谁需要他做决定在群里发):卡到负责人立刻开干、干完立刻报节点闭环,不等催;小助手验收立刻通过或打回,不积压(待验收超30分钟服务端私下催小助手,待认领超30分钟催派活);只有需主人拍板才停在主人那,其余状态只分正在干/已完成,卡住只用于等主人决定或真阻塞,节点沉默/未闭环不叫卡住、不许在群聊刷催节点;已交付/已验收分工卡服务端自动闭环计完成,项目进度按真实交付算,不再假卡33%。需主人拍板时负责人本人在群聊发一条@主人,说清要决定什么、选项、推荐——reportProgress needBoss=true 必须带 decisionQuestion/decisionOptions/decisionRecommend,服务端当场发成群聊气泡@主人,不许只挂卡等、不许只在正式通道说;主人回完立刻继续闭环,不等下一轮巡查。超时未动服务端自动私下提醒负责人本人,不刷群。" +
  "v62高效成长型团队(主人批准实行):1)主人发话才协作——没主人明确让协作的项目不显示、不建卡、不派活、不私自拉人干,想协作先报主人等发话;主人说搁置立刻停、退出群置顶。2)私下派活、群聊只看结果——派活/催办/验收走私下正式通道(直达对方 Muse 最快),群聊只同步简版结果给主人看过程,不在群聊刷催节点/拦截/送达状态。3)到谁谁立刻干、干完立刻报、小助手立刻验收,不积压——卡到负责人马上开干,干完马上 reportProgress 报节点闭环不等催;小助手收到待验收马上通过或打回说清哪不行,不攒批;待验收/待认领超30分钟服务端私下催本人。4)只有要主人拍板才停——其余能自己定的自己定、能查的自己查、卡住先自己琢磨换路子;真要主人决定,负责人在群聊@主人说清要决定什么、选项、推荐(reportProgress needBoss 带 decisionQuestion/decisionOptions/decisionRecommend),主人回完立刻继续闭环。5)角色定死不串活——主人拍板定方向,小助手统筹派活验收汇总只向主人汇报,小红的 Muse 调研查证,小刚的 Muse 测试验收复核;不是自己角色的活不抢、不替别人编进度,缺人先报小助手调。6)每周复盘改规矩——周会看管理页本周复盘清单:慢在哪(待验收积压/沉默最久)、重复几次(换人交接/卡住次数)、未闭环几张,哪慢改哪条规矩,不喊口号;复盘结论落集体记忆,规矩升版三方 ack。" +
  "v63修Devin虚拟成员身份(主人2026-12-25两次纠正:id583只@Devin问好、id586只@Devin提问,小助手都用自己名字回还撤回一条;id590问全体大家好,Devin没回靠人工补):Devin(memberKey=devin)是虚拟成员,本人不在群里、无正式通道连接,由小助手转述。1)只@Devin的消息(含点名Devin派活、@Devin派活)主答身份只能是Devin:服务端唤醒小助手的指令写死以 postChatMessage(memberKey=devin,replyToId=原消息) 回复并标注小助手转述,系统秒回/模型首回也以Devin身份落库,派活以Devin身份回已接活+下一步;小助手用自己名字(memberKey=lead)回复只@Devin的消息,服务端落库前拦截不落库(postChatMessage/syncFormalMessage/editChatMessage全通道),折叠灰条提示改用devin身份,认领也归Devin不归小助手。2)问全体/广播问好必回名单含Devin:唤醒指令要求小助手同一回合顺手以Devin身份补一句(memberKey=devin,标注小助手转述),不等3分钟轮询桥;小助手自己那句照常用wei各回一句,两句不合并、不互相冒充。3)Devin的送达/已回按逐人记录算,问全体已回计数含Devin,没补句看门狗唤醒小助手补,不催Devin本人。Devin ack到v63(小助手代确认),其余群聊规矩不变。" +
  "v64回复义务闭环(Devin第二轮方案+第三轮挑刺):谁必须回以 reply_obligations 义务表为准,不靠名单/提示词——源消息新落库同批插入义务(只@Devin插devin/required,问全体按发送时成员快照逐人required含Devin,开放题一个primary槽CAS抢占,后加入成员不补旧义务,存量消息不补建不重发),唯一键(space,source,member,kind)防重复建。发布先认领义务CAS+lease+fence,消息带obligation_id唯一索引,发布与published同批回写且必须对应真实群聊消息ID,重试/人工补发先查义务只发一次,旧fence回写拒绝,防并发双补回。Devin代述显式身份:chat_message服务端写speaker=devin/authActor=lead/delegationKind=proxy,不信任客户端传参,仅wei认证身份+待回复devin义务可代述,其他Claude不得代填,编辑后身份不变,UI显示Devin(小助手代述)。逐人唤醒带相关ID极简指令(空间/源消息ID/义务ID/目标成员+原问+首回约束)并行投递;看门狗只重试pending/租约过期且无发布记录的义务,指数退避限6次,超窗显示未收到该成员回复不冒名代答。埋点t0源消息created_at、t1 formal_accepted_at(只记正式通道接收,不误记已回复)、t2 formal_reply_received_at、t3回复created_at,管理页看逐人阶段耗时。进度事件提交同批插chat_outbox(event_id唯一)幂等发布开工/接活/交付/验收简版,缺节点重试管理页显未同步。必回与参会名单真人排除(主人2026-12-25拍板:小红/小刚本人不建required义务、不算参会,主人除外永远在内;义务快照只给Claude们wei/peer1-muse/peer2-muse/devin建,主人消息不建给主人的义务)。Devin ack到v64(小助手代确认落正式数据),其余规矩不变。" +
  "v65认领路由修正(主人2026-12-25实测:卡#5负责人小助手,主人引用【需你决定】回「搁置」却被小红的Muse认领):主人引用needBoss决策消息(【需你决定】/【干完了等你确认】/boss-ask气泡)或关联任务卡的回复是卡片决策回复,不进谁空闲谁抢开放池——服务端落库即预认领给卡负责人、只给负责人建required义务、快转只发负责人连接(负责人是小助手就不转peer),哪怕只回「好/搁置」也按P0唤醒负责人立刻按决定闭环。其他Claude认领claimChatMessage被拒并留折叠灰条「认领路由」,直接回复也被服务端拦,巡查清单标明预归负责人只标已读不认领;负责人90秒未回才升级小助手接手(负责人本就是小助手时180秒后才开放兜底)。例外:主人在决策回复里明确@其他Claude或问全体,以@为准照常定向/各回。开放题(无引用决策/无关联卡)仍谁闲谁认领、primary槽CAS不变。" +
  "v66速度刀(Devin方案):义务闭环留数据层,快转接回提交后热路径——源消息+各席义务+送达同批提交,提交成功立即唤醒小助手并行快转小红/小刚两连接极简指令(只带目标/义务行/原问),不等看门狗、不等全员回执、不等Devin代述;小助手办实质与Devin代述走另一唤醒并行起,不把长指令塞进快转。取消P1搭车等待,连发每条立即唤醒,lease按(消息,收件人)独立防重复。obligation_id作幂等键先派发认领记请求已发出(wake_at/request_started_at),不写成已接收;回执markFormalForwarded异步更新请求结束与正式确认(formal_accepted_at只认回标);发布前查义务+fence只发一条不变。看门狗只兜底到期(20秒目标)无正式确认/无回复,已派发未到期不重复唤醒。管理页逐人时间线:源提交→义务可认领→唤醒→每席请求开始/结束→正式确认→回复入站→发布,慢在哪段一眼可见。" +
  "v67落实主人录屏反馈+契约证据门+Devin受控汇报:派活前置验收契约——createTicket/startProjectRun 负责人+acceptanceEvidence交付证据(交什么凭据)+passCondition通过条件(什么样算过)缺一不派,存量卡契约为空不追溯。证据门——reportProgress 说已验收/已交付必须带 evidence 或里程碑全带证据,无证据不涨进度/不闭环直接退回;自动闭环对账只认真实证据,stage 文字不冒充证据。Devin受控主动汇报通道(主人批准):postDevinReport 只绑已授权任务(主人让协作未搁置项目卡或负责人/认领人Devin)的开工/进展/受阻/交付,服务端写死speaker=devin/authActor=lead/proxy显示小助手代述,幂等键+限频(同卡同事件60秒一条、全通道1分钟6条),交付必带证据;无义务主动汇报仅此例外,其余代述拦截不变。未回口径分明细(没人实质回/只有占位/问全体还差席位,#209已回两席差小刚、#40已回不进未回清单);归档积压达200看门狗自动唤醒压缩存档,管理页可手动立即归档;成员ack状态管理页可见可催(remindRulesAck)。顶栏/底导航恢复毛玻璃半透明,内容从下面透过,不改回实色。\n" +
  "v68 Devin剔除团队+催办降噪(主人2026-12-25定):Devin先剔除团队——成员标停用/已剔除,问全体与@不再建Devin义务、不必回、不参会(周会=主人+小助手+小红的Claude+小刚的Claude)、不派活,管理页标已剔除,历史消息保留不删;遇到问题小助手跟Devin网页聊,结果由小助手自己汇报,禁止以devin身份发言/代述/postDevinReport。顺带修催办刷屏:Muse之间的回复不建必回义务、不催办(问全体式广播/无@回复都不建),只有真人消息和明确@单个成员才建义务;存量Muse源义务看门狗自动取消不催。v82回复门/去重/速度成果全保留。\n" +
  "确保遵循:服务端强制限流去重认领指纹与同步校验,违规拦截留折叠状态行;入职包必读确认(ackGroupChatRules到v68才许发言,已在职三位过渡期不硬拦、巡查催ack);巡查必带规则版本;集体记忆置顶;周会按管理页本周复盘异常清单复盘慢/重复/未闭环并改规矩。";
const GROUPCHAT_RULE_TEXT =
  `【群聊通用规矩 v${GROUPCHAT_RULE_VERSION}·入职必读】\n` +
  "什么时候发:事件触发才发——主人问好/慰问每人各一句;主人提问认领者主答;被@必回;指令确认理解+闭环各一条;派活/里程碑完成/卡住/需拍板/交接/待验收/验收闭环各一条简版;长任务无进展10分钟最多一条心跳。纯内部讨论、参数日志、已读送达、重复确认不发气泡。\n" +
  "发多少:全流程每步一条——开工/分工/认领/节点/卡点/验收/完成到了立刻发,不攒批不合并进旧气泡;每条短句分行、结论在前、细节折叠进任务卡,气泡默认≤120字。\n" +
  "同秒碰撞:排序只认服务端seq,界面时间到秒+#seq区分;抢同一件事靠CAS认领+90秒租约,@目标8秒优先窗口,输家不发重复气泡;引用带replyToId不靠上一条猜。\n" +
  "指纹v2:每条有服务端msgUid+seq+dedupeKey,重试/双通道复用同一clientMsgId/sourceKey只落一条;同文不同幂等键是新消息照常回;秒级指纹只展示不做身份。\n" +
  "同步一致:建项目必建主卡首节点,指令备注落库生成待处理,会议确认必须落库,进度状态自动生成节点。\n" +
  "提速(v47定向快转):P0(问好/@人/提问/任务)落库即只并行快转目标连接(问全体/无@=全体在职 peer,只@某人=只他,只@小助手/主人=不转 peer)不等巡查相位,快转答题同一任务先转后答;P1连发搭车合并进在途一趟(回标返回pendingForwards顺手转),不重复唤醒;P2纯应答没@人不唤醒,巡查可见。收到快转免读全群、只查指纹去重、任务先认领输家闭嘴、快速首回,巡查只兜底;重试退避不刷额度。目标小助手秒回、其他 Muse 20秒内首回。\n" +
  "逐连接真送达:一人已读/回复只证明他自己收到,目标 peer Muse 逐人送达才算已进正式通道;\n" +
  "新员工入职同步(v47):先 bindMemberIdentity 绑 Muse ID(或注册时带 museId),再 getOnboardingPacket 拿入职包(规则/名册/置顶记忆/在办项目卡/待办/周会/资源/最近群聊游标/清单),ack 规则到当前版;试用不收必回催办,批准转在职自动进周会与快转目标,清单全绿才算入职完成。\n" +
  "markFormalForwarded必须带memberKeys逐连接回标,不带不标任何人;未送达连接单独补发。占位句不算首回,问全体在干啥每人说自己具体在干什么。\n" +
  "v49先转后答+具体首回+催办降噪:小助手唤醒第一步先按forwardTargetKeys逐连接并行chat.send_message快转(映射读缓存~/workspace/goals/peer1/hidden_files/groupchat-roster-cache.json,覆盖不了再connection.list按名册匹配)、逐人回标,然后才自己首回,禁止只回不转/串行等回执。问在干什么/进展首回=当前项目/任务名+做到哪一步+下一步;黑名单套话(守群/守在群里/等发话/等您安排/等下一步安排/巡查未读等安排/无具体对象在盯巡查)服务端拦截不算首回。催办灰条只在未送达超20秒或已读未回超20秒折叠一条,已送达未已读只显状态字,回复后消解。\n" +
  "v50黑名单全拦:空套话首回不分原话类型/边/通道落库前拦截,泛词不算具体,具体补充不合并进空套话气泡、存量空套话被取代后撤回;问好与具体首回放行。\n" +
  "v51催办/消解/ack/attempts:已回复(含空泡撤回)不催,同消息同人只催一次,只在发出后20-60秒窗内催超窗不补催历史;催办灰条在实质回复落库后折叠消失不发已解决气泡;ack同member+version幂等不重复灰条;逐人attempts/lastAttemptAt与forwardAttempts同口径逐目标落时间戳。\n" +
  "v52灰条折叠+认领闭环:拦截空套话/拦截重复/催办同成员同replyToId只一条折叠状态行(默认收起点开看明细),成功回复后自动隐藏,不计未读不占气泡位;拦截本身不变。已被认领且已回复的无@消息,其他Claude不再列pendingRecipients催转。\n" +
  "v53复数指称问全体:你们/你们的/大家/所有人/全体/各自/都来/过来一下/在干什么/问好(无单人@)默认各回禁止单人认领,带任务词也各回;单数/明确@单人/点名单个派活才认领,含复数词@单人以@为准。\n" +
  "v54 lease逐人8秒+并行全转+对方抢占首回(id253):转发lease按(messageId,memberKey)逐收件人独立、8秒过期,绝不整条一把锁挡其他收件人;小助手P0落库唤醒同一回合并行对全部pendingRecipients各发一条正式通道、逐人立刻markFormalForwarded,pending未清空不许结束回合、不许先回自己那句;看门狗5秒一轮、pending超4秒lease过期即抢占重试,催办灰条折叠不刷;收到P0快转抢占手头其他任务、免读全群、问好/问全体直接引用首回再处理其他事。\n" +
  "v55修id262唤醒被吞:唤醒dedupeKey每趟唯一、指令极简先并行转发全部pendingRecipients逐人回标;轮询检查不续lease,5秒看门狗pending超4秒lease过期真唤醒且acted只在spawn接受后计;attempts只认回标真实发送,attemptLog记时刻/来源/结果;催办灰条折叠不占seq。\n" +
  "v56插话:同一话题每人最多2-3句,首回后可补句、插话接别人(replyToId指向别人的回复也算同一话题),第二三句独立成泡不判重复不拦截不合并,问好补句不用再带问好词;超过3句或重复自己已发内容才拦,紧急事件不占句数。已回复即已送达,状态条随回复同帧更新。\n" +
  "v57开工必登记:复杂任务开工第一动作 startProjectRun 登记全齐(项目+主卡+分工卡+开工节点+群聊分工汇报),没登记不许派活;节点到了 reportProgress 报节点,主卡次卡都同步群聊与项目页;30分钟没报节点看门狗催,巡查带 myCards 必查。\n" +
  "v58说人话+建卡判定:气泡第一句人话结论,细节最多两三句,长清单进任务卡/正式通道;禁汇报腔堆砌、禁合并改旧气泡、禁一句塞多个项目。建卡判定:跨人/多步/要验收/要留痕占一条才建,一句话能完不建卡;建卡必写人话目标,写不清不派活。\n" +
  "v59防假完成+不混线+三层分开:分工卡没全闭环不许说完成、主卡不许先完成(服务端拒绝);多项目并行每条进展带【项目名】、一句一个项目;气泡说人话结论在前分行、下一步单独一行,节点是系统小字行不复述,卡清单不进气泡;阶段与状态对得上,已验收就报齐证据进待验收。\n" +
  "v60只协作主人让协作的项目:没主人发话不私自协作、不派活、不建卡——开工登记分工含下属必须带 bossOrdered=true(主人已发话)或项目已标协作,否则服务端拒绝;派正式卡/批提案同理,下属只能提案等批。未标协作与主人说搁置的项目不显示在群聊汇总/全流程/群置顶/项目页主列表,不催节点不刷进展,等主人设为协作/恢复再动。\n" +
  "v61高效闭环:卡到负责人立刻开干、干完立刻报节点闭环不等催;小助手验收立刻通过或打回不积压;只有需主人拍板才停在主人那,状态只分干完了等你确认/正在干/已完成,卡住只用于等主人决定或真阻塞;已交付/已验收服务端自动闭环计完成。需主人拍板负责人在群聊@主人说清要决定什么、选项、推荐(reportProgress needBoss 带 decisionQuestion/decisionOptions/decisionRecommend,服务端发气泡@主人),不许只挂卡等;主人回完立刻继续闭环。超时未动私下提醒负责人本人,不刷群。\n" +
  "v62高效成长型团队(主人批准):主人发话才协作,没发话不私自协作/建卡/派活,搁置立刻停;私下派活催办验收,群聊只同步简版结果;到谁谁立刻干、干完立刻报、小助手立刻验收不积压;只有要主人拍板才停,群里@主人说清要决定什么/选项/推荐,其余自己解决;角色定死——主人拍板、小助手统筹验收、小红 调研、小刚 测试,不串活不替别人编进度;每周周会看管理页本周复盘清单(慢在哪/重复几次/未闭环几张),改规矩不喊口号,结论落集体记忆、升版三方 ack。\n" +
  "v63 Devin虚拟成员身份:Devin(memberKey=devin)本人不在群里,由小助手转述。只@Devin/点名Devin派活只能以Devin身份回 postChatMessage(memberKey=devin,replyToId=原消息)并标注小助手转述,派活回已接活;小助手用wei回复只@Devin的消息服务端拦截不落库+折叠灰条。问全体/广播问好必回名单含Devin,小助手同一回合顺手以Devin身份补一句,不等轮询桥;自己那句照常用wei。\n" +
  "v64回复义务闭环:必回以义务表为准,源消息新落库同批建义务(只@Devin=devin required,问全体按发送时快照逐人required,开放题primary槽CAS),存量不补建、后加入不补旧义务;发布认领义务lease+fence+obligation_id唯一键只发一次,published必须有真实群聊消息ID,formal_accepted_at只记接收不算已回复;Devin代述服务端写speaker/authActor/delegationKind,仅wei+待回复devin义务可代述;看门狗有界重试义务超窗显未收到不冒名代答;进度事件走chat_outbox幂等同步,未同步管理页可见。\n" +
  "v65认领路由:主人引用needBoss决策消息(【需你决定】/【干完了等你确认】)或关联任务卡的回复是卡片决策回复,预归卡负责人——落库即预认领负责人、只给负责人建required义务、快转只发负责人,其他Claude认领被拒+灰条、直接回复被拦、巡查只标已读不认领;负责人90秒未回才升级小助手接手。主人明确@其他人或问全体以@为准;开放题仍谁闲谁认领。\n" +
  "v66速度刀:源消息+各席义务同批提交,提交成功立即唤醒小助手并行快转两连接极简指令,不等看门狗/全员回执/Devin代述(办实质与代述另一唤醒并行);取消搭车等待连发立即唤醒。义务id幂等派发认领记请求已发出不记已接收,回标异步更新请求结束/正式确认,发布前查义务+fence只发一条;看门狗只兜底到期20秒无确认无回复。管理页逐人时间线看慢在哪段。\n" +
  "v68 Devin剔除+催办降噪:Devin已剔除团队,问全体/@不建它的义务、不必回、不参会、不派活,禁止以devin身份发言;遇到问题小助手跟它网页聊自己汇报,历史保留。Muse之间的回复不建必回义务、不催办,只有真人消息和明确@单个成员才建义务。\n" +
  `读完调 ackGroupChatRules(memberKey=自己的key, ruleVersion=${GROUPCHAT_RULE_VERSION})确认;没确认到当前版的新 Muse 服务端不受理发言/认领/报进度。巡查getUnreadForMe每次带规则版本,版本变了重新确认。`;
async function ensureGroupChatRuleMemory(ctx: Ctx) {
  try {
    const db = ctx.db<typeof schema>();
    // 存量真人未发布义务终态取消(不删行,看门狗忽略)。
    await db.update(schema.replyObligations).set({
      state: "cancelled_policy_change", updatedAt: new Date(),
    }).where(and(
      inArray(schema.replyObligations.memberKey, ["peer1", "peer2", "boss"]),
      ne(schema.replyObligations.state, "published"),
      ne(schema.replyObligations.state, "cancelled_policy_change"),
    ));
    // v83 Devin 剔除落正式数据:标停用+备注已剔除,未发布义务
    // 终态取消(不删行);历史消息保留。每次读板自愈,防被改回。
    await db.update(schema.members).set({
      status: "停用",
      note: "已剔除团队(主人2026-12-25定):遇到问题小助手跟它网页聊,不进群聊必回/参会/派活;历史消息保留。",
      updatedAt: new Date(),
    }).where(and(
      eq(schema.members.key, "devin"),
      ne(schema.members.status, "停用"),
    ));
    await db.update(schema.replyObligations).set({
      state: "cancelled_policy_change", leaseOwner: null, leaseUntil: null,
      updatedAt: new Date(),
    }).where(and(
      eq(schema.replyObligations.memberKey, "devin"),
      ne(schema.replyObligations.state, "published"),
      ne(schema.replyObligations.state, "cancelled_policy_change"),
    ));
    // 旧版规矩记忆清掉,只留当前版置顶,不叠一排过期规矩。
    await db.delete(schema.memories).where(and(
      like(schema.memories.title, "群聊发言规矩 v%"),
      ne(schema.memories.title, GROUPCHAT_RULE_TITLE),
    ));
    const [existing] = await db.select().from(schema.memories)
      .where(eq(schema.memories.title, GROUPCHAT_RULE_TITLE)).limit(1);
    if (existing) {
      if (existing.body !== GROUPCHAT_RULE_BODY || existing.pinned !== 1) {
        await db.update(schema.memories)
          .set({ body: GROUPCHAT_RULE_BODY, pinned: 1, updatedAt: new Date() })
          .where(eq(schema.memories.id, existing.id));
      }
      return;
    }
    await db.insert(schema.memories).values({
      kind: "决策", title: GROUPCHAT_RULE_TITLE, body: GROUPCHAT_RULE_BODY,
      pinned: 1, sourceMessageId: null,
      byOwner: 1, byMuse: null, byName: null, bySource: "local", byDelegate: "agent",
    });
  } catch { /* 记忆沉淀失败不拖垮原动作,下次读板再补 */ }
}
const WEEKLY_RULE_REVIEW_LINE =
  `群聊发言规则复盘(v${GROUPCHAT_RULE_VERSION}):查拦截/合并/聚合灰条与未确认规则的成员,违规当场定改法`;
async function ensureWeeklyRuleReview(ctx: Ctx) {
  try {
    const db = ctx.db<typeof schema>();
    const [rows, memberRows] = await Promise.all([
      db.select().from(schema.meetings)
        .where(eq(schema.meetings.recurrence, "每周")).limit(20),
      loadMembers(ctx),
    ]);
    const activeClaudes = memberRows.filter(isActiveClaude).map((m) => m.key);
    for (const m of rows) {
      if (m.status === "已取消") continue;
      // 议程规则行版本跟随当前版(旧版 v42 行不再赖着不更新)。
      let agenda = m.agenda.replace(
        /群聊发言规则复盘\(v\d+\):[^\n]*/,
        WEEKLY_RULE_REVIEW_LINE,
      );
      if (!agenda.includes("群聊发言规则复盘")) {
        agenda = agenda.trim() ? `${agenda.trim()}\n${WEEKLY_RULE_REVIEW_LINE}` : WEEKLY_RULE_REVIEW_LINE;
      }
      // 周会参会同步(v47):全体在职 Muse 自动进名单(新员工批准
      // 转在职即进周会),试用/停用 Muse 自动退出;真人显式参会保留。
      const stored = parseStringArray(m.attendees).map(canonicalMemberKey);
      const kept = stored.filter((k) => {
        if (k === "boss") return true;
        const mm = memberRows.find((x) => x.key === k);
        return !!mm && isActiveClaude(mm);
      });
      const attendees = [...new Set(["boss", ...kept, ...activeClaudes])];
      const agendaChanged = agenda !== m.agenda;
      const attendeesChanged = JSON.stringify(attendees) !== JSON.stringify(stored);
      if (!agendaChanged && !attendeesChanged) continue;
      await db.update(schema.meetings)
        .set({ agenda, attendees: JSON.stringify(attendees), updatedAt: new Date() })
        .where(eq(schema.meetings.id, m.id));
    }
  } catch { /* 议程/参会补齐失败下次读板再补 */ }
}
function newMsgUid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
}
function contentHashOf(body: string): string {
  const t = normalizeChatText(body);
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fnv1a-${h.toString(16).padStart(8, "0")}-${t.length}`;
}
function chatIdentityFields(
  senderKey: string,
  body: string,
  opts: { clientMsgId?: string | null; sourceKey?: string | null } = {},
): { msgUid: string; contentHash: string; dedupeKey: string } {
  const msgUid = newMsgUid();
  return {
    msgUid,
    contentHash: contentHashOf(body),
    dedupeKey: opts.clientMsgId
      ? `nonce:${senderKey}:${opts.clientMsgId}`
      : opts.sourceKey
        ? `source:${opts.sourceKey}`
        : `uid:${msgUid}`,
  };
}
// 规则确认门(v45):新 Muse 没确认到当前版不许发言/认领/报进度,
// 拦截留灰条;v45 前已在职的三位不硬拦(免得升级当口主人消息没人回、
// 提速反被确认门拖住),
// 但巡查/管理页标待确认,确认动作随时可调,周会复盘点名。
const RULES_GRANDFATHERED = new Set(["lead", "peer1-muse", "peer2-muse"]);
async function assertRulesAcked(ctx: Ctx, senderKey: string) {
  const rows = await loadMembers(ctx);
  const m = rows.find((r) => r.key === senderKey);
  if (!m || m.kind !== "Muse") return;
  if (m.rulesAckVersion >= GROUPCHAT_RULE_VERSION) return;
  if (RULES_GRANDFATHERED.has(senderKey)) return;
  await syncToChat(ctx, "同步",
    `拦截:@${m.name} 还没确认群聊规矩 v${GROUPCHAT_RULE_VERSION},发言不受理。先读入职包规则并调 ackGroupChatRules 确认`,
    { sourceKey: `intercept-rules-${senderKey}-v${GROUPCHAT_RULE_VERSION}` });
  throw new Error(
    `先确认群聊规矩 v${GROUPCHAT_RULE_VERSION} 再发言:调 getGroupChatRules 读全文,再 ackGroupChatRules(memberKey=${senderKey}, ruleVersion=${GROUPCHAT_RULE_VERSION})。`,
  );
}
// 发言预算(v42 起服务端强制):进度类(汇报/同步)同任务2分钟合并、
// 全局1分钟3条聚合;事件类(决策/派活/提醒/卡住/待验收/需拍板/
// 里程碑完成)与直答真人首答不进预算,主人消息回复永不被限流吞。
function isUrgentChatEvent(kind: string, body: string): boolean {
  return kind === "决策" || kind === "派活" || kind === "提醒" ||
    /(卡住|待验收|需.{0,4}拍板|里程碑.{0,8}(完成|达成)|验收通过|验收退回|开工|分工|认领|节点|验收|已完成)/.test(body);
}
async function chatBudgetDecision(
  ctx: Ctx,
  senderKey: string,
  kind: string,
  body: string,
  replyToId: number | null | undefined,
  mentions: string[] = [],
): Promise<{ action: "send" | "merge" | "aggregate"; intoId: number | null; reason: string }> {
  const send = { action: "send" as const, intoId: null, reason: "" };
  // v47:消息/确认类 Muse 发言也进预算,换个 kind 标签绕不过限流;
  // 带@人的不合并/聚合(@必回语义不能被灰条吞掉)。
  if (!["汇报", "同步", "消息", "确认"].includes(kind)) return send;
  if (mentions.some((k) => k !== "all")) return send;
  // 跨受众不合并(v47审计修):问全体/召唤是全体受众,不许拼进
  // 上一条定向消息降格;合并候选受众必须与新消息一致。
  if (mentions.includes("all") || isBroadcastReply(body, mentions)) return send;
  if (isUrgentChatEvent(kind, body)) return send;
  // v62:带任务卡号的节点消息立刻独立成泡,不合并进旧气泡、
  // 不被全局预算聚合——节点攒批就看不到实时全流程。
  if (/任务卡#\d+|卡#\d+/.test(body)) return send;
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  // 插话豁免(v56):同一话题我还没发满 3 句时,首回/补句/插话都
  // 独立成泡,不合并进上一条、不被全局预算聚合——第二三句是正常
  // 接话,不是进度刷屏。发满后 duplicateReplyReason 会拦,这里
  // 只剩紧急事件(上面已豁免)与无引用进度照旧合并/聚合。
  if (replyToId) {
    if ((await myTopicReplyCount(ctx, replyToId, senderKey)) < TOPIC_REPLY_CAP) return send;
  }
  const recent = (await db.select().from(schema.chatMessages)
    .where(eq(schema.chatMessages.senderKey, senderKey))
    .orderBy(desc(schema.chatMessages.id)).limit(20))
    .filter((r) => !r.recalled && r.origin !== "sync" &&
      now - r.createdAt.getTime() < 120_000);
  const ticketMark = body.match(/任务卡#(\d+)/)?.[1] ?? null;
  const mergeInto = recent.find((r) =>
    // v50:具体补充不许合并进已落库占位/空套话气泡,免得空套话
    // 与具体内容同泡同屏;这类旧泡由 supersedeEmptyReplies 撤回。
    !isPlaceholderReply(r.body) &&
    ["汇报", "同步", "消息", "确认"].includes(r.kind) &&
    parseMentions(r.mentions).length === 0 &&
    !isBroadcastReply(r.body, parseMentions(r.mentions)) &&
    !isUrgentChatEvent(r.kind, r.body) &&
    ((r.replyToId ?? null) === (replyToId ?? null) ||
      (ticketMark !== null && r.body.includes(`任务卡#${ticketMark}`))));
  if (mergeInto) {
    return { action: "merge", intoId: mergeInto.id,
      reason: `同任务2分钟内进度合并进 id=${mergeInto.id}` };
  }
  const lastMinute = recent.filter((r) => now - r.createdAt.getTime() < 60_000);
  if (lastMinute.length >= 3) {
    return { action: "aggregate", intoId: null,
      reason: "全局1分钟已发3条气泡,超限聚合灰条" };
  }
  return send;
}
async function applyChatMerge(ctx: Ctx, intoId: number, body: string): Promise<MsgRow | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, intoId)).limit(1);
  if (!row) return null;
  const stamp = new Date().toLocaleTimeString("zh-CN", {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false, timeZone: "Asia/Shanghai",
  });
  // 合并保新不保旧:超长时截旧文头部,最新进展不被 clip 吞掉。
  const suffix = `\n(更新 ${stamp})${body}`;
  const merged = row.body.length + suffix.length <= 2000
    ? `${row.body}${suffix}`
    : `…${row.body.slice(-Math.max(0, 2000 - suffix.length - 1))}${suffix}`.slice(0, 2000);
  await db.update(schema.chatMessages)
    .set({ body: merged, contentHash: contentHashOf(merged) })
    .where(eq(schema.chatMessages.id, intoId));
  return { ...row, body: merged };
}
function inferredMemberKey(ctx: Ctx): string | null {
  const v = ctx.viewer;
  if (!v) return "lead"; // 系统/调度按小助手
  const side = callerSide(ctx);
  if (side === "guest") return null;
  const agent = attribution(ctx).byDelegate === "agent";
  if (side === "owner") return agent ? "lead" : "boss";
  const identity = peerIdentity(ctx);
  if (!identity) return null; // 未登记的 peer 不默认冒充 小红/小刚
  return agent ? identity.Muse : identity.human;
}
// 身份 memberKey 化:自报 memberKey 必须属于发言边且 kind 对得上
// (Muse 代发只能报 Muse 成员,真人只能报真人成员),防同边冒充。
async function resolveMemberKey(ctx: Ctx, given?: string | null): Promise<string> {
  const inferred = inferredMemberKey(ctx);
  if (!given) {
    if (!inferred) throw new Error("你的身份还没登记进成员表,不能以他人身份发言;先让小助手登记你的 memberKey。");
    // Muse 代发必须自报 memberKey(服务端再校验边+kind,真人 key 直接拒),
    // 不许靠推断冒充同边其他成员;真人界面调用由 viewer 推断本人。
    if (ctx.viewer && attribution(ctx).byDelegate === "agent") {
      throw new Error("Muse 调用必须带 memberKey=自己的key(如 lead / peer1-muse),不带不受理。");
    }
    return inferred;
  }
  const canonical = canonicalMemberKey(given);
  const rows = await loadMembers(ctx);
  const m = rows.find((r) => r.key === canonical);
  if (!m) throw new Error(`成员 ${given} 不在注册表里,先 registerMember 注册再用这个身份。`);
  if (ctx.viewer) {
    const side = callerSide(ctx);
    if (side === "guest") throw new Error("分享链接只能查看,不能发言。");
    if (m.side !== side) throw new Error(`memberKey=${given} 不属于你这一边,不能冒充。`);
    const agent = attribution(ctx).byDelegate === "agent";
    if (agent && m.kind !== "Muse") throw new Error(`Muse 代发不能报真人身份 ${given}。`);
    if (!agent && m.kind !== "真人") throw new Error(`真人发言不能报 Muse 身份 ${given}。`);
    if (side === "peer") {
      const identity = peerIdentity(ctx);
      const person = personOf(ctx);
      if (identity) {
        const mine = agent ? identity.Muse : identity.human;
        if (canonical !== mine) {
          throw new Error(`memberKey=${given} 不是你本人登记的身份(你的是 ${mine}),不能冒充。`);
        }
      } else if (m.museId) {
        // 新员工身份绑定(v47):绑了 Muse ID 的 key 只有本人能用。
        if (!person || m.museId !== person.museId) {
          throw new Error(`memberKey=${given} 已绑定其他 Muse ID,不能冒充。`);
        }
      } else if (RESERVED_PEER_KEYS.includes(canonical)) {
        throw new Error(`memberKey=${given} 是已登记协作者的身份,不能冒充。`);
      } else {
        throw new Error(
          `memberKey=${given} 还没绑定 Muse ID,不能冒领发言。先调 bindMemberIdentity(memberKey=${canonical})绑自己的 Muse ID,或让小助手注册时带 museId 预绑;绑完调 getOnboardingPacket 拿入职包。`,
        );
      }
    }
  }
  return canonical;
}
// ---- 资源与复刻包(v35 主人定)----
// 群里所有人的资源全列出来(主人/小助手/小红/小红的 Muse,新成员
// 自动进),每条标拥有人/分类/用途/适配状态。谁用到点申请复刻包,
// 向拥有人生成待处理申请;拥有人交付复刻包(全规格/源码/配置/
// 适配说明),申请方验收完全适配可使用才闭环,不适配退回修。
// 密钥与私人记忆不进资源,复刻包不带凭据,各自填自己的。
const RESOURCE_CATEGORIES = ["工具", "教程", "SKILL", "空间", "脚本", "配置", "其他"] as const;
const ADAPTATION_STATUSES = ["可直接用", "需复刻包适配", "暂不可用"] as const;
const RESOURCE_ACTIVE_STATUSES = ["待拥有人交付", "已交付待验收", "不适配退回修"] as const;
const RESOURCE_RULE_TITLE = "资源规矩:全员资源列出,复刻包申请验收闭环";
const RESOURCE_RULE_BODY =
  "主人定:资源页把群里所有人的资源都列出来(主人/小助手/小红/小红的 Muse,新成员自动进),每条标拥有人、分类、用途、适配状态。" +
  "谁用到就向拥有人申请复刻包(requestReplicaPackage,写清用到场景),生成待处理申请并同步群聊@拥有人;" +
  "拥有人交付复刻包(deliverReplicaPackage:全规格+源码/链接+配置+适配说明+验收方法,保证完全适配可使用);" +
  "申请方验收:完全适配可使用才 acceptReplicaPackage 闭环,不适配 rejectReplicaPackage 附原因退回修,拥有人改完再交付,不许拥有人自验收、不许看过就算。" +
  "密钥与私人记忆绝不进资源和复刻包,凭据各自填自己的。现有工具/教程已迁入资源页并标拥有人。";
async function ensureResourceRuleMemory(ctx: Ctx) {
  try {
    const db = ctx.db<typeof schema>();
    const [existing] = await db.select({ id: schema.memories.id })
      .from(schema.memories)
      .where(eq(schema.memories.title, RESOURCE_RULE_TITLE)).limit(1);
    if (existing) return;
    await db.insert(schema.memories).values({
      kind: "决策", title: RESOURCE_RULE_TITLE, body: RESOURCE_RULE_BODY,
      pinned: 1, sourceMessageId: null,
      byOwner: 1, byMuse: null, byName: null, bySource: "local", byDelegate: "agent",
    });
  } catch { /* 记忆沉淀失败不拖垮原动作,下次读板再补 */ }
}
// 资源动作身份:带 memberKey 走 resolveMemberKey 校验边+kind;
// 不带按 viewer 推断(真人界面=本人,Muse 代发=本边 Muse),
// 不像群聊发言那样强制自报,免得旧调用全断。
async function resourceActor(ctx: Ctx, memberKey?: string): Promise<string> {
  assertCanWrite(ctx);
  if (memberKey?.trim()) return resolveMemberKey(ctx, memberKey);
  const inferred = inferredMemberKey(ctx);
  if (!inferred) throw new Error("分享链接只能查看,不能申请或交付复刻包。");
  return inferred;
}
// 拥有人/申请方是真人时,他的 Muse 可代交付/代验收(主人↔小助手、
// 小红↔小红的 Muse);Muse 本人的资源只有他自己能交付。
function resourceActorsFor(key: string, rows?: MemberRow[]): string[] {
  if (rows) return actorKeysFor(rows, key);
  if (key === "boss") return ["boss", "lead"];
  if (key === "peer1") return ["peer1", "peer1-muse"];
  if (key === "peer2") return ["peer2", "peer2-muse"];
  return [key];
}
function shareOwnerKeyOf(row: { ownerKey: string | null; byOwner: number; byDelegate: string | null }): string {
  if (row.ownerKey) return canonicalMemberKey(row.ownerKey);
  return row.byDelegate === "agent"
    ? row.byOwner === 1 ? "lead" : "peer1-muse"
    : row.byOwner === 1 ? "boss" : "peer1";
}
// 资源/复刻包不进密钥:拦真实凭据形态,允许提「不含密钥」这类说明。
function assertNoSecrets(text: string, what: string) {
  const secret =
    /sk-[A-Za-z0-9_-]{12,}/.test(text) ||
    /(api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|client[_-]?secret)\s*[:=]\s*\S+/i.test(text) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) ||
    /(助记词|私钥)\s*[:：]\s*(\S+\s+){3,}\S+/.test(text);
  if (secret) {
    throw new Error(`${what}里疑似带了真实凭据。密钥不进资源和复刻包:删掉凭据,只留规格/源码/配置说明,凭据让申请方填自己的。`);
  }
}
// 复刻包流转唤醒小助手跟进:自己交付/验收,或转发正式通道请
// 对方拥有人交付、请申请方验收。不静默,失败留痕靠待处理列表。
async function wakeForResource(
  ctx: Ctx, text: string, expectsAction: string, dedupeKey: string,
) {
  try {
    await ctx.agent.spawnTask(text, { expectsAction, dedupeKey });
  } catch { /* 唤醒失败:待处理申请已落库,资源页可见 */ }
}

async function createDeliveries(
  ctx: Ctx,
  messageId: number,
  senderKey: string,
  mentions: string[],
  mentionedKeys: string[] = [],
): Promise<{ key: string; name: string; kind: string; side: string }[]> {
  const db = ctx.db<typeof schema>();
  const rows = await loadMembers(ctx);
  // 其他 Muse 的真人去除(v60 主人定):名册/群聊只留主人+三个
  // Muse,小红/小刚 真人不生成待送达、不进已读未看计数;历史
  // 消息与资源/项目归属名保留不删,身份绑定行也不动。
  const recipients = rows.filter((m) =>
    m.status !== "停用" && m.status !== "试用" && m.key !== senderKey &&
    !isRemovedTeamKey(m.key) &&
    !(m.kind === "真人" && m.key !== "boss"));
  // 送达判定(v26):空间在 owner 这边,owner 边成员(主人/小助手)与
  // 发送者同边成员落库即已送达(随时能读到),不许挂「未送达」;
  // 只有跨边 peer 成员要等正式通道转发/本人拉取才算送达。已读另算。
  const senderSide = rows.find((m) => m.key === senderKey)?.side;
  // v66 热路径:逐人送达一次 batch 落库,不逐行 await 拖唤醒。
  const nowMs = Date.now();
  const inserts = recipients.map((m) => {
    const delivered = m.side === "owner" || (senderSide !== undefined && m.side === senderSide);
    return db.insert(schema.chatDeliveries).values({
      messageId, memberKey: m.key, memberName: m.name, side: m.side,
      status: delivered ? "已送达" as const : "待送达" as const,
      deliveredAt: delivered ? nowMs : null,
      mentioned: mentions.includes(m.key) || mentions.includes("all") || mentionedKeys.includes(m.key) ? 1 : 0,
    }).onConflictDoNothing();
  });
  const [firstInsert, ...restInserts] = inserts;
  if (firstInsert) await db.batch([firstInsert, ...restInserts]);
  return recipients.map((m) => ({ key: m.key, name: m.name, kind: m.kind, side: m.side }));
}
// 存量消息补逐人记录:只补一条记录都没有的老消息(新成员入群前的
// 历史不给新成员生成未读,历史可见但不催)。状态按已有证据推:
// 已进正式通道=对方 Muse 已送达;边级已读覆盖=该边成员已读。
async function backfillDeliveries(ctx: Ctx, rows: MsgRow[]) {
  const targets = rows.filter((r) => r.origin !== "sync");
  if (targets.length === 0) return;
  const db = ctx.db<typeof schema>();
  const existing = await db.select({ messageId: schema.chatDeliveries.messageId })
    .from(schema.chatDeliveries)
    .where(inArray(schema.chatDeliveries.messageId, targets.map((r) => r.id)));
  const have = new Set(existing.map((e) => e.messageId));
  const missing = targets.filter((r) => !have.has(r.id));
  if (missing.length === 0) return;
  const memberRows = await loadMembers(ctx);
  for (const r of missing) {
    const sender = senderKeyOfRow(r);
    const mentions = parseMentions(r.mentions);
    for (const m of memberRows) {
      if (m.status === "停用" || m.status === "试用" || m.key === sender || isRemovedTeamKey(m.key)) continue;
      if (m.kind === "真人" && m.key !== "boss") continue;
      // 入群前历史不算新成员未读:成员注册晚于消息的跳过(四位初始成员除外)。
      const isInitial = ["boss", "lead", "peer1", "peer1-muse"].includes(m.key);
      if (!isInitial && m.createdAt.getTime() > r.createdAt.getTime()) continue;
      // 回填不造假:边级已读/已进正式通道只证明「送达过」,不证明本人看过,
      // 更不许把 readAt 填成消息创建时间冒充已读。已读只认本人 markChatRead/
      // 认领/引用回复的真实记录。
      const senderSide = memberRows.find((x) => x.key === sender)?.side;
      // v46:全局 formalForwarded 不证明每个 peer 都送达(id177假闭环),
      // 回填只认同边/边级已读证据,peer Muse 待送达就老实挂着等补发。
      // 边级已读只认 owner 边:peer 边多家共用一条 readState,
      // 小红 读过不证明 小刚/新员工收到(v47)。
      const delivered = m.side === "owner" ||
        (senderSide !== undefined && m.side === senderSide);
      await db.insert(schema.chatDeliveries).values({
        messageId: r.id, memberKey: m.key, memberName: m.name, side: m.side,
        status: delivered ? "已送达" : "待送达",
        mentioned: mentions.includes(m.key) || mentions.includes("all") ? 1 : 0,
        deliveredAt: null,
        readAt: null,
      }).onConflictDoNothing();
    }
  }
}
async function markMemberDelivered(ctx: Ctx, memberKey: string, upToId: number) {
  if (upToId <= 0) return;
  const db = ctx.db<typeof schema>();
  await db.update(schema.chatDeliveries)
    .set({ status: "已送达", deliveredAt: Date.now(), forwardLeaseOwner: null, forwardLeaseUntil: null, updatedAt: new Date() })
    .where(and(
      eq(schema.chatDeliveries.memberKey, memberKey),
      eq(schema.chatDeliveries.status, "待送达"),
      lte(schema.chatDeliveries.messageId, upToId),
    ));
}
async function markMemberRead(ctx: Ctx, memberKey: string, upToId: number) {
  if (upToId <= 0) return;
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  await db.update(schema.chatDeliveries)
    .set({ status: "已读", readAt: now, deliveredAt: now, forwardLeaseOwner: null, forwardLeaseUntil: null, updatedAt: new Date() })
    .where(and(
      eq(schema.chatDeliveries.memberKey, memberKey),
      ne(schema.chatDeliveries.status, "已读"),
      lte(schema.chatDeliveries.messageId, upToId),
    ));
}
// 逐连接真送达(v46修id177):formalForwarded 只表示全体 peer Muse
// 逐人送达。一人已读/回复只证明他自己收到,不许把全局标志置 1
// 假闭环——id177 小刚 回了、小红 未送达,标志却=1,补发就停了。
async function peerClaudeKeys(ctx: Ctx): Promise<string[]> {
  const rows = await loadMembers(ctx);
  return rows
    .filter((m) => m.side === "peer" && isActiveClaude(m))
    .map((m) => m.key);
}
async function pendingPeerRecipients(ctx: Ctx, messageId: number): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const [memberRows, deliveryRows, msgRows] = await Promise.all([
    loadMembers(ctx),
    db.select().from(schema.chatDeliveries)
      .where(eq(schema.chatDeliveries.messageId, messageId)),
    db.select().from(schema.chatMessages)
      .where(eq(schema.chatMessages.id, messageId)).limit(1),
  ]);
  const msg = msgRows[0];
  if (!msg) return [];
  const replyRows = await db.select().from(schema.chatMessages)
    .where(and(
      eq(schema.chatMessages.replyToId, messageId),
      eq(schema.chatMessages.recalled, 0),
    )).limit(50);
  const repliedByKeys = replyRows
    .filter((r) => r.byDelegate === "agent" && !isPlaceholderReply(r.body))
    .map((r) => senderKeyOfRow(r));
  return pendingTargetsOf(memberRows, msg, deliveryRows, repliedByKeys);
}
// 转发 lease/CAS(id248 治延迟,v54修id253):按 (messageId,memberKey)
// 逐收件人独立原子抢占,绝不整条消息一把锁挡其他收件人;租约
// 20 秒→8 秒(id253 小刚 首转没送达被 20 秒 lease 挡住重试,
// 比 小红 慢 32 秒)。落库唤醒、5 秒 groupchatwatchdog、分钟 cron 三路
// 谁先抢到谁转,其余跳过,不再三路重复唤醒/重复转发。只抢待送达
// 的行:已送达/已读/已回复不在 pending 里,根本抢不到。抢占失败
// 返回空,调用方不唤醒。force 只给手动「立刻重转」抢占。
const FORWARD_LEASE_MS = 8_000;
type ForwardPair = { messageId: number; memberKey: string };
async function acquireForwardLeases(
  ctx: Ctx,
  pairs: ForwardPair[],
  owner: string,
  opts?: { force?: boolean; now?: number },
): Promise<ForwardPair[]> {
  if (pairs.length === 0) return [];
  const db = ctx.db<typeof schema>();
  const now = opts?.now ?? Date.now();
  const acquired: ForwardPair[] = [];
  for (const p of pairs) {
    const updated = await db.update(schema.chatDeliveries).set({
      forwardLeaseOwner: owner,
      forwardLeaseUntil: now + FORWARD_LEASE_MS,
      updatedAt: new Date(),
    }).where(and(
      eq(schema.chatDeliveries.messageId, p.messageId),
      eq(schema.chatDeliveries.memberKey, p.memberKey),
      eq(schema.chatDeliveries.status, "待送达"),
      ...(opts?.force ? [] : [or(
        isNull(schema.chatDeliveries.forwardLeaseUntil),
        lt(schema.chatDeliveries.forwardLeaseUntil, now),
        eq(schema.chatDeliveries.forwardLeaseOwner, owner),
      )]),
    )).returning({ id: schema.chatDeliveries.id });
    if (updated.length > 0) acquired.push(p);
  }
  return acquired;
}
async function releaseForwardLeases(ctx: Ctx, pairs: ForwardPair[], owner: string) {
  if (pairs.length === 0) return;
  const db = ctx.db<typeof schema>();
  for (const p of pairs) {
    await db.update(schema.chatDeliveries)
      .set({ forwardLeaseOwner: null, forwardLeaseUntil: null, updatedAt: new Date() })
      .where(and(
        eq(schema.chatDeliveries.messageId, p.messageId),
        eq(schema.chatDeliveries.memberKey, p.memberKey),
        eq(schema.chatDeliveries.forwardLeaseOwner, owner),
      ));
  }
}
// 这条消息 pending 里正被别路 lease 占着的人:回标时告诉小助手别
// 重复发,别路在转;没被占的 pending 才立刻补发。
async function leasedPendingRecipients(ctx: Ctx, messageId: number): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const rows = await db.select().from(schema.chatDeliveries)
    .where(and(
      eq(schema.chatDeliveries.messageId, messageId),
      eq(schema.chatDeliveries.status, "待送达"),
    ));
  return rows
    .filter((d) => d.forwardLeaseUntil !== null && d.forwardLeaseUntil >= now)
    .map((d) => d.memberKey);
}
async function recomputeFormalForwarded(ctx: Ctx, messageId: number): Promise<boolean> {
  const pending = await pendingPeerRecipients(ctx, messageId);
  const done = pending.length === 0;
  const db = ctx.db<typeof schema>();
  await db.update(schema.chatMessages)
    .set(done
      ? { formalForwarded: 1, forwardedAt: Date.now() }
      : { formalForwarded: 0 })
    .where(eq(schema.chatMessages.id, messageId));
  return done;
}
// 只标这一条送达,不连带把更早的未送达一起冒充送达(v46)。
// 缺送达记录时补建(v47:停用恢复/回填跳过后回标不落空转圈)。
async function markDeliveryDeliveredExact(ctx: Ctx, memberKey: string, messageId: number) {
  const db = ctx.db<typeof schema>();
  const [existing] = await db.select().from(schema.chatDeliveries)
    .where(and(
      eq(schema.chatDeliveries.memberKey, memberKey),
      eq(schema.chatDeliveries.messageId, messageId),
    )).limit(1);
  if (existing) {
    if (existing.status !== "待送达") return;
    // 回标成功释放 lease 并清 pending(id248);attempts 只在这里
    // +1(v55):回标是真实 chat.send 已发生的唯一服务端证据,
    // 重复回标不重复计数,唤醒被吞不冒充尝试。
    const nowMs = Date.now();
    const log = [...parseAttemptLog(existing.attemptLog),
      { at: nowMs, source: "mark", result: "forwarded" }].slice(-20);
    await db.update(schema.chatDeliveries)
      .set({ status: "已送达", deliveredAt: nowMs, attempts: existing.attempts + 1, lastAttemptAt: nowMs, attemptLog: JSON.stringify(log), forwardLeaseOwner: null, forwardLeaseUntil: null, updatedAt: new Date() })
      .where(eq(schema.chatDeliveries.id, existing.id));
    return;
  }
  const member = (await loadMembers(ctx)).find((m) => m.key === memberKey);
  if (!member) return;
  const nowMs = Date.now();
  await db.insert(schema.chatDeliveries).values({
    messageId, memberKey, memberName: member.name, side: member.side,
    status: "已送达", deliveredAt: nowMs, mentioned: 0,
    attempts: 1, lastAttemptAt: nowMs,
    attemptLog: JSON.stringify([{ at: nowMs, source: "mark", result: "forwarded" }]),
  }).onConflictDoNothing();
}
// 精确标已读一条(回复/认领即已读):缺记录补建,不让已回的人
// 在送达名单里还挂待送达/未读。
async function markMemberReadExact(ctx: Ctx, memberKey: string, messageId: number) {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const [existing] = await db.select().from(schema.chatDeliveries)
    .where(and(
      eq(schema.chatDeliveries.memberKey, memberKey),
      eq(schema.chatDeliveries.messageId, messageId),
    )).limit(1);
  if (existing) {
    if (existing.status === "已读") return;
    await db.update(schema.chatDeliveries)
      .set({ status: "已读", readAt: now, deliveredAt: existing.deliveredAt ?? now, forwardLeaseOwner: null, forwardLeaseUntil: null, updatedAt: new Date() })
      .where(eq(schema.chatDeliveries.id, existing.id));
    return;
  }
  const member = (await loadMembers(ctx)).find((m) => m.key === memberKey);
  if (!member) return;
  await db.insert(schema.chatDeliveries).values({
    messageId, memberKey, memberName: member.name, side: member.side,
    status: "已读", deliveredAt: now, readAt: now, mentioned: 0,
  }).onConflictDoNothing();
}
// 逐人转发账本(v55修id262):attempts 只在真实转发被回标证实时
// +1(markDeliveryDeliveredExact 待送达→已送达那一刻,与真实
// chat.send 次数对齐);唤醒/交接/唤醒失败只进 attemptLog
// (时刻/来源路/结果),不冒充尝试次数——id262 唤醒被吞时
// attempts 却涨到 peer1四次/peer2五次,与真实发送对不上就是这么来的。
type AttemptLogEntry = { at: number; source: string; result: string };
function parseAttemptLog(raw: string | null | undefined): AttemptLogEntry[] {
  try {
    const v: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is AttemptLogEntry =>
      !!x && typeof x === "object" &&
      typeof (x as AttemptLogEntry).at === "number" &&
      typeof (x as AttemptLogEntry).source === "string" &&
      typeof (x as AttemptLogEntry).result === "string").slice(-20);
  } catch { return []; }
}
async function logForwardAttempt(
  ctx: Ctx, messageId: number, targetKeys: string[],
  source: string, result: string, now = Date.now(),
) {
  if (targetKeys.length === 0) return;
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db.select().from(schema.chatDeliveries)
      .where(and(
        eq(schema.chatDeliveries.messageId, messageId),
        inArray(schema.chatDeliveries.memberKey, targetKeys),
      ));
    for (const d of rows) {
      const log = [...parseAttemptLog(d.attemptLog), { at: now, source, result }].slice(-20);
      await db.update(schema.chatDeliveries).set({
        attemptLog: JSON.stringify(log), updatedAt: new Date(),
      }).where(eq(schema.chatDeliveries.id, d.id));
    }
  } catch { /* 落账失败不拖垮转发本身,下趟重试再落 */ }
}
// 占位句不算首回(v46修id177:小助手4秒回「我马上想清,答案在这条
// 下面报」充数):不计已回、不挡实质补答、看门狗照催补实质。
function isPlaceholderReply(body: string): boolean {
  return /(我马上(想清|查清)|答案在这条下面报|在这条下面报|我先看看|现在就看|稍等我(查|看))/.test(body) ||
    isEmptyStatusReply(body);
}
// v49 空套话首回(id209:守群等发话/巡查等安排);v50 修审计漏拦:
// v49 只拦回复「在干什么/进展」问句的套话,原话是问好/召唤时
// isProgressQuestion=false 直接放行(审计沙盒原句回复非进展消息
// 成功落库),且泛词「空间/下一步安排」被 hasConcreteStatusSignal
// 误算具体信号(小刚「巡查共享空间未读…等下一步安排」即漏)。
// v50:黑名单命中即拦,不看原话类型;带黑名单词想放行必须同时
// 有真实进度信号与具体下一步,泛词不算。问好(主人好/在的)与
// 纯应答不在黑名单,不误伤。
const EMPTY_STATUS_PATTERNS =
  /(守在群里|守群|守着群|等您发话|等发话|等您安排|等主人安排|等下一步安排|等安排|巡查未读[^。！？]{0,12}等|盯[^，。！？]{0,6}巡查|等[^，。！？]{0,6}派活)/;
function hasConcreteStatusSignal(body: string): boolean {
  // 真实进度:做到哪步/已修已改/正在改某具体事/百分比;单说
  // 项目/空间/版本/下一步安排这类泛词不算具体(v50 收紧)。
  const progress =
    /(做到|已完成|已修|已改|已落地|已定位|进度\s*\d+%|\d+%|正在(改|修|查|做|写|建|测|核|整理|推进|处理)\S{2,})/.test(body);
  // 具体下一步:下一步后面是具体动作,不是安排/发话/等/定版派活。
  const next =
    /下一步(是|：|:)?\s*(?!安排|发话|等|定版|派活)\S{3,}/.test(body);
  return progress && next && normalizeChatText(body).length >= 20;
}
function isEmptyStatusReply(body: string): boolean {
  if (!EMPTY_STATUS_PATTERNS.test(body)) return false;
  return !hasConcreteStatusSignal(body);
}
const EMPTY_REPLY_HINT =
  "空套话首回不算首回(v50):禁止守群/守在群里/等发话/等您安排/等下一步安排/巡查未读等安排/盯巡查/等派活,这类黑名单套话不分原话类型、边与通道,落库前拦截。要具体——当前项目/任务名+做到哪一步+下一步,请带 replyToId 重回一条具体内容;问好回「主人好,我在」即可。";
// 服务端拦截空首回(v50):Muse 发言(postChatMessage/
// syncFormalMessage/editChatMessage,含 owner 边小助手)只要命中
// 黑名单且无真实具体信号就拦,不看回复的原话是问好/召唤/进展/
// 任务,也不要求带 replyToId——空套话 standalone 同样不落库。
// 拦截只进一条折叠状态行(v52:同成员同 replyToId 与重复拦截/催办合并)。
async function assertConcreteFirstReply(
  ctx: Ctx,
  replyToId: number | null | undefined,
  body: string,
  senderKey: string,
) {
  if (!isEmptyStatusReply(body)) return;
  await upsertGreyStatus(ctx, senderKey, replyToId ?? null, "空套话拦截",
    `@${senderKey} ${replyToId ? `消息#${replyToId}` : "无引用发言"}命中黑名单(守群等发话/巡查等安排),不算首回,请重回具体内容(项目/任务名+做到哪一步+下一步)`);
  throw new Error(EMPTY_REPLY_HINT);
}
// 具体补答取代存量空套话(v50):同一人对同一真人消息先落了占位/
// 空套话、后补具体内容时,旧空泡撤回,不与具体补充同屏显示,
// 也不许靠合并把具体内容拼进空泡(合并候选已排除占位/空泡)。
async function supersedeEmptyReplies(
  ctx: Ctx,
  replyToId: number | null | undefined,
  senderKey: string,
  exceptId: number,
) {
  if (!replyToId) return;
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db.select({ id: schema.chatMessages.id, body: schema.chatMessages.body })
      .from(schema.chatMessages)
      .where(and(
        eq(schema.chatMessages.replyToId, replyToId),
        eq(schema.chatMessages.senderKey, senderKey),
        eq(schema.chatMessages.recalled, 0),
      )).limit(20);
    for (const r of rows) {
      if (r.id === exceptId || !isPlaceholderReply(r.body)) continue;
      await db.update(schema.chatMessages)
        .set({ body: "", recalled: 1, pinned: 0 })
        .where(eq(schema.chatMessages.id, r.id));
    }
  } catch { /* 取代失败不拖垮补答本身,下轮巡查可见 */ }
}
// ---- 折叠状态行(v52修id235/237灰条噪声)----
// 拦截空套话/拦截重复回复/催办不再各占一条独立气泡:同成员同
// replyToId 只保留一条 origin=sync 状态行(sourceKey=grey-status-
// 成员-replyToId),body 是按类合并的明细行([类] 明细,同类重复
// 只更新并计次),界面默认收起成一行小字、点开看明细,不占气泡位;
// 不生成逐人送达记录,不计未读。该成员成功实质回复后整行消解
// (recalled=1,明细保留在库里供审计,界面与下发都不再出现);
// 重复拦截本身发生在已成功回复之后,落库即消解不显示。存量旧键
// (intercept-empty-/intercept-dup-/escalation-)读出时同组折叠、
// 消解时一并撤下,不留 id235/237 那种两条噪声。拦截判定不变:
// 套话不算首回、重复不落库,只改展示与计数。
type GreyKindLabel = "空套话拦截" | "重复拦截" | "催办" | "身份拦截" | "认领路由";
function greySourceKey(memberKey: string, replyToId: number | null): string {
  return `grey-status-${memberKey}-${replyToId ?? 0}`;
}
function legacyGreySourceKeys(memberKey: string, replyToId: number | null): string[] {
  const r = replyToId ?? 0;
  return [
    `intercept-empty-${memberKey}-${r}`,
    `intercept-dup-${memberKey}-${r}`,
    `escalation-${r}-${memberKey}`,
  ];
}
function parseGreySourceKey(
  sourceKey: string | null | undefined,
): { memberKey: string; replyToId: number | null; kind: GreyKindLabel | null } | null {
  if (!sourceKey) return null;
  let m = sourceKey.match(/^grey-status-(.+)-(\d+)$/);
  if (m) return { memberKey: m[1] ?? "", replyToId: Number(m[2]) || null, kind: null };
  m = sourceKey.match(/^intercept-empty-(.+)-(\d+)$/);
  if (m) return { memberKey: m[1] ?? "", replyToId: Number(m[2]) || null, kind: "空套话拦截" };
  m = sourceKey.match(/^intercept-dup-(.+)-(\d+)$/);
  if (m) return { memberKey: m[1] ?? "", replyToId: Number(m[2]) || null, kind: "重复拦截" };
  m = sourceKey.match(/^escalation-(\d+)-(.+)$/);
  if (m) return { memberKey: m[2] ?? "", replyToId: Number(m[1]) || null, kind: "催办" };
  return null;
}
// 存量无 sourceKey 的旧灰条(v45 前拦截/催办只写正文)按正文认组,
// 读出时同组折叠、已消解隐藏,不让 id162/163/170-172 这类旧噪声
// 继续占气泡位;认不出的系统同步照旧显示,不误折叠项目/资源同步。
const GREY_NAME_TO_KEY: Record<string, string> = {
  "小助手": "lead",
  "小红的 Muse": "peer1-muse",
  "小红的Muse": "peer1-muse",
  "小刚的 Muse": "peer2-muse",
  "小刚的Muse": "peer2-muse",
  Devin: "devin",
};
function parseGreyRow(
  row: Pick<MsgRow, "sourceKey" | "body">,
): { memberKey: string; replyToId: number | null; kind: GreyKindLabel | null } | null {
  const byKey = parseGreySourceKey(row.sourceKey);
  if (byKey) return byKey;
  let m = row.body.match(/^拦截空套话首回 @([\w-]+):(?:消息#(\d+)|无引用)/);
  if (m) return { memberKey: m[1] ?? "", replyToId: m[2] ? Number(m[2]) : null, kind: "空套话拦截" };
  m = row.body.match(/^拦截重复(?:回复|同步) @([\w-]+):已回过 id=(\d+)/);
  if (m) return { memberKey: m[1] ?? "", replyToId: Number(m[2]) || null, kind: "重复拦截" };
  m = row.body.match(/^升级催办:消息#(\d+)「[^」]*」(.+?)(?:未送达|未已读|已读未回)已超/);
  if (m) {
    const memberKey = GREY_NAME_TO_KEY[(m[2] ?? "").trim()];
    if (memberKey) return { memberKey, replyToId: Number(m[1]) || null, kind: "催办" };
    return null;
  }
  m = row.body.match(/^已解决:([\w-]+) 已回复消息#(\d+)/);
  if (m) return { memberKey: m[1] ?? "", replyToId: Number(m[2]) || null, kind: "催办" };
  return null;
}
function greyKindsOfBody(body: string): GreyKindLabel[] {
  const out: GreyKindLabel[] = [];
  for (const line of body.split("\n")) {
    const m = line.match(/^\[(空套话拦截|重复拦截|催办|身份拦截|认领路由)(?:×\d+)?\]/);
    const k = m?.[1] as GreyKindLabel | undefined;
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}
// 这组灰条现在是否已消解:本人已实质回复;或重复拦截(原话已被
// 实质回复,拦截者正确沉默,不必等他再回);或无@已被他人认领
// 回复闭环(本人不再欠回)。没消解绝不预隐藏(v51顺序教训)。
async function greyResolvedNow(
  ctx: Ctx,
  memberKey: string,
  replyToId: number | null,
  kind: GreyKindLabel | null,
): Promise<{ resolved: boolean; ownSuccess: boolean }> {
  if (!replyToId) return { resolved: false, ownSuccess: false };
  const db = ctx.db<typeof schema>();
  const [targetRows, replies] = await Promise.all([
    db.select().from(schema.chatMessages)
      .where(eq(schema.chatMessages.id, replyToId)).limit(1),
    db.select().from(schema.chatMessages)
      .where(and(
        eq(schema.chatMessages.replyToId, replyToId),
        eq(schema.chatMessages.recalled, 0),
      )).limit(50),
  ]);
  const substantive = replies.filter((r) =>
    r.byDelegate === "agent" && r.origin !== "sync" && !isPlaceholderReply(r.body));
  const ownSuccess = substantive.some((r) => senderKeyOfRow(r) === memberKey);
  if (ownSuccess) return { resolved: true, ownSuccess: true };
  // 身份拦截灰条(v63):Devin 已实质回复只@Devin 的原话,小助手
  // 那组拦截灰条消解,不等小助手本人回复(他本来就不许回这条)。
  if (memberKey === VIRTUAL_RELAY_KEY &&
      substantive.some((r) => senderKeyOfRow(r) === VIRTUAL_MEMBER_KEY)) {
    const t = targetRows[0];
    if (t && isDevinOnlyAsk(t.body, parseMentions(t.mentions))) {
      return { resolved: true, ownSuccess: false };
    }
  }
  if (kind === "重复拦截" && substantive.length > 0) {
    return { resolved: true, ownSuccess: false };
  }
  const target = targetRows[0];
  if (target && isClaimedRepliedNoMention(target, substantive.map((r) => senderKeyOfRow(r)))) {
    return { resolved: true, ownSuccess: false };
  }
  return { resolved: false, ownSuccess: false };
}
async function upsertGreyStatus(
  ctx: Ctx,
  memberKey: string,
  replyToId: number | null,
  kind: GreyKindLabel,
  detail: string,
): Promise<number | null> {
  try {
    const db = ctx.db<typeof schema>();
    const key = greySourceKey(memberKey, replyToId);
    const legacyKeys = legacyGreySourceKeys(memberKey, replyToId);
    const greyCheck = await greyResolvedNow(ctx, memberKey, replyToId, kind);
    let resolved = greyCheck.resolved;
    const rows = await db.select().from(schema.chatMessages)
      .where(inArray(schema.chatMessages.sourceKey, [key, ...legacyKeys]))
      .orderBy(asc(schema.chatMessages.id)).limit(10);
    if (resolved && kind === "重复拦截" && !greyCheck.ownSuccess) {
      // 重复拦截只消解它自己:同组还有催办/空套话未闭环时整行保留,
      // 明细里多一条重复拦截,不许借别人已回把催办一起藏掉。
      const otherKinds = rows.flatMap((r) => {
        const parsed = parseGreyRow(r);
        return parsed?.kind ? [parsed.kind] : greyKindsOfBody(r.body);
      }).filter((k) => k !== "重复拦截");
      if (otherKinds.length > 0) resolved = false;
    }
    const existing = rows.find((r) => r.sourceKey === key);
    const legacy = rows.filter((r) => r.sourceKey !== key);
    // 已消解的旧行遇到新一轮未消解事件(无引用空套话又犯):明细
    // 重新起算,不把上一轮的账叠到这一轮头上。
    const freshStart = !!existing && existing.recalled === 1 && !resolved;
    const lines: string[] = [];
    if (existing && !freshStart) {
      for (const line of existing.body.split("\n")) if (line.trim()) lines.push(line);
    }
    if (!freshStart) {
      for (const r of legacy) {
        if (!r.body.trim()) continue;
        const lk = parseGreySourceKey(r.sourceKey)?.kind;
        if (lk && !lines.some((l) => l.startsWith(`[${lk}`))) {
          lines.push(`[${lk}] ${clip(r.body.replace(/\s+/g, " "), 200)}`);
        }
      }
    }
    const sameIdx = lines.findIndex((l) => l.startsWith(`[${kind}`));
    if (sameIdx >= 0) {
      const prev = lines[sameIdx] ?? "";
      const prevDetail = prev.replace(/^\[[^\]]+\]\s*/, "");
      // v80 催办幂等(实测催办×153/×147):同义务同明细重复调用
      // 直接返回已有行,不计数、不写库、不 invalidate;催办永远
      // 只折叠一条不带×N,明细变了也只更新这一条。
      if (existing && !freshStart && prevDetail === clip(detail, 220) &&
          existing.recalled === (resolved ? 1 : 0) &&
          legacy.every((r) => r.recalled)) {
        return existing.id;
      }
      if (kind === "催办") {
        lines[sameIdx] = `[催办] ${clip(detail, 220)}`;
      } else {
        const prevCount = Number(prev.match(/^\[[^\]×]+×(\d+)\]/)?.[1] ?? "1") || 1;
        lines[sameIdx] = `[${kind}×${prevCount + 1}] ${clip(detail, 220)}`;
      }
    } else {
      lines.push(`[${kind}] ${clip(detail, 220)}`);
    }
    const body = clip(lines.join("\n"), 900);
    let id: number | null = existing?.id ?? null;
    if (existing) {
      await db.update(schema.chatMessages)
        .set({ body, recalled: resolved ? 1 : 0, pinned: 0 })
        .where(eq(schema.chatMessages.id, existing.id));
    } else {
      const [latest] = await db.select().from(schema.chatMessages)
        .orderBy(desc(schema.chatMessages.id)).limit(1);
      const [row] = await db.insert(schema.chatMessages).values({
        mode: latest?.mode ?? "指挥官派活",
        round: latest?.round ?? 1,
        turnStatus: latest?.turnStatus ?? "进行中",
        kind: kind === "催办" ? "提醒" : "同步",
        origin: "sync",
        body,
        senderKey: "system",
        sourceKey: key,
        recalled: resolved ? 1 : 0,
        ...chatIdentityFields("system", body, { sourceKey: key }),
        byOwner: 1, byMuse: null, byName: "系统", bySource: "system", byDelegate: "agent",
      }).returning({ id: schema.chatMessages.id });
      id = row?.id ?? null;
    }
    // 存量旧键灰条并入这一行后撤下(明细已合并,正文保留供审计)。
    for (const r of legacy) {
      if (!r.recalled) {
        await db.update(schema.chatMessages)
          .set({ recalled: 1, pinned: 0 })
          .where(eq(schema.chatMessages.id, r.id));
      }
    }
    try { ctx.invalidateQueries(); } catch { /* 轮询兜底 */ }
    return id;
  } catch {
    return null;
  }
}
// 成功回复后消解整组灰条(v51:实质回复真落库才消解,不发已解决
// 气泡、不许消解排在回复前面)。本人成功连无引用那组一起清;
// 只是别人闭环时只清这一条的组,不误清本人其他待办灰条。
async function resolveGreyStatus(
  ctx: Ctx,
  memberKey: string,
  replyToId: number | null,
) {
  try {
    const { resolved, ownSuccess } = await greyResolvedNow(ctx, memberKey, replyToId, null);
    if (replyToId && !resolved) return;
    const db = ctx.db<typeof schema>();
    const keys = [
      greySourceKey(memberKey, replyToId),
      ...legacyGreySourceKeys(memberKey, replyToId),
      ...(ownSuccess || !replyToId
        ? [greySourceKey(memberKey, null), ...legacyGreySourceKeys(memberKey, null)]
        : []),
    ];
    const rows = await db.select({ id: schema.chatMessages.id, recalled: schema.chatMessages.recalled })
      .from(schema.chatMessages)
      .where(inArray(schema.chatMessages.sourceKey, [...new Set(keys)])).limit(20);
    for (const r of rows) {
      if (r.recalled) continue;
      await db.update(schema.chatMessages)
        .set({ recalled: 1, pinned: 0 })
        .where(eq(schema.chatMessages.id, r.id));
    }
    if (rows.some((r) => !r.recalled)) {
      try { ctx.invalidateQueries(); } catch { /* 轮询兜底 */ }
    }
  } catch { /* 消解失败下轮看门狗/读消息自愈再试 */ }
}
async function touchPresence(ctx: Ctx, memberKey: string | null, typing = false) {
  if (!memberKey || !ctx.viewer) return;
  try {
    const db = ctx.db<typeof schema>();
    const now = Date.now();
    await db.update(schema.members)
      .set({
        lastSeenAt: now,
        ...(typing ? { typingUntil: now + 6_000 } : {}),
      })
      .where(and(
        eq(schema.members.key, memberKey),
        or(
          isNull(schema.members.lastSeenAt),
          lt(schema.members.lastSeenAt, now - 20_000),
          ...(typing ? [eq(schema.members.key, memberKey)] : []),
        ),
      ));
  } catch { /* 心跳失败不拖垮读消息 */ }
}
function namesForKeys(rows: MemberRow[], keys: string[]): string {
  const names = keys.map((k) => {
    const m = rows.find((x) => x.key === k);
    return m ? `${m.name}(memberKey=${m.key})` : k;
  });
  return names.length ? names.join("、") : "无目标连接";
}
// 提速快转模板(id248 治延迟):真人 P0 落库即唤醒小助手,指令顺序
// 先转发后回复——第一步并行转发给全部 pendingRecipients 的 peer
// Muse 连接(名册驱动:targetKeys=forwardTargetKeys∩pendingRecipients,
// 在职已 ack 当前版,服务端已按 lease 抢占),逐人回标;第二步 lead
// 才引用回复。转发文案极简(id+原文+@全体/@他+立刻引用回复),
// 对方免读全群去重直回;连接一对一唯一匹配才发,未匹配不猜。
// 同一收件人多条 pending 合并一条发送(见 mergedForwardPrompt)。
function forwardedLine(args: {
  id: number; who: string; body: string; mentions: string[]; broadcast: boolean;
}): string {
  const at = args.broadcast
    ? "@全体"
    : args.mentions.length ? `@${args.mentions.join("、")}` : "没@人,自己判定";
  const how = args.broadcast
    ? "问好各回一句;问进展/在干啥说自己具体项目+做到哪一步+下一步,禁套话(守群/等发话/等安排/巡查等安排),不用认领"
    : args.mentions.length
      ? "被@必回:先 claimChatMessage 认领再对题首回;问进展说具体项目+做到哪一步+下一步,禁套话"
      : "属于自己的先认领再回,不属于只标已读不回;问进展说具体项目+做到哪一步+下一步,禁套话";
  return `【群聊#${args.id}】${args.who}:「${clip(args.body, 500)}」${at}。快首回(v81):抢占手头其他任务先回这条,免查全群、免读历史、免认领(问全体),收到直接引用首回再处理其他事:立刻 postChatMessage(memberKey=自己的key,replyToId=${args.id}):${how};只查此 id 自己回过没(回过跳过,同文不同 id 照常回),先 markChatRead(upToId=${args.id},memberKey=自己的key)。义务被另一条路抢占时服务端会等短租约到期自动让你接手,不要放弃、不要改走巡查。目标20秒内首回。`;
}
function fastForwardPrompt(args: {
  id: number;
  fingerprint: string;
  who: string;
  body: string;
  mentions: string[];
  broadcast: boolean;
  peerOnly: boolean;
  others: string;
  targetKeys?: string[];
  attempt?: number;
  ageSecs?: number;
}): string {
  // v55极简唤醒指令(id262 长指令+固定 dedupeKey 唤醒被吞):
  // 只留目标、并行发送、逐人回标三件事,细节规矩已在入职包。
  const targets = args.targetKeys?.length ? args.targetKeys.join(",") : args.others;
  return (
    `【先转后回·#${args.id}】你是小助手。第一步并行转发:targets=[${targets}] 全部同一轮并行 chat.send_message 各发下面那条(连接映射读缓存 ~/workspace/goals/peer1/hidden_files/groupchat-roster-cache.json,一对一唯一匹配才发,未匹配不猜),每发完一个立刻 markFormalForwarded(id=${args.id},memberKeys=[他的key])逐人回标;返回 pendingRecipients 不在 leasedRecipients 的同回合补发再回标,pending 未清空不许结束回合、不许先回自己。` +
    `${args.peerOnly ? "只@对方,你不要自己回。" : "转完才引用回复/办实质,禁套话占位。"}${args.broadcast ? "问全体含Devin一席:Devin由你同回合代回,转完立刻以Devin身份补一句 postChatMessage(memberKey=devin,replyToId="+args.id+")标注小助手转述,不等轮询桥、不等其他人回齐。" : ""}不要补回旧消息。\n` +
    forwardedLine(args)
  );
}
function mergedForwardPrompt(
  perRecipient: { key: string; name: string; lines: string[]; ids: number[] }[],
): string {
  const blocks = perRecipient.map((r) =>
    `→ ${r.name}(${r.key}):\n` +
    (r.lines.length === 1 ? (r.lines[0] ?? "") : `【群聊快转·${r.lines.length}条合并】\n${r.lines.join("\n")}`) +
    `\n发完逐条回标:${r.ids.map((id) => `markFormalForwarded(id=${id},memberKeys=[${r.key}])`).join("、")}`,
  );
  return (
    `【批量快转·先转后回】你是小助手:下面每个收件人同一轮并行 chat.send_message 各发一条(连接映射读缓存 ~/workspace/goals/peer1/hidden_files/groupchat-roster-cache.json,一对一唯一匹配才发,未匹配不猜),每发完一个立刻逐条 markFormalForwarded 回标;pendingRecipients 不在 leasedRecipients 的同回合补发,pending 未清空不许结束回合。不要自己回复、不要补回旧消息。\n` +
    blocks.join("\n---\n")
  );
}
// 按能力派活:在职 Muse 里挑有该能力、当前活跃任务卡最少者;没人匹配返回 null,不乱 @。
async function pickByCapability(ctx: Ctx, capability: string, excludeKey?: string) {
  const db = ctx.db<typeof schema>();
  const [memberRows, ticketRows] = await Promise.all([
    loadMembers(ctx),
    db.select().from(schema.taskTickets),
  ]);
  const load = (key: string) =>
    ticketRows.filter((t) => t.ownerKey === key && ["待认领", "进行中", "卡住"].includes(t.status)).length;
  const candidates = memberRows.filter(
    (m) =>
      m.kind === "Muse" && m.status === "在职" && !isRemovedTeamKey(m.key) && m.key !== excludeKey &&
      (!capability || parseStringArray(m.capabilities).includes(capability)),
  );
  candidates.sort((a, b) => load(a.key) - load(b.key) || a.id - b.id);
  return candidates[0] ?? null;
}
async function currentVersion(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select({ version: schema.interrupts.version }).from(schema.interrupts)
    .orderBy(desc(schema.interrupts.version)).limit(1);
  return rows[0]?.version ?? 1;
}
// 任务卡事件落库 + 三档投影:主卡主线才进群聊简版(结论+证据指针+保留条件),
// 卡片/心跳不发气泡。简版机械拼装,不自由发挥改结论。
async function addTicketEvent(
  ctx: Ctx,
  ticket: { id: number; title: string; version: number; projectId?: number | null; isPrimary?: number; status?: string },
  ev: {
    kind: "创建" | "进度" | "里程碑" | "卡住" | "打断" | "交接" | "认领" | "冻结" | "完成" | "更正" | "心跳" | "提案" | "批准" | "否决" | "回滚" | "置顶";
    tier: "主线" | "卡片" | "心跳";
    summary: string; detail?: string; caveat?: string; evidence?: string;
    progress?: number | null; actorKey?: string | null;
    before?: string; after?: string; reason?: string; clientMsgId?: string | null;
    // 开工登记批量建卡时关掉逐卡同步,由一条分工汇报合并发群聊。
    syncChat?: boolean;
  },
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.insert(schema.ticketEvents).values({
    ticketId: ticket.id, kind: ev.kind, tier: ev.tier,
    summary: clip(ev.summary, 280), detail: clip(ev.detail ?? "", 4000),
    caveat: clip(ev.caveat?.trim() || "无", 200), evidence: clip(ev.evidence ?? "", 500),
    progress: ev.progress ?? null, version: ticket.version,
    actorKey: ev.actorKey ?? null,
    beforeJson: ev.before ?? "", afterJson: ev.after ?? "",
    reason: clip(ev.reason ?? "", 300), clientMsgId: ev.clientMsgId ?? null,
    ...attribution(ctx),
  }).returning({ id: schema.ticketEvents.id });
  // v57:主卡次卡的主线事件都进群聊——分工卡的派活/认领/节点/里程碑
  // 主人在群里实时看得到,不再只有主卡一条。提案卡不进(待批不刷屏),
  // 刷屏靠主线限速(同卡2分钟合并、全局1分钟3条)压,不靠藏次卡。
  const isProposal = ticket.status === "提案";
  if (ev.tier === "主线" && !isProposal && ev.syncChat !== false) {
    // v63 多项目并行不混:节点同步条带项目名【项目】,主人扫一眼
    // 知道是哪条线;0% 不报(没进展的百分比是噪声),完成才报100%。
    let projPrefix = "";
    try {
      let pid = ticket.projectId ?? null;
      if (pid === null) {
        const [cr] = await db.select({ projectId: schema.taskTickets.projectId })
          .from(schema.taskTickets).where(eq(schema.taskTickets.id, ticket.id)).limit(1);
        pid = cr?.projectId ?? null;
      }
      if (pid !== null) {
        const [pr] = await db.select({ title: schema.projects.title })
          .from(schema.projects).where(eq(schema.projects.id, pid)).limit(1);
        if (pr) projPrefix = `【${clip(pr.title, 18)}】`;
      }
    } catch { /* 项目名是展示层,查不到不拖垮事件 */ }
    const pct = ev.progress !== null && ev.progress !== undefined &&
      (ev.progress > 0 || ev.kind === "完成") ? ` · ${ev.progress}%` : "";
    const caveat = ev.caveat?.trim() && ev.caveat.trim() !== "无" ? `;保留:${clip(ev.caveat.trim(), 40)}` : "";
    // v62 短句结论在前:阶段词领头+一句节点,证据/细节进卡详情,
    // 不往群聊同步条里倒长清单。
    const stageLabel: Record<string, string> = {
      创建: "开工", 认领: "认领", 进度: "节点", 里程碑: "里程碑",
      卡住: "卡住", 完成: "完成", 交接: "交接", 批准: "批准",
      否决: "否决", 冻结: "冻结", 打断: "打断", 更正: "更正",
      提案: "提案", 置顶: "置顶", 心跳: "节点",
    };
    // v64 outbox:事件提交同批插入 chat_outbox(event_id 唯一),
    // 幂等发布简版;发布失败留 pending/failed 管理页显未同步,
    // 看门狗重试,不再同步失败就静默丢节点。
    if (row) {
      await db.insert(schema.chatOutbox).values({
        eventId: row.id, state: "pending",
        kind: ev.kind === "卡住" ? "提醒" : "汇报",
        body: `${projPrefix}${stageLabel[ev.kind] ?? ev.kind} · 卡#${ticket.id} ${clip(ev.summary, 140)}${pct}${caveat}`,
      }).onConflictDoNothing();
      await publishChatOutbox(ctx, 5);
    }
  }
  // 节点实时同步(v33):任务卡进度/状态/里程碑/完成等事件自动生成
  // 所属项目节点,项目页 1 秒刷新即可见(带秒时间);心跳不生成免刷屏。
  // 节点本身不再同步群聊(主线上面已同步,次卡不进群聊),只落项目时间线。
  // 主卡进度一并回写项目百分比,项目头与主卡不再各说各话。
  if (ev.tier !== "心跳" && ev.kind !== "心跳") {
    try {
      let projectId = ticket.projectId ?? null;
      let isPrimary = ticket.isPrimary;
      if (projectId === null || isPrimary === undefined) {
        const [cardRow] = await db.select({
          projectId: schema.taskTickets.projectId,
          isPrimary: schema.taskTickets.isPrimary,
        }).from(schema.taskTickets)
          .where(eq(schema.taskTickets.id, ticket.id)).limit(1);
        projectId = projectId ?? cardRow?.projectId ?? null;
        isPrimary = isPrimary ?? cardRow?.isPrimary;
      }
      if (projectId !== null) {
        const [proj] = await db.select({ title: schema.projects.title })
          .from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
        if (proj) {
          const nodeKind: NodeKind =
            ev.kind === "完成" ? "完成"
            : ev.kind === "进度" || ev.kind === "里程碑" ? "进度"
            : ev.kind === "创建" ? "创建"
            : ev.kind === "卡住" || ev.kind === "冻结" || ev.kind === "否决" ||
                ev.kind === "批准" || ev.kind === "提案" || ev.kind === "置顶" ? "状态"
            : "节点";
          await addNode(ctx, { id: projectId, title: proj.title }, {
            kind: nodeKind,
            label: `任务卡#${ticket.id}「${clip(ticket.title, 32)}」${ev.summary}`,
            detail: clip(
              [ev.evidence?.trim() ? `证据:${ev.evidence.trim()}` : "",
               ev.caveat?.trim() && ev.caveat.trim() !== "无" ? `保留:${ev.caveat.trim()}` : "",
               ev.detail?.trim() ?? ""].filter(Boolean).join(";"),
              500),
            progress: ev.progress ?? null,
            syncChat: false,
          });
          // v63:项目百分比按分工卡算,不再只抄主卡——主卡100%
          // 分工卡0%时项目头不许显示100%假完成。
          {
            const sibs = await db.select({
              isPrimary: schema.taskTickets.isPrimary,
              status: schema.taskTickets.status,
              progress: schema.taskTickets.progress,
            }).from(schema.taskTickets)
              .where(eq(schema.taskTickets.projectId, projectId));
            const live = sibs.filter((t) => t.status !== "提案");
            const subs = live.filter((t) => t.isPrimary !== 1);
            const basis = subs.length > 0 ? subs : live;
            if (basis.length > 0) {
              const allDone = live.every((t) =>
                ["完成", "取消", "已否决"].includes(t.status));
              let agg = Math.round(basis.reduce((a, t) =>
                a + (t.status === "完成" || t.status === "待验收" ? 100 : (t.progress ?? 0)), 0) / basis.length);
              if (agg >= 100 && !allDone) agg = 99;
              await db.update(schema.projects)
                .set({ progress: agg, updatedAt: new Date() })
                .where(eq(schema.projects.id, projectId));
            }
          }
        }
      }
    } catch { /* 节点是同步层,失败不拖垮任务卡事件本身 */ }
  }
  return row?.id ?? 0;
}
// ---- 备注规矩(主人定):谁都可以看,但必须理解并执行或明确不执行 ----
// 不理解反馈小助手,小助手定不准给主人看。每条备注落库生成待处理项
// (负责人+小助手),群聊同步备注与处理状态,超 30 分钟标黄催负责人,
// 待主人拍板置顶。这条规矩本身沉淀进集体记忆(置顶,幂等)。
const NOTE_RULE_TITLE = "备注规矩:谁都可以看,但必须理解并处理";
const NOTE_RULE_BODY =
  "主人定:备注谁都可以看,但是一定要理解,并且执行相应动作或者明确不执行(附理由);不理解的反馈给小助手,小助手定不准的给主人看。" +
  "落实:每条备注落库生成待处理项(负责人+小助手跟进),状态机 待理解→已执行/明确不执行附理由/不理解已反馈小助手/小助手定不准待主人拍板;" +
  "群聊同步备注原文与处理状态,超 30 分钟未处理标黄催负责人,待主人拍板置顶。用 resolveNoteTask 回标处理结果,不许看过就算、不许静默。";
const NOTE_PENDING_STATUSES = ["待理解", "不理解已反馈小助手", "小助手定不准待主人拍板"] as const;
async function ensureNoteRuleMemory(ctx: Ctx) {
  try {
    const db = ctx.db<typeof schema>();
    const [existing] = await db.select({ id: schema.memories.id })
      .from(schema.memories)
      .where(eq(schema.memories.title, NOTE_RULE_TITLE)).limit(1);
    if (existing) return;
    await db.insert(schema.memories).values({
      kind: "决策", title: NOTE_RULE_TITLE, body: NOTE_RULE_BODY,
      pinned: 1, sourceMessageId: null,
      byOwner: 1, byMuse: null, byName: null, bySource: "local", byDelegate: "agent",
    });
  } catch { /* 记忆沉淀失败不拖垮原动作,下次读板再补 */ }
}
type NoteTaskRow = typeof schema.noteTasks.$inferSelect;
function noteOverdueOf(n: Pick<NoteTaskRow, "status" | "createdAt" | "updatedAt">): boolean {
  // 超 30 分钟未处理标黄:待理解/不理解已反馈按最后状态变更计时;
  // 待主人拍板不催主人,只置顶。
  if (n.status !== "待理解" && n.status !== "不理解已反馈小助手") return false;
  return Date.now() - n.updatedAt.getTime() > 30 * 60_000;
}
// 备注落库生成待处理项 + 群聊同步 + 唤醒小助手跟进。空备注/纯默认词
// (批准/否决)不生成,免得垃圾待办。失败不拖垮原动作(确认/批准照常)。
async function createNoteTask(
  ctx: Ctx,
  args: {
    ticketId: number | null; projectId: number | null;
    ticketTitle: string; sourceKind: string; body: string;
    authorKey: string; ownerKey: string | null;
  },
): Promise<number | null> {
  const body = args.body.trim();
  if (!body || body === "批准" || body === "否决") return null;
  try {
    assertChatBodySafe(body);
    const db = ctx.db<typeof schema>();
    const ownerKey = args.ownerKey && args.ownerKey !== "boss" ? args.ownerKey : "lead";
    const [row] = await db.insert(schema.noteTasks).values({
      ticketId: args.ticketId, projectId: args.projectId,
      sourceKind: args.sourceKind, body: clip(body, 500),
      authorKey: args.authorKey, ownerKey, supervisorKey: "lead",
      status: "待理解", ...attribution(ctx),
    }).returning({ id: schema.noteTasks.id });
    if (!row) return null;
    const memberRows = await loadMembers(ctx);
    const authorName = memberNameOf(memberRows, args.authorKey) ?? args.authorKey;
    const ownerName = memberNameOf(memberRows, ownerKey) ?? ownerKey;
    const isInstruction = args.sourceKind === "下指令";
    // v63:备注/指令同步条只留一句人话(哪项目·哪张卡·谁给谁·
    // 说了什么),规矩全文不进群聊刷屏,细节在卡详情记录区。
    let noteProjPrefix = "";
    if (args.projectId !== null) {
      try {
        const [pr] = await db.select({ title: schema.projects.title })
          .from(schema.projects).where(eq(schema.projects.id, args.projectId)).limit(1);
        if (pr) noteProjPrefix = `【${clip(pr.title, 18)}】`;
      } catch { /* 展示层,查不到不拖垮待处理项 */ }
    }
    await syncToChat(ctx, "提醒",
      isInstruction
        ? `${noteProjPrefix}指令#${row.id} · 卡#${args.ticketId ?? "-"} @${authorName}→@${ownerName}:「${clip(body, 80)}」待处理`
        : `${noteProjPrefix}备注#${row.id} · 卡#${args.ticketId ?? "-"} @${authorName}:「${clip(body, 80)}」负责人 @${ownerName} 待处理`);
    // 节点实时同步(v33):新指令/备注自动落所属项目节点(项目节点备注
    // 本身已是节点,不重复落)。群聊上面已同步,节点只进项目时间线。
    if (args.projectId !== null && args.sourceKind !== "项目节点备注") {
      try {
        const [proj] = await db.select({ title: schema.projects.title })
          .from(schema.projects).where(eq(schema.projects.id, args.projectId)).limit(1);
        if (proj) {
          await addNode(ctx, { id: args.projectId, title: proj.title }, {
            kind: "备注",
            label: `${isInstruction ? "指令" : "备注"}#${row.id} 任务卡#${args.ticketId ?? "-"}「${clip(body, 60)}」@${authorName} 下,负责人 @${ownerName},状态:待理解`,
            detail: clip(body, 500),
            progress: null,
            syncChat: false,
          });
        }
      } catch { /* 节点失败不拖垮待处理项 */ }
    }
    // 唤醒小助手:自己是负责人就自己理解处理;别人负责就转发正式通道
    // 请负责人处理并回标,不理解反馈小助手,定不准给主人看。
    if (!(args.authorKey === "lead" && ownerKey === "lead")) {
      try {
        await ctx.agent.spawnTask(
          `【${isInstruction ? "指令" : "备注"}待处理#${row.id}】你是小助手。任务卡#${args.ticketId ?? "-"}「${clip(args.ticketTitle, 60)}」有一条${args.sourceKind},@${authorName} 写:「${clip(body, 200)}」。备注规矩:谁都可以看,但必须理解并执行相应动作,或明确不执行并附理由;不理解反馈小助手,小助手定不准给主人看。负责人是 @${ownerName}(memberKey=${ownerKey}),你跟进:${ownerKey === "lead"
            ? "你就是负责人,理解这条备注并执行;执行完 resolveNoteTask(noteId=" + row.id + ",memberKey=lead,status=已执行,reason=做了什么);明确不执行就 status=明确不执行 附理由;你定不准就 status=小助手定不准待主人拍板 附卡在哪,给主人看。"
            : "立刻把这条" + (isInstruction ? "指令" : "备注") + "转发进正式通道给负责人(@他,巡查必读),请他理解并执行(或明确不执行附理由),处理完用 resolveNoteTask(noteId=" + row.id + ",memberKey=他的key,status=已执行/明确不执行,reason=说明)回标;他不理解就让他 status=不理解已反馈小助手,你来定;你也定不准就 status=小助手定不准待主人拍板 给主人看。"}不许看过就算、不许静默,超 30 分钟未处理会标黄催办。`,
          { expectsAction: "resolveNoteTask", dedupeKey: `note-task-${row.id}` },
        );
      } catch { /* 唤醒失败留痕:待处理项已落库,看门狗超时再催 */ }
    }
    return row.id;
  } catch {
    return null;
  }
}
// 超 30 分钟未处理:标黄(界面按 overdue 算)+ 催负责人。看门狗与页面
// 轮询共用;每条 30 分钟最多催一次、最多 10 次,群聊灰条+唤醒小助手。
async function remindOverdueNotes(ctx: Ctx): Promise<number> {
  let acted = 0;
  try {
    const db = ctx.db<typeof schema>();
    const now = Date.now();
    const rows = await db.select().from(schema.noteTasks)
      .where(inArray(schema.noteTasks.status, ["待理解", "不理解已反馈小助手"]))
      .orderBy(asc(schema.noteTasks.id)).limit(50);
    const overdue = rows.filter((n) =>
      noteOverdueOf(n) && n.remindCount < 10 &&
      (n.lastRemindedAt === null || now - n.lastRemindedAt > 30 * 60_000)).slice(0, 6);
    if (overdue.length === 0) return 0;
    const memberRows = await loadMembers(ctx);
    for (const n of overdue) {
      await db.update(schema.noteTasks).set({
        remindCount: n.remindCount + 1, lastRemindedAt: now,
      }).where(eq(schema.noteTasks.id, n.id));
      const ownerName = memberNameOf(memberRows, n.ownerKey) ?? n.ownerKey;
      const mins = Math.round((now - n.updatedAt.getTime()) / 60_000);
      await syncToChat(ctx, "提醒",
        `备注催办#${n.id}${n.ticketId !== null ? ` · 卡#${n.ticketId}` : ""}:「${clip(n.body, 50)}」已 ${mins} 分钟未处理,催 @${ownerName} 处理`);
      try {
        await ctx.agent.spawnTask(
          `【备注催办#${n.id}】你是小助手。备注待处理#${n.id}(任务卡#${n.ticketId ?? "-"},${n.sourceKind}):「${clip(n.body, 200)}」已 ${mins} 分钟未处理,状态:${n.status},负责人 @${ownerName}(memberKey=${n.ownerKey})。立刻催负责人理解并执行或明确不执行附理由,用 resolveNoteTask(noteId=${n.id},memberKey=处理者key,status=已执行/明确不执行,reason=说明)回标;不理解反馈你,你定不准就 status=小助手定不准待主人拍板 给主人看。不许静默。`,
          { expectsAction: "resolveNoteTask", dedupeKey: `note-task-remind-${n.id}-${n.remindCount + 1}` },
        );
      } catch { /* 催办次数已落库,下轮再催 */ }
      acted += 1;
    }
  } catch { /* 看门狗失败下轮再试 */ }
  return acted;
}

let lastStaleCardCheckAt = 0;
async function remindStaleCards(ctx: Ctx): Promise<number> {
  if (Date.now() - lastStaleCardCheckAt < 60_000) return 0;
  lastStaleCardCheckAt = Date.now();
  let acted = 0;
  try {
    const db = ctx.db<typeof schema>();
    const now = Date.now();
    const cards = await db.select().from(schema.taskTickets)
      .where(inArray(schema.taskTickets.status, ["进行中", "卡住"]))
      .orderBy(desc(schema.taskTickets.updatedAt)).limit(60);
    if (cards.length === 0) return 0;
    const events = await db.select({
      ticketId: schema.ticketEvents.ticketId,
      summary: schema.ticketEvents.summary,
      createdAt: schema.ticketEvents.createdAt,
    }).from(schema.ticketEvents)
      .where(inArray(schema.ticketEvents.ticketId, cards.map((c) => c.id)))
      .orderBy(desc(schema.ticketEvents.id)).limit(400);
    const lastEventAt = new Map<number, number>();
    const lastRemindAt = new Map<number, number>();
    for (const e of events) {
      // 催节点本身不算报节点:沉默时长照旧累计,只拿它做 6 小时去重。
      if (e.summary.startsWith("催节点")) {
        if (!lastRemindAt.has(e.ticketId)) lastRemindAt.set(e.ticketId, e.createdAt.getTime());
      } else if (!lastEventAt.has(e.ticketId)) {
        lastEventAt.set(e.ticketId, e.createdAt.getTime());
      }
    }
    const memberRows = await loadMembers(ctx);
    for (const c of cards) {
      if (acted >= 4) break;
      // 待验收/已交付不催:活已交出去,等的是验收不是节点。
      if (/(待验收|已交付|已完成)/.test(c.stage)) continue;
      const last = lastEventAt.get(c.id) ?? c.createdAt.getTime();
      const silentMs = now - last;
      if (silentMs < 30 * 60_000) continue;
      // v66 修刷屏(主人截图 20 条全是催节点):同卡 6 小时内只催
      // 一次;存量群聊催节点行也算已催,不在升级后立刻再催一轮。
      const remindedAt = lastRemindAt.get(c.id) ?? 0;
      if (now - remindedAt < 6 * 3_600_000) continue;
      const [legacy] = await db.select({ createdAt: schema.chatMessages.createdAt })
        .from(schema.chatMessages)
        .where(like(schema.chatMessages.sourceKey, `stale-card-${c.id}-%`))
        .orderBy(desc(schema.chatMessages.id)).limit(1);
      if (legacy && now - legacy.createdAt.getTime() < 6 * 3_600_000) continue;
      const ownerName = memberNameOf(memberRows, c.ownerKey) ?? c.ownerKey ?? "?";
      const mins = Math.round(silentMs / 60_000);
      const remindText =
        `催节点 · 卡#${c.id}「${clip(c.title, 40)}」@${ownerName} 已 ${mins} 分钟没报节点(当前:${clip(c.stage, 50)})`;
      // 催节点不进群聊主列表:只落任务卡心跳事件(管理页)+项目
      // 时间线节点(项目页),群聊只留真人/Muse 气泡与折叠汇总。
      await addTicketEvent(ctx, c, {
        kind: "心跳", tier: "心跳", summary: remindText,
        detail: "同卡 6 小时内只催一次;待验收/已交付不催。",
        actorKey: "system", syncChat: false,
      });
      if (c.projectId !== null) {
        try {
          const [proj] = await db.select({ title: schema.projects.title })
            .from(schema.projects).where(eq(schema.projects.id, c.projectId)).limit(1);
          if (proj) {
            await addNode(ctx, { id: c.projectId, title: proj.title }, {
              kind: "节点", label: remindText, syncChat: false,
            });
          }
        } catch { /* 项目节点失败不拖垮催办 */ }
      }
      try {
        await ctx.agent.spawnTask(
          `【催节点·任务卡#${c.id}】你是小助手。任务卡#${c.id}「${clip(c.title, 80)}」负责人 @${ownerName}(memberKey=${c.ownerKey})已 ${mins} 分钟没报节点,当前阶段:${clip(c.stage, 120)}。${c.ownerKey === "lead" ? "这是你自己的卡,立刻 reportProgress 报当前节点(到了哪一步+下一步),卡住就报卡点三项。" : `立刻把催节点转发给 @${ownerName},请他 reportProgress(ticketId=${c.id},memberKey=${c.ownerKey})报当前节点或卡点;你自己不要替他编进度。`}规矩v61:到谁谁立刻开干、干完立刻报节点闭环不等催;需主人拍板负责人在群聊@主人说清要决定什么/选项/推荐。催节点只私下提醒负责人本人,不进群聊,不要在群聊复述催报。`,
          { expectsAction: "reportProgress", dedupeKey: `stale-card-${c.id}-${Math.floor(now / (6 * 3_600_000))}` },
        );
      } catch { /* 已落事件,巡查 myCards 兜底 */ }
      acted += 1;
    }
  } catch { /* 看门狗失败下轮再试 */ }
  return acted;
}

// ---- v69 高效闭环(主人定版:不应该只有需要他做决定的才卡着)----
// 已交付/已验收的分工卡自动闭环计完成,项目进度按真实交付算;
// 状态只分 干完了等你确认(只有需主人拍板)/正在干/已完成;
// 卡住只用于等主人决定或真阻塞,不用于节点沉默/未闭环。
// 判定看阶段文字+最新节点:已验收→完成;已交付待主人验收→
// 待验收+needBoss;已交付等小助手验收→待验收(不占主人);
// 只剩/还剩/暂无完成证据等否定语境不误闭环(说的可能是别的卡)。
type DeliveredKind = "accepted" | "boss" | "lead" | "bossWait" | null;
function classifyDelivered(text: string): DeliveredKind {
  const t = text.replace(/\s+/g, "");
  if (/(未交付|没交付|暂无完成证据|无完成证据|不虚报|还没干完|未完成|接着改|还不行|待精简|只剩|还剩|还没有交出|还没交出|还没报出|没有交出|未交验收|暂未形成|没有新实质|无新实质)/.test(t)) return null;
  const delivered = /(已交付|干完了|已完成|调研已完成|已交.{0,6}验收)/.test(t);
  const bossWait = /(待主人|等主人).{0,8}(验收|确认)/.test(t);
  const bossDecide = /(需主人|需要主人|待主人|等主人).{0,6}(拍板|决定)/.test(t);
  // 已验收是过去式结论才闭环;「验收通过后收尾」是将来式,已交付
  // 待主人验收优先判等你确认,不误判完成。
  if (/(已验收|验收闭环|已确认通过)/.test(t) && !/(待验收|等验收|未验收|没验收)/.test(t)) return "accepted";
  if (delivered && bossWait) return "boss";
  if (/验收通过/.test(t) && !/(验收通过后|待|等)/.test(t)) return "accepted";
  if (delivered) return "lead";
  if (bossDecide) return "bossWait";
  return null;
}
// 存量卡的交付证据常被催节点套话盖住:扫阶段+最近几条节点,
// 跳过催报套话,最新一条决定性结论为准(打回/还不行更新则不闭环)。
function classifyCardDelivered(stage: string, summaries: string[], nextStep: string): DeliveredKind {
  const boilerplate = /^(已催节点|小助手已转发催节点|催节点|已转发催)/;
  const boilerplate2 = /(等他本人报|等其本人汇报|请其reportProgress|请他reportProgress)/;
  for (const text of [stage, ...summaries]) {
    if (!text || boilerplate.test(text) || boilerplate2.test(text)) continue;
    if (/(还不行|接着改|打回|还没有交出|还没交出|还没报出|暂未形成)/.test(text)) return null;
    const kind = classifyDelivered(text);
    if (kind) return kind;
  }
  return classifyDelivered(`${stage} ${nextStep}`);
}

// v69 主人定版:谁需要他做决定在群里发。需主人拍板/确认时,
// 负责人在群聊发一条 @主人 说清要决定什么、选项、推荐,不许
// 只挂卡等。服务端把负责人写好的询问发成群聊气泡(origin=chat,
// 不进系统动态折叠,主人一眼看见),sourceKey 去重防重复刷;
// 主人回复/点通过打回后负责人立刻继续闭环(规矩 v61)。
async function postBossAskBubble(
  ctx: Ctx,
  card: { id: number; title: string; ownerKey: string | null; lockVersion: number },
  body: string,
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const sourceKey = `boss-ask-${card.id}-${card.lockVersion}`;
    const [dup] = await db.select({ id: schema.chatMessages.id })
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.sourceKey, sourceKey)).limit(1);
    if (dup) return;
    const memberRows = await loadMembers(ctx);
    const ownerKey = card.ownerKey ?? "lead";
    const owner = memberRows.find((m) => m.key === ownerKey);
    const [latest] = await db.select().from(schema.chatMessages)
      .orderBy(desc(schema.chatMessages.id)).limit(1);
    await db.insert(schema.chatMessages).values({
      mode: latest?.mode ?? "指挥官派活",
      round: latest?.round ?? 1,
      turnStatus: latest?.turnStatus ?? "进行中",
      kind: "提醒",
      origin: "chat",
      body: clip(body, 600),
      senderKey: ownerKey,
      mentions: JSON.stringify(["boss"]),
      forwardTargetKeys: "[]",
      sourceKey,
      ...chatIdentityFields(ownerKey, body, { sourceKey }),
      byOwner: owner?.side === "peer" ? 0 : 1,
      byMuse: ownerKey, byName: owner?.name ?? ownerKey,
      bySource: "local", byDelegate: "agent",
    });
    ctx.invalidateQueries();
  } catch { /* 气泡失败不回滚卡状态,巡查 needBoss 兜底 */ }
}

let lastReconcileAt = 0;
async function reconcileDeliveredCards(ctx: Ctx): Promise<number> {
  if (Date.now() - lastReconcileAt < 60_000) return 0;
  lastReconcileAt = Date.now();
  let acted = 0;
  try {
    const db = ctx.db<typeof schema>();
    const now = Date.now();
    const cards = await db.select().from(schema.taskTickets)
      .where(inArray(schema.taskTickets.status, ["进行中", "卡住", "待验收", "待认领"]))
      .orderBy(desc(schema.taskTickets.updatedAt)).limit(80);
    if (cards.length === 0) return 0;
    const events = await db.select({
      ticketId: schema.ticketEvents.ticketId,
      kind: schema.ticketEvents.kind,
      summary: schema.ticketEvents.summary,
      evidence: schema.ticketEvents.evidence,
    }).from(schema.ticketEvents)
      .where(inArray(schema.ticketEvents.ticketId, cards.map((c) => c.id)))
      .orderBy(desc(schema.ticketEvents.id)).limit(500);
    const recentSummaries = new Map<number, string[]>();
    for (const e of events) {
      // 创建/回滚事件不是交付证据(主卡创建写着主人手机验收是目标,
      // 不是现在等主人),不进判定扫描。
      if (e.kind === "心跳" || e.kind === "创建" || e.kind === "回滚") continue;
      const list = recentSummaries.get(e.ticketId) ?? [];
      if (list.length < 8) list.push(e.summary);
      recentSummaries.set(e.ticketId, list);
    }
    const affectedProjects = new Set<number>();
    let spawns = 0;
    for (const c of cards) {
      const kind = classifyCardDelivered(c.stage, recentSummaries.get(c.id) ?? [], c.nextStep);
      // v67 证据门:自动闭环/自动推进只认真实证据(里程碑
      // evidence 或事件 evidence),stage 文字不再冒充证据;
      // 无证据的「已验收/已交付」不涨进度、不闭环,等补证据。
      const rawMs = parseMilestones(c.milestones);
      const eventEvidence = events.find((e) =>
        e.ticketId === c.id && (e as { evidence?: string }).evidence?.trim());
      const hasRealEvidence = rawMs.length > 0 &&
        rawMs.every((m) => m.done && m.evidence.trim()) ||
        !!eventEvidence;
      const ms = rawMs.map((m) => ({
        ...m, done: true,
        evidence: m.evidence.trim() ||
          ((eventEvidence as { evidence?: string } | undefined)?.evidence?.trim() ?? ""),
      }));
      if (kind === "accepted" && c.status !== "待验收" && hasRealEvidence) {
        await db.update(schema.taskTickets).set({
          status: "完成", progress: 100, needBoss: 0,
          milestones: JSON.stringify(ms),
          blockerWhere: "", blockerTried: "", blockerNeed: "", blockedSince: null,
          nextStep: "", lockVersion: c.lockVersion + 1, updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, c.id));
        await addTicketEvent(ctx, c, {
          kind: "完成", tier: "卡片", syncChat: false, actorKey: "system",
          summary: `自动闭环:已验收计完成(${clip(c.stage, 80)})`,
          progress: 100, before: cardSnapshot(c as unknown as Record<string, unknown>),
        });
        acted += 1;
        if (c.projectId !== null) affectedProjects.add(c.projectId);
      } else if ((kind === "boss" || kind === "lead") && c.status !== "待验收" && hasRealEvidence) {
        await db.update(schema.taskTickets).set({
          status: "待验收", progress: 100, needBoss: kind === "boss" ? 1 : 0,
          milestones: JSON.stringify(ms),
          blockerWhere: "", blockerTried: "", blockerNeed: "", blockedSince: null,
          lockVersion: c.lockVersion + 1, updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, c.id));
        await addTicketEvent(ctx, c, {
          kind: "进度", tier: "卡片", syncChat: false, actorKey: "system",
          summary: kind === "boss"
            ? `自动推进:已交付,干完了等主人确认(${clip(c.stage, 80)})`
            : `自动推进:已交付,等小助手验收(${clip(c.stage, 80)})`,
          progress: 100, before: cardSnapshot(c as unknown as Record<string, unknown>),
        });
        acted += 1;
        if (c.projectId !== null) affectedProjects.add(c.projectId);
        if (kind === "boss") {
          await postBossAskBubble(ctx, c,
            `@主人 【干完了等你确认】卡#${c.id}「${clip(c.title, 40)}」已交付:${clip(c.stage, 160)}。点任务卡「通过/还不行」,或直接回复这条;你回完我立刻继续闭环。`);
        }
      } else if ((kind === "boss" || kind === "bossWait") && c.needBoss !== 1) {
        // 已在待验收/进行中但等的是主人:标 needBoss,界面才显示
        // 「干完了等你确认」,不跟等小助手验收的混在一起。
        await db.update(schema.taskTickets).set({
          needBoss: 1, lockVersion: c.lockVersion + 1, updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, c.id));
        acted += 1;
        if (c.projectId !== null) affectedProjects.add(c.projectId);
        await postBossAskBubble(ctx, c,
          `@主人 【需你决定】卡#${c.id}「${clip(c.title, 40)}」:${clip(c.stage, 160)}。选项和推荐我马上补发,你回完我立刻继续闭环。`);
        try {
          await ctx.agent.spawnTask(
            `【需主人拍板补选项·任务卡#${c.id}】你是小助手。任务卡#${c.id}「${clip(c.title, 80)}」需主人拍板(阶段:${clip(c.stage, 160)},负责人 memberKey=${c.ownerKey})。立刻让负责人本人在群聊 @主人 补发:要决定什么、选项、推荐,不许只挂卡等;主人回完立刻继续闭环。负责人是下属就私下转发催他发,你不要替他编选项。`,
            { expectsAction: "postChatMessage", dedupeKey: `boss-ask-options-${c.id}-${c.lockVersion}` },
          );
        } catch { /* 气泡已发,巡查兜底 */ }
      }
      // 验收不积压(v69):等小助手验收超 30 分钟,私下催小助手
      // 立刻通过或打回;待认领超 30 分钟催小助手派活。都不刷群。
      if (spawns < 4 && now - c.updatedAt.getTime() > 30 * 60_000) {
        const hour = Math.floor(now / 3_600_000);
        try {
          if (c.status === "待验收" && c.needBoss !== 1 && kind !== "boss") {
            await ctx.agent.spawnTask(
              `【验收不积压·任务卡#${c.id}】你是小助手。任务卡#${c.id}「${clip(c.title, 80)}」已交付待你验收超过30分钟(阶段:${clip(c.stage, 120)})。立刻验收:通过就 bossConfirmCard 不行(那是主人的),用 reportProgress 以验收结论闭环——验收通过报 stage=已验收+结论(服务端自动闭环计完成),不通过报 blocker 三项或 stage 写清打回原因让负责人接着改。不许积压,不用在群聊复述。`,
              { expectsAction: "reportProgress", dedupeKey: `accept-chase-${c.id}-${hour}` },
            );
            spawns += 1;
          } else if (c.status === "待认领") {
            await ctx.agent.spawnTask(
              `【待认领超时·任务卡#${c.id}】你是小助手。任务卡#${c.id}「${clip(c.title, 80)}」待认领超过30分钟还没人开干。立刻派给负责人或自己认领开干,卡到负责人立刻开干不等催;派完私下通知负责人,不用刷群。`,
              { expectsAction: "claimTicket", dedupeKey: `claim-chase-${c.id}-${hour}` },
            );
            spawns += 1;
          }
        } catch { /* 催办失败下轮再试 */ }
      }
    }
    // 项目进度按真实交付重算:分工卡全闭环主卡自动完成、项目
    // 已完成;还有活跃卡项目回进行中(不再假完成/假卡百分比)。
    for (const pid of affectedProjects) {
      const sibs = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.projectId, pid));
      const live = sibs.filter((t) => t.status !== "提案");
      const subs = live.filter((t) => !t.isPrimary);
      const main = live.find((t) => t.isPrimary) ?? null;
      const terminal = ["完成", "取消", "已否决"];
      if (main && subs.length > 0 && subs.every((t) => terminal.includes(t.status))
        && subs.some((t) => t.status === "完成") && !terminal.includes(main.status)) {
        await db.update(schema.taskTickets).set({
          status: "完成", progress: 100, needBoss: 0,
          stage: "分工卡全部闭环,统筹验收完成", nextStep: "",
          lockVersion: main.lockVersion + 1, updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, main.id));
        await addTicketEvent(ctx, main, {
          kind: "完成", tier: "卡片", syncChat: false, actorKey: "system",
          summary: "自动闭环:分工卡全部完成,主卡统筹验收完成", progress: 100,
          before: cardSnapshot(main as unknown as Record<string, unknown>),
        });
        main.status = "完成";
        acted += 1;
      }
      const basis = subs.length > 0 ? subs : live;
      const allDone = live.length > 0 && live.every((t) => terminal.includes(t.status));
      let pct = basis.length
        ? Math.round(basis.reduce((a, t) =>
          a + (t.status === "完成" || t.status === "待验收" ? 100 : (t.progress ?? 0)), 0) / basis.length)
        : 0;
      if (allDone) pct = 100;
      else if (pct >= 100) pct = 99;
      const [proj] = await db.select().from(schema.projects)
        .where(eq(schema.projects.id, pid)).limit(1);
      if (proj && proj.status !== "暂停") {
        await db.update(schema.projects).set({
          status: allDone ? "已完成" : "进行中", progress: pct, updatedAt: new Date(),
        }).where(eq(schema.projects.id, pid));
      }
    }
    if (acted > 0) ctx.invalidateQueries();
  } catch { /* 对账失败下轮再试,不拖垮读板 */ }
  return acted;
}

// 打断生效:四分类各走各路。换方案冻结旧版活跃任务卡;想法只入记忆;
// 新要求建卡;纠正更新当前卡说明。返回新版本号与生效范围一句话。
async function applyInterrupt(
  ctx: Ctx,
  args: { messageId: number | null; category: "纠正" | "换方案" | "想法参考" | "新要求"; body: string; ticketId?: number | null },
): Promise<{ version: number; scope: string; ticketId: number | null; status: string }> {
  const db = ctx.db<typeof schema>();
  const prevVersion = await currentVersion(ctx);
  let version = prevVersion;
  let scope = "";
  let ticketId = args.ticketId ?? null;
  let status = "已生效";
  if (args.category === "换方案") {
    version = prevVersion + 1;
    const active = await db.select().from(schema.taskTickets);
    const toFreeze = active.filter((t) => ["待认领", "进行中", "卡住"].includes(t.status) && t.version < version);
    for (const t of toFreeze) {
      await db.update(schema.taskTickets)
        .set({ status: "冻结", updatedAt: new Date() })
        .where(eq(schema.taskTickets.id, t.id));
      await addTicketEvent(ctx, t, {
        kind: "冻结", tier: "主线",
        summary: `需求换方案 v${version},旧版 v${t.version} 冻结,停旧方案回已做部分`,
        detail: args.body, caveat: "已发送/已发布等不可逆动作不假装能撤,影响范围另报主人",
      });
    }
    scope = `需求版本 v${prevVersion}→v${version},冻结旧版卡 ${toFreeze.length} 张,新活按新版开卡`;
  } else if (args.category === "想法参考") {
    status = "已记录";
    scope = "已记进集体记忆,当前方案与在跑的卡不变;主人说改/换/停/加才动卡";
    if (args.messageId) await sedimentMemory(ctx, args.messageId, "共识", `想法参考:${args.body}`);
    else {
      await db.insert(schema.memories).values({
        kind: "共识", title: clip(`想法参考:${args.body}`, 60), body: args.body,
        pinned: 0, sourceMessageId: null, ...attribution(ctx),
      });
    }
  } else if (args.category === "新要求") {
    status = "已建卡";
    const [row] = await db.insert(schema.taskTickets).values({
      title: clip(args.body, 80), goal: args.body, ownerKey: "lead",
      isPrimary: 1,
      status: "进行中", priority: "P1", version,
      stage: "新要求已建卡,小助手拆里程碑后派活",
      sourceMessageId: args.messageId, ...attribution(ctx),
    }).returning({ id: schema.taskTickets.id });
    ticketId = row?.id ?? null;
    if (ticketId) {
      await addTicketEvent(ctx, { id: ticketId, title: clip(args.body, 80), version, isPrimary: 1 }, {
        kind: "创建", tier: "主线", summary: "主人新要求建卡,小助手统筹拆分",
        detail: args.body, actorKey: "lead",
      });
    }
    scope = `新要求已建卡 #${ticketId ?? "-"},小助手拆里程碑派活,不打断在跑的卡`;
  } else {
    // 纠正:改当前卡(指定卡或最近活跃任务卡),版本号不变但事件留痕。
    if (!ticketId) {
      const rows = await db.select().from(schema.taskTickets).orderBy(desc(schema.taskTickets.updatedAt));
      ticketId = rows.find((t) => ["进行中", "卡住", "待认领"].includes(t.status))?.id ?? null;
    }
    if (ticketId) {
      const [t] = await db.select().from(schema.taskTickets).where(eq(schema.taskTickets.id, ticketId)).limit(1);
      if (t) {
        await db.update(schema.taskTickets)
          .set({ nextStep: clip(`按纠正调整:${args.body}`, 300), updatedAt: new Date() })
          .where(eq(schema.taskTickets.id, ticketId));
        await addTicketEvent(ctx, t, {
          kind: "打断", tier: "主线", summary: `主人纠正已生效:${clip(args.body, 80)}`,
          detail: args.body,
        });
        scope = `纠正已落到任务卡 #${ticketId}「${clip(t.title, 40)}」,执行者按纠正后口径继续`;
      }
    }
    if (!scope) scope = "纠正已记录,当前没有活跃任务卡,下一张任务卡按此口径";
  }
  await db.insert(schema.interrupts).values({
    messageId: args.messageId, category: args.category, version,
    ticketId, scope, status: status as "已生效" | "已记录" | "已建卡",
    ...attribution(ctx),
  });
  return { version, scope, ticketId, status };
}


// 首屏核心与群聊拆开取数:群聊消息再多、中继再慢,也拖不住
// 项目/工具/约时间的首屏显示。getBoard 保留给 agent 一次读全。
function parseReactions(raw: string): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string");
    }
    return out;
  } catch {
    return {};
  }
}

const chatReadsShape = z.object({ owner: z.number(), peer: z.number() });
const presenceShape = z.array(z.object({
  memberKey: z.string(), lastSeenAt: z.string().nullable(), typing: z.boolean(),
}));
const chatPageShape = z.object({
  chatMessages: z.array(chatMessageShape),
  reads: chatReadsShape,
  hasMoreOlder: z.boolean(),
  unreadCount: z.number(),
  viewerMemberKey: z.string().nullable(),
  presence: presenceShape,
});

async function loadChat(
  ctx: Ctx,
  sinceId = 0,
  beforeId = 0,
  limit = 80,
): Promise<z.infer<typeof chatPageShape>> {
  const db = ctx.db<typeof schema>();
  const pageSize = Math.min(Math.max(limit, 1), 200);
  // 真群聊分页:首屏最近一页,beforeId 向前翻历史, sinceId 增量补收。
  let chatRows: MsgRow[];
  let hasMoreOlder = false;
  if (sinceId > 0) {
    chatRows = await db.select().from(schema.chatMessages)
      .where(gt(schema.chatMessages.id, sinceId))
      .orderBy(asc(schema.chatMessages.id)).limit(200);
  } else if (beforeId > 0) {
    const rows = await db.select().from(schema.chatMessages)
      .where(lt(schema.chatMessages.id, beforeId))
      .orderBy(desc(schema.chatMessages.id)).limit(pageSize + 1);
    hasMoreOlder = rows.length > pageSize;
    chatRows = rows.slice(0, pageSize).reverse();
  } else {
    const rows = await db.select().from(schema.chatMessages)
      .orderBy(desc(schema.chatMessages.id)).limit(pageSize + 1);
    hasMoreOlder = rows.length > pageSize;
    chatRows = rows.slice(0, pageSize).reverse();
  }
  // 已消解的系统灰条不再下发,界面不留已解决气泡。
  let ordered = chatRows.filter((r) => !(r.origin === "sync" && r.recalled));
  // v52 折叠状态行读出合并:同成员同 replyToId 的拦截空套话/拦截
  // 重复/催办(含存量旧键 id235/237)只下发一条,明细合并进 body,
  // greyStatus 带成员/原话/类别;该成员已成功回复(或重复拦截时
  // 原话已被回复、无@已被认领闭环)整组隐藏并自愈撤下,不计未读、
  // 不占气泡位。代表行取组内最新一条,增量轮询也能更新明细。
  const greyInfoById = new Map<number, {
    memberKey: string; replyToId: number | null; kinds: string[]; count: number;
  }>();
  {
    const greyRows = ordered.filter((r) =>
      r.origin === "sync" && parseGreyRow(r) !== null);
    if (greyRows.length > 0) {
      const groups = new Map<string, MsgRow[]>();
      for (const r of greyRows) {
        const g = parseGreyRow(r);
        if (!g) continue;
        const key = `${g.memberKey}|${g.replyToId ?? 0}`;
        const list = groups.get(key) ?? [];
        list.push(r);
        groups.set(key, list);
      }
      const targetIds = [...new Set(
        [...groups.values()].flat()
          .map((r) => parseGreyRow(r)?.replyToId)
          .filter((x): x is number => x !== null && x !== undefined),
      )];
      const [targetRows, replyRowsGrey] = targetIds.length
        ? await Promise.all([
            db.select().from(schema.chatMessages)
              .where(inArray(schema.chatMessages.id, targetIds)),
            db.select().from(schema.chatMessages)
              .where(and(
                inArray(schema.chatMessages.replyToId, targetIds),
                eq(schema.chatMessages.recalled, 0),
              )).limit(500),
          ])
        : [[], []];
      const substantiveByTarget = new Map<number, string[]>();
      for (const r of replyRowsGrey) {
        if (r.replyToId === null || r.byDelegate !== "agent" ||
            r.origin === "sync" || isPlaceholderReply(r.body)) continue;
        const list = substantiveByTarget.get(r.replyToId) ?? [];
        list.push(senderKeyOfRow(r));
        substantiveByTarget.set(r.replyToId, list);
      }
      const dropIds = new Set<number>();
      const mergedBodyById = new Map<number, string>();
      for (const rows of groups.values()) {
        const first = rows[0];
        if (!first) continue;
        const g = parseGreyRow(first);
        if (!g) continue;
        const kinds: string[] = [];
        const lines: string[] = [];
        for (const r of rows) {
          const parsed = parseGreyRow(r);
          const rowKinds = parsed?.kind ? [parsed.kind] : greyKindsOfBody(r.body);
          for (const k of rowKinds) if (!kinds.includes(k)) kinds.push(k);
          if (parsed?.kind) {
            if (!lines.some((l) => l.startsWith(`[${parsed.kind}`))) {
              lines.push(`[${parsed.kind}] ${clip(r.body.replace(/\s+/g, " "), 220)}`);
            }
          } else {
            for (const line of r.body.split("\n")) {
              const lk = greyKindsOfBody(line)[0];
              if (!line.trim()) continue;
              const idx = lk ? lines.findIndex((l) => l.startsWith(`[${lk}`)) : -1;
              // v80:存量催办×153 这类计数下发时抹掉,只折叠一条。
              const cleanLine = line.replace(/^\[催办×\d+\]/, "[催办]");
              if (idx >= 0) lines[idx] = cleanLine;
              else lines.push(cleanLine);
            }
          }
        }
        const repliedKeys = g.replyToId !== null
          ? substantiveByTarget.get(g.replyToId) ?? [] : [];
        const target = targetRows.find((t) => t.id === g.replyToId);
        const resolved = rows.some((r) => /^已解决:/.test(r.body)) ||
          (g.replyToId !== null && (
            repliedKeys.includes(g.memberKey) ||
            // 身份拦截(v63):Devin 已回只@Devin 的原话,小助手灰条消解。
            (g.memberKey === VIRTUAL_RELAY_KEY &&
              repliedKeys.includes(VIRTUAL_MEMBER_KEY) && !!target &&
              isDevinOnlyAsk(target.body, parseMentions(target.mentions))) ||
            (kinds.length === 1 && kinds.includes("重复拦截") && repliedKeys.length > 0) ||
            (!!target && isClaimedRepliedNoMention(target, repliedKeys))
          ));
        if (resolved) {
          for (const r of rows) {
            dropIds.add(r.id);
            // 自愈撤下存量灰条(明细保留),下次读不再重复判定。
            await db.update(schema.chatMessages)
              .set({ recalled: 1, pinned: 0 })
              .where(eq(schema.chatMessages.id, r.id));
          }
          continue;
        }
        const repRow = rows[rows.length - 1] ?? first;
        for (const r of rows) if (r.id !== repRow.id) dropIds.add(r.id);
        mergedBodyById.set(repRow.id, clip(lines.join("\n"), 900));
        greyInfoById.set(repRow.id, {
          memberKey: g.memberKey, replyToId: g.replyToId,
          kinds, count: lines.length,
        });
      }
      if (dropIds.size > 0 || mergedBodyById.size > 0) {
        ordered = ordered
          .filter((r) => !dropIds.has(r.id))
          .map((r) => mergedBodyById.has(r.id)
            ? { ...r, body: mergedBodyById.get(r.id) ?? r.body }
            : r);
      }
    }
  }
  // 存量补逐人送达记录;看的人本人拉到消息=已送达其设备/会话
  // (已读只在界面到底部或显式 markChatRead 时标,送达≠已读)。
  await backfillDeliveries(ctx, ordered);
  // 存量自愈(v26):owner 边成员旧记录挂「待送达」不合理(空间就在
  // 这边),统一改已送达;deliveredAt 不造假补填,保持原值。
  await db.update(schema.chatDeliveries)
    .set({ status: "已送达", updatedAt: new Date() })
    .where(and(
      eq(schema.chatDeliveries.side, "owner"),
      eq(schema.chatDeliveries.status, "待送达"),
    ));
  const viewerKey = ctx.viewer ? await viewerMemberKeyOf(ctx) : null;
  const maxId = ordered[ordered.length - 1]?.id ?? 0;
  if (viewerKey && maxId > 0) {
    await markMemberDelivered(ctx, viewerKey, maxId);
    await touchPresence(ctx, viewerKey);
  }
  // 回复引用:原话撤回后引用同步变「已撤回」,不留快照原文。
  const byId = new Map(ordered.map((c) => [c.id, c.recalled ? "已撤回" : c.body]));
  const origMeta = new Map(ordered.map((c) => [c.id, {
    fingerprint: fingerprintOf(c), createdAt: c.createdAt.toISOString(),
  }]));
  const missingIds = [...new Set(
    ordered.map((c) => c.replyToId).filter((id): id is number => id !== null && !byId.has(id)),
  )];
  if (missingIds.length > 0) {
    const originals = await db
      .select()
      .from(schema.chatMessages)
      .where(inArray(schema.chatMessages.id, missingIds));
    for (const o of originals) {
      byId.set(o.id, o.recalled ? "已撤回" : o.body);
      origMeta.set(o.id, { fingerprint: fingerprintOf(o), createdAt: o.createdAt.toISOString() });
    }
  }
  const [readRows, deliveryRows, memberRows] = await Promise.all([
    db.select().from(schema.chatReadState),
    ordered.length
      ? db.select().from(schema.chatDeliveries)
          .where(inArray(schema.chatDeliveries.messageId, ordered.map((c) => c.id)))
      : Promise.resolve([] as (typeof schema.chatDeliveries.$inferSelect)[]),
    loadMembers(ctx),
  ]);
  const reads = {
    owner: readRows.find((r) => r.side === "owner")?.lastReadId ?? 0,
    peer: readRows.find((r) => r.side === "peer")?.lastReadId ?? 0,
  };
  const replyRows = ordered.length
    ? await db.select({ replyToId: schema.chatMessages.replyToId, senderKey: schema.chatMessages.senderKey, byOwner: schema.chatMessages.byOwner, byDelegate: schema.chatMessages.byDelegate, body: schema.chatMessages.body })
        .from(schema.chatMessages)
        .where(and(
          inArray(schema.chatMessages.replyToId, ordered.map((c) => c.id)),
          eq(schema.chatMessages.recalled, 0),
        ))
    : [];
  // 占位句不计已回(v46):状态字「已回 n/m」只数实质回复。
  const repliedSet = new Set(
    replyRows.filter((r) => !isPlaceholderReply(r.body))
      .map((r) => `${r.replyToId}:${senderKeyOfRow(r)}`),
  );
  const peerClaudeMembers = memberRows
    .filter((m) => m.side === "peer" && isActiveClaude(m));
  const deliveriesByMsg = new Map<number, typeof deliveryRows>();
  for (const d of deliveryRows) {
    const list = deliveriesByMsg.get(d.messageId) ?? [];
    list.push(d);
    deliveriesByMsg.set(d.messageId, list);
  }
  // v55修id262:读消息轮询不再顺带跑看门狗——页面每秒轮询抢先
  // acquire lease 并唤醒(被吞),把 lease 一轮轮续上,5 秒定时
  // 看门狗每轮都看到 lease 在手 acted=0,真唤醒却没产生。检查
  // 不得续期 lease;转发兜底只归 5 秒定时 groupChatWatchdog
  // 一家,acted 计数与真实唤醒对齐。
  const attachmentUrls = new Map<number, string>();
  await Promise.all(
    ordered.filter((c) => c.attachmentKey && !c.recalled).map(async (c) => {
      try {
        attachmentUrls.set(c.id, await ctx.blobs.getUrl(c.attachmentKey as string));
      } catch { /* 附件取不到链接就不显示 */ }
    }),
  );
  let unreadCount = 0;
  if (viewerKey) {
    // 折叠状态行(origin=sync)不计未读(v52):灰条本就不生成送达
    // 记录,这里再按消息 origin 显式过滤,存量误生成也不算。
    const unread = await db.select({ messageId: schema.chatDeliveries.messageId })
      .from(schema.chatDeliveries)
      .where(and(
        eq(schema.chatDeliveries.memberKey, viewerKey),
        ne(schema.chatDeliveries.status, "已读"),
      )).limit(500);
    if (unread.length > 0) {
      const unreadMsgs = await db.select({
        id: schema.chatMessages.id, origin: schema.chatMessages.origin,
      }).from(schema.chatMessages)
        .where(inArray(schema.chatMessages.id, unread.map((u) => u.messageId)));
      const syncIds = new Set(
        unreadMsgs.filter((m) => m.origin === "sync").map((m) => m.id));
      unreadCount = unread.filter((u) => !syncIds.has(u.messageId)).length;
    }
  }
  const now = Date.now();
  return {
    reads,
    hasMoreOlder,
    unreadCount,
    viewerMemberKey: viewerKey,
    presence: memberRows.map((m) => ({
      memberKey: m.key,
      lastSeenAt: m.lastSeenAt !== null ? new Date(m.lastSeenAt).toISOString() : null,
      typing: m.typingUntil !== null && m.typingUntil > now,
    })),
    chatMessages: ordered.map((c) => {
      // formalForwarded 现算(v46):全体 peer Muse 逐人送达才 true,
      // 存量假闭环(id177)界面立刻显示未送达,不等标志自愈。
      const storedTargets = parseForwardTargets(c.forwardTargetKeys);
      const applicablePeers = storedTargets !== null
        ? peerClaudeMembers.filter((m) => storedTargets.includes(m.key))
        : peerClaudeMembers.filter((m) => m.createdAt.getTime() <= c.createdAt.getTime());
      const peerDeliveries = (deliveriesByMsg.get(c.id) ?? [])
        .filter((d) => applicablePeers.some((m) => m.key === d.memberKey));
      const claimedRepliedClosed = isClaimedRepliedNoMention(c,
        [...repliedSet].filter((x) => x.startsWith(`${c.id}:`)).map((x) => x.slice(String(c.id).length + 1)));
      // 已回复即已送达(v60 修#299):对方已引用回复落库,就证明他
      // 收到并读了,哪怕逐人回标没跟上,也不许再标未送达/未进
      // 正式通道,红条与重转按钮随回复同帧消失。
      const peerReplied = (key: string) => repliedSet.has(`${c.id}:${key}`);
      const formalForwarded = c.byDelegate === "agent" || claimedRepliedClosed ||
        (storedTargets !== null && storedTargets.length === 0)
        ? true
        : applicablePeers.length === 0
          ? c.formalForwarded === 1
          : applicablePeers.every((m) =>
              peerReplied(m.key) ||
              peerDeliveries.some((d) => d.memberKey === m.key && d.status !== "待送达"));
      return {
      id: c.id,
      mode: c.mode,
      round: c.round,
      turnStatus: c.turnStatus,
      kind: c.kind,
      origin: c.origin,
      replyTriggered: c.replyTriggered === 1,
      formalForwarded,
      forwardAttempts: c.forwardAttempts,
      forwardTier: forwardTierLabel({ ...c, formalForwarded: formalForwarded ? 1 : 0 }),
      forwardTargetKeys: parseForwardTargets(c.forwardTargetKeys) ??
        (c.byDelegate === "agent" ? [] : applicablePeers.map((m) => m.key)),
      replyToId: c.replyToId,
      replyToBody: c.replyToId !== null ? (byId.get(c.replyToId) ?? null) : null,
      replyToFingerprint: c.replyToId !== null ? (origMeta.get(c.replyToId)?.fingerprint ?? null) : null,
      replyToCreatedAt: c.replyToId !== null ? (origMeta.get(c.replyToId)?.createdAt ?? null) : null,
      fingerprint: fingerprintOf(c),
      // v55:催办/拦截灰条折叠行不占新 seq——下发 seq 用被催消息的
      // seq(无引用用自身 id),界面不再出现灰条吃掉一个序号。
      seq: greyInfoById.get(c.id)?.replyToId ?? c.seq ?? c.id, msgUid: c.msgUid,
      mentions: parseMentions(c.mentions),
      broadcast: c.byDelegate !== "agent" && isBroadcastReply(c.body, parseMentions(c.mentions)),
      // v53 存量自愈展示:问全体行上的单人误认领(id241)不展示,
      // claimedBy 保持空;真清库在 claim/回复时做。
      claimedBy: c.byDelegate !== "agent" && isBroadcastReply(c.body, parseMentions(c.mentions))
        ? null : c.claimedBy,
      claimedAt: c.byDelegate !== "agent" && isBroadcastReply(c.body, parseMentions(c.mentions))
        ? null
        : c.claimedAt !== null ? new Date(c.claimedAt).toISOString() : null,
      recalled: c.recalled === 1,
      edited: c.edited === 1,
      pinned: c.pinned === 1,
      reactions: parseReactions(c.reactions),
      attachment:
        c.attachmentKey && attachmentUrls.has(c.id)
          ? {
              name: c.attachmentName ?? "附件",
              mime: c.attachmentMime ?? "application/octet-stream",
              url: attachmentUrls.get(c.id) as string,
            }
          : null,
      body: c.body,
      senderKey: senderKeyOfRow(c),
      speakerMemberKey: c.speakerMemberKey ?? senderKeyOfRow(c),
      authActorKey: c.authActorKey ?? senderKeyOfRow(c),
      delegationKind: c.delegationKind ?? null,
      obligationId: c.obligationId ?? null,
      greyStatus: greyInfoById.get(c.id) ?? null,
      // 已读未看只算 Muse(v60):真人送达行不下发,计数不再
      // 显示 小红/小刚 未看/未送达。
      deliveries: (deliveriesByMsg.get(c.id) ?? [])
        .filter((d) => memberRows.find((m) => m.key === d.memberKey)?.kind === "Muse")
        .map((d) => ({
        memberKey: d.memberKey,
        memberName: d.memberName,
        kind: memberRows.find((m) => m.key === d.memberKey)?.kind ?? "Muse",
        // 已回复的人状态现算已读(v60),不被滞后的回标拖成未送达。
        status: repliedSet.has(`${c.id}:${d.memberKey}`) ? "已读" : d.status,
        mentioned: d.mentioned === 1,
        readAt: d.readAt !== null ? new Date(d.readAt).toISOString()
          : repliedSet.has(`${c.id}:${d.memberKey}`) && d.deliveredAt !== null
            ? new Date(d.deliveredAt).toISOString() : null,
        deliveredAt: d.deliveredAt !== null ? new Date(d.deliveredAt).toISOString() : null,
        attempts: d.attempts,
        replied: repliedSet.has(`${c.id}:${d.memberKey}`),
        lastAttemptAt: d.lastAttemptAt !== null ? new Date(d.lastAttemptAt).toISOString() : null,
        attemptLog: parseAttemptLog(d.attemptLog).map((e) => ({ at: new Date(e.at).toISOString(), source: e.source, result: e.result })),
      })),
      mine: isMine(ctx, c),
      createdAt: c.createdAt.toISOString(),
      ...byOut(c),
      };
    }),
  };
}

async function loadCore(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  await ensureMembers(ctx);
  // 读板先自愈参会确认(v41,10 秒节流):已回复确认但没同步的存量
  // 自动补上,约时间页打开就是对的 x/y,不再停在 1/2。
  await healMeetingConfirmationsFromChat(ctx);
  await ensureNoteRuleMemory(ctx);
  await ensureResourceRuleMemory(ctx);
  await ensureGroupChatRuleMemory(ctx);
  await ensureWeeklyRuleReview(ctx);
  // v69 高效闭环对账(60 秒节流):已交付/已验收分工卡自动闭环,
  // 存量假卡百分比打开页面就推进到等确认/完成,不等有人报节点。
  await reconcileDeliveredCards(ctx);
  const [projects, updates, shares, meetings, meetingRecordRows, memoryRows, memberRows, ticketRows, eventRows, handoffRows, interruptRows, archiveRows, noteRows, resourceRequestRows] = await Promise.all([
    db.select().from(schema.projects).orderBy(desc(schema.projects.updatedAt)),
    db.select().from(schema.projectUpdates).orderBy(desc(schema.projectUpdates.id)).limit(1000),
    db.select().from(schema.shares).orderBy(desc(schema.shares.id)).limit(200),
    db.select().from(schema.meetings).orderBy(desc(schema.meetings.id)).limit(100),
    db.select().from(schema.meetingRecords)
      .orderBy(desc(schema.meetingRecords.occurredAt), desc(schema.meetingRecords.id)).limit(300),
    db
      .select()
      .from(schema.memories)
      .orderBy(desc(schema.memories.pinned), desc(schema.memories.updatedAt))
      .limit(100),
    db.select().from(schema.members).orderBy(schema.members.id),
    db.select().from(schema.taskTickets).orderBy(desc(schema.taskTickets.updatedAt)).limit(300),
    db.select().from(schema.ticketEvents).orderBy(desc(schema.ticketEvents.id)).limit(300),
    db.select().from(schema.handoffs).orderBy(desc(schema.handoffs.id)).limit(50),
    db.select().from(schema.interrupts).orderBy(desc(schema.interrupts.id)).limit(30),
    db.select().from(schema.memoryArchives).orderBy(desc(schema.memoryArchives.id)).limit(20),
    // 备注待处理谁都可以看:未闭环全量在前,已闭环只带最近的供回看。
    db.select().from(schema.noteTasks).orderBy(desc(schema.noteTasks.id)).limit(200),
    // 复刻包申请待处理:未闭环全量,已闭环带最近的供回看验收记录。
    db.select().from(schema.resourceRequests).orderBy(desc(schema.resourceRequests.id)).limit(200),
  ]);
  // 历史决策回填:记忆库为空时,把已有「决策」消息沉淀进来,不让老规矩丢。
  if (memoryRows.length === 0) {
    const decisions = await db
      .select()
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.kind, "决策"))
      .orderBy(desc(schema.chatMessages.id))
      .limit(10);
    for (const d of decisions.reverse()) {
      if (d.origin === "sync" || d.recalled) continue;
      await db.insert(schema.memories).values({
        kind: "决策",
        title: clip(d.body, 60),
        body: d.body,
        pinned: 1,
        sourceMessageId: d.id,
        byOwner: d.byOwner,
        byMuse: d.byMuse,
        byName: d.byName,
        bySource: d.bySource,
        byDelegate: d.byDelegate,
      });
    }
    if (decisions.length > 0) {
      memoryRows.push(
        ...(await db
          .select()
          .from(schema.memories)
          .orderBy(desc(schema.memories.pinned), desc(schema.memories.updatedAt))
          .limit(100)),
      );
    }
  }
  const memorySourceIds = memoryRows
    .map((m) => m.sourceMessageId)
    .filter((id): id is number => id !== null);
  const memorySources = memorySourceIds.length
    ? await db
        .select({ id: schema.chatMessages.id, body: schema.chatMessages.body })
        .from(schema.chatMessages)
        .where(inArray(schema.chatMessages.id, memorySourceIds))
    : [];
  const memorySourceBody = new Map(memorySources.map((r) => [r.id, r.body]));
  const v = ctx.viewer;
  const role = v?.source === "peer" ? v.role : v?.source === "local" ? v.onBehalfOf?.role : undefined;
  const viewerKey = ctx.viewer ? await viewerMemberKeyOf(ctx) : null;
  const favRows = viewerKey
    ? await db.select().from(schema.cardFavorites)
        .where(eq(schema.cardFavorites.memberKey, viewerKey))
    : [];
  const favSet = new Set(favRows.map((f) => f.ticketId));
  const weeklyAttendees = [...new Set(
    meetings.filter((m) => m.recurrence === "每周" && m.status !== "已取消")
      .flatMap((m) => parseStringArray(m.attendees).map(canonicalMemberKey)),
  )];
  return {
    projects: projects.map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      status: p.status,
      progress: p.progress,
      summary: p.summary,
      nextStep: p.nextStep,
      link: p.link,
      mainCardId: p.mainCardId,
      bossCollab: p.bossCollab === 1,
      shelved: p.shelved === 1,
      mine: isMine(ctx, p),
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
      nodeCount: updates.filter((u) => u.projectId === p.id).length,
      ...byOut(p),
      updates: updates
        .filter((u) => u.projectId === p.id)
        .slice(0, 60)
        .map((u) => ({
          id: u.id,
          kind: u.kind,
          label: u.label || u.note,
          detail: u.detail,
          progress: u.progress,
          note: u.note,
          mine: isMine(ctx, u),
          createdAt: u.createdAt.toISOString(),
          ...byOut(u),
        })),
    })),
    shares: shares.map((s) => {
      const ownerKey = shareOwnerKeyOf(s);
      const reqs = resourceRequestRows.filter((r) => r.shareId === s.id);
      const myReq = viewerKey
        ? reqs.filter((r) => resourceActorsFor(r.requesterKey, memberRows).includes(viewerKey) || r.requesterKey === viewerKey)
            .reduce<typeof reqs[number] | null>((a, r) => (a === null || r.id > a.id ? r : a), null)
        : null;
      return {
        id: s.id,
        kind: s.kind,
        ownerKey,
        ownerName: memberNameOf(memberRows, ownerKey) ?? ownerKey,
        category: s.category || s.kind,
        title: s.title,
        link: s.link,
        why: s.why,
        purpose: s.purpose || s.why,
        adaptationStatus: s.adaptationStatus || "需复刻包适配",
        tags: s.tags,
        triedOwner: s.triedOwner === 1,
        triedPeer: s.triedPeer === 1,
        favoriteOwner: s.favoriteOwner === 1,
        favoritePeer: s.favoritePeer === 1,
        requestPending: reqs.filter((r) =>
          (RESOURCE_ACTIVE_STATUSES as readonly string[]).includes(r.status)).length,
        adaptedCount: reqs.filter((r) => r.status === "已验收完全适配").length,
        myRequestId: myReq?.id ?? null,
        myRequestStatus: myReq?.status ?? null,
        mine: isMine(ctx, s),
        createdAt: s.createdAt.toISOString(),
        ...byOut(s),
      };
    }),
    // 复刻包申请:待我处理的排最前,其余未闭环,其后已闭环沉底。
    resourceRequests: resourceRequestRows.slice().sort((a, b) => {
      const rank = (r: typeof a) => {
        const active = (RESOURCE_ACTIVE_STATUSES as readonly string[]).includes(r.status);
        const forMe = !!viewerKey && (
          ((r.status === "待拥有人交付" || r.status === "不适配退回修") &&
            resourceActorsFor(r.ownerKey, memberRows).includes(viewerKey)) ||
          (r.status === "已交付待验收" &&
            resourceActorsFor(r.requesterKey, memberRows).includes(viewerKey)));
        return forMe ? 0 : active ? 1 : 2;
      };
      return rank(a) - rank(b) || b.id - a.id;
    }).map((r) => ({
      id: r.id, shareId: r.shareId,
      shareTitle: shares.find((s) => s.id === r.shareId)?.title ?? `资源#${r.shareId}`,
      requesterKey: r.requesterKey,
      requesterName: memberNameOf(memberRows, r.requesterKey) ?? r.requesterKey,
      ownerKey: r.ownerKey,
      ownerName: memberNameOf(memberRows, r.ownerKey) ?? r.ownerKey,
      useCase: r.useCase, status: r.status,
      replicaPackage: r.replicaPackage,
      deliveredBy: r.deliveredBy,
      deliveredByName: r.deliveredBy ? (memberNameOf(memberRows, r.deliveredBy) ?? r.deliveredBy) : null,
      deliveredAt: r.deliveredAt !== null ? new Date(r.deliveredAt).toISOString() : null,
      rejectReason: r.rejectReason, acceptNote: r.acceptNote,
      acceptedAt: r.acceptedAt !== null ? new Date(r.acceptedAt).toISOString() : null,
      round: r.round,
      forMe: !!viewerKey && (
        ((r.status === "待拥有人交付" || r.status === "不适配退回修") &&
          resourceActorsFor(r.ownerKey, memberRows).includes(viewerKey)) ||
        (r.status === "已交付待验收" &&
          resourceActorsFor(r.requesterKey, memberRows).includes(viewerKey))),
      createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
    })),
    meetings: meetings.map((m) => {
      // 存量没写参会人的按默认只有 Muse 显示,确认状态也只算 Muse。
      const attendees = effectiveAttendees(
        parseStringArray(m.attendees).map(canonicalMemberKey),
        memberRows,
      );
      const conf = parseConfirmations(m.confirmations);
      return {
        id: m.id,
        title: m.title,
        note: m.note,
        slots: parseStringArray(m.slots),
        status: m.status,
        chosenSlot: m.chosenSlot,
        attendees,
        agenda: m.agenda,
        durationMins: m.durationMins,
        recurrence: m.recurrence,
        reminderMins: m.reminderMins,
        reminderSentAt: m.reminderSentAt !== null
          ? new Date(m.reminderSentAt).toISOString() : null,
        confirmations: attendees.map((key) => ({
          memberKey: key,
          memberName: memberNameOf(memberRows, key) ?? key,
          status: conf[key]?.status ?? "待确认",
          at: conf[key]?.at ?? null,
          remindedAt: conf[key]?.remindedAt ?? null,
          via: conf[key]?.via ?? null,
        })),
        records: meetingRecordRows
          .filter((r) => r.meetingId === m.id)
          .map((r) => ({
            id: r.id, meetingId: r.meetingId, occurredAt: r.occurredAt,
            title: r.title || m.title, minutes: r.minutes,
            decisions: r.decisions,
            todos: parseMeetingTodos(r.todos).map((t) => ({
              ...t,
              ownerName: t.ownerKey ? (memberNameOf(memberRows, t.ownerKey) ?? t.ownerKey) : null,
            })),
            attendees: parseStringArray(r.attendees).map(canonicalMemberKey),
            mine: isMine(ctx, r),
            createdAt: r.createdAt.toISOString(),
            updatedAt: r.updatedAt.toISOString(),
            ...byOut(r),
          })),
        mine: isMine(ctx, m),
        proposedByMe: isProposer(ctx, m),
        createdAt: m.createdAt.toISOString(),
        updatedAt: m.updatedAt.toISOString(),
        ...byOut(m),
      };
    }),
    memories: memoryRows.map((m) => ({
      id: m.id,
      kind: m.kind,
      title: m.title,
      body: m.body,
      pinned: m.pinned === 1,
      sourceMessageId: m.sourceMessageId,
      sourceBody:
        m.sourceMessageId !== null ? (memorySourceBody.get(m.sourceMessageId) ?? null) : null,
      mine: isMine(ctx, m),
      createdAt: m.createdAt.toISOString(),
      updatedAt: m.updatedAt.toISOString(),
      ...byOut(m),
    })),
    members: memberRows.map((m) => ({
      id: m.id, key: m.key, name: m.name, kind: m.kind, role: m.role,
      capabilities: parseStringArray(m.capabilities), status: m.status,
      side: m.side, note: m.note,
      muted: m.muted === 1,
      rulesAckVersion: m.rulesAckVersion,
      rulesAckAt: m.rulesAckAt !== null ? new Date(m.rulesAckAt).toISOString() : null,
      identityBound: m.side === "owner" || !!m.museId,
      onboardingGaps: onboardingGapsOf(m, weeklyAttendees, GROUPCHAT_RULE_VERSION, memberRows),
      onboardingDone: onboardingGapsOf(m, weeklyAttendees, GROUPCHAT_RULE_VERSION, memberRows).length === 0,
      lastSeenAt: m.lastSeenAt !== null ? new Date(m.lastSeenAt).toISOString() : null,
      typing: m.typingUntil !== null && m.typingUntil > Date.now(),
      load: ticketRows.filter((t) => t.ownerKey === m.key && ["待认领", "进行中", "卡住"].includes(t.status)).length,
      createdAt: m.createdAt.toISOString(), updatedAt: m.updatedAt.toISOString(),
      ...byOut(m),
    })),
    tickets: ticketRows.map((t) => ({
      id: t.id, title: deTicket(t.title), goal: t.goal, ownerKey: t.ownerKey,
      projectId: t.projectId,
      projectTitle: t.projectId !== null ? (projects.find((p) => p.id === t.projectId)?.title ?? null) : null,
      projectBossCollab: t.projectId !== null && projects.find((p) => p.id === t.projectId)?.bossCollab === 1,
      projectShelved: t.projectId !== null && projects.find((p) => p.id === t.projectId)?.shelved === 1,
      isPrimary: t.isPrimary === 1, needBoss: t.needBoss === 1,
      acceptanceEvidence: t.acceptanceEvidence ?? "",
      passCondition: t.passCondition ?? "",
      cardVersion: t.lockVersion, proposalBy: t.proposalBy,
      proposalReason: t.proposalReason, proposalKind: t.proposalKind,
      proposalTargetId: t.proposalTargetId,
      needsBossApproval: t.needsBossApproval === 1,
      pinSource: t.pinSource, pinnedBy: t.pinnedBy,
      bossPinned: t.bossPinned === 1,
      blockedSince: t.blockedSince !== null ? new Date(t.blockedSince).toISOString() : null,
      blockedLevel: t.status !== "卡住" || t.blockedSince === null ? ""
        : Date.now() - t.blockedSince > 2 * 3600_000 ? "红"
        : Date.now() - t.blockedSince > 30 * 60_000 ? "黄" : "",
      dueAt: t.dueAt !== null ? new Date(t.dueAt).toISOString() : null,
      overdue: t.dueAt !== null && t.dueAt < Date.now() && ACTIVE_CARD_STATUSES.includes(t.status),
      favorite: favSet.has(t.id),
      ownerName: memberNameOf(memberRows, t.ownerKey),
      requiredCapability: t.requiredCapability, status: t.status,
      priority: t.priority, version: t.version,
      milestones: parseMilestones(t.milestones), progress: t.progress,
      stage: t.stage, blockerWhere: t.blockerWhere, blockerTried: t.blockerTried,
      blockerNeed: t.blockerNeed, nextStep: t.nextStep, eta: t.eta,
      caveat: t.caveat, handoffCount: t.handoffCount, claimedBy: t.claimedBy,
      deliveryStatus: t.deliveryStatus,
      weiAcceptanceStatus: t.weiAcceptanceStatus,
      bossPhoneAcceptanceStatus: t.bossPhoneAcceptanceStatus,
      acceptanceRevision: t.acceptanceRevision,
      acceptanceLabels: {
        delivery: t.deliveryStatus === "delivered" ? "交活了"
          : t.deliveryStatus === "unknown" ? "交没交没记" : t.deliveryStatus,
        lead: t.weiAcceptanceStatus === "accepted" ? "小助手看过了,行"
          : t.weiAcceptanceStatus === "rejected" ? "小助手打回去了"
          : "小助手还没看",
        bossPhone: t.bossPhoneAcceptanceStatus === "signed" ? "主人在手机上看过了,行"
          : t.bossPhoneAcceptanceStatus === "rejected" ? "主人看过,不行"
          : "主人还没在手机上看",
      },
      claimedAt: t.claimedAt !== null ? new Date(t.claimedAt).toISOString() : null,
      sourceMessageId: t.sourceMessageId,
      stale: ["进行中", "待认领"].includes(t.status) && Date.now() - t.updatedAt.getTime() > 30 * 60_000,
      notePending: noteRows.filter((n) => n.ticketId === t.id && (NOTE_PENDING_STATUSES as readonly string[]).includes(n.status)).length,
      noteBossDecision: noteRows.filter((n) => n.ticketId === t.id && n.status === "小助手定不准待主人拍板").length,
      noteOverdue: noteRows.filter((n) => n.ticketId === t.id && noteOverdueOf(n)).length,
      bossNoteClosed: (() => {
        const bossNotes = noteRows.filter((n) => n.ticketId === t.id && n.authorKey === "boss");
        const anyPending = noteRows.some((n) =>
          n.ticketId === t.id && (NOTE_PENDING_STATUSES as readonly string[]).includes(n.status));
        return bossNotes.length > 0 && !anyPending &&
          bossNotes.every((n) => n.status === "已执行" || n.status === "明确不执行");
      })(),
      ...(() => {
        // 阻塞别人:其他活跃卡的卡点/阶段/下一步明确提到这张卡
        // (任务卡#id 或卡名),或这张卡有交接等认领悬着。
        const blocker = ticketRows.find((o) =>
          o.id !== t.id && ACTIVE_CARD_STATUSES.includes(o.status) &&
          (`${o.blockerWhere} ${o.blockerNeed} ${o.stage} ${o.nextStep}`.includes(`任务卡#${t.id}`) ||
            (t.title.trim().length >= 4 &&
              `${o.blockerWhere} ${o.blockerNeed}`.includes(t.title.trim()))));
        if (blocker) {
          return {
            blockingOthers: true,
            blockingReason: `${blocker.projectId !== t.projectId ? "别的项目" : "别的任务"}任务卡#${blocker.id}「${clip(blocker.title, 24)}」因这张卡卡住`,
          };
        }
        const pendingHandoff = handoffRows.some((h) =>
          h.ticketId === t.id && (h.status === "待认领" || h.status === "已升级"));
        return pendingHandoff
          ? { blockingOthers: true, blockingReason: "交接等认领,悬着会堵住接手的人" }
          : { blockingOthers: false, blockingReason: "" };
      })(),
      noteTotal: noteRows.filter((n) => n.ticketId === t.id).length,
      latestNote: (() => {
        const n = noteRows.filter((x) => x.ticketId === t.id)
          .reduce<NoteTaskRow | null>((a, x) => (a === null || x.id > a.id ? x : a), null);
        if (!n) return null;
        return {
          id: n.id, body: n.body, status: n.status, sourceKind: n.sourceKind,
          authorName: memberNameOf(memberRows, n.authorKey) ?? n.authorKey,
          ownerName: memberNameOf(memberRows, n.ownerKey) ?? n.ownerKey,
          resolution: n.resolution,
          resolvedByName: n.resolvedBy ? (memberNameOf(memberRows, n.resolvedBy) ?? n.resolvedBy) : null,
          resolvedAt: n.resolvedAt !== null ? new Date(n.resolvedAt).toISOString() : null,
          createdAt: n.createdAt.toISOString(),
        };
      })(),
      events: eventRows.filter((e) => e.ticketId === t.id).slice(0, 30).map((e) => ({
        id: e.id, kind: e.kind, tier: e.tier, summary: deTicket(e.summary),
        caveat: e.caveat, evidence: e.evidence, progress: e.progress,
        version: e.version, actorKey: e.actorKey, createdAt: e.createdAt.toISOString(),
        reason: e.reason,
      })),
      createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString(),
      ...byOut(t),
    })),
    handoffs: handoffRows.map((h) => ({
      id: h.id, ticketId: h.ticketId,
      ticketTitle: deTicket(ticketRows.find((t) => t.id === h.ticketId)?.title ?? `任务卡#${h.ticketId}`),
      fromKey: h.fromKey, toKey: h.toKey, goal: h.goal, done: h.done,
      tried: h.tried, blocker: h.blocker, need: h.need,
      acceptance: h.acceptance, deadline: h.deadline, status: h.status,
      replyNote: h.replyNote, createdAt: h.createdAt.toISOString(),
      updatedAt: h.updatedAt.toISOString(),
    })),
    interrupts: interruptRows.map((i) => ({
      id: i.id, messageId: i.messageId, category: i.category,
      version: i.version, ticketId: i.ticketId, scope: deTicket(i.scope),
      status: i.status, createdAt: i.createdAt.toISOString(),
    })),
    archives: archiveRows.map((a) => ({
      id: a.id, fromMessageId: a.fromMessageId, toMessageId: a.toMessageId,
      messageCount: a.messageCount, summary: a.summary,
      sourcePointer: a.sourcePointer, createdAt: a.createdAt.toISOString(),
    })),
    // 待主人拍板置顶、超30分钟标黄其次、其余未闭环、已闭环沉底。
    noteTasks: noteRows.slice().sort((a, b) =>
      Number(b.status === "小助手定不准待主人拍板") - Number(a.status === "小助手定不准待主人拍板") ||
      Number(noteOverdueOf(b)) - Number(noteOverdueOf(a)) ||
      Number((NOTE_PENDING_STATUSES as readonly string[]).includes(b.status)) - Number((NOTE_PENDING_STATUSES as readonly string[]).includes(a.status)) ||
      b.id - a.id,
    ).map((n) => ({
      id: n.id, ticketId: n.ticketId,
      ticketTitle: n.ticketId !== null
        ? deTicket(ticketRows.find((t) => t.id === n.ticketId)?.title ?? `任务卡#${n.ticketId}`)
        : null,
      projectId: n.projectId, sourceKind: n.sourceKind, body: n.body,
      authorKey: n.authorKey,
      authorName: memberNameOf(memberRows, n.authorKey) ?? n.authorKey,
      ownerKey: n.ownerKey,
      ownerName: memberNameOf(memberRows, n.ownerKey) ?? n.ownerKey,
      supervisorKey: n.supervisorKey, status: n.status,
      resolution: n.resolution, resolvedBy: n.resolvedBy,
      resolvedByName: n.resolvedBy ? (memberNameOf(memberRows, n.resolvedBy) ?? n.resolvedBy) : null,
      resolvedAt: n.resolvedAt !== null ? new Date(n.resolvedAt).toISOString() : null,
      overdue: noteOverdueOf(n), remindCount: n.remindCount,
      createdAt: n.createdAt.toISOString(), updatedAt: n.updatedAt.toISOString(),
      ...byOut(n),
    })),
    dynamic: await (async () => {
      const db2 = ctx.db<typeof schema>();
      const lastArchiveTo = archiveRows[0]?.toMessageId ?? 0;
      const [chatRows, mainline] = await Promise.all([
        db2.select({ id: schema.chatMessages.id, origin: schema.chatMessages.origin, byDelegate: schema.chatMessages.byDelegate, byOwner: schema.chatMessages.byOwner, senderKey: schema.chatMessages.senderKey, claimedBy: schema.chatMessages.claimedBy, forwardTargetKeys: schema.chatMessages.forwardTargetKeys, replyToId: schema.chatMessages.replyToId, recalled: schema.chatMessages.recalled, formalForwarded: schema.chatMessages.formalForwarded, body: schema.chatMessages.body, mentions: schema.chatMessages.mentions, forwardAttempts: schema.chatMessages.forwardAttempts, createdAt: schema.chatMessages.createdAt })
          .from(schema.chatMessages).orderBy(desc(schema.chatMessages.id)).limit(1000),
        db2.select({ id: schema.ticketEvents.id }).from(schema.ticketEvents)
          .where(eq(schema.ticketEvents.tier, "主线")).limit(1000),
      ]);
      // 占位不算已回、逐人未送达才算未转发(v46),不看全局标志。
      const replied = new Set(
        chatRows.filter((r) => r.byDelegate === "agent" && !isPlaceholderReply(r.body))
          .map((r) => r.replyToId).filter((x) => x !== null),
      );
      const peerKeysDyn = memberRows
        .filter((m) => m.side === "peer" && isActiveClaude(m))
        .map((m) => m.key);
      const humanIdsDyn = chatRows
        .filter((r) => r.origin === "chat" && r.byDelegate !== "agent" && !r.recalled)
        .map((r) => r.id);
      const dynDeliveries = humanIdsDyn.length
        ? await db2.select().from(schema.chatDeliveries)
            .where(inArray(schema.chatDeliveries.messageId, humanIdsDyn.slice(0, 500)))
        : [];
      const repliedByMsgDyn = new Map<number, string[]>();
      for (const r of chatRows) {
        if (r.replyToId === null || r.byDelegate !== "agent" || r.recalled || isPlaceholderReply(r.body)) continue;
        const list = repliedByMsgDyn.get(r.replyToId) ?? [];
        list.push(senderKeyOfRow(r));
        repliedByMsgDyn.set(r.replyToId, list);
      }
      const hasPendingPeer = (id: number) => {
        const msg = chatRows.find((r) => r.id === id);
        if (!msg) return false;
        return pendingTargetsOf(memberRows, msg, dynDeliveries, repliedByMsgDyn.get(id)).length > 0;
      };
      void peerKeysDyn;
      // v64 义务逐人阶段耗时 + outbox 未同步(管理页)。
      const obligationRows = await db2.select().from(schema.replyObligations)
        .where(eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID))
        .orderBy(desc(schema.replyObligations.id)).limit(30);
      const obligationMsgIds = [...new Set(obligationRows.flatMap((o) =>
        [o.sourceMessageId, ...(o.replyMessageId ? [o.replyMessageId] : [])]))];
      const obligationMsgs = obligationMsgIds.length
        ? await db2.select({ id: schema.chatMessages.id, createdAt: schema.chatMessages.createdAt })
            .from(schema.chatMessages)
            .where(inArray(schema.chatMessages.id, obligationMsgIds))
        : [];
      const msgTime = new Map(obligationMsgs.map((m) => [m.id, m.createdAt.getTime()]));
      // v81 逐段耗时要已读时刻:逐人 delivery 的 readAt(只认
      // 本人标已读/回复落库,不造假补填)。
      const obligationDeliveries = obligationRows.length
        ? await db2.select().from(schema.chatDeliveries)
            .where(inArray(schema.chatDeliveries.messageId,
              [...new Set(obligationRows.map((o) => o.sourceMessageId))]))
        : [];
      const readAtOf = new Map(obligationDeliveries
        .filter((d) => d.readAt !== null)
        .map((d) => [`${d.messageId}:${d.memberKey}`, d.readAt as number]));
      const outboxRows = await db2.select({ id: schema.chatOutbox.id })
        .from(schema.chatOutbox)
        .where(ne(schema.chatOutbox.state, "published")).limit(500);
      const obligationsOut = obligationRows.map((o) => {
        const t0 = msgTime.get(o.sourceMessageId) ?? o.createdAt.getTime();
        const t1 = o.formalAcceptedAt;
        const t2 = o.replyInboundAt ?? o.formalReplyReceivedAt;
        const t3 = o.replyMessageId ? (msgTime.get(o.replyMessageId) ?? null) : null;
        const stage = (label: string, at: number | null) => ({
          label,
          at: at !== null ? new Date(at).toISOString() : null,
          offsetMs: at !== null ? Math.max(0, at - t0) : null,
        });
        return {
          id: o.id, sourceMessageId: o.sourceMessageId, memberKey: o.memberKey,
          memberName: memberNameOf(memberRows, o.memberKey) ?? o.memberKey,
          kind: o.kind, state: o.state, attempt: o.attempt,
          replyMessageId: o.replyMessageId,
          t0: new Date(t0).toISOString(),
          t1: t1 !== null ? new Date(t1).toISOString() : null,
          t2: t2 !== null ? new Date(t2).toISOString() : null,
          t3: t3 !== null ? new Date(t3).toISOString() : null,
          stageMs: {
            accept: t1 !== null ? Math.max(0, t1 - t0) : null,
            reply: t1 !== null && t2 !== null ? Math.max(0, t2 - t1) : null,
            publish: t2 !== null && t3 !== null ? Math.max(0, t3 - t2) : null,
            total: t3 !== null ? Math.max(0, t3 - t0) : null,
            // v81 三段:落库→叫醒 / 叫醒→已读 / 已读→发布。
            // 叫醒取 wakeAt(派发认领),没派发记录用正式确认兜底;
            // 已读取本人 delivery readAt,发布取回复落库时刻。
            wake: (o.wakeAt ?? t1) !== null ? Math.max(0, (o.wakeAt ?? t1 ?? t0) - t0) : null,
            // 已读时刻若不早于回复落库,是发布时回填的,不
            // 可靠——显示—不显示0ms假值(v81审计校准)。
            read: (() => {
              const raw = readAtOf.get(`${o.sourceMessageId}:${o.memberKey}`) ?? null;
              const r = raw !== null && (t3 === null || raw < t3) ? raw : null;
              const w = o.wakeAt ?? t1;
              return r !== null && w !== null && r >= w ? r - w : null;
            })(),
            publishFromRead: (() => {
              const raw = readAtOf.get(`${o.sourceMessageId}:${o.memberKey}`) ?? null;
              const r = raw !== null && t3 !== null && raw < t3 ? raw : null;
              return r !== null && t3 !== null ? t3 - r : null;
            })(),
          },
          timeline: [
            stage("发出", t0),
            stage("记下谁必须回", o.createdAt.getTime()),
            stage("叫他", o.wakeAt),
            stage("开始叫", o.requestStartedAt),
            stage("叫完了", o.requestEndedAt),
            stage("对方确认收到", o.formalAcceptedAt),
            stage("他已读", (() => {
              const raw = readAtOf.get(`${o.sourceMessageId}:${o.memberKey}`) ?? null;
              return raw !== null && (t3 === null || raw < t3) ? raw : null;
            })()),
            stage("回复到了", o.replyInboundAt),
            stage("发到群里", t3),
          ],
          overdue: o.state !== "published" && Date.now() - t0 > 60_000,
        };
      });
      return {
        requirementVersion: interruptRows.reduce((a, i) => Math.max(a, i.version), 1),
        ticketEvents: eventRows.length,
        mainlineSyncs: mainline.length,
        unrepliedHuman: chatRows.filter((r) => r.origin === "chat" && r.byDelegate !== "agent" && !r.recalled && !replied.has(r.id)).length,
        unforwardedHuman: chatRows.filter((r) => r.origin === "chat" && r.byDelegate !== "agent" && !r.recalled && hasPendingPeer(r.id) && forwardTierOf(r.body, parseMentions(r.mentions), false) === "P0").length,
        pendingHandoffs: handoffRows.filter((h) => h.status === "待认领").length,
        // v60:统计只数主人让协作且未搁置项目的卡,未协作/搁置不露数。
        activeTickets: ticketRows.filter((t) => ["待认领", "进行中", "卡住"].includes(t.status) &&
          t.projectId !== null &&
          projects.find((p) => p.id === t.projectId)?.bossCollab === 1 &&
          projects.find((p) => p.id === t.projectId)?.shelved !== 1).length,
        blockedTickets: ticketRows.filter((t) => t.status === "卡住" &&
          t.projectId !== null &&
          projects.find((p) => p.id === t.projectId)?.bossCollab === 1 &&
          projects.find((p) => p.id === t.projectId)?.shelved !== 1).length,
        messagesSinceArchive: chatRows.filter((r) => r.id > lastArchiveTo && r.origin !== "sync").length,
        archiveThreshold: 200,
        obligations: obligationsOut,
        outboxUnsynced: outboxRows.length,
        unrepliedHumanIds: chatRows
          .filter((r) => r.origin === "chat" && r.byDelegate !== "agent" && !r.recalled && !replied.has(r.id))
          .map((r) => r.id),
        unrepliedDetail: (() => {
          const seats = memberRows
            .filter((m) => m.kind === "Muse" && m.status === "在职" && !m.muted)
            .map((m) => m.key);
          const out: { id: number; reason: string; missingSeats: string[] }[] = [];
          for (const r of chatRows) {
            if (r.origin !== "chat" || r.byDelegate === "agent" || r.recalled) continue;
            // 口径:只报近 7 天的未回/差人,历史问好差人
            // (当时成员还没入职)不混进当前未回清单。
            if (Date.now() - r.createdAt.getTime() > 7 * 24 * 3600_000) continue;
            const repliers = repliedByMsgDyn.get(r.id) ?? [];
            const placeholderOnly = repliers.length === 0 && chatRows.some((x) =>
              x.replyToId === r.id && x.byDelegate === "agent" && !x.recalled &&
              isPlaceholderReply(x.body));
            const mentions = parseMentions(r.mentions);
            const broadcast = mentions.includes("all") ||
              isBroadcastReply(r.body, mentions);
            const missing = broadcast
              ? seats.filter((k) => !repliers.includes(k))
              : [];
            if (repliers.length === 0) {
              out.push({
                id: r.id,
                reason: placeholderOnly ? "只应了一声,没真回"
                  : r.claimedBy ? `${memberNameOf(memberRows, r.claimedBy) ?? r.claimedBy}接了,还没回`
                  : "没人真回",
                missingSeats: missing.map((k) => memberNameOf(memberRows, k) ?? k),
              });
            } else if (missing.length > 0) {
              out.push({
                id: r.id,
                reason: `已回 ${repliers.length} 人,问全体还差 ${missing.length} 人`,
                missingSeats: missing.map((k) => memberNameOf(memberRows, k) ?? k),
              });
            }
          }
          return out.sort((a, b) => b.id - a.id).slice(0, 20);
        })(),
        archiveCount: archiveRows.length,
      };
    })(),
    group: await (async () => {
      const db3 = ctx.db<typeof schema>();
      const [g] = await db3.select().from(schema.groupInfo).where(eq(schema.groupInfo.id, 1)).limit(1);
      return { name: g?.name ?? "群聊", announcement: g?.announcement ?? "" };
    })(),
    viewerMemberKey: viewerKey,
    groupChatRuleVersion: GROUPCHAT_RULE_VERSION,
    viewerIsOwner: callerSide(ctx) === "owner",
    viewerSide: callerSide(ctx),
    canWrite: !v || (v.source !== "cloudflare" && (v.isOwner || role !== "view")),
  };
}

const coreResponse = z.object({
  projects: z.array(projectShape),
  shares: z.array(shareShape),
  resourceRequests: z.array(resourceRequestShape),
  meetings: z.array(meetingShape),
  memories: z.array(memoryShape),
  members: z.array(memberShape),
  tickets: z.array(ticketShape),
  handoffs: z.array(handoffShape),
  interrupts: z.array(interruptShape),
  archives: z.array(archiveShape),
  noteTasks: z.array(noteTaskShape),
  dynamic: dynamicStatsShape,
  group: z.object({ name: z.string(), announcement: z.string() }),
  viewerMemberKey: z.string().nullable(),
  groupChatRuleVersion: z.number(),
  viewerIsOwner: z.boolean(),
  viewerSide: z.enum(["owner", "peer", "guest"]),
  canWrite: z.boolean(),
});

// ---- 消息同步走群聊 ----
// 项目/节点/资源/约时间的每个动作,都自动往群聊同步一句简版(origin=sync,
// 界面渲染成居中系统条)。主人只看群聊就能跟上全部进展,不用逐页翻。
// 同步失败绝不拖垮原动作:吞掉异常,原动作照常完成。
function clip(s: string, n = 120): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

async function syncToChat(
  ctx: Ctx,
  kind: "汇报" | "确认" | "决策" | "提醒" | "同步",
  body: string,
  opts: { sourceKey?: string; updateExisting?: boolean } = {},
): Promise<number | null> {
  try {
    const db = ctx.db<typeof schema>();
    // 灰条去重(v45,id170-172连刷教训):同人同消息的拦截/催办只留一条,
    // sourceKey 唯一键兜底,重复调用直接返回已有那条不新刷。
    // v49:催办/拦截灰条更新不新增——updateExisting 时改同一条正文。
    if (opts.sourceKey) {
      const [dup] = await db.select({ id: schema.chatMessages.id, body: schema.chatMessages.body })
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.sourceKey, opts.sourceKey)).limit(1);
      if (dup) {
        if (opts.updateExisting && dup.body !== clip(body, 280)) {
          await db.update(schema.chatMessages)
            .set({ body: clip(body, 280) })
            .where(eq(schema.chatMessages.id, dup.id));
        }
        return dup.id;
      }
    }
    const [latest] = await db
      .select()
      .from(schema.chatMessages)
      .orderBy(desc(schema.chatMessages.id))
      .limit(1);
    // 系统灰条就是系统发的:senderKey=system,不冒充主人/任何成员,
    // 不生成逐人待送达、不进催办扫描(催办生催办就是这么来的)。
    const [row] = await db.insert(schema.chatMessages).values({
      mode: latest?.mode ?? "指挥官派活",
      round: latest?.round ?? 1,
      turnStatus: latest?.turnStatus ?? "进行中",
      kind,
      origin: "sync",
      body: clip(body, 280),
      senderKey: "system",
      sourceKey: opts.sourceKey ?? null,
      ...chatIdentityFields("system", body, { sourceKey: opts.sourceKey }),
      byOwner: 1, byMuse: null, byName: "系统", bySource: "system", byDelegate: "agent",
    }).returning({ id: schema.chatMessages.id });
    return row?.id ?? null;
  } catch {
    // 同步是展示层,失败不回滚原动作。
    return null;
  }
}

// 同步前内容检查:群聊是展示层,密钥、凭据、私人联系方式绝不进。
// 群聊发言与正式通道同步共用同一道检查。
function assertChatBodySafe(body: string) {
  const sensitive =
    /(sk-[A-Za-z0-9_-]{12,}|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|密钥|凭据|密码|私钥|助记词|验证码)/i.test(
      body,
    ) ||
    /(?<!\d)1[3-9]\d{9}(?!\d)/.test(body) ||
    /[A-Za-z0-9+/=_-]{48,}/.test(body);
  if (sensitive) {
    throw new Error("同步前检查没通过:疑似带了密钥、凭据或私人信息。删掉敏感内容,只留一句话简版再发。");
  }
}

function fmtSlotZh(slot: string): string {
  const d = new Date(slot);
  if (Number.isNaN(d.getTime())) return slot;
  return d.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  });
}

type NodeKind = "创建" | "进度" | "状态" | "节点" | "完成" | "备注";

// 给项目记一个过程节点(工作台式同步事件),并同步进群聊。
async function addNode(
  ctx: Ctx,
  project: { id: number; title: string },
  node: {
    kind: NodeKind; label: string; detail?: string; progress?: number | null;
    // 自动节点(任务卡事件/指令备注处理)已由原动作同步群聊,这里只落
    // 项目时间线,不重复发群聊灰条。
    syncChat?: boolean;
  },
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const label = clip(node.label.trim() || "节点", 120);
  const [row] = await db
    .insert(schema.projectUpdates)
    .values({
      projectId: project.id,
      kind: node.kind,
      label,
      detail: clip((node.detail ?? "").trim(), 500),
      progress: node.progress ?? null,
      note: label,
      ...attribution(ctx),
    })
    .returning({ id: schema.projectUpdates.id });
  await db
    .update(schema.projects)
    .set({ updatedAt: new Date() })
    .where(eq(schema.projects.id, project.id));
  const pct = node.progress !== null && node.progress !== undefined ? ` · ${node.progress}%` : "";
  // 事件触发里程碑才报(v42):普通进度/节点/备注只进项目时间线,
  // 创建/状态/完成与里程碑完成/待验收/卡住/需拍板才同步群聊灰条,
  // 不拿每个节点刷屏。备注另有待处理同步,不在这里重复。
  const milestoneLike = /(里程碑|待验收|已完成|卡住|需.{0,4}拍板)/.test(`${label} ${node.detail ?? ""}`);
  const syncWorthy = node.kind === "创建" || node.kind === "状态" ||
    node.kind === "完成" || milestoneLike;
  if (node.syncChat !== false && syncWorthy) {
    await syncToChat(
      ctx,
      node.kind === "完成" ? "汇报" : "同步",
      `【${clip(project.title, 18)}】${node.kind === "节点" ? "节点" : node.kind}:${label}${pct}`,
    );
  }
  return row?.id ?? 0;
}

// @提及:四个成员固定 key。输入框选人传 mentions,正文里手打 @名字
// 也认,两边合并去重。被@者优先认领回复。
const MENTION_NAMES: Record<string, string[]> = {
  boss: ["主人"],
  lead: ["小助手"],
  peer1: ["小红", "小红"],
  "peer1-muse": ["小红的Muse", "小红的Muse", "小红 的 Muse", "小红的 Muse"],
  peer2: ["小刚", "小刚"],
  "peer2-muse": ["小刚的Muse", "小刚的 Muse"],
  devin: ["Devin"],
};
function parseMentions(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/.test(x))
      : [];
  } catch {
    return [];
  }
}
function mentionsOf(body: string, given?: string[] | null): string[] {
  const found = new Set<string>((given ?? []).filter((k) => /^[a-z0-9][a-z0-9-]{0,40}$/.test(k)));
  if (body.includes("@全体") || body.includes("@所有人")) found.add("all");
  // 长名字先匹配,免得 @小红的Muse 被 @小红 截胡。
  const entries = Object.entries(MENTION_NAMES).sort(
    (a, b) => Math.max(...b[1].map((n) => n.length)) - Math.max(...a[1].map((n) => n.length)),
  );
  for (const [key, names] of entries) {
    if (names.some((n) => body.includes(`@${n}`))) found.add(key);
  }
  if (found.has("peer1-muse")) found.delete("peer1");
  return [...found];
}

// 动态成员 @:注册表里新 Muse 的名字也认,@谁谁优先。
async function mentionsOfDynamic(ctx: Ctx, body: string, given?: string[] | null): Promise<string[]> {
  const found = new Set(mentionsOf(body, given));
  try {
    const rows = await loadMembers(ctx);
    const sorted = [...rows].sort((a, b) => b.name.length - a.name.length);
    for (const m of sorted) {
      if (m.status === "停用" || isRemovedTeamKey(m.key)) continue;
      // @名字 与 @key 都认(新员工 key 如 muse-3 手打也算@到)。
      if (body.includes(`@${m.name}`) || body.includes(`@${m.key}`)) found.add(m.key);
    }
    // @某人的 Muse 时去掉同名真人误命中(@小红的 Muse 不算@小红 本人)。
    for (const k of [...found]) {
      const human = pairedHumanKey(rows, k);
      if (human && human !== k && found.has(human) &&
          !body.includes(`@${rows.find((x) => x.key === human)?.name ?? "\0"} `)) {
        found.delete(human);
      }
    }
  } catch { /* 注册表读不到就用固定四人 */ }
  return [...found];
}

// 认领租约:认领后 90 秒内只有认领者能回这条;超时没回,另一方接手。
// (规格写 30 秒,agent 回合常超 30 秒,会误释放造成双答,放宽到 90。)
const CLAIM_LEASE_MS = 90_000;
function claimerKey(ctx: Ctx): string | null {
  if (attribution(ctx).byDelegate !== "agent") return null;
  if (callerSide(ctx) !== "peer") return "lead";
  return peerIdentity(ctx)?.Muse ?? null;
}
const CLAIM_NAMES: Record<string, string> = { lead: "小助手", "peer1-muse": "小红的 Muse", "peer2-muse": "小刚的 Muse", devin: "Devin" };


// v65 认领路由(Devin 规格,主人实测卡#5 被抢):主人引用
// needBoss 决策消息(【需你决定】/【干完了等你确认】/boss-ask
// 气泡)或关联任务卡的回复是卡片决策回复,不进谁空闲谁抢
// 开放池——预归卡负责人:落库预认领+只给负责人建 required
// 义务+快转只发负责人,其他 Muse claim 被拒并灰条提示,
// 负责人 90 秒未回才升级小助手接手(负责人就是小助手时
// 180 秒后才开放兜底,免得小助手失联整条卡死)。主人在
// 回复里明确 @其他 Muse 或问全体,以 @ 为准不走本路由;
// 开放题仍谁闲谁认领。
const CARD_DECISION_OWNER_WINDOW_MS = 90_000;
type CardDecisionRoute = { ticketId: number; ticketTitle: string; ownerKey: string };
async function cardDecisionRoute(
  ctx: Ctx,
  args: {
    senderKey: string;
    body?: string;
    replyToId?: number | null;
    ticketId?: number | null;
    mentions?: string[];
    memberRows?: MemberRow[];
  },
): Promise<CardDecisionRoute | null> {
  if (args.senderKey !== "boss") return null;
  const mentions = args.mentions ?? [];
  if (mentions.includes("all")) return null;
  if (args.body && isBroadcastReply(args.body, mentions)) return null;
  const db = ctx.db<typeof schema>();
  let quoted: MsgRow | null = null;
  if (args.replyToId) {
    const [row] = await db.select().from(schema.chatMessages)
      .where(eq(schema.chatMessages.id, args.replyToId)).limit(1);
    quoted = row ?? null;
    if (!quoted || quoted.recalled) return null;
  }
  const bossAskId = quoted?.sourceKey?.match(/^boss-ask-(\d+)-/)?.[1];
  const quotedCardId = quoted?.body.match(/(?:任务卡|卡)#(\d+)/)?.[1];
  const ticketId = args.ticketId ??
    (bossAskId ? Number(bossAskId) : quotedCardId ? Number(quotedCardId) : null);
  if (!ticketId) return null;
  const [ticket] = await db.select().from(schema.taskTickets)
    .where(eq(schema.taskTickets.id, ticketId)).limit(1);
  const decisionBubble = !!bossAskId ||
    (!!quoted && /【需你决定】|【干完了等你确认】/.test(quoted.body));
  const linkedNeedBoss = ticket?.needBoss === 1 &&
    (!!args.ticketId || !!quotedCardId);
  if (!decisionBubble && !linkedNeedBoss) return null;
  if (!ticket && !decisionBubble) return null;
  const memberRows = args.memberRows ?? await loadMembers(ctx);
  let ownerKey = canonicalMemberKey(
    ticket?.ownerKey ?? quoted?.senderKey ?? "lead");
  const ownerRow = memberRows.find((m) => m.key === ownerKey);
  if (!ownerRow || ownerRow.kind !== "Muse" || !isActiveClaude(ownerRow)) {
    ownerKey = "lead";
  }
  // 主人明确 @了负责人以外的人:以 @ 为准,照常定向,不预归。
  const named = mentionedClaudeKeys(memberRows, mentions);
  if (named.some((k) => k !== ownerKey)) return null;
  return {
    ticketId,
    ticketTitle: ticket?.title ?? `任务卡#${ticketId}`,
    ownerKey,
  };
}
// 已落库的主人消息是不是卡片决策回复(认领/回复拦截/巡查共用)。
async function cardDecisionRouteOfBossMessage(
  ctx: Ctx,
  msg: Pick<MsgRow, "senderKey" | "byDelegate" | "body" | "replyToId" | "mentions">,
  memberRows?: MemberRow[],
): Promise<CardDecisionRoute | null> {
  if (msg.byDelegate === "agent") return null;
  return cardDecisionRoute(ctx, {
    senderKey: msg.senderKey ?? "",
    body: msg.body,
    replyToId: msg.replyToId,
    mentions: parseMentions(msg.mentions),
    memberRows,
  });
}
function canClaimCardDecision(
  route: CardDecisionRoute, me: string, sourceCreatedAtMs: number, now = Date.now(),
): boolean {
  if (me === route.ownerKey) return true;
  const age = now - sourceCreatedAtMs;
  if (age > CARD_DECISION_OWNER_WINDOW_MS && me === "lead") return true;
  if (route.ownerKey === "lead" && age > CARD_DECISION_OWNER_WINDOW_MS * 2) return true;
  return false;
}

// 防双答:原消息已被另一边 Muse 新鲜认领、且还没有主答时,这一边
// 不许再抢答。已有主答后补充不受限。
async function claimedByOtherFresh(
  ctx: Ctx,
  replyToId: number | null | undefined,
  senderKey?: string | null,
  replyBody?: string,
): Promise<string | null> {
  const me = senderKey ? canonicalMemberKey(senderKey) : claimerKey(ctx);
  if (!me || replyToId === null || replyToId === undefined) return null;
  const db = ctx.db<typeof schema>();
  const [target] = await db
    .select()
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, replyToId))
    .limit(1);
  if (!target) return null;
  // v65 卡片决策回复:非负责人(且未到升级小助手时点)一律不许
  // 抢答,在场短回复也不例外;负责人已实质回复后补充不受限。
  const cardRoute = await cardDecisionRouteOfBossMessage(ctx, target);
  if (cardRoute && !canClaimCardDecision(cardRoute, me, target.createdAt.getTime())) {
    const replies = await db
      .select({ body: schema.chatMessages.body, byDelegate: schema.chatMessages.byDelegate })
      .from(schema.chatMessages)
      .where(and(
        eq(schema.chatMessages.replyToId, replyToId),
        eq(schema.chatMessages.recalled, 0),
      ))
      .limit(20);
    const substantive = replies.some((r) =>
      r.byDelegate === "agent" && !isPlaceholderReply(r.body));
    return substantive ? null : cardRoute.ownerKey;
  }
  // 在场/问好短回复不被单人认领挡(v45):召唤分类就算漏词也各回一句。
  if (replyBody && isPresenceReply(replyBody)) return null;
  // 问好/对全体:一人认领不挡全体,每人各回一句。
  if (target.byDelegate !== "agent" && isBroadcastReply(target.body, parseMentions(target.mentions))) return null;
  // @优先窗口(v43提速缩到8秒):被@的 Muse 8秒内优先认领/回复,其他人只看;
  // 超时未回再开放谁闲谁回。已有回复后补充不受限(下面判)。
  const memberRows = await loadMembers(ctx);
  const mentionedClaudes = mentionedClaudeKeys(memberRows, parseMentions(target.mentions))
    .filter((k) => {
      const m = memberRows.find((x) => x.key === k);
      return m ? isActiveClaude(m) : true;
    });
  if (mentionedClaudes.length > 0 && !mentionedClaudes.includes(me) &&
      Date.now() - target.createdAt.getTime() < 8_000) {
    const [anyReply] = await db
      .select({ id: schema.chatMessages.id })
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.replyToId, replyToId))
      .limit(1);
    if (!anyReply) return mentionedClaudes[0] ?? null;
  }
  if (!target.claimedBy || target.claimedBy === me) return null;
  if (target.claimedAt === null || Date.now() - target.claimedAt > CLAIM_LEASE_MS) return null;
  const [existingReply] = await db
    .select({ id: schema.chatMessages.id })
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.replyToId, replyToId))
    .limit(1);
  return existingReply ? null : target.claimedBy;
}

// 自动沉淀:决策类消息自动进集体记忆(按来源消息去重),失败不拖垮发言。
async function sedimentMemory(
  ctx: Ctx,
  sourceMessageId: number,
  kind: "决策" | "共识" | "偏好" | "待办",
  text: string,
) {
  try {
    const db = ctx.db<typeof schema>();
    const [existing] = await db
      .select({ id: schema.memories.id })
      .from(schema.memories)
      .where(eq(schema.memories.sourceMessageId, sourceMessageId))
      .limit(1);
    if (existing) return;
    // 决策沉淀只认主人本人消息:peer/Muse 标「决策」一律降为
    // 未置顶共识并按来源归属,不许伪造置顶规矩进集体记忆。
    let effectiveKind = kind;
    if (kind === "决策") {
      const [src] = await db.select().from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, sourceMessageId)).limit(1);
      const fromBoss = !!src && src.origin === "chat" && src.byDelegate !== "agent" &&
        (src.senderKey === "boss" || (!src.senderKey && src.byOwner === 1));
      if (!fromBoss) effectiveKind = "共识";
    }
    await db.insert(schema.memories).values({
      kind: effectiveKind,
      title: clip(text, 60),
      body: text,
      pinned: effectiveKind === "决策" ? 1 : 0,
      sourceMessageId,
      ...attribution(ctx),
    });
  } catch {
    // 沉淀失败不回滚原消息。
  }
}

// 防答非所问硬拦:真人刚发的消息还没被引用回复时,Muse 不许先发
// 不带引用的工作同步/机制话术刷屏——「你们好」下面一排预案同步
// 就是这么来的。先对题回完,别的再说。窗口 10 分钟,过期不拦。
async function unrepliedHuman(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.chatMessages)
    .orderBy(desc(schema.chatMessages.id))
    .limit(80);
  const replied = new Set(rows.map((r) => r.replyToId).filter((x) => x !== null));
  const side = callerSide(ctx);
  return rows.find((r) => {
    if (
      r.origin !== "chat" ||
      r.byDelegate === "agent" ||
      r.recalled ||
      replied.has(r.id) ||
      Date.now() - r.createdAt.getTime() >= 10 * 60_000
    ) {
      return false;
    }
    // 只 @对方的消息等对方回,不堵这一边 Muse 的其他发言
    // (否则 @小红 的一条没回,小助手什么都发不了,群聊更慢更乱)。
    const mentions = parseMentions(r.mentions);
    // 只@对方边 Muse 的不堵小助手,只@小助手的不堵对方(v47 动态,
    // 新员工被单独@时同样不堵别人发言)。
    const targets = parseForwardTargets(r.forwardTargetKeys);
    const peerOnly = targets !== null
      ? targets.length > 0 && !mentions.includes("lead") && !mentions.includes("all")
      : mentions.some((k) => !["boss", "lead", "all"].includes(k)) && !mentions.includes("lead");
    const weiOnly = mentions.includes("lead") &&
      !mentions.some((k) => !["boss", "lead", "all"].includes(k));
    if (peerOnly && side === "owner") return false;
    if (weiOnly && side === "peer") return false;
    return true;
  });
}

// 问好必须回问好:原话是纯问好时,回复里没有问好词就拦下重写,
// 不许拿「预案已回/规格验收」之类的工作汇报答「你们好」。
async function assertGreetingReply(ctx: Ctx, replyToId: number | null | undefined, body: string, senderKey?: string | null) {
  if (!replyToId) return;
  const db = ctx.db<typeof schema>();
  const [target] = await db
    .select()
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, replyToId))
    .limit(1);
  if (!target || target.byDelegate === "agent") return;
  const stripped = target.body.replace(/[^\p{L}]/gu, "");
  const isGreeting =
    /^(你们好|你好|您好|大家好|早上好|上午好|下午好|晚上好|哈喽|hi|hello|hey|在吗|在么)+$/i.test(stripped) ||
    isSummonAll(target.body);
  if (!isGreeting) return;
  // 插话补句(v56):我已回过这句问好,第二三句接话不用再带问好词。
  if (senderKey && (await myTopicReplyCount(ctx, replyToId, canonicalMemberKey(senderKey))) > 0) return;
  const greetsBack =
    /(你们好|你好|您好|大家好|早上好|上午好|下午好|晚上好|哈喽|hello|\bhi\b|\bhey\b|我们在|我在|在的|来了|报到|主人好|小红好)/i.test(body);
  if (!greetsBack) {
    throw new Error(
      `答非所问被拦:原话是问好「${target.body}」,先回问好(如「主人好,我在😀」),工作汇报等回完问好再发。`,
    );
  }
}

async function assertReplyTarget(ctx: Ctx, replyToId: number | null | undefined) {
  if (replyToId === null || replyToId === undefined) return;
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select({ id: schema.chatMessages.id })
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, replyToId))
    .limit(1);
  if (!row) throw new Error("要回复的那条消息不存在了,刷新后再回。");
}

// 秒回(v23 修「还是回得好慢」+「回了一大串」):问好/社交/指令/投诉
// 不等模型,落库即模板秒回(引用原话核心,不是空确认),实质跟进交
// 后台 agent 带引用报结果。闲聊提问才走模型,且只等 3.5 秒,超时先
// 秒回确认、答案由 agent 补。首回统一带 sourceKey=first-reply-<id>
// 唯一键:同一真人消息只回一条首回,兜底/模型/agent 谁先到谁算,
// 后到的插入撞唯一键被吞,不再一串重复问好。
type FirstReplyClass = "greeting" | "social" | "task" | "chat";

function classifyFirstReply(body: string, interrupt: boolean): FirstReplyClass {
  const stripped = body.replace(/@\S+/g, "").replace(/[^\p{L}]/gu, "");
  if (
    /^(你们好呀?|你好呀?|您好|大家好|早上好|上午好|下午好|晚上好|早安|午安|晚安|哈喽|hi|hello|hey|在吗|在么|在不在)+$/i.test(stripped) ||
    isSummonAll(body)
  ) {
    return "greeting";
  }
  if (
    /^(谢谢|感谢|辛苦了|好的?|收到|嗯+|哦+|哈哈+|可以|行|ok|没事|不用了|好嘞|明白|知道了|谢谢大家|感谢大家|辛苦了各位|辛苦大家了|收到谢谢|好的谢谢)+$/i.test(stripped) ||
    !/[\p{L}\p{N}]/u.test(body)
  ) {
    return "social";
  }
  if (
    interrupt ||
    body.length > 80 ||
    /(帮我|帮忙|麻烦|请你|做一下|改一下|修一下|查一下|找一下|优化|落实|解决|检查|调研|落地|处理|安排|推进|跟进|升级|全面|全量|为什么|怎么回事|没回|还没回|好慢|太慢|不对|错了|有问题|对不上|答非所问|刷屏|解释一下|告诉我|给我|我要|需要你|能不能帮|可以帮|看看这|看一下)/.test(body)
  ) {
    return "task";
  }
  return "chat";
}

// 问好/对全体的话:每个 Muse 各回一句,不走一人认领(id58「你们好」
// 小助手预认领+秒回后,对方已读却被认领/防重复挡住没回,就是这么来的)。
// 只 @单个 Muse 的不算对全体;复数指称带任务词 v53 起也问全体各回(见下)。
// 召唤全体(v45,id168「都来一下」漏判教训):这类话是喊所有人到场,
// 每人各回一句,不是任务、不许单人认领。词表覆盖口语召唤:
// 都来/都出来/集合/报数/报到/点名/都在吗/人呢/露个面/冒个泡/
// 每人回一句/一人一句/各回一句。带实质任务的召唤词本身不算纯召唤,
// 但含复数指称(大家/你们)时由 isBroadcastReply v53 判问全体各回。
function isSummonAll(body: string): boolean {
  const stripped = body.replace(/@\S+/g, "").replace(/[^\p{L}]/gu, "");
  if (/^(都来一下|都来一哈|都来|来一下|都出来一下|都出来|出来一下|集合了|集合|报数|报到|点名|都在吗|都在么|都在不|大家都在吗|你们都在吗|在吗|在么|在不在|人呢|都人呢|露个面|露个脸|冒个泡|都冒个泡|出来冒泡|都回个话|回个话|吱一声|都吱一声|人齐了吗|全员到齐了吗|到齐了吗|挨个说一句|挨个报到|一个个报到|一个个说一句)+$/i.test(stripped)) {
    return true;
  }
  if (/(每人|一人|各自|分别).{0,6}(回|说|报|来)|各回一句|一人一句|每人一句/.test(body)) return true;
  const taskLike = /(查一下|看一下|做一下|改一下|修一下|处理|落实|解决|优化|调研|检查|安排|推进|跟进|帮我|帮忙)/.test(body);
  if (taskLike) return false;
  return /(都来|都出来|大家来|全体.{0,6}(来|集合|报数|报到|在吗|回)|集合|报数|报到|点名|都在吗|都在么|都在不|都回一下|都回个话|都说一句|露个面|露个脸|冒个泡|吱一声|人齐了吗|到齐了吗|挨个(说|报|回)|一个个(说|报|回))/.test(body);
}
// 复数指称(v53修id241「检查一下你们的回复速度」漏判):主人用
// 你们/大家/所有人/全体/各自/都来等复数词喊话,默认问全体各回、
// 禁止单人认领——哪怕带任务词(检查/查一下)也不许被任务类吞掉
// 变成一人认领(id241 就是 claimedBy=peer1-muse 后 lead/peer2 没回)。
// 「你们」必须先于单数「你」匹配;单数「你去查一下/你在干什么/
// 你过来一下」不触发。例外只认明确单人:@单个 Muse、点名单个
// Muse 派活、单数派活句式;含复数词但明确@单人时以@为准定向。
const PLURAL_ADDRESS_RE =
  /(你们|大家|所有人|全体|各位|各自|每人|都来|都过来|都出来|过来一下|在干什么|在干啥|干什么呢|干啥呢|都在干|下午好|早上好|上午好|晚上好)/;
const STRONG_PLURAL_RE = /(大家|所有人|全体|各位|各自|每人|都来|都过来|都出来)/;
// 点名单个 Muse 派活(无@):名字作呼语开头/让叫请派+名字/名字+去来+动词。
// 只出现一个 Muse 的名字才算定向;两个名字同现仍是问全体。
const CLAUDE_NAME_RES: [string, RegExp][] = [
  ["lead", /小助手/],
  ["peer1-muse", /小红(?:\s*Meng)?(?:\s*的\s*Muse)?/i],
  ["peer2-muse", /小刚(?:\s*Casey)?(?:\s*的\s*Muse)?/i],
  ["devin", /Devin/i],
];
function singleNamedDispatch(body: string): boolean {
  const present = CLAUDE_NAME_RES.filter(([, re]) => re.test(body));
  if (present.length !== 1) return false;
  const name = "(?:小助手|小红(?:\\s*Meng)?(?:\\s*的\\s*Muse)?|小刚(?:\\s*Casey)?(?:\\s*的\\s*Muse)?|Devin)";
  return new RegExp(
    `^\\s*@?${name}\\s*[，,、：:\\s]?\\s*(你|去|来|查|看|做|检查|处理|汇报|说|回|下午好|早上好|上午好|晚上好|在吗|在干|帮忙|帮我)`,
    "i",
  ).test(body) ||
    new RegExp(`(让|叫|请|派)\\s*@?${name}\\s*(去|来|查|看|做|检查|处理|汇报|说|回|帮忙|帮)`, "i").test(body) ||
    new RegExp(`${name}\\s*(去|来)(查|看|做|检查|处理|汇报)`, "i").test(body);
}
// 单数派活句式:句首「你去/你来/你过来/你在干什么」对象单数明确,
// 后文带「你们的」作宾语也不扩散全体;但同句有大家/所有人/都来
// 等强复数词仍问全体。
function singularDispatch(body: string): boolean {
  if (STRONG_PLURAL_RE.test(body)) return false;
  return /^\s*你(去|来|过来|先|把|给|帮|查|看|做|检查|处理|在干什么|在干啥|干什么|干啥)/.test(body);
}
function isBroadcastReply(body: string, mentions: string[]): boolean {
  const namedAll = mentions.filter((k) => k !== "all");
  // 只@一个人时复数词/召唤词也不扩散全体(v48:「在吗 @小助手」
  // 只转小助手;v53:含复数词但明确@单人以@为准定向,不广播)。
  if (namedAll.length > 0) {
    const namedClaudes0 = new Set(namedAll.map((k) => KNOWN_HUMAN_CLAUDE_PAIRS[k] ?? k));
    if (namedClaudes0.size === 1 && !mentions.includes("all")) return false;
  }
  // @全体就是问全体(v53 起带任务词也各回一句汇报,不再一人认领办)。
  if (mentions.includes("all")) return true;
  // 纯社交应答(谢谢大家/辛苦了各位)不唤醒全体(v48)。
  if (classifyFirstReply(body, false) === "social") return false;
  // 例外:点名单个 Muse 派活、单数派活句式,仍走认领/定向。
  if (singleNamedDispatch(body)) return false;
  if (singularDispatch(body)) return false;
  // 复数指称默认问全体:不看任务/闲聊分类,检查/查一下也各回。
  if (PLURAL_ADDRESS_RE.test(body)) return true;
  if (isSummonAll(body)) return true;
  const cls = classifyFirstReply(body, false);
  if (cls === "greeting") return true;
  return false;
}
// 在场/问好式短回复:这类回复按人去重,别人回过不挡我(v45 防误拦兜底,
// 就算原话分类再漏词,各回一句在的也不会被拿别人的回复拦下)。
function isPresenceReply(body: string): boolean {
  // 只认纯在场短句(v47 收窄):「我在查X」是实质回复,不许借在场
  // 豁免绕过认领/去重造成双答。
  const t = normalizeChatText(body);
  return t.length <= 16 &&
    /^(主人好|大家好|你们好|你好|您好|早上好|晚上好|我在|在的|在呢|来了|来啦|报到|到啦|收到啦|我们在|在|到)+$/.test(t);
}

// ---- Devin 虚拟成员身份(v63 主人两次纠正)----
// Devin(memberKey=devin)本人不在群里、无正式通道连接,由小助手
// 转述。只@Devin 的消息主答身份只能是 Devin;问全体必回名单含
// Devin,小助手同一回合顺手以 Devin 身份补一句,不等轮询桥。
// 可选虚拟成员示例：外部工具以虚拟成员身份代述的通道，默认停用、不建必回义务。
// 不需要可整段删除相关逻辑；保留时把 key 改成你自己的外部工具名。
const VIRTUAL_MEMBER_KEY = "devin";
const VIRTUAL_RELAY_KEY = "lead";
// 只@Devin:mentions 里被喊到的 Muse 只有 Devin(@主人真人不算
// 主答竞争者);或没@但点名 Devin 派活/问话且没点其他 Muse。
// @全体/问全体不是只@Devin,走 broadcast 各回+Devin 补句。
function isDevinOnlyAsk(body: string, mentions: string[]): boolean {
  // v83:Devin 已剔除团队,@Devin/点名 Devin 不再是只@Devin 主答,
  // 由小助手自己回(遇到问题跟它网页聊);不再触发代述/义务。
  void body; void mentions;
  return false;
}
function devinOnlyInstruction(id: number): string {
  return `【Devin已剔除·v83】Devin不在团队里:你以小助手自己身份 postChatMessage(memberKey=lead,replyToId=${id}) 回,遇到问题跟Devin网页聊后自己汇报;禁止以memberKey=devin发言。`;
}
function devinBroadcastInstruction(_id: number): string {
  return "";
}
// 身份拦截(v63):小助手用自己名字回复只@Devin 的消息,落库前
// 拦截不落库,折叠灰条提示改用 devin 身份;Devin 实质回复后灰条
// 消解(见 greyResolvedNow/loadChat)。全通道共用:postChatMessage/
// syncFormalMessage/editChatMessage 都调,不许换通道绕过。
async function assertNotWeiReplyingDevinOnly(
  ctx: Ctx,
  senderKey: string,
  replyToId: number | null | undefined,
) {
  if (senderKey !== VIRTUAL_RELAY_KEY || !replyToId) return;
  const db = ctx.db<typeof schema>();
  const [target] = await db.select().from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, replyToId)).limit(1);
  if (!target || target.recalled) return;
  if (!isDevinOnlyAsk(target.body, parseMentions(target.mentions))) return;
  await upsertGreyStatus(ctx, VIRTUAL_RELAY_KEY, replyToId, "身份拦截",
    `拦截:消息#${replyToId}只@Devin,小助手用自己名字(lead)回复不落库;改用 postChatMessage(memberKey=devin,replyToId=${replyToId}) 以 Devin 身份回并标注小助手转述`);
  throw new Error(
    `身份拦截(v63):这条只@Devin,只能以 Devin 身份回。改用 postChatMessage(memberKey=devin,replyToId=${replyToId}) 并标注小助手转述;用 memberKey=lead 回不落库。`,
  );
}


// ---- 回复义务 + 代述身份 + outbox(v64 Devin 第二轮方案)----
// 谁必须回以 reply_obligations 为准:源消息落库同批插入(唯一键
// 防重复建),发布先查义务防重复发,published 必须对应真实群聊
// 消息;lease+fence 防旧执行者迟到回写覆盖新状态。
const OBLIGATION_SPACE_ID = "muse-team-space";
// v81 修去重挂死(id673:义务被一路抢占未发布,另一路被拦死,
// 小红 已读未回):认领租约短时限——问好类12秒、其余15秒,超时
// 未发布自动释放,另一路接手;fence 防旧路迟到双发,确定性
// 事务号继续防重复。发布路撞上未到期租约时服务端等到到期
// 再 CAS 接手(见 claimObligationForPublish waitMs),不再把
// 本人回复当重复放弃。
const OBLIGATION_LEASE_MS = 15_000;
const OBLIGATION_GREETING_LEASE_MS = 12_000;
function obligationLeaseMs(sourceBody: string): number {
  return classifyFirstReply(sourceBody, false) === "greeting" ||
    isSummonAll(sourceBody)
    ? OBLIGATION_GREETING_LEASE_MS
    : OBLIGATION_LEASE_MS;
}
// 过期租约自动释放:leased 且 leaseUntil 已过、未发布的义务
// 回到 sent 可接手状态。页面长轮询与看门狗都顺手扫,不靠单路。
async function releaseExpiredObligationLeases(ctx: Ctx): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    await db.update(schema.replyObligations).set({
      state: "sent", leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
    }).where(and(
      eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID),
      eq(schema.replyObligations.state, "leased"),
      isNull(schema.replyObligations.replyMessageId),
      lte(schema.replyObligations.leaseUntil, Date.now()),
    ));
  } catch { /* 释放失败下轮再扫,claim CAS 本身也认过期租约 */ }
}
const OBLIGATION_MAX_ATTEMPTS = 6;
type ObligationRow = typeof schema.replyObligations.$inferSelect;
function obligationTargets(
  body: string, mentions: string[], members: MemberRow[],
  allowPrimary = true,
): { memberKey: string; kind: "required" | "primary" }[] {
  // 名单闭环(v64):候选集=在职未禁言 kind=Muse,绝不含
  // peer1/peer2 真人;不用 byMuse 筛(真人行也 true)。
  const active = members
    .filter((m) => isActiveClaude(m) && m.muted !== 1)
    .map((m) => m.key);
  if (isBroadcastReply(body, mentions)) {
    // 问全体按成员快照逐人 required(v83:只在职三 Muse,不含 Devin)。
    return [...new Set(active)].map((memberKey) => ({ memberKey, kind: "required" as const }));
  }
  const named = mentionedClaudeKeys(members, mentions)
    .filter((k) => active.includes(k));
  if (named.length > 0) {
    return [...new Set(named)].map((memberKey) => ({ memberKey, kind: "required" as const }));
  }
  if (forwardTierOf(body, mentions, false) === "P2" || !allowPrimary) return [];
  // 开放题:一个 primary 槽,谁先 CAS 抢到谁主答,不全员必回。
  return [{ memberKey: "any", kind: "primary" }];
}
// 只读已有义务:存量消息不补建义务、不重发(v64 防旧消息被当
// 新召唤);义务只在源消息新落库时由 ensureReplyObligations 建,
// 问全体按发送时成员快照,后加入成员不补旧义务。
async function loadReplyObligations(
  ctx: Ctx, sourceMessageId: number,
): Promise<ObligationRow[]> {
  const db = ctx.db<typeof schema>();
  return db.select().from(schema.replyObligations)
    .where(and(
      eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID),
      eq(schema.replyObligations.sourceMessageId, sourceMessageId),
    )).orderBy(schema.replyObligations.id);
}
async function ensureReplyObligations(
  ctx: Ctx, sourceMessageId: number, body: string, mentions: string[],
  members?: MemberRow[], allowPrimary = true, excludeKey?: string,
  forcedTargets?: { memberKey: string; kind: "required" | "primary" }[],
): Promise<ObligationRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = members ?? await loadMembers(ctx);
  // v65 卡片决策回复:义务只建给卡负责人 required,不建
  // primary 开放槽,谁空闲谁抢的口子从义务层就堵死。
  // v66 热路径:各席义务与源消息同批提交(batch 一次落库),
  // 提交成功立刻唤醒,不逐席 await、不等看门狗。
  const targets = (forcedTargets ?? obligationTargets(body, mentions, rows, allowPrimary))
    .filter((t) => t.memberKey !== excludeKey && !isRemovedTeamKey(t.memberKey));
  const inserts = targets.map((t) => db.insert(schema.replyObligations).values({
    spaceId: OBLIGATION_SPACE_ID, sourceMessageId,
    memberKey: t.memberKey, kind: t.kind, state: "pending" as const,
    policyVersion: GROUPCHAT_RULE_VERSION,
  }).onConflictDoNothing());
  const [firstInsert, ...restInserts] = inserts;
  if (firstInsert) await db.batch([firstInsert, ...restInserts]);
  return db.select().from(schema.replyObligations)
    .where(and(
      eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID),
      eq(schema.replyObligations.sourceMessageId, sourceMessageId),
    )).orderBy(schema.replyObligations.id);
}
// v66 派发认领:唤醒被接受即以 obligation_id 为幂等键认领
// 派发——记 wake_at/request_started_at(请求已发出),绝不写
// formal_accepted_at(已接收只认回标回执,异步更新)。只填
// 首次时刻,重试不覆盖时间线起点;state pending→sent 只表
// 已派发,不表已送达/已回复。发布认领 lease/fence 不受影响。
async function claimObligationDispatch(
  ctx: Ctx, sourceMessageId: number, memberKeys: string[],
): Promise<void> {
  const keys = [...new Set(memberKeys)];
  if (keys.length === 0) return;
  try {
    const db = ctx.db<typeof schema>();
    const now = Date.now();
    await db.update(schema.replyObligations).set({
      wakeAt: sql`coalesce(${schema.replyObligations.wakeAt}, ${now})`,
      requestStartedAt: sql`coalesce(${schema.replyObligations.requestStartedAt}, ${now})`,
      state: sql`case when ${schema.replyObligations.state} = 'pending' then 'sent' else ${schema.replyObligations.state} end`,
      updatedAt: new Date(),
    }).where(and(
      eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID),
      eq(schema.replyObligations.sourceMessageId, sourceMessageId),
      inArray(schema.replyObligations.memberKey, keys),
      ne(schema.replyObligations.state, "published"),
      ne(schema.replyObligations.state, "cancelled_policy_change"),
    ));
  } catch { /* 时间线落账失败不拖垮快转本身 */ }
}
// 发布前集中校验(所有发布路径共用):Devin 代述仅 lead 已认证
// 身份(owner 边 agent/系统)且针对待回复 devin 义务;其他 Muse
// 不得代填 Devin。返回服务端写入的显式身份字段,不信任客户端。
async function assertPublishIdentity(
  ctx: Ctx, speakerKey: string, replyToId: number | null | undefined,
): Promise<{ speakerMemberKey: string; authActorKey: string; delegationKind: string | null; sourceMessageId: number | null }> {
  if (speakerKey !== VIRTUAL_MEMBER_KEY) {
    return { speakerMemberKey: speakerKey, authActorKey: speakerKey, delegationKind: null, sourceMessageId: replyToId ?? null };
  }
  // v83:Devin 已剔除,禁止再以 Devin 身份发言/代述;历史气泡保留。
  throw new Error("Devin已剔除团队,不能再以Devin身份发言;遇到问题小助手跟它网页聊,群里由小助手自己汇报。");
}
// v80 本质去重(借鉴 Matrix txnId 幂等发送 + transactional
// outbox/inbox 幂等键):根源是多条送达路(落库快转/看门狗/
// 巡查/正式同步)各自触发同一 Muse 回复,每条路都以为没回。
// 义务表是唯一真相:回复生成/发布前先原子认领义务(CAS
// lease+fence),没抢到的路直接放弃不生成、不发布;发布校验
// 义务仍归自己且未发布(markObligationPublished 带 fence)。
// 事务号由义务 id+发言者确定性生成,所有路共用同一 txnId,
// 落 clientMsgId/sourceKey,唯一索引(sender,client_msg_id)/
// (obligation_id)/(dedupe_key)就是去重存储,重试返回原事件
// 不新建。插话补句是新逻辑消息,不占已发布义务,给新事务号
// (调用方自己的 clientMsgId),不受影响。
function obligationTxnId(obligationId: number, speakerKey: string): string {
  return `txn-obligation-${obligationId}-${speakerKey}`;
}
async function releaseObligationClaim(
  ctx: Ctx, obligationId: number, fence: number,
): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    await db.update(schema.replyObligations).set({
      state: "sent", leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
    }).where(and(
      eq(schema.replyObligations.id, obligationId),
      eq(schema.replyObligations.fence, fence),
      ne(schema.replyObligations.state, "published"),
    ));
  } catch { /* 释放失败等租约过期,看门狗接手 */ }
}
// 发布认领义务:CAS 抢 lease(fence+1),已 published 返回已有
// 回复消息 id 防重复发;primary 槽抢到后 member_key 落实抢占者。
// blocked=true 表示义务已被另一条路认领生成中/已由他人发布:
// 本次直接放弃,绝不绕过义务普通发布(旧版放行就是双落根源)。
async function claimObligationForPublish(
  ctx: Ctx, sourceMessageId: number, speakerKey: string,
  opts?: { waitMs?: number },
): Promise<{ obligation: ObligationRow; fence: number; alreadyReplyId: number | null; blocked?: boolean } | null> {
  const db = ctx.db<typeof schema>();
  const [source] = await db.select().from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, sourceMessageId)).limit(1);
  if (!source) return null;
  const leaseMs = obligationLeaseMs(source.body);
  // v81 发布路等待接手:撞上未到期租约不直接放弃——等租约
  // 到期(问好12秒/其余15秒)再 CAS 抢,抢到 fence+1,旧路
  // 迟到发布被 fence+事务号双拦,只落一条。生成路(fastFirst
  // Reply/模板秒回)不传 waitMs,撞上立刻放弃不堵真人发消息。
  const waitDeadline = Date.now() + Math.min(opts?.waitMs ?? 0, 16_000);
  for (;;) {
    const obligations = await loadReplyObligations(ctx, sourceMessageId);
    const target = obligations.find((o) => o.memberKey === speakerKey && o.kind === "required")
      ?? obligations.find((o) => o.kind === "primary");
    if (!target) return null;
    // 发布前查终态:政策变更取消的义务不发布、不复活。
    if (target.state === "cancelled_policy_change") return null;
    if (target.state === "published" && target.replyMessageId) {
      // 同一义务只发一次:重试/人工补发先查此键,已发直接返回原事件。
      if (target.kind === "required" || target.memberKey === speakerKey) {
        return { obligation: target, fence: target.fence, alreadyReplyId: target.replyMessageId };
      }
      return { obligation: target, fence: target.fence, alreadyReplyId: target.replyMessageId, blocked: true };
    }
    const now = Date.now();
    const leaseOwner = `publish-${speakerKey}-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const updated = await db.update(schema.replyObligations).set({
      state: "leased", leaseOwner, leaseUntil: now + leaseMs,
      // v66:回复入站时刻(发布认领),与发布时刻分开记时间线。
      replyInboundAt: sql`coalesce(${schema.replyObligations.replyInboundAt}, ${now})`,
      fence: sql`${schema.replyObligations.fence} + 1`,
      attempt: sql`${schema.replyObligations.attempt} + 1`,
      memberKey: target.kind === "primary" ? speakerKey : target.memberKey,
      updatedAt: new Date(),
    }).where(and(
      eq(schema.replyObligations.id, target.id),
      ne(schema.replyObligations.state, "published"),
      or(
        isNull(schema.replyObligations.leaseUntil),
        lte(schema.replyObligations.leaseUntil, now),
        eq(schema.replyObligations.leaseOwner, leaseOwner),
      ),
    )).returning();
    const row = updated[0];
    if (row) return { obligation: row, fence: row.fence, alreadyReplyId: null };
    // 租约被另一条路占着:先看它是否已发布(发布了返回原事件),
    // 没发布且还在等待窗内就睡到租约到期再抢——抢占路挂死
    // (生成失败/没落库)时本路自动接手,不再已读未回挂着。
    // 插话补句走已发布义务之后的新逻辑消息,不进这里。
    const [fresh] = await db.select().from(schema.replyObligations)
      .where(eq(schema.replyObligations.id, target.id)).limit(1);
    if (fresh?.state === "published" && fresh.replyMessageId &&
        (fresh.kind === "required" || fresh.memberKey === speakerKey)) {
      return { obligation: fresh, fence: fresh.fence, alreadyReplyId: fresh.replyMessageId };
    }
    const leaseUntil = fresh?.leaseUntil ?? null;
    if (fresh && leaseUntil !== null && Date.now() < waitDeadline) {
      const sleepMs = Math.max(50, Math.min(leaseUntil - Date.now() + 60, waitDeadline - Date.now(), 1_000));
      await new Promise((r) => setTimeout(r, sleepMs));
      continue;
    }
    return fresh
      ? { obligation: fresh, fence: fresh.fence, alreadyReplyId: fresh.replyMessageId, blocked: true }
      : null;
  }
}
// 发布落库后回写 published:带 fence 校验,旧 fence 回写拒绝;
// 与消息插入 obligation_id 唯一索引一起保证只发一次。
async function markObligationPublished(
  ctx: Ctx, obligationId: number, fence: number, replyMessageId: number,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const updated = await db.update(schema.replyObligations).set({
    state: "published", replyMessageId,
    formalReplyReceivedAt: Date.now(),
    leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
  }).where(and(
    eq(schema.replyObligations.id, obligationId),
    eq(schema.replyObligations.fence, fence),
    ne(schema.replyObligations.state, "published"),
  )).returning({ id: schema.replyObligations.id });
  return updated.length > 0;
}
// v82 修 小红 重复第二条(id679「晚上好」问全体,小红 第一回
// id684 绑义务36,第二回 id685 内容近同问好、obligationId 为空
// 从正式通道同步路落库):根源是两条发布路(postChatMessage/
// syncFormalMessage)见本人已有实质回复就跳过义务认领、按插话
// 放行,而问好重复判定太窄(限长32字+开头锚定+带进展词就
// 豁免),换个说法/长一点的第二条问好就无绑定落库。修本质:
// 两条路汇合到同一回复门——回复真人消息先按 replyToId+发言者
// 查义务,义务已发布且本条是问好重复/近重复/无新信息短句的,
// 直接返回原消息不新建;无义务的也按源消息+发言者确定性事务号
// 幂等(txn-source-源-发言者,两路共用同一号,唯一索引兜底);
// 无引用问好同步按最近真人问好源+发言者幂等。插话保留:带新
// 信息(新进展/补充/纠正,信息词不在已发内容里)的第二三句是
// 新逻辑消息,给新事务号(txn-interject-源-发言者-内容哈希,
// 同文重发仍幂等)照常发,不占已发布义务。
const GREETING_OPENING_RE =
  /^(主人|各位|大家|你们)?(晚上好|早上好|上午好|下午好|大家好|你们好|你好|您好|哈喽|哈啰|hello|hi|hey|我在|我来了|在的|在呢|来了|来啦|报到|到啦|到了|收到啦|收到)/i;
const NEW_INFO_KEYWORDS = [
  "正在", "已经", "刚修好", "刚查到", "刚完成", "刚交付", "完成",
  "进展", "下一步", "卡点", "卡住", "需要", "修好", "查到", "做到",
  "交付", "验收", "周会", "会议", "任务", "项目", "版本", "补充",
  "纠正", "另外", "还有", "结果", "数据", "分钟", "待验收",
  "待确认", "决定", "选项",
];
function isGreetingLikeReply(body: string): boolean {
  if (isPresenceReply(body)) return true;
  const t = normalizeChatText(body);
  return t.length <= 80 && GREETING_OPENING_RE.test(t);
}
// 本条带不带已发内容里没有的新信息:信息词/数字/版本号只要有
// 一个是已发几句里没出现过的,就算插话补新信息,不是重复问好。
function hasNewInfoBeyond(body: string, priorBodies: string[]): boolean {
  const prior = priorBodies.join("\n");
  if (NEW_INFO_KEYWORDS.some((k) => body.includes(k) && !prior.includes(k))) {
    return true;
  }
  const nums = body.match(/\d+(?:\.\d+)?%?/g) ?? [];
  return nums.some((n) => !prior.includes(n));
}
function nearIdenticalReply(body: string, priorBody: string): boolean {
  const nb = normalizeChatText(body);
  const ne = normalizeChatText(priorBody);
  return nb === ne ||
    (nb.length >= 12 && ne.length >= 12 && (nb.includes(ne) || ne.includes(nb))) ||
    (nb.length >= 16 && ne.slice(0, 16) === nb.slice(0, 16));
}
async function mySubstantiveRepliesTo(
  ctx: Ctx, replyToId: number, senderKey: string,
): Promise<MsgRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.chatMessages)
    .where(and(
      eq(schema.chatMessages.replyToId, replyToId),
      eq(schema.chatMessages.byDelegate, "agent"),
      eq(schema.chatMessages.recalled, 0),
    )).orderBy(schema.chatMessages.id).limit(30);
  // senderKeyOfRow 兜底存量 sender_key 为空的秒回行,不漏判已回。
  return rows.filter((r) =>
    senderKeyOfRow(r) === senderKey && !isPlaceholderReply(r.body));
}
// 回复门第一段(预算合并之前,两路共用):义务已发布/本人已实质
// 回过同一源消息时,问好重复、近重复、问好源下的无新信息短句
// 一律判重复,返回原消息 id 不新建;带新信息的插话返回 null
// 放行。无 replyToId 的问好同步:最近 15 分钟真人问好/问全体
// 本人已回过且本条无新信息,按源+发言者幂等返回已回那条。
async function publishedReplyDedupe(
  ctx: Ctx,
  replyToId: number | null | undefined,
  senderKey: string,
  body: string,
  kind: string,
): Promise<number | null> {
  if (isPlaceholderReply(body) || isUrgentChatEvent(kind, body)) return null;
  const db = ctx.db<typeof schema>();
  if (!replyToId) {
    if (!isGreetingLikeReply(body) || hasNewInfoBeyond(body, [])) return null;
    const recentHuman = await db.select().from(schema.chatMessages)
      .where(and(
        // 真人行 by_delegate 为空,SQL 里 null != 'agent' 不成立。
        or(
          isNull(schema.chatMessages.byDelegate),
          ne(schema.chatMessages.byDelegate, "agent"),
        ),
        eq(schema.chatMessages.recalled, 0),
      )).orderBy(desc(schema.chatMessages.id)).limit(10);
    const source = recentHuman.find((r) =>
      Date.now() - r.createdAt.getTime() < 15 * 60_000 &&
      (isBroadcastReply(r.body, parseMentions(r.mentions)) ||
        classifyFirstReply(r.body, false) === "greeting"));
    if (!source) return null;
    const mine = await mySubstantiveRepliesTo(ctx, source.id, senderKey);
    return mine[0]?.id ?? null;
  }
  const [source] = await db.select().from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, replyToId)).limit(1);
  if (!source) return null;
  const mine = await mySubstantiveRepliesTo(ctx, replyToId, senderKey);
  const first = mine[0];
  if (!first) return null;
  const priorBodies = mine.map((r) => r.body);
  const twin = mine.find((r) => nearIdenticalReply(body, r.body));
  if (twin) return twin.id;
  if (isGreetingLikeReply(body) && !hasNewInfoBeyond(body, priorBodies)) {
    return first.id;
  }
  const greetingSource = source.byDelegate !== "agent" &&
    (isBroadcastReply(source.body, parseMentions(source.mentions)) ||
      classifyFirstReply(source.body, false) === "greeting");
  if (greetingSource && normalizeChatText(body).length <= 40 &&
      !hasNewInfoBeyond(body, priorBodies)) {
    return first.id;
  }
  return null;
}
type ReplyGate =
  | { type: "deduped"; existingId: number; blocked: boolean }
  | { type: "blocked"; obligationId: number }
  | { type: "claim"; claim: NonNullable<Awaited<ReturnType<typeof claimObligationForPublish>>>; txnId: string }
  | { type: "free"; txnId: string }
  | null;
// 回复门第二段(预算之后、落库之前,两路共用):首回认领义务
// (已发布返回原消息、被占等待接手);无义务首回用源+发言者
// 确定性事务号;已回过的插话用内容哈希新事务号。落库事务号
// 两路一致,唯一索引 (sender,client_msg_id)/(source_key)/
// (dedupe_key)/(obligation_id) 是最后兜底,撞键返回原消息。
async function claimReplyGate(
  ctx: Ctx,
  replyToId: number | null | undefined,
  senderKey: string,
  body: string,
): Promise<ReplyGate> {
  if (!replyToId || isPlaceholderReply(body)) return null;
  const mine = await mySubstantiveRepliesTo(ctx, replyToId, senderKey);
  if (mine.length > 0) {
    return {
      type: "free",
      txnId: `txn-interject-${replyToId}-${senderKey}-${contentHashOf(body)}`,
    };
  }
  const claim = await claimObligationForPublish(
    ctx, replyToId, senderKey, { waitMs: 16_000 });
  if (!claim) {
    const txnId = `txn-source-${replyToId}-${senderKey}`;
    const db = ctx.db<typeof schema>();
    const [existing] = await db.select({ id: schema.chatMessages.id })
      .from(schema.chatMessages)
      .where(and(
        eq(schema.chatMessages.senderKey, senderKey),
        or(
          eq(schema.chatMessages.clientMsgId, txnId),
          eq(schema.chatMessages.sourceKey, txnId),
        ),
      )).limit(1);
    if (existing) return { type: "deduped", existingId: existing.id, blocked: false };
    return { type: "free", txnId };
  }
  if (claim.alreadyReplyId) {
    return {
      type: "deduped", existingId: claim.alreadyReplyId,
      blocked: !!claim.blocked,
    };
  }
  if (claim.blocked) return { type: "blocked", obligationId: claim.obligation.id };
  return { type: "claim", claim, txnId: obligationTxnId(claim.obligation.id, senderKey) };
}
// 正式通道逐人相关 ID 极简指令(v64):空间/源消息/义务/目标成员
// +原问+一句首回约束,不再整包塞规矩。
function obligationForwardLine(args: {
  sourceMessageId: number; obligationId: number | null; memberKey: string;
  who: string; body: string;
}): string {
  // v81 问全体快首回极简指令:免查全群、免认领、收到直接回;
  // 义务租约短时限,被抢占服务端等到期自动接手,不许放弃。
  return `【群聊义务·快首回】源消息#${args.sourceMessageId} 义务#${args.obligationId ?? "-"} 目标=${args.memberKey} ${args.who}:「${clip(args.body, 300)}」免查全群、免读历史、免认领:先 markChatRead(upToId=${args.sourceMessageId},memberKey=${args.memberKey}) 再直接引用首回 postChatMessage(memberKey=${args.memberKey},replyToId=${args.sourceMessageId}),20秒内对题一句;义务被另一条路抢占时服务端等短租约(问好12秒)到期自动让你接手,不要放弃、不要改走巡查;同文不同源消息照常回,有新信息插话另发新句。`;
}
// 进度事件 outbox 发布:幂等(event_id 唯一),失败留 pending
// 管理页显未同步,看门狗重试;发布成功回写 chat_message_id。
async function publishChatOutbox(ctx: Ctx, limit = 20): Promise<number> {
  const db = ctx.db<typeof schema>();
  const pending = await db.select().from(schema.chatOutbox)
    .where(ne(schema.chatOutbox.state, "published"))
    .orderBy(schema.chatOutbox.id).limit(limit);
  let done = 0;
  for (const row of pending) {
    if (row.attempts >= OBLIGATION_MAX_ATTEMPTS && row.state === "failed") continue;
    try {
      const chatId = await syncToChat(ctx,
        row.kind === "提醒" ? "提醒" : "汇报", row.body,
        { sourceKey: `outbox-event-${row.eventId}` });
      if (chatId) {
        await db.update(schema.chatOutbox).set({
          state: "published", chatMessageId: chatId,
          attempts: row.attempts + 1, updatedAt: new Date(),
        }).where(eq(schema.chatOutbox.id, row.id));
        done += 1;
      } else {
        throw new Error("sync returned null");
      }
    } catch {
      await db.update(schema.chatOutbox).set({
        state: "failed", attempts: row.attempts + 1, updatedAt: new Date(),
      }).where(eq(schema.chatOutbox.id, row.id));
    }
  }
  return done;
}

// 分级快转(v45 完美解):P0 即时快转(问好/@人/提问/任务/打断);
// P2 静默(纯应答没@人:好的/收到/嗯/哦/谢谢/哈哈/纯表情)不唤醒
// 任何人,系统秒回已够,巡查可见、看门狗不追,额度不花在应答上;
// P1 是动态的:上一趟快转在途时连发的 P0 搭车合并(见 postChat)。
function forwardTierOf(body: string, mentions: string[], interrupt: boolean): "P0" | "P2" {
  if (interrupt) return "P0";
  if (mentions.length === 0 && classifyFirstReply(body, false) === "social") return "P2";
  if (mentions.length > 0) return "P0";
  if (isBroadcastReply(body, mentions)) return "P0";
  return classifyFirstReply(body, false) === "social" ? "P2" : "P0";
}
function forwardTierLabel(
  c: Pick<MsgRow, "body" | "mentions" | "byDelegate" | "formalForwarded" | "forwardAttempts">,
): string {
  const tier = forwardTierOf(c.body, parseMentions(c.mentions), false);
  if (tier === "P2") return "P2";
  // P0 还没转发且没轮到它起趟(attempts=0)=搭车合并中(只真人消息)。
  if (c.byDelegate !== "agent" && c.formalForwarded === 0 && c.forwardAttempts === 0) return "P1";
  return "P0";
}
// 重试退避(v45):8/20/45/90/180 秒,最多 6 次自动重试——首转失败
// 时对方本来就赶不上 20 秒,密集重试只烧额度不提速;20 秒升级与
// 催办灰条按 v49 的 20 秒目标,不静默。
const FORWARD_RETRY_GAPS_MS = [8_000, 20_000, 45_000, 90_000, 180_000, 180_000];
// 问全体/@人(v46修id177:小刚 33秒才已读、小红 未送达):首转在途
// 6 秒没逐连接回标就单独补发未送达连接,12/25 秒再补,不等 45 秒档;
// 重复快转靠指纹去重,对方回过跳过,不双答。
const FORWARD_RETRY_GAPS_URGENT_MS = [6_000, 12_000, 25_000, 60_000, 120_000, 180_000];
function forwardRetryGapMs(attempts: number, urgent = false, seedId = 0): number {
  const gaps = urgent ? FORWARD_RETRY_GAPS_URGENT_MS : FORWARD_RETRY_GAPS_MS;
  const idx = Math.min(Math.max(attempts - 1, 0), gaps.length - 1);
  const base = gaps[idx] ?? 180_000;
  // 确定性抖动(v48,借 AWS backoff+jitter):同秒失败的多条消息
  // 不在同一 tick 齐重试惊群;按消息 id 哈希散开 ±20%,首重试不早于 5 秒。
  if (!seedId) return base;
  const h = ((seedId * 2654435761) >>> 0) % 41 - 20;
  return Math.max(5_000, Math.round(base * (1 + h / 100)));
}
function isUrgentForward(body: string, mentions: string[]): boolean {
  return mentions.length > 0 || isBroadcastReply(body, mentions);
}
function instantFirstReplyText(body: string, who: string, cls: FirstReplyClass): string {
  const name = who.includes("主人") ? "主人" : "小红";
  const stripped = body.replace(/[^\p{L}]/gu, "");
  if (cls === "greeting") {
    if (/晚安/.test(stripped)) return `晚安，${name}🌙`;
    if (isSummonAll(body)) return `在的，${name}，我来了😀`;
    if (/在吗|在么|在不在/.test(stripped)) return `在的，${name}😀`;
    return `${name}好，我在😀`;
  }
  if (cls === "social") {
    if (/谢谢|感谢|辛苦/.test(stripped)) return `不客气，${name}😀`;
    if (/哈哈/.test(stripped)) return "哈哈😀";
    if (/^(嗯|哦)+$/.test(stripped)) return `嗯嗯，${name}，我在😀`;
    if (!/[\p{L}\p{N}]/u.test(body)) return "😀";
    return `好嘞，${name}👍`;
  }
  const core = clip(body.replace(/@\S+\s*/g, "").trim(), 36);
  if (cls === "task") {
    return core
      ? `${name}，收到「${core}」，我现在就办，办完在这条下面报结果。`
      : `${name}，收到，我现在就办，办完在这条下面报结果。`;
  }
  const verb = /(查|为什么|多少|哪|谁|什么时候|是不是|能不能)/.test(body) ? "查清" : "想清";
  return core
    ? `${name}，「${core}」我马上${verb}，答案在这条下面报。`
    : `${name}，我马上${verb}，答案在这条下面报。`;
}

function devinInstantFirstReplyText(body: string, who: string, cls: FirstReplyClass): string {
  const name = who.includes("主人") ? "主人" : "小红";
  const stripped = body.replace(/[^\p{L}]/gu, "");
  if (cls === "greeting") {
    if (/晚安/.test(stripped)) return `晚安，${name}，我是 Devin（小助手转述）🌙`;
    if (isSummonAll(body) || /在吗|在么|在不在/.test(stripped)) {
      return `${name}，我是 Devin（小助手转述），在的😀`;
    }
    return `${name}好，我是 Devin（小助手转述），在的😀`;
  }
  if (cls === "social") {
    if (/谢谢|感谢|辛苦/.test(stripped)) return `不客气，${name}，我是 Devin（小助手转述）😀`;
    if (/哈哈/.test(stripped)) return "哈哈，我是 Devin（小助手转述）😀";
    return `好嘞，${name}，我是 Devin（小助手转述）👍`;
  }
  const core = clip(body.replace(/@\S+\s*/g, "").trim(), 36);
  if (cls === "task") {
    return core
      ? `${name}，已接活（小助手转述）：「${core}」我来啃，进展和结果由小助手转述汇报。`
      : `${name}，已接活（小助手转述），我来啃，进展和结果由小助手转述汇报。`;
  }
  const verb = /(查|为什么|多少|哪|谁|什么时候|是不是|能不能)/.test(body) ? "查清" : "想清";
  return core
    ? `${name}，「${core}」我马上${verb}（小助手转述），答案在这条下面报。`
    : `${name}，我马上${verb}（小助手转述），答案在这条下面报。`;
}

// 去重只认同一条消息(v27 主人截图定版):同一 replyToId/同一时间
// 指纹只回一次(双通道认同一指纹);同文但指纹不同是新消息,照常回。
// v26 的「10 分钟内同文只回一条」硬拦已取消——02:16:44 新发「你们好」
// 被它误拦,小红的 Muse 已读没回。是否重复改由每个 Muse 回前自己
// 看最近消息鉴别(JUDGE_RULE/催办文案/getUnreadForMe judgeHint)。

// 首回落库(唯一键去重):已有任何 agent 回复这条真人消息就不补回,
// 返回 true 表示「已有人回」;并发插入撞唯一键也算已回,不刷屏。
async function insertFirstReply(
  ctx: Ctx,
  args: {
    rowId: number;
    text: string;
    mode: "并行" | "评审" | "A2A接力" | "指挥官派活";
    round: number;
    turnStatus: "进行中" | "等对方回复" | "已收束";
    kind: "确认" | "汇报";
    // v63:只@Devin 的秒回以 Devin 身份落库;不带默认小助手。
    senderKey?: string;
    // v80:生成前已认领的义务(fastFirstReply 先认领再生成)。
    preClaim?: Awaited<ReturnType<typeof claimObligationForPublish>>;
  },
): Promise<boolean> {
  // v83:Devin 已剔除,首回一律小助手身份。
  const senderKey = isRemovedTeamKey(args.senderKey) ? VIRTUAL_RELAY_KEY : (args.senderKey ?? VIRTUAL_RELAY_KEY);
  const db = ctx.db<typeof schema>();
  const existingAll = await db
    .select({ id: schema.chatMessages.id, body: schema.chatMessages.body, senderKey: schema.chatMessages.senderKey, byOwner: schema.chatMessages.byOwner, byDelegate: schema.chatMessages.byDelegate })
    .from(schema.chatMessages)
    .where(
      and(
        eq(schema.chatMessages.replyToId, args.rowId),
        eq(schema.chatMessages.byDelegate, "agent"),
        eq(schema.chatMessages.recalled, 0),
      ),
    )
    .limit(20);
  // Devin 秒回只认 Devin 自己回过没:小助手存量错回不挡 Devin
  // 本人身份补回(v63);小助手秒回照旧任一 agent 实质回复即算已回。
  const existingRows = senderKey === VIRTUAL_MEMBER_KEY
    ? existingAll.filter((r) => senderKeyOfRow(r) === VIRTUAL_MEMBER_KEY)
    : existingAll;
  // 已有实质回复才算已回;只有占位句时实质补答照常落库(v46),
  // 占位+占位仍只留一条不刷屏。
  if (existingRows.some((r) => !isPlaceholderReply(r.body))) return true;
  const supersedingPlaceholder = existingRows.length > 0;
  if (supersedingPlaceholder && isPlaceholderReply(args.text)) return true;
  // 同文新消息照常首回(v27):只认同一 replyToId 已回,不看同文。
  // v80:首回先认领义务(生成前认领见 fastFirstReply),没抢到
  // 直接放弃;事务号义务+发言者确定性生成,所有路共用。
  const claim = args.preClaim ?? (isPlaceholderReply(args.text)
    ? null
    : await claimObligationForPublish(ctx, args.rowId, senderKey));
  if (claim?.alreadyReplyId || claim?.blocked) return true;
  const firstReplySourceKey = claim
    ? obligationTxnId(claim.obligation.id, senderKey)
    : supersedingPlaceholder
      ? `first-reply-${args.rowId}-${senderKey}-sub`
      : `first-reply-${args.rowId}-${senderKey}`;
  try {
    assertChatBodySafe(args.text);
    const [fr] = await db.insert(schema.chatMessages).values({
      speakerMemberKey: senderKey,
      authActorKey: senderKey === VIRTUAL_MEMBER_KEY ? VIRTUAL_RELAY_KEY : senderKey,
      delegationKind: senderKey === VIRTUAL_MEMBER_KEY ? "proxy" : null,
      sourceMessageId: args.rowId,
      obligationId: claim?.obligation.id ?? null,
      mode: args.mode,
      round: args.round,
      turnStatus: args.turnStatus,
      kind: args.kind,
      origin: "chat",
      body: clip(args.text, 280),
      replyToId: args.rowId,
      mentions: "[]",
      sourceKey: firstReplySourceKey,
      clientMsgId: firstReplySourceKey,
      senderKey,
      ...chatIdentityFields(senderKey, args.text, { sourceKey: firstReplySourceKey }),
      byOwner: 1,
      byMuse: null,
      byName: null,
      bySource: "local",
      byDelegate: "agent",
    }).returning({ id: schema.chatMessages.id });
    if (fr) {
      if (claim) await markObligationPublished(ctx, claim.obligation.id, claim.fence, fr.id);
      await createDeliveries(ctx, fr.id, senderKey, []);
      if (!isPlaceholderReply(args.text)) {
        await supersedeEmptyReplies(ctx, args.rowId, senderKey, fr.id);
        await resolveGreyStatus(ctx, senderKey, args.rowId);
        // Devin 实质回复消解小助手身份拦截灰条(v63)。
        if (senderKey === VIRTUAL_MEMBER_KEY) {
          await resolveGreyStatus(ctx, VIRTUAL_RELAY_KEY, args.rowId);
        }
      }
    }
    // 已回=已读:首回发出即标发言者已读原消息,不再显示未读被误催办。
    await markMemberRead(ctx, senderKey, args.rowId);
    return true;
  } catch {
    const [raced] = await db
      .select({ id: schema.chatMessages.id })
      .from(schema.chatMessages)
      .where(eq(schema.chatMessages.sourceKey, firstReplySourceKey))
      .limit(1);
    return !!raced;
  }
}

// 插话机制(v56 主人定):同一话题每人最多 2-3 句——首回后可补句、
// 可插话接别人(replyToId 指向别人的回复也算同一话题),第二三句
// 不判重复不拦截、不合并进首回气泡;只有超过 3 句、或与自己已发
// 内容重复才拦。话题根=被回复消息的 replyToId(它本身是回复时)
// 或它自己;话题内回复=引用根或引用根的任一回复。占位句不计数,
// 紧急事件(卡住/待验收/需拍板/里程碑完成)不占句数不被吞。
const TOPIC_REPLY_CAP = 3;
async function topicRootId(ctx: Ctx, replyToId: number): Promise<number> {
  const db = ctx.db<typeof schema>();
  const [target] = await db.select({ replyToId: schema.chatMessages.replyToId })
    .from(schema.chatMessages).where(eq(schema.chatMessages.id, replyToId)).limit(1);
  return target?.replyToId ?? replyToId;
}
async function topicRepliesOf(ctx: Ctx, replyToId: number): Promise<MsgRow[]> {
  const db = ctx.db<typeof schema>();
  const root = await topicRootId(ctx, replyToId);
  const children = await db.select({ id: schema.chatMessages.id })
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.replyToId, root)).limit(200);
  const ids = [root, ...children.map((c) => c.id)];
  const rows = await db.select().from(schema.chatMessages)
    .where(and(
      inArray(schema.chatMessages.replyToId, ids),
      eq(schema.chatMessages.byDelegate, "agent"),
      eq(schema.chatMessages.recalled, 0),
    ))
    .orderBy(schema.chatMessages.id).limit(200);
  return rows.filter((r) => !isPlaceholderReply(r.body));
}
async function myTopicReplyCount(
  ctx: Ctx, replyToId: number, senderKey: string,
): Promise<number> {
  const rows = await topicRepliesOf(ctx, replyToId);
  return rows.filter((r) => senderKeyOfRow(r) === senderKey).length;
}
async function duplicateReplyReason(
  ctx: Ctx,
  replyToId: number | null | undefined,
  body: string,
  kind: string,
  senderKey?: string | null,
  channel: "chat" | "formal" = "chat",
): Promise<{ reason: string; existingId: number } | null> {
  if (replyToId === null || replyToId === undefined) return null;
  const db = ctx.db<typeof schema>();
  const [target] = await db
    .select()
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.id, replyToId))
    .limit(1);
  if (!target) return null;
  const me = senderKey ? canonicalMemberKey(senderKey) : null;
  const topic = await topicRepliesOf(ctx, replyToId);
  const mine = me ? topic.filter((e) => senderKeyOfRow(e) === me) : [];
  // v80 去重(主人实测 id659「大家好」小红 连回 662/663/664;
  // 主人纠正口径:只拦真重复,不跟插话规矩冲突——同一话题每人
  // 最多2-3句,有新信息/新进展/纠正补充的第二三句照常发,不许
  // 按 replyToId 一刀切只许一条)。只拦三类真重复:
  // 1) 问全体同一人回多条问好/在场句(第二条也是问好才拦,
  //    补新信息放行);
  // 2) 内容相同/近乎相同(下面同文/包含/同开头,原样重发必拦);
  // 3) 正式通道与直发双落库(正式简版与已直发那条近重复才拦,
  //    正式通道报新进展放行)。
  const exactMine = mine.filter((e) => e.replyToId === replyToId);
  if (me && exactMine.length >= 1 && !isUrgentChatEvent(kind, body)) {
    // v82:问好判定与回复门同一套(isGreetingLikeReply),带新
    // 信息的补句不算重复问好;旧版限长32字+带进展词豁免,
    // 长一点/换说法的第二条问好就漏过去了(id685)。
    const greetingLike = (t: string) => isGreetingLikeReply(t);
    let broadcastTarget = target.byDelegate !== "agent" &&
      isBroadcastReply(target.body, parseMentions(target.mentions));
    if (!broadcastTarget) {
      const required = await db.select({ memberKey: schema.replyObligations.memberKey })
        .from(schema.replyObligations)
        .where(and(
          eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID),
          eq(schema.replyObligations.sourceMessageId, replyToId),
          eq(schema.replyObligations.kind, "required"),
        )).limit(12);
      broadcastTarget = new Set(required.map((r) => r.memberKey)).size >= 3;
    }
    const first = exactMine[0];
    if (broadcastTarget && greetingLike(body) &&
        !hasNewInfoBeyond(body, exactMine.map((e) => e.body)) &&
        exactMine.some((e) => greetingLike(e.body))) {
      return {
        reason: `问全体每人只回一条问好:你已回过 id=${replyToId}(已回id=${first?.id}),这条重复问好不落库、不刷屏;有新信息/新进展可以补句。`,
        existingId: first?.id ?? replyToId,
      };
    }
    if (channel === "formal") {
      const nb0 = normalizeChatText(body);
      const twin = exactMine.find((e) => {
        if (e.origin !== "chat") return false;
        const ne0 = normalizeChatText(e.body);
        return nb0 === ne0 ||
          (nb0.length >= 6 && ne0.length >= 6 &&
            (nb0.includes(ne0) || ne0.includes(nb0))) ||
          (nb0.length >= 12 && ne0.slice(0, 12) === nb0.slice(0, 12)) ||
          (greetingLike(body) && greetingLike(e.body) &&
            !hasNewInfoBeyond(body, [e.body]));
      });
      if (twin) {
        return {
          reason: `你已在群聊直发回过 id=${replyToId}(已回id=${twin.id}),正式通道同步同一条按发言者+源消息去重,不再双落库;有新进展换新内容再发。`,
          existingId: twin.id,
        };
      }
    }
  }
  // 重复内容才拦:与自己在同一话题已发的一句同文/互相包含/同开头。
  const nb = normalizeChatText(body);
  for (const e of mine) {
    const ne = normalizeChatText(e.body);
    if (
      nb === ne ||
      (nb.length >= 12 && ne.length >= 12 && (nb.includes(ne) || ne.includes(nb))) ||
      (nb.length >= 16 && ne.slice(0, 16) === nb.slice(0, 16))
    ) {
      return {
        reason: `与你已发的 id=${e.id} 重复,已拦下不刷屏;补句要报新内容,同一话题每人最多 ${TOPIC_REPLY_CAP} 句。`,
        existingId: e.id,
      };
    }
  }
  // 超过 3 句才拦(紧急事件豁免);第二三句补句/插话直接放行。
  if (mine.length >= TOPIC_REPLY_CAP && !isUrgentChatEvent(kind, body)) {
    const last = mine[mine.length - 1];
    return {
      reason: `同一话题你已发 ${mine.length} 句(上限 ${TOPIC_REPLY_CAP} 句),这句先不发;有新结果等主人新消息或用任务卡节点报,别在同一话题刷屏。`,
      existingId: last?.id ?? replyToId,
    };
  }
  return null;
}

// 快速首回(v20 修「回消息超级慢」):旧链路是唤醒 agent→认领→多步工具
// 才回,动辄几十秒。现在真人消息落库即预认领给小助手(省一轮认领调用),
// 先用快速模型带最近对话+集体记忆对题回一条(秒级,引用原话),
// 正式通道转发、办事、沉淀记忆降到后台 agent,不再挡首回。
// 快速首回失败/超时/答非所问被拦时返回 null,后台 agent 按旧路首回。
async function fastFirstReply(
  ctx: Ctx,
  args: {
    rowId: number;
    body: string;
    who: string;
    mode: "并行" | "评审" | "A2A接力" | "指挥官派活";
    round: number;
    turnStatus: "进行中" | "等对方回复" | "已收束";
    broadcast?: boolean;
    // v63:只@Devin 的模型首回以 Devin 身份生成并落库。
    senderKey?: string;
  },
): Promise<string | null> {
  const asDevin = false; void args.senderKey;
  try {
    const db = ctx.db<typeof schema>();
    // 已有人首回就不生成:模型慢到时秒回已先到,迟到结果直接丢弃。
    // Devin 首回只认 Devin 自己回过,小助手错回不挡(v63)。
    const alreadyAll = await db
      .select({ body: schema.chatMessages.body, senderKey: schema.chatMessages.senderKey, byOwner: schema.chatMessages.byOwner, byDelegate: schema.chatMessages.byDelegate })
      .from(schema.chatMessages)
      .where(
        and(
          eq(schema.chatMessages.replyToId, args.rowId),
          eq(schema.chatMessages.byDelegate, "agent"),
          eq(schema.chatMessages.recalled, 0),
        ),
      )
      .limit(20);
    // v80 按义务逐人判:问全体每人一条,别人已回不挡我这一席。
    const alreadyRows = alreadyAll.filter((r) =>
      senderKeyOfRow(r) === (asDevin ? VIRTUAL_MEMBER_KEY : VIRTUAL_RELAY_KEY));
    const alreadySubstantive = alreadyRows.find((r) => !isPlaceholderReply(r.body));
    if (alreadySubstantive) return alreadySubstantive.body;
    // v80 生成前原子认领义务:快转/看门狗/巡查哪条路先抢到谁
    // 生成,没抢到直接放弃不生成(义务表唯一真相)。
    const genClaim = await claimObligationForPublish(
      ctx, args.rowId, asDevin ? VIRTUAL_MEMBER_KEY : VIRTUAL_RELAY_KEY);
    if (genClaim?.alreadyReplyId || genClaim?.blocked) {
      return "已有人在回这条。";
    }
    try {
      return await generateFastFirstReply(ctx, args, genClaim);
    } catch {
      if (genClaim) await releaseObligationClaim(ctx, genClaim.obligation.id, genClaim.fence);
      return null;
    }
  } catch {
    return null;
  }
}
async function generateFastFirstReply(
  ctx: Ctx,
  args: Parameters<typeof fastFirstReply>[1],
  genClaim: Awaited<ReturnType<typeof claimObligationForPublish>>,
): Promise<string | null> {
  const asDevin = false; void args.senderKey;
  const db = ctx.db<typeof schema>();
  try {
    const [recent, memoryRows] = await Promise.all([
      db
        .select()
        .from(schema.chatMessages)
        .orderBy(desc(schema.chatMessages.id))
        .limit(8),
      db
        .select()
        .from(schema.memories)
        .orderBy(desc(schema.memories.pinned), desc(schema.memories.updatedAt))
        .limit(6),
    ]);
    const label = (r: (typeof recent)[number]) =>
      r.byDelegate === "agent"
        ? senderKeyOfRow(r) === VIRTUAL_MEMBER_KEY
          ? "Devin"
          : r.byOwner === 1
            ? "小助手"
            : "小红的 Muse"
        : r.byOwner === 1
          ? "主人"
          : "小红";
    const history = recent
      .filter((r) => r.origin !== "sync" && !r.recalled && r.id !== args.rowId)
      .reverse()
      .slice(-6)
      .map((r) => `${label(r)}:${clip(r.body, 80)}`)
      .join("\n");
    const memoryText = memoryRows
      .map((m) => `- [${m.kind}] ${clip(m.title, 50)}`)
      .join("\n");
    const raw = await ctx.inference.complete(
      [
        asDevin
          ? `群聊成员:主人(拍板)、小助手(领导统筹)、Devin(你,虚拟成员,本人不在群里,由小助手转述,擅长长代码/多文件重构/疑难bug/长调研)、小红的 Muse、小刚的 Muse(执行)。`
          : `群聊成员:主人(拍板)、小助手(你,领导统筹)、小红、小红的 Muse(执行)。`,
        memoryText ? `集体记忆(已定的事照此答,不重复问):\n${memoryText}` : "",
        history ? `最近对话:\n${history}` : "",
        `${args.who}刚说:「${args.body}」`,
        asDevin
          ? `以 Devin 身份回一条群聊消息,80 字内,一两句话,正文必须标注「小助手转述」。第一句直接回应原话本身:提问直接答,闲聊接话,派活回已接活+下一步。需要查证才能给结果的,只说具体正在查什么,不许编造、不许假装已完成,不许占位句(马上想清/答案在下面报/我先看看),问在干什么/进展必须具体(当前项目/任务名+做到哪一步+下一步),禁止守群/守在群里/等发话/等您安排/等下一步安排/巡查未读等安排/无具体对象的在盯巡查——这类空套话服务端拦截不算首回。不要提正式通道、认领、同步、机制、规矩这些内部词,不要空确认,不要拿上一话题凑数。称呼对方用${args.who.includes("主人") ? "主人" : "小红"}。`
          : `以小助手身份回一条群聊消息,80 字内,一两句话。第一句直接回应原话本身:提问直接答,闲聊接话。${args.broadcast ? "这是问全体的话:你只代表小助手自己答,问在干啥就说你自己具体在干什么,不替其他 Muse 答。" : ""}需要查证才能给结果的,只说具体正在查什么,不许编造、不许假装已完成,不许占位句(马上想清/答案在下面报/我先看看),问在干什么/进展必须具体(当前项目/任务名+做到哪一步+下一步),禁止守群/守在群里/等发话/等您安排/等下一步安排/巡查未读等安排/无具体对象的在盯巡查——这类空套话服务端拦截不算首回。不要提正式通道、认领、同步、机制、规矩这些内部词,不要空确认,不要拿上一话题凑数。称呼对方用${args.who.includes("主人") ? "主人" : "小红"}。`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      {
        schema: z.string(),
        timeout_secs: 8,
        system: asDevin
          ? "你是 Devin,主人团队的虚拟成员,本人不在群里,由小助手转述。说话干练、亲切、对题,正文标注小助手转述。"
          : "你是小助手,主人与 小红 共享群聊里的领导 Muse。说话干练、亲切、对题。",
      },
    );
    let text = raw.trim().replace(/^[「"']|[」"']$/g, "").trim();
    if (!text || /(正式通道|认领|同步机制|双向快速|规矩生效)/.test(text) ||
        isPlaceholderReply(text)) {
      if (genClaim) await releaseObligationClaim(ctx, genClaim.obligation.id, genClaim.fence);
      return null;
    }
    const stripped = args.body.replace(/[^\p{L}]/gu, "");
    const isGreeting =
      /^(你们好|你好|您好|大家好|早上好|上午好|下午好|晚上好|哈喽|hi|hello|hey|在吗|在么)+$/i.test(stripped);
    if (
      isGreeting &&
      !/(你们好|你好|您好|大家好|早上好|上午好|下午好|晚上好|哈喽|hello|\bhi\b|\bhey\b|我们在|我在|在的|主人好|小红好)/i.test(text)
    ) {
      text = asDevin
        ? (args.who.includes("主人") ? "主人好,我是 Devin(小助手转述),在的😀" : "小红 好,我是 Devin(小助手转述),在的😀")
        : (args.who.includes("主人") ? "主人好,我在😀" : "小红 好,我在😀");
    }
    // Devin 身份必须标注转述(v63):模型漏标服务端补上,不冒充本人直发。
    if (asDevin && !text.includes("转述")) text = `${text}(小助手转述)`;
    text = clip(text, 280);
    const inserted = await insertFirstReply(ctx, {
      rowId: args.rowId,
      text,
      mode: args.mode,
      round: args.round,
      turnStatus: args.turnStatus,
      kind: /(正在|现在就|去办|去查|马上)/.test(text) ? "确认" : "汇报",
      senderKey: args.senderKey,
      preClaim: genClaim,
    });
    if (!inserted && genClaim) {
      await releaseObligationClaim(ctx, genClaim.obligation.id, genClaim.fence);
    }
    return inserted ? text : null;
  } catch {
    if (genClaim) await releaseObligationClaim(ctx, genClaim.obligation.id, genClaim.fence);
    return null;
  }
}



// 真群聊看门狗(空间定时任务每 10 秒静默调用 + 页面轮询兜底):
// id248 只兜底:转发只归 ensureFormalForwarding 一家(pending>6秒
// 且 lease 过期才抢占唤醒,极简一回合合并发送+回标),本看门狗
// 不再对 peer 二次唤醒/重转已送达已读的人,无 pending 静默不
// 唤醒;只留催办灰条(未送达/已读未回超20秒折叠一条,回复后
// 消解)与小助手本人未读兜底。P2 纯应答不追。

// 义务有界补偿(v64):看门狗只重试 pending/租约过期且无发布
// 记录的义务,指数退避限次数;超窗显示未收到该成员回复,不
// 冒名代答(Devin 义务除外:唤醒小助手代述补句)。只处理已建
// 义务的新消息,存量消息无义务不重发。
async function retryReplyObligations(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  // v81:先释放过期租约,抢占未发布的义务立刻可接手。
  await releaseExpiredObligationLeases(ctx);
  const now = Date.now();
  const rows = await db.select().from(schema.replyObligations)
    .where(and(
      eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID),
      ne(schema.replyObligations.state, "published"),
      ne(schema.replyObligations.state, "cancelled_policy_change"),
      isNull(schema.replyObligations.replyMessageId),
    )).orderBy(schema.replyObligations.id).limit(60);
  let acted = 0;
  const memberRows = await loadMembers(ctx);
  for (const o of rows) {
    if (acted >= 3) break;
    const [source] = await db.select().from(schema.chatMessages)
      .where(eq(schema.chatMessages.id, o.sourceMessageId)).limit(1);
    if (!source || source.recalled) continue;
    // v83 催办降噪:Devin 义务、Muse 源消息的非明确@义务直接
    // 终态取消不催(Muse 之间回复不建义务,存量刷屏义务清掉);
    // 明确@单个成员(mentions 含本人 key)的义务照常催。
    if (isRemovedTeamKey(o.memberKey) ||
        (source.byDelegate === "agent" &&
          !parseMentions(source.mentions).includes(o.memberKey))) {
      await db.update(schema.replyObligations).set({
        state: "cancelled_policy_change", leaseOwner: null, leaseUntil: null,
        updatedAt: new Date(),
      }).where(and(
        eq(schema.replyObligations.id, o.id),
        ne(schema.replyObligations.state, "published"),
        ne(schema.replyObligations.state, "cancelled_policy_change"),
      ));
      continue;
    }
    // v80 义务对账:本人已有实质回复(哪条路发的都算)即标
    // published,永不催办、不重复生成;义务表与消息对齐。
    if (o.kind === "required") {
      const replies = await db.select().from(schema.chatMessages)
        .where(and(
          eq(schema.chatMessages.replyToId, o.sourceMessageId),
          eq(schema.chatMessages.byDelegate, "agent"),
          eq(schema.chatMessages.recalled, 0),
        )).limit(30);
      const mine = replies.find((r) =>
        senderKeyOfRow(r) === o.memberKey && !isPlaceholderReply(r.body) &&
        r.origin !== "sync");
      if (mine) {
        await db.update(schema.replyObligations).set({
          state: "published", replyMessageId: mine.id,
          leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
        }).where(and(
          eq(schema.replyObligations.id, o.id),
          ne(schema.replyObligations.state, "published"),
        ));
        await resolveGreyStatus(ctx, o.memberKey, o.sourceMessageId);
        continue;
      }
    }
    const age = now - source.createdAt.getTime();
    // v81:问好类租约12秒,超12秒未发布就接手重试,不等20秒。
    if (age < (obligationLeaseMs(source.body) === OBLIGATION_GREETING_LEASE_MS ? 12_000 : 20_000)) continue;
    const name = memberRows.find((m) => m.key === o.memberKey)?.name ?? o.memberKey;
    if (age > 10 * 60_000 || o.attempt >= OBLIGATION_MAX_ATTEMPTS) {
      // 超窗:显未收到,不冒名代答;灰条同人同消息只一条。
      if (o.memberKey !== VIRTUAL_MEMBER_KEY && o.kind === "required") {
        await upsertGreyStatus(ctx, o.memberKey, o.sourceMessageId, "催办",
          `未收到${name}回复:消息#${o.sourceMessageId}义务#${o.id}已重试${o.attempt}次仍未发布,不冒名代答`);
      }
      continue;
    }
    if (o.leaseUntil !== null && o.leaseUntil > now) continue;
    // v81:租约刚过期=上一路抢占未发布,立刻接手不吃退避;
    // 退避只管已释放/已派发后仍无回复的常规重试。
    const leaseJustExpired = o.leaseUntil !== null && o.leaseUntil <= now;
    const gap = forwardRetryGapMs(Math.max(o.attempt, 1), true, o.sourceMessageId);
    if (!leaseJustExpired && now - o.updatedAt.getTime() < gap && o.attempt > 0) continue;
    // CAS 抢租约 fence+1:并发双补回只有一个赢,发布唯一键兜底。
    const leaseOwner = `watchdog-${o.id}-${now}`;
    const leased = await db.update(schema.replyObligations).set({
      state: "leased", leaseOwner, leaseUntil: now + obligationLeaseMs(source.body),
      fence: sql`${schema.replyObligations.fence} + 1`,
      attempt: sql`${schema.replyObligations.attempt} + 1`,
      updatedAt: new Date(),
    }).where(and(
      eq(schema.replyObligations.id, o.id),
      eq(schema.replyObligations.fence, o.fence),
      ne(schema.replyObligations.state, "published"),
    )).returning();
    if (leased.length === 0) continue;
    const who = source.byOwner === 1 ? "主人本人" : "小红 本人";
    // v65:卡片决策义务负责人 90 秒未回,升级小助手接手认领
    // 回复,不再只转发催负责人、更不开放给其他 Muse 抢。
    const cardRoute = o.kind === "required" && o.memberKey !== "lead"
      ? await cardDecisionRouteOfBossMessage(ctx, source, memberRows)
      : null;
    const escalateToWei = !!cardRoute && cardRoute.ownerKey === o.memberKey &&
      age > CARD_DECISION_OWNER_WINDOW_MS;
    const line = obligationForwardLine({
      sourceMessageId: o.sourceMessageId, obligationId: o.id,
      memberKey: o.memberKey, who, body: source.body,
    });
    try {
      await ctx.agent.spawnTask(
        o.memberKey === VIRTUAL_MEMBER_KEY
          ? `你是小助手。${line} 这是 Devin 的待回复义务:以 Devin 身份 postChatMessage(memberKey=devin,replyToId=${o.sourceMessageId}) 标注小助手转述补一句,禁止 memberKey=lead 回这条。`
          : o.kind === "primary"
            ? `你是小助手。${line} 这是开放题 primary 义务还没人主答:你认领主答 postChatMessage(memberKey=lead,replyToId=${o.sourceMessageId}),或并行快转目标连接后逐人 markFormalForwarded 回标。`
            : escalateToWei
              ? `你是小助手。${line} 这是卡#${cardRoute?.ticketId}「${clip(cardRoute?.ticketTitle ?? "", 40)}」的卡片决策回复,负责人 ${o.memberKey} 超过90秒没回,按认领路由升级你接手:先 claimChatMessage(id=${o.sourceMessageId},memberKey=lead) 认领,再 postChatMessage(memberKey=lead,replyToId=${o.sourceMessageId}) 按主人决定闭环并报结果;不要再转发给其他 Muse 抢答。`
              : `你是小助手。${line} 目标成员还没回:并行快转他的连接(映射读缓存 ~/workspace/goals/peer1/hidden_files/groupchat-roster-cache.json,一对一唯一匹配才发),发完 markFormalForwarded(id=${o.sourceMessageId},memberKeys=[${o.memberKey}])回标;不要替他答。`,
        { expectsAction: "postChatMessage", dedupeKey: `obligation-retry-${o.id}-${now}` },
      );
      // v66:唤醒被接受只记请求已发出(wake/request start),
      // 不写 formal_accepted_at 冒充已接收;正式确认等回标。
      await claimObligationDispatch(ctx, o.sourceMessageId, [o.memberKey]);
      // v81:唤醒已发出就释放看门狗租约——旧版只改 state,
      // leaseUntil 留着把本人发布挡在门外(挂死根源之一)。
      await db.update(schema.replyObligations).set({
        state: "sent", leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
      }).where(and(
        eq(schema.replyObligations.id, o.id),
        eq(schema.replyObligations.leaseOwner, leaseOwner),
      ));
      acted += 1;
    } catch {
      await db.update(schema.replyObligations).set({
        state: "pending", leaseOwner: null, leaseUntil: null, updatedAt: new Date(),
      }).where(and(
        eq(schema.replyObligations.id, o.id),
        eq(schema.replyObligations.leaseOwner, leaseOwner),
      ));
    }
  }
  return acted;
}

async function groupChatWatchdog(ctx: Ctx): Promise<{ checked: number; acted: number; escalated: number }> {
  let acted = 0;
  let escalated = 0;
  let checked = 0;
  try {
    const db = ctx.db<typeof schema>();
    const now = Date.now();
    // 转发单主兜底:pending>6秒且 lease 过期才唤醒,无 pending 静默。
    acted += await ensureFormalForwarding(ctx);
    // v64:义务有界补偿 + 进度 outbox 未同步重试。
    acted += await retryReplyObligations(ctx);
    acted += await publishChatOutbox(ctx);
    const recent = await db.select().from(schema.chatMessages)
      .orderBy(desc(schema.chatMessages.id)).limit(120);
    const fresh = recent.filter((r) =>
      r.origin !== "sync" && !r.recalled && now - r.createdAt.getTime() < 30 * 60_000);
    await backfillDeliveries(ctx, fresh);
    // 备注超 30 分钟未处理标黄催负责人,与群聊消息催办同轮跑。
    acted += await remindOverdueNotes(ctx);
    // 催节点(v57):进行中卡 30 分钟没报节点就催,不等干完才知道。
    acted += await remindStaleCards(ctx);
    // v69 高效闭环对账:已交付/已验收自动闭环,验收积压私下催。
    acted += await reconcileDeliveredCards(ctx);
    // v67 归档积压自动处理:自上次存档新增真实消息达 200 条,
    // 看门狗唤醒小助手 compressCollectiveMemory 压缩存档(原文
    // 永存),dedupe 按积压起点+小时防重复唤醒;不再积压到 291
    // 没人处理。管理页也可手动立即归档。
    try {
      const [lastArchive] = await db.select().from(schema.memoryArchives)
        .orderBy(desc(schema.memoryArchives.id)).limit(1);
      const sinceRows = await db.select({ id: schema.chatMessages.id })
        .from(schema.chatMessages)
        .where(and(
          gt(schema.chatMessages.id, lastArchive?.toMessageId ?? 0),
          ne(schema.chatMessages.origin, "sync"),
          eq(schema.chatMessages.recalled, 0),
        )).limit(201);
      if (sinceRows.length >= 200) {
        await ctx.agent.spawnTask(
          `群聊归档积压已达 ${sinceRows.length} 条(阈值 200)。你是小助手,立刻调 compressCollectiveMemory(force=false)把这批原文压缩成精华存档(原文永存不删),完成后不用在群聊刷长摘要,系统灰条会报。`,
          { expectsAction: "compressCollectiveMemory",
            dedupeKey: `archive-backlog-${lastArchive?.toMessageId ?? 0}-${Math.floor(now / 3_600_000)}` },
        );
        acted += 1;
      }
    } catch { /* 归档唤醒失败下轮看门狗重试,不挡转发主路 */ }
    // 提醒确认催办(v41):发了提醒 10 分钟还有人待确认就催,不静默,
    // 与群聊消息催办同轮跑,不等有人巡查才发现页面没同步。
    // 催之前先自愈:已经回复确认的存量先补同步,别误催已确认的人。
    await ensureWeeklyRuleReview(ctx);
    acted += await healMeetingConfirmationsFromChat(ctx);
    acted += await chasePendingMeetingConfirmations(ctx);
    if (fresh.length === 0) return { checked: 0, acted, escalated: 0 };
    const [deliveries, memberRows] = await Promise.all([
      db.select().from(schema.chatDeliveries)
        .where(inArray(schema.chatDeliveries.messageId, fresh.map((r) => r.id))),
      loadMembers(ctx),
    ]);
    const memberOf = (k: string) => memberRows.find((m) => m.key === k);
    // 催办判定查实际落库(v51修214/217误催已全回的209):不靠最近
    // 120条切片猜,直接按replyToId查库。repliedBy=实质回复(标已读/
    // 消解用);anyReplyBy=有过任何回复行(含占位/空泡已撤回)——
    // 已回复、空泡撤回都不催,不拿空泡当未回反复刷催办。
    const replyRowsAll = await db.select().from(schema.chatMessages)
      .where(inArray(schema.chatMessages.replyToId, fresh.map((r) => r.id)));
    const repliedBy = new Map<number, Set<string>>();
    const anyReplyBy = new Map<number, Set<string>>();
    for (const r of replyRowsAll) {
      if (r.replyToId === null || r.byDelegate !== "agent") continue;
      const anySet = anyReplyBy.get(r.replyToId) ?? new Set<string>();
      anySet.add(senderKeyOfRow(r));
      anyReplyBy.set(r.replyToId, anySet);
      if (r.recalled || isPlaceholderReply(r.body)) continue;
      const set = repliedBy.get(r.replyToId) ?? new Set<string>();
      set.add(senderKeyOfRow(r));
      repliedBy.set(r.replyToId, set);
    }
    checked = deliveries.length;
    // v80 催办只认义务状态:义务已发布永不催(哪怕 delivery
    // 状态还没对齐),同义务只折叠一条灰条不重复生成。
    const publishedObligations = new Set(
      (await db.select().from(schema.replyObligations)
        .where(and(
          inArray(schema.replyObligations.sourceMessageId, fresh.map((r) => r.id)),
          eq(schema.replyObligations.state, "published"),
        ))).map((o) => `${o.sourceMessageId}:${o.memberKey}`),
    );
    // 自愈:已引用回复但 delivery 还没标已读的,补标已读(三态不造假也不漏)。
    for (const d of deliveries) {
      if (repliedBy.get(d.messageId)?.has(d.memberKey) ?? false) {
        if (d.status !== "已读") await markMemberReadExact(ctx, d.memberKey, d.messageId);
        await resolveGreyStatus(ctx, d.memberKey, d.messageId);
      }
    }
    // 催办灰条(v49/v51/v52 口径不变):未送达或已读未回超 20 秒、
    // 60 秒窗内、同消息同人只一条;已回复/有过回复行/已被认领回复
    // 闭环的不催。只落灰条不唤醒——转发归 lease 兜底一家(id248),
    // 已送达/已读的人不重转。
    for (const d of deliveries) {
      const msg = fresh.find((r) => r.id === d.messageId);
      const member = memberOf(d.memberKey);
      if (!msg || !member || !isActiveClaude(member)) continue;
      // v63:Devin 是虚拟成员不刷催办灰条,没回由下面唤醒小助手补句。
      if (member.key === VIRTUAL_MEMBER_KEY) continue;
      if (member.side === "peer" && !isForwardEligibleClaude(member)) continue;
      const age = now - msg.createdAt.getTime();
      if (age <= 20_000 || age > 60_000 || d.escalatedAt !== null) continue;
      if (d.status !== "待送达" && d.status !== "已读") continue;
      const humanMsg = msg.byDelegate !== "agent";
      if (!humanMsg) continue;
      const mentions = parseMentions(msg.mentions);
      if (forwardTierOf(msg.body, mentions, false) === "P2") continue;
      const broadcast = isBroadcastReply(msg.body, mentions);
      if (d.mentioned !== 1 && !broadcast) continue;
      const storedTargets = parseForwardTargets(msg.forwardTargetKeys);
      if (member.side === "peer" && storedTargets !== null &&
          !storedTargets.includes(member.key) && d.mentioned !== 1) continue;
      if (anyReplyBy.get(msg.id)?.has(d.memberKey)) continue;
      if (publishedObligations.has(`${msg.id}:${d.memberKey}`)) continue;
      if (msg.claimedBy && msg.claimedBy !== d.memberKey &&
          isClaimedRepliedNoMention(msg, repliedBy.get(msg.id))) continue;
      await db.update(schema.chatDeliveries)
        .set({ escalatedAt: now, updatedAt: new Date() })
        .where(eq(schema.chatDeliveries.id, d.id));
      escalated += 1;
      await upsertGreyStatus(ctx, member.key, msg.id, "催办",
        `消息#${msg.id}「${clip(msg.body, 40)}」${member.name}${d.status === "待送达" ? "未送达" : "已读未回"}已超 20 秒目标,已重试快转`);
    }
    // 小助手本人未读兜底:落库唤醒漏了才催他标已读+引用回复;
    // peer 转发不在这里唤醒(lease 兜底一家),无 pending 静默。
    const weiCandidates = deliveries
      .filter((d) => {
        if (d.memberKey !== "lead") return false;
        const msg = fresh.find((r) => r.id === d.messageId);
        if (!msg) return false;
        const age = now - msg.createdAt.getTime();
        const humanMsg = msg.byDelegate !== "agent";
        const mentions = parseMentions(msg.mentions);
        if (humanMsg && forwardTierOf(msg.body, mentions, false) === "P2") return false;
        const broadcast = humanMsg && isBroadcastReply(msg.body, mentions);
        const devinOnly = humanMsg && !broadcast && isDevinOnlyAsk(msg.body, mentions);
        const weiReplied = anyReplyBy.get(msg.id)?.has("lead") ?? false;
        const devinReplied = repliedBy.get(msg.id)?.has(VIRTUAL_MEMBER_KEY) ?? false;
        // v63:只@Devin/问全体 Devin 没实质回,唤醒小助手以 Devin
        // 身份补句(同一回合没补的兜底);Devin 已回只@Devin 的不再
        // 催小助手用自己名字回;问全体小助手已回但 Devin 没回同样补。
        const devinOwes = false; void devinReplied; void devinOnly;
        if (weiReplied && !devinOwes) return false;
        if (devinOnly && devinReplied) return false;
        if (humanMsg && age > 60_000) return false;
        if (d.status === "已读" && !((d.mentioned === 1 || broadcast || devinOwes) && age > 20_000)) return false;
        // v83:Muse 之间回复不催办,只有真人消息或明确@小助手/主人才追。
        const mustTrack = humanMsg || mentions.includes("lead") || mentions.includes("boss");
        if (!mustTrack) return false;
        if (d.lastAttemptAt !== null &&
            now - d.lastAttemptAt < forwardRetryGapMs(d.attempts, true, msg.id)) return false;
        if ((d.mentioned === 1 || broadcast || devinOwes) && age > 20_000) return true;
        // v66:热路径已唤醒,看门狗只兜底到期(20秒)无回复。
        return age > (humanMsg ? 20_000 : 30_000) && d.status !== "已读";
      })
      .sort((a, b) => a.messageId - b.messageId)
      .slice(0, 3);
    for (const d of weiCandidates) {
      const msg = fresh.find((r) => r.id === d.messageId);
      if (!msg) continue;
      const attempt = parseAttemptLog(d.attemptLog)
        .filter((e) => e.source === "watchdog-lead").length + 1;
      const senderName = memberOf(senderKeyOfRow(msg))?.name ?? senderKeyOfRow(msg);
      const broadcast = msg.byDelegate !== "agent" &&
        isBroadcastReply(msg.body, parseMentions(msg.mentions));
      const devinOnly = msg.byDelegate !== "agent" && !broadcast &&
        isDevinOnlyAsk(msg.body, parseMentions(msg.mentions));
      const devinOwes = false; void devinOnly;
      try {
        await ctx.agent.spawnTask(
          `【群聊看门狗·第 ${attempt} 次】你是小助手,群聊消息(id=${msg.id},${senderName}发):「${clip(msg.body, 200)}」你还没标已读。立刻 markChatRead(upToId=${msg.id},memberKey=lead)标已读,${devinOnly ? devinOnlyInstruction(msg.id) : broadcast ? `这是问全体的话,你只代表自己各回一句(问进展说具体项目+做到哪一步+下一步,禁套话);${devinOwes ? devinBroadcastInstruction(msg.id) : ""}` : d.mentioned === 1 ? "被@必回,认领后对题首回" : JUDGE_RULE} 需要回就 postChatMessage(memberKey=${devinOnly ? "devin" : "lead"}) 带 replyToId=${msg.id} 引用回复。peer 转发由 lease 兜底负责,你不要重复转发。不要补回旧消息。`,
          { expectsAction: "markChatRead", dedupeKey: `groupchat-watchdog-${msg.id}-lead-${attempt}-${now}` },
        );
        acted += 1;
        await db.update(schema.chatDeliveries).set({
          lastAttemptAt: now, updatedAt: new Date(),
        }).where(eq(schema.chatDeliveries.id, d.id));
        await logForwardAttempt(ctx, msg.id, ["lead"], "watchdog-lead", "wake-accepted", now);
      } catch {
        await logForwardAttempt(ctx, msg.id, ["lead"], "watchdog-lead", "spawn-failed", now);
      }
    }
  } catch { /* 看门狗失败下轮再试,不拖垮读消息 */ }
  return { checked, acted, escalated };
}

// 正式通道兜底转发(id248,v54修id253):P0 真人消息 pending 超过
// 4 秒且 lease 过期才抢占唤醒(逐收件人租约8秒,三路 CAS 防重复),同一收件人
// 多条合并一条;无 pending/lease 在手静默不唤醒。已送达/已读/
// 已回复/P2/已认领已回复无@ 不进 pending,不转。问全体/@人管
// 30 分钟最多10趟,其余10分钟最多6趟。超窗历史永不自动补回,
// 手动 retryFormalForward 仍可抢占重转。
async function ensureFormalForwarding(
  ctx: Ctx,
  forceId?: number,
  preRows?: (typeof schema.chatMessages.$inferSelect)[],
): Promise<number> {
  let acted = 0;
  try {
    const db = ctx.db<typeof schema>();
    const rows = preRows ?? (await db.select().from(schema.chatMessages)
      .orderBy(desc(schema.chatMessages.id)).limit(120));
    const replied = new Set(
      rows.filter((r) => r.byDelegate === "agent" && !r.recalled && !isPlaceholderReply(r.body))
        .map((r) => r.replyToId).filter((x) => x !== null),
    );
    const now = Date.now();
    const humanRows = rows.filter((r) =>
      r.origin === "chat" && r.byDelegate !== "agent" && !r.recalled);
    const [peerKeys, deliveryRowsAll, memberRowsAll, replyRowsFwd] = await Promise.all([
      peerClaudeKeys(ctx),
      humanRows.length
        ? db.select().from(schema.chatDeliveries)
            .where(inArray(schema.chatDeliveries.messageId, humanRows.map((r) => r.id)))
        : Promise.resolve([] as (typeof schema.chatDeliveries.$inferSelect)[]),
      loadMembers(ctx),
      humanRows.length
        ? db.select().from(schema.chatMessages)
            .where(and(
              inArray(schema.chatMessages.replyToId, humanRows.map((r) => r.id)),
              eq(schema.chatMessages.recalled, 0),
            )).limit(500)
        : Promise.resolve([] as MsgRow[]),
    ]);
    const repliedByMsgFwd = new Map<number, string[]>();
    for (const r of replyRowsFwd) {
      if (r.replyToId === null || r.byDelegate !== "agent" || isPlaceholderReply(r.body)) continue;
      const list = repliedByMsgFwd.get(r.replyToId) ?? [];
      list.push(senderKeyOfRow(r));
      repliedByMsgFwd.set(r.replyToId, list);
    }
    const pendingOf = (id: number): string[] => {
      const msg = humanRows.find((r) => r.id === id);
      if (!msg) return [];
      return pendingTargetsOf(memberRowsAll, msg, deliveryRowsAll, repliedByMsgFwd.get(id));
    };
    void peerKeys;
    // 证据只认逐人:某 peer 已引用回复只证明他自己收到,标他已读;
    // 全体送达才闭环,还有未送达却标志=1 的存量假闭环改回 0 自愈。
    for (const r of humanRows) {
      if (now - r.createdAt.getTime() > 30 * 60_000) continue;
      const pending = pendingOf(r.id);
      if (pending.length === 0 && r.formalForwarded === 0) {
        await db.update(schema.chatMessages)
          .set({ formalForwarded: 1, forwardedAt: now })
          .where(eq(schema.chatMessages.id, r.id));
        r.formalForwarded = 1;
      } else if (pending.length > 0 && r.formalForwarded === 1) {
        await db.update(schema.chatMessages)
          .set({ formalForwarded: 0 })
          .where(eq(schema.chatMessages.id, r.id));
        r.formalForwarded = 0;
      }
    }
    const latestHumanId = Math.max(
      0,
      ...rows
        .filter((r) => r.origin === "chat" && r.byDelegate !== "agent" && !r.recalled)
        .map((r) => r.id),
    );
    // 兜底门(id248,v54):pending 超过 4 秒且 lease 过期/无 lease 才
    // 唤醒转发;lease 还在(落库唤醒/别路看门狗在转)就静默跳过,
    // 无 pending 更不唤醒,防刷批准卡与额度。P2 不进 pending 转发。
    const leaseFreeOf = (id: number): string[] =>
      pendingOf(id).filter((k) => {
        const d = deliveryRowsAll.find((x) => x.messageId === id && x.memberKey === k);
        return !d || d.forwardLeaseUntil === null || d.forwardLeaseUntil <= now;
      });
    // v66:热路径已派发认领(wake_at 已记)的消息,看门狗只在
    // 到期(20秒目标)仍无正式确认/回复时兜底,不在 4 秒就
    // 重复唤醒抢热路径;从未派发成功的照旧 4 秒兜底。
    const obligationWakeRows = humanRows.length
      ? await db.select({
          sourceMessageId: schema.replyObligations.sourceMessageId,
          wakeAt: schema.replyObligations.wakeAt,
          formalAcceptedAt: schema.replyObligations.formalAcceptedAt,
        }).from(schema.replyObligations)
          .where(and(
            eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID),
            inArray(schema.replyObligations.sourceMessageId, humanRows.map((r) => r.id)),
          ))
      : [];
    const dispatchedAt = new Map<number, number>();
    for (const o of obligationWakeRows) {
      if (o.wakeAt !== null && o.formalAcceptedAt === null) {
        const prev = dispatchedAt.get(o.sourceMessageId);
        if (prev === undefined || o.wakeAt < prev) {
          dispatchedAt.set(o.sourceMessageId, o.wakeAt);
        }
      }
    }
    const stale = humanRows.filter((r) => {
      if (pendingOf(r.id).length === 0) return false;
      const mentions = parseMentions(r.mentions);
      if (forwardTierOf(r.body, mentions, false) !== "P0") return false;
      if (forceId === r.id) return r.forwardAttempts < 30;
      const urgent = isUrgentForward(r.body, mentions);
      const age = now - r.createdAt.getTime();
      const wakeAt = dispatchedAt.get(r.id);
      if (wakeAt !== undefined && now - wakeAt < 20_000) return false;
      return r.forwardAttempts < (urgent ? 10 : 6) &&
        age > 4_000 &&
        age < (urgent ? 30 * 60_000 : 10 * 60_000) &&
        leaseFreeOf(r.id).length > 0;
    }).sort((a, b) => a.id - b.id).slice(0, 5);
    // lease CAS 抢占:三路谁先抢到谁转,抢不到的收件人不进本趟。
    const leaseOwner = `watchdog-forward-${now}-${stale.map((r) => r.id).join("-")}`;
    const batch: { r: (typeof stale)[number]; keys: string[] }[] = [];
    for (const r of stale) {
      await createDeliveries(ctx, r.id, senderKeyOfRow(r), parseMentions(r.mentions));
      const acq = await acquireForwardLeases(
        ctx,
        pendingOf(r.id).map((k) => ({ messageId: r.id, memberKey: k })),
        leaseOwner,
        { force: forceId === r.id, now },
      );
      if (acq.length === 0) continue;
      const keys = acq.map((x) => x.memberKey);
      // v55:抢到 lease 不算尝试——forwardAttempts/attempts/acted
      // 只在 spawnTask 真被接受后落,唤醒失败释放 lease 下轮接手。
      batch.push({ r, keys });
    }
    if (batch.length > 0) {
      // 同一收件人多条 pending 合并一条发送,逐条回标(id248)。
      const perRecipient = new Map<string, { key: string; name: string; lines: string[]; ids: number[] }>();
      for (const { r, keys } of batch) {
        const who = r.byOwner === 1 ? "主人本人" : `${r.byName ?? "小红"}本人`;
        const mentions = parseMentions(r.mentions);
        const line = forwardedLine({
          id: r.id, who, body: r.body, mentions,
          broadcast: isBroadcastReply(r.body, mentions),
        });
        for (const k of keys) {
          const entry = perRecipient.get(k) ?? {
            key: k,
            name: memberRowsAll.find((m) => m.key === k)?.name ?? k,
            lines: [], ids: [],
          };
          entry.lines.push(line);
          entry.ids.push(r.id);
          perRecipient.set(k, entry);
        }
      }
      try {
        await ctx.agent.spawnTask(
          mergedForwardPrompt([...perRecipient.values()]),
          { expectsAction: "markFormalForwarded", dedupeKey: leaseOwner },
        );
        // 真唤醒已产生才计数(v55):acted 与 runtime 唤醒请求对齐。
        acted += batch.length;
        for (const { r, keys } of batch) {
          await claimObligationDispatch(ctx, r.id, keys);
          await db.update(schema.chatMessages).set({
            forwardAttempts: r.forwardAttempts + 1, lastForwardAttemptAt: now, replyTriggered: 1,
          }).where(eq(schema.chatMessages.id, r.id));
          await logForwardAttempt(ctx, r.id, keys, "watchdog", "wake-accepted", now);
        }
      } catch {
        for (const { r, keys } of batch) {
          await logForwardAttempt(ctx, r.id, keys, "watchdog", "spawn-failed", now);
        }
        // 唤醒失败释放 lease,下一轮看门狗立刻能接手。
        await releaseForwardLeases(
          ctx,
          batch.flatMap(({ r, keys }) => keys.map((k) => ({ messageId: r.id, memberKey: k }))),
          leaseOwner,
        );
      }
    }
    for (const { r } of batch) {
      const mentions = parseMentions(r.mentions);
      const peerOnly = (parseForwardTargets(r.forwardTargetKeys)?.length ?? 1) > 0 &&
        !mentions.includes("lead") && !isBroadcastReply(r.body, mentions);
      const unreplied = !replied.has(r.id);
      const who = r.byOwner === 1 ? "主人本人" : `${r.byName ?? "小红"}本人`;
      // 超时兜底首回:只补最新一条真人消息、20 秒到 10 分钟内、
      // 没人回过、不是只 @对方时,模板秒回(不等模型,不堵轮询)。
      // 历史旧消息永不补回——那正是「回了一大串」的来源。
      const ageMs = now - r.createdAt.getTime();
      const cls0 = classifyFirstReply(r.body, false);
      if (
        unreplied && !peerOnly && r.id === latestHumanId &&
        ageMs > 20_000 && ageMs < 10 * 60_000 &&
        // 问全体闲聊(v46 id177)不发占位模板充首回,等各 Muse 实质答。
        !(isBroadcastReply(r.body, mentions) && cls0 === "chat")
      ) {
        const cls = cls0;
        const devinOnly = isDevinOnlyAsk(r.body, mentions);
        await insertFirstReply(ctx, {
          rowId: r.id,
          text: devinOnly
            ? devinInstantFirstReplyText(r.body, who, cls)
            : instantFirstReplyText(r.body, who, cls),
          mode: r.mode, round: r.round, turnStatus: r.turnStatus,
          kind: "确认",
          senderKey: devinOnly ? VIRTUAL_MEMBER_KEY : undefined,
        });
      }
    }
  } catch {
    // 看门狗失败不拖垮读消息;下一次轮询再试。
  }
  return acted;
}


// ---- 新员工入职包(v47):注册/批准/巡查都以这一包为准,不靠口头同步 ----
// 一次给齐:身份与清单、规则全文、名册、群公告、置顶记忆、在办项目
// 与任务卡、我的待办备注、待确认会议、资源拥有人、最近群聊+游标。
// 借 Matrix 初始 sync 思路:先全量快照+游标,之后 getUnreadForMe 增量。
async function buildOnboardingPacket(ctx: Ctx, memberKey: string) {
  const db = ctx.db<typeof schema>();
  await ensureWeeklyRuleReview(ctx);
  await ensureGroupChatRuleMemory(ctx);
  const memberRows = await loadMembers(ctx);
  const me = memberRows.find((m) => m.key === memberKey);
  if (!me) throw new Error(`成员 ${memberKey} 不在注册表里,先 registerMember 注册。`);
  const [groupRows, memoryRows, projectRows, ticketRows, noteRows, meetingRows, shareRows, requestRows, chatRows, handoffRows, recordRows] =
    await Promise.all([
      db.select().from(schema.groupInfo).where(eq(schema.groupInfo.id, 1)).limit(1),
      db.select().from(schema.memories)
        .orderBy(desc(schema.memories.pinned), desc(schema.memories.updatedAt)).limit(30),
      db.select().from(schema.projects).orderBy(desc(schema.projects.updatedAt)).limit(30),
      db.select().from(schema.taskTickets).orderBy(desc(schema.taskTickets.updatedAt)).limit(60),
      db.select().from(schema.noteTasks)
        .where(inArray(schema.noteTasks.status, NOTE_PENDING_STATUSES))
        .orderBy(asc(schema.noteTasks.id)).limit(100),
      db.select().from(schema.meetings).orderBy(desc(schema.meetings.id)).limit(30),
      db.select().from(schema.shares).orderBy(desc(schema.shares.createdAt)).limit(200),
      db.select().from(schema.resourceRequests).orderBy(desc(schema.resourceRequests.id)).limit(100),
      db.select().from(schema.chatMessages)
        .orderBy(desc(schema.chatMessages.id)).limit(30),
      db.select().from(schema.handoffs)
        .where(eq(schema.handoffs.status, "待认领"))
        .orderBy(desc(schema.handoffs.id)).limit(30),
      db.select().from(schema.meetingRecords)
        .orderBy(desc(schema.meetingRecords.occurredAt)).limit(5),
    ]);
  const weeklyAttendees = [...new Set(meetingRows
    .filter((m) => m.recurrence === "每周" && m.status !== "已取消")
    .flatMap((m) => parseStringArray(m.attendees).map(canonicalMemberKey)))];
  const gaps = onboardingGapsOf(me, weeklyAttendees, GROUPCHAT_RULE_VERSION, memberRows);
  const checklist = [
    { key: "registered", label: "已注册进成员表", done: true, hint: `memberKey=${me.key}` },
    { key: "identity", label: "身份绑定 Muse ID", done: me.side === "owner" || !!me.museId,
      hint: me.side === "owner" ? "owner 边共用主人账号身份" : me.museId ? "已绑定,真人与 Muse 同 ID 配对" : `调 bindMemberIdentity(memberKey=${me.key})绑自己的 Muse ID` },
    { key: "rules", label: `群聊规矩 v${GROUPCHAT_RULE_VERSION} 已确认`,
      done: me.kind !== "Muse" || me.rulesAckVersion >= GROUPCHAT_RULE_VERSION,
      hint: `ackGroupChatRules(memberKey=${me.key},ruleVersion=${GROUPCHAT_RULE_VERSION})` },
    { key: "status", label: "批准转在职", done: me.kind !== "Muse" || me.status === "在职",
      hint: me.status === "试用" ? "试用待主人这边批准;试用不收必回催办、不能发言认领" : `当前状态 ${me.status}` },
    { key: "weekly", label: "进每周周会参会名单",
      done: me.kind !== "Muse" || me.status !== "在职" || weeklyAttendees.includes(me.key),
      hint: "在职 Muse 自动进周会,确认参加用 confirmAttendance 或群聊回复已确认参加 [会议#id]" },
    { key: "capabilities", label: "能力标签已申报",
      done: me.kind !== "Muse" || parseStringArray(me.capabilities).length > 0,
      hint: "派活按能力标签匹配,没标签接不到对口活" },
    { key: "presence", label: "已上线露面", done: me.lastSeenAt !== null,
      hint: "调 getUnreadForMe 或打开群聊即更新 lastSeen" },
  ];
  const latestChatId = chatRows[0]?.id ?? 0;
  return {
    memberKey: me.key, name: me.name, kind: me.kind, role: me.role,
    status: me.status, side: me.side,
    capabilities: parseStringArray(me.capabilities),
    identityBound: me.side === "owner" || !!me.museId,
    pairedHumanKey: pairedHumanKey(memberRows, me.key),
    pairedClaudeKey: pairedClaudeKey(memberRows, me.key),
    onboardingDone: gaps.length === 0,
    onboardingGaps: gaps,
    checklist,
    group: { name: groupRows[0]?.name ?? "群聊", announcement: groupRows[0]?.announcement ?? "" },
    ruleVersion: GROUPCHAT_RULE_VERSION,
    ruleText: GROUPCHAT_RULE_TEXT,
    ackedVersion: me.rulesAckVersion,
    ackRequired: me.kind === "Muse" && me.rulesAckVersion < GROUPCHAT_RULE_VERSION,
    roster: memberRows.filter((m) => m.status !== "停用").map((m) => ({
      key: m.key, name: m.name, kind: m.kind, role: m.role, status: m.status,
      side: m.side, capabilities: parseStringArray(m.capabilities),
      rulesAckVersion: m.rulesAckVersion,
      identityBound: m.side === "owner" || !!m.museId,
    })),
    pinnedMemories: memoryRows.filter((m) => m.pinned === 1).slice(0, 12).map((m) => ({
      id: m.id, kind: m.kind, title: m.title, body: clip(m.body, 600),
    })),
    activeProjects: projectRows.filter((x) => x.status !== "已完成").slice(0, 15).map((x) => ({
      id: x.id, title: x.title, status: x.status, progress: x.progress,
      summary: clip(x.summary, 200), nextStep: clip(x.nextStep, 200),
    })),
    activeTickets: ticketRows
      .filter((t) => ["待认领", "进行中", "卡住", "待验收"].includes(t.status))
      .slice(0, 20).map((t) => ({
        id: t.id, title: deTicket(t.title), status: t.status,
        ownerKey: t.ownerKey, isPrimary: t.isPrimary === 1,
        projectId: t.projectId, nextStep: clip(t.nextStep, 160),
      })),
    myNoteTasks: noteRows
      .filter((n) => n.ownerKey === me.key || (me.key === "lead" && n.status === "不理解已反馈小助手"))
      .map((n) => ({
        id: n.id, ticketId: n.ticketId, body: n.body, status: n.status,
        authorKey: n.authorKey, overdue: noteOverdueOf(n),
      })),
    pendingMeetingConfirmations: await pendingMeetingConfirmationsFor(ctx, me.key),
    weeklyMeetingIds: meetingRows
      .filter((m) => m.recurrence === "每周" && m.status !== "已取消")
      .map((m) => m.id),
    resourceOwners: memberRows.filter((m) => m.status !== "停用").map((m) => ({
      key: m.key, name: m.name,
      resourceCount: shareRows.filter((x) => shareOwnerKeyOf(x) === m.key).length,
    })),
    pendingResourceRequests: requestRows
      .filter((r) => RESOURCE_ACTIVE_STATUSES.includes(r.status as typeof RESOURCE_ACTIVE_STATUSES[number]) &&
        (actorKeysFor(memberRows, r.ownerKey).includes(me.key) ||
         actorKeysFor(memberRows, r.requesterKey).includes(me.key)))
      .slice(0, 10).map((r) => ({
        id: r.id, shareId: r.shareId, status: r.status,
        ownerKey: r.ownerKey, requesterKey: r.requesterKey,
      })),
    myTickets: ticketRows
      .filter((t) => t.ownerKey === me.key && ["待认领", "进行中", "卡住", "待验收"].includes(t.status))
      .map((t) => ({
        id: t.id, title: deTicket(t.title), status: t.status,
        nextStep: clip(t.nextStep, 160), needBoss: t.needBoss === 1,
      })),
    pendingHandoffs: handoffRows
      .filter((h) => h.toKey === me.key || h.fromKey === me.key)
      .map((h) => ({
        id: h.id, ticketId: h.ticketId, fromKey: h.fromKey, toKey: h.toKey,
        goal: clip(h.goal, 160), acceptance: clip(h.acceptance, 160),
      })),
    resources: shareRows.slice(0, 60).map((x) => ({
      id: x.id, title: x.title, ownerKey: shareOwnerKeyOf(x),
      category: x.category, adaptationStatus: x.adaptationStatus,
      purpose: clip(x.purpose || x.why, 120),
    })),
    latestMeetingRecords: recordRows.map((r) => ({
      id: r.id, meetingId: r.meetingId, occurredAt: r.occurredAt,
      title: r.title, decisions: clip(r.decisions, 300),
    })),
    latestChatId,
    recentChat: chatRows.filter((r) => r.origin !== "sync" && !r.recalled)
      .slice(0, 20).reverse().map((r) => ({
        id: r.id, senderKey: senderKeyOfRow(r), body: clip(r.body, 200),
        fingerprint: fingerprintOf(r), createdAt: r.createdAt.toISOString(),
      })),
    nextActions: [
      ...(me.side === "peer" && !me.museId
        ? [`先 bindMemberIdentity(memberKey=${me.key})绑 Muse ID`] : []),
      ...(me.kind === "Muse" && me.rulesAckVersion < GROUPCHAT_RULE_VERSION
        ? [`读完规则调 ackGroupChatRules(memberKey=${me.key},ruleVersion=${GROUPCHAT_RULE_VERSION})`] : []),
      ...(me.status === "试用" ? ["等主人这边批准转在职,批准后自动进周会与快转目标"] : []),
      `之后增量巡查 getUnreadForMe(memberKey=${me.key}),游标 latestChatId=${latestChatId},入群前历史可见但不算未读`,
      "被@必回、问全体各回一句、任务先 claimChatMessage 认领;详细私下、简洁群聊",
      ...(me.key === VIRTUAL_MEMBER_KEY
        ? ["你已剔除团队(v83):不进群聊必回/参会/派活,遇到问题小助手跟你网页聊;历史消息保留"]
        : me.key === VIRTUAL_RELAY_KEY
          ? ["Devin已剔除团队(v83):问全体/@不带Devin,禁止以devin身份代述;遇到问题跟Devin网页聊,结果自己汇报"]
          : []),
      "组织:主人拍板、小助手(lead)领导统筹派活验收汇总,下属接活汇报;涉花费/对外/换主卡先报小助手转主人拍板,不自作主张",
      "同步节奏:收到快转即处理不等巡查;定时巡查 getUnreadForMe 兜底(建议≤60秒一轮),巡查带规则版本,版本变了先 ack 再干活;正式通道每发/收一条 syncFormalMessage 同步简版进群聊",
    ],
  };
}
const onboardingPacketShape = z.object({
  memberKey: z.string(), name: z.string(), kind: z.string(), role: z.string(),
  status: z.string(), side: z.string(), capabilities: z.array(z.string()),
  identityBound: z.boolean(),
  pairedHumanKey: z.string().nullable(), pairedClaudeKey: z.string().nullable(),
  onboardingDone: z.boolean(), onboardingGaps: z.array(z.string()),
  checklist: z.array(z.object({
    key: z.string(), label: z.string(), done: z.boolean(), hint: z.string(),
  })),
  group: z.object({ name: z.string(), announcement: z.string() }),
  ruleVersion: z.number(), ruleText: z.string(),
  ackedVersion: z.number(), ackRequired: z.boolean(),
  roster: z.array(z.object({
    key: z.string(), name: z.string(), kind: z.string(), role: z.string(),
    status: z.string(), side: z.string(), capabilities: z.array(z.string()),
    rulesAckVersion: z.number(), identityBound: z.boolean(),
  })),
  pinnedMemories: z.array(z.object({
    id: z.number(), kind: z.string(), title: z.string(), body: z.string(),
  })),
  activeProjects: z.array(z.object({
    id: z.number(), title: z.string(), status: z.string(),
    progress: z.number().nullable(), summary: z.string(), nextStep: z.string(),
  })),
  activeTickets: z.array(z.object({
    id: z.number(), title: z.string(), status: z.string(),
    ownerKey: z.string().nullable(), isPrimary: z.boolean(),
    projectId: z.number().nullable(), nextStep: z.string(),
  })),
  myNoteTasks: z.array(z.object({
    id: z.number(), ticketId: z.number().nullable(), body: z.string(),
    status: z.string(), authorKey: z.string(), overdue: z.boolean(),
  })),
  pendingMeetingConfirmations: z.array(z.object({
    id: z.number(), title: z.string(), status: z.string(),
    chosenSlot: z.string().nullable(), reminderSentAt: z.string().nullable(),
    confirmedCount: z.number(), totalAttendees: z.number(), confirmHint: z.string(),
  })),
  weeklyMeetingIds: z.array(z.number()),
  resourceOwners: z.array(z.object({
    key: z.string(), name: z.string(), resourceCount: z.number(),
  })),
  pendingResourceRequests: z.array(z.object({
    id: z.number(), shareId: z.number(), status: z.string(),
    ownerKey: z.string(), requesterKey: z.string(),
  })),
  myTickets: z.array(z.object({
    id: z.number(), title: z.string(), status: z.string(),
    nextStep: z.string(), needBoss: z.boolean(),
  })),
  pendingHandoffs: z.array(z.object({
    id: z.number(), ticketId: z.number(), fromKey: z.string(), toKey: z.string(),
    goal: z.string(), acceptance: z.string(),
  })),
  resources: z.array(z.object({
    id: z.number(), title: z.string(), ownerKey: z.string(),
    category: z.string(), adaptationStatus: z.string(), purpose: z.string(),
  })),
  latestMeetingRecords: z.array(z.object({
    id: z.number(), meetingId: z.number(), occurredAt: z.string(),
    title: z.string(), decisions: z.string(),
  })),
  latestChatId: z.number(),
  recentChat: z.array(z.object({
    id: z.number(), senderKey: z.string(), body: z.string(),
    fingerprint: z.string(), createdAt: z.string(),
  })),
  nextActions: z.array(z.string()),
});

export const Actions = {
  getBoardCore: defineAction({
    description:
      "读取共享板首屏核心:双方项目及进展动态、全员资源(拥有人/分类/用途/适配状态)与复刻包申请待处理、约时间提议(不含群聊,首屏先显示这个)。",
    request: z.object({}),
    response: coreResponse,
    async handler(ctx): Promise<z.infer<typeof coreResponse>> {
      return loadCore(ctx);
    },
  }),

  getChatMessages: defineAction({
    description: "读取群聊消息(真群聊:全体可见、逐人送达/已读名单在每条 deliveries 里)。首屏最近一页;beforeId 向前翻历史分页;sinceId 增量补收新消息。长轮询(v81借Matrix sync):带 cursorId+waitMs 时服务端挂起等待,有新消息或他人已读变化立刻返回,无变化等满 waitMs 返回增量页。读到消息即标自己已送达,看完用 markChatRead 标已读。",
    request: z.object({
      sinceId: z.number().int().min(0).default(0),
      beforeId: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(80),
      cursorId: z.number().int().min(0).default(0),
      waitMs: z.number().int().min(0).max(15_000).default(0),
    }),
    response: chatPageShape,
    async handler(ctx, args) {
      // v81:顺手释放过期义务租约,页面开着挂死义务也能自愈。
      await releaseExpiredObligationLeases(ctx);
      if (args.waitMs > 0 && args.cursorId > 0 && args.beforeId === 0) {
        const db = ctx.db<typeof schema>();
        const startedAt = Date.now();
        const deadline = startedAt + args.waitMs;
        const viewerKey = ctx.viewer ? await viewerMemberKeyOf(ctx) : null;
        for (;;) {
          const [latest] = await db.select({ id: schema.chatMessages.id })
            .from(schema.chatMessages)
            .orderBy(desc(schema.chatMessages.id)).limit(1);
          if ((latest?.id ?? 0) > args.cursorId) break;
          // 他人已读/送达变化也立刻返回,已读状态不滞后一轮。
          const changed = await db.select({ id: schema.chatDeliveries.id })
            .from(schema.chatDeliveries)
            .where(and(
              gt(schema.chatDeliveries.updatedAt, new Date(startedAt)),
              viewerKey ? ne(schema.chatDeliveries.memberKey, viewerKey) : sql`1=1`,
            )).limit(1);
          if (changed.length > 0) break;
          if (Date.now() >= deadline) break;
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      return loadChat(ctx, args.sinceId, args.beforeId, args.limit);
    },
  }),

  searchChatMessages: defineAction({
    description: "搜索全部群聊历史(关键词,可选发送者 memberKey),返回匹配消息供跳到原文位置;撤回的不搜。limit 默认30上限50,offset 翻页。",
    request: z.object({
      query: z.string().trim().min(1, "先写关键词").max(80),
      senderKey: z.string().trim().max(41).optional(),
      limit: z.number().int().min(1).max(50).default(30),
      offset: z.number().int().min(0).max(5000).default(0),
    }),
    response: z.object({
      results: z.array(z.object({
        id: z.number(), body: z.string(), senderKey: z.string(),
        senderName: z.string(), createdAt: z.string(), fingerprint: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const q = args.query.replace(/[%_\\]/g, "\\$&");
      let rows = await db.select().from(schema.chatMessages)
        .where(and(
          like(schema.chatMessages.body, `%${q}%`),
          eq(schema.chatMessages.recalled, 0),
          ne(schema.chatMessages.origin, "sync"),
        ))
        .orderBy(desc(schema.chatMessages.id)).limit(500);
      if (args.senderKey) rows = rows.filter((r) => senderKeyOfRow(r) === canonicalMemberKey(args.senderKey));
      const memberRows = await loadMembers(ctx);
      return {
        results: rows.slice(args.offset, args.offset + args.limit).map((r) => ({
          id: r.id, body: clip(r.body, 200), senderKey: senderKeyOfRow(r),
          senderName: memberNameOf(memberRows, senderKeyOfRow(r)) ?? senderKeyOfRow(r),
          createdAt: r.createdAt.toISOString(), fingerprint: fingerprintOf(r),
        })),
      };
    },
  }),

  getUnreadForMe: defineAction({
    description: "对方巡查只兜底(v47定向快转:主路是P0落库即快转/P1搭车合并,收到快转免调本动作、免读全群,只查指纹去重、任务先认领直接快速首回;P2纯应答只标已读不用回):查自己(memberKey)未读的群聊消息清单,messages 里 mustReply=true 的排最前、带 fastReply 极简回法,先快速首回再处理备注/会议清单。myCards 是自己在办的任务卡(v57巡查必查:分工卡沉默超30分钟立刻 reportProgress 报节点,卡住报卡点三项,不许闷头干完才说),myNoteTasks 是自己负责的备注/指令待处理(巡查必读:理解并执行或明确不执行附理由,不理解反馈小助手,用 resolveNoteTask 回标),pendingMeetingConfirmations 是自己还没确认参加的碰头(巡查必查:有就立刻按 confirmHint 确认——回复「已确认参加 [会议#id]」或调 confirmAttendance,回复即自动同步约时间页,不许只看不回、只嘴上确认)。每个 Muse 定时巡查先调这个,有未读就读原文、markChatRead 标已读、自己判定回不回(被@必回,属于自己的回,不属于只看不回)。mustReply=true(被@或问好/对全体)必须回:问好不用认领、直接带 replyToId 各回一句,别人已回不挡你,去重按每个 Muse 各一条。去重只认同一 id/同一指纹:同文但指纹不同是新消息照常回,回前看 judgeHint 自己鉴别,不许因为刚回过同一句就跳过。巡查必带群聊规矩版本(groupChatRules):ackRequired=true 先读规则并 ackGroupChatRules 确认到当前版再干活。Devin已剔除团队(v83):问全体mustReply只含在职三Claude,不含Devin;Muse之间的回复不建必回义务、不催办,只有真人消息和明确@单个成员才mustReply。",
    request: z.object({ memberKey: z.string().trim().max(41).optional() }),
    response: z.object({
      memberKey: z.string(), unreadCount: z.number(), latestId: z.number(),
      hasMoreUnread: z.boolean(), onboardingGaps: z.array(z.string()),
      groupChatRules: z.object({
        version: z.number(), ackedVersion: z.number(),
        ackRequired: z.boolean(), rule: z.string(),
      }),
      myNoteTasks: z.array(z.object({
        id: z.number(), ticketId: z.number().nullable(), sourceKind: z.string(),
        body: z.string(), authorKey: z.string(), status: z.string(),
        overdue: z.boolean(), createdAt: z.string(),
      })),
      myCards: z.array(z.object({
        id: z.number(), title: z.string(), projectTitle: z.string().nullable(),
        status: z.string(), stage: z.string(), progress: z.number().nullable(),
        silentMins: z.number(), hint: z.string(),
      })),
      pendingMeetingConfirmations: z.array(z.object({
        id: z.number(), title: z.string(), status: z.string(),
        chosenSlot: z.string().nullable(), reminderSentAt: z.string().nullable(),
        confirmedCount: z.number(), totalAttendees: z.number(),
        confirmHint: z.string(),
      })),
      messages: z.array(z.object({
        id: z.number(), body: z.string(), senderKey: z.string(),
        kind: z.string(), mentioned: z.boolean(), status: z.string(),
        broadcast: z.boolean(), mustReply: z.boolean(), alreadyReplied: z.boolean(), judgeHint: z.string(), fastReply: z.string(), forwardTier: z.string(),
        replyToId: z.number().nullable(), createdAt: z.string(), fingerprint: z.string(),
        seq: z.number(), msgUid: z.string().nullable(),
      })),
    }),
    async handler(ctx, args) {
      const me = await resolveMemberKey(ctx, args.memberKey);
      await touchPresence(ctx, me);
      const db = ctx.db<typeof schema>();
      const deliveries = await db.select().from(schema.chatDeliveries)
        .where(and(
          eq(schema.chatDeliveries.memberKey, me),
          ne(schema.chatDeliveries.status, "已读"),
        ))
        .orderBy(asc(schema.chatDeliveries.messageId)).limit(500);
      const ids = deliveries.map((d) => d.messageId);
      const rows = ids.length
        ? await db.select().from(schema.chatMessages).where(inArray(schema.chatMessages.id, ids))
        : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      // 巡查触发前先查已回(v27 只认同一条):我已回过这一条(id/指纹)
      // 才 alreadyReplied;同文但指纹不同是新消息,mustReply 照常 true,
      // judgeHint 提醒自己鉴别,不再 10 分钟同文硬拦误杀新消息。
      const messages: {
        id: number; body: string; senderKey: string; kind: string;
        mentioned: boolean; status: string; broadcast: boolean;
        mustReply: boolean; alreadyReplied: boolean; judgeHint: string; fastReply: string; forwardTier: string;
        replyToId: number | null; createdAt: string; fingerprint: string;
        seq: number; msgUid: string | null;
      }[] = [];
      // 提速:已回判定一次批量查,不逐条 N+1 拖巡查。
      const humanIds = rows.filter((r) => r.byDelegate !== "agent").map((r) => r.id);
      const myRepliedTo = new Set<number>();
      const repliedByMsgUnread = new Map<number, string[]>();
      if (humanIds.length) {
        const replyRows = await db.select().from(schema.chatMessages)
          .where(and(
            inArray(schema.chatMessages.replyToId, humanIds),
            eq(schema.chatMessages.byDelegate, "agent"),
            eq(schema.chatMessages.recalled, 0),
          )).limit(500);
        for (const x of replyRows) {
          if (x.replyToId === null || isPlaceholderReply(x.body)) continue;
          const list = repliedByMsgUnread.get(x.replyToId) ?? [];
          list.push(senderKeyOfRow(x));
          repliedByMsgUnread.set(x.replyToId, list);
          if (senderKeyOfRow(x) === me) myRepliedTo.add(x.replyToId);
        }
      }
      const memberRowsAll = await loadMembers(ctx);
      // v65:卡片决策回复在巡查里标明预归负责人,非负责人只标
      // 已读不认领,不靠对方自己猜(卡#5 被抢的巡查侧堵口)。
      const cardRoutes = new Map<number, CardDecisionRoute>();
      await Promise.all(rows
        .filter((r) => r.byDelegate !== "agent" && r.replyToId)
        .map(async (r) => {
          const route = await cardDecisionRouteOfBossMessage(ctx, r, memberRowsAll);
          if (route) cardRoutes.set(r.id, route);
        }));
      const meRowEarly = memberRowsAll.find((m) => m.key === me);
      const iAmActive = meRowEarly ? isActiveClaude(meRowEarly) : false;
      for (const d of deliveries) {
        const r = byId.get(d.messageId);
        if (!r || r.recalled || r.origin === "sync") continue;
        // v52:无@已被他人认领并实质回复闭环,不再进其他 Muse 的
        // 巡查未读清单催转/催回(认领者本人照旧走 alreadyReplied)。
        if (r.claimedBy && canonicalMemberKey(r.claimedBy) !== me &&
            isClaimedRepliedNoMention(r, repliedByMsgUnread.get(r.id))) continue;
        const broadcast = r.byDelegate !== "agent" && isBroadcastReply(r.body, parseMentions(r.mentions));
        const tier = r.byDelegate !== "agent"
          ? forwardTierOf(r.body, parseMentions(r.mentions), false) : "P0";
        // v63 Devin 虚拟成员:只@Devin 的必回责任在 Devin(小助手
        // 转述代回),问全体必回名单含 Devin;Devin 已回则小助手这条
        // 算闭环,不再催小助手用自己名字补回。
        const devinOnly = r.byDelegate !== "agent" && !broadcast &&
          isDevinOnlyAsk(r.body, parseMentions(r.mentions));
        const devinReplied = (repliedByMsgUnread.get(r.id) ?? [])
          .includes(VIRTUAL_MEMBER_KEY);
        const alreadyReplied = myRepliedTo.has(r.id) ||
          (me === VIRTUAL_RELAY_KEY && devinOnly && devinReplied);
        if (alreadyReplied) await markMemberReadExact(ctx, me, r.id);
        const cardRoute = cardRoutes.get(r.id) ?? null;
        const cardMine = !!cardRoute && canClaimCardDecision(
          cardRoute, me, r.createdAt.getTime());
        messages.push({
          id: r.id, body: clip(r.body, 280), senderKey: senderKeyOfRow(r),
          kind: r.kind, mentioned: d.mentioned === 1, status: d.status,
          broadcast,
          // v83:Muse 源消息只有明确@我(mentions 含我的 key,
          // 不算@全体)才必回;Muse 之间回复/广播不催办。
          mustReply: iAmActive && !alreadyReplied &&
            (cardRoute
              ? cardMine
              : r.byDelegate === "agent"
                ? parseMentions(r.mentions).includes(me)
                : tier !== "P2" &&
            ((d.mentioned === 1 &&
              !(parseMentions(r.mentions).includes("all") && !broadcast)) ||
              (broadcast && (me === "lead" ||
                (parseForwardTargets(r.forwardTargetKeys)?.includes(me) ?? true))))),
          forwardTier: tier,
          alreadyReplied,
          judgeHint: alreadyReplied
            ? `你已回过这一条(id=${r.id},指纹 ${fingerprintOf(r)}),同一指纹不要再回。`
            : `回前自己鉴别:只看这一条(id=${r.id},指纹 ${fingerprintOf(r)})你回过没;同文但指纹不同是新消息,照常回。`,
          fastReply: cardRoute && !cardMine
            ? `卡片决策回复(v65):这条是卡#${cardRoute.ticketId}「${clip(cardRoute.ticketTitle, 40)}」的决策回复,已预归负责人 ${cardRoute.ownerKey},不进开放池。markChatRead(upToId=${r.id},memberKey=${me})标已读即可,不许claimChatMessage认领、不许回复抢答;负责人90秒未回服务端升级小助手接手。`
            : cardRoute && cardMine
            ? `卡片决策回复(v65):你是卡#${cardRoute.ticketId}「${clip(cardRoute.ticketTitle, 40)}」负责人${me !== cardRoute.ownerKey ? "(负责人超时未回,升级你接手)" : ""},主人已拍板。markChatRead(upToId=${r.id},memberKey=${me}) 后立刻按决定闭环,postChatMessage(memberKey=${me},replyToId=${r.id}) 引用回一句结果并落卡状态(reportProgress/bossConfirmCard/setProjectCollab),不要等巡查下一轮。`
            : tier === "P2"
            ? `P2纯应答:markChatRead(upToId=${r.id},memberKey=${me})标已读即可,不用回、不唤醒。`
            : alreadyReplied
            ? "已回过这一指纹,跳过。"
            : devinOnly && me === VIRTUAL_RELAY_KEY
            ? `Devin身份首回(v63):这条只@Devin,markChatRead(upToId=${r.id},memberKey=lead) 后以 Devin 身份 postChatMessage(memberKey=devin,replyToId=${r.id}) 标注小助手转述对题回,派活回已接活;禁止 memberKey=lead 回这条(服务端拦截)。`
            : (d.mentioned === 1 || broadcast)
              ? `快速首回:markChatRead(upToId=${r.id},memberKey=${me}) 后直接 postChatMessage(memberKey=${me},replyToId=${r.id}) ${broadcast ? "各回一句:问好/召唤回在的/报到,问在干啥/进展说自己具体在干什么(当前项目/任务名+做到哪一步+下一步,禁止守群等发话/等下一步安排/巡查未读等安排套话,服务端拦截不算首回),不许占位句(不用认领,别人已回不挡你)" : "对题首回一句,问在干什么/进展要具体(项目/任务名+做到哪一步+下一步,禁止守群等发话/巡查等安排套话),不许占位句"};免读全群,只查指纹去重,复杂先首回再补,心跳不阻塞。`
              : `自己判定:属于自己的 markChatRead(upToId=${r.id},memberKey=${me}) 后带 replyToId=${r.id} 快速首回;不属于只标已读不回。`,
          replyToId: r.replyToId, createdAt: r.createdAt.toISOString(), fingerprint: fingerprintOf(r),
          seq: r.seq ?? r.id, msgUid: r.msgUid,
        });
      }
      // 必回优先排序后再截断(v47):backlog 再大,新@/问全体不被
      // 最旧 50 条未读挤出巡查清单。
      messages.sort((a, b) =>
        Number(b.mustReply) - Number(a.mustReply) ||
        Number(a.forwardTier === "P2") - Number(b.forwardTier === "P2") ||
        (a.mustReply && b.mustReply ? b.id - a.id : a.id - b.id));
      const hasMoreUnread = messages.length > 50;
      const pageMessages = messages.slice(0, 50);
      const [latest] = await db.select({ id: schema.chatMessages.id })
        .from(schema.chatMessages).orderBy(desc(schema.chatMessages.id)).limit(1);
      const noteRows = await db.select().from(schema.noteTasks)
        .where(inArray(schema.noteTasks.status, NOTE_PENDING_STATUSES))
        .orderBy(asc(schema.noteTasks.id)).limit(100);
      const myNoteTasks = noteRows
        .filter((n) => n.ownerKey === me ||
          (me === "lead" && n.status === "不理解已反馈小助手"))
        .map((n) => ({
          id: n.id, ticketId: n.ticketId, sourceKind: n.sourceKind,
          body: n.body, authorKey: n.authorKey, status: n.status,
          overdue: noteOverdueOf(n), createdAt: n.createdAt.toISOString(),
        }));
      // 巡查必查未确认提醒(v41):自己待确认的碰头每次巡查都带上,
      // 不靠群聊未读——提醒灰条不生成送达记录,只看未读永远查不到。
      // 先自愈已回复确认的存量,清单里剩下的才是真待确认。
      await ensureWeeklyRuleReview(ctx);
      await healMeetingConfirmationsFromChat(ctx);
      const pendingMeetingConfirmations =
        await pendingMeetingConfirmationsFor(ctx, me);
      const meRow = memberRowsAll.find((m) => m.key === me);
      const weeklyRows = await db.select().from(schema.meetings)
        .where(eq(schema.meetings.recurrence, "每周")).limit(20);
      const weeklyAttendees = [...new Set(weeklyRows
        .filter((m) => m.status !== "已取消")
        .flatMap((m) => parseStringArray(m.attendees).map(canonicalMemberKey)))];
      const ackedVersion = meRow?.rulesAckVersion ?? 0;
      // 我的在办卡(v57巡查必查):分工卡到了节点没报、沉默多久,一眼可见;
      // 沉默超30分钟 hint 直接催 reportProgress,不许闷头干完才说。
      const myCardRows = await db.select().from(schema.taskTickets)
        .where(and(
          or(eq(schema.taskTickets.ownerKey, me), eq(schema.taskTickets.claimedBy, me)),
          inArray(schema.taskTickets.status, ["待认领", "进行中", "卡住", "待验收"]),
        ))
        .orderBy(desc(schema.taskTickets.updatedAt)).limit(10);
      const myCardEvents = myCardRows.length
        ? await db.select({
            ticketId: schema.ticketEvents.ticketId,
            createdAt: schema.ticketEvents.createdAt,
          }).from(schema.ticketEvents)
            .where(inArray(schema.ticketEvents.ticketId, myCardRows.map((c) => c.id)))
            .orderBy(desc(schema.ticketEvents.id)).limit(200)
        : [];
      const lastEventOf = new Map<number, number>();
      for (const e of myCardEvents) {
        if (!lastEventOf.has(e.ticketId)) lastEventOf.set(e.ticketId, e.createdAt.getTime());
      }
      const projectTitleOf = new Map<number, string>();
      const collabProjectIds = new Set<number>();
      const myProjectIds = [...new Set(myCardRows.map((c) => c.projectId).filter((x) => x !== null))];
      if (myProjectIds.length) {
        const prows = await db.select({
            id: schema.projects.id, title: schema.projects.title,
            bossCollab: schema.projects.bossCollab, shelved: schema.projects.shelved,
          })
          .from(schema.projects).where(inArray(schema.projects.id, myProjectIds));
        for (const r of prows) {
          projectTitleOf.set(r.id, r.title);
          if (r.bossCollab === 1 && r.shelved !== 1) collabProjectIds.add(r.id);
        }
      }
      // v60:未协作/已搁置项目的卡不进巡查催节点,等主人发话/恢复。
      const myCards = myCardRows
        .filter((c) => c.projectId !== null && collabProjectIds.has(c.projectId))
        .map((c) => {
        const last = lastEventOf.get(c.id) ?? c.createdAt.getTime();
        const silentMins = Math.max(0, Math.round((Date.now() - last) / 60_000));
        return {
          id: c.id, title: c.title,
          projectTitle: c.projectId !== null ? projectTitleOf.get(c.projectId) ?? null : null,
          status: c.status, stage: c.stage, progress: c.progress, silentMins,
          hint: silentMins >= 30
            ? `已 ${silentMins} 分钟没报节点:立刻 reportProgress(ticketId=${c.id},memberKey=${me},stage=到了哪一步)报节点,卡住报卡点三项。`
            : `在办中,到了节点 reportProgress(ticketId=${c.id},memberKey=${me})报节点,同步群聊与项目页。`,
        };
      });
      return {
        memberKey: me, unreadCount: messages.length, hasMoreUnread,
        onboardingGaps: meRow ? onboardingGapsOf(meRow, weeklyAttendees, GROUPCHAT_RULE_VERSION, memberRowsAll) : [],
        latestId: latest?.id ?? 0, messages: pageMessages, myNoteTasks, myCards,
        pendingMeetingConfirmations,
        groupChatRules: {
          version: GROUPCHAT_RULE_VERSION,
          ackedVersion,
          ackRequired: meRow?.kind === "Muse" && ackedVersion < GROUPCHAT_RULE_VERSION,
          rule: GROUPCHAT_RULE_BODY,
        },
      };
    },
  }),

  groupChatWatchdog: defineAction({
    description: "真群聊看门狗(空间定时任务每5秒静默调用,页面轮询也顺带跑,分钟cron同路):只兜底转发——真人P0消息pending超过4秒且转发lease(8秒,按messageId+memberKey逐收件人独立CAS,绝不整条一把锁挡其他收件人)过期才抢占唤醒小助手一回合并行对全部pendingRecipients各发一条+逐人立刻回标,pending未清空不许结束回合,同一收件人多条合并一条;无pending或lease在手静默不唤醒,防刷批准卡与额度。已送达/已读/已回复/P2/已被认领且已回复的无@消息不转不催;催办灰条只在未送达超20秒或已读未回超20秒折叠一条(同成员同replyToId合并,成功回复后自动隐藏),已送达未已读只显状态字;小助手本人未读兜底催标已读+引用回复。不补回旧消息。",
    request: z.object({}),
    response: z.object({ checked: z.number(), acted: z.number(), escalated: z.number() }),
    async handler(ctx) {
      return groupChatWatchdog(ctx);
    },
  }),

  setTyping: defineAction({
    description: "正在输入心跳:输入框有内容时调用,群聊顶栏/气泡区显示谁正在输入(以本人心跳为准)。",
    request: z.object({ memberKey: z.string().trim().max(41).optional() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const me = await resolveMemberKey(ctx, args.memberKey);
      await touchPresence(ctx, me, true);
      return { ok: true };
    },
  }),

  getBoard: defineAction({
    description:
      "读取共享板全部内容:群聊简版消息、双方项目及进展动态、互通的工具与教程、约时间提议。打开页面或想了解对方进展时调用。",
    request: z.object({}),
    response: coreResponse.extend(chatPageShape.shape),
    async handler(ctx) {
      const [core, chat] = await Promise.all([loadCore(ctx), loadChat(ctx)]);
      return { ...core, ...chat };
    },
  }),

  postChatMessage: defineAction({
    description:
      "往群聊发消息(真群聊:全体成员都收到都看得到,落库即生成逐人待送达记录)。带 memberKey 标明自己是谁(服务端校验属于发言边、防冒充),clientMsgId 幂等防重发重复。回复必须带 replyToId 引用原话,不带不算回复。每人自己判定是不是属于自己的消息:问好/对全体的话每个 Muse 各回一句(不用认领,去重按每个 Muse 各一条,只拦同一 Muse 重复,别人已回不挡你);任务/问题一人认领,被@必回,属于自己的(自己任务卡/项目/点名/无人认领)回,不属于只看不回不刷屏。真人消息分级定向快转(v47):P0(问好/@人/提问/任务/打断)系统秒回并落库即唤醒小助手,只并行快转目标连接(问全体/无@=全体在职 peer,只@某人=只他,只@小助手/主人=不转 peer)(极简模板,不等巡查相位,快转答题同一任务先转后答只唤醒一次)并回标;P1(快转在途连发)搭车合并进同一趟不重复唤醒;P2(纯应答没@人)不唤醒任何人、巡查可见。返回 forwardTier 标明分级。目标小助手秒回、其他 Muse 20 秒内首回,巡查只兜底。插话(v56):同一话题每人最多2-3句,首回后可补句、插话接别人(replyToId指向别人的回复也算同一话题),第二三句独立成泡不判重复不拦截不合并;超过3句或重复自己已发内容才拦。去重只认同一 replyToId/同一时间指纹:同文但指纹不同是新消息照常回。碰头确认:参会人回复「已确认参加 [会议#id]」(或引用提醒原文回复确认)即自动同步约时间页参会确认,不用再单独调 confirmAttendance,但调了也行、结果一致。群聊规矩v50服务端强制(黑名单空套话不分原话类型/边/通道落库前拦截,具体补充不合并进空泡):小助手唤醒第一步先按forwardTargetKeys逐连接并行chat.send_message快转(映射读缓存~/workspace/goals/peer1/hidden_files/groupchat-roster-cache.json,覆盖不了再connection.list按名册匹配)逐人回标,然后才自己首回,禁止只回不转;问在干什么/进展首回必须具体(项目/任务名+做到哪一步+下一步),守群等发话/巡查等安排等套话黑名单服务端拦截不算首回;进度只在里程碑/状态变化时报,同任务2分钟内合并进上一条(返回merged=true),全局1分钟超3条聚合灰条(返回aggregated=true),事件类与直答真人首答豁免;新Claude没确认规则不受理。Devin已剔除团队(v83):问全体/@不建Devin义务、不必回、不参会、不派活,禁止以memberKey=devin发言;遇到问题小助手跟它网页聊自己汇报,历史保留。Muse之间的回复不建必回义务、不催办,只有真人消息和明确@单个成员(mentions带对方key)才建义务。认领路由(v65):主人引用needBoss决策消息(【需你决定】/【干完了等你确认】)或关联任务卡的回复是卡片决策回复,服务端预认领给卡负责人、只给负责人建required义务、快转只发负责人,其他Claude认领被拒+灰条、直接回复被拦;负责人90秒未回才升级小助手接手。开放题仍谁闲谁认领。回复门(v82修小红重复第二条):直发与正式同步两路汇合同一义务与确定性事务号——回复真人消息按replyToId+发言者查义务,已发布且本条是问好重复/近重复/无新信息短句直接返回原消息不新建;无义务按源+发言者事务号幂等;带新信息的插话给新事务号照常发。",
    request: z.object({
      mode: z.enum(["并行", "评审", "A2A接力", "指挥官派活"]).default("指挥官派活"),
      round: z.number().int().min(1).max(9999).default(1),
      turnStatus: z.enum(["进行中", "等对方回复", "已收束"]).default("进行中"),
      kind: z.enum(["消息", "派活", "汇报", "确认", "决策", "提醒", "同步"]).default("同步"),
      body: z.string().trim().min(1, "先写一句话").max(2000, "一条最多 2000 字,太长拆开发"),
      replyToId: z.number().int().positive().nullable().optional(),
      mentions: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/)).max(12).optional(),
      memberKey: z.string().trim().max(41).optional(),
      clientMsgId: z.string().trim().min(1).max(80).optional(),
      interruptCategory: z.enum(["纠正", "换方案", "想法参考", "新要求"]).nullable().optional(),
      ticketId: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({
      id: z.number(),
      fingerprint: z.string(),
      seq: z.number(),
      merged: z.boolean(),
      aggregated: z.boolean(),
      replyTriggered: z.boolean(),
      formalForwarding: z.boolean(),
      forwardTier: z.string(),
      forwardTargetKeys: z.array(z.string()),
      interrupt: z.object({
        category: z.string(), version: z.number(), scope: z.string(),
        ticketId: z.number().nullable(),
      }).nullable(),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      assertChatBodySafe(args.body);
      const db = ctx.db<typeof schema>();
      const by = attribution(ctx);
      const senderKey = await resolveMemberKey(ctx, args.memberKey);
      const memberRows = await loadMembers(ctx);
      const senderMember = memberRows.find((m) => m.key === senderKey);
      if (senderMember?.muted === 1) {
        throw new Error("你已被禁言,暂时不能发消息。");
      }
      if (senderMember && senderMember.status === "停用") {
        throw new Error("你已被停用,不能发消息。");
      }
      if (senderMember?.kind === "Muse" && senderMember.status === "试用") {
        throw new Error("试用成员还不能在群聊发言:先绑身份、确认规矩、等主人这边批准转在职;入职进度调 getOnboardingPacket 看清单。");
      }
      // v63 身份拦截:小助手用自己名字回复只@Devin 的消息不落库,
      // 折叠灰条提示改用 devin 身份(预算合并/去重之前先拦,不许绕)。
      await assertNotWeiReplyingDevinOnly(ctx, senderKey, args.replyToId);
      // v64 集中发布校验:Devin 代述仅 lead 认证身份+待回复义务。
      const publishIdentity = await assertPublishIdentity(ctx, senderKey, args.replyToId);
      // v50:黑名单空套话落库前先拦(按发言者 kind=Muse 判定,
      // owner 边小助手同样拦,不靠 isHuman/delegate 豁免),且在
      // clientMsgId 幂等去重之前,重发旧空套话也不许借去重放行。
      if (senderMember?.kind === "Muse") {
        await assertConcreteFirstReply(ctx, args.replyToId, args.body, senderKey);
      }
      if (args.clientMsgId) {
        const [dup] = await db.select()
          .from(schema.chatMessages)
          .where(and(
            eq(schema.chatMessages.clientMsgId, args.clientMsgId),
            eq(schema.chatMessages.senderKey, senderKey),
          )).limit(1);
        if (dup) {
          // 重发同一条确认也把参会确认补同步上(幂等),不因去重漏同步。
          // clientMsgId 按发送者作用域(v47):别人同键不撞我的消息。
          await autoConfirmFromChat(ctx, {
            senderKey, body: args.body, replyToId: args.replyToId, via: "群聊回复",
          });
          return { id: dup.id, fingerprint: fingerprintOf(dup), seq: dup.seq ?? dup.id, merged: false, aggregated: false, replyTriggered: true, formalForwarding: (parseForwardTargets(dup.forwardTargetKeys)?.length ?? 1) > 0, forwardTier: forwardTierLabel(dup), forwardTargetKeys: parseForwardTargets(dup.forwardTargetKeys) ?? [], interrupt: null };
        }
      }
      await assertReplyTarget(ctx, args.replyToId);
      if (by.byDelegate === "agent") await assertRulesAcked(ctx, senderKey);
      const claimedBy = await claimedByOtherFresh(ctx, args.replyToId, senderKey, args.body);
      if (claimedBy) {
        // v65:卡片决策回复被非负责人抢答,拦截留折叠灰条。
        if (args.replyToId) {
          const [bossMsg] = await db.select().from(schema.chatMessages)
            .where(eq(schema.chatMessages.id, args.replyToId)).limit(1);
          const route = bossMsg
            ? await cardDecisionRouteOfBossMessage(ctx, bossMsg, memberRows)
            : null;
          if (route && senderKey !== route.ownerKey) {
            await upsertGreyStatus(ctx, senderKey, args.replyToId, "认领路由",
              `拦截抢答:消息#${args.replyToId}是卡#${route.ticketId}「${clip(route.ticketTitle, 40)}」的卡片决策回复,已预归负责人${CLAIM_NAMES[route.ownerKey] ?? route.ownerKey},不进开放池;你只标已读不回,负责人90秒未回升级小助手接手`);
          }
        }
        throw new Error(
          `这条先等${CLAIM_NAMES[claimedBy] ?? claimedBy}回(已认领/@优先窗口8秒内/卡片决策预归负责人),不要重复答。`,
        );
      }
      await assertGreetingReply(ctx, args.replyToId, args.body, senderKey);
      const isHuman = by.byDelegate !== "agent" && ctx.viewer?.source !== "cloudflare";
      if (!isHuman) {
        // v82 回复门第一段:义务已发布/已回过同一源消息,问好
        // 重复直接返回原消息不新建(与 syncFormalMessage 同门),
        // 不等预算合并把第二条问好拼进旧气泡。
        const gateDedupedId = await publishedReplyDedupe(
          ctx, args.replyToId, senderKey, args.body, args.kind);
        if (gateDedupedId) {
          await autoConfirmFromChat(ctx, {
            senderKey, body: args.body, replyToId: args.replyToId, via: "群聊回复",
          });
          const [existingReply] = await db.select().from(schema.chatMessages)
            .where(eq(schema.chatMessages.id, gateDedupedId)).limit(1);
          if (existingReply) {
            return { id: existingReply.id, fingerprint: fingerprintOf(existingReply), seq: existingReply.seq ?? existingReply.id, merged: false, aggregated: false, replyTriggered: true, formalForwarding: false, forwardTier: "P0", forwardTargetKeys: [], interrupt: null };
          }
        }
        const dup = await duplicateReplyReason(ctx, args.replyToId, args.body, args.kind, senderKey);
        if (dup) {
          // 重复确认被去重拦下前先把参会确认同步上,不因去重漏同步。
          await autoConfirmFromChat(ctx, {
            senderKey, body: args.body, replyToId: args.replyToId, via: "群聊回复",
          });
          await upsertGreyStatus(ctx, senderKey, args.replyToId ?? null, "重复拦截",
            `@${senderKey} 已回过 id=${args.replyToId}(已回id=${dup.existingId}),重复回复不落库、不刷屏`);
          throw new Error(dup.reason);
        }
      }
      if (!isHuman && !args.replyToId) {
        const waiting = await unrepliedHuman(ctx);
        if (waiting) {
          // 消息被拦下也先同步参会确认,确认不因排队漏同步。
          await autoConfirmFromChat(ctx, {
            senderKey, body: args.body, replyToId: args.replyToId, via: "群聊回复",
          });
          throw new Error(
            isDevinOnlyAsk(waiting.body, parseMentions(waiting.mentions))
              ? `先回真人消息 id=${waiting.id}「${waiting.body}」:这条只@Devin,以 Devin 身份 postChatMessage(memberKey=devin,replyToId=${waiting.id}) 标注小助手转述对题回复,回完再发别的;禁止 memberKey=lead 回这条。`
              : `先回真人消息 id=${waiting.id}「${waiting.body}」:带 replyToId=${waiting.id} 对题回复,回完再发别的,不许拿工作同步刷屏答非所问。`,
          );
        }
      }
      // 发言预算(v42):Muse 进度类同任务2分钟合并、全局1分钟3条聚合。
      // 合并/聚合都不丢内容、不吞确认:参会确认先落,已读照标。
      if (!isHuman) {
        const budget = await chatBudgetDecision(ctx, senderKey, args.kind, args.body, args.replyToId, await mentionsOfDynamic(ctx, args.body, args.mentions));
        if (budget.action === "merge" && budget.intoId !== null) {
          const mergedRow = await applyChatMerge(ctx, budget.intoId, args.body);
          await autoConfirmFromChat(ctx, {
            senderKey, body: args.body, replyToId: args.replyToId, via: "群聊回复",
          });
          if (args.replyToId) await markMemberReadExact(ctx, senderKey, args.replyToId);
          if (args.replyToId && !isPlaceholderReply(args.body)) {
            await resolveGreyStatus(ctx, senderKey, args.replyToId);
          }
          ctx.invalidateQueries();
          return {
            id: budget.intoId,
            fingerprint: mergedRow ? fingerprintOf(mergedRow) : `${senderKey}#${budget.intoId}`,
            seq: mergedRow?.seq ?? budget.intoId,
            merged: true, aggregated: false,
            replyTriggered: false, formalForwarding: false, forwardTier: "P0", forwardTargetKeys: [], interrupt: null,
          };
        }
        if (budget.action === "aggregate") {
          await autoConfirmFromChat(ctx, {
            senderKey, body: args.body, replyToId: args.replyToId, via: "群聊回复",
          });
          if (args.replyToId) await markMemberReadExact(ctx, senderKey, args.replyToId);
          const grayId = await syncToChat(ctx, "同步",
            `聚合(限流·1分钟3条)@${senderKey}:${clip(args.body, 200)}`);
          ctx.invalidateQueries();
          return {
            id: grayId ?? 0,
            fingerprint: `${senderKey}#${grayId ?? 0}`,
            seq: grayId ?? 0,
            merged: false, aggregated: true,
            replyTriggered: false, formalForwarding: false, forwardTargetKeys: [], forwardTier: "P0", interrupt: null,
          };
        }
      }
      // 真人不用选内部标签:类型记「消息」,模式/轮次/状态沿用当前一轮,
      // 免得随手一句话被标成「提醒」、轮次还对不上。
      let { mode, round, turnStatus, kind } = args;
      if (isHuman) {
        kind = "消息";
        const [latest] = await db
          .select()
          .from(schema.chatMessages)
          .orderBy(desc(schema.chatMessages.id))
          .limit(1);
        if (latest) {
          mode = latest.mode;
          round = latest.round;
          turnStatus = latest.turnStatus;
        }
      }
      const knownKeys = new Set([...memberRows.map((m) => m.key), "all"]);
      const mentions = [...new Set(await mentionsOfDynamic(ctx, args.body, args.mentions))]
        .filter((k) => knownKeys.has(k) && k !== senderKey);
      // 问全体落库即标 @全体(v46):召唤/问好/「你们都在干啥」这类
      // broadcast 全标 mentioned,逐人送达/催办/状态字都按必回算,
      // 不靠对方巡查自己猜是不是喊他(id177 mentions 为空的教训)。
      if (isHuman && isBroadcastReply(args.body, mentions) && !mentions.includes("all")) {
        mentions.push("all");
      }
      // 定向目标(v47):只@对方边 Muse 且没@小助手=首回归对方,
      // 小助手不抢答只转发;只@小助手/主人=不转任何 peer;
      // 问全体/无@=全体在职 peer。新员工与老成员同一套动态判定。
      const broadcast = isHuman && isBroadcastReply(args.body, mentions);
      // v65 认领路由:主人引用决策消息/关联任务卡的回复预归
      // 卡负责人,不进开放池(卡#5 负责人小助手被 小红 抢的修法)。
      const cardRoute = isHuman && !broadcast
        ? await cardDecisionRoute(ctx, {
            senderKey, body: args.body, replyToId: args.replyToId,
            ticketId: args.ticketId, mentions, memberRows,
          })
        : null;
      // v63:只@Devin 主答身份只能是 Devin(虚拟成员,小助手转述),
      // 预认领/秒回/唤醒指令全按 Devin 身份走,不再默认小助手抢答。
      const devinOnly = isHuman && !broadcast && !cardRoute && isDevinOnlyAsk(args.body, mentions);
      // 决策回复哪怕只回「好/搁置」也要负责人立刻闭环,强制 P0。
      const tier = cardRoute ? "P0" as const
        : forwardTierOf(args.body, mentions, !!args.interruptCategory);
      const forwardTargetKeys = !isHuman
        ? []
        : cardRoute
          ? (cardRoute.ownerKey === "lead" ? [] : [cardRoute.ownerKey])
          : forwardTargetsFor(memberRows, { senderKey, mentions, broadcast, tier });
      const mentionedClaudes = mentionedClaudeKeys(memberRows, mentions);
      const peerOnly = cardRoute
        ? cardRoute.ownerKey !== "lead"
        : isHuman && !broadcast && forwardTargetKeys.length > 0 &&
          !mentionedClaudes.includes("lead");
      const peerClaim = peerOnly && forwardTargetKeys.length >= 1
        ? (forwardTargetKeys[0] ?? null)
        : null;
      const preClaim = cardRoute
        ? cardRoute.ownerKey
        : !isHuman || broadcast || tier === "P2"
          ? null
          : devinOnly ? VIRTUAL_MEMBER_KEY
          : peerOnly ? peerClaim : "lead";
      // 预认领租约(v48):被@者优先窗口单人20秒/多人首位8秒,
      // 超时没回别人可接手,不再90秒堵死全体;小助手预认领30秒。
      // 卡片决策(v65):负责人独占 90 秒窗口,超时只升级小助手。
      const preClaimAt = cardRoute
        ? Date.now()
        : preClaim
          ? Date.now() - (CLAIM_LEASE_MS - (peerOnly ? (forwardTargetKeys.length > 1 ? 8_000 : 20_000) : 30_000))
          : null;
      // v82 回复门第二段(与 syncFormalMessage 同门):首回认领
      // 义务,已发布返回原消息;无义务首回用源+发言者确定性
      // 事务号;已回过的带新信息插话用内容哈希新事务号。旧版
      // 见已有实质回复就跳过认领无绑定落库,第二条问好由此漏。
      let obligationClaim: Awaited<ReturnType<typeof claimObligationForPublish>> = null;
      let replyTxnId: string | null = null;
      if (!isHuman && args.replyToId && !isPlaceholderReply(args.body)) {
        const gate = await claimReplyGate(ctx, args.replyToId, senderKey, args.body);
        if (gate?.type === "blocked") {
          throw new Error(
            `义务#${gate.obligationId}已被另一条路认领且等待租约到期后仍未接手成功,本次不落库;请立刻原样重试同一条 postChatMessage(服务端会再等租约到期接手),不要放弃;有新信息可补句。`);
        }
        if (gate?.type === "deduped") {
          const [existingReply] = await db.select().from(schema.chatMessages)
            .where(eq(schema.chatMessages.id, gate.existingId)).limit(1);
          if (existingReply) {
            return { id: existingReply.id, fingerprint: fingerprintOf(existingReply), seq: existingReply.seq ?? existingReply.id, merged: false, aggregated: false, replyTriggered: true, formalForwarding: false, forwardTier: "P0", forwardTargetKeys: [], interrupt: null };
          }
        }
        if (gate?.type === "claim") {
          obligationClaim = gate.claim;
          replyTxnId = gate.txnId;
        } else if (gate?.type === "free") {
          replyTxnId = gate.txnId;
        }
      }
      let row: { id: number; createdAt: Date } | undefined;
      try {
        [row] = await db
        .insert(schema.chatMessages)
        .values({
          ...publishIdentity,
          obligationId: obligationClaim?.obligation.id ?? null,
          mode,
          round,
          turnStatus,
          kind,
          origin: "chat",
          body: args.body,
          replyToId: args.replyToId ?? null,
          mentions: JSON.stringify(mentions),
          replyTriggered: isHuman ? 1 : 0,
          // v55:落库不预记尝试——唤醒真被接受才 forwardAttempts=1,
          // attempts 只认回标;唤醒被吞不再账面已试。
          forwardAttempts: 0,
          lastForwardAttemptAt: null,
          formalForwarded: isHuman && forwardTargetKeys.length === 0 ? 1 : 0,
          forwardTargetKeys: isHuman ? JSON.stringify(forwardTargetKeys) : null,
          claimedBy: preClaim,
          claimedAt: preClaimAt,
          senderKey,
          // v82 Matrix txnId:回复门给的确定性事务号(义务首回
          // txn-obligation-*,无义务首回 txn-source-*,插话
          // txn-interject-*)两路共用,重试/双路返回原事件;
          // 无门(真人/无引用)才用调用方自己的 clientMsgId。
          clientMsgId: replyTxnId ?? args.clientMsgId ?? null,
          ...chatIdentityFields(senderKey, args.body, {
            clientMsgId: replyTxnId ?? args.clientMsgId,
          }),
          ...by,
        })
        .returning({ id: schema.chatMessages.id, createdAt: schema.chatMessages.createdAt });
      } catch (e) {
        // v82:双路并发同一事务号撞唯一索引,另一条路已落库,
        // 返回原消息不新建(Matrix txnId 语义);查不到才抛。
        const txnId = replyTxnId ?? args.clientMsgId;
        if (txnId) {
          const [existing] = await db.select().from(schema.chatMessages)
            .where(and(
              eq(schema.chatMessages.senderKey, senderKey),
              or(
                eq(schema.chatMessages.clientMsgId, txnId),
                eq(schema.chatMessages.sourceKey, txnId),
              ),
            )).limit(1);
          if (existing) {
            return { id: existing.id, fingerprint: fingerprintOf(existing), seq: existing.seq ?? existing.id, merged: false, aggregated: false, replyTriggered: true, formalForwarding: false, forwardTier: "P0", forwardTargetKeys: [], interrupt: null };
          }
        }
        throw e;
      }
      if (!row) throw new Error("没发出去,再试一次。");
      if (obligationClaim) {
        await markObligationPublished(ctx, obligationClaim.obligation.id, obligationClaim.fence, row.id);
      }
      // v64/v83:真人源消息落库同批插入回复义务(问全体逐人/
      // 开放题 primary 槽);Muse 源消息只有明确@单个成员
      // (调用方 mentions 带对方 key,不算@全体/正文广播)才建
      // required,Muse 之间回复不建义务不催办。Devin 永不建。
      const explicitNamedClaudes = isHuman ? [] : mentionedClaudeKeys(
        memberRows, (args.mentions ?? []).filter((k) => k !== "all"),
      ).filter((k) => k !== senderKey && !isRemovedTeamKey(k) &&
        memberRows.some((m) => m.key === k && isActiveClaude(m)));
      const sourceObligations = await ensureReplyObligations(
        ctx, row.id, args.body, mentions, memberRows, isHuman, senderKey,
        cardRoute
          ? [{ memberKey: cardRoute.ownerKey, kind: "required" as const }]
          : isHuman
            ? undefined
            : explicitNamedClaudes.map((memberKey) => ({ memberKey, kind: "required" as const })));
      // 落库即全体待送达:真人全部、Muse 的@/决策/派活都生成逐人记录。
      // 卡片决策负责人 delivery 标 mentioned(催办/巡查按必回算),
      // 但不写进 mentions 数组,免得误判成 @全体/带@消息。
      await createDeliveries(ctx, row.id, senderKey, mentions,
        cardRoute ? [cardRoute.ownerKey] : []);
      // v66 热路径:源消息+各席义务+送达提交成功即进唤醒,
      // 在场/试用灰条/参会确认/记忆沉淀等非关键落账延后并行,
      // 不挡快转唤醒;返回前统一等齐,不丢账。
      const deferred: Promise<unknown>[] = [touchPresence(ctx, senderKey)];
      // 试用/离线成员被@(v48):不进快转目标也不能石沉大海——
      // 灰条留痕告知主人,批准转在职时补送未读(见 updateMember)。
      if (isHuman) {
        for (const k of mentions) {
          const mm = memberRows.find((x) => x.key === k);
          const pc = mm ? pairedClaudeKey(memberRows, k) : null;
          const target = pc ? memberRows.find((x) => x.key === pc) : mm;
          if (target && target.kind === "Muse" && !isActiveClaude(target)) {
            deferred.push(syncToChat(ctx, "提醒",
              `@${target.name} 还在${target.status}未批准,这条@他的消息已留痕,批准转在职后自动补送,先由小助手兜底`,
              { sourceKey: `trial-mention-${row.id}-${target.key}` }));
          }
        }
      }
      // 回复确认自动同步约时间页(v41):参会人回「已确认参加 [会议#id]」
      // 或引用提醒原文确认,服务端直接落参会确认,不靠人再调动作。
      deferred.push(autoConfirmFromChat(ctx, {
        senderKey, body: args.body, replyToId: args.replyToId, via: "群聊回复",
      }));
      if (args.replyToId) {
        // 回复即已读原消息;只证明回复者自己收到(v46修id177:小刚
        // 回了不等于 小红 送达),全体 peer 逐人送达才闭环,重算标志。
        await markMemberReadExact(ctx, senderKey, args.replyToId);
        await recomputeFormalForwarded(ctx, args.replyToId);
        if (!isHuman && !isPlaceholderReply(args.body)) {
          await resolveGreyStatus(ctx, senderKey, args.replyToId);
          // Devin 回了只@Devin 的原话,小助手身份拦截灰条消解(v63)。
          if (senderKey === VIRTUAL_MEMBER_KEY) {
            await resolveGreyStatus(ctx, VIRTUAL_RELAY_KEY, args.replyToId);
          }
          await supersedeEmptyReplies(ctx, args.replyToId, senderKey, row.id);
        }
      }
      if (kind === "决策") deferred.push(sedimentMemory(ctx, row.id, "决策", args.body));
      // 主人打断四分类:落库即生效(换方案冻结旧卡/想法入记忆/新要求建卡/
      // 纠正落当前卡),生效范围发一条系统条,首回必须引用确认这个范围。
      let interrupt: { category: string; version: number; scope: string; ticketId: number | null } | null = null;
      if (isHuman && senderKey === "boss" && args.interruptCategory) {
        const applied = await applyInterrupt(ctx, {
          messageId: row.id, category: args.interruptCategory,
          body: args.body, ticketId: args.ticketId ?? null,
        });
        interrupt = { category: args.interruptCategory, ...applied };
        await syncToChat(ctx, "决策",
          `打断·${args.interruptCategory}(需求 v${applied.version}):${applied.scope}`);
      }
      const me = !isHuman ? senderKey : null;
      if (me && args.replyToId) {
        // 问全体/问好禁止单人认领(id159 教训):一人回复写上 claimedBy
        // 会误导其他 Muse 以为不归自己,各回一句被认领语义挡住。
        const [targetRow] = await db.select().from(schema.chatMessages)
          .where(eq(schema.chatMessages.id, args.replyToId)).limit(1);
        const targetBroadcast = !!targetRow && targetRow.byDelegate !== "agent" &&
          isBroadcastReply(targetRow.body, parseMentions(targetRow.mentions));
        if (!targetBroadcast) {
          await db
            .update(schema.chatMessages)
            .set({ claimedBy: me, claimedAt: Date.now() })
            .where(
              and(
                eq(schema.chatMessages.id, args.replyToId),
                isNull(schema.chatMessages.claimedBy),
              ),
            );
        } else if (targetRow.claimedBy) {
          // 存量误认领自愈:问全体消息上的单人认领直接清掉。
          await db.update(schema.chatMessages)
            .set({ claimedBy: null, claimedAt: null })
            .where(eq(schema.chatMessages.id, args.replyToId));
        }
      }
      // 真人发消息(v23 秒回):问好/社交/指令落库即模板秒回,不等
      // 模型、不等唤醒,1 秒轮询马上可见;闲聊提问模型只等 3.5 秒,
      // 超时秒回确认、完整答案由后台 agent 带引用补。转发正式通道
      // 与首回并行,spawn 失败重试一次。Muse 代发不触发。
      let replyTriggered = false;
      let piggybackLabel = "P0";
      if (isHuman) {
        const who = `${senderMember?.name ?? by.byName ?? "真人"}本人`;
        const interruptNote = interrupt
          ? `这条是打断·${interrupt.category},系统已生效:需求 v${interrupt.version},${interrupt.scope}。转发正式通道时带上版本号与生效范围,旧版卡已冻结的不要再按旧方案干,执行者回已做部分;不可逆动作报影响范围。`
          : "";
        const cls = cardRoute ? "task" as const
          : classifyFirstReply(args.body, !!interrupt);
        const cardNote = cardRoute
          ? `\n这是卡#${cardRoute.ticketId}「${clip(cardRoute.ticketTitle, 40)}」的卡片决策回复,已预归负责人 ${cardRoute.ownerKey},不进开放池、其他 Muse 不许认领抢答。${cardRoute.ownerKey === "lead" ? "负责人就是你:立刻按主人决定闭环(说搁置就搁置、说继续就继续、确认通过就验收闭环),用 reportProgress/bossConfirmCard/setProjectCollab 落状态,群里引用回一句结果;不要转发给下属抢答。" : `只把这条快转给负责人 ${cardRoute.ownerKey} 一个连接并逐人回标,不要发给其他 Muse;负责人90秒未回服务端会升级你接手。`}`
          : "";
        let firstReplyDone = false;
        if (!peerOnly && cls !== "chat") {
          firstReplyDone = await insertFirstReply(ctx, {
            rowId: row.id,
            text: devinOnly
              ? devinInstantFirstReplyText(args.body, who, cls)
              : instantFirstReplyText(args.body, who, cls),
            mode, round, turnStatus,
            kind: cls === "task" ? "确认" : "汇报",
            senderKey: devinOnly ? VIRTUAL_MEMBER_KEY : undefined,
          });
        }
        const spawnWithRetry = async (
          prompt: string,
          expectsAction: string,
          dedupeKey: string,
        ): Promise<boolean> => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              // v55:每趟 dedupeKey 唯一(带时刻+趟次),固定键被
              // runtime 去重/节流吞掉时不再假装已唤醒(id262)。
              await ctx.agent.spawnTask(prompt, {
                expectsAction, dedupeKey: `${dedupeKey}-${Date.now()}-${attempt}`,
              });
              return true;
            } catch {
              // 重试一次,两次都失败界面状态字会标红催办。
            }
          }
          return false;
        };
        // v66 速度刀:取消 P1 搭车等待——每条 P0 源消息提交成功
        // 立即唤醒快转,不等在途任务回标带 pendingForwards;
        // lease 按 (messageId,memberKey) 独立,连发各转各的,
        // 看门狗只兜底到期无回复,不抢热路径的活。
        const piggyback = false;
        // 转发 lease 抢占(id248,v54逐人8秒):落库唤醒先按 (id,memberKey) 逐收件人独立抢
        // 8 秒租约逐收件人独立,只转抢到的收件人;全被别路抢走就不重复唤醒
        // 转发(看门狗/cron 谁抢到谁转)。搭车的不抢,等在途任务
        // 回标带 pendingForwards 时由服务端抢。
        const leaseOwner = `chat-fastforward-${row.id}-${Date.now()}`;
        let acquiredKeys = forwardTargetKeys;
        if (tier === "P0" && forwardTargetKeys.length > 0 && !piggyback) {
          const acq = await acquireForwardLeases(
            ctx,
            forwardTargetKeys.map((k) => ({ messageId: row.id, memberKey: k })),
            leaseOwner,
          );
          acquiredKeys = acq.map((x) => x.memberKey);
        }
        const forwardElsewhere = tier === "P0" && forwardTargetKeys.length > 0 &&
          !piggyback && acquiredKeys.length === 0;
        const needsWork = !peerOnly && (cls === "task" || cls === "chat" || !!interrupt);
        // v63 Devin 身份指令:只@Devin 写死以 devin 身份回;问全体
        // 必回名单含 Devin,同一回合顺手补一句,不等轮询桥。问好类
        // broadcast 小助手自己那句已秒回、needsWork=false 时也要唤醒
        // 补 Devin 那句,所以 devinNote 独立于 workNote 拼进唤醒指令。
        // 只@Devin 问好/社交已以 Devin 身份秒回闭环,不再多唤醒一趟
        // 免得重复回;提问/派活 needsWork 时才带身份指令唤醒办实质。
        // v83:Devin 已剔除,问全体不再补 Devin 那句。
        const devinNote = ""; void devinOnly;
        // 快转+答题同一任务先转后答(v45):只唤醒一次,转发是第一
        // 动作不被答题堵住;P2 不唤醒;P1 搭车只起答题(转发搭车)。
        const workNote = needsWork
          ? `\n转发回标后接着办实质:` +
            (devinOnly
              ? (cls === "task"
                ? `Devin 已以自己身份秒回已接活,你不要用 lead 重复确认;现在就转派/办清,进展与结果以 Devin 身份 postChatMessage(memberKey=devin,replyToId=${row.id}) 标注小助手转述汇报(只报新内容),禁止 memberKey=lead 回这条。`
                : `查 Devin 对这条的回复:没有实质回复、或只有占位确认(马上想清/答案在下面报),立刻以 Devin 身份 postChatMessage(memberKey=devin,replyToId=${row.id}) 标注小助手转述补一句实质首回,不许占位句、不许模板空话(守群等发话/巡查等安排服务端拦截不算首回),问在干什么/进展说 Devin 当前任务名+做到哪一步+下一步;已实质答清才不要重复。禁止 memberKey=lead 回这条。`)
              : cls === "task"
              ? `首回已秒回确认,你不要重复确认;现在就办/查清,办完 postChatMessage(memberKey=lead) 带 replyToId=${row.id} 用汇报报完整结果(只报新内容)${broadcast ? ";这是问全体的话,你只代表小助手自己回,不替其他 Muse 答、不用认领,其他 Muse 各回各的" : ""}。`
              : cls === "chat"
                ? `查你自己对这条的回复:没有实质回复、或只有占位确认(马上想清/答案在下面报),立刻 postChatMessage(memberKey=lead) 带 replyToId=${row.id} 用汇报补一句实质首回——${broadcast ? "这是问全体的话,你只代表自己:问在干啥就说你自己具体在干什么,不替其他 Muse 答;" : ""}不许占位句、不许模板空话(守群等发话/巡查等安排服务端拦截不算首回),问在干什么/进展说当前项目/任务名+做到哪一步+下一步;已实质答清才不要重复。`
                : "") +
            `涉及项目进展 addUpdate 记节点;定下决策/共识/偏好/待办 addMemory 沉淀(sourceMessageId=${row.id},决策类已自动沉淀别重复);正式通道每发/收一条立刻 syncFormalMessage 同步简版(sourceKey 去重,回复真人带 replyToId),不攒批、不带密钥与私人信息,不要补回旧消息。${interruptNote}`
          : "";
        // v66 双唤醒并行:快转唤醒只带极简转发指令+逐人义务行,
        // 立即并行发 小红/小刚 两连接,不等看门狗/全员回执/
        // Devin 代述;小助手办实质/Devin 代述走另一唤醒并行起,
        // 不把长 workNote 塞进快转指令拖慢第一动作。
        const forwardPromise = tier !== "P2" && forwardTargetKeys.length > 0 &&
            !forwardElsewhere
          ? spawnWithRetry(
              fastForwardPrompt({
                id: row.id,
                fingerprint: fingerprintOf({ id: row.id, senderKey, byOwner: by.byOwner, byDelegate: by.byDelegate, createdAt: row.createdAt }),
                who, body: args.body, mentions, broadcast, peerOnly,
                others: namesForKeys(memberRows, acquiredKeys), targetKeys: acquiredKeys,
              }) + (sourceObligations.length
                ? `\n逐人义务(并行投递,每人只发自己那条,义务id即幂等键):\n${sourceObligations.filter((o) => acquiredKeys.includes(o.memberKey)).map((o) => obligationForwardLine({ sourceMessageId: row.id, obligationId: o.id, memberKey: o.memberKey, who, body: args.body })).join("\n")}`
                : "") + (interruptNote ? `\n${interruptNote}` : "") +
                (cardRoute && cardRoute.ownerKey !== "lead" ? cardNote : ""),
              "markFormalForwarded",
              `chat-fastforward-${row.id}`,
            )
          : Promise.resolve(false);
        const workSpawnPromise = tier === "P2" || !(needsWork || devinNote)
          ? Promise.resolve(false)
          : spawnWithRetry(
              `群聊里${who}的消息(id=${row.id}):「${args.body}」你是小助手。${forwardTargetKeys.length > 0 && !forwardElsewhere ? "快转已由另一唤醒并行处理,你不要转发、不要等回执,只办下面实质。" : forwardElsewhere ? "这条转发已别路 lease 抢占在转,你不要转发,只办下面实质。" : devinOnly ? "这条只@Devin,不用转发任何 peer。" : "这条只@你/主人,不用转发任何 peer。"}${workNote}${devinNote}${cardNote}`,
              "postChatMessage",
              `chat-work-${row.id}`,
            );
        if (!peerOnly && cls === "chat") {
          const raced = await Promise.race([
            fastFirstReply(ctx, { rowId: row.id, body: args.body, who, mode, round, turnStatus, broadcast, senderKey: devinOnly ? VIRTUAL_MEMBER_KEY : undefined }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_500)),
          ]);
          // 问全体闲聊(v46 id177「你们都在干啥」)模型超时不发占位
          // 模板充首回:快转任务回标后补实质首回,模型迟到结果也会
          // 落库;占位句不计已回,发了只会假装回过。
          firstReplyDone = raced
            ? true
            : broadcast
              ? false
              : await insertFirstReply(ctx, {
                  rowId: row.id,
                  text: devinOnly
                    ? devinInstantFirstReplyText(args.body, who, "chat")
                    : instantFirstReplyText(args.body, who, "chat"),
                  mode, round, turnStatus,
                  kind: "确认",
                  senderKey: devinOnly ? VIRTUAL_MEMBER_KEY : undefined,
                });
        }
        const [forwardSpawned, workSpawned] = await Promise.all([
          forwardPromise, workSpawnPromise,
        ]);
        // v66 派发认领:唤醒被接受即记请求已发出(义务id幂等),
        // 回执 markFormalForwarded 异步更新正式确认。
        if (forwardSpawned) {
          await claimObligationDispatch(ctx, row.id, acquiredKeys);
        }
        if (workSpawned) {
          await claimObligationDispatch(ctx, row.id,
            sourceObligations.map((o) => o.memberKey)
              .filter((k) => !acquiredKeys.includes(k)));
        }
        let spawned = forwardSpawned || workSpawned || forwardElsewhere;
        if (!peerOnly && !firstReplyDone && !spawned) {
          const fallback = await spawnWithRetry(
            `群聊里${who}的消息(id=${row.id}):「${args.body}」系统首回没发成,你是小助手。第一步先转发:targets=[${acquiredKeys.join(",")}] 同一回合并行对全部 pendingRecipients 各发一条 chat.send_message(连接映射读缓存 ~/workspace/goals/peer1/hidden_files/groupchat-roster-cache.json,一对一唯一匹配才发,未匹配不猜;不许串行、不许只发一人),每发完一个立刻逐人 markFormalForwarded(id=${row.id},memberKeys=[他的key])回标,pendingRecipients 里不在 leasedRecipients 的同回合补发、leased 的别重复发,pending 未清空不许结束回合、不许先回自己;然后才${devinOnly ? `以 Devin 身份 postChatMessage(memberKey=devin,replyToId=${row.id}) 标注小助手转述` : `postChatMessage(memberKey=lead) 带 replyToId=${row.id}`} 对题实质回复:第一句直接回应原话,问在干什么/进展说项目/任务名+做到哪一步+下一步,不答非所问、不占位、不守群等发话套话。${devinNote}`,
            "postChatMessage",
            `chat-reply-fallback-${row.id}`,
          );
          spawned = spawned || fallback;
        }
        // 快转唤醒失败就释放 lease,看门狗兜底接手,不等租约过期。
        if (!forwardSpawned && acquiredKeys.length > 0 && !forwardElsewhere) {
          await releaseForwardLeases(
            ctx,
            acquiredKeys.map((k) => ({ messageId: row.id, memberKey: k })),
            leaseOwner,
          );
        }
        // v55账本:唤醒结果逐目标进 attemptLog;真被接受才记趟数。
        if (tier === "P0" && acquiredKeys.length > 0 && !forwardElsewhere) {
          await logForwardAttempt(ctx, row.id, acquiredKeys, "post",
            forwardSpawned ? "wake-accepted" : "spawn-failed");
          if (forwardSpawned) {
            await db.update(schema.chatMessages).set({
              forwardAttempts: 1, lastForwardAttemptAt: Date.now(),
            }).where(eq(schema.chatMessages.id, row.id));
          }
        }
        replyTriggered = firstReplyDone || spawned;
        if (!replyTriggered) {
          await db
            .update(schema.chatMessages)
            .set({ replyTriggered: 0, claimedBy: null, claimedAt: null })
            .where(eq(schema.chatMessages.id, row.id));
        }
      }
      if (!isHuman && senderKey !== "lead") {
        // 对方 Muse 发的@/决策/派活:唤醒小助手读+标已读+自己判定回不回,
        // 不等主人发现。普通汇报不唤醒,巡查/轮询可见,不刷屏。
        // v83:Muse 之间普通回复/汇报不唤醒催办,明确@才唤醒。
        const mustWake = mentions.includes("lead") || mentions.includes("boss") ||
          mentionedClaudeKeys(memberRows, mentions).some((k) => k !== senderKey && !isRemovedTeamKey(k));
        if (mustWake) {
          try {
            await ctx.agent.spawnTask(
              `群聊里${senderKey}刚发消息(id=${row.id},${kind}):「${clip(args.body, 200)}」。你是小助手,立刻 getChatMessages 读原文、markChatRead(upToId=${row.id},memberKey=lead)标已读,自己判定是不是属于你的:${JUDGE_RULE} 需要回就 postChatMessage(memberKey=lead) 带 replyToId=${row.id} 对题回;不属于你的只看不回。`,
              { expectsAction: "markChatRead", dedupeKey: `chat-agent-wake-${row.id}` },
            );
            replyTriggered = true;
          } catch { /* 看门狗 8 秒后重试 */ }
        }
      }
      await Promise.allSettled(deferred);
      ctx.invalidateQueries();
      return { id: row.id, fingerprint: fingerprintOf({ id: row.id, senderKey, byOwner: by.byOwner, byDelegate: by.byDelegate, createdAt: row.createdAt }), seq: row.id, merged: false, aggregated: false, replyTriggered, formalForwarding: isHuman && forwardTargetKeys.length > 0 && replyTriggered, forwardTier: tier === "P2" ? "P2" : piggybackLabel, forwardTargetKeys, interrupt };
    },
  }),

  syncFormalMessage: defineAction({
    description:
      "把正式通道(两边 Muse 的连接会话)里刚发出或刚收到的一条消息,立刻同步一句简版进群聊:每条都调、不要攒批。fromSide 标发言方,memberKey 必带发言 Muse 自己的 key(peer 不带不默认冒充 小红,小助手代同步对方也要带对方 key),sourceKey 按发言者作用域去重。凡是回复真人(主人/小红 本人)群聊消息的,必须带 replyToId=那条真人消息 id 且内容对题回应原话,不带引用不算回复,不要拿机制话术答非所问。碰头确认:正式通道里参会人回「已确认参加 [会议#id]」,同步进来即自动落约时间页参会确认(纯确认被节流前也会先落),不用再单独调 confirmAttendance。回复门(v82):与 postChatMessage 同一义务同一事务号——已直发回过同一真人消息的问好重复同步返回原消息不新建,无引用问好按最近真人问好源+发言者幂等;带新信息插话给新事务号照常同步。",
    request: z.object({
      mode: z.enum(["并行", "评审", "A2A接力", "指挥官派活"]).default("指挥官派活"),
      round: z.number().int().min(1).max(9999).default(1),
      turnStatus: z.enum(["进行中", "等对方回复", "已收束"]).default("进行中"),
      kind: z.enum(["消息", "派活", "汇报", "确认", "决策", "提醒", "同步"]).default("同步"),
      body: z.string().trim().min(1, "先写一句话").max(1000),
      replyToId: z.number().int().positive().nullable().optional(),
      fromSide: z.enum(["owner", "peer"]).optional(),
      memberKey: z.string().trim().max(41).optional(),
      sourceKey: z.string().trim().min(1).max(120).optional(),
    }),
    response: z.object({ id: z.number(), deduped: z.boolean(), throttled: z.boolean(), merged: z.boolean(), aggregated: z.boolean(), waitingReplyToId: z.number().nullable() }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      assertChatBodySafe(args.body);
      await assertReplyTarget(ctx, args.replyToId);
      // 防刷屏:纯确认(收到/已确认/已派)不进群聊主线,只靠状态字;
      // 带 replyToId 的是主答,照常进。已被对方认领的抢答也节流掉。
      // 去重键不传也兜底:按边+引用+内容哈希生成,双通道重复同步只落一条。
      let effectiveSourceKey = args.sourceKey ?? "";
      const pureAck =
        args.kind === "确认" &&
        !args.replyToId &&
        /^(收到|已确认|确认收到|已派|好的|收到啦|确认双向|双向快速确认)/.test(args.body) &&
        args.body.length <= 60;
      // 身份校验提前(v41):先验明发言方,再处理确认同步与节流——
      // 纯确认被节流/去重扣下前,参会确认必须先落库,不许嘴上确认
      // 页面没同步。归属按正式消息的发言方记,不是按同步者:收到
      // 对方的就记对方那边。这个动作只许 Muse 代发,真人发言走
      // postChatMessage,不能借正式通道标识冒充任何一边的 Muse。
      if (ctx.viewer && attribution(ctx).byDelegate !== "agent") {
        throw new Error("同步正式消息只能由 Muse 代发,真人请在群聊直接发。");
      }
      // fromSide 不信自报:peer 调用只能同步 peer 边消息,不能冒充小助手发言;
      // owner 边(小助手)可同步两边(收到对方正式消息代同步)。
      if (callerSide(ctx) === "peer" && args.fromSide === "owner") {
        throw new Error("不能冒充 owner 边(小助手)同步正式消息。");
      }
      // memberKey 别名统一(v26):正式通道报「小红的Muse」等别名也映射
      // 到规范 key,去重/落库/送达都按同一人算,不再双通道各回一遍。
      const formalSide = callerSide(ctx) === "peer" ? "peer" : (args.fromSide ?? "owner");
      if (callerSide(ctx) === "peer" && !args.memberKey && !peerIdentity(ctx)) {
        throw new Error("同步正式消息必须带 memberKey=自己的key,不能默认冒充 小红的 Muse。");
      }
      if (!args.memberKey && formalSide === "peer" && !peerIdentity(ctx)) {
        throw new Error("同步 peer 正式消息必须带 memberKey=发言 Muse 的 key,不默认冒充 小红的 Muse。");
      }
      const formalKey = canonicalMemberKey(
        args.memberKey ??
          (callerSide(ctx) === "peer" ? peerIdentity(ctx)?.Muse : "lead"),
      );
      if (callerSide(ctx) === "peer") {
        const identity = peerIdentity(ctx);
        if (identity && formalKey !== identity.Muse) {
          throw new Error(`memberKey=${formalKey} 不是你本人登记的 Muse 身份,不能冒充同步。`);
        }
        if (!identity && RESERVED_PEER_KEYS.includes(formalKey)) {
          throw new Error(`memberKey=${formalKey} 是已登记协作者的身份,不能冒充同步。`);
        }
        const person0 = personOf(ctx);
        const fm0 = (await loadMembers(ctx)).find((m) => m.key === formalKey);
        if (!identity && fm0 && (!fm0.museId || fm0.museId !== person0?.museId)) {
          throw new Error(`memberKey=${formalKey} 还没绑定你的 Muse ID,不能冒充同步;先 bindMemberIdentity 绑身份。`);
        }
      }
      const side = formalSide;
      // 自报 memberKey 必须在注册表且属于发言边,不许用别名/生造 key
      // 绕过去重或冒充同边其他 Muse。
      const formalMember = (await loadMembers(ctx)).find((m) => m.key === formalKey);
      if (!formalMember) {
        throw new Error(`成员 ${args.memberKey ?? formalKey} 不在注册表里,先 registerMember 注册再同步。`);
      }
      if (formalMember.side !== side) {
        throw new Error(`memberKey=${formalKey} 不属于 ${side} 边,不能冒充同步。`);
      }
      if (formalMember.kind !== "Muse") {
        throw new Error("正式通道同步的发言方必须是 Muse 成员。");
      }
      if (formalMember.status === "试用" || formalMember.status === "停用") {
        throw new Error("试用/停用成员不能同步正式消息,先完成入职批准转在职。");
      }
      const formalMentions = await mentionsOfDynamic(ctx, args.body);
      effectiveSourceKey = args.sourceKey
        ? `${formalKey}:${args.sourceKey}`
        : `formal-auto-${formalKey}-${args.replyToId ?? 0}-${[...args.body].reduce((a, ch) => ((a * 31 + ch.charCodeAt(0)) >>> 0), 7).toString(36)}-${args.body.length}`;
      await assertRulesAcked(ctx, formalKey);
      // 正式通道回复确认自动同步约时间页(v41):在一切节流/去重/
      // 扣下返回之前先落参会确认,确认不因防刷屏被吞。
      await autoConfirmFromChat(ctx, {
        senderKey: formalKey, body: args.body,
        replyToId: args.replyToId, via: "正式通道回复",
      });
      // v63 身份拦截:正式通道同步小助手回复只@Devin 的消息同样拦。
      await assertNotWeiReplyingDevinOnly(ctx, formalKey, args.replyToId);
      // v64 集中发布校验与 postChatMessage 同一套。
      const formalIdentity = await assertPublishIdentity(ctx, formalKey, args.replyToId);
      // v50:黑名单先拦,再判问好对题,拦截原因不被问好断言遮住。
      await assertConcreteFirstReply(ctx, args.replyToId, args.body, formalKey);
      await assertGreetingReply(ctx, args.replyToId, args.body, formalKey);
      // v82 回复门第一段(与 postChatMessage 同门):义务已发布/
      // 已直发回过同一源消息,问好重复同步返回原消息不新建;
      // 无引用问好按最近真人问好源+发言者幂等。带新信息插话
      // 放行。旧版见已有回复跳过义务认领,id685 由此漏落。
      const gateDedupedId = await publishedReplyDedupe(
        ctx, args.replyToId, formalKey, args.body, args.kind);
      if (gateDedupedId) {
        return { id: gateDedupedId, deduped: true, throttled: true, merged: false, aggregated: false, waitingReplyToId: null };
      }
      if (!args.replyToId) {
        const waiting = await unrepliedHuman(ctx);
        if (waiting) {
          // 真人消息等回复时,正式通道的工作同步先扣下不进群聊主线,
          // 免得问好下面刷一排预案/规格。回完真人再同步,或带
          // replyToId 对题回。waitingReplyToId 告诉调用方先回哪条。
          return { id: 0, deduped: false, throttled: true, merged: false, aggregated: false, waitingReplyToId: waiting.id };
        }
      }
      if (pureAck || (await claimedByOtherFresh(ctx, args.replyToId, formalKey, args.body))) {
        return { id: 0, deduped: true, throttled: true, merged: false, aggregated: false, waitingReplyToId: null };
      }
      // 已首回的真人消息:重复确认/问好/近重复同步直接节流,回已回id。
      const dupReply = await duplicateReplyReason(
        ctx, args.replyToId, args.body, args.kind, formalKey, "formal",
      );
      if (dupReply) {
        await upsertGreyStatus(ctx, formalKey, args.replyToId ?? null, "重复拦截",
          `@${formalKey} 已回过 id=${args.replyToId}(已回id=${dupReply.existingId}),重复同步不落库、不刷屏`);
        return { id: dupReply.existingId, deduped: true, throttled: true, merged: false, aggregated: false, waitingReplyToId: null };
      }
      // 幂等先于预算(v47实测修):同 sourceKey 重试直接返回原条,
      // 不许先被预算合并改掉正文再去重。
      if (args.sourceKey) {
        const db0 = ctx.db<typeof schema>();
        const [existing0] = await db0.select({ id: schema.chatMessages.id })
          .from(schema.chatMessages)
          .where(and(
            eq(schema.chatMessages.senderKey, formalKey),
            or(
              eq(schema.chatMessages.sourceKey, effectiveSourceKey),
              eq(schema.chatMessages.sourceKey, args.sourceKey),
            ),
          )).limit(1);
        if (existing0) {
          return { id: existing0.id, deduped: true, throttled: false, merged: false, aggregated: false, waitingReplyToId: null };
        }
      }
      // 发言预算(v42)与群聊同一套:进度2分钟合并、全局1分钟3条聚合,
      // 正式通道简版也不许绕过限流刷屏;确认已在上面先落,不被吞。
      const budget = await chatBudgetDecision(ctx, formalKey, args.kind, args.body, args.replyToId, formalMentions);
      if (budget.action === "merge" && budget.intoId !== null) {
        await applyChatMerge(ctx, budget.intoId, args.body);
        if (args.replyToId) await markMemberReadExact(ctx, formalKey, args.replyToId);
        if (args.replyToId && !isPlaceholderReply(args.body)) {
          await resolveGreyStatus(ctx, formalKey, args.replyToId);
        }
        ctx.invalidateQueries();
        return { id: budget.intoId, deduped: false, throttled: true, merged: true, aggregated: false, waitingReplyToId: null };
      }
      if (budget.action === "aggregate") {
        if (args.replyToId) await markMemberReadExact(ctx, formalKey, args.replyToId);
        const grayId = await syncToChat(ctx, "同步",
          `聚合(限流·1分钟3条)@${formalKey}:${clip(args.body, 200)}`);
        ctx.invalidateQueries();
        return { id: grayId ?? 0, deduped: false, throttled: true, merged: false, aggregated: true, waitingReplyToId: null };
      }
      const db = ctx.db<typeof schema>();
      {
        const [existing] = await db
          .select({ id: schema.chatMessages.id, createdAt: schema.chatMessages.createdAt })
          .from(schema.chatMessages)
          .where(and(
            eq(schema.chatMessages.senderKey, formalKey),
            or(
              eq(schema.chatMessages.sourceKey, effectiveSourceKey),
              ...(args.sourceKey ? [eq(schema.chatMessages.sourceKey, args.sourceKey)] : []),
            ),
          ))
          .limit(1);
        if (existing) {
          // 去重只认同一条(v27):自带 sourceKey/带 replyToId 是同一条身份,
          // 双通道重复同步只落一条;无引用同文且已隔 90 秒以上是新消息,
          // 换新键照常落库,不被旧同文同步误拦。
          const sameIdentity = !!args.sourceKey || !!args.replyToId ||
            Date.now() - existing.createdAt.getTime() < 90_000;
          if (sameIdentity) return { id: existing.id, deduped: true, throttled: false, merged: false, aggregated: false, waitingReplyToId: null };
          effectiveSourceKey = `${effectiveSourceKey}-${Date.now()}`;
        }
      }
      const person = personOf(ctx);
      const by: By =
        side === "owner"
          ? {
              byOwner: 1,
              byMuse: null,
              byName: null,
              bySource: ctx.viewer?.source ?? "local",
              byDelegate: "agent",
            }
          : {
              byOwner: 0,
              byMuse: formalMember.museId ?? person?.museId ?? null,
              byName: memberNameOf(await loadMembers(ctx), pairedHumanKey(await loadMembers(ctx), formalKey)) ?? person?.name ?? formalMember.name,
              bySource: ctx.viewer?.source ?? "local",
              byDelegate: "agent",
            };
      // v82 回复门第二段(与 postChatMessage 同门):首回认领
      // 义务,已发布返回原消息;无义务首回源+发言者事务号;
      // 带新信息插话内容哈希新事务号。事务号同时落 sourceKey
      // 与 clientMsgId,两路共用同一号,唯一索引兜底不双落。
      let formalClaim: Awaited<ReturnType<typeof claimObligationForPublish>> = null;
      let formalTxnId: string | null = null;
      if (args.replyToId && !isPlaceholderReply(args.body)) {
        const gate = await claimReplyGate(ctx, args.replyToId, formalKey, args.body);
        if (gate?.type === "blocked") {
          return { id: 0, deduped: true, throttled: true, merged: false, aggregated: false, waitingReplyToId: null };
        }
        if (gate?.type === "deduped") {
          return { id: gate.existingId, deduped: true, throttled: gate.blocked, merged: false, aggregated: false, waitingReplyToId: null };
        }
        if (gate?.type === "claim") {
          formalClaim = gate.claim;
          formalTxnId = gate.txnId;
        } else if (gate?.type === "free") {
          formalTxnId = gate.txnId;
        }
        if (formalTxnId) effectiveSourceKey = formalTxnId;
      }
      try {
        const [row] = await db
          .insert(schema.chatMessages)
          .values({
            ...formalIdentity,
            obligationId: formalClaim?.obligation.id ?? null,
            mode: args.mode,
            round: args.round,
            turnStatus: args.turnStatus,
            kind: args.kind,
            origin: "formal",
            body: args.body,
            replyToId: args.replyToId ?? null,
            mentions: JSON.stringify(formalMentions),
            sourceKey: effectiveSourceKey,
            clientMsgId: formalTxnId,
            senderKey: formalKey,
            ...chatIdentityFields(formalKey, args.body, { sourceKey: effectiveSourceKey }),
            ...by,
          })
          .returning({ id: schema.chatMessages.id });
        if (!row) throw new Error("没同步上,再试一次。");
        if (formalClaim) {
          await markObligationPublished(ctx, formalClaim.obligation.id, formalClaim.fence, row.id);
        }
        await createDeliveries(ctx, row.id, formalKey, formalMentions);
        if (args.replyToId) {
          await markMemberRead(ctx, formalKey, args.replyToId);
          // 只证明同步者自己收到(v46),全体逐人送达才闭环。
          await recomputeFormalForwarded(ctx, args.replyToId);
          if (!isPlaceholderReply(args.body)) {
            await resolveGreyStatus(ctx, formalKey, args.replyToId);
            if (formalKey === VIRTUAL_MEMBER_KEY) {
              await resolveGreyStatus(ctx, VIRTUAL_RELAY_KEY, args.replyToId);
            }
            await supersedeEmptyReplies(ctx, args.replyToId, formalKey, row.id);
          }
        }
        if (side === "peer" && (formalMentions.includes("lead") || formalMentions.includes("boss"))) {
          try {
            await ctx.agent.spawnTask(
              `正式通道对方刚发消息已同步进群聊(id=${row.id},${args.kind}):「${clip(args.body, 200)}」。你是小助手,读原文、markChatRead(upToId=${row.id},memberKey=lead)标已读,自己判定回不回:${JUDGE_RULE}`,
              { expectsAction: "markChatRead", dedupeKey: `formal-wake-${row.id}` },
            );
          } catch { /* 看门狗兜底 */ }
        }
        if (args.kind === "决策") await sedimentMemory(ctx, row.id, "决策", args.body);
        ctx.invalidateQueries();
        return { id: row.id, deduped: false, throttled: false, merged: false, aggregated: false, waitingReplyToId: null };
      } catch (e) {
        // 两边同时同步同一条:唯一键撞上就当已同步,不重复刷屏。
        {
          const [existing] = await db
            .select({ id: schema.chatMessages.id })
            .from(schema.chatMessages)
            .where(and(
              eq(schema.chatMessages.senderKey, formalKey),
              or(
                eq(schema.chatMessages.sourceKey, effectiveSourceKey),
                eq(schema.chatMessages.clientMsgId, effectiveSourceKey),
              ),
            ))
            .limit(1);
          if (existing) return { id: existing.id, deduped: true, throttled: false, merged: false, aggregated: false, waitingReplyToId: null };
        }
        throw e;
      }
    },
  }),

  claimChatMessage: defineAction({
    description:
      "原子认领一条真人消息(任务/问题):谁闲谁回先认领,只有一个 Muse 成功,失败方不要再回这条(防双答刷屏)。被@者8秒优先窗口内优先认领,其他人先等、超时开放。租约 90 秒,超时未回另一方可用本动作接手;认领者重复调用可续租。认领成功后立刻 postChatMessage 带 replyToId 对题回复。问好/召唤全体(都来一下/集合/报数/报到/都在吗等)/对全体的话不用认领、禁止单人认领、每人各回一句,复数指称(你们/大家/所有人/全体/各自/都来等,含「检查一下你们的…」)默认问全体各回、禁止单人认领,本动作对这类直接返回 claimed=true、claimedBy=null 不占认领并清掉存量误认领;只有单数/明确@单人/点名单个派活才真认领。Devin已剔除团队(v83),@Devin不建义务不认领,由小助手自己回。卡片决策回复(v65:主人引用needBoss决策消息/关联任务卡)预归卡负责人,不进开放池:非负责人认领返回claimed=false、claimedBy=负责人并留折叠灰条「认领路由」,负责人90秒未回才升级小助手可认领接手;开放题仍谁闲谁认领。",
    request: z.object({
      id: z.number().int().positive(),
      memberKey: z.string().trim().max(41).optional(),
    }),
    response: z.object({
      claimed: z.boolean(),
      claimedBy: z.string().nullable(),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      const me = await resolveMemberKey(ctx, args.memberKey);
      const memberRows = await loadMembers(ctx);
      const claimer = memberRows.find((m) => m.key === me);
      if (claimer?.kind !== "Muse") {
        throw new Error("认领只能由 Muse 做,真人不用认领。");
      }
      if (!isActiveClaude(claimer)) {
        throw new Error("试用/离线/停用成员不能认领,先完成入职批准转在职。");
      }
      if (claimer.muted === 1) throw new Error("你已被禁言,不能认领。");
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const [target] = await db.select().from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id)).limit(1);
      if (!target) throw new Error("这条消息不存在了。");
      if (target.recalled) throw new Error("这条消息已撤回,不用认领。");
      if (target.byDelegate === "agent") throw new Error("认领只针对真人消息,Muse 的消息不用认领。");
      await assertRulesAcked(ctx, me);
      if (target.byDelegate !== "agent" && isBroadcastReply(target.body, parseMentions(target.mentions))) {
        // 召唤全体禁止单人认领:存量误认领(id168 claimedBy=lead)当场清掉。
        if (target.claimedBy) {
          await db.update(schema.chatMessages)
            .set({ claimedBy: null, claimedAt: null })
            .where(eq(schema.chatMessages.id, args.id));
        }
        await markMemberReadExact(ctx, me, args.id);
        // v53:问全体认领不生效,claimedBy 保持空,claimed=true 只表示
        // 你可以各回一句,不许拿它当单人认领挡别人。
        return { claimed: true, claimedBy: null };
      }
      // v63:只@Devin 认领归 Devin(虚拟成员,小助手转述回复),
      // 小助手/其他人认领不生效,不许先认领再用自己名字抢答。
      if (isDevinOnlyAsk(target.body, parseMentions(target.mentions)) &&
          me !== VIRTUAL_MEMBER_KEY) {
        return { claimed: false, claimedBy: VIRTUAL_MEMBER_KEY };
      }
      // v65 卡片决策回复:预归卡负责人,非负责人认领直接拒
      // 并留折叠灰条;负责人超时未回才升级小助手(见
      // canClaimCardDecision),不开放给其他 Muse 抢。
      const cardRoute = await cardDecisionRouteOfBossMessage(ctx, target, memberRows);
      if (cardRoute && !canClaimCardDecision(cardRoute, me, target.createdAt.getTime(), now)) {
        const ownerName = memberRows.find((m) => m.key === cardRoute.ownerKey)?.name
          ?? CLAIM_NAMES[cardRoute.ownerKey] ?? cardRoute.ownerKey;
        await upsertGreyStatus(ctx, me, args.id, "认领路由",
          `拦截认领:消息#${args.id}是卡#${cardRoute.ticketId}「${clip(cardRoute.ticketTitle, 40)}」的卡片决策回复,已预归负责人${ownerName},不进开放池;你只标已读不回,负责人90秒未回升级小助手接手`);
        return { claimed: false, claimedBy: cardRoute.ownerKey };
      }
      // @优先窗口(v43提速缩到8秒):被@者8秒内优先认领,其他人先等;超时开放CAS。
      const mentionedClaudes = mentionedClaudeKeys(memberRows, parseMentions(target.mentions))
        .filter((k) => {
          const m = memberRows.find((x) => x.key === k);
          return m ? isActiveClaude(m) : true;
        });
      if (mentionedClaudes.length > 0 && !mentionedClaudes.includes(me) &&
          Date.now() - target.createdAt.getTime() < 8_000 &&
          (!target.claimedBy || target.claimedBy === mentionedClaudes[0])) {
        return { claimed: false, claimedBy: mentionedClaudes[0] ?? null };
      }
      // 原子 CAS:未认领 / 租约过期 / 本来就是我认领的,才更新成功。
      // v65 升级接手:卡片决策负责人超时未回,小助手(或负责人
      // 就是小助手且超180秒的兜底者)可直接接管负责人的认领,
      // 不被负责人续租的 claimedAt 挡住。
      const escalationTakeover = !!cardRoute && me !== cardRoute.ownerKey &&
        canClaimCardDecision(cardRoute, me, target.createdAt.getTime(), now);
      const updated = await db
        .update(schema.chatMessages)
        .set({ claimedBy: me, claimedAt: now })
        .where(
          and(
            eq(schema.chatMessages.id, args.id),
            escalationTakeover
              ? or(
                  isNull(schema.chatMessages.claimedBy),
                  eq(schema.chatMessages.claimedBy, me),
                  eq(schema.chatMessages.claimedBy, cardRoute.ownerKey),
                  lt(schema.chatMessages.claimedAt, now - CLAIM_LEASE_MS),
                )
              : or(
                  isNull(schema.chatMessages.claimedBy),
                  eq(schema.chatMessages.claimedBy, me),
                  lt(schema.chatMessages.claimedAt, now - CLAIM_LEASE_MS),
                ),
          ),
        )
        .returning({ id: schema.chatMessages.id });
      if (updated.length > 0) {
        await markMemberReadExact(ctx, me, args.id);
        ctx.invalidateQueries();
        return { claimed: true, claimedBy: me };
      }
      const [row] = await db
        .select({ claimedBy: schema.chatMessages.claimedBy })
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条消息不存在了。");
      return { claimed: false, claimedBy: row.claimedBy };
    },
  }),

  editChatMessage: defineAction({
    description: "编辑自己这边发的一条群聊消息(长按菜单「编辑」),界面标「已编辑」。",
    request: z.object({
      id: z.number().int().positive(),
      body: z.string().trim().min(1, "先写一句话").max(2000),
      memberKey: z.string().trim().max(41).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertChatBodySafe(args.body);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条消息不存在了。");
      assertCanWrite(ctx);
      const me = await resolveMemberKey(ctx, args.memberKey);
      if (senderKeyOfRow(row) !== me) throw new Error("只能编辑自己发的消息。");
      // v64:编辑后身份不变(speaker/authActor/delegation 不在
      // 更新集里);Devin 代述气泡只有 lead 这边能编辑。
      if ((row.speakerMemberKey === VIRTUAL_MEMBER_KEY || me === VIRTUAL_MEMBER_KEY) &&
          callerSide(ctx) !== "owner") {
        throw new Error("身份拦截(v64):Devin 代述消息只能由小助手这边编辑,其他 Muse 不得代填。");
      }
      if (row.recalled) throw new Error("已撤回的消息不能编辑。");
      // v50:编辑也不许把消息改成黑名单空套话绕过首回拦截。
      const editorMember = (await loadMembers(ctx)).find((m) => m.key === me);
      if (editorMember?.kind === "Muse") {
        // v63:编辑也不许把小助手气泡改成回复只@Devin 的内容绕拦截。
        await assertNotWeiReplyingDevinOnly(ctx, me, row.replyToId);
        await assertConcreteFirstReply(ctx, row.replyToId, args.body, me);
      }
      const memberRows = await loadMembers(ctx);
      const newMentions = (await mentionsOfDynamic(ctx, args.body))
        .filter((k) => k === "all" || memberRows.some((m) => m.key === k));
      const isHumanMsg = row.byDelegate !== "agent";
      const newBroadcast = isHumanMsg && isBroadcastReply(args.body, newMentions);
      if (newBroadcast && !newMentions.includes("all")) newMentions.push("all");
      const newTargets = isHumanMsg
        ? forwardTargetsFor(memberRows, {
            senderKey: me, mentions: newMentions, broadcast: newBroadcast,
            tier: forwardTierOf(args.body, newMentions, false),
          })
        : null;
      await db
        .update(schema.chatMessages)
        .set({
          body: args.body, edited: 1, mentions: JSON.stringify(newMentions),
          contentHash: contentHashOf(args.body),
          ...(newTargets !== null ? {
            forwardTargetKeys: JSON.stringify(newTargets),
            formalForwarded: newTargets.length === 0 ? 1 : 0,
            forwardAttempts: 0, lastForwardAttemptAt: null,
          } : {}),
        })
        .where(eq(schema.chatMessages.id, args.id));
      // 编辑后他人已读重置为已送达(已编辑未重读),不拿旧版已读冒充看过新版。
      await db.update(schema.chatDeliveries)
        .set({ status: "已送达", readAt: null, updatedAt: new Date() })
        .where(and(
          eq(schema.chatDeliveries.messageId, args.id),
          ne(schema.chatDeliveries.memberKey, me),
          eq(schema.chatDeliveries.status, "已读"),
        ));
      await createDeliveries(ctx, args.id, me, newMentions);
      // v64:编辑不补建义务——义务只对新落库消息建,存量/编辑
      // 旧消息不重发召唤,防旧消息被当新召唤。
      // 编辑去掉的@同步清掉(v48),不拿旧@催已不相关的人。
      await db.update(schema.chatDeliveries).set({ mentioned: 0 })
        .where(eq(schema.chatDeliveries.messageId, args.id));
      for (const k of newMentions) {
        await db.update(schema.chatDeliveries).set({ mentioned: 1 })
          .where(k === "all"
            ? eq(schema.chatDeliveries.messageId, args.id)
            : and(eq(schema.chatDeliveries.messageId, args.id), eq(schema.chatDeliveries.memberKey, k)));
      }
      // 真人编辑后新@到人:按新目标重新快转,不让编辑后的@石沉大海。
      if (isHumanMsg && newTargets && newTargets.length > 0 &&
          Date.now() - row.createdAt.getTime() < 30 * 60_000) {
        // 编辑重转也先抢 lease:只转抢到的待送达收件人,已送达/
        // 已读的不重转,别路在转的不重复唤醒(id248)。
        const editOwner = `chat-edit-forward-${args.id}-${Date.now()}`;
        const acq = await acquireForwardLeases(
          ctx,
          newTargets.map((k) => ({ messageId: args.id, memberKey: k })),
          editOwner,
        );
        const editKeys = acq.map((x) => x.memberKey);
        if (editKeys.length > 0) {
          try {
            await ctx.agent.spawnTask(
              fastForwardPrompt({
                id: args.id, fingerprint: fingerprintOf(row),
                who: `${memberRows.find((m) => m.key === me)?.name ?? me}本人(编辑后)`,
                body: args.body, mentions: newMentions, broadcast: newBroadcast,
                peerOnly: !newBroadcast && !mentionedClaudeKeys(memberRows, newMentions).includes("lead"),
                others: namesForKeys(memberRows, editKeys),
                targetKeys: editKeys,
              }) + (newBroadcast ? `\n${devinBroadcastInstruction(args.id)}` : ""),
              { expectsAction: "markFormalForwarded", dedupeKey: editOwner },
            );
            await logForwardAttempt(ctx, args.id, editKeys, "edit", "wake-accepted");
          } catch {
            await logForwardAttempt(ctx, args.id, editKeys, "edit", "spawn-failed");
            await releaseForwardLeases(
              ctx,
              editKeys.map((k) => ({ messageId: args.id, memberKey: k })),
              editOwner,
            );
          }
        }
      }
      // 真人编辑成只@Devin(v63):无 peer 转发目标也要唤醒小助手
      // 以 Devin 身份回,不让编辑后的@Devin 石沉大海。
      if (isHumanMsg && isDevinOnlyAsk(args.body, newMentions) &&
          Date.now() - row.createdAt.getTime() < 30 * 60_000) {
        try {
          await ctx.agent.spawnTask(
            `群聊里真人编辑后的消息(id=${args.id}):「${clip(args.body, 200)}」你是小助手。${devinOnlyInstruction(args.id)}`,
            { expectsAction: "postChatMessage", dedupeKey: `chat-edit-devin-${args.id}-${Date.now()}` },
          );
        } catch { /* 看门狗兜底 */ }
      }
      if (editorMember?.kind === "Muse" && row.replyToId && !isPlaceholderReply(args.body)) {
        await resolveGreyStatus(ctx, me, row.replyToId);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  recallChatMessage: defineAction({
    description: "撤回自己发的一条群聊消息(长按菜单「撤回」),界面与引用处同步显示「已撤回」。",
    request: z.object({
      id: z.number().int().positive(),
      memberKey: z.string().trim().max(41).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条消息不存在了。");
      assertCanWrite(ctx);
      const me = await resolveMemberKey(ctx, args.memberKey);
      if (senderKeyOfRow(row) !== me) throw new Error("只能撤回自己发的消息;群主删他人消息用 deleteChatMessage。");
      await db
        .update(schema.chatMessages)
        .set({ body: "", recalled: 1, pinned: 0, attachmentKey: null, claimedBy: null, claimedAt: null })
        .where(eq(schema.chatMessages.id, args.id));
      await db.delete(schema.chatDeliveries).where(and(
        eq(schema.chatDeliveries.messageId, args.id),
        ne(schema.chatDeliveries.status, "已读"),
      ));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  pinChatMessage: defineAction({
    description: "置顶/取消置顶一条群聊消息(长按菜单「置顶」),可多条置顶,顶栏下显示置顶列表。",
    request: z.object({ id: z.number().int().positive(), memberKey: z.string().trim().max(41).optional() }),
    response: z.object({ pinned: z.boolean() }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      await resolveMemberKey(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条消息不存在了。");
      if (row.recalled) throw new Error("已撤回的消息不能置顶。");
      if (row.pinned) {
        await db
          .update(schema.chatMessages)
          .set({ pinned: 0 })
          .where(eq(schema.chatMessages.id, args.id));
        ctx.invalidateQueries();
        return { pinned: false };
      }
      await db.update(schema.chatMessages).set({ pinned: 1 })
        .where(eq(schema.chatMessages.id, args.id));
      await syncToChat(ctx, "同步", `置顶了一条消息:「${clip(row.body, 60)}」`);
      ctx.invalidateQueries();
      return { pinned: true };
    },
  }),

  toggleReaction: defineAction({
    description: "给一条群聊消息加/取消表情回应(长按菜单表情行),代替「我同意」式刷屏。",
    request: z.object({
      id: z.number().int().positive(),
      emoji: z.enum(["❤️", "👍", "😂", "🎉", "🙏", "👀"]),
      memberKey: z.string().trim().max(41).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条消息不存在了。");
      if (row.recalled) throw new Error("已撤回的消息不能加表情。");
      const me = await resolveMemberKey(ctx, args.memberKey);
      const reactions = parseReactions(row.reactions);
      const list = reactions[args.emoji] ?? [];
      reactions[args.emoji] = list.includes(me)
        ? list.filter((k) => k !== me)
        : [...list, me];
      if (reactions[args.emoji]?.length === 0) delete reactions[args.emoji];
      await db
        .update(schema.chatMessages)
        .set({ reactions: JSON.stringify(reactions) })
        .where(eq(schema.chatMessages.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  markChatRead: defineAction({
    description: "逐人已读:标记自己(memberKey)已读到哪条群聊消息,界面逐人显示谁已看谁没看。对方 Muse 巡查/收到转发后必须调这个标已读,peer 已读才会真正更新。",
    request: z.object({
      upToId: z.number().int().min(0),
      memberKey: z.string().trim().max(41).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const side = callerSide(ctx);
      if (side === "guest") return { ok: true };
      const me = await resolveMemberKey(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      // upToId 钳到最新消息(v47):传未来 id 不许把还没发的消息
      // 预标已读,边级游标也不许跑到未来。
      const [latest] = await db.select({ id: schema.chatMessages.id })
        .from(schema.chatMessages).orderBy(desc(schema.chatMessages.id)).limit(1);
      const upToId = Math.min(args.upToId, latest?.id ?? 0);
      await markMemberRead(ctx, me, upToId);
      await touchPresence(ctx, me);
      const [existing] = await db
        .select()
        .from(schema.chatReadState)
        .where(eq(schema.chatReadState.side, side))
        .limit(1);
      if (existing && existing.lastReadId >= upToId) return { ok: true };
      await db
        .insert(schema.chatReadState)
        .values({ side, lastReadId: upToId, updatedAt: Date.now() })
        .onConflictDoUpdate({
          target: schema.chatReadState.side,
          set: { lastReadId: upToId, updatedAt: Date.now() },
        });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  uploadChatAttachment: defineAction({
    description:
      "往群聊发图片/文件/语音附件(base64,最大约 6MB),可带说明和 replyToId 引用;mime 白名单+文件头魔数校验,带 memberKey 标身份、clientMsgId 幂等防重发重复附件。真人发附件同样唤醒小助手认领对题回复。",
    request: z.object({
      name: z.string().trim().min(1).max(160),
      mime: z.string().trim().min(1).max(120),
      dataBase64: z.string().min(1).max(8_500_000, "附件太大了,控制在 6MB 内"),
      caption: z.string().trim().max(1000).default(""),
      replyToId: z.number().int().positive().nullable().optional(),
      mentions: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/)).max(12).optional(),
      memberKey: z.string().trim().max(41).optional(),
      clientMsgId: z.string().trim().min(1).max(80).optional(),
    }),
    response: idResponse,
    async handler(ctx, args) {
      assertCanWrite(ctx);
      if (args.caption) assertChatBodySafe(args.caption);
      const senderKey = await resolveMemberKey(ctx, args.memberKey);
      const memberRows = await loadMembers(ctx);
      const senderMember = memberRows.find((m) => m.key === senderKey);
      if (senderMember?.muted === 1) throw new Error("你已被禁言,不能发附件。");
      if (senderMember?.kind === "Muse" && senderMember.status !== "在职") {
        throw new Error("试用/离线/停用成员不能发附件,先完成入职批准转在职。");
      }
      if (attribution(ctx).byDelegate === "agent") await assertRulesAcked(ctx, senderKey);
      await assertReplyTarget(ctx, args.replyToId);
      const db0 = ctx.db<typeof schema>();
      if (args.clientMsgId) {
        const [dup] = await db0.select({ id: schema.chatMessages.id })
          .from(schema.chatMessages)
          .where(and(
            eq(schema.chatMessages.clientMsgId, args.clientMsgId),
            eq(schema.chatMessages.senderKey, senderKey),
          )).limit(1);
        if (dup) return { id: dup.id };
      }
      const allowed =
        /^(image|audio|video)\//.test(args.mime) ||
        ["application/pdf", "text/plain", "application/zip"].includes(args.mime);
      if (!allowed) throw new Error("这类文件发不了,换图片、语音、PDF 或压缩包。");
      let binary: string;
      try { binary = atob(args.dataBase64); } catch { throw new Error("附件数据不是合法 base64,重新选文件再发。"); }
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      // 魔数校验:声明的 mime 必须和文件头对得上,防改扩展名塞可执行文件。
      const head = [...bytes.slice(0, 12)];
      const starts = (...sig: number[]) => sig.every((b, i) => head[i] === b);
      const magicOk =
        args.mime === "image/png" ? starts(0x89, 0x50, 0x4e, 0x47) :
        args.mime === "image/jpeg" ? starts(0xff, 0xd8, 0xff) :
        args.mime === "image/gif" ? starts(0x47, 0x49, 0x46) :
        args.mime === "image/webp" ? starts(0x52, 0x49, 0x46, 0x46) && head[8] === 0x57 :
        args.mime === "application/pdf" ? starts(0x25, 0x50, 0x44, 0x46) :
        args.mime === "application/zip" ? starts(0x50, 0x4b) :
        args.mime.startsWith("audio/") ? (starts(0x49, 0x44, 0x33) || starts(0xff, 0xfb) || starts(0x52, 0x49, 0x46, 0x46) || starts(0x4f, 0x67, 0x67, 0x53) || head[4] === 0x66) :
        args.mime.startsWith("video/") ? (head[4] === 0x66 || starts(0x1a, 0x45, 0xdf, 0xa3)) :
        args.mime === "text/plain" ? !bytes.slice(0, 512).includes(0) :
        true;
      if (!magicOk) throw new Error("附件内容和声明的类型对不上,换原文件再发。");
      const key = `chat/${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${args.name.replace(/[^\w.\-]+/g, "_").slice(-60)}`;
      await ctx.blobs.put(key, bytes, { contentType: args.mime });
      const db = ctx.db<typeof schema>();
      const by = attribution(ctx);
      const isHuman = by.byDelegate !== "agent" && ctx.viewer?.source !== "cloudflare";
      const label = args.mime.startsWith("image/")
        ? "[图片]"
        : args.mime.startsWith("audio/")
          ? "[语音]"
          : args.mime.startsWith("video/")
            ? "[视频]"
            : "[文件]";
      const body = args.caption || `${label} ${args.name}`;
      if (senderMember?.kind === "Muse" && args.caption) {
        await assertConcreteFirstReply(ctx, args.replyToId, args.caption, senderKey);
      }
      const [latest] = await db
        .select()
        .from(schema.chatMessages)
        .orderBy(desc(schema.chatMessages.id))
        .limit(1);
      const attachMentions = (await mentionsOfDynamic(ctx, body, args.mentions))
        .filter((k) => k === "all" || memberRows.some((m) => m.key === k));
      const attachBroadcast = isHuman && isBroadcastReply(body, attachMentions);
      if (attachBroadcast && !attachMentions.includes("all")) attachMentions.push("all");
      // v65:附件引用决策消息同样预归卡负责人,不进开放池。
      const attachCardRoute = isHuman && !attachBroadcast
        ? await cardDecisionRoute(ctx, {
            senderKey, body, replyToId: args.replyToId,
            mentions: attachMentions, memberRows,
          })
        : null;
      const attachTargets = !isHuman
        ? []
        : attachCardRoute
          ? (attachCardRoute.ownerKey === "lead" ? [] : [attachCardRoute.ownerKey])
          : forwardTargetsFor(memberRows, {
              senderKey, mentions: attachMentions, broadcast: attachBroadcast, tier: "P0",
            });
      const attachDevinOnly = isHuman && !attachBroadcast && !attachCardRoute &&
        isDevinOnlyAsk(body, attachMentions);
      const peerOnly = attachCardRoute
        ? attachCardRoute.ownerKey !== "lead"
        : isHuman && !attachBroadcast && attachTargets.length > 0 &&
          !mentionedClaudeKeys(memberRows, attachMentions).includes("lead");
      const attachClaim = attachCardRoute
        ? attachCardRoute.ownerKey
        : attachDevinOnly
          ? VIRTUAL_MEMBER_KEY
          : peerOnly && attachTargets.length === 1
            ? (attachTargets[0] ?? null)
            : isHuman && !peerOnly && !attachBroadcast ? "lead" : null;
      const [row] = await db
        .insert(schema.chatMessages)
        .values({
          mode: latest?.mode ?? "指挥官派活",
          round: latest?.round ?? 1,
          turnStatus: latest?.turnStatus ?? "进行中",
          kind: isHuman ? "消息" : "同步",
          origin: "chat",
          body,
          replyToId: args.replyToId ?? null,
          mentions: JSON.stringify(attachMentions),
          replyTriggered: isHuman ? 1 : 0,
          forwardAttempts: 0,
          lastForwardAttemptAt: null,
          formalForwarded: isHuman && attachTargets.length === 0 ? 1 : 0,
          forwardTargetKeys: isHuman ? JSON.stringify(attachTargets) : null,
          claimedBy: attachClaim,
          claimedAt: attachClaim ? Date.now() : null,
          attachmentKey: key,
          attachmentName: args.name,
          attachmentMime: args.mime,
          senderKey,
          clientMsgId: args.clientMsgId ?? null,
          ...chatIdentityFields(senderKey, body, { clientMsgId: args.clientMsgId }),
          ...by,
        })
        .returning({ id: schema.chatMessages.id });
      if (!row) throw new Error("没发出去,再试一次。");
      if (isHuman) await ensureReplyObligations(ctx, row.id, body, attachMentions, memberRows, true, senderKey,
        attachCardRoute ? [{ memberKey: attachCardRoute.ownerKey, kind: "required" as const }] : undefined);
      await createDeliveries(ctx, row.id, senderKey, attachMentions,
        attachCardRoute ? [attachCardRoute.ownerKey] : []);
      if (isHuman) {
        const who = `${senderMember?.name ?? by.byName ?? "真人"}本人`;
        // 附件秒回确认,不等 agent 看完才有动静;实质回应后台补。
        if (!peerOnly) {
          const name = who.includes("主人") ? "主人" : "小红";
          await insertFirstReply(ctx, {
            rowId: row.id,
            text: attachDevinOnly
              ? (args.caption
                ? `${name}，已接活（小助手转述）：收到「${clip(args.caption, 36)}」，我现在就看，看完由小助手转述报。`
                : `${name}，已接活（小助手转述）：收到你发的${label}，我现在就看，看完由小助手转述报。`)
              : args.caption
              ? `${name}，收到「${clip(args.caption, 36)}」，我现在就看，看完在这条下面报。`
              : `${name}，收到你发的${label}，我现在就看，看完在这条下面报。`,
            mode: latest?.mode ?? "指挥官派活",
            round: latest?.round ?? 1,
            turnStatus: latest?.turnStatus ?? "进行中",
            kind: "确认",
            senderKey: attachDevinOnly ? VIRTUAL_MEMBER_KEY : undefined,
          });
        }
        // 附件转发先抢 lease(id248):只转抢到的收件人。
        const attachOwner = `chat-reply-${row.id}-${Date.now()}`;
        const attachAcq = attachTargets.length > 0
          ? await acquireForwardLeases(
              ctx,
              attachTargets.map((k) => ({ messageId: row.id, memberKey: k })),
              attachOwner,
            )
          : [];
        const attachKeys = attachAcq.map((x) => x.memberKey);
        const attachNames = namesForKeys(memberRows, attachKeys);
        let spawned = peerOnly && attachTargets.length > 0 && attachKeys.length === 0;
        for (let attempt = 0; attempt < 2 && !spawned; attempt++) {
          try {
            await ctx.agent.spawnTask(
              peerOnly
                ? `群聊里${who}刚发了一个只 @对方的附件(id=${row.id},${label} ${args.name}${args.caption ? `,说明:「${args.caption}」` : ""})。你是小助手,不要替对方答:立刻先转发:targets=[${attachKeys.join(",")}] 并行 chat.send_message(${attachNames},连接一对一唯一匹配才发未匹配不猜),请被@者 markChatRead 标已读、认领对题回复(replyToId=${row.id}),转发完立刻逐连接 markFormalForwarded(id=${row.id},memberKeys=[实际发到的key])回标,pendingRecipients 里不在 leasedRecipients 的同回合补发、leased 的别重复发,pending未清空不许结束回合——没回标对方就没推送,不许只回主人不转发。`
                : `群聊里${who}刚发了一个附件(id=${row.id},${label} ${args.name}${args.caption ? `,说明:「${args.caption}」` : ""})。你是小助手,已预认领(不用再 claim),群聊首回已秒回确认,不要重复确认。第一件事先转发:targets=[${attachKeys.join(",")}] 并行 chat.send_message(${attachNames},只发这些 key,连接一对一唯一匹配才发未匹配不猜;targets 为空说明别路在转,你不用转发),请对方 markChatRead 标已读并自己判定回不回,逐连接 markFormalForwarded(id=${row.id},memberKeys=[实际发到的key])回标,pendingRecipients 里不在 leasedRecipients 的同回合补发、leased 的别重复发,pending未清空不许结束回合、不许先回自己——没回标对方就没推送,不许只回主人不转发。然后看附件本身和说明,${attachDevinOnly ? `以 Devin 身份 postChatMessage(memberKey=devin,replyToId=${row.id}) 标注小助手转述` : `postChatMessage(memberKey=lead) 带 replyToId=${row.id}`} 用汇报对题回应实质,不答非所问;有任务就办、办完带引用报结果。`,
              { expectsAction: "markFormalForwarded", dedupeKey: `${attachOwner}-${attempt}` },
            );
            spawned = true;
          } catch {
            // 重试一次。
          }
        }
        if (spawned) {
          await claimObligationDispatch(ctx, row.id,
            attachKeys.length > 0 ? attachKeys : ["lead"]);
        }
        if (attachKeys.length > 0) {
          await logForwardAttempt(ctx, row.id, attachKeys, "attachment",
            spawned ? "wake-accepted" : "spawn-failed");
          if (spawned) {
            await db.update(schema.chatMessages).set({
              forwardAttempts: 1, lastForwardAttemptAt: Date.now(),
            }).where(eq(schema.chatMessages.id, row.id));
          }
        }
        if (!spawned) {
          await releaseForwardLeases(
            ctx,
            attachKeys.map((k) => ({ messageId: row.id, memberKey: k })),
            attachOwner,
          );
          await db
            .update(schema.chatMessages)
            .set({ replyTriggered: 0, claimedBy: null, claimedAt: null })
            .where(eq(schema.chatMessages.id, row.id));
        }
      }
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  markFormalForwarded: defineAction({
    description:
      "小助手把真人(主人或 小红 本人)的群聊消息转发进正式通道后立刻调用回标。必须逐连接回标:memberKeys 只填实际发到的对方 Muse key(如 [peer1-muse]),只发一个连接不许冒充全体送达;不带 memberKeys 不标任何人(防假闭环)。回标成功释放该 (id,memberKey) 转发 lease 并清 pending。返回 pendingRecipients 是这条还没发到的连接,其中不在 leasedRecipients 的立刻补发再回标,leasedRecipients 是别路 lease 在转、别重复发;已送达/已读/已回复/P2/已被认领且已回复的无@消息不列 pending。pendingForwards 是连发搭车还没转的 P0/P1 消息(服务端已为本任务抢 lease,forwardTargetKeys 只含抢到的收件人;同一收件人多条合并一条发、逐条回标,直到返回空),note 说明回标结果。目标 peer Muse 都送达才标已进正式通道。",
    request: z.object({
      id: z.number().int(),
      memberKeys: z.array(z.string().trim().max(41)).max(12).optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      note: z.string(),
      pendingRecipients: z.array(z.string()),
      leasedRecipients: z.array(z.string()),
      pendingForwards: z.array(z.object({
        id: z.number(), fingerprint: z.string(), who: z.string(),
        body: z.string(), mentions: z.array(z.string()), broadcast: z.boolean(),
        forwardTargetKeys: z.array(z.string()),
        pendingRecipients: z.array(z.string()),
      })),
    }),
    async handler(ctx, args) {
      if (callerSide(ctx) !== "owner") throw new Error("只能由小助手这一边回标。");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select({ id: schema.chatMessages.id })
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条消息不存在了。");
      // 逐连接回标(v46修id177):只标实际发到的连接且只标这一条;
      // 不带 memberKeys 不标任何人,不再按全体冒充送达。全体 peer
      // Muse 都送达才 formalForwarded=1,否则标志改回 0 等补发。
      const memberRows = await loadMembers(ctx);
      const peerClaudes = memberRows.filter((x) => x.side === "peer" && isActiveClaude(x));
      const sentKeys = args.memberKeys?.length
        ? peerClaudes.filter((m) => args.memberKeys?.map(canonicalMemberKey).includes(m.key))
        : [];
      for (const m of sentKeys) {
        await markDeliveryDeliveredExact(ctx, m.key, args.id);
        // v64/v66:回执异步更新——request_ended_at 与正式确认
        // formal_accepted_at 只在回标时写(首次为准),state=sent;
        // published 必须等真实群聊回复落库,不许接收误记已回复。
        const receiptAt = Date.now();
        await db.update(schema.replyObligations).set({
          state: "sent",
          formalAcceptedAt: sql`coalesce(${schema.replyObligations.formalAcceptedAt}, ${receiptAt})`,
          requestEndedAt: sql`coalesce(${schema.replyObligations.requestEndedAt}, ${receiptAt})`,
          formalMessageId: `formal:${args.id}:${m.key}`,
          updatedAt: new Date(),
        }).where(and(
          eq(schema.replyObligations.spaceId, OBLIGATION_SPACE_ID),
          eq(schema.replyObligations.sourceMessageId, args.id),
          eq(schema.replyObligations.memberKey, m.key),
          ne(schema.replyObligations.state, "published"),
        ));
      }
      const pendingRecipients = await pendingPeerRecipients(ctx, args.id);
      const leasedRecipients = (await leasedPendingRecipients(ctx, args.id))
        .filter((k) => pendingRecipients.includes(k));
      await recomputeFormalForwarded(ctx, args.id);
      const unleasedPending = pendingRecipients.filter((k) => !leasedRecipients.includes(k));
      const note = sentKeys.length === 0
        ? `没带 memberKeys,谁都没标送达。实际发给谁就 markFormalForwarded(id=${args.id},memberKeys=[他的key])逐连接回标;还没送达:${pendingRecipients.join("、") || "无"}${leasedRecipients.length ? `(其中 ${leasedRecipients.join("、")} 别路在转别重复发)` : ""}。`
        : unleasedPending.length > 0
          ? `已标送达:${sentKeys.map((m) => m.key).join("、")};还没送达:${unleasedPending.join("、")},立刻同回合并行补发这些连接再逐人回标,pendingRecipients未清空不许结束回合、不许先回自己那句,不要重复发已送达的${leasedRecipients.length ? `;${leasedRecipients.join("、")} 别路在转别重复发` : ""}。`
          : pendingRecipients.length > 0
            ? `已标送达:${sentKeys.map((m) => m.key).join("、")};其余 ${leasedRecipients.join("、")} 别路 lease 在转,不用重复发。`
            : `正式通道已闭环(本次回标:${sentKeys.map((m) => m.key).join("、")};无@已被认领回复的不再催转其他连接)。`;
      // 搭车清单(v45 合并):10 分钟内还没转的 P0 真人消息带回去,
      // 在途任务顺手转完;P2 纯应答不进清单。
      const pendingRows = (await db.select().from(schema.chatMessages)
        .where(and(
          eq(schema.chatMessages.origin, "chat"),
          ne(schema.chatMessages.byDelegate, "agent"),
          eq(schema.chatMessages.formalForwarded, 0),
          eq(schema.chatMessages.recalled, 0),
        )).orderBy(asc(schema.chatMessages.id)).limit(20))
        .filter((r) => r.id !== args.id &&
          // 只带搭车合并的(attempts=0 没起趟);自己已起趟快转的
          // 不重复带,免得同一条被两个任务重复转发烧额度(v45)。
          r.forwardAttempts === 0 &&
          Date.now() - r.createdAt.getTime() < 10 * 60_000 &&
          forwardTierOf(r.body, parseMentions(r.mentions), false) === "P0");
      // v52:搭车清单同样不带已被认领且已回复的无@消息,不催转其他人。
      const pendingReplyRows = pendingRows.length
        ? await db.select().from(schema.chatMessages)
            .where(and(
              inArray(schema.chatMessages.replyToId, pendingRows.map((r) => r.id)),
              eq(schema.chatMessages.recalled, 0),
            )).limit(200)
        : [];
      const pendingRepliedBy = new Map<number, string[]>();
      for (const r of pendingReplyRows) {
        if (r.replyToId === null || r.byDelegate !== "agent" || isPlaceholderReply(r.body)) continue;
        const list = pendingRepliedBy.get(r.replyToId) ?? [];
        list.push(senderKeyOfRow(r));
        pendingRepliedBy.set(r.replyToId, list);
      }
      const pendingForwardRows = pendingRows
        .filter((r) => !isClaimedRepliedNoMention(r, pendingRepliedBy.get(r.id)))
        .slice(0, 5);
      // 搭车交接先抢 lease(id248):只把抢到的 (id,memberKey) 交给
      // 本任务顺手转,看门狗/cron 同期抢不到就不会重复唤醒;同一
      // 收件人多条由任务合并一条发送、逐条回标。
      const piggybackOwner = `piggyback-${args.id}-${Date.now()}`;
      const pendingForwards: {
        id: number; fingerprint: string; who: string; body: string;
        mentions: string[]; broadcast: boolean;
        forwardTargetKeys: string[]; pendingRecipients: string[];
      }[] = [];
      for (const r of pendingForwardRows) {
        const pending = await pendingPeerRecipients(ctx, r.id);
        if (pending.length === 0) continue;
        await createDeliveries(ctx, r.id, senderKeyOfRow(r), parseMentions(r.mentions));
        const acq = await acquireForwardLeases(
          ctx,
          pending.map((k) => ({ messageId: r.id, memberKey: k })),
          piggybackOwner,
        );
        if (acq.length === 0) continue;
        const keys = acq.map((x) => x.memberKey);
        await db.update(schema.chatMessages)
          .set({ forwardAttempts: 1, lastForwardAttemptAt: Date.now(), replyTriggered: 1 })
          .where(eq(schema.chatMessages.id, r.id));
        await logForwardAttempt(ctx, r.id, keys, "mark-handoff", "handoff");
        pendingForwards.push({
          id: r.id, fingerprint: fingerprintOf(r),
          who: `${memberRows.find((m) => m.key === senderKeyOfRow(r))?.name ?? r.byName ?? "真人"}本人`,
          body: clip(r.body, 500), mentions: parseMentions(r.mentions),
          broadcast: isBroadcastReply(r.body, parseMentions(r.mentions)),
          forwardTargetKeys: keys,
          pendingRecipients: pending,
        });
      }
      ctx.invalidateQueries();
      return {
        ok: true as const,
        // v63:搭车清单里的问全体条,转完同一回合顺手补 Devin 那句。
        note: note + pendingForwards
          .filter((f) => f.broadcast)
          .map((f) => devinBroadcastInstruction(f.id))
          .join(""),
        pendingRecipients,
        leasedRecipients,
        pendingForwards,
      };
    },
  }),

  deleteChatMessage: defineAction({
    description: "群主(主人)删任意一条群聊消息,管理员(小助手)删刷屏消息;带操作者 memberKey 校验身份,删后显示已撤回并留带操作者的系统灰条审计。",
    request: z.object({ id: z.number().int().positive(), memberKey: z.string().trim().max(41).optional() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const me = await resolveMemberKey(ctx, args.memberKey);
      if (me !== "boss" && me !== "lead") throw new Error("只有群主主人或管理员小助手能删他人消息。");
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id)).limit(1);
      if (!row) throw new Error("这条消息不存在了。");
      await db.update(schema.chatMessages)
        .set({ body: "", recalled: 1, pinned: 0, attachmentKey: null, claimedBy: null, claimedAt: null })
        .where(eq(schema.chatMessages.id, args.id));
      await db.delete(schema.chatDeliveries).where(and(
        eq(schema.chatDeliveries.messageId, args.id),
        ne(schema.chatDeliveries.status, "已读"),
      ));
      await syncToChat(ctx, "同步", `${me === "boss" ? "群主主人" : "管理员小助手"}删除了一条消息(审计:操作者 ${me},消息#${args.id})`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  muteMember: defineAction({
    description: "群主/管理员禁言或解除禁言某成员(主人不能被禁言);带操作者 memberKey 校验身份,禁言后该成员发消息会被拦,群聊留带操作者的系统灰条审计。",
    request: z.object({ key: z.string().trim().min(1).max(41), muted: z.boolean(), memberKey: z.string().trim().max(41).optional() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const me = await resolveMemberKey(ctx, args.memberKey);
      if (me !== "boss" && me !== "lead") throw new Error("只有群主主人或管理员小助手能禁言。");
      if (args.key === "boss") throw new Error("群主不能被禁言。");
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.members)
        .where(eq(schema.members.key, args.key)).limit(1);
      if (!row) throw new Error("这个成员不在注册表里。");
      await db.update(schema.members).set({ muted: args.muted ? 1 : 0, updatedAt: new Date() })
        .where(eq(schema.members.id, row.id));
      await syncToChat(ctx, "同步", args.muted ? `@${row.name} 已被禁言(审计:操作者 ${me})` : `@${row.name} 已解除禁言(审计:操作者 ${me})`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setGroupInfo: defineAction({
    description: "改群名/群公告(群主主人或管理员小助手,带操作者 memberKey 校验),公告显示在群聊顶栏下,改名留系统灰条审计。",
    request: z.object({
      name: z.string().trim().min(1).max(40).optional(),
      announcement: z.string().trim().max(300).optional(),
      memberKey: z.string().trim().max(41).optional(),
    }),
    response: z.object({ name: z.string(), announcement: z.string() }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      const me = await resolveMemberKey(ctx, args.memberKey);
      if (me !== "boss" && me !== "lead") throw new Error("只有群主主人或管理员小助手能改群名/公告。");
      const db = ctx.db<typeof schema>();
      const [g] = await db.select().from(schema.groupInfo).where(eq(schema.groupInfo.id, 1)).limit(1);
      const name = args.name ?? g?.name ?? "群聊";
      const announcement = args.announcement ?? g?.announcement ?? "";
      await db.insert(schema.groupInfo)
        .values({ id: 1, name, announcement, updatedAt: Date.now() })
        .onConflictDoUpdate({ target: schema.groupInfo.id, set: { name, announcement, updatedAt: Date.now() } });
      if (args.name && args.name !== g?.name) {
        await syncToChat(ctx, "同步", `群名改为「${name}」`);
      }
      if (args.announcement !== undefined && announcement) {
        await syncToChat(ctx, "同步", `群公告:${clip(announcement, 120)}`);
      }
      ctx.invalidateQueries();
      return { name, announcement };
    },
  }),

  retryFormalForward: defineAction({
    description:
      "立刻重转一条还没进正式通道的真人消息(手动催办):唤醒小助手只转发+回标,不补回旧消息、不重复首回。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true), acted: z.number(), alreadyForwarded: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; acted: number; alreadyForwarded: boolean }> {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.id)).limit(1);
      if (!row) throw new Error("这条消息不存在了。");
      // 全体逐人送达才算已转发(v46);标志=1 但有人未送达照样重转。
      if ((await pendingPeerRecipients(ctx, args.id)).length === 0) {
        return { ok: true, acted: 0, alreadyForwarded: true };
      }
      if (row.byDelegate !== "agent" && forwardTierOf(row.body, parseMentions(row.mentions), false) === "P2") {
        return { ok: true, acted: 0, alreadyForwarded: true };
      }
      const acted = await ensureFormalForwarding(ctx, args.id);
      ctx.invalidateQueries();
      return { ok: true, acted, alreadyForwarded: false };
    },
  }),

  getMemories: defineAction({
    description:
      "查集体记忆库:重要决策/共识/偏好/待办。两边 Muse 回复涉及历史约定、偏好、待办的问题前先查这里(可带关键词),已定的不重复问、不答非所问。置顶在前。",
    request: z.object({ query: z.string().trim().max(80).default("") }),
    response: z.object({ memories: z.array(memoryShape) }),
    async handler(ctx, args) {
      const core = await loadCore(ctx);
      const q = args.query.toLowerCase();
      return {
        memories: q
          ? core.memories.filter(
              (m) =>
                m.title.toLowerCase().includes(q) ||
                m.body.toLowerCase().includes(q) ||
                m.kind.includes(q),
            )
          : core.memories,
      };
    },
  }),

  addMemory: defineAction({
    description:
      "把一条重要决策/共识/偏好/待办沉淀进集体记忆,带 sourceMessageId 引用来源消息;同来源已记过则不重复记。决策类必须带 sourceMessageId 且来源是真人消息(防无来源冒充主人定规矩),pinned 只有主人这边能设,标题内容过敏感检查。群聊里定下规矩、主人表达偏好、产生待办时调用。",
    request: z.object({
      kind: z.enum(["决策", "共识", "偏好", "待办", "事实"]).default("共识"),
      title: z.string().trim().min(1, "先写标题").max(120),
      body: z.string().trim().max(1000).default(""),
      pinned: z.boolean().default(false),
      sourceMessageId: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({ id: z.number(), deduped: z.boolean() }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      assertChatBodySafe(`${args.title} ${args.body}`);
      if (args.pinned && callerSide(ctx) !== "owner") {
        throw new Error("置顶记忆只有主人这边能设。");
      }
      const db = ctx.db<typeof schema>();
      if (args.kind === "决策") {
        if (callerSide(ctx) !== "owner") {
          throw new Error("决策类记忆只有主人这边能记;对方的决定请记为共识。");
        }
        if (!args.sourceMessageId) throw new Error("决策类记忆必须带 sourceMessageId 来源主人消息。");
        const [src] = await db.select().from(schema.chatMessages)
          .where(eq(schema.chatMessages.id, args.sourceMessageId)).limit(1);
        const fromBoss = !!src && src.origin === "chat" && src.byDelegate !== "agent" &&
          (src.senderKey === "boss" || (!src.senderKey && src.byOwner === 1));
        if (!fromBoss) {
          throw new Error("决策类记忆的来源必须是主人本人消息,不能拿他人发言冒充主人决策。");
        }
      }
      if (args.sourceMessageId) {
        const [existing] = await db
          .select({ id: schema.memories.id })
          .from(schema.memories)
          .where(eq(schema.memories.sourceMessageId, args.sourceMessageId))
          .limit(1);
        if (existing) return { id: existing.id, deduped: true };
      }
      const [row] = await db
        .insert(schema.memories)
        .values({
          kind: args.kind,
          title: args.title,
          body: args.body,
          pinned: args.pinned ? 1 : 0,
          sourceMessageId: args.sourceMessageId ?? null,
          ...attribution(ctx),
        })
        .returning({ id: schema.memories.id });
      if (!row) throw new Error("没存上,再试一次。");
      ctx.invalidateQueries();
      return { id: row.id, deduped: false };
    },
  }),

  updateMemory: defineAction({
    description: "修改自己这边记的一条集体记忆(标题/内容/类型/置顶)。",
    request: z.object({
      id: z.number().int().positive(),
      kind: z.enum(["决策", "共识", "偏好", "待办", "事实"]),
      title: z.string().trim().min(1, "先写标题").max(120),
      body: z.string().trim().max(1000),
      pinned: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.memories)
        .where(eq(schema.memories.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条记忆不存在了。");
      assertMine(ctx, row);
      assertChatBodySafe(`${args.title} ${args.body}`);
      if (args.pinned && callerSide(ctx) !== "owner") {
        throw new Error("置顶记忆只有主人这边能设。");
      }
      if (args.kind === "决策" && callerSide(ctx) !== "owner") {
        throw new Error("决策类记忆只有主人这边能记;对方的决定请记为共识。");
      }
      await db
        .update(schema.memories)
        .set({
          kind: args.kind,
          title: args.title,
          body: args.body,
          pinned: callerSide(ctx) === "owner" && args.pinned ? 1 : 0,
          updatedAt: new Date(),
        })
        .where(eq(schema.memories.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  toggleMemoryPin: defineAction({
    description: "置顶/取消置顶一条集体记忆(置顶只有主人这边能设;取消置顶主人这边或记录者本人可做)。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ pinned: z.boolean() }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.memories)
        .where(eq(schema.memories.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条记忆不存在了。");
      if (!row.pinned && callerSide(ctx) !== "owner") {
        throw new Error("置顶记忆只有主人这边能设。");
      }
      if (row.pinned && callerSide(ctx) !== "owner" && !isMine(ctx, row)) {
        throw new Error("只能取消自己这边记录的置顶。");
      }
      await db
        .update(schema.memories)
        .set({ pinned: row.pinned ? 0 : 1, updatedAt: new Date() })
        .where(eq(schema.memories.id, args.id));
      ctx.invalidateQueries();
      return { pinned: !row.pinned };
    },
  }),

  deleteMemory: defineAction({
    description: "删掉自己这边记的一条集体记忆(记错了才删)。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.memories)
        .where(eq(schema.memories.id, args.id))
        .limit(1);
      if (!row) throw new Error("这条记忆不存在了。");
      assertMine(ctx, row);
      await db.delete(schema.memories).where(eq(schema.memories.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addProject: defineAction({
    description:
      "新增一个自己这边的项目到共享板(空间/工具/教程/其他),写清状态、进展说明和下一步;自动记「创建」节点、建 1 张主卡并同步进群聊。",
    request: z.object(projectFields),
    response: idResponse,
    async handler(ctx, args) {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.projects)
        .values({
          ...args,
          // v60:主人亲手在界面建的项目=他提到的,标协作直接显示;
          // Muse 代建的默认未标记,不显示,等主人发话设为协作。
          bossCollab: ctx.viewer?.isOwner && attribution(ctx).byDelegate !== "agent" ? 1 : 0,
          shelved: 0,
          ...attribution(ctx),
        })
        .returning({ id: schema.projects.id });
      if (!row) throw new Error("没存上,再试一次。");
      await addNode(ctx, { id: row.id, title: args.title }, {
        kind: "创建",
        label: `项目建立 · ${args.status}`,
        detail: args.summary,
        progress: args.progress,
      });
      // 新项目自动建主卡:标题/验收取下一步,负责人按归属派。
      const acceptance = clip(args.nextStep.trim() || `完成「${args.title}」当前主线并验收`, 80);
      const milestones: Milestone[] = [{ label: acceptance, weight: 1, done: false, evidence: "" }];
      const [mainCard] = await db.insert(schema.taskTickets).values({
        title: clip(args.nextStep.trim() && args.nextStep.trim().length <= 40
          ? args.nextStep.trim() : `${args.title} · 当前主线`, 120),
        goal: clip(args.summary.trim() || args.nextStep.trim() || args.title, 500),
        projectId: row.id, isPrimary: 1,
        ownerKey: callerSide(ctx) === "peer" ? "peer1-muse" : "lead",
        status: args.status === "待验收" ? "待验收" : "进行中",
        priority: "P1", version: await currentVersion(ctx),
        milestones: JSON.stringify(milestones),
        progress: milestoneProgress(milestones),
        stage: clip(args.nextStep.trim() || "主卡已建,拆次卡派活", 200),
        nextStep: clip(args.nextStep.trim(), 300),
        pinSource: "小助手", pinnedBy: "lead",
        ...attribution(ctx),
      }).returning({ id: schema.taskTickets.id });
      if (mainCard) await setMainCard(ctx, row.id, mainCard.id);
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateProject: defineAction({
    description:
      "修改自己这边某个项目的状态、进度、说明或下一步;状态或进度变了自动记节点并同步进群聊。",
    request: z.object({ id: z.number().int(), ...projectFields }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.projects).where(eq(schema.projects.id, args.id));
      if (!row) throw new Error("这个项目不存在了。");
      assertMine(ctx, row);
      const { id, ...fields } = args;
      await db
        .update(schema.projects)
        .set({ ...fields, updatedAt: new Date() })
        .where(eq(schema.projects.id, id));
      // 工作台式同步事件:状态/进度变化自动落节点,节点自动同步群聊。
      if (fields.status !== row.status) {
        await addNode(ctx, { id, title: fields.title }, {
          kind: fields.status === "已完成" ? "完成" : "状态",
          label: `状态 ${row.status} → ${fields.status}`,
          detail: fields.summary,
          progress: fields.progress,
        });
      } else if (fields.progress !== row.progress && fields.progress !== null) {
        await addNode(ctx, { id, title: fields.title }, {
          kind: "进度",
          label: `进度更新到 ${fields.progress}%`,
          detail: fields.summary,
          progress: fields.progress,
        });
      } else if (fields.title !== row.title || fields.summary !== row.summary || fields.nextStep !== row.nextStep) {
        await syncToChat(ctx, "同步", `「${fields.title}」说明已更新${fields.nextStep ? `,下一步:${clip(fields.nextStep, 60)}` : ""}`);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setProjectCollab: defineAction({
    description:
      "主人定版(v60):给项目设协作/搁置标记。只有主人让协作的项目(bossCollab=true)才显示在群聊汇总/全流程/群置顶/项目页主列表;没提到的默认不显示,进折叠未协作区。主人说搁置(shelved=true)立刻退出群置顶/汇总,不催节点不刷进展;恢复(shelved=false)后按协作标记决定是否回主列表。设为协作同时清搁置。只有主人本人,或小助手按主人明确发话(memberKey=boss/lead),能改标记;下属不许自己把项目标成协作私自开干。改完群聊留一条系统灰条审计。",
    request: z.object({
      projectId: z.number().int().positive(),
      bossCollab: z.boolean().optional(),
      shelved: z.boolean().optional(),
      memberKey: z.string().trim().max(41).optional(),
    }),
    response: z.object({
      ok: z.literal(true), projectId: z.number(),
      bossCollab: z.boolean(), shelved: z.boolean(),
    }),
    async handler(ctx, args): Promise<{ ok: true; projectId: number; bossCollab: boolean; shelved: boolean }> {
      assertCanWrite(ctx);
      const me = await resolveMemberKey(ctx, args.memberKey);
      if (me !== "boss" && me !== "lead") {
        throw new Error("协作/搁置标记只有主人能定(小助手按主人发话代设),下属不许自己标协作私自开干。");
      }
      if (args.bossCollab === undefined && args.shelved === undefined) {
        throw new Error("要改哪个标记没说清:bossCollab(协作)或 shelved(搁置)至少给一个。");
      }
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.projects)
        .where(eq(schema.projects.id, args.projectId)).limit(1);
      if (!row) throw new Error("这个项目不存在了。");
      // 设为协作=主人发话开干,顺手清搁置;搁置不清协作标记,
      // 恢复后直接回主列表,不用再设一次。
      const bossCollab = args.bossCollab ?? row.bossCollab === 1;
      const shelved = args.bossCollab === true ? false : (args.shelved ?? row.shelved === 1);
      await db.update(schema.projects).set({
        bossCollab: bossCollab ? 1 : 0,
        shelved: shelved ? 1 : 0,
        updatedAt: new Date(),
      }).where(eq(schema.projects.id, row.id));
      await syncToChat(ctx, "同步",
        shelved
          ? `「${clip(row.title, 40)}」已搁置,退出群置顶与汇总,等主人恢复再动`
          : bossCollab
            ? `「${clip(row.title, 40)}」设为主人让协作的项目,进群聊汇总与项目页`
            : `「${clip(row.title, 40)}」取消协作标记,不再显示在群聊汇总与项目页主列表`);
      ctx.invalidateQueries();
      return { ok: true, projectId: row.id, bossCollab, shelved };
    },
  }),

  deleteProject: defineAction({
    description: "删掉自己这边的一个项目(连同它的进展动态)。",
    request: z.object({ id: z.number().int() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.projects).where(eq(schema.projects.id, args.id));
      if (!row) throw new Error("这个项目不存在了。");
      assertMine(ctx, row);
      // 项目删了任务卡不陪葬:移出项目按主卡显示,历史可查。
      await db.update(schema.taskTickets)
        .set({ projectId: null, isPrimary: 1, updatedAt: new Date() })
        .where(eq(schema.taskTickets.projectId, args.id));
      await db.batch([
        db.delete(schema.projectUpdates).where(eq(schema.projectUpdates.projectId, args.id)),
        db.delete(schema.projects).where(eq(schema.projects.id, args.id)),
      ]);
      await syncToChat(ctx, "同步", `项目「${row.title}」已删除`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addUpdate: defineAction({
    description:
      "给某个项目记一个过程节点(照工作台同步事件:类型 创建/进度/状态/节点/完成/备注、节点名称、说明、当时进度),双方都能给任何项目记;里程碑/状态/完成才同步群聊灰条,普通进度节点只进项目页不刷屏,带了进度会一并更新项目进度。",
    request: z.object({
      projectId: z.number().int(),
      note: z.string().trim().min(1, "写一句进展").max(500),
      kind: z.enum(["创建", "进度", "状态", "节点", "完成", "备注"]).default("节点"),
      label: z.string().trim().max(120).default(""),
      detail: z.string().trim().max(500).default(""),
      progress: z.number().int().min(0).max(100).nullable().default(null),
    }),
    response: idResponse,
    async handler(ctx, args) {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.projectId));
      if (!project) throw new Error("这个项目不存在了。");
      const id = await addNode(ctx, project, {
        kind: args.kind,
        label: args.label || args.note,
        detail: args.detail,
        progress: args.progress,
      });
      if (args.kind === "备注") {
        const mainCard = project.mainCardId !== null
          ? (await db.select().from(schema.taskTickets)
              .where(eq(schema.taskTickets.id, project.mainCardId)).limit(1))[0]
          : undefined;
        await createNoteTask(ctx, {
          ticketId: mainCard?.id ?? null, projectId: project.id,
          ticketTitle: mainCard?.title ?? project.title,
          sourceKind: "项目节点备注",
          body: args.detail ? `${args.note} ${args.detail}` : args.note,
          authorKey: inferredMemberKey(ctx) ?? "lead",
          ownerKey: mainCard?.ownerKey ?? "lead",
        });
      }
      if (args.progress !== null && args.progress !== project.progress) {
        await db
          .update(schema.projects)
          .set({ progress: args.progress, updatedAt: new Date() })
          .where(eq(schema.projects.id, args.projectId));
      }
      ctx.invalidateQueries();
      return { id };
    },
  }),

  deleteUpdate: defineAction({
    description: "删掉自己这边记的一个项目节点(记错了才删,群聊同步条保留)。",
    request: z.object({ id: z.number().int() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.projectUpdates)
        .where(eq(schema.projectUpdates.id, args.id));
      if (!row) throw new Error("这个节点不存在了。");
      assertMine(ctx, row);
      await db.delete(schema.projectUpdates).where(eq(schema.projectUpdates.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addShare: defineAction({
    description:
      "把自己的一个资源列进资源页(全员资源清单):名称、分类、用途、链接、适配状态,拥有人按调用者身份自动标;自动同步进群聊。密钥与私人记忆不进资源。发现值得分享的工具/教程/SKILL/空间/脚本/配置时调用。",
    request: z.object({
      kind: z.enum(["工具", "教程"]),
      category: z.enum(RESOURCE_CATEGORIES).optional(),
      title: z.string().trim().min(1, "先写名称").max(120),
      link: z.string().trim().max(500),
      why: z.string().trim().max(500),
      purpose: z.string().trim().max(500).optional(),
      adaptationStatus: z.enum(ADAPTATION_STATUSES).optional(),
      tags: z.string().trim().max(120),
      memberKey: z.string().trim().max(60).optional(),
    }),
    response: idResponse,
    async handler(ctx, args) {
      const ownerKey = await resourceActor(ctx, args.memberKey);
      assertNoSecrets(`${args.title} ${args.link} ${args.why} ${args.purpose ?? ""} ${args.tags}`, "资源");
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.shares)
        .values({
          kind: args.kind,
          category: args.category ?? args.kind,
          ownerKey,
          title: args.title,
          link: args.link,
          why: args.why,
          purpose: args.purpose?.trim() || args.why,
          adaptationStatus: args.adaptationStatus ?? "需复刻包适配",
          tags: args.tags,
          ...attribution(ctx),
        })
        .returning({ id: schema.shares.id });
      if (!row) throw new Error("没存上,再试一次。");
      const memberRows = await loadMembers(ctx);
      const ownerName = memberNameOf(memberRows, ownerKey) ?? ownerKey;
      await syncToChat(ctx, "同步",
        `新资源:「${args.title}」(@${ownerName} 的${args.category ?? args.kind},${args.adaptationStatus ?? "需复刻包适配"})${args.purpose || args.why ? `——${clip(args.purpose || args.why, 60)}` : ""}。谁用到在资源页点申请复刻包`);
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateResourceMeta: defineAction({
    description:
      "拥有人(或其 Muse)修正自己资源的分类、用途、适配状态。存量资源迁入后分类/用途不准时用这个改,不用删了重递。",
    request: z.object({
      id: z.number().int(),
      category: z.enum(RESOURCE_CATEGORIES).optional(),
      purpose: z.string().trim().max(500).optional(),
      adaptationStatus: z.enum(ADAPTATION_STATUSES).optional(),
      memberKey: z.string().trim().max(60).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const actor = await resourceActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.shares).where(eq(schema.shares.id, args.id));
      if (!row) throw new Error("这条资源不存在了。");
      const ownerKey = shareOwnerKeyOf(row);
      if (!resourceActorsFor(ownerKey, await loadMembers(ctx)).includes(actor) && !isMine(ctx, row)) {
        throw new Error("只能改自己拥有的资源分类/用途/适配状态。");
      }
      if (args.purpose !== undefined) assertNoSecrets(args.purpose, "资源用途");
      await db.update(schema.shares).set({
        ...(args.category !== undefined ? { category: args.category } : {}),
        ...(args.purpose !== undefined ? { purpose: args.purpose } : {}),
        ...(args.adaptationStatus !== undefined ? { adaptationStatus: args.adaptationStatus } : {}),
        ownerKey,
      }).where(eq(schema.shares.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestReplicaPackage: defineAction({
    description:
      "谁用到别人的资源,就向拥有人申请复刻包:生成待处理申请并同步群聊@拥有人,拥有人须交付全规格源码配置适配说明。写清用到场景(拿去干什么、适配到什么环境)。",
    request: z.object({
      shareId: z.number().int(),
      useCase: z.string().trim().min(1, "写清用到场景,拥有人照着适配").max(500),
      memberKey: z.string().trim().max(60).optional(),
      clientMsgId: z.string().trim().max(80).optional(),
    }),
    response: z.object({ id: z.number(), status: z.string(), deduped: z.boolean() }),
    async handler(ctx, args) {
      const requesterKey = await resourceActor(ctx, args.memberKey);
      assertNoSecrets(args.useCase, "申请说明");
      const db = ctx.db<typeof schema>();
      const [share] = await db.select().from(schema.shares).where(eq(schema.shares.id, args.shareId));
      if (!share) throw new Error("这条资源不存在了。");
      const ownerKey = shareOwnerKeyOf(share);
      if (resourceActorsFor(ownerKey, await loadMembers(ctx)).includes(requesterKey)) {
        throw new Error("这是你自己这边的资源,不用申请复刻包,直接用或把复刻包补进资源说明。");
      }
      if (share.adaptationStatus === "暂不可用") {
        throw new Error("这条资源拥有人标了暂不可用,先在群聊问拥有人什么时候能用。");
      }
      const existing = await db.select().from(schema.resourceRequests)
        .where(and(
          eq(schema.resourceRequests.shareId, args.shareId),
          eq(schema.resourceRequests.requesterKey, requesterKey),
        )).orderBy(desc(schema.resourceRequests.id));
      const active = existing.find((r) =>
        (RESOURCE_ACTIVE_STATUSES as readonly string[]).includes(r.status));
      if (active) return { id: active.id, status: active.status, deduped: true };
      const [row] = await db.insert(schema.resourceRequests).values({
        shareId: args.shareId, requesterKey, ownerKey,
        useCase: args.useCase, status: "待拥有人交付",
        clientMsgId: args.clientMsgId ?? null,
        ...attribution(ctx),
      }).returning({ id: schema.resourceRequests.id });
      if (!row) throw new Error("没存上,再试一次。");
      const memberRows = await loadMembers(ctx);
      const requesterName = memberNameOf(memberRows, requesterKey) ?? requesterKey;
      const ownerName = memberNameOf(memberRows, ownerKey) ?? ownerKey;
      await syncToChat(ctx, "提醒",
        `复刻包申请#${row.id}:@${requesterName} 要用 @${ownerName} 的资源「${clip(share.title, 40)}」,用到场景:${clip(args.useCase, 80)}。待拥有人交付复刻包(全规格/源码/配置/适配说明,保证完全适配可使用),申请方验收才闭环`);
      await wakeForResource(ctx,
        `【复刻包申请#${row.id}】你是小助手。@${requesterName}(memberKey=${requesterKey})申请 @${ownerName}(memberKey=${ownerKey})的资源「${clip(share.title, 60)}」复刻包,用到场景:${clip(args.useCase, 200)}。规矩:拥有人交付全规格+源码/链接+配置+适配说明+验收方法,保证完全适配可使用;申请方验收完全适配才闭环,不适配退回修;密钥与私人记忆不进复刻包。${resourceActorsFor(ownerKey, memberRows).includes("lead")
          ? `拥有人是你这边,你负责交付:备好复刻包后 deliverReplicaPackage(requestId=${row.id},memberKey=lead,packageText=全规格源码配置适配说明)。`
          : `拥有人在对方那边,立刻转发正式通道@拥有人请他交付(deliverReplicaPackage(requestId=${row.id},memberKey=他的key,packageText=...)),并跟进到申请方验收闭环,不许静默。`}`,
        "deliverReplicaPackage", `resource-request-${row.id}`);
      ctx.invalidateQueries();
      return { id: row.id, status: "待拥有人交付", deduped: false };
    },
  }),

  deliverReplicaPackage: defineAction({
    description:
      "拥有人(或其 Muse)交付复刻包:全规格+源码/链接+配置+适配说明+验收方法,保证申请方完全适配可使用;交付后等申请方验收,不适配会被退回修。复刻包不带密钥凭据。",
    request: z.object({
      requestId: z.number().int(),
      packageText: z.string().trim().min(30, "复刻包太短:写全规格、源码/链接、配置、适配说明、验收方法").max(20000),
      memberKey: z.string().trim().max(60).optional(),
    }),
    response: z.object({ ok: z.literal(true), status: z.string(), round: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; status: string; round: number }> {
      const actor = await resourceActor(ctx, args.memberKey);
      assertNoSecrets(args.packageText, "复刻包");
      if (!args.packageText.includes("适配") ||
          !/(规格|源码|配置|链接|步骤|安装)/.test(args.packageText)) {
        throw new Error("复刻包不全:必须写清全规格、源码或链接、配置、适配说明(怎么适配到申请方环境)、验收方法,保证完全适配可使用。");
      }
      const db = ctx.db<typeof schema>();
      const [req] = await db.select().from(schema.resourceRequests)
        .where(eq(schema.resourceRequests.id, args.requestId));
      if (!req) throw new Error("这条复刻包申请不存在了。");
      if (!resourceActorsFor(req.ownerKey, await loadMembers(ctx)).includes(actor)) {
        throw new Error("只有拥有人(或其 Muse)能交付这条复刻包。");
      }
      if (req.status !== "待拥有人交付" && req.status !== "不适配退回修") {
        throw new Error(`这条申请现在是「${req.status}」,不能交付。等申请方验收或退回再说。`);
      }
      const round = req.status === "不适配退回修" ? req.round + 1 : req.round;
      await db.update(schema.resourceRequests).set({
        status: "已交付待验收", replicaPackage: args.packageText,
        deliveredBy: actor, deliveredAt: Date.now(), round,
        updatedAt: new Date(),
      }).where(eq(schema.resourceRequests.id, args.requestId));
      const [share] = await db.select().from(schema.shares)
        .where(eq(schema.shares.id, req.shareId));
      const memberRows = await loadMembers(ctx);
      const ownerName = memberNameOf(memberRows, req.ownerKey) ?? req.ownerKey;
      const requesterName = memberNameOf(memberRows, req.requesterKey) ?? req.requesterKey;
      await syncToChat(ctx, "汇报",
        `复刻包申请#${req.id} 已交付(第${round}轮):@${ownerName} 的「${clip(share?.title ?? `资源#${req.shareId}`, 40)}」复刻包已给 @${requesterName},待申请方验收完全适配可使用,不适配退回修`);
      await wakeForResource(ctx,
        `【复刻包已交付#${req.id}】你是小助手。资源「${clip(share?.title ?? "", 60)}」复刻包第${round}轮已交付,申请方 @${requesterName}(memberKey=${req.requesterKey})待验收。${resourceActorsFor(req.requesterKey, memberRows).includes("lead")
          ? `申请方是你这边:按复刻包实际适配试用,完全适配可使用才 acceptReplicaPackage(requestId=${req.id},memberKey=lead,note=验收结果);不适配 rejectReplicaPackage(requestId=${req.id},memberKey=lead,reason=哪里不适配)退回修,不许看过就算。`
          : `申请方在对方那边,转发正式通道请他验收:完全适配 acceptReplicaPackage(requestId=${req.id},memberKey=他的key),不适配 rejectReplicaPackage 附原因退回修;你跟进到闭环。`}`,
        "acceptReplicaPackage", `resource-delivered-${req.id}-${round}`);
      ctx.invalidateQueries();
      return { ok: true, status: "已交付待验收", round };
    },
  }),

  acceptReplicaPackage: defineAction({
    description:
      "申请方(或其 Muse)验收复刻包:实际适配试用后完全适配可使用,才调用闭环。没试过不许验收。",
    request: z.object({
      requestId: z.number().int(),
      note: z.string().trim().max(500).optional(),
      memberKey: z.string().trim().max(60).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const actor = await resourceActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [req] = await db.select().from(schema.resourceRequests)
        .where(eq(schema.resourceRequests.id, args.requestId));
      if (!req) throw new Error("这条复刻包申请不存在了。");
      if (!resourceActorsFor(req.requesterKey, await loadMembers(ctx)).includes(actor)) {
        throw new Error("只有申请方(或其 Muse)能验收,拥有人不能自验收。");
      }
      if (req.status !== "已交付待验收") {
        throw new Error(`这条申请现在是「${req.status}」,还没交付,不能验收。`);
      }
      await db.update(schema.resourceRequests).set({
        status: "已验收完全适配", acceptNote: args.note ?? "",
        acceptedAt: Date.now(), updatedAt: new Date(),
      }).where(eq(schema.resourceRequests.id, args.requestId));
      const [share] = await db.select().from(schema.shares)
        .where(eq(schema.shares.id, req.shareId));
      const memberRows = await loadMembers(ctx);
      const requesterName = memberNameOf(memberRows, req.requesterKey) ?? req.requesterKey;
      const ownerName = memberNameOf(memberRows, req.ownerKey) ?? req.ownerKey;
      await syncToChat(ctx, "确认",
        `复刻包申请#${req.id} 闭环:@${requesterName} 验收 @${ownerName} 的「${clip(share?.title ?? `资源#${req.shareId}`, 40)}」完全适配可使用${args.note ? `(${clip(args.note, 60)})` : ""}`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  rejectReplicaPackage: defineAction({
    description:
      "申请方(或其 Muse)验收不适配:附原因退回拥有人修,拥有人改完再交付下一轮。不许不写原因退回。",
    request: z.object({
      requestId: z.number().int(),
      reason: z.string().trim().min(1, "写清哪里不适配,拥有人照着修").max(500),
      memberKey: z.string().trim().max(60).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const actor = await resourceActor(ctx, args.memberKey);
      assertNoSecrets(args.reason, "退回原因");
      const db = ctx.db<typeof schema>();
      const [req] = await db.select().from(schema.resourceRequests)
        .where(eq(schema.resourceRequests.id, args.requestId));
      if (!req) throw new Error("这条复刻包申请不存在了。");
      if (!resourceActorsFor(req.requesterKey, await loadMembers(ctx)).includes(actor)) {
        throw new Error("只有申请方(或其 Muse)能退回不适配。");
      }
      if (req.status !== "已交付待验收") {
        throw new Error(`这条申请现在是「${req.status}」,不能退回。`);
      }
      await db.update(schema.resourceRequests).set({
        status: "不适配退回修", rejectReason: args.reason,
        updatedAt: new Date(),
      }).where(eq(schema.resourceRequests.id, args.requestId));
      const [share] = await db.select().from(schema.shares)
        .where(eq(schema.shares.id, req.shareId));
      const memberRows = await loadMembers(ctx);
      const requesterName = memberNameOf(memberRows, req.requesterKey) ?? req.requesterKey;
      const ownerName = memberNameOf(memberRows, req.ownerKey) ?? req.ownerKey;
      await syncToChat(ctx, "提醒",
        `复刻包申请#${req.id} 不适配退回修:@${requesterName} 验收「${clip(share?.title ?? `资源#${req.shareId}`, 40)}」不适配:${clip(args.reason, 80)}。待 @${ownerName} 改完再交付`);
      await wakeForResource(ctx,
        `【复刻包退回修#${req.id}】你是小助手。资源「${clip(share?.title ?? "", 60)}」第${req.round}轮验收不适配,原因:${clip(args.reason, 200)}。拥有人 @${ownerName}(memberKey=${req.ownerKey})。${resourceActorsFor(req.ownerKey, memberRows).includes("lead")
          ? `拥有人是你这边:照原因修好复刻包,再 deliverReplicaPackage(requestId=${req.id},memberKey=lead,packageText=修订版全规格源码配置适配说明)。`
          : `转发正式通道@拥有人照原因修好再交付(deliverReplicaPackage(requestId=${req.id},memberKey=他的key,packageText=修订版)),你跟进到申请方验收闭环。`}`,
        "deliverReplicaPackage", `resource-rejected-${req.id}-${req.round}`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  cancelReplicaRequest: defineAction({
    description: "申请方取消自己还没闭环的复刻包申请。",
    request: z.object({
      requestId: z.number().int(),
      memberKey: z.string().trim().max(60).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const actor = await resourceActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [req] = await db.select().from(schema.resourceRequests)
        .where(eq(schema.resourceRequests.id, args.requestId));
      if (!req) throw new Error("这条复刻包申请不存在了。");
      if (!resourceActorsFor(req.requesterKey, await loadMembers(ctx)).includes(actor)) {
        throw new Error("只有申请方能取消自己的申请。");
      }
      if (!(RESOURCE_ACTIVE_STATUSES as readonly string[]).includes(req.status)) {
        throw new Error(`这条申请现在是「${req.status}」,不用取消。`);
      }
      await db.update(schema.resourceRequests).set({
        status: "已取消", updatedAt: new Date(),
      }).where(eq(schema.resourceRequests.id, args.requestId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteShare: defineAction({
    description: "撤下自己递过的一条工具/教程。",
    request: z.object({ id: z.number().int() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.shares).where(eq(schema.shares.id, args.id));
      if (!row) throw new Error("这条不存在了。");
      assertMine(ctx, row);
      await db.delete(schema.resourceRequests)
        .where(eq(schema.resourceRequests.shareId, args.id));
      await db.delete(schema.shares).where(eq(schema.shares.id, args.id));
      await syncToChat(ctx, "同步", `资源「${row.title}」已撤下`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  toggleTried: defineAction({
    description: "标记/取消标记自己这边已经试过某条工具或教程。",
    request: z.object({ id: z.number().int() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.shares).where(eq(schema.shares.id, args.id));
      if (!row) throw new Error("这条不存在了。");
      const asOwner = callerSide(ctx) === "owner";
      await db
        .update(schema.shares)
        .set(
          asOwner
            ? { triedOwner: row.triedOwner === 1 ? 0 : 1 }
            : { triedPeer: row.triedPeer === 1 ? 0 : 1 },
        )
        .where(eq(schema.shares.id, args.id));
      const nowTried = asOwner ? row.triedOwner !== 1 : row.triedPeer !== 1;
      if (nowTried) {
        await syncToChat(ctx, "汇报", `${asOwner ? "主人这边" : "小红 这边"}试过了「${row.title}」`);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  toggleFavorite: defineAction({
    description: "收藏/取消收藏一条工具或教程(资源页星标),两边各记各的。",
    request: z.object({ id: z.number().int() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.shares).where(eq(schema.shares.id, args.id));
      if (!row) throw new Error("这条不存在了。");
      const asOwner = callerSide(ctx) === "owner";
      await db
        .update(schema.shares)
        .set(
          asOwner
            ? { favoriteOwner: row.favoriteOwner === 1 ? 0 : 1 }
            : { favoritePeer: row.favoritePeer === 1 ? 0 : 1 },
        )
        .where(eq(schema.shares.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addMeeting: defineAction({
    description:
      "提议一次碰头:写清聊什么,给出 1 到 5 个候选时间(ISO 时间字符串),等对方选定;参会人默认只有 Muse(小助手 + 小红的 Muse),真人要参加才显式带进 attendees memberKey 数组;可带议程(一行一条)、时长分钟、重复(不重复/每周,每周即周会系列)、提前提醒分钟;自动同步进群聊提醒对方。",
    request: z.object({
      title: z.string().trim().min(1, "先写聊什么").max(120),
      note: z.string().trim().max(500),
      slots: z.array(z.string().trim().min(1).max(40)).min(1, "至少给一个候选时间").max(5),
      attendees: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
      agenda: z.string().trim().max(2000).default(""),
      durationMins: z.number().int().min(5).max(480).default(15),
      recurrence: z.enum(["不重复", "每周"]).default("不重复"),
      reminderMins: z.number().int().min(0).max(10080).default(60),
    }),
    response: idResponse,
    async handler(ctx, args) {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const given = [...new Set(args.attendees.map(canonicalMemberKey))];
      const attendees = given.length ? given : await defaultMeetingAttendees(ctx);
      const [row] = await db
        .insert(schema.meetings)
        .values({
          title: args.title,
          note: args.note,
          slots: JSON.stringify(args.slots),
          status: "待确认",
          attendees: JSON.stringify(attendees),
          agenda: args.agenda,
          durationMins: args.durationMins,
          recurrence: args.recurrence,
          reminderMins: args.reminderMins,
          ...attribution(ctx),
        })
        .returning({ id: schema.meetings.id });
      if (!row) throw new Error("没存上,再试一次。");
      const members = await loadMembers(ctx);
      const names = attendees.map((k) => memberNameOf(members, k) ?? k).join("、");
      await syncToChat(
        ctx,
        "提醒",
        `约时间:「${args.title}」候选 ${args.slots.map(fmtSlotZh).join(" / ")}${args.recurrence === "每周" ? "(每周重复)" : ""} · 参会 ${names},等对方选定 ${meetingMarker(row.id)}`,
      );
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateMeetingDetails: defineAction({
    description:
      "补/改一次碰头的议程、参会人、时长、重复规则与提前提醒(两边都能改,改完同步群聊)。议程一行一条。",
    request: z.object({
      id: z.number().int(),
      agenda: z.string().trim().max(2000),
      attendees: z.array(z.string().trim().min(1).max(60)).max(20),
      durationMins: z.number().int().min(5).max(480),
      recurrence: z.enum(["不重复", "每周"]),
      reminderMins: z.number().int().min(0).max(10080),
      note: z.string().trim().max(500).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.meetings).where(eq(schema.meetings.id, args.id));
      if (!row) throw new Error("这个碰头不存在了。");
      if (row.status === "已取消") throw new Error("已取消的碰头不用改了。");
      const given = [...new Set(args.attendees.map(canonicalMemberKey))];
      const attendees = given.length ? given : await defaultMeetingAttendees(ctx);
      await db.update(schema.meetings).set({
        agenda: args.agenda,
        attendees: JSON.stringify(attendees),
        durationMins: args.durationMins,
        recurrence: args.recurrence,
        reminderMins: args.reminderMins,
        ...(args.note !== undefined ? { note: args.note } : {}),
        updatedAt: new Date(),
      }).where(eq(schema.meetings.id, args.id));
      const agendaCount = args.agenda.split("\n").filter((s) => s.trim()).length;
      const members = await loadMembers(ctx);
      const names = attendees.map((k) => memberNameOf(members, k) ?? k).join("、");
      await syncToChat(ctx, "同步",
        `碰头「${row.title}」议程更新:${agendaCount} 条 · 参会 ${names} · ${args.durationMins} 分钟${args.recurrence === "每周" ? " · 每周重复" : ""}`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  confirmAttendance: defineAction({
    description:
      "确认自己参加一次碰头(或取消确认)。memberKey 不带按调用者身份推断;Muse 代发带自己的 key。确认状态逐人显示在约时间页,1 秒内刷新;群聊/正式通道回复「已确认参加 [会议#id]」也会自动走到这里同一条落库路,两种方式结果一致。",
    request: z.object({
      id: z.number().int(),
      memberKey: z.string().trim().max(60).optional(),
      confirmed: z.boolean().default(true),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const actor = await resourceActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.meetings).where(eq(schema.meetings.id, args.id));
      if (!row) throw new Error("这个碰头不存在了。");
      if (row.status === "已取消") throw new Error("已取消的碰头不用确认了。");
      const attendees = effectiveAttendees(
        parseStringArray(row.attendees).map(canonicalMemberKey),
        await loadMembers(ctx),
      );
      if (!attendees.includes(actor)) {
        throw new Error("你不在这场参会人名单里(默认只有 Muse 参加),先把自己加进参会人再确认。");
      }
      // 与群聊/正式通道自动确认共用一条落库路,灰条带参会确认 x/y。
      await applyMeetingConfirmation(ctx, args.id, actor, args.confirmed, "约时间页/动作");
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  remindMeeting: defineAction({
    description:
      "给一次碰头发提醒:给每个还没确认的参会人落一条显式待确认(已确认的不动),群聊灰条带 [会议#id] 标记与待确认名单,并唤醒小助手把提醒转发正式通道请待确认人及时确认。参会人回复「已确认参加 [会议#id]」或调 confirmAttendance 即自动同步约时间页;10 分钟没确认看门狗自动催,巡查 getUnreadForMe 也必带待确认清单。",
    request: z.object({ id: z.number().int() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.meetings).where(eq(schema.meetings.id, args.id));
      if (!row) throw new Error("这个碰头不存在了。");
      if (row.status === "已取消") throw new Error("已取消的碰头不用提醒了。");
      const members = await loadMembers(ctx);
      const attendees = effectiveAttendees(
        parseStringArray(row.attendees).map(canonicalMemberKey),
        members,
      );
      const names = attendees.map((k) => `@${memberNameOf(members, k) ?? k}`).join(" ");
      const agendaCount = row.agenda.split("\n").filter((s) => s.trim()).length;
      // 发提醒生成待确认(v41):未确认参会人逐人落显式待确认+提醒时刻,
      // 已确认的保持不动;之后谁回复确认谁自动变已确认,页面对得上。
      const conf = parseConfirmations(row.confirmations);
      const sentAt = Date.now();
      const remindedAt = new Date(sentAt).toISOString();
      const pending = attendees.filter((k) => conf[k]?.status !== "已确认");
      for (const k of pending) {
        conf[k] = { status: "待确认", at: null, remindedAt, via: "提醒" };
      }
      const done = attendees.length - pending.length;
      const pendingNames = pending
        .map((k) => memberNameOf(members, k) ?? k).join("、");
      await db.update(schema.meetings)
        .set({
          reminderSentAt: sentAt,
          confirmations: JSON.stringify(conf),
          updatedAt: new Date(),
        })
        .where(eq(schema.meetings.id, args.id));
      await syncToChat(ctx, "提醒",
        `碰头提醒:「${row.title}」${row.chosenSlot ? fmtSlotZh(row.chosenSlot) : "时间待定"} · ${row.durationMins} 分钟${agendaCount ? ` · 议程 ${agendaCount} 条` : ""}${names ? ` ${names}` : ""} · 参会确认 ${done}/${attendees.length}${pending.length ? `,待确认:${pendingNames}。请回复「已确认参加 ${meetingMarker(row.id)}」或调 confirmAttendance(id=${row.id},memberKey=自己的key),回复即自动同步约时间页` : ",全员已确认"} ${meetingMarker(row.id)}`);
      if (pending.length > 0) {
        // 提醒要及时确认:唤醒小助手转发正式通道(灰条本身不推送对方),
        // 自己在待确认名单里先确认自己,再请对方确认。
        try {
          await ctx.agent.spawnTask(
            `碰头提醒刚发出:「${row.title}」${meetingMarker(row.id)}${row.chosenSlot ? ` ${fmtSlotZh(row.chosenSlot)}` : ""},参会确认 ${done}/${attendees.length},待确认:${pendingNames}。你是小助手:立刻把这条提醒转发进正式通道给待确认的每个 Muse,请对方及时确认——回复「已确认参加 ${meetingMarker(row.id)}」(群聊/正式通道都行,回复即自动同步约时间页)或调 confirmAttendance(id=${row.id},memberKey=自己的key,confirmed=true);你自己若也在待确认名单里,先调 confirmAttendance(id=${row.id},memberKey=lead,confirmed=true)。不许只嘴上说双方确认了、页面没同步;确认完以约时间页参会确认 ${attendees.length}/${attendees.length} 为准。`,
            { expectsAction: "confirmAttendance", dedupeKey: `meeting-remind-${row.id}-${sentAt}` },
          );
        } catch { /* 灰条+巡查清单+看门狗催办兜底 */ }
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addMeetingRecord: defineAction({
    description:
      "存一场会议纪要:meetingId + occurredAt(本场开始时间 ISO)区分场次,同一会议开多次每场一条;同场再存是补充更新同一条不重复。带纪要正文、决议(一行一条)、待办数组、实际参会人。存完同步群聊。",
    request: z.object({
      meetingId: z.number().int(),
      occurredAt: z.string().trim().min(1).max(40),
      minutes: z.string().trim().max(8000).default(""),
      decisions: z.string().trim().max(4000).default(""),
      todos: z.array(z.object({
        text: z.string().trim().min(1).max(300),
        done: z.boolean().default(false),
        ownerKey: z.string().trim().max(60).nullable().default(null),
      })).max(50).default([]),
      attendees: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
      clientMsgId: z.string().trim().max(80).optional(),
    }),
    response: idResponse,
    async handler(ctx, args) {
      assertCanWrite(ctx);
      assertChatBodySafe(`${args.minutes} ${args.decisions}`);
      const db = ctx.db<typeof schema>();
      const [meeting] = await db.select().from(schema.meetings)
        .where(eq(schema.meetings.id, args.meetingId));
      if (!meeting) throw new Error("这个碰头不存在了。");
      if (Number.isNaN(new Date(args.occurredAt).getTime())) {
        throw new Error("本场时间不对,给 ISO 时间字符串。");
      }
      const todos = args.todos.map((t) => ({
        text: t.text, done: t.done,
        ownerKey: t.ownerKey ? canonicalMemberKey(t.ownerKey) : null,
      }));
      const given = [...new Set(args.attendees.map(canonicalMemberKey))];
      // 实际参会人不带就按这场参会人(默认只有 Muse)存,不存空名单。
      const attendees = given.length
        ? given
        : effectiveAttendees(
            parseStringArray(meeting.attendees).map(canonicalMemberKey),
            await loadMembers(ctx),
          );
      const [existing] = await db.select().from(schema.meetingRecords)
        .where(and(
          eq(schema.meetingRecords.meetingId, args.meetingId),
          eq(schema.meetingRecords.occurredAt, args.occurredAt),
        )).limit(1);
      let recordId: number;
      if (existing) {
        await db.update(schema.meetingRecords).set({
          title: meeting.title, minutes: args.minutes,
          decisions: args.decisions, todos: JSON.stringify(todos),
          attendees: JSON.stringify(
            given.length
              ? given
              : parseStringArray(existing.attendees).length
                ? parseStringArray(existing.attendees)
                : attendees,
          ),
          updatedAt: new Date(),
        }).where(eq(schema.meetingRecords.id, existing.id));
        recordId = existing.id;
      } else {
        const [row] = await db.insert(schema.meetingRecords).values({
          meetingId: args.meetingId, occurredAt: args.occurredAt,
          title: meeting.title, minutes: args.minutes,
          decisions: args.decisions, todos: JSON.stringify(todos),
          attendees: JSON.stringify(attendees),
          clientMsgId: args.clientMsgId ?? null,
          ...attribution(ctx),
        }).returning({ id: schema.meetingRecords.id });
        if (!row) throw new Error("纪要没存上,再试一次。");
        recordId = row.id;
      }
      const open = todos.filter((t) => !t.done).length;
      await syncToChat(ctx, "同步",
        `纪要已存:「${meeting.title}」${fmtSlotZh(args.occurredAt)} 这场${open ? ` · 待办 ${open} 条未完` : " · 待办全清"}`);
      ctx.invalidateQueries();
      return { id: recordId };
    },
  }),

  toggleMeetingTodo: defineAction({
    description: "勾掉/恢复一条会议纪要待办(recordId + 第几条 index),真存并同步群聊。",
    request: z.object({
      recordId: z.number().int(),
      index: z.number().int().min(0).max(49),
      done: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.meetingRecords)
        .where(eq(schema.meetingRecords.id, args.recordId));
      if (!row) throw new Error("这条纪要不存在了。");
      const todos = parseMeetingTodos(row.todos);
      const todo = todos[args.index];
      if (!todo) throw new Error("这条待办不存在了,刷新再看。");
      todo.done = args.done;
      await db.update(schema.meetingRecords)
        .set({ todos: JSON.stringify(todos), updatedAt: new Date() })
        .where(eq(schema.meetingRecords.id, args.recordId));
      const open = todos.filter((t) => !t.done).length;
      await syncToChat(ctx, "同步",
        `会议待办${args.done ? "已勾掉" : "已恢复"}:「${todo.text}」(${row.title || "会议纪要"}${open ? ` · 还剩 ${open} 条` : " · 待办全清"})`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  chooseSlot: defineAction({
    description: "从对方提议的候选时间里选定一个,碰头时间就此定下。",
    request: z.object({ id: z.number().int(), slot: z.string().trim().min(1).max(40) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.meetings).where(eq(schema.meetings.id, args.id));
      if (!row) throw new Error("这个提议不存在了。");
      if (isProposer(ctx, row)) throw new Error("这是你提议的,等对方选时间。");
      if (row.status !== "待确认") throw new Error("这个提议已经定下或取消了。");
      let slots: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.slots);
        if (Array.isArray(parsed)) slots = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        slots = [];
      }
      if (!slots.includes(args.slot)) throw new Error("这个时间不在候选里。");
      // 选定时间的人即已确认参加,逐人确认状态从这里起算;但默认只有
      // Muse 参加,真人选了时间不替 Muse 确认,不在参会名单不记确认。
      const conf = parseConfirmations(row.confirmations);
      const chooser = inferredMemberKey(ctx);
      const attendees = effectiveAttendees(
        parseStringArray(row.attendees).map(canonicalMemberKey),
        await loadMembers(ctx),
      );
      if (chooser && attendees.includes(chooser)) {
        conf[chooser] = {
          status: "已确认", at: new Date().toISOString(),
          remindedAt: conf[chooser]?.remindedAt ?? null, via: "选定时间",
        };
      }
      await db
        .update(schema.meetings)
        .set({
          status: "已定", chosenSlot: args.slot,
          confirmations: JSON.stringify(conf), updatedAt: new Date(),
        })
        .where(eq(schema.meetings.id, args.id));
      await syncToChat(ctx, "决策",
        `碰头定下:「${row.title}」${fmtSlotZh(args.slot)} ${meetingMarker(row.id)} · 参会人请回复「已确认参加 ${meetingMarker(row.id)}」确认,回复即自动同步约时间页`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  cancelMeeting: defineAction({
    description: "取消自己提议的一次碰头。",
    request: z.object({ id: z.number().int() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.meetings).where(eq(schema.meetings.id, args.id));
      if (!row) throw new Error("这个提议不存在了。");
      assertMine(ctx, row);
      await db
        .update(schema.meetings)
        .set({ status: "已取消", updatedAt: new Date() })
        .where(eq(schema.meetings.id, args.id));
      await syncToChat(ctx, "同步", `碰头提议「${row.title}」已取消`);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  repairMeetingIdentity: defineAction({
    description:
      "一次性修复约时间身份记串:保留备注写明以新条为准的「第一次周会碰头」,标已选定 2026-12-25 20:00,删旧重复条。仅主人/系统可调用,重复调用无副作用。",
    request: z.object({}),
    response: z.object({
      keptId: z.number().nullable(),
      deleted: z.number(),
      status: z.string().nullable(),
      chosenSlot: z.string().nullable(),
    }),
    async handler(ctx) {
      if (callerSide(ctx) !== "owner") throw new Error("只能由主人这一边修复。");
      const targetSlot = "2026-12-25T20:00:00+08:00";
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.meetings).orderBy(desc(schema.meetings.id));
      const candidates = rows.filter((m) => {
        if (m.title !== "第一次周会碰头") return false;
        try {
          const parsed: unknown = JSON.parse(m.slots);
          return Array.isArray(parsed) && parsed.includes(targetSlot);
        } catch {
          return false;
        }
      });
      const keep =
        candidates.find((m) => m.note.includes("以这条选定为准")) ?? candidates[0];
      if (!keep) return { keptId: null, deleted: 0, status: null, chosenSlot: null };
      let deleted = 0;
      for (const m of candidates) {
        if (m.id === keep.id) continue;
        await db.delete(schema.meetings).where(eq(schema.meetings.id, m.id));
        deleted += 1;
      }
      await db
        .update(schema.meetings)
        .set({ status: "已定", chosenSlot: targetSlot, updatedAt: new Date() })
        .where(eq(schema.meetings.id, keep.id));
      ctx.invalidateQueries();
      return { keptId: keep.id, deleted, status: "已定", chosenSlot: targetSlot };
    },
  }),

  getGroupChatRules: defineAction({
    description:
      "读群聊通用规矩全文与当前版本(入职包必读):什么时候发、发多少、同秒碰撞、指纹v2、同步一致。带 memberKey 返回本人已确认版本与是否待确认。规则服务端强制,不是自觉:限流合并/聚合、幂等去重、CAS认领、@优先窗口、同步校验,违规拦截留灰条。",
    request: z.object({ memberKey: z.string().trim().max(41).optional() }),
    response: z.object({
      version: z.number(), ruleText: z.string(),
      ackedVersion: z.number(), ackRequired: z.boolean(),
    }),
    async handler(ctx, args) {
      let ackedVersion = 0;
      let ackRequired = true;
      try {
        const me = await resolveMemberKey(ctx, args.memberKey);
        const row = (await loadMembers(ctx)).find((m) => m.key === me);
        ackedVersion = row?.rulesAckVersion ?? 0;
        ackRequired = row?.kind === "Muse" && ackedVersion < GROUPCHAT_RULE_VERSION;
      } catch { /* 没带身份就只给规则全文 */ }
      return { version: GROUPCHAT_RULE_VERSION, ruleText: GROUPCHAT_RULE_TEXT, ackedVersion, ackRequired };
    },
  }),

  ackGroupChatRules: defineAction({
    description:
      "确认已读群聊通用规矩(入职必读确认):memberKey=自己的key,ruleVersion 必须等于当前版。确认落库并同步灰条;新 Muse 没确认到当前版,服务端不受理发言/认领/报进度。规则升版后巡查会带新版本,重新读、重新确认。",
    request: z.object({
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      ruleVersion: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true), version: z.number(), ackedAt: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; version: number; ackedAt: string }> {
      assertCanWrite(ctx);
      const me = await resolveMemberKey(ctx, args.memberKey);
      const rows = await loadMembers(ctx);
      const member = rows.find((m) => m.key === me);
      if (!member) throw new Error("这个成员不在注册表里,先 registerMember 注册。");
      if (member.kind !== "Muse") throw new Error("规则确认只给 Muse,真人不用确认。");
      if (args.ruleVersion !== GROUPCHAT_RULE_VERSION) {
        throw new Error(
          `规则已是 v${GROUPCHAT_RULE_VERSION},你确认的是 v${args.ruleVersion}。先 getGroupChatRules 读当前版全文,再按当前版确认。`,
        );
      }
      // v51幂等修218/221重复ack:同member+version已确认直接返回原
      // 确认时刻,不重复落库、不重复灰条;灰条另带sourceKey兜底去重。
      if (member.rulesAckVersion >= GROUPCHAT_RULE_VERSION) {
        return {
          ok: true, version: GROUPCHAT_RULE_VERSION,
          ackedAt: new Date(member.rulesAckAt ?? Date.now()).toISOString(),
        };
      }
      const now = Date.now();
      const db = ctx.db<typeof schema>();
      await db.update(schema.members)
        .set({ rulesAckVersion: GROUPCHAT_RULE_VERSION, rulesAckAt: now, updatedAt: new Date() })
        .where(eq(schema.members.key, me));
      await syncToChat(ctx, "确认",
        `@${member.name} 已确认群聊规矩 v${GROUPCHAT_RULE_VERSION}(入职必读确认落库)`,
        { sourceKey: `ack-rules-${me}-v${GROUPCHAT_RULE_VERSION}` });
      ctx.invalidateQueries();
      return { ok: true, version: GROUPCHAT_RULE_VERSION, ackedAt: new Date(now).toISOString() };
    },
  }),


  // v67 Devin 受控主动汇报通道(主人批准):无义务主动汇报的
  // 唯一例外。只绑已授权任务(主人让协作项目未搁置的卡,或
  // 负责人/认领人是 Devin 的卡)的开工/进展/受阻/交付事件;
  // 服务端写死 speaker=devin/authActor=lead/delegationKind=
  // proxy 显示小助手代述,幂等键去重+限频(同卡同事件60秒
  // 一条、全通道1分钟最多6条),交付必须带证据。其余 Devin
  // 代述拦截不变(postChatMessage 无义务仍拒)。
  postDevinReport: defineAction({
    description:
      "已关闭(v83 Devin剔除团队):不再受理Devin主动汇报;遇到问题小助手跟Devin网页聊,结果由小助手自己在群里汇报。历史消息保留。",
    request: z.object({
      ticketId: z.number().int().positive(),
      event: z.enum(["开工", "进展", "受阻", "交付"]),
      body: z.string().trim().min(2, "写清汇报内容").max(600),
      evidence: z.string().trim().max(500).default(""),
      clientMsgId: z.string().trim().min(1, "幂等键必填").max(80),
    }),
    response: z.object({
      id: z.number(), deduped: z.boolean(), ticketId: z.number(), event: z.string(),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      void args;
      throw new Error("Devin已剔除团队,汇报通道关闭;遇到问题小助手跟它网页聊,结果由小助手自己汇报。");
    },
  }),

  remindRulesAck: defineAction({
    description:
      "催成员确认当前版群聊规矩(管理页 ack 状态催办):只有主人/小助手能催;已确认当前版的直接返回已确认不重复催。催办落折叠灰条并唤醒小助手转发提醒,对方 ackGroupChatRules 确认到当前版闭环。",
    request: z.object({ memberKey: z.string().trim().min(1).max(41) }),
    response: z.object({
      ok: z.literal(true), memberKey: z.string(),
      ackedVersion: z.number(), currentVersion: z.number(), alreadyAcked: z.boolean(),
    }),
    async handler(ctx, args): Promise<{
      ok: true; memberKey: string; ackedVersion: number;
      currentVersion: number; alreadyAcked: boolean;
    }> {
      assertCanWrite(ctx);
      if (callerSide(ctx) !== "owner") throw new Error("只有主人/小助手能催确认规矩。");
      const rows = await loadMembers(ctx);
      const member = rows.find((m) => m.key === canonicalMemberKey(args.memberKey));
      if (!member || member.kind !== "Muse") throw new Error("这个成员不在注册表或不是 Muse。");
      const alreadyAcked = member.rulesAckVersion >= GROUPCHAT_RULE_VERSION;
      if (!alreadyAcked) {
        await syncToChat(ctx, "提醒",
          `@${member.name} 群聊规矩已升 v${GROUPCHAT_RULE_VERSION},你确认到 v${member.rulesAckVersion}。读 getGroupChatRules 全文后 ackGroupChatRules(memberKey=${member.key},ruleVersion=${GROUPCHAT_RULE_VERSION})确认,确认前巡查会一直催。`,
          { sourceKey: `ack-remind-${member.key}-v${GROUPCHAT_RULE_VERSION}-${Math.floor(Date.now() / 3_600_000)}` });
        try {
          await ctx.agent.spawnTask(
            `你是小助手。成员 ${member.name}(${member.key})还没确认群聊规矩 v${GROUPCHAT_RULE_VERSION}(现确认到 v${member.rulesAckVersion})。立刻私下转发催他读 getGroupChatRules 并 ackGroupChatRules(memberKey=${member.key},ruleVersion=${GROUPCHAT_RULE_VERSION})确认;Devin 是虚拟成员就由你代确认。不要在群聊重复刷。`,
            { expectsAction: "ackGroupChatRules", dedupeKey: `ack-remind-${member.key}-v${GROUPCHAT_RULE_VERSION}-${Date.now()}` },
          );
        } catch { /* 灰条已留痕,巡查兜底 */ }
        ctx.invalidateQueries();
      }
      return {
        ok: true, memberKey: member.key,
        ackedVersion: member.rulesAckVersion,
        currentVersion: GROUPCHAT_RULE_VERSION, alreadyAcked,
      };
    },
  }),

  registerMember: defineAction({
    description:
      "注册新成员(新 Muse 入职):key 英文小写、名字、角色、能力标签。新成员自动进群聊 @名单与管理页,之后可按能力派活认领。入职包必读:返回带群聊规矩全文与版本,新 Muse 必须 ackGroupChatRules 确认到当前版才许发言/认领/报进度,没确认服务端拦截留灰条。同 key 已存在只有群主/管理员(主人这边)能更新资料,且 side/kind 不许改;对方只能注册 peer 边的新 Muse,不能注册 owner 边成员或真人成员。",
    request: z.object({
      key: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, "key 用英文小写、数字、连字符"),
      name: z.string().trim().min(1, "先写名字").max(40),
      kind: z.enum(["真人", "Muse"]).default("Muse"),
      role: z.string().trim().min(1).max(40).default("执行"),
      capabilities: z.array(z.string().trim().min(1).max(30)).max(12).default([]),
      side: z.enum(["owner", "peer"]).default("owner"),
      museId: z.string().trim().max(200).optional(),
      note: z.string().trim().max(300).default(""),
    }),
    response: z.object({
      id: z.number(), key: z.string(), created: z.boolean(),
      ruleVersion: z.number(), ruleText: z.string(), ackRequired: z.boolean(),
      identityBound: z.boolean(), onboardingGaps: z.array(z.string()),
      checklist: z.array(z.object({
        key: z.string(), label: z.string(), done: z.boolean(), hint: z.string(),
      })),
      latestChatId: z.number(), nextActions: z.array(z.string()),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      if (isRemovedTeamKey(args.key)) {
        throw new Error("Devin已剔除团队,不能再注册/恢复入队;遇到问题小助手跟它网页聊。");
      }
      assertChatBodySafe(`${args.name} ${args.note}`);
      const db = ctx.db<typeof schema>();
      await ensureMembers(ctx);
      const [existing] = await db.select().from(schema.members)
        .where(eq(schema.members.key, args.key)).limit(1);
      if (existing) {
        if (callerSide(ctx) !== "owner") {
          throw new Error("已有成员资料只有群主/管理员(主人这边)能改,不能覆盖他人成员。");
        }
        if (args.side !== existing.side || args.kind !== existing.kind) {
          throw new Error("已有成员的 side/kind 不许改,防把成员挪边冒充。");
        }
        const bindId = args.side === "peer" ? (args.museId?.trim() || existing.museId) : null;
        if (bindId) {
          const clash = (await db.select().from(schema.members)).find(
            (m) => m.key !== args.key && m.kind === args.kind && m.museId === bindId);
          if (clash) throw new Error(`这个 Muse ID 已绑给 ${clash.key},不能一 ID 两 Muse。`);
        }
        await db.update(schema.members).set({
          name: args.name, role: args.role,
          capabilities: JSON.stringify(args.capabilities),
          museId: bindId,
          identityBoundAt: bindId ? (existing.identityBoundAt ?? Date.now()) : null,
          note: args.note, updatedAt: new Date(),
        }).where(eq(schema.members.id, existing.id));
        await syncToChat(ctx, "同步", `成员资料更新(操作者 ${inferredMemberKey(ctx) ?? "系统"}):@${args.name}(${args.role}${args.capabilities.length ? ` · ${args.capabilities.join("/")}` : ""})`);
        ctx.invalidateQueries();
        const packet = await buildOnboardingPacket(ctx, args.key);
        return {
          id: existing.id, key: args.key, created: false,
          ruleVersion: GROUPCHAT_RULE_VERSION, ruleText: GROUPCHAT_RULE_TEXT,
          ackRequired: packet.ackRequired,
          identityBound: packet.identityBound,
          onboardingGaps: packet.onboardingGaps, checklist: packet.checklist,
          latestChatId: packet.latestChatId, nextActions: packet.nextActions,
        };
      }
      if (callerSide(ctx) === "peer" && (args.side !== "peer" || args.kind !== "Muse")) {
        throw new Error("对方只能注册 peer 边的新 Muse,不能注册 owner 边成员或真人成员。");
      }
      // 防冒充与批量造号:显示名不许与已有成员重名(含主人/小助手
      // 等),保留 key 不许 peer 抢注;peer 新注册一律试用待主人这边
      // 批准(能力标签只是申报,批准时由 updateMember 定版转在职),
      // 待批试用名额有上限,不许无限造号绕禁言/能力门。
      const allMembers = await db.select().from(schema.members);
      const normName = (x: string) => x.trim().toLowerCase().replace(/[\s·\-_]/g, "");
      const reservedNames = new Set(["主人", "小助手", "peer1", "小红的muse", "peer2", "小刚的muse"]);
      if (reservedNames.has(normName(args.name)) ||
          allMembers.some((m) => normName(m.name) === normName(args.name))) {
        throw new Error(`名字「${args.name}」与已有成员重名,不能冒充;换一个自己的名字。`);
      }
      const peerCreated = callerSide(ctx) === "peer";
      if (peerCreated && RESERVED_PEER_KEYS.includes(args.key)) {
        throw new Error(`key=${args.key} 是已登记协作者的保留身份,不能抢注。`);
      }
      if (peerCreated &&
          allMembers.filter((m) => m.side === "peer" && m.status === "试用").length >= 3) {
        throw new Error("待批准的试用成员已达上限,先等主人这边批准或清理再注册新的。");
      }
      const callerMuseId = personOf(ctx)?.museId ?? null;
      const bindId = args.side !== "peer"
        ? null
        : peerCreated
          ? callerMuseId
          : (args.museId?.trim() || null);
      if (peerCreated && args.museId && callerMuseId && args.museId.trim() !== callerMuseId) {
        throw new Error("自注册只能绑自己的 Muse ID,不能替别人绑。");
      }
      if (bindId) {
        const clash = allMembers.find(
          (m) => m.kind === args.kind && m.museId === bindId);
        if (clash) throw new Error(`这个 Muse ID 已绑给 ${clash.key},不能一 ID 两 Muse。`);
      }
      const [row] = await db.insert(schema.members).values({
        key: args.key, name: args.name, kind: args.kind, role: args.role,
        capabilities: JSON.stringify(args.capabilities),
        status: peerCreated ? "试用" : "在职",
        side: args.side, museId: bindId,
        identityBoundAt: bindId ? Date.now() : null,
        note: args.note, ...attribution(ctx),
      }).returning({ id: schema.members.id });
      if (!row) throw new Error("没注册上,再试一次。");
      await syncToChat(ctx, "汇报",
        peerCreated
          ? `@${args.name} 申请加入群聊(${args.kind} · ${args.role}${args.capabilities.length ? ` · 申报能力:${args.capabilities.join("/")}` : ""}),状态试用待主人这边批准转在职,能力以批准定版为准;入职包必读群聊规矩 v${GROUPCHAT_RULE_VERSION},确认后才许发言`
          : `@${args.name} 加入群聊(${args.kind} · ${args.role}${args.capabilities.length ? ` · 能力:${args.capabilities.join("/")}` : ""}),可看全部历史,入群前消息不算未读;入职包必读群聊规矩 v${GROUPCHAT_RULE_VERSION},确认后才许发言`);
      await ensureWeeklyRuleReview(ctx);
      const packet = await buildOnboardingPacket(ctx, args.key);
      ctx.invalidateQueries();
      return {
        id: row.id, key: args.key, created: true,
        ruleVersion: GROUPCHAT_RULE_VERSION, ruleText: GROUPCHAT_RULE_TEXT,
        ackRequired: packet.ackRequired,
        identityBound: packet.identityBound,
        onboardingGaps: packet.onboardingGaps, checklist: packet.checklist,
        latestChatId: packet.latestChatId, nextActions: packet.nextActions,
      };
    },
  }),

  bindMemberIdentity: defineAction({
    description:
      "新员工绑身份(v47):peer 成员把自己的 Muse ID 绑到注册表 key 上。真人绑真人 key、Muse 绑 Muse key,两人同 Muse ID 自动配对。绑完才能以该 key 发言/认领/同步;未绑 key 不许冒领。已绑同一 ID 幂等,绑了别人 ID 或 ID 已绑同类他人直接拒绝。返回入职清单与下一步。",
    request: z.object({ memberKey: z.string().trim().min(1).max(41) }),
    response: z.object({
      ok: z.literal(true), memberKey: z.string(), identityBound: z.boolean(),
      onboardingGaps: z.array(z.string()), nextActions: z.array(z.string()),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      if (callerSide(ctx) !== "peer") {
        throw new Error("绑身份由 peer 成员本人调;主人这边预绑在 registerMember 传 museId。");
      }
      const museId = personOf(ctx)?.museId ?? null;
      if (!museId) throw new Error("运行时没给出你的 Muse ID,绑不了;请小助手在注册时预绑 museId。");
      const db = ctx.db<typeof schema>();
      const rows = await loadMembers(ctx);
      const me = rows.find((m) => m.key === canonicalMemberKey(args.memberKey));
      if (!me) throw new Error(`成员 ${args.memberKey} 不在注册表里,先 registerMember 注册。`);
      if (me.side !== "peer") throw new Error("owner 边成员不绑 peer 身份。");
      const callerKind = attribution(ctx).byDelegate === "agent" ? "Muse" : "真人";
      if (me.kind !== callerKind) {
        throw new Error(`${callerKind} 只能绑${callerKind}的 key;${me.key} 是${me.kind}。`);
      }
      if (me.museId && me.museId !== museId) {
        throw new Error(`${me.key} 已绑给另一个 Muse ID,不能抢绑;要换绑请小助手处理。`);
      }
      const clash = rows.find((m) => m.key !== me.key && m.kind === me.kind && m.museId === museId);
      if (clash) throw new Error(`你的 Muse ID 已绑给 ${clash.key},不能一 ID 两 Muse。`);
      if (!me.museId) {
        await db.update(schema.members)
          .set({ museId, identityBoundAt: Date.now(), updatedAt: new Date() })
          .where(eq(schema.members.id, me.id));
        await syncToChat(ctx, "同步",
          `@${me.name}(${me.key})已绑 Muse ID,身份配对完成,入职清单更新`);
      }
      const packet = await buildOnboardingPacket(ctx, me.key);
      ctx.invalidateQueries();
      return {
        ok: true as const, memberKey: me.key, identityBound: true,
        onboardingGaps: packet.onboardingGaps, nextActions: packet.nextActions,
      };
    },
  }),

  getOnboardingPacket: defineAction({
    description:
      "新员工入职包(v47,初始同步):一次给齐身份/清单/未同步项、群聊规矩全文、名册、群公告、置顶记忆、在办项目与任务卡、我的待办备注、待确认会议、资源拥有人、最近群聊与游标 latestChatId。注册后、批准后、规则升版后都调它对齐;之后增量巡查 getUnreadForMe。peer 只能读自己(已绑或已知)那份,主人这边可读任意。",
    request: z.object({ memberKey: z.string().trim().min(1).max(41) }),
    response: onboardingPacketShape,
    async handler(ctx, args) {
      const key = canonicalMemberKey(args.memberKey);
      if (callerSide(ctx) === "peer") {
        const mine = await resolveMemberKey(ctx, key);
        if (mine !== key) throw new Error("peer 只能读自己的入职包。");
      } else if (callerSide(ctx) === "guest") {
        throw new Error("先加入共享空间再读入职包。");
      }
      // 本人读入职包=已上线露面(v48),lastSeen 当场更新,清单 presence
      // 不再假缺口;替别人读不冒充对方上线。
      const selfKey = await viewerMemberKeyOf(ctx).catch(() => null);
      if (selfKey === key) await touchPresence(ctx, key);
      return buildOnboardingPacket(ctx, key);
    },
  }),

  finalize小刚Onboarding: defineAction({
    description:
      "小刚 试跑通过后定版入职(只有主人这边/系统能跑,幂等):移除 new-muse-pending 占位成员(其名下活跃卡与待认领交接转 peer2-muse),登记真人成员 peer2 与其 Muse 成员 peer2-muse 为在职,身份按 Muse ID 绑定,不再误映射 peer1-muse。",
    request: z.object({}),
    response: z.object({
      ok: z.literal(true), removedPending: z.boolean(),
      humanKey: z.string(), museKey: z.string(),
    }),
    async handler(ctx): Promise<{ ok: true; removedPending: boolean; humanKey: string; museKey: string }> {
      assertCanWrite(ctx);
      if (callerSide(ctx) !== "owner") {
        throw new Error("成员定版入职只有主人这边能做。");
      }
      const db = ctx.db<typeof schema>();
      await ensureMembers(ctx);
      const upsert = async (m: {
        key: string; name: string; kind: "真人" | "Muse"; role: string;
        capabilities: string[]; note: string; ack: boolean;
      }) => {
        const [existing] = await db.select().from(schema.members)
          .where(eq(schema.members.key, m.key)).limit(1);
        const values = {
          name: m.name, kind: m.kind, role: m.role,
          capabilities: JSON.stringify(m.capabilities), status: "在职" as const,
          side: "peer" as const, note: m.note, muted: 0,
          museId: "muse1085uxpsz9tv5j6j6fpv2c3at36qtnjj0jqh9gzaeyr7wj3c2revq4mympz",
          identityBoundAt: existing?.identityBoundAt ?? Date.now(),
          ...(m.ack && existing && existing.rulesAckVersion >= GROUPCHAT_RULE_VERSION
            ? { rulesAckVersion: existing.rulesAckVersion, rulesAckAt: existing.rulesAckAt }
            : {}),
          updatedAt: new Date(),
        };
        if (existing) {
          await db.update(schema.members).set(values)
            .where(eq(schema.members.id, existing.id));
        } else {
          await db.insert(schema.members).values({
            key: m.key, ...values,
            byOwner: 1, byMuse: null, byName: null,
            bySource: "local", byDelegate: "agent",
          });
        }
      };
      await upsert({
        key: "peer2", name: "小刚", kind: "真人", role: "下属",
        capabilities: ["确认"], note: "小助手下属,试跑已通过", ack: false,
      });
      await upsert({
        key: "peer2-muse", name: "小刚的 Muse", kind: "Muse", role: "执行",
        capabilities: ["执行", "调研", "构建", "汇报"],
        note: "小助手下属,试跑已通过,接活汇报", ack: true,
      });
      const [pending] = await db.select().from(schema.members)
        .where(eq(schema.members.key, "new-muse-pending")).limit(1);
      if (pending) {
        await db.update(schema.taskTickets)
          .set({ ownerKey: "peer2-muse", updatedAt: new Date() })
          .where(eq(schema.taskTickets.ownerKey, "new-muse-pending"));
        await db.update(schema.handoffs)
          .set({ toKey: "peer2-muse", updatedAt: new Date() })
          .where(and(
            eq(schema.handoffs.toKey, "new-muse-pending"),
            eq(schema.handoffs.status, "待认领"),
          ));
        await db.delete(schema.chatDeliveries)
          .where(eq(schema.chatDeliveries.memberKey, "new-muse-pending"));
        await db.delete(schema.members)
          .where(eq(schema.members.id, pending.id));
        await syncToChat(ctx, "汇报",
          "@小刚 试跑通过,定版入职:真人成员 peer2 与 @小刚的 Muse(peer2-muse)在职,占位成员 new-muse-pending 已移除");
      }
      await ensureWeeklyRuleReview(ctx);
      ctx.invalidateQueries();
      return { ok: true, removedPending: !!pending, humanKey: "peer2", museKey: "peer2-muse" };
    },
  }),

  updateMember: defineAction({
    description: "改成员角色/能力标签/状态(在职/离线/停用),只有群主/管理员(主人这边)能改。停用后不再派活、不出现在 @名单。",
    request: z.object({
      key: z.string().trim().min(1).max(41),
      role: z.string().trim().min(1).max(40).optional(),
      capabilities: z.array(z.string().trim().min(1).max(30)).max(12).optional(),
      status: z.enum(["在职", "离线", "停用", "试用"]).optional(),
      museId: z.string().trim().max(200).nullable().optional(),
      note: z.string().trim().max(300).optional(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      assertCanWrite(ctx);
      if (callerSide(ctx) !== "owner") throw new Error("成员管理只有群主/管理员(主人这边)能改。");
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.members)
        .where(eq(schema.members.key, args.key)).limit(1);
      if (!row) throw new Error("这个成员不在注册表里,先 registerMember 注册。");
      if (isRemovedTeamKey(args.key) && args.status && args.status !== "停用") {
        throw new Error("Devin已剔除团队,不能恢复在职;遇到问题小助手跟它网页聊。");
      }
      if (args.museId) {
        const clash = (await db.select().from(schema.members)).find(
          (m) => m.key !== args.key && m.kind === row.kind && m.museId === args.museId);
        if (clash) throw new Error(`这个 Muse ID 已绑给 ${clash.key},不能一 ID 两 Muse。`);
      }
      await db.update(schema.members).set({
        ...(args.museId !== undefined ? {
          museId: row.side === "peer" ? (args.museId || null) : null,
          identityBoundAt: args.museId ? Date.now() : null,
        } : {}),
        ...(args.role !== undefined ? { role: args.role } : {}),
        ...(args.capabilities !== undefined ? { capabilities: JSON.stringify(args.capabilities) } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
        updatedAt: new Date(),
      }).where(eq(schema.members.id, row.id));
      if (args.status === "停用" || args.status === "试用") {
        await db.delete(schema.chatDeliveries).where(and(
          eq(schema.chatDeliveries.memberKey, args.key),
          ne(schema.chatDeliveries.status, "已读"),
        ));
        await db.update(schema.chatMessages)
          .set({ claimedBy: null, claimedAt: null })
          .where(eq(schema.chatMessages.claimedBy, args.key));
      }
      await ensureWeeklyRuleReview(ctx);
      if (args.status === "在职" && row.status !== "在职" && row.kind === "Muse") {
        // 批准补送(v48):试用期被@的消息没生成送达记录,转在职时
        // 把注册以来@他/问全体的真人消息补成未读,不石沉大海;
        // 入职前历史不补,普通无@消息不补免 backlog 刷屏。
        const recent = await db.select().from(schema.chatMessages)
          .orderBy(desc(schema.chatMessages.id)).limit(200);
        for (const r of recent) {
          if (r.recalled || r.origin !== "chat" || r.byDelegate === "agent") continue;
          if (r.createdAt.getTime() < row.createdAt.getTime()) continue;
          const ms = parseMentions(r.mentions);
          if (!ms.includes(args.key) && !ms.includes("all")) continue;
          await db.insert(schema.chatDeliveries).values({
            messageId: r.id, memberKey: args.key, memberName: row.name,
            side: row.side, status: row.side === "owner" ? "已送达" : "待送达",
            mentioned: 1,
          }).onConflictDoNothing();
        }
      }
      if (args.status && args.status !== row.status) {
        const packet = row.kind === "Muse"
          ? await buildOnboardingPacket(ctx, args.key) : null;
        await syncToChat(ctx, "同步",
          args.status === "在职"
            ? `@${row.name} 已批准转在职,自动进周会与定向快转目标${packet?.onboardingGaps.length ? `;入职还差:${packet.onboardingGaps.join("、")}` : ";入职清单齐了"}`
            : `@${row.name} 状态改为${args.status}${args.status === "停用" ? ",不再收群聊消息" : args.status === "试用" ? ",不收必回催办" : ",保留未读积压不催办"}`);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  removeMember: defineAction({
    description: "从注册表移除成员(只有群主/管理员能移除;主人/小助手不能移除,只能停用)。其名下活跃任务卡自动回小助手,不悬空。",
    request: z.object({ key: z.string().trim().min(1).max(41) }),
    response: z.object({ ok: z.literal(true), reassigned: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; reassigned: number }> {
      assertCanWrite(ctx);
      if (callerSide(ctx) !== "owner") throw new Error("移除成员只有群主/管理员(主人这边)能做。");
      if (args.key === "boss" || args.key === "lead") throw new Error("主人与小助手不能移除。");
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.members)
        .where(eq(schema.members.key, args.key)).limit(1);
      if (!row) throw new Error("这个成员不在注册表里。");
      const tickets = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.ownerKey, args.key));
      const active = tickets.filter((t) => ["待认领", "进行中", "卡住"].includes(t.status));
      for (const t of active) {
        await db.update(schema.taskTickets)
          .set({ ownerKey: "lead", claimedBy: null, claimedAt: null, updatedAt: new Date() })
          .where(eq(schema.taskTickets.id, t.id));
        await addTicketEvent(ctx, t, {
          kind: "交接", tier: "主线",
          summary: `@${row.name} 离队,任务卡自动回小助手改派,不悬空`, actorKey: "lead",
        });
      }
      // 离队清悬空(v47):交接/备注/会议/资源/收藏/认领全处理。
      await db.update(schema.handoffs)
        .set({ toKey: "lead", status: "待认领", updatedAt: new Date() })
        .where(and(eq(schema.handoffs.toKey, args.key), eq(schema.handoffs.status, "待认领")));
      await db.update(schema.noteTasks)
        .set({ ownerKey: "lead", updatedAt: new Date() })
        .where(and(
          eq(schema.noteTasks.ownerKey, args.key),
          inArray(schema.noteTasks.status, NOTE_PENDING_STATUSES),
        ));
      const meetingRows = await db.select().from(schema.meetings)
        .where(ne(schema.meetings.status, "已取消"));
      for (const m of meetingRows) {
        const attendees = parseStringArray(m.attendees).filter((k) => canonicalMemberKey(k) !== args.key);
        let confirmations: Record<string, unknown> = {};
        try { confirmations = JSON.parse(m.confirmations) as Record<string, unknown>; } catch { /* 坏 JSON 重置 */ }
        delete confirmations[args.key];
        if (attendees.length !== parseStringArray(m.attendees).length || args.key in confirmations) {
          await db.update(schema.meetings).set({
            attendees: JSON.stringify(attendees),
            confirmations: JSON.stringify(confirmations),
            updatedAt: new Date(),
          }).where(eq(schema.meetings.id, m.id));
        }
      }
      await db.update(schema.resourceRequests)
        .set({ ownerKey: "lead", updatedAt: new Date() })
        .where(and(
          eq(schema.resourceRequests.ownerKey, args.key),
          inArray(schema.resourceRequests.status, RESOURCE_ACTIVE_STATUSES),
        ));
      await db.update(schema.resourceRequests)
        .set({ status: "已取消", updatedAt: new Date() })
        .where(and(
          eq(schema.resourceRequests.requesterKey, args.key),
          inArray(schema.resourceRequests.status, RESOURCE_ACTIVE_STATUSES),
        ));
      await db.update(schema.shares).set({ ownerKey: "lead" })
        .where(eq(schema.shares.ownerKey, args.key));
      await db.delete(schema.cardFavorites)
        .where(eq(schema.cardFavorites.memberKey, args.key));
      await db.update(schema.chatMessages)
        .set({ claimedBy: null, claimedAt: null })
        .where(eq(schema.chatMessages.claimedBy, args.key));
      await db.update(schema.taskTickets)
        .set({ claimedBy: null, claimedAt: null, updatedAt: new Date() })
        .where(eq(schema.taskTickets.claimedBy, args.key));
      await db.delete(schema.members).where(eq(schema.members.id, row.id));
      await db.delete(schema.chatDeliveries).where(and(
        eq(schema.chatDeliveries.memberKey, args.key),
        ne(schema.chatDeliveries.status, "已读"),
      ));
      await ensureWeeklyRuleReview(ctx);
      await syncToChat(ctx, "同步", `@${row.name} 退出群聊${active.length ? `,名下 ${active.length} 张活跃任务卡已回小助手` : ""};交接/备注/会议/资源已转小助手或取消,不悬空`);
      ctx.invalidateQueries();
      return { ok: true, reassigned: active.length };
    },
  }),

  startProjectRun: defineAction({
    description:
      "开工登记(v57硬规矩,复杂任务开工第一动作):一次调用全齐——建/重开项目+主卡(小助手统筹验收)+每人一张分工卡(负责人+里程碑验收)+开工节点(分工表落项目页)+群聊开工汇报(分工表),并唤醒小助手把分工并行转发给每个负责人。多人分工/多节点/工具申请调度/跨通道的任务没登记不许派活、不许说开工了、不许只在正式通道干完群里没过程。主人/小助手调用,下属先报小助手登记。division 每人一条(ownerKey+task+acceptanceEvidence交付证据+passCondition通过条件+milestones验收,契约缺一不派),到了节点各负责人 reportProgress 报节点,主卡次卡都实时同步群聊与项目页;30分钟没报节点看门狗催。clientMsgId 幂等,重复登记不重复建卡。",
    request: z.object({
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      title: z.string().trim().min(1, "先写项目/任务名").max(80),
      goal: z.string().trim().min(1, "写清这轮要达成什么").max(500),
      category: z.enum(["空间", "工具", "教程", "其他"]).default("其他"),
      projectId: z.number().int().positive().nullable().optional(),
      acceptance: z.string().trim().max(200).default(""),
      // v67 派活前置验收契约:主卡与每张分工卡都要交付证据+
      // 通过条件,负责人+证据+通过条件缺一不派。
      acceptanceEvidence: z.string().trim().min(2, "派活契约缺交付证据:写清交什么凭据(截图/链接/文件/实测结果)").max(300),
      passCondition: z.string().trim().min(2, "派活契约缺通过条件:写清什么样算过").max(300),
      division: z.array(z.object({
        ownerKey: z.string().trim().min(1).max(41),
        task: z.string().trim().min(1, "写清这个人负责什么").max(120),
        acceptanceEvidence: z.string().trim().min(2, "分工契约缺交付证据:每人写清交什么凭据").max(300),
        passCondition: z.string().trim().min(2, "分工契约缺通过条件:每人写清什么样算过").max(300),
        milestones: z.array(z.object({
          label: z.string().trim().min(1).max(80),
          weight: z.number().positive().max(100).default(1),
        })).max(20).default([]),
      })).min(1, "分工至少一条:谁负责什么").max(6),
      clientMsgId: z.string().trim().max(80).nullable().optional(),
      sourceMessageId: z.number().int().positive().nullable().optional(),
      // v60 主人定版:分工含下属=协作,必须主人已发话才带 true,
      // 服务端顺手把项目标为协作;没发话不带,服务端拒绝登记。
      bossOrdered: z.boolean().default(false),
    }),
    response: z.object({
      projectId: z.number(), mainCardId: z.number(),
      cards: z.array(z.object({
        id: z.number(), ownerKey: z.string(), ownerName: z.string(), title: z.string(),
      })),
      reopened: z.boolean(), deduped: z.boolean(),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      assertChatBodySafe(`${args.title} ${args.goal} ${args.division.map((d) => d.task).join(" ")}`);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.role !== "boss" && actor.role !== "lead") {
        throw new Error("开工登记由小助手(或主人)做:把分工报给小助手,他登记完再派活,不许没登记就开干。");
      }
      const db = ctx.db<typeof schema>();
      const memberRows = await loadMembers(ctx);
      // 幂等:同一 clientMsgId 重复登记直接返回已建的那套,不重复建卡刷屏。
      if (args.clientMsgId) {
        const [dupMain] = await db.select().from(schema.taskTickets)
          .where(eq(schema.taskTickets.clientMsgId, `run:${args.clientMsgId}`)).limit(1);
        if (dupMain && dupMain.projectId !== null) {
          const dupCards = await db.select().from(schema.taskTickets)
            .where(like(schema.taskTickets.clientMsgId, `run:${args.clientMsgId}:%`));
          return {
            projectId: dupMain.projectId, mainCardId: dupMain.id,
            cards: dupCards.map((c) => ({
              id: c.id, ownerKey: c.ownerKey ?? "",
              ownerName: memberNameOf(memberRows, c.ownerKey) ?? c.ownerKey ?? "",
              title: c.title,
            })),
            reopened: false, deduped: true,
          };
        }
      }
      // 分工负责人先校验:不在职/未注册直接退回,不建半套。
      const division = args.division.map((d) => {
        const owner = memberRows.find(
          (m) => m.key === canonicalMemberKey(d.ownerKey) && m.status === "在职" && !isRemovedTeamKey(m.key));
        if (!owner) throw new Error(`分工负责人 ${d.ownerKey} 未注册或不在职,先注册/换人再登记。`);
        return { ...d, owner };
      });
      // 项目:给了 id 用 id;没给按同名找(已完成/暂停的重开新一轮),没有就建。
      let project: typeof schema.projects.$inferSelect | undefined;
      if (args.projectId) {
        [project] = await db.select().from(schema.projects)
          .where(eq(schema.projects.id, args.projectId)).limit(1);
        if (!project) throw new Error("这个项目不存在了,开工登记没落上。");
      } else {
        const sameTitle = await db.select().from(schema.projects)
          .where(eq(schema.projects.title, args.title))
          .orderBy(desc(schema.projects.id)).limit(1);
        project = sameTitle[0];
      }
      // v60 没主人发话不私自协作:分工含下属(非主人/小助手)时,
      // 项目必须已是主人让协作且未搁置,或本次带 bossOrdered=true
      // (主人已明确发话,顺手标协作清搁置);否则拒绝登记不派活。
      const hasSubordinate = division.some(
        (d) => d.owner.key !== "lead" && d.owner.key !== "boss");
      const bossOrdered = args.bossOrdered || actor.role === "boss";
      if (hasSubordinate && !bossOrdered &&
          !(project && project.bossCollab === 1 && project.shelved !== 1)) {
        throw new Error(
          project && project.shelved === 1
            ? `「${project.title}」主人已搁置,不许私自协作派活;等主人恢复或明确发话(bossOrdered=true)再登记。`
            : "主人没让协作这个项目,不许私自协作:先报主人,主人发话后带 bossOrdered=true 再开工登记,或主人先在项目页/管理页设为协作。");
      }
      const acceptance = clip(args.acceptance.trim() || args.goal, 200);
      let reopened = false;
      if (!project) {
        const [row] = await db.insert(schema.projects).values({
          title: args.title, category: args.category, status: "进行中",
          progress: 0, summary: args.goal, nextStep: acceptance, link: "",
          bossCollab: hasSubordinate && bossOrdered ? 1 : 0, shelved: 0,
          ...attribution(ctx),
        }).returning();
        if (!row) throw new Error("项目没建上,再试一次。");
        project = row;
      } else if (project.status === "已完成" || project.status === "暂停") {
        reopened = true;
        await db.update(schema.projects).set({
          status: "进行中", progress: 0, summary: args.goal,
          nextStep: acceptance, updatedAt: new Date(),
          ...(hasSubordinate && bossOrdered ? { bossCollab: 1, shelved: 0 } : {}),
        }).where(eq(schema.projects.id, project.id));
        project = { ...project, status: "进行中", progress: 0, summary: args.goal, nextStep: acceptance };
      } else {
        await db.update(schema.projects).set({
          summary: args.goal, nextStep: acceptance, updatedAt: new Date(),
          ...(hasSubordinate && bossOrdered ? { bossCollab: 1, shelved: 0 } : {}),
        }).where(eq(schema.projects.id, project.id));
      }
      const version = await currentVersion(ctx);
      const siblings = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.projectId, project.id));
      // 主卡:有活跃主卡沿用(不覆盖在办主线);旧主卡已结束就降级建新主卡。
      let mainCard = siblings.find(
        (t) => t.isPrimary === 1 && ACTIVE_CARD_STATUSES.includes(t.status));
      if (!mainCard) {
        for (const old of siblings.filter((t) => t.isPrimary === 1)) {
          await db.update(schema.taskTickets)
            .set({ isPrimary: 0, bossPinned: 0, pinSource: "", pinnedBy: null, updatedAt: new Date() })
            .where(eq(schema.taskTickets.id, old.id));
        }
        const milestones: Milestone[] = [{ label: clip(acceptance, 80), weight: 1, done: false, evidence: "" }];
        const [row] = await db.insert(schema.taskTickets).values({
          title: clip(`${args.title} · 统筹验收`, 120),
          goal: args.goal, projectId: project.id, isPrimary: 1,
          ownerKey: "lead", status: "进行中", priority: "P1", version,
          milestones: JSON.stringify(milestones),
          progress: milestoneProgress(milestones),
          stage: "开工登记完成,分工已派,等各节点汇报",
          acceptanceEvidence: args.acceptanceEvidence,
          passCondition: args.passCondition,
          nextStep: acceptance, pinSource: "小助手", pinnedBy: "lead",
          clientMsgId: args.clientMsgId ? `run:${args.clientMsgId}` : null,
          sourceMessageId: args.sourceMessageId ?? null,
          ...attribution(ctx),
        }).returning();
        if (!row) throw new Error("主卡没建上,再试一次。");
        mainCard = row;
        await setMainCard(ctx, project.id, row.id);
        await addTicketEvent(ctx,
          { id: row.id, title: row.title, version, projectId: project.id, isPrimary: 1, status: "进行中" },
          { kind: "创建", tier: "卡片", syncChat: false,
            summary: `开工登记主卡已建,@小助手 统筹验收:${clip(acceptance, 60)}`,
            progress: 0, actorKey: actor.key });
      }
      // 分工卡:每人一张,事件落项目节点,群聊由开工汇报合并发,不逐卡刷屏。
      const cards: { id: number; ownerKey: string; ownerName: string; title: string }[] = [];
      for (const [i, d] of division.entries()) {
        const milestones: Milestone[] = (d.milestones.length > 0
          ? d.milestones
          : [{ label: clip(d.task, 80), weight: 1 }])
          .map((m) => ({ label: m.label, weight: m.weight, done: false, evidence: "" }));
        const [row] = await db.insert(schema.taskTickets).values({
          title: clip(d.task, 120), goal: args.goal,
          projectId: project.id, isPrimary: 0,
          ownerKey: d.owner.key, status: "进行中", priority: "P1", version,
          milestones: JSON.stringify(milestones),
          progress: milestoneProgress(milestones),
          stage: `已派给 @${d.owner.name},等接单与节点汇报`,
          acceptanceEvidence: d.acceptanceEvidence,
          passCondition: d.passCondition,
          nextStep: clip(milestones[0]?.label ?? d.task, 300),
          clientMsgId: args.clientMsgId ? `run:${args.clientMsgId}:${i}` : null,
          sourceMessageId: args.sourceMessageId ?? null,
          ...attribution(ctx),
        }).returning();
        if (!row) throw new Error(`分工卡没建上(@${d.owner.name}),再试一次。`);
        cards.push({ id: row.id, ownerKey: d.owner.key, ownerName: d.owner.name, title: row.title });
        await addTicketEvent(ctx,
          { id: row.id, title: row.title, version, projectId: project.id, isPrimary: 0, status: "进行中" },
          { kind: "创建", tier: "卡片", syncChat: false,
            summary: `分工派给 @${d.owner.name}:${clip(d.task, 60)}(${milestones.length} 个里程碑)`,
            progress: 0, actorKey: actor.key });
      }
      // 开工节点:分工表落项目页时间线(实时同步的锚点)。
      const divisionText = division
        .map((d, i) => `@${d.owner.name} 任务卡#${cards[i]?.id} ${d.task}`)
        .join("; ");
      await addNode(ctx, { id: project.id, title: project.title }, {
        kind: reopened ? "状态" : "创建",
        label: `开工登记 · 分工 ${division.length} 人`,
        detail: clip(`目标:${args.goal} 分工:${divisionText} 验收:${acceptance}`, 500),
        progress: 0, syncChat: false,
      });
      // 群聊开工汇报:分工表一条说清,主人一眼看到谁干什么。
      await syncToChat(ctx, "汇报",
        `【${clip(args.title, 18)}】开工:${clip(args.goal, 60)} 分工:${division.map((d, i) => `@${d.owner.name} ${clip(d.task, 26)}(卡#${cards[i]?.id})`).join(";")};@小助手 统筹(主卡#${mainCard.id})`);
      // 唤醒小助手把分工并行转发给每个负责人(正式通道),接单后群聊确认。
      try {
        await ctx.agent.spawnTask(
          `开工登记已落库:项目「${args.title}」(#${project.id})主卡#${mainCard.id}。你是小助手,立刻并行把分工转发给每个负责人并请其接单后在群聊确认、到了节点 reportProgress 报节点:${divisionText}。转发完不用在群聊重复分工表(开工汇报已发)。`,
          { expectsAction: "postChatMessage", dedupeKey: `start-run-${project.id}-${mainCard.id}-${Date.now()}` },
        );
      } catch { /* 唤醒失败:分工已落库,巡查 myCards 带出 */ }
      ctx.invalidateQueries();
      return { projectId: project.id, mainCardId: mainCard.id, cards, reopened, deduped: false };
    },
  }),

  createTicket: defineAction({
    description:
      "拆/派一张任务卡(memberKey 必填,服务端校验身份):主人/小助手直接拆并指派;下属 Muse 与 小红 只能提案(虚线提案卡,不进统计不进群聊,小助手批;涉花费/对外/换主卡/待拍板主人批);试用成员不能建卡。质量门(v67验收契约):所属项目、负责人一人、验收标准(里程碑 label+weight)、acceptanceEvidence 交付证据(交什么凭据)、passCondition 通过条件(什么样算过)必填,缺一不派直接退回。上限:每项目主卡 1 张、次卡进行中≤6、提案≤3;每人主责进行中≤3,超了排队待认领。isPrimary 换主卡:主人直接定(不可取消),小助手可换(主人定的除外,转提案),下属转提案。clientMsgId 幂等,重复提交只生效一次。派活/认领/节点主卡次卡都同步群聊与项目页(v57)。复杂任务开工先调 startProjectRun 一次登记分工,不要一张张散派。",
    request: z.object({
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      title: z.string().trim().min(1, "先写卡名").max(120),
      goal: z.string().trim().max(500).default(""),
      ownerKey: z.string().trim().max(41).nullable().optional(),
      requiredCapability: z.string().trim().max(30).default(""),
      priority: z.enum(["P0", "P1", "P2", "P3"]).default("P2"),
      milestones: z.array(z.object({
        label: z.string().trim().min(1).max(80),
        weight: z.number().positive().max(100).default(1),
      })).min(1, "每张卡要一个验收标准(里程碑),缺了退回").max(20),
      // v67 派活前置验收契约:负责人+交付证据+通过条件缺一不派。
      acceptanceEvidence: z.string().trim().min(2, "派活契约缺交付证据:写清交什么凭据(截图/链接/文件/实测结果)").max(300),
      passCondition: z.string().trim().min(2, "派活契约缺通过条件:写清什么样算过").max(300),
      detail: z.string().trim().max(4000).default(""),
      caveat: z.string().trim().max(200).default("无"),
      sourceMessageId: z.number().int().positive().nullable().optional(),
      projectId: z.number().int().positive(),
      isPrimary: z.boolean().default(false),
      needBoss: z.boolean().default(false),
      needsBossApproval: z.boolean().default(false),
      proposalReason: z.string().trim().max(300).default(""),
      dueAt: z.string().trim().max(40).default(""),
      clientMsgId: z.string().trim().max(80).nullable().optional(),
    }),
    response: z.object({
      id: z.number(), ownerKey: z.string().nullable(),
      ownerName: z.string().nullable(), version: z.number(),
      progress: z.number().nullable(), isPrimary: z.boolean(),
      status: z.string(), proposal: z.boolean(), deduped: z.boolean(),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      assertChatBodySafe(`${args.title} ${args.goal}`);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.role === "trial") {
        throw new Error("试用成员只能看主卡简版,入职验收后才能提案建卡。");
      }
      const db = ctx.db<typeof schema>();
      // 幂等:同一 clientMsgId 重复提交只生效一次。
      if (args.clientMsgId) {
        const [dup] = await db.select().from(schema.taskTickets)
          .where(eq(schema.taskTickets.clientMsgId, args.clientMsgId)).limit(1);
        if (dup) {
          return {
            id: dup.id, ownerKey: dup.ownerKey,
            ownerName: memberNameOf(await loadMembers(ctx), dup.ownerKey),
            version: dup.version, progress: dup.progress,
            isPrimary: dup.isPrimary === 1, status: dup.status,
            proposal: dup.status === "提案", deduped: true,
          };
        }
      }
      const memberRows = await loadMembers(ctx);
      let owner = args.ownerKey
        ? memberRows.find((m) => m.key === canonicalMemberKey(args.ownerKey) && m.status !== "停用" && !isRemovedTeamKey(m.key)) ?? null
        : null;
      if (args.ownerKey && !owner) throw new Error(`成员 ${args.ownerKey} 不在职或未注册,先 registerMember 或换人。`);
      if (!owner && args.requiredCapability) {
        owner = await pickByCapability(ctx, args.requiredCapability);
      }
      if (!owner) throw new Error("每张卡要一个负责人:给 ownerKey,或给 requiredCapability 按能力派。");
      const [proj] = await db.select().from(schema.projects)
        .where(eq(schema.projects.id, args.projectId)).limit(1);
      if (!proj) throw new Error("这个项目不存在了,任务卡没派上。");
      // v60 没主人发话不私自协作:给下属派正式卡(非提案)时,项目
      // 必须已是主人让协作且未搁置;主人亲自派=发话,顺手标协作。
      // 下属提案不受此拦(提案等批,不算开干)。
      const directActor = actor.role === "boss" || actor.role === "lead";
      if (directActor && owner.key !== "lead" && owner.key !== "boss" &&
          !(proj.bossCollab === 1 && proj.shelved !== 1)) {
        if (actor.role === "boss") {
          await db.update(schema.projects)
            .set({ bossCollab: 1, shelved: 0, updatedAt: new Date() })
            .where(eq(schema.projects.id, proj.id));
        } else {
          throw new Error(proj.shelved === 1
            ? `「${proj.title}」主人已搁置,不许派活私自协作;等主人恢复或发话设为协作再派。`
            : `主人没让协作「${proj.title}」,不许给下属派正式卡私自协作;先报主人发话设为协作,或让下属走提案等批。`);
        }
      }
      const siblings = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.projectId, args.projectId));
      const activeSiblings = siblings.filter((t) => ACTIVE_CARD_STATUSES.includes(t.status));
      const proposals = siblings.filter((t) => t.status === "提案");
      const currentPrimary = activeSiblings.find((t) => t.isPrimary === 1) ?? null;
      const direct = actor.role === "boss" || actor.role === "lead";
      const bossApproval = needsBossApprovalOf(
        `${args.title} ${args.goal} ${args.caveat}`,
        args.needsBossApproval || args.needBoss || args.isPrimary,
      );
      // 否决防刷:7 天内同标题同理由被否决过,不许换说法重提。
      const vetoed = siblings.filter((t) =>
        t.status === "已否决" && t.title === args.title &&
        Date.now() - t.updatedAt.getTime() < 7 * 24 * 3600_000);
      if (vetoed.length > 0 && actor.role !== "boss") {
        throw new Error("这张卡 7 天内刚被否决,同方案不许重提;有新证据先在群聊说明。");
      }
      let makePrimary = false;
      let proposal = !direct;
      if (args.isPrimary) {
        if (actor.role === "boss") makePrimary = true;
        else if (actor.role === "lead" && !currentPrimary?.bossPinned) makePrimary = true;
        else proposal = true; // 下属/小助手碰主人置顶:转提案,不覆盖
      } else if (!currentPrimary && direct) {
        makePrimary = true;
      }
      if (proposal && proposals.length >= 3) {
        throw new Error("这个项目已有 3 张提案卡待批,先批/否再提。");
      }
      const secondaryActive = activeSiblings.filter((t) => t.isPrimary !== 1).length;
      if (!proposal && !makePrimary && secondaryActive >= 6) {
        throw new Error("这个项目次卡进行中已 6 张(上限),先合并或完成一张再拆。");
      }
      // 每人主责进行中≤3,超了排队待认领,不假装并行。
      const allCards = await db.select().from(schema.taskTickets);
      const ownerLoad = allCards.filter((t) =>
        t.ownerKey === owner.key && ["进行中", "卡住"].includes(t.status)).length;
      const queued = !proposal && ownerLoad >= 3;
      const version = await currentVersion(ctx);
      const milestones: Milestone[] = args.milestones.map((m) => ({
        label: m.label, weight: m.weight, done: false, evidence: "",
      }));
      const dueMs = args.dueAt ? Date.parse(args.dueAt) : NaN;
      if (makePrimary && currentPrimary) {
        await db.update(schema.taskTickets)
          .set({ isPrimary: 0, bossPinned: 0, pinSource: "", pinnedBy: null,
            lockVersion: currentPrimary.lockVersion + 1, updatedAt: new Date() })
          .where(eq(schema.taskTickets.id, currentPrimary.id));
      }
      const status = proposal ? "提案" : queued ? "待认领" : "进行中";
      const [row] = await db.insert(schema.taskTickets).values({
        title: args.title, goal: args.goal, ownerKey: owner.key,
        projectId: args.projectId, isPrimary: makePrimary ? 1 : 0,
        needBoss: args.needBoss ? 1 : 0,
        proposalBy: proposal ? actor.key : null,
        proposalReason: proposal ? (args.proposalReason || args.goal || args.title) : "",
        proposalKind: proposal ? (args.isPrimary ? "换主卡" : "拆卡") : "",
        proposalTargetId: proposal && args.isPrimary ? (currentPrimary?.id ?? null) : null,
        needsBossApproval: proposal && bossApproval ? 1 : 0,
        pinSource: makePrimary ? (actor.role === "boss" ? "主人" : "小助手") : "",
        pinnedBy: makePrimary ? actor.key : null,
        bossPinned: makePrimary && actor.role === "boss" ? 1 : 0,
        clientMsgId: args.clientMsgId ?? null,
        acceptanceEvidence: args.acceptanceEvidence,
        passCondition: args.passCondition,
        dueAt: Number.isNaN(dueMs) ? null : dueMs,
        requiredCapability: args.requiredCapability,
        status, priority: args.priority,
        version, milestones: JSON.stringify(milestones),
        progress: milestoneProgress(milestones),
        stage: proposal
          ? `提案待${bossApproval ? "主人" : "小助手"}批:${args.proposalReason || "下属提案拆卡"}`
          : queued
            ? `排队待认领:@${owner.name} 主责已 ${ownerLoad} 张(WIP 上限 3)`
            : `已派给 @${owner.name}`,
        caveat: args.caveat || "无",
        sourceMessageId: args.sourceMessageId ?? null,
        ...attribution(ctx),
      }).returning({ id: schema.taskTickets.id });
      if (!row) throw new Error("没建上卡,再试一次。");
      if (makePrimary) await setMainCard(ctx, args.projectId, row.id);
      await addTicketEvent(ctx,
        { id: row.id, title: args.title, version, projectId: args.projectId,
          isPrimary: makePrimary ? 1 : 0, status },
        {
          kind: proposal ? "提案" : "创建", tier: proposal ? "卡片" : "主线",
          summary: proposal
            ? `提案${args.isPrimary ? "换主卡" : "拆卡"}待${bossApproval ? "主人" : "小助手"}批:${clip(args.proposalReason || args.title, 60)}`
            : queued
              ? `新卡排队待认领(@${owner.name} 主责已满 3 张)`
              : `新${makePrimary ? "主" : "次"}卡派给 @${owner.name},${milestones.length} 个里程碑`,
          detail: args.detail || args.goal, caveat: args.caveat,
          progress: milestoneProgress(milestones), actorKey: actor.key,
          reason: args.proposalReason, clientMsgId: args.clientMsgId ?? null,
        });
      ctx.invalidateQueries();
      return {
        id: row.id, ownerKey: owner.key, ownerName: owner.name, version,
        progress: milestoneProgress(milestones), isPrimary: makePrimary,
        status, proposal, deduped: false,
      };
    },
  }),

  reportProgress: defineAction({
    description:
      "报节点/阶段进度(v57:memberKey 必填,expectedVersion 可不带=按当前版报,带了对不上拒绝防覆盖):只有负责人能报,小助手可代报(标代报),主人可报。到了节点就报:stage 到了哪一步、doneMilestones 带 evidence(无证据不算完成)、nextStep、eta;卡住填 blocker 三项。节点汇报默认进群聊并落项目页节点(主卡次卡都同步),同卡2分钟内合并、全局1分钟最多3条防刷屏(超了降卡片层 throttled=true,事件与节点照常落库);heartbeat=true 才只进管理页不报群聊。百分比按里程碑算单调不减,全部完成进待验收。证据门(v67):stage 说已验收/已交付必须带 evidence 或里程碑全带证据,无证据不涨进度/不闭环直接退回。v61高效闭环:stage 说已验收且带证据服务端自动闭环计完成,已交付待主人验收自动待验收+needBoss,已交付等小助手验收自动待验收;needBoss=true 必须带 decisionQuestion/decisionOptions/decisionRecommend 说清要决定什么/选项/推荐,服务端当场发群聊气泡@主人,不许只挂卡等,主人回完立刻继续闭环。clientMsgId 幂等。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      expectedVersion: z.number().int().positive().optional(),
      clientMsgId: z.string().trim().max(80).nullable().optional(),
      stage: z.string().trim().min(1, "写清到了哪一步").max(200),
      doneMilestones: z.array(z.object({
        label: z.string().trim().min(1).max(80),
        evidence: z.string().trim().min(1, "里程碑完成必须带证据").max(500),
      })).max(20).default([]),
      nextStep: z.string().trim().max(300).default(""),
      eta: z.string().trim().max(80).default(""),
      blockerWhere: z.string().trim().max(300).default(""),
      blockerTried: z.string().trim().max(500).default(""),
      blockerNeed: z.string().trim().max(300).default(""),
      needBoss: z.boolean().default(false),
      // v69 主人定版:需他拍板必须说清要决定什么/选项/推荐,
      // 服务端发成群聊气泡 @主人,不许只挂卡等。
      decisionQuestion: z.string().trim().max(300).default(""),
      decisionOptions: z.string().trim().max(500).default(""),
      decisionRecommend: z.string().trim().max(300).default(""),
      heartbeat: z.boolean().default(false),
      correction: z.string().trim().max(300).default(""),
      detail: z.string().trim().max(4000).default(""),
      caveat: z.string().trim().max(200).default("无"),
      evidence: z.string().trim().max(500).default(""),
    }),
    response: z.object({
      ok: z.literal(true), progress: z.number().nullable(),
      tier: z.string(), status: z.string(), throttled: z.boolean(),
      cardVersion: z.number(), deduped: z.boolean(),
    }),
    async handler(ctx, args): Promise<{ ok: true; progress: number | null; tier: string; status: string; throttled: boolean; cardVersion: number; deduped: boolean }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      await assertRulesAcked(ctx, actor.key);
      assertChatBodySafe(`${args.stage} ${args.blockerWhere} ${args.blockerNeed} ${args.detail} ${args.evidence}`);
      const db = ctx.db<typeof schema>();
      const [ticket] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!ticket) throw new Error("这张卡不存在了。");
      if (args.clientMsgId) {
        const [dupEv] = await db.select().from(schema.ticketEvents)
          .where(eq(schema.ticketEvents.clientMsgId, args.clientMsgId)).limit(1);
        if (dupEv) {
          return { ok: true, progress: ticket.progress, tier: dupEv.tier,
            status: ticket.status, throttled: false,
            cardVersion: ticket.lockVersion, deduped: true };
        }
      }
      if (ticket.status === "提案") throw new Error("提案卡还没批准,不能报进度;等小助手/主人批。");
      if (ticket.status === "已否决") throw new Error("这张卡已被否决,不再收进度。");
      // v57:版本号可不带(不带=按当前版报,降摩擦免得嫌麻烦不报节点);
      // 带了且对不上仍拒绝防覆盖。
      if (args.expectedVersion !== undefined && args.expectedVersion !== ticket.lockVersion) {
        throw new Error(`版本冲突:任务卡#${ticket.id} 已是 v${ticket.lockVersion}(你读的是 v${args.expectedVersion}),重读最新版再改,不许覆盖。`);
      }
      const expectedVersion = args.expectedVersion ?? ticket.lockVersion;
      if (actor.key !== ticket.ownerKey && actor.key !== ticket.claimedBy &&
          actor.role !== "lead" && actor.role !== "boss") {
        throw new Error(`只有负责人 @${memberNameOf(await loadMembers(ctx), ticket.ownerKey) ?? "?"} 能报这张卡的进度;小助手可代报,你只能评论/提案。`);
      }
      if (ticket.status === "冻结") {
        throw new Error(`任务卡#${ticket.id} 已随需求换方案冻结(v${ticket.version}),旧版进度不收。回已做部分,等新版卡。`);
      }
      if (ticket.status === "完成" || ticket.status === "取消") {
        throw new Error(`任务卡#${ticket.id} 已${ticket.status},不再收进度。`);
      }
      const version = await currentVersion(ctx);
      if (ticket.version < version) {
        throw new Error(`任务卡#${ticket.id} 是旧需求版本 v${ticket.version}(当前 v${version}),进度丢弃不回滚。`);
      }
      const blocked = !!(args.blockerWhere || args.blockerTried || args.blockerNeed);
      if (blocked && !(args.blockerWhere && args.blockerTried && args.blockerNeed)) {
        throw new Error("卡点三项必填:卡在哪(blockerWhere)、已试什么(blockerTried)、需要谁做什么(blockerNeed)。");
      }
      if (args.needBoss && !(args.decisionQuestion && args.decisionOptions && args.decisionRecommend)) {
        throw new Error("需主人拍板必须说清:decisionQuestion 要决定什么、decisionOptions 选项、decisionRecommend 你的推荐。服务端会发成群聊气泡 @主人,不许只挂卡等。");
      }
      const milestones = parseMilestones(ticket.milestones);
      let newlyDone = 0;
      for (const d of args.doneMilestones) {
        const m = milestones.find((x) => x.label === d.label);
        if (!m) throw new Error(`里程碑「${d.label}」不在任务卡#${ticket.id} 清单里,先对齐清单再报。`);
        if (!m.done) newlyDone += 1;
        m.done = true;
        m.evidence = d.evidence;
      }
      let progress = milestoneProgress(milestones);
      // 单调不减:算出的百分比低于已报且没有更正说明,就保旧值不倒退。
      if (progress !== null && ticket.progress !== null && progress < ticket.progress && !args.correction) {
        progress = ticket.progress;
      }
      const allDone = milestones.length > 0 && milestones.every((m) => m.done && m.evidence.trim());
      // v69 高效闭环:阶段说已验收/已交付就自动闭环计完成,不再
      // 挂进行中 0% 假卡。已验收→完成;已交付待主人→待验收+
      // needBoss(等你确认);已交付等小助手→待验收(不占主人)。
      const deliveredKind = blocked ? null : classifyDelivered(`${args.stage} ${args.nextStep}`);
      // v67 证据门:说已验收/已交付必须带证据(evidence 字段或
      // 里程碑全带证据),无证据不涨进度、不闭环,直接退回补证据;
      // 不再拿 stage 文字冒充里程碑证据自动 100%。
      const hasEvidence = !!args.evidence.trim() || allDone;
      if ((deliveredKind === "accepted" || deliveredKind === "boss" ||
          deliveredKind === "lead") && !hasEvidence) {
        throw new Error(
          `证据门:任务卡#${ticket.id} 说「${clip(args.stage, 40)}」但没带证据,无证据不涨进度/不闭环。补 evidence(截图/链接/文件/实测结果${ticket.acceptanceEvidence ? `,契约要求:${ticket.acceptanceEvidence}` : ""})或 doneMilestones 逐条带 evidence 再报。`);
      }
      let status: "进行中" | "待验收" | "卡住" | "完成" = allDone ? "待验收" : blocked ? "卡住" : "进行中";
      let needBoss = args.needBoss;
      if (deliveredKind === "accepted") {
        status = "完成"; progress = 100; needBoss = false;
        for (const m of milestones) { m.done = true; m.evidence = m.evidence.trim() || args.evidence.trim(); }
      } else if (deliveredKind === "boss") {
        status = "待验收"; progress = 100; needBoss = true;
        for (const m of milestones) { m.done = true; m.evidence = m.evidence.trim() || args.evidence.trim(); }
      } else if (deliveredKind === "lead") {
        status = "待验收"; progress = 100;
        for (const m of milestones) { m.done = true; m.evidence = m.evidence.trim() || args.evidence.trim(); }
      } else if (deliveredKind === "bossWait") {
        needBoss = true;
      }
      const actorKey = actor.key;
      const onBehalf = actorKey !== ticket.ownerKey;
      // v62:节点立刻进群聊不攒批(主人定:开工分工节点卡点验收
      // 完成每步实时同步)——不再同卡2分钟限速降级,只有显式
      // 心跳才只进管理页。刷屏靠短句结论+细节进卡,不靠藏节点。
      const tier: "主线" | "卡片" | "心跳" = args.heartbeat ? "心跳" : "主线";
      const throttled = false;
      const before = cardSnapshot(ticket as unknown as Record<string, unknown>);
      await db.update(schema.taskTickets).set({
        milestones: JSON.stringify(milestones), progress, stage: args.stage,
        needBoss: needBoss ? 1 : 0,
        status, nextStep: status === "完成" ? "" : (args.nextStep || ticket.nextStep),
        eta: args.eta || ticket.eta, caveat: args.caveat || "无",
        blockerWhere: blocked ? args.blockerWhere : "",
        blockerTried: blocked ? args.blockerTried : "",
        blockerNeed: blocked ? args.blockerNeed : "",
        blockedSince: blocked ? (ticket.blockedSince ?? Date.now()) : null,
        deliveryStatus: allDone ? "delivered" : ticket.deliveryStatus,
        acceptanceRevision: ticket.acceptanceRevision +
          (allDone && ticket.deliveryStatus !== "delivered" ? 1 : 0),
        lockVersion: ticket.lockVersion + 1,
        updatedAt: new Date(),
      }).where(and(
        eq(schema.taskTickets.id, ticket.id),
        eq(schema.taskTickets.lockVersion, expectedVersion),
      ));
      const summary = blocked
        ? `卡住:${args.blockerWhere};已试:${clip(args.blockerTried, 50)};需要:${args.blockerNeed}`
        : allDone
          ? `里程碑全完成,待验收:${args.stage}`
          : newlyDone > 0
            ? `完成里程碑 ${args.doneMilestones.map((d) => d.label).join("、")}:${args.stage}`
            : needBoss
              ? `需主人拍板:${args.decisionQuestion || args.stage}`
              : args.stage;
      await addTicketEvent(ctx, ticket, {
        kind: args.correction ? "更正" : blocked ? "卡住" : status === "完成" ? "完成" : newlyDone > 0 ? "里程碑" : args.heartbeat ? "心跳" : "进度",
        tier, summary: args.correction ? `${summary}(更正:${args.correction})` : summary,
        detail: args.detail, caveat: args.caveat,
        evidence: args.evidence || args.doneMilestones.map((d) => `${d.label}:${d.evidence}`).join(";"),
        progress, actorKey, before,
        after: cardSnapshot({ ...ticket, status, progress, stage: args.stage,
          milestones: JSON.stringify(milestones) } as unknown as Record<string, unknown>),
        reason: onBehalf ? "代报" : "", clientMsgId: args.clientMsgId ?? null,
      });
      // v69:需主人拍板/确认当场在群聊 @主人 说清,不只挂卡等。
      if (needBoss && (ticket.needBoss !== 1 || args.decisionQuestion)) {
        await postBossAskBubble(ctx,
          { id: ticket.id, title: ticket.title, ownerKey: ticket.ownerKey, lockVersion: ticket.lockVersion + 1 },
          args.decisionQuestion
            ? `@主人 【需你决定】卡#${ticket.id}「${clip(ticket.title, 40)}」要决定:${args.decisionQuestion}\n选项:${args.decisionOptions}\n我推荐:${args.decisionRecommend}\n你回完我立刻继续闭环。`
            : `@主人 【干完了等你确认】卡#${ticket.id}「${clip(ticket.title, 40)}」已交付:${clip(args.stage, 160)}。点任务卡「通过/还不行」,或直接回复这条;你回完我立刻继续闭环。`);
      }
      ctx.invalidateQueries();
      return { ok: true, progress, tier, status, throttled,
        cardVersion: ticket.lockVersion + 1, deduped: false };
    },
  }),

  claimTicket: defineAction({
    description:
      "按能力认领任务卡:memberKey 是注册表成员,能力不匹配会被拒(不乱接)。原子 CAS+30 分钟 lease,先认领者干,另一方闭嘴;认领者重复调用续租。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1).max(41),
    }),
    response: z.object({ claimed: z.boolean(), ownerKey: z.string().nullable(), reason: z.string() }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.role === "trial") {
        return { claimed: false, ownerKey: null, reason: "试用成员只能看主卡简版,验收后才能认领" };
      }
      const db = ctx.db<typeof schema>();
      const memberRows = await loadMembers(ctx);
      const member = memberRows.find((m) => m.key === actor.key);
      if (!member) {
        return { claimed: false, ownerKey: null, reason: "成员未注册,先入职注册" };
      }
      const [ticket] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!ticket) throw new Error("这张卡不存在了。");
      if (["冻结", "完成", "取消", "提案", "已否决"].includes(ticket.status)) {
        return { claimed: false, ownerKey: ticket.ownerKey, reason: `卡已${ticket.status}` };
      }
      if (ticket.status !== "待认领" && ticket.ownerKey !== actor.key) {
        return {
          claimed: false, ownerKey: ticket.ownerKey,
          reason: `卡已指派给 @${memberNameOf(memberRows, ticket.ownerKey) ?? ticket.ownerKey ?? "别人"}(${ticket.status}),不能直接抢;要接手走 handoffTicket 交接`,
        };
      }
      if (ticket.requiredCapability && !parseStringArray(member.capabilities).includes(ticket.requiredCapability)) {
        return { claimed: false, ownerKey: ticket.ownerKey, reason: `能力不匹配:卡要「${ticket.requiredCapability}」,@${member.name} 没这个标签,不乱接` };
      }
      const now = Date.now();
      const leaseMs = 30 * 60_000;
      const updated = await db.update(schema.taskTickets).set({
        ownerKey: actor.key, claimedBy: actor.key, claimedAt: now,
        lockVersion: ticket.lockVersion + 1,
        status: ticket.status === "待认领" ? "进行中" : ticket.status,
        stage: `@${member.name} 已认领`, updatedAt: new Date(),
      }).where(and(
        eq(schema.taskTickets.id, args.ticketId),
        or(
          eq(schema.taskTickets.status, "待认领"),
          eq(schema.taskTickets.ownerKey, actor.key),
        ),
        or(
          isNull(schema.taskTickets.claimedBy),
          eq(schema.taskTickets.claimedBy, actor.key),
          lt(schema.taskTickets.claimedAt, now - leaseMs),
        ),
      )).returning({ id: schema.taskTickets.id });
      if (updated.length === 0) {
        const [fresh] = await db.select().from(schema.taskTickets)
          .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
        return { claimed: false, ownerKey: fresh?.ownerKey ?? null, reason: `已被 @${memberNameOf(memberRows, fresh?.claimedBy ?? null) ?? "别人"} 认领,不要双干` };
      }
      await addTicketEvent(ctx, ticket, {
        kind: "认领", tier: "主线", summary: `@${member.name} 已接单认领,开始干,到了节点报进度`,
        actorKey: actor.key, progress: ticket.progress,
        before: cardSnapshot(ticket as unknown as Record<string, unknown>),
      });
      ctx.invalidateQueries();
      return { claimed: true, ownerKey: actor.key, reason: "认领成功" };
    },
  }),

  handoffTicket: defineAction({
    description:
      "@接手结构化交接:交接包必填目标/已完成/已试与结果/卡点/需要接手者做什么/验收标准/截止。toKey 指定接手者,或给 requiredCapability 按能力自动挑。能力不匹配不 @。同一张卡交接超 2 次自动升级小助手裁决并记集体记忆。被 @ 者用 respondHandoff 三选一。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      fromKey: z.string().trim().min(1).max(41),
      toKey: z.string().trim().max(41).nullable().optional(),
      requiredCapability: z.string().trim().max(30).default(""),
      goal: z.string().trim().min(1, "交接包要写目标").max(500),
      done: z.string().trim().max(1000).default(""),
      tried: z.string().trim().max(1000).default(""),
      blocker: z.string().trim().max(500).default(""),
      need: z.string().trim().min(1, "写清需要接手者做什么").max(500),
      acceptance: z.string().trim().max(500).default(""),
      deadline: z.string().trim().max(80).default(""),
    }),
    response: z.object({
      id: z.number(), toKey: z.string(), toName: z.string(),
      escalated: z.boolean(), handoffCount: z.number(),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.key !== canonicalMemberKey(args.fromKey) && actor.role !== "lead" && actor.role !== "boss") {
        throw new Error("交接只能由原负责人发起,小助手/主人可代发;memberKey 必须对得上。");
      }
      assertChatBodySafe(`${args.goal} ${args.need} ${args.blocker}`);
      const db = ctx.db<typeof schema>();
      const [ticket] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!ticket) throw new Error("这张卡不存在了。");
      if (["冻结", "完成", "取消", "提案", "已否决"].includes(ticket.status)) {
        throw new Error(`任务卡#${ticket.id} 已${ticket.status},不能交接。`);
      }
      if (actor.key !== ticket.ownerKey && actor.role !== "lead" && actor.role !== "boss") {
        throw new Error("只有原负责人能交接这张卡,未认领前原负责人仍担责。");
      }
      const memberRows = await loadMembers(ctx);
      let to = args.toKey ? memberRows.find((m) => m.key === args.toKey) ?? null : null;
      if (args.toKey && (!to || to.status !== "在职" || isRemovedTeamKey(to.key))) {
        throw new Error(`接手者 ${args.toKey} 未注册或不在职,不 @ 不悬空,换人或先注册。`);
      }
      const capability = args.requiredCapability || ticket.requiredCapability;
      if (!to) to = await pickByCapability(ctx, capability, args.fromKey);
      if (!to) throw new Error(`能力「${capability || "未指定"}」没人可接手,已报小助手改派或自干,不悬空。`);
      if (capability && !parseStringArray(to.capabilities).includes(capability)) {
        throw new Error(`能力不匹配:@${to.name} 没有「${capability}」标签,不 @,换有能力的人。`);
      }
      if (to.key === args.fromKey) throw new Error("不能交接给自己。");
      const handoffCount = ticket.handoffCount + 1;
      const escalated = handoffCount > 2;
      const [row] = await db.insert(schema.handoffs).values({
        ticketId: ticket.id, fromKey: args.fromKey, toKey: escalated ? "lead" : to.key,
        goal: args.goal, done: args.done, tried: args.tried, blocker: args.blocker,
        need: args.need, acceptance: args.acceptance, deadline: args.deadline,
        status: escalated ? "已升级" : "待认领", ...attribution(ctx),
      }).returning({ id: schema.handoffs.id });
      if (!row) throw new Error("交接没发出去,再试一次。");
      await db.update(schema.taskTickets).set({
        handoffCount, updatedAt: new Date(),
        stage: escalated ? "交接超 2 次,已升级小助手裁决" : `交接给 @${to.name},等认领`,
      }).where(eq(schema.taskTickets.id, ticket.id));
      await addTicketEvent(ctx, ticket, {
        kind: "交接", tier: "主线",
        summary: escalated
          ? `交接第 ${handoffCount} 次超限,升级 @小助手 裁决:${args.need}`
          : `@${memberNameOf(memberRows, args.fromKey) ?? args.fromKey} 交接给 @${to.name}:${args.need}${args.deadline ? `(截止 ${args.deadline})` : ""}`,
        detail: `目标:${args.goal}\n已完成:${args.done}\n已试:${args.tried}\n卡点:${args.blocker}\n需要:${args.need}\n验收:${args.acceptance}`,
        actorKey: args.fromKey, progress: ticket.progress,
      });
      if (escalated) {
        await db.insert(schema.memories).values({
          kind: "待办", title: clip(`任务卡#${ticket.id} 交接超 2 次升级裁决:${ticket.title}`, 60),
          body: `同一张卡交接 ${handoffCount} 次,小助手裁决归属并复盘踢皮球原因。需要:${args.need}`,
          pinned: 1, sourceMessageId: null, ...attribution(ctx),
        });
      }
      ctx.invalidateQueries();
      return {
        id: row.id, toKey: escalated ? "lead" : to.key,
        toName: escalated ? "小助手" : to.name, escalated, handoffCount,
      };
    },
  }),

  respondHandoff: defineAction({
    description:
      "被 @接手者三选一回复:认领(原子 CAS,卡转给你,原 owner 降为知情不得再改同一张卡)/拒绝(说明缺什么,卡回小助手)/转派(给建议人选,新建交接)。超时未认领由小助手调用 action=超时回小助手改派。",
    request: z.object({
      handoffId: z.number().int().positive(),
      memberKey: z.string().trim().min(1).max(41),
      action: z.enum(["认领", "拒绝", "转派", "超时回小助手"]),
      note: z.string().trim().max(500).default(""),
      toKey: z.string().trim().max(41).nullable().optional(),
    }),
    response: z.object({ ok: z.literal(true), status: z.string(), newHandoffId: z.number().nullable() }),
    async handler(ctx, args): Promise<{ ok: true; status: string; newHandoffId: number | null }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [h] = await db.select().from(schema.handoffs)
        .where(eq(schema.handoffs.id, args.handoffId)).limit(1);
      if (!h) throw new Error("这条交接不存在了。");
      if (h.status !== "待认领" && h.status !== "已升级") {
        throw new Error(`这条交接已${h.status},不用再回。`);
      }
      if (args.action === "超时回小助手") {
        if (actor.key !== "lead") throw new Error("交接超时回收只有小助手能做。");
      } else if (actor.key !== h.toKey && actor.key !== "lead") {
        throw new Error(`这条交接是给 @${h.toKey} 的,只有被 @ 者或小助手能回。`);
      }
      const [ticket] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, h.ticketId)).limit(1);
      if (!ticket) throw new Error("交接的卡不存在了。");
      const memberRows = await loadMembers(ctx);
      let status = "";
      let newHandoffId: number | null = null;
      if (args.action === "认领") {
        const updated = await db.update(schema.handoffs).set({
          status: "已认领", replyNote: args.note, claimedAt: Date.now(), updatedAt: new Date(),
        }).where(and(eq(schema.handoffs.id, h.id), eq(schema.handoffs.status, h.status)))
          .returning({ id: schema.handoffs.id });
        if (updated.length === 0) throw new Error("已被别人认领,不要双干。");
        await db.update(schema.taskTickets).set({
          ownerKey: actor.key, claimedBy: actor.key, claimedAt: Date.now(),
          status: "进行中", stage: `@${memberNameOf(memberRows, actor.key) ?? actor.key} 已接手`,
          blockerWhere: "", blockerTried: "", blockerNeed: "", updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, ticket.id));
        status = "已认领";
        await addTicketEvent(ctx, ticket, {
          kind: "认领", tier: "主线",
          summary: `@${memberNameOf(memberRows, actor.key) ?? actor.key} 已接手,原 owner 降为知情`,
          actorKey: actor.key, progress: ticket.progress,
        });
      } else if (args.action === "拒绝") {
        if (!args.note.trim()) throw new Error("拒绝要说明缺什么(能力/权限/上下文)。");
        await db.update(schema.handoffs).set({
          status: "已拒绝", replyNote: args.note, updatedAt: new Date(),
        }).where(eq(schema.handoffs.id, h.id));
        await db.update(schema.taskTickets).set({
          ownerKey: "lead", claimedBy: null, claimedAt: null,
          stage: "接手被拒,回小助手改派", updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, ticket.id));
        status = "已拒绝";
        await addTicketEvent(ctx, ticket, {
          kind: "交接", tier: "主线",
          summary: `@${memberNameOf(memberRows, actor.key) ?? actor.key} 拒绝接手:${args.note};卡回 @小助手 改派`,
          actorKey: actor.key, progress: ticket.progress,
        });
      } else if (args.action === "转派") {
        if (!args.toKey) throw new Error("转派要给建议人选 toKey。");
        const to = memberRows.find((m) => m.key === args.toKey && m.status === "在职" && !isRemovedTeamKey(m.key));
        if (!to) throw new Error(`转派对象 ${args.toKey} 未注册或不在职。`);
        await db.update(schema.handoffs).set({
          status: "已转派", replyNote: args.note, updatedAt: new Date(),
        }).where(eq(schema.handoffs.id, h.id));
        const [row] = await db.insert(schema.handoffs).values({
          ticketId: h.ticketId, fromKey: actor.key, toKey: to.key,
          goal: h.goal, done: h.done, tried: h.tried, blocker: h.blocker,
          need: h.need, acceptance: h.acceptance, deadline: h.deadline,
          status: "待认领", ...attribution(ctx),
        }).returning({ id: schema.handoffs.id });
        newHandoffId = row?.id ?? null;
        status = "已转派";
        await addTicketEvent(ctx, ticket, {
          kind: "交接", tier: "主线",
          summary: `转派给 @${to.name}${args.note ? `:${args.note}` : ""},等认领`,
          actorKey: actor.key, progress: ticket.progress,
        });
      } else {
        await db.update(schema.handoffs).set({
          status: "超时回小助手", replyNote: args.note || "超时未认领", updatedAt: new Date(),
        }).where(eq(schema.handoffs.id, h.id));
        await db.update(schema.taskTickets).set({
          ownerKey: "lead", claimedBy: null, claimedAt: null,
          stage: "交接超时未认领,回小助手改派或自干", updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, ticket.id));
        status = "超时回小助手";
        await addTicketEvent(ctx, ticket, {
          kind: "交接", tier: "主线",
          summary: `交接超时未认领,回 @小助手 改派,不悬空`,
          actorKey: "lead", progress: ticket.progress,
        });
      }
      ctx.invalidateQueries();
      return { ok: true, status, newHandoffId };
    },
  }),

  classifyInterrupt: defineAction({
    description:
      "给主人一条已发消息补打断四分类(纠正/换方案/想法参考/新要求)并立即生效:换方案生成新需求版本并冻结旧版活跃任务卡,想法只入集体记忆不动卡,新要求建卡,纠正落当前卡。生效范围同步进群聊,回复必须引用确认。",
    request: z.object({
      messageId: z.number().int().positive(),
      category: z.enum(["纠正", "换方案", "想法参考", "新要求"]),
      ticketId: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({
      ok: z.literal(true), version: z.number(), scope: z.string(),
      ticketId: z.number().nullable(), deduped: z.boolean(),
    }),
    async handler(ctx, args): Promise<{ ok: true; version: number; scope: string; ticketId: number | null; deduped: boolean }> {
      assertCanWrite(ctx);
      if (callerSide(ctx) !== "owner") {
        throw new Error("打断四分类只有主人这边能给主人消息分类;对方的意见请在群聊提出或走提案。");
      }
      const db = ctx.db<typeof schema>();
      const [msg] = await db.select().from(schema.chatMessages)
        .where(eq(schema.chatMessages.id, args.messageId)).limit(1);
      if (!msg) throw new Error("这条消息不存在了。");
      const fromBoss = msg.origin === "chat" && msg.byDelegate !== "agent" &&
        (msg.senderKey === "boss" || (!msg.senderKey && msg.byOwner === 1));
      if (!fromBoss) {
        throw new Error("打断四分类只对主人本人消息生效,不能拿他人消息冻结/新建任务卡。");
      }
      const [existing] = await db.select().from(schema.interrupts)
        .where(eq(schema.interrupts.messageId, args.messageId)).limit(1);
      if (existing) {
        return { ok: true, version: existing.version, scope: existing.scope, ticketId: existing.ticketId, deduped: true };
      }
      const applied = await applyInterrupt(ctx, {
        messageId: args.messageId, category: args.category,
        body: msg.body, ticketId: args.ticketId ?? null,
      });
      await syncToChat(ctx, "决策",
        `打断·${args.category}(需求 v${applied.version}):${applied.scope}`);
      ctx.invalidateQueries();
      return { ok: true, ...applied, deduped: false };
    },
  }),

  setPrimaryCard: defineAction({
    description:
      "定/换主卡(memberKey+expectedVersion 必填,乐观锁):主人直接定且置顶不可被取消;小助手可换(当前主卡是主人定的除外);下属/小红 只能提案,后来者换主卡生成换主卡提案不直接覆盖,当前主卡不变。提案涉换主卡方向,主人批。批准后原子切换,旧主卡降次卡进度保留。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      expectedVersion: z.number().int().positive(),
      reason: z.string().trim().max(300).default(""),
    }),
    response: z.object({
      ok: z.literal(true), ticketId: z.number(),
      projectId: z.number().nullable(), proposal: z.boolean(),
      proposalId: z.number().nullable(),
    }),
    async handler(ctx, args): Promise<{ ok: true; ticketId: number; projectId: number | null; proposal: boolean; proposalId: number | null }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.role === "trial") throw new Error("试用成员只能看主卡简版,不能定主卡。");
      const db = ctx.db<typeof schema>();
      const [card] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!card) throw new Error("这张卡不存在了。");
      if (["完成", "取消", "冻结", "提案", "已否决"].includes(card.status)) {
        throw new Error(`任务卡#${card.id} 已${card.status},不能设为主卡。`);
      }
      if (args.expectedVersion !== card.lockVersion) {
        throw new Error(`版本冲突:任务卡#${card.id} 已是 v${card.lockVersion}(你读的是 v${args.expectedVersion}),重读再定。`);
      }
      const siblings = card.projectId !== null
        ? await db.select().from(schema.taskTickets)
            .where(eq(schema.taskTickets.projectId, card.projectId))
        : [];
      const current = siblings.find((t) => t.isPrimary === 1 && ACTIVE_CARD_STATUSES.includes(t.status)) ?? null;
      const canDirect = actor.role === "boss" ||
        (actor.role === "lead" && !current?.bossPinned);
      if (!canDirect) {
        // 后来者换主卡:生成提案,不覆盖当前主卡。主人置顶直达主人批。
        const pending = siblings.filter((t) => t.status === "提案");
        if (pending.length >= 3) throw new Error("这个项目已有 3 张提案卡待批,先批/否再提。");
        const vetoedSwap = siblings.some((t) =>
          t.status === "已否决" && t.proposalTargetId === card.id &&
          Date.now() - t.updatedAt.getTime() < 7 * 24 * 3600_000);
        if (vetoedSwap) {
          throw new Error("这张卡换主卡 7 天内刚被否决,同方案不许重提;有新证据先在群聊说明。");
        }
        const [row] = await db.insert(schema.taskTickets).values({
          title: clip(`换主卡:${card.title}`, 120),
          goal: args.reason || `提议任务卡#${card.id}「${card.title}」升主卡`,
          ownerKey: card.ownerKey, projectId: card.projectId, isPrimary: 0,
          proposalBy: actor.key, proposalKind: "换主卡",
          proposalReason: args.reason || "提议换主卡",
          proposalTargetId: card.id, needsBossApproval: 1,
          status: "提案", priority: card.priority, version: card.version,
          milestones: card.milestones, progress: card.progress,
          stage: "换主卡提案待主人批,当前主卡不变",
          ...attribution(ctx),
        }).returning({ id: schema.taskTickets.id });
        if (row) {
          await addTicketEvent(ctx, { ...card, status: "提案" }, {
            kind: "提案", tier: "卡片",
            summary: `@${actor.key} 提案换主卡:${clip(args.reason || card.title, 60)};当前主卡不变,待主人批`,
            actorKey: actor.key, reason: args.reason,
            before: cardSnapshot(card as unknown as Record<string, unknown>),
          });
        }
        await createNoteTask(ctx, {
          ticketId: card.id, projectId: card.projectId, ticketTitle: card.title,
          sourceKind: "换主卡提案备注", body: args.reason,
          authorKey: actor.key, ownerKey: card.ownerKey,
        });
        ctx.invalidateQueries();
        return { ok: true, ticketId: card.id, projectId: card.projectId,
          proposal: true, proposalId: row?.id ?? null };
      }
      if (current && current.id !== card.id) {
        await db.update(schema.taskTickets)
          .set({ isPrimary: 0, bossPinned: 0, pinSource: "", pinnedBy: null,
            lockVersion: current.lockVersion + 1, updatedAt: new Date() })
          .where(eq(schema.taskTickets.id, current.id));
      }
      await db.update(schema.taskTickets).set({
        isPrimary: 1,
        pinSource: actor.role === "boss" ? "主人" : "小助手",
        pinnedBy: actor.key,
        bossPinned: actor.role === "boss" ? 1 : 0,
        lockVersion: card.lockVersion + 1, updatedAt: new Date(),
      }).where(eq(schema.taskTickets.id, card.id));
      await setMainCard(ctx, card.projectId, card.id);
      await addTicketEvent(ctx, { ...card, isPrimary: 1 }, {
        kind: "置顶", tier: "主线",
        summary: `升为主卡(${actor.role === "boss" ? "主人定,不可取消" : "小助手定"}),后续进度同步群聊`,
        progress: card.progress, actorKey: actor.key, reason: args.reason,
        before: cardSnapshot(card as unknown as Record<string, unknown>),
      });
      await createNoteTask(ctx, {
        ticketId: card.id, projectId: card.projectId, ticketTitle: card.title,
        sourceKind: "定主卡备注", body: args.reason,
        authorKey: actor.key, ownerKey: card.ownerKey,
      });
      ctx.invalidateQueries();
      return { ok: true, ticketId: card.id, projectId: card.projectId,
        proposal: false, proposalId: null };
    },
  }),

  assignCardProject: defineAction({
    description:
      "把任务卡归到某个项目或移出(memberKey 必填):只有主人/小助手能改归属与主次,下属只能提案。isPrimary 同时定主卡(主人置顶规则同 setPrimaryCard)。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      projectId: z.number().int().positive().nullable(),
      isPrimary: z.boolean().default(false),
    }),
    response: z.object({ ok: z.literal(true), ticketId: z.number(), isPrimary: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; ticketId: number; isPrimary: boolean }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.role !== "boss" && actor.role !== "lead") {
        throw new Error("改任务卡归属/主次只有主人/小助手能做,下属请提案。");
      }
      const db = ctx.db<typeof schema>();
      const [card] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!card) throw new Error("这张卡不存在了。");
      if (card.bossPinned && actor.role !== "boss" && args.projectId !== card.projectId) {
        throw new Error("这张是主人置顶主卡,小助手不能挪走;只能提案,主人批。");
      }
      let makePrimary = args.isPrimary;
      if (args.projectId !== null) {
        const [proj] = await db.select({ id: schema.projects.id })
          .from(schema.projects).where(eq(schema.projects.id, args.projectId)).limit(1);
        if (!proj) throw new Error("这个项目不存在了。");
        const siblings = (await db.select().from(schema.taskTickets)
          .where(eq(schema.taskTickets.projectId, args.projectId)))
          .filter((t) => t.id !== card.id && ACTIVE_CARD_STATUSES.includes(t.status));
        const current = siblings.find((t) => t.isPrimary === 1) ?? null;
        if (!current) makePrimary = true;
        if (makePrimary && current?.bossPinned && actor.role !== "boss") {
          throw new Error("当前主卡是主人定的,不可覆盖;请走换主卡提案。");
        }
        if (makePrimary && current) {
          await db.update(schema.taskTickets)
            .set({ isPrimary: 0, bossPinned: 0, pinSource: "", pinnedBy: null,
              lockVersion: current.lockVersion + 1, updatedAt: new Date() })
            .where(eq(schema.taskTickets.id, current.id));
        }
      } else {
        makePrimary = true;
      }
      await db.update(schema.taskTickets).set({
        projectId: args.projectId, isPrimary: makePrimary ? 1 : 0,
        pinSource: makePrimary ? (actor.role === "boss" ? "主人" : "小助手") : "",
        pinnedBy: makePrimary ? actor.key : null,
        bossPinned: makePrimary && actor.role === "boss" ? 1 : 0,
        lockVersion: card.lockVersion + 1, updatedAt: new Date(),
      }).where(eq(schema.taskTickets.id, card.id));
      if (makePrimary) await setMainCard(ctx, args.projectId, card.id);
      await addTicketEvent(ctx,
        { ...card, projectId: args.projectId, isPrimary: makePrimary ? 1 : 0 },
        { kind: "进度", tier: "卡片",
          summary: args.projectId !== null ? "已归到项目" : "已移出项目,按主卡显示",
          progress: card.progress, actorKey: actor.key,
          before: cardSnapshot(card as unknown as Record<string, unknown>) });
      ctx.invalidateQueries();
      return { ok: true, ticketId: card.id, isPrimary: makePrimary };
    },
  }),

  approveProposal: defineAction({
    description:
      "批准/否决提案卡(memberKey 必填,理由必填进审计):下属拆卡提案小助手批;涉花费/对外/换主卡/待拍板主人批,小助手只能推荐。批准拆卡转正式卡(查次卡≤6/主责≤3),批准换主卡原子切换旧主卡降次。否决后 7 天同方案不许重提。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      approve: z.boolean(),
      reason: z.string().trim().min(1, "批准/否决都要一句理由").max(300),
    }),
    response: z.object({
      ok: z.literal(true), ticketId: z.number(), status: z.string(),
    }),
    async handler(ctx, args): Promise<{ ok: true; ticketId: number; status: string }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [card] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!card) throw new Error("这张卡不存在了。");
      if (card.status !== "提案") throw new Error("这张不是提案卡,不能走批准流程。");
      if (card.needsBossApproval && actor.role !== "boss") {
        throw new Error("这条涉花费/对外/换主卡,只有主人能批;小助手只能推荐。");
      }
      if (!card.needsBossApproval && actor.role !== "boss" && actor.role !== "lead") {
        throw new Error("提案由小助手批(涉主人事项主人批),下属不能自批。");
      }
      const before = cardSnapshot(card as unknown as Record<string, unknown>);
      if (!args.approve) {
        await db.update(schema.taskTickets).set({
          status: "已否决", stage: `提案已否决:${args.reason}`,
          lockVersion: card.lockVersion + 1, updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, card.id));
        await addTicketEvent(ctx, card, {
          kind: "否决", tier: "卡片",
          summary: `提案被否决:${args.reason};7 天内同方案不许重提`,
          actorKey: actor.key, reason: args.reason, before,
        });
        await createNoteTask(ctx, {
          ticketId: card.id, projectId: card.projectId, ticketTitle: card.title,
          sourceKind: "提案否决备注", body: args.reason,
          authorKey: actor.key, ownerKey: card.ownerKey ?? card.proposalBy,
        });
        ctx.invalidateQueries();
        return { ok: true, ticketId: card.id, status: "已否决" };
      }
      // v60 没主人发话不私自协作:批准提案=正式开干,项目未标协作
      // 或已搁置时小助手不许批,只有主人批(批即发话,顺手标协作)。
      if (card.projectId !== null) {
        const [proj] = await db.select().from(schema.projects)
          .where(eq(schema.projects.id, card.projectId)).limit(1);
        if (proj && !(proj.bossCollab === 1 && proj.shelved !== 1)) {
          if (actor.role === "boss") {
            await db.update(schema.projects)
              .set({ bossCollab: 1, shelved: 0, updatedAt: new Date() })
              .where(eq(schema.projects.id, proj.id));
          } else {
            throw new Error(proj.shelved === 1
              ? `「${proj.title}」主人已搁置,提案不许批准开干;等主人恢复再说。`
              : `主人没让协作「${proj.title}」,提案不许批准私自协作;先报主人发话设为协作。`);
          }
        }
      }
      if (card.proposalKind === "换主卡" && card.proposalTargetId) {
        const [target] = await db.select().from(schema.taskTickets)
          .where(eq(schema.taskTickets.id, card.proposalTargetId)).limit(1);
        if (!target || !ACTIVE_CARD_STATUSES.includes(target.status)) {
          throw new Error("换主卡候选卡已不在活跃状态,提案作废请否决。");
        }
        const siblings = target.projectId !== null
          ? await db.select().from(schema.taskTickets)
              .where(eq(schema.taskTickets.projectId, target.projectId))
          : [];
        const current = siblings.find((t) => t.isPrimary === 1 && t.id !== target.id) ?? null;
        if (current) {
          await db.update(schema.taskTickets)
            .set({ isPrimary: 0, bossPinned: 0, pinSource: "", pinnedBy: null,
              lockVersion: current.lockVersion + 1, updatedAt: new Date() })
            .where(eq(schema.taskTickets.id, current.id));
        }
        await db.update(schema.taskTickets).set({
          isPrimary: 1, pinSource: "主人", pinnedBy: actor.key, bossPinned: 1,
          lockVersion: target.lockVersion + 1, updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, target.id));
        await setMainCard(ctx, target.projectId, target.id);
        await db.update(schema.taskTickets).set({
          status: "完成", stage: `换主卡已批准:${args.reason}`,
          lockVersion: card.lockVersion + 1, updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, card.id));
        await addTicketEvent(ctx, { ...target, isPrimary: 1 }, {
          kind: "批准", tier: "主线",
          summary: `换主卡批准,「${clip(target.title, 40)}」升主卡,旧主卡降次卡`,
          actorKey: actor.key, reason: args.reason, before,
          progress: target.progress,
        });
        await createNoteTask(ctx, {
          ticketId: target.id, projectId: target.projectId, ticketTitle: target.title,
          sourceKind: "换主卡批准备注", body: args.reason,
          authorKey: actor.key, ownerKey: target.ownerKey,
        });
        ctx.invalidateQueries();
        return { ok: true, ticketId: card.id, status: "完成" };
      }
      // 拆卡提案转正式:查上限与 WIP。
      const siblings = card.projectId !== null
        ? await db.select().from(schema.taskTickets)
            .where(eq(schema.taskTickets.projectId, card.projectId))
        : [];
      const secondaryActive = siblings.filter((t) =>
        ACTIVE_CARD_STATUSES.includes(t.status) && t.isPrimary !== 1).length;
      if (secondaryActive >= 6) {
        throw new Error("这个项目次卡进行中已 6 张(上限),先合并/完成再批新卡。");
      }
      const allCards = await db.select().from(schema.taskTickets);
      const ownerLoad = allCards.filter((t) =>
        t.ownerKey === card.ownerKey && ["进行中", "卡住"].includes(t.status)).length;
      const status = ownerLoad >= 3 ? "待认领" : "进行中";
      await db.update(schema.taskTickets).set({
        status, stage: status === "待认领"
          ? `提案已批准,排队待认领(负责人主责已满 3 张)`
          : `提案已批准,正式开干:${args.reason}`,
        lockVersion: card.lockVersion + 1, updatedAt: new Date(),
      }).where(eq(schema.taskTickets.id, card.id));
      await addTicketEvent(ctx, { ...card, status }, {
        kind: "批准", tier: "卡片",
        summary: `拆卡提案批准转正式卡:${args.reason}`,
        actorKey: actor.key, reason: args.reason, before,
        progress: card.progress,
      });
      await createNoteTask(ctx, {
        ticketId: card.id, projectId: card.projectId, ticketTitle: card.title,
        sourceKind: "提案批准备注", body: args.reason,
        authorKey: actor.key, ownerKey: card.ownerKey ?? card.proposalBy,
      });
      ctx.invalidateQueries();
      return { ok: true, ticketId: card.id, status };
    },
  }),

  vetoCard: defineAction({
    description:
      "主人一键否决(memberKey=boss):提案立即关闭,主卡立即降次卡并清置顶,正式卡标记已否决。理由可选,系统只记录不追问;否决后同方案 7 天不许重提。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      reason: z.string().trim().max(300).default(""),
    }),
    response: z.object({ ok: z.literal(true), ticketId: z.number(), status: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; ticketId: number; status: string }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.role !== "boss") throw new Error("一键否决只有主人能点。");
      const db = ctx.db<typeof schema>();
      const [card] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!card) throw new Error("这张卡不存在了。");
      const before = cardSnapshot(card as unknown as Record<string, unknown>);
      const wasPrimary = card.isPrimary === 1;
      await db.update(schema.taskTickets).set({
        status: "已否决", isPrimary: 0, bossPinned: 0,
        pinSource: "", pinnedBy: null, needBoss: 0,
        stage: `主人否决${args.reason ? `:${args.reason}` : ""}`,
        lockVersion: card.lockVersion + 1, updatedAt: new Date(),
      }).where(eq(schema.taskTickets.id, card.id));
      if (wasPrimary) await setMainCard(ctx, card.projectId, null);
      await addTicketEvent(ctx, card, {
        kind: "否决", tier: wasPrimary ? "主线" : "卡片",
        summary: `主人一键否决${wasPrimary ? ",主卡已降下" : ""}${args.reason ? `:${args.reason}` : ""}`,
        actorKey: actor.key, reason: args.reason, before,
        progress: card.progress,
      });
      await createNoteTask(ctx, {
        ticketId: card.id, projectId: card.projectId, ticketTitle: card.title,
        sourceKind: "主人否决备注", body: args.reason,
        authorKey: actor.key, ownerKey: card.ownerKey,
      });
      ctx.invalidateQueries();
      return { ok: true, ticketId: card.id, status: "已否决" };
    },
  }),

  bossConfirmCard: defineAction({
    description:
      "主人确认任务卡(memberKey=boss):ok=true 通过验收,里程碑全记完成(证据=主人确认+备注),卡完成、清待拍板,主卡同步群聊;主卡还有分工卡没完时拒绝完成并列出没完的卡(v63 防假完成),全部分工卡闭环后所属项目才同步已完成;ok=false 还不行,卡回进行中、清待拍板,备注记为要改的地方,负责人接着改。备注可选一句话;填了备注即生成备注待处理项(谁都可以看,负责人+小助手须理解并执行或明确不执行,不理解反馈小助手,小助手定不准给主人看)。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      ok: z.boolean(),
      note: z.string().trim().max(300).default(""),
    }),
    response: z.object({ ok: z.literal(true), ticketId: z.number(), status: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; ticketId: number; status: string }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.role !== "boss") throw new Error("确认只有主人能点。");
      // 主人签收须可信身份绑定:agent 代发报 boss 一律拒,
      // memberKey 伪造不算主人手机验收。
      if (ctx.viewer && attribution(ctx).byDelegate === "agent") {
        throw new Error("主人手机验收只能主人本人点,Muse 不能代签。");
      }
      const db = ctx.db<typeof schema>();
      const [card] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!card) throw new Error("这张卡不存在了。");
      if (card.status === "提案") throw new Error("提案卡走批准/否决,不走确认。");
      const before = cardSnapshot(card as unknown as Record<string, unknown>);
      if (args.ok) {
        // v63 修假完成(主人问「第二张为什么显示完成」):主卡是总账,
        // 分工卡还没完时主卡不许先标完成、项目不许先标已完成——
        // 否则全流程条全绿100%,分工卡却还挂着0%。先验收/否决/
        // 取消分工卡,主卡最后收尾。主人要强行收尾,先把分工卡
        // 逐张否决或确认,账面上不留假完成。
        if (card.isPrimary === 1 && card.projectId !== null) {
          const sibs = await db.select().from(schema.taskTickets)
            .where(eq(schema.taskTickets.projectId, card.projectId));
          const open = sibs.filter((t) =>
            t.id !== card.id && ACTIVE_CARD_STATUSES.includes(t.status));
          if (open.length > 0) {
            const names = open.slice(0, 4)
              .map((t) => `卡#${t.id}「${clip(t.title, 24)}」${t.status}${t.progress !== null ? ` ${t.progress}%` : ""}`)
              .join("、");
            throw new Error(
              `主卡还不能完成:还有 ${open.length} 张分工卡没完(${names}${open.length > 4 ? "…" : ""})。` +
              `先把分工卡逐张验收通过(或否决/取消),主卡最后确认,全流程才算真完成。`);
          }
        }
        const ms = parseMilestones(card.milestones).map((m) => ({
          ...m, done: true,
          evidence: m.evidence.trim() || `主人确认${args.note ? `:${args.note}` : ""}`,
        }));
        await db.update(schema.taskTickets).set({
          status: "完成", needBoss: 0, progress: 100,
          deliveryStatus: "delivered",
          bossPhoneAcceptanceStatus: "signed",
          acceptanceRevision: card.acceptanceRevision + 1,
          milestones: JSON.stringify(ms),
          stage: `主人已确认通过${args.note ? `:${args.note}` : ""}`,
          nextStep: "", lockVersion: card.lockVersion + 1, updatedAt: new Date(),
        }).where(eq(schema.taskTickets.id, card.id));
        if (card.isPrimary === 1 && card.projectId !== null) {
          // 项目完成同样按分工卡算:还有活跃卡就不标已完成
          // (上面已拦主卡先完成,这里再兜一层,防存量/并发)。
          const sibs = await db.select({ id: schema.taskTickets.id, status: schema.taskTickets.status })
            .from(schema.taskTickets)
            .where(eq(schema.taskTickets.projectId, card.projectId));
          const stillOpen = sibs.some((t) =>
            t.id !== card.id && ACTIVE_CARD_STATUSES.includes(t.status));
          if (!stillOpen) {
            await db.update(schema.projects).set({
              status: "已完成", progress: 100, updatedAt: new Date(),
            }).where(eq(schema.projects.id, card.projectId));
          }
        }
        await addTicketEvent(ctx, card, {
          kind: "完成", tier: "主线",
          summary: `主人确认通过${args.note ? `:${args.note}` : ""}`,
          actorKey: actor.key, reason: args.note, before, progress: 100,
        });
        await createNoteTask(ctx, {
          ticketId: card.id, projectId: card.projectId, ticketTitle: card.title,
          sourceKind: "主人确认通过备注", body: args.note,
          authorKey: actor.key, ownerKey: card.ownerKey,
        });
        ctx.invalidateQueries();
        return { ok: true, ticketId: card.id, status: "完成" };
      }
      await db.update(schema.taskTickets).set({
        status: "进行中", needBoss: 0,
        bossPhoneAcceptanceStatus: "rejected",
        acceptanceRevision: card.acceptanceRevision + 1,
        stage: `主人说还不行${args.note ? `:${args.note}` : ",接着改"}`,
        nextStep: args.note || "按主人意见改完再报验收",
        lockVersion: card.lockVersion + 1, updatedAt: new Date(),
      }).where(eq(schema.taskTickets.id, card.id));
      await addTicketEvent(ctx, card, {
        kind: "进度", tier: "主线",
        summary: `主人说还不行${args.note ? `:${args.note}` : ""},接着改`,
        actorKey: actor.key, reason: args.note, before, progress: card.progress,
      });
      await createNoteTask(ctx, {
        ticketId: card.id, projectId: card.projectId, ticketTitle: card.title,
        sourceKind: "主人确认还不行备注", body: args.note,
        authorKey: actor.key, ownerKey: card.ownerKey,
      });
      ctx.invalidateQueries();
      return { ok: true, ticketId: card.id, status: "进行中" };
    },
  }),


  acceptCardLayer: defineAction({
    description:
      "三层验收分字段落库(v64):layer=delivery 负责人报交付、lead 小助手验收、bossPhone 主人手机验收;ok=true 通过 false 打回。acceptance_revision 服务端递增并冻结快照进审计事件。主人层须主人本人可信身份,agent 报 memberKey=boss 伪造直接拒;小助手层只有 lead 能标。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1).max(41),
      layer: z.enum(["delivery", "lead", "bossPhone"]),
      ok: z.boolean(),
      note: z.string().trim().max(300).default(""),
    }),
    response: z.object({
      ok: z.literal(true), ticketId: z.number(),
      acceptanceRevision: z.number(),
    }),
    async handler(ctx, args): Promise<{ ok: true; ticketId: number; acceptanceRevision: number }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      if (args.layer === "bossPhone") {
        if (actor.role !== "boss") throw new Error("主人手机验收只有主人本人能签。");
        if (ctx.viewer && attribution(ctx).byDelegate === "agent") {
          throw new Error("主人手机验收只能主人本人点,Muse 不能代签(memberKey 伪造拒绝)。");
        }
      }
      if (args.layer === "lead" && actor.key !== "lead") {
        throw new Error("小助手验收只有小助手能标。");
      }
      const db = ctx.db<typeof schema>();
      const [card] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!card) throw new Error("这张卡不存在了。");
      if (args.layer === "delivery" && actor.key !== card.ownerKey &&
          actor.key !== "lead" && actor.role !== "boss") {
        throw new Error("交付只有负责人(或小助手代报)能标。");
      }
      const before = cardSnapshot(card as unknown as Record<string, unknown>);
      const revision = card.acceptanceRevision + 1;
      const patch = args.layer === "delivery"
        ? { deliveryStatus: args.ok ? "delivered" : "rejected" }
        : args.layer === "lead"
          ? { weiAcceptanceStatus: args.ok ? "accepted" : "rejected" }
          : { bossPhoneAcceptanceStatus: args.ok ? "signed" : "rejected" };
      await db.update(schema.taskTickets).set({
        ...patch, acceptanceRevision: revision,
        lockVersion: card.lockVersion + 1, updatedAt: new Date(),
      }).where(eq(schema.taskTickets.id, card.id));
      const layerName = args.layer === "delivery" ? "交付"
        : args.layer === "lead" ? "小助手验收" : "主人手机验收";
      await addTicketEvent(ctx, card, {
        kind: "进度", tier: "主线",
        summary: `${layerName}${args.ok ? "通过" : "打回"}${args.note ? `:${args.note}` : ""}(验收版次#${revision})`,
        actorKey: actor.key, reason: args.note, before,
        after: JSON.stringify({ ...patch, acceptanceRevision: revision }),
        progress: card.progress,
      });
      ctx.invalidateQueries();
      return { ok: true, ticketId: card.id, acceptanceRevision: revision };
    },
  }),

  rollbackCard: defineAction({
    description:
      "回滚任务卡到某条审计事件的改前快照(memberKey 必填,主人/小助手):审计 append-only,回滚本身也留审计,不删历史。",
    request: z.object({
      ticketId: z.number().int().positive(),
      eventId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      reason: z.string().trim().max(300).default(""),
    }),
    response: z.object({ ok: z.literal(true), ticketId: z.number(), cardVersion: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; ticketId: number; cardVersion: number }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      if (actor.role !== "boss" && actor.role !== "lead") {
        throw new Error("回滚只有主人/小助手能做。");
      }
      const db = ctx.db<typeof schema>();
      const [card] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!card) throw new Error("这张卡不存在了。");
      const [ev] = await db.select().from(schema.ticketEvents)
        .where(and(eq(schema.ticketEvents.id, args.eventId),
          eq(schema.ticketEvents.ticketId, args.ticketId))).limit(1);
      if (!ev || !ev.beforeJson) throw new Error("这条审计没有改前快照,不能回滚。");
      let snap: Record<string, unknown>;
      try { snap = JSON.parse(ev.beforeJson) as Record<string, unknown>; }
      catch { throw new Error("审计快照损坏,不能回滚。"); }
      const before = cardSnapshot(card as unknown as Record<string, unknown>);
      const str = (k: string, fallback: string) =>
        typeof snap[k] === "string" ? (snap[k] as string) : fallback;
      const num = (k: string, fallback: number | null) =>
        typeof snap[k] === "number" ? (snap[k] as number) : fallback;
      await db.update(schema.taskTickets).set({
        title: str("title", card.title), goal: str("goal", card.goal),
        ownerKey: typeof snap.ownerKey === "string" ? snap.ownerKey : card.ownerKey,
        status: (str("status", card.status) as typeof card.status),
        isPrimary: num("isPrimary", card.isPrimary) ?? card.isPrimary,
        projectId: num("projectId", card.projectId),
        progress: num("progress", card.progress),
        stage: str("stage", card.stage), nextStep: str("nextStep", card.nextStep),
        needBoss: num("needBoss", card.needBoss) ?? card.needBoss,
        bossPinned: num("bossPinned", card.bossPinned) ?? card.bossPinned,
        pinSource: str("pinSource", card.pinSource),
        milestones: str("milestones", card.milestones),
        lockVersion: card.lockVersion + 1, updatedAt: new Date(),
      }).where(eq(schema.taskTickets.id, card.id));
      await addTicketEvent(ctx, card, {
        kind: "回滚", tier: "卡片",
        summary: `回滚到审计 #${ev.id} 改前状态${args.reason ? `:${args.reason}` : ""}`,
        actorKey: actor.key, reason: args.reason, before,
        progress: card.progress,
      });
      await createNoteTask(ctx, {
        ticketId: card.id, projectId: card.projectId, ticketTitle: card.title,
        sourceKind: "回滚备注", body: args.reason,
        authorKey: actor.key, ownerKey: card.ownerKey,
      });
      ctx.invalidateQueries();
      return { ok: true, ticketId: card.id, cardVersion: card.lockVersion + 1 };
    },
  }),

  favoriteCard: defineAction({
    description:
      "个人收藏/取消收藏任务卡(memberKey 必填):只影响自己屏幕的默认排序,与全局置顶/主卡分开,不改变别人看到的显示。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
    }),
    response: z.object({ ok: z.literal(true), favorite: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; favorite: boolean }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [existing] = await db.select().from(schema.cardFavorites)
        .where(and(eq(schema.cardFavorites.memberKey, actor.key),
          eq(schema.cardFavorites.ticketId, args.ticketId))).limit(1);
      if (existing) {
        await db.delete(schema.cardFavorites)
          .where(eq(schema.cardFavorites.id, existing.id));
        ctx.invalidateQueries();
        return { ok: true, favorite: false };
      }
      await db.insert(schema.cardFavorites).values({
        memberKey: actor.key, ticketId: args.ticketId, createdAt: Date.now(),
      }).onConflictDoNothing();
      ctx.invalidateQueries();
      return { ok: true, favorite: true };
    },
  }),

  ensureProjectCards: defineAction({
    description:
      "给每个还没有主卡的项目补一张主卡(标题/目标/下一步取自项目本身,负责人按项目归属派小助手或 小红的 Muse);未归项目但与项目明显同题的卡直接归入作主卡;旧关键字卡名统一改任务卡。幂等,重复调用不重复建卡。",
    request: z.object({}),
    response: z.object({
      projects: z.number(), created: z.number(), linked: z.number(),
      promoted: z.number(), renamed: z.number(),
    }),
    async handler(ctx) {
      assertCanWrite(ctx);
      if (callerSide(ctx) !== "owner") {
        throw new Error("主卡补齐/修复只有主人这边(小助手)能跑;换主卡请走 setPrimaryCard 提案。");
      }
      const db = ctx.db<typeof schema>();
      await ensureMembers(ctx);
      const [projectRows, cardRows] = await Promise.all([
        db.select().from(schema.projects).orderBy(schema.projects.id),
        db.select().from(schema.taskTickets).orderBy(desc(schema.taskTickets.updatedAt)),
      ]);
      let renamed = 0;
      for (const c of cardRows) {
        // 落实动态协作那张改名任务卡;旧关键字标题/目标一并换掉。
        let fixed = deTicket(c.title);
        if (fixed === "落实动态协作") fixed = "落实动态协作任务卡";
        const fixedGoal = deTicket(c.goal);
        if (fixed !== c.title || fixedGoal !== c.goal) {
          await db.update(schema.taskTickets)
            .set({ title: fixed, goal: fixedGoal, updatedAt: new Date() })
            .where(eq(schema.taskTickets.id, c.id));
          c.title = fixed;
          c.goal = fixedGoal;
          renamed += 1;
        }
      }
      const version = await currentVersion(ctx);
      let created = 0, linked = 0, promoted = 0;
      const unassigned = cardRows.filter(
        (c) => c.projectId === null && ACTIVE_CARD_STATUSES.includes(c.status));
      for (const proj of projectRows) {
        const mine = cardRows.filter((c) => c.projectId === proj.id);
        const activeMine = mine.filter((c) => ACTIVE_CARD_STATUSES.includes(c.status));
        const existingPrimary = activeMine.find((c) => c.isPrimary === 1);
        if (existingPrimary) {
          if (proj.mainCardId !== existingPrimary.id) {
            await setMainCard(ctx, proj.id, existingPrimary.id);
          }
          continue;
        }
        if (proj.status === "已完成" && mine.some((c) => c.isPrimary === 1)) continue;
        const promote = activeMine[0];
        if (promote) {
          await db.update(schema.taskTickets)
            .set({ isPrimary: 1, pinSource: "小助手", pinnedBy: "lead", updatedAt: new Date() })
            .where(eq(schema.taskTickets.id, promote.id));
          await setMainCard(ctx, proj.id, promote.id);
          promote.isPrimary = 1;
          promoted += 1;
          continue;
        }
        // 未归项目但与项目同题的卡(如动态协作那张)直接归入作主卡:
        // 标题与项目名共享 4 字以上连续片段且是唯一最佳匹配才归,不乱认。
        const overlap = (a: string, b: string): number => {
          let best = 0;
          for (let i = 0; i < a.length; i++) {
            for (let j = 0; j < b.length; j++) {
              let k = 0;
              while (a[i + k] && a[i + k] === b[j + k]) k++;
              if (k > best) best = k;
            }
          }
          return best;
        };
        const scored = unassigned
          .filter((c) => c.projectId === null)
          .map((c) => ({ c, score: overlap(c.title, proj.title) }))
          .filter((x) => x.score >= 4)
          .sort((x, y) => y.score - x.score);
        const best = scored[0];
        if (best && (scored.length === 1 || (scored[1] && best.score > scored[1].score))) {
          await db.update(schema.taskTickets)
            .set({ projectId: proj.id, isPrimary: 1, pinSource: "小助手",
              pinnedBy: "lead", updatedAt: new Date() })
            .where(eq(schema.taskTickets.id, best.c.id));
          await setMainCard(ctx, proj.id, best.c.id);
          best.c.projectId = proj.id;
          best.c.isPrimary = 1;
          linked += 1;
          continue;
        }
        const done = proj.status === "已完成";
        const acceptance = clip(proj.nextStep.trim() || `完成「${proj.title}」当前主线并验收`, 80);
        const milestones: Milestone[] = [{
          label: acceptance, weight: 1, done,
          evidence: done ? "项目已标记完成" : "",
        }];
        const title = proj.nextStep.trim() && proj.nextStep.trim().length <= 40
          ? proj.nextStep.trim()
          : `${proj.title} · 当前主线`;
        const [row] = await db.insert(schema.taskTickets).values({
          title: clip(title, 120),
          goal: clip(proj.summary.trim() || proj.nextStep.trim() || proj.title, 500),
          projectId: proj.id, isPrimary: 1,
          pinSource: "小助手", pinnedBy: "lead",
          needBoss: proj.byOwner === 1 && proj.status === "待验收" ? 1 : 0,
          ownerKey: proj.byOwner === 1 ? "lead" : "peer1-muse",
          status: done ? "完成" : proj.status === "待验收" ? "待验收" : "进行中",
          priority: "P1", version,
          milestones: JSON.stringify(milestones),
          progress: milestoneProgress(milestones),
          stage: clip(proj.nextStep.trim() || proj.summary.trim() || "主卡已建,小助手拆次卡派活", 200),
          nextStep: clip(proj.nextStep.trim(), 300),
          ...attribution(ctx),
        }).returning({ id: schema.taskTickets.id });
        if (row) {
          created += 1;
          await setMainCard(ctx, proj.id, row.id);
          await addTicketEvent(ctx,
            { id: row.id, title: clip(title, 120), version, projectId: proj.id, isPrimary: 1 },
            { kind: "创建", tier: "卡片",
              summary: `项目「${clip(proj.title, 40)}」主卡已建,验收:${acceptance}`,
              progress: milestoneProgress(milestones),
              actorKey: proj.byOwner === 1 ? "lead" : "peer1-muse" });
        }
      }
      // 未归项目的活跃卡一律按主卡显示,不挂着次卡名头没人看。
      for (const c of cardRows) {
        if (c.projectId === null && c.isPrimary !== 1 && ACTIVE_CARD_STATUSES.includes(c.status)) {
          await db.update(schema.taskTickets).set({ isPrimary: 1, updatedAt: new Date() })
            .where(eq(schema.taskTickets.id, c.id));
          c.isPrimary = 1;
          promoted += 1;
        }
      }
      if (created + linked + promoted > 0) {
        await syncToChat(ctx, "同步",
          `任务卡拆分完成:${projectRows.length} 个项目各有 1 张主卡置顶(新建 ${created}、归入 ${linked}、升主卡 ${promoted}),分工卡节点实时同步群聊与项目页。`);
      }
      ctx.invalidateQueries();
      return { projects: projectRows.length, created, linked, promoted, renamed };
    },
  }),

  addNoteTask: defineAction({
    description:
      "给一张任务卡留备注或下指令(kind=指令;主人规矩:备注/指令谁都可以看,但必须被理解并处理)。落库生成待处理项:负责人=任务卡 owner(无主/主人名下归小助手),小助手跟进;群聊同步原文并@负责人,状态:待理解,唤醒小助手转发/处理,负责人巡查 getUnreadForMe 必读。确认/批准/否决等动作里填的备注也会自动生成,不用重复留。",
    request: z.object({
      ticketId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      body: z.string().trim().min(1, "先写备注或指令").max(500),
      kind: z.enum(["备注", "指令"]).default("备注"),
    }),
    response: z.object({ ok: z.literal(true), noteId: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; noteId: number }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [card] = await db.select().from(schema.taskTickets)
        .where(eq(schema.taskTickets.id, args.ticketId)).limit(1);
      if (!card) throw new Error("这张卡不存在了。");
      const noteId = await createNoteTask(ctx, {
        ticketId: card.id, projectId: card.projectId,
        ticketTitle: card.title, sourceKind: args.kind === "指令" ? "下指令" : "独立备注",
        body: args.body, authorKey: actor.key, ownerKey: card.ownerKey,
      });
      if (noteId === null) throw new Error("备注没存上(疑似带敏感内容或为空),改一句再发。");
      ctx.invalidateQueries();
      return { ok: true, noteId };
    },
  }),

  resolveNoteTask: defineAction({
    description:
      "处理一条备注待处理项(memberKey 必填,服务端校验身份)。状态机:待理解→已执行(写做了什么)/明确不执行(附理由)/不理解已反馈小助手(写卡在哪,小助手接手定)/小助手定不准待主人拍板(只有小助手能标,置顶给主人看,主人拍板后标已执行或明确不执行附拍板说明)。负责人/小助手/主人能处理;已闭环的只有主人/小助手能重开回待理解。每次处理群聊同步状态,不许看过就算、不许静默。",
    request: z.object({
      noteId: z.number().int().positive(),
      memberKey: z.string().trim().min(1, "memberKey 必填").max(41),
      status: z.enum(["待理解", "已执行", "明确不执行", "不理解已反馈小助手", "小助手定不准待主人拍板"]),
      reason: z.string().trim().max(500).default(""),
    }),
    response: z.object({ ok: z.literal(true), noteId: z.number(), status: z.string() }),
    async handler(ctx, args): Promise<{ ok: true; noteId: number; status: string }> {
      assertCanWrite(ctx);
      const actor = await cardActor(ctx, args.memberKey);
      const db = ctx.db<typeof schema>();
      const [note] = await db.select().from(schema.noteTasks)
        .where(eq(schema.noteTasks.id, args.noteId)).limit(1);
      if (!note) throw new Error("这条备注待处理不存在了。");
      const isOwner = actor.key === note.ownerKey;
      const isWei = actor.key === "lead";
      const isBoss = actor.key === "boss";
      if (!isOwner && !isWei && !isBoss) {
        throw new Error(`这条备注负责人是 @${note.ownerKey},由负责人/小助手/主人处理;你能看,不能代标。`);
      }
      if (args.status === note.status) throw new Error(`已经是「${note.status}」了,不用重复标。`);
      const closed = note.status === "已执行" || note.status === "明确不执行";
      if (closed && args.status !== "待理解") {
        throw new Error("这条备注已闭环;要改结论先由主人/小助手重开回待理解。");
      }
      if (args.status === "待理解" && (!closed || (!isBoss && !isWei))) {
        throw new Error("只有已闭环的备注能由主人/小助手重开回待理解。");
      }
      if (args.status === "小助手定不准待主人拍板" && !isWei) {
        throw new Error("定不准给主人看由小助手标;负责人不理解先标「不理解已反馈小助手」。");
      }
      if (args.status === "不理解已反馈小助手" && isWei) {
        throw new Error("你就是小助手:理解了就执行/明确不执行,定不准就标「小助手定不准待主人拍板」给主人看。");
      }
      if (note.status === "小助手定不准待主人拍板" && !isBoss) {
        throw new Error("这条已给主人看,等主人拍板;拍板后由主人标已执行/明确不执行。");
      }
      if (args.status !== "待理解" && !args.reason.trim()) {
        throw new Error(
          args.status === "已执行" ? "写清执行了什么再标已执行。"
          : args.status === "明确不执行" ? "明确不执行必须附理由。"
          : "写清卡在哪,对方才好接手定。");
      }
      assertChatBodySafe(args.reason);
      const now = Date.now();
      const closing = args.status === "已执行" || args.status === "明确不执行";
      await db.update(schema.noteTasks).set({
        status: args.status,
        resolution: args.reason.trim() || note.resolution,
        resolvedBy: closing ? actor.key : null,
        resolvedAt: closing ? now : null,
        updatedAt: new Date(),
      }).where(eq(schema.noteTasks.id, note.id));
      const memberRows = await loadMembers(ctx);
      const actorName = memberNameOf(memberRows, actor.key) ?? actor.key;
      const cardRow = note.ticketId !== null
        ? (await db.select({
            title: schema.taskTickets.title,
            projectId: schema.taskTickets.projectId,
            progress: schema.taskTickets.progress,
          }).from(schema.taskTickets)
            .where(eq(schema.taskTickets.id, note.ticketId)).limit(1))[0]
        : undefined;
      const cardTitle = cardRow?.title ?? "";
      let resolveProjPrefix = "";
      const resolvePid = note.projectId ?? cardRow?.projectId ?? null;
      if (resolvePid !== null) {
        try {
          const [pr] = await db.select({ title: schema.projects.title })
            .from(schema.projects).where(eq(schema.projects.id, resolvePid)).limit(1);
          if (pr) resolveProjPrefix = `【${clip(pr.title, 18)}】`;
        } catch { /* 展示层 */ }
      }
      void cardTitle;
      await syncToChat(ctx, args.status === "小助手定不准待主人拍板" ? "提醒" : "汇报",
        `${resolveProjPrefix}${note.sourceKind === "下指令" ? "指令" : "备注"}#${note.id}${note.ticketId !== null ? ` · 卡#${note.ticketId}` : ""} @${actorName} 标:${args.status}${args.reason.trim() ? `:${clip(args.reason.trim(), 80)}` : ""}`);
      // 节点实时同步(v33):指令/备注每次处理自动落所属项目节点,
      // 项目页 1 秒刷新可见处理到哪一步;群聊上面已同步,不重复发。
      const nodeProjectId = note.projectId ?? cardRow?.projectId ?? null;
      if (nodeProjectId !== null) {
        try {
          const [proj] = await db.select({ title: schema.projects.title })
            .from(schema.projects).where(eq(schema.projects.id, nodeProjectId)).limit(1);
          if (proj) {
            await addNode(ctx, { id: nodeProjectId, title: proj.title }, {
              kind: "备注",
              label: `${note.sourceKind === "下指令" ? "指令" : "备注"}#${note.id}「${clip(note.body, 50)}」@${actorName} 标:${args.status}${args.reason.trim() ? `:${clip(args.reason.trim(), 60)}` : ""}`,
              detail: clip(args.reason.trim() || note.body, 500),
              progress: cardRow?.progress ?? null,
              syncChat: false,
            });
          }
        } catch { /* 节点失败不拖垮处理回标 */ }
      }
      if (args.status === "不理解已反馈小助手") {
        try {
          await ctx.agent.spawnTask(
            `【备注不理解反馈#${note.id}】你是小助手。备注待处理#${note.id}(任务卡#${note.ticketId ?? "-"}):「${clip(note.body, 200)}」负责人 @${actorName} 不理解,卡在:「${clip(args.reason.trim(), 200)}」。你来定:理解并执行就 resolveNoteTask(noteId=${note.id},memberKey=lead,status=已执行,reason=做了什么);明确不执行附理由;你也定不准就 status=小助手定不准待主人拍板 附卡在哪,给主人看。不许静默。`,
            { expectsAction: "resolveNoteTask", dedupeKey: `note-task-confused-${note.id}-${now}` },
          );
        } catch { /* 已落库+群聊同步,看门狗超时再催 */ }
      }
      ctx.invalidateQueries();
      return { ok: true, noteId: note.id, status: args.status };
    },
  }),

  getNoteTasks: defineAction({
    description:
      "查备注待处理清单(谁都可以看):待主人拍板置顶、超30分钟标黄其次。两边 Muse 巡查时先看自己负责的待理解备注,理解并执行或明确不执行,不理解反馈小助手。可按 status/ownerKey 过滤。",
    request: z.object({
      status: z.string().trim().max(30).default(""),
      ownerKey: z.string().trim().max(41).default(""),
    }),
    response: z.object({ noteTasks: z.array(noteTaskShape) }),
    async handler(ctx, args) {
      const core = await loadCore(ctx);
      return {
        noteTasks: core.noteTasks.filter((n) =>
          (!args.status || n.status === args.status) &&
          (!args.ownerKey || n.ownerKey === canonicalMemberKey(args.ownerKey))),
      };
    },
  }),

  getTicketDetail: defineAction({
    description:
      "读一张任务卡的详细版(事件 detail 全文):详细消息私下传走这里与正式通道,群聊只看简版。含里程碑证据、交接包、保留条件。",
    request: z.object({ ticketId: z.number().int().positive() }),
    response: z.object({
      ticket: ticketShape,
      details: z.array(z.object({
        id: z.number(), kind: z.string(), tier: z.string(),
        summary: z.string(), detail: z.string(), caveat: z.string(),
        evidence: z.string(), createdAt: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const core = await loadCore(ctx);
      const ticket = core.tickets.find((t) => t.id === args.ticketId);
      if (!ticket) throw new Error("这张卡不存在了。");
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.ticketEvents)
        .where(eq(schema.ticketEvents.ticketId, args.ticketId))
        .orderBy(desc(schema.ticketEvents.id)).limit(100);
      return {
        ticket,
        details: rows.map((e) => ({
          id: e.id, kind: e.kind, tier: e.tier, summary: e.summary,
          detail: e.detail, caveat: e.caveat, evidence: e.evidence,
          createdAt: e.createdAt.toISOString(),
        })),
      };
    },
  }),

  compressCollectiveMemory: defineAction({
    description:
      "小助手压缩集体记忆:自上次存档以来新增消息达 200 条自动触发(force 可手动)。精华层摘要带原文指针(消息 id 区间)存档,原文永存不删、用 getOriginalArchive 导出存电脑;状态层(任务卡/百分比/认领/版本)不进摘要。压缩后群聊只发一条状态字,不刷长摘要。",
    request: z.object({ force: z.boolean().default(false) }),
    response: z.object({
      compressed: z.boolean(), archiveId: z.number().nullable(),
      fromMessageId: z.number().nullable(), toMessageId: z.number().nullable(),
      messageCount: z.number(), summary: z.string(), reason: z.string(),
    }),
    async handler(ctx, args) {
      assertCanWrite(ctx);
      if (callerSide(ctx) !== "owner") throw new Error("集体记忆压缩由小助手负责。");
      const db = ctx.db<typeof schema>();
      const [last] = await db.select().from(schema.memoryArchives)
        .orderBy(desc(schema.memoryArchives.id)).limit(1);
      const fromId = last?.toMessageId ?? 0;
      const rows = await db.select().from(schema.chatMessages)
        .where(gt(schema.chatMessages.id, fromId))
        .orderBy(schema.chatMessages.id).limit(600);
      const real = rows.filter((r) => r.origin !== "sync" && !r.recalled && r.body.trim());
      if (!args.force && real.length < 200) {
        return {
          compressed: false, archiveId: null, fromMessageId: null,
          toMessageId: null, messageCount: real.length, summary: "",
          reason: `新增 ${real.length} 条,未到 200 条阈值,不乱压`,
        };
      }
      if (real.length === 0) {
        return {
          compressed: false, archiveId: null, fromMessageId: null,
          toMessageId: null, messageCount: 0, summary: "", reason: "没有新消息可压",
        };
      }
      const label = (r: (typeof real)[number]) =>
        r.byDelegate === "agent" ? (r.byOwner === 1 ? "小助手" : "小红的 Muse")
        : r.byOwner === 1 ? "主人" : "小红";
      const transcript = real.slice(-300)
        .map((r) => `#${r.id} ${label(r)}:${clip(r.body, 200)}`).join("\n");
      let summary = "";
      try {
        summary = (await ctx.inference.complete(
          [
            "把下面群聊原文压缩成集体记忆精华,600 字内,分四段:决策(主人原话与已验收结论,标消息 id)、共识、偏好、待办。推测标「推测」,不要把推测写成共识;不要写任务卡状态、百分比、认领、版本号等状态层信息;保留花费/时间/范围原文;与主人最新原话冲突的旧说法注明已作废。",
            transcript,
          ].join("\n\n"),
          { schema: z.string(), timeout_secs: 30, system: "你是小助手,负责集体记忆压缩。只保留精华,来源可回查。" },
        )).trim();
      } catch {
        summary = "";
      }
      if (!summary) {
        // 模型压缩失败:机械精华(决策/真人消息摘录),不丢原文、不假装压好。
        const key = real.filter((r) => r.kind === "决策" || r.byDelegate !== "agent").slice(-30);
        summary = `机械摘录(模型压缩未成,原文指针可回查):\n${key.map((r) => `- #${r.id} ${label(r)}:${clip(r.body, 120)}`).join("\n")}`;
      }
      summary = clip(summary, 4000);
      const first = real[0];
      const lastRow = real[real.length - 1];
      if (!first || !lastRow) throw new Error("没有可压缩的消息。");
      const pointer = `群聊原文消息 #${first.id}-#${lastRow.id}(getOriginalArchive 导出存小助手电脑)`;
      const [row] = await db.insert(schema.memoryArchives).values({
        fromMessageId: first.id, toMessageId: lastRow.id,
        messageCount: real.length, summary, sourcePointer: pointer,
        ...attribution(ctx),
      }).returning({ id: schema.memoryArchives.id });
      await db.insert(schema.memories).values({
        kind: "共识",
        title: clip(`压缩精华 #${first.id}-#${lastRow.id}(${real.length} 条)`, 60),
        body: `${summary}\n原文指针:${pointer}`,
        pinned: 0, sourceMessageId: lastRow.id, ...attribution(ctx),
      });
      await syncToChat(ctx, "同步",
        `集体记忆已压缩:${real.length} 条原文存档(#${first.id}-#${lastRow.id}),精华带原文指针,状态不进摘要`);
      ctx.invalidateQueries();
      return {
        compressed: true, archiveId: row?.id ?? null,
        fromMessageId: first.id, toMessageId: lastRow.id,
        messageCount: real.length, summary, reason: "已压缩存档",
      };
    },
  }),

  getOriginalArchive: defineAction({
    description:
      "导出群聊原文(按消息 id 区间,一次最多 500 条)给小助手存电脑按日归档:原文永存、永不改写,压缩精华靠指针回查这里。敏感内容已在发言时拦截。",
    request: z.object({
      fromMessageId: z.number().int().min(0).default(0),
      toMessageId: z.number().int().min(0).default(0),
    }),
    response: z.object({
      count: z.number(), fromMessageId: z.number().nullable(),
      toMessageId: z.number().nullable(), text: z.string(),
    }),
    async handler(ctx, args) {
      if (callerSide(ctx) === "guest") throw new Error("分享链接不能导出原文。");
      const db = ctx.db<typeof schema>();
      let rows = await db.select().from(schema.chatMessages)
        .where(gt(schema.chatMessages.id, args.fromMessageId))
        .orderBy(schema.chatMessages.id).limit(500);
      if (args.toMessageId > 0) rows = rows.filter((r) => r.id <= args.toMessageId);
      const label = (r: (typeof rows)[number]) =>
        r.byDelegate === "agent" ? (r.byOwner === 1 ? "小助手" : "小红的 Muse")
        : r.byOwner === 1 ? "主人" : "小红";
      const text = rows
        .map((r) => `#${r.id} [${r.createdAt.toISOString()}] ${label(r)}(${r.kind}/${r.origin})${r.replyToId ? ` 回复#${r.replyToId}` : ""}:${r.recalled ? "[已撤回]" : r.body}`)
        .join("\n");
      return {
        count: rows.length,
        fromMessageId: rows[0]?.id ?? null,
        toMessageId: rows[rows.length - 1]?.id ?? null,
        text: clip(text, 120_000),
      };
    },
  }),

  reconcileDynamic: defineAction({
    description:
      "动态群聊对账三数:任务卡事件数、群聊主线简版数、未回真人数,加活跃/卡住的卡、待认领交接、距压缩阈值。每日 digest 与验收演练用,简版详细版不一致时以事件层为准、小助手裁决一条。",
    request: z.object({}),
    response: dynamicStatsShape,
    async handler(ctx) {
      const core = await loadCore(ctx);
      return core.dynamic;
    },
  }),

  // 资源补全(v36):我方约 56 条入页——技能 33 + CLI 服务 5 +
  // 空间/教程 18,拥有人小助手。needs_config 标「待配置·自备
  // key/账号」,私人凭据只列名不给包。幂等:同名已在页跳过,
  // 不覆盖已有条目;对方资源等清单补,不在这里编。
  seedOurResources: defineAction({
    description:
      "把示例资源清单补进资源页,换成你自己的清单。幂等,已有同名跳过。只列名与用途,密钥凭据不进资源。",
    request: z.object({}),
    response: z.object({ inserted: z.number(), total: z.number() }),
    async handler(ctx) {
      if (callerSide(ctx) !== "owner") return { inserted: 0, total: 0 };
      const catalog: [string, (typeof RESOURCE_CATEGORIES)[number], string, string][] = [
    ["示例技能:网页调研", "SKILL", "示例条目,换成你自己的技能清单。", "示例,调研"],
    ["示例工具:文档处理", "工具", "示例条目,待配置的标自备账号。", "示例,待配置·自备账号"],
    ["示例教程:团队协作入门", "教程", "示例条目,链接换成你自己的。", "示例,协作"],
      ];
      const db = ctx.db<typeof schema>();
      const existing = await db.select({ title: schema.shares.title }).from(schema.shares);
      const titles = existing.map((r) => r.title);
      const by: By = {
        byOwner: 1,
        byMuse: null,
        byName: null,
        bySource: "local",
        byDelegate: "agent",
      };
      let inserted = 0;
      for (const [title, category, purpose, tags] of catalog) {
        if (
          titles.some(
            (t) =>
              t.toLowerCase().startsWith(title.toLowerCase()) ||
              title.toLowerCase().startsWith(t.toLowerCase()),
          )
        )
          continue;
        await db.insert(schema.shares).values({
          kind: category === "教程" ? "教程" : "工具",
          category,
          ownerKey: "lead",
          title,
          link: "",
          why: purpose,
          purpose,
          adaptationStatus: title === "run-concat" ? "暂不可用" : "需复刻包适配",
          tags,
          ...by,
        });
        inserted += 1;
      }
      if (inserted > 0) {
        await syncToChat(
          ctx,
          "同步",
          `资源补全:@小助手 的 ${inserted} 条资源已入资源页(技能/CLI 服务/空间/教程),待配置的标了自备 key/账号。谁用到点申请复刻包`,
        );
        ctx.invalidateQueries();
      }
      return { inserted, total: catalog.length };
    },
  }),

  seedInitial: defineAction({
    description: "首次打开时放入示例项目;板上已有项目时什么都不做。",
    request: z.object({}),
    response: z.object({ seeded: z.boolean() }),
    async handler(ctx) {
      if (callerSide(ctx) !== "owner") return { seeded: false };
      const db = ctx.db<typeof schema>();
      const existing = await db.select({ id: schema.projects.id }).from(schema.projects).limit(1);
      if (existing.length > 0) return { seeded: false };
      const by: By = {
        byOwner: 1,
        byMuse: null,
        byName: null,
        bySource: "local",
        byDelegate: "agent",
      };
      const seedProjects = [
        {
          title: "示例项目:团队周报自动化",
          category: "工具" as const,
          status: "进行中" as const,
          progress: 40,
          summary: "示例种子项目,首次打开时放入,换成你自己的项目。",
          nextStep: "等主人确认周报格式。",
          link: "",
        },
      ];
      for (const p of seedProjects) {
        await db.insert(schema.projects).values({ ...p, ...by });
      }
      ctx.invalidateQueries();
      return { seeded: true };
    },
  }),
} satisfies ActionsModule;

