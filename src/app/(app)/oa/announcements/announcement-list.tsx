"use client";

import Link from "next/link";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { ExternalLink, Eye, Link2, MoreHorizontal, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { ActionDropdownMenu, normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { formatDateTime, formatRelative } from "@/lib/format";
import { CATEGORY_COLOR } from "@/lib/oa/types";
import { cn } from "@/lib/utils";
import { deleteAnnouncement, setAnnouncementPinned } from "./actions";
import { AnnouncementDialog } from "./announcement-dialog";

export type AnnouncementListItem = {
  id: string;
  title: string;
  content: string;
  excerpt: string;
  category: string;
  pinned: boolean;
  read: boolean;
  publishedAt: string;
  readCount: number;
  author: { name: string; avatarColor: string };
};

export function AnnouncementList({
  rows,
  totalUsers,
  editable,
}: {
  rows: AnnouncementListItem[];
  totalUsers: number;
  editable: boolean;
}) {
  const { run, pending } = useAction();
  const mobile = useIsMobileLayout();
  const [editing, setEditing] = useState<AnnouncementListItem | null>(null);
  const [deleting, setDeleting] = useState<AnnouncementListItem | null>(null);
  const [sheetItem, setSheetItem] = useState<AnnouncementListItem | null>(null);

  const getItems = (a: AnnouncementListItem): ActionMenuItem[] => {
    const href = `/oa/announcements/${a.id}`;
    const items: ActionMenuItem[] = [
      {
        key: "open",
        label: "打开详情",
        icon: <Eye />,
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
      {
        key: "copy-link",
        label: "复制链接",
        icon: <Link2 />,
        onSelect: () => {
          const url = typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
          void copyWithToast(url, "公告链接已复制", { label: "公告链接" });
        },
      },
    ];

    if (editable) {
      items.push(
        { kind: "separator", key: "sep-admin" },
        {
          key: "toggle-pin",
          label: a.pinned ? "取消置顶" : "置顶公告",
          icon: a.pinned ? <PinOff /> : <Pin />,
          onSelect: () =>
            void run(() => setAnnouncementPinned(a.id, !a.pinned), {
              success: a.pinned ? "已取消置顶" : "已置顶",
            }),
        },
        {
          key: "edit",
          label: "编辑公告",
          icon: <Pencil />,
          onSelect: () => setEditing(a),
        },
        { kind: "separator", key: "sep-danger" },
        {
          key: "delete",
          label: "删除公告",
          icon: <Trash2 />,
          danger: true,
          onSelect: () => setDeleting(a),
        },
      );
    }

    return items;
  };

  const onContextMenuFor = (a: AnnouncementListItem) => (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const normalized = normalizeActionItems(getItems(a));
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

  return (
    <>
      <div className="divide-y divide-line border-y border-line">
        {rows.map((a) => (
          <div
            key={a.id}
            data-announcement-row={a.id}
            onContextMenu={onContextMenuFor(a)}
            className="group relative flex items-start gap-2 transition-colors duration-instant hover:bg-sidebar max-md:active:bg-hover"
          >
            <Link href={`/oa/announcements/${a.id}`} className="flex min-w-0 flex-1 gap-3 px-1 py-3.5 max-md:gap-2">
              <span className="mt-2 flex w-2 justify-center">{!a.read && <span className="size-[7px] rounded-full bg-accent" title="未读" />}</span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  {a.pinned && <Pin className="size-3.5 shrink-0 fill-dot-amber text-dot-amber" />}
                  <span
                    className={cn(
                      "truncate text-[15px] group-hover:underline max-md:min-w-0 max-md:flex-1 max-md:group-hover:no-underline",
                      a.read ? "text-ink" : "font-semibold text-ink",
                    )}
                  >
                    {a.title}
                  </span>
                  <Badge color={CATEGORY_COLOR[a.category] ?? "gray"}>{a.category}</Badge>
                </div>
                <p className="mt-1 line-clamp-1 text-[13px] text-ink-2 max-md:line-clamp-2">{a.excerpt}</p>
                <div className="mt-1.5 flex items-center gap-3 text-xs text-ink-3">
                  <span className="flex items-center gap-1">
                    <Avatar name={a.author.name} color={a.author.avatarColor} size={16} />
                    {a.author.name}
                  </span>
                  <span title={formatDateTime(a.publishedAt)}>{formatRelative(a.publishedAt)}</span>
                  <span>
                    {a.readCount}/{totalUsers} 已读
                  </span>
                </div>
              </div>
            </Link>
            <div className="shrink-0 pr-1 pt-3">
              {mobile ? (
                <button
                  type="button"
                  aria-label={`公告「${a.title}」更多操作`}
                  onClick={() => setSheetItem(a)}
                  className="flex size-8 items-center justify-center rounded-md text-ink-3 active:bg-hover active:text-ink"
                >
                  <MoreHorizontal className="size-4" />
                </button>
              ) : (
                <ActionDropdownMenu
                  items={() => getItems(a)}
                  align="end"
                  preventCloseAutoFocus
                  trigger={
                    <IconButton
                      aria-label={`公告「${a.title}」更多操作`}
                      className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                    >
                      <MoreHorizontal className="size-4" />
                    </IconButton>
                  }
                />
              )}
            </div>
          </div>
        ))}
      </div>

      {editing && (
        <AnnouncementDialog
          key={editing.id}
          initial={{
            id: editing.id,
            title: editing.title,
            content: editing.content,
            category: editing.category,
            pinned: editing.pinned,
          }}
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
          title="删除公告"
          description={deleting ? `删除公告「${deleting.title}」后所有成员将无法查看，且不可恢复。` : undefined}
          footer={
            <>
              <Button onClick={() => setDeleting(null)}>取消</Button>
              <Button
                variant="danger"
                loading={pending}
                onClick={() => {
                  if (!deleting) return;
                  void run(() => deleteAnnouncement(deleting.id), {
                    success: "公告已删除",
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
        open={sheetItem !== null}
        onOpenChange={(open) => {
          if (!open) setSheetItem(null);
        }}
        title={sheetItem ? `公告操作：${sheetItem.title}` : "公告操作"}
        actions={sheetItem ? toSheetActions(getItems(sheetItem), () => setSheetItem(null)).actions : []}
      />
    </>
  );
}
