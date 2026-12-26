// Seam 1（PRJ001-23）三条 AI 通道把附件挂到指定任务：IM 对话里的助手（#21）、AI Studio 侧栏（#22）、Hermes MCP（#23）。
// 观察点：动作网关的返回、发消息的 Server Action 加模型收到的请求、MCP 的 HTTP 端点，以及附件文件路由（链接真的能打开、权限跟随任务）。
import "./setup-db";
import { drainAfterTasks, loadCurrentUser, setSessionUser } from "./render";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { sendMessage } from "@/app/(app)/messages/actions";
import { GET as fileRoute } from "@/app/api/pms/tasks/[taskId]/attachments/[attachmentId]/file/route";
import { POST as stageRoute } from "@/app/api/pms/tasks/staged-uploads/route";
import { AI_ACTION_NAMES, AI_ACTION_OUTPUTS, AI_PLAN_STEP_ACTIONS, aiActionMeta } from "@/lib/ai/actions/catalog";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { planArgLabel } from "@/lib/ai/actions/plan-shared";
import { actionParameters } from "@/lib/ai/actions/registry";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { confirmDraft } from "@/lib/ai/drafts";
import { handleMcpHttp, issueMcpCredential, issueMcpGrant } from "@/lib/ai/mcp";
import { AI_CAPABILITY_NAMES, MCP_SESSION_ARG } from "@/lib/ai/shared";
import { openStudioSession } from "@/lib/ai/studio/sessions";
import type { AiToolContext } from "@/lib/ai/tools";
import { loadAiViewer } from "@/lib/ai/visibility";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, createGroup, getOrCreateDirect, recallMessage, sendTextMessage } from "@/lib/im/service";
import * as pms from "@/lib/pms/service";
import { listTaskAttachments } from "@/lib/pms/task-attachments";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";
import { chatAttachment, PDF, PNG, sendChatFile, tempStorage } from "./files";
import { pending, read } from "./support";

const ACTION = "pms_add_task_attachments";
const BASE_URL = "https://oa.example.test";
const storage = tempStorage();
const ids: Record<string, string> = {};
let f: Fixture;

// 模型：记录每次请求，按脚本逐轮发出工具调用，脚本用完后回一句话
let model: Server;
const requests: { messages: { role: string; content: string | null }[] }[] = [];
let script: { name: string; args: object }[] = [];

async function as<T>(who: string, run: () => Promise<T>): Promise<T> {
  setSessionUser(ids[who]);
  try {
    const result = await run();
    await drainAfterTasks();
    return result;
  } finally {
    setSessionUser(null);
  }
}

const LINK = /(https?:\/\/[^\s"'()/]+)?(\/api\/pms\/tasks\/([\w-]+)\/attachments\/([\w-]+)\/file|\/docs\/[\w-]+)/g;
/** 返回值里出现的附件链接（文件读取地址或云文档地址） */
const linksOf = (value: unknown) => [...JSON.stringify(value).matchAll(LINK)].map(([href, origin, path, taskId, attachmentId]) => ({ href, origin, path, taskId, attachmentId }));
const openLink = (who: string, link: { taskId: string; attachmentId: string }) =>
  as(who, () => fileRoute(new NextRequest("http://oa.test/file"), { params: Promise.resolve({ taskId: link.taskId, attachmentId: link.attachmentId }) }));
const attached = async (taskId: string) => (await listTaskAttachments(db, (await loadCurrentUser(ids.alice))!, taskId)).map((a) => a.fileName);
const errorOf = (r: { ok: boolean; result: { error?: string } }) => {
  assert.equal(r.ok, false, JSON.stringify(r.result));
  return r.result.error ?? "";
};

const newTask = async (title: string) => (await pms.createTask(db, (await loadCurrentUser(ids.alice))!, null, { title, collaboratorIds: [ids.bob] })).id;
const botChat = async (who: string) => (await f.ctx(who)).chat!.conversationId;
/** 提交暂存上传，返回令牌 */
async function stage(who: string, name: string, bytes: Buffer): Promise<string> {
  const form = new FormData();
  form.append("files", new File([new Uint8Array(bytes)], name));
  const res = await as(who, () => stageRoute(new NextRequest("http://oa.test/api/pms/tasks/staged-uploads", { method: "POST", body: form })));
  assert.equal(res.status, 201);
  return ((await res.json()) as { uploads: { token: string }[] }).uploads[0].token;
}
/** 以 who 发一条消息；机器人在响应之后处理完才返回。extra：本轮新增、类型里还没有的入参 */
const say = (who: string, conversationId: string, text: string, extra: object = {}) =>
  as(who, () => sendMessage({ conversationId, clientMsgId: randomUUID(), content: buildPlainTiptapDoc(text), ...extra } as Parameters<typeof sendMessage>[0]));

before(async () => {
  process.env.OA_PUBLIC_BASE_URL = BASE_URL;
  const perms = ["pms:view", "docs:view", "ai:use"];
  f = await setupGateway([
    { key: "alice", perms, scopes: { pms: "SELF" } },
    { key: "bob", perms, scopes: { pms: "SELF" } },
    { key: "carol", perms, scopes: { pms: "SELF" } },
    { key: "vic", perms, scopes: { pms: "SELF" } },
    { key: "mgr", perms: [...perms, "pms:manage"], scopes: { pms: "ALL" } },
  ]);
  Object.assign(ids, f.ids);
  const space = await db.space.create({ data: { name: "产品空间", visibility: "PUBLIC", createdById: ids.admin } });
  ids.doc = (await db.document.create({ data: { spaceId: space.id, title: "需求说明", kind: "page", content: "{}", createdById: ids.admin, updatedById: ids.admin } })).id;
  ids.project = (
    await db.project.create({ data: { code: "ALP", name: "Alpha", ownerId: ids.alice, status: "ACTIVE", members: { create: [{ userId: ids.alice, role: "owner" }, { userId: ids.vic, role: "viewer" }] } } })
  ).id;

  model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const round = body.messages.filter((m: { role: string }) => m.role === "tool").length;
    const next = script[round];
    const chunks = next
      ? [{ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${round}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] } }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] }]
      : [{ choices: [{ delta: { content: "好的" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end([...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join(""));
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  const agent = await db.aiAgent.findUniqueOrThrow({ where: { id: f.agentId } });
  await db.aiProvider.update({ where: { id: agent.providerId }, data: { baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` } });
});

after(async () => {
  await new Promise<void>((resolve) => model.close(() => resolve()));
  await f.close();
  storage.cleanup();
});

beforeEach(() => {
  requests.length = 0;
  script = [];
});

describe("#21 AI 动作「添加任务附件」与 IM 对话", () => {
  it("动作进了目录：只收任务和四种来源，风险按归属判级，参数有中文名，能当复合计划的步骤", pending("#21 AI 动作"), () => {
    assert.ok((AI_ACTION_NAMES as string[]).includes(ACTION), `动作目录应包含 ${ACTION}`);
    const schema = actionParameters(ACTION as never);
    assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), ["docIds", "files", "messageIds", "taskId", "uploadTokens"]);
    assert.deepEqual([schema.required, schema.additionalProperties], [["taskId"], false]);
    assert.deepEqual(aiActionMeta(ACTION)!.riskRange, ["L1", "L2"]);
    for (const key of Object.keys(schema.properties ?? {})) assert.match(planArgLabel(key, ACTION) ?? "", /[一-龥]/, key);
    assert.ok((AI_PLAN_STEP_ACTIONS as string[]).includes(ACTION));
    for (const field of ["taskId", "title", "href"]) assert.ok((AI_ACTION_OUTPUTS as Record<string, readonly string[]>)[ACTION].includes(field), field);
  });

  it("把会话里的文件和云文档挂到自己的任务：直接执行，返回附件名和能打开的链接，撤销后只移除任务上的引用", pending("#21 AI 动作"), async () => {
    const task = await newTask("评审");
    const chat = await sendChatFile(await botChat("alice"), ids.alice, "合同.pdf", PDF);
    const r = await f.call(await f.ctx("alice"), ACTION, { taskId: task, messageIds: [chat.messageId], docIds: [ids.doc] });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.deepEqual([r.result.status, r.result.risk], ["executed", "L1"]);
    for (const name of ["合同.pdf", "需求说明"]) assert.ok(JSON.stringify(r.result).includes(name), name);
    const links = linksOf(r.result);
    assert.ok(links.some((l) => l.path === `/docs/${ids.doc}`));
    const file = links.find((l) => l.taskId === task)!;
    assert.ok(file, "返回文件链接");
    assert.deepEqual(Buffer.from(await (await openLink("bob", file)).arrayBuffer()), PDF, "协作人能打开");
    assert.equal((await openLink("carol", file)).status, 404, "权限跟随任务");

    await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.deepEqual(await attached(task), []);
    assert.equal(await db.attachment.count({ where: { id: chat.attachmentId } }), 1, "聊天里的原文件还在");
  });

  it("不是自己参与的任务：先出确认卡，本人确认后才挂上，回执里同样有附件名和链接", pending("#21 AI 动作"), async () => {
    const actor = (await loadCurrentUser(ids.alice))!;
    const task = (await pms.createTask(db, actor, ids.project, { title: "接口联调" })).id;
    const r = await f.call(await f.ctx("mgr"), ACTION, { taskId: task, docIds: [ids.doc] });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.deepEqual([r.result.status, r.result.risk], ["pending_confirmation", "L2"]);
    assert.deepEqual(await attached(task), [], "确认前不落库");
    assert.equal((await confirmDraft(db, r.result.draftId, ids.mgr)).status, "CONFIRMED");
    assert.deepEqual(await attached(task), ["需求说明"]);
    const receipt = await f.card(r.result.draftId);
    assert.ok(JSON.stringify(receipt).includes("需求说明"));
    assert.ok(linksOf(receipt).some((l) => l.path === `/docs/${ids.doc}`));
  });

  it("只读成员不能借 AI 挂附件；看不到的任务和不存在的任务回应相同", pending("#21 AI 动作"), async () => {
    const actor = (await loadCurrentUser(ids.alice))!;
    const inProject = (await pms.createTask(db, actor, ids.project, { title: "只读成员看得到" })).id;
    const own = await newTask("只有参与人看得到");
    assert.match(errorOf(await f.call(await f.ctx("vic"), ACTION, { taskId: inProject, docIds: [ids.doc] })), /成员可以编辑/);
    const hidden = errorOf(await f.call(await f.ctx("carol"), ACTION, { taskId: own, docIds: [ids.doc] }));
    assert.match(hidden, /任务不存在/);
    assert.equal(errorOf(await f.call(await f.ctx("carol"), ACTION, { taskId: "no_such_task", docIds: [ids.doc] })), hidden);
  });

  it("不能引用 AI Studio 和机器人通知会话的文件，也不能引用自己不在的会话、已撤回或不是文件的消息", pending("#21 AI 动作"), async () => {
    const task = await newTask("来源限制");
    const ctx = await f.ctx("alice");
    const refuse = async (messageId: string) => errorOf(await f.call(ctx, ACTION, { taskId: task, messageIds: [messageId] }));

    const studio = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    const studioFile = await sendChatFile(studio.conversationId, ids.alice, "侧栏文件.pdf", PDF);
    assert.match(await refuse(studioFile.messageId), /该会话不支持关联聊天文件/);

    const botConversation = await db.conversation.create({ data: { type: "BOT", botKey: "system", members: { create: { userId: ids.alice } } } });
    const botFile = await chatAttachment(botConversation.id, ids.alice, "通知附件.pdf", PDF);
    const botMessage = await db.message.create({ data: { conversationId: botConversation.id, seq: 1, type: "FILE", content: JSON.stringify({ attachmentId: botFile.id, filename: "通知附件.pdf" }), text: "[文件] 通知附件.pdf" } });
    assert.match(await refuse(botMessage.id), /该会话不支持关联聊天文件/);

    const others = await db.$transaction((tx) => createGroup(tx, ids.bob, "别人的群", [ids.carol]));
    const foreign = await refuse((await sendChatFile(others.id, ids.bob, "别人的文件.pdf", PDF)).messageId);
    assert.equal(foreign, await refuse("no_such_message"), "不在会话里与消息不存在的回应相同");

    const recalled = await sendChatFile(await botChat("alice"), ids.alice, "撤回.pdf", PDF);
    await recallMessage(db, recalled.messageId, ids.alice);
    assert.match(await refuse(recalled.messageId), /已撤回/);
    const plain = await sendTextMessage(db, { conversationId: await botChat("alice"), senderId: ids.alice, content: buildPlainTiptapDoc("不是文件") });
    assert.match(await refuse(plain.message.id), /不是图片或文件/);
    assert.deepEqual(await attached(task), []);
  });

  it("没给来源、内容与扩展名不符时拒绝并说明原因；一批里有一个不合格就整批不挂，不留附件也不留文件", pending("#21 AI 动作"), async () => {
    const task = await newTask("输入校验");
    const ctx = await f.ctx("alice");
    const before = storage.taskFiles();
    assert.match(errorOf(await f.call(ctx, ACTION, { taskId: task })), /至少/);
    assert.match(errorOf(await f.call(ctx, ACTION, { taskId: task, files: [{ name: "说明.md", text: "正常的文件" }, { name: "假图.png", text: "不是图片" }] })), /扩展名/);
    assert.deepEqual(await attached(task), []);
    assert.deepEqual(storage.taskFiles(), before);
  });

  it("IM 里先发文件和图片再说一句话：助手收到文件名和消息指针，挂上任务，工具结果带链接", pending("#21 IM 对话"), async () => {
    const task = await newTask("从聊天挂文件");
    const conversationId = await botChat("alice");
    const sent = [await sendChatFile(conversationId, ids.alice, "验收单.pdf", PDF), await sendChatFile(conversationId, ids.alice, "现场照片.png", PNG)];
    script = [{ name: ACTION, args: { taskId: task, messageIds: sent.map((m) => m.messageId) } }];
    assert.equal((await say("alice", conversationId, "把刚才的文件挂到这个任务")).ok, true);
    const first = JSON.stringify(requests[0].messages);
    for (const want of ["验收单.pdf", "现场照片.png", ...sent.map((m) => m.messageId)]) assert.ok(first.includes(want), `模型请求里应有 ${want}`);
    assert.deepEqual(await attached(task), ["验收单.pdf", "现场照片.png"]);
    assert.ok(linksOf(requests[1].messages).filter((l) => l.taskId === task).length >= 2);
  });
});

describe("#22 AI Studio 侧栏直接上传", () => {
  const studioCtx = async (who: string): Promise<AiToolContext> => {
    const ctx = await f.ctx(who);
    const { conversationId } = await openStudioSession(db, ids[who], { agentId: f.agentId });
    return { ...ctx, source: "studio", chat: { ...ctx.chat!, conversationId } };
  };

  it("上传令牌只有本人能用、用一次就失效；挂上后返回附件名和链接", pending("#22 AI Studio"), async () => {
    const task = await newTask("侧栏上传");
    const token = await stage("alice", "竞品截图.png", PNG);
    const stolen = errorOf(await f.call(await studioCtx("bob"), ACTION, { taskId: task, uploadTokens: [token] }));
    assert.match(stolen, /暂存附件不存在或已失效/);
    const r = await f.call(await studioCtx("alice"), ACTION, { taskId: task, uploadTokens: [token] });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.ok(JSON.stringify(r.result).includes("竞品截图.png"));
    assert.deepEqual(Buffer.from(await (await openLink("alice", linksOf(r.result)[0])).arrayBuffer()), PNG);
    assert.equal(errorOf(await f.call(await studioCtx("alice"), ACTION, { taskId: task, uploadTokens: [token] })), stolen);
    assert.deepEqual(await attached(task), ["竞品截图.png"]);
  });

  it("侧栏发消息时带上上传的文件：助手收到文件名和令牌，挂上任务", pending("#22 AI Studio"), async () => {
    const task = await newTask("侧栏全链路");
    const token = await stage("alice", "周报.pdf", PDF);
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    script = [{ name: ACTION, args: { taskId: task, uploadTokens: [token] } }];
    assert.equal((await say("alice", conversationId, "挂到这个任务", { uploadTokens: [token] })).ok, true);
    const first = JSON.stringify(requests[0].messages);
    assert.ok(first.includes("周报.pdf") && first.includes(token), "模型请求里应有上传的文件名与令牌");
    assert.deepEqual(await attached(task), ["周报.pdf"]);
  });

  it("随消息提交别人的或伪造的令牌：发送失败并提示重新上传，助手不会被触发", pending("#22 AI Studio"), async () => {
    const { conversationId } = await openStudioSession(db, ids.alice, { agentId: f.agentId, fresh: true });
    for (const token of [await stage("bob", "别人的.pdf", PDF), `tsu_${randomUUID()}`]) {
      const r = await say("alice", conversationId, "挂上", { uploadTokens: [token] });
      assert.ok(!r.ok && /暂存附件不存在或已失效/.test(r.error), JSON.stringify(r));
    }
    assert.equal(requests.length, 0);
  });

  it("普通会话不收侧栏的上传令牌：直接报错，不会当作已经带上了文件", pending("#22 AI Studio"), async () => {
    const r = await say("alice", await botChat("alice"), "挂上", { uploadTokens: [await stage("alice", "周报.pdf", PDF)] });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(requests.length, 0);
  });

  it("侧栏输入区有选择文件的入口", pending("#22 AI Studio"), () => {
    // 侧栏要登录后加载助手才渲染输入区，静态标记里看不到，这里只查结构；真实操作在工单的走查里验
    const composer = read("src/components/ai-studio/studio-panel.tsx").split("data-studio-composer")[1] ?? "";
    assert.match(composer, /data-studio-attach/);
    assert.match(composer, /type="file"/);
  });
});

describe("#23 Hermes 经 MCP 直接上传", () => {
  let key = "";
  let grantOf: (who: string) => Promise<string>;
  type McpResult = { isError: boolean; content: { text: string }[]; tools: { name: string; inputSchema: { required: string[] } }[] };
  const rpc = async (method: string, params: object) => {
    const req = new Request(`${BASE_URL}/api/ai/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return ((await (await handleMcpHttp(req, db)).json()) as { result: McpResult }).result;
  };
  const callTool = async (who: string, args: object) => {
    const result = await rpc("tools/call", { name: ACTION, arguments: { ...args, [MCP_SESSION_ARG]: await grantOf(who) } });
    return { isError: result.isError, payload: JSON.parse(result.content[0].text) };
  };

  before(async () => {
    const admin = (await loadAiViewer(db, ids.admin))!;
    const provider = await createProvider(db, admin, createProviderSchema.parse({ name: "公司 Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl: "http://127.0.0.1:9/v1", apiKey: "placeholder-key-for-tests" }));
    const profile = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: provider.id } });
    const agent = await db.$transaction((tx) =>
      createAgent(tx, admin, createAgentSchema.parse({ name: "Hermes 助手", avatarColor: "#9065b0", providerId: provider.id, hermesProfileId: profile.id, visibility: "ALL", enabledTools: AI_CAPABILITY_NAMES })),
    );
    key = (await issueMcpCredential(db, admin, profile.id)).token;
    grantOf = async (who) => {
      const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[who], agent.botUserId));
      return (await issueMcpGrant(db, { providerId: provider.id, profileId: profile.id, userId: ids[who], chat: { conversationId: conv.id, botUserId: agent.botUserId, replyToId: null, threadRootId: null } }))!;
    };
  });

  it("tools/list 给出这个工具，会话凭据必填", pending("#23 Hermes MCP"), async () => {
    const tool = (await rpc("tools/list", {})).tools.find((t) => t.name === ACTION);
    assert.ok(tool, `tools/list 应包含 ${ACTION}`);
    assert.deepEqual(tool.inputSchema.required.sort(), [MCP_SESSION_ARG, "taskId"].sort());
  });

  it("直接上传文字和二进制内容：返回附件名和完整网址，提问人打开就是上传的内容", pending("#23 Hermes MCP"), async () => {
    const task = await newTask("Hermes 交付");
    const markdown = "# 调研结论\n\n先做附件，再做视图。\n";
    const { isError, payload } = await callTool("alice", { taskId: task, files: [{ name: "调研结论.md", text: markdown }, { name: "截图.png", contentBase64: PNG.toString("base64") }] });
    assert.equal(isError, false, JSON.stringify(payload));
    assert.deepEqual(await attached(task), ["调研结论.md", "截图.png"]);
    for (const name of ["调研结论.md", "截图.png"]) assert.ok(JSON.stringify(payload).includes(name), name);
    const links = linksOf(payload);
    assert.ok(links.length >= 2 && links.every((l) => l.origin === BASE_URL), JSON.stringify(links));
    const contents = await Promise.all(links.map(async (l) => Buffer.from(await (await openLink("alice", l)).arrayBuffer())));
    for (const expected of [Buffer.from(markdown), PNG]) assert.ok(contents.some((c) => c.equals(expected)));
  });

  it("不是自己参与的任务：先出确认卡，本人确认后挂上的就是当时上传的内容", pending("#23 Hermes MCP"), async () => {
    const task = (await pms.createTask(db, (await loadCurrentUser(ids.alice))!, ids.project, { title: "经理代传" })).id;
    const { isError, payload } = await callTool("mgr", { taskId: task, files: [{ name: "会议纪要.md", text: "# 纪要\n\n按期上线。\n" }] });
    assert.equal(isError, false, JSON.stringify(payload));
    assert.equal(payload.status, "pending_confirmation");
    assert.deepEqual(await attached(task), [], "确认前不落库");
    assert.equal((await confirmDraft(db, payload.draftId, ids.mgr)).status, "CONFIRMED");
    const [file] = linksOf(await f.card(payload.draftId)).filter((l) => l.taskId === task);
    assert.equal(await (await openLink("alice", file)).text(), "# 纪要\n\n按期上线。\n");
  });

  it("权限跟着提问人：不能往看不到的任务里挂，什么都不留下", pending("#23 Hermes MCP"), async () => {
    const task = await newTask("别人的任务");
    const before = storage.taskFiles();
    const { isError, payload } = await callTool("carol", { taskId: task, files: [{ name: "越权.md", text: "x" }] });
    assert.equal(isError, true);
    assert.match(payload.error, /任务不存在/);
    assert.deepEqual(await attached(task), []);
    assert.deepEqual(storage.taskFiles(), before);
  });
});
