"use client";

import { Slot } from "radix-ui";
import { Copy } from "lucide-react";
import { useCallback, useSyncExternalStore, type HTMLAttributes, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { normalizeActionItems, renderActionMenuNodes, type ActionMenuItem } from "./action-menu";
import { Menu, MenuContent, MenuTrigger } from "./menu";

export type SelectionPolicy = "native" | "include-copy" | "ignore";

export interface ContextMenuTriggerContext {
  event: ReactMouseEvent<HTMLElement>;
  target: HTMLElement | null;
  selectionText: string;
  codeBlockText: string | null;
  linkHref: string | null;
}

export interface ContextMenuGuardOptions {
  disabled?: boolean;
  selectionPolicy?: SelectionPolicy;
  allowInsideEditable?: boolean;
}

export interface ContextMenuOptions extends ContextMenuGuardOptions {
  contentClassName?: string;
  preventCloseAutoFocus?: boolean;
  stopPropagation?: boolean;
}

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [contenteditable=""], .ProseMirror, [data-native-context-menu]';

function toElement(target: EventTarget | null): HTMLElement | null {
  if (typeof HTMLElement === "undefined") return null;
  if (target instanceof HTMLElement) return target;
  if (typeof Node !== "undefined" && target instanceof Node) {
    return target.parentElement;
  }
  return null;
}

function getSelectionTextForTarget(target: HTMLElement | null): string {
  if (typeof window === "undefined") return "";
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return "";
  const text = sel.toString().trim();
  if (!text) return "";
  if (target && sel.rangeCount > 0) {
    try {
      const range = sel.getRangeAt(0);
      const ancestor = range.commonAncestorContainer;
      if (!range.intersectsNode(target) && !target.contains(ancestor) && !ancestor.contains(target)) {
        return "";
      }
    } catch {
      return "";
    }
  }
  return text;
}

function isTouchOrNarrowViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(width < 48rem), (pointer: coarse)").matches;
}

export function shouldBypassContextMenu(
  event: {
    shiftKey?: boolean;
    button?: number;
    target: EventTarget | null;
    currentTarget?: EventTarget | null;
    nativeEvent?: Event;
  },
  options?: ContextMenuGuardOptions,
): boolean {
  if (options?.disabled) return true;
  if (event.shiftKey) return true;
  if (isTouchOrNarrowViewport()) return true;

  const target = toElement(event.target);
  if (!options?.allowInsideEditable && target?.closest(EDITABLE_SELECTOR)) {
    return true;
  }

  const selectionPolicy = options?.selectionPolicy ?? "native";
  if (selectionPolicy === "native" && getSelectionTextForTarget(target)) {
    return true;
  }
  return false;
}

export function extractContextMenuContext(event: ReactMouseEvent<HTMLElement>): ContextMenuTriggerContext {
  const target = toElement(event.target);
  const selectionText = getSelectionTextForTarget(target);
  const codeBlockText = target?.closest("pre, code")?.textContent?.trim() || null;
  const linkHref = target?.closest("a[href]")?.getAttribute("href") ?? null;
  return {
    event,
    target,
    selectionText,
    codeBlockText,
    linkHref,
  };
}

type GlobalContextMenuState = {
  open: boolean;
  id: number;
  x: number;
  y: number;
  items: ActionMenuItem[];
  contentClassName?: string;
  preventCloseAutoFocus: boolean;
};

let seq = 0;
let state: GlobalContextMenuState = {
  open: false,
  id: 0,
  x: 0,
  y: 0,
  items: [],
  preventCloseAutoFocus: true,
};
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): GlobalContextMenuState {
  return state;
}

const SERVER_SNAPSHOT: GlobalContextMenuState = {
  open: false,
  id: 0,
  x: 0,
  y: 0,
  items: [],
  preventCloseAutoFocus: true,
};

export function openGlobalContextMenu(payload: {
  x: number;
  y: number;
  items: ActionMenuItem[];
  contentClassName?: string;
  preventCloseAutoFocus?: boolean;
}): boolean {
  const normalized = normalizeActionItems(payload.items);
  if (normalized.length === 0) {
    closeGlobalContextMenu();
    return false;
  }
  state = {
    open: true,
    id: ++seq,
    x: payload.x,
    y: payload.y,
    items: normalized,
    contentClassName: payload.contentClassName,
    preventCloseAutoFocus: payload.preventCloseAutoFocus ?? true,
  };
  emit();
  return true;
}

export function closeGlobalContextMenu(): void {
  if (!state.open) return;
  state = { ...state, open: false };
  emit();
}

export function useContextMenuProps<T extends HTMLElement = HTMLElement>(
  getItems: (ctx: ContextMenuTriggerContext) => ActionMenuItem[],
  options?: ContextMenuOptions,
): {
  onContextMenu: (event: ReactMouseEvent<T>) => void;
} {
  const onContextMenu = useCallback(
    (event: ReactMouseEvent<T>) => {
      if (shouldBypassContextMenu(event, options)) return;
      const ctx = extractContextMenuContext(event as ReactMouseEvent<HTMLElement>);
      let items = getItems(ctx);
      if (options?.selectionPolicy === "include-copy" && ctx.selectionText) {
        items = [
          {
            key: "__copy-selection",
            label: "复制选中文字",
            icon: <Copy />,
            onSelect: () => {
              void copyWithToast(ctx.selectionText, "已复制选中文字");
            },
          },
          { kind: "separator", key: "__copy-selection-sep" },
          ...items,
        ];
      }
      const normalized = normalizeActionItems(items);
      if (normalized.length === 0) return;
      event.preventDefault();
      if (options?.stopPropagation !== false) {
        event.stopPropagation();
      }
      openGlobalContextMenu({
        x: event.clientX,
        y: event.clientY,
        items: normalized,
        contentClassName: options?.contentClassName,
        preventCloseAutoFocus: options?.preventCloseAutoFocus,
      });
    },
    [getItems, options],
  );

  return { onContextMenu };
}

export function ContextMenuArea({
  getItems,
  options,
  asChild,
  children,
  ...rest
}: {
  getItems: (ctx: ContextMenuTriggerContext) => ActionMenuItem[];
  options?: ContextMenuOptions;
  asChild?: boolean;
  children: ReactNode;
} & Omit<HTMLAttributes<HTMLDivElement>, "onContextMenu">): ReactNode {
  const { onContextMenu } = useContextMenuProps<HTMLDivElement>(getItems, options);
  if (asChild) {
    return (
      <Slot.Root onContextMenu={onContextMenu} {...rest}>
        {children}
      </Slot.Root>
    );
  }
  return (
    <div onContextMenu={onContextMenu} {...rest}>
      {children}
    </div>
  );
}

export function ContextMenuHost(): ReactNode {
  const current = useSyncExternalStore(subscribe, getSnapshot, () => SERVER_SNAPSHOT);
  if (!current.open || current.items.length === 0) return null;

  return (
    <Menu
      key={current.id}
      open={current.open}
      modal={false}
      onOpenChange={(open) => {
        if (!open) closeGlobalContextMenu();
      }}
    >
      <MenuTrigger asChild>
        <span
          aria-hidden
          style={{
            position: "fixed",
            left: current.x,
            top: current.y,
            width: 1,
            height: 1,
            pointerEvents: "none",
          }}
        />
      </MenuTrigger>
      <MenuContent
        data-global-context-menu=""
        side="bottom"
        align="start"
        sideOffset={2}
        collisionPadding={8}
        className={cn("pointer-events-auto z-[60]", current.contentClassName)}
        onContextMenu={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => {
          if (current.preventCloseAutoFocus) e.preventDefault();
        }}
      >
        {renderActionMenuNodes(current.items, closeGlobalContextMenu)}
      </MenuContent>
    </Menu>
  );
}
