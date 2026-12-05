/**
 * AI 协作中心（/studio）的数据：待我拍板收件箱、待拍板角标、执行轨迹与撤销流、多智能体与定时巡检、概览统计。
 * 不依赖 next/*：Server Component、Route Handler 与单元测试共用。
 *
 * 隐私边界：所有查询都以 userId（登录会话的本人）为条件——只返回本人名下的草稿 / 计划 / 巡检任务，
 * 超级管理员同样只能看到自己的；卡片按草稿与计划实时重算（与 IM 中的卡片一致），确认 / 撤销仍走网关的本人校验。
 */
import { startOfDay } from "date-fns";
import type { AiActionDraft } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { Card } from "@/lib/im/types";
import { buildDraftCard } from "../drafts";
import { buildActionCard, undoDeadline } from "../actions/card";
import { AI_ACTION_DEFS, AI_ACTION_DOMAINS, AI_PLAN_ACTION, actionForLegacyTool, aiActionMeta, type AiActionSource } from "../actions/catalog";
import { buildPlanCard, planSteps } from "../actions/plan";
import { PLAN_STEP_STATUS_META } from "../actions/plan-shared";
import type { ActionPreview, ActionResult, DiffRow } from "../actions/types";
import { canManageAgent, type AiActor } from "../admin";
import { isBuiltinAgent, loadProactiveAgent, proactiveTaskViews, agentUsable } from "../agent-proactive";
import type { ProactiveTaskView } from "../agent-proactive-shared";
import { listStudioAgents } from "./sessions";
import { domainMeta, domainOfAction, effectiveSource, entityHref, moduleOfDomain, type ActivityStatus, type StudioModule } from "./center-shared";
import { parseStringArray } from "../shared";

const ACTIONABLE_DRAFT = ["PENDING", "FAILED"];
const ACTIONABLE_PLAN = ["PENDING", "PARTIAL_FAILED"];
const INBOX_LIMIT = 200;

function parse<T>(json: string | null | undefined): T | null {
  try {
    return json ? (JSON.parse(json) as T) : null;
  } catch {
    return null;
  }
}

// ── 待拍板角标 ──

export type PendingCount = { total: number; drafts: number; plans: number };

/** 本人待处理的单步卡（待确认 / 失败可重试）+ 复合计划卡（待批准 / 部分失败可重试）数量 */
export async function countPending(client: DbClient, userId: string): Promise<PendingCount> {
  const [drafts, plans] = await Promise.all([
    client.aiActionDraft.count({ where: { userId, planId: null, status: { in: ACTIONABLE_DRAFT } } }),
    client.aiActionPlan.count({ where: { userId, status: { in: ACTIONABLE_PLAN } } }),
  ]);
  return { total: drafts + plans, drafts, plans };
}

// ── 共用：助手、会话、巡检任务的展示信息 ──

type AgentLite = { id: string; name: string; kind: "ai" | "hermes"; botUserId: string };

async function agentsOf(client: DbClient, agentIds: (string | null)[], botUserIds: (string | null)[]): Promise<{ byId: Map<string, AgentLite>; byBot: Map<string, AgentLite> }> {
  const ids = [...new Set(agentIds.filter((x): x is string => !!x))];
  const bots = [...new Set(botUserIds.filter((x): x is string => !!x))];
  const rows =
    ids.length || bots.length
      ? await client.aiAgent.findMany({
          where: { OR: [...(ids.length ? [{ id: { in: ids } }] : []), ...(bots.length ? [{ botUserId: { in: bots } }] : [])] },
          select: { id: true, botUserId: true, botUser: { select: { name: true } }, provider: { select: { kind: true } } },
        })
      : [];
  const lite = rows.map((a): AgentLite => ({ id: a.id, name: a.botUser.name, kind: a.provider.kind === "HERMES" ? "hermes" : "ai", botUserId: a.botUserId }));
  return { byId: new Map(lite.map((a) => [a.id, a])), byBot: new Map(lite.map((a) => [a.botUserId, a])) };
}

async function remindersOf(client: DbClient, userId: string, ids: (string | null)[]) {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  // 只展示本人名下的巡检任务名称
  const rows = list.length ? await client.aiAgentProactiveTask.findMany({ where: { id: { in: list }, ownerId: userId }, select: { id: true, name: true } }) : [];
  return new Map(rows.map((r) => [r.id, r]));
}

type ConvLite = { id: string; studio: boolean } | null;

// ── 待我拍板收件箱 ──

export type InboxItem = {
  kind: "draft" | "plan";
  id: string;
  card: Card;
  messageId: string | null;
  source: AiActionSource;
  modules: StudioModule[];
  agent: { id: string; name: string; kind: "ai" | "hermes" } | null;
  createdAt: string;
  /** 原会话：普通会话跳到 /messages/<id>?seq=<n>；AI Studio 话题在右侧侧栏中打开 */
  conversation: { id: string; studio: boolean; seq: number | null } | null;
  targetHref: string | null;
  reminder: { id: string; name: string } | null;
  status: string;
};

export type PendingInbox = { items: InboxItem[]; total: number };

/** 本人名下全部待处理的单步卡与复合计划卡（最近在前），卡片按草稿 / 计划实时重算 */
export async function loadPendingInbox(client: DbClient, userId: string): Promise<PendingInbox> {
  const conv = { conversation: { select: { id: true, studio: true } } } as const;
  const [owner, drafts, plans] = await Promise.all([
    client.user.findUnique({ where: { id: userId }, select: { name: true } }),
    client.aiActionDraft.findMany({ where: { userId, planId: null, status: { in: ACTIONABLE_DRAFT } }, orderBy: { createdAt: "desc" }, take: INBOX_LIMIT, include: conv }),
    client.aiActionPlan.findMany({ where: { userId, status: { in: ACTIONABLE_PLAN } }, orderBy: { createdAt: "desc" }, take: INBOX_LIMIT, include: conv }),
  ]);
  const ownerName = owner?.name ?? "";
  const planIds = plans.map((p) => p.id);
  const [stepDrafts, agents, reminders, messages] = await Promise.all([
    planIds.length
      ? client.aiActionDraft.findMany({ where: { planId: { in: planIds }, userId }, select: { id: true, planId: true, status: true, executionMode: true, undoJson: true, decidedAt: true, undoneAt: true } })
      : [],
    agentsOf(client, [...drafts.map((d) => d.agentId), ...plans.map((p) => p.agentId)], [...drafts.map((d) => d.botUserId), ...plans.map((p) => p.botUserId)]),
    remindersOf(client, userId, [...drafts.map((d) => d.reminderId), ...plans.map((p) => p.reminderId)]),
    client.message.findMany({ where: { id: { in: [...drafts, ...plans].flatMap((x) => (x.messageId ? [x.messageId] : [])) } }, select: { id: true, seq: true } }),
  ]);
  const seqOf = new Map(messages.map((m) => [m.id, m.seq]));
  const agentFor = (x: { agentId: string | null; botUserId: string | null }) => {
    const a = (x.agentId ? agents.byId.get(x.agentId) : undefined) ?? (x.botUserId ? agents.byBot.get(x.botUserId) : undefined);
    return a ? { id: a.id, name: a.name, kind: a.kind } : null;
  };
  const convOf = (c: ConvLite, messageId: string | null) => (c ? { id: c.id, studio: c.studio, seq: messageId ? (seqOf.get(messageId) ?? null) : null } : null);
  const reminderOf = (id: string | null) => (id ? (reminders.get(id) ?? null) : null);

  const draftItems = drafts.map((d): InboxItem => {
    const name = d.actionName ?? d.kind;
    const card = d.actionName ? buildActionCard(d, ownerName) : buildDraftCard(d, ownerName);
    const preview = parse<ActionPreview>(d.diffJson);
    const mod = moduleOfDomain(domainOfAction(name));
    return {
      kind: "draft",
      id: d.id,
      card,
      messageId: d.messageId,
      source: effectiveSource(d.source, d.conversation?.studio),
      modules: mod ? [mod] : [],
      agent: agentFor(d),
      createdAt: d.createdAt.toISOString(),
      conversation: convOf(d.conversation, d.messageId),
      targetHref: card.link ?? preview?.href ?? entityHref(d.contextEntityType, d.contextEntityId),
      reminder: reminderOf(d.reminderId),
      status: d.status,
    };
  });
  const planItems = plans.map((p): InboxItem => {
    const steps = planSteps(p);
    const card = buildPlanCard(p, stepDrafts.filter((s) => s.planId === p.id), ownerName);
    const modules = [...new Set(steps.flatMap((s) => moduleOfDomain(domainOfAction(s.action)) ?? []))];
    return {
      kind: "plan",
      id: p.id,
      card,
      messageId: p.messageId,
      source: effectiveSource(p.source, p.conversation?.studio),
      modules,
      agent: agentFor(p),
      createdAt: p.createdAt.toISOString(),
      conversation: convOf(p.conversation, p.messageId),
      targetHref: steps.find((s) => s.result?.href)?.result?.href ?? steps.find((s) => s.preview?.href)?.preview?.href ?? null,
      reminder: reminderOf(p.reminderId),
      status: p.status,
    };
  });
  const items = [...draftItems, ...planItems].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { items, total: items.length };
}

/** 收件箱筛选（来源 / 业务模块）：在服务端完成，客户端只渲染结果 */
export function filterInbox(items: InboxItem[], f: { source?: AiActionSource | null; module?: StudioModule | null }): InboxItem[] {
  return items.filter((i) => (!f.source || i.source === f.source) && (!f.module || i.modules.includes(f.module)));
}

// ── 执行轨迹与撤销流 ──

export type ActivityStep = {
  index: number;
  label: string;
  emoji: string;
  title: string;
  status: string;
  statusLabel: string;
  risk: string | null;
  href: string | null;
  draftId: string | null;
  undoUntil: string | null;
};

export type ActivityEntry = {
  kind: "draft" | "plan";
  id: string;
  title: string;
  actionLabel: string;
  emoji: string;
  domainLabel: string;
  status: ActivityStatus | "running";
  statusLabel: string;
  statusColor: "green" | "gray" | "red" | "orange" | "blue";
  risk: "L1" | "L2" | "L3" | null;
  trusted: boolean;
  source: AiActionSource;
  agentId: string | null;
  agentName: string | null;
  conversation: { id: string; studio: boolean; seq: number | null } | null;
  at: string;
  summary: string | null;
  diff: DiffRow[];
  error: string | null;
  href: string | null;
  /** 仍在 10 分钟撤销窗口内、支持回滚的执行记录 */
  undo: { draftId: string; until: string } | null;
  steps: ActivityStep[];
  audit: { action: string; at: string }[];
  reminder: { id: string; name: string } | null;
};

const DRAFT_ACTIVITY: Record<string, { status: ActivityStatus; label: string; color: ActivityEntry["statusColor"] }> = {
  CONFIRMED: { status: "executed", label: "已执行", color: "green" },
  UNDONE: { status: "undone", label: "已撤销", color: "gray" },
  CANCELLED: { status: "rejected", label: "已拒绝", color: "gray" },
  FAILED: { status: "failed", label: "执行失败", color: "red" },
};

const PLAN_ACTIVITY: Record<string, { status: ActivityEntry["status"]; label: string; color: ActivityEntry["statusColor"] }> = {
  COMPLETED: { status: "executed", label: "计划已完成", color: "green" },
  PARTIAL_FAILED: { status: "failed", label: "部分失败", color: "red" },
  CANCELED: { status: "rejected", label: "已终止", color: "gray" },
  RUNNING: { status: "running", label: "执行中", color: "orange" },
};

export type ActivityFilter = { source?: AiActionSource | null; status?: ActivityStatus | null; limit?: number };

/** 本人名下已执行 / 已撤销 / 已拒绝 / 失败的单步动作与复合计划（按最近变化倒序），可撤销的附带截止时间 */
export async function loadActivityStream(client: DbClient, userId: string, f: ActivityFilter = {}, now = new Date()): Promise<ActivityEntry[]> {
  const limit = Math.min(200, Math.max(1, f.limit ?? 60));
  const conv = { conversation: { select: { id: true, studio: true } } } as const;
  const [drafts, plans] = await Promise.all([
    client.aiActionDraft.findMany({ where: { userId, planId: null, status: { in: Object.keys(DRAFT_ACTIVITY) } }, orderBy: { updatedAt: "desc" }, take: limit, include: conv }),
    client.aiActionPlan.findMany({ where: { userId, status: { in: Object.keys(PLAN_ACTIVITY) } }, orderBy: { updatedAt: "desc" }, take: limit, include: conv }),
  ]);
  const planIds = plans.map((p) => p.id);
  const stepDrafts = planIds.length ? await client.aiActionDraft.findMany({ where: { planId: { in: planIds }, userId } }) : [];
  const [agents, reminders, audits, messages] = await Promise.all([
    agentsOf(client, [...drafts.map((d) => d.agentId), ...plans.map((p) => p.agentId)], [...drafts.map((d) => d.botUserId), ...plans.map((p) => p.botUserId)]),
    remindersOf(client, userId, [...drafts.map((d) => d.reminderId), ...plans.map((p) => p.reminderId)]),
    drafts.length || plans.length
      ? client.auditLog.findMany({
          where: {
            userId,
            OR: [
              ...(drafts.length ? [{ entityType: "ai_draft", entityId: { in: drafts.map((d) => d.id) } }] : []),
              ...(plans.length ? [{ entityType: "ai_plan", entityId: { in: planIds } }] : []),
            ],
          },
          orderBy: { createdAt: "asc" },
          select: { entityId: true, action: true, createdAt: true },
          take: 2000,
        })
      : [],
    drafts.length || plans.length
      ? client.message.findMany({
          where: { id: { in: [...drafts, ...plans].flatMap((x) => (x.messageId ? [x.messageId] : [])) } },
          select: { id: true, seq: true },
        })
      : [],
  ]);
  const seqOf = new Map(messages.map((m) => [m.id, m.seq]));
  const convOf = (c: ConvLite, messageId: string | null) => (c ? { id: c.id, studio: c.studio, seq: messageId ? (seqOf.get(messageId) ?? null) : null } : null);
  const auditOf = (id: string) => audits.filter((a) => a.entityId === id).map((a) => ({ action: a.action, at: a.createdAt.toISOString() }));
  const agentOf = (x: { agentId: string | null; botUserId: string | null }) =>
    (x.agentId ? agents.byId.get(x.agentId) : undefined) ?? (x.botUserId ? agents.byBot.get(x.botUserId) : undefined) ?? null;
  const undoOf = (d: AiActionDraft) => {
    const until = undoDeadline(d);
    return until && until.getTime() > now.getTime() ? { draftId: d.id, until: until.toISOString() } : null;
  };

  const draftEntries = drafts.map((d): ActivityEntry => {
    const name = d.actionName ?? d.kind;
    const meta = aiActionMeta(name);
    const domain = domainMeta(domainOfAction(name));
    const preview = parse<ActionPreview>(d.diffJson);
    const result = parse<ActionResult & { undoSummary?: string }>(d.result);
    const st = DRAFT_ACTIVITY[d.status];
    const card = d.actionName ? null : buildDraftCard(d, "");
    return {
      kind: "draft",
      id: d.id,
      title: result?.title ?? preview?.title ?? card?.title ?? meta?.label ?? name,
      actionLabel: meta?.label ?? card?.draft?.kindLabel ?? name,
      emoji: meta?.emoji ?? domain?.emoji ?? "✨",
      domainLabel: domain?.label ?? "",
      status: st.status,
      statusLabel: d.status === "CONFIRMED" && d.autoApproved ? "已自动执行" : st.label,
      statusColor: st.color,
      risk: d.actionName ? ((d.riskLevel as "L1" | "L2" | "L3") ?? null) : null,
      trusted: d.autoApproved,
      source: effectiveSource(d.source, d.conversation?.studio),
      agentId: agentOf(d)?.id ?? null,
      agentName: agentOf(d)?.name ?? null,
      conversation: convOf(d.conversation, d.messageId),
      at: (d.status === "UNDONE" ? d.undoneAt : d.decidedAt)?.toISOString() ?? d.updatedAt.toISOString(),
      summary: d.status === "UNDONE" ? (result?.undoSummary ?? "已撤销，已恢复执行前的状态") : (result?.summary ?? preview?.summary ?? card?.body ?? null),
      diff: (preview?.diff ?? []).slice(0, 4),
      error: d.status === "FAILED" ? d.error : null,
      href: result?.href ?? preview?.href ?? entityHref(d.contextEntityType, d.contextEntityId),
      undo: undoOf(d),
      steps: [],
      audit: auditOf(d.id),
      reminder: d.reminderId ? (reminders.get(d.reminderId) ?? null) : null,
    };
  });
  const planEntries = plans.map((p): ActivityEntry => {
    const steps = planSteps(p);
    const st = PLAN_ACTIVITY[p.status] ?? PLAN_ACTIVITY.RUNNING;
    const mine = stepDrafts.filter((s) => s.planId === p.id);
    const done = steps.filter((s) => s.status === "succeeded").length;
    const risks = steps.map((s) => s.risk).filter((r): r is "L1" | "L2" | "L3" => !!r);
    const top = risks.includes("L3") ? "L3" : risks.includes("L2") ? "L2" : risks.length ? "L1" : null;
    return {
      kind: "plan",
      id: p.id,
      title: p.title,
      actionLabel: "多步复合计划",
      emoji: "🧭",
      domainLabel: [...new Set(steps.map((s) => domainMeta(domainOfAction(s.action))?.label).filter(Boolean))].join(" · "),
      status: st.status,
      statusLabel: p.status === "CANCELED" && !done ? "已取消" : st.label,
      statusColor: st.color,
      risk: top,
      trusted: false,
      source: effectiveSource(p.source, p.conversation?.studio),
      agentId: agentOf(p)?.id ?? null,
      agentName: agentOf(p)?.name ?? null,
      conversation: convOf(p.conversation, p.messageId),
      at: (p.finishedAt ?? p.updatedAt).toISOString(),
      summary: `成功 ${done}/${steps.length} 步${p.summary ? ` · ${p.summary}` : ""}`,
      diff: [],
      error: p.status === "PARTIAL_FAILED" ? p.error : null,
      href: steps.find((s) => s.result?.href)?.result?.href ?? null,
      undo: null,
      steps: steps.map((s) => {
        const d = s.draftId ? mine.find((x) => x.id === s.draftId) : undefined;
        const until = d ? undoDeadline(d) : null;
        const status = d?.status === "UNDONE" ? "undone" : s.status;
        return {
          index: s.index,
          label: aiActionMeta(s.action)?.label ?? s.action,
          emoji: aiActionMeta(s.action)?.emoji ?? "⚙️",
          title: s.title ?? s.result?.title ?? s.preview?.title ?? aiActionMeta(s.action)?.label ?? s.action,
          status,
          statusLabel: PLAN_STEP_STATUS_META[status as keyof typeof PLAN_STEP_STATUS_META]?.label ?? status,
          risk: s.risk,
          href: s.result?.href ?? null,
          draftId: s.draftId ?? null,
          undoUntil: until && until.getTime() > now.getTime() ? until.toISOString() : null,
        };
      }),
      audit: auditOf(p.id),
      reminder: p.reminderId ? (reminders.get(p.reminderId) ?? null) : null,
    };
  });
  return [...draftEntries, ...planEntries]
    .filter((e) => (!f.source || e.source === f.source) && (!f.status || e.status === f.status))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit);
}

// ── 多智能体与定时巡检 ──

export type StudioAgentCard = {
  id: string;
  name: string;
  kind: "ai" | "hermes";
  botUserId: string;
  avatarColor: string;
  model: string | null;
  capabilities: { key: string; label: string; emoji: string }[];
  readCount: number;
  writeCount: number;
  planEnabled: boolean;
  /** 内置助手可以运行定时巡检（Hermes 的定时任务在 Hermes 侧配置） */
  canInspect: boolean;
  /** 启用了的动作名（巡检模板据此提示缺少的能力） */
  tools: string[];
};

export type InspectionView = ProactiveTaskView & { agentName: string; pending: number; produced: number };

export type AgentsCenter = { agents: StudioAgentCard[]; inspections: InspectionView[] };

function capabilitiesOf(enabled: string[]) {
  const names = new Set(enabled.map((n) => actionForLegacyTool(n) ?? n));
  const actions = AI_ACTION_DEFS.filter((d) => names.has(d.name));
  const caps = AI_ACTION_DOMAINS.filter((d) => d.key !== "plan" && actions.some((a) => a.domain === d.key)).map((d) => ({ key: d.key as string, label: d.label as string, emoji: d.emoji as string }));
  if (enabled.includes("get_my_workbench_summary")) caps.push({ key: "workbench", label: "工作台摘要", emoji: "📋" });
  return {
    caps,
    tools: [...names],
    readCount: actions.filter((a) => a.access === "read").length,
    writeCount: actions.filter((a) => a.access === "write" && a.name !== AI_PLAN_ACTION).length,
    planEnabled: names.has(AI_PLAN_ACTION),
  };
}

/** 本人可用的全部 AI 助手（内置 + 已配对 Hermes，与 IM 相同的可见范围）与本人名下的定时巡检 / 提醒任务 */
export async function loadAgentsCenter(client: DbClient, actor: AiActor): Promise<AgentsCenter> {
  const { agents } = await listStudioAgents(client, actor.id);
  const rows = agents.length
    ? await client.aiAgent.findMany({ where: { id: { in: agents.map((a) => a.id) } }, include: { provider: { select: { kind: true, defaultModel: true, models: true, enabled: true } }, hermesProfile: { select: { name: true, modelName: true } } } })
    : [];
  const cards = agents.map((a): StudioAgentCard => {
    const row = rows.find((r) => r.id === a.id);
    const c = capabilitiesOf(parseStringArray(row?.enabledTools));
    const model = row ? (a.kind === "hermes" ? (row.hermesProfile?.modelName ?? row.hermesProfile?.name ?? null) : (row.modelOverride ?? row.provider.defaultModel ?? parseStringArray(row.provider.models)[0] ?? null)) : null;
    return { ...a, model, capabilities: c.caps, readCount: c.readCount, writeCount: c.writeCount, planEnabled: c.planEnabled, canInspect: a.kind === "ai", tools: c.tools };
  });

  const tasks = await client.aiAgentProactiveTask.findMany({ where: { ownerId: actor.id }, orderBy: { createdAt: "desc" }, take: 200 });
  const taskIds = tasks.map((t) => t.id);
  const [pendingDrafts, pendingPlans, allDrafts, allPlans] = taskIds.length
    ? await Promise.all([
        client.aiActionDraft.groupBy({ by: ["reminderId"], where: { userId: actor.id, reminderId: { in: taskIds }, planId: null, status: { in: ACTIONABLE_DRAFT } }, _count: { _all: true } }),
        client.aiActionPlan.groupBy({ by: ["reminderId"], where: { userId: actor.id, reminderId: { in: taskIds }, status: { in: ACTIONABLE_PLAN } }, _count: { _all: true } }),
        client.aiActionDraft.groupBy({ by: ["reminderId"], where: { userId: actor.id, reminderId: { in: taskIds }, planId: null }, _count: { _all: true } }),
        client.aiActionPlan.groupBy({ by: ["reminderId"], where: { userId: actor.id, reminderId: { in: taskIds } }, _count: { _all: true } }),
      ])
    : [[], [], [], []];
  const sum = (lists: { reminderId: string | null; _count: { _all: number } }[][], id: string) => lists.reduce((n, l) => n + (l.find((x) => x.reminderId === id)?._count._all ?? 0), 0);
  const inspections: InspectionView[] = [];
  for (const agentId of [...new Set(tasks.map((t) => t.agentId))]) {
    const agent = await loadProactiveAgent(client, agentId);
    const mine = tasks.filter((t) => t.agentId === agentId);
    if (!agent || !isBuiltinAgent(agent)) continue;
    const views = await proactiveTaskViews(client, actor, agent, canManageAgent(agent, actor), mine);
    for (const v of views) inspections.push({ ...v, agentName: agent.botUser.name + (agentUsable(agent) ? "" : "（已停用）"), pending: sum([pendingDrafts, pendingPlans], v.id), produced: sum([allDrafts, allPlans], v.id) });
  }
  inspections.sort((a, b) => tasks.findIndex((t) => t.id === a.id) - tasks.findIndex((t) => t.id === b.id));
  return { agents: cards, inspections };
}

/** 「立即试跑一次」后统计本次产出的待拍板卡（单步卡 + 复合计划卡） */
export async function countProduced(client: DbClient, userId: string, reminderId: string, since: Date): Promise<{ drafts: number; plans: number }> {
  const [drafts, plans] = await Promise.all([
    client.aiActionDraft.count({ where: { userId, reminderId, planId: null, createdAt: { gte: since } } }),
    client.aiActionPlan.count({ where: { userId, reminderId, createdAt: { gte: since } } }),
  ]);
  return { drafts, plans };
}

// ── 概览 ──

export type StudioOverview = { pending: number; executedToday: number; undoable: number; trusted: number; inspections: number };

export async function loadStudioOverview(client: DbClient, userId: string, now = new Date()): Promise<StudioOverview> {
  const [pending, executedToday, recent, trusted, inspections] = await Promise.all([
    countPending(client, userId),
    client.aiActionDraft.count({ where: { userId, status: "CONFIRMED", decidedAt: { gte: startOfDay(now) } } }),
    client.aiActionDraft.findMany({
      where: { userId, status: "CONFIRMED", undoJson: { not: null }, undoneAt: null, decidedAt: { gte: new Date(now.getTime() - 10 * 60_000) } },
      select: { status: true, executionMode: true, riskLevel: true, undoJson: true, decidedAt: true, undoneAt: true },
    }),
    client.aiTrustPolicy.count({ where: { userId, autoApprove: true } }),
    client.aiAgentProactiveTask.count({ where: { ownerId: userId, enabled: true } }),
  ]);
  const undoable = recent.filter((d) => (undoDeadline(d)?.getTime() ?? 0) > now.getTime()).length;
  return { pending: pending.total, executedToday, undoable, trusted, inspections };
}
