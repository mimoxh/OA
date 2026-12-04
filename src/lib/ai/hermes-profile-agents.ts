/** 绑定 Hermes profile、且对当前用户可见的助手（设置页 profile 卡片与一键开聊共用；只依赖可见性规则，避免与 admin.ts 循环引用） */
import type { DbClient } from "@/lib/db";
import type { AiAgentVisibility } from "./shared";
import { canUseAi, isAgentVisibleTo, type AiViewer } from "./visibility";

export type ProfileChatAgent = {
  id: string;
  botUserId: string;
  name: string;
  visibility: AiAgentVisibility;
  mine: boolean;
  /** Agent、影子账号与所用连接都已启用：可以发起 / 继续私聊 */
  enabled: boolean;
};

/** 当前用户可见、绑定这些 profile 的助手（按 profile 分组）：启用的优先，其次本人创建的，再按创建时间 */
export async function visibleProfileAgents(client: DbClient, viewer: AiViewer, profileIds: string[]): Promise<Map<string, ProfileChatAgent[]>> {
  const out = new Map<string, ProfileChatAgent[]>();
  if (!profileIds.length || !canUseAi(viewer)) return out;
  const rows = await client.aiAgent.findMany({
    where: { hermesProfileId: { in: profileIds }, OR: [{ createdById: viewer.id }, { visibility: { in: ["ALL", "ROLES"] } }] },
    orderBy: { createdAt: "asc" },
    include: { botUser: { select: { name: true, active: true } }, provider: { select: { enabled: true } } },
  });
  for (const a of rows) {
    if (!a.hermesProfileId || !isAgentVisibleTo(a, viewer)) continue;
    const list = out.get(a.hermesProfileId) ?? [];
    list.push({
      id: a.id,
      botUserId: a.botUserId,
      name: a.botUser.name,
      visibility: a.visibility as AiAgentVisibility,
      mine: a.createdById === viewer.id,
      enabled: a.enabled && a.botUser.active && a.provider.enabled,
    });
    out.set(a.hermesProfileId, list);
  }
  for (const list of out.values()) list.sort((x, y) => Number(y.enabled) - Number(x.enabled) || Number(y.mine) - Number(x.mine));
  return out;
}
