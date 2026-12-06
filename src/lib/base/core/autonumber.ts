/** 自动编号字段的纯逻辑与序号分配（只有类型引用 DbClient，不依赖 next/*） */
import type { DbClient } from "@/lib/db";
import type { AutonumberFieldConfig } from "./types";

/** 序号所在分段的完整前缀：独立序列为 cfg.prefix；按关联行分段时为 cfg.prefix + 关联行前缀（没有关联行用 emptyPrefix）+ "-" */
export function autonumberPrefix(cfg: AutonumberFieldConfig | undefined, scopePrefix?: string | null): string {
  const base = cfg?.prefix ?? "";
  if (!cfg?.scope) return base;
  const s = (scopePrefix ?? "").trim() || cfg.scope.emptyPrefix;
  return base + s + (s && !s.endsWith("-") ? "-" : "");
}

export function formatAutonumber(cfg: AutonumberFieldConfig | undefined, seq: number, scopePrefix?: string | null): string {
  return autonumberPrefix(cfg, scopePrefix) + String(seq).padStart(cfg?.width ?? 0, "0");
}

/** 从已有编号里取出序号；前缀不符或不是纯数字时返回 null */
export function parseAutonumber(value: unknown, fullPrefix: string): number | null {
  if (typeof value !== "string" || !value.startsWith(fullPrefix)) return null;
  const rest = value.slice(fullPrefix.length);
  if (!/^\d+$/.test(rest)) return null;
  const n = Number(rest);
  return Number.isSafeInteger(n) ? n : null;
}

export function maxAutonumber(values: Iterable<unknown>, fullPrefix: string): number {
  let max = 0;
  for (const value of values) {
    const n = parseAutonumber(value, fullPrefix);
    if (n !== null && n > max) max = n;
  }
  return max;
}

export function autonumberSequenceKey(tableKey: string, fieldId: string, fullPrefix?: string): string {
  return `base:autonumber:${tableKey}:${fieldId}${fullPrefix === undefined ? "" : `:${fullPrefix}`}`;
}

/** 预留 count 个连续序号并返回第一个；首次使用可用 seed 回填已有最大值，避免换库 / 清序列后重号 */
export async function allocateAutonumbers(
  client: Pick<DbClient, "sequence">,
  key: string,
  count: number,
  seed?: () => Promise<number>,
): Promise<number> {
  const existing = await client.sequence.findUnique({ where: { key } });
  const base = existing ? 0 : seed ? await seed() : 0;
  const result = await client.sequence.upsert({
    where: { key },
    create: { key, value: base + count },
    update: { value: { increment: count } },
  });
  return result.value - count + 1;
}
