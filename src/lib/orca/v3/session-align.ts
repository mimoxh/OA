/** Orca v3 会话尾部窗口内容指纹对齐（纯函数）。 */
import "server-only";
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


export type TailMessageAlignResult = {
  mode: "append" | "overlap" | "replace_tail" | "contained" | "tools_only" | "gap";
  storedAnchorIdx: number | null;
  incomingAnchorIdx: number | null;
};

function messageIndexes(entries: readonly { kind: string }[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < entries.length; i++) if (entries[i].kind === "message") out.push(i);
  return out;
}

function messageRunMatches(
  stored: readonly { kind: string; hash: string }[],
  sm: readonly number[],
  smStart: number,
  incoming: readonly { kind: string; hash: string }[],
  im: readonly number[],
  imStart: number,
  len: number,
): boolean {
  for (let i = 0; i < len; i++) {
    if (stored[sm[smStart + i]].hash !== incoming[im[imStart + i]].hash) return false;
  }
  return true;
}

/**
 * 仅以 message 作为稳定锚点 align limited tail window；tool_group 是会随窗口头部切割而变化的派生聚合，绝不参与锚定。
 * 返回的 anchor 下标是原始 entries 数组下标，不是 message-only 下标。
 */
export function alignTailWindowByMessages(
  stored: readonly { kind: string; hash: string }[],
  incoming: readonly { kind: string; hash: string }[],
): TailMessageAlignResult {
  const none = { storedAnchorIdx: null, incomingAnchorIdx: null };
  if (incoming.length === 0) return { mode: "contained", ...none };
  if (stored.length === 0) return { mode: "append", ...none };
  const sm = messageIndexes(stored);
  const im = messageIndexes(incoming);
  if (im.length === 0) return { mode: "tools_only", ...none };
  if (sm.length === 0) return { mode: "append", ...none };

  if (im.length <= sm.length) {
    let endAligned: number | null = null;
    let containedAt: number | null = null;
    for (let start = 0; start + im.length <= sm.length; start++) {
      if (!messageRunMatches(stored, sm, start, incoming, im, 0, im.length)) continue;
      containedAt = start;
      if (start + im.length === sm.length) endAligned = start;
    }
    if (endAligned !== null) {
      return { mode: "overlap", storedAnchorIdx: sm[endAligned], incomingAnchorIdx: im[0] };
    }
    if (containedAt !== null) return { mode: "contained", ...none };
  }

  for (let k = im.length - 1; k >= 1; k--) {
    for (const tailSkip of [0, 1, 2]) {
      const start = sm.length - tailSkip - k;
      if (start < 0) continue;
      if (!messageRunMatches(stored, sm, start, incoming, im, 0, k)) continue;
      return {
        mode: tailSkip > 0 ? "replace_tail" : "overlap",
        storedAnchorIdx: sm[start],
        incomingAnchorIdx: im[0],
      };
    }
  }
  return { mode: "gap", ...none };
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
