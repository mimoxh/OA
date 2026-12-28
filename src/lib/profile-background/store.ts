import "server-only";
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { DbClient } from "@/lib/db";
import { attachmentDir } from "@/lib/docs/attachments";
import { isValidProfileImage, sniffProfileImage } from "./image-check";
import {
  PROFILE_BG_KEY_RE,
  PROFILE_BG_MAX_BYTES,
  PROFILE_BG_SIZE_ERROR,
  PROFILE_BG_TYPE_ERROR,
  profileBackgroundOf,
  type ProfileBackground,
  type ProfileBgMime,
  type ProfileBgPreset,
} from "./model";

const PART_SUFFIX = ".part";
/** 进程中途退出留下的半截文件，超过这个时间就清掉 */
const STALE_PART_MS = 6 * 60 * 60 * 1000;

export class ProfileBackgroundError extends Error {
  constructor(readonly status: 400 | 413, message: string) {
    super(message);
  }
}

/** 背景图片与文档附件同在 ATTACHMENT_DIR 数据卷，随它一起备份 */
const backgroundDir = () => path.join(attachmentDir(), "profile-backgrounds");

/** 键只能是服务端生成的 UUID，杜绝路径穿越 */
function backgroundPath(key: string): string | null {
  return PROFILE_BG_KEY_RE.test(key) ? path.join(backgroundDir(), key) : null;
}

const removeFile = (file: string) => unlink(file).catch(() => {});

async function sweepStaleParts(dir: string) {
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.endsWith(PART_SUFFIX)) continue;
    const file = path.join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info && Date.now() - info.mtimeMs > STALE_PART_MS) await removeFile(file);
  }
}

/** 边收边写盘，不把图片放进内存；超过上限立刻停手，校验不过不留文件。返回文件键 */
export async function saveStream(body: ReadableStream<Uint8Array>, mime: ProfileBgMime): Promise<string> {
  const dir = backgroundDir();
  await mkdir(dir, { recursive: true });
  await sweepStaleParts(dir);
  const key = randomUUID();
  const target = path.join(dir, key);
  const part = target + PART_SUFFIX;
  const stream = body.getReader();
  const file = await open(part, "wx+");
  let saved = false;
  try {
    let size = 0;
    let head = Buffer.alloc(0);
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      if (size + value.byteLength > PROFILE_BG_MAX_BYTES) throw new ProfileBackgroundError(413, PROFILE_BG_SIZE_ERROR);
      if (head.length < 8) {
        head = Buffer.concat([head, value.subarray(0, 8 - head.length)]);
        if (head.length >= 8 && sniffProfileImage(head) !== mime) throw new ProfileBackgroundError(400, PROFILE_BG_TYPE_ERROR);
      }
      for (let off = 0; off < value.byteLength; ) off += (await file.write(value, off, value.byteLength - off, size + off)).bytesWritten;
      size += value.byteLength;
    }
    if (!(await isValidProfileImage(file, size, mime))) throw new ProfileBackgroundError(400, `图片已损坏或不是静态图片，${PROFILE_BG_TYPE_ERROR}`);
    await file.sync();
    saved = true;
  } finally {
    await file.close();
    if (!saved) {
      void stream.cancel().catch(() => {});
      await removeFile(part);
    }
  }
  await rename(part, target);
  return key;
}

const CLEARED = { profileBgType: null, profileBgValue: null, profileBgMime: null };
type Columns = { profileBgType: string | null; profileBgValue: string | null; profileBgMime: string | null };

/** 改库成功后再删旧图：任何一步失败，页面看到的都是完整的旧背景或新背景 */
async function replaceBackground(client: DbClient, userId: string, data: Columns): Promise<ProfileBackground> {
  const old = await client.$transaction(async (tx) => {
    const row = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { profileBgType: true, profileBgValue: true } });
    await tx.user.update({ where: { id: userId }, data });
    return row;
  });
  const file = old.profileBgType === "image" && old.profileBgValue ? backgroundPath(old.profileBgValue) : null;
  if (file) await removeFile(file);
  return profileBackgroundOf({ id: userId, ...data });
}

export const setPresetBackground = (client: DbClient, userId: string, key: ProfileBgPreset) =>
  replaceBackground(client, userId, { profileBgType: "preset", profileBgValue: key, profileBgMime: null });

export const clearBackground = (client: DbClient, userId: string) => replaceBackground(client, userId, CLEARED);

export async function setImageBackground(client: DbClient, userId: string, body: ReadableStream<Uint8Array>, mime: ProfileBgMime): Promise<ProfileBackground> {
  const key = await saveStream(body, mime);
  try {
    return await replaceBackground(client, userId, { profileBgType: "image", profileBgValue: key, profileBgMime: mime });
  } catch (e) {
    await removeFile(path.join(backgroundDir(), key));
    throw e;
  }
}

/** 打开某个背景图片；键不合法或文件不在返回 null */
export async function openBackground(key: string) {
  const target = backgroundPath(key);
  if (!target) return null;
  const file = await open(target, "r").catch(() => null);
  if (!file) return null;
  return { file, size: (await file.stat()).size };
}

export async function discardImage(key: string | null) {
  const file = key && backgroundPath(key);
  if (file) await removeFile(file);
}
