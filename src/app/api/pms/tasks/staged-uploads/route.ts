import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { hasPermission } from "@/lib/permissions";
import { TaskAttachmentError } from "@/lib/pms/task-attachments";
import type { TaskAttachmentScope } from "@/lib/pms/task-attachment-types";
import { discardStagedTaskUploads, stageTaskUpload } from "@/lib/pms/task-staged-media";
import {
  MAX_STAGED_TASK_ATTACHMENTS,
  MAX_STAGED_TASK_INLINE_IMAGES,
  STAGED_TASK_UPLOAD_LIMITS,
  stagedTaskUploadLimitText,
  type StagedTaskUploadDTO,
} from "@/lib/pms/task-staged-media-shared";

/**
 * 新建任务的暂存上传：提交 createTask 之前，把本地附件（scope=ATTACHMENT）与描述内联图片（scope=INLINE）上传为
 * 只对当前用户有效的暂存令牌；createTask 携带令牌在同一写事务里原子挂接（见 src/lib/pms/task-staged-media.ts）。
 * 前端逐件上传（每个请求一个文件，见 src/lib/pms/task-staged-upload-client.ts），请求体始终低于 proxy 的请求体缓冲上限；
 * DELETE 撤回本人尚未被消费的令牌（逐件上传中途失败时）。
 */
function errorResponse(e: unknown) {
  if (e instanceof TaskAttachmentError) {
    return NextResponse.json({ error: e.message }, { status: e.status, headers: { "Cache-Control": "no-store" } });
  }
  console.error("[pms] 任务暂存上传失败", e);
  return NextResponse.json({ error: "上传失败，请稍后重试" }, { status: 500, headers: { "Cache-Control": "no-store" } });
}

function parseDim(raw: FormDataEntryValue | null): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 20000 ? n : null;
}

export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!hasPermission(user.permissions, "pms:view")) return NextResponse.json({ error: "无权操作任务" }, { status: 403 });
  if (!(req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
    return NextResponse.json({ error: "上传请求格式不正确" }, { status: 400 });
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "上传请求格式不正确" }, { status: 400 });
  }
  const scope: TaskAttachmentScope = form.get("scope") === "INLINE" ? "INLINE" : "ATTACHMENT";
  const files = form.getAll("files").filter((v): v is File => v instanceof File);
  if (!files.length) return NextResponse.json({ error: "请选择要上传的文件" }, { status: 400 });
  // 按 scope 与创建端同一组限额：普通附件 20、内联图片 50
  if (files.length > STAGED_TASK_UPLOAD_LIMITS[scope]) return NextResponse.json({ error: stagedTaskUploadLimitText(scope) }, { status: 400 });
  const widths = form.getAll("widths");
  const heights = form.getAll("heights");
  const uploads: StagedTaskUploadDTO[] = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const bytes = new Uint8Array(await files[i].arrayBuffer());
      uploads.push(await stageTaskUpload(db, user, { name: files[i].name, bytes, width: parseDim(widths[i] ?? null), height: parseDim(heights[i] ?? null) }, { scope }));
    }
    return NextResponse.json({ uploads }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    // 一批里任一文件失败：撤回本批已暂存的部分，前端整体中止提交
    await discardStagedTaskUploads(db, user, uploads.map((u) => u.token)).catch(() => {});
    return errorResponse(e);
  }
}

export async function DELETE(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!hasPermission(user.permissions, "pms:view")) return NextResponse.json({ error: "无权操作任务" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { tokens?: unknown } | null;
  if (!Array.isArray(body?.tokens)) return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  try {
    await discardStagedTaskUploads(db, user, body.tokens.slice(0, MAX_STAGED_TASK_ATTACHMENTS + MAX_STAGED_TASK_INLINE_IMAGES));
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}
