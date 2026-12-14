"use client";

/**
 * 轻量任务表单字段：标题、描述、所属项目（默认独立任务）、负责人、协作人、优先级、截止日期。
 * PMS「新建任务」与 IM「转为任务 / 新建任务」对话框共用。
 */
import { Field, Input, Select } from "@/components/ui/input";
import { MemberMultiSelect, MemberSelect } from "@/components/oa/member-picker";
import { TASK_PRIORITY } from "@/lib/labels";
import type { MemberOption } from "@/lib/oa/types";
import { cn } from "@/lib/utils";
import { TaskProjectSelect, type TaskProjectOption } from "./task-project-picker";
import { TaskRichEditor } from "./task-rich-editor";
import { emptyDraftAttachments, TaskDraftAttachmentsBar, type DraftAttachments } from "./task-draft-attachments";

export type TaskPriorityValue = "LOW" | "MEDIUM" | "HIGH" | "URGENT";

export type TaskQuickValue = {
  title: string;
  description: string;
  projectId: string | null;
  project: TaskProjectOption | null;
  assigneeId: string | null;
  collaboratorIds: string[];
  priority: TaskPriorityValue;
  dueDate: string;
  attachments: DraftAttachments;
};

export function blankTaskQuickValue(meId: string | null, patch: Partial<TaskQuickValue> = {}): TaskQuickValue {
  return {
    title: "",
    description: "",
    projectId: null,
    project: null,
    assigneeId: meId,
    collaboratorIds: [],
    priority: "MEDIUM",
    dueDate: "",
    attachments: emptyDraftAttachments(),
    ...patch,
  };
}

export function TaskQuickFields({
  value,
  onChange,
  assignees,
  people,
  quickAssignees = [],
  onStageInlineImage,
  disabled,
  canAssign = true,
  selfId,
  canManageCollaborators = true,
}: {
  value: TaskQuickValue;
  onChange: (next: TaskQuickValue) => void;
  /** 负责人候选（单聊：自己与对方；群聊：群成员；PMS：全体成员） */
  assignees: MemberOption[];
  /** 协作人候选 */
  people: MemberOption[];
  /** 负责人旁的一键切换（如单聊里的「我 / 对方」） */
  quickAssignees?: { id: string; label: string }[];
  /** 富文本描述里粘贴/插入本地图片时的暂存回调 */
  onStageInlineImage?: (file: File) => string;
  disabled?: boolean;
  /** 负责人指派权（项目任务仅项目管理者；独立任务不受影响） */
  canAssign?: boolean;
  /** 当前用户：无指派权时负责人只能选自己或留空 */
  selfId?: string;
  /** 协作人管理权（项目任务为负责人或项目管理者；独立任务不受影响） */
  canManageCollaborators?: boolean;
}) {
  const set = (patch: Partial<TaskQuickValue>) => onChange({ ...value, ...patch });
  const selfOnly = !canAssign && !!selfId;
  const assigneeOptions = selfOnly ? assignees.filter((m) => m.id === selfId) : assignees;
  const quickOptions = selfOnly ? quickAssignees.filter((q) => q.id === selfId) : quickAssignees;
  const assignLockedHint = selfOnly ? "只能选自己或未指派，交给他人或 Bot 由项目管理者安排" : "仅项目管理者可安排负责人";
  return (
    <div className="grid grid-cols-2 gap-3 pb-1 max-md:grid-cols-1">
      <Field label="标题" required className="col-span-2 max-md:col-span-1">
        <Input autoFocus value={value.title} maxLength={200} disabled={disabled} onChange={(e) => set({ title: e.target.value })} placeholder="要做什么？" />
      </Field>
      <div className="col-span-2 max-md:col-span-1">
        <span className="mb-1 block text-xs font-medium text-ink-2">描述</span>
        <TaskRichEditor
          value={value.description}
          onChange={(description) => set({ description })}
          onStageInlineImage={onStageInlineImage}
          rows={4}
          maxLength={50000}
          disabled={disabled}
          placeholder="补充说明（可选，支持 Markdown 排版与粘贴图片）"
          testId="quick-task-description-editor"
        />
      </div>
      <div className="col-span-2 max-md:col-span-1">
        <TaskDraftAttachmentsBar value={value.attachments} onChange={(attachments) => set({ attachments })} disabled={disabled} />
      </div>
      <Field label="所属项目" className="col-span-2 max-md:col-span-1" hint={value.projectId ? "项目任务按项目成员权限可见，编号为项目编号-序号" : "独立任务编号为 TSK-*，默认只有参与人可见"}>
        <TaskProjectSelect value={value.projectId} current={value.project} disabled={disabled} onChange={(projectId, project) => set({ projectId, project })} />
      </Field>
      <div className="block">
        <span className="mb-1 flex items-center justify-between gap-2 text-xs font-medium text-ink-2">
          负责人
          {quickOptions.length > 0 && (
            <span className="flex items-center gap-1">
              {quickOptions.map((q) => (
                <button
                  key={q.id}
                  type="button"
                  disabled={disabled || (!canAssign && !selfOnly)}
                  onClick={() => set({ assigneeId: q.id })}
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[11px] font-normal pointer-coarse:px-2 pointer-coarse:py-1",
                    value.assigneeId === q.id ? "bg-accent-soft text-accent" : "text-ink-3 hover:bg-hover hover:text-ink",
                  )}
                >
                  {q.label}
                </button>
              ))}
            </span>
          )}
        </span>
        <span title={canAssign ? undefined : assignLockedHint} className="block">
          <MemberSelect members={assigneeOptions} value={value.assigneeId} disabled={disabled || (!canAssign && !selfOnly)} placeholder="未指派" onChange={(id) => set({ assigneeId: id })} />
        </span>
      </div>
      <Field label="优先级">
        <Select value={value.priority} disabled={disabled} onChange={(e) => set({ priority: e.target.value as TaskPriorityValue })}>
          {(Object.keys(TASK_PRIORITY) as TaskPriorityValue[]).map((k) => (
            <option key={k} value={k}>
              {TASK_PRIORITY[k].label}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="截止日期">
        <Input type="date" value={value.dueDate} disabled={disabled} onChange={(e) => set({ dueDate: e.target.value })} />
      </Field>
      <div className="col-span-2 max-md:col-span-1">
        <span className="mb-1 block text-xs font-medium text-ink-2">协作人</span>
        <span title={canManageCollaborators ? undefined : "仅任务负责人或项目管理者可管理协作者"} className="block">
          <MemberMultiSelect
            members={people}
            value={value.collaboratorIds}
            disabled={disabled || !canManageCollaborators}
            exclude={value.assigneeId ? [value.assigneeId] : []}
            addLabel="添加协作人"
            onChange={(ids) => set({ collaboratorIds: ids })}
          />
        </span>
      </div>
    </div>
  );
}
