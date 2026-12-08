import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { cancelOrcaRun, requestChangesOnPr, requestMergePr, retryOrcaRun } from "@/lib/orca/task-loop";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { taskId } = await ctx.params;
    let body: Record<string, unknown> = {};
    try {
      const parsed = await req.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
    }
    const action = typeof body.action === "string" ? body.action : "";
    if (action === "merge") {
      const res = await requestMergePr(db, user, taskId, {
        strategy: body.strategy as "squash" | "merge" | "rebase" | undefined,
      });
      return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
    }
    if (action === "changes") {
      const res = await requestChangesOnPr(db, user, taskId, {
        feedback: typeof body.feedback === "string" ? body.feedback : "",
      });
      return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
    }
    if (action === "cancel") {
      const res = await cancelOrcaRun(db, user, taskId);
      return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
    }
    if (action === "retry") {
      const res = await retryOrcaRun(db, user, taskId);
      return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
    }
    throw new OrcaPluginError(400, "invalid_action", "不支持的操作类型（仅支持 merge / changes / cancel / retry）");
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
