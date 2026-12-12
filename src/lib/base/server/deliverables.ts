/**
 * 多维表格「交付物」列的多版本服务端底座：提交新版本、撤回、版本列表、行生命周期（回收 / 恢复 / 彻底清除）。
 * 原文件存放在 ATTACHMENT_DIR/base-files/<版本 id>，版本行不可变；撤回用负版本号墓碑释放版本序号，
 * 重新提交时可再次得到同一个中文版本号，且唯一索引 (tableKind, tableRef, rowId, fieldId, version) 不会冲突。
 * 权限规则：表 / 行不可见一律按「不存在」处理（404），可见但不可编辑为 403；不存在与无权返回同一结果，避免探测。
 * 本模块会被 AI 动作链引用（部分测试没有 server-only 桩），因此不能 import "server-only" 或依赖它的模块；
 * 全文提取（依赖 pdfjs / xlsx）只在提交时动态 import。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DbClient } from "@/lib/db";
import type { DeliverableSummary, FieldDefinition, RowDTO, TableKind, TablePayload, TableRef } from "@/lib/base/core/types";
import { checkUpload, FILE_KEY_RE } from "@/lib/docs/upload-formats";
import { fileExtension } from "@/lib/file-preview/kinds";
import { BaseError, resolveRowSource, type BaseContext, type BaseUser, type RowSource } from "./source";

// ───────────── 中文版本号 ─────────────

const CN_DIGITS = "零一二三四五六七八九";

/** 4 位以内的小节转中文（不带 万 / 亿）；前导的 一十 按习惯写作 十 */
function sectionToChinese(sec: number): string {
  const units = ["千", "百", "十", ""];
  const digits = [Math.floor(sec / 1000) % 10, Math.floor(sec / 100) % 10, Math.floor(sec / 10) % 10, sec % 10];
  let out = "";
  let pendingZero = false;
  for (let i = 0; i < 4; i++) {
    const d = digits[i];
    if (!d) {
      if (out) pendingZero = true;
      continue;
    }
    if (pendingZero) {
      out += "零";
      pendingZero = false;
    }
    out += CN_DIGITS[d] + units[i];
  }
  return out.startsWith("一十") ? out.slice(1) : out;
}

/** 正整数转中文数字（支持到亿级）：1→一 10→十 11→十一 101→一百零一 110→一百一十 10001→一万零一 */
export function chineseNumeral(n: number): string {
  if (!Number.isSafeInteger(n) || n <= 0) return String(n);
  const sections: number[] = [];
  let rest = n;
  while (rest > 0) {
    sections.push(rest % 10000);
    rest = Math.floor(rest / 10000);
  }
  const bigUnits = ["", "万", "亿", "万亿"];
  let out = "";
  for (let i = sections.length - 1; i >= 0; i--) {
    const sec = sections[i];
    if (!sec) continue;
    // 高节之后不足千位的非零小节需要补「零」（一万零一 / 一亿零一万）
    if (out && sec < 1000 && !out.endsWith("零")) out += "零";
    out += sectionToChinese(sec) + (bigUnits[i] ?? "");
  }
  return out || String(n);
}

/** 版本号的中文展示：1→第一版、3→第三版；非正整数（含撤回墓碑的负号版本）退化为 第n版 */
export function formatVersionLabel(version: number): string {
  if (!Number.isSafeInteger(version) || version <= 0) return `第${version}版`;
  return `第${chineseNumeral(version)}版`;
}

// ───────────── 文件存储 ─────────────

/** 交付物原文件统一放在 ATTACHMENT_DIR/base-files/<版本 id>（调用时读取环境变量，与 docs/attachments 一致） */
export function baseFilesDir() {
  const dir = process.env.ATTACHMENT_DIR ?? "storage/attachments";
  return path.join(path.isAbsolute(dir) ? dir : path.join(/*turbopackIgnore: true*/ process.cwd(), dir), "base-files");
}

/** 存储键只能是服务端生成的 UUID：杜绝路径穿越 */
export function deliverableFilePath(versionId: string) {
  if (!FILE_KEY_RE.test(versionId)) throw new Error("非法的文件存储键");
  return path.join(baseFilesDir(), versionId);
}

async function writeDeliverableFile(versionId: string, bytes: Uint8Array) {
  const dir = baseFilesDir();
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${versionId}.tmp-${randomUUID()}`);
  await writeFile(tmp, bytes);
  await rename(tmp, deliverableFilePath(versionId));
  return createHash("sha256").update(bytes).digest("hex");
}

async function removeDeliverableFile(versionId: string) {
  if (FILE_KEY_RE.test(versionId)) await unlink(deliverableFilePath(versionId)).catch(() => {});
}

// ───────────── 类型 ─────────────

export type DeliverableCellRef = { tableKind: TableKind; tableRef: string; rowId: string; fieldId: string };

export type DeliverableVersionItem = {
  id: string;
  version: number;
  versionLabel: string;
  isLatest: boolean;
  fileName: string;
  ext: string;
  family: string;
  mediaType: string;
  size: number;
  note: string | null;
  textStatus: string;
  createdById: string;
  createdByName: string;
  createdAt: string;
};

type VersionRow = {
  id: string;
  tableKind: string;
  tableRef: string;
  rowId: string;
  fieldId: string;
  version: number;
  isLatest: boolean;
  fileName: string;
  ext: string;
  family: string;
  mediaType: string;
  size: number;
  sha256: string;
  note: string | null;
  textStatus: string;
  createdById: string;
  createdAt: Date;
  deletedAt: Date | null;
};

const META_SELECT = {
  id: true,
  tableKind: true,
  tableRef: true,
  rowId: true,
  fieldId: true,
  version: true,
  isLatest: true,
  fileName: true,
  ext: true,
  family: true,
  mediaType: true,
  size: true,
  sha256: true,
  note: true,
  textStatus: true,
  createdById: true,
  createdAt: true,
  deletedAt: true,
} as const;

export function toDeliverableSummary(row: VersionRow, totalVersions: number): DeliverableSummary {
  return {
    latestVersionId: row.id,
    version: row.version,
    versionLabel: formatVersionLabel(row.version),
    fileName: row.fileName,
    ext: row.ext,
    family: row.family,
    mediaType: row.mediaType,
    size: row.size,
    note: row.note,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    totalVersions,
  };
}

// ───────────── 单元格访问校验 ─────────────

type CellAccess = {
  source: RowSource;
  table: TablePayload;
  row: RowDTO;
  field: FieldDefinition;
  canEdit: boolean;
};

/**
 * 交付物单元格的访问校验：表 / 行不可见 → 404；edit 还要求行级或表级可写 → 403。
 * checkField 时要求字段确实是（未删除的）交付物列 → 422。
 */
async function requireCellAccess(ctx: BaseContext, cell: DeliverableCellRef, mode: "view" | "edit", checkField = true): Promise<CellAccess> {
  const source = await resolveRowSource(ctx.client, { tableKind: cell.tableKind, tableRef: cell.tableRef });
  if (!source) throw new BaseError(404, "表不存在或没有访问权限");
  const table = await source.loadTable(ctx, cell.tableRef);
  if (!table) throw new BaseError(404, "表不存在或没有访问权限");
  const rows = await source.getRows(ctx, cell.tableRef, [cell.rowId]);
  const row = rows[0];
  if (!row) throw new BaseError(404, "记录不存在或没有访问权限");
  const field = table.table.fields.find((f) => f.id === cell.fieldId && !f.deletedAt);
  if (checkField && (!field || field.type !== "deliverable")) throw new BaseError(422, "字段不是交付物列");
  const canEdit = row.perms?.canEdit ?? table.table.canWrite;
  if (mode === "edit" && !canEdit) throw new BaseError(403, "没有提交交付物的权限");
  return { source, table, row, field: field!, canEdit };
}

function isP2002(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

async function inTransaction<R>(client: DbClient, fn: (tx: DbClient) => Promise<R>): Promise<R> {
  return "$transaction" in client ? client.$transaction((tx) => fn(tx as DbClient)) : fn(client);
}

const cellWhere = (cell: DeliverableCellRef) => ({ tableKind: cell.tableKind, tableRef: cell.tableRef, rowId: cell.rowId, fieldId: cell.fieldId });

// ───────────── 提交新版本 ─────────────

export async function submitDeliverableVersion(args: {
  client: DbClient;
  user: BaseUser;
  tableKind: TableKind;
  tableRef: string;
  rowId: string;
  fieldId: string;
  file: { name: string; bytes: Uint8Array };
  note?: string | null;
}): Promise<{ version: DeliverableVersionItem; summary: DeliverableSummary }> {
  const { client, user } = args;
  const cell: DeliverableCellRef = { tableKind: args.tableKind, tableRef: args.tableRef, rowId: args.rowId, fieldId: args.fieldId };
  const ctx: BaseContext = { client, user };
  const access = await requireCellAccess(ctx, cell, "edit");
  const accept = access.field.deliverable?.accept;
  if (accept?.length && !accept.includes(fileExtension(args.file.name))) throw new BaseError(415, `该交付物列只接受 ${accept.map((e) => `.${e}`).join(" / ")} 格式的文件`);

  const noteText = (args.note ?? "").trim();
  if (noteText.length > 500) throw new BaseError(422, "修改说明最多 500 字");
  const note = noteText || null;

  const check = checkUpload(args.file.name, args.file.bytes);
  if (!check.ok) throw new BaseError(check.status, check.error);
  const { extractFileText } = await import("@/lib/docs/extract-text");
  const text = await extractFileText(args.file.bytes, check.format, { encrypted: check.encrypted });

  const id = randomUUID();
  const sha256 = await writeDeliverableFile(id, args.file.bytes);

  const write = async (tx: DbClient) => {
    const live = await tx.baseDeliverableVersion.findMany({ where: { ...cellWhere(cell), isLatest: true, deletedAt: null }, select: { id: true } });
    if (live.length) {
      await tx.baseDeliverableEmbedding.deleteMany({ where: { versionId: { in: live.map((r) => r.id) } } });
      await tx.baseDeliverableVersion.updateMany({ where: { id: { in: live.map((r) => r.id) } }, data: { isLatest: false } });
    }
    const agg = await tx.baseDeliverableVersion.aggregate({ where: { ...cellWhere(cell), version: { gt: 0 } }, _max: { version: true } });
    const version = (agg._max.version ?? 0) + 1;
    const row = await tx.baseDeliverableVersion.create({
      data: {
        id,
        ...cellWhere(cell),
        version,
        note,
        fileName: check.fileName,
        ext: check.format.ext,
        family: check.format.family,
        mediaType: check.mediaType,
        size: args.file.bytes.byteLength,
        sha256,
        text: text.text,
        textStatus: text.status,
        isLatest: true,
        createdById: user.id,
      },
      select: META_SELECT,
    });
    const total = await tx.baseDeliverableVersion.count({ where: { ...cellWhere(cell), deletedAt: null } });
    return { row, total };
  };

  let result: { row: VersionRow; total: number } | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3 && !result; attempt++) {
    try {
      result = await inTransaction(client, write);
    } catch (e) {
      lastError = e;
      if (!isP2002(e)) break;
    }
  }
  if (!result) {
    await removeDeliverableFile(id);
    throw lastError;
  }

  const { row, total } = result;
  const item: DeliverableVersionItem = {
    id: row.id,
    version: row.version,
    versionLabel: formatVersionLabel(row.version),
    isLatest: true,
    fileName: row.fileName,
    ext: row.ext,
    family: row.family,
    mediaType: row.mediaType,
    size: row.size,
    note: row.note,
    textStatus: row.textStatus,
    createdById: row.createdById,
    createdByName: user.name,
    createdAt: row.createdAt.toISOString(),
  };
  return { version: item, summary: toDeliverableSummary(row, total) };
}

// ───────────── 撤回版本 ─────────────

export async function deleteDeliverableVersion(args: { client: DbClient; user: BaseUser; versionId: string }): Promise<{ summary: DeliverableSummary | null }> {
  const { client, user, versionId } = args;
  const row = FILE_KEY_RE.test(versionId)
    ? await client.baseDeliverableVersion.findFirst({ where: { id: versionId, deletedAt: null }, select: META_SELECT })
    : null;
  if (!row) throw new BaseError(404, "交付物版本不存在或没有访问权限");
  const cell: DeliverableCellRef = { tableKind: row.tableKind as TableKind, tableRef: row.tableRef, rowId: row.rowId, fieldId: row.fieldId };
  await requireCellAccess({ client, user }, cell, "edit");

  const now = new Date();
  const summary = await inTransaction(client, async (tx) => {
    // 负版本号墓碑：释放原版本号，重新提交可再次得到同一中文版本号
    const agg = await tx.baseDeliverableVersion.aggregate({ where: cellWhere(cell), _min: { version: true } });
    const tombstone = Math.min(agg._min.version ?? 0, 0) - 1;
    await tx.baseDeliverableEmbedding.deleteMany({ where: { versionId: row.id } });
    await tx.baseDeliverableVersion.update({ where: { id: row.id }, data: { version: tombstone, isLatest: false, deletedAt: now } });
    if (row.isLatest) {
      const next = await tx.baseDeliverableVersion.findFirst({ where: { ...cellWhere(cell), deletedAt: null }, orderBy: { version: "desc" }, select: { id: true } });
      if (next) await tx.baseDeliverableVersion.update({ where: { id: next.id }, data: { isLatest: true } });
    }
    const latest = await tx.baseDeliverableVersion.findFirst({ where: { ...cellWhere(cell), deletedAt: null, isLatest: true }, select: META_SELECT });
    if (!latest) return null;
    const total = await tx.baseDeliverableVersion.count({ where: { ...cellWhere(cell), deletedAt: null } });
    return toDeliverableSummary(latest, total);
  });
  return { summary };
}

// ───────────── 版本列表 ─────────────

export async function listDeliverableVersions(args: {
  client: DbClient;
  user: BaseUser;
  tableKind: TableKind;
  tableRef: string;
  rowId: string;
  fieldId: string;
}): Promise<{ versions: DeliverableVersionItem[]; canEdit: boolean; nextVersionLabel: string }> {
  const { client, user } = args;
  const cell: DeliverableCellRef = { tableKind: args.tableKind, tableRef: args.tableRef, rowId: args.rowId, fieldId: args.fieldId };
  const access = await requireCellAccess({ client, user }, cell, "view");
  const rows = await client.baseDeliverableVersion.findMany({
    where: { ...cellWhere(cell), deletedAt: null },
    orderBy: { version: "desc" },
    select: META_SELECT,
  });
  const names = new Map((await client.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  return {
    versions: rows.map((r) => ({
      id: r.id,
      version: r.version,
      versionLabel: formatVersionLabel(r.version),
      isLatest: r.isLatest,
      fileName: r.fileName,
      ext: r.ext,
      family: r.family,
      mediaType: r.mediaType,
      size: r.size,
      note: r.note,
      textStatus: r.textStatus,
      createdById: r.createdById,
      createdByName: names.get(r.createdById) ?? "已注销成员",
      createdAt: r.createdAt.toISOString(),
    })),
    canEdit: access.canEdit,
    nextVersionLabel: formatVersionLabel((rows[0]?.version ?? 0) + 1),
  };
}

// ───────────── 可见性校验后的读取 ─────────────

export type VisibleDeliverable = VersionRow & { text?: string };

/** 读取一个 live 版本（可选带正文）：id 非法、已删除 / 撤回、行不可见一律返回 null（零信息泄露） */
export async function getVisibleDeliverable(ctx: BaseContext, versionId: string, opts: { withText?: boolean } = {}): Promise<VisibleDeliverable | null> {
  if (!FILE_KEY_RE.test(versionId)) return null;
  const row = await ctx.client.baseDeliverableVersion.findFirst({ where: { id: versionId, deletedAt: null }, select: { ...META_SELECT, ...(opts.withText ? { text: true } : {}) } });
  if (!row) return null;
  const source = await resolveRowSource(ctx.client, { tableKind: row.tableKind as TableKind, tableRef: row.tableRef });
  if (!source) return null;
  const visible = await source.filterVisibleRowIds(ctx, row.tableRef, [row.rowId]);
  return visible.includes(row.rowId) ? (row as VisibleDeliverable) : null;
}

// ───────────── 行列表的最新版本摘要 ─────────────

/** 批量取若干行全部交付物列的最新版本摘要（调用方已按可见性过滤行，这里不再鉴权） */
export async function loadLatestDeliverableSummaries(
  client: DbClient,
  tableKind: TableKind,
  tableRef: string,
  rowIds: string[],
): Promise<Map<string, Record<string, DeliverableSummary>>> {
  const out = new Map<string, Record<string, DeliverableSummary>>();
  for (let i = 0; i < rowIds.length; i += 500) {
    const chunk = rowIds.slice(i, i + 500);
    const base = { tableKind, tableRef, rowId: { in: chunk }, deletedAt: null };
    const [latest, counts] = await Promise.all([
      client.baseDeliverableVersion.findMany({ where: { ...base, isLatest: true }, select: META_SELECT }),
      client.baseDeliverableVersion.groupBy({ by: ["rowId", "fieldId"], where: base, _count: { _all: true } }),
    ]);
    const totalOf = new Map(counts.map((c) => [`${c.rowId}\n${c.fieldId}`, c._count._all]));
    for (const row of latest) {
      const perRow = out.get(row.rowId) ?? {};
      perRow[row.fieldId] = toDeliverableSummary(row, totalOf.get(`${row.rowId}\n${row.fieldId}`) ?? 1);
      out.set(row.rowId, perRow);
    }
  }
  return out;
}

// ───────────── 行生命周期（行源在回收 / 恢复 / 彻底清除行时调用；鉴权由调用方负责） ─────────────

/** 行入回收站：全部 live 版本标记 deletedAt（保留 isLatest / 版本号），同时清掉向量索引 */
export async function trashRowDeliverables(client: DbClient, table: TableRef, rowIds: string[], at = new Date()): Promise<number> {
  if (!rowIds.length) return 0;
  const rows = await client.baseDeliverableVersion.findMany({ where: { tableKind: table.tableKind, tableRef: table.tableRef, rowId: { in: rowIds }, deletedAt: null }, select: { id: true } });
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  await inTransaction(client, async (tx) => {
    await tx.baseDeliverableEmbedding.deleteMany({ where: { versionId: { in: ids } } });
    await tx.baseDeliverableVersion.updateMany({ where: { id: { in: ids } }, data: { deletedAt: at } });
  });
  return ids.length;
}

/**
 * 行从回收站恢复：以「isLatest 且已删除」的版本为锚点，把与它同一时刻删除的整组版本恢复；
 * 单独撤回的版本（isLatest = false、负版本号）保持删除。
 */
export async function restoreRowDeliverables(client: DbClient, table: TableRef, rowIds: string[]): Promise<number> {
  if (!rowIds.length) return 0;
  const anchors = await client.baseDeliverableVersion.findMany({
    where: { tableKind: table.tableKind, tableRef: table.tableRef, rowId: { in: rowIds }, isLatest: true, deletedAt: { not: null } },
    select: { rowId: true, fieldId: true, deletedAt: true },
  });
  let restored = 0;
  for (const a of anchors) {
    const r = await client.baseDeliverableVersion.updateMany({
      where: { tableKind: table.tableKind, tableRef: table.tableRef, rowId: a.rowId, fieldId: a.fieldId, deletedAt: a.deletedAt!, version: { gt: 0 } },
      data: { deletedAt: null },
    });
    restored += r.count;
  }
  return restored;
}

/** 行彻底清除：硬删除全部版本（含已撤回；向量级联删除），磁盘文件尽力清理 */
export async function purgeRowDeliverables(client: DbClient, table: TableRef, rowIds: string[]): Promise<number> {
  if (!rowIds.length) return 0;
  const rows = await client.baseDeliverableVersion.findMany({ where: { tableKind: table.tableKind, tableRef: table.tableRef, rowId: { in: rowIds } }, select: { id: true } });
  if (!rows.length) return 0;
  await client.baseDeliverableVersion.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  for (const r of rows) await removeDeliverableFile(r.id);
  return rows.length;
}
