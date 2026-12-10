import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { enqueueWorkerAction } from "@/lib/orca/v3/write-actions";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ dispatchId: string }> }) {
  try {
    const user = await requireOrcaRouteUser("admin", "worker_retry");
    const body = await readOrcaJsonBody(req, { allowEmpty: true });
    return Response.json({ ok: true, ...(await enqueueWorkerAction(db, user, (await ctx.params).dispatchId, "retry", body)) });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}
