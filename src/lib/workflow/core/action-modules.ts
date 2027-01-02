/**
 * OA 动作节点按业务模块拆分：模块、名称与一致性检查，前后端共用。
 *
 * module 只决定节点的名称、图标和可选的动作；执行、审批、判级与出口都只看 actionKey。
 * 动作属于哪个模块直接取动作目录的 domain，不另建对照表。
 */
import { AI_ACTION_DEFS, actionsOfDomain, aiActionMeta, type AiActionDomain, type AiActionMeta } from "@/lib/ai/actions/catalog";
import type { ValidationIssue, WorkflowDefinition } from "./types";

/** 写进流程定义的值，只能增加，不能改名或删除：否则存量流程整份读不出来。不含 workflow 与 plan，流程不能调用它们 */
export const ACTION_MODULES = ["im", "docs", "calendar", "oa", "pms", "crm", "org"] as const satisfies readonly AiActionDomain[];
export type ActionModule = (typeof ACTION_MODULES)[number];

/** 节点的名称与说明。与 AI 设置页的域名（AI_ACTION_DOMAINS）不同，所以单独存 */
export const ACTION_MODULE_META: Record<ActionModule, { label: string; hint: string }> = {
  im: { label: "IM 沟通", hint: "查会话和聊天记录，发消息、建群、管理群" },
  docs: { label: "云文档", hint: "查找和读取文档、多维表格，新建与修订" },
  calendar: { label: "日历", hint: "查日程和忙闲，新建、修改、回复日程" },
  oa: { label: "审批公告", hint: "查审批和公告，提交、撤回、处理审批，发公告" },
  pms: { label: "项目任务", hint: "查任务和项目，建任务、里程碑，登记工时" },
  crm: { label: "CRM 客户商机", hint: "查客户全貌，维护客户和商机，转销售单、登记回款" },
  org: { label: "通讯录收件箱", hint: "搜索同事，整理自己的收件箱" },
};

export const isActionModule = (v: unknown): v is ActionModule => (ACTION_MODULES as readonly unknown[]).includes(v);

const MODULE_OF: ReadonlyMap<string, ActionModule> = new Map(AI_ACTION_DEFS.flatMap((d) => (isActionModule(d.domain) ? [[d.name, d.domain] as const] : [])));

/** 动作所属的模块；动作不存在，或属于 workflow、plan 域时为 null */
export const moduleOfAction = (actionKey: string): ActionModule | null => MODULE_OF.get(actionKey) ?? null;

/**
 * 写了 module、但动作属于别的模块的节点。没写 module、没选动作、动作不存在都不在这里报。
 * 只在编辑、检查与送审时用：执行时不查，动作目录调整不能让已发布的流程停掉。
 */
export function moduleIssues({ nodes }: Pick<WorkflowDefinition, "nodes">): ValidationIssue[] {
  return nodes.flatMap((node): ValidationIssue[] => {
    if (node.type !== "action" || !node.config.module) return [];
    const { module, actionKey } = node.config;
    const actual = moduleOfAction(actionKey);
    if (!actual || actual === module) return [];
    const message = `动作「${aiActionMeta(actionKey)!.label}」属于「${ACTION_MODULE_META[actual].label}」（module 为 ${actual}），不是「${ACTION_MODULE_META[module].label}」的动作`;
    return [{ code: "module_mismatch", nodeId: node.id, field: "config.actionKey", message }];
  });
}

const risksOf = (a: AiActionMeta) => (a.risk === "dynamic" ? (a.riskRange ?? ["L2"]).join("/") : a.risk);

/** 给 AI 看的模块说明，从动作目录生成。full：每个模块一行写法与全部动作；keys：只有模块与动作 ID */
export function actionModuleGuide(detail: "full" | "keys"): string {
  if (detail === "keys") return ACTION_MODULES.map((m) => `${m}（${ACTION_MODULE_META[m].label}）：${actionsOfDomain(m).map((a) => a.name).join("、")}`).join("；\n");
  return ACTION_MODULES.map((m) => {
    const list = (access: "read" | "write") =>
      actionsOfDomain(m)
        .filter((a) => a.access === access)
        .map((a) => `${a.name}（${a.label}${access === "write" ? `，${risksOf(a)}` : ""}）`)
        .join("、");
    const { label, hint } = ACTION_MODULE_META[m];
    return `- action，module 为 "${m}"（${label}）：{ "module": "${m}", "actionKey", "args": [{ "key", "value": 表达式 }] }。${hint}。查询：${list("read")}。操作：${list("write")}`;
  }).join("\n");
}
