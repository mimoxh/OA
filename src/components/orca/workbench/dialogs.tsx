"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { bindLogicalProjectAction } from "@/app/(app)/orca/actions";
import type { LogicalSetupRow, BotRow } from "@/lib/orca/v3/dto";

/** 同步建 OA 项目 / 绑定现有项目（同一对话框 create|bind 两态）。 */
export function BindLogicalProjectDialog({
  project,
  bots,
  oaProjects,
  defaultMode = "create",
  onDone,
  trigger,
}: {
  project: { id: string; displayName: string };
  bots: BotRow[];
  oaProjects: { id: string; code: string; name: string }[];
  defaultMode?: "create" | "bind";
  onDone: () => void;
  trigger?: React.ReactNode;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"create" | "bind">(defaultMode);
  const [oaProjectId, setOaProjectId] = useState(oaProjects[0]?.id ?? "");
  const [newName, setNewName] = useState(project.displayName);
  const [newCode, setNewCode] = useState("");
  const [detail, setDetail] = useState<{ setups: LogicalSetupRow[] } | null>(null);
  const [setupId, setSetupId] = useState("");
  const [pushRemoteName, setPushRemoteName] = useState("");
  const [workMode, setWorkMode] = useState<"BOT_LED" | "WORKER_DIRECT">("WORKER_DIRECT");
  const [hostPolicy, setHostPolicy] = useState<"AUTO" | "PINNED">("AUTO");
  const [botIds, setBotIds] = useState<string[]>([]);
  const [leadBotId, setLeadBotId] = useState("");
  const [error, setError] = useState<string | null>(null);

  const loadDetail = async () => {
    const r = await fetch(`/api/orca/projects/logical/${encodeURIComponent(project.id)}`, { cache: "no-store" });
    if (r.ok) {
      const d = (await r.json()) as { setups: LogicalSetupRow[] };
      setDetail(d);
      const ready = d.setups.find((s) => s.ready) ?? d.setups[0];
      if (ready) {
        setSetupId(ready.id);
        const remotes = (ready.remotes as { name?: string }[]) ?? [];
        setPushRemoteName((ready.pushRemoteName as string | null) ?? remotes[0]?.name ?? "");
      }
    }
  };

  const setup = detail?.setups.find((s) => s.id === setupId) ?? null;
  const remotes = useMemo(() => ((setup?.remotes ?? []) as { name?: string; url?: string }[]).filter((r) => r.name), [setup]);
  const coordinatorBots = bots.filter((b) => b.roleTag === "coordinator");
  const needsLead = workMode === "BOT_LED";
  const leadValid = !needsLead || (leadBotId && coordinatorBots.some((b) => b.id === leadBotId));
  const canSubmit = !!setupId && (mode === "bind" ? !!oaProjectId : !!newName.trim()) && leadValid;

  const submit = () => {
    setError(null);
    const input: Record<string, unknown> = {
      mode,
      defaultHostSetupId: setupId,
      workMode,
      hostPolicy,
      pushRemoteName: pushRemoteName || undefined,
      botIds: botIds.length ? botIds : undefined,
      leadBotId: leadBotId || undefined,
    };
    if (mode === "bind") input.oaProjectId = oaProjectId;
    else {
      input.newProject = { name: newName.trim(), ...(newCode.trim() ? { code: newCode.trim() } : {}) };
    }
    void run(() => bindLogicalProjectAction(project.id, input), {
      success: mode === "bind" ? "已绑定到现有 OA 项目" : "已同步创建 OA 项目并绑定",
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
    <Dialog open={open} onOpenChange={(v) => { setOpen(v); if (v) void loadDetail(); }}>
      <DialogTrigger asChild>
        {trigger ?? <Button size="xs" variant={mode === "create" ? "primary" : "default"}>{mode === "create" ? "同步建 OA 项目" : "绑定现有项目"}</Button>}
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={mode === "create" ? `同步建 OA 项目 · ${project.displayName}` : `绑定现有项目 · ${project.displayName}`}
        description="选择默认主机检出与推送远端；Bot 主导编排需指定一名 coordinator 主责 Bot。"
        footer={
          <>
            <span className="mr-auto min-w-0 text-[12px] text-danger">{error ?? ""}</span>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} disabled={!canSubmit} onClick={submit}>
              {needsLead && !leadValid ? "BOT_LED 需选择 coordinator 主责 Bot" : "确认"}
            </Button>
          </>
        }
      >
        <div className="space-y-3 py-1">
          <Field label="方式">
            <Select value={mode} onChange={(e) => setMode(e.target.value as "create" | "bind")}>
              <option value="create">同步建 OA 项目</option>
              <option value="bind">绑定现有项目</option>
            </Select>
          </Field>
          {mode === "bind" ? (
            <Field label="OA 项目" required>
              <Select value={oaProjectId} onChange={(e) => setOaProjectId(e.target.value)}>
                {oaProjects.map((p) => (
                  <option key={p.id} value={p.id}>[{p.code}] {p.name}</option>
                ))}
              </Select>
            </Field>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <Field label="新项目名称" required>
                <Input value={newName} onChange={(e) => setNewName(e.target.value)} />
              </Field>
              <Field label="项目编号（可选）">
                <Input value={newCode} onChange={(e) => setNewCode(e.target.value)} className="font-mono" placeholder="自动生成" />
              </Field>
            </div>
          )}
          <Field label="默认主机检出" required>
            <Select value={setupId} onChange={(e) => setSetupId(e.target.value)}>
              {(detail?.setups ?? []).map((s) => (
                <option key={s.id} value={s.id} disabled={!s.ready}>
                  {s.displayName} @ {s.instanceName}{s.ready ? "" : "（不可派发）"}
                </option>
              ))}
            </Select>
          </Field>
          {remotes.length > 0 && (
            <Field label="推送远端">
              <Select value={pushRemoteName} onChange={(e) => setPushRemoteName(e.target.value)}>
                {remotes.map((r) => (
                  <option key={r.name} value={r.name}>{r.name}</option>
                ))}
              </Select>
            </Field>
          )}
          <div className="grid grid-cols-2 gap-2">
            <Field label="工作模式">
              <Select value={workMode} onChange={(e) => setWorkMode(e.target.value as "BOT_LED" | "WORKER_DIRECT")}>
                <option value="WORKER_DIRECT">直驱 Worker (WORKER_DIRECT)</option>
                <option value="BOT_LED">Bot 主导编排 (BOT_LED)</option>
              </Select>
            </Field>
            <Field label="主机策略">
              <Select value={hostPolicy} onChange={(e) => setHostPolicy(e.target.value as "AUTO" | "PINNED")}>
                <option value="AUTO">自动优选 (AUTO)</option>
                <option value="PINNED">固定主机 (PINNED)</option>
              </Select>
            </Field>
          </div>
          <Field label="装配 Bot（可多选）">
            <div className="max-h-36 space-y-1 overflow-y-auto rounded-[7px] border border-line p-2">
              {bots.map((b) => (
                <div key={b.id} className="flex items-center justify-between gap-2">
                  <Checkbox
                    checked={botIds.includes(b.id)}
                    onChange={(e) => setBotIds((prev) => (e.target.checked ? [...prev, b.id] : prev.filter((x) => x !== b.id)))}
                    label={`${b.name}（${b.roleTag}）`}
                  />
                  {needsLead && botIds.includes(b.id) && (
                    <label className="flex items-center gap-1 text-[11.5px] text-ink-3">
                      <input
                        type="radio"
                        name="lead-bot"
                        checked={leadBotId === b.id}
                        onChange={() => setLeadBotId(b.id)}
                        disabled={b.roleTag !== "coordinator"}
                      />
                      主责
                    </label>
                  )}
                </div>
              ))}
            </div>
            {needsLead && !leadValid && <span className="text-[11.5px] text-dot-amber">BOT_LED 模式必须选择一名 coordinator 主责 Bot</span>}
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}
