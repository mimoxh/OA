import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { parseImageDim } from "@/lib/storage";
import { getCurrentUser } from "@/lib/auth/dal";
import { hasPermission } from "@/lib/permissions";
import { publish } from "@/lib/realtime/publish";
import { taskChangeEvents } from "@/lib/im/task-cards";
import {
  attachDocsToTask,
  attachImFilesToTask,
  listTaskAttachments,
  TaskAttachmentError,
  uploadTaskAttachment,
} from "@/lib/pms/task-attachments";
import { isTaskAttachmentScope, type ImFileAttachInput, type TaskAttachmentDTO } from "@/lib/pms/task-attachment-types";

const MAX_FILES_PER_BATCH = 20;

function errorResponse(e: unknown) {
  // 上传途中客户端取消或断开：没有人在等回应，也不是故障
  if (e instanceof Error && e.name === "AbortError") return new NextResponse(null, { status: 499 });
  if (e instanceof TaskAttachmentError) {
    return NextResponse.json({ error: e.message }, { status: e.status, headers: { "Cache-Control": "no-store" } });
  }
  console.error("[pms] 任务附件操作失败", e);
  return NextResponse.json({ error: "操作失败，请稍后重试" }, { status: 500, headers: { "Cache-Control": "no-store" } });
}

async function notifyTaskChanged(taskId: string) {
  try {
    const events = await taskChangeEvents(db, [taskId]);
    if (events.length) await publish(events);
  } catch {
    // 实时通知失败不影响主业务
  }
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!hasPermission(user.permissions, "pms:view")) return NextResponse.json({ error: "无权查看任务" }, { status: 403 });

  const { taskId } = await ctx.params;
  const rawScope = req.nextUrl.searchParams.get("scope");
  const scope = rawScope === "ALL" || isTaskAttachmentScope(rawScope) ? rawScope : "ATTACHMENT";

  try {
    const attachments = await listTaskAttachments(db, user, taskId, { scope });
    return NextResponse.json({ attachments }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!hasPermission(user.permissions, "pms:view")) return NextResponse.json({ error: "无权操作任务" }, { status: 403 });

  const { taskId } = await ctx.params;
  const contentType = req.headers.get("content-type") ?? "";

  try {
    if (contentType.includes("multipart/form-data")) {
      let form: FormData;
      try {
        form = await req.formData();
      } catch {
        return NextResponse.json({ error: "上传请求格式不正确" }, { status: 400 });
      }
      const rawScope = form.get("scope");
      const scope = isTaskAttachmentScope(rawScope) ? rawScope : "ATTACHMENT";
      const fileEntries = [...form.getAll("files"), ...form.getAll("file")].filter((v): v is File => v instanceof File);
      if (!fileEntries.length) return NextResponse.json({ error: "请选择要上传的文件" }, { status: 400 });
      if (fileEntries.length > MAX_FILES_PER_BATCH) {
        return NextResponse.json({ error: `单次最多上传 ${MAX_FILES_PER_BATCH} 个文件` }, { status: 400 });
      }
      const widths = form.getAll("widths");
      const heights = form.getAll("heights");
      const singleW = parseImageDim(form.get("width"));
      const singleH = parseImageDim(form.get("height"));

      const created: TaskAttachmentDTO[] = [];
      for (let i = 0; i < fileEntries.length; i++) {
        const file = fileEntries[i];
        const bytes = new Uint8Array(await file.arrayBuffer());
        const width = parseImageDim(widths[i] ?? null) ?? (fileEntries.length === 1 ? singleW : null);
        const height = parseImageDim(heights[i] ?? null) ?? (fileEntries.length === 1 ? singleH : null);
        const dto = await uploadTaskAttachment(db, user, taskId, { name: file.name, bytes, width, height }, { scope, signal: req.signal });
        created.push(dto);
      }
      if (scope === "ATTACHMENT" && created.length) {
        await notifyTaskChanged(taskId);
      }
      return NextResponse.json({ attachments: created, attachment: created[0] ?? null }, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    let body: { docIds?: unknown; imItems?: unknown } | null = null;
    try {
      body = (await req.json()) as { docIds?: unknown; imItems?: unknown };
    } catch {
      return NextResponse.json({ error: "请求体不是有效的 JSON" }, { status: 400 });
    }

    const docIds = Array.isArray(body?.docIds) ? body.docIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
    const imItems: ImFileAttachInput[] = Array.isArray(body?.imItems)
      ? body.imItems
          .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
          .map((x) => ({
            attachmentId: typeof x.attachmentId === "string" ? x.attachmentId : "",
            conversationId: typeof x.conversationId === "string" ? x.conversationId : "",
            messageId: typeof x.messageId === "string" ? x.messageId : null,
          }))
          .filter((x) => x.attachmentId && x.conversationId)
      : [];

    if (!docIds.length && !imItems.length) {
      return NextResponse.json({ error: "请至少选择一篇云文档或一个聊天文件" }, { status: 400 });
    }

    const created: TaskAttachmentDTO[] = [];
    if (docIds.length) created.push(...(await attachDocsToTask(db, user, taskId, docIds)));
    if (imItems.length) created.push(...(await attachImFilesToTask(db, user, taskId, imItems)));
    if (created.length) await notifyTaskChanged(taskId);

    return NextResponse.json({ attachments: created }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
