/**
 * 任务附件入库前的扫描钩子（病毒、敏感内容等）。默认没有扫描器，一律放行；要接入时在服务启动处（如 instrumentation.ts）注册一个，
 * 正式上传与暂存上传都会在落盘前先过一遍，上传入口不用改。超时由扫描器自己控制。
 */
import "server-only";

export type AttachmentScanFile = { fileName: string; mimeType: string; bytes: Uint8Array; actorId: string };
export type AttachmentScanResult = { ok: true } | { ok: false; reason: string };
export type AttachmentScanner = (file: AttachmentScanFile) => Promise<AttachmentScanResult>;

// 注册表放在 globalThis：同一个模块可能被打进多个服务端包，模块级变量会各有一份
const g = globalThis as unknown as { __oaAttachmentScanners?: Set<AttachmentScanner> };
const scanners = (g.__oaAttachmentScanners ??= new Set<AttachmentScanner>());

/** 注册一个扫描器，返回取消注册的函数 */
export function registerAttachmentScanner(scanner: AttachmentScanner): () => void {
  scanners.add(scanner);
  return () => void scanners.delete(scanner);
}

/** 依次执行全部扫描器，任一不通过即拒绝。扫描器自己出错也按不通过处理：不放行没扫过的文件 */
export async function scanAttachment(file: AttachmentScanFile): Promise<AttachmentScanResult> {
  for (const scan of scanners) {
    try {
      const result = await scan(file);
      if (!result.ok) return result;
    } catch (e) {
      console.error("[pms] 附件扫描器出错", e);
      return { ok: false, reason: "检查服务暂时不可用，请稍后再试" };
    }
  }
  return { ok: true };
}
