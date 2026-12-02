/** Hermes 会话头：同一会话 × 同一机器人 × 同一上下文代次共享一个 Hermes session；「清空上下文」后代次 +1 即开启新 session */
export function hermesSessionKey(conversationId: string, botUserId: string, epoch: number): string {
  return `oa:${conversationId}:${botUserId}:e${epoch}`.slice(0, 256);
}

export function hermesSessionHeaders(conversationId: string, botUserId: string, epoch: number): Record<string, string> {
  const key = hermesSessionKey(conversationId, botUserId, epoch);
  return { "X-Hermes-Session-Key": key, "X-Hermes-Session-Id": key };
}
