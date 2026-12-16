// URL 解析加上限验收套件的共用工具（规格：.scratch/url-hardening/spec.md，工单：.scratch/url-hardening/issues/）。
// 工单还没实现的行为是真实断言，标 { todo: "#NN …" }，pnpm test 保持绿；实现一张工单时先删掉它的 todo（变红），再让它通过。
import assert from "node:assert/strict";

/** 600 个非 ASCII 标签：1200 个 UTF-16 单元，超过 1024 的主机上限 */
export const LONG_LABELS = "例.".repeat(600);
/** 超长主机名，以公网后缀结尾 */
export const LONG_HOST = `${LONG_LABELS}example.com`;
/** URL 构造参数里出现这一段（520 个标签 = 1040 个单元）就说明超长主机名进了解析器 */
const OVERLONG_MARKER = "例.".repeat(520);
/** 同上，用于只能是 latin1 的场合（响应头）：é 组成的超长主机名 */
export const OVERLONG_LATIN1_MARKER = "é.".repeat(520);

/** 共用的有上限解析模块（工单 #01）的接口；模块还不存在时按名字查找，验收测试先提交也不影响类型检查 */
export type BoundedUrlApi = {
  MAX_URL_HOST_CHARS: number;
  MAX_URL_CHARS: number;
  parseUrlBounded(input: string, base?: string | URL, opts?: { maxChars?: number }): URL | null;
  urlHostnameBounded(input: string, base?: string | URL): string | null;
};

const BOUNDED_URL_MODULE = "@/lib/url/bounded";

export async function loadBoundedUrl(): Promise<BoundedUrlApi> {
  let mod: Partial<BoundedUrlApi> = {};
  try {
    mod = (await import(BOUNDED_URL_MODULE)) as Partial<BoundedUrlApi>;
  } catch {
    mod = {};
  }
  assert.equal(typeof mod.parseUrlBounded, "function", "共用模块应导出 parseUrlBounded");
  assert.equal(typeof mod.urlHostnameBounded, "function", "共用模块应导出 urlHostnameBounded");
  assert.equal(typeof mod.MAX_URL_HOST_CHARS, "number", "共用模块应导出 MAX_URL_HOST_CHARS");
  assert.equal(typeof mod.MAX_URL_CHARS, "number", "共用模块应导出 MAX_URL_CHARS");
  return mod as BoundedUrlApi;
}

/** 记录 fn 执行期间每次构造 URL 的参数（临时替换 globalThis.URL，结束后还原） */
export async function urlInputsDuring(fn: () => unknown): Promise<string[]> {
  const RealURL = globalThis.URL;
  const inputs: string[] = [];
  class RecordingURL extends RealURL {
    constructor(input: string | URL, base?: string | URL) {
      inputs.push(String(input));
      if (base !== undefined) inputs.push(String(base));
      super(input, base);
    }
  }
  globalThis.URL = RecordingURL as typeof URL;
  try {
    await fn();
  } finally {
    globalThis.URL = RealURL;
  }
  return inputs;
}

/** 断言 URL 解析器没有收到超长主机名 */
export function assertParserNeverSawLongHost(inputs: readonly string[], where: string, marker = OVERLONG_MARKER): void {
  const hit = inputs.find((s) => s.includes(marker));
  assert.equal(hit, undefined, `${where}：URL 解析器收到了超长主机名（输入长度 ${hit?.length ?? 0}）`);
}
