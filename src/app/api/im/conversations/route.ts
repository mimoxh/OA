import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { listConversations } from "@/lib/im/queries";
import { getRemarkMap } from "@/lib/im/remarks";
import { listActiveBotStatusesForConversations } from "@/lib/bots/status";
import { visibleBotStatuses } from "@/lib/orca/im-dm";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const [conversations, remarks] = await Promise.all([listConversations(user.id), getRemarkMap(db, user.id)]);
  const botStatuses = await visibleBotStatuses(db, user.id, listActiveBotStatusesForConversations(conversations.map((c) => c.id)));
  return NextResponse.json({ conversations, remarks, botStatuses });
}
