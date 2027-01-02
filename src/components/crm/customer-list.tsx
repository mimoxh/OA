"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { Copy, ExternalLink, Eye, Link2, MessagesSquare, MoreHorizontal, Phone } from "lucide-react";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { MobileCard, MobileList } from "@/components/mobile/mobile-list";
import { ActionDropdownMenu, normalizeActionItems, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { UserChip } from "@/components/ui/avatar";
import { StatusBadge } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Table, TBody, TD, TEmpty, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { ListCells, ListHead } from "@/components/lists/list-cells";
import { copyWithToast } from "@/lib/clipboard";
import { formatRelative } from "@/lib/format";
import { CUSTOMER_LEVEL, CUSTOMER_STATUS } from "@/lib/labels";
import type { CustomerListRow } from "@/lib/lists/customers";
import type { ColumnState } from "@/lib/lists/define";
import { openBizGroup } from "@/app/(app)/messages/actions";

/** columns 只含正在显示的列 */
export function CustomerList({ rows, columns }: { rows: CustomerListRow[]; columns: ColumnState[] }) {
  const router = useRouter();
  const { run } = useAction();
  const [sheetCustomer, setSheetCustomer] = useState<CustomerListRow | null>(null);

  const getItems = (c: CustomerListRow): ActionMenuItem[] => {
    const href = `/crm/customers/${c.id}`;
    return [
      {
        key: "open",
        label: "打开详情",
        icon: <Eye />,
        href,
      },
      {
        key: "open-new-tab",
        label: "在新标签页打开",
        icon: <ExternalLink />,
        href,
        external: true,
        sheetVisible: false,
      },
      { kind: "separator", key: "sep-copy" },
      {
        key: "copy-code",
        label: `复制客户编码 (${c.code})`,
        icon: <Copy />,
        onSelect: () => void copyWithToast(c.code, `已复制客户编码 ${c.code}`, { label: "客户编码" }),
      },
      {
        key: "copy-phone",
        label: "复制电话",
        icon: <Phone />,
        hidden: !c.phone,
        onSelect: () => {
          if (c.phone) void copyWithToast(c.phone, "客户电话已复制", { label: "客户电话" });
        },
      },
      {
        key: "copy-link",
        label: "复制链接",
        icon: <Link2 />,
        onSelect: () => {
          const url = typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
          void copyWithToast(url, "客户链接已复制", { label: "客户链接" });
        },
      },
      { kind: "separator", key: "sep-group" },
      {
        key: "biz-group",
        label: "进入客户群",
        icon: <MessagesSquare />,
        onSelect: () =>
          void run(() => openBizGroup({ bizType: "customer", bizId: c.id }), {
            refresh: false,
            onSuccess: (res) => router.push(`/messages/${res.conversationId}`),
          }),
      },
    ];
  };

  const onContextMenuFor = (c: CustomerListRow) => (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const items = normalizeActionItems(getItems(c));
    if (!items.length) return;
    e.preventDefault();
    e.stopPropagation();
    openGlobalContextMenu({
      x: e.clientX,
      y: e.clientY,
      items,
      preventCloseAutoFocus: true,
    });
  };

  return (
    <>
      <MobileList empty="没有符合条件的客户">
        {rows.map((c) => (
          <MobileCard
            key={c.id}
            href={`/crm/customers/${c.id}`}
            title={c.name}
            badge={
              <>
                <StatusBadge map={CUSTOMER_STATUS} value={c.status} />
                <button
                  type="button"
                  aria-label={`客户「${c.name}」更多操作`}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setSheetCustomer(c);
                  }}
                  className="-mr-1 flex size-7 items-center justify-center rounded-md text-ink-3 active:bg-hover active:text-ink"
                >
                  <MoreHorizontal className="size-4" />
                </button>
              </>
            }
            subtitle={[c.code, c.industry].filter(Boolean).join(" · ")}
            meta={
              <>
                <UserChip name={c.owner?.name} color={c.owner?.avatarColor} />
                <StatusBadge map={CUSTOMER_LEVEL} value={c.level} />
                <span className="text-ink-3">{c.lastFollowUpAt ? `${formatRelative(c.lastFollowUpAt)}跟进` : "未跟进"}</span>
              </>
            }
            aside={<span className="text-[13px] font-normal text-ink-2">商机 {c.opportunityCount}</span>}
          />
        ))}
      </MobileList>

      <Table className="max-md:hidden">
        <THead>
          <TR>
            <ListHead columns={columns} />
            <TH className="w-8" />
          </TR>
        </THead>
        <TBody>
          {rows.length === 0 && <TEmpty colSpan={columns.length + 1}>没有符合条件的客户</TEmpty>}
          {rows.map((c) => (
            <TR key={c.id} data-customer-row={c.id} onContextMenu={onContextMenuFor(c)} className="group">
              <ListCells
                columns={columns}
                plain={(id) => c.extra[id] ?? "—"}
                cells={{
                  code: () => <TD className="font-mono text-xs text-ink-2">{c.code}</TD>,
                  name: () => (
                    <TD>
                      <Link href={`/crm/customers/${c.id}`} className="font-medium hover:text-accent hover:underline">
                        {c.name}
                      </Link>
                    </TD>
                  ),
                  industry: () => <TD className="text-ink-2">{c.industry ?? "—"}</TD>,
                  level: () => (
                    <TD>
                      <StatusBadge map={CUSTOMER_LEVEL} value={c.level} />
                    </TD>
                  ),
                  status: () => (
                    <TD>
                      <StatusBadge map={CUSTOMER_STATUS} value={c.status} />
                    </TD>
                  ),
                  owner: () => (
                    <TD>
                      <UserChip name={c.owner?.name} color={c.owner?.avatarColor} />
                    </TD>
                  ),
                  phone: () => <TD className="tabular-nums text-ink-2">{c.phone ?? "—"}</TD>,
                  opps: () => <TD className="text-right tabular-nums text-ink-2">{c.opportunityCount}</TD>,
                  last: () => (
                    <TD className="whitespace-nowrap text-ink-2">
                      {c.lastFollowUpAt ? formatRelative(c.lastFollowUpAt) : <span className="text-ink-3">未跟进</span>}
                    </TD>
                  ),
                }}
              />
              <TD className="text-right">
                <ActionDropdownMenu
                  items={() => getItems(c)}
                  align="end"
                  preventCloseAutoFocus
                  trigger={
                    <IconButton
                      aria-label={`客户「${c.name}」更多操作`}
                      className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                    >
                      <MoreHorizontal className="size-3.5" />
                    </IconButton>
                  }
                />
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>

      <ActionSheet
        open={sheetCustomer !== null}
        onOpenChange={(open) => {
          if (!open) setSheetCustomer(null);
        }}
        title={sheetCustomer ? `客户操作：${sheetCustomer.name}` : "客户操作"}
        actions={sheetCustomer ? toSheetActions(getItems(sheetCustomer), () => setSheetCustomer(null)).actions : []}
      />
    </>
  );
}
