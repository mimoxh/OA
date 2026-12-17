"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import type { CurrentUser } from "@/lib/auth/dal";
import { parseInput } from "@/lib/oa/validate";
import { audit } from "@/lib/services/notify";
import {
  createAgent,
  createAgentSchema,
  createHermesProfile,
  createHermesProfileSchema,
  createProvider,
  createProviderSchema,
  deleteAgent,
  deleteHermesProfile,
  deleteProvider,
  discoverHermesProfiles,
  discoverHermesProfilesSchema,
  setAgentEnabled,
  testHermesProfile,
  testHermesProfileSchema,
  testProvider,
  testProviderSchema,
  updateAgent,
  updateAgentSchema,
  updateHermesProfile,
  updateHermesProfileSchema,
  updateProvider,
  updateProviderSchema,
} from "@/lib/ai/admin";
import { canManageSharedAi, canUseAi } from "@/lib/ai/visibility";
import { hermesProfileConfigDir } from "@/lib/ai/hermes";
import { openHermesProfileChat } from "@/lib/ai/hermes-chat";
import {
  createHermesPairTokenSchema,
  getHermesPairTokenStatus,
  issueHermesPairToken,
  revokeHermesPairToken,
} from "@/lib/ai/hermes-pair";
import { issueMcpCredential, mcpEndpoint, revokeMcpCredential, revokeMcpProfileGrants, setMcpCredentialEnabled } from "@/lib/ai/mcp";
import { loadPushConfigView, savePushConfig, type PushConfigInput } from "@/lib/ai/hermes-push";
import { hermesMcpConfigSnippet, MCP_KEY_ENV } from "@/lib/ai/shared";
import {
  capabilityModelListSchema,
  setModelDefault,
  setModelDefaultSchema,
  syncProviderCapabilityModels,
  testCapabilityModel,
  testCapabilityModelSchema,
  type CapabilityModelEntryInput,
} from "@/lib/ai/model-registry";
import { AI_CAPABILITY_LABELS } from "@/lib/ai/model-capabilities";
import { agentAuditDetail as agentDetail, providerAuditDetail as providerDetail } from "@/lib/ai/shared";

const id = z.string().min(1);

function revalidate() {
  revalidatePath("/settings/ai");
  revalidatePath("/settings/bots");
  revalidatePath("/contacts");
  revalidatePath("/messages", "layout");
}

/** 具体能否操作某个服务 / Agent 由 lib/ai/admin 按创建者与 settings:ai 判断，这里只拦截完全无 AI 权限的成员 */
function requireAi(user: CurrentUser) {
  if (!canUseAi(user) && !canManageSharedAi(user)) throw new Error("没有权限执行该操作");
}

// ── 模型服务（API Key 只写不读；审计日志只记录名称，不记录地址与密钥） ──

/** 语音识别 / 嵌入 / 重排序模型随模型服务一起保存；不传表示不修改 */
type CapabilityModelsInput = { capabilityModels?: CapabilityModelEntryInput[] };

export async function createAiProviderAction(input: z.input<typeof createProviderSchema> & CapabilityModelsInput) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(createProviderSchema, input);
    const extra = input.capabilityModels === undefined ? undefined : parseInput(capabilityModelListSchema, input.capabilityModels);
    const p = await db.$transaction(async (tx) => {
      const created = await createProvider(tx, user, v);
      if (extra?.length) await syncProviderCapabilityModels(tx, user, created.id, extra);
      return created;
    });
    await audit(db, { entityType: "ai_provider", entityId: p.id, action: "create", detail: providerDetail(p), userId: user.id });
    revalidate();
    return { id: p.id };
  });
}

export async function updateAiProviderAction(input: z.input<typeof updateProviderSchema> & CapabilityModelsInput) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(updateProviderSchema, input);
    const extra = input.capabilityModels === undefined ? undefined : parseInput(capabilityModelListSchema, input.capabilityModels);
    const p = await db.$transaction(async (tx) => {
      const updated = await updateProvider(tx, user, v);
      if (extra) await syncProviderCapabilityModels(tx, user, updated.id, extra);
      return updated;
    });
    const keyChange = v.clearApiKey ? "，清除 API Key" : v.apiKey?.trim() ? "，更新 API Key" : "";
    await audit(db, { entityType: "ai_provider", entityId: p.id, action: "update", detail: `${providerDetail(p)}${keyChange}`, userId: user.id });
    revalidate();
  });
}

export async function deleteAiProviderAction(providerId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const p = await deleteProvider(db, user, parseInput(id, providerId));
    await audit(db, { entityType: "ai_provider", entityId: p.id, action: "delete", detail: providerDetail(p), userId: user.id });
    revalidate();
  });
}

/** 测试连接并拉取模型列表；结果不含 API Key */
export async function testAiProviderAction(input: z.input<typeof testProviderSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    return testProvider(db, user, parseInput(testProviderSchema, input));
  });
}

// ── 语音识别 / 嵌入 / 重排序：默认模型与测试 ──

/** 系统默认需要 settings:ai 且只能选系统级服务的模型；个人偏好只影响本人 */
export async function setAiModelDefaultAction(input: z.input<typeof setModelDefaultSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(setModelDefaultSchema, input);
    const d = await setModelDefault(db, user, v);
    if (v.scope === "SYSTEM") {
      const detail = `系统默认${AI_CAPABILITY_LABELS[v.capability]}模型${d ? "已设置" : "已清除"}`;
      await audit(db, { entityType: "ai_model_default", entityId: d?.id ?? v.capability, action: d ? "set" : "clear", detail, userId: user.id });
    }
    revalidatePath("/settings/ai");
  });
}

/** 测试语音识别 / 嵌入 / 重排序模型；结果不含 API Key */
export async function testAiCapabilityModelAction(input: z.input<typeof testCapabilityModelSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    return testCapabilityModel(db, user, parseInput(testCapabilityModelSchema, input));
  });
}

// ── Hermes 连接下的 profile ──

export async function createHermesProfileAction(input: z.input<typeof createHermesProfileSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(createHermesProfileSchema, input);
    const p = await createHermesProfile(db, user, v);
    await audit(db, { entityType: "ai_provider", entityId: p.providerId, action: "create_profile", detail: `Hermes profile ${p.name}`, userId: user.id });
    revalidate();
    return { id: p.id, name: p.name };
  });
}

export async function updateHermesProfileAction(input: z.input<typeof updateHermesProfileSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(updateHermesProfileSchema, input);
    const p = await updateHermesProfile(db, user, v);
    await audit(db, { entityType: "ai_provider", entityId: p.providerId, action: "update_profile", detail: `Hermes profile ${p.name}`, userId: user.id });
    revalidate();
    return { id: p.id, name: p.name };
  });
}

export async function deleteHermesProfileAction(profileId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const p = await deleteHermesProfile(db, user, parseInput(id, profileId));
    await audit(db, { entityType: "ai_provider", entityId: p.providerId, action: "delete_profile", detail: `Hermes profile ${p.name}`, userId: user.id });
    revalidate();
  });
}

export async function testHermesProfileAction(input: z.input<typeof testHermesProfileSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    return testHermesProfile(db, user, parseInput(testHermesProfileSchema, input));
  });
}

export async function discoverHermesProfilesAction(input: z.input<typeof discoverHermesProfilesSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    return discoverHermesProfiles(db, user, parseInput(discoverHermesProfilesSchema, input));
  });
}

// ── Hermes 一键配对自动同步 ──

export async function createHermesPairTokenAction(input: z.input<typeof createHermesPairTokenSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    return issueHermesPairToken(db, user, parseInput(createHermesPairTokenSchema, input));
  });
}

export async function getHermesPairTokenStatusAction(tokenId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    return getHermesPairTokenStatus(db, user, parseInput(id, tokenId));
  });
}

export async function revokeHermesPairTokenAction(tokenId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    return revokeHermesPairToken(db, user, parseInput(id, tokenId));
  });
}

/** profile 卡片「建助手并开聊 / 去聊天」：复用可见助手或新建仅自己可见的默认助手，确保私聊后返回会话 ID 供跳转 */
export async function openHermesProfileChatAction(profileId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await db.$transaction((tx) => openHermesProfileChat(tx, user, parseInput(id, profileId)));
    revalidate();
    return r;
  });
}

// ── Agent ──

export async function createAiAgentAction(input: z.input<typeof createAgentSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(createAgentSchema, input);
    const a = await db.$transaction((tx) => createAgent(tx, user, v));
    await audit(db, { entityType: "ai_agent", entityId: a.id, action: "create", detail: agentDetail(v.name, a.visibility), userId: user.id });
    revalidate();
    return { id: a.id, botUserId: a.botUserId };
  });
}

export async function updateAiAgentAction(input: z.input<typeof updateAgentSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(updateAgentSchema, input);
    const a = await db.$transaction((tx) => updateAgent(tx, user, v));
    await audit(db, { entityType: "ai_agent", entityId: a.id, action: "update", detail: agentDetail(v.name, a.visibility), userId: user.id });
    revalidate();
  });
}

export async function setAiAgentEnabledAction(agentId: string, enabled: boolean) {
  return runAction(null, async (user) => {
    requireAi(user);
    const a = await db.$transaction((tx) => setAgentEnabled(tx, user, parseInput(id, agentId), !!enabled));
    await audit(db, { entityType: "ai_agent", entityId: a.id, action: enabled ? "enable" : "disable", detail: agentDetail(a.botUser.name, a.visibility), userId: user.id });
    revalidate();
  });
}

export async function deleteAiAgentAction(agentId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const a = await db.$transaction((tx) => deleteAgent(tx, user, parseInput(id, agentId)));
    await audit(db, { entityType: "ai_agent", entityId: a.id, action: "delete", detail: agentDetail(a.botUser.name, a.visibility), userId: user.id });
    revalidate();
  });
}

// ── Hermes MCP 接入（每个 profile 一把连接密钥；明文只在生成时返回一次；审计只记录 profile 名） ──

export type McpKeyReveal = {
  profileName: string;
  connectionName: string;
  /** 该 profile 的 Hermes 配置目录：~/.hermes/ 或 ~/.hermes/profiles/<name>/ */
  configDir: string;
  token: string;
  envLine: string;
  endpoint: string;
  snippet: string;
  rotated: boolean;
};

export async function issueMcpKeyAction(profileId: string) {
  return runAction(null, async (user): Promise<McpKeyReveal> => {
    requireAi(user);
    const r = await issueMcpCredential(db, user, parseInput(id, profileId));
    await audit(db, { entityType: "ai_mcp", entityId: r.profile.id, action: r.rotated ? "rotate_token" : "issue_key", detail: `Hermes profile ${r.profile.name}`, userId: user.id });
    revalidatePath("/settings/ai");
    const endpoint = mcpEndpoint();
    return {
      profileName: r.profile.name,
      connectionName: r.provider.name,
      configDir: hermesProfileConfigDir(r.profile.name),
      token: r.token,
      envLine: `${MCP_KEY_ENV}=${r.token}`,
      endpoint,
      snippet: hermesMcpConfigSnippet(endpoint),
      rotated: r.rotated,
    };
  });
}

export async function setMcpEnabledAction(profileId: string, enabled: boolean) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await setMcpCredentialEnabled(db, user, parseInput(id, profileId), !!enabled);
    await audit(db, { entityType: "ai_mcp", entityId: r.profile.id, action: enabled ? "enable" : "disable", detail: `Hermes profile ${r.profile.name}`, userId: user.id });
    revalidatePath("/settings/ai");
  });
}

export async function revokeMcpKeyAction(profileId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await revokeMcpCredential(db, user, parseInput(id, profileId));
    await audit(db, { entityType: "ai_mcp", entityId: r.profile.id, action: "revoke", detail: `Hermes profile ${r.profile.name}，撤销 ${r.grants} 个会话授权`, userId: user.id });
    revalidatePath("/settings/ai");
  });
}

export async function revokeMcpGrantsAction(profileId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await revokeMcpProfileGrants(db, user, parseInput(id, profileId));
    await audit(db, { entityType: "ai_mcp", entityId: r.profile.id, action: "revoke_grants", detail: `Hermes profile ${r.profile.name}，${r.grants} 个`, userId: user.id });
    revalidatePath("/settings/ai");
    return { count: r.grants };
  });
}

// ── Hermes 主动推送（可管理性与连接密钥一致：系统级 settings:ai，个人连接仅创建者本人；审计在 lib 内记录） ──

export async function getHermesPushConfigAction(profileId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    return loadPushConfigView(db, user, parseInput(id, profileId));
  });
}

export async function saveHermesPushConfigAction(profileId: string, input: PushConfigInput) {
  return runAction(null, async (user) => {
    requireAi(user);
    // 保存时可能把发言助手拉进白名单群：runAction 的实时缓冲在写库完成后再下发群消息与会话刷新事件
    const r = await savePushConfig(db, user, parseInput(id, profileId), input);
    revalidate();
    return r;
  });
}
