/**
 * 多维表格核心引擎（@/lib/base/core 的 fields / query）与 BaseWorkspace 之间的桥：
 * 客户端模式（云文档）的筛选、排序、分组、聚合与单元格取值都交给 core，core 原生理解
 * 多选成员（person.multiple）、@me 动态筛选（viewerUserId）、自动编号、查找引用（row.lookups）与创建人。
 * 这里只补上 core 不负责的展示细节（交付物、消息来源），业务组件里不出现 as 强转。
 */
import {
  activeProperties,
  cellText,
  cellValue,
  effectiveFieldType as coreEffectiveFieldType,
  lookupTexts,
} from "@/lib/base/core/fields";
import {
  aggregateColumn,
  aggregatesFor,
  evaluateView,
  groupMoveValue,
  groupRows,
  isGroupableProperty,
  viewColumns,
  type RowGroup,
} from "@/lib/base/core/query";
import type {
  AggregateFunction,
  PersonOption,
  PropertyDefinition,
  PropertyType,
  PropertyValue,
} from "@/lib/docs/database/types";
import type { FieldDefinition, RowDTO, ViewDefinition } from "@/lib/base/core/types";

/** 字段在筛选面板、统计、日历 / 公式展示上的等效基础类型：core 之外的新类型按文本 / 人员处理 */
export function effectiveFieldType(field: FieldDefinition): PropertyType {
  const eff = coreEffectiveFieldType(field);
  switch (eff) {
    case "lookup":
    case "autonumber":
    case "deliverable":
    case "im_source":
      return "text";
    case "created_by":
      return "person";
    default:
      return eff;
  }
}

export function activeFields(fields: readonly FieldDefinition[]): FieldDefinition[] {
  return activeProperties(fields);
}

export function fieldColumns(fields: readonly FieldDefinition[], view: ViewDefinition): FieldDefinition[] {
  return viewColumns(fields, view);
}

/** 单元格的类型化值（core 的 cellValue）：交付物与消息来源不在属性里，自动编号缺属性值时回落到行的 code */
export function fieldCellValue(row: RowDTO, field: FieldDefinition): PropertyValue | undefined {
  switch (field.type) {
    case "deliverable":
    case "im_source":
      return undefined;
    case "autonumber":
      return cellValue(row, field) ?? (row.code || undefined);
    default:
      return cellValue(row, field);
  }
}

/** 查找引用单元格的展示文本：每个引用值一项（布尔 → 是 / 否，日期按日期格式） */
export function fieldLookupTexts(row: RowDTO, field: FieldDefinition): string[] {
  return lookupTexts(row.lookups?.[field.id]);
}

export function fieldCellText(
  row: RowDTO,
  field: FieldDefinition,
  membersById?: ReadonlyMap<string, PersonOption>,
): string {
  switch (field.type) {
    case "deliverable":
      return row.deliverables?.[field.id]?.fileName ?? "";
    case "im_source":
      return "";
    case "autonumber": {
      const v = fieldCellValue(row, field);
      return v === undefined ? "" : String(v);
    }
    default:
      return cellText(row, field, membersById);
  }
}

export function evaluateRows(
  rows: readonly RowDTO[],
  fields: readonly FieldDefinition[],
  view: ViewDefinition,
  opts: {
    search?: string;
    membersById?: ReadonlyMap<string, PersonOption>;
    userId?: string | null;
    timeZone?: string;
    today?: string;
  } = {},
): RowDTO[] {
  const { userId, ...rest } = opts;
  // 成员筛选里的 @me 由 core 按当前查看者动态解析；查看者未知时 @me 不匹配任何人（「不等于 / 不包含」视为满足）
  return evaluateView(rows, fields, view, { ...rest, viewerUserId: userId ?? undefined }) as RowDTO[];
}

export function groupRowsBy(
  rows: readonly RowDTO[],
  field: FieldDefinition,
  members: readonly PersonOption[] = [],
): (Omit<RowGroup, "rows"> & { rows: RowDTO[] })[] {
  return groupRows(rows, field, members) as (Omit<RowGroup, "rows"> & { rows: RowDTO[] })[];
}

export function groupMoveValueFor(
  field: FieldDefinition,
  current: PropertyValue | undefined,
  fromKey: string | null,
  toKey: string | null,
): PropertyValue | null {
  return groupMoveValue(field, current, fromKey, toKey);
}

export function aggregateFieldColumn(
  rows: readonly RowDTO[],
  field: FieldDefinition,
  fn: AggregateFunction,
): number | string | null {
  // 交付物不在行属性里：已填写 / 未填写按行上的最新版本摘要计数
  if (field.type === "deliverable" && (fn === "count_values" || fn === "count_empty")) {
    const filled = rows.filter((r) => r.deliverables?.[field.id]).length;
    return fn === "count_values" ? filled : rows.length - filled;
  }
  return aggregateColumn(rows, field, fn);
}

export function aggregatesForField(field: FieldDefinition): readonly AggregateFunction[] {
  return aggregatesFor(effectiveFieldType(field));
}

export function isGroupableField(field: FieldDefinition): boolean {
  return isGroupableProperty(field);
}

export function isCalendarField(field: FieldDefinition): boolean {
  if (field.deletedAt) return false;
  const eff = effectiveFieldType(field);
  return eff === "date" || eff === "created_time" || eff === "updated_time";
}

/** 给仍在使用 PropertyDefinition 签名的云文档菜单帮助函数做一次性类型收窄（仅桥内使用） */
export function toEngineField(field: FieldDefinition): PropertyDefinition {
  return field as unknown as PropertyDefinition;
}

/** 公式等仍按 PropertyDefinition 吃饭的纯函数需要的列表收窄 */
export function toEngineFields(fields: readonly FieldDefinition[]): PropertyDefinition[] {
  return fields as unknown as PropertyDefinition[];
}
