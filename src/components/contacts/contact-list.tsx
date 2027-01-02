"use client";

import { useMemo, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bot, ChevronDown, ChevronRight, Mail, MessageSquare, Phone, Sparkles, Tag, Users, X } from "lucide-react";
import { RemarkDialog } from "@/components/im/remark-dialog";
import { ContextPanel } from "@/components/shell/context-panel";
import { CONTACTS_PANEL } from "@/components/shell/panel-specs";
import { normalizeActionItems, type ActionMenuItem } from "@/components/ui/action-menu";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { SearchInput } from "@/components/ui/common";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { EmptyState } from "@/components/ui/page";
import { SegmentedControl } from "@/components/ui/tabs";
import { BOT_KIND_BADGE, BOT_KIND_BADGE_COLOR } from "@/lib/bots/bots-shared";
import { copyWithToast } from "@/lib/clipboard";
import { groupContacts, type ContactGrouping } from "@/lib/contacts";
import { INDEX_LETTERS, letterAnchorId } from "@/lib/pinyin";
import { cn } from "@/lib/utils";
import { LetterIndex } from "./letter-index";
import { contactMessageHref, type ContactRow } from "./types";

const GROUPING_KEY = "oa.contacts.grouping";
const groupingListeners = new Set<() => void>();
let memoryGrouping: string | null = null;

const readGrouping = (): ContactGrouping => {
  try {
    memoryGrouping = window.localStorage.getItem(GROUPING_KEY) ?? memoryGrouping;
  } catch {
    // localStorage 不可用：本次打开期间记在内存里
  }
  return memoryGrouping === "letter" ? "letter" : "dept";
};

/** 分组方式记在本机，默认按部门 */
function useGrouping(): [ContactGrouping, (by: ContactGrouping) => void] {
  const by = useSyncExternalStore(
    (cb) => {
      groupingListeners.add(cb);
      return () => groupingListeners.delete(cb);
    },
    readGrouping,
    () => "dept" as const,
  );
  const set = (next: ContactGrouping) => {
    memoryGrouping = next;
    try {
      window.localStorage.setItem(GROUPING_KEY, next);
    } catch {
      // 同上
    }
    groupingListeners.forEach((cb) => cb());
  };
  return [by, set];
}

function Row({ row, href, active, anchor, onRemark }: { row: ContactRow; href: string; active: boolean; anchor?: string; onRemark: (() => void) | null }) {
  const shown = row.remark || row.name;
  const onContextMenu = (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const items: ActionMenuItem[] = [
      { key: "message", label: "发消息", icon: <MessageSquare />, href: contactMessageHref(row), hidden: !onRemark },
      { key: "remark", label: row.remark ? "修改备注" : "设置备注", icon: <Tag />, hidden: !onRemark, onSelect: () => onRemark?.() },
      { kind: "separator", key: "sep-copy", hidden: !row.email && !row.phone },
      { key: "copy-email", label: "复制邮箱", icon: <Mail />, hidden: !row.email, onSelect: () => void copyWithToast(row.email, "邮箱已复制", { label: "邮箱" }) },
      {
        key: "copy-phone",
        label: "复制电话",
        icon: <Phone />,
        hidden: !row.phone,
        onSelect: () => {
          if (row.phone) void copyWithToast(row.phone, "电话已复制", { label: "电话" });
        },
      },
    ];
    const normalized = normalizeActionItems(items);
    if (!normalized.length) return;
    e.preventDefault();
    e.stopPropagation();
    openGlobalContextMenu({ x: e.clientX, y: e.clientY, items: normalized, preventCloseAutoFocus: true });
  };

  return (
    <Link
      id={anchor}
      href={href}
      scroll={false}
      onContextMenu={onContextMenu}
      data-contact-id={row.id}
      data-contact-orca-bot={row.orcaBotId}
      aria-current={active ? "true" : undefined}
      className={cn(
        "flex min-w-0 scroll-mt-8 items-center gap-2.5 rounded-[8px] px-2 py-1.5 transition-colors duration-instant max-md:rounded-none max-md:py-2.5 max-md:pl-4 max-md:pr-7",
        active ? "bg-active" : "hover:bg-hover",
      )}
    >
      <Avatar name={shown} color={row.avatarColor} size={34} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[14px] font-medium text-ink" data-contact-name>
            {shown}
          </span>
          {row.botKind === "orca" ? (
            <Badge color="green">Orca</Badge>
          ) : (
            row.botKind && (
              <Badge color={BOT_KIND_BADGE_COLOR[row.botKind]}>
                {row.botKind === "webhook" ? <Bot className="mr-0.5 size-3" /> : <Sparkles className="mr-0.5 size-3" />}
                {BOT_KIND_BADGE[row.botKind]}
              </Badge>
            )
          )}
        </span>
        <span className="block truncate text-[12.5px] text-ink-3">{row.subtitle}</span>
      </span>
    </Link>
  );
}

/** 通讯录左栏：搜索 + 按部门 / 按字母分组的成员列表，可拖宽；手机上就是整页列表，右缘浮一条字母索引 */
export function ContactList({
  rows,
  meId,
  activeId,
  selected,
  query,
  deptFilter,
}: {
  rows: ContactRow[];
  meId: string;
  /** 右侧正在显示的人 */
  activeId: string | null;
  /** 地址里明确选了人：手机上此时显示资料、收起列表 */
  selected: boolean;
  /** 除 member 以外要保留的查询参数 */
  query: Record<string, string>;
  deptFilter: string | null;
}) {
  const router = useRouter();
  const [by, setBy] = useGrouping();
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [remarkFor, setRemarkFor] = useState<ContactRow | null>(null);
  const groups = useMemo(() => groupContacts(rows, by), [rows, by]);
  // 每个字母跳到列表里第一个这样的人（按字母分组时跳到组标题）；折叠起来的组不参与
  const anchors = useMemo(() => {
    const first = new Map<string, string>();
    for (const g of groups) if (!folded.has(g.key)) for (const r of g.rows) if (r.letter && !first.has(r.letter)) first.set(r.letter, r.id);
    return first;
  }, [groups, folded]);
  const allFolded = groups.length > 0 && groups.every((g) => folded.has(g.key));
  const href = (patch: Record<string, string>) => `/contacts?${new URLSearchParams({ ...query, ...patch })}`;

  const toggle = (key: string) =>
    setFolded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return (
    <div className={cn("contents", selected && "max-md:hidden")}>
      <ContextPanel
        resize={CONTACTS_PANEL}
        title={
          <span className="flex items-baseline gap-2">
            通讯录
            <span className="font-mono text-[12px] font-normal tabular-nums text-ink-3">{rows.length}</span>
          </span>
        }
        toolbar={
          <div className="space-y-2">
            <SearchInput placeholder="搜索姓名、备注、邮箱、电话" className="w-full" />
            <div className="flex items-center justify-between gap-2">
              <SegmentedControl
                ariaLabel="分组方式"
                value={by}
                onChange={(v) => setBy(v as ContactGrouping)}
                options={[
                  { value: "dept", label: "按部门" },
                  { value: "letter", label: "按字母" },
                ]}
              />
              <button
                type="button"
                onClick={() => setFolded(allFolded ? new Set() : new Set(groups.map((g) => g.key)))}
                disabled={!groups.length}
                className="shrink-0 rounded-[6px] px-1.5 py-1 text-[12.5px] text-ink-3 transition-colors duration-instant hover:bg-hover hover:text-ink disabled:opacity-45"
                data-contact-fold-all
              >
                {allFolded ? "全部展开" : "全部折叠"}
              </button>
            </div>
            {deptFilter && (
              <div className="flex min-w-0 items-center gap-1 text-[12.5px] text-ink-2">
                <span className="min-w-0 truncate">只看：{deptFilter}</span>
                <Link href={`/contacts${query.q ? `?q=${encodeURIComponent(query.q)}` : ""}`} aria-label="显示全部成员" className="shrink-0 rounded-[5px] p-0.5 text-ink-3 hover:text-ink">
                  <X className="size-3.5" />
                </Link>
              </div>
            )}
          </div>
        }
      >
        <div data-contact-list className="max-md:-mx-2">
          {groups.length === 0 ? (
            <EmptyState icon={<Users />} title="没有找到成员" description="换个搜索词试试。" />
          ) : (
            groups.map((g) => {
              const open = !folded.has(g.key);
              const letter = g.key.startsWith("letter-") ? g.title : null;
              return (
                <section key={g.key} data-contact-group={g.title} data-orca-contacts-group={g.key === "orca" ? "" : undefined} className="pb-1">
                  <button
                    type="button"
                    id={letter ? letterAnchorId(letter) : undefined}
                    aria-expanded={open}
                    onClick={() => toggle(g.key)}
                    className="sticky -top-2 z-10 flex h-8 w-full min-w-0 items-center gap-1 bg-panel-soft px-1.5 text-left text-[12.5px] font-semibold text-ink-2 max-md:bg-canvas max-md:pl-3.5 max-md:pr-7"
                  >
                    {open ? <ChevronDown className="size-3.5 shrink-0 text-ink-4" /> : <ChevronRight className="size-3.5 shrink-0 text-ink-4" />}
                    <span className="min-w-0 flex-1 truncate">{g.title}</span>
                    <span className="shrink-0 font-mono text-[12px] font-normal tabular-nums text-ink-3">{g.rows.length}</span>
                  </button>
                  {open &&
                    g.rows.map((r) => (
                      <Row
                        key={r.id}
                        row={r}
                        href={href({ member: r.id })}
                        active={r.id === activeId}
                        anchor={!letter && r.letter && anchors.get(r.letter) === r.id ? letterAnchorId(r.letter) : undefined}
                        onRemark={r.id === meId ? null : () => setRemarkFor(r)}
                      />
                    ))}
                </section>
              );
            })
          )}
        </div>
        <LetterIndex letters={INDEX_LETTERS} available={[...anchors.keys()]} />
      </ContextPanel>
      {remarkFor && (
        <RemarkDialog
          open
          onOpenChange={(next) => !next && setRemarkFor(null)}
          targetId={remarkFor.id}
          name={remarkFor.name}
          remark={remarkFor.remark}
          onSaved={() => router.refresh()}
        />
      )}
    </div>
  );
}
