"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Link2, Unlink } from "lucide-react";
import { bindLogicalProjectAction, unbindRepoFromProjectAction } from "@/app/(app)/orca/actions";
import type { ProjectOrcaSummaryDTO } from "@/lib/orca/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";

function Dot({ color }: { color: "green" | "gray" | "orange" }) {
  const cls = { green: "bg-[var(--dot-green)]", gray: "bg-[var(--dot-gray)]", orange: "bg-[var(--dot-orange)]" }[color];
  return <span className={`inline-block size-[7px] shrink-0 rounded-full ${cls}`} />;
}

/** 管理项目绑定的 v3 逻辑项目（bind/unbind 均走逻辑项目；legacy 原始仓库池选择器已移除）。 */
export function ManageProjectReposDialog({
  projectId,
  summary,
}: {
  projectId: string;
  summary: ProjectOrcaSummaryDTO;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);

  const boundRefIds = useMemo(
    () => new Set((summary.logicalProjects ?? []).map((lp) => lp.orcaProjectId)),
    [summary.logicalProjects],
  );
  const available = useMemo(
    () => (summary.availableLogicalProjects ?? []).filter((lp) => !boundRefIds.has(lp.id)),
    [summary.availableLogicalProjects, boundRefIds],
  );

  const bind = (lp: { id: string; setups: { id: string; ready: boolean }[] }) => {
    const setup = lp.setups.find((st) => st.ready) ?? lp.setups[0];
    if (!setup) return;
    void run(() => bindLogicalProjectAction(lp.id, { mode: "bind", oaProjectId: projectId, defaultHostSetupId: setup.id, workMode: "WORKER_DIRECT" }), {
      success: "已绑定逻辑项目",
      onSuccess: () => router.refresh(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="xs" variant="default" data-project-orca-manage-repos>
          <Link2 className="size-3" />
          管理绑定仓库
        </Button>
      </DialogTrigger>
      <DialogContent size="md" title="管理本项目绑定的 Orca 逻辑项目" description="逻辑项目可跨多主机存在多个检出；绑定后按研发策略自动优选或固定主机派发。">
        <div className="space-y-4 py-1">
          {(summary.logicalProjects ?? []).length > 0 && (
            <div className="divide-y divide-line overflow-hidden rounded-[8px] border border-line">
              {(summary.logicalProjects ?? []).map((lp) => {
                const binding = summary.bindings.find((b) => b.orcaProjectRefId === lp.orcaProjectId);
                return (
                  <div key={lp.orcaProjectId} className="oa-row-hover flex items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
                        <span className="truncate">{lp.displayName}</span>
                        {binding?.isPrimary && <span className="text-[11.5px] text-ink-3">主仓</span>}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-ink-3">
                        {lp.remote.summary && <span className="truncate font-mono text-[11px]">{lp.remote.summary}</span>}
                        {lp.checkouts.map((c) => (
                          <span key={c.setupId} className="inline-flex items-center gap-1">
                            <Dot color={!c.instanceOnline ? "gray" : c.ready ? "green" : "orange"} />
                            {c.instanceName}
                          </span>
                        ))}
                      </div>
                    </div>
                    {binding && (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={pending}
                        onClick={() => run(() => unbindRepoFromProjectAction(projectId, binding.repo.id), { success: "已解绑仓库", onSuccess: () => router.refresh() })}
                      >
                        <Unlink className="size-3" />
                        解绑
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="border-t border-line pt-3">
            <div className="mb-1.5 text-[12.5px] font-medium text-ink-2">可绑定的逻辑项目</div>
            {available.length === 0 ? (
              <div className="rounded-[8px] border border-dashed border-line-strong py-4 text-center text-[12.5px] text-ink-3">
                所有已发现的 Orca 逻辑项目均已绑定到此项目。
              </div>
            ) : (
              <div className="divide-y divide-line overflow-hidden rounded-[8px] border border-line">
                {available.map((lp) => (
                  <div key={lp.id} className="oa-row-hover flex items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate text-[13.5px] font-medium text-ink">{lp.displayName}</div>
                      <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-ink-3">
                        {lp.remoteSummary && <span className="truncate font-mono text-[11px]">{lp.remoteSummary}</span>}
                        {lp.setups.map((st) => (
                          <span key={st.id} className="inline-flex items-center gap-1">
                            <Dot color={st.ready ? "green" : "orange"} />
                            {st.instanceName}
                          </span>
                        ))}
                      </div>
                    </div>
                    <Button size="xs" variant="default" loading={pending} onClick={() => bind(lp)} data-bind-logical={lp.displayName}>
                      绑定
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
