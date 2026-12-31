"use client";

import { useState } from "react";
import { Pencil, Plus } from "lucide-react";
import { createWorkflowConnectionAction, updateWorkflowConnectionAction } from "@/app/(app)/settings/workflow/actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Label, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import {
  CONNECTION_AUTH_KINDS,
  CONNECTION_AUTH_LABELS,
  CONNECTION_METHODS,
  CONNECTION_NAME_MAX,
  type ConnectionAuthKind,
  type WorkflowConnectionInput,
  type WorkflowConnectionView,
} from "@/lib/workflow/connect/connections-shared";
import { useFreshDialog } from "./use-fresh-dialog";

/** 路径前缀在表单里每行一个 */
type Form = Omit<WorkflowConnectionInput, "allowedPathPrefixes"> & { prefixes: string };

const EMPTY: Form = { name: "", baseUrl: "", authKind: "NONE", authName: "", secret: "", allowPrivateNetwork: false, allowedMethods: ["GET"], prefixes: "" };

const formOf = (c: WorkflowConnectionView): Form => ({
  name: c.name,
  baseUrl: c.baseUrl,
  authKind: c.authKind,
  authName: c.authName,
  secret: "",
  allowPrivateNetwork: c.allowPrivateNetwork,
  allowedMethods: c.allowedMethods,
  prefixes: c.allowedPathPrefixes.join("\n"),
});

const inputOf = ({ prefixes, ...form }: Form): WorkflowConnectionInput => ({
  ...form,
  allowedPathPrefixes: prefixes.split("\n").map((p) => p.trim()).filter(Boolean),
});

const SECRET_LABEL: Record<Exclude<ConnectionAuthKind, "NONE">, string> = { BEARER: "Token", HEADER: "请求头的值", BASIC: "密码" };

type AuthForm = Pick<WorkflowConnectionInput, "authKind" | "authName" | "secret">;

/** 认证方式与凭据，HTTP 连接与 MCP Server 共用 */
export function AuthFields({ form, set, secretMask }: { form: AuthForm; set: (patch: Partial<AuthForm>) => void; secretMask: string | null }) {
  return (
    <>
      <Field label="认证方式">
        <Select name="authKind" value={form.authKind} onChange={(e) => set({ authKind: e.target.value as ConnectionAuthKind })}>
          {CONNECTION_AUTH_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {CONNECTION_AUTH_LABELS[kind]}
            </option>
          ))}
        </Select>
      </Field>
      {(form.authKind === "HEADER" || form.authKind === "BASIC") && (
        <Field label={form.authKind === "HEADER" ? "请求头名称" : "用户名"} required>
          <Input name="authName" autoComplete="off" value={form.authName} placeholder={form.authKind === "HEADER" ? "X-Api-Key" : undefined} onChange={(e) => set({ authName: e.target.value })} />
        </Field>
      )}
      {form.authKind !== "NONE" && (
        <Field label={SECRET_LABEL[form.authKind]} required={!secretMask} hint={secretMask ? `${secretMask}，留空则不修改；更换服务器或认证方式后需要重新填写` : "加密保存，之后只显示末 4 位"}>
          <Input name="secret" type="password" autoComplete="new-password" value={form.secret} onChange={(e) => set({ secret: e.target.value })} />
        </Field>
      )}
    </>
  );
}

export function PrivateNetworkField({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <div>
      <Checkbox label="允许访问内网" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <p className="mt-1 text-xs text-ink-3">只在目标是可信的本机或局域网服务时开启。云元数据与链路本地地址始终拦截。</p>
    </div>
  );
}

function ConnectionFields({ form, setForm, secretMask }: { form: Form; setForm: (form: Form) => void; secretMask: string | null }) {
  const set = (patch: Partial<Form>) => setForm({ ...form, ...patch });
  return (
    <>
      <Field label="连接名称" required>
        <Input name="name" value={form.name} maxLength={CONNECTION_NAME_MAX} placeholder="例如：工单系统" onChange={(e) => set({ name: e.target.value })} />
      </Field>
      <Field label="基础地址" required hint="流程只能填写它后面的路径">
        <Input name="baseUrl" type="url" className="font-mono" value={form.baseUrl} placeholder="https://api.example.com/v1" onChange={(e) => set({ baseUrl: e.target.value })} />
      </Field>
      <AuthFields form={form} set={set} secretMask={secretMask} />
      <fieldset>
        <legend>
          <Label required>允许的请求方法</Label>
        </legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {CONNECTION_METHODS.map((method) => (
            <Checkbox
              key={method}
              label={<span className="font-mono text-[13px]">{method}</span>}
              checked={form.allowedMethods.includes(method)}
              onChange={(e) => set({ allowedMethods: CONNECTION_METHODS.filter((m) => (m === method ? e.target.checked : form.allowedMethods.includes(m))) })}
            />
          ))}
        </div>
      </fieldset>
      <Field label="允许的路径前缀" required hint="每行一个，从基础地址之后算起；/tickets 包含 /tickets/1，不包含 /tickets-old。填 / 表示不限">
        <Textarea name="prefixes" className="font-mono" value={form.prefixes} placeholder={"/tickets\n/users"} onChange={(e) => set({ prefixes: e.target.value })} />
      </Field>
      <PrivateNetworkField checked={form.allowPrivateNetwork} onChange={(allowPrivateNetwork) => set({ allowPrivateNetwork })} />
    </>
  );
}

function ConnectionDialogContent({ connection, onClose }: { connection: WorkflowConnectionView | null; onClose: () => void }) {
  const { run, pending } = useAction();
  const [form, setForm] = useState<Form>(() => (connection ? formOf(connection) : EMPTY));
  const submit = () =>
    run(() => (connection ? updateWorkflowConnectionAction(connection.id, inputOf(form)) : createWorkflowConnectionAction(inputOf(form))), {
      success: connection ? "连接已保存" : "连接已添加",
      onSuccess: onClose,
    });
  const incomplete = !form.name.trim() || !form.baseUrl.trim() || !form.prefixes.trim() || !form.allowedMethods.length;

  return (
    <DialogContent
      title={connection ? `编辑「${connection.name}」` : "添加 HTTP 连接"}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" type="submit" form="workflow-connection" loading={pending} disabled={incomplete}>
            保存
          </Button>
        </>
      }
    >
      <form
        id="workflow-connection"
        className="space-y-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <ConnectionFields form={form} setForm={setForm} secretMask={connection?.secretMask ?? null} />
      </form>
    </DialogContent>
  );
}

export function NewConnectionButton() {
  const { open, setOpen, round } = useFreshDialog();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="primary">
          <Plus className="size-3.5" />
          添加连接
        </Button>
      </DialogTrigger>
      <ConnectionDialogContent key={round} connection={null} onClose={() => setOpen(false)} />
    </Dialog>
  );
}

export function EditConnectionButton({ connection }: { connection: WorkflowConnectionView }) {
  const { open, setOpen, round } = useFreshDialog();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs">
          <Pencil className="size-3.5" />
          编辑
        </Button>
      </DialogTrigger>
      <ConnectionDialogContent key={round} connection={connection} onClose={() => setOpen(false)} />
    </Dialog>
  );
}
