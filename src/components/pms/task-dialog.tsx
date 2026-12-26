"use client";

import { useRef, useState, type ReactNode } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import type { UserOption } from "@/lib/members";
import { newTaskStatus } from "@/lib/pms/task-status-view";
import { createTask, type TaskInput } from "@/app/(app)/pms/actions";
import { BOT_ROLE_META, type ProjectOrcaDispatchOptionsDTO } from "@/lib/orca/types";
import {
  defaultOrcaDraftConfig,
  findOrcaBotByVirtualUserId,
  TaskOrcaConfigBar,
  useLiveOrcaDispatchOptions,
  type OrcaDraftDispatchConfig,
} from "@/components/orca/task-orca-assign-bar";
import { orcaDraftPushRemoteOverride } from "@/lib/orca/dispatch-draft";
import { TaskRichEditor } from "./task-rich-editor";
import { useTaskStatusView } from "./task-status-view";
import {
  emptyDraftAttachments,
  revokeInlineImages,
  stageTaskDraftMedia,
  TaskDraftAttachmentsBar,
  type DraftAttachments,
  type PendingInlineImage,
} from "./task-draft-attachments";
import { resolveDispatchWorkMode } from "@/lib/orca/dispatch-options-live";
import { describeTakeoverOutcome, type OrcaCreateDispatchConfig } from "@/lib/orca/task-takeover-shared";

type Form = {
  title: string;
  description: string;
  status: string;
  priority: string;
  assigneeId: string;
  startDate: string;
  dueDate: string;
  estimateHours: string;
  milestoneId: string;
  typeId: string;
};

export function TaskDialog({
  projectId,
  members,
  milestones,
  types,
  orcaDispatchOptions: initialOrcaDispatchOptions = null,
  canAssign = true,
  currentUserId,
  trigger,
}: {
  projectId: string;
  members: UserOption[];
  milestones: { id: string; name: string }[];
  types: { id: string; name: string }[];
  orcaDispatchOptions?: ProjectOrcaDispatchOptionsDTO | null;
  /** 负责人指派权（项目任务仅项目管理者；普通成员新建时只能选自己或未指派） */
  canAssign?: boolean;
  /** 当前用户：无指派权时负责人只提供「未指派 / 自己」 */
  currentUserId?: string;
  trigger: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const orcaDispatchOptions = useLiveOrcaDispatchOptions(initialOrcaDispatchOptions);
  const { status } = useTaskStatusView();
  const blank: Form = { title: "", description: "", status: newTaskStatus(status), priority: "MEDIUM", assigneeId: "", startDate: "", dueDate: "", estimateHours: "", milestoneId: "", typeId: types[0]?.id ?? "" };
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<Form>(blank);
  const [orcaConfig, setOrcaConfig] = useState<OrcaDraftDispatchConfig>(() => defaultOrcaDraftConfig(orcaDispatchOptions));
  const [attachments, setAttachments] = useState<DraftAttachments>(() => emptyDraftAttachments());
  const inlineImagesRef = useRef<PendingInlineImage[]>([]);
  const { run, pending } = useAction();
  const busy = pending;
  const selfOption = currentUserId ? members.find((u) => u.id === currentUserId) ?? null : null;
  const canAssignOrca = Boolean(
    orcaDispatchOptions?.enabled && orcaDispatchOptions.canDispatch && orcaDispatchOptions.bots.length > 0,
  );

  const clearInlineBlobs = () => {
    for (const it of inlineImagesRef.current) {
      try {
        URL.revokeObjectURL(it.blobUrl);
      } catch {}
    }
    inlineImagesRef.current = [];
  };

  const stageInlineImage = (file: File) => {
    const blobUrl = URL.createObjectURL(file);
    inlineImagesRef.current.push({ blobUrl, file });
    return blobUrl;
  };

  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = () => {
    if (busy) return;
    const snapDesc = form.description;
    const snapDraft = attachments;
    const snapInline = [...inlineImagesRef.current];
    const snapOrcaBot = findOrcaBotByVirtualUserId(orcaDispatchOptions, form.assigneeId || null);
    const snapOrcaConfig = { ...orcaConfig, workMode: resolveDispatchWorkMode(orcaDispatchOptions, orcaConfig.workMode) };
    const payload: TaskInput = {
      title: form.title,
      description: snapDesc || null,
      status: form.status as "TODO",
      priority: form.priority as "MEDIUM",
      assigneeId: form.assigneeId || null,
      startDate: form.startDate || null,
      dueDate: form.dueDate || null,
      estimateHours: form.estimateHours || null,
      milestoneId: form.milestoneId || null,
      typeId: form.typeId || null,
    };
    const orcaDispatch: OrcaCreateDispatchConfig | undefined = snapOrcaBot && orcaDispatchOptions?.bound
      ? {
          targetRepoId: snapOrcaConfig.targetRepoId || undefined,
          baseBranch: snapOrcaConfig.baseBranch.trim() || undefined,
          executionMode: snapOrcaConfig.executionMode,
          acceptanceNotes: snapOrcaConfig.acceptanceNotes.trim() || null,
          hostSetupId: snapOrcaConfig.hostSetupId !== "auto" ? snapOrcaConfig.hostSetupId : undefined,
          workMode: snapOrcaConfig.workMode,
          pushRemoteName: orcaDraftPushRemoteOverride(snapOrcaConfig),
        }
      : undefined;
    // 附件与内联图片先暂存为本人令牌（任一失败即中止，不创建任务），再随 createTask 同一事务挂接，之后才入队 Orca 首轮接手指令
    run(
      async () => {
        const staged = await stageTaskDraftMedia({ description: snapDesc, draft: snapDraft, inlineImages: snapInline });
        if (!staged.ok) return { ok: false as const, error: staged.error };
        return createTask(projectId, payload, { ...(orcaDispatch ? { orcaDispatch } : {}), ...(staged.media ? { media: staged.media } : {}) });
      },
      {
        refresh: false,
        onSuccess: (d) => {
          const outcome = describeTakeoverOutcome(d.takeover ?? [], { context: "create" });
          toast[outcome.tone](outcome.message);
          revokeInlineImages(snapInline);
          inlineImagesRef.current = [];
          setOpen(false);
          const next = new URLSearchParams(params.toString());
          next.set("task", d.id);
          router.replace(`${pathname}?${next}`, { scroll: false });
          router.refresh();
        },
      },
    );
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        clearInlineBlobs();
        if (v) {
          setForm(blank);
          setOrcaConfig(defaultOrcaDraftConfig(orcaDispatchOptions));
          setAttachments(emptyDraftAttachments());
        }
        setOpen(v);
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent
        size="lg"
        title="新建任务"
        footer={
          <>
            <Button onClick={() => setOpen(false)} disabled={busy}>
              取消
            </Button>
            <Button variant="primary" loading={busy} onClick={submit}>
              创建任务
            </Button>
          </>
        }
      >
        <form
          className="grid grid-cols-3 gap-3 pb-2 max-md:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <Field label="标题" required className="col-span-3 max-md:col-span-2">
            <Input autoFocus value={form.title} onChange={set("title")} placeholder="要做什么？" disabled={busy} />
          </Field>
          <div className="col-span-3 max-md:col-span-2">
            <span className="mb-1 block text-xs font-medium text-ink-2">描述</span>
            <TaskRichEditor
              value={form.description}
              onChange={(description) => setForm((f) => ({ ...f, description }))}
              onStageInlineImage={stageInlineImage}
              rows={3}
              maxLength={50000}
              disabled={busy}
              placeholder="补充说明（可选，支持 Markdown 排版与粘贴图片）"
              testId="project-task-description-editor"
            />
          </div>
          <div className="col-span-3 max-md:col-span-2">
            <TaskDraftAttachmentsBar value={attachments} onChange={setAttachments} disabled={busy} />
          </div>
          <Field label="状态">
            <Select value={form.status} onChange={set("status")}>
              {Object.entries(TASK_STATUS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="优先级">
            <Select value={form.priority} onChange={set("priority")}>
              {Object.entries(TASK_PRIORITY).map(([k, v]) => (
                <option key={k} value={k}>
                  {v.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="负责人" hint={canAssign ? undefined : "只能选自己或未指派，交给他人或 Bot 由项目管理者安排"}>
            <Select value={form.assigneeId} onChange={set("assigneeId")} disabled={!canAssign && !selfOption} data-task-assignee-select>
              <option value="">未指派</option>
              {!canAssign && selfOption && <option value={selfOption.id}>{selfOption.name}（我）</option>}
              {canAssign && canAssignOrca && orcaDispatchOptions && (
                <optgroup label="Orca 专职研发团队">
                  {orcaDispatchOptions.bots.map((b) => (
                    <option key={b.id} value={b.virtualUserId}>
                      Orca · {b.name}（{BOT_ROLE_META[b.roleTag].label}
                      {b.isPrimary ? " · 主责" : ""}）
                    </option>
                  ))}
                </optgroup>
              )}
              {canAssign && (
                <optgroup label="项目成员">
                  {members.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </Field>
          {canAssign && canAssignOrca && orcaDispatchOptions?.bound && findOrcaBotByVirtualUserId(orcaDispatchOptions, form.assigneeId || null) && (
            <div className="col-span-3 max-md:col-span-2">
              <TaskOrcaConfigBar
                options={orcaDispatchOptions}
                assigneeId={form.assigneeId || null}
                value={orcaConfig}
                onChange={setOrcaConfig}
                disabled={busy}
              />
            </div>
          )}
          <Field label="开始日期">
            <Input type="date" value={form.startDate} onChange={set("startDate")} />
          </Field>
          <Field label="截止日期">
            <Input type="date" value={form.dueDate} onChange={set("dueDate")} />
          </Field>
          <Field label="预估工时（小时）">
            <Input type="number" min={0} step="0.5" value={form.estimateHours} onChange={set("estimateHours")} />
          </Field>
          <Field label="任务类型">
            <Select value={form.typeId} onChange={set("typeId")}>
              <option value="">未分类</option>
              {types.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="里程碑" className="col-span-2">
            <Select value={form.milestoneId} onChange={set("milestoneId")}>
              <option value="">无</option>
              {milestones.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </Select>
          </Field>
          <button type="submit" className="hidden" />
        </form>
      </DialogContent>
    </Dialog>
  );
}
