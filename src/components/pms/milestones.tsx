"use client";

import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { CalendarDays, CheckCircle2, Circle, Link2, MoreHorizontal, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { ActionDropdownMenu, normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button, IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { MILESTONE_STATUS } from "@/lib/labels";
import { formatDate, toDateInput } from "@/lib/format";
import { cn } from "@/lib/utils";
import { createMilestone, deleteMilestone, updateMilestone } from "@/app/(app)/pms/actions";

export type MilestoneRow = {
  id: string;
  name: string;
  description: string | null;
  dueDate: Date | null;
  status: "OPEN" | "DONE";
  total: number;
  done: number;
};

function MilestoneDialog({
  projectId,
  milestone,
  trigger,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  projectId: string;
  milestone?: MilestoneRow;
  trigger?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const setOpen = (v: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(v);
    controlledOnOpenChange?.(v);
  };
  const [form, setForm] = useState(() =>
    milestone
      ? { name: milestone.name, description: milestone.description ?? "", dueDate: toDateInput(milestone.dueDate) }
      : { name: "", description: "", dueDate: "" },
  );
  const { run, pending } = useAction();
  const submit = () =>
    run(
      () =>
        milestone
          ? updateMilestone(milestone.id, { name: form.name, description: form.description, dueDate: form.dueDate || null })
          : createMilestone(projectId, { name: form.name, description: form.description, dueDate: form.dueDate || null }),
      { success: milestone ? "里程碑已更新" : "里程碑已创建", onSuccess: () => setOpen(false) },
    );
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (v)
          setForm(
            milestone
              ? { name: milestone.name, description: milestone.description ?? "", dueDate: toDateInput(milestone.dueDate) }
              : { name: "", description: "", dueDate: "" },
          );
        setOpen(v);
      }}
    >
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent
        size="sm"
        title={milestone ? "编辑里程碑" : "新建里程碑"}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button variant="primary" loading={pending} onClick={submit}>
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3 pb-2">
          <Field label="名称" required>
            <Input autoFocus value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </Field>
          <Field label="目标日期">
            <Input type="date" value={form.dueDate} onChange={(e) => setForm((f) => ({ ...f, dueDate: e.target.value }))} />
          </Field>
          <Field label="说明">
            <Textarea rows={3} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} />
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function Milestones({ projectId, milestones, canManage }: { projectId: string; milestones: MilestoneRow[]; canManage: boolean }) {
  const { run, pending } = useAction();
  const mobile = useIsMobileLayout();
  const [editing, setEditing] = useState<MilestoneRow | null>(null);
  const [deleting, setDeleting] = useState<MilestoneRow | null>(null);
  const [sheetTarget, setSheetTarget] = useState<MilestoneRow | null>(null);
  const today = new Date().setHours(0, 0, 0, 0);

  const getItems = (m: MilestoneRow): ActionMenuItem[] => [
    {
      key: "toggle-status",
      label: m.status === "DONE" ? "重新打开" : "标记达成",
      icon: m.status === "DONE" ? <RotateCcw /> : <CheckCircle2 />,
      hidden: !canManage,
      onSelect: () =>
        void run(() => updateMilestone(m.id, { status: m.status === "DONE" ? "OPEN" : "DONE" }), {
          success: m.status === "DONE" ? "已重新打开" : "里程碑已达成 🎉",
        }),
    },
    {
      key: "edit",
      label: "编辑里程碑",
      icon: <Pencil />,
      hidden: !canManage,
      onSelect: () => setEditing(m),
    },
    {
      key: "copy-link",
      label: "复制链接",
      icon: <Link2 />,
      onSelect: () => {
        const href = `/pms/projects/${projectId}?view=milestones#milestone-${m.id}`;
        const url = typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
        void copyWithToast(url, "里程碑链接已复制", { label: "里程碑链接" });
      },
    },
    { kind: "separator", key: "sep-info", hidden: !canManage },
    {
      key: "task-count",
      label: `关联任务 ${m.total} 个`,
      icon: <Circle />,
      disabled: true,
      hidden: !canManage,
      sheetVisible: false,
    },
    { kind: "separator", key: "sep-danger", hidden: !canManage },
    {
      key: "delete",
      label: "删除里程碑",
      icon: <Trash2 />,
      danger: true,
      hidden: !canManage,
      onSelect: () => setDeleting(m),
    },
  ];

  const onContextMenuFor = (m: MilestoneRow) => (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const normalized = normalizeActionItems(getItems(m));
    if (!normalized.length) return;
    e.preventDefault();
    e.stopPropagation();
    openGlobalContextMenu({
      x: e.clientX,
      y: e.clientY,
      items: normalized,
      preventCloseAutoFocus: true,
    });
  };

  const addButton = canManage && (
    <MilestoneDialog
      projectId={projectId}
      trigger={
        <Button size="sm">
          <Plus className="size-3.5" />
          新建里程碑
        </Button>
      }
    />
  );
  if (!milestones.length) return <EmptyState icon="◆" title="还没有里程碑" description="用里程碑标记项目的关键节点，并把任务关联到里程碑追踪进度。" action={addButton} />;
  return (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <span className="text-sm text-ink-2">
          {milestones.filter((m) => m.status === "DONE").length}/{milestones.length} 个已达成
        </span>
        {addButton}
      </div>
      <ol className="relative space-y-3 border-l border-line pl-6">
        {milestones.map((m) => {
          const pct = m.total ? Math.round((m.done / m.total) * 100) : 0;
          const late = m.status === "OPEN" && m.dueDate && new Date(m.dueDate).getTime() < today;
          return (
            <li key={m.id} id={`milestone-${m.id}`} className="relative">
              <span className={cn("absolute -left-[31px] top-4 size-3 rotate-45 rounded-[2px] ring-4 ring-white", m.status === "DONE" ? "bg-[#448361]" : "bg-[#d9730d]")} />
              <div
                data-milestone-card={m.id}
                onContextMenu={onContextMenuFor(m)}
                className="rounded-lg border border-line bg-white p-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={cn("text-[15px] font-semibold", m.status === "DONE" && "text-ink-2")}>{m.name}</span>
                      <StatusBadge map={MILESTONE_STATUS} value={m.status} />
                      {late && <span className="text-xs text-danger">已延期</span>}
                    </div>
                    <div className="mt-1 flex items-center gap-1 text-xs text-ink-2">
                      <CalendarDays className="size-3" />
                      {m.dueDate ? formatDate(m.dueDate) : "未设定日期"}
                    </div>
                    {m.description && <p className="mt-2 text-sm text-ink-2">{m.description}</p>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {canManage && (
                      <>
                        <Button
                          size="xs"
                          variant={m.status === "DONE" ? "ghost" : "default"}
                          className="max-md:hidden"
                          onClick={() =>
                            run(() => updateMilestone(m.id, { status: m.status === "DONE" ? "OPEN" : "DONE" }), {
                              success: m.status === "DONE" ? "已重新打开" : "里程碑已达成 🎉",
                            })
                          }
                        >
                          {m.status === "DONE" ? <RotateCcw className="size-3" /> : <CheckCircle2 className="size-3" />}
                          {m.status === "DONE" ? "重新打开" : "标记达成"}
                        </Button>
                        <IconButton aria-label="编辑里程碑" className="max-md:hidden" onClick={() => setEditing(m)}>
                          <Pencil className="size-3.5" />
                        </IconButton>
                      </>
                    )}
                    {mobile ? (
                      <button
                        type="button"
                        aria-label="更多"
                        onClick={() => setSheetTarget(m)}
                        className="flex size-8 items-center justify-center rounded-md text-ink-3 active:bg-hover active:text-ink"
                      >
                        <MoreHorizontal className="size-4" />
                      </button>
                    ) : (
                      <ActionDropdownMenu
                        items={() => getItems(m)}
                        align="end"
                        preventCloseAutoFocus
                        trigger={
                          <IconButton aria-label="更多">
                            <MoreHorizontal className="size-4" />
                          </IconButton>
                        }
                      />
                    )}
                  </div>
                </div>
                <div className="mt-3 flex items-center gap-3">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover">
                    <div className="h-full rounded-full bg-[#448361]" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="shrink-0 text-xs tabular-nums text-ink-2">
                    {m.done}/{m.total} 任务 · {pct}%
                  </span>
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      {editing && (
        <MilestoneDialog
          key={editing.id}
          projectId={projectId}
          milestone={editing}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
        />
      )}

      <Dialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      >
        <DialogContent
          size="sm"
          title="删除里程碑"
          description={deleting ? `确定删除里程碑「${deleting.name}」吗？关联任务的里程碑将被清空，此操作不可恢复。` : undefined}
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>取消</Button>
              <Button
                variant="danger"
                loading={pending}
                onClick={() => {
                  if (!deleting) return;
                  void run(() => deleteMilestone(deleting.id), {
                    success: "里程碑已删除",
                    onSuccess: () => setDeleting(null),
                  });
                }}
              >
                确认删除
              </Button>
            </>
          }
        />
      </Dialog>

      <ActionSheet
        open={sheetTarget !== null}
        onOpenChange={(open) => {
          if (!open) setSheetTarget(null);
        }}
        title={sheetTarget ? `里程碑操作：${sheetTarget.name}` : "里程碑操作"}
        actions={sheetTarget ? toSheetActions(getItems(sheetTarget), () => setSheetTarget(null)).actions : []}
      />
    </div>
  );
}
