"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Globe, Search, Send } from "lucide-react";
import { toast } from "sonner";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { BIZ_META } from "@/lib/im/biz-meta";
import type { ConversationDTO } from "@/lib/im/types";
import { cn } from "@/lib/utils";
import { shareWebLinkToChat } from "@/app/(app)/messages/actions";
import { ConvAvatar } from "@/components/im/conversation-list";
import { convTitle, displayName, useRemarks } from "@/components/im/store";
import { WebFavicon } from "./web-favicon";

type ShareUser = { id: string; name: string; avatarColor: string; title: string | null; department: string | null };
type Target = { kind: "conv"; id: string; label: string } | { kind: "user"; id: string; label: string };

/** 复用 IM 分享目标选择交互，将内置浏览器当前网页链接与标题发送到任意会话或同事 */
export function ShareWebDialog({
  open,
  onOpenChange,
  url,
  title,
  faviconUrl,
  onJumpConversation,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  url: string;
  title: string;
  faviconUrl?: string | null;
  onJumpConversation?: () => void;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [loading, setLoading] = useState(false);
  const [convs, setConvs] = useState<ConversationDTO[]>([]);
  const [users, setUsers] = useState<ShareUser[]>([]);
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Target | null>(null);
  const [note, setNote] = useState("");
  const remarks = useRemarks();

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    fetch("/api/im/share-targets", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d: { conversations: ConversationDTO[]; users: ShareUser[] }) => {
        if (cancelled) return;
        setConvs(d.conversations ?? []);
        setUsers(d.users ?? []);
      })
      .catch(() => {
        if (!cancelled) toast.error("加载会话列表失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const directPeerIds = useMemo(() => new Set(convs.filter((c) => c.type === "DIRECT" && c.peerId).map((c) => c.peerId!)), [convs]);

  const filteredConvs = useMemo(() => {
    const k = q.trim().toLowerCase();
    if (!k) return convs;
    return convs.filter((c) => c.name.toLowerCase().includes(k) || convTitle(c).toLowerCase().includes(k));
  }, [convs, q]);

  const filteredUsers = useMemo(() => {
    const k = q.trim().toLowerCase();
    const base = k ? users : users.filter((u) => !directPeerIds.has(u.id));
    if (!k) return base;
    return base.filter(
      (u) =>
        u.name.toLowerCase().includes(k) ||
        (remarks[u.id] ?? "").toLowerCase().includes(k) ||
        (u.title ?? "").toLowerCase().includes(k) ||
        (u.department ?? "").toLowerCase().includes(k),
    );
  }, [users, directPeerIds, q, remarks]);

  const close = () => {
    onOpenChange(false);
    setQ("");
    setSelected(null);
    setNote("");
  };

  const submit = () => {
    if (!selected) return;
    run(
      () =>
        shareWebLinkToChat({
          conversationId: selected.kind === "conv" ? selected.id : undefined,
          targetUserId: selected.kind === "user" ? selected.id : undefined,
          url,
          title,
          note: note.trim() || undefined,
        }),
      {
        refresh: false,
        onSuccess: (res) => {
          const targetLabel = selected.label;
          close();
          toast.success(`已分享网页到「${targetLabel}」`, {
            action: {
              label: "查看会话",
              onClick: () => {
                onJumpConversation?.();
                router.push(`/messages/${res.conversationId}`);
              },
            },
          });
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent
        size="md"
        title="分享网页到会话"
        footer={
          <>
            <Button onClick={close}>取消</Button>
            <Button variant="primary" loading={pending} disabled={!selected} onClick={submit}>
              <Send className="size-3.5" />
              发送
            </Button>
          </>
        }
      >
        <div className="space-y-3 pb-1">
          <div className="flex items-start gap-2.5 rounded-md border border-line bg-sidebar px-3 py-2">
            <WebFavicon url={url} faviconUrl={faviconUrl} size={22} className="mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-tag-blue px-1.5 py-0.5 text-[10px] font-medium text-tag-blue-ink">
                  <Globe className="size-2.5" />
                  网页
                </span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{title}</span>
              </div>
              <div className="mt-0.5 truncate text-xs text-ink-3">{url}</div>
            </div>
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索会话、群聊或同事…" data-form-ignore
              className="h-8 w-full rounded-md border border-line-strong bg-canvas pl-8 pr-2.5 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
            />
          </div>

          <div className="max-h-60 overflow-y-auto rounded-md border border-line" data-form-value={selected?.id ?? ""}>
            {loading ? (
              <div className="py-8 text-center text-xs text-ink-3">加载中…</div>
            ) : !filteredConvs.length && !filteredUsers.length ? (
              <div className="py-8 text-center text-xs text-ink-3">没有匹配的会话或同事</div>
            ) : (
              <div className="divide-y divide-line/60">
                {filteredConvs.length > 0 && (
                  <div className="p-1">
                    <div className="px-2 py-1 text-[11px] font-medium text-ink-3">最近会话</div>
                    {filteredConvs.map((c) => {
                      const active = selected?.kind === "conv" && selected.id === c.id;
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => setSelected({ kind: "conv", id: c.id, label: convTitle(c) })}
                          className={cn(
                            "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors duration-instant",
                            active ? "bg-accent-soft" : "hover:bg-hover",
                          )}
                        >
                          <ConvAvatar conv={c} size={28} />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-ink">{convTitle(c)}</span>
                              {c.bizType && (
                                <span className="shrink-0 rounded bg-tag-blue px-1 py-px text-[10px] text-tag-blue-ink">
                                  {BIZ_META[c.bizType].tag}
                                </span>
                              )}
                            </span>
                            <span className="block text-[11px] text-ink-3">
                              {c.type === "GROUP" ? `${c.memberCount} 人群聊` : "单聊"}
                            </span>
                          </span>
                          {active && <Check className="size-4 shrink-0 text-accent" />}
                        </button>
                      );
                    })}
                  </div>
                )}
                {filteredUsers.length > 0 && (
                  <div className="p-1">
                    <div className="px-2 py-1 text-[11px] font-medium text-ink-3">同事</div>
                    {filteredUsers.map((u) => {
                      const active = selected?.kind === "user" && selected.id === u.id;
                      return (
                        <button
                          key={u.id}
                          type="button"
                          onClick={() => setSelected({ kind: "user", id: u.id, label: displayName(remarks, u.id, u.name) })}
                          className={cn(
                            "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors duration-instant",
                            active ? "bg-accent-soft" : "hover:bg-hover",
                          )}
                        >
                          <Avatar name={displayName(remarks, u.id, u.name)} color={u.avatarColor} size={28} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium text-ink">{displayName(remarks, u.id, u.name)}</span>
                            {(u.department || u.title) && (
                              <span className="block truncate text-[11px] text-ink-3">
                                {[u.department, u.title].filter(Boolean).join(" · ")}
                              </span>
                            )}
                          </span>
                          {active && <Check className="size-4 shrink-0 text-accent" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            maxLength={1000}
            placeholder="给对方留句话（可选）…"
            className="w-full resize-none rounded-md border border-line-strong px-2.5 py-2 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
