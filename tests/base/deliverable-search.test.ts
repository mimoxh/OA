// 交付物检索：关键词（最新版 / 历史版本命中）、文件名与说明匹配、行链接、混合语义检索 + Rerank、
// 降级兜底、向量索引只覆盖最新版，以及「行 ACL 之外的用户零泄露」安全铁律（搜索 / AI / 文件 / 列表 / 写操作）
import "./setup-db";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

process.env.ATTACHMENT_DIR = mkdtempSync(path.join(tmpdir(), "oa-base-deliverable-"));

import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import type { FieldDefinition, RowDTO, TablePayload } from "@/lib/base/core/types";
import { ensureBuiltinApp } from "@/lib/base/server/apps";
import { deleteDeliverableVersion, listDeliverableVersions, submitDeliverableVersion } from "@/lib/base/server/deliverables";
import { readDeliverableText, searchDeliverables } from "@/lib/base/server/deliverable-search";
import { deliverableFileResponse } from "@/lib/base/server/file-response";
import { BaseError, registerRowSource, type BaseUser, type RowSource } from "@/lib/base/server/source";
import { createProvider, createProviderSchema } from "@/lib/ai/admin";
import { syncProviderCapabilityModels } from "@/lib/ai/model-registry";
import { loadAiViewer } from "@/lib/ai/visibility";
import { executeToolCall, loadToolContext } from "@/lib/ai/tools";
import { makePdf } from "../docs/fixtures";
import { startMockModelServer, type MockServer } from "../ai/mock-model-server";

const TABLE = { tableKind: "base" as const, tableRef: "pms.task" };
const FIELD = "deliv";

const FIELDS: FieldDefinition[] = [
  { id: "t", name: "名称", type: "title" },
  { id: FIELD, name: "交付物", type: "deliverable" },
];

const acl = new Map<string, { viewers: Set<string>; editors: Set<string> }>();
function aclRow(id: string, viewers: string[], editors: string[]) {
  acl.set(id, { viewers: new Set([...viewers, ...editors]), editors: new Set(editors) });
}

const taskSource: RowSource = {
  kind: "entity:pms.task",
  loadTable: async (): Promise<TablePayload | null> => ({
    table: { ...TABLE, name: "工作项", icon: null, source: "entity", entityKey: "pms.task", appKey: "pms", fields: FIELDS, revision: 1, rowAcl: {}, canWrite: true, canManage: true },
    views: [],
    members: [],
  }),
  query: async () => ({ rows: [], total: 0, nextCursor: null }),
  getRows: async (ctx, _tableRef, rowIds) => {
    const now = new Date().toISOString();
    return rowIds
      .filter((id) => acl.get(id)?.viewers.has(ctx.user.id))
      .map((id): RowDTO => ({ id, title: id, icon: null, cover: null, sortOrder: 0, properties: {}, createdAt: now, updatedAt: now, perms: { canEdit: acl.get(id)?.editors.has(ctx.user.id) ?? false, canDelete: false } }));
  },
  filterVisibleRowIds: async (ctx, _tableRef, rowIds) => [...new Set(rowIds)].filter((id) => acl.get(id)?.viewers.has(ctx.user.id)),
  create: async () => {
    throw new BaseError(403, "只读");
  },
  update: async () => {
    throw new BaseError(403, "只读");
  },
  remove: async () => [],
  rowHref: (_tableRef, row) => `/pms/tasks/${row.id}`,
};

const ids: Record<string, string> = {};
const actor = (key: string): BaseUser => ({ id: ids[key], name: key, departmentId: null, dataScopes: DEFAULT_DATA_SCOPES, permissions: ["docs:view", "docs:edit", "ai:use"] });
const mdBytes = (text: string) => new TextEncoder().encode(text);
const submit = (user: BaseUser, rowId: string, file: { name: string; bytes: Uint8Array }, note?: string | null) =>
  submitDeliverableVersion({ client: db, user, tableKind: TABLE.tableKind, tableRef: TABLE.tableRef, rowId, fieldId: FIELD, file, note });

let mock: MockServer;

before(async () => {
  mock = await startMockModelServer();
  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["docs:view", "docs:edit", "ai:use"]), permVersion: 2 } });
  const adminRole = await db.role.create({ data: { key: "admin", name: "管理员", permissions: JSON.stringify(["admin", "settings:ai", "ai:use"]), permVersion: 2, system: true } });
  for (const key of ["alice", "bob", "carol"]) ids[key] = (await db.user.create({ data: { email: `${key}@dsearch.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  ids.admin = (await db.user.create({ data: { email: "admin@dsearch.test", name: "admin", passwordHash: "x", roleId: adminRole.id } })).id;
  await ensureBuiltinApp(db, "pms");
  registerRowSource(taskSource);
  aclRow("r1", [ids.bob], [ids.alice]); // alice 可编辑，bob 可看，carol 不可见
  aclRow("r2", [], [ids.alice]);

  // r1：v1/v2/v3 都含 SHAREDKEY；v1 独有 OLDONLYKEY（v3 已删掉）
  await submit(actor("alice"), "r1", { name: "方案.pdf", bytes: makePdf([["SHAREDKEY 初版", "OLDONLYKEY 只在第一版"]]) }, "初稿");
  await submit(actor("alice"), "r1", { name: "方案.md", bytes: mdBytes("SHAREDKEY 第二版 OLDONLYKEY 仍在") }, "二稿");
  await submit(actor("alice"), "r1", { name: "方案终稿.md", bytes: mdBytes("SHAREDKEY 第三版，删掉了旧词") }, "终稿");
  // r2：关键词在文件名与修改说明里
  await submit(actor("alice"), "r2", { name: "NAMEKEY 报告.md", bytes: mdBytes("正文没有关键词") }, "NOTEKEY 说明");
});

after(async () => {
  await db.$disconnect();
  await mock.close();
  rmSync(process.env.ATTACHMENT_DIR!, { recursive: true, force: true });
});

describe("关键词检索", () => {
  it("各版本都含查询词时只命中最新版", async () => {
    const r = await searchDeliverables(db, actor("alice"), "SHAREDKEY");
    const hits = r.hits.filter((h) => h.rowId === "r1");
    assert.equal(hits.length, 1);
    assert.equal(hits[0].version, 3);
    assert.equal(hits[0].title, "方案终稿.md · 第三版");
    assert.equal(hits[0].isHistoricalMatch, false);
    assert.equal(hits[0].subtitle, "第三版");
    assert.match(hits[0].snippet, /SHAREDKEY/);
  });

  it("查询词只存在于历史版本时命中最新匹配的历史版本", async () => {
    const r = await searchDeliverables(db, actor("alice"), "OLDONLYKEY");
    const hits = r.hits.filter((h) => h.rowId === "r1");
    assert.equal(hits.length, 1);
    assert.equal(hits[0].version, 2, "v2 也含这个词，取最新的历史命中");
    assert.equal(hits[0].isHistoricalMatch, true);
    assert.equal(hits[0].subtitle, "第二版（历史版本）");
  });

  it("文件名与修改说明也能命中；href 带 deliverable 参数", async () => {
    const byName = await searchDeliverables(db, actor("alice"), "NAMEKEY");
    assert.ok(byName.hits.some((h) => h.rowId === "r2"));
    const byNote = await searchDeliverables(db, actor("alice"), "NOTEKEY");
    const hit = byNote.hits.find((h) => h.rowId === "r2")!;
    assert.ok(hit, JSON.stringify(byNote.hits));
    assert.equal(hit.href, `/pms/tasks/r2?deliverable=${hit.versionId}`);
  });

  it("空查询返回空结果", async () => {
    assert.deepEqual((await searchDeliverables(db, actor("alice"), "  ")).hits, []);
  });

  it("未配置嵌入模型时降级为关键词检索并给出原因", async () => {
    const r = await searchDeliverables(db, actor("alice"), "SHAREDKEY");
    assert.equal(r.mode, "keyword");
    assert.ok(r.fallbackReason, "未配置模型时给出降级原因");
    assert.ok(r.hits.length > 0);
  });
});

describe("混合语义检索", () => {
  before(async () => {
    const admin = (await loadAiViewer(db, ids.admin))!;
    const provider = await createProvider(
      db,
      admin,
      createProviderSchema.parse({ name: "测试嵌入", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `${mock.url}/v1`, apiKey: "placeholder-key-deliv-1234", allowPrivateNetwork: true, models: ["Qwen/Qwen3-8B"] }),
    );
    await syncProviderCapabilityModels(db, admin, provider.id, [
      { model: "BAAI/bge-m3", capability: "EMBEDDING" },
      { model: "BAAI/bge-reranker-v2-m3", capability: "RERANK" },
    ]);
    // 语义专用语料：正文富含 VOCAB 词但不共享关键词
    await submit(actor("alice"), "r2", { name: "客户合同.md", bytes: mdBytes("客户 合同 项目 周报 会议纪要，都是工作的内容") });
  });

  it("hybrid 模式 + 语义 / 双重命中 + Rerank 精排，向量索引只覆盖最新版", async () => {
    const r = await searchDeliverables(db, actor("alice"), "客户 合同 项目");
    assert.equal(r.mode, "hybrid");
    assert.equal(r.reranked, true);
    assert.ok(r.rerankModel);
    const hit = r.hits.find((h) => h.fileName === "客户合同.md");
    assert.ok(hit, JSON.stringify(r.hits.map((h) => h.fileName)));
    assert.ok(["semantic", "both"].includes(hit.matchedBy), hit.matchedBy);
    assert.ok(hit.similarity !== null || hit.rerankScore !== null);
    const ids2 = new Set((await db.baseDeliverableEmbedding.findMany({ select: { versionId: true } })).map((x) => x.versionId));
    const versions = await db.baseDeliverableVersion.findMany({ where: { id: { in: [...ids2] } }, select: { isLatest: true } });
    assert.ok(versions.length > 0 && versions.every((v) => v.isLatest), "只有最新版本建立向量索引");
  });

  it("提交新版本后旧版本的向量被清掉", async () => {
    const latest = await db.baseDeliverableVersion.findFirstOrThrow({ where: { rowId: "r2", isLatest: true, deletedAt: null } });
    await searchDeliverables(db, actor("alice"), "客户 合同 项目");
    assert.ok((await db.baseDeliverableEmbedding.count({ where: { versionId: latest.id } })) > 0, "当前最新版有索引");
    const v2 = await submit(actor("alice"), "r2", { name: "客户合同v2.md", bytes: mdBytes("客户 合同 第二版") });
    assert.equal(await db.baseDeliverableEmbedding.count({ where: { versionId: latest.id } }), 0, "旧版本索引随提交清除");
    assert.ok(v2.version.isLatest);
  });

  it("模型报错时降级为关键词检索", async () => {
    mock.failNext("/v1/embeddings", 500);
    const r = await searchDeliverables(db, actor("alice"), "SHAREDKEY");
    assert.equal(r.mode, "keyword");
    assert.ok(r.fallbackReason);
    assert.ok(r.hits.length > 0);
  });
});

describe("AI 工具", () => {
  const call = async (userKey: string, name: string, args: Record<string, unknown>) => {
    const ctx = (await loadToolContext(db, ids[userKey]))!;
    return executeToolCall({ id: "call_t", type: "function", function: { name, arguments: JSON.stringify(args) } }, ["docs_search", "docs_read_deliverable"], ctx, 30_000);
  };

  it("docs_search 返回 kind = deliverable 的条目（版本号 + href）", async () => {
    const out = await call("alice", "docs_search", { query: "SHAREDKEY" });
    assert.ok(out.ok, JSON.stringify(out.result));
    const items = (out.result as { items: Record<string, unknown>[] }).items;
    const hit = items.find((i) => i.kind === "deliverable");
    assert.ok(hit, JSON.stringify(items));
    assert.equal(hit.versionLabel, "第三版");
    assert.match(String(hit.href), /^\/pms\/tasks\/r1\?deliverable=/);
    assert.equal(hit.hint, "用 docs_read_deliverable 读取全文");
  });

  it("docs_read_deliverable 分段返回正文与版本信息", async () => {
    const found = await call("alice", "docs_search", { query: "SHAREDKEY" });
    const hit = (found.result as { items: Record<string, unknown>[] }).items.find((i) => i.kind === "deliverable")!;
    const out = await call("alice", "docs_read_deliverable", { versionId: hit.versionId });
    assert.ok(out.ok, JSON.stringify(out.result));
    const page = out.result as { text: string; versionLabel: string; totalChars: number; nextOffset: number | null; offset: number };
    assert.match(page.text, /SHAREDKEY/);
    assert.equal(page.versionLabel, "第三版");
    assert.equal(page.offset, 0);
    // 分页：maxChars 截断后 nextOffset 续读
    const paged = await call("alice", "docs_read_deliverable", { versionId: hit.versionId, maxChars: 200 });
    const p1 = paged.result as { text: string; truncated: boolean; nextOffset: number | null; totalChars: number };
    if (p1.totalChars > 200) {
      assert.equal(p1.truncated, true);
      assert.equal(p1.nextOffset, 200);
      const p2 = await call("alice", "docs_read_deliverable", { versionId: hit.versionId, offset: p1.nextOffset });
      assert.equal((p2.result as { offset: number }).offset, 200);
    }
  });
});

describe("安全铁律：行 ACL 之外的用户零泄露", () => {
  it("searchDeliverables 关键词与混合检索都零命中", async () => {
    for (const q of ["SHAREDKEY", "NAMEKEY", "NOTEKEY", "OLDONLYKEY"]) {
      assert.deepEqual((await searchDeliverables(db, actor("carol"), q)).hits, [], q);
    }
    const hybrid = await searchDeliverables(db, actor("carol"), "客户 合同 项目");
    assert.ok(!hybrid.hits.some((h) => h.rowId === "r1" || h.rowId === "r2"), "carol 没有语义命中");
    // carol 的检索从不把文件内容发给模型
    mock.requests.length = 0;
    await searchDeliverables(db, actor("carol"), "客户 合同 项目");
    const sent = JSON.stringify(mock.requests.map((x) => x.json));
    assert.ok(!sent.includes("SHAREDKEY") && !sent.includes("NAMEKEY"), "不可见内容从未发给模型");
  });

  it("docs_search 没有交付物条目且序列化结果不含文件名与关键词", async () => {
    const ctx = (await loadToolContext(db, ids.carol))!;
    const out = await executeToolCall({ id: "c1", type: "function", function: { name: "docs_search", arguments: JSON.stringify({ query: "SHAREDKEY" }) } }, ["docs_search"], ctx, 30_000);
    const serialized = JSON.stringify(out.result);
    assert.ok(!serialized.includes("方案终稿"), serialized);
    assert.ok(!serialized.includes("SHAREDKEY"), serialized);
    assert.ok(!serialized.includes("deliverable"), serialized);
  });

  it("docs_read_deliverable / 文件 / 列表 / 写操作全部拒绝", async () => {
    const latest = await db.baseDeliverableVersion.findFirstOrThrow({ where: { rowId: "r1", isLatest: true, deletedAt: null } });
    const ctx = (await loadToolContext(db, ids.carol))!;
    const denied = await executeToolCall(
      { id: "c2", type: "function", function: { name: "docs_read_deliverable", arguments: JSON.stringify({ versionId: latest.id }) } },
      ["docs_read_deliverable"],
      ctx,
      30_000,
    );
    assert.equal(denied.ok, false);
    assert.match(JSON.stringify(denied.result), /交付物不存在或当前用户无权查看/);
    assert.ok(!JSON.stringify(denied.result).includes("SHAREDKEY"));

    assert.equal((await deliverableFileResponse(db, actor("carol"), latest.id, {})).status, 404);
    await assert.rejects(listDeliverableVersions({ client: db, user: actor("carol"), tableKind: "base", tableRef: "pms.task", rowId: "r1", fieldId: FIELD }), (e) => e instanceof BaseError && e.status === 404);
    await assert.rejects(
      submit(actor("carol"), "r1", { name: "x.md", bytes: mdBytes("x") }),
      (e) => e instanceof BaseError && e.status === 404,
    );
    await assert.rejects(deleteDeliverableVersion({ client: db, user: actor("carol"), versionId: latest.id }), (e) => e instanceof BaseError && [403, 404].includes(e.status));
    assert.equal(await readDeliverableText({ client: db, user: actor("carol") }, latest.id), null);
  });
});
