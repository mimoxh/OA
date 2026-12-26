"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { MobileBack } from "@/components/mobile/mobile-back";

const COLLAPSED_KEY = "panel:collapsed";

/** 左侧二级面板（飞书风格）：标题 + 可滚动内容 + 可选底栏，可收起 */
export function ContextPanel({
  title,
  actions,
  footer,
  children,
  className,
}: {
  title: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const [storedCollapsed, setCollapsed] = useState(false);
  // 手机布局下面板就是整页列表，不能收起
  const mobile = useIsMobileLayout();
  const collapsed = storedCollapsed && !mobile;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCollapsed(localStorage.getItem(COLLAPSED_KEY) === "1");
  }, []);

  const toggle = (v: boolean) => {
    setCollapsed(v);
    localStorage.setItem(COLLAPSED_KEY, v ? "1" : "0");
  };

  // 收起后保留一条窄栏占位，避免展开按钮浮在页面内容（面包屑、标题）上
  if (collapsed) {
    return (
      <aside className={cn("sticky top-0 flex h-app w-11 shrink-0 flex-col items-center border-r border-line-chrome bg-panel-soft pt-3", className)}>
        <button
          onClick={() => toggle(false)}
          className="oa-btn-ghost rounded-[7px] p-1.5 text-ink-3"
          aria-label="展开面板"
          title="展开面板"
        >
          <ChevronsRight className="size-4" />
        </button>
      </aside>
    );
  }

  return (
    <aside
      className={cn(
        "group/panel sticky top-0 flex h-app w-[256px] shrink-0 flex-col border-r border-line-chrome bg-panel-soft max-md:w-full max-md:border-r-0 max-md:bg-canvas",
        className,
      )}
    >
      <div className="flex h-[54px] shrink-0 items-center gap-1.5 border-b border-line-chrome px-3.5 max-md:h-12 max-md:border-b-0 max-md:px-4">
        <MobileBack />
        <div className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-[-0.015em] text-ink max-md:text-lg [&_a]:flex [&_a]:items-center [&_a]:gap-1.5">{title}</div>
        {actions}
        <button
          onClick={() => toggle(true)}
          className="oa-btn-ghost rounded-[7px] p-1 text-ink-3 transition-opacity max-md:hidden md:opacity-0 md:group-hover/panel:opacity-100"
          aria-label="收起面板"
        >
          <ChevronsLeft className="size-4" />
        </button>
      </div>
      <div data-panel-scroll className="min-h-0 flex-1 overflow-y-auto px-2 py-2">{children}</div>
      {footer && <div className="border-t border-line-chrome px-2.5 py-2">{footer}</div>}
    </aside>
  );
}
