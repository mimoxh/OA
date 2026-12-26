"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { useRouter } from "next/navigation";
import { Popover as P } from "radix-ui";
import { ChevronDown, FilePlus2, FileUp, Loader2, Palette, Plus, Table2, Upload } from "lucide-react";
import { createDatabase, createDocument, createWhiteboard } from "@/app/(app)/docs/actions";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import {
  buildCreateDocMenuItems,
  CREATE_DOC_ITEM_META,
  CREATE_MENU_HOVER_CLOSE_MS,
  CREATE_MENU_HOVER_OPEN_MS,
  isMousePointer,
  reduceCreateMenuState,
  type CreateDocActionKey,
  type CreateDocKind,
  type CreateDocMenuIcons,
  type CreateDocTargetPayload,
  type CreateMenuEvent,
  type CreateMenuOpenMode,
} from "./create-doc-menu-helpers";
import { ImportDialog } from "./import-dialog";
import { UploadDialog } from "./upload-dialog";

/** 全局单活协调：打开任意新建浮层时立即关闭上一个悬停/展开的浮层，避免树节点快速划过时出现重叠弹层 */
let activeCreateMenuCloser: (() => void) | null = null;

const CREATE_ICONS: CreateDocMenuIcons = {
  newPage: <FilePlus2 />,
  newDatabase: <Table2 />,
  newWhiteboard: <Palette />,
  upload: <Upload />,
  importMd: <FileUp />,
};

const ICON_BADGE_TONE: Record<CreateDocActionKey, string> = {
  "new-page": "border border-line bg-panel-soft text-ink",
  "new-database": "border border-line bg-panel-soft text-[var(--dot-teal)]",
  "new-whiteboard": "border border-line bg-panel-soft text-[var(--dot-violet)]",
  upload: "text-ink-3",
  import: "text-ink-3",
};

export type CreateDocMenuProps = {
  spaceId: string;
  parentId?: string | null;
  canEdit?: boolean;
  uploadLabel?: string;
  variant?: "button" | "icon" | "row";
  buttonVariant?: "primary" | "default" | "ghost" | "subtle";
  buttonSize?: "xs" | "sm" | "md";
  label?: string;
  ariaLabel?: string;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  className?: string;
  triggerKind?: string;
  onCreated?: (result: { id: string; kind: CreateDocKind }) => void;
  onRequestUpload?: () => void;
  onRequestImport?: () => void;
};

export function CreateDocMenu({
  spaceId,
  parentId = null,
  canEdit = true,
  uploadLabel,
  variant = "button",
  buttonVariant = "primary",
  buttonSize = "sm",
  label,
  ariaLabel,
  side,
  align,
  sideOffset = 4,
  className,
  triggerKind,
  onCreated,
  onRequestUpload,
  onRequestImport,
}: CreateDocMenuProps) {
  const router = useRouter();
  const mobile = useIsMobileLayout();
  const { run, pending } = useAction();

  const [mode, setMode] = useState<CreateMenuOpenMode>("closed");
  const modeRef = useRef<CreateMenuOpenMode>("closed");
  const [sheetOpen, setSheetOpen] = useState(false);
  const [creatingKind, setCreatingKind] = useState<CreateDocKind | null>(null);
  const creatingRef = useRef(false);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusFirstOnOpenRef = useRef(false);
  const returnFocusOnCloseRef = useRef(false);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
  }, [clearOpenTimer, clearCloseTimer]);

  const closeImmediate = useCallback(() => {
    clearTimers();
    modeRef.current = "closed";
    setMode("closed");
  }, [clearTimers]);

  const dispatch = useCallback(
    (event: CreateMenuEvent) => {
      const next = reduceCreateMenuState(modeRef.current, event);
      if (next !== "closed") {
        if (activeCreateMenuCloser && activeCreateMenuCloser !== closeImmediate) {
          activeCreateMenuCloser();
        }
        activeCreateMenuCloser = closeImmediate;
      } else if (activeCreateMenuCloser === closeImmediate) {
        activeCreateMenuCloser = null;
      }
      modeRef.current = next;
      setMode(next);
    },
    [closeImmediate],
  );

  useEffect(() => {
    return () => {
      clearTimers();
      if (activeCreateMenuCloser === closeImmediate) {
        activeCreateMenuCloser = null;
      }
    };
  }, [clearTimers, closeImmediate]);

  const scheduleHoverClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      dispatch("hover_close_timer");
    }, CREATE_MENU_HOVER_CLOSE_MS);
  }, [clearCloseTimer, dispatch]);

  const focusMenuItem = useCallback((index: number) => {
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    if (!items || items.length === 0) return;
    const normalized = ((index % items.length) + items.length) % items.length;
    items[normalized]?.focus();
  }, []);

  const handleCreate = useCallback(
    (kind: CreateDocKind, target: CreateDocTargetPayload) => {
      if (creatingRef.current) return;
      creatingRef.current = true;
      setCreatingKind(kind);
      clearTimers();
      dispatch("select_item");
      setSheetOpen(false);

      const input = { spaceId: target.spaceId, parentId: target.parentId ?? undefined };
      const call =
        kind === "page"
          ? () => createDocument(input)
          : kind === "database"
            ? () => createDatabase(input)
            : () => createWhiteboard(input);

      void run(call, {
        onSuccess: (created) => {
          onCreated?.({ id: created.id, kind });
          router.push(`/docs/${created.id}`);
        },
      }).finally(() => {
        creatingRef.current = false;
        setCreatingKind(null);
      });
    },
    [clearTimers, dispatch, onCreated, router, run],
  );

  const handleOpenUpload = useCallback(() => {
    clearTimers();
    dispatch("select_item");
    setSheetOpen(false);
    if (onRequestUpload) {
      onRequestUpload();
    } else {
      setUploadOpen(true);
    }
  }, [clearTimers, dispatch, onRequestUpload]);

  const handleOpenImport = useCallback(() => {
    clearTimers();
    dispatch("select_item");
    setSheetOpen(false);
    if (onRequestImport) {
      onRequestImport();
    } else {
      setImportOpen(true);
    }
  }, [clearTimers, dispatch, onRequestImport]);

  const handleSelectAction = useCallback(
    (key: CreateDocActionKey) => {
      const target: CreateDocTargetPayload = { spaceId, parentId: parentId ?? null };
      switch (key) {
        case "new-page":
          handleCreate("page", target);
          break;
        case "new-database":
          handleCreate("database", target);
          break;
        case "new-whiteboard":
          handleCreate("whiteboard", target);
          break;
        case "upload":
          handleOpenUpload();
          break;
        case "import":
          handleOpenImport();
          break;
      }
    },
    [spaceId, parentId, handleCreate, handleOpenUpload, handleOpenImport],
  );

  const busy = creatingKind !== null || pending;

  const menuItems = useMemo(
    () =>
      normalizeActionItems(
        buildCreateDocMenuItems(
          { spaceId, parentId, canEdit, busy },
          {
            onNewPage: () => {},
            onNewDatabase: () => {},
            onNewWhiteboard: () => {},
            onUpload: () => {},
            onImport: () => {},
          },
          CREATE_ICONS,
        ),
      ),
    [spaceId, parentId, canEdit, busy],
  );

  const sheetData = useMemo(() => {
    if (!mobile || !sheetOpen) return null;
    const sheetItems: ActionMenuItem[] = menuItems.map((item) => {
      if (item.kind !== undefined && item.kind !== "item") return item;
      const key = item.key as CreateDocActionKey;
      const meta = CREATE_DOC_ITEM_META[key];
      return {
        ...item,
        label: meta ? meta.sheetLabel : item.label,
      };
    });
    return toSheetActions(sheetItems);
  }, [mobile, sheetOpen, menuItems]);

  if (!canEdit || menuItems.length === 0) {
    return null;
  }

  const isOpen = mobile ? sheetOpen : mode !== "closed";
  const resolvedSide = side ?? (variant === "icon" ? "right" : "bottom");
  const resolvedAlign = align ?? (variant === "button" ? "end" : "start");
  const defaultLabel = label ?? (variant === "row" ? (parentId ? "新建子页面" : "新建文档") : "新建");
  const resolvedAriaLabel = ariaLabel ?? (parentId ? "新建子项" : defaultLabel);

  const onTriggerPointerEnter = (e: PointerEvent<HTMLButtonElement>) => {
    if (mobile || !isMousePointer(e.pointerType) || busy) return;
    clearCloseTimer();
    if (modeRef.current === "closed" && openTimerRef.current === null) {
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = null;
        dispatch("hover_open_timer");
      }, CREATE_MENU_HOVER_OPEN_MS);
    }
  };

  const onTriggerPointerLeave = (e: PointerEvent<HTMLButtonElement>) => {
    if (mobile || !isMousePointer(e.pointerType)) return;
    clearOpenTimer();
    if (modeRef.current === "hover") {
      scheduleHoverClose();
    }
  };

  const onTriggerClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    if (mobile) {
      setSheetOpen(true);
      return;
    }
    clearTimers();
    const prevMode = modeRef.current;
    if (e.detail === 0 && prevMode === "closed") {
      focusFirstOnOpenRef.current = true;
    }
    dispatch("trigger_click");
    if (e.detail === 0 && prevMode === "hover") {
      focusMenuItem(0);
    }
  };

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (mobile || busy) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      clearTimers();
      const wasClosed = modeRef.current === "closed";
      if (wasClosed) {
        focusFirstOnOpenRef.current = true;
      }
      dispatch("trigger_keydown_open");
      if (!wasClosed) {
        focusMenuItem(0);
      }
      return;
    }
    if (e.key === "Escape" && modeRef.current !== "closed") {
      e.preventDefault();
      e.stopPropagation();
      dispatch("dismiss");
    }
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    if (items.length === 0) return;
    const currentIndex = items.findIndex((el) => el === document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusMenuItem(currentIndex < 0 ? 0 : currentIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusMenuItem(currentIndex < 0 ? items.length - 1 : currentIndex - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusMenuItem(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusMenuItem(items.length - 1);
    } else if (e.key === "Tab") {
      dispatch("dismiss");
    }
  };

  const triggerDataAttrs = {
    "data-create-doc-trigger": triggerKind ?? variant,
    "data-create-space-id": spaceId,
    ...(parentId ? { "data-create-parent-id": parentId } : {}),
  };

  const triggerNode =
    variant === "icon" ? (
      <button
        type="button"
        aria-label={resolvedAriaLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        data-state={isOpen ? "open" : "closed"}
        disabled={busy}
        onPointerEnter={onTriggerPointerEnter}
        onPointerLeave={onTriggerPointerLeave}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded text-ink-3 transition-colors duration-instant hover:bg-active hover:text-ink data-[state=open]:bg-active data-[state=open]:text-ink max-md:size-7 max-md:rounded-md max-md:active:bg-active",
          className,
        )}
        {...triggerDataAttrs}
      >
        {busy ? <Loader2 className="size-3.5 animate-spin max-md:size-4" /> : <Plus className="size-3.5 max-md:size-4" />}
      </button>
    ) : variant === "row" ? (
      <button
        type="button"
        aria-label={resolvedAriaLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        data-state={isOpen ? "open" : "closed"}
        disabled={busy}
        onPointerEnter={onTriggerPointerEnter}
        onPointerLeave={onTriggerPointerLeave}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
        className={cn(
          "flex h-9 w-full items-center gap-1.5 rounded-md px-3 text-left text-[13px] text-ink-3 transition-colors duration-instant hover:bg-hover/60 hover:text-ink-2 data-[state=open]:bg-hover/80 data-[state=open]:text-ink-2",
          className,
        )}
        {...triggerDataAttrs}
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
        <span>{defaultLabel}</span>
      </button>
    ) : (
      <Button
        variant={buttonVariant}
        size={buttonSize}
        loading={busy}
        aria-label={resolvedAriaLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        data-state={isOpen ? "open" : "closed"}
        onPointerEnter={onTriggerPointerEnter}
        onPointerLeave={onTriggerPointerLeave}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
        className={className}
        {...triggerDataAttrs}
      >
        {!busy && <Plus className="size-3.5" />}
        <span>{defaultLabel}</span>
        <ChevronDown className={cn("size-3 opacity-80 transition-transform", isOpen && "rotate-180")} />
      </Button>
    );

  const sheetActions = sheetData
    ? sheetData.actions.map((action) => ({
        ...action,
        onSelect: () => handleSelectAction(action.key as CreateDocActionKey),
      }))
    : [];

  return (
    <>
      {mobile ? (
        <>
          {triggerNode}
          <ActionSheet
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            title={parentId ? "新建子项" : "新建"}
            header={
              <div className="text-center text-xs font-medium text-ink-2">
                {uploadLabel ? `新建到：${uploadLabel}` : parentId ? "在当前页面下新建" : "选择新建类型"}
              </div>
            }
            actions={sheetActions}
          />
        </>
      ) : (
        <P.Root
          open={mode !== "closed"}
          modal={false}
          onOpenChange={(next) => {
            if (!next) {
              clearTimers();
              dispatch("dismiss");
            }
          }}
        >
          <P.Trigger asChild>{triggerNode}</P.Trigger>
          <P.Portal>
            <P.Content
              side={resolvedSide}
              align={resolvedAlign}
              sideOffset={sideOffset}
              collisionPadding={8}
              data-create-doc-menu=""
              data-open-mode={mode}
              onPointerEnter={(e) => {
                if (isMousePointer(e.pointerType)) clearCloseTimer();
              }}
              onPointerLeave={(e) => {
                if (isMousePointer(e.pointerType) && modeRef.current === "hover") {
                  scheduleHoverClose();
                }
              }}
              onOpenAutoFocus={(e) => {
                e.preventDefault();
                if (focusFirstOnOpenRef.current) {
                  focusFirstOnOpenRef.current = false;
                  focusMenuItem(0);
                }
              }}
              onCloseAutoFocus={(e) => {
                if (!returnFocusOnCloseRef.current) {
                  e.preventDefault();
                }
                returnFocusOnCloseRef.current = false;
              }}
              onEscapeKeyDown={() => {
                returnFocusOnCloseRef.current = true;
              }}
              onClick={(e) => e.stopPropagation()}
              className="oa-pop-panel z-50 min-w-60 max-h-(--radix-popover-content-available-height) overflow-y-auto rounded-[11px] border border-line bg-canvas p-1.5 text-[13.5px] shadow-pop focus:outline-none"
            >
              <div ref={menuRef} role="menu" aria-label={resolvedAriaLabel} onKeyDown={onMenuKeyDown}>
                {parentId && (
                  <div className="px-2 pb-1 pt-0.5 text-[11px] font-medium text-ink-4">在当前页面下新建</div>
                )}
                {menuItems.map((item) => {
                  if (item.kind === "separator") {
                    return <div key={item.key} role="separator" className="my-1.5 h-px bg-line" />;
                  }
                  if (item.kind !== undefined && item.kind !== "item") return null;
                  const meta = CREATE_DOC_ITEM_META[item.key as CreateDocActionKey];
                  const isPrimaryGroup = meta?.group === "create";
                  const tone = ICON_BADGE_TONE[item.key as CreateDocActionKey] ?? "text-ink-3";

                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="menuitem"
                      data-create-doc-item={item.key}
                      disabled={item.disabled}
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        handleSelectAction(item.key as CreateDocActionKey);
                      }}
                      className={cn(
                        "oa-row-hover flex w-full cursor-pointer select-none items-center gap-2.5 rounded-[7px] px-2 text-left outline-none focus-visible:bg-hover disabled:pointer-events-none disabled:opacity-45",
                        isPrimaryGroup ? "py-1.5" : "h-8",
                      )}
                    >
                      <span
                        className={cn(
                          "flex shrink-0 items-center justify-center [&>svg]:size-3.5",
                          isPrimaryGroup ? "size-7 rounded-[7px]" : "size-5",
                          tone,
                        )}
                      >
                        {item.icon}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-medium leading-tight text-ink">{item.label}</span>
                        {isPrimaryGroup && meta?.description && (
                          <span className="mt-0.5 block truncate text-[11.5px] leading-tight text-ink-3">{meta.description}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </P.Content>
          </P.Portal>
        </P.Root>
      )}

      {!onRequestUpload && uploadOpen && (
        <UploadDialog
          target={{ spaceId, parentId: parentId ?? null, label: uploadLabel }}
          open={uploadOpen}
          onOpenChange={setUploadOpen}
        />
      )}
      {!onRequestImport && importOpen && (
        <ImportDialog
          spaceId={spaceId}
          parentId={parentId ?? null}
          open={importOpen}
          onOpenChange={setImportOpen}
        />
      )}
    </>
  );
}
