import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser, isAppEnabled } from "@/lib/auth/dal";
import { uploadDocument } from "@/lib/docs/upload";
import { uploadFormatOf } from "@/lib/docs/upload-formats";
import { errJson, isSameOrigin, readUploadForm, uploadErrorResponse } from "@/lib/docs/upload-http";

/**
 * 上传 / 导入文档（multipart：file、spaceId、parentId?、mode = import | file、sheet?）。
 * import：Markdown / 文本 / Word 转为在线文档，表格转为多维表格；file：保留原文件并提取全文。
 */
export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  if (!isSameOrigin(req)) return errJson("非法请求来源", 403);
  if (!(await isAppEnabled("docs"))) return errJson("「文档」应用已停用", 403);
  const parsed = await readUploadForm(req);
  if (parsed instanceof NextResponse) return parsed;
  const { form, file, bytes } = parsed;
  const spaceId = String(form.get("spaceId") ?? "");
  if (!spaceId) return errJson("缺少目标空间", 400);
  const rawMode = String(form.get("mode") ?? "");
  const mode = rawMode === "import" || rawMode === "file" ? rawMode : (uploadFormatOf(file.name)?.defaultMode ?? "file");
  try {
    const result = await uploadDocument(user, {
      spaceId,
      parentId: String(form.get("parentId") ?? "") || null,
      fileName: file.name,
      bytes,
      mode,
      sheet: String(form.get("sheet") ?? "") || null,
    });
    revalidatePath("/", "layout");
    return NextResponse.json(result);
  } catch (e) {
    return uploadErrorResponse(e);
  }
}
