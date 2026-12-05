"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import {
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileDown,
  FilePlus2,
  FileText,
  FileUp,
  FolderInput,
  GitFork,
  Link2,
  Lock,
  MoreHorizontal,
  Palette,
  Pencil,
  Plus,
  Settings2,
  Share2,
  Star,
  StarOff,
  Table2,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { copyWithToast } from "@/lib/clipboard";
import { ActionDropdownMenu, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import type { NavSpace, TreeDoc } from "@/lib/docs/queries";
import { createDatabase, createDocument, createWhiteboard, duplicateDocument, moveDocument, toggleFavorite, trashDocument, updateDocument } from "@/app/(app)/docs/actions";
import { SpaceFormDialog } from "./space-dialog";
import { ImportDialog } from "./import-dialog";
import { FormatBadge, hasDraggedFiles, UploadDialog, type UploadTarget } from "./upload-dialog";
import { DOC_META_EVENT, type DocMetaDetail } from "./events";
import { buildDocNodeMenuItems, buildSpaceContextMenuItems, type DocMenuIcons, type SpaceMenuIcons } from "./doc-menu-helpers";
import { MoveDocDialog } from "./move-doc-dialog";
import { ShareDocDialog, type ShareDocTarget } from "./share-doc-dialog";

const EXPANDED_KEY = "docs:tree:expanded";
type DropPos = "before" | "after" | "inside";

const SPACE_MENU_ICONS: SpaceMenuIcons = {
  newPage: <FilePlus2 />,
  newDatabase: <Table2 />,
  newWhiteboard: <Palette />,
  upload: <Upload />,
  importMd: <FileUp />,
  graph: <GitFork />,
  exportSpace: <FileDown />,
  copyLink: <Link2 />,
  settings: <Settings2 />,
};

const DOC_MENU_ICONS: DocMenuIcons = {
  openTab: <ExternalLink />,
  rename: <Pencil />,
  favorite: <Star />,
  unfavorite: <StarOff />,
  copyLink: <Link2 />,
  share: <Share2 />,
  newPage: <FilePlus2 />,
  newDatabase: <Table2 />,
  newWhiteboard: <Palette />,
  upload: <Upload />,
  importMd: <FileUp />,
  duplicate: <Copy />,
  move: <FolderInput />,
  exportMd: <FileDown />,
  downloadFile: <Download />,
  trash: <Trash2 />,
};

export function DocsTree({
  spaces,
  docs,
  favoriteIds,
  canCreateSpace,
}: {
  spaces: NavSpace[];
  docs: TreeDoc[];
  favoriteIds: string[];
  canCreateSpace: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { run } = useAction();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [meta, setMeta] = useState<Record<string, DocMetaDetail>>({});
  const [renaming, setRenaming] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; pos: DropPos | "end" } | null>(null);
  const [spaceDialog, setSpaceDialog] = useState(false);
  const [importTarget, setImportTarget] = useState<{ spaceId: string; parentId: string | null } | null>(null);
  const [uploadTarget, setUploadTarget] = useState<(UploadTarget & { files?: File[] }) | null>(null);
  const [moveDoc, setMoveDoc] = useState<TreeDoc | null>(null);
  const [shareDoc, setShareDoc] = useState<ShareDocTarget | null>(null);
  // 从系统拖入文件时高亮的目标（页面行 id 或 space:<id>）
  const [fileDrop, setFileDrop] = useState<string | null>(null);

  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExpanded(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "{}"));
    } catch {}
  }, []);

  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<DocMetaDetail>).detail;
      setMeta((m) => ({ ...m, [d.id]: { ...m[d.id], ...d } }));
    };
    window.addEventListener(DOC_META_EVENT, on);
    return () => window.removeEventListener(DOC_META_EVENT, on);
  }, []);

  const byId = useMemo(() => new Map(docs.map((d) => [d.id, d])), [docs]);
  const childrenMap = useMemo(() => {
    const m = new Map<string, TreeDoc[]>();
    for (const d of docs) {
      const key = d.parentId ?? `space:${d.spaceId}`;
      if (!m.has(key)) m.set(key, []);
      m.get(key)!.push(d);
    }
    return m;
  }, [docs]);
  const spaceById = useMemo(() => new Map(spaces.map((s) => [s.id, s])), [spaces]);

  const currentId = pathname.startsWith("/docs/") ? pathname.split("/")[2] : null;
  const currentAncestors = useMemo(() => {
    const s = new Set<string>();
    let cur = currentId ? byId.get(currentId)?.parentId : null;
    while (cur && !s.has(cur)) {
      s.add(cur);
      cur = byId.get(cur)?.parentId ?? null;
    }
    return s;
  }, [currentId, byId]);

  const isOpen = (key: string, fallback = false) => expanded[key] ?? fallback;
  const setOpen = (key: string, v: boolean) =>
    setExpanded((prev) => {
      const next = { ...prev, [key]: v };
      localStorage.setItem(EXPANDED_KEY, JSON.stringify(next));
      return next;
    });

  const isAncestorOf = (ancestorId: string, nodeId: string) => {
    let cur: string | null = nodeId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      if (cur === ancestorId) return true;
      seen.add(cur);
      cur = byId.get(cur)?.parentId ?? null;
    }
    return false;
  };

  const titleOf = (d: TreeDoc) => (meta[d.id]?.title ?? d.title) || "无标题";
  const iconOf = (d: TreeDoc) =>
    (meta[d.id] && "icon" in meta[d.id] ? meta[d.id].icon : d.icon) || (d.kind === "database" ? "🗃️" : "📄");

  /** 上传目标：拖到页面上传为其子文档；拖到多维表格 / 白板 / 文件上传到同一级 */
  const uploadTargetOf = (d: TreeDoc): UploadTarget => {
    const parentId = d.kind === "page" ? d.id : d.parentId;
    const parent = parentId ? byId.get(parentId) : null;
    const space = spaceById.get(d.spaceId);
    return { spaceId: d.spaceId, parentId, label: [space ? `${space.icon} ${space.name}` : "", parent ? titleOf(parent) : ""].filter(Boolean).join(" / ") };
  };

  const newPage = (spaceId: string, parentId?: string) =>
    run(() => createDocument({ spaceId, parentId }), {
      onSuccess: (d) => {
        if (parentId) setOpen(parentId, true);
        router.push(`/docs/${d.id}`);
      },
    });

  const newDatabase = (spaceId: string, parentId?: string) =>
    run(() => createDatabase({ spaceId, parentId }), {
      onSuccess: (d) => {
        if (parentId) setOpen(parentId, true);
        router.push(`/docs/${d.id}`);
      },
    });

  const newWhiteboard = (spaceId: string, parentId?: string) =>
    run(() => createWhiteboard({ spaceId, parentId }), {
      onSuccess: (board) => {
        if (parentId) setOpen(parentId, true);
        router.push(`/docs/${board.id}`);
      },
    });

  const onRowDragOver = (e: DragEvent<HTMLDivElement>, d: TreeDoc) => {
    if (!dragId && hasDraggedFiles(e)) {
      if (!spaceById.get(d.spaceId)?.canEdit) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      const key = d.kind === "page" ? d.id : (d.parentId ?? `space:${d.spaceId}`);
      if (fileDrop !== key) setFileDrop(key);
      return;
    }
    if (!dragId || dragId === d.id || isAncestorOf(dragId, d.id) || !spaceById.get(d.spaceId)?.canEdit) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const r = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - r.top;
    const pos: DropPos =
      d.kind === "database" || d.kind === "whiteboard" || d.kind === "file"
        ? y < r.height * 0.5
          ? "before"
          : "after"
        : y < r.height * 0.28
          ? "before"
          : y > r.height * 0.72
            ? "after"
            : "inside";
    if (drop?.id !== d.id || drop.pos !== pos) setDrop({ id: d.id, pos });
  };

  const finishDrag = () => {
    setDragId(null);
    setDrop(null);
  };

  const onRowDrop = (e: DragEvent<HTMLDivElement>, d: TreeDoc) => {
    e.preventDefault();
    if (!dragId && hasDraggedFiles(e)) {
      setFileDrop(null);
      const files = Array.from(e.dataTransfer.files);
      if (files.length && spaceById.get(d.spaceId)?.canEdit) setUploadTarget({ ...uploadTargetOf(d), files });
      return;
    }
    const id = dragId;
    const pos = drop?.id === d.id ? drop.pos : null;
    finishDrag();
    if (!id || !pos || pos === "end") return;
    run(() => moveDocument({ id, targetId: d.id, spaceId: d.spaceId, position: pos }), {
      onSuccess: () => {
        if (pos === "inside") setOpen(d.id, true);
      },
    });
  };

  const getDocMenuItems = (d: TreeDoc, canEdit: boolean): ActionMenuItem[] => {
    const space = spaceById.get(d.spaceId);
    const favorite = favoriteIds.includes(d.id);
    return buildDocNodeMenuItems(
      d,
      { canEdit, favorite, mode: "tree" },
      {
        onOpenNewTab: () => window.open(`/docs/${d.id}`, "_blank", "noopener,noreferrer"),
        onRename: () => setTimeout(() => setRenaming(d.id), 0),
        onFavorite: () =>
          run(() => toggleFavorite(d.id), {
            onSuccess: (r) => toast.success(r.favorite ? "已添加到收藏" : "已取消收藏"),
          }),
        onCopyLink: () => {
          void copyWithToast(`${location.origin}/docs/${d.id}`, "链接已复制");
        },
        onShare: () =>
          setShareDoc({
            id: d.id,
            title: titleOf(d),
            subtitle: space ? `${space.icon} ${space.name}` : undefined,
          }),
        onNewPage: () => void newPage(d.spaceId, d.id),
        onNewDatabase: () => void newDatabase(d.spaceId, d.id),
        onNewWhiteboard: () => void newWhiteboard(d.spaceId, d.id),
        onUpload: () => setUploadTarget(uploadTargetOf(d)),
        onImport: () => setImportTarget({ spaceId: d.spaceId, parentId: d.id }),
        onDuplicate: () =>
          run(() => duplicateDocument(d.id), {
            success: "已创建副本",
            onSuccess: (r) => router.push(`/docs/${r.id}`),
          }),
        onMove: () => setMoveDoc(d),
        onExportMarkdown: () => window.open(`/api/docs/${d.id}/export`, "_blank", "noopener"),
        onDownloadFile: () => window.open(`/api/docs/${d.id}/file?download=1`, "_blank", "noopener"),
        onTrash: () =>
          run(() => trashDocument(d.id), {
            success: "已移到回收站",
            onSuccess: () => {
              if (currentId === d.id || (currentId && isAncestorOf(d.id, currentId))) router.push("/docs");
            },
          }),
      },
      DOC_MENU_ICONS,
    );
  };

  const getSpaceMenuItems = (s: NavSpace): ActionMenuItem[] =>
    buildSpaceContextMenuItems(
      s,
      {
        onNewPage: () => void newPage(s.id),
        onNewDatabase: () => void newDatabase(s.id),
        onNewWhiteboard: () => void newWhiteboard(s.id),
        onUpload: () => setUploadTarget({ spaceId: s.id, parentId: null, label: `${s.icon} ${s.name}` }),
        onImport: () => setImportTarget({ spaceId: s.id, parentId: null }),
        onExportSpace: () => window.open(`/api/docs/spaces/${s.id}/export`, "_blank", "noopener"),
        onCopyLink: () => {
          void copyWithToast(`${location.origin}/docs?space=${s.id}`, "空间链接已复制");
        },
      },
      SPACE_MENU_ICONS,
    );

  const renderDoc = (d: TreeDoc, depth: number, prefix: string, dnd: boolean): ReactNode => {
    const key = prefix + d.id;
    const isLeaf = d.kind === "database" || d.kind === "whiteboard" || d.kind === "file";
    const kids = isLeaf ? [] : (childrenMap.get(d.id) ?? []);
    const open = !isLeaf && isOpen(key, !prefix && currentAncestors.has(d.id));
    const active = currentId === d.id;
    const space = spaceById.get(d.spaceId);
    const canEdit = !!space?.canEdit;
    const dropHere = dnd && drop?.id === d.id ? drop.pos : null;
    const buildItems = () => getDocMenuItems(d, canEdit);
    return (
      <div key={key}>
        <ContextMenuArea
          asChild
          getItems={buildItems}
          options={{ disabled: renaming === d.id, preventCloseAutoFocus: true, contentClassName: "w-52" }}
        >
          <div
            draggable={dnd && canEdit && renaming !== d.id}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", d.id);
              setDragId(d.id);
            }}
            onDragEnd={finishDrag}
            onDragOver={dnd ? (e) => onRowDragOver(e, d) : undefined}
            onDragLeave={dnd ? () => (drop?.id === d.id && setDrop(null), fileDrop === d.id && setFileDrop(null)) : undefined}
            onDrop={dnd ? (e) => onRowDrop(e, d) : undefined}
            data-doc-id={d.id}
            className={cn(
              "group/row relative flex h-[30px] items-center gap-1 rounded-md pr-1 text-sm text-ink-2 transition-colors hover:bg-active/70",
              active && "bg-active/80 font-medium text-ink",
              (dropHere === "inside" || (dnd && fileDrop === d.id)) && "bg-accent-soft ring-1 ring-accent/60",
              dragId === d.id && "opacity-40",
            )}
            style={{ paddingLeft: 4 + depth * 14 }}
          >
            {dropHere === "before" && <span className="pointer-events-none absolute inset-x-1 -top-px h-0.5 rounded bg-accent" />}
            {dropHere === "after" && <span className="pointer-events-none absolute inset-x-1 -bottom-px h-0.5 rounded bg-accent" />}
            {isLeaf ? (
              <span className="flex size-5 shrink-0 items-center justify-center text-ink-3">
                {d.kind === "whiteboard" ? <Palette className="size-3" /> : d.kind === "file" ? <FileText className="size-3" /> : <Table2 className="size-3" />}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setOpen(key, !open)}
                className="flex size-5 shrink-0 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
                aria-label={open ? "收起" : "展开"}
              >
                <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
              </button>
            )}
            {renaming === d.id ? (
              <RenameInput
                initial={titleOf(d) === "无标题" ? "" : titleOf(d)}
                onDone={(title) => {
                  setRenaming(null);
                  if (title === null || title === d.title) return;
                  setMeta((m) => ({ ...m, [d.id]: { ...m[d.id], id: d.id, title } }));
                  run(() => updateDocument({ id: d.id, title }), { success: "已重命名" });
                }}
              />
            ) : (
              <Link href={`/docs/${d.id}`} className="flex min-w-0 flex-1 items-center gap-1.5" draggable={false}>
                <span className="shrink-0 text-[15px] leading-none">{iconOf(d)}</span>
                <span className={cn("truncate", !(meta[d.id]?.title ?? d.title) && "text-ink-3")}>{titleOf(d)}</span>
                {d.kind === "file" && d.badge && <FormatBadge family={null} label={d.badge} className="h-4 bg-hover px-1 text-[9px] text-ink-3" />}
              </Link>
            )}
            {renaming !== d.id && (
              <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/row:opacity-100 has-[[data-state=open]]:opacity-100 max-md:opacity-100">
                <RowMenu title={titleOf(d)} getItems={buildItems} />
                {canEdit && !isLeaf && (
                  <button
                    type="button"
                    title="新建子页面"
                    onClick={() => newPage(d.spaceId, d.id)}
                    className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink max-md:hidden"
                  >
                    <Plus className="size-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>
        </ContextMenuArea>
        {open && (
          <div>
            {kids.length ? (
              kids.map((c) => renderDoc(c, depth + 1, prefix, dnd))
            ) : (
              <div className="flex h-7 items-center text-xs text-ink-3" style={{ paddingLeft: 30 + (depth + 1) * 14 }}>
                没有页面
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const favorites = favoriteIds.map((id) => byId.get(id)).filter((d): d is TreeDoc => !!d);

  return (
    <div className="space-y-3">
      {favorites.length > 0 && (
        <Section label="收藏" open={isOpen("section:fav", true)} onToggle={(v) => setOpen("section:fav", v)}>
          {favorites.map((d) => renderDoc(d, 0, "fav:", false))}
        </Section>
      )}

      <Section
        label="文档"
        href="/docs"
        open={isOpen("section:spaces", true)}
        onToggle={(v) => setOpen("section:spaces", v)}
        action={
          <div className="flex items-center gap-0.5">
            <Link
              href="/docs/graph"
              title="文档关系图"
              className={cn(
                "flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink",
                pathname === "/docs/graph" && "bg-active text-ink",
              )}
            >
              <GitFork className="size-3.5" />
            </Link>
            {canCreateSpace && (
              <button
                type="button"
                title="新建空间"
                onClick={() => setSpaceDialog(true)}
                className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
              >
                <Plus className="size-3.5" />
              </button>
            )}
          </div>
        }
      >
        {spaces.map((s) => {
          const roots = childrenMap.get(`space:${s.id}`) ?? [];
          const open = isOpen(`space:${s.id}`, true);
          const dropEnd = drop?.id === `space:${s.id}`;
          return (
            <div key={s.id}>
              <ContextMenuArea
                asChild
                getItems={() => getSpaceMenuItems(s)}
                options={{ contentClassName: "w-52" }}
              >
                <div
                  data-space-id={s.id}
                  onDragOver={(e) => {
                    if (!dragId && hasDraggedFiles(e) && s.canEdit) {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "copy";
                      if (fileDrop !== `space:${s.id}`) setFileDrop(`space:${s.id}`);
                      return;
                    }
                    if (!dragId || !s.canEdit) return;
                    e.preventDefault();
                    if (!dropEnd) setDrop({ id: `space:${s.id}`, pos: "end" });
                  }}
                  onDragLeave={() => (dropEnd && setDrop(null), fileDrop === `space:${s.id}` && setFileDrop(null))}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (!dragId && hasDraggedFiles(e)) {
                      setFileDrop(null);
                      const files = Array.from(e.dataTransfer.files);
                      if (files.length && s.canEdit) setUploadTarget({ spaceId: s.id, parentId: null, label: `${s.icon} ${s.name}`, files });
                      return;
                    }
                    const id = dragId;
                    finishDrag();
                    if (id) run(() => moveDocument({ id, spaceId: s.id, position: "end" }), { success: `已移动到「${s.name}」` });
                  }}
                  className={cn(
                    "group/row flex h-[30px] items-center gap-1 rounded-md pl-1 pr-1 text-sm text-ink-2 hover:bg-active/70",
                    (dropEnd || fileDrop === `space:${s.id}`) && "bg-accent-soft ring-1 ring-accent/60",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setOpen(`space:${s.id}`, !open)}
                    className="flex size-5 shrink-0 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
                    aria-label={open ? "收起" : "展开"}
                  >
                    <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
                  </button>
                  <Link href={`/docs?space=${s.id}`} className="flex min-w-0 flex-1 items-center gap-1.5 font-medium">
                    <span className="shrink-0 text-[15px] leading-none">{s.icon}</span>
                    <span className="truncate">{s.name}</span>
                    {s.visibility === "PRIVATE" && <Lock className="size-3 shrink-0 text-ink-3" />}
                  </Link>
                  <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/row:opacity-100 max-md:hidden">
                    <Link
                      href={`/docs?space=${s.id}&settings=1`}
                      title="空间设置与成员"
                      className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
                    >
                      <Settings2 className="size-3.5" />
                    </Link>
                    {s.canEdit && (
                      <button
                        type="button"
                        title="上传 / 导入文档…"
                        onClick={() => setUploadTarget({ spaceId: s.id, parentId: null, label: `${s.icon} ${s.name}` })}
                        className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
                        data-upload-space={s.id}
                      >
                        <Upload className="size-3.5" />
                      </button>
                    )}
                    {s.canEdit && (
                      <button
                        type="button"
                        title="导入 Markdown…"
                        onClick={() => setImportTarget({ spaceId: s.id, parentId: null })}
                        className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
                      >
                        <FileUp className="size-3.5" />
                      </button>
                    )}
                    {s.canEdit && (
                      <button
                        type="button"
                        title="在此空间新建多维表格"
                        onClick={() => newDatabase(s.id)}
                        className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
                      >
                        <Table2 className="size-3.5" />
                      </button>
                    )}
                    {s.canEdit && (
                      <button
                        type="button"
                        title="在此空间新建白板"
                        onClick={() => newWhiteboard(s.id)}
                        className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
                      >
                        <Palette className="size-3.5" />
                      </button>
                    )}
                    {s.canEdit && (
                      <button
                        type="button"
                        title="在此空间新建页面"
                        onClick={() => newPage(s.id)}
                        className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
                      >
                        <Plus className="size-3.5" />
                      </button>
                    )}
                  </div>
                  {/* 手机上没有悬停：单独常显上传和更多操作入口 */}
                  <div className="flex shrink-0 items-center md:hidden">
                    {s.canEdit && (
                      <button
                        type="button"
                        title="上传 / 导入文档…"
                        aria-label="上传 / 导入文档"
                        onClick={() => setUploadTarget({ spaceId: s.id, parentId: null, label: `${s.icon} ${s.name}` })}
                        className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-3 active:bg-active"
                        data-upload-space-mobile={s.id}
                      >
                        <Upload className="size-4" />
                      </button>
                    )}
                    <RowMenu title={s.name} getItems={() => getSpaceMenuItems(s)} mobileOnly />
                  </div>
                </div>
              </ContextMenuArea>
              {open && (
                <div>
                  {roots.map((d) => renderDoc(d, 1, "", true))}
                  {roots.length === 0 &&
                    (s.canEdit ? (
                      <button
                        type="button"
                        onClick={() => newPage(s.id)}
                        className="flex h-7 w-full items-center gap-1.5 rounded-md pl-[34px] text-xs text-ink-3 hover:bg-active/70 hover:text-ink-2"
                      >
                        <FilePlus2 className="size-3.5" />
                        新建页面
                      </button>
                    ) : (
                      <div className="flex h-7 items-center pl-[34px] text-xs text-ink-3">没有页面</div>
                    ))}
                </div>
              )}
            </div>
          );
        })}
        {spaces.length === 0 && <div className="px-2 py-1 text-xs text-ink-3">暂无可访问的空间</div>}
      </Section>
      <SpaceFormDialog open={spaceDialog} onOpenChange={setSpaceDialog} />
      {importTarget && (
        <ImportDialog spaceId={importTarget.spaceId} parentId={importTarget.parentId} open onOpenChange={(v) => !v && setImportTarget(null)} />
      )}
      {uploadTarget && (
        <UploadDialog target={uploadTarget} initialFiles={uploadTarget.files} open onOpenChange={(v) => !v && setUploadTarget(null)} />
      )}
      <MoveDocDialog
        open={!!moveDoc}
        onOpenChange={(v) => !v && setMoveDoc(null)}
        doc={moveDoc}
        spaces={spaces}
        docs={docs}
        onMoved={(spaceId, parentId) => {
          setOpen(`space:${spaceId}`, true);
          if (parentId) setOpen(parentId, true);
        }}
      />
      <ShareDocDialog target={shareDoc} onClose={() => setShareDoc(null)} />
    </div>
  );
}

function Section({
  label,
  href,
  open,
  onToggle,
  action,
  children,
}: {
  label: string;
  href?: string;
  open: boolean;
  onToggle: (v: boolean) => void;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="group/sec flex h-6 items-center justify-between rounded-md px-2 hover:bg-active/50">
        <button type="button" onClick={() => onToggle(!open)} className="flex items-center gap-1 text-xs font-medium text-ink-3 hover:text-ink-2">
          {label}
          <ChevronRight className={cn("size-3 opacity-0 transition group-hover/sec:opacity-100", open && "rotate-90")} />
        </button>
        <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/sec:opacity-100">
          {href && (
            <Link href={href} className="rounded px-1 text-[11px] text-ink-3 hover:bg-active hover:text-ink">
              全部
            </Link>
          )}
          {action}
        </div>
      </div>
      {open && <div className="space-y-px">{children}</div>}
    </div>
  );
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial);
  const done = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);
  const finish = (val: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(val);
  };
  return (
    <input
      ref={inputRef}
      autoFocus
      data-doc-rename-input=""
      value={v}
      onChange={(e) => setV(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => finish(v.trim())}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(v.trim());
        if (e.key === "Escape") finish(null);
      }}
      placeholder="无标题"
      className="h-6 min-w-0 flex-1 rounded border border-accent bg-white px-1.5 text-sm text-ink outline-none ring-2 ring-accent/15"
    />
  );
}

function RowMenu({
  title,
  getItems,
  mobileOnly = false,
}: {
  title: string;
  getItems: () => ActionMenuItem[];
  mobileOnly?: boolean;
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
          data-tree-more-btn=""
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setSheetOpen(true);
          }}
          className="flex size-7 items-center justify-center rounded-md text-ink-3 active:bg-active"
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

  if (mobileOnly) return null;

  return (
    <ActionDropdownMenu
      items={getItems}
      contentClassName="w-52"
      preventCloseAutoFocus
      trigger={
        <button
          type="button"
          title="更多"
          aria-label={`更多操作：${title}`}
          data-tree-more-btn=""
          className="flex size-5 items-center justify-center rounded text-ink-3 hover:bg-active hover:text-ink"
        >
          <MoreHorizontal className="size-3.5" />
        </button>
      }
    />
  );
}
