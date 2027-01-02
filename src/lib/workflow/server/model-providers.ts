/**
 * AI 节点直选的模型服务（不依赖 next/*）。编辑器选项、保存、送审与运行都用这里的规则。
 *
 * - 能用的：已启用的系统级服务（须有 ai:use，或是能管理系统级服务的 AI 管理员），与本人的个人服务（不要求 ai:use）。超级管理员也看不到别人的个人服务。
 * - Hermes 自带的工具不受流程管控，不能用。
 * - 提示里不写地址；没有权限的与不存在的用同一句话，不透露它存在。
 */
import "server-only";
import type { AiProvider, Prisma } from "@/generated/prisma/client";
import { parseStringArray } from "@/lib/ai/shared";
import { canManageSharedAi, canUseAi, loadAiViewer } from "@/lib/ai/visibility";
import type { DbClient } from "@/lib/db";
import { parseDefinitionJson } from "../core/schema";
import type { ValidationIssue, WorkflowDefinition } from "../core/types";
import type { ProviderOption } from "../definitions-shared";
import { nodeTitle } from "../editor/node-catalog";

const WITH_CAPABILITIES = { capabilityModels: { select: { model: true } } } as const;
type Provider = AiProvider & { capabilityModels: { model: string }[] };

/** 按 userId 此刻的权限取范围，不信任调用方传入的权限 */
async function usableWhere(client: DbClient, userId: string): Promise<Prisma.AiProviderWhereInput> {
  const viewer = await loadAiViewer(client, userId);
  const system = !!viewer && (canUseAi(viewer) || canManageSharedAi(viewer));
  return { OR: [{ scope: "PERSONAL", createdById: userId }, ...(system ? [{ scope: "SYSTEM" }] : [])] };
}

/** 能对话的模型：语音、嵌入与重排序模型不算 */
function chatModels(p: Provider): { model: string | null; models: string[] } {
  const other = new Set(p.capabilityModels.map((c) => c.model));
  const models = parseStringArray(p.models).filter((m) => !other.has(m));
  return { model: p.defaultModel || models[0] || null, models };
}

/** userId 此刻能直选的服务，只含名称与模型 */
export async function listWorkflowProviders(client: DbClient, userId: string): Promise<ProviderOption[]> {
  const rows = await client.aiProvider.findMany({ where: { AND: [await usableWhere(client, userId), { enabled: true, kind: { not: "HERMES" } }] }, orderBy: [{ name: "asc" }, { id: "asc" }], include: WITH_CAPABILITIES });
  return rows.flatMap((p) => {
    const { model, models } = chatModels(p);
    return model ? [{ id: p.id, name: p.name, model, models }] : [];
  });
}

type Unusable = { code: "permission_denied" | "node_not_available" | "node_failed"; problem: string };

export async function findUsableProvider(client: DbClient, providerId: string, userId: string): Promise<{ provider: Provider } | Unusable> {
  const provider = await client.aiProvider.findFirst({ where: { AND: [{ id: providerId }, await usableWhere(client, userId)] }, include: WITH_CAPABILITIES });
  if (!provider) return { code: "permission_denied", problem: "模型服务不存在或无权使用" };
  if (provider.kind === "HERMES") return { code: "node_not_available", problem: "AI 节点暂不支持 Hermes 服务" };
  if (!provider.enabled) return { code: "node_failed", problem: `模型服务「${provider.name}」已停用` };
  return { provider };
}

/** 没指定时用服务的默认模型；指定的须在服务的模型列表里 */
export function pickProviderModel(provider: Provider, modelId: string | undefined): { model: string } | { problem: string } {
  const { model, models } = chatModels(provider);
  if (modelId && modelId !== model && !models.includes(modelId)) return { problem: `模型「${modelId}」不在模型服务「${provider.name}」可用的模型列表中` };
  const picked = modelId || model;
  return picked ? { model: picked } : { problem: `模型服务「${provider.name}」没有可用模型` };
}

const directProviders = (definition: WorkflowDefinition) => definition.nodes.flatMap((node) => (node.type === "ai" && node.config.mode === "direct" && node.config.providerId ? [{ node, providerId: node.config.providerId }] : []));

/** 保存草稿时检查新选的服务。beforeJson 是库里的草稿，其中已经在直选的不再查 */
export async function providerIssues(client: DbClient, userId: string, definition: WorkflowDefinition, beforeJson: string): Promise<ValidationIssue[]> {
  const picked = directProviders(definition);
  if (!picked.length) return [];
  const before = parseDefinitionJson(beforeJson);
  const kept = new Set(before.ok ? directProviders(before.definition).map((p) => p.providerId) : []);
  const issues: ValidationIssue[] = [];
  for (const { node, providerId } of picked) {
    if (kept.has(providerId)) continue;
    const usable = await findUsableProvider(client, providerId, userId);
    if ("problem" in usable) issues.push({ code: "node_not_available", nodeId: node.id, field: "config.providerId", message: `「${nodeTitle(node)}」不能使用：${usable.problem}` });
  }
  return issues;
}
