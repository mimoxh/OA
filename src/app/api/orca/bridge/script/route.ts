import fs from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { assertOrcaPluginEnabled, orcaErrorResponse } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

const SCRIPT_FILE = path.join(/*turbopackIgnore: true*/ process.cwd(), "scripts", "orca", "oa-orca-bridge.mjs");

export async function GET() {
  try {
    await assertOrcaPluginEnabled(db);
    let content: string;
    try {
      content = await fs.readFile(/*turbopackIgnore: true*/ SCRIPT_FILE, "utf8");
    } catch {
      return Response.json({ error: "服务器上缺少同步桥接脚本 scripts/orca/oa-orca-bridge.mjs" }, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    return new Response(content, {
      status: 200,
      headers: {
        "Content-Type": "text/javascript; charset=utf-8",
        "Content-Disposition": 'inline; filename="oa-orca-bridge.mjs"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
