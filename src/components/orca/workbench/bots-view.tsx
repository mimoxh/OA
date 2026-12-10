"use client";

import { useMemo, useState } from "react";
import { Check, ChevronDown, ChevronRight, Minus, Star, X } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { setProjectBotsAction, updateBotRoleTagAction } from "@/app/(app)/orca/actions";
import { BOT_ROLE_TAGS, type BotRoleTag } from "@/lib/orca/types";
import type { BotDetail, BotRow } from "@/lib/orca/v3/dto";
import { BOT_STATUS_META, ITEM_BUCKET_META, botSearchText, fmtDateTime, fmtRelative, type OrcaNav } from "@/lib/orca/v3/ui-shared";
import { Chip, ErrorRow, LoadingRow, Mono, OrcaLink, StateDot } from "./parts";
import { useOrcaResource } from "./use-orca-resource";
import { useOrcaNav } from "./use-orca-nav";
import { BotItemDrawer, itemWorkerSummary, type ItemDto } from "./bot-item-drawer";
import { NewTopicDialog } from "./dialogs";
import type { WorkbenchOptions } from "./orca-workbench";

const ROLE_LABEL: Record<string, string> = { coordinator: "主责编排", frontend: "前端", docs: "文档", release: "发行", general: "通用" };

function DepMark({ value }: { value: boolean | number | null }) {
  // null = Bridge 没能定位到 Bot 目录（未知），与探测到但缺失（✗）严格区分
  if (value === null) return <span className="inline-flex items-center gap-0.5 text-ink-4" data-orca-dep-unknown><Minus className="size-3" strokeWidth={1.75} />未探测</span>;
  if (typeof value === "number") return <Mono className="text-[11px] text-ink-2">{value}</Mono>;
  return value ? <Check className="size-3 text-ink-2" strokeWidth={1.75} /> : <X className="size-3 text-ink-4" strokeWidth={1.75} />;
}

/** 配置挂载项目（自旧工作台移植）。 */
function MountBotProjectsDialog({
  bot,
  allBots,
  projects,
  onDone,
}: {
  bot: BotRow;
  allBots: BotRow[];
  projects: { id: string; code: string; name: string }[];
  onDone: () => void;
}) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");

  const projectBotIds = useMemo(() => {
    if (!projectId) return { ids: [] as string[], primaryId: null as string | null };
    const mounted = allBots.filter((b) => b.mountedProjects.some((p) => p.projectId === projectId));
    const primary = mounted.find((b) => b.mountedProjects.some((p) => p.projectId === projectId && p.isPrimary))?.id ?? null;
    return { ids: mounted.map((b) => b.id), primaryId: primary };
  }, [allBots, projectId]);

  const isMounted = projectBotIds.ids.includes(bot.id);
  const isPrimary = projectBotIds.primaryId === bot.id;

  const mount = (asPrimary: boolean) => {
    if (!projectId) return;
    const nextIds = [...new Set([...projectBotIds.ids, bot.id])];
    const nextPrimary = asPrimary ? bot.id : (projectBotIds.primaryId ?? bot.id);
    void run(() => setProjectBotsAction({ projectId, botIds: nextIds, primaryBotId: nextPrimary }), {
      success: asPrimary ? `已将「${bot.name}」设为项目主责编排 Bot` : `已将「${bot.name}」装配至项目`,
      refresh: false,
      onSuccess: onDone,
    });
  };

  const unmount = () => {
    if (!projectId) return;
    const nextIds = projectBotIds.ids.filter((id) => id !== bot.id);
    const nextPrimary = projectBotIds.primaryId === bot.id ? (nextIds[0] ?? null) : projectBotIds.primaryId;
    void run(() => setProjectBotsAction({ projectId, botIds: nextIds, primaryBotId: nextPrimary }), {
      success: `已从该项目移除「${bot.name}」`,
      refresh: false,
      onSuccess: onDone,
    });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <span onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="default" disabled={projects.length === 0}>配置挂载项目</Button>
        </span>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={`装配专职 Bot · ${bot.name}`}
        description="选择 OA 开发项目，将其挂载为主责编排 Bot 或专职协办 Bot。"
        footer={<Button onClick={() => setOpen(false)}>完成</Button>}
      >
        <div className="space-y-3 py-1">
          <Select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>[{p.code}] {p.name}</option>
            ))}
          </Select>
          <div className="flex flex-wrap items-center gap-2">
            {!isMounted ? (
              <>
                <Button size="sm" variant="primary" loading={pending} onClick={() => mount(false)}>挂载为专职协办</Button>
                <Button size="sm" variant="default" loading={pending} onClick={() => mount(true)}>
                  <Star className="size-3.5" />
                  挂载为主责编排
                </Button>
              </>
            ) : (
              <>
                {!isPrimary && (
                  <Button size="sm" variant="primary" loading={pending} onClick={() => mount(true)}>
                    <Star className="size-3.5" />
                    设为主责编排
                  </Button>
                )}
                <Button size="sm" variant="danger" loading={pending} onClick={unmount}>从该项目移除</Button>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const BUCKETS = [
  { key: "needs_you", label: "Needs you" },
  { key: "in_progress", label: "In progress" },
  { key: "waiting", label: "Waiting" },
  { key: "planned", label: "Planned" },
  { key: "done", label: "Done" },
  { key: "canceled", label: "Canceled" },
] as const;

const PAGE = 30;

function ItemCard({ item, onOpen }: { item: ItemDto; onOpen: () => void }) {
  const ws = itemWorkerSummary(item);
  return (
    <div className="cursor-pointer rounded-[8px] border border-line bg-canvas p-2.5 hover:border-line-strong" onClick={onOpen} data-orca-item-card>
      <div className="flex items-center gap-2">
        {item.number != null && <Mono className="text-[11px] text-ink-3">#{item.number}</Mono>}
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{item.title}</span>
      </div>
      {item.doneMeans && <div className="mt-1 line-clamp-2 text-[12px] text-ink-3">{item.doneMeans}</div>}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-ink-4">
        {item.chat && <span className="max-w-[140px] truncate">{item.chat.title ?? "未命名话题"}</span>}
        {ws && <Mono className="text-[11px]">{ws}</Mono>}
      </div>
    </div>
  );
}

function BucketedItems({
  itemsByStatus,
  onOpenItem,
}: {
  itemsByStatus: Record<string, ItemDto[]>;
  onOpenItem: (uid: string) => void;
}) {
  const [mode, setMode] = useState<"board" | "list">("board");
  const [shown, setShown] = useState<Record<string, number>>({});

  const limit = (bucket: string) => shown[bucket] ?? PAGE;
  const more = (bucket: string, total: number) => {
    if (limit(bucket) >= total) return null;
    return (
      <div className="pt-1.5 text-center">
        <Button size="xs" variant="ghost" onClick={(e) => { e.stopPropagation(); setShown((prev) => ({ ...prev, [bucket]: limit(bucket) + PAGE })); }}>
          加载更多（{total - limit(bucket)}）
        </Button>
      </div>
    );
  };

  return (
    <div className="space-y-3">
      <SegmentedControl
        options={[{ value: "board", label: "看板" }, { value: "list", label: "列表" }]}
        value={mode}
        onChange={(v) => setMode(v as "board" | "list")}
      />
      {mode === "board" ? (
        <div className="min-w-0 max-w-full overflow-x-auto" data-orca-item-board>
          <div className="flex w-max gap-3 pb-1">
            {BUCKETS.map((b) => {
              const items = itemsByStatus[b.key] ?? [];
              const meta = ITEM_BUCKET_META[b.key] ?? { color: "gray" as const };
              return (
                <div key={b.key} className="w-[280px] shrink-0">
                  <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-ink-2">
                    <StateDot color={meta.color} />
                    {b.label} <Mono className="text-ink-4">{items.length}</Mono>
                  </div>
                  <div className="space-y-2">
                    {items.slice(0, limit(b.key)).map((it) => (
                      <ItemCard key={it.uid} item={it} onOpen={() => onOpenItem(it.uid)} />
                    ))}
                    {items.length === 0 && <div className="rounded-[8px] border border-dashed border-line px-2 py-3 text-center text-[11.5px] text-ink-4">空</div>}
                    {more(b.key, items.length)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="space-y-4" data-orca-item-list>
          {BUCKETS.map((b) => {
            const items = itemsByStatus[b.key] ?? [];
            if (items.length === 0) return null;
            const meta = ITEM_BUCKET_META[b.key] ?? { color: "gray" as const };
            return (
              <div key={b.key}>
                <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-ink-2">
                  <StateDot color={meta.color} />
                  {b.label} <Mono className="text-ink-4">{items.length}</Mono>
                </div>
                <div className="divide-y divide-line rounded-[8px] border border-line">
                  {items.slice(0, limit(b.key)).map((it) => {
                    const ws = itemWorkerSummary(it);
                    return (
                      <div key={it.uid} className="oa-row-hover flex cursor-pointer items-center gap-2.5 px-3 py-2" onClick={() => onOpenItem(it.uid)}>
                        <StateDot color={meta.color} />
                        {it.number != null && <Mono className="text-[11px] text-ink-3">#{it.number}</Mono>}
                        <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{it.title}</span>
                        {it.chat && <span className="hidden max-w-[140px] truncate text-[11.5px] text-ink-4 md:inline">{it.chat.title ?? ""}</span>}
                        {ws && <Mono className="text-[11px] text-ink-3">{ws}</Mono>}
                        {it.updatedAt && <span className="text-[11px] text-ink-4">{fmtRelative(it.updatedAt)}</span>}
                      </div>
                    );
                  })}
                </div>
                {more(b.key, items.length)}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function GroupRow({ group }: { group: { groupKey: string; title: string; members: { sessionId: string; botName: string }[]; lastActivityAt: string } }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className="oa-row-hover flex cursor-pointer items-center gap-2 px-3 py-2" onClick={() => setOpen((v) => !v)} data-orca-chat-group>
        {open ? <ChevronDown className="size-3.5 text-ink-3" strokeWidth={1.75} /> : <ChevronRight className="size-3.5 text-ink-3" strokeWidth={1.75} />}
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{group.title}</span>
        <Mono className="text-[11px] text-ink-3">{group.members.length} 个视角</Mono>
        <span className="text-[11px] text-ink-4">{fmtRelative(group.lastActivityAt)}</span>
      </div>
      {open && (
        <div className="divide-y divide-line border-t border-line">
          {group.members.map((m) => (
            <OrcaLink key={m.sessionId} href={`/orca?tab=sessions&session=${m.sessionId}`} className="oa-row-hover flex items-center gap-2 px-3 py-1.5 pl-8 text-[12px]">
              <span className="min-w-0 flex-1 truncate text-ink-2">{m.botName} 的视角</span>
            </OrcaLink>
          ))}
        </div>
      )}
    </div>
  );
}

function SelectedBotWorkbench({
  bot,
  options,
  onMutated,
}: {
  bot: BotRow;
  options: WorkbenchOptions;
  onMutated: () => void;
}) {
  const { nav, go } = useOrcaNav();
  const res = useOrcaResource<BotDetail>(`/api/orca/bots/${encodeURIComponent(bot.id)}`, { refreshMs: 30_000 });
  const [section, setSection] = useState<"items" | "chats" | "automations">("items");

  const detail = res.data;
  const itemsByStatus = (detail?.itemsByStatus ?? {}) as Record<string, ItemDto[]>;
  const chats = detail?.chats as { home: { id: string; title: string; state: string; lastActivityAt: string; href: string }[]; topics: { id: string; title: string; state: string; lastActivityAt: string; href: string }[]; groups: { groupKey: string; title: string; members: { sessionId: string; botName: string }[]; lastActivityAt: string }[] } | undefined;

  return (
    <div className="space-y-3 border-t border-line pt-4" data-orca-bot-workbench>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[14px] font-semibold text-ink">{bot.name}</span>
        <SegmentedControl
          options={[{ value: "items", label: "Items" }, { value: "chats", label: "对话" }, { value: "automations", label: "自动化" }]}
          value={section}
          onChange={(v) => setSection(v as typeof section)}
        />
        <div className="flex-1" />
        {section === "chats" && (
          <NewTopicDialog
            botId={bot.id}
            botName={bot.name}
            instanceName={bot.deploymentInstance?.name}
            projects={options.projects}
            onDone={() => { res.refresh(); onMutated(); }}
          />
        )}
      </div>
      {!detail && res.loading && <LoadingRow />}
      {!detail && res.error && <ErrorRow error={res.error} onRetry={res.refresh} />}
      {detail && section === "items" && (
        <BucketedItems itemsByStatus={itemsByStatus} onOpenItem={(uid) => go({ tab: "bots", bot: bot.id, item: uid })} />
      )}
      {detail && section === "chats" && chats && (
        <div className="space-y-4" data-orca-bot-chats>
          {([
            { key: "home", label: "Home", rows: chats.home },
            { key: "topics", label: "专题话题", rows: chats.topics },
          ] as const).map((g) => (
            <div key={g.key}>
              <div className="mb-1.5 text-[12px] font-medium text-ink-3">{g.label} <Mono className="text-ink-4">{g.rows.length}</Mono></div>
              <div className="divide-y divide-line rounded-[8px] border border-line">
                {g.rows.length === 0 && <div className="px-3 py-3 text-[12px] text-ink-4">暂无</div>}
                {g.rows.map((c) => (
                  <OrcaLink key={c.id} href={c.href} className="oa-row-hover flex items-center gap-2 px-3 py-2">
                    <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{c.title}</span>
                    <span className="text-[11.5px] text-ink-3">{c.state}</span>
                    <span className="text-[11px] text-ink-4">{fmtRelative(c.lastActivityAt)}</span>
                  </OrcaLink>
                ))}
              </div>
            </div>
          ))}
          <div>
            <div className="mb-1.5 text-[12px] font-medium text-ink-3">群组 <Mono className="text-ink-4">{chats.groups.length}</Mono></div>
            <div className="divide-y divide-line rounded-[8px] border border-line">
              {chats.groups.length === 0 && <div className="px-3 py-3 text-[12px] text-ink-4">暂无</div>}
              {chats.groups.map((g) => (
                <GroupRow key={g.groupKey} group={g} />
              ))}
            </div>
          </div>
        </div>
      )}
      {detail && section === "automations" && (
        <div className="overflow-x-auto rounded-[9px] border border-line" data-orca-bot-automations>
          <table className="w-full min-w-[560px] text-[12.5px]">
            <thead>
              <tr className="border-b border-line text-left text-ink-3">
                <th className="px-3 py-2 font-medium">名称</th>
                <th className="px-3 py-2 font-medium">触发</th>
                <th className="px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium">上次运行</th>
                <th className="px-3 py-2 font-medium">下次运行</th>
                <th className="px-3 py-2 font-medium">时区</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {(detail.automations ?? []).length === 0 && (
                <tr><td colSpan={6} className="px-3 py-6 text-center text-ink-4">暂无自动化</td></tr>
              )}
              {(detail.automations ?? []).map((a) => (
                <tr key={a.id}>
                  <td className="px-3 py-1.5 text-ink">{a.name}{a.agent && <Mono className="ml-1.5 text-[11px] text-ink-4">{a.agent}</Mono>}</td>
                  <td className="px-3 py-1.5"><Mono className="text-[11.5px] text-ink-2">{a.rrule ?? "—"}</Mono></td>
                  <td className="px-3 py-1.5">
                    <span className="inline-flex items-center gap-1">
                      <StateDot color={a.enabled ? "green" : "gray"} />
                      {a.enabled ? "启用" : "停用"}
                    </span>
                  </td>
                  <td className="px-3 py-1.5 text-ink-3">{a.lastRunAt ? `${fmtRelative(a.lastRunAt)}${a.lastRunStatus ? ` · ${a.lastRunStatus}` : ""}` : "—"}</td>
                  <td className="px-3 py-1.5 text-ink-3">{a.nextRunAt ? fmtDateTime(a.nextRunAt) : "—"}</td>
                  <td className="px-3 py-1.5 text-ink-3">{a.timezone ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {nav.bot === bot.id && nav.item && (
        <BotItemDrawer botId={bot.id} itemUid={nav.item} onClose={() => go({ tab: "bots", bot: bot.id })} onMutated={() => { res.refresh(); onMutated(); }} />
      )}
    </div>
  );
}

export function BotsView({ nav, options, onMutated }: { nav: OrcaNav; options: WorkbenchOptions; onMutated: () => void }) {
  const { go } = useOrcaNav();
  const res = useOrcaResource<BotRow[]>("/api/orca/bots", { refreshMs: 30_000, unwrapKey: "bots" });
  const { run, pending } = useAction();
  const [instanceId, setInstanceId] = useState("");
  const [roleTag, setRoleTag] = useState("");
  const [q, setQ] = useState("");

  const rows = useMemo(() => res.data ?? [], [res.data]);
  const filtered = useMemo(
    () => rows.filter((r) => {
      if (instanceId && r.deploymentInstance?.id !== instanceId) return false;
      if (roleTag && r.roleTag !== roleTag) return false;
      if (q && !botSearchText(r).includes(q.toLowerCase())) return false;
      return true;
    }),
    [rows, instanceId, roleTag, q],
  );
  const instances = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of rows) if (r.deploymentInstance) m.set(r.deploymentInstance.id, r.deploymentInstance.name);
    return [...m.entries()];
  }, [rows]);
  const roleTags = useMemo(() => [...new Set(rows.map((r) => r.roleTag).filter(Boolean))], [rows]);

  const selectedBot = useMemo(() => {
    if (nav.bot) return rows.find((r) => r.id === nav.bot) ?? null;
    return filtered[0] ?? null;
  }, [rows, filtered, nav.bot]);

  if (!res.data && res.loading) return <LoadingRow />;
  if (!res.data && res.error) return <ErrorRow error={res.error} onRetry={res.refresh} />;

  return (
    <div className="space-y-4" data-orca-bots-view>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={instanceId} onChange={(e) => setInstanceId(e.target.value)} className="w-36">
          <option value="">全部主机</option>
          {instances.map(([id, name]) => (
            <option key={id} value={id}>{name}</option>
          ))}
        </Select>
        <Select value={roleTag} onChange={(e) => setRoleTag(e.target.value)} className="w-32">
          <option value="">全部角色</option>
          {roleTags.map((t) => (
            <option key={t} value={t}>{ROLE_LABEL[t] ?? t}</option>
          ))}
        </Select>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="名称 / 专长…" className="w-44" />
      </div>
      {res.error && <ErrorRow error={res.error} onRetry={res.refresh} />}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        {filtered.length === 0 && <div className="rounded-[9px] border border-line px-3 py-8 text-center text-[12.5px] text-ink-4">没有匹配的 Bot</div>}
        {filtered.map((r) => {
          const status = BOT_STATUS_META[r.status] ?? { label: r.status, color: "gray" as const };
          const selected = selectedBot?.id === r.id;
          return (
            <div
              key={r.id}
              className={`cursor-pointer rounded-[9px] border p-3 ${selected ? "border-line-strong" : "border-line"}`}
              data-orca-bot-card
              onClick={() => go({ tab: "bots", bot: r.id })}
            >
              <div className="flex items-center gap-2">
                <span className="text-[14px] font-semibold text-ink">{r.name}</span>
                <Chip>{ROLE_LABEL[r.roleTag] ?? r.roleTag}</Chip>
                <span className="inline-flex items-center gap-1 text-[12px] text-ink-2">
                  <StateDot color={status.color} />
                  {status.label}
                </span>
                <div className="flex-1" />
                <span onClick={(e) => e.stopPropagation()}>
                  <Select
                    aria-label={`${r.name} 角色分类`}
                    value={r.roleTag}
                    disabled={pending}
                    onChange={(e) => {
                      void run(() => updateBotRoleTagAction(r.id, e.target.value as BotRoleTag), {
                        success: `已更新「${r.name}」角色分类`,
                        refresh: false,
                        onSuccess: () => { res.refresh(); onMutated(); },
                      });
                    }}
                    className="h-7 w-auto min-w-[104px] text-[12px]"
                  >
                    {BOT_ROLE_TAGS.map((t) => (
                      <option key={t} value={t}>{ROLE_LABEL[t] ?? t}</option>
                    ))}
                  </Select>
                </span>
              </div>
              {r.specialty && <div className="mt-1.5 line-clamp-2 text-[12.5px] leading-relaxed text-ink-2">{r.specialty}</div>}
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-2">
                {r.deploymentInstance && <span>部署于 {r.deploymentInstance.name}</span>}
                {r.schedulableInstances.length > 0 && (
                  <span className="text-ink-3">可调度主机：{r.schedulableInstances.map((i) => i.name).join("、")}</span>
                )}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-2">
                <span className="inline-flex items-center gap-1">人格 <DepMark value={r.deps.soul} /></span>
                <span className="inline-flex items-center gap-1">记忆 <DepMark value={r.deps.memory} /></span>
                <span className="inline-flex items-center gap-1">技能 <DepMark value={r.deps.skills} /></span>
                <span className="inline-flex items-center gap-1">自有工具 <DepMark value={r.deps.ownTools} /></span>
                <span className="inline-flex items-center gap-1">Home 工作区 <DepMark value={r.deps.homeWorkspace} /></span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-ink-2">
                <span className="inline-flex items-center gap-1">
                  活跃 Item <StateDot color={r.activeItemCount > 0 ? "blue" : "gray"} /> <Mono>{r.activeItemCount}</Mono>
                </span>
                <span>对话 <Mono>{r.chatCount}</Mono></span>
                <span className="text-ink-4">同步 {fmtRelative(r.lastSyncedAt)}</span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-line pt-2" onClick={(e) => e.stopPropagation()}>
                {r.mountedProjects.length === 0 && <span className="text-[12px] text-ink-4">未挂载到任何 OA 项目</span>}
                {r.mountedProjects.map((mp) => (mp.restricted ? (
                  // 无权查看的私有 OA 项目：只显示脱敏占位，不给链接
                  <span
                    key={mp.projectId}
                    className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-ink-4"
                    data-orca-restricted-project
                  >
                    <span>{mp.projectName}</span>
                    {mp.isPrimary && <Star className="size-2.5 fill-current text-ink-4" />}
                  </span>
                ) : (
                  <Link
                    key={mp.projectId}
                    href={`/pms/projects/${mp.projectId}?view=orca`}
                    className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-[11.5px] text-ink-2 hover:text-ink"
                  >
                    <Mono className="text-[10.5px] text-ink-3">{mp.projectCode}</Mono>
                    <span>{mp.projectName}</span>
                    {mp.isPrimary && <Star className="size-2.5 fill-current text-ink-3" />}
                  </Link>
                )))}
                <div className="flex-1" />
                <MountBotProjectsDialog bot={r} allBots={rows} projects={options.projects} onDone={() => { res.refresh(); onMutated(); }} />
              </div>
            </div>
          );
        })}
      </div>
      {selectedBot && (
        <SelectedBotWorkbench bot={selectedBot} options={options} onMutated={() => { res.refresh(); onMutated(); }} />
      )}
    </div>
  );
}
