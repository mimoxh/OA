import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { OPPORTUNITY_STAGE } from "@/lib/labels";

export type OpportunityStageKey = keyof typeof OPPORTUNITY_STAGE;

export const OPPORTUNITY_STAGES = Object.keys(OPPORTUNITY_STAGE) as OpportunityStageKey[];

export type OpportunityMenuTarget = {
  id: string;
  name: string;
  stage: OpportunityStageKey;
  customer: { id: string; name: string };
};

export type OpportunityMenuHandlers = {
  onStageSelect: (stage: OpportunityStageKey) => void;
  onOpenBizGroup: () => void;
  onCopyLink: (href: string) => void;
};

export type OpportunityMenuIcons = {
  open?: ReactNode;
  openNewTab?: ReactNode;
  stage?: ReactNode;
  stageItem?: (stage: OpportunityStageKey) => ReactNode;
  customer?: ReactNode;
  bizGroup?: ReactNode;
  copyLink?: ReactNode;
};

export function opportunityDetailPath(id: string): string {
  return `/crm/opportunities/${id}`;
}

export function buildOpportunityMenuItems(
  opp: OpportunityMenuTarget,
  canWrite: boolean,
  handlers: OpportunityMenuHandlers,
  icons: OpportunityMenuIcons = {},
): ActionMenuItem[] {
  const href = opportunityDetailPath(opp.id);
  const items: ActionMenuItem[] = [
    {
      key: "open",
      label: "打开详情",
      icon: icons.open,
      href,
    },
    {
      key: "open-new-tab",
      label: "在新标签页打开",
      icon: icons.openNewTab,
      href,
      external: true,
      sheetVisible: false,
    },
  ];

  if (canWrite) {
    items.push(
      { kind: "separator", key: "sep-stage" },
      {
        kind: "sub",
        key: "stage",
        label: "阶段推进",
        icon: icons.stage,
        sheetVisible: false,
        children: OPPORTUNITY_STAGES.map((stage) => ({
          key: `stage-${stage}`,
          label: OPPORTUNITY_STAGE[stage].label,
          icon: icons.stageItem?.(stage),
          checked: opp.stage === stage,
          danger: stage === "LOST",
          onSelect: () => {
            if (opp.stage !== stage) {
              handlers.onStageSelect(stage);
            }
          },
        })),
      },
    );
  }

  items.push(
    { kind: "separator", key: "sep-rel" },
    {
      key: "customer",
      label: `打开关联客户（${opp.customer.name}）`,
      icon: icons.customer,
      href: `/crm/customers/${opp.customer.id}`,
    },
    {
      key: "biz-group",
      label: "进入商机群",
      icon: icons.bizGroup,
      onSelect: handlers.onOpenBizGroup,
    },
    { kind: "separator", key: "sep-copy" },
    {
      key: "copy-link",
      label: "复制链接",
      icon: icons.copyLink,
      onSelect: () => handlers.onCopyLink(href),
    },
  );

  return items;
}
