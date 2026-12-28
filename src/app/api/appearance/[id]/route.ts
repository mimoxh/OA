import { replaceAppearance } from "@/lib/profile-background/appearance";
import { hasPermission } from "@/lib/permissions";
import { Readable } from "node:stream";
import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser, type CurrentUser } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { errJson, isSameOrigin } from "@/lib/docs/upload-http";
import {
  isProfileBgMime,
  isProfileBgPreset,
  PROFILE_BG_MAX_BYTES,
  PROFILE_BG_SIZE_ERROR,
  PROFILE_BG_TYPE_ERROR,
  profileBgMimeOfName,
} from "@/lib/profile-background/model";
import { openBackground, ProfileBackgroundError, saveStream } from "@/lib/profile-background/store";

// 这个路径不经过 src/proxy.ts（proxy 会把请求体整份缓冲进内存并在 60MB 处截断），登录校验全部在这里做。

type Ctx = RouteContext<"/api/appearance/[id]">;

async function ownerOf(req: NextRequest, ctx: Ctx): Promise<CurrentUser | NextResponse> {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  if (!isSameOrigin(req)) return errJson("请求来源不正确", 403);
  const { id } = await ctx.params;
  if (id === "default" ? !hasPermission(user.permissions, "settings:apps") : id !== user.id) return errJson("无权修改此背景", 403);
  return user;
}

export async function GET(req: NextRequest, ctx: Ctx) {
  const user = await getCurrentUser();
  if (!user) return errJson("未登录", 401);
  const { id } = await ctx.params;
  if (id !== "default" && id !== user.id) return errJson("无权读取", 403);
  const target = await db.appearance.findUnique({ where: { id } });
  const key = target?.image;
  const mime = target?.mime;
  if (!key || !isProfileBgMime(mime)) return errJson("没有背景图片", 404);
  const opened = await openBackground(key);
  if (!opened) return errJson("没有背景图片", 404);

  const etag = `"${key}"`;
  const headers = {
    ETag: etag,
    // 地址带当前版本号时内容永远不变，可以放心缓存；不带版本号每次都核对
    "Cache-Control": req.nextUrl.searchParams.get("v") === key ? "private, max-age=604800, immutable" : "private, no-cache",
    Vary: "Cookie",
    "X-Content-Type-Options": "nosniff",
  };
  const known = req.headers
    .get("if-none-match")
    ?.split(",")
    .map((t) => t.trim().replace(/^W\//, ""));
  if (known?.includes(etag)) {
    await opened.file.close();
    return new NextResponse(null, { status: 304, headers });
  }
  // 读完、出错或对方断开时，文件句柄随流一起关闭
  const stream = Readable.toWeb(opened.file.createReadStream({ highWaterMark: 256 * 1024 })) as ReadableStream<Uint8Array>;
  return new NextResponse(stream, {
    headers: { ...headers, "Content-Type": mime, "Content-Length": String(opened.size), "Content-Disposition": "inline" },
  });
}

/** 选用预设背景：{ preset: <key> } */
export async function PUT(req: NextRequest, ctx: Ctx) {
  const user = await ownerOf(req, ctx);
  if (user instanceof NextResponse) return user;
  if (Number(req.headers.get("content-length")) > 1024) return errJson("预设参数过长", 413);
  const body = (await req.json().catch(() => null)) as { preset?: unknown } | null;
  if (body?.preset !== "white" && !isProfileBgPreset(body?.preset)) return errJson("没有这个预设背景", 400);
  await replaceAppearance((await ctx.params).id, body.preset);
  return new NextResponse(null, { status: 200 });
}

/** 上传背景图片：请求体就是图片本身，文件名放在 ?name= 里；边收边写盘 */
export async function POST(req: NextRequest, ctx: Ctx) {
  const user = await ownerOf(req, ctx);
  if (user instanceof NextResponse) return user;
  if (Number(req.headers.get("content-length") ?? 0) > PROFILE_BG_MAX_BYTES) return errJson(PROFILE_BG_SIZE_ERROR, 413);
  const declared = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (!isProfileBgMime(declared) || profileBgMimeOfName(req.nextUrl.searchParams.get("name") ?? "") !== declared)
    return errJson(PROFILE_BG_TYPE_ERROR, 400);
  if (!req.body) return errJson("缺少图片", 400);
  try {
    const image = await saveStream(req.body, declared);
    await replaceAppearance((await ctx.params).id, null, image, declared);
    return new NextResponse(null, { status: 200 });
  } catch (e) {
    if (e instanceof ProfileBackgroundError) return errJson(e.message, e.status);
    if (req.signal.aborted) return errJson("上传已取消", 400);
    console.error("[appearance] 上传失败：", e);
    return errJson("上传失败，请稍后重试", 500);
  }
}

/** 清除背景，恢复默认白底 */
export async function DELETE(req: NextRequest, ctx: Ctx) {
  const user = await ownerOf(req, ctx);
  if (user instanceof NextResponse) return user;
  await replaceAppearance((await ctx.params).id, null);
  return new NextResponse(null, { status: 200 });
}
