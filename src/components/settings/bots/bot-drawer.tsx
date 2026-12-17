"use client";

import Link from "next/link";
import { MessageSquare } from "lucide-react";
import { BOT_GRANT_HINT, BotGrantPanel } from "@/components/orca/bot-grant-dialog";
import { BotModelSwitcher } from "@/components/orca/chat/bot-model-switcher";
import { ProactivePanel } from "@/components/settings/ai-agent-proactive";
import { AgentActions, AgentPanel } from "@/components/settings/ai-settings";
import { WebhookBotActions, WebhookBotPanel } from "@/components/settings/webhook-bots";
import { Avatar } from "@/components/ui/avatar";
import { LinkButton } from "@/components/ui/button";
import { DrawerContent } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/tabs";
import { BOT_KIND_TITLE } from "@/lib/bots/bots-shared";
import type { AgentFormData } from "@/lib/bots/settings";
import { BOT_DETAIL_TAB_LABEL, botDetailTabs, type BotDetailTab, type BotEntry, type OrcaBotSettings } from "@/lib/bots/settings-shared";
import type { MemberOption } from "@/lib/oa/types";
import { BotStatus } from "./bot-status";

function OrcaPanel({ orca, tab, meId, grantMembers }: { orca: OrcaBotSettings; tab: BotDetailTab; meId: string; grantMembers: MemberOption[] }) {
  if (tab === "grant") {
    return (
      <>
        <p className="mb-2 text-[13px] leading-relaxed text-ink-3">{BOT_GRANT_HINT}</p>
        <BotGrantPanel botId={orca.botId} ownerUserId={meId} members={grantMembers} />
      </>
    );
  }
  if (tab === "run") {
    return (
      <>
        <p className="mb-3 text-[13px] leading-relaxed text-ink-3">基座、模型与思考强度对这个 Bot 的所有会话生效；切换由 Bot 所在节点执行，节点离线时排队等待。</p>
        <BotModelSwitcher botId={orca.botId} />
      </>
    );
  }
  return (
    <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 text-[13px]">
      <dt className="text-ink-3">所在主机</dt>
      <dd className="min-w-0 break-words text-ink-2">{orca.hostName ?? "—"}</dd>
      <dt className="text-ink-3">专长</dt>
      <dd className="min-w-0 break-words text-ink-2">{orca.specialty ?? "—"}</dd>
      <dt className="text-ink-3">所有者</dt>
      <dd className="min-w-0 break-words text-ink-2">{orca.isOwner ? "你" : (orca.ownerName ?? "—")}</dd>
      <dt className="text-ink-3">名称与人设</dt>
      <dd className="min-w-0 break-words text-ink-2">在 Orca 中修改，随节点同步</dd>
    </dl>
  );
}

function Panel({ entry, tab, agentForm, meId, grantMembers }: { entry: BotEntry; tab: BotDetailTab; agentForm: AgentFormData | null; meId: string; grantMembers: MemberOption[] }) {
  if (entry.kind === "webhook") return <WebhookBotPanel bot={entry.webhook} tab={tab} />;
  if (entry.kind === "orca") return <OrcaPanel orca={entry.orca} tab={tab} meId={meId} grantMembers={grantMembers} />;
  if (tab !== "proactive") return agentForm && <AgentPanel agent={entry.agent} data={agentForm} tab={tab} />;
  if (entry.agent.providerKind !== "HERMES") return <ProactivePanel agentId={entry.agent.id} agentName={entry.name} />;
  return (
    <p className="text-[13px] leading-relaxed text-ink-2" data-hermes-proactive-hint>
      Hermes 助手的主动推送按 profile 配置：请到{" "}
      <Link href="/settings/ai?tab=mcp" className="text-link hover:underline">
        AI 模型服务 → Hermes 接入
      </Link>{" "}
      开启，并选择用哪个助手发言。
    </p>
  );
}

/** 机器人详情：页签由 botDetailTabs 按类型与能力决定；只读的机器人没有编辑 / 停用 / 删除 */
export function BotDrawer({
  entry,
  tab,
  onTabChange,
  agentForm,
  meId,
  grantMembers,
}: {
  entry: BotEntry;
  tab: BotDetailTab | null;
  onTabChange: (tab: BotDetailTab) => void;
  agentForm: AgentFormData | null;
  meId: string;
  grantMembers: MemberOption[];
}) {
  const tabs = botDetailTabs(entry);
  const active = tab && tabs.includes(tab) ? tab : tabs[0];
  return (
    <DrawerContent
      title={entry.name}
      description={`${BOT_KIND_TITLE[entry.badge]}的详情与设置`}
      header={
        <div className="flex items-center gap-3" data-bot-drawer={entry.botUserId}>
          <Avatar name={entry.name} color={entry.avatarColor} size={40} />
          <div className="min-w-0">
            <div className="truncate text-[17px] font-semibold tracking-[-0.015em] text-ink">{entry.name}</div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-3">
              <span>{BOT_KIND_TITLE[entry.badge]}</span>
              <BotStatus entry={entry} />
            </div>
          </div>
        </div>
      }
      toolbar={
        tabs.length > 1 && (
          <SegmentedControl ariaLabel="机器人设置" value={active} onChange={onTabChange} options={tabs.map((value) => ({ value, label: BOT_DETAIL_TAB_LABEL[value] }))} />
        )
      }
      footer={
        <>
          {entry.kind === "webhook" && <WebhookBotActions bot={entry.webhook} />}
          {entry.kind === "ai" && entry.manageable && agentForm && <AgentActions agent={entry.agent} data={agentForm} />}
          <span className="flex-1" />
          {entry.enabled && (
            <LinkButton href={`/messages?to=${entry.botUserId}`}>
              <MessageSquare className="size-3.5" />
              发消息
            </LinkButton>
          )}
        </>
      }
    >
      <Panel key={`${entry.botUserId}:${active}`} entry={entry} tab={active} agentForm={agentForm} meId={meId} grantMembers={grantMembers} />
    </DrawerContent>
  );
}
