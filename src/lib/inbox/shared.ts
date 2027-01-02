/** 收件箱的地址与筛选，前后端共用 */
import { isAiActionSource, type AiActionSource } from "@/lib/ai/actions/catalog";
import { isStudioModule, type StudioModule } from "@/lib/ai/studio/center-shared";

/** 待我处理：审批单、工作流里等本人确认的写操作、AI 卡片 */
export const WORKFLOW_TODO_HREF = "/inbox?filter=todo";
/** 已执行：AI 与工作流的执行记录，可撤销的在这里撤销 */
export const INBOX_DONE_HREF = "/inbox?filter=done";
/** 本人的 AI 权限与免确认设置 */
export const TRUST_SETTINGS_HREF = "/settings/ai?tab=trust";
/** 工作流通知：执行回执与流程通知 */
export const WORKFLOW_RECEIPTS_HREF = "/inbox?filter=workflow";

export const PENDING_SOURCES = [
  { key: "approval", label: "审批单" },
  { key: "workflow", label: "工作流" },
  { key: "assistant", label: "AI 助手" },
] as const;
export type PendingSource = (typeof PENDING_SOURCES)[number]["key"] | AiActionSource;

export type PendingFilter = { source?: PendingSource | null; module?: StudioModule | null };

/** 无法识别的值按「全部」处理 */
export function parsePendingFilter(source: unknown, module: unknown): PendingFilter {
  const known = isAiActionSource(source) || PENDING_SOURCES.some((s) => s.key === source);
  return { source: known ? (source as PendingSource) : null, module: isStudioModule(module) ? module : null };
}
