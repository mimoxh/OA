// 撤回（软删除）一个交付物版本：需要所在行的编辑权限；撤回最新版时上一版自动成为最新
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { deleteDeliverableVersion } from "@/lib/base/server/deliverables";
import { BaseError } from "@/lib/base/server/source";
import { db } from "@/lib/db";
import { errJson, isSameOrigin } from "@/lib/docs/upload-http";

export async function DELETE(req: NextRequest, ctx: RouteContext<"/api/base/deliverables/[versionId]">) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  if (!isSameOrigin(req)) return errJson("非法请求来源", 403);
  const { versionId } = await ctx.params;
  try {
    const r = await deleteDeliverableVersion({
      client: db,
      user: { id: user.id, name: user.name, departmentId: user.departmentId, dataScopes: user.dataScopes, permissions: user.permissions },
      versionId,
    });
    return NextResponse.json({ summary: r.summary });
  } catch (e) {
    if (e instanceof BaseError) return errJson(e.message, e.status);
    console.error("[base] 交付物撤回失败：", e);
    return errJson("处理失败，请稍后重试", 500);
  }
}
