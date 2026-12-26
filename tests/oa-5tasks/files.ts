// 附件验收用的样例文件与聊天文件构造。文件都写进临时目录，不碰开发机的 storage/。
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { db } from "@/lib/db";
import { sendAttachmentMessage } from "@/lib/im/service";
import { getStorage, makeStorageKey } from "@/lib/storage";

export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
export const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
export const MD = Buffer.from("# 调研结论\n\n先做附件，再做视图。\n", "utf8");

/** 任务附件与聊天附件的存储都指向临时目录；返回目录里现有的任务文件名与清理函数 */
export function tempStorage() {
  const dir = mkdtempSync(path.join(tmpdir(), "oa-5tasks-"));
  process.env.ATTACHMENT_DIR = path.join(dir, "attachments");
  process.env.STORAGE_LOCAL_DIR = path.join(dir, "im-uploads");
  delete process.env.STORAGE_DRIVER;
  delete process.env.S3_BUCKET;
  const resetStorage = () => ((globalThis as { __oaStorage?: unknown }).__oaStorage = undefined);
  resetStorage();
  return {
    taskFiles: () => {
      try {
        return readdirSync(path.join(dir, "attachments", "task-files")).sort();
      } catch {
        return [];
      }
    },
    cleanup: () => {
      resetStorage();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 实时推送的接收端：事件照发，不连真实的 realtime 服务。返回关闭函数 */
export async function startRealtimeSink(): Promise<() => Promise<void>> {
  const server = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
}

const mimeOf = (name: string) => (name.endsWith(".png") ? "image/png" : name.endsWith(".pdf") ? "application/pdf" : "text/markdown");

/** 会话里已上传的附件（POST /api/im/upload 落库后的样子） */
export async function chatAttachment(conversationId: string, uploaderId: string, filename: string, bytes: Buffer) {
  const key = makeStorageKey("im", filename);
  await getStorage().put(key, bytes, mimeOf(filename));
  return db.attachment.create({ data: { key, filename, mimeType: mimeOf(filename), size: bytes.byteLength, uploaderId, conversationId } });
}

/** senderId 在会话里发出一条图片 / 文件消息 */
export async function sendChatFile(conversationId: string, senderId: string, filename: string, bytes: Buffer) {
  const attachment = await chatAttachment(conversationId, senderId, filename, bytes);
  const { dto } = await sendAttachmentMessage(db, { conversationId, senderId, attachmentId: attachment.id });
  return { attachmentId: attachment.id, messageId: dto.id, conversationId };
}
