// 下载 / 预览交付物原文件（?download=1）：按所在行的查看权限校验，支持 Range 与 ETag
import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { deliverableFileResponse } from "@/lib/base/server/file-response";
import { db } from "@/lib/db";
import { errJson } from "@/lib/docs/upload-http";

export async function GET(req: NextRequest, ctx: RouteContext<"/api/base/deliverables/[versionId]/file">) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  const { versionId } = await ctx.params;
  return deliverableFileResponse(
    db,
    { id: user.id, name: user.name, departmentId: user.departmentId, dataScopes: user.dataScopes, permissions: user.permissions },
    versionId,
    { range: req.headers.get("range"), download: req.nextUrl.searchParams.get("download") === "1", ifNoneMatch: req.headers.get("if-none-match") },
  );
}
