import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createGroup, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { createWebhookBot, setWebhookBotEnabled } from "@/lib/im/webhook-admin";
import { handleWebhookReply, handleWebhookTyping } from "@/lib/im/webhook-inbound";
import { dispatchMessageWebhooks, pingConnector } from "@/lib/im/webhook-outbound";
import {
  clearBotWorkingStatusAndPublish,
  listActiveBotStatusesForConversation,
  listActiveBotStatusesForConversations,
  resetBotStatusStoreForTest,
  upsertBotWorkingStatus,
} from "@/lib/im/webhook-bot-status";
import {
  clampBotStatusTtlSeconds,
  DEFAULT_BOT_STATUS_TTL_SECONDS,
  DEFAULT_DISPATCHING_STATUS_TEXT,
  DEFAULT_TYPING_STATUS_TEXT,
  formatElapsedDuration,
  formatWebhookDeliveryError,
  MAX_BOT_STATUS_TEXT_LENGTH,
  normalizeBotStatusText,
} from "@/lib/im/webhook-bot-status-shared";

type Captured = { path: string; headers: IncomingMessage["headers"]; body: string };
let server: Server;
let baseUrl = "";
const received: Captured[] = [];
let hookHandler: ((req: IncomingMessage, body: string) => Promise<{ status: number; body?: string }>) | null = null;

function take(prefix: string) {
  const out = received.filter((r) => r.path.startsWith(prefix));
  for (const r of out) received.splice(received.indexOf(r), 1);
  return out;
}

const doc = (...nodes: object[]) => ({ type: "doc", content: [{ type: "paragraph", content: nodes }] });
const txt = (text: string) => ({ type: "text", text });
const mention = (id: string, label: string) => ({ type: "mention", attrs: { id, label } });

let alice: { id: string };
let bob: { id: string };
let bot: { connectorId: string; botUserId: string; token: string };
let bot2: { connectorId: string; botUserId: string; token: string };
let directId = "";
let groupId = "";
let humanDirectId = "";
let seq = 0;

async function send(
  conversationId: string,
  senderId: string,
  content: object,
  extra: { replyToId?: string; threadRootId?: string } = {},
) {
  const { message } = await db.$transaction((tx) =>
    sendTextMessage(tx, { conversationId, senderId, content, clientMsgId: `wt-${++seq}`, ...extra }),
  );
  return message;
}

function typingReq(connectorId: string, token: string | null, body: unknown) {
  return new Request(`http://oa.test/api/im/webhooks/${connectorId}/typing`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

function replyReq(connectorId: string, token: string | null, body: unknown) {
  return new Request(`http://oa.test/api/im/webhooks/${connectorId}/reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ path: req.url ?? "", headers: req.headers, body });
      if (req.url?.startsWith("/hook") && hookHandler) {
        void hookHandler(req, body).then((r) => {
          res.writeHead(r.status, { "Content-Type": "application/json" }).end(r.body ?? "{}");
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.REALTIME_INTERNAL_URL = baseUrl;
  process.env.OA_PUBLIC_BASE_URL = "https://oa.example.com/";
  process.env.WEBHOOK_ALLOW_PRIVATE_NETWORK = "true";

  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: "[]" } });
  alice = await db.user.create({ data: { email: "alice-typing@test.local", name: "Alice", passwordHash: "x", roleId: role.id } });
  bob = await db.user.create({ data: { email: "bob-typing@test.local", name: "Bob", passwordHash: "x", roleId: role.id } });
  bot = await db.$transaction((tx) =>
    createWebhookBot(tx, alice.id, {
      name: "Mimo",
      avatarColor: "#9065b0",
      description: "Orca Bot",
      outboundUrl: `${baseUrl}/hook/mimo`,
      triggerMode: "mention_only",
    }),
  );
  bot2 = await db.$transaction((tx) =>
    createWebhookBot(tx, alice.id, {
      name: "Helper",
      avatarColor: "#2383e2",
      outboundUrl: `${baseUrl}/hook/helper`,
      triggerMode: "mention_only",
    }),
  );
  directId = (await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, bot.botUserId))).id;
  humanDirectId = (await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, bob.id))).id;
  groupId = (await db.$transaction((tx) => createGroup(tx, alice.id, "协作群", [bob.id, bot.botUserId, bot2.botUserId]))).id;
});

beforeEach(() => {
  hookHandler = null;
  resetBotStatusStoreForTest();
  received.length = 0;
});

after(async () => {
  resetBotStatusStoreForTest();
  await db.$disconnect();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("共享纯函数：时长、文案、TTL 与错误收敛", () => {
  it("formatElapsedDuration 正确格式化秒数与分钟", () => {
    assert.equal(formatElapsedDuration(-3), "0s");
    assert.equal(formatElapsedDuration(0), "0s");
    assert.equal(formatElapsedDuration(12), "12s");
    assert.equal(formatElapsedDuration(59), "59s");
    assert.equal(formatElapsedDuration(60), "1m 00s");
    assert.equal(formatElapsedDuration(65), "1m 05s");
    assert.equal(formatElapsedDuration(135), "2m 15s");
  });

  it("normalizeBotStatusText 清理控制字符、限制 60 字符并支持默认值", () => {
    assert.equal(normalizeBotStatusText(undefined), DEFAULT_TYPING_STATUS_TEXT);
    assert.equal(normalizeBotStatusText("  \n\t "), DEFAULT_TYPING_STATUS_TEXT);
    assert.equal(normalizeBotStatusText("正在\n检查\t项目状态…"), "正在 检查 项目状态…");
    const longText = "一".repeat(80);
    const normalized = normalizeBotStatusText(longText);
    assert.equal(Array.from(normalized).length, MAX_BOT_STATUS_TEXT_LENGTH);
    assert.ok(normalized.endsWith("…"));
  });

  it("clampBotStatusTtlSeconds 默认 180 并钳位到 [10, 300]", () => {
    assert.equal(clampBotStatusTtlSeconds(undefined), DEFAULT_BOT_STATUS_TTL_SECONDS);
    assert.equal(clampBotStatusTtlSeconds(3), 10);
    assert.equal(clampBotStatusTtlSeconds(10), 10);
    assert.equal(clampBotStatusTtlSeconds(120), 120);
    assert.equal(clampBotStatusTtlSeconds(999), 300);
  });

  it("formatWebhookDeliveryError 将各类网络/HTTP 错误收敛为简洁且不泄露 URL 的提示", () => {
    assert.equal(formatWebhookDeliveryError("HTTP 502: bad gateway", 502), "HTTP 502");
    assert.equal(formatWebhookDeliveryError("fetch failed: connect ECONNREFUSED 127.0.0.1:9999", null), "连接失败");
    assert.equal(formatWebhookDeliveryError("请求超时（>5000ms）", null), "请求超时");
    assert.equal(formatWebhookDeliveryError("不允许向私网地址 192.168.1.2 推送", null), "目标地址不可用");
  });
});

describe("出站 Webhook 投递状态闭环", () => {
  it("出站 payload.reply 显式包含 typingEndpoint，2xx 自动激活 dispatching -> working 且保持 startedAt 连续", async () => {
    let midState: string | null = null;
    hookHandler = async () => {
      const mid = listActiveBotStatusesForConversation(directId);
      midState = mid[0]?.state ?? null;
      return { status: 200 };
    };

    const msg = await send(directId, alice.id, doc(txt("检查一下项目进度")));
    const [res] = await dispatchMessageWebhooks(msg.id);
    assert.equal(res.result.ok, true);
    assert.equal(midState, "dispatching", "请求发出前即已激活 dispatching 运行态");

    const [hook] = take("/hook");
    const payload = JSON.parse(hook.body);
    assert.equal(payload.reply.typingEndpoint, `https://oa.example.com/api/im/webhooks/${bot.connectorId}/typing`);

    const active = listActiveBotStatusesForConversation(directId);
    assert.equal(active.length, 1);
    assert.equal(active[0].state, "working");
    assert.equal(active[0].statusText, DEFAULT_DISPATCHING_STATUS_TEXT);
    assert.equal(active[0].botUserId, bot.botUserId);
    assert.equal(active[0].botName, "Mimo");
    assert.equal(active[0].botAvatar, "#9065b0");
    assert.equal(active[0].botOwnerId, alice.id);
    assert.equal(active[0].threadRootId, null);

    const pubs = take("/publish").flatMap((p) => JSON.parse(p.body).batch as { userIds: string[]; event: Record<string, unknown> }[]);
    const upserts = pubs.filter((b) => b.event.type === "bot.status" && b.event.action === "upsert");
    assert.equal(upserts.length, 2);
    const first = upserts[0].event.status as { state: string; startedAt: string };
    const second = upserts[1].event.status as { state: string; startedAt: string };
    assert.equal(first.state, "dispatching");
    assert.equal(second.state, "working");
    assert.equal(first.startedAt, second.startedAt, "dispatching -> working 保持 startedAt 连续");
    assert.deepEqual(upserts[0].userIds, [alice.id]);
  });

  it("pingConnector 的 reply 载荷同样附带 typingEndpoint", async () => {
    const r = await pingConnector(bot.connectorId, alice.id);
    assert.equal(r.ok, true);
    const [hook] = take("/hook");
    assert.equal(
      JSON.parse(hook.body).reply.typingEndpoint,
      `https://oa.example.com/api/im/webhooks/${bot.connectorId}/typing`,
    );
  });

  it("出站投递返回 HTTP 502 时自动转为 failed 态并广播错误摘要", async () => {
    hookHandler = async () => ({ status: 502, body: "upstream down" });
    const msg = await send(directId, alice.id, doc(txt("测试 502")));
    const [res] = await dispatchMessageWebhooks(msg.id);
    assert.equal(res.result.ok, false);

    const active = listActiveBotStatusesForConversation(directId);
    assert.equal(active.length, 1);
    assert.equal(active[0].state, "failed");
    assert.equal(active[0].errorText, "HTTP 502");
    assert.equal(active[0].botOwnerId, alice.id);

    const pubs = take("/publish").flatMap((p) => JSON.parse(p.body).batch as { event: Record<string, unknown> }[]);
    const lastStatus = pubs.filter((b) => b.event.type === "bot.status").at(-1)?.event.status as { state: string; errorText: string };
    assert.equal(lastStatus.state, "failed");
    assert.equal(lastStatus.errorText, "HTTP 502");
  });

  it("出站目标不可达（连接拒绝）时自动转为 failed 且错误提示为「连接失败」", async () => {
    // 临时分配一个立刻关闭的本地端口，确保 ECONNREFUSED
    const tmp = createServer();
    await new Promise<void>((r) => tmp.listen(0, "127.0.0.1", r));
    const deadPort = (tmp.address() as AddressInfo).port;
    await new Promise<void>((r) => tmp.close(() => r()));

    const deadBot = await db.$transaction((tx) =>
      createWebhookBot(tx, alice.id, {
        name: "OfflineBot",
        avatarColor: "#e16b16",
        outboundUrl: `http://127.0.0.1:${deadPort}/hook`,
        triggerMode: "mention_only",
      }),
    );
    const deadDirect = (await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, deadBot.botUserId))).id;
    const msg = await send(deadDirect, alice.id, doc(txt("你在吗")));
    const [res] = await dispatchMessageWebhooks(msg.id);
    assert.equal(res.result.ok, false);

    const active = listActiveBotStatusesForConversation(deadDirect);
    assert.equal(active.length, 1);
    assert.equal(active[0].state, "failed");
    assert.equal(active[0].errorText, "连接失败");
  });

  it("群聊 @Bot 仅激活被 @ 的机器人，且话题内消息按 threadRootId 隔离", async () => {
    const rootMsg = await send(groupId, alice.id, doc(mention(bot.botUserId, "Mimo"), txt(" 帮我看下")));
    await dispatchMessageWebhooks(rootMsg.id);
    const mainActive = listActiveBotStatusesForConversation(groupId, null);
    assert.deepEqual(
      mainActive.map((s) => s.botUserId),
      [bot.botUserId],
      "未被 @ 的 Helper 不应被激活",
    );

    const threadMsg = await send(groupId, bob.id, doc(mention(bot2.botUserId, "Helper"), txt(" 话题里帮忙")), {
      threadRootId: rootMsg.id,
    });
    await dispatchMessageWebhooks(threadMsg.id);
    const threadActive = listActiveBotStatusesForConversation(groupId, rootMsg.id);
    assert.deepEqual(
      threadActive.map((s) => s.botUserId),
      [bot2.botUserId],
    );
    assert.equal(listActiveBotStatusesForConversation(groupId, null).length, 1, "主消息流与话题状态互不串扰");
  });

  it("竞态防线：2xx 慢返回不会覆盖抢先到达的 /typing 自定义文案，也不会复活已被 /reply 清除的状态", async () => {
    // 场景 1：Webhook 处理期间抢先调 /typing
    hookHandler = async () => {
      const r = await handleWebhookTyping(
        typingReq(bot.connectorId, bot.token, { conversationId: directId, statusText: "正在检索代码库…" }),
        bot.connectorId,
      );
      assert.equal(r.status, 200);
      return { status: 200 };
    };
    const m1 = await send(directId, alice.id, doc(txt("竞态测试1")));
    await dispatchMessageWebhooks(m1.id);
    const afterTypingRace = listActiveBotStatusesForConversation(directId);
    assert.equal(afterTypingRace.length, 1);
    assert.equal(afterTypingRace[0].statusText, "正在检索代码库…");

    // 场景 2：Webhook 处理期间抢先调 /reply
    resetBotStatusStoreForTest();
    hookHandler = async () => {
      const r = await handleWebhookReply(
        replyReq(bot.connectorId, bot.token, { conversationId: directId, text: "秒回完成" }),
        bot.connectorId,
      );
      assert.equal(r.status, 200);
      return { status: 200 };
    };
    const m2 = await send(directId, alice.id, doc(txt("竞态测试2")));
    await dispatchMessageWebhooks(m2.id);
    assert.deepEqual(listActiveBotStatusesForConversation(directId), [], "秒回后 2xx 返回不得复活幽灵思考状态");
  });
});

describe("增强型 /typing 协议与权限校验", () => {
  it("100% 向后兼容旧版仅传 { conversationId }，同时下发 typing 与 bot.status", async () => {
    const res = await handleWebhookTyping(typingReq(bot.connectorId, bot.token, { conversationId: directId }), bot.connectorId);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { ok: boolean; active: boolean; statusText: string; ttlSeconds: number };
    assert.equal(data.ok, true);
    assert.equal(data.active, true);
    assert.equal(data.statusText, DEFAULT_TYPING_STATUS_TEXT);
    assert.equal(data.ttlSeconds, DEFAULT_BOT_STATUS_TTL_SECONDS);

    const [pub] = take("/publish");
    const batch = JSON.parse(pub.body).batch as { userIds: string[]; event: Record<string, unknown> }[];
    assert.equal(batch.length, 2);
    assert.deepEqual(batch[0].event, { type: "typing", conversationId: directId, userId: bot.botUserId });
    assert.equal(batch[1].event.type, "bot.status");
    assert.equal(batch[1].event.action, "upsert");
    assert.deepEqual(batch[1].userIds, [alice.id]);
  });

  it("支持自定义 statusText、threadRootId、ttlSeconds 续期并保持 startedAt 不归零", async () => {
    const rootMsg = await send(groupId, alice.id, doc(txt("开个话题")));
    const r1 = await handleWebhookTyping(
      typingReq(bot.connectorId, bot.token, {
        conversationId: groupId,
        threadRootId: rootMsg.id,
        statusText: "正在检查项目状态…",
        ttlSeconds: 60,
      }),
      bot.connectorId,
    );
    assert.equal(r1.status, 200);
    const s1 = listActiveBotStatusesForConversation(groupId, rootMsg.id)[0];
    assert.equal(s1.statusText, "正在检查项目状态…");
    const firstStartedAt = s1.startedAt;
    const firstExpiresAt = Date.parse(s1.expiresAt);

    // 续期并更新阶段文案（传入超出上限的 900s 应钳位到 300s，超长文案截断 <= 60）
    const longStage = "正在执行自动化回归检查并汇总各个模块的测试覆盖率与风险指标报告详情，请稍候等待最终结果输出完成";
    const r2 = await handleWebhookTyping(
      typingReq(bot.connectorId, bot.token, {
        conversationId: groupId,
        threadRootId: rootMsg.id,
        statusText: longStage,
        ttlSeconds: 900,
      }),
      bot.connectorId,
    );
    assert.equal(r2.status, 200);
    const body2 = (await r2.json()) as { ttlSeconds: number; statusText: string };
    assert.equal(body2.ttlSeconds, 300);
    assert.ok(Array.from(body2.statusText).length <= MAX_BOT_STATUS_TEXT_LENGTH);

    const s2 = listActiveBotStatusesForConversation(groupId, rootMsg.id)[0];
    assert.equal(s2.startedAt, firstStartedAt, "重复续期不得重置 startedAt");
    assert.ok(Date.parse(s2.expiresAt) > firstExpiresAt, "续期后 expiresAt 顺延");
  });

  it("active: false 主动停止并广播清除事件", async () => {
    await handleWebhookTyping(
      typingReq(bot.connectorId, bot.token, { conversationId: directId, statusText: "正在分析…" }),
      bot.connectorId,
    );
    assert.equal(listActiveBotStatusesForConversation(directId).length, 1);
    take("/publish");

    const stopRes = await handleWebhookTyping(
      typingReq(bot.connectorId, bot.token, { conversationId: directId, active: false }),
      bot.connectorId,
    );
    assert.equal(stopRes.status, 200);
    assert.deepEqual(await stopRes.json(), { ok: true, active: false });
    assert.equal(listActiveBotStatusesForConversation(directId).length, 0);

    const [pub] = take("/publish");
    const [item] = JSON.parse(pub.body).batch as { userIds: string[]; event: Record<string, unknown> }[];
    assert.deepEqual(item.event, {
      type: "bot.status",
      action: "clear",
      conversationId: directId,
      threadRootId: null,
      botUserId: bot.botUserId,
    });
    assert.deepEqual(item.userIds, [alice.id]);
  });

  it("严格鉴权与越权拦截：无效 Token 401、非成员会话 403、停用机器人 403、无效话题 404、非法参数 400", async () => {
    assert.equal((await handleWebhookTyping(typingReq(bot.connectorId, null, { conversationId: directId }), bot.connectorId)).status, 401);
    assert.equal(
      (await handleWebhookTyping(typingReq(bot.connectorId, bot2.token, { conversationId: directId }), bot.connectorId)).status,
      401,
    );
    assert.equal(
      (await handleWebhookTyping(typingReq(bot.connectorId, bot.token, { conversationId: humanDirectId }), bot.connectorId)).status,
      403,
    );
    assert.equal(
      (
        await handleWebhookTyping(
          typingReq(bot.connectorId, bot.token, { conversationId: directId, threadRootId: "non-existent-root" }),
          bot.connectorId,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await handleWebhookTyping(
          typingReq(bot.connectorId, bot.token, { conversationId: directId, ttlSeconds: -5 }),
          bot.connectorId,
        )
      ).status,
      400,
    );

    await db.$transaction((tx) => setWebhookBotEnabled(tx, alice.id, bot.connectorId, false));
    try {
      assert.equal(
        (await handleWebhookTyping(typingReq(bot.connectorId, bot.token, { conversationId: directId }), bot.connectorId)).status,
        403,
      );
    } finally {
      await db.$transaction((tx) => setWebhookBotEnabled(tx, alice.id, bot.connectorId, true));
    }
    assert.equal(take("/publish").length, 0);
  });
});

describe("入站 /reply 原子清除与快照过期过滤", () => {
  it("/reply 写入回复时在同一 Realtime 批次原子清除运行态并下发 bot.status(clear)", async () => {
    await handleWebhookTyping(
      typingReq(bot.connectorId, bot.token, { conversationId: directId, statusText: "正在生成回复…" }),
      bot.connectorId,
    );
    assert.equal(listActiveBotStatusesForConversation(directId).length, 1);
    take("/publish");

    const res = await handleWebhookReply(
      replyReq(bot.connectorId, bot.token, { conversationId: directId, text: "已处理完成！" }),
      bot.connectorId,
    );
    assert.equal(res.status, 200);
    assert.equal(listActiveBotStatusesForConversation(directId).length, 0);

    const pubs = take("/publish");
    assert.equal(pubs.length, 1, "message.new 与 bot.status(clear) 必须在同一批次下发");
    const batch = JSON.parse(pubs[0].body).batch as { event: Record<string, unknown> }[];
    assert.ok(batch.some((b) => b.event.type === "message.new"));
    assert.ok(
      batch.some(
        (b) =>
          b.event.type === "bot.status" &&
          b.event.action === "clear" &&
          b.event.conversationId === directId &&
          b.event.threadRootId === null &&
          b.event.botUserId === bot.botUserId,
      ),
    );
  });

  it("话题内 /reply 仅清除对应话题（及由该根消息触发的主流态），不误清无关主消息流状态", async () => {
    const rootMsg = await send(groupId, alice.id, doc(mention(bot.botUserId, "Mimo"), txt("主消息触发")));
    await dispatchMessageWebhooks(rootMsg.id);
    // 同时让 bot2 在主消息流里独立工作
    await handleWebhookTyping(
      typingReq(bot2.connectorId, bot2.token, { conversationId: groupId, statusText: "Helper 主流处理中…" }),
      bot2.connectorId,
    );
    // bot1 选择在 rootMsg 下开话题回复
    const res = await handleWebhookReply(
      replyReq(bot.connectorId, bot.token, { conversationId: groupId, threadRootId: rootMsg.id, text: "在话题里回复你" }),
      bot.connectorId,
    );
    assert.equal(res.status, 200);

    const remaining = listActiveBotStatusesForConversation(groupId);
    assert.deepEqual(
      remaining.map((s) => s.botUserId),
      [bot2.botUserId],
      "触发它的主消息流状态应被联动清除，其他机器人不受影响",
    );
  });

  it("会话快照查询返回未过期项并自动过滤已过期项", () => {
    const t0 = new Date("2026-12-05T12:00:00.000Z");
    upsertBotWorkingStatus({
      conversationId: directId,
      botUserId: bot.botUserId,
      botName: "Mimo",
      botAvatar: "#9065b0",
      state: "working",
      statusText: "即将过期",
      ttlSeconds: 15,
      now: t0,
    });
    upsertBotWorkingStatus({
      conversationId: groupId,
      botUserId: bot2.botUserId,
      botName: "Helper",
      botAvatar: "#2383e2",
      state: "working",
      statusText: "仍在执行",
      ttlSeconds: 180,
      now: t0,
    });

    const at10s = listActiveBotStatusesForConversations([directId, groupId], t0.getTime() + 10_000);
    assert.equal(at10s.length, 2);

    const at20s = listActiveBotStatusesForConversations([directId, groupId], t0.getTime() + 20_000);
    assert.equal(at20s.length, 1);
    assert.equal(at20s[0].conversationId, groupId);
    assert.equal(at20s[0].botUserId, bot2.botUserId);
    assert.equal(listActiveBotStatusesForConversation(directId, undefined, t0.getTime() + 20_000).length, 0);
  });

  it("onlyIfFailed 仅允许关闭失败提示态，不会误删正在运行的机器人状态", async () => {
    upsertBotWorkingStatus({
      conversationId: directId,
      botUserId: bot.botUserId,
      botName: "Mimo",
      botAvatar: "#9065b0",
      state: "working",
      statusText: "运行中…",
    });
    const r1 = await clearBotWorkingStatusAndPublish({
      conversationId: directId,
      botUserId: bot.botUserId,
      recipientUserIds: [alice.id],
      onlyIfFailed: true,
    });
    assert.equal(r1.length, 0);
    assert.equal(listActiveBotStatusesForConversation(directId).length, 1);

    upsertBotWorkingStatus({
      conversationId: directId,
      botUserId: bot.botUserId,
      botName: "Mimo",
      botAvatar: "#9065b0",
      state: "failed",
      errorText: "连接失败",
    });
    const r2 = await clearBotWorkingStatusAndPublish({
      conversationId: directId,
      botUserId: bot.botUserId,
      recipientUserIds: [alice.id],
      onlyIfFailed: true,
    });
    assert.equal(r2.length, 1);
    assert.equal(listActiveBotStatusesForConversation(directId).length, 0);
  });
});
