export type SearchParamsRecord = Record<string, string | string[] | undefined>;

export function str(v: string | string[] | undefined): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v[0] ?? "";
  return "";
}

export function pageNum(v: string | string[] | undefined): number {
  const n = Number.parseInt(str(v), 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}
