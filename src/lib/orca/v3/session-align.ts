/** Orca v3 会话尾部窗口内容指纹对齐（纯函数）。 */
import { createHash } from "node:crypto";

export type TailAlignResult = {
  mode: "append" | "overlap" | "contained" | "gap" | "replace_tail";
  overlap: number;
  appendFrom: number;
  replaceStoredFrom: number | null;
  insertGap: boolean;
};

/** 内容指纹不包含 seq / 窗口序号；换行归一并去掉行尾空白。 */
export function contentFingerprint(kind: string, role: string, content: string): string {
  const normalized = content.replace(/\r\n/g, "\n").trimEnd();
  return createHash("sha256").update(`${kind}\n${role}\n${normalized}`, "utf8").digest("hex").slice(0, 32);
}

function equalRun(a: readonly string[], aStart: number, b: readonly string[], bStart: number, len: number): boolean {
  for (let i = 0; i < len; i++) if (a[aStart + i] !== b[bStart + i]) return false;
  return true;
}

function containedRun(stored: readonly string[], incoming: readonly string[]): boolean {
  if (incoming.length === 0) return true;
  if (incoming.length > stored.length) return false;
  outer: for (let start = 0; start + incoming.length <= stored.length; start++) {
    for (let i = 0; i < incoming.length; i++) {
      if (stored[start + i] !== incoming[i]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * 对齐 limited tail window。允许库存末尾 0..2 条处于流式重写中；
 * replaceStoredFrom 是库存数组下标（不是 seq），由调用方映射到自己的 seq 空间。
 */
export function alignTailWindow(
  storedHashes: readonly string[],
  incomingHashes: readonly string[],
  opts: { maxStreamingTail?: number } = {},
): TailAlignResult {
  if (incomingHashes.length === 0) {
    return { mode: "contained", overlap: 0, appendFrom: 0, replaceStoredFrom: null, insertGap: false };
  }
  if (storedHashes.length === 0) {
    return { mode: "append", overlap: 0, appendFrom: 0, replaceStoredFrom: null, insertGap: false };
  }

  const maxSkip = Math.min(opts.maxStreamingTail ?? 2, 2);
  let best: { len: number; tailSkip: number; endIdx: number } | null = null;
  for (const tailSkip of [0, 1, 2].filter((x) => x <= maxSkip)) {
    const endIdx = storedHashes.length - tailSkip;
    if (endIdx <= 0) continue;
    const maxL = Math.min(endIdx, incomingHashes.length);
    for (let len = maxL; len >= 1; len--) {
      if (best && len <= best.len) break;
      if (!equalRun(storedHashes, endIdx - len, incomingHashes, 0, len)) continue;
      best = { len, tailSkip, endIdx };
      break;
    }
  }
  if (best) {
    return {
      mode: best.tailSkip > 0 ? "replace_tail" : "overlap",
      overlap: best.len,
      appendFrom: best.len,
      replaceStoredFrom: best.tailSkip > 0 ? best.endIdx : null,
      insertGap: false,
    };
  }

  if (containedRun(storedHashes, incomingHashes)) {
    return { mode: "contained", overlap: incomingHashes.length, appendFrom: incomingHashes.length, replaceStoredFrom: null, insertGap: false };
  }

  return { mode: "gap", overlap: 0, appendFrom: 0, replaceStoredFrom: null, insertGap: true };
}
