"use client";

import { Pause, Play, Plug, Trash2 } from "lucide-react";
import { deleteWorkflowConnectionAction, setWorkflowConnectionEnabledAction } from "@/app/(app)/settings/workflow/actions";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { EmptyState } from "@/components/ui/page";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { CONNECTION_AUTH_LABELS, CONNECTION_STATUS, type WorkflowConnectionView } from "@/lib/workflow/connect/connections-shared";
import { EditConnectionButton } from "./connection-form";
import { DELETE_BLOCKED, ReferencesButton, UsedBy, isReferenced } from "./references";

function RowActions({ connection: c }: { connection: WorkflowConnectionView }) {
  const { run, pending } = useAction();
  const setEnabled = (enabled: boolean) => run(() => setWorkflowConnectionEnabledAction(c.id, enabled), { success: enabled ? "连接已启用" : "连接已停用" });
  return (
    <div className="flex flex-wrap items-center justify-end gap-0.5 md:flex-nowrap">
      {isReferenced(c.usedBy) && <ReferencesButton kind="connection" id={c.id} name={c.name} />}
      <EditConnectionButton connection={c} />
      {c.enabled ? (
        <ConfirmButton variant="ghost" size="xs" danger title={`停用「${c.name}」？`} description="停用后，使用它的流程步骤会失败，可以随时重新启用。" confirmText="停用" onConfirm={() => setEnabled(false)}>
          <Pause className="size-3.5" />
          停用
        </ConfirmButton>
      ) : (
        <Button variant="ghost" size="xs" disabled={pending} onClick={() => setEnabled(true)}>
          <Play className="size-3.5" />
          启用
        </Button>
      )}
      {isReferenced(c.usedBy) ? (
        <Button variant="ghost" size="xs" disabled title={DELETE_BLOCKED}>
          <Trash2 className="size-3.5" />
          删除
        </Button>
      ) : (
        <ConfirmButton variant="ghost" size="xs" danger title={`删除「${c.name}」？`} description="凭据会一并删除，无法恢复。" confirmText="删除" onConfirm={() => run(() => deleteWorkflowConnectionAction(c.id), { success: "连接已删除" })}>
          <Trash2 className="size-3.5" />
          删除
        </ConfirmButton>
      )}
    </div>
  );
}

const statusOf = (c: WorkflowConnectionView) => (c.enabled ? "enabled" : "disabled");

function Auth({ connection: c }: { connection: WorkflowConnectionView }) {
  return (
    <>
      {CONNECTION_AUTH_LABELS[c.authKind]}
      {c.secretMask && <span className="ml-1.5 font-mono text-[12.5px] text-ink-3">{c.secretMask}</span>}
    </>
  );
}

function Scope({ connection: c }: { connection: WorkflowConnectionView }) {
  const prefixes = c.allowedPathPrefixes.join("  ");
  return (
    <div className="min-w-0 font-mono text-[12.5px]">
      <div>{c.allowedMethods.join(" ")}</div>
      <div className="mt-0.5 truncate text-ink-3" title={c.allowedPathPrefixes.join("\n")}>
        {prefixes}
      </div>
    </div>
  );
}

export function ConnectionList({ connections }: { connections: WorkflowConnectionView[] }) {
  if (!connections.length) return <EmptyState icon={<Plug />} title="还没有 HTTP 连接" description="添加后，流程可以按允许的方法和路径调用外部接口" />;
  return (
    <>
      <MobileList>
        {connections.map((c) => (
          <MobileCard
            key={c.id}
            title={c.name}
            badge={<StatusBadge map={CONNECTION_STATUS} value={statusOf(c)} />}
            subtitle={<span className="break-all font-mono">{c.baseUrl}</span>}
            meta={
              <>
                <MobileField label="认证">
                  <Auth connection={c} />
                </MobileField>
                <MobileField label="内网">{c.allowPrivateNetwork ? "允许" : "拦截"}</MobileField>
                <MobileField label="使用的流程">
                  <UsedBy usedBy={c.usedBy} />
                </MobileField>
              </>
            }
          >
            <div className="mt-2">
              <Scope connection={c} />
            </div>
            <div className="mt-2 flex flex-wrap justify-end border-t border-line pt-2">
              <RowActions connection={c} />
            </div>
          </MobileCard>
        ))}
      </MobileList>
      <Table className="max-md:hidden">
        <THead>
          <TR>
            <TH>连接</TH>
            <TH>状态</TH>
            <TH>认证</TH>
            <TH>允许的方法与路径</TH>
            <TH>内网</TH>
            <TH>使用的流程</TH>
            <TH className="text-right">操作</TH>
          </TR>
        </THead>
        <TBody>
          {connections.map((c) => (
            <TR key={c.id} data-workflow-connection={c.id}>
              <TD className="w-1/2 max-w-0 min-w-52">
                <div className="truncate font-medium text-ink" title={c.name}>
                  {c.name}
                </div>
                <div className="mt-0.5 truncate font-mono text-[12.5px] text-ink-3" title={c.baseUrl}>
                  {c.baseUrl}
                </div>
              </TD>
              <TD>
                <StatusBadge map={CONNECTION_STATUS} value={statusOf(c)} />
              </TD>
              <TD className="whitespace-nowrap">
                <Auth connection={c} />
              </TD>
              <TD className="w-1/2 max-w-0 min-w-48">
                <Scope connection={c} />
              </TD>
              <TD className="whitespace-nowrap">{c.allowPrivateNetwork ? "允许" : "拦截"}</TD>
              <TD className="whitespace-nowrap">
                <UsedBy usedBy={c.usedBy} />
              </TD>
              <TD>
                <div className="flex justify-end">
                  <RowActions connection={c} />
                </div>
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </>
  );
}
