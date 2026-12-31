"use client";

import { useState } from "react";
import { Pencil, Plus } from "lucide-react";
import { createWorkflowMcpServerAction, updateWorkflowMcpServerAction } from "@/app/(app)/settings/workflow/actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { CONNECTION_NAME_MAX } from "@/lib/workflow/connect/connections-shared";
import type { WorkflowMcpServerInput, WorkflowMcpServerView } from "@/lib/workflow/connect/mcp-shared";
import { AuthFields, PrivateNetworkField } from "./connection-form";
import { useFreshDialog } from "./use-fresh-dialog";

const EMPTY: WorkflowMcpServerInput = { name: "", url: "", authKind: "NONE", authName: "", secret: "", allowPrivateNetwork: false };

const formOf = ({ name, url, authKind, authName, allowPrivateNetwork }: WorkflowMcpServerView): WorkflowMcpServerInput => ({ name, url, authKind, authName, secret: "", allowPrivateNetwork });

function McpServerDialogContent({ server, onClose }: { server: WorkflowMcpServerView | null; onClose: () => void }) {
  const { run, pending } = useAction();
  const [form, setForm] = useState<WorkflowMcpServerInput>(() => (server ? formOf(server) : EMPTY));
  const set = (patch: Partial<WorkflowMcpServerInput>) => setForm({ ...form, ...patch });
  const submit = () =>
    run(() => (server ? updateWorkflowMcpServerAction(server.id, form) : createWorkflowMcpServerAction(form)), {
      success: server ? "MCP Server 已保存" : "MCP Server 已添加，请测试连接以同步工具",
      onSuccess: onClose,
    });

  return (
    <DialogContent
      title={server ? `编辑「${server.name}」` : "添加 MCP Server"}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" type="submit" form="workflow-mcp-server" loading={pending} disabled={!form.name.trim() || !form.url.trim()}>
            保存
          </Button>
        </>
      }
    >
      <form
        id="workflow-mcp-server"
        className="space-y-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="名称" required>
          <Input name="name" value={form.name} maxLength={CONNECTION_NAME_MAX} placeholder="例如：工单 MCP" onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field
          label="地址"
          required
          hint={`只支持远程服务，自动识别 Streamable HTTP 与旧版 SSE；不支持本机命令（stdio）${server ? "。更换地址后，已启用的工具需要重新确认" : ""}`}
        >
          <Input name="url" type="url" className="font-mono" value={form.url} placeholder="https://mcp.example.com/mcp" onChange={(e) => set({ url: e.target.value })} />
        </Field>
        <AuthFields form={form} set={set} secretMask={server?.secretMask ?? null} />
        <PrivateNetworkField checked={form.allowPrivateNetwork} onChange={(allowPrivateNetwork) => set({ allowPrivateNetwork })} />
      </form>
    </DialogContent>
  );
}

export function NewMcpServerButton() {
  const { open, setOpen, round } = useFreshDialog();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="primary">
          <Plus className="size-3.5" />
          添加 MCP Server
        </Button>
      </DialogTrigger>
      <McpServerDialogContent key={round} server={null} onClose={() => setOpen(false)} />
    </Dialog>
  );
}

export function EditMcpServerButton({ server }: { server: WorkflowMcpServerView }) {
  const { open, setOpen, round } = useFreshDialog();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs">
          <Pencil className="size-3.5" />
          编辑
        </Button>
      </DialogTrigger>
      <McpServerDialogContent key={round} server={server} onClose={() => setOpen(false)} />
    </Dialog>
  );
}
