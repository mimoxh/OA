/**
 * 项目成员投影（不依赖 next/*）：人类成员在前，查看者可见的 Orca Bot 成员按授权追加；
 * memberCount = 人类 + 可见 Bot。无权查看者对同一项目得到与今天完全一致的纯人类结果。
 */
import type { DbClient } from "@/lib/db";
import { loadVisibleProjectBotMembers } from "@/lib/orca/project-bot-members";
import type { OrcaActor } from "@/lib/orca/guard";

export type ProjectMemberSummary = {
  members: { name: string; avatarColor: string; orcaBot?: true }[];
  memberCount: number;
};

export async function loadProjectMemberSummaries(
  client: DbClient,
  viewer: OrcaActor,
  projects: { id: string; members: { user: { id?: string; name: string; avatarColor: string } }[] }[],
): Promise<Map<string, ProjectMemberSummary>> {
  const out = new Map<string, ProjectMemberSummary>();
  const botMap = await loadVisibleProjectBotMembers(client, viewer, projects.map((p) => p.id));
  for (const p of projects) {
    const humans = p.members.map((m) => ({ name: m.user.name, avatarColor: m.user.avatarColor }));
    const bots = (botMap.get(p.id) ?? []).map((b) => ({ name: b.name, avatarColor: b.avatarColor, orcaBot: true as const }));
    out.set(p.id, { members: [...humans, ...bots], memberCount: humans.length + bots.length });
  }
  return out;
}
