/** 版本与送审的类型和文案，页面与服务端共用 */
import { aiActionMeta } from "@/lib/ai/actions/catalog";
import type { StatusMeta } from "@/lib/labels";
import type { PublishTier } from "./publish-tier";
import { ACTION_MODULE_META, isActionModule, type ActionModule } from "./core/action-modules";
import { DATABASE_ACCESS_LABELS, type DatabaseAccessMode } from "./connect/databases-shared";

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
  /** id 是子流程的 Workflow.id，运行时只用 versionId 这个版本。effects：这个版本里有副作用的操作，含更下层的 */
  | { kind: "subflow"; id: string; name: string; versionId: string; version: number; effects?: SideEffectItem[] }
  /** 地址不写进审批单。accessMode 是送审时的，执行时按登记的现值 */
  | { kind: "database"; id: string; name: string; accessMode: DatabaseAccessMode }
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

/** 版本里一个有副作用的节点。子流程里的展开列出，nodeId 写作「子流程节点/里面的节点」 */
export type SideEffectItem = {
  nodeId: string;
  nodeName: string;
  kind: "http" | "mcp" | "skill" | "action" | "approval" | "sql" | "subflow";
  /** OA 动作所属的业务模块；旧节点与以前存下的审批单没有，也可能是这个版本不认识的值 */
  module?: ActionModule;
  /** 具体调用什么：方法与地址、Server 与工具、Skill 与修订号、动作名 */
  target: string;
  /** 只有 OA 动作（含 Skill 封装的）有等级；按目标动态判级的列出全部可能 */
  risks: RiskLevel[];
  /** 无人值守时怎么处理 */
  handling: string;
  /** 在循环体内，一次运行可能执行多次 */
  inLoop: boolean;
};

export const SIDE_EFFECT_KIND: Record<SideEffectItem["kind"], string> = { http: "HTTP 请求", mcp: "MCP 工具", skill: "Skill", action: "OA 动作", approval: "人工审批", sql: "SQL 写入", subflow: "子流程" };

/** 这一项的类别名称：OA 动作写模块名，没有或不认识时写「OA 动作」。展示副作用的地方都用它 */
export const sideEffectKind = (i: Pick<SideEffectItem, "kind" | "module">): string => (i.kind === "action" && isActionModule(i.module) ? ACTION_MODULE_META[i.module].label : SIDE_EFFECT_KIND[i.kind]);

export const RISK_COLOR: Record<RiskLevel, StatusMeta["color"]> = { L1: "green", L2: "yellow", L3: "red" };

export const UNATTENDED_RULES = [
  "开放自动执行的 L1 动作：自动执行，10 分钟内可撤销；超过频率上限，或因多次撤销、失败被暂停时，改为待拍板",
  "其余 L1 与全部 L2、L3 动作：进入待拍板，由运行身份本人确认后继续",
  "有副作用的 HTTP、MCP 调用与外部数据库写入：审批通过即视为授权，自动执行。Skill 按它封装的调用处理，封装 OA 动作的同样按等级",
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
  `${i.nodeName}：${sideEffectKind(i)} ${i.target}${i.risks.length ? `（${i.risks.join(" / ")}）` : ""}${i.inLoop ? "，循环内可能执行多次" : ""}。${i.handling}`;

/** 审批人要逐字看的内容：脚本与 SQL 全文、等待规则、锁定的子流程 */
export type ReviewItem = {
  nodeId: string;
  nodeName: string;
  kind: "js" | "sql" | "delay" | "subflow";
  /** 在哪里执行、怎么执行 */
  summary: string;
  /** 脚本或语句全文，不截短 */
  code?: string;
  /** 传入的变量或参数，值是表达式 */
  bindings: { key: string; value: string }[];
};

export const REVIEW_KIND: Record<ReviewItem["kind"], string> = { js: "JS 脚本", sql: "SQL", delay: "等待", subflow: "子流程" };

/** 审批单里的文字与逐项数据，与 sideEffects 的两份相同 */
export const REVIEW_FIELD = { name: "contents", label: "脚本、SQL、等待与子流程", type: "textarea" } as const;
export const REVIEW_ITEMS_KEY = "contentItems";

/** 为什么要审批，逐行列出。以前安装的库里表单没有这一项，详情页另外补上 */
export const REASONS_FIELD = { name: "reviewReasons", label: "需要审批的原因", type: "textarea" } as const;

/** 没有或结构不对时为 null，改为显示文字字段 */
export function readReviewItems(formData: Record<string, unknown>): ReviewItem[] | null {
  const items = formData[REVIEW_ITEMS_KEY];
  const valid = (i: ReviewItem | null) =>
    !!i && text(i.nodeId) && text(i.nodeName) && text(i.summary) && Object.hasOwn(REVIEW_KIND, i.kind) && (i.code === undefined || text(i.code)) && Array.isArray(i.bindings) && i.bindings.every((b: { key: unknown; value: unknown } | null) => !!b && text(b.key) && text(b.value));
  return Array.isArray(items) && items.every(valid) ? items : null;
}

export const reviewText = (i: ReviewItem) => [`${i.nodeName}：${REVIEW_KIND[i.kind]}，${i.summary}`, ...i.bindings.map((b) => `  ${b.key} = ${b.value}`), ...(i.code === undefined ? [] : [i.code])].join("\n");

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
    case "database":
      return { name: `外部数据库 ${d.name}`, detail: DATABASE_ACCESS_LABELS[d.accessMode] };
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
  tier: PublishTier;
  /** 运行身份固定为提交发布的人 */
  runAs: Person;
  sideEffects: SideEffectItem[];
  contents: ReviewItem[];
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
  /** 免审与回滚例外没有审批单 */
  approvalId: string | null;
  /** 免审的依据、修改说明与回滚来源，整句 */
  exemption: string | null;
  canRollback: boolean;
};
