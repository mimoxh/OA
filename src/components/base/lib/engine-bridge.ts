/**
 * 云文档多维表格引擎（src/lib/docs/database/engine）与 Base 通用类型之间的桥：
 * 引擎只认识 PropertyDefinition / DatabaseView / DatabaseRow，所有类型收窄的转换都集中在这里，
 * 业务组件里不出现 as 强转。引擎升级（原生理解新字段类型）后只需改这一个文件。
 */
import {
  activeProperties,
  aggregateColumn,
  aggregatesFor,
  cellText,
  cellValue,
  evaluateView,
  groupMoveValue,
  groupRows,
  isGroupableProperty,
  viewColumns,
  type RowGroup,
} from "@/lib/docs/database/engine";
import {
  effectiveType as engineEffectiveType,
  type AggregateFunction,
  type DatabaseRow,
  type DatabaseView,
  type PersonOption,
  type PropertyDefinition,
  type PropertyType,
  type PropertyValue,
} from "@/lib/docs/database/types";
import { isMultiPersonField, personIds, resolveMeFilters } from "./field-rules";
import type { FieldDefinition, RowDTO, ViewDefinition } from "@/lib/base/core/types";

const asEngineField = (field: FieldDefinition): PropertyDefinition => field as unknown as PropertyDefinition;
const asEngineView = (view: ViewDefinition): DatabaseView => view as unknown as DatabaseView;
const asEngineRow = (row: RowDTO): DatabaseRow => row;

/** 字段在新类型上的引擎等效类型：引擎不认识的类型先按文本 / 人员处理 */
export function effectiveFieldType(field: FieldDefinition): PropertyType {
  switch (field.type) {
    case "lookup":
    case "autonumber":
    case "deliverable":
    case "im_source":
      return "text";
    case "created_by":
      return "person";
    default:
      return engineEffectiveType(asEngineField(field));
  }
}

export function activeFields(fields: readonly FieldDefinition[]): FieldDefinition[] {
  return activeProperties(fields as unknown as PropertyDefinition[]) as unknown as FieldDefinition[];
}

export function fieldColumns(fields: readonly FieldDefinition[], view: ViewDefinition): FieldDefinition[] {
  return viewColumns(fields as unknown as PropertyDefinition[], asEngineView(view)) as unknown as FieldDefinition[];
}

/** 单元格的类型化值；新字段类型在引擎之外解释 */
export function fieldCellValue(row: RowDTO, field: FieldDefinition): PropertyValue | undefined {
  switch (field.type) {
    case "person": {
      if (isMultiPersonField(field)) {
        const ids = personIds(row.properties[field.id]);
        return ids.length ? ids : undefined;
      }
      return cellValue(asEngineRow(row), asEngineField(field));
    }
    case "autonumber": {
      if (row.code) return row.code;
      const raw = row.properties[field.id];
      return typeof raw === "string" && raw ? raw : undefined;
    }
    case "created_by": {
      const raw = row.properties[field.id];
      return typeof raw === "string" && raw ? raw : undefined;
    }
    case "lookup": {
      const v = row.computed?.[field.id] ?? row.properties[field.id];
      if (v === undefined || v === null) return undefined;
      return v as PropertyValue;
    }
    case "deliverable":
    case "im_source":
      return undefined;
    default:
      return cellValue(asEngineRow(row), asEngineField(field));
  }
}

export function fieldCellText(
  row: RowDTO,
  field: FieldDefinition,
  membersById?: ReadonlyMap<string, PersonOption>,
): string {
  switch (field.type) {
    case "person": {
      if (isMultiPersonField(field)) {
        return personIds(row.properties[field.id])
          .map((id) => membersById?.get(id)?.name ?? id)
          .join(", ");
      }
      return cellText(asEngineRow(row), asEngineField(field), membersById);
    }
    case "autonumber":
    case "created_by": {
      const v = fieldCellValue(row, field);
      if (v === undefined) return "";
      if (field.type === "created_by") return membersById?.get(String(v))?.name ?? String(v);
      return String(v);
    }
    case "lookup": {
      const v = fieldCellValue(row, field);
      if (v === undefined) return "";
      return Array.isArray(v) ? v.map((x) => String(x)).join(", ") : String(v);
    }
    case "deliverable":
      return row.deliverables?.[field.id]?.fileName ?? "";
    case "im_source":
      return "";
    default:
      return cellText(asEngineRow(row), asEngineField(field), membersById);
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
  // @me 在本地求值前先替换成当前用户 id（未知时保留，客户端模式下等同于不匹配）
  const resolvedView: ViewDefinition = {
    ...view,
    filters: resolveMeFilters(view.filters, fields, opts.userId ?? null),
  };
  return evaluateView(
    rows as unknown as DatabaseRow[],
    fields as unknown as PropertyDefinition[],
    asEngineView(resolvedView),
    opts,
  ) as unknown as RowDTO[];
}

export function groupRowsBy(
  rows: readonly RowDTO[],
  field: FieldDefinition,
  members: readonly PersonOption[] = [],
): (Omit<RowGroup, "rows"> & { rows: RowDTO[] })[] {
  return groupRows(rows as unknown as DatabaseRow[], asEngineField(field), members) as unknown as (Omit<
    RowGroup,
    "rows"
  > & { rows: RowDTO[] })[];
}

export function groupMoveValueFor(
  field: FieldDefinition,
  current: PropertyValue | undefined,
  fromKey: string | null,
  toKey: string | null,
): PropertyValue | null {
  return groupMoveValue(asEngineField(field), current, fromKey, toKey);
}

export function aggregateFieldColumn(
  rows: readonly RowDTO[],
  field: FieldDefinition,
  fn: AggregateFunction,
): number | string | null {
  // 新类型先按等效文本 / 数字聚合：引擎只理解原始类型，人员多位等场景在引擎升级前以计数类聚合为主
  return aggregateColumn(rows as unknown as DatabaseRow[], asEngineField(field), fn);
}

export function aggregatesForField(field: FieldDefinition): readonly AggregateFunction[] {
  return aggregatesFor(effectiveFieldType(field));
}

export function isGroupableField(field: FieldDefinition): boolean {
  if (field.deletedAt) return false;
  if (field.type === "person") return true;
  return isGroupableProperty(asEngineField(field));
}

export function isCalendarField(field: FieldDefinition): boolean {
  if (field.deletedAt) return false;
  const eff = effectiveFieldType(field);
  return eff === "date" || eff === "created_time" || eff === "updated_time";
}

/** 给仍在使用引擎旧签名的菜单帮助函数做一次性类型收窄（仅桥内使用） */
export function toEngineField(field: FieldDefinition): PropertyDefinition {
  return asEngineField(field);
}

/** 公式等仍按 PropertyDefinition 吃饭的纯函数需要的列表收窄 */
export function toEngineFields(fields: readonly FieldDefinition[]): PropertyDefinition[] {
  return fields as unknown as PropertyDefinition[];
}
