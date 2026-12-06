import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser, isAppEnabled } from "@/lib/auth/dal";
import { docPeekResponse } from "@/lib/docs/peek";

const NO_STORE = { "Cache-Control": "no-store" };

/** 文档快速预览：?summary=1 只取标题、类型等摘要（智能链接胶囊用），否则额外带只读正文。按查看者权限返回 200 / 403 / 404 */
export async function GET(req: NextRequest, ctx: RouteContext<"/api/docs/[id]/peek">) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ status: "unauthorized" }, { status: 401, headers: NO_STORE });
  if (!(await isAppEnabled("docs"))) return NextResponse.json({ status: "forbidden" }, { status: 403, headers: NO_STORE });
  return docPeekResponse(user, id, { summary: req.nextUrl.searchParams.get("summary") === "1" });
}
