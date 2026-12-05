import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { capabilityErrorResponse, capabilityRouteUser } from "@/lib/ai/capability-route";
import { CapabilityApiError, transcribeForUser, transcriptionFieldsSchema } from "@/lib/ai/capability-service";
import { STT_MAX_BYTES } from "@/lib/ai/speech";

/** multipart 头与其他字段的余量 */
const FORM_OVERHEAD = 64 * 1024;

/**
 * 语音转文字：multipart/form-data（file 必填；language、model 可选），需要登录与 ai:use。
 * 返回 { text, model, providerName, durationMs }，durationMs 为识别耗时。
 */
export async function POST(req: NextRequest) {
  const user = await capabilityRouteUser(req);
  if (user instanceof NextResponse) return user;
  try {
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > STT_MAX_BYTES + FORM_OVERHEAD) throw new CapabilityApiError("音频文件不能超过 25 MB", 413, "too_large");
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new CapabilityApiError("请求格式不正确，请使用 multipart/form-data 上传音频文件（字段名 file）", 400, "bad_request");
    }
    const file = form.get("file");
    if (!(file instanceof File)) throw new CapabilityApiError("缺少音频文件（字段名 file）", 400, "bad_request");
    if (file.size > STT_MAX_BYTES) throw new CapabilityApiError("音频文件不能超过 25 MB", 413, "too_large");
    const str = (k: string) => {
      const v = form.get(k);
      return typeof v === "string" && v.trim() ? v.trim() : undefined;
    };
    const fields = transcriptionFieldsSchema.safeParse({ language: str("language"), model: str("model") });
    if (!fields.success) throw new CapabilityApiError(fields.error.issues[0]?.message ?? "请求参数错误", 400, "bad_request");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const r = await transcribeForUser(db, user, { bytes, mimeType: file.type, filename: file.name, ...fields.data, signal: req.signal });
    return NextResponse.json(r);
  } catch (e) {
    return capabilityErrorResponse(e);
  }
}
