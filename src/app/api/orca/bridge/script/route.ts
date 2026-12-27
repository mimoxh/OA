import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { assertOrcaPluginEnabled, orcaErrorResponse } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

const SCRIPT_FILE = path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "orca", "oa-orca-bridge.mjs");
const VERSION_RE = /\bBRIDGE_VERSION\s*=\s*["']([^"'\r\n]+)["']/;

/** If-None-Match 用弱比较：反向代理压缩响应后会把 ETag 改成 W/ 开头。可以是逗号分隔的多个标签，* 匹配任何版本 */
function etagMatches(ifNoneMatch: string | null | undefined, etag: string): boolean {
  return (ifNoneMatch ?? "").split(",").some((item) => {
    const tag = item.trim();
    return tag === "*" || tag.replace(/^W\//, "") === etag;
  });
}

export async function GET(req?: NextRequest) {
  try {
    await assertOrcaPluginEnabled(db);
    let content: string;
    try {
      content = await fs.readFile(/*turbopackIgnore: true*/ SCRIPT_FILE, "utf8");
    } catch {
      return Response.json({ error: "服务器上缺少同步桥接脚本 scripts/orca/oa-orca-bridge.mjs" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
    const etag = `"sha256-${sha256}"`;
    const version = VERSION_RE.exec(content)?.[1];
    // 版本与校验和让使用方不下载正文就能判断脚本要不要更新
    const headers = {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ETag: etag,
      "X-Content-SHA256": sha256,
      ...(version ? { "X-Bridge-Version": version } : {}),
    };
    if (etagMatches(req?.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
    return new Response(content, {
      status: 200,
      headers: { "Content-Type": "text/javascript; charset=utf-8", "Content-Disposition": 'inline; filename="oa-orca-bridge.mjs"', ...headers },
    });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}

/** 与 GET 同一判定、同一组响应头，没有正文 */
export async function HEAD(req?: NextRequest) {
  const res = await GET(req);
  return new Response(null, { status: res.status, headers: res.headers });
}
