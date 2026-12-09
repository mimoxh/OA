"use client";

import { useState } from "react";
import { ExternalLink } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { workerAction } from "@/app/(app)/orca/actions";
import type { WorkerDetail } from "@/lib/orca/v3/dto";
import { fmtDateTime, fmtDuration, fmtRelative, workerStateMeta } from "@/lib/orca/v3/ui-shared";
import { Chip, ErrorRow, LoadingRow, Mono, OrcaLink, StateDot } from "./parts";
import { useOrcaResource } from "./use-orca-resource";
import { OrcaDrawer } from "./orca-drawer";

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="text-[12.5px]">
      <span className="text-ink-4">{label}</span> {children}
    </div>
  );
}

/** 阶段条：派发 → 运行 → 结束，当前阶段高亮。 */
function StageStrip({ stage, settled }: { stage: number; settled: boolean }) {
  const stages = [
    { key: "dispatch", label: "派发" },
    { key: "running", label: "运行" },
    { key: "settled", label: "结束" },
  ];
  return (
    <div className="flex items-center gap-0" data-orca-stage-strip>
      {stages.map((s, i) => {
        const reached = i < stage || (i === stage && true);
        const current = i === stage;
        void settled;
        return (
          <span key={s.key} className="flex items-center">
            {i > 0 && <span className={`mx-1.5 h-px w-6 ${i <= stage ? "bg-line-strong" : "bg-line"}`} />}
            <span className={`inline-flex items-center gap-1 text-[12px] ${current ? "font-medium text-ink" : reached ? "text-ink-3" : "text-ink-4"}`}>
              <Dot color={current ? "blue" : i < stage ? "green" : "gray"} />
              {s.label}
            </span>
          </span>
        );
      })}
    </div>
  );
}

export function WorkerDrawer({ dispatchId, onClose, onMutated }: { dispatchId: string; onClose: () => void; onMutated?: () => void }) {
  const res = useOrcaResource<WorkerDetail>(`/api/orca/workers/${encodeURIComponent(dispatchId)}`, { refreshMs: 10_000 });
  const { run, pending } = useAction();
  const [msg, setMsg] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);

  const w = res.data;
  const meta = w ? workerStateMeta(w.state) : null;

  const act = (action: "stop" | "retry" | "send") => {
    setFeedback(null);
    void run(() => workerAction(dispatchId, action, action === "send" ? { message: msg } : {}), {
      success: action === "stop" ? "已下发停止指令" : action === "retry" ? "已下发重试（沿用原工作区）" : "已发送",
      refresh: false,
      onSuccess: (r) => {
        const rr = r as { hostOffline?: boolean; message?: string } | undefined;
        if (rr?.message) setFeedback(rr.message);
        else if (rr?.hostOffline) setFeedback("主机离线：指令已入队，桥端上线后执行");
        onMutated?.();
        res.refresh();
        if (action === "send") setMsg("");
      },
    });
  };

  const stageIndex = w ? (w.settledAt || w.settled ? 2 : w.startedAt || w.state ? 1 : 0) : 0;

  return (
    <OrcaDrawer open onClose={onClose} title={
      <span className="flex min-w-0 items-center gap-2">
        {meta && <StateDot color={meta.color} />}
        <span className="min-w-0 truncate">{w?.title ?? "Worker"}</span>
      </span>
    }>
      {!w && res.loading && <LoadingRow />}
      {!w && res.error && <ErrorRow error={res.error} onRetry={res.refresh} />}
      {w && meta && (
        <div className="space-y-4" data-orca-worker-drawer>
          <StageStrip stage={stageIndex} settled={w.settled} />
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-2">
            <span className="inline-flex items-center gap-1"><StateDot color={meta.color} />{meta.label}</span>
            {w.stage && <Chip>{w.stage}</Chip>}
            {w.agent && <Mono className="text-[11.5px]">{w.agent}</Mono>}
            {w.crossMachine ? (
              <span className="font-medium text-ink">{w.originInstanceName ?? "?"} → {w.executorInstanceName ?? "?"}</span>
            ) : (
              <span className="text-ink-3">{w.executorInstanceName ?? w.originInstanceName ?? ""}</span>
            )}
            {w.liveness && <span className="text-ink-3">{w.liveness}</span>}
          </div>
          {w.waitingOnHuman && (
            <div className="flex items-center gap-1.5 text-[12.5px] text-ink" data-orca-waiting-human>
              <StateDot color="orange" />
              正在等人回答
            </div>
          )}
          {w.cachedOffline && (
            <div className="text-[12px] text-ink-4">离线缓存 · 数据截至 {fmtRelative(w.cachedAsOf)}</div>
          )}
          {feedback && <div className="text-[12px] text-ink-2" data-orca-action-feedback>{feedback}</div>}
          {res.error && <span className="text-[12px] text-red-700">{res.error}</span>}

          <div className="flex flex-wrap gap-1.5" data-orca-worker-links>
            {w.orcaProjectId && w.workspaceName && (
              <OrcaLink href={`/orca?tab=projects&project=${w.orcaProjectId}`} className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-ink-2 hover:text-ink">
                工作区 {w.workspaceName}
              </OrcaLink>
            )}
            {w.sessionId && (
              <OrcaLink href={`/orca?tab=sessions&session=${w.sessionId}`} className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-ink-2 hover:text-ink">
                会话
              </OrcaLink>
            )}
            {w.item && (
              <OrcaLink href={`/orca?tab=bots&bot=${w.item.botId}&item=${encodeURIComponent(w.item.uid)}`} className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-ink-2 hover:text-ink">
                Item #{w.item.number ?? ""} · {w.item.botName}
              </OrcaLink>
            )}
            {w.task && (
              <OrcaLink href={`/pms/tasks/${w.task.id}`} className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-ink-2 hover:text-ink">
                <Mono className="text-[10.5px]">{w.task.code}</Mono> {w.task.title}
              </OrcaLink>
            )}
            {w.prUrl && (
              <a href={w.prUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-ink-2 hover:text-ink">
                PR <ExternalLink className="size-3" strokeWidth={1.75} />
              </a>
            )}
          </div>

          <div className="grid grid-cols-2 gap-x-4 gap-y-1.5">
            {w.projectName && <InfoRow label="项目">{w.projectName}</InfoRow>}
            {w.durationMs != null && <InfoRow label="时长"><Mono className="text-[11.5px]">{fmtDuration(w.durationMs)}</Mono></InfoRow>}
            {w.startedAt && <InfoRow label="开始">{fmtDateTime(w.startedAt)}</InfoRow>}
            {w.settledAt && <InfoRow label="结束">{fmtDateTime(w.settledAt)}</InfoRow>}
            <InfoRow label="更新">{fmtRelative(w.updatedAt)}</InfoRow>
          </div>

          {w.activity && (
            <div>
              <div className="mb-1 text-[11.5px] font-medium uppercase tracking-wide text-ink-4">当前活动</div>
              <div className="text-[12.5px] text-ink-2">{w.activity}</div>
            </div>
          )}
          {w.lastSaid && (
            <div>
              <div className="mb-1 text-[11.5px] font-medium uppercase tracking-wide text-ink-4">输出尾部</div>
              <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-[8px] border border-line bg-canvas p-2.5 font-mono text-[11px] leading-relaxed text-ink-2">{w.lastSaid}</pre>
            </div>
          )}
          {w.outputCursor && <div className="text-[11.5px] text-ink-4">输出游标：{w.outputCursor}</div>}

          {w.retryChain.length > 1 && (
            <div>
              <div className="mb-1 text-[11.5px] font-medium uppercase tracking-wide text-ink-4">重试链</div>
              <div className="flex flex-wrap items-center gap-1.5 text-[12px] text-ink-3">
                {w.retryChain.map((d, i) => (
                  <span key={d} className="inline-flex items-center gap-1.5">
                    {i > 0 && <span className="text-ink-4">→</span>}
                    {d === dispatchId ? (
                      <Mono className="text-ink">{d.slice(0, 8)}</Mono>
                    ) : (
                      <OrcaLink href={`/orca?tab=runs&worker=${encodeURIComponent(d)}`} className="underline-offset-2 hover:underline">
                        <Mono>{d.slice(0, 8)}</Mono>
                      </OrcaLink>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2 border-t border-line pt-3">
            <div className="flex flex-wrap items-center gap-2">
              {w.canStop && (
                <ConfirmButton size="sm" danger title="停止 Worker" description="确认停止这个 Worker？" onConfirm={() => act("stop")}>停止 Worker</ConfirmButton>
              )}
              {w.canRetry && <Button size="sm" loading={pending} onClick={() => act("retry")}>沿用原工作区重试</Button>}
            </div>
            {w.canSend && (
              <div className="space-y-1.5">
                <Textarea
                  rows={2}
                  value={msg}
                  onChange={(e) => setMsg(e.target.value)}
                  placeholder={w.settled ? "向已结束 Worker 追加指令…" : "向 Worker 追加指令…"}
                  className="text-[12.5px]"
                />
                <Button size="sm" disabled={!msg.trim()} loading={pending} onClick={() => act("send")}>发送指令</Button>
              </div>
            )}
          </div>
        </div>
      )}
    </OrcaDrawer>
  );
}
