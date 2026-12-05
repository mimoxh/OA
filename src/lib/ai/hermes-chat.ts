/**
 * Hermes profile 的「默认助手 + 私聊会话」（一键同步与 profile 卡片「建助手并开聊 / 去聊天」共用；不依赖 next/*）。
 *
 * 幂等口径：以「操作者可见、绑定该 profile 的助手」为准——已有（含已停用）就沿用，不再新建；
 * 私聊沿用 getOrCreateDirect 的 directKey 唯一约束，重复调用只返回同一个会话。
 * 权限边界：个人连接只能建 PRIVATE 助手；ALL 只允许系统级连接且操作者有 settings:ai；系统级连接上新建助手（任何可见范围）
 * 同样只有 settings:ai 可以，普通成员只能复用对其开放的助手（去聊天）；
 * 创建本身仍走 createAgent 的全部校验（服务可用性、profile 启用状态、可见范围、助手绑定规则）。
 */
import type { AiAgentVisibility } from "./shared";
import type { AiHermesProfile, AiProvider } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { getOrCreateDirect } from "@/lib/im/service";
import { PALETTE } from "@/lib/oa/types";
import { audit } from "@/lib/services/notify";
import { AiAdminError, canBindAgentProvider, canManageProvider, createAgent, createAgentSchema } from "./admin";
import { isDefaultHermesProfile } from "./hermes";
import { AI_DEFAULT_AGENT_TOOLS, AI_SYSTEM_PROVIDER_ADMIN_ONLY, agentAuditDetail } from "./shared";
import { visibleProfileAgents, type ProfileChatAgent } from "./hermes-profile-agents";
import { canManageSharedAi, canUseAi, type AiViewer } from "./visibility";

export const HERMES_AUTO_AGENT_VISIBILITIES = ["PRIVATE", "ALL"] as const;
export type HermesAutoAgentVisibility = (typeof HERMES_AUTO_AGENT_VISIBILITIES)[number];

const AGENT_NAME_MAX = 30;
const NOT_FOUND_PROFILE = "Hermes profile 不存在或无权访问";

/** 本人的助手与所有共享助手的名称：新建默认助手时避开重名 */
export async function takenAgentNames(client: DbClient, viewer: AiViewer): Promise<Set<string>> {
  const rows = await client.aiAgent.findMany({
    where: { OR: [{ createdById: viewer.id }, { visibility: { in: ["ALL", "ROLES"] } }] },
    select: { botUser: { select: { name: true } } },
  });
  return new Set(rows.map((a) => a.botUser.name));
}

/** 个人连接一律收窄为 PRIVATE；ALL 只给系统级连接且操作者可管理共享 Agent */
export function resolveAutoAgentVisibility(
  provider: Pick<AiProvider, "scope">,
  viewer: Pick<AiViewer, "permissions">,
  wanted: string | null | undefined,
): HermesAutoAgentVisibility {
  return wanted === "ALL" && provider.scope === "SYSTEM" && canManageSharedAi(viewer) ? "ALL" : "PRIVATE";
}

const clip = (s: string) => Array.from(s.trim()).slice(0, AGENT_NAME_MAX).join("").trim();

/**
 * 默认助手名：default profile 用连接名（空则 Hermes），命名 profile 用 profile 名；
 * 重名时依次尝试「连接名 · profile 名」与带序号的名字。会把选中的名字写回 taken。
 */
export function pickDefaultAgentName(connectionName: string, profileName: string, taken: Set<string>): string {
  const conn = connectionName.trim() || "Hermes";
  const primary = clip(isDefaultHermesProfile(profileName) ? conn : profileName);
  const candidates = [primary, clip(`${conn} · ${profileName}`)];
  let name = candidates.find((c) => c && !taken.has(c));
  for (let i = 2; !name; i++) {
    const suffix = ` ${i}`;
    const head = Array.from(primary).slice(0, AGENT_NAME_MAX - suffix.length).join("");
    if (!taken.has(head + suffix)) name = head + suffix;
  }
  taken.add(name);
  return name;
}

function avatarColorFor(seed: string): string {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** 确保操作者与机器人之间有单聊；被操作者从列表中移除（hidden）的会话重新显示 */
export async function ensureDirectChat(client: DbClient, userId: string, botUserId: string): Promise<{ conversationId: string; created: boolean }> {
  const directKey = [userId, botUserId].sort().join(":");
  const before = await client.conversation.findUnique({ where: { directKey }, select: { id: true } });
  const conv = await getOrCreateDirect(client, userId, botUserId);
  await client.conversationMember.updateMany({ where: { conversationId: conv.id, userId, hidden: true }, data: { hidden: false } });
  return { conversationId: conv.id, created: !before };
}

export type ProfileChatStatus = "created" | "reused" | "skipped";

export type ProfileChatResult = {
  profileName: string;
  status: ProfileChatStatus;
  agentName: string | null;
  visibility: AiAgentVisibility | null;
  /** 操作者与该助手的单聊；助手停用或被跳过时为 null */
  conversationId: string | null;
  dmCreated: boolean;
  reason: string | null;
};

type ProfileWithConnection = Pick<AiHermesProfile, "id" | "name" | "enabled"> & { provider: Pick<AiProvider, "id" | "name" | "scope" | "createdById" | "enabled"> };

/**
 * 为一个 profile 确保「默认助手 + 操作者私聊」。调用方负责事务与启用状态的前置判断；
 * existing 传入预先查好的可见助手（批量同步时避免逐个查询），taken 为已占用的助手名（会被更新）。
 */
export async function ensureProfileChat(
  client: DbClient,
  viewer: AiViewer,
  input: {
    profile: ProfileWithConnection;
    visibility: HermesAutoAgentVisibility;
    existing?: ProfileChatAgent[];
    taken?: Set<string>;
    auditSource: string;
  },
): Promise<ProfileChatResult> {
  const { profile } = input;
  const base = { profileName: profile.name, dmCreated: false, conversationId: null, reason: null } as const;
  if (!canUseAi(viewer)) return { ...base, status: "skipped", agentName: null, visibility: null, reason: "没有 AI 助手使用权限（ai:use），未创建助手" };
  const existing = input.existing ?? (await visibleProfileAgents(client, viewer, [profile.id])).get(profile.id) ?? [];
  const pick = existing[0];
  if (pick) {
    if (!pick.enabled) return { ...base, status: "reused", agentName: pick.name, visibility: pick.visibility, reason: "助手已停用，未建立聊天框（可在「Agent」页启用）" };
    const dm = await ensureDirectChat(client, viewer.id, pick.botUserId);
    return { ...base, status: "reused", agentName: pick.name, visibility: pick.visibility, conversationId: dm.conversationId, dmCreated: dm.created };
  }

  // 没有可复用的助手时才新建：系统级连接只有 AI 管理员可以（批量同步时跳过并说明原因，不让整批失败）
  if (!canBindAgentProvider(profile.provider, viewer)) return { ...base, status: "skipped", agentName: null, visibility: null, reason: AI_SYSTEM_PROVIDER_ADMIN_ONLY };
  const visibility = resolveAutoAgentVisibility(profile.provider, viewer, input.visibility);
  const taken = input.taken ?? (await takenAgentNames(client, viewer));
  const name = pickDefaultAgentName(profile.provider.name, profile.name, taken);
  const agent = await createAgent(
    client,
    viewer,
    createAgentSchema.parse({
      name,
      avatarColor: avatarColorFor(`${profile.provider.id}:${profile.name}`),
      providerId: profile.provider.id,
      hermesProfileId: profile.id,
      enabledTools: AI_DEFAULT_AGENT_TOOLS,
      visibility,
      enabled: true,
    }),
  );
  await audit(client, { entityType: "ai_agent", entityId: agent.id, action: "create", detail: `${agentAuditDetail(name, visibility)}（${input.auditSource}）`, userId: viewer.id });
  const dm = await ensureDirectChat(client, viewer.id, agent.botUserId);
  return { ...base, status: "created", agentName: name, visibility, conversationId: dm.conversationId, dmCreated: dm.created };
}

/** 「去聊天」口径：本人的个人连接；系统级连接对管理员全部可见，对普通成员仅启用中的可见（只能复用对其开放的助手，不能新建） */
function canSeeConnection(provider: Pick<AiProvider, "scope" | "createdById" | "enabled">, viewer: AiViewer): boolean {
  if (provider.scope === "SYSTEM") return canManageSharedAi(viewer) || (canUseAi(viewer) && provider.enabled);
  return canManageProvider(provider, viewer);
}

export type OpenProfileChatResult = { conversationId: string; agentName: string; created: boolean };

/**
 * profile 卡片「建助手并开聊 / 去聊天」：已有可见助手直接复用，否则新建一个仅自己可见的默认助手；
 * 然后确保私聊会话并返回会话 ID（前端直接跳转）。新建要求操作者可绑定该连接：普通成员在系统级连接上直接 403。
 */
export async function openHermesProfileChat(client: DbClient, viewer: AiViewer, profileId: string): Promise<OpenProfileChatResult> {
  const profile = await client.aiHermesProfile.findUnique({ where: { id: profileId }, include: { provider: true } });
  if (!profile || profile.provider.kind !== "HERMES" || !canSeeConnection(profile.provider, viewer)) throw new Error(NOT_FOUND_PROFILE);
  if (!canUseAi(viewer)) throw new Error("没有 AI 助手使用权限（ai:use），无法开聊");
  if (!profile.provider.enabled) throw new Error("该 Hermes 连接已停用，请先启用连接后再开聊");
  if (!profile.enabled) throw new Error("该 profile 已停用，请先启用后再开聊");
  const existing = (await visibleProfileAgents(client, viewer, [profile.id])).get(profile.id) ?? [];
  if (!existing.length && !canBindAgentProvider(profile.provider, viewer)) throw new AiAdminError(AI_SYSTEM_PROVIDER_ADMIN_ONLY, 403, "system_provider_admin_only");
  const r = await ensureProfileChat(client, viewer, { profile, visibility: "PRIVATE", existing, auditSource: "profile 一键开聊" });
  if (!r.conversationId || !r.agentName) throw new Error(r.reason ?? "无法建立聊天");
  return { conversationId: r.conversationId, agentName: r.agentName, created: r.status === "created" };
}
