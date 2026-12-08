"use client";

import { useState } from "react";
import Link from "next/link";
import { Link2, Unlink } from "lucide-react";
import { bindRepoToProjectAction, unbindRepoFromProjectAction } from "@/app/(app)/orca/actions";
import type { AdminRepoDTO } from "@/lib/orca/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";

export type ProjectOption = { id: string; code: string; name: string };

export function BindRepoDialog({
  repo,
  projects,
  trigger,
}: {
  repo: AdminRepoDTO;
  projects: ProjectOption[];
  trigger?: React.ReactNode;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [targetBranch, setTargetBranch] = useState(repo.defaultBranch || repo.currentBranch || "main");
  const [isPrimary, setIsPrimary] = useState(true);

  const boundIds = new Set(repo.bindings.map((b) => b.projectId));
  const available = projects.filter((p) => !boundIds.has(p.id));

  const bind = () => {
    if (!projectId) return;
    void run(() => bindRepoToProjectAction({ projectId, repoId: repo.id, targetBranch: targetBranch.trim() || null, isPrimary }), {
      success: "已绑定到 OA 项目",
      onSuccess: () => {
        setProjectId("");
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setProjectId(available[0]?.id ?? "");
          setTargetBranch(repo.defaultBranch || repo.currentBranch || "main");
          setIsPrimary(true);
        }
      }}
    >
      <DialogTrigger asChild>
        {trigger ?? (
          <Button variant="default" size="xs">
            <Link2 className="size-3.5" />
            {repo.bindings.length > 0 ? "管理绑定" : "绑定现有项目"}
          </Button>
        )}
      </DialogTrigger>
      <DialogContent
        size="md"
        title={`仓库绑定管理 · ${repo.displayName}`}
        description="支持将同一仓库关联至现有 OA 开发项目，或一个开发项目挂载多个仓库。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>关闭</Button>
            {available.length > 0 && (
              <Button variant="primary" loading={pending} disabled={!projectId} onClick={bind}>
                添加绑定
              </Button>
            )}
          </>
        }
      >
        <div className="space-y-4 py-1">
          {repo.bindings.length > 0 && (
            <div>
              <div className="mb-1.5 text-[12.5px] font-medium text-ink-2">已绑定的 OA 项目</div>
              <div className="divide-y divide-line overflow-hidden rounded-[8px] border border-line">
                {repo.bindings.map((b) => (
                  <div key={b.id} className="oa-row-hover flex items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                      <Link href={`/pms/projects/${b.projectId}?view=orca`} className="flex items-center gap-1.5 text-[13.5px] font-medium text-ink hover:underline">
                        <span className="font-mono text-[12px] tabular-nums text-ink-3">{b.projectCode}</span>
                        <span className="truncate">{b.projectName}</span>
                      </Link>
                      <div className="mt-0.5 flex items-center gap-2 text-[12px] text-ink-3">
                        {b.isPrimary && <Badge color="blue">主仓</Badge>}
                        {b.targetBranch && <span className="font-mono">分支 {b.targetBranch}</span>}
                      </div>
                    </div>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => run(() => unbindRepoFromProjectAction(b.projectId, repo.id), { success: "已解除绑定" })}
                    >
                      <Unlink className="size-3" />
                      解绑
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {available.length === 0 ? (
            <div className="rounded-[8px] border border-dashed border-line-strong px-3 py-4 text-center text-[12.5px] text-ink-3">
              所有可见 OA 项目均已绑定此仓库，可使用「一键同步建项目」创建新开发项目。
            </div>
          ) : (
            <div className="space-y-3 border-t border-line pt-3">
              <div className="text-[12.5px] font-medium text-ink-2">新增项目绑定</div>
              <Field label="目标 OA 项目" required>
                <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                  <option value="">请选择项目…</option>
                  {available.map((p) => (
                    <option key={p.id} value={p.id}>
                      [{p.code}] {p.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="目标基线分支">
                <Input value={targetBranch} onChange={(e) => setTargetBranch(e.target.value)} className="font-mono" placeholder="main" />
              </Field>
              <Checkbox checked={isPrimary} onChange={(e) => setIsPrimary(e.target.checked)} label="设为该项目的主代码仓库" />
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
