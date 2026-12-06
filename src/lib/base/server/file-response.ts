/**
 * 交付物版本文件的下载 / 预览响应：支持单段 Range（206 / 416）、ETag 304；
 * 文本按纯文本返回，非 PDF 一律加 CSP sandbox。不存在 / 已撤回 / 无权访问返回同一个 404，零字节泄露。
 */
import "server-only";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import type { DbClient } from "@/lib/db";
import { canInlineFile, responseMediaType } from "@/lib/docs/upload-formats";
import { rangeResponseInit } from "@/lib/file-preview/range";
import type { BaseUser } from "./source";
import { deliverableFilePath, getVisibleDeliverable } from "./deliverables";

const json = (body: unknown, status: number) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function deliverableFileResponse(
  client: DbClient,
  user: BaseUser,
  versionId: string,
  req: { range?: string | null; download?: boolean; ifNoneMatch?: string | null },
): Promise<Response> {
  const row = await getVisibleDeliverable({ client, user }, versionId);
  if (!row) return json({ error: "文件不存在或没有访问权限" }, 404);
  const filePath = deliverableFilePath(row.id);
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch {
    return json({ error: "原文件缺失" }, 503);
  }
  const etag = `"${row.sha256}"`;
  const inline = canInlineFile(row.mediaType) && !req.download;
  const type = responseMediaType(row.mediaType);
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.fileName)}`,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "private, no-cache",
    ETag: etag,
  };
  // 浏览器内置 PDF 阅读器在 sandbox 下无法显示；其余类型禁止任何脚本与插件执行
  if (type !== "application/pdf") headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
  if (!req.range && req.ifNoneMatch && req.ifNoneMatch.split(",").some((t) => t.trim() === etag)) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": headers["Cache-Control"] } });
  }
  const init = rangeResponseInit(req.range ?? null, size, headers);
  if (init.status === 416 || size === 0) return new Response(null, { status: init.status, headers: init.headers });
  const start = init.range?.start ?? 0;
  const end = init.range?.end ?? size - 1;
  const body = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream<Uint8Array>;
  return new Response(body, { status: init.status, headers: init.headers });
}
