import type { ComponentType } from "react";
import type { FieldDefinition, FieldType, RowDTO } from "@/lib/base/core/types";
import { DeliverableCell, type DeliverableCellValue } from "./deliverable-cell";
import { DocLinkCell, type DocLinkCellValue } from "./doc-link-cell";
import type { BaseCellProps } from "./types";

/** 由扩展单元格组件渲染的字段类型 → 该类型的单元格值 */
export interface BaseCellValueMap {
  url: DocLinkCellValue;
  deliverable: DeliverableCellValue;
}

export type BaseCellType = keyof BaseCellValueMap;

export type BaseCellRegistry = { [K in BaseCellType]: ComponentType<BaseCellProps<BaseCellValueMap[K]>> };

export const BASE_CELLS: BaseCellRegistry = {
  url: DocLinkCell,
  deliverable: DeliverableCell,
};

export function hasBaseCell(type: FieldType): type is BaseCellType {
  return Object.hasOwn(BASE_CELLS, type);
}

const VALUE_READERS: { [K in BaseCellType]: (field: FieldDefinition, row: RowDTO) => BaseCellValueMap[K] } = {
  url: (field, row) => {
    const v = row.properties[field.id];
    return typeof v === "string" && v ? v : null;
  },
  deliverable: (field, row) => row.deliverables?.[field.id] ?? null,
};

/** 从行数据中取出某个扩展单元格需要的值 */
export function baseCellValue<K extends BaseCellType>(type: K, field: FieldDefinition, row: RowDTO): BaseCellValueMap[K] {
  return VALUE_READERS[type](field, row);
}
