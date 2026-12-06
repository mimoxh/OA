import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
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
import type { ImFileAttachInput, TaskAttachmentDTO, TaskAttachmentScope } from "@/lib/pms/task-attachment-types";

const MAX_FILES_PER_BATCH = 20;

function errorResponse(e: unknown) {
  if (e instanceof TaskAttachmentError) {
    return NextResponse.json({ error: e.message }, { status: e.status, headers: { "Cache-Control": "no-store" } });
  }
  console.error("[pms] 任务附件操作失败", e);
  return NextResponse.json({ error: "操作失败，请稍后重试" }, { status: 500, headers: { "Cache-Control": "no-store" } });
}

function parseDim(raw: FormDataEntryValue | null): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 20000 ? n : null;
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
  const scope: TaskAttachmentScope | "ALL" = rawScope === "INLINE" ? "INLINE" : rawScope === "ALL" ? "ALL" : "ATTACHMENT";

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
      const scope: TaskAttachmentScope = rawScope === "INLINE" ? "INLINE" : "ATTACHMENT";
      const fileEntries = [...form.getAll("files"), ...form.getAll("file")].filter((v): v is File => v instanceof File);
      if (!fileEntries.length) return NextResponse.json({ error: "请选择要上传的文件" }, { status: 400 });
      if (fileEntries.length > MAX_FILES_PER_BATCH) {
        return NextResponse.json({ error: `单次最多上传 ${MAX_FILES_PER_BATCH} 个文件` }, { status: 400 });
      }
      const widths = form.getAll("widths");
      const heights = form.getAll("heights");
      const singleW = parseDim(form.get("width"));
      const singleH = parseDim(form.get("height"));

      const created: TaskAttachmentDTO[] = [];
      for (let i = 0; i < fileEntries.length; i++) {
        const file = fileEntries[i];
        const bytes = new Uint8Array(await file.arrayBuffer());
        const width = parseDim(widths[i] ?? null) ?? (fileEntries.length === 1 ? singleW : null);
        const height = parseDim(heights[i] ?? null) ?? (fileEntries.length === 1 ? singleH : null);
        const dto = await uploadTaskAttachment(db, user, taskId, { name: file.name, bytes, width, height }, { scope });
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
