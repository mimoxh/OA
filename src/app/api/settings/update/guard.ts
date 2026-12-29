import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser, type CurrentUser } from "@/lib/auth/dal";
import { errJson, isSameOrigin } from "@/lib/docs/upload-http";
import { hasPermission } from "@/lib/permissions";

/** 更新接口共用的校验：未登录 401，没有 settings:apps 403；写操作还要求同源 */
export async function updateAdmin(req: NextRequest): Promise<CurrentUser | NextResponse> {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  if (!hasPermission(user.permissions, "settings:apps")) return errJson("没有权限", 403);
  if (req.method !== "GET" && !isSameOrigin(req)) return errJson("请求来源不正确", 403);
  return user;
}
