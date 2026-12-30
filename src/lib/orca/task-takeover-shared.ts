/** Bot 自动接手的客户端安全共享契约：创建即派单配置与接管结果文案。 */
import { z } from "zod";
import { ORCA_EXECUTION_MODES } from "./types";

export const ORCA_TAKEOVER_ACCEPTANCE_NOTES_MAX = 4000;

export const orcaCreateDispatchSchema = z.object({
  targetRepoId: z.string().min(1).optional(),
  baseBranch: z.string().trim().max(120).optional(),
  executionMode: z.enum(ORCA_EXECUTION_MODES).optional(),
  acceptanceNotes: z.string().trim().max(ORCA_TAKEOVER_ACCEPTANCE_NOTES_MAX).nullish(),
  hostSetupId: z.string().min(1).optional(),
  workMode: z.enum(["WORKER_DIRECT", "BOT_LED"]).optional(),
  pushRemoteName: z.string().trim().max(120).optional(),
});
export type OrcaCreateDispatchConfig = z.input<typeof orcaCreateDispatchSchema>;

export type TakeoverOutcomeDescription = { tone: "success" | "info" | "warning"; message: string };

/** 接手实际派出的首轮模式：PLAN_FIRST 先只读规划 / DIRECT_DEVELOP 直接开发实施 / BOT_LED 交由主责 Bot 编排 */
export type TakeoverMode = "PLAN_FIRST" | "DIRECT_DEVELOP" | "BOT_LED";
/** 触发接手的操作：create 新建任务 / update 编辑已有任务（指派负责人、添加协作人） */
export type TakeoverContext = "create" | "update";
export type TakeoverOutcomeLike = {
  status: string;
  reason?: string;
  hint?: string;
  hostOffline?: boolean;
  mode?: TakeoverMode | null;
  queued?: boolean;
  /** 服务端写锁复查后带回的实际交接目标 Bot 名称（BOT_LED 为主责 Bot）；null = 对操作人不可见；undefined = 旧 outcome 未带 */
  targetBotName?: string | null;
};
/** botName：调用方已知的 Bot 名，仅在 outcome 未带服务端 targetBotName（旧版结果）时兜底 */
export type DescribeTakeoverOptions = { botName?: string | null; context?: TakeoverContext };

/**
 * 创建 / 更新后的接管结果提示（绝不在派发失败时声称已派发）：文案按实际首轮模式、首轮指令的排队状态（主机离线时排队等上线、
 * 未入队时等待手动触发）与操作上下文（create「任务已创建」/ update「任务已更新」）生成。第二个参数传字符串等同 { botName }（create）。
 * Bot 名称以 outcome.targetBotName（服务端实际交接目标）为准：为 null 时显示中性占位，只有旧 outcome 缺该字段时才用 botName 兜底。
 */
export function describeTakeoverOutcome(
  outcomes: readonly TakeoverOutcomeLike[],
  options?: string | null | DescribeTakeoverOptions,
): TakeoverOutcomeDescription {
  const opts: DescribeTakeoverOptions = typeof options === "object" && options !== null ? options : { botName: options };
  const prefix = opts.context === "update" ? "任务已更新" : "任务已创建";
  const first = outcomes[0];
  if (!first) return { tone: "success", message: prefix };
  const name = (first.targetBotName !== undefined ? first.targetBotName : opts.botName)?.trim();
  const who = name ? `Orca · ${name}` : "Orca Bot";
  if (first.status === "dispatched") {
    const mode = first.mode ?? "PLAN_FIRST";
    if (first.queued === false) return { tone: "success", message: `${prefix}，${who} 已接手，研发参数已保存，等待手动触发` };
    if (mode === "BOT_LED") {
      return { tone: "success", message: first.hostOffline ? `${prefix}，已排队交由 Orca Bot 主责，主机上线后开始接手` : `${prefix}，已交由 ${who} 主责接手` };
    }
    if (mode === "DIRECT_DEVELOP") {
      return { tone: "success", message: first.hostOffline ? `${prefix}，Orca Bot 已排队，主机上线后直接进入开发实施` : `${prefix}，${who} 已接手，已排队进入直接开发实施` };
    }
    return { tone: "success", message: first.hostOffline ? `${prefix}，Orca Bot 已排队，主机上线后开始规划` : `${prefix}，${who} 已接手，已排入规划队列，等待 Bridge 认领` };
  }
  if (first.status === "canceled") return { tone: "info", message: `${prefix}，已取消 ${who} 在本任务上的执行` };
  if (first.status === "already_active") return { tone: "info", message: `${prefix}，该任务已有进行中的 Orca 研发流程` };
  if (first.status === "skipped" && (first.reason === "no_ready_host" || first.reason === "bot_host_no_checkout")) {
    // 服务端 hint 区分检出主机不可用与 BOT_LED 主责 Bot 主机离线
    return { tone: "warning", message: `${prefix}，${first.hint ?? "项目暂无就绪的 Orca 主机，Bot 暂未自动接手；可在任务的 Orca 面板一键重试派发"}` };
  }
  return { tone: first.status === "denied" ? "warning" : "info", message: `${prefix}，${first.hint ?? "Bot 暂未自动接手"}` };
}
