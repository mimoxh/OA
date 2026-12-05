import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DbClient } from "@/lib/db";
import { attachmentDir } from "./attachments";
import { FILE_KEY_RE } from "./upload-formats";

/** 上传原文件统一放在 ATTACHMENT_DIR/docs-files/<随机 UUID>（与 NAS 数据卷一起持久化） */
export function docFilesDir() {
  return path.join(attachmentDir(), "docs-files");
}

/** 存储键只能是服务端生成的 UUID：杜绝路径穿越 */
export function docFilePath(key: string) {
  if (!FILE_KEY_RE.test(key)) throw new Error("非法的文件存储键");
  return path.join(docFilesDir(), key);
}

export async function writeDocFile(bytes: Uint8Array) {
  const key = randomUUID();
  const dir = docFilesDir();
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${key}.tmp-${randomUUID()}`);
  await writeFile(tmp, bytes);
  await rename(tmp, docFilePath(key));
  return { key, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export async function removeDocFile(key: string) {
  if (FILE_KEY_RE.test(key)) await unlink(docFilePath(key)).catch(() => {});
}

/** 文件文档（含历史版本）引用的全部存储键 */
export function collectFileKeys(contents: (string | null | undefined)[]): string[] {
  const keys = new Set<string>();
  for (const c of contents) {
    if (!c || !c.includes('"oa-file"')) continue;
    try {
      const v = JSON.parse(c) as { type?: string; key?: string };
      if (v?.type === "oa-file" && typeof v.key === "string" && FILE_KEY_RE.test(v.key)) keys.add(v.key);
    } catch {}
  }
  return [...keys];
}

/** 找出一批文档（当前内容 + 历史版本）引用的存储键，供彻底删除后清理磁盘 */
export async function fileKeysOfDocs(client: DbClient, ids: string[]) {
  if (!ids.length) return [];
  const [docs, versions] = await Promise.all([
    client.document.findMany({ where: { id: { in: ids }, kind: "file" }, select: { content: true } }),
    client.documentVersion.findMany({ where: { documentId: { in: ids }, document: { kind: "file" } }, select: { content: true } }),
  ]);
  return collectFileKeys([...docs.map((d) => d.content), ...versions.map((v) => v.content)]);
}

/** 删除已不再被任何文档或历史版本引用的文件（彻底删除 / 删除空间之后调用） */
export async function cleanupDocFiles(client: DbClient, keys: string[]) {
  let removed = 0;
  for (const key of keys) {
    if (!FILE_KEY_RE.test(key)) continue;
    const needle = `"key":"${key}"`;
    const [d, v] = await Promise.all([
      client.document.count({ where: { content: { contains: needle } } }),
      client.documentVersion.count({ where: { content: { contains: needle } } }),
    ]);
    if (d || v) continue;
    await removeDocFile(key);
    removed += 1;
  }
  return removed;
}
