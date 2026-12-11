import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { listBotChats } from "@/lib/orca/v3/chats-view";

export const dynamic = "force-dynamic";

function parseBoolParam(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true") return true;
  if (v === "0" || v === "false") return false;
  return undefined;
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { id } = await ctx.params;
    const sp = req.nextUrl.searchParams;
    const stateParam = sp.get("state");
    const state = stateParam === "all" || stateParam === "closed" || stateParam === "open" ? stateParam : undefined;
    const includeClosed = parseBoolParam(sp.get("includeClosed"));
    const onlyClosed = parseBoolParam(sp.get("onlyClosed"));
    const cursor = sp.get("cursor") || null;
    const rawLimit = Number(sp.get("limit") || "30");
    const limit = Number.isFinite(rawLimit) ? rawLimit : 30;
    const data = await listBotChats(db, user, id, { state, includeClosed, onlyClosed, cursor, limit });
    return Response.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
