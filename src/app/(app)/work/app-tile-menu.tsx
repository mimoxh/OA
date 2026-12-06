"use client";

import type { ReactNode } from "react";
import { ExternalLink, Pin, PinOff } from "lucide-react";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { useAction } from "@/components/ui/use-action";
import { setRailPin } from "./actions";

/** 工作台应用磁贴的右键菜单外壳：支持新标签页打开与固定/取消固定到侧边栏 */
export function AppTileMenu({
  href,
  label,
  pin,
  children,
}: {
  href: string;
  label: string;
  pin?: { appKey: string; pinned: boolean };
  children: ReactNode;
}) {
  const { run, pending } = useAction();

  return (
    <ContextMenuArea
      className="group/tile relative"
      data-work-app-tile={pin?.appKey ?? href}
      getItems={() => [
        { key: "open-new-tab", label: "在新标签页打开", icon: <ExternalLink />, href, external: true },
        ...(pin
          ? [
              { kind: "separator" as const, key: "sep" },
              {
                key: "toggle-pin",
                label: pin.pinned ? "从侧边栏移除" : "固定到侧边栏",
                icon: pin.pinned ? <PinOff /> : <Pin />,
                disabled: pending,
                onSelect: () =>
                  void run(() => setRailPin(pin.appKey, !pin.pinned), {
                    success: pin.pinned ? `已从侧边栏移除「${label}」` : `已将「${label}」添加到侧边栏`,
                  }),
              },
            ]
          : []),
      ]}
    >
      {children}
    </ContextMenuArea>
  );
}
