/** Orca 实例在线状态推导（纯函数）。 */
export const ORCA_INSTANCE_ONLINE_WINDOW_MS = 3 * 60_000;
export const ORCA_V2_INSTANCE_ONLINE_WINDOW_MS = 5 * 60_000;

export function isInstanceOnline(
  instance: { protocolVersion: number; authority: string; lastHeartbeatAt?: Date | null },
  node: { enabled: boolean; lastHeartbeatAt?: Date | null; lastSyncedAt?: Date | null } | null | undefined,
  now = new Date(),
): boolean {
  if (!node?.enabled || instance.authority !== "bridge") return false;
  const seen = instance.protocolVersion >= 3 ? instance.lastHeartbeatAt : node.lastSyncedAt;
  if (!seen) return false;
  const windowMs = instance.protocolVersion >= 3 ? ORCA_INSTANCE_ONLINE_WINDOW_MS : ORCA_V2_INSTANCE_ONLINE_WINDOW_MS;
  const skewMs = now.getTime() - seen.getTime();
  return skewMs <= windowMs && skewMs >= -2 * 60_000;
}
