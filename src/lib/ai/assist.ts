/**
 * 对话之外的 AI 能力（编辑器内联 AI、工作台日报）共用：选择当前用户可用的 AI Agent 并流式调用。
 * 可用范围与 IM 一致：需要 `ai:use`，只能用自己可见且已启用的 Agent（私有 Agent 仅创建者本人，个人模型服务的密钥不出服务端）。
 * 不依赖 next/*，路由与单元测试共用。
 */
import type { AiAgent, AiHermesProfile, AiProvider } from "@/generated/prisma/client";
import { db, type DbClient } from "@/lib/db";
import { streamChatCompletion, AiServiceError } from "./client";
import { ensureHermesProfiles } from "./admin";
import { agentEndpoint, effectiveModel } from "./runtime";
import type { AssistMessage } from "./shared";
import { canUseAi, loadAiViewer, visibleAiAgentWhere } from "./visibility";

export type AssistAgent = { id: string; name: string; kind: "hermes" | "ai" };

type AgentRow = AiAgent & { provider: AiProvider; hermesProfile: Pick<AiHermesProfile, "name" | "modelName" | "baseUrlOverride" | "apiKeyEncrypted"> | null; botUser: { name: string; active: boolean } };

export type AssistErrorCode = "no_permission" | "no_agent" | "agent_unavailable";

export class AssistError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code: AssistErrorCode | null = null,
  ) {
    super(message);
    this.name = "AssistError";
  }
}

export const NO_AI_PERMISSION = "你没有使用 AI 助手的权限，请联系管理员开通「内置 AI 助手」权限";
export const NO_AI_AGENT = "还没有可用的 AI 助手，请先在「设置 → AI 助手」中添加模型服务和 Agent";

async function usableAgents(client: DbClient, userId: string): Promise<{ allowed: boolean; agents: AgentRow[] }> {
  const viewer = await loadAiViewer(client, userId);
  if (!viewer || !canUseAi(viewer)) return { allowed: false, agents: [] };
  const rows = (await client.aiAgent.findMany({
    where: { AND: [visibleAiAgentWhere(viewer), { botUser: { active: true } }] },
    include: { provider: true, hermesProfile: true, botUser: { select: { name: true, active: true } } },
    orderBy: { createdAt: "asc" },
  })) as AgentRow[];
  // 先列 OpenAI 兼容（无状态补全更适合改写类任务），再列 Hermes；同类按创建时间
  rows.sort((a, b) => Number(a.provider.kind === "HERMES") - Number(b.provider.kind === "HERMES"));
  return { allowed: true, agents: rows };
}

/** 当前用户可选的 AI 助手（只含名称与类型，不含服务地址、模型服务名称等内部信息） */
export async function listAssistAgents(client: DbClient, userId: string): Promise<{ allowed: boolean; agents: AssistAgent[] }> {
  const { allowed, agents } = await usableAgents(client, userId);
  return { allowed, agents: agents.map((a) => ({ id: a.id, name: a.botUser.name, kind: a.provider.kind === "HERMES" ? "hermes" : "ai" })) };
}

/** 选定的 Agent 必须仍对当前用户可见；未指定时用第一个可用的 */
export async function resolveAssistAgent(client: DbClient, userId: string, agentId?: string | null): Promise<AgentRow> {
  const { allowed, agents } = await usableAgents(client, userId);
  if (!allowed) throw new AssistError(NO_AI_PERMISSION, 403, "no_permission");
  if (!agents.length) throw new AssistError(NO_AI_AGENT, 409, "no_agent");
  if (!agentId) return agents[0];
  const hit = agents.find((a) => a.id === agentId);
  if (!hit) throw new AssistError("所选 AI 助手不存在或无权使用，请重新选择", 403, "agent_unavailable");
  return hit;
}

/** 流式生成：onDelta 收到增量文本；被 signal 取消时抛出 AbortError */
export async function runAssist(agent: AgentRow, messages: AssistMessage[], opts: { signal?: AbortSignal; onDelta: (d: string) => void }) {
  const hermes = agent.provider.kind === "HERMES";
  // db:push 升级的库里 Hermes Agent 可能没有 profile：先按 0010 迁移口径补建并重读绑定
  if (hermes && !agent.hermesProfile) {
    await ensureHermesProfiles(db);
    const fresh = await db.aiAgent.findUnique({ where: { id: agent.id }, include: { hermesProfile: true } });
    if (fresh?.hermesProfile) {
      agent.hermesProfile = fresh.hermesProfile;
      agent.hermesProfileId = fresh.hermesProfileId;
    }
  }
  const model = effectiveModel(agent, agent.provider);
  if (!model) throw new AiServiceError("该 AI 助手的模型服务没有可用模型，请在 AI 设置中拉取或填写模型列表");
  // Hermes 的人设与采样参数都由 profile 决定：不发 Agent 的 systemPrompt / temperature
  const system = hermes ? null : agent.systemPrompt?.trim();
  const res = await streamChatCompletion(agentEndpoint(agent), {
    model,
    // Agent 自己的系统提示词放在任务说明之前，任务说明优先
    messages: system ? [{ role: "system", content: system }, ...messages] : messages,
    temperature: hermes ? null : agent.temperature,
    signal: opts.signal,
    onDelta: opts.onDelta,
  });
  return { content: res.content, finishReason: res.finishReason };
}
