"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Bot,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Layers,
  Link2,
  MessageSquareText,
  Settings2,
  SlidersHorizontal,
  Star,
  Unlink,
} from "lucide-react";
import {
  bindRepoToProjectAction,
  setProjectBotAllowImAction,
  setProjectBotsAction,
  unbindRepoFromProjectAction,
  updateProjectBindingPolicyAction,
} from "@/app/(app)/orca/actions";
import {
  BOT_ROLE_META,
  SESSION_KIND_LABELS,
  SESSION_STATE_META,
  type OrcaBoundProjectQuickOption,
  type OrcaExecutionMode,
  type OrcaTriggerStatus,
  type ProjectBindingItemDTO,
  type ProjectOrcaSummaryDTO,
  type WritableSpaceOption,
} from "@/lib/orca/types";
import { SessionReader } from "@/components/orca/session-reader";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "@/components/ui/input";
import { EmptyState, Section } from "@/components/ui/page";
import { SpotlightSurface } from "@/components/ui/spotlight";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";

function fmtTime(iso: string | null | undefined) {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 16);
}

const WORKTREE_STATE_META = {
  working: { label: "运行中", color: "blue" as const },
  running: { label: "运行中", color: "blue" as const },
  active: { label: "活跃", color: "blue" as const },
  blocked: { label: "待处理", color: "orange" as const },
  done: { label: "已完成", color: "green" as const },
  idle: { label: "空闲", color: "gray" as const },
};

function ManageProjectReposDialog({
  projectId,
  summary,
}: {
  projectId: string;
  summary: ProjectOrcaSummaryDTO;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const available = useMemo(() => {
    const bound = new Set(summary.bindings.map((b) => b.repo.id));
    return (summary.availableRepos ?? []).filter((r) => !bound.has(r.id));
  }, [summary]);

  const [repoId, setRepoId] = useState("");
  const [targetBranch, setTargetBranch] = useState("");
  const [isPrimary, setIsPrimary] = useState(false);

  const pickRepo = (id: string) => {
    setRepoId(id);
    const matched = available.find((r) => r.id === id);
    setTargetBranch(matched?.defaultBranch || matched?.currentBranch || "main");
  };

  const add = () => {
    if (!repoId) return;
    void run(() => bindRepoToProjectAction({ projectId, repoId, targetBranch: targetBranch.trim() || null, isPrimary }), {
      success: "已绑定 Orca 仓库",
      onSuccess: () => {
        setRepoId("");
        router.refresh();
      },
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          const first = available[0];
          setRepoId(first?.id ?? "");
          setTargetBranch(first?.defaultBranch || first?.currentBranch || "main");
          setIsPrimary(summary.bindings.length === 0);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size="xs" variant="default" data-project-orca-manage-repos>
          <Link2 className="size-3" />
          管理绑定仓库
        </Button>
      </DialogTrigger>
      <DialogContent
        size="md"
        title="管理本项目绑定的 Orca 仓库"
        description="支持单项目挂载多个仓库并指定主代码仓与目标基线分支。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>关闭</Button>
            {available.length > 0 && (
              <Button variant="primary" loading={pending} disabled={!repoId} onClick={add}>
                绑定仓库
              </Button>
            )}
          </>
        }
      >
        <div className="space-y-4 py-1">
          {summary.bindings.length > 0 && (
            <div className="divide-y divide-line overflow-hidden rounded-[8px] border border-line">
              {summary.bindings.map((b) => (
                <div key={b.id} className="oa-row-hover flex items-center justify-between gap-2 px-3 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
                      <span className="truncate">{b.repo.displayName}</span>
                      {b.isPrimary && <Badge color="blue">主仓</Badge>}
                    </div>
                    <div className="text-[12px] text-ink-3">
                      {b.repo.hostName}
                      {b.targetBranch ? ` · 分支 ${b.targetBranch}` : ""}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => run(() => unbindRepoFromProjectAction(projectId, b.repo.id), { success: "已解绑仓库" })}
                  >
                    <Unlink className="size-3" />
                    解绑
                  </Button>
                </div>
              ))}
            </div>
          )}

          {available.length === 0 ? (
            <div className="rounded-[8px] border border-dashed border-line-strong py-4 text-center text-[12.5px] text-ink-3">
              所有已同步的 Orca 仓库均已绑定到此项目。
            </div>
          ) : (
            <div className="space-y-3 border-t border-line pt-3">
              <Field label="选择仓库" required>
                <Select value={repoId} onChange={(e) => pickRepo(e.target.value)}>
                  <option value="">请选择…</option>
                  {available.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.displayName}（{r.hostName}）
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="目标基线分支">
                <Input value={targetBranch} onChange={(e) => setTargetBranch(e.target.value)} className="font-mono" placeholder="main" />
              </Field>
              <Checkbox checked={isPrimary} onChange={(e) => setIsPrimary(e.target.checked)} label="设为本项目主仓库" />
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ManageProjectBotsDialog({
  projectId,
  summary,
}: {
  projectId: string;
  summary: ProjectOrcaSummaryDTO;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const allBots = summary.availableBots ?? [];
  const [picked, setPicked] = useState<string[]>([]);
  const [primaryBotId, setPrimaryBotId] = useState<string | null>(null);

  const init = () => {
    setPicked(summary.bots.map((b) => b.bot.id));
    setPrimaryBotId(summary.bots.find((b) => b.isPrimary)?.bot.id ?? summary.bots[0]?.bot.id ?? null);
  };

  const toggle = (id: string) => {
    setPicked((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((x) => x !== id);
        if (primaryBotId === id) setPrimaryBotId(next[0] ?? null);
        return next;
      }
      const next = [...prev, id];
      if (!primaryBotId) setPrimaryBotId(id);
      return next;
    });
  };

  const save = () =>
    run(() => setProjectBotsAction({ projectId, botIds: picked, primaryBotId }), {
      success: "已更新项目专职 Bot 团队",
      onSuccess: () => {
        setOpen(false);
        router.refresh();
      },
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) init();
      }}
    >
      <DialogTrigger asChild>
        <Button size="xs" variant="default" data-project-orca-manage-bots>
          <Settings2 className="size-3" />
          管理专职 Bot
        </Button>
      </DialogTrigger>
      <DialogContent
        size="md"
        title="装配本项目 Orca 专职 Bot 团队"
        description="勾选需要服务本项目的专职 Bot，并可指定一位默认主责编排 Bot（如 Mimo）。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} onClick={save}>
              保存团队
            </Button>
          </>
        }
      >
        {allBots.length === 0 ? (
          <div className="py-6 text-center text-[13px] text-ink-3">尚未同步到可用的 Orca 专职 Bot。</div>
        ) : (
          <div className="divide-y divide-line overflow-hidden rounded-[8px] border border-line">
            {allBots.map((b) => {
              const checked = picked.includes(b.id);
              const isPrimary = checked && primaryBotId === b.id;
              return (
                <div key={b.id} className="oa-row-hover flex items-start gap-3 px-3 py-2.5">
                  <input type="checkbox" className="mt-1 size-4 accent-brand" checked={checked} onChange={() => toggle(b.id)} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-medium text-ink">{b.name}</span>
                      <Badge color={BOT_ROLE_META[b.roleTag].color}>{BOT_ROLE_META[b.roleTag].label}</Badge>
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
                        isPrimary ? "border-brand bg-brand text-white" : "border-line text-ink-3 hover:text-ink",
                      )}
                    >
                      <Star className={cn("size-3", isPrimary && "fill-current")} />
                      {isPrimary ? "主责" : "设主责"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function BindingPolicyDialog({
  projectId,
  binding,
  summary,
}: {
  projectId: string;
  binding: ProjectBindingItemDTO;
  summary: ProjectOrcaSummaryDTO;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [targetBranch, setTargetBranch] = useState(binding.targetBranch ?? "main");
  const [triggerStatus, setTriggerStatus] = useState<OrcaTriggerStatus>(
    binding.triggerStatus === "ON_TODO" ? "ON_TODO" : "MANUAL",
  );
  const [defaultExecutionMode, setDefaultExecutionMode] = useState<OrcaExecutionMode>(binding.defaultExecutionMode);
  const [enableQaReview, setEnableQaReview] = useState(binding.enableQaReview);
  const [autoPostMergeBotId, setAutoPostMergeBotId] = useState(binding.autoPostMergeBotId ?? "");
  const [syncDualRemotes, setSyncDualRemotes] = useState(binding.syncDualRemotes);
  const [wakeWebhookUrl, setWakeWebhookUrl] = useState("");
  const [clearWakeWebhook, setClearWakeWebhook] = useState(false);

  const init = () => {
    setTargetBranch(binding.targetBranch ?? binding.repo.defaultBranch ?? binding.repo.currentBranch ?? "main");
    setTriggerStatus(binding.triggerStatus === "ON_TODO" ? "ON_TODO" : "MANUAL");
    setDefaultExecutionMode(binding.defaultExecutionMode);
    setEnableQaReview(binding.enableQaReview);
    setAutoPostMergeBotId(binding.autoPostMergeBotId ?? "");
    setSyncDualRemotes(binding.syncDualRemotes);
    setWakeWebhookUrl("");
    setClearWakeWebhook(false);
  };

  const save = () =>
    run(
      () =>
        updateProjectBindingPolicyAction({
          projectId,
          repoId: binding.repo.id,
          targetBranch: targetBranch.trim() || null,
          triggerStatus,
          defaultExecutionMode,
          enableQaReview,
          autoPostMergeBotId: autoPostMergeBotId || null,
          syncDualRemotes,
          ...(clearWakeWebhook ? { clearWakeWebhook: true } : wakeWebhookUrl.trim() ? { wakeWebhookUrl: wakeWebhookUrl.trim() } : {}),
        }),
      {
        success: "已保存项目 Orca 研发策略",
        onSuccess: () => {
          setOpen(false);
          router.refresh();
        },
      },
    );

  return (
    <Dialog open={open} onOpenChange={(next) => { setOpen(next); if (next) init(); }}>
      <DialogTrigger asChild>
        <Button size="xs" variant="default" data-project-orca-policy={binding.repo.displayName}>
          <SlidersHorizontal className="size-3" />
          研发策略
        </Button>
      </DialogTrigger>
      <DialogContent
        size="md"
        title={`研发闭环策略 · ${binding.repo.displayName}`}
        description="配置自动触发时机、默认执行模式、独立 QA 挑刺复核、合并后接力专职 Bot、双远端同步与可选加密唤醒 Webhook。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} onClick={save} data-project-orca-save-policy>
              保存策略
            </Button>
          </>
        }
      >
        <div className="space-y-3.5 py-1">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="目标基线分支">
              <Input value={targetBranch} onChange={(e) => setTargetBranch(e.target.value)} className="font-mono" />
            </Field>
            <Field label="自动触发状态">
              <Select value={triggerStatus} onChange={(e) => setTriggerStatus(e.target.value as OrcaTriggerStatus)}>
                <option value="MANUAL">手动点击触发（默认）</option>
                <option value="ON_TODO">任务进入待办且指派给 Orca 时自动触发</option>
              </Select>
            </Field>
            <Field label="默认执行模式">
              <Select
                value={defaultExecutionMode}
                onChange={(e) => setDefaultExecutionMode(e.target.value as OrcaExecutionMode)}
              >
                <option value="PLAN_FIRST">先完善需求与规划待确认（推荐）</option>
                <option value="DIRECT_DEVELOP">免确认直接开发提 PR</option>
              </Select>
            </Field>
            <Field label="PR 合并后自动接力 Bot（可选）">
              <Select value={autoPostMergeBotId} onChange={(e) => setAutoPostMergeBotId(e.target.value)}>
                <option value="">不自动接力</option>
                {summary.bots.map((pb) => (
                  <option key={pb.bot.id} value={pb.bot.id}>
                    @{pb.bot.name}（{BOT_ROLE_META[pb.bot.roleTag].label}）
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <div className="space-y-2 rounded-[8px] border border-line bg-panel-soft p-3">
            <Checkbox
              checked={enableQaReview}
              onChange={(e) => setEnableQaReview(e.target.checked)}
              label="提 PR 前串联独立只读 QA Worker 挑刺复核（推荐开启）"
            />
            <Checkbox
              checked={syncDualRemotes}
              onChange={(e) => setSyncDualRemotes(e.target.checked)}
              label="PR 合并后自动同步推送双远端目标分支"
            />
          </div>

          <div className="space-y-2 border-t border-line pt-3">
            <Field
              label="入站加速唤醒 Webhook URL（可选，AES-256-GCM 加密存储）"
              hint={
                binding.hasWakeWebhook && !clearWakeWebhook
                  ? `当前已配置：${binding.wakeWebhookMasked ?? "（已加密）"}；留空保留原值，或点击下方清空`
                  : "配置后新指令入队将异步轻量唤醒 Bridge，失败绝不阻塞轮询兜底"
              }
            >
              <Input
                value={wakeWebhookUrl}
                disabled={clearWakeWebhook}
                onChange={(e) => setWakeWebhookUrl(e.target.value)}
                placeholder="https://bridge-host.example.com/wake"
                className="font-mono text-[12.5px]"
              />
            </Field>
            {binding.hasWakeWebhook && (
              <Checkbox
                checked={clearWakeWebhook}
                onChange={(e) => setClearWakeWebhook(e.target.checked)}
                label="清空当前已配置的唤醒 Webhook"
              />
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectOrcaTab({
  projectId,
  summary,
  writableSpaces,
  convertibleProjects = [],
  initialSessionId = null,
}: {
  projectId: string;
  summary: ProjectOrcaSummaryDTO;
  writableSpaces: WritableSpaceOption[];
  convertibleProjects?: OrcaBoundProjectQuickOption[];
  initialSessionId?: string | null;
}) {
  const router = useRouter();
  const { run: runToggleIm, pending: imPending } = useAction();
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    initialSessionId ?? summary.sharedSessions[0]?.id ?? null,
  );
  const [mobileShowReader, setMobileShowReader] = useState(Boolean(initialSessionId));

  const allWorktrees = useMemo(
    () =>
      summary.bindings.flatMap((b) =>
        b.repo.worktrees.map((w) => ({
          ...w,
          repoName: b.repo.displayName,
          hostName: b.repo.hostName,
        })),
      ),
    [summary.bindings],
  );

  return (
    <div className="space-y-8" data-project-orca-tab>
      {/* 1. 绑定仓库与最近提交 */}
      <Section
        title={`绑定仓库与最近提交（${summary.bindings.length}）`}
        className="mt-0"
        actions={summary.canManage ? <ManageProjectReposDialog projectId={projectId} summary={summary} /> : undefined}
      >
        {summary.bindings.length === 0 ? (
          <EmptyState
            icon={<FolderGit2 strokeWidth={1.6} />}
            title="本项目尚未绑定 Orca 代码仓库"
            description="管理员可点击右上角「管理绑定仓库」关联代码仓，关联后项目成员可查看提交历史与活跃工作区。"
          />
        ) : (
          <div className="space-y-4">
            {summary.bindings.map((b) => {
              const r = b.repo;
              const primaryRemote = r.remotes.find((x) => x.webUrl) ?? null;
              return (
                <div key={b.id} className="overflow-hidden rounded-[10px] border border-line bg-white" data-project-orca-repo={r.displayName}>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-panel-soft px-4 py-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[15px] font-semibold text-ink">{r.displayName}</span>
                        {b.isPrimary && <Badge color="blue">主仓库</Badge>}
                        <Badge color={r.hostOnline ? "green" : "gray"}>{r.hostName}</Badge>
                        {r.currentBranch && (
                          <span className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-white px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2">
                            <GitBranch className="size-3 text-ink-4" />
                            当前：{r.currentBranch}
                          </span>
                        )}
                        {b.targetBranch && (
                          <span className="font-mono text-[11.5px] text-ink-3">目标分支：{b.targetBranch}</span>
                        )}
                        <span className="rounded-[5px] border border-line bg-white px-1.5 py-0.5 text-[11px] text-ink-3">
                          {b.defaultExecutionMode === "DIRECT_DEVELOP" ? "免确认直通" : "先规划待拍板"}
                        </span>
                        {b.enableQaReview && (
                          <span className="rounded-[5px] border border-line bg-white px-1.5 py-0.5 text-[11px] text-ink-3">
                            独立 QA 复核
                          </span>
                        )}
                        {b.triggerStatus === "ON_TODO" && (
                          <span className="rounded-[5px] border border-line bg-white px-1.5 py-0.5 text-[11px] text-ink-3">
                            待办自动触发
                          </span>
                        )}
                      </div>
                      {/* 仅 orca:admin 携带 localPath，非管理员 props 中该字段已物理剥离 */}
                      {summary.isAdmin && r.localPath && (
                        <div className="mt-1 truncate font-mono text-[11.5px] text-ink-4">宿主机路径：{r.localPath}</div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2.5">
                      {summary.canManage && <BindingPolicyDialog projectId={projectId} binding={b} summary={summary} />}
                      {primaryRemote?.webUrl && (
                        <a
                          href={primaryRemote.webUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[12.5px] font-medium text-link hover:underline"
                        >
                          {primaryRemote.provider === "github"
                            ? "在 GitHub 打开"
                            : primaryRemote.provider === "forgejo"
                              ? "在 Forgejo 打开"
                              : primaryRemote.provider === "gitlab"
                                ? "在 GitLab 打开"
                                : "查看远端仓库"}
                          <ExternalLink className="size-3.5" />
                        </a>
                      )}
                      <span className="font-mono text-[11.5px] tabular-nums text-ink-4">同步 {fmtTime(r.lastSyncedAt)}</span>
                    </div>
                  </div>

                  {/* 最近 15 条 Commit 时间轴 */}
                  {r.recentCommits.length === 0 ? (
                    <div className="px-4 py-6 text-center text-[13px] text-ink-3">暂无提交记录快照</div>
                  ) : (
                    <div className="divide-y divide-line" data-project-orca-commits>
                      {r.recentCommits.map((c) => (
                        <div
                          key={c.sha}
                          className="oa-row-hover flex flex-col gap-1 px-4 py-2.5 text-[13px] sm:flex-row sm:items-center sm:gap-2.5 sm:py-2"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <GitCommitHorizontal className="size-3.5 shrink-0 text-ink-4" />
                            <code className="shrink-0 rounded bg-sunken px-1.5 py-0.5 font-mono text-[11.5px] tabular-nums text-ink">
                              {c.shortSha}
                            </code>
                            <span className="min-w-0 flex-1 truncate text-ink" title={c.message}>
                              {c.message}
                            </span>
                          </div>
                          <div className="flex items-center gap-2.5 pl-5.5 sm:shrink-0 sm:pl-0">
                            {c.author && <span className="text-[12px] text-ink-3">{c.author}</span>}
                            <span className="font-mono text-[11.5px] tabular-nums text-ink-4">{fmtTime(c.committedAt)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Section>

      {/* 2. 活跃开发工作区（Live Worktrees） */}
      <Section title={`活跃开发工作区（${allWorktrees.length}）`}>
        {allWorktrees.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-line-strong py-8 text-center text-[13px] text-ink-3">
            当前暂无活跃的 Orca 子工作区（Worktrees）。
          </div>
        ) : (
          <div className="divide-y divide-line border-y border-line" data-project-orca-worktrees>
            {allWorktrees.map((wt, idx) => (
              <div key={`${wt.worktreeId || wt.name}-${idx}`} className="oa-row-hover flex flex-wrap items-center gap-2.5 px-2 py-2.5 text-[13px]">
                <Layers className="size-3.5 shrink-0 text-ink-4" />
                <span className="font-medium text-ink">{wt.name}</span>
                {wt.branch && (
                  <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2">{wt.branch}</code>
                )}
                <StatusBadge map={WORKTREE_STATE_META} value={(wt.state in WORKTREE_STATE_META ? wt.state : "idle") as keyof typeof WORKTREE_STATE_META} />
                {wt.agent && <span className="font-mono text-[11.5px] text-ink-3">{wt.agent}</span>}
                <span className="text-[12px] text-ink-4">· {wt.repoName}</span>
                {wt.linkedPr?.url && (
                  <a
                    href={wt.linkedPr.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-link hover:underline"
                  >
                    <GitPullRequest className="size-3" />
                    {wt.linkedPr.number ? `PR #${wt.linkedPr.number}` : wt.linkedPr.title || "PR"}
                  </a>
                )}
                <span className="ml-auto font-mono text-[11.5px] tabular-nums text-ink-4">{fmtTime(wt.lastActivityAt)}</span>
              </div>
            ))}
          </div>
        )}
      </Section>

      {/* 3. 本项目专职 Orca Bot 团队 */}
      <Section
        title={`本项目专职 Orca Bot 团队（${summary.bots.length}）`}
        actions={summary.canManage ? <ManageProjectBotsDialog projectId={projectId} summary={summary} /> : undefined}
      >
        {summary.bots.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-line-strong py-8 text-center text-[13px] text-ink-3">
            尚未为本项目装配 Orca 专职 Bot。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2" data-project-orca-bots>
            {summary.bots.map((item) => {
              const roleMeta = BOT_ROLE_META[item.bot.roleTag];
              return (
                <SpotlightSurface key={item.id} className="rounded-[10px] border border-line bg-white p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Bot className="size-4 text-ink-3" />
                    <span className="text-[14.5px] font-semibold text-ink">{item.bot.name}</span>
                    {item.isPrimary ? (
                      <span className="inline-flex items-center gap-1 rounded-[5px] bg-brand px-1.5 py-0.5 text-[11px] font-medium text-white">
                        <Star className="size-2.5 fill-current" />
                        默认主责编排
                      </span>
                    ) : (
                      <span className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11px] text-ink-3">专职协办</span>
                    )}
                    <Badge color={roleMeta.color}>{roleMeta.label}</Badge>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 text-[12px] text-ink-3">
                    <span>主机：{item.bot.hostName}</span>
                    {item.bot.agent && <span className="font-mono">{item.bot.agent}</span>}
                    <Badge color={item.bot.paused ? "gray" : "green"} className="text-[11.5px]">
                      {item.bot.paused ? "已暂停" : "就绪"}
                    </Badge>
                    {item.allowProjectIm && (
                      <Badge color="purple" className="text-[11.5px]">
                        已接入项目群 @对话
                      </Badge>
                    )}
                  </div>
                  {item.bot.specialty && <p className="mt-2 text-[13px] leading-relaxed text-ink-2">{item.bot.specialty}</p>}
                  {summary.canManage && (
                    <div className="mt-3 flex items-center justify-between border-t border-line pt-2.5 text-[12px] text-ink-3">
                      <span>项目业务群 @对话（独立话题）</span>
                      <Checkbox
                        checked={item.allowProjectIm}
                        disabled={imPending}
                        onChange={(e) =>
                          runToggleIm(
                            () =>
                              setProjectBotAllowImAction({
                                projectId,
                                botId: item.bot.id,
                                allowProjectIm: e.target.checked,
                              }),
                            {
                              success: e.target.checked
                                ? `已开启 @${item.bot.name} 项目群独立话题对话`
                                : `已关闭 @${item.bot.name} 项目群对话`,
                              onSuccess: () => router.refresh(),
                            },
                          )
                        }
                        label={item.allowProjectIm ? "已开启" : "已关闭"}
                      />
                    </div>
                  )}
                </SpotlightSurface>
              );
            })}
          </div>
        )}
      </Section>

      {/* 4. 本项目关联研发会话 */}
      <Section title={`本项目关联研发会话（${summary.sharedSessions.length}）`}>
        {summary.sharedSessions.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-line-strong py-8 text-center text-[13px] text-ink-3">
            管理员尚未将 Orca 研发会话共享到此项目。
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]" data-project-orca-sessions>
            <div className={cn("min-w-0 overflow-hidden rounded-[10px] border border-line bg-white", mobileShowReader && "max-lg:hidden")}>
              <div className="max-h-[60vh] divide-y divide-line overflow-y-auto">
                {summary.sharedSessions.map((s) => {
                  const active = selectedSessionId === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        setSelectedSessionId(s.id);
                        setMobileShowReader(true);
                      }}
                      data-project-orca-session={s.id}
                      className={cn("oa-row-hover block w-full px-3.5 py-3 text-left", active && "bg-active")}
                    >
                      <div className="flex items-center gap-1.5 text-[13.5px] font-medium text-ink">
                        <MessageSquareText className="size-3.5 shrink-0 text-ink-4" />
                        <span className="truncate">{s.title}</span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11.5px] text-ink-3">
                        <StatusBadge map={SESSION_STATE_META} value={s.state} className="text-[11px]" />
                        <span>{s.botName ?? SESSION_KIND_LABELS[s.sessionKind] ?? s.sessionKind}</span>
                        <span className="ml-auto font-mono tabular-nums text-ink-4">{fmtTime(s.lastActivityAt)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className={cn("min-w-0", !mobileShowReader && "max-lg:hidden")}>
              <SessionReader
                sessionId={selectedSessionId}
                canShare={false}
                convertibleProjects={convertibleProjects}
                writableSpaces={writableSpaces}
                onBack={() => setMobileShowReader(false)}
              />
            </div>
          </div>
        )}
      </Section>
    </div>
  );
}
