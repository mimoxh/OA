import { redirect } from "next/navigation";
import { Bot } from "lucide-react";
import { can, requireUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import type { BotKind } from "@/lib/bots/bots-shared";
import { loadBotSettings } from "@/lib/bots/settings";
import { BOT_SETTINGS_LABEL, botSettingsHref, parseBotSettingsQuery } from "@/lib/bots/settings-shared";
import { getSyncKeyInfo, loadOrcaCatalogSettings } from "@/lib/im/orca-catalog-sync";
import { publicBaseUrl } from "@/lib/im/webhook-outbound";
import { getMemberOptions } from "@/lib/oa/server";
import { BotList } from "@/components/settings/bots/bot-list";
import { NewBotButton } from "@/components/settings/bots/new-bot-button";
import { OrcaCatalogButton } from "@/components/settings/orca-catalog-panel";
import { OrcaNodeAccessDialog } from "@/components/settings/orca-node-access-dialog";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { TabsNav } from "@/components/ui/tabs";

export const metadata = { title: BOT_SETTINGS_LABEL };

const KIND_TAB: Record<BotKind, string> = { webhook: "Webhook", ai: "AI Agent", orca: "Orca Bot" };

async function loadCatalog(isAdmin: boolean) {
  // Orca 模型目录只下发净化后的 DTO：敏感存量自定义模型 / 档位与原始敏感主机名零外露，计数按净化结果，删除改用不透明快照 id
  const [catalog, syncKey] = await Promise.all([loadOrcaCatalogSettings(db, { isAdmin }), isAdmin ? getSyncKeyInfo(db) : Promise.resolve(null)]);
  return { ...catalog, isAdmin, syncKey, fallbackBaseUrl: publicBaseUrl() };
}

export default async function BotSettingsPage({ searchParams }: PageProps<"/settings/bots">) {
  const user = await requireUser();
  const query = parseBotSettingsQuery(await searchParams);
  const { kinds, entries, agentForm, canPairOrcaNode } = await loadBotSettings(db, user);
  // 旧地址重定向过来时带着类型：缺的是哪个权限就提示哪个。Orca 区块不存在时不提示（对该用户来说没有这类机器人）
  if (query.kind === "webhook" && !kinds.includes("webhook")) redirect(`/forbidden?p=${encodeURIComponent("webhook:use")}`);
  if (query.kind === "ai" && !kinds.includes("ai")) redirect(`/forbidden?p=${encodeURIComponent("ai:use")}`);
  if (!kinds.length) redirect("/forbidden");

  const kind = query.kind && kinds.includes(query.kind) ? query.kind : null;
  const showCatalog = kinds.includes("webhook") && (kind === null || kind === "webhook");
  const ownsOrcaBot = entries.some((e) => e.kind === "orca" && e.orca.isOwner);
  const [catalog, grantMembers] = await Promise.all([showCatalog ? loadCatalog(can(user, "settings:orca_catalog")) : null, ownsOrcaBot ? getMemberOptions() : []]);
  const creatable = kinds.filter((k) => (kind === null || k === kind) && (k !== "orca" || canPairOrcaNode));
  const count = (k: BotKind) => entries.filter((e) => e.kind === k).length;

  return (
    <>
      <TopBar
        crumbs={[{ label: "设置", href: "/settings" }, { label: BOT_SETTINGS_LABEL }]}
        actions={
          <>
            {catalog && <OrcaCatalogButton {...catalog} />}
            {kind === "orca"
              ? canPairOrcaNode && <OrcaNodeAccessDialog triggerLabel="接入我的节点" />
              : creatable.length > 0 && (
                  <NewBotButton
                    key={kind ?? "all"}
                    kinds={creatable}
                    agentForm={agentForm}
                    autoOpen={query.create && creatable.includes(query.create) ? query.create : null}
                    presetProviderId={query.provider}
                  />
                )}
          </>
        }
      />
      <Page wide>
        <PageHeader icon={<Bot strokeWidth={1.75} />} title={BOT_SETTINGS_LABEL} description="你管理的机器人和对你开放的机器人都在这里。私有机器人的配置与密钥仅你本人可见，管理员也看不到。" />
        {kinds.length > 1 && (
          <TabsNav
            items={[
              { href: botSettingsHref(), label: "全部", exact: true, count: entries.length },
              ...kinds.map((k) => ({ href: botSettingsHref({ kind: k }), label: KIND_TAB[k], count: count(k) })),
            ]}
          />
        )}
        <BotList entries={entries} kind={kind} agentForm={agentForm} meId={user.id} grantMembers={grantMembers} initialBot={query.bot} initialTab={query.tab} />
      </Page>
    </>
  );
}
