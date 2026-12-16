import "server-only";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { encryptSecret, generateInboundToken, parseHeadersJson, validateOutboundUrl } from "./webhook-crypto";
import { agentField, effortField, modelField } from "./webhook-run-config";

export const BOT_ROLE_KEY = "webhook_bot";
/** 非 bcrypt 格式，bcrypt.compare 恒为 false；登录入口另有 isBot 拦截 */
export const BOT_PASSWORD_HASH = "!webhook-bot:login-disabled";

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "颜色格式不正确");
const optionalText = (max: number, label: string) => z.string().trim().max(max, `${label}不能超过 ${max} 字`).optional();

const baseSchema = z.object({
  name: z.string().trim().min(1, "请填写机器人名称").max(30, "名称不能超过 30 字"),
  avatarColor: color,
  title: optionalText(30, "副标题"),
  description: optionalText(200, "简介"),
  triggerMode: z.enum(["mention_only", "all"]).default("mention_only"),
  /** 出站 metadata 默认值；空白归一化为 null，编辑时 undefined 表示不修改 */
  defaultAgent: agentField,
  defaultModel: modelField,
  defaultEffort: effortField,
});

export const createBotSchema = baseSchema.extend({
  outboundUrl: z.string().trim().min(1, "请填写 Outbound URL").max(2000, "Outbound URL 过长"),
  outboundSecret: z.string().max(500, "Secret 过长").optional(),
  outboundHeaders: z.string().max(10000, "自定义 Header 过长").optional(),
});

export const updateBotSchema = baseSchema.extend({
  id: z.string().min(1),
  /** 留空表示不修改 */
  outboundUrl: z.string().trim().max(2000, "Outbound URL 过长").optional(),
  outboundSecret: z.string().max(500, "Secret 过长").optional(),
  outboundHeaders: z.string().max(10000, "自定义 Header 过长").optional(),
  clearSecret: z.boolean().optional(),
  clearHeaders: z.boolean().optional(),
});

export type CreateBotInput = z.output<typeof createBotSchema>;
export type UpdateBotInput = z.output<typeof updateBotSchema>;

async function ensureBotRole(client: DbClient) {
  return client.role.upsert({
    where: { key: BOT_ROLE_KEY },
    create: { key: BOT_ROLE_KEY, name: "Webhook 机器人", description: "Webhook 机器人影子账号专用，无任何业务权限", permissions: "[]", permVersion: 2, system: true },
    update: {},
  });
}

function encryptHeaders(raw: string | undefined): string | null {
  const headers = parseHeadersJson(raw);
  return Object.keys(headers).length ? encryptSecret(JSON.stringify(headers)) : null;
}

/** 某用户可见的已启用私有 Webhook 机器人过滤条件（供通讯录 / 搜索 / IM 选人共用） */
export function visibleWebhookBotWhere(ownerId: string) {
  return {
    active: true,
    isBot: true,
    webhookConnector: { is: { enabled: true, createdById: ownerId } },
  } as const;
}

/** 查询当前用户自己创建的 Webhook 机器人及最近投递日志（严格按 createdById 隔离，超管同样隔离） */
export async function listOwnedWebhookConnectors(client: DbClient, ownerId: string) {
  return client.webhookConnector.findMany({
    where: { createdById: ownerId },
    orderBy: { createdAt: "asc" },
    include: {
      botUser: { select: { id: true, name: true, avatarColor: true, title: true, active: true } },
      logs: { orderBy: { createdAt: "desc" }, take: 15 },
    },
  });
}

/** 按创建者归属查询单个 Webhook 机器人及投递日志 */
export async function getOwnedWebhookConnector(client: DbClient, id: string, ownerId: string) {
  return client.webhookConnector.findFirst({
    where: { id, createdById: ownerId },
    include: {
      botUser: { select: { id: true, name: true, avatarColor: true, title: true, active: true } },
      logs: { orderBy: { createdAt: "desc" }, take: 15 },
    },
  });
}

/** 单事务创建 User(isBot) + WebhookConnector；强制写入 createdById，返回仅此一次可见的明文 Token */
export async function createWebhookBot(client: DbClient, actorId: string, v: CreateBotInput) {
  if (!actorId?.trim()) throw new Error("缺少创建者信息");
  const url = validateOutboundUrl(v.outboundUrl);
  const headers = encryptHeaders(v.outboundHeaders);
  const role = await ensureBotRole(client);
  const user = await client.user.create({
    data: {
      email: `bot-${randomBytes(8).toString("hex")}@webhook.bot.invalid`,
      name: v.name,
      passwordHash: BOT_PASSWORD_HASH,
      isBot: true,
      roleId: role.id,
      avatarColor: v.avatarColor,
      title: v.title || null,
    },
  });
  const token = generateInboundToken();
  const connector = await client.webhookConnector.create({
    data: {
      botUserId: user.id,
      description: v.description || null,
      outboundUrl: encryptSecret(url),
      outboundSecret: v.outboundSecret?.trim() ? encryptSecret(v.outboundSecret.trim()) : null,
      outboundHeaders: headers,
      triggerMode: v.triggerMode,
      defaultAgent: v.defaultAgent ?? null,
      defaultModel: v.defaultModel ?? null,
      defaultEffort: v.defaultEffort ?? null,
      inboundTokenHash: token.hash,
      inboundTokenPrefix: token.prefix,
      createdById: actorId,
    },
  });
  return { connectorId: connector.id, botUserId: user.id, token: token.token };
}

/** 严格归属校验：仅创建者本人可访问/操作（超级管理员亦无例外），不存在与越权返回同一提示避免探测 */
export async function requireOwnedConnector(client: DbClient, id: string, ownerId: string) {
  const c = await client.webhookConnector.findFirst({
    where: { id, createdById: ownerId },
    include: { botUser: { select: { name: true } } },
  });
  if (!c) throw new Error("Webhook 机器人不存在或无权访问");
  return c;
}

export async function updateWebhookBot(client: DbClient, ownerId: string, v: UpdateBotInput) {
  const c = await requireOwnedConnector(client, v.id, ownerId);
  const data: Record<string, unknown> = { description: v.description || null, triggerMode: v.triggerMode };
  if (v.defaultAgent !== undefined) data.defaultAgent = v.defaultAgent;
  if (v.defaultModel !== undefined) data.defaultModel = v.defaultModel;
  if (v.defaultEffort !== undefined) data.defaultEffort = v.defaultEffort;
  if (v.outboundUrl) data.outboundUrl = encryptSecret(validateOutboundUrl(v.outboundUrl));
  if (v.clearSecret) data.outboundSecret = null;
  else if (v.outboundSecret?.trim()) data.outboundSecret = encryptSecret(v.outboundSecret.trim());
  if (v.clearHeaders) data.outboundHeaders = null;
  else if (v.outboundHeaders?.trim()) data.outboundHeaders = encryptHeaders(v.outboundHeaders);
  await client.webhookConnector.update({ where: { id: c.id }, data });
  await client.user.update({
    where: { id: c.botUserId },
    data: { name: v.name, avatarColor: v.avatarColor, title: v.title || null },
  });
}

/** 启停联动：连接器 enabled 与影子账号 active 同步，停用后不再出现在通讯录/选人中 */
export async function setWebhookBotEnabled(client: DbClient, ownerId: string, id: string, enabled: boolean) {
  const c = await requireOwnedConnector(client, id, ownerId);
  await client.webhookConnector.update({ where: { id: c.id }, data: { enabled } });
  await client.user.update({ where: { id: c.botUserId }, data: { active: enabled } });
}

export async function rotateWebhookToken(client: DbClient, ownerId: string, id: string) {
  const c = await requireOwnedConnector(client, id, ownerId);
  const token = generateInboundToken();
  await client.webhookConnector.update({ where: { id: c.id }, data: { inboundTokenHash: token.hash, inboundTokenPrefix: token.prefix } });
  return { connectorId: c.id, botName: c.botUser.name, token: token.token };
}

/**
 * 删除连接器（级联删除投递日志）。影子账号保留为停用状态，
 * 使历史消息仍能显示机器人名称与头像。
 */
export async function deleteWebhookBot(client: DbClient, ownerId: string, id: string) {
  const c = await requireOwnedConnector(client, id, ownerId);
  await client.webhookConnector.delete({ where: { id: c.id } });
  await client.user.update({ where: { id: c.botUserId }, data: { active: false } });
  return { botUserId: c.botUserId };
}
