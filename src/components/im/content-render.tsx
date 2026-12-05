"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { AI_CHAT_COMMANDS, aiReplyAttrs, HERMES_UNSUPPORTED_COMMANDS, type AiReplyAttrs } from "@/lib/ai/shared";
import { useRemarks } from "./store";

type Node = { type?: string; text?: string; attrs?: { id?: string; label?: string }; content?: Node[] };

const URL_RE = /(https?:\/\/[^\s<>"'）】]+|(?<![\w/])\/[\w\-/?#=&%.]+)/g;

/** 和 AI 聊天时的 /new、/stop 等是命令，不是站内路径 */
const CHAT_COMMAND_PATHS = new Set([...AI_CHAT_COMMANDS.map((c) => `/${c.name}`), ...[...HERMES_UNSUPPORTED_COMMANDS].map((c) => `/${c}`)]);

/** 文本里的 URL / 站内路径转可点击链接 */
function Linkified({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(URL_RE)) {
    const raw = m[0];
    // 去掉常见尾随标点
    const trimmed = raw.replace(/[.,;:!?，。；：！？]+$/g, "");
    const idx = m.index ?? 0;
    if (idx > last) parts.push(text.slice(last, idx));
    const href = trimmed;
    if (CHAT_COMMAND_PATHS.has(href.toLowerCase())) {
      parts.push(trimmed);
    } else if (href.startsWith("http")) {
      let sameOrigin = false;
      try {
        sameOrigin = typeof window !== "undefined" && new URL(href).origin === window.location.origin;
      } catch {}
      parts.push(
        sameOrigin ? (
          <Link key={key++} href={new URL(href).pathname + new URL(href).search} className="text-accent hover:underline">
            {trimmed}
          </Link>
        ) : (
          <a key={key++} href={href} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
            {trimmed}
          </a>
        ),
      );
    } else {
      parts.push(
        <Link key={key++} href={href} className="text-accent hover:underline">
          {trimmed}
        </Link>,
      );
    }
    last = idx + raw.length - (raw.length - trimmed.length);
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

function docText(nodes: Node[]): string {
  return nodes.map((p) => (p.content ?? []).map((n) => (n.type === "text" ? (n.text ?? "") : n.type === "hardBreak" ? "\n" : "")).join("")).join("\n");
}

const linkify = (text: string, key: string) => <Linkified key={key} text={text} />;

/** 输入中：三个跳动的点，和普通联系人「正在输入」一致 */
function TypingDots() {
  return (
    <span className="inline-flex h-[1.2em] items-center gap-1 align-middle" role="status" aria-label="正在输入">
      {[0, 150, 300].map((d) => (
        <span key={d} className="size-1.5 animate-bounce rounded-full bg-ink-3" style={{ animationDelay: `${d}ms` }} />
      ))}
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
      {text ? <SimpleMarkdown source={text} compact renderText={linkify} streaming={!!attrs.pending} /> : attrs.pending ? <TypingDots /> : null}
    </div>
  );
}

/**
 * 服务端校验过的 Tiptap 文档渲染器（doc > paragraph* > text | hardBreak | mention）。
 * 不实例化编辑器；mention 命中自己或 all 时高亮。AI 回复（doc.attrs.format = markdown）按 Markdown 渲染。
 */
export function MessageContent({ content, meId }: { content: unknown; meId: string | null }) {
  // 提及节点里存的是发送时的原名；按当前用户自己的备注显示
  const remarks = useRemarks();
  const doc = content as { type?: string; content?: Node[] } | null;
  if (!doc || doc.type !== "doc" || !Array.isArray(doc.content)) return null;
  const ai = aiReplyAttrs(doc);
  if (ai) return <AiReplyContent attrs={ai} text={docText(doc.content)} />;
  return (
    <div className="whitespace-pre-wrap break-words">
      {doc.content.map((p, i) => {
        const children = (p.content ?? []).map((n, j) => {
          if (n.type === "text") return <Linkified key={j} text={n.text ?? ""} />;
          if (n.type === "hardBreak") return <br key={j} />;
          if (n.type === "mention") {
            const id = n.attrs?.id;
            const hit = id === "all" || id === meId;
            return (
              <span
                key={j}
                className={cn(
                  "doc-mention rounded px-0.5 font-medium text-accent",
                  hit && "bg-accent-soft",
                )}
              >
                @{(id && remarks[id]) || n.attrs?.label || "成员"}
              </span>
            );
          }
          return null;
        });
        return (
          <div key={i} className="min-h-[1.2em]">
            {children}
          </div>
        );
      })}
    </div>
  );
}
