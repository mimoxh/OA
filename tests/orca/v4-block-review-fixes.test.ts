// Orca v4 异构挑刺 BLOCK 根治回归：
// 第一轮：1 Blocker（Bridge 邮箱明文泄露）+ 6 Major（关闭态翻转 / 状态规范化 / 计数与游标 / 账号身份优先序 / 弱键误合 / 快照合并）；
// 第二轮：1 Blocker（邮箱上下文误伤 / 漏脱敏 / scp 误登记）+ 5 Major（迟到成功回执、archived activeAgents、未反查选中账号、弱键顺序与旧版哈希、bucket 截断）+ 1 Minor（小数 limit）
// 第三轮：1 Blocker（git@ 标签 / URL 查询串邮箱 / npm 带点 dist-tag）+ 2 Major（普通成员 activeAgents 漏滤 ARCHIVED、显式未反查账号附 Target=systemDefault 仍借用 g:）
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import type { CurrentUser } from "@/lib/auth/dal";
import { issueBridgePairToken } from "@/lib/orca/bridge";
import { getSessionDetail } from "@/lib/orca/service";
import { upsertIncrementalSession } from "@/lib/orca/commands";
import { handleSessionOrItemCommandComplete, handleSessionOrItemCommandFail } from "@/lib/orca/session-chat";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import {
  applySessionStateEvent,
  compareIdBytes,
  isClosedChatState,
  normalizeChatState,
  sessionEventHitsCurrent,
} from "@/lib/orca/v3/chat-state";
import { listBotChats, normalizePageLimit, partitionBotSessions } from "@/lib/orca/v3/chats-view";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { aggregateUsageFromInstances } from "@/lib/orca/v3/usage-view";
import { assertLinearTime } from "../linear-time";
import {
  botOpenTabIndex,
  botOpenTabsFor,
  buildV3Payload,
  collapseEntries,
  createCommandEngine,
  collectLocalActivity,
  decodePercentWithSpanMap,
  collectEmailsDeep,
  collectUsageFromAccountResult,
  extractUsageAccountKey,
  REDACTED_EMAIL,
  redactEmails,
  redactSecrets,
  registerSensitiveEmails,
  resetSensitiveEmails,
  resolveBotChatState,
  sanitizeOrcaText,
} from "../../scripts/orca/oa-orca-bridge.mjs";

// 明文邮箱探测：域名必须在非域名字符处结束（禁止回溯截短），scp 风格 SSH 仓库地址不计入
const EMAIL_LIKE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-]|\.[A-Za-z0-9])(?!:[^\s])/;

function makeAdmin(id: string): CurrentUser {
  return {
    id,
    name: "管理员",
    email: `${id}@block-review.test`,
    avatarColor: "#334155",
    title: null,
    roleKey: "admin",
    roleName: "超级管理员",
    roles: [],
    departmentId: null,
    departmentName: null,
    permissions: ["admin", "orca:admin", "orca:view", "pms:view"],
    dataScopes: { ...ALL_DATA_SCOPES, pms: "ALL" },
    superAdmin: true,
    railPins: [],
    railOrder: [],
  } as CurrentUser;
}

const suffix = Math.random().toString(36).slice(2, 8);
let admin: CurrentUser;
let nodeId: string;
let hostId: string;

const published: { userIds: string[]; event: Record<string, unknown> }[] = [];
let rt: Server;

async function makeBot(label: string): Promise<string> {
  const bot = await db.orcaBot.create({
    data: { botKey: `blk-${label}-${suffix}`, hostId, orcaBotId: `blk-bot-${label}-${suffix}`, name: `Bot-${label}` },
  });
  return bot.id;
}

let sessionSeq = 0;
async function makeSession(data: {
  botId?: string | null;
  orcaSessionId?: string;
  state: string;
  title?: string;
  lastActivityAt: Date;
  id?: string;
  chatKind?: string;
  sessionKind?: string;
}) {
  sessionSeq++;
  const orcaSessionId = data.orcaSessionId ?? `blk-s-${sessionSeq}-${suffix}`;
  return db.orcaSession.create({
    data: {
      ...(data.id ? { id: data.id } : {}),
      sessionKey: `${hostId}:blk:${sessionSeq}:${orcaSessionId}`,
      hostId,
      botId: data.botId ?? null,
      orcaSessionId,
      sessionKind: data.sessionKind ?? "bot_chat",
      isHomeChat: false,
      chatKind: data.chatKind ?? "topic",
      title: data.title ?? `话题-${sessionSeq}`,
      state: data.state,
      lastActivityAt: data.lastActivityAt,
    },
  });
}

before(async () => {
  rt = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        published.push(...(JSON.parse(body) as { batch: typeof published }).batch);
      } catch {}
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const role = await db.role.create({
    data: { key: `blk-${suffix}`, name: "blk", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true },
  });
  const adminRow = await db.user.create({
    data: { email: `blk-admin-${suffix}@oa.test`, name: "管理员", passwordHash: "h", roleId: role.id },
  });
  admin = makeAdmin(adminRow.id);

  const node = await db.orcaBridgeNode.create({
    data: { name: `BlkNode-${suffix}`, tokenHash: `hash-blk-${suffix}`, tokenPrefix: `oa_blk_${suffix}`, platform: "win32", bridgeVersion: "3.5.2" , createdById: adminRow.id },
  });
  nodeId = node.id;
  const host = await db.orcaHost.create({
    data: { hostKey: `${nodeId}:local`, nodeId, orcaHostId: "local", name: "BlkHost", kind: "local", platform: "win32" },
  });
  hostId = host.id;
});

after(async () => {
  resetSensitiveEmails();
  await new Promise<void>((r) => rt.close(() => r()));
});

describe("[Blocker] Bridge 全链路邮箱脱敏：inventory sessions[].entries[].content 零明文邮箱，且不误伤 SSH 仓库地址与 npm scope 包名", () => {
  it("sanitizeOrcaText / redactSecrets 把标准用户邮箱替换为 [REDACTED_EMAIL]，非邮箱形态原样保留", () => {
    resetSensitiveEmails();
    assert.equal(REDACTED_EMAIL, "[REDACTED_EMAIL]");
    const leaks = [
      ["请联系 Dev.User@Company.Example 处理", `请联系 ${REDACTED_EMAIL} 处理`],
      ["Co-Authored-By: Claude <noreply@anthropic.com>", `Co-Authored-By: Claude <${REDACTED_EMAIL}>`],
      ["mailto:x_y+z@sub.mail.example.org", `mailto:${REDACTED_EMAIL}`],
      ["结尾 foo@bar.co.uk.", `结尾 ${REDACTED_EMAIL}.`],
      ["a@b.com: thanks", `${REDACTED_EMAIL}: thanks`],
    ] as const;
    for (const [input, expected] of leaks) {
      assert.equal(sanitizeOrcaText(input), expected, input);
      assert.equal(redactSecrets(input), expected, input);
    }

    const safe = [
      "git clone git@github.com:org/repo.git",
      "remote: git@gitlab.company.example:group/sub/repo.git",
      "ssh://git@github.com/org/repo.git",
      "https://user@github.com/org/repo",
      "pnpm add @astryxdesign/ui @scope/pkg",
      "import x from \"@astryxdesign/ui\"",
      "pkg@1.2.3",
      "image@sha256:abcdef",
      "HEAD@{1}",
    ];
    for (const input of safe) assert.equal(sanitizeOrcaText(input), input, `不得误伤：${input}`);
  });

  it("collapseEntries 产出的 entries[].content 与 buildV3Payload(inventory) 整包均无明文邮箱", () => {
    resetSensitiveEmails();
    const raw = Array.from({ length: 12 }, (_, i) => ({
      kind: "message",
      role: i % 2 ? "assistant" : "user",
      text: `第 ${i} 条：请把报告发给 owner${i}@company.example，仓库 git@github.com:org/repo.git，依赖 @astryxdesign/ui`,
      timestamp: "2026-12-10T00:00:00.000Z",
    }));
    const entries = collapseEntries(raw) as { content: string }[];
    assert.equal(entries.length, 12);
    for (const e of entries) {
      assert.doesNotMatch(e.content, EMAIL_LIKE, e.content);
      assert.match(e.content, /\[REDACTED_EMAIL\]/);
      assert.match(e.content, /git@github\.com:org\/repo\.git/, "SSH 仓库地址保留");
      assert.match(e.content, /@astryxdesign\/ui/, "npm scope 包名保留");
    }

    // 未经 sanitize 的原始字符串直接进入组包，也会被 buildV3Payload 最后一道深度脱敏兜底
    const payload = buildV3Payload(
      "inventory",
      {
        instance: { installationId: null, name: "host" },
        sessions: [
          {
            orcaSessionId: `blk-email-${suffix}`,
            title: "联系 lead@company.example",
            entries: raw.map((r, i) => ({ seq: i, kind: "message", role: "user", content: r.text })),
          },
        ],
      },
      { now: new Date("2026-12-10T00:00:00.000Z"), platform: "win32" },
    );
    const json = JSON.stringify(payload);
    assert.doesNotMatch(json, EMAIL_LIKE, "inventory 载荷中不得出现任何明文邮箱");
    assert.equal((json.match(/\[REDACTED_EMAIL\]/g) ?? []).length, 13, "12 条正文 + 1 个标题全部替换");
    assert.match(json, /git@github\.com:org\/repo\.git/);
    assert.match(json, /@astryxdesign\/ui/);
    assert.equal((payload as { sessions: { orcaSessionId: string }[] }).sessions[0].orcaSessionId, `blk-email-${suffix}`, "标识符字段不被改写");
  });

  it("orca account list 采集到的本机真实账号邮箱登记后，即便出现在常规模式漏网的上下文中也会被精确脱敏", () => {
    resetSensitiveEmails();
    const accountResult = {
      claude: { currentAccount: { id: "u1", email: "Owner.Real@Corp.Example" } },
      rateLimits: { claudeAccounts: [{ id: "u1", email: "owner.real@corp.example", active: true }] },
    };
    const found = collectEmailsDeep(accountResult);
    assert.deepEqual([...found], ["owner.real@corp.example"]);
    assert.equal(registerSensitiveEmails(found), 1);
    // 前缀为「/」时常规模式按 URL userinfo 处理而放行；登记后的真实账号邮箱仍必须脱敏
    assert.equal(sanitizeOrcaText("路径 /OWNER.REAL@corp.example/x"), `路径 /${REDACTED_EMAIL}/x`);
    assert.equal(sanitizeOrcaText("git@github.com:org/repo.git"), "git@github.com:org/repo.git");
    resetSensitiveEmails();
  });
});

describe("[Major 1] waiting → closed 翻转：保留计数与缺口标记、迟到失败不改回 waiting、同步路由实时广播", () => {
  it("同步把会话翻转为 closed 且 entries 为空：messageCount / isPartialTail（hasGap）/ 已有轮次全部保留，并广播 orca.session.updated(closed)", async () => {
    const { POST: postPair } = await import("@/app/api/orca/bridge/pair/route");
    const { POST: postSync } = await import("@/app/api/orca/bridge/sync/route");
    const pair = await issueBridgePairToken(db, admin, { nodeName: `BlkSync-${suffix}` });
    const pairRes = await postPair(
      new NextRequest("http://127.0.0.1/api/orca/bridge/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: pair.code, platform: "win32", bridgeVersion: "3.5.2" }),
      }),
    );
    assert.equal(pairRes.status, 200);
    const { token } = (await pairRes.json()) as { token: string };
    const orcaSessionId = `blk-flip-${suffix}`;
    const sync = async (session: Record<string, unknown>) => {
      const res = await postSync(
        new NextRequest("http://127.0.0.1/api/orca/bridge/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            bridgeVersion: "3.5.2",
            platform: "win32",
            hosts: [{ orcaHostId: "local", name: "BlkSyncHost", kind: "local", platform: "win32", online: true, sessions: [{ orcaSessionId, sessionKind: "bot_chat", title: "翻转话题", ...session }] }],
          }),
        }),
      );
      assert.equal(res.status, 200);
      return (await res.json()) as Record<string, unknown>;
    };

    await sync({
      state: "waiting",
      isPartialTail: true,
      entries: [
        { seq: 0, kind: "message", role: "user", content: "第一问" },
        { seq: 1, kind: "message", role: "assistant", content: "第一答" },
        { seq: 2, kind: "message", role: "user", content: "第二问" },
      ],
    });
    const before = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId } });
    assert.equal(before.state, "waiting");
    assert.equal(before.messageCount, 3);
    assert.equal(before.isPartialTail, true);

    published.length = 0;
    const body = await sync({ state: "closed", entries: [] });
    assert.equal("closedSessionIds" in body, false, "内部广播清单不回传给 Bridge");
    const after = await db.orcaSession.findUniqueOrThrow({ where: { id: before.id } });
    assert.equal(after.state, "closed");
    assert.equal(after.messageCount, 3, "关闭翻转 + 空 entries 严禁清零 messageCount");
    assert.equal(after.isPartialTail, true, "关闭翻转 + 空 entries 严禁抹掉缺口标记");
    assert.equal(await db.orcaSessionEntry.count({ where: { sessionId: before.id } }), 3, "已有轮次原样保留");

    const detail = await getSessionDetail(db, admin, before.id);
    assert.equal(detail.state, "closed");
    assert.equal(detail.canReply, false);
    assert.equal(detail.hasGap, true);
    assert.equal(detail.messageCount, 3);

    const ev = published.find((p) => p.event.type === "orca.session.updated" && p.event.sessionId === before.id);
    assert.ok(ev, "sync 翻转 closed 必须广播 orca.session.updated");
    assert.equal(ev.event.state, "closed");
    assert.equal(ev.event.orcaSessionId, orcaSessionId);
    assert.ok(ev.userIds.includes(admin.id), "管理员收到关闭广播");

    // 已关闭再次上报不重复广播
    published.length = 0;
    await sync({ state: "closed" });
    assert.equal(published.some((p) => p.event.sessionId === before.id), false);
    const again = await db.orcaSession.findUniqueOrThrow({ where: { id: before.id } });
    assert.equal(again.messageCount, 3);
    assert.equal(again.isPartialTail, true);
  });

  it("迟到的 session.send_message 失败回调：closed / ARCHIVED 会话绝不改回 waiting；未关闭会话正常回落 waiting", async () => {
    const closed = await makeSession({ state: "closed", lastActivityAt: new Date() });
    const archived = await makeSession({ state: " ARCHIVED ", lastActivityAt: new Date() });
    const working = await makeSession({ state: "working", lastActivityAt: new Date() });
    for (const s of [closed, archived, working]) {
      await handleSessionOrItemCommandFail(db, { id: `cmd-${s.id}`, commandType: "session.send_message", sessionId: s.id, payloadJson: "{}" }, "bridge timeout");
    }
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: closed.id } })).state, "closed");
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: archived.id } })).state, " ARCHIVED ");
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: working.id } })).state, "waiting");
  });

  it("chat-workspace 实时事件：按行 id 或同 orcaSessionId 副本命中当前会话，收到 closed 立即切只读并禁用输入", () => {
    const current = { sessionId: "row-a", orcaSessionId: "orca-x" };
    assert.equal(sessionEventHitsCurrent({ type: "orca.session.updated", sessionId: "row-a" }, current), true);
    assert.equal(sessionEventHitsCurrent({ type: "orca.session.updated", sessionId: "row-b", orcaSessionId: "orca-x" }, current), true);
    assert.equal(sessionEventHitsCurrent({ type: "orca.session.updated", sessionId: "row-b", orcaSessionId: "orca-y" }, current), false);
    assert.equal(sessionEventHitsCurrent({ type: "orca.session.updated", sessionId: "row-a" }, { sessionId: null, orcaSessionId: null }), false);

    const detail = { id: "row-a", state: "waiting", canReply: true };
    const closedDetail = applySessionStateEvent(detail, { type: "orca.session.updated", state: "closed" });
    assert.deepEqual(closedDetail, { id: "row-a", state: "closed", canReply: false });
    assert.equal(applySessionStateEvent(detail, { type: "orca.session.updated", state: "ARCHIVED" }).state, "closed");
    assert.equal(applySessionStateEvent(detail, { type: "orca.session.updated", state: "working" }), detail, "非关闭事件原样返回，交给详情重拉");
  });
});

describe("[Major 2] normalizeChatState 统一口径：大小写 / 空白 / archived 归入关闭态，同 orcaSessionId 权威 closed 不被较新 waiting 遮蔽", () => {
  it("normalizeChatState / isClosedChatState", () => {
    assert.equal(normalizeChatState(" CLOSED "), "closed");
    assert.equal(normalizeChatState("ARCHIVED"), "closed");
    assert.equal(normalizeChatState("archived"), "closed");
    assert.equal(normalizeChatState(" Working "), "working");
    assert.equal(normalizeChatState(null), "waiting");
    assert.equal(normalizeChatState("   "), "waiting");
    assert.equal(isClosedChatState(" Archived"), true);
    assert.equal(isClosedChatState("waiting"), false);
  });

  it("partitionBotSessions：较新的旧缓存 waiting 副本不遮蔽权威 closed；ARCHIVED / 空白大写 CLOSED 都进入关闭分区", () => {
    const t = (s: number) => new Date(Date.UTC(2026, 11, 10, 0, 0, s));
    const base = { isHomeChat: false, chatKind: "topic", groupKey: null };
    const p = partitionBotSessions([
      { ...base, id: "r-new-waiting", orcaSessionId: "dup", state: "waiting", lastActivityAt: t(50) },
      { ...base, id: "r-old-closed", orcaSessionId: "dup", state: "closed", lastActivityAt: t(10) },
      { ...base, id: "r-arch", orcaSessionId: "arch", state: "ARCHIVED", lastActivityAt: t(40) },
      { ...base, id: "r-upper", orcaSessionId: "upper", state: " CLOSED ", lastActivityAt: t(30) },
      { ...base, id: "r-open", orcaSessionId: "open", state: "working", lastActivityAt: t(20) },
    ]);
    assert.deepEqual(p.openTopics.map((s) => s.id), ["r-open"]);
    assert.deepEqual(p.closedTopics.map((s) => s.id).sort(), ["r-arch", "r-old-closed", "r-upper"]);
    assert.equal(p.closedTopicCount, 3);
  });

  it("listBotChats / getV3Bot / overview：DTO state 一律规范化小写，ARCHIVED 不进开放分区与进行中", async () => {
    const botId = await makeBot("norm");
    const now = Date.now();
    await makeSession({ botId, state: "ARCHIVED", title: "归档话题", lastActivityAt: new Date(now - 1000) });
    await makeSession({ botId, state: " CLOSED ", title: "大写关闭", lastActivityAt: new Date(now - 2000) });
    const open = await makeSession({ botId, state: " Waiting ", title: "开放话题", lastActivityAt: new Date(now - 3000) });
    // 同 orcaSessionId：较新的旧缓存 working 副本 + 权威 archived 副本
    const dupOrca = `blk-dup-${suffix}`;
    const staleWorking = await makeSession({ botId, orcaSessionId: dupOrca, state: "working", title: "旧缓存", lastActivityAt: new Date(now) });
    await makeSession({ botId, orcaSessionId: dupOrca, state: "archived", title: "权威归档", lastActivityAt: new Date(now - 5000) });

    const chats = await listBotChats(db, admin, botId, { limit: 100 });
    assert.deepEqual(chats.topics.map((t) => t.sessionId), [open.id]);
    assert.equal(chats.topics[0].state, "waiting", "DTO 透出规范化小写 state");
    assert.equal(chats.closedTopicCount, 3);
    const closedPage = await listBotChats(db, admin, botId, { onlyClosed: true, limit: 100 });
    assert.equal(closedPage.topics.length, 3);
    assert.equal(closedPage.topics.every((t) => t.state === "closed"), true, "折叠区精确比较 === \"closed\" 也不丢行");

    const detail = await getV3Bot(db, admin, botId);
    assert.deepEqual(detail.chats.topics.map((t) => t.id), [open.id]);
    assert.equal(detail.chats.topics[0].state, "waiting");
    assert.equal(detail.closedTopicCount, 3);

    const ov = (await loadOrcaOverview(db, admin)) as unknown as { activeBotChats: { sessionId: string }[] };
    assert.equal(ov.activeBotChats.some((c) => c.sessionId === staleWorking.id), false, "同 orcaSessionId 存在 archived 副本时不进进行中");
  });
});

describe("[Major 3] closedTopicCount 不受 600 条截断影响 + 同时间戳大小写 ID 游标零漏行", () => {
  it("600 条开放话题 + 第 601 条关闭话题：closedTopicCount === 1（listBotChats 与 getV3Bot 一致）", async () => {
    const botId = await makeBot("many");
    const now = Date.now();
    await db.orcaSession.createMany({
      data: Array.from({ length: 600 }, (_, i) => ({
        sessionKey: `${hostId}:blk-many:${i}:${suffix}`,
        hostId,
        botId,
        orcaSessionId: `blk-many-${i}-${suffix}`,
        sessionKind: "bot_chat",
        isHomeChat: false,
        chatKind: "topic",
        title: `开放-${i}`,
        state: "waiting",
        lastActivityAt: new Date(now - i * 10),
      })),
    });
    await makeSession({ botId, state: "closed", title: "最旧的关闭话题", lastActivityAt: new Date(now - 60_000) });

    const chats = await listBotChats(db, admin, botId, { limit: 20 });
    assert.equal(chats.closedTopicCount, 1);
    assert.equal(chats.topics.length, 20);
    const detail = await getV3Bot(db, admin, botId);
    assert.equal(detail.closedTopicCount, 1);
    const closedPage = await listBotChats(db, admin, botId, { onlyClosed: true, limit: 20 });
    assert.deepEqual(closedPage.topics.map((t) => t.title), ["最旧的关闭话题"]);
  });

  it("同 lastActivityAt 下 ca / cA 大小写不同 ID：limit=1 连续翻页零漏行零重复", async () => {
    const botId = await makeBot("cursor");
    const ts = new Date(Date.UTC(2026, 11, 10, 8, 0, 0));
    const ids = [`${suffix}ca`, `${suffix}cA`, `${suffix}cB`, `${suffix}cb`];
    for (const id of ids) await makeSession({ id, botId, state: "waiting", lastActivityAt: ts });
    // 本地化排序与字节序在大小写上相反：此前 localeCompare 排序 + 字节序游标会漏行
    assert.ok(`${suffix}ca`.localeCompare(`${suffix}cA`) < 0 && compareIdBytes(`${suffix}ca`, `${suffix}cA`) > 0);

    for (const mode of ["open", "all"] as const) {
      const seen: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const r = await listBotChats(db, admin, botId, { state: mode, limit: 1, cursor });
        seen.push(...r.topics.map((t) => t.sessionId));
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      assert.deepEqual(seen, [...ids].sort(compareIdBytes), `${mode}：字节序连续翻页零漏行零重复`);
    }
  });
});

describe("[Major 4] Bridge extractUsageAccountKey：显式选中账号严格优先于 systemDefault，补读 currentAccount.providerAccountId", () => {
  const key = (top: Record<string, unknown>) =>
    extractUsageAccountKey({ codex: top, rateLimits: { codex: { status: "ok" } } }, "codex", "codex", { status: "ok" }) as string | null;

  it("切换选中账号而 systemDefault 未变：不再复用旧 systemDefault 的 g:", () => {
    const sdOnly = key({ systemDefault: { id: "old", providerAccountId: "acct_old" } });
    const newEmailOnly = key({ currentAccount: { id: "new", email: "new@company.example" } });
    const switched = key({
      activeAccountId: "new",
      currentAccount: { id: "new", email: "new@company.example" },
      systemDefault: { id: "old", providerAccountId: "acct_old" },
    });
    assert.match(String(sdOnly), /^g:[0-9a-f]{12}$/);
    assert.equal(switched, newEmailOnly, "显式选中账号的身份优先");
    assert.notEqual(switched, sdOnly, "不得复用旧 systemDefault 的 g:");

    const viaAccounts = key({
      activeAccountId: "a2",
      accounts: [{ id: "a1", providerAccountId: "acct_old" }, { id: "a2", providerAccountId: "acct_new" }],
      systemDefault: { id: "a1", providerAccountId: "acct_old" },
    });
    assert.equal(viaAccounts, key({ systemDefault: { providerAccountId: "acct_new" } }));
  });

  it("currentAccount.providerAccountId + activeAccountId：产出 g:，绝不跌落 l:", () => {
    const k = key({ activeAccountId: "u-local-1", currentAccount: { id: "u-local-1", providerAccountId: "acct_cur_123" } });
    assert.match(String(k), /^g:[0-9a-f]{12}$/);
    assert.equal(k, key({ systemDefault: { providerAccountId: "acct_cur_123" } }), "同一 providerAccountId 跨来源产出同一 g:");
  });

  it("systemDefault 仅在无显式选中账号或其本身即选中账号时采用；选中账号无云端身份时回落 l:", () => {
    const same = key({ activeAccountId: "sd-1", currentAccount: { id: "sd-1" }, systemDefault: { id: "sd-1", providerAccountId: "acct_sd" } });
    assert.equal(same, key({ systemDefault: { providerAccountId: "acct_sd" } }));
    const other = key({ activeAccountId: "x-9", currentAccount: { id: "x-9" }, systemDefault: { id: "sd-1", providerAccountId: "acct_sd" } });
    assert.match(String(other), /^l:[0-9a-f]{12}$/);
  });
});

type UsageRow = Record<string, unknown>;
const inst = (id: string, rows: UsageRow[]) => ({
  id,
  name: id,
  usageJson: JSON.stringify(rows),
  lastInventoryAt: new Date("2026-12-10T00:00:00.000Z"),
  lastHeartbeatAt: null,
});
const NOW = new Date("2026-12-10T00:05:00.000Z");
const T_OLD = "2026-12-10T00:01:00.000Z";
const T_NEW = "2026-12-10T00:04:00.000Z";
const R = "2026-12-10T05:00:00.000Z";
const R_PLUS_3S = "2026-12-10T05:00:03.000Z";
const R_PLUS_60S = "2026-12-10T05:01:00.000Z";
const accountsOf = (dto: ReturnType<typeof aggregateUsageFromInstances>, provider: string) =>
  dto.providers.find((p) => p.provider === provider)?.accounts ?? [];

describe("[Major 5] usage-view 弱键 l: / 双 null 防过度合并与歧义候选", () => {
  it("跨主机相同 l: 不再无条件合并；无 resetsAt 证据或 planType 冲突时保持分立，共享 resetsAt ±5s 内才合并；同主机相同 l: 合并", () => {
    const dto = aggregateUsageFromInstances(
      [
        inst("h1", [
          { provider: "claude", status: "ok", accountKey: "l:aaaaaaaaaaaa", sessionPercent: 10, updatedAt: T_OLD },
          { provider: "codex", status: "ok", planType: "pro", accountKey: "l:bbbbbbbbbbbb", sessionPercent: 20, sessionResetsAt: R, updatedAt: T_OLD },
          { provider: "gemini", status: "ok", planType: "pro", accountKey: "l:cccccccccccc", sessionPercent: 30, sessionResetsAt: R, updatedAt: T_OLD },
          { provider: "kimi", status: "ok", accountKey: "l:dddddddddddd", sessionPercent: 40, updatedAt: T_OLD },
          { provider: "kimi", status: "ok", accountKey: "l:dddddddddddd", weeklyPercent: 41, updatedAt: T_NEW },
        ]),
        inst("h2", [
          { provider: "claude", status: "ok", accountKey: "l:aaaaaaaaaaaa", sessionPercent: 11, updatedAt: T_NEW },
          { provider: "codex", status: "ok", planType: "pro", accountKey: "l:bbbbbbbbbbbb", sessionPercent: 21, sessionResetsAt: R_PLUS_3S, updatedAt: T_NEW },
          { provider: "gemini", status: "ok", planType: "max", accountKey: "l:cccccccccccc", sessionPercent: 31, sessionResetsAt: R, updatedAt: T_NEW },
        ]),
      ],
      NOW,
    );
    assert.equal(accountsOf(dto, "claude").length, 2, "跨主机 l: 相等但无指纹证据 -> 不合并");
    assert.equal(accountsOf(dto, "codex").length, 1, "跨主机 l: + 共享 resetsAt 在 ±5s 内 + planType 一致 -> 合并");
    assert.deepEqual(accountsOf(dto, "codex")[0].hosts, ["h1", "h2"]);
    assert.equal(accountsOf(dto, "gemini").length, 2, "planType 冲突 -> 不合并");
    assert.equal(accountsOf(dto, "kimi").length, 1, "同主机相同 l: -> 同一账号");
  });

  it("双 null：resetsAt 冲突（>5s）或 planType 冲突绝不合并；均无 resetsAt 或共享 resetsAt 一致时合并；一方有 resetsAt 另一方无则不合并", () => {
    const dto = aggregateUsageFromInstances(
      [
        inst("h1", [
          { provider: "claude", status: "ok", accountKey: null, sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD },
          { provider: "codex", status: "ok", planType: "pro", accountKey: null, sessionPercent: 20, updatedAt: T_OLD },
          { provider: "gemini", status: "ok", accountKey: null, monthlyPercent: 30, updatedAt: T_OLD },
          { provider: "kimi", status: "ok", accountKey: null, sessionPercent: 40, sessionResetsAt: R, updatedAt: T_OLD },
          { provider: "grok", status: "ok", accountKey: null, sessionPercent: 50, sessionResetsAt: R, updatedAt: T_OLD },
        ]),
        inst("h2", [
          { provider: "claude", status: "ok", accountKey: null, sessionPercent: 11, sessionResetsAt: R_PLUS_60S, updatedAt: T_NEW },
          { provider: "codex", status: "ok", planType: "max", accountKey: null, sessionPercent: 21, updatedAt: T_NEW },
          { provider: "gemini", status: "ok", accountKey: null, monthlyPercent: 31, updatedAt: T_NEW },
          { provider: "kimi", status: "ok", accountKey: null, sessionPercent: 41, sessionResetsAt: R_PLUS_3S, updatedAt: T_NEW },
          { provider: "grok", status: "ok", accountKey: null, sessionPercent: 51, updatedAt: T_NEW },
        ]),
      ],
      NOW,
    );
    assert.equal(accountsOf(dto, "claude").length, 2, "resetsAt 相差 60s -> 不合并");
    assert.equal(accountsOf(dto, "codex").length, 2, "planType 冲突 -> 不合并");
    assert.equal(accountsOf(dto, "gemini").length, 1, "均无 resetsAt 且 planType 不冲突 -> 合并");
    assert.equal(accountsOf(dto, "kimi").length, 1, "共享 resetsAt 在 ±5s 内 -> 合并");
    assert.equal(accountsOf(dto, "grok").length, 2, "一方有 resetsAt、一方没有：无共享证据 -> 不合并");
  });

  it("弱键指纹存在 ≥2 个兼容候选即歧义：不任取其一，保持独立账号", () => {
    const dto = aggregateUsageFromInstances(
      [
        inst("h1", [{ provider: "claude", status: "ok", planType: "pro", accountKey: "l:aaaaaaaaaaaa", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD }]),
        inst("h2", [{ provider: "claude", status: "ok", planType: "max", accountKey: "l:bbbbbbbbbbbb", sessionPercent: 20, sessionResetsAt: R, updatedAt: T_OLD }]),
        inst("h3", [{ provider: "claude", status: "ok", accountKey: null, sessionPercent: 30, sessionResetsAt: R_PLUS_3S, updatedAt: T_NEW }]),
      ],
      NOW,
    );
    const accounts = accountsOf(dto, "claude");
    assert.equal(accounts.length, 3, "h3 同时兼容 h1 与 h2（两者 planType 冲突互不合并）-> 歧义，不合并");
    assert.deepEqual(accounts.map((a) => a.hosts.join(",")).sort(), ["h1", "h2", "h3"]);

    // 唯一兼容候选时正常合并
    const unique = aggregateUsageFromInstances(
      [
        inst("h1", [{ provider: "claude", status: "ok", planType: "pro", accountKey: "l:aaaaaaaaaaaa", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD }]),
        inst("h3", [{ provider: "claude", status: "ok", accountKey: null, sessionPercent: 30, sessionResetsAt: R_PLUS_3S, updatedAt: T_NEW }]),
      ],
      NOW,
    );
    assert.equal(accountsOf(unique, "claude").length, 1);
  });

  it("强跨机键 g: 相等跨主机无条件合并，不同 g: 即使 resetsAt 偶合也绝不合并", () => {
    const dto = aggregateUsageFromInstances(
      [
        inst("h1", [
          { provider: "claude", status: "ok", accountKey: "g:111111111111", sessionPercent: 10, updatedAt: T_OLD },
          { provider: "codex", status: "ok", accountKey: "g:222222222222", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD },
        ]),
        inst("h2", [
          { provider: "claude", status: "ok", accountKey: "g:111111111111", sessionPercent: 20, sessionResetsAt: R_PLUS_60S, updatedAt: T_NEW },
          { provider: "codex", status: "ok", accountKey: "g:333333333333", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD },
        ]),
      ],
      NOW,
    );
    assert.equal(accountsOf(dto, "claude").length, 1);
    assert.equal(accountsOf(dto, "codex").length, 2);
  });
});

describe("[Major 6] 同账号多主机快照合并：windows 按 kind、buckets 按规范化名逐项合并，旧快照独有项补齐", () => {
  it("最新快照缺失的 weekly 与独有 bucket 从较旧快照补齐，共有项取最新 updatedAt", () => {
    const dto = aggregateUsageFromInstances(
      [
        inst("h-old", [
          {
            provider: "gemini",
            status: "ok",
            planType: "pro",
            accountKey: "g:abcabcabcabc",
            sessionPercent: 10,
            sessionResetsAt: R,
            weeklyPercent: 77,
            weeklyResetsAt: "2026-12-14T00:00:00.000Z",
            buckets: [
              { name: "Pro", usedPercent: 15, resetsAt: R },
              { name: "Flash", usedPercent: 92, resetsAt: R },
            ],
            updatedAt: T_OLD,
          },
        ]),
        inst("h-new", [
          {
            provider: "gemini",
            status: "ok",
            planType: "pro",
            accountKey: "g:abcabcabcabc",
            sessionPercent: 25,
            sessionResetsAt: R,
            buckets: [{ name: " pro ", usedPercent: 33, resetsAt: R }],
            updatedAt: T_NEW,
          },
        ]),
      ],
      NOW,
    );
    const [acct] = accountsOf(dto, "gemini");
    assert.ok(acct);
    assert.deepEqual(acct.hosts, ["h-new", "h-old"]);
    assert.deepEqual(
      acct.windows.map((w) => [w.kind, w.usedPercent]),
      [
        ["session", 25],
        ["weekly", 77],
      ],
      "session 取最新，weekly 从旧快照补齐",
    );
    assert.deepEqual(
      acct.buckets.map((b) => [b.name, b.usedPercent]),
      [
        [" pro ", 33],
        ["Flash", 92],
      ],
      "pro 共有取最新，Flash 独有从旧快照补齐",
    );
    assert.equal(acct.updatedAt, T_NEW);
    assert.equal(dto.providers.find((p) => p.provider === "gemini")?.peakPercent, 92, "峰值同样覆盖补齐的旧快照项");
  });
});

// ───────────────────────────── 第二轮复核（9e97ff7 → 根治）─────────────────────────────

describe("[R2 Blocker] 邮箱上下文判定：冒号标签必须脱敏；SSH / SCP / npm 版本 / URL 路径必须放行；scp 地址绝不登记为敏感邮箱", () => {
  it("未登记邮箱后接冒号标签、中文冒号、逗号、括号、引号、换行时全部脱敏", () => {
    resetSensitiveEmails();
    const cases: [string, string][] = [
      ["tester@example.com: admin", `${REDACTED_EMAIL}: admin`],
      ["alice@example.com: owner", `${REDACTED_EMAIL}: owner`],
      ["foo@bar.com:123", `${REDACTED_EMAIL}:123`],
      ["alice@example.com:admin", `${REDACTED_EMAIL}:admin`],
      ["负责人 alice@example.com：张三", `负责人 ${REDACTED_EMAIL}：张三`],
      ["alice@example.com, bob@example.org", `${REDACTED_EMAIL}, ${REDACTED_EMAIL}`],
      ["(alice@example.com)", `(${REDACTED_EMAIL})`],
      ["\"alice@example.com\"", `"${REDACTED_EMAIL}"`],
      ["alice@example.com\nnext", `${REDACTED_EMAIL}\nnext`],
      ["user@163.com", REDACTED_EMAIL],
      ["mailto:x@y.com", `mailto:${REDACTED_EMAIL}`],
    ];
    for (const [input, expected] of cases) {
      assert.equal(redactSecrets(input), expected, input);
      assert.equal(sanitizeOrcaText(input), expected, input);
      assert.equal(redactEmails(input), expected, input);
    }
  });

  it("SSH / SCP 语法、npm 版本与 dist-tag、URL 内的 @ 原样保留", () => {
    resetSensitiveEmails();
    const keep = [
      "ssh deploy@prod.example.com",
      "ssh user@host.example.com",
      "ssh -p 2222 -i id_key deploy@prod.example.com",
      "scp user@host.com:/tmp/a .",
      "rsync -av ./dist deploy@cdn.example.com:/srv/www",
      "git@github.com:org/repo.git",
      "git clone git@gitlab.company.example:group/sub/repo.git",
      "user@host.com:~/data",
      "user@host.com:./relative",
      "deploy@srv.example.com:org/repo.git",
      "@scope/pkg@1.2.3-beta.1",
      "npm i @scope/pkg@1.0.0 pkg@1.2.3-rc.1 pkg@next.1",
      "https://example.com/u/@alice.dev",
      "https://cdn.example.com/pkg@1.2.3/index.js",
      "https://example.com/pkg@1.2.3/a.js",
      "https://user@github.com/org/repo",
      "ssh://git@github.com/org/repo.git",
      "pnpm add @astryxdesign/ui",
    ];
    for (const input of keep) {
      assert.equal(redactSecrets(input), input, `不得误伤：${input}`);
      assert.equal(redactEmails(input), input, `不得误伤：${input}`);
    }
    // 整条上下文混排：真实邮箱脱敏，同句的 SSH / npm / URL 保留
    assert.equal(
      sanitizeOrcaText("找 alice@example.com: owner，执行 ssh deploy@prod.example.com 并装 @scope/pkg@1.2.3-beta.1"),
      `找 ${REDACTED_EMAIL}: owner，执行 ssh deploy@prod.example.com 并装 @scope/pkg@1.2.3-beta.1`,
    );
  });

  it("账号敏感邮箱扫描只收邮箱语义字段中的纯邮箱，scp / ssh 地址绝不被登记", () => {
    resetSensitiveEmails();
    const found = collectEmailsDeep({
      claude: {
        currentAccount: { email: " Owner@Corp.Example ", login: "bob@corp.example", user: "user@host.com:/var/data" },
        accounts: [{ email: "deploy@prod.example.com:/srv" }, { userEmail: "carol@corp.example" }],
        note: "random@notes.example",
      },
    });
    assert.deepEqual([...found].sort(), ["bob@corp.example", "carol@corp.example", "owner@corp.example"]);
    assert.equal(found.has("user@host.com"), false);
    assert.equal(registerSensitiveEmails(["user@host.com:/var/data", "ssh deploy@prod.example.com", "x@y.com/path"]), 0, "非纯邮箱一律拒绝登记");
    // scp 地址未被登记 → 仍按 scp 语法放行
    assert.equal(redactSecrets("scp user@host.com:/var/data ."), "scp user@host.com:/var/data .");
    resetSensitiveEmails();
  });
});

describe("[R2 Major 1] 迟到的成功回执携带 state=waiting 绝不重新打开已关闭会话", () => {
  it("upsertIncrementalSession：closed / ARCHIVED 行保持关闭，未关闭行正常更新", async () => {
    const hostKey = `${nodeId}:local`;
    const mk = (orcaSessionId: string, state: string) =>
      db.orcaSession.create({
        data: { sessionKey: `${hostKey}:${orcaSessionId}`, hostId, orcaSessionId, sessionKind: "bot_chat", title: "回执话题", state, lastActivityAt: new Date() },
      });
    const closed = await mk(`r2-closed-${suffix}`, "closed");
    const archived = await mk(`r2-arch-${suffix}`, " ARCHIVED ");
    const working = await mk(`r2-work-${suffix}`, "working");
    for (const s of [closed, archived, working]) {
      await upsertIncrementalSession(db, { id: hostId, hostKey }, { orcaSessionId: s.orcaSessionId, title: "回执话题", state: "waiting", lastSaid: "迟到回执" });
    }
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: closed.id } })).state, "closed");
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: archived.id } })).state, " ARCHIVED ");
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: working.id } })).state, "waiting");
  });

  it("handleSessionOrItemCommandComplete(session.send_message)：带 session 与不带 session 的迟到成功回执都不改回 waiting", async () => {
    const hostKey = `${nodeId}:local`;
    const withSession = await db.orcaSession.create({
      data: { sessionKey: `${hostKey}:r2-late-a-${suffix}`, hostId, orcaSessionId: `r2-late-a-${suffix}`, sessionKind: "bot_chat", title: "A", state: "closed", lastActivityAt: new Date() },
    });
    await handleSessionOrItemCommandComplete(
      db,
      { id: `cmd-r2-a-${suffix}`, commandType: "session.send_message", sessionId: withSession.id, payloadJson: "{}", host: { id: hostId, hostKey } },
      { replyText: "迟到的回复", session: { orcaSessionId: withSession.orcaSessionId, title: "A", state: "waiting" } },
    );
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: withSession.id } })).state, "closed");

    const noSession = await db.orcaSession.create({
      data: { sessionKey: `${hostKey}:r2-late-b-${suffix}`, hostId, orcaSessionId: `r2-late-b-${suffix}`, sessionKind: "bot_chat", title: "B", state: "archived", lastActivityAt: new Date() },
    });
    await handleSessionOrItemCommandComplete(
      db,
      { id: `cmd-r2-b-${suffix}`, commandType: "session.send_message", sessionId: noSession.id, payloadJson: "{}", host: { id: hostId, hostKey } },
      { replyText: "迟到的回复" },
    );
    const after = await db.orcaSession.findUniqueOrThrow({ where: { id: noSession.id } });
    assert.equal(after.state, "archived");
    assert.equal(after.messageCount, 1, "回复轮次照常追加，仅状态保持关闭");
  });
});

describe("[R2 Major 2] overview.activeAgents 统一用 isClosedChatState 过滤 closed / archived（大小写与空白不敏感）", () => {
  it("关联会话为 ARCHIVED / ' Closed ' 的工作区 Agent 不进进行中，开放会话照常展示", async () => {
    // 早先的同步会经 legacy fold 为该主机建好实例；没有时再补建
    const inst =
      (await db.orcaInstance.findFirst({ where: { OR: [{ legacyHostId: hostId }, { nodeId }] } })) ??
      (await db.orcaInstance.create({ data: { installationId: `r2-inst-${suffix}`, name: "R2Host", legacyHostId: hostId, nodeId, lastHeartbeatAt: new Date() } }));
    const ids = { archived: `r2-ag-arch-${suffix}`, closed: `r2-ag-closed-${suffix}`, open: `r2-ag-open-${suffix}` };
    const states: Record<keyof typeof ids, string> = { archived: "ARCHIVED", closed: " Closed ", open: "waiting" };
    for (const k of Object.keys(ids) as (keyof typeof ids)[]) {
      await db.orcaSession.create({
        data: { sessionKey: `${hostId}:r2ag:${ids[k]}`, hostId, instanceId: inst.id, orcaSessionId: ids[k], sessionKind: "workspace_agent", title: k, state: states[k], lastActivityAt: new Date() },
      });
      await db.orcaWorktree.create({
        data: {
          instanceId: inst.id,
          workspaceKey: `r2-wt-${k}-${suffix}`,
          kind: "git",
          name: `wt-${k}`,
          isMain: false,
          isArchived: false,
          agentsJson: JSON.stringify([{ agentType: "claude", state: "working", orcaSessionId: ids[k] }]),
          lastActivityAt: new Date(),
          lastSeenAt: new Date(),
        },
      });
    }
    const ov = (await loadOrcaOverview(db, admin)) as unknown as { activeAgents: { orcaSessionId?: string | null }[] };
    const shown = new Set(ov.activeAgents.map((a) => a.orcaSessionId));
    assert.equal(shown.has(ids.archived), false, "ARCHIVED 会话不得进入 activeAgents");
    assert.equal(shown.has(ids.closed), false, "' Closed ' 会话不得进入 activeAgents");
    assert.equal(shown.has(ids.open), true, "开放会话照常展示");
  });
});

describe("[R2 Major 3] 显式选中却无法反查的账号绝不借用 systemDefault 的 g:；仅 selectedAccountId 也产出 l:", () => {
  const key = (top: Record<string, unknown>, extraRateLimits: Record<string, unknown> = {}) =>
    extractUsageAccountKey({ codex: top, rateLimits: { codex: { status: "ok" }, ...extraRateLimits } }, "codex", "codex", { status: "ok" }) as string | null;
  const sd = { providerAccountId: "acct_sd_default" };

  it("切换两个无法反查的 activeAccountId：各自产出不同的 l:，且都不等于 systemDefault 的 g:", () => {
    const sdKey = key({ systemDefault: sd });
    const a = key({ activeAccountId: "acc-one", systemDefault: sd });
    const b = key({ activeAccountId: "acc-two", systemDefault: sd });
    assert.match(String(sdKey), /^g:[0-9a-f]{12}$/);
    assert.match(String(a), /^l:[0-9a-f]{12}$/);
    assert.match(String(b), /^l:[0-9a-f]{12}$/);
    assert.notEqual(a, b);
    assert.notEqual(a, sdKey);
    const sel = key({ selectedAccountId: "acc-one", systemDefault: sd });
    assert.equal(sel, a, "selectedAccountId 与 activeAccountId 同值时产出同一 l:");
  });

  it("仅有 selectedAccountId（无 systemDefault）时产出 l: 而不是 null", () => {
    assert.match(String(key({ selectedAccountId: "only-selected" })), /^l:[0-9a-f]{12}$/);
  });

  it("选中的就是 systemDefault 本身，或无显式 ID 且 Orca 标注 Target=systemDefault 时才采用其 g:", () => {
    const sdKey = key({ systemDefault: sd });
    assert.equal(key({ activeAccountId: "sd-id", systemDefault: { id: "sd-id", ...sd } }), sdKey);
    assert.equal(key({ activeAccountId: null, accounts: [], systemDefault: sd }, { codexTarget: "systemDefault" }), sdKey);
  });
});

describe("[R2 Major 4] 弱键（l: 与旧版无前缀 12hex）跨机必须过冲突校验，合并结果与输入顺序完全无关", () => {
  const stable = (dto: ReturnType<typeof aggregateUsageFromInstances>) => JSON.stringify({ ...dto, generatedAt: "" });
  function permutations<T>(items: readonly T[]): T[][] {
    if (items.length <= 1) return [items.slice()];
    return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
  }

  it("旧版无前缀 12hex：同主机同 key 合并；跨主机 planType 冲突或 resetsAt 相差 >5s 时绝不合并；无冲突共享 resetsAt 时合并", () => {
    const dto = aggregateUsageFromInstances(
      [
        inst("h1", [
          { provider: "claude", status: "ok", planType: "pro", accountKey: "aabbccddeeff", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD },
          { provider: "codex", status: "ok", accountKey: "112233445566", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD },
          { provider: "gemini", status: "ok", accountKey: "abcdefabcdef", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD },
          { provider: "kimi", status: "ok", accountKey: "999999999999", sessionPercent: 10, updatedAt: T_OLD },
          { provider: "kimi", status: "ok", accountKey: "999999999999", weeklyPercent: 12, updatedAt: T_NEW },
        ]),
        inst("h2", [
          { provider: "claude", status: "ok", planType: "max", accountKey: "aabbccddeeff", sessionPercent: 20, sessionResetsAt: R, updatedAt: T_NEW },
          { provider: "codex", status: "ok", accountKey: "112233445566", sessionPercent: 20, sessionResetsAt: R_PLUS_60S, updatedAt: T_NEW },
          { provider: "gemini", status: "ok", accountKey: "abcdefabcdef", sessionPercent: 20, sessionResetsAt: R_PLUS_3S, updatedAt: T_NEW },
        ]),
      ],
      NOW,
    );
    assert.equal(accountsOf(dto, "claude").length, 2, "旧版哈希相等但 planType 冲突 -> 不合并");
    assert.equal(accountsOf(dto, "codex").length, 2, "旧版哈希相等但 resetsAt 相差 60s -> 不合并");
    assert.equal(accountsOf(dto, "gemini").length, 1, "旧版哈希相等且共享 resetsAt ±5s 内 -> 合并");
    assert.equal(accountsOf(dto, "kimi").length, 1, "同主机同旧版哈希 -> 同一账号");
  });

  it("链式兼容（A~B、B~C 但 A≁C）：B 为歧义节点不合并，任意输入顺序结果完全一致", () => {
    const hosts = [
      inst("h1", [{ provider: "claude", status: "ok", planType: "pro", accountKey: null, sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD }]),
      inst("h2", [{ provider: "claude", status: "ok", accountKey: null, sessionPercent: 20, sessionResetsAt: R_PLUS_3S, updatedAt: T_NEW }]),
      inst("h3", [{ provider: "claude", status: "ok", planType: "max", accountKey: null, sessionPercent: 30, sessionResetsAt: R, updatedAt: T_OLD }]),
    ];
    const outputs = permutations(hosts).map((order) => aggregateUsageFromInstances(order, NOW));
    for (const o of outputs) assert.equal(stable(o), stable(outputs[0]), "结果必须与输入顺序无关");
    assert.equal(accountsOf(outputs[0], "claude").length, 3, "h2 同时兼容两个互斥候选 -> 歧义，三者均独立");
  });

  it("两个不同 g: 互争同一弱键：弱键保持独立；一致的多主机弱键与唯一 g: 整体合并；乱序结果一致", () => {
    const contested = [
      inst("h1", [{ provider: "codex", status: "ok", accountKey: "g:111111111111", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD }]),
      inst("h2", [{ provider: "codex", status: "ok", accountKey: "g:222222222222", sessionPercent: 20, sessionResetsAt: R, updatedAt: T_OLD }]),
      inst("h3", [{ provider: "codex", status: "ok", accountKey: "l:cccccccccccc", sessionPercent: 30, sessionResetsAt: R_PLUS_3S, updatedAt: T_NEW }]),
    ];
    const contestedOut = permutations(contested).map((order) => aggregateUsageFromInstances(order, NOW));
    for (const o of contestedOut) assert.equal(stable(o), stable(contestedOut[0]));
    assert.equal(accountsOf(contestedOut[0], "codex").length, 3);

    const consistent = [
      inst("h1", [{ provider: "codex", status: "ok", accountKey: "g:111111111111", sessionPercent: 10, sessionResetsAt: R, updatedAt: T_OLD }]),
      inst("h2", [{ provider: "codex", status: "ok", accountKey: "l:dddddddddddd", sessionPercent: 20, sessionResetsAt: R_PLUS_3S, updatedAt: T_OLD }]),
      inst("h3", [{ provider: "codex", status: "ok", accountKey: null, sessionPercent: 30, sessionResetsAt: R, updatedAt: T_NEW }]),
    ];
    const consistentOut = permutations(consistent).map((order) => aggregateUsageFromInstances(order, NOW));
    for (const o of consistentOut) assert.equal(stable(o), stable(consistentOut[0]));
    const [acct] = accountsOf(consistentOut[0], "codex");
    assert.equal(accountsOf(consistentOut[0], "codex").length, 1);
    assert.deepEqual(acct.hosts, ["h1", "h2", "h3"]);
  });

  it("单主机内多行乱序：行顺序不影响结果", () => {
    const rows = [
      { provider: "kimi", status: "ok", accountKey: "l:eeeeeeeeeeee", sessionPercent: 10, updatedAt: T_OLD },
      { provider: "kimi", status: "ok", accountKey: "l:eeeeeeeeeeee", weeklyPercent: 33, updatedAt: T_OLD },
      { provider: "kimi", status: "ok", accountKey: null, monthlyPercent: 44, updatedAt: T_OLD },
    ];
    const outs = permutations(rows).map((r) => aggregateUsageFromInstances([inst("h1", r)], NOW));
    for (const o of outs) assert.equal(stable(o), stable(outs[0]));
  });
});

describe("[R2 Major 5] 3 台主机 × 8 个独有 bucket 同账号合并后完整返回 24 个，不再截断为 16", () => {
  it("24 个独有 bucket 全部保留", () => {
    const hostRows = (h: string, offset: number) =>
      inst(h, [
        {
          provider: "gemini",
          status: "ok",
          accountKey: "g:abababababab",
          buckets: Array.from({ length: 8 }, (_, i) => ({ name: `${h}-bucket-${i}`, usedPercent: offset + i, resetsAt: R })),
          updatedAt: offset === 0 ? T_NEW : T_OLD,
        },
      ]);
    const dto = aggregateUsageFromInstances([hostRows("h1", 0), hostRows("h2", 10), hostRows("h3", 20)], NOW);
    const [acct] = accountsOf(dto, "gemini");
    assert.equal(accountsOf(dto, "gemini").length, 1);
    assert.equal(acct.buckets.length, 24);
    for (const h of ["h1", "h2", "h3"]) {
      assert.equal(acct.buckets.filter((b) => b.name.startsWith(`${h}-`)).length, 8, `${h} 的 8 个独有 bucket 全部保留`);
    }
  });
});

describe("[R2 Minor 1] limit 统一整数归一化：limit=1.5 与 limit=1 等价，有剩余话题时返回 nextCursor", () => {
  it("normalizePageLimit", () => {
    assert.equal(normalizePageLimit(1.5, 30, 100), 1);
    assert.equal(normalizePageLimit("2.9", 30, 100), 2);
    assert.equal(normalizePageLimit(0.4, 30, 100), 1);
    assert.equal(normalizePageLimit(Number.NaN, 30, 100), 30);
    assert.equal(normalizePageLimit(undefined, 30, 100), 30);
    assert.equal(normalizePageLimit(1e9, 30, 100), 100);
  });

  it("listBotChats(limit=1.5)：返回 1 条且 nextCursor 非空，翻页结果与 limit=1 完全一致", async () => {
    const botId = await makeBot("frac");
    const now = Date.now();
    await makeSession({ botId, state: "waiting", lastActivityAt: new Date(now - 1000) });
    await makeSession({ botId, state: "waiting", lastActivityAt: new Date(now - 2000) });
    const frac = await listBotChats(db, admin, botId, { limit: 1.5 });
    const one = await listBotChats(db, admin, botId, { limit: 1 });
    assert.equal(frac.topics.length, 1);
    assert.ok(frac.nextCursor, "有剩余话题时必须返回 nextCursor");
    assert.equal(frac.nextCursor, one.nextCursor);
    const next = await listBotChats(db, admin, botId, { limit: 1.5, cursor: frac.nextCursor });
    assert.equal(next.topics.length, 1);
    assert.notEqual(next.topics[0].sessionId, frac.topics[0].sessionId);
    assert.equal(next.nextCursor, null);
  });
});

describe("[R3 Blocker] 邮箱脱敏最后三处边界：git@ 仅在真实 SSH/SCP 语法下保留、URL 查询串 / 片段不豁免、npm 带点 dist-tag 放行", () => {
  const check = (input: string, expected: string) => {
    assert.equal(redactSecrets(input), expected, input);
    assert.equal(sanitizeOrcaText(input), expected, input);
    assert.equal(redactEmails(input), expected, input);
  };

  it("(a) git@host 后跟空白 / 普通标签必须脱敏；后跟真实路径或紧邻 ssh / scp / git clone / git remote 才保留", () => {
    resetSensitiveEmails();
    check("Contact git@example.com: admin", `Contact ${REDACTED_EMAIL}: admin`);
    check("Contact git@example.com for access", `Contact ${REDACTED_EMAIL} for access`);
    check("git@example.com:admin", `${REDACTED_EMAIL}:admin`);
    for (const keep of [
      "git@github.com:org/repo.git",
      "git@host.example.com:/data/repo.git",
      "git@host.example.com:org/sub/repo.git",
      "git@host.example.com:./repo",
      "git@host.example.com:repo.git",
      "ssh -T git@github.com",
      "scp git@host.example.com:/data/a .",
      "git clone git@gitlab.company.example:group",
      "git clone --depth 1 git@gitlab.company.example:group",
      "git remote add origin git@example.com:org",
      "git remote set-url upstream git@example.com:org",
      "ssh://git@github.com/org/repo.git",
    ]) check(keep, keep);
  });

  it("(b) URL 查询串 / 片段中的邮箱必须脱敏，只有 URL 路径段内的 @ 豁免", () => {
    resetSensitiveEmails();
    check("https://example.com/reset?email=alice@example.invalid", `https://example.com/reset?email=${REDACTED_EMAIL}`);
    check("https://example.com/invite?to=bob@corp.example&x=1", `https://example.com/invite?to=${REDACTED_EMAIL}&x=1`);
    check("https://example.com/page#carol@corp.example", `https://example.com/page#${REDACTED_EMAIL}`);
    check("http://example.com?u=dave@corp.example", `http://example.com?u=${REDACTED_EMAIL}`);
    for (const keep of ["https://example.com/u/@alice.dev", "https://cdn.example.com/pkg@1.2.3/index.js", "https://cdn.example.com/npm/my-pkg@next.release/dist/a.js?v=1"]) check(keep, keep);
  });

  it("(c) npm 带点号 dist-tag 仅在安装命令上下文放行，普通邮箱照常脱敏", () => {
    resetSensitiveEmails();
    for (const keep of ["npm install my-pkg@next.release", "@scope/pkg@1.2.3-beta.1", "pkg@next.1", "pnpm add pkg@canary.experimental", "npm i my-pkg@beta.preview"]) check(keep, keep);
    check("alice@example.com", REDACTED_EMAIL);
    check("alice@example.invalid", REDACTED_EMAIL);
    check("alice@dev.io", REDACTED_EMAIL);
    check("alice@next.com", REDACTED_EMAIL);
    check("alice@dev.example.com", REDACTED_EMAIL);
    check("Alice.Smith@next.release", REDACTED_EMAIL);
  });
});

describe("[R3 Major 1] 普通项目成员 activeAgents：先按原始 orcaSessionId 过滤 ARCHIVED / closed，再脱敏置空", () => {
  it("管理员与普通项目成员双视角：ARCHIVED / closed 工作区均不出现在 activeAgents，成员侧 orcaSessionId / sessionId 置空", async () => {
    const inst =
      (await db.orcaInstance.findFirst({ where: { OR: [{ legacyHostId: hostId }, { nodeId }] } })) ??
      (await db.orcaInstance.create({ data: { installationId: `r3-inst-${suffix}`, name: "R3Host", legacyHostId: hostId, nodeId, lastHeartbeatAt: new Date() } }));
    const role = await db.role.create({ data: { key: `r3-role-${suffix}`, name: "成员", permissions: JSON.stringify(["orca:view", "pms:view"]), permVersion: 2, system: false } });
    const memberUser = await db.user.create({ data: { email: `r3-member-${suffix}@oa.test`, name: "R3 成员", passwordHash: "x", roleId: role.id } });
    const member = {
      ...makeAdmin(memberUser.id),
      name: "R3 成员",
      roleKey: "member",
      roleName: "成员",
      permissions: ["orca:view", "pms:view"],
      dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" },
      superAdmin: false,
    } as CurrentUser;
    const oaProject = await db.project.create({ data: { code: `R3${suffix}`.slice(0, 20).toUpperCase(), name: "R3 成员项目", ownerId: memberUser.id } });
    const repo = await db.orcaRepo.create({ data: { repoKey: `r3-repo-${suffix}`, hostId, orcaRepoId: `r3-orepo-${suffix}`, displayName: "R3Repo" } });
    const logical = await db.orcaProject.create({ data: { projectKey: `r3-proj-${suffix}`, kind: "git", displayName: "R3Logical" } });
    const setup = await db.orcaHostSetup.create({ data: { instanceId: inst.id, projectId: logical.id, orcaRepoId: `r3-orepo-${suffix}`, displayName: "R3Repo", kind: "git" } });
    await db.projectOrcaBinding.create({ data: { projectId: oaProject.id, repoId: repo.id, isPrimary: true, orcaProjectRefId: logical.id, defaultHostSetupId: setup.id } });

    const ids = { archived: `r3-ag-arch-${suffix}`, closed: `r3-ag-closed-${suffix}`, open: `r3-ag-open-${suffix}` };
    const states: Record<keyof typeof ids, string> = { archived: "ARCHIVED", closed: " Closed ", open: "waiting" };
    const wsKeys: Record<keyof typeof ids, string> = { archived: `r3-wt-archived-${suffix}`, closed: `r3-wt-closed-${suffix}`, open: `r3-wt-open-${suffix}` };
    for (const k of Object.keys(ids) as (keyof typeof ids)[]) {
      await db.orcaSession.create({
        data: { sessionKey: `${hostId}:r3ag:${ids[k]}`, hostId, instanceId: inst.id, orcaSessionId: ids[k], sessionKind: "workspace_agent", title: k, state: states[k], lastActivityAt: new Date(Date.now() + 60_000), sharedProjectId: oaProject.id, sharedAt: new Date(), sharedById: memberUser.id },
      });
      await db.orcaWorktree.create({
        data: {
          instanceId: inst.id,
          hostSetupId: setup.id,
          workspaceKey: wsKeys[k],
          kind: "git",
          name: `r3-${k}`,
          isMain: false,
          isArchived: false,
          agentsJson: JSON.stringify([{ agentType: "claude", state: "working", orcaSessionId: ids[k] }]),
          lastActivityAt: new Date(Date.now() + 60_000),
          lastSeenAt: new Date(),
        },
      });
    }

    type Agent = { workspaceKey: string; orcaSessionId?: string | null; sessionId?: string | null };
    const adminOv = (await loadOrcaOverview(db, admin)) as unknown as { activeAgents: Agent[] };
    const adminKeys = new Set(adminOv.activeAgents.map((a) => a.workspaceKey));
    assert.equal(adminKeys.has(wsKeys.archived), false, "管理员：ARCHIVED 不进 activeAgents");
    assert.equal(adminKeys.has(wsKeys.closed), false, "管理员：' Closed ' 不进 activeAgents");
    assert.equal(adminKeys.has(wsKeys.open), true, "管理员：开放会话照常展示");
    assert.equal(adminOv.activeAgents.find((a) => a.workspaceKey === wsKeys.open)?.orcaSessionId, ids.open, "管理员保留 orcaSessionId");

    const memberOv = (await loadOrcaOverview(db, member)) as unknown as { activeAgents: Agent[] };
    const memberKeys = new Set(memberOv.activeAgents.map((a) => a.workspaceKey));
    assert.equal(memberKeys.has(wsKeys.archived), false, "普通成员：ARCHIVED 不进 activeAgents");
    assert.equal(memberKeys.has(wsKeys.closed), false, "普通成员：' Closed ' 不进 activeAgents");
    assert.equal(memberKeys.has(wsKeys.open), true, "普通成员：可见项目的开放会话照常展示");
    for (const a of memberOv.activeAgents) {
      assert.equal(a.orcaSessionId, null, "普通成员侧 orcaSessionId 脱敏置空");
      assert.equal(a.sessionId, null, "普通成员侧 sessionId 置空");
    }
  });
});

describe("[R3 Major 2] 显式 activeAccountId / selectedAccountId 无法反查时，即使 codexTarget=systemDefault 也绝不借用 systemDefault 的 g:", () => {
  const key = (top: Record<string, unknown>, extraRateLimits: Record<string, unknown> = {}) =>
    extractUsageAccountKey({ codex: top, rateLimits: { codex: { status: "ok" }, ...extraRateLimits } }, "codex", "codex", { status: "ok" }) as string | null;
  const sd = { id: "sd-real-id", providerAccountId: "acct_sd_default" };
  const target = { codexTarget: "systemDefault" };

  it("两个不同的无法反查 activeAccountId / selectedAccountId 附 Target=systemDefault 分别产出不同的 l:", () => {
    const sdKey = key({ activeAccountId: null, accounts: [], systemDefault: sd }, target);
    assert.match(String(sdKey), /^g:[0-9a-f]{12}$/, "真机形态（activeAccountId: null）照常产出 systemDefault 的 g:");
    const a = key({ activeAccountId: "unresolved-a", accounts: [], systemDefault: sd }, target);
    const b = key({ activeAccountId: "unresolved-b", accounts: [], systemDefault: sd }, target);
    const selA = key({ selectedAccountId: "unresolved-a", systemDefault: sd }, target);
    const selC = key({ selectedAccountId: "unresolved-c", systemDefault: sd }, target);
    for (const k of [a, b, selA, selC]) {
      assert.match(String(k), /^l:[0-9a-f]{12}$/);
      assert.notEqual(k, sdKey, "绝不借用 systemDefault 的 g:");
    }
    assert.notEqual(a, b, "两个不同的显式 ID 不得共用同一键");
    assert.notEqual(selA, selC);
    assert.equal(selA, a, "selectedAccountId 与 activeAccountId 同值产出同一 l:");
  });

  it("显式 ID 能在 accounts / rateLimits.*Accounts / 对应的 currentAccount 中反查出云端身份时仍产出 g:；冲突的 currentAccount 不参与反查", () => {
    const viaAccounts = key({ activeAccountId: "acc-x", accounts: [{ id: "acc-x", providerAccountId: "acct_x" }], systemDefault: sd }, target);
    assert.equal(viaAccounts, key({ activeAccountId: null, systemDefault: { providerAccountId: "acct_x" } }));
    const viaRateLimits = key({ activeAccountId: "acc-y", systemDefault: sd }, { ...target, codexAccounts: [{ id: "acc-y", providerAccountId: "acct_y" }] });
    assert.equal(viaRateLimits, key({ activeAccountId: null, systemDefault: { providerAccountId: "acct_y" } }));
    const viaCurrent = key({ activeAccountId: "acc-z", currentAccount: { id: "acc-z", subject: "sub_z" }, systemDefault: sd }, target);
    assert.equal(viaCurrent, key({ activeAccountId: null, systemDefault: { subject: "sub_z" } }));
    const conflicting = key({ activeAccountId: "acc-q", currentAccount: { id: "someone-else", providerAccountId: "acct_other" }, systemDefault: sd }, target);
    assert.match(String(conflicting), /^l:[0-9a-f]{12}$/, "currentAccount 指向别的账号时不得借用其身份");
    assert.equal(key({ activeAccountId: "sd-real-id", systemDefault: sd }, target), sdKey(), "显式 ID 就是 systemDefault 自身时采用其 g:");
    function sdKey() {
      return key({ activeAccountId: null, accounts: [], systemDefault: sd });
    }
  });
});

describe("[R4 Blocker] 邮箱脱敏：URL 查询串 / 片段最优先、dist-tag 仅限安装上下文、%40 编码邮箱一律脱敏", () => {
  const check = (input: string, expected: string) => {
    assert.equal(redactSecrets(input), expected, input);
    assert.equal(sanitizeOrcaText(input), expected, input);
    assert.equal(redactEmails(input), expected, input);
  };

  it("(a) URL 查询串 / 片段与裸查询参数中的邮箱（含形似 dist-tag 者）一律脱敏", () => {
    resetSensitiveEmails();
    check("https://x.example.com/reset?email=alice@dev.shop", `https://x.example.com/reset?email=${REDACTED_EMAIL}`);
    check("https://x.example.com/p#contact=alice@dev.shop", `https://x.example.com/p#contact=${REDACTED_EMAIL}`);
    check("https://x.example.com/a?x=1&to=my-pkg@next.release", `https://x.example.com/a?x=1&to=${REDACTED_EMAIL}`);
    check("?email=alice@dev.shop", `?email=${REDACTED_EMAIL}`);
    check("#contact=alice@dev.shop", `#contact=${REDACTED_EMAIL}`);
  });

  it("(c) 脱离安装上下文的邮箱与 dist-tag 形态一律脱敏；安装上下文中的 dist-tag 才放行", () => {
    resetSensitiveEmails();
    for (const [input, expected] of [
      ["alice@dev.shop", REDACTED_EMAIL],
      ["contact alice@dev.shop please", `contact ${REDACTED_EMAIL} please`],
      ["alice@example.com", REDACTED_EMAIL],
      ["npm install alice@example.com", `npm install ${REDACTED_EMAIL}`],
      ["echo my-pkg@review.ready", `echo ${REDACTED_EMAIL}`],
      ["my-pkg@next.release", REDACTED_EMAIL],
    ] as const) check(input, expected);
    for (const keep of [
      "https://cdn.example.com/pkg@1.2.3/index.js",
      "https://example.com/u/@alice.dev",
      "https://user@host.example.com/x",
      "https://cdn.example.com/npm/my-pkg@next.release/dist/a.js?v=1",
      "npm install my-pkg@review.ready",
      "npm i my-pkg@next.dev",
      "npm add my-pkg@next.release",
      "pnpm add my-pkg@next.dev",
      "pnpm i my-pkg@review.ready",
      "yarn add my-pkg@next.release",
      "bun add my-pkg@next.dev",
      "npx my-pkg@review.ready",
      "npm i -D foo my-pkg@beta.preview",
      'cd app && pnpm add "my-pkg@next.dev"',
    ]) check(keep, keep);
  });

  it("(b) %40 / %2540 编码邮箱无任何豁免，一律脱敏", () => {
    resetSensitiveEmails();
    check("https://x.example.com/r?email=alice%40example.com", `https://x.example.com/r?email=${REDACTED_EMAIL}`);
    check("user%40dev.shop", REDACTED_EMAIL);
    check("to=bob%2540corp.example", `to=${REDACTED_EMAIL}`);
    check("npm install alice%40example.com", `npm install ${REDACTED_EMAIL}`);
    for (const out of [
      redactSecrets("https://x.example.com/r?email=alice%40example.com"),
      redactSecrets("user%40dev.shop"),
      redactSecrets("to=bob%2540corp.example"),
    ]) {
      assert.ok(!/%(?:25)*40[A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+/i.test(out), `输出不得残留 %40 编码邮箱域名：${out}`);
    }
  });
});

describe("[R4 Major] 显式 selectedId 无法反查时，行元数据指向别的账号 / 共享 systemDefault 身份即冲突，跳过 rowHash 产出独立 l:", () => {
  const sd = { id: "sd-real-id", providerAccountId: "acct_sd_default", email: "default@example.com" };
  const defaultRow = {
    status: "ok",
    session: { usedPercent: 10 },
    usageMetadata: { account: { id: "sd-real-id", providerAccountId: "acct_sd_default", email: "Default@Example.com" } },
  };
  const keyOf = (top: Record<string, unknown>, row: Record<string, unknown> = defaultRow) => {
    const usage = collectUsageFromAccountResult({ codex: top, rateLimits: { codexTarget: "systemDefault", codex: row } });
    const entry = usage.find((u: { provider?: string }) => u.provider === "codex") as { accountKey?: string | null } | undefined;
    return entry?.accountKey ?? null;
  };

  it("systemDefault 形态行元数据 + 无法反查的显式 ID：各自产出不同 l:，且不同于默认 g:", () => {
    const def = keyOf({ activeAccountId: null, accounts: [], systemDefault: sd });
    assert.match(String(def), /^g:[0-9a-f]{12}$/, "activeAccountId: null + accounts: [] 仍产出默认 g:");
    const a = keyOf({ activeAccountId: "unresolved-a", accounts: [], systemDefault: sd });
    const b = keyOf({ activeAccountId: "unresolved-b", accounts: [], systemDefault: sd });
    const selA = keyOf({ selectedAccountId: "unresolved-a", accounts: [], systemDefault: sd });
    for (const k of [a, b, selA]) {
      assert.match(String(k), /^l:[0-9a-f]{12}$/);
      assert.notEqual(k, def, "绝不借用行元数据 / systemDefault 的 g:");
    }
    assert.notEqual(a, b, "两个不同的显式 ID 不得共用同一键");
    assert.equal(selA, a, "selectedAccountId 与 activeAccountId 同值产出同一 l:");
  });

  it("行元数据缺失账号 id 但携带 systemDefault 的 providerAccountId / email（大小写不同）/ accountId 时仍判冲突", () => {
    const def = keyOf({ activeAccountId: null, accounts: [], systemDefault: sd });
    const pidOnly = keyOf({ activeAccountId: "unresolved-a", accounts: [], systemDefault: sd }, { status: "ok", usageMetadata: { providerAccountId: "acct_sd_default" } });
    const emailOnly = keyOf({ activeAccountId: "unresolved-a", accounts: [], systemDefault: sd }, { status: "ok", usageMetadata: { email: "DEFAULT@example.com" } });
    const rowAccountId = keyOf({ activeAccountId: "unresolved-a", accounts: [], systemDefault: sd }, { status: "ok", accountId: "sd-real-id", usageMetadata: { providerAccountId: "pid_unrelated" } });
    for (const k of [pidOnly, emailOnly, rowAccountId]) {
      assert.match(String(k), /^l:[0-9a-f]{12}$/);
      assert.notEqual(k, def);
    }
    assert.equal(pidOnly, emailOnly, "同一显式 ID 的冲突兜底键一致");
    assert.equal(pidOnly, rowAccountId);
  });

  it("无冲突场景照常：accounts 反查命中 / 行元数据账号 id 等于显式 ID / 显式 ID 即 systemDefault 自身", () => {
    const anti = keyOf({ activeAccountId: "acc-x", accounts: [{ id: "acc-x", email: "x@example.com" }], systemDefault: sd });
    const emailX = keyOf({ activeAccountId: null, accounts: [], systemDefault: { email: "x@example.com" } }, { status: "ok" });
    assert.match(String(anti), /^g:[0-9a-f]{12}$/);
    assert.equal(anti, emailX, "Antigravity 反查命中后按 x@example.com 产出 g:");
    const def = keyOf({ activeAccountId: null, accounts: [], systemDefault: sd });
    assert.notEqual(anti, def, "不得混用默认账号的 g:");
    const rowMatch = keyOf({ activeAccountId: "acc-y", accounts: [], systemDefault: sd }, { status: "ok", usageMetadata: { account: { id: "acc-y", providerAccountId: "pid_y" } } });
    assert.match(String(rowMatch), /^g:[0-9a-f]{12}$/, "行元数据账号 id 与显式 ID 一致时照常采用 rowHash");
    const sdSelf = keyOf({ activeAccountId: "sd-real-id", accounts: [], systemDefault: sd });
    assert.equal(sdSelf, def, "显式 ID 就是 systemDefault 自身时采用默认 g:");
  });
});

describe("[R4 Minor] activeAgents 分批扫描：30 个更新的已关闭会话不挤出更旧的开放会话", () => {
  it("管理员与普通成员双视角：开放工作区照常出现，30 个 closed / ARCHIVED 工作区均不出现", async () => {
    const inst =
      (await db.orcaInstance.findFirst({ where: { OR: [{ legacyHostId: hostId }, { nodeId }] } })) ??
      (await db.orcaInstance.create({ data: { installationId: `r4-inst-${suffix}`, name: "R4Host", legacyHostId: hostId, nodeId, lastHeartbeatAt: new Date() } }));
    const role = await db.role.create({ data: { key: `r4-role-${suffix}`, name: "成员", permissions: JSON.stringify(["orca:view", "pms:view"]), permVersion: 2, system: false } });
    const memberUser = await db.user.create({ data: { email: `r4-member-${suffix}@oa.test`, name: "R4 成员", passwordHash: "x", roleId: role.id } });
    const member = {
      ...makeAdmin(memberUser.id),
      name: "R4 成员",
      roleKey: "member",
      roleName: "成员",
      permissions: ["orca:view", "pms:view"],
      dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" },
      superAdmin: false,
    } as CurrentUser;
    const oaProject = await db.project.create({ data: { code: `R4${suffix}`.slice(0, 20).toUpperCase(), name: "R4 成员项目", ownerId: memberUser.id } });
    const repo = await db.orcaRepo.create({ data: { repoKey: `r4-repo-${suffix}`, hostId, orcaRepoId: `r4-orepo-${suffix}`, displayName: "R4Repo" } });
    const logical = await db.orcaProject.create({ data: { projectKey: `r4-proj-${suffix}`, kind: "git", displayName: "R4Logical" } });
    const setup = await db.orcaHostSetup.create({ data: { instanceId: inst.id, projectId: logical.id, orcaRepoId: `r4-orepo-${suffix}`, displayName: "R4Repo", kind: "git" } });
    await db.projectOrcaBinding.create({ data: { projectId: oaProject.id, repoId: repo.id, isPrimary: true, orcaProjectRefId: logical.id, defaultHostSetupId: setup.id } });

    const now = Date.now();
    const closedStates = ["closed", "ARCHIVED", " Closed "];
    const closedKeys: string[] = [];
    for (let i = 0; i < 30; i++) {
      const wsKey = `r4-wt-closed-${i}-${suffix}`;
      closedKeys.push(wsKey);
      const sessId = `r4-ag-closed-${i}-${suffix}`;
      await db.orcaSession.create({
        data: { sessionKey: `${hostId}:r4ag:${sessId}`, hostId, instanceId: inst.id, orcaSessionId: sessId, sessionKind: "workspace_agent", title: `closed-${i}`, state: closedStates[i % 3], lastActivityAt: new Date(now + 600_000 + i * 1000), sharedProjectId: oaProject.id, sharedAt: new Date(), sharedById: memberUser.id },
      });
      await db.orcaWorktree.create({
        data: {
          instanceId: inst.id,
          hostSetupId: setup.id,
          workspaceKey: wsKey,
          kind: "git",
          name: `r4-closed-${i}`,
          isMain: false,
          isArchived: false,
          agentsJson: JSON.stringify([{ agentType: "claude", state: "working", orcaSessionId: sessId }]),
          lastActivityAt: new Date(now + 600_000 + i * 1000),
          lastSeenAt: new Date(),
        },
      });
    }
    const openKey = `r4-wt-open-${suffix}`;
    const openSessId = `r4-ag-open-${suffix}`;
    await db.orcaSession.create({
      data: { sessionKey: `${hostId}:r4ag:${openSessId}`, hostId, instanceId: inst.id, orcaSessionId: openSessId, sessionKind: "workspace_agent", title: "open", state: "waiting", lastActivityAt: new Date(now - 3600_000), sharedProjectId: oaProject.id, sharedAt: new Date(), sharedById: memberUser.id },
    });
    await db.orcaWorktree.create({
      data: {
        instanceId: inst.id,
        hostSetupId: setup.id,
        workspaceKey: openKey,
        kind: "git",
        name: "r4-open",
        isMain: false,
        isArchived: false,
        agentsJson: JSON.stringify([{ agentType: "claude", state: "working", orcaSessionId: openSessId }]),
        lastActivityAt: new Date(now - 3600_000),
        lastSeenAt: new Date(),
      },
    });

    type Agent = { workspaceKey: string; orcaSessionId?: string | null; sessionId?: string | null };
    for (const [label, user] of [["管理员", admin], ["普通成员", member]] as const) {
      const ov = (await loadOrcaOverview(db, user)) as unknown as { activeAgents: Agent[] };
      const keys = new Set(ov.activeAgents.map((a) => a.workspaceKey));
      assert.ok(keys.has(openKey), `${label}：更旧的开放会话不得被 30 个已关闭会话挤出`);
      for (const k of closedKeys) assert.equal(keys.has(k), false, `${label}：已关闭工作区 ${k} 不出现`);
      assert.ok(ov.activeAgents.length <= 30, `${label}：activeAgents 最多 30 条`);
    }
    const memberOv = (await loadOrcaOverview(db, member)) as unknown as { activeAgents: Agent[] };
    for (const a of memberOv.activeAgents) {
      assert.equal(a.orcaSessionId, null, "普通成员侧 orcaSessionId 脱敏置空");
      assert.equal(a.sessionId, null, "普通成员侧 sessionId 置空");
    }
  });
});

describe("[R5 Blocker] % 编码邮箱（含编码点号与混合形态）一律脱敏且无解码残留", () => {
  const check = (input: string, expected: string) => {
    assert.equal(redactSecrets(input), expected, input);
    assert.equal(sanitizeOrcaText(input), expected, input);
    assert.equal(redactEmails(input), expected, input);
  };

  it("编码 @ 与编码点号的各种组合一律脱敏，双重 decode 后无 @example 残留", async () => {
    resetSensitiveEmails();
    const cases: [string, string][] = [
      ["alice%40example%2Einvalid", REDACTED_EMAIL],
      ["alice%2540example%252Einvalid", REDACTED_EMAIL],
      ["alice%40example%2einvalid", REDACTED_EMAIL],
      ["alice@example%2Einvalid", REDACTED_EMAIL],
      ["a%2Eb%40example.com", REDACTED_EMAIL],
      ["https://x.example.com/r?email=alice%40example.com", `https://x.example.com/r?email=${REDACTED_EMAIL}`],
      ["user%40dev.shop", REDACTED_EMAIL],
      ["to=bob%2540corp.example", `to=${REDACTED_EMAIL}`],
      ["npm install alice%40example.com", `npm install ${REDACTED_EMAIL}`],
    ];
    for (const [input, expected] of cases) {
      check(input, expected);
      for (const out of [redactSecrets(input), sanitizeOrcaText(input), redactEmails(input)]) {
        let dd = out;
        try { dd = decodeURIComponent(decodeURIComponent(out)); } catch { /* ignore */ }
        assert.equal(dd.includes("@example"), false, `双重 decode 后不得残留 @example：${input} → ${dd}`);
      }
    }
    // a%2Eb%40example.com 不得残留 local 片段
    const out = redactSecrets("a%2Eb%40example.com");
    assert.equal(out, REDACTED_EMAIL, "整个编码邮箱（含编码 local 点号）整体脱敏，无 local 残留");
    // 性能：不得出现灾难性回溯
    await assertLinearTime("编码邮箱正则不得灾难性回溯：a.", redactSecrets, (n) => "a.".repeat(n), 25_000);
    await assertLinearTime("编码邮箱正则不得灾难性回溯：%2E", redactSecrets, (n) => "%2E".repeat(n), 16_000);
  });
});

describe("[R5 Major] 安装上下文 dist-tag 多段标签：末段非窄口径邮箱 TLD 或首段词根才放行", () => {
  const check = (input: string, expected: string) => {
    assert.equal(redactSecrets(input), expected, input);
    assert.equal(sanitizeOrcaText(input), expected, input);
    assert.equal(redactEmails(input), expected, input);
  };

  it("多段 dist-tag 放行；邮箱形态即便在安装上下文也照脱；脱离安装上下文一律脱敏", () => {
    resetSensitiveEmails();
    for (const keep of [
      "npm install my-pkg@review.ready.team",
      "npm install my-pkg@review.ready",
      "pnpm add my-pkg@next.dev",
      "npx my-pkg@next.release.team",
      "npm install my-pkg@next.release",
      "npm i my-pkg@beta.preview",
    ]) check(keep, keep);
    for (const [input, expected] of [
      ["npm install alice@example.com", `npm install ${REDACTED_EMAIL}`],
      ["npm install alice@mail.example.com", `npm install ${REDACTED_EMAIL}`],
      ["my-pkg@review.ready.team", REDACTED_EMAIL],
      ["echo my-pkg@next.release.team", `echo ${REDACTED_EMAIL}`],
      ["alice@dev.shop", REDACTED_EMAIL],
    ] as const) check(input, expected);
  });
});

describe("[R5 Major] 统一冲突口径：无 id 的 currentAccount 共享 systemDefault 身份不再错挂 g:；行元数据 flat id 参与冲突判定", () => {
  const key = (top: Record<string, unknown>, row: Record<string, unknown> = { status: "ok" }, extraRateLimits: Record<string, unknown> = {}) =>
    extractUsageAccountKey({ codex: top, rateLimits: { codex: row, codexTarget: "systemDefault", ...extraRateLimits } }, "codex", "codex", row) as string | null;
  const sd = { id: "sd-real-id", providerAccountId: "acct_sd_default", email: "default@example.com" };

  it("(a) id-less currentAccount 携带 systemDefault providerAccountId / email（大小写不同）+ 无法反查显式 ID → 各自独立 l:", () => {
    const def = key({ activeAccountId: null, accounts: [], systemDefault: sd });
    assert.match(String(def), /^g:[0-9a-f]{12}$/);
    const aPid = key({ activeAccountId: "unresolved-a", accounts: [], currentAccount: { providerAccountId: "acct_sd_default" }, systemDefault: sd });
    const bPid = key({ activeAccountId: "unresolved-b", accounts: [], currentAccount: { providerAccountId: "acct_sd_default" }, systemDefault: sd });
    const aMail = key({ activeAccountId: "unresolved-a", accounts: [], currentAccount: { email: "DEFAULT@example.com" }, systemDefault: sd });
    for (const k of [aPid, bPid, aMail]) {
      assert.match(String(k), /^l:[0-9a-f]{12}$/);
      assert.notEqual(k, def, "绝不错挂 systemDefault 的 g:");
    }
    assert.notEqual(aPid, bPid);
    assert.equal(aPid, aMail, "同一显式 ID 产出同一 l:");
  });

  it("(b) 行元数据 flat usageMetadata.id 参与冲突：指向别的账号 → l:；等于显式 ID → 照常 rowHash g:", () => {
    const def = key({ activeAccountId: null, accounts: [], systemDefault: sd });
    const other = key(
      { activeAccountId: "unresolved-a", accounts: [], systemDefault: sd },
      { status: "ok", usageMetadata: { id: "other-acc", providerAccountId: "acct_other" } },
    );
    assert.match(String(other), /^l:[0-9a-f]{12}$/);
    assert.notEqual(other, def);
    const self = key(
      { activeAccountId: "unresolved-a", accounts: [], systemDefault: sd },
      { status: "ok", usageMetadata: { id: "unresolved-a", providerAccountId: "acct_a" } },
    );
    const gA = key({ activeAccountId: null, systemDefault: { providerAccountId: "acct_a" } });
    assert.equal(self, gA, "行元数据 id 与显式 ID 一致时照常采用 rowHash");
  });

  it("(c) id-less currentAccount 携带非默认身份（subject）照常产出该身份 g:", () => {
    const c = key({ activeAccountId: "unresolved-a", accounts: [], currentAccount: { subject: "sub_z" }, systemDefault: sd });
    const gZ = key({ activeAccountId: null, systemDefault: { subject: "sub_z" } });
    assert.match(String(c), /^g:[0-9a-f]{12}$/);
    assert.equal(c, gZ);
  });

  it("(d) Antigravity 跨机同账号 g: 一致性保持不变", () => {
    const win = key({ activeAccountId: "uuid-win", currentAccount: { id: "uuid-win", subject: "google-sub-1", email: "Owner@Company.Example" } });
    const mac = key({ activeAccountId: "uuid-mac", currentAccount: { id: "uuid-mac", subject: "google-sub-1", email: "owner@company.example" } });
    assert.ok(win);
    assert.equal(win, mac, "跨机同 subject/email 依旧产出一致 g:");
  });
});

describe("[R6 Blocker] 任意字符百分号编码的邮箱（1 层 / 2 层）一律脱敏，普通百分号编码不误伤", () => {
  const outputs = (input: string) => [redactSecrets(input), sanitizeOrcaText(input), redactEmails(input)];
  const decodeTwice = (s: string) => {
    let out = s;
    for (let i = 0; i < 2; i++) {
      try {
        out = decodeURIComponent(out);
      } catch {
        out = out.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
      }
    }
    return out;
  };

  it("@ / 点号 / 普通字母任意组合编码：整段替换为 [REDACTED_EMAIL]，两轮解码后无邮箱残留", () => {
    resetSensitiveEmails();
    const cases: [string, string][] = [
      ["alice%40%65xample%2Einvalid", REDACTED_EMAIL],
      ["alice%2540%2565xample%252Einvalid", REDACTED_EMAIL],
      ["%61lice@example.invalid", REDACTED_EMAIL],
      ["%61%6C%69%63%65%40%65%78%61%6D%70%6C%65%2E%69%6E%76%61%6C%69%64", REDACTED_EMAIL],
      ["al%69ce@ex%61mple.inval%69d", REDACTED_EMAIL],
      ["alice%252540%252565xample%25252Einvalid", REDACTED_EMAIL],
      ["https://x.example.org/r?email=alice%40%65xample%2Einvalid&n=1", `https://x.example.org/r?email=${REDACTED_EMAIL}&n=1`],
      ["https://x.example.org/u/alice%40%65xample%2Einvalid/p", `https://x.example.org/u/${REDACTED_EMAIL}/p`],
      ["to%3Dalice%2540%2565xample%252Einvalid%26x", `to%3D${REDACTED_EMAIL}%26x`],
      ["联系 bob%40c%6Frp.example 处理", `联系 ${REDACTED_EMAIL} 处理`],
      ["npm install alice%40%65xample.com", `npm install ${REDACTED_EMAIL}`],
    ];
    for (const [input, expected] of cases) {
      for (const out of outputs(input)) {
        assert.equal(out, expected, input);
        assert.equal(EMAIL_LIKE.test(decodeTwice(out)), false, `两轮解码后不得残留邮箱：${input} → ${decodeTwice(out)}`);
      }
    }
  });

  it("不含邮箱的百分号编码原样保留；未编码的 SSH / npm / URL 路径豁免不受影响", () => {
    resetSensitiveEmails();
    for (const input of [
      "hello%20world",
      "%E4%B8%AD%E6%96%87",
      "https://example.com/path?q=100%25",
      "https://example.com/s?q=%E4%B8%AD%E6%96%87%20a%2Bb&p=50%25&r=%2Fhome",
      "折扣 100%25 off，进度 %2F %3A %40 单独出现",
      "https://cdn.example.com/pkg%401.2.3/index.js",
      "npm install %40scope%2Fpkg@1.2.3",
      "git clone git@github.com:org/repo%20name.git",
      "https://example.com/u/@alice.dev?tab=%E4%B8%AD",
      "npm install my-pkg@review.ready.team --tag%3Dx",
      "bad %ZZ %4 % tail",
    ]) {
      for (const out of outputs(input)) assert.equal(out, input, input);
    }
  });

  it("性能：超长百分号串与超长普通串线性完成", async () => {
    const inputs: [(n: number) => string, number][] = [
      [(n) => "%61".repeat(n), 20_000],
      [(n) => "%2540".repeat(n), 12_000],
      [(n) => "a%40".repeat(n), 15_000],
      [(n) => `${"x".repeat(n)}%40`, 60_000],
      [(n) => "%25".repeat(n), 30_000],
    ];
    for (const [input, n] of inputs) await assertLinearTime(`不得出现超线性耗时：${input(4)}…`, redactSecrets, input, n);
  });
});

describe("[R6 Major 1] botHome 标签页索引：按名字 / id 命中的多条目取并集；agents 缺失绝不当作权威空列表", () => {
  it("(a) 同一 Bot 分别以名字与 id 上报两条 botHome：两边的打开标签取并集，working 优先，互不覆盖", () => {
    const idx = botOpenTabIndex(
      [
        { botHome: true, bot: "Mimo_mac", agents: [{ orcaSessionId: "t-name", state: "working" }, { orcaSessionId: "t-both", state: "done" }] },
        { botHome: true, bot: "bot-uuid-1", agents: [{ orcaSessionId: "t-id", state: "working" }, { orcaSessionId: "t-both", state: "working" }] },
      ],
      true,
    );
    for (const keys of [["Mimo_mac", "bot-uuid-1"], ["bot-uuid-1", "Mimo_mac"]]) {
      const tabs = botOpenTabsFor(idx, keys);
      assert.ok(tabs);
      assert.equal(resolveBotChatState({ id: "t-name" }, tabs), "working", "按名字上报的条目里开着的话题");
      assert.equal(resolveBotChatState({ id: "t-id" }, tabs), "working", "按 id 上报的条目里开着的话题");
      assert.equal(resolveBotChatState({ id: "t-both" }, tabs), "working", "两条目都有时 working 优先");
      assert.equal(resolveBotChatState({ id: "t-closed-tab" }, tabs), "inactive", "两条目都没有 → inactive");
    }
    assert.equal(botOpenTabsFor(idx, ["OtherBot", "other-id"]), null, "其他 Bot 无条目 → null（fail-safe）");
    assert.equal(botOpenTabsFor(null, ["Mimo_mac"]), null);
  });

  it("(b) botHome 条目存在但 agents 缺失 / 非数组：不视为权威空列表，话题回落 waiting；另一条目带数组 agents 时以其为准", () => {
    for (const agents of [undefined, null, "oops", { 0: { orcaSessionId: "t1" } }]) {
      const idx = botOpenTabIndex([{ botHome: true, bot: { id: "bot-uuid-1", name: "Mimo_mac" }, ...(agents === undefined ? {} : { agents }) }], true);
      const tabs = botOpenTabsFor(idx, ["Mimo_mac", "bot-uuid-1"]);
      assert.equal(tabs, null, "无权威 agents → 无标签页信息");
      assert.equal(resolveBotChatState({ id: "t1" }, tabs), "waiting", "fail-safe：绝不误判 inactive");
      assert.equal(resolveBotChatState({ id: "t1" }, idx.get("Mimo_mac")), "waiting", "直接取条目也按非权威处理");
      assert.equal(resolveBotChatState({ id: "t1", closed: true }, tabs), "closed");
    }
    const mixed = botOpenTabIndex(
      [
        { botHome: true, bot: "Mimo_mac" },
        { botHome: true, bot: "bot-uuid-1", agents: [{ orcaSessionId: "t1", state: "working" }] },
      ],
      true,
    );
    const tabs = botOpenTabsFor(mixed, ["Mimo_mac", "bot-uuid-1"]);
    assert.ok(tabs);
    assert.equal(resolveBotChatState({ id: "t1" }, tabs), "working");
    assert.equal(resolveBotChatState({ id: "t2" }, tabs), "waiting", "另一条 botHome 缺 agents → 并集不完整，不得推断 inactive（见 R7 Major 1）");
  });

  it("collectLocalActivity 全链路：名字 + id 两条 botHome 取并集；仅有缺 agents 的 botHome 时全部回落 waiting", async () => {
    type OrcaRes = { ok: boolean; result?: unknown; error?: string; _meta?: unknown };
    const makeRunOrca = (worktrees: unknown[]) => async (args: string[]): Promise<OrcaRes> => {
      const cmd = args.slice(0, 2).join(" ");
      if (cmd === "worktree ps") return { ok: true, result: { installationId: "inst-r6", worktrees }, _meta: { runtimeId: "rt-r6" } };
      if (cmd === "bot list") return { ok: true, result: { bots: [{ id: "bot-uuid-1", name: "Mimo_mac", agent: "codex", paused: false }] } };
      if (cmd === "bot chats") {
        return { ok: true, result: { chats: [{ id: "home-c", title: "Home", home: true }, { id: "t-name", title: "A" }, { id: "t-id", title: "B" }, { id: "t-gone", title: "C" }] } };
      }
      if (cmd === "bot item") return { ok: true, result: { items: [] } };
      if (cmd === "orchestration worker-list") return { ok: true, result: { workers: [] } };
      if (cmd === "agent read") return { ok: false, error: "skip" };
      return { ok: true, result: {} };
    };
    const home = (bot: unknown, extra: Record<string, unknown>, n: number) => ({ worktreeId: `h${n}::/x/h${n}`, worktreeInstanceId: `h${n}-inst`, displayName: `Home${n}`, botHome: true, bot, ...extra });
    const states = async (worktrees: unknown[]) => {
      const activity = await collectLocalActivity({ runOrca: makeRunOrca(worktrees), stateCache: {}, state: { itemVersions: {} } });
      return new Map((activity.sessions as { orcaSessionId: string; state: string; sessionKind: string }[]).filter((s) => s.sessionKind === "bot_chat").map((s) => [s.orcaSessionId, s.state]));
    };
    const union = await states([
      home("Mimo_mac", { agents: [{ orcaSessionId: "t-name", agentType: "codex", state: "working" }] }, 1),
      home("bot-uuid-1", { agents: [{ orcaSessionId: "t-id", agentType: "codex", state: "working" }] }, 2),
    ]);
    assert.equal(union.get("t-name"), "working");
    assert.equal(union.get("t-id"), "working", "按 id 上报的 botHome 里开着的话题不被按名字的条目覆盖成 inactive");
    assert.equal(union.get("t-gone"), "inactive");
    assert.equal(union.get("home-c"), "waiting");

    const missing = await states([home("Mimo_mac", {}, 1)]);
    for (const id of ["t-name", "t-id", "t-gone", "home-c"]) assert.equal(missing.get(id), "waiting", `agents 缺失 fail-safe：${id}`);
  });
});

describe("[R6 Major 2] 已确认 inactive / closed 的 Bot 话题不被普通工作区 working 快照顶回活跃", () => {
  it("workspace_agent 快照（空行与带正文两种）不改 state、不广播；权威 bot_chat 同步才回开", async () => {
    const { POST: postPair } = await import("@/app/api/orca/bridge/pair/route");
    const { POST: postSync } = await import("@/app/api/orca/bridge/sync/route");
    const pair = await issueBridgePairToken(db, admin, { nodeName: `BlkR6-${suffix}` });
    const pairRes = await postPair(
      new NextRequest("http://127.0.0.1/api/orca/bridge/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: pair.code, platform: "darwin", bridgeVersion: "3.5.4" }),
      }),
    );
    assert.equal(pairRes.status, 200);
    const { token } = (await pairRes.json()) as { token: string };
    const sync = async (sessions: Record<string, unknown>[]) => {
      const res = await postSync(
        new NextRequest("http://127.0.0.1/api/orca/bridge/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            bridgeVersion: "3.5.4",
            platform: "darwin",
            hosts: [{ orcaHostId: "local", name: "BlkR6Host", kind: "local", platform: "darwin", online: true, sessions }],
          }),
        }),
      );
      assert.equal(res.status, 200, await res.clone().text());
    };
    const inactiveId = `blk-r6-inactive-${suffix}`;
    const closedId = `blk-r6-closed-${suffix}`;
    const botChat = (orcaSessionId: string, state: string) => ({ orcaSessionId, sessionKind: "bot_chat", title: "R6 话题", state });
    await sync([
      { ...botChat(inactiveId, "waiting"), entries: [{ seq: 0, kind: "message", role: "user", content: "问" }] },
      botChat(closedId, "waiting"),
    ]);
    await sync([botChat(inactiveId, "inactive"), botChat(closedId, "closed")]);
    const rowOf = (orcaSessionId: string) => db.orcaSession.findFirstOrThrow({ where: { orcaSessionId } });
    const inactiveRow = await rowOf(inactiveId);
    const closedRow = await rowOf(closedId);
    assert.equal(inactiveRow.state, "inactive");
    assert.equal(closedRow.state, "closed");

    const agent = (orcaSessionId: string, extra: Record<string, unknown> = {}) => ({ orcaSessionId, sessionKind: "workspace_agent", title: "codex", state: "working", worktreeName: "feat-x", agent: "codex", ...extra });
    for (const [label, extra] of [
      ["空 workspace_agent 快照", {}],
      ["带正文的 workspace_agent 快照", { entries: [{ seq: 5, kind: "message", role: "assistant", content: "工作区输出" }], lastSaid: "工作区输出" }],
    ] as const) {
      published.length = 0;
      await sync([agent(inactiveId, extra), agent(closedId, extra)]);
      const a = await rowOf(inactiveId);
      const c = await rowOf(closedId);
      assert.equal(a.state, "inactive", `${label}：inactive 话题不得被顶回 working`);
      assert.equal(a.sessionKind, "bot_chat");
      assert.equal(c.state, "closed", `${label}：closed 话题保持关闭`);
      assert.equal(
        published.some((p) => p.event.type === "orca.session.updated" && (p.event.sessionId === a.id || p.event.sessionId === c.id)),
        false,
        `${label}：不得广播激活`,
      );
    }

    // 同一次同步里 bot_chat（inactive）与工作区快照（working）并存：仍以权威 Bot 视角为准
    await sync([agent(inactiveId), botChat(inactiveId, "inactive")]);
    assert.equal((await rowOf(inactiveId)).state, "inactive");

    // 权威 Bot 聊天同步（标签页重新打开）才回开并广播
    published.length = 0;
    await sync([botChat(inactiveId, "working")]);
    const reopened = await rowOf(inactiveId);
    assert.equal(reopened.state, "working");
    const ev = published.find((p) => p.event.type === "orca.session.updated" && p.event.sessionId === reopened.id);
    assert.ok(ev, "权威回开必须广播");
    assert.equal(ev.event.state, "working");

    // 活跃的 bot_chat 遇到工作区 working 快照照常刷新状态（未回归）
    await sync([botChat(inactiveId, "waiting")]);
    await sync([agent(inactiveId)]);
    assert.equal((await rowOf(inactiveId)).state, "working");
  });
});

describe("[R7 Blocker] 多层百分号编码（含把十六进制数字本身再编码）的邮箱一律脱敏", () => {
  const outputs = (input: string) => [redactSecrets(input), sanitizeOrcaText(input), redactEmails(input)];
  const decodeRounds = (s: string, rounds: number) => {
    let out = s;
    for (let i = 0; i < rounds; i++) out = out.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    return out;
  };

  it("decodePercentWithSpanMap：逐轮解码并合成回到原文的区间映射与 wasEncoded 标记", () => {
    const raw = "a%25%34%30b";
    const r1 = decodePercentWithSpanMap(raw);
    assert.equal(r1.text, "a%40b");
    assert.deepEqual(r1.start, [0, 1, 4, 7, 10]);
    assert.deepEqual(r1.end, [1, 4, 7, 10, 11]);
    assert.deepEqual(r1.enc, [false, true, true, true, false]);
    const r2 = decodePercentWithSpanMap(r1.text, r1);
    assert.equal(r2.text, "a@b");
    assert.deepEqual(r2.start, [0, 1, 10]);
    assert.deepEqual(r2.end, [1, 10, 11]);
    assert.deepEqual(r2.enc, [false, true, false]);
    assert.equal(decodePercentWithSpanMap("plain %ZZ %4").units, 0);
    assert.equal(decodePercentWithSpanMap("%E4%B8%AD").text, "\uFFFD\uFFFD\uFFFD", "非 ASCII 字节以占位符顶替");
  });

  it("第二层连十六进制数字也编码：整段替换，原文及 1 ~ 3 轮解码后均无邮箱残留", () => {
    resetSensitiveEmails();
    const cases: [string, string][] = [
      ["alice%25%34%30example.invalid", REDACTED_EMAIL],
      ["alice%2540%25%36%35xample%252Einvalid", REDACTED_EMAIL],
      ["alice%40%65xample%2Einvalid", REDACTED_EMAIL],
      ["alice%25%34%30%25%36%35xample%25%32%45invalid", REDACTED_EMAIL],
      ["%25%36%31lice%25%34%30example%25%32%65invalid", REDACTED_EMAIL],
      ["alice%25%32%35%34%30example.invalid", REDACTED_EMAIL],
      ["https://x.example.org/r?email=alice%25%34%30example.invalid&n=1", `https://x.example.org/r?email=${REDACTED_EMAIL}&n=1`],
      ["https://x.example.org/u/alice%25%34%30example.invalid/p", `https://x.example.org/u/${REDACTED_EMAIL}/p`],
      ["联系 bob%25%34%30corp.example 与 carol%40corp.example 处理", `联系 ${REDACTED_EMAIL} 与 ${REDACTED_EMAIL} 处理`],
      // 只在第 1 轮解码结果里成立、再解一层反而不成形的邮箱也要命中
      ["x alice%40example.com%252D y", `x ${REDACTED_EMAIL}%252D y`],
    ];
    for (const [input, expected] of cases) {
      for (const out of outputs(input)) {
        assert.equal(out, expected, input);
        for (let rounds = 0; rounds <= 3; rounds++) {
          assert.equal(EMAIL_LIKE.test(decodeRounds(out, rounds)), false, `${rounds} 轮解码后不得残留邮箱：${input} → ${decodeRounds(out, rounds)}`);
        }
      }
    }
  });

  it("不含邮箱的百分号编码与未编码豁免零误伤", () => {
    resetSensitiveEmails();
    for (const input of [
      "hello%20world",
      "%E4%B8%AD%E6%96%87",
      "https://example.com/path?q=100%25",
      "https://example.com/s?q=%25%34%30&p=%2540&r=%25%32%45",
      "进度 %25%34%30 与 %25%36%35 单独出现",
      "https://cdn.example.com/pkg%25%34%301.2.3/index.js",
      "git clone git@github.com:org/repo%2520name.git",
      "npm install my-pkg@review.ready.team --tag%253Dx",
      "bad %ZZ %4 %25%ZZ % tail",
    ]) {
      for (const out of outputs(input)) assert.equal(out, input, input);
    }
  });

  it("性能：多轮解码在超长输入上仍线性完成", async () => {
    const inputs: [(n: number) => string, number][] = [
      [(n) => "%25%34%30".repeat(n), 8_000],
      [(n) => "a%25%34%30b.co ".repeat(n), 4_000],
      [(n) => "%2525".repeat(n), 12_000],
      [(n) => `${"x".repeat(n)}%25%34%30`, 60_000],
    ];
    for (const [input, n] of inputs) await assertLinearTime(`不得出现超线性耗时：${input(2)}…`, redactSecrets, input, n);
  });
});

describe("[R7 Major 1] 同 Bot 多条 botHome 部分缺 agents 数组：并集不完整，缺席话题保持 waiting 而非 inactive", () => {
  it("1 条完整 + 1 条缺 agents：已知打开的标签照常取实时状态，其余未归档话题 waiting；全部完整时才判 inactive", () => {
    for (const agents of [undefined, null, "oops", {}]) {
      for (const order of [0, 1]) {
        const complete = { botHome: true, bot: "Mimo_mac", agents: [{ orcaSessionId: "t-open", state: "working" }, { orcaSessionId: "t-idle", state: "done" }] };
        const partial = { botHome: true, bot: "bot-uuid-1", ...(agents === undefined ? {} : { agents }) };
        const idx = botOpenTabIndex(order ? [partial, complete] : [complete, partial], true);
        const tabs = botOpenTabsFor(idx, ["Mimo_mac", "bot-uuid-1"]);
        assert.ok(tabs);
        assert.equal(tabs.hasIncompleteBotHome, true);
        assert.equal(resolveBotChatState({ id: "t-open" }, tabs), "working");
        assert.equal(resolveBotChatState({ id: "t-idle" }, tabs), "waiting");
        assert.equal(resolveBotChatState({ id: "t-in-partial-home" }, tabs), "waiting", "可能开在缺 agents 的那条 botHome 里，绝不误标 inactive");
        assert.equal(resolveBotChatState({ id: "t-archived", closed: true }, tabs), "closed", "硬关闭不受影响");
        assert.equal(resolveBotChatState({ id: "home-c", home: true }, tabs), "waiting");
      }
    }
    // 同一个键（都按名字上报）下的两条 botHome 一条完整一条缺 agents，同样不完整
    const sameKey = botOpenTabsFor(botOpenTabIndex([{ botHome: true, bot: "Mimo_mac", agents: [] }, { botHome: true, bot: "Mimo_mac" }], true), ["Mimo_mac", "bot-uuid-1"]);
    assert.equal(resolveBotChatState({ id: "t1" }, sameKey), "waiting");
    // 对照：两条都完整 → 缺席话题 inactive；别的 Bot 的缺 agents 条目不影响本 Bot
    const full = botOpenTabsFor(
      botOpenTabIndex([{ botHome: true, bot: "Mimo_mac", agents: [{ orcaSessionId: "t-open", state: "working" }] }, { botHome: true, bot: "bot-uuid-1", agents: [] }, { botHome: true, bot: "OtherBot" }], true),
      ["Mimo_mac", "bot-uuid-1"],
    );
    assert.ok(full);
    assert.equal(full.hasIncompleteBotHome, false);
    assert.equal(resolveBotChatState({ id: "t-open" }, full), "working");
    assert.equal(resolveBotChatState({ id: "t-gone" }, full), "inactive");
  });

  it("collectLocalActivity 全链路：完整 botHome + 缺 agents 的 botHome → 不在完整条目里的话题上报 waiting", async () => {
    type OrcaRes = { ok: boolean; result?: unknown; error?: string; _meta?: unknown };
    const makeRunOrca = (worktrees: unknown[]) => async (args: string[]): Promise<OrcaRes> => {
      const cmd = args.slice(0, 2).join(" ");
      if (cmd === "worktree ps") return { ok: true, result: { installationId: "inst-r7", worktrees }, _meta: { runtimeId: "rt-r7" } };
      if (cmd === "bot list") return { ok: true, result: { bots: [{ id: "bot-uuid-1", name: "Mimo_mac", agent: "codex", paused: false }] } };
      if (cmd === "bot chats") {
        return { ok: true, result: { chats: [{ id: "home-c", title: "Home", home: true }, { id: "t-name", title: "A" }, { id: "t-other", title: "B" }, { id: "t-arch", title: "C", closed: true }] } };
      }
      if (cmd === "bot item") return { ok: true, result: { items: [] } };
      if (cmd === "orchestration worker-list") return { ok: true, result: { workers: [] } };
      if (cmd === "agent read") return { ok: false, error: "skip" };
      return { ok: true, result: {} };
    };
    const home = (bot: unknown, extra: Record<string, unknown>, n: number) => ({ worktreeId: `h${n}::/x/h${n}`, worktreeInstanceId: `h${n}-inst`, displayName: `Home${n}`, botHome: true, bot, ...extra });
    const states = async (worktrees: unknown[]) => {
      const activity = await collectLocalActivity({ runOrca: makeRunOrca(worktrees), stateCache: {}, state: { itemVersions: {} } });
      return new Map((activity.sessions as { orcaSessionId: string; state: string; sessionKind: string }[]).filter((s) => s.sessionKind === "bot_chat").map((s) => [s.orcaSessionId, s.state]));
    };
    const partial = await states([home("Mimo_mac", { agents: [{ orcaSessionId: "t-name", agentType: "codex", state: "working" }] }, 1), home("bot-uuid-1", {}, 2)]);
    assert.equal(partial.get("t-name"), "working");
    assert.equal(partial.get("t-other"), "waiting", "另一条 botHome 缺 agents：不得推断 inactive");
    assert.equal(partial.get("t-arch"), "closed");
    const full = await states([home("Mimo_mac", { agents: [{ orcaSessionId: "t-name", agentType: "codex", state: "working" }] }, 1), home("bot-uuid-1", { agents: [] }, 2)]);
    assert.equal(full.get("t-other"), "inactive", "对照：两条都带 agents 数组时才判 inactive");
  });
});

describe("[R7 Major 2] bot_item.reply：发送前核对本机会话关闭态；已 handoff 送达的重试不重复发信、不换 requestId", () => {
  type CliResult = { ok: boolean; result?: Record<string, unknown>; error?: string };
  const basePayload = { botItemUid: "item-r7", itemNumber: 77, orcaBotId: "bot-r7", botName: "Mimo", chatOrcaSessionId: "sess-r7", expectedVersion: 3, questionEventId: "ev_r7", answerText: "【OA 拍板】采用方案 A", transport: "chat" };
  const makeRunOrca = (calls: string[][], opts: { chats?: unknown; chatsOk?: boolean; handoffResult?: Record<string, unknown> } = {}) => async (args: string[]): Promise<CliResult> => {
    calls.push(args);
    if (args[0] === "bot" && args[1] === "item" && args[2] === "show") {
      return { ok: true, result: { item: { uid: "item-r7", number: 77, title: "R7", status: "needs_you", version: 3, chat: "sess-r7", question: { eventId: "ev_r7", text: "拍板" } } } };
    }
    if (args[0] === "bot" && args[1] === "chats") return opts.chatsOk === false ? { ok: false, error: "boom" } : { ok: true, result: { chats: opts.chats ?? [] } as Record<string, unknown> };
    if (args[0] === "agent" && args[1] === "send") return { ok: true, result: { requestId: "req-chat-r7" } };
    if (args[0] === "orchestration" && args[1] === "send") return { ok: true, result: opts.handoffResult ?? { requestId: "req-handoff-r7", messageId: "msg_r7" } };
    return { ok: true, result: {} };
  };
  const count = (calls: string[][], a: string, b: string) => calls.filter((c) => c[0] === a && c[1] === b).length;
  type Out = { done: boolean; result: { via: string; requestId: string | null; deliveredVia?: string; messageId?: string; acknowledged: boolean } };
  const tick = async (runOrca: (args: string[]) => Promise<CliResult>, cmd: Record<string, unknown>, progress: Record<string, unknown>[] = []) => {
    const engine = createCommandEngine({ runOrca, exec: async () => { throw new Error("unexpected"); }, statePath: null, reportProgress: async (body: Record<string, unknown>) => { progress.push(body); } });
    return (await engine.tick({ commandType: "bot_item.reply", hostKind: "local", payload: basePayload, ...cmd } as never)) as Out;
  };

  it("(a) item show 只有会话 ID，本机 bot chats --all 显示 closed: true → 0 次 agent send、仅 1 次 handoff", async () => {
    for (const hit of [{ id: "sess-r7", closed: true }, { id: "sess-r7", state: "archived" }, { id: "x", orcaSessionId: "sess-r7", closedAt: "2026-01-01T00:00:00Z" }]) {
      const calls: string[][] = [];
      const progress: Record<string, unknown>[] = [];
      const out = await tick(makeRunOrca(calls, { chats: [{ id: "other", closed: false }, hit] }), { id: "cmd-r7-a" }, progress);
      assert.equal(out.done, true);
      assert.equal(out.result.via, "mail");
      assert.equal(out.result.deliveredVia, "handoff");
      assert.equal(count(calls, "agent", "send"), 0, "绝不向本机已关闭的会话 agent send");
      assert.equal(count(calls, "orchestration", "send"), 1);
      const probe = calls.find((c) => c[0] === "bot" && c[1] === "chats");
      assert.deepEqual(probe?.slice(0, 5), ["bot", "chats", "--bot", "Mimo", "--all"]);
      assert.ok(probe?.includes("--json"));
      const mail = calls.find((c) => c[0] === "orchestration") as string[];
      assert.equal(mail[mail.indexOf("--to") + 1], "bot:bot-r7");
      assert.equal(mail[mail.indexOf("--item") + 1], "77");
      assert.equal(mail[mail.indexOf("--type") + 1], "handoff");
      const cp = progress.map((e) => e.checkpoint as Record<string, unknown> | undefined).find((c) => c?.deliveredVia === "handoff");
      assert.ok(cp, "handoff 送达后落盘 deliveredVia 检查点");
      assert.equal(cp.requestId, "req-handoff-r7");
      assert.equal(cp.messageId, "msg_r7");
    }
  });

  it("(a) 对照：本机显示未关闭 / 列表里没有该会话 / 探测失败 → 仍首选 agent send，不发 handoff", async () => {
    for (const opts of [{ chats: [{ id: "sess-r7", closed: false }] }, { chats: [{ id: "other", closed: true }] }, { chatsOk: false }]) {
      const calls: string[][] = [];
      const out = await tick(makeRunOrca(calls, opts), { id: "cmd-r7-open" });
      assert.equal(out.result.via, "chat");
      assert.equal(count(calls, "agent", "send"), 1);
      assert.equal(count(calls, "orchestration", "send"), 0);
    }
  });

  it("(b) 已 handoff 送达的同 requestId 重试：不再调用 orchestration send / agent send，requestId 保持不变", async () => {
    // 第一次：handoff 送达，取出落盘的检查点
    const firstCalls: string[][] = [];
    const progress: Record<string, unknown>[] = [];
    const first = await tick(makeRunOrca(firstCalls, { chats: [{ id: "sess-r7", closed: true }] }), { id: "cmd-r7-b" }, progress);
    assert.equal(first.result.requestId, "req-handoff-r7");
    const checkpoint = progress.map((e) => e.checkpoint as Record<string, unknown> | undefined).find((c) => c?.deliveredVia === "handoff");
    assert.ok(checkpoint);
    // 重试：事项仍在 needs_you（Bot 还没确认），带着同一检查点重领；若再发信会拿到新的 requestId
    const retryCalls: string[][] = [];
    const retryProgress: Record<string, unknown>[] = [];
    const retry = await tick(makeRunOrca(retryCalls, { chats: [{ id: "sess-r7", closed: true }], handoffResult: { requestId: "req-handoff-NEW" } }), { id: "cmd-r7-b", checkpoint }, retryProgress);
    assert.equal(retry.done, true);
    assert.equal(count(retryCalls, "orchestration", "send"), 0, "不得重复发 handoff");
    assert.equal(count(retryCalls, "agent", "send"), 0);
    assert.equal(count(retryCalls, "bot", "chats"), 0, "已送达无需再探测");
    assert.equal(retry.result.requestId, "req-handoff-r7", "requestId 不变");
    assert.equal(retry.result.via, "mail");
    assert.equal(retry.result.deliveredVia, "handoff");
    assert.equal(retry.result.messageId, "msg_r7");
    assert.equal(retry.result.acknowledged, false);
    assert.equal(retryProgress.some((e) => (e.checkpoint as { requestId?: string } | undefined)?.requestId === "req-handoff-NEW"), false);
    const wait = retryCalls.find((c) => c[0] === "agent" && c[1] === "wait");
    assert.ok(wait?.includes("--request-id=req-handoff-r7"), "复用原 requestId 继续等待确认");
  });

  it("(b) handoff 结果不带 requestId（只有 messageId）时同样落盘 deliveredVia，重试不重复发信", async () => {
    const progress: Record<string, unknown>[] = [];
    const first = await tick(makeRunOrca([], { chats: [{ id: "sess-r7", closed: true }], handoffResult: { messageId: "msg_only" } }), { id: "cmd-r7-c" }, progress);
    assert.equal(first.result.requestId, null);
    assert.equal(first.result.messageId, "msg_only");
    const checkpoint = progress.map((e) => e.checkpoint as Record<string, unknown> | undefined).find((c) => c?.deliveredVia === "handoff");
    assert.ok(checkpoint);
    assert.equal("requestId" in checkpoint, false);
    const retryCalls: string[][] = [];
    const retry = await tick(makeRunOrca(retryCalls, { chats: [{ id: "sess-r7", closed: true }] }), { id: "cmd-r7-c", checkpoint });
    assert.equal(count(retryCalls, "orchestration", "send"), 0);
    assert.equal(count(retryCalls, "agent", "send"), 0);
    assert.equal(retry.result.requestId, null);
    assert.equal(retry.result.messageId, "msg_only");
  });
});

describe("[R8 Blocker] 百分号解码迭代到不动点：4 层、5 层乃至更深的逐字符编码邮箱一律脱敏", () => {
  const outputs = (input: string) => [redactSecrets(input), sanitizeOrcaText(input), redactEmails(input)];
  /** 逐字符编码一层：每个字符（含上一层产生的 `%` 与十六进制数字）都写成 %XX。 */
  const encodeAll = (s: string) => [...s].map((ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`).join("");
  const layers = (s: string, n: number) => {
    let out = s;
    for (let i = 0; i < n; i++) out = encodeAll(out);
    return out;
  };
  const decodeOnce = (s: string) => s.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  const assertNoEmailAtAnyDepth = (out: string, label: string) => {
    let cur = out;
    for (let i = 0; i <= 40; i++) {
      assert.equal(EMAIL_LIKE.test(cur), false, `${label}：第 ${i} 轮解码后残留邮箱 ${cur.slice(0, 80)}`);
      const next = decodeOnce(cur);
      if (next === cur) break;
      cur = next;
    }
  };

  it("1 ~ 8 层：只编码 @、整串逐字符编码、夹在 URL 查询串里，全部整段替换且任意轮解码后无残留", () => {
    resetSensitiveEmails();
    for (let n = 1; n <= 8; n++) {
      const cases: [string, string][] = [
        [`alice${layers("@", n)}example.invalid`, REDACTED_EMAIL],
        [`alice${layers("@", n)}${layers("e", n)}xample${layers(".", n)}invalid`, REDACTED_EMAIL],
        [`https://x.example.org/r?email=alice${layers("@", n)}example.invalid&n=1`, `https://x.example.org/r?email=${REDACTED_EMAIL}&n=1`],
        [`联系 bob${layers("@", n)}corp.example 处理`, `联系 ${REDACTED_EMAIL} 处理`],
      ];
      // 整串逐字符编码的长度按 3^n 增长，只测到 5 层
      if (n <= 5) cases.push([layers("alice@example.invalid", n), REDACTED_EMAIL]);
      for (const [input, expected] of cases) {
        for (const out of outputs(input)) {
          assert.equal(out, expected, `${n} 层：${input.slice(0, 60)}`);
          assertNoEmailAtAnyDepth(out, `${n} 层`);
        }
      }
    }
  });

  it("4 层、5 层逐字符编码的 @ 展开过程与任务单示例一致", () => {
    assert.equal(layers("@", 1), "%40");
    assert.equal(layers("@", 2), "%25%34%30");
    assert.equal(layers("@", 4).length, 81);
    assert.equal(layers("@", 5).length, 243);
    for (const n of [4, 5]) {
      let cur = layers("@", n);
      for (let i = 0; i < n; i++) cur = decodeOnce(cur);
      assert.equal(cur, "@");
      assert.equal(redactEmails(`a${layers("@", n)}b.co`), REDACTED_EMAIL);
    }
  });

  it("不含邮箱的多层编码零误伤；超长超深嵌套耗时受控", async () => {
    resetSensitiveEmails();
    for (const input of ["hello%20world", "%E4%B8%AD%E6%96%87", "https://example.com/path?q=100%25", layers("hello world", 4), `q=${layers("%", 5)}&p=${layers("/", 4)}`, `仅 ${layers("@", 5)} 单独出现`]) {
      for (const out of outputs(input)) assert.equal(out, input, input.slice(0, 60));
    }
    const inputs: [(n: number) => string, number, number][] = [
      [(n) => `a%${"25".repeat(n)}40b.co`, 40_000, 5_000],
      [(depth) => layers("alice@example.invalid", depth), 7, 5],
      [(n) => "%25".repeat(n), 20_000, 2_500],
      [(n) => `x${layers("@", 9)}y.co `.repeat(n), 3, 1],
    ];
    for (const [input, n, small] of inputs) {
      await assertLinearTime(`耗时受控：${input(small).slice(0, 16)}…`, redactSecrets, input, n, small);
      assert.equal(typeof redactSecrets(input(n)), "string");
    }
    // %25 任意层嵌套同样整段替换
    assert.equal(redactEmails(`alice%${"25".repeat(60)}40example.invalid`), REDACTED_EMAIL);
  });
});

describe("[R9 Blocker] 百分号解码没有轮数上限：33 层、50 层逐字符编码的邮箱迭代到真正的不动点", () => {
  const outputs = (input: string) => [redactSecrets(input), sanitizeOrcaText(input), redactEmails(input)];
  const decodeOnce = (s: string) => s.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  const roundsToFixedPoint = (s: string) => {
    let cur = s;
    let n = 0;
    for (;;) {
      const next = decodeOnce(cur);
      if (next === cur) return n;
      cur = next;
      n++;
    }
  };
  /**
   * 把 ch 逐字符编码成恰好需要 depth 轮严格解码才能还原的串：每层挑当前串里的一个字符（`%` 或十六进制数字，位置伪随机）
   * 写成 %XX，长度每层只加 2；跳过不增加解码轮数的选择，也不走纯 `%25` 嵌套的捷径。
   */
  const deepEncode = (ch: string, depth: number) => {
    let cur = `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
    let seed = 7;
    while (roundsToFixedPoint(cur) < depth) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const i = seed % cur.length;
      const next = `${cur.slice(0, i)}%${cur.charCodeAt(i).toString(16).toUpperCase().padStart(2, "0")}${cur.slice(i + 1)}`;
      if (roundsToFixedPoint(next) > roundsToFixedPoint(cur)) cur = next;
    }
    return cur;
  };

  it("33 层、50 层逐字符编码的 URL 查询串邮箱整段替换，任意轮解码后无残留", () => {
    resetSensitiveEmails();
    for (const depth of [33, 34, 50]) {
      const at = deepEncode("@", depth);
      const dot = deepEncode(".", depth);
      assert.equal(roundsToFixedPoint(at), depth);
      assert.equal(/^%(?:25)*40$/.test(at), false, "不是纯 %25 嵌套");
      let cur = at;
      for (let i = 0; i < depth; i++) cur = decodeOnce(cur);
      assert.equal(cur, "@");
      const cases: [string, string][] = [
        [`https://x.example.org/r?email=alice${at}example.invalid&n=1`, `https://x.example.org/r?email=${REDACTED_EMAIL}&n=1`],
        [`https://x.example.org/r?email=alice${at}example${dot}invalid#top`, `https://x.example.org/r?email=${REDACTED_EMAIL}#top`],
        [`alice${at}example.invalid`, REDACTED_EMAIL],
        [`联系 bob${at}corp.example 处理`, `联系 ${REDACTED_EMAIL} 处理`],
      ];
      for (const [input, expected] of cases) {
        for (const out of outputs(input)) {
          assert.equal(out, expected, `${depth} 层：${input.slice(0, 60)}`);
          let view = out;
          for (let i = 0; i <= depth + 2; i++) {
            assert.equal(EMAIL_LIKE.test(view), false, `${depth} 层：第 ${i} 轮解码后残留邮箱`);
            view = decodeOnce(view);
          }
        }
      }
      // 不含邮箱的同深度编码零误伤
      for (const input of [`仅 ${at} 单独出现`, `https://example.com/p?q=${deepEncode(" ", depth)}&r=1`]) {
        for (const out of outputs(input)) assert.equal(out, input);
      }
    }
  });

  it("超长超深的恶意输入触顶工作量预算时 fail-closed：残余编码串整段替换，不留可继续解码的邮箱，耗时受控", async () => {
    resetSensitiveEmails();
    // 2000 层需要约 1000 轮才能解完，每轮都要重新扫描后面 11 万字符的普通编码文本（总工作量约 1 亿字符，远超预算）
    const nested = (depth: number) => {
      let deep = "%40";
      for (let i = 0; i < depth; i++) deep = i % 2 ? deep.replace("%", "%25") : `%${deep.charCodeAt(1).toString(16)}${deep.slice(0, 1)}${deep.slice(2)}`.replace(/^(%..)(%)/, "$2$1");
      return `alice${deep}example.invalid ${"hello%20world ".repeat(8000)}tail`;
    };
    // 250 层（约 125 轮）同样远超预算：触顶后工作量封顶，加深 8 倍、长度几乎不变时耗时也几乎不变；不封顶则随轮数涨 8 倍
    await assertLinearTime("触顶工作量预算后耗时不随嵌套深度增长", redactSecrets, nested, 2000, 250);
    const out = redactSecrets(nested(2000));
    assert.equal(out.includes("alice"), false, "未收敛的残余编码串整段替换");
    assert.ok(out.startsWith(REDACTED_EMAIL));
    assert.ok(out.endsWith("hello%20world tail"), "已收敛的普通编码文本原样保留");
  });
});

describe("[R9 误伤修复] ssh URL authority 里带编码的登录名不是编码邮箱", () => {
  const outputs = (input: string) => [redactSecrets(input), sanitizeOrcaText(input), redactEmails(input)];

  it("ssh:// 与 git+ssh:// 的 userinfo@host 原样保留，仍是可解析地址", () => {
    resetSensitiveEmails();
    for (const input of [
      "ssh://my%20user@git.example.com/org/repo.git",
      "git+ssh://my%20user@git.example.com/org/repo.git",
      "ssh://my%2Duser@git.example.com:2222/org/repo.git",
      "ssh://%6Dy.user@git.example.com/org/repo.git",
      "ssh://my%2520user@git.example.com/org/repo.git",
      "git clone ssh://deploy%2Bci@git.example.com/org/repo.git 完成",
      "remote: ssh://my%20user@git.example.com",
    ]) {
      for (const out of outputs(input)) assert.equal(out, input, input);
    }
  });

  it("scheme 大小写不敏感：SSH:// 与 Git+SSH:// 的带编码登录名同样保留，查询串编码邮箱照常脱敏", () => {
    resetSensitiveEmails();
    for (const input of [
      "SSH://ci%2Ddeploy@host.example.invalid/org/repo.git",
      "Git+SSH://ci%2Ddeploy@host.example.invalid/org/repo.git",
      "GIT+SSH://ci%2Ddeploy@host.example.invalid:2222/org/repo.git",
      "Ssh://my%20user@git.example.com/org/repo.git",
      "sSh://%6Dy.user@git.example.com/org/repo.git",
    ]) {
      for (const out of outputs(input)) assert.equal(out, input, input);
    }
    const cases: [string, string][] = [
      ["SSH://ci%2Ddeploy@host.example.invalid/org/repo.git?email=alice%40example.com", `SSH://ci%2Ddeploy@host.example.invalid/org/repo.git?email=${REDACTED_EMAIL}`],
      ["Git+SSH://ci%2Ddeploy@host.example.invalid/r#to=alice%2540example%252Ecom", `Git+SSH://ci%2Ddeploy@host.example.invalid/r#to=${REDACTED_EMAIL}`],
    ];
    for (const [input, expected] of cases) {
      for (const out of outputs(input)) assert.equal(out, expected, input);
    }
    for (const out of outputs("SSH://alice%40example.com@git.example.org/repo.git")) {
      assert.equal(out.includes("alice"), false, out);
    }
  });

  it("ssh URL 查询串 / 片段里的编码邮箱照常脱敏，authority 不受影响", () => {
    resetSensitiveEmails();
    const cases: [string, string][] = [
      ["ssh://user@host/path?email=alice%40example.com", `ssh://user@host/path?email=${REDACTED_EMAIL}`],
      ["ssh://my%20user@git.example.com/org/repo.git?email=alice%40example.com&x=1", `ssh://my%20user@git.example.com/org/repo.git?email=${REDACTED_EMAIL}&x=1`],
      ["ssh://my%20user@git.example.com/org/repo.git#to=alice%2540example%252Ecom", `ssh://my%20user@git.example.com/org/repo.git#to=${REDACTED_EMAIL}`],
      ["ssh://my%20user@git.example.com/r?to=bob@example.com", `ssh://my%20user@git.example.com/r?to=${REDACTED_EMAIL}`],
      ["ssh://git.example.com/r?u=my%20user@git.example.com", `ssh://git.example.com/r?u=${REDACTED_EMAIL}`],
    ];
    for (const [input, expected] of cases) {
      for (const out of outputs(input)) assert.equal(out, expected, input);
    }
  });

  it("豁免只覆盖 authority 的字面 @：userinfo 里藏的编码邮箱、非 ssh scheme、已登记账号邮箱仍然脱敏", () => {
    resetSensitiveEmails();
    for (const out of outputs("ssh://alice%40example.com@git.example.org/repo.git")) {
      assert.equal(out.includes("alice"), false, out);
      assert.equal(out.includes(REDACTED_EMAIL), true);
    }
    for (const out of outputs("https://x.example.org/r?u=my%2Duser@git.example.com")) assert.equal(out, `https://x.example.org/r?u=${REDACTED_EMAIL}`);
    for (const out of outputs("notssh://my%2Duser@git.example.com/x")) assert.equal(out.includes("git.example.com"), false, out);
    registerSensitiveEmails(["real.owner@corp.example"]);
    try {
      for (const out of outputs("ssh://real%2Eowner@corp.example/repo.git")) assert.equal(out, `ssh://${REDACTED_EMAIL}/repo.git`);
    } finally {
      resetSensitiveEmails();
    }
  });
});

describe("[R8 Major] bot_item.reply 关闭态探测：botName 列表里没有目标会话时继续按 orcaBotId 查询", () => {
  type CliResult = { ok: boolean; result?: Record<string, unknown>; error?: string };
  const payload = { botItemUid: "item-r8", itemNumber: 78, orcaBotId: "bot-r8", botName: "Mimo", chatOrcaSessionId: "sess-r8", expectedVersion: 3, questionEventId: "ev_r8", answerText: "【OA 拍板】采用方案 A", transport: "chat" };
  const run = async (chatsBySelector: Record<string, CliResult>, extraPayload: Record<string, unknown> = {}) => {
    const calls: string[][] = [];
    const runOrca = async (args: string[]): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "bot" && args[1] === "item" && args[2] === "show") {
        return { ok: true, result: { item: { uid: "item-r8", number: 78, title: "R8", status: "needs_you", version: 3, chat: "sess-r8", question: { eventId: "ev_r8", text: "拍板" } } } };
      }
      if (args[0] === "bot" && args[1] === "chats") return chatsBySelector[args[3]] ?? { ok: true, result: { chats: [] } };
      if (args[0] === "agent" && args[1] === "send") return { ok: true, result: { requestId: "req-chat-r8" } };
      if (args[0] === "orchestration" && args[1] === "send") return { ok: true, result: { requestId: "req-handoff-r8" } };
      return { ok: true, result: {} };
    };
    const engine = createCommandEngine({ runOrca, exec: async () => { throw new Error("unexpected"); }, statePath: null });
    const out = (await engine.tick({ id: "cmd-r8", commandType: "bot_item.reply", hostKind: "local", payload: { ...payload, ...extraPayload } } as never)) as { done: boolean; result: { via: string } };
    const count = (a: string, b: string) => calls.filter((c) => c[0] === a && c[1] === b).length;
    return { out, calls, count, selectors: calls.filter((c) => c[0] === "bot" && c[1] === "chats").map((c) => c[3]) };
  };
  const list = (...chats: unknown[]): CliResult => ({ ok: true, result: { chats } });

  it("botName 查询成功但不含目标会话，orcaBotId 查询返回该会话且 closed / archived → 0 次 agent send、1 次 handoff", async () => {
    for (const hit of [{ id: "sess-r8", closed: true }, { id: "sess-r8", archived: true }, { id: "sess-r8", state: "Archived" }]) {
      for (const first of [list(), list({ id: "other-1", closed: true }, { id: "other-2" }), { ok: true, result: {} } as CliResult]) {
        const r = await run({ Mimo: first, "bot-r8": list({ id: "other-3" }, hit) });
        assert.deepEqual(r.selectors, ["Mimo", "bot-r8"], "第一个 selector 未命中时必须继续查第二个");
        assert.equal(r.out.result.via, "mail");
        assert.equal(r.count("agent", "send"), 0, "绝不向已关闭会话 agent send");
        assert.equal(r.count("orchestration", "send"), 1);
        const mail = r.calls.find((c) => c[0] === "orchestration") as string[];
        assert.equal(mail[mail.indexOf("--to") + 1], "bot:bot-r8");
        assert.equal(mail[mail.indexOf("--type") + 1], "handoff");
      }
    }
  });

  it("第一个 selector 就找到目标会话 → 立即按其状态定论，不再查第二个", async () => {
    const closed = await run({ Mimo: list({ id: "sess-r8", closed: true }), "bot-r8": list({ id: "sess-r8", closed: false }) });
    assert.deepEqual(closed.selectors, ["Mimo"]);
    assert.equal(closed.count("agent", "send"), 0);
    assert.equal(closed.count("orchestration", "send"), 1);
    const open = await run({ Mimo: list({ id: "sess-r8", closed: false }), "bot-r8": list({ id: "sess-r8", closed: true }) });
    assert.deepEqual(open.selectors, ["Mimo"]);
    assert.equal(open.out.result.via, "chat");
    assert.equal(open.count("agent", "send"), 1);
    assert.equal(open.count("orchestration", "send"), 0);
  });

  it("botName 查询失败也继续查 orcaBotId；所有候选都查完仍未找到 → 按未关闭处理仍首选 agent send；botName 与 orcaBotId 相同只查一次", async () => {
    const failedFirst = await run({ Mimo: { ok: false, error: "boom" }, "bot-r8": list({ id: "sess-r8", closed: true }) });
    assert.deepEqual(failedFirst.selectors, ["Mimo", "bot-r8"]);
    assert.equal(failedFirst.count("agent", "send"), 0);
    assert.equal(failedFirst.count("orchestration", "send"), 1);
    const none = await run({ Mimo: list({ id: "other" }), "bot-r8": list({ id: "other", closed: true }) });
    assert.deepEqual(none.selectors, ["Mimo", "bot-r8"]);
    assert.equal(none.out.result.via, "chat");
    assert.equal(none.count("agent", "send"), 1);
    assert.equal(none.count("orchestration", "send"), 0);
    const same = await run({ "bot-r8": list({ id: "other" }) }, { botName: "bot-r8" });
    assert.deepEqual(same.selectors, ["bot-r8"]);
    assert.equal(same.count("agent", "send"), 1);
  });
});
