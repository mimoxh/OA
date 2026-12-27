"use client";

import Link from "next/link";
import { useMemo, useState, type ReactNode } from "react";
import type { SheetAction } from "@/components/mobile/action-sheet";
import { keepSoftKeyboardClosed } from "@/components/mobile/use-mobile-layout";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuShortcut,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from "./menu";

export type ActionMenuItem =
  | {
      kind?: "item";
      key: string;
      label: string;
      icon?: ReactNode;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      checked?: boolean;
      hidden?: boolean;
      href?: string;
      external?: boolean;
      onSelect?: () => void;
      sheetVisible?: boolean;
    }
  | {
      kind: "sub";
      key: string;
      label: string;
      icon?: ReactNode;
      disabled?: boolean;
      hidden?: boolean;
      sheetVisible?: boolean;
      children: ActionMenuItem[];
    }
  | {
      kind: "separator";
      key: string;
      hidden?: boolean;
    }
  | {
      kind: "label";
      key: string;
      label: string;
      hidden?: boolean;
    }
  | {
      kind: "custom";
      key: string;
      hidden?: boolean;
      sheetHeader?: boolean;
      render: (close: () => void) => ReactNode;
    };

type LeafActionItem = Extract<ActionMenuItem, { kind?: "item" }>;

function isInteractiveItem(item: ActionMenuItem): boolean {
  return item.kind === undefined || item.kind === "item" || item.kind === "custom" || item.kind === "sub";
}

export function hasActionableItems(items: ActionMenuItem[]): boolean {
  return items.some(isInteractiveItem);
}

/**
 * 清洗菜单项：
 * 1. 递归过滤 hidden: true；
 * 2. 若 sub 清洗后的 children 不含任何有效 item/custom/sub，则自动移除该 sub；
 * 3. 自动移除后继无有效操作项的孤立 label，折叠连续 separator 并去除首尾 separator。
 */
export function normalizeActionItems(items: ActionMenuItem[]): ActionMenuItem[] {
  const filtered: ActionMenuItem[] = [];
  for (const item of items) {
    if (item.hidden) continue;
    if (item.kind === "sub") {
      const children = normalizeActionItems(item.children);
      if (!hasActionableItems(children)) continue;
      filtered.push({ ...item, children });
    } else {
      filtered.push(item);
    }
  }

  const out: ActionMenuItem[] = [];
  for (let i = 0; i < filtered.length; i++) {
    const item = filtered[i];
    if (item.kind === "separator") {
      if (out.length === 0 || out[out.length - 1]?.kind === "separator") continue;
      out.push(item);
      continue;
    }
    if (item.kind === "label") {
      let hasFollowingAction = false;
      for (let j = i + 1; j < filtered.length; j++) {
        const next = filtered[j];
        if (next.kind === "separator" || next.kind === "label") break;
        hasFollowingAction = true;
        break;
      }
      if (!hasFollowingAction) continue;
      out.push(item);
      continue;
    }
    out.push(item);
  }
  while (out.length > 0 && out[out.length - 1]?.kind === "separator") {
    out.pop();
  }
  return out;
}

function triggerLeafItem(item: LeafActionItem) {
  item.onSelect?.();
  if (item.href && typeof window !== "undefined") {
    if (item.external) {
      window.open(item.href, "_blank", "noopener,noreferrer");
    } else if (!item.onSelect) {
      window.location.assign(item.href);
    }
  }
}

function collectSheetActions(
  items: ActionMenuItem[],
  prefix: string | null,
  parentIcon: ReactNode | undefined,
  actions: SheetAction[],
) {
  for (const item of items) {
    if (item.hidden) continue;
    if (item.kind === "separator" || item.kind === "label" || item.kind === "custom") continue;
    if (item.sheetVisible === false || item.disabled) continue;

    if (item.kind === "sub") {
      const nextPrefix = prefix ? `${prefix}：${item.label}` : item.label;
      collectSheetActions(item.children, nextPrefix, item.icon ?? parentIcon, actions);
      continue;
    }

    // 子菜单内已处于当前选中态的选项在手机 ActionSheet 中跳过，避免冗余占格
    if (prefix && item.checked === true) continue;

    actions.push({
      key: prefix ? `${prefix}:${item.key}` : item.key,
      label: prefix ? `${prefix}：${item.label}` : item.label,
      icon: item.icon ?? parentIcon,
      danger: item.danger,
      onSelect: () => triggerLeafItem(item),
    });
  }
}

/** 将声明式菜单项映射为手机底部 ActionSheet 的 actions 与可选 header */
export function toSheetActions(
  items: ActionMenuItem[],
  onClose?: () => void,
): { actions: SheetAction[]; header?: ReactNode } {
  const normalized = normalizeActionItems(items);
  const close = () => onClose?.();
  let header: ReactNode | undefined;

  for (const item of normalized) {
    if (item.kind === "custom" && item.sheetHeader && header === undefined) {
      header = item.render(close);
    }
  }

  const actions: SheetAction[] = [];
  collectSheetActions(normalized, null, undefined, actions);
  return { actions, header };
}

/** 将清洗后的声明式菜单项渲染为 Radix DropdownMenu 节点（供下拉菜单与全局右键菜单共享） */
export function renderActionMenuNodes(items: ActionMenuItem[], onClose: () => void): ReactNode {
  const normalized = normalizeActionItems(items);
  return normalized.map((item) => {
    if (item.kind === "separator") {
      return <MenuSeparator key={item.key} />;
    }
    if (item.kind === "label") {
      return <MenuLabel key={item.key}>{item.label}</MenuLabel>;
    }
    if (item.kind === "custom") {
      return (
        <div key={item.key} role="presentation">
          {item.render(onClose)}
        </div>
      );
    }
    if (item.kind === "sub") {
      return (
        <MenuSub key={item.key}>
          <MenuSubTrigger icon={item.icon} disabled={item.disabled}>
            <span className="truncate">{item.label}</span>
          </MenuSubTrigger>
          <MenuSubContent>{renderActionMenuNodes(item.children, onClose)}</MenuSubContent>
        </MenuSub>
      );
    }

    if (item.checked !== undefined) {
      return (
        <MenuCheckboxItem
          key={item.key}
          checked={item.checked}
          icon={item.icon}
          danger={item.danger}
          disabled={item.disabled}
          onSelect={() => {
            onClose();
            triggerLeafItem(item);
          }}
        >
          <span className="truncate">{item.label}</span>
          {item.shortcut ? <MenuShortcut>{item.shortcut}</MenuShortcut> : null}
        </MenuCheckboxItem>
      );
    }

    if (item.href && !item.disabled) {
      const content = (
        <>
          <span className="truncate">{item.label}</span>
          {item.shortcut ? <MenuShortcut>{item.shortcut}</MenuShortcut> : null}
        </>
      );
      return (
        <MenuItem key={item.key} icon={item.icon} danger={item.danger} asChild>
          {item.external ? (
            <a
              href={item.href}
              target="_blank"
              rel="noopener noreferrer"
              data-external-only=""
              onClick={() => {
                onClose();
                item.onSelect?.();
              }}
            >
              {content}
            </a>
          ) : (
            <Link
              href={item.href}
              onClick={() => {
                onClose();
                item.onSelect?.();
              }}
            >
              {content}
            </Link>
          )}
        </MenuItem>
      );
    }

    return (
      <MenuItem
        key={item.key}
        icon={item.icon}
        danger={item.danger}
        disabled={item.disabled}
        onSelect={() => {
          onClose();
          item.onSelect?.();
        }}
      >
        <span className="truncate">{item.label}</span>
        {item.shortcut ? <MenuShortcut>{item.shortcut}</MenuShortcut> : null}
      </MenuItem>
    );
  });
}

/** 菜单关上后把焦点送回触发按钮。菜单项打开的对话框这时已经拿到焦点，抢回来会让它的焦点圈失效，所以焦点已在别处时不动 */
function returnFocusToTrigger(e: Event) {
  if (document.activeElement && document.activeElement !== document.body) e.preventDefault();
  else keepSoftKeyboardClosed(e);
}

/** 声明式下拉菜单：与右键菜单和手机 ActionSheet 共用同一份 ActionMenuItem[] */
export function ActionDropdownMenu({
  items,
  trigger,
  align = "end",
  sideOffset = 4,
  contentClassName,
  preventCloseAutoFocus = true,
  open: controlledOpen,
  onOpenChange,
}: {
  items: ActionMenuItem[] | (() => ActionMenuItem[]);
  trigger: ReactNode;
  align?: "start" | "center" | "end";
  sideOffset?: number;
  contentClassName?: string;
  preventCloseAutoFocus?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}): ReactNode {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const staticNormalized = useMemo(() => (typeof items === "function" ? null : normalizeActionItems(items)), [items]);

  if (staticNormalized !== null && !hasActionableItems(staticNormalized)) {
    return null;
  }

  const activeItems = open ? (staticNormalized ?? normalizeActionItems(typeof items === "function" ? items() : items)) : [];
  const showContent = open && hasActionableItems(activeItems);

  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        if (next && typeof items === "function") {
          const evaluated = normalizeActionItems(items());
          if (!hasActionableItems(evaluated)) {
            setOpen(false);
            return;
          }
        }
        setOpen(next);
      }}
    >
      <MenuTrigger asChild>{trigger}</MenuTrigger>
      {showContent && (
        <MenuContent
          align={align}
          sideOffset={sideOffset}
          className={contentClassName}
          onClick={(e) => e.stopPropagation()}
          onCloseAutoFocus={preventCloseAutoFocus ? (e) => e.preventDefault() : returnFocusToTrigger}
        >
          {renderActionMenuNodes(activeItems, () => setOpen(false))}
        </MenuContent>
      )}
    </Menu>
  );
}
