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

export function normalizeActionItems(items: ActionMenuItem[]): ActionMenuItem[] {
  const filtered: ActionMenuItem[] = [];
  for (const item of items) {
    if (item.hidden) continue;
    if (item.kind === "sub") {
      const children = normalizeActionItems(item.children);
      if (children.length === 0) continue;
      filtered.push({ ...item, children });
    } else {
      filtered.push(item);
    }
  }

  // Collapse duplicate separators & remove leading/trailing separators
  const deduped: ActionMenuItem[] = [];
  for (const item of filtered) {
    if (item.kind === "separator") {
      if (deduped.length === 0 || deduped[deduped.length - 1].kind === "separator") continue;
    }
    deduped.push(item);
  }
  while (deduped.length > 0 && deduped[deduped.length - 1].kind === "separator") {
    deduped.pop();
  }

  // Remove empty labels (labels immediately followed by separator/label/end)
  const out: ActionMenuItem[] = [];
  for (let i = 0; i < deduped.length; i++) {
    const cur = deduped[i];
    if (cur.kind === "label") {
      const next = deduped[i + 1];
      if (!next || next.kind === "separator" || next.kind === "label") continue;
    }
    out.push(cur);
  }
  return out;
}

export function toSheetActions(
  items: ActionMenuItem[],
  onClose?: () => void,
): { actions: SheetAction[]; header?: ReactNode } {
  const normalized = normalizeActionItems(items);
  const actions: SheetAction[] = [];
  let header: ReactNode | undefined;

  const visit = (list: ActionMenuItem[]) => {
    for (const item of list) {
      if (item.kind === "separator" || item.kind === "label") continue;
      if (item.kind === "custom") {
        if (item.sheetHeader && header === undefined) {
          header = item.render(() => onClose?.());
        }
        continue;
      }
      if (item.kind === "sub") {
        if (item.disabled || item.sheetVisible === false) continue;
        if (item.sheetVisible === true) visit(item.children);
        continue;
      }
      if (item.disabled || item.sheetVisible === false) continue;
      const runSelect = () => {
        if (item.onSelect) {
          item.onSelect();
        } else if (item.href) {
          if (item.external) {
            window.open(item.href, "_blank", "noopener,noreferrer");
          } else {
            window.location.assign(item.href);
          }
        }
      };
      if (!item.onSelect && !item.href) continue;
      actions.push({
        key: item.key,
        label: item.label,
        icon: item.icon,
        danger: item.danger,
        onSelect: runSelect,
      });
    }
  };

  visit(normalized);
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
    if (item.checked !== undefined) {
      return (
        <MenuCheckboxItem
          key={item.key}
          checked={item.checked}
          disabled={item.disabled}
          danger={item.danger}
          icon={item.icon}
          onSelect={() => {
            item.onSelect?.();
            onClose();
          }}
        >
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
          {item.shortcut && <MenuShortcut>{item.shortcut}</MenuShortcut>}
        </MenuCheckboxItem>
      );
    }
    if (item.href) {
      const linkContent = (
        <>
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
          {item.shortcut && <MenuShortcut>{item.shortcut}</MenuShortcut>}
        </>
      );
      return (
        <MenuItem
          key={item.key}
          asChild
          icon={item.icon}
          danger={item.danger}
          disabled={item.disabled}
          onSelect={() => {
            item.onSelect?.();
            onClose();
          }}
        >
          {item.external ? (
            <a href={item.href} target="_blank" rel="noopener noreferrer">
              {linkContent}
            </a>
          ) : (
            <Link href={item.href}>{linkContent}</Link>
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
        {item.shortcut && <MenuShortcut>{item.shortcut}</MenuShortcut>}
      </MenuItem>
    );
  });
}

export function ActionDropdownMenu({
  items,
  trigger,
  align = "start",
  sideOffset = 4,
  contentClassName,
  preventCloseAutoFocus = false,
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
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    controlledOnOpenChange?.(next);
  };
  const resolved = open ? (typeof items === "function" ? items() : items) : [];

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger asChild>{trigger}</MenuTrigger>
      <MenuContent
        align={align}
        sideOffset={sideOffset}
        className={contentClassName}
        onCloseAutoFocus={preventCloseAutoFocus ? (e) => e.preventDefault() : undefined}
      >
        {renderActionMenuNodes(resolved, () => setOpen(false))}
      </MenuContent>
    </Menu>
  );
}
