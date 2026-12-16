/** Orca 研发运行轮次的共享判定与匿名化键（不依赖 next/*，不引用 task-loop / bot-led，避免循环依赖）。 */
import "server-only";
import { createHash } from "node:crypto";
import type { DbClient } from "@/lib/db";
import { OrcaPluginError } from "@/lib/orca/guard";

export const DISPATCH_NOW_EVENT_TITLE_PREFIX = "已派单给专职 Bot「";
export const DISPATCH_CONFIG_EVENT_TITLE_PREFIX = "已保存 Orca 研发配置";
export const BOT_LED_HANDOFF_EVENT_TITLE = "BOT_LED 任务已交接专职 Bot";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 绑定研发轮次的任务指令：其认领与进度 / 完成 / 失败回执只对所属轮次、且未中止的运行生效。停止、清理、会诊属于收尾 / 旁路指令，不在此列（清理与会诊另由 isRoundGuardedTaskCommand 按轮次守卫）。 */
const ROUND_BOUND_TASK_COMMANDS: ReadonlySet<string> = new Set([
  "task.plan_requested",
  "task.plan_feedback",
  "task.direct_develop",
  "task.develop_approved",
  "task.changes_requested",
  "task.merge_requested",
  "task.bot_led_handoff",
]);

export function isRoundBoundTaskCommand(commandType: string): boolean {
  return ROUND_BOUND_TASK_COMMANDS.has(commandType);
}

/**
 * 必须携带与运行一致的 roundToken 的指令：运行已有 token 时，缺 token 的指令同样视为旧轮次。
 * 合并与交接之外，清理与会诊这两类旁路指令也按派发时的轮次绑定：旧轮次的清理 / 会诊回执绝不写进重派后的新一轮。
 */
export function requiresRoundTokenMatch(commandType: string): boolean {
  return commandType === "task.merge_requested"
    || commandType === "task.bot_led_handoff"
    || commandType === "task.cleanup_worktree"
    || commandType === "task.bot_consult";
}

/** 运行已中止时不得认领、回执不得写回的指令：全部轮次指令，外加会诊（清理正是终态下的收尾动作，不在此列）。 */
export function isCanceledRunBlockedCommand(commandType: string): boolean {
  return isRoundBoundTaskCommand(commandType) || commandType === "task.bot_consult";
}

/** 认领前必须在写锁内核对轮次的任务指令：轮次指令 + 清理 + 会诊。 */
export function isRoundGuardedTaskCommand(commandType: string): boolean {
  return isRoundBoundTaskCommand(commandType) || commandType === "task.cleanup_worktree" || commandType === "task.bot_consult";
}

export function botLedRoundMarker(roundToken: string): string {
  return `OA-ROUND:${sha256Hex(roundToken).slice(0, 12)}`;
}

export function botItemHistoryKey(botId: string, uid: string): string {
  return sha256Hex(`${botId}|${uid}`).slice(0, 32);
}

export type RunRoundSnapshot = {
  id: string;
  workMode: string;
  assignedBotId: string;
  status: string;
  updatedAt: Date;
  checkpointJson: string | null;
};

export function runRoundLockWhere(run: RunRoundSnapshot) {
  return {
    id: run.id,
    workMode: run.workMode,
    assignedBotId: run.assignedBotId,
    status: run.status,
    updatedAt: run.updatedAt,
    checkpointJson: run.checkpointJson,
  };
}

export function runRoundConflictError(): OrcaPluginError {
  return new OrcaPluginError(409, "run_changed", "研发运行已变更（已中止、重派或状态变化），请刷新后重试");
}

export function staleBotAssignmentError(): OrcaPluginError {
  return new OrcaPluginError(409, "stale_bot_assignment", "任务的专职 Bot 已变更，请刷新后重试");
}

export function assertRunRoundUnchanged(snapshot: RunRoundSnapshot, fresh: RunRoundSnapshot | null): void {
  if (!fresh) throw runRoundConflictError();
  if (fresh.workMode !== snapshot.workMode || fresh.assignedBotId !== snapshot.assignedBotId) throw staleBotAssignmentError();
  if (
    fresh.status !== snapshot.status
    || fresh.updatedAt.getTime() !== snapshot.updatedAt.getTime()
    || fresh.checkpointJson !== snapshot.checkpointJson
  ) throw runRoundConflictError();
}

/** 当前轮次的起点：最近一次派单（开启新一轮）事件的时间；没有派单事件的历史运行返回 null。 */
export async function loadRoundStartedAt(client: DbClient, runId: string): Promise<Date | null> {
  const row = await client.taskOrcaEvent.findFirst({
    where: {
      runId,
      kind: "status_note",
      OR: [
        { payloadJson: { contains: '"roundStart":true' } },
        {
          actorUserId: { not: null },
          OR: [{ title: { startsWith: DISPATCH_NOW_EVENT_TITLE_PREFIX } }, { title: { startsWith: DISPATCH_CONFIG_EVENT_TITLE_PREFIX } }],
        },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { createdAt: true },
  });
  return row?.createdAt ?? null;
}

/**
 * 运行历史里已经使用过的工作项匿名键：既包含新一轮事件显式记录的 prevItemKey，
 * 也包含本轮开始前旧事件上的 itemKey / legacy 交接正文反推出的历史键。
 */
export async function loadUsedBotItemKeys(client: DbClient, runId: string, roundStartedAt: Date | null): Promise<Set<string>> {
  const rows = await client.taskOrcaEvent.findMany({
    where: { runId, kind: "status_note" },
    select: { title: true, bodyMarkdown: true, payloadJson: true, actorBotId: true, createdAt: true },
  });
  const used = new Set<string>();
  for (const e of rows) {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = e.payloadJson ? JSON.parse(e.payloadJson) as unknown : null;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }
    if (typeof payload.prevItemKey === "string") used.add(payload.prevItemKey);
    if (!roundStartedAt || e.createdAt >= roundStartedAt) continue;
    if (typeof payload.itemKey === "string") used.add(payload.itemKey);
    if (e.title === BOT_LED_HANDOFF_EVENT_TITLE) {
      const match = /^Bot 工作项：(.+)$/.exec(e.bodyMarkdown ?? "");
      const uid = match?.[1]?.trim();
      const botId = e.actorBotId ?? (typeof payload.itemBotId === "string" ? payload.itemBotId : null);
      if (uid && botId) used.add(botItemHistoryKey(botId, uid));
    }
  }
  return used;
}
