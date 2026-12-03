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
  createProvider,
  createProviderSchema,
  deleteAgent,
  deleteProvider,
  setAgentEnabled,
  testProvider,
  testProviderSchema,
  updateAgent,
  updateAgentSchema,
  updateProvider,
  updateProviderSchema,
} from "@/lib/ai/admin";
import { canManageSharedAi, canUseAi } from "@/lib/ai/visibility";
import { issueMcpCredential, mcpEndpoint, revokeMcpCredential, revokeMcpProviderGrants, setMcpCredentialEnabled } from "@/lib/ai/mcp";
import { hermesMcpConfigSnippet, MCP_KEY_ENV } from "@/lib/ai/shared";
import { agentAuditDetail as agentDetail, providerAuditDetail as providerDetail } from "@/lib/ai/shared";

const id = z.string().min(1);

function revalidate() {
  revalidatePath("/settings/ai");
  revalidatePath("/contacts");
  revalidatePath("/messages", "layout");
}

/** 具体能否操作某个服务 / Agent 由 lib/ai/admin 按创建者与 settings:ai 判断，这里只拦截完全无 AI 权限的成员 */
function requireAi(user: CurrentUser) {
  if (!canUseAi(user) && !canManageSharedAi(user)) throw new Error("没有权限执行该操作");
}

// ── 模型服务（API Key 只写不读；审计日志只记录名称，不记录地址与密钥） ──

export async function createAiProviderAction(input: z.input<typeof createProviderSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(createProviderSchema, input);
    const p = await createProvider(db, user, v);
    await audit(db, { entityType: "ai_provider", entityId: p.id, action: "create", detail: providerDetail(p), userId: user.id });
    revalidate();
    return { id: p.id };
  });
}

export async function updateAiProviderAction(input: z.input<typeof updateProviderSchema>) {
  return runAction(null, async (user) => {
    requireAi(user);
    const v = parseInput(updateProviderSchema, input);
    const p = await updateProvider(db, user, v);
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

// ── Hermes MCP 接入（连接密钥只在生成时返回一次；审计只记录服务名称，不记录密钥） ──

export type McpKeyReveal = { providerName: string; token: string; envLine: string; endpoint: string; snippet: string; rotated: boolean };

export async function issueMcpKeyAction(providerId: string) {
  return runAction(null, async (user): Promise<McpKeyReveal> => {
    requireAi(user);
    const r = await issueMcpCredential(db, user, parseInput(id, providerId));
    await audit(db, { entityType: "ai_mcp", entityId: r.provider.id, action: r.rotated ? "rotate_token" : "issue_key", detail: providerDetail(r.provider), userId: user.id });
    revalidatePath("/settings/ai");
    const endpoint = mcpEndpoint();
    return { providerName: r.provider.name, token: r.token, envLine: `${MCP_KEY_ENV}=${r.token}`, endpoint, snippet: hermesMcpConfigSnippet(endpoint), rotated: r.rotated };
  });
}

export async function setMcpEnabledAction(providerId: string, enabled: boolean) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await setMcpCredentialEnabled(db, user, parseInput(id, providerId), !!enabled);
    await audit(db, { entityType: "ai_mcp", entityId: r.provider.id, action: enabled ? "enable" : "disable", detail: providerDetail(r.provider), userId: user.id });
    revalidatePath("/settings/ai");
  });
}

export async function revokeMcpKeyAction(providerId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await revokeMcpCredential(db, user, parseInput(id, providerId));
    await audit(db, { entityType: "ai_mcp", entityId: r.provider.id, action: "revoke", detail: `${providerDetail(r.provider)}，撤销 ${r.grants} 个会话授权`, userId: user.id });
    revalidatePath("/settings/ai");
  });
}

export async function revokeMcpGrantsAction(providerId: string) {
  return runAction(null, async (user) => {
    requireAi(user);
    const r = await revokeMcpProviderGrants(db, user, parseInput(id, providerId));
    await audit(db, { entityType: "ai_mcp", entityId: r.provider.id, action: "revoke_grants", detail: `${providerDetail(r.provider)}，${r.grants} 个`, userId: user.id });
    revalidatePath("/settings/ai");
    return { count: r.grants };
  });
}
