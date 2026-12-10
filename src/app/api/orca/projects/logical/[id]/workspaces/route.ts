import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { enqueueLaunchWorkspace } from "@/lib/orca/v3/write-actions";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireOrcaRouteUser("admin", "worktree_launch_agent");
    const body = await readOrcaJsonBody(req);
    return Response.json({ ok: true, ...(await enqueueLaunchWorkspace(db, user, (await ctx.params).id, body)) });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}
