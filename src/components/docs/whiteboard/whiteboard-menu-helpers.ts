import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import type { WhiteboardElement } from "@/lib/docs/whiteboard/content";

/** 将指定元素移到数组末尾（画布最顶层渲染） */
export function bringElementToFront<T extends { id: string }>(elements: readonly T[], id: string): T[] {
  const idx = elements.findIndex((item) => item.id === id);
  if (idx < 0 || idx === elements.length - 1) return [...elements];
  const target = elements[idx];
  return [...elements.slice(0, idx), ...elements.slice(idx + 1), target];
}

/** 将指定元素移到数组首位（画布最底层渲染） */
export function sendElementToBack<T extends { id: string }>(elements: readonly T[], id: string): T[] {
  const idx = elements.findIndex((item) => item.id === id);
  if (idx <= 0) return [...elements];
  const target = elements[idx];
  return [target, ...elements.slice(0, idx), ...elements.slice(idx + 1)];
}

export function buildWhiteboardElementMenuItems(
  element: WhiteboardElement,
  options: {
    readOnly: boolean;
    hasLinkedDoc: boolean;
    isAtTop: boolean;
    isAtBottom: boolean;
  },
  handlers: {
    onOpenDoc?: () => void;
    onEditText?: () => void;
    onDuplicate?: () => void;
    onBringToFront?: () => void;
    onSendToBack?: () => void;
    onDelete?: () => void;
  },
  icons: {
    openDoc?: ReactNode;
    editText?: ReactNode;
    duplicate?: ReactNode;
    bringToFront?: ReactNode;
    sendToBack?: ReactNode;
    delete?: ReactNode;
  } = {},
): ActionMenuItem[] {
  const { readOnly, hasLinkedDoc, isAtTop, isAtBottom } = options;
  const canEditText = !readOnly && "text" in element;

  return [
    {
      key: "open-doc",
      label: "打开关联文档",
      icon: icons.openDoc,
      hidden: !(element.type === "page" && hasLinkedDoc && handlers.onOpenDoc),
      onSelect: handlers.onOpenDoc,
    },
    {
      key: "edit-text",
      label: "编辑文字",
      icon: icons.editText,
      hidden: !(canEditText && handlers.onEditText),
      onSelect: handlers.onEditText,
    },
    {
      key: "duplicate",
      label: "复制元素",
      icon: icons.duplicate,
      hidden: !(!readOnly && handlers.onDuplicate),
      onSelect: handlers.onDuplicate,
    },
    { kind: "separator", key: "sep-layer" },
    {
      key: "bring-to-front",
      label: "置于顶层",
      icon: icons.bringToFront,
      hidden: !(!readOnly && handlers.onBringToFront),
      disabled: isAtTop,
      onSelect: handlers.onBringToFront,
    },
    {
      key: "send-to-back",
      label: "置于底层",
      icon: icons.sendToBack,
      hidden: !(!readOnly && handlers.onSendToBack),
      disabled: isAtBottom,
      onSelect: handlers.onSendToBack,
    },
    { kind: "separator", key: "sep-danger" },
    {
      key: "delete",
      label: "删除元素",
      icon: icons.delete,
      danger: true,
      hidden: !(!readOnly && handlers.onDelete),
      onSelect: handlers.onDelete,
    },
  ];
}

export function buildWhiteboardCanvasMenuItems(
  options: {
    readOnly: boolean;
    canExportPng: boolean;
  },
  handlers: {
    onFitView: () => void;
    onAddPage?: () => void;
    onExportPng?: () => void;
  },
  icons: {
    fitView?: ReactNode;
    addPage?: ReactNode;
    exportPng?: ReactNode;
  } = {},
): ActionMenuItem[] {
  return [
    {
      key: "fit-view",
      label: "适合画布",
      icon: icons.fitView,
      onSelect: handlers.onFitView,
    },
    {
      key: "add-page",
      label: "添加文档卡片",
      icon: icons.addPage,
      hidden: !(!options.readOnly && handlers.onAddPage),
      onSelect: handlers.onAddPage,
    },
    { kind: "separator", key: "sep-export" },
    {
      key: "export-png",
      label: "导出 PNG",
      icon: icons.exportPng,
      hidden: !(options.canExportPng && handlers.onExportPng),
      onSelect: handlers.onExportPng,
    },
  ];
}
