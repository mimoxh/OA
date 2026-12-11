/**
 * Orca v4 AI 提供商用量聚合与跨主机去重服务（仅 orca:admin 可见，零邮箱 / 账号 ID 泄露）。
 *
 * 要点：
 * - 过滤存量 Bridge 3.2.0 上报的 6 条非提供商垃圾行（...Target / ...Accounts / ...Configured 或无 status 且无百分比）；
 * - 同一提供商下优先按非空 accountKey（如 `g:<12hex>`）精确合并；
 * - 兼容旧版 3.5.0 / 本地 `l:` / `null` 时按跨机重置时间窗口指纹（±5000ms）或双 null 兜底合并，同时严守「不同 `g:` 绝不误合」红线；
 * - 合并时取最新 updatedAt 行并记录去重后的上报主机列表，超过 15 分钟标记 stale；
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
const RESET_TIME_TOLERANCE_MS = 5_000;
const ACCOUNT_KEY_RE = /^(?:[gl]:)?[a-f0-9]{12}$/i;
const GLOBAL_ACCOUNT_KEY_RE = /^g:[a-f0-9]{12}$/;

/**
 * 校验并规范化 AI 提供商账号哈希标识：
 * - 允许跨机云端身份 `g:<12hex>`、本机兜底 `l:<12hex>` 以及兼容旧版 `<12hex>`；
 * - 严格拒绝任何明文邮箱、未知前缀、非法字符或过长字符串，返回 null。
 */
export function sanitizeAccountKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !ACCOUNT_KEY_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function isGlobalAccountKey(key: string | null | undefined): key is string {
  return typeof key === "string" && GLOBAL_ACCOUNT_KEY_RE.test(key);
}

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

type UsageGroup = {
  rows: NormalizedRow[];
  hosts: Set<string>;
  instanceIds: Set<string>;
  globalKey: string | null;
  exactKeys: Set<string>;
  latest: NormalizedRow;
};

function normalizedPlanType(planType: string | null | undefined): string | null {
  const s = planType?.trim().toLowerCase();
  return s || null;
}

function groupPlanType(g: UsageGroup): string | null {
  const fromLatest = normalizedPlanType(g.latest.planType);
  if (fromLatest) return fromLatest;
  for (const r of g.rows) {
    const p = normalizedPlanType(r.planType);
    if (p) return p;
  }
  return null;
}

function plansCompatible(a: UsageGroup, b: UsageGroup): boolean {
  const pa = groupPlanType(a);
  const pb = groupPlanType(b);
  return !pa || !pb || pa === pb;
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : t;
}

function collectGroupResetMap(g: UsageGroup): Map<string, number> {
  const map = new Map<string, number>();
  const ordered = [...g.rows].sort((a, b) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0));
  for (const r of ordered) {
    const sMs = parseMs(r.sessionResetsAt);
    if (sMs !== null && !map.has("window:session")) map.set("window:session", sMs);
    const wMs = parseMs(r.weeklyResetsAt);
    if (wMs !== null && !map.has("window:weekly")) map.set("window:weekly", wMs);
    const mMs = parseMs(r.monthlyResetsAt);
    if (mMs !== null && !map.has("window:monthly")) map.set("window:monthly", mMs);
    for (const b of r.buckets) {
      const bMs = parseMs(b.resetsAt);
      const bName = b.name.trim().toLowerCase();
      if (bMs !== null && bName && !map.has(`bucket:${bName}`)) {
        map.set(`bucket:${bName}`, bMs);
      }
    }
  }
  return map;
}

function hasDisjointHosts(a: UsageGroup, b: UsageGroup): boolean {
  for (const id of b.instanceIds) {
    if (a.instanceIds.has(id)) return false;
  }
  return true;
}

function resetsMatchWithinTolerance(a: UsageGroup, b: UsageGroup): boolean {
  const mapA = collectGroupResetMap(a);
  const mapB = collectGroupResetMap(b);
  let shared = 0;
  for (const [key, tsA] of mapA.entries()) {
    const tsB = mapB.get(key);
    if (tsB === undefined) continue;
    shared++;
    if (Math.abs(tsA - tsB) > RESET_TIME_TOLERANCE_MS) return false;
  }
  return shared > 0;
}

function shouldTakeRowAsLatest(cur: NormalizedRow, candidate: NormalizedRow): boolean {
  const curTs = cur.updatedAt?.getTime() ?? 0;
  const newTs = candidate.updatedAt?.getTime() ?? 0;
  if (newTs !== curTs) return newTs > curTs;
  const curGlobal = isGlobalAccountKey(cur.accountKey) ? 1 : 0;
  const newGlobal = isGlobalAccountKey(candidate.accountKey) ? 1 : 0;
  if (newGlobal !== curGlobal) return newGlobal > curGlobal;
  const curRich =
    (cur.sessionPercent !== null ? 1 : 0) +
    (cur.weeklyPercent !== null ? 1 : 0) +
    (cur.monthlyPercent !== null ? 1 : 0) +
    cur.buckets.length +
    (cur.planType ? 1 : 0);
  const newRich =
    (candidate.sessionPercent !== null ? 1 : 0) +
    (candidate.weeklyPercent !== null ? 1 : 0) +
    (candidate.monthlyPercent !== null ? 1 : 0) +
    candidate.buckets.length +
    (candidate.planType ? 1 : 0);
  if (newRich !== curRich) return newRich > curRich;
  return candidate.instanceId.localeCompare(cur.instanceId) < 0;
}

function canFallbackMerge(target: UsageGroup, source: UsageGroup): boolean {
  // 1. 仅允许来自不同主机的记录跨机兜底合并
  if (!hasDisjointHosts(target, source)) return false;
  // 2. 多账号防误合红线：两条记录均持有强跨机身份（g:...）且值不同，绝对禁止合并
  if (target.globalKey !== null && source.globalKey !== null && target.globalKey !== source.globalKey) {
    return false;
  }
  // 3. planType 必须不冲突（均空、一方空或相等）
  if (!plansCompatible(target, source)) return false;
  // 4. 存在至少一个双方均非空的重置时间且全部共有重置时间在 ±5000ms 内一致，或双方 accountKey 均为 null
  if (resetsMatchWithinTolerance(target, source)) return true;
  if (target.exactKeys.size === 0 && source.exactKeys.size === 0) return true;
  return false;
}

function mergeUsageGroupInto(target: UsageGroup, source: UsageGroup) {
  for (const r of source.rows) target.rows.push(r);
  for (const h of source.hosts) target.hosts.add(h);
  for (const id of source.instanceIds) target.instanceIds.add(id);
  for (const k of source.exactKeys) target.exactKeys.add(k);
  if (!target.globalKey && source.globalKey) target.globalKey = source.globalKey;
  if (shouldTakeRowAsLatest(target.latest, source.latest)) target.latest = source.latest;
}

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
      const accountKey = sanitizeAccountKey(raw.accountKey);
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

    // 1) 精确身份匹配：相同非空 accountKey 直接合并为同一账号
    const keyedGroups = new Map<string, UsageGroup>();
    const unkeyedGroups: UsageGroup[] = [];
    for (const r of activeRows) {
      if (r.accountKey) {
        const existing = keyedGroups.get(r.accountKey);
        if (!existing) {
          keyedGroups.set(r.accountKey, {
            rows: [r],
            hosts: new Set([r.hostName]),
            instanceIds: new Set([r.instanceId]),
            globalKey: isGlobalAccountKey(r.accountKey) ? r.accountKey : null,
            exactKeys: new Set([r.accountKey]),
            latest: r,
          });
        } else {
          existing.rows.push(r);
          existing.hosts.add(r.hostName);
          existing.instanceIds.add(r.instanceId);
          if (shouldTakeRowAsLatest(existing.latest, r)) existing.latest = r;
        }
      } else {
        unkeyedGroups.push({
          rows: [r],
          hosts: new Set([r.hostName]),
          instanceIds: new Set([r.instanceId]),
          globalKey: null,
          exactKeys: new Set(),
          latest: r,
        });
      }
    }

    // 确定性排序：强跨机身份 g: 优先，其次旧版/本地 key，最后无 key，保证跨主机合并顺序无关
    const initialGroups: UsageGroup[] = [
      ...[...keyedGroups.entries()]
        .sort(([ka], [kb]) => {
          const ga = isGlobalAccountKey(ka) ? 0 : 1;
          const gb = isGlobalAccountKey(kb) ? 0 : 1;
          return ga - gb || ka.localeCompare(kb);
        })
        .map(([, g]) => g),
      ...unkeyedGroups.sort(
        (a, b) =>
          a.latest.instanceId.localeCompare(b.latest.instanceId) ||
          (a.latest.planType ?? "").localeCompare(b.latest.planType ?? "") ||
          (b.latest.updatedAt?.getTime() ?? 0) - (a.latest.updatedAt?.getTime() ?? 0),
      ),
    ];

    // 2) 跨机窗口指纹兜底匹配（兼容旧版 3.5.0 / l: / null），严守不同 g: 绝不合并红线
    const mergedGroups: UsageGroup[] = [];
    for (const candidate of initialGroups) {
      const compatible = mergedGroups.filter((target) => canFallbackMerge(target, candidate));
      if (compatible.length === 0) {
        mergedGroups.push(candidate);
        continue;
      }
      const distinctGlobalTargets = new Set(compatible.map((g) => g.globalKey).filter((x): x is string => !!x));
      if (distinctGlobalTargets.size > 1) {
        mergedGroups.push(candidate);
        continue;
      }
      mergeUsageGroupInto(compatible[0], candidate);
    }

    let providerPeak = 0;
    const accounts: UsageAccountDTO[] = [];
    let idx = 0;
    for (const group of mergedGroups) {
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
