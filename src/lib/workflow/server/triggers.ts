/**
 * 定时与事件触发（不依赖 next/*）：由执行器的轮询调用（runner.ts），把到期的计划与业务事件变成排队中的运行。
 *
 * - 可以有多个执行器同时轮询：每次触发在一个事务里先抢占再建运行，WorkflowRun.dedupKey 兜底，同一计划或事件至多一个运行。
 * - 停机错过的计划不补跑，记为 missed；事件不会丢，恢复后继续消费。
 * - 运行身份是发布版本时固定的人，触发前按数据库现值重验；失效就停用触发（identity.ts）。
 */
import "server-only";
import type { Prisma, WorkflowEvent } from "@/generated/prisma/client";
import { formatZoned } from "@/lib/ai/agent-proactive-shared";
import { USER_ACCESS_INCLUDE, userAccessOf } from "@/lib/auth/access";
import type { DbClient, Tx } from "@/lib/db";
import { loadHiddenOrcaVirtualUsers } from "@/lib/orca/bot-identity";
import { loadHiddenOrcaUserProjections } from "@/lib/orca/introducer";
import type { Permission } from "@/lib/permissions";
import { canViewTask } from "@/lib/pms/task-access";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit, notify } from "@/lib/services/notify";
import { TRIGGER_KIND_LABELS, type WorkflowTriggerItem } from "../definitions-shared";
import { workflowHref } from "../href";
import { assertWorkflowAccess } from "./access";
import { WorkflowDefinitionError, openForChange } from "./definitions";
import { NodeError, createWorkflowRun, type RootClient } from "./engine";
import { MAX_CHAIN_DEPTH, TRIGGERABLE_WORKFLOW, listeningTo } from "./events";
import { DEFAULT_HOOKS, checkRunIdentity, handleAccessFailure, type RunIdentity, type WorkflowHooks } from "./identity";
import { definitionHash } from "./publish-approval";
import { queueRunUpdated } from "./run-events";
import { nextScheduledAt, parseTriggerConfig, readSchedule, type TriggerInput } from "./trigger-config";

/** 比计划时间晚这么久才轮到，说明当时服务没在运行 */
export const MISSED_AFTER_MS = 60_000;
/** 触发出错后隔这么久再试 */
const RETRY_AFTER_MS = 60_000;
const MAX_EVENT_ATTEMPTS = 5;
/** 处理完（或放弃）的事件保留多久 */
const EVENT_RETENTION_MS = 7 * 86_400_000;
const BATCH = 50;

// ───────────── 建立运行 ─────────────

const TRIGGER_SELECT = { id: true, workflowId: true, kind: true, workflow: { select: { publishedVersionId: true } } } as const satisfies Prisma.WorkflowTriggerSelect;
type TriggerRow = Prisma.WorkflowTriggerGetPayload<{ select: typeof TRIGGER_SELECT }>;

/** skipped：没有要做的事，不改触发器的状态 */
type Fired = { status: "fired" | "skipped" } | { status: "failed"; error: string };

type Fire = {
  /** 与触发器 id 组成去重键 */
  key: string;
  chainDepth: number;
  requires?: readonly Permission[];
  /** 运行输入；返回 null 表示这个身份看不到，不触发 */
  input: (identity: RunIdentity) => Promise<Record<string, unknown> | null>;
};

async function fire(tx: Tx, trigger: TriggerRow, hooks: WorkflowHooks, { key, chainDepth, requires, input }: Fire): Promise<Fired> {
  const dedupKey = `${trigger.id}:${key}`;
  if (await tx.workflowRun.findUnique({ where: { dedupKey }, select: { id: true } })) return { status: "skipped" };
  const { workflowId } = trigger;
  const version = await tx.workflowVersion.findFirst({ where: { id: trigger.workflow.publishedVersionId ?? "", workflowId, status: "APPROVED" } });
  if (!version || definitionHash(JSON.parse(version.definitionJson)) !== version.contentHash) return { status: "failed", error: "没有可运行的版本，或版本内容与审批时不一致" };

  const run = { workflowId, versionId: version.id, runAsUserId: version.runAsUserId, mode: "LIVE", triggerKind: trigger.kind } as const;
  const checked = await checkRunIdentity(tx, run, requires);
  if (!checked.ok) {
    if (checked.scope === "run") await handleAccessFailure(tx, { ...run, id: null }, checked.code, hooks);
    return { status: "failed", error: checked.message };
  }
  const value = await input(checked.identity);
  if (!value) return { status: "skipped" };
  try {
    const { id } = await createWorkflowRun(tx, { ...run, definitionJson: version.definitionJson, startedById: null, input: value, dedupKey, chainDepth });
    await queueRunUpdated(tx, id);
    return { status: "fired" };
  } catch (e) {
    if (e instanceof NodeError) return { status: "failed", error: e.message };
    throw e;
  }
}

const outcome = (f: Exclude<Fired, { status: "skipped" }>) => ({ lastStatus: f.status, lastError: f.status === "failed" ? f.error : null });

async function commit<T>(client: RootClient, fn: (tx: Tx) => Promise<T>): Promise<void> {
  const { flush } = await withRealtimeBuffer(() => client.$transaction(fn, { maxWait: 15_000, timeout: 15_000 }));
  await flush().catch((e) => console.error("[workflow] 通知下发失败", e));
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
    let result: { lastStatus: string; lastError: string | null } | null = null;
    if (!config) result = { lastStatus: "failed", lastError: "触发配置无法识别" };
    else if (now.getTime() - due.getTime() > MISSED_AFTER_MS) result = { lastStatus: "missed", lastError: `${formatZoned(due, config.timezone)} 的计划已错过，没有补跑` };
    else {
      const fired = await fire(tx, trigger, hooks, { key: due.toISOString(), chainDepth: 0, input: async () => ({ scheduledAt: due.toISOString() }) });
      if (fired.status !== "skipped") result = outcome(fired);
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
      await client.workflowTrigger.updateMany({ where: { id, nextRunAt }, data: { lastStatus: "failed", lastError: "触发时出错，稍后重试", lockedUntil: new Date(now.getTime() + RETRY_AFTER_MS) } });
    }
  }
}

// ───────────── 事件 ─────────────

type Change = { from?: string | null; to?: string | null };

/** 任务事件的运行输入。按运行身份的权限判断能否看到任务；无权查看的 Orca Bot 换成引入人 */
async function taskInput(tx: Tx, event: WorkflowEvent, identity: RunIdentity): Promise<Record<string, unknown> | null> {
  const { departmentId } = await tx.user.findUniqueOrThrow({ where: { id: identity.userId }, select: { departmentId: true } });
  const viewer = { id: identity.userId, departmentId, dataScopes: identity.dataScopes };
  if (!(await canViewTask(tx, viewer, event.entityId))) return null;
  const input = { event: event.type, taskId: event.entityId };
  if (event.type === "task.created") return input;
  const { from = null, to = null } = JSON.parse(event.changeJson) as Change;
  if (event.type !== "task.assignee_changed") return { ...input, from, to };

  const { projectId } = await tx.task.findUniqueOrThrow({ where: { id: event.entityId }, select: { projectId: true } });
  const hidden = await loadHiddenOrcaVirtualUsers(tx, viewer, [from, to]);
  const shown = hidden.size ? await loadHiddenOrcaUserProjections(tx, viewer, [from, to], projectId) : null;
  const visible = (id: string | null) => (id && hidden.has(id) ? (shown?.get(id)?.id ?? null) : id);
  const change = { from: visible(from), to: visible(to) };
  // 这个身份看不出负责人变了，触发就等于告诉他有个看不见的 Bot
  return change.from === change.to ? null : { ...input, ...change };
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
      const fired = await fire(tx, trigger, hooks, { key: event.id, chainDepth: event.chainDepth, requires: ["pms:view"], input: (identity) => taskInput(tx, event, identity) });
      if (fired.status !== "skipped") await tx.workflowTrigger.update({ where: { id: trigger.id }, data: outcome(fired) });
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

    const { count: triggers } = await tx.workflowTrigger.updateMany({ where: { enabled: true }, data: { enabled: false } });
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

function toConfigJson({ kind, config }: TriggerInput): string {
  const parsed = parseTriggerConfig(kind, config);
  if (!parsed.ok) throw invalid(parsed.message);
  return JSON.stringify(parsed.config);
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
  return rows.map(({ id, kind, configJson, enabled, nextRunAt, lastStatus, lastError }) => {
    const parsed = parseTriggerConfig(kind, JSON.parse(configJson));
    return { id, kind, config: parsed.ok ? parsed.config : null, enabled, nextRunAt: enabled ? nextRunAt : null, lastStatus, lastError } as WorkflowTriggerItem;
  });
}

/** 添加触发器，须能发布该流程。流程启用且有已发布版本时才会触发 */
export async function createWorkflowTrigger(root: RootClient, userId: string, workflowId: string, input: TriggerInput, now = new Date()): Promise<{ id: string }> {
  return root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "publish");
    const configJson = toConfigJson(input);
    const created = await tx.workflowTrigger.create({ data: { workflowId, kind: input.kind, configJson, nextRunAt: firstRun(input.kind, configJson, now), createdById: actor.id }, select: { id: true } });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: "trigger_created", detail: `「${workflow.name}」：${TRIGGER_KIND_LABELS[input.kind]}`, userId: actor.id });
    return created;
  });
}

/** 修改触发方式与配置，启停状态不变 */
export async function updateWorkflowTrigger(root: RootClient, userId: string, workflowId: string, triggerId: string, input: TriggerInput, now = new Date()): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor, workflow } = await openForChange(tx, userId, workflowId, "publish");
    const { enabled } = await findTrigger(tx, workflowId, triggerId);
    const configJson = toConfigJson(input);
    await tx.workflowTrigger.update({ where: { id: triggerId }, data: { kind: input.kind, configJson, nextRunAt: enabled ? firstRun(input.kind, configJson, now) : null, lockedUntil: null, lastStatus: null, lastError: null } });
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
