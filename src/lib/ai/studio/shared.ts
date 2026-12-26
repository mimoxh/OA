/**
 * AI Studio 侧栏的共享常量与纯函数（客户端 / 服务端共用，不依赖数据库与 next/*）：
 * 页面情境指针（PageEntityContext）的类型、按路由兜底推断、情境胶囊文案与快捷指令建议。
 * 客户端只上报 { route, entityType, entityId } 指针；标题、正文摘要一律由服务端按当前用户权限重新读取。
 */
import type { MessageUpload } from "@/lib/im/types";

export const PAGE_ENTITY_TYPES = [
  "doc",
  "space",
  "docs_home",
  "project",
  "task",
  "pms_home",
  "customer",
  "opportunity",
  "crm_home",
  "approval",
  "approvals",
  "calendar",
  "workbench",
] as const;
export type PageEntityType = (typeof PAGE_ENTITY_TYPES)[number];

export type PagePointer = { route: string; entityType: PageEntityType; entityId: string | null };

/** 列表 / 工作台类页面没有具体对象 */
export const PAGE_LIST_TYPES: readonly PageEntityType[] = ["docs_home", "pms_home", "crm_home", "approvals", "calendar", "workbench"];

export function isPageEntityType(v: unknown): v is PageEntityType {
  return typeof v === "string" && (PAGE_ENTITY_TYPES as readonly string[]).includes(v);
}

export const PAGE_ENTITY_META: Record<PageEntityType, { emoji: string; kindLabel: string }> = {
  doc: { emoji: "📄", kindLabel: "当前文档" },
  space: { emoji: "🗂️", kindLabel: "当前空间" },
  docs_home: { emoji: "📚", kindLabel: "云文档" },
  project: { emoji: "📁", kindLabel: "当前项目" },
  task: { emoji: "✅", kindLabel: "当前任务" },
  pms_home: { emoji: "📁", kindLabel: "项目管理" },
  customer: { emoji: "🏢", kindLabel: "当前客户" },
  opportunity: { emoji: "💰", kindLabel: "当前商机" },
  crm_home: { emoji: "👥", kindLabel: "CRM 客户" },
  approval: { emoji: "📝", kindLabel: "当前审批" },
  approvals: { emoji: "📝", kindLabel: "审批中心" },
  calendar: { emoji: "📅", kindLabel: "日程会议" },
  workbench: { emoji: "🧭", kindLabel: "工作台" },
};

/** 云文档按类型细分：协同页 / 多维表格 / 上传文件 / 白板 */
export const DOC_KIND_META: Record<string, { emoji: string; kindLabel: string }> = {
  page: { emoji: "📄", kindLabel: "当前文档" },
  row: { emoji: "📄", kindLabel: "当前记录" },
  database: { emoji: "🗃️", kindLabel: "当前多维表格" },
  file: { emoji: "📎", kindLabel: "当前文件" },
  whiteboard: { emoji: "🎨", kindLabel: "当前白板" },
};

/** 侧栏情境胶囊：服务端重验后返回给客户端的展示信息（不含正文） */
export type PageContextChip = {
  route: string;
  entityType: PageEntityType;
  entityId: string | null;
  emoji: string;
  kindLabel: string;
  title: string;
  /** 「📄 当前文档：xxx」 */
  label: string;
  href: string | null;
  /** 云文档：page | database | file | whiteboard | row */
  docKind?: string | null;
};
const ID_RE = /^[\w-]{1,100}$/;

const seg = (pathname: string) => pathname.split("?")[0].replace(/\/+$/, "").split("/").filter(Boolean);

/**
 * 页面没有显式注册情境时按路由兜底：/docs/<id>、/docs?space=<id>、/pms/projects/<id>、/pms/tasks/<id>、/crm/customers/<id>、
 * /crm/opportunities/<id>、/oa/approvals/<id>、/oa/approvals、/oa/calendar、/work、/docs、/pms、/crm。
 */
export function inferPagePointer(pathname: string, search = ""): PagePointer | null {
  const s = seg(pathname);
  const route = pathname.split("?")[0] || "/";
  const id = (v: string | undefined) => (v && ID_RE.test(v) ? v : null);
  const [a, b, c] = s;
  if (a === "docs") {
    if (!b) {
      const space = id(new URLSearchParams(search).get("space") ?? undefined);
      return space ? { route, entityType: "space", entityId: space } : { route, entityType: "docs_home", entityId: null };
    }
    if (b === "graph" || b === "trash") return { route, entityType: "docs_home", entityId: null };
    return id(b) ? { route, entityType: "doc", entityId: b } : null;
  }
  if (a === "pms") {
    if (b === "projects" && id(c)) return { route, entityType: "project", entityId: c };
    if (b === "tasks" && id(c)) return { route, entityType: "task", entityId: c };
    return { route, entityType: "pms_home", entityId: null };
  }
  if (a === "crm") {
    if (b === "customers" && id(c)) return { route, entityType: "customer", entityId: c };
    if (b === "opportunities" && id(c)) return { route, entityType: "opportunity", entityId: c };
    return { route, entityType: "crm_home", entityId: null };
  }
  if (a === "oa") {
    if (b === "approvals" && c && c !== "new" && id(c)) return { route, entityType: "approval", entityId: c };
    if (b === "approvals") return { route, entityType: "approvals", entityId: null };
    if (b === "calendar") return { route, entityType: "calendar", entityId: null };
    return null;
  }
  if (a === "work") return { route, entityType: "workbench", entityId: null };
  return null;
}

/** 规整客户端上报的指针：类型必须已知，具体对象类型必须带合法 id，列表类型忽略 id */
export function normalizePagePointer(raw: unknown): PagePointer | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (!isPageEntityType(v.entityType)) return null;
  const route = typeof v.route === "string" ? v.route.slice(0, 300) : "";
  if (PAGE_LIST_TYPES.includes(v.entityType)) return { route, entityType: v.entityType, entityId: null };
  const entityId = typeof v.entityId === "string" && ID_RE.test(v.entityId) ? v.entityId : null;
  return entityId ? { route, entityType: v.entityType, entityId } : null;
}

export const samePointer = (a: PagePointer | null, b: PagePointer | null) =>
  a === b || (!!a && !!b && a.entityType === b.entityType && a.entityId === b.entityId && a.route === b.route);

export type StudioSuggestion = { label: string; prompt: string };

const DOC_SUGGESTIONS: StudioSuggestion[] = [
  { label: "提炼摘要", prompt: "请阅读当前文档，提炼 3~5 条核心要点摘要。" },
  { label: "润色 / 扩写章节", prompt: "请阅读当前文档，挑出最需要完善的一个章节，给出润色扩写后的版本并修订到文档中。" },
  { label: "从文档拆解待办", prompt: "请从当前文档中拆解出需要跟进的待办事项，并为我创建个人待办。" },
];

const SUGGESTIONS: Record<PageEntityType, StudioSuggestion[]> = {
  doc: DOC_SUGGESTIONS,
  space: [
    { label: "整理空间近况", prompt: "请汇总当前空间最近更新的文档，列出要点。" },
    { label: "新建会议纪要", prompt: "请在当前空间新建一篇会议纪要模板页面。" },
  ],
  docs_home: [
    { label: "最近文档速览", prompt: "请汇总我最近编辑的云文档，各用一句话概括。" },
    { label: "新建个人笔记", prompt: "请在我的个人空间新建一篇今日工作笔记。" },
  ],
  project: [
    { label: "拆解子任务", prompt: "请根据当前项目的目标与现有任务，拆解出下一步需要的子任务，并生成任务。" },
    { label: "汇总逾期风险", prompt: "请汇总当前项目已逾期和即将到期的任务，分析风险并给出建议。" },
    { label: "本周进展", prompt: "请总结当前项目本周的进展、完成情况与阻塞点。" },
  ],
  task: [
    { label: "拆解子任务", prompt: "请根据当前任务的描述，拆解出下一步需要的子任务，并生成任务。" },
    { label: "完善任务描述", prompt: "请检查当前任务的描述，补上缺少的背景与验收标准，并更新到任务里。" },
  ],
  pms_home: [
    { label: "我的逾期任务", prompt: "请列出我负责的逾期任务，并按紧急程度排序。" },
    { label: "本周任务概览", prompt: "请汇总我本周需要完成的任务。" },
  ],
  customer: [
    { label: "客户 360 简报", prompt: "请基于当前客户的联系人、商机与跟进记录，生成一份客户 360 简报。" },
    { label: "记录跟进并推进商机", prompt: "请为当前客户记录一条今天的电话跟进，并把进行中的商机推进到下一阶段。" },
  ],
  opportunity: [
    { label: "商机简报", prompt: "请总结当前商机的进展、金额与下一步动作。" },
    { label: "推进到下一阶段", prompt: "请把当前商机推进到下一阶段，并记录一条跟进。" },
  ],
  crm_home: [
    { label: "商机漏斗", prompt: "请汇总我数据范围内进行中的商机，按阶段统计金额。" },
    { label: "待跟进客户", prompt: "请列出近期需要跟进的客户。" },
  ],
  approval: [
    { label: "提炼审批要点", prompt: "请提炼当前审批单的关键信息与风险点，给出审批建议。" },
    { label: "处理该审批", prompt: "请根据当前审批单的内容给出审批建议，并生成审批处理卡片。" },
  ],
  approvals: [
    { label: "汇总待我审批", prompt: "请汇总待我审批的单据，按紧急程度排序。" },
    { label: "我发起的审批", prompt: "请列出我发起且仍在审批中的单据及当前节点。" },
  ],
  calendar: [
    { label: "今天的日程", prompt: "请汇总我今天和明天的日程安排。" },
    { label: "约评审会", prompt: "请帮我约明天下午 3 点的评审会，时长 1 小时。" },
  ],
  workbench: [
    { label: "今日工作简报", prompt: "请根据我的待办、待审批和今日日程，生成今日工作简报。" },
    { label: "整理收件箱", prompt: "请整理我的收件箱未读通知，告诉我哪些需要处理。" },
  ],
};

export const STUDIO_GENERIC_SUGGESTIONS: StudioSuggestion[] = [
  { label: "今日工作简报", prompt: "请根据我的待办、待审批和今日日程，生成今日工作简报。" },
  { label: "我的逾期任务", prompt: "请列出我负责的逾期任务。" },
];

export function studioSuggestions(chip: Pick<PageContextChip, "entityType" | "docKind"> | null): StudioSuggestion[] {
  if (!chip) return STUDIO_GENERIC_SUGGESTIONS;
  if (chip.entityType === "doc" && chip.docKind === "database") {
    return [
      { label: "批量录入记录", prompt: "请先读取当前多维表格的字段结构，然后根据我接下来提供的内容批量新增记录（按字段类型填写，单选 / 多选只用已有选项）。" },
      { label: "按条件筛选分析", prompt: "请按当前多维表格的字段筛选出需要关注的记录（如未完成、已逾期或负责人为我），并给出统计与分析结论。" },
      { label: "汇总这张表", prompt: "请汇总当前多维表格的数据，给出关键统计与发现。" },
      { label: "从表格拆解待办", prompt: "请从当前多维表格中找出需要跟进的记录，并为我创建个人待办。" },
    ];
  }
  if (chip.entityType === "doc" && chip.docKind === "file") {
    return [
      { label: "提炼摘要", prompt: "请阅读当前上传文件的内容，提炼 3~5 条核心要点摘要。" },
      { label: "提取关键数据", prompt: "请从当前文件中提取关键数字、日期与负责人，整理成表格。" },
      { label: "从文件拆解待办", prompt: "请从当前文件中拆解出需要跟进的待办事项，并为我创建个人待办。" },
    ];
  }
  return SUGGESTIONS[chip.entityType] ?? STUDIO_GENERIC_SUGGESTIONS;
}

/** Cmd+K 中像「指令」而不是「搜索词」的输入：优先把「让 AI Studio 执行」放在第一位 */
export function looksLikeInstruction(q: string): boolean {
  const t = q.trim();
  if (t.length < 4) return false;
  if (/[？?]$/.test(t)) return true;
  if (/^(帮我|请|把|给|将|为|替我|麻烦|新建|创建|生成|总结|提炼|整理|安排|约|推进|记录|拆解|汇总|分析|起草|写|修改|更新|润色|扩写|翻译|提醒|通知|发送|标记|列出|查一下|查询|看看)/.test(t)) return true;
  return t.length >= 16 && /(帮|请|并|然后|并且|再)/.test(t);
}

/** 随侧栏消息上传的文件。写在消息正文 doc 的 attrs 里；用户提交的 attrs 在入库前都会去掉，不能伪造 */
export function messageUploads(content: unknown): MessageUpload[] {
  const uploads = (content as { attrs?: { uploads?: MessageUpload[] } } | null)?.attrs?.uploads;
  return Array.isArray(uploads) ? uploads : [];
}

/** 侧栏会话标题：取首条消息前 24 个字 */
export function studioSessionTitle(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 24 ? `${t.slice(0, 23)}…` : t || "新对话";
}
