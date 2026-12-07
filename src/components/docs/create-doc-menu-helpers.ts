import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";

export const CREATE_MENU_HOVER_OPEN_MS = 100;
export const CREATE_MENU_HOVER_CLOSE_MS = 180;

export type CreateMenuOpenMode = "closed" | "hover" | "pinned";

export type CreateMenuEvent =
  | "hover_open_timer"
  | "hover_close_timer"
  | "trigger_click"
  | "trigger_keydown_open"
  | "dismiss"
  | "select_item";

/**
 * 统一新建按钮的悬停预览 + 左键固定展开状态机：
 * - 鼠标悬停防抖到期后进入 hover 态（不覆盖已 pinned 态）；
 * - 悬停离开缓冲到期仅关闭 hover 态，绝不关闭 pinned 态；
 * - 左键点击触发按钮：closed / hover 均进入 pinned 态（悬停中点击保持展开不闪关）；
 *   已处于 pinned 态时再次点击则收起；
 * - 键盘打开（Enter / Space / ArrowDown）进入 pinned 态；
 * - 点击外部 / Esc（dismiss）或点选菜单项（select_item）均立即收起。
 */
export function reduceCreateMenuState(mode: CreateMenuOpenMode, event: CreateMenuEvent): CreateMenuOpenMode {
  switch (event) {
    case "hover_open_timer":
      return mode === "pinned" ? "pinned" : "hover";
    case "hover_close_timer":
      return mode === "hover" ? "closed" : mode;
    case "trigger_click":
      return mode === "pinned" ? "closed" : "pinned";
    case "trigger_keydown_open":
      return "pinned";
    case "dismiss":
    case "select_item":
      return "closed";
  }
}

/** 仅鼠标指针触发悬停预览，触屏 / 手写笔交由点击打开 */
export function isMousePointer(pointerType?: string | null): boolean {
  return pointerType === "mouse";
}

export type CreateDocKind = "page" | "database" | "whiteboard";

export type CreateDocActionKey = "new-page" | "new-database" | "new-whiteboard" | "upload" | "import";

export type CreateDocTarget = {
  spaceId: string;
  parentId?: string | null;
};

export type CreateDocTargetPayload = {
  spaceId: string;
  parentId: string | null;
};

export function normalizeCreateTarget(target: CreateDocTarget): CreateDocTargetPayload {
  return {
    spaceId: target.spaceId,
    parentId: target.parentId ?? null,
  };
}

export type CreateDocMenuHandlers = {
  onNewPage: (target: CreateDocTargetPayload) => void;
  onNewDatabase: (target: CreateDocTargetPayload) => void;
  onNewWhiteboard: (target: CreateDocTargetPayload) => void;
  onUpload: (target: CreateDocTargetPayload) => void;
  onImport: (target: CreateDocTargetPayload) => void;
};

export type CreateDocMenuIcons = {
  newPage?: ReactNode;
  newDatabase?: ReactNode;
  newWhiteboard?: ReactNode;
  upload?: ReactNode;
  importMd?: ReactNode;
};

export type CreateDocItemMeta = {
  key: CreateDocActionKey;
  group: "create" | "import";
  description: string;
  sheetLabel: string;
};

export const CREATE_DOC_ITEM_META: Record<CreateDocActionKey, CreateDocItemMeta> = {
  "new-page": {
    key: "new-page",
    group: "create",
    description: "协同文档",
    sheetLabel: "新建页面",
  },
  "new-database": {
    key: "new-database",
    group: "create",
    description: "表格、看板与日历",
    sheetLabel: "多维表格",
  },
  "new-whiteboard": {
    key: "new-whiteboard",
    group: "create",
    description: "自由画布与流程图",
    sheetLabel: "新建白板",
  },
  upload: {
    key: "upload",
    group: "import",
    description: "PDF、Word、Excel 等",
    sheetLabel: "上传文件",
  },
  import: {
    key: "import",
    group: "import",
    description: "Markdown 或导出 ZIP",
    sheetLabel: "导入文档",
  },
};

/**
 * 构建统一新建菜单项（2A：上半区新建页面/多维表格/白板，分隔线后下半区上传与导入）。
 * - canEdit === false 时返回空数组，严格隐藏只读空间的新建与导入入口；
 * - 所有回调统一透传归一化后的 { spaceId, parentId }。
 */
export function buildCreateDocMenuItems(
  options: CreateDocTarget & { canEdit?: boolean; busy?: boolean },
  handlers: CreateDocMenuHandlers,
  icons: CreateDocMenuIcons = {},
): ActionMenuItem[] {
  if (options.canEdit === false) return [];
  const target = normalizeCreateTarget(options);
  const disabled = Boolean(options.busy);

  return [
    {
      key: "new-page",
      label: "新建页面",
      icon: icons.newPage,
      disabled,
      onSelect: () => handlers.onNewPage(target),
    },
    {
      key: "new-database",
      label: "新建多维表格",
      icon: icons.newDatabase,
      disabled,
      onSelect: () => handlers.onNewDatabase(target),
    },
    {
      key: "new-whiteboard",
      label: "新建白板",
      icon: icons.newWhiteboard,
      disabled,
      onSelect: () => handlers.onNewWhiteboard(target),
    },
    { kind: "separator", key: "sep-import" },
    {
      key: "upload",
      label: "上传 / 导入文件…",
      icon: icons.upload,
      disabled,
      onSelect: () => handlers.onUpload(target),
    },
    {
      key: "import",
      label: "导入 Markdown / ZIP…",
      icon: icons.importMd,
      disabled,
      onSelect: () => handlers.onImport(target),
    },
  ];
}
