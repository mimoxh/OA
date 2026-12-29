import Link from "next/link";
import { Children, isValidElement, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  Bot,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronRight,
  ClipboardList,
  Compass,
  CreditCard,
  Factory,
  FileSpreadsheet,
  FolderKanban,
  Inbox,
  KeyRound,
  Landmark,
  Lightbulb,
  Lock,
  MailOpen,
  Map,
  Megaphone,
  Package,
  PauseCircle,
  PenLine,
  Phone,
  Puzzle,
  Receipt,
  Scale,
  ScrollText,
  Send,
  ShoppingCart,
  Sparkles,
  Trash2,
  TrendingUp,
  Truck,
  User,
  UserCheck,
  Users,
  Warehouse,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { MobileBack } from "@/components/mobile/mobile-back";
import { MobileMore } from "@/components/mobile/mobile-more";
import { AiStudioToggle } from "@/components/ai-studio/studio-toggle";
import { TopBarSearch } from "@/components/shell/topbar-search";
import type { SearchScope } from "@/components/shell/topbar-search-store";

/** 将历史页面传入的 Emoji UI 图标统一映射为克制的单色线性图标 */
function resolveSemanticIcon(icon: ReactNode): ReactNode {
  if (typeof icon !== "string") return icon;
  const key = icon.trim();
  const map: Record<string, ReactNode> = {
    "🏢": <Building2 strokeWidth={1.75} />,
    "🏬": <Warehouse strokeWidth={1.75} />,
    "🏭": <Factory strokeWidth={1.75} />,
    "📜": <ScrollText strokeWidth={1.75} />,
    "🙂": <User strokeWidth={1.75} />,
    "🧩": <Puzzle strokeWidth={1.75} />,
    "📥": <ArrowDownToLine strokeWidth={1.75} />,
    "📤": <ArrowUpFromLine strokeWidth={1.75} />,
    "📞": <Phone strokeWidth={1.75} />,
    "📈": <TrendingUp strokeWidth={1.75} />,
    "🧑‍✈️": <UserCheck strokeWidth={1.75} />,
    "📋": <ClipboardList strokeWidth={1.75} />,
    "🚚": <Truck strokeWidth={1.75} />,
    "🚛": <Truck strokeWidth={1.75} />,
    "🗺️": <Map strokeWidth={1.75} />,
    "🗑️": <Trash2 strokeWidth={1.75} />,
    "🗂️": <FolderKanban strokeWidth={1.75} />,
    "💳": <CreditCard strokeWidth={1.75} />,
    "📑": <FileSpreadsheet strokeWidth={1.75} />,
    "⚖️": <Scale strokeWidth={1.75} />,
    "✍️": <PenLine strokeWidth={1.75} />,
    "📒": <BookOpen strokeWidth={1.75} />,
    "💰": <Landmark strokeWidth={1.75} />,
    "📢": <Megaphone strokeWidth={1.75} />,
    "📭": <MailOpen strokeWidth={1.75} />,
    "📮": <Send strokeWidth={1.75} />,
    "⏸️": <PauseCircle strokeWidth={1.75} />,
    "🔒": <Lock strokeWidth={1.75} />,
    "🔐": <KeyRound strokeWidth={1.75} />,
    "✅": <CheckCircle2 strokeWidth={1.75} />,
    "✨": <Sparkles strokeWidth={1.75} />,
    "🧭": <Compass strokeWidth={1.75} />,
    "📦": <Package strokeWidth={1.75} />,
    "🧾": <Receipt strokeWidth={1.75} />,
    "🛒": <ShoppingCart strokeWidth={1.75} />,
    "📅": <Calendar strokeWidth={1.75} />,
    "👥": <Users strokeWidth={1.75} />,
    "💡": <Lightbulb strokeWidth={1.75} />,
    "🤖": <Bot strokeWidth={1.75} />,
    "◆": <Inbox strokeWidth={1.75} />,
  };
  return map[key] ?? icon;
}

export type Crumb = { label: ReactNode; href?: string };

/**
 * 页面顶部细条：面包屑 + 右侧操作（曜石冷银单层极简：纯净实底、零毛玻璃、1px 细底线）。
 * 桌面端 120% Chrome 校准：54px 高度，15px 面包屑，34px 常驻搜索栏（⌘K）与 AI Studio（⌘J）。
 * 手机布局：
 * - 只显示一个标题（mobileTitle，默认取最后一级面包屑），上一级由返回键承担；
 * - mobileActions / mobileMore：传了任一个，手机上就不显示 actions，改为 mobileActions（1–2 个主操作）+「更多」面板（mobileMore）。
 */
export function TopBar({
  crumbs,
  actions,
  mobileTitle,
  mobileActions,
  mobileMore,
  searchScope,
}: {
  crumbs: Crumb[];
  actions?: ReactNode;
  mobileTitle?: ReactNode;
  mobileActions?: ReactNode;
  mobileMore?: ReactNode;
  /** 页面自己的搜索范围（如当前项目）；不传时搜索栏是全局搜索 */
  searchScope?: SearchScope;
}) {
  const mobileOwn = mobileActions != null || mobileMore != null;
  // 手机上不显示面包屑：上一级由返回键承担，标题默认取最后一级
  const title = mobileTitle ?? crumbs.at(-1)?.label;
  return (
    <div className="oa-toolbar group/topbar @container/topbar sticky top-0 z-20 flex h-[54px] shrink-0 items-center justify-between gap-3 md:has-data-topbar-search:grid md:has-data-topbar-search:grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)] md:has-data-topbar-search:gap-2 border-b border-line-chrome bg-canvas px-5 max-md:top-[var(--sat)] max-md:h-12 max-md:px-3">
      <nav className="flex min-w-0 items-center gap-1 text-[15px] text-ink-3 group-has-data-search-expanded/topbar:hidden">
        <MobileBack />
        {title != null && <span className="min-w-0 truncate px-1 text-[17px] font-semibold text-ink md:hidden">{title}</span>}
        {crumbs.map((c, i) => (
          <span key={i} className="flex min-w-0 items-center gap-1 max-md:hidden">
            {i > 0 && <ChevronRight className="size-3.5 shrink-0 text-ink-4" />}
            {c.href ? (
              <Link href={c.href} className="truncate rounded-[6px] px-1.5 py-0.5 text-ink-3 transition-colors duration-instant hover:bg-hover hover:text-ink">
                {c.label}
              </Link>
            ) : (
              <span className="truncate px-1.5 py-0.5 font-medium text-ink">{c.label}</span>
            )}
          </span>
        ))}
      </nav>
      <TopBarSearch scope={searchScope} />
      <div className="flex shrink-0 items-center gap-2 justify-self-end group-has-data-search-expanded/topbar:hidden">
        {actions && <div className={cn("flex shrink-0 items-center gap-2", mobileOwn && "max-md:hidden")}>{actions}</div>}
        {mobileOwn && (
          <div className="flex shrink-0 items-center gap-1 md:hidden">
            {mobileActions}
            {mobileMore != null && <MobileMore>{mobileMore}</MobileMore>}
          </div>
        )}
        <AiStudioToggle />
      </div>
    </div>
  );
}

/** 页面主体容器（桌面 110% 舒展留白）；最大宽度只有普通与宽版两档，页面不另外指定 */
export function Page({ children, wide, className }: { children: ReactNode; wide?: boolean; className?: string }) {
  return (
    <div className={cn("mx-auto w-full px-6 pb-20 sm:px-10 max-md:px-4", wide ? "max-w-page-wide" : "max-w-page", className)}>
      {children}
    </div>
  );
}

/** 页面标题区（现代干练无衬线，600 字重 + 紧致负字距） */
export function PageHeader({
  icon,
  title,
  description,
  actions,
  meta,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <header className="pt-8 pb-5 max-md:pt-4 max-md:pb-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            {icon && (
              <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] border border-line bg-panel-soft text-[16px] leading-none text-ink-2 [&>svg]:size-4 max-md:size-7 max-md:text-[15px]">
                {resolveSemanticIcon(icon)}
              </span>
            )}
            <h1 className="text-[24px] font-semibold leading-tight tracking-[-0.02em] text-ink max-md:text-[21px] max-md:break-words">
              {title}
            </h1>
          </div>
          {description && <p className="mt-1.5 text-[14.5px] leading-relaxed text-ink-3 max-md:text-[13.5px]">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      {meta && <div className="mt-3.5 flex flex-wrap items-center gap-x-5 gap-y-2 text-[13.5px] text-ink-2 max-md:mt-3 max-md:gap-x-4">{meta}</div>}
    </header>
  );
}

export function Section({
  title,
  actions,
  children,
  className,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("mt-8", className)}>
      {(title || actions) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          {title && <h2 className="text-[13.5px] font-semibold tracking-[-0.01em] text-ink-3">{title}</h2>}
          {actions && <div className="flex items-center gap-1.5">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Card({ children, className, ...rest }: { children: ReactNode; className?: string } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("rounded-[10px] border border-line bg-canvas", className)} {...rest}>
      {children}
    </div>
  );
}

/** 渲染出来的字符数 */
const textLength = (node: ReactNode): number =>
  Children.toArray(node).reduce<number>((n, child) => n + (isValidElement<{ children?: ReactNode }>(child) ? textLength(child.props.children) : String(child).length), 0);

/** 统计卡片。数值按等宽字体每字符 0.6em 估宽，一行放不下时缩小字号，金额再大也看得全 */
export function StatCard({
  label,
  value,
  hint,
  icon,
  href,
}: {
  label: ReactNode;
  value: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  href?: string;
}) {
  const body = (
    <div className="oa-row-hover @container flex h-full min-w-0 flex-col rounded-[10px] border border-line bg-canvas p-4 max-md:p-3">
      <div className="flex items-center justify-between text-[13px] font-medium text-ink-3">
        <span>{label}</span>
        {icon && <span className="text-ink-4 [&>svg]:size-4">{icon}</span>}
      </div>
      <div
        className="mt-2 font-mono text-[length:min(var(--max),calc(100cqi/(var(--chars)*0.6)))] font-semibold leading-(--max) tracking-[-0.02em] tabular-nums text-ink [--max:24px] max-md:mt-1.5 max-md:[--max:20px]"
        style={{ "--chars": textLength(value) || 1 } as CSSProperties}
      >
        {value}
      </div>
      {hint && <div className="mt-1.5 text-[12.5px] text-ink-3">{hint}</div>}
    </div>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

/** 属性列表 */
export function Properties({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-y-1 py-2 text-[14px]">{children}</div>;
}

export function Property({ label, icon, children }: { label: ReactNode; icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid min-h-9 grid-cols-[160px_1fr] items-center gap-2 max-md:grid-cols-[88px_1fr] max-md:items-start max-md:py-1">
      <div className="flex items-center gap-1.5 text-[13.5px] text-ink-3 [&>svg]:size-4 [&>svg]:text-ink-4">
        {icon}
        {label}
      </div>
      <div className="min-w-0 text-ink">{children}</div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-[10px] border border-dashed border-line-strong bg-panel-soft/40 px-6 py-14 text-center">
      {icon && (
        <div className="mb-3 flex size-10 items-center justify-center rounded-full border border-line bg-canvas text-ink-3 [&>svg]:size-5">
          {resolveSemanticIcon(icon)}
        </div>
      )}
      <div className="text-[15px] font-medium text-ink">{title}</div>
      {description && <div className="mt-1 max-w-sm text-[13.5px] text-ink-3">{description}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
