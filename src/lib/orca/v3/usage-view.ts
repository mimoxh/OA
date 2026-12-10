/**
 * Orca v4 AI 提供商用量聚合与跨主机去重服务（仅 orca:admin 可见，零邮箱 / 账号 ID 泄露）。
 *
 * 要点：
 * - 过滤存量 Bridge 3.2.0 上报的 6 条非提供商垃圾行（...Target / ...Accounts / ...Configured 或无 status 且无百分比）；
 * - 同一提供商下按 accountKey 合并同一账号；老数据无 accountKey 时按相同 sessionResetsAt + weeklyResetsAt 合并；
 * - 合并时取最新 updatedAt 行并记录上报主机列表，超过 15 分钟标记 stale；
 * - 输出 peak、providers、unavailable，严禁出现任何邮箱、账号 ID 或凭据。
 */
import type { DbClient } from "@/lib/db";
import { assertOrcaAdmin, assertOrcaPluginEnabled, type OrcaActor } from "../guard";
import { cleanRequired } from "./access";

export type UsageWindowDTO = {
  kind: "session" | "weekly" | "monthly";
  usedPercent: number;
  resetsAt: string | null;
};

export type UsageBucketDTO = {
  name: string;
  usedPercent: number;
  resetsAt: string | null;
};

export type UsageAccountDTO = {
  key: string;
  planType: string | null;
  hosts: string[];
  windows: UsageWindowDTO[];
  buckets: UsageBucketDTO[];
  updatedAt: string | null;
  stale: boolean;
};

export type UsageProviderDTO = {
  provider: string;
  label: string;
  peakPercent: number;
  accounts: UsageAccountDTO[];
};

export type UsageUnavailableDTO = {
  provider: string;
  label: string;
  reason: "not_signed_in" | "error" | "no_data";
};

export type OrcaUsageDTO = {
  generatedAt: string;
  peak: { provider: string; label: string; window: string; usedPercent: number } | null;
  providers: UsageProviderDTO[];
  unavailable: UsageUnavailableDTO[];
};

const STALE_THRESHOLD_MS = 15 * 60_000;

const PROVIDER_ALIASES: Record<string, string> = {
  opencodego: "opencode-go",
  "opencode-go": "opencode-go",
};

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "opencode-go": "OpenCode Go",
  kimi: "Kimi",
  minimax: "MiniMax",
  grok: "Grok",
  antigravity: "Antigravity",
  cursor: "Cursor",
  copilot: "GitHub Copilot",
  zcode: "ZCode",
  muse: "Muse",
  deepseek: "DeepSeek",
};

function canonicalProviderId(raw: string): string {
  const trimmed = raw.trim();
  const kebab = trimmed.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  const lower = trimmed.toLowerCase();
  return PROVIDER_ALIASES[lower] ?? PROVIDER_ALIASES[kebab] ?? kebab;
}

function providerLabel(canonical: string): string {
  if (PROVIDER_LABELS[canonical]) return PROVIDER_LABELS[canonical];
  return canonical
    .split(/[-_]+/)
    .filter(Boolean)
    .map((s) => s[0].toUpperCase() + s.slice(1))
    .join(" ");
}

function isoOrNull(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const d = new Date(typeof raw === "number" ? raw : String(raw));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function numOrNull(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(100, Math.round(raw * 10) / 10));
}

function parseUsageArray(raw: string | null | undefined): Record<string, unknown>[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x));
  } catch {
    return [];
  }
}

function isGarbageUsageRow(row: Record<string, unknown>): boolean {
  const rawProvider = typeof row.provider === "string" ? row.provider.trim() : "";
  if (!rawProvider) return true;
  if (/(?:Target|Accounts|Configured)$/i.test(rawProvider)) return true;
  const hasStatus = row.status === "ok" || row.status === "unavailable";
  const hasAnyPercent =
    numOrNull(row.sessionPercent) !== null ||
    numOrNull(row.weeklyPercent) !== null ||
    numOrNull(row.monthlyPercent) !== null ||
    (Array.isArray(row.buckets) && row.buckets.some((b) => b && typeof b === "object" && typeof (b as { usedPercent?: unknown }).usedPercent === "number"));
  // 既没有合法 status 也没有任何百分比：大概率是 Bridge 3.2.0 上传的非提供商对象
  if (!hasStatus && !hasAnyPercent) return true;
  return false;
}

type NormalizedRow = {
  provider: string;
  hostName: string;
  instanceId: string;
  status: "ok" | "unavailable";
  errorKind: "auth" | "network" | "unknown" | null;
  planType: string | null;
  accountKey: string | null;
  sessionPercent: number | null;
  sessionResetsAt: string | null;
  weeklyPercent: number | null;
  weeklyResetsAt: string | null;
  monthlyPercent: number | null;
  monthlyResetsAt: string | null;
  buckets: UsageBucketDTO[];
  updatedAt: Date | null;
  hasData: boolean;
};

/** 纯聚合函数（便于单元测试与服务端复用）。 */
export function aggregateUsageFromInstances(
  instances: readonly {
    id: string;
    name: string;
    usageJson: string | null;
    lastInventoryAt: Date | null;
    lastHeartbeatAt: Date | null;
  }[],
  now = new Date(),
): OrcaUsageDTO {
  const rowsByProvider = new Map<string, NormalizedRow[]>();

  for (const inst of instances) {
    const hostName = cleanRequired(inst.name);
    const fallbackUpdatedAt = inst.lastInventoryAt ?? inst.lastHeartbeatAt ?? null;
    const rawRows = parseUsageArray(inst.usageJson);
    for (const raw of rawRows) {
      if (isGarbageUsageRow(raw)) continue;
      const provider = canonicalProviderId(String(raw.provider));
      const sessionPercent = numOrNull(raw.sessionPercent);
      const weeklyPercent = numOrNull(raw.weeklyPercent);
      const monthlyPercent = numOrNull(raw.monthlyPercent);
      const sessionResetsAt = isoOrNull(raw.sessionResetsAt);
      const weeklyResetsAt = isoOrNull(raw.weeklyResetsAt);
      const monthlyResetsAt = isoOrNull(raw.monthlyResetsAt);
      const buckets: UsageBucketDTO[] = Array.isArray(raw.buckets)
        ? raw.buckets
            .filter((b): b is Record<string, unknown> => !!b && typeof b === "object" && !Array.isArray(b) && numOrNull((b as Record<string, unknown>).usedPercent) !== null)
            .slice(0, 8)
            .map((b) => ({
              name: cleanRequired(String(b.name || b.group || "bucket")).slice(0, 120),
              usedPercent: numOrNull(b.usedPercent)!,
              resetsAt: isoOrNull(b.resetsAt),
            }))
        : [];
      const hasData =
        raw.status !== "unavailable" &&
        (sessionPercent !== null || weeklyPercent !== null || monthlyPercent !== null || buckets.length > 0);
      const status: "ok" | "unavailable" =
        raw.status === "ok" || raw.status === "unavailable"
          ? raw.status
          : hasData
            ? "ok"
            : "unavailable";
      const errorKind =
        raw.errorKind === "auth" || raw.errorKind === "network" || raw.errorKind === "unknown"
          ? raw.errorKind
          : null;
      const accountKey =
        typeof raw.accountKey === "string" && /^[a-f0-9]{6,64}$/i.test(raw.accountKey.trim())
          ? raw.accountKey.trim().toLowerCase()
          : null;
      const planType =
        typeof raw.planType === "string" && raw.planType.trim()
          ? cleanRequired(raw.planType.trim()).slice(0, 80)
          : null;
      const rowUpdatedIso = isoOrNull(raw.updatedAt);
      const updatedAt = rowUpdatedIso ? new Date(rowUpdatedIso) : fallbackUpdatedAt;

      const list = rowsByProvider.get(provider) ?? [];
      list.push({
        provider,
        hostName,
        instanceId: inst.id,
        status,
        errorKind,
        planType,
        accountKey,
        sessionPercent,
        sessionResetsAt,
        weeklyPercent,
        weeklyResetsAt,
        monthlyPercent,
        monthlyResetsAt,
        buckets,
        updatedAt,
        hasData,
      });
      rowsByProvider.set(provider, list);
    }
  }

  const providers: UsageProviderDTO[] = [];
  const unavailable: UsageUnavailableDTO[] = [];
  let globalPeak: OrcaUsageDTO["peak"] = null;

  for (const [provider, rows] of rowsByProvider.entries()) {
    const label = providerLabel(provider);
    const activeRows = rows.filter((r) => r.hasData);

    if (activeRows.length === 0) {
      const hasAuthErr = rows.some((r) => r.errorKind === "auth");
      const hasOtherErr = rows.some((r) => r.errorKind === "network" || r.errorKind === "unknown");
      unavailable.push({
        provider,
        label,
        reason: hasAuthErr ? "not_signed_in" : hasOtherErr ? "error" : "no_data",
      });
      continue;
    }

    // 同提供商下按 accountKey 合并；无 accountKey 的旧 Bridge（3.2.0）行若与某唯一 accountKey 的
    // 非空 sessionResetsAt + weeklyResetsAt 精确相同，自动归并入该账号行并累计主机数。
    const resetPairOf = (r: NormalizedRow): string | null =>
      r.sessionResetsAt && r.weeklyResetsAt ? `${r.sessionResetsAt}|${r.weeklyResetsAt}` : null;
    const acctKeysByResetPair = new Map<string, Set<string>>();
    for (const r of activeRows) {
      if (!r.accountKey) continue;
      const pair = resetPairOf(r);
      if (!pair) continue;
      let set = acctKeysByResetPair.get(pair);
      if (!set) {
        set = new Set<string>();
        acctKeysByResetPair.set(pair, set);
      }
      set.add(r.accountKey);
    }

    const groups = new Map<string, { rows: NormalizedRow[]; hosts: Set<string>; latest: NormalizedRow }>();
    for (const r of activeRows) {
      let resolvedAccountKey = r.accountKey;
      if (!resolvedAccountKey) {
        const pair = resetPairOf(r);
        const candidates = pair ? acctKeysByResetPair.get(pair) : undefined;
        if (candidates && candidates.size === 1) {
          resolvedAccountKey = [...candidates][0];
        }
      }
      const dedupeKey = resolvedAccountKey
        ? `acct:${resolvedAccountKey}`
        : r.sessionResetsAt || r.weeklyResetsAt
          ? `resets:${r.sessionResetsAt ?? ""}|${r.weeklyResetsAt ?? ""}`
          : `inst:${r.instanceId}`;
      const existing = groups.get(dedupeKey);
      if (!existing) {
        groups.set(dedupeKey, { rows: [r], hosts: new Set([r.hostName]), latest: r });
      } else {
        existing.rows.push(r);
        existing.hosts.add(r.hostName);
        const curTs = existing.latest.updatedAt?.getTime() ?? 0;
        const newTs = r.updatedAt?.getTime() ?? 0;
        if (newTs >= curTs) existing.latest = r;
      }
    }

    let providerPeak = 0;
    const accounts: UsageAccountDTO[] = [];
    let idx = 0;
    for (const group of groups.values()) {
      idx++;
      const latest = group.latest;
      const windows: UsageWindowDTO[] = [];
      if (latest.sessionPercent !== null) {
        windows.push({ kind: "session", usedPercent: latest.sessionPercent, resetsAt: latest.sessionResetsAt });
      }
      if (latest.weeklyPercent !== null) {
        windows.push({ kind: "weekly", usedPercent: latest.weeklyPercent, resetsAt: latest.weeklyResetsAt });
      }
      if (latest.monthlyPercent !== null) {
        windows.push({ kind: "monthly", usedPercent: latest.monthlyPercent, resetsAt: latest.monthlyResetsAt });
      }

      for (const w of windows) {
        if (w.usedPercent > providerPeak) providerPeak = w.usedPercent;
        if (!globalPeak || w.usedPercent > globalPeak.usedPercent) {
          globalPeak = { provider, label, window: w.kind, usedPercent: w.usedPercent };
        }
      }
      for (const b of latest.buckets) {
        if (b.usedPercent > providerPeak) providerPeak = b.usedPercent;
        if (!globalPeak || b.usedPercent > globalPeak.usedPercent) {
          globalPeak = { provider, label, window: b.name, usedPercent: b.usedPercent };
        }
      }

      const stale = !latest.updatedAt || now.getTime() - latest.updatedAt.getTime() > STALE_THRESHOLD_MS;
      const planType = latest.planType ?? group.rows.find((x) => x.planType)?.planType ?? null;
      accounts.push({
        key: `${provider}:${idx}`,
        planType,
        hosts: [...group.hosts].sort(),
        windows,
        buckets: latest.buckets,
        updatedAt: latest.updatedAt?.toISOString() ?? null,
        stale,
      });
    }

    providers.push({
      provider,
      label,
      peakPercent: providerPeak,
      accounts,
    });
  }

  providers.sort((a, b) => b.peakPercent - a.peakPercent || a.label.localeCompare(b.label));
  unavailable.sort((a, b) => a.label.localeCompare(b.label));

  return {
    generatedAt: now.toISOString(),
    peak: globalPeak,
    providers,
    unavailable,
  };
}

export async function loadOrcaUsage(client: DbClient, user: OrcaActor, now = new Date()): Promise<OrcaUsageDTO> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, "v4_usage");
  const instances = await client.orcaInstance.findMany({
    where: { authority: "bridge" },
    select: { id: true, name: true, usageJson: true, lastInventoryAt: true, lastHeartbeatAt: true },
    orderBy: { name: "asc" },
  });
  return aggregateUsageFromInstances(instances, now);
}
