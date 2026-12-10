import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { exportSessionToDoc, getSessionDetail } from "@/lib/orca/service";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const user = await requireOrcaRouteUser("view", `export_session_doc:${id}`);
    await getSessionDetail(db, user, id, { limit: 1, offset: 0 });
    const body = await readOrcaJsonBody(req);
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
