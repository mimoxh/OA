"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { TASK_PRIORITY } from "@/lib/labels";
import { asTagColor, type TASK_STATUS_ORDER } from "@/lib/pms/utils";

type Status = (typeof TASK_STATUS_ORDER)[number];

export type TaskTypeOption = { id: string; name: string; color: string };

export type BoardTask = {
  id: string;
  no: number;
  projectId: string;
  projectCode: string;
  title: string;
  parent: { id: string; title: string } | null;
  type: TaskTypeOption | null;
  typeId: string | null;
  assigneeId: string | null;
  milestoneId: string | null;
  status: Status;
  priority: keyof typeof TASK_PRIORITY;
  sortOrder: number;
  dueDate: Date | null;
  assignee: { name: string; avatarColor: string } | null;
  subtaskTotal: number;
  subtaskDone: number;
  commentCount: number;
  milestone: string | null;
};

export function useOpenTask() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  return (id: string) => {
    const next = new URLSearchParams(params.toString());
    next.set("task", id);
    router.push(`${pathname}?${next}`, { scroll: false });
  };
}

export function PriorityTag({ priority }: { priority: keyof typeof TASK_PRIORITY }) {
  if (priority === "MEDIUM" || priority === "LOW") return null;
  return <Badge color={TASK_PRIORITY[priority].color}>{TASK_PRIORITY[priority].label}</Badge>;
}

export function TaskTypeTag({ type }: { type: TaskTypeOption | null }) {
  if (!type) return null;
  return <Badge color={asTagColor(type.color)}>{type.name}</Badge>;
}
