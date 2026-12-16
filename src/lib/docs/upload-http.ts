import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { UploadError } from "./upload";
import { UPLOAD_MAX_BYTES } from "./upload-formats";
import { parseUrlBounded } from "@/lib/url/bounded";

export const errJson = (error: string, status: number) => NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

/** 写操作只接受同源请求（Cookie 登录态，防 CSRF） */
export function isSameOrigin(req: NextRequest) {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const source = parseUrlBounded(origin);
  if (!source) return false;
  if (source.origin === req.nextUrl.origin) return true;
  // Next.js 开发服务器可能把回环地址规范化为 localhost
  return source.protocol === req.nextUrl.protocol && source.host === req.headers.get("host")?.toLowerCase();
}

/** 读取 multipart 里的单个文件；先按 Content-Length 拒绝超大请求，避免整份读进内存 */
export async function readUploadForm(req: NextRequest): Promise<{ form: FormData; file: File; bytes: Uint8Array } | NextResponse> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > UPLOAD_MAX_BYTES + 1024 * 1024) return errJson("文件超过 50MB 大小限制", 413);
  const form = await req.formData().catch(() => null);
  if (!form) return errJson("请求格式不正确", 400);
  const file = form.get("file");
  if (!(file instanceof File)) return errJson("缺少文件", 400);
  if (file.size > UPLOAD_MAX_BYTES) return errJson(`「${file.name}」超过 50MB 大小限制`, 413);
  return { form, file, bytes: new Uint8Array(await file.arrayBuffer()) };
}

export function uploadErrorResponse(e: unknown) {
  if (e instanceof UploadError) return errJson(e.message, e.status);
  console.error("[docs] 上传处理失败：", e);
  return errJson("处理失败，请稍后重试", 500);
}
