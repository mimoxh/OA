import "server-only";
import type { ImageUpdateState } from "@/generated/prisma/client";
import { USER_ACCESS_SELECT, userAccessOf } from "@/lib/auth/access";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit, notify } from "@/lib/services/notify";
import { runningImage, updateCheckIntervalMs, updaterConfig, updateSources } from "./config";
import { readRemoteImage, RegistryError, type RemoteImage } from "./registry";
import { shortCommit, UPDATE_COMMAND, UPDATE_PAGE, UPDATE_TIMEOUT_MS, type UpdateSource, type UpdateState, type UpdateStatus } from "./shared";

const ID = "oa-suite";
const g = globalThis as unknown as { oaUpdateCheck?: Promise<UpdateStatus> | null; oaUpdateSchedule?: boolean };

export class UpdateError extends Error {
  constructor(
    readonly status: 409 | 502 | 503,
    message: string,
  ) {
    super(message);
  }
}

type Running = ReturnType<typeof runningImage>;

const sameCommit = (a: string, b: string) => Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a));

/** 比较提交号而不是 digest：重新打 tag、attestation 变化都会换 digest，代码却没有变 */
function compare(row: ImageUpdateState | null, running: Running): "latest" | "available" | "unknown" {
  if (!row?.latestDigest) return "unknown";
  if (row.latestRevision && running.commit) {
    if (sameCommit(row.latestRevision, running.commit)) return "latest";
    // 双源推送时可能有一个源漏推，留着旧镜像；比当前镜像更早构建的不算新版本
    const older = row.latestCreated && running.builtAt && Date.parse(row.latestCreated) < Date.parse(running.builtAt);
    return older ? "latest" : "available";
  }
  return row.baselineRunning === running.id && row.baselineDigest !== row.latestDigest ? "available" : "unknown";
}

const isUpdating = (row: ImageUpdateState | null, running: Running) =>
  !!row?.updatingSince && row.updatingFrom === running.id && Date.now() - row.updatingSince.getTime() < UPDATE_TIMEOUT_MS;

function toStatus(row: ImageUpdateState | null): UpdateStatus {
  const running = runningImage();
  const { sources, skipped } = updateSources();
  const compared = compare(row, running);
  let state: UpdateState = compared;
  if (isUpdating(row, running)) state = "updating";
  else if (!sources.length) state = "unconfigured";
  else if (compared !== "available" && row?.checkError) state = "error";
  return {
    state,
    updateAvailable: compared === "available" && sources.length > 0,
    updaterConfigured: updaterConfig() !== null,
    current: { version: running.version, commit: running.commit, builtAt: running.builtAt },
    latest: row?.latestDigest ? { version: row.latestVersion, commit: row.latestRevision, builtAt: row.latestCreated } : null,
    source: (row?.source as UpdateSource | null) ?? null,
    sourceNote: sources.length ? (row?.checkNote ?? null) : skipped.join("；") || null,
    checkedAt: row?.checkedAt?.toISOString() ?? null,
    error: row?.checkError ?? null,
  };
}

/** 只读库，不访问仓库 */
export async function getUpdateStatus(): Promise<UpdateStatus> {
  return toStatus(await db.imageUpdateState.findUnique({ where: { id: ID } }));
}

/** 侧栏与设置导航的提示点；没有权限的人不查库 */
export async function hasUpdateFor(permissions: readonly string[]): Promise<boolean> {
  return hasPermission(permissions, "settings:apps") && (await getUpdateStatus()).updateAvailable;
}

/** 向仓库检查一次；同时到达的请求共用同一次检查 */
export function checkForUpdate(): Promise<UpdateStatus> {
  return (g.oaUpdateCheck ??= runCheck().finally(() => {
    g.oaUpdateCheck = null;
  }));
}

async function runCheck(): Promise<UpdateStatus> {
  const { sources, skipped } = updateSources();
  if (!sources.length) return getUpdateStatus();
  const failures = [...skipped];
  let found: { source: UpdateSource; image: RemoteImage } | null = null;
  for (const { source, ref, credentials } of sources) {
    try {
      found = { source, image: await readRemoteImage(ref, credentials) };
      break;
    } catch (e) {
      failures.push(`${source}：${e instanceof RegistryError ? e.message : "检查失败"}`);
    }
  }
  const reasons = failures.join("；") || null;
  const checkedAt = new Date();
  if (!found) {
    console.warn(`[update] 检查更新失败：${reasons}`);
    const data = { checkedAt, checkError: reasons };
    return toStatus(await db.imageUpdateState.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data }));
  }

  const { source, image } = found;
  const running = runningImage();
  const prior = await db.imageUpdateState.findUnique({ where: { id: ID } });
  const data = {
    source,
    latestRevision: image.revision,
    latestVersion: image.version,
    latestCreated: image.created,
    latestDigest: image.digest,
    checkedAt,
    checkError: null,
    checkNote: reasons,
    ...(prior?.baselineRunning === running.id ? {} : { baselineDigest: image.digest, baselineRunning: running.id }),
  };
  const row = await db.imageUpdateState.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data });
  const status = toStatus(row);
  if (status.updateAvailable) {
    // 通知失败不影响检查结果；事务回滚后去重标记也没写入，下次检查会再试
    await notifyAdmins(status, image.revision ?? image.digest).catch(() => console.error("[update] 新版本通知发送失败"));
  }
  return status;
}

async function notifyAdmins(status: UpdateStatus, target: string) {
  const { flush } = await withRealtimeBuffer(() =>
    db.$transaction(async (tx) => {
      const claimed = await tx.imageUpdateState.updateMany({
        where: { id: ID, OR: [{ notifiedTarget: null }, { notifiedTarget: { not: target } }] },
        data: { notifiedTarget: target },
      });
      if (!claimed.count) return;
      const users = await tx.user.findMany({ where: { active: true, isBot: false }, select: { id: true, ...USER_ACCESS_SELECT } });
      const describe = (v: { version: string | null; commit: string | null } | null) => [v?.version, shortCommit(v?.commit ?? null)].filter(Boolean).join(" · ") || "未知";
      await notify(tx, {
        userIds: users.filter((u) => hasPermission(userAccessOf(u).permissions, "settings:apps")).map((u) => u.id),
        type: "system",
        title: `OA 有新版本：${describe(status.latest)}`,
        body: `当前运行 ${describe(status.current)}。在「设置 → 版本与更新」查看并更新。`,
        link: UPDATE_PAGE,
      });
    }),
  );
  await flush();
}

/** 请求送达之后才会出现的中断：本容器被停时连接就是这样断的，更新可能已经开始 */
const INTERRUPTED = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/**
 * 触发更新器重建本容器。用异步模式：同步模式的更新跟着请求走，本容器一停连接就断，可能停在「旧容器已停、新容器未建」。
 * 更新中再次调用直接返回当前状态，不会重复触发。
 */
export async function applyUpdate(userId: string): Promise<UpdateStatus> {
  const updater = updaterConfig();
  if (!updater) throw new UpdateError(503, `未接入自动更新器。请在飞牛 Docker 面板点 ↑ 更新，或在部署目录执行 ${UPDATE_COMMAND}`);
  const status = await getUpdateStatus();
  if (status.state === "updating") return status;
  if (!status.updateAvailable) throw new UpdateError(409, "没有可用的新版本，请先检查更新");

  const running = runningImage();
  const claimed = await db.imageUpdateState.updateMany({
    where: {
      id: ID,
      OR: [{ updatingSince: null }, { updatingSince: { lt: new Date(Date.now() - UPDATE_TIMEOUT_MS) } }, { updatingFrom: null }, { updatingFrom: { not: running.id } }],
    },
    data: { updatingSince: new Date(), updatingFrom: running.id },
  });
  if (!claimed.count) return getUpdateStatus();
  await audit(db, {
    entityType: "image_update",
    entityId: ID,
    action: "apply_update",
    detail: `${shortCommit(status.current.commit) ?? "未知"} → ${shortCommit(status.latest?.commit ?? null) ?? "latest"}`,
    userId,
  });

  const failure = await trigger(updater);
  if (failure) {
    await db.imageUpdateState.updateMany({ where: { id: ID }, data: { updatingSince: null, updatingFrom: null } });
    throw new UpdateError(502, `${failure}。也可以在部署目录执行 ${UPDATE_COMMAND}`);
  }
  return getUpdateStatus();
}

/** 返回 null 表示更新已开始（或可能已开始），否则是失败原因 */
async function trigger({ endpoint, token }: { endpoint: string; token: string }): Promise<string | null> {
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel();
    // 429：更新器正在执行上一次更新
    if (res.ok || res.status === 429) return null;
    if (res.status === 401 || res.status === 403) return "更新器拒绝了请求，请检查两边的 OA_UPDATER_TOKEN 是否一致";
    return `更新器返回 HTTP ${res.status}`;
  } catch (e) {
    const { name, cause } = e as { name?: string; cause?: { code?: string } };
    if (name === "TimeoutError" || INTERRUPTED.has(cause?.code ?? "")) return null;
    return "连不上更新器，请检查 oa-updater 容器是否在运行";
  }
}

/** 启动后至少等 1 分钟；重启不会让检查提前 */
export function nextCheckDelay(checkedAt: Date | null, interval: number, now = Date.now()): number {
  return Math.max(60_000, checkedAt ? checkedAt.getTime() + interval - now : 0);
}

/** 由 src/instrumentation.ts 在服务启动时调用一次 */
export async function startUpdateSchedule(): Promise<void> {
  const interval = updateCheckIntervalMs();
  if (!interval || g.oaUpdateSchedule) return;
  g.oaUpdateSchedule = true;
  const run = () => {
    void checkForUpdate()
      .catch(() => console.error("[update] 定时检查失败"))
      .finally(() => setTimeout(run, interval).unref());
  };
  const row = await db.imageUpdateState.findUnique({ where: { id: ID }, select: { checkedAt: true } });
  setTimeout(run, nextCheckDelay(row?.checkedAt ?? null, interval)).unref();
}
