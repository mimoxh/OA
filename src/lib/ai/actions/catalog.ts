/**
 * Unified Action Gateway 的动作目录（客户端 / 服务端共用，不依赖数据库与 next/*）。
 * 每个动作一个名称，内置 AI（OpenAI / Anthropic / Gemini function calling）与 Hermes MCP 使用同一份定义；
 * 参数 Schema 与执行逻辑在 ./registry 与 ./domains/*（仅服务端）。
 */

export const AI_ACTION_DOMAINS = [
  { key: "im", label: "IM 消息", emoji: "💬" },
  { key: "docs", label: "云文档", emoji: "📄" },
  { key: "calendar", label: "日历日程", emoji: "📅" },
  { key: "oa", label: "OA 审批", emoji: "📝" },
  { key: "pms", label: "项目与任务", emoji: "📁" },
  { key: "crm", label: "CRM 客户", emoji: "👥" },
  { key: "org", label: "通讯录与收件箱", emoji: "🏢" },
  { key: "plan", label: "多步复合计划", emoji: "🧭" },
] as const;

export type AiActionDomain = (typeof AI_ACTION_DOMAINS)[number]["key"];

/** L0 只读；L1 低风险个人可逆（直接执行 + 回执卡 + 10 分钟撤销）；L2 跨人 / 重要变更（Diff 确认卡）；L3 高危（强确认卡） */
export type AiRiskLevel = "L0" | "L1" | "L2" | "L3";

export type AiActionMeta = {
  name: string;
  domain: AiActionDomain;
  label: string;
  emoji: string;
  access: "read" | "write";
  /** 默认风险等级；dynamic 表示按目标归属动态判级（见 riskHint） */
  risk: AiRiskLevel | "dynamic";
  riskHint?: string;
  /** dynamic 动作可能判出的写风险等级（个人信任策略据此决定能否开启免确认，见 ./trust-shared） */
  riskRange?: readonly Exclude<AiRiskLevel, "L0">[];
  description: string;
  /** 被本动作取代的旧工具名：存量 Agent 的 enabledTools 与模型调用旧名时平滑映射 */
  legacyAliases: readonly string[];
};

export const AI_ACTION_DEFS = [
  // ── IM 消息 ──
  { name: "im_list_conversations", domain: "im", label: "列出我的会话", emoji: "💬", access: "read", risk: "L0", description: "列出我所在的单聊 / 群聊、未读数与最近一条消息摘要", legacyAliases: [] },
  { name: "im_read_messages", domain: "im", label: "读取会话消息", emoji: "🗨️", access: "read", risk: "L0", description: "读取我所在会话的消息与话题回复（只限本人是成员的会话）", legacyAliases: [] },
  { name: "im_search_messages", domain: "im", label: "搜索聊天记录", emoji: "🔎", access: "read", risk: "L0", description: "在我所在的会话范围内全文搜索历史消息", legacyAliases: [] },
  {
    name: "im_send_message",
    domain: "im",
    label: "发送消息",
    emoji: "📤",
    access: "write",
    risk: "dynamic",
    riskHint: "内置助手：白名单直发，否则 L2 确认；Hermes：L2 确认后以本人身份发到本人所在会话",
    riskRange: ["L2"],
    description: "向我所在的会话发送消息",
    legacyAliases: ["send_im_message"],
  },
  // ── 云文档 ──
  { name: "docs_list_spaces", domain: "docs", label: "列出文档空间", emoji: "🗂️", access: "read", risk: "L0", description: "列出我可见的文档空间（个人 / 公开 / 私有）及我的编辑权限", legacyAliases: [] },
  { name: "docs_list_tree", domain: "docs", label: "读取目录树", emoji: "🌲", access: "read", risk: "L0", description: "读取某个可见空间的页面目录树", legacyAliases: [] },
  { name: "docs_search", domain: "docs", label: "搜索可见文档", emoji: "🔍", access: "read", risk: "L0", description: "按关键词或语义搜索我有权查看的云文档（混合检索 + 重排序）", legacyAliases: ["search_accessible_docs"] },
  { name: "docs_read", domain: "docs", label: "读取文档", emoji: "📖", access: "read", risk: "L0", description: "分段读取我有权查看的文档全文与大纲标题", legacyAliases: ["read_accessible_doc"] },
  {
    name: "docs_create_page",
    domain: "docs",
    label: "新建文档页面",
    emoji: "📄",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间 L1 直接执行（可撤销）；团队空间 L2 确认",
    riskRange: ["L1", "L2"],
    description: "在可编辑空间中新建页面或子页面（Markdown 正文）",
    legacyAliases: ["draft_cloud_doc"],
  },
  {
    name: "docs_patch_content",
    domain: "docs",
    label: "修订文档内容",
    emoji: "✏️",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间 L1 直接执行（版本快照一键撤销）；团队空间 L2 Diff 确认",
    riskRange: ["L1", "L2"],
    description: "以文末追加 / 文首插入 / 替换章节 / 整篇替换修订文档，协同编辑实时同步",
    legacyAliases: [],
  },
  // ── 日历日程 ──
  { name: "calendar_list_events", domain: "calendar", label: "查询我的日程", emoji: "📅", access: "read", risk: "L0", description: "按时间范围查询我组织或受邀的日程及参会状态", legacyAliases: [] },
  { name: "calendar_check_availability", domain: "calendar", label: "查询同事忙闲", emoji: "🕒", access: "read", risk: "L0", description: "查询在职同事某时间段的忙碌时段（不含日程标题与详情）", legacyAliases: [] },
  { name: "calendar_create_event", domain: "calendar", label: "新建日程", emoji: "🗓️", access: "write", risk: "L2", description: "新建日程并邀请参会人，确认后创建", legacyAliases: ["draft_calendar_event"] },
  { name: "calendar_update_event", domain: "calendar", label: "修改 / 取消日程", emoji: "🔄", access: "write", risk: "L2", description: "组织者修改日程时间、地点、参会人或取消日程（字段 Diff 确认，同步会议群）", legacyAliases: [] },
  { name: "calendar_respond_event", domain: "calendar", label: "回复日程邀请", emoji: "✋", access: "write", risk: "L1", description: "接受 / 待定 / 拒绝我收到的日程邀请（直接执行，10 分钟内可撤销）", legacyAliases: [] },
  // ── OA 审批 ──
  { name: "oa_list_approval_flows", domain: "oa", label: "列出审批流程", emoji: "📚", access: "read", risk: "L0", description: "列出已启用的审批模板及完整表单字段定义", legacyAliases: [] },
  { name: "oa_get_approval_detail", domain: "oa", label: "查询审批详情", emoji: "📝", access: "read", risk: "L0", description: "按条件查询可见审批单，或读取单个审批单的表单、审批步骤与评论", legacyAliases: ["query_accessible_approvals"] },
  { name: "oa_submit_approval", domain: "oa", label: "提交审批", emoji: "📮", access: "write", risk: "L2", description: "表单完整时生成预览卡，确认后正式提交；缺少必填项时生成预填链接", legacyAliases: ["draft_approval"] },
  { name: "oa_withdraw_approval", domain: "oa", label: "撤回审批", emoji: "↩️", access: "write", risk: "L3", description: "撤回我发起且仍在审批中的单据（高风险，需二次强确认）", legacyAliases: [] },
  { name: "oa_decide_approval", domain: "oa", label: "处理待我审批", emoji: "⚖️", access: "write", risk: "L3", description: "同意或驳回待我审批的单据（高风险，需二次强确认，驳回必须填写理由）", legacyAliases: [] },
  // ── 项目与任务 ──
  { name: "pms_list_tasks", domain: "pms", label: "查询任务", emoji: "✅", access: "read", risk: "L0", description: "按项目、负责人、状态、优先级、是否逾期查询可见任务", legacyAliases: [] },
  { name: "pms_get_project_detail", domain: "pms", label: "查询项目详情", emoji: "📁", access: "read", risk: "L0", description: "查询可见项目列表，或单个项目的成员、里程碑与任务统计", legacyAliases: ["query_accessible_projects"] },
  {
    name: "pms_create_task",
    domain: "pms",
    label: "创建任务",
    emoji: "➕",
    access: "write",
    risk: "dynamic",
    riskHint: "未指定项目时放入本人私有「个人待办」并指派本人：L1 直接执行（可撤销）；团队项目 / 指派他人 / 批量：L2 确认",
    riskRange: ["L1", "L2"],
    description: "创建任务、子任务或批量拆解任务",
    legacyAliases: ["draft_todo_task"],
  },
  {
    name: "pms_update_task",
    domain: "pms",
    label: "更新任务",
    emoji: "🛠️",
    access: "write",
    risk: "dynamic",
    riskHint: "本人负责任务的状态 / 排期 / 优先级等：L1 直接执行（可撤销）；指派他人或修改他人任务：L2 Diff 确认",
    riskRange: ["L1", "L2"],
    description: "更新任务状态、优先级、截止日期、标题描述、里程碑或负责人",
    legacyAliases: [],
  },
  {
    name: "pms_add_task_comment",
    domain: "pms",
    label: "评论任务",
    emoji: "🗒️",
    access: "write",
    risk: "dynamic",
    riskHint: "本人参与的项目：L1 直接执行（可撤销）；其他：L2 确认",
    riskRange: ["L1", "L2"],
    description: "在有权访问的任务下发表进展评论",
    legacyAliases: [],
  },
  // ── CRM ──
  { name: "crm_get_customer_360", domain: "crm", label: "客户 360 视图", emoji: "👥", access: "read", risk: "L0", description: "查询数据范围内客户 / 商机 / 跟进，或单个客户的联系人、商机、跟进与订单发票摘要", legacyAliases: ["query_accessible_crm"] },
  { name: "crm_upsert_customer", domain: "crm", label: "新建 / 更新客户", emoji: "🏢", access: "write", risk: "L2", description: "在数据范围内新建或更新客户及主联系人（字段 Diff 确认）", legacyAliases: [] },
  { name: "crm_upsert_opportunity", domain: "crm", label: "新建 / 更新商机", emoji: "💰", access: "write", risk: "L2", description: "新建或更新商机金额、预计成交日期与关联客户（字段 Diff 确认）", legacyAliases: [] },
  { name: "crm_change_opportunity_stage", domain: "crm", label: "推进商机阶段", emoji: "📈", access: "write", risk: "L2", description: "推进商机阶段及赢输单说明（阶段 Diff 确认）", legacyAliases: [] },
  { name: "crm_create_followup", domain: "crm", label: "记录客户跟进", emoji: "🤝", access: "write", risk: "L2", description: "新增客户 / 商机跟进记录及下次跟进时间", legacyAliases: ["draft_crm_followup"] },
  // ── 通讯录与收件箱 ──
  { name: "org_search_directory", domain: "org", label: "搜索通讯录", emoji: "📇", access: "read", risk: "L0", description: "查询部门树、搜索在职同事（含我设置的备注昵称）", legacyAliases: [] },
  {
    name: "inbox_triage_notifications",
    domain: "org",
    label: "整理收件箱",
    emoji: "📥",
    access: "write",
    risk: "dynamic",
    riskHint: "查询为只读；标记已读 L1 直接执行，10 分钟内可撤销",
    riskRange: ["L1"],
    description: "查询我的收件箱通知，按单条或条件标记已读",
    legacyAliases: [],
  },
  // ── 多步复合计划 ──
  {
    name: "propose_action_plan",
    domain: "plan",
    label: "提交复合计划",
    emoji: "🧭",
    access: "write",
    risk: "dynamic",
    riskHint: "一次提交 2~8 个有序写操作步骤，生成计划卡；用户勾选并批准后按序执行，每步按各自风险等级校验，含 L3 步骤须二次强确认",
    description: "跨步骤 / 跨模块的复合需求一次提交有序计划（后续步骤可引用前序步骤的产出），批准后按序执行并实时回报每步结果",
    legacyAliases: [],
  },
] as const satisfies readonly AiActionMeta[];

export type AiActionName = (typeof AI_ACTION_DEFS)[number]["name"];
export const AI_ACTION_NAMES: AiActionName[] = AI_ACTION_DEFS.map((d) => d.name);

/** 复合计划的元动作：不能作为计划中的步骤 */
export const AI_PLAN_ACTION = "propose_action_plan";

/**
 * 复合计划中各写动作执行成功后可被后续步骤引用的产出字段（{{$step.N.字段}}，N 从 0 开始）：
 * title / href 所有动作都有；其余为该动作新建或修改的对象标识。
 */
export const AI_ACTION_OUTPUTS: Partial<Record<AiActionName, readonly string[]>> = {
  im_send_message: ["id", "conversationId", "title", "href"],
  docs_create_page: ["id", "documentId", "spaceId", "title", "href"],
  docs_patch_content: ["id", "documentId", "versionId", "title", "href"],
  calendar_create_event: ["id", "eventId", "startAt", "endAt", "title", "href"],
  calendar_update_event: ["id", "eventId", "title", "href"],
  calendar_respond_event: ["id", "eventId", "title", "href"],
  oa_submit_approval: ["id", "instanceId", "no", "title", "href"],
  oa_withdraw_approval: ["id", "instanceId", "no", "title", "href"],
  oa_decide_approval: ["id", "instanceId", "no", "title", "href"],
  pms_create_task: ["id", "taskId", "projectId", "title", "href"],
  pms_update_task: ["id", "taskId", "projectId", "title", "href"],
  pms_add_task_comment: ["id", "commentId", "taskId", "projectId", "title", "href"],
  crm_upsert_customer: ["id", "customerId", "code", "title", "href"],
  crm_upsert_opportunity: ["id", "opportunityId", "customerId", "title", "href"],
  crm_change_opportunity_stage: ["id", "opportunityId", "customerId", "stage", "title", "href"],
  crm_create_followup: ["id", "followUpId", "customerId", "opportunityId", "title", "href"],
  inbox_triage_notifications: ["count", "title", "href"],
};

/** 可作为复合计划步骤的写动作（不含计划元动作本身） */
export const AI_PLAN_STEP_ACTIONS = AI_ACTION_DEFS.filter((d) => d.access === "write" && d.name !== AI_PLAN_ACTION).map((d) => d.name) as AiActionName[];

/** L1 执行回执卡的撤销时限 */
export const AI_ACTION_UNDO_WINDOW_MS = 10 * 60_000;

/**
 * 动作草稿 / 复合计划的来源（AiActionDraft.source、AiActionPlan.source）：im 为 IM 对话（Phase 3 之前的内置助手记录都是 im，
 * 其中 AI Studio 侧栏会话里的按会话的 studio 标记识别）；schedule 为定时巡检（无人值守，写动作只生成待拍板卡）。
 */
export const AI_ACTION_SOURCES = [
  { key: "studio", label: "AI Studio 侧栏", emoji: "✨" },
  { key: "im", label: "IM 对话", emoji: "💬" },
  { key: "schedule", label: "定时巡检", emoji: "⏰" },
  { key: "mcp", label: "Hermes MCP", emoji: "🟣" },
] as const;

export type AiActionSource = (typeof AI_ACTION_SOURCES)[number]["key"];

export function isAiActionSource(v: unknown): v is AiActionSource {
  return typeof v === "string" && AI_ACTION_SOURCES.some((s) => s.key === v);
}

export function aiActionSourceMeta(key: string | null | undefined): (typeof AI_ACTION_SOURCES)[number] {
  return AI_ACTION_SOURCES.find((s) => s.key === key) ?? AI_ACTION_SOURCES[1];
}

export const AI_RISK_META: Record<AiRiskLevel, { label: string; short: string; color: "gray" | "green" | "blue" | "red" }> = {
  L0: { label: "只读", short: "L0", color: "gray" },
  L1: { label: "直接执行 · 可撤销", short: "L1", color: "green" },
  L2: { label: "确认后执行", short: "L2", color: "blue" },
  L3: { label: "强确认", short: "L3", color: "red" },
};

/** 设置页分组展示时，仍保留在对应业务域下的旧工具（未被新动作取代） */
export const AI_ACTION_DOMAIN_EXTRAS: Partial<Record<AiActionDomain, readonly string[]>> = {
  org: ["get_my_workbench_summary"],
};

export function isAiActionName(name: string): name is AiActionName {
  return (AI_ACTION_NAMES as string[]).includes(name);
}

export function aiActionMeta(name: string): AiActionMeta | undefined {
  return AI_ACTION_DEFS.find((d) => d.name === name);
}

/** 取代某个旧工具的新动作（没有则 null） */
export function actionForLegacyTool(name: string): AiActionName | null {
  return AI_ACTION_DEFS.find((d) => (d.legacyAliases as readonly string[]).includes(name))?.name ?? null;
}

export function actionsOfDomain(domain: AiActionDomain): AiActionMeta[] {
  return AI_ACTION_DEFS.filter((d) => d.domain === domain);
}

/**
 * 编辑 Agent 时把已被新动作取代的旧工具名升级为新动作名（去重保序）；
 * builtinOnly 中的工具（内置助手始终自带、不在设置页勾选）直接去掉。
 */
export function upgradeEnabledTools(list: readonly string[], builtinOnly: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const name of list) {
    if (builtinOnly.includes(name)) continue;
    const next = actionForLegacyTool(name) ?? name;
    if (!out.includes(next)) out.push(next);
  }
  return out;
}
