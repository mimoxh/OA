/**
 * 桥节点只读查询 OA 任务（GET /api/orca/bridge/tasks）：以节点接入人的身份查，只含他在 PMS 里看得到、且绑定了 Orca 的项目与任务。
 * 项目带出的检出标识：自己的检出原样给出；别人的检出按成员规则（需要 orca:view），带内网主机的项目 id 与远端既不返回，也不参与匹配。
 */
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { loadToolContext } from "@/lib/ai/tools/context";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { formatDate } from "@/lib/format";
import { getTaskHref } from "@/lib/pms/links";
import { publicBaseUrl } from "@/lib/im/webhook-outbound";
import { TASK_STATUSES } from "@/lib/pms/service";
import { canEditTask, taskVisibleWhere } from "@/lib/pms/task-access";
import { taskCode, taskSearchWhere } from "@/lib/pms/task-project";
import { hasOrcaView, hasPmsView, OrcaPluginError, type OrcaActor } from "./guard";
import { loadBotIntroducers, maskHiddenTaskAssignees } from "./introducer";
import { resolveOrcaScope } from "./ownership";
import { clampRedactedBotIdentityText, HIDDEN_ORCA_BOT_NAME, loadHiddenOrcaVirtualUsers, redactBotIdentityText } from "./bot-identity";
import { readOrcaTaskOrigin, ORCA_SOURCE } from "./task-origin";
import { memberSafeRemoteKey } from "./remotes";
import { canonicalRemoteKey, normalizeProjectKey } from "./v3/canonical-remote";
import { includingRemovedOrcaRows } from "./v3/removed-rows";
import { loadStaleInstanceIds } from "./v3/session-link";
import { arrOf } from "./v3/view-helpers";

export type BridgeTaskListDTO = {
  projects: { id: string; code: string; name: string; href: string; orcaRepoIds: string[]; orcaProjectIds: string[] }[];
  tasks: {
    id: string;
    code: string;
    title: string;
    status: string;
    priority: string;
    assigneeName: string | null;
    /** 负责人是该用户看不到的 Orca Bot，已换成引入人 */
    aiAssisted: boolean;
    projectId: string;
    projectCode: string;
    projectName: string;
    dueDate: string | null;
    href: string;
  }[];
};

const OPEN_STATUSES = ["TODO", "IN_PROGRESS", "REVIEW"] as const;
const STATUS_MESSAGE = `status 只支持 ${TASK_STATUSES.join(" / ")} / OPEN，多个用逗号分隔`;
const LIMIT_MESSAGE = "limit 必须是 1 到 100 的整数";
const text = (name: string, max: number) => z.string().trim().max(max, `${name} 不能超过 ${max} 个字符`);

const querySchema = z.object({
  orcaProjectId: text("orcaProjectId", 240).optional(),
  orcaRepoId: text("orcaRepoId", 200).optional(),
  // 识别不出的远端得到 null：不匹配任何项目，不能当成没传
  remoteKey: text("remoteKey", 500).transform((v) => normalizeProjectKey(v) ?? canonicalRemoteKey(v)).optional(),
  status: z
    .string()
    .transform((v) => v.split(",").map((s) => s.trim()))
    .pipe(z.array(z.enum([...TASK_STATUSES, "OPEN"], STATUS_MESSAGE)).transform((xs) => [...new Set(xs.flatMap((x) => (x === "OPEN" ? [...OPEN_STATUSES] : [x])))]))
    .optional(),
  scope: z.literal("bound", "scope 只支持 bound").default("bound"),
  keyword: text("keyword", 120).optional(),
  limit: z.string().regex(/^\d+$/, LIMIT_MESSAGE).transform(Number).pipe(z.number().min(1, LIMIT_MESSAGE).max(100, LIMIT_MESSAGE)).default(50),
});
type BridgeTaskQuery = z.infer<typeof querySchema>;

/** 空白参数等同于没传，不认识的参数忽略 */
function parseQuery(params: URLSearchParams): BridgeTaskQuery {
  const parsed = querySchema.safeParse(Object.fromEntries([...params].filter(([, v]) => v.trim())));
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "查询参数不正确");
  return parsed.data;
}

type VisibleBinding = {
  repoId: string;
  orcaProjectRefId: string | null;
  /** Orca 原生的仓库 id、项目 id 与归一化后的远端 key，只含该用户看得到的 */
  orcaRepoIds: string[];
  orcaProjectIds: string[];
  remoteKeys: string[];
};
type BoundProject = { id: string; code: string; name: string; bindings: VisibleBinding[] };

const isString = (x: unknown): x is string => typeof x === "string";
const unique = (xs: readonly string[]) => [...new Set(xs)];
const keysOf = (primary: string | null, keysJson: string) => [primary, ...arrOf(keysJson, isString)].filter(isString);

async function loadBoundProjects(client: DbClient, user: OrcaActor): Promise<BoundProject[]> {
  const bindings = await client.projectOrcaBinding.findMany({
    where: { project: await projectScopeWhere(client, user) },
    select: {
      repoId: true,
      orcaProjectRefId: true,
      project: { select: { id: true, code: true, name: true } },
      repo: { select: { hostId: true, orcaRepoId: true, orcaProjectId: true } },
    },
    orderBy: [{ project: { code: "asc" } }, { isPrimary: "desc" }, { createdAt: "asc" }],
  });
  if (!bindings.length) return [];
  const logicalIds = unique(bindings.map((b) => b.orcaProjectRefId).filter(isString));
  const [scope, logicalProjects, setups] = await Promise.all([
    resolveOrcaScope(client, user),
    client.orcaProject.findMany({ where: { id: { in: logicalIds } }, select: { id: true, primaryRemoteKey: true, remoteKeysJson: true } }),
    // 已移除的检出也要读：旧版仓库行没有移除标记，靠它区分「检出已移除」与「还没有检出行」
    client.orcaHostSetup.findMany({
      where: includingRemovedOrcaRows({ OR: [{ projectId: { in: logicalIds } }, { legacyRepoId: { in: unique(bindings.map((b) => b.repoId)) } }] }),
      select: {
        instanceId: true,
        projectId: true,
        legacyRepoId: true,
        orcaRepoId: true,
        orcaProjectId: true,
        canonicalKey: true,
        remoteKeysJson: true,
        removedAt: true,
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  const staleInstanceIds = await loadStaleInstanceIds(client, setups.map((s) => s.instanceId));
  const logicalById = new Map(logicalProjects.map((p) => [p.id, p]));
  const memberView = hasOrcaView(user);
  // 内网主机只给检出所有者：别人检出上带内网主机的标识，对其他人等于不存在
  const canSee = (key: string, owned: boolean) => owned || (memberView && memberSafeRemoteKey(key) === key);

  const projects = new Map<string, BoundProject>();
  for (const b of bindings) {
    const rows = setups.filter((s) => s.legacyRepoId === b.repoId || (b.orcaProjectRefId !== null && s.projectId === b.orcaProjectRefId));
    const checkouts = rows
      .filter((s) => !s.removedAt && !staleInstanceIds.has(s.instanceId))
      .map((s) => ({
        owned: scope.ownedInstanceIds.has(s.instanceId),
        orcaRepoId: s.orcaRepoId,
        orcaProjectId: s.orcaProjectId,
        remoteKeys: keysOf(s.canonicalKey, s.remoteKeysJson),
      }));
    // 还没有检出行的旧版仓库自己就是一份检出
    if (!rows.some((s) => s.legacyRepoId === b.repoId)) {
      checkouts.push({ owned: scope.ownedHostIds.has(b.repo.hostId), orcaRepoId: b.repo.orcaRepoId, orcaProjectId: b.repo.orcaProjectId, remoteKeys: [] });
    }
    if (!memberView && !checkouts.some((c) => c.owned)) continue;
    const logical = b.orcaProjectRefId ? logicalById.get(b.orcaProjectRefId) : undefined;
    // 逻辑项目行汇总了所有人的检出：全部有效检出都是自己的，才能当成自己的
    const allOwned = checkouts.length > 0 && checkouts.every((c) => c.owned);
    const project = projects.get(b.project.id) ?? { ...b.project, bindings: [] };
    project.bindings.push({
      repoId: b.repoId,
      orcaProjectRefId: b.orcaProjectRefId,
      orcaRepoIds: checkouts.filter((c) => canSee(c.orcaRepoId, c.owned)).map((c) => c.orcaRepoId),
      orcaProjectIds: checkouts.flatMap((c) => (c.orcaProjectId && canSee(c.orcaProjectId, c.owned) ? [c.orcaProjectId] : [])),
      remoteKeys: [
        ...checkouts.flatMap((c) => c.remoteKeys.filter((k) => canSee(k, c.owned))),
        ...(logical ? keysOf(logical.primaryRemoteKey, logical.remoteKeysJson).filter((k) => canSee(k, allOwned)) : []),
      ],
    });
    projects.set(b.project.id, project);
  }
  return [...projects.values()];
}

/** 同时给出的条件要落在同一条绑定上 */
function matchesQuery(b: VisibleBinding, q: BridgeTaskQuery): boolean {
  return (
    (q.orcaRepoId === undefined || b.repoId === q.orcaRepoId || b.orcaRepoIds.includes(q.orcaRepoId)) &&
    (q.orcaProjectId === undefined || b.orcaProjectRefId === q.orcaProjectId || b.orcaProjectIds.includes(q.orcaProjectId)) &&
    (q.remoteKey === undefined || (q.remoteKey !== null && b.remoteKeys.includes(q.remoteKey)))
  );
}

export async function listBridgeTasks(client: DbClient, node: { createdById: string | null }, params: URLSearchParams): Promise<BridgeTaskListDTO> {
  const ctx = node.createdById ? await loadToolContext(client, node.createdById) : null;
  if (!ctx) throw new OrcaPluginError(403, "forbidden", "节点接入人的账号已停用或不存在，无法读取任务");
  const query = parseQuery(params);
  const { user } = ctx;
  if (!hasPmsView(user) || ctx.disabledApps.has("pms")) return { projects: [], tasks: [] };

  const projects = (await loadBoundProjects(client, user)).filter((p) => p.bindings.some((b) => matchesQuery(b, query)));
  if (!projects.length) return { projects: [], tasks: [] };

  const rows = await client.task.findMany({
    where: {
      AND: [
        await taskVisibleWhere(client, user),
        { projectId: { in: projects.map((p) => p.id) } },
        query.status ? { status: { in: query.status } } : {},
        query.keyword ? taskSearchWhere(query.keyword) : {},
      ],
    },
    select: {
      id: true,
      no: true,
      title: true,
      status: true,
      priority: true,
      dueDate: true,
      projectId: true,
      assigneeId: true,
      assignee: { select: { name: true } },
      project: { select: { id: true, code: true, name: true } },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    take: query.limit,
  });

  return {
    projects: projects.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      href: `/pms/projects/${p.id}`,
      orcaRepoIds: unique(p.bindings.flatMap((b) => b.orcaRepoIds)),
      orcaProjectIds: unique(p.bindings.flatMap((b) => b.orcaProjectIds)),
    })),
    tasks: (await maskHiddenTaskAssignees(client, user, rows)).map((t) => {
      const project = t.project!; // 上面的条件只取绑定项目内的任务
      const assignee: { name: string; aiAssisted?: boolean } | null = t.assignee;
      return {
        id: t.id,
        code: taskCode(t),
        title: t.title,
        status: t.status,
        priority: t.priority,
        assigneeName: assignee?.name ?? null,
        aiAssisted: assignee?.aiAssisted === true,
        projectId: project.id,
        projectCode: project.code,
        projectName: project.name,
        dueDate: t.dueDate ? formatDate(t.dueDate) : null,
        href: getTaskHref({ id: t.id, projectId: t.projectId }),
      };
    }),
  };
}

export type BridgeActorContext = NonNullable<Awaited<ReturnType<typeof loadToolContext>>>;

/** 新读写端点的接入人：账号必须有效，且 PMS 应用与 pms:view 同时可用 */
export async function loadBridgeActor(client: DbClient, node: { createdById: string | null }): Promise<BridgeActorContext> {
  const ctx = node.createdById ? await loadToolContext(client, node.createdById) : null;
  if (!ctx) throw new OrcaPluginError(403, "forbidden", "节点接入人的账号已停用或不存在，无法访问任务");
  if (!hasPmsView(ctx.user) || ctx.disabledApps.has("pms")) {
    throw new OrcaPluginError(403, "forbidden", "需要 PMS 项目查看权限，且 PMS 应用处于启用状态");
  }
  return ctx;
}

export type BridgeTaskDetailDTO = {
  id: string;
  code: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assigneeName: string | null;
  aiAssisted: boolean;
  reporterName: string;
  projectId: string | null;
  projectCode: string | null;
  projectName: string | null;
  startDate: string | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  attachmentCount: number;
  commentCount: number;
  comments: { id: string; authorName: string; aiAssisted: boolean; content: string; createdAt: string }[];
  source: "Orca" | null;
  externalRef: string | null;
  canEdit: boolean;
  href: string;
  url: string;
};

const dateOrNull = (d: Date | null) => (d ? formatDate(d) : null);
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

/** 单个任务的 Bridge 详情：读操作不写 denied 审计，不可见与不存在同形 404 */
export async function loadBridgeTaskDetail(client: DbClient, user: BridgeActorContext["user"], taskId: string): Promise<BridgeTaskDetailDTO> {
  const task = await client.task.findFirst({
    where: { AND: [{ id: taskId }, await taskVisibleWhere(client, user)] },
    select: {
      id: true,
      no: true,
      title: true,
      description: true,
      status: true,
      priority: true,
      assigneeId: true,
      reporterId: true,
      projectId: true,
      parentId: true,
      startDate: true,
      dueDate: true,
      completedAt: true,
      createdAt: true,
      updatedAt: true,
      ext: true,
      assignee: { select: { name: true } },
      reporter: { select: { name: true } },
      project: { select: { id: true, code: true, name: true } },
    },
  });
  if (!task) throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
  const [attachmentCount, commentCount, newest] = await Promise.all([
    client.taskAttachment.count({ where: { taskId, scope: "ATTACHMENT" } }),
    client.comment.count({ where: { targetType: "task", targetId: taskId } }),
    client.comment.findMany({
      where: { targetType: "task", targetId: taskId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 5,
      select: { id: true, authorId: true, content: true, createdAt: true, author: { select: { name: true } } },
    }),
  ]);
  const hidden = await loadHiddenOrcaVirtualUsers(client, user, [task.assigneeId, ...newest.map((c) => c.authorId)]);
  const introducers = hidden.size ? await loadBotIntroducers(client, [...hidden.values()].map((h) => h.botId), task.projectId) : new Map();
  const projection = (userId: string | null) => {
    const h = userId ? hidden.get(userId) : undefined;
    return h ? { hidden: h, introducer: introducers.get(h.botId) } : null;
  };
  const assigneeProjection = projection(task.assigneeId);
  const origin = readOrcaTaskOrigin(task.ext);
  const href = getTaskHref(task);
  return {
    id: task.id,
    code: taskCode(task),
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    assigneeName: assigneeProjection ? (assigneeProjection.introducer?.name ?? null) : (task.assignee?.name ?? null),
    aiAssisted: !!assigneeProjection?.introducer,
    reporterName: task.reporter.name,
    projectId: task.projectId,
    projectCode: task.project?.code ?? null,
    projectName: task.project?.name ?? null,
    startDate: dateOrNull(task.startDate),
    dueDate: dateOrNull(task.dueDate),
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    completedAt: isoOrNull(task.completedAt),
    attachmentCount,
    commentCount,
    comments: newest.reverse().map((c) => {
      const p = projection(c.authorId);
      const content = p ? redactBotIdentityText(c.content, [p.hidden]) : c.content;
      return {
        id: c.id,
        authorName: p ? (p.introducer?.name ?? HIDDEN_ORCA_BOT_NAME) : c.author.name,
        aiAssisted: !!p,
        content: clampRedactedBotIdentityText(content, 500, p ? [p.hidden] : []),
        createdAt: c.createdAt.toISOString(),
      };
    }),
    source: origin ? ORCA_SOURCE : null,
    externalRef: origin?.linkedById === user.id ? (origin.externalRef ?? null) : null,
    canEdit: await canEditTask(client, user, task),
    href,
    url: `${publicBaseUrl()}${href}`,
  };
}
