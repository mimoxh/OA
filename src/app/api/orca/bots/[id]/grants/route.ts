import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { grantOrcaBot, listOrcaBotGrants, revokeOrcaBotGrant } from "@/lib/orca/ownership";

export const dynamic = "force-dynamic";

/** Bot 授权清单（仅所有者，服务层强制） */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "list_bot_grants");
    const rows = await listOrcaBotGrants(db, user, (await ctx.params).id);
    return Response.json({ grants: rows }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}

/** 授予或调整 Bot 授权：{ granteeUserId, level?: "USE" | "MANAGE"（缺省 MANAGE） } */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "grant_bot");
    const body = await readOrcaJsonBody(req);
    const granteeUserId = typeof body.granteeUserId === "string" ? body.granteeUserId.trim() : "";
    if (!granteeUserId) throw new OrcaPluginError(400, "invalid_payload", "缺少 granteeUserId");
    const res = await grantOrcaBot(db, user, (await ctx.params).id, granteeUserId, body.level ?? "MANAGE");
    return Response.json({ ok: true, ...res }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}

/** 收回授权：{ granteeUserId } */
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "revoke_bot_grant");
    const body = await readOrcaJsonBody(req);
    const granteeUserId = typeof body.granteeUserId === "string" ? body.granteeUserId.trim() : "";
    if (!granteeUserId) throw new OrcaPluginError(400, "invalid_payload", "缺少 granteeUserId");
    const res = await revokeOrcaBotGrant(db, user, (await ctx.params).id, granteeUserId);
    return Response.json({ ok: true, ...res }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
