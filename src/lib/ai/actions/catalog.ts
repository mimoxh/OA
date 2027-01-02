/**
 * Unified Action Gateway 的动作目录（客户端 / 服务端共用，不依赖数据库与 next/*）。
 * 每个动作一个名称，内置 AI（OpenAI / Anthropic / Gemini function calling）与 Hermes MCP 使用同一份定义；
 * 参数 Schema 与执行逻辑在 ./registry 与 ./domains/*（仅服务端）。
 */

export const AI_ACTION_DOMAINS = [
  { key: "im", label: "IM 消息", emoji: "💬" },
  { key: "docs", label: "云文档", emoji: "📄" },
  { key: "calendar", label: "日历日程", emoji: "📅" },
  { key: "oa", label: "OA 审批与公告", emoji: "📝" },
  { key: "pms", label: "项目与任务", emoji: "📁" },
  { key: "crm", label: "CRM 客户", emoji: "👥" },
  { key: "org", label: "通讯录与收件箱", emoji: "🏢" },
  { key: "workflow", label: "工作流", emoji: "🔀" },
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
  /**
   * 判为 L1 时，定时 / 事件触发的工作流可以不经确认自动执行（会通知他人的也算；判为 L2 / L3 的调用不受影响）。
   * execute 必须返回 undo，并在 tests/workflow/gateway-unattended.test.ts 补用例。定时巡检不看这个标记。工作流域的动作不能标
   */
  unattendedL1?: boolean;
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
  { name: "im_create_group", domain: "im", label: "创建群聊", emoji: "🗣️", access: "write", risk: "L2", description: "以本人为群主创建项目群 / 讨论群（只能邀请在职同事），可选由本人发送首条开场说明（确认卡预览群名与成员名单）", legacyAliases: [] },
  { name: "im_add_group_members", domain: "im", label: "邀请群成员", emoji: "🙋", access: "write", risk: "L2", description: "在本人担任群主 / 管理员的群聊中邀请在职同事加入（确认后执行）", legacyAliases: [] },
  { name: "im_update_group", domain: "im", label: "修改群名称 / 群公告", emoji: "📢", access: "write", risk: "L2", description: "在本人担任群主 / 管理员的群聊中修改群名称，或以本人身份发布群公告消息（字段 Diff 确认）", legacyAliases: [] },
  { name: "im_update_conversation_pref", domain: "im", label: "置顶 / 免打扰会话", emoji: "📌", access: "write", risk: "L1", unattendedL1: true, description: "置顶或取消置顶、开启或关闭免打扰本人所在的会话（仅影响本人，直接执行，10 分钟内可撤销）", legacyAliases: [] },
  // ── 云文档 ──
  { name: "docs_list_spaces", domain: "docs", label: "列出文档空间", emoji: "🗂️", access: "read", risk: "L0", description: "列出我可见的文档空间（个人 / 公开 / 私有）及我的编辑权限", legacyAliases: [] },
  { name: "docs_list_tree", domain: "docs", label: "读取目录树", emoji: "🌲", access: "read", risk: "L0", description: "读取某个可见空间的页面目录树", legacyAliases: [] },
  { name: "docs_search", domain: "docs", label: "搜索可见文档", emoji: "🔍", access: "read", risk: "L0", description: "按关键词或语义搜索我有权查看的云文档（混合检索 + 重排序），并附带我可见的多维表格交付物（最新版本优先）", legacyAliases: ["search_accessible_docs"] },
  { name: "docs_read", domain: "docs", label: "读取文档", emoji: "📖", access: "read", risk: "L0", description: "分段读取我有权查看的文档全文与大纲标题", legacyAliases: ["read_accessible_doc"] },
  { name: "docs_read_deliverable", domain: "docs", label: "读取交付物", emoji: "📎", access: "read", risk: "L0", description: "分段读取我有权查看的多维表格交付物（上传文件的某个版本）提取出的正文与版本信息", legacyAliases: [] },
  {
    name: "docs_create_page",
    domain: "docs",
    label: "新建文档页面",
    emoji: "📄",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间 L1 直接执行（可撤销）；团队空间 L2 确认",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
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
    unattendedL1: true,
    description: "以文末追加 / 文首插入 / 替换章节 / 整篇替换修订文档，协同编辑实时同步",
    legacyAliases: [],
  },
  { name: "docs_get_database_schema", domain: "docs", label: "读取多维表格结构", emoji: "🗃️", access: "read", risk: "L0", description: "读取多维表格的字段定义（类型、单选 / 多选选项、只读字段）、视图概览与记录数", legacyAliases: [] },
  { name: "docs_query_database_rows", domain: "docs", label: "查询多维表格记录", emoji: "🧮", access: "read", risk: "L0", description: "按关键词、字段条件、视图与排序分页读取多维表格记录（含公式 / 汇总 / 关联字段的显示值）", legacyAliases: [] },
  {
    name: "docs_insert_database_rows",
    domain: "docs",
    label: "批量新增记录",
    emoji: "🆕",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间的多维表格：L1 直接执行（10 分钟内一键撤回新增的行）；团队空间：L2 确认",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
    description: "一次新增 1~20 条类型化记录（按字段名填写，单选 / 多选填选项名称，人员填姓名，日期 YYYY-MM-DD）",
    legacyAliases: [],
  },
  {
    name: "docs_update_database_row",
    domain: "docs",
    label: "修改记录",
    emoji: "🖊️",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间的多维表格：L1 直接执行（可撤销）；团队空间：L2 字段 Diff 确认",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
    description: "修改多维表格中一条记录的标题或字段值，展示字段修改前后对比",
    legacyAliases: [],
  },
  { name: "docs_delete_database_row", domain: "docs", label: "删除记录", emoji: "🗑️", access: "write", risk: "L2", description: "把多维表格中的 1~20 条记录移入回收站（确认后执行）", legacyAliases: [] },
  {
    name: "docs_move_document",
    domain: "docs",
    label: "移动文档",
    emoji: "📦",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间内移动：L1 直接执行（可撤销，放回原位）；涉及团队空间：L2 位置 Diff 确认",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
    description: "调整文档 / 多维表格 / 上传文件在目录树中的父页面或移到空间根目录（不能移入多维表格、白板、文件下，也不能形成环路）",
    legacyAliases: [],
  },
  {
    name: "docs_trash_document",
    domain: "docs",
    label: "移入回收站",
    emoji: "🚮",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间：L1 直接执行（可撤销恢复）；团队空间：L2 确认",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
    description: "把文档连同子页面移入回收站（可恢复；AI 不提供彻底删除，彻底删除只能由本人在回收站手动操作）",
    legacyAliases: [],
  },
  {
    name: "docs_restore_document",
    domain: "docs",
    label: "从回收站恢复",
    emoji: "♻️",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间：L1 直接执行（可撤销）；团队空间：L2 确认",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
    description: "从回收站恢复文档（连同同一批删除的子页面；原父页面仍在回收站时恢复到空间根目录）",
    legacyAliases: [],
  },
  {
    name: "docs_add_comment",
    domain: "docs",
    label: "发表文档评论",
    emoji: "💭",
    access: "write",
    risk: "dynamic",
    riskHint: "个人空间（只有本人可见）：L1 直接执行（可撤销）；团队空间：L2 确认（会通知文档创建者与被 @ 的同事）",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
    description: "在可查看的文档下发表评论或回复评论，可用 @姓名 提及同事",
    legacyAliases: [],
  },
  // ── 日历日程 ──
  { name: "calendar_list_events", domain: "calendar", label: "查询我的日程", emoji: "📅", access: "read", risk: "L0", description: "按时间范围查询我组织或受邀的日程及参会状态", legacyAliases: [] },
  { name: "calendar_check_availability", domain: "calendar", label: "查询同事忙闲", emoji: "🕒", access: "read", risk: "L0", description: "查询在职同事某时间段的忙碌时段（不含日程标题与详情）", legacyAliases: [] },
  { name: "calendar_create_event", domain: "calendar", label: "新建日程", emoji: "🗓️", access: "write", risk: "L2", description: "新建日程并邀请参会人，确认后创建", legacyAliases: ["draft_calendar_event"] },
  { name: "calendar_update_event", domain: "calendar", label: "修改 / 取消日程", emoji: "🔄", access: "write", risk: "L2", description: "组织者修改日程时间、地点、参会人或取消日程（字段 Diff 确认，同步会议群）", legacyAliases: [] },
  { name: "calendar_respond_event", domain: "calendar", label: "回复日程邀请", emoji: "✋", access: "write", risk: "L1", unattendedL1: true, description: "接受 / 待定 / 拒绝我收到的日程邀请（直接执行，10 分钟内可撤销）", legacyAliases: [] },
  // ── OA 审批 ──
  { name: "oa_list_approval_flows", domain: "oa", label: "列出审批流程", emoji: "📚", access: "read", risk: "L0", description: "列出已启用的审批模板及完整表单字段定义", legacyAliases: [] },
  { name: "oa_get_approval_detail", domain: "oa", label: "查询审批详情", emoji: "📝", access: "read", risk: "L0", description: "按条件查询可见审批单，或读取单个审批单的表单、审批步骤与评论", legacyAliases: ["query_accessible_approvals"] },
  { name: "oa_submit_approval", domain: "oa", label: "提交审批", emoji: "📮", access: "write", risk: "L2", description: "表单完整时生成预览卡，确认后正式提交；缺少必填项时生成预填链接", legacyAliases: ["draft_approval"] },
  { name: "oa_withdraw_approval", domain: "oa", label: "撤回审批", emoji: "↩️", access: "write", risk: "L2", description: "申请人本人撤回仍在审批中（待审批）的单据（确认卡预览单号与当前节点，确认后撤回）", legacyAliases: [] },
  { name: "oa_list_announcements", domain: "oa", label: "查询公告", emoji: "📰", access: "read", risk: "L0", description: "按关键词 / 分类 / 未读查询公告列表，或读取单条公告正文与已读情况", legacyAliases: [] },
  { name: "oa_publish_announcement", domain: "oa", label: "发布公告", emoji: "📣", access: "write", risk: "L3", description: "发布或更新全员公告（公告一经保存即全员可见，可选站内通知全体成员；高风险，需二次强确认，防止误发全员通知）", legacyAliases: [] },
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
    unattendedL1: true,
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
    unattendedL1: true,
    description: "更新任务状态、优先级、截止日期、标题描述、里程碑或负责人",
    legacyAliases: [],
  },
  { name: "pms_create_project", domain: "pms", label: "新建项目", emoji: "🚀", access: "write", risk: "L2", description: "新建项目并配置负责人、成员、起止日期与可见范围（需要「新建项目」权限，确认后创建）", legacyAliases: [] },
  { name: "pms_create_milestone", domain: "pms", label: "新建里程碑", emoji: "🏁", access: "write", risk: "L2", description: "在本人可管理（负责人 / 项目管理员）的项目下新建里程碑与截止日期", legacyAliases: [] },
  { name: "pms_update_milestone", domain: "pms", label: "更新里程碑", emoji: "🚩", access: "write", risk: "L2", description: "修改里程碑名称、说明、截止日期或完成状态（字段 Diff 确认）", legacyAliases: [] },
  {
    name: "pms_log_work_hours",
    domain: "pms",
    label: "登记工时",
    emoji: "⏱️",
    access: "write",
    risk: "dynamic",
    riskHint: "本人负责的任务：L1 直接执行（10 分钟内一键撤销）；其他任务：L2 确认",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
    description: "在有权编辑的任务上登记本人工时与工作说明",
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
    unattendedL1: true,
    description: "在有权访问的任务下发表进展评论",
    legacyAliases: [],
  },
  {
    name: "pms_add_task_attachments",
    domain: "pms",
    label: "添加任务附件",
    emoji: "🖇️",
    access: "write",
    risk: "dynamic",
    riskHint: "本人创建、负责或协作的任务：L1 直接执行（10 分钟内一键撤销）；其他任务：L2 确认",
    riskRange: ["L1", "L2"],
    unattendedL1: true,
    description: "把聊天里的图片 / 文件、云文档、用户上传的文件或直接给出的内容挂到指定任务，返回附件名与访问链接",
    legacyAliases: [],
  },
  // ── CRM ──
  { name: "crm_get_customer_360", domain: "crm", label: "客户 360 视图", emoji: "👥", access: "read", risk: "L0", description: "查询数据范围内客户 / 商机 / 跟进，或单个客户的联系人、商机、跟进与订单发票摘要", legacyAliases: ["query_accessible_crm"] },
  { name: "crm_upsert_customer", domain: "crm", label: "新建 / 更新客户", emoji: "🏢", access: "write", risk: "L2", description: "在数据范围内新建或更新客户及主联系人（字段 Diff 确认）", legacyAliases: [] },
  { name: "crm_upsert_opportunity", domain: "crm", label: "新建 / 更新商机", emoji: "💰", access: "write", risk: "L2", description: "新建或更新商机金额、预计成交日期与关联客户（字段 Diff 确认）", legacyAliases: [] },
  { name: "crm_change_opportunity_stage", domain: "crm", label: "推进商机阶段", emoji: "📈", access: "write", risk: "L2", description: "推进商机阶段及赢输单说明（阶段 Diff 确认）", legacyAliases: [] },
  { name: "crm_create_followup", domain: "crm", label: "记录客户跟进", emoji: "🤝", access: "write", risk: "L2", description: "新增客户 / 商机跟进记录及下次跟进时间", legacyAliases: ["draft_crm_followup"] },
  { name: "crm_create_contact", domain: "crm", label: "新建联系人", emoji: "🪪", access: "write", risk: "L2", description: "为数据范围内的客户新建联系人（可设为主联系人，字段 Diff 确认）", legacyAliases: [] },
  { name: "crm_update_contact", domain: "crm", label: "更新联系人", emoji: "☎️", access: "write", risk: "L2", description: "修改数据范围内客户联系人的姓名、职位、电话、邮箱或主联系人（字段 Diff 确认）", legacyAliases: [] },
  { name: "crm_convert_opportunity_to_order", domain: "crm", label: "商机转销售单", emoji: "🧾", access: "write", risk: "L3", description: "把商机转为正式销售订单（草稿），商机记为赢单、客户转为成交客户（涉及正式商务订单，永久强确认）", legacyAliases: [] },
  { name: "crm_record_payment", domain: "crm", label: "登记回款", emoji: "💴", access: "write", risk: "L3", description: "为数据范围内客户的应收发票登记收款并自动生成凭证（涉及资金入账，永久强确认）", legacyAliases: [] },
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
    unattendedL1: true,
    description: "查询我的收件箱通知，按单条或条件标记已读",
    legacyAliases: [],
  },
  // ── 工作流（不能进动作节点、复合计划与无人值守自动执行，见 WORKFLOW_TOOL_ACTIONS） ──
  { name: "workflow_list", domain: "workflow", label: "列出工作流", emoji: "🔀", access: "read", risk: "L0", description: "列出或搜索我能看到的流程：状态、所有者、版本与最近一次运行", legacyAliases: [] },
  { name: "workflow_get_summary", domain: "workflow", label: "查看流程概况", emoji: "🗺️", access: "read", risk: "L0", description: "流程的版本、草稿修订号、节点清单与连线；不含提示词、代码等配置内容", legacyAliases: [] },
  { name: "workflow_get_node", domain: "workflow", label: "读取流程节点", emoji: "🔎", access: "read", risk: "L0", description: "草稿里一个节点的完整配置与两侧连线，凭据会遮住", legacyAliases: [] },
  { name: "workflow_validate_draft", domain: "workflow", label: "校验流程草稿", emoji: "✅", access: "read", risk: "L0", description: "检查草稿离可以送审还差什么，逐条定位到节点与字段", legacyAliases: [] },
  { name: "workflow_list_runs", domain: "workflow", label: "列出流程运行", emoji: "📜", access: "read", risk: "L0", description: "流程的运行记录：状态、触发方式、发起人与时间", legacyAliases: [] },
  { name: "workflow_get_run", domain: "workflow", label: "查看流程运行", emoji: "🧾", access: "read", risk: "L0", description: "一次运行的状态与各节点结果；节点输入输出只有发起人与运行身份本人能看", legacyAliases: [] },
  { name: "workflow_create_draft", domain: "workflow", label: "新建流程草稿", emoji: "🆕", access: "write", risk: "L2", description: "新建一个只有开始与结束节点的流程草稿，之后用 workflow_patch_draft 修改", legacyAliases: [] },
  { name: "workflow_patch_draft", domain: "workflow", label: "修改流程草稿", emoji: "🛠️", access: "write", risk: "dynamic", riskHint: "本人独占的草稿 L1 直接执行，10 分钟内可撤销；有其他成员的 L2 确认后执行", riskRange: ["L1", "L2"], description: "按一组增删改操作修改流程草稿，全部成立才写入；不影响已发布的版本", legacyAliases: [] },
  { name: "workflow_submit_version", domain: "workflow", label: "提交流程发布", emoji: "🚀", access: "write", risk: "L3", description: "发布当前草稿：只有本人使用且没有外部调用与业务写入的直接生效，其余提交审批、通过后生效（之后会以提交人的身份自动运行，永久强确认）", legacyAliases: [] },
  { name: "workflow_start_run", domain: "workflow", label: "正式运行流程", emoji: "▶️", access: "write", risk: "L3", description: "以本人身份手动运行已发布的版本，会真实写入数据、调用外部接口（永久强确认）", legacyAliases: [] },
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
  pms_add_task_attachments: ["id", "taskId", "projectId", "title", "href"],
  crm_upsert_customer: ["id", "customerId", "code", "title", "href"],
  crm_upsert_opportunity: ["id", "opportunityId", "customerId", "title", "href"],
  crm_change_opportunity_stage: ["id", "opportunityId", "customerId", "stage", "title", "href"],
  crm_create_followup: ["id", "followUpId", "customerId", "opportunityId", "title", "href"],
  inbox_triage_notifications: ["count", "title", "href"],
  im_create_group: ["id", "conversationId", "title", "href"],
  im_add_group_members: ["id", "conversationId", "count", "title", "href"],
  im_update_group: ["id", "conversationId", "title", "href"],
  im_update_conversation_pref: ["id", "conversationId", "title", "href"],
  docs_insert_database_rows: ["id", "databaseId", "count", "title", "href"],
  docs_update_database_row: ["id", "rowId", "databaseId", "title", "href"],
  docs_delete_database_row: ["databaseId", "count", "title", "href"],
  docs_move_document: ["id", "documentId", "parentId", "spaceId", "title", "href"],
  docs_trash_document: ["id", "documentId", "title", "href"],
  docs_restore_document: ["id", "documentId", "title", "href"],
  docs_add_comment: ["id", "commentId", "documentId", "title", "href"],
  oa_publish_announcement: ["id", "announcementId", "title", "href"],
  pms_create_project: ["id", "projectId", "code", "title", "href"],
  pms_create_milestone: ["id", "milestoneId", "projectId", "title", "href"],
  pms_update_milestone: ["id", "milestoneId", "projectId", "title", "href"],
  pms_log_work_hours: ["id", "timeLogId", "taskId", "projectId", "title", "href"],
  crm_create_contact: ["id", "contactId", "customerId", "title", "href"],
  crm_update_contact: ["id", "contactId", "customerId", "title", "href"],
  crm_convert_opportunity_to_order: ["id", "salesOrderId", "no", "opportunityId", "customerId", "title", "href"],
  crm_record_payment: ["id", "paymentId", "no", "invoiceId", "title", "href"],
};

/**
 * 操作工作流自身的动作，读写都算。只能由人在对话里发起：流程的动作节点、复合计划与无人值守自动执行都不含它们，
 * 以工作流的身份调用时网关直接拒绝，免得流程改自己、发布自己或无限地运行自己。
 */
export const WORKFLOW_TOOL_ACTIONS: readonly AiActionName[] = AI_ACTION_DEFS.filter((d) => d.domain === "workflow").map((d) => d.name);

export function isWorkflowToolAction(name: string): boolean {
  return (WORKFLOW_TOOL_ACTIONS as readonly string[]).includes(name);
}

/** 可作为复合计划步骤的写动作（不含计划元动作本身与操作工作流的动作） */
export const AI_PLAN_STEP_ACTIONS = AI_ACTION_DEFS.filter((d) => d.access === "write" && d.name !== AI_PLAN_ACTION && !isWorkflowToolAction(d.name)).map((d) => d.name) as AiActionName[];

/** L1 执行回执卡的撤销时限 */
export const AI_ACTION_UNDO_WINDOW_MS = 10 * 60_000;

/**
 * 动作草稿 / 复合计划的来源（AiActionDraft.source、AiActionPlan.source）：im 为 IM 对话（Phase 3 之前的内置助手记录都是 im，
 * 其中 AI Studio 侧栏会话里的按会话的 studio 标记识别）；schedule 为定时巡检（无人值守，写动作只生成待拍板卡）；
 * workflow 为工作流的节点（无人值守时只自动执行标了 unattendedL1 的 L1）。
 */
export const AI_ACTION_SOURCES = [
  { key: "studio", label: "AI Studio 侧栏", emoji: "✨" },
  { key: "im", label: "IM 对话", emoji: "💬" },
  { key: "schedule", label: "定时巡检", emoji: "⏰" },
  { key: "mcp", label: "Hermes MCP", emoji: "🟣" },
  { key: "workflow", label: "工作流", emoji: "🔀" },
  { key: "api", label: "REST API", emoji: "🔌" },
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
