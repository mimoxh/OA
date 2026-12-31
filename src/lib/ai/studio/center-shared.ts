/**
 * AI 协作中心（/studio）的共享常量与纯函数（客户端 / 服务端共用，不依赖数据库与 next/*）：
 * 四个面板、待拍板收件箱的来源 / 业务模块筛选、执行轨迹状态与一键套用的巡检模板。
 */
import { workflowHref } from "@/lib/workflow/href";
import { AI_ACTION_DOMAINS, AI_ACTION_SOURCES, aiActionMeta, isAiActionSource, type AiActionDomain, type AiActionSource } from "../actions/catalog";

export const STUDIO_TABS = [
  { key: "inbox", label: "待我拍板", short: "待拍板", emoji: "📥" },
  { key: "agents", label: "多智能体与巡检", short: "智能体", emoji: "🤖" },
  { key: "activity", label: "执行轨迹与撤销", short: "执行轨迹", emoji: "🧾" },
  { key: "trust", label: "个人信任策略", short: "信任策略", emoji: "🛡️" },
] as const;
export type StudioTab = (typeof STUDIO_TABS)[number]["key"];

export function parseStudioTab(v: unknown): StudioTab {
  return STUDIO_TABS.some((t) => t.key === v) ? (v as StudioTab) : "inbox";
}

/** 收件箱的业务模块筛选（审批与日程合并为「审批日程」，通讯录收件箱并入「IM 沟通」） */
export const STUDIO_MODULES = [
  { key: "docs", label: "云文档", emoji: "📄", domains: ["docs"] },
  { key: "pms", label: "项目任务", emoji: "📁", domains: ["pms"] },
  { key: "crm", label: "客户商机", emoji: "👥", domains: ["crm"] },
  { key: "oa", label: "审批日程", emoji: "📝", domains: ["oa", "calendar"] },
  { key: "im", label: "IM 沟通", emoji: "💬", domains: ["im", "org"] },
  { key: "workflow", label: "工作流", emoji: "🔀", domains: ["workflow"] },
] as const satisfies readonly { key: string; label: string; emoji: string; domains: readonly AiActionDomain[] }[];
export type StudioModule = (typeof STUDIO_MODULES)[number]["key"];

export function isStudioModule(v: unknown): v is StudioModule {
  return STUDIO_MODULES.some((m) => m.key === v);
}

/** 旧版 7 类 AI 草稿（Phase 1 之前的 kind）所属业务域 */
export const LEGACY_DRAFT_DOMAIN: Record<string, AiActionDomain> = {
  create_doc: "docs",
  create_task: "pms",
  approval_draft: "oa",
  create_event: "calendar",
  crm_followup: "crm",
  send_message: "im",
  create_reminder: "im",
};

/** 动作名（或旧草稿 kind）→ 业务域 */
export function domainOfAction(name: string | null | undefined): AiActionDomain | null {
  if (!name) return null;
  return (aiActionMeta(name)?.domain as AiActionDomain | undefined) ?? LEGACY_DRAFT_DOMAIN[name] ?? null;
}

export function moduleOfDomain(domain: AiActionDomain | null | undefined): StudioModule | null {
  if (!domain) return null;
  return STUDIO_MODULES.find((m) => (m.domains as readonly string[]).includes(domain))?.key ?? null;
}

export function domainMeta(domain: string | null | undefined) {
  return AI_ACTION_DOMAINS.find((d) => d.key === domain) ?? null;
}

/**
 * 草稿 / 计划的实际来源：Phase 3 之前 AI Studio 侧栏里生成的卡片 source 也是 im，按所在会话的 studio 标记识别；
 * 未知取值按 IM 对话处理。
 */
export function effectiveSource(source: string | null | undefined, studioConversation: boolean | null | undefined): AiActionSource {
  if (source === "im" && studioConversation) return "studio";
  return isAiActionSource(source) ? source : "im";
}

export { AI_ACTION_SOURCES as STUDIO_SOURCES };

/** 执行轨迹的状态筛选 */
export const ACTIVITY_STATUSES = [
  { key: "executed", label: "已执行", color: "green" },
  { key: "undone", label: "已撤销", color: "gray" },
  { key: "rejected", label: "已拒绝 / 已终止", color: "gray" },
  { key: "failed", label: "失败 / 部分失败", color: "red" },
] as const;
export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number]["key"];

export function isActivityStatus(v: unknown): v is ActivityStatus {
  return ACTIVITY_STATUSES.some((s) => s.key === v);
}

// ── 一键套用的高频巡检模板（以本人身份定时运行内置助手；写操作只生成待拍板卡片） ──

export type InspectionTemplate = {
  key: string;
  emoji: string;
  name: string;
  description: string;
  scheduleKind: "DAILY" | "WEEKLY";
  timeOfDay: string;
  weekdays: number[];
  prompt: string;
  /** 巡检需要助手启用的动作：缺少时只能汇报、不能生成待拍板建议 */
  tools: string[];
};

export const INSPECTION_TEMPLATES: InspectionTemplate[] = [
  {
    key: "overdue_tasks",
    emoji: "📋",
    name: "每日待办与逾期任务巡检",
    description: "每个工作日 09:00 汇总今日到期与已逾期任务，对逾期任务提出顺延截止日期 / 调整优先级的待拍板建议",
    scheduleKind: "WEEKLY",
    timeOfDay: "09:00",
    weekdays: [1, 2, 3, 4, 5],
    prompt:
      "【每日待办与逾期任务巡检】检查我负责的未完成任务：列出今天到期与已逾期的任务。对仍需推进的逾期任务，用 pms_update_task 提出把截止日期顺延到合适日期或调整优先级的建议（只会生成待拍板卡片，不要声称已修改）。没有逾期任务时只汇报今日到期清单。",
    tools: ["pms_list_tasks", "pms_update_task"],
  },
  {
    key: "stale_opportunities",
    emoji: "💼",
    name: "CRM 商机停滞跟进巡检",
    description: "每周一 10:00 找出 14 天未跟进的进行中商机，起草跟进记录 / 推进阶段的待拍板建议",
    scheduleKind: "WEEKLY",
    timeOfDay: "10:00",
    weekdays: [1],
    prompt:
      "【CRM 商机停滞跟进巡检】查找我负责的、14 天以上没有新跟进记录且仍在推进中的商机。为每个停滞商机用 crm_create_followup 起草一条跟进计划；确有进展的用 crm_change_opportunity_stage 提出推进阶段建议（都只会生成待拍板卡片）。最后汇总停滞商机清单。",
    tools: ["crm_get_customer_360", "crm_create_followup", "crm_change_opportunity_stage"],
  },
  {
    key: "today_briefing",
    emoji: "📅",
    name: "今日日程与会议准备简报",
    description: "每天 08:30 汇总今日日程与会议准备事项，发现冲突时提出改期待拍板建议",
    scheduleKind: "DAILY",
    timeOfDay: "08:30",
    weekdays: [],
    prompt:
      "【今日日程与会议准备简报】汇总我今天的日程与会议，列出每个会议需要准备的材料；发现时间冲突时用 calendar_update_event 提出改期建议（只会生成待拍板卡片）。",
    tools: ["calendar_list_events", "calendar_update_event"],
  },
  {
    key: "approval_digest",
    emoji: "📝",
    name: "待我审批与收件箱整理",
    description: "每个工作日 17:30 汇总待我审批的单据与处理建议（L3 强确认卡），并建议批量整理已过时的通知",
    scheduleKind: "WEEKLY",
    timeOfDay: "17:30",
    weekdays: [1, 2, 3, 4, 5],
    prompt:
      "【待我审批与收件箱整理】列出待我审批的单据并给出处理建议：用 oa_decide_approval 生成需要我二次强确认的审批卡（不要替我决定）；收件箱里已过时的系统通知用 inbox_triage_notifications 提出批量标记已读的建议。",
    tools: ["oa_get_approval_detail", "oa_decide_approval", "inbox_triage_notifications"],
  },
];

export function inspectionTemplate(key: string): InspectionTemplate | null {
  return INSPECTION_TEMPLATES.find((t) => t.key === key) ?? null;
}

/** 业务对象 → 目标业务页（卡片本身没有链接时的兜底） */
export function entityHref(entityType: string | null | undefined, entityId: string | null | undefined): string | null {
  if (!entityType) return null;
  switch (entityType) {
    case "document":
      return entityId ? `/docs/${entityId}` : "/docs";
    case "space":
      return entityId ? `/docs?space=${entityId}` : "/docs";
    case "customer":
      return entityId ? `/crm/customers/${entityId}` : "/crm/customers";
    case "opportunity":
      return entityId ? `/crm/opportunities/${entityId}` : "/crm/opportunities";
    case "approval":
      return entityId ? `/oa/approvals/${entityId}` : "/oa/approvals";
    case "project":
      return entityId ? `/pms/projects/${entityId}` : "/pms";
    case "conversation":
      return entityId ? `/messages/${entityId}` : "/messages";
    case "event":
      return "/oa/calendar";
    case "workflow":
      return workflowHref(entityId ?? undefined);
    case "inbox":
      return "/inbox";
    default:
      return null;
  }
}
