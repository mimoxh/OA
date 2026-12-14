"use client";

import { useState } from "react";
import { Check, ExternalLink } from "lucide-react";
import {
  approvePlanAndDevelopAction,
  replyOrcaBotItemAction,
  replyTaskBotItemAction,
  submitPlanFeedbackAction,
} from "@/app/(app)/orca/actions";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAction } from "@/components/ui/use-action";
import { DecisionCard, type DecisionSubmitResult } from "@/components/orca/decision-card";
import type { OrcaAttentionItem, OrcaOverviewDTO } from "@/lib/orca/v3/dto";
import type { DecisionSet } from "@/lib/orca/v3/decision";
import { orcaBotChatHref, fmtRelative } from "@/lib/orca/v3/ui-shared";
import { Chip, ErrorRow, LoadingRow, Mono, OrcaLink, SectionTitle } from "./parts";

const SOURCE_ORDER: { key: "bot_item" | "oa_task"; label: string }[] = [
  { key: "bot_item", label: "Bot 待拍板" },
  { key: "oa_task", label: "OA 任务" },
];

function extractResult(r: { ok: boolean; error?: string; code?: string; data?: unknown }): DecisionSubmitResult {
  if (r.ok) {
    const d = r.data as { hostOffline?: boolean } | undefined;
    return { ok: true, hostOffline: d?.hostOffline === true };
  }
  return { ok: false, code: r.code, error: r.error };
}

function defaultDecisionForItem(item: OrcaAttentionItem): DecisionSet {
  const existing = item.botItem?.decision ?? item.oaTask?.decision ?? null;
  if (existing) {
    if (!existing.context && item.oaTask?.planSummary) {
      return { ...existing, context: item.oaTask.planSummary };
    }
    return existing;
  }
  return {
    eventId: null,
    context: item.oaTask?.planSummary ?? item.detail ?? "",
    questions: [],
  };
}

function AttentionRow({ item, onMutated }: { item: OrcaAttentionItem; onMutated: () => void }) {
  const { run, pending } = useAction();
  const [planDone, setPlanDone] = useState<string | null>(null);

  // 待合并 PR：保持简洁一行，主操作「去合并」跳转任务页
  if (item.source === "oa_task" && item.kind === "pr_ready") {
    return (
      <div
        className="oa-row-hover flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
        data-orca-attention-item
        data-orca-attention-source="oa_task"
        data-orca-attention-kind="pr_ready"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Dot color="purple" className="shrink-0" />
          <span className="shrink-0 text-[12px] text-ink-3">待合并 PR</span>
          {item.linkedTask && (
            <Mono className="shrink-0 text-[12px] text-ink-3">{item.linkedTask.taskCode}</Mono>
          )}
          <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">{item.title}</span>
          {item.projectName && <Chip className="hidden sm:inline-flex">{item.projectName}</Chip>}
          <Mono className="hidden text-[11.5px] text-ink-4 sm:inline">{fmtRelative(item.createdAt)}</Mono>
        </div>
        {item.href && (
          <OrcaLink
            href={item.href}
            className="oa-btn-keycap inline-flex h-7 shrink-0 items-center rounded-[6px] px-2.5 text-[12.5px] font-medium text-ink"
            data-orca-pr-merge-link
          >
            去合并
          </OrcaLink>
        )}
      </div>
    );
  }

  // OA 规划类任务待确认方案（PLAN_FIRST）：完整 DecisionCard + 「按反馈重新规划」「确认方案并开发」
  if (item.source === "oa_task" && item.oaTask && item.oaTask.mode === "plan") {
    const oaTask = item.oaTask;
    const decision = defaultDecisionForItem(item);
    const initialPicks: Record<string, string[]> = {};
    for (const q of decision.questions) {
      const rec = q.options.filter((o) => o.recommended).map((o) => o.label);
      if (rec.length > 0) initialPicks[q.id] = q.multi ? rec : [rec[0]];
    }

    const toPlanPayload = (picks: Record<string, string[]>, note: string) => ({
      answers: decision.questions.map((q) => ({
        questionId: q.id,
        selected: picks[q.id] ?? [],
        note: null,
      })),
      extraFeedback: note || null,
    });

    return (
      <div
        className="px-4 py-3.5"
        data-orca-attention-item
        data-orca-attention-source="oa_task"
        data-orca-attention-mode="plan"
      >
        <DecisionCard
          decision={decision}
          title={item.title}
          canAnswer={oaTask.canDecide}
          answeredSummary={planDone}
          initialPicks={initialPicks}
          hideDefaultSubmit
          meta={
            <>
              <span className="text-ink-3">待确认方案</span>
              <OrcaLink href={`/pms/tasks/${oaTask.taskId}`} className="font-mono text-[12px] tabular-nums text-ink-2 hover:text-ink hover:underline">
                {oaTask.taskCode}
              </OrcaLink>
              {item.projectName && <Chip>{item.projectName}</Chip>}
              <Mono className="text-[11.5px] text-ink-4">{fmtRelative(item.createdAt)}</Mono>
            </>
          }
          extraActions={({ picks, note, busy }) => (
            <>
              <OrcaLink
                href={`/pms/tasks/${oaTask.taskId}`}
                className="text-[12px] text-ink-3 underline-offset-2 hover:text-ink hover:underline"
              >
                任务详情
              </OrcaLink>
              <Button
                size="sm"
                variant="default"
                loading={pending || busy}
                onClick={() =>
                  void run(() => submitPlanFeedbackAction(oaTask.taskId, toPlanPayload(picks, note)), {
                    success: "已提交反馈，正在按反馈重新规划",
                    refresh: false,
                    onSuccess: () => {
                      setPlanDone("已提交按反馈重新规划");
                      onMutated();
                    },
                  })
                }
                data-orca-overview-plan-feedback
              >
                按反馈重新规划
              </Button>
              <Button
                size="sm"
                variant="primary"
                loading={pending || busy}
                onClick={() =>
                  void run(() => approvePlanAndDevelopAction(oaTask.taskId, toPlanPayload(picks, note)), {
                    success: "已确认方案并启动开发",
                    refresh: false,
                    onSuccess: () => {
                      setPlanDone("已确认方案并启动开发");
                      onMutated();
                    },
                  })
                }
                data-orca-overview-plan-approve
              >
                <Check className="size-3.5" />
                确认方案并开发
              </Button>
            </>
          )}
        />
      </div>
    );
  }

  // BOT_LED 合并卡（source === "oa_task", mode === "bot_led"）或独立 Bot 待拍板事项（source === "bot_item"）
  const isMergedBotLed = item.source === "oa_task" && item.oaTask?.mode === "bot_led";
  const decision = defaultDecisionForItem(item);
  const botMeta = item.oaTask?.botItem ?? item.botItem ?? null;
  const replyState = botMeta?.replyState ?? null;
  const chatSessionId = botMeta?.chatSessionId ?? null;
  const sessionHref =
    chatSessionId && botMeta?.botId
      ? orcaBotChatHref(botMeta.botId, { session: chatSessionId, item: botMeta.uid })
      : botMeta?.botId
        ? orcaBotChatHref(botMeta.botId, { item: botMeta.uid })
        : item.href ?? null;
  const canAnswer = isMergedBotLed ? Boolean(item.oaTask?.canDecide) : Boolean(item.botItem?.botId);

  const handleSubmit = async (payload: { picks: Record<string, string[]>; note: string }): Promise<DecisionSubmitResult> => {
    if (isMergedBotLed && item.oaTask) {
      const bi = item.oaTask.botItem;
      const r = await run(
        () =>
          replyTaskBotItemAction(item.oaTask!.taskId, {
            ...(bi ? { ...(bi.botId ? { botId: bi.botId } : {}), itemUid: bi.uid } : {}),
            version: bi?.version ?? item.oaTask!.version,
            eventId: decision.eventId,
            picks: payload.picks,
            note: payload.note || undefined,
          }),
        { refresh: false },
      );
      return extractResult(r);
    }

    if (!item.botItem?.botId) return { ok: false, error: "缺少事项标识" };
    const bi = item.botItem;
    const botId = bi.botId;
    if (!botId) return { ok: false, error: "缺少事项标识" };
    const r = await run(
      () =>
        replyOrcaBotItemAction({
          botId,
          itemUid: bi.uid,
          ...(bi.number != null ? { itemNumber: bi.number } : {}),
          version: bi.version,
          eventId: decision.eventId,
          picks: payload.picks,
          note: payload.note || undefined,
        }),
      { refresh: false },
    );
    return extractResult(r);
  };

  return (
    <div
      className="px-4 py-3.5"
      data-orca-attention-item
      data-orca-attention-source={item.source}
    >
      <DecisionCard
        decision={decision}
        title={item.title}
        canAnswer={canAnswer}
        replyState={replyState}
        sessionHref={sessionHref}
        onSubmit={handleSubmit}
        onRefresh={onMutated}
        meta={
          <>
            {botMeta && (botMeta.botName || botMeta.number != null) && (
              <span className="text-ink-2">
                {botMeta.botName}
                {botMeta.number != null && <Mono className="ml-1 text-[11.5px] text-ink-3">#{botMeta.number}</Mono>}
              </span>
            )}
            {item.linkedTask && (
              <OrcaLink
                href={item.linkedTask.href}
                className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 font-mono text-[11.5px] tabular-nums text-ink-2 hover:text-ink hover:underline"
              >
                {item.linkedTask.taskCode}
              </OrcaLink>
            )}
            {item.projectName && <Chip>{item.projectName}</Chip>}
            <Mono className="text-[11.5px] text-ink-4">{fmtRelative(item.createdAt)}</Mono>
          </>
        }
      />
    </div>
  );
}

export function OverviewView({
  overview,
  loading,
  error,
  onRetry,
  onMutated,
}: {
  overview: OrcaOverviewDTO | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onMutated: () => void;
}) {
  if (!overview && loading) return <LoadingRow />;
  if (!overview && error) return <ErrorRow error={error} onRetry={onRetry} />;
  if (!overview) return null;

  const attention = overview.attention;
  const groups = SOURCE_ORDER.map((g) => ({ ...g, items: attention.filter((a) => a.source === g.key) })).filter((g) => g.items.length);

  return (
    <div className="space-y-8" data-orca-overview>
      <section>
        <SectionTitle>需要处理</SectionTitle>
        {attention.length === 0 ? (
          <div className="flex items-center gap-2 py-3 text-[13px] text-ink-2" data-orca-all-ready>
            <Dot color="green" />
            全部就绪，暂无需要拍板的事项
          </div>
        ) : (
          <div className="space-y-4">
            {groups.map((g) => (
              <div key={g.key}>
                <div className="mb-1.5 text-[12px] font-medium text-ink-3">
                  {g.label} <Mono className="text-ink-4">{g.items.length}</Mono>
                </div>
                <div className="divide-y divide-line rounded-[9px] border border-line">
                  {g.items.map((item) => (
                    <AttentionRow key={item.id} item={item} onMutated={onMutated} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section>
        <SectionTitle>进行中</SectionTitle>
        {overview.activeBotChats.length === 0 && overview.activeAgents.length === 0 ? (
          <div className="py-2 text-[12.5px] text-ink-4">当前没有活跃会话或 Agent</div>
        ) : (
          <div className="divide-y divide-line rounded-[9px] border border-line">
            {overview.activeBotChats.map((c) => (
              <OrcaLink key={c.sessionId} href={c.href} className="oa-row-hover flex items-center gap-3 px-3.5 py-2.5">
                <Dot color="blue" />
                <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">{c.title}</span>
                {c.botName && <span className="text-[12px] text-ink-3">{c.botName}</span>}
                <Mono className="text-[11.5px] text-ink-4">{fmtRelative(c.lastActivityAt)}</Mono>
              </OrcaLink>
            ))}
            {overview.activeAgents.map((a, i) => {
              const aa = a as { workspaceKey: string; workspaceName: string; branch: string | null; agent: string | null; state: string | null; tool?: string | null; lastSaid?: string | null; instanceName: string; projectName: string | null; orcaProjectId?: string | null; sessionId?: string | null };
              const href = aa.sessionId ? `/orca?tab=overview&session=${aa.sessionId}` : aa.orcaProjectId ? `/orca?tab=projects&project=${aa.orcaProjectId}` : "/orca?tab=projects";
              return (
                <OrcaLink key={`${aa.workspaceKey}-${i}`} href={href} className="oa-row-hover flex items-center gap-3 px-3.5 py-2.5">
                  <Dot color="blue" />
                  <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">
                    {aa.projectName ? `${aa.projectName} › ` : ""}{aa.workspaceName}
                    {aa.branch && <Mono className="ml-1 text-[11.5px] text-ink-3">({aa.branch})</Mono>}
                  </span>
                  {aa.agent && <Mono className="text-[11.5px] text-ink-3">{aa.agent}</Mono>}
                  {aa.tool && <span className="text-[11.5px] text-ink-3">{aa.tool}</span>}
                  {aa.lastSaid && <span className="hidden max-w-[240px] truncate text-[12px] text-ink-4 md:inline">{aa.lastSaid}</span>}
                  <span className="text-[12px] text-ink-3">{aa.instanceName}</span>
                </OrcaLink>
              );
            })}
          </div>
        )}
      </section>

      <section>
        <SectionTitle>最近 24 小时完成</SectionTitle>
        {overview.recentDone.length === 0 ? (
          <div className="py-2 text-[12.5px] text-ink-4">最近 24 小时暂无完成记录</div>
        ) : (
          <div className="divide-y divide-line rounded-[9px] border border-line">
            {overview.recentDone.map((row, i) => {
              const r = row as { kind: string; dispatchId?: string; uid?: string; botId?: string; title?: string | null; summary?: string | null; prUrl?: string | null; settledAt?: string | null; at?: string; botName?: string; number?: number | null };
              const href = r.botId && r.uid ? orcaBotChatHref(r.botId, { item: r.uid }) : "/orca?tab=overview";
              return (
                <div key={`${r.kind}-${r.dispatchId ?? r.uid ?? i}`} className="oa-row-hover flex items-center gap-3 px-3.5 py-2.5">
                  <Dot color={r.kind === "item" ? "purple" : "green"} />
                  <OrcaLink href={href} className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] text-ink">{r.title ?? "—"}</span>
                    {r.summary && <span className="mt-0.5 line-clamp-2 block text-[12px] text-ink-3">{r.summary}</span>}
                  </OrcaLink>
                  {r.botName && <span className="text-[12px] text-ink-3">{r.botName}</span>}
                  {r.prUrl && (
                    <a href={r.prUrl} target="_blank" rel="noreferrer" className="shrink-0 text-ink-3 hover:text-ink" onClick={(e) => e.stopPropagation()}>
                      <ExternalLink className="size-3.5" strokeWidth={1.75} />
                    </a>
                  )}
                  <Mono className="text-[11.5px] text-ink-4">{fmtRelative(r.settledAt ?? r.at ?? null)}</Mono>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
