import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { listConversations } from "@/lib/im/queries";
import { getRemarkMap } from "@/lib/im/remarks";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const [conversations, remarks] = await Promise.all([listConversations(user.id), getRemarkMap(db, user.id)]);
  return NextResponse.json({ conversations, remarks });
}
