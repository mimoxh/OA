"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Bot, Check, FolderGit2, GitBranch, Inbox, MessageSquareText, Star } from "lucide-react";
import {
  approvePlanAndDevelopAction,
  replyTaskBotItemAction,
  submitPlanFeedbackAction,
} from "@/app/(app)/orca/actions";
import { BOT_ROLE_META, type MemberBoundProjectCardDTO } from "@/lib/orca/types";
import type { OrcaAttentionItem, OrcaOverviewDTO } from "@/lib/orca/v3/dto";
import type { DecisionSet } from "@/lib/orca/v3/decision";
import { PROJECT_STATUS } from "@/lib/labels";
import { DecisionCard, type DecisionSubmitResult } from "@/components/orca/decision-card";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { SpotlightSurface } from "@/components/ui/spotlight";
import { useAction } from "@/components/ui/use-action";
import { OrcaNodeAccessDialog } from "@/components/settings/orca-node-access-dialog";

function fmtTime(iso: string | null) {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 16);
}

function Dot({ color }: { color: "green" | "gray" | "orange" | "teal" | "purple" }) {
  const cls = {
    green: "bg-[var(--dot-teal)]",
    gray: "bg-[var(--dot-gray)]",
    orange: "bg-[var(--dot-amber)]",
    teal: "bg-[var(--dot-teal)]",
    purple: "bg-[var(--dot-violet)]",
  }[color];
  return <span className={`inline-block size-[7px] shrink-0 rounded-full ${cls}`} />;
}

function MemberAttentionRow({ item }: { item: OrcaAttentionItem }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [planDone, setPlanDone] = useState<string | null>(null);

  if (item.source === "oa_task" && item.kind === "pr_ready") {
    return (
      <div className="oa-row-hover flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Dot color="purple" />
          <span className="shrink-0 text-[12px] text-ink-3">待合并 PR</span>
          {item.linkedTask && (
            <span className="shrink-0 font-mono text-[12px] tabular-nums text-ink-3">{item.linkedTask.taskCode}</span>
          )}
          <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">{item.title}</span>
          {item.projectName && <span className="hidden text-[12px] text-ink-3 sm:inline">{item.projectName}</span>}
        </div>
        {item.href && (
          <Link
            href={item.href}
            className="oa-btn-keycap inline-flex h-7 shrink-0 items-center rounded-[6px] px-2.5 text-[12.5px] font-medium text-ink"
          >
            去合并
          </Link>
        )}
      </div>
    );
  }

  const decision: DecisionSet | null =
    item.oaTask?.decision ??
    item.botItem?.decision ??
    (item.oaTask?.planSummary ? { eventId: null, context: item.oaTask.planSummary, questions: [] } : null);

  if (!decision) {
    return (
      <Link href={item.href!} className="oa-row-hover flex items-center gap-2.5 px-3.5 py-2.5">
        <Dot color={item.severity === "warning" ? "orange" : "teal"} />
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{item.title}</span>
        {item.projectName && <span className="hidden text-[12px] text-ink-3 sm:inline">{item.projectName}</span>}
        <span className="text-[11.5px] text-ink-4">
          {item.source === "bot_item" ? "Bot 待拍板" : "待确认方案"}
        </span>
      </Link>
    );
  }

  if (item.source === "oa_task" && item.oaTask && item.oaTask.mode === "plan") {
    const oaTask = item.oaTask;
    const set: DecisionSet = !decision.context && oaTask.planSummary ? { ...decision, context: oaTask.planSummary } : decision;
    const initialPicks: Record<string, string[]> = {};
    for (const q of set.questions) {
      const rec = q.options.filter((o) => o.recommended).map((o) => o.label);
      if (rec.length > 0) initialPicks[q.id] = q.multi ? rec : [rec[0]];
    }
    const toPayload = (picks: Record<string, string[]>, note: string) => ({
      answers: set.questions.map((q) => ({ questionId: q.id, selected: picks[q.id] ?? [], note: null })),
      extraFeedback: note || null,
    });
    return (
      <div className="px-4 py-3.5">
        <DecisionCard
          decision={set}
          title={item.title}
          canAnswer={oaTask.canDecide}
          answeredSummary={planDone}
          initialPicks={initialPicks}
          hideDefaultSubmit
          meta={
            <>
              <span className="text-ink-3">待确认方案</span>
              <Link href={`/pms/tasks/${oaTask.taskId}`} className="font-mono text-[12px] tabular-nums text-ink-2 hover:underline">
                {oaTask.taskCode}
              </Link>
              {item.projectName && <span className="text-ink-3">{item.projectName}</span>}
            </>
          }
          extraActions={({ picks, note, busy }) => (
            <>
              <Button
                size="sm"
                variant="default"
                loading={pending || busy}
                onClick={() =>
                  void run(() => submitPlanFeedbackAction(oaTask.taskId, toPayload(picks, note)), {
                    success: "已提交反馈，正在按反馈重新规划",
                    onSuccess: () => {
                      setPlanDone("已提交按反馈重新规划");
                      router.refresh();
                    },
                  })
                }
              >
                按反馈重新规划
              </Button>
              <Button
                size="sm"
                variant="primary"
                loading={pending || busy}
                onClick={() =>
                  void run(() => approvePlanAndDevelopAction(oaTask.taskId, toPayload(picks, note)), {
                    success: "已确认方案并启动开发",
                    onSuccess: () => {
                      setPlanDone("已确认方案并启动开发");
                      router.refresh();
                    },
                  })
                }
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

  // BOT_LED 或关联任务的 Bot 待拍板：成员仅在具备拍板权（任务创建人/项目管理员/独立任务负责人）时可提交，其余只读
  const botMeta = item.oaTask?.botItem ?? item.botItem ?? null;
  const canAnswer = Boolean(item.oaTask?.canDecide ?? item.linkedTask?.canDecide) && (!!botMeta?.botId || !!item.oaTask);
  const taskId = item.oaTask?.taskId ?? item.linkedTask?.taskId ?? null;

  const handleSubmit = async (payload: { picks: Record<string, string[]>; note: string }): Promise<DecisionSubmitResult> => {
    const botId = botMeta?.botId;
    if (!taskId || !botMeta || (!botId && !item.oaTask)) return { ok: false, error: "仅可通过关联任务拍板" };
    const r = await run(
      () =>
        replyTaskBotItemAction(taskId, {
          ...(botId ? { botId } : {}),
          itemUid: botMeta.uid,
          version: botMeta.version,
          eventId: decision.eventId,
          picks: payload.picks,
          note: payload.note || undefined,
        }),
      { refresh: false },
    );
    if (r.ok) {
      const d = r.data as { hostOffline?: boolean } | undefined;
      router.refresh();
      return { ok: true, hostOffline: d?.hostOffline === true };
    }
    return { ok: false, code: r.code, error: r.error };
  };

  return (
    <div className="px-4 py-3.5">
      <DecisionCard
        decision={decision}
        title={item.title}
        canAnswer={canAnswer}
        replyState={botMeta?.replyState ?? null}
        onSubmit={canAnswer ? handleSubmit : undefined}
        onRefresh={() => router.refresh()}
        meta={
          <>
            {botMeta && (botMeta.botName || botMeta.number != null) && (
              <span className="text-ink-2">
                {botMeta.botName}
                {botMeta.number != null && <span className="ml-1 font-mono text-[11.5px] tabular-nums text-ink-3">#{botMeta.number}</span>}
              </span>
            )}
            {item.linkedTask && (
              <Link href={item.linkedTask.href} className="font-mono text-[12px] tabular-nums text-ink-2 hover:underline">
                {item.linkedTask.taskCode}
              </Link>
            )}
            {item.projectName && <span className="text-ink-3">{item.projectName}</span>}
          </>
        }
      />
    </div>
  );
}

/**
 * 普通项目成员（仅具备 orca:view，无 orca:admin）进入 /orca 时看到的视图：
 * 仅展示本人有权访问且已绑定 Orca 的 OA 开发项目快捷卡片，绝不渲染配对节点、原始仓库池、localPath、
 * 原始 Bot 池、Bot 全局 Items 或未共享私人会话；深链一律指向 /pms，绝不指向 /orca?tab=… 管理端。
 */
export function OrcaMemberHub({ projects, overview }: { projects: MemberBoundProjectCardDTO[]; overview?: OrcaOverviewDTO | null }) {
  const counts = overview?.counts;
  const attention = (overview?.attention ?? []).filter((a) => a.href && !a.href.startsWith("/orca"));
  const myAttention = attention.filter((a) => a.source === "oa_task" || a.source === "bot_item");

  return (
    <>
      <TopBar crumbs={[{ label: "Orca 研发项目" }]} mobileTitle="Orca 研发" />
      <Page wide>
        <PageHeader
          icon={<GitBranch strokeWidth={1.75} />}
          title="我参与的 Orca 研发项目"
          description="以下为当前账号有权访问且已关联 Orca 仓库的 OA 开发项目，点击可进入项目的「代码与 Orca」研发面板。"
          actions={<OrcaNodeAccessDialog triggerLabel="接入我的节点" />}
        />

        {counts && (
          <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-3" data-orca-member-strip>
            <span>我的项目 <span className="font-mono tabular-nums text-ink">{projects.length}</span></span>
            <span className="text-line-strong">·</span>
            <span>已共享会话 <span className="font-mono tabular-nums text-ink">{counts.sessions}</span></span>
            <span className="text-line-strong">·</span>
            <span>需要我处理 <span className="font-mono tabular-nums text-ink">{myAttention.length}</span></span>
          </div>
        )}

        {myAttention.length > 0 && (
          <div className="mb-5" data-orca-member-attention>
            <div className="mb-1.5 flex items-center gap-1.5 text-[12.5px] font-medium text-ink-2">
              <Inbox className="size-3.5 text-ink-3" />
              需要我处理
            </div>
            <div className="divide-y divide-line rounded-[9px] border border-line">
              {myAttention.map((a) => (
                <MemberAttentionRow key={a.id} item={a} />
              ))}
            </div>
          </div>
        )}

        {projects.length === 0 ? (
          <EmptyState
            icon={<FolderGit2 strokeWidth={1.6} />}
            title="暂无已绑定 Orca 的可见项目"
            description="当你参与的 OA 开发项目由管理员绑定 Orca 仓库后，将自动出现在这里。"
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3" data-orca-member-hub>
            {projects.map((p) => (
              <SpotlightSurface key={p.projectId} className="flex flex-col justify-between rounded-[10px] border border-line bg-canvas p-4">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <Link href={`/pms/projects/${p.projectId}?view=orca`} className="group min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[12px] tabular-nums text-ink-3">{p.code}</span>
                        <StatusBadge map={PROJECT_STATUS} value={p.status as keyof typeof PROJECT_STATUS} />
                      </div>
                      <h3 className="mt-1 truncate text-[16px] font-semibold text-ink group-hover:underline">{p.name}</h3>
                    </Link>
                    <Link
                      href={`/pms/projects/${p.projectId}?view=orca`}
                      className="inline-flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-ink-2 hover:text-ink"
                    >
                      进入
                      <ArrowRight className="size-3.5" />
                    </Link>
                  </div>

                  {/* v3 逻辑项目摘要：一行 <remote.summary> + 主机点 + 分支（零路径） */}
                  <div className="mt-3 space-y-1.5 border-t border-line pt-3">
                    {(p.logical ?? []).map((lp, i) => (
                      <div key={i} className="text-[12.5px]">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="min-w-0 truncate text-ink">{lp.displayName}</span>
                          {lp.remoteSummary && <span className="truncate font-mono text-[11px] text-ink-3">{lp.remoteSummary}</span>}
                          {lp.branch && <span className="break-all font-mono text-[11px] text-ink-3">{lp.branch}</span>}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                          {lp.hosts.map((h, hi) => (
                            <span key={hi} className="inline-flex items-center gap-1 text-[11.5px] text-ink-3">
                              <Dot color={!h.online ? "gray" : h.ready ? "green" : "orange"} />
                              {h.instanceName}
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                    {(p.logical ?? []).length === 0 && p.repos.map((r) => (
                      <div key={r.id} className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                        <span className="inline-flex items-center gap-1 text-ink-2">
                          <Dot color={r.hostOnline ? "green" : "gray"} />
                          {r.displayName}
                        </span>
                        {r.currentBranch && <code className="font-mono text-[11px] text-ink-3">@{r.currentBranch}</code>}
                        {r.hostLabel && <span className="ml-auto font-mono text-[11px] text-ink-3">{r.hostLabel}</span>}
                      </div>
                    ))}
                  </div>

                  {/* 挂载的专职 Bot 团队 */}
                  {p.bots.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {p.bots.map((b) => (
                        <span
                          key={b.id}
                          className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-panel-soft px-2 py-0.5 text-[11.5px] text-ink-2"
                        >
                          <Bot className="size-3 text-ink-4" />
                          <span>{b.name}</span>
                          {b.isPrimary && <Star className="size-2.5 fill-current text-[var(--dot-violet)]" />}
                          <span className="text-ink-4">· {BOT_ROLE_META[b.roleTag].label}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-line pt-2.5 text-[12px] text-ink-3">
                  <span className="inline-flex items-center gap-1">
                    <MessageSquareText className="size-3.5 text-ink-4" />
                    已共享会话 <span className="font-mono font-medium tabular-nums text-ink">{p.sharedSessionCount}</span>
                  </span>
                  <span className="font-mono text-[11.5px] tabular-nums text-ink-4">同步 {fmtTime(p.lastSyncedAt)}</span>
                </div>
              </SpotlightSurface>
            ))}
          </div>
        )}
      </Page>
    </>
  );
}
