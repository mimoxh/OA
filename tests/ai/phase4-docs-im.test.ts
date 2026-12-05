// #66 Phase 4：云文档生命周期（移动 / 回收站 / 恢复 / 评论）与 IM 群聊协同（建群 / 拉人 / 群名与群公告 / 置顶免打扰）
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createPersonalSpace } from "@/lib/docs/personal";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { AI_ACTION_NAMES } from "@/lib/ai/actions/catalog";
import { confirmDraft } from "@/lib/ai/drafts";
import { createGroup } from "@/lib/im/service";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};

const mkDoc = async (spaceId: string, title: string, extra: Record<string, unknown> = {}) =>
  (await db.document.create({ data: { spaceId, title, createdById: ids.alice, ...extra } })).id;
const docOf = (id: string) => db.document.findUniqueOrThrow({ where: { id } });

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: ["docs:view", "docs:edit", "ai:use"] },
    { key: "bob", perms: ["docs:view", "docs:edit", "ai:use"] },
    { key: "carol", perms: ["docs:view", "ai:use"] },
  ]);
  Object.assign(ids, f.ids);
  ids.personal = await createPersonalSpace(db, ids.alice);
  ids.team = (await db.space.create({ data: { name: "产品空间", visibility: "PUBLIC", createdById: ids.admin, members: { create: [{ userId: ids.alice, role: "editor" }] } } })).id;
  ids.a = await mkDoc(ids.personal, "资料 A");
  ids.b = await mkDoc(ids.personal, "资料 B");
  ids.c = await mkDoc(ids.personal, "资料 C");
  ids.folder = await mkDoc(ids.personal, "归档目录");
  ids.child = await mkDoc(ids.personal, "子页面", { parentId: ids.a });
  ids.file = await mkDoc(ids.personal, "合同.pdf", { kind: "file" });
  ids.table = await mkDoc(ids.personal, "清单表", { kind: "database" });
  ids.teamDoc = await mkDoc(ids.team, "团队方案");
  ids.botUserOther = (await db.user.create({ data: { email: "hook@gw.test", name: "外部机器人", passwordHash: "x", roleId: (await db.role.findFirstOrThrow()).id, isBot: true } })).id;
});

after(() => f.close());

describe("云文档目录整理：docs_move_document", () => {
  it("个人空间内移动判 L1：放入新父页面；撤销后放回原位（原来紧随其后的同级之前）", async () => {
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "docs_move_document", { documentId: ids.b, parentId: ids.folder });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    assert.equal(r.result.risk, "L1");
    assert.equal((await docOf(ids.b)).parentId, ids.folder);
    const card = await f.card(r.result.draftId);
    assert.deepEqual(card.draft!.action!.diff!.map((d) => [d.before, d.after]), [["我的文档空间 / 根目录", "我的文档空间 / 归档目录"]]);
    await undoActionDraft(db, r.result.draftId, ids.alice);
    const roots = await db.document.findMany({ where: { spaceId: ids.personal, parentId: null, deletedAt: null }, orderBy: { sortOrder: "asc" }, select: { id: true } });
    const order = roots.map((x) => x.id);
    assert.equal((await docOf(ids.b)).parentId, null);
    assert.ok(order.indexOf(ids.b) === order.indexOf(ids.c) - 1, "放回到「资料 C」之前");
  });

  it("不能移入文件 / 多维表格下，也不能移到自己的子页面下（防环路）；移到团队空间判 L2", async () => {
    const ctx = await f.ctx("alice");
    const file = await f.call(ctx, "docs_move_document", { documentId: ids.c, parentId: ids.file });
    assert.match(file.result.error, /文件下不能创建子页面/);
    const table = await f.call(ctx, "docs_move_document", { documentId: ids.c, parentId: ids.table });
    assert.match(table.result.error, /多维表格/);
    const loop = await f.call(ctx, "docs_move_document", { documentId: ids.a, parentId: ids.child });
    assert.match(loop.result.error, /自己的子页面/);
    const cross = await f.call(ctx, "docs_move_document", { documentId: ids.c, spaceId: "产品空间" });
    assert.equal(cross.result.risk, "L2");
    assert.match((await f.card(cross.result.draftId)).draft!.action!.warning!, /跨空间移动/);
  });
});

describe("云文档回收站：移入 / 恢复（AI 不提供彻底删除）", () => {
  it("个人空间移入回收站判 L1（子页面一并移入），撤销即从回收站恢复", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_trash_document", { documentId: ids.a });
    assert.equal(r.result.risk, "L1", JSON.stringify(r.result));
    assert.ok((await docOf(ids.a)).deletedAt && (await docOf(ids.child)).deletedAt);
    const u = await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(u.message, "文档已从回收站恢复");
    assert.equal((await docOf(ids.a)).deletedAt, null);
    assert.equal((await docOf(ids.child)).deletedAt, null);
  });

  it("团队空间判 L2；从回收站按标题恢复（个人空间 L1，撤销后重新移入回收站）；只读成员不能移入回收站", async () => {
    const team = await f.call(await f.ctx("alice"), "docs_trash_document", { documentId: ids.teamDoc });
    assert.equal(team.result.risk, "L2");
    assert.match((await f.card(team.result.draftId)).draft!.action!.warning!, /彻底删除只能由本人/);
    await db.document.update({ where: { id: ids.c }, data: { deletedAt: new Date() } });
    const r = await f.call(await f.ctx("alice"), "docs_restore_document", { query: "资料 C" });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    assert.equal((await docOf(ids.c)).deletedAt, null);
    assert.equal((await undoActionDraft(db, r.result.draftId, ids.alice)).message, "恢复的文档已重新移入回收站");
    assert.ok((await docOf(ids.c)).deletedAt);
    const carol = await f.call(await f.ctx("carol"), "docs_trash_document", { documentId: ids.teamDoc });
    assert.equal(carol.ok, false);
    assert.ok(!AI_ACTION_NAMES.some((n) => /purge|forever|empty_trash|destroy/.test(n)), "AI 动作目录中没有彻底删除");
  });
});

describe("云文档回收站：边界", () => {
  it("恢复不在回收站中的文档给出提示；只读成员不能恢复团队空间文档", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_restore_document", { documentId: ids.b });
    assert.match(r.result.error, /回收站中没有你可见的文档/);
    await db.document.update({ where: { id: ids.teamDoc }, data: { deletedAt: new Date() } });
    const carol = await f.call(await f.ctx("carol"), "docs_restore_document", { documentId: ids.teamDoc });
    assert.equal(carol.ok, false);
    await db.document.update({ where: { id: ids.teamDoc }, data: { deletedAt: null } });
  });
});

describe("云文档评论：docs_add_comment", () => {
  it("个人空间评论判 L1（撤销删除评论）；团队空间判 L2，@ 提及的同事收到通知", async () => {
    const mine = await f.call(await f.ctx("alice"), "docs_add_comment", { documentId: ids.b, content: "自己的备忘" });
    assert.equal(mine.result.risk, "L1", JSON.stringify(mine.result));
    const cid = mine.result.data.commentId;
    assert.ok(await db.comment.findUnique({ where: { id: cid } }));
    await undoActionDraft(db, mine.result.draftId, ids.alice);
    assert.equal(await db.comment.findUnique({ where: { id: cid } }), null);
    const team = await f.call(await f.ctx("carol"), "docs_add_comment", { documentId: ids.teamDoc, content: "请 @bob 看下第二章", quote: "第二章" });
    assert.equal(team.result.risk, "L2", "只读成员也能评论，但团队空间需要确认");
    assert.match(JSON.stringify((await f.card(team.result.draftId)).fields), /提及.*bob/);
    assert.equal((await confirmDraft(db, team.result.draftId, ids.carol)).status, "CONFIRMED");
    const c = await db.comment.findFirstOrThrow({ where: { targetId: ids.teamDoc } });
    assert.equal(c.quote, "第二章");
    assert.equal(await db.notification.count({ where: { userId: ids.bob, type: "mention" } }), 1);
  });
});

describe("IM 群聊协同", () => {
  it("im_create_group 判 L2：确认卡预览群名、群主与成员名单；确认后本人为群主并发出开场说明；机器人与未知同事不能拉入", async () => {
    const ctx = await f.ctx("alice");
    const bot = await f.call(ctx, "im_create_group", { name: "x", members: ["外部机器人"] });
    assert.equal(bot.ok, false);
    const nobody = await f.call(ctx, "im_create_group", { name: "x", members: ["不存在的人"] });
    assert.match(nobody.result.error, /没有找到成员/);
    const r = await f.call(ctx, "im_create_group", { name: "Q1 冲刺群", members: ["bob", "carol", "bob"], intro: "大家好，本群用于 Q1 冲刺同步" });
    assert.equal(r.result.risk, "L2", JSON.stringify(r.result));
    const card = await f.card(r.result.draftId);
    assert.match(JSON.stringify(card.fields), /初始成员.*2 人：bob、carol/);
    assert.equal(await db.conversation.count({ where: { name: "Q1 冲刺群" } }), 0, "确认前不建群");
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice)).status, "CONFIRMED");
    const conv = await db.conversation.findFirstOrThrow({ where: { name: "Q1 冲刺群" }, include: { members: true } });
    assert.equal(conv.ownerId, ids.alice);
    assert.equal(conv.members.length, 3);
    assert.ok(await db.message.findFirst({ where: { conversationId: conv.id, senderId: ids.alice, text: { contains: "Q1 冲刺同步" } } }));
    ids.group = conv.id;
  });

  it("拉人与改群名 / 群公告只限群主或管理员；普通成员与非成员被拒绝（成员隔离）", async () => {
    const memberTry = await f.call(await f.ctx("bob"), "im_update_group", { group: ids.group, name: "改名" });
    assert.match(memberTry.result.error, /只有群主或管理员/);
    const outsider = await db.$transaction((tx) => createGroup(tx, ids.bob, "鲍勃小群", [ids.carol]));
    const notMember = await f.call(await f.ctx("alice"), "im_add_group_members", { group: outsider.id, members: ["carol"] });
    assert.match(notMember.result.error, /没有找到你所在的群聊/);
    const dup = await f.call(await f.ctx("alice"), "im_add_group_members", { group: "Q1 冲刺群", members: ["bob"] });
    assert.match(dup.result.error, /都已在群聊中/);
    const r = await f.call(await f.ctx("alice"), "im_update_group", { group: "Q1 冲刺群", name: "Q1 冲刺（发布）", notice: "周五 18:00 封版" });
    assert.equal(r.result.risk, "L2");
    assert.deepEqual((await f.card(r.result.draftId)).draft!.action!.diff!.map((d) => d.label), ["群名称", "群公告"]);
    await confirmDraft(db, r.result.draftId, ids.alice);
    assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: ids.group } })).name, "Q1 冲刺（发布）");
    assert.ok(await db.message.findFirst({ where: { conversationId: ids.group, text: { contains: "📢 群公告" } } }));
  });

  it("im_update_conversation_pref 判 L1：置顶 + 免打扰直接执行，撤销恢复；已是该状态时提示", async () => {
    const ctx = await f.ctx("bob");
    const r = await f.call(ctx, "im_update_conversation_pref", { conversation: "Q1 冲刺（发布）", pinned: true, muted: true });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    assert.equal(r.result.risk, "L1");
    const m = () => db.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: ids.group, userId: ids.bob } } });
    assert.deepEqual([(await m()).pinned, (await m()).muted], [true, true]);
    const again = await f.call(ctx, "im_update_conversation_pref", { conversation: ids.group, pinned: true });
    assert.match(again.result.error, /已是该状态/);
    await undoActionDraft(db, r.result.draftId, ids.bob);
    assert.deepEqual([(await m()).pinned, (await m()).muted], [false, false]);
    const alien = await f.call(await f.ctx("alice"), "im_update_conversation_pref", { conversation: "鲍勃小群", muted: true });
    assert.equal(alien.ok, false, "不能操作未加入的会话");
  });
});
