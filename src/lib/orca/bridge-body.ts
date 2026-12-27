import "server-only";
import { OrcaPluginError } from "./guard";

/** 桥节点回报指令（complete / progress / fail / claim）的请求体上限 */
export const MAX_BRIDGE_COMMAND_BYTES = 1024 * 1024;

/**
 * 流式读取桥节点的请求体：声明的 Content-Length 或实际读到的字节数超过 max 时停止读取，
 * 抛出 413 payload_too_large（`label` 用在提示里，如「同步请求体」），不处理也不写数据。
 */
export async function readLimitedBody(req: Request, max: number, label: string): Promise<string> {
  const tooLarge = () => new OrcaPluginError(413, "payload_too_large", `${label}超过 ${Math.round(max / (1024 * 1024))} MB 上限`);
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 读取并解析桥任务读写路由的 JSON 对象请求体；坏 JSON / 非对象一律 400 invalid_json。 */
export async function readBridgeJson(req: Request, label: string): Promise<Record<string, unknown>> {
  const raw = await readLimitedBody(req, MAX_BRIDGE_COMMAND_BYTES, label);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new OrcaPluginError(400, "invalid_json", `${label}不是合法的 JSON 对象`);
  }
}
