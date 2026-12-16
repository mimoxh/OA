import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { requestSearchParams } from "@/lib/url/query";
import { addProjectBotMember, listProjectBotCandidates, listProjectBotMembers, removeProjectBotMember } from "@/lib/orca/project-bot-members";

export const dynamic = "force-dynamic";

function botIdOf(body: unknown, req: NextRequest): string {
  const fromQuery = requestSearchParams(req).get("botId");
  const fromBody = body && typeof body === "object" ? (body as Record<string, unknown>).botId : null;
  const id = typeof fromBody === "string" && fromBody ? fromBody : fromQuery;
  if (!id) throw new OrcaPluginError(400, "invalid_payload", "缺少 botId");
  return id;
}

export async function GET(_req: NextRequest, ctx: { params: Promise<{ projectId: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "project_bot_members");
    const { projectId } = await ctx.params;
    const [members, candidates] = await Promise.all([
      listProjectBotMembers(db, user, projectId),
      listProjectBotCandidates(db, user, projectId),
    ]);
    return Response.json({ members, candidates }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ projectId: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "project_bot_members");
    const { projectId } = await ctx.params;
    const body = await readOrcaJsonBody(req);
    const botId = botIdOf(body, req);
    return Response.json({ ok: true, ...(await addProjectBotMember(db, user, { projectId, botId })) });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ projectId: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "project_bot_members");
    const { projectId } = await ctx.params;
    const body = await readOrcaJsonBody(req).catch(() => null);
    const botId = botIdOf(body, req);
    return Response.json({ ok: true, ...(await removeProjectBotMember(db, user, { projectId, botId })) });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}
