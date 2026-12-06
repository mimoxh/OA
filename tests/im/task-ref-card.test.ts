// 交互式任务卡片：task 引用按统一可见性解析（私密独立任务对无关成员零标题泄露）、卡片快捷改状态并广播 ref.changed、
// 来源对话按查看者解析与定位链接、/pms/tasks 链接识别、文档引用的格式徽标，以及任务详情加载器的权限

import "./task-setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { extractLinks } from "@/lib/im/content";
import { docRefFile, resolveRefs, type RefViewer } from "@/lib/im/refs";
import { buildPlainTiptapDoc, createGroup, recallMessage, sendTextMessage } from "@/lib/im/service";
import {
  createTaskFromMessage,
  queueTaskChanged,
  resolveTaskSources,
  setTaskStatusFromCard,
  sourceMessageHref,
  taskChangeEvents,
  type TaskCardActor,
} from "@/lib/im/task-cards";
import * as pms from "@/lib/pms/service";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { loadTaskDetail } from "@/app/(app)/pms/tasks/load-task-detail";
import type { CurrentUser } from "@/lib/auth/dal";
import { cardPreview, unreadDividerSeq } from "@/components/im/list-model";

const ids: Record<string, string> = {};
const actor = (key: string, permissions = ["pms:view"]): TaskCardActor & RefViewer => ({ id: ids[key], name: key, departmentId: null, dataScopes: DEFAULT_DATA_SCOPES, permissions });
const say = async (conversationId: string, sender: string, text: string, threadRootId?: string) =>
  (await sendTextMessage(db, { conversationId, senderId: ids[sender], content: buildPlainTiptapDoc(text), threadRootId: threadRootId ?? null })).dto;

const published: { userIds: string[]; event: Record<string, unknown> }[] = [];
let rt: Server;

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

  const role = await db.role.create({ data: { key: "task-card-member", name: "成员", permissions: JSON.stringify(["pms:view"]), permVersion: 2 } });
  for (const key of ["alice", "bob", "carol", "dave", "mallory"]) ids[key] = (await db.user.create({ data: { email: `${key}@task-card.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "交付群", [ids.bob, ids.carol]))).id;
  // 私密独立任务：只有 alice（创建人）与 dave（协作人）是参与人
  ids.secret = (await pms.createTask(db, actor("alice"), null, { title: "绝密并购方案", collaboratorIds: [ids.dave] })).id;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => rt.close(() => r()));
});

describe("task 引用解析", () => {
  it("私密独立任务：参与人拿到编号 / 状态 / 编辑位，无关成员一律 forbidden 且不含标题，不存在为 not_found", async () => {
    const [ok] = await resolveRefs(actor("dave"), [{ type: "task", id: ids.secret }]);
    assert.ok(ok.ok);
    assert.equal(ok.title, "绝密并购方案");
    assert.equal(ok.href, `/pms/tasks/${ids.secret}`);
    assert.deepEqual({ code: ok.task?.code, status: ok.task?.status, canEdit: ok.task?.canEdit, project: ok.task?.projectName }, { code: "TSK-1", status: "TODO", canEdit: true, project: null });

    const [denied] = await resolveRefs(actor("mallory"), [{ type: "task", id: ids.secret }]);
    assert.deepEqual(denied, { type: "task", id: ids.secret, ok: false, reason: "forbidden" });
    assert.equal(JSON.stringify(denied).includes("并购"), false);

    const [noPerm] = await resolveRefs(actor("dave", []), [{ type: "task", id: ids.secret }]);
    assert.equal(noPerm.ok, false, "没有 pms:view 一律 forbidden");
    const [missing] = await resolveRefs(actor("dave"), [{ type: "task", id: "nope" }]);
    assert.deepEqual(missing, { type: "task", id: "nope", ok: false, reason: "not_found" });
  });

  it("站内 / 完整任务链接与项目页任务抽屉链接都识别为 task 引用", () => {
    assert.deepEqual(extractLinks("看下 /pms/tasks/t1。"), [{ type: "task", id: "t1" }]);
    assert.deepEqual(extractLinks("https://oa.example.com/pms/tasks/t2?deliverable=v1"), [{ type: "task", id: "t2" }]);
    assert.deepEqual(extractLinks("/pms/projects/p1?task=t3"), [{ type: "task", id: "t3" }]);
    assert.deepEqual(extractLinks("/pms/projects/p1"), [{ type: "project", id: "p1" }]);
  });

  it("文档引用补充 docKind 与上传文件的扩展名徽标", () => {
    const content = JSON.stringify({ type: "oa-file", v: 1, key: "11111111-2222-3333-4444-555555555555", fileName: "季度报告.pdf", size: 10, mediaType: "application/pdf" });
    assert.deepEqual(docRefFile({ kind: "file", content }), { fileName: "季度报告.pdf", ext: "pdf", badge: "PDF", family: "pdf", mimeType: "application/pdf" });
    assert.equal(docRefFile({ kind: "page", content: "{}" }), null);
  });
});

describe("卡片快捷改状态与 ref.changed 广播", () => {
  it("有编辑权的成员「开始处理 / 标记完成」，会话全员与任务受众收到只带类型与 id 的 ref.changed", async () => {
    const msg = await say(ids.group, "bob", "把交付清单整理一下");
    const created = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, messageId: msg.id, title: "整理交付清单", assigneeId: ids.bob, sourceVisible: false });
    ids.cardTask = created.taskId;

    await assert.rejects(setTaskStatusFromCard(db, actor("carol"), { taskId: created.taskId, status: "DONE" }), /任务不存在/, "看不到任务的群成员不能改");

    published.length = 0;
    const { flush } = await withRealtimeBuffer(async () => {
      const r = await db.$transaction((tx) => setTaskStatusFromCard(tx, actor("bob"), { taskId: created.taskId, status: "IN_PROGRESS" }));
      assert.deepEqual(r, { before: "TODO", after: "IN_PROGRESS" });
      await queueTaskChanged(db, [created.taskId]);
    });
    await flush();
    const ref = published.find((p) => p.event.type === "ref.changed");
    assert.ok(ref, "广播了 ref.changed");
    assert.deepEqual(ref.event.ref, { type: "task", id: created.taskId });
    assert.deepEqual(new Set(ref.userIds), new Set([ids.alice, ids.bob, ids.carol]), "贴过卡片的会话全员都收到（事件不含内容）");
    assert.equal(JSON.stringify(ref.event).includes("交付清单"), false);
    const base = published.find((p) => p.event.type === "base.changed");
    assert.ok(base && !base.userIds.includes(ids.carol), "base.changed 只发给看得到任务的人");

    const [preview] = await resolveRefs(actor("bob"), [{ type: "task", id: created.taskId }]);
    assert.ok(preview.ok && preview.task?.status === "IN_PROGRESS" && preview.status?.label === "进行中");
  });

  it("任务变化事件：协作人与负责人在受众里，状态值非法被拒", async () => {
    const items = await taskChangeEvents(db, [ids.secret]);
    const ref = items.find((i) => i.event.type === "ref.changed");
    assert.deepEqual(new Set(ref?.userIds), new Set([ids.alice, ids.dave]));
    await assert.rejects(setTaskStatusFromCard(db, actor("alice"), { taskId: ids.secret, status: "BOGUS" as never }), /状态不正确/);
  });
});

describe("来源对话", () => {
  it("定位链接：普通消息带 seq，话题消息再带 thread", () => {
    assert.equal(sourceMessageHref({ conversationId: "c1", seq: 12 }), "/messages/c1?seq=12");
    assert.equal(sourceMessageHref({ conversationId: "c1", seq: 13, threadRootId: "r1" }), "/messages/c1?seq=13&thread=r1");
    assert.equal(sourceMessageHref({ conversationId: "c1" }), "/messages/c1");
  });

  it("会话成员看到「会话名 · 发送人」与定位链接；不在会话里的参与人只知道来自他不在的对话；撤回后提示原消息已撤回", async () => {
    const root = await say(ids.group, "carol", "发布计划");
    const reply = await say(ids.group, "bob", "补一个灰度方案", root.id);
    const t = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, messageId: reply.id, title: "灰度方案", collaboratorIds: [ids.dave] });
    const forAlice = await resolveTaskSources(db, actor("alice"), [t.taskId]);
    assert.deepEqual(forAlice[t.taskId], { state: "ok", conversationName: "交付群", senderName: "bob", href: `/messages/${ids.group}?seq=${reply.seq}&thread=${root.id}` });
    const forDave = await resolveTaskSources(db, actor("dave"), [t.taskId]);
    assert.deepEqual(forDave[t.taskId], { state: "outsider" }, "协作人不在会话里：不返回会话名与发送人");
    assert.deepEqual(await resolveTaskSources(db, actor("mallory"), [t.taskId]), {}, "看不到任务的人什么都拿不到");

    const fresh = await say(ids.group, "alice", "这条转完就撤回");
    const t2 = await createTaskFromMessage(db, actor("alice"), { conversationId: ids.group, messageId: fresh.id, title: "撤回测试" });
    await recallMessage(db, fresh.id, ids.alice);
    const recalled = await resolveTaskSources(db, actor("bob"), [t2.taskId]);
    assert.deepEqual(recalled[t2.taskId], { state: "recalled", conversationName: "交付群", href: `/messages/${ids.group}` });
    assert.deepEqual((await resolveTaskSources(db, actor("alice"), [ids.secret]))[ids.secret], { state: "none" });
  });
});

describe("任务详情加载器", () => {
  const viewer = (key: string) => ({ ...actor(key) }) as unknown as CurrentUser;

  it("无关成员与不存在的任务都返回 null（页面给出同一个提示，不泄露标题）；参与人拿到独立任务的完整详情", async () => {
    assert.equal(await loadTaskDetail(viewer("mallory"), ids.secret), null);
    assert.equal(await loadTaskDetail(viewer("mallory"), "no-such-task"), null);
    const detail = await loadTaskDetail(viewer("dave"), ids.secret);
    assert.ok(detail);
    assert.equal(detail.task.code, "TSK-1");
    assert.equal(detail.task.projectId, null);
    assert.deepEqual(detail.task.collaboratorIds, [ids.dave]);
    assert.equal(detail.canEdit, true, "协作人可编辑");
    assert.equal(detail.canDelete, false, "独立任务只有创建人能删");
    assert.deepEqual(detail.source, { state: "none" });
    assert.ok(detail.members.some((m) => m.id === ids.mallory), "独立任务的负责人候选为全体在职成员");
  });
});

// W7 浏览器验收发现的两处小瑕疵：会话列表里任务卡片显示成「[卡片] [任务]」；自己刚生成的任务卡片上方出现「以下为新消息」
describe("会话列表预览与未读分隔线", () => {
  it("任务卡片预览只显示「[任务]」，其他卡片仍带「[卡片]」前缀", () => {
    assert.equal(cardPreview("[任务]"), "[任务]");
    assert.equal(cardPreview("王芳 邀请你参加「全员季度大会」"), "[卡片] 王芳 邀请你参加「全员季度大会」");
    assert.equal(cardPreview("[审批] 报销单待处理"), "[卡片] [审批] 报销单待处理", "方括号后还有正文时照常加前缀");
  });

  it("分隔线落在打开会话后第一条别人发来的消息上，自己发出的消息与卡片不算新消息", () => {
    const me = { id: "me", name: "我", avatarColor: "#000" };
    const peer = { id: "peer", name: "对方", avatarColor: "#111" };
    const items = [
      { seq: 3, sender: peer },
      { seq: 4, sender: me },
      { seq: 5, sender: me },
      { seq: 6, sender: peer },
    ];
    assert.equal(unreadDividerSeq(items, 3, "me"), 6);
    assert.equal(unreadDividerSeq(items.slice(0, 3), 3, "me"), null, "只有自己的新消息时不出现分隔线");
    assert.equal(unreadDividerSeq(items, 2, "me"), 3);
    assert.equal(unreadDividerSeq([{ seq: 9, sender: null }], 3, "me"), 9, "系统消息照常算新消息");
    assert.equal(unreadDividerSeq(null, 3, "me"), null);
  });
});
