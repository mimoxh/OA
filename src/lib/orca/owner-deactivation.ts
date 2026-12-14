/**
 * v5 #10 所有者账号停用 / 恢复的 Orca 级联（不依赖 next/*，由 src/lib/auth/admin-guard.ts 的 setUsersActive 在账号状态提交后调用）：
 * 停用：他名下的 Bot 全部停用（虚拟用户停用，选人器 / 群成员候选里消失）、他发出的授权全部失效（被授权人立即看不到）、
 * Bot 退出所有项目（任务改回未分配、运行停止、通知项目管理者，见 cascadeBotLeavesProject）与所有群聊。
 * 恢复：只恢复 Bot 本身（虚拟用户重新启用）；授权与项目成员关系不自动恢复，需要所有者重新添加。
 * 整个过程只写结构化数据与不含 Bot 身份的活动 / 通知，超管在任何入口都看不到这些 Bot。
 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { queueEvent } from "@/lib/realtime/buffer";
import { cascadeBotLeavesProject } from "./bot-member-cascade";
import { cascadeOwnerDeactivatedGroups } from "./group-bot-cascade";
import { ownedBotWhere } from "./ownership";
import { runSqliteImmediateTx } from "./v3/tx";

export async function cascadeOwnerActiveChanged(client: DbClient, input: { ownerId: string; active: boolean; actorId: string | null }): Promise<void> {
  const bots = await client.orcaBot.findMany({ where: ownedBotWhere(input.ownerId), select: { id: true, name: true, virtualUser: { select: { userId: true } } } });
  if (!bots.length) return;
  const botIds = bots.map((b) => b.id);
  const virtualUserIds = bots.map((b) => b.virtualUser?.userId).filter((x): x is string => !!x);
  if (input.active) {
    if (virtualUserIds.length) await client.user.updateMany({ where: { id: { in: virtualUserIds }, isBot: true }, data: { active: true } });
    return;
  }
  // v5 Phase 3：先让 Bot 退出所有普通群（删除 OrcaGroupBotMember 行，恢复账号不会自动回群；此时授权仍在，群里的被授权人也收到刷新）
  await cascadeOwnerDeactivatedGroups(client, { botIds, actorId: input.actorId });
  const revoked = await runSqliteImmediateTx(client, async (tx) => {
    const grants = await tx.orcaBotGrant.findMany({ where: { botId: { in: botIds } }, select: { botId: true, granteeUserId: true } });
    await tx.orcaBotGrant.deleteMany({ where: { botId: { in: botIds } } });
    if (virtualUserIds.length) {
      await tx.user.updateMany({ where: { id: { in: virtualUserIds }, isBot: true }, data: { active: false } });
      // 退出所有群聊（单聊会话随授权失效对原被授权人不可见，所有者恢复后仍可继续使用）
      await tx.conversationMember.deleteMany({ where: { userId: { in: virtualUserIds }, conversation: { type: "GROUP" } } });
    }
    for (const b of bots) {
      await audit(tx, { entityType: "orca_bot", entityId: b.id, action: "owner_deactivated", detail: `所有者账号停用：Bot「${b.name}」已停用，授权已全部失效`, userId: input.actorId });
    }
    return grants;
  });
  for (const g of revoked) {
    const bot = bots.find((b) => b.id === g.botId);
    queueEvent([g.granteeUserId], { type: "orca.bot.revoked", botId: g.botId, virtualUserId: bot?.virtualUser?.userId ?? null, at: new Date().toISOString() });
  }
  const mounts = await client.projectOrcaBot.findMany({ where: { botId: { in: botIds } }, select: { projectId: true, botId: true } });
  for (const m of mounts) await cascadeBotLeavesProject(client, { projectId: m.projectId, botId: m.botId, actorId: input.actorId, reason: "owner_deactivated" });
}
