/**
 * 定时与事件触发（不依赖 next/*）：由执行器的轮询调用（runner.ts），把到期的计划与业务事件变成排队中的运行。
 *
 * - 可以有多个执行器同时轮询：每次触发在一个事务里先抢占再建运行，WorkflowRun.dedupKey 兜底，同一计划或事件至多一个运行。
 * - 停机错过的计划不补跑，记为 missed；事件不会丢，恢复后继续消费。
 * - 每次触发的结果写一行 WorkflowTriggerHistory，与运行同一事务。运行身份看不到的任务不触发，也不留历史。
 * - 运行身份是发布版本时固定的人，触发前按数据库现值重验；失效就停用触发（identity.ts）。
 */
import "server-only";
import type { Prisma, WorkflowEvent } from "@/generated/prisma/client";
import { formatZoned } from "@/lib/ai/agent-proactive-shared";
import { USER_ACCESS_INCLUDE, userAccessOf } from "@/lib/auth/access";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import type { DbClient, Tx } from "@/lib/db";
import { loadHiddenOrcaVirtualUsers } from "@/lib/orca/bot-identity";
import { loadHiddenOrcaUserProjections } from "@/lib/orca/introducer";
import { hasPermission, type Permission } from "@/lib/permissions";
import { canViewTask } from "@/lib/pms/task-access";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit, notify } from "@/lib/services/notify";
import { typeName, typeOfDecl } from "../core/expression/value-type";
import { MAX_NODE_PAYLOAD_BYTES } from "../core/limits";
import { RESERVED_INPUT_KEYS, TRIGGER_KIND_LABELS, systemInputKeys, type TriggerCondition, type TriggerFormOptions, type TriggerHistoryPage, type WorkflowEventType, type WorkflowTriggerItem } from "../definitions-shared";
import { workflowHref } from "../href";
import { assertWorkflowAccess } from "./access";
import { WorkflowDefinitionError, openForChange, startFieldsOf } from "./definitions";
import { NodeError, createWorkflowRun, type RootClient } from "./engine";
import { MAX_CHAIN_DEPTH, TRIGGERABLE_WORKFLOW, listeningTo } from "./events";
import { DEFAULT_HOOKS, checkRunIdentity, handleAccessFailure, type RunIdentity, type WorkflowHooks } from "./identity";
import { readRunInput } from "./nodes/start";
import { definitionHash } from "./publish-approval";
import { queueRunUpdated } from "./run-events";
import { meetsConditions, nextScheduledAt, parseConditions, parseTriggerConfig, readSchedule, type ConditionValues, type TriggerInput } from "./trigger-config";

/** 比计划时间晚这么久才轮到，说明当时服务没在运行 */
export const MISSED_AFTER_MS = 60_000;
/** 触发出错后隔这么久再试 */
const RETRY_AFTER_MS = 60_000;
const MAX_EVENT_ATTEMPTS = 5;
/** 处理完（或放弃）的事件保留多久 */
const EVENT_RETENTION_MS = 7 * 86_400_000;
const BATCH = 50;
const HISTORY_RETENTION_MS = 90 * 86_400_000;
/** 条件不成立的可能很多，少留几天 */
const UNMET_RETENTION_MS = 7 * 86_400_000;
const HISTORY_PAGE = 30;

// ───────────── 触发历史 ─────────────

type HistoryRow = { status: "fired" | "unmet" | "missed" | "duplicate" | "failed"; runId?: string; detail?: string; scheduledAt?: Date; eventType?: string };

const record = (tx: DbClient, trigger: { id: string; workflowId: string; kind: string }, row: HistoryRow, now: Date) =>
  tx.workflowTriggerHistory.create({ data: { workflowId: trigger.workflowId, triggerId: trigger.id, kind: trigger.kind, createdAt: now, ...row } });

/** 删除过期的历史，由定时维护调用（retention.ts） */
export async function purgeTriggerHistory(client: DbClient, now: Date): Promise<number> {
  const before = (ms: number) => ({ lt: new Date(now.getTime() - ms) });
  return (await client.workflowTriggerHistory.deleteMany({ where: { OR: [{ createdAt: before(HISTORY_RETENTION_MS) }, { status: "unmet", createdAt: before(UNMET_RETENTION_MS) }] } })).count;
}

/** 流程的触发历史，新的在前。能看流程内容的人都能看；不含业务对象，失败原因与触发器上显示的相同 */
export async function listTriggerHistory(client: DbClient, userId: string, workflowId: string, cursor: string | null = null): Promise<TriggerHistoryPage> {
  await assertWorkflowAccess(client, userId, workflowId, "view");
  const from = cursor ? await client.workflowTriggerHistory.findFirst({ where: { id: cursor, workflowId }, select: { id: true, createdAt: true } }) : null;
  if (cursor && !from) return { items: [], nextCursor: null };
  const rows = await client.workflowTriggerHistory.findMany({
    where: { workflowId, ...(from ? { OR: [{ createdAt: { lt: from.createdAt } }, { createdAt: from.createdAt, id: { lt: from.id } }] } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: HISTORY_PAGE + 1,
    select: { id: true, kind: true, status: true, runId: true, scheduledAt: true, eventType: true, detail: true, createdAt: true },
  });
  const items = rows.slice(0, HISTORY_PAGE);
  return { items, nextCursor: rows.length > HISTORY_PAGE ? items.at(-1)!.id : null };
}

// ───────────── 建立运行 ─────────────

const parseJson = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
};

function readFixedInput(json: string | null): Record<string, unknown> | null {
  const value = json === null ? null : parseJson(json);
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 库里的条件；无法识别时为 null，这时不能当作没有条件 */
function readConditions(event: WorkflowEventType, json: string | null): TriggerCondition[] | null {
  if (json === null) return [];
  const raw = parseJson(json);
  const parsed = Array.isArray(raw) ? parseConditions(event, raw) : null;
  return parsed?.ok ? parsed.conditions : null;
}

const TRIGGER_SELECT = { id: true, workflowId: true, kind: true, conditionsJson: true, fixedInputJson: true, workflow: { select: { publishedVersionId: true } } } as const satisfies Prisma.WorkflowTriggerSelect;
/** 建立运行要用到的列；入站 Webhook（webhooks.ts）没有触发器行，自己给出这些 */
type TriggerRow = Omit<Prisma.WorkflowTriggerGetPayload<{ select: typeof TRIGGER_SELECT }>, "conditionsJson">;

/** hidden：运行身份看不到，不能留下任何痕迹。hidden、unmet、duplicate 不改触发器的状态 */
type Fired = { status: "fired" | "duplicate"; runId: string } | { status: "hidden" | "unmet" } | { status: "failed"; error: string };

type Fire = {
  /** 与触发器 id 组成去重键 */
  key: string;
  chainDepth: number;
  requires?: readonly Permission[];
  /** 系统传入的运行输入，优先于固定输入。抛出 NodeError 时记为触发失败 */
  input: (identity: RunIdentity, definitionJson: string) => Promise<Record<string, unknown> | "hidden" | "unmet">;
};

export async function fire(tx: Tx, trigger: TriggerRow, hooks: WorkflowHooks, { key, chainDepth, requires, input }: Fire): Promise<Fired> {
  const dedupKey = `${trigger.id}:${key}`;
  const existing = await tx.workflowRun.findUnique({ where: { dedupKey }, select: { id: true } });
  if (existing) return { status: "duplicate", runId: existing.id };
  const { workflowId } = trigger;
  const version = await tx.workflowVersion.findFirst({ where: { id: trigger.workflow.publishedVersionId ?? "", workflowId, status: "APPROVED" } });
  if (!version || definitionHash(JSON.parse(version.definitionJson)) !== version.contentHash) return { status: "failed", error: "没有可运行的版本，或版本内容与审批时不一致" };

  const run = { workflowId, versionId: version.id, runAsUserId: version.runAsUserId, mode: "LIVE", triggerKind: trigger.kind } as const;
  const checked = await checkRunIdentity(tx, run, requires);
  if (!checked.ok) {
    if (checked.scope === "run") await handleAccessFailure(tx, { ...run, id: null }, checked.code, hooks);
    return { status: "failed", error: checked.message };
  }
  try {
    const system = await input(checked.identity, version.definitionJson);
    if (typeof system === "string") return { status: system };
    const value = { ...readFixedInput(trigger.fixedInputJson), ...system };
    const { id } = await createWorkflowRun(tx, { ...run, definitionJson: version.definitionJson, startedById: null, input: value, dedupKey, chainDepth });
    await queueRunUpdated(tx, id);
    return { status: "fired", runId: id };
  } catch (e) {
    if (e instanceof NodeError) return { status: "failed", error: e.message };
    throw e;
  }
}

/** 写历史，返回触发器上要更新的「上次」；没有要更新的为 null */
export async function settle(tx: Tx, trigger: TriggerRow, fired: Fired, at: Pick<HistoryRow, "scheduledAt" | "eventType">, now: Date): Promise<{ lastStatus: string; lastError: string | null } | null> {
  if (fired.status === "hidden") return null;
  await record(tx, trigger, { ...at, status: fired.status, ...("runId" in fired ? { runId: fired.runId } : {}), ...("error" in fired ? { detail: fired.error } : {}) }, now);
  if (fired.status === "fired") return { lastStatus: "fired", lastError: null };
  return fired.status === "failed" ? { lastStatus: "failed", lastError: fired.error } : null;
}

export async function commit<T>(client: RootClient, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const { result, flush } = await withRealtimeBuffer(() => client.$transaction(fn, { maxWait: 15_000, timeout: 15_000 }));
  await flush().catch((e) => console.error("[workflow] 通知下发失败", e));
  return result;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ───────────── 定时 ─────────────

const unlocked = (now: Date) => ({ OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }] }) satisfies Prisma.WorkflowTriggerWhereInput;

async function fireSchedule(client: RootClient, id: string, due: Date, now: Date, hooks: WorkflowHooks): Promise<void> {
  await commit(client, async (tx) => {
    // 第一条语句就写：先拿到 SQLite 写锁。计划时间已被别的执行器推进时抢不到
    const { count } = await tx.workflowTrigger.updateMany({ where: { id, enabled: true, nextRunAt: due, ...unlocked(now) }, data: { lockedUntil: new Date(now.getTime() + RETRY_AFTER_MS) } });
    if (!count) return;
    const trigger = await tx.workflowTrigger.findUniqueOrThrow({ where: { id }, select: { ...TRIGGER_SELECT, configJson: true } });
    const config = readSchedule(trigger.configJson);
    const next = config && nextScheduledAt(config, now, due);
    let result: Awaited<ReturnType<typeof settle>>;
    if (config && now.getTime() - due.getTime() > MISSED_AFTER_MS) {
      result = { lastStatus: "missed", lastError: `${formatZoned(due, config.timezone)} 的计划已错过，没有补跑` };
      await record(tx, trigger, { status: "missed", detail: result.lastError!, scheduledAt: due }, now);
    } else {
      const fired: Fired = config ? await fire(tx, trigger, hooks, { key: due.toISOString(), chainDepth: 0, input: async () => ({ scheduledAt: due.toISOString() }) }) : { status: "failed", error: "触发配置无法识别" };
      result = await settle(tx, trigger, fired, { scheduledAt: due }, now);
    }
    await tx.workflowTrigger.update({ where: { id }, data: { ...result, nextRunAt: next, lockedUntil: null, ...(next ? {} : { enabled: false }) } });
  });
}

/** 触发到期的计划 */
export async function fireDueSchedules(client: RootClient, now: Date, hooks: WorkflowHooks = DEFAULT_HOOKS): Promise<void> {
  const due = await client.workflowTrigger.findMany({
    where: { kind: "SCHEDULE", enabled: true, nextRunAt: { lte: now }, workflow: TRIGGERABLE_WORKFLOW, ...unlocked(now) },
    orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
    take: BATCH,
    select: { id: true, nextRunAt: true },
  });
  for (const { id, nextRunAt } of due) {
    try {
      await fireSchedule(client, id, nextRunAt!, now, hooks);
    } catch (e) {
      console.error("[workflow] 定时触发失败", id, messageOf(e));
      const lastError = "触发时出错，稍后重试";
      await client.$transaction(async (tx) => {
        const { count } = await tx.workflowTrigger.updateMany({ where: { id, nextRunAt }, data: { lastStatus: "failed", lastError, lockedUntil: new Date(now.getTime() + RETRY_AFTER_MS) } });
        if (!count) return;
        const trigger = await tx.workflowTrigger.findUniqueOrThrow({ where: { id }, select: { id: true, workflowId: true, kind: true } });
        await record(tx, trigger, { status: "failed", detail: lastError, scheduledAt: nextRunAt! }, now);
      }).catch((err) => console.error("[workflow] 记录触发失败时出错", id, messageOf(err)));
    }
  }
}

// ───────────── 事件 ─────────────

type Change = { from?: string | null; to?: string | null };

/**
 * 任务事件的运行输入。先按运行身份的权限判断能否看到任务，再判断条件；无权查看的 Orca Bot 换成引入人，
 * 条件也按换过的值判断，不能用来探测看不见的 Bot。
 */
async function taskInput(tx: Tx, event: WorkflowEvent, identity: RunIdentity, conditions: readonly TriggerCondition[]): Promise<Record<string, unknown> | "hidden" | "unmet"> {
  const { departmentId } = await tx.user.findUniqueOrThrow({ where: { id: identity.userId }, select: { departmentId: true } });
  const viewer = { id: identity.userId, departmentId, dataScopes: identity.dataScopes };
  if (!(await canViewTask(tx, viewer, event.entityId))) return "hidden";
  const task = await tx.task.findUniqueOrThrow({ where: { id: event.entityId }, select: { projectId: true, title: true, status: true, priority: true, assigneeId: true } });
  let change: { from?: string | null; to?: string | null } = {};
  if (event.type !== "task.created") {
    const { from = null, to = null } = JSON.parse(event.changeJson) as Change;
    change = { from, to };
  }
  const people = [task.assigneeId, ...(event.type === "task.assignee_changed" ? [change.from ?? null, change.to ?? null] : [])];
  const hidden = await loadHiddenOrcaVirtualUsers(tx, viewer, people);
  const shown = hidden.size ? await loadHiddenOrcaUserProjections(tx, viewer, people, task.projectId) : null;
  const visible = (id: string | null) => (id && hidden.has(id) ? (shown?.get(id)?.id ?? null) : id);
  if (event.type === "task.assignee_changed") {
    change = { from: visible(change.from ?? null), to: visible(change.to ?? null) };
    // 这个身份看不出负责人变了，触发就等于告诉他有个看不见的 Bot
    if (change.from === change.to) return "hidden";
  }
  const values: ConditionValues = { ...task, assigneeId: visible(task.assigneeId), ...change };
  return meetsConditions(conditions, values) ? { event: event.type, taskId: event.entityId, ...change } : "unmet";
}

async function consumeEvent(client: RootClient, id: string, now: Date, hooks: WorkflowHooks): Promise<void> {
  await commit(client, async (tx) => {
    const { count } = await tx.workflowEvent.updateMany({ where: { id, processedAt: null }, data: { processedAt: now, attempts: { increment: 1 } } });
    if (!count) return;
    const event = await tx.workflowEvent.findUniqueOrThrow({ where: { id } });
    if (event.chainDepth > MAX_CHAIN_DEPTH) return;
    const cause = event.originRunId ? await tx.workflowRun.findUnique({ where: { id: event.originRunId }, select: { workflowId: true } }) : null;
    const triggers = await tx.workflowTrigger.findMany({ where: listeningTo(event.type), orderBy: { id: "asc" }, select: TRIGGER_SELECT });
    for (const trigger of triggers) {
      if (trigger.workflowId === cause?.workflowId) continue;
      // 同一流程的前一个触发器可能刚因身份失效把它们都停用了
      if (!(await tx.workflowTrigger.count({ where: { id: trigger.id, enabled: true } }))) continue;
      const conditions = readConditions(event.type as WorkflowEventType, trigger.conditionsJson);
      const fired: Fired = conditions
        ? await fire(tx, trigger, hooks, { key: event.id, chainDepth: event.chainDepth, requires: ["pms:view"], input: (identity) => taskInput(tx, event, identity, conditions) })
        : { status: "failed", error: "触发条件无法识别，请重新设置" };
      const result = await settle(tx, trigger, fired, { eventType: event.type }, now);
      if (result) await tx.workflowTrigger.update({ where: { id: trigger.id }, data: result });
    }
  });
}

/** 消费未处理的事件，先发生的优先 */
export async function consumeWorkflowEvents(client: RootClient, now: Date, hooks: WorkflowHooks = DEFAULT_HOOKS): Promise<void> {
  const events = await client.workflowEvent.findMany({ where: { processedAt: null, attempts: { lt: MAX_EVENT_ATTEMPTS } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: BATCH, select: { id: true } });
  if (!events.length) return;
  for (const { id } of events) {
    try {
      await consumeEvent(client, id, now, hooks);
    } catch (e) {
      console.error("[workflow] 处理事件失败", id, messageOf(e));
      await client.workflowEvent.updateMany({ where: { id, processedAt: null }, data: { attempts: { increment: 1 } } });
    }
  }
  await client.workflowEvent.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - EVENT_RETENTION_MS) }, OR: [{ processedAt: { not: null } }, { attempts: { gte: MAX_EVENT_ATTEMPTS } }] } });
}

// ───────────── 升级：旧版停用过工作流的实例 ─────────────

/** 旧版的插件开关；现在只读，不改不删，回退到旧版时仍是停用 */
const LEGACY_SWITCH = "workflow";
/** 已处理过哪一次停用：updatedAt 与当时开关记录的相同。不是应用，读应用开关的地方会忽略它 */
const LEGACY_HANDLED = "workflow:legacy-disable-handled";

/**
 * 旧版停用过工作流的实例，升级后工作流恢复可用，但不能自己跑起来：停用全部触发器，取消由触发器排下、还没结束的运行，
 * 丢弃积压的事件，并通知超级管理员。同一次停用只处理一次，之后由人逐个启用触发器。手动发起的运行不动。
 */
export async function pauseAfterLegacyDisable(client: RootClient, now: Date): Promise<void> {
  const rows = await client.appSetting.findMany({ where: { key: { in: [LEGACY_SWITCH, LEGACY_HANDLED] } } });
  const legacy = rows.find((r) => r.key === LEGACY_SWITCH);
  if (!legacy || legacy.enabled) return;
  const { updatedAt } = legacy;
  if (rows.find((r) => r.key === LEGACY_HANDLED)?.updatedAt.getTime() === updatedAt.getTime()) return;

  await commit(client, async (tx) => {
    // 第一条语句就写：先拿到 SQLite 写锁，再看是不是已被别的执行器处理
    await tx.appSetting.deleteMany({ where: { key: LEGACY_HANDLED, NOT: { updatedAt } } });
    if (await tx.appSetting.findUnique({ where: { key: LEGACY_HANDLED } })) return;
    await tx.appSetting.create({ data: { key: LEGACY_HANDLED, enabled: true, updatedAt } });

    const paused = await Promise.all([tx.workflowTrigger.updateMany({ where: { enabled: true }, data: { enabled: false } }), tx.workflowWebhook.updateMany({ where: { enabled: true }, data: { enabled: false } })]);
    const triggers = paused[0].count + paused[1].count;
    const unfinished = { mode: "LIVE", triggerKind: { not: "MANUAL" }, status: { in: ["QUEUED", "RUNNING", "WAITING"] } } satisfies Prisma.WorkflowRunWhereInput;
    await tx.workflowNodeRun.updateMany({ where: { run: unfinished, status: { in: ["PENDING", "WAITING"] } }, data: { status: "CANCELLED", finishedAt: now } });
    const { count: runs } = await tx.workflowRun.updateMany({ where: unfinished, data: { status: "CANCELLED", finishedAt: now } });
    await tx.workflowEvent.updateMany({ where: { processedAt: null }, data: { processedAt: now } });

    const done = `已暂停 ${triggers} 个触发器，取消 ${runs} 个由触发器排下、尚未结束的运行`;
    await audit(tx, { entityType: "app", entityId: LEGACY_SWITCH, action: "triggers_paused_on_upgrade", detail: done });
    const users = await tx.user.findMany({ where: { active: true, isBot: false }, include: USER_ACCESS_INCLUDE });
    await notify(tx, {
      userIds: users.filter((u) => userAccessOf(u).superAdmin).map((u) => u.id),
      type: "system",
      title: "工作流已改为常驻功能，触发器保持暂停",
      body: `升级前这里停用了工作流。升级后有权限的成员可以使用它；为避免流程自动执行，${done}。需要恢复时，请在流程中逐个启用触发器。`,
      link: workflowHref(),
    });
  });
}

/** 轮询一次：到期的计划，然后是事件。旧版停用过的实例先暂停触发器 */
export async function runTriggerTick(client: RootClient, now: Date, hooks?: WorkflowHooks): Promise<void> {
  await pauseAfterLegacyDisable(client, now);
  await fireDueSchedules(client, now, hooks);
  await consumeWorkflowEvents(client, now, hooks);
}

// ───────────── 管理 ─────────────

const invalid = (message: string) => new WorkflowDefinitionError("invalid_input", message);

/** 启用状态下的下一次时间；事件触发没有计划时间 */
function firstRun(kind: string, configJson: string, now: Date): Date | null {
  if (kind !== "SCHEDULE") return null;
  const config = readSchedule(configJson);
  const at = config && nextScheduledAt(config, now);
  if (!at) throw invalid("计划的执行时间已经过去，请重新设置");
  return at;
}

type StartFields = ReturnType<typeof startFieldsOf>;

/** 触发时所用版本的开始节点字段；还没发布过时取草稿的 */
async function currentStartFields(tx: DbClient, workflowId: string): Promise<StartFields> {
  const w = await tx.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: { publishedVersionId: true, draftJson: true } });
  const version = w.publishedVersionId ? await tx.workflowVersion.findFirst({ where: { id: w.publishedVersionId, workflowId }, select: { definitionJson: true } }) : null;
  return startFieldsOf(version?.definitionJson ?? w.draftJson);
}

/** 固定输入加上系统传入的字段，不满足开始节点的地方 */
function inputProblemsOf(fields: StartFields, systemKeys: readonly string[], fixed: Record<string, unknown> | null): string[] {
  const given = fixed ?? {};
  const keys = Object.keys(given);
  const reserved = keys.filter((k) => RESERVED_INPUT_KEYS.includes(k) || systemKeys.includes(k));
  if (reserved.length) return reserved.map((k) => `固定输入不能覆盖系统字段 ${k}`);
  if (!fields) return keys.length ? ["流程没有可用的开始节点，不能设置固定输入"] : [];
  return [...keys.filter((k) => !fields.some((f) => f.key === k)).map((k) => `开始节点没有输入 ${k}`), ...readRunInput(fields.filter((f) => !systemKeys.includes(f.key)), given).problems];
}

/** 校验并整理成要写库的列 */
async function toColumns(tx: DbClient, workflowId: string, input: TriggerInput) {
  const parsed = parseTriggerConfig(input.kind, input.config);
  if (!parsed.ok) throw invalid(parsed.message);
  const event = "event" in parsed.config ? parsed.config.event : undefined;
  const conditions = event ? parseConditions(event, input.kind === "EVENT" ? input.conditions : undefined) : null;
  if (conditions && !conditions.ok) throw invalid(conditions.message);
  const fixed = input.fixedInput && Object.keys(input.fixedInput).length ? input.fixedInput : null;
  const problems = inputProblemsOf(await currentStartFields(tx, workflowId), systemInputKeys(input.kind, event), fixed);
  if (problems.length) throw invalid(`运行输入不正确：${problems.join("；")}`);
  const fixedInputJson = fixed && JSON.stringify(fixed);
  // 留出系统字段的空间，否则保存得下、触发时却超过上限
  if (fixedInputJson && Buffer.byteLength(fixedInputJson) > MAX_NODE_PAYLOAD_BYTES / 2) throw invalid(`固定输入不能超过 ${MAX_NODE_PAYLOAD_BYTES / 2048} KB`);
  return { kind: input.kind, configJson: JSON.stringify(parsed.config), eventType: event ?? null, conditionsJson: conditions?.conditions.length ? JSON.stringify(conditions.conditions) : null, fixedInputJson };
}

async function findTrigger(tx: DbClient, workflowId: string, triggerId: string) {
  const trigger = await tx.workflowTrigger.findFirst({ where: { id: triggerId, workflowId } });
  if (!trigger) throw invalid("触发器不存在");
  return trigger;
}

/** 流程的触发器，先建的在前。能看流程内容的人都能看 */
export async function listWorkflowTriggers(client: DbClient, userId: string, workflowId: string): Promise<WorkflowTriggerItem[]> {
  await assertWorkflowAccess(client, userId, workflowId, "view");
  const rows = await client.workflowTrigger.findMany({ where: { workflowId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const fields = rows.length ? await currentStartFields(client, workflowId) : null;
  return rows.map(({ id, kind, configJson, conditionsJson, fixedInputJson, enabled, nextRunAt, lastStatus, lastError }) => {
    const parsed = parseTriggerConfig(kind, JSON.parse(configJson));
    const event = parsed.ok && "event" in parsed.config ? parsed.config.event : undefined;
    const conditions = event ? readConditions(event, conditionsJson) : [];
    const fixedInput = readFixedInput(fixedInputJson);
    return {
      id,
      kind,
      config: parsed.ok && conditions ? parsed.config : null,
      ...(kind === "EVENT" ? { conditions: conditions ?? [] } : {}),
      enabled,
      nextRunAt: enabled ? nextRunAt : null,
      lastStatus,
      lastError,
      fixedInput,
      inputProblems: parsed.ok ? inputProblemsOf(fields, systemInputKeys(event ? "EVENT" : "SCHEDULE", event), fixedInput) : [],
    } as WorkflowTriggerItem;
  });
}

/** 触发表单的可选项。项目只列本人能看到的 */
export async function loadTriggerFormOptions(client: DbClient, userId: string, workflowId: string): Promise<TriggerFormOptions> {
  await assertWorkflowAccess(client, userId, workflowId, "view");
  const user = await client.user.findUniqueOrThrow({ where: { id: userId }, include: USER_ACCESS_INCLUDE });
  const { permissions, dataScopes } = userAccessOf(user);
  const select = { id: true, name: true };
  const [projects, members, fields] = await Promise.all([
    hasPermission(permissions, "pms:view") ? client.project.findMany({ where: await projectScopeWhere(client, { id: userId, departmentId: user.departmentId, dataScopes }), select, orderBy: { name: "asc" } }) : [],
    client.user.findMany({ where: { active: true, isBot: false }, select, orderBy: { name: "asc" } }),
    currentStartFields(client, workflowId),
  ]);
  return { projects, members, fields: (fields ?? []).map((f) => ({ key: f.key, label: f.label ?? null, type: typeName(typeOfDecl(f.type)), required: f.required })) };
}

/** 添加触发器，须能发布该流程。流程启用且有已发布版本时才会触发 */
export async function createWorkflowTrigger(root: RootClient, userId: string, workflowId: string, input: TriggerInput, now = new Date()): Promise<{ id: string }> {
  return root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "publish");
    const columns = await toColumns(tx, workflowId, input);
    const created = await tx.workflowTrigger.create({ data: { workflowId, ...columns, nextRunAt: firstRun(input.kind, columns.configJson, now), createdById: actor.id }, select: { id: true } });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: "trigger_created", detail: `「${workflow.name}」：${TRIGGER_KIND_LABELS[input.kind]}`, userId: actor.id });
    return created;
  });
}

/** 修改触发方式与配置，启停状态不变 */
export async function updateWorkflowTrigger(root: RootClient, userId: string, workflowId: string, triggerId: string, input: TriggerInput, now = new Date()): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "publish");
    const { enabled } = await findTrigger(tx, workflowId, triggerId);
    const columns = await toColumns(tx, workflowId, input);
    await tx.workflowTrigger.update({ where: { id: triggerId }, data: { ...columns, nextRunAt: enabled ? firstRun(input.kind, columns.configJson, now) : null, lockedUntil: null, lastStatus: null, lastError: null } });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: "trigger_updated", detail: `「${workflow.name}」：${TRIGGER_KIND_LABELS[input.kind]}`, userId: actor.id });
  });
}

/** 删除触发器；已经排队或在执行的运行不受影响 */
export async function deleteWorkflowTrigger(root: RootClient, userId: string, workflowId: string, triggerId: string): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "publish");
    const { kind } = await findTrigger(tx, workflowId, triggerId);
    await tx.workflowTrigger.delete({ where: { id: triggerId } });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: "trigger_deleted", detail: `「${workflow.name}」：${TRIGGER_KIND_LABELS[kind] ?? kind}`, userId: actor.id });
  });
}

/**
 * 启停单个触发器；流程的总开关是 definitions.ts 的 setWorkflowEnabled，两个都开才会触发。
 * 启用写与总开关相同的审计动作 enable，自动执行的熔断据此重置（ai/actions/unattended.ts）。
 */
export async function setWorkflowTriggerEnabled(root: RootClient, userId: string, workflowId: string, triggerId: string, enabled: boolean, now = new Date()): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "toggle");
    const trigger = await findTrigger(tx, workflowId, triggerId);
    if (trigger.enabled === enabled) return;
    await tx.workflowTrigger.update({ where: { id: triggerId }, data: enabled ? { enabled, nextRunAt: firstRun(trigger.kind, trigger.configJson, now), lockedUntil: null, lastStatus: null, lastError: null } : { enabled } });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: enabled ? "enable" : "disable", detail: `「${workflow.name}」：${TRIGGER_KIND_LABELS[trigger.kind] ?? trigger.kind}`, userId: actor.id });
  });
}
