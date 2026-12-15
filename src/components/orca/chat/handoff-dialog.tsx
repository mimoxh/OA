"use client";

/**
 * 通用「交给 Bot」弹窗（项目详情 OA 任务区 + 任务抽屉共用）：
 * - 选专职 Bot（项目 Bot 优先）；
 * - 选方式：新建话题（默认，标题预填任务编号与标题）或发到已有会话；
 * - 填补充说明，提交后调用 handoffTaskToBotAction，服务端组装围栏简报并写入 OrcaTaskLink。
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { orcaBotChatHref } from "@/lib/orca/v3/ui-shared";
import Link from "next/link";
import { ArrowRight, Bot, Loader2, Send } from "lucide-react";
import { handoffTaskToBotAction } from "@/app/(app)/orca/actions";
import type { BotChatsGroupDTO, BotRow } from "@/lib/orca/v3/dto";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import { useAction } from "@/components/ui/use-action";
import { OrcaLink } from "@/components/orca/workbench/parts";

export type HandoffTaskItem = {
  id: string;
  code: string;
  title: string;
  projectId?: string | null;
};

type PreferredBot = { id: string; name: string; roleTag?: string; isPrimary?: boolean };

export function HandoffDialog({
  tasks,
  oaProjectId,
  orcaProjectRefId,
  source,
  preferredBots = [],
  bots: providedBots,
  trigger,
  onDone,
}: {
  tasks: HandoffTaskItem[];
  oaProjectId?: string | null;
  orcaProjectRefId?: string | null;
  source: "project_view" | "task_drawer";
  preferredBots?: PreferredBot[];
  bots?: BotRow[];
  trigger: ReactNode;
  onDone?: () => void;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [fetchedBots, setFetchedBots] = useState<BotRow[]>([]);
  const [loadingBots, setLoadingBots] = useState(false);

  const [botId, setBotId] = useState("");
  const [mode, setMode] = useState<"new_topic" | "existing_session">("new_topic");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [chatsState, setChatsState] = useState<{ botId: string; rows: { sessionId: string; title: string; kind: string }[] } | null>(null);
  const [result, setResult] = useState<{
    botId: BotRow["id"] | null;
    botName: string;
    sessionId: string | null;
    hostOffline: boolean;
  } | null>(null);

  const allBots = useMemo(() => {
    const raw = providedBots ?? fetchedBots;
    const prefIds = new Set(preferredBots.map((b) => b.id));
    const primaryIds = new Set(preferredBots.filter((b) => b.isPrimary).map((b) => b.id));
    return [...raw].sort((a, b) => {
      const ap = primaryIds.has(a.id) ? 2 : prefIds.has(a.id) ? 1 : 0;
      const bp = primaryIds.has(b.id) ? 2 : prefIds.has(b.id) ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return a.name.localeCompare(b.name);
    });
  }, [providedBots, fetchedBots, preferredBots]);

  const effectiveBotId = botId || allBots[0]?.id || "";
  const chats = chatsState && chatsState.botId === effectiveBotId ? chatsState.rows : [];
  const loadingChats = open && mode === "existing_session" && Boolean(effectiveBotId) && chatsState?.botId !== effectiveBotId;
  const effectiveSessionId = sessionId && chats.some((c) => c.sessionId === sessionId) ? sessionId : (chats[0]?.sessionId ?? "");

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setResult(null);
    setMode("new_topic");
    setBody("");
    setSessionId("");
    const defaultSubject =
      tasks.length === 1
        ? `${tasks[0].code} ${tasks[0].title}`.slice(0, 150)
        : `处理 ${tasks.length} 个 OA 任务（${tasks.slice(0, 2).map((t) => t.code).join("、")}${tasks.length > 2 ? " 等" : ""}）`;
    setSubject(defaultSubject);

    if (!providedBots) {
      setLoadingBots(true);
      fetch("/api/orca/bots", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { bots?: BotRow[] } | BotRow[] | null) => {
          const list = Array.isArray(d) ? d : Array.isArray(d?.bots) ? d.bots : [];
          setFetchedBots(list);
        })
        .catch(() => {})
        .finally(() => setLoadingBots(false));
    }
  };

  // 切换到「发到已有会话」时拉取目标 Bot 的打开会话
  useEffect(() => {
    if (!open || mode !== "existing_session" || !effectiveBotId) return;
    const ctrl = new AbortController();
    fetch(`/api/orca/bots/${encodeURIComponent(effectiveBotId)}/chats?state=open&limit=30`, {
      cache: "no-store",
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: BotChatsGroupDTO | null) => {
        if (ctrl.signal.aborted) return;
        const rows = d
          ? [
              ...d.home.map((c) => ({ sessionId: c.sessionId, title: `${c.title}（主会话）`, kind: "home" })),
              ...d.topics.map((c) => ({ sessionId: c.sessionId, title: c.title, kind: "topic" })),
              ...d.groups.map((c) => ({ sessionId: c.sessionId, title: `${c.title}（群组）`, kind: "group" })),
            ]
          : [];
        setChatsState({ botId: effectiveBotId, rows });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setChatsState({ botId: effectiveBotId, rows: [] });
      });
    return () => ctrl.abort();
  }, [open, mode, effectiveBotId]);

  const selectedBot = allBots.find((b) => b.id === effectiveBotId) ?? null;
  const canSubmit =
    tasks.length > 0 &&
    Boolean(effectiveBotId) &&
    (mode === "new_topic" ? subject.trim().length > 0 : Boolean(effectiveSessionId));

  const submit = () => {
    if (!canSubmit) return;
    const effectiveProjectId = oaProjectId ?? tasks[0]?.projectId ?? null;
    void run(
      () =>
        handoffTaskToBotAction({
          botId: effectiveBotId,
          mode,
          ...(mode === "existing_session" ? { sessionId: effectiveSessionId } : { subject: subject.trim() }),
          body: body.trim() || undefined,
          taskIds: tasks.slice(0, 5).map((t) => t.id),
          oaProjectId: effectiveProjectId,
          orcaProjectRefId: orcaProjectRefId ?? null,
          source,
        }),
      {
        refresh: false,
        success: `已交给 ${selectedBot?.name ?? "Bot"}`,
        onSuccess: (res) => {
          const r = res as { sessionId?: string; hostOffline?: boolean };
          setResult({
            botId: selectedBot?.id ?? null,
            botName: selectedBot?.name ?? "Bot",
            sessionId: mode === "existing_session" ? effectiveSessionId : (r.sessionId ?? null),
            hostOffline: r.hostOffline === true,
          });
          onDone?.();
        },
      },
    );
  };

  const openChatHref = result?.botId
    ? result.sessionId
      ? orcaBotChatHref(result.botId, { session: result.sessionId })
      : orcaBotChatHref(result.botId)
    : "/messages";

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent
        size="md"
        title={tasks.length === 1 ? `交给 Bot · ${tasks[0].code}` : `批量交给 Bot（${tasks.length} 个任务）`}
        description="服务端自动组装脱敏后的 OA 任务简报与 OA-TASK 标记并建立双向关联，主人指令与任务数据分离。"
        footer={
          result ? (
            <>
              <Button onClick={() => setOpen(false)}>完成</Button>
              {source === "project_view" ? (
                <OrcaLink
                  href={openChatHref}
                  onClick={() => setOpen(false)}
                  className="oa-btn-obsidian inline-flex h-8 items-center gap-1.5 rounded-[7px] px-3 text-[13px] font-medium text-white"
                  data-orca-handoff-open-chat
                >
                  打开会话
                  <ArrowRight className="size-3.5" />
                </OrcaLink>
              ) : (
                <Link
                  href={openChatHref}
                  className="oa-btn-obsidian inline-flex h-8 items-center gap-1.5 rounded-[7px] px-3 text-[13px] font-medium text-white"
                  data-orca-handoff-open-chat
                >
                  打开会话
                  <ArrowRight className="size-3.5" />
                </Link>
              )}
            </>
          ) : (
            <>
              <Button onClick={() => setOpen(false)}>取消</Button>
              <Button
                variant="primary"
                loading={pending}
                disabled={!canSubmit}
                onClick={submit}
                data-orca-handoff-submit
              >
                <Send className="size-3.5" />
                交给 Bot
              </Button>
            </>
          )
        }
      >
        {result ? (
          <div className="space-y-2 rounded-[8px] border border-line bg-panel-soft p-4" data-orca-handoff-success>
            <div className="flex items-center gap-2 text-[14px] font-semibold text-ink">
              <Dot color={result.hostOffline ? "orange" : "green"} />
              <span>已交给 {result.botName}</span>
            </div>
            <p className="text-[12.5px] text-ink-3">
              {result.hostOffline
                ? "目标主机当前离线，任务已排队，主机上线后将自动送达 Bot 会话。"
                : "任务简报已入队发送，并已建立任务与 Bot 会话的双向关联。"}
            </p>
          </div>
        ) : (
          <div className="space-y-3.5 py-1" data-orca-handoff-form>
            {/* 将交接的任务清单 */}
            <div className="divide-y divide-line rounded-[8px] border border-line bg-panel-soft/60">
              {tasks.slice(0, 5).map((t) => (
                <div key={t.id} className="flex items-center gap-2 px-3 py-1.5 text-[12.5px]">
                  <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink-3">{t.code}</span>
                  <span className="min-w-0 flex-1 truncate text-ink">{t.title}</span>
                </div>
              ))}
            </div>

            <Field label="交给哪个 Bot" required>
              {loadingBots ? (
                <div className="flex items-center gap-1.5 py-2 text-[12px] text-ink-4">
                  <Loader2 className="size-3.5 animate-spin" />
                  加载专职 Bot 列表…
                </div>
              ) : (
                <Select value={effectiveBotId} onChange={(e) => setBotId(e.target.value)} data-orca-handoff-bot>
                  {allBots.length === 0 && <option value="">暂无可用 Bot</option>}
                  {allBots.map((b) => {
                    const isPref = preferredBots.some((p) => p.id === b.id);
                    return (
                      <option key={b.id} value={b.id}>
                        {b.name}
                        {isPref ? "（项目 Bot）" : ""}
                        {!b.online ? " · 离线" : ""}
                      </option>
                    );
                  })}
                </Select>
              )}
            </Field>

            <div className="space-y-2">
              <SegmentedControl
                ariaLabel="发送方式"
                value={mode}
                onChange={(v) => setMode(v as "new_topic" | "existing_session")}
                options={[
                  { value: "new_topic", label: "新建话题" },
                  { value: "existing_session", label: "发到已有会话" },
                ]}
              />
            </div>

            {mode === "new_topic" ? (
              <Field label="话题标题" required>
                <Input
                  value={subject}
                  maxLength={160}
                  onChange={(e) => setSubject(e.target.value)}
                  data-orca-handoff-subject
                />
              </Field>
            ) : (
              <Field label="目标已有会话" required>
                {loadingChats ? (
                  <div className="flex items-center gap-1.5 py-2 text-[12px] text-ink-4">
                    <Loader2 className="size-3.5 animate-spin" />
                    加载该 Bot 的活跃会话…
                  </div>
                ) : (
                  <Select value={effectiveSessionId} onChange={(e) => setSessionId(e.target.value)} data-orca-handoff-session>
                    {chats.length === 0 && <option value="">暂无可发送的活跃会话</option>}
                    {chats.map((c) => (
                      <option key={c.sessionId} value={c.sessionId}>
                        {c.title}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            )}

            <Field label="补充说明（可选）">
              <Textarea
                rows={3}
                value={body}
                maxLength={4000}
                onChange={(e) => setBody(e.target.value)}
                placeholder="例如：优先评估接口兼容性，有取舍项请直接发起拍板…"
                data-orca-handoff-note
              />
            </Field>

            {selectedBot && !selectedBot.online && (
              <div className="flex items-center gap-1.5 text-[12px] text-ink-3">
                <Bot className="size-3.5 text-ink-4" />
                <span>{selectedBot.name} 所在主机当前离线，提交后将排队并在上线后自动送达。</span>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
