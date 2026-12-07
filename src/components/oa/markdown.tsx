import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { ATOM_RE, parseMarkdown, splitAutolinks, wrapColumns, type MdAlign, type MdBlock, type MdInline, type MdTable } from "@/lib/simple-markdown";
import { MarkdownCodeBlock } from "./markdown-code";

/** 原子节点（如 IM 的 @提及，见 atomToken）：正文里用 render 渲染，行内代码 / 代码块里用 text 显示纯文字 */
export type MarkdownAtoms = { render: (index: number, key: string) => ReactNode; text: (index: number) => string };
/** 自定义链接渲染（如站内路径走 next/link）；href 已经过白名单校验 */
export type MarkdownLinkRenderer = (link: { href: string; children: ReactNode; key: string; className: string }) => ReactNode;
/** 自定义内联图片渲染（开启后 ![alt](src) 以图片节点输出）；src 已经过白名单校验 */
export type MarkdownImageRenderer = (img: { src: string; alt: string; key: string }) => ReactNode;
/** 自定义纯文本段渲染（不在链接、行内代码、代码块内；如任务评论里的 @成员 高亮） */
export type MarkdownTextRenderer = (text: string, key: string) => ReactNode;

type Ctx = { compact: boolean; autolink: boolean; atoms?: MarkdownAtoms; renderLink?: MarkdownLinkRenderer; renderImage?: MarkdownImageRenderer; renderText?: MarkdownTextRenderer };

const ALIGN: Record<NonNullable<MdAlign>, string> = { left: "text-left", center: "text-center", right: "text-right" };
const BULLETS = ["list-disc", "list-[circle]", "list-[square]"];
const LINK_CLS = "text-link underline decoration-link/35 underline-offset-2 hover:decoration-link";

function link(href: string, children: ReactNode, key: string, ctx: Ctx): ReactNode {
  if (ctx.renderLink) return ctx.renderLink({ href, children, key, className: LINK_CLS });
  return (
    <a key={key} href={href} className={LINK_CLS} target={/^https?:/i.test(href) ? "_blank" : undefined} rel="noopener noreferrer">
      {children}
    </a>
  );
}

const atomText = (text: string, ctx: Ctx) => text.replace(ATOM_RE, (_, i: string) => ctx.atoms?.text(Number(i)) ?? "");

/** 文字节点：原子占位换成组件，其余文字识别自动链接（inLink：链接文字里不再嵌套链接） */
function text(value: string, key: string, ctx: Ctx, inLink: boolean): ReactNode[] {
  const out: ReactNode[] = [];
  let k = 0;
  const plain = (s: string) => {
    if (!s) return;
    const emitText = (seg: string) => {
      if (!seg) return;
      if (!inLink && ctx.renderText) out.push(ctx.renderText(seg, `${key}-t${k++}`));
      else out.push(seg);
    };
    if (inLink || !ctx.autolink) emitText(s);
    else for (const p of splitAutolinks(s)) if (p.href) out.push(link(p.href, p.text, `${key}-l${k++}`, ctx)); else emitText(p.text);
  };
  let last = 0;
  for (const m of value.matchAll(ATOM_RE)) {
    plain(value.slice(last, m.index));
    if (ctx.atoms) out.push(ctx.atoms.render(Number(m[1]), `${key}-m${k++}`));
    last = (m.index ?? 0) + m[0].length;
  }
  plain(value.slice(last));
  return out;
}

function inline(nodes: MdInline[], key: string, ctx: Ctx, inLink = false): ReactNode[] {
  return nodes.flatMap((n, i) => {
    const k = `${key}-${i}`;
    switch (n.type) {
      case "text":
        return text(n.text, k, ctx, inLink);
      case "br":
        return <br key={k} />;
      case "code":
        return (
          <code key={k} className={cn("rounded bg-ink/[0.07] px-1 py-0.5 font-mono text-[0.9em]", ctx.compact ? "text-ink" : "text-[#eb5757]")}>
            {atomText(n.text, ctx)}
          </code>
        );
      case "strong":
        return (
          <strong key={k} className="font-semibold">
            {inline(n.children, k, ctx, inLink)}
          </strong>
        );
      case "em":
        return (
          <em key={k} className="italic">
            {inline(n.children, k, ctx, inLink)}
          </em>
        );
      case "del":
        return (
          <del key={k} className="text-ink-2 line-through">
            {inline(n.children, k, ctx, inLink)}
          </del>
        );
      case "link":
        return link(n.href, inline(n.children, k, ctx, true), k, ctx);
      case "image":
        return ctx.renderImage ? ctx.renderImage({ src: n.src, alt: n.alt, key: k }) : link(n.src, n.alt || n.src, k, ctx);
    }
  });
}

/** 数据表格：只在卡片内部横向滚动，不撑破 400px 侧栏 / 手机屏幕；短列（编号、状态、日期）不折行，长文本列保留最小宽度后换行 */
function table(t: MdTable, key: string, ctx: Ctx): ReactNode {
  const wrap = wrapColumns(t);
  const cell = (c: number) => cn("px-2.5 py-1.5 align-top", ALIGN[t.align[c] ?? "left"], wrap[c] ? "min-w-[10em] [overflow-wrap:anywhere]" : "whitespace-nowrap");
  return (
    <div key={key} className={cn("my-2 max-w-full overflow-x-auto overscroll-x-contain rounded-lg border border-border/70 bg-background/80", ctx.compact && "first:mt-0 last:mb-0")} data-md-table>
      <table className="w-full border-collapse text-left text-xs leading-normal text-ink tabular-nums sm:text-[13px]">
        <thead className="bg-muted/60">
          <tr className="border-b border-border/70">
            {t.head.map((c, j) => (
              <th key={j} scope="col" className={cn(cell(j), "font-medium text-ink-3")}>
                {inline(c, `${key}-h${j}`, ctx)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60">
          {t.rows.map((r, i) => (
            <tr key={i} className="transition-colors duration-[70ms] hover:bg-muted/30">
              {r.map((c, j) => (
                <td key={j} className={cell(j)}>
                  {inline(c, `${key}-${i}-${j}`, ctx)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function block(b: MdBlock, key: string, ctx: Ctx, depth = 0): ReactNode {
  const { compact } = ctx;
  const gap = compact ? "my-1 first:mt-0 last:mb-0" : "my-2";
  const listGap = compact ? "my-1 first:mt-0 last:mb-0" : "my-1.5";
  const blocks = (list: MdBlock[], k: string, d = depth) => list.map((c, j) => block(c, `${k}-${j}`, ctx, d));
  switch (b.type) {
    case "paragraph":
      return (
        <p key={key} className={gap}>
          {b.lines.map((t, j) => (
            <span key={j}>
              {j > 0 && <br />}
              {inline(t, `${key}-${j}`, ctx)}
            </span>
          ))}
        </p>
      );
    case "heading": {
      const level = Math.min(b.level, 3);
      const cls = compact
        ? "mt-2 first:mt-0 text-[15px] font-semibold"
        : level === 1
          ? "mt-6 text-2xl font-bold"
          : level === 2
            ? "mt-5 text-xl font-semibold"
            : "mt-4 text-lg font-semibold";
      return (
        <div key={key} role="heading" aria-level={level + 1} className={`${cls} mb-1 text-ink`}>
          {inline(b.content, key, ctx)}
        </div>
      );
    }
    case "hr":
      return <hr key={key} className={compact ? "my-2 border-ink/15" : "my-4 border-line"} />;
    case "code":
      return <MarkdownCodeBlock key={key} code={atomText(b.text, ctx)} lang={b.lang} className={compact ? "my-1.5 first:mt-0 last:mb-0" : "my-3"} />;
    case "quote":
      return (
        <blockquote key={key} className={`${gap} border-l-[3px] ${compact ? "border-ink/20 pl-2.5 text-ink-2" : "border-ink pl-3.5 text-ink"}`}>
          {blocks(b.children, key)}
        </blockquote>
      );
    case "list": {
      const Tag = b.ordered ? "ol" : "ul";
      return (
        <Tag
          key={key}
          start={b.ordered && b.start !== 1 ? b.start : undefined}
          className={cn(listGap, b.ordered ? "list-decimal" : BULLETS[Math.min(depth, BULLETS.length - 1)], "space-y-0.5", compact ? "pl-5" : "pl-6")}
        >
          {b.items.map((it, j) => (
            <li key={j} className={it.checked !== null ? "list-none" : undefined}>
              {it.checked !== null && (
                <span aria-hidden className={cn("mr-1.5 -ml-0.5", it.checked ? "text-accent" : "text-ink-3")}>
                  {it.checked ? "☑" : "☐"}
                </span>
              )}
              {inline(it.content, `${key}-${j}`, ctx)}
              {blocks(it.children, `${key}-${j}`, depth + 1)}
            </li>
          ))}
        </Tag>
      );
    }
    case "table":
      return table(b, key, ctx);
  }
}

/** 解析结果缓存：聊天列表重渲染时同一条消息不必重复解析（AST 只读，可安全复用） */
const cache = new Map<string, MdBlock[]>();

function parseCached(source: string, streaming: boolean, images: boolean): MdBlock[] {
  const key = `${streaming ? 1 : 0}${images ? 1 : 0}${source}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const blocks = parseMarkdown(source, { streaming, images });
  if (cache.size >= 300) cache.delete(cache.keys().next().value!);
  cache.set(key, blocks);
  return blocks;
}

/**
 * 共享 Markdown 渲染（IM 聊天消息、AI 回复、AI Studio、工作台日报、文档内联 AI、公告）：解析见 `@/lib/simple-markdown`，
 * 全部用 React 节点输出，模型 / 用户写的 HTML 只会按文本显示。
 * compact 用于聊天气泡（字号与间距贴近普通消息）；streaming 表示内容仍在流式生成，末尾半截的表头、链接等先不显示原始标记；
 * autolink 识别正文里的 http(s) / mailto 地址与白名单内的站内路径（代码里不识别）；renderLink 可替换链接渲染（如 next/link）；
 * atoms 把正文中的原子占位符（如 @提及）渲染成组件。
 */
export function SimpleMarkdown({
  source,
  className,
  compact = false,
  streaming = false,
  autolink = true,
  renderLink,
  renderImage,
  renderText,
  atoms,
}: {
  source: string;
  className?: string;
  compact?: boolean;
  streaming?: boolean;
  autolink?: boolean;
  renderLink?: MarkdownLinkRenderer;
  renderImage?: MarkdownImageRenderer;
  renderText?: MarkdownTextRenderer;
  atoms?: MarkdownAtoms;
}) {
  const ctx: Ctx = { compact, autolink, atoms, renderLink, renderImage, renderText };
  return (
    <div className={cn(compact ? "break-words" : "text-[15px] leading-7 text-ink", className)}>
      {parseCached(source, streaming, Boolean(renderImage)).map((b, i) => block(b, `b${i}`, ctx))}
    </div>
  );
}
