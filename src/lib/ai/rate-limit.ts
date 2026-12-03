/**
 * 进程内固定窗口限流（单实例足够；多实例部署时每个实例各自计数，上限按实例数放大）。
 */
type Bucket = { start: number; count: number };
const buckets = new Map<string, Bucket>();
const MAX_KEYS = 10_000;

/** 记一次请求；超出上限返回 true */
export function hitRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const b = buckets.get(key);
  if (!b || now - b.start >= windowMs) {
    if (buckets.size >= MAX_KEYS) {
      for (const [k, v] of buckets) if (now - v.start >= windowMs) buckets.delete(k);
      if (buckets.size >= MAX_KEYS) buckets.clear();
    }
    buckets.set(key, { start: now, count: 1 });
    return limit < 1;
  }
  b.count++;
  return b.count > limit;
}

export function resetRateLimits() {
  buckets.clear();
}
