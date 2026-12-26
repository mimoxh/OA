"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import {
  Copy,
  Download,
  ExternalLink,
  FileDown,
  FileText,
  FolderInput,
  GitFork,
  Link2,
  Lock,
  MoreHorizontal,
  Palette,
  Settings2,
  Star,
  StarOff,
  Table2,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { copyWithToast } from "@/lib/clipboard";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { ActionDropdownMenu, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { useAction } from "@/components/ui/use-action";
import { duplicateDocument, toggleFavorite, trashDocument } from "@/app/(app)/docs/actions";
import { buildDocNodeMenuItems, buildSpaceContextMenuItems, type DocMenuIcons, type SpaceMenuIcons } from "./doc-menu-helpers";
import { MoveDocDialog, type MoveTargetDoc, type MoveTargetSpace } from "./move-doc-dialog";
import { FormatBadge } from "./upload-dialog";
import type { UploadFamily } from "@/lib/docs/upload-formats";

export type DocItemMenuTarget = {
  id: string;
  title: string;
  icon: string | null;
  kind: string;
  spaceId: string;
  parentId: string | null;
};

const CARD_MENU_ICONS: DocMenuIcons = {
  openTab: <ExternalLink />,
  favorite: <Star />,
  unfavorite: <StarOff />,
  copyLink: <Link2 />,
  duplicate: <Copy />,
  move: <FolderInput />,
  exportMd: <FileDown />,
  downloadFile: <Download />,
  trash: <Trash2 />,
};

const SPACE_CARD_ICONS: SpaceMenuIcons = {
  graph: <GitFork />,
  exportSpace: <FileDown />,
  copyLink: <Link2 />,
  settings: <Settings2 />,
};

export function useDocCardMenu({
  doc,
  canEdit,
  favorite: initialFavorite,
  moveSpaces,
  moveDocs,
}: {
  doc: DocItemMenuTarget;
  canEdit: boolean;
  favorite: boolean;
  moveSpaces?: readonly MoveTargetSpace[];
  moveDocs?: readonly MoveTargetDoc[];
}) {
  const router = useRouter();
  const { run } = useAction();
  const [favorite, setFavorite] = useState(initialFavorite);
  const [moveOpen, setMoveOpen] = useState(false);

  const canMove = canEdit && !!moveSpaces && moveSpaces.some((s) => s.canEdit);

  const getItems = (): ActionMenuItem[] =>
    buildDocNodeMenuItems(
      doc,
      { canEdit, favorite, mode: "card" },
      {
        onOpenNewTab: () => window.open(`/docs/${doc.id}`, "_blank", "noopener,noreferrer"),
        onFavorite: () =>
          run(() => toggleFavorite(doc.id), {
            onSuccess: (r) => {
              setFavorite(r.favorite);
              toast.success(r.favorite ? "已添加到收藏" : "已取消收藏");
            },
          }),
        onCopyLink: () => {
          void copyWithToast(`${location.origin}/docs/${doc.id}`, "链接已复制");
        },
        onDuplicate: () =>
          run(() => duplicateDocument(doc.id), {
            success: "已创建副本",
            onSuccess: (r) => router.push(`/docs/${r.id}`),
          }),
        onMove: canMove ? () => setMoveOpen(true) : undefined,
        onExportMarkdown: () => window.open(`/api/docs/${doc.id}/export`, "_blank", "noopener"),
        onDownloadFile: () => window.open(`/api/docs/${doc.id}/file?download=1`, "_blank", "noopener"),
        onTrash: () => run(() => trashDocument(doc.id), { success: "已移到回收站" }),
      },
      CARD_MENU_ICONS,
    );

  const moveDialog: ReactNode = canMove ? (
    <MoveDocDialog
      open={moveOpen}
      onOpenChange={setMoveOpen}
      doc={moveOpen ? doc : null}
      spaces={moveSpaces ?? []}
      docs={moveDocs ?? []}
    />
  ) : null;

  return { getItems, moveDialog };
}

export function DocItemMoreButton({
  title,
  getItems,
  className,
}: {
  title: string;
  getItems: () => ActionMenuItem[];
  className?: string;
}) {
  const mobile = useIsMobileLayout();
  const [sheetOpen, setSheetOpen] = useState(false);

  if (mobile) {
    const sheet = sheetOpen ? toSheetActions(getItems(), () => setSheetOpen(false)) : null;
    return (
      <>
        <button
          type="button"
          title="更多"
          aria-label={`更多操作：${title}`}
          data-doc-item-more=""
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setSheetOpen(true);
          }}
          className={
            className ??
            "flex size-7 shrink-0 items-center justify-center rounded-md text-ink-3 active:bg-active"
          }
        >
          <MoreHorizontal className="size-4" />
        </button>
        <ActionSheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          title={title}
          header={sheet?.header}
          actions={sheet?.actions ?? []}
        />
      </>
    );
  }

  return (
    <ActionDropdownMenu
      items={getItems}
      align="end"
      contentClassName="w-48"
      preventCloseAutoFocus
      trigger={
        <button
          type="button"
          title="更多"
          aria-label={`更多操作：${title}`}
          data-doc-item-more=""
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          className={
            className ??
            "flex size-6 shrink-0 items-center justify-center rounded text-ink-3 opacity-0 transition-opacity hover:bg-active hover:text-ink group-hover:opacity-100 data-[state=open]:opacity-100"
          }
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      }
    />
  );
}

export function DocHomeFavoriteRow({
  doc,
  spaceName,
  updatedRelative,
  canEdit,
  moveSpaces,
  moveDocs,
}: {
  doc: DocItemMenuTarget;
  spaceName: string;
  spaceIcon?: string;
  updatedRelative: string;
  canEdit: boolean;
  moveSpaces: readonly MoveTargetSpace[];
  moveDocs: readonly MoveTargetDoc[];
}) {
  const { getItems, moveDialog } = useDocCardMenu({
    doc,
    canEdit,
    favorite: true,
    moveSpaces,
    moveDocs,
  });

  return (
    <>
      <ContextMenuArea asChild getItems={getItems} options={{ contentClassName: "w-48" }}>
        <div
          data-home-fav-doc={doc.id}
          className="oa-row-hover group flex items-center gap-2 px-2.5 py-2.5"
        >
          <Link href={`/docs/${doc.id}`} className="flex min-w-0 flex-1 items-center gap-3">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] border border-line bg-panel-soft text-ink-3">
              {doc.icon ? (
                <span className="text-[15px] leading-none">{doc.icon}</span>
              ) : doc.kind === "database" ? (
                <Table2 className="size-3.5 text-[var(--dot-teal)]" />
              ) : doc.kind === "whiteboard" ? (
                <Palette className="size-3.5 text-[var(--dot-violet)]" />
              ) : (
                <FileText className="size-3.5" />
              )}
            </span>
            <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium text-ink">{doc.title || "无标题"}</span>
            <span className="hidden shrink-0 text-[12.5px] text-ink-3 sm:inline">{spaceName}</span>
            <span className="w-20 shrink-0 text-right font-mono text-[12px] tabular-nums text-ink-4">{updatedRelative}</span>
          </Link>
          <DocItemMoreButton title={doc.title || "无标题"} getItems={getItems} />
        </div>
      </ContextMenuArea>
      {moveDialog}
    </>
  );
}

export function DocHomeSpaceCard({
  space,
  description,
  visibility,
  personal,
  pageCount,
  memberCount,
}: {
  space: { id: string; name: string; icon: string; canEdit: boolean };
  description: string | null;
  visibility: "PUBLIC" | "PRIVATE";
  personal: boolean;
  pageCount: number;
  memberCount: number;
}) {
  const getItems = () =>
    buildSpaceContextMenuItems(
      { ...space, canEdit: false },
      {
        onExportSpace: () => window.open(`/api/docs/spaces/${space.id}/export`, "_blank", "noopener"),
        onCopyLink: () => {
          void copyWithToast(`${location.origin}/docs?space=${space.id}`, "空间链接已复制");
        },
      },
      SPACE_CARD_ICONS,
    );

  return (
    <ContextMenuArea asChild getItems={getItems} options={{ contentClassName: "w-48" }}>
      <Link
        href={`/docs?space=${space.id}`}
        data-home-space-card={space.id}
        className="oa-row-hover flex gap-3 rounded-[10px] border border-line bg-canvas p-4 hover:border-line-strong"
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-[8px] border border-line bg-panel-soft text-[19px]">
          {space.icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-[15px] font-semibold tracking-[-0.01em] text-ink">
            <span className="truncate">{space.name}</span>
            {visibility === "PRIVATE" && <Lock className="size-3.5 shrink-0 text-ink-4" />}
          </span>
          <span className="mt-0.5 line-clamp-2 block text-[13px] text-ink-3">{description || "暂无描述"}</span>
          <span className="mt-2 block font-mono text-[12px] tabular-nums text-ink-4">
            {pageCount} 个页面 · {personal ? "仅自己可见" : `${memberCount} 位成员`}
          </span>
        </span>
      </Link>
    </ContextMenuArea>
  );
}

export function SpaceDocRow({
  doc,
  depth,
  fileFormat,
  updatedBy,
  updatedRelative,
  updatedDateTime,
  canEdit,
  favorite,
  moveSpaces,
  moveDocs,
}: {
  doc: DocItemMenuTarget;
  depth: number;
  fileFormat?: { family: UploadFamily | null; badge: string } | null;
  updatedBy: { name: string; avatarColor: string } | null;
  updatedRelative: string;
  updatedDateTime: string;
  canEdit: boolean;
  favorite: boolean;
  moveSpaces: readonly MoveTargetSpace[];
  moveDocs: readonly MoveTargetDoc[];
}) {
  const { getItems, moveDialog } = useDocCardMenu({
    doc,
    canEdit,
    favorite,
    moveSpaces,
    moveDocs,
  });

  return (
    <>
      <ContextMenuArea asChild getItems={getItems} options={{ contentClassName: "w-48" }}>
        <div
          data-space-doc-row={doc.id}
          className="oa-row-hover group flex h-11 items-center gap-2 border-b border-line px-3 last:border-b-0"
        >
          <Link href={`/docs/${doc.id}`} className="flex min-w-0 flex-1 items-center gap-2.5">
            {depth > 0 && <span style={{ width: depth * 20 }} className="shrink-0" />}
            <span className="flex size-6 shrink-0 items-center justify-center text-ink-3">
              {doc.icon ? (
                <span className="text-[15px] leading-none">{doc.icon}</span>
              ) : doc.kind === "database" ? (
                <Table2 className="size-3.5 text-[var(--dot-teal)]" />
              ) : doc.kind === "whiteboard" ? (
                <Palette className="size-3.5 text-[var(--dot-violet)]" />
              ) : (
                <FileText className="size-3.5" />
              )}
            </span>
            <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-ink">{doc.title || "无标题"}</span>
            {doc.kind === "database" && <Badge color="green">多维表格</Badge>}
            {doc.kind === "whiteboard" && <Badge color="purple">白板</Badge>}
            {doc.kind === "file" && <FormatBadge family={fileFormat?.family} label={fileFormat?.badge ?? "FILE"} />}
            {updatedBy && (
              <span className="hidden shrink-0 items-center gap-1.5 text-[12.5px] text-ink-3 sm:flex">
                <Avatar name={updatedBy.name} color={updatedBy.avatarColor} size={16} />
                {updatedBy.name}
              </span>
            )}
            <span className="w-20 shrink-0 text-right font-mono text-[12px] tabular-nums text-ink-4" title={updatedDateTime}>
              {updatedRelative}
            </span>
          </Link>
          <DocItemMoreButton title={doc.title || "无标题"} getItems={getItems} />
        </div>
      </ContextMenuArea>
      {moveDialog}
    </>
  );
}
