"use client";

import { Pause, Play, Server, Trash2 } from "lucide-react";
import { deleteWorkflowMcpServerAction, setWorkflowMcpServerEnabledAction } from "@/app/(app)/settings/workflow/actions";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { EmptyState } from "@/components/ui/page";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { CONNECTION_AUTH_LABELS } from "@/lib/workflow/connect/connections-shared";
import { MCP_SERVER_STATUS, type WorkflowMcpServerView } from "@/lib/workflow/connect/mcp-shared";
import { EditMcpServerButton } from "./mcp-form";
import { McpToolsButton, TestMcpServerButton } from "./mcp-tools";
import { DELETE_BLOCKED, ReferencesButton, UsedBy, isReferenced } from "./references";

function RowActions({ server: s }: { server: WorkflowMcpServerView }) {
  const { run, pending } = useAction();
  const setEnabled = (enabled: boolean) => run(() => setWorkflowMcpServerEnabledAction(s.id, enabled), { success: enabled ? "MCP Server 已启用" : "MCP Server 已停用" });
  return (
    <div className="flex flex-wrap items-center justify-end gap-0.5">
      <TestMcpServerButton server={s} />
      <McpToolsButton server={s} />
      {isReferenced(s.usedBy) && <ReferencesButton kind="mcp_server" id={s.id} name={s.name} />}
      <EditMcpServerButton server={s} />
      {s.enabled ? (
        <ConfirmButton variant="ghost" size="xs" danger title={`停用「${s.name}」？`} description="停用后，使用它的流程步骤会失败，可以随时重新启用。" confirmText="停用" onConfirm={() => setEnabled(false)}>
          <Pause className="size-3.5" />
          停用
        </ConfirmButton>
      ) : (
        <Button variant="ghost" size="xs" disabled={pending} onClick={() => setEnabled(true)}>
          <Play className="size-3.5" />
          启用
        </Button>
      )}
      {isReferenced(s.usedBy) ? (
        <Button variant="ghost" size="xs" disabled title={DELETE_BLOCKED}>
          <Trash2 className="size-3.5" />
          删除
        </Button>
      ) : (
        <ConfirmButton variant="ghost" size="xs" danger title={`删除「${s.name}」？`} description="凭据与工具设置会一并删除，无法恢复。" confirmText="删除" onConfirm={() => run(() => deleteWorkflowMcpServerAction(s.id), { success: "MCP Server 已删除" })}>
          <Trash2 className="size-3.5" />
          删除
        </ConfirmButton>
      )}
    </div>
  );
}

function Auth({ server: s }: { server: WorkflowMcpServerView }) {
  return (
    <>
      {CONNECTION_AUTH_LABELS[s.authKind]}
      {s.secretMask && <span className="ml-1.5 font-mono text-[12.5px] text-ink-3">{s.secretMask}</span>}
    </>
  );
}

/** 鉴权失效与连接失败要让管理员看到原因和下一步 */
function Problem({ server: s }: { server: WorkflowMcpServerView }) {
  if (s.status === "auth_failed") return <p className="mt-1 text-xs text-danger">对方拒绝了保存的凭据，使用它的流程步骤会失败。请编辑并更换凭据，再测试连接</p>;
  return s.status === "test_failed" && s.lastError ? <p className="mt-1 break-words text-xs text-ink-3">{s.lastError}</p> : null;
}

const toolCount = (s: WorkflowMcpServerView) => `${s.tools.filter((t) => t.enabled).length} / ${s.tools.length}`;

export function McpServerList({ servers }: { servers: WorkflowMcpServerView[] }) {
  if (!servers.length) return <EmptyState icon={<Server />} title="还没有 MCP Server" description="添加并测试连接后，逐个启用流程可以调用的工具" />;
  return (
    <>
      <MobileList>
        {servers.map((s) => (
          <MobileCard
            key={s.id}
            title={s.name}
            badge={<StatusBadge map={MCP_SERVER_STATUS} value={s.status} />}
            subtitle={<span className="break-all font-mono">{s.url}</span>}
            meta={
              <>
                <MobileField label="认证">
                  <Auth server={s} />
                </MobileField>
                <MobileField label="已启用工具">
                  <span className="font-mono">{toolCount(s)}</span>
                </MobileField>
                <MobileField label="内网">{s.allowPrivateNetwork ? "允许" : "拦截"}</MobileField>
                <MobileField label="使用的流程">
                  <UsedBy usedBy={s.usedBy} />
                </MobileField>
              </>
            }
          >
            <Problem server={s} />
            <div className="mt-2 border-t border-line pt-2">
              <RowActions server={s} />
            </div>
          </MobileCard>
        ))}
      </MobileList>
      <Table className="max-md:hidden">
        <THead>
          <TR>
            <TH>MCP Server</TH>
            <TH>状态</TH>
            <TH>认证</TH>
            <TH>协议版本</TH>
            <TH>已启用工具</TH>
            <TH>内网</TH>
            <TH>使用的流程</TH>
            <TH className="text-right">操作</TH>
          </TR>
        </THead>
        <TBody>
          {servers.map((s) => (
            <TR key={s.id} data-workflow-mcp-server={s.id}>
              <TD className="w-full max-w-0 min-w-52">
                <div className="truncate font-medium text-ink" title={s.name}>
                  {s.name}
                </div>
                <div className="mt-0.5 truncate font-mono text-[12.5px] text-ink-3" title={s.url}>
                  {s.url}
                </div>
                <Problem server={s} />
              </TD>
              <TD>
                <StatusBadge map={MCP_SERVER_STATUS} value={s.status} />
              </TD>
              <TD className="whitespace-nowrap">
                <Auth server={s} />
              </TD>
              <TD className="whitespace-nowrap font-mono text-[12.5px]">{s.protocolVersion ?? "—"}</TD>
              <TD className="whitespace-nowrap font-mono text-[12.5px]">{toolCount(s)}</TD>
              <TD className="whitespace-nowrap">{s.allowPrivateNetwork ? "允许" : "拦截"}</TD>
              <TD className="whitespace-nowrap">
                <UsedBy usedBy={s.usedBy} />
              </TD>
              <TD className="min-w-60">
                <RowActions server={s} />
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
    </>
  );
}
