"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  Bot,
  Check,
  Copy,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  KeyRound,
  Layers,
  Lock,
  MessageSquareText,
  Power,
  RefreshCw,
  Search,
  Send,
  Server,
  Share2,
  ShieldAlert,
  Star,
  Trash2,
  Webhook,
} from "lucide-react";
import {
  deleteNodeAction,
  replyOrcaBotItemAction,
  revokeNodeAction,
  rotateNodeTokenAction,
  setBridgeNodeWakeWebhookAction,
  setProjectBotsAction,
  toggleNodeEnabledAction,
  updateBotRoleTagAction,
} from "@/app/(app)/orca/actions";
import {
  BOT_ROLE_META,
  BOT_ROLE_TAGS,
  ITEM_STATUS_META,
  SESSION_KIND_LABELS,
  SESSION_STATE_META,
  type AdminBotDTO,
  type AdminRepoDTO,
  type BotRoleTag,
  type BridgeNodeDTO,
  type HostDTO,
  type OrcaBotItem,
  type OrcaBoundProjectQuickOption,
  type SessionSummaryDTO,
  type WritableSpaceOption,
} from "@/lib/orca/types";
import { copyWithToast } from "@/lib/clipboard";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { EmptyState, Page, PageHeader, Section, TopBar } from "@/components/ui/page";
import { SpotlightSurface } from "@/components/ui/spotlight";
import { SegmentedControl } from "@/components/ui/tabs";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import { BindRepoDialog, type ProjectOption } from "./bind-repo-dialog";
import { PairNodeDialog } from "./pair-node-dialog";
import { SessionReader } from "./session-reader";
import { SyncProjectDialog } from "./sync-project-dialog";

type AdminTab = "hosts" | "repos" | "bots" | "sessions";

function fmtTime(iso: string | null | undefined) {
  if (!iso) return "尚未同步";
  return iso.replace("T", " ").slice(0, 16);
}

function MountBotProjectsDialog({
  bot,
  allBots,
  projects,
}: {
  bot: AdminBotDTO;
  allBots: AdminBotDTO[];
  projects: ProjectOption[];
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");

  const projectBotIds = useMemo(() => {
    if (!projectId) return { ids: [] as string[], primaryId: null as string | null };
    const mounted = allBots.filter((b) => b.mountedProjects.some((p) => p.projectId === projectId));
    const primary = mounted.find((b) => b.mountedProjects.some((p) => p.projectId === projectId && p.isPrimary))?.id ?? null;
    return { ids: mounted.map((b) => b.id), primaryId: primary };
  }, [allBots, projectId]);

  const isMounted = projectBotIds.ids.includes(bot.id);
  const isPrimary = projectBotIds.primaryId === bot.id;

  const mount = (asPrimary: boolean) => {
    if (!projectId) return;
    const nextIds = [...new Set([...projectBotIds.ids, bot.id])];
    const nextPrimary = asPrimary ? bot.id : (projectBotIds.primaryId ?? bot.id);
    void run(() => setProjectBotsAction({ projectId, botIds: nextIds, primaryBotId: nextPrimary }), {
      success: asPrimary ? `已将「${bot.name}」设为项目主责编排 Bot` : `已将「${bot.name}」装配至项目`,
    });
  };

  const unmount = () => {
    if (!projectId) return;
    const nextIds = projectBotIds.ids.filter((id) => id !== bot.id);
    const nextPrimary = projectBotIds.primaryId === bot.id ? (nextIds[0] ?? null) : projectBotIds.primaryId;
    void run(() => setProjectBotsAction({ projectId, botIds: nextIds, primaryBotId: nextPrimary }), {
      success: `已从该项目移除「${bot.name}」`,
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="xs" variant="default" disabled={projects.length === 0}>
          管理项目挂载
        </Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={`装配专职 Bot · ${bot.name}`}
        description="选择 OA 开发项目，将其挂载为主责编排 Bot 或专职协办 Bot。"
        footer={<Button onClick={() => setOpen(false)}>完成</Button>}
      >
        <div className="space-y-3 py-1">
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                [{p.code}] {p.name}
              </option>
            ))}
          </Select>
          <div className="flex flex-wrap items-center gap-2">
            {!isMounted ? (
              <>
                <Button size="sm" variant="primary" loading={pending} onClick={() => mount(false)}>
                  挂载为专职协办
                </Button>
                <Button size="sm" variant="default" loading={pending} onClick={() => mount(true)}>
                  <Star className="size-3.5" />
                  挂载为主责编排
                </Button>
              </>
            ) : (
              <>
                {!isPrimary && (
                  <Button size="sm" variant="primary" loading={pending} onClick={() => mount(true)}>
                    <Star className="size-3.5" />
                    设为主责编排
                  </Button>
                )}
                <Button size="sm" variant="danger" loading={pending} onClick={unmount}>
                  从该项目移除
                </Button>
              </>
            )}
          </div>
          {bot.mountedProjects.length > 0 && (
            <div className="border-t border-line pt-3">
              <div className="mb-1.5 text-[12px] text-ink-3">当前已挂载项目</div>
              <div className="flex flex-wrap gap-1.5">
                {bot.mountedProjects.map((mp) => (
                  <Link
                    key={mp.projectId}
                    href={`/pms/projects/${mp.projectId}?view=orca`}
                    className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-panel-soft px-2 py-0.5 text-[12px] text-ink-2 hover:text-ink"
                  >
                    <span className="font-mono text-[11px] text-ink-3">{mp.projectCode}</span>
                    <span>{mp.projectName}</span>
                    {mp.isPrimary && <Star className="size-3 fill-current text-[var(--dot-violet)]" />}
                  </Link>
                ))}
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function NodeWakeWebhookDialog({ node }: { node: BridgeNodeDTO }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");

  const save = () => {
    if (!url.trim()) return;
    void run(() => setBridgeNodeWakeWebhookAction(node.id, { wakeWebhookUrl: url.trim() }), {
      success: "已加密保存节点唤醒 Webhook",
      onSuccess: () => {
        setUrl("");
        setOpen(false);
      },
    });
  };

  const clear = () =>
    run(() => setBridgeNodeWakeWebhookAction(node.id, { clear: true }), {
      success: "已清空节点唤醒 Webhook",
      onSuccess: () => {
        setUrl("");
        setOpen(false);
      },
    });

  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (o) setUrl(""); }}>
      <DialogTrigger asChild>
        <Button size="xs" variant="ghost" data-orca-node-webhook={node.name}>
          <Webhook className="size-3" />
          {node.hasWakeWebhook ? "唤醒已配置" : "唤醒 Webhook"}
        </Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={`配置节点「${node.name}」入站唤醒 Webhook`}
        description="可选：当 OA 有新指令入队时异步触发轻量唤醒（AES-256-GCM 加密存储，绝不回显明文；未配置时 Bridge 轮询照常兜底）。"
        footer={
          <>
            {node.hasWakeWebhook && (
              <Button variant="danger" loading={pending} onClick={clear} data-orca-clear-node-webhook>
                清空配置
              </Button>
            )}
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} disabled={!url.trim()} onClick={save}>
              加密保存
            </Button>
          </>
        }
      >
        <div className="space-y-3 py-1">
          {node.hasWakeWebhook && (
            <div className="rounded-[7px] border border-line bg-panel-soft px-3 py-2 text-[12px] text-ink-2">
              当前已配置：<code className="font-mono">{node.wakeWebhookMasked ?? "（已加密）"}</code>
            </div>
          )}
          <Field label="新的入站唤醒 Webhook URL" hint="支持 HTTPS 或白名单局域网地址；保存后仅显示脱敏域名">
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://bridge-host.example.com/wake"
              className="font-mono text-[12.5px]"
            />
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function NeedsYouItemReplyBox({
  botId,
  item,
}: {
  botId: string;
  item: OrcaBotItem;
}) {
  const { run, pending } = useAction();
  const [selectedDecision, setSelectedDecision] = useState<string>(
    item.decisions.find((d) => d.recommended)?.label ?? item.decisions[0]?.label ?? "",
  );
  const [comment, setComment] = useState("");
  const [sent, setSent] = useState(false);

  if (item.number === null) return null;

  const submit = (overrideDecision?: string) => {
    const decision = overrideDecision ?? selectedDecision;
    if (!decision && !comment.trim()) return;
    void run(
      () =>
        replyOrcaBotItemAction({
          botId,
          itemNumber: item.number!,
          itemUid: item.uid || undefined,
          decisionLabel: decision || undefined,
          comment: comment.trim() || undefined,
        }),
      {
        success: `已入队回复待拍板项 #${item.number}`,
        onSuccess: () => {
          setComment("");
          setSent(true);
        },
      },
    );
  };

  return (
    <div className="mt-2.5 space-y-2 border-t border-line pt-2.5" data-orca-item-reply-box={item.number}>
      {item.decisions.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {item.decisions.map((d, idx) => {
            const active = selectedDecision === d.label;
            return (
              <button
                key={idx}
                type="button"
                disabled={pending}
                onClick={() => setSelectedDecision(active ? "" : d.label)}
                data-orca-item-decision={`${item.number}:${d.label}`}
                className={cn(
                  "oa-row-hover rounded-[6px] border px-2.5 py-1 text-[12px] transition-colors duration-[70ms]",
                  active
                    ? "border-brand bg-brand font-medium text-white"
                    : d.recommended
                      ? "border-line-strong bg-white font-medium text-ink"
                      : "border-line bg-white text-ink-2 hover:text-ink",
                )}
              >
                {d.label}
                {d.recommended && (
                  <span className={cn("ml-1 text-[11px]", active ? "text-white/80" : "text-ink-3")}>（推荐）</span>
                )}
              </button>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={comment}
          disabled={pending}
          onChange={(e) => setComment(e.target.value)}
          placeholder="可选：补充拍板意见或指令…"
          className="h-8 min-w-[200px] flex-1 text-[12.5px]"
          data-orca-item-comment={item.number}
        />
        <Button
          size="xs"
          variant="primary"
          loading={pending}
          disabled={!selectedDecision && !comment.trim()}
          onClick={() => submit()}
          data-orca-item-send={item.number}
        >
          <Send className="size-3" />
          跨端拍板回复
        </Button>
      </div>
      {sent && (
        <div className="text-[11.5px] text-[var(--dot-teal)]">已入队回传至 Orca，Bridge 消费后将自动推进状态。</div>
      )}
    </div>
  );
}

export function OrcaAdminWorkbench({
  initialTab,
  initialQuery,
  initialSessionId,
  nodes,
  hosts,
  repos,
  bots,
  initialSessions,
  initialSessionTotal,
  initialSharedSessionCount,
  projects,
  convertibleProjects = [],
  writableSpaces,
}: {
  initialTab: AdminTab;
  initialQuery: string;
  initialSessionId: string | null;
  nodes: BridgeNodeDTO[];
  hosts: HostDTO[];
  repos: AdminRepoDTO[];
  bots: AdminBotDTO[];
  initialSessions: SessionSummaryDTO[];
  initialSessionTotal: number;
  initialSharedSessionCount: number;
  projects: ProjectOption[];
  convertibleProjects?: OrcaBoundProjectQuickOption[];
  writableSpaces: WritableSpaceOption[];
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [tab, setTab] = useState<AdminTab>(initialTab);
  const [rotatedToken, setRotatedToken] = useState<{ nodeName: string; token: string } | null>(null);
  const [copiedRotated, setCopiedRotated] = useState(false);

  // Repos filters
  const [repoHost, setRepoHost] = useState("");
  const [repoBound, setRepoBound] = useState<"all" | "bound" | "unbound">("all");
  const [repoQuery, setRepoQuery] = useState(initialTab === "repos" ? initialQuery : "");

  // Bot items filters
  const [itemStatusFilter, setItemStatusFilter] = useState<"all" | "needs_you" | "in_progress" | "waiting">("all");
  const [itemBotFilter, setItemBotFilter] = useState("");

  // Sessions filters & live fetch（局部筛选计数与全局总览计数严格分离）
  const [sessions, setSessions] = useState<SessionSummaryDTO[]>(initialSessions);
  const [filteredSessionTotal, setFilteredSessionTotal] = useState(initialSessionTotal);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionQuery, setSessionQuery] = useState(initialTab === "sessions" ? initialQuery : "");
  const [sessionBotId, setSessionBotId] = useState("");
  const [sessionRepoId, setSessionRepoId] = useState("");
  const [sessionHostId, setSessionHostId] = useState("");
  const [sessionKind, setSessionKind] = useState("");
  const [sessionScope, setSessionScope] = useState<"all" | "shared" | "private">("all");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initialSessionId ?? initialSessions[0]?.id ?? null);
  const [mobileShowReader, setMobileShowReader] = useState(Boolean(initialSessionId));

  const buildSessionFilterParams = () => {
    const sp = new URLSearchParams();
    if (sessionQuery.trim()) sp.set("q", sessionQuery.trim());
    if (sessionBotId) sp.set("botId", sessionBotId);
    if (sessionRepoId) sp.set("repoId", sessionRepoId);
    if (sessionHostId) sp.set("hostId", sessionHostId);
    if (sessionKind) sp.set("kind", sessionKind);
    if (sessionScope !== "all") sp.set("scope", sessionScope);
    sp.set("limit", "60");
    return sp;
  };

  const switchTab = (next: AdminTab) => {
    setTab(next);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", next);
    if (next !== "sessions") url.searchParams.delete("session");
    window.history.replaceState(null, "", url);
  };

  // Query sessions when filters change on sessions tab
  useEffect(() => {
    if (tab !== "sessions") return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      const sp = new URLSearchParams();
      if (sessionQuery.trim()) sp.set("q", sessionQuery.trim());
      if (sessionBotId) sp.set("botId", sessionBotId);
      if (sessionRepoId) sp.set("repoId", sessionRepoId);
      if (sessionHostId) sp.set("hostId", sessionHostId);
      if (sessionKind) sp.set("kind", sessionKind);
      if (sessionScope !== "all") sp.set("scope", sessionScope);
      sp.set("limit", "60");
      setSessionLoading(true);
      fetch(`/api/orca/sessions?${sp.toString()}`, { signal: ctrl.signal })
        .then((r) => r.json())
        .then((d) => {
          if (Array.isArray(d.items)) {
            setSessions(d.items);
            setFilteredSessionTotal(typeof d.total === "number" ? d.total : d.items.length);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!ctrl.signal.aborted) setSessionLoading(false);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [tab, sessionQuery, sessionBotId, sessionRepoId, sessionHostId, sessionKind, sessionScope]);

  const filteredRepos = useMemo(() => {
    const q = repoQuery.trim().toLowerCase();
    return repos.filter((r) => {
      if (repoHost && r.hostId !== repoHost) return false;
      if (repoBound === "bound" && r.bindings.length === 0) return false;
      if (repoBound === "unbound" && r.bindings.length > 0) return false;
      if (q) {
        const hay = `${r.displayName} ${r.currentBranch ?? ""} ${r.hostName} ${r.localPath ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [repos, repoHost, repoBound, repoQuery]);

  const allItems = useMemo(() => {
    const list = bots.flatMap((b) =>
      b.activeItems.map((it) => ({
        ...it,
        botId: b.id,
        botName: b.name,
        hostName: b.hostName,
      })),
    );
    return list
      .filter((it) => {
        if (itemBotFilter && it.botId !== itemBotFilter) return false;
        if (itemStatusFilter !== "all" && it.status !== itemStatusFilter) return false;
        return true;
      })
      .sort((a, b) => {
        const rank = (s: string) => (s === "needs_you" ? 0 : s === "in_progress" ? 1 : 2);
        return rank(a.status) - rank(b.status);
      });
  }, [bots, itemBotFilter, itemStatusFilter]);

  const onlineHostCount = hosts.filter((h) => h.online).length;
  const boundRepoCount = repos.filter((r) => r.bindings.length > 0).length;
  const needsYouCount = bots.reduce((s, b) => s + b.activeItems.filter((it) => it.status === "needs_you").length, 0);

  return (
    <>
      <TopBar
        crumbs={[{ label: "Orca 研发协同" }]}
        mobileTitle="Orca 研发"
        actions={
          <>
            <Button size="sm" variant="default" onClick={() => router.refresh()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
            <PairNodeDialog onPairedRefresh={() => router.refresh()} />
          </>
        }
        mobileActions={<PairNodeDialog onPairedRefresh={() => router.refresh()} />}
      />

      <Page wide>
        <PageHeader
          icon={<GitBranch strokeWidth={1.75} />}
          title="Orca 研发协同中心"
          description="集中管理多机 Orca 主机工作区、代码仓库池、专职 Bot 团队与脱敏研发会话，按需同步创建或绑定 OA 开发项目。"
          meta={
            <>
              <span className="inline-flex items-center gap-1.5">
                <span className={cn("inline-block size-[7px] rounded-full", onlineHostCount > 0 ? "bg-[var(--dot-teal)]" : "bg-[var(--dot-gray)]")} />
                主机 <span className="font-mono font-semibold tabular-nums text-ink">{onlineHostCount}/{hosts.length}</span> 在线
              </span>
              <span>
                仓库池 <span className="font-mono font-semibold tabular-nums text-ink">{repos.length}</span>（已绑项目{" "}
                <span className="font-mono font-semibold tabular-nums text-ink">{boundRepoCount}</span>）
              </span>
              <span>
                专职 Bot <span className="font-mono font-semibold tabular-nums text-ink">{bots.length}</span>
                {needsYouCount > 0 && (
                  <>
                    {" "}· 待拍板 <span className="font-mono font-semibold tabular-nums text-[var(--dot-amber)]">{needsYouCount}</span>
                  </>
                )}
              </span>
              <span>
                会话记录 <span className="font-mono font-semibold tabular-nums text-ink">{initialSessionTotal}</span>（已共享{" "}
                <span className="font-mono font-semibold tabular-nums text-ink">{initialSharedSessionCount}</span>）
              </span>
            </>
          }
        />

        {/* 四页签弹簧分段控制器 */}
        <div className="mb-6 max-w-full overflow-x-auto pb-1 [scrollbar-width:none]">
          <SegmentedControl
            ariaLabel="Orca 研发管理视图"
            value={tab}
            onChange={switchTab}
            options={[
              { value: "hosts", label: "连接与主机", icon: <Server className="size-3.5" />, count: hosts.length },
              { value: "repos", label: "仓库池与项目同步", icon: <FolderGit2 className="size-3.5" />, count: repos.length },
              { value: "bots", label: "专职 Bot 团队与 Items", icon: <Bot className="size-3.5" />, count: bots.length },
              { value: "sessions", label: "会话历史中心", icon: <MessageSquareText className="size-3.5" />, count: initialSessionTotal },
            ]}
          />
        </div>

        {/* 轮换 Token 一次性展示弹窗 */}
        <Dialog open={!!rotatedToken} onOpenChange={(o) => !o && setRotatedToken(null)}>
          <DialogContent
            size="md"
            title={`节点「${rotatedToken?.nodeName ?? ""}」新同步密钥`}
            description="旧密钥已立即失效。请更新该开发机 ~/.orca/oa-orca-bridge.json 中的 token 字段；关闭后无法再次查看明文。"
            footer={<Button variant="primary" onClick={() => setRotatedToken(null)}>我已保存</Button>}
          >
            {rotatedToken && (
              <div className="flex items-center justify-between gap-2 rounded-[8px] border border-line bg-sunken px-3 py-2.5">
                <code className="min-w-0 break-all font-mono text-[12.5px] text-ink">{rotatedToken.token}</code>
                <Button
                  size="xs"
                  onClick={() => {
                    void copyWithToast(rotatedToken.token, "已复制新密钥");
                    setCopiedRotated(true);
                    setTimeout(() => setCopiedRotated(false), 1500);
                  }}
                >
                  {copiedRotated ? <Check className="size-3" /> : <Copy className="size-3" />}
                  复制
                </Button>
              </div>
            )}
          </DialogContent>
        </Dialog>

        {/* ───────── Tab 1：连接与主机 ───────── */}
        {tab === "hosts" && (
          <div className="space-y-8" data-orca-tab="hosts">
            <Section title={`已配对 Bridge 节点（${nodes.length}）`} className="mt-0">
              {nodes.length === 0 ? (
                <EmptyState
                  icon={<Server strokeWidth={1.6} />}
                  title="尚未配对任何 Orca 开发机节点"
                  description="点击右上角「配对新节点」，在运行 Orca 的 Windows 台式机或 MacBook 上执行一条命令即可开始增量同步。"
                  action={<PairNodeDialog onPairedRefresh={() => router.refresh()} />}
                />
              ) : (
                <div className="divide-y divide-line border-y border-line">
                  {nodes.map((n) => (
                    <div
                      key={n.id}
                      className="oa-row-hover flex flex-wrap items-center justify-between gap-3 px-2 py-3"
                      data-orca-node={n.name}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14.5px] font-medium text-ink">{n.name}</span>
                          <Badge color={n.enabled ? "green" : "gray"}>{n.enabled ? "已启用" : "已停用"}</Badge>
                          {n.platform && <span className="font-mono text-[11.5px] text-ink-3">{n.platform}</span>}
                          {n.bridgeVersion && <span className="font-mono text-[11.5px] tabular-nums text-ink-4">v{n.bridgeVersion}</span>}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-3">
                          <span className="font-mono tabular-nums">凭据：{n.tokenPrefix}…</span>
                          <span className="font-mono tabular-nums">
                            主机：{n.onlineHostCount}/{n.hostCount} 在线
                          </span>
                          <span className="font-mono tabular-nums">最近同步：{fmtTime(n.lastSyncedAt)}</span>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <NodeWakeWebhookDialog node={n} />
                        <Button
                          size="xs"
                          variant="default"
                          disabled={pending}
                          onClick={() =>
                            run(() => rotateNodeTokenAction(n.id), {
                              success: "已轮换节点同步密钥",
                              onSuccess: (res) => setRotatedToken({ nodeName: res.nodeName, token: res.token }),
                            })
                          }
                        >
                          <KeyRound className="size-3" />
                          轮换密钥
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={pending}
                          onClick={() =>
                            run(() => toggleNodeEnabledAction(n.id, !n.enabled), {
                              success: n.enabled ? "已停用节点" : "已启用节点",
                            })
                          }
                        >
                          <Power className="size-3" />
                          {n.enabled ? "停用" : "启用"}
                        </Button>
                        <ConfirmButton
                          size="xs"
                          variant="ghost"
                          danger
                          title={`吊销节点「${n.name}」的同步凭证？`}
                          description="吊销后旧 Token 立即失效，但已同步到 OA 的仓库、项目绑定与会话历史会完整保留。"
                          confirmText="吊销凭证"
                          onConfirm={() => run(() => revokeNodeAction(n.id), { success: "已吊销节点凭证" })}
                        >
                          吊销
                        </ConfirmButton>
                        <ConfirmButton
                          size="xs"
                          variant="ghost"
                          danger
                          title={`彻底删除节点「${n.name}」？`}
                          description="删除节点将同时清除该节点同步的主机、仓库与会话记录，请确认操作。"
                          confirmText="删除节点"
                          onConfirm={() => run(() => deleteNodeAction(n.id), { success: "已删除同步节点" })}
                        >
                          <Trash2 className="size-3" />
                        </ConfirmButton>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </Section>

            <Section title={`已同步 Orca 主机环境（${hosts.length}）`}>
              {hosts.length === 0 ? (
                <div className="rounded-[10px] border border-dashed border-line-strong py-10 text-center text-[13.5px] text-ink-3">
                  等待已配对节点执行首次 <code className="font-mono">--sync</code> 上报主机环境。
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {hosts.map((h) => (
                    <SpotlightSurface key={h.id} className="rounded-[10px] border border-line bg-white p-4" data-orca-host={h.name}>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[15px] font-semibold text-ink">{h.name}</span>
                            <Badge color={h.online ? "green" : "gray"}>{h.online ? "在线" : "离线"}</Badge>
                            <span className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 font-mono text-[11px] text-ink-3">
                              {h.kind}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-ink-3">
                            <span>上报节点：{h.nodeName}</span>
                            {h.platform && <span className="font-mono">{h.platform}</span>}
                            <span className="font-mono tabular-nums">心跳：{fmtTime(h.lastSeenAt)}</span>
                          </div>
                        </div>
                      </div>

                      <div className="mt-3 flex flex-wrap items-center gap-4 border-t border-line pt-3 text-[12.5px] text-ink-2">
                        <span>
                          仓库 <strong className="font-mono tabular-nums text-ink">{h.repoCount}</strong>
                        </span>
                        <span>
                          Bot <strong className="font-mono tabular-nums text-ink">{h.botCount}</strong>
                        </span>
                        <span>
                          会话 <strong className="font-mono tabular-nums text-ink">{h.sessionCount}</strong>
                        </span>
                      </div>

                      {h.agents.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-1.5">
                          {h.agents.map((a) => (
                            <span
                              key={a.id}
                              className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-panel-soft px-2 py-0.5 text-[11.5px] text-ink-2"
                            >
                              <span className="font-mono font-medium text-ink">{a.name || a.id}</span>
                              {a.models.length > 0 && (
                                <span className="font-mono text-[10.5px] tabular-nums text-ink-4">{a.models.length} 模型</span>
                              )}
                            </span>
                          ))}
                        </div>
                      )}
                    </SpotlightSurface>
                  ))}
                </div>
              )}
            </Section>
          </div>
        )}

        {/* ───────── Tab 2：仓库池与项目同步 ───────── */}
        {tab === "repos" && (
          <div className="space-y-4" data-orca-tab="repos">
            <div className="flex flex-wrap items-center gap-2">
              <label className="relative min-w-[200px] flex-1 sm:max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-4" />
                <Input
                  value={repoQuery}
                  onChange={(e) => setRepoQuery(e.target.value)}
                  placeholder="搜索仓库名、分支或主机…"
                  className="pl-8"
                  data-orca-repo-search
                />
              </label>
              <Select value={repoHost} onChange={(e) => setRepoHost(e.target.value)} className="w-auto min-w-[140px]">
                <option value="">全部主机</option>
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
              </Select>
              <SegmentedControl
                ariaLabel="绑定状态筛选"
                value={repoBound}
                onChange={setRepoBound}
                options={[
                  { value: "all", label: "全部", count: repos.length },
                  { value: "bound", label: "已绑项目", count: boundRepoCount },
                  { value: "unbound", label: "未绑定", count: repos.length - boundRepoCount },
                ]}
              />
            </div>

            {filteredRepos.length === 0 ? (
              <EmptyState
                icon={<FolderGit2 strokeWidth={1.6} />}
                title={repos.length === 0 ? "尚未同步到 Orca 代码仓库" : "没有符合筛选条件的仓库"}
                description={repos.length === 0 ? "请先配对开发机节点并运行同步，即可在此一键同步创建 OA 开发项目。" : "尝试调整搜索词或切换主机筛选。"}
              />
            ) : (
              <div className="divide-y divide-line border-y border-line">
                {filteredRepos.map((repo) => {
                  const primaryRemote = repo.remotes.find((r) => r.webUrl) ?? null;
                  const latestCommit = repo.recentCommits[0] ?? null;
                  return (
                    <div
                      key={repo.id}
                      className="oa-row-hover flex flex-col gap-3 px-2 py-3.5 lg:flex-row lg:items-center lg:justify-between"
                      data-orca-repo-row={repo.displayName}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[15px] font-semibold text-ink">{repo.displayName}</span>
                          <Badge color={repo.hostOnline ? "green" : "gray"}>{repo.hostName}</Badge>
                          {repo.currentBranch && (
                            <span className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 font-mono text-[11.5px] text-ink-2">
                              <GitBranch className="size-3 text-ink-4" />
                              {repo.currentBranch}
                            </span>
                          )}
                          {primaryRemote?.webUrl && (
                            <a
                              href={primaryRemote.webUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[12px] text-link hover:underline"
                            >
                              {primaryRemote.provider === "github"
                                ? "GitHub"
                                : primaryRemote.provider === "forgejo"
                                  ? "Forgejo"
                                  : primaryRemote.provider === "gitlab"
                                    ? "GitLab"
                                    : "远端仓库"}
                              <ExternalLink className="size-3" />
                            </a>
                          )}
                          {repo.worktrees.length > 0 && (
                            <span className="inline-flex items-center gap-1 font-mono text-[11.5px] tabular-nums text-ink-3">
                              <Layers className="size-3 text-ink-4" />
                              {repo.worktrees.length} 工作区
                            </span>
                          )}
                        </div>

                        {repo.localPath && (
                          <div className="mt-1 truncate font-mono text-[11.5px] text-ink-4" title={repo.localPath}>
                            宿主机路径（仅管理员可见）：{repo.localPath}
                          </div>
                        )}

                        {latestCommit && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[12.5px] text-ink-2">
                            <GitCommitHorizontal className="size-3.5 shrink-0 text-ink-4" />
                            <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[11.5px] tabular-nums text-ink">
                              {latestCommit.shortSha}
                            </code>
                            <span className="min-w-0 truncate">{latestCommit.message}</span>
                            {latestCommit.author && <span className="text-ink-3">· {latestCommit.author}</span>}
                            {latestCommit.committedAt && (
                              <span className="font-mono text-[11.5px] tabular-nums text-ink-4">{fmtTime(latestCommit.committedAt)}</span>
                            )}
                          </div>
                        )}

                        {repo.bindings.length > 0 && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <span className="text-[11.5px] text-ink-4">已绑定项目：</span>
                            {repo.bindings.map((b) => (
                              <Link
                                key={b.id}
                                href={`/pms/projects/${b.projectId}?view=orca`}
                                className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-white px-2 py-0.5 text-[12px] text-ink transition-colors duration-[70ms] hover:border-line-strong"
                              >
                                <span className="font-mono text-[11px] tabular-nums text-ink-3">{b.projectCode}</span>
                                <span>{b.projectName}</span>
                              </Link>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <SyncProjectDialog repo={repo} bots={bots} onCreated={() => router.refresh()} />
                        <BindRepoDialog repo={repo} projects={projects} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ───────── Tab 3：专职 Bot 团队与 Items ───────── */}
        {tab === "bots" && (
          <div className="space-y-8" data-orca-tab="bots">
            <Section title={`Orca 专职 Bot 花名册（${bots.length}）`} className="mt-0">
              {bots.length === 0 ? (
                <EmptyState
                  icon={<Bot strokeWidth={1.6} />}
                  title="尚未同步到专职 Bot"
                  description="配对并同步包含专职 Bot（如 Mimo、前端工程师、文档维护、发行说明）的 Orca 主机后，将在此集中编排管理。"
                />
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {bots.map((bot) => {
                    const roleMeta = BOT_ROLE_META[bot.roleTag];
                    const needsYou = bot.activeItems.filter((it) => it.status === "needs_you").length;
                    return (
                      <SpotlightSurface
                        key={bot.id}
                        className="flex flex-col justify-between rounded-[10px] border border-line bg-white p-4"
                        data-orca-bot-card={bot.name}
                      >
                        <div>
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-[15px] font-semibold text-ink">{bot.name}</span>
                                <Badge color={roleMeta.color}>{roleMeta.label}</Badge>
                                <Badge color={bot.paused ? "gray" : "green"}>{bot.paused ? "已暂停" : "就绪"}</Badge>
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[12px] text-ink-3">
                                <span>主机：{bot.hostName}</span>
                                {bot.agent && <span className="font-mono">{bot.agent}</span>}
                                <span className="font-mono tabular-nums">对话 {bot.chatCount}</span>
                                {needsYou > 0 && (
                                  <span className="font-mono tabular-nums text-[var(--dot-amber)]">待拍板 {needsYou}</span>
                                )}
                              </div>
                            </div>
                            <Select
                              aria-label={`${bot.name} 角色分类`}
                              value={bot.roleTag}
                              disabled={pending}
                              onChange={(e) =>
                                run(() => updateBotRoleTagAction(bot.id, e.target.value as BotRoleTag), {
                                  success: `已更新「${bot.name}」角色分类`,
                                })
                              }
                              className="h-7 w-auto min-w-[104px] text-[12px]"
                            >
                              {BOT_ROLE_TAGS.map((t) => (
                                <option key={t} value={t}>
                                  {BOT_ROLE_META[t].label}
                                </option>
                              ))}
                            </Select>
                          </div>

                          {bot.specialty && <p className="mt-2.5 text-[13px] leading-relaxed text-ink-2">{bot.specialty}</p>}
                        </div>

                        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {bot.mountedProjects.length === 0 ? (
                              <span className="text-[12px] text-ink-4">未挂载到任何 OA 项目</span>
                            ) : (
                              bot.mountedProjects.map((mp) => (
                                <Link
                                  key={mp.projectId}
                                  href={`/pms/projects/${mp.projectId}?view=orca`}
                                  className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-ink-2 hover:text-ink"
                                >
                                  <span className="font-mono text-[10.5px] text-ink-3">{mp.projectCode}</span>
                                  <span>{mp.projectName}</span>
                                  {mp.isPrimary && <Star className="size-2.5 fill-current text-[var(--dot-violet)]" />}
                                </Link>
                              ))
                            )}
                          </div>
                          <MountBotProjectsDialog bot={bot} allBots={bots} projects={projects} />
                        </div>
                      </SpotlightSurface>
                    );
                  })}
                </div>
              )}
            </Section>

            <Section
              title={
                <span className="inline-flex items-center gap-2">
                  <ShieldAlert className="size-3.5 text-ink-3" />
                  Bot 活跃 Items 与待拍板镜像（仅 orca:admin 可见）
                </span>
              }
              actions={
                <div className="flex flex-wrap items-center gap-2">
                  <Select value={itemBotFilter} onChange={(e) => setItemBotFilter(e.target.value)} className="h-8 w-auto min-w-[120px] text-[12.5px]">
                    <option value="">全部 Bot</option>
                    {bots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </Select>
                  <SegmentedControl
                    ariaLabel="Item 状态筛选"
                    value={itemStatusFilter}
                    onChange={setItemStatusFilter}
                    options={[
                      { value: "all", label: "全部" },
                      { value: "needs_you", label: "待拍板", count: needsYouCount },
                      { value: "in_progress", label: "进行中" },
                      { value: "waiting", label: "等待中" },
                    ]}
                  />
                </div>
              }
            >
              {allItems.length === 0 ? (
                <div className="rounded-[10px] border border-dashed border-line-strong py-10 text-center text-[13.5px] text-ink-3">
                  当前没有活跃的 Bot 跟踪事项（Items）。
                </div>
              ) : (
                <div className="divide-y divide-line border-y border-line" data-orca-bot-items>
                  {allItems.map((it) => (
                    <div key={`${it.botId}:${it.uid || it.title}`} className="oa-row-hover px-2 py-3.5">
                      <div className="flex flex-wrap items-center gap-2">
                        {it.number !== null && (
                          <span className="font-mono text-[12px] font-semibold tabular-nums text-ink-3">#{it.number}</span>
                        )}
                        <StatusBadge map={ITEM_STATUS_META} value={it.status} />
                        <span className="text-[14.5px] font-medium text-ink">{it.title}</span>
                        <span className="ml-auto text-[12px] text-ink-3">
                          {it.botName} · {it.hostName}
                        </span>
                      </div>
                      {(it.gist || it.questionText) && (
                        <div className="mt-2 rounded-[8px] border border-line bg-panel-soft px-3.5 py-2.5 text-[13px] text-ink-2">
                          {it.status === "needs_you" && (
                            <div className="mb-1 flex items-center gap-1.5 text-[12px] font-medium text-ink">
                              <AlertCircle className="size-3.5 text-[var(--dot-amber)]" />
                              需要你拍板
                            </div>
                          )}
                          <p className="whitespace-pre-line leading-relaxed">{it.questionText || it.gist}</p>
                          {it.status === "needs_you" && it.number !== null ? (
                            <NeedsYouItemReplyBox botId={it.botId} item={it} />
                          ) : (
                            it.decisions.length > 0 && (
                              <div className="mt-2.5 flex flex-wrap gap-1.5">
                                {it.decisions.map((d, idx) => (
                                  <span
                                    key={idx}
                                    className={cn(
                                      "rounded-[6px] border px-2 py-1 text-[12px]",
                                      d.recommended ? "border-brand bg-white font-medium text-ink" : "border-line bg-white text-ink-2",
                                    )}
                                  >
                                    {d.label}
                                    {d.recommended && <span className="ml-1 text-[11px] text-ink-3">（推荐）</span>}
                                  </span>
                                ))}
                              </div>
                            )
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </Section>
          </div>
        )}

        {/* ───────── Tab 4：会话历史中心 ───────── */}
        {tab === "sessions" && (
          <div className="space-y-4" data-orca-tab="sessions">
            <div className="flex flex-wrap items-center gap-2">
              <label className="relative min-w-[200px] flex-1 sm:max-w-xs">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-4" />
                <Input
                  value={sessionQuery}
                  onChange={(e) => setSessionQuery(e.target.value)}
                  placeholder="搜索会话标题或对话正文…"
                  className="pl-8"
                  data-orca-session-search
                />
              </label>
              <Select value={sessionBotId} onChange={(e) => setSessionBotId(e.target.value)} className="w-auto min-w-[120px]">
                <option value="">全部 Bot</option>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </Select>
              <Select value={sessionRepoId} onChange={(e) => setSessionRepoId(e.target.value)} className="w-auto min-w-[120px]">
                <option value="">全部仓库</option>
                {repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.displayName}
                  </option>
                ))}
              </Select>
              <Select value={sessionHostId} onChange={(e) => setSessionHostId(e.target.value)} className="w-auto min-w-[120px]">
                <option value="">全部主机</option>
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                  </option>
                ))}
              </Select>
              <Select value={sessionKind} onChange={(e) => setSessionKind(e.target.value)} className="w-auto min-w-[120px]">
                <option value="">全部类型</option>
                {Object.entries(SESSION_KIND_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </Select>
              <SegmentedControl
                ariaLabel="会话共享状态"
                value={sessionScope}
                onChange={setSessionScope}
                options={[
                  { value: "all", label: "全部" },
                  { value: "shared", label: "已共享" },
                  { value: "private", label: "仅私有" },
                ]}
              />
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
              {/* 左侧会话列表 */}
              <div className={cn("min-w-0 overflow-hidden rounded-[10px] border border-line bg-white", mobileShowReader && "max-lg:hidden")}>
                <div className="flex items-center justify-between border-b border-line bg-panel-soft px-3.5 py-2 text-[12px] text-ink-3">
                  <span>共 {filteredSessionTotal} 条会话</span>
                  {sessionLoading && <span className="font-mono">检索中…</span>}
                </div>
                {sessions.length === 0 ? (
                  <div className="px-4 py-12 text-center text-[13px] text-ink-3">没有匹配的 Orca 会话记录</div>
                ) : (
                  <div className="max-h-[68vh] divide-y divide-line overflow-y-auto">
                    {sessions.map((s) => {
                      const active = selectedSessionId === s.id;
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => {
                            setSelectedSessionId(s.id);
                            setMobileShowReader(true);
                          }}
                          data-orca-session-item={s.id}
                          className={cn(
                            "oa-row-hover block w-full px-3.5 py-3 text-left",
                            active && "bg-active",
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">{s.title}</span>
                            {s.sharedProjectId ? (
                              <Share2 className="size-3.5 shrink-0 text-[var(--dot-teal)]" aria-label="已共享至项目" />
                            ) : (
                              <Lock className="size-3 shrink-0 text-ink-4" aria-label="仅管理员私有" />
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-ink-3">
                            <StatusBadge map={SESSION_STATE_META} value={s.state} className="text-[11px]" />
                            {s.botName && <span>{s.botName}</span>}
                            {s.repoName && <span className="font-mono">{s.repoName}</span>}
                            <span className="ml-auto font-mono tabular-nums text-ink-4">{fmtTime(s.lastActivityAt)}</span>
                          </div>
                          {s.sharedProjectName && (
                            <div className="mt-1 truncate text-[11px] text-ink-3">共享至：{s.sharedProjectName}</div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 右侧会话详情阅读器 */}
              <div className={cn("min-w-0", !mobileShowReader && "max-lg:hidden")}>
                <SessionReader
                  sessionId={selectedSessionId}
                  canShare
                  projects={projects}
                  convertibleProjects={convertibleProjects}
                  writableSpaces={writableSpaces}
                  onBack={() => setMobileShowReader(false)}
                  onSharedChanged={() => {
                    router.refresh();
                    // 完整保留当前所有筛选条件（q / botId / repoId / hostId / kind / scope）同步刷新局部列表
                    const sp = buildSessionFilterParams();
                    fetch(`/api/orca/sessions?${sp.toString()}`)
                      .then((r) => r.json())
                      .then((d) => {
                        if (Array.isArray(d.items)) {
                          setSessions(d.items);
                          setFilteredSessionTotal(typeof d.total === "number" ? d.total : d.items.length);
                        }
                      })
                      .catch(() => {});
                  }}
                />
              </div>
            </div>
          </div>
        )}
      </Page>
    </>
  );
}
