import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { getMessageReceipts } from "@/lib/im/queries";

export async function GET(req: NextRequest, ctx: RouteContext<"/api/im/conversations/[id]/receipts">) {
  const { id } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const seq = Number(req.nextUrl.searchParams.get("seq"));
  if (!Number.isInteger(seq) || seq <= 0) {
    return NextResponse.json({ error: "无效的消息序号" }, { status: 400 });
  }
  // v5 Phase 3：私密支线消息的回执按消息 id 取（它的 seq 是锚点，与公开消息同号）
  const messageId = req.nextUrl.searchParams.get("messageId") || undefined;
  const res = await getMessageReceipts(user.id, id, seq, undefined, { messageId });
  if (!res) return NextResponse.json({ error: "会话不存在" }, { status: 404 });
  return NextResponse.json(res);
}
