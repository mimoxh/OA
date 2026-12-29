import { NextResponse, type NextRequest } from "next/server";
import { getUpdateStatus } from "@/lib/update/service";
import { updateAdmin } from "./guard";

/** 当前版本与最近一次检查的结果，不访问仓库 */
export async function GET(req: NextRequest) {
  const user = await updateAdmin(req);
  if (user instanceof NextResponse) return user;
  return NextResponse.json(await getUpdateStatus(), { headers: { "Cache-Control": "no-store" } });
}
