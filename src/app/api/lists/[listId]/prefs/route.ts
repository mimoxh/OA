import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resetColumnPrefs, saveColumnPrefs } from "@/lib/lists/prefs";
import { withList } from "../_guard";

export async function PUT(req: Request, ctx: RouteContext<"/api/lists/[listId]/prefs">) {
  return withList(ctx.params, "view", async (user, def) => {
    await saveColumnPrefs(db, user, def, await req.json().catch(() => null));
    return NextResponse.json({ ok: true });
  });
}

export async function DELETE(_req: Request, ctx: RouteContext<"/api/lists/[listId]/prefs">) {
  return withList(ctx.params, "view", async (user, def) => {
    await resetColumnPrefs(db, user.id, def.id);
    return NextResponse.json({ ok: true });
  });
}
