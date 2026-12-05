"use client";

import Link from "next/link";
import { Fragment, useState, type ReactNode } from "react";
import type { SheetAction } from "@/components/mobile/action-sheet";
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

function isActionable(item: ActionMenuItem): boolean {
  return item.kind !== "separator" && item.kind !== "label";
}

export function normalizeActionItems(items: ActionMenuItem[]): ActionMenuItem[] {
  const expanded: ActionMenuItem[] = [];
  for (const item of items) {
    if (item.hidden) continue;
    if (item.kind === "sub") {
      const children = normalizeActionItems(item.children);
      if (!children.some(isActionable)) continue;
      expanded.push({ ...item, children });
      continue;
    }
    expanded.push(item);
  }

  // 清除首尾和连续分割线，以及后面没有实际操作项的孤立分组标题
  const out: ActionMenuItem[] = [];
  for (let i = 0; i < expanded.length; i++) {
    const cur = expanded[i];
    if (cur.kind === "separator") {
      if (out.length === 0 || out[out.length - 1]?.kind === "separator") continue;
      out.push(cur);
      continue;
    }
    if (cur.kind === "label") {
      let hasFollowingAction = false;
      for (let j = i + 1; j < expanded.length; j++) {
        const next = expanded[j];
        if (next.kind === "separator" || next.kind === "label") break;
        hasFollowingAction = true;
        break;
      }
      if (!hasFollowingAction) continue;
      out.push(cur);
      continue;
    }
    out.push(cur);
  }
  while (out.length > 0 && out[out.length - 1]?.kind === "separator") {
    out.pop();
  }
  return out;
}

function navigateHref(href: string, external?: boolean) {
  if (typeof window === "undefined") return;
  if (external) {
    window.open(href, "_blank", "noopener,noreferrer");
  } else {
    window.location.assign(href);
  }
}

export function toSheetActions(
  items: ActionMenuItem[],
  onClose?: () => void,
): { actions: SheetAction[]; header?: ReactNode } {
  const normalized = normalizeActionItems(items);
  const actions: SheetAction[] = [];
  let header: ReactNode | undefined;
  const close = () => onClose?.();

  const collect = (list: ActionMenuItem[]) => {
    for (const item of list) {
      if (item.kind === "custom") {
        if (item.sheetHeader && header === undefined) {
          header = item.render(close);
        }
        continue;
      }
      if (item.kind === "separator" || item.kind === "label") continue;
      if (item.kind === "sub") {
        if (item.disabled || item.sheetVisible !== true) continue;
        collect(item.children);
        continue;
      }
      if (item.disabled || item.sheetVisible === false) continue;
      actions.push({
        key: item.key,
        label: item.label,
        icon: item.icon,
        danger: item.danger,
        onSelect: () => {
          if (item.onSelect) {
            item.onSelect();
          } else if (item.href) {
            navigateHref(item.href, item.external);
          }
          onClose?.();
        },
      });
    }
  };

  collect(normalized);
  return { actions, header };
}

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
      return <Fragment key={item.key}>{item.render(onClose)}</Fragment>;
    }
    if (item.kind === "sub") {
      return (
        <MenuSub key={item.key}>
          <MenuSubTrigger icon={item.icon} disabled={item.disabled}>
            {item.label}
          </MenuSubTrigger>
          <MenuSubContent>{renderActionMenuNodes(item.children, onClose)}</MenuSubContent>
        </MenuSub>
      );
    }

    const shortcutNode = item.shortcut ? <MenuShortcut>{item.shortcut}</MenuShortcut> : null;
    if (item.checked !== undefined) {
      return (
        <MenuCheckboxItem
          key={item.key}
          checked={item.checked}
          disabled={item.disabled}
          icon={item.icon}
          danger={item.danger}
          onSelect={() => {
            item.onSelect?.();
            onClose();
          }}
        >
          {item.label}
          {shortcutNode}
        </MenuCheckboxItem>
      );
    }

    if (item.href && !item.disabled) {
      return (
        <MenuItem
          key={item.key}
          asChild
          icon={item.icon}
          danger={item.danger}
          onSelect={() => {
            item.onSelect?.();
            onClose();
          }}
        >
          {item.external ? (
            <a href={item.href} target="_blank" rel="noopener noreferrer">
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {shortcutNode}
            </a>
          ) : (
            <Link href={item.href}>
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {shortcutNode}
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
          item.onSelect?.();
          onClose();
        }}
      >
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {shortcutNode}
      </MenuItem>
    );
  });
}

export function ActionDropdownMenu({
  items,
  trigger,
  align = "end",
  sideOffset = 4,
  contentClassName,
  preventCloseAutoFocus,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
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
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    controlledOnOpenChange?.(next);
  };
  const resolved = open ? normalizeActionItems(typeof items === "function" ? items() : items) : [];

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger asChild>{trigger}</MenuTrigger>
      <MenuContent
        align={align}
        sideOffset={sideOffset}
        className={contentClassName}
        onClick={(e) => e.stopPropagation()}
        onCloseAutoFocus={preventCloseAutoFocus ? (e) => e.preventDefault() : undefined}
      >
        {renderActionMenuNodes(resolved, () => setOpen(false))}
      </MenuContent>
    </Menu>
  );
}
