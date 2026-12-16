import { removeViewFor, saveViewFor } from "@/lib/base/server/service";
import type { SaveViewInput } from "@/lib/base/server/views";
import { BaseError } from "@/lib/base/server/source";
import { guardBaseApi, handleBaseError, jsonBody, jsonNoStore } from "../../_lib/http";
import { requestSearchParams } from "@/lib/url/query";

export async function POST(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/views">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const body = await jsonBody(req);
    const view = await saveViewFor(g.ctx, decodeURIComponent(app), decodeURIComponent(table), body as unknown as SaveViewInput, { create: true });
    return jsonNoStore({ view }, 201);
  } catch (e) {
    return handleBaseError(e);
  }
}

export async function PUT(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/views">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const body = await jsonBody(req);
    if (typeof body.id !== "string") throw new BaseError(422, "缺少视图 id");
    const view = await saveViewFor(g.ctx, decodeURIComponent(app), decodeURIComponent(table), body as unknown as SaveViewInput, { create: false, id: body.id });
    return jsonNoStore({ view });
  } catch (e) {
    return handleBaseError(e);
  }
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/views">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    let id = requestSearchParams(req).get("id");
    if (!id) {
      const body = await req.json().catch(() => null);
      if (body && typeof body === "object" && typeof (body as { id?: unknown }).id === "string") id = (body as { id: string }).id;
    }
    if (!id) throw new BaseError(422, "缺少视图 id");
    const result = await removeViewFor(g.ctx, decodeURIComponent(app), decodeURIComponent(table), id);
    return jsonNoStore(result);
  } catch (e) {
    return handleBaseError(e);
  }
}
