import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, OrcaPluginError, recordOrcaDeniedAudit, type OrcaActor } from "@/lib/orca/guard";
import { accessibleOaProject, canSeeOaProject, cleanRequired, RESTRICTED_OA_PROJECT, cleanText, resolveV3Access, stripJsonHostPaths, stripMemberSensitive } from "@/lib/orca/v3/access";
import { mmddHm } from "@/lib/orca/v3/view-helpers";
import { hideSessionHostForNonOwner, mapSessionSummary } from "@/lib/orca/service";
import { taskCode } from "@/lib/pms/task-project";
import { WORKER_ITEM_LINK_KINDS } from "@/lib/orca/v3/ui-shared";
import { HIDDEN_ORCA_BOT_NAME, loadBotNameHistory, redactBotIdentityDeep, redactBotIdentityText, type HiddenBotIdentity } from "@/lib/orca/bot-identity";
import { ownsSessionRow, privateSessionOr } from "@/lib/orca/ownership";
import { visibleBotId, type VisibleBotId } from "@/lib/orca/visible-bot-shared";
import { loadOpaqueGroupKeys, loadStaleInstanceIds } from "@/lib/orca/v3/session-link";
import { opaqueGroupKey } from "@/lib/orca/v3/session-derive";
import { loadVisibleProjectIdentities } from "@/lib/orca/v3/project-identity";

export type V3SessionListInput = {
  q?: string; cursor?: string; limit?: number; offset?: number;
  botId?: string; repoId?: string; hostId?: string; instanceId?: string; kind?: string; scope?: "all"|"shared"|"private"; projectId?: string; orcaProjectId?: string;
};

function rowText(r: { title: string; lastAsked: string | null; lastSaid: string | null }, entries: { content: string }[]) {
  return { title: r.title, lastAsked: r.lastAsked, lastSaid: r.lastSaid, entries };
}

/** 派出该会话的 Bot 事项；看不到那只 Bot 的人拿到 null */
export type SessionItemRefDTO = { botId: VisibleBotId; uid: string; number: number | null };

export async function listV3Sessions(client: DbClient, user: OrcaActor, input: V3SessionListInput) {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);
  if (input.projectId && !access.projectIds.has(input.projectId)) {
    await recordOrcaDeniedAudit(client, user, "orca_session", `v3_sessions:project=${input.projectId.slice(0, 80)}`, `越权访问被拦截：按无权项目筛选 Orca 会话（projectId: ${input.projectId.slice(0, 80)}）`);
    throw new OrcaPluginError(403, "forbidden", "无权查看该项目的 Orca 会话");
  }
  // 按无权 Bot 筛选与按未知 Bot 筛选不可区分：一律空列表
  if (input.botId && !access.scope.botIds.has(input.botId)) return { items: [], total: 0, nextCursor: null };
  const limit = Math.max(1, Math.min(100, input.limit ?? 40));
  const offset = Math.max(0, input.offset ?? 0);
  const q = input.q?.trim().slice(0, 120) || "";
  const clauses: Record<string, unknown>[] = [];
  // 可见性 = 自有主机 ∪ 可用 Bot ∪ 成员规则共享项目（结构化并集，无任何全量回退）
  const visibilityOr: Record<string, unknown>[] = privateSessionOr(access.scope) as Record<string, unknown>[];
  if (access.projectIds.size) visibilityOr.push({ sharedProjectId: { in: [...access.projectIds] } });
  if (!visibilityOr.length) return { items: [], total: 0, nextCursor: null };
  clauses.push({ OR: visibilityOr });
  if (input.scope === "shared") clauses.push({ sharedProjectId: { not: null } });
  if (input.scope === "private") clauses.push({ sharedProjectId: null });
  if (input.projectId) clauses.push({ sharedProjectId: input.projectId });
  if (input.orcaProjectId) {
    // 逻辑项目筛选：仅当该项目对当前用户可见（自有或成员规则）时才生效，setup 只取自有实例上的
    const orcaVisible = access.ownedOrcaProjectIds.has(input.orcaProjectId) || access.orcaProjectIds.has(input.orcaProjectId);
    if (!orcaVisible) return { items: [], total: 0, nextCursor: null };
    const [setupRows, bindingRows] = await Promise.all([
      client.orcaHostSetup.findMany({ where: { projectId: input.orcaProjectId, removedAt: null, instanceId: { in: [...access.scope.ownedInstanceIds] } }, select: { id: true } }),
      client.projectOrcaBinding.findMany({ where: { orcaProjectRefId: input.orcaProjectId }, select: { projectId: true } }),
    ]);
    const setupIds = setupRows.map((s) => s.id);
    const visibleBoundOaIds = bindingRows
      .map((b) => b.projectId)
      .filter((pid) => access.projectIds.has(pid) && canSeeOaProject(access, pid));
    const orcaClause: Record<string, unknown>[] = [];
    if (access.ownedOrcaProjectIds.has(input.orcaProjectId)) orcaClause.push({ orcaProjectRefId: input.orcaProjectId });
    if (setupIds.length) orcaClause.push({ hostSetupId: { in: setupIds } });
    if (visibleBoundOaIds.length) orcaClause.push({ sharedProjectId: { in: visibleBoundOaIds } });
    if (orcaClause.length) clauses.push({ OR: orcaClause });
  }
  if (input.botId) clauses.push({ botId: input.botId });
  if (input.repoId) clauses.push({ repoId: input.repoId });
  // 按他人主机 / 实例过滤视同无结果，不构成存在性探针
  if ((input.hostId && !access.scope.ownedHostIds.has(input.hostId)) || (input.instanceId && !access.scope.ownedInstanceIds.has(input.instanceId))) return { items: [], total: 0, nextCursor: null };
  if (input.hostId) clauses.push({ hostId: input.hostId });
  if (input.instanceId) clauses.push({ instanceId: input.instanceId });
  if (input.kind && ["bot_chat","workspace_agent","worker_dispatch","terminal"].includes(input.kind)) clauses.push({ sessionKind: input.kind });
  if (input.kind === "group_chat") clauses.push({ OR: [{ chatKind: "group" }, { groupKey: { not: null } }] });
  if (q) clauses.push({ OR: [{ title: { contains: q } }, { lastAsked: { contains: q } }, { lastSaid: { contains: q } }, { entries: { some: { content: { contains: q } } } }] });
  const rows = await client.orcaSession.findMany({
    where: clauses.length ? { AND: clauses } : {},
    include: {
      host: { select: { name: true } }, bot: { select: { name: true } }, repo: { select: { displayName: true } }, sharedProject: { select: { name: true, code: true } },
      entries: q ? { orderBy: { seq: "asc" }, take: 200, select: { content: true, seq: true } } : false,
    },
    orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
    take: 2000,
  });
  // 共享会话所属的无权 Bot：当前名称 + 更名留痕里的历史名称。关键字按脱敏后的文本匹配——拿私有 Bot 的新旧名都搜不到它的会话
  const botNameHistory = await loadBotNameHistory(client, rows.filter((s) => !!s.botId && !access.scope.botIds.has(s.botId)).map((s) => s.botId));
  const hiddenBotsOf = (s: { botId: string | null; bot: { name: string } | null }): HiddenBotIdentity[] =>
    s.botId && !access.scope.botIds.has(s.botId) ? [{ botId: s.botId, name: s.bot?.name ?? "", virtualUserId: null, aliases: botNameHistory.get(s.botId) ?? [] }] : [];
  const filteredRows = q
    ? rows.filter((r) => {
        const hiddenBots = hiddenBotsOf(r);
        const shown = (v: string | null | undefined) => (hiddenBots.length ? redactBotIdentityText(v ?? "", hiddenBots, { strict: true }) : v ?? "");
        return shown(rowText(r, r.entries).title).includes(q) || shown(r.lastAsked).includes(q) || shown(r.lastSaid).includes(q) || r.entries.some((e) => shown(e.content).includes(q));
      })
    : rows;

  // 先按 orcaSessionId 去重，再分页； owning instance 行优先。
  const unique = new Map<string, typeof filteredRows[number]>();
  for (const s of filteredRows) {
    const old = unique.get(s.orcaSessionId);
    if (!old || (!!s.instanceId && !old.instanceId)) unique.set(s.orcaSessionId, s);
  }
  const conversationRows = new Map<string, typeof filteredRows[number]>();
  for (const row of unique.values()) {
    const key = row.groupKey ?? `session:${row.id}`;
    const old = conversationRows.get(key);
    if (!old || row.lastActivityAt.getTime() > old.lastActivityAt.getTime() || (row.lastActivityAt.getTime() === old.lastActivityAt.getTime() && row.id < old.id)) conversationRows.set(key, row);
  }
  let deduped = [...conversationRows.values()].sort((a,b)=> b.lastActivityAt.getTime()-a.lastActivityAt.getTime() || a.id.localeCompare(b.id));
  if (input.cursor) {
    const [ts, id] = input.cursor.split("|");
    const t = Number(ts);
    deduped = deduped.filter((r) => r.lastActivityAt.getTime() < t || (r.lastActivityAt.getTime() === t && r.id > id));
  }
  const total = deduped.length;
  const page = deduped.slice(offset, offset + limit);

  const setupIds = page.map((r)=>r.hostSetupId).filter((x): x is string =>!!x);
  const setups = await client.orcaHostSetup.findMany({ where: { id: { in: setupIds }, removedAt: null }, include: { instance: { select: { name: true } } } });
  const setupById = new Map(setups.map((s)=>[s.id,s]));
  // 逻辑项目名从查看者可见的有效检出重算（手工名保留）：不带出失效检出 / 他人检出派生的名称
  const projectIdentities = await loadVisibleProjectIdentities(client, setups.map((s) => s.projectId), access.scope.ownedInstanceIds);
  // 群会话来源实例已失效（节点删除）或不属于查看者时，groupKey 换成不透明短哈希；按库里的完整分组判定（与搜索词 / 分页 / 去重无关），
  // 同一分组在任何筛选条件下得到的都是同一个键
  const opaqueGroupKeys = await loadOpaqueGroupKeys(client, page.map((r) => r.groupKey), access.scope);
  const pageInstanceIds = [...new Set(page.map((r) => r.instanceId).filter((x): x is string => !!x))];
  const instanceRows = pageInstanceIds.length ? await client.orcaInstance.findMany({ where: { id: { in: pageInstanceIds } }, select: { id: true, name: true } }) : [];
  // stale 实例（节点 / 主机已删除）的 id / 名称不进会话列表
  const stalePageInstanceIds = await loadStaleInstanceIds(client, [...pageInstanceIds, ...setups.map((s) => s.instanceId)]);
  const instanceNameById = new Map(instanceRows.filter((i) => !stalePageInstanceIds.has(i.id)).map((i) => [i.id, i.name]));
  const sessionIds = page.map((r)=>r.id);
  const dispatchIds = page.map((r)=>r.dispatchId).filter((x): x is string =>!!x);
  const linkedRuns = await client.taskOrcaRun.findMany({ where: { OR: [
    { sourceSessionId: { in: sessionIds } }, { planSessionId: { in: sessionIds } }, { devSessionId: { in: sessionIds } }, { qaSessionId: { in: sessionIds } }, { remoteDispatchId: { in: dispatchIds } },
  ] }, include: { task: { select: { id: true, no: true, project: { select: { code: true } } } } } });
  // plan/dev/qaSessionId 存的是 OA OrcaSession.id；OA 任务编码只对按 PMS 范围可见该项目的用户展示（orca:admin 也不例外）。
  const visibleRuns = linkedRuns.filter((r)=>accessibleOaProject(access,r.projectId) && canSeeOaProject(access, r.projectId));

  // E7：worker/item 上下文
  const pageDispatchIds = page.map((r) => r.dispatchId).filter((x): x is string => !!x);
  const itemLinkRows = pageDispatchIds.length ? await client.orcaBotItemLink.findMany({ where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] }, ref: { in: pageDispatchIds } }, include: { item: { select: { botId: true, uid: true, number: true } } } }) : [];
  const itemByDispatch = new Map(itemLinkRows.map((l) => [l.ref, l.item]));
  const worktreeKeys = page.map((r) => r.worktreeKey).filter((x): x is string => !!x);
  const worktreeRows = worktreeKeys.length ? await client.orcaWorktree.findMany({ where: { removedAt: null, OR: page.filter((r) => r.worktreeKey && r.instanceId).map((r) => ({ instanceId: r.instanceId!, workspaceKey: r.worktreeKey! })) }, select: { instanceId: true, workspaceKey: true, branch: true } }) : [];
  const branchByWt = new Map(worktreeRows.map((w) => [`${w.instanceId}|${w.workspaceKey}`, w.branch]));
  const titleCounts = new Map<string, number>();
  for (const r of page) titleCounts.set(r.title, (titleCounts.get(r.title) ?? 0) + 1);

  const items = page.map((s) => {
    // 共享会话对项目成员可见，但其 Bot 仅对所有者 / 被授权人可见：无权者拿不到 Bot id、名称与工作项归属
    const botHidden = !!s.botId && !access.scope.botIds.has(s.botId);
    const hiddenBots = hiddenBotsOf(s);
    const sharedVisible = !s.sharedProjectId || canSeeOaProject(access, s.sharedProjectId);
    const base = mapSessionSummary(sharedVisible ? s : { ...s, sharedProject: s.sharedProject ? { name: RESTRICTED_OA_PROJECT.name, code: "" } : null }, access.scope);
    const setup = s.hostSetupId ? setupById.get(s.hostSetupId) : null;
    const linked = visibleRuns.find((r)=>r.sourceSessionId===s.id || r.planSessionId===s.id || r.devSessionId===s.id || r.qaSessionId===s.id || (!!s.dispatchId && r.remoteDispatchId===s.dispatchId));
    const matchedEntry = q ? s.entries.find((e)=>e.content.includes(q)) : null;
    const scalarMatch = q ? (s.title.includes(q) ? s.title : s.lastAsked?.includes(q) ? s.lastAsked : s.lastSaid?.includes(q) ? s.lastSaid : null) : null;
    const typeKey = s.chatKind === "group" || s.groupKey ? "group_chat" : ["bot_chat","workspace_agent","worker_dispatch","terminal"].includes(s.sessionKind) ? s.sessionKind : "bot_chat";
    const wtBranch = s.instanceId && s.worktreeKey ? branchByWt.get(`${s.instanceId}|${s.worktreeKey}`) ?? null : null;
    const needsFallbackTitle = !s.title.trim() || s.title === "未命名会话" || (titleCounts.get(s.title) ?? 0) > 1;
    const displayTitle = needsFallbackTitle
      ? `${botHidden ? HIDDEN_ORCA_BOT_NAME : s.bot?.name ?? s.worktreeName ?? "会话"} · ${s.agent ?? "agent"} · ${mmddHm(s.lastActivityAt)}`
      : s.title;
    const item = s.dispatchId ? itemByDispatch.get(s.dispatchId) ?? null : null;
    const itemBotId = visibleBotId(access.scope, item?.botId);
    return redactBotIdentityDeep(stripJsonHostPaths({
      ...base,
      // 无权查看的私有 OA 项目：不带出真实 id / 名称 / 编码，只标记「已共享到受限项目」
      ...(sharedVisible ? {} : { sharedProjectId: null, sharedProjectCode: null, sharedProjectRestricted: true }),
      displayTitle: cleanRequired(displayTitle),
      typeKey,
      branch: s.branch ?? wtBranch,
      item: item && itemBotId ? { botId: itemBotId, uid: item.uid, number: item.number } : null,
      workerDispatchId: s.dispatchId ?? null,
      messageCountText: s.isPartialTail ? `至少 ${s.messageCount} 条` : `${s.messageCount} 条`,
      instanceId: s.instanceId && !stalePageInstanceIds.has(s.instanceId) ? s.instanceId : null,
      instanceName: setup?.instance?.name && !stalePageInstanceIds.has(setup.instanceId) ? cleanRequired(setup.instance.name) : s.instanceId && instanceNameById.get(s.instanceId) ? cleanRequired(instanceNameById.get(s.instanceId)!) : null,
      projectName: setup?.projectId && projectIdentities.get(setup.projectId)?.name ? cleanRequired(projectIdentities.get(setup.projectId)!.name!) : null,
      chatKind: s.chatKind,
      groupKey: s.groupKey && opaqueGroupKeys.has(s.groupKey) ? opaqueGroupKey(s.groupKey) : s.groupKey,
      dispatchId: s.dispatchId,
      linkedTaskId: linked?.taskId ?? null,
      linkedTaskCode: linked ? taskCode(linked.task) : null,
      snippet: q ? cleanText(matchedEntry?.content ?? scalarMatch)?.slice(0,240) ?? null : null,
    } satisfies { item: SessionItemRefDTO | null } & Record<string, unknown>), hiddenBots, { strict: true });
  });
  const last = items[items.length-1];
  const lastRow = last ? page[page.length-1] : null;
  const strippedItems = items.map((item, i) => {
    const row = page[i];
    const owned = ownsSessionRow(access.scope, row);
    // 外部节点 / 主机 / 实例信息只给该节点的接入人（Bot 所有者不等于节点接入人）
    return hideSessionHostForNonOwner(owned ? item : stripMemberSensitive(item), !!row.hostId && access.scope.ownedHostIds.has(row.hostId));
  });
  return { items: strippedItems, total, nextCursor: lastRow && offset+limit<total ? `${lastRow.lastActivityAt.getTime()}|${lastRow.id}` : null };
}
