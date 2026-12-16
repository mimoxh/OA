import "server-only";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { publish } from "@/lib/realtime/publish";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { conversationUserIds } from "./queries";
import { requireMember, sendBotReplyMessage } from "./service";
import {
  buildBotStatusUpsertEvent,
  clearBotWorkingStatusAndPublish,
  clearBotWorkingStatusInBuffer,
  upsertBotWorkingStatus,
} from "./webhook-bot-status";
import { clampBotStatusTtlSeconds } from "./webhook-bot-status-shared";
import { parseBearer, verifyInboundToken } from "./webhook-crypto";
import { writeDeliveryLog } from "./webhook-outbound";

const REF_TYPES = ["document", "approval", "customer", "opportunity", "sales", "purchase", "project", "transport", "event"] as const;

const safeLink = z
  .string()
  .max(2000)
  .refine((v) => (v.startsWith("/") && !v.startsWith("//")) || /^https?:\/\//i.test(v), "链接仅支持站内路径或 http(s) 地址");

const cardSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().max(2000).nullish(),
  link: safeLink.nullish(),
  ref: z.object({ type: z.enum(REF_TYPES), id: z.string().min(1).max(64) }).nullish(),
  fields: z.array(z.object({ label: z.string().max(50), value: z.string().max(500) })).max(20).optional(),
  status: z
    .object({ label: z.string().max(20), color: z.enum(["blue", "green", "red", "gray", "orange"]) })
    .nullish(),
});

export const replyBodySchema = z
  .object({
    conversationId: z.string().min(1).max(64),
    text: z.string().max(5000, "消息不能超过 5000 字").optional(),
    card: cardSchema.optional(),
    clientMsgId: z.string().min(1).max(64).optional(),
    replyToId: z.string().min(1).max(64).nullish(),
    threadRootId: z.string().min(1).max(64).nullish(),
  })
  .refine((v) => !!v.card || !!v.text?.trim(), { message: "text 与 card 至少提供一项" });

export const typingBodySchema = z.object({
  conversationId: z.string().min(1).max(64),
  threadRootId: z.string().min(1).max(64).nullish(),
  statusText: z.string().max(500).nullish(),
  active: z.boolean().optional(),
  ttlSeconds: z.number().finite().positive().optional(),
});

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

type AuthedConnector = { id: string; botUserId: string; botName: string; botAvatar: string; ownerId: string | null };

async function authenticate(
  connectorId: string,
  authorization: string | null,
): Promise<{ connector: AuthedConnector } | { response: Response }> {
  const token = parseBearer(authorization);
  const connector = connectorId
    ? await db.webhookConnector.findUnique({
        where: { id: connectorId },
        include: { botUser: { select: { id: true, name: true, avatarColor: true, active: true, isBot: true } } },
      })
    : null;
  // 连接器不存在与 Token 错误返回相同响应，避免探测
  if (!connector || !verifyInboundToken(token, connector.inboundTokenHash)) {
    return { response: json({ error: "Token 无效" }, 401) };
  }
  if (!connector.enabled || !connector.botUser.active || !connector.botUser.isBot) {
    return { response: json({ error: "Webhook 机器人已停用" }, 403) };
  }
  return {
    connector: {
      id: connector.id,
      botUserId: connector.botUserId,
      botName: connector.botUser.name,
      botAvatar: connector.botUser.avatarColor,
      ownerId: connector.createdById ?? null,
    },
  };
}

function errorStatus(msg: string) {
  if (msg.includes("不在该会话")) return 403;
  if (msg.includes("不存在")) return 404;
  return 400;
}

async function readJson(req: Request): Promise<unknown> {
  return req.json().catch(() => null);
}

/** POST /api/im/webhooks/[connectorId]/reply */
export async function handleWebhookReply(req: Request, connectorId: string): Promise<Response> {
  const auth = await authenticate(connectorId, req.headers.get("authorization"));
  if ("response" in auth) return auth.response;
  const { connector } = auth;
  const started = Date.now();

  const parsed = replyBodySchema.safeParse(await readJson(req));
  if (!parsed.success) {
    const error = parsed.error.issues[0]?.message ?? "参数无效";
    await writeDeliveryLog(db, { connectorId: connector.id, direction: "INBOUND", event: "reply", ok: false, httpStatus: 400, error });
    return json({ error }, 400);
  }
  const v = parsed.data;
  try {
    const { result, flush } = await withRealtimeBuffer(async () => {
      const res = await db.$transaction((tx) =>
        sendBotReplyMessage(tx, {
          conversationId: v.conversationId,
          botUserId: connector.botUserId,
          text: v.text ?? null,
          card: v.card ? { template: "generic", ...v.card } : null,
          clientMsgId: v.clientMsgId ?? null,
          replyToId: v.replyToId ?? null,
          threadRootId: v.threadRootId ?? null,
        }),
      );
      const ids = (await conversationUserIds(db, v.conversationId)).filter((id) => id !== connector.botUserId);
      clearBotWorkingStatusInBuffer({
        conversationId: v.conversationId,
        threadRootId: v.threadRootId ?? null,
        botUserId: connector.botUserId,
        recipientUserIds: ids,
        alwaysBroadcast: res.created,
      });
      return res;
    });
    await flush();
    await writeDeliveryLog(db, {
      connectorId: connector.id,
      direction: "INBOUND",
      event: "reply",
      conversationId: v.conversationId,
      messageId: result.message.id,
      ok: true,
      httpStatus: 200,
      latencyMs: Date.now() - started,
    });
    return json({
      ok: true,
      created: result.created,
      conversationId: v.conversationId,
      messageId: result.message.id,
      seq: result.message.seq,
    });
  } catch (e) {
    const internal = !(e instanceof Error) || e instanceof Prisma.PrismaClientKnownRequestError;
    if (internal) console.error("[webhook] 入站回复失败", e);
    const error = internal ? "服务器内部错误" : (e as Error).message;
    const status = internal ? 500 : errorStatus(error);
    await writeDeliveryLog(db, {
      connectorId: connector.id,
      direction: "INBOUND",
      event: "reply",
      conversationId: v.conversationId,
      ok: false,
      httpStatus: status,
      latencyMs: Date.now() - started,
      error,
    });
    return json({ error }, status);
  }
}

/** POST /api/im/webhooks/[connectorId]/typing —— 向会话其他成员广播「正在输入 / 正在思考」阶段状态或主动清除 */
export async function handleWebhookTyping(req: Request, connectorId: string): Promise<Response> {
  const auth = await authenticate(connectorId, req.headers.get("authorization"));
  if ("response" in auth) return auth.response;
  const { connector } = auth;
  const parsed = typingBodySchema.safeParse(await readJson(req));
  if (!parsed.success) return json({ error: parsed.error.issues[0]?.message ?? "参数无效" }, 400);
  const v = parsed.data;
  try {
    await requireMember(db, v.conversationId, connector.botUserId);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "你不在该会话中" }, 403);
  }
  const threadRootId = v.threadRootId ?? null;
  if (threadRootId) {
    const root = await db.message.findUnique({
      where: { id: threadRootId },
      select: { conversationId: true, threadRootId: true },
    });
    if (!root || root.conversationId !== v.conversationId || root.threadRootId) {
      return json({ error: "话题根消息不存在" }, 404);
    }
  }
  const ids = (await conversationUserIds(db, v.conversationId)).filter((id) => id !== connector.botUserId);
  if (v.active === false) {
    await clearBotWorkingStatusAndPublish({
      conversationId: v.conversationId,
      threadRootId,
      botUserId: connector.botUserId,
      recipientUserIds: ids,
      alwaysBroadcast: true,
    });
    return json({ ok: true, active: false });
  }
  const ttlSeconds = clampBotStatusTtlSeconds(v.ttlSeconds);
  const status = upsertBotWorkingStatus({
    conversationId: v.conversationId,
    threadRootId,
    botUserId: connector.botUserId,
    botName: connector.botName,
    botAvatar: connector.botAvatar,
    botOwnerId: connector.ownerId,
    state: "working",
    statusText: v.statusText,
    ttlSeconds,
    preserveStartedAt: true,
  });
  await publish([
    // 兼容旧版 typing 订阅者与既有测试；新版客户端消费 bot.status 并自动去重
    { userIds: ids, event: { type: "typing", conversationId: v.conversationId, userId: connector.botUserId } },
    { userIds: ids, event: buildBotStatusUpsertEvent(status) },
  ]);
  return json({
    ok: true,
    active: true,
    statusText: status.statusText,
    ttlSeconds,
    expiresAt: status.expiresAt,
  });
}
