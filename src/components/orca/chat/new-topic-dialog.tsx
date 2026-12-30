"use client";

/**
 * Bot 新建话题弹窗（已从 dialogs.tsx 迁入，彻底移除「目标主机」选择）：
 * - 选专职 Bot、标题、正文、可选关联 OA 项目与 `#任务` 选择；
 * - 提交成功后触发 onCreated，由工作区监听并自动打开新建的 Bot 会话。
 */
import { useState, type ReactNode } from "react";
import { Hash, Plus } from "lucide-react";
import { startBotTopicAction } from "@/app/(app)/orca/actions";
import type { BotRow } from "@/lib/orca/v3/dto";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { TaskChip, TaskPickerPopover, type PickedTaskItem } from "./task-picker";

export function NewTopicDialog({
  bots,
  defaultBotId,
  projects,
  defaultProjectId,
  defaultSubject = "",
  trigger,
  onCreated,
  onWriteFailure,
}: {
  bots: Pick<BotRow, "id" | "name" | "roleTag" | "online">[];
  defaultBotId?: string;
  projects: { id: string; code: string; name: string }[];
  defaultProjectId?: string;
  defaultSubject?: string;
  trigger?: ReactNode;
  onCreated: (info: { botId: string; subject: string; commandId: string; hostOffline: boolean }) => void;
  onWriteFailure?: () => void;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [botId, setBotId] = useState(defaultBotId ?? bots[0]?.id ?? "");
  const [subject, setSubject] = useState(defaultSubject);
  const [body, setBody] = useState("");
  const [projectId, setProjectId] = useState(defaultProjectId ?? "");
  const [pickedTasks, setPickedTasks] = useState<PickedTaskItem[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) return;
    setBotId(defaultBotId && bots.some((b) => b.id === defaultBotId) ? defaultBotId : (bots[0]?.id ?? ""));
    setSubject(defaultSubject);
    setBody("");
    setProjectId(defaultProjectId ?? "");
    setPickedTasks([]);
    setPickerOpen(false);
  };

  const selectedBot = bots.find((b) => b.id === botId) ?? null;

  const toggleTask = (t: PickedTaskItem) => {
    setPickedTasks((prev) =>
      prev.some((x) => x.id === t.id) ? prev.filter((x) => x.id !== t.id) : prev.length < 5 ? [...prev, t] : prev,
    );
  };

  const submit = () => {
    if (!botId || !subject.trim() || !body.trim()) return;
    void run(
      () =>
        startBotTopicAction(botId, {
          subject: subject.trim(),
          body: body.trim(),
          ...(projectId ? { oaProjectId: projectId } : {}),
          ...(pickedTasks.length > 0 ? { taskIds: pickedTasks.map((t) => t.id) } : {}),
          source: "composer",
        }),
      {
        refresh: false,
        success: "话题已发起，正在等待新会话就绪…",
        onSuccess: (res) => {
          const r = res as { commandId: string; hostOffline?: boolean };
          setOpen(false);
          onCreated({
            botId,
            subject: subject.trim(),
            commandId: r.commandId,
            hostOffline: r.hostOffline === true,
          });
        },
      },
    ).then((r) => {
      if (!r.ok && (r.code === "not_found" || r.code === "forbidden")) onWriteFailure?.();
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        {trigger ?? (
          <Button size="sm" variant="primary" className="w-full" data-orca-new-topic-trigger>
            <Plus className="size-3.5" />
            新建话题
          </Button>
        )}
      </DialogTrigger>
      <DialogContent
        size="md"
        title="新建 Bot 话题"
        description="发起后将自动在 Bot 会话中创建独立话题，创建完成后自动打开。"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              disabled={!botId || !subject.trim() || !body.trim()}
              onClick={submit}
              data-orca-new-topic-submit
            >
              发起话题
            </Button>
          </>
        }
      >
        <div className="space-y-3 py-1" data-orca-new-topic-form>
          <Field label="专职 Bot" required>
            <Select value={botId} onChange={(e) => setBotId(e.target.value)} data-orca-new-topic-bot>
              {bots.length === 0 && <option value="">暂无可用 Bot</option>}
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                  {!b.online ? "（离线）" : ""}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="话题标题" required>
            <Input
              value={subject}
              maxLength={160}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="例如：排查导出接口超时问题"
              data-orca-new-topic-subject
            />
          </Field>

          <Field label="内容" required>
            <Textarea
              rows={4}
              value={body}
              maxLength={8000}
              onChange={(e) => setBody(e.target.value)}
              placeholder="描述需求背景、期望结果或约束…"
              data-orca-new-topic-body
            />
          </Field>

          <Field label="关联 OA 项目（可选）">
            <Select value={projectId} onChange={(e) => setProjectId(e.target.value)} data-orca-new-topic-project>
              <option value="">不关联</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  [{p.code}] {p.name}
                </option>
              ))}
            </Select>
          </Field>

          <div className="space-y-2" data-form-value={pickedTasks.map((t) => t.id).join()}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-medium text-ink-2">携带 OA 任务（可选，最多 5 个）</span>
              <Button
                size="xs"
                variant="default"
                onClick={() => setPickerOpen((v) => !v)}
                data-orca-new-topic-task-btn
              >
                <Hash className="size-3" />
                选择任务
              </Button>
            </div>
            {pickedTasks.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {pickedTasks.map((t) => (
                  <TaskChip key={t.id} task={t} onRemove={() => toggleTask(t)} />
                ))}
              </div>
            )}
            <TaskPickerPopover
              open={pickerOpen}
              onClose={() => setPickerOpen(false)}
              projectId={projectId || null}
              selected={pickedTasks}
              onToggle={toggleTask}
            />
          </div>

          {selectedBot && !selectedBot.online && (
            <div className="text-[12px] text-ink-3">
              {selectedBot.name} 所在主机当前离线，话题会先排队，上线后自动创建并同步。
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
