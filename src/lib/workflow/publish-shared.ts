/** 版本与送审的类型和文案，页面与服务端共用 */
import { aiActionMeta } from "@/lib/ai/actions/catalog";
import type { StatusMeta } from "@/lib/labels";

export const WORKFLOW_VERSION_STATUS: Record<string, StatusMeta> = {
  PENDING: { label: "审批中", color: "blue" },
  APPROVED: { label: "已通过", color: "green" },
  REJECTED: { label: "已驳回", color: "red" },
  WITHDRAWN: { label: "已撤回", color: "gray" },
};

export const PUBLISH_NOTE_MAX = 500;

type Effect = "read" | "write";

/** 版本引用的能力，送审时固定在 WorkflowVersion.dependenciesJson */
export type WorkflowDependency =
  | { kind: "agent"; id: string; name: string; model: string | null }
  /** AI 节点直选的模型服务；地址不写进审批单 */
  | { kind: "provider"; id: string; name: string; model: string }
  | { kind: "http"; id: string; name: string; baseUrl: string }
  /** call：封装的调用有副作用时，送审单上对它的说明。封装的助手、连接、工具另列一项 */
  | { kind: "skill"; id: string; name: string; revision: number; effect: Effect; call?: Pick<SideEffectItem, "target" | "risks" | "handling"> }
  | { kind: "approval"; key: string; name: string }
  /** id 是子流程的 Workflow.id，运行时只用 versionId 这个版本 */
  | { kind: "subflow"; id: string; name: string; versionId: string; version: number }
  | { kind: "mcp"; serverId: string; serverName: string; toolName: string; schemaHash: string; effect: Effect };

export type RiskLevel = "L1" | "L2" | "L3";

/** OA 动作可能的风险等级，只读为空 */
export function actionRisks(actionKey: string): RiskLevel[] {
  const meta = aiActionMeta(actionKey);
  // 认不出的动作按最高等级列
  if (!meta) return ["L3"];
  if (meta.risk === "dynamic") return [...(meta.riskRange ?? (["L2"] as const))];
  return meta.risk === "L0" ? [] : [meta.risk];
}

/** 无人值守时怎么处理。与网关的判断一致（ai/actions/unattended.ts 的 autoRunOf）：只有标了 unattendedL1 的动作判为 L1 时自动执行 */
export function actionHandling(actionKey: string): string {
  const risks = actionRisks(actionKey);
  if (!risks.includes("L1") || aiActionMeta(actionKey)?.unattendedL1 !== true) return "进入待拍板，由运行身份本人确认后继续";
  return risks.length === 1 ? "自动执行，10 分钟内可撤销" : "按目标判级：L1 自动执行，其余进入待拍板";
}

/** 版本里一个有副作用的节点 */
export type SideEffectItem = {
  nodeId: string;
  nodeName: string;
  kind: "http" | "mcp" | "skill" | "action" | "approval";
  /** 具体调用什么：方法与地址、Server 与工具、Skill 与修订号、动作名 */
  target: string;
  /** 只有 OA 动作（含 Skill 封装的）有等级；按目标动态判级的列出全部可能 */
  risks: RiskLevel[];
  /** 无人值守时怎么处理 */
  handling: string;
  /** 在循环体内，一次运行可能执行多次 */
  inLoop: boolean;
};

export const SIDE_EFFECT_KIND: Record<SideEffectItem["kind"], string> = { http: "HTTP 请求", mcp: "MCP 工具", skill: "Skill", action: "OA 动作", approval: "人工审批" };

export const RISK_COLOR: Record<RiskLevel, StatusMeta["color"]> = { L1: "green", L2: "yellow", L3: "red" };

export const UNATTENDED_RULES = [
  "开放自动执行的 L1 动作：自动执行，10 分钟内可撤销；超过频率上限，或因多次撤销、失败被暂停时，改为待拍板",
  "其余 L1 与全部 L2、L3 动作：进入待拍板，由运行身份本人确认后继续",
  "有副作用的 HTTP、MCP 调用：审批通过即视为授权，自动调用。Skill 按它封装的调用处理，封装 OA 动作的同样按等级",
] as const;

/** 审批单里除文字字段外另存一份逐项数据，详情页按它渲染 */
export const SIDE_EFFECT_ITEMS_KEY = "sideEffectItems";

const text = (v: unknown): v is string => typeof v === "string";

/** 从审批单取出逐项数据；没有或结构不对时为 null，改为显示文字字段 */
export function readSideEffectItems(formData: Record<string, unknown>): SideEffectItem[] | null {
  const items = formData[SIDE_EFFECT_ITEMS_KEY];
  const valid = (i: SideEffectItem | null) => !!i && text(i.nodeId) && text(i.nodeName) && text(i.target) && text(i.handling) && Object.hasOwn(SIDE_EFFECT_KIND, i.kind) && Array.isArray(i.risks) && i.risks.every((r) => Object.hasOwn(RISK_COLOR, r));
  return Array.isArray(items) && items.every(valid) ? items : null;
}

export const sideEffectLine = (i: SideEffectItem) =>
  `${i.nodeName}：${SIDE_EFFECT_KIND[i.kind]} ${i.target}${i.risks.length ? `（${i.risks.join(" / ")}）` : ""}${i.inLoop ? "，循环内可能执行多次" : ""}。${i.handling}`;

export const dependencyLabel = (d: WorkflowDependency): { name: string; detail: string } => {
  switch (d.kind) {
    case "agent":
      return { name: `助手 ${d.name}`, detail: d.model ?? "" };
    case "provider":
      return { name: `模型服务 ${d.name}`, detail: d.model };
    case "http":
      return { name: `HTTP 连接 ${d.name}`, detail: d.baseUrl };
    case "skill":
      return { name: `Skill ${d.name}`, detail: `r${d.revision}` };
    case "approval":
      return { name: `审批流程 ${d.name}`, detail: "" };
    case "subflow":
      return { name: `子流程 ${d.name}`, detail: `v${d.version}` };
    case "mcp":
      return { name: `${d.serverName} · ${d.toolName}`, detail: d.schemaHash.slice(0, 8) };
  }
};

type Person = { id: string; name: string; avatarColor: string };

export type PublishPreview = {
  workflowName: string;
  currentVersion: number | null;
  nextVersion: number;
  /** 回滚时为来源版本号 */
  rollbackFrom: number | null;
  /** 运行身份固定为提交发布的人 */
  runAs: Person;
  sideEffects: SideEffectItem[];
  dependencies: WorkflowDependency[];
};

export type WorkflowVersionItem = {
  id: string;
  version: number;
  status: string;
  current: boolean;
  contentHash: string;
  note: string | null;
  rollbackFrom: number | null;
  /** 账号已删除时为 null */
  submittedBy: Person | null;
  createdAt: Date;
  approvalId: string | null;
  canRollback: boolean;
};
