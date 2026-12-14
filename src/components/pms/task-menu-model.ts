import { addDays, format, isBefore, startOfDay, startOfWeek } from "date-fns";
import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { TASK_PRIORITY_ORDER, TASK_STATUS_ORDER } from "@/lib/pms/utils";

export type TaskStatusKey = (typeof TASK_STATUS_ORDER)[number];
export type TaskPriorityKey = (typeof TASK_PRIORITY_ORDER)[number];

export type TaskMenuTarget = {
  id: string;
  no?: number | null;
  projectId: string;
  projectCode?: string | null;
  title: string;
  status: TaskStatusKey;
  priority: TaskPriorityKey;
  assigneeId?: string | null;
  dueDate?: Date | string | null;
  typeId?: string | null;
  milestoneId?: string | null;
  isSubtask?: boolean;
  subtaskTotal?: number;
};

export type TaskMenuMember = {
  id: string;
  name: string;
  avatarColor?: string;
};

export type TaskMenuType = {
  id: string;
  name: string;
  color: string;
};

export type TaskMenuMilestone = {
  id: string;
  name: string;
};

export type TaskMenuOptions = {
  canEdit: boolean;
  /** 可安排负责人（项目任务仅项目管理者；缺省 true 保持既有行为，服务端仍会拦截越权） */
  canAssign?: boolean;
  meId?: string;
  members?: TaskMenuMember[];
  types?: TaskMenuType[];
  milestones?: TaskMenuMilestone[];
  aiEnabled?: boolean;
  now?: Date;
};

export type TaskMenuPatch = {
  status?: TaskStatusKey;
  priority?: TaskPriorityKey;
  assigneeId?: string | null;
  dueDate?: string | null;
  typeId?: string | null;
  milestoneId?: string | null;
};

export type TaskMenuHandlers = {
  onOpen: () => void;
  onUpdate: (patch: TaskMenuPatch, successMessage: string) => void;
  onAddSubtask?: () => void;
  onCopyCode?: (code: string) => void;
  onCopyLink: (href: string) => void;
  onRunAi?: (prompt: string) => void;
  onDelete?: () => void;
};

export type TaskMenuIcons = {
  open?: ReactNode;
  openNewTab?: ReactNode;
  status?: ReactNode;
  statusItem?: (status: TaskStatusKey) => ReactNode;
  priority?: ReactNode;
  priorityItem?: (priority: TaskPriorityKey) => ReactNode;
  assignee?: ReactNode;
  assigneeMe?: ReactNode;
  assigneeItem?: (member: TaskMenuMember) => ReactNode;
  assigneeClear?: ReactNode;
  due?: ReactNode;
  dueClear?: ReactNode;
  type?: ReactNode;
  typeItem?: (type: TaskMenuType) => ReactNode;
  milestone?: ReactNode;
  addSubtask?: ReactNode;
  copyCode?: ReactNode;
  copyLink?: ReactNode;
  ai?: ReactNode;
  delete?: ReactNode;
};

export function formatTaskCode(projectCode: string | null | undefined, no: number | null | undefined): string | null {
  const code = projectCode?.trim();
  if (!code || typeof no !== "number" || !Number.isFinite(no) || no <= 0) return null;
  return `${code}-${no}`;
}

export function taskDetailPath(projectId: string, taskId: string): string {
  return `/pms/projects/${projectId}?task=${taskId}`;
}

export function normalizeDueDateStr(dueDate: Date | string | null | undefined): string | null {
  if (!dueDate) return null;
  if (typeof dueDate === "string") {
    const trimmed = dueDate.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : format(parsed, "yyyy-MM-dd");
  }
  return Number.isNaN(dueDate.getTime()) ? null : format(dueDate, "yyyy-MM-dd");
}

export function computeQuickDueDates(now = new Date()): {
  today: string;
  tomorrow: string;
  friday: string;
  nextMonday: string;
} {
  const todayDate = startOfDay(now);
  const weekStart = startOfWeek(todayDate, { weekStartsOn: 1 });
  const thisFriday = addDays(weekStart, 4);
  const fridayDate = isBefore(thisFriday, todayDate) ? addDays(thisFriday, 7) : thisFriday;
  const nextMondayDate = addDays(weekStart, 7);
  return {
    today: format(todayDate, "yyyy-MM-dd"),
    tomorrow: format(addDays(todayDate, 1), "yyyy-MM-dd"),
    friday: format(fridayDate, "yyyy-MM-dd"),
    nextMonday: format(nextMondayDate, "yyyy-MM-dd"),
  };
}

export function buildTaskAiPrompt(task: TaskMenuTarget): string {
  const code = formatTaskCode(task.projectCode, task.no);
  const ref = code ? `${code}「${task.title}」` : `「${task.title}」`;
  return `请帮我拆解和分析任务 ${ref}（任务 ID：${task.id}），给出执行步骤、风险点与建议子任务。`;
}

export function buildTaskMenuItems(
  task: TaskMenuTarget,
  options: TaskMenuOptions,
  handlers: TaskMenuHandlers,
  icons: TaskMenuIcons = {},
): ActionMenuItem[] {
  const href = taskDetailPath(task.projectId, task.id);
  const code = formatTaskCode(task.projectCode, task.no);
  const currentDue = normalizeDueDateStr(task.dueDate);
  const quickDue = computeQuickDueDates(options.now);
  const members = options.members ?? [];
  const types = options.types ?? [];
  const milestones = options.milestones ?? [];
  const meMember = options.meId ? members.find((m) => m.id === options.meId) : undefined;

  const items: ActionMenuItem[] = [
    {
      key: "open",
      label: "打开任务详情",
      icon: icons.open,
      onSelect: handlers.onOpen,
    },
    {
      key: "open-new-tab",
      label: "在新标签页打开",
      icon: icons.openNewTab,
      href,
      external: true,
      sheetVisible: false,
    },
  ];

  if (options.canEdit) {
    items.push(
      { kind: "separator", key: "sep-edit" },
      {
        kind: "sub",
        key: "status",
        label: "状态改为",
        icon: icons.status,
        sheetVisible: false,
        children: TASK_STATUS_ORDER.map((s) => ({
          key: `status-${s}`,
          label: TASK_STATUS[s].label,
          icon: icons.statusItem?.(s),
          checked: task.status === s,
          onSelect: () => {
            if (task.status !== s) {
              handlers.onUpdate({ status: s }, `状态已改为「${TASK_STATUS[s].label}」`);
            }
          },
        })),
      },
      {
        kind: "sub",
        key: "priority",
        label: "优先级",
        icon: icons.priority,
        sheetVisible: false,
        children: TASK_PRIORITY_ORDER.map((p) => ({
          key: `priority-${p}`,
          label: TASK_PRIORITY[p].label,
          icon: icons.priorityItem?.(p),
          checked: task.priority === p,
          onSelect: () => {
            if (task.priority !== p) {
              handlers.onUpdate({ priority: p }, `优先级已改为「${TASK_PRIORITY[p].label}」`);
            }
          },
        })),
      },
    );

    if (members.length > 0) {
      const assigneeChildren: ActionMenuItem[] = [];
      if (meMember) {
        assigneeChildren.push(
          {
            key: "assignee-me",
            label: "指派给我",
            icon: icons.assigneeMe ?? icons.assigneeItem?.(meMember),
            checked: task.assigneeId === meMember.id,
            onSelect: () => {
              if (task.assigneeId !== meMember.id) {
                handlers.onUpdate({ assigneeId: meMember.id }, `已指派给 ${meMember.name}`);
              }
            },
          },
          { kind: "separator", key: "assignee-me-sep" },
        );
      }
      for (const m of members) {
        assigneeChildren.push({
          key: `assignee-${m.id}`,
          label: m.name,
          icon: icons.assigneeItem?.(m),
          checked: task.assigneeId === m.id,
          onSelect: () => {
            if (task.assigneeId !== m.id) {
              handlers.onUpdate({ assigneeId: m.id }, `已指派给 ${m.name}`);
            }
          },
        });
      }
      assigneeChildren.push(
        { kind: "separator", key: "assignee-clear-sep" },
        {
          key: "assignee-clear",
          label: "取消指派",
          icon: icons.assigneeClear,
          disabled: !task.assigneeId,
          onSelect: () => handlers.onUpdate({ assigneeId: null }, "已取消指派"),
        },
      );
      items.push({
        kind: "sub",
        key: "assignee",
        label: "负责人",
        icon: icons.assignee,
        sheetVisible: false,
        disabled: options.canAssign === false,
        children: options.canAssign === false
          ? [{ kind: "label", key: "assignee-denied-hint", label: "仅项目管理者可安排负责人" }]
          : assigneeChildren,
      });
    }

    items.push({
      kind: "sub",
      key: "due",
      label: "快速排期",
      icon: icons.due,
      sheetVisible: false,
      children: [
        {
          key: "due-today",
          label: "今天",
          shortcut: quickDue.today.slice(5),
          checked: currentDue === quickDue.today,
          onSelect: () => handlers.onUpdate({ dueDate: quickDue.today }, `截止日期已设为今天 (${quickDue.today})`),
        },
        {
          key: "due-tomorrow",
          label: "明天",
          shortcut: quickDue.tomorrow.slice(5),
          checked: currentDue === quickDue.tomorrow,
          onSelect: () => handlers.onUpdate({ dueDate: quickDue.tomorrow }, `截止日期已设为明天 (${quickDue.tomorrow})`),
        },
        {
          key: "due-friday",
          label: "本周五",
          shortcut: quickDue.friday.slice(5),
          checked: currentDue === quickDue.friday,
          onSelect: () => handlers.onUpdate({ dueDate: quickDue.friday }, `截止日期已设为本周五 (${quickDue.friday})`),
        },
        {
          key: "due-next-monday",
          label: "下周一",
          shortcut: quickDue.nextMonday.slice(5),
          checked: currentDue === quickDue.nextMonday,
          onSelect: () => handlers.onUpdate({ dueDate: quickDue.nextMonday }, `截止日期已设为下周一 (${quickDue.nextMonday})`),
        },
        { kind: "separator", key: "due-clear-sep" },
        {
          key: "due-clear",
          label: "清除截止日期",
          icon: icons.dueClear,
          disabled: !currentDue,
          onSelect: () => handlers.onUpdate({ dueDate: null }, "已清除截止日期"),
        },
      ],
    });

    if (types.length > 0) {
      items.push({
        kind: "sub",
        key: "type",
        label: "任务类型",
        icon: icons.type,
        sheetVisible: false,
        children: [
          ...types.map((ty) => ({
            key: `type-${ty.id}`,
            label: ty.name,
            icon: icons.typeItem?.(ty),
            checked: task.typeId === ty.id,
            onSelect: () => {
              if (task.typeId !== ty.id) {
                handlers.onUpdate({ typeId: ty.id }, `任务类型已改为「${ty.name}」`);
              }
            },
          })),
          { kind: "separator", key: "type-clear-sep" },
          {
            key: "type-clear",
            label: "未分类",
            disabled: !task.typeId,
            onSelect: () => handlers.onUpdate({ typeId: null }, "已设为未分类"),
          },
        ],
      });
    }

    if (milestones.length > 0) {
      items.push({
        kind: "sub",
        key: "milestone",
        label: "里程碑",
        icon: icons.milestone,
        sheetVisible: false,
        children: [
          ...milestones.map((m) => ({
            key: `milestone-${m.id}`,
            label: m.name,
            checked: task.milestoneId === m.id,
            onSelect: () => {
              if (task.milestoneId !== m.id) {
                handlers.onUpdate({ milestoneId: m.id }, `已关联里程碑「${m.name}」`);
              }
            },
          })),
          { kind: "separator", key: "milestone-clear-sep" },
          {
            key: "milestone-clear",
            label: "不关联里程碑",
            disabled: !task.milestoneId,
            onSelect: () => handlers.onUpdate({ milestoneId: null }, "已取消里程碑关联"),
          },
        ],
      });
    }

    if (!task.isSubtask && handlers.onAddSubtask) {
      items.push({
        key: "add-subtask",
        label: "添加子任务",
        icon: icons.addSubtask,
        onSelect: handlers.onAddSubtask,
      });
    }
  }

  items.push({ kind: "separator", key: "sep-util" });

  if (code && handlers.onCopyCode) {
    items.push({
      key: "copy-code",
      label: `复制任务编号 (${code})`,
      icon: icons.copyCode,
      onSelect: () => handlers.onCopyCode?.(code),
    });
  }

  items.push({
    key: "copy-link",
    label: "复制任务链接",
    icon: icons.copyLink,
    onSelect: () => handlers.onCopyLink(href),
  });

  if (options.aiEnabled && handlers.onRunAi) {
    items.push({
      key: "ai-studio",
      label: "交给 AI Studio 拆解/分析",
      icon: icons.ai,
      onSelect: () => handlers.onRunAi?.(buildTaskAiPrompt(task)),
    });
  }

  if (options.canEdit && handlers.onDelete) {
    items.push(
      { kind: "separator", key: "sep-danger" },
      {
        key: "delete",
        label: task.subtaskTotal ? `删除任务（含 ${task.subtaskTotal} 个子任务）` : "删除任务",
        icon: icons.delete,
        danger: true,
        onSelect: handlers.onDelete,
      },
    );
  }

  return items;
}
