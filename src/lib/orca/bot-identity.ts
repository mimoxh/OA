/**
 * 私有 Orca Bot 身份脱敏（v5 铁律：挂载/指派不等于授权）。
 *
 * 任务负责人、研发运行、共享会话等业务对象对项目成员可见，但其背后的 Bot 仅对
 * 所有者与被授权人可见。本模块给各序列化出口提供统一的「无权 Bot 身份」集合与脱敏函数：
 * 无权查看者拿不到 Bot id、名称与虚拟用户 id，只看到通用占位。
 */
import type { DbClient } from "@/lib/db";
import { accessibleBotWhere } from "./ownership";

/** 无权查看的 Orca 虚拟负责人对外统一显示名 */
export const HIDDEN_ORCA_BOT_NAME = "Orca Bot";
/** 无权查看的 Orca 虚拟负责人对外统一占位 id；写入口收到它视为「负责人未改动」 */
export const HIDDEN_ORCA_ASSIGNEE_ID = "orca-bot-hidden";

/**
 * userName：Bot 虚拟用户在 User 表里的显示名（如「Orca · 岚」），任务动态 / 通知里出现的是它而不是 Bot 原名；
 * aliases：负责人变更留痕里记下的历史名称（Bot 事后更名，旧动态里仍是旧名）
 */
export type HiddenBotIdentity = { botId: string; name: string; virtualUserId: string | null; userName?: string | null; aliases?: readonly string[] };

const BOT_IDENTITY_SELECT = { id: true, name: true, virtualUser: { select: { userId: true, user: { select: { name: true } } } } } as const;
const toHiddenIdentity = (b: { id: string; name: string; virtualUser: { userId: string; user: { name: string } } | null }): HiddenBotIdentity => ({
  botId: b.id,
  name: b.name,
  virtualUserId: b.virtualUser?.userId ?? null,
  userName: b.virtualUser?.user.name ?? null,
});

const ORCA_USER_PREFIX = /^Orca\s*·\s*/;

/** 该 Bot 可能以整体形式出现的全部名称：Bot 原名、虚拟用户显示名、「Orca · <名>」，以及留痕记下的历史名称 */
function identityNames(h: HiddenBotIdentity): string[] {
  const out = new Set<string>();
  for (const raw of [h.userName, h.name, ...(h.aliases ?? [])]) {
    const full = raw?.trim();
    if (!full) continue;
    const bare = full.replace(ORCA_USER_PREFIX, "").trim();
    out.add(full);
    if (bare) out.add(bare).add(`Orca · ${bare}`);
  }
  out.delete(HIDDEN_ORCA_BOT_NAME);
  return [...out];
}

/** 给定 Bot id / 虚拟用户 id 中，当前查看者既非所有者也未获授权的那部分 */
export async function loadHiddenBotIdentities(
  client: DbClient,
  viewer: { id: string },
  refs: { botIds?: readonly (string | null | undefined)[]; userIds?: readonly (string | null | undefined)[] },
): Promise<HiddenBotIdentity[]> {
  const botIds = [...new Set((refs.botIds ?? []).filter((x): x is string => !!x))];
  const userIds = [...new Set((refs.userIds ?? []).filter((x): x is string => !!x))];
  if (!botIds.length && !userIds.length) return [];
  const rows = await client.orcaBot.findMany({
    where: {
      AND: [
        { OR: [...(botIds.length ? [{ id: { in: botIds } }] : []), ...(userIds.length ? [{ virtualUser: { userId: { in: userIds } } }] : [])] },
        { NOT: accessibleBotWhere(viewer.id) },
      ],
    },
    select: BOT_IDENTITY_SELECT,
  });
  return rows.map(toHiddenIdentity);
}

/** 虚拟用户 id → 无权 Bot 身份（用于任务负责人 / 评论作者等 User 维度的出口） */
export async function loadHiddenOrcaVirtualUsers(
  client: DbClient,
  viewer: { id: string },
  userIds: readonly (string | null | undefined)[],
): Promise<Map<string, HiddenBotIdentity>> {
  const hidden = await loadHiddenBotIdentities(client, viewer, { userIds });
  return new Map(hidden.filter((h) => h.virtualUserId).map((h) => [h.virtualUserId!, h]));
}

/**
 * 负责人变更的结构化留痕（AuditLog.entityType）：detail 为 JSON `{ from, to, fromName, toName }`
 * （用户 id + 当时的显示名，Bot 事后更名也能溯源旧名），不进任务动态列表
 */
export const TASK_ASSIGNEE_AUDIT = "task_assignee";
/**
 * 任务动态里带人名的结构化文案：奇数捕获组是固定文字，偶数捕获组是人名槽位。
 * 现行写入只有「将任务指派给 <名>」，其余是历史 / 外部写入过的同类格式。
 */
const ACTIVITY_SLOT_PATTERNS = [
  /^(将任务指派给 )([\s\S]+)$/,
  /^(负责人由 )(.+?)( (?:改为|变更为) )(.+)$/,
  /^((?:添加|移除)了协作者 )(.+)$/,
] as const;
const matchActivity = (detail: string | null | undefined) => {
  for (const re of ACTIVITY_SLOT_PATTERNS) {
    const m = detail?.match(re);
    if (m) return m.slice(1);
  }
  return null;
};
/** 动态文案里的全部人名槽位（去空白） */
const activitySlots = (detail: string | null | undefined): string[] => (matchActivity(detail) ?? []).filter((_, i) => i % 2 === 1).map((x) => x.trim()).filter(Boolean);
/** 逐个槽位判断，命中的换成通用占位，其余文字原样拼回 */
const replaceActivitySlots = (detail: string, hide: (slot: string) => boolean): string => {
  const parts = matchActivity(detail);
  return parts ? parts.map((part, i) => (i % 2 === 1 && hide(part.trim()) ? HIDDEN_ORCA_BOT_NAME : part)).join("") : detail;
};

export function taskAssigneeAuditDetail(from: { id: string; name: string } | null, to: { id: string; name: string } | null): string {
  return JSON.stringify({ from: from?.id ?? null, to: to?.id ?? null, fromName: from?.name ?? null, toName: to?.name ?? null });
}

type AssigneeAudit = { from: string | null; to: string | null; fromName: string | null; toName: string | null };
function parseAssigneeAudit(detail: string | null): AssigneeAudit {
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  try {
    const v = JSON.parse(detail ?? "") as Record<string, unknown>;
    return { from: str(v.from), to: str(v.to), fromName: str(v.fromName), toName: str(v.toName) };
  } catch {
    return { from: null, to: null, fromName: null, toName: null };
  }
}

export type TaskActivityRedaction = {
  /** 与这些任务实际关联过的无权 Bot（含留痕里的历史名称） */
  hidden: HiddenBotIdentity[];
  /**
   * 任务动态文案脱敏：只处理结构化指派槽位，其余文案（标题 / 状态等）原样返回。
   * taskId 用于升级前只存 `{ from, to }` 的留痕：该任务上对不上真人 / 有权 Bot 的槽位一律视为无权 Bot 的历史旧名。
   */
  redact: (detail: string, taskId?: string) => string;
};

/**
 * 任务动态（AuditLog entityType=task）的脱敏上下文。精确关联，绝不拿全库 Bot 名去扫自由文本：
 * - 传入的用户 id（当前负责人 / 子任务负责人 / 评论作者 / 动态操作人）对应的 Bot；
 * - 负责人变更留痕（TASK_ASSIGNEE_AUDIT）里出现过的历史负责人及当时名称，改派、卸载、更名后仍在；
 * - 任务及子任务研发运行的负责 Bot 与事件（含会诊）里的 Bot；
 * - 每一条带人名槽位的动态（「将任务指派给 <名>」等）逐条处理（不看时间窗口、不看是否被后续改派覆盖）：槽位整体等于上述任一名称，
 *   或等于某个无权 Bot 的当前名称 / 虚拟用户名即替换；「Orca · <名>」形态的槽位默认拒绝，只有对得上查看者有权的 Bot 才保留；
 * - 升级前的留痕只有 `{ from, to }`、没记名称：无权 Bot 事后更名，旧名已无处可查。这类任务上的槽位改为默认拒绝——
 *   只有等于在册真人姓名、留痕里其他人的名称或查看者有权 Bot 的名称才保留。
 */
export async function loadTaskActivityRedaction(
  client: DbClient,
  viewer: { id: string },
  input: { taskIds: readonly string[]; userIds?: readonly (string | null | undefined)[]; details?: readonly (string | null | undefined)[] },
): Promise<TaskActivityRedaction> {
  const taskIds = [...new Set(input.taskIds.filter(Boolean))];
  const [runs, assigneeLogs] = taskIds.length
    ? await Promise.all([
        client.taskOrcaRun.findMany({ where: { taskId: { in: taskIds } }, select: { assignedBotId: true, events: { select: { actorBotId: true } } } }),
        client.auditLog.findMany({ where: { entityType: TASK_ASSIGNEE_AUDIT, entityId: { in: taskIds } }, select: { detail: true, entityId: true } }),
      ])
    : [[], []];
  const history = assigneeLogs.map((l) => ({ ...parseAssigneeAudit(l.detail), taskId: l.entityId }));
  const runBotIds = runs.flatMap((r) => [r.assignedBotId, ...r.events.map((e) => e.actorBotId)]);
  const direct = await loadHiddenBotIdentities(client, viewer, { botIds: runBotIds, userIds: [...(input.userIds ?? []), ...history.flatMap((h) => [h.from, h.to])] });

  // 留痕里的历史名称：属于无权 Bot 的并入其别名；属于其他人（真人 / 有权 Bot）的记为「已知可见」
  const byUser = new Map(direct.filter((h) => h.virtualUserId).map((h) => [h.virtualUserId!, { ...h, aliases: [...(h.aliases ?? [])] }]));
  const knownVisible = new Set<string>();
  for (const h of history) {
    for (const [id, name] of [[h.from, h.fromName], [h.to, h.toName]] as const) {
      if (!id || !name) continue;
      const bot = byUser.get(id);
      if (bot) bot.aliases.push(name);
      else knownVisible.add(name.trim());
    }
  }
  const hidden: HiddenBotIdentity[] = direct.map((h) => (h.virtualUserId ? byUser.get(h.virtualUserId)! : h));
  const hiddenNames = new Set(hidden.flatMap(identityNames));

  // 没有留痕的旧动态：槽位整体等于某个 Bot 的名称才算命中（按槽位精确查，不扫正文）
  const slots = [...new Set((input.details ?? []).flatMap(activitySlots).filter((x) => !hiddenNames.has(x)))];
  const lookup = slots.filter((n) => !knownVisible.has(n) || ORCA_USER_PREFIX.test(n));
  if (lookup.length) {
    const bots = await client.orcaBot.findMany({
      where: { OR: [{ name: { in: lookup.map((n) => n.replace(ORCA_USER_PREFIX, "").trim()) } }, { virtualUser: { user: { name: { in: lookup } } } }] },
      select: { ...BOT_IDENTITY_SELECT, id: true },
    });
    const accessible = bots.length
      ? new Set((await client.orcaBot.findMany({ where: { AND: [{ id: { in: bots.map((b) => b.id) } }, accessibleBotWhere(viewer.id)] }, select: { id: true } })).map((b) => b.id))
      : new Set<string>();
    const seen = new Set(hidden.map((h) => h.botId));
    for (const b of bots) {
      const identity = toHiddenIdentity(b);
      if (accessible.has(b.id)) for (const n of identityNames(identity)) knownVisible.add(n);
      else if (!seen.has(b.id) && identityNames(identity).some((n) => lookup.includes(n))) {
        hidden.push(identity);
        for (const n of identityNames(identity)) hiddenNames.add(n);
      }
    }
  }

  // 只存 `{ from, to }` 的旧留痕：指向无权 Bot 却没记当时名称的任务，槽位默认拒绝
  const namelessTasks = new Set(
    history.filter((h) => ([[h.from, h.fromName], [h.to, h.toName]] as const).some(([id, name]) => !!id && !name && byUser.has(id))).map((h) => h.taskId),
  );
  const humanNames = new Set<string>();
  if (namelessTasks.size) {
    const unknown = [...new Set((input.details ?? []).flatMap(activitySlots))].filter((n) => !hiddenNames.has(n) && !knownVisible.has(n));
    if (unknown.length) {
      for (const u of await client.user.findMany({ where: { name: { in: unknown }, isBot: false }, select: { name: true } })) humanNames.add(u.name.trim());
    }
  }
  // 详情页不传 taskId：传入的任务（本任务 + 子任务）里只要有一条这样的留痕就按默认拒绝处理
  const strictFor = (taskId?: string) => (taskId ? namelessTasks.has(taskId) : namelessTasks.size > 0);

  const redact = (detail: string, taskId?: string): string => {
    const strict = strictFor(taskId);
    return replaceActivitySlots(
      detail,
      (slot) => hiddenNames.has(slot) || (ORCA_USER_PREFIX.test(slot) && !knownVisible.has(slot)) || (strict && !knownVisible.has(slot) && !humanNames.has(slot)),
    );
  };
  return { hidden, redact };
}

/** 任务动态文案脱敏（纯函数版）：结构化指派槽位整体等于无权 Bot 名（任意长度，含单字）时换成占位，其余文案原样返回 */
export function redactTaskActivityDetail(detail: string, hidden: readonly HiddenBotIdentity[]): string {
  const names = new Set(hidden.flatMap(identityNames));
  return replaceActivitySlots(detail, (slot) => names.has(slot));
}

/** Orca 审计文案里带 Bot 名的结构化槽位 */
const AUDIT_BOT_QUOTE_RE = /(Bot|请求)「([^」]*)」/g;
const AUDIT_BOT_LIST_RE = /(专职 Bot 团队：|装配 Bot：)([^\n]*)$/;

/**
 * 审计列表（设置 › 操作审计）对当前查看者的脱敏：`task` 行按任务动态规则处理指派槽位；`orca_*` 行里的 Bot 名槽位
 * （`Bot「<名>」`、`请求「<名>」`、`专职 Bot 团队：…`、`装配 Bot：…`）默认拒绝——只有对得上查看者有权 Bot 的当前名称才保留，
 * 其余（含已更名的旧名）一律显示为通用占位。`orca_session` 行（共享 / 续聊 / 转任务 / 沉淀文档）带着会话标题：
 * 按 entityId 找到会话，其 Bot 对查看者不可见时，整条文案按该 Bot 的名称做会话标题同款脱敏。超级管理员同样适用。
 */
export async function redactAuditDetailsForViewer<T extends { entityType: string; entityId: string; detail: string | null }>(
  client: DbClient,
  viewer: { id: string },
  rows: readonly T[],
): Promise<T[]> {
  const taskRows = rows.filter((r) => r.entityType === "task" && activitySlots(r.detail).length > 0);
  const orcaRows = rows.filter((r) => r.entityType.startsWith("orca_") && r.detail);
  if (!taskRows.length && !orcaRows.length) return [...rows];
  const sessionIds = [...new Set(orcaRows.filter((r) => r.entityType === "orca_session").map((r) => r.entityId))];
  const sessions = sessionIds.length ? await client.orcaSession.findMany({ where: { id: { in: sessionIds } }, select: { id: true, botId: true } }) : [];
  const sessionHidden = new Map((await loadHiddenBotIdentities(client, viewer, { botIds: sessions.map((s) => s.botId) })).map((h) => [h.botId, h]));
  const hiddenBySession = new Map(sessions.flatMap((s) => (s.botId && sessionHidden.has(s.botId) ? [[s.id, sessionHidden.get(s.botId)!] as const] : [])));
  const [task, visibleBots] = await Promise.all([
    taskRows.length ? loadTaskActivityRedaction(client, viewer, { taskIds: taskRows.map((r) => r.entityId), details: taskRows.map((r) => r.detail) }) : null,
    orcaRows.length ? client.orcaBot.findMany({ where: accessibleBotWhere(viewer.id), select: { name: true } }) : [],
  ]);
  const visible = new Set(visibleBots.map((b) => b.name.trim()));
  const keep = (name: string) => (visible.has(name.trim()) ? name : HIDDEN_ORCA_BOT_NAME);
  const redactOrca = (detail: string) =>
    detail
      .replace(AUDIT_BOT_QUOTE_RE, (_m, lead: string, name: string) => `${lead}「${keep(name)}」`)
      .replace(AUDIT_BOT_LIST_RE, (_m, lead: string, list: string) =>
        list.trim() === "无"
          ? `${lead}${list}`
          : `${lead}${list.split("、").map((part) => { const primary = part.endsWith("(主责)"); const kept = keep(primary ? part.slice(0, -4) : part); return primary ? `${kept}(主责)` : kept; }).join("、")}`,
      );
  return rows.map((r) => {
    if (!r.detail) return r;
    if (r.entityType === "task" && task) return { ...r, detail: task.redact(r.detail, r.entityId) };
    if (r.entityType.startsWith("orca_")) {
      const bot = r.entityType === "orca_session" ? hiddenBySession.get(r.entityId) : undefined;
      const detail = redactOrca(r.detail);
      return { ...r, detail: bot ? redactBotIdentityText(detail, [bot], { strict: true }) : detail };
    }
    return r;
  });
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * 文本内出现的无权 Bot 名称替换为通用占位，id / 虚拟用户 id 直接抹除。名称不限长度。
 * - 默认：单字名称（如「岚」）只在独立成词时替换（前后不是文字 / 数字），避免把「山岚」这类普通词改坏；
 * - strict：用于「这段内容本身就属于该 Bot」的出口（它自己的会话标题 / 摘要）。名称紧贴中文也替换
 *   （「岚研发会话」→「Orca Bot 研发会话」），并在占位与相邻文字之间补空格；单个 ASCII 字母 / 数字仍只按独立成词处理。
 */
export function redactBotIdentityText(text: string, hidden: readonly HiddenBotIdentity[], opts: { strict?: boolean } = {}): string {
  if (!hidden.length || !text) return text;
  let out = text;
  for (const h of hidden) {
    out = out.split(h.botId).join("");
    if (h.virtualUserId) out = out.split(h.virtualUserId).join("");
  }
  // 单趟替换、长名优先：「Orca · 岚」整体 →「Orca Bot」，不会再被「岚」二次命中
  const names = [...new Set(hidden.flatMap(identityNames))].sort((a, b) => b.length - a.length);
  if (!names.length) return out;
  const pattern = names
    .map((name) => {
      const single = [...name].length < 2;
      const bounded = single && (!opts.strict || /^[\x00-\x7f]$/.test(name));
      return bounded ? `(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])` : escapeRegExp(name);
    })
    .join("|");
  return out.replace(new RegExp(pattern, "gu"), (m: string, offset: number, whole: string) => {
    if (!opts.strict) return HIDDEN_ORCA_BOT_NAME;
    const prev = whole.slice(0, offset).at(-1) ?? "";
    const next = whole.slice(offset + m.length)[0] ?? "";
    return `${WORD_CHAR.test(prev) ? " " : ""}${HIDDEN_ORCA_BOT_NAME}${WORD_CHAR.test(next) ? " " : ""}`;
  });
}

/** 对整份 DTO 的所有字符串做 redactBotIdentityText（纵深防御：事件标题 / 正文 / payload 里夹带的 Bot 身份） */
export function redactBotIdentityDeep<T>(value: T, hidden: readonly HiddenBotIdentity[], opts: { strict?: boolean } = {}): T {
  if (!hidden.length) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactBotIdentityText(v, hidden, opts);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/**
 * 任务行的负责人投影脱敏：负责人是无权查看的 Orca Bot 时，名称换成通用占位、id 换成统一占位 id。
 * 供只读取 `assignee.name`（卡片 / 选择器 / AI 工具结果）的出口复用。
 */
export async function maskHiddenTaskAssignees<T extends { assigneeId: string | null; assignee: { name: string; id?: string } | null }>(
  client: DbClient,
  viewer: { id: string },
  rows: T[],
): Promise<T[]> {
  const hidden = await loadHiddenOrcaVirtualUsers(client, viewer, rows.map((r) => r.assigneeId));
  if (!hidden.size) return rows;
  return rows.map((r) =>
    r.assigneeId && r.assignee && hidden.has(r.assigneeId)
      ? { ...r, assigneeId: HIDDEN_ORCA_ASSIGNEE_ID, assignee: { ...r.assignee, name: HIDDEN_ORCA_BOT_NAME, ...(r.assignee.id !== undefined ? { id: HIDDEN_ORCA_ASSIGNEE_ID } : {}) } }
      : r,
  );
}
