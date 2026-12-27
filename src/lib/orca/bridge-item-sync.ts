/** Orca Item → OA 任务的幂等同步：每条事项独立事务，冲突按字段与两侧最后同步状态合并。 */
import "server-only";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { queueTaskChanged } from "@/lib/im/task-cards";
import { createTask, TASK_DESCRIPTION_MAX, TASK_TITLE_MAX, updateTask } from "@/lib/pms/service";
import { getTaskHref } from "@/lib/pms/links";
import { taskCode } from "@/lib/pms/task-project";
import { audit } from "@/lib/services/notify";
import { OrcaPluginError, type OrcaActor } from "./guard";
import {
  createOrcaTaskOrigin,
  hashOrcaSeenText,
  ORCA_SOURCE,
  ORCA_TASK_EXT_KEY,
  readOrcaTaskOrigin,
  type OrcaItemStatus,
  type OrcaTaskOrigin,
} from "./task-origin";
import {
  asBridgePayloadError,
  bridgeExternalRefSchema,
  bridgeTextCleaner,
  findBridgeTaskByExternalRef,
  findBridgeVisibleProject,
  isBridgeActorError,
  requireEditableTask,
  requireWritableProject,
  runBridgeTaskWrite,
  saveBridgeTaskOrigin,
} from "./bridge-task-writes";
import { loadBridgeActor, type BridgeActorContext } from "./bridge-tasks";
import type { OrcaWriteTx } from "./v3/tx";

const isoDateTime = z.string().refine((v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)), "updatedAt 必须是合法 ISO 时间");

const syncItemSchema = z.strictObject({
  externalRef: bridgeExternalRefSchema,
  title: z.string().trim().min(1, "请填写事项标题"),
  description: z.string().max(TASK_DESCRIPTION_MAX, "描述过长").optional(),
  status: z.string().trim().min(1),
  updatedAt: isoDateTime,
  projectId: z.string().trim().min(1).optional(),
  taskId: z.string().trim().min(1).optional(),
});

export const bridgeItemSyncSchema = z.strictObject({ items: z.array(syncItemSchema).min(1, "items 至少 1 条").max(100, "items 最多 100 条") });
export type BridgeSyncItemInput = z.output<typeof syncItemSchema>;

type OaStatus = "TODO" | "IN_PROGRESS" | "REVIEW" | "DONE";

const ORCA_TO_OA_STATUS: Record<OrcaItemStatus, OaStatus> = {
  Planned: "TODO",
  "In progress": "IN_PROGRESS",
  Waiting: "IN_PROGRESS",
  "Needs you": "REVIEW",
  Done: "DONE",
};
const OA_TO_ORCA_STATUS: Record<OaStatus, OrcaItemStatus> = {
  TODO: "Planned",
  IN_PROGRESS: "In progress",
  REVIEW: "Needs you",
  DONE: "Done",
};

type MappedStatus = { oa: OaStatus; label: OrcaItemStatus };
const statusKey = (value: string) => value.trim().toLowerCase().replace(/[\s_-]+/g, "_");

function mapOrcaStatus(raw: string): MappedStatus | null {
  const key = statusKey(raw);
  const label = (Object.keys(ORCA_TO_OA_STATUS) as OrcaItemStatus[]).find((candidate) => statusKey(candidate) === key);
  return label ? { oa: ORCA_TO_OA_STATUS[label], label } : null;
}

type SyncTaskRow = {
  id: string;
  no: number;
  title: string;
  status: string;
  updatedAt: Date;
  projectId: string | null;
  project?: { code: string } | null;
};

function syncTaskDTO(task: SyncTaskRow, origin: OrcaTaskOrigin | null) {
  const seenLabel = origin?.seen?.status;
  const orcaStatus = seenLabel && ORCA_TO_OA_STATUS[seenLabel] === task.status ? seenLabel : OA_TO_ORCA_STATUS[task.status as OaStatus];
  return {
    id: task.id,
    code: taskCode(task),
    title: task.title,
    status: task.status,
    orcaStatus,
    updatedAt: task.updatedAt.toISOString(),
    projectId: task.projectId,
    href: getTaskHref(task),
    source: ORCA_SOURCE,
  };
}

type SyncActor = OrcaActor & { name: string };

type SyncOutcome = {
  externalRef: string;
  result: "created" | "linked" | "updated" | "unchanged" | "oa_newer" | "skipped" | "failed";
  reason?: string;
  code?: string;
  error?: string;
  task?: ReturnType<typeof syncTaskDTO>;
};

const iso = (d: Date) => d.toISOString();
const ms = (v: string | undefined) => (v ? Date.parse(v) : Number.NaN);

type CleanedItem = {
  title: string;
  description: string | null;
  descriptionProvided: boolean;
  seen: NonNullable<OrcaTaskOrigin["seen"]>;
  mapped: MappedStatus;
  itemAt: Date;
};

async function cleanSyncItem(tx: OrcaWriteTx, user: OrcaActor, item: BridgeSyncItemInput, mapped: MappedStatus): Promise<CleanedItem> {
  const clean = await bridgeTextCleaner(tx, user);
  const title = clean(item.title, TASK_TITLE_MAX).trim();
  if (!title) throw new OrcaPluginError(400, "invalid_payload", "请填写事项标题");
  const rawDescriptionProvided = item.description !== undefined && item.description.trim() !== "";
  const cleanedDescription = rawDescriptionProvided ? clean(item.description!, TASK_DESCRIPTION_MAX) : null;
  // 脱敏后为空视同未提供：不能只因为正文是一段密钥/路径就清空 OA 描述
  const descriptionProvided = cleanedDescription !== null && cleanedDescription.trim() !== "";
  const description = descriptionProvided ? cleanedDescription : null;
  return {
    title,
    description,
    descriptionProvided,
    mapped,
    itemAt: new Date(Math.min(Date.parse(item.updatedAt), Date.now())),
    seen: { title: hashOrcaSeenText(title), description: descriptionProvided ? hashOrcaSeenText(description!) : null, status: mapped.label },
  };
}

async function finalTask(tx: OrcaWriteTx, taskId: string) {
  return tx.task.findUniqueOrThrow({ where: { id: taskId }, include: { project: { select: { code: true } } } });
}

async function createFromItem(tx: OrcaWriteTx, user: SyncActor, item: BridgeSyncItemInput, cleaned: CleanedItem, projectId: string): Promise<SyncOutcome> {
  let task;
  try {
    task = await createTask(
      tx,
      user,
      projectId,
      {
        title: cleaned.title,
        description: cleaned.descriptionProvided ? cleaned.description : undefined,
        status: cleaned.mapped.oa,
        ext: { [ORCA_TASK_EXT_KEY]: { linkedById: user.id, externalRef: item.externalRef } },
      },
      { via: "Orca" },
    );
  } catch (err) {
    asBridgePayloadError(err);
  }
  const origin: OrcaTaskOrigin = {
    ...createOrcaTaskOrigin(user.id, task.updatedAt, item.externalRef),
    itemUpdatedAt: iso(cleaned.itemAt),
    itemUpdatedAtRaw: item.updatedAt,
    seen: cleaned.seen,
  };
  await saveBridgeTaskOrigin(tx, task.id, task.ext, origin, task.updatedAt);
  await queueTaskChanged(tx, [task.id]);
  return { externalRef: item.externalRef, result: "created", task: syncTaskDTO(await finalTask(tx, task.id), origin) };
}

function mergeSeen(previous: OrcaTaskOrigin["seen"], incoming: NonNullable<OrcaTaskOrigin["seen"]>, descriptionProvided: boolean) {
  return { ...incoming, description: descriptionProvided ? incoming.description : (previous?.description ?? null) };
}

type EditableTask = NonNullable<Awaited<ReturnType<typeof requireEditableTask>>>;

async function mergeExistingLink(
  tx: OrcaWriteTx,
  user: SyncActor,
  item: BridgeSyncItemInput,
  cleaned: CleanedItem,
  task: EditableTask,
  origin: OrcaTaskOrigin | null,
  opts: { linking?: boolean } = {},
): Promise<SyncOutcome> {
  const linking = opts.linking === true;
  const itemAtMs = cleaned.itemAt.getTime();
  const rawAtMs = Date.parse(item.updatedAt);
  // 未来时间按接收时刻参与版本先后；原始时间完全相同才是重放，否则同一未来版本每次重放都会变成更新的“现在”
  const previousRawMs = ms(origin?.itemUpdatedAtRaw ?? origin?.itemUpdatedAt);
  const fresh = linking || !origin?.itemUpdatedAt || (rawAtMs !== previousRawMs && itemAtMs > ms(origin.itemUpdatedAt));
  let current = task;
  let applied = false;
  let nextOrigin: OrcaTaskOrigin = origin ?? { linkedById: user.id, externalRef: item.externalRef };

  if (fresh) {
    const seen = origin?.seen;
    const titleChanged = !linking && (!seen || seen.title !== cleaned.seen.title);
    const descriptionChanged = !linking && cleaned.descriptionProvided && (!seen || seen.description !== cleaned.seen.description);
    const statusChanged = linking || !seen || ORCA_TO_OA_STATUS[seen.status] !== cleaned.mapped.oa;
    const patch: { title?: string; description?: string; status?: OaStatus } = {};
    if (titleChanged && task.title !== cleaned.title) patch.title = cleaned.title;
    if (descriptionChanged && cleaned.description !== null && (task.description ?? null) !== cleaned.description) patch.description = cleaned.description;
    if (statusChanged && task.status !== cleaned.mapped.oa) patch.status = cleaned.mapped.oa;
    const hasCandidates = Object.keys(patch).length > 0;
    const touched = linking || !origin?.syncedAt || task.updatedAt.getTime() > ms(origin.syncedAt);
    if (hasCandidates && (!touched || itemAtMs > task.updatedAt.getTime())) {
      try {
        current = { ...task, ...(await updateTask(tx, user, task.id, patch, { via: "Orca" })).after, project: task.project };
        applied = true;
      } catch (err) {
        asBridgePayloadError(err);
      }
    } else if (hasCandidates) {
      await audit(tx, { entityType: "task", entityId: task.id, action: "sync_conflict", detail: "Orca 事项的改动早于 OA，已保留 OA 的内容（来源：Orca）", userId: user.id });
    }
    if (linking) {
      await audit(tx, { entityType: "task", entityId: task.id, action: "updated", detail: "关联了 Orca 事项（来源：Orca）", userId: user.id });
    }

    const updatedAt = current.updatedAt;
    const sidesEqual =
      current.title === cleaned.title &&
      current.status === cleaned.mapped.oa &&
      (!cleaned.descriptionProvided || (current.description ?? null) === cleaned.description);
    nextOrigin = {
      ...(origin ?? {}),
      linkedById: linking ? user.id : (origin?.linkedById ?? user.id),
      externalRef: item.externalRef,
      itemUpdatedAt: iso(cleaned.itemAt),
      itemUpdatedAtRaw: item.updatedAt,
      seen: mergeSeen(origin?.seen, cleaned.seen, cleaned.descriptionProvided),
      ...(applied || sidesEqual ? { syncedAt: iso(updatedAt) } : origin?.syncedAt ? { syncedAt: origin.syncedAt } : {}),
    };
    await saveBridgeTaskOrigin(tx, task.id, current.ext, nextOrigin, updatedAt);
    if (applied) await queueTaskChanged(tx, [task.id]);
  }

  const result = linking ? "linked" : applied ? "updated" : current.status !== cleaned.mapped.oa || current.title !== cleaned.title ? "oa_newer" : "unchanged";
  return { externalRef: item.externalRef, result, task: syncTaskDTO(await finalTask(tx, task.id), nextOrigin) };
}

async function processSyncItem(tx: OrcaWriteTx, user: SyncActor, item: BridgeSyncItemInput): Promise<SyncOutcome> {
  const mapped = mapOrcaStatus(item.status);
  if (!mapped) return { externalRef: item.externalRef, result: "skipped", reason: "unsupported_status" };
  const cleaned = await cleanSyncItem(tx, user, item, mapped);
  let hit = await findBridgeTaskByExternalRef(tx, user, item.externalRef, null);

  if (item.taskId) {
    const target = await requireEditableTask(tx, user, item.taskId);
    const targetOrigin = readOrcaTaskOrigin(target.ext);
    if (hit && hit.task.id !== target.id) throw new OrcaPluginError(409, "link_conflict", "该 Orca 事项已关联其他任务");
    if (!hit && target.projectId) {
      const projectHit = await findBridgeTaskByExternalRef(tx, user, item.externalRef, target.projectId);
      if (projectHit && projectHit.task.id !== target.id) throw new OrcaPluginError(409, "link_conflict", "该 Orca 事项已关联其他任务");
    }
    if (targetOrigin?.externalRef && targetOrigin.externalRef !== item.externalRef) throw new OrcaPluginError(409, "link_conflict", "该任务已关联其他 Orca 事项");
    if (targetOrigin?.externalRef === item.externalRef) return mergeExistingLink(tx, user, item, cleaned, target, targetOrigin);
    return mergeExistingLink(tx, user, item, cleaned, target, targetOrigin, { linking: true });
  }

  if (!hit && item.projectId) {
    // 先按可见项目查已有链接；只有确实要新建时才要求项目可写
    const project = await findBridgeVisibleProject(tx, user, item.projectId);
    if (project) hit = await findBridgeTaskByExternalRef(tx, user, item.externalRef, project.id);
  }
  if (!hit) {
    if (!item.projectId) return { externalRef: item.externalRef, result: "skipped", reason: "unbound" };
    const writableProject = await requireWritableProject(tx, user, item.projectId);
    return createFromItem(tx, user, item, cleaned, writableProject.id);
  }

  const task = await requireEditableTask(tx, user, hit.task.id);
  return mergeExistingLink(tx, user, item, cleaned, task, hit.origin);
}

/** 批量同步入口：每条独立落库；节点 / 接入人 / 插件在批次中途失效则终止整个请求 */
export async function syncBridgeItems(client: DbClient, node: { id: string; createdById: string | null }, items: BridgeSyncItemInput[], actor?: BridgeActorContext): Promise<SyncOutcome[]> {
  const precheckedActor = actor ?? (await loadBridgeActor(client, node));
  const results: SyncOutcome[] = [];
  for (const item of items) {
    try {
      const { result } = await runBridgeTaskWrite(client, node, (tx, user) => processSyncItem(tx, user, item), { actor: precheckedActor });
      results.push(result);
    } catch (err) {
      if (isBridgeActorError(err)) throw err;
      if (err instanceof Error && typeof (err as { status?: unknown }).status === "number" && typeof (err as { code?: unknown }).code === "string") {
        results.push({ externalRef: item.externalRef, result: "failed", code: (err as unknown as { code: string }).code, error: err.message });
      } else {
        console.error(`[orca] 事项同步未处理错误：${err?.constructor?.name ?? "Error"}`);
        results.push({ externalRef: item.externalRef, result: "failed", code: "internal_error", error: "同步失败" });
      }
    }
  }
  return results;
}
