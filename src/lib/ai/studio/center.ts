/**
 * 本人名下 AI 与工作流的写操作：待处理卡片、执行记录与撤销、定时巡检的产出。收件箱与巡检设置共用。
 * 不依赖 next/*：Server Component、Route Handler 与单元测试共用。
 *
 * 隐私边界：所有查询都以 userId（登录会话的本人）为条件——只返回本人名下的草稿 / 计划 / 巡检任务，
 * 超级管理员同样只能看到自己的；卡片按草稿与计划实时重算（与 IM 中的卡片一致），确认 / 撤销仍走网关的本人校验。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { Card } from "@/lib/im/types";
import { buildDraftCard } from "../drafts";
import { buildActionCard, undoDeadline } from "../actions/card";
import { aiActionMeta, type AiActionName, type AiActionSource } from "../actions/catalog";
import { buildPlanCard, planSteps } from "../actions/plan";
import { PLAN_STEP_STATUS_META } from "../actions/plan-shared";
import type { ActionPreview, ActionResult, DiffRow } from "../actions/types";
import { domainMeta, domainOfAction, effectiveSource, entityHref, moduleOfDomain, type ActivityStatus, type StudioModule } from "./center-shared";
import { PENDING_DRAFT_WHERE, PENDING_PLAN_WHERE } from "./pending";

const INBOX_LIMIT = 200;
/** AI 对审批单的处理建议 */
export const APPROVAL_DECISION_ACTION = "oa_decide_approval" satisfies AiActionName;

function parse<T>(json: string | null | undefined): T | null {
  try {
    return json ? (JSON.parse(json) as T) : null;
  } catch {
    return null;
  }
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

/** 草稿来自哪个流程：返回按草稿取流程名称的函数 */
export async function workflowNames(client: DbClient, drafts: Pick<AiActionDraft, "workflowNodeRunId">[]): Promise<(d: Pick<AiActionDraft, "workflowNodeRunId">) => string | null> {
  const ids = drafts.flatMap((d) => d.workflowNodeRunId ?? []);
  const rows = ids.length ? await client.workflowNodeRun.findMany({ where: { id: { in: ids } }, select: { id: true, run: { select: { workflow: { select: { name: true } } } } } }) : [];
  const names = new Map(rows.map((n) => [n.id, n.run.workflow.name]));
  return (d) => (d.workflowNodeRunId && names.get(d.workflowNodeRunId)) || null;
}

type ConvLite = { id: string; studio: boolean } | null;

// ── 待处理卡片 ──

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
  /** 对某张审批单的处理建议（oa_decide_approval），收件箱据此与审批单合并成一项 */
  approval: { id: string; decision: "approve" | "reject"; comment: string | null } | null;
  /** 产生这张卡片的流程名称；不是工作流产生的为 null */
  workflow: string | null;
};

export type PendingInbox = { items: InboxItem[]; total: number };

/** 「处理审批」草稿对应的审批单与建议；其他草稿返回 null */
function approvalOf(d: AiActionDraft): InboxItem["approval"] {
  if (d.actionName !== APPROVAL_DECISION_ACTION || d.contextEntityType !== "approval" || !d.contextEntityId) return null;
  const p = parse<{ decision?: string; comment?: string | null }>(d.payload);
  return { id: d.contextEntityId, decision: p?.decision === "reject" ? "reject" : "approve", comment: p?.comment ?? null };
}

/** 本人名下全部待处理的单步卡与复合计划卡（最近在前），卡片按草稿 / 计划实时重算 */
export async function loadPendingInbox(client: DbClient, userId: string): Promise<PendingInbox> {
  const conv = { conversation: { select: { id: true, studio: true } } } as const;
  const [owner, drafts, plans] = await Promise.all([
    client.user.findUnique({ where: { id: userId }, select: { name: true } }),
    client.aiActionDraft.findMany({ where: { ...PENDING_DRAFT_WHERE, userId }, orderBy: { createdAt: "desc" }, take: INBOX_LIMIT, include: conv }),
    client.aiActionPlan.findMany({ where: { ...PENDING_PLAN_WHERE, userId }, orderBy: { createdAt: "desc" }, take: INBOX_LIMIT, include: conv }),
  ]);
  const ownerName = owner?.name ?? "";
  const planIds = plans.map((p) => p.id);
  const [stepDrafts, agents, reminders, messages, workflowOf] = await Promise.all([
    planIds.length
      ? client.aiActionDraft.findMany({ where: { planId: { in: planIds }, userId }, select: { id: true, planId: true, status: true, executionMode: true, undoJson: true, decidedAt: true, undoneAt: true } })
      : [],
    agentsOf(client, [...drafts.map((d) => d.agentId), ...plans.map((p) => p.agentId)], [...drafts.map((d) => d.botUserId), ...plans.map((p) => p.botUserId)]),
    remindersOf(client, userId, [...drafts.map((d) => d.reminderId), ...plans.map((p) => p.reminderId)]),
    client.message.findMany({ where: { id: { in: [...drafts, ...plans].flatMap((x) => (x.messageId ? [x.messageId] : [])) } }, select: { id: true, seq: true } }),
    workflowNames(client, drafts),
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
      approval: approvalOf(d),
      workflow: workflowOf(d),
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
      approval: null,
      workflow: null,
    };
  });
  const items = [...draftItems, ...planItems].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { items, total: items.length };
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
  /** 产生这条记录的流程名称 */
  workflow: string | null;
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
  // 来源与状态在读出后才筛选：有筛选时多读一些，较早的匹配记录才不会漏掉
  const take = f.source || f.status ? 200 : limit;
  const conv = { conversation: { select: { id: true, studio: true } } } as const;
  const [drafts, plans] = await Promise.all([
    client.aiActionDraft.findMany({ where: { userId, planId: null, status: { in: Object.keys(DRAFT_ACTIVITY) } }, orderBy: { updatedAt: "desc" }, take, include: conv }),
    client.aiActionPlan.findMany({ where: { userId, status: { in: Object.keys(PLAN_ACTIVITY) } }, orderBy: { updatedAt: "desc" }, take, include: conv }),
  ]);
  const planIds = plans.map((p) => p.id);
  const stepDrafts = planIds.length ? await client.aiActionDraft.findMany({ where: { planId: { in: planIds }, userId } }) : [];
  const [agents, reminders, audits, messages, workflowOf] = await Promise.all([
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
    workflowNames(client, drafts),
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
      workflow: workflowOf(d),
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
      workflow: null,
    };
  });
  return [...draftEntries, ...planEntries]
    .filter((e) => (!f.source || e.source === f.source) && (!f.status || e.status === f.status))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit);
}
