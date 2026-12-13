/**
 * Orca v5 Phase 2 · 模块 4：Bot 自动接手（takeover）。
 * 负责人 / 新协作人变为 Orca 虚拟执行者是一次「转移」：任务写入提交后自动以 PLAN_FIRST 派单。
 * 环境问题绝不阻塞合法指派——写入照常提交，结果说明 Bot 为何没有启动；
 * 进行中 / 受保护的 run 静默跳过（不报错、不审计）；中止 / 失败 / 草稿后的再次转移开启新一轮。
 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { OrcaPluginError, withDeferredDeniedAudits, type OrcaActor } from "./guard";
import { dispatchTaskToOrca, PROTECTED_RUN_STATUSES } from "./task-loop";
import { normalizeRunStatus } from "./types";
import { withPmsDenialAudit } from "@/lib/pms/service";
import { currentTakeoverStore, newTakeoverStore, runInTakeoverScope, type TaskBotTransition } from "./task-takeover-scope";

export { noteTaskBotTransition, type TaskBotTransition } from "./task-takeover-scope";

export type OrcaTakeoverOutcome = {
  taskId: string;
  botId: string;
  role: "assignee" | "collaborator";
  status: "started" | "skipped" | "denied";
  reason?: "run_active" | "no_ready_host" | "project_not_bound" | "bot_unavailable" | "forbidden" | "error";
  hint?: string;
  runId?: string;
  commandId?: string | null;
  hostOffline?: boolean;
};

const NO_READY_HOST_CODES = new Set([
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
  no_ready_host: "项目暂无就绪的 Orca 主机检出，Bot 尚未自动接手；主机恢复后可在任务的 Orca 面板手动派发",
  project_not_bound: "项目尚未绑定 Orca 代码仓库，Bot 尚未自动接手；请先在项目「代码与 Orca」中绑定仓库",
  bot_unavailable: "该 Bot 当前不可用于本项目，未自动接手",
  forbidden: "当前账号无权驱动该 Bot 接手任务",
  error: "自动接手遇到未知错误，可在任务的 Orca 面板手动派发",
};
const REASON_LABEL: Record<string, string> = {
  run_active: "已有进行中流程",
  no_ready_host: "无就绪主机",
  project_not_bound: "项目未绑定仓库",
  bot_unavailable: "Bot 不可用",
  forbidden: "权限不足",
  error: "内部错误",
};

/** 单次接管：读 run 状态闸 → dispatchTaskToOrca（PLAN_FIRST / WORKER_DIRECT / startNow）→ 失败映射（绝不重抛） */
export async function takeoverTaskByOrcaBot(
  db: DbClient,
  user: OrcaActor,
  t: TaskBotTransition,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<OrcaTakeoverOutcome> {
  const base = { taskId: t.taskId, botId: t.botId, role: t.role };
  const finish = async (outcome: OrcaTakeoverOutcome): Promise<OrcaTakeoverOutcome> => {
    if (outcome.status !== "started" && outcome.reason !== "run_active") {
      const bot = await db.orcaBot.findUnique({ where: { id: t.botId }, select: { name: true } });
      await audit(db, {
        entityType: "orca_task_run",
        entityId: t.taskId,
        action: "takeover_skipped",
        detail: `Bot「${bot?.name ?? "未知"}」未自动接手任务：${REASON_LABEL[outcome.reason ?? "error"]}`,
        userId: user.id,
      });
    }
    return outcome;
  };

  const existing = await db.taskOrcaRun.findUnique({ where: { taskId: t.taskId }, select: { status: true } });
  if (existing && PROTECTED_RUN_STATUSES.has(normalizeRunStatus(existing.status))) {
    return { ...base, status: "skipped", reason: "run_active", hint: REASON_HINT.run_active };
  }

  try {
    const res = await dispatchTaskToOrca(
      db,
      user,
      { taskId: t.taskId, assignedBotId: t.botId, executionMode: "PLAN_FIRST", workMode: "WORKER_DIRECT", startNow: true },
      { wakeFetch: opts.wakeFetch, takeoverRole: t.role },
    );
    return { ...base, status: "started", runId: res.runId, commandId: res.commandId, hostOffline: res.hostOffline === true };
  } catch (err) {
    if (err instanceof OrcaPluginError) {
      if (RUN_ACTIVE_CODES.has(err.code)) {
        return { ...base, status: "skipped", reason: "run_active", hint: REASON_HINT.run_active };
      }
      if (NO_READY_HOST_CODES.has(err.code)) {
        return finish({ ...base, status: "skipped", reason: "no_ready_host", hint: REASON_HINT.no_ready_host });
      }
      if (PROJECT_NOT_BOUND_CODES.has(err.code)) {
        return finish({ ...base, status: "skipped", reason: "project_not_bound", hint: REASON_HINT.project_not_bound });
      }
      if (BOT_UNAVAILABLE_CODES.has(err.code)) {
        // 挂载仍在但操作者已失去 Bot 使用权 = 权限失败（denied）；挂载确实被卸才是环境性 bot_unavailable
        if (err.code === "bot_not_mounted") {
          const task = await db.task.findUnique({ where: { id: t.taskId }, select: { projectId: true } });
          const mounted = task?.projectId
            ? await db.projectOrcaBot.count({ where: { projectId: task.projectId, botId: t.botId } })
            : 0;
          if (mounted > 0) {
            return finish({ ...base, status: "denied", reason: "forbidden", hint: REASON_HINT.forbidden });
          }
        }
        return finish({ ...base, status: "skipped", reason: "bot_unavailable", hint: REASON_HINT.bot_unavailable });
      }
      if (err.status === 403 || err.status === 404) {
        // dispatch 已自行落 denied 审计，这里只补接管跳过审计
        return finish({ ...base, status: "denied", reason: "forbidden", hint: REASON_HINT.forbidden });
      }
    }
    console.error("[orca-takeover] 自动接手失败（已脱敏）", err instanceof Error ? err.constructor.name : "unknown");
    return finish({ ...base, status: "skipped", reason: "error", hint: REASON_HINT.error });
  }
}

/**
 * 任务写入 + Orca 接管作用域：write（调用方既有事务）提交后按序执行转移（负责人优先），
 * write 抛错则什么都不派发；嵌套作用域复用外层（转移并入外层队列）。
 */
export async function runTaskWriteWithOrcaTakeover<T>(
  db: DbClient,
  user: OrcaActor,
  write: () => Promise<T>,
  opts: {
    deferTakeover?: boolean;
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
      if (opts.deferTakeover) return { value, orcaTakeover: [] };
      await opts.beforeTakeover?.();
      const ordered = [...store.transitions].sort((a, b) => (a.role === b.role ? 0 : a.role === "assignee" ? -1 : 1));
      const orcaTakeover: OrcaTakeoverOutcome[] = [];
      for (const t of ordered) {
        orcaTakeover.push(await takeoverTaskByOrcaBot(db, user, t, { wakeFetch: opts.wakeFetch }));
      }
      return { value, orcaTakeover };
    }),
  );
}
