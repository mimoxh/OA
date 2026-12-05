import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";

export type SpaceMenuTarget = {
  id: string;
  name: string;
  icon: string;
  canEdit: boolean;
};

export type SpaceMenuHandlers = {
  onNewPage?: () => void;
  onNewDatabase?: () => void;
  onNewWhiteboard?: () => void;
  onUpload?: () => void;
  onImport?: () => void;
  onExportSpace: () => void;
  onCopyLink: () => void;
};

export type SpaceMenuIcons = {
  newPage?: ReactNode;
  newDatabase?: ReactNode;
  newWhiteboard?: ReactNode;
  upload?: ReactNode;
  importMd?: ReactNode;
  graph?: ReactNode;
  exportSpace?: ReactNode;
  copyLink?: ReactNode;
  settings?: ReactNode;
};

export function buildSpaceContextMenuItems(
  space: SpaceMenuTarget,
  handlers: SpaceMenuHandlers,
  icons: SpaceMenuIcons = {},
): ActionMenuItem[] {
  const canEdit = space.canEdit;
  const items: ActionMenuItem[] = [];

  if (canEdit) {
    if (handlers.onNewPage) {
      items.push({ key: "new-page", label: "新建页面", icon: icons.newPage, onSelect: handlers.onNewPage });
    }
    if (handlers.onNewDatabase) {
      items.push({ key: "new-database", label: "新建多维表格", icon: icons.newDatabase, onSelect: handlers.onNewDatabase });
    }
    if (handlers.onNewWhiteboard) {
      items.push({ key: "new-whiteboard", label: "新建白板", icon: icons.newWhiteboard, onSelect: handlers.onNewWhiteboard });
    }
    if (handlers.onUpload || handlers.onImport) {
      items.push({ kind: "separator", key: "sep-create" });
    }
    if (handlers.onUpload) {
      items.push({ key: "upload", label: "上传文件…", icon: icons.upload, onSelect: handlers.onUpload });
    }
    if (handlers.onImport) {
      items.push({ key: "import", label: "导入 Markdown…", icon: icons.importMd, onSelect: handlers.onImport });
    }
    items.push({ kind: "separator", key: "sep-common" });
  }

  items.push(
    {
      key: "graph",
      label: "查看空间关系图",
      icon: icons.graph,
      href: `/docs/graph?space=${encodeURIComponent(space.id)}`,
    },
    {
      key: "export-space",
      label: "导出空间",
      icon: icons.exportSpace,
      onSelect: handlers.onExportSpace,
    },
    {
      key: "copy-link",
      label: "复制空间链接",
      icon: icons.copyLink,
      onSelect: handlers.onCopyLink,
    },
    { kind: "separator", key: "sep-settings" },
    {
      key: "settings",
      label: "空间设置与成员",
      icon: icons.settings,
      href: `/docs?space=${encodeURIComponent(space.id)}&settings=1`,
    },
  );

  return items;
}

export type DocMenuTarget = {
  id: string;
  kind: string;
};

export type DocMenuOptions = {
  canEdit: boolean;
  favorite: boolean;
  mode: "tree" | "card";
};

export type DocMenuHandlers = {
  onOpenNewTab: () => void;
  onRename?: () => void;
  onFavorite: () => void;
  onCopyLink: () => void;
  onShare?: () => void;
  onNewPage?: () => void;
  onNewDatabase?: () => void;
  onNewWhiteboard?: () => void;
  onUpload?: () => void;
  onImport?: () => void;
  onDuplicate?: () => void;
  onMove?: () => void;
  onExportMarkdown?: () => void;
  onDownloadFile?: () => void;
  onTrash?: () => void;
};

export type DocMenuIcons = {
  openTab?: ReactNode;
  rename?: ReactNode;
  favorite?: ReactNode;
  unfavorite?: ReactNode;
  copyLink?: ReactNode;
  share?: ReactNode;
  newPage?: ReactNode;
  newDatabase?: ReactNode;
  newWhiteboard?: ReactNode;
  upload?: ReactNode;
  importMd?: ReactNode;
  duplicate?: ReactNode;
  move?: ReactNode;
  exportMd?: ReactNode;
  downloadFile?: ReactNode;
  trash?: ReactNode;
};

export function buildDocNodeMenuItems(
  doc: DocMenuTarget,
  options: DocMenuOptions,
  handlers: DocMenuHandlers,
  icons: DocMenuIcons = {},
): ActionMenuItem[] {
  const { canEdit, favorite, mode } = options;
  const isPage = doc.kind === "page";
  const isFile = doc.kind === "file";
  const canCreateUnder = canEdit && isPage;

  const items: ActionMenuItem[] = [
    {
      key: "open-tab",
      label: "在新标签页打开",
      icon: icons.openTab,
      onSelect: handlers.onOpenNewTab,
    },
    {
      key: "rename",
      label: "重命名",
      icon: icons.rename,
      hidden: !(mode === "tree" && canEdit && handlers.onRename),
      onSelect: handlers.onRename,
    },
    {
      key: "favorite",
      label: favorite ? "取消收藏" : "添加到收藏",
      icon: favorite ? icons.unfavorite : icons.favorite,
      onSelect: handlers.onFavorite,
    },
    {
      key: "copy-link",
      label: "复制链接",
      icon: icons.copyLink,
      onSelect: handlers.onCopyLink,
    },
    {
      key: "share",
      label: "分享到会话",
      icon: icons.share,
      hidden: !handlers.onShare,
      onSelect: handlers.onShare,
    },
    { kind: "separator", key: "sep-children" },
    {
      key: "new-page",
      label: "新建子页面",
      icon: icons.newPage,
      hidden: !(mode === "tree" && canCreateUnder && handlers.onNewPage),
      onSelect: handlers.onNewPage,
    },
    {
      key: "new-database",
      label: "新建子多维表格",
      icon: icons.newDatabase,
      hidden: !(mode === "tree" && canCreateUnder && handlers.onNewDatabase),
      onSelect: handlers.onNewDatabase,
    },
    {
      key: "new-whiteboard",
      label: "新建子白板",
      icon: icons.newWhiteboard,
      hidden: !(mode === "tree" && canCreateUnder && handlers.onNewWhiteboard),
      onSelect: handlers.onNewWhiteboard,
    },
    {
      key: "upload",
      label: "上传文件到此页面下",
      icon: icons.upload,
      hidden: !(mode === "tree" && canCreateUnder && handlers.onUpload),
      onSelect: handlers.onUpload,
    },
    {
      key: "import",
      label: "导入到此页面下",
      icon: icons.importMd,
      hidden: !(mode === "tree" && canCreateUnder && handlers.onImport),
      onSelect: handlers.onImport,
    },
    {
      key: "duplicate",
      label: "创建副本",
      icon: icons.duplicate,
      hidden: !(canCreateUnder && handlers.onDuplicate),
      onSelect: handlers.onDuplicate,
    },
    {
      key: "move",
      label: "移动到…",
      icon: icons.move,
      hidden: !(canEdit && handlers.onMove),
      onSelect: handlers.onMove,
    },
    { kind: "separator", key: "sep-export" },
    {
      key: "export-md",
      label: "导出 Markdown",
      icon: icons.exportMd,
      hidden: !(isPage && handlers.onExportMarkdown),
      onSelect: handlers.onExportMarkdown,
    },
    {
      key: "download-file",
      label: "下载原文件",
      icon: icons.downloadFile,
      hidden: !(isFile && handlers.onDownloadFile),
      onSelect: handlers.onDownloadFile,
    },
    { kind: "separator", key: "sep-danger" },
    {
      key: "trash",
      label: "移到回收站",
      icon: icons.trash,
      danger: true,
      hidden: !(canEdit && handlers.onTrash),
      onSelect: handlers.onTrash,
    },
  ];

  return items;
}

export function buildTrashRowMenuItems(
  options: { canEdit: boolean; canPurge: boolean },
  handlers: { onRestore: () => void; onPurge: () => void },
  icons: { restore?: ReactNode; purge?: ReactNode } = {},
): ActionMenuItem[] {
  if (!options.canEdit) return [];
  return [
    {
      key: "restore",
      label: "恢复页面",
      icon: icons.restore,
      onSelect: handlers.onRestore,
    },
    { kind: "separator", key: "sep-purge" },
    {
      key: "purge",
      label: "彻底删除",
      icon: icons.purge,
      danger: true,
      hidden: !options.canPurge,
      onSelect: handlers.onPurge,
    },
  ];
}
