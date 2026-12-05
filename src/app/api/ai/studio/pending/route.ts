import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { countPending } from "@/lib/ai/studio/center";

/** 「AI 协作」导航角标：本人待拍板的单步卡 + 复合计划卡数量（只统计本人名下） */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ total: 0, drafts: 0, plans: 0 }, { status: 401 });
  if (!hasPermission(user.permissions, "ai:use")) return NextResponse.json({ total: 0, drafts: 0, plans: 0 });
  return NextResponse.json(await countPending(db, user.id), { headers: { "Cache-Control": "no-store" } });
}
