import { NextResponse } from "next/server";
import { appName } from "@/lib/apps";
import { getCurrentUser, isAppEnabled, type CurrentUser } from "@/lib/auth/dal";
import type { ListDef } from "@/lib/lists/define";
import { ListError } from "@/lib/lists/prefs";
import { listById } from "@/lib/lists/registry";
import { hasPermission } from "@/lib/permissions";

const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

/** 列表接口共用：登录、应用启用、查看与动作权限。接口不经过模块的 layout，停用要在这里查 */
export async function withList(params: Promise<{ listId: string }>, action: "view" | "export", run: (user: CurrentUser, def: ListDef) => Promise<Response>): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return fail("未登录", 401);
  const def = listById((await params).listId);
  if (!def) return fail("没有这张列表", 404);
  if (!(await isAppEnabled(def.app))) return fail(`「${appName(def.app)}」应用已停用`, 403);
  if (!hasPermission(user.permissions, `${def.app}:view`)) return fail("没有查看权限", 403);
  if (action === "export" && !hasPermission(user.permissions, `${def.app}:export`)) return fail("没有导出权限", 403);
  try {
    return await run(user, def);
  } catch (e) {
    if (e instanceof ListError) return fail(e.message, e.status);
    console.error("[lists-api]", e);
    return fail("服务器处理失败，请稍后重试", 500);
  }
}
