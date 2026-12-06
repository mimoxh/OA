// 兼容层：实现已抽到 src/components/base/field-dialog.tsx（FieldEditorDialog）。
// 保留旧的组件名与属性签名（databaseId / PropertyDefinition），内部按云文档能力适配。
"use client";

import type { PropertyDefinition, TargetDatabaseSummary } from "@/lib/docs/database/types";
import type { FieldDefinition, FieldType } from "@/lib/base/core/types";
import { createDocTableClient } from "@/components/base/lib/table-client";
import { FieldEditorDialog } from "@/components/base/field-dialog";

export function PropertyEditorDialog({
  open,
  onOpenChange,
  databaseId,
  properties,
  editingProperty,
  relatedDatabases,
  onSaveProperty,
  onCreateRelation,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  databaseId: string;
  properties: PropertyDefinition[];
  editingProperty: PropertyDefinition | null;
  relatedDatabases: Record<string, TargetDatabaseSummary>;
  onSaveProperty: (prop: PropertyDefinition, isNew: boolean) => Promise<void>;
  onCreateRelation: (targetDatabaseId: string, name: string, pairedName: string) => Promise<void>;
}) {
  return (
    <FieldEditorDialog
      open={open}
      onOpenChange={onOpenChange}
      tableId={databaseId}
      properties={properties as FieldDefinition[]}
      editingProperty={editingProperty as FieldDefinition | null}
      relatedDatabases={relatedDatabases}
      fieldTypes={DOC_FIELD_TYPES}
      multiPerson={false}
      listRelationTargets={() => createDocTableClient(databaseId).listRelationTargets!()}
      onSaveProperty={async (prop, isNew) => onSaveProperty(prop as unknown as PropertyDefinition, isNew)}
      onCreateRelation={onCreateRelation}
    />
  );
}

const DOC_FIELD_TYPES: readonly FieldType[] = [
  "text",
  "number",
  "select",
  "multi_select",
  "date",
  "checkbox",
  "url",
  "person",
  "created_time",
  "updated_time",
  "relation",
  "formula",
  "rollup",
];
