"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  CircleDot,
  Copy,
  ExternalLink,
  FolderOpen,
  Link2,
  MessagesSquare,
  MoreHorizontal,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { ActionDropdownMenu, normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { AvatarStack, UserChip } from "@/components/ui/avatar";
import { Dot, StatusBadge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Table, TBody, TD, TEmpty, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { formatDate } from "@/lib/format";
import { PROJECT_STATUS } from "@/lib/labels";
import { deleteProject, updateProject } from "@/app/(app)/pms/actions";
import { setRailPin } from "@/app/(app)/work/actions";
import { openBizGroup } from "@/app/(app)/messages/actions";

type ProjectStatusKey = keyof typeof PROJECT_STATUS;

export type ProjectListItem = {
  id: string;
  code: string;
  name: string;
  description: string | null;
  icon: string;
  color: string;
  status: ProjectStatusKey;
  spaceId: string | null;
  startDate: string | null;
  endDate: string | null;
  owner: { name: string; avatarColor: string };
  customer: { id: string; name: string } | null;
  members: { name: string; avatarColor: string }[];
  done: number;
  total: number;
  pinned: boolean;
  canManage: boolean;
};

function Progress({ done, total, color }: { done: number; total: number; color: string }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover">
        <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: color }} />
      </div>
      <span className="w-20 shrink-0 text-right text-xs tabular-nums text-ink-2">
        {done}/{total} · {pct}%
      </span>
    </div>
  );
}

function Dates({ start, end }: { start: string | null; end: string | null }) {
  if (!start && !end) return <span className="text-ink-3">未设置日期</span>;
  return (
    <span className="tabular-nums">
      {start ? formatDate(start) : "?"} → {end ? formatDate(end) : "?"}
    </span>
  );
}

export function ProjectListView({
  projects,
  view,
  filtered,
  canDelete,
}: {
  projects: ProjectListItem[];
  view: "card" | "list";
  filtered: boolean;
  canDelete: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const mobile = useIsMobileLayout();
  const [sheetProject, setSheetProject] = useState<ProjectListItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectListItem | null>(null);
  const [confirmName, setConfirmName] = useState("");

  const getItems = (p: ProjectListItem): ActionMenuItem[] => {
    const href = `/pms/projects/${p.id}`;
    const items: ActionMenuItem[] = [
      {
        key: "open",
        label: "打开项目",
        icon: <FolderOpen />,
        href,
      },
      {
        key: "open-new-tab",
        label: "在新标签页打开",
        icon: <ExternalLink />,
        href,
        external: true,
        sheetVisible: false,
      },
      { kind: "separator", key: "sep-nav" },
      {
        key: "pin",
        label: p.pinned ? "从侧边栏移除" : "固定到侧边栏",
        icon: p.pinned ? <PinOff /> : <Pin />,
        onSelect: () =>
          void run(() => setRailPin(`project:${p.id}`, !p.pinned), {
            success: p.pinned ? `已从侧边栏移除「${p.name}」` : `已将「${p.name}」固定到侧边栏`,
          }),
      },
      {
        key: "doc-space",
        label: "打开项目文档空间",
        icon: <FolderOpen />,
        href: p.spaceId ? `/docs?space=${p.spaceId}` : undefined,
        hidden: !p.spaceId,
      },
      {
        key: "biz-group",
        label: "进入项目群",
        icon: <MessagesSquare />,
        onSelect: () =>
          void run(() => openBizGroup({ bizType: "project", bizId: p.id }), {
            refresh: false,
            onSuccess: (res) => router.push(`/messages/${res.conversationId}`),
          }),
      },
      { kind: "separator", key: "sep-copy" },
      {
        key: "copy-code",
        label: `复制项目编码 (${p.code})`,
        icon: <Copy />,
        onSelect: () => void copyWithToast(p.code, `已复制项目编码 ${p.code}`, { label: "项目编码" }),
      },
      {
        key: "copy-link",
        label: "复制项目链接",
        icon: <Link2 />,
        onSelect: () => {
          const url = typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
          void copyWithToast(url, "项目链接已复制", { label: "项目链接" });
        },
      },
    ];

    if (p.canManage) {
      items.push(
        { kind: "separator", key: "sep-manage" },
        {
          kind: "sub",
          key: "status",
          label: "更改项目状态",
          icon: <CircleDot />,
          sheetVisible: false,
          children: (Object.keys(PROJECT_STATUS) as ProjectStatusKey[]).map((s) => ({
            key: `status-${s}`,
            label: PROJECT_STATUS[s].label,
            icon: <Dot color={PROJECT_STATUS[s].color} />,
            checked: p.status === s,
            onSelect: () => {
              if (p.status !== s) {
                void run(() => updateProject(p.id, { status: s }), {
                  success: `项目状态已改为「${PROJECT_STATUS[s].label}」`,
                });
              }
            },
          })),
        },
      );
    }

    if (canDelete) {
      items.push(
        { kind: "separator", key: "sep-danger" },
        {
          key: "delete",
          label: "删除项目",
          icon: <Trash2 />,
          danger: true,
          onSelect: () => {
            setConfirmName("");
            setDeleteTarget(p);
          },
        },
      );
    }

    return items;
  };

  const onContextMenuFor = (p: ProjectListItem) => (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const normalized = normalizeActionItems(getItems(p));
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

  const renderMore = (p: ProjectListItem, alwaysVisible = false) => {
    if (mobile) {
      return (
        <button
          type="button"
          aria-label={`项目「${p.name}」更多操作`}
          data-project-more={p.id}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setSheetProject(p);
          }}
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-ink-3 active:bg-hover active:text-ink"
        >
          <MoreHorizontal className="size-4" />
        </button>
      );
    }
    return (
      <ActionDropdownMenu
        items={() => getItems(p)}
        align="end"
        preventCloseAutoFocus
        trigger={
          <IconButton
            aria-label={`项目「${p.name}」更多操作`}
            data-project-more={p.id}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            className={alwaysVisible ? undefined : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"}
          >
            <MoreHorizontal className="size-4" />
          </IconButton>
        }
      />
    );
  };

  const sheetActions = sheetProject ? toSheetActions(getItems(sheetProject), () => setSheetProject(null)).actions : [];

  return (
    <>
      <div className={view === "card" ? undefined : "md:hidden"}>
        {projects.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line-strong py-10 text-center text-sm text-ink-3">
            没有符合条件的项目
            {filtered && (
              <Link href="/pms" className="ml-2 text-accent hover:underline">
                清除筛选
              </Link>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {projects.map((p) => (
              <div
                key={p.id}
                data-project-card={p.id}
                onContextMenu={onContextMenuFor(p)}
                onClick={() => router.push(`/pms/projects/${p.id}`)}
                className="group relative flex cursor-pointer flex-col overflow-hidden rounded-lg border border-line bg-canvas transition-shadow hover:shadow-card"
              >
                <div className="h-1" style={{ backgroundColor: p.color }} />
                <div className="flex flex-1 flex-col gap-3 p-4">
                  <div className="flex items-start gap-3">
                    <span
                      className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg text-2xl"
                      style={{ backgroundColor: `${p.color}1f` }}
                    >
                      {p.icon}
                    </span>
                    <div className="min-w-0 flex-1">
                      <Link
                        href={`/pms/projects/${p.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="block truncate font-medium text-ink group-hover:text-accent"
                      >
                        {p.name}
                      </Link>
                      <div className="mt-0.5 flex items-center gap-2 text-xs text-ink-3">
                        <span className="font-mono">{p.code}</span>
                        <span className="truncate">{p.customer ? p.customer.name : "内部项目"}</span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <StatusBadge map={PROJECT_STATUS} value={p.status} />
                      {renderMore(p)}
                    </div>
                  </div>
                  {p.description && <p className="line-clamp-2 text-[13px] text-ink-2">{p.description}</p>}
                  <Progress done={p.done} total={p.total} color={p.color} />
                  <div className="mt-auto flex items-center justify-between gap-2 border-t border-line pt-3 text-xs text-ink-2">
                    <UserChip name={p.owner.name} color={p.owner.avatarColor} />
                    <Dates start={p.startDate} end={p.endDate} />
                    <AvatarStack users={p.members} />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {view === "list" && (
        <div className="max-md:hidden">
          <Table>
            <THead>
              <TR>
                <TH>项目</TH>
                <TH>状态</TH>
                <TH>负责人</TH>
                <TH>成员</TH>
                <TH className="w-56">进度</TH>
                <TH>起止日期</TH>
                <TH>客户</TH>
                <TH className="w-8" />
              </TR>
            </THead>
            <TBody>
              {projects.length === 0 && <TEmpty colSpan={8}>没有符合条件的项目</TEmpty>}
              {projects.map((p) => (
                <TR key={p.id} data-project-row={p.id} onContextMenu={onContextMenuFor(p)} className="group">
                  <TD>
                    <Link href={`/pms/projects/${p.id}`} className="font-medium hover:text-accent hover:underline">
                      <span className="mr-1.5">{p.icon}</span>
                      {p.name}
                    </Link>
                  </TD>
                  <TD>
                    <StatusBadge map={PROJECT_STATUS} value={p.status} />
                  </TD>
                  <TD>
                    <UserChip name={p.owner.name} color={p.owner.avatarColor} />
                  </TD>
                  <TD>
                    <AvatarStack users={p.members} />
                  </TD>
                  <TD>
                    <Progress done={p.done} total={p.total} color={p.color} />
                  </TD>
                  <TD className="whitespace-nowrap text-ink-2">
                    <Dates start={p.startDate} end={p.endDate} />
                  </TD>
                  <TD className="text-ink-2">
                    {p.customer ? (
                      <Link href={`/crm/customers/${p.customer.id}`} className="hover:text-accent hover:underline">
                        {p.customer.name}
                      </Link>
                    ) : (
                      "—"
                    )}
                  </TD>
                  <TD className="text-right">{renderMore(p)}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <DialogContent
          size="sm"
          title="删除项目"
          description={
            deleteTarget
              ? `确定删除项目「${deleteTarget.name}」吗？所有任务、里程碑、工时记录将一并删除，此操作不可恢复。`
              : undefined
          }
          footer={
            <>
              <Button onClick={() => setDeleteTarget(null)}>取消</Button>
              <Button
                variant="danger"
                loading={pending}
                disabled={!deleteTarget || confirmName.trim() !== deleteTarget.name}
                onClick={() => {
                  if (!deleteTarget) return;
                  void run(() => deleteProject(deleteTarget.id), {
                    success: "项目已删除",
                    onSuccess: () => setDeleteTarget(null),
                  });
                }}
              >
                确认删除项目
              </Button>
            </>
          }
        >
          {deleteTarget && (
            <div className="pb-2">
              <Field label={`请输入项目名称「${deleteTarget.name}」以确认`} required>
                <Input
                  autoFocus
                  value={confirmName}
                  onChange={(e) => setConfirmName(e.target.value)}
                  placeholder={deleteTarget.name}
                />
              </Field>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <ActionSheet
        open={sheetProject !== null}
        onOpenChange={(open) => {
          if (!open) setSheetProject(null);
        }}
        title={sheetProject ? `项目操作：${sheetProject.name}` : "项目操作"}
        header={
          sheetProject ? (
            <div className="flex items-center gap-2 text-sm font-medium text-ink">
              <span>{sheetProject.icon}</span>
              <span className="truncate">{sheetProject.name}</span>
              <span className="ml-auto font-mono text-xs text-ink-3">{sheetProject.code}</span>
            </div>
          ) : undefined
        }
        actions={sheetActions}
      />
    </>
  );
}
