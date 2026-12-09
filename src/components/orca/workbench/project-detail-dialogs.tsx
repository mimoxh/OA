"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import {
  launchLogicalWorkspaceAction,
  mergeLogicalProjectsAction,
  splitLogicalSetupAction,
} from "@/app/(app)/orca/actions";
import type { LogicalSetupRow } from "@/lib/orca/v3/dto";

/** 在既有工作区启动 Agent（不新建工作区）。 */
export function LaunchAgentInWorktreeDialog({
  projectId,
  setup,
  worktree,
  onDone,
}: {
  projectId: string;
  setup: LogicalSetupRow;
  worktree: { workspaceKey: string; name: string; branch: string | null };
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [agent, setAgent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const disabled = !setup.ready;

  const submit = () => {
    setError(null);
    void run(() => launchLogicalWorkspaceAction(projectId, { hostSetupId: setup.id, prompt: prompt.trim(), workspaceKey: worktree.workspaceKey, agent: agent.trim() || undefined }), {
      success: `已委托在「${worktree.name}」启动 Agent`,
      refresh: false,
      onSuccess: () => {
        setOpen(false);
        onDone();
      },
    }).then((r) => {
      if (!r.ok) setError(r.error);
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <span>
          <Button size="xs" variant="ghost" disabled={disabled}>启动 Agent</Button>
        </span>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={`启动 Agent · ${worktree.name}`}
        description={disabled ? `该检出不可派发：${setup.notReadyReason ?? "未就绪"}` : `在 ${setup.instanceName} 的既有工作区「${worktree.name}」内启动 Agent，不会新建工作区`}
        footer={
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] text-danger">{error ?? ""}</span>
            <Button variant="primary" loading={pending} disabled={!prompt.trim() || disabled} onClick={submit}>启动</Button>
          </div>
        }
      >
        <div className="space-y-3 py-1">
          <Field label="任务提示" required>
            <Textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="描述要在该工作区完成的任务…" />
          </Field>
          <Field label="Agent（可选）">
            <Input value={agent} onChange={(e) => setAgent(e.target.value)} className="font-mono" placeholder="默认" />
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 拆分开检出：选择要拆出的 setup。 */
export function SplitSetupDialog({
  project,
  onDone,
}: {
  project: { id: string; displayName: string; setups: LogicalSetupRow[] };
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [setupId, setSetupId] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    setError(null);
    const setup = project.setups.find((x) => x.id === setupId);
    if (!setup) return;
    void run(() => splitLogicalSetupAction(setup.orcaRepoId), {
      success: `已将「${setup.displayName}」拆分为独立项目`,
      refresh: false,
      onSuccess: () => {
        setOpen(false);
        onDone();
      },
    }).then((r) => {
      if (!r.ok) setError(r.error);
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="xs" variant="ghost">拆分开检出</Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={`拆分开检出 · ${project.displayName}`}
        description="被选中的主机检出将拆出为一个独立的逻辑项目，其余检出留在原项目。"
        footer={
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] text-danger">{error ?? ""}</span>
            <Button variant="primary" loading={pending} disabled={!setupId} onClick={submit}>确认拆分</Button>
          </div>
        }
      >
        <div className="space-y-3 py-1">
          <Field label="要拆出的检出" required>
            <Select value={setupId} onChange={(e) => setSetupId(e.target.value)}>
              <option value="">请选择…</option>
              {project.setups.map((x) => (
                <option key={x.id} value={x.id}>{x.displayName} @ {x.instanceName}</option>
              ))}
            </Select>
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 手动合并：先选目标逻辑项目，加载其详情后显式选择目标检出。 */
export function MergeProjectDialog({
  project,
  candidates,
  onDone,
}: {
  project: { id: string; displayName: string; setups: LogicalSetupRow[] };
  candidates: { id: string; displayName: string }[];
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [sourceSetupId, setSourceSetupId] = useState(project.setups[0]?.id ?? "");
  const [targetProjectId, setTargetProjectId] = useState("");
  const [targetSetups, setTargetSetups] = useState<LogicalSetupRow[]>([]);
  const [targetSetupId, setTargetSetupId] = useState("");
  const [loadingTarget, setLoadingTarget] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadTarget = async (pid: string) => {
    setTargetProjectId(pid);
    setTargetSetupId("");
    setTargetSetups([]);
    if (!pid) return;
    setLoadingTarget(true);
    try {
      const r = await fetch(`/api/orca/projects/logical/${encodeURIComponent(pid)}`, { cache: "no-store" });
      if (!r.ok) throw new Error(`加载目标项目失败（${r.status}）`);
      const d = (await r.json()) as { setups: LogicalSetupRow[] };
      setTargetSetups(d.setups);
      if (d.setups[0]) setTargetSetupId(d.setups[0].id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoadingTarget(false);
    }
  };

  const submit = () => {
    setError(null);
    const a = project.setups.find((x) => x.id === sourceSetupId);
    const b = targetSetups.find((x) => x.id === targetSetupId);
    if (!a || !b) return;
    void run(() => mergeLogicalProjectsAction({ setupRefA: a.orcaRepoId, setupRefB: b.orcaRepoId }), {
      success: "已手动合并项目",
      refresh: false,
      onSuccess: () => {
        setOpen(false);
        onDone();
      },
    }).then((r) => {
      if (!r.ok) setError(r.error);
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="xs" variant="ghost">手动合并到其他项目</Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={`手动合并 · ${project.displayName}`}
        description="把本项目的一个检出与另一个项目的检出归并为同一逻辑项目。"
        footer={
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] text-danger">{error ?? ""}</span>
            <Button variant="primary" loading={pending} disabled={!sourceSetupId || !targetSetupId} onClick={submit}>确认合并</Button>
          </div>
        }
      >
        <div className="space-y-3 py-1">
          <Field label="本项目的检出" required>
            <Select value={sourceSetupId} onChange={(e) => setSourceSetupId(e.target.value)}>
              {project.setups.map((x) => (
                <option key={x.id} value={x.id}>{x.displayName} @ {x.instanceName}</option>
              ))}
            </Select>
          </Field>
          <Field label="目标项目" required>
            <Select value={targetProjectId} onChange={(e) => void loadTarget(e.target.value)}>
              <option value="">请选择…</option>
              {candidates.map((c) => (
                <option key={c.id} value={c.id}>{c.displayName}</option>
              ))}
            </Select>
          </Field>
          {loadingTarget && <div className="text-[12px] text-ink-3">正在加载目标项目的检出…</div>}
          {targetSetups.length > 0 && (
            <Field label="目标检出" required>
              <Select value={targetSetupId} onChange={(e) => setTargetSetupId(e.target.value)}>
                {targetSetups.map((x) => (
                  <option key={x.id} value={x.id}>{x.displayName} @ {x.instanceName}</option>
                ))}
              </Select>
            </Field>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

