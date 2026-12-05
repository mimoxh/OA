import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { capabilityErrorResponse, capabilityRouteUser } from "@/lib/ai/capability-route";
import { CapabilityApiError, embedForUser } from "@/lib/ai/capability-service";

/** 文本嵌入：{ input: string | string[], model? }，需要登录与 ai:use；只使用本人可见的嵌入模型 */
export async function POST(req: NextRequest) {
  const user = await capabilityRouteUser(req);
  if (user instanceof NextResponse) return user;
  try {
    const body = await req.json().catch(() => {
      throw new CapabilityApiError("请求体必须是 JSON", 400, "bad_request");
    });
    return NextResponse.json(await embedForUser(db, user, body, req.signal));
  } catch (e) {
    return capabilityErrorResponse(e);
  }
}
