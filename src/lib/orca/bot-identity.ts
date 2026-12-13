/**
 * 私有 Orca Bot 身份脱敏（v5 铁律：挂载/指派不等于授权）。
 *
 * 任务负责人、研发运行、共享会话等业务对象对项目成员可见，但其背后的 Bot 仅对
 * 所有者与被授权人可见。本模块给各序列化出口提供统一的「无权 Bot 身份」集合与脱敏函数：
 * 无权查看者拿不到 Bot id、名称与虚拟用户 id，只看到通用占位。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { accessibleBotWhere, hasBotCapability, orcaBotAclSelect } from "./ownership";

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
  // 存活的 Bot 不算已删除；升级前旧格式成员行的对象 id 可能是项目 id，存在的项目也绝不当成已删除 Bot
  const existing = new Set<string>();
  for (let i = 0; i < candidateIds.length; i += 500) {
    const batch = candidateIds.slice(i, i + 500);
    for (const b of await client.orcaBot.findMany({ where: { id: { in: batch } }, select: { id: true } })) existing.add(b.id);
    for (const p of await client.project.findMany({ where: { id: { in: batch } }, select: { id: true } })) existing.add(p.id);
  }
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
      ...orcaBotAclSelect(viewerIds),
    },
  });
  const history = await loadBotNameHistory(client, rows.map((r) => r.id));
  for (const r of rows) {
    const identity: HiddenBotIdentity = { ...toHiddenIdentity(r), ...(history.has(r.id) ? { aliases: history.get(r.id)! } : {}) };
    for (const viewerId of viewerIds) if (!hasBotCapability(r, viewerId, "view")) out.get(viewerId)!.push(identity);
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

/** 设置 › 操作审计的固定可见范围：内部留痕（指派结构化留痕、更名留痕）对任何人都不展示。查看者相关的整条过滤见 loadHiddenAuditRowIds */
export function loadAuditVisibilityWhere(): Prisma.AuditLogWhereInput {
  return { NOT: { entityType: { in: [...INTERNAL_AUDIT_ENTITY_TYPES] } } };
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

/**
 * 审计整条过滤（v5 #4）：返回查看者不可见的私有 Bot（存活但无 view 能力的 Bot + 全部已删除 Bot）涉及的审计行 id，这些行对该查看者整条不返回
 * （超管也一样），而不是遮挡名字。「涉及」= 对象 id 或操作人是该 Bot / 其虚拟用户，详情里出现它的 Bot id、虚拟用户 id 或任一名称
 * （当前名、虚拟用户显示名、更名留痕里的历史名；与查看者有权 Bot 同名的名称不计，详情里查看者有权 Bot 名称出现处不会被更短的隐藏名称拆开命中），
 * 以及会话不可见（Bot 会话跟随 Bot 的 view 能力，无 Bot 会话跟随主机所有权，已删除会话一律不可见）的 orca_session 行。
 * Bot 专属审计默认拒绝：orca_bot / orca_project_bot_member、member_bot_added / member_bot_removed 与 bot_start_topic 行的对象 id 必须是查看者有权的 Bot
 * （含 entityId 指向项目的旧格式行、已删除 Bot 的行，对任何人都不展示）；orca_project_bot 下只有项目级动作（update_bots / denied）与挂载属于
 * 查看者有权 Bot 的 toggle_project_im 可见，其余动作一律不展示。
 * 先用一条原生 SQL（json_each 传参，不受绑定参数上限约束）按每个名称最长的 LIKE 安全片段取候选（超集；有名称没有安全片段时取全部行），
 * 再逐行按 Unicode 不分大小写精确判定。不解码 %XX 等变形形态（变形字符串不在防护范围内）。
 */
export async function loadHiddenAuditRowIds(client: DbClient, viewer: { id: string }): Promise<Set<string>> {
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
  const lower = (x: string) => x.toLowerCase();
  const visibleNames = [...new Set(visibleBots.flatMap((b) => identityNames(toHiddenIdentity(b))).map(lower))].sort((x, y) => y.length - x.length);
  const visibleSet = new Set(visibleNames);
  // 与查看者有权 Bot 同名的名称、以及「Orca」「Bot」「Orca Bot」这类通用词不能指认某只 Bot，不参与名称匹配（结构化引用照常判定）
  const genericWords = new Set(["orca", "bot", lower(HIDDEN_ORCA_BOT_NAME)]);
  const hiddenNames = [...new Set(hidden.flatMap(identityNames).map(lower))].filter((n) => n && !visibleSet.has(n) && !genericWords.has(n));
  const hiddenIds = [...new Set(hidden.flatMap((h) => [h.botId, h.virtualUserId]).filter((x): x is string => !!x))];
  const needles = [...new Set([...hiddenNames, ...hiddenIds.map(lower)])];
  // 名称边界与文本脱敏同一口径：单字名称只在独立成词时算命中（「山岚」不算「岚」），ASCII 字母 / 数字开头（结尾）的名称该侧不得紧贴 [A-Za-z0-9_]
  // （Bot「mimo」不命中「mimoxh」）；其余名称紧贴文字也算命中（宁可整条多藏）
  const nameMatchers = hiddenNames.map((name) => {
    const body = escapeRegExp(name);
    if ([...name].length < 2) return new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, "u");
    return new RegExp(`${/^[a-z0-9_]/.test(name) ? "(?<![a-z0-9_])" : ""}${body}${/[a-z0-9_]$/.test(name) ? "(?![a-z0-9_])" : ""}`, "u");
  });
  const runs = needles.map((n) => longestLikeRun(n));
  const scanAll = runs.some((r) => !r);
  const candidates = await client.$queryRawUnsafe<{ id: string; entityType: string; entityId: string; action: string; detail: string | null; userId: string | null }[]>(
    `SELECT a."id", a."entityType", a."entityId", a."action", a."detail", a."userId" FROM "AuditLog" a
     WHERE a."entityType" IN ('orca_session', 'orca_bot', 'orca_project_bot_member', 'orca_project_bot')
        OR a."action" IN ('member_bot_added', 'member_bot_removed')
        OR (a."entityType" = 'orca_command' AND a."action" = 'bot_start_topic')
        OR (a."entityType" = 'task' AND (a."detail" LIKE '将任务指派给 %' OR a."detail" LIKE '负责人由 %' OR a."detail" LIKE '添加了协作者 %' OR a."detail" LIKE '移除了协作者 %'))
        OR a."entityId" IN (SELECT value FROM json_each(?))
        OR a."userId" IN (SELECT value FROM json_each(?))
        OR ? = 1
        OR EXISTS (SELECT 1 FROM json_each(?) j WHERE instr(lower(COALESCE(a."detail", '')), j.value) > 0)`,
    JSON.stringify(hiddenIds),
    JSON.stringify(hiddenIds),
    scanAll ? 1 : 0,
    JSON.stringify([...new Set(runs.filter(Boolean))]),
  );
  const out = new Set<string>();
  if (!candidates.length) return out;
  const idSet = new Set(hiddenIds);
  const visibleBotIds = new Set(visibleBots.map((b) => b.id));
  const sessionIds = [...new Set(candidates.filter((r) => r.entityType === "orca_session").map((r) => r.entityId))];
  const visibleSessionIds = new Set<string>();
  for (let i = 0; i < sessionIds.length; i += 500) {
    const sessions = await client.orcaSession.findMany({
      where: { id: { in: sessionIds.slice(i, i + 500) } },
      select: { id: true, botId: true, host: { select: { node: { select: { createdById: true } } } } },
    });
    for (const s of sessions) if (s.botId ? visibleBotIds.has(s.botId) : s.host.node.createdById === viewer.id) visibleSessionIds.add(s.id);
  }
  const visibleMountIds = new Set((await client.projectOrcaBot.findMany({ where: { bot: accessibleBotWhere(viewer.id) }, select: { id: true } })).map((m) => m.id));
  const botExclusive = (r: { entityType: string; action: string }) =>
    ["orca_bot", "orca_project_bot_member"].includes(r.entityType) || ORCA_BOT_MEMBER_AUDIT_ACTIONS.includes(r.action) || (r.entityType === "orca_command" && r.action === "bot_start_topic");
  for (const r of candidates) {
    if (botExclusive(r) && !visibleBotIds.has(r.entityId)) out.add(r.id);
    else if (r.entityType === "orca_project_bot" && !ORCA_PROJECT_BOT_SHARED_ACTIONS.includes(r.action) && !(r.action === "toggle_project_im" && visibleMountIds.has(r.entityId))) out.add(r.id);
    else if (r.entityType === "orca_session" && !visibleSessionIds.has(r.entityId)) out.add(r.id);
    else if (idSet.has(r.entityId) || (r.userId && idSet.has(r.userId))) out.add(r.id);
    else if (r.detail && !(r.entityType === "task" && activitySlots(r.detail).length > 0)) {
      let text = lower(r.detail);
      for (const name of visibleNames) text = text.split(name).join("\u0000");
      if (hiddenIds.some((id) => text.includes(lower(id))) || nameMatchers.some((re) => re.test(text))) out.add(r.id);
    }
  }
  // 指派 / 协作动态的人名槽位只按任务动态的结构化判定（指派留痕里的虚拟用户、无留痕旧动态的槽位名；同名真人 / 有权 Bot 保留），
  // 不走上面的名称匹配：会被任务动态脱敏的行同样整条不可见
  const slotRows = candidates.filter((r) => r.entityType === "task" && !out.has(r.id) && activitySlots(r.detail).length > 0);
  for (let i = 0; i < slotRows.length; i += 500) {
    const batch = slotRows.slice(i, i + 500);
    const task = await loadTaskActivityRedaction(client, viewer, { taskIds: batch.map((r) => r.entityId), details: batch.map((r) => r.detail) });
    for (const r of batch) if (task.redact(r.detail!, { taskId: r.entityId, id: r.id }) !== r.detail) out.add(r.id);
  }
  return out;
}

/**
 * SQLite 的 LIKE 只对 ASCII 字母不分大小写（Prisma 的 contains 也不转义 % / _，照通配符处理，只会多取）。把 s 小写后拆成「LIKE 判定与
 * JS 不分大小写比对（toLowerCase / 正则 iu 折叠）一致」的连续片段：有大小写之分的非 ASCII 字符（Ü / ü…）、会被非 ASCII 字符小写或折叠
 * 命中的 ASCII 字母（İ → i、K → k、ſ → s）、İ 小写后带出的 U+0307，以及 separators 里的字符都是分隔。文本按 JS 不分大小写含 s ⇒
 * 每个片段都出现在文本里（ASCII 部分不分大小写），所以按片段预筛始终是超集；一个片段都没有时返回空数组（无法用 LIKE 预筛）
 */
export function likeSafeRuns(s: string, separators = ""): string[] {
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
