import "server-only";

/** Orca 事项与 OA 任务的同步溯源：存放在 Task.ext 的保留键下，不进 Base 自定义列。 */
import { createHash } from "node:crypto";

export const ORCA_TASK_EXT_KEY = "orca";
export const ORCA_SOURCE = "Orca";

export const ORCA_ITEM_STATUSES = ["Planned", "In progress", "Waiting", "Needs you", "Done"] as const;
export type OrcaItemStatus = (typeof ORCA_ITEM_STATUSES)[number];

export type OrcaTaskOrigin = {
  linkedById: string;
  externalRef?: string;
  /** 最近一次从 Orca 收到的事项版本时间（ISO；未来时间按首次接收时刻钳制） */
  itemUpdatedAt?: string;
  /** Orca 原始版本时间：只用于识别重放，未来时间不靠它压过之后的现实时间 */
  itemUpdatedAtRaw?: string;
  /** 两侧最后一次确认一致 / Orca 改动落库时的 task.updatedAt（ISO） */
  syncedAt?: string;
  /** 标题与描述只存短散列：同步簿记不复制正文秘密 */
  seen?: { title: string; description: string | null; status: OrcaItemStatus };
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const optString = (v: unknown) => (typeof v === "string" && v ? v : undefined);


/** 新 Bridge 任务的同步基点：创建时刻即视为两侧一致，之后的首次同步不会因「从未同步过」被误判成 OA 已触碰。 */
export function createOrcaTaskOrigin(linkedById: string, taskUpdatedAt: Date, externalRef?: string): OrcaTaskOrigin {
  return {
    linkedById,
    ...(externalRef ? { externalRef } : {}),
    syncedAt: taskUpdatedAt.toISOString(),
  };
}

export function hashOrcaSeenText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export function readOrcaTaskOrigin(ext: string): OrcaTaskOrigin | null {
  let root: unknown;
  try {
    root = JSON.parse(ext || "{}");
  } catch {
    return null;
  }
  if (!isRecord(root) || !isRecord(root[ORCA_TASK_EXT_KEY])) return null;
  const raw = root[ORCA_TASK_EXT_KEY];
  const linkedById = optString(raw.linkedById);
  if (!linkedById) return null;
  const out: OrcaTaskOrigin = { linkedById };
  const externalRef = optString(raw.externalRef);
  if (externalRef) out.externalRef = externalRef;
  const itemUpdatedAt = optString(raw.itemUpdatedAt);
  if (itemUpdatedAt && !Number.isNaN(Date.parse(itemUpdatedAt))) out.itemUpdatedAt = itemUpdatedAt;
  const itemUpdatedAtRaw = optString(raw.itemUpdatedAtRaw);
  if (itemUpdatedAtRaw && !Number.isNaN(Date.parse(itemUpdatedAtRaw))) out.itemUpdatedAtRaw = itemUpdatedAtRaw;
  const syncedAt = optString(raw.syncedAt);
  if (syncedAt && !Number.isNaN(Date.parse(syncedAt))) out.syncedAt = syncedAt;
  if (isRecord(raw.seen)) {
    const title = optString(raw.seen.title);
    const status = optString(raw.seen.status) as OrcaItemStatus | undefined;
    if (title && status && (ORCA_ITEM_STATUSES as readonly string[]).includes(status)) {
      out.seen = { title, description: typeof raw.seen.description === "string" ? raw.seen.description : null, status };
    }
  }
  return out;
}

export function writeOrcaTaskOrigin(ext: string, origin: OrcaTaskOrigin): string {
  let root: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(ext || "{}");
    if (isRecord(parsed)) root = parsed;
  } catch {
    root = {};
  }
  return JSON.stringify({ ...root, [ORCA_TASK_EXT_KEY]: origin });
}
