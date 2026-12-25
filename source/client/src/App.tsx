import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { jsx } from "react/jsx-runtime";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { fileToBase64, useSpaceViewer } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

// v33 恢复段别名(见 ChatTab 上方说明)。
const jsxAny = jsx as any;
const useStateAny = useState as any;
const useRefAny = useRef as any;
const useMutationAny = useMutation as any;

type Core = ApiResponse<typeof api, "getBoardCore">;
type ChatMessage = ApiResponse<typeof api, "getChatMessages">["chatMessages"][number];
type Project = Core["projects"][number];
type Share = Core["shares"][number];
type ResourceRequest = Core["resourceRequests"][number];
type Meeting = Core["meetings"][number];
type Memory = Core["memories"][number];
type Member = Core["members"][number];
type Ticket = Core["tickets"][number];
// v67 主人定版:只显示主人让协作的项目。bossCollab 且未搁置才进
// 群聊汇总/全流程/群置顶/项目页主列表/管理画布;未标记与搁置的
// 进折叠未协作区,主人一键设为协作/搁置/恢复。
const projectVisible = (p: Project) => p.bossCollab && !p.shelved;
const ticketVisible = (t: Ticket) =>
  t.projectId !== null && t.projectBossCollab && !t.projectShelved;
type Handoff = Core["handoffs"][number];
type Archive = Core["archives"][number];
type NoteTask = Core["noteTasks"][number];

// 只读通道版本号:对方手机能看到这个标记,就说明加载的是新缓存。
// v9:只读走专用通道,不走写操作的「结果未确认/刷新后重开」逻辑;
// 保留 viewer_assertion,凭据过期时刷新后直接重放只读请求。
const BUILD_TAG = "v83";

const CORE_CACHE_KEY = "teamspace-board-core-cache-v6";
const OLD_BOARD_CACHE_KEY = "teamspace-board-cache-v1";

function readCachedCore(): Core | undefined {
  for (const key of [CORE_CACHE_KEY, OLD_BOARD_CACHE_KEY]) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        Array.isArray((parsed as Core).projects) &&
        Array.isArray((parsed as Core).shares) &&
        Array.isArray((parsed as Core).meetings)
      ) {
        const c = parsed as Core;
        return {
          projects: c.projects,
          shares: c.shares,
          resourceRequests: c.resourceRequests ?? [],
          meetings: (c.meetings ?? []).map((m) => ({
            ...m,
            attendees: m.attendees ?? [],
            agenda: m.agenda ?? "",
            durationMins: m.durationMins ?? 15,
            recurrence: m.recurrence ?? "不重复",
            reminderMins: m.reminderMins ?? 60,
            reminderSentAt: m.reminderSentAt ?? null,
            confirmations: m.confirmations ?? [],
            records: m.records ?? [],
            updatedAt: m.updatedAt ?? m.createdAt,
          })),
          viewerIsOwner: c.viewerIsOwner ?? false,
          memories: c.memories ?? [],
          members: (c.members ?? []).map((m) => ({ ...m, identityBound: m.identityBound ?? false, onboardingDone: m.onboardingDone ?? false, onboardingGaps: m.onboardingGaps ?? [] })),
          tickets: c.tickets ?? [],
          handoffs: c.handoffs ?? [],
          interrupts: c.interrupts ?? [],
          archives: c.archives ?? [],
          noteTasks: c.noteTasks ?? [],
          dynamic: c.dynamic ?? {
            requirementVersion: 1, ticketEvents: 0, mainlineSyncs: 0,
            unrepliedHuman: 0, unforwardedHuman: 0, pendingHandoffs: 0, activeTickets: 0,
            blockedTickets: 0, messagesSinceArchive: 0, archiveThreshold: 200,
          },
          viewerSide: c.viewerSide ?? (c.viewerIsOwner ? "owner" : "peer"),
          group: c.group ?? { name: "群聊", announcement: "" },
          viewerMemberKey: c.viewerMemberKey ?? null,
          canWrite: c.canWrite ?? false,
          groupChatRuleVersion: c.groupChatRuleVersion ?? 48,
        };
      }
    } catch {
      // 缓存坏了就当没有,走正常加载。
    }
  }
  return undefined;
}

// ---- 只读专用通道(v9)----
// 小红 viewer 两条只读路径都断、分享权限 use 未变、服务端只读动作无写
// 鉴权:断点在客户端共同层。SDK 通用 action 客户端是为写操作设计的:
// 它剥掉地址里的 viewer_assertion;凭据过期(credential_stale 等)时等
// 宿主刷新,且只认 window.parent 一帧的回信,等不到就抛 status 0 的
// 「结果未确认」;刷新成功但服务端没标 retrySafe 时又拒绝重放、让人
// 重开——只读查询被写确认逻辑确定性拦下,重试多少次都一样。
// 只读是幂等的,这里走专用通道:保留 viewer_assertion;刷新回信不挑
// 帧(认 requestId);刷新后直接重放,不问 retrySafe;请求串行排队,
// 不并行轰中继;超时用 AbortController 真取消,不留挂住的请求堆叠;
// 失败把动作名/状态码/错误码写进文案,截图即可定位。写操作仍走
// SDK 客户端 api.*,写确认逻辑原样保留。
const REFRESHABLE_CODES = new Set([
  "notary_missing",
  "notary_expired",
  "notary_invalid",
  "credential_stale",
]);

class ReadError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(action: string, status: number, code: string | undefined, detail: string) {
    super(
      `没连上共享板(只读 ${action} 失败${status ? ` · HTTP ${status}` : ""}${code ? ` · ${code}` : ""}${detail ? ` · ${detail}` : ""})。等几秒点重新加载,或关掉页面重开。`,
    );
    this.status = status;
    this.code = code;
  }
}

function readEndpoint(assertion: string | null): string {
  const base = new URL(window.location.href);
  base.hash = "";
  const keep = assertion ?? base.searchParams.get("viewer_assertion");
  base.search = "";
  const url = new URL("./actions", base);
  if (keep) url.searchParams.set("viewer_assertion", keep);
  return url.toString();
}

function newCallId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `read-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

// 向宿主要新凭据:parent 和 top 都发,回信认 requestId 不认帧——
// 对方手机的嵌套层级和主人这边不一样,只认 parent 会把回信丢掉。
function requestAuthRefresh(reason: string): Promise<string | null> {
  return new Promise((resolve) => {
    const requestId = `refresh-${newCallId()}`;
    const timer = window.setTimeout(() => {
      cleanup();
      resolve(null);
    }, 12_000);
    const cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
    const onMessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (data === null || typeof data !== "object") return;
      const msg = data as { type?: unknown; requestId?: unknown; ok?: unknown; iframeSrc?: unknown };
      if (msg.type !== "hatch:space-action-auth-refresh-result") return;
      if (msg.requestId !== requestId) return;
      cleanup();
      if (msg.ok === true && typeof msg.iframeSrc === "string") {
        try {
          resolve(new URL(msg.iframeSrc, window.location.href).searchParams.get("viewer_assertion"));
          return;
        } catch {
          resolve(null);
          return;
        }
      }
      resolve(null);
    };
    window.addEventListener("message", onMessage);
    const targets = new Set<Window>([window.parent]);
    try {
      if (window.top) targets.add(window.top);
    } catch {
      // 跨源 top 拿不到就算了,parent 已发。
    }
    for (const target of targets) {
      if (target !== window) {
        target.postMessage(
          { type: "hatch:space-action-auth-refresh-required", reason, requestId },
          "*",
        );
      }
    }
  });
}

async function postReadOnce<T>(
  action: string,
  assertion: string | null,
  args: Record<string, unknown> = {},
): Promise<{ data: T } | { status: number; code: string | undefined; detail: string }> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(readEndpoint(assertion), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, args, actionCallId: newCallId() }),
      signal: controller.signal,
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok && body !== null && typeof body === "object" && "data" in body) {
      return { data: (body as { data: T }).data };
    }
    const err =
      body !== null && typeof body === "object" && "error" in body
        ? (body as { error: unknown }).error
        : undefined;
    const code =
      err !== null && typeof err === "object" && "code" in err && typeof err.code === "string"
        ? err.code
        : undefined;
    const detail =
      typeof err === "string"
        ? err
        : err !== null && typeof err === "object" && "message" in err && typeof err.message === "string"
          ? err.message
          : "";
    return { status: response.status, code, detail: detail.slice(0, 120) };
  } catch (e) {
    const aborted = e instanceof DOMException && e.name === "AbortError";
    return {
      status: 0,
      code: aborted ? "read_timeout" : "network_error",
      detail: aborted ? "20 秒无回包" : e instanceof Error ? e.message.slice(0, 120) : "",
    };
  } finally {
    window.clearTimeout(timer);
  }
}

async function fetchReadAction<T>(
  action: string,
  onAttempt: (n: number) => void,
  args: Record<string, unknown> = {},
): Promise<T> {
  let last: { status: number; code: string | undefined; detail: string } = {
    status: 0,
    code: undefined,
    detail: "",
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    onAttempt(attempt);
    let result = await postReadOnce<T>(action, null, args);
    if ("status" in result && result.code !== undefined && REFRESHABLE_CODES.has(result.code)) {
      // 凭据过期:刷新后直接重放只读请求,不走写操作的 retrySafe 确认。
      const fresh = await requestAuthRefresh(result.code);
      if (fresh) result = await postReadOnce<T>(action, fresh, args);
    }
    if ("data" in result) return result.data;
    last = result;
    const transient = result.status === 0 || result.status >= 502;
    if (!transient || attempt === 3) break;
    await new Promise((r) => setTimeout(r, attempt * 2_000));
  }
  throw new ReadError(action, last.status, last.code, last.detail);
}

// 只读请求串行:首屏核心先到,群聊排队跟上,不并行压对方中继,
// 也不让两个刷新请求互相打架。
let readChain: Promise<unknown> = Promise.resolve();
function fetchRead<T>(
  action: string,
  onAttempt: (n: number) => void,
  args: Record<string, unknown> = {},
): Promise<T> {
  const run = readChain.then(
    () => fetchReadAction<T>(action, onAttempt, args),
    () => fetchReadAction<T>(action, onAttempt, args),
  );
  readChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// v81 长轮询专用:不进串行链——挂起等待最长12秒,排队会把
// 核心板刷新一起堵住。只读幂等,并行一条长轮询无副作用。
function fetchReadDirect<T>(
  action: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  return fetchReadAction<T>(action, () => undefined, args);
}

const CATEGORIES = ["空间", "工具", "教程", "其他"] as const;
const STATUSES = ["进行中", "待验收", "已完成", "暂停"] as const;

function sideName(byOwner: boolean, byName: string | null): string {
  return byOwner ? "主人" : (byName ?? "小红");
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  // 时间一律精确到秒(v26 时间指纹),如 02:09:37,双回一眼对得上。
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: "Asia/Shanghai" });
  if (sameDay) return `今天 ${hm}`;
  const md = d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
  return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
}

function fmtClock(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: "Asia/Shanghai" });
}
function normalizeChatText(s: string): string {
  return s.toLowerCase().replace(/[\s，。！？!?、,.：:；;「」"'‘’“”()（）【】~～…·\-—_/\\|]/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "").replace(/[\uFE0F\u200D]/g, "");
}

function fmtSlot(slot: string): string {
  const d = new Date(slot);
  if (Number.isNaN(d.getTime())) return slot;
  // 两边都在东八区,约时间一律按 Asia/Shanghai 显示,不随查看设备时区漂移。
  const date = d.toLocaleDateString("zh-CN", {
    month: "numeric",
    day: "numeric",
    weekday: "short",
    timeZone: "Asia/Shanghai",
  });
  const hm = d.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  });
  return `${date} ${hm}`;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium text-[var(--dim)]">{label}</span>
      {children}
    </label>
  );
}

function ConfirmButton({
  label,
  confirmLabel,
  disabled,
  onConfirm,
}: {
  label: string;
  confirmLabel: string;
  disabled?: boolean;
  onConfirm: () => void;
}) {
  const [arming, setArming] = useState(false);
  if (!arming) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={() => setArming(true)}
        className="py-1 text-xs font-medium text-[var(--red)]"
      >
        {label}
      </button>
    );
  }
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        disabled={disabled}
        onClick={onConfirm}
        className="rounded-full px-3 py-1 text-xs font-semibold text-white"
        style={{ background: "var(--red)" }}
      >
        {confirmLabel}
      </button>
      <button
        type="button"
        onClick={() => setArming(false)}
        className="py-1 text-xs font-medium text-[var(--dim)]"
      >
        不删了
      </button>
    </span>
  );
}

// 16px on phones: anything smaller makes iOS auto-zoom on focus.
const inputCls =
  "field w-full rounded-xl border-0 bg-[var(--fill)] px-3.5 py-2.5 text-[16px] text-[var(--text)] outline-none placeholder:text-[var(--faint)] sm:text-[15px]";

/* ---------------- 苹果风五页:群聊 / 管理 / 项目 / 资源 / 约时间 ---------------- */

type TabKey = "chat" | "manage" | "projects" | "resources" | "meetings";

const CHAT_CACHE_KEY = "teamspace-chat-cache-v6";
const CHAT_SEEN_KEY = "teamspace-chat-seen-v1";

type ChatData = ApiResponse<typeof api, "getChatMessages">;
function readCachedChat(): ChatData | undefined {
  try {
    const raw = localStorage.getItem(CHAT_CACHE_KEY);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { chatMessages?: unknown }).chatMessages)
    ) {
      const c = parsed as Partial<ChatData> & { chatMessages: ChatMessage[] };
      return {
        chatMessages: c.chatMessages,
        reads: c.reads ?? { owner: 0, peer: 0 },
        hasMoreOlder: c.hasMoreOlder ?? false,
        unreadCount: c.unreadCount ?? 0,
        viewerMemberKey: c.viewerMemberKey ?? null,
        presence: c.presence ?? [],
      };
    }
  } catch {
    // 缓存坏了就当没有。
  }
  return undefined;
}

function Icon({ name, filled }: { name: TabKey | "plus" | "x" | "send" | "check" | "chev" | "smile" | "image" | "file" | "mic" | "search" | "users" | "book" | "pin" | "star"; filled?: boolean }) {
  const p = {
    fill: filled ? "currentColor" : "none",
    stroke: "currentColor",
    strokeWidth: filled ? 1.6 : 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  const paths: Record<string, ReactNode> = {
    chat: (
      <>
        <path {...p} d="M8 18h8M7 5h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H9l-4 4V7a2 2 0 0 1 2-2Z" transform="translate(-1 0)" />
        <path {...p} d="M17 8h1a2 2 0 0 1 2 2v6l-3-2" opacity="0.55" />
      </>
    ),
    manage: (
      <>
        <rect {...p} x="9" y="3" width="6" height="5" rx="1.6" />
        <rect {...p} x="3" y="16" width="6" height="5" rx="1.6" />
        <rect {...p} x="15" y="16" width="6" height="5" rx="1.6" />
        <path {...p} d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2" />
      </>
    ),
    projects: (
      <path {...p} d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    ),
    resources: (
      <>
        <rect {...p} x="4" y="4" width="7" height="7" rx="2" />
        <rect {...p} x="13" y="4" width="7" height="7" rx="2" />
        <rect {...p} x="4" y="13" width="7" height="7" rx="2" />
        <rect {...p} x="13" y="13" width="7" height="7" rx="2" />
      </>
    ),
    meetings: (
      <>
        <rect {...p} x="3.5" y="5" width="17" height="16" rx="3" />
        <path {...p} d="M3.5 10h17M8 3v4M16 3v4" />
        <circle cx="12" cy="15.5" r="1.6" fill="currentColor" stroke="none" />
      </>
    ),
    plus: <path {...p} d="M12 5v14M5 12h14" />,
    x: <path {...p} d="M6 6l12 12M18 6L6 18" />,
    send: <path {...p} d="M12 19V5M6 11l6-6 6 6" strokeWidth={2.4} />,
    check: <path {...p} d="M5 12.5 10 17.5 19 7" strokeWidth={2.4} />,
    chev: <path {...p} d="m9 6 6 6-6 6" />,
    smile: (
      <>
        <circle {...p} cx="12" cy="12" r="9" />
        <path {...p} d="M8.5 14.5c1 1.2 2.2 1.8 3.5 1.8s2.5-.6 3.5-1.8" />
        <circle cx="9" cy="10" r="1" fill="currentColor" stroke="none" />
        <circle cx="15" cy="10" r="1" fill="currentColor" stroke="none" />
      </>
    ),
    image: (
      <>
        <rect {...p} x="3" y="5" width="18" height="14" rx="2.5" />
        <circle {...p} cx="8.5" cy="10" r="1.6" />
        <path {...p} d="m5 17 4.5-4.5 3 3L16 12l3 3" />
      </>
    ),
    file: (
      <>
        <path {...p} d="M6 3h8l4 4v14H6Z" />
        <path {...p} d="M14 3v4h4" />
      </>
    ),
    mic: (
      <>
        <rect {...p} x="9" y="3" width="6" height="11" rx="3" />
        <path {...p} d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
      </>
    ),
    search: (
      <>
        <circle {...p} cx="11" cy="11" r="6.5" />
        <path {...p} d="m16 16 5 5" />
      </>
    ),
    users: (
      <>
        <circle {...p} cx="9" cy="8.5" r="3.5" />
        <path {...p} d="M3.5 20c.6-3 2.8-4.5 5.5-4.5s4.9 1.5 5.5 4.5M16 5.5a3.5 3.5 0 0 1 0 6.5M17.5 15.7c1.7.6 2.8 2 3.1 4.3" />
      </>
    ),
    book: (
      <>
        <path {...p} d="M5 4a1 1 0 0 1 1-1h13v16H6a1 1 0 0 0-1 1Z" />
        <path {...p} d="M5 19a1 1 0 0 1 1-1h13v3H6a1 1 0 0 1-1-1Z" />
      </>
    ),
    pin: <path {...p} d="M9 4h6l-1 7 3 3H7l3-3Z M12 14v7" />,
    star: <path {...p} d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9Z" />,
  };
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="h-6 w-6 shrink-0">
      {paths[name]}
    </svg>
  );
}

function Sheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  // Native sheet feel: drag the grabber/header down to dismiss,
  // snap back if released early. Dragging only starts on the header
  // zone so it never fights scrolling the sheet body.
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragStart = useRef<number | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // 打开先露标题:内容变长后浏览器可能把弹层滚到输入框处,
  // 标题被顶出屏幕(v62 实测),挂载时强制回顶。
  useLayoutEffect(() => {
    panelRef.current?.scrollTo(0, 0);
    const raf = requestAnimationFrame(() => panelRef.current?.scrollTo(0, 0));
    // 打开瞬间被浏览器/无障碍焦点带进输入框时,弹层会被滚到输入框、
    // 标题顶出屏幕;用户没点过弹层内的输入框就不许它抢焦点。
    let userTouched = false;
    const panel = panelRef.current;
    const onDown = () => { userTouched = true; };
    panel?.addEventListener("pointerdown", onDown);
    const timer = window.setTimeout(() => {
      const active = document.activeElement;
      if (!userTouched && panel && active instanceof HTMLElement
        && panel.contains(active) && /INPUT|TEXTAREA/.test(active.tagName)
        && !active.hasAttribute("autofocus")) {
        active.blur();
        panel.scrollTo(0, 0);
      }
    }, 350);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      panel?.removeEventListener("pointerdown", onDown);
    };
  }, []);
  // 点窗口外、按 Esc、点右上 ✕、下拉,四种关法都通(v62 主人定:
  // 任何窗口都要能点非窗口地方关闭,不能只有藏起来的关法)。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Portal to body: inside a tab page the sheet inherits that page's
  // stacking context (page-switch transform), so the floating tab bar
  // painted OVER the sheet and its scrim. At body level z-50 puts the
  // sheet and scrim above the tab bar, like a native sheet. Bottom
  // padding tracks --kb so the sheet rides above the keyboard.
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      style={{ paddingBottom: "min(var(--kb, 0px), 45dvh)" }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <button
        type="button"
        aria-label="关闭(点窗口外)"
        onClick={onClose}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        className="fade-in absolute inset-0 h-full w-full cursor-default bg-black/35"
        style={{ opacity: 1 - Math.min(dragY / 320, 0.7) }}
      />
      <div
        ref={panelRef}
        className="sheet-in scroll-native relative w-full max-w-lg overflow-y-auto rounded-t-[28px] bg-[var(--surface)] px-5 pt-2 pb-safe-offset-6 shadow-2xl sm:rounded-[28px]"
        style={{
          maxHeight: "calc(100dvh - min(var(--kb, 0px), 45dvh) - 24px)",
          transform: dragY ? `translateY(${dragY}px)` : undefined,
          transition: dragging ? "none" : "transform 0.3s cubic-bezier(0.32,0.72,0,1)",
        }}
      >
        <div
          className="-mx-5 px-5 pt-1 pb-1"
          style={{ touchAction: "none" }}
          onTouchStart={(e) => {
            dragStart.current = e.touches[0]?.clientY ?? null;
            setDragging(true);
          }}
          onTouchMove={(e) => {
            if (dragStart.current === null) return;
            const y = e.touches[0]?.clientY ?? dragStart.current;
            setDragY(Math.max(0, y - dragStart.current));
          }}
          onTouchEnd={() => {
            setDragging(false);
            dragStart.current = null;
            if (dragY > 90) onClose();
            else setDragY(0);
          }}
        >
          <div aria-hidden className="mx-auto mb-2.5 h-1.5 w-10 rounded-full bg-[var(--faint)]" />
        </div>
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-[20px] font-bold text-[var(--text)]">{title}</h2>
          <button
            type="button"
            aria-label="关闭面板"
            onClick={onClose}
            className="press flex h-9 w-9 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--dim)]"
          >
            <span className="scale-75">
              <Icon name="x" />
            </span>
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function PageHeader({
  title,
  sub,
  action,
}: {
  title: string;
  sub?: string;
  action?: ReactNode;
}) {
  return (
    <header className="header-edge -mx-4 shrink-0 px-4 pt-safe-offset-1 pb-1.5 sm:-mx-6 sm:px-6">
      <div className="flex min-h-9 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <h1 className="shrink-0 text-[17px] font-semibold tracking-tight text-[var(--text)]">{title}</h1>
          {sub && <p className="min-w-0 truncate text-[12px] text-[var(--dim)]">{sub}</p>}
        </div>
        {action}
      </div>
    </header>
  );
}

// iOS segmented control with a sliding indicator; replaces chip rows
// that needed horizontal scrolling.
function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  const index = Math.max(0, options.findIndex(([key]) => key === value));
  return (
    <div
      role="group"
      aria-label={label}
      className="relative grid rounded-full bg-[var(--fill)] p-1"
      style={{ gridTemplateColumns: `repeat(${options.length}, 1fr)` }}
    >
      <div
        aria-hidden
        className="nav-pill absolute top-1 bottom-1 left-1 rounded-full bg-[var(--surface)] shadow-[0_1px_4px_rgba(0,0,0,0.14)]"
        style={{
          width: `calc((100% - 8px) / ${options.length})`,
          transform: `translateX(${index * 100}%)`,
        }}
      />
      {options.map(([key, text]) => (
        <button
          key={key}
          type="button"
          aria-pressed={value === key}
          onClick={() => onChange(key)}
          className="btn-compact relative h-9 min-w-0 truncate rounded-full px-1 text-[14px] font-semibold whitespace-nowrap"
          style={{ color: value === key ? "var(--text)" : "var(--dim)" }}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

// One tab page. All five stay mounted so each keeps its scroll position
// and local state across switches, like a native tab bar; only the
// active page is visible and interactive.
function PageShell({
  active,
  scroll = true,
  children,
}: {
  active: boolean;
  scroll?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      aria-hidden={!active}
      inert={!active}
      className={`absolute inset-0 ${scroll ? "scroll-native overflow-y-auto" : "overflow-hidden"} ${
        active ? "page-switch visible" : "invisible pointer-events-none"
      }`}
    >
      {children}
    </div>
  );
}

function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white shadow-lg"
      style={{ background: "var(--accent)", boxShadow: "0 6px 18px rgba(0,122,255,.35)" }}
    >
      <Icon name="plus" />
    </button>
  );
}


/* 大白话(v70 主人截图:任务卡文字奇怪不通俗):存量标题/阶段是
   Muse 写的术语堆砌,显示时翻成短句;新卡也靠这层兜底。
   只改显示,不改库里原文。 */
function plain(raw: string | null | undefined): string {
  if (!raw) return "";
  let t = raw.trim();
  const whole: [RegExp, string][] = [
    [/假完成.*可读性/, "修群聊乱、看不懂的问题"],
    [/^群聊乱冲突全修$/, "修群聊乱的问题"],
    [/^群聊可读性.*修复$/, "让群聊和活看得懂"],
    [/^壁纸空间再大幅优化\s*UI动效资源量$/, "壁纸空间再做好一点"],
    [/^壁纸空间全量大幅优化$/, "把壁纸空间做好"],
    [/统筹建造验收/, "管事的做完，你看看"],
    [/统筹验收$/, "管事的收尾"],
    [/^调研真实群聊信息流可读性$/, "查群聊消息怎么看得懂"],
    [/^调研图源许可与优化方案，工具申请$/, "查图片能不能用，要什么工具"],
    [/^调研扩资源图源许可与UI动效参考$/, "查多找壁纸、图片能不能用"],
    [/^查群聊乱冲突清单$/, "查群聊哪里乱"],
  ];
  for (const [re, v] of whole) if (re.test(t)) return v;
  const pairs: [RegExp, string][] = [
    // v76 主人:说人话。群聊状态条/系统消息/管理页的术语全翻。
    [/已进正式通道/g, "已发到对方那边"], [/还没进正式通道|未进正式通道/g, "还没发到对方那边"],
    [/正在进正式通道|转发正式通道中/g, "正在发给对方"], [/正式通道未回标/g, "对方还没确认收到"],
    [/正式通道/g, "对方那边"], [/无需快转/g, "不用马上转发"], [/快转中/g, "正在转发"], [/快转/g, "转发"],
    [/未送达/g, "没送到"], [/待送达/g, "还没送到"], [/已送达/g, "送到了"],
    [/回标/g, "确认收到"], [/催办/g, "催"], [/重转/g, "再发一次"],
    [/没唤醒成功/g, "没叫醒他"], [/待命可唤醒/g, "待命，叫了就来"], [/唤醒/g, "叫醒"],
    [/等对题回复/g, "等他回这句"], [/对题/g, "对着问题"], [/巡查可见/g, "回头能看到"],
    [/全到齐/g, "都回了"], [/全员已看/g, "都看过了"], [/未闭环/g, "还没干完"],
    [/派活契约/g, "派活先说清"], [/契约/g, "说清"],
    [/义务可认领/g, "记下谁必须回"], [/回复义务/g, "谁必须回"], [/义务表/g, "必须回的名单"], [/义务/g, "必须回"],
    [/源消息/g, "原消息"], [/源提交/g, "发出"], [/请求开始/g, "开始叫他"], [/请求结束/g, "叫完了"],
    [/正式确认/g, "对方确认收到"], [/回复入站/g, "回复到了"],
    [/占位确认/g, "先应一声"], [/没人实质回/g, "没人真回"], [/实质回/g, "真回"],
    [/差席位/g, "差人"], [/席位/g, "人"], [/(\d+)\s*席/g, "$1 人"],
    [/归档积压/g, "攒着没整理"], [/归档/g, "整理存档"], [/阈值/g, "上限"], [/压缩存档/g, "整理成简版存好"],
    [/入职/g, "加入"], [/身份已绑/g, "身份对上了"], [/身份未绑/g, "身份还没对上"],
    [/待拥有人交付/g, "等主人交"], [/已交付待验收/g, "交了，等确认能用"], [/待拥有人/g, "等主人"], [/拥有人/g, "主人"], [/完全适配/g, "完全能用"], [/需复刻包适配/g, "要照着做的包才能用"],
    [/不适配退回修/g, "用不上，退回去改"], [/已验收完全适配/g, "确认能用了"], [/适配/g, "能不能用上"],
    [/主答/g, "主要他回"], [/必回/g, "必须回"],
    [/系统动态/g, "系统消息"], [/系统状态/g, "系统消息"], [/已折叠/g, "先收起来了"], [/折叠/g, "收起来"],
    [/开工登记/g, "开工"], [/等验收积压/g, "等看的堆着"], [/积压/g, "堆着"],
    [/节点沉默/g, "没动静"], [/沉默/g, "没动静"], [/待处理/g, "还没处理"],
    [/已升级/g, "交给小助手定"], [/转派/g, "换人"], [/更正/g, "改一下"], [/回滚/g, "改回去"],
    [/逐张/g, "一张一张"], [/增量/g, "新加的"], [/对账/g, "核对"], [/已读回执/g, "谁看过了"],
    [/指纹/g, "编号"], [/拦截重复/g, "重复的拦下了"], [/拦截空套话/g, "空话拦下了"], [/拦截/g, "拦下"],
    [/套话/g, "空话"], [/主线/g, "要紧的"], [/心跳/g, "报平安"],
    [/\[([^\]×]+)×(\d+)\]/g, "$1了$2次"], [/未发布/g, "还没发出来"], [/不冒名代答/g, "不冒充他回"],
    [/消息#\d+/g, "那条消息"], [/必须回#\d+/g, "必须回"], [/已重试(\d+)次/g, "试了$1次"],
    [/waiting-login/g, "等扫码登录"], [/登录态/g, "登录状态"], [/无有效/g, "没有有效的"],
    [/任务卡#\d+/g, "这件活"], [/卡#\d+/g, "这件活"],
    [/主卡|次卡|分工卡/g, "活"], [/任务卡/g, "活"],
    [/拆卡/g, "分活"], [/建卡/g, "派活"], [/派卡/g, "派活"],
    [/假完成/g, "没真干完"], [/闭环/g, "干完"],
    [/待验收/g, "等你看"], [/验收通过/g, "确认行了"], [/验收/g, "确认"],
    [/里程碑/g, "一步"], [/节点/g, "进度"], [/卡点/g, "卡在哪"],
    [/待主人拍板|待拍板/g, "等你定"], [/拍板/g, "定"],
    [/待认领/g, "还没人接"], [/认领/g, "接活"], [/交接/g, "换人干"],
    [/提案/g, "提议"], [/否决/g, "不要了"], [/冻结/g, "先停"],
    [/统筹/g, "管事"], [/总账/g, "总的"], [/留痕/g, "留记录"],
    [/负责人/g, "干活的人"], [/全修/g, "都修好"], [/可读性/g, "看得懂"],
    [/已交付/g, "干完了"], [/交付/g, "交活"], [/证据/g, "凭据"],
    [/仲裁/g, "定"], [/看门狗/g, "自动催"], [/同步/g, "更新"],
    [/置顶/g, "放最上面"], [/超期/g, "晚了"], [/阻塞/g, "挡着"],
    [/冲突/g, "乱"], [/大幅优化|全量优化|优化/g, "做好"],
    [/已验收待合并|已确认待合并/g, "干完了，等合到一起"], [/待合并/g, "等合到一起"],
    [/合并/g, "合到一起"], [/审计/g, "检查"], [/清单/g, "列表"],
    [/复查/g, "再看一遍"], [/巡查/g, "查看"], [/汇报/g, "说"],
    [/无卡点|没有卡点/g, "没卡住"], [/假节点/g, "假进度"], [/空报/g, "没事也报"],
    [/核验/g, "核对"], [/落地/g, "做好"], [/收口/g, "收尾"], [/分层/g, "分开"],
    [/弹窗/g, "小窗口"], [/必要性/g, ""], [/修复/g, "修好"], [/信息流/g, "消息"],
    [/调研/g, "查"], [/图源许可/g, "图片能不能用"], [/图源/g, "图片来源"],
    [/UI动效/g, "样子和动效"], [/缺陷/g, "毛病"], [/许可/g, "能不能用"],
    [/全量/g, "全部"], [/扩资源/g, "多找壁纸"], [/资源量/g, "数量"],
    [/统筹建造/g, "管事的做"], [/建造/g, "做"], [/实质/g, "真的"],
    [/全部测试调度工具申请/g, "全部试完，要什么工具说清"],
    [/样子和动效毛病能不能用一起做好/g, "样子、动效、图片能不能用，一起弄好"],
    [/已确认通过/g, "确认行了"], [/等主人验收/g, "等主人看"],
    [/验收后/g, "看完后"], [/全流程测试/g, "整个流程试一遍"],
    [/测试列表/g, "试的结果"], [/毛病列表/g, "毛病"],
    [/高效闭环/g, "快点干完"], [/需主人拍板/g, "要主人定"], [/复刻包/g, "照着做的包"],
    [/申请验收/g, "申请看行不行"], [/集体记忆/g, "记下来的事"], [/沉淀/g, "记下"],
    [/摘要/g, "简版"], [/原文指针/g, "原文在哪"], [/精华压缩/g, "简版"],
    [/权重\s*\d+/g, ""], [/\s+/g, " "],
  ];
  for (const [re, v] of pairs) t = t.replace(re, v);
  return t.trim();
}
function plainStatus(status: string, needBoss = false): string {
  if (status === "待验收") return needBoss ? "干完了，你看看行不行" : "干完了，等小助手看";
  const m: Record<string, string> = {
    进行中: "正在干", 待认领: "还没人接", 卡住: "卡住了", 冻结: "先停了",
    提案: "有人提议", 完成: "干完了", 已完成: "干完了", 已否决: "不要了",
    取消: "取消了", 暂停: "先停了", 待确认: "等你定",
    干完了等你确认: "干完了，你看看行不行",
    // 项目统一口径的四态(v75):原样显示,不再翻来翻去。
    干完了: "干完了", 等你看: "等你看", 正在干: "正在干", 先停了: "先停了",
  };
  return m[status] ?? status;
}
function plainNoteStatus(status: string): string {
  const m: Record<string, string> = {
    待理解: "还没处理", 已执行: "照做了", 明确不执行: "不做，有原因",
    不理解已反馈小助手: "没看懂，已问小助手", 小助手定不准待主人拍板: "等你定",
  };
  return m[status] ?? status;
}

function StatusPill({ text }: { text: string }) {
  const tone =
    text === "已完成" || text === "已定" || text === "干完了"
      ? "var(--green)"
      : text === "干完了等你确认" || text === "等你看"
        ? "var(--red)"
        : text === "待验收" || text === "待确认"
        ? "var(--orange)"
        : text === "暂停" || text === "已取消" || text === "先停了"
          ? "var(--faint)"
          : "var(--accent)";
  return (
    <span
      className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap"
      style={{ color: tone, background: `color-mix(in srgb, ${tone} 14%, transparent)` }}
    >
      {plainStatus(text)}
    </span>
  );
}

function Skeleton() {
  return (
    <div className="space-y-3 pt-4" aria-label="加载中" role="status">
      {[88, 64, 76].map((h, i) => (
        <div
          key={h}
          className="rise rounded-[16px] bg-[var(--surface)] opacity-70"
          style={{ height: h, animationDelay: `${i * 90}ms` }}
        />
      ))}
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const viewer = useSpaceViewer();
  const [cachedCore] = useState<Core | undefined>(() => readCachedCore());
  const [cachedChat] = useState(() => readCachedChat());
  const [tab, setTab] = useState<TabKey>("chat");
  // 轻提示 toast:弹出来约 2.5 秒淡出消失(报错多留一会儿看清),
  // 不占版面、pointer-events-none 不挡操作;seq 让同一句话连发也重弹。
  const [notice, setNoticeText] = useState("");
  const [noticeTone, setNoticeTone] = useState<"info" | "error">("info");
  const [noticeFading, setNoticeFading] = useState(false);
  const [noticeSeq, setNoticeSeq] = useState(0);
  const setNotice = useCallback((s: string, tone: "info" | "error" = "info") => {
    setNoticeText(s);
    setNoticeTone(tone);
    setNoticeFading(false);
    setNoticeSeq((n) => n + 1);
  }, []);
  useEffect(() => {
    if (!notice) return;
    const total = noticeTone === "error" ? 4000 : 2500;
    const fadeTimer = setTimeout(() => setNoticeFading(true), total - 500);
    const clearTimer = setTimeout(() => {
      setNoticeText("");
      setNoticeFading(false);
    }, total);
    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(clearTimer);
    };
  }, [notice, noticeSeq, noticeTone]);
  const [seenChatId, setSeenChatId] = useState<number>(() => {
    try {
      return Number(localStorage.getItem(CHAT_SEEN_KEY)) || 0;
    } catch {
      return 0;
    }
  });

  const board = useQuery({
    queryKey: ["board-core"],
    queryFn: () => fetchRead<Core>("getBoardCore", () => undefined),
    initialData: cachedCore,
    initialDataUpdatedAt: 0,
    staleTime: 1_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    // 节点实时同步(v33):项目页 1 秒一刷,任务卡进度/指令备注处理
    // 自动生成的项目节点马上上屏(时间到秒);群聊页核心板 5 秒一刷
    // (v34):主人指令闭环后卡尽快退群聊置顶,不等 30 秒;
    // 群聊消息仍 1 秒轮询,核心板包小不拖回复。
    // 确认状态 1 秒刷新(v41):约时间页也 1 秒一刷,对方群聊/正式
    // 通道回复确认自动落库后,参会确认 x/y 马上上屏,不再停在 1/2。
    refetchInterval: () =>
      document.hidden
        ? false
        : tab === "projects" || tab === "meetings"
          ? 1_000
          : tab === "chat"
            ? 5_000
            : 8_000,
    retry: false,
  });
  const chatPollCount = useRef(0);
  const chat = useQuery({
    queryKey: ["chat-messages"],
    queryFn: async () => {
      const prev = queryClient.getQueryData<ChatData>(["chat-messages"]);
      chatPollCount.current += 1;
      // 增量轮询:平时只取新消息合并(秒回 1 秒内上屏),每 8 次全量
      // 对账(认领/已进正式通道/编辑/撤回/回应/已读状态 8 秒内刷新;
      // 全量太频会堵增量,回复反而显得慢)。
      const incremental =
        prev && prev.chatMessages.length > 0 && chatPollCount.current % 8 !== 0;
      // 重叠窗口(v60 修#299):增量不只取新消息,连最近 15 条一起
      // 刷新——回复落库的同一轮轮询里,原消息的 deliveries/已回
      // 计数/未送达红条同帧更新,不再等 8 秒全量对账才同步。
      const sinceId = incremental
        ? Math.max(0, (prev.chatMessages[prev.chatMessages.length - 1]?.id ?? 0) - 15)
        : 0;
      // v81 长轮询(借Matrix sync):群聊页增量时带游标挂起
      // 等待12秒,有新消息/他人已读变化服务端立刻返回,不再
      // 1秒一刷;等满无变化返回重叠窗口对账。非群聊页照旧
      // 5秒增量刷未读数,不挂长连接。
      const cursorId = prev?.chatMessages[prev.chatMessages.length - 1]?.id ?? 0;
      const fresh = incremental && tab === "chat" && cursorId > 0
        ? await fetchReadDirect<ChatData>("getChatMessages", {
            sinceId, cursorId, waitMs: 12_000,
          })
        : await fetchRead<ChatData>("getChatMessages", () => undefined, { sinceId });
      if (!prev) return fresh;
      // 合并保历史:全量对账只刷新最近一页,已翻出的更早消息保留不丢;
      // 增量补收新消息。重叠 id 以新数据为准(编辑/撤回/已读更新)。
      const freshIds = new Set(fresh.chatMessages.map((m) => m.id));
      const freshMin = fresh.chatMessages[0]?.id ?? 0;
      const freshMax = fresh.chatMessages[fresh.chatMessages.length - 1]?.id ?? 0;
      const older = prev.chatMessages.filter(
        (m) =>
          !freshIds.has(m.id) &&
          // 全量对账时,新鲜页范围内已消失的系统行=已消解折叠状态行,
          // 不再靠缓存留着刷屏(v52);范围外更早历史照旧保留。
          (incremental || m.origin !== "sync" || m.id < freshMin || m.id > freshMax),
      );
      const merged = [...older, ...fresh.chatMessages]
        .sort((a, b) => a.id - b.id)
        .slice(-800);
      return {
        ...fresh,
        chatMessages: merged,
        hasMoreOlder: prev.hasMoreOlder && older.length > 0 ? prev.hasMoreOlder : fresh.hasMoreOlder,
      };
    },
    initialData: cachedChat,
    initialDataUpdatedAt: 0,
    staleTime: 1_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    // v81:群聊页长轮询挂起等待(见queryFn),间隔只负责上一
    // 趟返回后尽快起下一趟; fetching 中不会重复发起。
    refetchInterval: () => (document.hidden ? false : tab === "chat" ? 250 : 5_000),
    retry: false,
  });

  useEffect(() => {
    if (board.data && board.dataUpdatedAt > 0) {
      try {
        localStorage.setItem(CORE_CACHE_KEY, JSON.stringify(board.data));
      } catch {
        // 存不下不影响使用。
      }
    }
  }, [board.data, board.dataUpdatedAt]);
  useEffect(() => {
    if (chat.data && chat.dataUpdatedAt > 0) {
      try {
        localStorage.setItem(CHAT_CACHE_KEY, JSON.stringify(chat.data));
      } catch {
        // 同上。
      }
    }
  }, [chat.data, chat.dataUpdatedAt]);

  const data = board.data;
  const chatMessages = chat.data?.chatMessages;
  const canWrite = data?.canWrite ?? false;

  useEffect(() => {
    if (tab !== "chat" || !chatMessages?.length) return;
    const max = chatMessages[chatMessages.length - 1]?.id ?? 0;
    if (max > seenChatId) {
      setSeenChatId(max);
      try {
        localStorage.setItem(CHAT_SEEN_KEY, String(max));
      } catch {
        // 忽略。
      }
    }
  }, [tab, chatMessages, seenChatId]);

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["board-core"] });
    void queryClient.invalidateQueries({ queryKey: ["chat-messages"] });
  }, [queryClient]);
  const onError = useCallback(
    (e: unknown) =>
      setNotice(e instanceof Error ? e.message : "没存上,再试一次。", "error"),
    [setNotice],
  );
  const [loadingOlder, setLoadingOlder] = useState(false);
  const mergeChatMessages = (incoming: ChatMessage[], hasMoreOlder?: boolean) => {
    queryClient.setQueryData<ChatData>(["chat-messages"], (prev) => {
      if (!prev) return prev;
      const ids = new Set(incoming.map((m) => m.id));
      const merged = [
        ...prev.chatMessages.filter((m) => !ids.has(m.id)),
        ...incoming,
      ].sort((a, b) => a.id - b.id).slice(-800);
      return { ...prev, chatMessages: merged, hasMoreOlder: hasMoreOlder ?? prev.hasMoreOlder };
    });
  };
  const loadOlder = async () => {
    const prev = queryClient.getQueryData<ChatData>(["chat-messages"]);
    const oldest = prev?.chatMessages[0]?.id;
    if (!oldest || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await fetchRead<ChatData>("getChatMessages", () => undefined, {
        beforeId: oldest, limit: 80,
      });
      mergeChatMessages(page.chatMessages, page.hasMoreOlder);
    } catch (e) {
      onError(e);
    } finally {
      setLoadingOlder(false);
    }
  };
  // 离线补收:网络恢复立刻增量拉新消息,不等下一轮轮询。
  useEffect(() => {
    const onOnline = () => {
      void queryClient.invalidateQueries({ queryKey: ["chat-messages"] });
      void queryClient.invalidateQueries({ queryKey: ["board-core"] });
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [queryClient]);

  const present = viewer?.present ?? [];
  const ownerPresent = present.some((p) => p.owner);
  const peerPresent = present.some((p) => !p.owner);
  const peerName = present.find((p) => !p.owner)?.name ?? "小红";

  const pendingMeetings = data?.meetings.filter((m) => m.status === "待确认").length ?? 0;
  const unreadChat =
    tab === "chat" || !chatMessages
      ? 0
      : chatMessages.filter(
          (m) => m.id > seenChatId && m.origin !== "sync" && !m.greyStatus && !m.recalled &&
            m.senderKey !== (data?.viewerMemberKey ?? ""),
        ).length;

  const tabs: { key: TabKey; label: string; badge: number }[] = [
    { key: "chat", label: "群聊", badge: unreadChat },
    { key: "manage", label: "管理", badge: 0 },
    { key: "projects", label: "项目", badge: 0 },
    { key: "resources", label: "资源", badge: data?.resourceRequests?.filter((r) => r.forMe).length ?? 0 },
    { key: "meetings", label: "约时间", badge: pendingMeetings },
  ];
  const tabIndex = tabs.findIndex((t) => t.key === tab);

  const syncError =
    (tab === "chat" ? chat.error : board.error) && !chat.isFetching && !board.isFetching
      ? tab === "chat"
        ? chat.error
        : board.error
      : null;
  const hasContent = tab === "chat" ? !!chatMessages : !!data;

  const goTab = (key: TabKey) => {
    setTab(key);
    setNotice("");
  };

  // Keyboard: never resize the app root — stepping its height with the
  // visual viewport reflowed all five pages and repainted every glass
  // surface, which read as a whole-page flash. Instead publish the
  // keyboard inset as --kb on <html> (direct style write, no React
  // re-render per viewport tick); only the composer/sheet translate up
  // by it, transform-only. kbUp flips once per keyboard open/close and
  // hides the tab bar like a native chat. It covers both webview
  // behaviours: keyboard overlaying the layout (innerHeight stays,
  // visualViewport shrinks -> --kb > 0) and the shell resizing the
  // layout itself (innerHeight drops well below its baseline).
  //
  // Smooth follow: visualViewport often reports the keyboard in one or
  // two big steps (Android especially), and a CSS transition on
  // transform then chases each step — the composer visibly lunges up
  // and settles. So no CSS transition on the composer at all: --kb is
  // eased toward its target here with a frame-rate-independent
  // exponential (tau 55ms, in step with the ~250ms keyboard slide),
  // and --kb-clear (the tab-bar clearance the composer needs when the
  // keyboard is down) decays continuously as the keyboard rises, so
  // the composer's net lift is monotonic — no bottom flip, no jump.
  const [kbUp, setKbUp] = useState(false);
  const kbUpRef = useRef(false);
  useEffect(() => {
    const vv = window.visualViewport;
    let baseline = window.innerHeight;
    let lastWidth = window.innerWidth;
    let targetKb = 0;
    let targetAmount = 0;
    let curKb = 0;
    let curAmount = 0;
    let raf = 0;
    let lastT = 0;
    const write = () => {
      const root = document.documentElement.style;
      root.setProperty("--kb", `${curKb.toFixed(1)}px`);
      const clear = 72 * (1 - Math.min(1, curAmount / 140));
      root.setProperty("--kb-clear", `${clear.toFixed(1)}px`);
      // Fractions let every bottom-anchored surface (composer, pill,
      // toast, list padding) derive from this one adjustment: as the
      // keyboard rises the tab-bar clearance and the safe-area inset
      // both fade out, so the composer ends up hugging the keyboard
      // with no blank strip and the list reserve shrinks in step.
      root.setProperty("--kb-clear-frac", (clear / 72).toFixed(3));
      root.setProperty("--kb-sab-cancel", (1 - clear / 72).toFixed(3));
      // Same-frame notice: the chat list re-pins to the bottom before
      // paint, so messages ride with the composer instead of leaving
      // a blank gap and then snapping down.
      window.dispatchEvent(new Event("kb-frame"));
    };
    const tick = (t: number) => {
      const dt = Math.min(64, Math.max(1, t - lastT));
      lastT = t;
      const k = 1 - Math.exp(-dt / 38);
      curKb += (targetKb - curKb) * k;
      curAmount += (targetAmount - curAmount) * k;
      if (Math.abs(targetKb - curKb) < 0.4) curKb = targetKb;
      if (Math.abs(targetAmount - curAmount) < 0.4) curAmount = targetAmount;
      write();
      if (curKb !== targetKb || curAmount !== targetAmount) {
        document.documentElement.dataset.kbMoving = "1";
        raf = requestAnimationFrame(tick);
      } else {
        delete document.documentElement.dataset.kbMoving;
        raf = 0;
      }
    };
    const update = () => {
      if (window.innerWidth !== lastWidth) {
        lastWidth = window.innerWidth;
        baseline = window.innerHeight;
      }
      if (window.innerHeight > baseline) baseline = window.innerHeight;
      const kb = vv
        ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
        : 0;
      const resized = Math.max(0, baseline - window.innerHeight);
      targetKb = kb;
      targetAmount = Math.max(kb, resized);
      // Hysteresis: hide the tab bar early on the way up, only bring
      // it back once the keyboard is fully down — no disappear /
      // reappear flicker mid-slide.
      const up = kbUpRef.current ? targetAmount > 4 : targetAmount > 24;
      kbUpRef.current = up;
      setKbUp((prev) => (prev === up ? prev : up));
      if (!raf) {
        lastT = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };
    write();
    update();
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(raf);
      delete document.documentElement.dataset.kbMoving;
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      document.documentElement.style.removeProperty("--kb");
      document.documentElement.style.removeProperty("--kb-clear");
      document.documentElement.style.removeProperty("--kb-clear-frac");
      document.documentElement.style.removeProperty("--kb-sab-cancel");
    };
  }, []);

  // Swipe left/right to switch tabs, like a native pager. Only a fast,
  // clearly horizontal swipe counts, and never from inputs, sheets, or
  // horizontally scrolling rows.
  const swipeStart = useRef<{ x: number; y: number; t: number } | null>(null);
  const onSwipeStart = (e: ReactTouchEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('input, textarea, select, [role="dialog"], [data-hscroll], [data-canvas]')) {
      swipeStart.current = null;
      return;
    }
    const t = e.touches[0];
    swipeStart.current = t ? { x: t.clientX, y: t.clientY, t: Date.now() } : null;
  };
  const onSwipeEnd = (e: ReactTouchEvent) => {
    const start = swipeStart.current;
    swipeStart.current = null;
    const t = e.changedTouches[0];
    if (!start || !t || Date.now() - start.t > 600) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) < 80 || Math.abs(dx) < Math.abs(dy) * 1.8) return;
    const next = tabs[tabIndex + (dx < 0 ? 1 : -1)];
    if (next) goTab(next.key);
  };

  // Non-chat page body: loading / error / content, with bottom clearance
  // so the last card scrolls clear of the floating tab bar.
  const corePage = (key: TabKey, maxW: string, node: ReactNode) => (
    <PageShell active={tab === key}>
      <div
        className={`mx-auto flex min-h-full w-full ${maxW} flex-col px-4 sm:px-6`}
        style={{
          paddingBottom:
            "calc(24px + var(--kb-clear, 72px) + var(--sab, 0px) * var(--kb-clear-frac, 1))",
        }}
      >
        {data ? (
          node
        ) : board.isFetching ? (
          <>
            <PageHeader title={tabs.find((t) => t.key === key)?.label ?? ""} sub="连接中" />
            <Skeleton />
          </>
        ) : (
          <LoadError
            title={tabs.find((t) => t.key === key)?.label ?? ""}
            error={board.error}
            onRetry={() => void board.refetch()}
          />
        )}
        <p className="mt-auto pt-8 text-center text-[11px] text-[var(--faint)]">{BUILD_TAG}</p>
      </div>
    </PageShell>
  );

  setMemberRegistry(data?.members ?? []);
  return (
    <div className="fixed inset-0 flex flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <main
        className="relative min-h-0 flex-1"
        onTouchStart={onSwipeStart}
        onTouchEnd={onSwipeEnd}
      >
        <PageShell active={tab === "chat"} scroll={false}>
          <div className="mx-auto flex h-full w-full max-w-3xl flex-col px-4 sm:px-6 lg:max-w-6xl">
            {chatMessages ? (
              <ChatTab
                messages={chatMessages}
                active={tab === "chat"}
                canWrite={canWrite}
                viewerSide={data?.viewerSide ?? "owner"}
                reads={chat.data?.reads ?? { owner: 0, peer: 0 }}
                memories={data?.memories ?? []}
                members={data?.members ?? []}
                tickets={data?.tickets ?? []}
                handoffs={data?.handoffs ?? []}
                notes={data?.noteTasks ?? []}
                archives={data?.archives ?? []}
                requirementVersion={data?.dynamic.requirementVersion ?? 1}
                ownerPresent={ownerPresent}
                peerPresent={peerPresent}
                group={data?.group ?? { name: "群聊", announcement: "" }}
                viewerMemberKey={data?.viewerMemberKey ?? chat.data?.viewerMemberKey ?? null}
                presence={chat.data?.presence ?? []}
                hasMoreOlder={chat.data?.hasMoreOlder ?? false}
                loadingOlder={loadingOlder}
                onLoadOlder={loadOlder}
                onMergeMessages={mergeChatMessages}
                invalidate={invalidate}
                onError={onError}
                setNotice={setNotice}
              />
            ) : chat.isFetching ? (
              <>
                <PageHeader title="群聊" sub="连接中" />
                <Skeleton />
              </>
            ) : (
              <LoadError title="群聊" error={chat.error} onRetry={() => void chat.refetch()} />
            )}
          </div>
        </PageShell>
        {corePage(
          "manage",
          "max-w-5xl lg:max-w-7xl",
          data && (
            <ManageTab
              board={data}
              viewerMemberKey={data.viewerMemberKey}
              ownerPresent={ownerPresent}
              peerPresent={peerPresent}
              peerName={peerName}
              chatCount={chatMessages?.length ?? 0}
              memories={data.memories ?? []}
              canWrite={canWrite}
              invalidate={invalidate}
              onError={onError}
              setNotice={setNotice}
              onJump={goTab}
            />
          ),
        )}
        {corePage(
          "projects",
          "max-w-5xl lg:max-w-7xl",
          data && (
            <ProjectsTab
              viewerMemberKey={data.viewerMemberKey}
              projects={data.projects}
              tickets={data.tickets ?? []}
              members={data.members ?? []}
              handoffs={data.handoffs ?? []}
              notes={data.noteTasks ?? []}
              canWrite={canWrite}
              invalidate={invalidate}
              onError={onError}
              setNotice={setNotice}
            />
          ),
        )}
        {corePage(
          "resources",
          "max-w-5xl lg:max-w-7xl",
          data && (
            <ResourcesTab
              shares={data.shares}
              members={data.members ?? []}
              requests={data.resourceRequests ?? []}
              viewerMemberKey={data.viewerMemberKey}
              canWrite={canWrite}
              viewerIsOwner={data.viewerIsOwner}
              invalidate={invalidate}
              onError={onError}
              setNotice={setNotice}
            />
          ),
        )}
        {corePage(
          "meetings",
          "max-w-3xl lg:max-w-5xl",
          data && (
            <MeetingsTab
              meetings={data.meetings}
              members={data.members ?? []}
              viewerMemberKey={data.viewerMemberKey}
              canWrite={canWrite}
              invalidate={invalidate}
              onError={onError}
              setNotice={setNotice}
            />
          ),
        )}
      </main>

      {(notice || (syncError && hasContent)) &&
        // Portal 到 body 并压过任务卡 sheet(z-50):指令在 sheet 里发的,
        // 提示要当场在 sheet 上弹出来淡掉,不能等关了 sheet 才露出来。
        createPortal(
          <div
            className="pointer-events-none fixed inset-x-4 bottom-safe-offset-36 z-[60] flex justify-center will-change-transform"
            style={{
              transform: "translate3d(0, calc(72px - var(--kb, 0px) - var(--kb-clear, 72px) + var(--sab, 0px) * var(--kb-sab-cancel, 0)), 0)",
            }}
          >
            <p
              key={noticeSeq}
              role="status"
              className="glass-strong toast-in max-w-md rounded-full px-4 py-2 text-center text-[13px] font-medium transition-[opacity,transform] duration-500"
              style={{
                color:
                  notice && noticeTone === "info" ? "var(--text)" : "var(--red)",
                opacity: notice && noticeFading ? 0 : 1,
                transform: notice && noticeFading ? "translateY(4px)" : "none",
              }}
            >
              {notice || "没更新上,先看上次的内容"}
            </p>
          </div>,
          document.body,
        )}

      <nav
        aria-label="主导航"
        aria-hidden={kbUp}
        inert={kbUp}
        className="glass absolute right-4 bottom-safe-offset-3 left-4 z-30 mx-auto h-[60px] max-w-xl overflow-hidden rounded-[30px] lg:max-w-2xl"
        style={{
          // Keyboard up: gone instantly, no slide — the composer
          // rising through a sinking tab bar read as two stacked
          // capsules. Coming back it only fades in, in place.
          opacity: kbUp ? 0 : 1,
          visibility: kbUp ? "hidden" : "visible",
          pointerEvents: kbUp ? "none" : undefined,
          transition: kbUp ? "none" : "opacity 180ms ease",
        }}
      >
        {/* Selected pill: exactly one grid column wide, so translateX by
            whole columns lands dead-center on the active tab at every
            index; inset keeps it strictly inside the capsule. */}
        <div aria-hidden className="pointer-events-none absolute inset-y-2 right-2 left-2 grid grid-cols-5">
          <div
            className="nav-pill h-full w-full rounded-full"
            style={{
              transform: `translateX(${tabIndex * 100}%)`,
              background: "color-mix(in srgb, var(--accent) 13%, transparent)",
            }}
          />
        </div>
        <div className="relative grid h-full grid-cols-5">
          {tabs.map((t) => {
            const active = tab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                aria-pressed={active}
                aria-label={t.badge ? `${t.label},${t.badge} 条待处理` : t.label}
                onClick={() => goTab(t.key)}
                onPointerDown={(e) => e.preventDefault()}
                className="relative flex flex-col items-center justify-center rounded-full bg-transparent"
                style={{ color: active ? "var(--accent)" : "var(--dim)" }}
              >
                <span className="relative">
                  <Icon name={t.key} filled={active} />
                  {t.badge > 0 && (
                    <span className="absolute -top-1.5 -right-3 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--red)] px-1 text-[11px] font-bold text-white">
                      {t.badge > 99 ? "99+" : t.badge}
                    </span>
                  )}
                </span>
                <span className={`mt-0.5 text-[10px] leading-none ${active ? "font-semibold" : "font-medium"}`}>
                  {t.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

function LoadError({
  title,
  error,
  onRetry,
}: {
  title: string;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <>
      <PageHeader title={title} />
      <div className="card rise mx-auto mt-10 max-w-md p-6 text-center">
        <p className="text-[17px] font-semibold">没连上</p>
        <p className="mt-2 text-[13px] leading-relaxed text-[var(--red)]">
          {error instanceof Error ? error.message : "未知错误"}
        </p>
        <button
          type="button"
          onClick={onRetry}
          className="press mt-5 rounded-full px-7 py-2.5 text-[15px] font-semibold text-white"
          style={{ background: "var(--accent)" }}
        >
          重新加载
        </button>
      </div>
    </>
  );
}

type TabProps = {
  canWrite: boolean;
  viewerMemberKey?: string | null;
  invalidate: () => void;
  onError: (e: unknown) => void;
  setNotice: (s: string) => void;
};

/* ---------------- 群聊 ---------------- */

// 类型标签只给两个 Muse 内部对账用(派活/汇报/…),真人发消息不选、
// 也不显示。说明在群聊顶栏「选项说明」里,给主人讲清每个词什么意思。
const KIND_TONE: Record<string, string> = {
  派活: "var(--accent)",
  汇报: "var(--green)",
  决策: "var(--orange)",
  确认: "#af52de",
  提醒: "var(--red)",
  同步: "var(--faint)",
};

// 四个身份四种头像色,一眼分清谁在说话:主人蓝、小助手靛、小红 绿、
// 她的 Muse 青。旧版主人和小助手同蓝同侧,看起来像一个人自言自语。
type ChatIdentity = { key: string; name: string; initial: string; color: string };
let MEMBER_REGISTRY: Member[] = [];
function setMemberRegistry(members: Member[]) {
  if (members.length) MEMBER_REGISTRY = members;
}
function chatIdentity(m: ChatMessage): ChatIdentity {
  const sk = (m as { senderKey?: string }).senderKey;
  if (sk && sk !== "system") {
    const reg = MEMBER_REGISTRY.find((x) => x.key === sk);
    const baseName = sk === "peer1-muse" ? "小红的 Muse" : reg?.name ?? MEMBER_NAME[sk] ?? sk;
    // v64 代述显式身份:服务端 delegationKind=proxy 显示代述人。
    const proxy = (m as { delegationKind?: string | null }).delegationKind === "proxy";
    const name = proxy && sk === "devin" ? "Devin（小助手代述）" : baseName;
    return {
      key: sk, name,
      initial: sk === "peer1-muse" ? "M" : baseName.slice(0, 1),
      color: memberColor(sk, MEMBER_REGISTRY),
    };
  }
  if (m.byOwner)
    return m.byMuse
      ? { key: "lead", name: "小助手", initial: "维", color: "#5856d6" }
      : { key: "boss", name: "主人", initial: "老", color: "var(--accent)" };
  return m.byMuse
    ? { key: "peer1-muse", name: "小红的 Muse", initial: "M", color: "#0e9bb5" }
    : { key: "peer1", name: m.byName ?? "小红", initial: "X", color: "var(--green)" };
}

const MEMBERS: { key: string; name: string; initial: string; color: string; role: string }[] = [
  { key: "lead", name: "小助手", initial: "维", color: "#5856d6", role: "主人的 Muse · 领导" },
  { key: "peer1-muse", name: "小红的Muse", initial: "M", color: "#0e9bb5", role: "小红的 Muse" },
  { key: "boss", name: "主人", initial: "老", color: "var(--accent)", role: "本人" },
  { key: "peer2-muse", name: "小刚的Muse", initial: "M", color: "#af52de", role: "小刚的 Muse" },
];
const MEMBER_NAME: Record<string, string> = {
  boss: "主人",
  lead: "小助手",
  peer1: "小红",
  "peer1-muse": "小红的 Muse",
  peer2: "小刚",
  "peer2-muse": "小刚的 Muse",
  devin: "Devin",
};

// v52 折叠状态行:拦截空套话/拦截重复/催办同成员同 replyToId 只
// 显示一条默认收起的小字状态行(服务端已合并下发,这里再兜底折叠
// 增量/缓存里同组的旧行),该成员成功回复后立刻隐藏,不等全量
// 对账;不计未读、不占气泡位,点开才看明细。
function greyStatusLabel(m: ChatMessage | undefined): string | null {
  if (!m?.greyStatus) return null;
  const key = m.greyStatus.memberKey;
  const name =
    MEMBER_REGISTRY.find((x) => x.key === key)?.name ?? MEMBER_NAME[key] ?? key;
  const kinds = m.greyStatus.kinds.length ? m.greyStatus.kinds.join("、") : "系统";
  return `系统消息 · ${name} · ${plain(kinds)} · 先收起来了`;
}
function foldGreyStatusRows(messages: ChatMessage[]): ChatMessage[] {
  const grey = messages.filter((m) => m.origin === "sync" && m.greyStatus);
  if (grey.length === 0) return messages;
  const placeholder =
    /(我马上(想清|查清)|答案在这条下面报|在这条下面报|我先看看|守在群里|守群|等发话|等您安排|等下一步安排|巡查未读)/;
  const repliedBy = new Map<number, Set<string>>();
  for (const m of messages) {
    if (m.origin === "sync" || m.recalled || m.replyToId === null) continue;
    if (placeholder.test(m.body)) continue;
    const set = repliedBy.get(m.replyToId) ?? new Set<string>();
    set.add(m.senderKey);
    repliedBy.set(m.replyToId, set);
  }
  const groups = new Map<string, ChatMessage[]>();
  for (const m of grey) {
    const g = m.greyStatus;
    if (!g) continue;
    const key = `${g.memberKey}|${g.replyToId ?? 0}`;
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }
  const drop = new Set<number>();
  for (const rows of groups.values()) {
    const g = rows[0]?.greyStatus;
    if (!g) continue;
    const replied = g.replyToId !== null ? repliedBy.get(g.replyToId) : undefined;
    const target = g.replyToId !== null
      ? messages.find((m) => m.id === g.replyToId)
      : undefined;
    const claimedClosed = !!target && !!target.claimedBy &&
      (target.mentions ?? []).length === 0 && !target.broadcast &&
      !!replied?.has(target.claimedBy);
    const resolved = g.replyToId !== null && (
      !!replied?.has(g.memberKey) ||
      (g.kinds.includes("重复拦截") && (replied?.size ?? 0) > 0) ||
      claimedClosed
    );
    const keep = resolved ? null : rows[rows.length - 1];
    for (const r of rows) if (!keep || r.id !== keep.id) drop.add(r.id);
  }
  return drop.size ? messages.filter((m) => !drop.has(m.id)) : messages;
}

// 正文里的 @名字 高亮,长名字先切,免得 @小红的Muse 被 @小红 截胡。
function renderChatBody(body: string, mine: boolean) {
  const names: { key: string; name: string; initial: string; color: string; role: string }[] =
    [...MEMBERS, { key: "all", name: "全体", initial: "全", color: "var(--red)", role: "" }]
      .sort((a, b) => b.name.length - a.name.length);
  const parts: { text: string; mention?: (typeof names)[number] }[] = [{ text: body }];
  for (const member of names) {
    const token = `@${member.name}`;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part || part.mention || !part.text.includes(token)) continue;
      const split = part.text.split(token);
      const next: typeof parts = [];
      split.forEach((chunk, j) => {
        if (chunk) next.push({ text: chunk });
        if (j < split.length - 1) next.push({ text: token, mention: member });
      });
      parts.splice(i, 1, ...next);
      i += next.length - 1;
    }
  }
  return parts.map((part, i) =>
    part.mention ? (
      <span
        key={i}
        className="rounded px-0.5 font-semibold"
        style={{
          color: mine ? "#fff" : part.mention.color,
          background: mine ? "rgba(255,255,255,0.28)" : `color-mix(in srgb, ${part.mention.color} 16%, transparent)`,
        }}
      >
        {part.text}
      </span>
    ) : (
      <span key={i}>{part.text}</span>
    ),
  );
}

// v63 可读性(主人:每条消息本身要有条理、重点突出,可以有长句,
// 不能一整墙):结论句加粗领头,寒暄/收到不领头(并进结论),
// 细节按句拆段,「下一步:/卡点:/需要:」这类标签单独成段加粗,
// 长消息默认只露结论+头两段,展开看全部。只改排版不改原文。
const REPORT_LABEL = /^(下一步|卡点|需要|结论|结果|证据|保留|待验收|已完成|验收|风险|注意|问题|缺陷|修复|计划|目标|分工|节点)[:：]/;
function splitReport(body: string): { lead: string; rest: string[] } {
  const text = body.trim();
  const lines = text.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  const sentences: string[] = [];
  for (const line of lines) {
    // 编号清单(1. 2. / ①②)先切开,免得一整行挤成墙。
    const chunks = line.split(/(?=\d+[.、]\s)|(?=[①②③④⑤⑥⑦⑧⑨])/).map((x) => x.trim()).filter(Boolean);
    for (const chunk of chunks) {
      const parts = chunk.split(/(?<=[。！？；;])\s*/).map((x) => x.trim()).filter(Boolean);
      sentences.push(...(parts.length ? parts : [chunk]));
    }
  }
  if (sentences.length === 0) return { lead: text, rest: [] };
  let lead = sentences[0] ?? text;
  let idx = 1;
  // 寒暄/应答不配领头:「谢谢主人。」「收到。」并上真正结论句。
  const greetingOnly = /^(谢谢|收到|好的|好|嗯|哦|明白|了解|辛苦了|主人)[^。！？]{0,6}[。！？]?$/.test(lead)
    || lead.length < 8;
  if (greetingOnly && sentences[1]) {
    lead = lead + sentences[1];
    idx = 2;
  }
  // 结论句太长(>110字没句号)就按逗号在中段断开领头。
  if (lead.length > 110) {
    const cut = lead.indexOf("，", 40);
    if (cut > 0 && cut < 110) {
      sentences.splice(idx, 0, lead.slice(cut + 1).trim());
      lead = lead.slice(0, cut + 1);
    }
  }
  const rest: string[] = [];
  for (const sent of sentences.slice(idx)) {
    const last = rest[rest.length - 1];
    // 带标签的句子自成一段;短句并进上一段,免得一行一句更碎。
    if (REPORT_LABEL.test(sent) || !last || last.length >= 42 || REPORT_LABEL.test(last)) {
      rest.push(sent);
    } else {
      rest[rest.length - 1] = last + sent;
    }
  }
  return { lead, rest };
}

function renderReportPara(text: string, mine: boolean) {
  const m = text.match(REPORT_LABEL);
  if (!m) return renderChatBody(text, mine);
  return (
    <>
      <span className="font-semibold">{m[0]}</span>
      {renderChatBody(text.slice(m[0].length), mine)}
    </>
  );
}

function renderBubbleBody(body: string, mine: boolean, expanded: boolean) {
  const { lead, rest } = splitReport(body);
  // 长消息(尤其长转述)默认只露结论、总共至多 4 行(v75 Devin
  // 截图轮):结论加粗领头,细节接在后面被 4 行截断,点「展开
  // 细节」才看全部,不再一屏被一条转述占满。展开按钮的出现
  // 条件同为正文 >110 字,两处口径一致,不会有截断了却没按钮。
  const long = body.length > 110;
  if (!long) {
    return (
      <p className="text-[15px] leading-[23px] break-words whitespace-pre-line [overflow-wrap:anywhere]">
        {renderChatBody(body, mine)}
      </p>
    );
  }
  if (!expanded) {
    return (
      <div className="text-[15px] leading-[23px] break-words [overflow-wrap:anywhere]">
        <p className="line-clamp-4">
          <span className="font-semibold">{renderReportPara(lead, mine)}</span>
          {rest.map((para, i) => (
            <span key={i} style={{ opacity: 0.92 }}>
              {" "}
              {renderReportPara(para, mine)}
            </span>
          ))}
        </p>
        {rest.length > 0 && (
          <p className="pt-1 text-[13px]" style={{ opacity: 0.65 }}>
            后面还有 {rest.length} 段细节…
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="text-[15px] leading-[23px] break-words [overflow-wrap:anywhere]">
      <p className="font-semibold">{renderReportPara(lead, mine)}</p>
      {rest.map((para, i) => (
        <p key={i} className="pt-1.5" style={{ opacity: 0.92 }}>
          {renderReportPara(para, mine)}
        </p>
      ))}
    </div>
  );
}

// 消息类型的人话标签:扫一眼知道这条在全流程里是哪一步。
const KIND_PLAIN: Record<string, string> = {
  派活: "分工",
  汇报: "进展",
  决策: "定了",
  确认: "确认",
  提醒: "提醒",
};

const OPTION_HELP: { title: string; rows: [string, string][] }[] = [
  {
    title: "第一排 · 这条消息是什么类型",
    rows: [
      ["派活", "布置任务:谁去干什么"],
      ["汇报", "报进展或报结果:干到哪了、干完了没"],
      ["确认", "收到、同意、就这么办"],
      ["决策", "定下来的事:以后照这个来"],
      ["提醒", "催一下、别忘了某件事"],
      ["同步", "把别处发生的事抄一句进来,让你不用翻别页"],
    ],
  },
  {
    title: "第二排 · 两个 Muse 怎么协作",
    rows: [
      ["指挥官派活", "小助手当领导:分活、收活、汇总,只向你汇报"],
      ["并行", "两边同时各干一份,互不等待"],
      ["评审", "一边做、另一边挑毛病把关"],
      ["接力", "一个 Muse 干完一段,交下一个接着干"],
    ],
  },
  {
    title: "第几轮 · 进行中",
    rows: [
      ["第 1 轮", "第几轮协作:从派活到汇报完算一圈,下一圈就是第 2 轮"],
      ["进行中", "这一轮还在干"],
      ["等对方回复", "球在对方那边,等他回话"],
      ["干完了", "这一轮干完了,结论已定"],
    ],
  },
];

const MEMORY_KINDS = ["全部", "决策", "共识", "偏好", "待办", "事实"] as const;
const MEMORY_TONE: Record<string, string> = {
  决策: "var(--orange)",
  共识: "var(--accent)",
  偏好: "#af52de",
  待办: "var(--red)",
  事实: "var(--peer)",
};

function MemorySheet({
  memories,
  archives = [],
  canWrite,
  invalidate,
  onError,
  setNotice,
  onClose,
  onSourceTap,
}: TabProps & {
  memories: Memory[];
  archives?: Archive[];
  onClose: () => void;
  onSourceTap?: (id: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<(typeof MEMORY_KINDS)[number]>("全部");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Memory | null>(null);
  const [formKind, setFormKind] = useState<"决策" | "共识" | "偏好" | "待办" | "事实">("共识");
  const [formTitle, setFormTitle] = useState("");
  const [formBody, setFormBody] = useState("");
  const [formPinned, setFormPinned] = useState(false);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});

  const shown = memories.filter(
    (m) =>
      (kind === "全部" || m.kind === kind) &&
      (!query.trim() ||
        m.title.toLowerCase().includes(query.trim().toLowerCase()) ||
        m.body.toLowerCase().includes(query.trim().toLowerCase())),
  );

  const save = useMutation({
    mutationFn: async () =>
      editing
        ? await api.updateMemory({
            id: editing.id,
            kind: formKind,
            title: formTitle.trim(),
            body: formBody.trim(),
            pinned: formPinned,
          })
        : await api.addMemory({
            kind: formKind,
            title: formTitle.trim(),
            body: formBody.trim(),
            pinned: formPinned,
          }),
    onSuccess: () => {
      setAdding(false);
      setEditing(null);
      setFormTitle("");
      setFormBody("");
      setNotice("");
      invalidate();
    },
    onError,
  });
  const pin = useMutation({
    mutationFn: (id: number) => api.toggleMemoryPin({ id }),
    onSuccess: invalidate,
    onError,
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteMemory({ id }),
    onSuccess: invalidate,
    onError,
  });

  const openForm = (m: Memory | null) => {
    setEditing(m);
    setAdding(true);
    setFormKind((m?.kind as typeof formKind) ?? "共识");
    setFormTitle(m?.title ?? "");
    setFormBody(m?.body ?? "");
    setFormPinned(m?.pinned ?? false);
  };

  return (
    <Sheet title="记下来的事" onClose={onClose}>
      <p className="text-[13px] leading-relaxed text-[var(--dim)]">
        定下来的规矩、说好的事都记在这里。回话前先看这里,定过的不重复问。
      </p>
      <input
        aria-label="搜记下来的事"
        className={`${inputCls} mt-3`}
        placeholder="搜一句话…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="哪种事">
        {MEMORY_KINDS.map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={kind === k}
            onClick={() => setKind(k)}
            className="press rounded-full px-3 py-1 text-[13px] font-semibold"
            style={
              kind === k
                ? { background: "var(--accent)", color: "#fff" }
                : { background: "var(--fill)", color: "var(--dim)" }
            }
          >
            {k}
          </button>
        ))}
        {canWrite && (
          <button
            type="button"
            onClick={() => openForm(null)}
            className="press ml-auto rounded-full px-3 py-1 text-[13px] font-semibold text-white"
            style={{ background: "var(--accent)" }}
          >
            + 记一条
          </button>
        )}
      </div>

      {adding && (
        <form
          className="mt-4 space-y-3 rounded-2xl bg-[var(--fill)] p-4"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (!formTitle.trim()) {
              setNotice("先写标题。");
              return;
            }
            save.mutate();
          }}
        >
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="哪种事">
            {(["决策", "共识", "偏好", "待办", "事实"] as const).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={formKind === k}
                onClick={() => setFormKind(k)}
                className="press rounded-full px-3 py-1 text-[13px] font-semibold"
                style={
                  formKind === k
                    ? { background: MEMORY_TONE[k], color: "#fff" }
                    : { background: "var(--surface)", color: "var(--dim)" }
                }
              >
                {k}
              </button>
            ))}
          </div>
          <input
            {...FIELDS.addMemory.title}
            aria-label="一句话标题"
            className={inputCls}
            placeholder="标题,一句话"
            value={formTitle}
            onChange={(e) => setFormTitle(e.target.value)}
          />
          <textarea
            {...FIELDS.addMemory.body}
            aria-label="多说一句"
            className={inputCls}
            placeholder="多说一句(可不写)"
            rows={3}
            value={formBody}
            onChange={(e) => setFormBody(e.target.value)}
          />
          <label className="flex items-center gap-2 text-[14px]">
            <input
              type="checkbox"
              checked={formPinned}
              onChange={(e) => setFormPinned(e.target.checked)}
              className="h-5 w-5"
            />
            放最上面
          </label>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={save.isPending}
              className="press flex-1 rounded-full py-2.5 text-[15px] font-semibold text-white disabled:opacity-50"
              style={{ background: "var(--accent)" }}
            >
              {editing ? "保存" : "记下来"}
            </button>
            <button
              type="button"
              onClick={() => {
                setAdding(false);
                setEditing(null);
              }}
              className="press rounded-full bg-[var(--surface)] px-5 py-2.5 text-[15px] font-semibold text-[var(--dim)]"
            >
              取消
            </button>
          </div>
        </form>
      )}

      <div className="mt-4 space-y-2.5 pb-2">
        {shown.length === 0 && (
          <p className="py-10 text-center text-[14px] text-[var(--dim)]">
            {memories.length === 0 ? "还没记过事,定下第一条规矩就会记进来" : "没搜到"}
          </p>
        )}
        {shown.map((m) => (
          <article key={m.id} className="rounded-2xl bg-[var(--fill)] p-3.5">
            <div className="flex items-center gap-1.5">
              <span
                className="rounded-full px-2 py-0.5 text-[11px] font-bold"
                style={{
                  color: MEMORY_TONE[m.kind] ?? "var(--dim)",
                  background: `color-mix(in srgb, ${MEMORY_TONE[m.kind] ?? "var(--dim)"} 14%, transparent)`,
                }}
              >
                {m.kind}
              </span>
              {m.pinned && (
                <span className="rounded-full bg-[var(--orange)] px-2 py-0.5 text-[11px] font-bold text-white">
                  放最上面
                </span>
              )}
              <span className="ml-auto text-[11px] text-[var(--faint)]">
                {m.byOwner ? "主人这边" : "小红 这边"} · {fmtTime(m.updatedAt)}
              </span>
            </div>
            <h3 className={`pt-1.5 text-[15px] leading-snug font-semibold ${expanded[m.id] ? "" : "line-clamp-2"}`}>{plain(m.title)}</h3>
            {m.body && m.body !== m.title && (
              <p className={`pt-1 text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--dim)] ${expanded[m.id] ? "" : "line-clamp-3"}`}>{plain(m.body)}</p>
            )}
            {(m.title.length > 60 || m.body.length > 120) && (
              <button
                type="button"
                onClick={() => setExpanded((v) => ({ ...v, [m.id]: !v[m.id] }))}
                aria-label={expanded[m.id] ? "收起这条" : "展开看全这条"}
                className="press pt-1.5 text-[13px] font-semibold text-[var(--accent)]"
              >
                {expanded[m.id] ? "收起" : "展开看全"}
              </button>
            )}
            {m.sourceBody && m.sourceMessageId !== null && (
              <button
                type="button"
                disabled={!onSourceTap}
                onClick={() => onSourceTap?.(m.sourceMessageId as number)}
                aria-label={`来源消息:${m.sourceBody}`}
                className="press mt-2 block w-full rounded-lg bg-[var(--surface)] px-2.5 py-1.5 text-left text-[12px] text-[var(--dim)]"
              >
                原话「{m.sourceBody}」
              </button>
            )}
            {canWrite && (
              <div className="flex gap-4 pt-2.5 text-[13px] font-medium">
                <button
                  type="button"
                  onClick={() => pin.mutate(m.id)}
                  className="press text-[var(--accent)]"
                >
                  {m.pinned ? "不用放最上面" : "放最上面"}
                </button>
                {m.mine && (
                  <>
                    <button type="button" onClick={() => openForm(m)} className="press text-[var(--accent)]">
                      编辑
                    </button>
                    <ConfirmButton
                      label="删除"
                      confirmLabel="真删"
                      onConfirm={() => remove.mutate(m.id)}
                    />
                  </>
                )}
              </div>
            )}
          </article>
        ))}
      </div>
      {archives.length > 0 && (
        <div className="mt-5 pb-2">
          <h3 className="text-[13px] font-semibold text-[var(--dim)]">
            以前聊天的简版(原话都留着,能回查)
          </h3>
          <div className="mt-2 space-y-2.5">
            {archives.map((a) => (
              <article key={a.id} className="rounded-2xl bg-[var(--fill)] p-3.5">
                <p className="text-[12px] font-semibold text-[var(--dim)]">
                  原文 #{a.fromMessageId}-#{a.toMessageId} · {a.messageCount} 条 · {fmtTime(a.createdAt)}
                </p>
                <p className="pt-1 text-[13px] leading-relaxed whitespace-pre-wrap line-clamp-6">{plain(a.summary)}</p>
              </article>
            ))}
          </div>
        </div>
      )}
    </Sheet>
  );
}

const EMOJIS = ["😀","😂","🥰","😎","🤔","👍","👏","🙏","🎉","🔥","❤️","💪","👀","🫡","😴","🤯","🥳","😭","🙌","✌️","👌","💯","🚀","🍻"];
const STICKERS = ["🎉","👍","❤️","😂","🫡","🔥"];
const REACTION_EMOJIS = ["❤️", "👍", "😂", "🎉", "🙏", "👀"] as const;

/* ---- 任务卡:主卡置顶大卡 / 次卡横滑小卡 / 已完成折叠 ---- */
const TICKET_TONE: Record<string, string> = {
  待认领: "var(--orange)", 进行中: "var(--accent)", 卡住: "var(--red)",
  冻结: "var(--faint)", 待验收: "#af52de", 完成: "var(--green)", 取消: "var(--faint)",
};
const MEMBER_COLORS = ["#5856d6", "#0e9bb5", "var(--accent)", "var(--green)", "#ff9500", "#af52de", "#ff2d55", "#32ade6"];
function memberColor(key: string, members: Member[]): string {
  const fixed: Record<string, string> = { boss: "var(--accent)", lead: "#5856d6", peer1: "var(--green)", "peer1-muse": "#0e9bb5", peer2: "#ff9500", "peer2-muse": "#af52de" };
  if (fixed[key]) return fixed[key];
  const idx = members.findIndex((m) => m.key === key);
  return MEMBER_COLORS[Math.abs(idx) % MEMBER_COLORS.length] ?? "var(--dim)";
}

// 任务卡显示规则:主人待拍板(needBoss/负责人是主人/待验收)与卡住
// 永远置顶标红;其余主卡在前、次卡在后,同级按最近更新。
const ACTIVE_CARD = ["待认领", "进行中", "卡住", "待验收"];
function cardPinned(t: Ticket): boolean {
  // v69:只有需主人拍板/真阻塞/超期才置顶标红,等小助手验收不置顶。
  return t.needBoss || (t.status === "卡住" && !!t.blockerWhere) || t.overdue || (t.noteBossDecision ?? 0) > 0;
}
function cardBoss(t: Ticket): boolean {
  return t.needBoss || t.ownerKey === "boss";
}
// 主人处理过只从群聊置顶消失(v34 主人定死):主人下过指令/备注且
// 全部闭环(bossNoteClosed,无任何待处理)的卡,立即退群聊置顶,
// 待验收/待拍板/卡住/超期都不例外;项目页照常显示可查,不隐藏。
// 只有两个例外继续群聊置顶:特别紧急 P0、阻塞别的项目/任务
// (blockingOthers)。之后再有新指令/备注待处理,bossNoteClosed
// 变 false,卡重新挂回群聊置顶。
function bossHandledChatHidden(t: Ticket): boolean {
  return !!t.bossNoteClosed && ACTIVE_CARD.includes(t.status) &&
    t.priority !== "P0" && !t.blockingOthers;
}
function bossHandledException(t: Ticket): string {
  if (!t.bossNoteClosed) return "";
  if (t.priority === "P0") return "特别紧急,你处理过也继续放最上面";
  if (t.blockingOthers) return plain(t.blockingReason) || "挡着别的项目,继续放最上面";
  return "";
}
// 未解决 = 还等着人处理:待拍板(needBoss/待验收)/卡住/超期/
// 有待处理指令备注。群聊置顶区只挂未解决的卡;主人处理闭环的卡
// 从群聊置顶消失(例外见 bossHandledChatHidden),项目页照常显示。
function cardUnresolved(t: Ticket): boolean {
  return ACTIVE_CARD.includes(t.status) && !bossHandledChatHidden(t) && (
    t.needBoss || (t.status === "卡住" && !!t.blockerWhere)
    || t.overdue || (t.notePending ?? 0) > 0
  );
}
// 卡多了默认谁在上面(v33 定死,不靠谁手快):待拍板/卡住/超期 >
// 待验收 > 进行中主卡 > 次卡 > 提案 > 已完成/已结束(折叠区)。
// 同级:我收藏的在前,其余最近更新在前。
function cardRank(t: Ticket): number {
  if (cardPinned(t)) return 0;
  if (t.status === "待验收") return 1;
  if (ACTIVE_CARD.includes(t.status)) return t.isPrimary ? 2 : 3;
  if (t.status === "提案") return 4;
  return 5;
}
function sortCards(list: Ticket[]): Ticket[] {
  // 同级按 id 定序(v58 防跳):按 updatedAt 排时轮询一更新卡就换位,
  // 页面看着跳;只有等级/收藏/主卡变化才换位。
  return list.slice().sort((a, b) =>
    cardRank(a) - cardRank(b) ||
    Number(b.favorite) - Number(a.favorite) ||
    Number(b.isPrimary) - Number(a.isPrimary) ||
    a.id - b.id);
}
type CardOwnerFilter = string;
function cardMatchesOwner(t: Ticket, f: CardOwnerFilter): boolean {
  if (f === "all") return true;
  if (f === "boss") return cardBoss(t);
  return t.ownerKey === f;
}

// v63 完成口径(主人四问的根):完成按分工卡算,不看主卡一张。
// 主卡先标完成、分工卡还挂着 = 假完成,界面明说还没完;
// 百分比是分工卡平均,没全闭环永不显示100%。
const TERMINAL_CARD = ["完成", "取消", "已否决"];
function progressLabel(t: Ticket): string {
  if (t.status === "完成") return "干完了";
  // v69 三态:只有需主人拍板才叫等你确认;等小助手验收是正在干
  // 的一部分,不占主人。卡住只用于真阻塞(有卡点三项)。
  if (t.status === "待验收") return t.needBoss ? "你看看行不行" : "等小助手看";
  if (t.status === "卡住" && t.blockerWhere) return t.progress !== null && t.progress > 0 ? `卡住了 ${t.progress}%` : "卡住了";
  return t.progress !== null && t.progress > 0 ? `${t.progress}%` : "正在干";
}
function stageMismatch(t: Ticket): boolean {
  // 阶段文字说已验收/干完了,卡却还活跃且没到100%:状态对不上,
  // 明标出来催负责人报齐证据闭环,不让主人猜哪句是真的。
  return ACTIVE_CARD.includes(t.status) && t.status !== "待验收" &&
    /(已验收|验收通过|已完成|干完了|全部完成)/.test(t.stage) &&
    (t.progress ?? 0) < 100;
}
type FlowAgg = {
  pct: number; doneN: number; totalN: number; activeN: number;
  needBossN: number; blockedN: number; allDone: boolean; fakeDone: boolean;
  // v69 三态(主人定版):只有需主人拍板才停在他那,其余正在干,
  // 全闭环已完成。等小助手验收不算等主人。
  state: "干完了等你确认" | "正在干" | "已完成";
  reviewN: number;
  // 有分工卡按分工卡算;只有主卡就明说主卡,不冒充分工卡。
  basisLabel: string; hasSubs: boolean;
};
function flowAggregate(sibs: Ticket[]): FlowAgg {
  const live = sibs.filter((t) => t.status !== "提案");
  const subs = live.filter((t) => !t.isPrimary);
  const basis = subs.length > 0 ? subs : live;
  const main = live.find((t) => t.isPrimary) ?? null;
  const active = live.filter((t) => ACTIVE_CARD.includes(t.status));
  const allDone = live.length > 0 && live.every((t) => TERMINAL_CARD.includes(t.status))
    && (!main || main.status === "完成");
  let pct = basis.length
    // 待验收=干完等确认,按 100 计入(未全闭环封顶 99),不再「干完·等验收」却 0%。
    ? Math.round(basis.reduce((a, t) => a + (t.status === "完成" || t.status === "待验收" ? 100 : (t.progress ?? 0)), 0) / basis.length)
    : 0;
  if (allDone) pct = 100;
  else if (pct >= 100) pct = 99;
  const needBossN = live.filter((t) => t.needBoss && ACTIVE_CARD.includes(t.status)).length;
  return {
    pct,
    // 件数口径(v75 统一):每一件活都算一件,管事的活也算,
    // 和卡上「正在干 X 件 / 干完的 X 件」数的是同一批,不再
    // 右边写干完 3/3、下面折叠写干完的 4 件。百分比仍按
    // 分工活平均(管事的进度是汇总,不重复计),见上。
    // 已交付待验收计入完成数(干完了),不再干完还显示 1/3。
    doneN: live.filter((t) => t.status === "完成" || t.status === "待验收").length,
    totalN: live.length,
    activeN: active.length,
    needBossN,
    // 卡住只数真阻塞(有卡点三项),节点沉默/未闭环不叫卡住。
    blockedN: live.filter((t) => t.status === "卡住" && t.blockerWhere).length,
    allDone,
    fakeDone: !!main && main.status === "完成" && active.length > 0,
    state: allDone ? "已完成" : needBossN > 0 ? "干完了等你确认" : "正在干",
    reviewN: live.filter((t) => t.status === "待验收" && !t.needBoss).length,
    basisLabel: "活",
    hasSubs: subs.length > 0,
  };
}

// v75 项目状态统一口径(Devin 截图轮:顶栏说「1 个正在干」、
// 卡内「正在干 0 件」又「100% 干完」,三处打架):有活的项目
// 以活的实际状态为准——活全干完就是干完了,不看项目字段还
// 写着进行中;项目字段写已完成但还有活没干完,也不是干完
// 了。没活的项目才看项目字段。四态:干完了 / 等你看(有活
// 等主人定)/ 正在干 / 先停了(活全停了或项目暂停)。
// 项目页顶栏计数、分组、排序、卡上状态、详情、管理页计数
// 全走这一处,不再各算各的。
type ProjectEffState = "干完了" | "等你看" | "正在干" | "先停了";
function projectEff(
  p: Project,
  cards: Ticket[],
): { state: ProjectEffState; agg: FlowAgg | null } {
  const live = cards.filter((t) => t.status !== "提案");
  if (live.length === 0) {
    return {
      agg: null,
      state:
        p.status === "已完成"
          ? "干完了"
          : p.status === "待验收"
            ? "等你看"
            : p.status === "暂停"
              ? "先停了"
              : "正在干",
    };
  }
  const agg = flowAggregate(cards);
  if (agg.allDone) return { agg, state: "干完了" };
  if (agg.needBossN > 0) return { agg, state: "等你看" };
  if (agg.activeN > 0) return { agg, state: "正在干" };
  return { agg, state: "先停了" };
}
const PROJECT_EFF_ORDER: Record<ProjectEffState, number> = {
  等你看: 0,
  正在干: 1,
  先停了: 2,
  干完了: 3,
};

// v62 任务卡必要性判定(主人问:这卡干什么的、必要吗、怎么判定):
// 建卡只为四件事——跨人分工、多步骤、要验收、要留痕,占一条才建;
// 一句话能说完、不用验收的活不建卡,群聊说完就算。判定结果直接
// 写在卡详情顶部,主人不用猜;判定为不必要的卡可以当场否决/合并。
const CARD_RULE =
  "一句话能说清的活不建卡,群聊里说完就算;要几个人一起干、要分几步、干完要有人看的,才建卡记着。";
function TicketCard({
  ticket, members, onTap, variant = "row",
}: {
  ticket: Ticket; members: Member[]; onTap: () => void;
  variant?: "row" | "primary" | "secondary";
}) {
  const pinned = cardPinned(ticket);
  const primary = variant === "primary";
  const secondary = variant === "secondary";
  return (
    <button
      type="button"
      onClick={onTap}
      data-float-bar={variant === "row" || undefined}
      aria-label={`${plain(ticket.title)}${ticket.projectTitle ? `,项目 ${plain(ticket.projectTitle)}` : ""},${progressLabel(ticket)}${ticket.needBoss ? ",等你定" : ""},点开看`}
      className={
        secondary
          ? "press fade-in w-[228px] shrink-0 snap-start rounded-[18px] bg-[var(--fill)] px-3 py-2.5 text-left"
          : primary
            ? "press fade-in w-full rounded-[20px] px-4 py-3.5 text-left"
            : "glass-strong press fade-in z-10 mt-1 mb-1 w-full shrink-0 rounded-[18px] px-3 py-2 text-left"
      }
      style={{
        ...(primary
          ? { background: "color-mix(in srgb, var(--accent) 10%, var(--surface))",
              boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--accent) 30%, transparent)" }
          : {}),
        ...(pinned
          ? { boxShadow: "inset 0 0 0 1.5px var(--red)",
              background: "color-mix(in srgb, var(--red) 7%, var(--surface))" }
          : {}),
        ...(ticket.status === "提案"
          ? { border: "1.5px dashed var(--orange)", background: "transparent" }
          : {}),
      }}
    >
      <span className="flex h-[22px] items-center gap-1.5 overflow-hidden">
        <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
          style={{ background: pinned ? "var(--red)" : TICKET_TONE[ticket.status] ?? "var(--dim)" }}>
          {plainStatus(ticket.status, ticket.needBoss)}
        </span>
        {ticket.needBoss && (
          <span className="shrink-0 rounded-full bg-[var(--red)] px-2 py-0.5 text-[11px] font-bold text-white">
            等你定
          </span>
        )}
        {ticket.status === "提案" && (
          <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold"
            style={{ border: "1.5px dashed var(--orange)", color: "var(--orange)" }}>
            有人提议{ticket.needsBossApproval ? "·等你定" : "·等小助手定"}
          </span>
        )}
        {ticket.overdue && (
          <span className="shrink-0 rounded-full bg-[var(--red)] px-2 py-0.5 text-[11px] font-bold text-white">晚了</span>
        )}
        {ticket.bossNoteClosed && (ticket.priority === "P0" || ticket.blockingOthers) && (
          <span className="shrink-0 rounded-full bg-[var(--red)] px-2 py-0.5 text-[11px] font-bold text-white"
            title={bossHandledException(ticket)}>
            {ticket.priority === "P0" ? "很急，先看这个" : "挡着别的活，先看"}
          </span>
        )}
        {ticket.blockedLevel && (
          <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
            style={{ background: ticket.blockedLevel === "红" ? "var(--red)" : "var(--orange)" }}>
            卡住了
          </span>
        )}
                {((ticket.noteBossDecision ?? 0) > 0 || (ticket.noteOverdue ?? 0) > 0) && (
          <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
            style={{ background: (ticket.noteBossDecision ?? 0) > 0 ? "var(--red)" : "var(--orange)" }}>
            {(ticket.noteBossDecision ?? 0) > 0
              ? `等你定 ${ticket.noteBossDecision}`
              : `等了半小时 ${ticket.noteOverdue}`}
          </span>
        )}
        {ticket.favorite && <span aria-label="我收藏的" className="shrink-0 text-[13px]">★</span>}
        {!secondary && (
          <span className={`min-w-0 flex-1 truncate font-semibold ${primary ? "text-[16px]" : "text-[13px]"}`}>
            {plain(ticket.title)}
          </span>
        )}
        <span className={`ml-auto shrink-0 font-bold whitespace-nowrap ${primary ? "text-[16px]" : "text-[12px]"}`}
          style={{ color: pinned ? "var(--red)" : ticket.status === "完成" ? "var(--green)" : ticket.status === "待验收" ? "var(--orange)" : "var(--accent)" }}>
          {progressLabel(ticket)}
        </span>
      </span>
      {secondary && (
        <span className="mt-1.5 line-clamp-2 block min-h-[40px] text-[14px] leading-5 font-semibold">
          {plain(ticket.title)}
        </span>
      )}
      <span className={`block overflow-hidden rounded-full bg-[var(--fill)] ${primary ? "mt-2.5 h-2" : "mt-1.5 h-1.5"}`} aria-hidden>
        <span className="block h-full rounded-full transition-[width] duration-500"
          style={{ width: `${ticket.status === "完成" || ticket.status === "待验收" ? 100 : (ticket.progress ?? 0)}%`, background: pinned ? "var(--red)" : ticket.status === "完成" ? "var(--green)" : ticket.status === "待验收" ? "var(--orange)" : TICKET_TONE[ticket.status] ?? "var(--accent)" }} />
      </span>
      <span className={`mt-1 block text-[12px] text-[var(--dim)] ${primary ? "line-clamp-2 min-h-10 leading-5" : "h-[18px] truncate leading-[18px]"}`}>
        {ticket.projectTitle && variant !== "secondary" ? (
          <span className="font-semibold text-[var(--text)]">【{plain(ticket.projectTitle)}】</span>
        ) : null}
        {ticket.ownerName ? `@${ticket.ownerName} · ` : "还没人接 · "}
        {ticket.status === "卡住" && ticket.blockerWhere
          ? `卡在:${plain(ticket.blockerWhere)};需要:${plain(ticket.blockerNeed)}`
          : plain(ticket.stage || ticket.nextStep || ticket.goal)}
        {ticket.stale ? " · 半小时没动静" : ""}
        <span className="hidden">{members.length}</span>
      </span>
      {/* 最近指令/备注常显:闭环也不消失,主人在列表就能看到自己
          下的指令到哪一步,不用点进详情翻折叠。 */}
      {ticket.latestNote ? (
        <span className="mt-1.5 flex h-[22px] items-center gap-1.5 overflow-hidden text-[12px]">
          <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
            style={{ background: NOTE_TONE[ticket.latestNote.status] ?? "var(--dim)" }}>
            {ticket.latestNote.sourceKind === "下指令" ? "指令" : "备注"}·{plainNoteStatus(ticket.latestNote.status)}
          </span>
          <span className="min-w-0 flex-1 truncate text-[var(--dim)]">
            「{plain(ticket.latestNote.body)}」@{ticket.latestNote.authorName} 说
            {(ticket.noteTotal ?? 0) > 1 ? ` · 共 ${ticket.noteTotal} 条` : ""}
            {(ticket.notePending ?? 0) > 0 ? ` · 还没处理 ${ticket.notePending}` : ""}
          </span>
        </span>
      ) : secondary ? (
        <span className="mt-1.5 block h-[22px]" aria-hidden />
      ) : null}
    </button>
  );
}

// v63 管理页任务卡按项目分组:多项目并行不混排,每组先主卡后
// 分工卡,组头写清项目名+几张+等确认/卡住数。
function TicketGroups({ tickets, allTickets, members, onOpen }: {
  tickets: Ticket[]; allTickets?: Ticket[]; members: Member[]; onOpen: (id: number) => void;
}) {
  const groups = new Map<string, Ticket[]>();
  for (const t of tickets) {
    const key = t.projectTitle ?? "未归项目";
    const list = groups.get(key) ?? [];
    list.push(t);
    groups.set(key, list);
  }
  const ordered = [...groups.entries()].sort((a, b) => {
    const rank = (list: Ticket[]) => Math.min(...list.map(cardRank));
    return rank(a[1]) - rank(b[1]) || a[0].localeCompare(b[0]);
  });
  return (
    <div className="space-y-4">
      {ordered.map(([title, list]) => {
        // 统计口径与项目页一致:按该项目全部卡算(已完成也算分母),
        // 列表折叠已完成不影响百分比,两页不再各说各话。
        const all = (allTickets ?? tickets).filter((t) =>
          (t.projectTitle ?? "未归项目") === title);
        const agg = flowAggregate(all.length ? all : list);
        return (
          <div key={title}>
            <h3 className="flex flex-wrap items-center gap-1.5 text-[13px] font-bold">
              <span className="min-w-0 truncate">【{plain(title)}】</span>
              <span className="font-normal text-[var(--dim)]">
                共 {all.length || list.length} 件活{list.length < (all.length || list.length) ? ` · 显示 ${list.length}` : ""}
                {" "}· 干完 {agg.doneN}/{agg.totalN} · {agg.pct}%
              </span>
              {agg.needBossN > 0 && (
                <span className="rounded-full bg-[var(--red)] px-2 py-0.5 text-[11px] font-bold text-white">
                  等你看 {agg.needBossN}
                </span>
              )}
              {agg.blockedN > 0 && (
                <span className="rounded-full px-2 py-0.5 text-[11px] font-bold text-white" style={{ background: "var(--orange)" }}>
                  卡住了 {agg.blockedN}
                </span>
              )}
              <span className="rounded-full bg-[var(--fill)] px-2 py-0.5 text-[11px] font-bold text-[var(--dim)]">
                {plainStatus(agg.state)}
              </span>
            </h3>
            <div className="space-y-2 pt-2">
              {sortCards(list).map((t) => (
                <TicketCard key={t.id} ticket={t} members={members}
                  variant={t.isPrimary ? "primary" : "row"}
                  onTap={() => onOpen(t.id)} />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ---- 备注待处理(主人规矩):谁都可以看,负责人+小助手必须理解并
   执行或明确不执行附理由;不理解反馈小助手,小助手定不准给主人看。
   超30分钟标黄,待主人拍板置顶标红。 ---- */
const NOTE_TONE: Record<string, string> = {
  待理解: "var(--orange)", 已执行: "var(--green)", 明确不执行: "var(--dim)",
  不理解已反馈小助手: "#af52de", 小助手定不准待主人拍板: "var(--red)",
};
function noteClosed(n: NoteTask): boolean {
  return n.status === "已执行" || n.status === "明确不执行";
}
// 指令与备注记录排序:待处理在前(待主人拍板>超30分钟>其余,同级
// 新的在前),已处理倒序(最近闭环的在前)。记录常驻展开,不藏折叠。
function sortNotes(list: NoteTask[]): NoteTask[] {
  return list.slice().sort((a, b) =>
    Number(noteClosed(a)) - Number(noteClosed(b)) ||
    Number(b.status === "小助手定不准待主人拍板") - Number(a.status === "小助手定不准待主人拍板") ||
    Number(b.overdue) - Number(a.overdue) ||
    b.id - a.id);
}
function NoteTaskItem({
  note, meKey, canWrite, invalidate, onError, setNotice, showTicket = false, onOpenTicket,
  highlight = false,
}: {
  note: NoteTask; meKey: string; canWrite: boolean;
  invalidate: () => void; onError: (e: unknown) => void;
  setNotice: (s: string) => void; showTicket?: boolean;
  onOpenTicket?: (id: number) => void; highlight?: boolean;
}) {
  const [reason, setReason] = useState("");
  const [err, setErr] = useState("");
  const isBoss = meKey === "boss";
  const isWei = meKey === "lead";
  const isOwner = meKey === note.ownerKey;
  const closed = note.status === "已执行" || note.status === "明确不执行";
  const resolve = useMutation({
    mutationFn: (status: "待理解" | "已执行" | "明确不执行" | "不理解已反馈小助手" | "小助手定不准待主人拍板") =>
      api.resolveNoteTask({ noteId: note.id, memberKey: meKey, status, reason: reason.trim() }),
    onSuccess: (r) => {
      setNotice(`记下了:${plainNoteStatus(r.status)}。`);
      setReason(""); setErr(""); invalidate();
    },
    onError,
  });
  const act = (status: Parameters<typeof resolve.mutate>[0]) => {
    if (status !== "待理解" && !reason.trim()) {
      setErr(status === "已执行" ? "先写清做了什么。"
        : status === "明确不执行" ? "不做要写清为什么。"
        : "先写清卡在哪,对方才好接手。");
      return;
    }
    setErr("");
    resolve.mutate(status);
  };
  const canAct = canWrite && (isOwner || isWei || isBoss);
  const btnCls = "press flex-1 rounded-full py-2 text-[13px] font-semibold disabled:opacity-50";
  return (
    <div data-note-id={note.id} className="rounded-2xl p-3.5"
      style={{
        background: highlight
          ? "color-mix(in srgb, var(--accent) 14%, transparent)"
          : note.status === "小助手定不准待主人拍板"
            ? "color-mix(in srgb, var(--red) 9%, transparent)"
            : note.overdue
              ? "color-mix(in srgb, var(--orange) 14%, transparent)"
              : "var(--fill)",
        boxShadow: highlight
          ? "inset 0 0 0 2px var(--accent)"
          : note.overdue && note.status !== "小助手定不准待主人拍板"
            ? "inset 0 0 0 1.5px var(--orange)" : undefined,
        transition: "background 0.6s ease, box-shadow 0.6s ease",
      }}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
          style={{ background: NOTE_TONE[note.status] ?? "var(--dim)" }}>
          {plainNoteStatus(note.status)}
        </span>
        {note.overdue && (
          <span className="rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
            style={{ background: "var(--orange)" }}>等了半小时</span>
        )}
        {highlight && (
          <span className="rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
            style={{ background: "var(--accent)" }}>刚发送</span>
        )}
        <span className="text-[12px] text-[var(--dim)]">
          @{note.authorName} 说的 · @{note.ownerName} 干 · {fmtTime(note.createdAt)}
        </span>
      </div>
      {showTicket && note.ticketId !== null && (
        <button type="button" disabled={!onOpenTicket}
          onClick={() => onOpenTicket?.(note.ticketId as number)}
          aria-label={`打开这件活 ${plain(note.ticketTitle ?? "")}`}
          className="press pt-1 text-left text-[13px] font-semibold text-[var(--accent)]">
          「{plain(note.ticketTitle)}」›
        </button>
      )}
      <p className="pt-1 text-[15px] leading-relaxed">{plain(note.body)}</p>
      {note.resolution && (
        <p className="pt-1 text-[13px] leading-relaxed text-[var(--dim)]">
          回话:{plain(note.resolution)}
          {(note.resolvedByName ?? note.resolvedBy)
            ? ` · @${note.resolvedByName ?? note.resolvedBy}` : ""}
          {note.resolvedAt ? ` · ${fmtTime(note.resolvedAt)}` : ""}
        </p>
      )}
      {canAct && !closed && note.status !== "小助手定不准待主人拍板" && (
        <>
          <input {...FIELDS.resolveNoteTask.reason} aria-label="回话"
            className={`${inputCls} mt-2`}
            placeholder="做了什么 / 为什么不做 / 哪没看懂"
            value={reason} onChange={(e) => setReason(e.target.value)} />
          {err && <p className="pt-1 text-[12px] font-medium" style={{ color: "var(--red)" }}>{err}</p>}
          <div className="flex flex-wrap gap-2 pt-2">
            <button type="button" disabled={resolve.isPending} onClick={() => act("已执行")}
              className={`${btnCls} text-white`} style={{ background: "var(--green)" }}>照做了</button>
            <button type="button" disabled={resolve.isPending} onClick={() => act("明确不执行")}
              className={`${btnCls} bg-[var(--surface)] text-[var(--dim)]`}>不做</button>
            {!isWei && (
              <button type="button" disabled={resolve.isPending} onClick={() => act("不理解已反馈小助手")}
                className={`${btnCls} bg-[var(--surface)]`} style={{ color: "#af52de" }}>没看懂,问小助手</button>
            )}
            {isWei && (
              <button type="button" disabled={resolve.isPending} onClick={() => act("小助手定不准待主人拍板")}
                className={`${btnCls} text-white`} style={{ background: "var(--red)" }}>我定不准,给主人看</button>
            )}
          </div>
        </>
      )}
      {canAct && note.status === "小助手定不准待主人拍板" && (
        isBoss ? (
          <>
            <input {...FIELDS.resolveNoteTask.reason} aria-label="你定的话"
              className={`${inputCls} mt-2`} placeholder="写一句你定的话(必填)"
              value={reason} onChange={(e) => setReason(e.target.value)} />
            {err && <p className="pt-1 text-[12px] font-medium" style={{ color: "var(--red)" }}>{err}</p>}
            <div className="flex gap-2 pt-2">
              <button type="button" disabled={resolve.isPending} onClick={() => act("已执行")}
                className={`${btnCls} text-white`} style={{ background: "var(--green)" }}>就这么干</button>
              <button type="button" disabled={resolve.isPending} onClick={() => act("明确不执行")}
                className={`${btnCls} bg-[var(--surface)] text-[var(--red)]`}>不要这么干</button>
            </div>
          </>
        ) : (
          <p className="pt-1.5 text-[12px] font-medium" style={{ color: "var(--red)" }}>
            小助手定不准,等主人定。
          </p>
        )
      )}
      {canAct && closed && (isBoss || isWei) && (
        <button type="button" disabled={resolve.isPending} onClick={() => act("待理解")}
          className="press pt-1.5 text-[12px] font-semibold text-[var(--accent)] disabled:opacity-50">
          重新处理
        </button>
      )}
    </div>
  );
}

function TicketSheet({
  ticket, members, handoffs, notes = [], projects = [], allTickets: _allTickets = [],
  viewerMemberKey, canWrite, invalidate, onError, setNotice, onClose,
}: TabProps & {
  ticket: Ticket; members: Member[]; handoffs: Handoff[];
  notes?: NoteTask[]; projects?: Project[]; allTickets?: Ticket[];
  onClose: () => void;
}) {
  const meKey = viewerMemberKey ?? "boss";
  const isBoss = meKey === "boss";
  // 全详情只有一个备注框:确认/批准/否决/恢复都用它,不重复出现。
  const [note, setNote] = useState("");
  const [showMore, setShowMore] = useState(false);
  // 刚发送的指令/备注:详情不关,自动滚到新记录并高亮几秒,
  // 主人当场看到它落进记录区,不再发完就消失。
  const [highlightNoteId, setHighlightNoteId] = useState<number | null>(null);
  // 记录多了不撑长详情(v34):详情只露待处理(最多5)+最近3条已处理,
  // 全部进独立弹层,弹层内搜索/筛选/滚动/分页,不内联展开。
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesQuery, setNotesQuery] = useState("");
  const [notesFilter, setNotesFilter] = useState<"全部" | "待处理" | "已处理">("全部");
  const [notesLimit, setNotesLimit] = useState(20);
  const [assignTo, setAssignTo] = useState(ticket.projectId?.toString() ?? "");
  const [handoffTo, setHandoffTo] = useState("");
  const [handoffNeed, setHandoffNeed] = useState("");
  const [respondNote, setRespondNote] = useState("");
  const myHandoffs = handoffs.filter((h) => h.ticketId === ticket.id);
  const pending = myHandoffs.filter((h) => h.status === "待认领" || h.status === "已升级");
  const isProposal = ticket.status === "提案";
  const needConfirm = !isProposal && (ticket.needBoss || ticket.status === "待验收")
    && !["完成", "取消", "已否决", "冻结"].includes(ticket.status);
  // 确认区先说人话:谁说干完了、点通过/还不行分别会怎样,
  // 不再拿「@某某已认领」这种状态话当问题抛给主人。
  const okLabel = "行";
  const noLabel = "不行";
  // v65 极简首屏(主人截图:字太多看不懂):首屏只留标题、负责人、
  // 状态一句话、两个大按钮;其余全部收进底部「看细节」默认收起。
  const statusLine = ticket.status === "待验收"
    ? (isBoss ? "干完了，你看看行不行" : "干完了，等主人看")
    : needConfirm ? (isBoss ? "等你定" : "等主人定")
    : plainStatus(ticket.status, ticket.needBoss);
  const statusColor = ticket.status === "卡住" ? "var(--red)"
    : ticket.status === "完成" ? "var(--green)"
    : needConfirm || isProposal ? "var(--orange)"
    : ["取消", "已否决", "冻结"].includes(ticket.status) ? "var(--dim)"
    : "var(--accent)";
  const confirm = useMutation({
    mutationFn: (ok: boolean) => api.bossConfirmCard({
      ticketId: ticket.id, memberKey: meKey, ok, note: note.trim(),
    }),
    onSuccess: (r) => {
      setNotice(r.status === "完成" ? "行,这件活干完了。" : "记下了不行,接着改。");
      invalidate(); onClose();
    },
    onError,
  });
  const doHandoff = useMutation({
    mutationFn: () => api.handoffTicket({
      memberKey: meKey,
      ticketId: ticket.id,
      fromKey: ticket.ownerKey ?? "lead",
      toKey: handoffTo || null,
      requiredCapability: ticket.requiredCapability,
      goal: ticket.goal || ticket.title,
      done: ticket.milestones.filter((m) => m.done).map((m) => m.label).join("、"),
      tried: ticket.blockerTried, blocker: ticket.blockerWhere,
      need: handoffNeed.trim(),
      acceptance: ticket.milestones.filter((m) => !m.done).map((m) => m.label).join("、"),
      deadline: ticket.eta,
    }),
    onSuccess: (r) => {
      setNotice(r.escalated ? "换了好几次人了,让小助手定。" : `已让 @${r.toName} 接手,等他接。`);
      setHandoffNeed("");
      invalidate();
    },
    onError,
  });
  const setPrimary = useMutation({
    mutationFn: () => api.setPrimaryCard({
      ticketId: ticket.id, memberKey: meKey,
      expectedVersion: ticket.cardVersion, reason: note.trim(),
    }),
    onSuccess: (r) => {
      setNotice(r.proposal
        ? "已提议换总的活,等主人定,现在不变。"
        : "这件是总的活了。");
      invalidate();
    },
    onError,
  });
  const approve = useMutation({
    mutationFn: (ok: boolean) => api.approveProposal({
      ticketId: ticket.id, memberKey: meKey, approve: ok,
      reason: note.trim() || (ok ? "批准" : "否决"),
    }),
    onSuccess: (r) => { setNotice(`记下了:${plainStatus(r.status)}。`); invalidate(); onClose(); },
    onError,
  });
  const veto = useMutation({
    mutationFn: () => api.vetoCard({
      ticketId: ticket.id, memberKey: meKey, reason: note.trim(),
    }),
    onSuccess: () => { setNotice("不要这件活了。"); invalidate(); onClose(); },
    onError,
  });
  const favorite = useMutation({
    mutationFn: () => api.favoriteCard({ ticketId: ticket.id, memberKey: meKey }),
    onSuccess: (r) => { setNotice(r.favorite ? "收藏了,只影响你自己看的顺序。" : "不收藏了。"); invalidate(); },
    onError,
  });
  const rollback = useMutation({
    mutationFn: (eventId: number) => api.rollbackCard({
      ticketId: ticket.id, eventId, memberKey: meKey, reason: note.trim(),
    }),
    onSuccess: () => { setNotice("回到那条之前了。"); invalidate(); },
    onError,
  });
  const assign = useMutation({
    mutationFn: () => api.assignCardProject({
      memberKey: meKey,
      ticketId: ticket.id,
      projectId: assignTo ? Number(assignTo) : null,
      isPrimary: ticket.isPrimary,
    }),
    onSuccess: () => { setNotice(assignTo ? "放进项目了。" : "拿出项目了。"); invalidate(); },
    onError,
  });
  const respond = useMutation({
    mutationFn: (args: { id: number; memberKey: string; action: "认领" | "拒绝" | "转派" | "超时回小助手" }) =>
      api.respondHandoff({ handoffId: args.id, memberKey: args.memberKey, action: args.action, note: respondNote.trim() }),
    onSuccess: (r) => { setNotice(`记下了:${plain(r.status)}。`); setRespondNote(""); invalidate(); },
    onError,
  });
  const addNote = useMutation({
    mutationFn: (kind: "备注" | "指令") => api.addNoteTask({
      ticketId: ticket.id, memberKey: meKey, body: note.trim(), kind,
    }),
    onSuccess: (r, kind) => {
      setNotice(kind === "指令"
        ? `发给 @${ticket.ownerName ?? "小助手"} 了,记在下面`
        : `记下了,在下面`);
      setNote(""); setHighlightNoteId(r.noteId); invalidate();
    },
    onError,
  });
  const myNotes = sortNotes(notes.filter((n) => n.ticketId === ticket.id));
  const pendingNotes = myNotes.filter((n) => !noteClosed(n));
  const doneNotes = myNotes.filter((n) => noteClosed(n));
  const highlightPresent = highlightNoteId !== null
    && myNotes.some((n) => n.id === highlightNoteId);
  useEffect(() => {
    if (!highlightPresent || highlightNoteId === null) return;
    const el = document.querySelector(`[data-note-id="${highlightNoteId}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
    const t = setTimeout(() => setHighlightNoteId(null), 6000);
    return () => clearTimeout(t);
  }, [highlightPresent, highlightNoteId]);
  // 指令与备注记录常驻在下指令框下方,不藏「更多」;但记录多了不
  // 撑长详情:详情只露待处理(最多5条)+最近3条已处理,刚发的必露,
  // 全部记录点开进独立弹层内滚动搜索筛选(v34,不再内联展开)。
  const previewNotes = (() => {
    const picked = [...pendingNotes.slice(0, 5), ...doneNotes.slice(0, 3)];
    const hl = myNotes.find((n) => n.id === highlightNoteId);
    if (hl && !picked.some((n) => n.id === hl.id)) picked.unshift(hl);
    return picked;
  })();
  const notesQueryTrim = notesQuery.trim().toLowerCase();
  const sheetNotes = myNotes.filter((n) =>
    (notesFilter === "全部" || (notesFilter === "待处理" ? !noteClosed(n) : noteClosed(n))) &&
    (!notesQueryTrim || `${n.body} ${n.resolution} ${n.authorName} ${n.ownerName} ${n.status} ${n.sourceKind} #${n.id}`
      .toLowerCase().includes(notesQueryTrim)));
  const openNotesSheet = () => {
    setNotesQuery("");
    setNotesFilter("全部");
    setNotesLimit(20);
    setNotesOpen(true);
  };
  const notesSection = (
    <div className="mt-4">
      <h3 className="text-[14px] font-bold">
        说过的话 {myNotes.length} 条
        <span className="pl-1.5 text-[12px] font-normal text-[var(--dim)]">
          还没处理 {pendingNotes.length} · 处理了 {doneNotes.length}
        </span>
      </h3>
      {myNotes.length === 0 ? (
        <p className="pt-2 text-[13px] leading-relaxed text-[var(--dim)]">
          还没人说过话。在上面框里发一句,这里一直留着。
        </p>
      ) : (
        <>
          <div className="space-y-2 pt-2">
            {previewNotes.map((n) => (
              <NoteTaskItem key={n.id} note={n} meKey={meKey} canWrite={canWrite}
                highlight={n.id === highlightNoteId}
                invalidate={invalidate} onError={onError} setNotice={setNotice} />
            ))}
          </div>
          {myNotes.length > previewNotes.length ? (
            <button type="button" aria-haspopup="dialog"
              aria-label={`看全部 ${myNotes.length} 条话`}
              onClick={openNotesSheet}
              className="press mt-2 w-full rounded-full bg-[var(--fill)] py-2 text-[14px] font-semibold text-[var(--accent)]">
              看全部 {myNotes.length} 条
            </button>
          ) : null}
        </>
      )}
      {notesOpen && (
        <Sheet title={`说过的话 ${myNotes.length} 条`}
          onClose={() => setNotesOpen(false)}>
          <p className="text-[13px] text-[var(--dim)]">
            还没处理 {pendingNotes.length} · 处理了 {doneNotes.length}
          </p>
          <input aria-label="搜说过的话" className={`${inputCls} mt-3`}
            placeholder="搜一句话…"
            value={notesQuery}
            onChange={(e) => { setNotesQuery(e.target.value); setNotesLimit(20); }} />
          <div className="flex gap-2 pt-3" role="group" aria-label="按处理没处理筛">
            {(["全部", "待处理", "已处理"] as const).map((f) => (
              <button key={f} type="button" aria-pressed={notesFilter === f}
                onClick={() => { setNotesFilter(f); setNotesLimit(20); }}
                className="press flex-1 rounded-full py-2 text-[13px] font-semibold"
                style={notesFilter === f
                  ? { background: "var(--accent)", color: "var(--on-accent)" }
                  : { background: "var(--fill)", color: "var(--dim)" }}>
                {f === "待处理" ? "还没处理" : f === "已处理" ? "处理了" : f} {f === "全部" ? myNotes.length : f === "待处理" ? pendingNotes.length : doneNotes.length}
              </button>
            ))}
          </div>
          {sheetNotes.length === 0 ? (
            <p className="py-8 text-center text-[13px] text-[var(--dim)]">
              {notesQueryTrim ? "没搜到"
                : notesFilter === "待处理" ? "都处理完了"
                : notesFilter === "已处理" ? "还没处理过"
                : "还没人说过话"}
            </p>
          ) : (
            <>
              {/* 独立弹层内滚动:记录再多也只滚这一块,详情不被撑长 */}
              <div className="scroll-native mt-3 max-h-[52svh] space-y-2 overflow-y-auto pr-0.5"
                aria-label="全部说过的话">
                {sheetNotes.slice(0, notesLimit).map((n) => (
                  <NoteTaskItem key={n.id} note={n} meKey={meKey} canWrite={canWrite}
                    highlight={n.id === highlightNoteId}
                    invalidate={invalidate} onError={onError} setNotice={setNotice} />
                ))}
              </div>
              {sheetNotes.length > notesLimit && (
                <button type="button" onClick={() => setNotesLimit((v) => v + 20)}
                  className="press mt-2 w-full rounded-full bg-[var(--fill)] py-2 text-[14px] font-semibold text-[var(--accent)]">
                  再看 {Math.min(20, sheetNotes.length - notesLimit)} 条(共 {sheetNotes.length})
                </button>
              )}
            </>
          )}
        </Sheet>
      )}
    </div>
  );
  // 全详情只有一个框:备注与给负责人的指令合并,不重复出现。
  // v62:先给例句和一键开头,主人不用想格式,一句话说清要什么就行。
  const noteInput = (
    <div>
      <input {...FIELDS.bossConfirmCard.note} aria-label={`跟 @${ticket.ownerName ?? "小助手"} 说一句话`} className={inputCls}
        placeholder="一句话说清要什么"
        value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="flex flex-wrap gap-1.5 pt-2" role="group" aria-label="现成开头,点一下填进去">
        {["改方向:", "加要求:", "先停一下,等我确认", "汇报一下现在到哪了", "这块还不行:"].map((s) => (
          <button key={s} type="button" aria-label={`填入:${s}`}
            onClick={() => setNote((v) => (v.trim() ? v : s))}
            className="press rounded-full bg-[var(--surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--dim)] shadow-sm">
            {s}
          </button>
        ))}
      </div>
      <p className="pt-1.5 text-[12px] leading-relaxed text-[var(--dim)]">
        发指令:对方必须照做并回话。只留备注:记一笔,不用回。
      </p>
    </div>
  );
  const sendInstructionBtn = (
    <>
      <button type="button" disabled={addNote.isPending || !note.trim()}
        onClick={() => addNote.mutate("指令")}
        aria-label={`发给 @${ticket.ownerName ?? "小助手"},必须回话`}
        className="press mt-2 w-full rounded-full py-3 text-[15px] font-bold text-white disabled:opacity-40"
        style={{ background: "var(--accent)" }}>
        发给 @{ticket.ownerName ?? "小助手"}(必须回话)
      </button>
      <button type="button" disabled={addNote.isPending || !note.trim()}
        onClick={() => addNote.mutate("备注")}
        aria-label="只留备注,不用回"
        className="press mt-2 w-full rounded-full bg-[var(--surface)] py-2.5 text-[14px] font-semibold text-[var(--dim)] disabled:opacity-40">
        只留备注(不用回)
      </button>
    </>
  );
  return (
    <Sheet title={plain(ticket.title)} onClose={onClose}>
      <p className="text-[15px] text-[var(--dim)]">
        {ticket.ownerName ? `@${ticket.ownerName} 干的` : "还没人接"}
      </p>
      <p className="pt-1.5 text-[30px] leading-tight font-bold" style={{ color: statusColor }}>
        {statusLine}
      </p>
      {needConfirm && canWrite && isBoss && (
        <div className="flex gap-3 pt-5">
          <button type="button" disabled={confirm.isPending}
            onClick={() => confirm.mutate(true)}
            aria-label="行,这件活干完了"
            className="press flex-1 rounded-full py-4 text-[20px] font-bold text-white disabled:opacity-50"
            style={{ background: "var(--green)" }}>{okLabel}</button>
          <button type="button" disabled={confirm.isPending}
            onClick={() => confirm.mutate(false)}
            aria-label="不行,接着改"
            className="press flex-1 rounded-full bg-[var(--fill)] py-4 text-[20px] font-bold text-[var(--red)] disabled:opacity-50">
            {noLabel}</button>
        </div>
      )}
      {isProposal && canWrite && (isBoss || meKey === "lead") && (
        <div className="flex gap-3 pt-5">
          <button type="button" disabled={approve.isPending}
            onClick={() => approve.mutate(true)}
            aria-label="就这么干"
            className="press flex-1 rounded-full py-4 text-[20px] font-bold text-white disabled:opacity-50"
            style={{ background: "var(--green)" }}>就这么干</button>
          <button type="button" disabled={approve.isPending}
            onClick={() => approve.mutate(false)}
            aria-label="不要了"
            className="press flex-1 rounded-full bg-[var(--fill)] py-4 text-[20px] font-bold text-[var(--red)] disabled:opacity-50">
            不要了</button>
        </div>
      )}
      <button type="button" aria-expanded={showMore}
        aria-label={showMore ? "收起" : "看细节"}
        onClick={() => setShowMore((v) => !v)}
        className="press mt-6 flex w-full items-center justify-between rounded-2xl bg-[var(--fill)] px-4 py-3.5 text-[15px] font-semibold">
        <span>看细节</span>
        <span aria-hidden className="text-[var(--dim)]">{showMore ? "收起 ▴" : "展开 ▾"}</span>
      </button>
      {showMore && (
      <div className="pt-3">
      {/* v70 大白话:细节只留谁干的、干了啥、你点啥。 */}
      <div className="rounded-2xl bg-[var(--fill)] p-4">
        <dl className="space-y-2.5 text-[15px] leading-relaxed">
          <div className="flex gap-3">
            <dt className="w-16 shrink-0 font-semibold text-[var(--dim)]">谁干的</dt>
            <dd>{ticket.ownerName ? `@${ticket.ownerName}` : "还没人接"}</dd>
          </div>
          <div className="flex gap-3">
            <dt className="w-16 shrink-0 font-semibold text-[var(--dim)]">干了啥</dt>
            <dd>
              {plain(ticket.goal || ticket.title)}
              {ticket.stage ? <span className="block pt-0.5">{plain(ticket.stage)}</span> : null}
              {ticket.nextStep ? <span className="block pt-0.5 text-[var(--dim)]">接下来:{plain(ticket.nextStep)}</span> : null}
              {ticket.eta ? <span className="block pt-0.5 text-[var(--dim)]">大概 {plain(ticket.eta)}</span> : null}
            </dd>
          </div>
          <div className="flex gap-3">
            <dt className="w-16 shrink-0 font-semibold text-[var(--dim)]">确认</dt>
            <dd>
              {ticket.acceptanceLabels
                ? `${ticket.acceptanceLabels.delivery} · ${ticket.acceptanceLabels.lead} · ${ticket.acceptanceLabels.bossPhone}`
                : "主人还没在手机上看"}
            </dd>
          </div>
          {(ticket.acceptanceEvidence || ticket.passCondition) && (
            <div className="flex gap-3">
              <dt className="w-16 shrink-0 font-semibold text-[var(--dim)]">交凭据</dt>
              <dd>
                {ticket.acceptanceEvidence ? plain(ticket.acceptanceEvidence) : "没写"}
                {ticket.passCondition ? <span className="block pt-0.5 text-[var(--dim)]">算通过:{plain(ticket.passCondition)}</span> : null}
              </dd>
            </div>
          )}
          <div className="flex gap-3">
            <dt className="w-16 shrink-0 font-semibold text-[var(--dim)]">你点啥</dt>
            <dd>
              {needConfirm
                ? "行就点「行」,不行就点「不行」,最好在下面写清哪不行。"
                : isProposal
                  ? "点「就这么干」就开干,点「不要了」就算了。"
                  : ticket.status === "卡住"
                    ? "它卡住了,看下面卡在哪。你能定的,在下面说一句。"
                    : ticket.status === "完成"
                      ? "不用点,已经干完了。"
                      : "不用点,等着就行。想改,在下面说一句。"}
            </dd>
          </div>
        </dl>
      </div>

      {needConfirm && (
        <div className="mt-3 rounded-2xl p-4"
          style={{ background: "color-mix(in srgb, var(--red) 8%, transparent)" }}>
          <p className="text-[13px] font-semibold" style={{ color: "var(--red)" }}>
            {isBoss ? "想写一句再点行/不行,或直接说:" : "等主人看;要说话用下面这个框:"}
          </p>
          {canWrite ? (
            <>
              <div className="pt-3">{noteInput}</div>
              {sendInstructionBtn}
            </>
          ) : (
            <p className="pt-2 text-[13px] text-[var(--dim)]">等主人点行或不行。</p>
          )}
        </div>
      )}

      {isProposal && (
        <div className="mt-3 rounded-2xl p-4" style={{ border: "1.5px dashed var(--orange)" }}>
          <p className="text-[13px] font-semibold" style={{ color: "var(--orange)" }}>
            @{ticket.proposalBy ?? "?"} 提议的
            {ticket.needsBossApproval ? " · 等你定" : " · 等小助手定"}
          </p>
          {ticket.proposalReason && (
            <p className="pt-1 text-[15px] leading-relaxed">{plain(ticket.proposalReason)}</p>
          )}
          {canWrite && (
            <>
              <div className="pt-3">{noteInput}</div>
              {sendInstructionBtn}
            </>
          )}
        </div>
      )}

      {(needConfirm || isProposal) && notesSection}

{/* 目标/现在/下一步已在顶部说明块,不再重复一遍 */}
      {ticket.status === "卡住" && (
        <div className="mt-3 rounded-2xl p-3.5" style={{ background: "color-mix(in srgb, var(--red) 10%, transparent)" }}>
          <p className="text-[13px] font-semibold" style={{ color: "var(--red)" }}>卡住了</p>
          <p className="pt-1 text-[13px] leading-relaxed">卡在哪:{plain(ticket.blockerWhere)}</p>
          <p className="text-[13px] leading-relaxed">试过了:{plain(ticket.blockerTried)}</p>
          <p className="text-[13px] leading-relaxed">需要:{plain(ticket.blockerNeed)}</p>
        </div>
      )}

      {!needConfirm && !isProposal && canWrite && (
        <div className="mt-4 rounded-2xl bg-[var(--fill)] p-3.5">
          <h3 className="pb-2 text-[13px] font-semibold text-[var(--dim)]">
            跟 @{ticket.ownerName ?? "小助手"} 说一句
          </h3>
          {noteInput}
          {sendInstructionBtn}
        </div>
      )}

      {!needConfirm && !isProposal && notesSection}

      {canWrite && (
        <div className="flex items-center gap-4 pt-3">
          <button type="button" disabled={favorite.isPending}
            onClick={() => favorite.mutate()}
            aria-label={ticket.favorite ? "不收藏了" : "收藏"}
            className="press text-[13px] font-medium text-[var(--accent)] disabled:opacity-50">
            {ticket.favorite ? "★ 已收藏" : "☆ 收藏"}
          </button>
          {isBoss && !isProposal && ticket.status !== "已否决" && ticket.status !== "完成" && (
            <button type="button" disabled={veto.isPending}
              onClick={() => veto.mutate()}
              className="press text-[13px] font-medium text-[var(--dim)] disabled:opacity-50">
              不要这件活了
            </button>
          )}
        </div>
      )}

        <div className="pb-2">
{/* 同上,顶部说明块已讲清 */}
          {ticket.caveat && ticket.caveat !== "无" && (
            <p className="pt-2 text-[13px] font-medium" style={{ color: "var(--orange)" }}>注意:{plain(ticket.caveat)}</p>
          )}
          {canWrite && ACTIVE_CARD.includes(ticket.status) && (
            <div className="flex flex-wrap items-center gap-2 pt-3">
              {!ticket.isPrimary && (
                <button type="button" disabled={setPrimary.isPending}
                  onClick={() => setPrimary.mutate()}
                  className="press rounded-full px-4 py-2 text-[14px] font-semibold text-white disabled:opacity-50"
                  style={{ background: "var(--accent)" }}>这件是总的活</button>
              )}
              {projects.length > 0 && (
                <>
                  <select aria-label="归到项目" className={`${inputCls} min-w-0 flex-1`} value={assignTo}
                    onChange={(e) => setAssignTo(e.target.value)}>
                    <option value="">还没归到项目</option>
                    {projects.map((pr) => (
                      <option key={pr.id} value={pr.id}>{plain(pr.title)}</option>
                    ))}
                  </select>
                  <button type="button" disabled={assign.isPending || assignTo === (ticket.projectId?.toString() ?? "")}
                    onClick={() => assign.mutate()}
                    className="press rounded-full bg-[var(--fill)] px-4 py-2 text-[14px] font-semibold text-[var(--accent)] disabled:opacity-40">
                    放进去
                  </button>
                </>
              )}
            </div>
          )}
          {ticket.milestones.length > 0 && (
            <div className="mt-4">
              <h3 className="text-[13px] font-semibold text-[var(--dim)]">干完要对上的几条</h3>
              <ul className="mt-2 space-y-1.5">
                {ticket.milestones.map((m) => (
                  <li key={m.label} className="flex items-start gap-2 rounded-xl bg-[var(--fill)] px-3 py-2">
                    <span aria-hidden className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white"
                      style={{ background: m.done && m.evidence ? "var(--green)" : "var(--faint)" }}>
                      {m.done && m.evidence ? "✓" : ""}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[14px] font-medium">{plain(m.label)}</span>
                      {m.evidence && <span className="block truncate text-[12px] text-[var(--dim)]">{plain(m.evidence)}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {pending.length > 0 && (
            <div className="mt-4">
              <h3 className="text-[13px] font-semibold text-[var(--dim)]">等着换人干</h3>
              {pending.map((h) => (
                <div key={h.id} className="mt-2 rounded-2xl bg-[var(--fill)] p-3.5">
                  <p className="text-[13px] leading-relaxed">
                    @{h.fromKey} → @{h.toKey}:{plain(h.need)}
                    {h.blocker ? `;卡在哪:${plain(h.blocker)}` : ""}{h.deadline ? `;${h.deadline} 前` : ""}
                  </p>
                  {canWrite && (
                    <>
                      <input {...FIELDS.respondHandoff.note} aria-label="回一句" className={`${inputCls} mt-2`}
                        placeholder="不接要说清为什么;接可以不写"
                        value={respondNote} onChange={(e) => setRespondNote(e.target.value)} />
                      <div className="flex gap-2 pt-2">
                        <button type="button" disabled={respond.isPending}
                          onClick={() => respond.mutate({ id: h.id, memberKey: h.toKey, action: "认领" })}
                          className="press flex-1 rounded-full py-2 text-[14px] font-semibold text-white disabled:opacity-50"
                          style={{ background: "var(--accent)" }}>我来干</button>
                        <button type="button" disabled={respond.isPending}
                          onClick={() => respond.mutate({ id: h.id, memberKey: h.toKey, action: "拒绝" })}
                          className="press flex-1 rounded-full bg-[var(--surface)] py-2 text-[14px] font-semibold text-[var(--red)] disabled:opacity-50">不接</button>
                        <button type="button" disabled={respond.isPending}
                          onClick={() => respond.mutate({ id: h.id, memberKey: "lead", action: "超时回小助手" })}
                          className="press flex-1 rounded-full bg-[var(--surface)] py-2 text-[14px] font-semibold text-[var(--dim)] disabled:opacity-50">让小助手安排</button>
                      </div>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
          {canWrite && !["冻结", "完成", "取消", "已否决"].includes(ticket.status) && (
            <form className="mt-4 space-y-2 rounded-2xl bg-[var(--fill)] p-3.5"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                if (!handoffNeed.trim()) { setNotice("写清让接手的人干什么。"); return; }
                doHandoff.mutate();
              }}>
              <h3 className="text-[13px] font-semibold text-[var(--dim)]">换人干</h3>
              <select aria-label="换谁干" className={inputCls} value={handoffTo}
                onChange={(e) => setHandoffTo(e.target.value)}>
                <option value="">小助手挑人</option>
                {members.filter((m) => m.kind === "Muse" && m.status === "在职" && m.key !== ticket.ownerKey)
                  .map((m) => (
                    <option key={m.key} value={m.key}>
                      @{m.name} · {plain(m.role)}{m.capabilities.length ? ` · ${plain(m.capabilities.join("/"))}` : ""}
                    </option>
                  ))}
              </select>
              <input {...FIELDS.handoffTicket.need} aria-label="让接手的人干什么" className={inputCls}
                placeholder="让接手的人干什么(必填)"
                value={handoffNeed} onChange={(e) => setHandoffNeed(e.target.value)} />
              <button type="submit" disabled={doHandoff.isPending}
                className="press w-full rounded-full py-2.5 text-[15px] font-semibold text-white disabled:opacity-50"
                style={{ background: "var(--accent)" }}>就这么换</button>
            </form>
          )}
          {ticket.events.length > 0 && (
            <div className="mt-4">
              <h3 className="text-[13px] font-semibold text-[var(--dim)]">记录</h3>
              <ul className="mt-2 space-y-1.5">
                {ticket.events.map((e) => (
                  <li key={e.id} className="rounded-xl bg-[var(--fill)] px-3 py-2 text-[13px] leading-relaxed">
                    <span className="font-semibold">{plain(e.kind)}</span>
                    <span className="text-[var(--faint)]">{e.progress !== null && e.progress > 0 ? ` · ${e.progress}%` : ""} · {fmtTime(e.createdAt)}</span>
                    <span className="block">{plain(e.summary)}</span>
                    {e.reason && <span className="block text-[12px] text-[var(--dim)]">为什么:{plain(e.reason)}</span>}
                    {canWrite && (isBoss || meKey === "lead") && (
                      <button type="button" disabled={rollback.isPending}
                        onClick={() => rollback.mutate(e.id)}
                        aria-label="回到这条之前"
                        className="press mt-1 text-[12px] font-semibold text-[var(--accent)]">
                        恢复到这条之前
                      </button>
                    )}
                    {e.caveat && e.caveat !== "无" && <span className="block text-[12px]" style={{ color: "var(--orange)" }}>注意:{plain(e.caveat)}</span>}
                    {e.evidence && <span className="block truncate text-[12px] text-[var(--dim)]">{plain(e.evidence)}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
      )}
    </Sheet>
  );
}

// 已读回执(v38 主人定):Muse 再多也不逐人列名,默认一行汇总
// 「✓已回 N · 已读 N · 未看 M(未送达 K)」不换行,点开才看
// 明细名单与时间;未送达只标人数,不逐人标。
type Delivery = {
  memberKey: string;
  memberName: string;
  status: string;
  mentioned: boolean;
  readAt: string | null;
  replied: boolean;
};
const EMPTY_LIST: never[] = [];
function ReadReceiptInner({
  deliveries,
  mine,
  warnMentioned,
  targetKeys,
  forwardTier,
}: {
  deliveries: Delivery[];
  mine: boolean;
  warnMentioned: boolean;
  targetKeys?: string[];
  forwardTier?: string;
}) {
  const [open, setOpen] = useState(false);
  if (deliveries.length === 0) return null;
  const replied = deliveries.filter((d) => d.replied);
  const read = deliveries.filter((d) => d.status === "已读" && !d.replied);
  const unseen = deliveries.filter((d) => d.status !== "已读" && !d.replied);
  // 未送达只算实际快转目标(v48):P2/只@小助手时非目标 peer
  // 没收到快转是定向设计,不标未送达误导成快转失败。
  const isTarget = (d: Delivery) =>
    forwardTier !== "P2" &&
    (targetKeys === undefined || targetKeys.includes(d.memberKey));
  const undelivered = unseen.filter(
    (d) => d.status === "待送达" && d.memberKey !== "lead" && d.memberKey !== "boss" && isTarget(d),
  ).length;
  const parts: string[] = [];
  if (replied.length > 0) parts.push(`✓已回 ${replied.length}`);
  if (read.length > 0) parts.push(`已读 ${read.length}`);
  if (unseen.length > 0) {
    const mentionedUnseen = unseen.filter((d) => d.mentioned).length;
    parts.push(
      warnMentioned && mentionedUnseen > 0
        ? `⚠被@还没回 ${mentionedUnseen}${unseen.length > mentionedUnseen ? ` · 还没看 ${unseen.length - mentionedUnseen}` : ""}${undelivered > 0 ? `(没送到 ${undelivered})` : ""}`
        : `${forwardTier === "P2" ? "不用马上转发·回头能看到 · " : ""}还没看 ${unseen.length}${undelivered > 0 ? `(没送到 ${undelivered})` : ""}`,
    );
  }
  if (unseen.length === 0 && (read.length > 0 || replied.length > 0)) parts.push("都看过了");
  if (parts.length === 0) return null;
  const detail = [
    replied.length > 0 && `✓已回:${replied.map((d) => d.memberName).join("、")}`,
    read.length > 0 &&
      `已读:${read.map((d) => (d.readAt ? `${d.memberName} ${fmtClock(d.readAt)}` : d.memberName)).join("、")}`,
    unseen.length > 0 &&
      `${warnMentioned ? "⚠被@还没回" : "还没看"}:${unseen
        .map(
          (d) =>
            `${d.memberName}${d.status === "待送达" && d.memberKey !== "lead" && d.memberKey !== "boss" && isTarget(d) ? "(没送到)" : ""}${d.mentioned ? "(@)" : ""}`,
        )
        .join("、")}`,
  ].filter(Boolean) as string[];
  return (
    <div className={mine ? "pr-10 text-right" : "pl-10"}>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`谁看过了:${parts.join("、")},点${open ? "收起" : "开看谁看过谁没看"}`}
        onClick={() => setOpen((v) => !v)}
        className="btn-compact press inline-block h-[18px] max-w-full truncate align-top text-[11px] leading-[18px] whitespace-nowrap"
        style={{ color: warnMentioned ? "var(--red)" : "var(--faint)" }}
      >
        {parts.join(" · ")}
        <span aria-hidden>{open ? " ▾" : " ›"}</span>
      </button>
      {open && (
        <p
          className="fade-in pt-0.5 text-[11px] leading-4 break-words"
          style={{ color: warnMentioned ? "var(--red)" : "var(--faint)" }}
        >
          {detail.join(" · ")}
        </p>
      )}
    </div>
  );
}

const ReadReceipt = memo(ReadReceiptInner, (a, b) =>
  a.mine === b.mine && a.warnMentioned === b.warnMentioned &&
  a.forwardTier === b.forwardTier &&
  (a.targetKeys ?? []).join(",") === (b.targetKeys ?? []).join(",") &&
  a.deliveries.length === b.deliveries.length &&
  a.deliveries.every((d, i) => {
    const o = b.deliveries[i];
    return !!o && d.memberKey === o.memberKey && d.status === o.status &&
      d.replied === o.replied && d.mentioned === o.mentioned && d.readAt === o.readAt;
  }));

// v63 节点小字行(主人:节点和卡混在一起了):群聊三层分开——
// 气泡是人说话,节点/备注/指令是系统小字行(一行、色点分类、
// 带【项目】签),任务卡只在全流程/项目页。连续节点成组折叠,
// 重复的只留一条×N,点开看全文和对应卡。
type SyncInfo = { label: string; color: string; project: string | null; text: string; ticketId: number | null };
function syncInfo(m: ChatMessage): SyncInfo {
  let body = m.body.trim();
  let project: string | null = null;
  const pm = body.match(/^【([^】]{1,30})】\s*/);
  if (pm) { project = pm[1] ?? null; body = body.slice(pm[0].length); }
  const old = body.match(/^「([^」]{1,30})」\s*/);
  if (!project && old && /(节点|完成|状态|创建)/.test(body)) {
    project = old[1] ?? null;
  }
  const kickoff = body.match(/^开工登记「([^」]{1,30})」[:：]?\s*/);
  if (!project && kickoff) {
    project = kickoff[1] ?? null;
    body = `开工:${body.slice(kickoff[0].length)}`;
  }
  const ticketMatch = body.match(/(?:任务卡|卡)#(\d+)/);
  const ticketId = ticketMatch ? Number(ticketMatch[1]) : null;
  let label = "进度";
  let color = "var(--accent)";
  if (/^(指令|备注)/.test(body) || /备注待处理|指令待处理|备注催办/.test(body)) {
    label = body.startsWith("指令") ? "交代" : "备注"; color = "var(--orange)";
  } else if (/^开工/.test(body)) {
    // 开工行正文里提到卡住/拦截也不误标,先认行首。
    label = "开工"; color = "var(--accent)";
  } else if (/^(卡住|催节点|催办|拦截)/.test(body) || /需主人拍板/.test(body)) {
    label = "卡住"; color = "var(--red)";
  } else if (/待验收/.test(body)) {
    label = "等你看"; color = "var(--orange)";
  } else if (/里程碑/.test(body)) {
    // 完成某个里程碑不是卡完成,50% 的节点不许标「完成」。
    label = "干完一步"; color = "var(--accent)";
  } else if (/^(完成|已完成)\s*[·:：]/.test(body) || /主人确认通过|验收通过/.test(body)) {
    label = "完成"; color = "var(--green)";
  } else if (/已接单认领|认领/.test(body)) {
    label = "接了"; color = "var(--accent)";
  } else {
    const m = body.match(/^(分工|节点|进度|创建|状态|交接|批准|否决|冻结|打断|更正|置顶)/);
    const plainLabel: Record<string, string> = { 分工: "分工", 节点: "进度", 进度: "进度", 创建: "新活", 状态: "进度", 交接: "换人干", 批准: "同意了", 否决: "不要了", 冻结: "先停", 打断: "插话改", 更正: "改一下", 置顶: "放最上面" };
    label = plainLabel[m?.[1] ?? ""] ?? "进度";
    color = "var(--accent)";
  }
  return { label, color, project, text: body, ticketId };
}
function SyncRowGroup({ items, onOpenTicket }: {
  items: ChatMessage[]; onOpenTicket: (id: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  // v66 修刷屏(主人截图 20 条系统小字占满屏看不到人说话):
  // 连续系统行(卡住/节点/完成/备注/指令/灰条)一律合并成一条
  // 「系统动态 N条·点开看」汇总,默认收起;群聊主列表只露真人/
  // Muse 气泡+这一条汇总。重复同步同组只留最新一条标 ×N。
  const deduped: { m: ChatMessage; n: number }[] = [];
  for (const m of items) {
    const prev = deduped.find((d) => d.m.body === m.body);
    if (prev) { prev.m = m; prev.n += 1; }
    else deduped.push({ m, n: 1 });
  }
  const row = ({ m, n }: { m: ChatMessage; n: number }) => {
    const info = syncInfo(m);
    const expanded = openId === m.id;
    return (
      <div key={m.id} className="px-3 py-0.5">
        <button type="button" aria-expanded={expanded}
          aria-label={`${greyStatusLabel(m) ?? info.label}${info.project ? `,项目 ${plain(info.project)}` : ""}:${plain(info.text)},${expanded ? "收起" : "点开看全文"}`}
          onClick={() => setOpenId(expanded ? null : m.id)}
          className="btn-compact press mx-auto flex min-h-[24px] max-w-[94%] items-center gap-1.5 px-1 text-left text-[12px] leading-4 text-[var(--dim)]">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: info.color }} />
          <span className="shrink-0 font-semibold" style={{ color: info.color }}>{m.greyStatus ? "系统消息" : info.label}</span>
          {info.project && (
            <span className="max-w-24 shrink-0 truncate rounded-full bg-[var(--fill)] px-1.5 py-px text-[11px] font-medium">
              {plain(info.project)}
            </span>
          )}
          <span className={expanded ? "min-w-0 whitespace-pre-line" : "min-w-0 truncate"}>
            {plain(expanded ? info.text : info.text.split(/[;；](证据|保留)[:：]/)[0])}
            {n > 1 ? ` ×${n}` : ""}
          </span>
          <span className="shrink-0 text-[11px] text-[var(--faint)]">{fmtClock(m.createdAt)}</span>
        </button>
        {expanded && info.ticketId !== null && (
          <div className="flex justify-center pt-0.5 pb-1">
            <button type="button" onClick={() => onOpenTicket(info.ticketId as number)}
              aria-label="打开这件活"
              className="btn-compact press rounded-full bg-[var(--fill)] px-3 py-1 text-[12px] font-semibold text-[var(--accent)]">
              打开这件活 ›
            </button>
          </div>
        )}
      </div>
    );
  };
  // 默认收起成一条汇总,不露系统行正文——首屏先看到人说话,
  // 想看细节再点开逐条看。
  if (!open) {
    const last = deduped[deduped.length - 1];
    if (!last) return null;
    const info = syncInfo(last.m);
    const total = items.length;
    return (
      <div className="px-3 py-1">
        <button type="button" aria-expanded={false}
          aria-label={`系统消息 ${total} 条,点开看`}
          onClick={() => setOpen(true)}
          className="btn-compact press mx-auto flex min-h-[26px] max-w-[94%] items-center gap-1.5 rounded-full bg-[var(--fill)] px-3 text-left text-[12px] leading-4 text-[var(--dim)]">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: info.color }} />
          <span className="shrink-0 font-semibold">系统消息 {total} 条 · 点开看</span>
          <span aria-hidden className="shrink-0">▸</span>
        </button>
      </div>
    );
  }
  return (
    <div>
      <div className="px-3 pt-1 text-center">
        <button type="button" aria-expanded onClick={() => setOpen(false)}
          aria-label={`系统消息 ${items.length} 条,收起`}
          className="btn-compact press text-[12px] font-semibold text-[var(--dim)]">
          系统消息 {items.length} 条 ▾ 收起
        </button>
      </div>
      {deduped.map(row)}
    </div>
  );
}

// v63 全流程(主人四问):多项目并行各一条,不挤成一条分不清;
// 完成按分工卡算——主卡先标完成分工卡没完,明说还没完,阶段点
// 不全绿、百分比不100%。点开只看这个项目的分工+节点时间线,
// 节点和卡分两段,不混。卡只在这里和项目页出现,群聊里只有
// 消息气泡和节点小字行。
type FlowGroup = {
  key: string; title: string; main: Ticket; sibs: Ticket[]; agg: FlowAgg;
  updatedAt: number;
};
function flowGroups(tickets: Ticket[]): FlowGroup[] {
  const byProject = new Map<string, Ticket[]>();
  for (const t of tickets) {
    if (t.status === "提案") continue;
    // v67:未协作/已搁置项目的卡不进群聊汇总条与全流程。
    if (!ticketVisible(t)) continue;
    // 顶栏只数真项目:未归项目的散卡不冒充并行项目(管理页可查),
    // 并行数与项目页未完成口径对得上。
    if (t.projectId === null) continue;
    const key = `p-${t.projectId}`;
    const list = byProject.get(key) ?? [];
    list.push(t);
    byProject.set(key, list);
  }
  const groups: FlowGroup[] = [];
  for (const [key, list] of byProject) {
    // 未归项目的散卡:只露主卡/活跃卡,不把历史散卡全堆上顶栏。
    const main = list.find((t) => t.isPrimary)
      ?? list.slice().sort((a, b) => a.id - b.id)[0];
    if (!main) continue;
    const sibs = list.slice().sort((a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary) || a.id - b.id);
    const agg = flowAggregate(sibs);
    const updatedAt = Math.max(...sibs.map((t) => new Date(t.updatedAt).getTime()));
    // 顶栏只数未完成项目,与项目页「未完成」同一口径:已完成
    // 不算在跑(完成消息在群聊小字行里),假完成仍算未完成。
    if (agg.activeN === 0) continue;
    groups.push({
      key,
      title: main.projectTitle ?? main.title,
      main, sibs, agg, updatedAt,
    });
  }
  // 等确认/卡住的最上,其次进行中,刚完成沉底;同级最近更新在前。
  return groups.sort((a, b) =>
    Number(b.agg.needBossN + b.agg.blockedN > 0) - Number(a.agg.needBossN + a.agg.blockedN > 0) ||
    Number(a.agg.allDone) - Number(b.agg.allDone) ||
    b.updatedAt - a.updatedAt);
}
function flowStages(g: FlowGroup): { label: string; state: "done" | "now" | "todo" }[] {
  const { agg } = g;
  const labels = ["开工", "分活", "正在干", "你看看", "干完"];
  // 单调推进:走到哪一步,前面全部打勾,不跳步(只有主卡的项目
  // 分工步自动算过,不出现执行打勾分工未完)。
  const nowIdx = agg.allDone ? 4
    : agg.needBossN > 0 ? 3
    : agg.activeN > 0 ? 2
    : 1;
  return labels.map((label, i) => ({
    label,
    state: (agg.allDone || i < nowIdx ? "done" : i === nowIdx ? "now" : "todo") as "done" | "now" | "todo",
  }));
}
function flowConclusion(g: FlowGroup): string {
  const { agg } = g;
  // v69 三态:干完了等你确认(只有需主人拍板)/正在干/已完成。
  if (agg.state === "已完成") return "都干完了。";
  if (agg.state === "干完了等你确认")
    return `干完了 ${agg.needBossN} 件,你看看行不行:点开点「行」或「不行」。`;
  if (agg.blockedN > 0) return `正在干,有 ${agg.blockedN} 件卡住了:点开看卡在哪。`;
  return `正在干:干完 ${agg.doneN}/${agg.totalN} 件${agg.reviewN > 0 ? `,${agg.reviewN} 件等小助手看` : ""},不用你操心。`;
}

function FlowBar({
  tickets, members, onOpenTicket,
}: {
  tickets: Ticket[]; unresolved: Ticket[]; members: Member[];
  onOpenTicket: (id: number) => void;
}) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  // v67(主人截图定版):汇总条改成顶栏功能按钮,跟查看群员一样——
  // 图标按钮带等确认角标,点开弹层看协作项目列表;群聊里不再有
  // 汇总条占位。只显示主人让协作的项目,搁置不显示(flowGroups 已滤)。
  const [listOpen, setListOpen] = useState(false);
  const groups = flowGroups(tickets);
  const open = groups.find((g) => g.key === openKey) ?? null;
  const needBossTotal = groups.reduce((n, g) => n + g.agg.needBossN, 0);
  const waitBossN = groups.filter((g) => g.agg.state === "干完了等你确认").length;
  const doingN = groups.filter((g) => g.agg.state === "正在干").length;
  // 角标只数需主人拍板的:其余正在干不用他操心,不挂红点催他。
  const badgeN = needBossTotal;
  const actorName = (key: string | null) =>
    (key && (members.find((m) => m.key === key)?.name ?? MEMBER_NAME[key])) || "系统";
  const events = open
    ? open.sibs
        .flatMap((t) => t.events.map((e) => ({ ...e, ticketId: t.id, ticketTitle: t.title })))
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
        .slice(-40)
    : [];
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-expanded={listOpen}
        onClick={() => setListOpen(true)}
        aria-label={groups.length === 0
          ? "一起干的项目:还没有,点开看"
          : `一起干的项目 ${groups.length} 个:${waitBossN} 个等你看,${doingN} 个正在干,点开看`}
        className="press relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--dim)]">
        <span className="scale-[0.72]"><Icon name="projects" /></span>
        {badgeN > 0 && (
          <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full px-0.5 text-[10px] font-bold text-white"
            style={{ background: "var(--red)" }}>
            {badgeN}
          </span>
        )}
      </button>
      {listOpen && (
        <Sheet title={`一起干的项目 ${groups.length} 个`} onClose={() => setListOpen(false)}>
          {groups.length === 0 ? (
            <p className="py-6 text-center text-[14px] leading-relaxed text-[var(--dim)]">
              还没有一起干的项目。
              <br />你没说一起干的,不在这里显示。
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-1.5 pb-3">
                {waitBossN > 0 && (
                  <span className="rounded-full bg-[var(--red)] px-2.5 py-1 text-[12px] font-bold text-white">
                    等你看 {waitBossN} 个
                  </span>
                )}
                <span className="rounded-full bg-[var(--accent)] px-2.5 py-1 text-[12px] font-bold text-white">
                  正在干 {doingN} 个
                </span>
                <span className="text-[12px] text-[var(--dim)]">只有等你看的要你点,其余不用管</span>
              </div>
              <div className="space-y-1.5" aria-label={`一起干的 ${groups.length} 个项目`}>
          {groups.map((g) => {
            const stages = flowStages(g);
            return (
              <button
                key={g.key}
                type="button"
                onClick={() => { setListOpen(false); setOpenKey(g.key); }}
                aria-haspopup="dialog"
                aria-label={`${plain(g.title)},${flowConclusion(g)}干完 ${g.agg.pct}%,点开看谁干啥`}
                className="press w-full rounded-[16px] bg-[var(--surface)] px-3.5 py-2 text-left shadow-[0_1px_4px_rgba(0,0,0,0.08)] ring-1 ring-[var(--border)]"
              >
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">{plain(g.title)}</span>
                  {g.agg.needBossN > 0 && (
                    <span className="shrink-0 rounded-full bg-[var(--red)] px-2 py-0.5 text-[11px] font-bold text-white">
                      等你看 {g.agg.needBossN}
                    </span>
                  )}
                  {g.agg.state === "正在干" && (
                    <span className="shrink-0 rounded-full bg-[var(--fill)] px-2 py-0.5 text-[11px] font-bold text-[var(--dim)]">
                      正在干
                    </span>
                  )}
                  <span className="shrink-0 text-[14px] font-bold" style={{ color: "var(--accent)" }}>
                    {g.agg.pct}%
                  </span>
                  <span aria-hidden className="shrink-0 text-[var(--faint)]">›</span>
                </span>
                <span className="block truncate pt-0.5 text-[12px] text-[var(--dim)]">
                  {`干完 ${g.agg.doneN}/${g.agg.totalN} 件`}
                  {" · "}
                  {stages.map((st) => st.state === "done" ? `${st.label}✓` : st.state === "now" ? `${st.label}●` : st.label).join(" ")}
                </span>
              </button>
            );
          })}
              </div>
            </>
          )}
        </Sheet>
      )}
      {open && (
        <Sheet title={plain(open.title)} onClose={() => setOpenKey(null)}>
          <p className="text-[15px] leading-relaxed font-semibold">
            {flowConclusion(open)}
          </p>
          <p className="pt-1 text-[13px] leading-relaxed text-[var(--dim)]">
            {plain(open.main.goal) || "要干什么还没写清。"}
            {` 干完 ${open.agg.doneN}/${open.agg.totalN} 件,一共 ${open.agg.pct}%。`}
          </p>
          <h3 className="pt-4 text-[14px] font-bold">谁干啥</h3>
          <div className="space-y-2 pt-2">
            {open.sibs.map((t) => (
              <button key={t.id} type="button"
                onClick={() => { setOpenKey(null); onOpenTicket(t.id); }}
                aria-label={`${plain(t.title)},@${t.ownerName ?? "还没人接"} 干,${progressLabel(t)},点开看`}
                className="press w-full rounded-2xl bg-[var(--fill)] px-3.5 py-3 text-left">
                <span className="flex items-center gap-2">
                  <span aria-hidden className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[12px] font-bold text-white"
                    style={{ background: t.ownerKey ? memberColor(t.ownerKey, members) : "var(--faint)" }}>
                    {(t.ownerName ?? "?").slice(0, 1)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14px] font-semibold">
                      {plain(t.title)}
                    </span>
                    <span className="block truncate text-[12px] text-[var(--dim)]">
                      @{t.ownerName ?? "还没人接"} · {plain(t.stage || t.nextStep || t.goal) || plainStatus(t.status)}
                    </span>
                    {stageMismatch(t) && (
                      <span className="block pt-0.5 text-[12px] font-semibold" style={{ color: "var(--orange)" }}>
                        说法对不上:一边说干完了,一边还没完,等他说清
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap text-white"
                    style={{ background: t.needBoss || t.status === "待验收" ? "var(--red)" : t.status === "完成" ? "var(--green)" : TICKET_TONE[t.status] ?? "var(--dim)" }}>
                    {t.needBoss ? "等你定" : progressLabel(t)}
                  </span>
                </span>
                <span className="mt-2 block h-1.5 overflow-hidden rounded-full bg-[var(--surface)]" aria-hidden>
                  <span className="block h-full rounded-full"
                    style={{
                      width: `${t.status === "完成" || t.status === "待验收" ? 100 : (t.progress ?? 0)}%`,
                      background: t.status === "完成" ? "var(--green)" : t.status === "待验收" ? "var(--orange)" : TICKET_TONE[t.status] ?? "var(--accent)",
                    }} />
                </span>
              </button>
            ))}
          </div>
          <h3 className="pt-5 text-[14px] font-bold">干过啥</h3>
                    {events.length === 0 ? (
            <p className="pt-2 text-[13px] text-[var(--dim)]">
              还没记录。
            </p>
          ) : (
            <ol className="relative mt-3 ml-1.5 space-y-3.5 border-l-2 border-[var(--border)] pb-1" aria-label="干过啥">
              {events.map((e) => (
                <li key={`${e.ticketId}-${e.id}`} className="relative pl-5">
                  <span aria-hidden className="absolute top-1 -left-[7px] h-3 w-3 rounded-full border-2"
                    style={{
                      borderColor: "var(--surface)",
                      background: e.kind === "卡住" ? "var(--red)" : e.kind === "完成" ? "var(--green)" : "var(--accent)",
                    }} />
                  <p className="text-[12px] text-[var(--dim)]">
                    {fmtTime(e.createdAt)} · @{actorName(e.actorKey)} · {plain(e.kind)}
                    {e.progress !== null && e.progress > 0 ? ` · ${e.progress}%` : ""}
                  </p>
                  <p className="pt-0.5 text-[14px] leading-relaxed">{plain(e.summary)}</p>
                  {e.evidence && (
                    <p className="truncate text-[12px] text-[var(--dim)]">{plain(e.evidence)}</p>
                  )}
                </li>
              ))}
            </ol>
          )}
        </Sheet>
      )}
    </>
  );
}

// 群聊/管理五函数(ChatTab、GroupSettingsForm、ChatBubble、
// DynamicManage、ManageTab)于 v33 编辑时因脚本替换误伤丢失,
// 已从 v32 构建包逐字恢复逻辑并映射回原标识符(props 用 any,
// jsxAny/useStateAny 等为恢复段专用别名);行为与 v32 一致,
// 后续改这几处时逐步还原类型与变量名。
function ChatTab(props: any) {
    const { messages: e, active: t, canWrite: a, viewerSide: n, reads: l, memories: i, members: s, tickets: o, handoffs: c, notes: f, archives: v, requirementVersion: _x, ownerPresent: h, peerPresent: y, group: C, viewerMemberKey: w, presence: M, hasMoreOlder: d, loadingOlder: p, onLoadOlder: g, onMergeMessages: b, invalidate: E, onError: z, setNotice: O } = props;
    let [S, j] = useStateAny(() => {
        try {
            return localStorage.getItem("teamspace-chat-draft") ?? "";
        }
        catch {
            return "";
        }
    });
    useEffect(() => {
        try {
            if (S)
                localStorage.setItem("teamspace-chat-draft", S);
            else
                localStorage.removeItem("teamspace-chat-draft");
        }
        catch { }
    }, [S]);
    let L = useRefAny(0);
    useEffect(() => {
        // 正在输入心跳:有内容且可写时每 4 秒报一次。
        if (S.replace(/\s/g, "").length > 0 && a) {
            let m = Date.now();
            if (m - L.current >= 4000) {
                L.current = m, api.setTyping({}).catch(() => { return; });
            }
        }
    }, [S, a]);
    let [H, B] = useStateAny(null), [R, le] = useStateAny(null), [he, Ie] = useStateAny(null), Ee = s.length ? s.filter((m: any) => m.status !== "停用" && !(m.kind === "Muse" && m.status === "试用") && !(m.kind === "真人" && m.key !== "boss")).map((m: any) => ({ key: m.key, name: m.key === "peer1-muse" ? "小红的Muse" : m.name, initial: m.name.slice(0, 1), color: memberColor(m.key, s), role: `${m.kind} · ${plain(m.role)}${m.capabilities.length ? ` · ${plain(m.capabilities.join("/"))}` : ""}` })) : MEMBERS.map((m: any) => ({ ...m, key: m.key })), Xe = o.filter((m: any) => ACTIVE_CARD.includes(m.status)), ge = sortCards(o.filter(cardUnresolved)), lt = o.find((m: any) => m.id === he) ?? null, [Ce, xe] = useStateAny([]), Te = useRefAny(null), [Ve, Qe] = useStateAny(!1), [ve, be] = useStateAny(!1), [Ye, oe] = useStateAny(!1), [T, D] = useStateAny(!1), [Q, F] = useStateAny(""), [ce, A] = useStateAny(null);
    useEffect(() => {
        let m = Q.trim();
        if (!m) {
            A(null);
            return;
        }
        let N = window.setTimeout(() => { api.searchChatMessages({ query: m }).then((q: any) => A(q.results)).catch(() => A(null)); }, 300);
        return () => window.clearTimeout(N);
    }, [Q]);
    let X = async (m: any) => {
        if (D(!1), e.some((N: any) => N.id === m)) {
            li(m);
            return;
        }
        try {
            let N = await api.getChatMessages({ beforeId: m + 1, limit: 80 });
            b(N.chatMessages, N.hasMoreOlder), window.setTimeout(() => li(m), 250);
        }
        catch (N: any) {
            z(N);
        }
    }, [Ze, xt] = useStateAny(null), [st, Kt] = useStateAny(null), [k, Ae] = useStateAny(null), ue = k?.msg ?? null, _a = useRefAny(0), Eb = useCallback((m: any, N: any, q: any) => { _a.current = Date.now(), navigator.vibrate?.(10), Ae({ msg: m, x: N, y: q }); }, []);
    useEffect(() => {
        if (!k)
            return;
        let m = (N: any) => {
            if (N.key === "Escape")
                Ae(null);
        };
        return window.addEventListener("keydown", m), () => window.removeEventListener("keydown", m);
    }, [k]);
    let [pn, ai] = useStateAny("none"), [ni, nf] = useStateAny(!1), [Cb, Do] = useStateAny(0), lf = useRefAny(null), sf = useRefAny(null), rf = useRefAny(null), of = useRefAny(0), [Ab, Ob] = useStateAny(0), [za, kb] = useStateAny(!0), Cs = useRefAny(null), scrollFadeRef = useRefAny(0), _o = useRefAny(0);
    // v80 消息列表滚动层换 TanStack Virtual 官方 chat 模式
    // (主人同意,不再手写锚点):anchorTo end + followOnAppend
    // + scrollEndThreshold 80 + getItemKey 稳定 id。翻历史时
    // 新消息只提示不拽回,prepend 更早记录位置稳定,都在
    // virtualizer 内核里,不靠手写弹簧/锚点补位。
    const zaRef = useRefAny(true);
    const virtualizerRef = useRefAny(null);
    const rowsRef = useRefAny([]);
    // v81 修底部大块空白:旧 padEnd=220(148+clear)把导航高
    // 重复算了一遍,最新消息离输入框多出约80px空白。实际
    // 输入框顶边距底 = 12(bottom-3)+clear-4(translate)+48
    // (框高)=56+clear,再加12间距=68+clear(键盘收起140)。
    const [padEnd, setPadEnd] = useStateAny(180);
    // v81 顶栏浮层:列表全高,首行占位=实测顶栏高+浮条高+12,
    // 消息滚到顶不被毛玻璃盖住;锚底不受影响。
    const [padStart, setPadStart] = useStateAny(64);
    useEffect(() => {
        if (!t) return;
        const measure = () => {
            // v81 底部占位实测:列表底到输入框顶的距离+12,
            // 安全区/键盘/导航高度全含在实测里,不再公式猜。
            const list = document.querySelector('[aria-label="群聊消息列表"]');
            const form = document.querySelector(".chat-page form");
            if (list && form) {
                const nextEnd = Math.round(Math.min(280, Math.max(68,
                    list.getBoundingClientRect().bottom - form.getBoundingClientRect().top + 12)));
                setPadEnd((prev: any) => Math.abs(prev - nextEnd) >= 2 ? nextEnd : prev);
            }
            const header = document.querySelector(".chat-page > header.header-edge");
            const bars = document.querySelector(".chat-page > .chat-body > div:first-child");
            const next = Math.round((header?.getBoundingClientRect().height ?? 46) +
                ((bars?.getBoundingClientRect().height ?? 0) > 0 ? (bars?.getBoundingClientRect().height ?? 0) + 10 : 0) + 12);
            setPadStart((prev: any) => Math.abs(prev - next) >= 2 ? next : prev);
        };
        measure();
        const id = window.setInterval(measure, 2000);
        window.addEventListener("resize", measure);
        return () => { window.clearInterval(id); window.removeEventListener("resize", measure); };
    }, [t]);
    const initialMaxRef = useRefAny(null);
    if (initialMaxRef.current === null && e.length > 0)
        initialMaxRef.current = e[e.length - 1]?.id ?? 0;
    const oa = (smooth: any = true) => {
        zaRef.current = true;
        kb(true);
        virtualizerRef.current?.scrollToEnd({ behavior: smooth ? "smooth" : "instant" });
    };
    const oaIfNear = () => { if (zaRef.current) oa(false); };
    const li = useCallback((m: any) => {
        const idx = rowsRef.current.findIndex((r: any) => r.type === "msg" && r.m.id === m);
        if (idx >= 0)
            virtualizerRef.current?.scrollToIndex(idx, { align: "center", behavior: "smooth" });
        else
            document.getElementById(`chat-msg-${m}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, []);
    useEffect(() => {
        _o.current = e.length;
    }, [e.length]);
    let zo = useMutationAny({
        mutationFn: async (m: any) => {
            if (st && !m.pending)
                return api.editChatMessage({ id: st.id, body: m.text });
            let N = m.pending ?? { body: m.text, at: Date.now(), clientMsgId: `c-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, quoteId: Ze?.id ?? null, mentions: Ee.filter((q: any) => m.text.includes(`@${q.name}`)).map((q: any) => q.key).concat(m.text.includes("@全体") ? ["all"] : []), interruptCat: H, ticketId: R };
            return api.postChatMessage({ body: N.body, replyToId: N.quoteId, mentions: N.mentions, interruptCategory: N.interruptCat, ticketId: N.ticketId, clientMsgId: N.clientMsgId });
        }, onMutate: (m: any) => {
            if (st && !m.pending)
                return;
            if (m.pending)
                xe((N: any) => N.map((q: any) => q.clientMsgId === m.pending?.clientMsgId ? { ...q, failed: !1, at: Date.now() } : q));
            else {
                let N = { body: m.text, at: Date.now(), clientMsgId: `c-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`, quoteId: Ze?.id ?? null, mentions: Ee.filter((q: any) => m.text.includes(`@${q.name}`)).map((q: any) => q.key).concat(m.text.includes("@全体") ? ["all"] : []), interruptCat: H, ticketId: R };
                m.pending = N, xe((q: any) => [...q, N]);
            }
            j(""), xt(null), Kt(null), B(null), le(null), ai("none"), window.setTimeout(() => oa(), 30);
        }, onSuccess: (_m: any, N: any) => {
            if (O(""), N.pending)
                xe((q: any) => q.filter((ee: any) => ee.clientMsgId !== N.pending?.clientMsgId));
            E(), window.setTimeout(() => oaIfNear(), 60);
        }, onError: (m: any, N: any) => {
            if (N.pending)
                xe((q: any) => q.map((ee: any) => ee.clientMsgId === N.pending?.clientMsgId ? { ...ee, failed: !0 } : ee)), O("没发出去,点红色气泡旁「重发」。");
            else
                j(N.text), z(m);
        }
    });
    useEffect(() => {
        if (Ce.length === 0)
            return;
        xe((m: any) => m.filter((N: any) => N.failed || !e.some((q: any) => !q.byMuse && q.body === N.body && new Date(q.createdAt).getTime() >= N.at - 1e4)));
    }, [e]);
    let cf = (m: any) => useMutationAny({ mutationFn: m, onSuccess: E, onError: z }), Db = cf((m: any) => api.recallChatMessage({ id: m })), uf = useMutationAny({ mutationFn: (m: any) => api.retryFormalForward({ id: m }), onSuccess: (m: any) => { O(m.alreadyForwarded ? "已经发到对方那边了。" : "已经催了再发一次,对方确认收到后红字自己消失。"), E(); }, onError: z }), _b = cf((m: any) => api.pinChatMessage({ id: m })), df = useMutationAny({ mutationFn: (m: any) => api.toggleReaction(m), onSuccess: E, onError: z }), onReactionStable = useCallback((id: any, emoji: any) => df.mutate({ id, emoji }), []), ff = useMutationAny({ mutationFn: async (m: any) => { let { dataBase64: N, mimeType: q } = await fileToBase64(m); return api.uploadChatAttachment({ name: m.name, mime: q || m.type || "application/octet-stream", dataBase64: N, caption: S.trim(), replyToId: Ze?.id ?? null, mentions: Ee.filter((ee: any) => S.includes(`@${ee.name}`)).map((ee: any) => ee.key) }); }, onSuccess: () => { j(""), xt(null), ai("none"), O(""), E(), window.setTimeout(() => oaIfNear(), 60); }, onError: z }), Ro = (m: any) => {
        if (!m)
            return;
        if (m.size > 6291456) {
            O("附件太大了,控制在 6MB 内。");
            return;
        }
        ff.mutate(m);
    }, zb = async () => {
        if (ni) {
            lf.current?.stop();
            return;
        }
        try {
            let m = await navigator.mediaDevices.getUserMedia({ audio: !0 }), N = new MediaRecorder(m), q: any = [];
            N.ondataavailable = (ee: any) => {
                if (ee.data.size > 0)
                    q.push(ee.data);
            }, N.onstop = () => {
                m.getTracks().forEach((Ke: any) => Ke.stop()), nf(!1), Do(0);
                let ee = new Blob(q, { type: N.mimeType || "audio/webm" });
                if (ee.size > 0) {
                    let Ke = ee.type.includes("mp4") ? "m4a" : ee.type.includes("ogg") ? "ogg" : "webm";
                    Ro(new File([ee], `语音-${new Date().toLocaleTimeString("zh-CN", { hour12: !1 }).replaceAll(":", "")}.${Ke}`, { type: ee.type }));
                }
            }, lf.current = N, N.start(), nf(!0), Do(0);
        }
        catch {
            O("麦克风没开成,检查浏览器权限再试。");
        }
    };
    useEffect(() => {
        if (!ni)
            return;
        let m = window.setInterval(() => Do((N: any) => N + 1), 1000);
        return () => window.clearInterval(m);
    }, [ni]);
    let In = e[e.length - 1]?.id ?? 0;
    useEffect(() => {
        if (!t || !za || In === 0 || In <= of.current)
            return;
        if (of.current = In, Ob(In), a)
            api.markChatRead({ upToId: In }).catch(() => { return; });
    }, [t, za, In, a]);
    let pf = za ? 0 : e.filter((m: any) => m.id > Ab && m.origin !== "sync" && !m.greyStatus).length, mn = e.filter((m: any) => m.pinned && !m.recalled), [Rb, Ub] = useStateAny(0), ii = mn.length ? mn[Rb % mn.length] : void 0, mf = Q.trim() ? e.filter((m: any) => m.origin !== "sync" && !m.recalled && m.body.toLowerCase().includes(Q.trim().toLowerCase())).slice(-30).reverse() : [], Uo = /@([^\s@]*)$/.exec(S)?.[1], As = Uo === void 0 ? [] : [..."全体".includes(Uo) ? [{ key: "all", name: "全体", initial: "全", color: "var(--red)", role: "所有成员" }] : [], ...Ee.filter((m: any) => m.name.toLowerCase().includes(Uo.toLowerCase()))], hf = (m: any) => { j((N: any) => N.replace(/@[^\s@]*$/, `@${m.name} `)), Te.current?.focus(); }, Os = (m: any) => e.find((N: any) => N.replyToId === m.id && N.origin !== "sync" && !N.recalled), Wn = e.filter((m: any) => m.origin !== "sync" && m.byOwner && !m.byMuse).filter((m: any) => !Os(m) && Date.now() - new Date(m.createdAt).getTime() < 3600000), si = Wn[Wn.length - 1], ri = e.filter((m: any) => m.origin !== "sync" && !m.byMuse && !m.recalled && !m.formalForwarded && m.forwardTier !== "P2" && l.peer < m.id && Date.now() - new Date(m.createdAt).getTime() > 30000 && Date.now() - new Date(m.createdAt).getTime() < 900000), Hb = ri[ri.length - 1], ks = si ?? Hb, Ds = (m: any) => { let N = Math.max(1, Math.round((Date.now() - new Date(m.createdAt).getTime()) / 1000)); return N < 120 ? `等了 ${N} 秒` : `等了 ${Math.round(N / 60)} 分钟`; }, [, jb] = useStateAny(0), hn = [...e].reverse().find((m: any) => m.origin !== "sync" && !m.byMuse), Pn = !!(Ce.length > 0 || hn && hn.replyTriggered && !Os(hn) && Date.now() - new Date(hn.createdAt).getTime() < 300000), Ra = (() => {
        if (!Pn)
            return null;
        if (hn?.claimedBy)
            return hn.claimedBy;
        let m = Ce[Ce.length - 1]?.body ?? "", N = Ee.find((Ke: any) => m.includes(`@${Ke.name}`) && (s.find((It: any) => It.key === Ke.key)?.kind === "Muse" || Ke.key === "lead" || Ke.key === "peer1-muse"));
        if (N)
            return N.key;
        if (Ce.length > 0 && /@/.test(m))
            return null;
        let q = hn?.mentions ?? [], ee = q.find((Ke: any) => s.find((It: any) => It.key === Ke)?.kind === "Muse" || Ke === "lead" || Ke === "peer1-muse");
        if (ee)
            return ee;
        if (q.length > 0)
            return null;
        return "lead";
    })(), gf = Ra ? Ee.find((m: any) => m.key === Ra) ?? { key: Ra, name: MEMBER_NAME[Ra] ?? Ra, initial: (MEMBER_NAME[Ra] ?? Ra).slice(0, 1), color: memberColor(Ra, s), role: "" } : null, vf = M.find((m: any) => m.typing && m.memberKey !== w), bf = vf ? Ee.find((m: any) => m.key === vf.memberKey) ?? null : null, Ua = bf ?? gf, Ho = Pn && gf !== null || bf !== null;
    // Keyboard frames:底部预留随键盘收缩(paddingEnd),在底部
    // 时 scrollToEnd 跟随输入框,翻历史时不动滚动位置。
    useEffect(() => {
        if (!t)
            return;
        let onKbFrame = () => {
            const list = document.querySelector('[aria-label="群聊消息列表"]');
            const form = document.querySelector(".chat-page form");
            if (list && form) {
                const next = Math.round(Math.min(280, Math.max(68,
                    list.getBoundingClientRect().bottom - form.getBoundingClientRect().top + 12)));
                setPadEnd((prev: any) => Math.abs(prev - next) >= 4 ? next : prev);
            }
            if (zaRef.current)
                requestAnimationFrame(() => virtualizerRef.current?.scrollToEnd({ behavior: "instant" }));
        };
        window.addEventListener("kb-frame", onKbFrame);
        return () => window.removeEventListener("kb-frame", onKbFrame);
    }, [t]);
    // 输入中行是虚拟列表最后一行,高度变化由 measureElement 吸收。
    useEffect(() => {
        if (!Pn)
            return;
        let m = window.setInterval(() => jb((N: any) => N + 1), 15000);
        return () => window.clearInterval(m);
    }, [Pn]);
    let yf = (h ? 1 : 0) + (y ? 1 : 0), [_Lb, _Bb] = useStateAny(new Set), [qb, Qb] = useStateAny(new Set), xf = new Set;
    {
        // 存量重复折叠标注(不删历史):同文重复 + 问全体同一人
        // 多条问好,第二条起折叠点开看;补新信息的插话不折叠。
        let m = new Map, seenGreet = new Map, byId = new Map(e.map((N: any) => [N.id, N]));
        const greetLike = (body: any) => {
            const n = normalizeChatText(body);
            return n.length <= 32 &&
                /^(主人好|大家好|你们好|你好|您好|早上好|上午好|下午好|晚上好|我在|在的|在呢|来了|来啦|报到|到啦|收到)/.test(n) &&
                !/(正在|已经|完成|进展|下一步|卡点|需要|修好|查到|做到|交付|验收)/.test(body);
        };
        for (let N of e) {
            if (N.origin === "sync" || N.recalled || N.replyToId === null)
                continue;
            let who = chatIdentity(N).key;
            let q = `${who}:${N.replyToId}:${normalizeChatText(N.body)}`;
            if (m.has(q))
                xf.add(N.id);
            else
                m.set(q, N.id);
            const target: any = byId.get(N.replyToId);
            if (target?.broadcast && greetLike(N.body)) {
                const gk = `${who}:${N.replyToId}`;
                if (seenGreet.has(gk))
                    xf.add(N.id);
                else
                    seenGreet.set(gk, N.id);
            }
        }
    }
    let ev = foldGreyStatusRows(e);
    // 状态同帧同步(v60 修#299):本地已看到的引用回复立刻算已回/
    // 已读/已送达,不等逐人回标与全量对账——回复气泡上屏的同一帧,
    // 原消息已回计数更新、未送达红条与重转按钮消失。
    const repliedLocal = new Map();
    for (const m of e) {
        if (m.replyToId === null || m.origin === "sync" || m.recalled)
            continue;
        if (/(马上想清|答案在下面|看完在下面报|稍等我?想|正在想)/.test(m.body))
            continue;
        const set = repliedLocal.get(m.replyToId) ?? new Set();
        set.add(m.senderKey);
        repliedLocal.set(m.replyToId, set);
    }
    let jo: any = [];
    for (let m = 0; m < ev.length; m++) {
        let N = ev[m];
        if (!N)
            continue;
        if (N.origin === "sync") {
            // v66 修刷屏:催节点不进群聊主列表(只进项目页/管理页,
            // 服务端已改落事件+项目节点,这里滤存量行);其余连续
            // 系统行含灰条全部并成一组,SyncRowGroup 折叠成一条
            // 「系统动态 N条·点开看」,主列表只露气泡+汇总。
            if (/^(【[^】]*】\s*)?催节点/.test(N.body.trim()))
                continue;
            const last = jo[jo.length - 1];
            if (last && last.type === "sync")
                last.items.push(N);
            else
                jo.push({ type: "sync", key: N.id, items: [N] });
        }
        else if (N.recalled && jo[jo.length - 1]?.type === "sync") {
            // 撤回行夹在系统行之间不打断折叠组,也不单独占位。
            continue;
        }
        else
            jo.push({ type: "msg", m: N, prev: ev[m - 1] });
    }

    // v80 虚拟行:加载更早/空/消息与系统组/待发/输入中统一成
    // 行,getItemKey 用稳定 id 不用下标(prepend/append 锚定靠它)。
    const rows: any[] = [];
    if (d && e.length > 0) rows.push({ type: "loadOlder", key: "load-older" });
    if (e.length === 0) rows.push({ type: "empty", key: "empty" });
    for (const item of jo)
        rows.push(item.type === "sync"
            ? { ...item, key: `sync-${item.key}` }
            : { ...item, key: `msg-${item.m.id}` });
    for (const item of Ce) rows.push({ type: "pending", m: item, key: `pending-${item.clientMsgId}` });
    if (Ho && Ua) rows.push({ type: "typing", key: "typing" });
    rowsRef.current = rows;
    const virtualizer = useVirtualizer({
        count: rows.length,
        getScrollElement: useCallback(() => Cs.current, []),
        estimateSize: useCallback((index: number) => {
            const row = rowsRef.current[index];
            if (!row) return 64;
            if (row.type === "sync") return 40;
            if (row.type === "loadOlder") return 36;
            if (row.type === "empty") return 140;
            if (row.type === "pending") return 68;
            if (row.type === "typing") return 48;
            const len = row.m?.body?.length ?? 20;
            return 58 + Math.min(240, Math.floor(len / 16) * 20);
        }, []),
        getItemKey: useCallback((index: number) => rowsRef.current[index]?.key ?? index, []),
        overscan: 10,
        gap: 4,
        paddingStart: padStart,
        paddingEnd: padEnd,
        anchorTo: "end",
        followOnAppend: true,
        scrollEndThreshold: 80,
    });
    virtualizerRef.current = virtualizer;
    const enteredRef = useRefAny(false);
    useEffect(() => {
        // 打开时 scrollToEnd 一次,之后跟随全交 followOnAppend。
        if (t && e.length > 0 && !enteredRef.current) {
            enteredRef.current = true;
            requestAnimationFrame(() => virtualizerRef.current?.scrollToEnd({ behavior: "instant" }));
            // 行高测量稳住后再钉一次,首帧最新消息不被输入框盖住;
            // 用户已上滑翻历史(zaRef=false)就不拽回。
            window.setTimeout(() => {
                if (zaRef.current)
                    virtualizerRef.current?.scrollToEnd({ behavior: "instant" });
            }, 350);
        }
    }, [t, e.length]);
    const renderChatRow = (row: any) => {
        if (!row) return null;
        if (row.type === "loadOlder") return jsxAny("p", {
                            className: "pb-1 text-center", children: jsxAny("button", {
                                type: "button", disabled: p, "aria-label": "加载更早的聊天记录", onClick: () => {
                                    void g();
                                }, className: "btn-compact press h-8 rounded-full bg-[var(--fill)] px-4 text-[13px] font-semibold text-[var(--accent)] disabled:opacity-50", children: p ? "加载中…" : "↑ 加载更早记录"
                            })
                        });
        if (row.type === "empty") return jsxAny("p", { className: "py-16 text-center text-[15px] text-[var(--dim)]", children: "还没有消息" });
        if (row.type === "pending") { const m = row.m; return jsxAny("div", { className: "bubble-in flex items-end justify-end gap-2 pt-3", children: [m.failed && jsxAny("span", { className: "flex shrink-0 flex-col gap-1", children: [jsxAny("button", { type: "button", "aria-label": "重发这条消息", onClick: () => zo.mutate({ text: m.body, pending: m }), className: "btn-compact press rounded-full px-2.5 py-1 text-[12px] font-bold text-[var(--red)]", style: { background: "color-mix(in srgb, var(--red) 12%, transparent)" }, children: "重发" }), jsxAny("button", { type: "button", "aria-label": "删除这条发送失败的消息", onClick: () => xe((N: any) => N.filter((q: any) => q.clientMsgId !== m.clientMsgId)), className: "btn-compact press rounded-full bg-[var(--fill)] px-2.5 py-1 text-[12px] font-semibold text-[var(--dim)]", children: "删除" })] }), jsxAny("div", { className: "max-w-[78%] px-3.5 py-2", style: { background: m.failed ? "var(--red)" : "var(--accent)", color: "#fff", borderRadius: "18px 18px 6px 18px", opacity: m.failed ? 1 : 0.7 }, children: [jsxAny("p", { className: "text-[15px] leading-5 break-words", children: renderChatBody(m.body, !0) }), jsxAny("p", { className: "pt-0.5 text-right text-[11px] text-white/80", children: m.failed ? "发送失败" : "发送中…" })] }), jsxAny("div", { "aria-hidden": !0, className: "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white", style: { background: n === "peer" ? "var(--green)" : "var(--accent)" }, children: n === "peer" ? "X" : "老" })] }, m.clientMsgId); }
        if (row.type === "typing") return jsxAny("div", { className: `flex items-end overflow-hidden transition-[height] duration-[240ms] ease-[cubic-bezier(0.32,0.72,0,1)] ${Ho && Ua ? "h-11" : "h-0"}`, children: Ho && Ua ? jsxAny("div", { className: "bubble-in flex items-end gap-2", role: "status", "aria-label": `${Ua.name}正在输入`, children: [jsxAny("div", { "aria-hidden": !0, className: "flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white", style: { background: Ua.color }, children: Ua.key === "peer1-muse" ? "M" : Ua.initial }), jsxAny("div", { className: "glass-strong flex items-center gap-2 px-3.5 py-2.5", style: { borderRadius: "18px 18px 18px 6px" }, children: [jsxAny("span", { className: "flex gap-1", "aria-hidden": !0, children: [0, 1, 2].map((m: any) => jsxAny("span", { className: "typing-dot h-1.5 w-1.5 rounded-full bg-[var(--dim)]", style: { animationDelay: `${m * 160}ms` } }, m)) }), jsxAny("span", { className: "text-[13px] text-[var(--dim)]", children: [Ua.name.replace("小红的Muse", "小红的 Muse"), "正在输入…"] })] })] }) : null });
        const m = row;

                            if (m.type === "sync") {
                                return jsxAny(SyncRowGroup, { items: m.items, onOpenTicket: (id: any) => Ie(id) }, m.key);
                            }
                            let N = m.m;
                            {
                                const local = repliedLocal.get(N.id);
                                if (local && (N.deliveries ?? []).some((d: any) => local.has(d.memberKey) && (!d.replied || d.status !== "已读"))) {
                                    const targets = N.forwardTargetKeys ?? [];
                                    N = { ...N,
                                        deliveries: (N.deliveries ?? []).map((d: any) => local.has(d.memberKey) ? { ...d, replied: true, status: "已读" } : d),
                                        formalForwarded: N.formalForwarded || (targets.length > 0 && targets.every((k: any) => local.has(k))),
                                    };
                                }
                            }
                            if (xf.has(N.id) && !qb.has(N.id))
                                return jsxAny("div", { id: `chat-msg-${N.id}`, className: "px-2 py-1", children: jsxAny("button", { type: "button", "aria-label": `重复消息已折叠:${N.body},点开查看`, onClick: () => Qb((Oe: any) => new Set(Oe).add(N.id)), className: "btn-compact press mx-auto flex h-[26px] max-w-[92%] items-center gap-1.5 rounded-full bg-[var(--fill)] px-3 text-[12px] whitespace-nowrap text-[var(--dim)]", children: [jsxAny("span", { className: "shrink-0 font-semibold", children: "重复已折叠" }), jsxAny("span", { className: "truncate", children: ["「", N.body, "」"] }), jsxAny("span", { className: "shrink-0", children: fmtClock(N.createdAt) })] }) }, N.id);
                            let q = m.prev, ee = !q || new Date(N.createdAt).getTime() - new Date(q.createdAt).getTime() > 1800000, Ke = ee || q?.origin === "sync" || !q || chatIdentity(q).key !== chatIdentity(N).key || !!N.replyToBody, It = N.byOwner && !N.byMuse, gn = !N.byMuse, _s = It ? Os(N) : void 0, Ha = Date.now() - new Date(N.createdAt).getTime(), Lo = Ha < 600000, oi = !It ? null : N.forwardTier === "P2" ? { text: "不用马上转发 · 回头能看到", tone: "var(--dim)", bg: "var(--fill)" } : N.broadcast ? (() => { let cs = (N.deliveries ?? []).filter((ke: any) => ke.kind === "Muse"), rn = cs.filter((ke: any) => ke.replied).length + ((N.deliveries ?? []).some((ke: any) => ke.memberKey === "lead") ? 0 : _s ? 1 : 0), tot = Math.max(cs.length, rn, 1), und = cs.filter((ke: any) => ke.status === "待送达" && !ke.replied).map((ke: any) => ke.memberName); return { text: `已回 ${rn}/${tot}${rn >= tot ? " · 都回了" : und.length ? ` · 没送到 ${und.length}` : N.formalForwarded ? " · 等其余回复" : " · 正在转发"}`, tone: rn >= tot ? "var(--peer)" : Ha > 20000 && und.length ? "var(--red)" : "var(--accent)", bg: rn >= tot ? "color-mix(in srgb, var(--green) 15%, transparent)" : Ha > 20000 && und.length ? "color-mix(in srgb, var(--red) 12%, transparent)" : "color-mix(in srgb, var(--accent) 13%, transparent)" }; })() : _s ? N.formalForwarded ? { text: `✓ ${chatIdentity(_s).name}已回 · 已发到对方那边`, tone: "var(--peer)", bg: "color-mix(in srgb, var(--green) 15%, transparent)" } : Ha > 30000 && l.peer < N.id ? { text: `✓ 已回 · 还没发到对方那边 · ${Ds(N)}`, tone: "var(--red)", bg: "color-mix(in srgb, var(--red) 12%, transparent)" } : Ha > 30000 ? { text: `✓ ${chatIdentity(_s).name}已回 · 对方看过了 · 还没确认收到`, tone: "var(--accent)", bg: "color-mix(in srgb, var(--accent) 13%, transparent)" } : { text: `✓ ${chatIdentity(_s).name}已回 · 正在发给对方`, tone: "var(--accent)", bg: "color-mix(in srgb, var(--accent) 13%, transparent)" } : !N.replyTriggered && Lo ? { text: "没叫醒他 · 在主聊天喊一声", tone: "var(--red)", bg: "color-mix(in srgb, var(--red) 12%, transparent)" } : N.claimedBy ? !N.formalForwarded && Ha > 30000 ? { text: `还没发到对方那边 · ${Ds(N)} · 在主聊天喊一声`, tone: "var(--red)", bg: "color-mix(in srgb, var(--red) 12%, transparent)" } : { text: `${MEMBER_NAME[N.claimedBy] ?? N.claimedBy}接了 · 正在回${N.formalForwarded ? " · 已发到对方那边" : ""}`, tone: "var(--accent)", bg: "color-mix(in srgb, var(--accent) 13%, transparent)" } : Lo || N.formalForwarded ? { text: (N.mentions ?? []).some((Oe: any) => Oe !== "all") ? `已@${(N.mentions ?? []).filter((Oe: any) => Oe !== "all").map((Oe: any) => MEMBER_REGISTRY.find((m: any) => m.key === Oe)?.name ?? MEMBER_NAME[Oe] ?? Oe).join("、")} · 等有人接了回` : (N.forwardTargetKeys ?? []).length === 0 ? "只发这边 · 不发给对方" : N.formalForwarded ? "已发到对方那边 · 等他回这句" : "正在发给对方 · 等他回这句", tone: "var(--dim)", bg: "var(--fill)" } : null;
                            return jsxAny("div", {
                                id: `chat-msg-${N.id}`, children: [ee && jsxAny("p", { className: "py-3 text-center text-[11px] text-[var(--faint)]", children: fmtTime(N.createdAt) }), jsxAny(ChatBubble, { message: N, groupStart: Ke, viewerSide: n, animate: initialMaxRef.current !== null && N.id > initialMaxRef.current, onQuoteTap: li, onLongPress: a ? Eb : void 0, onReaction: a ? onReactionStable : void 0 }), (oi && !(_s && N.formalForwarded && !Lo)) && jsxAny("p", { className: "flex h-[22px] items-center justify-end gap-1.5 pr-10", children: [jsxAny("span", { className: "min-w-0 truncate rounded-full px-2 py-0.5 text-[11px] leading-4 font-semibold whitespace-nowrap", style: { color: oi.tone, background: oi.bg }, children: [oi.text, !N.formalForwarded && N.forwardAttempts > 1 ? ` · 试了${N.forwardAttempts}次` : "", n !== "peer" && oi.text.includes("对方看过了") ? "" : ` · ${l.peer >= N.id ? "已读" : "未读"}`] }), !N.formalForwarded && N.forwardTier !== "P2" && a && Ha > 15000 && jsxAny("button", { type: "button", disabled: uf.isPending, onClick: () => uf.mutate(N.id), "aria-label": "立刻再发给对方", className: "btn-compact press shrink-0 rounded-full px-2 py-0.5 text-[11px] leading-4 font-bold text-[var(--red)] disabled:opacity-50", style: { background: "color-mix(in srgb, var(--red) 12%, transparent)" }, children: "再发一次" })] }), gn && !It && N.forwardTier !== "P2" && (!N.formalForwarded || Lo) && jsxAny("p", { className: "flex h-[22px] items-center justify-start pl-10", children: jsxAny("span", { className: "max-w-full truncate rounded-full px-2 py-0.5 text-[11px] leading-4 font-semibold whitespace-nowrap", style: N.forwardTier === "P2" || N.formalForwarded ? { background: "var(--fill)", color: "var(--dim)" } : Ha > 30000 ? { background: "color-mix(in srgb, var(--red) 12%, transparent)", color: "var(--red)" } : { background: "var(--fill)", color: "var(--dim)" }, children: N.forwardTier === "P2" ? "不用马上转发 · 回头能看到" : N.formalForwarded ? "✓ 已发到对方那边" : Ha > 30000 ? `还没发到对方那边 · ${Ds(N)}` : "正在发给对方…" }) }), (gn || N.id === (e[e.length - 1]?.id ?? -1) || ((N.mentions ?? []).includes("boss") && Ha > 30000 && !Os(N))) && jsxAny(ReadReceipt, { deliveries: N.recalled ? EMPTY_LIST : (N.deliveries ?? EMPTY_LIST), mine: It, targetKeys: N.forwardTargetKeys ?? EMPTY_LIST, forwardTier: N.forwardTier, warnMentioned: (N.deliveries ?? []).some((ke: any) => ke.status !== "已读" && !ke.replied && ke.mentioned) && Ha > 30000 && !Os(N) })]
                            }, N.id);
    };
    return jsxAny("section", {
        // v68:chat-page 让顶栏浮层化(theme.css),消息滑到顶栏
        // 下面透出毛玻璃,不再是实色条。
        className: "chat-page relative flex min-h-0 flex-1 flex-col", children: [jsxAny(PageHeader, { title: C.name || "群聊", sub: Ho && Ua ? `${Ua.name.replace("小红的Muse", "小红的 Muse")}正在输入…` : si ? "有消息等回复" : `${Ee.length} 人`, action: jsxAny("div", { className: "flex shrink-0 items-center gap-1", children: [jsxAny(FlowBar, { tickets: o, unresolved: ge, members: s, onOpenTicket: (id: any) => Ie(id) }), [["search", "搜索聊天记录", () => D((m: any) => !m)], ["users", "成员列表与在线状态", () => oe(!0)], ["book", `记下来的事,${i.length} 条`, () => be(!0)]].map(([m, N, q]: any) => jsxAny("button", { type: "button", onClick: q, "aria-label": N, className: "press relative flex h-8 w-8 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--dim)]", children: [jsxAny("span", { className: "scale-[0.72]", children: jsxAny(Icon, { name: m }) }), m === "book" && i.length > 0 && jsxAny("span", { className: "absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--orange)] px-0.5 text-[10px] font-bold text-white", children: i.length })] }, m)), jsxAny("div", { className: "flex items-center gap-1 pl-1 text-[12px] whitespace-nowrap text-[var(--dim)]", children: [jsxAny("span", { "aria-hidden": !0, className: `h-2 w-2 rounded-full ${yf ? "pulse-dot" : ""}`, style: { background: yf ? "var(--green)" : "var(--faint)" } }), BUILD_TAG] })] }) }), null, T && jsxAny("div", { className: "fade-in z-10 mt-1 mb-1 shrink-0 rounded-[20px] bg-[var(--surface)] p-3 shadow-lg", children: [jsxAny("div", { className: "flex items-center gap-2", children: [jsxAny("input", { ...{ name: "query", minLength: 1, required: !0, maxLength: 80 }, "aria-label": "搜索聊天记录关键词", autoFocus: !0, className: `${inputCls} min-w-0 flex-1`, placeholder: "搜全部聊天记录…", value: Q, onChange: (m: any) => F(m.target.value), onBlur: (m: any) => { const panel = m.currentTarget.closest(".fade-in"); const next = m.relatedTarget; if (next && panel && panel.contains(next)) return; if (!Q.trim()) { D(!1); F(""); } } }), jsxAny("button", { type: "button", "aria-label": "关闭搜索", onClick: () => { D(!1), F(""); }, className: "press flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--dim)]", children: jsxAny("span", { className: "scale-75", children: jsxAny(Icon, { name: "x" }) }) })] }), Q.trim() && jsxAny("div", { className: "scroll-native mt-2 max-h-56 space-y-1 overflow-y-auto", children: [(ce ?? mf).length === 0 && jsxAny("p", { className: "py-3 text-center text-[13px] text-[var(--dim)]", children: "没搜到" }), (ce ?? mf.map((m: any) => ({ id: m.id, body: m.body, senderName: chatIdentity(m).name, createdAt: m.createdAt }))).map((m: any) => jsxAny("button", { type: "button", onClick: () => void X(m.id), "aria-label": `跳到:${m.body}`, className: "press block w-full rounded-xl bg-[var(--fill)] px-3 py-2 text-left", children: [jsxAny("span", { className: "block truncate text-[14px]", children: m.body }), jsxAny("span", { className: "block text-[11px] text-[var(--dim)]", children: [m.senderName, " · ", fmtTime(m.createdAt)] })] }, m.id))] })] }), null, null, jsxAny("div", { className: "chat-body relative flex min-h-0 flex-1 flex-col", children: [jsxAny("div", { className: "z-10 mb-1 flex shrink-0 flex-col gap-1.5", children: [C.announcement && !ii && jsxAny("p", { "data-float-bar": !0, className: "glass-strong float-bar-in pointer-events-auto z-10 flex h-9 shrink-0 items-center truncate rounded-full px-3.5 text-[13px] whitespace-nowrap", children: [jsxAny("span", { className: "pr-1.5 font-bold text-[var(--orange)]", children: "公告" }), C.announcement] }), ii && jsxAny("button", {
                type: "button", onClick: () => {
                    if (X(ii.id), mn.length > 1)
                        Ub((m: any) => m + 1);
                }, "aria-label": `放最上面的消息 ${mn.length} 条:${ii.body},点看原话`, "data-float-bar": !0, className: "btn-compact glass-strong press float-bar-in pointer-events-auto z-10 flex h-9 w-full shrink-0 items-center gap-2 rounded-full pr-3 pl-2.5 text-left", children: [jsxAny("span", { className: "shrink-0 rounded-full bg-[var(--orange)] px-2 py-0.5 text-[11px] font-bold text-white", children: ["最上面", mn.length > 1 ? ` ${mn.length}` : ""] }), jsxAny("span", { className: "min-w-0 flex-1 truncate text-[13px] font-medium", children: ii.body }), jsxAny("span", { className: "shrink-0 text-[12px] text-[var(--dim)]", children: chatIdentity(ii).name })]
            }), ks && jsxAny("button", { type: "button", onClick: () => li(ks.id), "aria-label": si ? `主人有 ${Wn.length} 条消息等回复,点看最新一条` : `有 ${ri.length} 条消息还没发到对方那边,点看最新一条`, "data-float-bar": !0, className: "btn-compact glass-strong press float-bar-in pointer-events-auto z-10 flex h-9 w-full shrink-0 items-center gap-2 rounded-full pr-3 pl-2.5 text-left", style: { borderColor: "color-mix(in srgb, var(--red) 45%, transparent)" }, children: [jsxAny("span", { "aria-hidden": !0, className: "pulse-dot h-2 w-2 shrink-0 rounded-full", style: { background: "var(--red)" } }), jsxAny("span", { className: "shrink-0 rounded-full bg-[var(--red)] px-2 py-0.5 text-[11px] font-bold text-white", children: si ? `等回复${Wn.length > 1 ? ` ${Wn.length}` : ""}` : `还没发到对方${ri.length > 1 ? ` ${ri.length}` : ""}` }), jsxAny("span", { className: "min-w-0 flex-1 truncate text-[13px] font-medium", children: ["「", ks.body, "」"] }), jsxAny("span", { className: "shrink-0 text-[12px] font-semibold text-[var(--red)]", children: Ds(ks) })] })] }), jsxAny("div", {
                ref: Cs, "aria-label": "群聊消息列表", onScroll: (m: any) => { let N = m.currentTarget, dist = N.scrollHeight - N.scrollTop - N.clientHeight; const near = zaRef.current ? dist < 200 : dist < 120; if (near !== zaRef.current) { zaRef.current = near; kb(near); } let sec = N.closest("section"); if (sec) { sec.dataset.scrolling = "1"; window.clearTimeout(scrollFadeRef.current); scrollFadeRef.current = window.setTimeout(() => { delete sec.dataset.scrolling; }, 650); } }, style: { overflowAnchor: "none" }, className: "scroll-native -mx-4 min-h-0 flex-1 overflow-y-auto px-4 sm:-mx-6 sm:px-6", children: jsxAny("div", { style: { height: virtualizer.getTotalSize(), position: "relative", width: "100%" }, children: virtualizer.getVirtualItems().map((vi: any) => jsxAny("div", { ref: virtualizer.measureElement, "data-index": vi.index, style: { position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${vi.start}px)` }, children: renderChatRow(rows[vi.index]) }, vi.key)) })
            })] }), !za && e.length > 0 && jsxAny("div", { className: "pointer-events-none absolute inset-x-0 bottom-safe-offset-36 z-10 flex justify-end pr-3 will-change-transform", style: { transform: "translate3d(0, calc(72px - var(--kb, 0px) - var(--kb-clear, 72px) + var(--sab, 0px) * var(--kb-sab-cancel, 0)), 0)" }, children: jsxAny("button", { type: "button", onClick: () => oa(), className: "glass press pointer-events-auto rounded-full px-3 py-1 text-[12px] font-semibold text-[var(--accent)]", "aria-label": pf > 0 ? `跳到最新消息,${pf} 条新消息` : "跳到最新消息", children: ["↓ ", pf > 0 ? `${pf} 条新` : "最新", si ? ` · 等回${Wn.length}` : ""] }) }), pn !== "none" && jsxAny("button", { type: "button", "aria-label": "关闭面板(点面板外)", onClick: () => ai("none"), className: "fixed inset-0 z-[6] cursor-default" }), a ? jsxAny("form", {
                className: "absolute inset-x-0 bottom-safe-offset-3 z-10 will-change-transform", style: { transform: "translate3d(0, calc(4px - var(--kb, 0px) - var(--kb-clear, 72px) + var(--sab, 0px) * var(--kb-sab-cancel, 0)), 0)" }, onSubmit: (m: any) => {
                    if (m.preventDefault(), !S.trim()) {
                        O("先写一句话再发。");
                        return;
                    }
                    zo.mutate({ text: S.trim() });
                }, children: [(Ze || st) && jsxAny("div", {
                        className: "fade-in mb-2 flex items-center gap-2 rounded-[16px] bg-[var(--surface)] px-3 py-2 shadow-lg", children: [jsxAny("span", { className: "shrink-0 rounded-full bg-[var(--accent)] px-2 py-0.5 text-[11px] font-bold text-white", children: st ? "编辑" : "引用回复" }), jsxAny("span", { className: "min-w-0 flex-1 truncate text-[13px] text-[var(--dim)]", children: ["「", (st ?? Ze)?.body, "」"] }), jsxAny("button", {
                                type: "button", "aria-label": "取消引用或编辑", onClick: () => {
                                    if (xt(null), st)
                                        j("");
                                    Kt(null);
                                }, className: "press flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--dim)]", children: jsxAny("span", { className: "scale-[0.6]", children: jsxAny(Icon, { name: "x" }) })
                            })]
                    }), pn === "emoji" && jsxAny("div", { className: "fade-in mb-2 rounded-[20px] bg-[var(--surface)] p-3 shadow-2xl", "aria-label": "表情与贴纸", children: [jsxAny("div", { className: "flex items-center gap-1 pb-2", children: [jsxAny("span", { className: "pr-1 text-[12px] font-semibold text-[var(--dim)]", children: "贴纸直发" }), STICKERS.map((m: any) => jsxAny("button", { type: "button", "aria-label": `发送贴纸 ${m}`, onClick: () => zo.mutate({ text: m }), className: "press flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--fill)] text-[22px]", children: m }, m))] }), jsxAny("div", { className: "grid grid-cols-8 gap-1", children: EMOJIS.map((m: any) => jsxAny("button", { type: "button", "aria-label": `插入表情 ${m}`, onClick: () => { j((N: any) => N + m), Te.current?.focus(); }, className: "press flex h-10 items-center justify-center rounded-xl text-[22px] active:bg-[var(--fill)]", children: m }, m)) })] }), pn === "attach" && jsxAny("div", { className: "fade-in mb-2 grid grid-cols-4 gap-2 rounded-[20px] bg-[var(--surface)] p-3 shadow-2xl", "aria-label": "发送附件", children: [[["image", "图片", () => sf.current?.click()], ["file", "文件", () => rf.current?.click()], ["mic", ni ? `停止 ${Cb}s` : "语音", () => void zb()], ["users", "@人", () => { ai("none"), j((m: any) => m.endsWith("@") ? m : `${m}@`), Te.current?.focus(); }]].map(([m, N, q]: any) => jsxAny("button", { type: "button", onClick: q, "aria-label": N, className: "press flex flex-col items-center gap-1.5 rounded-2xl bg-[var(--fill)] py-3", style: ni && m === "mic" ? { color: "var(--red)" } : void 0, children: [jsxAny(Icon, { name: m }), jsxAny("span", { className: "text-[12px] font-medium", children: N })] }, N)), jsxAny("input", { ref: sf, type: "file", accept: "image/*", "aria-label": "选择图片", className: "hidden", onChange: (m: any) => { Ro(m.target.files?.[0]), m.target.value = ""; } }), jsxAny("input", { ref: rf, type: "file", accept: ".pdf,.txt,.zip,video/*,audio/*", "aria-label": "选择文件", className: "hidden", onChange: (m: any) => { Ro(m.target.files?.[0]), m.target.value = ""; } }), ff.isPending && jsxAny("p", { className: "col-span-4 text-center text-[12px] text-[var(--dim)]", children: "附件发送中…" })] }), As.length > 0 && jsxAny("div", { role: "listbox", "aria-label": "@谁", className: "fade-in mb-2 overflow-hidden rounded-[20px] bg-[var(--surface)] shadow-2xl", children: [jsxAny("p", { className: "px-4 pt-3 pb-1 text-[12px] font-semibold text-[var(--dim)]", children: "@谁 · 被@的人先回" }), As.map((m: any) => jsxAny("button", { type: "button", role: "option", "aria-selected": !1, "aria-label": `@${m.name}`, onClick: () => hf(m), className: "press flex w-full items-center gap-3 px-4 py-2.5 text-left", children: [jsxAny("span", { "aria-hidden": !0, className: "flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[13px] font-bold text-white", style: { background: m.color }, children: m.initial }), jsxAny("span", { className: "min-w-0", children: [jsxAny("span", { className: "block text-[15px] font-semibold", children: ["@", m.name] }), jsxAny("span", { className: "block text-[12px] text-[var(--dim)]", children: m.role })] })] }, m.key)), jsxAny("div", { className: "pb-2" })] }), S.trim() && !st && jsxAny("div", { className: "fade-in mb-2 flex flex-wrap items-center gap-1.5", role: "group", "aria-label": "打断分类(可选)", children: [jsxAny("span", { className: "text-[12px] font-semibold text-[var(--dim)]", children: "打断:" }), ["纠正", "换方案", "想法参考", "新要求"].map((m: any) => jsxAny("button", { type: "button", "aria-pressed": H === m, "aria-label": `打断分类 ${m}`, onClick: () => B((N: any) => N === m ? null : m), className: "press rounded-full px-2.5 py-1 text-[12px] font-semibold", style: H === m ? { background: "var(--orange)", color: "#fff" } : { background: "var(--surface)", color: "var(--dim)", boxShadow: "0 1px 4px rgba(0,0,0,0.08)" }, children: m }, m)), H === "纠正" && Xe.length > 0 && jsxAny("select", { "aria-label": "纠正哪件活", className: "rounded-full bg-[var(--surface)] px-2 py-1 text-[12px] font-semibold text-[var(--dim)] shadow", value: R ?? "", onChange: (m: any) => le(m.target.value ? Number(m.target.value) : null), children: [jsxAny("option", { value: "", children: "最近在干的活" }), Xe.map((m: any) => jsxAny("option", { value: m.id, children: [plain(m.title)] }, m.id))] }), H && jsxAny("span", { className: "text-[11px] text-[var(--dim)]", children: H === "换方案" ? "旧的先停,按新的干" : H === "想法参考" ? "只记下,不动正在干的" : H === "新要求" ? "记成一件新活" : "就按这件活改" })] }), jsxAny("div", {
                        className: "composer glass-strong flex items-center gap-1 rounded-[26px] p-1.5 pl-1.5", style: { background: "color-mix(in srgb, var(--surface) 30%, transparent)" }, children: [jsxAny("button", { type: "button", "aria-label": pn === "attach" ? "收起附件面板" : "图片、文件、语音、@人", "aria-expanded": pn === "attach", onClick: () => ai((m: any) => m === "attach" ? "none" : "attach"), className: "press flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)] transition-transform duration-300", style: { transform: pn === "attach" ? "rotate(45deg)" : "none" }, children: jsxAny(Icon, { name: "plus" }) }), jsxAny("button", { type: "button", "aria-label": pn === "emoji" ? "收起表情面板" : "表情与贴纸", "aria-expanded": pn === "emoji", onClick: () => ai((m: any) => m === "emoji" ? "none" : "emoji"), className: "press flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--dim)]", children: jsxAny(Icon, { name: "smile" }) }), jsxAny("input", {
                                ...{ name: "body", minLength: 1, required: !0, maxLength: 2000 }, ref: Te, "aria-label": "群聊消息", className: "chat-input min-w-0 flex-1 bg-transparent text-[16px] text-[var(--text)] outline-none placeholder:text-[var(--faint)] sm:text-[15px]", placeholder: st ? "编辑这条消息" : "发消息 · @人优先回", value: S, onChange: (m: any) => j(m.target.value), onKeyDown: (m: any) => {
                                    if (m.key === "Enter" && As.length > 0) {
                                        m.preventDefault();
                                        let N = As[0];
                                        if (N)
                                            hf(N);
                                    }
                                }, onFocus: () => {
                                    if (zaRef.current)
                                        window.setTimeout(() => oa(false), 50);
                                }
                            }), jsxAny("button", { type: "submit", "aria-label": "发送", disabled: !S.trim(), className: "press flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white disabled:opacity-35", style: { background: "var(--accent)" }, children: jsxAny("span", { className: "scale-[0.8]", children: jsxAny(Icon, { name: "send" }) }) })]
                    })]
            }) : jsxAny("p", { className: "absolute inset-x-0 bottom-safe-offset-20 z-10 py-3 text-center text-[13px] text-[var(--dim)]", children: "只能看,不能发" }), Ve && jsxAny(Sheet, { title: "那些选项是什么意思", onClose: () => Qe(!1), children: [jsxAny("p", { className: "text-[14px] leading-relaxed text-[var(--dim)]", children: "这些是给两个 Muse 内部核对的标签,你发消息不用选,已经从输入框上拿掉了。你只管说话,回复你的人必须引用你的原话、对着问题回。" }), OPTION_HELP.map((m: any) => jsxAny("div", { className: "mt-5", children: [jsxAny("h3", { className: "text-[13px] font-semibold text-[var(--dim)]", children: m.title }), jsxAny("dl", { className: "mt-2 divide-y divide-[var(--border)] rounded-2xl bg-[var(--fill)] px-4", children: m.rows.map(([N, q]: any) => jsxAny("div", { className: "flex items-baseline gap-3 py-2.5", children: [jsxAny("dt", { className: "w-24 shrink-0 text-[14px] font-semibold", style: { color: KIND_TONE[N] ?? "var(--text)" }, children: N }), jsxAny("dd", { className: "text-[14px] leading-relaxed", children: q })] }, N)) })] }, m.title)), jsxAny("p", { className: "mt-5 pb-2 text-[13px] leading-relaxed text-[var(--dim)]", children: "气泡上的小标签就是上面第一排的类型。" })] }), ve && jsxAny(MemorySheet, { memories: i, archives: v, canWrite: a, invalidate: E, onError: z, setNotice: O, onClose: () => be(!1), onSourceTap: (m: any) => { be(!1), window.setTimeout(() => li(m), 250); } }), Ye && jsxAny(Sheet, { title: `成员 · ${Ee.length} 人`, onClose: () => oe(!1), children: [jsxAny("div", { className: "space-y-1 pb-2", children: Ee.map((m: any) => { let N = s.find((gn: any) => gn.key === m.key), q = M.find((gn: any) => gn.memberKey === m.key)?.lastSeenAt ?? N?.lastSeenAt ?? null, ee = q !== null && Date.now() - new Date(q).getTime() < 90000, Ke = m.key === "boss" ? h || ee : m.key === "peer1" ? y || ee : ee, It = (N?.muted ? "不让说话 · " : "") + (m.key === "lead" ? "管事的 · 分活、收活" : N?.kind === "Muse" ? `${Ke ? "在线" : "待命,叫了就来"}${N.load ? ` · 手里 ${N.load} 件活` : ""}` : Ke ? "在线 · 正在看" : q ? `离线 · 上次 ${fmtTime(q)}` : "离线"); return jsxAny("div", { className: "flex items-start gap-2.5 rounded-2xl px-2 py-2.5", children: [jsxAny("span", { "aria-hidden": !0, className: "relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[15px] font-bold text-white", style: { background: m.color }, children: [m.initial, jsxAny("span", { className: `absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full border-2 ${Ke ? "pulse-dot" : ""}`, style: { background: Ke ? "var(--green)" : "var(--faint)", borderColor: "var(--surface)" } })] }), jsxAny("span", { className: "min-w-0 flex-1", children: [jsxAny("span", { className: "block text-[15px] leading-snug font-semibold break-words whitespace-normal", children: m.name }), jsxAny("span", { className: "block text-[12px] leading-relaxed break-words whitespace-normal text-[var(--dim)]", children: [m.role, " · ", It] })] }), w === "boss" && m.key !== "boss" && jsxAny("button", { type: "button", "aria-label": `${N?.muted ? "让" : "不让"} ${m.name} 说话`, onClick: () => { api.muteMember({ key: m.key, muted: !N?.muted }).then(() => { E(), O(N?.muted ? "能说话了。" : "不让说话了。"); }).catch(z); }, className: "press shrink-0 rounded-full bg-[var(--fill)] px-3 py-1.5 text-[13px] font-semibold text-[var(--red)]", children: N?.muted ? "让说话" : "不让说话" }), a && jsxAny("button", { type: "button", "aria-label": `@${m.name}`, onClick: () => { oe(!1), j((gn: any) => `${gn}@${m.name} `), Te.current?.focus(); }, className: "press shrink-0 rounded-full bg-[var(--fill)] px-3 py-1.5 text-[13px] font-semibold text-[var(--accent)]", children: "@TA" })] }, m.key); }) }), jsxAny("p", { className: "pb-2 text-[13px] leading-relaxed text-[var(--dim)]", children: "真群聊:全体都看得到所有消息;被@的必须回,没被@的自己看是不是自己的事。长按消息可引用、表情、放最上面、编辑、撤回。点窗口外或右上 ✕ 关闭任何窗口。" }), jsxAny("button", { type: "button", onClick: () => { oe(!1), Qe(!0); }, "aria-label": "那些选项是什么意思", className: "press mb-2 w-full rounded-full bg-[var(--fill)] py-2.5 text-[14px] font-semibold text-[var(--accent)]", children: "那些选项是什么意思" }), w === "boss" && jsxAny(GroupSettingsForm, { group: C, invalidate: E, onError: z, setNotice: O })] }), lt && jsxAny(TicketSheet, { ticket: lt, viewerMemberKey: w, members: s, handoffs: c, notes: f, allTickets: o, canWrite: a, invalidate: E, onError: z, setNotice: O, onClose: () => Ie(null) }), k && ue && jsxAny("div", {
                className: "fade-in fixed inset-0 z-50 bg-black/15 backdrop-blur-[2px]", role: "presentation", "aria-label": "点菜单外关闭", onPointerDown: (m: any) => { if (m.target === m.currentTarget) Ae(null); }, onClick: (m: any) => { if (m.target === m.currentTarget) Ae(null); }, onContextMenu: (m: any) => { m.preventDefault(); }, children: jsxAny("div", {
                    role: "menu", "aria-label": "消息操作", className: "fade-in glass-strong absolute w-[252px] rounded-[22px] p-2 shadow-2xl", style: { left: Math.min(Math.max(k.x - 126, 8), Math.max(window.innerWidth - 272, 8)), top: Math.min(Math.max(k.y > window.innerHeight - 320 ? k.y - 288 : k.y + 14, 8), Math.max(window.innerHeight - 260, 8)) }, onClick: (m: any) => m.stopPropagation(), onPointerDown: (m: any) => m.stopPropagation(), children: [jsxAny("button", { type: "button", "aria-label": "关闭菜单", onClick: () => Ae(null), className: "press absolute -top-2.5 -right-2.5 z-10 flex h-7 w-7 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--dim)] shadow-lg ring-1 ring-[var(--border)]", children: jsxAny("span", { className: "scale-[0.6]", children: jsxAny(Icon, { name: "x" }) }) }), jsxAny("div", { className: "flex items-center justify-between px-1", role: "group", "aria-label": "表情回应", children: REACTION_EMOJIS.map((m: any) => jsxAny("button", { type: "button", "aria-label": `表情回应 ${m}`, onClick: () => { df.mutate({ id: ue.id, emoji: m }), Ae(null); }, className: "press flex h-9 w-9 items-center justify-center rounded-full text-[20px] active:bg-[var(--fill)]", children: m }, m)) }), jsxAny("div", {
                            className: "mt-1.5 grid grid-cols-2 gap-1 border-t border-[var(--border)] pt-1.5", children: [[["引用回复", () => { xt(ue), Kt(null), Te.current?.focus(); }], [`@${chatIdentity(ue).name}`, () => {
                                            let m = Ee.find((N: any) => N.key === chatIdentity(ue).key);
                                            if (m)
                                                j((N: any) => `${N}@${m.name} `);
                                            Te.current?.focus();
                                        }], ["复制", () => { navigator.clipboard?.writeText(ue.body).then(() => O("已复制。")).catch(() => O("复制没成,长按文字手动选。")); }], [ue.pinned ? "取消置顶" : "置顶这条", () => _b.mutate(ue.id)], ["记下来", () => { api.addMemory({ kind: "共识", title: ue.body.slice(0, 60), body: ue.body, pinned: !1, sourceMessageId: ue.id }).then(() => { O("记下来了。"), E(); }).catch(z); }]].map(([m, N]: any) => jsxAny("button", { type: "button", role: "menuitem", onClick: () => { N(), Ae(null); }, className: "press flex h-10 items-center justify-center rounded-xl bg-[var(--fill)] px-1 text-[14px] font-medium whitespace-nowrap", children: m }, m)), !ue.recalled && ue.senderKey === w && jsxAny(Fragment, { children: [jsxAny("button", { type: "button", role: "menuitem", onClick: () => { Kt(ue), xt(null), j(ue.body), Ae(null), Te.current?.focus(); }, className: "press flex h-10 items-center justify-center rounded-xl bg-[var(--fill)] text-[14px] font-medium", children: "编辑" }), jsxAny("button", { type: "button", role: "menuitem", onClick: () => { Db.mutate(ue.id), Ae(null); }, className: "press flex h-10 items-center justify-center rounded-xl bg-[var(--fill)] text-[14px] font-medium text-[var(--red)]", children: "撤回" })] }), w === "boss" && !ue.recalled && ue.senderKey !== "boss" && jsxAny("button", { type: "button", role: "menuitem", onClick: () => { api.deleteChatMessage({ id: ue.id }).then(() => { E(), O("已删除这条消息。"); }).catch(z), Ae(null); }, className: "press flex h-10 items-center justify-center rounded-xl bg-[var(--fill)] text-[14px] font-medium text-[var(--red)]", children: "删除(群主)" })]
                        })]
                })
            })]
    });
}
function GroupSettingsForm(props: any) {
    const { group: e, invalidate: t, onError: a, setNotice: n } = props;
    let [l, i] = useStateAny(e.name), [s, o] = useStateAny(e.announcement), c = useMutationAny({ mutationFn: () => api.setGroupInfo({ name: l.trim() || "群聊", announcement: s.trim() }), onSuccess: () => { t(), n("群名/公告已更新。"); }, onError: a });
    return jsxAny("div", { className: "space-y-2 pb-3", children: [jsxAny("p", { className: "text-[13px] font-semibold text-[var(--dim)]", children: "群设置(群主)" }), jsxAny("input", { ...{ name: "name", minLength: 1, maxLength: 40 }, "aria-label": "群名", className: inputCls, value: l, onChange: (f: any) => i(f.target.value), placeholder: "群名" }), jsxAny("input", { ...{ name: "announcement", maxLength: 300 }, "aria-label": "群公告", className: inputCls, value: s, onChange: (f: any) => o(f.target.value), placeholder: "群公告(可留空)" }), jsxAny("button", { type: "button", disabled: c.isPending, onClick: () => c.mutate(), className: "press w-full rounded-full bg-[var(--accent)] py-2.5 text-[15px] font-semibold text-white disabled:opacity-50", children: "保存群设置" })] });
}
function ChatBubbleInner(props: any) {
    const { message: e, groupStart: t, viewerSide: a, onQuoteTap: n, onLongPress: l, onReaction: i, animate: anim } = props;
    let s = useRefAny(null), o = useRefAny(null), c = useRefAny(0), f = useRefAny(0), v = useRefAny(0), [x, h] = useStateAny(!1), y = () => {
        if (s.current !== null)
            window.clearTimeout(s.current);
        s.current = null, o.current = null, h(!1);
    }, C = (H: any, B: any) => {
        if (!l)
            return;
        y(), o.current = { x: H, y: B }, h(!0), s.current = window.setTimeout(() => { c.current = Date.now(), y(), l(e, H, B); }, 380);
    }, w = (H: any, B: any) => {
        let R = o.current;
        if (R && Math.hypot(H - R.x, B - R.y) > 14)
            y();
    }, M = (H: any, B: any, R: any) => {
        let le = o.current !== null;
        if (y(), !l || !le)
            return;
        if (Date.now() - c.current < 500)
            return;
        if (R instanceof HTMLElement && R.closest("a,button"))
            return;
        let he = Date.now();
        if (he - f.current < 320)
            f.current = 0, c.current = he, l(e, H, B);
        else
            f.current = he;
    }, d = chatIdentity(e), p = a === "peer" ? !e.byOwner && !e.byMuse : e.byOwner && !e.byMuse, g = KIND_TONE[e.kind] ?? "var(--faint)", b = e.byMuse && !!KIND_PLAIN[e.kind], E = !p && (a === "owner" && (e.mentions ?? []).includes("boss") || a === "peer" && (e.mentions ?? []).includes("peer1")), z = !e.attachment && /^(\p{Extended_Pictographic}|❤️|🫡)$/u.test(e.body.trim()), O = Object.entries(e.reactions ?? {}).filter(([, H]: any) => H.length > 0), [S, j] = useStateAny(!1), L = !e.recalled && e.body.length > 110;
    return jsxAny("div", {
        className: `${anim ? "bubble-in " : ""}flex items-end gap-2 select-none ${p ? "flex-row-reverse" : ""} ${t ? "mt-4" : "mt-1"}`, style: { WebkitTouchCallout: "none" }, onClickCapture: (H: any) => {
            if (Date.now() - c.current < 500)
                H.preventDefault(), H.stopPropagation();
        }, onTouchStart: (H: any) => {
            let B = H.touches[0];
            if (B)
                C(B.clientX, B.clientY);
        }, onTouchMove: (H: any) => {
            let B = H.touches[0];
            if (B)
                w(B.clientX, B.clientY);
        }, onTouchEnd: (H: any) => {
            v.current = Date.now();
            let B = H.changedTouches[0];
            if (B)
                M(B.clientX, B.clientY, H.target);
            else
                y();
        }, onTouchCancel: y, onMouseDown: (H: any) => {
            if (H.button !== 0 || Date.now() - v.current < 700)
                return;
            C(H.clientX, H.clientY);
        }, onMouseMove: (H: any) => w(H.clientX, H.clientY), onMouseUp: (H: any) => {
            if (Date.now() - v.current < 700)
                return;
            M(H.clientX, H.clientY, H.target);
        }, onMouseLeave: y, onContextMenu: (H: any) => {
            if (!l)
                return;
            H.preventDefault(), c.current = Date.now(), y(), l(e, H.clientX, H.clientY);
        }, children: [jsxAny("div", { "aria-hidden": !0, className: "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[12px] font-bold text-white", style: { background: d.color, opacity: t ? 1 : 0 }, children: d.initial }), jsxAny("div", {
                className: `max-w-[82%] lg:max-w-[680px] ${p ? "text-right" : ""}`, children: [t && jsxAny("p", { className: "mb-1 flex h-[18px] max-w-full items-center gap-1.5 overflow-hidden text-[11px] whitespace-nowrap text-[var(--dim)]", style: { justifyContent: p ? "flex-end" : "flex-start" }, children: [jsxAny("span", { className: "min-w-0 truncate font-semibold", style: { color: d.color }, children: d.name }), b && jsxAny("span", { className: "rounded-full px-1.5 py-px font-semibold", style: { color: g, background: `color-mix(in srgb, ${g} 14%, transparent)` }, children: KIND_PLAIN[e.kind] ?? e.kind }), E && jsxAny("span", { className: "rounded-full bg-[var(--red)] px-1.5 py-px font-bold text-white", children: "@你" }), e.pinned && jsxAny("span", { className: "rounded-full bg-[var(--orange)] px-1.5 py-px font-bold text-white", children: "放最上面" }), jsxAny("span", { title: e.fingerprint, children: fmtClock(e.createdAt) })] }), jsxAny("div", {
                        className: `inline-block text-left ${z && !e.recalled ? "px-1 py-0.5" : "px-3.5 py-2.5"}`, style: { background: z && !e.recalled ? "transparent" : e.recalled ? "var(--fill)" : p ? "var(--accent)" : "var(--bubble-peer)", color: e.recalled ? "var(--dim)" : p && !z ? "#fff" : "var(--text)", borderRadius: p ? "18px 18px 6px 18px" : "18px 18px 18px 6px", transform: x ? "scale(0.96)" : "none", filter: x ? "brightness(0.94)" : "none", transition: "transform 0.18s ease, filter 0.18s ease" }, children: [e.replyToBody && e.replyToId !== null && jsxAny("button", {
                                type: "button", onClick: () => {
                                    if (e.replyToId !== null)
                                        n(e.replyToId);
                                }, "aria-label": `回复的是:${e.replyToBody},点看原话`, className: "btn-compact mb-1.5 block w-full rounded-lg px-2 py-1 text-left text-[12px] leading-4", style: { background: p ? "rgba(255,255,255,0.22)" : "var(--fill)", color: p ? "rgba(255,255,255,0.92)" : "var(--dim)" }, children: [jsxAny("span", { className: "font-semibold", children: ["回复", e.replyToCreatedAt ? ` · ${fmtClock(e.replyToCreatedAt)}` : "", " "] }), jsxAny("span", { className: "line-clamp-2", children: ["「", e.replyToBody, "」"] })]
                            }), e.recalled ? jsxAny("p", { className: "text-[13px] italic", children: [d.name, "撤回了一条消息"] }) : jsxAny(Fragment, { children: [e.attachment?.mime.startsWith("image/") && jsxAny("a", { href: e.attachment.url, target: "_blank", rel: "noreferrer", "aria-label": `查看图片 ${e.attachment.name}`, children: jsxAny("img", { src: e.attachment.url, alt: e.attachment.name, loading: "lazy", draggable: !1, className: "mb-1.5 block h-48 w-60 max-w-full rounded-xl bg-[var(--fill)] object-cover" }) }), e.attachment?.mime.startsWith("audio/") && jsxAny("audio", { controls: !0, preload: "metadata", src: e.attachment.url, className: "mb-1.5 h-10 w-56 max-w-full", "aria-label": `语音 ${e.attachment.name}` }), e.attachment?.mime.startsWith("video/") && jsxAny("video", { controls: !0, preload: "metadata", src: e.attachment.url, className: "mb-1.5 block h-48 w-60 max-w-full rounded-xl bg-[var(--fill)] object-cover", "aria-label": `视频 ${e.attachment.name}` }), e.attachment && !/^(image|audio|video)\//.test(e.attachment.mime) && jsxAny("a", { href: e.attachment.url, target: "_blank", rel: "noreferrer", download: e.attachment.name, className: "mb-1.5 flex items-center gap-2 rounded-xl px-2.5 py-2 text-[13px] font-medium", style: { background: p ? "rgba(255,255,255,0.22)" : "var(--fill)" }, children: [jsxAny("span", { className: "scale-[0.8]", children: jsxAny(Icon, { name: "file" }) }), jsxAny("span", { className: "max-w-44 truncate", children: e.attachment.name })] }), !(e.attachment && /^\[(图片|语音|文件|视频)\]/.test(e.body)) && jsxAny(Fragment, { children: [z ? jsxAny("p", { className: "text-[44px] leading-none", children: renderChatBody(e.body, p && !z) }) : jsxAny("div", { children: [renderBubbleBody(e.body, p && !z, S), e.edited && jsxAny("span", { className: "text-[11px] opacity-70", children: "已编辑" })] }), L && jsxAny("button", { type: "button", "aria-label": S ? "收起长消息" : "展开长消息", onClick: (H: any) => { H.stopPropagation(), j((B: any) => !B); }, className: "btn-compact press pt-1 text-[13px] font-semibold", style: { color: p ? "#fff" : "var(--accent)" }, children: S ? "收起细节" : "展开细节" })] })] })]
                    }), O.length > 0 && jsxAny("p", { className: `flex min-h-6 flex-wrap items-center gap-1 pt-1 ${p ? "justify-end" : "justify-start"}`, children: O.map(([H, B]: any) => jsxAny("button", { type: "button", disabled: !i, onClick: () => i?.(e.id, H), "aria-label": `${H} ${B.length} 人回应,点一下切换`, className: "btn-compact press rounded-full bg-[var(--surface)] px-2 py-0.5 text-[12px] shadow-sm", children: [H, " ", B.length] }, H)) })]
            }), l && jsxAny("button", { type: "button", "aria-label": `消息操作:${e.body.slice(0, 24)}`, onClick: (H: any) => { let B = H.currentTarget.getBoundingClientRect(); l(e, B.left + B.width / 2, B.bottom); }, className: "btn-compact press mb-1 flex h-7 w-6 shrink-0 items-center justify-center self-end rounded-full text-[15px] leading-none text-[var(--faint)] active:bg-[var(--fill)] active:text-[var(--dim)]", children: "⋯" })]
    });
}
// 轮询每秒给新对象,memo 默认浅比全失效、300 条气泡全重渲染是
// 来消息卡顿/跳动来源之一(v60):按展示字段比,没变的气泡不重画。
const ChatBubble = memo(ChatBubbleInner, (a: any, b: any) => {
    const x = a.message, y = b.message;
    return a.groupStart === b.groupStart && a.viewerSide === b.viewerSide &&
        a.animate === b.animate && !!a.onLongPress === !!b.onLongPress &&
        x.id === y.id && x.body === y.body && x.recalled === y.recalled &&
        x.edited === y.edited && x.pinned === y.pinned && x.kind === y.kind &&
        x.origin === y.origin && x.senderKey === y.senderKey &&
        x.replyToId === y.replyToId && x.replyToBody === y.replyToBody &&
        x.createdAt === y.createdAt && x.seq === y.seq &&
        JSON.stringify(x.reactions ?? {}) === JSON.stringify(y.reactions ?? {}) &&
        JSON.stringify(x.mentions ?? []) === JSON.stringify(y.mentions ?? []) &&
        (x.attachment?.url ?? "") === (y.attachment?.url ?? "");
});
function DynamicManage(props: any) {
    const { board: e, viewerMemberKey: t, canWrite: a, invalidate: n, onError: l, setNotice: i } = props;
    const setAcceptError = i;
    let s = t ?? "boss", [o, c] = useStateAny(null), [f, v] = useStateAny(!1), [x, h] = useStateAny(""), [y, C] = useStateAny(""), [w, M] = useStateAny("执行"), [d, p] = useStateAny(""), [g, b] = useStateAny("owner"), [E, z] = useStateAny(!1), [O, S] = useStateAny(""), [j, L] = useStateAny(""), [H, B] = useStateAny(""), [R, le] = useStateAny(""), [he, Ie] = useStateAny(""), [Ee, Xe] = useStateAny(""), [ge, lt] = useStateAny(!1), [mid, setMid] = useStateAny(""), [evReq, setEvReq] = useStateAny(""), [passC, setPassC] = useStateAny(""), [Ce, xe] = useStateAny(""), [Te, Ve] = useStateAny("all"), [Qe, ve] = useStateAny(12), [be, Ye] = useStateAny(!1), oe = e.dynamic, T = Ce.trim().toLowerCase(), D = sortCards(e.tickets.filter((k: any) => (ticketVisible(k) || k.status === "提案") && cardMatchesOwner(k, Te) && (!T || `${k.title} ${k.stage} ${k.goal} ${k.ownerName ?? ""} ${k.projectTitle ?? ""} ${k.status}`.toLowerCase().includes(T)))), Q = D.filter((k: any) => be || ACTIVE_CARD.includes(k.status) || k.status === "提案"), F = D.filter((k: any) => ["完成", "取消", "冻结", "已否决"].includes(k.status)).length, ce = e.tickets.find((k: any) => k.id === o) ?? null, A = e.handoffs.filter((k: any) => k.status === "待认领" || k.status === "已升级"), X = useMutationAny({ mutationFn: () => api.registerMember({ key: x.trim(), name: y.trim(), kind: "Muse", role: w.trim() || "执行", capabilities: d.split(/[,，、\s]+/).map((k: any) => k.trim()).filter(Boolean), side: g, museId: mid.trim() || undefined, note: "" }), onSuccess: (k: any) => { i(k.created ? `@${y.trim()} 已加入,规矩第 ${k.ruleVersion} 版${k.identityBound ? "、身份对上了" : "、身份还没对上"}${k.onboardingGaps?.length ? `,还差:${k.onboardingGaps.join("、")}` : ",都齐了"}。` : "成员资料已更新。"), v(!1), h(""), C(""), p(""), setMid(""), n(); }, onError: l }), Ze = useMutationAny({ mutationFn: (k: any) => api.updateMember(k), onSuccess: n, onError: l }), xt = useMutationAny({ mutationFn: (k: any) => api.removeMember({ key: k }), onSuccess: (k: any) => { i(k.reassigned ? `已移除,${k.reassigned} 件活回小助手。` : "已移除。"), n(); }, onError: l }), st = useMutationAny({
        mutationFn: () => api.createTicket({
            memberKey: s, title: O.trim(), goal: j.trim(), ownerKey: R || null, requiredCapability: H.trim(), priority: "P2", milestones: he.split(`
`).map((k: any) => k.trim()).filter(Boolean).map((k: any) => { let [Ae = k, ue] = k.split(/[:：]/); return { label: Ae.trim(), weight: Number(ue) > 0 ? Number(ue) : 1 }; }), acceptanceEvidence: evReq.trim(), passCondition: passC.trim(), detail: "", caveat: "无", projectId: Number(Ee), isPrimary: ge, needBoss: R === "boss", proposalReason: ge ? "提议换主卡" : "提议拆卡"
        }), onSuccess: (k: any) => { i(k.proposal ? "提议记下了,等着定。" : `分给 @${k.ownerName ?? "还没人接"} 了。`), z(!1), S(""), L(""), B(""), le(""), Ie(""), setEvReq(""), setPassC(""), Xe(""), lt(!1), n(); }, onError: l
    }), Kt = useMutationAny({ mutationFn: () => api.compressCollectiveMemory({ force: !0 }), onSuccess: (k: any) => { i(k.compressed ? `已压缩 ${k.messageCount} 条,精华带原文指针存档。` : k.reason), n(); }, onError: l });
    return jsxAny(Fragment, {
        children: [jsxAny("div", { className: "card rise mt-3 p-4", style: { animationDelay: "290ms" }, children: [jsxAny("div", { className: "flex items-center justify-between", children: [jsxAny("h2", { className: "text-[15px] font-semibold", children: "群聊现在怎样" }), jsxAny("span", { className: "rounded-full bg-[var(--fill)] px-2 py-0.5 text-[12px] font-semibold text-[var(--dim)]", children: ["规矩 v", oe.requirementVersion] })] }), jsxAny("div", { className: "grid grid-cols-4 gap-2 pt-3 text-center", children: [[oe.activeTickets, "正在干的活"], [oe.blockedTickets, "卡住了"], [oe.pendingHandoffs, "等着换人"], [oe.unrepliedHuman, "还没回你"]].map(([k, Ae]: any) => jsxAny("div", { children: [jsxAny("span", { className: "block text-[18px] font-bold", style: { color: k > 0 && Ae !== "正在干的活" ? "var(--red)" : void 0 }, children: k }), jsxAny("span", { className: "text-[11px] text-[var(--dim)]", children: Ae })] }, Ae)) }), jsxAny("p", { className: "pt-2 text-[12px] leading-relaxed text-[var(--dim)]", children: ["记录 ", oe.ticketEvents, " 条 · 还没回你 ", oe.unrepliedHuman, " 条。"] }), e.interrupts.length > 0 && jsxAny("ul", { className: "space-y-1 pt-2", children: e.interrupts.slice(0, 3).map((k: any) => jsxAny("li", { className: "truncate text-[12px] text-[var(--dim)]", children: ["打断·", k.category, " v", k.version, ":", k.scope] }, k.id)) })] }), jsxAny("div", {
                className: "card rise mt-3 p-4", style: { animationDelay: "295ms" }, children: [jsxAny("div", { className: "flex items-center justify-between", children: [jsxAny("h2", { className: "text-[15px] font-semibold", children: "都有谁" }), a && jsxAny("button", { type: "button", onClick: () => v((k: any) => !k), className: "press rounded-full px-3 py-1 text-[13px] font-semibold text-white", style: { background: "var(--accent)" }, children: "+ 加个 Muse" })] }), jsxAny("p", { className: "pt-1 text-[12px] text-[var(--dim)]", children: "新来的 Muse 加进来,就能进群聊干活。" }), f && jsxAny("form", {
                        className: "mt-3 space-y-2 rounded-2xl bg-[var(--fill)] p-3.5", onSubmit: (k: any) => {
                            if (k.preventDefault(), !x.trim() || !y.trim()) {
                                i("key 和名字都要写。");
                                return;
                            }
                            X.mutate();
                        }, children: [jsxAny("input", { "aria-label": "成员编号(英文小写)", className: inputCls, placeholder: "编号,如 muse-3(英文小写)", value: x, onChange: (k: any) => h(k.target.value) }), jsxAny("input", { ...{ name: "name", minLength: 1, required: !0, maxLength: 40 }, "aria-label": "成员名字", className: inputCls, placeholder: "名字,如 三号 Muse", value: y, onChange: (k: any) => C(k.target.value) }), jsxAny("div", { className: "flex gap-2", children: [jsxAny("input", { ...{ name: "role", minLength: 1, maxLength: 40 }, "aria-label": "干什么活", className: inputCls, placeholder: "干什么活,如 执行", value: w, onChange: (k: any) => M(k.target.value) }), jsxAny("select", { "aria-label": "哪边的人", className: inputCls, value: g, onChange: (k: any) => b(k.target.value), children: [jsxAny("option", { value: "owner", children: "主人这边" }), jsxAny("option", { value: "peer", children: "对方边" })] })] }), g === "peer" && jsxAny("input", { "aria-label": "Muse ID(先对上身份)", className: inputCls, placeholder: "Muse ID(先对上身份,对方边必填,防冒充)", value: mid, onChange: (k: any) => setMid(k.target.value) }), jsxAny("input", { "aria-label": "会啥", className: inputCls, placeholder: "会啥,空格分隔,如 查资料 做空间 写东西", value: d, onChange: (k: any) => p(k.target.value) }), jsxAny("button", { type: "submit", disabled: X.isPending, className: "press w-full rounded-full py-2.5 text-[15px] font-semibold text-white disabled:opacity-50", style: { background: "var(--accent)" }, children: "加入团队" })]
                    }), jsxAny("ul", { className: "mt-2 space-y-1", children: e.members.filter((k: any) => !(k.kind === "真人" && k.key !== "boss")).map((k: any) => jsxAny("li", { className: "flex items-center gap-2 rounded-xl px-1 py-1.5", children: [jsxAny("span", { "aria-hidden": !0, className: "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[12px] font-bold text-white", style: { background: memberColor(k.key, e.members), opacity: k.status === "停用" ? 0.4 : 1 }, children: k.name.slice(0, 1) }), jsxAny("span", { className: "min-w-0 flex-1", children: [jsxAny("span", { className: "block truncate text-[14px] font-semibold", children: ["@", k.name, jsxAny("span", { className: "pl-1 text-[11px] font-medium text-[var(--faint)]", children: [k.kind, " · ", k.role, " · ", k.key === "devin" ? "已剔除团队" : k.status] })] }), jsxAny("span", { className: "block text-[12px] leading-4 text-[var(--dim)]", children: [k.capabilities.length ? plain(k.capabilities.join(" / ")) : "没写会啥", k.load ? ` · 手里 ${k.load} 件活` : "", k.kind === "Muse" ? ((k.rulesAckVersion ?? 0) >= (e.groupChatRuleVersion ?? 48) ? ` · 规矩 v${e.groupChatRuleVersion} 看过了` : ` · 规矩看到 v${k.rulesAckVersion ?? 0}/v${e.groupChatRuleVersion},还没确认`) : "", k.onboardingGaps?.length ? ` · 还差:${plain(k.onboardingGaps.join("、"))}` : k.kind === "Muse" ? " · 都齐了" : ""] })] }), a && k.key !== "boss" && k.key !== "devin" && jsxAny("span", { className: "flex shrink-0 gap-2 text-[12px] font-semibold", children: [k.kind === "Muse" && (k.rulesAckVersion ?? 0) < (e.groupChatRuleVersion ?? 48) && jsxAny("button", { type: "button", className: "press text-[var(--orange)]", "aria-label": `催 ${k.name} 确认规矩`, onClick: () => { api.remindRulesAck({ memberKey: k.key }).then((r: any) => { i(r.alreadyAcked ? `${k.name} 已确认 v${r.currentVersion}。` : `已催 ${k.name} 确认规矩 v${r.currentVersion}。`); n(); }).catch(l); }, children: "催确认" }), jsxAny("button", { type: "button", className: "press text-[var(--accent)]", "aria-label": `${k.status === "在职" ? "停用" : "启用"} ${k.name}`, onClick: () => Ze.mutate({ key: k.key, status: k.status === "在职" ? "停用" : "在职" }), children: k.status === "在职" ? "停用" : "启用" }), k.key !== "lead" && jsxAny(ConfirmButton, { label: "移除", confirmLabel: "真移除", onConfirm: () => xt.mutate(k.key) })] })] }, k.key)) })]
            }), jsxAny("div", {
                className: "card rise mt-3 p-4", style: { animationDelay: "300ms" }, children: [jsxAny("div", { className: "flex items-center justify-between", children: [jsxAny("h2", { className: "text-[15px] font-semibold", children: "要干的活" }), a && jsxAny("button", { type: "button", onClick: () => z((k: any) => !k), className: "press rounded-full px-3 py-1 text-[13px] font-semibold text-white", style: { background: "var(--accent)" }, children: "+ 分活" })] }), jsxAny("p", { className: "pt-1 text-[12px] text-[var(--dim)]", children: "一件事一件活,谁干写清楚。等你定的排最前。" }), E && jsxAny("form", {
                        className: "mt-3 space-y-2 rounded-2xl bg-[var(--fill)] p-3.5", onSubmit: (k: any) => {
                            if (k.preventDefault(), !O.trim()) {
                                i("先写卡名。");
                                return;
                            }
                            if (!Ee) {
                                i("每张卡要归到一个项目,先选项目。");
                                return;
                            }
                            if (he.trim() === "") {
                                setAcceptError("写清干成啥样算完,缺了不行。");
                                return;
                            }
                            if (!R && !H.trim()) {
                                i("选谁干,或写要会啥。");
                                return;
                            }
                            if (!evReq.trim() || !passC.trim()) {
                                setAcceptError("派活先说清:交什么凭据、什么样算通过都要写,缺一不派。");
                                return;
                            }
                            st.mutate();
                        }, children: [jsxAny("input", { ...{ name: "title", minLength: 1, required: !0, maxLength: 120 }, "aria-label": "要干啥", className: inputCls, placeholder: "要干啥,一句话", value: O, onChange: (k: any) => S(k.target.value) }), jsxAny("input", { ...{ name: "goal", maxLength: 500 }, "aria-label": "干成啥样", className: inputCls, placeholder: "干成啥样,一句话", value: j, onChange: (k: any) => L(k.target.value) }), jsxAny("div", { className: "flex gap-2", children: [jsxAny("input", { ...{ name: "requiredCapability", maxLength: 30 }, "aria-label": "要会啥", className: inputCls, placeholder: "要会啥,如 查资料", value: H, onChange: (k: any) => B(k.target.value) }), jsxAny("select", { "aria-label": "谁干", className: inputCls, value: R, onChange: (k: any) => le(k.target.value), children: [jsxAny("option", { value: "", children: "小助手安排" }), e.members.filter((k: any) => k.kind === "Muse" && k.status === "在职").map((k: any) => jsxAny("option", { value: k.key, children: ["@", k.name] }, k.key))] })] }), jsxAny("textarea", {
                                "aria-label": "干完要对上的几条", className: inputCls, rows: 3, placeholder: "干完要对上的几条,每行一条", value: he, onChange: (k: any) => Ie(k.target.value)
                            }), jsxAny("input", { ...FIELDS.createTicket.acceptanceEvidence, "aria-label": "交什么凭据", className: inputCls, placeholder: "交什么凭据:截图/链接/文件/实测结果", value: evReq, onChange: (k: any) => setEvReq(k.target.value) }), jsxAny("input", { ...FIELDS.createTicket.passCondition, "aria-label": "什么样算通过", className: inputCls, placeholder: "什么样算通过:写清通过条件", value: passC, onChange: (k: any) => setPassC(k.target.value) }), jsxAny("div", { className: "flex items-center gap-2", children: [jsxAny("select", { "aria-label": "归到项目", className: `${inputCls} min-w-0 flex-1`, value: Ee, onChange: (k: any) => Xe(k.target.value), children: [jsxAny("option", { value: "", children: "放进哪个项目(必填)" }), e.projects.map((k: any) => jsxAny("option", { value: k.id, children: plain(k.title) }, k.id))] }), jsxAny("label", { className: "flex shrink-0 items-center gap-1.5 text-[13px] font-medium", children: [jsxAny("input", { type: "checkbox", checked: ge, onChange: (k: any) => lt(k.target.checked), "aria-label": "这件是总的活", className: "h-4 w-4" }), "总的活"] })] }), jsxAny("button", { type: "submit", disabled: st.isPending, className: "press w-full rounded-full py-2.5 text-[15px] font-semibold text-white disabled:opacity-50", style: { background: "var(--accent)" }, children: "分下去" })]
                    }), jsxAny("input", { "aria-label": "搜活", className: `${inputCls} mt-3`, placeholder: "搜活、项目、谁干的…", value: Ce, onChange: (k: any) => { xe(k.target.value), ve(12); } }), jsxAny("div", { className: "pt-2", children: jsxAny(Segmented, { label: "按谁干的筛", options: [["all", "全部"], ["boss", "等你定"], ...e.members.filter((m: any) => m.kind === "Muse" && m.status === "在职").map((m: any) => [m.key, m.name])], value: Te, onChange: (k: any) => { Ve(k), ve(12); } }) }), jsxAny("p", { className: "pt-2 text-[12px] text-[var(--dim)]", children: ["等你定的排最前;共 ", Q.length, " 件", F > 0 && !be ? `,干完的 ${F} 件收着` : "", "。"] }), jsxAny("div", { className: "mt-2 space-y-2", children: [Q.length === 0 && jsxAny("p", { className: "py-4 text-center text-[13px] text-[var(--dim)]", children: e.tickets.length === 0 ? "还没有活,分第一件" : "这里没有活" }), jsxAny(TicketGroups, { tickets: Q.slice(0, Qe), allTickets: e.tickets, members: e.members, onOpen: c })] }), Q.length > Qe && jsxAny("button", { type: "button", onClick: () => ve((k: any) => k + 12), className: "press mt-2 w-full rounded-full bg-[var(--fill)] py-2 text-[14px] font-semibold text-[var(--accent)]", children: ["再看 ", Math.min(12, Q.length - Qe), " 件(共 ", Q.length, ")"] }), F > 0 && jsxAny("button", { type: "button", "aria-expanded": be, onClick: () => Ye((k: any) => !k), className: "press mt-2 text-[13px] font-semibold text-[var(--dim)]", children: be ? "▾ 收起" : `▸ 干完的 ${F} 件` }), A.length > 0 && jsxAny("p", { className: "pt-2 text-[12px] font-medium", style: { color: "var(--orange)" }, children: [A.length, " 件活等着换人干,点开选一下。"] })]
            }), jsxAny("div", { className: "card rise mt-3 p-4", style: { animationDelay: "305ms" }, children: [jsxAny("div", { className: "flex items-center justify-between", children: [jsxAny("h2", { className: "text-[15px] font-semibold", children: "把旧消息收成简版" }), a && jsxAny("button", { type: "button", disabled: Kt.isPending, onClick: () => Kt.mutate(), className: "press rounded-full px-3 py-1 text-[13px] font-semibold text-white disabled:opacity-50", style: { background: "var(--accent)" }, children: Kt.isPending ? "收着…" : "现在收" })] }), jsxAny("p", { className: "pt-1 text-[12px] leading-relaxed text-[var(--dim)]", children: ["消息多了自动收成简版,原文一直留着。", e.archives.length ? `已收 ${e.archives.length} 份。` : "还没收过。"] })] }), ce && jsxAny(TicketSheet, { ticket: ce, viewerMemberKey: t, members: e.members, handoffs: e.handoffs, notes: e.noteTasks ?? [], projects: e.projects, canWrite: a, invalidate: n, onError: l, setNotice: i, onClose: () => c(null) })]
    });
}
// v67 协作标记切换(主人定版):设为协作/搁置/恢复/取消协作一键完成,
// 只有主人(或小助手按主人发话)能改,下属只看到状态字。
function CollabControls({
  project: p, viewerMemberKey, canWrite, invalidate, onError, setNotice,
}: {
  project: Project; viewerMemberKey: string | null | undefined; canWrite: boolean;
  invalidate: () => void; onError: (e: unknown) => void;
  setNotice: (s: string, tone?: "info" | "error") => void;
}) {
  const canToggle = canWrite && (!viewerMemberKey || viewerMemberKey === "boss" || viewerMemberKey === "lead");
  const set = useMutation({
    mutationFn: (args: { bossCollab?: boolean; shelved?: boolean }) =>
      api.setProjectCollab({ projectId: p.id, memberKey: viewerMemberKey ?? "boss", ...args }),
    onSuccess: (r) => {
      setNotice(r.shelved
        ? `「${plain(p.title)}」先放着,不显示了。`
        : r.bossCollab
          ? `「${plain(p.title)}」一起干,显示出来了。`
          : `「${plain(p.title)}」不一起干了,不显示。`);
      invalidate();
    },
    onError,
  });
  const chip = p.shelved
    ? { text: "先放着", bg: "var(--orange)" }
    : p.bossCollab
      ? { text: "一起干", bg: "var(--green)" }
      : { text: "没一起干", bg: "var(--faint)" };
  return (
    <span className="flex shrink-0 flex-wrap items-center gap-1.5">
      <span className="rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap text-white"
        style={{ background: chip.bg }}>
        {chip.text}
      </span>
      {canToggle && !p.bossCollab && (
        <button type="button" disabled={set.isPending}
          aria-label={`「${plain(p.title)}」一起干`}
          onClick={() => set.mutate({ bossCollab: true })}
          className="press rounded-full bg-[var(--accent)] px-2.5 py-1 text-[12px] font-bold whitespace-nowrap text-white disabled:opacity-50">
          一起干
        </button>
      )}
      {canToggle && p.shelved && (
        <button type="button" disabled={set.isPending}
          aria-label={`「${plain(p.title)}」接着干`}
          onClick={() => set.mutate({ shelved: false })}
          className="press rounded-full bg-[var(--accent)] px-2.5 py-1 text-[12px] font-bold whitespace-nowrap text-white disabled:opacity-50">
          接着干
        </button>
      )}
      {canToggle && !p.shelved && (
        <button type="button" disabled={set.isPending}
          aria-label={`「${plain(p.title)}」先放着`}
          onClick={() => set.mutate({ shelved: true })}
          className="press rounded-full bg-[var(--fill)] px-2.5 py-1 text-[12px] font-bold whitespace-nowrap text-[var(--orange)] disabled:opacity-50">
          先放着
        </button>
      )}
      {canToggle && p.bossCollab && !p.shelved && (
        <button type="button" disabled={set.isPending}
          aria-label={`「${plain(p.title)}」不一起干了`}
          onClick={() => set.mutate({ bossCollab: false })}
          className="press rounded-full bg-[var(--fill)] px-2.5 py-1 text-[12px] font-bold whitespace-nowrap text-[var(--dim)] disabled:opacity-50">
          不一起干了
        </button>
      )}
    </span>
  );
}

// 管理页协作标记面板:全部项目一行一个,主人在这里切换协作/搁置。
function CollabPanel({
  projects, viewerMemberKey, canWrite, invalidate, onError, setNotice,
}: {
  projects: Project[]; viewerMemberKey: string | null | undefined; canWrite: boolean;
  invalidate: () => void; onError: (e: unknown) => void;
  setNotice: (s: string, tone?: "info" | "error") => void;
}) {
  const [open, setOpen] = useState(false);
  const visibleN = projects.filter(projectVisible).length;
  const shelvedN = projects.filter((p) => p.shelved).length;
  const hiddenN = projects.length - visibleN;
  const sorted = [...projects].sort((a, b) =>
    Number(projectVisible(b)) - Number(projectVisible(a)) ||
    Number(a.shelved) - Number(b.shelved) || a.id - b.id);
  return (
    <div className="card rise mt-3 p-4">
      <button type="button" aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        aria-label={`一起干的项目 ${visibleN} 个,没显示 ${hiddenN} 个,点${open ? "收起" : "开改"}`}
        className="press flex w-full items-center gap-2 text-left">
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-semibold">只干你说一起干的项目</span>
          <span className="block pt-0.5 text-[12px] leading-relaxed text-[var(--dim)]">
            一起干 {visibleN} 个 · 没显示 {hiddenN} 个{shelvedN ? `(先放着 ${shelvedN})` : ""}
            。你没提的不显示、不干。
          </span>
        </span>
        <span aria-hidden className="shrink-0 text-[13px] font-semibold text-[var(--accent)]">
          {open ? "收起 ⌃" : "改一下 ⌄"}
        </span>
      </button>
      {open && (
        <ul className="scroll-native mt-2 max-h-[46svh] space-y-1 overflow-y-auto pr-0.5"
          aria-label="全部项目">
          {sorted.map((p) => (
            <li key={p.id} className="flex items-center gap-2 rounded-xl bg-[var(--fill)] px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{plain(p.title)}</span>
              <CollabControls project={p} viewerMemberKey={viewerMemberKey}
                canWrite={canWrite} invalidate={invalidate}
                onError={onError} setNotice={setNotice} />
            </li>
          ))}
          {projects.length === 0 && (
            <li className="py-3 text-center text-[13px] text-[var(--dim)]">还没有项目</li>
          )}
        </ul>
      )}
    </div>
  );
}

// v62 本周复盘清单(主人批准高效团队方案):周会照着看——
// 慢在哪、重复几次、未闭环几张,全按真实卡/事件算,不估。
function WeeklyReviewPanel({ tickets, board }: { tickets: Ticket[]; board?: Core }) {
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 3600_000;
  const vis = tickets.filter(ticketVisible);
  const active = vis.filter((t) => !["完成", "取消", "已否决", "提案", "冻结"].includes(t.status));
  const waitCheck = active.filter((t) => t.status === "待验收");
  const unclaimed = active.filter((t) => t.status === "待认领");
  const silent = [...active]
    .filter((t) => t.status !== "待验收")
    .sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime())
    .slice(0, 3);
  const weekEvents = vis.flatMap((t) => (t.events ?? []).filter((e) => new Date(e.createdAt).getTime() >= weekAgo));
  const handoffs = weekEvents.filter((e) => e.kind === "交接").length;
  const stucks = weekEvents.filter((e) => e.kind === "卡住").length;
  const doneWeek = vis.filter((t) => t.status === "完成" && new Date(t.updatedAt).getTime() >= weekAgo).length;
  const needBoss = active.filter((t) => t.needBoss).length;
  const waitText = (iso: string) => {
    const mins = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
    if (mins < 60) return `${mins} 分钟没动静`;
    if (mins < 24 * 60) return `${Math.round(mins / 60)} 小时没动静`;
    return `${Math.round(mins / 1440)} 天没动静`;
  };
  const rows: Array<[string, string]> = [
    ["慢在哪", waitCheck.length
      ? `${waitCheck.length} 件干完等看,最久 ${waitText([...waitCheck].sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime())[0]?.updatedAt ?? new Date(now).toISOString())}`
      : unclaimed.length
        ? `${unclaimed.length} 件还没人接`
        : "没有等看的堆着"],
    ["重复几次", `本周换人干 ${handoffs} 次 · 卡住 ${stucks} 次`],
    ["还没干完", `${active.length} 件还没完${needBoss ? `,其中 ${needBoss} 件等主人定` : ""} · 本周干完 ${doneWeek} 件`],
  ];
  return (
    <div className="card rise mt-3 p-4" aria-label="本周复盘">
      <span className="block text-[15px] font-semibold">本周复盘 · 周会照这个改规矩</span>
      <span className="block pt-0.5 text-[12px] leading-relaxed text-[var(--dim)]">
        主人定 · 小助手管事确认 · 小红 查资料 · 小刚 试,不串活。
      </span>
      <ul className="mt-2 space-y-1.5">
        {rows.map(([k, v]) => (
          <li key={k} className="flex gap-2 rounded-xl bg-[var(--fill)] px-3 py-2 text-[13px]">
            <span className="shrink-0 font-bold">{k}</span>
            <span className="min-w-0 text-[var(--dim)]">{v}</span>
          </li>
        ))}
      </ul>
      {board && (() => {
        const dyn = board.dynamic;
        const slowObl = (dyn.obligations ?? []).filter((o) => o.overdue || (o.stageMs.total !== null && o.stageMs.total > 20_000));
        const repeatObl = (dyn.obligations ?? []).filter((o) => o.attempt > 1);
        const ackPending = board.members.filter((m) => m.kind === "Muse" && m.status === "在职" && m.rulesAckVersion < board.groupChatRuleVersion);
        const anomalies: Array<[string, string]> = [
          ["慢", slowObl.length ? slowObl.slice(0, 4).map((o) => `${o.memberName} 原消息#${o.sourceMessageId}${o.overdue ? " 还没回" : ` 用了 ${Math.round((o.stageMs.total ?? 0) / 1000)}秒`}`).join("；") : "没有超 20 秒的回复"],
          ["重复", repeatObl.length ? repeatObl.slice(0, 4).map((o) => `${o.memberName} 原消息#${o.sourceMessageId} 试了 ${o.attempt} 次`).join("；") + `；本周换人 ${handoffs} 次、卡住 ${stucks} 次` : `本周换人 ${handoffs} 次、卡住 ${stucks} 次`],
          ["还没干完", [
            active.length ? `${active.length} 件活还没完` : "",
            (dyn.unrepliedDetail ?? []).length ? `还没回:${(dyn.unrepliedDetail ?? []).slice(-4).map((d) => `#${d.id} ${plain(d.reason)}${d.missingSeats.length ? `(差 ${d.missingSeats.join("、")})` : ""}`).join("；")}` : "",
            dyn.messagesSinceArchive >= dyn.archiveThreshold ? `攒了 ${dyn.messagesSinceArchive} 条没整理,已经排队整理` : `离下次整理还差 ${Math.max(0, dyn.archiveThreshold - dyn.messagesSinceArchive)} 条`,
            ackPending.length ? `规矩没确认:${ackPending.map((m) => `${m.name}(v${m.rulesAckVersion}/v${board.groupChatRuleVersion})`).join("、")}` : "规矩全员已确认",
          ].filter(Boolean).join("；")],
        ];
        return (
          <ul className="mt-2 space-y-1.5" aria-label="这周要改的">
            {anomalies.map(([k, v]) => (
              <li key={k} className="flex gap-2 rounded-xl bg-[var(--fill)] px-3 py-2 text-[13px]">
                <span className="shrink-0 font-bold text-[var(--red)]">{k}</span>
                <span className="min-w-0 leading-relaxed text-[var(--dim)]">{v}</span>
              </li>
            ))}
          </ul>
        );
      })()}
      {silent.length > 0 && (
        <ul className="mt-2 space-y-1" aria-label="最久没动静的活">
          {silent.map((t) => (
            <li key={t.id} className="flex items-baseline gap-2 px-1 text-[12px] text-[var(--dim)]">
              <span className="min-w-0 flex-1 truncate">{plain(t.title)}</span>
              <span className="shrink-0">{t.ownerName ? `@${t.ownerName} · ` : ""}{waitText(t.updatedAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}


// v64/v66 管理页:回复义务逐人时间线(源提交→义务可认领→
// 唤醒→请求开始→请求结束→正式确认→回复入站→发布,偏移
// 相对源提交)+进度 outbox 未同步数。请求已发出不等于已
// 接收,正式确认只认回标。
function ObligationPanel({ board }: { board: Core }) {
  const obligations = board.dynamic.obligations ?? [];
  const unsynced = board.dynamic.outboxUnsynced ?? 0;
  if (obligations.length === 0 && unsynced === 0) return null;
  const secs = (ms: number | null) =>
    ms === null ? "—" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}秒`;
  const stateLabel: Record<string, string> = {
    pending: "还没回", leased: "正在回", sent: "送到了,等他回", published: "已回",
  };
  return (
    <div className="card rise mt-3 p-4" aria-label="谁必须回、每人用了多久">
      <span className="block text-[15px] font-semibold">谁必须回 · 每人用了多久</span>
      <span className="block pt-0.5 text-[13px] leading-normal text-[var(--dim)]">
        谁必须回,名单在这儿记着;送到了不等于回了,回了群里才有消息。
        {unsynced > 0 ? ` 有 ${unsynced} 条进度还没发到群里,正在重试。` : ""}
        {(board.dynamic.unrepliedDetail ?? []).length > 0
          ? ` 还没回的:${(board.dynamic.unrepliedDetail ?? []).map((d) => `#${d.id} ${plain(d.reason)}${d.missingSeats.length ? `(差 ${d.missingSeats.join("、")})` : ""}`).join("；")}。`
          : " 真人消息都回齐了。"}
        {` 已整理存档 ${board.dynamic.archiveCount ?? 0} 次,上次整理后又攒了 ${board.dynamic.messagesSinceArchive} 条(攒满 ${board.dynamic.archiveThreshold} 条自动整理)。`}
      </span>
      <ul className="mt-2 space-y-1.5">
        {obligations.slice(0, 12).map((o) => (
          <li key={o.id} className="rounded-xl bg-[var(--fill)] px-3 py-2 text-[13px] leading-normal">
            <span className="font-bold">
              {o.memberName} · {o.kind === "primary" ? "主要他回" : "必须回"} · {stateLabel[o.state] ?? o.state}
              {o.overdue ? " · 还没回" : ""}
            </span>
            <span className="block text-[var(--dim)]">
              原消息#{o.sourceMessageId} · 试了 {o.attempt} 次 · 一共 {secs(o.stageMs.total)}
            </span>
            <span className="block text-[12px] text-[var(--dim)]" aria-label={`${o.memberName}每段用了多久`}>
              落库到叫醒 {secs(o.stageMs.wake ?? null)} · 叫醒到已读 {secs(o.stageMs.read ?? null)} · 已读到发出 {secs(o.stageMs.publishFromRead ?? null)}
            </span>
            <span className="mt-1 flex flex-wrap items-center gap-x-1 gap-y-1 text-[12px] leading-normal text-[var(--dim)]" aria-label={`${o.memberName}用了多久`}>
              {(o.timeline ?? []).map((st, i) => (
                <span key={st.label} className="inline-flex items-center gap-1">
                  {i > 0 ? <span aria-hidden="true">→</span> : null}
                  <span className={st.offsetMs === null ? "opacity-50" : "font-semibold text-[var(--text)]"}>
                    {plain(st.label)} {st.offsetMs === null ? "还没" : `+${secs(st.offsetMs)}`}
                  </span>
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ManageTab({
  board,
  viewerMemberKey,
  ownerPresent,
  peerPresent: _peerPresent,
  peerName: _peerName,
  chatCount,
  memories,
  canWrite,
  invalidate,
  onError,
  setNotice,
  onJump,
}: {
  board: Core;
  viewerMemberKey: string | null;
  ownerPresent: boolean;
  peerPresent: boolean;
  peerName: string;
  chatCount: number;
  memories: Memory[];
  canWrite: boolean;
  invalidate: () => void;
  onError: (e: unknown) => void;
  setNotice: (s: string, tone?: "info" | "error") => void;
  onJump: (tab: TabKey) => void;
}) {
  // 管理画布(v35 主人定):无限画布可拖拽缩放,主人顶层、小助手
  // 领导层、下属 Muse 层,连线看层级汇报;新 Muse 注册后自动
  // 加节点。点节点看详情、当前任务,直接派活。配色圆角动效与
  // 五页苹果毛玻璃统一:节点卡同 .card,控件同 .glass,入场 rise。
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const pinchAtRef = useRef(0);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const zoomLabelRef = useRef<HTMLSpanElement | null>(null);
  // 平移/缩放直写 DOM transform(v60):拖拽每帧不触发 React
  // 重渲染整张画布,手机上不卡;fit/按钮缩放带过渡动画。
  const viewRef = useRef({ x: 180, y: 255, k: 0.85 });
  const applyView = (v: { x: number; y: number; k: number }, animate = false) => {
    viewRef.current = v;
    const world = worldRef.current;
    if (world) {
      world.style.transition = animate ? "transform 0.38s cubic-bezier(0.32,0.72,0,1)" : "none";
      world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`;
    }
    if (zoomLabelRef.current)
      zoomLabelRef.current.textContent = `${Math.round(v.k * 100)}%`;
  };
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ dist: number; k: number; wx: number; wy: number } | null>(null);
  const movedRef = useRef(0);
  const fittedRef = useRef(false);

  // 名册只留主人+三个 Muse(v60 主人定):其他 Muse 的真人
  // 不进画布/名册,历史与归属显示走 MEMBER_NAME 不受影响。
  const members: Member[] = (board.members.length
    ? board.members
    : ([
        { key: "boss", name: "主人", kind: "真人", role: "决策", capabilities: ["定方向", "看行不行"], status: "在职", side: "owner", note: "", load: 0, muted: false, lastSeenAt: null, typing: false },
        { key: "lead", name: "小助手", kind: "Muse", role: "领导", capabilities: ["管事", "分活", "收活"], status: "在职", side: "owner", note: "", load: 0, muted: false, lastSeenAt: null, typing: false },
        { key: "peer1-muse", name: "小红的 Muse", kind: "Muse", role: "执行", capabilities: ["执行", "调研"], status: "在职", side: "peer", note: "", load: 0, muted: false, lastSeenAt: null, typing: false },
        { key: "peer2-muse", name: "小刚的 Muse", kind: "Muse", role: "执行", capabilities: ["执行", "调研"], status: "在职", side: "peer", note: "", load: 0, muted: false, lastSeenAt: null, typing: false },
      ] as Member[])).filter((m) => !(m.kind === "真人" && m.key !== "boss"));
  const activeMembers = members.filter((m) => m.status !== "停用");
  const bossMember = activeMembers.find((m) => m.key === "boss");
  const leader = activeMembers.find((m) => m.key === "lead");
  const subs = activeMembers
    .filter((m) => m.kind === "Muse" && m.key !== "lead")
    .sort((a, b) => a.key.localeCompare(b.key));
  // 画布重排(v60 主人定:更有逻辑、美观):四层居中对齐网格——
  // 主人(决策)→小助手(统筹)→执行 Muse→任务卡,列距统一 216,
  // 行距统一,连线走总线式直角折线带箭头,不交叉不穿卡。
  const COL = 188;
  const subX = (i: number) => (i - (subs.length - 1) / 2) * COL;
  type NodePos = { member: Member; x: number; y: number; layer: string };
  const nodes: NodePos[] = [
    ...(bossMember ? [{ member: bossMember, x: 0, y: -272, layer: "主人" }] : []),
    ...(leader ? [{ member: leader, x: 0, y: -118, layer: "管事的" }] : []),
    ...subs.map((m, i) => ({ member: m, x: subX(i), y: 42, layer: "干活的" })),
  ];
  const posOf = (key: string) => nodes.find((n) => n.member.key === key);
  const bossPos = posOf("boss");
  const weiPos = posOf("lead");
  // 任务层:每位 Muse 名下未闭环卡(最多 2 张/人,主卡优先),
  // 卡列按 [小助手, ...执行] 统一列距居中,连线直角折下不交叉。
  const cardOwners = [leader, ...subs].filter((m): m is Member => !!m);
  const allCardNodes = cardOwners.flatMap((m, i) => {
    const mine = board.tickets
      .filter((t) => t.ownerKey === m.key && ACTIVE_CARD.includes(t.status) && ticketVisible(t))
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.id - b.id)
      .slice(0, 2);
    return mine.map((t, j) => ({
      ticket: t, owner: m,
      x: (i - (cardOwners.length - 1) / 2) * COL,
      y: 196 + j * 86,
    }));
  });
  const [openTicketId, setOpenTicketId] = useState<number | null>(null);
  const openTicket = board.tickets.find((t) => t.id === openTicketId) ?? null;

  const onlineOf = (m: Member): boolean => {
    if (m.key === "boss") return ownerPresent;
    if (m.key === "lead") return true;
    if (m.typing) return true;
    return (
      m.status === "在职" &&
      !!m.lastSeenAt &&
      Date.now() - new Date(m.lastSeenAt).getTime() < 5 * 60_000
    );
  };
  const currentTaskOf = (m: Member): string => {
    const mine = board.tickets.filter(
      (t) => t.ownerKey === m.key && ACTIVE_CARD.includes(t.status) && ticketVisible(t),
    );
    const first =
      mine.find((t) => t.status === "卡住") ??
      mine.find((t) => t.status === "进行中") ??
      mine[0];
    if (m.key === "boss") {
      const need = board.tickets.filter((t) => t.needBoss && ACTIVE_CARD.includes(t.status) && ticketVisible(t)).length;
      return need ? `${need} 件活等你定` : "你定方向,看结果";
    }
    if (first) return `${first.status} · ${first.title}`;
    return m.load ? `手里 ${m.load} 件活` : "等着干活";
  };

  // 默认适应全图(v36):按节点包围盒缩放,手机一屏看清整张层级;
  // 顶部留提示字、底部留统计/缩放胶囊与导航,控件不遮节点。
  const fit = () => {
    const el = canvasRef.current;
    if (!el || nodes.length === 0) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    const xs = [...nodes.map((n) => n.x), ...allCardNodes.map((n) => n.x)];
    const ys = [...nodes.map((n) => n.y), ...allCardNodes.map((n) => n.y)];
    const minX = Math.min(...xs) - 96;
    const maxX = Math.max(...xs) + 96;
    const minY = Math.min(...ys) - 100;
    const maxY = Math.max(...ys) + 76;
    const topReserve = 44;
    const bottomReserve = w < 640 ? 128 : 60;
    const availH = Math.max(240, h - topReserve - bottomReserve);
    // 适应一屏找全成员(v79):缩放下限放开到 0.2,成员再多
    // 也整张进一屏,不靠 0.35 地板把两边节点切掉。
    const k = Math.min(
      1,
      Math.max(0.2, Math.min((w - 16) / (maxX - minX), availH / (maxY - minY))),
    );
    setFocusedKey(null);
    applyView({
      x: w / 2 - ((minX + maxX) / 2) * k,
      y: topReserve + availH / 2 - ((minY + maxY) / 2) * k,
      k,
    }, true);
  };
  // 默认可读缩放(v74 截图硬伤):不再默认适应全图把字缩到
  // 55% 看不清。手机 85%、桌面 100%,主人层贴顶居中,两侧
  // 节点拖拽看;「适应」按钮仍可一键看全图。
  const initialView = () => {
    const el = canvasRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const k = w < 640 ? 0.85 : 1;
    const topY = Math.min(...nodes.map((n) => n.y)) - 72;
    applyView({ x: w / 2, y: 44 - topY * k, k });
  };
  useEffect(() => {
    if (!fittedRef.current) {
      fittedRef.current = true;
      initialView();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 滚轮缩放(桌面):原生非 passive 监听,画布上滚轮不滚页面。
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const v = viewRef.current;
      const k = Math.min(2.2, Math.max(0.35, v.k * Math.exp(-e.deltaY * 0.0016)));
      const wx = (cx - v.x) / v.k;
      const wy = (cy - v.y) / v.k;
      applyView({ k, x: cx - wx * k, y: cy - wy * k });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const zoomBy = (factor: number) => {
    const el = canvasRef.current;
    const cx = (el?.clientWidth ?? 360) / 2;
    const cy = (el?.clientHeight ?? 520) / 2;
    const v = viewRef.current;
    const k = Math.min(2.2, Math.max(0.35, v.k * factor));
    const wx = (cx - v.x) / v.k;
    const wy = (cy - v.y) / v.k;
    applyView({ k, x: cx - wx * k, y: cy - wy * k }, true);
  };

  // 点下属一次居中放大(v79 开工卡):放大到名字字号至少
  // 14px(名字 15px,缩放 >=0.94;取 1 留余量),节点居中
  // 不丢;已经居中且够大时再点才开详情派活。带 0.38s
  // 过渡,误触也不会突然跳走。点「适应」一次回总览。
  const focusNode = (node: NodePos) => {
    const el = canvasRef.current;
    if (!el) return;
    const v = viewRef.current;
    const cx = el.clientWidth / 2;
    const cy = el.clientHeight / 2;
    const sx = v.x + node.x * v.k;
    const sy = v.y + node.y * v.k;
    if (v.k >= 0.94 && Math.abs(sx - cx) < 56 && Math.abs(sy - cy) < 96) {
      setSelectedKey(node.member.key);
      return;
    }
    const k = Math.min(1.2, Math.max(v.k, 1));
    applyView({ k, x: cx - node.x * k, y: cy - node.y * k }, true);
    setFocusedKey(node.member.key);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
    if (pointersRef.current.size === 0) movedRef.current = 0;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    setDragging(true);
    if (pointersRef.current.size === 2) {
      pinchAtRef.current = Date.now();
      const pts = [...pointersRef.current.values()];
      const a = pts[0] ?? { x: 0, y: 0 };
      const b = pts[1] ?? { x: 0, y: 0 };
      const rect = canvasRef.current?.getBoundingClientRect();
      const mx = (a.x + b.x) / 2 - (rect?.left ?? 0);
      const my = (a.y + b.y) / 2 - (rect?.top ?? 0);
      pinchRef.current = {
        dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        k: viewRef.current.k,
        wx: (mx - viewRef.current.x) / viewRef.current.k,
        wy: (my - viewRef.current.y) / viewRef.current.k,
      };
    }
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const prev = pointersRef.current.get(e.pointerId);
    if (!prev) return;
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    movedRef.current += Math.abs(dx) + Math.abs(dy);
    if (pointersRef.current.size === 2 && pinchRef.current) {
      const pts = [...pointersRef.current.values()];
      const a = pts[0] ?? { x: 0, y: 0 };
      const b = pts[1] ?? { x: 0, y: 0 };
      const rect = canvasRef.current?.getBoundingClientRect();
      const mx = (a.x + b.x) / 2 - (rect?.left ?? 0);
      const my = (a.y + b.y) / 2 - (rect?.top ?? 0);
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const pinch = pinchRef.current;
      const k = Math.min(2.2, Math.max(0.35, (pinch.k * dist) / pinch.dist));
      applyView({ k, x: mx - pinch.wx * k, y: my - pinch.wy * k });
    } else if (pointersRef.current.size === 1) {
      applyView({ ...viewRef.current, x: viewRef.current.x + dx, y: viewRef.current.y + dy });
    }
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (pointersRef.current.size === 0) setDragging(false);
  };

  const selected = members.find((m) => m.key === selectedKey) ?? null;
  // 与项目页同一口径(v75):以活的实际状态为准,不看项目字段。
  const running = board.projects.filter(
    (p) => projectVisible(p) &&
      projectEff(p, board.tickets.filter((t) => t.projectId === p.id)).state === "正在干",
  ).length;
  const awaiting = board.projects.filter(
    (p) => projectVisible(p) &&
      projectEff(p, board.tickets.filter((t) => t.projectId === p.id)).state === "等你看",
  ).length;
  const nextMeeting = board.meetings
    .filter((m) => m.status === "已定" && m.chosenSlot)
    .sort((a, b) => (a.chosenSlot ?? "").localeCompare(b.chosenSlot ?? ""))[0];

  // 直角折线(v60):先竖下到行间空隙,再横移到目标列,再竖下
  // 带箭头——方向明确、只走空隙、不交叉不穿卡。
  const elbow = (x1: number, y1: number, x2: number, y2: number) => {
    const midY = y1 + Math.max(18, (y2 - y1) / 2);
    return x1 === x2
      ? `M ${x1} ${y1} L ${x2} ${y2}`
      : `M ${x1} ${y1} L ${x1} ${midY} L ${x2} ${midY} L ${x2} ${y2}`;
  };
  const bandXs = [...nodes.map((n) => n.x), ...allCardNodes.map((n) => n.x)];
  const bandLeft = Math.min(...bandXs) - 104;
  const bandWidth = Math.max(...bandXs) - Math.min(...bandXs) + 208;
  const bands = [
    { label: "主人定方向", y: -272 },
    { label: "小助手管事,分活收活", y: -118 },
    { label: "干活的 Muse", y: 42 },
    ...(allCardNodes.length ? [{ label: "项目和活", y: 196 }] : []),
  ];

  return (
    <section>
      <PageHeader title="管理" sub="主人 → 小助手 → 干活的 Muse" />
      {/* v36:画布填满首屏(顶栏以下到视口底),下面的卡片整张在
          折叠线外,底部导航下不再露字;控件抬到导航上方。 */}
      <div
        ref={canvasRef}
        role="application"
        data-canvas="true"
        aria-label="管理画布:拖拽平移,双指或滚轮缩放,点谁谁居中放大,再点看详情派活"
        className="relative mt-3 h-[calc(100svh-118px)] min-h-[520px] touch-none overflow-hidden rounded-[24px] select-none sm:h-[560px] sm:min-h-0 lg:h-[calc(100svh-132px)] lg:min-h-[620px]"
        style={{
          background:
            "radial-gradient(circle, color-mix(in srgb, var(--dim) 22%, transparent) 1px, transparent 1.2px)",
          backgroundSize: "22px 22px",
          backgroundColor: "color-mix(in srgb, var(--surface) 55%, transparent)",
          cursor: dragging ? "grabbing" : "grab",
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {/* 层级带标签,跟画布一起动 */}
        <div
          ref={worldRef}
          className="absolute top-0 left-0 will-change-transform"
          style={{
            transform: "translate(180px, 255px) scale(0.85)",
            transformOrigin: "0 0",
          }}
        >
          {bands.map((band) => (
            <div
              key={band.label}
              aria-hidden
              className="absolute rounded-[28px]"
              style={{
                left: bandLeft,
                top: band.y - 72,
                width: bandWidth,
                height: band.y === 196 ? 200 : 144,
                background: "color-mix(in srgb, var(--surface) 38%, transparent)",
                border: "0.5px solid color-mix(in srgb, var(--border) 70%, transparent)",
              }}
            >
              <span className="absolute top-2 left-3 rounded-full bg-[var(--fill)] px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[var(--dim)]">
                {band.label}
              </span>
            </div>
          ))}
          <svg
            aria-hidden
            className="fade-in absolute overflow-visible"
            style={{ left: -760, top: -440 }}
            width="1520"
            height="980"
            viewBox="-760 -440 1520 980"
          >
            <defs>
              <marker id="canvas-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--accent)" />
              </marker>
              <marker id="canvas-arrow-dim" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill="color-mix(in srgb, var(--dim) 70%, transparent)" />
              </marker>
            </defs>
            {bossPos && weiPos && (
              <path d={elbow(bossPos.x, bossPos.y + 56, weiPos.x, weiPos.y - 58)} fill="none" stroke="var(--accent)" strokeWidth="2.2" opacity="0.8" markerEnd="url(#canvas-arrow)" />
            )}
            {weiPos && subs.map((m) => {
              const to = posOf(m.key);
              if (!to) return null;
              return (
                <path key={m.key} d={elbow(weiPos.x, weiPos.y + 56, to.x, to.y - 58)} fill="none" stroke="color-mix(in srgb, var(--dim) 60%, transparent)" strokeWidth="1.8" markerEnd="url(#canvas-arrow-dim)" />
              );
            })}
            {allCardNodes.map((c, idx) => {
              const ownerPos = posOf(c.owner.key);
              const prevCard = allCardNodes[idx - 1];
              const chained = prevCard && prevCard.owner.key === c.owner.key;
              const fromX = chained ? prevCard.x : (ownerPos?.x ?? c.x);
              const fromY = chained ? prevCard.y + 36 : (ownerPos ? ownerPos.y + 56 : c.y - 80);
              return (
                <path key={c.ticket.id} d={elbow(fromX, fromY, c.x, c.y - 38)} fill="none" stroke="color-mix(in srgb, var(--dim) 45%, transparent)" strokeWidth="1.5" strokeDasharray={c.owner.key === "lead" && !chained ? "4 4" : undefined} markerEnd="url(#canvas-arrow-dim)" />
              );
            })}
          </svg>
          {nodes.map((node, i) => {
            const m = node.member;
            const online = onlineOf(m);
            const isLeader = m.key === "lead";
            const isBoss = m.key === "boss";
            return (
              <button
                key={m.key}
                type="button"
                aria-label={`${m.name},${node.layer},${online ? "在线" : "离线"},${currentTaskOf(m)}。点一次居中放大,再点看详情派活`}
                onClick={() => {
                  if (movedRef.current > 8 || Date.now() - pinchAtRef.current < 350) return;
                  focusNode(node);
                }}
                className="glass-strong rise absolute w-[172px] rounded-[20px] p-3 text-left shadow-lg"
                style={{
                  left: node.x - 86,
                  top: node.y - 52,
                  animationDelay: `${i * 60}ms`,
                  outline: isLeader
                    ? "1.5px solid var(--accent)"
                    : isBoss
                      ? "1.5px solid color-mix(in srgb, var(--accent) 45%, transparent)"
                      : undefined,
                  outlineOffset: -1.5,
                }}
              >
                <span className="flex items-center gap-2.5">
                  <span
                    aria-hidden
                    className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-[15px] font-bold text-white"
                    style={{ background: memberColor(m.key, members) }}
                  >
                    {m.name.slice(0, 1)}
                    <span
                      className={`absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full border-2 ${online ? "pulse-dot" : ""}`}
                      style={{
                        background: online ? "var(--green)" : "var(--faint)",
                        borderColor: "var(--surface)",
                      }}
                    />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[15px] leading-tight font-bold break-words">{m.name}</span>
                    <span className="block truncate text-[11px] text-[var(--dim)]">
                      {m.kind} · {m.role} · {online ? "在线" : m.status}
                    </span>
                  </span>
                </span>
                {m.capabilities.length > 0 && (
                  <span className="flex flex-wrap gap-1 pt-2">
                    {m.capabilities.slice(0, 3).map((c) => (
                      <MiniChip key={c} text={c} />
                    ))}
                    {m.capabilities.length > 3 && <MiniChip text={`+${m.capabilities.length - 3}`} />}
                  </span>
                )}
                <span className="mt-2 line-clamp-2 block min-h-[32px] text-[12px] leading-4 text-[var(--dim)]">
                  {currentTaskOf(m)}
                </span>
              </button>
            );
          })}
          {allCardNodes.map((c, i) => (
            <button
              key={c.ticket.id}
              type="button"
              aria-label={`${plain(c.ticket.title)},${plainStatus(c.ticket.status)},@${c.owner.name} 干。点开看`}
              onClick={() => {
                if (movedRef.current > 8 || Date.now() - pinchAtRef.current < 350) return;
                setOpenTicketId(c.ticket.id);
              }}
              className="glass rise absolute w-[168px] rounded-[16px] p-2.5 text-left"
              style={{ left: c.x - 84, top: c.y - 34, animationDelay: `${180 + i * 50}ms` }}
            >
              <span className="flex items-center gap-1.5">
                <span
                  aria-hidden
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: c.ticket.status === "卡住" || c.ticket.needBoss ? "var(--red)" : c.ticket.status === "待验收" ? "var(--orange)" : "var(--accent)" }}
                />
                <span className="min-w-0 flex-1 truncate text-[12px] font-bold">{plain(c.ticket.title)}</span>
                {c.ticket.isPrimary ? (
                  <span className="shrink-0 rounded-full bg-[var(--accent)] px-1.5 py-px text-[9px] font-bold text-white">总的活</span>
                ) : null}
              </span>
              <span className="block truncate pt-1 text-[11px] text-[var(--dim)]">
                {c.ticket.status}
                {c.ticket.progress !== null && c.ticket.progress !== undefined ? ` · ${c.ticket.progress}%` : ""}
                {c.ticket.needBoss ? " · 等你定" : c.ticket.stage ? ` · ${plain(c.ticket.stage)}` : ""}
              </span>
            </button>
          ))}
        </div>
        {/* 画布控件:毛玻璃胶囊,同五页 chrome;手机上抬到导航上方 */}
        <div className="glass absolute right-3 bottom-safe-offset-20 flex items-center gap-1 rounded-full p-1 sm:bottom-3" onPointerDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            aria-label="画布缩小"
            onClick={() => zoomBy(0.8)}
            className="press flex h-8 w-8 items-center justify-center rounded-full text-[17px] font-bold text-[var(--dim)]"
          >
            −
          </button>
          <span ref={zoomLabelRef} className="min-w-[36px] text-center text-[11px] font-semibold text-[var(--dim)]">
            85%
          </span>
          <button
            type="button"
            aria-label="画布放大"
            onClick={() => zoomBy(1.25)}
            className="press flex h-8 w-8 items-center justify-center rounded-full text-[17px] font-bold text-[var(--dim)]"
          >
            +
          </button>
          <button
            type="button"
            aria-label="画布适应屏幕"
            onClick={fit}
            className="press rounded-full px-2.5 py-1.5 text-[12px] font-semibold text-[var(--accent)]"
          >
            适应
          </button>
        </div>
        <p className="glass absolute top-2.5 left-2.5 rounded-full px-2.5 py-1 text-[10px] font-medium whitespace-nowrap text-[var(--dim)]">
          {focusedKey ? "再点一次看详情派活 · 点适应回总览" : "拖拽 · 双指缩放 · 点谁谁居中放大"}
        </p>
        {/* 统计收进画布内小胶囊(v36),不再在画布下占一张卡露头 */}
        <div className="glass absolute bottom-safe-offset-32 left-3 flex items-center rounded-full px-1 py-0.5 sm:bottom-3" onPointerDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => onJump("projects")}
            aria-label={`进行中项目 ${running} 个,点开看项目`}
            className="press rounded-full px-1.5 py-1 text-[11px] whitespace-nowrap text-[var(--dim)]"
          >
            进行中 <span className="font-bold text-[var(--text)]">{running}</span>
          </button>
          <span aria-hidden className="h-3 w-px bg-[var(--border)]" />
          <button
            type="button"
            onClick={() => onJump("projects")}
            aria-label={`等你看的项目 ${awaiting} 个,点开看`}
            className="press rounded-full px-1.5 py-1 text-[11px] whitespace-nowrap text-[var(--dim)]"
          >
            等你看{" "}
            <span className="font-bold" style={{ color: awaiting ? "var(--orange)" : "var(--text)" }}>
              {awaiting}
            </span>
          </button>
          <span aria-hidden className="h-3 w-px bg-[var(--border)]" />
          <button
            type="button"
            onClick={() => onJump("chat")}
            aria-label={`群聊消息 ${chatCount} 条,点开看群聊`}
            className="press rounded-full px-1.5 py-1 text-[11px] whitespace-nowrap text-[var(--dim)]"
          >
            群聊 <span className="font-bold text-[var(--text)]">{chatCount}</span>
          </button>
        </div>
      </div>

      <button
        type="button"
        onClick={() => setMemoryOpen(true)}
        aria-label={`记下来的事,${memories.length} 条,点开看`}
        className="card press rise mt-3 block w-full p-4 text-left"
      >
        <span className="flex items-center justify-between">
          <span className="text-[15px] font-semibold">记下来的事</span>
          <span className="rounded-full bg-[var(--fill)] px-2 py-0.5 text-[12px] font-semibold text-[var(--dim)]">
            {memories.length} 条
          </span>
        </span>
        <span className="block pt-1 text-[13px] leading-relaxed text-[var(--dim)]">
          {memories.length
            ? memories.slice(0, 2).map((m) => plain(m.title)).join("；")
            : "定下来的规矩会自动记到这里"}
        </span>
      </button>
      {memoryOpen && (
        <MemorySheet
          memories={memories}
          archives={board.archives ?? []}
          canWrite={canWrite}
          invalidate={invalidate}
          onError={onError}
          setNotice={setNotice}
          onClose={() => setMemoryOpen(false)}
          onSourceTap={() => {
            setMemoryOpen(false);
            onJump("chat");
          }}
        />
      )}

      <CollabPanel
        projects={board.projects}
        viewerMemberKey={viewerMemberKey}
        canWrite={canWrite}
        invalidate={invalidate}
        onError={onError}
        setNotice={setNotice}
      />
      <WeeklyReviewPanel tickets={board.tickets} board={board} />
      <ObligationPanel board={board} />
      <DynamicManage
        board={board}
        viewerMemberKey={viewerMemberKey}
        canWrite={canWrite}
        invalidate={invalidate}
        onError={onError}
        setNotice={setNotice}
      />
      <p className="rise pt-4 text-center text-[13px] text-[var(--dim)]">
        {nextMeeting?.chosenSlot
          ? `下次碰头 ${fmtSlot(nextMeeting.chosenSlot)} · ${nextMeeting.title}`
          : "周会 周五 20:00"}
      </p>

      {selected && (
        <MemberCanvasSheet
          key={selected.key}
          member={selected}
          members={members}
          board={board}
          online={onlineOf(selected)}
          currentTask={currentTaskOf(selected)}
          viewerMemberKey={viewerMemberKey}
          canWrite={canWrite}
          invalidate={invalidate}
          onError={onError}
          setNotice={setNotice}
          onClose={() => setSelectedKey(null)}
        />
      )}
      {openTicket && (
        <TicketSheet
          ticket={openTicket}
          viewerMemberKey={viewerMemberKey}
          members={board.members}
          handoffs={board.handoffs}
          notes={board.noteTasks ?? []}
          projects={board.projects}
          allTickets={board.tickets}
          canWrite={canWrite}
          invalidate={invalidate}
          onError={onError}
          setNotice={setNotice}
          onClose={() => setOpenTicketId(null)}
        />
      )}
    </section>
  );
}

function MemberCanvasSheet({
  member: m,
  members,
  board,
  online,
  currentTask,
  viewerMemberKey,
  canWrite,
  invalidate,
  onError,
  setNotice,
  onClose,
}: {
  member: Member;
  members: Member[];
  board: Core;
  online: boolean;
  currentTask: string;
  viewerMemberKey: string | null;
  canWrite: boolean;
  invalidate: () => void;
  onError: (e: unknown) => void;
  setNotice: (s: string, tone?: "info" | "error") => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const [projectId, setProjectId] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [evidenceReq, setEvidenceReq] = useState("");
  const [passCond, setPassCond] = useState("");
  const [err, setErr] = useState("");
  const myTickets = board.tickets.filter(
    (t) => t.ownerKey === m.key && ACTIVE_CARD.includes(t.status) && ticketVisible(t),
  );
  const dispatch = useMutation({
    mutationFn: () =>
      api.createTicket({
        memberKey: viewerMemberKey ?? "boss",
        title: title.trim(),
        goal: "",
        ownerKey: m.key,
        requiredCapability: "",
        priority: "P2",
        milestones: [{ label: acceptance.trim(), weight: 1 }],
        acceptanceEvidence: evidenceReq.trim(),
        passCondition: passCond.trim(),
        detail: "",
        caveat: "无",
        projectId: Number(projectId),
        isPrimary: false,
        needBoss: m.key === "boss",
        proposalReason: "管理画布派活",
      }),
    onSuccess: (r) => {
      setNotice(
        r.proposal
          ? `提议已记下,同意了才算正式的活`
          : `任务卡#${r.id} 已派给 @${r.ownerName ?? m.name}`,
      );
      invalidate();
      onClose();
    },
    onError,
  });
  return (
    <Sheet title={m.name} onClose={onClose}>
      <div className="flex items-center gap-3">
        <span
          aria-hidden
          className="relative flex h-12 w-12 items-center justify-center rounded-full text-[18px] font-bold text-white"
          style={{ background: memberColor(m.key, members) }}
        >
          {m.name.slice(0, 1)}
          <span
            className={`absolute -right-0.5 -bottom-0.5 h-3.5 w-3.5 rounded-full border-2 ${online ? "pulse-dot" : ""}`}
            style={{ background: online ? "var(--green)" : "var(--faint)", borderColor: "var(--surface)" }}
          />
        </span>
        <div className="min-w-0">
          <p className="text-[15px] font-semibold">
            {m.kind} · {m.role}
          </p>
          <p className="text-[13px] text-[var(--dim)]">
            {online ? "在线" : m.status} · {m.side === "owner" ? "主人这边" : "小红 这边"}
            {m.load ? ` · 手里 ${m.load} 件活` : ""}
          </p>
        </div>
      </div>
      {m.capabilities.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-3">
          {m.capabilities.map((c) => (
            <MiniChip key={c} text={plain(c)} color="var(--accent)" />
          ))}
        </div>
      )}
      {m.note && <p className="pt-3 text-[14px] leading-6 text-[var(--dim)]">{plain(m.note)}</p>}
      <p className="pt-3 text-[14px] leading-6">
        <span className="font-semibold">现在干的:</span>
        {currentTask}
      </p>
      {myTickets.length > 0 && (
        <ul className="space-y-1.5 pt-2">
          {myTickets.slice(0, 5).map((t) => (
            <li key={t.id} className="flex items-center gap-2 rounded-xl bg-[var(--fill)] px-3 py-2">
              <MiniChip text={plainStatus(t.status)} color={TICKET_TONE[t.status] ?? "var(--dim)"} />
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                {plain(t.title)}
              </span>
              <span className="shrink-0 text-[12px] font-bold whitespace-nowrap text-[var(--accent)]">
                {progressLabel(t)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {canWrite && m.kind === "Muse" && m.status !== "停用" && (
        <form
          className="mt-5 space-y-2.5 rounded-[16px] bg-[var(--fill)] p-3.5"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (!title.trim()) {
              setErr("先写卡名。");
              return;
            }
            if (!projectId) {
              setErr("每张卡要归到一个项目,先选项目。");
              return;
            }
            if (!acceptance.trim()) {
              setErr("写清怎么算干完,缺了退回。");
              return;
            }
            setErr("");
            dispatch.mutate();
          }}
        >
          <p className="text-[15px] font-bold">派活给 @{m.name}</p>
          <input
            {...FIELDS.createTicket.title}
            aria-label="卡名"
            className={`${inputCls} bg-[var(--surface)]`}
            placeholder="卡名:要做什么"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <select
            aria-label="归到项目"
            className={`${inputCls} bg-[var(--surface)]`}
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
          >
            <option value="">选所属项目(必填)</option>
            {board.projects.filter(projectVisible).map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
          <input
            {...FIELDS.createTicket.milestones.label}
            aria-label="干成啥样算完"
            className={`${inputCls} bg-[var(--surface)]`}
            placeholder="怎么算干完:做到什么样算完成"
            value={acceptance}
            onChange={(e) => setAcceptance(e.target.value)}
          />
          <input
            {...FIELDS.createTicket.acceptanceEvidence}
            aria-label="交什么凭据"
            className={`${inputCls} bg-[var(--surface)]`}
            placeholder="交什么凭据:截图/链接/文件/实测结果"
            value={evidenceReq}
            onChange={(e) => setEvidenceReq(e.target.value)}
          />
          <input
            {...FIELDS.createTicket.passCondition}
            aria-label="什么样算通过"
            className={`${inputCls} bg-[var(--surface)]`}
            placeholder="什么样算通过:写清通过条件"
            value={passCond}
            onChange={(e) => setPassCond(e.target.value)}
          />
          {err && <p className="text-[14px] font-medium text-[var(--red)]">{err}</p>}
          <button
            type="submit"
            disabled={dispatch.isPending}
            className="press w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            派活给 @{m.name}
          </button>
        </form>
      )}
    </Sheet>
  );
}

/* ---------------- 项目:照工作间工作台的 UI 与同步事件节点 ---------------- */

// 节点类型配色,同工作台 EventDot / eventKindStyle。
const NODE_TONE: Record<string, string> = {
  创建: "#0a84ff",
  进度: "var(--orange)",
  状态: "#ff9f0a",
  节点: "#8e8e93",
  完成: "var(--green)",
  备注: "#8e8e93",
};

type ProjectNode = Project["updates"][number];

function NodeDot({ kind }: { kind: string }) {
  return (
    <span
      aria-hidden
      className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full"
      style={{ background: NODE_TONE[kind] ?? "#8e8e93" }}
    />
  );
}

function NodeKindPill({ kind }: { kind: string }) {
  const tone = NODE_TONE[kind] ?? "#8e8e93";
  return (
    <span
      className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap"
      style={{ color: tone, background: `color-mix(in srgb, ${tone} 15%, transparent)` }}
    >
      {plain(kind)}
    </span>
  );
}

function ProjectsTab({
  viewerMemberKey,
  projects,
  tickets,
  members,
  handoffs,
  notes,
  canWrite,
  invalidate,
  onError,
  setNotice,
}: TabProps & { projects: Project[]; tickets: Ticket[]; members: Member[]; handoffs: Handoff[]; notes: NoteTask[] }) {
  // 一个筛选栏(v33,原来两排合并):默认「全部」;待拍板带红徽章排第二,
  // 后面依次负责人与项目归属。选哪个就只看哪个,不再两排叠加猜。
  type ProjectFilter = string;
  const [filter, setFilter] = useState<ProjectFilter>("all");
  const ownerFilter: CardOwnerFilter =
    filter === "owner" || filter === "peer" ? "all" : filter;
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [openTicketId, setOpenTicketId] = useState<number | null>(null);
  const [cardLimit, setCardLimit] = useState(8);
  // 卡多了分页露,不一次全堆上屏:置顶/提案/我负责各先露5张,
  // 项目先露6个,已完成项目整组折叠,点「再看」逐批展开。
  const [pinnedLimit, setPinnedLimit] = useState(5);
  const [projectLimit, setProjectLimit] = useState(6);
  const [doneProjectLimit, setDoneProjectLimit] = useState(6);
  // null=没手动点过:没有未干完的项目时干完的默认展开,项目卡
  // 直接进首屏,不让首屏只剩两个折叠条(v75);点过就听手动的。
  const [showDoneProjects, setShowDoneProjects] = useState<boolean | null>(null);
  // v67:未协作/已搁置项目默认不显示,折叠区点开才看,主人可一键切换。
  const [showHiddenProjects, setShowHiddenProjects] = useState(false);
  // 指令与备注:项目页只露待处理(最多5条紧凑行)+最近3条已处理,
  // 全部进独立弹层内滚动+搜索筛选,不撑长页面。
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesFilter, setNotesFilter] = useState<"全部" | "待处理" | "已处理">("全部");
  const [notesQuery, setNotesQuery] = useState("");
  const [notesLimit, setNotesLimit] = useState(20);
  const q = query.trim().toLowerCase();
  const cardsOf = (pid: number) => tickets.filter((t) => t.projectId === pid);
  const projectMatchesFilter = (p: Project): boolean => {
    if (filter === "all") return true;
    if (filter === "owner") return p.byOwner;
    if (filter === "peer") return !p.byOwner;
    return cardsOf(p.id).some(
      (t) => ACTIVE_CARD.includes(t.status) && cardMatchesOwner(t, ownerFilter));
  };
  const cardMatchesFilter = (t: Ticket): boolean => {
    if (filter === "owner" || filter === "peer") {
      if (t.projectId === null) return filter === "owner";
      const proj = projects.find((p) => p.id === t.projectId);
      return proj ? (filter === "owner" ? proj.byOwner : !proj.byOwner) : false;
    }
    return cardMatchesOwner(t, ownerFilter);
  };
  // 项目默认排序(v33):含待拍板/卡住/超期卡的项目最上,其次待验收,
  // 其次进行中主卡,其次只有次卡的,暂停靠后,已完成整组折叠沉底。
  // 同级最近更新(节点/进度)在前。
  const projectRank = (p: Project): number => {
    const all = cardsOf(p.id);
    const cards = all.filter((t) => ACTIVE_CARD.includes(t.status));
    const eff = projectEff(p, all).state;
    if (cards.some((t) => cardPinned(t))) return 0;
    if (eff === "等你看") return 1;
    if (cards.some((t) => t.isPrimary)) return 2;
    if (cards.length > 0) return 3;
    if (eff === "干完了") return 5;
    return 4;
  };
  const shown = projects
    .filter(projectVisible)
    .filter(projectMatchesFilter)
    .filter((p) => {
      if (!q) return true;
      if (`${p.title} ${p.summary} ${p.nextStep} ${p.category} ${p.status}`.toLowerCase().includes(q)) return true;
      return cardsOf(p.id).some((t) => `${t.title} ${t.stage} ${t.ownerName ?? ""}`.toLowerCase().includes(q));
    })
    .slice()
    .sort(
      (a, b) =>
        projectRank(a) - projectRank(b) ||
        PROJECT_EFF_ORDER[projectEff(a, cardsOf(a.id)).state] -
          PROJECT_EFF_ORDER[projectEff(b, cardsOf(b.id)).state] ||
        a.id - b.id,
    );
  // v75 统一口径:干没干完以活为准(见 projectEff)。活全干完
  // 的进干完折叠,哪怕项目字段还写进行中;字段写已完成但活
  // 还没干完的留在上面,不进折叠冒充干完。
  const effDone = (p: Project) => projectEff(p, cardsOf(p.id)).state === "干完了";
  const activeShown = shown.filter((p) => !effDone(p));
  const doneShown = shown.filter(effDone);
  const doneOpen = showDoneProjects ?? (activeShown.length === 0 || !!q);
  // 未协作/已搁置:不进主列表与计数,折叠区里可查可切换标记。
  const hiddenShown = projects
    .filter((p) => !projectVisible(p))
    .filter((p) => !q || `${p.title} ${p.summary} ${p.nextStep} ${p.category} ${p.status}`.toLowerCase().includes(q))
    .slice()
    .sort((a, b) => Number(a.shelved) - Number(b.shelved) || a.id - b.id);
  // 顶栏计数与卡内同一口径(v75):数的是活的实际状态,不是
  // 项目字段;活全干完的项目不再算「正在干」。
  const doing = projects.filter(
    (p) => projectVisible(p) && projectEff(p, cardsOf(p.id)).state === "正在干",
  ).length;
  const reviewing = projects.filter(
    (p) => projectVisible(p) && projectEff(p, cardsOf(p.id)).state === "等你看",
  ).length;
  const activeCards = tickets.filter((t) => ACTIVE_CARD.includes(t.status) && ticketVisible(t));
  const bossCardCount = activeCards.filter((t) => cardPinned(t)).length;
  // 待主人拍板 + 卡住 + 超期:永远置顶标红,不管在哪个项目、谁负责。
  const pinned = sortCards(activeCards.filter((t) => cardPinned(t) && cardMatchesFilter(t)));
  const proposalCards = sortCards(tickets.filter((t) => t.status === "提案"));
  const myCards = viewerMemberKey
    ? sortCards(activeCards.filter((t) => t.ownerKey === viewerMemberKey))
    : [];
  const isBossView = !viewerMemberKey || viewerMemberKey === "boss";
  const isWeiView = viewerMemberKey === "lead";
  const unassigned = sortCards(
    tickets.filter((t) => ACTIVE_CARD.includes(t.status) && t.projectId === null && cardMatchesFilter(t)),
  );
  const cardHits = q
    ? sortCards(tickets.filter((t) =>
        ticketVisible(t) &&
        `${t.title} ${t.stage} ${t.goal} ${t.ownerName ?? ""} ${t.projectTitle ?? ""}`
          .toLowerCase().includes(q) && cardMatchesFilter(t)))
    : [];
  const open = projects.find((p) => p.id === openId) ?? null;
  const openTicket = tickets.find((t) => t.id === openTicketId) ?? null;

  return (
    <section>
      {/* 顶栏统一吸顶(v38):标题+搜索一行、筛选一行,整块约 80px
          半透明毛玻璃置顶,滚动不走、不遮卡;指令记录区在栏下
          正常滚动,不吸顶。与资源页同规格。 */}
      <div className="sticky-topbar -mx-4 px-4 pt-safe-offset-1 pb-1.5 sm:-mx-6 sm:px-6">
        <div className="flex items-center gap-2">
          <h1 className="flex shrink-0 items-baseline gap-1.5">
            <span className="text-[17px] font-semibold tracking-tight">项目</span>
            <span className="text-[11px] whitespace-nowrap text-[var(--dim)]">
              {doing} 个正在干 · {reviewing} 个等你看
            </span>
          </h1>
          <input
            aria-label="搜项目和活"
            className="field h-9 min-w-0 flex-1 rounded-full border-0 bg-[var(--fill)] px-3 text-[16px] text-[var(--text)] outline-none placeholder:text-[var(--faint)] sm:text-[15px]"
            placeholder="搜项目、活、谁干的"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setCardLimit(8); setProjectLimit(6); }}
          />
          <button type="button" aria-label="这页怎么看"
            onClick={() => setHelpOpen(true)}
            className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[15px] font-bold text-[var(--dim)]">
            ?
          </button>
          {canWrite ? <AddButton label="新项目" onClick={() => setAdding(true)} /> : null}
        </div>
        {/* 一个筛选栏:默认全部,待拍板红徽章紧随其后,横滑看其余。 */}
        <div data-hscroll
          className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pt-1.5"
          role="group" aria-label="筛一下:全部、等你定的、谁干的">
          {([
            ["all", "全部", 0],
            ["boss", "等你定", bossCardCount],
            ...members.filter((m) => m.kind === "Muse" && m.status === "在职")
              .map((m) => [m.key, m.name, 0] as const),
            ["owner", "主人的", 0],
            ["peer", "对方的", 0],
          ] as const).map(([key, label, badge]) => (
            <button key={key} type="button" aria-pressed={filter === key}
              aria-label={badge > 0 ? `${label},${badge} 件等你定` : label}
              onClick={() => { setFilter(key); setProjectLimit(6); setPinnedLimit(5); }}
              className="press flex h-7 min-h-0 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] leading-none font-semibold whitespace-nowrap"
              style={filter === key
                ? { background: key === "boss" ? "var(--red)" : "var(--accent)", color: "#fff" }
                : { background: "var(--fill)", color: "var(--dim)" }}>
              {label}
              {badge > 0 && (
                <span className="rounded-full px-1.5 py-px text-[11px] font-bold text-white"
                  style={{ background: filter === key ? "rgba(255,255,255,0.28)" : "var(--red)" }}>
                  {badge}
                </span>
              )}
            </button>
          ))}
          <span className="shrink-0 pl-1 text-[11px] whitespace-nowrap text-[var(--dim)]">
            正在干的活 {activeCards.length} 件
          </span>
        </div>
      </div>

      {(() => {
        const visibleProjectIds = new Set(projects.filter(projectVisible).map((p) => p.id));
        const sorted = sortNotes(notes.filter(
          (n) => n.projectId === null || visibleProjectIds.has(n.projectId)));
        const pendingN = sorted.filter((n) => !noteClosed(n));
        const doneN = sorted.filter((n) => noteClosed(n));
        const bossN = sorted.filter((n) => n.status === "小助手定不准待主人拍板").length;
        const overdueN = sorted.filter((n) => n.overdue).length;
        // 默认预览只露还没处理的(最多3条紧凑行,v75):处理完的
        // 不占首屏,项目卡直接提上来;全部记录点开进独立弹层,
        // 里面搜索/筛选/内滚动/分页处理。
        const preview = pendingN.slice(0, 3);
        const nq = notesQuery.trim().toLowerCase();
        const sheetNotes = sorted.filter((n) =>
          (notesFilter === "全部" || (notesFilter === "待处理" ? !noteClosed(n) : noteClosed(n))) &&
          (!nq || `${n.body} ${n.resolution} ${n.ticketTitle ?? ""} ${n.authorName} ${n.ownerName} ${n.status} ${n.sourceKind} #${n.id}`
            .toLowerCase().includes(nq)));
        return (
          <div className="pt-3">
            <button type="button" aria-haspopup="dialog"
              aria-label={`说过的话,共 ${sorted.length} 条,还没处理 ${pendingN.length} 条,点开看全部`}
              onClick={() => setNotesOpen(true)}
              className="press flex w-full items-center gap-2 rounded-2xl px-4 py-3 text-left"
              style={{
                background: bossN > 0
                  ? "color-mix(in srgb, var(--red) 10%, var(--surface))"
                  : pendingN.length > 0
                    ? "color-mix(in srgb, var(--orange) 12%, var(--surface))"
                    : "var(--fill)",
                boxShadow: bossN > 0 ? "inset 0 0 0 1.5px var(--red)"
                  : overdueN > 0 ? "inset 0 0 0 1.5px var(--orange)" : undefined,
              }}>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-bold">说过的话 {sorted.length} 条</span>
                <span className="block pt-0.5 text-[12px] text-[var(--dim)]">
                  还没处理 {pendingN.length} · 处理了 {doneN.length}
                  {bossN > 0 ? ` · 等你定 ${bossN}` : ""}
                  {overdueN > 0 ? ` · 等了半小时 ${overdueN}` : ""}
                  · 点开看全部
                </span>
              </span>
              {pendingN.length > 0 && (
                <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
                  style={{ background: bossN > 0 ? "var(--red)" : "var(--orange)" }}>
                  还没处理 {pendingN.length}
                </span>
              )}
              <span aria-hidden className="shrink-0 font-semibold text-[var(--accent)]">全部 ›</span>
            </button>
            {preview.length > 0 && (
              <div className="space-y-1 pt-2" aria-label="说过的话,还没处理的在前">
                {preview.map((n) => (
                  <button key={n.id} type="button" onClick={() => setNotesOpen(true)}
                    aria-label={`${n.sourceKind === "下指令" ? "指令" : "备注"},${plainNoteStatus(n.status)},${plain(n.body)},点开看`}
                    className="press flex w-full items-center gap-2 rounded-xl bg-[var(--fill)] px-3 py-2 text-left">
                    <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
                      style={{ background: NOTE_TONE[n.status] ?? "var(--dim)" }}>
                      {n.sourceKind === "下指令" ? "指令" : "备注"}·{plainNoteStatus(n.status)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[13px]">
                      「{plain(n.body)}」
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--dim)] tabular-nums">
                      {fmtTime(n.resolvedAt ?? n.createdAt)}
                    </span>
                  </button>
                ))}
                {pendingN.length > preview.length && (
                  <p className="pt-0.5 text-center text-[12px] text-[var(--dim)]">
                    还有 {pendingN.length - preview.length} 条没处理,点开看
                  </p>
                )}
              </div>
            )}
            {notesOpen && (
              <Sheet title={`说过的话 ${sorted.length} 条`} onClose={() => setNotesOpen(false)}>
                <p className="text-[13px] text-[var(--dim)]">
                  还没处理 {pendingN.length} · 处理了 {doneN.length}
                  {bossN > 0 ? ` · 等你定 ${bossN}` : ""}
                  {overdueN > 0 ? ` · 等了半小时 ${overdueN}` : ""}
                </p>
                <input aria-label="搜说过的话" className={`${inputCls} mt-3`}
                  placeholder="搜一句话…"
                  value={notesQuery}
                  onChange={(e) => { setNotesQuery(e.target.value); setNotesLimit(20); }} />
                <div className="flex gap-2 pt-3" role="group" aria-label="按处理没处理筛">
                  {(["全部", "待处理", "已处理"] as const).map((f) => (
                    <button key={f} type="button" aria-pressed={notesFilter === f}
                      onClick={() => { setNotesFilter(f); setNotesLimit(20); }}
                      className="press flex-1 rounded-full py-2 text-[13px] font-semibold"
                      style={notesFilter === f
                        ? { background: "var(--accent)", color: "var(--on-accent)" }
                        : { background: "var(--fill)", color: "var(--dim)" }}>
                      {f === "待处理" ? "还没处理" : f === "已处理" ? "处理了" : f} {f === "全部" ? sorted.length : f === "待处理" ? pendingN.length : doneN.length}
                    </button>
                  ))}
                </div>
                {sheetNotes.length === 0 ? (
                  <p className="py-8 text-center text-[13px] text-[var(--dim)]">
                    {nq ? "没搜到"
                      : notesFilter === "待处理" ? "都处理完了"
                      : notesFilter === "已处理" ? "还没处理过"
                      : "还没人说过话"}
                  </p>
                ) : (
                  <>
                    {/* 弹层内独立滚动:记录再多也只滚这一块,不撑长项目页 */}
                    <div className="scroll-native mt-3 max-h-[52svh] space-y-2 overflow-y-auto pr-0.5"
                      aria-label="全部说过的话">
                      {sheetNotes.slice(0, notesLimit).map((n) => (
                        <NoteTaskItem key={n.id} note={n} meKey={viewerMemberKey ?? "boss"}
                          canWrite={canWrite} invalidate={invalidate} onError={onError}
                          setNotice={setNotice} showTicket
                          onOpenTicket={(id) => { setNotesOpen(false); setOpenTicketId(id); }} />
                      ))}
                    </div>
                    {sheetNotes.length > notesLimit && (
                      <button type="button" onClick={() => setNotesLimit((v) => v + 20)}
                        className="press mt-2 w-full rounded-full bg-[var(--fill)] py-2 text-[14px] font-semibold text-[var(--accent)]">
                        再看 {Math.min(20, sheetNotes.length - notesLimit)} 条(共 {sheetNotes.length})
                      </button>
                    )}
                  </>
                )}
              </Sheet>
            )}
          </div>
        );
      })()}

      {pinned.length > 0 && (
        <div className="pt-3">
          <h2 className="flex items-center gap-1.5 text-[14px] font-bold" style={{ color: "var(--red)" }}>
            <span aria-hidden className="pulse-dot h-2 w-2 rounded-full bg-[var(--red)]" />
            等你定 / 卡住了 · {pinned.length} 件
          </h2>
          <div className="space-y-2 pt-2">
            {pinned.slice(0, pinnedLimit).map((t) => (
              <TicketCard key={t.id} ticket={t} members={members} variant="primary"
                onTap={() => setOpenTicketId(t.id)} />
            ))}
          </div>
          {pinned.length > pinnedLimit && (
            <button type="button" onClick={() => setPinnedLimit((n) => n + 5)}
              className="press mt-2 w-full rounded-full bg-[var(--fill)] py-2 text-[14px] font-semibold text-[var(--accent)]">
              再看 {Math.min(5, pinned.length - pinnedLimit)} 件(共 {pinned.length})
            </button>
          )}
        </div>
      )}

      {(isWeiView || isBossView) && proposalCards.length > 0 && (
        <div className="pt-3">
          <h2 className="text-[14px] font-bold" style={{ color: "var(--orange)" }}>
            有人提议 {proposalCards.length} 件
            <span className="pl-1 text-[12px] font-normal text-[var(--dim)]">
              点开点「就这么干」或「不要了」
            </span>
          </h2>
          <div className="space-y-2 pt-2">
            {proposalCards.slice(0, 5).map((t) => (
              <TicketCard key={t.id} ticket={t} members={members}
                onTap={() => setOpenTicketId(t.id)} />
            ))}
          </div>
          {proposalCards.length > 5 && (
            <p className="pt-1.5 text-[12px] text-[var(--dim)]">
              还有 {proposalCards.length - 5} 件在各自项目里。
            </p>
          )}
        </div>
      )}
      {!isBossView && !isWeiView && myCards.length > 0 && (
        <div className="pt-3">
          <h2 className="text-[14px] font-bold">我干的活 {myCards.length} 件</h2>
          <div className="space-y-2 pt-2">
            {myCards.slice(0, 5).map((t) => (
              <TicketCard key={t.id} ticket={t} members={members}
                variant={t.isPrimary ? "primary" : "row"}
                onTap={() => setOpenTicketId(t.id)} />
            ))}
          </div>
          {myCards.length > 5 && (
            <p className="pt-1.5 text-[12px] text-[var(--dim)]">
              还有 {myCards.length - 5} 件在各自项目里。
            </p>
          )}
        </div>
      )}

      {q && (
        <div className="pt-4">
          <h2 className="text-[14px] font-semibold">搜到的活 {cardHits.length} 件</h2>
          {cardHits.length === 0 ? (
            <p className="py-3 text-[13px] text-[var(--dim)]">没搜到</p>
          ) : (
            <>
              <div className="space-y-2 pt-2">
                {cardHits.slice(0, cardLimit).map((t) => (
                  <TicketCard key={t.id} ticket={t} members={members}
                    onTap={() => setOpenTicketId(t.id)} />
                ))}
              </div>
              {cardHits.length > cardLimit && (
                <button type="button" onClick={() => setCardLimit((n) => n + 12)}
                  className="press mt-2 w-full rounded-full bg-[var(--fill)] py-2 text-[14px] font-semibold text-[var(--accent)]">
                  再看 {Math.min(12, cardHits.length - cardLimit)} 件(共 {cardHits.length})
                </button>
              )}
            </>
          )}
        </div>
      )}

      {shown.length === 0 && (
        <p className="py-16 text-center text-[15px] text-[var(--dim)]">
          {q || filter !== "all" ? "没搜到一起干的项目"
            : hiddenShown.length > 0 ? "还没有一起干的项目,没说的在下面"
            : "这边还没有项目"}
        </p>
      )}
      {/* 每项目只露主卡大卡,次卡横滑;项目多先露6个逐批展开,
          已完成整组折叠沉底,页面长度有上限。 */}
      <div className="grid gap-3 pt-3 lg:grid-cols-2 lg:items-start">
        {activeShown.slice(0, projectLimit).map((p, i) => (
          <ProjectCard key={p.id} project={p} index={i} cards={cardsOf(p.id)}
            members={members} ownerFilter={ownerFilter}
            onOpen={() => setOpenId(p.id)} onOpenCard={setOpenTicketId} />
        ))}
      </div>
      {activeShown.length > projectLimit && (
        <button type="button" onClick={() => setProjectLimit((n) => n + 6)}
          className="press mt-3 w-full rounded-full bg-[var(--fill)] py-2.5 text-[14px] font-semibold text-[var(--accent)]">
          再看 {Math.min(6, activeShown.length - projectLimit)} 个项目(共 {activeShown.length} 个未完成)
        </button>
      )}
      {doneShown.length > 0 && (
        <div className="pt-4">
          <button type="button" aria-expanded={doneOpen}
            onClick={() => setShowDoneProjects(!doneOpen)}
            className="press flex w-full items-center justify-between rounded-2xl bg-[var(--fill)] px-4 py-3 text-left">
            <span className="text-[14px] font-bold">干完的项目 {doneShown.length} 个</span>
            <span className="text-[13px] font-semibold text-[var(--accent)]">
              {doneOpen ? "收起 ▴" : "展开 ▾"}
            </span>
          </button>
          {doneOpen && (
            <>
              <div className="grid gap-3 pt-3 lg:grid-cols-2 lg:items-start">
                {doneShown.slice(0, doneProjectLimit).map((p, i) => (
                  <ProjectCard key={p.id} project={p} index={i} cards={cardsOf(p.id)}
                    members={members} ownerFilter={ownerFilter}
                    onOpen={() => setOpenId(p.id)} onOpenCard={setOpenTicketId} />
                ))}
              </div>
              {doneShown.length > doneProjectLimit && (
                <button type="button" onClick={() => setDoneProjectLimit((n) => n + 6)}
                  className="press mt-3 w-full rounded-full bg-[var(--fill)] py-2.5 text-[14px] font-semibold text-[var(--accent)]">
                  再看 {Math.min(6, doneShown.length - doneProjectLimit)} 个干完的项目
                </button>
              )}
            </>
          )}
        </div>
      )}

      {(hiddenShown.length > 0 || unassigned.length > 0) && (
        <div className="pt-4">
          <button type="button" aria-expanded={showHiddenProjects}
            onClick={() => setShowHiddenProjects((v) => !v)}
            aria-label={`没一起干的项目 ${hiddenShown.length} 个,点${showHiddenProjects ? "收起" : "开看"}`}
            className="press flex w-full items-center justify-between rounded-2xl bg-[var(--fill)] px-4 py-3 text-left">
            <span className="text-[14px] font-bold">
              没一起干 / 先放着 {hiddenShown.length} 个项目
              <span className="pl-1.5 text-[12px] font-normal text-[var(--dim)]">
                你没说的,不显示、不干
              </span>
            </span>
            <span className="text-[13px] font-semibold text-[var(--accent)]">
              {showHiddenProjects ? "收起 ▴" : "展开 ▾"}
            </span>
          </button>
          {showHiddenProjects && (
            <ul className="space-y-1.5 pt-2" aria-label="没一起干的项目">
              {hiddenShown.map((p) => (
                <li key={p.id} className="flex items-center gap-2 rounded-2xl bg-[var(--surface)] px-3.5 py-2.5 ring-1 ring-[var(--border)]">
                  <button type="button" onClick={() => setOpenId(p.id)}
                    aria-label={`打开项目 ${plain(p.title)}`}
                    className="press min-w-0 flex-1 text-left">
                    <span className="block truncate text-[14px] font-semibold">{plain(p.title)}</span>
                    <span className="block truncate text-[12px] text-[var(--dim)]">
                      {plainStatus(p.status)}{p.summary ? ` · ${plain(p.summary)}` : ""}
                    </span>
                  </button>
                  <CollabControls project={p} viewerMemberKey={viewerMemberKey}
                    canWrite={canWrite} invalidate={invalidate}
                    onError={onError} setNotice={setNotice} />
                </li>
              ))}
              {hiddenShown.length === 0 && (
                <li className="py-2 text-center text-[13px] text-[var(--dim)]">没有</li>
              )}
            </ul>
          )}
        </div>
      )}

      {showHiddenProjects && unassigned.length > 0 && (
        <div className="pt-5">
          <h2 className="text-[14px] font-semibold">还没归到项目的活 {unassigned.length} 件</h2>
          <p className="pt-0.5 text-[12px] text-[var(--dim)]">点开可以放进某个项目。</p>
          <div className="space-y-2 pt-2">
            {unassigned.slice(0, cardLimit).map((t) => (
              <TicketCard key={t.id} ticket={t} members={members} variant="primary"
                onTap={() => setOpenTicketId(t.id)} />
            ))}
          </div>
          {unassigned.length > cardLimit && (
            <button type="button" onClick={() => setCardLimit((n) => n + 12)}
              className="press mt-2 w-full rounded-full bg-[var(--fill)] py-2 text-[14px] font-semibold text-[var(--accent)]">
              再看 {Math.min(12, unassigned.length - cardLimit)} 件
            </button>
          )}
        </div>
      )}

      {open && (
        <ProjectDetail
          viewerMemberKey={viewerMemberKey}
          project={open}
          cards={cardsOf(open.id)}
          members={members}
          handoffs={handoffs}
          notes={notes}
          projects={projects}
          canWrite={canWrite}
          invalidate={invalidate}
          onError={onError}
          setNotice={setNotice}
          onClose={() => setOpenId(null)}
        />
      )}
      {openTicket && (
        <TicketSheet
          ticket={openTicket} viewerMemberKey={viewerMemberKey}
          members={members} handoffs={handoffs} notes={notes} projects={projects}
          allTickets={tickets}
          canWrite={canWrite} invalidate={invalidate} onError={onError}
          setNotice={setNotice} onClose={() => setOpenTicketId(null)}
        />
      )}
      {helpOpen && (
        <Sheet title="这页怎么看" onClose={() => setHelpOpen(false)}>
          <div className="space-y-4 text-[14px] leading-6">
            <div>
              <p className="font-bold">等你定的排最前</p>
              <p className="text-[var(--dim)]">
                红色的是等你定、卡住了的活,排最上面。其余正在干的不用你操心。
                干完了的会问你行不行,点「行」或「不行」就行。
              </p>
            </div>
            <div>
              <p className="font-bold">只显示你说一起干的</p>
              <p className="text-[var(--dim)]">
                你没提的项目不显示,也不干。先放着的项目在最下面,恢复了才回来。
              </p>
            </div>
            <div>
              <p className="font-bold">什么时候才建卡</p>
              <p className="text-[var(--dim)]">
                {CARD_RULE}
                点开一件活,只看谁干的、干了啥、你点啥。
              </p>
            </div>
          </div>
        </Sheet>
      )}
      {adding && canWrite && (
        <Sheet title="新项目" onClose={() => setAdding(false)}>
          <ProjectForm
            onDone={() => {
              setAdding(false);
              setNotice("项目建好了,点开接着分活。");
              invalidate();
            }}
            onError={onError}
          />
        </Sheet>
      )}
    </section>
  );
}

// 项目卡:项目头(点开详情)+ 主卡大卡置顶 + 次卡横滑小卡 + 已完成折叠。
function ProjectCard({
  project: p,
  index,
  cards,
  members,
  ownerFilter,
  onOpen,
  onOpenCard,
}: {
  project: Project;
  index: number;
  cards: Ticket[];
  members: Member[];
  ownerFilter: CardOwnerFilter;
  onOpen: () => void;
  onOpenCard: (id: number) => void;
}) {
  const [showDone, setShowDone] = useState(false);
  const [doneLimit, setDoneLimit] = useState(6);
  const latest = p.updates[0];
  const active = sortCards(cards.filter((t) => ACTIVE_CARD.includes(t.status)));
  const visible = active.filter((t) => cardMatchesOwner(t, ownerFilter));
  const primary = visible.find((t) => t.isPrimary) ?? null;
  const secondary = visible.filter((t) => t.id !== primary?.id);
  const done = cards.filter((t) => ["完成", "取消", "冻结"].includes(t.status));
  const proposals = cards.filter((t) => t.status === "提案");
  // 与顶栏计数同一口径(v75):状态以活为准,不看项目字段。
  const eff = projectEff(p, cards);
  const agg = eff.agg;
  const shownProgress = agg ? agg.pct : p.progress;
  const projState = eff.state;
  return (
    <div
      className="card rise px-4 py-3.5"
      style={{ animationDelay: `${Math.min(index, 8) * 35}ms` }}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${plain(p.title)},${plainStatus(projState)},点开看`}
        className="block w-full text-left"
      >
        <span className="flex items-start gap-3">
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="min-w-0 truncate text-[16px] font-semibold">{plain(p.title)}</span>
              <StatusPill text={projState} />
              <span
                className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap"
                style={{
                  color: p.byOwner ? "var(--accent)" : "var(--peer)",
                  background: `color-mix(in srgb, ${p.byOwner ? "var(--accent)" : "var(--green)"} 13%, transparent)`,
                }}
              >
                {sideName(p.byOwner, p.byName)} · {p.category}
              </span>
              {active.length > 0 && (
                <span className="shrink-0 rounded-full bg-[var(--fill)] px-2 py-0.5 text-[11px] font-medium text-[var(--dim)]">
                  正在干 {active.length} 件
                </span>
              )}
            </span>
            {p.summary && (
              <span className="mt-1 line-clamp-2 block min-h-10 text-[13px] leading-5 text-[var(--dim)]">
                {plain(p.summary)}
              </span>
            )}
          </span>
          {shownProgress !== null && (
            <span className="shrink-0 text-right">
              <span
                className="block text-[26px] leading-6 font-extralight tabular-nums"
                aria-label={`干完 ${shownProgress}%`}
              >
                {shownProgress}
                <span className="text-[13px] text-[var(--dim)]">%</span>
              </span>
              {agg && agg.totalN > 0 && (
                <span className="block pt-0.5 text-[11px] text-[var(--dim)]">
                  干完 {agg.doneN}/{agg.totalN} 件
                </span>
              )}
            </span>
          )}
        </span>
        <span className="mt-2.5 flex items-center gap-2 text-[12px] text-[var(--dim)]">
          {latest ? (
            <>
              <NodeDot kind={latest.kind} />
              <span className="min-w-0 flex-1 truncate">
                {plain(latest.label)} · {fmtTime(latest.createdAt)}
              </span>
            </>
          ) : (
            <span className="flex-1">还没记录</span>
          )}
          <span className="shrink-0 font-medium text-[var(--accent)]">
            干过啥 →
          </span>
        </span>
      </button>

      {active.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-2.5" aria-label={`${plain(p.title)} 谁干啥`}>
          {active.map((t) => {
            const silentMins = Math.max(0, Math.round((Date.now() - new Date(t.updatedAt).getTime()) / 60_000));
            const silentWarn = (t.status === "进行中" || t.status === "卡住") &&
              silentMins >= 30 && silentMins < 6 * 60;
            return (
              <span key={t.id}
                className="max-w-full rounded-full px-2 py-0.5 text-[11px] leading-4 font-medium break-words"
                style={{
                  color: silentWarn ? "var(--orange)" : "var(--dim)",
                  background: silentWarn
                    ? "color-mix(in srgb, var(--orange) 13%, transparent)"
                    : "var(--fill)",
                }}>
                @{t.ownerName ?? "还没人接"} {plain(t.title)}
                {silentWarn ? ` · ${silentMins} 分钟没动静` : ""}
              </span>
            );
          })}
        </div>
      )}

      {primary ? (
        <div className="pt-3">
          <TicketCard ticket={primary} members={members} variant="primary"
            onTap={() => onOpenCard(primary.id)} />
        </div>
      ) : active.length === 0 ? (
        <p className="pt-3 text-[13px] text-[var(--dim)]">
          {projState === "干完了"
            ? "活都干完了,点开看干过啥。"
            : done.length > 0
              ? "活先停了,点开看。"
              : "还没分活,点开项目分第一件。"}
        </p>
      ) : ownerFilter !== "all" ? (
        <p className="pt-3 text-[13px] text-[var(--dim)]">
          下面是这个人干的活。
        </p>
      ) : null}

      {secondary.length > 0 && (
        <div
          className="scroll-native -mx-4 flex snap-x snap-mandatory gap-2 overflow-x-auto px-4 pt-2 pb-1"
          aria-label={`${plain(p.title)} 其余的活,横滑看`}
        >
          {secondary.map((t) => (
            <TicketCard key={t.id} ticket={t} members={members} variant="secondary"
              onTap={() => onOpenCard(t.id)} />
          ))}
        </div>
      )}

      {proposals.length > 0 && (
        <div className="mt-2 rounded-xl bg-[var(--fill)] px-3 py-2" role="note"
          aria-label={`${plain(p.title)} 有 ${proposals.length} 件提议等着定`}>
          <p className="text-[12px] font-medium text-[var(--dim)]">
            有 {proposals.length} 件提议等着定,点了才算数。
          </p>
          <div className="space-y-2 pt-2">
            {proposals.slice(0, 3).map((t) => (
              <TicketCard key={t.id} ticket={t} members={members}
                onTap={() => onOpenCard(t.id)} />
            ))}
          </div>
        </div>
      )}

      {done.length > 0 && (
        <div className="pt-2">
          <button type="button" aria-expanded={showDone}
            onClick={() => setShowDone((v) => !v)}
            className="press text-[13px] font-semibold text-[var(--dim)]">
            {showDone ? "▾" : "▸"}{" "}
            {done.some((t) => t.status !== "完成")
              ? `已经结束的 ${done.length} 件`
              : `干完的 ${done.length} 件`}
          </button>
          {showDone && (
            <>
              <div className="space-y-2 pt-2">
                {sortCards(done).slice(0, doneLimit).map((t) => (
                  <TicketCard key={t.id} ticket={t} members={members}
                    onTap={() => onOpenCard(t.id)} />
                ))}
              </div>
              {done.length > doneLimit && (
                <button type="button" onClick={() => setDoneLimit((n) => n + 6)}
                  className="press mt-2 w-full rounded-full bg-[var(--fill)] py-2 text-[13px] font-semibold text-[var(--accent)]">
                  再看 {Math.min(6, done.length - doneLimit)} 件
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// 工作台式详情:大号进度、三格统计、当前/下一步、详细过程与节点时间线、补记节点。
function ProjectDetail({
  project: p,
  viewerMemberKey,
  cards,
  members,
  handoffs,
  notes,
  projects,
  canWrite,
  invalidate,
  onError,
  setNotice,
  onClose,
}: TabProps & {
  project: Project; cards: Ticket[]; members: Member[];
  handoffs: Handoff[]; notes: NoteTask[]; projects: Project[]; onClose: () => void;
}) {
  const [openTicketId, setOpenTicketId] = useState<number | null>(null);
  const [showDoneCards, setShowDoneCards] = useState(false);
  const [cardTitle, setCardTitle] = useState("");
  const [cardOwner, setCardOwner] = useState("lead");
  const [cardAccept, setCardAccept] = useState("");
  const [cardEvidence, setCardEvidence] = useState("");
  const [cardPass, setCardPass] = useState("");
  const [cardPrimary, setCardPrimary] = useState(false);
  const activeCards = sortCards(cards.filter((t) => ACTIVE_CARD.includes(t.status)));
  const primaryCard = activeCards.find((t) => t.isPrimary) ?? null;
  const secondaryCards = activeCards.filter((t) => t.id !== primaryCard?.id);
  const doneCards = cards.filter((t) => ["完成", "取消", "冻结"].includes(t.status));
  const openTicket = cards.find((t) => t.id === openTicketId) ?? null;
  // 与项目页同一口径(v75):状态以活为准,不看项目字段。
  const eff = projectEff(p, cards);
  const agg = eff.agg;
  const shownProgress = agg ? agg.pct : p.progress;
  const projState = eff.state;
  const addCard = useMutation({
    mutationFn: () => api.createTicket({
      memberKey: viewerMemberKey ?? "boss",
      title: cardTitle.trim(), goal: "",
      ownerKey: cardOwner, requiredCapability: "", priority: "P2",
      milestones: [{ label: cardAccept.trim(), weight: 1 }],
      acceptanceEvidence: cardEvidence.trim(),
      passCondition: cardPass.trim(),
      detail: "", caveat: "无", projectId: p.id, isPrimary: cardPrimary,
      needBoss: cardOwner === "boss",
      proposalReason: cardPrimary ? "提议换主卡" : "提议拆卡",
    }),
    onSuccess: (r) => {
      setNotice(r.proposal ? "提议记下了,等着定。" : "活分好了。");
      setCardTitle(""); setCardAccept(""); setCardEvidence(""); setCardPass(""); setCardPrimary(false);
      invalidate();
    },
    onError,
  });
  const [editing, setEditing] = useState(false);
  const [nodeKind, setNodeKind] = useState<"节点" | "进度" | "状态" | "备注" | "完成">("节点");
  const [nodeLabel, setNodeLabel] = useState("");
  const [nodeDetail, setNodeDetail] = useState("");
  const [nodeProgress, setNodeProgress] = useState(p.progress?.toString() ?? "");
  const [err, setErr] = useState("");
  // 节点实时同步:最新在上,新节点 1 秒内出现在最上面(时间到秒);
  // 先露最近 20 个,更早的点「看更早节点」逐批展开,不撑长详情。
  const [nodeLimit, setNodeLimit] = useState(20);
  const nodes: ProjectNode[] = [...p.updates].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id,
  );

  const addNode = useMutation({
    mutationFn: () =>
      api.addUpdate({
        projectId: p.id,
        note: nodeLabel.trim(),
        kind: nodeKind,
        label: nodeLabel.trim(),
        detail: nodeDetail.trim(),
        progress: nodeProgress.trim() === "" ? null : Number(nodeProgress),
      }),
    onSuccess: () => {
      setNodeLabel("");
      setNodeDetail("");
      setErr("");
      setNotice("");
      invalidate();
    },
    onError,
  });
  const delNode = useMutation({
    mutationFn: (id: number) => api.deleteUpdate({ id }),
    onSuccess: () => {
      setNotice("");
      invalidate();
    },
    onError,
  });
  const del = useMutation({
    mutationFn: () => api.deleteProject({ id: p.id }),
    onSuccess: () => {
      setNotice("");
      invalidate();
      onClose();
    },
    onError,
  });
  const toggleDone = useMutation({
    mutationFn: () =>
      api.updateProject({
        id: p.id,
        title: p.title,
        category: p.category as (typeof CATEGORIES)[number],
        status: p.status === "已完成" ? "进行中" : "已完成",
        progress: p.status === "已完成" ? 80 : 100,
        summary: p.summary,
        nextStep: p.nextStep,
        link: p.link,
      }),
    onSuccess: () => {
      setNotice("");
      invalidate();
    },
    onError,
  });

  return (
    <Sheet title={plain(p.title)} onClose={onClose}>
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusPill text={projState} />
        <span className="text-[12px] text-[var(--dim)]">
          {sideName(p.byOwner, p.byName)}
          {p.byMuse ? " · Muse 代发" : ""} · {p.category}
        </span>
        {p.link && (
          <a
            href={p.link}
            target="_blank"
            rel="noreferrer"
            className="ml-auto text-[13px] font-medium text-[var(--accent)]"
          >
            打开链接 ↗
          </a>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-3">
        <CollabControls project={p} viewerMemberKey={viewerMemberKey}
          canWrite={canWrite} invalidate={invalidate}
          onError={onError} setNotice={setNotice} />
        {!projectVisible(p) && (
          <span className="text-[12px] text-[var(--dim)]">
            {p.shelved ? "先放着:不显示,恢复了才回来" : "没一起干:不显示"}
          </span>
        )}
      </div>

      {shownProgress !== null && (
        <div className="flex items-end gap-3 pt-4">
          <div className="text-[44px] leading-10 font-extralight tabular-nums">
            {shownProgress}
            <span className="text-[18px] text-[var(--dim)]">%</span>
          </div>
          <div className="flex-1 pb-1.5">
            <div className="h-2 overflow-hidden rounded-full bg-[var(--fill)]">
              <div
                className="h-full rounded-full transition-[width] duration-700"
                style={{
                  width: `${shownProgress}%`,
                  background: agg?.allDone ? "var(--green)" : "var(--accent)",
                }}
              />
            </div>
            {agg && agg.totalN > 0 && (
              <p className="pt-1 text-[12px] text-[var(--dim)]">
                干完 {agg.doneN}/{agg.totalN} 件 · {plainStatus(projState)}
              </p>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-3 gap-2 pt-4 text-center">
        {[
          { label: "什么时候建的", value: fmtTime(p.createdAt) },
          { label: "上次动静", value: fmtTime(p.updatedAt) },
          { label: "记录", value: `${p.nodeCount} 条` },
        ].map((m) => (
          <div key={m.label} className="rounded-2xl bg-[var(--fill)] px-2 py-2.5">
            <div className="truncate text-[13px] font-medium">{m.value}</div>
            <div className="mt-0.5 text-[11px] text-[var(--dim)]">{m.label}</div>
          </div>
        ))}
      </div>

      {(p.summary || p.nextStep) && (
        <div className="mt-4 space-y-1.5 rounded-2xl bg-[var(--fill)] p-3.5">
          {p.summary && (
            <p className="text-[14px] leading-6">
              <span className="mr-1.5 text-[var(--dim)]">
                {projState === "干完了" ? "结果" : "现在"}
              </span>
              {plain(p.summary)}
            </p>
          )}
          {p.nextStep && (
            <p className="text-[14px] leading-6 text-[var(--dim)]">
              <span className="mr-1.5">接下来</span>
              {plain(p.nextStep)}
            </p>
          )}
        </div>
      )}

      <h3 className="pt-6 text-[15px] font-semibold">
        正在干的活 {activeCards.length} 件
      </h3>
      {primaryCard ? (
        <div className="pt-2">
          <TicketCard ticket={primaryCard} members={members} variant="primary"
            onTap={() => setOpenTicketId(primaryCard.id)} />
        </div>
      ) : (
        <p className="pt-2 text-[13px] text-[var(--dim)]">
          {projState === "干完了"
            ? "活都干完了,在下面看干完的。"
            : doneCards.length > 0
              ? "活先停了,在下面看。"
              : "还没分活,在下面分第一件。"}
        </p>
      )}
      {secondaryCards.length > 0 && (
        <div className="scroll-native -mx-5 flex snap-x snap-mandatory gap-2 overflow-x-auto px-5 pt-2 pb-1"
          aria-label="其余的活,横滑看">
          {secondaryCards.map((t) => (
            <TicketCard key={t.id} ticket={t} members={members} variant="secondary"
              onTap={() => setOpenTicketId(t.id)} />
          ))}
        </div>
      )}
      {doneCards.length > 0 && (
        <div className="pt-2">
          <button type="button" aria-expanded={showDoneCards}
            onClick={() => setShowDoneCards((v) => !v)}
            className="press text-[13px] font-semibold text-[var(--dim)]">
            {showDoneCards ? "▾" : "▸"} 干完的 {doneCards.length} 件
          </button>
          {showDoneCards && (
            <div className="space-y-2 pt-2">
              {sortCards(doneCards).map((t) => (
                <TicketCard key={t.id} ticket={t} members={members}
                  onTap={() => setOpenTicketId(t.id)} />
              ))}
            </div>
          )}
        </div>
      )}
      {canWrite && (
        <form className="mt-3 space-y-2 rounded-2xl bg-[var(--fill)] p-3.5"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (!cardTitle.trim()) { setNotice("先写要干啥。"); return; }
            if (!cardAccept.trim()) { setNotice("写清干成啥样算完。"); return; }
            if (!cardEvidence.trim() || !cardPass.trim()) { setNotice("派活先说清:交什么凭据、什么样算通过都要写,缺一不派。"); return; }
            addCard.mutate();
          }}>
          <p className="text-[13px] font-semibold">分一件活</p>
          <input {...FIELDS.createTicket.title} aria-label="要干啥" className={inputCls}
            placeholder="要干啥,一句话"
            value={cardTitle} onChange={(e) => setCardTitle(e.target.value)} />
          <input {...FIELDS.createTicket.milestones.label} aria-label="怎么算干完" className={inputCls}
            placeholder="干成啥样算完"
            value={cardAccept} onChange={(e) => setCardAccept(e.target.value)} />
          <input {...FIELDS.createTicket.acceptanceEvidence} aria-label="交什么凭据" className={inputCls}
            placeholder="交什么凭据:截图/链接/文件/实测结果"
            value={cardEvidence} onChange={(e) => setCardEvidence(e.target.value)} />
          <input {...FIELDS.createTicket.passCondition} aria-label="什么样算通过" className={inputCls}
            placeholder="什么样算通过:写清通过条件"
            value={cardPass} onChange={(e) => setCardPass(e.target.value)} />
          <div className="flex items-center gap-2">
            <select aria-label="谁干" className={`${inputCls} min-w-0 flex-1`} value={cardOwner}
              onChange={(e) => setCardOwner(e.target.value)}>
              {members.filter((m) => m.status === "在职" && (m.kind === "Muse" || m.key === "boss"))
                .map((m) => (
                  <option key={m.key} value={m.key}>
                    @{m.name}{m.key === "boss" ? "(等你定)" : ""}
                  </option>
                ))}
            </select>
            <label className="flex shrink-0 items-center gap-1.5 text-[13px] font-medium">
              <input type="checkbox" checked={cardPrimary}
                onChange={(e) => setCardPrimary(e.target.checked)}
                aria-label="这件是总的活" className="h-4 w-4" />
              总的活
            </label>
          </div>
          <button type="submit" disabled={addCard.isPending}
            className="press w-full rounded-full py-2.5 text-[15px] font-semibold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}>
            {cardPrimary ? "分这件总的活" : "分这件活"}
          </button>
        </form>
      )}
      {openTicket && (
        <TicketSheet
          ticket={openTicket} viewerMemberKey={viewerMemberKey}
          members={members} handoffs={handoffs} notes={notes} projects={projects}
          allTickets={cards}
          canWrite={canWrite} invalidate={invalidate} onError={onError}
          setNotice={setNotice} onClose={() => setOpenTicketId(null)}
        />
      )}

      <h3 className="pt-6 text-[15px] font-semibold">
        干过啥
        <span className="pl-2 text-[12px] font-normal text-[var(--dim)]">
          共 {p.nodeCount} 条,新的在上
        </span>
      </h3>
      {nodes.length === 0 ? (
        <p className="py-4 text-[13px] text-[var(--dim)]">
          还没记录,在下面记第一条。
        </p>
      ) : (
        <ol
          className="relative mt-3 ml-1.5 space-y-4 border-l-2 border-[var(--border)] pb-1"
          aria-label={`${plain(p.title)} 干过啥`}
        >
          {nodes.slice(0, nodeLimit).map((u) => (
            <li key={u.id} className="relative pl-5">
              <span className="absolute top-0.5 -left-[7px]">
                <NodeDot kind={u.kind} />
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <NodeKindPill kind={u.kind} />
                <span className="min-w-0 text-[14px] leading-5 font-semibold">{plain(u.label)}</span>
                {u.progress !== null && (
                  <span className="text-[12px] text-[var(--dim)] tabular-nums">{u.progress}%</span>
                )}
                {canWrite && u.mine && (
                  <button
                    type="button"
                    onClick={() => delNode.mutate(u.id)}
                    disabled={delNode.isPending}
                    aria-label={`删掉这条 ${plain(u.label)}`}
                    className="ml-auto px-1 text-[12px] text-[var(--dim)]"
                  >
                    ✕
                  </button>
                )}
              </div>
              {u.detail && u.detail !== u.label && (
                <p className="mt-1 text-[13px] leading-5 text-[var(--dim)]">{plain(u.detail)}</p>
              )}
              <p className="mt-0.5 text-[12px] text-[var(--dim)]">
                {sideName(u.byOwner, u.byName)}
                {u.byMuse ? " · Muse" : ""} · {fmtTime(u.createdAt)}
              </p>
            </li>
          ))}
        </ol>
      )}
      {nodes.length > nodeLimit && (
        <button type="button" onClick={() => setNodeLimit((n) => n + 20)}
          className="press mt-3 w-full rounded-full bg-[var(--fill)] py-2 text-[14px] font-semibold text-[var(--accent)]">
          看更早 {Math.min(20, nodes.length - nodeLimit)} 条(已看 {nodeLimit}/{nodes.length})
        </button>
      )}

      {canWrite && (
        <form
          className="mt-5 space-y-3 rounded-2xl bg-[var(--fill)] p-3.5"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (!nodeLabel.trim()) {
              setErr("先写干了啥。");
              return;
            }
            if (
              nodeProgress.trim() !== "" &&
              (Number.isNaN(Number(nodeProgress)) ||
                Number(nodeProgress) < 0 ||
                Number(nodeProgress) > 100)
            ) {
              setErr("进度填 0 到 100,或者留空。");
              return;
            }
            setErr("");
            addNode.mutate();
          }}
        >
          <p className="text-[13px] font-semibold">记一条</p>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="哪种记录">
            {(["节点", "进度", "状态", "备注", "完成"] as const).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={nodeKind === k}
                onClick={() => setNodeKind(k)}
                className="press rounded-full px-3 py-1 text-[13px] font-semibold"
                style={
                  nodeKind === k
                    ? { background: NODE_TONE[k], color: "#fff" }
                    : { background: "var(--surface)", color: "var(--dim)" }
                }
              >
                {k}
              </button>
            ))}
          </div>
          <Field label="干了啥 *">
            <input
              {...FIELDS.addUpdate.label}
              aria-label="干了啥"
              className={inputCls}
              placeholder="例如:连通了,能用了"
              value={nodeLabel}
              onChange={(e) => setNodeLabel(e.target.value)}
            />
          </Field>
          <Field label="多说一句">
            <textarea
              {...FIELDS.addUpdate.detail}
              aria-label="多说一句"
              className={inputCls}
              rows={2}
              placeholder="发生了什么、结果怎样…"
              value={nodeDetail}
              onChange={(e) => setNodeDetail(e.target.value)}
            />
          </Field>
          <Field label="干到几成 %">
            <input
              {...FIELDS.addUpdate.progress}
              aria-label="干到几成"
              className={inputCls}
              inputMode="numeric"
              placeholder="可不填"
              value={nodeProgress}
              onChange={(e) => setNodeProgress(e.target.value)}
            />
          </Field>
          {err && <p className="text-[13px] font-medium text-[var(--red)]">{err}</p>}
          <button
            type="submit"
            disabled={addNode.isPending}
            className="press w-full rounded-full py-2.5 text-[15px] font-semibold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            {addNode.isPending ? "记着…" : "记下来"}
          </button>
        </form>
      )}

      {canWrite && p.mine && (
        <div className="flex items-center gap-2 pt-4">
          <button
            type="button"
            onClick={() => toggleDone.mutate()}
            disabled={toggleDone.isPending}
            className="press flex-1 rounded-full py-2.5 text-[15px] font-semibold disabled:opacity-50"
            style={
              p.status === "已完成"
                ? { background: "var(--fill)", color: "var(--text)" }
                : { background: "var(--green)", color: "#fff" }
            }
          >
            {p.status === "已完成" ? "还没干完,接着干" : "干完了"}
          </button>
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="press rounded-full bg-[var(--fill)] px-5 py-2.5 text-[15px] font-semibold text-[var(--accent)]"
          >
            编辑
          </button>
          <ConfirmButton
            label="删除"
            confirmLabel="真删"
            disabled={del.isPending}
            onConfirm={() => del.mutate()}
          />
        </div>
      )}

      {editing && (
        <Sheet title="编辑项目" onClose={() => setEditing(false)}>
          <ProjectForm
            initial={p}
            onDone={() => {
              setEditing(false);
              setNotice("");
              invalidate();
            }}
            onError={onError}
          />
        </Sheet>
      )}
    </Sheet>
  );
}

function ProjectForm({
  initial,
  onDone,
  onError,
}: {
  initial?: Project;
  onDone: () => void;
  onError: (e: unknown) => void;
}) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [category, setCategory] = useState<string>(initial?.category ?? "空间");
  const [status, setStatus] = useState<string>(initial?.status ?? "进行中");
  const [progress, setProgress] = useState(initial?.progress?.toString() ?? "");
  const [summary, setSummary] = useState(initial?.summary ?? "");
  const [nextStep, setNextStep] = useState(initial?.nextStep ?? "");
  const [link, setLink] = useState(initial?.link ?? "");
  const [err, setErr] = useState("");

  const save = useMutation({
    mutationFn: async () => {
      const fields = {
        title: title.trim(),
        category: category as (typeof CATEGORIES)[number],
        status: status as (typeof STATUSES)[number],
        progress: progress.trim() === "" ? null : Number(progress),
        summary: summary.trim(),
        nextStep: nextStep.trim(),
        link: link.trim(),
      };
      return initial
        ? await api.updateProject({ id: initial.id, ...fields })
        : await api.addProject(fields);
    },
    onSuccess: onDone,
    onError,
  });

  return (
    <form
      className="space-y-3.5"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!title.trim()) {
          setErr("先写项目名。");
          return;
        }
        if (
          progress.trim() !== "" &&
          (Number.isNaN(Number(progress)) || Number(progress) < 0 || Number(progress) > 100)
        ) {
          setErr("进度填 0 到 100,或者留空。");
          return;
        }
        setErr("");
        save.mutate();
      }}
    >
      <Field label="项目名">
        <input {...FIELDS.addProject.title} aria-label="项目名" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <div className="grid grid-cols-3 gap-2">
        <Field label="类别">
          <select aria-label="类别" className={inputCls} value={category} onChange={(e) => setCategory(e.target.value)}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </Field>
        <Field label="状态">
          <select aria-label="状态" className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {plainStatus(s)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="干到几成 %">
          <input {...FIELDS.addProject.progress} aria-label="进度百分比" className={inputCls} inputMode="numeric" placeholder="可空" value={progress} onChange={(e) => setProgress(e.target.value)} />
        </Field>
      </div>
      <Field label="现在干到哪">
        <textarea {...FIELDS.addProject.summary} aria-label="现在干到哪" className={inputCls} rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} />
      </Field>
      <Field label="接下来">
        <input {...FIELDS.addProject.nextStep} aria-label="接下来" className={inputCls} value={nextStep} onChange={(e) => setNextStep(e.target.value)} />
      </Field>
      <Field label="链接">
        <input {...FIELDS.addProject.link} aria-label="链接" className={inputCls} placeholder="https://…" value={link} onChange={(e) => setLink(e.target.value)} />
      </Field>
      {err && <p className="text-[14px] font-medium text-[var(--red)]">{err}</p>}
      <button
        type="submit"
        disabled={save.isPending}
        className="press w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
        style={{ background: "var(--accent)" }}
      >
        {initial ? "保存" : "添加项目"}
      </button>
    </form>
  );
}

/* ---------------- 资源 ---------------- */
// v35 主人定:群里所有人的资源全列出来(主人/小助手/小红/小红 的
// Muse,新成员自动进),每条标拥有人/分类/用途/适配状态。谁用到
// 点申请复刻包,向拥有人生成待处理申请;拥有人交付全规格源码配置
// 适配说明,申请方验收完全适配可使用才闭环,不适配退回修。
// 密钥与私人记忆不进资源。

const RESOURCE_CATEGORIES_UI = ["工具", "教程", "SKILL", "空间", "脚本", "配置", "其他"] as const;
const ADAPTATION_UI = ["可直接用", "需复刻包适配", "暂不可用"] as const;
const RESOURCE_ACTIVE_UI = ["待拥有人交付", "已交付待验收", "不适配退回修"];

function resourceActorsFor(key: string): string[] {
  if (key === "boss") return ["boss", "lead"];
  if (key === "peer1") return ["peer1", "peer1-muse"];
  if (key === "peer2") return ["peer2", "peer2-muse"];
  return [key];
}
function shareOwner(s: Share): { key: string; name: string } {
  const key =
    s.ownerKey ??
    (s.byMuse ? (s.byOwner ? "lead" : "peer1-muse") : s.byOwner ? "boss" : "peer1");
  return { key, name: s.ownerName ?? sideName(s.byOwner, s.byName) };
}
// 四类布局(v36):技能 / 工具(CLI 服务、脚本、配置) / 空间 /
// 教程服务(教程、其他)。
const RESOURCE_GROUPS_UI = ["技能", "工具", "空间", "教程服务"] as const;
function resourceGroupOf(s: Share): (typeof RESOURCE_GROUPS_UI)[number] {
  const c = s.category ?? s.kind;
  if (c === "SKILL") return "技能";
  if (c === "空间") return "空间";
  if (c === "教程" || c === "其他") return "教程服务";
  return "工具";
}
// 中文名优先(v37):英文技能名当主标题又长又难认,卡片主行放
// 中文名,英文原名降为一行小字;没收录的英文名拿用途首句当中文名。
const RESOURCE_CN_NAMES: Record<string, string> = {
  "ad-library-teardown": "广告库拆解",
  agents_md_discipline: "编码纪律",
  "audience-research": "受众调研",
  cairn_state_search: "状态空间搜索",
  "comment-mining": "评论挖掘",
  "competitor-social-research": "竞品社媒调研",
  "content-repurposing": "内容改写复用",
  "creator-profile-teardown": "创作者账号拆解",
  delegated_work_leadership: "多 Muse 派活领导",
  douyin_cli: "抖音命令行",
  embedded_space_phone_verification: "共享空间手机实测",
  feishu_lark: "飞书官方 CLI",
  finished_product_space_delivery: "成品上空间交付",
  "huashu-design": "花叔设计",
  "influencer-prospecting": "达人外联寻源",
  last30days: "近 30 天调研",
  "muse-grok-x-search": "X 帖子搜索",
  "muse-skills": "国内生活技能包",
  "nano-banana-parallax": "滚动视差网页",
  "nuwa-skill": "女娲造人",
  opendeploy: "静态站临时域名",
  "outlier-post-finder": "爆款帖挖掘",
  "product-demand-research": "产品需求验证",
  quantified_poster_delivery: "量化海报交付",
  reference_ui_first_screen_check: "参考 UI 首屏核对",
  "run-concat": "Concat 构建验证",
  scheduled_space_refresh_resilience: "定时刷新韧性",
  "scrapecreators-api": "社媒数据 API",
  scrapling: "网页抓取",
  "social-listening-brief": "社媒聆听报告",
  "transcript-intelligence": "逐字稿分析",
  "trend-discovery": "趋势发现",
  "web-access-playbook": "网页访问手册",
  "s village": "S 村庄海岛",
  toonhub: "角色手办轮播",
};
function resourceDisplayName(
  title: string,
  purpose?: string,
): { primary: string; secondary: string | null } {
  const mapped = RESOURCE_CN_NAMES[title.trim().toLowerCase()];
  if (mapped) return { primary: mapped, secondary: title };
  // 形如 bilibili-cli(B站搜索):括号里中文当主名,英文降小字。
  const paren = title.match(/^([^(（]+)[(（]([^)）]+)[)）]\s*$/);
  if (paren?.[1] && paren[2] && /[一-鿿]/.test(paren[2])) {
    return { primary: paren[2].trim(), secondary: paren[1].trim() };
  }
  if (/[一-鿿]/.test(title)) return { primary: title, secondary: null };
  const clause = (purpose ?? "").split(/[:：,，。;；]/)[0]?.trim() ?? "";
  if (clause && /[一-鿿]/.test(clause)) {
    return {
      primary: clause.length > 12 ? `${clause.slice(0, 12)}…` : clause,
      secondary: title,
    };
  }
  return { primary: title, secondary: null };
}
function adaptationTone(status: string): string {
  if (status === "可直接用" || status === "已验收完全适配") return "var(--peer)";
  if (status === "暂不可用" || status === "不适配退回修") return "var(--red)";
  if (status === "已交付待验收") return "var(--accent)";
  return "var(--orange)";
}
function MiniChip({ text, color }: { text: string; color?: string }) {
  const c = color ?? "var(--dim)";
  return (
    <span
      className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap"
      style={{ color: c, background: `color-mix(in srgb, ${c} 13%, transparent)` }}
    >
      {text}
    </span>
  );
}

function ResourcesTab({
  shares,
  members,
  requests,
  viewerMemberKey,
  canWrite,
  viewerIsOwner,
  invalidate,
  onError,
  setNotice,
}: TabProps & {
  shares: Share[];
  members: Member[];
  requests: ResourceRequest[];
  viewerMemberKey: string | null;
  viewerIsOwner: boolean;
}) {
  const [ownerFilter, setOwnerFilter] = useState("全部");
  const [category, setCategory] = useState("全部");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const favorite = useMutation({
    mutationFn: (id: number) => api.toggleFavorite({ id }),
    onSuccess: invalidate,
    onError,
  });
  const pickOwner = (v: string) => {
    setOwnerFilter(v);
    setPage(1);
  };
  const pickCategory = (v: string) => {
    setCategory(v);
    setPage(1);
  };

  const orderOf = (key: string) =>
    key === "boss" ? 0 : key === "lead" ? 1 : key === "peer1" ? 2 : key === "peer1-muse" ? 3 : 4;
  const baseMembers = members.length
    ? members.filter((m) => m.status !== "停用")
    : [
        { key: "boss", name: "主人" },
        { key: "lead", name: "小助手" },
        { key: "peer1", name: "小红" },
        { key: "peer1-muse", name: "小红的 Muse" },
      ];
  const owners: { key: string; name: string }[] = [...baseMembers]
    .sort((a, b) => orderOf(a.key) - orderOf(b.key))
    .map((m) => ({ key: m.key, name: m.name }));
  for (const s of shares) {
    const o = shareOwner(s);
    if (!owners.some((x) => x.key === o.key)) owners.push(o);
  }
  const shortName = (name: string) => (name === "小红" ? "小红" : name);
  const pending = requests.filter((r) => RESOURCE_ACTIVE_UI.includes(r.status));
  const forMeCount = pending.filter((r) => r.forMe).length;

  const shown = shares
    .filter((s) => ownerFilter === "全部" || shareOwner(s).key === ownerFilter)
    .filter((s) =>
      category === "全部"
        ? true
        : category === "收藏"
          ? viewerIsOwner
            ? s.favoriteOwner
            : s.favoritePeer
          : resourceGroupOf(s) === category,
    )
    .filter(
      (s) =>
        !query.trim() ||
        `${s.title} ${resourceDisplayName(s.title, s.purpose ?? s.why).primary} ${s.purpose ?? ""} ${s.why} ${s.tags} ${shareOwner(s).name} ${s.category ?? s.kind} ${resourceGroupOf(s)}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
    )
    .sort(
      (a, b) =>
        RESOURCE_GROUPS_UI.indexOf(resourceGroupOf(a)) -
          RESOURCE_GROUPS_UI.indexOf(resourceGroupOf(b)) ||
        orderOf(shareOwner(a).key) - orderOf(shareOwner(b).key) ||
        a.title.localeCompare(b.title),
    );
  // 分页不撑长(v36):每页 24 条双列,分类标题在页内吸顶。
  const PAGE_SIZE = 24;
  const pageCount = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const pageItems = shown.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const sections = RESOURCE_GROUPS_UI.map((g) => ({
    group: g,
    total: shown.filter((s) => resourceGroupOf(s) === g).length,
    items: pageItems.filter((s) => resourceGroupOf(s) === g),
  })).filter((sec) => sec.items.length > 0);
  const emptyOwners =
    ownerFilter === "全部" && category === "全部" && !query.trim()
      ? owners.filter((o) => !shares.some((s) => shareOwner(s).key === o.key))
      : [];
  const selected = shares.find((s) => s.id === selectedId) ?? null;

  const chipBtn = (active: boolean) =>
    `press flex h-7 min-h-0 shrink-0 items-center rounded-full px-2.5 text-[12px] leading-none font-semibold whitespace-nowrap ${
      active ? "text-white" : "text-[var(--dim)]"
    }`;
  const chipStyle = (active: boolean) =>
    active ? { background: "var(--accent)" } : { background: "var(--fill)" };

  return (
    // 双列保留(主人拍板),只留底部导航安全距(v75):末行卡片
    // 和翻页滚到底时完整露在悬浮导航上方,不被压住点不到。
    // 页面外层已有导航高度留白,这里再加一档呼吸距。
    <section className="pb-6">
      {/* 顶区压缩(v37):一行标题+搜索、一行筛选横滑,整块吸顶
          约 80px,不再叠说明段+两行胶囊把卡片标题压在下面。
          半透明毛玻璃,滚上来的卡片透一点但不糊成一团。 */}
      <div className="sticky-topbar -mx-4 px-4 pt-safe-offset-1 pb-1.5 sm:-mx-6 sm:px-6">
        <div className="flex items-center gap-2">
          <h1 className="flex shrink-0 items-baseline gap-1.5">
            <span className="text-[17px] font-semibold tracking-tight">资源</span>
            <span className="text-[11px] whitespace-nowrap text-[var(--dim)]">
              {shares.length} 条
            </span>
          </h1>
          <input
            aria-label="搜索资源、主人、用途"
            className="field h-9 min-w-0 flex-1 rounded-full border-0 bg-[var(--fill)] px-3 text-[16px] text-[var(--text)] outline-none placeholder:text-[var(--faint)] sm:text-[15px]"
            placeholder="搜索资源、主人、用途"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
          />
          {canWrite && <AddButton label="列出我的资源" onClick={() => setAdding(true)} />}
        </div>
        <div
          data-hscroll
          className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pt-1.5"
          role="group"
          aria-label="按主人和分类筛选"
        >
          <button
            type="button"
            aria-pressed={ownerFilter === "全部"}
            onClick={() => pickOwner("全部")}
            className={chipBtn(ownerFilter === "全部")}
            style={chipStyle(ownerFilter === "全部")}
          >
            所有人 {shares.length}
          </button>
          {owners.map((o) => {
            const n = shares.filter((s) => shareOwner(s).key === o.key).length;
            return (
              <button
                key={o.key}
                type="button"
                aria-pressed={ownerFilter === o.key}
                onClick={() => pickOwner(o.key)}
                className={chipBtn(ownerFilter === o.key)}
                style={chipStyle(ownerFilter === o.key)}
              >
                {shortName(o.name)} {n}
              </button>
            );
          })}
          <span aria-hidden className="h-4 w-px shrink-0 bg-[var(--border)]" />
          {["全部", ...RESOURCE_GROUPS_UI, "收藏"].map((c) => (
            <button
              key={c}
              type="button"
              aria-pressed={category === c}
              onClick={() => pickCategory(c)}
              className={chipBtn(category === c)}
              style={chipStyle(category === c)}
            >
              {c === "全部" ? "全部类" : c}
            </button>
          ))}
        </div>
      </div>
      {emptyOwners.length > 0 && (
        <p className="truncate pt-1.5 text-[11px] text-[var(--dim)]">
          {emptyOwners.map((o) => o.name).join("、")} 暂无资源,等清单补上自动列出。
        </p>
      )}

      {pending.length > 0 && (
        <div
          className="mt-3 rounded-[16px] p-3"
          style={{ background: "color-mix(in srgb, var(--orange) 10%, transparent)" }}
        >
          <p className="text-[14px] font-bold">
            照着做的包 · 等处理 {pending.length} 条
            {forMeCount > 0 && (
              <span className="pl-2 text-[var(--red)]">等我处理 {forMeCount}</span>
            )}
          </p>
          <div className="space-y-1.5 pt-2">
            {pending.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => setSelectedId(r.shareId)}
                aria-label={`照着做的包申请:${resourceDisplayName(r.shareTitle).primary},${plain(r.status)}`}
                className="press flex w-full items-center gap-2 rounded-xl bg-[var(--surface)] px-3 py-2 text-left"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-semibold">
                    #{r.id} {resourceDisplayName(r.shareTitle).primary}
                  </span>
                  <span className="block truncate text-[12px] text-[var(--dim)]">
                    @{r.requesterName} 向 @{r.ownerName} 要 · 第{r.round}轮
                  </span>
                </span>
                {r.forMe && <MiniChip text="等我处理" color="var(--red)" />}
                <MiniChip text={plain(r.status)} color={adaptationTone(r.status)} />
              </button>
            ))}
          </div>
        </div>
      )}

      {shown.length === 0 && (
        <p className="py-16 text-center text-[15px] text-[var(--dim)]">
          {category === "收藏" ? "还没有收藏,点卡片右上角星标收藏" : query ? "没搜到资源" : "这一类下还没有资源"}
        </p>
      )}
      {sections.map((sec) => (
        <div key={sec.group}>
          {/* 分类标题不吸顶(v37):吸顶层只留顶栏一块,不遮卡 */}
          <h2 className="flex items-baseline gap-2 pt-3 pb-1.5">
            <span className="text-[14px] font-bold">{sec.group}</span>
            <span className="text-[12px] text-[var(--dim)]">{sec.total} 条</span>
          </h2>
          <div className="grid grid-cols-2 gap-2.5">
            {sec.items.map((s, i) => {
              const owner = shareOwner(s);
              const ownerSide =
                !!viewerMemberKey && resourceActorsFor(owner.key).includes(viewerMemberKey);
              const adaptation = s.adaptationStatus ?? "需复刻包适配";
              const needsConfig = (s.tags ?? "").includes("待配置");
              const fav = viewerIsOwner ? s.favoriteOwner : s.favoritePeer;
              const display = resourceDisplayName(s.title, s.purpose || s.why);
              return (
                <div
                  key={s.id}
                  className="card rise relative flex flex-col p-3"
                  style={{ animationDelay: `${Math.min(i, 10) * 30}ms` }}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(s.id)}
                    aria-label={`${display.primary}${display.secondary ? `(${display.secondary})` : ""},${owner.name}的${sec.group},${plain(adaptation)}${needsConfig ? ",要自己设置,自备 key" : ""}。点开详情`}
                    className="block w-full flex-1 text-left"
                  >
                    <span className="block truncate pr-5 text-[14px] leading-5 font-semibold">
                      {display.primary}
                    </span>
                    {display.secondary && (
                      <span className="block truncate text-[11px] leading-4 text-[var(--faint)]">
                        {display.secondary}
                      </span>
                    )}
                    <span className="flex flex-wrap gap-1 pt-1.5">
                      <MiniChip text={`@${shortName(owner.name)}`} />
                      {needsConfig ? (
                        <MiniChip text="要自己设置·自备key" color="var(--orange)" />
                      ) : (
                        <MiniChip text={plain(adaptation)} color={adaptationTone(adaptation)} />
                      )}
                      {s.myRequestStatus && RESOURCE_ACTIVE_UI.includes(s.myRequestStatus) && (
                        <MiniChip text={plain(s.myRequestStatus)} color={adaptationTone(s.myRequestStatus)} />
                      )}
                    </span>
                    <span className="mt-1.5 line-clamp-2 block min-h-[32px] text-[12px] leading-4 text-[var(--dim)]">
                      {s.purpose || s.why || "用途等主人补"}
                    </span>
                  </button>
                  {canWrite && (
                    <button
                      type="button"
                      aria-label={`${fav ? "取消收藏" : "收藏"} ${display.primary}`}
                      aria-pressed={fav}
                      onClick={() => favorite.mutate(s.id)}
                      className="press absolute top-1.5 right-1.5 flex h-7 w-7 items-center justify-center rounded-full"
                      style={{ color: fav ? "var(--orange)" : "var(--faint)" }}
                    >
                      <span className="scale-[0.65]">
                        <Icon name="star" filled={fav} />
                      </span>
                    </button>
                  )}
                  {canWrite && (
                    <div className="flex items-center justify-between gap-1 pt-2">
                      <span className="truncate text-[11px] text-[var(--dim)]">
                        {(s.requestPending ?? 0) > 0 ? `申请中 ${s.requestPending}` : ""}
                        {(s.adaptedCount ?? 0) > 0 ? ` 已能用 ${s.adaptedCount} 人` : ""}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSelectedId(s.id)}
                        aria-label={
                          ownerSide ? `查看${display.primary}的申请` : `申请${display.primary}照着做的包`
                        }
                        className="press shrink-0 rounded-full px-2.5 py-1 text-[12px] font-semibold text-white"
                        style={{ background: ownerSide ? "var(--dim)" : "var(--accent)" }}
                      >
                        {ownerSide
                          ? "查看申请"
                          : s.myRequestStatus && RESOURCE_ACTIVE_UI.includes(s.myRequestStatus)
                            ? "申请进度"
                            : "申请"}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
      {pageCount > 1 && (
        <div className="flex items-center justify-center gap-3 pt-5">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => setPage(safePage - 1)}
            aria-label="资源上一页"
            className="press rounded-full bg-[var(--fill)] px-4 py-2 text-[13px] font-semibold text-[var(--dim)] disabled:opacity-40"
          >
            上一页
          </button>
          <span className="text-[13px] font-semibold text-[var(--dim)]">
            {safePage} / {pageCount} 页 · 共 {shown.length} 条
          </span>
          <button
            type="button"
            disabled={safePage >= pageCount}
            onClick={() => setPage(safePage + 1)}
            aria-label="资源下一页"
            className="press rounded-full bg-[var(--fill)] px-4 py-2 text-[13px] font-semibold text-[var(--dim)] disabled:opacity-40"
          >
            下一页
          </button>
        </div>
      )}

      {selected && (
        <ResourceSheet
          key={selected.id}
          share={selected}
          requests={requests.filter((r) => r.shareId === selected.id)}
          viewerMemberKey={viewerMemberKey}
          canWrite={canWrite}
          viewerIsOwner={viewerIsOwner}
          invalidate={invalidate}
          onError={onError}
          setNotice={setNotice}
          onClose={() => setSelectedId(null)}
        />
      )}
      {adding && canWrite && (
        <Sheet title="列出我的资源" onClose={() => setAdding(false)}>
          <ResourceForm
            onDone={() => {
              setAdding(false);
              setNotice("资源已列出,谁用到会向你要照着做的包");
              invalidate();
            }}
            onError={onError}
          />
        </Sheet>
      )}
    </section>
  );
}

function ResourceSheet({
  share: s,
  requests,
  viewerMemberKey,
  canWrite,
  viewerIsOwner,
  invalidate,
  onError,
  setNotice,
  onClose,
}: TabProps & {
  share: Share;
  requests: ResourceRequest[];
  viewerMemberKey: string | null;
  viewerIsOwner: boolean;
  onClose: () => void;
}) {
  const owner = shareOwner(s);
  const display = resourceDisplayName(s.title, s.purpose || s.why);
  const adaptation = s.adaptationStatus ?? "需复刻包适配";
  const ownerSide = !!viewerMemberKey && resourceActorsFor(owner.key).includes(viewerMemberKey);
  const myActive = requests.find(
    (r) =>
      RESOURCE_ACTIVE_UI.includes(r.status) &&
      !!viewerMemberKey &&
      resourceActorsFor(r.requesterKey).includes(viewerMemberKey),
  );
  const triedMine = viewerIsOwner ? s.triedOwner : s.triedPeer;
  const [useCase, setUseCase] = useState("");
  const [packageText, setPackageText] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [acceptNote, setAcceptNote] = useState("");
  const [metaCategory, setMetaCategory] = useState(s.category ?? s.kind);
  const [metaPurpose, setMetaPurpose] = useState(s.purpose || s.why || "");
  const [metaAdaptation, setMetaAdaptation] = useState(adaptation);
  const [err, setErr] = useState("");

  const done = (msg: string) => () => {
    setErr("");
    setNotice(msg);
    invalidate();
  };
  const apply = useMutation({
    mutationFn: () => api.requestReplicaPackage({ shareId: s.id, useCase: useCase.trim() }),
    onSuccess: done(`已向 @${owner.name} 申请照着做的包,等他交`),
    onError,
  });
  const deliver = useMutation({
    mutationFn: (requestId: number) =>
      api.deliverReplicaPackage({ requestId, packageText: packageText.trim() }),
    onSuccess: done("包已交,等申请的人确认能用"),
    onError,
  });
  const accept = useMutation({
    mutationFn: (requestId: number) =>
      api.acceptReplicaPackage({ requestId, note: acceptNote.trim() }),
    onSuccess: done("确认能用了,这次申请完了"),
    onError,
  });
  const reject = useMutation({
    mutationFn: (requestId: number) =>
      api.rejectReplicaPackage({ requestId, reason: rejectReason.trim() }),
    onSuccess: done("已退回主人改,改完再交"),
    onError,
  });
  const cancel = useMutation({
    mutationFn: (requestId: number) => api.cancelReplicaRequest({ requestId }),
    onSuccess: done("申请已取消"),
    onError,
  });
  const saveMeta = useMutation({
    mutationFn: () =>
      api.updateResourceMeta({
        id: s.id,
        category: metaCategory as (typeof RESOURCE_CATEGORIES_UI)[number],
        purpose: metaPurpose.trim(),
        adaptationStatus: metaAdaptation as (typeof ADAPTATION_UI)[number],
      }),
    onSuccess: done("分类、用途、能不能用上已更新"),
    onError,
  });
  const toggle = useMutation({
    mutationFn: () => api.toggleTried({ id: s.id }),
    onSuccess: invalidate,
    onError,
  });
  const fav = useMutation({
    mutationFn: () => api.toggleFavorite({ id: s.id }),
    onSuccess: invalidate,
    onError,
  });
  const del = useMutation({
    mutationFn: () => api.deleteShare({ id: s.id }),
    onSuccess: () => {
      setNotice("资源已撤下");
      invalidate();
      onClose();
    },
    onError,
  });

  return (
    <Sheet title={display.primary} onClose={onClose}>
      <div className="flex flex-wrap gap-1.5">
        <MiniChip text={`主人 @${owner.name}`} color="var(--accent)" />
        <MiniChip text={s.category ?? s.kind} />
        <MiniChip text={plain(adaptation)} color={adaptationTone(adaptation)} />
        {(s.adaptedCount ?? 0) > 0 && <MiniChip text={`已能用 ${s.adaptedCount} 人`} color="var(--peer)" />}
      </div>
      <p className="pt-2 text-[12px] text-[var(--dim)]">
        {display.secondary ? `${display.secondary} · ` : ""}{fmtTime(s.createdAt)}{s.tags ? ` · ${s.tags}` : ""}
        {s.triedOwner ? " · 主人试过" : ""}{s.triedPeer ? " · 小红 试过" : ""}
      </p>
      {(s.purpose || s.why) && (
        <p className="pt-3 text-[15px] leading-6">
          <span className="font-semibold">用途:</span>{s.purpose || s.why}
        </p>
      )}
      {s.why && s.purpose && s.why !== s.purpose && (
        <p className="pt-1.5 text-[14px] leading-6 text-[var(--dim)]">{s.why}</p>
      )}
      {s.link && (
        <a
          href={s.link}
          target="_blank"
          rel="noreferrer"
          className="press mt-4 block rounded-full py-3 text-center text-[16px] font-semibold text-white"
          style={{ background: "var(--accent)" }}
        >
          打开链接
        </a>
      )}

      {canWrite && !ownerSide && !myActive && (
        <div className="mt-5 rounded-[16px] bg-[var(--fill)] p-3.5">
          <p className="text-[15px] font-bold">申请照着做的包</p>
          <p className="pt-1 text-[13px] leading-relaxed text-[var(--dim)]">
            向主人 @{owner.name} 要照着做的包:他把全部规格、源码、配置、怎么弄到能用都写清;你确认能用了才算完,用不上退回去改。
          </p>
          <textarea
            {...FIELDS.requestReplicaPackage.useCase} aria-label="用到场景"
            className={`${inputCls} mt-3 bg-[var(--surface)]`}
            rows={2}
            placeholder="用到场景:拿去干什么、要用到什么环境…"
            value={useCase}
            onChange={(e) => setUseCase(e.target.value)}
          />
          <button
            type="button"
            disabled={apply.isPending}
            onClick={() => {
              if (!useCase.trim()) {
                setErr("先写用到场景,主人照着弄。");
                return;
              }
              apply.mutate();
            }}
            className="press mt-2.5 w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            向 @{owner.name} 申请照着做的包
          </button>
        </div>
      )}

      {requests.length > 0 && (
        <div className="pt-5">
          <h3 className="text-[15px] font-bold">照着做的包 · 申请 {requests.length} 条</h3>
          <div className="space-y-2.5 pt-2.5">
            {requests.map((r) => {
              const requesterSide =
                !!viewerMemberKey && resourceActorsFor(r.requesterKey).includes(viewerMemberKey);
              return (
                <div key={r.id} className="rounded-[16px] bg-[var(--fill)] p-3.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[14px] font-bold">申请</span>
                    <MiniChip text={plain(r.status)} color={adaptationTone(r.status)} />
                    <MiniChip text={`第${r.round}轮`} />
                    {r.forMe && <MiniChip text="等我处理" color="var(--red)" />}
                  </div>
                  <p className="pt-1.5 text-[13px] text-[var(--dim)]">
                    @{r.requesterName} 向 @{r.ownerName} 要 · {fmtTime(r.createdAt)}
                  </p>
                  {r.useCase && <p className="pt-1 text-[14px] leading-6">用在哪:{r.useCase}</p>}
                  {r.status === "不适配退回修" && r.rejectReason && (
                    <p className="pt-1 text-[14px] leading-6 text-[var(--red)]">
                      用不上的原因:{r.rejectReason}
                    </p>
                  )}
                  {r.replicaPackage && (
                    <details className="pt-2">
                      <summary className="cursor-pointer text-[14px] font-semibold text-[var(--accent)]">
                        包的内容{r.deliveredByName ? `(@${r.deliveredByName} 交的)` : ""}
                      </summary>
                      <pre className="scroll-native mt-2 max-h-64 overflow-y-auto rounded-xl bg-[var(--surface)] p-3 font-sans text-[13px] leading-6 whitespace-pre-wrap">
                        {r.replicaPackage}
                      </pre>
                    </details>
                  )}
                  {r.status === "已验收完全适配" && (
                    <p className="pt-1.5 text-[14px] font-semibold text-[var(--peer)]">
                      确认能用了{r.acceptNote ? `:${r.acceptNote}` : ""}
                    </p>
                  )}

                  {canWrite && r.forMe && (r.status === "待拥有人交付" || r.status === "不适配退回修") && (
                    <div className="pt-3">
                      <textarea
                        {...FIELDS.deliverReplicaPackage.packageText} aria-label="交照着做的包"
                        className={`${inputCls} bg-[var(--surface)]`}
                        rows={6}
                        placeholder={"全部说清:…\n源码/链接:…\n配置:…\n怎么弄到能用:…\n怎么确认能用:…\n(不带密钥,钥匙申请的人填自己的)"}
                        value={packageText}
                        onChange={(e) => setPackageText(e.target.value)}
                      />
                      <button
                        type="button"
                        disabled={deliver.isPending}
                        onClick={() => {
                          if (packageText.trim().length < 30) {
                            setErr("包太短:全部规格、源码/链接、配置、怎么弄到能用、怎么确认能用,都要写。");
                            return;
                          }
                          deliver.mutate(r.id);
                        }}
                        className="press mt-2.5 w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
                        style={{ background: "var(--accent)" }}
                      >
                        把包交给 @{r.requesterName}
                      </button>
                    </div>
                  )}

                  {canWrite && r.forMe && r.status === "已交付待验收" && (
                    <div className="pt-3">
                      <input
                        {...FIELDS.acceptReplicaPackage.note} aria-label="确认能用说明"
                        className={`${inputCls} bg-[var(--surface)]`}
                        placeholder="确认能用说明(可选):实际试用结果…"
                        value={acceptNote}
                        onChange={(e) => setAcceptNote(e.target.value)}
                      />
                      <button
                        type="button"
                        disabled={accept.isPending}
                        onClick={() => accept.mutate(r.id)}
                        className="press mt-2.5 w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
                        style={{ background: "var(--green)" }}
                      >
                        确认:完全能用
                      </button>
                      <input
                        {...FIELDS.rejectReplicaPackage.reason} aria-label="用不上原因"
                        className={`${inputCls} mt-2.5 bg-[var(--surface)]`}
                        placeholder="用不上原因:哪里对不上、报什么错…"
                        value={rejectReason}
                        onChange={(e) => setRejectReason(e.target.value)}
                      />
                      <button
                        type="button"
                        disabled={reject.isPending}
                        onClick={() => {
                          if (!rejectReason.trim()) {
                            setErr("先写用不上原因,主人照着改。");
                            return;
                          }
                          reject.mutate(r.id);
                        }}
                        className="press mt-2.5 w-full rounded-full py-3 text-[16px] font-semibold disabled:opacity-50"
                        style={{
                          background: "color-mix(in srgb, var(--red) 12%, transparent)",
                          color: "var(--red)",
                        }}
                      >
                        用不上,退回去改
                      </button>
                    </div>
                  )}

                  {canWrite && requesterSide && RESOURCE_ACTIVE_UI.includes(r.status) && (
                    <div className="pt-2 text-right">
                      <button
                        type="button"
                        disabled={cancel.isPending}
                        onClick={() => cancel.mutate(r.id)}
                        className="py-1 text-[13px] font-medium text-[var(--dim)]"
                      >
                        取消申请
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {err && <p className="pt-3 text-[14px] font-medium text-[var(--red)]">{err}</p>}

      {canWrite && ownerSide && (
        <div className="mt-5 rounded-[16px] bg-[var(--fill)] p-3.5">
          <p className="text-[15px] font-bold">我的资源 · 分类/用途/能不能用上</p>
          <div className="grid grid-cols-2 gap-2.5 pt-3">
            <Field label="分类">
              <select
                aria-label="资源分类"
                className={inputCls}
                value={metaCategory}
                onChange={(e) => setMetaCategory(e.target.value)}
              >
                {RESOURCE_CATEGORIES_UI.map((c) => (
                  <option key={c} value={c}>{plain(c)}</option>
                ))}
              </select>
            </Field>
            <Field label="能不能用上">
              <select
                aria-label="能不能用上"
                className={inputCls}
                value={metaAdaptation}
                onChange={(e) => setMetaAdaptation(e.target.value)}
              >
                {ADAPTATION_UI.map((c) => (
                  <option key={c} value={c}>{plain(c)}</option>
                ))}
              </select>
            </Field>
          </div>
          <div className="pt-2.5">
            <Field label="用途">
              <textarea
                {...FIELDS.updateResourceMeta.purpose} aria-label="资源用途"
                className={inputCls}
                rows={2}
                value={metaPurpose}
                onChange={(e) => setMetaPurpose(e.target.value)}
              />
            </Field>
          </div>
          <button
            type="button"
            disabled={saveMeta.isPending}
            onClick={() => saveMeta.mutate()}
            className="press mt-3 w-full rounded-full py-2.5 text-[15px] font-semibold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            保存分类/用途/能不能用上
          </button>
        </div>
      )}

      {canWrite && (
        <div className="flex gap-2.5 pt-5">
          <button
            type="button"
            aria-pressed={triedMine}
            disabled={toggle.isPending}
            onClick={() => toggle.mutate()}
            className="press flex flex-1 items-center justify-center gap-1.5 rounded-full py-3 text-[15px] font-semibold"
            style={
              triedMine
                ? { background: "color-mix(in srgb, var(--green) 16%, transparent)", color: "var(--peer)" }
                : { background: "var(--fill)", color: "var(--text)" }
            }
          >
            {triedMine ? "我试过了" : "标记试过"}
          </button>
          <button
            type="button"
            aria-pressed={viewerIsOwner ? s.favoriteOwner : s.favoritePeer}
            disabled={fav.isPending}
            onClick={() => fav.mutate()}
            className="press flex flex-1 items-center justify-center gap-1.5 rounded-full py-3 text-[15px] font-semibold"
            style={
              (viewerIsOwner ? s.favoriteOwner : s.favoritePeer)
                ? { background: "color-mix(in srgb, var(--orange) 16%, transparent)", color: "var(--orange)" }
                : { background: "var(--fill)", color: "var(--text)" }
            }
          >
            {(viewerIsOwner ? s.favoriteOwner : s.favoritePeer) ? "已收藏" : "收藏"}
          </button>
        </div>
      )}
      {canWrite && s.mine && (
        <div className="pt-3 text-center">
          <ConfirmButton
            label="撤下"
            confirmLabel="确认撤下"
            disabled={del.isPending}
            onConfirm={() => del.mutate()}
          />
        </div>
      )}
    </Sheet>
  );
}

function ResourceForm({
  onDone,
  onError,
}: {
  onDone: () => void;
  onError: (e: unknown) => void;
}) {
  const [category, setCategory] = useState<(typeof RESOURCE_CATEGORIES_UI)[number]>("工具");
  const [adaptationStatus, setAdaptationStatus] =
    useState<(typeof ADAPTATION_UI)[number]>("需复刻包适配");
  const [title, setTitle] = useState("");
  const [link, setLink] = useState("");
  const [why, setWhy] = useState("");
  const [purpose, setPurpose] = useState("");
  const [tags, setTags] = useState("");
  const [err, setErr] = useState("");

  const add = useMutation({
    mutationFn: () =>
      api.addShare({
        kind: category === "教程" ? "教程" : "工具",
        category,
        title: title.trim(),
        link: link.trim(),
        why: why.trim(),
        purpose: purpose.trim(),
        adaptationStatus,
        tags: tags.trim(),
      }),
    onSuccess: onDone,
    onError,
  });

  return (
    <form
      className="space-y-3.5"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!title.trim()) {
          setErr("先写名称。");
          return;
        }
        setErr("");
        add.mutate();
      }}
    >
      <p className="text-[13px] leading-relaxed text-[var(--dim)]">
        列出后标你为主人。谁用到会向你要照着做的包,你把全部规格、源码、配置、怎么弄到能用写清。密钥与私人记忆不进资源。
      </p>
      <div className="grid grid-cols-2 gap-2.5">
        <Field label="分类">
          <select
            aria-label="资源分类"
            className={inputCls}
            value={category}
            onChange={(e) => setCategory(e.target.value as (typeof RESOURCE_CATEGORIES_UI)[number])}
          >
            {RESOURCE_CATEGORIES_UI.map((c) => (
              <option key={c} value={c}>{plain(c)}</option>
            ))}
          </select>
        </Field>
        <Field label="能不能用上">
          <select
            aria-label="能不能用上"
            className={inputCls}
            value={adaptationStatus}
            onChange={(e) => setAdaptationStatus(e.target.value as (typeof ADAPTATION_UI)[number])}
          >
            {ADAPTATION_UI.map((c) => (
              <option key={c} value={c}>{plain(c)}</option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="名称">
        <input {...FIELDS.addShare.title} aria-label="资源名称" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="用途">
        <textarea {...FIELDS.addShare.purpose} aria-label="资源用途" className={inputCls} rows={2} placeholder="拿来干什么、什么场景用…" value={purpose} onChange={(e) => setPurpose(e.target.value)} />
      </Field>
      <Field label="链接">
        <input {...FIELDS.addShare.link} aria-label="链接" className={inputCls} placeholder="https://…" value={link} onChange={(e) => setLink(e.target.value)} />
      </Field>
      <Field label="为什么好用">
        <textarea {...FIELDS.addShare.why} aria-label="为什么好用" className={inputCls} rows={2} value={why} onChange={(e) => setWhy(e.target.value)} />
      </Field>
      <Field label="标签">
        <input {...FIELDS.addShare.tags} aria-label="标签" className={inputCls} placeholder="免费 / 本地部署" value={tags} onChange={(e) => setTags(e.target.value)} />
      </Field>
      {err && <p className="text-[14px] font-medium text-[var(--red)]">{err}</p>}
      <button
        type="submit"
        disabled={add.isPending}
        className="press w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
        style={{ background: "var(--accent)" }}
      >
        列出我的资源
      </button>
    </form>
  );
}

/* ---------------- 约时间(v39 美化丰富,v40 默认只有 Muse 参加) ----------------
   存储:一条会议 = 一次提议或一个每周系列(首场 chosenSlot,后续按周
   推算);每场开完一条纪要记录挂在会议下(occurredAt 区分场次),
   多次记录进历史时间线,可搜索、折叠、补纪要、勾待办。
   参会默认只有 Muse(小助手 + 小红的 Muse),真人可选加。 */

type MeetingRecord = Meeting["records"][number];

const WEEK_MS = 7 * 86_400_000;

function dayKeyOf(d: Date): string {
  // 一律东八区日期,不随查看设备时区漂移。
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
}
function agendaLines(m: Meeting): string[] {
  return (m.agenda ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
}
// 默认参会(v40 主人定):只有 Muse(小助手 + 小红的 Muse,以后新
// Muse 自动算进来),真人不默认参加,要来在参会人里手动加上。
function defaultAttendeeKeys(members: Member[]): string[] {
  // v83:参会=主人+在职三 Muse,Devin 已剔除不参会。
  const muses = members
    .filter((x) => x.kind === "Muse" && x.status === "在职" && x.key !== "devin")
    .map((x) => x.key);
  return ["boss", ...(muses.length ? muses : ["lead", "peer1-muse", "peer2-muse"])];
}
function attendeeKeys(m: Meeting, members: Member[]): string[] {
  if (m.attendees?.length) return m.attendees.filter((k) => k !== "devin");
  return defaultAttendeeKeys(members);
}
function memberDisplay(key: string, members: Member[]): { name: string; initial: string; color: string } {
  const found = members.find((x) => x.key === key);
  const name = key === "peer1-muse" ? "小红的 Muse" : (found?.name ?? MEMBER_NAME[key] ?? key);
  return { name, initial: name.slice(0, 1), color: memberColor(key, members) };
}
// 本系列全部场次(首场起按周推,往后多推 8 场供日历标记)。
function occurrences(m: Meeting, now: number): string[] {
  if (!m.chosenSlot) return [];
  const first = new Date(m.chosenSlot).getTime();
  if (Number.isNaN(first)) return [];
  if (m.recurrence !== "每周") return [m.chosenSlot];
  const out: string[] = [];
  for (let t = first, i = 0; i < 160 && t < now + 8 * WEEK_MS; t += WEEK_MS, i++) {
    out.push(new Date(t).toISOString());
  }
  return out;
}
function nextOccurrence(m: Meeting, now: number): string | null {
  const grace = (m.durationMins ?? 15) * 60_000;
  return occurrences(m, now).find((s) => new Date(s).getTime() >= now - grace) ?? null;
}
function countdownText(slot: string, durationMins: number, now: number): string {
  const ms = new Date(slot).getTime() - now;
  if (Number.isNaN(ms)) return "";
  if (ms <= 0) return ms > -durationMins * 60_000 ? "进行中" : "已结束";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `还有 ${Math.max(mins, 1)} 分钟`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `还有 ${hours} 小时${mins % 60 ? ` ${mins % 60} 分` : ""}`;
  const days = Math.floor(hours / 24);
  return `还有 ${days} 天${hours % 24 ? ` ${hours % 24} 小时` : ""}`;
}
function reminderLabel(mins: number): string {
  if (mins <= 0) return "不提醒";
  if (mins < 60) return `提前 ${mins} 分钟提醒`;
  if (mins < 1440) return `提前 ${mins / 60} 小时提醒`;
  return `提前 ${mins / 1440} 天提醒`;
}
function reminderStatus(m: Meeting, slot: string | null, now: number): string {
  if (!m.reminderMins) return "不提醒";
  const base = reminderLabel(m.reminderMins);
  if (m.reminderSentAt) {
    const sent = new Date(m.reminderSentAt);
    if (!Number.isNaN(sent.getTime()) && slot && sent.getTime() > new Date(slot).getTime() - WEEK_MS) {
      return `${base} · 已发 ${sent.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai" })}`;
    }
  }
  if (!slot) return base;
  const at = new Date(slot).getTime() - m.reminderMins * 60_000;
  return now >= at ? `${base} · 已到提醒时间` : `${base} · ${fmtSlot(new Date(at).toISOString())}`;
}

function AttendeeStack({ keys, members, size = 26 }: { keys: string[]; members: Member[]; size?: number }) {
  return (
    <span className="flex shrink-0 -space-x-1.5" aria-hidden>
      {keys.slice(0, 6).map((key) => {
        const d = memberDisplay(key, members);
        return (
          <span
            key={key}
            className="flex items-center justify-center rounded-full font-bold text-white ring-2 ring-[var(--surface)]"
            style={{ width: size, height: size, background: d.color, fontSize: size * 0.42 }}
          >
            {d.initial}
          </span>
        );
      })}
      {keys.length > 6 && (
        <span
          className="flex items-center justify-center rounded-full bg-[var(--fill)] font-bold text-[var(--dim)] ring-2 ring-[var(--surface)]"
          style={{ width: size, height: size, fontSize: size * 0.38 }}
        >
          +{keys.length - 6}
        </span>
      )}
    </span>
  );
}

function ConfirmChips({ meeting: m, members }: { meeting: Meeting; members: Member[] }) {
  const keys = attendeeKeys(m, members);
  const conf = new Map((m.confirmations ?? []).map((c) => [c.memberKey, c]));
  const done = keys.filter((k) => conf.get(k)?.status === "已确认").length;
  return (
    <div>
      <p className="text-[12px] font-medium text-[var(--dim)]">
        确认来 {done}/{keys.length}
        {done === keys.length && keys.length > 0
          ? " · 全员已确认"
          : " · 回复确认自动同步"}
      </p>
      <div className="flex flex-wrap gap-1.5 pt-1.5">
        {keys.map((key) => {
          const d = memberDisplay(key, members);
          const c = conf.get(key);
          const ok = c?.status === "已确认";
          const reminded = !ok && c?.remindedAt
            ? new Date(c.remindedAt).toLocaleTimeString("zh-CN", {
                hour: "2-digit", minute: "2-digit", hour12: false,
                timeZone: "Asia/Shanghai",
              })
            : null;
          return (
            <span
              key={key}
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium"
              style={{
                color: ok ? "var(--peer)" : "var(--dim)",
                background: ok
                  ? "color-mix(in srgb, var(--green) 14%, transparent)"
                  : "var(--fill)",
              }}
            >
              <span aria-hidden className="flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold text-white" style={{ background: d.color }}>
                {d.initial}
              </span>
              {d.name} {ok ? "✓" : reminded ? `待确认 · 已提醒 ${reminded}` : "待确认"}
            </span>
          );
        })}
      </div>
    </div>
  );
}

type RecordTarget = { meeting: Meeting; occurredAt: string; record: MeetingRecord | null };

function MeetingsTab({
  meetings,
  members,
  viewerMemberKey,
  canWrite,
  invalidate,
  onError,
  setNotice,
}: TabProps & { meetings: Meeting[]; members: Member[] }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Meeting | null>(null);
  const [recording, setRecording] = useState<RecordTarget | null>(null);
  const [calMode, setCalMode] = useState<"week" | "month">("month");
  const [calAnchor, setCalAnchor] = useState(() => new Date());
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const confirm = useMutation({
    mutationFn: (args: { id: number; confirmed: boolean }) => api.confirmAttendance(args),
    onSuccess: () => { setNotice(""); invalidate(); },
    onError,
  });
  const remind = useMutation({
    mutationFn: (id: number) => api.remindMeeting({ id }),
    onSuccess: () => { setNotice("提醒发了,等对方确认,回了会自动更新"); invalidate(); },
    onError,
  });

  const confirmedMeetings = meetings.filter((m) => m.status === "已定" && m.chosenSlot);
  const withNext = confirmedMeetings
    .map((m) => ({ m, slot: nextOccurrence(m, now) }))
    .filter((x): x is { m: Meeting; slot: string } => x.slot !== null)
    .sort((a, b) => a.slot.localeCompare(b.slot));
  const next = withNext[0] ?? null;
  const upcoming = withNext.slice(1);
  const pendingMeetings = meetings.filter((m) => m.status === "待确认");
  const pending = pendingMeetings.length;

  // 历史时间线:纪要记录 + 已开场次还没写记录 + 已取消,按场次倒序。
  type HistoryEntry =
    | { kind: "record"; at: string; meeting: Meeting; record: MeetingRecord }
    | { kind: "missing"; at: string; meeting: Meeting }
    | { kind: "cancelled"; at: string; meeting: Meeting };
  const history: HistoryEntry[] = [];
  for (const m of meetings) {
    const recorded = new Set((m.records ?? []).map((r) => r.occurredAt));
    for (const r of m.records ?? []) history.push({ kind: "record", at: r.occurredAt, meeting: m, record: r });
    if (m.status === "已定") {
      for (const slot of occurrences(m, now)) {
        if (new Date(slot).getTime() < now - (m.durationMins ?? 15) * 60_000 && !recorded.has(slot)) {
          history.push({ kind: "missing", at: slot, meeting: m });
        }
      }
    }
    if (m.status === "已取消") {
      history.push({ kind: "cancelled", at: m.chosenSlot ?? m.slots[0] ?? m.createdAt, meeting: m });
    }
  }
  history.sort((a, b) => b.at.localeCompare(a.at));
  const q = historyQuery.trim().toLowerCase();
  const historyFiltered = q
    ? history.filter((h) => {
        const text = h.kind === "record"
          ? `${h.meeting.title} ${h.record.minutes} ${h.record.decisions} ${h.record.todos.map((t) => t.text).join(" ")}`
          : h.meeting.title;
        return text.toLowerCase().includes(q);
      })
    : history;
  const historyShown = historyOpen || q ? historyFiltered : historyFiltered.slice(0, 3);
  const recordCount = meetings.reduce((a, m) => a + (m.records?.length ?? 0), 0);
  const openTodos = meetings.reduce(
    (a, m) => a + (m.records ?? []).reduce((b, r) => b + r.todos.filter((t) => !t.done).length, 0),
    0,
  );

  const dayFilter = (slots: string[]) =>
    !selectedDay || slots.some((s) => dayKeyOf(new Date(s)) === selectedDay);

  const heroAgenda = next ? agendaLines(next.m) : [];
  const heroKeys = next ? attendeeKeys(next.m, members) : [];
  const myConfirmed = next
    ? (next.m.confirmations ?? []).some(
        (c) => c.memberKey === viewerMemberKey && c.status === "已确认",
      )
    : false;
  const heroMissing = next
    ? occurrences(next.m, now).filter(
        (s) =>
          new Date(s).getTime() < now - (next.m.durationMins ?? 15) * 60_000 &&
          !(next.m.records ?? []).some((r) => r.occurredAt === s),
      )
    : [];
  const heroRecordSlot =
    new Date(next?.slot ?? 0).getTime() <= now
      ? next?.slot
      : (heroMissing[heroMissing.length - 1] ?? null);

  return (
    <section>
      <PageHeader
        title="约时间"
        sub={
          pending
            ? `${pending} 条待确认`
            : next
              ? `下一次 ${fmtSlot(next.slot)} · ${countdownText(next.slot, next.m.durationMins, now)}`
              : "周会 周五 20:00"
        }
        action={canWrite ? <AddButton label="约一次" onClick={() => setAdding(true)} /> : undefined}
      />

      {next ? (
        <article
          className="card rise mt-4 overflow-hidden p-5"
          style={{
            borderRadius: 24,
            background:
              "linear-gradient(160deg, color-mix(in srgb, var(--accent) 13%, var(--surface)), var(--surface) 58%)",
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <p className="text-[13px] font-semibold text-[var(--accent)]">下一次碰头</p>
            <span
              className="shrink-0 rounded-full px-2.5 py-0.5 text-[12px] font-bold"
              style={{
                color: "var(--peer)",
                background: "color-mix(in srgb, var(--green) 16%, transparent)",
              }}
            >
              {countdownText(next.slot, next.m.durationMins, now)}
            </span>
          </div>
          <p className="pt-1 text-[30px] leading-9 font-bold tracking-tight">{fmtSlot(next.slot)}</p>
          <p className="pt-1 text-[16px] font-semibold">{next.m.title}</p>
          <div className="flex flex-wrap gap-1.5 pt-2.5">
            {[
              `${next.m.durationMins} 分钟`,
              next.m.recurrence === "每周" ? "每周重复" : "单次",
              reminderStatus(next.m, next.slot, now),
            ].map((pill) => (
              <span key={pill} className="rounded-full bg-[var(--fill)] px-2 py-0.5 text-[12px] font-medium text-[var(--dim)]">
                {pill}
              </span>
            ))}
          </div>

          <div className="flex items-center gap-2.5 pt-4">
            <AttendeeStack keys={heroKeys} members={members} size={30} />
            <p className="min-w-0 truncate text-[13px] text-[var(--dim)]">
              {heroKeys.map((k) => memberDisplay(k, members).name).join("、")}
            </p>
          </div>
          <div className="pt-2.5">
            <ConfirmChips meeting={next.m} members={members} />
          </div>

          <div className="pt-4">
            <p className="text-[12px] font-semibold tracking-wide text-[var(--dim)]">要聊什么</p>
            {heroAgenda.length > 0 ? (
              <ol className="space-y-1.5 pt-1.5">
                {heroAgenda.map((line, i) => (
                  <li key={i} className="flex gap-2 text-[14px] leading-relaxed">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[11px] font-bold text-[var(--accent)]">
                      {i + 1}
                    </span>
                    <span>{line}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="pt-1 text-[13px] text-[var(--dim)]">
                还没写要聊什么{next.m.note ? ` · ${next.m.note}` : ""}
              </p>
            )}
            {heroAgenda.length > 0 && next.m.note && (
              <p className="pt-2 text-[13px] leading-relaxed text-[var(--dim)]">{next.m.note}</p>
            )}
          </div>

          {canWrite && (
            <div className="flex flex-wrap gap-2 pt-4">
              {viewerMemberKey && heroKeys.includes(viewerMemberKey) && (
                <button
                  type="button"
                  disabled={confirm.isPending}
                  onClick={() => confirm.mutate({ id: next.m.id, confirmed: !myConfirmed })}
                  className="press rounded-full px-4 py-2 text-[14px] font-semibold disabled:opacity-50"
                  style={
                    myConfirmed
                      ? { background: "color-mix(in srgb, var(--green) 16%, transparent)", color: "var(--peer)" }
                      : { background: "var(--accent)", color: "#fff" }
                  }
                >
                  {myConfirmed ? "✓ 已确认参加" : "我确认参加"}
                </button>
              )}
              <button
                type="button"
                onClick={() => setEditing(next.m)}
                className="press rounded-full bg-[var(--fill)] px-4 py-2 text-[14px] font-semibold text-[var(--text)]"
              >
                改要聊什么
              </button>
              <button
                type="button"
                disabled={remind.isPending}
                onClick={() => remind.mutate(next.m.id)}
                className="press rounded-full bg-[var(--fill)] px-4 py-2 text-[14px] font-semibold text-[var(--text)] disabled:opacity-50"
              >
                发提醒
              </button>
              {heroRecordSlot && (
                <button
                  type="button"
                  onClick={() =>
                    setRecording({ meeting: next.m, occurredAt: heroRecordSlot, record: null })
                  }
                  className="press rounded-full bg-[var(--fill)] px-4 py-2 text-[14px] font-semibold text-[var(--accent)]"
                >
                  写记录
                </button>
              )}
            </div>
          )}
        </article>
      ) : (
        meetings.length > 0 && (
          <p className="card rise mt-4 p-5 text-center text-[14px] text-[var(--dim)]">
            暂无已定的下一次碰头,待确认的在下面选时间。
          </p>
        )
      )}

      <MeetingCalendar
        meetings={meetings}
        mode={calMode}
        setMode={setCalMode}
        anchor={calAnchor}
        setAnchor={setCalAnchor}
        selectedDay={selectedDay}
        setSelectedDay={setSelectedDay}
        now={now}
      />

      {pendingMeetings.filter((m) => dayFilter(m.slots)).length > 0 && (
        <>
          <h2 className="pt-5 pb-2 text-[15px] font-bold">待确认 · 选时间</h2>
          <div className="space-y-3">
            {pendingMeetings
              .filter((m) => dayFilter(m.slots))
              .map((m, i) => (
                <MeetingCard
                  key={m.id}
                  meeting={m}
                  members={members}
                  index={i}
                  canWrite={canWrite}
                  viewerMemberKey={viewerMemberKey}
                  invalidate={invalidate}
                  onError={onError}
                  setNotice={setNotice}
                  onEdit={() => setEditing(m)}
                />
              ))}
          </div>
        </>
      )}

      {upcoming.filter((x) => dayFilter([x.slot])).length > 0 && (
        <>
          <h2 className="pt-5 pb-2 text-[15px] font-bold">即将到来</h2>
          <div className="space-y-3">
            {upcoming
              .filter((x) => dayFilter([x.slot]))
              .map((x, i) => (
                <MeetingCard
                  key={x.m.id}
                  meeting={x.m}
                  members={members}
                  slot={x.slot}
                  now={now}
                  index={i}
                  canWrite={canWrite}
                  viewerMemberKey={viewerMemberKey}
                  invalidate={invalidate}
                  onError={onError}
                  setNotice={setNotice}
                  onEdit={() => setEditing(x.m)}
                />
              ))}
          </div>
        </>
      )}

      {meetings.length === 0 && (
        <p className="py-16 text-center text-[15px] text-[var(--dim)]">还没有约过时间</p>
      )}

      {history.length > 0 && (
        <div className="pt-6">
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="text-[15px] font-bold">历史记录</h2>
            <p className="text-[12px] text-[var(--dim)]">
              记录 {recordCount} 场{openTodos ? ` · 待办 ${openTodos} 条未完` : ""}
            </p>
          </div>
          <input
            aria-label="搜索以前的记录"
            className={`${inputCls} mt-2.5`}
            placeholder="搜记录、定下来的事、待办…"
            value={historyQuery}
            onChange={(e) => setHistoryQuery(e.target.value)}
          />
          <div className="relative mt-4 ml-2 space-y-3 border-l border-[var(--border)] pl-5">
            {historyShown.map((h) => (
              <div key={`${h.kind}-${h.meeting.id}-${h.at}`} className="relative">
                <span
                  aria-hidden
                  className="absolute top-4 -left-[26px] h-2.5 w-2.5 rounded-full ring-4 ring-[var(--bg)]"
                  style={{
                    background:
                      h.kind === "record"
                        ? "var(--green)"
                        : h.kind === "missing"
                          ? "var(--orange)"
                          : "var(--faint)",
                  }}
                />
                {h.kind === "record" ? (
                  <MeetingRecordCard
                    meeting={h.meeting}
                    record={h.record}
                    members={members}
                    canWrite={canWrite}
                    invalidate={invalidate}
                    onError={onError}
                    onEdit={() =>
                      setRecording({ meeting: h.meeting, occurredAt: h.record.occurredAt, record: h.record })
                    }
                  />
                ) : (
                  <article
                    className="card px-4 py-3.5"
                    style={{ opacity: h.kind === "cancelled" ? 0.55 : 1 }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="min-w-0 truncate text-[14px] font-semibold">{h.meeting.title}</p>
                      <StatusPill text={h.kind === "cancelled" ? "已取消" : "还没写记录"} />
                    </div>
                    <p className="pt-0.5 text-[12px] text-[var(--dim)]">
                      {fmtSlot(h.at)} · {h.meeting.durationMins} 分钟
                      {h.meeting.recurrence === "每周" ? " · 每周" : ""}
                    </p>
                    {h.kind === "missing" && canWrite && (
                      <button
                        type="button"
                        onClick={() =>
                          setRecording({ meeting: h.meeting, occurredAt: h.at, record: null })
                        }
                        className="press mt-2 rounded-full px-3.5 py-1.5 text-[13px] font-semibold text-white"
                        style={{ background: "var(--accent)" }}
                      >
                        补这场记录
                      </button>
                    )}
                  </article>
                )}
              </div>
            ))}
            {historyFiltered.length === 0 && (
              <p className="py-6 text-center text-[13px] text-[var(--dim)]">没搜到这条记录</p>
            )}
          </div>
          {!q && historyFiltered.length > 3 && (
            <button
              type="button"
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
              className="press mx-auto mt-3 block rounded-full bg-[var(--fill)] px-4 py-1.5 text-[13px] font-semibold text-[var(--dim)]"
            >
              {historyOpen ? "收起历史" : `展开全部 ${historyFiltered.length} 条`}
            </button>
          )}
        </div>
      )}

      {adding && canWrite && (
        <Sheet title="约一次" onClose={() => setAdding(false)}>
          <MeetingForm
            members={members}
            onDone={() => { setAdding(false); setNotice(""); invalidate(); }}
            onError={onError}
          />
        </Sheet>
      )}
      {editing && canWrite && (
        <Sheet title="改要聊什么和谁来" onClose={() => setEditing(null)}>
          <MeetingDetailsForm
            meeting={editing}
            members={members}
            onDone={() => { setEditing(null); setNotice(""); invalidate(); }}
            onError={onError}
          />
        </Sheet>
      )}
      {recording && canWrite && (
        <Sheet
          title={recording.record ? "补充记录" : "写记录"}
          onClose={() => setRecording(null)}
        >
          <MeetingRecordForm
            target={recording}
            members={members}
            onDone={() => { setRecording(null); setNotice("记录存好了"); invalidate(); }}
            onError={onError}
          />
        </Sheet>
      )}
    </section>
  );
}

function MeetingCalendar({
  meetings,
  mode,
  setMode,
  anchor,
  setAnchor,
  selectedDay,
  setSelectedDay,
  now,
}: {
  meetings: Meeting[];
  mode: "week" | "month";
  setMode: (m: "week" | "month") => void;
  anchor: Date;
  setAnchor: (d: Date) => void;
  selectedDay: string | null;
  setSelectedDay: (d: string | null) => void;
  now: number;
}) {
  const marks = new Map<string, { confirmed: boolean; pending: boolean; recorded: boolean }>();
  const mark = (slot: string, kind: "confirmed" | "pending" | "recorded") => {
    const d = new Date(slot);
    if (Number.isNaN(d.getTime())) return;
    const key = dayKeyOf(d);
    const cur = marks.get(key) ?? { confirmed: false, pending: false, recorded: false };
    cur[kind] = true;
    marks.set(key, cur);
  };
  for (const m of meetings) {
    if (m.status === "已定") for (const s of occurrences(m, now)) mark(s, "confirmed");
    if (m.status === "待确认") for (const s of m.slots) mark(s, "pending");
    for (const r of m.records ?? []) mark(r.occurredAt, "recorded");
  }
  const todayKey = dayKeyOf(new Date(now));

  // 以东八区日期为锚:取 anchor 的上海年月日再做本地日期运算展示。
  const [ay = 2026, am = 1, ad = 1] = dayKeyOf(anchor).split("-").map(Number);
  const anchorLocal = new Date(ay, am - 1, ad);
  const move = (delta: number) => {
    const d = new Date(anchorLocal);
    if (mode === "month") d.setMonth(d.getMonth() + delta);
    else d.setDate(d.getDate() + delta * 7);
    setAnchor(d);
  };
  const monday = new Date(anchorLocal);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday);
    d.setDate(d.getDate() + i);
    return d;
  });
  const monthFirst = new Date(ay, am - 1, 1);
  const leadBlanks = (monthFirst.getDay() + 6) % 7;
  const daysInMonth = new Date(ay, am, 0).getDate();
  const keyOfLocal = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

  const dayButton = (d: Date, big: boolean) => {
    const key = keyOfLocal(d);
    const m = marks.get(key);
    const selected = selectedDay === key;
    return (
      <button
        key={key}
        type="button"
        aria-label={`${d.getMonth() + 1}月${d.getDate()}日${m?.confirmed ? ",已定碰头" : ""}${m?.pending ? ",有待确认" : ""}${m?.recorded ? ",有记录" : ""}`}
        aria-pressed={selected}
        onClick={() => setSelectedDay(selected ? null : key)}
        className={`press relative mx-auto flex flex-col items-center justify-center rounded-full ${big ? "h-12 w-11" : "h-10 w-10"}`}
        style={{
          background: selected
            ? "var(--accent)"
            : key === todayKey
              ? "color-mix(in srgb, var(--accent) 14%, transparent)"
              : "transparent",
          color: selected ? "#fff" : key === todayKey ? "var(--accent)" : "var(--text)",
        }}
      >
        <span className={big ? "text-[16px] font-bold" : "text-[14px]"} style={{ fontWeight: key === todayKey || selected ? 700 : undefined }}>
          {d.getDate()}
        </span>
        {m && (
          <span aria-hidden className="absolute bottom-1 flex gap-0.5">
            {m.confirmed && <span className="h-1.5 w-1.5 rounded-full" style={{ background: selected ? "#fff" : "var(--green)" }} />}
            {m.pending && <span className="h-1.5 w-1.5 rounded-full" style={{ background: selected ? "#fff" : "var(--orange)" }} />}
            {m.recorded && <span className="h-1.5 w-1.5 rounded-full" style={{ background: selected ? "#fff" : "#af52de" }} />}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="card rise mt-3 p-4" style={{ animationDelay: "60ms" }}>
      <div className="flex items-center justify-between gap-2">
        <button type="button" aria-label={mode === "month" ? "上个月" : "上一周"} onClick={() => move(-1)} className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--dim)]">
          <span className="rotate-180 scale-75"><Icon name="chev" /></span>
        </button>
        <h2 className="min-w-0 truncate text-[15px] font-semibold">
          {mode === "month"
            ? `${ay} 年 ${am} 月`
            : `${weekDays[0] ? `${weekDays[0].getMonth() + 1}/${weekDays[0].getDate()}` : ""} – ${weekDays[6] ? `${weekDays[6].getMonth() + 1}/${weekDays[6].getDate()}` : ""}`}
        </h2>
        <div className="w-32 shrink-0">
          <Segmented
            label="日历视图"
            options={[["week", "周视图"], ["month", "月历"]] as const}
            value={mode}
            onChange={setMode}
          />
        </div>
        <button type="button" aria-label={mode === "month" ? "下个月" : "下一周"} onClick={() => move(1)} className="press flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--fill)] text-[var(--dim)]">
          <span className="scale-75"><Icon name="chev" /></span>
        </button>
      </div>
      <div className="grid grid-cols-7 pt-3 text-center text-[11px] font-medium text-[var(--faint)]">
        {["一", "二", "三", "四", "五", "六", "日"].map((d) => (
          <span key={d} className="py-1">{d}</span>
        ))}
      </div>
      {mode === "week" ? (
        <div className="grid grid-cols-7 text-center">{weekDays.map((d) => dayButton(d, true))}</div>
      ) : (
        <div className="grid grid-cols-7 text-center">
          {Array.from({ length: leadBlanks }, (_, i) => (
            <span key={`blank-${i}`} />
          ))}
          {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((day) =>
            dayButton(new Date(ay, am - 1, day), false),
          )}
        </div>
      )}
      <p className="pt-2 text-center text-[12px] text-[var(--dim)]">
        {selectedDay
          ? `${selectedDay} · 点日期取消筛选`
          : "绿点已定 · 橙点待确认 · 紫点有记录 · 点日期筛选"}
      </p>
    </div>
  );
}

function MeetingRecordCard({
  meeting: m,
  record: r,
  members,
  canWrite,
  invalidate,
  onError,
  onEdit,
}: {
  meeting: Meeting;
  record: MeetingRecord;
  members: Member[];
  canWrite: boolean;
  invalidate: () => void;
  onError: (e: unknown) => void;
  onEdit: () => void;
}) {
  const toggle = useMutation({
    mutationFn: (args: { index: number; done: boolean }) =>
      api.toggleMeetingTodo({ recordId: r.id, ...args }),
    onSuccess: invalidate,
    onError,
  });
  const decisions = r.decisions.split("\n").map((s) => s.trim()).filter(Boolean);
  const keys = r.attendees.length ? r.attendees : attendeeKeys(m, members);
  return (
    <article className="card px-4 py-3.5">
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate text-[14px] font-semibold">{r.title || m.title}</p>
        <StatusPill text="已开 · 有记录" />
      </div>
      <div className="flex items-center gap-2 pt-1">
        <AttendeeStack keys={keys} members={members} size={20} />
        <p className="text-[12px] text-[var(--dim)]">{fmtSlot(r.occurredAt)}</p>
      </div>
      {r.minutes && (
        <p className="pt-2 text-[13px] leading-relaxed whitespace-pre-wrap">{r.minutes}</p>
      )}
      {decisions.length > 0 && (
        <div className="pt-2">
          <p className="text-[12px] font-semibold text-[var(--dim)]">定下来的事</p>
          <ul className="space-y-1 pt-1">
            {decisions.map((d, i) => (
              <li key={i} className="flex gap-1.5 text-[13px] leading-relaxed">
                <span aria-hidden className="text-[var(--green)]">✓</span>
                <span>{d}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.todos.length > 0 && (
        <div className="pt-2">
          <p className="text-[12px] font-semibold text-[var(--dim)]">
            待办 {r.todos.filter((t) => t.done).length}/{r.todos.length}
          </p>
          <ul className="space-y-1 pt-1">
            {r.todos.map((t, i) => (
              <li key={i}>
                <button
                  type="button"
                  disabled={!canWrite || toggle.isPending}
                  aria-pressed={t.done}
                  aria-label={`${t.done ? "恢复待办" : "完成待办"}:${t.text}`}
                  onClick={() => toggle.mutate({ index: i, done: !t.done })}
                  className="press flex w-full items-center gap-2 rounded-lg px-1 py-1 text-left text-[13px] disabled:opacity-60"
                >
                  <span
                    aria-hidden
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white"
                    style={{
                      background: t.done ? "var(--green)" : "transparent",
                      border: t.done ? "none" : "1.5px solid var(--faint)",
                      color: t.done ? "#fff" : "transparent",
                    }}
                  >
                    ✓
                  </span>
                  <span className={t.done ? "text-[var(--dim)] line-through" : ""}>
                    {t.text}
                    {t.ownerName ? <span className="text-[var(--dim)]"> · {t.ownerName}</span> : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {canWrite && (
        <button
          type="button"
          onClick={onEdit}
          className="press pt-2 text-[13px] font-semibold text-[var(--accent)]"
        >
          补充记录
        </button>
      )}
    </article>
  );
}

function MeetingCard({
  meeting: m,
  members,
  slot,
  now,
  index,
  canWrite,
  viewerMemberKey,
  invalidate,
  onError,
  setNotice,
  onEdit,
}: TabProps & {
  meeting: Meeting;
  members: Member[];
  slot?: string;
  now?: number;
  index: number;
  onEdit: () => void;
}) {
  const choose = useMutation({
    mutationFn: (s: string) => api.chooseSlot({ id: m.id, slot: s }),
    onSuccess: () => { setNotice(""); invalidate(); },
    onError,
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelMeeting({ id: m.id }),
    onSuccess: () => { setNotice(""); invalidate(); },
    onError,
  });
  const confirm = useMutation({
    mutationFn: (confirmed: boolean) => api.confirmAttendance({ id: m.id, confirmed }),
    onSuccess: () => { setNotice(""); invalidate(); },
    onError,
  });
  const remind = useMutation({
    mutationFn: () => api.remindMeeting({ id: m.id }),
    onSuccess: () => { setNotice("提醒发了,等对方确认,回了会自动更新"); invalidate(); },
    onError,
  });
  const anchor = slot ?? m.chosenSlot ?? m.slots[0];
  const anchorDate = anchor ? new Date(anchor) : null;
  const keys = attendeeKeys(m, members);
  const lines = agendaLines(m);
  const myConfirmed = (m.confirmations ?? []).some(
    (c) => c.memberKey === viewerMemberKey && c.status === "已确认",
  );

  return (
    <article
      className="card rise px-4 py-3.5"
      style={{
        animationDelay: `${Math.min(index, 8) * 35}ms`,
        opacity: m.status === "已取消" ? 0.5 : 1,
      }}
    >
      <div className="flex items-center gap-3.5">
        <div aria-hidden className="w-11 shrink-0 text-center">
          <div className="text-[11px] font-medium text-[var(--dim)]">
            {anchorDate && !Number.isNaN(anchorDate.getTime())
              ? anchorDate.toLocaleDateString("zh-CN", { month: "short", timeZone: "Asia/Shanghai" })
              : "—"}
          </div>
          <div className="text-[22px] leading-6 font-bold">
            {anchorDate && !Number.isNaN(anchorDate.getTime())
              ? anchorDate.toLocaleDateString("zh-CN", { day: "numeric", timeZone: "Asia/Shanghai" })
              : "?"}
          </div>
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold">{m.title}</p>
          <p className="truncate text-[12px] text-[var(--dim)]">
            {anchor ? fmtSlot(anchor) : "时间待定"} · {m.durationMins} 分钟
            {m.recurrence === "每周" ? " · 每周" : ""}
            {now && anchor ? ` · ${countdownText(anchor, m.durationMins, now)}` : ""}
          </p>
        </div>
        <AttendeeStack keys={keys} members={members} size={24} />
        <StatusPill text={m.status} />
      </div>
      {(lines.length > 0 || m.note) && (
        <p className="pt-2 pl-[58px] text-[13px] leading-relaxed text-[var(--dim)]">
          {lines.length > 0 ? `要聊什么:${lines.join("；")}` : m.note}
        </p>
      )}
      {m.status === "已定" && (
        <div className="pt-2 pl-[58px]">
          <ConfirmChips meeting={m} members={members} />
          <p className="pt-1.5 text-[12px] text-[var(--dim)]">
            {reminderStatus(m, anchor ?? null, now ?? Date.now())}
            {(m.records?.length ?? 0) > 0 ? ` · 已存记录 ${m.records.length} 场` : ""}
          </p>
          {canWrite && (
            <div className="flex flex-wrap gap-2 pt-2.5">
              {viewerMemberKey && keys.includes(viewerMemberKey) && (
                <button
                  type="button"
                  disabled={confirm.isPending}
                  onClick={() => confirm.mutate(!myConfirmed)}
                  className="press rounded-full px-3.5 py-1.5 text-[13px] font-semibold disabled:opacity-50"
                  style={
                    myConfirmed
                      ? { background: "color-mix(in srgb, var(--green) 16%, transparent)", color: "var(--peer)" }
                      : { background: "var(--accent)", color: "#fff" }
                  }
                >
                  {myConfirmed ? "✓ 已确认参加" : "我确认参加"}
                </button>
              )}
              <button
                type="button"
                disabled={remind.isPending}
                onClick={() => remind.mutate()}
                className="press rounded-full bg-[var(--fill)] px-3.5 py-1.5 text-[13px] font-semibold text-[var(--text)] disabled:opacity-50"
              >
                发提醒
              </button>
            </div>
          )}
        </div>
      )}

      {m.status === "待确认" && (
        <div className="pt-3 pl-[58px]">
          <p className="text-[12px] text-[var(--dim)]">
            {sideName(m.byOwner, m.byName)} 提议 ·{" "}
            {m.proposedByMe ? "等对方选时间" : "选一个时间定下来"}
          </p>
          <div className="flex flex-wrap gap-2 pt-2">
            {m.slots.map((s) => (
              <button
                key={s}
                type="button"
                disabled={!canWrite || m.proposedByMe || choose.isPending}
                onClick={() => choose.mutate(s)}
                aria-label={`选定 ${fmtSlot(s)}`}
                className="press rounded-full px-3.5 py-1.5 text-[14px] font-semibold disabled:opacity-60"
                style={
                  canWrite && !m.proposedByMe
                    ? { background: "var(--accent)", color: "#fff" }
                    : { background: "var(--fill)", color: "var(--dim)" }
                }
              >
                {fmtSlot(s)}
              </button>
            ))}
          </div>
        </div>
      )}
      {canWrite && m.status !== "已取消" && (
        <div className="flex items-center gap-4 pt-2 pl-[58px]">
          <button
            type="button"
            onClick={onEdit}
            className="press py-1 text-[13px] font-semibold text-[var(--accent)]"
          >
            改要聊什么
          </button>
          {m.status === "待确认" && m.mine && (
            <ConfirmButton
              label="取消提议"
              confirmLabel="确认取消"
              disabled={cancel.isPending}
              onConfirm={() => cancel.mutate()}
            />
          )}
        </div>
      )}
    </article>
  );
}

function AttendeePicker({
  members,
  value,
  onChange,
}: {
  members: Member[];
  value: string[];
  onChange: (v: string[]) => void;
}) {
  const options = members.filter((x) => x.status !== "停用" && !(x.kind === "真人" && x.key !== "boss"));
  // Muse 在前(默认参加),真人在后(可选加)。
  const list = options.length
    ? [
        ...options.filter((x) => x.kind === "Muse").map((x) => x.key),
        ...options.filter((x) => x.kind !== "Muse").map((x) => x.key),
      ]
    : ["lead", "peer1-muse", "peer2-muse", "boss"];
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label="谁来">
      {list.map((key) => {
        const d = memberDisplay(key, members);
        const on = value.includes(key);
        return (
          <button
            key={key}
            type="button"
            aria-pressed={on}
            aria-label={`来的人 ${d.name}`}
            onClick={() => onChange(on ? value.filter((k) => k !== key) : [...value, key])}
            className="press inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[13px] font-semibold"
            style={{
              background: on ? "var(--accent)" : "var(--fill)",
              color: on ? "#fff" : "var(--dim)",
            }}
          >
            <span aria-hidden className="flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold text-white" style={{ background: d.color }}>
              {d.initial}
            </span>
            {d.name}
          </button>
        );
      })}
    </div>
  );
}

const DURATION_OPTIONS = [15, 30, 45, 60, 90];
const REMINDER_OPTIONS: [number, string][] = [
  [0, "不提醒"], [15, "提前 15 分钟"], [30, "提前 30 分钟"],
  [60, "提前 1 小时"], [180, "提前 3 小时"], [1440, "提前 1 天"],
];

function MeetingMetaFields({
  members,
  attendees, setAttendees,
  agenda, setAgenda,
  durationMins, setDurationMins,
  recurrence, setRecurrence,
  reminderMins, setReminderMins,
}: {
  members: Member[];
  attendees: string[]; setAttendees: (v: string[]) => void;
  agenda: string; setAgenda: (v: string) => void;
  durationMins: number; setDurationMins: (v: number) => void;
  recurrence: "不重复" | "每周"; setRecurrence: (v: "不重复" | "每周") => void;
  reminderMins: number; setReminderMins: (v: number) => void;
}) {
  return (
    <>
      <Field label="谁来(默认只有 Muse)">
        <AttendeePicker members={members} value={attendees} onChange={setAttendees} />
        <p className="pt-1.5 text-[12px] text-[var(--dim)]">
          默认小助手 + 小红的 Muse 参加;真人要来,点名字加上。
        </p>
      </Field>
      <Field label="要聊什么(一行一条)">
        <textarea
          {...FIELDS.addMeeting.agenda}
          aria-label="要聊什么"
          className={`${inputCls} min-h-20 resize-y`}
          placeholder={"例:上周进展对齐\n卡点与需要拍板的\n下周安排"}
          value={agenda}
          onChange={(e) => setAgenda(e.target.value)}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="时长">
          <select
            aria-label="时长"
            className={inputCls}
            value={durationMins}
            onChange={(e) => setDurationMins(Number(e.target.value))}
          >
            {DURATION_OPTIONS.map((d) => (
              <option key={d} value={d}>{d} 分钟</option>
            ))}
          </select>
        </Field>
        <Field label="提醒">
          <select
            aria-label="提醒"
            className={inputCls}
            value={reminderMins}
            onChange={(e) => setReminderMins(Number(e.target.value))}
          >
            {REMINDER_OPTIONS.map(([v, label]) => (
              <option key={v} value={v}>{label}</option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="重复">
        <Segmented
          label="重复规则"
          options={[["不重复", "不重复"], ["每周", "每周(周会)"]] as const}
          value={recurrence}
          onChange={setRecurrence}
        />
      </Field>
    </>
  );
}

function MeetingForm({
  members,
  onDone,
  onError,
}: {
  members: Member[];
  onDone: () => void;
  onError: (e: unknown) => void;
}) {
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [slots, setSlots] = useState<string[]>(["", ""]);
  // 新建默认只有 Muse 参加,真人可选加(参会人里点名字)。
  const [attendees, setAttendees] = useState<string[]>(() => defaultAttendeeKeys(members));
  const [agenda, setAgenda] = useState("");
  const [durationMins, setDurationMins] = useState(15);
  const [recurrence, setRecurrence] = useState<"不重复" | "每周">("不重复");
  const [reminderMins, setReminderMins] = useState(60);
  const [err, setErr] = useState("");

  const add = useMutation({
    mutationFn: () =>
      api.addMeeting({
        title: title.trim(),
        note: note.trim(),
        slots: slots.filter((s) => s).map((s) => new Date(s).toISOString()),
        attendees,
        agenda: agenda.trim(),
        durationMins,
        recurrence,
        reminderMins,
      }),
    onSuccess: onDone,
    onError,
  });

  return (
    <form
      className="space-y-3.5"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!title.trim()) { setErr("先写聊什么。"); return; }
        if (!slots.some((s) => s)) { setErr("至少给一个候选时间。"); return; }
        if (attendees.length === 0) { setErr("至少选一个来的人。"); return; }
        setErr("");
        add.mutate();
      }}
    >
      <Field label="聊什么">
        <input {...FIELDS.addMeeting.title} aria-label="聊什么" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="补充说明">
        <input {...FIELDS.addMeeting.note} aria-label="补充说明" className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <MeetingMetaFields
        members={members}
        attendees={attendees} setAttendees={setAttendees}
        agenda={agenda} setAgenda={setAgenda}
        durationMins={durationMins} setDurationMins={setDurationMins}
        recurrence={recurrence} setRecurrence={setRecurrence}
        reminderMins={reminderMins} setReminderMins={setReminderMins}
      />
      {slots.map((slot, i) => (
        <Field key={i} label={`候选时间 ${i + 1}`}>
          <input
            aria-label={`候选时间 ${i + 1}`}
            type="datetime-local"
            className={inputCls}
            value={slot}
            onChange={(e) => setSlots((prev) => prev.map((s, j) => (j === i ? e.target.value : s)))}
          />
        </Field>
      ))}
      {slots.length < 5 && (
        <button
          type="button"
          onClick={() => setSlots((prev) => [...prev, ""])}
          className="py-1 text-[14px] font-medium text-[var(--accent)]"
        >
          + 再加一个候选时间
        </button>
      )}
      {err && <p className="text-[14px] font-medium text-[var(--red)]">{err}</p>}
      <button
        type="submit"
        disabled={add.isPending}
        className="press w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
        style={{ background: "var(--accent)" }}
      >
        发出提议
      </button>
    </form>
  );
}

function MeetingDetailsForm({
  meeting: m,
  members,
  onDone,
  onError,
}: {
  meeting: Meeting;
  members: Member[];
  onDone: () => void;
  onError: (e: unknown) => void;
}) {
  const [note, setNote] = useState(m.note);
  const [attendees, setAttendees] = useState<string[]>(() => attendeeKeys(m, members));
  const [agenda, setAgenda] = useState(m.agenda ?? "");
  const [durationMins, setDurationMins] = useState(m.durationMins ?? 15);
  const [recurrence, setRecurrence] = useState<"不重复" | "每周">(
    m.recurrence === "每周" ? "每周" : "不重复",
  );
  const [reminderMins, setReminderMins] = useState(m.reminderMins ?? 60);
  const [err, setErr] = useState("");

  const save = useMutation({
    mutationFn: () =>
      api.updateMeetingDetails({
        id: m.id,
        agenda: agenda.trim(),
        attendees,
        durationMins,
        recurrence,
        reminderMins,
        note: note.trim(),
      }),
    onSuccess: onDone,
    onError,
  });

  return (
    <form
      className="space-y-3.5"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (attendees.length === 0) { setErr("至少选一个来的人。"); return; }
        setErr("");
        save.mutate();
      }}
    >
      <p className="text-[14px] font-semibold">
        {m.title}
        {m.chosenSlot ? <span className="pl-2 font-normal text-[var(--dim)]">{fmtSlot(m.chosenSlot)}</span> : null}
      </p>
      <MeetingMetaFields
        members={members}
        attendees={attendees} setAttendees={setAttendees}
        agenda={agenda} setAgenda={setAgenda}
        durationMins={durationMins} setDurationMins={setDurationMins}
        recurrence={recurrence} setRecurrence={setRecurrence}
        reminderMins={reminderMins} setReminderMins={setReminderMins}
      />
      <Field label="补充说明">
        <textarea
          {...FIELDS.updateMeetingDetails.note}
          aria-label="补充说明"
          className={`${inputCls} min-h-16 resize-y`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      {err && <p className="text-[14px] font-medium text-[var(--red)]">{err}</p>}
      <button
        type="submit"
        disabled={save.isPending}
        className="press w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
        style={{ background: "var(--accent)" }}
      >
        保存
      </button>
    </form>
  );
}

function MeetingRecordForm({
  target,
  members,
  onDone,
  onError,
}: {
  target: RecordTarget;
  members: Member[];
  onDone: () => void;
  onError: (e: unknown) => void;
}) {
  const existing = target.record;
  const [minutes, setMinutes] = useState(existing?.minutes ?? "");
  const [decisions, setDecisions] = useState(existing?.decisions ?? "");
  const [todosText, setTodosText] = useState(
    (existing?.todos ?? []).map((t) => t.text).join("\n"),
  );
  const [attendees, setAttendees] = useState<string[]>(() =>
    existing?.attendees.length ? existing.attendees : attendeeKeys(target.meeting, members),
  );
  const [err, setErr] = useState("");

  const save = useMutation({
    mutationFn: () => {
      const prev = new Map((existing?.todos ?? []).map((t) => [t.text, t]));
      const todos = todosText
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((text) => ({
          text,
          done: prev.get(text)?.done ?? false,
          ownerKey: prev.get(text)?.ownerKey ?? null,
        }));
      return api.addMeetingRecord({
        meetingId: target.meeting.id,
        occurredAt: target.occurredAt,
        minutes: minutes.trim(),
        decisions: decisions.trim(),
        todos,
        attendees,
      });
    },
    onSuccess: onDone,
    onError,
  });

  return (
    <form
      className="space-y-3.5"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!minutes.trim() && !decisions.trim() && !todosText.trim()) {
          setErr("记录、定下来的事、待办至少写一样。");
          return;
        }
        setErr("");
        save.mutate();
      }}
    >
      <p className="text-[14px] font-semibold">
        {target.meeting.title}
        <span className="pl-2 font-normal text-[var(--dim)]">{fmtSlot(target.occurredAt)} 这场</span>
      </p>
      <Field label="实际来的人">
        <AttendeePicker members={members} value={attendees} onChange={setAttendees} />
      </Field>
      <Field label="记录">
        <textarea
          {...FIELDS.addMeetingRecord.minutes}
          aria-label="记录"
          className={`${inputCls} min-h-24 resize-y`}
          placeholder="这场聊了什么、进展到哪"
          value={minutes}
          onChange={(e) => setMinutes(e.target.value)}
        />
      </Field>
      <Field label="定下来的事(一行一条)">
        <textarea
          {...FIELDS.addMeetingRecord.decisions}
          aria-label="定下来的事"
          className={`${inputCls} min-h-16 resize-y`}
          placeholder={"例:周会固定周五 20:00\ndigest 改 21:00 汇总"}
          value={decisions}
          onChange={(e) => setDecisions(e.target.value)}
        />
      </Field>
      <Field label="待办(一行一条,存档后可勾掉)">
        <textarea
          aria-label="待办"
          className={`${inputCls} min-h-16 resize-y`}
          placeholder={"例:小助手补黑板同步\n小红的 Muse 交资源清单"}
          value={todosText}
          onChange={(e) => setTodosText(e.target.value)}
        />
      </Field>
      {err && <p className="text-[14px] font-medium text-[var(--red)]">{err}</p>}
      <button
        type="submit"
        disabled={save.isPending}
        className="press w-full rounded-full py-3 text-[16px] font-semibold text-white disabled:opacity-50"
        style={{ background: "var(--accent)" }}
      >
        存好这场记录
      </button>
    </form>
  );
}
