import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { approvePlanAndDevelop, submitPlanFeedback } from "@/lib/orca/task-loop";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const { taskId } = await ctx.params;
    const user = await requireOrcaRouteUser("member", "plan_decision", { taskId });
    const body = await readOrcaJsonBody(req);
    const action = body.action === "feedback" ? "feedback" : "approve";
    const input = {
      answers: Array.isArray(body.answers) ? body.answers : [],
      extraFeedback: typeof body.extraFeedback === "string" ? body.extraFeedback : null,
    };
    const res =
      action === "feedback"
        ? await submitPlanFeedback(db, user, taskId, input)
        : await approvePlanAndDevelop(db, user, taskId, input);
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
