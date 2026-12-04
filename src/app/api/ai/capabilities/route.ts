import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { capabilityStatus } from "@/lib/ai/model-registry";
import { SETTINGS_AI_URL } from "@/lib/ai/capability-service";

/** 输入框（语音输入等）查询当前用户可用的语音识别 / 嵌入 / 重排序模型：只返回模型名与服务名，不含地址与密钥 */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "登录已过期，请重新登录" }, { status: 401 });
  const status = await capabilityStatus(db, user);
  return NextResponse.json({ ...status, settingsUrl: SETTINGS_AI_URL }, { headers: { "Cache-Control": "no-store" } });
}
