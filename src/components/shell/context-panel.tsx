"use client";

import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { MobileBack } from "@/components/mobile/mobile-back";
import { fitPanelWidth, panelWidthRange, type PanelResize } from "./panel-resize";
import { usePanelWidth } from "./use-panel-width";
import { PanelResizeHandle } from "./panel-resize-handle";

const COLLAPSED_KEY = "panel:collapsed";

/** 左侧二级面板（飞书风格）：标题 + 可滚动内容 + 可选底栏，可收起，右缘可拖宽（手机上是整页列表，不能拖） */
export function ContextPanel({
  title,
  actions,
  toolbar,
  footer,
  children,
  className,
  resize,
}: {
  title: ReactNode;
  actions?: ReactNode;
  /** 标题与滚动区之间固定不动的一栏（搜索、分组切换） */
  toolbar?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  /** 拖宽规格：每个模块用自己的存储键，见 panel-specs.ts */
  resize: PanelResize;
}) {
  const [storedCollapsed, setCollapsed] = useState(false);
  // 手机布局下面板就是整页列表，不能收起
  const mobile = useIsMobileLayout();
  const collapsed = storedCollapsed && !mobile;

  const asideId = useId();
  const asideRef = useRef<HTMLElement | null>(null);
  const { storedWidth, set, reset } = usePanelWidth(resize);
  const [draft, setDraft] = useState<number | null>(null);
  // 布局容器的实时宽度决定 range；null = 还没量到（SSR / 首帧），按规格天地线
  const [available, setAvailable] = useState<number | null>(null);

  useEffect(() => {
    if (!asideRef.current) return;
    // 找最近的 display 不是 contents 的祖先当「可用宽度」来源（contents 包装没有自己的盒子）
    let node: HTMLElement | null = asideRef.current.parentElement;
    while (node && getComputedStyle(node).display === "contents") node = node.parentElement;
    if (!node) return;
    const container: HTMLElement = node;
    const measure = () => setAvailable(container.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
    // 收起时面板换了一个元素，展开后要重新量
  }, [collapsed]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCollapsed(localStorage.getItem(COLLAPSED_KEY) === "1");
  }, []);

  const toggle = (v: boolean) => {
    setCollapsed(v);
    localStorage.setItem(COLLAPSED_KEY, v ? "1" : "0");
  };

  const range = panelWidthRange(resize, available);
  // CSS 的 min() 在窄窗口里自动压低视觉宽度，已存偏好本身不动；draft 只在拖动中存在
  const width = draft ?? storedWidth ?? resize.defaultWidth;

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
      ref={asideRef}
      id={asideId}
      style={{ "--panel-w": `min(${width}px, max(${resize.minWidth}px, calc(100% - ${resize.minContentWidth}px)))` } as CSSProperties}
      className={cn(
        "oa-context group/panel sticky top-0 flex h-app shrink-0 flex-col border-r border-line-chrome bg-panel-soft max-md:w-full max-md:border-r-0 max-md:bg-canvas md:z-21 md:w-(--panel-w)",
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
      {toolbar && <div className="shrink-0 border-b border-line-chrome px-3 py-2.5 max-md:px-4">{toolbar}</div>}
      <div data-panel-scroll className="min-h-0 flex-1 overflow-y-auto px-2 py-2">{children}</div>
      {footer && <div className="border-t border-line-chrome px-2.5 py-2">{footer}</div>}
      <PanelResizeHandle
        spec={resize}
        width={fitPanelWidth(width, range)}
        range={range}
        asideId={asideId}
        asideRef={asideRef}
        onDraft={setDraft}
        onCommit={set}
        onReset={() => {
          setDraft(null);
          reset();
        }}
      />
    </aside>
  );
}
