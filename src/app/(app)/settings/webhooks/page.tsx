import { can, requirePermission } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { listOwnedWebhookConnectors } from "@/lib/im/webhook-admin";
import { decryptOptional, decryptSecret, maskTokenPrefix, maskUrl, parseHeadersJson } from "@/lib/im/webhook-crypto";
import { normalizeTriggerMode, publicBaseUrl, replyEndpoint } from "@/lib/im/webhook-outbound";
import { resolveRunMetadata, type ConnectorRunDefaults } from "@/lib/im/webhook-run-config";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { NewWebhookBotButton, WebhookBotList, type WebhookBotRow } from "@/components/settings/webhook-bots";
import { OrcaCatalogButton } from "@/components/settings/orca-catalog-panel";
import { getSyncKeyInfo, loadOrcaCatalogSettings } from "@/lib/im/orca-catalog-sync";

export const metadata = { title: "我的 Webhook 机器人" };

function safeMask(cipher: string): string {
  try {
    return maskUrl(decryptSecret(cipher));
  } catch {
    return "（无法解密，请重新填写）";
  }
}

function headerNames(cipher: string | null): string[] {
  try {
    return Object.keys(parseHeadersJson(decryptOptional(cipher)));
  } catch {
    return ["（无法解密）"];
  }
}

function runDefaults(c: ConnectorRunDefaults) {
  const m = resolveRunMetadata(c);
  return { defaultAgent: m.agent, defaultModel: m.model, defaultEffort: m.effort };
}

export default async function WebhooksPage() {
  const user = await requirePermission("webhook:use");
  const isAdmin = can(user, "settings:orca_catalog");
  // Orca 模型目录只下发净化后的 DTO：敏感存量自定义模型 / 档位与原始敏感主机名零外露，计数按净化结果，删除改用不透明快照 id
  const [connectors, catalog, syncKey] = await Promise.all([
    listOwnedWebhookConnectors(db, user.id),
    loadOrcaCatalogSettings(db, { isAdmin }),
    isAdmin ? getSyncKeyInfo(db) : Promise.resolve(null),
  ]);
  const rows: WebhookBotRow[] = connectors.map((c) => ({
    id: c.id,
    botUserId: c.botUserId,
    name: c.botUser.name,
    avatarColor: c.botUser.avatarColor,
    title: c.botUser.title,
    description: c.description,
    enabled: c.enabled && c.botUser.active,
    triggerMode: normalizeTriggerMode(c.triggerMode),
    outboundUrlMasked: safeMask(c.outboundUrl),
    hasSecret: !!c.outboundSecret,
    headerNames: headerNames(c.outboundHeaders),
    tokenPrefix: maskTokenPrefix(c.inboundTokenPrefix),
    replyUrl: replyEndpoint(c.id),
    ...runDefaults(c),
    createdAt: c.createdAt.toISOString(),
    logs: c.logs.map((l) => ({
      id: l.id,
      direction: l.direction === "INBOUND" ? "INBOUND" : "OUTBOUND",
      event: l.event,
      status: l.status === "SUCCESS" ? "SUCCESS" : "FAILED",
      httpStatus: l.httpStatus,
      latencyMs: l.latencyMs,
      error: l.error,
      conversationId: l.conversationId,
      createdAt: l.createdAt.toISOString(),
    })),
  }));

  return (
    <>
      <TopBar
        crumbs={[{ label: "设置", href: "/settings" }, { label: "我的 Webhook 机器人" }]}
        mobileTitle="Webhook 机器人"
        actions={
          <>
            <OrcaCatalogButton
              isAdmin={isAdmin}
              snapshots={catalog.snapshots}
              customModels={catalog.customModels}
              hiddenCustomModelIds={catalog.hiddenCustomModelIds}
              syncKey={syncKey}
              fallbackBaseUrl={publicBaseUrl()}
            />
            <NewWebhookBotButton />
          </>
        }
      />
      <Page wide>
        <PageHeader
          icon="🤖"
          title="我的 Webhook 机器人"
          description={`管理仅你自己可见与使用的私有 Webhook 机器人（如 Orca Bot）：单聊消息、群聊中 @ 它或回复它的消息会 POST 到 Outbound URL，外部服务再通过 Inbound Reply URL 回复。回调地址基于 ${publicBaseUrl()}（OA_PUBLIC_BASE_URL）。`}
        />
        <WebhookBotList bots={rows} />
      </Page>
    </>
  );
}
