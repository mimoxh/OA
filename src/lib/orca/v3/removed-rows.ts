import type { Prisma } from "@/generated/prisma/client";

type WhereKey = keyof Prisma.OrcaHostSetupWhereUniqueInput | keyof Prisma.OrcaWorktreeWhereUniqueInput | keyof Prisma.OrcaAutomationWhereUniqueInput;

/**
 * 软删除行（OrcaHostSetup / OrcaWorktree / OrcaAutomation 的 removedAt 非空）的唯一显式读取入口：
 * 读取必须同时看到已移除的行时，用它包住 where；其余读取一律写 `removedAt: null`。只有这两种写法能通过 oa/orca-live-rows。
 *
 * 适用：同步对账与原地恢复（行按唯一键复用）、清理对已移除行的引用、区分「已移除」与「不存在」、
 * 按检出 / 工作区判断属于哪台机器或哪个仓库的历史归属。展示、计数、可见性依据、选机都不适用。
 *
 * 写错的字段名仍是编译错误（直接写 where 时由 Prisma 的类型检查，包一层后由 never 检查）。
 */
export function includingRemovedOrcaRows<W extends object>(where: W & Record<Exclude<keyof W, WhereKey>, never>): W {
  return where;
}
