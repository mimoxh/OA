/**
 * Orca 受控系统虚拟执行者管理（不依赖 next/*，供 PMS / Base 多维表格 / IM 转任务 / Orca 服务共用）。
 *
 * 安全红线：
 * 1. 每个 OrcaBot 懒映射到一个 isBot=true、role=orca_bot、无登录能力、无 webhookConnector、无 aiAgent 的虚拟 User；
 * 2. 因此天然 100% 隔离于普通通讯录 /contacts、普通建群选人、登录、审批、公告与 IM 私聊机器人列表；
 * 3. 当 plugin:orca 关闭时，任何地方均不返回虚拟执行者，且严禁将任务指派给 Orca 虚拟 User；
 * 4. 严禁将无项目独立任务（projectId == null）或未绑定 Orca 的项目任务指派给 Orca Bot，
 *    且所选 Bot 必须属于当前项目的 ProjectOrcaBot 挂载白名单。
 */
import "server-only";
import { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { resolveDispatchHostSetup } from "@/lib/orca/v3/dispatch-host";
import { bindingRepoDisplayName, loadVisibleProjectIdentities } from "@/lib/orca/v3/project-identity";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { PmsForbiddenError, canViewProject } from "@/lib/pms/access";
import {
  assertOrcaDispatch,
  assertOrcaPluginEnabled,
  hasOrcaDispatch,
  hasOrcaView,
  hasPmsView,
  isOrcaPluginEnabled,
  isPmsAppEnabled,
  OrcaPluginError,
  recordOrcaDeniedAudit,
  type OrcaActor,
} from "./guard";
import { orcaBotVirtualEmail } from "./bot-identity";
import { resolveOrcaScope } from "./ownership";
import { visibleBotId, visibleBotName } from "./visible-bot-shared";
import { viewerPrimaryBotIds } from "./project-bot-members-shared";
import {
  normalizeBotRoleTag,
  normalizeExecutionMode,
  normalizeTriggerStatus,
  type BotRoleTag,
  type ProjectOrcaDispatchOptionsDTO,
} from "./types";

export const ORCA_BOT_ROLE_KEY = "orca_bot";
/** 非 bcrypt 格式，bcrypt.compare 恒为 false；登录入口另有 isBot 拦截 */
export const ORCA_BOT_PASSWORD_HASH = "!orca-bot:login-disabled";

const ROLE_AVATAR_COLORS: Record<BotRoleTag, string> = {
  coordinator: "#1E293B",
  frontend: "#3B6EA5",
  docs: "#3D7A68",
  release: "#8C6B3F",
  general: "#475569",
};

export function orcaBotDisplayName(botName: string): string {
  const clean = botName.trim();
  if (!clean) return "Orca 助手";
  return /^orca\b/i.test(clean) ? clean : `Orca · ${clean}`;
}

export function orcaBotAvatarColor(roleTag: string | null | undefined): string {
  return ROLE_AVATAR_COLORS[normalizeBotRoleTag(roleTag)] ?? ROLE_AVATAR_COLORS.general;
}

async function ensureOrcaBotRole(client: DbClient) {
  return client.role.upsert({
    where: { key: ORCA_BOT_ROLE_KEY },
    create: {
      key: ORCA_BOT_ROLE_KEY,
      name: "Orca 研发执行者",
      description: "Orca 研发协同插件受控虚拟执行者专用，无登录与业务权限",
      permissions: "[]",
      permVersion: 2,
      system: true,
    },
    update: {},
  });
}

/** 懒创建或同步某 OrcaBot 对应的受控虚拟 User，返回虚拟用户基础信息 */
export async function ensureOrcaBotVirtualUser(
  client: DbClient,
  bot: { id: string; name: string; roleTag?: string | null },
): Promise<{ userId: string; name: string; avatarColor: string }> {
  const existing = await client.orcaBotVirtualUser.findUnique({
    where: { botId: bot.id },
    include: { user: { select: { id: true, name: true, avatarColor: true, active: true } } },
  });
  const desiredName = orcaBotDisplayName(bot.name);
  const desiredColor = orcaBotAvatarColor(bot.roleTag);

  if (existing) {
    if (existing.user.name !== desiredName || existing.user.avatarColor !== desiredColor || !existing.user.active) {
      await client.user.update({
        where: { id: existing.userId },
        data: { name: desiredName, avatarColor: desiredColor, active: true },
      });
    }
    return { userId: existing.userId, name: desiredName, avatarColor: desiredColor };
  }

  const role = await ensureOrcaBotRole(client);
  const email = orcaBotVirtualEmail(bot.id);

  try {
    let user = await client.user.findUnique({ where: { email }, select: { id: true, name: true, avatarColor: true } });
    if (!user) {
      user = await client.user.create({
        data: {
          email,
          name: desiredName,
          passwordHash: ORCA_BOT_PASSWORD_HASH,
          isBot: true,
          active: true,
          roleId: role.id,
          avatarColor: desiredColor,
          title: "Orca 专职研发 Bot",
        },
        select: { id: true, name: true, avatarColor: true },
      });
    } else {
      await client.user.update({
        where: { id: user.id },
        data: { name: desiredName, avatarColor: desiredColor, active: true, isBot: true },
      });
    }
    await client.orcaBotVirtualUser.create({
      data: { botId: bot.id, userId: user.id },
    });
    await client.orcaBot.updateMany({ where: { id: bot.id, virtualUserId: null }, data: { virtualUserId: user.id } });
    return { userId: user.id, name: desiredName, avatarColor: desiredColor };
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const retry = await client.orcaBotVirtualUser.findUnique({
        where: { botId: bot.id },
        include: { user: { select: { id: true, name: true, avatarColor: true } } },
      });
      if (retry) {
        await client.orcaBot.updateMany({ where: { id: bot.id, virtualUserId: null }, data: { virtualUserId: retry.userId } });
        return { userId: retry.userId, name: retry.user.name, avatarColor: retry.user.avatarColor };
      }
    }
    throw e;
  }
}

export type AssigneeValidationResult =
  | { isOrcaBot: false }
  | { isOrcaBot: true; botId: string; botName: string; virtualUserId: string };

/**
 * 统一校验任务负责人：
 * - 普通真人成员（isBot = false）：放行；
 * - 非 Orca 机器人（Webhook / AI Agent）：一律拒绝；
 * - Orca 虚拟执行者：强制校验插件已启用 + 操作者具备 orca:dispatch + 任务属于已绑定 Orca 的开发项目 + 该 Bot 已挂载到本项目。
 */
export async function validateTaskAssigneeWithOrca(
  client: DbClient,
  actor: OrcaActor,
  projectId: string | null,
  assigneeId: string | null | undefined,
  opts: { checkBotAccess?: boolean; role?: "assignee" | "collaborator" } = {},
): Promise<AssigneeValidationResult> {
  const missingMsg = opts.role === "collaborator" ? "有协作人不存在或已停用" : "负责人不存在或已停用";
  if (!assigneeId) return { isOrcaBot: false };

  const u = await client.user.findUnique({
    where: { id: assigneeId },
    select: {
      id: true,
      active: true,
      isBot: true,
      orcaVirtualBot: {
        select: {
          botId: true,
          bot: { select: { id: true, name: true, paused: true } },
        },
      },
    },
  });
  if (!u || !u.active) throw new Error(missingMsg);
  if (!u.isBot) return { isOrcaBot: false };

  if (!u.orcaVirtualBot) {
    if (opts.role === "collaborator") throw new Error("有协作人不存在或已停用");
    throw new Error("该机器人账号不能作为任务负责人");
  }

  // 无权使用（非所有者 / 非被授权人）的 Orca Bot 与未知负责人同形，绝不泄露 Bot 存在性
  if ((opts.checkBotAccess ?? true) && (await isOrcaPluginEnabled(client))) {
    const ownership = await resolveOrcaScope(client, actor);
    if (!ownership.botIds.has(u.orcaVirtualBot.botId)) {
      const detail = opts.role === "collaborator" ? "越权拦截：尝试将无权使用的 Orca Bot 加为任务协作人" : "越权拦截：尝试将任务指派给无权使用的 Orca Bot";
      await recordOrcaDeniedAudit(client, actor, "orca_bot", u.orcaVirtualBot.botId, detail);
      // 审计已写（或已延期登记）：置 denialRecorded，避免 withPmsDenialAudit 重复落第二条
      const err = new PmsForbiddenError(missingMsg, { entityId: u.orcaVirtualBot.botId, detail });
      (err as PmsForbiddenError & { denialRecorded?: boolean }).denialRecorded = true;
      throw err;
    }
  }

  // 插件关闭时彻底禁止指派给 Orca 虚拟执行者
  await assertOrcaPluginEnabled(client);
  await assertOrcaDispatch(client, actor, `assign_task_bot:${u.orcaVirtualBot.botId}`);

  if (!projectId) {
    await recordOrcaDeniedAudit(
      client,
      actor,
      "orca_task_run",
      "standalone",
      `拒绝将独立任务指派给 Orca Bot「${u.orcaVirtualBot.bot.name}」：无所属绑定项目`,
    );
    throw new OrcaPluginError(400, "standalone_not_allowed", "独立任务无法指派给 Orca 专职研发 Bot，请先将任务归入已绑定 Orca 的开发项目");
  }

  // v5 #8：项目没绑 Orca 仓库也可以指派（Bot 以评论交付方案与成果），只要求 Bot 是本项目成员
  const projectBot = await client.projectOrcaBot.findUnique({
    where: { projectId_botId: { projectId, botId: u.orcaVirtualBot.botId } },
    select: { id: true },
  });

  if (!projectBot) {
    await recordOrcaDeniedAudit(
      client,
      actor,
      "orca_task_run",
      projectId,
      `越权拦截：Bot「${u.orcaVirtualBot.bot.name}」（${u.orcaVirtualBot.botId}）未挂载到项目 ${projectId}`,
    );
    throw new OrcaPluginError(403, "bot_not_mounted", `专职 Bot「${u.orcaVirtualBot.bot.name}」尚未挂载到当前项目，无法跨项目指派`);
  }

  return {
    isOrcaBot: true,
    botId: u.orcaVirtualBot.botId,
    botName: u.orcaVirtualBot.bot.name,
    virtualUserId: u.id,
  };
}

/**
 * 供 Base 多维表格（pms.task）成员字典补充当前用户可见的已挂载 Orca 虚拟执行者：
 * - 插件关闭时返回空数组（100% 零侵入）；
 * - 仅包含当前用户有权查看的已绑定项目下已挂载的 Orca Bot 虚拟用户。
 */
export async function listAccessibleOrcaVirtualUsersForBase(
  client: DbClient,
  user: OrcaActor,
): Promise<{ id: string; name: string; avatarColor: string; title: string | null }[]> {
  if (!(await isOrcaPluginEnabled(client))) return [];
  if (!hasOrcaView(user) || !hasPmsView(user) || !(await isPmsAppEnabled(client))) return [];

  const scope = await projectScopeWhere(client, user);
  const ownership = await resolveOrcaScope(client, user);
  const projectBots = (await client.projectOrcaBot.findMany({
    where: {
      project: { AND: [scope, { orcaBindings: { some: {} } }] },
    },
    select: {
      bot: {
        select: {
          id: true,
          name: true,
          roleTag: true,
          virtualUser: { select: { user: { select: { id: true, name: true, avatarColor: true, title: true, active: true } } } },
        },
      },
    },
  })).filter((pb) => ownership.botIds.has(pb.bot.id));

  const byUserId = new Map<string, { id: string; name: string; avatarColor: string; title: string | null }>();
  for (const pb of projectBots) {
    const vu = pb.bot.virtualUser?.user;
    if (vu && vu.active) {
      byUserId.set(vu.id, { id: vu.id, name: vu.name, avatarColor: vu.avatarColor, title: vu.title ?? "Orca 研发 Bot" });
    }
  }
  return [...byUserId.values()];
}

/**
 * 查询某开发项目的 Orca 派单候选（仓库白名单 + 已挂载专职 Bot 及其受控虚拟 UserId）。
 * - 插件关闭：返回 enabled: false, bound: false, canDispatch: false 与空列表；
 * - 未绑定项目或无查看权限：返回 bound: false。
 */
export async function getProjectOrcaDispatchOptions(
  client: DbClient,
  user: OrcaActor,
  projectId: string,
): Promise<ProjectOrcaDispatchOptionsDTO> {
  const empty: ProjectOrcaDispatchOptionsDTO = {
    enabled: false,
    bound: false,
    canDispatch: false,
    projectId,
    repos: [],
    bots: [],
  };
  if (!(await isOrcaPluginEnabled(client))) return empty;
  if (!hasOrcaView(user) || !hasPmsView(user) || !(await isPmsAppEnabled(client))) return { ...empty, enabled: true };
  if (!(await canViewProject(user, projectId, client))) return { ...empty, enabled: true };

  const ownership = await resolveOrcaScope(client, user);
  const [bindings, mountedProjectBots] = await Promise.all([
    client.projectOrcaBinding.findMany({
      where: { projectId },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
      include: {
        repo: {
          select: {
            id: true,
            displayName: true,
            defaultBranch: true,
            currentBranch: true,
            host: { select: { id: true, name: true, online: true } },
          },
        },
      },
    }),
    client.projectOrcaBot.findMany({
      where: { projectId },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
      include: {
        bot: {
          select: {
            id: true,
            name: true,
            roleTag: true,
            specialty: true,
            paused: true,
            instanceId: true,
          },
        },
      },
    }),
  ]);

  const projectBots = mountedProjectBots.filter((pb) => ownership.botIds.has(pb.botId));
  const bound = bindings.length > 0;
  // v5 #8：未绑定仓库的项目也能把可见 Bot 设为负责人 / 协作人（以评论交付），只是没有仓库 / 主机等派单配置
  const canDispatch = hasOrcaDispatch(user);

  const primaryBotIds = viewerPrimaryBotIds(projectBots, (pb) => pb.botId);
  const bots: ProjectOrcaDispatchOptionsDTO["bots"] = [];
  for (const pb of projectBots) {
    const vu = await ensureOrcaBotVirtualUser(client, pb.bot);
    bots.push({
      id: visibleBotId(ownership, pb.bot.id)!,
      name: visibleBotName(ownership, pb.bot.id, pb.bot.name)!,
      roleTag: normalizeBotRoleTag(pb.bot.roleTag),
      specialty: pb.bot.specialty,
      isPrimary: primaryBotIds.has(pb.botId),
      allowProjectIm: pb.allowProjectIm,
      virtualUserId: vu.userId,
      avatarColor: vu.avatarColor,
    });
  }
  if (!bound) return { enabled: true, bound: false, canDispatch, projectId, repos: [], bots };

  // 绑定展示名与项目 Orca 摘要同一规则：逻辑项目绑定只在仍有有效检出时用查看者级身份名，否则中性占位
  const bindingIdentities = await loadVisibleProjectIdentities(client, bindings.map((b) => b.orcaProjectRefId), ownership.ownedInstanceIds);

  const primaryBinding = bindings[0];
  const primaryBot = projectBots[0]?.bot;
  let hostOptions: ProjectOrcaDispatchOptionsDTO["hostOptions"] = [];
  if (primaryBinding) {
    try {
      const resolved = await resolveDispatchHostSetup(client, {
        binding: primaryBinding,
        legacyRepoId: primaryBinding.repoId,
        botInstanceId: primaryBot?.instanceId ?? null,
        baseBranch: primaryBinding.targetBranch || primaryBinding.repo.defaultBranch || primaryBinding.repo.currentBranch || "main",
      });
      // 没有派单权限的人只带出自己的主机
      hostOptions = canDispatch ? resolved.options : resolved.options.filter((o) => ownership.ownedInstanceIds.has(o.instanceId));
    } catch {
      hostOptions = [];
    }
  }

  const ownsHost = (hostId: string) => ownership.ownedHostIds.has(hostId);
  return {
    enabled: true,
    bound: true,
    canDispatch,
    projectId,
    hostOptions,
    defaultWorkMode: primaryBinding?.defaultWorkMode === "BOT_LED" ? "BOT_LED" : "WORKER_DIRECT",
    leadBotId: visibleBotId(ownership, primaryBinding?.leadBotId),
    repos: bindings.map((b) => ({
      id: b.repo.id,
      displayName: bindingRepoDisplayName(b, bindingIdentities),
      // 主机信息只给主机的所有者；这份数据会发给项目里的每个成员
      hostName: ownsHost(b.repo.host.id) ? b.repo.host.name : null,
      hostOnline: ownsHost(b.repo.host.id) ? b.repo.host.online : null,
      targetBranch: b.targetBranch || b.repo.defaultBranch || b.repo.currentBranch || "main",
      isPrimary: b.isPrimary,
      enableQaReview: b.enableQaReview,
      defaultExecutionMode: normalizeExecutionMode(b.defaultExecutionMode),
      triggerStatus: normalizeTriggerStatus(b.triggerStatus),
    })),
    bots,
  };
}

/** 列出指定项目关联群内已开启 allowProjectIm 的 Orca 专职 Bot（供 IM Composer @ 联想使用；插件关闭时恒返回空数组） */
export async function listProjectImOrcaMentions(
  client: DbClient,
  projectId: string,
): Promise<{ id: string; label: string; color: string; title: string | null }[]> {
  if (!(await isOrcaPluginEnabled(client))) return [];
  const projectBots = await client.projectOrcaBot.findMany({
    where: {
      projectId,
      allowProjectIm: true,
      bot: { paused: false, host: { node: { enabled: true } } },
    },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    include: {
      bot: {
        select: { id: true, name: true, roleTag: true, specialty: true },
      },
    },
  });
  const out: { id: string; label: string; color: string; title: string | null }[] = [];
  for (const pb of projectBots) {
    const vu = await ensureOrcaBotVirtualUser(client, pb.bot);
    out.push({
      id: vu.userId,
      label: `Orca · ${pb.bot.name}`,
      color: vu.avatarColor,
      title: pb.bot.specialty || "Orca 项目群专职 Bot",
    });
  }
  return out;
}
