/** 主动推送白名单：两条渠道共用的校验参数、展示与保存。目标是否允许加入由各渠道自己判定 */
import "server-only";
import { z } from "zod";
import type { db as Db, DbClient } from "@/lib/db";
import { directKeyOf, ensureBotInGroup, type PushStore, type PushTargetRow } from "./push";
import {
  PUSH_DEFAULT_RATE_PER_HOUR,
  PUSH_DEFAULT_RATE_PER_MINUTE,
  PUSH_MAX_RATE_PER_HOUR,
  PUSH_MAX_RATE_PER_MINUTE,
  PUSH_MAX_TARGETS,
  pushTargetKey,
  type PushGroupOption,
  type PushTargetKind,
  type PushTargetRef,
  type PushTargetView,
} from "./push-shared";

const targetInput = z.object({ kind: z.enum(["dm", "group"]), refId: z.string().trim().min(1).max(64) });

/** 保存设置的公共参数；targetNoun 用在「最多 N 个…」里 */
export function pushSettingsSchema(targetNoun: string) {
  return z.object({
    enabled: z.boolean(),
    ratePerMinute: z.number().int().min(1).max(PUSH_MAX_RATE_PER_MINUTE).default(PUSH_DEFAULT_RATE_PER_MINUTE),
    ratePerHour: z.number().int().min(1).max(PUSH_MAX_RATE_PER_HOUR).default(PUSH_DEFAULT_RATE_PER_HOUR),
    targets: z.array(targetInput).max(PUSH_MAX_TARGETS, `最多 ${PUSH_MAX_TARGETS} 个${targetNoun}`).default([]),
    defaultTarget: targetInput.nullable().default(null),
  });
}

// 数据库里的 kind 是 DM | GROUP，对外是 dm | group
const KIND_DB: Record<PushTargetKind, "DM" | "GROUP"> = { dm: "DM", group: "GROUP" };

export const refOfRow = (row: Pick<PushTargetRow, "kind" | "refId">): PushTargetRef => ({ kind: row.kind === "GROUP" ? "group" : "dm", refId: row.refId });

export function uniqueTargets(targets: readonly PushTargetRef[]): PushTargetRef[] {
  return [...new Map(targets.map((t) => [pushTargetKey(t), t])).values()];
}

/** 用 targets 替换白名单：移除多余的、补上新的。默认目标不在名单里时取第一个；已有目标的授权人不变 */
export async function replaceTargets(tx: DbClient, store: PushStore, targets: readonly PushTargetRef[], defaultTarget: PushTargetRef | null, actorId: string): Promise<void> {
  const keys = new Set(targets.map(pushTargetKey));
  const stale = (await store.listTargets(tx)).filter((row) => !keys.has(pushTargetKey(refOfRow(row))));
  if (stale.length) await store.removeTargets(tx, stale.map((row) => row.id));
  const wanted = defaultTarget && pushTargetKey(defaultTarget);
  const defaultKey = wanted && keys.has(wanted) ? wanted : targets[0] && pushTargetKey(targets[0]);
  for (const t of targets) await store.saveTarget(tx, { kind: KIND_DB[t.kind], refId: t.refId, isDefault: pushTargetKey(t) === defaultKey, createdById: actorId });
}

/** 保存后把机器人拉进白名单里的群；拉不进去的群给出提示，不影响保存 */
export async function joinTargetGroups(client: typeof Db, store: PushStore, botUserId: string, actorId: string): Promise<{ joinedGroups: string[]; warnings: string[] }> {
  const joinedGroups: string[] = [];
  const warnings: string[] = [];
  for (const row of await store.listTargets(client)) {
    if (row.kind !== "GROUP") continue;
    try {
      const joined = await client.$transaction((tx) => ensureBotInGroup(tx, store, row.refId, botUserId, [actorId, row.createdById]));
      if (joined) joinedGroups.push((await client.conversation.findUnique({ where: { id: row.refId }, select: { name: true } }))?.name ?? "群聊");
    } catch (e) {
      warnings.push(e instanceof Error ? e.message : String(e));
    }
  }
  return { joinedGroups, warnings };
}

/** 可选的群：userId 所在的群，最近活跃的在前 */
export async function groupOptionsFor(client: DbClient, userId: string): Promise<PushGroupOption[]> {
  const groups = await client.conversation.findMany({
    where: { type: "GROUP", members: { some: { userId } } },
    orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    take: 200,
    select: { id: true, name: true, _count: { select: { members: true } } },
  });
  return groups.map((g) => ({ id: g.id, name: g.name || "未命名群聊", memberCount: g._count.members }));
}

type DescribeOptions = {
  store: PushStore;
  /** 发言的机器人；Hermes 还没选发言助手时为 null */
  botUserId: string | null;
  viewerId: string | null;
  /** 渠道自己的不可投递原因；用户已停用、群已解散等公共原因已经先判过 */
  problemOf?: (row: PushTargetRow) => string | null;
};

export async function describePushTargets(client: DbClient, rows: readonly PushTargetRow[], { store, botUserId, viewerId, problemOf }: DescribeOptions): Promise<PushTargetView[]> {
  const dmIds = rows.filter((r) => r.kind !== "GROUP").map((r) => r.refId);
  const groupIds = rows.filter((r) => r.kind === "GROUP").map((r) => r.refId);
  const [users, groups, directs, botGroups] = await Promise.all([
    dmIds.length ? client.user.findMany({ where: { id: { in: dmIds } }, select: { id: true, name: true, active: true, isBot: true } }) : [],
    groupIds.length ? client.conversation.findMany({ where: { id: { in: groupIds } }, select: { id: true, type: true, name: true } }) : [],
    botUserId && dmIds.length
      ? client.conversation.findMany({
          where: { directKey: { in: dmIds.map((id) => directKeyOf(id, botUserId)) } },
          select: { id: true, directKey: true, members: { select: { userId: true, hidden: true } } },
        })
      : [],
    botUserId && groupIds.length ? client.conversationMember.findMany({ where: { conversationId: { in: groupIds }, userId: botUserId }, select: { conversationId: true } }) : [],
  ]);
  const joined = new Set(botGroups.map((m) => m.conversationId));
  return rows.map((row): PushTargetView => {
    const base = { targetId: row.id, refId: row.refId, isDefault: row.isDefault };
    if (row.kind === "GROUP") {
      const group = groups.find((g) => g.id === row.refId && g.type === "GROUP");
      const name = group ? group.name || "未命名群聊" : "已解散的群聊";
      return {
        ...base,
        kind: "group",
        label: `群聊：${name}`,
        name,
        isSelf: false,
        conversationId: group?.id ?? null,
        problem: group ? (problemOf?.(row) ?? null) : "群聊不存在或已解散",
        note: group && botUserId && !joined.has(row.refId) ? `助手尚未入群，${store.verb}时自动加入` : null,
      };
    }
    const user = users.find((u) => u.id === row.refId);
    const direct = botUserId ? directs.find((c) => c.directKey === directKeyOf(row.refId, botUserId)) : undefined;
    const hidden = !!direct?.members.find((m) => m.userId === row.refId)?.hidden;
    const name = user?.name ?? "已删除的用户";
    return {
      ...base,
      kind: "dm",
      label: `私聊：${name}`,
      name,
      isSelf: viewerId === row.refId,
      conversationId: direct?.id ?? null,
      problem: !user || user.isBot ? "用户不存在" : !user.active ? "该用户已停用或离职" : (problemOf?.(row) ?? null),
      note: !botUserId ? null : !direct ? `首次${store.verb}时自动创建私聊` : hidden ? `私聊已被隐藏，${store.verb}时自动恢复` : null,
    };
  });
}
