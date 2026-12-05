/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具返回的任意 JSON */
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createPersonalSpace } from "@/lib/docs/personal";
import { extractText, parseContent } from "@/lib/docs/content";
import { applyDocPatch, docTextHash, findSection } from "@/lib/docs/patch";
import { markdownJson } from "@/lib/ai/actions/domains/docs";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { confirmDraft, cancelDraft } from "@/lib/ai/drafts";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const DOC_MD = "# 周报\n\n本周完成登录模块。\n\n## 风险\n\n接口延期。\n\n## 计划\n\n下周联调。";

async function mkDoc(spaceId: string, title: string, markdown: string, extra: object = {}) {
  const json = markdownJson(markdown);
  return (await db.document.create({ data: { spaceId, title, content: JSON.stringify(json), text: extractText(json), createdById: ids.admin, ...extra } })).id;
}

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: ["docs:view", "docs:edit", "ai:use"] },
    { key: "bob", perms: ["docs:view", "docs:edit", "ai:use"] },
    { key: "vic", perms: ["docs:view", "ai:use"] },
  ]);
  Object.assign(ids, f.ids);
  ids.alicePersonal = await createPersonalSpace(db, ids.alice);
  ids.bobPersonal = await createPersonalSpace(db, ids.bob);
  ids.team = (await db.space.create({ data: { name: "产品空间", visibility: "PUBLIC", createdById: ids.admin, members: { create: [{ userId: ids.alice, role: "member" }] } } })).id;
  ids.secret = (await db.space.create({ data: { name: "机密空间", visibility: "PRIVATE", createdById: ids.admin, members: { create: [{ userId: ids.bob, role: "owner" }] } } })).id;
  ids.note = await mkDoc(ids.alicePersonal, "我的周报", DOC_MD);
  ids.bobNote = await mkDoc(ids.bobPersonal, "鲍勃私人笔记", "鲍勃的秘密计划");
  ids.plan = await mkDoc(ids.team, "产品方案", "# 方案\n\n## 背景\n\n旧背景说明。\n\n## 目标\n\n提升留存。");
  ids.child = await mkDoc(ids.team, "方案附录", "附录内容", { parentId: ids.plan });
  ids.secretDoc = await mkDoc(ids.secret, "机密预算", "预算 100 万");
  ids.long = await mkDoc(ids.alicePersonal, "长文档", "甲".repeat(1500));
  ids.live = await mkDoc(ids.alicePersonal, "协同中的文档", "已有协同状态", { ydoc: Buffer.from([1, 2, 3]) });
});

after(() => f.close());

describe("云文档域：读取类动作（L0）", () => {
  it("docs_list_spaces 只列出可见空间：个人空间仅本人、私有空间仅成员", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_list_spaces");
    assert.equal(r.ok, true, JSON.stringify(r.result));
    const names = r.result.items.map((s: any) => s.name);
    assert.ok(names.includes("产品空间") && names.includes("我的文档空间"));
    assert.ok(!names.includes("机密空间"));
    assert.equal(r.result.items.filter((s: any) => s.type === "personal").length, 1, "看不到别人的个人空间");
  });

  it("docs_list_tree 返回嵌套目录；不可见空间与不存在的空间同样拒绝", async () => {
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "docs_list_tree", { spaceId: ids.team });
    assert.equal(r.ok, true);
    const plan = r.result.tree.find((n: any) => n.id === ids.plan);
    assert.equal(plan.children[0].id, ids.child);
    const denied = await f.call(ctx, "docs_list_tree", { spaceId: ids.secret });
    assert.equal(denied.ok, false);
    assert.match(denied.result.error, /不存在或当前用户无权查看/);
  });

  it("docs_read 分段读取并返回大纲；私有空间与他人个人空间的文档不可读（超管也读不到他人个人空间）", async () => {
    const ctx = await f.ctx("alice");
    const r1 = await f.call(ctx, "docs_read", { documentId: ids.long, maxChars: 1000 });
    assert.equal(r1.result.text.length, 1000);
    assert.equal(r1.result.truncated, true);
    assert.equal(r1.result.nextOffset, 1000);
    const r2 = await f.call(ctx, "docs_read", { documentId: ids.long, offset: r1.result.nextOffset, maxChars: 1000 });
    assert.equal(r2.result.text.length, 500);
    assert.equal(r2.result.nextOffset, null);
    const outline = (await f.call(ctx, "docs_read", { documentId: ids.note })).result.outline;
    assert.deepEqual(outline.map((h: any) => h.text), ["风险", "计划"]);
    for (const id of [ids.secretDoc, ids.bobNote, "nope"]) {
      const r = await f.call(ctx, "docs_read", { documentId: id });
      assert.equal(r.ok, false);
      assert.equal(r.result.error, "文档不存在或当前用户无权查看");
    }
    const admin = await f.call(await f.ctx("admin"), "docs_read", { documentId: ids.bobNote });
    assert.equal(admin.ok, false, "超管也不能读他人个人空间");
  });

  it("docs_search 只在可见空间中检索（未配置嵌入模型时为关键词检索）", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_search", { query: "预算" });
    assert.equal(r.ok, true);
    assert.equal(r.result.count, 0, "机密空间的文档搜不到");
    const hit = await f.call(await f.ctx("alice"), "docs_search", { query: "留存" });
    assert.deepEqual(hit.result.items.map((d: any) => d.id), [ids.plan]);
    assert.equal(hit.result.mode, "关键词");
  });
});

describe("云文档域：新建页面", () => {
  it("个人空间判 L1：直接创建 + 回执卡（可撤销），撤销后移入回收站", async () => {
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "docs_create_page", { title: "AI 会议纪要", content: "# 纪要\n\n- 第一条" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "executed");
    assert.equal(r.result.risk, "L1");
    assert.ok(r.result.undoableUntil);
    const docId = r.result.href.split("/").pop();
    const doc = await db.document.findUniqueOrThrow({ where: { id: docId } });
    assert.equal(doc.spaceId, ids.alicePersonal);
    assert.match(doc.text, /纪要/);
    const card = await f.card(r.result.draftId);
    assert.equal(card.draft!.action!.risk, "L1");
    assert.equal(card.status!.label, "已执行");
    assert.ok(card.draft!.action!.undoUntil);
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "ai_draft", entityId: r.result.draftId, action: "executed" } }), "记录审计");

    const u = await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(u.status, "UNDONE");
    assert.ok((await db.document.findUniqueOrThrow({ where: { id: docId } })).deletedAt, "撤销后进回收站");
    const undone = await f.card(r.result.draftId);
    assert.equal(undone.status!.label, "已撤销");
    assert.equal(undone.draft!.action!.resultSummary, "新建的文档已移入回收站", "卡片显示撤销结果");
    assert.equal(undone.draft!.action!.undoUntil, null);
    await assert.rejects(undoActionDraft(db, r.result.draftId, ids.alice), /已撤销/);
  });

  it("团队空间判 L2：生成待确认卡，确认后在父页面下创建子页面；只读成员不能创建", async () => {
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "docs_create_page", { title: "竞品分析", content: "竞品 A 与 B", space: "产品空间", parentId: ids.plan });
    assert.equal(r.result.status, "pending_confirmation");
    assert.equal(r.result.risk, "L2");
    assert.equal(await db.document.count({ where: { title: "竞品分析" } }), 0, "确认前不落库");
    const out = await confirmDraft(db, r.result.draftId, ids.alice);
    assert.equal(out.status, "CONFIRMED");
    const doc = await db.document.findFirstOrThrow({ where: { title: "竞品分析" } });
    assert.equal(doc.parentId, ids.plan);
    assert.equal(doc.spaceId, ids.team);

    const vic = await f.call(await f.ctx("vic"), "docs_create_page", { title: "x", content: "y" });
    assert.equal(vic.ok, false);
    assert.match(vic.result.error, /编辑权限/);
    const secret = await f.call(ctx, "docs_create_page", { title: "x", content: "y", spaceId: ids.secret });
    assert.equal(secret.ok, false);
    assert.match(secret.result.error, /没有找到你可编辑的空间/);
  });
});

describe("云文档域：修订正文 docs_patch_content", () => {
  it("个人空间 append 判 L1：先写修订前版本快照，清理旧向量；一键撤销无损恢复原文", async () => {
    const before = await db.document.findUniqueOrThrow({ where: { id: ids.note } });
    await db.aiDocEmbedding.create({ data: { documentId: ids.note, modelKey: "p:m", dimensions: 2, chunkIndex: 0, contentHash: "h", content: "旧", vector: Buffer.alloc(8) } });
    const r = await f.call(await f.ctx("alice"), "docs_patch_content", { documentId: ids.note, mode: "append", content: "## 补充\n\n新增结论。" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "executed");
    const after = await db.document.findUniqueOrThrow({ where: { id: ids.note } });
    assert.match(after.text, /新增结论/);
    assert.match(after.text, /下周联调/);
    const v = await db.documentVersion.findFirstOrThrow({ where: { documentId: ids.note }, orderBy: { createdAt: "desc" } });
    assert.equal(v.content, before.content, "快照是修订前的内容");
    assert.equal(await db.aiDocEmbedding.count({ where: { documentId: ids.note } }), 0, "旧向量已清理");
    const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.result.draftId } });
    assert.deepEqual(JSON.parse(d.undoJson!), { type: "doc_version", documentId: ids.note, versionId: v.id });
    const card = await f.card(d.id);
    assert.match(card.draft!.action!.textDiff!.after, /新增结论/);

    await undoActionDraft(db, d.id, ids.alice);
    const restored = await db.document.findUniqueOrThrow({ where: { id: ids.note } });
    assert.equal(restored.text, before.text, "撤销后正文完全恢复");
    assert.equal(docTextHash(parseContent(restored.content)), docTextHash(parseContent(before.content)));
  });

  it("团队空间 replace_section 判 L2：卡片展示修订前后片段，确认后只替换该章节", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_patch_content", { documentId: ids.plan, mode: "replace_section", heading: "背景", content: "新的背景：市场变化。" });
    assert.equal(r.result.status, "pending_confirmation");
    const card = await f.card(r.result.draftId);
    assert.equal(card.draft!.action!.mode, "confirm");
    assert.match(card.draft!.action!.textDiff!.before, /旧背景说明/);
    assert.match(card.draft!.action!.textDiff!.after, /市场变化/);
    assert.match((await db.document.findUniqueOrThrow({ where: { id: ids.plan } })).text, /旧背景说明/, "确认前未修改");
    const out = await confirmDraft(db, r.result.draftId, ids.alice);
    assert.equal(out.status, "CONFIRMED", out.error ?? "");
    const doc = await db.document.findUniqueOrThrow({ where: { id: ids.plan } });
    assert.doesNotMatch(doc.text, /旧背景说明/);
    assert.match(doc.text, /市场变化/);
    assert.match(doc.text, /提升留存/, "其他章节保留");
    assert.match(doc.text, /背景/, "保留原章节标题");
  });

  it("乐观锁：生成卡片后文档被他人修改，确认时失败且不覆盖", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_patch_content", { documentId: ids.plan, mode: "prepend", content: "置顶说明" });
    await db.document.update({ where: { id: ids.plan }, data: { content: JSON.stringify(markdownJson("被同事改写")), text: "被同事改写" } });
    const out = await confirmDraft(db, r.result.draftId, ids.alice);
    assert.equal(out.status, "FAILED");
    assert.match(out.error!, /已被修改/);
    assert.equal((await db.document.findUniqueOrThrow({ where: { id: ids.plan } })).text, "被同事改写");
    assert.equal((await cancelDraft(db, r.result.draftId, ids.alice)).status, "CANCELLED");
  });

  it("章节不存在时返回文档中的标题；只读成员与不可见文档拒绝", async () => {
    const ctx = await f.ctx("alice");
    const miss = await f.call(ctx, "docs_patch_content", { documentId: ids.note, mode: "replace_section", heading: "不存在的章节", content: "x" });
    assert.equal(miss.ok, false);
    assert.match(miss.result.error, /没有找到标题「不存在的章节」.*风险、计划/);
    const vic = await f.call(await f.ctx("vic"), "docs_patch_content", { documentId: ids.plan, mode: "append", content: "x" });
    assert.equal(vic.ok, false);
    const secret = await f.call(ctx, "docs_patch_content", { documentId: ids.secretDoc, mode: "append", content: "x" });
    assert.equal(secret.result.error, "文档不存在或当前用户无权查看");
  });

  it("协同服务未运行且文档已有 Yjs 状态：明确报错，不写库、不留执行记录", async () => {
    const drafts = await db.aiActionDraft.count();
    const versions = await db.documentVersion.count({ where: { documentId: ids.live } });
    const r = await f.call(await f.ctx("alice"), "docs_patch_content", { documentId: ids.live, mode: "append", content: "不应写入" });
    assert.equal(r.ok, false);
    assert.match(r.result.error, /协同服务未运行/);
    const doc = await db.document.findUniqueOrThrow({ where: { id: ids.live } });
    assert.equal(doc.text, "已有协同状态");
    assert.deepEqual([...doc.ydoc!], [1, 2, 3], "Yjs 状态未被覆盖");
    assert.equal(await db.aiActionDraft.count(), drafts);
    assert.equal(await db.documentVersion.count({ where: { documentId: ids.live } }), versions);
  });

  it("撤销只限本人、只限 10 分钟内", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_patch_content", { documentId: ids.note, mode: "prepend", content: "置顶" });
    await assert.rejects(undoActionDraft(db, r.result.draftId, ids.bob), /只有发起人本人/);
    await assert.rejects(undoActionDraft(db, r.result.draftId, ids.alice, new Date(Date.now() + 11 * 60_000)), /已超过 10 分钟/);
    assert.match((await db.document.findUniqueOrThrow({ where: { id: ids.note } })).text, /置顶/, "超时撤销不改动文档");
  });
});

describe("修订算法（纯函数）", () => {
  const doc = markdownJson(DOC_MD);
  it("append / prepend / replace_all；开头的一级标题保留在正文里", () => {
    assert.match(extractText(applyDocPatch(doc, { mode: "append", markdown: "尾部" }).doc), /下周联调[\s\S]*尾部$/);
    assert.match(extractText(applyDocPatch(doc, { mode: "prepend", markdown: "# 摘要\n\n开头" }).doc), /^摘要\s+开头/);
    const all = applyDocPatch(doc, { mode: "replace_all", markdown: "# 全新\n\n内容" });
    assert.equal(extractText(all.doc).replace(/\s+/g, " ").trim(), "全新 内容");
    assert.match(all.before, /本周完成登录模块/);
    assert.throws(() => applyDocPatch(doc, { mode: "append", markdown: "  " }), /不能为空/);
  });

  it("replace_section 定位到下一个同级或更高级标题为止；新内容以标题开头时替换原标题", () => {
    const content = doc.content ?? [];
    const sec = findSection(content, "风险")!;
    assert.equal(content[sec.start].type, "heading");
    assert.ok(sec.end < content.length);
    const r = applyDocPatch(doc, { mode: "replace_section", markdown: "## 风险（更新）\n\n已解决。", heading: "风险" });
    const text = extractText(r.doc);
    assert.match(text, /风险（更新）\s+已解决。\s+计划/);
    assert.doesNotMatch(text, /接口延期/);
    assert.match(r.before, /接口延期/);
  });
});
