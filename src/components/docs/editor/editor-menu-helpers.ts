import type { ReactNode } from "react";
import type { Editor } from "@tiptap/react";
import type { ActionMenuItem } from "@/components/ui/action-menu";

export type ElementLike = {
  closest(selector: string): ElementLike | null;
};

export type EditorContextTargetKind =
  | "table-cell"
  | "file-attachment"
  | "database-view"
  | "whiteboard-view"
  | null;

/**
 * 协同编辑器定向右键命中判定（铁律：普通文本段落或存在任意非折叠选区时必须返回 null，100% 放行原生右键菜单）
 */
export function classifyEditorContextTarget(params: {
  editable: boolean;
  shiftKey?: boolean;
  hasTextSelection: boolean;
  target: ElementLike | null;
}): EditorContextTargetKind {
  if (!params.editable) return null;
  if (params.shiftKey) return null;
  if (params.hasTextSelection) return null;
  const { target } = params;
  if (!target || typeof target.closest !== "function") return null;

  // 先判定原子嵌入块，避免内嵌多维表格里的 td/th 被误判为编辑器自身表格单元格
  if (target.closest('[data-file-attachment], [data-type="file-attachment"]')) {
    return "file-attachment";
  }
  if (target.closest('[data-type="database-view"]')) {
    return "database-view";
  }
  if (target.closest('[data-type="whiteboard-view"]')) {
    return "whiteboard-view";
  }

  // 再判定编辑器原生表格单元格（需排除非可编辑岛内的 td/th）
  const cell = target.closest("td, th");
  if (cell && !target.closest('[contenteditable="false"]')) {
    return "table-cell";
  }

  return null;
}

export type EditorTableCommandKey =
  | "addRowBefore"
  | "addRowAfter"
  | "addColumnBefore"
  | "addColumnAfter"
  | "mergeOrSplit"
  | "toggleHeaderRow"
  | "deleteRow"
  | "deleteColumn"
  | "deleteTable";

export interface EditorTableCommandSpec {
  key: EditorTableCommandKey;
  toolbarLabel: string;
  menuLabel: string;
  title: string;
  group: "insert" | "structure" | "delete";
  danger?: boolean;
}

export const EDITOR_TABLE_COMMANDS: readonly EditorTableCommandSpec[] = [
  { key: "addRowBefore", toolbarLabel: "上方插行", menuLabel: "上方插入行", title: "在上方插入行", group: "insert" },
  { key: "addRowAfter", toolbarLabel: "下方插行", menuLabel: "下方插入行", title: "在下方插入行", group: "insert" },
  { key: "addColumnBefore", toolbarLabel: "左侧插列", menuLabel: "左侧插入列", title: "在左侧插入列", group: "insert" },
  { key: "addColumnAfter", toolbarLabel: "右侧插列", menuLabel: "右侧插入列", title: "在右侧插入列", group: "insert" },
  { key: "mergeOrSplit", toolbarLabel: "合并/拆分", menuLabel: "合并/拆分单元格", title: "合并或拆分单元格", group: "structure" },
  { key: "toggleHeaderRow", toolbarLabel: "表头", menuLabel: "切换表头行", title: "切换表头行", group: "structure" },
  { key: "deleteRow", toolbarLabel: "删除行", menuLabel: "删除当前行", title: "删除当前行", group: "delete" },
  { key: "deleteColumn", toolbarLabel: "删除列", menuLabel: "删除当前列", title: "删除当前列", group: "delete" },
  { key: "deleteTable", toolbarLabel: "删除表格", menuLabel: "删除整个表格", title: "删除表格", group: "delete", danger: true },
];

export function runEditorTableCommand(editor: Editor, cmd: EditorTableCommandKey): boolean {
  const chain = editor.chain().focus();
  switch (cmd) {
    case "addRowBefore":
      return chain.addRowBefore().run();
    case "addRowAfter":
      return chain.addRowAfter().run();
    case "addColumnBefore":
      return chain.addColumnBefore().run();
    case "addColumnAfter":
      return chain.addColumnAfter().run();
    case "mergeOrSplit":
      return chain.mergeOrSplit().run();
    case "toggleHeaderRow":
      return chain.toggleHeaderRow().run();
    case "deleteRow":
      return chain.deleteRow().run();
    case "deleteColumn":
      return chain.deleteColumn().run();
    case "deleteTable":
      return chain.deleteTable().run();
  }
}

export function buildEditorTableMenuItems(
  onCommand: (cmd: EditorTableCommandKey) => void,
  icons: Partial<Record<EditorTableCommandKey, ReactNode>> = {},
): ActionMenuItem[] {
  const items: ActionMenuItem[] = [];
  let prevGroup: EditorTableCommandSpec["group"] | null = null;
  for (const spec of EDITOR_TABLE_COMMANDS) {
    if (prevGroup && prevGroup !== spec.group) {
      items.push({ kind: "separator", key: `sep-${spec.group}` });
    }
    prevGroup = spec.group;
    items.push({
      key: spec.key,
      label: spec.menuLabel,
      icon: icons[spec.key],
      danger: spec.danger,
      onSelect: () => onCommand(spec.key),
    });
  }
  return items;
}

export function buildEditorEmbedMenuItems(
  params: {
    kind: "file-attachment" | "database-view" | "whiteboard-view";
    editable: boolean;
  },
  handlers: {
    onOpenPrimary: () => void;
    onCopyLink: () => void;
    onDelete?: () => void;
  },
  icons: {
    primary?: ReactNode;
    copyLink?: ReactNode;
    delete?: ReactNode;
  } = {},
): ActionMenuItem[] {
  const primaryLabel =
    params.kind === "file-attachment"
      ? "下载附件"
      : params.kind === "database-view"
        ? "打开原多维表格"
        : "打开原白板";

  return [
    {
      key: "open-primary",
      label: primaryLabel,
      icon: icons.primary,
      onSelect: handlers.onOpenPrimary,
    },
    {
      key: "copy-link",
      label: "复制链接",
      icon: icons.copyLink,
      onSelect: handlers.onCopyLink,
    },
    { kind: "separator", key: "sep-delete" },
    {
      key: "delete-embed",
      label: "删除此嵌入块",
      icon: icons.delete,
      danger: true,
      hidden: !(params.editable && handlers.onDelete),
      onSelect: handlers.onDelete,
    },
  ];
}
