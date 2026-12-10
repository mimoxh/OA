"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Input, Select } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import type { HostsPayload, SessionListPage, SessionRow } from "@/lib/orca/v3/dto";
import { SESSION_TYPE_COLOR, SESSION_TYPE_META, fmtRelative, type OrcaNav } from "@/lib/orca/v3/ui-shared";
import { ErrorRow, LoadingRow, Mono, OrcaLink, StateDot } from "./parts";
import { useOrcaNav } from "./use-orca-nav";
import { SessionReader } from "@/components/orca/session-reader";

const TYPE_ORDER = ["bot_chat", "group_chat", "workspace_agent", "worker_dispatch", "terminal"] as const;

type BotOption = { id: string; name: string };

function SessionListRow({ s, selected, onOpen }: { s: SessionRow; selected: boolean; onOpen: () => void }) {
  const meta = SESSION_TYPE_META[s.typeKey as keyof typeof SESSION_TYPE_META] ?? { label: s.typeKey };
  const metaColor = SESSION_TYPE_COLOR[s.typeKey] ?? "gray";
  return (
    <div
      className={`oa-row-hover cursor-pointer px-3 py-2.5 ${selected ? "bg-panel-soft" : ""}`}
      onClick={onOpen}
      data-orca-session-row
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <StateDot color={metaColor} />
        <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">{s.displayTitle}</span>
        <span className="text-[12px] text-ink-3">{meta.label}</span>
        {s.instanceName && <span className="hidden text-[12px] text-ink-3 md:inline">{s.instanceName}</span>}
        <Mono className="text-[11.5px] text-ink-3">{s.messageCountText}</Mono>
        <span className="text-[11.5px] text-ink-4">{fmtRelative(s.lastActivityAt)}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-5 text-[12px]">
        {s.projectName && (
          <span className="max-w-[180px] truncate text-ink-3">
            {s.projectName}
            {s.worktreeName ? ` › ${s.worktreeName}` : ""}
          </span>
        )}
        {s.branch && <Mono className="break-all text-[11px] text-ink-3">{s.branch}</Mono>}
        {s.item && (
          <OrcaLink
            href={`/orca?tab=bots&bot=${s.item.botId}&item=${encodeURIComponent(s.item.uid)}`}
            className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0 text-[11px] text-ink-2 hover:text-ink"
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
          >
            Item #{s.item.number ?? ""}
          </OrcaLink>
        )}
        {s.workerDispatchId && (
          <OrcaLink
            href={`/orca?tab=runs&worker=${encodeURIComponent(s.workerDispatchId)}`}
            className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0 text-[11px] text-ink-2 hover:text-ink"
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
          >
            Worker
          </OrcaLink>
        )}
        {s.linkedTaskCode && s.linkedTaskId && (
          <OrcaLink href={`/pms/tasks/${s.linkedTaskId}`} className="text-ink-2 underline-offset-2 hover:underline" onClick={(e: React.MouseEvent) => e.stopPropagation()}>
            <Mono className="text-[11px]">{s.linkedTaskCode}</Mono>
          </OrcaLink>
        )}
        {s.snippet && <span className="min-w-0 max-w-full flex-1 truncate text-ink-4">{s.snippet}</span>}
      </div>
    </div>
  );
}

export function SessionsView({ nav }: { nav: OrcaNav }) {
  const { go } = useOrcaNav();
  const [data, setData] = useState<SessionListPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState(nav.q ?? "");
  const [type, setType] = useState("");
  const [instanceId, setInstanceId] = useState("");
  const [botId, setBotId] = useState("");
  const [scope, setScope] = useState("");
  const [instances, setInstances] = useState<[string, string][]>([]);
  const [bots, setBots] = useState<BotOption[]>([]);
  const seq = useRef(0);

  // 过滤选项：主机 / Bot 列表各取一次
  useEffect(() => {
    void fetch("/api/orca/hosts", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: HostsPayload | null) => {
        if (!d) return;
        setInstances(d.instances.map((i) => [i.id, i.name]));
      })
      .catch(() => undefined);
    void fetch("/api/orca/bots", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: unknown) => {
        // /api/orca/bots 既可能是裸数组，也可能是 { bots: [...] } 包装
        const list: unknown[] = Array.isArray(d) ? d : Array.isArray((d as { bots?: unknown } | null)?.bots) ? (d as { bots: unknown[] }).bots : [];
        setBots(list.map((b) => ({ id: String((b as { id?: string } | null)?.id ?? ""), name: String((b as { name?: string } | null)?.name ?? "") })).filter((b) => b.id));
      })
      .catch(() => undefined);
  }, []);

  const load = useCallback(async (cursor?: string | null, append?: boolean) => {
    const mySeq = ++seq.current;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (type) params.set("kind", type);
      if (instanceId) params.set("instanceId", instanceId);
      if (botId) params.set("botId", botId);
      if (scope) params.set("scope", scope);
      if (cursor) params.set("cursor", cursor);
      const res = await fetch(`/api/orca/sessions?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`加载失败（${res.status}）`);
      const page = (await res.json()) as SessionListPage;
      if (seq.current !== mySeq) return;
      setData((prev) => (append && prev ? { ...page, items: [...prev.items, ...page.items] } : page));
      setError(null);
    } catch (e) {
      if (seq.current === mySeq) setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      if (seq.current === mySeq) setLoading(false);
    }
  }, [q, type, instanceId, botId, scope]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  const openSession = useCallback((id: string) => go({ tab: "sessions", session: id }), [go]);

  const filterBar = (
    <div className="flex flex-wrap items-center gap-2">
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="全文检索标题 / 内容…" className="w-52" />
      <Select value={type} onChange={(e) => setType(e.target.value)} className="w-32">
        <option value="">全部类型</option>
        {TYPE_ORDER.map((t) => (
          <option key={t} value={t}>{SESSION_TYPE_META[t].label}</option>
        ))}
      </Select>
      <Select value={instanceId} onChange={(e) => setInstanceId(e.target.value)} className="w-32">
        <option value="">全部主机</option>
        {instances.map(([id, name]) => (
          <option key={id} value={id}>{name}</option>
        ))}
      </Select>
      <Select value={botId} onChange={(e) => setBotId(e.target.value)} className="w-32">
        <option value="">全部 Bot</option>
        {bots.map((b) => (
          <option key={b.id} value={b.id}>{b.name}</option>
        ))}
      </Select>
      <Select value={scope} onChange={(e) => setScope(e.target.value)} className="w-28">
        <option value="">全部</option>
        <option value="shared">已共享</option>
        <option value="private">未共享</option>
      </Select>
      {data && <Mono className="text-[11.5px] text-ink-4">共 {data.total} 个</Mono>}
    </div>
  );

  const listPane = (
    <div className="min-w-0 space-y-3">
      {filterBar}
      {error && <ErrorRow error={error} onRetry={() => void load()} />}
      {loading && !data && <LoadingRow />}
      <div className="divide-y divide-line rounded-[9px] border border-line">
        {data && data.items.length === 0 && !loading && <div className="px-3 py-8 text-center text-[12.5px] text-ink-4">没有匹配的会话</div>}
        {(data?.items ?? []).map((s: SessionRow) => (
          <SessionListRow key={s.id} s={s} selected={nav.session === s.id} onOpen={() => openSession(s.id)} />
        ))}
      </div>
      {data?.nextCursor && (
        <div className="text-center">
          <Button size="sm" variant="ghost" loading={loading} onClick={() => void load(data.nextCursor, true)}>加载更多</Button>
        </div>
      )}
    </div>
  );

  const readerPane = nav.session ? (
    <div className="min-w-0" data-orca-session-reader-wrap>
      <button type="button" onClick={() => go({ tab: "sessions" })} className="mb-2 text-[12.5px] text-ink-3 hover:text-ink lg:hidden">← 返回会话列表</button>
      <SessionReader sessionId={nav.session} />
    </div>
  ) : null;

  return (
    <div data-orca-sessions-view>
      {/* 移动端单栏（选中会话时只显示阅读器 + 返回）；桌面端双栏 */}
      <div className="lg:hidden">
        {nav.session ? readerPane : listPane}
      </div>
      <div className="hidden lg:grid lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-5">
        {listPane}
        {nav.session ? readerPane : (
          <div className="flex items-center justify-center rounded-[9px] border border-dashed border-line px-3 py-16 text-[12.5px] text-ink-4">
            选择左侧会话查看对话内容
          </div>
        )}
      </div>
    </div>
  );
}
