/**
 * 模块 3：把个人可见的 Orca Bot 拉进 OA 项目当「项目成员」（严格私有化）。
 * 存储 = 既有 ProjectOrcaBot 挂载行，Bot 绝不落 ProjectMember；createdById 即引入人（拉它进来的人）。
 * 负责人决定 B：对 Bot 有 use 能力的项目成员（所有者 / 使用级 / 管理级被授权人）都能拉，不要求项目管理权；
 * 移除：引入人、Bot 所有者或项目管理者（且看得到该 Bot）。超管 / orca:admin / 其他成员全无旁路：看不到、加不了、收不到事件。
 * 写路径复用 bot-model.ts 的事务骨架：预检 → beforeCommit → 写锁内 reloadFreshUserForTx 复检，
 * 拒绝审计经 withDeferredDeniedAudits 落库，实时事件提交后才下发。
 */
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { queueEvent, withRealtimeBuffer } from "@/lib/realtime/buffer";
import { canManageProject, canViewProject } from "@/lib/pms/access";
import {
  assertOrcaPluginEnabled,
  assertOrcaView,
  hasPmsView,
  isOrcaPluginEnabled,
  isPmsAppEnabled,
  OrcaPluginError,
  recordOrcaDeniedAudit,
  reloadFreshUserForTx,
  withDeferredDeniedAudits,
  type OrcaActor,
} from "./guard";
import { accessibleBotWhere, assertOrcaBotCapability, isBotOwner, orcaBotAudienceIds, orcaBotCapabilityWhere, visibleBotIdsOf } from "./ownership";
import { visibleBotId, visibleBotName } from "./visible-bot-shared";
import { ensureOrcaBotVirtualUser, orcaBotAvatarColor, orcaBotDisplayName } from "./virtual-user";
import { hasPermission } from "@/lib/permissions";
import { runSqliteImmediateTx } from "./v3/tx";
import { ACTIVE_RUN_STATUSES } from "./task-loop";
import { normalizeBotRoleTag } from "./types";

import { ORCA_PROJECT_BOTS_EVENT, viewerPrimaryBotIds, type ProjectBotCandidateDTO, type ProjectBotMemberDTO } from "./project-bot-members-shared";

export { ORCA_PROJECT_BOTS_EVENT, type ProjectBotCandidateDTO, type ProjectBotMemberDTO } from "./project-bot-members-shared";

const botMountSelect = (viewerId: string) => ({
  id: true,
  projectId: true,
  botId: true,
  isPrimary: true,
  createdAt: true,
  createdById: true,
  bot: {
    select: {
      id: true,
      name: true,
      roleTag: true,
      specialty: true,
      paused: true,
      ownerUserId: true,
      virtualUserId: true,
      host: { select: { node: { select: { createdById: true } } } },
      grants: { where: { granteeUserId: viewerId }, select: { granteeUserId: true, level: true } },
    },
  },
}) as const;

type MountRow = {
  id: string;
  projectId: string;
  botId: string;
  isPrimary: boolean;
  createdAt: Date;
  createdById: string | null;
  bot: {
    id: string;
    name: string;
    roleTag: string | null;
    specialty: string | null;
    paused: boolean;
    ownerUserId: string | null;
    virtualUserId: string | null;
    host: { node: { createdById: string | null } | null } | null;
    grants: { granteeUserId: string; level: string | null }[];
  };
};

function toMemberDTO(m: MountRow, viewerId: string): ProjectBotMemberDTO {
  const visible = visibleBotIdsOf([m.bot], viewerId);
  const roleTag = normalizeBotRoleTag(m.bot.roleTag);
  return {
    botId: visibleBotId(visible, m.bot.id)!,
    virtualUserId: m.bot.virtualUserId ?? null,
    name: orcaBotDisplayName(m.bot.name),
    botName: visibleBotName(visible, m.bot.id, m.bot.name)!,
    avatarColor: orcaBotAvatarColor(m.bot.roleTag),
    roleTag,
    specialty: m.bot.specialty ?? null,
    isOwner: isBotOwner(m.bot, { id: viewerId }),
    introducedByMe: m.createdById === viewerId,
    isPrimary: m.isPrimary,
    addedAt: m.createdAt.toISOString(),
  };
}

/**
 * 批量读取「查看者可见」的项目 Bot 成员：一条查询，按 accessibleBotWhere 过滤。
 * 不做项目可见性检查（调用方传入已授权的项目 id）；只读，绝不创建虚拟用户。
 */
export async function loadVisibleProjectBotMembers(
  client: DbClient,
  viewer: OrcaActor,
  projectIds: readonly string[],
): Promise<Map<string, ProjectBotMemberDTO[]>> {
  const out = new Map<string, ProjectBotMemberDTO[]>();
  if (projectIds.length === 0) return out;
  if (!(await isOrcaPluginEnabled(client))) return out;
  if (!hasPermission(viewer.permissions, "orca:view") || !hasPmsView(viewer)) return out;
  if (!(await isPmsAppEnabled(client))) return out;
  const mounts = (await client.projectOrcaBot.findMany({
    where: { projectId: { in: [...projectIds] }, bot: accessibleBotWhere(viewer.id) },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    select: botMountSelect(viewer.id),
  })) as MountRow[];
  const byProject = new Map<string, MountRow[]>();
  for (const m of mounts) {
    const list = byProject.get(m.projectId) ?? [];
    list.push(m);
    byProject.set(m.projectId, list);
  }
  for (const [projectId, visible] of byProject) {
    const primaryIds = viewerPrimaryBotIds(visible, (m) => m.botId);
    out.set(projectId, visible.map((m) => ({ ...toMemberDTO(m, viewer.id), isPrimary: primaryIds.has(m.botId) })));
  }
  return out;
}

export async function listProjectBotMembers(client: DbClient, viewer: OrcaActor, projectId: string): Promise<ProjectBotMemberDTO[]> {
  if (!(await canViewProject(viewer, projectId, client))) return [];
  const map = await loadVisibleProjectBotMembers(client, viewer, [projectId]);
  return map.get(projectId) ?? [];
}

/** 候选 = 查看者自己可访问、尚未挂载到该项目的 Bot。无权限时一律空数组（不抛错、不审计）。 */
export async function listProjectBotCandidates(client: DbClient, viewer: OrcaActor, projectId: string): Promise<ProjectBotCandidateDTO[]> {
  if (!(await isOrcaPluginEnabled(client))) return [];
  if (!hasPermission(viewer.permissions, "orca:view") || !hasPmsView(viewer)) return [];
  if (!(await isPmsAppEnabled(client))) return [];
  if (!(await canViewProject(viewer, projectId, client))) return [];
  if (!(await canBringBotIntoProject(client, viewer, projectId))) return [];
  const mounted = await client.projectOrcaBot.findMany({ where: { projectId }, select: { botId: true } });
  const mountedIds = new Set(mounted.map((m) => m.botId));
  const bots = await client.orcaBot.findMany({
    where: { AND: [orcaBotCapabilityWhere(viewer.id, "use"), { id: { notIn: [...mountedIds] } }] },
    orderBy: { name: "asc" },
    select: {
      id: true, name: true, roleTag: true, specialty: true, paused: true, ownerUserId: true,
      host: { select: { node: { select: { createdById: true } } } },
      grants: { where: { granteeUserId: viewer.id }, select: { granteeUserId: true, level: true } },
    },
    take: 200,
  });
  const candidateIds = visibleBotIdsOf(bots, viewer.id);
  return bots.map((b) => ({
    botId: visibleBotId(candidateIds, b.id)!,
    name: orcaBotDisplayName(b.name),
    botName: visibleBotName(candidateIds, b.id, b.name)!,
    avatarColor: orcaBotAvatarColor(b.roleTag),
    roleTag: normalizeBotRoleTag(b.roleTag),
    specialty: b.specialty ?? null,
    isOwner: isBotOwner(b, viewer),
    paused: b.paused,
  }));
}

/** 能把 Bot 带进该项目的人：项目成员（负责人或非只读成员）或项目管理者 */
async function canBringBotIntoProject(client: DbClient, user: OrcaActor, projectId: string): Promise<boolean> {
  const project = await client.project.findUnique({ where: { id: projectId }, select: { ownerId: true } });
  if (project?.ownerId === user.id) return true;
  const member = await client.projectMember.findUnique({ where: { projectId_userId: { projectId, userId: user.id } }, select: { role: true } });
  if (member && member.role !== "viewer") return true;
  return canManageProject(user, projectId, client);
}

/** 写操作共享鉴权（锁外预检与锁内复检逐字一致，顺序即语义）。 */
async function authorizeProjectBotMemberWrite(
  client: DbClient,
  user: OrcaActor,
  projectId: string,
  botId: string,
  action: string,
  mode: "add" | "remove",
): Promise<void> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, action);
  if (!(await isPmsAppEnabled(client))) {
    throw new OrcaPluginError(403, "pms_disabled", "PMS 项目应用当前已停用，无法执行项目关联操作");
  }
  if (!hasPmsView(user)) {
    await recordOrcaDeniedAudit(client, user, "orca_project_bot", projectId, `越权拦截：缺少 pms:view 尝试管理 Orca Bot 成员（${action}）`);
    throw new OrcaPluginError(403, "forbidden", "没有查看项目的权限（需要 pms:view）");
  }
  const project = await client.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project || !(await canViewProject(user, projectId, client))) {
    await recordOrcaDeniedAudit(client, user, "orca_project_bot", projectId, `越权拦截：尝试在不存在或无权访问的项目中管理 Orca Bot 成员（${action}）`);
    throw new OrcaPluginError(404, "not_found", "项目不存在或无权访问");
  }
  if (mode === "add") {
    if (!(await canBringBotIntoProject(client, user, projectId))) {
      await recordOrcaDeniedAudit(client, user, "orca_project_bot", projectId, `越权拦截：非项目成员尝试把 Orca Bot 拉进项目（${action}）`);
      throw new OrcaPluginError(403, "forbidden", "只有项目成员可以把自己能用的 Bot 拉进项目");
    }
    await assertOrcaBotCapability(client, user, botId, "use", action);
    return;
  }
  const { isOwner } = await assertOrcaBotCapability(client, user, botId, "view", action);
  const mount = await client.projectOrcaBot.findUnique({ where: { projectId_botId: { projectId, botId } }, select: { createdById: true } });
  if (!isOwner && mount?.createdById !== user.id && !(await canManageProject(user, projectId, client))) {
    await recordOrcaDeniedAudit(client, user, "orca_project_bot", projectId, `越权拦截：非引入人 / 非 Bot 所有者 / 非项目管理者尝试移出 Orca Bot 成员（${action}）`);
    throw new OrcaPluginError(403, "forbidden", "只有引入人、Bot 所有者或项目管理者可以把 Bot 移出项目");
  }
}

/** 事件受众：Bot 受众（所有者 + 被授权人）∩（项目所有者 + 项目成员）∪ 操作者本人。 */
async function projectBotEventAudience(client: DbClient, projectId: string, botId: string, actorId: string): Promise<string[]> {
  const [botAudience, project] = await Promise.all([
    orcaBotAudienceIds(client, botId),
    client.project.findUnique({
      where: { id: projectId },
      select: { ownerId: true, members: { select: { userId: true } } },
    }),
  ]);
  const projectPeople = new Set<string>();
  if (project?.ownerId) projectPeople.add(project.ownerId);
  for (const m of project?.members ?? []) projectPeople.add(m.userId);
  const out = new Set(botAudience.filter((id) => projectPeople.has(id)));
  out.add(actorId);
  return [...out];
}

export async function addProjectBotMember(
  client: DbClient,
  user: OrcaActor,
  input: { projectId: string; botId: string },
  opts: { beforeCommit?: () => Promise<void> } = {},
): Promise<{ status: "added" | "exists"; member: ProjectBotMemberDTO }> {
  const { projectId, botId } = input;
  return withDeferredDeniedAudits(client, async () => {
    await authorizeProjectBotMemberWrite(client, user, projectId, botId, "project_bot_member_add", "add");
    await opts.beforeCommit?.();
    const { result, flush } = await withRealtimeBuffer(() =>
      runSqliteImmediateTx(client, async (tx) => {
        let fresh: OrcaActor;
        try {
          fresh = await reloadFreshUserForTx(tx, user);
        } catch (error) {
          await recordOrcaDeniedAudit(tx, user, "orca_project_bot", projectId, "越权拦截：管理 Orca Bot 成员提交前账号已停用");
          throw error;
        }
        await authorizeProjectBotMemberWrite(tx, fresh, projectId, botId, "project_bot_member_add", "add");

        const bot = await tx.orcaBot.findUnique({
          where: { id: botId },
          select: { id: true, name: true, roleTag: true, specialty: true, ownerUserId: true, virtualUserId: true, host: { select: { node: { select: { createdById: true } } } } },
        });
        if (!bot) throw new OrcaPluginError(404, "not_found", "Bot 不存在");

        const existing = await tx.projectOrcaBot.findUnique({
          where: { projectId_botId: { projectId, botId } },
          select: botMountSelect(fresh.id),
        });
        const viewerMember = async (mount: MountRow, virtualUserId: string) => {
          const visible = await loadVisibleProjectBotMembers(tx, fresh, [projectId]);
          const dto = visible.get(projectId)?.find((m) => m.botId === mount.botId);
          return { ...(dto ?? { ...toMemberDTO(mount, fresh.id), isPrimary: false }), virtualUserId };
        };
        if (existing) {
          // 幂等：老挂载补齐虚拟用户（鉴权已全部通过），但不产生任何写审计 / 事件
          const vu = await ensureOrcaBotVirtualUser(tx, bot);
          return { status: "exists" as const, member: await viewerMember(existing as MountRow, vu.userId) };
        }

        const project = await tx.project.findUnique({ where: { id: projectId }, select: { name: true } });
        const mountCount = await tx.projectOrcaBot.count({ where: { projectId } });
        await tx.projectOrcaBot.create({
          data: { projectId, botId, isPrimary: mountCount === 0, allowProjectIm: false, createdById: fresh.id },
        });
        // 虚拟用户严格在全部鉴权之后创建：被拒的调用绝不留下虚拟用户或映射行
        const vu = await ensureOrcaBotVirtualUser(tx, bot);
        await audit(tx, {
          entityType: "orca_project_bot_member",
          entityId: botId,
          action: "member_bot_added",
          detail: `将 Bot「${bot.name}」加入项目「${project?.name ?? "未知项目"}」成员`,
          userId: fresh.id,
        });
        const audience = await projectBotEventAudience(tx, projectId, botId, fresh.id);
        queueEvent(audience, { type: ORCA_PROJECT_BOTS_EVENT, projectId, botId, action: "added", at: new Date().toISOString() });
        const mount = (await tx.projectOrcaBot.findUnique({ where: { projectId_botId: { projectId, botId } }, select: botMountSelect(fresh.id) })) as MountRow;
        return { status: "added" as const, member: await viewerMember(mount, vu.userId) };
      }),
    );
    await flush();
    return result;
  });
}

export async function removeProjectBotMember(
  client: DbClient,
  user: OrcaActor,
  input: { projectId: string; botId: string },
  opts: { beforeCommit?: () => Promise<void> } = {},
): Promise<{ status: "removed" }> {
  const { projectId, botId } = input;
  return withDeferredDeniedAudits(client, async () => {
    await authorizeProjectBotMemberWrite(client, user, projectId, botId, "project_bot_member_remove", "remove");
    await opts.beforeCommit?.();
    const { result, flush } = await withRealtimeBuffer(() =>
      runSqliteImmediateTx(client, async (tx) => {
        let fresh: OrcaActor;
        try {
          fresh = await reloadFreshUserForTx(tx, user);
        } catch (error) {
          await recordOrcaDeniedAudit(tx, user, "orca_project_bot", projectId, "越权拦截：管理 Orca Bot 成员提交前账号已停用");
          throw error;
        }
        await authorizeProjectBotMemberWrite(tx, fresh, projectId, botId, "project_bot_member_remove", "remove");

        const mount = await tx.projectOrcaBot.findUnique({
          where: { projectId_botId: { projectId, botId } },
          select: { id: true, isPrimary: true, bot: { select: { name: true } } },
        });
        if (!mount) throw new OrcaPluginError(404, "not_found", "该 Bot 不是本项目成员");

        // 阻断项：绑定 lead / 合并后接力、进行中研发流程（409 + 可操作中文提示，0 写入）
        const bindingUse = await tx.projectOrcaBinding.findFirst({
          where: { projectId, OR: [{ leadBotId: botId }, { autoPostMergeBotId: botId }] },
          select: { id: true },
        });
        if (bindingUse) throw new OrcaPluginError(409, "bot_in_use", "该 Bot 是本项目的 lead / 合并后接力 Bot，请先在「代码与 Orca」中更换后再移出");
        const runs = await tx.taskOrcaRun.findMany({ where: { task: { projectId }, assignedBotId: botId }, select: { status: true } });
        if (runs.some((r) => ACTIVE_RUN_STATUSES.has(r.status as never))) {
          throw new OrcaPluginError(409, "bot_has_active_runs", "该 Bot 仍有进行中的任务研发流程，请先中止后再移出");
        }

        const project = await tx.project.findUnique({ where: { id: projectId }, select: { name: true } });
        const audience = await projectBotEventAudience(tx, projectId, botId, fresh.id);
        await tx.projectOrcaBot.delete({ where: { id: mount.id } });
        if (mount.isPrimary) {
          const next = await tx.projectOrcaBot.findFirst({ where: { projectId }, orderBy: { createdAt: "asc" }, select: { id: true } });
          if (next) await tx.projectOrcaBot.update({ where: { id: next.id }, data: { isPrimary: true } });
        }
        await audit(tx, {
          entityType: "orca_project_bot_member",
          entityId: botId,
          action: "member_bot_removed",
          detail: `将 Bot「${mount.bot.name}」移出项目「${project?.name ?? "未知项目"}」成员`,
          userId: fresh.id,
        });
        queueEvent(audience, { type: ORCA_PROJECT_BOTS_EVENT, projectId, botId, action: "removed", at: new Date().toISOString() });
        return { status: "removed" as const };
      }),
    );
    await flush();
    return result;
  });
}
