/**
 * Orca v4 逻辑项目联动 OA 任务列表 loader（所有者 / 成员规则可见，且严格受 PMS 项目与任务可见性约束）。
 */
import { visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotName } from "@/lib/orca/visible-bot-shared";
import type { DbClient } from "@/lib/db";
import { orcaBotChatHref } from "@/lib/orca/v3/ui-shared";
import { getTaskHref } from "@/lib/pms/links";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { taskCode } from "@/lib/pms/task-project";
import {
  assertOrcaPluginEnabled,
  hasOrcaAdmin,
  hasPmsView,
  isOrcaSuperAdmin,
  isPmsAppEnabled,
  OrcaPluginError,
  type OrcaActor,
} from "../guard";
import { canManageProject } from "@/lib/pms/access";
import { accessibleOrcaProject, canSeeOaProject, canUseBot, cleanRequired, resolveV3Access, type V3Access } from "./access";
import { itemStatusKey } from "./view-helpers";
import { loadVisibleSessionRowIds } from "./session-link";
import { viewerPrimaryBotIds } from "../project-bot-members-shared";

export type LogicalProjectTaskRowDTO = {
  id: string;
  code: string;
  title: string;
  status: "TODO" | "IN_PROGRESS" | "REVIEW";
  priority: string;
  projectId: string | null;
  projectCode: string | null;
  assignee: { id: string; name: string; avatarColor: string } | null;
  href: string;
  botLink: {
    botId: VisibleBotId | null;
    botName: VisibleBotName | null;
    sessionId: string | null;
    sessionHref: string | null;
    itemNumber: number | null;
    itemStatusKey: string | null;
  } | null;
};

export type LogicalProjectTasksDTO = {
  logicalProjectId: string;
  bound: boolean;
  restricted: boolean;
  oaProjects: { id: string; code: string; name: string }[];
  projectBots: { id: VisibleBotId; name: VisibleBotName; roleTag: string; isPrimary: boolean }[];
  counts: { TODO: number; IN_PROGRESS: number; REVIEW: number };
  tasks: LogicalProjectTaskRowDTO[];
};

const OPEN_TASK_STATUSES = ["TODO", "IN_PROGRESS", "REVIEW"] as const;

export async function loadLogicalProjectTasks(
  client: DbClient,
  user: OrcaActor,
  logicalProjectId: string,
): Promise<LogicalProjectTasksDTO> {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);
  if (!access.ownedOrcaProjectIds.has(logicalProjectId) && !accessibleOrcaProject(access, logicalProjectId)) {
    throw new OrcaPluginError(404, "not_found", "逻辑项目不存在");
  }

  const logicalProject = await client.orcaProject.findUnique({
    where: { id: logicalProjectId },
    select: { id: true },
  });
  if (!logicalProject) {
    throw new OrcaPluginError(404, "not_found", "逻辑项目不存在");
  }

  const bindings = await client.projectOrcaBinding.findMany({
    where: { orcaProjectRefId: logicalProjectId },
    include: { project: { select: { id: true, code: true, name: true } } },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
  });

  if (bindings.length === 0) {
    return emptyTasks(logicalProjectId, { bound: false, restricted: false });
  }

  const pmsOk = hasPmsView(user) && (await isPmsAppEnabled(client));
  const visibleBindings = pmsOk ? bindings.filter((b) => canSeeOaProject(access, b.project.id)) : [];
  if (visibleBindings.length === 0) {
    return emptyTasks(logicalProjectId, { bound: true, restricted: true });
  }

  return loadTasksOfProjects(client, user, access, logicalProjectId, visibleBindings.map((b) => b.project));
}

/**
 * 项目「代码与 Orca」派单列的数据，以 OA 项目为准（一个项目可绑多个仓库）。
 * 看不到项目的人得到 404；看得到项目、但手里没有可用 Bot 也不管理本项目 Orca 的普通成员得到 403。
 */
export async function loadDispatchTasks(client: DbClient, user: OrcaActor, oaProjectId: string): Promise<LogicalProjectTasksDTO> {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);
  const project =
    hasPmsView(user) && (await isPmsAppEnabled(client)) && canSeeOaProject(access, oaProjectId)
      ? await client.project.findUnique({ where: { id: oaProjectId }, select: { id: true, code: true, name: true } })
      : null;
  if (!project) throw new OrcaPluginError(404, "not_found", "项目不存在");
  if (!access.scope.botIds.size) {
    const manages = hasOrcaAdmin(user) && (isOrcaSuperAdmin(user) || (await canManageProject(user, oaProjectId, client)));
    if (!manages) throw new OrcaPluginError(403, "forbidden", "没有可用的 Bot，无法派单");
  }
  const binding = await client.projectOrcaBinding.findFirst({
    where: { projectId: oaProjectId, orcaProjectRefId: { not: null } },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    select: { orcaProjectRefId: true },
  });
  return loadTasksOfProjects(client, user, access, binding?.orcaProjectRefId ?? "", [project]);
}

const emptyTasks = (logicalProjectId: string, state: { bound: boolean; restricted: boolean }): LogicalProjectTasksDTO => ({
  logicalProjectId,
  ...state,
  oaProjects: [],
  projectBots: [],
  counts: { TODO: 0, IN_PROGRESS: 0, REVIEW: 0 },
  tasks: [],
});

/** 若干 OA 项目（调用方已确认查看者可见）的未完成任务，任务本身仍按查看者的任务权限过滤 */
async function loadTasksOfProjects(
  client: DbClient,
  user: OrcaActor,
  access: V3Access,
  logicalProjectId: string,
  projects: { id: string; code: string; name: string }[],
): Promise<LogicalProjectTasksDTO> {
  const oaProjects = [...new Map(projects.map((p) => [p.id, { id: p.id, code: p.code, name: cleanRequired(p.name) }])).values()];
  const oaProjectIds = oaProjects.map((p) => p.id);

  const [visibleWhere, projectBotRows] = await Promise.all([
    taskVisibleWhere(client, user),
    client.projectOrcaBot.findMany({
      where: { projectId: { in: oaProjectIds } },
      include: { bot: { select: { id: true, name: true, roleTag: true } } },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    }),
  ]);

  const visibleProjectBots = projectBotRows.filter((pb) => canUseBot(access, pb.bot.id));
  const projectBotsByProject = new Map<string, typeof visibleProjectBots>();
  for (const pb of visibleProjectBots) {
    const list = projectBotsByProject.get(pb.projectId) ?? [];
    list.push(pb);
    projectBotsByProject.set(pb.projectId, list);
  }
  const primaryProjectBotIds = new Set<string>();
  for (const rows of projectBotsByProject.values()) for (const id of viewerPrimaryBotIds(rows, (pb) => pb.bot.id)) primaryProjectBotIds.add(id);
  const projectBots = [...new Map(
    visibleProjectBots.map((pb) => [
      pb.bot.id,
      { id: visibleBotId(access.scope, pb.bot.id)!, name: visibleBotName(access.scope, pb.bot.id, cleanRequired(pb.bot.name))!, roleTag: pb.bot.roleTag, isPrimary: primaryProjectBotIds.has(pb.bot.id) },
    ]),
  ).values()];

  const tasks = await client.task.findMany({
    where: {
      AND: [
        visibleWhere,
        { projectId: { in: oaProjectIds }, status: { in: [...OPEN_TASK_STATUSES] } },
      ],
    },
    select: {
      id: true,
      no: true,
      title: true,
      status: true,
      priority: true,
      projectId: true,
      assignee: { select: { id: true, name: true, avatarColor: true, orcaVirtualBot: { select: { botId: true } } } },
      project: { select: { id: true, code: true } },
    },
    orderBy: [{ updatedAt: "desc" }],
    take: 200,
  });

  const taskIds = tasks.map((t) => t.id);
  const [links, runs] = taskIds.length
    ? await Promise.all([
        client.orcaTaskLink.findMany({
          where: { taskId: { in: taskIds } },
          include: {
            bot: { select: { id: true, name: true } },
            session: { select: { id: true, orcaSessionId: true } },
          },
          orderBy: { createdAt: "desc" },
        }),
        client.taskOrcaRun.findMany({
          where: { taskId: { in: taskIds } },
          include: {
            assignedBot: { select: { id: true, name: true } },
            sourceSession: { select: { id: true, orcaSessionId: true } },
          },
        }),
      ])
    : [[], []];

  const visibleSessionIds = await loadVisibleSessionRowIds(
    client,
    [
      ...links.map((l) => l.sessionId),
      ...runs.flatMap((r) => [r.sourceSessionId, r.planSessionId, r.devSessionId, r.qaSessionId]),
    ],
    { userId: user.id, sharedProjectIds: access.projectIds },
  );
  const visibleLinks = links.filter((l) => !l.sessionId || visibleSessionIds.has(l.sessionId));

  // 收集关联的 Bot 事项以便展示「Bot 处理中 · #92」
  const botIds = new Set<string>();
  const itemUids = new Set<string>();
  const chatOrcaIds = new Set<string>();
  for (const l of visibleLinks) {
    if (l.botId) botIds.add(l.botId);
    if (l.botItemUid) itemUids.add(l.botItemUid);
    if (l.session?.orcaSessionId) chatOrcaIds.add(l.session.orcaSessionId);
  }
  for (const r of runs) {
    botIds.add(r.assignedBotId);
    if (r.botItemUid) itemUids.add(r.botItemUid);
    if (r.botChatOrcaId) chatOrcaIds.add(r.botChatOrcaId);
  }
  const itemOr: Record<string, unknown>[] = [];
  if (itemUids.size) itemOr.push({ uid: { in: [...itemUids] } });
  if (chatOrcaIds.size) itemOr.push({ chatOrcaId: { in: [...chatOrcaIds] } });
  const itemRows = botIds.size && itemOr.length
    ? await client.orcaBotItem.findMany({
        where: { botId: { in: [...botIds] }, OR: itemOr },
        orderBy: { updatedAt: "desc" },
        select: { botId: true, uid: true, number: true, status: true, chatOrcaId: true },
        take: 200,
      })
    : [];
  const itemByBotUid = new Map(itemRows.map((it) => [`${it.botId}|${it.uid}`, it]));
  const itemByBotChat = new Map<string, (typeof itemRows)[number]>();
  for (const it of itemRows) {
    if (it.chatOrcaId && !itemByBotChat.has(`${it.botId}|${it.chatOrcaId}`)) {
      itemByBotChat.set(`${it.botId}|${it.chatOrcaId}`, it);
    }
  }

  const latestLinkByTask = new Map<string, (typeof visibleLinks)[number]>();
  for (const l of visibleLinks) {
    if (!latestLinkByTask.has(l.taskId)) latestLinkByTask.set(l.taskId, l);
  }
  const runByTask = new Map(runs.map((r) => [r.taskId, r]));

  const counts = { TODO: 0, IN_PROGRESS: 0, REVIEW: 0 };
  const rows: LogicalProjectTaskRowDTO[] = tasks.map((t) => {
    const st = t.status as "TODO" | "IN_PROGRESS" | "REVIEW";
    if (st in counts) counts[st]++;
    const link = latestLinkByTask.get(t.id);
    const run = runByTask.get(t.id);
    let botLink: LogicalProjectTaskRowDTO["botLink"] = null;
    if (link) {
      const it =
        (link.botId && link.botItemUid ? itemByBotUid.get(`${link.botId}|${link.botItemUid}`) : null) ??
        (link.botId && link.session?.orcaSessionId ? itemByBotChat.get(`${link.botId}|${link.session.orcaSessionId}`) : null) ??
        null;
      const botId = visibleBotId(access.scope, link.botId);
      botLink = {
        botId,
        botName: visibleBotName(access.scope, link.botId, link.bot ? cleanRequired(link.bot.name) : null),
        sessionId: link.sessionId,
        sessionHref: link.sessionId
          ? botId
            ? orcaBotChatHref(botId, { session: link.sessionId })
            : `/orca?tab=overview&session=${link.sessionId}`
          : null,
        itemNumber: botId ? it?.number ?? null : null,
        itemStatusKey: botId && it ? itemStatusKey(it.status) : null,
      };
    } else if (run) {
      const it =
        (run.botItemUid ? itemByBotUid.get(`${run.assignedBotId}|${run.botItemUid}`) : null) ??
        (run.botChatOrcaId ? itemByBotChat.get(`${run.assignedBotId}|${run.botChatOrcaId}`) : null) ??
        null;
      const sid = [run.sourceSessionId, run.planSessionId, run.devSessionId, run.qaSessionId].find((id) => !!id && visibleSessionIds.has(id)) ?? null;
      const botId = visibleBotId(access.scope, run.assignedBotId);
      botLink = {
        botId,
        botName: visibleBotName(access.scope, run.assignedBotId, cleanRequired(run.assignedBot.name)),
        sessionId: sid,
        sessionHref: sid ? (botId ? orcaBotChatHref(botId, { session: sid }) : `/orca?tab=overview&session=${sid}`) : null,
        itemNumber: botId ? it?.number ?? run.botItemNumber ?? null : null,
        itemStatusKey: botId && it ? itemStatusKey(it.status) : null,
      };
    }
    return {
      id: t.id,
      code: taskCode(t),
      title: cleanRequired(t.title),
      status: st,
      priority: t.priority,
      projectId: t.projectId,
      projectCode: t.project?.code ?? null,
      assignee: t.assignee
        ? t.assignee.orcaVirtualBot?.botId && !canUseBot(access, t.assignee.orcaVirtualBot.botId)
          ? { id: "", name: "Orca Bot", avatarColor: t.assignee.avatarColor }
          : { id: t.assignee.id, name: t.assignee.name, avatarColor: t.assignee.avatarColor }
        : null,
      href: getTaskHref({ id: t.id, projectId: t.projectId }),
      botLink,
    };
  });

  return {
    logicalProjectId,
    bound: true,
    restricted: false,
    oaProjects,
    projectBots,
    counts,
    tasks: rows,
  };
}
