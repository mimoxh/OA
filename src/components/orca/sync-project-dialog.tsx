"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowRight, Bot, FolderPlus, Star } from "lucide-react";
import { syncRepoToNewProjectAction } from "@/app/(app)/orca/actions";
import { BOT_ROLE_META, type AdminBotDTO, type AdminRepoDTO } from "@/lib/orca/types";
import { Badge } from "@/components/ui/badge";
import { Button, LinkButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";

export function SyncProjectDialog({
  repo,
  bots,
  trigger,
  onCreated,
}: {
  repo: AdminRepoDTO;
  bots: AdminBotDTO[];
  trigger?: React.ReactNode;
  onCreated?: () => void;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const defaultCoordinator = bots.find((b) => b.roleTag === "coordinator")?.id ?? bots[0]?.id ?? null;

  const [name, setName] = useState(repo.displayName);
  const [code, setCode] = useState("");
  const [visibility, setVisibility] = useState<"PRIVATE" | "PUBLIC">("PRIVATE");
  const [targetBranch, setTargetBranch] = useState(repo.defaultBranch || repo.currentBranch || "main");
  const [description, setDescription] = useState("");
  const [createDoc, setCreateDoc] = useState(false);
  const [selectedBots, setSelectedBots] = useState<string[]>(defaultCoordinator ? [defaultCoordinator] : []);
  const [primaryBotId, setPrimaryBotId] = useState<string | null>(defaultCoordinator);
  const [createdProject, setCreatedProject] = useState<{ id: string; code: string; name: string } | null>(null);

  const resetForm = () => {
    setName(repo.displayName);
    setCode("");
    setVisibility("PRIVATE");
    setTargetBranch(repo.defaultBranch || repo.currentBranch || "main");
    setDescription("");
    setCreateDoc(false);
    setSelectedBots(defaultCoordinator ? [defaultCoordinator] : []);
    setPrimaryBotId(defaultCoordinator);
    setCreatedProject(null);
  };

  const toggleBot = (botId: string) => {
    setSelectedBots((prev) => {
      if (prev.includes(botId)) {
        const next = prev.filter((id) => id !== botId);
        if (primaryBotId === botId) setPrimaryBotId(next[0] ?? null);
        return next;
      }
      const next = [...prev, botId];
      if (!primaryBotId) setPrimaryBotId(botId);
      return next;
    });
  };

  const submit = () =>
    run(
      () =>
        syncRepoToNewProjectAction({
          repoId: repo.id,
          name: name.trim(),
          code: code.trim() || undefined,
          visibility,
          targetBranch: targetBranch.trim() || undefined,
          description: description.trim() || undefined,
          createDoc,
          botIds: selectedBots,
          primaryBotId,
        }),
      {
        success: "已一键同步创建 OA 开发项目",
        onSuccess: (res) => {
          setCreatedProject(res.project);
          onCreated?.();
        },
      },
    );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) resetForm();
      }}
    >
      <DialogTrigger asChild>
        {trigger ?? (
          <Button variant="primary" size="xs" data-orca-sync-project={repo.id}>
            <FolderPlus className="size-3.5" />
            一键同步建项目
          </Button>
        )}
      </DialogTrigger>
      <DialogContent
        size="lg"
        title={`一键同步仓库「${repo.displayName}」为 OA 开发项目`}
        description={`来源主机：${repo.hostName}。提交后将原子创建 PMS 项目、建立仓库绑定并装配所选 Orca 专职 Bot。`}
        footer={
          createdProject ? (
            <>
              <Button onClick={() => setOpen(false)}>关闭</Button>
              <LinkButton variant="primary" href={`/pms/projects/${createdProject.id}?view=orca`} data-orca-open-created-project>
                打开新项目
                <ArrowRight className="size-3.5" />
              </LinkButton>
            </>
          ) : (
            <>
              <Button onClick={() => setOpen(false)}>取消</Button>
              <Button variant="primary" loading={pending} disabled={!name.trim()} onClick={submit} data-orca-confirm-sync-project>
                确认同步并创建项目
              </Button>
            </>
          )
        }
      >
        {createdProject ? (
          <div className="space-y-3 py-3">
            <div className="rounded-[10px] border border-line bg-panel-soft p-4">
              <div className="flex items-center gap-2 text-[15px] font-semibold text-ink">
                <span className="inline-block size-[7px] rounded-full bg-[var(--dot-teal)]" />
                开发项目创建成功
              </div>
              <p className="mt-1.5 text-[13.5px] text-ink-2">
                已创建项目「{createdProject.name}」（<span className="font-mono tabular-nums">{createdProject.code}</span>），并自动绑定仓库「{repo.displayName}」
                {selectedBots.length > 0 ? `与 ${selectedBots.length} 位专职 Bot` : ""}。
              </p>
              <div className="mt-3">
                <Link
                  href={`/pms/projects/${createdProject.id}?view=orca`}
                  className="inline-flex items-center gap-1 text-[13.5px] font-medium text-link hover:underline"
                >
                  前往「代码与 Orca」项目研发面板
                  <ArrowRight className="size-3.5" />
                </Link>
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-4 py-1">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="开发项目名称" required>
                <Input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} data-orca-sync-name />
              </Field>
              <Field label="项目代号（可选）" hint="留空将自动按 PRJ001 递增分配">
                <Input
                  value={code}
                  maxLength={20}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  placeholder="自动生成"
                  className="font-mono"
                  data-orca-sync-code
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="项目可见性">
                <Select value={visibility} onChange={(e) => setVisibility(e.target.value as "PRIVATE" | "PUBLIC")} data-orca-sync-visibility>
                  <option value="PRIVATE">私有项目（仅项目成员可见）</option>
                  <option value="PUBLIC">公开项目（全员有 PMS 查看权可见）</option>
                </Select>
              </Field>
              <Field label="默认目标分支">
                <Input
                  value={targetBranch}
                  maxLength={120}
                  onChange={(e) => setTargetBranch(e.target.value)}
                  placeholder="main"
                  className="font-mono"
                  data-orca-sync-branch
                />
              </Field>
            </div>

            <Field label="项目简介（可选）">
              <Textarea
                rows={2}
                value={description}
                maxLength={2000}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={`默认自动生成：由 Orca 仓库「${repo.displayName}」一键同步创建`}
              />
            </Field>

            <Checkbox checked={createDoc} onChange={(e) => setCreateDoc(e.target.checked)} label="同时为该项目创建专属私有云文档空间" />

            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium text-ink-2">装配 Orca 专职 Bot 团队（可选）</span>
                <span className="font-mono text-[11.5px] tabular-nums text-ink-3">已选 {selectedBots.length} 位</span>
              </div>
              {bots.length === 0 ? (
                <div className="rounded-[8px] border border-dashed border-line-strong px-3 py-4 text-center text-[12.5px] text-ink-3">
                  暂未同步到专职 Bot，项目创建后可随时在「专职 Bot 团队」中装配
                </div>
              ) : (
                <div className="divide-y divide-line overflow-hidden rounded-[8px] border border-line">
                  {bots.map((b) => {
                    const checked = selectedBots.includes(b.id);
                    const isPrimary = checked && primaryBotId === b.id;
                    const roleMeta = BOT_ROLE_META[b.roleTag];
                    return (
                      <div key={b.id} className={cn("oa-row-hover flex items-start gap-3 px-3 py-2.5", checked && "bg-panel-soft/70")}>
                        <input
                          type="checkbox"
                          className="mt-1 size-4 shrink-0 accent-brand"
                          checked={checked}
                          onChange={() => toggleBot(b.id)}
                          aria-label={`装配 ${b.name}`}
                          data-orca-sync-bot={b.name}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="inline-flex items-center gap-1.5 text-[13.5px] font-medium text-ink">
                              <Bot className="size-3.5 text-ink-3" />
                              {b.name}
                            </span>
                            <Badge color={roleMeta.color}>{roleMeta.label}</Badge>
                            {b.agent && <span className="font-mono text-[11px] text-ink-4">{b.agent}</span>}
                            <span className="text-[11.5px] text-ink-4">{b.hostName}</span>
                          </div>
                          {b.specialty && <p className="mt-0.5 line-clamp-2 text-[12px] text-ink-3">{b.specialty}</p>}
                        </div>
                        {checked && (
                          <button
                            type="button"
                            onClick={() => setPrimaryBotId(b.id)}
                            className={cn(
                              "inline-flex shrink-0 items-center gap-1 rounded-[6px] border px-2 py-1 text-[11.5px] transition-colors duration-[70ms]",
                              isPrimary ? "border-brand bg-brand text-white" : "border-line text-ink-3 hover:border-line-strong hover:text-ink",
                            )}
                          >
                            <Star className={cn("size-3", isPrimary && "fill-current")} />
                            {isPrimary ? "主责编排" : "设为主责"}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
