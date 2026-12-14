import type { DbClient } from "@/lib/db";
import { queueEvent } from "@/lib/realtime/buffer";
import { visibleBotUserWhere, type AiViewer } from "@/lib/ai/visibility";
import { orcaVirtualUserWhere } from "@/lib/orca/ownership";
import { cleanContactRemark } from "./remark-text";
import { CONTACT_REMARK_MAX } from "./types";

export { CONTACT_REMARK_MAX };

export type RemarkMap = Record<string, string>;

/**
 * 规范化备注：去掉控制字符与零宽字符、把连续空白压成一个空格并去掉首尾空白。
 * 返回空串表示清除备注；超过上限时抛出可读错误。
 */
export function normalizeContactRemark(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw !== "string") throw new Error("备注格式不正确");
  const value = cleanContactRemark(raw);
  if (Array.from(value).length > CONTACT_REMARK_MAX) throw new Error(`备注不能超过 ${CONTACT_REMARK_MAX} 个字`);
  return value;
}

/** owner 设置过的全部备注：targetId → 备注 */
export async function getRemarkMap(client: DbClient, ownerId: string): Promise<RemarkMap> {
  const rows = await client.contactRemark.findMany({ where: { ownerId }, select: { targetId: true, remark: true } });
  return Object.fromEntries(rows.map((r) => [r.targetId, r.remark]));
}

export async function getRemark(client: DbClient, ownerId: string, targetId: string | null | undefined): Promise<string | null> {
  if (!targetId) return null;
  const row = await client.contactRemark.findUnique({ where: { ownerId_targetId: { ownerId, targetId } }, select: { remark: true } });
  return row?.remark ?? null;
}

/** owner 的备注里包含关键词的联系人 id（用于按备注搜索） */
export async function remarkTargetIdsMatching(client: DbClient, ownerId: string, q: string, take = 50): Promise<string[]> {
  const k = q.trim();
  if (!k) return [];
  const rows = await client.contactRemark.findMany({ where: { ownerId, remark: { contains: k } }, select: { targetId: true }, take });
  return rows.map((r) => r.targetId);
}

/**
 * 设置 / 清除对某个联系人的备注，只影响 owner 本人的显示。
 * 可备注对象与通讯录一致：在职同事，或 owner 可见的机器人（自己的 Webhook 机器人、对自己开放的 AI 助手）。
 * 清除不校验可见性：对方停用或不再可见后也能删掉旧备注。
 */
export async function setContactRemark(
  client: DbClient,
  viewer: AiViewer,
  targetId: string,
  raw: unknown,
): Promise<{ targetId: string; remark: string | null }> {
  if (!targetId) throw new Error("请选择联系人");
  if (targetId === viewer.id) throw new Error("不能给自己设置备注");
  const remark = normalizeContactRemark(raw);
  if (!remark) {
    await client.contactRemark.deleteMany({ where: { ownerId: viewer.id, targetId } });
    queueEvent([viewer.id], { type: "contact.remark", targetId, remark: null });
    return { targetId, remark: null };
  }
  const target = await client.user.findFirst({
    where: { id: targetId, OR: [{ active: true, isBot: false }, visibleBotUserWhere(viewer), orcaVirtualUserWhere(viewer.id)] },
    select: { id: true },
  });
  if (!target) throw new Error("联系人不存在或你无权查看");
  await client.contactRemark.upsert({
    where: { ownerId_targetId: { ownerId: viewer.id, targetId } },
    create: { ownerId: viewer.id, targetId, remark },
    update: { remark },
  });
  queueEvent([viewer.id], { type: "contact.remark", targetId, remark });
  return { targetId, remark };
}
