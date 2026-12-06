/**
 * 内置 AI 工具（OpenAI function calling）：按「当前提问的真人用户」的权限、数据范围与应用启停执行，
 * 不使用机器人账号或 Agent 创建者的身份，从而不会越权。
 * 读工具直接返回数据；写工具只生成待确认卡片（见 ../drafts），用户本人确认后才落库。
 */
import { endOfDay, startOfDay } from "date-fns";
import type { Prisma } from "@/generated/prisma/client";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import {
  approvalScopeWhere,
  customerScopeWhere,
  followUpScopeWhere,
  opportunityScopeWhere,
  projectScopeWhere,
} from "@/lib/auth/data-scope";
import { visibleSpaceWhere } from "@/lib/docs/access";
import { STANDALONE_TASK_LABEL } from "@/lib/pms/task-project";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { canSeeAllApprovals } from "@/lib/oa/visibility";
import type { AiToolCall, AiToolSpec } from "../client";
import { AI_TOOL_DEFS, AI_TOOL_NAMES, isAiWriteTool, type AiDraftKind, type AiToolName } from "../shared";
import {
  createDraftCard,
  FOLLOWUP_TYPES,
  prepareApprovalDraft,
  prepareDocDraft,
  prepareEventDraft,
  prepareFollowUpDraft,
  prepareTaskDraft,
  TASK_PRIORITIES,
  type DraftPayload,
} from "../drafts";
import { ToolDenied, type AiToolContext } from "./context";
import {
  deleteImReminderTool,
  listImRemindersTool,
  scheduleFollowUpReminderTool,
  scheduleImReminderTool,
  sendImMessageTool,
  updateImReminderTool,
} from "../agent-proactive-tools";
import { searchDocsHybrid } from "../doc-semantic-search";
import { AI_ACTION_DEFS, actionForLegacyTool, aiActionMeta, isAiActionName, type AiActionName } from "../actions/catalog";
import { actionDef, actionDescription, actionParameters } from "../actions/registry";
import { runActionCall } from "../actions/gateway";
import { TOOL_TIMEOUT_MS } from "./limits";

export { loadToolContext, type AiToolChat, type AiToolContext, type AiToolUser } from "./context";

export { MAX_TOOL_ROUNDS, TOOL_TIMEOUT_MS } from "./limits";
const MAX_LIMIT = 20;

function allowed(ctx: AiToolContext, perm: Permission, app: ModuleKey): boolean {
  return !ctx.disabledApps.has(app) && hasPermission(ctx.user.permissions, perm);
}

function requireAccess(ctx: AiToolContext, perm: Permission, app: ModuleKey, label: string) {
  if (ctx.disabledApps.has(app)) throw new ToolDenied(`「${label}」应用已停用`);
  if (!hasPermission(ctx.user.permissions, perm)) throw new ToolDenied(`当前用户没有「${label}」的查看权限`);
}

type Args = Record<string, unknown>;

const str = (v: unknown, max = 100) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const limitOf = (v: unknown, def = 10) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(n))) : def;
};
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const snippet = (text: string, q: string, len = 160) => {
  const t = text.replace(/\s+/g, " ").trim();
  const i = q ? t.toLowerCase().indexOf(q.toLowerCase()) : -1;
  const start = i > 40 ? i - 40 : 0;
  return (start > 0 ? "…" : "") + t.slice(start, start + len) + (t.length > start + len ? "…" : "");
};

type ToolImpl = {
  parameters: Record<string, unknown>;
  /** 至少满足其一才向模型提供该工具 */
  available: (ctx: AiToolContext) => boolean;
  run: (ctx: AiToolContext, args: Args) => Promise<unknown>;
};

const docWhere = (ctx: AiToolContext): Prisma.DocumentWhereInput => ({
  deletedAt: null,
  isTemplate: false,
  kind: { not: "row" },
  space: visibleSpaceWhere(ctx.user),
});

/** 写工具：以提问人身份解析参数，发出待确认卡片，不直接落库 */
async function draftTool(ctx: AiToolContext, kind: AiDraftKind, prepare: (ctx: AiToolContext, args: Args) => Promise<DraftPayload>, args: Args) {
  if (!ctx.chat) throw new ToolDenied("只能在聊天中生成待确认卡片");
  const payload = await prepare(ctx, args);
  const draft = await createDraftCard(ctx, kind, payload);
  const extra = "missingRequired" in payload && payload.missingRequired.length ? { missingRequired: payload.missingRequired } : {};
  return {
    status: "pending_confirmation",
    draftId: draft.id,
    title: payload.title,
    ...extra,
    note: "已在会话中发出待确认卡片。只有用户本人点击卡片上的「确认」后才会执行；请简短告知用户核对卡片内容后确认，不要声称已经创建。",
  };
}

const IMPLS: Record<AiToolName, ToolImpl> = {
  get_my_workbench_summary: {
    parameters: { type: "object", properties: {}, additionalProperties: false },
    available: (ctx) => allowed(ctx, "oa:view", "oa") || allowed(ctx, "pms:view", "pms"),
    async run(ctx) {
      const { client, user } = ctx;
      const now = ctx.now ?? new Date();
      const out: Record<string, unknown> = { user: user.name, now: now.toISOString() };
      if (allowed(ctx, "oa:view", "oa")) {
        const todoWhere: Prisma.ApprovalInstanceWhereInput = { status: "PENDING", tasks: { some: { approverId: user.id, status: "PENDING" } } };
        const [todoCount, todos, events, unreadCount, announcements] = await Promise.all([
          client.approvalInstance.count({ where: todoWhere }),
          client.approvalInstance.findMany({
            where: todoWhere,
            orderBy: { createdAt: "desc" },
            take: 5,
            select: { id: true, no: true, title: true, createdAt: true, flow: { select: { name: true } }, applicant: { select: { name: true } } },
          }),
          client.calendarEvent.findMany({
            where: {
              AND: [
                { OR: [{ organizerId: user.id }, { attendees: { some: { userId: user.id } } }] },
                { startAt: { lte: endOfDay(now) } },
                { endAt: { gte: startOfDay(now) } },
              ],
            },
            orderBy: { startAt: "asc" },
            take: 10,
            select: { title: true, startAt: true, endAt: true, location: true, allDay: true },
          }),
          client.announcement.count({ where: { reads: { none: { userId: user.id } } } }),
          client.announcement.findMany({
            where: { reads: { none: { userId: user.id } } },
            orderBy: [{ pinned: "desc" }, { publishedAt: "desc" }],
            take: 3,
            select: { id: true, title: true, category: true, publishedAt: true },
          }),
        ]);
        out.approvalsTodo = {
          count: todoCount,
          items: todos.map((a) => ({ no: a.no, title: a.title, flow: a.flow.name, applicant: a.applicant.name, createdAt: iso(a.createdAt), href: `/oa/approvals/${a.id}` })),
        };
        out.todayEvents = events.map((e) => ({ title: e.title, startAt: iso(e.startAt), endAt: iso(e.endAt), location: e.location, allDay: e.allDay }));
        out.unreadAnnouncements = {
          count: unreadCount,
          items: announcements.map((a) => ({ title: a.title, category: a.category, publishedAt: iso(a.publishedAt), href: `/oa/announcements/${a.id}` })),
        };
      }
      if (allowed(ctx, "pms:view", "pms")) {
        const where: Prisma.TaskWhereInput = { AND: [await taskVisibleWhere(client, user), { assigneeId: user.id, status: { not: "DONE" } }] };
        const [count, tasks] = await Promise.all([
          client.task.count({ where }),
          client.task.findMany({
            where,
            orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
            take: 8,
            select: { title: true, status: true, priority: true, dueDate: true, project: { select: { name: true } } },
          }),
        ]);
        out.myTasks = {
          count,
          items: tasks.map((t) => ({ title: t.title, status: t.status, priority: t.priority, dueDate: iso(t.dueDate), project: t.project?.name ?? STANDALONE_TASK_LABEL })),
        };
      }
      return out;
    },
  },

  search_accessible_docs: {
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索内容：关键词或一句自然语言问题（配置了嵌入模型时按语义检索）" },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
      },
      required: ["query"],
      additionalProperties: false,
    },
    available: (ctx) => allowed(ctx, "docs:view", "docs"),
    async run(ctx, args) {
      requireAccess(ctx, "docs:view", "docs", "云文档");
      const q = str(args.query);
      if (!q) throw new ToolDenied("请提供搜索关键词");
      // 关键词 + 语义 + Rerank 混合检索，只在提问人可见的空间内；没有嵌入模型或模型出错时就是原来的关键词搜索
      const r = await searchDocsHybrid(ctx.client, ctx.user, q, { where: docWhere(ctx), limit: limitOf(args.limit), budgetMs: TOOL_TIMEOUT_MS - 2_000 });
      return {
        count: r.hits.length,
        mode: r.mode === "hybrid" ? (r.reranked ? "语义检索 + 重排序" : "语义检索") : "关键词",
        items: r.hits.map((d) => ({
          id: d.id,
          title: d.title || "无标题",
          space: d.spaceName,
          snippet: d.matchedBy === "semantic" && d.passage ? snippet(d.passage.slice(d.passage.indexOf("\n") + 1), "") : snippet(d.text, q),
          updatedAt: iso(d.updatedAt),
          href: `/docs/${d.id}`,
          ...(d.rerankScore !== null ? { relevance: Number(d.rerankScore.toFixed(4)) } : d.similarity !== null ? { similarity: Number(d.similarity.toFixed(4)) } : {}),
        })),
      };
    },
  },

  read_accessible_doc: {
    parameters: {
      type: "object",
      properties: { documentId: { type: "string", description: "文档 id（来自 search_accessible_docs）" } },
      required: ["documentId"],
      additionalProperties: false,
    },
    available: (ctx) => allowed(ctx, "docs:view", "docs"),
    async run(ctx, args) {
      requireAccess(ctx, "docs:view", "docs", "云文档");
      const id = str(args.documentId, 64);
      const doc = id
        ? await ctx.client.document.findFirst({
            where: { AND: [docWhere(ctx), { id }] },
            select: { id: true, title: true, text: true, updatedAt: true, space: { select: { name: true } } },
          })
        : null;
      // 不存在与无权查看返回同一结果，避免探测
      if (!doc) throw new ToolDenied("文档不存在或当前用户无权查看");
      const MAX = 6000;
      return {
        id: doc.id,
        title: doc.title || "无标题",
        space: doc.space.name,
        updatedAt: iso(doc.updatedAt),
        href: `/docs/${doc.id}`,
        text: doc.text.slice(0, MAX),
        truncated: doc.text.length > MAX,
      };
    },
  },

  query_accessible_approvals: {
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["todo", "applied", "visible"], description: "todo=待我审批，applied=我发起的，visible=我可见的全部" },
        status: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED", "WITHDRAWN"] },
        keyword: { type: "string", description: "按标题或单号过滤" },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
      },
      additionalProperties: false,
    },
    available: (ctx) => allowed(ctx, "oa:view", "oa"),
    async run(ctx, args) {
      requireAccess(ctx, "oa:view", "oa", "OA 审批");
      const { client, user } = ctx;
      const and: Prisma.ApprovalInstanceWhereInput[] = [await approvalScopeWhere(client, user, { all: canSeeAllApprovals(user) })];
      const scope = str(args.scope, 20) || "visible";
      if (scope === "todo") and.push({ status: "PENDING", tasks: { some: { approverId: user.id, status: "PENDING" } } });
      if (scope === "applied") and.push({ applicantId: user.id });
      const status = str(args.status, 20);
      if (["PENDING", "APPROVED", "REJECTED", "WITHDRAWN"].includes(status)) and.push({ status: status as "PENDING" });
      const kw = str(args.keyword);
      if (kw) and.push({ OR: [{ title: { contains: kw } }, { no: { contains: kw } }] });
      const where = { AND: and };
      const [count, rows] = await Promise.all([
        client.approvalInstance.count({ where }),
        client.approvalInstance.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take: limitOf(args.limit),
          select: { id: true, no: true, title: true, status: true, createdAt: true, flow: { select: { name: true } }, applicant: { select: { name: true } } },
        }),
      ]);
      return {
        count,
        items: rows.map((a) => ({ no: a.no, title: a.title, status: a.status, flow: a.flow.name, applicant: a.applicant.name, createdAt: iso(a.createdAt), href: `/oa/approvals/${a.id}` })),
      };
    },
  },

  query_accessible_crm: {
    parameters: {
      type: "object",
      properties: {
        entity: { type: "string", enum: ["customers", "opportunities", "followups"] },
        keyword: { type: "string", description: "客户 / 商机名称关键词" },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
      },
      required: ["entity"],
      additionalProperties: false,
    },
    available: (ctx) => allowed(ctx, "crm:view", "crm"),
    async run(ctx, args) {
      requireAccess(ctx, "crm:view", "crm", "CRM 客户");
      const { client, user } = ctx;
      const kw = str(args.keyword);
      const take = limitOf(args.limit);
      const entity = str(args.entity, 20);
      if (entity === "opportunities") {
        const where: Prisma.OpportunityWhereInput = {
          AND: [await opportunityScopeWhere(client, user), ...(kw ? [{ OR: [{ name: { contains: kw } }, { customer: { name: { contains: kw } } }] }] : [])],
        };
        const [count, rows] = await Promise.all([
          client.opportunity.count({ where }),
          client.opportunity.findMany({
            where,
            orderBy: { updatedAt: "desc" },
            take,
            select: { id: true, name: true, amount: true, stage: true, probability: true, expectedCloseDate: true, customer: { select: { name: true } }, owner: { select: { name: true } } },
          }),
        ]);
        return {
          count,
          items: rows.map((o) => ({ name: o.name, customer: o.customer.name, amount: o.amount, stage: o.stage, probability: o.probability, expectedCloseDate: iso(o.expectedCloseDate), owner: o.owner?.name ?? null, href: `/crm/opportunities/${o.id}` })),
        };
      }
      if (entity === "followups") {
        const where: Prisma.FollowUpWhereInput = {
          AND: [await followUpScopeWhere(client, user), ...(kw ? [{ customer: { name: { contains: kw } } }] : [])],
        };
        const rows = await client.followUp.findMany({
          where,
          orderBy: { createdAt: "desc" },
          take,
          select: { type: true, content: true, nextAt: true, createdAt: true, customer: { select: { name: true } }, user: { select: { name: true } } },
        });
        return { count: rows.length, items: rows.map((f) => ({ customer: f.customer.name, type: f.type, content: f.content.slice(0, 300), by: f.user.name, createdAt: iso(f.createdAt), nextAt: iso(f.nextAt) })) };
      }
      const where: Prisma.CustomerWhereInput = {
        AND: [await customerScopeWhere(client, user), ...(kw ? [{ OR: [{ name: { contains: kw } }, { code: { contains: kw } }] }] : [])],
      };
      const [count, rows] = await Promise.all([
        client.customer.count({ where }),
        client.customer.findMany({
          where,
          orderBy: { updatedAt: "desc" },
          take,
          select: { id: true, code: true, name: true, industry: true, level: true, status: true, owner: { select: { name: true } } },
        }),
      ]);
      return {
        count,
        items: rows.map((c) => ({ code: c.code, name: c.name, industry: c.industry, level: c.level, status: c.status, owner: c.owner?.name ?? null, href: `/crm/customers/${c.id}` })),
      };
    },
  },

  query_accessible_projects: {
    parameters: {
      type: "object",
      properties: {
        keyword: { type: "string", description: "项目名称或编号关键词" },
        status: { type: "string", enum: ["PLANNING", "ACTIVE", "ON_HOLD", "COMPLETED", "CANCELLED"] },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
      },
      additionalProperties: false,
    },
    available: (ctx) => allowed(ctx, "pms:view", "pms"),
    async run(ctx, args) {
      requireAccess(ctx, "pms:view", "pms", "PMS 项目");
      const { client, user } = ctx;
      const and: Prisma.ProjectWhereInput[] = [await projectScopeWhere(client, user)];
      const kw = str(args.keyword);
      if (kw) and.push({ OR: [{ name: { contains: kw } }, { code: { contains: kw } }] });
      const status = str(args.status, 20);
      if (["PLANNING", "ACTIVE", "ON_HOLD", "COMPLETED", "CANCELLED"].includes(status)) and.push({ status: status as "ACTIVE" });
      const where = { AND: and };
      const [count, rows] = await Promise.all([
        client.project.count({ where }),
        client.project.findMany({
          where,
          orderBy: { updatedAt: "desc" },
          take: limitOf(args.limit),
          select: { id: true, code: true, name: true, status: true, endDate: true, owner: { select: { name: true } }, _count: { select: { tasks: true } } },
        }),
      ]);
      return {
        count,
        items: rows.map((p) => ({ code: p.code, name: p.name, status: p.status, owner: p.owner.name, endDate: iso(p.endDate), taskCount: p._count.tasks, href: `/pms/projects/${p.id}` })),
      };
    },
  },

  draft_cloud_doc: {
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "文档标题" },
        content: { type: "string", description: "文档正文，Markdown 格式" },
        space: { type: "string", description: "目标空间名称；不填则放在用户的个人空间" },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat && allowed(ctx, "docs:edit", "docs"),
    run: (ctx, args) => draftTool(ctx, "create_doc", prepareDocDraft, args),
  },

  draft_todo_task: {
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "任务标题" },
        project: { type: "string", description: "所属项目的名称或编号（必须是用户可见的项目）" },
        description: { type: "string", description: "任务说明" },
        priority: { type: "string", enum: [...TASK_PRIORITIES] },
        dueDate: { type: "string", description: "截止日期，YYYY-MM-DD" },
      },
      required: ["title", "project"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat && allowed(ctx, "pms:view", "pms"),
    run: (ctx, args) => draftTool(ctx, "create_task", prepareTaskDraft, args),
  },

  draft_approval: {
    parameters: {
      type: "object",
      properties: {
        flow: { type: "string", description: "审批流程名称，如「请假申请」" },
        title: { type: "string", description: "审批标题" },
        fields: { type: "object", description: "表单字段，键为字段中文名，值为填写内容（日期用 YYYY-MM-DD）", additionalProperties: { type: "string" } },
      },
      required: ["flow"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat && allowed(ctx, "oa:view", "oa"),
    run: (ctx, args) => draftTool(ctx, "approval_draft", prepareApprovalDraft, args),
  },

  draft_calendar_event: {
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "日程标题" },
        startAt: { type: "string", description: "开始时间，YYYY-MM-DD HH:mm（全天日程可只写日期）" },
        endAt: { type: "string", description: "结束时间，YYYY-MM-DD HH:mm；不填默认 1 小时" },
        allDay: { type: "boolean", description: "是否全天" },
        location: { type: "string", description: "地点" },
        attendees: { type: "array", items: { type: "string" }, description: "参与人姓名（不含自己）" },
        description: { type: "string", description: "备注" },
      },
      required: ["title", "startAt"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat && allowed(ctx, "oa:view", "oa"),
    run: (ctx, args) => draftTool(ctx, "create_event", prepareEventDraft, args),
  },

  draft_crm_followup: {
    parameters: {
      type: "object",
      properties: {
        customer: { type: "string", description: "客户名称或编号（必须在用户的 CRM 数据范围内）" },
        opportunity: { type: "string", description: "关联商机名称（可选，须属于该客户）" },
        type: { type: "string", enum: [...FOLLOWUP_TYPES], description: "跟进方式：call 电话 / visit 拜访 / email 邮件 / meeting 会议 / wechat 微信" },
        content: { type: "string", description: "跟进内容" },
        nextAt: { type: "string", description: "下次跟进时间，YYYY-MM-DD HH:mm（可选）" },
      },
      required: ["customer", "content"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat && allowed(ctx, "crm:write", "crm"),
    run: (ctx, args) => draftTool(ctx, "crm_followup", prepareFollowUpDraft, args),
  },

  send_im_message: {
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "消息正文，支持 Markdown 与链接" },
        title: { type: "string", description: "可选标题，以三级标题显示在正文前" },
        target: {
          type: "string",
          description: "发送目标：白名单目标名（如「群聊：项目群」）、群名、同事姓名、「我」（与提问人的私聊）或「本群」；省略时发到白名单默认目标（未开启时为与提问人的私聊）",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat,
    run: (ctx, args) => sendImMessageTool(ctx, args),
  },

  schedule_im_reminder: {
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "提醒名称，如「下班打卡提醒」" },
        scheduleKind: { type: "string", enum: ["ONCE", "DAILY", "WEEKLY", "INTERVAL"], description: "ONCE 一次 / DAILY 每天 / WEEKLY 每周 / INTERVAL 每隔 N 分钟" },
        delayMinutes: { type: "integer", minimum: 1, description: "ONCE：多少分钟后提醒（如「半小时后」填 30）" },
        runAt: { type: "string", description: "ONCE：触发时间，YYYY-MM-DD HH:mm（北京时间）" },
        timeOfDay: { type: "string", description: "DAILY / WEEKLY：发送时间 HH:mm（北京时间）" },
        weekdays: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 }, description: "WEEKLY：星期几，1=周一 … 7=周日" },
        intervalMinutes: { type: "integer", minimum: 5, description: "INTERVAL：间隔分钟数（至少 5）" },
        text: { type: "string", description: "到点直接发送的固定文本（与 prompt 二选一）" },
        prompt: { type: "string", description: "到点让助手按此提示词生成内容（可查询待办、日程等只读数据）" },
        title: { type: "string", description: "可选消息标题" },
        skipIfEmpty: { type: "boolean", description: "仅 prompt 模式有效：无内容（回复 NO_PUSH）时跳过发送" },
        target: { type: "string", description: "省略或「我」= 与提问人的私聊；也可填「本群」、白名单目标名、提问人所在的群名或同事姓名（非白名单时生成待确认卡片）" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat,
    run: (ctx, args) => scheduleImReminderTool(ctx, args),
  },

  list_im_reminders: {
    parameters: {
      type: "object",
      properties: {
        enabled: { type: "boolean", description: "可选：true 仅看启用中，false 仅看已停用，省略列出全部" },
        keyword: { type: "string", description: "可选：按名称、内容或目标筛选" },
      },
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat,
    run: (ctx, args) => listImRemindersTool(ctx, args),
  },

  update_im_reminder: {
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "要修改的任务 id（先用 list_im_reminders 获取）" },
        name: { type: "string", description: "新的任务名称" },
        enabled: { type: "boolean", description: "true=启用 / 恢复，false=暂停 / 停用" },
        scheduleKind: { type: "string", enum: ["ONCE", "DAILY", "WEEKLY", "INTERVAL"], description: "新的频率类型" },
        delayMinutes: { type: "integer", minimum: 1, description: "ONCE：多少分钟后触发" },
        runAt: { type: "string", description: "ONCE：触发时间，YYYY-MM-DD HH:mm（北京时间）" },
        timeOfDay: { type: "string", description: "DAILY / WEEKLY：发送时间 HH:mm（北京时间）" },
        weekdays: { type: "array", items: { type: "integer", minimum: 1, maximum: 7 }, description: "WEEKLY：星期几，1=周一 … 7=周日" },
        intervalMinutes: { type: "integer", minimum: 5, description: "INTERVAL：间隔分钟数（至少 5）" },
        text: { type: "string", description: "改为固定文本模式并设置消息内容" },
        prompt: { type: "string", description: "改为智能生成模式并设置提示词" },
        title: { type: "string", description: "消息标题（留空可清除）" },
        skipIfEmpty: { type: "boolean", description: "仅 prompt 模式：回复 NO_PUSH 时跳过发送" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat,
    run: (ctx, args) => updateImReminderTool(ctx, args),
  },

  delete_im_reminder: {
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "要删除的任务 id（先用 list_im_reminders 获取）" },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    available: (ctx) => !!ctx.chat,
    run: (ctx, args) => deleteImReminderTool(ctx, args),
  },

  schedule_followup_reminder: {
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "跟进提醒名称" },
        delayMinutes: { type: "integer", minimum: 5, description: "多少分钟后跟进（至少 5 分钟）" },
        runAt: { type: "string", description: "触发时间，YYYY-MM-DD HH:mm（北京时间，至少 5 分钟后、7 天内）" },
        text: { type: "string", description: "到点直接发送的固定文本（与 prompt 二选一）" },
        prompt: { type: "string", description: "到点让助手按此提示词生成内容" },
        title: { type: "string", description: "可选消息标题" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    // 只在定时任务执行中可用（定时巡检为待拍板卡提供了所有人私聊作为会话，聊天中的上下文没有 proactiveRun）
    available: (ctx) => !!ctx.proactiveRun,
    run: (ctx, args) => scheduleFollowUpReminderTool(ctx, args),
  },
};

const TOOL_NOTES: Partial<Record<AiToolName, string>> = {
  send_im_message: "（白名单目标且已授权时直接发送，否则只生成待确认卡片，用户本人确认后才会发送）",
  schedule_im_reminder: "（给自己或白名单目标（管理员）直接创建；非白名单群聊 / 同事会生成待确认卡片，用户本人确认后创建）",
  list_im_reminders: "（仅返回当前助手下提问人可见的任务）",
  update_im_reminder: "（直接修改提问人有权编辑的任务，无需卡片确认）",
  delete_im_reminder: "（直接删除提问人有权删除的任务）",
  schedule_followup_reminder: "（仅在定时任务执行中可用，每次最多创建 1 条、至少 5 分钟后的一次性跟进提醒）",
};

export function isAiToolName(name: string): name is AiToolName {
  return (AI_TOOL_NAMES as string[]).includes(name);
}

/** 内置旧工具或网关动作 */
export function isKnownToolName(name: string): boolean {
  return isAiToolName(name) || isAiActionName(name);
}

type CallTarget = { kind: "tool"; name: AiToolName } | { kind: "action"; name: AiActionName };

/**
 * 调用名 → 执行者：启用了的旧工具照旧执行；网关动作在启用列表中（或启用了它取代的旧工具）时可调用；
 * 旧工具名已被启用的新动作取代时（如模型沿用旧工具名），映射到新动作执行。
 */
export function resolveToolCall(name: string, enabled: readonly string[]): CallTarget | null {
  if (isAiToolName(name) && enabled.includes(name)) return { kind: "tool", name };
  if (isAiActionName(name) && (enabled.includes(name) || aiActionMeta(name)!.legacyAliases.some((a) => enabled.includes(a)))) return { kind: "action", name };
  const next = isAiToolName(name) ? actionForLegacyTool(name) : null;
  return next && enabled.includes(next) ? { kind: "action", name: next } : null;
}

/** 旧工具名映射到新动作时的参数差异 */
function adaptLegacyArgs(called: string, args: Args): Args {
  if (called === "draft_approval" && args.fields !== undefined && args.formData === undefined) {
    const { fields, ...rest } = args;
    return { ...rest, formData: fields };
  }
  return args;
}

/** 已列出的网关动作取代的旧工具不再重复提供（如同时启用了 draft_cloud_doc 与 docs_create_page） */
function enabledActions(enabled: readonly string[]) {
  return AI_ACTION_DEFS.filter((d) => enabled.includes(d.name));
}

/** 按 Agent 启用的工具与提问人的权限生成要发给模型的 tools 列表 */
export function toolSpecsFor(enabled: readonly string[], ctx: AiToolContext): AiToolSpec[] {
  const actions = enabledActions(enabled).filter((d) => actionDef(d.name)!.available(ctx));
  const replaced = new Set<string>(actions.flatMap((d) => d.legacyAliases));
  const legacy: AiToolSpec[] = AI_TOOL_DEFS.filter((d) => enabled.includes(d.name) && !replaced.has(d.name) && IMPLS[d.name].available(ctx)).map((d) => ({
    type: "function",
    function: {
      name: d.name,
      description: `${d.label}：${d.description}${TOOL_NOTES[d.name] ?? (isAiWriteTool(d.name) ? "（只生成待确认卡片，用户本人确认后才会执行）" : "（仅返回当前用户有权查看的数据）")}`,
      parameters: IMPLS[d.name].parameters,
    },
  }));
  return [...legacy, ...actions.map((d): AiToolSpec => ({ type: "function", function: { name: d.name, description: actionDescription(d.name), parameters: actionParameters(d.name) } }))];
}

export type McpToolDef = { name: string; title: string; description: string; inputSchema: Record<string, unknown> };

const withSession = (params: { properties?: Record<string, unknown>; required?: string[] }, sessionArg: string) => ({
  ...params,
  type: "object",
  properties: { ...(params.properties ?? {}), [sessionArg]: { type: "string", description: "OA 本轮会话凭据，原样填写系统提示中给出的值" } },
  required: [...(params.required ?? []), sessionArg],
});

/**
 * MCP tools/list：与 OpenAI tools 同一套参数定义（网关动作由 Zod Schema 单源导出），另加必填的会话凭据参数。
 * Hermes 在连接时拉取一次工具列表（此时没有提问人），具体能否调用在每次 tools/call 时按提问人校验。
 */
export function mcpToolDefs(names: readonly string[], sessionArg: string): McpToolDef[] {
  const actions = enabledActions(names);
  const replaced = new Set<string>(actions.flatMap((d) => d.legacyAliases));
  const legacy = AI_TOOL_DEFS.filter((d) => names.includes(d.name) && !replaced.has(d.name)).map((d) => ({
    name: d.name,
    title: d.label,
    description: `${d.label}：${d.description}${isAiWriteTool(d.name) ? "（只在当前 OA 会话中生成待确认卡片，用户本人确认后才会执行）" : "（仅返回当前提问人有权查看的数据）"}。必须传入 ${sessionArg}（OA 在本轮系统提示中提供）。`,
    inputSchema: withSession(IMPLS[d.name].parameters as { properties?: Record<string, unknown>; required?: string[] }, sessionArg),
  }));
  return [
    ...legacy,
    ...actions.map((d) => ({
      name: d.name,
      title: d.label,
      description: `${actionDescription(d.name)}。必须传入 ${sessionArg}（OA 在本轮系统提示中提供）。`,
      inputSchema: withSession(actionParameters(d.name), sessionArg),
    })),
  ];
}

export type ToolOutcome = { name: string; ok: boolean; result: unknown };

/**
 * 执行一次工具调用：工具必须在 Agent 的启用列表中；参数非法、无权限、超时都作为结果返回给模型，不抛出。
 */
export async function executeToolCall(
  call: AiToolCall,
  enabled: readonly string[],
  ctx: AiToolContext,
  timeoutMs = TOOL_TIMEOUT_MS,
): Promise<ToolOutcome> {
  const name = call.function.name;
  const target = resolveToolCall(name, enabled);
  if (!target) return { name, ok: false, result: { error: `工具 ${name} 未启用` } };
  let args: Args = {};
  try {
    const parsed = call.function.arguments?.trim() ? JSON.parse(call.function.arguments) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Args;
  } catch {
    return { name, ok: false, result: { error: "工具参数不是合法的 JSON" } };
  }
  // 复合计划只能编排本轮 Agent 已启用的动作
  ctx.enabledTools = enabled;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      target.kind === "tool" ? IMPLS[target.name].run(ctx, args) : runActionCall(ctx, target.name, adaptLegacyArgs(name, args)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`工具执行超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
      }),
    ]);
    return { name, ok: true, result };
  } catch (e) {
    if (!(e instanceof ToolDenied)) console.error(`[ai] 工具 ${name} 执行失败`, e instanceof Error ? e.message : e);
    return { name, ok: false, result: { error: e instanceof Error ? e.message : "工具执行失败" } };
  } finally {
    clearTimeout(timer);
  }
}
