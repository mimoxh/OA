/**
 * 私有 Orca Bot 身份脱敏（v5 铁律：挂载/指派不等于授权）。
 *
 * 任务负责人、研发运行、共享会话等业务对象对项目成员可见，但其背后的 Bot 仅对
 * 所有者与被授权人可见。本模块给各序列化出口提供统一的「无权 Bot 身份」集合与脱敏函数：
 * 无权查看者拿不到 Bot id、名称与虚拟用户 id，只看到通用占位。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { accessibleBotWhere, isBotOwner } from "./ownership";

/** 无权查看的 Orca 虚拟负责人对外统一显示名 */
export const HIDDEN_ORCA_BOT_NAME = "Orca Bot";
/** 无权查看的 Orca 虚拟负责人对外统一占位 id；写入口收到它视为「负责人未改动」 */
export const HIDDEN_ORCA_ASSIGNEE_ID = "orca-bot-hidden";

/**
 * userName：Bot 虚拟用户在 User 表里的显示名（如「Orca · 岚」），任务动态 / 通知里出现的是它而不是 Bot 原名；
 * aliases：负责人变更留痕里记下的历史名称（Bot 事后更名，旧动态里仍是旧名）
 */
export type HiddenBotIdentity = { botId: string; name: string; virtualUserId: string | null; userName?: string | null; aliases?: readonly string[] };

const BOT_IDENTITY_SELECT = { id: true, name: true, virtualUser: { select: { userId: true, user: { select: { name: true } } } } } as const;
const toHiddenIdentity = (b: { id: string; name: string; virtualUser: { userId: string; user: { name: string } } | null }): HiddenBotIdentity => ({
  botId: b.id,
  name: b.name,
  virtualUserId: b.virtualUser?.userId ?? null,
  userName: b.virtualUser?.user.name ?? null,
});

const ORCA_USER_PREFIX = /^Orca\s*·\s*/i;
/** 名称比对一律不分大小写（「AsterSecret」与「ASTERSECRET」是同一个名字） */
const norm = (s: string) => s.trim().toLowerCase();

/** 该 Bot 可能以整体形式出现的全部名称：Bot 原名、虚拟用户显示名、「Orca · <名>」，以及留痕记下的历史名称 */
function identityNames(h: HiddenBotIdentity): string[] {
  const out = new Set<string>();
  for (const raw of [h.userName, h.name, ...(h.aliases ?? [])]) {
    const full = raw?.trim();
    if (!full) continue;
    const bare = full.replace(ORCA_USER_PREFIX, "").trim();
    out.add(full);
    if (bare) out.add(bare).add(`Orca · ${bare}`);
  }
  out.delete(HIDDEN_ORCA_BOT_NAME);
  return [...out];
}

/**
 * Bot 更名的内部结构化留痕（AuditLog.entityType）：entityId 为 Bot id，detail 为 JSON `{ fromName, toName }`。
 * Bridge 同步发现名称变化时写入；只供脱敏读取历史名称，不在设置审计页展示
 */
export const ORCA_BOT_RENAME_AUDIT = "orca_bot_rename";

export function botRenameAuditDetail(fromName: string, toName: string): string {
  return JSON.stringify({ fromName, toName });
}

/** Bot id → 更名留痕里出现过的全部名称（任意次更名的新旧名） */
export async function loadBotNameHistory(client: DbClient, botIds: readonly (string | null | undefined)[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(botIds.filter((x): x is string => !!x))];
  const out = new Map<string, string[]>();
  if (!ids.length) return out;
  const logs = await client.auditLog.findMany({ where: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: { in: ids } }, select: { entityId: true, detail: true } });
  for (const l of logs) {
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(l.detail ?? "") as Record<string, unknown>;
    } catch {
      continue;
    }
    const names = out.get(l.entityId) ?? out.set(l.entityId, []).get(l.entityId)!;
    for (const n of [v.fromName, v.toName]) if (typeof n === "string" && n.trim() && !names.includes(n)) names.push(n);
  }
  return out;
}

/** Orca 受控虚拟用户的邮箱（内嵌 Bot id）：Bot 行删除后仍可据此溯源到原 Bot */
const VIRTUAL_EMAIL_PREFIX = "orca-bot-";
const VIRTUAL_EMAIL_SUFFIX = "@orca.bot.invalid";
export function orcaBotVirtualEmail(botId: string): string {
  return `${VIRTUAL_EMAIL_PREFIX}${botId}${VIRTUAL_EMAIL_SUFFIX}`;
}
export function orcaBotIdFromVirtualEmail(email: string | null | undefined): string | null {
  if (!email || !email.startsWith(VIRTUAL_EMAIL_PREFIX) || !email.endsWith(VIRTUAL_EMAIL_SUFFIX)) return null;
  const id = email.slice(VIRTUAL_EMAIL_PREFIX.length, email.length - VIRTUAL_EMAIL_SUFFIX.length);
  return id || null;
}

/**
 * Bot 专属审计行：entityId 即真实写路径写下的 Bot id（Bot 删除后这些行仍在，是已删除 Bot 的结构化身份来源）。
 * 越权拦截（denied）行的 entityId 来自请求参数、可能是任意串，不作为身份来源；同时只认形如持久 id 的串，绝不把短词当成 id 去抹除。
 */
const BOT_EXCLUSIVE_AUDIT_WHERE: Prisma.AuditLogWhereInput = {
  AND: [
    { OR: [{ entityType: { in: ["orca_bot", "orca_project_bot_member", ORCA_BOT_RENAME_AUDIT] } }, { entityType: "orca_command", action: "bot_start_topic" }] },
    { NOT: { action: "denied" } },
  ],
};
const PERSISTED_BOT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** Bot 专属审计行文案里 Bot 自己的名称槽位（`Bot「<名>」`） */
const OWN_BOT_QUOTE_RE = /Bot「([^」]+)」/g;

/**
 * 已删除 Orca Bot 的结构化可追溯身份：OrcaBot 行已不存在，但它的受控虚拟用户（邮箱内嵌 Bot id）、更名留痕与 Bot 专属审计行仍在。
 * Bot 删除后没有任何查看者还能被证明有权访问它，这些身份对所有人一律按无权 Bot 处理（fail-closed）：
 * 裸 Bot id / 虚拟用户 id 照常抹除，虚拟用户显示名、更名前后的名称与专属审计行里的名称照常作为该 Bot 的名称参与脱敏。
 * 传 refs 时只解析其中的 Bot id / 虚拟用户 id；不传时返回全库已删除 Bot（审计列表的裸 id 抹除与通用文本通道的名称脱敏）。
 */
export async function loadDeletedBotIdentities(
  client: DbClient,
  refs?: { botIds?: readonly (string | null | undefined)[]; userIds?: readonly (string | null | undefined)[] },
): Promise<HiddenBotIdentity[]> {
  const botIdRefs = [...new Set((refs?.botIds ?? []).filter((x): x is string => !!x))];
  const userIdRefs = [...new Set((refs?.userIds ?? []).filter((x): x is string => !!x))];
  if (refs && !botIdRefs.length && !userIdRefs.length) return [];
  const virtualEmail = { startsWith: VIRTUAL_EMAIL_PREFIX, endsWith: VIRTUAL_EMAIL_SUFFIX };
  const users = await client.user.findMany({
    where: refs
      ? {
          email: virtualEmail,
          OR: [...(userIdRefs.length ? [{ id: { in: userIdRefs } }] : []), ...(botIdRefs.length ? [{ email: { in: botIdRefs.map(orcaBotVirtualEmail) } }] : [])],
        }
      : { email: virtualEmail },
    select: { id: true, name: true, email: true },
  });
  const userByBot = new Map<string, { id: string; name: string }>();
  for (const u of users) {
    const botId = orcaBotIdFromVirtualEmail(u.email);
    if (botId) userByBot.set(botId, u);
  }
  const auditBotIds = refs
    ? []
    : (await client.auditLog.findMany({ where: BOT_EXCLUSIVE_AUDIT_WHERE, select: { entityId: true }, distinct: ["entityId"] })).map((r) => r.entityId).filter((id) => PERSISTED_BOT_ID_RE.test(id));
  const candidateIds = [...new Set([...botIdRefs, ...userByBot.keys(), ...auditBotIds])];
  if (!candidateIds.length) return [];
  const existing = new Set((await client.orcaBot.findMany({ where: { id: { in: candidateIds } }, select: { id: true } })).map((b) => b.id));
  const deletedIds = candidateIds.filter((id) => !existing.has(id));
  if (!deletedIds.length) return [];
  const aliasesById = new Map<string, string[]>();
  const [history, ownRows] = await Promise.all([
    loadBotNameHistory(client, deletedIds),
    client.auditLog.findMany({ where: { entityType: { in: ["orca_bot", "orca_project_bot_member"] }, entityId: { in: deletedIds }, NOT: { action: "denied" } }, select: { entityId: true, detail: true } }),
  ]);
  for (const [id, names] of history) aliasesById.set(id, [...names]);
  for (const row of ownRows) {
    const list = aliasesById.get(row.entityId) ?? aliasesById.set(row.entityId, []).get(row.entityId)!;
    for (const m of (row.detail ?? "").matchAll(OWN_BOT_QUOTE_RE)) {
      const name = m[1].trim();
      if (name && name !== HIDDEN_ORCA_BOT_NAME && !list.includes(name)) list.push(name);
    }
  }
  return deletedIds.map((botId) => {
    const user = userByBot.get(botId) ?? null;
    const aliases = aliasesById.get(botId) ?? [];
    const bare = user?.name.replace(ORCA_USER_PREFIX, "").trim() || aliases[0] || "";
    return { botId, name: bare, virtualUserId: user?.id ?? null, userName: user?.name ?? null, ...(aliases.length ? { aliases } : {}) };
  });
}

/**
 * 给定 Bot id / 虚拟用户 id 中，当前查看者既非所有者也未获授权的那部分（aliases 带上更名留痕里的历史名称）。
 * 已删除的 Bot（只剩虚拟用户 / 专属审计等结构化身份）同样计入：删除后任何人都无法被证明有权访问它。
 */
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
  const history = await loadBotNameHistory(client, rows.map((r) => r.id));
  const hidden: HiddenBotIdentity[] = rows.map((r) => ({ ...toHiddenIdentity(r), ...(history.has(r.id) ? { aliases: history.get(r.id)! } : {}) }));
  const seen = new Set(hidden.map((h) => h.botId));
  for (const d of await loadDeletedBotIdentities(client, { botIds, userIds })) if (!seen.has(d.botId)) hidden.push(d);
  return hidden;
}

/**
 * 一批查看者 × 一批 Bot：每个查看者无权查看（既非所有者也未获授权）的那部分 Bot 身份，含更名留痕里的历史名称。
 * 供实时广播按接收人分桶脱敏；判定与 accessibleBotWhere 一致，不看 admin / orca:admin 权限
 */
export async function loadHiddenBotIdentitiesForViewers(
  client: DbClient,
  viewerIds: readonly string[],
  botIds: readonly (string | null | undefined)[],
): Promise<Map<string, HiddenBotIdentity[]>> {
  const ids = [...new Set(botIds.filter((x): x is string => !!x))];
  const out = new Map<string, HiddenBotIdentity[]>(viewerIds.map((id) => [id, []]));
  if (!ids.length || !viewerIds.length) return out;
  const rows = await client.orcaBot.findMany({
    where: { id: { in: ids } },
    select: {
      ...BOT_IDENTITY_SELECT,
      ownerUserId: true,
      host: { select: { node: { select: { createdById: true } } } },
      grants: { where: { granteeUserId: { in: [...viewerIds] } }, select: { granteeUserId: true } },
    },
  });
  const history = await loadBotNameHistory(client, rows.map((r) => r.id));
  for (const r of rows) {
    const identity: HiddenBotIdentity = { ...toHiddenIdentity(r), ...(history.has(r.id) ? { aliases: history.get(r.id)! } : {}) };
    const granted = new Set(r.grants.map((g) => g.granteeUserId));
    for (const viewerId of viewerIds) if (!isBotOwner(r, { id: viewerId }) && !granted.has(viewerId)) out.get(viewerId)!.push(identity);
  }
  return out;
}

/** Bot id → 无权 Bot 身份（含更名留痕里的历史名称）。各出口按会话 / 运行所属 Bot 脱敏时统一走这里，不要自己内联拼名称集合 */
export async function loadHiddenBotsById(client: DbClient, viewer: { id: string }, botIds: readonly (string | null | undefined)[]): Promise<Map<string, HiddenBotIdentity>> {
  return new Map((await loadHiddenBotIdentities(client, viewer, { botIds })).map((h) => [h.botId, h]));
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
 * 负责人变更的结构化留痕（AuditLog.entityType）：detail 为 JSON `{ from, to, fromName, toName }`
 * （用户 id + 当时的显示名，Bot 事后更名也能溯源旧名），不进任务动态列表
 */
export const TASK_ASSIGNEE_AUDIT = "task_assignee";
/** 只供脱敏内部使用、不在审计列表展示的 AuditLog 类型 */
export const INTERNAL_AUDIT_ENTITY_TYPES: readonly string[] = [TASK_ASSIGNEE_AUDIT, ORCA_BOT_RENAME_AUDIT];

/** 私有 Bot 成员挂载增删动作：现行行的 entityId 是 Bot id；升级前的旧格式行（entityType orca_project_bot）entityId 是项目 id，无法证明查看者对该 Bot 有权 */
export const ORCA_BOT_MEMBER_AUDIT_ACTIONS: readonly string[] = ["member_bot_added", "member_bot_removed"];
/** orca_project_bot 下不指向单个私有 Bot 的动作（项目级 Bot 团队配置与越权拦截）；toggle_project_im 另须挂载属于查看者有权的 Bot，其余动作一律默认拒绝 */
const ORCA_PROJECT_BOT_SHARED_ACTIONS: readonly string[] = ["update_bots", "denied"];

/**
 * 设置 › 操作审计的查看者可见范围：内部留痕排除 + Bot 独占审计默认拒绝（已删除 Bot 也不可见）。
 * 私有 Bot 专属动作必须带可验证的授权 Bot 引用：entityId 不是查看者有权 Bot（或其挂载）的行——含 entityId 指向项目的旧格式
 * member_bot_added / member_bot_removed 行与 orca_project_bot 下的未知动作——对任何人（含超管）不展示、不计总数、不进分面。
 */
export async function loadAuditVisibilityWhere(client: DbClient, viewer: { id: string }): Promise<Prisma.AuditLogWhereInput> {
  const bots = await client.orcaBot.findMany({ where: accessibleBotWhere(viewer.id), select: { id: true } });
  const allowedBotIds = bots.map((b) => b.id);
  const mounts = allowedBotIds.length
    ? await client.projectOrcaBot.findMany({ where: { botId: { in: allowedBotIds } }, select: { id: true } })
    : [];
  const allowedMountIds = mounts.map((m) => m.id);
  return {
    AND: [
      { NOT: { entityType: { in: [...INTERNAL_AUDIT_ENTITY_TYPES] } } },
      { NOT: { AND: [{ entityType: { in: ["orca_bot", "orca_project_bot_member"] } }, { entityId: { notIn: allowedBotIds } }] } },
      { NOT: { AND: [{ action: { in: [...ORCA_BOT_MEMBER_AUDIT_ACTIONS] } }, { entityId: { notIn: allowedBotIds } }] } },
      { NOT: { AND: [{ entityType: "orca_command" }, { action: "bot_start_topic" }, { entityId: { notIn: allowedBotIds } }] } },
      {
        NOT: {
          AND: [
            { entityType: "orca_project_bot" },
            { NOT: { OR: [{ action: { in: [...ORCA_PROJECT_BOT_SHARED_ACTIONS] } }, { AND: [{ action: "toggle_project_im" }, { entityId: { in: allowedMountIds } }] }] } },
          ],
        },
      },
    ],
  };
}

/**
 * 任务动态里带人名的结构化文案：奇数捕获组是固定文字，偶数捕获组是人名槽位。
 * 现行写入只有「将任务指派给 <名>」，其余是历史 / 外部写入过的同类格式。
 */
const ACTIVITY_SLOT_PATTERNS = [
  /^(将任务指派给 )([\s\S]+)$/,
  /^(负责人由 )(.+?)( (?:改为|变更为) )(.+)$/,
  /^((?:添加|移除)了协作者 )(.+)$/,
] as const;
const matchActivity = (detail: string | null | undefined) => {
  for (const re of ACTIVITY_SLOT_PATTERNS) {
    const m = detail?.match(re);
    if (m) return m.slice(1);
  }
  return null;
};
/** 动态文案里的全部人名槽位（去空白） */
const activitySlots = (detail: string | null | undefined): string[] => (matchActivity(detail) ?? []).filter((_, i) => i % 2 === 1).map((x) => x.trim()).filter(Boolean);
/** 逐个槽位判断，命中的换成通用占位，其余文字原样拼回 */
const replaceActivitySlots = (detail: string, hide: (slot: string) => boolean): string => {
  const parts = matchActivity(detail);
  return parts ? parts.map((part, i) => (i % 2 === 1 && hide(part.trim()) ? HIDDEN_ORCA_BOT_NAME : part)).join("") : detail;
};

export function taskAssigneeAuditDetail(from: { id: string; name: string } | null, to: { id: string; name: string } | null): string {
  return JSON.stringify({ from: from?.id ?? null, to: to?.id ?? null, fromName: from?.name ?? null, toName: to?.name ?? null });
}

type AssigneeAudit = { from: string | null; to: string | null; fromName: string | null; toName: string | null };
function parseAssigneeAudit(detail: string | null): AssigneeAudit {
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  try {
    const v = JSON.parse(detail ?? "") as Record<string, unknown>;
    return { from: str(v.from), to: str(v.to), fromName: str(v.fromName), toName: str(v.toName) };
  } catch {
    return { from: null, to: null, fromName: null, toName: null };
  }
}

/** 无名留痕与指派动态的配对碰撞窗口：同任务、同操作人在这段时间内的指派动态无法靠时间区分，统一替换 */
const PAIR_COLLISION_MS = 1000;

export type TaskActivityRedaction = {
  /** 与这些任务实际关联过的无权 Bot（含留痕里的历史名称） */
  hidden: HiddenBotIdentity[];
  /**
   * 任务动态文案脱敏：只处理结构化指派槽位，其余文案（标题 / 状态等）原样返回。
   * row 用于升级前只存 `{ from, to }` 的留痕：taskId 定位到任务（该任务上只保留本任务登记过的真人 / 有权 Bot 的槽位），
   * id 是这条动态的 AuditLog id（与无名留痕配对上的那一条必定替换）。
   */
  redact: (detail: string, row?: { taskId?: string; id?: string }) => string;
};

/**
 * 任务动态（AuditLog entityType=task）的脱敏上下文。精确关联，绝不拿全库 Bot 名去扫自由文本：
 * - 传入的用户 id（当前负责人 / 子任务负责人 / 评论作者 / 动态操作人）对应的 Bot；
 * - 负责人变更留痕（TASK_ASSIGNEE_AUDIT）里出现过的历史负责人及当时名称，改派、卸载、更名后仍在；
 * - 任务及子任务研发运行的负责 Bot 与事件（含会诊）里的 Bot；
 * - 每一条带人名槽位的动态（「将任务指派给 <名>」等）逐条处理（不看时间窗口、不看是否被后续改派覆盖）：槽位整体等于上述任一名称，
 *   或等于某个无权 Bot 的当前名称 / 虚拟用户名即替换；「Orca · <名>」形态的槽位默认拒绝，只有对得上查看者有权的 Bot 才保留；
 * - 升级前的留痕只有 `{ from, to }`、没记名称：无权 Bot 事后更名，旧名已无处可查。这类任务上的槽位改为默认拒绝——
 *   只保留本任务登记过的真人（留痕里的 from / to、当前负责人、协作者，按用户 id 认定，不看全库重名）与查看者有权 Bot 的名称；
 *   且 `to` 指向无权 Bot 的那条留痕按操作人 + 时间配对到具体的「将任务指派给 <名>」动态：同任务、同操作人在碰撞窗口内
 *   （含同毫秒）的指派动态全部替换（分不清哪一条是 Bot，安全优先），窗口内没有时取时间最近的一条；
 *   配对上的动态必定替换，即便槽位恰好与本任务某位真人同名。
 * 名称比对不分大小写。
 */
export async function loadTaskActivityRedaction(
  client: DbClient,
  viewer: { id: string },
  input: { taskIds: readonly string[]; userIds?: readonly (string | null | undefined)[]; details?: readonly (string | null | undefined)[] },
): Promise<TaskActivityRedaction> {
  const taskIds = [...new Set(input.taskIds.filter(Boolean))];
  const [runs, assigneeLogs] = taskIds.length
    ? await Promise.all([
        client.taskOrcaRun.findMany({ where: { taskId: { in: taskIds } }, select: { assignedBotId: true, events: { select: { actorBotId: true } } } }),
        client.auditLog.findMany({ where: { entityType: TASK_ASSIGNEE_AUDIT, entityId: { in: taskIds } }, select: { id: true, detail: true, entityId: true, userId: true, createdAt: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
      ])
    : [[], []];
  const history = assigneeLogs.map((l) => ({ ...parseAssigneeAudit(l.detail), id: l.id, taskId: l.entityId, userId: l.userId, createdAt: l.createdAt }));
  const runBotIds = runs.flatMap((r) => [r.assignedBotId, ...r.events.map((e) => e.actorBotId)]);
  const historyUserIds = [...new Set(history.flatMap((h) => [h.from, h.to]).filter((x): x is string => !!x))];
  const [direct, existingHistoryUsers] = await Promise.all([
    loadHiddenBotIdentities(client, viewer, { botIds: runBotIds, userIds: [...(input.userIds ?? []), ...historyUserIds] }),
    historyUserIds.length
      ? client.user.findMany({ where: { id: { in: historyUserIds } }, select: { id: true } }).then((rows) => new Set(rows.map((u) => u.id)))
      : Promise.resolve(new Set<string>()),
  ]);

  // 留痕里的历史名称：属于无权 Bot（含已删除 Bot）的并入其别名；属于其他人（真人 / 有权 Bot）的记为「已知可见」。
  // 账号已不存在的留痕身份无法证明是真人：「Orca · <名>」形态的名称不当作已知可见，仍按默认拒绝
  const byUser = new Map(direct.filter((h) => h.virtualUserId).map((h) => [h.virtualUserId!, { ...h, aliases: [...(h.aliases ?? [])] }]));
  const knownVisible = new Set<string>();
  for (const h of history) {
    for (const [id, name] of [[h.from, h.fromName], [h.to, h.toName]] as const) {
      if (!id || !name) continue;
      const bot = byUser.get(id);
      if (bot) bot.aliases.push(name);
      else if (existingHistoryUsers.has(id) || !ORCA_USER_PREFIX.test(name.trim())) knownVisible.add(norm(name));
    }
  }
  const hidden: HiddenBotIdentity[] = direct.map((h) => (h.virtualUserId ? byUser.get(h.virtualUserId)! : h));
  const hiddenNames = new Set(hidden.flatMap(identityNames).map(norm));

  // 没有留痕的旧动态：槽位整体等于某个 Bot 的名称才算命中（按槽位精确查，不扫正文）
  const slots = [...new Set((input.details ?? []).flatMap(activitySlots).map(norm).filter((x) => !hiddenNames.has(x)))];
  const lookup = slots.filter((n) => !knownVisible.has(n) || ORCA_USER_PREFIX.test(n));
  if (lookup.length) {
    // 数据库的等值比较区分大小写、LIKE 只对 ASCII 不分大小写：先按每个名称最长的 LIKE 安全片段取候选（有名称没有安全片段时不按名称预筛），
    // 再在内存里按不分大小写的整体相等确认（「ÖRSTED」的槽位小写成「örsted」后照样找得回来）
    const bare = [...new Set(lookup.map((n) => n.replace(ORCA_USER_PREFIX, "").trim() || n))];
    const runs = [...new Set(bare.map((n) => longestLikeRun(n)))];
    // 更名留痕的 detail 是 JSON：按名称的 JSON 转义形态取片段
    const jsonRuns = [...new Set(bare.map((n) => longestLikeRun(JSON.stringify(n).slice(1, -1))))];
    // 已更名的 Bot：槽位里是旧名，按更名留痕找回
    const renameLogs = await client.auditLog.findMany({
      where: { entityType: ORCA_BOT_RENAME_AUDIT, ...(jsonRuns.every(Boolean) ? { OR: jsonRuns.map((r) => ({ detail: { contains: r } })) } : {}) },
      select: { entityId: true },
    });
    const renamedIds = [...new Set(renameLogs.map((l) => l.entityId))];
    const candidates = await client.orcaBot.findMany({
      where: runs.every(Boolean)
        ? {
            OR: [
              ...runs.flatMap((r) => [{ name: { contains: r } }, { virtualUser: { user: { name: { contains: r } } } }]),
              ...(renamedIds.length ? [{ id: { in: renamedIds } }] : []),
            ],
          }
        : {},
      select: { ...BOT_IDENTITY_SELECT, id: true },
    });
    const nameHistory = await loadBotNameHistory(client, candidates.map((b) => b.id));
    const withHistory = (b: (typeof candidates)[number]): HiddenBotIdentity => ({ ...toHiddenIdentity(b), aliases: nameHistory.get(b.id) ?? [] });
    const bots = candidates.filter((b) => identityNames(withHistory(b)).some((n) => lookup.includes(norm(n))));
    const accessible = bots.length
      ? new Set((await client.orcaBot.findMany({ where: { AND: [{ id: { in: bots.map((b) => b.id) } }, accessibleBotWhere(viewer.id)] }, select: { id: true } })).map((b) => b.id))
      : new Set<string>();
    const seen = new Set(hidden.map((h) => h.botId));
    for (const b of bots) {
      const identity = withHistory(b);
      if (accessible.has(b.id)) for (const n of identityNames(identity)) knownVisible.add(norm(n));
      else {
        if (!seen.has(b.id)) hidden.push(identity);
        for (const n of identityNames(identity)) hiddenNames.add(norm(n));
      }
    }
  }

  // 只存 `{ from, to }` 的旧留痕：指向无权 Bot 却没记当时名称的任务，槽位默认拒绝
  const namelessTasks = new Set(
    history.filter((h) => ([[h.from, h.fromName], [h.to, h.toName]] as const).some(([id, name]) => !!id && !name && byUser.has(id))).map((h) => h.taskId),
  );
  /** 任务 id → 本任务登记过的真人 / 有权 Bot 名称（小写）；只对 namelessTasks 生效 */
  const allowedByTask = new Map<string, Set<string>>();
  /** 与「to 为无权 Bot 的无名留痕」配对上的动态行 id：必定替换 */
  const forcedRowIds = new Set<string>();
  if (namelessTasks.size) {
    const strictIds = [...namelessTasks];
    const [tasks, slotRows] = await Promise.all([
      client.task.findMany({ where: { id: { in: strictIds } }, select: { id: true, assigneeId: true, collaborators: { select: { userId: true } } } }),
      client.auditLog.findMany({
        where: { entityType: "task", entityId: { in: strictIds }, detail: { startsWith: "将任务指派给 " } },
        select: { id: true, entityId: true, userId: true, createdAt: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    ]);
    const idsByTask = new Map<string, Set<string>>(strictIds.map((id) => [id, new Set<string>()]));
    for (const t of tasks) for (const id of [t.assigneeId, ...t.collaborators.map((c) => c.userId)]) if (id) idsByTask.get(t.id)!.add(id);
    for (const h of history) {
      const set = idsByTask.get(h.taskId);
      if (!set) continue;
      for (const [id, name] of [[h.from, h.fromName], [h.to, h.toName]] as const) {
        if (!id || byUser.has(id)) continue;
        set.add(id);
        if (name) (allowedByTask.get(h.taskId) ?? allowedByTask.set(h.taskId, new Set()).get(h.taskId)!).add(norm(name));
      }
    }
    const userIds = [...new Set([...idsByTask.values()].flatMap((x) => [...x]))].filter((id) => !byUser.has(id));
    const users = userIds.length ? await client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
    const nameById = new Map(users.map((u) => [u.id, norm(u.name)]));
    for (const [taskId, set] of idsByTask) {
      const allowed = allowedByTask.get(taskId) ?? allowedByTask.set(taskId, new Set()).get(taskId)!;
      for (const id of set) if (!byUser.has(id) && nameById.has(id)) allowed.add(nameById.get(id)!);
    }
    // 留痕与它对应的「将任务指派给 …」动态在同一次写入里先后落库（同一操作人，时间相差毫秒级）。
    // 同一操作人短时间内连续指派（含同毫秒）时，无法靠时间分辨哪一条动态指向隐藏 Bot：
    // 安全优先，碰撞窗口内同任务、同操作人的指派动态全部替换；窗口内一条都没有时退回时间最近的一条。
    const targets = history
      .filter((h) => !!h.to && !h.toName && byUser.has(h.to))
      .sort((x, y) => +x.createdAt - +y.createdAt || x.id.localeCompare(y.id));
    for (const h of targets) {
      const mine = slotRows.filter((r) => r.entityId === h.taskId && r.userId === h.userId);
      const near = mine.filter((r) => Math.abs(+r.createdAt - +h.createdAt) <= PAIR_COLLISION_MS);
      if (near.length) {
        for (const r of near) forcedRowIds.add(r.id);
        continue;
      }
      let best: (typeof slotRows)[number] | null = null;
      for (const r of mine) {
        if (forcedRowIds.has(r.id)) continue;
        if (!best || Math.abs(+r.createdAt - +h.createdAt) < Math.abs(+best.createdAt - +h.createdAt)) best = r;
      }
      if (best) forcedRowIds.add(best.id);
    }
  }
  // 详情页不传 taskId：传入的任务（本任务 + 子任务）里只要有一条这样的留痕就按默认拒绝处理
  const allowedAny = new Set([...allowedByTask.values()].flatMap((x) => [...x]));

  const redact = (detail: string, row?: { taskId?: string; id?: string }): string => {
    const strict = row?.taskId ? namelessTasks.has(row.taskId) : namelessTasks.size > 0;
    const allowed = row?.taskId ? allowedByTask.get(row.taskId) : allowedAny;
    const forced = !!row?.id && forcedRowIds.has(row.id);
    return replaceActivitySlots(detail, (raw) => {
      const slot = norm(raw);
      return forced || hiddenNames.has(slot) || (ORCA_USER_PREFIX.test(slot) && !knownVisible.has(slot)) || (strict && !knownVisible.has(slot) && !allowed?.has(slot));
    });
  };
  return { hidden, redact };
}

/** 任务动态文案脱敏（纯函数版）：结构化指派槽位整体等于无权 Bot 名（任意长度，含单字）时换成占位，其余文案原样返回 */
export function redactTaskActivityDetail(detail: string, hidden: readonly HiddenBotIdentity[]): string {
  const names = new Set(hidden.flatMap(identityNames).map(norm));
  return replaceActivitySlots(detail, (slot) => names.has(norm(slot)));
}

/** Orca 审计文案里带 Bot 名的结构化槽位 */
const AUDIT_BOT_QUOTE_RE = /(Bot|请求)「([^」]*)」/g;
const AUDIT_BOT_LIST_RE = /(专职 Bot 团队：|装配 Bot：)([^\n]*)$/;
/** 查看者无权的会话在审计文案里的标题占位（不依赖 Bot 当前名称：Bot 更名、会话被删后旧标题也不外露） */
export const HIDDEN_ORCA_SESSION_TITLE = "Orca 会话";
/** `orca_session` 审计文案模板：捕获组是标题两侧的固定文字，标题（及由标题派生的云文档名）整段换成占位 */
const SESSION_AUDIT_TEMPLATES: readonly [RegExp, string][] = [
  [/^(在 Orca 会话「)[\s\S]*(」发送跨端续聊指令)$/, `$1${HIDDEN_ORCA_SESSION_TITLE}$2`],
  [/^(将会话「)[\s\S]*(」共享至项目「[^」]*」（[^）]*）)$/, `$1${HIDDEN_ORCA_SESSION_TITLE}$2`],
  [/^(取消会话「)[\s\S]*(」的项目共享，恢复为仅管理员私有)$/, `$1${HIDDEN_ORCA_SESSION_TITLE}$2`],
  [/^(将 Orca 会话「)[\s\S]*(」转为项目「[^」]*」任务 \S+)$/, `$1${HIDDEN_ORCA_SESSION_TITLE}$2`],
  [/^(将会话「)[\s\S]*(」沉淀为云文档「)[\s\S]*(」（docId: [^）]*）)$/, `$1${HIDDEN_ORCA_SESSION_TITLE}$2${HIDDEN_ORCA_SESSION_TITLE}$3`],
];
/** 无权会话的审计文案：认得的模板只换标题槽位；不认得的把所有「…」槽位都换掉（宁可多遮） */
function redactSessionAuditDetail(detail: string): string {
  for (const [re, to] of SESSION_AUDIT_TEMPLATES) if (re.test(detail)) return detail.replace(re, to);
  return detail.replace(/「[^」]*」/g, `「${HIDDEN_ORCA_SESSION_TITLE}」`);
}

/**
 * 审计详情通用文本通道的查看者上下文（一次列表 / 一次关键字搜索只加载一次）。hidden = 查看者无权的存活 Bot（当前名、
 * 虚拟用户显示名与更名留痕里的历史名称）+ 全部已删除 Bot（loadDeletedBotIdentities 从虚拟用户邮箱、更名留痕与专属审计行恢复的
 * 全部历史名称 / 别名——删除后任何人都无法再证明有权），与任务动态、会话等出口的存活隐藏 Bot 走同一套 HiddenBotIdentity / identityNames 投影。
 * names 为通用通道要替换的全部名称（长名优先），已剔除与查看者有权 Bot 当前名称相同的部分；visibleBots 供模板槽位判断。
 * deletedNames 是 names 里属于已删除 Bot 的部分（单字名紧贴文字也替换）；visibleNames 是查看者有权 Bot 的全部名称（长名优先），
 * 文本里这些名称出现的位置不会被更短的隐藏名称拆开替换。
 */
export type AuditRedactionContext = {
  hidden: HiddenBotIdentity[];
  names: string[];
  visibleBots: { id: string; name: string }[];
  deletedNames?: string[];
  visibleNames?: string[];
};

const longestFirst = (a: string, b: string) => b.length - a.length;

export async function loadAuditRedactionContext(client: DbClient, viewer: { id: string }): Promise<AuditRedactionContext> {
  const [inaccessible, deleted, visibleBots] = await Promise.all([
    client.orcaBot.findMany({ where: { NOT: accessibleBotWhere(viewer.id) }, select: BOT_IDENTITY_SELECT }),
    loadDeletedBotIdentities(client),
    client.orcaBot.findMany({ where: accessibleBotWhere(viewer.id), select: BOT_IDENTITY_SELECT }),
  ]);
  const history = await loadBotNameHistory(client, inaccessible.map((b) => b.id));
  const hidden: HiddenBotIdentity[] = [
    ...inaccessible.map((b) => ({ ...toHiddenIdentity(b), ...(history.has(b.id) ? { aliases: history.get(b.id)! } : {}) })),
    ...deleted,
  ];
  const visibleList = [...new Set(visibleBots.flatMap((b) => identityNames(toHiddenIdentity(b))))].sort(longestFirst);
  const visibleNames = new Set(visibleList.map(norm));
  const usable = (list: readonly HiddenBotIdentity[]) => [...new Set(list.flatMap(identityNames))].filter((n) => !visibleNames.has(norm(n))).sort(longestFirst);
  return { hidden, names: usable(hidden), visibleBots: visibleBots.map((b) => ({ id: b.id, name: b.name })), deletedNames: usable(deleted), visibleNames: visibleList };
}

/**
 * 审计列表（设置 › 操作审计）对当前查看者的脱敏：`task` 行按任务动态规则处理指派槽位；`orca_*` 行里的 Bot 名槽位
 * （`Bot「<名>」`、`请求「<名>」`、`专职 Bot 团队：…`、`装配 Bot：…`）默认拒绝——只有对得上查看者有权 Bot 的当前名称才保留，
 * 其余（含已更名的旧名）一律显示为通用占位。`orca_session` 行（共享 / 续聊 / 转任务 / 沉淀文档）带着会话标题：
 * 按 entityId 找到会话，查看者既不拥有其主机、也无权访问其 Bot（或会话已删除）时，标题槽位整段换成通用占位，
 * 不依赖 Bot 当前名称，Bot 事后更名也不会露出旧名。之后除结构化指派动态外的每一行详情（任何 entityType 的自由文本）
 * 再经通用文本通道：无权存活 Bot 与已删除 Bot 的全部名称 / 别名换成占位（规则见 replaceAuditNames：URL 内同样替换，%XX 编码形态按百分号
 * 解码后的文字比对、映射回原串整段替换）。
 * 结构化归属先于抹除裸 id：详情（含 %XX 编码形态）或对象 id 里明确带着某只无权（含已删除）Bot 的 Bot id / 虚拟用户 id、或操作人就是其虚拟用户的行，
 * 该 Bot 的当前名与全部历史名在本行一律替换（即便查看者另有一只同名的有权 Bot），详情里编码形态的 id 与对象 id 里的裸 id 同样抹除；无权会话行的
 * 会话 Bot 同样按本行归属处理；已删除 Bot 的名称与本行归属 Bot 的名称紧贴中文也替换（查看者可访问的会话行里不做紧贴匹配，其标题对查看者本就可见）。
 * 超级管理员同样适用。名称比对不分大小写。关键字搜索（searchAuditForViewer）对同一上下文复用本函数，输出与搜索同一投影。
 */
export async function redactAuditDetailsForViewer<T extends { id?: string; entityType: string; entityId: string; detail: string | null; userId?: string | null }>(
  client: DbClient,
  viewer: { id: string },
  inputRows: readonly T[],
  preloaded?: AuditRedactionContext,
): Promise<T[]> {
  if (!inputRows.length) return [];
  // 任何 entityType 的自由文本都先抹除查看者无权 Bot 的裸 botId / 虚拟用户 id（不依赖该 Bot 当前仍存在或仍能解析名称）：
  // 已删除的 Bot 经虚拟用户邮箱 / 更名留痕 / 专属审计行溯源，同样抹除
  const ctx = preloaded ?? (await loadAuditRedactionContext(client, viewer));
  // 抹除之前先记下每行明确归属的无权 Bot（详情或对象 id 里出现其 Bot id / 虚拟用户 id——详情含 %XX 编码形态——或操作人就是其虚拟用户）：
  // 抹除之后同名文字就分不清属于谁了
  const decodedDetails = inputRows.map((r) => (r.detail?.includes("%") ? decodePercentWithSpans(r.detail).text : ""));
  const owns = (r: T, i: number, h: HiddenBotIdentity) =>
    (!!h.virtualUserId && r.userId === h.virtualUserId) ||
    [h.botId, h.virtualUserId].some((id) => !!id && ((r.detail ?? "").includes(id) || decodedDetails[i].includes(id) || r.entityId.includes(id)));
  const forcedByRow = inputRows.map((r, i) => [...new Set(ctx.hidden.filter((h) => owns(r, i, h)).flatMap(identityNames))]);
  const rows = ctx.hidden.length
    ? inputRows.map((r) => (r.detail ? ({ ...r, detail: stripAuditBotIds(r.detail, ctx.hidden) }) : r))
    : [...inputRows];
  const taskRows = rows.filter((r) => r.entityType === "task" && activitySlots(r.detail).length > 0);
  const orcaRows = rows.filter((r) => r.entityType.startsWith("orca_") && r.detail);
  const sessionIds = [...new Set(orcaRows.filter((r) => r.entityType === "orca_session").map((r) => r.entityId))];
  const sessions = sessionIds.length
    ? await client.orcaSession.findMany({ where: { id: { in: sessionIds } }, select: { id: true, botId: true, host: { select: { node: { select: { createdById: true } } } } } })
    : [];
  const sessionHidden = new Map((await loadHiddenBotIdentities(client, viewer, { botIds: sessions.map((s) => s.botId) })).map((h) => [h.botId, h]));
  const hiddenBySession = new Map(sessions.flatMap((s) => (s.botId && sessionHidden.has(s.botId) ? [[s.id, sessionHidden.get(s.botId)!] as const] : [])));
  const task = taskRows.length ? await loadTaskActivityRedaction(client, viewer, { taskIds: taskRows.map((r) => r.entityId), details: taskRows.map((r) => r.detail) }) : null;
  const accessibleSessionBotIds = new Set(ctx.visibleBots.map((b) => b.id));
  // 会话对查看者可见 = 无 Bot 会话且主机归查看者，或其 Bot 是查看者可用的 Bot；已删除的会话 / Bot 一律按不可见处理
  const visibleSessionIds = new Set(sessions.filter((s) => (s.botId ? accessibleSessionBotIds.has(s.botId) : s.host.node.createdById === viewer.id)).map((s) => s.id));
  const visible = new Set(ctx.visibleBots.map((b) => norm(b.name)));
  const keep = (name: string) => (visible.has(norm(name)) ? name : HIDDEN_ORCA_BOT_NAME);
  const redactOrca = (detail: string) =>
    detail
      .replace(AUDIT_BOT_QUOTE_RE, (_m, lead: string, name: string) => `${lead}「${keep(name)}」`)
      .replace(AUDIT_BOT_LIST_RE, (_m, lead: string, list: string) =>
        list.trim() === "无"
          ? `${lead}${list}`
          : `${lead}${list.split("、").map((part) => { const primary = part.endsWith("(主责)"); const kept = keep(primary ? part.slice(0, -4) : part); return primary ? `${kept}(主责)` : kept; }).join("、")}`,
      );
  // 通用通道：已写入的占位文字（「Orca Bot」「Orca 会话」）内部的命中不是残留原名，绝不二次替换；
  // 查看者有权 Bot 的名称出现处（如「小岚」，含 %E5%B0%8F%E5%B2%9A 这类编码形态）不被更短的隐藏名称（「岚」）拆开替换，与之同名的隐藏名称照常替换
  const visibleNames = ctx.visibleNames ?? [];
  const deletedNames = (ctx.deletedNames ?? []).map(norm);
  const replaceNames = (detail: string, names: readonly string[], adjacent: readonly string[]) =>
    names.length ? replaceAuditNames(detail, names, new Set(adjacent), visibleNames) : detail;
  // forced = 本行明确引用的无权 Bot 的全部名称；已删除 Bot 的名称与 forced 一样紧贴中文也替换（查看者可访问的会话行除外）
  const generic = (detail: string, forced: readonly string[], tightDeleted: boolean) =>
    replaceNames(detail, [...ctx.names, ...forced], [...forced.map(norm), ...(tightDeleted ? deletedNames : [])]);
  return rows.map((r, i) => {
    const forced = forcedByRow[i];
    const entityId = stripHiddenBotIds(r.entityId, ctx.hidden);
    const base = entityId === r.entityId ? r : { ...r, entityId };
    if (!r.detail) return base;
    if (INTERNAL_AUDIT_ENTITY_TYPES.includes(r.entityType)) return { ...base, detail: null };
    // 结构化指派动态：槽位按任务动态规则精确处理（同名真人 / 有权 Bot 保留），不再经通用通道（只补替本行明确引用的无权 Bot 的名称）
    if (r.entityType === "task" && task && activitySlots(r.detail).length > 0) {
      return { ...base, detail: replaceNames(task.redact(r.detail, { taskId: r.entityId, id: r.id }), forced, forced.map(norm)) };
    }
    if (r.entityType === "orca_session" && !visibleSessionIds.has(r.entityId)) {
      const bot = hiddenBySession.get(r.entityId);
      const detail = redactSessionAuditDetail(redactOrca(r.detail));
      // 会话所属的无权 Bot 即本行归属 Bot：strict 替换原文形态之后，其编码形态等再经通用通道按归属强制替换
      return { ...base, detail: bot ? generic(redactBotIdentityText(detail, [bot], { strict: true }), [...new Set([...forced, ...identityNames(bot)])], true) : generic(detail, forced, true) };
    }
    if (r.entityType.startsWith("orca_")) return { ...base, detail: generic(redactOrca(r.detail), forced, r.entityType !== "orca_session") };
    return { ...base, detail: generic(r.detail, forced, true) };
  });
}

const ACTIVITY_SLOT_PREFIXES = ["将任务指派给 ", "负责人由 ", "添加了协作者 ", "移除了协作者 "] as const;
/** 脱敏会写进文案的占位文字；关键字与它们有重叠时，脱敏后的文案才可能比原文多出命中 */
const PLACEHOLDER_CHARS = new Set([...`${HIDDEN_ORCA_BOT_NAME}${HIDDEN_ORCA_SESSION_TITLE} `.toLowerCase()]);
/**
 * 候选条件随隐藏 Bot 数增长：SQLite 单条查询的 OR 链不得超过表达式树深度上限（1000），绑定参数也有上限（Prisma 按 999 计，
 * 可见性条件自身另占一部分）。名称候选条件只带一个参数，按批查询候选 id 再合并
 */
const CANDIDATE_OR_BATCH = 200;
const CANDIDATE_ROW_BATCH = 500;
type AuditCandidate = { id: string; entityType: string; entityId: string; detail: string | null; userId: string | null; createdAt: Date };

/**
 * SQLite 的 LIKE 只对 ASCII 字母不分大小写（Prisma 的 contains 也不转义 % / _，照通配符处理，只会多取）。把 s 小写后拆成「LIKE 判定与
 * JS 不分大小写比对（toLowerCase / 正则 iu 折叠）一致」的连续片段：有大小写之分的非 ASCII 字符（Ü / ü…）、会被非 ASCII 字符小写或折叠
 * 命中的 ASCII 字母（İ → i、K → k、ſ → s）、İ 小写后带出的 U+0307，以及 separators 里的字符都是分隔。文本按 JS 不分大小写含 s ⇒
 * 每个片段都出现在文本里（ASCII 部分不分大小写），所以按片段预筛始终是超集；一个片段都没有时返回空数组（无法用 LIKE 预筛）
 */
function likeSafeRuns(s: string, separators = ""): string[] {
  const runs: string[] = [];
  let run = "";
  for (const ch of s.toLowerCase()) {
    // 已经小写：非 ASCII 字符大写形态不变即无大小写之分
    if (!separators.includes(ch) && (ch < "\x80" ? !"iks".includes(ch) : ch !== "\u0307" && ch.toUpperCase() === ch)) run += ch;
    else if (run) {
      runs.push(run);
      run = "";
    }
  }
  if (run) runs.push(run);
  return runs;
}
/** 最长的 LIKE 安全片段（没有时为空串）：每个名称候选条件只带一个参数 */
const longestLikeRun = (s: string, separators = "") => likeSafeRuns(s, separators).reduce((a, b) => (b.length > a.length ? b : a), "");

/**
 * 审计列表的关键字筛选：按查看者脱敏之后的详情（及对象 id）匹配，不按库内原文——拿无权 Bot 的名字筛不出被脱敏的行。
 * where 是关键字以外的筛选条件。先用原文取候选（脱敏只会替换成占位，所以候选 = 原文命中 ∪ 关键字与占位文字有重叠时的可脱敏行），
 * 逐批脱敏后再按 JS Unicode 不分大小写匹配，返回命中总数与当前页的行 id（时间倒序）。原文命中按关键字的 LIKE 安全片段预筛
 * （ÜLNA 与 ülna 靠 ASCII 片段 LNA 进候选）；关键字或某个待替换名称一个安全片段都没有时（如 äöü），按 where 取全部行逐批脱敏比对。
 */
export async function searchAuditForViewer(
  client: DbClient,
  viewer: { id: string },
  where: Prisma.AuditLogWhereInput,
  q: string,
  page: { skip: number; take: number },
): Promise<{ total: number; ids: string[] }> {
  const needle = q.trim().toLowerCase();
  const overlapsPlaceholder = [...needle].some((ch) => PLACEHOLDER_CHARS.has(ch));
  // 与列表输出同一个脱敏上下文：候选必须覆盖「脱敏后才可能命中」的行——抹除裸 id 会让两侧文字相邻（含隐藏 Bot id 的行一律进候选），
  // 名称 / 标题换成占位后可能按占位文字命中（关键字与占位文字有重叠时，含隐藏 Bot 名称的行同样进候选）；
  // 对象 id 带隐藏 Bot id、或操作人是隐藏 Bot 虚拟用户的行按该 Bot 的全部名称强制替换（含与有权 Bot 同名、不在 names 里的名称），一律进候选
  const ctx = await loadAuditRedactionContext(client, viewer);
  const hiddenIds = [...new Set(ctx.hidden.flatMap((h) => [h.botId, h.virtualUserId]).filter((x): x is string => !!x))];
  const hiddenUserIds = [...new Set(ctx.hidden.map((h) => h.virtualUserId).filter((x): x is string => !!x))];
  const needleRuns = likeSafeRuns(needle);
  // 名称里的空格在 query 里可能写成 +：按空格拆开取片段
  const nameRuns = overlapsPlaceholder ? [...new Set(ctx.names.flatMap((name) => nameForms(name).map((f) => longestLikeRun(f.literal, " "))))] : [];
  const select = { id: true, entityType: true, entityId: true, detail: true, userId: true, createdAt: true } as const;
  const ids: string[] = [];
  const match = async (rows: readonly AuditCandidate[]) => {
    for (const r of await redactAuditDetailsForViewer(client, viewer, rows, ctx)) {
      if ((r.detail ?? "").toLowerCase().includes(needle) || r.entityId.toLowerCase().includes(needle)) ids.push(r.id);
    }
  };
  if (!needleRuns.length || nameRuns.includes("")) {
    // 关键字（或某个待替换名称）没有 LIKE 安全片段，SQL 无法安全预筛：按列表顺序（时间倒序，同一时刻按 id 倒序）游标分页扫描 where 命中的
    // 全部行，逐页脱敏后比对，内存里只放一页
    for (let cursor: string | null = null; ; ) {
      const rows: AuditCandidate[] = await client.auditLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: CANDIDATE_ROW_BATCH, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select });
      await match(rows);
      if (rows.length < CANDIDATE_ROW_BATCH) break;
      cursor = rows[rows.length - 1].id;
    }
    return { total: ids.length, ids: ids.slice(page.skip, page.skip + page.take) };
  }
  const candidateIds = new Set<string>();
  const collect = async (cond: Prisma.AuditLogWhereInput) => {
    for (const h of await client.auditLog.findMany({ where: { AND: [where, cond] }, select: { id: true } })) candidateIds.add(h.id);
  };
  const terms: Prisma.AuditLogWhereInput[] = [
    { AND: needleRuns.map((run) => ({ detail: { contains: run } })) },
    { AND: needleRuns.map((run) => ({ entityId: { contains: run } })) },
    ...hiddenIds.map((id) => ({ detail: { contains: id } })),
    ...hiddenIds.map((id) => ({ entityId: { contains: id } })),
    ...hiddenUserIds.map((id) => ({ userId: id })),
    ...(overlapsPlaceholder
      ? [
          { entityType: { startsWith: "orca_" } },
          ...ACTIVITY_SLOT_PREFIXES.map((prefix) => ({ entityType: "task", detail: { startsWith: prefix } })),
          ...nameRuns.map((run) => ({ detail: { contains: run } })),
        ]
      : []),
  ];
  for (let i = 0; i < terms.length; i += CANDIDATE_OR_BATCH) await collect({ OR: terms.slice(i, i + CANDIDATE_OR_BATCH) });
  // 名称 / id 的 %XX 编码形态（逐字节、混合、多重编码）无法枚举成 LIKE 条件：有待抹除的身份时，详情带字面 % 的行一律进候选。
  // Prisma 的 contains 把 % 当通配符，这里用带 ESCAPE 的原生 LIKE 取这些行，再按 where 分批求交
  if (ctx.hidden.length) {
    const encoded = (await client.$queryRaw<{ id: string }[]>`SELECT "id" FROM "AuditLog" WHERE "detail" LIKE '%!%%' ESCAPE '!'`).map((r) => r.id).filter((id) => !candidateIds.has(id));
    for (let i = 0; i < encoded.length; i += CANDIDATE_ROW_BATCH) await collect({ id: { in: encoded.slice(i, i + CANDIDATE_ROW_BATCH) } });
  }
  const pending = [...candidateIds];
  const candidates: AuditCandidate[] = [];
  for (let i = 0; i < pending.length; i += CANDIDATE_ROW_BATCH) {
    candidates.push(...(await client.auditLog.findMany({ where: { id: { in: pending.slice(i, i + CANDIDATE_ROW_BATCH) } }, select })));
  }
  // 与列表同序：时间倒序，同一时刻按 id 倒序
  candidates.sort((a, b) => +b.createdAt - +a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  for (let i = 0; i < candidates.length; i += CANDIDATE_ROW_BATCH) await match(candidates.slice(i, i + CANDIDATE_ROW_BATCH));
  return { total: ids.length, ids: ids.slice(page.skip, page.skip + page.take) };
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WORD_CHAR = /[\p{L}\p{N}]/u;
/** URL 里的常规字符（路径 / query / fragment）：中文、中文标点、空白，以及分号、感叹号、星号、单双引号、各类括号、尖括号都是边界 */
const URL_CHARS = "A-Za-z0-9\\-._~:/?#@$&+=%";
/**
 * 非 strict 脱敏要跳过的 URL 片段：
 * - authority 可带 userinfo（`http://user:pass@host/x`），也可以是 IPv6 字面量（`http://[2001:db8::1]:8080/x`），方括号只在这里合法；
 * - 英文逗号（可连续）只有后面还接着 URL 字符才算 URL 的一部分（`/v1/a,b/items`）。逗号后紧跟「一个或多个逗号相连的待脱敏名称」、
 *   且最后一个名称之后不再是 URL 的延续（`https://example.com/a,SecretBot` 后面是结尾 / 空白 / 标点）时，逗号是句子里的分隔符，
 *   URL 到逗号前为止；名称之后还有路径延续（`/v1/foo,SecretBot/bar`、`,SecretBot.json`）则仍是 URL。
 * - userinfo 按 RFC 3986 接受 unreserved / pct-encoded / sub-delims / ":"；带 sub-delims 的候选整体必须能被 new URL 解析才按 URL 保护。
 */
function urlSource(names: readonly string[]): string {
  const alt = names.map(escapeRegExp).join("|");
  // 逗号（可连续）后是「一个或多个待脱敏名称（逗号相连）」且其后不再有 URL 延续 → 句子里的逗号，URL 到逗号前为止
  const sentenceComma = names.length ? `(?!,*(?:${alt})(?:,+(?:${alt}))*(?![.:~\\-]*[A-Za-z0-9_/?#&=%@+$]|,+[${URL_CHARS}]))` : "";
  const rest = `(?:[${URL_CHARS}]|,${sentenceComma}(?=[${URL_CHARS},]))`;
  // RFC 3986 userinfo：unreserved / pct-encoded / sub-delims / ":"；只有后面紧跟主机（IPv6 字面量或 reg-name 起始字符）才算 authority
  const userinfo = `[A-Za-z0-9\\-._~!$&'()*+,;=:%]+@`;
  return `https?:\\/\\/(?:(?:${userinfo})?\\[[0-9A-Fa-f:.]+\\]${rest}*|${userinfo}(?=[A-Za-z0-9])${rest}+|${rest}+)`;
}

/** userinfo 里带 sub-delims（! ' ( ) * , ;）的片段只有整体能被 new URL 解析才按 URL 保护，否则按普通文字脱敏 */
const EXT_USERINFO_RE = /^https?:\/\/[^/?#@]*[!'()*,;][^/?#@]*@/i;
function isProtectedUrl(candidate: string): boolean {
  if (!EXT_USERINFO_RE.test(candidate)) return true;
  try { new URL(candidate); return true; } catch { return false; }
}

function stripHiddenBotIds(text: string, hidden: readonly HiddenBotIdentity[]): string {
  let out = text;
  for (const h of hidden) {
    out = out.split(h.botId).join("");
    if (h.virtualUserId) out = out.split(h.virtualUserId).join("");
  }
  return out;
}

function redactHiddenBotNames(
  text: string,
  hidden: readonly HiddenBotIdentity[],
  opts: { strict?: boolean } = {},
  isKept?: (start: number, end: number) => boolean,
): string {
  // 单趟替换、长名优先：「Orca · 岚」整体 →「Orca Bot」，不会再被「岚」二次命中
  return replaceHiddenNames(text, [...new Set(hidden.flatMap(identityNames))].sort((a, b) => b.length - a.length), opts, isKept);
}

/** 文本里完整占位文字（HIDDEN_ORCA_BOT_NAME / HIDDEN_ORCA_SESSION_TITLE）覆盖的区间：落在其中的名称命中不替换 */
function insidePlaceholder(text: string): (start: number, end: number) => boolean {
  const spans: [number, number][] = [];
  for (const token of [HIDDEN_ORCA_BOT_NAME, HIDDEN_ORCA_SESSION_TITLE]) {
    for (let i = text.indexOf(token); i !== -1; i = text.indexOf(token, i + token.length)) spans.push([i, i + token.length]);
  }
  return (start, end) => spans.some(([a, b]) => start >= a && end <= b);
}

/** 按给定名称表（已去重、长名优先）替换文本里的隐藏 Bot 名称；规则见 redactBotIdentityText */
function replaceHiddenNames(
  text: string,
  names: readonly string[],
  opts: { strict?: boolean } = {},
  isKept?: (start: number, end: number) => boolean,
): string {
  const out = text;
  if (!names.length || !out) return out;
  // ASCII 字母 / 数字开头（结尾）的名称，该侧不得紧贴 [A-Za-z0-9_]（不论大小写是否一致）：Bot「mimo」不改「mimoxh」。
  // strict 下单个 ASCII 字母 / 数字只按 ASCII 词界处理（紧贴中文 / 标点也替换，但绝不在 Next / x1 / a_x 这类词内部命中），
  // 其余名称紧贴文字也替换
  const buildPattern = (list: readonly string[]) =>
    list
      .map((name) => {
        const single = [...name].length < 2;
        const body = escapeRegExp(name);
        if (single && opts.strict && singleAsciiAlnum(name)) return `(?<![A-Za-z0-9_])${body}(?![A-Za-z0-9_])`;
        if (single && (!opts.strict || /^[\x00-\x7f]$/.test(name))) return `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`;
        if (opts.strict) return body;
        return `${/^[A-Za-z0-9_]/.test(name) ? "(?<![A-Za-z0-9_])" : ""}${body}${/[A-Za-z0-9_]$/.test(name) ? "(?![A-Za-z0-9_])" : ""}`;
      })
      .join("|");
  const replaced = (m: string, offset: number, whole: string, base = 0) => {
    if (isKept?.(base + offset, base + offset + m.length)) return m;
    if (!opts.strict) return HIDDEN_ORCA_BOT_NAME;
    const prev = whole.slice(0, offset).at(-1) ?? "";
    const next = whole.slice(offset + m.length)[0] ?? "";
    return `${WORD_CHAR.test(prev) ? " " : ""}${HIDDEN_ORCA_BOT_NAME}${WORD_CHAR.test(next) ? " " : ""}`;
  };
  if (opts.strict) {
    // 单个 ASCII 字母 / 数字的名称在 URL 里绝不替换（`https://example.com/x/y?z=1` 原样保留）；
    // 更长名称保持 strict 语义，URL 内部也替换。无单 ASCII 名称时路径与之前完全一致
    return replaceSparingSingleAsciiInUrls(out, names, buildPattern, replaced);
  }
  const pattern = buildPattern(names);
  // 非 strict：URL 片段原样保留（Bot id 已在上面抹除），只改写 URL 之外的文字。单趟匹配「URL | 名称」，URL 在前先被吃掉
  return out.replace(new RegExp(`(${urlSource(names)})|${pattern}`, "giu"), (m: string, url: string | undefined, offset: number, whole: string) => {
    if (url && isProtectedUrl(m)) return m;
    if (url) return m.replace(new RegExp(pattern, "giu"), (im: string, ioff: number, iwhole: string) => replaced(im, ioff, iwhole, offset));
    return replaced(m, offset, whole);
  });
}

const singleAsciiAlnum = (name: string) => /^[A-Za-z0-9]$/.test(name);

/**
 * 「URL | 名称」单趟替换：单个 ASCII 字母 / 数字的名称在 URL 里绝不替换，其余名称 URL 内外照常替换（URL 片段内按 buildPattern 再替换一遍）；
 * 没有单 ASCII 名称时不识别 URL，整段直接替换。replaced 的 base 是 URL 片段在全文里的起点
 */
function replaceSparingSingleAsciiInUrls(
  text: string,
  names: readonly string[],
  buildPattern: (list: readonly string[]) => string,
  replaced: (m: string, offset: number, whole: string, base?: number) => string,
): string {
  const pattern = buildPattern(names);
  if (!names.some(singleAsciiAlnum)) return text.replace(new RegExp(pattern, "giu"), (m: string, offset: number, whole: string) => replaced(m, offset, whole));
  const innerNames = names.filter((n) => !singleAsciiAlnum(n));
  const innerPattern = innerNames.length ? buildPattern(innerNames) : null;
  return text.replace(new RegExp(`(${urlSource(names)})|${pattern}`, "giu"), (m: string, url: string | undefined, offset: number, whole: string) => {
    if (url && isProtectedUrl(m)) return innerPattern ? m.replace(new RegExp(innerPattern, "giu"), (im: string, ioff: number, iwhole: string) => replaced(im, ioff, iwhole, offset)) : m;
    if (url) return m.replace(new RegExp(pattern, "giu"), (im: string, ioff: number, iwhole: string) => replaced(im, ioff, iwhole, offset));
    return replaced(m, offset, whole);
  });
}

/** 大小写不敏感粗筛用的规范形：先转小写再转大写（覆盖 Unicode 简单大小写折叠的等价字符），只用来跳过必然不命中的名称 */
const foldCase = (s: string) => s.toLowerCase().toUpperCase();

/** 百分号解码的最大层数：嵌套在 URL 参数里的二重 / 三重编码（`%25E5%25B2%259A`）也按解码后的文字比对 */
const PERCENT_DECODE_DEPTH = 4;
const hexByte = (s: string, i: number) => (s.charCodeAt(i) === 37 && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3)) ? parseInt(s.slice(i + 1, i + 3), 16) : -1);

/**
 * 一层百分号解码（无副作用、绝不抛异常）：连续 %XX 字节组成的合法 UTF-8 字符（含 ASCII）解成一个码点，非法 / 不完整的 % 序列与其余字符
 * 按原字面保留。返回解码文本及其每个 UTF-16 单元在输入里的 [start, end)；一处可解码的序列都没有时返回 null
 */
function decodePercentOnce(input: string): { text: string; start: number[]; end: number[] } | null {
  if (!input.includes("%")) return null;
  let text = "";
  const start: number[] = [];
  const end: number[] = [];
  let changed = false;
  for (let i = 0; i < input.length; ) {
    let ch = input[i];
    let next = i + 1;
    const lead = hexByte(input, i);
    // 首字节决定续字节数；E0 / ED / F0 / F4 的第二字节另有区间（排除超长编码、代理区与 U+10FFFF 以上）
    const need = lead < 0 ? -1 : lead < 0x80 ? 0 : lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : -1;
    if (need >= 0) {
      let cp = need ? lead & (0x3f >> need) : lead;
      let k = 0;
      for (; k < need; k++) {
        const b = hexByte(input, i + 3 * (k + 1));
        const lo = k === 0 && lead === 0xe0 ? 0xa0 : k === 0 && lead === 0xf0 ? 0x90 : 0x80;
        const hi = k === 0 && lead === 0xed ? 0x9f : k === 0 && lead === 0xf4 ? 0x8f : 0xbf;
        if (b < lo || b > hi) break;
        cp = (cp << 6) | (b & 0x3f);
      }
      if (k === need) {
        ch = String.fromCodePoint(cp);
        next = i + 3 * (need + 1);
        changed = true;
      }
    }
    for (let u = 0; u < ch.length; u++) {
      start.push(i);
      end.push(next);
    }
    text += ch;
    i = next;
  }
  return changed ? { text, start, end } : null;
}

/**
 * 保源区间映射的百分号解码：逐层解码（最多 PERCENT_DECODE_DEPTH 层），span(start, end) 把解码文本里的区间映射回原串，
 * 且总是覆盖完整的 %XX 序列（按映射替换不会残留半截字节）
 */
function decodePercentWithSpans(input: string): { text: string; span: (start: number, end: number) => [number, number] } {
  let text = input;
  let start: number[] | null = null;
  let end: number[] | null = null;
  for (let depth = 0; depth < PERCENT_DECODE_DEPTH; depth++) {
    const layer = decodePercentOnce(text);
    if (!layer) break;
    const s0: number[] | null = start;
    const e0: number[] | null = end;
    start = s0 ? layer.start.map((s) => s0[s]) : layer.start;
    end = e0 ? layer.end.map((e) => e0[e - 1]) : layer.end;
    text = layer.text;
  }
  const [s1, e1] = [start, end];
  return { text, span: (s, e) => (s1 && e1 ? [s1[s], e1[e - 1]] : [s, e]) };
}

/** 按原串区间整段替换（区间按起点排序；与前一段重叠的并入前一段） */
function spliceSpans(text: string, spans: readonly (readonly [number, number])[], replacement: string): string {
  if (!spans.length) return text;
  let out = "";
  let last = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (start < last) {
      last = Math.max(last, end);
      continue;
    }
    out += text.slice(last, start) + replacement;
    last = end;
  }
  return out + text.slice(last);
}

/** 审计详情的 id 抹除：裸 id 之外，按百分号解码文本找到 %XX 编码形态的 Bot id / 虚拟用户 id，映射回原串整段删除 */
function stripAuditBotIds(text: string, hidden: readonly HiddenBotIdentity[]): string {
  const out = stripHiddenBotIds(text, hidden);
  if (!out.includes("%")) return out;
  const decoded = decodePercentWithSpans(out);
  const spans: [number, number][] = [];
  for (const id of hidden.flatMap((h) => [h.botId, h.virtualUserId])) {
    if (!id) continue;
    for (let i = decoded.text.indexOf(id); i !== -1; i = decoded.text.indexOf(id, i + id.length)) spans.push(decoded.span(i, i + id.length));
  }
  return spliceSpans(out, spans, "");
}

type NameForm = { literal: string; folded: string };
const nameFormsCache = new Map<string, NameForm[]>();
/** 名称在解码后文本里的比对形态：原名，及其百分号解码形态（名称本身含 %XX 时）；按名称缓存 */
function nameForms(name: string): NameForm[] {
  const cached = nameFormsCache.get(name);
  if (cached) return cached;
  const decoded = decodePercentWithSpans(name).text;
  const forms = (decoded === name ? [name] : [name, decoded]).map((literal) => ({ literal, folded: foldCase(literal) }));
  if (nameFormsCache.size >= 10_000) nameFormsCache.clear();
  nameFormsCache.set(name, forms);
  return forms;
}
/** 名称的正则主体：名称里的空格也匹配 query 里表示空格的 + */
const namePattern = (literal: string) => escapeRegExp(literal).replace(/ /g, "[ +]");
/** 粗筛：名称（任一形态；空格也可能写成 +）在解码后文本里不分大小写出现过，只用来跳过必然不命中的名称 */
function nameProbe(decoded: string): (name: string) => boolean {
  const folded = foldCase(decoded);
  const plus = folded.includes("+") ? folded.replace(/\+/g, " ") : null;
  return (name) => nameForms(name).some((f) => folded.includes(f.folded) || (plus !== null && plus.includes(f.folded)));
}
/** 受保护的 URL 片段（原串区间）：单个 ASCII 字母 / 数字的名称在其中不替换 */
function protectedUrlSpans(text: string, names: readonly string[]): [number, number][] {
  return [...text.matchAll(new RegExp(urlSource(names), "giu"))].filter((m) => isProtectedUrl(m[0])).map((m): [number, number] => [m.index, m.index + m[0].length]);
}

/**
 * 审计详情通用文本通道的名称替换（单趟、长名优先、不分大小写），在 redactBotIdentityText 非 strict 规则上收紧：
 * - 先做保源区间映射的百分号解码（逐字节 %XX、混合编码、小写十六进制、多重编码都解成文字），可见 Bot 名称的保护区间、已写入占位文字的区间
 *   与待替换名称的命中都在这同一份解码文本上计算，命中再映射回原串整段替换：`%E5%B0%8F%E5%B2%9A` 解出可见的「小岚」，不会被更短的「岚」拆开；
 *   `%4E%6F%72…` 解出的 NorthStar 照常命中，替换覆盖完整的 %XX 序列，不残留半截字节。名称里的空格也匹配 query 里的 +；
 * - URL 不整体跳过：路径 / query / fragment / 主机里的名称同样替换（单个 ASCII 字母 / 数字的名称在 URL 里仍不替换，与 strict 相同）；
 * - tight（小写）里的单字名称紧贴文字也替换：单字中文名「由岚完成」→「由Orca Bot完成」，单个 ASCII 字母 / 数字按 ASCII 词界处理；
 *   其余单字名称仍只在独立成词时替换（「山岚」不变，编码形态按解码后的文字同样判断）。
 * ASCII 字母 / 数字开头（结尾）的名称，该侧不得紧贴 [A-Za-z0-9_]（「mimo」不改「mimoxh」；紧跟在无法解码的 %XX 之后算词界）。
 * 落在完整占位文字内部、或被更长的可见 Bot 名称（visible）覆盖的命中不替换；与可见名称等长的同名照常替换。
 */
function replaceAuditNames(text: string, list: readonly string[], tight: ReadonlySet<string>, visible: readonly string[]): string {
  if (!text) return text;
  const decoded = decodePercentWithSpans(text);
  const src = decoded.text;
  // 粗筛：只为本行可能出现的名称（任一形态）构造正则，绝大多数行一个都不剩、直接原样返回
  const names = [...new Set(list)].filter(nameProbe(src)).sort(longestFirst);
  if (!names.length) return text;
  const asciiStart = "(?:(?<![A-Za-z0-9_])|(?<=%[0-9A-Fa-f]{2}))";
  const alternative = (name: string, literal: string) => {
    const body = namePattern(literal);
    if ([...name].length < 2) {
      const adjacent = tight.has(norm(name));
      if (adjacent && singleAsciiAlnum(name)) return `${asciiStart}${body}(?![A-Za-z0-9_])`;
      return !adjacent || /^[\x00-\x7f]$/.test(name) ? `(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])` : body;
    }
    return `${/^[A-Za-z0-9_]/.test(literal) ? asciiStart : ""}${body}${/[A-Za-z0-9_]$/.test(literal) ? "(?![A-Za-z0-9_])" : ""}`;
  };
  const pattern = names
    .flatMap((name) => nameForms(name).map((f) => [name, f.literal] as const))
    .sort((a, b) => b[1].length - a[1].length)
    .map(([name, literal]) => alternative(name, literal))
    .join("|");
  const placeholder = insidePlaceholder(src);
  const visibleSpans = nameSpans(src, visible);
  // 原串里的 URL 与解码后才出现的 URL（如 query 参数里编码的 `https%3A%2F%2F…`）都算
  const urls = names.some(singleAsciiAlnum)
    ? [...protectedUrlSpans(text, names), ...(src === text ? [] : protectedUrlSpans(src, names).map(([a, b]) => decoded.span(a, b)))]
    : [];
  const spans: [number, number][] = [];
  for (const m of src.matchAll(new RegExp(pattern, "giu"))) {
    const [start, end] = [m.index, m.index + m[0].length];
    if (placeholder(start, end) || visibleSpans.some(([a, b]) => a <= start && end <= b && b - a > end - start)) continue;
    const span = decoded.span(start, end);
    if (singleAsciiAlnum(m[0]) && urls.some(([a, b]) => a <= span[0] && span[1] <= b)) continue;
    spans.push(span);
  }
  return spliceSpans(text, spans, HIDDEN_ORCA_BOT_NAME);
}

/** 解码后文本里这些名称（不分大小写，任一形态，空格也匹配 +）出现的全部区间 */
function nameSpans(decoded: string, names: readonly string[]): [number, number][] {
  return names
    .filter(nameProbe(decoded))
    .flatMap((n) => nameForms(n))
    .flatMap((f) => [...decoded.matchAll(new RegExp(namePattern(f.literal), "giu"))].map((m): [number, number] => [m.index, m.index + m[0].length]));
}

/**
 * 文本内出现的无权 Bot 名称替换为通用占位，id / 虚拟用户 id 直接抹除。名称不限长度、不分大小写。
 * 非 strict 下 URL（`http(s)://` 起、只含合法 ASCII URL 字符的片段）不改写，ASCII 名称两侧紧贴英文字母 / 数字 / 下划线时视为别的词，不替换。
 * - 默认：单字名称（如「岚」）只在独立成词时替换（前后不是文字 / 数字），避免把「山岚」这类普通词改坏；
 * - strict：用于「这段内容本身就属于该 Bot」的出口（它自己的会话标题 / 摘要）。名称紧贴中文也替换
 *   （「岚研发会话」→「Orca Bot 研发会话」），并在占位与相邻文字之间补空格；单个 ASCII 字母 / 数字只按 ASCII 词界处理——
 *   紧贴中文 / 标点也替换（「由X发起」→「由 Orca Bot 发起」），但不在 Next / x1 / a_x 这类词内部命中，且不出现在 URL 内部。
 */
export function redactBotIdentityText(text: string, hidden: readonly HiddenBotIdentity[], opts: { strict?: boolean } = {}): string {
  if (!hidden.length || !text) return text;
  return redactHiddenBotNames(stripHiddenBotIds(text, hidden), hidden, opts);
}

/**
 * 把已脱敏文本收敛到字段上限（短名称换成更长占位后可能超长）：截断点不落在占位符内部、不拆 UTF-16 代理对；
 * 完整占位符内部的子串永不当成残留原名（半个占位符也绝不保留）；截断改变词界 / URL 边界使名称在占位符之外
 * 或跨占位符边界重新可匹配时，回退到首个命中位置，直到再次脱敏为不动点。
 */
export function clampRedactedBotIdentityText(redacted: string, max: number, hidden: readonly HiddenBotIdentity[], opts: { strict?: boolean } = {}): string {
  if (redacted.length <= max) return redacted;
  let cut = max;
  for (;;) {
    for (let k = 1; k < HIDDEN_ORCA_BOT_NAME.length && k <= cut; k++) {
      if (redacted.startsWith(HIDDEN_ORCA_BOT_NAME, cut - k)) { cut -= k; break; }
    }
    if (cut > 0 && /[\uD800-\uDBFF]/.test(redacted[cut - 1])) cut -= 1;
    const candidate = redacted.slice(0, cut).trimEnd();
    const stripped = stripHiddenBotIds(candidate, hidden);
    // 完整占位符 token（自左向右的字面出现）内部的命中不是残留原名：二次检查只认 token 之外或跨 token 边界的命中
    const starts = new Set<number>();
    for (let i = candidate.indexOf(HIDDEN_ORCA_BOT_NAME); i !== -1; i = candidate.indexOf(HIDDEN_ORCA_BOT_NAME, i + HIDDEN_ORCA_BOT_NAME.length)) starts.add(i);
    const insideToken = (start: number, end: number) => {
      for (let k = 0; k < HIDDEN_ORCA_BOT_NAME.length; k++) {
        if (starts.has(start - k) && end <= start - k + HIDDEN_ORCA_BOT_NAME.length) return true;
      }
      return false;
    };
    const again = stripped !== candidate ? stripped : redactHiddenBotNames(candidate, hidden, opts, insideToken);
    if (again === candidate) return candidate;
    let i = 0;
    while (i < candidate.length && i < again.length && candidate[i] === again[i]) i++;
    cut = Math.min(i, cut - 1);
  }
}

/** 对整份 DTO 的所有字符串做 redactBotIdentityText（纵深防御：事件标题 / 正文 / payload 里夹带的 Bot 身份） */
export function redactBotIdentityDeep<T>(value: T, hidden: readonly HiddenBotIdentity[], opts: { strict?: boolean } = {}): T {
  if (!hidden.length) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactBotIdentityText(v, hidden, opts);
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
