/**
 * 关联字段选择器的纯逻辑：点选 / 清空后的增删、关联胶囊的默认跳转地址。
 * 云文档关联的目标行随表结构下发（relatedTables）；Base 表的关联目标按需走 client.searchRelationTargets。
 */
import type { FieldDefinition } from "@/lib/base/core/types";

export type RelationChange = { add: string[]; remove: string[] };

/**
 * 在选择器里点选一个目标：
 * - 多值关联：未关联则加上，已关联则取消；
 * - 单值关联（limit = one）：换掉原有的唯一关联；再次点选当前值不做任何事（清空走 relationClear，避免误触把任务移出项目）。
 */
export function relationToggle(field: Pick<FieldDefinition, "relation">, linkedIds: readonly string[], targetId: string): RelationChange {
  const active = linkedIds.includes(targetId);
  if (field.relation?.limit === "one") return active ? { add: [], remove: [] } : { add: [targetId], remove: linkedIds.filter((id) => id !== targetId) };
  return active ? { add: [], remove: [targetId] } : { add: [targetId], remove: [] };
}

/** 清空关联 */
export function relationClear(linkedIds: readonly string[]): RelationChange {
  return { add: [], remove: [...linkedIds] };
}

export function isNoopChange(change: RelationChange): boolean {
  return !change.add.length && !change.remove.length;
}

/** Base 内置实体表的行详情页（关联胶囊的跳转地址）；未知的表返回 null，胶囊不可点 */
const BASE_ROW_HREF: Record<string, (id: string) => string> = {
  "pms.project": (id) => `/pms/projects/${id}`,
  "pms.task": (id) => `/pms/tasks/${id}`,
};

/** 关联胶囊的默认跳转：云文档关联打开目标行文档，Base 关联按目标表打开对应业务页 */
export function defaultRelationHref(field: Pick<FieldDefinition, "relation">, targetId: string): string | null {
  const rel = field.relation;
  if (!rel) return null;
  if (rel.tableKind === "base") return BASE_ROW_HREF[rel.databaseId]?.(targetId) ?? null;
  return `/docs/${targetId}`;
}
