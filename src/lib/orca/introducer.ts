/**
 * v5 #6 引入人投影（不依赖 next/*）：对既不是所有者也不是被授权人的查看者，项目里私有 Bot 出现的位置（任务负责人、协作人、评论作者、
 * 活动记录、任务列表）一律显示成把它拉进项目的人（引入人）并带「由 AI 协助」标记；Bot 本身的 id 与名称不出现。
 * 引入人 = 该项目挂载行的 ProjectOrcaBot.createdById；挂载已不在时退回该 Bot 最近一次被加入项目的操作人（成员审计），再退回 Bot 所有者。
 */
import type { DbClient } from "@/lib/db";
import { loadHiddenOrcaVirtualUsers } from "./bot-identity";

export type IntroducerProjection = { id: string; name: string; avatarColor: string; aiAssisted: true };

/** 「由 AI 协助」标记的文字形态（活动记录、纯文本出口） */
export const AI_ASSISTED_LABEL = "由 AI 协助";

export function introducerDisplayName(p: Pick<IntroducerProjection, "name">): string {
  return `${p.name}（${AI_ASSISTED_LABEL}）`;
}

/** Bot id → 该项目里的引入人（查不到任何来源的 Bot 不在结果里） */
export async function loadBotIntroducers(client: DbClient, botIds: readonly string[], projectId: string | null): Promise<Map<string, IntroducerProjection>> {
  const ids = [...new Set(botIds.filter(Boolean))];
  const userByBot = new Map<string, string>();
  if (!ids.length) return new Map();
  if (projectId) {
    const mounts = await client.projectOrcaBot.findMany({ where: { projectId, botId: { in: ids } }, select: { botId: true, createdById: true } });
    for (const m of mounts) if (m.createdById) userByBot.set(m.botId, m.createdById);
  }
  const missing = ids.filter((id) => !userByBot.has(id));
  if (missing.length) {
    const added = await client.auditLog.findMany({
      where: { entityType: "orca_project_bot_member", action: "member_bot_added", entityId: { in: missing }, userId: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { entityId: true, userId: true },
    });
    for (const a of added) if (!userByBot.has(a.entityId)) userByBot.set(a.entityId, a.userId!);
  }
  const stillMissing = ids.filter((id) => !userByBot.has(id));
  if (stillMissing.length) {
    const bots = await client.orcaBot.findMany({ where: { id: { in: stillMissing } }, select: { id: true, ownerUserId: true, host: { select: { node: { select: { createdById: true } } } } } });
    for (const b of bots) {
      const owner = b.ownerUserId ?? b.host?.node?.createdById ?? null;
      if (owner) userByBot.set(b.id, owner);
    }
  }
  const users = await client.user.findMany({ where: { id: { in: [...new Set(userByBot.values())] } }, select: { id: true, name: true, avatarColor: true } });
  const byId = new Map(users.map((u) => [u.id, u]));
  const out = new Map<string, IntroducerProjection>();
  for (const [botId, userId] of userByBot) {
    const u = byId.get(userId);
    if (u) out.set(botId, { id: u.id, name: u.name, avatarColor: u.avatarColor, aiAssisted: true });
  }
  return out;
}

/** 虚拟用户 id → 引入人投影：只含查看者无权查看（无 view 能力，或已删除）的 Bot 虚拟用户 */
export async function loadHiddenOrcaUserProjections(
  client: DbClient,
  viewer: { id: string },
  userIds: readonly (string | null | undefined)[],
  projectId: string | null,
): Promise<Map<string, IntroducerProjection>> {
  const hidden = await loadHiddenOrcaVirtualUsers(client, viewer, userIds);
  if (!hidden.size) return new Map();
  const introducers = await loadBotIntroducers(client, [...hidden.values()].map((h) => h.botId), projectId);
  const out = new Map<string, IntroducerProjection>();
  for (const [virtualUserId, h] of hidden) {
    const p = introducers.get(h.botId);
    if (p) out.set(virtualUserId, p);
  }
  return out;
}

/**
 * 任务行的负责人投影（卡片 / 选择器 / AI 工具结果等只读 `assignee.name` 的出口）：负责人是查看者无权查看的 Orca Bot 时，
 * 换成该任务所属项目里的引入人（id 与名称），并带 aiAssisted 标记；查不到引入人时负责人显示为空。
 */
export async function maskHiddenTaskAssignees<T extends { assigneeId: string | null; assignee: { name: string; id?: string } | null; projectId?: string | null }>(
  client: DbClient,
  viewer: { id: string },
  rows: T[],
): Promise<T[]> {
  const hidden = await loadHiddenOrcaVirtualUsers(client, viewer, rows.map((r) => r.assigneeId));
  if (!hidden.size) return rows;
  const byProject = new Map<string | null, Map<string, IntroducerProjection>>();
  for (const projectId of new Set(rows.map((r) => r.projectId ?? null))) {
    byProject.set(projectId, await loadBotIntroducers(client, [...hidden.values()].map((h) => h.botId), projectId));
  }
  return rows.map((r) => {
    if (!r.assigneeId || !hidden.has(r.assigneeId)) return r;
    const intro = byProject.get(r.projectId ?? null)?.get(hidden.get(r.assigneeId)!.botId);
    if (!intro) return { ...r, assigneeId: null, assignee: null };
    return { ...r, assigneeId: intro.id, assignee: r.assignee ? { ...r.assignee, name: intro.name, ...(r.assignee.id !== undefined ? { id: intro.id } : {}), aiAssisted: true } : null };
  });
}
