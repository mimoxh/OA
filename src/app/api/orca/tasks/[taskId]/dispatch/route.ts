import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { withPmsDenialAudit } from "@/lib/pms/service";
import { dispatchTaskToOrca } from "@/lib/orca/task-loop";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const { taskId } = await ctx.params;
    const user = await requireOrcaRouteUser("dispatch", `dispatch_task:${taskId}`, { taskId });
    const body = await readOrcaJsonBody(req, { allowEmpty: true });
    const res = await withPmsDenialAudit(user, () => dispatchTaskToOrca(db, user, { ...body, taskId }));
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
