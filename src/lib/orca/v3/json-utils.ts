export function parseJsonArray(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}

export function jsonShas(rows: unknown[], key = "sha"): string[] {
  return rows
    .map((v) => (v && typeof v === "object" ? String((v as Record<string, unknown>)[key] ?? "") : String(v ?? "")))
    .filter(Boolean);
}

export function recentCommitShas(raw: string | null | undefined): string[] {
  return jsonShas(parseJsonArray(raw), "sha");
}
