import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { isComputedProperty, isStoredPropertyType, type DatabaseRow, type DatabaseView, type PropertyDefinition } from "@/lib/docs/database/types";

export function cloneDatabaseView(view: DatabaseView, newId: string): DatabaseView {
  return {
    ...view,
    id: newId,
    name: `${view.name}（副本）`,
    filters: view.filters.map((entry) =>
      "any" in entry ? { any: entry.any.map((f) => ({ ...f })) } : { ...entry },
    ),
    sorts: view.sorts.map((s) => ({ ...s })),
    hiddenPropertyIds: [...view.hiddenPropertyIds],
    propertyOrder: [...view.propertyOrder],
    widths: { ...view.widths },
    ...(view.aggregates ? { aggregates: { ...view.aggregates } } : {}),
  };
}

export function buildViewTabMenuItems(
  options: { canWrite: boolean; totalViews: number },
  handlers: {
    onRename: () => void;
    onDuplicate: () => void;
    onDelete: () => void;
  },
  icons: { rename?: ReactNode; duplicate?: ReactNode; delete?: ReactNode } = {},
): ActionMenuItem[] {
  if (!options.canWrite) return [];
  return [
    { key: "rename-view", label: "重命名视图", icon: icons.rename, onSelect: handlers.onRename },
    { key: "duplicate-view", label: "复制视图", icon: icons.duplicate, onSelect: handlers.onDuplicate },
    { kind: "separator", key: "sep-del" },
    {
      key: "delete-view",
      label: "删除视图",
      icon: icons.delete,
      danger: true,
      hidden: options.totalViews <= 1,
      onSelect: handlers.onDelete,
    },
  ];
}

export function buildColumnMenuItems(
  col: PropertyDefinition,
  options: { canWrite: boolean },
  handlers: {
    onEdit?: () => void;
    onSortAsc?: () => void;
    onSortDesc?: () => void;
    onFilter?: () => void;
    onHide?: () => void;
    onDelete?: () => void;
    onCopyName: () => void;
  },
  icons: {
    edit?: ReactNode;
    sortAsc?: ReactNode;
    sortDesc?: ReactNode;
    filter?: ReactNode;
    copy?: ReactNode;
    hide?: ReactNode;
    delete?: ReactNode;
  } = {},
): ActionMenuItem[] {
  if (!options.canWrite) {
    return [
      {
        key: "copy-col-name",
        label: "复制列名",
        icon: icons.copy,
        onSelect: handlers.onCopyName,
      },
    ];
  }

  const isTitle = col.type === "title";
  return [
    { key: "edit-prop", label: "编辑字段", icon: icons.edit, onSelect: handlers.onEdit },
    { key: "sort-asc", label: "升序排列", icon: icons.sortAsc, onSelect: handlers.onSortAsc },
    { key: "sort-desc", label: "降序排列", icon: icons.sortDesc, onSelect: handlers.onSortDesc },
    { key: "filter-col", label: "按此列筛选", icon: icons.filter, onSelect: handlers.onFilter },
    { key: "copy-col-name", label: "复制列名", icon: icons.copy, onSelect: handlers.onCopyName },
    {
      key: "hide-col",
      label: "隐藏列",
      icon: icons.hide,
      hidden: isTitle,
      onSelect: handlers.onHide,
    },
    { kind: "separator", key: "sep-del" },
    {
      key: "delete-prop",
      label: "删除字段",
      icon: icons.delete,
      danger: true,
      hidden: isTitle,
      onSelect: handlers.onDelete,
    },
  ];
}

/** 是否允许从右键菜单直接「清空单元格值」（仅可写、非标题、非计算/系统只读/关联字段） */
export function canClearDatabaseCell(canWrite: boolean, col: PropertyDefinition): boolean {
  if (!canWrite) return false;
  if (col.type === "title") return false;
  if (isComputedProperty(col)) return false;
  return isStoredPropertyType(col.type);
}

/** 根据勾选态解析行级批量操作目标 */
export function resolveDatabaseRowTargets(
  rowId: string,
  selectedIds?: ReadonlySet<string>,
): { targetIds: string[]; isBulk: boolean; count: number } {
  if (selectedIds && selectedIds.size > 1 && selectedIds.has(rowId)) {
    const ids = [...selectedIds];
    return { targetIds: ids, isBulk: true, count: ids.length };
  }
  return { targetIds: [rowId], isBulk: false, count: 1 };
}

export function buildDatabaseRowMenuItems(
  params: {
    row: DatabaseRow;
    canWrite: boolean;
    selectedIds?: ReadonlySet<string>;
    cell?: { col: PropertyDefinition; formattedText: string } | null;
    boardGroups?: {
      currentKey: string | null;
      options: { key: string | null; label: string }[];
    } | null;
    createBelowLabel?: string;
    /** 手动排序时能否再往上 / 往下移；不给就没有「上移」「下移」 */
    reorder?: { up: boolean; down: boolean } | null;
  },
  handlers: {
    onOpenDrawer: () => void;
    onOpenNewTab: () => void;
    onCopyLink: () => void;
    onCopyCellText?: (text: string) => void;
    onClearCell?: () => void;
    onMoveToGroup?: (toKey: string | null) => void;
    onMoveBy?: (direction: -1 | 1) => void;
    onDuplicateRows?: (rowIds: string[]) => void;
    onCreateBelow?: () => void;
    onDeleteRows?: (rowIds: string[]) => void;
  },
  icons: {
    openDrawer?: ReactNode;
    openTab?: ReactNode;
    copyLink?: ReactNode;
    copyCell?: ReactNode;
    clearCell?: ReactNode;
    moveGroup?: ReactNode;
    moveUp?: ReactNode;
    moveDown?: ReactNode;
    duplicate?: ReactNode;
    createBelow?: ReactNode;
    delete?: ReactNode;
  } = {},
): ActionMenuItem[] {
  const { row, canWrite, selectedIds, cell, boardGroups, createBelowLabel = "在下方新建记录", reorder } = params;
  const target = resolveDatabaseRowTargets(row.id, selectedIds);
  const canClear = cell ? canClearDatabaseCell(canWrite, cell.col) : false;

  const items: ActionMenuItem[] = [
    { key: "open-drawer", label: "打开详情抽屉", icon: icons.openDrawer, onSelect: handlers.onOpenDrawer },
    { key: "open-page", label: "在新标签页整页打开", icon: icons.openTab, onSelect: handlers.onOpenNewTab },
    { key: "copy-link", label: "复制记录链接", icon: icons.copyLink, onSelect: handlers.onCopyLink },
  ];

  if (cell) {
    items.push(
      { kind: "separator", key: "sep-cell" },
      {
        key: "copy-cell",
        label: "复制单元格文本",
        icon: icons.copyCell,
        disabled: !cell.formattedText,
        onSelect: () => handlers.onCopyCellText?.(cell.formattedText),
      },
      {
        key: "clear-cell",
        label: "清空单元格值",
        icon: icons.clearCell,
        hidden: !canClear,
        onSelect: handlers.onClearCell,
      },
    );
  }

  if (canWrite) {
    items.push({ kind: "separator", key: "sep-write" });

    if (boardGroups && boardGroups.options.length > 0 && handlers.onMoveToGroup) {
      items.push({
        kind: "sub",
        key: "move-group",
        label: "移动到分组",
        icon: icons.moveGroup,
        sheetVisible: false,
        children: boardGroups.options.map((opt) => ({
          key: `group:${opt.key ?? "__null"}`,
          label: opt.label,
          checked: opt.key === boardGroups.currentKey,
          onSelect: () => handlers.onMoveToGroup!(opt.key),
        })),
      });
    }

    if (reorder && handlers.onMoveBy) {
      items.push(
        { key: "move-up", label: "上移", icon: icons.moveUp, disabled: !reorder.up, onSelect: () => handlers.onMoveBy!(-1) },
        { key: "move-down", label: "下移", icon: icons.moveDown, disabled: !reorder.down, onSelect: () => handlers.onMoveBy!(1) },
      );
    }

    if (handlers.onDuplicateRows) {
      items.push({
        key: "duplicate-row",
        label: target.isBulk ? `复制已选 ${target.count} 行` : "复制此行",
        icon: icons.duplicate,
        onSelect: () => handlers.onDuplicateRows!(target.targetIds),
      });
    }

    if (handlers.onCreateBelow) {
      items.push({
        key: "create-below",
        label: createBelowLabel,
        icon: icons.createBelow,
        onSelect: handlers.onCreateBelow,
      });
    }

    if (handlers.onDeleteRows) {
      items.push(
        { kind: "separator", key: "sep-danger" },
        {
          key: "delete-row",
          label: target.isBulk ? `删除已选 ${target.count} 行` : "移入回收站",
          icon: icons.delete,
          danger: true,
          onSelect: () => handlers.onDeleteRows!(target.targetIds),
        },
      );
    }
  }

  return items;
}

export function buildCalendarDayMenuItems(
  day: string,
  options: { canCreateOnDay: boolean },
  handlers: { onCreateOnDay: (day: string) => void },
  icons: { create?: ReactNode } = {},
): ActionMenuItem[] {
  if (!options.canCreateOnDay) return [];
  return [
    {
      key: "create-on-day",
      label: "在此日新建记录",
      icon: icons.create,
      onSelect: () => handlers.onCreateOnDay(day),
    },
  ];
}
