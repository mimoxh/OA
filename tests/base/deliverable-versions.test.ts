// 交付物多版本：中文版本号、提交 / 撤回 / 版本列表、文件存储与下载响应、行生命周期（回收 / 恢复 / 彻底清除）、权限矩阵
import "./setup-db";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

process.env.ATTACHMENT_DIR = mkdtempSync(path.join(tmpdir(), "oa-base-deliverable-"));

import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import type { FieldDefinition, RowDTO, TablePayload } from "@/lib/base/core/types";
import { ensureBuiltinApp } from "@/lib/base/server/apps";
import {
  deleteDeliverableVersion,
  deliverableFilePath,
  formatVersionLabel,
  listDeliverableVersions,
  loadLatestDeliverableSummaries,
  purgeRowDeliverables,
  restoreRowDeliverables,
  submitDeliverableVersion,
  trashRowDeliverables,
} from "@/lib/base/server/deliverables";
import { deliverableFileResponse } from "@/lib/base/server/file-response";
import { BaseError, registerRowSource, type BaseUser, type RowSource } from "@/lib/base/server/source";
import { makeDocx, makePdf } from "../docs/fixtures";

const TABLE = { tableKind: "base" as const, tableRef: "pms.task" };
const FIELD = "deliv";

const FIELDS: FieldDefinition[] = [
  { id: "t", name: "名称", type: "title" },
  { id: FIELD, name: "交付物", type: "deliverable" },
  { id: "txt", name: "备注", type: "text" },
];

// ── 测试用实体行源：内存 ACL（行 → 可见人 / 可编辑人） ──

const acl = new Map<string, { viewers: Set<string>; editors: Set<string> }>();

function aclRow(id: string, viewers: string[], editors: string[]) {
  acl.set(id, { viewers: new Set([...viewers, ...editors]), editors: new Set(editors) });
}

const taskSource: RowSource = {
  kind: "entity:pms.task",
  loadTable: async (): Promise<TablePayload | null> => ({
    table: {
      ...TABLE,
      name: "工作项",
      icon: null,
      source: "entity",
      entityKey: "pms.task",
      appKey: "pms",
      fields: FIELDS,
      revision: 1,
      rowAcl: {},
      canWrite: true,
      canManage: true,
    },
    views: [],
    members: [],
  }),
  query: async () => ({ rows: [], total: 0, nextCursor: null }),
  getRows: async (ctx, _tableRef, rowIds) => {
    const now = new Date().toISOString();
    return rowIds
      .filter((id) => acl.get(id)?.viewers.has(ctx.user.id))
      .map(
        (id): RowDTO => ({
          id,
          title: id,
          icon: null,
          cover: null,
          sortOrder: 0,
          properties: {},
          createdAt: now,
          updatedAt: now,
          perms: { canEdit: acl.get(id)?.editors.has(ctx.user.id) ?? false, canDelete: false },
        }),
      );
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
const cell = (rowId: string, fieldId = FIELD) => ({ tableKind: TABLE.tableKind, tableRef: TABLE.tableRef, rowId, fieldId });
const submit = (user: BaseUser, rowId: string, file: { name: string; bytes: Uint8Array }, note?: string | null, fieldId = FIELD) =>
  submitDeliverableVersion({ client: db, user, ...cell(rowId, fieldId), file, note });

before(async () => {
  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["docs:view", "docs:edit", "ai:use"]), permVersion: 2 } });
  for (const key of ["alice", "bob", "carol"]) ids[key] = (await db.user.create({ data: { email: `${key}@deliv.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  await ensureBuiltinApp(db, "pms");
  registerRowSource(taskSource);
  // r1：alice 可编辑，bob 只能看，carol 完全不可见；r2：alice 可编辑的另一行
  aclRow("r1", [ids.bob], [ids.alice]);
  aclRow("r2", [], [ids.alice]);
  aclRow("r3", [], [ids.alice]);
});

after(async () => {
  await db.$disconnect();
  rmSync(process.env.ATTACHMENT_DIR!, { recursive: true, force: true });
});

describe("中文版本号 formatVersionLabel", () => {
  it("常规与进位", () => {
    const cases: [number, string][] = [
      [1, "第一版"],
      [2, "第二版"],
      [9, "第九版"],
      [10, "第十版"],
      [11, "第十一版"],
      [19, "第十九版"],
      [20, "第二十版"],
      [21, "第二十一版"],
      [99, "第九十九版"],
      [100, "第一百版"],
      [101, "第一百零一版"],
      [110, "第一百一十版"],
      [115, "第一百一十五版"],
      [1000, "第一千版"],
      [1001, "第一千零一版"],
      [1010, "第一千零一十版"],
      [10000, "第一万版"],
      [10001, "第一万零一版"],
      [100000, "第十万版"],
    ];
    for (const [n, label] of cases) assert.equal(formatVersionLabel(n), label, String(n));
  });

  it("非正整数退化", () => {
    assert.equal(formatVersionLabel(0), "第0版");
    assert.equal(formatVersionLabel(-3), "第-3版");
    assert.equal(formatVersionLabel(1.5), "第1.5版");
  });
});

describe("提交多版本", () => {
  it("v1 PDF → v2 DOCX → v3 MD：版本号、正文提取、磁盘文件、只有最新版 isLatest，不产生任何 Document 行", async () => {
    const v1 = await submit(actor("alice"), "r1", { name: "设计稿.pdf", bytes: makePdf([["DELIVPDFV1 第一版内容"]]) }, "初稿");
    assert.equal(v1.version.versionLabel, "第一版");
    assert.equal(v1.summary.totalVersions, 1);
    const v2 = await submit(actor("alice"), "r1", { name: "设计稿.docx", bytes: makeDocx({ keyword: "DELIVDOCXV2" }) }, "第二版说明");
    assert.equal(v2.version.versionLabel, "第二版");
    const v3 = await submit(actor("alice"), "r1", { name: "设计稿.md", bytes: mdBytes("# 终稿\n\nDELIVMDV3 最终版本") }, null);
    assert.equal(v3.version.versionLabel, "第三版");
    assert.equal(v3.summary.version, 3);
    assert.equal(v3.summary.totalVersions, 3);

    const rows = await db.baseDeliverableVersion.findMany({ where: { rowId: "r1", fieldId: FIELD }, orderBy: { version: "asc" } });
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.isLatest), [false, false, true]);
    assert.match(rows[0].text, /DELIVPDFV1/);
    assert.match(rows[1].text, /DELIVDOCXV2/);
    assert.match(rows[2].text, /DELIVMDV3/);
    for (const r of rows) {
      assert.ok(["ok", "truncated"].includes(r.textStatus), `${r.fileName}: ${r.textStatus}`);
      assert.ok(existsSync(deliverableFilePath(r.id)), `文件落盘 ${r.id}`);
    }
    // 另一列 / 另一行的 TXT 互不影响
    const other = await submit(actor("alice"), "r2", { name: "说明.txt", bytes: mdBytes("DELIVTXT 另一行") });
    assert.equal(other.version.versionLabel, "第一版");
    assert.equal(await db.document.count(), 0);
    assert.equal(await db.documentVersion.count(), 0);
  });

  it("loadLatestDeliverableSummaries 与 listDeliverableVersions", async () => {
    const map = await loadLatestDeliverableSummaries(db, "base", "pms.task", ["r1", "r2", "nope"]);
    assert.equal(map.get("r1")?.[FIELD]?.versionLabel, "第三版");
    assert.equal(map.get("r1")?.[FIELD]?.totalVersions, 3);
    assert.equal(map.get("r2")?.[FIELD]?.versionLabel, "第一版");
    assert.ok(!map.has("nope"));

    const list = await listDeliverableVersions({ client: db, user: actor("alice"), ...cell("r1") });
    assert.deepEqual(list.versions.map((v) => v.version), [3, 2, 1]);
    assert.equal(list.versions[0].createdByName, "alice");
    assert.equal(list.versions[1].note, "第二版说明");
    assert.equal(list.canEdit, true);
    assert.equal(list.nextVersionLabel, "第四版");
    // bob 可以看但不能编辑
    const bobList = await listDeliverableVersions({ client: db, user: actor("bob"), ...cell("r1") });
    assert.equal(bobList.canEdit, false);
    assert.equal(bobList.versions.length, 3);
  });
});

describe("撤回与重新提交", () => {
  it("撤回最新版后前一版重新成为最新；重新提交得到同一个版本号", async () => {
    const before = await db.baseDeliverableVersion.findFirstOrThrow({ where: { rowId: "r1", isLatest: true } });
    const r = await deleteDeliverableVersion({ client: db, user: actor("alice"), versionId: before.id });
    assert.equal(r.summary?.versionLabel, "第二版");
    assert.equal(r.summary?.totalVersions, 2);
    // 撤回的行变成负版本号墓碑
    const tomb = await db.baseDeliverableVersion.findUniqueOrThrow({ where: { id: before.id } });
    assert.ok(tomb.version < 0, `墓碑版本号 ${tomb.version}`);
    assert.ok(tomb.deletedAt);
    assert.equal(tomb.isLatest, false);

    const again = await submit(actor("alice"), "r1", { name: "设计稿-v3.md", bytes: mdBytes("DELIVMDV3B 重做第三版") });
    assert.equal(again.version.versionLabel, "第三版");
    assert.equal(again.summary.totalVersions, 3);
  });

  it("撤回中间版本不影响最新版；全部撤回后 summary 为 null", async () => {
    const rows = await db.baseDeliverableVersion.findMany({ where: { rowId: "r1", deletedAt: null }, orderBy: { version: "asc" } });
    const [v1, v2, v3] = rows;
    const mid = await deleteDeliverableVersion({ client: db, user: actor("alice"), versionId: v2.id });
    assert.equal(mid.summary?.versionLabel, "第三版", "撤回中间版本：最新版不变，返回当前最新摘要");
    const latest = await db.baseDeliverableVersion.findFirstOrThrow({ where: { rowId: "r1", isLatest: true, deletedAt: null } });
    assert.equal(latest.id, v3.id);
    const d1 = await deleteDeliverableVersion({ client: db, user: actor("alice"), versionId: v3.id });
    assert.equal(d1.summary?.versionLabel, "第一版");
    const d0 = await deleteDeliverableVersion({ client: db, user: actor("alice"), versionId: v1.id });
    assert.equal(d0.summary, null);
  });
});

describe("提交校验", () => {
  const expectReject = async (p: Promise<unknown>, status: number) => {
    const err = await p.then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof BaseError, `应为 BaseError: ${err}`);
    assert.equal((err as BaseError).status, status, (err as Error).message);
  };

  it("权限与字段矩阵", async () => {
    const file = { name: "x.md", bytes: mdBytes("x") };
    const countBefore = await db.baseDeliverableVersion.count();
    await expectReject(submit(actor("bob"), "r1", file), 403); // 可见但不可编辑
    await expectReject(submit(actor("carol"), "r1", file), 404); // 行不可见
    await expectReject(submit(actor("alice"), "nope", file), 404); // 行不存在
    await expectReject(submit(actor("alice"), "r1", file, null, "txt"), 422); // 非交付物列
    await expectReject(submit(actor("alice"), "r1", file, null, "ghost"), 422); // 字段不存在
    await expectReject(submitDeliverableVersion({ client: db, user: actor("alice"), tableKind: "base", tableRef: "app_demo.nope", rowId: "r1", fieldId: FIELD, file }), 404); // 未登记的表
    assert.equal(await db.baseDeliverableVersion.count(), countBefore, "被拒绝的提交不落库");
  });

  it("格式与内容校验：坏扩展名 / 魔数不符 415、空文件 400、加密或损坏也能保留原文件", async () => {
    const countBefore = await db.baseDeliverableVersion.count();
    await expectReject(submit(actor("alice"), "r2", { name: "x.exe", bytes: mdBytes("MZ") }), 415);
    await expectReject(submit(actor("alice"), "r2", { name: "fake.pdf", bytes: mdBytes("not a pdf") }), 415);
    await expectReject(submit(actor("alice"), "r2", { name: "empty.md", bytes: new Uint8Array() }), 400);
    assert.equal(await db.baseDeliverableVersion.count(), countBefore, "被拒绝的提交不落库");

    // PDF 魔数但内容损坏：上传成功，textStatus 标记失败 / 空
    const bad = await submit(actor("alice"), "r2", { name: "broken.pdf", bytes: new TextEncoder().encode("%PDF-1.4\n%%%%corrupted garbage\n%%EOF") });
    const row = await db.baseDeliverableVersion.findUniqueOrThrow({ where: { id: bad.version.id } });
    assert.ok(["failed", "empty"].includes(row.textStatus), row.textStatus);
    assert.ok(existsSync(deliverableFilePath(bad.version.id)), "损坏文件仍保留原文件");
  });

  it("accept 限制：字段声明 accept 时其他扩展名 415", async () => {
    FIELDS.find((f) => f.id === FIELD)!.deliverable = { accept: ["pdf"] };
    try {
      await expectReject(submit(actor("alice"), "r2", { name: "x.md", bytes: mdBytes("x") }), 415);
      const ok = await submit(actor("alice"), "r2", { name: "ok.pdf", bytes: makePdf([["ACCEPTPDF"]]) });
      assert.equal(ok.version.ext, "pdf");
    } finally {
      delete FIELDS.find((f) => f.id === FIELD)!.deliverable;
    }
  });
});

describe("文件下载响应", () => {
  let pdfId: string;
  let mdId: string;
  before(async () => {
    pdfId = (await submit(actor("alice"), "r2", { name: "报告.pdf", bytes: makePdf([["DOWNLOADTEST"]]) })).version.id;
    mdId = (await submit(actor("alice"), "r2", { name: "笔记.md", bytes: mdBytes("MDDOWNLOAD 内容") })).version.id;
  });

  it("200 全量 + 响应头", async () => {
    const res = await deliverableFileResponse(db, actor("alice"), pdfId, {});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("Content-Type"), "application/pdf");
    assert.match(res.headers.get("Content-Disposition") ?? "", /filename\*=UTF-8''/);
    assert.match(res.headers.get("ETag") ?? "", /^"[0-9a-f]{64}"$/);
    assert.equal(res.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
    const buf = new Uint8Array(await res.arrayBuffer());
    assert.equal(String.fromCharCode(...buf.subarray(0, 5)), "%PDF-");
  });

  it("Range 206 / 416 / ETag 304 / download=1 / 文本按纯文本", async () => {
    const part = await deliverableFileResponse(db, actor("alice"), pdfId, { range: "bytes=0-3" });
    assert.equal(part.status, 206);
    assert.match(part.headers.get("Content-Range") ?? "", /^bytes 0-3\/\d+$/);
    assert.equal((await part.arrayBuffer()).byteLength, 4);

    const oor = await deliverableFileResponse(db, actor("alice"), pdfId, { range: "bytes=99999999-" });
    assert.equal(oor.status, 416);

    const full = await deliverableFileResponse(db, actor("alice"), pdfId, {});
    const etag = full.headers.get("ETag")!;
    const notmod = await deliverableFileResponse(db, actor("alice"), pdfId, { ifNoneMatch: etag });
    assert.equal(notmod.status, 304);

    const dl = await deliverableFileResponse(db, actor("alice"), pdfId, { download: true });
    assert.match(dl.headers.get("Content-Disposition") ?? "", /^attachment/);

    const md = await deliverableFileResponse(db, actor("alice"), mdId, {});
    assert.match(md.headers.get("Content-Type") ?? "", /^text\/plain/);
  });

  it("无权用户 / 撤回版本 / 非法 id 一律 404 JSON", async () => {
    const denied = await deliverableFileResponse(db, actor("carol"), pdfId, {});
    assert.equal(denied.status, 404);
    assert.deepEqual(await denied.json(), { error: "文件不存在或没有访问权限" });
    assert.equal(denied.headers.get("Cache-Control"), "no-store");

    const r = await deleteDeliverableVersion({ client: db, user: actor("alice"), versionId: mdId });
    assert.ok(r.summary !== null);
    const withdrawn = await deliverableFileResponse(db, actor("alice"), mdId, {});
    assert.equal(withdrawn.status, 404);

    for (const bad of ["../x", "../../etc/passwd", "not-a-uuid", ""]) {
      const res = await deliverableFileResponse(db, actor("alice"), bad, {});
      assert.equal(res.status, 404, bad);
      assert.equal((await res.json() as { error: string }).error, "文件不存在或没有访问权限");
    }
    // 文件本身从未泄露字节
    assert.equal((await deliverableFileResponse(db, actor("carol"), pdfId, {})).status, 404);
  });
});

describe("行生命周期", () => {
  it("回收 → 摘要与文件 404；恢复 → 回来（单独撤回的版本保持删除）；彻底清除 → DB 与磁盘都没了", async () => {
    const a = await submit(actor("alice"), "r3", { name: "a.md", bytes: mdBytes("LIFECYCLE A") });
    const b = await submit(actor("alice"), "r3", { name: "b.md", bytes: mdBytes("LIFECYCLE B") });
    // 单独撤回 v1（它已经是历史版本）：恢复后它应该保持删除
    await deleteDeliverableVersion({ client: db, user: actor("alice"), versionId: a.version.id });

    const trashed = await trashRowDeliverables(db, TABLE, ["r3"]);
    assert.equal(trashed, 1, "只有 live 的 v2 被回收标记");
    assert.equal((await loadLatestDeliverableSummaries(db, "base", "pms.task", ["r3"])).size, 0);
    assert.equal((await deliverableFileResponse(db, actor("alice"), b.version.id, {})).status, 404);
    // 文件仍在磁盘（软删除不清理）
    assert.ok(existsSync(deliverableFilePath(b.version.id)));

    const restored = await restoreRowDeliverables(db, TABLE, ["r3"]);
    assert.equal(restored, 1);
    const back = await loadLatestDeliverableSummaries(db, "base", "pms.task", ["r3"]);
    assert.equal(back.get("r3")?.[FIELD]?.versionLabel, "第二版");
    assert.equal((await deliverableFileResponse(db, actor("alice"), b.version.id, {})).status, 200);
    // 单独撤回的 v1 保持删除
    const va = await db.baseDeliverableVersion.findUniqueOrThrow({ where: { id: a.version.id } });
    assert.ok(va.deletedAt);

    const purged = await purgeRowDeliverables(db, TABLE, ["r3"]);
    assert.equal(purged, 2, "live + 已撤回的全部硬删除");
    assert.equal(await db.baseDeliverableVersion.count({ where: { rowId: "r3" } }), 0);
    assert.ok(!existsSync(deliverableFilePath(a.version.id)));
    assert.ok(!existsSync(deliverableFilePath(b.version.id)));
  });
});
