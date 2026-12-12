/**
 * 派单候选的撤权即时收敛（纯函数，客户端安全）：
 * 收到当前用户的 `orca.bot.revoked` 事件后，先在内存里摘掉该 Bot，再静默重拉一次服务端候选。
 */
import type { ProjectOrcaDispatchOptionsDTO } from "./types";

/** 从派单候选中移除被撤权的 Bot（含 BOT_LED 主责引用）；未命中时原样返回同一引用 */
export function removeRevokedBotFromDispatchOptions(
  options: ProjectOrcaDispatchOptionsDTO | null,
  botId: string,
): ProjectOrcaDispatchOptionsDTO | null {
  if (!options) return options;
  const leadHit = options.leadBotId === botId;
  if (!leadHit && !options.bots.some((b) => b.id === botId)) return options;
  return { ...options, bots: options.bots.filter((b) => b.id !== botId), ...(leadHit ? { leadBotId: null } : {}) };
}

/** 已选中的 Bot 不在当前候选里（被撤权 / 被卸载）时清空选中态 */
export function keepSelectableBotId<T extends string | null>(options: ProjectOrcaDispatchOptionsDTO | null, selected: T, empty: T): T {
  return selected && options?.bots.some((b) => b.id === selected) ? selected : empty;
}

/**
 * 派单表单实际选中的 Bot：所选 Bot 仍在候选里则保留；被撤权 / 卸载后同步切到剩余的主责（否则第一个）Bot，
 * 没有任何候选时为空串。<select> 的值、提交用的 botId 与按钮可用性都只认这个返回值。
 */
export function resolveDispatchBotId(options: ProjectOrcaDispatchOptionsDTO | null, picked: string | null): string {
  const bots = options?.bots ?? [];
  if (picked && bots.some((b) => b.id === picked)) return picked;
  return (bots.find((b) => b.isPrimary) ?? bots[0])?.id ?? "";
}
