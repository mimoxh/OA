/** 「设置 → 我的机器人」里的 Webhook 机器人：只按创建者加载；密钥类字段只给掩码，明文不出服务端 */
import "server-only";
import type { DbClient } from "@/lib/db";
import { listOwnedWebhookConnectors } from "./webhook-admin";
import { decryptOptional, decryptSecret, maskTokenPrefix, maskUrl, parseHeadersJson } from "./webhook-crypto";
import { normalizeTriggerMode, replyEndpoint } from "./webhook-outbound";
import { resolveRunMetadata, type ConnectorRunDefaults } from "./webhook-run-config";

export type WebhookLogRow = {
  id: string;
  direction: "OUTBOUND" | "INBOUND";
  event: string | null;
  status: "SUCCESS" | "FAILED";
  httpStatus: number | null;
  latencyMs: number | null;
  error: string | null;
  conversationId: string | null;
  createdAt: string;
};

export type WebhookBotRow = {
  id: string;
  botUserId: string;
  name: string;
  avatarColor: string;
  title: string | null;
  description: string | null;
  enabled: boolean;
  triggerMode: "mention_only" | "all";
  outboundUrlMasked: string;
  hasSecret: boolean;
  headerNames: string[];
  tokenPrefix: string;
  replyUrl: string;
  defaultAgent: string | null;
  defaultModel: string | null;
  defaultEffort: string | null;
  createdAt: string;
  logs: WebhookLogRow[];
};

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

export async function loadWebhookBotRows(client: DbClient, ownerId: string): Promise<WebhookBotRow[]> {
  const connectors = await listOwnedWebhookConnectors(client, ownerId);
  return connectors.map((c) => ({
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
}
