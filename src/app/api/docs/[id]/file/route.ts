import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { docFileResponse, uploadFileVersion } from "@/lib/docs/upload";
import { errJson, isSameOrigin, readUploadForm, uploadErrorResponse } from "@/lib/docs/upload-http";

/** 下载 / 预览原文件（?version=<历史版本 id>、?download=1）：按文档权限校验，支持 Range */
export async function GET(req: NextRequest, ctx: RouteContext<"/api/docs/[id]/file">) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  const { id } = await ctx.params;
  const sp = req.nextUrl.searchParams;
  return docFileResponse(user, id, {
    versionId: sp.get("version"),
    range: req.headers.get("range"),
    download: sp.get("download") === "1",
    ifNoneMatch: req.headers.get("if-none-match"),
  });
}

/** 上传新版本（multipart：file） */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/docs/[id]/file">) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  if (!isSameOrigin(req)) return errJson("非法请求来源", 403);
  const { id } = await ctx.params;
  const parsed = await readUploadForm(req);
  if (parsed instanceof NextResponse) return parsed;
  try {
    const r = await uploadFileVersion(user, id, { fileName: parsed.file.name, bytes: parsed.bytes });
    revalidatePath("/", "layout");
    return NextResponse.json({ version: r.meta.version, fileName: r.meta.fileName, size: r.meta.size, textStatus: r.textStatus });
  } catch (e) {
    return uploadErrorResponse(e);
  }
}
