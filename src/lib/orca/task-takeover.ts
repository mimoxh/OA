/**
 * Orca v5 Phase 2 · 模块 4：Bot 自动接手（takeover）。
 * 负责人 / 新协作人变为 Orca 虚拟执行者是一次「转移」：更新路径在任务写入提交后自动派单；
 * 创建路径把任务、运行与首轮指令放进同一事务。环境问题绝不阻塞合法更新——写入照常提交，结果说明 Bot 为何没有启动；
 * 进行中 / 受保护的 run 静默跳过（不报错、不审计）；中止 / 失败 / 草稿后的再次转移开启新一轮。
 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { OrcaPluginError, withDeferredDeniedAudits, type OrcaActor } from "./guard";
import { hasOrcaBotCapability } from "./ownership";
import { dispatchTaskToOrca, PROTECTED_RUN_STATUSES, stopTaskBotRun } from "./task-loop";
import { normalizeRunStatus } from "./types";
import { withPmsDenialAudit } from "@/lib/pms/service";
import { currentTakeoverStore, newTakeoverStore, runInTakeoverScope, type TaskBotRemoval, type TaskBotTransition } from "./task-takeover-scope";
import { orcaCreateDispatchSchema, type OrcaCreateDispatchConfig, type TakeoverMode } from "./task-takeover-shared";
import { dispatchUnboundDelivery, isProjectUnbound, type UnboundDeliveryResult } from "./unbound-delivery";
import { runSqliteImmediateTx, type OrcaWriteTx } from "./v3/tx";

export { type TaskBotTransition } from "./task-takeover-scope";

export type OrcaTakeoverOutcome = {
  taskId: string;
  botId: string;
  role: "assignee" | "collaborator";
  /** canceled：Bot 被移出任务，它在该任务上的执行已随之取消 */
  status: "dispatched" | "already_active" | "skipped" | "denied" | "canceled";
  reason?: "run_active" | "stale" | "no_ready_host" | "bot_host_no_checkout" | "project_not_bound" | "bot_unavailable" | "forbidden" | "error";
  hint?: string;
  runId?: string;
  commandId?: string | null;
  hostOffline?: boolean;
  /** 实际派出的首轮模式：PLAN_FIRST 先规划 / DIRECT_DEVELOP 直接开发 / BOT_LED 交由主责 Bot */
  mode?: TakeoverMode;
  /** 首轮指令已排队（QUEUED）待 Bridge 认领 */
  queued?: boolean;
  /**
   * 实际交接目标 Bot 的名称（BOT_LED 为仓库策略的主责 Bot，可能不是表单所选的 botId）：派单写锁内复查操作人访问权后带回；
   * null = 对操作人不可见或查不到（前端显示中性占位）。接手提示一律以它为准，绝不用客户端所选 Bot 名拼文案
   */
  targetBotName?: string | null;
};

const NO_READY_HOST_CODES = new Set([
  "lead_bot_host_offline",
  "no_ready_setup",
  "host_setup_not_ready",
  "pinned_setup_not_ready",
  "host_unmanaged",
  "bridge_node_unavailable",
  "host_setup_missing",
  "host_setup_removed",
  "invalid_default_setup",
  "push_remote_forbidden",
]);
const PROJECT_NOT_BOUND_CODES = new Set(["project_not_bound", "repo_not_bound"]);
const BOT_UNAVAILABLE_CODES = new Set(["bot_not_mounted", "no_project_bot", "lead_bot_required"]);
const RUN_ACTIVE_CODES = new Set(["run_already_active", "run_changed"]);

const REASON_HINT: Record<string, string> = {
  run_active: "该任务已有进行中的 Orca 研发流程，未重复派单",
  stale: "任务负责人或协作人已在接手前变更，Bot 未接手",
  no_ready_host: "项目暂无就绪的 Orca 主机检出，Bot 尚未自动接手；主机恢复后可在任务的 Orca 面板手动派发",
  bot_host_no_checkout: "Bot 所在机器暂无该仓库的可用检出（未检出、项目固定在其他主机，或推送远端不匹配），未派发",
  project_not_bound: "项目尚未绑定 Orca 代码仓库，Bot 尚未自动接手；请先在项目「代码与 Orca」中绑定仓库",
  bot_unavailable: "该 Bot 当前不可用于本项目，未自动接手",
  forbidden: "当前账号无权驱动该 Bot 接手任务",
  error: "自动接手遇到未知错误，可在任务的 Orca 面板手动派发",
};
const LEAD_BOT_OFFLINE_HINT = "主责 Bot 所在主机已失管或节点已停用，Bot 尚未自动接手；恢复后可在任务的 Orca 面板手动派发";
const UNBOUND_HOST_HINT = "Bot 所在主机已失管或同步节点已停用，Bot 尚未自动接手；恢复后请重新指派该 Bot";
const REASON_LABEL: Record<string, string> = {
  run_active: "已有进行中流程",
  stale: "接手信息已过期",
  no_ready_host: "无就绪主机",
  bot_host_no_checkout: "Bot 所在机器暂无该仓库可用检出",
  project_not_bound: "项目未绑定仓库",
  bot_unavailable: "Bot 不可用",
  forbidden: "权限不足",
  error: "内部错误",
};

function takeoverBase(t: TaskBotTransition) {
  return { taskId: t.taskId, botId: t.botId, role: t.role };
}

/** 派单结果 → 接手成功 outcome：带上实际首轮模式、排队状态与实际交接目标名称，提示文案按它们生成 */
function dispatchedOutcome(
  t: TaskBotTransition,
  res: { runId: string; commandId: string | null; hostOffline?: boolean; executionMode: string; workMode: string; targetBotName: string | null },
): OrcaTakeoverOutcome {
  const mode: TakeoverMode = res.workMode === "BOT_LED" ? "BOT_LED" : res.executionMode === "DIRECT_DEVELOP" ? "DIRECT_DEVELOP" : "PLAN_FIRST";
  return {
    ...takeoverBase(t),
    status: "dispatched",
    runId: res.runId,
    commandId: res.commandId,
    hostOffline: res.hostOffline === true,
    mode,
    queued: !!res.commandId,
    targetBotName: res.targetBotName,
  };
}

/** 未绑定项目的评论交付结果 → 接手 outcome */
function unboundOutcome(t: TaskBotTransition, res: UnboundDeliveryResult): OrcaTakeoverOutcome {
  const base = takeoverBase(t);
  if (res.status === "dispatched") {
    return { ...base, status: "dispatched", commandId: res.commandId, hostOffline: res.hostOffline, mode: "PLAN_FIRST", queued: true, targetBotName: res.botName };
  }
  if (res.status === "already_active") return { ...base, status: "already_active", reason: "run_active", hint: REASON_HINT.run_active };
  if (res.status === "stale") return { ...base, status: "skipped", reason: "stale", hint: REASON_HINT.stale };
  return { ...base, status: "denied", reason: "forbidden", hint: REASON_HINT.forbidden };
}

/**
 * 移出即停的结果 → 取消提示。确实停掉了执行才有；操作人看不到这只 Bot（读侧显示为引入人）时不返回任何结果，
 * 否则提示本身就暴露了任务里有一只别人的私有 Bot。
 */
async function canceledOutcome(db: DbClient, user: OrcaActor, r: TaskBotRemoval): Promise<OrcaTakeoverOutcome | null> {
  if (!(await hasOrcaBotCapability(db, user, r.botId, "view"))) return null;
  const bot = await db.orcaBot.findUnique({ where: { id: r.botId }, select: { name: true } });
  return { taskId: r.taskId, botId: r.botId, role: r.role, status: "canceled", targetBotName: bot?.name ?? null };
}

/** 两条留痕：操作审计带 Bot 名（无权查看者整条不可见）；任务动态同项目成员都能看到，只写原因，不含 Bot 名称与 id */
async function writeTakeoverSkippedAudit(client: DbClient, user: OrcaActor, t: TaskBotTransition, outcome: OrcaTakeoverOutcome): Promise<void> {
  const bot = await client.orcaBot.findUnique({ where: { id: t.botId }, select: { name: true } });
  const label = REASON_LABEL[outcome.reason ?? "error"];
  await audit(client, {
    entityType: "orca_task_run",
    entityId: t.taskId,
    action: "takeover_skipped",
    detail: `Bot「${bot?.name ?? "未知"}」未自动接手任务：${label}`,
    userId: user.id,
  });
  await audit(client, { entityType: "task", entityId: t.taskId, action: "updated", detail: `自动接手未启动：${label}`, userId: user.id });
}

function mapDispatchError(t: TaskBotTransition, err: unknown, unbound = false): OrcaTakeoverOutcome | null {
  const base = takeoverBase(t);
  if (err instanceof OrcaPluginError) {
    if (err.code === "takeover_stale") return { ...base, status: "skipped", reason: "stale", hint: REASON_HINT.stale };
    if (RUN_ACTIVE_CODES.has(err.code)) return { ...base, status: "already_active", reason: "run_active", hint: REASON_HINT.run_active };
    if (err.code === "bot_host_no_checkout") return { ...base, status: "skipped", reason: "bot_host_no_checkout", hint: REASON_HINT.bot_host_no_checkout };
    if (NO_READY_HOST_CODES.has(err.code)) {
      const hint = unbound ? UNBOUND_HOST_HINT : err.code === "lead_bot_host_offline" ? LEAD_BOT_OFFLINE_HINT : REASON_HINT.no_ready_host;
      return { ...base, status: "skipped", reason: "no_ready_host", hint };
    }
    if (PROJECT_NOT_BOUND_CODES.has(err.code)) return { ...base, status: "skipped", reason: "project_not_bound", hint: REASON_HINT.project_not_bound };
    if (BOT_UNAVAILABLE_CODES.has(err.code)) return { ...base, status: "skipped", reason: "bot_unavailable", hint: REASON_HINT.bot_unavailable };
    if (err.status === 403 || err.status === 404) return { ...base, status: "denied", reason: "forbidden", hint: REASON_HINT.forbidden };
  }
  return null;
}

/** 单次接管：读 run 状态闸 → dispatchTaskToOrca（PLAN_FIRST / WORKER_DIRECT / startNow）→ 失败映射（绝不重抛） */
export async function takeoverTaskByOrcaBot(
  db: DbClient,
  user: OrcaActor,
  t: TaskBotTransition,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<OrcaTakeoverOutcome> {
  const base = takeoverBase(t);
  const finish = async (outcome: OrcaTakeoverOutcome): Promise<OrcaTakeoverOutcome> => {
    if ((outcome.status === "skipped" || outcome.status === "denied") && outcome.reason !== "stale") await writeTakeoverSkippedAudit(db, user, t, outcome);
    return outcome;
  };

  const existing = await db.taskOrcaRun.findUnique({ where: { taskId: t.taskId }, select: { status: true } });
  if (existing && PROTECTED_RUN_STATUSES.has(normalizeRunStatus(existing.status))) {
    return { ...base, status: "already_active", reason: "run_active", hint: REASON_HINT.run_active };
  }
  // 任务写入此时已提交：两条接手路径的任何失败都只映射为结果，绝不抛给调用方
  let unbound = false;
  try {
    // v5 #8：项目没绑 Orca 仓库时 Bot 照常接手，以评论交付方案与成果
    const task = await db.task.findUnique({ where: { id: t.taskId }, select: { projectId: true } });
    unbound = await isProjectUnbound(db, task?.projectId);
    if (unbound) {
      const delivered = await runSqliteImmediateTx(db, (tx) => dispatchUnboundDelivery(tx, user, t, { wakeFetch: opts.wakeFetch }));
      return await finish(unboundOutcome(t, delivered));
    }
    const res = await dispatchTaskToOrca(
      db,
      user,
      { taskId: t.taskId, assignedBotId: t.botId, executionMode: "PLAN_FIRST", workMode: "WORKER_DIRECT", startNow: true },
      { wakeFetch: opts.wakeFetch, takeoverRole: t.role, takeoverExpect: t },
    );
    return dispatchedOutcome(t, res);
  } catch (err) {
    if (err instanceof OrcaPluginError && err.code === "bot_not_mounted") {
      // 挂载仍在但操作者已失去 Bot 使用权 = 权限失败（denied）；挂载确实被卸才是环境性 bot_unavailable
      const task = await db.task.findUnique({ where: { id: t.taskId }, select: { projectId: true } });
      const mounted = task?.projectId ? await db.projectOrcaBot.count({ where: { projectId: task.projectId, botId: t.botId } }) : 0;
      if (mounted > 0) return finish({ ...base, status: "denied", reason: "forbidden", hint: REASON_HINT.forbidden });
    }
    const mapped = mapDispatchError(t, err, unbound);
    if (mapped) return finish(mapped);
    console.error("[orca-takeover] 自动接手失败（已脱敏）", err instanceof Error ? err.constructor.name : "unknown");
    return finish({ ...base, status: "skipped", reason: "error", hint: REASON_HINT.error });
  }
}

/**
 * 任务更新 + Orca 接管作用域：write（调用方既有事务）提交后按序执行转移（负责人优先），
 * write 抛错则什么都不派发；嵌套作用域复用外层（转移并入外层队列）。
 */
export async function runTaskWriteWithOrcaTakeover<T>(
  db: DbClient,
  user: OrcaActor,
  write: () => Promise<T>,
  opts: {
    wakeFetch?: typeof fetch;
    beforeCommit?: () => Promise<void>;
    beforeTakeover?: () => Promise<void>;
  } = {},
): Promise<{ value: T; orcaTakeover: OrcaTakeoverOutcome[] }> {
  // 嵌套：直接并入外层作用域，接管统一由最外层执行
  if (currentTakeoverStore()) {
    const value = await write();
    return { value, orcaTakeover: [] };
  }
  return withPmsDenialAudit(user, () =>
    withDeferredDeniedAudits(db, async () => {
      await opts.beforeCommit?.();
      const store = newTakeoverStore();
      const value = await runInTakeoverScope(store, write);
      // 至此 write（调用方事务）已提交；回滚时根本不会走到这里
      // v5 #8 移出即停：先停被移出的 Bot（同一 Bot 同时被重新指派的除外），再派发新的接手
      const canceled: OrcaTakeoverOutcome[] = [];
      for (const r of store.removals) {
        if (store.transitions.some((t) => t.taskId === r.taskId && t.botId === r.botId)) continue;
        const { stopped, canceledDeliveries } = await stopTaskBotRun(db, user, r, { wakeFetch: opts.wakeFetch });
        const outcome = stopped || canceledDeliveries > 0 ? await canceledOutcome(db, user, r) : null;
        if (outcome) canceled.push(outcome);
      }
      await opts.beforeTakeover?.();
      const ordered = [...store.transitions].sort((a, b) => (a.role === b.role ? 0 : a.role === "assignee" ? -1 : 1));
      const orcaTakeover: OrcaTakeoverOutcome[] = [];
      for (const t of ordered) {
        orcaTakeover.push(await takeoverTaskByOrcaBot(db, user, t, { wakeFetch: opts.wakeFetch }));
      }
      return { value, orcaTakeover: [...orcaTakeover, ...canceled] };
    }),
  );
}

async function dispatchCreateTransition(
  tx: OrcaWriteTx,
  user: OrcaActor,
  t: TaskBotTransition,
  dispatchConfig: OrcaCreateDispatchConfig | undefined,
  opts: { wakeFetch?: typeof fetch; deferWake: (wake: () => Promise<boolean>) => void },
): Promise<OrcaTakeoverOutcome> {
  const custom = t.role === "assignee" ? dispatchConfig : undefined;
  const task = await tx.task.findUnique({ where: { id: t.taskId }, select: { projectId: true } });
  const unbound = await isProjectUnbound(tx, task?.projectId);
  try {
    if (unbound) {
      const outcome = unboundOutcome(t, await dispatchUnboundDelivery(tx, user, t, opts));
      if (outcome.status === "denied") throw new OrcaPluginError(403, "forbidden", REASON_HINT.forbidden);
      return outcome;
    }
    const res = await dispatchTaskToOrca(
      tx,
      user,
      {
        taskId: t.taskId,
        assignedBotId: t.botId,
        targetRepoId: custom?.targetRepoId || undefined,
        baseBranch: custom?.baseBranch?.trim() || undefined,
        executionMode: custom?.executionMode ?? "PLAN_FIRST",
        acceptanceNotes: custom?.acceptanceNotes ?? undefined,
        hostSetupId: custom?.hostSetupId || undefined,
        workMode: custom?.workMode ?? "WORKER_DIRECT",
        pushRemoteName: custom?.pushRemoteName?.trim() || undefined,
        startNow: true,
      },
      { wakeFetch: opts.wakeFetch, takeoverRole: t.role, takeoverExpect: t, deferWake: opts.deferWake },
    );
    return dispatchedOutcome(t, res);
  } catch (err) {
    const mapped = mapDispatchError(t, err, unbound);
    if (!mapped) throw err;
    const hostSkipped = mapped.status === "skipped" && (mapped.reason === "no_ready_host" || mapped.reason === "bot_host_no_checkout");
    if (hostSkipped) await writeTakeoverSkippedAudit(tx, user, t, mapped);
    if (hostSkipped || mapped.status === "already_active" || mapped.reason === "stale") return mapped;
    throw err;
  }
}

/**
 * 原子创建 + Bot 接管：任务、TaskOrcaRun、首轮指令在同一事务内提交。
 * 无就绪主机、Bot 所在机器没有可用检出是环境性跳过（任务照常创建）；权限 / 绑定 / 未知错误一律回滚整个创建，拒绝审计经外层延期存储保留。
 */
export async function runTaskCreateWithOrcaTakeover<T>(
  db: DbClient,
  user: OrcaActor,
  create: (tx: DbClient) => Promise<T>,
  opts: {
    dispatch?: OrcaCreateDispatchConfig;
    wakeFetch?: typeof fetch;
    beforeCommit?: () => Promise<void>;
    beforeTakeover?: () => Promise<void>;
  } = {},
): Promise<{ value: T; takeover: OrcaTakeoverOutcome[] }> {
  if (opts.dispatch !== undefined) {
    const parsed = orcaCreateDispatchSchema.safeParse(opts.dispatch);
    if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "派单参数不正确");
  }
  if (currentTakeoverStore()) {
    const value = await create(db);
    return { value, takeover: [] };
  }
  return withPmsDenialAudit(user, () =>
    withDeferredDeniedAudits(db, async () => {
      await opts.beforeCommit?.();
      const buffered = await withRealtimeBuffer(async () => {
        const wakes: (() => Promise<boolean>)[] = [];
        const result = await runSqliteImmediateTx(db, async (tx) => {
          const store = newTakeoverStore();
          const value = await runInTakeoverScope(store, () => create(tx));
          await opts.beforeTakeover?.();
          const ordered = [...store.transitions].sort((a, b) => (a.role === b.role ? 0 : a.role === "assignee" ? -1 : 1));
          const takeover: OrcaTakeoverOutcome[] = [];
          for (const t of ordered) {
            takeover.push(await dispatchCreateTransition(tx, user, t, opts.dispatch, {
              wakeFetch: opts.wakeFetch,
              deferWake: (wake) => wakes.push(wake),
            }));
          }
          return { value, takeover };
        }, { timeout: 30_000, maxWait: 10_000 });
        return { ...result, wakes };
      });
      await buffered.flush();
      for (const wake of buffered.result.wakes) void wake();
      return { value: buffered.result.value, takeover: buffered.result.takeover };
    }),
  );
}
