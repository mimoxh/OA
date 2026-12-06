// IM 对话一键转任务（无需 AI）：单聊 / 群聊 / 话题消息转任务、独立任务 TSK-* 与项目任务编号、来源会话可见性、
// 撤回消息与伪造会话的拒绝、任务卡片消息不含任务标题，以及「转为任务」对话框的预填与菜单项

import "./task-setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { DEFAULT_DATA_SCOPES, type DataScopeMap } from "@/lib/auth/data-scope";
import { buildPlainTiptapDoc, createGroup, getOrCreateDirect, recallMessage, sendTextMessage } from "@/lib/im/service";
import { resolveRefs } from "@/lib/im/refs";
import { createTaskFromMessage, listWritableProjects, sendTaskCard, TASK_CARD_TEXT, type TaskCardActor } from "@/lib/im/task-cards";
import type { Card } from "@/lib/im/types";
import { canViewTask } from "@/lib/pms/task-access";
import { normalizeActionItems } from "@/components/ui/action-menu";
import { buildMessageMenuItems } from "@/components/im/im-menu-items";
import { canConvertMessage, canCreateTaskIn, taskDraftFromMessage } from "@/components/im/quick-task-model";
import type { ConversationDTO, MessageDTO } from "@/lib/im/types";

const ids: Record<string, string> = {};
const SELF_PMS: DataScopeMap = { ...DEFAULT_DATA_SCOPES, pms: "SELF" };
const actor = (key: string, scopes: DataScopeMap = DEFAULT_DATA_SCOPES): TaskCardActor => ({ id: ids[key], name: key, departmentId: null, dataScopes: scopes, permissions: ["pms:view"] });
const say = async (conversationId: string, sender: string, text: string, threadRootId?: string) =>
  (await sendTextMessage(db, { conversationId, senderId: ids[sender], content: buildPlainTiptapDoc(text), threadRootId: threadRootId ?? null })).dto;

before(async () => {
  const role = await db.role.create({ data: { key: "im-task-member", name: "成员", permissions: JSON.stringify(["pms:view"]), permVersion: 2 } });
  for (const key of ["alice", "bob", "carol", "dave", "erin"]) ids[key] = (await db.user.create({ data: { email: `${key}@im-task.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  ids.direct = (await getOrCreateDirect(db, ids.alice, ids.bob)).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "需求讨论群", [ids.bob, ids.carol, ids.dave]))).id;
  ids.otherGroup = (await db.$transaction((tx) => createGroup(tx, ids.bob, "别人的群", [ids.carol]))).id;
  const project = await db.project.create({
    data: { code: "PRJ001", name: "官网改版", ownerId: ids.alice, status: "ACTIVE", visibility: "PRIVATE", members: { create: [{ userId: ids.alice, role: "owner" }, { userId: ids.erin, role: "viewer" }] } },
  });
  ids.project = project.id;
  ids.todoProject = (await db.project.create({ data: { code: `TODO-${ids.alice}`, name: "个人待办", ownerId: ids.alice, status: "ACTIVE" } })).id;
});

after(async () => {
  await db.$disconnect();
});

describe("消息转任务：单聊 / 群聊 / 话题", () => {
  it("单聊里把对方的消息转为独立任务：TSK-1，记录来源会话与消息，并在会话里发一张不含标题的任务卡片", async () => {
    const msg = await say(ids.direct, "bob", "麻烦明天前把报价单发我\n第二行细节");
    const res = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.direct, messageId: msg.id, title: "整理并发送报价单", assigneeId: ids.alice });
    assert.equal(res.code, "TSK-1");
    assert.equal(res.projectId, null);
    assert.equal(res.href, `/pms/tasks/${res.taskId}`);
    const t = await db.task.findUniqueOrThrow({ where: { id: res.taskId } });
    assert.equal(t.projectId, null);
    assert.equal(t.sourceConversationId, ids.direct);
    assert.equal(t.sourceMessageId, msg.id);
    assert.equal(t.sourceVisible, true, "来源会话成员可见默认开启");
    assert.ok(res.card, "默认发送任务卡片");
    const card = await db.message.findUniqueOrThrow({ where: { id: res.card!.id } });
    assert.equal(card.type, "CARD");
    assert.equal(card.text, TASK_CARD_TEXT);
    assert.equal(card.refType, "task");
    assert.equal(card.refId, res.taskId);
    assert.equal(card.threadRootId, null);
    const content = JSON.parse(card.content) as Card;
    assert.equal(content.template, "task");
    assert.deepEqual(content.ref, { type: "task", id: res.taskId });
    assert.equal(card.content.includes("报价单") || card.text.includes("报价单"), false, "卡片消息里不存任务标题");
    assert.equal(await canViewTask(db, actor("bob"), res.taskId), true, "单聊对方作为来源会话成员可见");
    ids.directTask = res.taskId;
  });

  it("群聊消息关联项目：生成项目编号 PRJ001-1；不在项目里的群成员看卡片为 forbidden，不泄露标题", async () => {
    const msg = await say(ids.group, "dave", "首页 banner 需要换新图");
    const res = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, messageId: msg.id, title: "更换首页 banner", projectId: ids.project, priority: "HIGH" });
    assert.equal(res.code, "PRJ001-1");
    assert.equal(res.projectId, ids.project);
    const t = await db.task.findUniqueOrThrow({ where: { id: res.taskId } });
    assert.equal(t.priority, "HIGH");
    const [forDave] = await resolveRefs({ ...actor("dave", SELF_PMS), permissions: ["pms:view"] }, [{ type: "task", id: res.taskId }]);
    assert.equal(forDave.ok, false);
    assert.equal(JSON.stringify(forDave).includes("banner"), false);
    const [forAlice] = await resolveRefs({ ...actor("alice"), permissions: ["pms:view"] }, [{ type: "task", id: res.taskId }]);
    assert.ok(forAlice.ok && forAlice.task?.code === "PRJ001-1");
  });

  it("关闭「来源会话成员可见」：群里的非参与人看不到；开启时同一位群成员可见但只读", async () => {
    const msg = await say(ids.group, "bob", "周五前出一版竞品分析");
    const hidden = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, messageId: msg.id, title: "竞品分析（私密）", sourceVisible: false });
    assert.equal(await canViewTask(db, actor("carol"), hidden.taskId), false, "关闭可见后群成员不可见");
    const [preview] = await resolveRefs({ ...actor("carol"), permissions: ["pms:view"] }, [{ type: "task", id: hidden.taskId }]);
    assert.deepEqual(preview, { type: "task", id: hidden.taskId, ok: false, reason: "forbidden" });

    const visible = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, messageId: msg.id, title: "竞品分析（公开）" });
    assert.equal(await canViewTask(db, actor("carol"), visible.taskId), true, "默认开启时群成员可见");
    const [open] = await resolveRefs({ ...actor("carol"), permissions: ["pms:view"] }, [{ type: "task", id: visible.taskId }]);
    assert.ok(open.ok && open.task && open.task.canEdit === false, "来源会话成员只读");
  });

  it("话题里的消息转任务：任务卡片发回原话题，根消息回复数随之增加", async () => {
    const root = await say(ids.group, "carol", "上线检查清单");
    const reply = await say(ids.group, "dave", "还差回滚预案", root.id);
    const before = await db.message.findUniqueOrThrow({ where: { id: root.id } });
    const res = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, messageId: reply.id, title: "补充回滚预案" });
    const card = await db.message.findUniqueOrThrow({ where: { id: res.card!.id } });
    assert.equal(card.threadRootId, root.id);
    const after = await db.message.findUniqueOrThrow({ where: { id: root.id } });
    assert.equal(after.threadCount, before.threadCount + 1);
  });

  it("输入框工具栏新建（无来源消息）：记录来源会话，卡片可发到指定话题；不发卡片时不产生消息", async () => {
    const root = await say(ids.group, "bob", "设计评审");
    const res = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, threadRootId: root.id, title: "准备评审材料" });
    const t = await db.task.findUniqueOrThrow({ where: { id: res.taskId } });
    assert.equal(t.sourceConversationId, ids.group);
    assert.equal(t.sourceMessageId, null);
    assert.equal((await db.message.findUniqueOrThrow({ where: { id: res.card!.id } })).threadRootId, root.id);

    const count = await db.message.count({ where: { conversationId: ids.group } });
    const silent = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, title: "不发卡片", sendCard: false });
    assert.equal(silent.card, null);
    assert.equal(await db.message.count({ where: { conversationId: ids.group } }), count);
  });
});

describe("拒绝转换", () => {
  it("已撤回的消息不能转为任务", async () => {
    const msg = await say(ids.direct, "alice", "这条马上撤回");
    await recallMessage(db, msg.id, ids.alice);
    await assert.rejects(createTaskFromMessage(db, actor("alice"), { conversationId: ids.direct, messageId: msg.id, title: "x" }), /原消息已撤回/);
  });

  it("不是会话成员时伪造 conversationId 被拒，且不会建出任务", async () => {
    const msg = await say(ids.otherGroup, "bob", "内部讨论：预算");
    const before = await db.task.count();
    await assert.rejects(createTaskFromMessage(db, actor("alice"), { conversationId: ids.otherGroup, messageId: msg.id, title: "偷看预算" }), /你不在该会话中/);
    assert.equal(await db.task.count(), before);
  });

  it("消息不属于该会话、项目无写权限或是遗留个人待办项目时被拒", async () => {
    const other = await say(ids.otherGroup, "bob", "别的会话的消息");
    await assert.rejects(createTaskFromMessage(db, actor("bob"), { conversationId: ids.group, messageId: other.id, title: "x" }), /消息不存在/);
    const msg = await say(ids.group, "bob", "随便一条");
    await assert.rejects(createTaskFromMessage(db, actor("bob"), { conversationId: ids.group, messageId: msg.id, title: "x", projectId: ids.project }), /只有项目成员可以编辑/);
    await assert.rejects(createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, messageId: msg.id, title: "x", projectId: ids.todoProject }), /项目不存在/);
  });

  it("会话直发任务卡片：看不到任务的成员发不了（按任务不存在处理）", async () => {
    await assert.rejects(sendTaskCard(db, actor("dave"), { conversationId: ids.group, taskId: ids.directTask }), /任务不存在/);
    const dto = await sendTaskCard(db, actor("bob"), { conversationId: ids.group, taskId: ids.directTask });
    assert.equal(dto.type, "CARD");
  });
});

describe("可选项目与对话框预填", () => {
  it("所属项目下拉只列可写项目：只读成员与遗留个人待办都不出现", async () => {
    assert.deepEqual((await listWritableProjects(db, actor("alice"))).map((p) => p.code), ["PRJ001"]);
    assert.deepEqual(await listWritableProjects(db, actor("erin")), [], "viewer 角色不能建任务");
  });

  it("标题取首个非空行并去掉 Markdown，描述为全文；图片 / 文件消息用文件名", () => {
    const draft = taskDraftFromMessage({ type: "TEXT", text: "\n## **紧急**：修复 [登录页](https://x.test) 白屏\n详情见日志", content: null });
    assert.equal(draft.title, "紧急：修复 登录页 白屏");
    assert.equal(draft.description, "## **紧急**：修复 [登录页](https://x.test) 白屏\n详情见日志");
    assert.equal(Array.from(taskDraftFromMessage({ type: "TEXT", text: "长".repeat(80), content: null }).title).length, 60);
    const file = taskDraftFromMessage({ type: "FILE", text: "[文件] 合同.pdf", content: { filename: "合同.pdf" } });
    assert.equal(file.title, "处理文件：合同.pdf");
  });

  it("会话与消息的可转换判断：单聊 / 群聊可转，系统会话与 AI Studio 不可；撤回与生成中的消息不可", () => {
    assert.equal(canCreateTaskIn({ type: "DIRECT" }), true);
    assert.equal(canCreateTaskIn({ type: "GROUP" }), true);
    assert.equal(canCreateTaskIn({ type: "BOT" }), false);
    assert.equal(canCreateTaskIn({ type: "DIRECT", studio: true }), false);
    assert.equal(canConvertMessage({ type: "TEXT", recalled: false }), true);
    assert.equal(canConvertMessage({ type: "IMAGE", recalled: false }), true);
    assert.equal(canConvertMessage({ type: "TEXT", recalled: true }), false);
    assert.equal(canConvertMessage({ type: "SYSTEM", recalled: false }), false);
    assert.equal(canConvertMessage({ type: "TEXT", recalled: false }, true), false);
  });

  it("消息菜单：直接「转为任务」三端同源（含手机 ActionSheet），AI 入口改名为「让 AI 整理为任务」", () => {
    const conv = { id: "c1", type: "GROUP", memberCount: 3 } as ConversationDTO;
    const msg = { id: "m1", conversationId: "c1", seq: 1, type: "TEXT", sender: { id: "u2", name: "李娜", avatarColor: "#000" }, content: null, text: "帮忙看下", mentions: [], links: [], replyTo: null, clientMsgId: null, recalled: false, editedAt: null, reactions: [], threadRootId: null, threadCount: 0, threadLastAt: null, threadParticipants: [], createdAt: new Date().toISOString() } as MessageDTO;
    const items = normalizeActionItems(buildMessageMenuItems({ msg, conv, meId: "u1", studioEnabled: true, onReact: () => {}, onSendToStudio: () => {}, onConvertToTask: () => {} }));
    const convert = items.find((i) => i.key === "convert-to-task");
    assert.ok(convert && convert.kind === undefined && !convert.hidden && convert.label === "转为任务" && convert.sheetVisible !== false);
    const ai = items.find((i) => i.key === "ai-to-task");
    assert.ok(ai && ai.kind === undefined && ai.label === "让 AI 整理为任务");
    const without = normalizeActionItems(buildMessageMenuItems({ msg, conv, meId: "u1", onReact: () => {} }));
    assert.equal(without.some((i) => i.key === "convert-to-task"), false, "不在聊天页（没有转任务入口）时不显示");
  });
});
