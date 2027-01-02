import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { countInbox, type InboxSummary } from "@/lib/inbox/pending";

/** 收件箱角标：侧栏「收件箱」、手机「工作」与工作台入口共用同一个数，只统计本人 */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ pending: 0, otherUnread: 0, total: 0 } satisfies InboxSummary, { status: 401 });
  return NextResponse.json(await countInbox(db, user), { headers: { "Cache-Control": "no-store" } });
}
