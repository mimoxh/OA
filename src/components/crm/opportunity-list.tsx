"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { MoreHorizontal } from "lucide-react";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { ActionDropdownMenu, normalizeActionItems, toSheetActions } from "@/components/ui/action-menu";
import { UserChip } from "@/components/ui/avatar";
import { Dot, StatusBadge } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Table, TBody, TD, TEmpty, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { formatDate, formatMoney, formatRelative } from "@/lib/format";
import { OPPORTUNITY_STAGE } from "@/lib/labels";
import { cn } from "@/lib/utils";
import { changeOpportunityStage } from "@/app/(app)/crm/actions";
import { openBizGroup } from "@/app/(app)/messages/actions";
import { LostReasonDialog } from "./lost-reason-dialog";
import { OPPORTUNITY_MENU_ICONS } from "./opportunity-board";
import { buildOpportunityMenuItems, OPPORTUNITY_STAGES, type OpportunityStageKey } from "./opportunity-menu-model";

export type OpportunityListRow = {
  id: string;
  name: string;
  amount: number;
  stage: OpportunityStageKey;
  probability: number;
  expectedCloseDate: string | null;
  updatedAt: string;
  customer: { id: string; name: string };
  owner: { name: string; avatarColor: string } | null;
};

export function OpportunityList({ rows, canEdit }: { rows: OpportunityListRow[]; canEdit: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [lostFor, setLostFor] = useState<string | null>(null);
  const [sheetOpp, setSheetOpp] = useState<OpportunityListRow | null>(null);

  const changeStage = (id: string, stage: OpportunityStageKey, reason?: string) => {
    void run(() => changeOpportunityStage(id, stage, reason), {
      success: `已移动到「${OPPORTUNITY_STAGE[stage].label}」`,
      onSuccess: () => setLostFor(null),
    });
  };

  const selectStage = (id: string, stage: OpportunityStageKey) => {
    if (stage === "LOST") setLostFor(id);
    else changeStage(id, stage);
  };

  const getItems = (o: OpportunityListRow) =>
    buildOpportunityMenuItems(
      o,
      canEdit,
      {
        onStageSelect: (stage) => selectStage(o.id, stage),
        onOpenBizGroup: () =>
          void run(() => openBizGroup({ bizType: "opportunity", bizId: o.id }), {
            refresh: false,
            onSuccess: (res) => router.push(`/messages/${res.conversationId}`),
          }),
        onCopyLink: (href) => {
          const url = typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
          void copyWithToast(url, "商机链接已复制", { label: "商机链接" });
        },
      },
      OPPORTUNITY_MENU_ICONS,
    );

  const onContextMenuFor = (o: OpportunityListRow) => (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const items = normalizeActionItems(getItems(o));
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
      <MobileList empty="没有符合条件的商机">
        {rows.map((o) => (
          <MobileCard
            key={o.id}
            href={`/crm/opportunities/${o.id}`}
            title={o.name}
            badge={
              <>
                <StatusBadge map={OPPORTUNITY_STAGE} value={o.stage} />
                <button
                  type="button"
                  aria-label={`商机「${o.name}」更多操作`}
                  data-opp-more={o.id}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setSheetOpp(o);
                  }}
                  className="-mr-1 flex size-7 items-center justify-center rounded-md text-ink-3 active:bg-hover active:text-ink"
                >
                  <MoreHorizontal className="size-4" />
                </button>
              </>
            }
            subtitle={o.customer.name}
            meta={
              <>
                <UserChip name={o.owner?.name} color={o.owner?.avatarColor} />
                <MobileField label="预计">{formatDate(o.expectedCloseDate)}</MobileField>
                <span className="text-ink-3">赢率 {o.probability}%</span>
              </>
            }
            aside={formatMoney(o.amount)}
          />
        ))}
        {rows.length > 0 && (
          <li className="flex items-center justify-between px-1 pt-1 text-[13px] text-ink-2">
            <span>合计 {rows.length} 个</span>
            <span className="font-semibold tabular-nums text-ink">{formatMoney(rows.reduce((s, o) => s + o.amount, 0))}</span>
          </li>
        )}
      </MobileList>

      <Table className="max-md:hidden">
        <THead>
          <TR>
            <TH>商机</TH>
            <TH>客户</TH>
            <TH>阶段</TH>
            <TH className="text-right">金额</TH>
            <TH className="text-right">赢率</TH>
            <TH>预计成交</TH>
            <TH>负责人</TH>
            <TH>更新</TH>
            <TH className="w-8" />
          </TR>
        </THead>
        <TBody>
          {rows.length === 0 && <TEmpty colSpan={9}>没有符合条件的商机</TEmpty>}
          {rows.map((o) => (
            <TR key={o.id} data-opp-row={o.id} onContextMenu={onContextMenuFor(o)} className="group">
              <TD>
                <Link href={`/crm/opportunities/${o.id}`} className="font-medium hover:text-accent hover:underline">
                  {o.name}
                </Link>
              </TD>
              <TD>
                <Link href={`/crm/customers/${o.customer.id}`} className="text-ink-2 hover:text-accent">
                  {o.customer.name}
                </Link>
              </TD>
              <TD>
                <StatusBadge map={OPPORTUNITY_STAGE} value={o.stage} />
              </TD>
              <TD className="text-right tabular-nums">{formatMoney(o.amount)}</TD>
              <TD className="text-right tabular-nums text-ink-2">{o.probability}%</TD>
              <TD className="text-ink-2">{formatDate(o.expectedCloseDate)}</TD>
              <TD>
                <UserChip name={o.owner?.name} color={o.owner?.avatarColor} />
              </TD>
              <TD className="whitespace-nowrap text-ink-3">{formatRelative(o.updatedAt)}</TD>
              <TD className="text-right">
                <ActionDropdownMenu
                  items={() => getItems(o)}
                  align="end"
                  preventCloseAutoFocus
                  trigger={
                    <IconButton
                      aria-label={`商机「${o.name}」更多操作`}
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
        {rows.length > 0 && (
          <tfoot>
            <tr className="text-sm">
              <td colSpan={3} className="py-2 text-ink-2">
                合计 {rows.length} 个
              </td>
              <td className="py-2 pr-2 text-right font-semibold tabular-nums">{formatMoney(rows.reduce((s, o) => s + o.amount, 0))}</td>
              <td colSpan={5} />
            </tr>
          </tfoot>
        )}
      </Table>

      <LostReasonDialog
        open={!!lostFor}
        pending={pending}
        onOpenChange={(v) => !v && setLostFor(null)}
        onConfirm={(reason) => lostFor && changeStage(lostFor, "LOST", reason)}
      />

      <ActionSheet
        open={sheetOpp !== null}
        onOpenChange={(open) => {
          if (!open) setSheetOpp(null);
        }}
        title={sheetOpp ? `商机操作：${sheetOpp.name}` : "商机操作"}
        header={
          sheetOpp ? (
            <div className="space-y-2.5">
              <div className="text-sm font-medium text-ink">{sheetOpp.name}</div>
              {canEdit && (
                <div className="flex flex-wrap gap-1.5">
                  {OPPORTUNITY_STAGES.map((st) => {
                    const active = sheetOpp.stage === st;
                    return (
                      <button
                        key={st}
                        type="button"
                        onClick={() => {
                          const target = sheetOpp;
                          setSheetOpp(null);
                          if (target.stage !== st) selectStage(target.id, st);
                        }}
                        className={cn(
                          "inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs",
                          active
                            ? "border-accent bg-accent-soft font-medium text-accent"
                            : st === "LOST"
                              ? "border-line bg-sidebar text-danger active:bg-hover"
                              : "border-line bg-sidebar text-ink-2 active:bg-hover",
                        )}
                      >
                        <Dot color={OPPORTUNITY_STAGE[st].color} />
                        {OPPORTUNITY_STAGE[st].label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : undefined
        }
        actions={sheetOpp ? toSheetActions(getItems(sheetOpp), () => setSheetOpp(null)).actions : []}
      />
    </>
  );
}
