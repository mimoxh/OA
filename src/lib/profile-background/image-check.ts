import "server-only";
import type { FileHandle } from "node:fs/promises";
import type { ProfileBgMime } from "./model";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 与聊天图片同一上限：再大的画布浏览器也解不开 */
const MAX_SIDE = 20_000;
const WINDOW = 64 * 1024;

/** 只看开头几个字节的快速判断：上传刚开始就能拒绝明显不是图片的内容 */
export function sniffProfileImage(head: Uint8Array): ProfileBgMime | null {
  if (head.length >= 8 && PNG_SIGNATURE.equals(head.subarray(0, 8))) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  return null;
}

/** 按偏移读小段内容，窗口缓冲避免每个数据块都读一次盘 */
function reader(file: FileHandle, size: number) {
  let start = 0;
  let buf = Buffer.alloc(0);
  return async (offset: number, length: number): Promise<Buffer | null> => {
    if (offset < 0 || offset + length > size) return null;
    if (offset < start || offset + length > start + buf.length) {
      const next = Buffer.alloc(Math.min(Math.max(WINDOW, length), size - offset));
      const { bytesRead } = await file.read(next, 0, next.length, offset);
      start = offset;
      buf = next.subarray(0, bytesRead);
      if (bytesRead < length) return null;
    }
    return buf.subarray(offset - start, offset - start + length);
  };
}

const validSides = (w: number, h: number) => w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE;

/** 走一遍文件结构，确认是完整的静态 PNG：IHDR 开头、有像素数据、以 IEND 收尾，且不是 APNG */
async function isStillPng(file: FileHandle, size: number): Promise<boolean> {
  const read = reader(file, size);
  let offset = PNG_SIGNATURE.length;
  let first = true;
  let pixels = false;
  for (;;) {
    const head = await read(offset, 8);
    if (!head) return false;
    const length = head.readUInt32BE(0);
    const type = head.toString("latin1", 4, 8);
    if (first) {
      const ihdr = type === "IHDR" && length === 13 ? await read(offset + 8, 8) : null;
      if (!ihdr || !validSides(ihdr.readUInt32BE(0), ihdr.readUInt32BE(4))) return false;
      first = false;
    } else if (type === "acTL") return false;
    else if (type === "IDAT") pixels ||= length > 0;
    offset += 12 + length;
    if (offset > size) return false;
    if (type === "IEND") return pixels;
  }
}

/** JPEG：逐段走到扫描数据（SOS），途中必须有带尺寸的帧头（SOF） */
async function isJpeg(file: FileHandle, size: number): Promise<boolean> {
  const read = reader(file, size);
  let offset = 2;
  let frame = false;
  for (;;) {
    const marker = await read(offset, 2);
    if (!marker || marker[0] !== 0xff) return false;
    const code = marker[1];
    if (code === 0xff) {
      offset += 1; // 填充字节
      continue;
    }
    const lengthBytes = await read(offset + 2, 2);
    if (!lengthBytes) return false;
    const length = lengthBytes.readUInt16BE(0);
    if (length < 2) return false;
    if (code === 0xda) return frame && offset + 2 + length < size;
    // SOF0–SOF15，去掉 DHT（C4）、JPG（C8）、DAC（CC）
    if (code >= 0xc0 && code <= 0xcf && code !== 0xc4 && code !== 0xc8 && code !== 0xcc) {
      const sides = await read(offset + 5, 4);
      if (!sides || !validSides(sides.readUInt16BE(2), sides.readUInt16BE(0))) return false;
      frame = true;
    }
    offset += 2 + length;
  }
}

/** 落盘后的完整校验：内容要与声明的类型一致，并且结构完整 */
export async function isValidProfileImage(file: FileHandle, size: number, mime: ProfileBgMime): Promise<boolean> {
  const head = Buffer.alloc(8);
  const { bytesRead } = await file.read(head, 0, 8, 0);
  if (sniffProfileImage(head.subarray(0, bytesRead)) !== mime) return false;
  return mime === "image/png" ? isStillPng(file, size) : isJpeg(file, size);
}
