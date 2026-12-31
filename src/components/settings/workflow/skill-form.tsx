"use client";

import { useState, type ReactNode } from "react";
import { Pencil, Plus, X } from "lucide-react";
import { createWorkflowSkillAction, updateWorkflowSkillAction } from "@/app/(app)/settings/workflow/actions";
import { Button, IconButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Label, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { TypeSelect } from "@/components/workflow/canvas/fields";
import { aiActionMeta } from "@/lib/ai/actions/catalog";
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_KINDS,
  SKILL_KIND_LABELS,
  SKILL_NAME_MAX,
  type SkillArg,
  type SkillConfigs,
  type SkillContent,
  type SkillField,
  type SkillKind,
  type SkillOptions,
  type SkillParam,
  type WorkflowSkillInput,
  type WorkflowSkillView,
} from "@/lib/workflow/connect/skills-shared";
import { useFreshDialog } from "./use-fresh-dialog";

const KIND_HINT: Record<SkillKind, string> = {
  prompt: "用固定的提示词调用助手",
  http: "按登记的 HTTP 连接请求外部接口，凭据来自连接",
  mcp: "调用已启用的 MCP 工具",
  oa_action: "读取或修改 OA 数据。写动作仍按等级处理，需要拍板的不会因为封装成 Skill 而免去",
};

const EMPTY_CONFIG: SkillConfigs = {
  prompt: { agentId: "", prompt: "" },
  http: { connectionId: "", method: "GET", url: "", headers: [], body: "" },
  mcp: { serverId: "", toolName: "", args: [] },
  oa_action: { actionKey: "", args: [] },
};

const contentFor = (kind: SkillKind, params: SkillParam[]) => ({ kind, params, outputs: [], config: EMPTY_CONFIG[kind] }) as SkillContent;

/** 可增删的一组配置 */
function Rows<T>({ label, hint, items, onChange, create, addLabel, children }: { label: string; hint?: ReactNode; items: readonly T[]; onChange: (items: T[]) => void; create: () => T; addLabel: string; children: (item: T, set: (patch: Partial<T>) => void, at: string) => ReactNode }) {
  return (
    <section aria-label={label}>
      <div className="flex items-center justify-between">
        <Label className="mb-0">{label}</Label>
        <Button variant="ghost" size="xs" onClick={() => onChange([...items, create()])}>
          <Plus className="size-3" />
          {addLabel}
        </Button>
      </div>
      {items.length > 0 && (
        <div className="mt-1 divide-y divide-line border-y border-line">
          {items.map((item, i) => (
            <div key={i} role="group" aria-label={`${label} ${i + 1}`} className="flex items-center gap-2 py-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{children(item, (patch) => onChange(items.map((x, j) => (j === i ? { ...x, ...patch } : x))), `${label} ${i + 1}`)}</div>
              <IconButton title={`移除${label} ${i + 1}`} aria-label={`移除${label} ${i + 1}`} onClick={() => onChange(items.filter((_, j) => j !== i))}>
                <X className="size-3.5" />
              </IconButton>
            </div>
          ))}
        </div>
      )}
      {hint && <p className="mt-1 text-xs text-ink-3">{hint}</p>}
    </section>
  );
}

function FieldInputs({ item, set, at }: { item: SkillField; set: (patch: Partial<SkillField>) => void; at: string }) {
  return (
    <>
      <Input aria-label={`${at} 字段名`} className="min-w-28 flex-1 font-mono text-[13px]" value={item.key} maxLength={64} placeholder="字段名" onChange={(e) => set({ key: e.target.value })} />
      <Input aria-label={`${at} 说明`} className="min-w-28 flex-1" value={item.label ?? ""} maxLength={200} placeholder="说明" onChange={(e) => set({ label: e.target.value })} />
      <TypeSelect label={`${at} 类型`} value={item.type} onChange={(type) => set({ type })} />
    </>
  );
}

const ARG_HINT = (
  <>
    值是表达式：引用参数写 <span className="font-mono">inputs.字段名</span>，固定文字要加引号，如 <span className="font-mono">&quot;高&quot;</span>
  </>
);
const TEMPLATE_HINT = (
  <>
    用 <span className="font-mono">{"{{ inputs.字段名 }}"}</span> 插入参数
  </>
);

/** 工具与动作的参数取值；known 为对方声明的参数 */
function Args({ args, known, onChange }: { args: SkillArg[]; known: { name: string; required: boolean }[]; onChange: (args: SkillArg[]) => void }) {
  const rest = known.filter((p) => !args.some((a) => a.key === p.name));
  return (
    <Rows label="传入的值" addLabel="添加" items={args} onChange={onChange} create={() => ({ key: rest[0]?.name ?? "", value: "" })} hint={ARG_HINT}>
      {(item, set, at) => (
        <>
          <Select aria-label={`${at} 参数`} className="min-w-28 flex-1 font-mono text-[13px]" value={item.key} onChange={(e) => set({ key: e.target.value })}>
            {!known.some((p) => p.name === item.key) && <option value={item.key}>{item.key || "请选择参数"}</option>}
            {known.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
                {p.required ? " *" : ""}
              </option>
            ))}
          </Select>
          <Input aria-label={`${at} 表达式`} className="min-w-36 flex-[2] font-mono text-[13px]" value={item.value} placeholder="inputs.title" onChange={(e) => set({ value: e.target.value })} />
        </>
      )}
    </Rows>
  );
}

const requiredArgs = (params: { name: string; required: boolean }[]): SkillArg[] => params.filter((p) => p.required).map((p) => ({ key: p.name, value: "" }));

function PromptFields({ config: c, set, options }: { config: SkillConfigs["prompt"]; set: (c: SkillConfigs["prompt"]) => void; options: SkillOptions }) {
  const agent = options.agents.find((a) => a.id === c.agentId);
  return (
    <>
      <Field label="助手" required hint="流程的运行身份也要有权使用这个助手">
        <Select name="agentId" value={c.agentId} onChange={(e) => set({ ...c, agentId: e.target.value, modelId: undefined })}>
          <option value="">请选择助手</option>
          {c.agentId && !agent && <option value={c.agentId}>原来的助手（你无权使用，或已停用）</option>}
          {options.agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="模型">
        <Select name="modelId" className="font-mono" value={c.modelId ?? ""} onChange={(e) => set({ ...c, modelId: e.target.value || undefined })}>
          <option value="">助手默认{agent?.model ? `（${agent.model}）` : ""}</option>
          {c.modelId && !agent?.models.includes(c.modelId) && <option value={c.modelId}>{c.modelId}</option>}
          {agent?.models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="系统提示词" hint="接在助手自己的系统提示词之后，可以不填">
        <Textarea name="system" rows={2} value={c.system ?? ""} onChange={(e) => set({ ...c, system: e.target.value || undefined })} />
      </Field>
      <Field label="提示词" required hint={TEMPLATE_HINT}>
        <Textarea name="prompt" rows={5} value={c.prompt} placeholder="用三句话总结：{{ inputs.content }}" onChange={(e) => set({ ...c, prompt: e.target.value })} />
      </Field>
    </>
  );
}

function HttpFields({ config: c, set, options }: { config: SkillConfigs["http"]; set: (c: SkillConfigs["http"]) => void; options: SkillOptions }) {
  const connection = options.connections.find((x) => x.id === c.connectionId);
  const methods = connection?.methods ?? [c.method];
  return (
    <>
      <Field label="HTTP 连接" required hint={connection ? <span className="break-all font-mono">{connection.baseUrl}</span> : "先在「HTTP 连接」里登记并启用"}>
        <Select
          name="connectionId"
          value={c.connectionId}
          onChange={(e) => {
            const next = options.connections.find((x) => x.id === e.target.value);
            set({ ...c, connectionId: e.target.value, method: next && !next.methods.includes(c.method) ? next.methods[0] : c.method });
          }}
        >
          <option value="">请选择连接</option>
          {c.connectionId && !connection && <option value={c.connectionId}>原来的连接（已停用或删除）</option>}
          {options.connections.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </Select>
      </Field>
      <div className="flex items-start gap-3">
        <Field label="方法" className="w-28 shrink-0">
          <Select name="method" className="font-mono" value={c.method} onChange={(e) => set({ ...c, method: e.target.value as typeof c.method })}>
            {!methods.includes(c.method) && <option value={c.method}>{c.method}</option>}
            {methods.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="路径" required className="min-w-0 flex-1" hint={TEMPLATE_HINT}>
          <Input name="url" className="font-mono" value={c.url} placeholder="/tickets/{{ inputs.id }}" onChange={(e) => set({ ...c, url: e.target.value })} />
        </Field>
      </div>
      <Rows label="请求头" addLabel="添加" items={c.headers} onChange={(headers) => set({ ...c, headers })} create={() => ({ key: "", value: "" })} hint="不要填写凭据，凭据配置在 HTTP 连接里">
        {(item, setItem, at) => (
          <>
            <Input aria-label={`${at} 名称`} className="min-w-28 flex-1 font-mono text-[13px]" value={item.key} placeholder="X-Source" onChange={(e) => setItem({ key: e.target.value })} />
            <Input aria-label={`${at} 值`} className="min-w-28 flex-1 font-mono text-[13px]" value={item.value} onChange={(e) => setItem({ value: e.target.value })} />
          </>
        )}
      </Rows>
      {c.method !== "GET" && (
        <Field
          label="请求体"
          hint={
            <>
              JSON 里插入文字用 <span className="font-mono">{"{{ json(inputs.title) }}"}</span>，会自动加引号并转义
            </>
          }
        >
          <Textarea name="body" rows={4} className="font-mono" value={c.body} placeholder={'{"title": {{ json(inputs.title) }}}'} onChange={(e) => set({ ...c, body: e.target.value })} />
        </Field>
      )}
    </>
  );
}

function McpFields({ config: c, set, options }: { config: SkillConfigs["mcp"]; set: (c: SkillConfigs["mcp"]) => void; options: SkillOptions }) {
  const index = options.tools.findIndex((t) => t.serverId === c.serverId && t.name === c.toolName);
  const tool = options.tools[index];
  return (
    <>
      <Field label="MCP 工具" required hint={tool ? (tool.effect === "READ" ? "只读" : "会修改数据，发布审批时逐项列出") : "先在「MCP Server」里启用工具"}>
        <Select
          name="tool"
          value={index < 0 ? "" : String(index)}
          onChange={(e) => {
            const next = options.tools[Number(e.target.value)];
            if (e.target.value && next) set({ serverId: next.serverId, toolName: next.name, args: requiredArgs(next.params) });
          }}
        >
          {index < 0 && <option value="">{c.toolName ? `${c.toolName}（已停用或删除）` : "请选择工具"}</option>}
          {options.tools.map((t, i) => (
            <option key={`${t.serverId}:${t.name}`} value={i}>
              {t.serverName} · {t.name}
            </option>
          ))}
        </Select>
      </Field>
      {c.toolName && <Args args={c.args} known={tool?.params ?? []} onChange={(args) => set({ ...c, args })} />}
    </>
  );
}

function riskText(actionKey: string): string {
  const meta = aiActionMeta(actionKey);
  if (!meta) return "";
  return meta.risk === "dynamic" ? (meta.riskRange ?? ["L2"]).join(" / ") : meta.risk;
}

function ActionFields({ config: c, set, options }: { config: SkillConfigs["oa_action"]; set: (c: SkillConfigs["oa_action"]) => void; options: SkillOptions }) {
  const action = options.actions.find((a) => a.key === c.actionKey);
  const known = action?.params.map((p) => ({ name: p.key, required: p.required })) ?? [];
  return (
    <>
      <Field label="OA 动作" required hint={action?.description}>
        <Select
          name="actionKey"
          value={c.actionKey}
          onChange={(e) => {
            const params = options.actions.find((a) => a.key === e.target.value)?.params ?? [];
            set({ actionKey: e.target.value, args: requiredArgs(params.map((p) => ({ name: p.key, required: p.required }))) });
          }}
        >
          <option value="">请选择动作</option>
          {c.actionKey && !action && <option value={c.actionKey}>{c.actionKey}（不可用）</option>}
          {options.actions.map((a) => (
            <option key={a.key} value={a.key}>
              {a.label}（{riskText(a.key)}）
            </option>
          ))}
        </Select>
      </Field>
      {c.actionKey && <Args args={c.args} known={known} onChange={(args) => set({ ...c, args })} />}
    </>
  );
}

function ConfigFields({ content: c, set, options }: { content: SkillContent; set: (content: SkillContent) => void; options: SkillOptions }) {
  switch (c.kind) {
    case "prompt":
      return (
        <>
          <PromptFields config={c.config} set={(config) => set({ ...c, config })} options={options} />
          <Rows label="输出字段" addLabel="添加字段" items={c.outputs} onChange={(outputs) => set({ ...c, outputs })} create={(): SkillField => ({ key: "", type: { type: "string" } })} hint="不添加时输出一段文字（text）">
            {(item, setItem, at) => <FieldInputs item={item} set={setItem} at={at} />}
          </Rows>
        </>
      );
    case "http":
      return <HttpFields config={c.config} set={(config) => set({ ...c, config })} options={options} />;
    case "mcp":
      return <McpFields config={c.config} set={(config) => set({ ...c, config })} options={options} />;
    case "oa_action":
      return <ActionFields config={c.config} set={(config) => set({ ...c, config })} options={options} />;
  }
}

function SkillDialogContent({ skill, options, onClose }: { skill: WorkflowSkillView | null; options: SkillOptions; onClose: () => void }) {
  const { run, pending } = useAction();
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [content, setContent] = useState<SkillContent>(() => skill?.content ?? contentFor("prompt", []));
  const submit = () => {
    // GET 不能带请求体，切换方法前写的内容不提交
    const clean: SkillContent = content.kind === "http" && content.config.method === "GET" ? { ...content, config: { ...content.config, body: "" } } : content;
    const input: WorkflowSkillInput = { ...clean, name, description };
    return run(() => (skill ? updateWorkflowSkillAction(skill.id, input, skill.revision) : createWorkflowSkillAction(input)), {
      success: skill ? `已保存为 r${skill.revision + 1}` : "Skill 已添加",
      onSuccess: onClose,
    });
  };

  return (
    <DialogContent
      size="lg"
      title={skill ? `编辑「${skill.name}」` : "添加 Skill"}
      description={skill ? "保存后生成新的修订。已发布的流程仍用原来的修订，重新发布后才会升级。" : undefined}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" type="submit" form="workflow-skill" loading={pending} disabled={!name.trim()}>
            保存
          </Button>
        </>
      }
    >
      <form
        id="workflow-skill"
        className="space-y-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="名称" required>
          <Input name="name" value={name} maxLength={SKILL_NAME_MAX} placeholder="例如：工单摘要" onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="说明">
          <Input name="description" value={description} maxLength={SKILL_DESCRIPTION_MAX} placeholder="什么时候用、输出什么" onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label="类型" hint={skill ? "创建后不能修改" : KIND_HINT[content.kind]}>
          <Select name="kind" value={content.kind} disabled={!!skill} onChange={(e) => setContent(contentFor(e.target.value as SkillKind, content.params))}>
            {SKILL_KINDS.map((k) => (
              <option key={k} value={k}>
                {SKILL_KIND_LABELS[k]}
              </option>
            ))}
          </Select>
        </Field>
        <Rows
          label="参数"
          addLabel="添加参数"
          items={content.params}
          onChange={(params) => setContent({ ...content, params })}
          create={(): SkillParam => ({ key: "", type: { type: "string" }, required: true })}
          hint="流程使用时填写。选填的可能为空，引用时用 default() 给出备用值"
        >
          {(item, set, at) => (
            <>
              <FieldInputs item={item} set={set} at={at} />
              <Checkbox label="必填" checked={item.required} onChange={(e) => set({ required: e.target.checked })} />
            </>
          )}
        </Rows>
        <ConfigFields content={content} set={setContent} options={options} />
      </form>
    </DialogContent>
  );
}

export function NewSkillButton({ options }: { options: SkillOptions }) {
  const { open, setOpen, round } = useFreshDialog();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="primary">
          <Plus className="size-3.5" />
          添加 Skill
        </Button>
      </DialogTrigger>
      <SkillDialogContent key={round} skill={null} options={options} onClose={() => setOpen(false)} />
    </Dialog>
  );
}

export function EditSkillButton({ skill, options }: { skill: WorkflowSkillView; options: SkillOptions }) {
  const { open, setOpen, round } = useFreshDialog();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="xs" disabled={!skill.content} title={skill.content ? undefined : "内容无法识别，请新建一个"}>
          <Pencil className="size-3.5" />
          编辑
        </Button>
      </DialogTrigger>
      <SkillDialogContent key={round} skill={skill} options={options} onClose={() => setOpen(false)} />
    </Dialog>
  );
}
