import { NextResponse, type NextRequest } from "next/server";
import { errJson } from "@/lib/docs/upload-http";
import { applyUpdate, UpdateError } from "@/lib/update/service";
import { updateAdmin } from "../guard";

/** 触发更新器拉取新镜像并重启本容器；返回时更新可能还在进行 */
export async function POST(req: NextRequest) {
  const user = await updateAdmin(req);
  if (user instanceof NextResponse) return user;
  try {
    return NextResponse.json(await applyUpdate(user.id), { status: 202 });
  } catch (e) {
    if (e instanceof UpdateError) return errJson(e.message, e.status);
    throw e;
  }
}
