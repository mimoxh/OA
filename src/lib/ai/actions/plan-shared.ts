/**
 * 多步复合执行计划（AiActionPlan）的共享常量与纯函数（客户端 / 服务端共用，不依赖数据库与 next/*）：
 * 计划 / 步骤状态文案，以及后续步骤引用前序步骤产出的占位解析（{{$step.N.字段}}，N 从 0 开始）。
 */
import { CUSTOMER_LEVEL, CUSTOMER_STATUS, FOLLOWUP_TYPE, MILESTONE_STATUS, OPPORTUNITY_STAGE, PROJECT_STATUS, TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { AI_ACTION_OUTPUTS, type AiActionName } from "./catalog";

export const PLAN_MIN_STEPS = 2;
export const PLAN_MAX_STEPS = 8;

export const PLAN_STATUSES = ["PENDING", "RUNNING", "COMPLETED", "PARTIAL_FAILED", "CANCELED"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const PLAN_STEP_STATUSES = ["pending", "running", "succeeded", "failed", "skipped", "canceled", "undone"] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

type Color = "blue" | "green" | "red" | "gray" | "orange";

export const PLAN_STATUS_META: Record<PlanStatus, { label: string; color: Color }> = {
  PENDING: { label: "待批准", color: "blue" },
  RUNNING: { label: "执行中", color: "orange" },
  COMPLETED: { label: "已完成", color: "green" },
  PARTIAL_FAILED: { label: "部分失败", color: "red" },
  CANCELED: { label: "已终止", color: "gray" },
};

export const PLAN_STEP_STATUS_META: Record<PlanStepStatus, { label: string; color: Color }> = {
  pending: { label: "待执行", color: "gray" },
  running: { label: "执行中", color: "orange" },
  succeeded: { label: "成功", color: "green" },
  failed: { label: "失败", color: "red" },
  skipped: { label: "已跳过", color: "gray" },
  canceled: { label: "已终止", color: "gray" },
  undone: { label: "已撤销", color: "gray" },
};

/** 一个占位引用：第 step 步（从 0 开始）的 field 字段 */
export type StepRef = { step: number; field: string };

const REF = String.raw`\$step(?:\.(\d+)|\[(\d+)\])\.([A-Za-z_][A-Za-z0-9_]*)`;
/** {{$step.0.id}} / {{ $step[0].documentId }}，可嵌在任意字符串中 */
const TEMPLATE_RE = () => new RegExp(String.raw`\{\{\s*${REF}\s*\}\}`, "g");
/** 整个字符串就是一个引用：$step.0.id / $step[0].projectId */
const BARE_RE = new RegExp(String.raw`^\s*${REF}\s*$`);

const toRef = (m: RegExpExecArray | RegExpMatchArray): StepRef => ({ step: Number(m[1] ?? m[2]), field: m[3] });

function refsInString(s: string): StepRef[] {
  const bare = BARE_RE.exec(s);
  if (bare) return [toRef(bare)];
  return [...s.matchAll(TEMPLATE_RE())].map(toRef);
}

/** 深度扫描参数中的全部占位引用（对象 / 数组里的字符串） */
export function findStepRefs(value: unknown): StepRef[] {
  if (typeof value === "string") return refsInString(value);
  if (Array.isArray(value)) return value.flatMap(findStepRefs);
  if (value && typeof value === "object") return Object.values(value).flatMap(findStepRefs);
  return [];
}

/** 占位引用解析失败：引用的步骤还没有产出，或产出里没有该字段 */
export class StepRefError extends Error {}

/**
 * 把参数中的占位引用替换为前序步骤的实际产出：整串引用替换为原值，嵌在文字里的引用按文本插入。
 * lookup 返回 undefined 表示该步骤没有该产出（抛 StepRefError）。
 */
export function resolveStepRefs(value: unknown, lookup: (ref: StepRef) => string | null | undefined): unknown {
  const get = (ref: StepRef) => {
    const v = lookup(ref);
    if (v === undefined) throw new StepRefError(`第 ${ref.step + 1} 步没有可引用的产出「${ref.field}」`);
    return v;
  };
  if (typeof value === "string") {
    const bare = BARE_RE.exec(value);
    if (bare) return get(toRef(bare));
    return value.replace(TEMPLATE_RE(), (...m) => String(get(toRef(m as unknown as RegExpMatchArray)) ?? ""));
  }
  if (Array.isArray(value)) return value.map((v) => resolveStepRefs(v, lookup));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveStepRefs(v, lookup)]));
  return value;
}

/** 卡片展示：把占位引用换成可读的「‹第 N 步·字段›」 */
export function describeStepRefs(value: string): string {
  const bare = BARE_RE.exec(value);
  if (bare) {
    const r = toRef(bare);
    return `‹第 ${r.step + 1} 步·${r.field}›`;
  }
  return value.replace(TEMPLATE_RE(), (...m) => {
    const r = toRef(m as unknown as RegExpMatchArray);
    return `‹第 ${r.step + 1} 步·${r.field}›`;
  });
}

/** 某动作执行后可被引用的产出字段 */
export function actionOutputs(name: string): readonly string[] {
  return AI_ACTION_OUTPUTS[name as AiActionName] ?? ["title", "href"];
}

/**
 * 校验引用：只能引用排在前面的步骤，且字段必须是该步骤动作的产出；返回依赖的步骤序号（升序去重）。
 * actions[i] 为第 i 步的动作名。
 */
export function checkStepRefs(index: number, args: unknown, actions: readonly string[]): number[] {
  const deps = new Set<number>();
  for (const ref of findStepRefs(args)) {
    if (ref.step >= index) throw new StepRefError(`第 ${index + 1} 步只能引用前面步骤的产出（不能引用第 ${ref.step + 1} 步）`);
    if (ref.step < 0 || ref.step >= actions.length) throw new StepRefError(`第 ${index + 1} 步引用的第 ${ref.step + 1} 步不存在`);
    const outputs = actionOutputs(actions[ref.step]);
    if (!outputs.includes(ref.field)) {
      throw new StepRefError(`第 ${index + 1} 步引用的「${ref.field}」不是第 ${ref.step + 1} 步的产出（可引用：${outputs.join("、")}）`);
    }
    deps.add(ref.step);
  }
  return [...deps].sort((a, b) => a - b);
}

// ── 计划卡：依赖前序产出的未决步骤的参数摘要（中文标签） ──

/** 写动作参数名 → 中文标签（覆盖全部写动作的顶层参数；同名参数在不同动作里含义不同时见 PLAN_ARG_LABELS_BY_ACTION） */
export const PLAN_ARG_LABELS: Record<string, string> = {
  title: "标题",
  summary: "摘要",
  description: "描述",
  content: "内容",
  heading: "章节标题",
  mode: "修订方式",
  documentId: "文档",
  spaceId: "文档空间",
  space: "文档空间",
  parentId: "上级页面",
  target: "发送对象",
  conversationId: "会话",
  eventId: "日程",
  startAt: "开始时间",
  endAt: "结束时间",
  durationMinutes: "时长（分钟）",
  allDay: "全天",
  location: "地点",
  attendees: "参会人",
  addAttendees: "新增参会人",
  removeAttendees: "移除参会人",
  cancel: "取消日程",
  status: "状态",
  flow: "审批流程",
  formData: "表单内容",
  instanceId: "审批单",
  decision: "审批决定",
  comment: "审批意见",
  reason: "理由",
  project: "项目",
  projectId: "项目",
  taskId: "任务",
  messageIds: "聊天文件",
  docIds: "云文档",
  uploadTokens: "上传的文件",
  files: "文件内容",
  priority: "优先级",
  dueDate: "截止日期",
  startDate: "开始日期",
  assignee: "负责人",
  collaborators: "协作人",
  milestone: "里程碑",
  subtasks: "子任务",
  customer: "客户",
  customerId: "客户",
  name: "名称",
  industry: "行业",
  level: "客户等级",
  source: "客户来源",
  phone: "电话",
  email: "邮箱",
  address: "地址",
  remark: "备注",
  owner: "负责人",
  contact: "联系人",
  opportunity: "商机",
  opportunityId: "商机",
  amount: "金额（元）",
  expectedCloseDate: "预计成交日期",
  probability: "赢率（%）",
  stage: "阶段",
  type: "类型",
  nextAt: "下次跟进",
  action: "操作",
  ids: "通知",
  unreadOnly: "只看未读",
  all: "全部",
  limit: "条数",
  databaseId: "多维表格",
  rows: "记录",
  row: "记录",
  values: "字段值",
  query: "查找关键词",
  quote: "引用原文",
  replyTo: "回复评论",
  members: "成员",
  intro: "开场说明",
  group: "群聊",
  notice: "群公告",
  conversation: "会话",
  pinned: "置顶",
  muted: "免打扰",
  announcementId: "公告",
  category: "公告分类",
  notifyAll: "通知全员",
  visibility: "可见范围",
  endDate: "结束日期",
  budget: "预算（元）",
  createDocSpace: "创建项目文档空间",
  hours: "工时（小时）",
  date: "日期",
  note: "工作说明",
  isPrimary: "主联系人",
  items: "订单明细",
  warehouse: "发货仓库",
  shippingAddress: "收货地址",
  consignee: "收货人",
  consigneePhone: "收货电话",
  invoice: "应收发票",
  salesOrder: "销售订单",
  method: "收款方式",
  paidAt: "收款日期",
  memo: "备注",
};

export const PLAN_ARG_LABELS_BY_ACTION: Partial<Record<AiActionName, Record<string, string>>> = {
  pms_create_task: { parentId: "父任务", description: "任务描述" },
  pms_update_task: { status: "任务状态", description: "任务描述" },
  pms_add_task_comment: { content: "评论内容" },
  docs_create_page: { content: "页面正文", title: "页面标题" },
  docs_patch_content: { content: "修订内容" },
  im_send_message: { content: "消息正文" },
  calendar_create_event: { title: "日程标题", description: "日程说明" },
  calendar_update_event: { description: "日程说明" },
  calendar_respond_event: { status: "回复" },
  crm_upsert_customer: { status: "客户状态", name: "客户名称" },
  crm_upsert_opportunity: { name: "商机名称" },
  crm_change_opportunity_stage: { reason: "赢输单说明" },
  crm_create_followup: { type: "跟进方式", content: "跟进内容" },
  oa_withdraw_approval: { reason: "撤回原因" },
  inbox_triage_notifications: { type: "通知类型" },
  docs_add_comment: { content: "评论内容" },
  im_create_group: { name: "群名称" },
  im_update_group: { name: "新群名称" },
  oa_publish_announcement: { content: "公告正文", title: "公告标题" },
  pms_create_project: { name: "项目名称", status: "项目状态", description: "项目说明" },
  pms_create_milestone: { name: "里程碑名称", description: "里程碑说明" },
  pms_update_milestone: { name: "里程碑名称", status: "里程碑状态", description: "里程碑说明" },
  crm_create_contact: { name: "联系人姓名", title: "职位" },
  crm_update_contact: { name: "联系人姓名", title: "职位" },
};

/** 参数名的中文标签；未知参数名返回 undefined（调用方回退到 Schema 描述或原名） */
export function planArgLabel(key: string, action?: string | null): string | undefined {
  return (action ? PLAN_ARG_LABELS_BY_ACTION[action as AiActionName]?.[key] : undefined) ?? PLAN_ARG_LABELS[key];
}

const PATCH_MODES: Record<string, string> = { append: "文末追加", prepend: "文首插入", replace_section: "替换章节", replace_all: "整篇替换" };
const RSVP: Record<string, string> = { accepted: "接受", tentative: "待定", declined: "拒绝" };
const DECISIONS: Record<string, string> = { approve: "同意", reject: "驳回" };
const NOTIFY_ACTIONS: Record<string, string> = { list: "查询", mark_read: "标记已读" };
const VISIBILITY: Record<string, string> = { PRIVATE: "仅成员可见", PUBLIC: "公开" };
const labelsOf = (m: Record<string, { label: string }>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.label]));

/** 枚举参数值的中文（整串就是枚举代码时才替换；含占位引用或自由文本的原样返回） */
export function planArgValue(key: string, value: string, action?: string | null): string {
  const v = value.trim();
  if (v === "true" || v === "false") return v === "true" ? "是" : "否";
  const dict: Record<string, string> | null =
    key === "priority"
      ? labelsOf(TASK_PRIORITY)
      : key === "stage"
        ? labelsOf(OPPORTUNITY_STAGE)
        : key === "decision"
          ? DECISIONS
          : key === "mode" && action === "docs_patch_content"
            ? PATCH_MODES
            : key === "level"
              ? labelsOf(CUSTOMER_LEVEL)
              : key === "action" && action === "inbox_triage_notifications"
                ? NOTIFY_ACTIONS
                : key === "type" && action === "crm_create_followup"
                  ? FOLLOWUP_TYPE
                  : key === "status"
                    ? action === "calendar_respond_event"
                      ? RSVP
                      : action === "crm_upsert_customer"
                        ? labelsOf(CUSTOMER_STATUS)
                        : action === "pms_update_milestone"
                          ? labelsOf(MILESTONE_STATUS)
                          : action === "pms_create_project"
                            ? labelsOf(PROJECT_STATUS)
                            : labelsOf(TASK_STATUS)
                    : key === "visibility"
                      ? VISIBILITY
                      : null;
  return dict?.[v] ?? value;
}
