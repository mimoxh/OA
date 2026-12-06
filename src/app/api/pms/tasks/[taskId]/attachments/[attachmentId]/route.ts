import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { hasPermission } from "@/lib/permissions";
import { publish } from "@/lib/realtime/publish";
import { taskChangeEvents } from "@/lib/im/task-cards";
import { deleteTaskAttachment, TaskAttachmentError } from "@/lib/pms/task-attachments";

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ taskId: string; attachmentId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!hasPermission(user.permissions, "pms:view")) return NextResponse.json({ error: "无权操作任务" }, { status: 403 });

  const { taskId, attachmentId } = await ctx.params;
  try {
    const removed = await deleteTaskAttachment(db, user, taskId, attachmentId);
    if (removed.scope === "ATTACHMENT") {
      try {
        const events = await taskChangeEvents(db, [taskId]);
        if (events.length) await publish(events);
      } catch {}
    }
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof TaskAttachmentError) {
      return NextResponse.json({ error: e.message }, { status: e.status, headers: { "Cache-Control": "no-store" } });
    }
    console.error("[pms] 删除任务附件失败", e);
    return NextResponse.json({ error: "删除失败，请稍后重试" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
