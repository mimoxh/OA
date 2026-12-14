/**
 * Orca v4 AI 提供商用量聚合与跨主机去重服务（持 orca:view/orca:admin 可见，范围严格限于本人 owned instance，零邮箱 / 账号 ID 泄露）。
 *
 * 要点：
 * - 过滤存量 Bridge 3.2.0 上报的 6 条非提供商垃圾行（...Target / ...Accounts / ...Configured 或无 status 且无百分比）；
 * - 同一提供商下：强跨机键 `g:<12hex>` 相等即跨主机无条件合并；本地弱键（`l:<12hex>` 与旧版 3.5.0 无前缀 `<12hex>`）
 *   只在同一主机内按相等合并，跨主机必须走时间窗指纹（planType 不冲突，且共享非空 resetsAt 在 ±5000ms 内一致）；
 * - 双 null 记录仅在无冲突时合并（均无 resetsAt，或共享 resetsAt 在 ±5000ms 内一致且 planType 不冲突）；
 * - 先按确定性签名排序，再构建全局兼容关系图：弱键节点同时兼容两个互不兼容的候选即为歧义、不参与自动合并，
 *   合并分量必须两两兼容（至多 1 个 `g:`），结果与输入顺序完全无关；不同 `g:` 绝不误合；
 * - 同账号多主机快照按 window kind / bucket 名逐项合并（共有项取最新 updatedAt，最新快照缺失项从较旧快照补齐，独有 bucket 不截断），超过 15 分钟标记 stale；
 * - 输出 peak、providers、unavailable，严禁出现任何邮箱、账号 ID 或凭据。
 */
import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, hasOrcaAdmin, hasOrcaView, OrcaPluginError, recordOrcaDeniedAudit, type OrcaActor } from "../guard";
import { loadOwnershipScope } from "../ownership";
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

/**
 * 本地弱键：本机随机 `l:<12hex>` 与旧版 3.5.0 无前缀 `<12hex>` 同属此类——只在同一主机内具有身份意义，
 * 跨主机哈希相等绝不能绕过 planType / resetsAt 冲突校验。
 */
function isWeakAccountKey(key: string | null | undefined): key is string {
  return typeof key === "string" && !!key && !isGlobalAccountKey(key);
}

/** 行的确定性排序签名（与输入 / Map 迭代顺序无关）。 */
function usageRowSignature(r: NormalizedRow): string {
  return JSON.stringify([
    r.instanceId,
    r.accountKey ?? "",
    r.planType ?? "",
    r.updatedAt?.getTime() ?? 0,
    r.sessionPercent,
    r.sessionResetsAt,
    r.weeklyPercent,
    r.weeklyResetsAt,
    r.monthlyPercent,
    r.monthlyResetsAt,
    r.buckets.map((b) => [b.name, b.usedPercent, b.resetsAt]),
  ]);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

/** 规范化后的单主机单提供商用量行（mergeUsageGroupSnapshots 的输入形状，便于单测直接构造）。 */
export type NormalizedRow = {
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

/** 比较两组的共有非空重置时间：返回共享数量与是否存在超出 ±5000ms 的冲突。 */
function compareGroupResets(a: UsageGroup, b: UsageGroup): { shared: number; conflict: boolean; aHasAny: boolean; bHasAny: boolean } {
  const mapA = collectGroupResetMap(a);
  const mapB = collectGroupResetMap(b);
  let shared = 0;
  let conflict = false;
  for (const [key, tsA] of mapA.entries()) {
    const tsB = mapB.get(key);
    if (tsB === undefined) continue;
    shared++;
    if (Math.abs(tsA - tsB) > RESET_TIME_TOLERANCE_MS) conflict = true;
  }
  return { shared, conflict, aHasAny: mapA.size > 0, bHasAny: mapB.size > 0 };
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

/** 最新优先的确定性行序（与 shouldTakeRowAsLatest 同一口径）。 */
function rowsLatestFirst(rows: readonly NormalizedRow[]): NormalizedRow[] {
  return [...rows].sort((a, b) => (shouldTakeRowAsLatest(b, a) ? -1 : shouldTakeRowAsLatest(a, b) ? 1 : 0));
}

function canFallbackMerge(target: UsageGroup, source: UsageGroup): boolean {
  // 1. 仅允许来自不同主机的记录跨机兜底合并（同主机同账号已在精确分组阶段合并）
  if (!hasDisjointHosts(target, source)) return false;
  // 2. 多账号防误合红线：两组均持有强跨机身份（g:...）时，相等早已在精确分组阶段合并，不同则绝对禁止
  if (target.globalKey !== null && source.globalKey !== null) return target.globalKey === source.globalKey;
  // 3. planType 必须不冲突（均空、一方空或相等）
  if (!plansCompatible(target, source)) return false;
  // 4. 共享的非空重置时间任一超出 ±5000ms 即冲突，绝不合并
  const resets = compareGroupResets(target, source);
  if (resets.conflict) return false;
  // 5. 弱键（l: / 旧版 12hex / g: 对无键）跨机：必须有至少一个共享非空 resetsAt 作为正向指纹证据
  if (resets.shared > 0) return true;
  // 6. 双 null：没有任何共享证据时，仅当双方都完全没有 resetsAt（无从冲突）才合并
  const bothUnkeyed = target.exactKeys.size === 0 && source.exactKeys.size === 0;
  return bothUnkeyed && !resets.aHasAny && !resets.bHasAny;
}

function mergeUsageGroupInto(target: UsageGroup, source: UsageGroup) {
  for (const r of source.rows) target.rows.push(r);
  for (const h of source.hosts) target.hosts.add(h);
  for (const id of source.instanceIds) target.instanceIds.add(id);
  for (const k of source.exactKeys) target.exactKeys.add(k);
  if (!target.globalKey && source.globalKey) target.globalKey = source.globalKey;
  if (shouldTakeRowAsLatest(target.latest, source.latest)) target.latest = source.latest;
}

function bucketMergeKey(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * 同账号多主机快照逐项合并：
 * - windows 按 kind 合并：共有 kind 取最新快照的值，最新快照缺失的 kind（如 weekly）从较旧快照补齐；
 * - buckets 按规范化 bucket 名合并：共有 bucket 取最新快照，最新快照缺失的独有 bucket 从较旧快照补齐。
 */
export function mergeUsageGroupSnapshots(rows: readonly NormalizedRow[]): { windows: UsageWindowDTO[]; buckets: UsageBucketDTO[] } {
  const ordered = rowsLatestFirst(rows);
  const windows: UsageWindowDTO[] = [];
  const pickWindow = (kind: UsageWindowDTO["kind"], pct: (r: NormalizedRow) => number | null, reset: (r: NormalizedRow) => string | null) => {
    const hit = ordered.find((r) => pct(r) !== null);
    if (hit) windows.push({ kind, usedPercent: pct(hit)!, resetsAt: reset(hit) });
  };
  pickWindow("session", (r) => r.sessionPercent, (r) => r.sessionResetsAt);
  pickWindow("weekly", (r) => r.weeklyPercent, (r) => r.weeklyResetsAt);
  pickWindow("monthly", (r) => r.monthlyPercent, (r) => r.monthlyResetsAt);

  const buckets: UsageBucketDTO[] = [];
  const seen = new Set<string>();
  for (const r of ordered) {
    for (const b of r.buckets) {
      const key = bucketMergeKey(b.name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      buckets.push(b);
    }
  }
  // 不做条数截断：跨主机合并去重后的每个独有 bucket 都要完整保留（单主机解析阶段已限 8 个）
  return { windows, buckets };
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

    // 0) 先按确定性签名排序，保证结果与输入 / Map 迭代顺序完全无关
    const sortedRows = [...activeRows].sort((a, b) => compareStrings(usageRowSignature(a), usageRowSignature(b)));

    // 1) 精确身份分组：强跨机键 g: 跨主机按值合并；弱键（l: / 旧版 12hex）只在同一主机内按值合并；无键各自成组
    const exactGroups = new Map<string, UsageGroup>();
    const singletonGroups: UsageGroup[] = [];
    for (const r of sortedRows) {
      if (r.accountKey) {
        const groupKey = isWeakAccountKey(r.accountKey) ? `${r.accountKey}@${r.instanceId}` : r.accountKey;
        const existing = exactGroups.get(groupKey);
        if (!existing) {
          exactGroups.set(groupKey, {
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
        singletonGroups.push({
          rows: [r],
          hosts: new Set([r.hostName]),
          instanceIds: new Set([r.instanceId]),
          globalKey: null,
          exactKeys: new Set(),
          latest: r,
        });
      }
    }
    const groupSignature = (g: UsageGroup) => `${g.globalKey ? 0 : 1}|${g.globalKey ?? ""}|${g.rows.map(usageRowSignature).sort(compareStrings)[0]}`;
    const initialGroups = [...exactGroups.values(), ...singletonGroups].sort((a, b) => compareStrings(groupSignature(a), groupSignature(b)));

    // 2) 跨机窗口指纹兜底匹配：构建全局兼容关系图（对称、与顺序无关），再做歧义裁决
    //    - 弱键节点的兼容邻居若彼此并非两两兼容（即它同时像两个不同账号）→ 歧义，该节点不参与自动合并；
    //    - 剔除歧义节点后按连通分量合并，且分量必须两两兼容（至多 1 个 g:，主机互不重叠），否则整分量保持独立；
    //    - 不同 g: 永远不兼容，严守不同 g: 绝不误合红线。
    const n = initialGroups.length;
    const compat: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = initialGroups[i];
        const b = initialGroups[j];
        if (a.globalKey !== null && b.globalKey !== null) continue;
        if (canFallbackMerge(a, b)) compat[i][j] = compat[j][i] = true;
      }
    }
    const isClique = (nodes: readonly number[]) => {
      for (let x = 0; x < nodes.length; x++) for (let y = x + 1; y < nodes.length; y++) if (!compat[nodes[x]][nodes[y]]) return false;
      return true;
    };
    const neighbors = (i: number) => initialGroups.map((_, j) => j).filter((j) => compat[i][j]);
    const ambiguous = new Set<number>();
    for (let i = 0; i < n; i++) {
      if (initialGroups[i].globalKey !== null) continue;
      if (!isClique(neighbors(i))) ambiguous.add(i);
    }
    const visited = new Set<number>();
    const mergedGroups: UsageGroup[] = [];
    for (let i = 0; i < n; i++) {
      if (visited.has(i)) continue;
      visited.add(i);
      if (ambiguous.has(i)) {
        mergedGroups.push(initialGroups[i]);
        continue;
      }
      const component = [i];
      for (let k = 0; k < component.length; k++) {
        for (const j of neighbors(component[k])) {
          if (visited.has(j) || ambiguous.has(j)) continue;
          visited.add(j);
          component.push(j);
        }
      }
      component.sort((x, y) => x - y);
      if (component.length > 1 && isClique(component)) {
        const target = initialGroups[component[0]];
        for (const j of component.slice(1)) mergeUsageGroupInto(target, initialGroups[j]);
        mergedGroups.push(target);
      } else {
        for (const j of component) mergedGroups.push(initialGroups[j]);
      }
    }
    mergedGroups.sort((a, b) => compareStrings(groupSignature(a), groupSignature(b)));

    let providerPeak = 0;
    const accounts: UsageAccountDTO[] = [];
    let idx = 0;
    for (const group of mergedGroups) {
      idx++;
      const latest = group.latest;
      const { windows, buckets } = mergeUsageGroupSnapshots(group.rows);

      for (const w of windows) {
        if (w.usedPercent > providerPeak) providerPeak = w.usedPercent;
        if (!globalPeak || w.usedPercent > globalPeak.usedPercent) {
          globalPeak = { provider, label, window: w.kind, usedPercent: w.usedPercent };
        }
      }
      for (const b of buckets) {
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
        buckets,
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
  // v5：usage 门槛为 orca:view || orca:admin；聚合范围严格限于本人 owned instance
  if (!hasOrcaView(user) && !hasOrcaAdmin(user)) {
    await recordOrcaDeniedAudit(client, user, "orca_bridge", "usage", "越权访问被拦截：缺少 orca:view/orca:admin（用量查看）");
    throw new OrcaPluginError(403, "forbidden", "没有查看 Orca 用量信息的权限");
  }
  const ownership = await loadOwnershipScope(client, user);
  if (!ownership.ownedInstanceIds.size) {
    return aggregateUsageFromInstances([], now);
  }
  const instances = await client.orcaInstance.findMany({
    where: { authority: "bridge", id: { in: [...ownership.ownedInstanceIds] } },
    select: { id: true, name: true, usageJson: true, lastInventoryAt: true, lastHeartbeatAt: true },
    orderBy: { name: "asc" },
  });
  return aggregateUsageFromInstances(instances, now);
}
