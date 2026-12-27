/** Orca Bridge 任务写入口的共享事务、权限复查、严格请求体与文本净化。 */
import "server-only";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { queueTaskChanged } from "@/lib/im/task-cards";
import { canEditProjectTasks } from "@/lib/pms/access";
import { addTaskComment, createTask, TASK_DESCRIPTION_MAX, TASK_TITLE_MAX, updateTask } from "@/lib/pms/service";
import { canEditTask, taskVisibleWhere } from "@/lib/pms/task-access";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { HIDDEN_ORCA_BOT_NAME, loadHiddenBotIdentities, clampRedactedBotIdentityText, redactBotIdentityText } from "./bot-identity";
import { assertOrcaPluginEnabled, hasPmsView, isPmsAppEnabled, OrcaPluginError, recordOrcaDeniedAudit, reloadFreshUserForTx, withDeferredDeniedAudits, type OrcaActor } from "./guard";
import { resolveOrcaScope } from "./ownership";
import { sanitizeOrcaText } from "./redact";
import { createOrcaTaskOrigin, ORCA_TASK_EXT_KEY, readOrcaTaskOrigin, writeOrcaTaskOrigin, type OrcaTaskOrigin } from "./task-origin";
import { loadBridgeActor, type BridgeActorContext } from "./bridge-tasks";
import { runSqliteImmediateTx, type OrcaWriteTx } from "./v3/tx";

const BRIDGE_ACTOR_ERROR = "bridgeActorError";
type BridgeNodeRef = { id: string; createdById: string | null };

function markActorError(err: unknown): never {
  if (err && typeof err === "object") (err as Record<string, unknown>)[BRIDGE_ACTOR_ERROR] = true;
  throw err;
}

export function isBridgeActorError(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as Record<string, unknown>)[BRIDGE_ACTOR_ERROR] === true;
}

/**
 * 写路由统一外壳：预检接入人 → 实时事件缓冲 + SQLite 立即写事务 → 锁内复查节点 / 插件 / 最新权限。
 * 目标越权错误在 fn 内抛出，不带 actor 标记；同步批量接口据此区分「整条凭证失效」与「单条目标 forbidden」。
 */
export async function runBridgeTaskWrite<T>(
  client: DbClient,
  node: BridgeNodeRef,
  fn: (tx: OrcaWriteTx, user: OrcaActor & BridgeActorContext["user"]) => Promise<T>,
  opts: { actor?: BridgeActorContext } = {},
): Promise<{ result: T; user: OrcaActor & BridgeActorContext["user"] }> {
  let actor: BridgeActorContext;
  try {
    actor = opts.actor ?? (await loadBridgeActor(client, node));
  } catch (err) {
    markActorError(err);
  }
  const { result, flush } = await withDeferredDeniedAudits(client, () =>
    withRealtimeBuffer(() =>
      runSqliteImmediateTx(client, async (tx) => {
        let freshUser: OrcaActor & BridgeActorContext["user"];
        try {
          const freshNode = await tx.orcaBridgeNode.findUnique({ where: { id: node.id }, select: { enabled: true, createdById: true } });
          if (!freshNode?.enabled || freshNode.createdById !== node.createdById) {
            throw new OrcaPluginError(401, "invalid_token", "Bridge 同步 Token 无效或节点已停用/吊销");
          }
          await assertOrcaPluginEnabled(tx);
          freshUser = (await reloadFreshUserForTx(tx, actor.user)) as OrcaActor & BridgeActorContext["user"];
          if (!hasPmsView(freshUser) || !(await isPmsAppEnabled(tx))) {
            throw new OrcaPluginError(403, "forbidden", "需要 PMS 项目查看权限，且 PMS 应用处于启用状态");
          }
        } catch (err) {
          markActorError(err);
        }
        return { value: await fn(tx, freshUser), user: freshUser };
      }, { timeout: 30_000, maxWait: 10_000 }),
    ),
  );
  await flush();
  return { result: result.value, user: result.user };
}

/** 事务内加载一次「该接入人可用 Bot 对外一律不可见」的身份表；外来文本按旁观者视角脱敏 */
export async function bridgeTextCleaner(tx: DbClient, user: Pick<OrcaActor, "id">) {
  const scope = await resolveOrcaScope(tx, user);
  const botIds = [...scope.botIds];
  const [hidden, rows] = await Promise.all([
    loadHiddenBotIdentities(tx, { id: "" }, { botIds }),
    botIds.length ? tx.orcaBot.findMany({ where: { id: { in: botIds } }, select: { orcaBotId: true } }) : Promise.resolve([]),
  ]);
  const externalIds = rows.map((r) => r.orcaBotId).filter(Boolean);
  return (input: string, max: number): string => {
    let out = redactBotIdentityText(sanitizeOrcaText(input), hidden);
    // HiddenBotIdentity 只覆盖内部 Bot id / 虚拟用户 id；Orca 侧外部 orcaBotId 也按同一占位符替换
    for (const id of externalIds) out = out.split(id).join(HIDDEN_ORCA_BOT_NAME);
    return clampRedactedBotIdentityText(out, max, hidden);
  };
}

async function deny(tx: DbClient, user: Pick<OrcaActor, "id">, entityId: string, status: 403 | 404, code: "forbidden" | "not_found", message: string, detail: string): Promise<never> {
  await recordOrcaDeniedAudit(tx, user, "task", entityId.slice(0, 64), detail);
  throw new OrcaPluginError(status, code, message);
}

export async function requireEditableTask(tx: DbClient, user: OrcaActor, taskId: string) {
  const task = await tx.task.findFirst({
    where: { AND: [{ id: taskId }, await taskVisibleWhere(tx, user)] },
    select: {
      id: true,
      no: true,
      projectId: true,
      reporterId: true,
      assigneeId: true,
      parentId: true,
      title: true,
      description: true,
      status: true,
      ext: true,
      updatedAt: true,
      project: { select: { id: true, code: true, name: true } },
    },
  });
  if (!task) {
    return deny(tx, user, taskId, 404, "not_found", "任务不存在或无权访问", "越权拦截：Bridge 任务写入目标不存在或不可见");
  }
  if (!(await canEditTask(tx, user, task))) {
    return deny(tx, user, taskId, 403, "forbidden", "没有编辑该任务的权限", "越权拦截：Bridge 任务写入目标可见但不可编辑");
  }
  return task;
}

/** projectId 入参同时接受 OA 项目 id 与 code；两者都可能命中时优先 id */
export async function findBridgeVisibleProject(tx: DbClient, user: OrcaActor, idOrCode: string) {
  const rows = await tx.project.findMany({
    where: { AND: [await projectScopeWhere(tx, user), { OR: [{ id: idOrCode }, { code: idOrCode }] }] },
    select: { id: true, code: true, name: true },
    orderBy: { createdAt: "asc" },
  });
  return rows.find((p) => p.id === idOrCode) ?? rows[0] ?? null;
}

export async function requireWritableProject(tx: DbClient, user: OrcaActor, idOrCode: string) {
  const project = await findBridgeVisibleProject(tx, user, idOrCode);
  if (!project) {
    return deny(tx, user, idOrCode, 404, "not_found", "项目不存在或无权访问", "越权拦截：Bridge 任务写入项目不存在或不可见");
  }
  if (!(await canEditProjectTasks(user, project.id, tx))) {
    return deny(tx, user, project.id, 403, "forbidden", "没有编辑该项目任务的权限", "越权拦截：Bridge 任务写入项目可见但不可编辑");
  }
  return project;
}

export function asBridgePayloadError(err: unknown): never {
  if (err instanceof Error && err.constructor === Error) throw new OrcaPluginError(400, "invalid_payload", err.message || "请求参数不正确");
  throw err;
}

/** 严格请求体：第一个错误转成 400 invalid_payload；未知键给出中文字段名 */
export function parseBridgePayload<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0] as ({ code?: string; keys?: string[]; path?: (string | number)[]; message?: string; received?: unknown } | undefined);
  let message = issue?.message && !issue.message.startsWith("Invalid") ? issue.message : "请求参数不正确";
  if (issue?.code === "unrecognized_keys" && issue.keys?.length) message = `未知字段：${issue.keys.join("、")}`;
  else if (issue?.received === "undefined" || issue?.message?.includes("received undefined")) message = `缺少必需字段：${String(issue.path?.[0] ?? "参数")}`;
  throw new OrcaPluginError(400, "invalid_payload", message);
}

export const bridgeExternalRefSchema = z.string().regex(/^[\x21-\x7e]{1,200}$/, "externalRef 必须是 1-200 个不含空白字符的可打印 ASCII 字符");

/** 只在创建人本人链接，或链接落在本次请求项目内时承认 externalRef；其余的同名 ref 对该请求等于不存在 */
export async function findBridgeTaskByExternalRef(tx: DbClient, user: OrcaActor, externalRef: string, projectId: string | null) {
  const rows = await tx.task.findMany({
    where: { AND: [await taskVisibleWhere(tx, user), { ext: { contains: `"externalRef":${JSON.stringify(externalRef)}` } }] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const exact = rows
    .map((task) => ({ task, origin: readOrcaTaskOrigin(task.ext) }))
    .filter((x): x is { task: (typeof rows)[number]; origin: NonNullable<ReturnType<typeof readOrcaTaskOrigin>> } => x.origin?.externalRef === externalRef);
  return exact.find((x) => x.origin.linkedById === user.id) ?? (projectId === null ? null : (exact.find((x) => x.task.projectId === projectId) ?? null));
}

/** 溯源簿记不能 bump task.updatedAt：显式写回原值，只替换 ext 中的保留键 */
export async function saveBridgeTaskOrigin(tx: DbClient, taskId: string, ext: string, origin: OrcaTaskOrigin, updatedAt: Date) {
  await tx.task.update({ where: { id: taskId }, data: { ext: writeOrcaTaskOrigin(ext, origin), updatedAt } });
}

const realDate = (v: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() + 1 === Number(m[2]) && d.getUTCDate() === Number(m[3]);
};
const bridgeDateSchema = z.string().refine(realDate, "日期必须是合法的 YYYY-MM-DD");

export const bridgeCreateSchema = z.strictObject({
  projectId: z.string().trim().min(1, "请选择项目"),
  title: z.string().trim().min(1, "请填写任务标题").max(TASK_TITLE_MAX, "标题过长"),
  description: z.string().max(TASK_DESCRIPTION_MAX, "描述过长").optional(),
  status: z.enum(["TODO", "IN_PROGRESS", "REVIEW", "DONE"]).optional(),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).optional(),
  startDate: bridgeDateSchema.optional(),
  dueDate: bridgeDateSchema.optional(),
  externalRef: bridgeExternalRefSchema.optional(),
});

export type BridgeCreateInput = z.output<typeof bridgeCreateSchema>;

export async function createBridgeTask(client: DbClient, node: BridgeNodeRef, input: BridgeCreateInput) {
  if (input.startDate && input.dueDate && input.startDate > input.dueDate) throw new OrcaPluginError(400, "invalid_payload", "截止日期不能早于开始日期");
  return runBridgeTaskWrite(client, node, async (tx, user) => {
    if (input.externalRef) {
      const ownHit = await findBridgeTaskByExternalRef(tx, user, input.externalRef, null);
      if (ownHit) return { taskId: ownHit.task.id, created: false };
    }
    // 幂等查找先于可写性判定：项目里已有同一 ref 时，viewer 也拿到同一个任务而不是误报 forbidden
    const visibleProject = await findBridgeVisibleProject(tx, user, input.projectId);
    if (input.externalRef && visibleProject) {
      const hit = await findBridgeTaskByExternalRef(tx, user, input.externalRef, visibleProject.id);
      if (hit) return { taskId: hit.task.id, created: false };
    }
    const project = await requireWritableProject(tx, user, input.projectId);
    const clean = await bridgeTextCleaner(tx, user);
    const title = clean(input.title, TASK_TITLE_MAX).trim();
    if (!title) throw new OrcaPluginError(400, "invalid_payload", "请填写任务标题");
    const description = input.description === undefined ? undefined : clean(input.description, TASK_DESCRIPTION_MAX);
    let task;
    try {
      task = await createTask(
        tx,
        user,
        project.id,
        {
          title,
          description,
          status: input.status,
          priority: input.priority,
          startDate: input.startDate,
          dueDate: input.dueDate,
          ext: { [ORCA_TASK_EXT_KEY]: { linkedById: user.id, ...(input.externalRef ? { externalRef: input.externalRef } : {}) } },
        },
        { via: "Orca" },
      );
    } catch (err) {
      asBridgePayloadError(err);
    }
    await saveBridgeTaskOrigin(tx, task.id, task.ext, createOrcaTaskOrigin(user.id, task.updatedAt, input.externalRef), task.updatedAt);
    await queueTaskChanged(tx, [task.id]);
    return { taskId: task.id, created: true };
  });
}

export const bridgeStatusSchema = z.strictObject({ status: z.enum(["TODO", "IN_PROGRESS", "REVIEW", "DONE"], "status 只支持 TODO / IN_PROGRESS / REVIEW / DONE") });

export async function updateBridgeTaskStatus(client: DbClient, node: BridgeNodeRef, taskId: string, input: z.output<typeof bridgeStatusSchema>) {
  return runBridgeTaskWrite(client, node, async (tx, user) => {
    const task = await requireEditableTask(tx, user, taskId);
    if (task.status === input.status) return { changed: false };
    try {
      await updateTask(tx, user, taskId, { status: input.status }, { via: "Orca" });
    } catch (err) {
      asBridgePayloadError(err);
    }
    await queueTaskChanged(tx, [taskId]);
    return { changed: true };
  });
}

export const bridgeCommentSchema = z.strictObject({ content: z.string().trim().min(1, "请输入评论内容").max(20_000, "评论过长") });

export async function addBridgeTaskComment(client: DbClient, node: BridgeNodeRef, taskId: string, input: z.output<typeof bridgeCommentSchema>) {
  return runBridgeTaskWrite(client, node, async (tx, user) => {
    await requireEditableTask(tx, user, taskId);
    const clean = await bridgeTextCleaner(tx, user);
    const content = clean(input.content, 20_000).trim();
    if (!content) throw new OrcaPluginError(400, "invalid_payload", "请输入评论内容");
    try {
      const comment = await addTaskComment(tx, user, taskId, content, { via: "Orca" });
      await queueTaskChanged(tx, [taskId]);
      return { commentId: comment.id, createdAt: comment.createdAt, content: comment.content };
    } catch (err) {
      asBridgePayloadError(err);
    }
  });
}
