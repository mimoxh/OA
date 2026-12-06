import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { hasPermission } from "@/lib/permissions";
import { taskAttachmentFileResponse } from "@/lib/pms/task-attachments";

export async function GET(req: NextRequest, ctx: { params: Promise<{ taskId: string; attachmentId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!hasPermission(user.permissions, "pms:view")) return NextResponse.json({ error: "文件不存在或没有访问权限" }, { status: 404 });

  const { taskId, attachmentId } = await ctx.params;
  return taskAttachmentFileResponse(db, user, taskId, attachmentId, {
    range: req.headers.get("range"),
    download: req.nextUrl.searchParams.get("download") === "1",
    ifNoneMatch: req.headers.get("if-none-match"),
  });
}
