"use client";

import { useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { ArrowDown, ArrowUp, Check, Eye, EyeOff, RotateCcw, Settings2, Star } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ViewPrefsController } from "./use-view-prefs";
import { ViewTypeIcon } from "./view-type-icon";

const actionButtonClass =
  "oa-btn-ghost inline-flex size-7 shrink-0 items-center justify-center rounded-[7px] text-ink-3 disabled:opacity-35 aria-disabled:opacity-35 pointer-coarse:size-10 max-md:size-10";

function ManagerButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-disabled={disabled || undefined}
      className={actionButtonClass}
      onClick={(e) => {
        if (disabled) return;
        e.stopPropagation();
        onClick();
      }}
    >
      {children}
    </button>
  );
}

/** 「管理视图」面板：排序、默认与预置视图隐藏。 */
export function ViewManager({ controller }: { controller: ViewPrefsController }) {
  const [open, setOpen] = useState(false);
  if (!controller.supported) return null;
  const visible = controller.visibleViews;
  const hidden = controller.hiddenViews;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label="管理视图" title="管理视图" data-view-manager="" className={cn(actionButtonClass, "shrink-0")}>
          <Settings2 className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} collisionPadding={16} className="w-[320px] max-w-[calc(100vw-2rem)] overflow-hidden p-0">
        <div className="border-b border-line px-3 py-2.5 text-[12px] font-medium text-ink-2">管理视图</div>
        <div className="max-h-[min(52vh,420px)] overflow-y-auto py-1">
          {visible.map((view, index) => {
            const isDefault = controller.defaultViewId === view.id;
            return (
              <div key={view.id} className="flex items-center gap-1 border-b border-line px-2 py-1 last:border-b-0">
                <span className="flex size-7 shrink-0 items-center justify-center text-ink-3">
                  <ViewTypeIcon type={view.type} />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{view.name}</span>
                {isDefault && <span className="shrink-0 px-1 text-[11px] text-ink-3">默认</span>}
                <ManagerButton label={`上移「${view.name}」`} disabled={index === 0} onClick={() => controller.moveBy(view.id, -1)}>
                  <ArrowUp className="size-3.5" />
                </ManagerButton>
                <ManagerButton label={`下移「${view.name}」`} disabled={index === visible.length - 1} onClick={() => controller.moveBy(view.id, 1)}>
                  <ArrowDown className="size-3.5" />
                </ManagerButton>
                <ManagerButton label={`设为默认「${view.name}」`} disabled={isDefault} onClick={() => controller.setDefault(view.id)}>
                  {isDefault ? <Check className="size-3.5" /> : <Star className="size-3.5" />}
                </ManagerButton>
                {view.preset && (
                  <ManagerButton label={`隐藏「${view.name}」`} onClick={() => controller.hide(view.id, view.name)}>
                    <EyeOff className="size-3.5" />
                  </ManagerButton>
                )}
              </div>
            );
          })}
          {hidden.length > 0 && (
            <div className="border-t border-line pt-1">
              <div className="px-3 py-1.5 text-[11px] font-medium text-ink-3">已隐藏的预置视图</div>
              {hidden.map((view) => (
                <div key={view.id} className="flex items-center gap-1 px-2 py-1">
                  <span className="flex size-7 shrink-0 items-center justify-center text-ink-3">
                    <ViewTypeIcon type={view.type} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-ink-2">{view.name}</span>
                  <ManagerButton label={`显示「${view.name}」`} onClick={() => controller.show(view.id)}>
                    <Eye className="size-3.5" />
                  </ManagerButton>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="border-t border-line p-2">
          <button
            type="button"
            aria-label="恢复默认预置视图"
            title="恢复默认预置视图"
            aria-disabled={!controller.customized || undefined}
            className={cn(
              "oa-btn-ghost flex h-8 w-full items-center justify-center gap-1.5 rounded-[7px] text-[12.5px] text-ink-2 aria-disabled:opacity-40",
              "pointer-coarse:h-10 max-md:h-10",
            )}
            onClick={() => {
              if (!controller.customized) return;
              controller.reset();
            }}
          >
            <RotateCcw className="size-3.5" />
            恢复默认预置视图
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
