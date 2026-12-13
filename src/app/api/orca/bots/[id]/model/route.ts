import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { getOrcaBotModelState, requestOrcaBotModelSwitch } from "@/lib/orca/bot-model";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "bot_model_view");
    return Response.json(await getOrcaBotModelState(db, user, (await ctx.params).id), { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "bot_set_model");
    const body = await readOrcaJsonBody(req);
    return Response.json({ ok: true, ...(await requestOrcaBotModelSwitch(db, user, (await ctx.params).id, body)) });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}
