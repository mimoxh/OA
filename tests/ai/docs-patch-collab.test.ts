/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具返回的任意 JSON */
// 真实 Hocuspocus 协同服务（随机端口）：POST /apply-content 在 Y.Doc 事务内写入、版本快照、双链与向量清理、在线协作者实时可见
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { TiptapTransformer } from "@hocuspocus/transformer";
import { db } from "@/lib/db";
import { createPersonalSpace } from "@/lib/docs/personal";
import { extractText, parseContent } from "@/lib/docs/content";
import { COLLAB_FIELD } from "@/lib/docs/schema";
import { callCollab, CollabRequestError } from "@/lib/docs/collab-client";
import { docTextHash } from "@/lib/docs/patch";
import { markdownJson } from "@/lib/ai/actions/domains/docs";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { confirmDraft } from "@/lib/ai/drafts";
import { createCollabServer } from "../../server/collab-server";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
let server: ReturnType<typeof createCollabServer>;
const ids: Record<string, string> = {};

async function mkDoc(spaceId: string, title: string, markdown: string) {
  const json = markdownJson(markdown);
  return (await db.document.create({ data: { spaceId, title, content: JSON.stringify(json), text: extractText(json), createdById: ids.admin } })).id;
}

before(async () => {
  server = createCollabServer({ port: 0, address: "127.0.0.1" });
  await server.listen();
  process.env.COLLAB_HTTP_URL = `http://127.0.0.1:${server.address.port}`;
  f = await setupGateway([
    { key: "alice", perms: ["docs:view", "docs:edit", "ai:use"] },
    { key: "vic", perms: ["docs:view", "ai:use"] },
  ]);
  Object.assign(ids, f.ids);
  ids.personal = await createPersonalSpace(db, ids.alice);
  ids.team = (await db.space.create({ data: { name: "研发空间", visibility: "PUBLIC", createdById: ids.admin, members: { create: [{ userId: ids.alice, role: "member" }] } } })).id;
  ids.target = await mkDoc(ids.team, "接口规范", "规范正文");
  ids.note = await mkDoc(ids.personal, "协同笔记", "# 笔记\n\n第一段。\n\n## 待办\n\n- 旧待办");
  ids.teamDoc = await mkDoc(ids.team, "迭代计划", "## 目标\n\n上线 1.0。");
});

after(async () => {
  await server.destroy();
  await f.close();
});

describe("协同服务 POST /apply-content", () => {
  it("Y.Doc 事务内写入：先存修订前版本，持久化 ydoc / content / text / 双链，并清理旧向量", async () => {
    const before = await db.document.findUniqueOrThrow({ where: { id: ids.note } });
    assert.equal(before.ydoc, null);
    await db.aiDocEmbedding.create({ data: { documentId: ids.note, modelKey: "p:m", dimensions: 2, chunkIndex: 0, contentHash: "h", content: "旧", vector: Buffer.alloc(8) } });
    const r = await callCollab<any>("/apply-content", ids.alice, {
      documentId: ids.note,
      mode: "append",
      markdown: `参见[接口规范](/docs/${ids.target})。`,
      expectedHash: docTextHash(parseContent(before.content)),
    });
    assert.equal(r.ok, true);
    assert.ok(r.versionId);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: r.versionId } });
    assert.equal(extractText(parseContent(v.content)), extractText(parseContent(before.content)), "快照为修订前内容");
    const doc = await db.document.findUniqueOrThrow({ where: { id: ids.note } });
    assert.ok(doc.ydoc && doc.ydoc.length > 0, "Yjs 状态已持久化");
    assert.match(doc.text, /参见接口规范/);
    assert.match(doc.text, /旧待办/);
    assert.equal(doc.updatedById, ids.alice);
    assert.equal(await db.documentLink.count({ where: { sourceDocId: ids.note, targetDocId: ids.target } }), 1, "双链已同步");
    assert.equal(await db.aiDocEmbedding.count({ where: { documentId: ids.note } }), 0, "旧向量已清理");
  });

  it("在线协作者实时看到修订（同一协同文档实例）", async () => {
    const conn = await server.hocuspocus.openDirectConnection(ids.note, { userId: ids.admin, name: "旁观者" });
    try {
      await callCollab("/apply-content", ids.alice, { documentId: ids.note, mode: "replace_section", heading: "待办", markdown: "- 新待办" });
      const live = extractText(TiptapTransformer.fromYdoc(conn.document!, COLLAB_FIELD));
      assert.match(live, /新待办/);
      assert.doesNotMatch(live, /旧待办/);
    } finally {
      await conn.disconnect();
    }
    assert.match((await db.document.findUniqueOrThrow({ where: { id: ids.note } })).text, /新待办/);
  });

  it("只读成员 403；乐观锁指纹不一致 409 且不留下版本快照；不支持的方式 400", async () => {
    await assert.rejects(
      callCollab("/apply-content", ids.vic, { documentId: ids.teamDoc, mode: "append", markdown: "x" }),
      (e: unknown) => e instanceof CollabRequestError && e.status === 403,
    );
    const versions = await db.documentVersion.count({ where: { documentId: ids.teamDoc } });
    await assert.rejects(
      callCollab("/apply-content", ids.alice, { documentId: ids.teamDoc, mode: "append", markdown: "x", expectedHash: "stale" }),
      (e: unknown) => e instanceof CollabRequestError && e.status === 409 && /已被修改/.test(e.message),
    );
    assert.equal(await db.documentVersion.count({ where: { documentId: ids.teamDoc } }), versions);
    await assert.rejects(callCollab("/apply-content", ids.alice, { documentId: ids.teamDoc, mode: "rewrite", markdown: "x" }), (e: unknown) => e instanceof CollabRequestError && e.status === 400);
  });
});

describe("网关经协同服务修订文档", () => {
  it("个人空间 L1：经协同服务写入，回执卡一键撤销经 /restore 无损恢复", async () => {
    const before = await db.document.findUniqueOrThrow({ where: { id: ids.note } });
    const r = await f.call(await f.ctx("alice"), "docs_patch_content", { documentId: ids.note, mode: "prepend", content: "> 置顶提醒" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "executed");
    assert.match((await db.document.findUniqueOrThrow({ where: { id: ids.note } })).text, /置顶提醒/);
    const u = await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(u.status, "UNDONE");
    const restored = await db.document.findUniqueOrThrow({ where: { id: ids.note } });
    assert.equal(extractText(parseContent(restored.content)), extractText(parseContent(before.content)));
  });

  it("团队空间 L2：确认后经协同服务写入（不在数据库事务里调用协同服务）", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_patch_content", { documentId: ids.teamDoc, mode: "replace_all", content: "## 目标\n\n上线 2.0。" });
    assert.equal(r.result.status, "pending_confirmation");
    const out = await confirmDraft(db, r.result.draftId, ids.alice);
    assert.equal(out.status, "CONFIRMED", out.error ?? "");
    const doc = await db.document.findUniqueOrThrow({ where: { id: ids.teamDoc } });
    assert.match(doc.text, /上线 2\.0/);
    assert.ok(doc.ydoc && doc.ydoc.length > 0);
  });
});
