"use client";

/** 多 Bot 专项会诊与合并后接力条。 */
import Link from "next/link";
import { ArrowUpRight, Send, Users } from "lucide-react";
import { requestBotConsultAction } from "@/app/(app)/orca/actions";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { fmtShort } from "./cockpit-context";
import type { CockpitCtx } from "./cockpit-context";

export function ConsultPanel({ ctx }: { ctx: CockpitCtx }) {
  const { projectBots, runData, consultBotId, setConsultBotId, consultPrompt, setConsultPrompt, execAction, pending, reloadRun, taskId, setViewerSessionId } = ctx;
  return (
    <>
        {(projectBots.length > 0 || runData.consultations.length > 0) && (
          <div className="space-y-3 px-4 py-3.5" data-orca-consult-section>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-ink">
                <Users className="size-3.5 text-ink-3" />
                <span>多 Bot 专项会诊与接力</span>
              </div>
              {runData.canConsult && projectBots.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {projectBots.map((b) => {
                    const active = consultBotId === b.id;
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => setConsultBotId(active ? null : b.id)}
                        data-orca-consult-trigger={b.name}
                        className={cn(
                          "oa-row-hover inline-flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11.5px] transition-colors duration-instant",
                          active
                            ? "border-brand bg-brand text-white"
                            : "border-line bg-panel-soft text-ink-2 hover:border-line-strong hover:text-ink",
                        )}
                      >
                        <span>请 @{b.name} 会诊</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {consultBotId && runData.canConsult && (
              <div className="space-y-2 rounded-[8px] border border-line bg-panel-soft p-3" data-orca-consult-form>
                <div className="text-[12px] font-medium text-ink">
                  向 @{projectBots.find((b) => b.id === consultBotId)?.name} 发起专项会诊
                </div>
                <Textarea
                  rows={2}
                  value={consultPrompt}
                  onChange={(e) => setConsultPrompt(e.target.value)}
                  placeholder="例如：请审阅本任务的交互排版是否符合曜石冷银规范 / 请核对更新文档或起草发行说明…"
                  data-orca-consult-prompt
                />
                <div className="flex justify-end gap-2">
                  <Button size="xs" variant="ghost" onClick={() => setConsultBotId(null)}>
                    取消
                  </Button>
                  <Button
                    size="xs"
                    variant="primary"
                    loading={pending}
                    disabled={!consultPrompt.trim()}
                    onClick={() =>
                      execAction(() => requestBotConsultAction(taskId, { botId: consultBotId, prompt: consultPrompt }), {
                        success: "已发起会诊，稍后会在 Orca 开新话题",
                        onSuccess: () => {
                          setConsultPrompt("");
                          setConsultBotId(null);
                          void reloadRun();
                        },
                      })
                    }
                    data-orca-consult-submit
                  >
                    <Send className="size-3" />
                    发起会诊
                  </Button>
                </div>
              </div>
            )}

            {runData.consultations.length > 0 && (
              <div className="space-y-2" data-orca-consult-reports>
                {runData.consultations.map((c) => (
                  <div key={c.id} className="rounded-[8px] border border-line bg-panel-soft/60 px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                      <span className="font-medium text-ink">{c.title}</span>
                      <div className="flex items-center gap-2">
                        {c.handoff ? (
                          <Link href={c.handoff.href} className="inline-flex items-center gap-0.5 text-link hover:underline" data-orca-handoff-open>
                            打开话题
                            <ArrowUpRight className="size-3" />
                          </Link>
                        ) : c.relatedSessionId && (
                          <button
                            type="button"
                            onClick={() => setViewerSessionId(c.relatedSessionId)}
                            className="text-link hover:underline"
                          >
                            查看会话
                          </button>
                        )}
                        <span className="font-mono text-[11px] tabular-nums text-ink-4" suppressHydrationWarning>{fmtShort(c.createdAt)}</span>
                      </div>
                    </div>
                    {c.handoff?.topicTitle && (
                      <div className="mt-1 break-words text-[12.5px] text-ink-3 [overflow-wrap:anywhere]">话题『{c.handoff.topicTitle}』</div>
                    )}
                    {c.bodyMarkdown && (
                      <div className="mt-1.5 min-w-0 overflow-x-auto break-words text-[13px] text-ink-2 [overflow-wrap:anywhere]">
                        <SimpleMarkdown source={c.bodyMarkdown} compact />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
    </>
  );
}
