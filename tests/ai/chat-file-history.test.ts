// 助手怎么知道会话里发过哪些文件（#21）：内置助手在历史里看到文件名与消息 id，Hermes 自己保存会话记录，只在下一轮补上新发的文件。
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { loadAiViewer } from "@/lib/ai/visibility";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, createGroup, getOrCreateDirect, recallMessage, sendTextMessage } from "@/lib/im/service";
import { PDF, PNG, sendChatFile, tempStorage } from "../oa-5tasks/files";
import { setupGateway, type Fixture } from "./gateway-fixture";

type ChatMessage = { role: string; content: string };
const storage = tempStorage();
let f: Fixture;
let ids: Record<string, string>;
let hermesBot = "";
let model: Server;
let request: ChatMessage[] = [];

before(async () => {
  model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    request = JSON.parse(raw).messages;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "好的" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;

  f = await setupGateway(["alice", "bob"].map((key) => ({ key, perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } })));
  ids = f.ids;
  const agent = await db.aiAgent.findUniqueOrThrow({ where: { id: f.agentId } });
  await db.aiProvider.update({ where: { id: agent.providerId }, data: { baseUrl } });
  const admin = (await loadAiViewer(db, ids.admin))!;
  const hermes = await createProvider(db, admin, createProviderSchema.parse({ name: "公司 Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl, apiKey: "placeholder-key-for-tests" }));
  const profile = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: hermes.id } });
  hermesBot = (await db.$transaction((tx) => createAgent(tx, admin, createAgentSchema.parse({ name: "Hermes 助手", avatarColor: "#9065b0", providerId: hermes.id, hermesProfileId: profile.id, visibility: "ALL" })))).botUserId;
});

after(async () => {
  await new Promise<void>((resolve) => model.close(() => resolve()));
  await f.close();
  storage.cleanup();
});

beforeEach(() => {
  request = [];
});

/** who 说一句话并等助手回复，返回助手收到的非系统消息 */
async function say(who: string, conversationId: string, text: string, mention?: string): Promise<string[]> {
  const content = mention ? { type: "doc", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: mention, label: "OA 助手" } }, { type: "text", text: ` ${text}` }] }] } : buildPlainTiptapDoc(text);
  const { message } = await db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId: ids[who], content }));
  await dispatchAiReplies(message.id);
  return request.filter((m) => m.role !== "system").map((m) => m.content);
}

describe("内置助手", () => {
  it("群里的文件带上发送人；撤回的、私密支线的不给；图片再多也不会把前面的文字挤掉", async () => {
    const group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "现场", [ids.bob, f.bot]))).id;
    const text = (who: string, content: string) => db.$transaction((tx) => sendTextMessage(tx, { conversationId: group, senderId: ids[who], content: buildPlainTiptapDoc(content) }));
    await text("alice", "今天验收 3 号楼");
    const photos = [];
    for (let i = 1; i <= 25; i++) photos.push(await sendChatFile(group, ids.bob, `照片${i}.png`, PNG));
    await recallMessage(db, photos[24].messageId, ids.bob);
    await db.message.update({ where: { id: photos[23].messageId }, data: { orcaBranchBotId: "private-bot" } });
    const report = await sendChatFile(group, ids.alice, "验收单.pdf", PDF);

    const seen = await say("alice", group, "把照片和验收单挂上", f.bot);
    assert.equal(seen[0], "alice：今天验收 3 号楼");
    assert.deepEqual(
      seen.slice(1, -1),
      [...photos.slice(14, 23).map((p, i) => `bob：[图片] 照片${15 + i}.png（消息 id：${p.messageId}）`), `alice：[文件] 验收单.pdf（消息 id：${report.messageId}）`],
    );
  });
});

describe("Hermes 助手", () => {
  it("上一轮之后发的文件附在这一轮的消息前面；下一轮不重复，助手回复期间发的也不会漏", async () => {
    const dm = (await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, hermesBot))).id;
    const contract = await sendChatFile(dm, ids.alice, "合同.pdf", PDF);
    assert.deepEqual(await say("alice", dm, "看一下"), [`[文件] 合同.pdf（消息 id：${contract.messageId}）\n看一下`]);
    assert.deepEqual(await say("alice", dm, "继续"), ["继续"]);

    // 助手的回执卡排在文件之后，不能当成「上一轮」
    const photo = await sendChatFile(dm, ids.alice, "现场.png", PNG);
    const last = await db.message.findFirstOrThrow({ where: { conversationId: dm }, orderBy: { seq: "desc" } });
    await db.message.create({ data: { conversationId: dm, seq: last.seq + 1, senderId: hermesBot, type: "CARD", content: "{}", text: "[添加任务附件] 回执" } });
    await db.conversation.update({ where: { id: dm }, data: { lastSeq: last.seq + 1 } });
    assert.deepEqual(await say("alice", dm, "也挂上"), [`[图片] 现场.png（消息 id：${photo.messageId}）\n也挂上`]);
  });
});
