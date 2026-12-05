/**
 * 高频协作场景模板（Scenario Playbooks，客户端 / 服务端共用，不依赖数据库与 next/*）：
 * 在「AI 协作中心」首页与 AI Studio 侧栏空状态 / 模板面板中按当前用户实际拥有的模块权限展示，点击后把结构化引导提示词交给 AI Studio，
 * 由助手按提示读取数据并以 propose_action_plan 一次提交多步复合计划（写操作仍按 L1 / L2 / L3 治理，由本人批准后执行）。
 */
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import type { AiActionName } from "../actions/catalog";

export type StudioPlaybook = {
  key: string;
  emoji: string;
  title: string;
  description: string;
  /** 全部满足才展示（应用须启用） */
  requires: Permission[];
  /** 满足其一即可（体检类跨模块模板） */
  anyOf?: Permission[];
  /** 编排涉及的动作（模板卡片上的说明） */
  actions: AiActionName[];
  prompt: string;
};

export const STUDIO_PLAYBOOKS: StudioPlaybook[] = [
  {
    key: "meeting_minutes",
    emoji: "📝",
    title: "群聊 / 讨论转会议纪要与待办",
    description: "读取群聊讨论 → 新建纪要云文档 + 按负责人拆解待办，一张复合计划卡确认",
    requires: ["docs:edit", "pms:view"],
    actions: ["im_list_conversations", "im_read_messages", "docs_create_page", "pms_create_task", "propose_action_plan"],
    prompt:
      "【场景模板：群聊转会议纪要与待办】请先用 im_list_conversations 找到我最近活跃的群聊（我指定了群名时用指定的群），用 im_read_messages 读取今天的讨论，整理成会议纪要（议题、结论、待办事项、负责人与截止时间）。然后调用 propose_action_plan 一次提交复合计划：第 1 步 docs_create_page 在我的个人空间新建纪要文档；后续步骤用 pms_create_task 为每个待办创建任务，描述里附上纪要链接 {{$step.0.href}}。计划由我确认后执行。",
  },
  {
    key: "database_batch",
    emoji: "📊",
    title: "多维表格批量录入与整理",
    description: "按当前多维表格的字段结构批量新增或修正记录（单选 / 人员 / 日期自动校验）",
    requires: ["docs:edit"],
    actions: ["docs_get_database_schema", "docs_query_database_rows", "docs_insert_database_rows", "docs_update_database_row"],
    prompt:
      "【场景模板：多维表格批量录入与整理】请先用 docs_get_database_schema 读取当前（或我指定的）多维表格的字段结构，并告诉我各字段的填写方式；然后把我提供的内容整理成记录，用 docs_insert_database_rows 批量新增（每次最多 20 条，单选 / 多选只用已有选项）；需要修正的已有记录先用 docs_query_database_rows 找到，再用 docs_update_database_row 修改。",
  },
  {
    key: "project_kickoff",
    emoji: "🚀",
    title: "新项目立项与里程碑拆解",
    description: "创建项目 → 建立里程碑 → 拆解首批核心任务，后续步骤自动引用前序产出",
    requires: ["pms:write"],
    actions: ["pms_create_project", "pms_create_milestone", "pms_create_task", "propose_action_plan"],
    prompt:
      "【场景模板：新项目立项与里程碑拆解】请帮我立项：根据我描述的项目目标，调用 propose_action_plan 提交复合计划——第 1 步 pms_create_project 新建项目（负责人为我）；接着用 pms_create_milestone 建立 2~3 个里程碑（project 填 {{$step.0.projectId}}）；最后用 pms_create_task 拆解首批核心任务（project 填 {{$step.0.projectId}}，并关联对应里程碑）。如果我还没说明项目名称与目标，请先问我。",
  },
  {
    key: "customer_visit",
    emoji: "💼",
    title: "客户拜访全闭环",
    description: "记录跟进纪要 → 更新联系人 / 推进商机阶段 → 预约下次跟进日程",
    requires: ["crm:write", "oa:view"],
    actions: ["crm_create_followup", "crm_update_contact", "crm_change_opportunity_stage", "calendar_create_event", "propose_action_plan"],
    prompt:
      "【场景模板：客户拜访全闭环】我刚拜访完客户：请调用 propose_action_plan 一次提交复合计划——crm_create_followup 记录拜访纪要；联系人信息有变化时用 crm_update_contact 或 crm_create_contact 更新；crm_change_opportunity_stage 推进商机阶段；calendar_create_event 预约下次跟进日程。先和我确认客户名称与拜访要点。",
  },
  {
    key: "weekly_report",
    emoji: "📈",
    title: "本周个人周报自动生成",
    description: "汇总本周完成任务、工时、会议日程与文档更新，生成周报云文档",
    requires: ["docs:edit"],
    actions: ["pms_list_tasks", "calendar_list_events", "docs_search", "docs_create_page"],
    prompt:
      "【场景模板：本周个人周报】请汇总我本周的工作：用 pms_list_tasks 查询本周完成与进行中的任务，calendar_list_events 查询本周的会议日程，docs_search 查看我本周更新的文档；整理成周报（本周完成、进行中、风险与阻塞、下周计划），再用 docs_create_page 在我的个人空间生成「本周工作周报」文档。",
  },
  {
    key: "health_check",
    emoji: "🩺",
    title: "跨模块工作体检与清理",
    description: "扫描逾期任务、待审单据、停滞商机与今日会议，给出批量处理建议计划卡",
    requires: [],
    anyOf: ["pms:view", "oa:view", "crm:view"],
    actions: ["pms_list_tasks", "oa_get_approval_detail", "crm_get_customer_360", "calendar_list_events", "propose_action_plan"],
    prompt:
      "【场景模板：跨模块工作体检】请扫描我的工作现状：逾期任务（pms_list_tasks，overdue）、待我审批的单据（oa_get_approval_detail，scope=todo）、14 天以上未跟进的进行中商机（crm_get_customer_360）、今天的会议（calendar_list_events）；先给出体检报告，再调用 propose_action_plan 提交批量处理建议（顺延或调整逾期任务、记录商机跟进等），审批类只生成需要我二次强确认的卡片。",
  },
];

const appOf = (perm: Permission): ModuleKey | null => {
  const m = /^(docs|oa|crm|erp|finance|wms|tms|pms):/.exec(perm);
  return m ? (m[1] as ModuleKey) : null;
};

/** 当前用户可用的场景模板：所需权限齐全且对应应用未停用 */
export function availablePlaybooks(permissions: readonly string[], disabledApps: Iterable<string> = []): StudioPlaybook[] {
  const off = new Set(disabledApps);
  const ok = (p: Permission) => hasPermission(permissions, p) && !off.has(appOf(p) ?? "");
  return STUDIO_PLAYBOOKS.filter((p) => p.requires.every(ok) && (!p.anyOf || p.anyOf.some(ok)));
}

export function playbookByKey(key: string): StudioPlaybook | null {
  return STUDIO_PLAYBOOKS.find((p) => p.key === key) ?? null;
}
