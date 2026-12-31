"use client";

import { useState } from "react";
import { Database, Pause, Play, PlugZap, Trash2 } from "lucide-react";
import { deleteWorkflowDatabaseAction, setWorkflowDatabaseEnabledAction, testWorkflowDatabaseAction } from "@/app/(app)/settings/workflow/actions";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { EmptyState, Properties, Property } from "@/components/ui/page";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { DATABASE_ACCESS_LABELS, DATABASE_KIND_LABELS, DATABASE_STATUS, DATABASE_TLS_LABELS, type DatabaseTestResult, type WorkflowDatabaseView } from "@/lib/workflow/connect/databases-shared";
import { EditDatabaseButton } from "./databases-form";
import { DELETE_BLOCKED, ReferencesButton, UsedBy, isReferenced } from "./references";

function TestDatabaseButton({ database: d }: { database: WorkflowDatabaseView }) {
  const { run, pending } = useAction();
  const [result, setResult] = useState<DatabaseTestResult | null>(null);
  return (
    <>
      <Button variant="ghost" size="xs" loading={pending} onClick={() => run(() => testWorkflowDatabaseAction(d.id), { onSuccess: setResult })}>
        <PlugZap className="size-3.5" />
        测试连接
      </Button>
      <Dialog open={!!result} onOpenChange={(open) => !open && setResult(null)}>
        <DialogContent title={`测试「${d.name}」`}>
          {result && (
            <Properties>
              <Property label="结果">{result.ok ? <Badge color="green">连接成功</Badge> : <Badge color="red">连接失败</Badge>}</Property>
              {result.ok ? (
                <Property label="版本">
                  <span className="break-words font-mono">{result.version}</span>
                </Property>
              ) : (
                <Property label="原因">
                  <span className="break-words">{result.error}</span>
                </Property>
              )}
              <Property label="耗时">
                <span className="font-mono">{`${result.durationMs} ms`}</span>
              </Property>
            </Properties>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function RowActions({ database: d }: { database: WorkflowDatabaseView }) {
  const { run, pending } = useAction();
  const setEnabled = (enabled: boolean) => run(() => setWorkflowDatabaseEnabledAction(d.id, enabled), { success: enabled ? "数据库已启用" : "数据库已停用" });
  return (
    <div className="flex flex-wrap items-center justify-end gap-0.5">
      <TestDatabaseButton database={d} />
      {isReferenced(d.usedBy) && <ReferencesButton kind="database" id={d.id} name={d.name} />}
      <EditDatabaseButton database={d} />
      {d.enabled ? (
        <ConfirmButton variant="ghost" size="xs" danger title={`停用「${d.name}」？`} description="停用后，使用它的流程步骤会失败，可以随时重新启用。" confirmText="停用" onConfirm={() => setEnabled(false)}>
          <Pause className="size-3.5" />
          停用
        </ConfirmButton>
      ) : (
        <Button variant="ghost" size="xs" disabled={pending} onClick={() => setEnabled(true)}>
          <Play className="size-3.5" />
          启用
        </Button>
      )}
      {isReferenced(d.usedBy) ? (
        <Button variant="ghost" size="xs" disabled title={DELETE_BLOCKED}>
          <Trash2 className="size-3.5" />
          删除
        </Button>
      ) : (
        <ConfirmButton variant="ghost" size="xs" danger title={`删除「${d.name}」？`} description="只删除登记信息和保存的密码，不影响数据库本身。删除后无法恢复。" confirmText="删除" onConfirm={() => run(() => deleteWorkflowDatabaseAction(d.id), { success: "数据库已删除" })}>
          <Trash2 className="size-3.5" />
          删除
        </ConfirmButton>
      )}
    </div>
  );
}

const isFile = (d: WorkflowDatabaseView) => d.kind === "sqlite";
const locationOf = (d: WorkflowDatabaseView) => (isFile(d) ? d.database : `${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}/${d.database}`);
const networkOf = (d: WorkflowDatabaseView) => (isFile(d) ? "—" : d.allowPrivateNetwork ? "允许" : "拦截");

function Account({ database: d }: { database: WorkflowDatabaseView }) {
  if (isFile(d)) return "—";
  return (
    <span className="font-mono text-[12.5px]">
      <span className="break-all md:block">{d.username}</span>
      {d.secretMask && <span className="ml-1.5 text-ink-3 md:mt-0.5 md:ml-0 md:block">{d.secretMask}</span>}
    </span>
  );
}

function Problem({ database: d }: { database: WorkflowDatabaseView }) {
  return d.status === "test_failed" && d.lastError ? <p className="mt-1 break-words text-xs text-ink-3">{d.lastError}</p> : null;
}

export function DatabaseList({ databases }: { databases: WorkflowDatabaseView[] }) {
  if (!databases.length) return <EmptyState icon={<Database />} title="还没有外部数据库" description="登记 PostgreSQL、MySQL 或 SQLite 文件，默认只读" />;
  return (
    <>
      <MobileList>
        {databases.map((d) => (
          <MobileCard
            key={d.id}
            title={d.name}
            badge={<StatusBadge map={DATABASE_STATUS} value={d.status} />}
            subtitle={<span className="break-all font-mono">{locationOf(d)}</span>}
            meta={
              <>
                <MobileField label="类型">{DATABASE_KIND_LABELS[d.kind]}</MobileField>
                <MobileField label="访问方式">{DATABASE_ACCESS_LABELS[d.accessMode]}</MobileField>
                {!isFile(d) && (
                  <>
                    <MobileField label="账号">
                      <Account database={d} />
                    </MobileField>
                    <MobileField label="TLS">{DATABASE_TLS_LABELS[d.tlsMode]}</MobileField>
                    <MobileField label="内网">{networkOf(d)}</MobileField>
                  </>
                )}
                <MobileField label="使用的流程">
                  <UsedBy usedBy={d.usedBy} />
                </MobileField>
              </>
            }
          >
            <Problem database={d} />
            <div className="mt-2 border-t border-line pt-2">
              <RowActions database={d} />
            </div>
          </MobileCard>
        ))}
      </MobileList>
      <Table className="max-md:hidden">
        <THead>
          <TR>
            <TH>数据库</TH>
            <TH>状态</TH>
            <TH>类型与访问</TH>
            <TH>账号</TH>
            <TH>TLS</TH>
            <TH>内网</TH>
            <TH>使用的流程</TH>
            <TH className="text-right">操作</TH>
          </TR>
        </THead>
        <TBody>
          {databases.map((d) => (
            <TR key={d.id} data-workflow-database={d.id}>
              <TD className="w-full max-w-0 min-w-52">
                <div className="truncate font-medium text-ink" title={d.name}>
                  {d.name}
                </div>
                <div className="mt-0.5 truncate font-mono text-[12.5px] text-ink-3" title={locationOf(d)}>
                  {locationOf(d)}
                </div>
                <Problem database={d} />
              </TD>
              <TD>
                <StatusBadge map={DATABASE_STATUS} value={d.status} />
              </TD>
              <TD className="whitespace-nowrap">
                {DATABASE_KIND_LABELS[d.kind]}
                <div className="mt-0.5 text-[12.5px] text-ink-3">{DATABASE_ACCESS_LABELS[d.accessMode]}</div>
              </TD>
              <TD className="whitespace-nowrap">
                <Account database={d} />
              </TD>
              <TD className="whitespace-nowrap">{isFile(d) ? "—" : DATABASE_TLS_LABELS[d.tlsMode]}</TD>
              <TD className="whitespace-nowrap">{networkOf(d)}</TD>
              <TD className="whitespace-nowrap">
                <UsedBy usedBy={d.usedBy} />
              </TD>
              <TD className="min-w-56">
                <RowActions database={d} />
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </>
  );
}
