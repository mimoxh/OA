"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  ChevronDown,
  ChevronRight,
  FileUp,
  GitBranch,
  ListPlus,
  Loader2,
  Lock,
  Mail,
  Send,
  Server,
  Share2,
  User,
  Wrench,
} from "lucide-react";
import {
  convertSessionToTaskAction,
  exportSessionToDocAction,
  sendOrcaSessionMessageAction,
  setSessionSharedProjectAction,
} from "@/app/(app)/orca/actions";
import {
  BOT_ROLE_META,
  SESSION_KIND_LABELS,
  SESSION_STATE_META,
  type OrcaBoundProjectQuickOption,
  type OrcaExecutionMode,
  type SessionDetailDTO,
  type SessionEntryDTO,
  type WritableSpaceOption,
} from "@/lib/orca/types";
import { subscribeRealtime } from "@/components/realtime/provider";
import { isHardClosedChatState, isInactiveChatState } from "@/lib/orca/v3/chat-state";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { StatusBadge } from "@/components/ui/badge";
import { Button, LinkButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  foldChatStreamEntries,
  tokenizeChatInlineRefs,
  type FoldedChatStreamItem,
  type ReaderEntry,
} from "@/lib/orca/v3/ui-shared";
import type { ProjectOption } from "@/lib/orca/types";

export function formatShortTime(iso: string | null | undefined) {
  return formatDateTime(iso);
}

function ToolGroupChip({ entry }: { entry: SessionEntryDTO }) {
  const [open, setOpen] = useState(false);
  const tg = entry.toolGroup;
  const count = tg?.count ?? 1;
  const tools = tg?.tools ?? [];

  return (
    <div className="my-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="oa-row-hover inline-flex max-w-full items-center gap-1.5 rounded-[7px] border border-line bg-panel-soft px-2.5 py-1 text-[12px] text-ink-3"
      >
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        <Wrench className="size-3 shrink-0" />
        <span>
          执行了 <span className="font-mono font-medium tabular-nums text-ink-2">{count}</span> 次工具调用
        </span>
        {tools.length > 0 && !open && (
          <span className="truncate font-mono text-[11px] text-ink-4">
            （{tools.slice(0, 3).map((t) => `${t.name}×${t.count}`).join(", ")}
            {tools.length > 3 ? "…" : ""}）
          </span>
        )}
      </button>
      {open && tools.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5 pl-4">
          {tools.map((t) => (
            <span
              key={t.name}
              className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-canvas px-2 py-0.5 font-mono text-[11.5px] tabular-nums text-ink-2"
            >
              <span>{t.name}</span>
              <span className="text-ink-4">×{t.count}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function FoldedToolsChip({ group }: { group: { key: string; count: number; summary: string; entries: ReaderEntry[] } }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="my-1.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="oa-row-hover inline-flex max-w-full items-center gap-1.5 rounded-[7px] border border-line bg-panel-soft px-2.5 py-1 text-[12px] text-ink-3"
        data-orca-folded-tools
      >
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        <Wrench className="size-3 shrink-0" />
        <span>
          工具调用 <span className="font-mono font-medium tabular-nums text-ink-2">×{group.count}</span>
        </span>
        {!open && <span className="truncate font-mono text-[11px] text-ink-4">（{group.summary}）</span>}
      </button>
      {open && (
        <div className="mt-1.5 space-y-1 pl-4">
          {group.entries.slice(0, 30).map((e) => (
            <div key={e.id} className="truncate font-mono text-[11.5px] text-ink-3">
              {(e.toolGroup as { name?: string } | null)?.name ?? "工具调用"}
            </div>
          ))}
          {group.entries.length > 30 && <div className="text-[11px] text-ink-4">… 共 {group.count} 条</div>}
        </div>
      )}
    </div>
  );
}

function FoldedSystemMailChip({
  group,
  renderInlineRefs,
}: {
  group: Extract<FoldedChatStreamItem, { type: "system_mail" }>;
  renderInlineRefs: (seg: string, key: string) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="my-1.5" data-orca-system-mail-group>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="oa-row-hover inline-flex max-w-full items-center gap-1.5 rounded-[7px] border border-line bg-panel-soft px-2.5 py-1 text-[12px] text-ink-3"
        data-orca-system-mail-toggle
      >
        {open ? <ChevronDown className="size-3 shrink-0" /> : <ChevronRight className="size-3 shrink-0" />}
        <Mail className="size-3 shrink-0" />
        <span>
          系统信件 <span className="font-mono font-medium tabular-nums text-ink-2">×{group.count}</span>
        </span>
        {!open && group.summary && (
          <span className="truncate text-[11.5px] text-ink-4">· 来自 {group.summary}</span>
        )}
      </button>
      {open && (
        <div className="mt-1.5 space-y-2 border-l border-line pl-3" data-orca-system-mail-expanded>
          {group.entries.map((m) => (
            <div key={m.id} className="rounded-[7px] border border-line bg-panel-soft/70 px-3 py-2 text-[12.5px]">
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-3">
                <span className="font-medium text-ink-2">
                  来自 {m.mailFrom}
                  {m.mailType && <span className="ml-1.5 font-mono text-[11px] text-ink-4">({m.mailType})</span>}
                </span>
                {m.occurredAt && (
                  <span className="font-mono text-[11px] tabular-nums text-ink-4" suppressHydrationWarning>
                    {formatShortTime(m.occurredAt)}
                  </span>
                )}
              </div>
              <div className="min-w-0 text-[13px] leading-relaxed text-ink-2">
                <SimpleMarkdown source={m.content} compact renderText={renderInlineRefs} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 共享的会话流渲染核心：供 SessionReader 与三栏 ChatStream 复用。 */
export function SessionStreamEntries({
  detail,
  optimistic = [],
  onRetryOptimistic,
  onSelectItemNumber,
  onLoadMore,
  loadingMore = false,
}: {
  detail: SessionDetailDTO;
  optimistic?: { id: string; text: string; failed?: boolean }[];
  onRetryOptimistic?: (id: string) => void;
  onSelectItemNumber?: (num: number) => void;
  onLoadMore?: () => void;
  loadingMore?: boolean;
}) {
  const [showNoReply, setShowNoReply] = useState(false);

  const taskRefs = useMemo(() => detail.taskRefs ?? [], [detail.taskRefs]);
  const oaSentTexts = useMemo(
    () => new Set((detail.outbox ?? []).map((o) => o.text.trim()).filter(Boolean)),
    [detail.outbox],
  );

  const renderInlineRefs = useCallback(
    (seg: string, key: string) => {
      const tokens = tokenizeChatInlineRefs(seg, taskRefs);
      if (tokens.length === 1 && tokens[0].type === "text") return seg;
      return (
        <span key={key}>
          {tokens.map((tok, idx) => {
            if (tok.type === "text") return <span key={idx}>{tok.value}</span>;
            if (tok.type === "item_ref") {
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onSelectItemNumber?.(tok.number)}
                  className="oa-row-hover mx-0.5 inline-flex items-center rounded-[5px] border border-line bg-panel-soft px-1.5 py-px font-mono text-[11.5px] tabular-nums text-ink-2 hover:border-line-strong hover:text-ink"
                  data-orca-inline-item-ref={tok.number}
                >
                  #{tok.number}
                </button>
              );
            }
            return (
              <Link
                key={idx}
                href={tok.href}
                title={tok.title}
                className="oa-row-hover mx-0.5 inline-flex items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-px font-mono text-[11.5px] tabular-nums text-ink hover:border-line-strong"
                data-orca-inline-task-ref={tok.code}
              >
                <span>{tok.code}</span>
              </Link>
            );
          })}
        </span>
      );
    },
    [taskRefs, onSelectItemNumber],
  );

  const { items: foldedItems, hiddenNoReplyCount } = useMemo(
    () => foldChatStreamEntries(detail.entries as ReaderEntry[], { showNoReply }),
    [detail.entries, showNoReply],
  );

  const outboxBubbles = useMemo(() => {
    const entryTexts = new Set(detail.entries.map((e) => e.content.trim()));
    const serverRows = (detail.outbox ?? []).filter((o) => o.status !== "delivered" || !entryTexts.has(o.text.trim()));
    const serverTexts = new Set(serverRows.map((o) => o.text.trim()));
    const localRows = optimistic.filter((o) => !entryTexts.has(o.text.trim()) && !serverTexts.has(o.text.trim()));
    return [
      ...serverRows.map((o) => ({
        key: o.id,
        text: o.text,
        status: o.status,
        error: o.error,
        retry: null as string | null,
      })),
      ...localRows.map((o) => ({
        key: o.id,
        text: o.text,
        status: (o.failed ? "failed" : "queued") as "queued" | "failed",
        error: null as string | null,
        retry: o.failed ? o.id : null,
      })),
    ];
  }, [detail.entries, detail.outbox, optimistic]);

  const statusText = { queued: "已入队", running: "回复中", delivered: "已送达", failed: "发送失败" } as const;

  return (
    <div className="min-w-0 space-y-3">
      {detail.hasGap && (
        <div className="rounded-[7px] border border-line bg-panel-soft px-3 py-1.5 text-center text-[12px] text-ink-3" data-orca-session-gap>
          更早的历史尚未同步（窗口缺口）
        </div>
      )}

      {detail.entries.length === 0 ? (
        <div className="space-y-3">
          {detail.lastAsked && (
            <div className="rounded-[9px] border border-line bg-sunken/70 px-3.5 py-2.5">
              <div className="mb-1 flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
                <User className="size-3" />
                最近提问摘要
              </div>
              <SimpleMarkdown source={detail.lastAsked} compact renderText={renderInlineRefs} />
            </div>
          )}
          {detail.lastSaid && detail.lastSaid.trim() !== "NO_REPLY" && (
            <div className="rounded-[9px] border border-line bg-canvas px-3.5 py-2.5">
              <div className="mb-1 flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
                <Bot className="size-3" />
                {detail.botName ?? detail.agent ?? "Orca 助手"}
              </div>
              <SimpleMarkdown source={detail.lastSaid} compact renderText={renderInlineRefs} />
            </div>
          )}
          {!detail.lastAsked && !detail.lastSaid && (
            <div className="py-8 text-center text-[13px] text-ink-3">该会话暂无可展示的对话轮次记录。</div>
          )}
        </div>
      ) : (
        <>
          {foldedItems.map((folded) => {
            if (folded.type === "tools") {
              return <FoldedToolsChip key={folded.key} group={folded} />;
            }
            if (folded.type === "system_mail") {
              return <FoldedSystemMailChip key={folded.key} group={folded} renderInlineRefs={renderInlineRefs} />;
            }
            const entry = folded.entry;
            if (entry.kind === "tool_group") {
              return <ToolGroupChip key={entry.id} entry={entry as SessionEntryDTO} />;
            }
            const isUser = entry.role === "user";
            const fromOa =
              isUser &&
              (oaSentTexts.has(entry.content.trim()) ||
                entry.content.includes("【OA 拍板】") ||
                entry.content.includes("--- OA 任务上下文"));
            return (
              <div
                key={entry.id}
                className={cn(
                  "min-w-0 rounded-[9px] border px-3.5 py-2.5",
                  isUser ? "border-line bg-sunken/65" : "border-line bg-canvas",
                )}
                data-orca-stream-entry={entry.role}
              >
                <div className="mb-1 flex items-center justify-between gap-2 text-[12px] text-ink-3">
                  <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
                    {isUser ? <User className="size-3.5 text-ink-3" /> : <Bot className="size-3.5 text-ink-3" />}
                    <span>{isUser ? "我" : (detail.botName ?? detail.agent ?? "Orca 助手")}</span>
                    {fromOa && (
                      <span className="text-[11px] font-normal text-ink-4" data-orca-from-oa>
                        由 OA 发送
                      </span>
                    )}
                  </span>
                  <span className="font-mono text-[11px] tabular-nums text-ink-4" suppressHydrationWarning>
                    #{entry.seq + 1}
                    {entry.occurredAt ? ` · ${formatShortTime(entry.occurredAt)}` : ""}
                  </span>
                </div>
                <div className="min-w-0 break-words text-[14px] leading-relaxed text-ink [overflow-wrap:anywhere]">
                  <SimpleMarkdown source={entry.content} compact renderText={renderInlineRefs} />
                </div>
              </div>
            );
          })}

          {outboxBubbles.map((row) => (
            <div key={row.key} className="ml-auto w-fit max-w-[85%] rounded-[9px] border border-line bg-sunken/65 px-3.5 py-2.5" data-orca-outbox-bubble>
              <div className="mb-1 flex items-center justify-between gap-3 text-[12px] text-ink-3">
                <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
                  <User className="size-3.5 text-ink-3" />
                  我（由 OA 发送）
                </span>
                <span className={cn("inline-flex items-center gap-1 text-[11.5px]", row.status === "failed" ? "text-danger" : "text-ink-3")}>
                  {(row.status === "queued" || row.status === "running") && <Loader2 className="size-3 animate-spin" />}
                  {statusText[row.status as keyof typeof statusText] ?? row.status}
                  {row.retry && onRetryOptimistic && (
                    <button type="button" className="ml-1 underline underline-offset-2" onClick={() => onRetryOptimistic(row.retry!)}>
                      重试
                    </button>
                  )}
                </span>
              </div>
              <div className="min-w-0 break-words text-[14px] leading-relaxed text-ink [overflow-wrap:anywhere]">
                <SimpleMarkdown source={row.text} compact renderText={renderInlineRefs} />
              </div>
              {row.error && <div className="mt-1 text-[11.5px] text-danger">{row.error}</div>}
            </div>
          ))}

          {hiddenNoReplyCount > 0 && (
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => setShowNoReply((v) => !v)}
                className="text-[11.5px] text-ink-4 transition-colors duration-instant hover:text-ink-2"
                data-orca-toggle-noreply
              >
                {showNoReply
                  ? `隐藏 ${hiddenNoReplyCount} 条空回复`
                  : `显示已隐藏的 ${hiddenNoReplyCount} 条空回复`}
              </button>
            </div>
          )}
        </>
      )}

      {detail.hasMore && onLoadMore && (
        <div className="flex justify-center pt-2">
          <Button size="sm" loading={loadingMore} onClick={onLoadMore}>
            加载更多对话轮次（已加载 {detail.entries.length} / {detail.totalEntries}）
          </Button>
        </div>
      )}
    </div>
  );
}

export function ShareSessionDialog({
  session,
  projects,
  onChanged,
  size = "sm",
  className,
}: {
  session: SessionDetailDTO;
  projects: ProjectOption[];
  onChanged?: (projectId: string | null) => void;
  size?: "xs" | "sm";
  className?: string;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(session.sharedProjectId ?? "");

  const save = () =>
    run(() => setSessionSharedProjectAction(session.id, selected || null), {
      success: selected ? "已共享会话至所选 OA 开发项目" : "已取消共享，恢复为仅管理员私有",
      onSuccess: (res) => {
        setOpen(false);
        onChanged?.(res.sharedProjectId);
      },
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setSelected(session.sharedProjectId ?? "");
      }}
    >
      <DialogTrigger asChild>
        <Button size={size} variant="default" className={className} data-orca-share-session>
          <Share2 className="size-3.5" />
          {session.sharedProjectId ? "管理共享" : "共享到项目"}
        </Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title="会话项目共享设置"
        description="默认所有 Orca 会话仅对管理员私有。关联至 OA 开发项目后，该项目有访问权的成员即可在「代码与 Orca」页签阅读此会话全文。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} onClick={save} data-orca-confirm-share-session>
              保存设置
            </Button>
          </>
        }
      >
        <div className="space-y-3 py-1">
          <Field label="共享关联目标项目">
            <Select value={selected} onChange={(e) => setSelected(e.target.value)} data-orca-share-project-select>
              <option value="">不共享（仅 orca:admin 私有）</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  [{p.code}] {p.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ExportDocDialog({
  session,
  spaces,
  size = "sm",
  className,
}: {
  session: SessionDetailDTO;
  spaces: WritableSpaceOption[];
  size?: "xs" | "sm";
  className?: string;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [spaceId, setSpaceId] = useState(spaces[0]?.id ?? "");
  const [title, setTitle] = useState(`[Orca 会话] ${session.title}`);
  const [exported, setExported] = useState<{ documentId: string; title: string; href: string } | null>(null);

  const submit = () => {
    if (!spaceId) return;
    void run(() => exportSessionToDocAction({ sessionId: session.id, spaceId, title: title.trim() || undefined }), {
      success: "已沉淀为 OA 云文档",
      refresh: false,
      onSuccess: (res) => setExported(res),
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setSpaceId(spaces[0]?.id ?? "");
          setTitle(`[Orca 会话] ${session.title}`.slice(0, 180));
          setExported(null);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size={size} variant="default" disabled={spaces.length === 0} className={className} data-orca-export-doc>
          <FileUp className="size-3.5" />
          导出为文档
        </Button>
      </DialogTrigger>
      <DialogContent
        size="md"
        title="一键沉淀为 OA 云文档"
        description="将整段会话元信息、Markdown 推导正文与工具摘要排版生成一篇可协作的 OA 云文档。"
        footer={
          exported ? (
            <>
              <Button onClick={() => setOpen(false)}>关闭</Button>
              <LinkButton variant="primary" href={exported.href} data-orca-open-exported-doc>
                打开云文档
                <ArrowRight className="size-3.5" />
              </LinkButton>
            </>
          ) : (
            <>
              <Button onClick={() => setOpen(false)}>取消</Button>
              <Button variant="primary" loading={pending} disabled={!spaceId} onClick={submit} data-orca-confirm-export-doc>
                生成云文档
              </Button>
            </>
          )
        }
      >
        {exported ? (
          <div className="rounded-[10px] border border-line bg-panel-soft p-4">
            <div className="flex items-center gap-2 text-[14.5px] font-semibold text-ink">
              <span className="inline-block size-[7px] rounded-full bg-[var(--dot-teal)]" />
              云文档已生成
            </div>
            <p className="mt-1.5 text-[13.5px] text-ink-2">文档「{exported.title}」已保存到所选知识库空间。</p>
            <div className="mt-2.5">
              <Link href={exported.href} className="inline-flex items-center gap-1 text-[13.5px] font-medium text-link hover:underline">
                查看文档页面
                <ArrowRight className="size-3.5" />
              </Link>
            </div>
          </div>
        ) : (
          <div className="space-y-3 py-1">
            <Field label="目标知识库空间" required hint="仅显示当前账号拥有编辑权限的空间">
              <Select value={spaceId} onChange={(e) => setSpaceId(e.target.value)} data-orca-export-space-select>
                {spaces.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.isPersonal ? "（个人）" : s.visibility === "PRIVATE" ? "（私有）" : "（公开）"}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="文档标题" required>
              <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} data-orca-export-title />
            </Field>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ConvertSessionToTaskDialog({
  session,
  projects,
  size = "sm",
  variant = "primary",
  className,
}: {
  session: SessionDetailDTO;
  projects: OrcaBoundProjectQuickOption[];
  size?: "xs" | "sm";
  variant?: "primary" | "default";
  className?: string;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const initialProject =
    projects.find((p) => p.projectId === session.sharedProjectId) ?? projects[0] ?? null;

  const [projectId, setProjectId] = useState(initialProject?.projectId ?? "");
  const [title, setTitle] = useState(session.title.slice(0, 180));
  const [repoId, setRepoId] = useState(initialProject?.repos[0]?.id ?? "");
  const [botId, setBotId] = useState("");
  const [branch, setBranch] = useState(initialProject?.repos[0]?.targetBranch ?? "main");
  const [executionMode, setExecutionMode] = useState<OrcaExecutionMode>("PLAN_FIRST");
  const [acceptanceNotes, setAcceptanceNotes] = useState("");
  const [autoDispatch, setAutoDispatch] = useState(true);
  const [created, setCreated] = useState<{ taskId: string; code: string; href: string } | null>(null);

  const selectedProject = projects.find((p) => p.projectId === projectId) ?? projects[0] ?? null;

  const applyProject = (pid: string) => {
    setProjectId(pid);
    const p = projects.find((x) => x.projectId === pid);
    const r = p?.repos.find((x) => x.isPrimary) ?? p?.repos[0];
    const matchedBot = p?.bots.find((b) => b.id === session.botId) ?? p?.bots.find((b) => b.isPrimary) ?? p?.bots[0];
    setRepoId(r?.id ?? "");
    setBranch(r?.targetBranch ?? "main");
    setBotId(matchedBot?.id ?? "");
  };

  const submit = () => {
    if (!projectId || !title.trim()) return;
    void run(
      () =>
        convertSessionToTaskAction(session.id, {
          projectId,
          title: title.trim(),
          targetRepoId: repoId || undefined,
          assignedBotId: botId || undefined,
          baseBranch: branch.trim() || undefined,
          executionMode,
          acceptanceNotes: acceptanceNotes.trim() || null,
          autoDispatch,
        }),
      {
        success: "已将 Orca 会话转为 OA 开发任务",
        onSuccess: (res) => setCreated({ taskId: res.taskId, code: res.code, href: res.href }),
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          const initP = projects.find((p) => p.projectId === session.sharedProjectId) ?? projects[0];
          setCreated(null);
          setTitle(session.title.slice(0, 180));
          setAcceptanceNotes("");
          setAutoDispatch(true);
          setExecutionMode("PLAN_FIRST");
          if (initP) applyProject(initP.projectId);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size={size} variant={variant} className={className} data-orca-convert-to-task>
          <ListPlus className="size-3.5" />
          转为开发任务
        </Button>
      </DialogTrigger>
      <DialogContent
        size="md"
        title="将 Orca 会话转为 OA 开发任务"
        description="自动带入会话题纲摘要并双向关联原会话，可直接指派给目标项目已装配的专职 Bot 启动规划开发闭环。"
        footer={
          created ? (
            <>
              <Button onClick={() => setOpen(false)}>关闭</Button>
              <LinkButton variant="primary" href={created.href} data-orca-open-created-task>
                打开任务 <span className="font-mono">{created.code}</span>
                <ArrowRight className="size-3.5" />
              </LinkButton>
            </>
          ) : (
            <>
              <Button onClick={() => setOpen(false)}>取消</Button>
              <Button
                variant="primary"
                loading={pending}
                disabled={!projectId || !title.trim()}
                onClick={submit}
                data-orca-confirm-convert-task
              >
                创建开发任务
              </Button>
            </>
          )
        }
      >
        {created ? (
          <div className="rounded-[10px] border border-line bg-panel-soft p-4" data-orca-converted-task-result>
            <div className="flex items-center gap-2 text-[14.5px] font-semibold text-ink">
              <span className="inline-block size-[7px] rounded-full bg-[var(--dot-teal)]" />
              开发任务已创建（<span className="font-mono tabular-nums">{created.code}</span>）
            </div>
            <p className="mt-1.5 text-[13px] text-ink-2">已双向关联当前 Orca 会话，可立即前往任务研发舱跟进规划与 PR 进度。</p>
          </div>
        ) : (
          <div className="space-y-3 py-1">
            <Field label="任务标题" required>
              <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} data-orca-convert-title />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="目标已绑定开发项目" required>
                <Select
                  value={projectId}
                  onChange={(e) => applyProject(e.target.value)}
                  data-orca-convert-project
                >
                  {projects.map((p) => (
                    <option key={p.projectId} value={p.projectId}>
                      [{p.code}] {p.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="指派专职 Bot">
                <Select value={botId} onChange={(e) => setBotId(e.target.value)} data-orca-convert-bot>
                  {(selectedProject?.bots ?? []).map((b) => (
                    <option key={b.id} value={b.id}>
                      Orca · {b.name}（{BOT_ROLE_META[b.roleTag].label}
                      {b.isPrimary ? " · 主责" : ""}）
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="目标代码仓库">
                <Select
                  value={repoId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setRepoId(id);
                    const matched = selectedProject?.repos.find((r) => r.id === id);
                    if (matched) setBranch(matched.targetBranch);
                  }}
                >
                  {(selectedProject?.repos ?? []).map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.displayName}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="基线分支">
                <Input value={branch} onChange={(e) => setBranch(e.target.value)} className="font-mono" />
              </Field>
            </div>
            <Field label="执行模式">
              <Select value={executionMode} onChange={(e) => setExecutionMode(e.target.value as OrcaExecutionMode)}>
                <option value="PLAN_FIRST">先完善需求与规划待我确认（推荐）</option>
                <option value="DIRECT_DEVELOP">免确认直接开发提 PR</option>
              </Select>
            </Field>
            <Field label="补充验收要求（可选）">
              <Input value={acceptanceNotes} onChange={(e) => setAcceptanceNotes(e.target.value)} placeholder="可选：测试覆盖或交互要求…" />
            </Field>
            <Checkbox
              checked={autoDispatch}
              onChange={(e) => setAutoDispatch(e.target.checked)}
              label="创建后立即入队触发 Orca Bot 启动规划/开发"
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function SessionReader({
  sessionId,
  canShare = false,
  projects = [],
  convertibleProjects = [],
  writableSpaces = [],
  showKind = true,
  onBack,
  onSharedChanged,
}: {
  sessionId: string | null;
  /** 会话类型（专职 Bot 对话等）；普通成员看共享会话时不显示 */
  showKind?: boolean;
  canShare?: boolean;
  projects?: ProjectOption[];
  convertibleProjects?: OrcaBoundProjectQuickOption[];
  writableSpaces?: WritableSpaceOption[];
  onBack?: () => void;
  onSharedChanged?: () => void;
}) {
  const { run: runReply, pending: replyPending } = useAction();
  const [state, setState] = useState<{ id: string | null; detail: SessionDetailDTO | null; error: string | null }>({
    id: null,
    detail: null,
    error: null,
  });
  const [loadingMore, setLoadingMore] = useState(false);
  const [replyDraft, setReplyDraft] = useState("");
  const [optimistic, setOptimistic] = useState<{ id: string; text: string; failed?: boolean }[]>([]);

  const fetchDetail = useCallback(async (sid: string) => {
    const r = await fetch(`/api/orca/sessions/${encodeURIComponent(sid)}?limit=100&offset=0`, { cache: "no-store" });
    const d = await r.json();
    if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
    setState({ id: sid, detail: d as SessionDetailDTO, error: null });
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    const ctrl = new AbortController();
    fetch(`/api/orca/sessions/${encodeURIComponent(sessionId)}?limit=100&offset=0`, { signal: ctrl.signal, cache: "no-store" })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
        setState({ id: sessionId, detail: d as SessionDetailDTO, error: null });
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) {
          setState({ id: sessionId, detail: null, error: e instanceof Error ? e.message : "加载会话失败" });
        }
      });
    return () => ctrl.abort();
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    return subscribeRealtime((ev) => {
      if (ev.type === "orca.session.updated" && ev.sessionId === sessionId) {
        void fetchDetail(sessionId).catch(() => {});
      }
    });
  }, [sessionId, fetchDetail]);

  const loading = Boolean(sessionId) && state.id !== sessionId;
  const detail = sessionId && state.id === sessionId ? state.detail : null;
  const error = sessionId && state.id === sessionId ? state.error : null;

  const isWaitingReply = Boolean(detail && (detail.state === "working" || detail.pendingCommand));
  const outboxActive = Boolean(detail?.outbox?.some((o) => o.status === "queued" || o.status === "running"));
  useEffect(() => {
    if (!sessionId || !isWaitingReply) return;
    const timer = setInterval(() => {
      void fetchDetail(sessionId).catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [sessionId, isWaitingReply, fetchDetail]);
  useEffect(() => {
    if (!sessionId || !outboxActive) return;
    const timer = setInterval(() => {
      void fetchDetail(sessionId).catch(() => {});
    }, 4000);
    return () => clearInterval(timer);
  }, [sessionId, outboxActive, fetchDetail]);

  const sendReply = () => {
    if (!detail || !detail.canReply || !replyDraft.trim()) return;
    const msg = replyDraft.trim();
    const tempId = `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setOptimistic((prev) => [...prev, { id: tempId, text: msg }]);
    setReplyDraft("");
    void runReply(() => sendOrcaSessionMessageAction(detail.id, msg), {
      success: "续聊消息已入队发送至 Orca",
      refresh: false,
      onSuccess: () => {
        void fetchDetail(detail.id).catch(() => {});
      },
    }).then((r) => {
      if (!r.ok) setOptimistic((prev) => prev.map((o) => (o.id === tempId ? { ...o, failed: true } : o)));
    });
  };

  const retryOptimistic = (id: string) => {
    if (!detail) return;
    const item = optimistic.find((o) => o.id === id);
    if (!item) return;
    setOptimistic((prev) => prev.map((o) => (o.id === id ? { ...o, failed: false } : o)));
    void runReply(() => sendOrcaSessionMessageAction(detail.id, item.text), {
      success: "续聊消息已重新入队",
      refresh: false,
      onSuccess: () => void fetchDetail(detail.id).catch(() => {}),
    }).then((r) => {
      if (!r.ok) setOptimistic((prev) => prev.map((o) => (o.id === id ? { ...o, failed: true } : o)));
    });
  };

  const loadMore = async () => {
    if (!detail || !detail.hasMore || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await fetch(`/api/orca/sessions/${encodeURIComponent(detail.id)}?limit=100&offset=${detail.entries.length}`);
      const d = (await r.json()) as SessionDetailDTO;
      if (r.ok) {
        setState((prev) =>
          prev.detail && prev.id === detail.id ? { ...prev, detail: { ...d, entries: [...prev.detail.entries, ...d.entries] } } : prev,
        );
      }
    } finally {
      setLoadingMore(false);
    }
  };

  if (!sessionId) {
    return (
      <div className="flex min-h-[360px] flex-col items-center justify-center rounded-[10px] border border-dashed border-line-strong px-6 py-12 text-center">
        <div className="text-[14.5px] font-medium text-ink-2">选择一条研发会话阅读详情</div>
        <p className="mt-1 max-w-xs text-[12.5px] text-ink-3">支持完整 Markdown / GFM 表格渲染、折叠式工具调用芯片与一键沉淀云文档。</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex min-h-[360px] items-center justify-center gap-2 rounded-[10px] border border-line text-[13.5px] text-ink-3">
        <Loader2 className="size-4 animate-spin" />
        正在加载会话全文…
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="flex min-h-[260px] flex-col items-center justify-center rounded-[10px] border border-line px-6 py-10 text-center">
        <div className="text-[14px] font-medium text-danger">{error || "无法加载该会话"}</div>
        {onBack && (
          <Button className="mt-3" size="sm" onClick={onBack}>
            返回列表
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col rounded-[10px] border border-line bg-canvas" data-orca-session-reader>
      {/* 顶栏元信息与操作 */}
      <div className="border-b border-line px-4 py-3.5 sm:px-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              {onBack && (
                <Button size="xs" variant="ghost" onClick={onBack} className="@3xl/sessions:hidden">
                  <ArrowLeft className="size-3.5" />
                  列表
                </Button>
              )}
              <h3 className="min-w-0 break-words text-[16px] font-semibold tracking-[-0.015em] text-ink">{detail.title}</h3>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-ink-3">
              <StatusBadge map={SESSION_STATE_META} value={detail.state} />
              {showKind && <span>{SESSION_KIND_LABELS[detail.sessionKind] ?? detail.sessionKind}</span>}
              {detail.hostName && (
                <span className="inline-flex items-center gap-1">
                  <Server className="size-3 text-ink-4" />
                  {detail.hostName}
                </span>
              )}
              {detail.botName && (
                <span className="inline-flex items-center gap-1">
                  <Bot className="size-3 text-ink-4" />
                  {detail.botName}
                </span>
              )}
              {detail.repoName && (
                <span className="inline-flex items-center gap-1">
                  <GitBranch className="size-3 text-ink-4" />
                  {detail.repoName}
                  {detail.branch && <code className="font-mono text-ink-2">@{detail.branch}</code>}
                </span>
              )}
              {detail.agent && <span className="font-mono text-ink-3">{detail.agent}</span>}
              <span className="font-mono tabular-nums text-ink-4" suppressHydrationWarning>更新 {formatShortTime(detail.lastActivityAt)}</span>
            </div>
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2" data-orca-session-actions>
            {detail.sharedProjectId ? (
              <Link
                href={`/pms/projects/${detail.sharedProjectId}?view=orca`}
                className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-[6px] border border-line bg-panel-soft px-2 py-1 text-[12px] text-ink-2 hover:text-ink"
              >
                <Share2 className="size-3 shrink-0 text-[var(--dot-teal)]" />
                <span className="truncate">已共享：{detail.sharedProjectName}</span>
              </Link>
            ) : (
              <span className="inline-flex items-center gap-1 text-[12px] text-ink-4">
                <Lock className="size-3 shrink-0" />
                仅管理员私有
              </span>
            )}
            {canShare && (
              <ShareSessionDialog
                session={detail}
                projects={projects}
                onChanged={(pid) => {
                  const matched = projects.find((p) => p.id === pid);
                  setState((prev) =>
                    prev.detail
                      ? {
                          ...prev,
                          detail: {
                            ...prev.detail,
                            sharedProjectId: pid,
                            sharedProjectName: matched?.name ?? null,
                            sharedProjectCode: matched?.code ?? null,
                          },
                        }
                      : prev,
                  );
                  onSharedChanged?.();
                }}
              />
            )}
            {writableSpaces.length > 0 && <ExportDocDialog session={detail} spaces={writableSpaces} />}
            {convertibleProjects.length > 0 && <ConvertSessionToTaskDialog session={detail} projects={convertibleProjects} />}
          </div>
        </div>
      </div>

      {/* 可点击面包屑 */}
      {detail.breadcrumb && detail.breadcrumb.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-line px-4 py-2 text-[12px] text-ink-3 sm:px-5" data-orca-session-breadcrumb>
          {detail.breadcrumb.map((crumb, i) => (
            <span key={`${crumb.type}-${i}`} className="inline-flex items-center gap-1.5">
              {i > 0 && <ChevronRight className="size-3 text-ink-4" />}
              {crumb.href ? (
                <Link href={crumb.href} className="text-ink-2 underline-offset-2 hover:underline">
                  {crumb.label}
                </Link>
              ) : (
                <span>{crumb.label}</span>
              )}
            </span>
          ))}
        </div>
      )}

      {/* 对话正文流（复用 SessionStreamEntries） */}
      <div className="max-h-[68vh] min-w-0 overflow-y-auto px-4 py-4 sm:px-5">
        <SessionStreamEntries
          detail={detail}
          optimistic={optimistic}
          onRetryOptimistic={retryOptimistic}
          onLoadMore={loadMore}
          loadingMore={loadingMore}
        />
      </div>

      {/* 底部原上下文续聊输入舱（硬性安全边界：仅 orca:admin 可见可发送；普通项目成员严格只读） */}
      {detail.canReply ? (
        <div className="border-t border-line bg-panel-soft/60 px-4 py-3 sm:px-5" data-orca-session-reply-box>
          {isInactiveChatState(detail.state) && (
            <div className="mb-2 text-[11.5px] text-ink-4" data-orca-session-inactive-hint>
              该话题标签页已在 Orca 关闭，发送消息可重新唤醒
            </div>
          )}
          {isWaitingReply && (
            <div className="mb-2 flex items-center gap-1.5 text-[12px]" data-orca-session-working>
              <Loader2 className="size-3.5 animate-spin text-[var(--dot-violet)]" />
              <span className="oa-shimmer-text font-medium">
                {detail.pendingCommand?.statusText ||
                  (detail.pendingCommand?.status === "QUEUED"
                    ? "续聊指令已入队，等待 Bridge 节点认领…"
                    : "Bot 正在处理…")}
              </span>
            </div>
          )}
          <div className="oa-conic-glow rounded-[9px] border border-line-strong bg-canvas p-2">
            <Textarea
              rows={2}
              value={replyDraft}
              onChange={(e) => setReplyDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  sendReply();
                }
              }}
              placeholder="在原上下文中继续对话…（Ctrl/⌘ + Enter 发送，消息将经脱敏后直达 Orca 原会话）"
              className="border-0 bg-transparent px-1.5 py-1 shadow-none focus-visible:ring-0"
              data-orca-session-reply-input
            />
            <div className="mt-1.5 flex items-center justify-between gap-2 px-1">
              <span className="text-[11px] text-ink-4">原会话 ID：<code className="font-mono">{detail.orcaSessionId.slice(0, 16)}</code></span>
              <Button
                size="xs"
                variant="primary"
                loading={replyPending}
                disabled={!replyDraft.trim()}
                onClick={sendReply}
                data-orca-session-reply-send
              >
                <Send className="size-3" />
                发送续聊
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 border-t border-line bg-panel-soft/50 px-4 py-2.5 text-[11.5px] text-ink-4 sm:px-5" data-orca-session-readonly>
          <Lock className="size-3 shrink-0" />
          <span>{isHardClosedChatState(detail.state) ? "该话题已在 Orca 中归档关闭，无法继续发送消息（仅支持只读浏览历史记录）。" : "共享会话仅支持只读查阅，如需跟进请点击右上角「转为开发任务」。"}</span>
        </div>
      )}
    </div>
  );
}
