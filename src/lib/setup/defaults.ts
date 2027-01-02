import { DEFAULT_ACCOUNTS } from "@/lib/services/ledger";
import type { DbClient } from "@/lib/db";
import type { Permission } from "@/lib/permissions";
import type { DataScopeMap } from "@/lib/auth/data-scope";

/** 模板使用细粒度权限点（permVersion = 2）；dataScopes 未列出的模块使用默认档位 */
export type RoleTemplate = {
  key: string;
  name: string;
  description?: string;
  permissions: Permission[];
  dataScopes?: Partial<DataScopeMap>;
  system?: boolean;
};

export type ApprovalFlowTemplate = {
  key: string;
  name: string;
  category: string;
  icon: string;
  description: string;
  system?: boolean;
  formSchema: { name: string; label: string; type: string; required?: boolean; options?: string[] }[];
  steps: { name: string; approverType: string; roleKey?: string }[];
};

const DOCS_WRITER: Permission[] = ["docs:view", "docs:edit", "docs:space_create"];

/**
 * 内置角色：admin（超级管理员）/ member 为系统角色，其余为可修改的岗位模板（审批流程按 roleKey 引用）。
 * 销售只做销售单、采购只做采购单与供应商，不再共用 ERP 全部权限。
 * 导出（<模块>:export）只给总经理、财务（财务）与仓库（仓储）；销售默认没有，客户名单由管理员按需授权。
 */
export const ROLE_TEMPLATES: RoleTemplate[] = [
  { key: "admin", name: "超级管理员", description: "拥有全部权限，系统内置且不可修改", permissions: ["admin"], system: true },
  {
    key: "manager",
    name: "总经理",
    permissions: [
      ...DOCS_WRITER,
      "docs:trash_empty",
      "oa:view",
      "oa:announcement",
      "oa:flow",
      "oa:approval_all",
      "crm:view",
      "crm:export",
      "erp:view",
      "erp:cost_view",
      "erp:export",
      "finance:view",
      "finance:export",
      "wms:view",
      "wms:export",
      "tms:view",
      "pms:view",
      "pms:write",
      "pms:manage",
      "orca:view",
      "webhook:use",
      "ai:use",
    ],
  },
  {
    key: "sales",
    name: "销售",
    permissions: [...DOCS_WRITER, "oa:view", "crm:view", "crm:write", "erp:view", "erp:sales", "wms:view", "tms:view", "pms:view", "webhook:use", "ai:use"],
    dataScopes: { crm: "SELF", erp: "SELF" },
  },
  {
    key: "buyer",
    name: "采购",
    permissions: [...DOCS_WRITER, "oa:view", "erp:view", "erp:cost_view", "erp:product", "erp:supplier", "erp:purchase", "wms:view", "webhook:use", "ai:use"],
    dataScopes: { erp: "DEPT_AND_CHILDREN" },
  },
  {
    key: "warehouse",
    name: "仓库管理员",
    permissions: [...DOCS_WRITER, "oa:view", "erp:view", "wms:view", "wms:write", "wms:manage", "wms:export", "tms:view", "webhook:use", "ai:use"],
  },
  {
    key: "dispatcher",
    name: "运输调度",
    permissions: [...DOCS_WRITER, "oa:view", "wms:view", "tms:view", "tms:write", "tms:manage", "webhook:use", "ai:use"],
  },
  { key: "driver", name: "司机", permissions: ["docs:view", "oa:view", "tms:view", "webhook:use", "ai:use"], dataScopes: { tms: "SELF" } },
  {
    key: "pm",
    name: "项目经理",
    permissions: [...DOCS_WRITER, "oa:view", "crm:view", "pms:view", "pms:write", "pms:manage", "orca:view", "webhook:use", "ai:use"],
  },
  {
    key: "finance",
    name: "财务",
    permissions: [...DOCS_WRITER, "oa:view", "erp:view", "erp:cost_view", "finance:view", "finance:payment", "finance:voucher", "finance:void", "finance:export", "webhook:use", "ai:use"],
  },
  {
    key: "member",
    name: "普通员工",
    permissions: [...DOCS_WRITER, "oa:view", "pms:view", "orca:view", "webhook:use", "ai:use"],
    dataScopes: { pms: "SELF" },
    system: true,
  },
];

/** 角色模板的建表数据 */
export function roleTemplateData(r: RoleTemplate) {
  return {
    key: r.key,
    name: r.name,
    description: r.description ?? null,
    permissions: JSON.stringify(r.permissions),
    permVersion: 2,
    dataScopes: JSON.stringify(r.dataScopes ?? {}),
    system: r.system ?? false,
  };
}

/** 内置审批流程；purchase_order 由 ERP 采购单自动发起 */
export const APPROVAL_FLOW_TEMPLATES: ApprovalFlowTemplate[] = [
  {
    key: "leave",
    name: "请假",
    category: "人事",
    icon: "🌴",
    description: "年假、事假、病假、调休",
    formSchema: [
      { name: "leaveType", label: "请假类型", type: "select", required: true, options: ["年假", "事假", "病假", "调休", "婚假", "产假"] },
      { name: "startDate", label: "开始日期", type: "date", required: true },
      { name: "endDate", label: "结束日期", type: "date", required: true },
      { name: "days", label: "请假天数", type: "number", required: true },
      { name: "reason", label: "请假事由", type: "textarea", required: true },
    ],
    steps: [{ name: "直属主管审批", approverType: "manager" }],
  },
  {
    key: "expense",
    name: "费用报销",
    category: "财务",
    icon: "💰",
    description: "差旅、招待、办公等费用报销，通过后自动生成记账凭证",
    formSchema: [
      { name: "category", label: "费用类型", type: "select", required: true, options: ["差旅费", "业务招待费", "办公用品", "交通费", "其他"] },
      { name: "amount", label: "报销金额（元）", type: "number", required: true },
      { name: "date", label: "发生日期", type: "date", required: true },
      { name: "reason", label: "报销说明", type: "textarea", required: true },
    ],
    steps: [
      { name: "直属主管审批", approverType: "manager" },
      { name: "财务审核", approverType: "role", roleKey: "finance" },
    ],
  },
  {
    key: "trip",
    name: "出差",
    category: "人事",
    icon: "✈️",
    description: "出差申请",
    formSchema: [
      { name: "destination", label: "出差地点", type: "text", required: true },
      { name: "startDate", label: "出发日期", type: "date", required: true },
      { name: "endDate", label: "返回日期", type: "date", required: true },
      { name: "budget", label: "预算（元）", type: "number" },
      { name: "reason", label: "出差事由", type: "textarea", required: true },
    ],
    steps: [{ name: "直属主管审批", approverType: "manager" }],
  },
  {
    key: "general",
    name: "通用审批",
    category: "通用",
    icon: "📝",
    description: "其他事项审批",
    formSchema: [
      { name: "content", label: "审批内容", type: "textarea", required: true },
      { name: "cc", label: "知会人", type: "user" },
    ],
    steps: [{ name: "直属主管审批", approverType: "manager" }],
  },
  {
    key: "purchase_order",
    name: "采购订单审批",
    category: "业务单据",
    icon: "🛒",
    description: "ERP 采购订单提交后自动发起，通过后生成入库单",
    system: true,
    formSchema: [],
    steps: [
      { name: "部门主管审批", approverType: "manager" },
      { name: "财务审核", approverType: "role", roleKey: "finance" },
    ],
  },
  {
    key: "workflow_publish",
    name: "工作流发布",
    category: "业务单据",
    icon: "🧩",
    description: "工作流发布与回滚需要审批时自动发起，通过后切换当前版本",
    system: true,
    formSchema: [
      { name: "version", label: "版本", type: "text" },
      { name: "runAs", label: "运行身份", type: "text" },
      { name: "reviewReasons", label: "需要审批的原因", type: "textarea" },
      { name: "sideEffects", label: "有副作用的操作", type: "textarea" },
      { name: "contents", label: "脚本、SQL、等待与子流程", type: "textarea" },
      { name: "unattended", label: "无人值守时", type: "textarea" },
      { name: "note", label: "这次改了什么", type: "textarea" },
      { name: "dependencies", label: "锁定的能力", type: "textarea" },
    ],
    steps: [{ name: "直属主管审批", approverType: "manager" }],
  },
];

/** 审批流程模板的建表数据 */
export function approvalFlowTemplateData(f: ApprovalFlowTemplate) {
  return {
    key: f.key,
    name: f.name,
    category: f.category,
    icon: f.icon,
    description: f.description,
    system: f.system ?? false,
    formSchema: JSON.stringify(f.formSchema),
    steps: JSON.stringify(f.steps),
  };
}

/**
 * 新工作空间必需的基础数据：角色、会计科目、审批流程。
 * 按唯一键跳过已存在的记录，可重复执行。
 */
export async function ensureWorkspaceDefaults(client: DbClient) {
  for (const r of ROLE_TEMPLATES) {
    await client.role.upsert({
      where: { key: r.key },
      update: {},
      create: roleTemplateData(r),
    });
  }
  for (const a of DEFAULT_ACCOUNTS) {
    await client.account.upsert({ where: { code: a.code }, update: {}, create: { code: a.code, name: a.name, type: a.type } });
  }
  for (const f of APPROVAL_FLOW_TEMPLATES) {
    await client.approvalFlow.upsert({
      where: { key: f.key },
      update: {},
      create: approvalFlowTemplateData(f),
    });
  }
}

/** 以前的默认说明 */
const OLD_PUBLISH_DESCRIPTIONS = ["AI 工作流每次发布与回滚时自动发起，通过后切换当前版本", "工作流每次发布与回滚时自动发起，通过后切换当前版本"];

/** 已有的库里，还是旧默认值的说明换成新名称；管理员改过的不动。可重复执行 */
export async function refreshRenamedDefaults(client: DbClient) {
  const flow = APPROVAL_FLOW_TEMPLATES.find((f) => f.key === "workflow_publish")!;
  await client.approvalFlow.updateMany({ where: { key: flow.key, description: { in: OLD_PUBLISH_DESCRIPTIONS } }, data: { description: flow.description } });
}
