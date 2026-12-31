/** AI 节点的两种模式：复用内置助手（agent，也是没有 mode 时的含义），或直选模型服务（direct） */
import type { WorkflowDefinition, WorkflowNode } from "./types";

export type AiConfig = Extract<WorkflowNode, { type: "ai" }>["config"];
export type AiMode = NonNullable<AiConfig["mode"]>;

export const aiModeOf = (config: Pick<AiConfig, "mode">): AiMode => config.mode ?? "agent";

/** 切换模式，两边填过的都留着：助手与服务各有字段，模型对调。助手模式不写 mode，切走再切回与原来完全一样 */
export function switchAiMode(config: AiConfig, mode: AiMode): AiConfig {
  if (mode === aiModeOf(config)) return config;
  const { modelId, otherModelId } = config;
  const next: AiConfig = { ...config, mode, modelId: otherModelId, otherModelId: modelId };
  if (mode === "agent") delete next.mode;
  if (!next.modelId) delete next.modelId;
  if (!next.otherModelId) delete next.otherModelId;
  return next;
}

/** 去掉另一种模式的字段。没有这些字段的节点原样返回，旧定义的哈希不变 */
export function currentModeOnly(definition: WorkflowDefinition): WorkflowDefinition {
  return {
    ...definition,
    nodes: definition.nodes.map((node) => {
      if (node.type !== "ai") return node;
      const config = { ...node.config };
      delete config.otherModelId;
      delete config[aiModeOf(config) === "direct" ? "agentId" : "providerId"];
      return { ...node, config };
    }),
  };
}
