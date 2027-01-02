import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { exportList } from "@/lib/lists/export";
import { withList } from "../_guard";

/** 下载 CSV：参数同列表页的筛选，cols 为屏幕上的列。?check=1 只检查，能导出时返回 204 */
export async function GET(req: NextRequest, ctx: RouteContext<"/api/lists/[listId]/export">) {
  return withList(ctx.params, "export", async (user, def) => {
    const params = req.nextUrl.searchParams;
    const file = await exportList(db, user, def, params, { check: params.get("check") === "1" });
    if (!file) return new Response(null, { status: 204 });
    return new Response(file.csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        "Cache-Control": "no-store",
      },
    });
  });
}
