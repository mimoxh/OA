/**
 * Orca v5 严格按用户所有权模型（不依赖 next/*）：
 * 桥节点及其下一切资产仅对接入人（OrcaBridgeNode.createdById）可见；
 * orca:admin / 超管不再有他人资产可见性，唯一例外是 Bot 授权（OrcaBotGrant，开放该 Bot 的会话/事项写）与既有项目共享成员投影。
 */
import "server-only";
import { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { assertOrcaPluginEnabled, OrcaPluginError, recordOrcaDeniedAudit, type OrcaActor } from "./guard";
import type { VisibleBotIds } from "./visible-bot-shared";

export type OrcaScope = {
  userId: string;
  ownedNodeIds: Set<string>;
  ownedHostIds: Set<string>;
  ownedInstanceIds: Set<string>;
  ownedBotIds: Set<string>;
  grantedBotIds: Set<string>;
  /** 可见 Bot 全集（所有 ∪ 被授权）；visibleBotId / visibleBotName 只认这份签发过的集合 */
  botIds: VisibleBotIds;
};

/** 唯一的 VisibleBotIds 签发点：只在本文件内、对已做过能力判定的 id 调用 */
function mintVisibleBotIds(ids: Iterable<string>): VisibleBotIds {
  return new Set(ids) as ReadonlySet<string> as VisibleBotIds;
}

export const NO_VISIBLE_BOTS: VisibleBotIds = mintVisibleBotIds([]);

/** 已带 ACL 字段（orcaBotAclSelect）的 Bot 行里，viewer 能 view 的那部分 */
export function visibleBotIdsOf(rows: readonly (OrcaBotAclRow & { id: string })[], viewerId: string): VisibleBotIds {
  return mintVisibleBotIds(rows.filter((b) => hasBotCapability(b, viewerId, "view")).map((b) => b.id));
}

/** viewer 能 view 的 Bot id；给出 botIds 时只在其中判定（不检查插件开关，由调用方负责） */
export async function loadVisibleBotIds(client: DbClient, viewerId: string, botIds?: readonly string[]): Promise<VisibleBotIds> {
  if (botIds && !botIds.length) return NO_VISIBLE_BOTS;
  const rows = await client.orcaBot.findMany({
    where: botIds ? { AND: [{ id: { in: [...new Set(botIds)] } }, accessibleBotWhere(viewerId)] } : accessibleBotWhere(viewerId),
    select: { id: true },
  });
  return mintVisibleBotIds(rows.map((r) => r.id));
}

/** 一次性解析用户的 Orca 所有权范围（节点 → 主机 / 实例 / Bot 全集 + 被授权 Bot） */
export async function resolveOrcaScope(client: DbClient, user: { id: string }): Promise<OrcaScope> {
  const nodes = await client.orcaBridgeNode.findMany({ where: { createdById: user.id }, select: { id: true } });
  const ownedNodeIds = new Set(nodes.map((n) => n.id));
  const ownedHostIds = new Set<string>();
  const ownedInstanceIds = new Set<string>();
  const ownedBotIds = new Set<string>();
  if (ownedNodeIds.size) {
    const hosts = await client.orcaHost.findMany({ where: { nodeId: { in: [...ownedNodeIds] } }, select: { id: true } });
    for (const h of hosts) ownedHostIds.add(h.id);
    const instances = await client.orcaInstance.findMany({
      where: { OR: [{ nodeId: { in: [...ownedNodeIds] } }, { nodeId: null, legacyHostId: { in: [...ownedHostIds] } }] },
      select: { id: true },
    });
    for (const i of instances) ownedInstanceIds.add(i.id);
  }
  // ownerUserId 是权威归属，不能因节点归属数据缺失而漏算；历史 null owner 则由 ownedBotWhere 回退到节点接入人
  const bots = await client.orcaBot.findMany({ where: ownedBotWhere(user.id), select: { id: true } });
  for (const b of bots) ownedBotIds.add(b.id);
  const grants = await client.orcaBotGrant.findMany({ where: { granteeUserId: user.id }, select: { botId: true } });
  const grantedBotIds = new Set(grants.map((g) => g.botId).filter((id) => !ownedBotIds.has(id)));
  return {
    userId: user.id,
    ownedNodeIds,
    ownedHostIds,
    ownedInstanceIds,
    ownedBotIds,
    grantedBotIds,
    botIds: mintVisibleBotIds([...ownedBotIds, ...grantedBotIds]),
  };
}

/** 兼容别名：解析所有权范围 */
export const loadOwnershipScope = resolveOrcaScope;

/** v5 #12：Orca 原生群组的群会话（chatKind = "group"）；其实时更新只推给 Bot 所有者（原生群聊只有所有者可见） */
export function isOrcaGroupSession(s: { chatKind?: string | null }): boolean {
  return s.chatKind === "group";
}

/** 私有会话可见性：host 所有权只覆盖无 Bot 会话；Bot 会话只跟随 Bot 访问权。 */
export function privateSessionOr(scope: OrcaScope): Prisma.OrcaSessionWhereInput[] {
  const out: Prisma.OrcaSessionWhereInput[] = [];
  if (scope.ownedHostIds.size) out.push({ hostId: { in: [...scope.ownedHostIds] }, botId: null });
  if (scope.botIds.size) out.push({ botId: { in: [...scope.botIds] } });
  return out;
}

export function canSeePrivateSession(scope: OrcaScope, s: { hostId: string | null; botId: string | null }): boolean {
  if (s.botId) return scope.botIds.has(s.botId);
  return !!s.hostId && scope.ownedHostIds.has(s.hostId);
}

/**
 * 会话投影的统一可见性：私有可见（无 Bot 会话跟随主机所有权，Bot 会话只跟随 Bot 访问权），
 * 或已通过项目共享对当前用户开放（sharedProjectId 属于其可见项目）。
 * 所有把会话投影到工作树 / 逻辑项目 / 总览 / Worker 的读取端都必须用这同一条件。
 */
export function canSeeSessionProjection(
  scope: OrcaScope | null | undefined,
  sharedProjectIds: ReadonlySet<string> | null | undefined,
  s: { hostId: string | null; botId: string | null; sharedProjectId?: string | null },
): boolean {
  if (scope && canSeePrivateSession(scope, s)) return true;
  return !!s.sharedProjectId && sharedProjectIds?.has(s.sharedProjectId) === true;
}

export function ownsSessionRow(scope: OrcaScope, s: { hostId: string | null; botId: string | null }): boolean {
  if (s.botId) return scope.ownedBotIds.has(s.botId);
  return !!s.hostId && scope.ownedHostIds.has(s.hostId);
}

export function ownedNodeWhere(userId: string): Prisma.OrcaBridgeNodeWhereInput {
  return { createdById: userId };
}

export function ownedHostWhere(userId: string): Prisma.OrcaHostWhereInput {
  return { node: { createdById: userId } };
}

export function ownedBotWhere(userId: string): Prisma.OrcaBotWhereInput {
  return { OR: [{ ownerUserId: userId }, { ownerUserId: null, host: { node: { createdById: userId } } }] };
}

// ───────────── Bot 能力判定（v5 #2：唯一实现，各入口一律经这里，不得自行拼所有权条件；超管无任何例外） ─────────────

/**
 * view：看到 Bot（通讯录、消息、搜索、选人器、项目成员、审计、实时推送接收资格）；
 * use：聊天、派任务、进项目、设负责人 / 协作人、处理拍板卡；
 * manage：切换基座 / 模型 / 思考强度；
 * grant：增删改授权（仅所有者，被授权人不能转授）。
 */
export type OrcaBotCapability = "view" | "use" | "manage" | "grant";

/** 授权级别：USE = view + use；MANAGE = view + use + manage。grant 永远只属于所有者（不能转授） */
export type OrcaBotGrantLevel = "USE" | "MANAGE";
export const ORCA_BOT_GRANT_LEVELS: readonly OrcaBotGrantLevel[] = ["USE", "MANAGE"];

const OWNER_CAPABILITIES: readonly OrcaBotCapability[] = ["view", "use", "manage", "grant"];
const GRANT_LEVEL_CAPABILITIES: Record<OrcaBotGrantLevel, readonly OrcaBotCapability[]> = {
  USE: ["view", "use"],
  MANAGE: ["view", "use", "manage"],
};

/** 存量 / 未知取值按 MANAGE 解读（迁移前的授权保持原有能力） */
export function normalizeOrcaBotGrantLevel(level: string | null | undefined): OrcaBotGrantLevel {
  return level === "USE" ? "USE" : "MANAGE";
}

/** 能力判定所需的 Bot 行形状：所有者（ownerUserId ?? 节点接入人）+ 授权行 */
export type OrcaBotAclRow = {
  ownerUserId?: string | null;
  host?: { node?: { createdById: string | null } | null } | null;
  grants: { granteeUserId: string; level?: string | null }[];
};

/** 读取能力判定所需字段；viewerIds 给出时只取这些人的授权行 */
export function orcaBotAclSelect(viewerIds?: readonly string[]) {
  return {
    ownerUserId: true,
    host: { select: { node: { select: { createdById: true } } } },
    grants: { where: viewerIds ? { granteeUserId: { in: [...viewerIds] } } : {}, select: { granteeUserId: true, level: true } },
  } satisfies Prisma.OrcaBotSelect;
}

/** 某人对某 Bot 的能力集合（Bot 不存在 → 空集） */
export function orcaBotCapabilitiesOf(bot: OrcaBotAclRow | null | undefined, userId: string): ReadonlySet<OrcaBotCapability> {
  if (!bot) return new Set();
  if (isBotOwner(bot, { id: userId })) return new Set(OWNER_CAPABILITIES);
  const grant = bot.grants.find((g) => g.granteeUserId === userId);
  return new Set(grant ? GRANT_LEVEL_CAPABILITIES[normalizeOrcaBotGrantLevel(grant.level)] : []);
}

export function hasBotCapability(bot: OrcaBotAclRow | null | undefined, userId: string, capability: OrcaBotCapability): boolean {
  return orcaBotCapabilitiesOf(bot, userId).has(capability);
}

/** 授权行上「被授权人拥有该能力」的条件 */
function granteeCapabilityWhere(userId: string, capability: OrcaBotCapability): Prisma.OrcaBotGrantWhereInput | null {
  if (capability === "grant") return null;
  if (capability === "manage") return { granteeUserId: userId, NOT: { level: "USE" } };
  return { granteeUserId: userId };
}

/** 「userId 对 Bot 拥有该能力」的查询条件（列表 / 计数 / 关联过滤共用） */
export function orcaBotCapabilityWhere(userId: string, capability: OrcaBotCapability): Prisma.OrcaBotWhereInput {
  const grant = granteeCapabilityWhere(userId, capability);
  return grant ? { OR: [ownedBotWhere(userId), { grants: { some: grant } }] } : ownedBotWhere(userId);
}

/** 可见（view）Bot 的查询条件 */
export function accessibleBotWhere(userId: string): Prisma.OrcaBotWhereInput {
  return orcaBotCapabilityWhere(userId, "view");
}

/** Orca 虚拟执行者 User 行的可见性过滤：仅当查看者可访问对应 Bot（所有者或被授权人）时该行才存在 */
export function orcaVirtualUserWhere(viewerId: string): Prisma.UserWhereInput {
  return { isBot: true, active: true, orcaVirtualBot: { bot: accessibleBotWhere(viewerId) } };
}

/** 反查虚拟 User 对应的 Orca Bot */
export async function resolveOrcaBotForVirtualUser(client: DbClient, userId: string): Promise<{ botId: string } | null> {
  const row = await client.orcaBotVirtualUser.findUnique({ where: { userId }, select: { botId: true } });
  return row ? { botId: row.botId } : null;
}

/** 虚拟执行者可用性守卫：插件开启 + 查看者对该 Bot 有 use 能力（无超管旁路） */
export async function canUseOrcaVirtualUser(client: DbClient, viewer: { id: string }, virtualUserId: string): Promise<boolean> {
  const { isOrcaPluginEnabled } = await import("./guard");
  if (!(await isOrcaPluginEnabled(client))) return false;
  const resolved = await resolveOrcaBotForVirtualUser(client, virtualUserId);
  if (!resolved) return false;
  return hasOrcaBotCapability(client, viewer, resolved.botId, "use");
}

/**
 * v5 #12 Orca 原生群聊的唯一可见性判定：严格仅所有者本人（插件开关由调用方检查）。
 * 被授权人（即便对成员 Bot 有 use / manage）、超管、群主之外的任何人一律不可见，强行插入的成员行也不构成访问权。
 */
export function canAccessOrcaNativeGroup(group: { ownerUserId: string } | null | undefined, user: { id: string }): boolean {
  return !!group && group.ownerUserId === user.id;
}

/** Bot 的有效所有者：ownerUserId 优先；为空（历史数据未回填）时回退所在节点接入人 */
export function orcaBotOwnerId(bot: { ownerUserId?: string | null; host?: { node?: { createdById: string | null } | null } | null }): string | null {
  return bot.ownerUserId ?? bot.host?.node?.createdById ?? null;
}

/** ownerUserId 优先；为空（历史数据未回填）时回退所在节点接入人 */
export function isBotOwner(
  bot: { ownerUserId?: string | null; host?: { node?: { createdById: string | null } | null } | null },
  user: { id: string },
): boolean {
  if (!bot) return false;
  if (bot.ownerUserId !== undefined && bot.ownerUserId !== null) return bot.ownerUserId === user.id;
  return bot.host?.node?.createdById === user.id;
}

export async function hasOrcaBotCapability(client: DbClient, user: { id: string }, botId: string, capability: OrcaBotCapability): Promise<boolean> {
  const bot = await client.orcaBot.findUnique({ where: { id: botId }, select: orcaBotAclSelect([user.id]) });
  return hasBotCapability(bot, user.id, capability);
}

const CAPABILITY_DENIED_MESSAGE: Record<OrcaBotCapability, string> = {
  view: "Bot 不存在",
  use: "无权使用该 Bot",
  manage: "只有 Bot 所有者或管理级被授权人可以切换基座 / 模型 / 思考强度",
  grant: "仅 Bot 的添加人可执行此操作",
};

const CAPABILITY_DENIED_AUDIT: Record<OrcaBotCapability, string> = {
  view: "无权访问该 Bot",
  use: "无权使用该 Bot",
  manage: "无 Bot 管理权限",
  grant: "非 Bot 添加人",
};

export type OrcaBotCapabilityDenyOptions = {
  /** 看不到 Bot（或 Bot 不存在）时的响应：默认 404 not_found（不泄露存在性）；任务侧入口用 403 统一口径 */
  hidden?: { status: 403; message: string; auditText: string };
  /** 插件开关是否已由调用方检查过（默认在这里检查） */
  skipPluginCheck?: boolean;
};

/**
 * Bot 能力守卫：插件开启 → 看得到（否则 denied 审计 + 404，不泄露存在性）→ 拥有所需能力（否则 denied 审计 + 403）。
 * 每次拒绝恰好一条拒绝审计。通过后返回 visible：给 DTO 填这只 Bot 的 id / 名称时交给 visibleBotId / visibleBotName。
 */
export async function assertOrcaBotCapability(
  client: DbClient,
  user: OrcaActor,
  botId: string,
  capability: OrcaBotCapability,
  action: string,
  opts: OrcaBotCapabilityDenyOptions = {},
): Promise<{ bot: { id: string; ownerUserId: string | null }; isOwner: boolean; visible: VisibleBotIds }> {
  if (!opts.skipPluginCheck) await assertOrcaPluginEnabled(client);
  const bot = await client.orcaBot.findUnique({ where: { id: botId }, select: { id: true, ...orcaBotAclSelect([user.id]) } });
  const caps = orcaBotCapabilitiesOf(bot, user.id);
  if (!bot || !caps.has("view")) {
    if (opts.hidden) {
      await recordOrcaDeniedAudit(client, user, "orca_bot", botId, `越权操作被拦截：${opts.hidden.auditText}（${action}）`);
      throw new OrcaPluginError(403, "forbidden", opts.hidden.message);
    }
    await recordOrcaDeniedAudit(client, user, "orca_bot", botId, `越权访问被拦截：无权访问该 Bot（${action}）`);
    throw new OrcaPluginError(404, "not_found", "Bot 不存在");
  }
  if (!caps.has(capability)) {
    await recordOrcaDeniedAudit(client, user, "orca_bot", botId, `越权操作被拦截：${CAPABILITY_DENIED_AUDIT[capability]}（${action}）`);
    throw new OrcaPluginError(403, "forbidden", CAPABILITY_DENIED_MESSAGE[capability]);
  }
  return { bot: { id: bot.id, ownerUserId: bot.ownerUserId ?? null }, isOwner: caps.has("grant"), visible: mintVisibleBotIds([bot.id]) };
}

/** 任务侧拍板入口：事项所属 Bot 的 use 能力。无权 / Bot 不存在统一 403，不区分，记录拒绝审计 */
export async function assertOrcaItemBotAccess(client: DbClient, user: OrcaActor, botId: string, action: string): Promise<void> {
  await assertOrcaBotCapability(client, user, botId, "use", action, {
    skipPluginCheck: true,
    hidden: { status: 403, message: "无权访问该事项所属的 Bot，不能在任务里拍板", auditText: "无权访问事项所属 Bot" },
  });
}

/** Bot 所有权守卫（grant 能力）：不可见 → 404；可见但非所有者 → 403 */
export async function assertOrcaBotOwner(client: DbClient, user: OrcaActor, botId: string, action: string): Promise<{ bot: { id: string } }> {
  const { bot } = await assertOrcaBotCapability(client, user, botId, "grant", action);
  return { bot };
}

/** 一批 Bot 的实时事件受众：对任一 Bot 拥有该能力的在职真人（所有者 + 对应级别的被授权人），无超管旁路 */
export async function orcaBotsAudienceIds(client: DbClient, botIds: readonly string[], capability: OrcaBotCapability = "view"): Promise<string[]> {
  const ids = [...new Set(botIds.filter(Boolean))];
  if (!ids.length) return [];
  const bots = await client.orcaBot.findMany({ where: { id: { in: ids } }, select: orcaBotAclSelect() });
  const candidates = new Set<string>();
  for (const bot of bots) {
    for (const userId of [orcaBotOwnerId(bot), ...bot.grants.map((g) => g.granteeUserId)]) {
      if (userId && hasBotCapability(bot, userId, capability)) candidates.add(userId);
    }
  }
  if (!candidates.size) return [];
  const active = await client.user.findMany({ where: { id: { in: [...candidates] }, active: true, isBot: false }, select: { id: true } });
  return active.map((u) => u.id);
}

/** Bot 实时事件的受众（单个 Bot） */
export async function orcaBotAudienceIds(client: DbClient, botId: string, capability: OrcaBotCapability = "view"): Promise<string[]> {
  return orcaBotsAudienceIds(client, [botId], capability);
}

export async function assertOwnsNode(client: DbClient, user: OrcaActor, nodeId: string, action: string) {
  await assertOrcaPluginEnabled(client);
  const node = await client.orcaBridgeNode.findUnique({ where: { id: nodeId }, select: { id: true, createdById: true } });
  if (!node || node.createdById !== user.id) {
    await recordOrcaDeniedAudit(client, user, "orca_bridge", nodeId, `越权操作被拦截：非节点接入人（${action}）`);
    throw new OrcaPluginError(404, "not_found", "节点不存在");
  }
  return node;
}

export async function assertOwnsHost(client: DbClient, user: OrcaActor, hostId: string, action: string) {
  await assertOrcaPluginEnabled(client);
  const host = await client.orcaHost.findUnique({ where: { id: hostId }, select: { id: true, node: { select: { createdById: true } } } });
  if (!host || host.node?.createdById !== user.id) {
    await recordOrcaDeniedAudit(client, user, "orca_host", hostId, `越权操作被拦截：非主机所属节点接入人（${action}）`);
    throw new OrcaPluginError(404, "not_found", "主机不存在");
  }
  return host;
}

export async function assertOwnsInstance(client: DbClient, user: OrcaActor, instanceId: string, action: string) {
  await assertOrcaPluginEnabled(client);
  const instance = await client.orcaInstance.findUnique({ where: { id: instanceId }, select: { id: true, nodeId: true, legacyHostId: true } });
  let ownerId: string | null = null;
  if (instance?.nodeId) {
    ownerId = (await client.orcaBridgeNode.findUnique({ where: { id: instance.nodeId }, select: { createdById: true } }))?.createdById ?? null;
  } else if (instance?.legacyHostId) {
    ownerId = (await client.orcaHost.findUnique({ where: { id: instance.legacyHostId }, select: { node: { select: { createdById: true } } } }))?.node?.createdById ?? null;
  }
  if (!instance || ownerId !== user.id) {
    await recordOrcaDeniedAudit(client, user, "orca_instance", instanceId, `越权操作被拦截：非实例所属节点接入人（${action}）`);
    throw new OrcaPluginError(404, "not_found", "实例不存在");
  }
  return instance;
}

/** Bot 授权清单（仅所有者） */
export async function listOrcaBotGrants(client: DbClient, user: OrcaActor, botId: string) {
  await assertOrcaBotOwner(client, user, botId, "list_bot_grants");
  const rows = await client.orcaBotGrant.findMany({
    where: { botId },
    orderBy: { createdAt: "asc" },
    include: { grantee: { select: { id: true, name: true, avatarColor: true, title: true } } },
  });
  return rows.map((r) => ({
    userId: r.granteeUserId,
    name: r.grantee.name,
    avatarColor: r.grantee.avatarColor,
    title: r.grantee.title,
    level: normalizeOrcaBotGrantLevel(r.level),
    grantedAt: r.createdAt,
  }));
}

const GRANT_LEVEL_LABEL: Record<OrcaBotGrantLevel, string> = { USE: "使用", MANAGE: "管理" };

/**
 * 授予或调整 Bot 授权（仅所有者，被授权人不能转授；被授权人须为在职非 Bot 用户且非所有者本人；幂等 upsert）。
 * level 缺省为 MANAGE；只接受 USE / MANAGE。
 */
export async function grantOrcaBot(client: DbClient, user: OrcaActor, botId: string, granteeUserId: string, level: unknown = "MANAGE") {
  await assertOrcaBotOwner(client, user, botId, "grant_bot");
  if (level !== "USE" && level !== "MANAGE") throw new OrcaPluginError(400, "invalid_payload", "授权级别只能是 USE（使用）或 MANAGE（管理）");
  const bot = await client.orcaBot.findUniqueOrThrow({ where: { id: botId }, select: { name: true, ownerUserId: true } });
  if (granteeUserId === user.id) throw new OrcaPluginError(400, "invalid_payload", "不能授权给自己");
  const grantee = await client.user.findUnique({ where: { id: granteeUserId }, select: { id: true, active: true, isBot: true } });
  if (!grantee || !grantee.active || grantee.isBot) throw new OrcaPluginError(400, "invalid_payload", "被授权人必须是在职成员");
  await client.orcaBotGrant.upsert({
    where: { botId_granteeUserId: { botId, granteeUserId } },
    create: { botId, granteeUserId, grantedById: user.id, level },
    update: { grantedById: user.id, level },
  });
  await audit(client, {
    entityType: "orca_bot",
    entityId: botId,
    action: "grant",
    detail: `授权 ${granteeUserId} 以「${GRANT_LEVEL_LABEL[level]}」级别使用 Bot「${bot.name}」`,
    userId: user.id,
  });
  // v5 Phase 3：调整后的级别没有 use 能力时，他拉进普通群的这只 Bot 退出（现有 USE / MANAGE 都含 use，为级别扩展预留）
  if (!GRANT_LEVEL_CAPABILITIES[level].includes("use")) {
    const { cascadeGrantRevokedGroups } = await import("./group-bot-cascade");
    await cascadeGrantRevokedGroups(client, { botId, granteeUserId, actorId: user.id });
  }
  return { granted: true as const, level };
}

/** 收回授权（仅所有者）；提交后向被收回人推送实时事件使其界面即时移除该 Bot */
export async function revokeOrcaBotGrant(client: DbClient, user: OrcaActor, botId: string, granteeUserId: string) {
  await assertOrcaBotOwner(client, user, botId, "revoke_bot_grant");
  const bot = await client.orcaBot.findUniqueOrThrow({ where: { id: botId }, select: { name: true, virtualUserId: true } });
  await client.orcaBotGrant.deleteMany({ where: { botId, granteeUserId } });
  await audit(client, { entityType: "orca_bot", entityId: botId, action: "revoke_grant", detail: `收回 ${granteeUserId} 对 Bot「${bot.name}」的使用授权`, userId: user.id });
  // v5 #7：被收回授权的人引入的这只 Bot 退出那些项目（所有者本人引入的不受影响）
  const { cascadeGrantRevoked } = await import("./bot-member-cascade");
  await cascadeGrantRevoked(client, { botId, granteeUserId, actorId: user.id });
  // v5 Phase 3：他拉进普通群的这只 Bot 也一起退出
  const { cascadeGrantRevokedGroups } = await import("./group-bot-cascade");
  await cascadeGrantRevokedGroups(client, { botId, granteeUserId, actorId: user.id });
  try {
    const { hasRealtimeBuffer, queueEvent } = await import("@/lib/realtime/buffer");
    const event = { type: "orca.bot.revoked", botId, virtualUserId: bot.virtualUserId ?? null, at: new Date().toISOString() };
    if (hasRealtimeBuffer()) queueEvent([granteeUserId], event);
    else {
      const { publish } = await import("@/lib/realtime/publish");
      await publish([{ userIds: [granteeUserId], event }]);
    }
  } catch {
    // 实时推送失败不影响收回
  }
  return { revoked: true as const };
}

/** 无主（createdById 为空）历史节点：仅超管可见的极简清单 */
export async function listOrphanBridgeNodes(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client);
  const { isOrcaSuperAdmin } = await import("./guard");
  if (!isOrcaSuperAdmin(user)) return [];
  return client.orcaBridgeNode.findMany({
    where: { createdById: null },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, platform: true, createdAt: true },
  });
}

/** 认领无主节点（仅超管）：节点与其全部 Bot 归属认领人 */
export async function claimOrphanBridgeNode(client: DbClient, user: OrcaActor, nodeId: string) {
  await assertOrcaPluginEnabled(client);
  const { isOrcaSuperAdmin } = await import("./guard");
  if (!isOrcaSuperAdmin(user)) {
    await recordOrcaDeniedAudit(client, user, "orca_bridge", nodeId, "越权操作被拦截：非超管尝试认领无主节点（claim_orphan_node）");
    throw new OrcaPluginError(403, "forbidden", "仅超级管理员可认领无主节点");
  }
  const node = await client.orcaBridgeNode.findUnique({ where: { id: nodeId }, select: { id: true, name: true, createdById: true } });
  if (!node) throw new OrcaPluginError(404, "not_found", "节点不存在");
  if (node.createdById !== null) throw new OrcaPluginError(409, "already_claimed", "该节点已有接入人");
  const { withOrcaTransaction } = await import("./v3/tx");
  await withOrcaTransaction(client, async (tx) => {
    const claimed = await tx.orcaBridgeNode.updateMany({ where: { id: nodeId, createdById: null }, data: { createdById: user.id } });
    if (claimed.count !== 1) throw new OrcaPluginError(409, "already_claimed", "该节点已被认领");
    await tx.orcaBot.updateMany({ where: { host: { nodeId }, ownerUserId: null }, data: { ownerUserId: user.id } });
  });
  await audit(client, { entityType: "orca_bridge", entityId: nodeId, action: "claim_orphan_node", detail: `认领无主节点「${node.name}」`, userId: user.id });
  return { claimed: true as const };
}
