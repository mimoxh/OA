import { NextResponse, type NextRequest } from "next/server";
import { checkForUpdate } from "@/lib/update/service";
import { updateAdmin } from "../guard";

/** 立即检查 */
export async function POST(req: NextRequest) {
  const user = await updateAdmin(req);
  if (user instanceof NextResponse) return user;
  return NextResponse.json(await checkForUpdate());
}
