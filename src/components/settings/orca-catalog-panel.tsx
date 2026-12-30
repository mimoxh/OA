"use client";

import { useMemo, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, Copy, Eye, EyeOff, FileUp, KeyRound, Plus, RefreshCw, Search, Server, Trash2 } from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { Card } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { AgentIcon } from "@/components/im/agent-icon";
import { loadOrcaCatalog, useOrcaCatalog } from "@/components/im/use-orca-catalog";
import {
  SYNC_STALE_MS,
  formatSyncTime,
  originText,
  relativeTime,
  type OrcaAgent,
  type OrcaCatalog,
  type OrcaCustomModelRow,
  type OrcaSnapshotRow,
} from "@/lib/im/orca-catalog-shared";
import {
  addOrcaCustomModelAction,
  deleteOrcaSnapshotAction,
  removeOrcaCustomModelAction,
  revealOrcaSyncKeyAction,
  rotateOrcaSyncKeyAction,
} from "@/app/(app)/settings/webhooks/actions";

export type { OrcaCustomModelRow, OrcaSnapshotRow };
export type OrcaSyncKeyRow = { exists: boolean; prefix: string | null; createdAt: string | null; lastUsedAt: string | null };

const VIA_LABEL: Record<string, string> = { token: "同步命令", session: "设置页导入", local: "本机 Orca" };
const SHELLS = [
  { key: "windows", label: "Windows PowerShell" },
  { key: "unix", label: "macOS / Linux" },
  { key: "repo", label: "OA 仓库内" },
] as const;
type Shell = (typeof SHELLS)[number]["key"];

const noop = () => () => {};

export function syncCommand(shell: Shell, base: string, token: string): string {
  const script = `${base}/api/im/webhooks/orca-catalog/sync-script`;
  if (shell === "windows") {
    return `curl.exe -fsSL "${script}" -o "$env:USERPROFILE\\oa-orca-sync.mjs"; node "$env:USERPROFILE\\oa-orca-sync.mjs" --url "${base}" --token "${token}"`;
  }
  if (shell === "unix") return `curl -fsSL "${script}" -o ~/oa-orca-sync.mjs && node ~/oa-orca-sync.mjs --url "${base}" --token "${token}"`;
  return `pnpm orca:sync-catalog --url "${base}" --token "${token}"`;
}

/** 逗号 / 空格分隔的思考强度列表 */
function splitEfforts(raw: string): string[] {
  return [...new Set(raw.split(/[\s,，、]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

function Section({ title, hint, children, action }: { title: string; hint?: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <section className="min-w-0 border-t border-line pt-3">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="text-xs font-medium text-ink-2">{title}</h3>
        {action}
      </div>
      {hint && <p className="-mt-1 mb-2 text-xs text-ink-3">{hint}</p>}
      {children}
    </section>
  );
}

type StatusMeta = {
  label: string;
  badgeColor: "green" | "blue" | "orange" | "gray";
  dotClass: string;
  tooltip: string;
};

function computeStatusMeta(
  catalog: OrcaCatalog | null,
  snapshots: OrcaSnapshotRow[],
  customModels: OrcaCustomModelRow[],
): StatusMeta {
  if (catalog) {
    const realAgents = catalog.agents.filter((a) => a.installed || a.modelSource);
    const modelTotal = realAgents.reduce((n, a) => n + a.models.length, 0);
    if (catalog.origin.kind === "local") {
      return {
        label: "本机 Orca",
        badgeColor: "green",
        dotClass: "bg-dot-teal",
        tooltip: `Orca 模型目录 · 本机 Orca · ${realAgents.length} 个基座 / ${modelTotal} 个模型`,
      };
    }
    if (catalog.origin.kind === "synced") {
      const stale = Date.now() - new Date(catalog.origin.syncedAt).getTime() > SYNC_STALE_MS;
      return {
        label: stale ? "待刷新" : "已同步",
        badgeColor: stale ? "orange" : "blue",
        dotClass: stale ? "bg-dot-amber" : "bg-dot-teal",
        tooltip: `Orca 模型目录 · 上次同步 ${formatSyncTime(catalog.origin.syncedAt)} · ${realAgents.length} 个基座 / ${modelTotal} 个模型`,
      };
    }
    if (catalog.customModelCount > 0 || customModels.length > 0) {
      const count = catalog.customModelCount || customModels.length;
      return {
        label: "手动兜底",
        badgeColor: "orange",
        dotClass: "bg-dot-amber",
        tooltip: `Orca 模型目录 · 常用预设 + ${count} 个自定义模型`,
      };
    }
    return {
      label: "未同步",
      badgeColor: "orange",
      dotClass: "bg-dot-gray",
      tooltip: "Orca 模型目录 · 未同步（当前使用常用预设）",
    };
  }
  // SSR 或首次加载前用服务端传入的快照与自定义模型推断，避免状态指示点闪烁
  if (snapshots.length > 0) {
    const latest = snapshots[0];
    return {
      label: "已同步",
      badgeColor: "blue",
      dotClass: "bg-dot-teal",
      tooltip: `Orca 模型目录 · 上次同步 ${formatSyncTime(latest.syncedAt)} · ${latest.agentCount} 个基座 / ${latest.modelCount} 个模型`,
    };
  }
  if (customModels.length > 0) {
    return {
      label: "手动兜底",
      badgeColor: "orange",
      dotClass: "bg-dot-amber",
      tooltip: `Orca 模型目录 · 常用预设 + ${customModels.length} 个自定义模型`,
    };
  }
  return {
    label: "未同步",
    badgeColor: "orange",
    dotClass: "bg-dot-gray",
    tooltip: "Orca 模型目录 · 未同步（当前使用常用预设）",
  };
}

/** 所有可用 Webhook 的成员均可查看的基座与模型清单（只读、可折叠、支持关键字筛选） */
function AgentCatalogBrowser({ agents, loading }: { agents: OrcaAgent[]; loading: boolean }) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const visibleAgents = useMemo(() => {
    const active = agents.filter((a) => a.installed || a.modelSource || a.models.length > 0);
    return active.length > 0 ? active : agents;
  }, [agents]);

  const totalModels = useMemo(() => visibleAgents.reduce((n, a) => n + a.models.length, 0), [visibleAgents]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return visibleAgents.map((a) => ({ agent: a, models: a.models }));
    return visibleAgents
      .map((a) => {
        const agentHit = a.id.toLowerCase().includes(q) || a.label.toLowerCase().includes(q);
        const models = agentHit
          ? a.models
          : a.models.filter((m) => `${m.id} ${m.label} ${m.description ?? ""}`.toLowerCase().includes(q));
        return agentHit || models.length > 0 ? { agent: a, models } : null;
      })
      .filter((x): x is { agent: OrcaAgent; models: OrcaAgent["models"] } => x !== null);
  }, [visibleAgents, query]);

  const defaultExpandedId = visibleAgents.find((a) => a.models.length > 0)?.id ?? visibleAgents[0]?.id ?? null;

  const isExpanded = (id: string) => {
    if (query.trim()) return true;
    if (expanded[id] !== undefined) return expanded[id];
    return totalModels <= 12 || id === defaultExpandedId;
  };

  if (!agents.length) {
    return <p className="text-xs text-ink-3">{loading ? "正在加载基座与模型清单…" : "暂无可用基座目录。"}</p>;
  }

  return (
    <div className="space-y-2" data-testid="orca-catalog-agents">
      {totalModels > 6 && (
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="筛选基座或模型 ID…"
            aria-label="筛选基座或模型"
            className="h-7 pl-8 text-xs"
          />
        </div>
      )}
      {filtered.length === 0 ? (
        <p className="rounded-md border border-dashed border-line px-3 py-4 text-center text-xs text-ink-3">没有匹配的基座或模型</p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-md border border-line">
          {filtered.map(({ agent, models }) => {
            const open = isExpanded(agent.id);
            return (
              <li key={agent.id} className="bg-canvas">
                <button
                  type="button"
                  onClick={() => setExpanded((prev) => ({ ...prev, [agent.id]: !open }))}
                  aria-expanded={open}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors duration-instant hover:bg-hover"
                >
                  {open ? <ChevronDown className="size-3.5 shrink-0 text-ink-3" /> : <ChevronRight className="size-3.5 shrink-0 text-ink-3" />}
                  <AgentIcon agent={agent.id} size={15} className="shrink-0" />
                  <span className="truncate font-medium text-ink">{agent.label}</span>
                  <span className="shrink-0 font-mono text-[11px] text-ink-3 max-sm:hidden">{agent.id}</span>
                  {agent.isDefault && <Badge color="blue">默认</Badge>}
                  {agent.installed && <Badge color="green">已安装</Badge>}
                  <span className="flex-1" />
                  <span className="shrink-0 tabular-nums text-ink-3">{models.length} 个模型</span>
                </button>
                {open && (
                  <div className="border-t border-line bg-sidebar/50 px-3 py-2">
                    {models.length === 0 ? (
                      <p className="text-xs text-ink-3">该基座未声明模型列表（配置机器人时可留空跟随基座默认，或手动输入模型 ID）。</p>
                    ) : (
                      <ul className="space-y-1.5">
                        {models.map((m) => (
                          <li key={m.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                            <span className="min-w-0 break-all font-mono text-ink">{m.id}</span>
                            {m.label && m.label !== m.id && <span className="text-ink-3">{m.label}</span>}
                            {m.isDefault && <Badge color="blue">默认</Badge>}
                            {m.custom && <Badge color="purple">自定义</Badge>}
                            {m.efforts.length > 0 && (
                              <span className="flex flex-wrap gap-1">
                                {m.efforts.map((e) => (
                                  <Badge key={e.value} color={e.value === m.defaultEffort ? "blue" : "gray"}>
                                    {e.value}
                                  </Badge>
                                ))}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** 敏感主机名的脱敏展示（快照行 host 为 null） */
const HIDDEN_HOST_TEXT = "主机名已隐藏";

export type OrcaCatalogProps = {
  isAdmin: boolean;
  /** 服务端已净化的快照行（不透明 id + 脱敏主机展示值 + 净化后计数） */
  snapshots: OrcaSnapshotRow[];
  /** 服务端已净化的自定义模型（存量敏感条目、敏感档位均已剔除） */
  customModels: OrcaCustomModelRow[];
  /** 仅管理员：被隐藏的存量敏感自定义模型 id（只用于清理，不含任何原文） */
  hiddenCustomModelIds?: string[];
  /** 仅超级管理员由服务端传入；普通成员为 null，防止向前端下发任何同步密钥元信息 */
  syncKey: OrcaSyncKeyRow | null;
  fallbackBaseUrl: string;
};

/**
 * 「Orca 模型目录」主体内容：
 * - 所有成员（isAdmin=false）：只读查看同步状态、上次同步时间、可用基座与模型清单、已同步主机、自定义模型；
 * - 超级管理员（isAdmin=true）：额外保留同步密钥与命令、手动导入 JSON 快照、删除主机快照及自定义模型管理。
 */
export function OrcaCatalogPanel({
  isAdmin,
  snapshots,
  customModels,
  hiddenCustomModelIds = [],
  syncKey,
  fallbackBaseUrl,
  embedded = false,
}: OrcaCatalogProps & { embedded?: boolean }) {
  const router = useRouter();
  const orca = useOrcaCatalog();
  const { run, pending } = useAction();
  // 同步命令里带上用户当前访问 OA 的地址（NAS 的局域网 IP / 域名），服务端渲染时回退 OA_PUBLIC_BASE_URL
  const base = useSyncExternalStore(noop, () => window.location.origin, () => fallbackBaseUrl);
  const [shell, setShell] = useState<Shell>("windows");
  const [token, setToken] = useState<string | null>(null);
  const [shown, setShown] = useState(false);
  const [paste, setPaste] = useState("");
  const [importing, setImporting] = useState(false);
  const [draft, setDraft] = useState({ agent: "", modelId: "", label: "", efforts: "", defaultEffort: "" });

  const catalog = orca.catalog;
  const realAgents = useMemo(() => (catalog?.agents ?? []).filter((a) => a.installed || a.modelSource), [catalog]);
  const modelTotal = realAgents.reduce((n, a) => n + a.models.length, 0);
  const agentIds = useMemo(() => [...new Set((catalog?.agents ?? []).map((a) => a.id))], [catalog]);
  const draftEfforts = splitEfforts(draft.efforts);
  const status = computeStatusMeta(catalog, snapshots, customModels);

  const refreshAll = () => {
    router.refresh();
    void loadOrcaCatalog(true);
  };

  const ensureToken = async (): Promise<string | null> => {
    if (!isAdmin) return null;
    if (token) return token;
    const r = await run(() => revealOrcaSyncKeyAction(), { refresh: false });
    if (!r.ok) return null;
    setToken(r.data.token);
    return r.data.token;
  };

  const masked = syncKey?.prefix ? `${syncKey.prefix}…` : "<同步密钥>";
  const commandShown = syncCommand(shell, base, shown && token ? token : masked);

  const copyCommand = async () => {
    const t = await ensureToken();
    if (t) void copyWithToast(syncCommand(shell, base, t), "已复制同步命令");
  };

  const rotate = () =>
    run(() => rotateOrcaSyncKeyAction(), {
      success: syncKey?.exists ? "已重置同步密钥，旧密钥已失效" : "已生成同步密钥",
      onSuccess: (r) => {
        setToken(r.token);
        setShown(true);
      },
    });

  const importSnapshot = async (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    try {
      JSON.parse(text);
    } catch {
      toast.error("不是合法的 JSON：请粘贴 sync-catalog.mjs --out 导出的文件内容");
      return;
    }
    setImporting(true);
    try {
      const res = await fetch("/api/im/webhooks/orca-catalog/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: text });
      const body = (await res.json().catch(() => null)) as { error?: string; host?: string; agentCount?: number; modelCount?: number } | null;
      if (!res.ok) {
        toast.error(body?.error ?? `导入失败（HTTP ${res.status}）`);
        return;
      }
      toast.success(`已导入 ${body?.host}：${body?.agentCount} 个基座 / ${body?.modelCount} 个模型`);
      setPaste("");
      refreshAll();
    } catch {
      toast.error("导入失败：网络错误");
    } finally {
      setImporting(false);
    }
  };

  const addModel = () =>
    run(
      () =>
        addOrcaCustomModelAction({
          agent: draft.agent,
          modelId: draft.modelId,
          label: draft.label,
          efforts: draftEfforts,
          defaultEffort: draft.defaultEffort || null,
        }),
      {
        success: `已添加 ${draft.agent.trim().toLowerCase()} / ${draft.modelId.trim()}`,
        onSuccess: () => {
          setDraft({ ...draft, modelId: "", label: "", defaultEffort: "" });
          void loadOrcaCatalog(true);
        },
      },
    );

  const grouped = useMemo(() => {
    const m = new Map<string, OrcaCustomModelRow[]>();
    for (const c of customModels) m.set(c.agent, [...(m.get(c.agent) ?? []), c]);
    return [...m.entries()];
  }, [customModels]);

  const content = (
    <div className="min-w-0 space-y-3 pb-2" data-testid="orca-catalog-panel">
      <div className="flex items-start gap-3 rounded-md border border-line bg-sidebar/60 p-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-canvas text-ink-2 ring-1 ring-inset ring-line">
          <Server className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-ink">同步状态</span>
            <Badge color={status.badgeColor}>{status.label}</Badge>
          </div>
          <p className="mt-0.5 break-words text-xs text-ink-3" data-testid="orca-catalog-origin">
            {catalog ? originText(catalog.origin) : orca.loading ? "正在读取 Orca 目录…" : (orca.error ?? "—")}
          </p>
          {catalog && (catalog.origin.kind !== "preset" || catalog.customModelCount > 0) && (
            <p className="mt-0.5 text-xs text-ink-2">
              {realAgents.length} 个基座 · {modelTotal} 个模型{catalog.customModelCount ? `（含 ${catalog.customModelCount} 个自定义模型）` : ""}
            </p>
          )}
          {isAdmin && catalog?.warnings[0] && catalog.origin.kind !== "local" && (
            <p className="mt-1 text-xs text-dot-amber">{catalog.warnings[0]}</p>
          )}
          {!isAdmin && catalog?.origin.kind === "preset" && (
            <p className="mt-1 text-xs text-dot-amber">当前尚未同步 Orca 目录，配置机器人时将使用常用预设；如需同步最新目录请联系管理员。</p>
          )}
        </div>
        <Button variant="ghost" onClick={refreshAll} disabled={orca.loading} aria-label="刷新 Orca 目录">
          <RefreshCw className={cn("size-3.5", orca.loading && "animate-spin")} />
          <span className="max-sm:hidden">刷新</span>
        </Button>
      </div>

      <Section
        title={`可用基座与模型清单（${realAgents.length || (catalog?.agents.length ?? 0)}）`}
        hint="配置机器人默认运行参数或在聊天中切换模型时，将展示以下已发现及自定义模型。"
      >
        <AgentCatalogBrowser agents={catalog?.agents ?? []} loading={orca.loading} />
      </Section>

      <Section title={`已同步主机（${snapshots.length}）`} hint={snapshots.length ? undefined : "还没有主机同步过目录。"}>
        {snapshots.length > 0 && (
          <ul className="divide-y divide-line rounded-md border border-line">
            {snapshots.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-ink">
                    {s.label ? `${s.label} ` : ""}
                    {s.host ? (
                      <span className="font-mono text-ink-2">{s.host}</span>
                    ) : (
                      <span className="text-ink-3" title="来源主机名疑似包含凭据、账号或本地路径，已隐藏">
                        {HIDDEN_HOST_TEXT}
                      </span>
                    )}
                  </div>
                  <div className="text-ink-3">
                    {s.agentCount} 个基座 · {s.modelCount} 个模型 · {formatSyncTime(s.syncedAt)}（{relativeTime(s.syncedAt)}）
                  </div>
                </div>
                <Badge>{VIA_LABEL[s.via] ?? s.via}</Badge>
                {isAdmin && (
                  <ConfirmButton
                    variant="ghost"
                    danger
                    title={`删除主机「${s.label ?? s.host ?? HIDDEN_HOST_TEXT}」的目录快照`}
                    description="删除后该主机的模型不再出现在选择器中，下次执行同步命令会重新上传。"
                    confirmText="删除"
                    aria-label={`删除 ${s.label ?? s.host ?? HIDDEN_HOST_TEXT} 的快照`}
                    onConfirm={() => run(() => deleteOrcaSnapshotAction(s.id), { success: "已删除", onSuccess: () => void loadOrcaCatalog(true) })}
                  >
                    <Trash2 className="size-3.5" />
                  </ConfirmButton>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        title={`自定义常用模型（${customModels.length}）`}
        hint={
          isAdmin
            ? "按基座补充同步目录中没有的模型（如新上线的模型）；单独保存，Push 同步不会覆盖或删除。"
            : customModels.length
              ? "以下为管理员补充的自定义兜底模型，所有成员均可选用。"
              : "暂无管理员添加的自定义模型。"
        }
      >
        {isAdmin && (
          <>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-5">
              <Field label="基座" required className="min-w-0">
                <Input
                  value={draft.agent}
                  list="orca-agent-ids"
                  maxLength={40}
                  placeholder="如 claude"
                  className="font-mono"
                  onChange={(e) => setDraft({ ...draft, agent: e.target.value })}
                />
                <datalist id="orca-agent-ids">
                  {agentIds.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
              </Field>
              <Field label="模型 ID" required className="min-w-0">
                <Input value={draft.modelId} maxLength={120} placeholder="如 claude-opus-6" className="font-mono" onChange={(e) => setDraft({ ...draft, modelId: e.target.value })} />
              </Field>
              <Field label="显示名称" className="min-w-0">
                <Input value={draft.label} maxLength={80} placeholder="可选" onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
              </Field>
              <Field label="思考强度" className="min-w-0">
                <Input value={draft.efforts} maxLength={200} placeholder="low medium high" className="font-mono" onChange={(e) => setDraft({ ...draft, efforts: e.target.value })} />
              </Field>
              <Field label="默认强度" className="min-w-0">
                <Select value={draft.defaultEffort} onChange={(e) => setDraft({ ...draft, defaultEffort: e.target.value })} disabled={!draftEfforts.length}>
                  <option value="">未指定</option>
                  {draftEfforts.map((e) => (
                    <option key={e} value={e}>
                      {e}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <div className="mt-2">
              <Button variant="primary" loading={pending} disabled={!draft.agent.trim() || !draft.modelId.trim()} onClick={addModel}>
                <Plus className="size-3.5" />
                添加模型
              </Button>
            </div>
          </>
        )}
        {grouped.length > 0 && (
          <ul className={cn("space-y-2", isAdmin && "mt-3")} data-testid="orca-custom-models">
            {grouped.map(([agent, models]) => (
              <li key={agent} className="rounded-md border border-line">
                <div className="flex items-center gap-1.5 border-b border-line px-3 py-1.5 text-xs font-medium text-ink-2">
                  <AgentIcon agent={agent} size={14} />
                  <span className="font-mono">{agent}</span>
                </div>
                <ul className="divide-y divide-line">
                  {models.map((m) => (
                    <li key={m.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs">
                      <span className="min-w-0 break-all font-mono text-ink">{m.modelId}</span>
                      {m.label && <span className="text-ink-3">{m.label}</span>}
                      <span className="flex flex-wrap gap-1">
                        {m.efforts.map((e) => (
                          <Badge key={e} color={e === m.defaultEffort ? "blue" : "gray"}>
                            {e}
                          </Badge>
                        ))}
                      </span>
                      {isAdmin && (
                        <>
                          <span className="flex-1" />
                          <Button
                            variant="ghost"
                            aria-label={`删除 ${agent} / ${m.modelId}`}
                            onClick={() => run(() => removeOrcaCustomModelAction(m.id), { success: "已删除", onSuccess: () => void loadOrcaCatalog(true) })}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
        {isAdmin && hiddenCustomModelIds.length > 0 && (
          <div
            className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-line px-3 py-2 text-xs text-ink-3"
            data-testid="orca-hidden-custom-models"
          >
            <span>
              另有 <span className="font-mono tabular-nums">{hiddenCustomModelIds.length}</span> 条历史自定义模型疑似包含凭据、账号或本地路径，已从目录隐藏
            </span>
            <ConfirmButton
              variant="ghost"
              danger
              title="清理已隐藏的历史自定义模型"
              description="这些条目不会出现在任何目录或选择器中；删除后不可恢复。"
              confirmText="清理"
              onConfirm={() =>
                run(
                  async () => {
                    for (const id of hiddenCustomModelIds) {
                      const r = await removeOrcaCustomModelAction(id);
                      if (!r.ok) return r;
                    }
                    return { ok: true as const, data: undefined };
                  },
                  { success: "已清理", onSuccess: () => void loadOrcaCatalog(true) },
                )
              }
            >
              <Trash2 className="size-3.5" />
              清理
            </ConfirmButton>
          </div>
        )}
      </Section>

      {isAdmin && syncKey && (
        <>
          <Section
            title="同步密钥与命令"
            hint="在运行 Orca 的 Windows / Mac 电脑上执行（需要 Node 22.5+）；同一台电脑再次执行会覆盖上一次的目录。"
            action={
              syncKey.exists ? (
                <span className="text-[11px] text-ink-3">
                  {syncKey.lastUsedAt ? `上次使用 ${formatSyncTime(syncKey.lastUsedAt)}` : "尚未使用"}
                </span>
              ) : undefined
            }
          >
            <div data-testid="orca-sync-key-section">
              {!syncKey.exists && !token ? (
                <Button variant="primary" loading={pending} onClick={rotate}>
                  <KeyRound className="size-3.5" />
                  生成同步密钥
                </Button>
              ) : (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <code className="min-w-0 max-w-full break-all rounded border border-line bg-sidebar px-2 py-1 font-mono text-xs text-ink" data-testid="orca-sync-key">
                      {shown && token ? token : masked}
                    </code>
                    <Button
                      variant="ghost"
                      onClick={async () => {
                        if (shown) setShown(false);
                        else if (await ensureToken()) setShown(true);
                      }}
                    >
                      {shown ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                      {shown ? "隐藏" : "查看"}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={async () => {
                        const t = await ensureToken();
                        if (t) void copyWithToast(t, "已复制同步密钥");
                      }}
                    >
                      <Copy className="size-3.5" />
                      复制密钥
                    </Button>
                    <ConfirmButton
                      variant="ghost"
                      title="重置 Orca 目录同步密钥"
                      description="旧密钥立即失效，已配置的同步命令 / 定时自动化需要换用新密钥。"
                      confirmText="重置"
                      onConfirm={rotate}
                    >
                      <KeyRound className="size-3.5" />
                      重置
                    </ConfirmButton>
                  </div>
                  <div className="flex flex-wrap gap-1" role="tablist" aria-label="命令类型">
                    {SHELLS.map((s) => (
                      <button
                        key={s.key}
                        type="button"
                        role="tab"
                        aria-selected={shell === s.key}
                        onClick={() => setShell(s.key)}
                        className={cn(
                          "h-6 rounded px-2 text-xs transition-colors duration-instant",
                          shell === s.key ? "bg-accent-soft text-accent-hover" : "text-ink-2 hover:bg-hover hover:text-ink",
                        )}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                  <div className="relative">
                    <pre
                      className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-line bg-sidebar px-2.5 py-2 pr-20 font-mono text-xs leading-relaxed text-ink"
                      data-testid="orca-sync-command"
                    >
                      {commandShown}
                    </pre>
                    <Button variant="default" className="absolute right-1.5 top-1.5" onClick={() => void copyCommand()}>
                      <Copy className="size-3.5" />
                      复制
                    </Button>
                  </div>
                  <p className="text-xs leading-relaxed text-ink-3">
                    定时自动同步：在 Orca 中新建定时自动化（例如每 30 分钟或每天开机后），让它执行上面这条命令即可；
                    也可以加 <code>--label 办公室电脑</code> 标注主机，或加 <code>--dry-run</code> 先预览。详见仓库 <code>docs/orca-catalog-sync.md</code>。
                  </p>
                </div>
              )}
            </div>
          </Section>

          <Section title="手动导入快照" hint="无法直连 OA 时，在 Orca 电脑上执行 sync-catalog.mjs --out orca-catalog.json 导出，再在这里上传或粘贴。">
            <div className="space-y-2" data-testid="orca-manual-import-section">
              <Textarea
                rows={3}
                value={paste}
                placeholder='{"version":1,"source":{"host":"…"},"agents":[…]}'
                className="font-mono text-xs"
                onChange={(e) => setPaste(e.target.value)}
                aria-label="粘贴 Orca 目录快照 JSON"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" loading={importing} disabled={!paste.trim()} onClick={() => void importSnapshot(paste)}>
                  导入粘贴的 JSON
                </Button>
                <label className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-ink-2 ring-1 ring-inset ring-line hover:bg-hover">
                  <FileUp className="size-3.5" />
                  选择 JSON 文件
                  <input
                    type="file"
                    accept="application/json,.json"
                    className="sr-only"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (!file) return;
                      if (file.size > 1024 * 1024) {
                        toast.error("文件超过 1 MB 上限");
                        return;
                      }
                      await importSnapshot(await file.text());
                    }}
                  />
                </label>
              </div>
            </div>
          </Section>
        </>
      )}
    </div>
  );

  return embedded ? content : <Card className="min-w-0 p-4 max-md:p-3">{content}</Card>;
}

/**
 * 顶部操作区紧凑按钮：默认收起 Orca 模型目录，带同步状态指示点与悬停摘要；
 * 点击后以弹窗承载完整目录（成员只读、超管可同步与维护自定义模型）。
 */
export function OrcaCatalogButton(props: OrcaCatalogProps) {
  const [open, setOpen] = useState(false);
  const orca = useOrcaCatalog();
  const status = computeStatusMeta(orca.catalog, props.snapshots, props.customModels);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="default"
          title={status.tooltip}
          aria-label={`Orca 模型目录（${status.label}）`}
          data-testid="orca-catalog-trigger"
        >
          <span className={cn("size-[7px] shrink-0 rounded-full", status.dotClass)} aria-hidden />
          <Server className="size-3.5 text-ink-3 max-sm:hidden" />
          <span className="max-sm:hidden">Orca 模型目录</span>
          <span className="sm:hidden">模型目录</span>
        </Button>
      </DialogTrigger>
      <DialogContent
        size="xl"
        className="max-md:top-[8vh] max-md:max-h-[84vh]"
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span>Orca 模型目录</span>
            <Badge color={status.badgeColor}>{status.label}</Badge>
            {!props.isAdmin && <Badge color="gray">只读</Badge>}
          </span>
        }
        description={
          props.isAdmin
            ? "管理与查看 Orca 基座、模型目录同步及自定义兜底模型。"
            : "查看当前已同步的 Orca 基座、模型与自定义兜底模型（由管理员统一维护）。"
        }
      >
        <OrcaCatalogPanel {...props} embedded />
      </DialogContent>
    </Dialog>
  );
}
