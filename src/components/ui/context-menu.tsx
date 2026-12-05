"use client";

import { Slot } from "radix-ui";
import { Copy } from "lucide-react";
import {
  useCallback,
  useEffect,
  useSyncExternalStore,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { copyWithToast } from "@/lib/clipboard";
import { Menu, MenuContent, MenuTrigger } from "./menu";
import { normalizeActionItems, renderActionMenuNodes, type ActionMenuItem } from "./action-menu";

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

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [contenteditable=""], .ProseMirror';

function isCoarseMobileViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(max-width: 767px) and (pointer: coarse)").matches;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object" || !("closest" in target)) return false;
  const closest = (target as { closest?: (sel: string) => Element | null }).closest;
  if (typeof closest !== "function") return false;
  const el = target as Element;
  const editable = el.closest(EDITABLE_SELECTOR);
  if (!editable) return false;
  if (typeof editable.matches === "function" && editable.matches("input, textarea, select")) {
    return true;
  }
  const nonEditable = el.closest('[contenteditable="false"]');
  if (
    nonEditable &&
    nonEditable !== editable &&
    typeof editable.contains === "function" &&
    editable.contains(nonEditable)
  ) {
    return false;
  }
  return true;
}

function getActiveSelectionText(): string {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return "";
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return "";
  return sel.toString().trim();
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
  const pointerType = (event.nativeEvent as { pointerType?: string } | undefined)?.pointerType;
  if (pointerType === "touch") return true;
  if (isCoarseMobileViewport()) return true;

  if (!options?.allowInsideEditable && isEditableTarget(event.target)) {
    return true;
  }

  const policy: SelectionPolicy = options?.selectionPolicy ?? "native";
  if (policy === "native" && getActiveSelectionText().length > 0) {
    return true;
  }

  return false;
}

export function extractContextMenuContext(event: ReactMouseEvent<HTMLElement>): ContextMenuTriggerContext {
  const raw = event.target as Node | null;
  const target =
    raw && raw.nodeType === 1
      ? (raw as HTMLElement)
      : (raw?.parentElement ?? null);
  const selectionText = getActiveSelectionText();
  const codeBlockText = target?.closest("pre")?.textContent?.trim() || null;
  const linkHref = target?.closest("a[href]")?.getAttribute("href") || null;
  return {
    event,
    target,
    selectionText,
    codeBlockText,
    linkHref,
  };
}

interface GlobalContextMenuState {
  open: boolean;
  version: number;
  x: number;
  y: number;
  items: ActionMenuItem[];
  contentClassName?: string;
  preventCloseAutoFocus: boolean;
}

const INITIAL_STATE: GlobalContextMenuState = {
  open: false,
  version: 0,
  x: 0,
  y: 0,
  items: [],
  preventCloseAutoFocus: true,
};

let currentState: GlobalContextMenuState = INITIAL_STATE;
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function getSnapshot(): GlobalContextMenuState {
  return currentState;
}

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
  currentState = {
    open: true,
    version: currentState.version + 1,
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
  if (!currentState.open) return;
  currentState = { ...currentState, open: false };
  emit();
}

export function useContextMenuProps<T extends HTMLElement = HTMLElement>(
  getItems: (ctx: ContextMenuTriggerContext) => ActionMenuItem[],
  options?: ContextMenuOptions,
): {
  onContextMenu: (event: ReactMouseEvent<T>) => void;
} {
  const disabled = options?.disabled;
  const selectionPolicy = options?.selectionPolicy;
  const allowInsideEditable = options?.allowInsideEditable;
  const contentClassName = options?.contentClassName;
  const preventCloseAutoFocus = options?.preventCloseAutoFocus;
  const stopPropagation = options?.stopPropagation;

  const onContextMenu = useCallback(
    (event: ReactMouseEvent<T>) => {
      if (
        shouldBypassContextMenu(event, {
          disabled,
          selectionPolicy,
          allowInsideEditable,
        })
      ) {
        return;
      }
      const ctx = extractContextMenuContext(event as unknown as ReactMouseEvent<HTMLElement>);
      const rawItems = getItems(ctx);
      const items: ActionMenuItem[] =
        selectionPolicy === "include-copy" && ctx.selectionText
          ? [
              {
                key: "__ctx_copy_selection",
                label: "复制选中文字",
                icon: <Copy />,
                onSelect: () => {
                  void copyWithToast(ctx.selectionText, "已复制选中文字");
                },
              },
              { kind: "separator", key: "__ctx_copy_selection_sep" },
              ...rawItems,
            ]
          : rawItems;

      const opened = openGlobalContextMenu({
        x: event.clientX,
        y: event.clientY,
        items,
        contentClassName,
        preventCloseAutoFocus: preventCloseAutoFocus ?? true,
      });
      if (opened) {
        event.preventDefault();
        if (stopPropagation !== false) event.stopPropagation();
      }
    },
    [
      getItems,
      disabled,
      selectionPolicy,
      allowInsideEditable,
      contentClassName,
      preventCloseAutoFocus,
      stopPropagation,
    ],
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
      <Slot.Root {...rest} onContextMenu={onContextMenu}>
        {children}
      </Slot.Root>
    );
  }
  return (
    <div {...rest} onContextMenu={onContextMenu}>
      {children}
    </div>
  );
}

export function ContextMenuHost(): ReactNode {
  const state = useSyncExternalStore(subscribe, getSnapshot, () => INITIAL_STATE);

  useEffect(() => {
    if (!state.open) return;
    const onResize = () => closeGlobalContextMenu();
    const onBlur = () => closeGlobalContextMenu();
    const onScroll = (e: Event) => {
      const target = e.target as Element | null;
      if (target && typeof target.closest === "function" && target.closest("[data-global-context-menu]")) {
        return;
      }
      closeGlobalContextMenu();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [state.open]);

  if (!state.open) return null;

  return (
    <Menu
      key={state.version}
      modal={false}
      open={state.open}
      onOpenChange={(open) => {
        if (!open) closeGlobalContextMenu();
      }}
    >
      <MenuTrigger asChild>
        <span
          aria-hidden="true"
          data-context-menu-anchor=""
          style={{
            position: "fixed",
            left: `${state.x}px`,
            top: `${state.y}px`,
            width: "1px",
            height: "1px",
            pointerEvents: "none",
            opacity: 0,
          }}
        />
      </MenuTrigger>
      <MenuContent
        align="start"
        side="bottom"
        sideOffset={0}
        collisionPadding={8}
        data-global-context-menu=""
        className={state.contentClassName ?? "min-w-48"}
        onContextMenu={(e) => e.preventDefault()}
        onCloseAutoFocus={state.preventCloseAutoFocus ? (e) => e.preventDefault() : undefined}
      >
        {renderActionMenuNodes(state.items, closeGlobalContextMenu)}
      </MenuContent>
    </Menu>
  );
}
