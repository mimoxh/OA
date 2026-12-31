/**
 * AI 节点：用助手（AiAgent）的模型服务、模型、温度与系统提示词生成内容。
 *
 * - 能否使用助手按运行身份判断；Hermes 助手自带的工具不受流程管控，首期不能用。
 * - 不给模型提供任何工具：读写数据都由流程里的动作节点完成。
 * - 每次调用都经 callModel（../usage.ts），记一行用量。
 * - 指定字段时逐项校验返回的 JSON，不合格就带着错误让模型修正一次，仍不合格则失败。
 */
import type { AiChatMessage, AiUsage } from "@/lib/ai/client";
import { maxTokensProblem } from "@/lib/ai/model-limits";
import { agentEndpoint, effectiveModel } from "@/lib/ai/runtime";
import { parseStringArray } from "@/lib/ai/shared";
import { isAgentVisibleTo, loadAiViewer, visibleAiAgentWhere } from "@/lib/ai/visibility";
import type { DbClient } from "@/lib/db";
import type { AgentOption } from "../../definitions-shared";
import { DEFAULT_AI_TIMEOUT_SEC } from "../../core/limits";
import { parseTemplate, renderTemplate, type ExpressionContext } from "../../core/expression";
import type { TypeDecl } from "../../core/types";
import type { NodeAdapters, RootClient } from "../engine";
import { callModel, type AiCallPurpose } from "../usage";
import { NodeError, conformFields, done, isRecord, type FieldDecl } from "./value";

/** 输出里存放调用信息的键。字段名不允许以 $ 开头，因此不会与用户的字段冲突，表达式也引用不到 */
export const AI_META_KEY = "$ai";
/** usage 为 null 表示未知：至少有一次调用服务没有返回用量 */
export type AiNodeMeta = { agent: string; model: string; calls: number; usage: AiUsage | null };

type Input = { agentId: string; modelId?: string; system?: string; prompt: string };

export const aiNode: NodeAdapters["ai"] = {
  effect: () => "read",
  requires: () => ["ai:use"],
  validate: ({ config }) => (config.agentId ? limitProblem(config.modelId, config.maxTokens) : "请选择助手"),
  resolveInput({ config }, scope): Input {
    const system = render(config.system ?? "", scope);
    return { agentId: config.agentId!, ...(config.modelId ? { modelId: config.modelId } : {}), ...(system ? { system } : {}), prompt: render(config.prompt, scope) };
  },
  async execute(x) {
    const input = x.input as Input;
    const { output, maxTokens, temperature, timeoutSec = DEFAULT_AI_TIMEOUT_SEC } = x.node.config;
    if (!input.prompt) throw new NodeError("node_failed", "提示词为空");
    const agent = await loadAgent(x.client, input.agentId, x.identity.userId);
    const model = pickModel(agent, input.modelId);
    // 没指定模型时，要到这里才知道助手用的是哪个
    const problem = limitProblem(model, maxTokens);
    if (problem) throw new NodeError("node_failed", problem);
    const endpoint = agentEndpoint(agent);
    const owner = { workflowId: x.run.workflowId, runId: x.run.id, nodeRunId: x.nodeRunId, userId: x.identity.userId, providerId: agent.providerId };

    const system = [agent.systemPrompt?.trim(), input.system, output.mode === "fields" ? formatInstructions(output.fields) : ""].filter(Boolean).join("\n\n");
    const messages: AiChatMessage[] = [...(system ? [{ role: "system" as const, content: system }] : []), { role: "user", content: input.prompt }];
    const usages: (AiUsage | undefined)[] = [];
    const call = async (purpose: AiCallPurpose) => {
      await x.countAiCall();
      const timeout = AbortSignal.timeout(timeoutSec * 1000);
      try {
        const { content, usage } = await callModel(x.client, { endpoint, request: { model, messages, temperature: temperature ?? agent.temperature, maxTokens }, purpose, owner, timeout, cancel: x.signal });
        usages.push(usage);
        return content;
      } catch (e) {
        throw e === timeout.reason ? new NodeError("node_failed", `模型在 ${timeoutSec} 秒内没有完成回复`) : e;
      }
    };
    const finish = (result: Record<string, unknown>) => done({ ...result, [AI_META_KEY]: { agent: agent.botUser.name, model, calls: usages.length, usage: totalUsage(usages) } satisfies AiNodeMeta });

    let content = await call("node");
    if (output.mode === "text") return finish({ text: content });
    let parsed = parseFields(content, output.fields);
    if (parsed.problems.length) {
      messages.push({ role: "assistant", content }, { role: "user", content: `上面的输出不符合要求：${parsed.problems.join("；")}。请修正，只输出完整的 JSON 对象。` });
      content = await call("repair");
      parsed = parseFields(content, output.fields);
    }
    if (parsed.problems.length) throw new NodeError("node_failed", `模型的输出不符合要求，修正一次后仍不合格：${parsed.problems.join("；")}`);
    return finish(parsed.value);
  },
};

const render = (source: string, scope: ExpressionContext) => renderTemplate(parseTemplate(source), scope).trim();

const limitProblem = (model: string | undefined, maxTokens: number | undefined) => (model && maxTokens !== undefined ? maxTokensProblem(model, maxTokens) : null);

/** userId 能用且 AI 节点支持的助手；画布的「AI 生成」与运行共用 */
export async function loadAgent(client: RootClient, agentId: string, userId: string) {
  const [agent, viewer] = await Promise.all([
    client.aiAgent.findUnique({ where: { id: agentId }, include: { provider: true, botUser: { select: { name: true, active: true } } } }),
    loadAiViewer(client, userId),
  ]);
  // 不存在与看不到用同一提示，不泄露他人的私有助手
  if (!agent || !viewer || !isAgentVisibleTo(agent, viewer)) throw new NodeError("permission_denied", "助手不存在或无权使用");
  if (agent.provider.kind === "HERMES") throw new NodeError("node_not_available", "AI 节点暂不支持 Hermes 助手");
  if (!agent.enabled || !agent.botUser.active) throw new NodeError("node_failed", `助手「${agent.botUser.name}」已停用`);
  if (!agent.provider.enabled) throw new NodeError("node_failed", `助手「${agent.botUser.name}」使用的模型服务已停用`);
  return agent;
}

/** 编辑器里可选的助手：userId 此刻能用、且 AI 节点支持的 */
export async function listWorkflowAgents(client: DbClient, userId: string): Promise<AgentOption[]> {
  const viewer = await loadAiViewer(client, userId);
  if (!viewer) return [];
  const agents = await client.aiAgent.findMany({
    where: { AND: [visibleAiAgentWhere(viewer), { provider: { is: { kind: { not: "HERMES" } } }, botUser: { is: { active: true } } }] },
    orderBy: [{ botUser: { name: "asc" } }, { id: "asc" }],
    include: { botUser: { select: { name: true } }, provider: { include: { capabilityModels: { select: { model: true } } } } },
  });
  return agents.map((a) => {
    // 语音、嵌入与重排序模型不能对话
    const other = new Set(a.provider.capabilityModels.map((c) => c.model));
    return { id: a.id, name: a.botUser.name, model: effectiveModel(a, a.provider), models: parseStringArray(a.provider.models).filter((m) => !other.has(m)) };
  });
}

/** 与聊天中切换模型的规则一致：只能选助手的模型服务里列出的模型 */
export function pickModel(agent: Awaited<ReturnType<typeof loadAgent>>, modelId: string | undefined): string {
  const own = effectiveModel(agent, agent.provider);
  if (modelId && modelId !== own) {
    const models = parseStringArray(agent.provider.models);
    if (models.length || agent.visibility !== "PRIVATE") {
      if (!models.includes(modelId)) throw new NodeError("node_failed", `模型「${modelId}」不在助手「${agent.botUser.name}」可用的模型列表中`);
    }
    return modelId;
  }
  if (!own) throw new NodeError("node_failed", `助手「${agent.botUser.name}」的模型服务没有可用模型`);
  return own;
}

/** 有一次调用没返回，合计就是未知 */
function totalUsage(usages: readonly (AiUsage | undefined)[]): AiUsage | null {
  const sum = (key: keyof AiUsage) => usages.reduce<number | null>((total, u) => (total === null || u?.[key] == null ? null : total + u[key]), 0);
  const total = { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens") };
  return total.inputTokens === null && total.outputTokens === null ? null : total;
}

// ───────────── 指定字段的输出 ─────────────

function describeType(t: TypeDecl): string {
  if (t.type === "array") return `数组，每项为${describeType(t.items)}`;
  if (t.type === "object") return `对象 { ${t.fields.map((f) => `${JSON.stringify(f.key)}: ${describeType(f.type)}`).join(", ")} }`;
  return { string: "字符串", number: "数字", boolean: "true 或 false", any: "任意 JSON 值" }[t.type];
}

const formatInstructions = (fields: readonly (FieldDecl & { label?: string })[]) =>
  ["只输出一个 JSON 对象，不要输出其他文字，也不要用代码块包裹。必须包含以下全部字段：", ...fields.map((f) => `- ${JSON.stringify(f.key)}：${describeType(f.type)}${f.label ? `。含义：${f.label}` : ""}`)].join("\n");

/** 解析模型返回的 JSON 对象，允许包在代码块里；不是对象时返回问题说明 */
export function parseJsonObject(content: string): Record<string, unknown> | string {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(content);
  let json: unknown;
  try {
    json = JSON.parse(fenced ? fenced[1] : content);
  } catch {
    return "不是合法的 JSON";
  }
  return isRecord(json) ? json : "不是 JSON 对象";
}

function parseFields(content: string, fields: readonly FieldDecl[]): { value: Record<string, unknown>; problems: string[] } {
  const json = parseJsonObject(content);
  if (typeof json === "string") return { value: {}, problems: [json] };
  const problems: string[] = [];
  return { value: conformFields(json, fields, problems), problems };
}
