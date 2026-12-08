import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { exportSessionToDoc } from "@/lib/orca/service";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { id } = await ctx.params;
    let body: { spaceId?: unknown; title?: unknown };
    try {
      body = (await req.json()) as { spaceId?: unknown; title?: unknown };
    } catch {
      throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
    }
    if (typeof body.spaceId !== "string" || !body.spaceId.trim()) {
      throw new OrcaPluginError(400, "invalid_payload", "请选择目标云文档空间");
    }
    const result = await exportSessionToDoc(db, user, {
      sessionId: id,
      spaceId: body.spaceId.trim(),
      title: typeof body.title === "string" ? body.title : undefined,
    });
    return Response.json({ ok: true, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
