// Skill 的类型与常量，页面与服务端共用（只能放客户端可引用的内容）
import type { StatusMeta } from "@/lib/labels";
import type { TypeDecl, WorkflowNode } from "../core/types";
import type { ActionOption, AgentOption } from "../definitions-shared";
import type { ConnectionMethod } from "./connections-shared";
import type { McpEffect, WorkflowMcpToolView } from "./mcp-shared";

export const SKILL_NAME_MAX = 60;
export const SKILL_DESCRIPTION_MAX = 500;

export const SKILL_KINDS = ["prompt", "http", "mcp", "oa_action"] as const;
export type SkillKind = (typeof SKILL_KINDS)[number];
export const SKILL_KIND_LABELS: Record<SkillKind, string> = { prompt: "提示词", http: "HTTP 请求", mcp: "MCP 工具", oa_action: "OA 动作" };

export const SKILL_STATUS: Record<"enabled" | "disabled", StatusMeta> = {
  enabled: { label: "已启用", color: "green" },
  disabled: { label: "已停用", color: "gray" },
};

export type SkillField = { key: string; label?: string; type: TypeDecl };
/** 在配置里写作 inputs.<key>；选填的没填时为 null */
export type SkillParam = SkillField & { required: boolean };

/** 调用时给的参数名与声明对不上时返回说明 */
export function checkSkillArgs(params: readonly SkillParam[], given: readonly string[]): string | null {
  const lacking = params.filter((p) => p.required && !given.includes(p.key)).map((p) => p.key);
  if (lacking.length) return `缺少参数 ${lacking.join("、")}`;
  const extra = given.filter((k) => !params.some((p) => p.key === k));
  return extra.length ? `没有参数 ${extra.join("、")}` : null;
}

type ConfigOf<T extends WorkflowNode["type"]> = Extract<WorkflowNode, { type: T }>["config"];
export type SkillArg = { key: string; value: string };

/** 与对应节点的配置相同，表达式里只能引用 inputs。提示词的输出字段单独存放 */
export type SkillConfigs = {
  prompt: { agentId: string; modelId?: string; system?: string; prompt: string };
  http: Omit<ConfigOf<"http">, "connectionId" | "statusBranches" | "simulation"> & { connectionId: string };
  mcp: ConfigOf<"mcp">;
  oa_action: Omit<ConfigOf<"action">, "module">;
};

/** outputs 只用于提示词：为空时输出 text，否则输出声明的字段 */
export type SkillContent = { [K in SkillKind]: { kind: K; params: SkillParam[]; outputs: SkillField[]; config: SkillConfigs[K] } }[SkillKind];

export type WorkflowSkillInput = SkillContent & { name: string; description: string };

export type WorkflowSkillView = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  /** 最新修订号 */
  revision: number;
  /** 内容无法识别时为 null */
  content: SkillContent | null;
  /** 草稿、待审或生效版本、未结束的运行用到它的流程数；大于 0 时不能删除 */
  usedBy: number;
  /** 当前生效版本还锁定在旧修订的流程数 */
  outdated: number;
};

export type SkillUsage = {
  workflowId: string;
  name: string;
  /** 当前生效版本锁定的修订；生效版本没用到时为 null */
  revision: number | null;
};

export type SkillRevisionItem = { revision: number; createdAt: Date; createdBy: string | null; content: SkillContent | null };
/** hiddenUsage：使用它、但查看人无权查看的流程数 */
export type SkillHistory = { latest: number; revisions: SkillRevisionItem[]; usage: SkillUsage[]; hiddenUsage: number };

export type UpgradedDraft = { workflowId: string; name: string };
/** 一键升级的结果，只含操作人能编辑、需要升级的草稿 */
export type SkillUpgradeResult = {
  latest: number;
  updated: UpgradedDraft[];
  /** 读取之后草稿又被别人保存过，没有改动 */
  conflict: UpgradedDraft[];
  /** 参数与最新修订对不上，没有改动 */
  incompatible: (UpgradedDraft & { reason: string })[];
};

/** 表单的可选项，只含已启用的 */
export type SkillOptions = {
  agents: AgentOption[];
  connections: { id: string; name: string; baseUrl: string; methods: ConnectionMethod[] }[];
  tools: { serverId: string; serverName: string; name: string; effect: McpEffect; params: WorkflowMcpToolView["params"] }[];
  actions: ActionOption[];
};
