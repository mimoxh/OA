"use client";

import Link from "next/link";
import { cn } from "@/lib/utils";
import { SimpleMarkdown, type MarkdownAtoms, type MarkdownLinkRenderer } from "@/components/oa/markdown";
import { TaskFileLink } from "@/components/pms/task-file-link";
import { isTaskAttachmentFileUrl } from "@/lib/pms/task-attachment-types";
import { atomToken, stripAtomChars } from "@/lib/simple-markdown";
import { aiReplyAttrs, type AiReplyAttrs } from "@/lib/ai/shared";
import { useRemarks } from "./store";

type Node = { type?: string; text?: string; attrs?: { id?: string; label?: string }; content?: Node[] };
type Mention = { id?: string; label?: string };

/**
 * Tiptap 消息文档 → Markdown 源文：一个段落一行、hardBreak 换行（IM 里单个换行即换行）；
 * 提及节点换成原子占位符，由渲染器在正文里画成 @胶囊，在行内代码 / 代码块里只显示纯文字。
 */
export function docMarkdown(nodes: Node[]): { source: string; mentions: Mention[] } {
  const mentions: Mention[] = [];
  const source = nodes
    .map((p) =>
      (p.content ?? [])
        .map((n) => {
          if (n.type === "text") return stripAtomChars(n.text ?? "");
          if (n.type === "hardBreak") return "\n";
          if (n.type === "mention") return atomToken(mentions.push(n.attrs ?? {}) - 1);
          return "";
        })
        .join(""),
    )
    .join("\n");
  return { source, mentions };
}

/** 站内页面（含同源的完整地址）走客户端路由；任务附件显示成文件卡；接口地址与外部链接新窗口打开 */
const renderLink: MarkdownLinkRenderer = ({ href, children, key, className }) => {
  let internal = href.startsWith("/") ? href : null;
  if (!internal && /^https?:/i.test(href) && typeof window !== "undefined") {
    try {
      const url = new URL(href);
      if (url.origin === window.location.origin) internal = url.pathname + url.search + url.hash;
    } catch {}
  }
  if (internal && isTaskAttachmentFileUrl(internal)) {
    return (
      <TaskFileLink key={key} href={internal} className={className}>
        {children}
      </TaskFileLink>
    );
  }
  const api = !!internal?.startsWith("/api/");
  return internal && !api ? (
    <Link key={key} href={internal} className={className}>
      {children}
    </Link>
  ) : (
    <a key={key} href={href} target={api || /^https?:/i.test(href) ? "_blank" : undefined} rel="noopener noreferrer" className={className}>
      {children}
    </a>
  );
};

/** 输入中：极光流光扫字思考态 + 三点脉冲 */
function TypingDots() {
  return (
    <span className="inline-flex items-center gap-2 align-middle" role="status" aria-label="正在思考">
      <span className="inline-flex items-center gap-1" aria-hidden>
        {[0, 180, 360].map((d, idx) => (
          <span
            key={d}
            className={cn(
              "size-1.5 rounded-full animate-bot-dot",
              idx === 0 ? "bg-[var(--glow-1)]" : idx === 1 ? "bg-[var(--glow-2)]" : "bg-[var(--glow-3)]",
            )}
            style={{ animationDelay: `${d}ms` }}
          />
        ))}
      </span>
      <span className="oa-shimmer-text text-[13px] font-medium">正在思考…</span>
    </span>
  );
}

/** AI 机器人回复：工具进度行 + Markdown 正文（不渲染 HTML）；生成中且还没有正文时显示输入中动画 */
function AiReplyContent({ attrs, text }: { attrs: AiReplyAttrs; text: string }) {
  const progress = attrs.progress ?? [];
  return (
    <div className="min-w-0" data-ai-reply>
      {progress.length > 0 && (
        <div className={cn("space-y-0.5 text-[13px] leading-snug text-ink-3", (text || attrs.pending) && "mb-1.5")} data-ai-progress>
          {progress.map((line, i) => (
            <div key={i} className="break-words">
              {line}
            </div>
          ))}
        </div>
      )}
      {text ? <SimpleMarkdown source={text} compact renderLink={renderLink} streaming={!!attrs.pending} /> : attrs.pending ? <TypingDots /> : null}
    </div>
  );
}

/**
 * 服务端校验过的 Tiptap 文档渲染器（doc > paragraph* > text | hardBreak | mention），不实例化编辑器。
 * 所有文本消息（同事、Webhook / Orca 机器人、内置 AI 与 Hermes 回复）统一按 Markdown 渲染：
 * 单个换行保持换行；@提及在代码之外渲染为胶囊（命中自己或 all 时高亮），代码里的地址、路径与 @ 不做识别。
 */
export function MessageContent({ content, meId }: { content: unknown; meId: string | null }) {
  // 提及节点里存的是发送时的原名；按当前用户自己的备注显示
  const remarks = useRemarks();
  const doc = content as { type?: string; content?: Node[] } | null;
  if (!doc || doc.type !== "doc" || !Array.isArray(doc.content)) return null;
  const { source, mentions } = docMarkdown(doc.content);
  const ai = aiReplyAttrs(doc);
  if (ai) return <AiReplyContent attrs={ai} text={source} />;
  const name = (i: number) => {
    const m = mentions[i];
    return (m?.id && remarks[m.id]) || m?.label || "成员";
  };
  const atoms: MarkdownAtoms = {
    render: (i, key) => {
      const id = mentions[i]?.id;
      return (
        <span key={key} className={cn("doc-mention rounded px-0.5 font-medium text-accent", (id === "all" || id === meId) && "bg-accent-soft")}>
          @{name(i)}
        </span>
      );
    },
    text: (i) => `@${name(i)}`,
  };
  return <SimpleMarkdown source={source} compact renderLink={renderLink} atoms={atoms} />;
}
