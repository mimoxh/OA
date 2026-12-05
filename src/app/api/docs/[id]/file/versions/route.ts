import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { listFileVersions, restoreFileVersion } from "@/lib/docs/upload";
import { errJson, isSameOrigin, uploadErrorResponse } from "@/lib/docs/upload-http";

/** 原文件的版本列表（当前版本 + 历史版本） */
export async function GET(_req: NextRequest, ctx: RouteContext<"/api/docs/[id]/file/versions">) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  const { id } = await ctx.params;
  try {
    return NextResponse.json({ versions: await listFileVersions(user, id) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return uploadErrorResponse(e);
  }
}

/** 恢复历史版本为当前版本（JSON：{ versionId }） */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/docs/[id]/file/versions">) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  if (!isSameOrigin(req)) return errJson("非法请求来源", 403);
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { versionId?: unknown };
  if (typeof body.versionId !== "string" || !body.versionId) return errJson("缺少版本", 400);
  try {
    const r = await restoreFileVersion(user, id, body.versionId);
    revalidatePath("/", "layout");
    return NextResponse.json({ version: r.meta.version });
  } catch (e) {
    return uploadErrorResponse(e);
  }
}
