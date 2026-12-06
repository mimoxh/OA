import type { FieldDefinition, RowDTO, TableRef } from "@/lib/base/core/types";

/** 扩展单元格组件的统一 Props：V 为该字段类型在一行上的值 */
export interface BaseCellProps<V> {
  table: TableRef;
  field: FieldDefinition;
  row: RowDTO;
  value: V;
  /** 当前用户能否修改这个单元格（已综合表权限、行权限与字段锁定） */
  editable: boolean;
  /** cell：表格单元格内的紧凑展示；detail：行详情里的完整展示 */
  variant?: "cell" | "detail";
  onChange?: (value: V) => void | Promise<void>;
}
