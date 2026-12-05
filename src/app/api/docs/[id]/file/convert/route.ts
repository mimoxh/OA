import { revalidatePath } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { convertFileDocument, fileDocSheets } from "@/lib/docs/upload";
import { errJson, isSameOrigin, uploadErrorResponse } from "@/lib/docs/upload-http";

/** 表格文件的工作表列表（另存为多维表格前选择工作表） */
export async function GET(_req: NextRequest, ctx: RouteContext<"/api/docs/[id]/file/convert">) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  const { id } = await ctx.params;
  try {
    return NextResponse.json({ sheets: await fileDocSheets(user, id) }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return uploadErrorResponse(e);
  }
}

/** 另存为在线文档 / 多维表格（JSON：{ sheet? }） */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/docs/[id]/file/convert">) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  if (!isSameOrigin(req)) return errJson("非法请求来源", 403);
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { sheet?: unknown };
  try {
    const result = await convertFileDocument(user, id, { sheet: typeof body.sheet === "string" && body.sheet ? body.sheet : null });
    revalidatePath("/", "layout");
    return NextResponse.json(result);
  } catch (e) {
    return uploadErrorResponse(e);
  }
}
