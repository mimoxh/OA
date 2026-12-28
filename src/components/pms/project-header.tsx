"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import {
  BarChart3,
  Building2,
  CalendarDays,
  CircleDot,
  Eye,
  FolderOpen,
  FolderPlus,
  Loader2,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Share2,
  Trash2,
  UserRound,
  Users,
  Wallet,
} from "lucide-react";
import { ActionDropdownMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/badge";
import { AvatarStack, UserChip } from "@/components/ui/avatar";
import { ConfirmButton, ConfirmDialog } from "@/components/ui/common";
import type { DialogControl } from "@/components/ui/dialog";
import { Properties, Property } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { InlineSelect, InlineText } from "@/components/ui/inline-edit";
import { PROJECT_STATUS } from "@/lib/labels";
import { formatDate, formatMoney } from "@/lib/format";
import type { UserOption } from "@/lib/members";
import { createProjectDocSpace, deleteProject, updateProject } from "@/app/(app)/pms/actions";
import { useBizGroup } from "@/components/im/biz-group-button";
import { ShareToChatDialog } from "@/components/im/share-to-chat";
import { ProjectDialog, type ProjectFormValue } from "@/components/pms/project-dialog";
import { useProjectPin } from "@/components/pms/project-pin-button";
import { ProjectCustomerField, type ProjectCustomerOption } from "@/components/pms/project-customer-field";
import { parseBudget } from "@/lib/pms/budget";

export type HeaderProject = {
  id: string;
  name: string;
  icon: string;
  status: keyof typeof PROJECT_STATUS;
  ownerId: string;
  spaceId: string | null;
  customer: { id: string; name: string } | null;
  startDate: Date | null;
  endDate: Date | null;
  budget: number;
  visibility: "PRIVATE" | "PUBLIC";
  members: { name: string; avatarColor: string }[];
  total: number;
  done: number;
  form: ProjectFormValue;
};

export function ProjectProperties({
  project: p,
  users,
  customers,
  canManage,
  canOpenCustomer,
}: {
  project: HeaderProject;
  users: UserOption[];
  customers: ProjectCustomerOption[] | null;
  canManage: boolean;
  canOpenCustomer: boolean;
}) {
  const { run, pending } = useAction();
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  const budgetText = p.budget ? String(p.budget) : "";
  const budgetDisplay = <span className="font-mono tabular-nums">{p.budget ? formatMoney(p.budget) : <span className="font-sans text-ink-3">未设置</span>}</span>;
  const saveBudget = async (text: string) => {
    const parsed = parseBudget(text);
    if (!parsed.ok) return parsed;
    if (parsed.value === p.budget) return { ok: true as const, data: undefined };
    return updateProject(p.id, { budget: parsed.value });
  };
  return (
    <Properties>
      <Property label="状态" icon={<CircleDot />}>
        <InlineSelect
          readOnly={!canManage}
          value={p.status}
          options={(Object.keys(PROJECT_STATUS) as (keyof typeof PROJECT_STATUS)[]).map((s) => ({ value: s, label: <StatusBadge map={PROJECT_STATUS} value={s} /> }))}
          onSave={(v) => updateProject(p.id, { status: v as "ACTIVE" })}
        />
      </Property>
      <Property label="负责人" icon={<UserRound />}>
        <InlineSelect
          readOnly={!canManage}
          value={p.ownerId}
          options={users.map((u) => ({ value: u.id, label: <UserChip name={u.name} color={u.avatarColor} /> }))}
          onSave={(v) => updateProject(p.id, { ownerId: v })}
        />
      </Property>
      <Property label="成员" icon={<Users />}>
        <Link href="?view=members" scroll={false} className="inline-flex items-center gap-2 rounded px-1 py-0.5 hover:bg-hover">
          <AvatarStack users={p.members} max={6} />
          <span className="text-xs text-ink-2">{p.members.length} 人</span>
        </Link>
      </Property>
      <Property label="进度" icon={<BarChart3 />}>
        <span className="flex w-72 max-w-full items-center gap-2">
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover">
            <span className="block h-full rounded-full bg-dot-teal" style={{ width: `${pct}%` }} />
          </span>
          <span className="shrink-0 text-xs tabular-nums text-ink-2">
            {p.done}/{p.total} · {pct}%
          </span>
        </span>
      </Property>
      <Property label="周期" icon={<CalendarDays />}>
        <span className="text-ink-2">
          {formatDate(p.startDate)} → {formatDate(p.endDate)}
        </span>
      </Property>
      <Property label="客户" icon={<Building2 />}>
        <ProjectCustomerField projectId={p.id} customer={p.customer} customers={customers} canManage={canManage} canOpenCustomer={canOpenCustomer} />
      </Property>
      <Property label="预算" icon={<Wallet />}>
        {canManage ? (
          <div data-project-budget="edit" className="min-w-0">
            <InlineText
              value={budgetText}
              onSave={saveBudget}
              placeholder="未设置"
              display={budgetDisplay}
              inputMode="decimal"
              ariaLabel="预算（元）"
              title="编辑预算"
            />
          </div>
        ) : (
          <div data-project-budget="readonly" className="flex min-h-7 items-center text-sm">
            {budgetDisplay}
          </div>
        )}
      </Property>
      <Property label="可见性" icon={<Eye />}>
        <InlineSelect
          readOnly={!canManage}
          value={p.visibility}
          options={[
            { value: "PRIVATE", label: "私有" },
            { value: "PUBLIC", label: "公开（全员可见）" },
          ]}
          onSave={(v) => updateProject(p.id, { visibility: v as "PUBLIC" })}
        />
      </Property>
      <Property label="项目文档" icon={<FolderOpen />}>
        {p.spaceId ? (
          <Link href={`/docs?space=${p.spaceId}`} className="inline-flex items-center gap-1 hover:text-accent hover:underline">
            {p.icon} {p.name} 文档空间
          </Link>
        ) : canManage ? (
          <Button size="xs" variant="ghost" loading={pending} onClick={() => run(() => createProjectDocSpace(p.id), { success: "项目文档空间已创建" })}>
            <FolderPlus className="size-3.5" />
            创建项目文档空间
          </Button>
        ) : (
          <span className="text-ink-3">无</span>
        )}
      </Property>
    </Properties>
  );
}

type ProjectActionProps = {
  project: HeaderProject;
  users: UserOption[];
  customers: { id: string; name: string }[] | null;
  canManage: boolean;
  canDelete: boolean;
  currentUserId: string;
};

function useDeleteProject(p: HeaderProject) {
  const router = useRouter();
  const { run } = useAction();
  return {
    danger: true,
    title: "删除项目",
    description: `确定删除项目「${p.name}」吗？所有任务、里程碑、工时记录将一并删除，此操作不可恢复。`,
    confirmText: "删除项目",
    onConfirm: () => run(() => deleteProject(p.id), { success: "项目已删除", refresh: false, onSuccess: () => router.push("/pms") }),
  };
}

/** 手机「更多操作」面板里的编辑和删除 */
export function ProjectActions({ project: p, users, customers, canManage, canDelete, currentUserId }: ProjectActionProps) {
  const deletion = useDeleteProject(p);
  return (
    <>
      {canManage && (
        <ProjectDialog
          users={users}
          customers={customers}
          projectId={p.id}
          initial={p.form}
          currentCustomer={p.customer}
          currentUserId={currentUserId}
          trigger={
            <Button size="sm">
              <Pencil className="size-3.5" />
              编辑
            </Button>
          }
        />
      )}
      {canDelete && (
        <ConfirmButton {...deletion}>
          <Trash2 className="size-3.5" />
          删除项目
        </ConfirmButton>
      )}
    </>
  );
}

/** 电脑顶栏的「更多」：新建任务以外的操作。菜单关上就卸载，所以对话框放在菜单外面，关闭后焦点回到「更多」 */
export function ProjectMoreMenu({
  project: p,
  users,
  customers,
  canManage,
  canDelete,
  currentUserId,
  groupConversationId,
  pinned,
}: ProjectActionProps & { groupConversationId?: string; pinned: boolean }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState<"share" | "edit" | "delete" | null>(null);
  const group = useBizGroup({ bizType: "project", bizId: p.id, existingConversationId: groupConversationId });
  const pin = useProjectPin({ projectId: p.id, name: p.name, pinned });
  const deletion = useDeleteProject(p);
  const control = (name: NonNullable<typeof dialog>): DialogControl => ({
    open: dialog === name,
    onOpenChange: (open) => setDialog(open ? name : null),
    onCloseAutoFocus: (e) => {
      e.preventDefault();
      trigger.current?.focus();
    },
  });
  const items: ActionMenuItem[] = [
    { key: "group", label: group.label, icon: <MessagesSquare />, disabled: group.pending, onSelect: group.open },
    { key: "share", label: "分享到会话", icon: <Share2 />, onSelect: () => setDialog("share") },
    { key: "pin", label: pin.label, icon: pinned ? <PinOff /> : <Pin />, disabled: pin.pending, onSelect: pin.toggle },
    { kind: "separator", key: "sep-edit" },
    { key: "edit", label: "编辑项目", icon: <Pencil />, hidden: !canManage, onSelect: () => setDialog("edit") },
    { kind: "separator", key: "sep-delete" },
    { key: "delete", label: "删除项目", icon: <Trash2 />, danger: true, hidden: !canDelete, onSelect: () => setDialog("delete") },
  ];
  return (
    <>
      <ActionDropdownMenu
        items={items}
        preventCloseAutoFocus={false}
        trigger={
          <Button ref={trigger} aria-label="更多操作">
            {group.pending || pin.pending ? <Loader2 className="size-3.5 animate-spin" /> : <MoreHorizontal className="size-3.5" />}
            更多
          </Button>
        }
      />
      <ShareToChatDialog {...control("share")} refType="project" refId={p.id} title={p.name} subtitle={p.customer?.name ?? "内部项目"} />
      {canManage && <ProjectDialog control={control("edit")} users={users} customers={customers} projectId={p.id} initial={p.form} currentCustomer={p.customer} currentUserId={currentUserId} />}
      {canDelete && <ConfirmDialog {...control("delete")} {...deletion} />}
    </>
  );
}
