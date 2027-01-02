/**
 * AI 节点：复用助手（AiAgent）的模型服务、模型、温度与系统提示词，或直选一个模型服务生成内容。
 *
 * - 能否使用助手或模型服务按运行身份判断；Hermes 自带的工具不受流程管控，首期不能用。
 * - 直选不带任何助手的提示词与温度。系统级服务要有 ai:use 或是 AI 管理员，个人服务只能本人用（model-providers.ts）。
 * - 服务的地址与密钥不能写进错误：节点的错误会显示在运行详情里。
 * - 不给模型提供任何工具：读写数据都由流程里的动作节点完成。
 * - 每次调用都经 callModel（../usage.ts），记一行用量。
 * - 指定字段时逐项校验返回的 JSON，不合格就带着错误让模型修正一次，仍不合格则失败。
 */
import { AiServiceError, type AiChatMessage, type AiEndpointConfig, type AiUsage } from "@/lib/ai/client";
import { maxTokensProblem } from "@/lib/ai/model-limits";
import { agentEndpoint, effectiveModel } from "@/lib/ai/runtime";
import { parseStringArray } from "@/lib/ai/shared";
import { isAgentVisibleTo, loadAiViewer, visibleAiAgentWhere } from "@/lib/ai/visibility";
import type { DbClient } from "@/lib/db";
import { parseUrlBounded } from "@/lib/url/bounded";
import type { AgentOption } from "../../definitions-shared";
import { DEFAULT_AI_TIMEOUT_SEC } from "../../core/limits";
import { parseTemplate, renderTemplate, type ExpressionContext } from "../../core/expression";
import type { AiConfig } from "../../core/ai-mode";
import type { TypeDecl } from "../../core/types";
import type { NodeAdapters, NodeProblem, RootClient } from "../engine";
import { findUsableProvider, pickProviderModel } from "../model-providers";
import { callModel, type AiCallPurpose } from "../usage";
import { NodeError, conformFields, done, isRecord, type FieldDecl } from "./value";

/** 输出里存放调用信息的键。字段名不允许以 $ 开头，因此不会与用户的字段冲突，表达式也引用不到 */
export const AI_META_KEY = "$ai";
/** usage 为 null 表示未知：至少有一次调用服务没有返回用量 */
export type AiNodeMeta = { agent?: string; provider?: string; model: string; calls: number; usage: AiUsage | null };

type Input = { agentId?: string; providerId?: string; modelId?: string; system?: string; prompt: string };

export const aiNode: NodeAdapters["ai"] = {
  effect: () => "read",
  requires: ({ config }) => (config.mode === "direct" ? [] : ["ai:use"]),
  validate: (node) => aiConfigProblem(node)?.message ?? null,
  resolveInput({ config }, scope): Input {
    const system = render(config.system ?? "", scope);
    return { ...(config.mode === "direct" ? { providerId: config.providerId! } : { agentId: config.agentId! }), ...(config.modelId ? { modelId: config.modelId } : {}), ...(system ? { system } : {}), prompt: render(config.prompt, scope) };
  },
  async execute(x) {
    const input = x.input as Input;
    const { output, maxTokens, temperature, timeoutSec = DEFAULT_AI_TIMEOUT_SEC } = x.node.config;
    if (!input.prompt) throw new NodeError("node_failed", "提示词为空");
    const { model, endpoint, providerId, systemPrompt, defaultTemperature, source } = await loadSource(x.client, input, x.identity.userId);
    // 没指定模型时，要到这里才知道用的是哪个
    const problem = limitProblem(model, maxTokens);
    if (problem) throw new NodeError("node_failed", problem);
    const owner = { workflowId: x.run.workflowId, runId: x.run.id, nodeRunId: x.nodeRunId, userId: x.identity.userId, providerId };

    const system = [systemPrompt, input.system, output.mode === "fields" ? formatInstructions(output.fields) : ""].filter(Boolean).join("\n\n");
    const messages: AiChatMessage[] = [...(system ? [{ role: "system" as const, content: system }] : []), { role: "user", content: input.prompt }];
    const usages: (AiUsage | undefined)[] = [];
    const call = async (purpose: AiCallPurpose) => {
      await x.countAiCall();
      const timeout = AbortSignal.timeout(timeoutSec * 1000);
      try {
        const { content, usage } = await callModel(x.client, { endpoint, request: { model, messages, temperature: temperature ?? defaultTemperature, maxTokens }, purpose, owner, timeout, cancel: x.signal });
        usages.push(usage);
        return content;
      } catch (e) {
        if (e === timeout.reason) throw new NodeError("node_failed", `模型在 ${timeoutSec} 秒内没有完成回复`);
        throw x.signal.aborted ? e : withoutEndpoint(e, endpoint);
      }
    };
    const finish = (result: Record<string, unknown>) => done({ ...result, [AI_META_KEY]: { ...source, model, calls: usages.length, usage: totalUsage(usages) } satisfies AiNodeMeta });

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

/** 不查数据库就能发现的问题 */
export function aiConfigProblem({ config }: { config: AiConfig }): NodeProblem | null {
  if (config.mode === "direct") {
    if (!config.providerId) return { field: "config.providerId", message: "请选择模型服务" };
  } else if (!config.agentId) return { field: "config.agentId", message: "请选择助手" };
  const message = limitProblem(config.modelId, config.maxTokens);
  return message ? { field: "config.maxTokens", message } : null;
}

type Source = { model: string; endpoint: AiEndpointConfig; providerId: string; systemPrompt?: string; defaultTemperature: number | null; source: Pick<AiNodeMeta, "agent" | "provider"> };

async function loadSource(client: RootClient, { agentId, providerId, modelId }: Input, userId: string): Promise<Source> {
  if (providerId === undefined) {
    const agent = await loadAgent(client, agentId!, userId);
    return { model: pickModel(agent, modelId), endpoint: agentEndpoint(agent), providerId: agent.providerId, systemPrompt: agent.systemPrompt?.trim(), defaultTemperature: agent.temperature, source: { agent: agent.botUser.name } };
  }
  const usable = await findUsableProvider(client, providerId, userId);
  if ("problem" in usable) throw new NodeError(usable.code, usable.problem);
  const { provider } = usable;
  const picked = pickProviderModel(provider, modelId);
  if ("problem" in picked) throw new NodeError("node_failed", picked.problem);
  return { model: picked.model, endpoint: agentEndpoint({ provider }), providerId, defaultTemperature: null, source: { provider: provider.name } };
}

const MASK = "••••";
/** 末尾剩下的半个密钥或地址，少于这么多字就不算 */
const MIN_PARTIAL = 4;

/** text 的末尾有几个字正好是 secret 的开头 */
function partialAtEnd(text: string, secret: string): number {
  let n = Math.min(secret.length, text.length);
  while (n >= MIN_PARTIAL && !text.endsWith(secret.slice(0, n))) n--;
  return n >= MIN_PARTIAL ? n : 0;
}

/** 去掉错误里的服务地址与密钥：对方的报错可能回显请求，地址检查的报错会写出域名与解析到的 IP */
function withoutEndpoint(e: unknown, { baseUrl, apiKey }: AiEndpointConfig): unknown {
  if (e instanceof NodeError) return e;
  if (!(e instanceof AiServiceError)) return new NodeError("node_failed", "无法请求模型服务，请检查它的地址与设置");
  const url = parseUrlBounded(baseUrl);
  const secrets = [apiKey, baseUrl, url?.host, url?.hostname].filter((s): s is string => !!s);
  const clean = secrets.reduce((text, s) => text.replaceAll(s, MASK), e.message);
  // 对方的报错只取前 200 个字，末尾可能剩下半个
  const cut = Math.max(0, ...secrets.map((s) => partialAtEnd(clean, s)));
  return new NodeError("node_failed", cut ? clean.slice(0, -cut) + MASK : clean);
}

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
