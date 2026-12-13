"use client";

/**
 * 三栏 Bot 会话底部输入舱：
 * - 项目芯片（默认关联当前会话项目，可移除/切换）；
 * - `#任务` 选择器芯片（1–5 个可见 OA 任务，支持文本粘贴任务号实时验权预览成芯片）；
 * - 主机离线温和提示；已关闭会话显示「在新话题里继续」；Ctrl/⌘ + Enter 发送。
 */
import { useMemo, useState } from "react";
import { FolderKanban, Hash, Loader2, Lock, Plus, Send, X } from "lucide-react";
import { sendOrcaSessionMessageAction } from "@/app/(app)/orca/actions";
import type { SessionDetailDTO } from "@/lib/orca/types";
import { isHardClosedChatState, isInactiveChatState } from "@/lib/orca/v3/chat-state";
import type { BotRow } from "@/lib/orca/v3/dto";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { BotModelSwitcher } from "./bot-model-switcher";
import { NewTopicDialog } from "./new-topic-dialog";
import { TaskChip, TaskPickerPopover, useDetectedTaskMentions, type PickedTaskItem } from "./task-picker";

export function ChatComposer({
  detail,
  bots,
  projects,
  onOptimisticSend,
  onOptimisticFail,
  onSent,
  onTopicCreated,
  onWriteFailure,
}: {
  detail: SessionDetailDTO;
  bots: BotRow[];
  projects: { id: string; code: string; name: string }[];
  onOptimisticSend: (tempId: string, text: string) => void;
  onOptimisticFail: (tempId: string) => void;
  onSent: () => void;
  onTopicCreated: (info: { botId: string; subject: string; commandId: string; hostOffline: boolean }) => void;
  onWriteFailure?: () => void;
}) {
  const { run, pending } = useAction();
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [pickedTasks, setPickedTasks] = useState<PickedTaskItem[]>([]);
  const [dismissedDetectedIds, setDismissedDetectedIds] = useState<string[]>([]);

  const defaultOaProjectId = useMemo(() => {
    const firstVisible = detail.project?.boundProjects.find((b) => !b.restricted);
    if (firstVisible) return firstVisible.projectId;
    if (detail.sharedProjectId) return detail.sharedProjectId;
    return null;
  }, [detail.project, detail.sharedProjectId]);

  const [projectId, setProjectId] = useState<string | null>(defaultOaProjectId);
  const [prevSessionId, setPrevSessionId] = useState(detail.id);
  if (prevSessionId !== detail.id) {
    setPrevSessionId(detail.id);
    setProjectId(defaultOaProjectId);
    setPickedTasks([]);
    setDismissedDetectedIds([]);
    setPickerOpen(false);
    setProjectPickerOpen(false);
  }

  const excludedIds = useMemo(
    () => [...pickedTasks.map((t) => t.id), ...dismissedDetectedIds],
    [pickedTasks, dismissedDetectedIds],
  );
  const detectedTasks = useDetectedTaskMentions(draft, projectId, excludedIds);

  const selectedProject = useMemo(() => {
    if (!projectId) return null;
    const fromOpt = projects.find((p) => p.id === projectId);
    if (fromOpt) return fromOpt;
    const fromBound = detail.project?.boundProjects.find((b) => !b.restricted && b.projectId === projectId);
    if (fromBound) return { id: fromBound.projectId, code: fromBound.code ?? "", name: fromBound.name };
    if (detail.sharedProjectId === projectId && detail.sharedProjectName) {
      return { id: projectId, code: detail.sharedProjectCode ?? "", name: detail.sharedProjectName };
    }
    return null;
  }, [projectId, projects, detail.project, detail.sharedProjectId, detail.sharedProjectName, detail.sharedProjectCode]);

  const togglePickedTask = (task: PickedTaskItem) => {
    setPickedTasks((prev) =>
      prev.some((x) => x.id === task.id)
        ? prev.filter((x) => x.id !== task.id)
        : prev.length < 5
          ? [...prev, task]
          : prev,
    );
  };

  const allTaskIds = useMemo(() => {
    const ids = [...pickedTasks.map((t) => t.id)];
    for (const d of detectedTasks) {
      if (!ids.includes(d.id) && ids.length < 5) ids.push(d.id);
    }
    return ids;
  }, [pickedTasks, detectedTasks]);

  const isWaitingReply = Boolean(detail.state === "working" || detail.pendingCommand);

  const send = () => {
    if (!detail.canReply || isHardClosedChatState(detail.state) || !draft.trim() || pending) return;
    const msg = draft.trim();
    const taskIdsToSend = allTaskIds;
    const projToSend = projectId;
    const tempId = `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    onOptimisticSend(tempId, msg);
    setDraft("");
    setPickedTasks([]);
    setDismissedDetectedIds([]);
    setPickerOpen(false);
    void run(
      () =>
        sendOrcaSessionMessageAction(detail.id, msg, {
          ...(taskIdsToSend.length > 0 ? { taskIds: taskIdsToSend } : {}),
          ...(projToSend ? { oaProjectId: projToSend } : {}),
          source: "composer",
        }),
      {
        refresh: false,
        onSuccess: () => onSent(),
      },
    ).then((r) => {
      if (!r.ok) {
        onOptimisticFail(tempId);
        if (r.code === "not_found" || r.code === "forbidden") onWriteFailure?.();
      }
    });
  };

  // 已关闭会话：只读 + 「在新话题里继续」入口
  if (isHardClosedChatState(detail.state) || !detail.canReply) {
    return (
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-line bg-panel-soft/50 px-4 py-2.5 text-[12px] text-ink-3 max-md:pb-[calc(0.625rem+env(safe-area-inset-bottom,0px))]"
        data-orca-chat-closed-footer
      >
        <span className="inline-flex items-center gap-1.5 text-ink-4">
          <Lock className="size-3.5 shrink-0" />
          <span>{isHardClosedChatState(detail.state) ? "该话题已在 Orca 中归档关闭，无法继续发送消息。" : "当前会话仅支持只读查阅。"}</span>
        </span>
        {isHardClosedChatState(detail.state) && bots.length > 0 && (
          <NewTopicDialog
            bots={bots}
            defaultBotId={detail.botId ?? undefined}
            projects={projects}
            defaultProjectId={defaultOaProjectId ?? undefined}
            defaultSubject={`续：${detail.title}`.slice(0, 150)}
            onCreated={onTopicCreated}
            onWriteFailure={onWriteFailure}
            trigger={
              <Button size="xs" variant="default" data-orca-continue-new-topic>
                <Plus className="size-3" />
                在新话题里继续
              </Button>
            }
          />
        )}
      </div>
    );
  }

  return (
    <div
      className="shrink-0 border-t border-line bg-panel-soft/40 px-3.5 py-2.5 max-md:pb-[calc(0.625rem+env(safe-area-inset-bottom,0px))]"
      data-orca-chat-composer
    >
      {/* inactive（标签页已关闭）轻量提示：仍可发送，发送即重新唤醒 */}
      {detail.canReply && isInactiveChatState(detail.state) && (
        <div className="mb-2 text-[11.5px] text-ink-4" data-orca-chat-inactive-hint>
          该话题标签页已在 Orca 关闭，发送消息可重新唤醒
        </div>
      )}

      {/* 主机离线排队提示 */}
      {detail.hostOnline === false && (
        <div
          className="mb-2 flex items-center gap-1.5 text-[12px] text-ink-3"
          data-orca-composer-offline-hint
        >
          <Dot color="orange" />
          <span>主机离线，消息会排队，上线后送达</span>
        </div>
      )}

      {/* Bot 处理中与 Bridge 工具进度实时反馈 */}
      {isWaitingReply && (
        <div className="mb-2 flex items-center gap-1.5 text-[12px]" data-orca-session-working>
          <Loader2 className="size-3.5 shrink-0 animate-spin text-[var(--dot-violet)]" />
          <span className="oa-shimmer-text truncate font-medium">
            {detail.pendingCommand?.statusText ||
              (detail.pendingCommand?.status === "QUEUED"
                ? "消息已入队，等待主机接收…"
                : "Bot 正在处理…")}
          </span>
        </div>
      )}

      {/* 任务选择器浮层 */}
      {pickerOpen && (
        <div className="mb-2">
          <TaskPickerPopover
            open={pickerOpen}
            onClose={() => setPickerOpen(false)}
            projectId={projectId}
            selected={pickedTasks}
            onToggle={togglePickedTask}
          />
        </div>
      )}

      {/* 上下文芯片条（项目 + 手选任务 + 文本自动识别预览） */}
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        {selectedProject ? (
          <span
            className="inline-flex max-w-full items-center gap-1 rounded-[6px] border border-line bg-canvas px-2 py-0.5 text-[11.5px] text-ink-2"
            data-orca-composer-project-chip
          >
            <FolderKanban className="size-3 shrink-0 text-ink-4" />
            <span className="truncate">
              {selectedProject.code ? `[${selectedProject.code}] ` : ""}
              {selectedProject.name}
            </span>
            <button
              type="button"
              onClick={() => setProjectId(null)}
              className="rounded p-0.5 text-ink-4 hover:text-ink"
              aria-label="移除关联项目"
            >
              <X className="size-2.5" />
            </button>
          </span>
        ) : projects.length > 0 ? (
          <div className="relative">
            <button
              type="button"
              onClick={() => setProjectPickerOpen((v) => !v)}
              className="oa-row-hover inline-flex items-center gap-1 rounded-[6px] border border-dashed border-line-strong px-2 py-0.5 text-[11.5px] text-ink-3 hover:text-ink"
              data-orca-composer-add-project
            >
              <FolderKanban className="size-3" />
              项目
            </button>
            {projectPickerOpen && (
              <div className="absolute bottom-7 left-0 z-20 max-h-48 w-60 overflow-y-auto rounded-[8px] border border-line-strong bg-canvas py-1 shadow-pop">
                {projects.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setProjectId(p.id);
                      setProjectPickerOpen(false);
                    }}
                    className="oa-row-hover flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[12px] text-ink-2 hover:text-ink"
                  >
                    <span className="font-mono text-[11px] text-ink-4">{p.code}</span>
                    <span className="truncate">{p.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : null}

        {pickedTasks.map((t) => (
          <TaskChip key={t.id} task={t} onRemove={() => togglePickedTask(t)} />
        ))}
        {detectedTasks.map((t) => (
          <TaskChip
            key={`det-${t.id}`}
            task={t}
            detected
            onRemove={() => setDismissedDetectedIds((prev) => [...prev, t.id])}
          />
        ))}

        <button
          type="button"
          onClick={() => setPickerOpen((v) => !v)}
          className="oa-row-hover inline-flex items-center gap-1 rounded-[6px] border border-dashed border-line-strong px-2 py-0.5 text-[11.5px] text-ink-3 hover:text-ink"
          data-orca-composer-add-task
        >
          <Hash className="size-3" />
          任务
        </button>
      </div>

      {/* 输入框与发送按钮 */}
      <div className="oa-conic-glow rounded-[9px] border border-line-strong bg-canvas p-2">
        <Textarea
          rows={2}
          value={draft}
          onChange={(e) => {
            const val = e.target.value;
            setDraft(val);
            if (!val.trim() && dismissedDetectedIds.length > 0) setDismissedDetectedIds([]);
            // 键入 `#` 触发任务选择器（位于开头或空白后）
            if (/(?:^|\s)#$/.test(val) && !pickerOpen) {
              setPickerOpen(true);
            }
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              send();
            }
          }}
          placeholder="输入消息，键入 # 选择 OA 任务…（Ctrl/⌘ + Enter 发送）"
          className="min-h-[44px] border-0 bg-transparent px-1.5 py-1 text-[13.5px] shadow-none focus-visible:ring-0"
          data-orca-session-reply-input
        />
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex min-w-0 items-center gap-2">
            {detail.sessionKind === "bot_chat" && detail.botId ? <BotModelSwitcher botId={detail.botId} /> : null}
            <span className="hidden text-[11px] text-ink-4 sm:inline">
              <span className="font-mono">Ctrl/⌘ + Enter</span> 发送
            </span>
          </div>
          <Button
            size="xs"
            variant="primary"
            loading={pending}
            disabled={!draft.trim()}
            onClick={send}
            data-orca-session-reply-send
          >
            <Send className="size-3" />
            发送
          </Button>
        </div>
      </div>
    </div>
  );
}
