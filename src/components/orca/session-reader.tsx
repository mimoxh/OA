"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  ChevronDown,
  ChevronRight,
  FileUp,
  GitBranch,
  Loader2,
  Lock,
  Server,
  Share2,
  User,
  Wrench,
} from "lucide-react";
import { exportSessionToDocAction, setSessionSharedProjectAction } from "@/app/(app)/orca/actions";
import {
  SESSION_KIND_LABELS,
  SESSION_STATE_META,
  type SessionDetailDTO,
  type SessionEntryDTO,
  type WritableSpaceOption,
} from "@/lib/orca/types";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { StatusBadge } from "@/components/ui/badge";
import { Button, LinkButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import type { ProjectOption } from "./bind-repo-dialog";

function formatShortTime(iso: string | null | undefined) {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 16);
}

function ToolGroupChip({ entry }: { entry: SessionEntryDTO }) {
  const [open, setOpen] = useState(false);
  const tg = entry.toolGroup;
  const count = tg?.count ?? 1;
  const tools = tg?.tools ?? [];

  return (
    <div className="my-2">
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
              className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-white px-2 py-0.5 font-mono text-[11.5px] tabular-nums text-ink-2"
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

function ShareSessionDialog({
  session,
  projects,
  onChanged,
}: {
  session: SessionDetailDTO;
  projects: ProjectOption[];
  onChanged?: (projectId: string | null) => void;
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
        <Button size="sm" variant="default" data-orca-share-session>
          <Share2 className="size-3.5" />
          {session.sharedProjectId ? "管理共享" : "共享至项目"}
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

function ExportDocDialog({
  session,
  spaces,
}: {
  session: SessionDetailDTO;
  spaces: WritableSpaceOption[];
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
        <Button size="sm" variant="default" disabled={spaces.length === 0} data-orca-export-doc>
          <FileUp className="size-3.5" />
          沉淀为云文档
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

export function SessionReader({
  sessionId,
  canShare = false,
  projects = [],
  writableSpaces = [],
  onBack,
  onSharedChanged,
}: {
  sessionId: string | null;
  canShare?: boolean;
  projects?: ProjectOption[];
  writableSpaces?: WritableSpaceOption[];
  onBack?: () => void;
  onSharedChanged?: () => void;
}) {
  const [state, setState] = useState<{ id: string | null; detail: SessionDetailDTO | null; error: string | null }>({
    id: null,
    detail: null,
    error: null,
  });
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    if (!sessionId) return;
    const ctrl = new AbortController();
    fetch(`/api/orca/sessions/${encodeURIComponent(sessionId)}?limit=100&offset=0`, { signal: ctrl.signal })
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

  const loading = Boolean(sessionId) && state.id !== sessionId;
  const detail = sessionId && state.id === sessionId ? state.detail : null;
  const error = sessionId && state.id === sessionId ? state.error : null;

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
    <div className="flex min-w-0 flex-col rounded-[10px] border border-line bg-white" data-orca-session-reader>
      {/* 顶栏元信息与操作 */}
      <div className="border-b border-line px-4 py-3.5 sm:px-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              {onBack && (
                <Button size="xs" variant="ghost" onClick={onBack} className="lg:hidden">
                  <ArrowLeft className="size-3.5" />
                  列表
                </Button>
              )}
              <h3 className="min-w-0 break-words text-[16px] font-semibold tracking-[-0.015em] text-ink">{detail.title}</h3>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-ink-3">
              <StatusBadge map={SESSION_STATE_META} value={detail.state} />
              <span>{SESSION_KIND_LABELS[detail.sessionKind] ?? detail.sessionKind}</span>
              <span className="inline-flex items-center gap-1">
                <Server className="size-3 text-ink-4" />
                {detail.hostName}
              </span>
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
              <span className="font-mono tabular-nums text-ink-4">更新 {formatShortTime(detail.lastActivityAt)}</span>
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
          </div>
        </div>
      </div>

      {/* 对话正文流 */}
      <div className="max-h-[68vh] min-w-0 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
        {detail.entries.length === 0 ? (
          <div className="space-y-3">
            {detail.lastAsked && (
              <div className="rounded-[9px] border border-line bg-sunken/70 px-3.5 py-2.5">
                <div className="mb-1 flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
                  <User className="size-3" />
                  最近提问摘要
                </div>
                <SimpleMarkdown source={detail.lastAsked} compact />
              </div>
            )}
            {detail.lastSaid && (
              <div className="rounded-[9px] border border-line bg-white px-3.5 py-2.5">
                <div className="mb-1 flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
                  <Bot className="size-3" />
                  {detail.botName ?? detail.agent ?? "Orca 助手"}
                </div>
                <SimpleMarkdown source={detail.lastSaid} compact />
              </div>
            )}
            {!detail.lastAsked && !detail.lastSaid && (
              <div className="py-8 text-center text-[13px] text-ink-3">该会话暂无可展示的对话轮次记录。</div>
            )}
          </div>
        ) : (
          detail.entries.map((entry) => {
            if (entry.kind === "tool_group") {
              return <ToolGroupChip key={entry.id} entry={entry} />;
            }
            const isUser = entry.role === "user";
            return (
              <div
                key={entry.id}
                className={cn(
                  "min-w-0 rounded-[9px] border px-4 py-3",
                  isUser ? "border-line bg-sunken/65" : "border-line bg-white",
                )}
              >
                <div className="mb-1.5 flex items-center justify-between gap-2 text-[12px] text-ink-3">
                  <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
                    {isUser ? <User className="size-3.5 text-ink-3" /> : <Bot className="size-3.5 text-ink-3" />}
                    {isUser ? "开发者" : (detail.botName ?? detail.agent ?? "Orca 助手")}
                  </span>
                  <span className="font-mono text-[11px] tabular-nums text-ink-4">
                    #{entry.seq + 1}
                    {entry.occurredAt ? ` · ${formatShortTime(entry.occurredAt)}` : ""}
                  </span>
                </div>
                <div className="min-w-0 text-[14px] leading-relaxed text-ink">
                  <SimpleMarkdown source={entry.content} compact />
                </div>
              </div>
            );
          })
        )}

        {detail.hasMore && (
          <div className="flex justify-center pt-2">
            <Button size="sm" loading={loadingMore} onClick={loadMore}>
              加载更多对话轮次（已加载 {detail.entries.length} / {detail.totalEntries}）
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
