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

export type HiddenBotIdentity = { botId: string; name: string; virtualUserId: string | null };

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
    select: { id: true, name: true, virtualUser: { select: { userId: true } } },
  });
  return rows.map((b) => ({ botId: b.id, name: b.name, virtualUserId: b.virtualUser?.userId ?? null }));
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

/**
 * 任务历史里可能出现的全部无权 Bot：动态 / 评论只存名字（「将任务指派给 X」），
 * 任务改派、Bot 从项目卸载后既查不到当前负责人也查不到项目挂载，因此不能只看当前状态。
 * 收集范围 = 传入的 Bot id / 虚拟用户 id ∪ 该任务及子任务历史 run（主责 / 会诊 / 事件）涉及的 Bot
 * ∪ 名称出现在给定文案里的任意无权 Bot（含已改派、已卸载的）。
 */
export async function loadHiddenBotsForTaskHistory(
  client: DbClient,
  viewer: { id: string },
  input: { taskIds: readonly string[]; userIds?: readonly (string | null | undefined)[]; botIds?: readonly (string | null | undefined)[]; texts: readonly (string | null | undefined)[] },
): Promise<HiddenBotIdentity[]> {
  const taskIds = [...new Set(input.taskIds.filter(Boolean))];
  const runs = taskIds.length
    ? await client.taskOrcaRun.findMany({
        where: { taskId: { in: taskIds } },
        select: { assignedBotId: true, events: { select: { actorBotId: true } } },
      })
    : [];
  const runBotIds = runs.flatMap((r) => [r.assignedBotId, ...r.events.map((e) => e.actorBotId)]);
  const direct = await loadHiddenBotIdentities(client, viewer, { botIds: [...(input.botIds ?? []), ...runBotIds], userIds: input.userIds });
  const texts = input.texts.filter((x): x is string => !!x);
  if (!texts.length) return direct;
  const seen = new Set(direct.map((h) => h.botId));
  const others = await client.orcaBot.findMany({
    where: { AND: [{ NOT: accessibleBotWhere(viewer.id) }, ...(seen.size ? [{ id: { notIn: [...seen] } }] : [])] },
    select: { id: true, name: true, virtualUser: { select: { userId: true } } },
  });
  const named = others
    .filter((b) => b.name.trim().length >= 2 && b.name !== HIDDEN_ORCA_BOT_NAME && texts.some((t) => t.includes(b.name)))
    .map((b) => ({ botId: b.id, name: b.name, virtualUserId: b.virtualUser?.userId ?? null }));
  return [...direct, ...named];
}

/** 文本内出现的无权 Bot 名称替换为通用占位，id / 虚拟用户 id 直接抹除 */
export function redactBotIdentityText(text: string, hidden: readonly HiddenBotIdentity[]): string {
  let out = text;
  for (const h of [...hidden].sort((a, b) => b.name.length - a.name.length)) {
    out = out.split(h.botId).join("");
    if (h.virtualUserId) out = out.split(h.virtualUserId).join("");
    if (h.name.trim().length >= 2 && h.name !== HIDDEN_ORCA_BOT_NAME) out = out.split(h.name).join(HIDDEN_ORCA_BOT_NAME);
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
