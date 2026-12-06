"use client";

import { Slot } from "radix-ui";
import { Copy } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { keepSoftKeyboardClosed } from "@/components/mobile/use-mobile-layout";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { hasActionableItems, normalizeActionItems, renderActionMenuNodes, type ActionMenuItem } from "./action-menu";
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
const TOUCH_MOBILE_QUERY = "(max-width: 767px) and (pointer: coarse)";

type ElementLike = {
  closest?: (selector: string) => unknown;
  matches?: (selector: string) => boolean;
  querySelector?: (selector: string) => { textContent?: string | null } | null;
  getAttribute?: (name: string) => string | null;
  contains?: (other: unknown) => boolean;
  isContentEditable?: boolean;
  textContent?: string | null;
  href?: string;
  parentElement?: ElementLike | null;
};

function toElement(target: EventTarget | null | undefined): (HTMLElement & ElementLike) | null {
  if (!target || typeof target !== "object") return null;
  const candidate = target as ElementLike;
  if (typeof candidate.closest === "function") return candidate as HTMLElement & ElementLike;
  if (candidate.parentElement && typeof candidate.parentElement.closest === "function") {
    return candidate.parentElement as HTMLElement & ElementLike;
  }
  return null;
}

function isTouchContextEvent(nativeEvent?: Event): boolean {
  if (nativeEvent) {
    const ptrType = (nativeEvent as { pointerType?: unknown }).pointerType;
    if (ptrType === "touch") return true;
    const srcCaps = (nativeEvent as { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities;
    if (srcCaps?.firesTouchEvents) return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia(TOUCH_MOBILE_QUERY).matches) return true;
    } catch {
      // ignore unsupported media queries in minimal test environments
    }
  }
  return false;
}

function isEditableElement(el: ElementLike | null): boolean {
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  if (typeof el.closest !== "function") return false;
  const editable = el.closest(EDITABLE_SELECTOR) as ElementLike | null;
  if (!editable) return false;
  if (typeof editable.matches === "function" && editable.matches("input, textarea, select, [data-native-context-menu]")) {
    return true;
  }
  // 允许 .ProseMirror / contenteditable 内部的非编辑岛（如内嵌多维表格、白板、附件卡片）触发自定义右键菜单
  const nonEditable = el.closest('[contenteditable="false"]') as ElementLike | null;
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

function selectionInsideContainer(sel: Selection, container: EventTarget | null | undefined): boolean {
  if (!container || typeof container !== "object") return true;
  const node = container as ElementLike;
  if (typeof node.contains !== "function") return true;

  const anchor = sel.anchorNode;
  const focus = sel.focusNode;
  if (!anchor && !focus && (!sel.rangeCount || sel.rangeCount === 0)) {
    return true;
  }
  if (anchor && node.contains(anchor)) return true;
  if (focus && node.contains(focus)) return true;
  if (sel.rangeCount > 0 && typeof sel.getRangeAt === "function") {
    try {
      const range = sel.getRangeAt(0);
      if (range.commonAncestorContainer && node.contains(range.commonAncestorContainer)) return true;
      if (typeof range.intersectsNode === "function" && range.intersectsNode(container as Node)) return true;
    } catch {
      // ignore invalid range
    }
  }
  return false;
}

function readSelectionText(container: EventTarget | null | undefined): string {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return "";
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return "";
  const text = sel.toString().trim();
  if (!text) return "";
  if (!selectionInsideContainer(sel, container)) return "";
  return text;
}

/**
 * 判断是否应当放行浏览器原生右键菜单：
 * 1. options.disabled → 放行；
 * 2. Shift + 右键 → 逃生门，无条件放行；
 * 3. 触屏长按 / 手机窄屏触控 → 放行（交由 useLongPress + ActionSheet 处理）；
 * 4. 输入框 / contenteditable / ProseMirror → 默认放行；
 * 5. 非空文本选区：selectionPolicy === "native"（默认）放行，其余策略允许弹出自定义菜单。
 */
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
  if (isTouchContextEvent(event.nativeEvent)) return true;

  const targetEl = toElement(event.target);
  if (!options?.allowInsideEditable && isEditableElement(targetEl)) {
    return true;
  }

  const policy: SelectionPolicy = options?.selectionPolicy ?? "native";
  if (policy === "native") {
    const selectionText = readSelectionText(event.currentTarget ?? targetEl);
    if (selectionText.length > 0) return true;
  }

  return false;
}

/** 提取右键触发点的语义上下文：选区文本、代码块内容与链接地址 */
export function extractContextMenuContext(event: ReactMouseEvent<HTMLElement>): ContextMenuTriggerContext {
  const target = toElement(event.target);
  const selectionText = readSelectionText(event.currentTarget ?? target);

  let codeBlockText: string | null = null;
  const codeContainer = target?.closest?.("pre, [data-md-code]") as ElementLike | null | undefined;
  if (codeContainer) {
    const isPre = typeof codeContainer.matches === "function" && codeContainer.matches("pre");
    const codeEl = isPre
      ? (codeContainer.querySelector?.("code") ?? codeContainer)
      : (codeContainer.querySelector?.("pre code") ?? codeContainer.querySelector?.("code") ?? codeContainer.querySelector?.("pre") ?? codeContainer);
    const raw = codeEl?.textContent ?? "";
    if (raw.trim().length > 0) {
      codeBlockText = raw;
    }
  }

  const linkEl = target?.closest?.("a[href]") as ElementLike | null | undefined;
  const linkHref = linkEl?.getAttribute?.("href") || linkEl?.href || null;

  return {
    event,
    target,
    selectionText,
    codeBlockText,
    linkHref,
  };
}

// ── 全局单例右键菜单状态机（供 ContextMenuHost 订阅） ──

type GlobalContextMenuState = {
  open: boolean;
  seq: number;
  x: number;
  y: number;
  items: ActionMenuItem[];
  contentClassName?: string;
  preventCloseAutoFocus: boolean;
};

const CLOSED_STATE: GlobalContextMenuState = {
  open: false,
  seq: 0,
  x: 0,
  y: 0,
  items: [],
  contentClassName: undefined,
  preventCloseAutoFocus: true,
};

let state: GlobalContextMenuState = CLOSED_STATE;
const listeners = new Set<() => void>();

export type ExternalLinkMenuProvider = (href: string, target: HTMLElement | null) => ActionMenuItem[];
let externalLinkMenuProvider: ExternalLinkMenuProvider | null = null;

/** 注册外部链接右键菜单项注入器（由内置浏览器 Provider 挂载时注册） */
export function registerExternalLinkContextMenu(provider: ExternalLinkMenuProvider | null): () => void {
  externalLinkMenuProvider = provider;
  return () => {
    if (externalLinkMenuProvider === provider) externalLinkMenuProvider = null;
  };
}

function emit() {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return state;
}

function getServerSnapshot() {
  return CLOSED_STATE;
}

export function openGlobalContextMenu(payload: {
  x: number;
  y: number;
  items: ActionMenuItem[];
  contentClassName?: string;
  preventCloseAutoFocus?: boolean;
}): boolean {
  const normalized = normalizeActionItems(payload.items);
  if (!hasActionableItems(normalized)) {
    closeGlobalContextMenu();
    return false;
  }
  state = {
    open: true,
    seq: state.seq + 1,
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
  state = {
    ...state,
    open: false,
    items: [],
  };
  emit();
}

/** 轻量 Hook：返回可展开到任意元素上的 onContextMenu 处理器 */
export function useContextMenuProps<T extends HTMLElement = HTMLElement>(
  getItems: (ctx: ContextMenuTriggerContext) => ActionMenuItem[],
  options?: ContextMenuOptions,
): {
  onContextMenu: (event: ReactMouseEvent<T>) => void;
} {
  const getItemsRef = useRef(getItems);
  const optionsRef = useRef(options);
  useEffect(() => {
    getItemsRef.current = getItems;
    optionsRef.current = options;
  });

  const onContextMenu = useCallback((event: ReactMouseEvent<T>) => {
    if (event.defaultPrevented) return;
    const opts = optionsRef.current;
    if (shouldBypassContextMenu(event, opts)) return;

    const ctx = extractContextMenuContext(event as unknown as ReactMouseEvent<HTMLElement>);
    const rawItems = getItemsRef.current(ctx);
    const hasExplicitCopySelection = rawItems.some(
      (item) =>
        !item.hidden &&
        (item.kind === undefined || item.kind === "item") &&
        (item.key === "copy-sel" || item.key === "copy-selection" || item.key === "__ctx_copy_selection" || item.label === "复制选中文字"),
    );
    const baseItems: ActionMenuItem[] =
      opts?.selectionPolicy === "include-copy" && ctx.selectionText && !hasExplicitCopySelection
        ? [
            {
              key: "__ctx_copy_selection",
              label: "复制选中文字",
              shortcut: "⌘C",
              icon: <Copy />,
              sheetVisible: false,
              onSelect: () => {
                void copyWithToast(ctx.selectionText, "已复制选中文字");
              },
            },
            { kind: "separator", key: "__ctx_copy_selection_sep" },
            ...rawItems,
          ]
        : rawItems;
    const linkExtraItems = ctx.linkHref && externalLinkMenuProvider ? externalLinkMenuProvider(ctx.linkHref, ctx.target) : [];
    const items: ActionMenuItem[] =
      linkExtraItems.length > 0
        ? [...baseItems, { kind: "separator", key: "__ctx_ext_link_sep" }, ...linkExtraItems]
        : baseItems;
    const opened = openGlobalContextMenu({
      x: event.clientX,
      y: event.clientY,
      items,
      contentClassName: opts?.contentClassName,
      preventCloseAutoFocus: opts?.preventCloseAutoFocus,
    });
    if (opened) {
      event.preventDefault();
      if (opts?.stopPropagation !== false) {
        event.stopPropagation();
      }
    }
  }, []);

  return { onContextMenu };
}

/** 声明式右键区域包装组件（支持 asChild 直接注入子元素，不产生多余 DOM） */
export function ContextMenuArea({
  getItems,
  options,
  asChild = false,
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

/** 全局唯一右键菜单宿主（挂载于 (app)/layout.tsx），非模态 + 虚拟坐标锚点，支持 A→B 一次右键直切且零滚动锁抖动 */
export function ContextMenuHost(): ReactNode {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    if (!snapshot.open) return;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button === 2) return;
      const target = e.target as Element | null;
      if (target?.closest?.("[data-radix-popper-content-wrapper], [data-global-context-menu]")) return;
      closeGlobalContextMenu();
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && typeof Element !== "undefined" && target instanceof Element) {
        if (target.closest("[data-radix-popper-content-wrapper], [data-global-context-menu]")) return;
      }
      closeGlobalContextMenu();
    };
    const onClose = () => closeGlobalContextMenu();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeGlobalContextMenu();
    };

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [snapshot.open, snapshot.seq]);

  if (!snapshot.open || snapshot.items.length === 0) return null;

  const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
  const vh = typeof window !== "undefined" ? window.innerHeight : 900;
  const anchorX = Math.max(0, Math.min(snapshot.x, Math.max(0, vw - 1)));
  const anchorY = Math.max(0, Math.min(snapshot.y, Math.max(0, vh - 1)));
  const openedSeq = snapshot.seq;

  return (
    <Menu
      key={openedSeq}
      open={snapshot.open}
      modal={false}
      onOpenChange={(next) => {
        if (!next && state.seq === openedSeq) {
          closeGlobalContextMenu();
        }
      }}
    >
      <MenuTrigger asChild>
        <span
          aria-hidden="true"
          data-global-context-menu-anchor
          style={{
            position: "fixed",
            left: anchorX,
            top: anchorY,
            width: 1,
            height: 1,
            pointerEvents: "none",
          }}
        />
      </MenuTrigger>
      <MenuContent
        align="start"
        side="bottom"
        sideOffset={0}
        collisionPadding={8}
        data-global-context-menu
        className={cn("pointer-events-auto z-[60] max-w-[calc(100vw-16px)]", snapshot.contentClassName)}
        onCloseAutoFocus={snapshot.preventCloseAutoFocus ? (e) => e.preventDefault() : keepSoftKeyboardClosed}
        onContextMenu={(e) => {
          if (!e.shiftKey) e.preventDefault();
        }}
      >
        {renderActionMenuNodes(snapshot.items, closeGlobalContextMenu)}
      </MenuContent>
    </Menu>
  );
}
