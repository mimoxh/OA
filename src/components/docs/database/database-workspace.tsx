"use client";

import { useMemo, useState } from "react";
import { Download, History, Upload } from "lucide-react";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import type { DatabasePayload, PropertyDefinition } from "@/lib/docs/database/types";
import type { FieldDefinition } from "@/lib/base/core/types";
import { BaseWorkspace, type WorkspaceApi } from "@/components/base/base-workspace";
import { createDocTableClient, docPayloadToWorkspace } from "@/components/base/lib/table-client";
import { AI_CHANGED_EVENT } from "@/components/ai-studio/studio-provider";
import { CsvImportDialog, downloadDatabaseCsv } from "./csv-dialogs";
import { SchemaHistoryDialog } from "./schema-history-dialog";

/**
 * 云文档多维表格 = BaseWorkspace + 云文档客户端。
 * 文档特有的部分（结构历史、CSV 导入导出、AI 变更自动刷新、行整页链接）通过插槽挂回。
 */
export function DatabaseWorkspace({
  databaseId,
  initialData,
  initialViewId,
  compact = false,
  onActiveViewChange,
}: {
  databaseId: string;
  initialData?: DatabasePayload;
  initialViewId?: string | null;
  compact?: boolean;
  onActiveViewChange?: (viewId: string) => void;
}) {
  const client = useMemo(
    () => createDocTableClient(databaseId, { initialData }),
    // initialData 只是种子数据，跟随 databaseId 重建即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [databaseId],
  );
  const initialPayload = useMemo(
    () => (initialData ? docPayloadToWorkspace(initialData) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [databaseId],
  );
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  return (
    <BaseWorkspace
      client={client}
      initialPayload={initialPayload}
      initialViewId={initialViewId}
      compact={compact}
      onActiveViewChange={onActiveViewChange}
      rowHref={(row) => `/docs/${row.id}`}
      subscribeReload={(reload) => {
        // AI 在侧栏 / 聊天中改动本表记录后（实时事件 ai.changed），免手动刷新重新拉取
        const onAiChanged = (e: Event) => {
          const d = (e as CustomEvent<{ entityId?: unknown }>).detail;
          if (d?.entityId === databaseId) reload();
        };
        window.addEventListener(AI_CHANGED_EVENT, onAiChanged);
        return () => window.removeEventListener(AI_CHANGED_EVENT, onAiChanged);
      }}
      toolbarExtra={(api) =>
        compact ? null : <DocToolbarExtras api={api} onOpenHistory={() => setHistoryOpen(true)} onOpenImport={() => setCsvImportOpen(true)} />
      }
      extraDialogs={(api) => (
        <DocExtraDialogs
          api={api}
          databaseId={databaseId}
          csvImportOpen={csvImportOpen}
          setCsvImportOpen={setCsvImportOpen}
          historyOpen={historyOpen}
          setHistoryOpen={setHistoryOpen}
        />
      )}
    />
  );
}

function DocToolbarExtras({
  api,
  onOpenHistory,
  onOpenImport,
}: {
  api: WorkspaceApi;
  onOpenHistory: () => void;
  onOpenImport: () => void;
}) {
  const properties = api.payload.table.fields as unknown as PropertyDefinition[];
  return (
    <>
      <button
        type="button"
        onClick={onOpenHistory}
        className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-canvas px-2 text-xs text-ink-2 hover:bg-hover hover:text-ink"
        title="结构变更历史"
      >
        <History className="size-3.5" />
        历史
      </button>

      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-canvas px-2 text-xs text-ink-2 hover:bg-hover hover:text-ink"
          >
            <Download className="size-3.5" />
            数据
          </button>
        </MenuTrigger>
        <MenuContent className="w-40">
          <MenuItem
            icon={<Download />}
            onSelect={() => downloadDatabaseCsv(api.payload.table.name, properties, api.visibleRows, api.payload.members)}
          >
            导出当前视图 CSV
          </MenuItem>
          <MenuItem
            icon={<Download />}
            onSelect={() => downloadDatabaseCsv(api.payload.table.name, properties, api.allRows, api.payload.members)}
          >
            导出全部记录 CSV
          </MenuItem>
          {api.payload.table.canWrite && (
            <>
              <MenuSeparator />
              <MenuItem icon={<Upload />} onSelect={onOpenImport}>
                从 CSV 导入…
              </MenuItem>
            </>
          )}
        </MenuContent>
      </Menu>
    </>
  );
}

function DocExtraDialogs({
  api,
  databaseId,
  csvImportOpen,
  setCsvImportOpen,
  historyOpen,
  setHistoryOpen,
}: {
  api: WorkspaceApi;
  databaseId: string;
  csvImportOpen: boolean;
  setCsvImportOpen: (v: boolean) => void;
  historyOpen: boolean;
  setHistoryOpen: (v: boolean) => void;
}) {
  const fields = api.payload.table.fields;
  return (
    <>
      {csvImportOpen && (
        <CsvImportDialog
          open={csvImportOpen}
          onOpenChange={setCsvImportOpen}
          databaseId={databaseId}
          properties={fields as unknown as PropertyDefinition[]}
          members={api.payload.members}
          onAddNewProperties={async (newProps) => {
            const nextFields = [...fields, ...(newProps as unknown as FieldDefinition[])];
            const nextViews = api.payload.views.map((v) => ({
              ...v,
              propertyOrder: [...v.propertyOrder, ...newProps.map((p) => p.id)],
            }));
            const saved = await api.saveFields(nextFields, nextViews);
            return (saved ?? nextFields) as unknown as PropertyDefinition[];
          }}
          onImported={api.reload}
        />
      )}

      {historyOpen && (
        <SchemaHistoryDialog
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          databaseId={databaseId}
          currentRevision={api.payload.table.revision}
          canWrite={api.payload.table.canWrite}
          onRestored={api.reload}
        />
      )}
    </>
  );
}
