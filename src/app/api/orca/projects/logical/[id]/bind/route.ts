import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { bindLogicalProject } from "@/lib/orca/v3/write-actions";
export const dynamic = "force-dynamic";
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") throw new OrcaPluginError(400, "invalid_payload", "请求体必须是 JSON 对象");
    const result = await bindLogicalProject(db, user, (await ctx.params).id, body);
    return Response.json(result);
  } catch (err) { return orcaErrorResponse(err); }
}
