/**
 * 私有 Orca Bot 身份脱敏（v5 铁律：挂载/指派不等于授权）。
 *
 * 任务负责人、研发运行、共享会话等业务对象对项目成员可见，但其背后的 Bot 仅对
 * 所有者与被授权人可见。本模块给各序列化出口提供统一的「无权 Bot 身份」集合与脱敏函数：
 * 无权查看者拿不到 Bot id、名称与虚拟用户 id，只看到通用占位。
 */
import type { DbClient } from "@/lib/db";
import { accessibleBotWhere } from "./ownership";

/** 无权查看的 Orca 虚拟负责人对外统一显示名 */
export const HIDDEN_ORCA_BOT_NAME = "Orca Bot";
/** 无权查看的 Orca 虚拟负责人对外统一占位 id；写入口收到它视为「负责人未改动」 */
export const HIDDEN_ORCA_ASSIGNEE_ID = "orca-bot-hidden";

/** userName：Bot 虚拟用户在 User 表里的显示名（如「Orca · 岚」），任务动态 / 通知里出现的是它而不是 Bot 原名 */
export type HiddenBotIdentity = { botId: string; name: string; virtualUserId: string | null; userName?: string | null };

const BOT_IDENTITY_SELECT = { id: true, name: true, virtualUser: { select: { userId: true, user: { select: { name: true } } } } } as const;
const toHiddenIdentity = (b: { id: string; name: string; virtualUser: { userId: string; user: { name: string } } | null }): HiddenBotIdentity => ({
  botId: b.id,
  name: b.name,
  virtualUserId: b.virtualUser?.userId ?? null,
  userName: b.virtualUser?.user.name ?? null,
});

/** 该 Bot 可能以整体形式出现的全部名称：Bot 原名、虚拟用户显示名、「Orca · <名>」 */
function identityNames(h: HiddenBotIdentity): string[] {
  const name = h.name.trim();
  return [...new Set([h.userName?.trim(), name ? `Orca · ${name}` : null, name].filter((x): x is string => !!x && x !== HIDDEN_ORCA_BOT_NAME))];
}

/** 给定 Bot id / 虚拟用户 id 中，当前查看者既非所有者也未获授权的那部分 */
export async function loadHiddenBotIdentities(
  client: DbClient,
  viewer: { id: string },
  refs: { botIds?: readonly (string | null | undefined)[]; userIds?: readonly (string | null | undefined)[] },
): Promise<HiddenBotIdentity[]> {
  const botIds = [...new Set((refs.botIds ?? []).filter((x): x is string => !!x))];
  const userIds = [...new Set((refs.userIds ?? []).filter((x): x is string => !!x))];
  if (!botIds.length && !userIds.length) return [];
  const rows = await client.orcaBot.findMany({
    where: {
      AND: [
        { OR: [...(botIds.length ? [{ id: { in: botIds } }] : []), ...(userIds.length ? [{ virtualUser: { userId: { in: userIds } } }] : [])] },
        { NOT: accessibleBotWhere(viewer.id) },
      ],
    },
    select: BOT_IDENTITY_SELECT,
  });
  return rows.map(toHiddenIdentity);
}

/** 虚拟用户 id → 无权 Bot 身份（用于任务负责人 / 评论作者等 User 维度的出口） */
export async function loadHiddenOrcaVirtualUsers(
  client: DbClient,
  viewer: { id: string },
  userIds: readonly (string | null | undefined)[],
): Promise<Map<string, HiddenBotIdentity>> {
  const hidden = await loadHiddenBotIdentities(client, viewer, { userIds });
  return new Map(hidden.filter((h) => h.virtualUserId).map((h) => [h.virtualUserId!, h]));
}

/** 负责人变更的结构化留痕（AuditLog.entityType）：detail 为 JSON `{ from, to }`（用户 id），不进任务动态列表 */
export const TASK_ASSIGNEE_AUDIT = "task_assignee";
/** 任务动态里唯一带人名的结构化文案：`将任务指派给 <名>` */
const ASSIGN_ACTIVITY_RE = /^将任务指派给 ([\s\S]+)$/;
const ASSIGN_PAIR_WINDOW_MS = 10_000;

export function taskAssigneeAuditDetail(from: string | null, to: string | null): string {
  return JSON.stringify({ from, to });
}

function parseAssigneeAudit(detail: string | null): { from: string | null; to: string | null } {
  try {
    const v = JSON.parse(detail ?? "") as { from?: unknown; to?: unknown };
    return { from: typeof v.from === "string" ? v.from : null, to: typeof v.to === "string" ? v.to : null };
  } catch {
    return { from: null, to: null };
  }
}

/**
 * 与任务实际产生过关联的无权 Bot（精确关联，绝不拿全库 Bot 名去扫任务文案）：
 * - 传入的用户 id（当前负责人 / 子任务负责人 / 评论作者 / 动态操作人）对应的 Bot；
 * - 负责人变更留痕（TASK_ASSIGNEE_AUDIT）里出现过的历史负责人，改派、Bot 卸载后仍在；
 * - 任务及子任务研发运行的负责 Bot 与事件（含会诊）里的 Bot；
 * - 留痕上线前的旧「将任务指派给 <名>」动态：仅当整个名称槽位与某个无权 Bot 的名称完全相等时才算关联。
 */
export async function loadHiddenBotsForTaskHistory(
  client: DbClient,
  viewer: { id: string },
  input: {
    taskId: string;
    subtaskIds?: readonly string[];
    userIds?: readonly (string | null | undefined)[];
    activity?: readonly { detail: string | null; userId: string | null; createdAt: Date }[];
  },
): Promise<HiddenBotIdentity[]> {
  const taskIds = [...new Set([input.taskId, ...(input.subtaskIds ?? [])].filter(Boolean))];
  const [runs, assigneeLogs] = await Promise.all([
    client.taskOrcaRun.findMany({ where: { taskId: { in: taskIds } }, select: { assignedBotId: true, events: { select: { actorBotId: true } } } }),
    client.auditLog.findMany({ where: { entityType: TASK_ASSIGNEE_AUDIT, entityId: { in: taskIds } }, select: { entityId: true, detail: true, userId: true, createdAt: true } }),
  ]);
  const runBotIds = runs.flatMap((r) => [r.assignedBotId, ...r.events.map((e) => e.actorBotId)]);
  const historyUserIds = assigneeLogs.flatMap((l) => Object.values(parseAssigneeAudit(l.detail)));
  const direct = await loadHiddenBotIdentities(client, viewer, { botIds: runBotIds, userIds: [...(input.userIds ?? []), ...historyUserIds] });

  // 旧动态（没有同一操作人、同一时刻的结构化留痕）：只按名称槽位整体相等匹配
  const ownLogs = assigneeLogs.filter((l) => l.entityId === input.taskId);
  const legacyNames = new Set<string>();
  for (const a of input.activity ?? []) {
    const name = a.detail?.match(ASSIGN_ACTIVITY_RE)?.[1];
    if (!name) continue;
    const paired = ownLogs.some((l) => l.userId === a.userId && Math.abs(l.createdAt.getTime() - a.createdAt.getTime()) <= ASSIGN_PAIR_WINDOW_MS);
    if (!paired) legacyNames.add(name);
  }
  if (!legacyNames.size) return direct;
  const seen = new Set(direct.map((h) => h.botId));
  const legacy = await client.orcaBot.findMany({
    where: {
      AND: [
        { virtualUser: { isNot: null } },
        { NOT: accessibleBotWhere(viewer.id) },
        { OR: [{ name: { in: [...legacyNames].map((n) => n.replace(/^Orca · /, "")) } }, { virtualUser: { user: { name: { in: [...legacyNames] } } } }] },
      ],
    },
    select: BOT_IDENTITY_SELECT,
  });
  return [...direct, ...legacy.map(toHiddenIdentity).filter((h) => !seen.has(h.botId) && identityNames(h).some((n) => legacyNames.has(n)))];
}

/** 任务动态文案脱敏：结构化指派槽位整体等于无权 Bot 名（任意长度，含单字）时换成占位，其余文案按 redactBotIdentityText 处理 */
export function redactTaskActivityDetail(detail: string, hidden: readonly HiddenBotIdentity[]): string {
  const slot = detail.match(ASSIGN_ACTIVITY_RE)?.[1];
  if (slot && hidden.some((h) => identityNames(h).includes(slot.trim()))) return `将任务指派给 ${HIDDEN_ORCA_BOT_NAME}`;
  return redactBotIdentityText(detail, hidden);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 文本内出现的无权 Bot 名称替换为通用占位，id / 虚拟用户 id 直接抹除。
 * 名称不限长度；单字名称（如「岚」）只在独立成词时替换（前后不是文字 / 数字），避免把「山岚」这类普通词改坏。
 */
export function redactBotIdentityText(text: string, hidden: readonly HiddenBotIdentity[]): string {
  let out = text;
  for (const h of [...hidden].sort((a, b) => b.name.length - a.name.length)) {
    out = out.split(h.botId).join("");
    if (h.virtualUserId) out = out.split(h.virtualUserId).join("");
    // 先替换整体显示名（「Orca · 岚」→「Orca Bot」），再替换 Bot 原名
    for (const name of identityNames(h)) {
      if ([...name].length >= 2) out = out.split(name).join(HIDDEN_ORCA_BOT_NAME);
      else out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, "gu"), HIDDEN_ORCA_BOT_NAME);
    }
  }
  return out;
}

/** 对整份 DTO 的所有字符串做 redactBotIdentityText（纵深防御：事件标题 / 正文 / payload 里夹带的 Bot 身份） */
export function redactBotIdentityDeep<T>(value: T, hidden: readonly HiddenBotIdentity[]): T {
  if (!hidden.length) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactBotIdentityText(v, hidden);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/**
 * 任务行的负责人投影脱敏：负责人是无权查看的 Orca Bot 时，名称换成通用占位、id 换成统一占位 id。
 * 供只读取 `assignee.name`（卡片 / 选择器 / AI 工具结果）的出口复用。
 */
export async function maskHiddenTaskAssignees<T extends { assigneeId: string | null; assignee: { name: string; id?: string } | null }>(
  client: DbClient,
  viewer: { id: string },
  rows: T[],
): Promise<T[]> {
  const hidden = await loadHiddenOrcaVirtualUsers(client, viewer, rows.map((r) => r.assigneeId));
  if (!hidden.size) return rows;
  return rows.map((r) =>
    r.assigneeId && r.assignee && hidden.has(r.assigneeId)
      ? { ...r, assigneeId: HIDDEN_ORCA_ASSIGNEE_ID, assignee: { ...r.assignee, name: HIDDEN_ORCA_BOT_NAME, ...(r.assignee.id !== undefined ? { id: HIDDEN_ORCA_ASSIGNEE_ID } : {}) } }
      : r,
  );
}
