import type { ReactNode } from "react";

type TextRenderer = (text: string, key: string) => ReactNode;

function inline(text: string, keyBase: string, renderText?: TextRenderer, compact = false): ReactNode[] {
  const out: ReactNode[] = [];
  const plain = (s: string, key: string) => (renderText ? renderText(s, key) : s);
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(plain(text.slice(last, m.index), `${keyBase}-t${i}`));
    const tok = m[0];
    const key = `${keyBase}-${i++}`;
    if (tok.startsWith("**")) out.push(<strong key={key} className="font-semibold">{plain(tok.slice(2, -2), `${key}-s`)}</strong>);
    else if (tok.startsWith("`"))
      out.push(
        <code key={key} className={`rounded bg-hover px-1 py-0.5 font-mono text-[0.9em] ${compact ? "text-ink" : "text-[#eb5757]"}`}>
          {tok.slice(1, -1)}
        </code>,
      );
    else {
      const [, label, href] = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok) ?? [];
      const safe = href && (/^https?:\/\//.test(href) || href.startsWith("/"));
      out.push(
        safe ? (
          <a key={key} href={href} className="text-accent underline underline-offset-2" target={href.startsWith("/") ? undefined : "_blank"} rel="noreferrer">
            {label}
          </a>
        ) : (
          tok
        ),
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(plain(text.slice(last), `${keyBase}-t${i}`));
  return out;
}

const FENCE = /^\s*```/;

/**
 * 轻量 Markdown：标题、列表、引用、分隔线、代码块、粗体、行内代码、链接；其他内容按段落与换行原样显示。
 * compact 用于聊天气泡（字号与间距贴近普通消息）；renderText 可替换纯文本片段的渲染（如自动识别链接）。
 */
export function SimpleMarkdown({ source, className, compact = false, renderText }: { source: string; className?: string; compact?: boolean; renderText?: TextRenderer }) {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  const il = (t: string, key: string) => inline(t, key, renderText, compact);
  const gap = compact ? "my-1 first:mt-0 last:mb-0" : "my-2";
  const listGap = compact ? "my-1 first:mt-0 last:mb-0" : "my-1.5";
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i];
    const key = `b${k++}`;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (FENCE.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i])) code.push(lines[i++]);
      i++;
      blocks.push(
        <pre key={key} className={`${gap} max-w-full overflow-x-auto whitespace-pre rounded-md bg-hover px-2.5 py-2 font-mono text-[12.5px] leading-snug text-ink`}>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = Math.min(h[1].length, 3);
      const cls = compact
        ? "mt-2 first:mt-0 text-[15px] font-semibold"
        : level === 1
          ? "mt-6 text-2xl font-bold"
          : level === 2
            ? "mt-5 text-xl font-semibold"
            : "mt-4 text-lg font-semibold";
      blocks.push(
        <div key={key} role="heading" aria-level={level + 1} className={`${cls} mb-1 text-ink`}>
          {il(h[2], key)}
        </div>,
      );
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      blocks.push(<hr key={key} className={compact ? "my-2 border-line" : "my-4 border-line"} />);
      i++;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*]\s+/, ""));
      blocks.push(
        <ul key={key} className={`${listGap} list-disc space-y-0.5 ${compact ? "pl-5" : "pl-6"}`}>
          {items.map((t, j) => (
            <li key={j}>{il(t, `${key}-${j}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+[.)]\s+/, ""));
      blocks.push(
        <ol key={key} className={`${listGap} list-decimal space-y-0.5 ${compact ? "pl-5" : "pl-6"}`}>
          {items.map((t, j) => (
            <li key={j}>{il(t, `${key}-${j}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }
    if (/^>\s?/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) items.push(lines[i++].replace(/^>\s?/, ""));
      blocks.push(
        <blockquote key={key} className={`${gap} border-l-[3px] ${compact ? "border-line-strong pl-2.5 text-ink-2" : "border-ink pl-3.5 text-ink"}`}>
          {items.map((t, j) => (
            <div key={j}>{il(t, `${key}-${j}`)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*([-*]|\d+[.)])\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i])
    )
      para.push(lines[i++]);
    blocks.push(
      <p key={key} className={gap}>
        {para.map((t, j) => (
          <span key={j}>
            {j > 0 && <br />}
            {il(t, `${key}-${j}`)}
          </span>
        ))}
      </p>,
    );
  }
  return <div className={`${compact ? "break-words" : "text-[15px] leading-7 text-ink"} ${className ?? ""}`}>{blocks}</div>;
}
