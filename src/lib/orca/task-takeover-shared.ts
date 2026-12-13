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

/** 创建 / 更新后的接管结果提示（绝不在派发失败时声称已派发）。 */
export function describeTakeoverOutcome(
  outcomes: readonly { status: string; reason?: string; hint?: string; hostOffline?: boolean }[],
  botName?: string | null,
): TakeoverOutcomeDescription {
  const first = outcomes[0];
  if (!first) return { tone: "success", message: "任务已创建" };
  const name = botName?.trim();
  if (first.status === "dispatched") {
    return {
      tone: "success",
      message: first.hostOffline ? "任务已创建，Orca Bot 已排队，主机上线后开始规划" : name ? `任务已创建，Orca · ${name} 已接手并开始规划` : "任务已创建，Orca Bot 已接手并开始规划",
    };
  }
  if (first.status === "already_active") return { tone: "info", message: "任务已创建，该任务已有进行中的 Orca 研发流程" };
  if (first.status === "skipped" && first.reason === "no_ready_host") {
    return { tone: "warning", message: "任务已创建，项目暂无就绪的 Orca 主机，Bot 暂未自动接手；可在任务的 Orca 面板一键重试派发" };
  }
  return { tone: first.status === "denied" ? "warning" : "info", message: `任务已创建，${first.hint ?? "Bot 暂未自动接手"}` };
}
