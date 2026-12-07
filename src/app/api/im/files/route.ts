import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { searchImFiles } from "@/lib/im/files-query";

/** 跨会话检索当前用户所在正常单聊 / 群聊中未撤回的聊天图片与文件 */
export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });

  const sp = req.nextUrl.searchParams;
  const rawLimit = sp.get("limit");
  const limit = rawLimit ? Number(rawLimit) : undefined;

  const result = await searchImFiles(db, user.id, {
    q: sp.get("q"),
    kind: sp.get("kind"),
    conversationId: sp.get("conversationId"),
    cursor: sp.get("cursor"),
    limit: Number.isFinite(limit) ? limit : undefined,
  });

  return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
}
