"use client";

import { useEffect, useState } from "react";
import { Bot, ChevronRight, Server, Sparkles } from "lucide-react";
import { AgentProviderGuide } from "@/components/settings/ai-agent-guide";
import { ProactiveBadge } from "@/components/settings/ai-agent-proactive";
import { AgentSwitchNotice } from "@/components/settings/ai-settings";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState, Section } from "@/components/ui/page";
import { BOT_KIND_BADGE, type BotKind } from "@/lib/bots/bots-shared";
import type { AgentFormData } from "@/lib/bots/settings";
import { BOT_SECTION_LABEL, type BotDetailTab, type BotEntry, type BotSection } from "@/lib/bots/settings-shared";
import { formatDateTime } from "@/lib/format";
import type { MemberOption } from "@/lib/oa/types";
import { BotDrawer } from "./bot-drawer";
import { BotStatus } from "./bot-status";

function BotRow({ entry, onOpen }: { entry: BotEntry; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-instant hover:bg-hover max-md:px-3"
      data-bot-row={entry.botUserId}
      data-bot-kind={entry.kind}
    >
      <Avatar name={entry.name} color={entry.avatarColor} size={36} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14.5px] font-medium text-ink">{entry.name}</span>
        <span className="block truncate text-[12.5px] text-ink-3">
          <span className="md:hidden">
            {BOT_KIND_BADGE[entry.badge]}
            {entry.subtitle && " · "}
          </span>
          {entry.subtitle || <span className="max-md:hidden">—</span>}
        </span>
      </span>
      {entry.kind === "ai" && (
        <span className="flex shrink-0 items-center gap-3 max-lg:hidden">
          {entry.agent.needsProviderSwitch && <Badge color="orange">需切换模型服务</Badge>}
          <ProactiveBadge summary={entry.proactive} />
        </span>
      )}
      <span className="w-20 shrink-0 text-[13px] text-ink-2 max-md:hidden">{BOT_KIND_BADGE[entry.badge]}</span>
      <span className="w-20 shrink-0 max-md:w-auto">
        <BotStatus entry={entry} />
      </span>
      <span className="w-36 shrink-0 text-right font-mono text-[12.5px] tabular-nums text-ink-4 max-lg:hidden" title="最近活动">
        {entry.lastActiveAt ? formatDateTime(entry.lastActiveAt) : "—"}
      </span>
      <ChevronRight className="size-4 shrink-0 text-ink-4" />
    </button>
  );
}

function Empty({ kind, agentForm }: { kind: BotKind | null; agentForm: AgentFormData | null }) {
  if (kind === "webhook") return <EmptyState icon={<Bot />} title="还没有我的 Webhook 机器人" description="点击右上角「新建机器人」，把外部服务接入为仅你可见的私有联系人。" />;
  if (kind === "ai") {
    return agentForm && !agentForm.providerOptions.length ? (
      <AgentProviderGuide canManageShared={agentForm.canManageShared} />
    ) : (
      <EmptyState icon={<Sparkles />} title="还没有我的 Agent" description="点击右上角「新建机器人」，创建仅你可见的 AI 助手。" />
    );
  }
  if (kind === "orca") return <EmptyState icon={<Server />} title="还没有我的 Orca Bot" description="接入自己的节点后，节点上的 Bot 会自动同步到这里。" />;
  return <EmptyState icon={<Bot />} title="还没有机器人" description="点击右上角「新建机器人」，选择类型后创建。" />;
}

const SECTIONS: readonly BotSection[] = ["mine", "shared", "available"];

export function BotList({
  entries,
  kind,
  agentForm,
  meId,
  grantMembers,
  initialBot,
  initialTab,
}: {
  /** 当前用户能看到的全部机器人；kind 只影响列表显示哪些 */
  entries: BotEntry[];
  kind: BotKind | null;
  agentForm: AgentFormData | null;
  meId: string;
  /** 只有拥有 Orca Bot 时才加载 */
  grantMembers: MemberOption[];
  /** 深链（?bot=&tab=）直接打开的机器人 */
  initialBot: string | null;
  initialTab: BotDetailTab | null;
}) {
  const [opened, setOpened] = useState<{ id: string; tab: BotDetailTab | null } | null>(initialBot ? { id: initialBot, tab: initialTab } : null);
  // 停留在本页时又点了另一条深链：跟着打开；参数随后从地址栏去掉，刷新与操作后的重新加载不会再次弹出
  const [seen, setSeen] = useState(initialBot);
  if (seen !== initialBot) {
    setSeen(initialBot);
    if (initialBot) setOpened({ id: initialBot, tab: initialTab });
  }
  useEffect(() => {
    if (!initialBot) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("bot");
    url.searchParams.delete("tab");
    window.history.replaceState(null, "", url.pathname + url.search);
  }, [initialBot]);

  const shown = kind ? entries.filter((e) => e.kind === kind) : entries;
  const needsSwitch = shown.filter((e) => e.kind === "ai" && e.section === "mine" && e.agent.needsProviderSwitch).length;
  const current = opened && entries.find((e) => e.botUserId === opened.id);
  return (
    <>
      {needsSwitch > 0 && <AgentSwitchNotice count={needsSwitch} hasProvider={!!agentForm?.providerOptions.length} />}
      {SECTIONS.map((section) => {
        const rows = shown.filter((e) => e.section === section);
        if (!rows.length && section !== "mine") return null;
        return (
          <Section key={section} title={BOT_SECTION_LABEL[section]}>
            {rows.length ? (
              <div className="divide-y divide-line overflow-clip rounded-[10px] border border-line" data-bot-section={section}>
                {rows.map((e) => (
                  <BotRow key={e.botUserId} entry={e} onOpen={() => setOpened({ id: e.botUserId, tab: null })} />
                ))}
              </div>
            ) : (
              <Empty kind={kind} agentForm={agentForm} />
            )}
          </Section>
        );
      })}
      <Dialog open={!!current} onOpenChange={(o) => !o && setOpened(null)}>
        {opened && current && (
          <BotDrawer
            entry={current}
            tab={opened.tab}
            onTabChange={(tab) => setOpened({ id: opened.id, tab })}
            agentForm={agentForm}
            meId={meId}
            grantMembers={grantMembers}
          />
        )}
      </Dialog>
    </>
  );
}
