"use client";

/**
 * 统一任务详情：项目任务与独立任务（projectId 为空）共用一套界面——属性编辑、协作人、移入 / 移出项目、
 * 来源对话回跳、多版本交付物面板、子任务、工时、评论与活动。TaskDrawer 为页面右侧抽屉（?task=），
 * TaskDetailView 为任务永久链接页（/pms/tasks/[id]）的整页版本。
 */
import { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Dialog as D } from "radix-ui";
import {
  CalendarClock,
  CalendarDays,
  ChevronLeft,
  CircleDot,
  Clock,
  CornerLeftUp,
  Diamond,
  ExternalLink,
  FolderKanban,
  Flag,
  Link2,
  MessageSquareText,
  MoreHorizontal,
  Pencil,
  Plus,
  Tag,
  Timer,
  Trash2,
  UserRound,
  Users,
  Sparkles,
  X,
} from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { Button, IconButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RegisterPageContext } from "@/components/ai-studio/page-context";
import { Avatar, UserChip } from "@/components/ui/avatar";
import { Properties, Property } from "@/components/ui/page";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { toast } from "sonner";
import { describeTakeoverOutcome, type TakeoverOutcomeLike } from "@/lib/orca/task-takeover-shared";
import { useAction } from "@/components/ui/use-action";
import { InlineDate, InlineSelect, InlineText } from "@/components/ui/inline-edit";
import { MemberMultiSelect } from "@/components/oa/member-picker";
import { DeliverablePanel } from "@/components/base/deliverable-panel";
import { ShareToChatButton } from "@/components/im/share-to-chat";
import { TaskSourceView } from "@/components/im/task-source-chip";
import { formatDate, formatDateTime, formatNumber, formatRelative, toDateInput } from "@/lib/format";
import { asTagColor, commentPlaceholder, isOverdue, TASK_STATUS_ORDER } from "@/lib/pms/utils";
import { TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { PMS_TASK_TABLE, STANDALONE_TASK_LABEL } from "@/lib/pms/task-project";
import { Badge, StatusBadge } from "@/components/ui/badge";
import type { UserOption } from "@/lib/members";
import type { MemberOption } from "@/lib/oa/types";
import { cn } from "@/lib/utils";
import {
  addTaskComment,
  addTimeLog,
  createTask,
  deleteTask,
  deleteTaskComment,
  deleteTimeLog,
  moveTaskToProject,
  updateTask,
  type TaskInput,
} from "@/app/(app)/pms/actions";
import { touchTaskAction } from "@/app/(app)/messages/task-actions";
import { useTaskMenuController, type TaskMenuTarget } from "@/components/pms/task-actions";
import { TaskProjectSelect } from "@/components/pms/task-project-picker";
import { navigateBack } from "@/components/mobile/nav-stack";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { TaskAttachmentsPanel } from "./task-attachments-panel";
import { TaskRichContent, TaskRichEditor } from "./task-rich-editor";
import { TaskOrcaCockpit } from "@/components/orca/task-orca-cockpit";
import { useLiveOrcaDispatchOptions } from "@/components/orca/task-orca-assign-bar";
import type { DrawerTask, TaskDetailData } from "./task-detail-types";

export type { DrawerTask, TaskDetailData } from "./task-detail-types";

const statusOptions = TASK_STATUS_ORDER.map((s) => ({ value: s, label: <StatusBadge map={TASK_STATUS} value={s} /> }));
const priorityOptions = (Object.keys(TASK_PRIORITY) as (keyof typeof TASK_PRIORITY)[]).map((p) => ({
  value: p,
  label: <StatusBadge map={TASK_PRIORITY} value={p} />,
}));

/** 交付物系统列（任务表模板的 sys_deliverable） */
const DELIVERABLE_FIELD = "sys_deliverable";

const OVERLAY_GUARD_SELECTOR =
  "[data-global-context-menu], [data-doc-peek], [data-file-preview], [data-task-attachment-picker], [data-task-image-lightbox]";

function TaskDescriptionSection({
  taskId,
  value,
  members,
  memberNames,
  canEdit,
  onSave,
}: {
  taskId: string;
  value: string | null;
  members: UserOption[];
  memberNames: string[];
  canEdit: boolean;
  onSave: (next: string | null) => Promise<{ ok: true; data: void } | { ok: false; error: string }>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? "");
  const { run, pending } = useAction();

  const beginEdit = () => {
    if (!canEdit) return;
    setDraft(value ?? "");
    setEditing(true);
  };

  const commit = () => {
    const cleaned = draft.trim() ? draft : null;
    run(() => onSave(cleaned), {
      success: "描述已保存",
      onSuccess: () => setEditing(false),
    });
  };

  return (
    <section className="mt-5" data-task-description>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-ink-2">描述</h3>
        {canEdit && !editing && (
          <Button size="xs" variant="ghost" onClick={beginEdit} data-task-edit-description>
            <Pencil className="size-3" />
            编辑
          </Button>
        )}
      </div>
      {editing ? (
        <div className="space-y-2">
          <TaskRichEditor
            taskId={taskId}
            value={draft}
            onChange={setDraft}
            members={members}
            rows={5}
            maxLength={50000}
            autoFocus
            disabled={pending}
            placeholder="输入任务描述（支持 Markdown 排版、直接粘贴截图或拖入图片）…"
            onSubmitShortcut={commit}
            onCancel={() => setEditing(false)}
            testId="task-description-editor"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-ink-3">支持 Ctrl/⌘+Enter 保存、粘贴截图自动上传</span>
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant="ghost" disabled={pending} onClick={() => setEditing(false)}>
                取消
              </Button>
              <Button size="xs" variant="primary" loading={pending} onClick={commit} data-task-save-description>
                保存
              </Button>
            </div>
          </div>
        </div>
      ) : value && value.trim() ? (
        <div className="rounded-lg border border-line/80 bg-sidebar/30 px-3 py-2.5">
          <TaskRichContent content={value} memberNames={memberNames} />
        </div>
      ) : (
        <button
          type="button"
          disabled={!canEdit}
          onClick={beginEdit}
          data-task-empty-description
          className={cn(
            "block w-full rounded-lg border border-dashed border-line px-3 py-2.5 text-left text-sm text-ink-3",
            canEdit && "hover:border-accent/50 hover:bg-hover/40 hover:text-ink-2",
          )}
        >
          {canEdit ? "添加描述…（支持 Markdown 排版与粘贴图片）" : "暂无描述"}
        </button>
      )}
    </section>
  );
}

function CommentBox({ taskId, members, disabled }: { taskId: string; members: UserOption[]; disabled?: boolean }) {
  const mobile = useIsMobileLayout();
  const [value, setValue] = useState("");
  const [uploading, setUploading] = useState(false);
  const { run, pending } = useAction();

  const submit = () => {
    if (!value.trim() || uploading) return;
    run(() => addTaskComment(taskId, value), { success: "评论已发布", onSuccess: () => setValue("") });
  };

  return (
    <div className="space-y-1.5" data-task-comment-box>
      <TaskRichEditor
        taskId={taskId}
        value={value}
        onChange={setValue}
        members={members}
        rows={3}
        maxLength={20000}
        compact
        disabled={disabled || pending}
        allowFiles
        onUploadingChange={setUploading}
        placeholder={`${commentPlaceholder(mobile)}（支持 Markdown、图片和文件）`}
        onSubmitShortcut={submit}
        testId="task-comment-editor"
      />
      <div className="flex justify-end">
        <Button size="sm" variant="primary" loading={pending} disabled={!value.trim() || uploading || disabled} onClick={submit} data-task-comment-submit>
          发送
        </Button>
      </div>
    </div>
  );
}

type Variant = "drawer" | "page";

type BodyProps = {
  detail: TaskDetailData;
  currentUserId: string;
  variant: Variant;
  /** ?deliverable=<版本 id>：自动定位 / 预览该版交付物 */
  focusDeliverableId?: string | null;
  /** 打开同一界面里的另一个任务（父任务 / 子任务）；null 为关闭 */
  onNavigate: (taskId: string | null) => void;
  onClose?: () => void;
  /** 移入 / 移出项目成功后 */
  onMoved?: (projectId: string | null) => void;
  /** 删除成功后（parentId 为被删任务的父任务） */
  onDeleted: (parentId: string | null) => void;
};

function TaskDetailBody({ detail, currentUserId, variant, focusDeliverableId, onNavigate, onClose, onMoved, onDeleted }: BodyProps) {
  const { run, pending } = useAction();
  const [subDraft, setSubDraft] = useState("");
  const [log, setLog] = useState({ hours: "", date: toDateInput(new Date()), note: "" });
  const t = detail.task;
  const { project, members, people, milestones, types, parentOptions, canEdit, canManage, canDelete, source, canAssign, canManageCollaborators } = detail;
  const ro = !canEdit;
  const projectTask = !!t.projectId;
  const rawSave = (patch: TaskInput) => updateTask(t.id, patch);
  // 既有消费方按 void data 使用：剥掉 orcaTakeover 载荷（接管提示只走 saveWithTakeover 路径）
  const save = async (patch: TaskInput) => {
    const res = await rawSave(patch);
    return res.ok ? ({ ok: true, data: undefined } as const) : res;
  };
  // Bot 自动接手的后续提示：指派 / 协作人保存成功后按接管结果补一条短 toast（Bot 名只取服务端带回的实际交接目标；编辑已有任务用「任务已更新」上下文）
  const toastTakeover = (outcomes?: TakeoverOutcomeLike[] | null) => {
    for (const o of outcomes ?? []) {
      const outcome = describeTakeoverOutcome([o], { context: "update" });
      toast[outcome.tone](outcome.message);
    }
  };
  const saveWithTakeover = async (patch: TaskInput) => {
    const res = await rawSave(patch);
    if (!res.ok) return res;
    toastTakeover(res.data?.orcaTakeover);
    return { ok: true, data: undefined } as const;
  };

  // 负责人候选里的 Orca Bot 随撤权实时收敛
  const orcaOptions = useLiveOrcaDispatchOptions(detail.orcaDispatchOptions ?? null);
  const orcaBots = orcaOptions?.enabled ? orcaOptions.bots : [];
  const visibleOrcaBots = orcaBots.filter(
    (b) => orcaOptions?.canDispatch || t.assigneeId === b.virtualUserId,
  );
  const memberOptions = [
    // orcaBot 成员条目由下方 visibleOrcaBots 统一提供（含主责标记），此处去重避免同一 Bot 出现两次
    ...members.filter((u) => !u.orcaBot).map((u) => ({ value: u.id, label: <UserChip name={u.name} color={u.avatarColor} /> })),
    ...visibleOrcaBots.map((b) => ({
      value: b.virtualUserId,
      label: (
        <span className="inline-flex items-center gap-1.5">
          <UserChip name={`Orca · ${b.name}`} color={b.avatarColor} />
          {b.isPrimary && <span className="rounded border border-line px-1 text-[10px] text-ink-3">主责</span>}
        </span>
      ),
    })),
  ];
  const peopleOptions: MemberOption[] = people.map((u) => ({ ...u, title: null, department: null }));
  // 协作人列表里的 Orca Bot（查看者可见的 Bot 条目）：始终并入 members，既有协作人的 chip 才有名字；
  // 不可派单 / 不可管理时通过 exclude 仅展示不可新选（服务端仍会校验新增）
  const orcaCollabOptions: MemberOption[] = members.filter((u) => u.orcaBot).map((u) => ({ ...u, title: null, department: null }));
  const orcaCollabExclude = canManageCollaborators && orcaOptions?.canDispatch ? [] : orcaCollabOptions.map((o) => o.id);
  const totalHours = t.timeLogs.reduce((s, l) => s + l.hours, 0);
  const subDone = t.subtasks.filter((s) => s.status === "DONE").length;
  const memberNames = members.map((m) => m.name);
  const permalink = `/pms/tasks/${t.id}`;

  // 子任务的右键菜单（改状态 / 负责人 / 类型 / 里程碑等）只对项目任务提供：独立任务没有类型与里程碑
  const subtaskMenu = useTaskMenuController({
    canEdit,
    canAssign,
    meId: currentUserId,
    members,
    types,
    milestones,
    onOpenTask: (sub) => onNavigate(sub.id),
  });

  const toSubtaskTarget = (s: DrawerTask["subtasks"][number]): TaskMenuTarget => ({
    id: s.id,
    no: s.no,
    projectId: t.projectId ?? "",
    projectCode: project?.code,
    title: s.title,
    status: s.status,
    priority: s.priority,
    assigneeId: s.assigneeId,
    dueDate: s.dueDate,
    typeId: s.typeId,
    milestoneId: s.milestoneId,
    isSubtask: true,
    subtaskTotal: 0,
  });

  const move = (projectId: string | null, name: string | null) =>
    run(() => moveTaskToProject(t.id, projectId), {
      success: projectId ? `已移入项目「${name ?? ""}」，任务已重新编号` : "已移出项目，成为独立任务",
      onSuccess: (d) => onMoved?.(d.projectId),
    });

  const remove = () =>
    run(() => deleteTask(t.id), {
      success: "任务已删除",
      onSuccess: (d) => onDeleted(d.parentId),
    });

  const header = (
    <div className={cn("flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line", variant === "drawer" ? "px-4 max-md:px-2" : "px-1")}>
      <div className="flex min-w-0 items-center gap-1.5 text-sm text-ink-2">
        {variant === "drawer" && (
          <button type="button" onClick={onClose} className="shrink-0 rounded-md p-1 text-ink-2 active:bg-hover md:hidden" aria-label="返回">
            <ChevronLeft className="size-6" />
          </button>
        )}
        {t.parent && (
          <>
            <button onClick={() => onNavigate(t.parent!.id)} className="inline-flex min-w-0 items-center gap-1 rounded px-1 hover:bg-hover hover:text-ink">
              <CornerLeftUp className="size-3.5 shrink-0" />
              <span className="truncate">{t.parent.title}</span>
            </button>
            <span className="text-ink-3">/</span>
          </>
        )}
        <span className="shrink-0 text-xs">{t.parent ? "子任务" : "任务"}</span>
        <button
          type="button"
          title="点击复制任务编号"
          data-task-code={t.code}
          onClick={() => void copyWithToast(t.code, `已复制任务编号 ${t.code}`, { label: "任务编号" })}
          className="shrink-0 rounded px-1 font-mono text-xs tabular-nums text-ink-3 hover:bg-hover hover:text-ink"
        >
          {t.code}
        </button>
        {project ? (
          <Link href={`/pms/projects/${project.id}`} className="hidden min-w-0 truncate rounded px-1 text-xs text-ink-3 hover:bg-hover hover:text-ink sm:inline">
            {project.icon} {project.name}
          </Link>
        ) : (
          <Badge color="gray" className="hidden shrink-0 sm:inline-flex">
            {STANDALONE_TASK_LABEL}
          </Badge>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <IconButton aria-label="复制任务链接" title="复制任务链接" onClick={() => void copyWithToast(`${window.location.origin}${permalink}`, "链接已复制")}>
          <Link2 className="size-4" />
        </IconButton>
        {variant === "drawer" && (
          <Link href={permalink} title="在任务页打开" aria-label="在任务页打开" className="flex size-7 items-center justify-center rounded-md text-ink-2 hover:bg-hover hover:text-ink max-md:hidden">
            <ExternalLink className="size-4" />
          </Link>
        )}
        <ShareToChatButton variant="icon" refType="task" refId={t.id} title={t.title} subtitle={`${t.code} · ${project?.name ?? STANDALONE_TASK_LABEL}`} />
        {(canEdit || canDelete) && (
          <Menu>
            <MenuTrigger asChild>
              <IconButton aria-label="更多操作">
                <MoreHorizontal className="size-4" />
              </IconButton>
            </MenuTrigger>
            <MenuContent align="end">
              {canEdit && !t.parent && projectTask && (
                <MenuItem icon={<FolderKanban />} onSelect={() => move(null, null)}>
                  移出项目（成为独立任务）
                </MenuItem>
              )}
              {canDelete && (
                <MenuItem danger icon={<Trash2 />} onSelect={remove}>
                  删除任务{t.subtasks.length ? `（含 ${t.subtasks.length} 个子任务）` : ""}
                </MenuItem>
              )}
            </MenuContent>
          </Menu>
        )}
        {variant === "drawer" && (
          <D.Close asChild>
            <IconButton aria-label="关闭" className="max-md:hidden">
              <X className="size-4" />
            </IconButton>
          </D.Close>
        )}
      </div>
    </div>
  );

  const title = (
    <div className="pt-5">
      <InlineText
        readOnly={ro}
        value={t.title}
        onSave={(v) => (v ? save({ title: v }) : Promise.resolve({ ok: false as const, error: "标题不能为空" }))}
        className="text-xl font-bold leading-snug"
        display={<span className={cn("text-xl font-bold leading-snug text-ink", t.status === "DONE" && "line-through decoration-ink-3")}>{t.title}</span>}
      />
    </div>
  );

  const body = (
    <>
      {variant === "drawer" ? <D.Title asChild>{title}</D.Title> : title}

      <div className="mt-3">
        <Properties>
          <Property label="状态" icon={<CircleDot />}>
            <InlineSelect readOnly={ro} value={t.status} options={statusOptions} onSave={(v) => save({ status: v as "TODO" })} />
          </Property>
          <Property label="优先级" icon={<Flag />}>
            <InlineSelect readOnly={ro} value={t.priority} options={priorityOptions} onSave={(v) => save({ priority: v as "LOW" })} />
          </Property>
          <Property label="负责人" icon={<UserRound />}>
            <span title={canAssign ? undefined : "仅项目管理者可安排负责人"} className="block min-w-0">
              <InlineSelect
                readOnly={ro || !canAssign}
                allowEmpty
                emptyLabel="取消指派"
                placeholder="未指派"
                value={t.assigneeId}
                options={memberOptions}
                onSave={(v) => saveWithTakeover({ assigneeId: v || null })}
              />
            </span>
            {t.assignee?.aiAssisted && <AiAssistedMark />}
          </Property>
          <Property label="协作人" icon={<Users />}>
            <div className="py-1" data-task-collaborators>
              <span title={canManageCollaborators ? undefined : "仅任务负责人或项目管理者可管理协作者"} className="block min-w-0">
                <MemberMultiSelect
                  members={[...peopleOptions, ...orcaCollabOptions]}
                  value={t.collaboratorIds}
                  disabled={ro || pending || !canManageCollaborators}
                  exclude={orcaCollabExclude}
                  addLabel="添加协作人"
                  onChange={(ids) => run(() => saveWithTakeover({ collaboratorIds: ids }), { success: "协作人已更新" })}
                />
              </span>
              {t.collaboratorIds.some((id) => t.aiAssistedIds.includes(id)) && (
                <span className="mt-1 block text-[11.5px] text-ink-3" data-task-ai-assisted-collaborators>
                  {t.collaboratorIds.filter((id) => t.aiAssistedIds.includes(id)).map((id) => members.find((m) => m.id === id)?.name ?? "").filter(Boolean).join("、")}
                  {" "}由 AI 协助
                </span>
              )}
            </div>
          </Property>
          <Property label="所属项目" icon={<FolderKanban />}>
            {canEdit && !t.parent ? (
              <TaskProjectSelect
                value={t.projectId}
                current={project}
                disabled={pending}
                className="h-7 max-w-xs border-transparent px-1.5 hover:bg-hover"
                onChange={(pid, p) => move(pid, p?.name ?? null)}
              />
            ) : project ? (
              <Link href={`/pms/projects/${project.id}`} className="inline-flex min-h-7 items-center gap-1 text-sm hover:text-accent hover:underline">
                {project.icon} {project.name}
              </Link>
            ) : (
              <span className="flex min-h-7 items-center text-sm text-ink-2">{STANDALONE_TASK_LABEL}</span>
            )}
          </Property>
          {projectTask && (
            <Property label="类型" icon={<Tag />}>
              <InlineSelect
                readOnly={ro}
                allowEmpty
                emptyLabel="未分类"
                placeholder="未分类"
                value={t.typeId}
                options={types.map((ty) => ({ value: ty.id, label: <Badge color={asTagColor(ty.color)}>{ty.name}</Badge> }))}
                onSave={(v) => save({ typeId: v || null })}
              />
            </Property>
          )}
          <Property label="开始日期" icon={<CalendarDays />}>
            <InlineDate readOnly={ro} value={toDateInput(t.startDate)} display={formatDate(t.startDate)} onSave={(v) => save({ startDate: v || null })} />
          </Property>
          <Property label="截止日期" icon={<CalendarClock />}>
            <InlineDate
              readOnly={ro}
              value={toDateInput(t.dueDate)}
              display={formatDate(t.dueDate)}
              className={cn(isOverdue(t.dueDate, t.status) && "text-danger")}
              onSave={(v) => save({ dueDate: v || null })}
            />
          </Property>
          <Property label="预估工时" icon={<Timer />}>
            <InlineText
              readOnly={ro}
              type="number"
              value={t.estimateHours === null ? "" : String(t.estimateHours)}
              display={t.estimateHours === null ? <span className="text-ink-3">未估算</span> : `${formatNumber(t.estimateHours, 1)} 小时`}
              onSave={(v) => save({ estimateHours: v || null })}
            />
          </Property>
          {projectTask && (
            <Property label="里程碑" icon={<Diamond />}>
              <InlineSelect
                readOnly={ro}
                allowEmpty
                emptyLabel="不关联"
                placeholder="无"
                value={t.milestoneId}
                options={milestones.map((m) => ({ value: m.id, label: <span>◆ {m.name}</span> }))}
                onSave={(v) => save({ milestoneId: v || null })}
              />
            </Property>
          )}
          {t.subtasks.length === 0 && (
            <Property label="父任务" icon={<CornerLeftUp />}>
              <InlineSelect
                readOnly={ro}
                allowEmpty
                emptyLabel="无父任务"
                placeholder="无"
                value={t.parent?.id ?? null}
                options={parentOptions
                  .filter((p) => p.id !== t.id)
                  .map((p) => ({
                    value: p.id,
                    label: <span className="truncate">{p.title}</span>,
                  }))}
                onSave={(v) => save({ parentId: v || null })}
              />
            </Property>
          )}
          {source.state !== "none" && (
            <Property label="来源对话" icon={<MessageSquareText />}>
              <div className="flex min-h-7 flex-wrap items-center gap-2 py-0.5" data-task-source-property>
                <TaskSourceView info={source} />
                {!projectTask && t.reporterId === currentUserId && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-ink-2" title="关闭后，来源会话里的其他成员（非参与人）将看不到这个任务">
                    <input
                      type="checkbox"
                      className="size-3.5 accent-accent"
                      checked={t.sourceVisible}
                      disabled={pending}
                      onChange={(e) => run(() => save({ sourceVisible: e.target.checked }), { success: e.target.checked ? "来源会话成员可见" : "已对来源会话成员隐藏" })}
                    />
                    来源会话成员可见
                  </label>
                )}
              </div>
            </Property>
          )}
          <Property label="报告人" icon={<UserRound />}>
            <UserChip name={t.reporter.name} color={t.reporter.avatarColor} />
          </Property>
          <Property label="创建时间" icon={<Clock />}>
            <span className="font-mono text-[13px] tabular-nums text-ink-2">
              {formatDateTime(t.createdAt)}
              {t.completedAt && <span className="ml-2 text-tag-green-ink">· 完成于 {formatDateTime(t.completedAt)}</span>}
            </span>
          </Property>
        </Properties>
      </div>

      <TaskDescriptionSection
        taskId={t.id}
        value={t.description}
        members={members}
        memberNames={memberNames}
        canEdit={canEdit}
        onSave={(next) => save({ description: next })}
      />

      <TaskOrcaCockpit
        taskId={t.id}
        taskCode={t.code}
        taskTitle={t.title}
        projectId={t.projectId}
        initialRun={detail.orcaRun ?? null}
        dispatchOptions={detail.orcaDispatchOptions ?? null}
        orcaLinks={detail.orcaLinks ?? []}
        canHandoffToBot={Boolean(detail.canOrcaHandoff)}
      />

      <section className="mt-6" data-task-attachments>
        <TaskAttachmentsPanel
          taskId={t.id}
          initialAttachments={detail.attachments}
          canEdit={canEdit}
          onChanged={() => void touchTaskAction(t.id)}
        />
      </section>

      <section className="mt-6" data-task-deliverables>
        <h3 className="mb-2 text-xs font-medium text-ink-2">交付物</h3>
        <DeliverablePanel
          table={PMS_TASK_TABLE}
          rowId={t.id}
          fieldId={DELIVERABLE_FIELD}
          editable={canEdit}
          focusVersionId={focusDeliverableId}
          autoPreview={!!focusDeliverableId}
          onChanged={() => void touchTaskAction(t.id)}
        />
      </section>

      <section className="mt-6">
        <div className="mb-1.5 flex items-center justify-between">
          <h3 className="text-xs font-medium text-ink-2">
            子任务 {t.subtasks.length > 0 && <span className="font-mono tabular-nums">{`${subDone}/${t.subtasks.length}`}</span>}
          </h3>
        </div>
        {t.subtasks.length > 0 && (
          <div className="mb-1 h-1 overflow-hidden rounded-full bg-hover">
            <div className="h-full bg-dot-teal transition-[width,background-color]" style={{ width: `${(subDone / t.subtasks.length) * 100}%` }} />
          </div>
        )}
        <ul>
          {t.subtasks.map((s) => {
            const target = toSubtaskTarget(s);
            return (
              <li
                key={s.id}
                data-drawer-subtask={s.id}
                onContextMenu={projectTask ? subtaskMenu.handleContextMenu(target) : undefined}
                className="group flex h-8 items-center gap-2 rounded px-1 hover:bg-hover"
              >
                <input
                  type="checkbox"
                  aria-label={`完成 ${s.title}`}
                  className="size-3.5 accent-accent"
                  checked={s.status === "DONE"}
                  disabled={ro || pending}
                  onChange={(e) => run(() => updateTask(s.id, { status: e.target.checked ? "DONE" : "TODO" }))}
                />
                <button onClick={() => onNavigate(s.id)} className={cn("min-w-0 flex-1 truncate text-left text-sm hover:text-accent", s.status === "DONE" && "text-ink-3 line-through")}>
                  {s.title}
                </button>
                {s.assignee && <Avatar name={s.assignee.name} color={s.assignee.avatarColor} size={18} />}
                {projectTask && subtaskMenu.renderTrigger(target)}
              </li>
            );
          })}
        </ul>
        {canEdit && !t.parent && (
          <form
            className="mt-1 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const title = subDraft.trim();
              if (!title) return;
              run(() => createTask(t.projectId, { title, parentId: t.id, ...(canAssign && !t.assignee?.aiAssisted ? { assigneeId: t.assigneeId } : {}), ...(projectTask ? { typeId: t.typeId } : {}) }), {
                success: "子任务已添加",
                onSuccess: () => setSubDraft(""),
              });
            }}
          >
            <Plus className="size-3.5 text-ink-3" />
            <input
              value={subDraft}
              onChange={(e) => setSubDraft(e.target.value)}
              placeholder="添加子任务，回车保存"
              className="h-7 flex-1 rounded border border-transparent px-1.5 text-sm outline-none placeholder:text-ink-3 hover:bg-hover focus:border-accent focus:bg-canvas"
            />
          </form>
        )}
      </section>

      <section className="mt-6">
        <div className="mb-1.5 flex items-center justify-between">
          <h3 className="text-xs font-medium text-ink-2">工时记录</h3>
          <span className="text-xs text-ink-2">
            合计 <span className="font-mono font-semibold text-ink tabular-nums">{formatNumber(totalHours, 1)}</span> 小时
            {t.estimateHours ? (
              <>
                {" / 预估 "}
                <span className="font-mono tabular-nums">{formatNumber(t.estimateHours, 1)}</span> 小时
              </>
            ) : (
              ""
            )}
          </span>
        </div>
        {t.estimateHours ? (
          <div className="mb-2 h-1 overflow-hidden rounded-full bg-hover">
            <div className={cn("h-full", totalHours > t.estimateHours ? "bg-danger" : "bg-accent")} style={{ width: `${Math.min(100, (totalHours / t.estimateHours) * 100)}%` }} />
          </div>
        ) : null}
        {canEdit && (
          <form
            className="mb-2 flex items-center gap-2 max-md:flex-wrap"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => addTimeLog(t.id, log), { success: "工时已登记", onSuccess: () => setLog((l) => ({ ...l, hours: "", note: "" })) });
            }}
          >
            <Input type="number" min={0.5} max={24} step={0.5} placeholder="小时" value={log.hours} onChange={(e) => setLog((l) => ({ ...l, hours: e.target.value }))} className="h-7 w-20 text-[13px]" />
            <Input type="date" value={log.date} onChange={(e) => setLog((l) => ({ ...l, date: e.target.value }))} className="h-7 w-36 text-[13px] max-md:w-auto max-md:min-w-0 max-md:flex-1" />
            <Input placeholder="工作内容（可选）" value={log.note} onChange={(e) => setLog((l) => ({ ...l, note: e.target.value }))} className="h-7 min-w-0 flex-1 text-[13px] max-md:order-last max-md:basis-full" />
            <Button type="submit" size="sm" disabled={!log.hours} loading={pending}>
              登记
            </Button>
          </form>
        )}
        <ul className="divide-y divide-line">
          {t.timeLogs.length === 0 && <li className="py-2 text-xs text-ink-3">暂无工时记录</li>}
          {t.timeLogs.map((l) => (
            <li key={l.id} className="group flex h-8 items-center gap-2 text-[13px]">
              <span className="w-20 shrink-0 font-mono tabular-nums text-ink-2">{formatDate(l.date, "MM-dd")}</span>
              <UserChip name={l.user.name} color={l.user.avatarColor} />
              <span className="min-w-0 flex-1 truncate text-ink-2">{l.note}</span>
              <span className="shrink-0 font-mono font-medium tabular-nums">{formatNumber(l.hours, 1)} h</span>
              {(l.userId === currentUserId || canManage) && (
                <IconButton className="opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100" aria-label="删除工时" onClick={() => run(() => deleteTimeLog(l.id), { success: "已删除" })}>
                  <Trash2 className="size-3.5" />
                </IconButton>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-6">
        <h3 className="mb-2 text-xs font-medium text-ink-2">
          评论（<span className="font-mono tabular-nums">{t.comments.length}</span>）
        </h3>
        <ul className="mb-3 space-y-3">
          {t.comments.map((c) => (
            <li key={c.id} className="group flex gap-2.5">
              <Avatar name={c.author.name} color={c.author.avatarColor} size={26} className="mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px]">
                  <span className="font-medium">{c.author.name}</span>
                  {c.author.aiAssisted && <AiAssistedMark />}
                  <span className="font-mono text-xs tabular-nums text-ink-3" title={formatDateTime(c.createdAt)} suppressHydrationWarning>
                    {formatRelative(c.createdAt)}
                  </span>
                  {((c.authorId === currentUserId && !c.author.aiAssisted) || canManage) && (
                    <IconButton className="ml-auto opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100" aria-label="删除评论" onClick={() => run(() => deleteTaskComment(c.id), { success: "评论已删除" })}>
                      <Trash2 className="size-3.5" />
                    </IconButton>
                  )}
                </div>
                <div className="mt-1">
                  <TaskRichContent content={c.content} memberNames={memberNames} compact />
                </div>
              </div>
            </li>
          ))}
        </ul>
        {canEdit ? (
          <CommentBox taskId={t.id} members={members} />
        ) : (
          <p className="text-xs text-ink-3">{projectTask ? "只有项目成员可以评论" : "只有任务的创建人、负责人或协作人可以评论"}</p>
        )}
      </section>

      <section className="mt-6">
        <h3 className="mb-2 text-xs font-medium text-ink-2">活动</h3>
        <ol className="space-y-2 border-l border-line pl-3">
          {t.activity.map((a) => (
            <li key={a.id} className="relative text-[13px] text-ink-2">
              <span className="absolute -left-[16.5px] top-1.5 size-2 rounded-full border border-line-strong bg-canvas" />
              <span className="font-medium text-ink">{a.user?.name ?? "系统"}</span> {a.detail}
              <span className="ml-1.5 font-mono text-xs tabular-nums text-ink-3" title={formatDateTime(a.createdAt)} suppressHydrationWarning>
                {formatRelative(a.createdAt)}
              </span>
            </li>
          ))}
        </ol>
      </section>
    </>
  );

  return (
    <>
      <RegisterPageContext entityType="task" entityId={t.id} />
      {header}
      {variant === "drawer" ? <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-16 max-md:px-4">{body}</div> : <div className="pb-16">{body}</div>}
      {projectTask && subtaskMenu.overlays}
    </>
  );
}

/**
 * 任务抽屉（页面上的 ?task=<id>）：关闭时去掉 task 参数；手机上为全屏页，关闭 = 返回上一级。
 * hostProjectId：抽屉所在的项目页；任务被移到别的项目 / 移出项目后改到任务永久链接页继续查看。
 */
export function TaskDrawer({
  detail,
  currentUserId,
  hostProjectId,
  focusDeliverableId,
}: {
  detail: TaskDetailData;
  currentUserId: string;
  hostProjectId?: string;
  focusDeliverableId?: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const mobile = useIsMobileLayout();

  const go = (taskId: string | null) => {
    const next = new URLSearchParams(params.toString());
    next.delete("deliverable");
    if (taskId) next.set("task", taskId);
    else next.delete("task");
    const qs = next.toString();
    router.replace(`${pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
  };
  const close = () => (mobile ? navigateBack(router) : go(null));

  const guardContextMenuOutside = (e: { target: EventTarget | null; preventDefault: () => void }) => {
    const el = e.target instanceof HTMLElement ? e.target : null;
    if (el?.closest(OVERLAY_GUARD_SELECTOR) || document.querySelector(OVERLAY_GUARD_SELECTOR)) {
      e.preventDefault();
    }
  };

  const guardEscapeKey = (e: KeyboardEvent) => {
    if (document.querySelector(OVERLAY_GUARD_SELECTOR)) {
      e.preventDefault();
    }
  };

  return (
    <D.Root open onOpenChange={(v) => !v && close()}>
      <D.Portal>
        <D.Overlay className="oa-overlay fixed inset-0 z-40 bg-ink/20 max-md:hidden" />
        <D.Content
          aria-describedby={undefined}
          data-task-drawer={detail.task.id}
          className="oa-drawer-right fixed bottom-0 right-0 top-app z-40 flex w-[min(640px,100vw)] flex-col border-l border-line bg-canvas shadow-pop focus:outline-none max-md:top-0 max-md:w-full max-md:border-l-0 max-md:pt-[var(--sat)] max-md:pb-[var(--sab)] max-md:shadow-none"
          onOpenAutoFocus={(e) => e.preventDefault()}
          onPointerDownOutside={guardContextMenuOutside}
          onInteractOutside={guardContextMenuOutside}
          onEscapeKeyDown={guardEscapeKey}
        >
          <TaskDetailBody
            detail={detail}
            currentUserId={currentUserId}
            variant="drawer"
            focusDeliverableId={focusDeliverableId}
            onNavigate={go}
            onClose={close}
            onMoved={(projectId) => {
              if (hostProjectId !== undefined && projectId !== hostProjectId) router.replace(`/pms/tasks/${detail.task.id}`);
            }}
            onDeleted={(parentId) => go(parentId)}
          />
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

/** 任务永久链接页（/pms/tasks/[id]）的整页详情 */
export function TaskDetailView({
  detail,
  currentUserId,
  focusDeliverableId,
}: {
  detail: TaskDetailData;
  currentUserId: string;
  focusDeliverableId?: string | null;
}) {
  const router = useRouter();
  return (
    <div className="mx-auto w-full max-w-[860px]" data-task-page={detail.task.id}>
      <TaskDetailBody
        detail={detail}
        currentUserId={currentUserId}
        variant="page"
        focusDeliverableId={focusDeliverableId}
        onNavigate={(taskId) => router.push(taskId ? `/pms/tasks/${taskId}` : "/pms/tasks")}
        onDeleted={(parentId) => router.replace(parentId ? `/pms/tasks/${parentId}` : "/pms/tasks")}
      />
    </div>
  );
}

/** 他人私有 Orca Bot 投影成引入人时的「由 AI 协助」标记（v5 #6） */
function AiAssistedMark() {
  return (
    <span className="ml-1 inline-flex shrink-0 items-center gap-1 text-[11px] text-ink-3" title="该位置实际由引入人带进项目的 AI 助手协助完成" data-ai-assisted>
      <Sparkles className="size-3" />
      由 AI 协助
    </span>
  );
}
