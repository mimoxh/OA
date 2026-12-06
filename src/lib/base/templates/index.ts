/**
 * 应用模板的查找：按应用 key 与表引用取完整模板（含系统字段与预置视图）。
 * 系统字段 id 以 sys_ 开头；人员类字段的筛选值 "@me" 代表当前用户。
 */
import type { BaseAppTemplate, BaseTableTemplate } from "@/lib/base/core/types";
import { parseBaseTableRef } from "@/lib/base/core/types";
import { PMS_TEMPLATE } from "./pms";

export const ME_TOKEN = "@me";
export const SYSTEM_FIELD_PREFIX = "sys_";

export function isSystemFieldId(id: string): boolean {
  return id.startsWith(SYSTEM_FIELD_PREFIX);
}

export const BASE_TEMPLATES: Record<string, BaseAppTemplate> = {
  pms: PMS_TEMPLATE,
};

export function getBaseTemplate(appKey: string): BaseAppTemplate | null {
  return BASE_TEMPLATES[appKey] ?? null;
}

export function getTableTemplate(tableRef: string): BaseTableTemplate | null {
  const parsed = parseBaseTableRef(tableRef);
  if (!parsed) return null;
  const app = getBaseTemplate(parsed.appKey);
  return app?.tables.find((t) => t.key === parsed.tableKey) ?? null;
}
