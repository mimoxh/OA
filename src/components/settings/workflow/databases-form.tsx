"use client";

import { useState } from "react";
import { Pencil, Plus } from "lucide-react";
import { createWorkflowDatabaseAction, updateWorkflowDatabaseAction } from "@/app/(app)/settings/workflow/actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { CONNECTION_NAME_MAX } from "@/lib/workflow/connect/connections-shared";
import {
  DATABASE_ACCESS_LABELS,
  DATABASE_ACCESS_MODES,
  DATABASE_DEFAULT_PORT,
  DATABASE_KINDS,
  DATABASE_KIND_LABELS,
  DATABASE_TLS_LABELS,
  DATABASE_TLS_MODES,
  type DatabaseAccessMode,
  type DatabaseKind,
  type DatabaseTlsMode,
  type WorkflowDatabaseInput,
  type WorkflowDatabaseView,
} from "@/lib/workflow/connect/databases-shared";
import { PrivateNetworkField } from "./connection-form";

/** 端口在输入过程中是文本 */
type Form = Omit<WorkflowDatabaseInput, "port"> & { port: string };
type SetForm = (patch: Partial<Form>) => void;

const EMPTY: Form = { name: "", kind: "postgres", host: "", port: String(DATABASE_DEFAULT_PORT.postgres), database: "", username: "", secret: "", tlsMode: "VERIFY", accessMode: "READ_ONLY", allowPrivateNetwork: false };

const formOf = ({ name, kind, host, port, database, username, tlsMode, accessMode, allowPrivateNetwork }: WorkflowDatabaseView): Form => ({ name, kind, host, port: String(port), database, username, secret: "", tlsMode, accessMode, allowPrivateNetwork });

/** 换类型时，数据库名与文件路径不通用；端口换成新类型的默认值 */
function changeKind(kind: DatabaseKind, from: DatabaseKind): Partial<Form> {
  if (kind === "sqlite") return { kind, database: "", secret: "" };
  return { kind, port: String(DATABASE_DEFAULT_PORT[kind]), ...(from === "sqlite" ? { database: "", tlsMode: "VERIFY" } : {}) };
}

/** 按当前选择给出一句提示 */
function tlsHint({ kind, tlsMode }: Form): string | undefined {
  if (kind === "mysql") return tlsMode === "DISABLE" ? "MySQL 8 默认的认证方式建议开启 TLS，不加密时可能连不上，密码与数据也会以明文经过网络" : "MySQL 8 默认的认证方式建议开启 TLS；证书须与主机名一致";
  return tlsMode === "DISABLE" ? "密码与数据会以明文经过网络，只在可信的内网使用" : undefined;
}

function ServerFields({ form, set, secretMask }: { form: Form; set: SetForm; secretMask: string | null }) {
  return (
    <>
      <div className="grid gap-3 md:grid-cols-[1fr_7rem]">
        <Field label="主机" required>
          <Input name="host" className="font-mono" autoComplete="off" value={form.host} placeholder="db.example.com" onChange={(e) => set({ host: e.target.value })} />
        </Field>
        <Field label="端口" required>
          <Input name="port" inputMode="numeric" className="font-mono" value={form.port} onChange={(e) => set({ port: e.target.value })} />
        </Field>
      </div>
      <Field label="数据库名" required>
        <Input name="database" className="font-mono" autoComplete="off" value={form.database} onChange={(e) => set({ database: e.target.value })} />
      </Field>
      <Field label="用户名" required hint="建议使用只有所需表读权限的专用账号">
        <Input name="username" className="font-mono" autoComplete="off" value={form.username} onChange={(e) => set({ username: e.target.value })} />
      </Field>
      <Field label="密码" required={!secretMask} hint={secretMask ? `${secretMask}，留空则不修改；更换地址、用户名或关闭 TLS 后需要重新填写` : "加密保存，之后只显示末 4 位"}>
        <Input name="secret" type="password" autoComplete="new-password" value={form.secret} onChange={(e) => set({ secret: e.target.value })} />
      </Field>
      <Field label="TLS" hint={tlsHint(form)}>
        <Select name="tlsMode" value={form.tlsMode} onChange={(e) => set({ tlsMode: e.target.value as DatabaseTlsMode })}>
          {DATABASE_TLS_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {DATABASE_TLS_LABELS[mode]}
            </option>
          ))}
        </Select>
      </Field>
    </>
  );
}

function DatabaseFields({ form, set, secretMask }: { form: Form; set: SetForm; secretMask: string | null }) {
  const isFile = form.kind === "sqlite";
  return (
    <>
      <Field label="连接名称" required>
        <Input name="name" value={form.name} maxLength={CONNECTION_NAME_MAX} placeholder="例如：报表库" onChange={(e) => set({ name: e.target.value })} />
      </Field>
      <Field label="数据库类型">
        <Select name="kind" value={form.kind} onChange={(e) => set(changeKind(e.target.value as DatabaseKind, form.kind))}>
          {DATABASE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {DATABASE_KIND_LABELS[kind]}
            </option>
          ))}
        </Select>
      </Field>
      {isFile ? (
        <Field label="文件路径" required hint="OA 服务器上已有文件的绝对路径，不能是网络路径，也不能在 OA 的数据目录里">
          <Input name="database" className="font-mono" autoComplete="off" value={form.database} placeholder="/srv/reports.db" onChange={(e) => set({ database: e.target.value })} />
        </Field>
      ) : (
        <ServerFields form={form} set={set} secretMask={secretMask} />
      )}
      <Field label="访问方式" hint={form.accessMode === "READ_WRITE" ? "流程将可以修改这个数据库的数据" : undefined}>
        <Select name="accessMode" value={form.accessMode} onChange={(e) => set({ accessMode: e.target.value as DatabaseAccessMode })}>
          {DATABASE_ACCESS_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {DATABASE_ACCESS_LABELS[mode]}
            </option>
          ))}
        </Select>
      </Field>
      {!isFile && <PrivateNetworkField checked={form.allowPrivateNetwork} onChange={(allowPrivateNetwork) => set({ allowPrivateNetwork })} />}
    </>
  );
}

function DatabaseDialogContent({ database, onClose }: { database: WorkflowDatabaseView | null; onClose: () => void }) {
  const { run, pending } = useAction();
  const [form, setForm] = useState<Form>(() => (database ? formOf(database) : EMPTY));
  const input: WorkflowDatabaseInput = { ...form, port: Number(form.port) };
  const submit = () =>
    run(() => (database ? updateWorkflowDatabaseAction(database.id, input) : createWorkflowDatabaseAction(input)), {
      success: database ? "数据库已保存" : "数据库已添加，请测试连接",
      onSuccess: onClose,
    });
  const incomplete = !form.name.trim() || !form.database.trim() || (form.kind !== "sqlite" && (!form.host.trim() || !form.port.trim() || !form.username.trim()));

  return (
    <DialogContent
      title={database ? `编辑「${database.name}」` : "添加外部数据库"}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" type="submit" form="workflow-database" loading={pending} disabled={incomplete}>
            保存
          </Button>
        </>
      }
    >
      <form
        id="workflow-database"
        className="space-y-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <DatabaseFields form={form} set={(patch) => setForm({ ...form, ...patch })} secretMask={database?.secretMask ?? null} />
      </form>
    </DialogContent>
  );
}

/** 每次打开都换一个 round 作 key，表单从头填：不留下上次的密码与「允许访问内网」 */
function useFreshDialog() {
  const [open, setOpenState] = useState(false);
  const [round, setRound] = useState(0);
  const setOpen = (next: boolean) => {
    if (next) setRound(round + 1);
    setOpenState(next);
  };
  return { open, setOpen, round };
}

export function NewDatabaseButton() {
  const { open, setOpen, round } = useFreshDialog();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="primary">
          <Plus className="size-3.5" />
          添加数据库
        </Button>
      </DialogTrigger>
      <DatabaseDialogContent key={round} database={null} onClose={() => setOpen(false)} />
    </Dialog>
  );
}

export function EditDatabaseButton({ database }: { database: WorkflowDatabaseView }) {
  const { open, setOpen, round } = useFreshDialog();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs">
          <Pencil className="size-3.5" />
          编辑
        </Button>
      </DialogTrigger>
      <DatabaseDialogContent key={round} database={database} onClose={() => setOpen(false)} />
    </Dialog>
  );
}
