"use client";

import { Copy, Trash2, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Checkbox, Label, Select } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { typeName, typeOfDecl } from "@/lib/workflow/core/expression/value-type";
import { MAX_WHILE_ITERATIONS } from "@/lib/workflow/core/limits";
import type { WorkflowEdge, WorkflowNode, WorkflowNodeType } from "@/lib/workflow/core/types";
import { nodeKind, nodeTitle } from "@/lib/workflow/editor/node-catalog";
import { connect, connectProblem, nextSteps, placeProblem, removeElements, setParent, updateNode } from "@/lib/workflow/editor/operations";
import { NodeIcon } from "../node-icon";
import { useDefinition, useEditor, useSelection } from "./context";
import { ExpressionField, FieldErrors, FieldNode, ListField, SelectField, TextField, TypeSelect, freshName, useFieldErrors } from "./fields";

type NodeOf<T extends WorkflowNodeType> = Extract<WorkflowNode, { type: T }>;
/** field 决定撤销时哪些输入并为一步 */
type Update = (node: WorkflowNode, field: string) => void;

const HINTS: [string, string][] = [
  ["Ctrl+Z", "撤销"],
  ["Ctrl+Shift+Z", "重做"],
  ["Ctrl+C / V", "复制、粘贴"],
  ["Ctrl+D", "就地复制一份"],
  ["Ctrl+A", "全选"],
  ["Delete", "删除"],
  ["方向键", "移动，按住 Shift 走大步"],
  ["Shift+拖动", "框选"],
  ["Ctrl+S", "保存草稿"],
];

/** 右侧配置：选中一个节点时编辑它；窄屏上没有选中内容时收起 */
export function Inspector() {
  const { canEdit } = useEditor();
  const definition = useDefinition();
  const { nodes, edges } = useSelection();
  const node = nodes.size === 1 && !edges.size ? definition.nodes.find((n) => nodes.has(n.id)) : undefined;
  const edge = !nodes.size && edges.size === 1 ? definition.edges.find((e) => edges.has(e.id)) : undefined;
  const count = nodes.size + edges.size;
  return (
    <aside
      aria-label="配置"
      data-workflow-inspector={node?.id ?? ""}
      className={cn("flex w-80 shrink-0 flex-col overflow-y-auto border-l border-line-chrome bg-canvas max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-10 max-lg:shadow-pop", !count && "max-lg:hidden")}
    >
      {/* fieldset 一次性禁用全部控件：只读时能看不能改 */}
      <fieldset disabled={!canEdit} className="min-w-0">
        {node ? <NodeInspector key={node.id} node={node} /> : edge ? <EdgeInspector edge={edge} /> : count ? <ManyInspector nodes={nodes.size} edges={edges.size} /> : <Nothing />}
      </fieldset>
    </aside>
  );
}

function Nothing() {
  const { canEdit } = useEditor();
  return (
    <div className="px-4 py-4 text-[13px] text-ink-3">
      <p>选中一个节点{canEdit ? "来配置它" : "查看它的配置"}。</p>
      {canEdit && (
        <dl className="mt-4 grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-2">
          {HINTS.map(([keys, what]) => (
            <div key={keys} className="contents">
              <dt>
                <kbd className="font-mono text-[12px] text-ink-2">{keys}</kbd>
              </dt>
              <dd>{what}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function ManyInspector({ nodes, edges }: { nodes: number; edges: number }) {
  const { commands } = useEditor();
  return (
    <div className="space-y-3 px-4 py-4">
      <p className="text-[14px] text-ink">
        已选中 {nodes > 0 && <span className="font-mono">{nodes}</span>}
        {nodes > 0 && " 个节点"}
        {nodes > 0 && edges > 0 && "、"}
        {edges > 0 && <span className="font-mono">{edges}</span>}
        {edges > 0 && " 条连线"}
      </p>
      <div className="flex gap-2">
        <Button disabled={!nodes} onClick={() => commands.duplicate()}>
          <Copy className="size-3.5" />
          复制一份
        </Button>
        <Button variant="danger" onClick={() => commands.remove()}>
          <Trash2 className="size-3.5" />
          删除
        </Button>
      </div>
    </div>
  );
}

function EdgeInspector({ edge }: { edge: WorkflowEdge }) {
  const { commands, issues } = useEditor();
  const definition = useDefinition();
  const title = (id: string) => {
    const n = definition.nodes.find((x) => x.id === id);
    return n ? nodeTitle(n) : id;
  };
  return (
    <div className="space-y-3 px-4 py-4 text-[13.5px]">
      <h2 className="text-[15px] font-semibold text-ink">连线</h2>
      <p className="text-ink-2">
        从「{title(edge.source)}」到「{title(edge.target)}」
      </p>
      <FieldErrors errors={issues.filter((i) => i.edgeId === edge.id).map((i) => i.message)} />
      <Button variant="danger" onClick={() => commands.remove()}>
        <Trash2 className="size-3.5" />
        删除连线
      </Button>
    </div>
  );
}

function NodeInspector({ node }: { node: WorkflowNode }) {
  const { store, canEdit, commands } = useEditor();
  const update: Update = (next, field) => store.commit(updateNode(store.definition, next), { key: `edit:${node.id}:${field}` });
  const kind = nodeKind(node.type);
  return (
    <FieldNode.Provider value={node.id}>
      <header className="flex items-start gap-2.5 border-b border-line px-4 py-3">
        <NodeIcon type={node.type} className="mt-1 size-4 shrink-0 text-ink-2" />
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold text-ink">{kind.label}</h2>
          <p className="break-all font-mono text-[12px] text-ink-3">{node.id}</p>
        </div>
        {canEdit && (
          <>
            {node.type !== "start" && (
              <IconButton title="复制一份" aria-label="复制一份" onClick={() => commands.duplicate()}>
                <Copy className="size-3.5" />
              </IconButton>
            )}
            <IconButton title="删除节点" aria-label="删除节点" onClick={() => commands.remove()}>
              <Trash2 className="size-3.5" />
            </IconButton>
          </>
        )}
      </header>
      <div className="space-y-4 px-4 py-4">
        <NodeProblems />
        <TextField field="name" label="名称" value={node.name} maxLength={200} placeholder={kind.label} onChange={(name) => update({ ...node, name }, "name")} />
        <Config node={node} update={update} />
      </div>
      <Wiring node={node} />
    </FieldNode.Provider>
  );
}

/** 没有对应输入框的问题 */
function NodeProblems() {
  const errors = [...useFieldErrors("id"), ...useFieldErrors("parentId"), ...useFieldErrors("config")];
  return <FieldErrors errors={errors} />;
}

function Config({ node, update }: { node: WorkflowNode; update: Update }) {
  switch (node.type) {
    case "start":
      return <StartConfig node={node} update={update} />;
    case "end":
      return <PairsConfig label="输出" addLabel="添加输出" prefix="output" field="config.outputs" items={node.config.outputs} onChange={(outputs) => update({ ...node, config: { outputs } }, "outputs")} />;
    case "ai":
      return <AiConfig node={node} update={update} />;
    case "condition":
      return <ConditionConfig node={node} update={update} />;
    case "transform":
      return <TransformConfig node={node} update={update} />;
    case "loop":
      return <LoopConfig node={node} update={update} />;
    case "action":
      return <ActionConfig node={node} update={update} />;
    default:
      return <p className="text-[13px] text-ink-3">这类节点暂未开放，配置会原样保留。</p>;
  }
}

function StartConfig({ node, update }: { node: NodeOf<"start">; update: Update }) {
  const { fields } = node.config;
  return (
    <ListField
      label="运行时要填写的输入"
      field="config.fields"
      items={fields}
      onChange={(next) => update({ ...node, config: { fields: next } }, "fields")}
      create={() => ({ key: freshName("input", fields.map((f) => f.key)), type: { type: "string" as const }, required: true })}
      addLabel="添加输入"
      itemLabel={(f) => `输入 ${f.key}`}
    >
      {(f, set, i) => (
        <>
          <div className="flex items-start gap-1.5">
            <TextField field={`config.fields.${i}.key`} label="变量名" hideLabel mono placeholder="变量名" className="flex-1" value={f.key} onChange={(key) => set({ ...f, key })} />
            <TypeSelect label="类型" value={f.type} onChange={(type) => set({ ...f, type })} />
          </div>
          <TextField field={`config.fields.${i}.label`} label="显示名称" hideLabel placeholder="显示名称" maxLength={200} value={f.label ?? ""} onChange={(label) => set({ ...f, label })} />
          <Checkbox label="必填" checked={f.required} className="text-[13px]" onChange={(e) => set({ ...f, required: e.target.checked })} />
        </>
      )}
    </ListField>
  );
}

/** 名称 + 表达式的列表：结束节点的输出、动作的参数 */
function PairsConfig({ label, addLabel, prefix, field, items, onChange }: { label: string; addLabel: string; prefix: string; field: string; items: readonly { key: string; value: string }[]; onChange: (items: { key: string; value: string }[]) => void }) {
  return (
    <ListField label={label} field={field} items={items} onChange={onChange} create={() => ({ key: freshName(prefix, items.map((o) => o.key)), value: "" })} addLabel={addLabel} itemLabel={(o) => `${label} ${o.key}`}>
      {(o, set, i) => (
        <>
          <TextField field={`${field}.${i}.key`} label="名称" hideLabel mono placeholder="名称" value={o.key} onChange={(key) => set({ ...o, key })} />
          <ExpressionField field={`${field}.${i}.value`} label="值" placeholder="表达式，如 nodes.ai_1.text" value={o.value} onChange={(value) => set({ ...o, value })} />
        </>
      )}
    </ListField>
  );
}

function AiConfig({ node, update }: { node: NodeOf<"ai">; update: Update }) {
  const { config } = node;
  const { output } = config;
  const set = (patch: Partial<typeof config>, field: string) => update({ ...node, config: { ...config, ...patch } }, field);
  const { agents } = useEditor();
  const agent = agents.find((a) => a.id === config.agentId);
  const models = agent?.models ?? [];
  const pickAgent = (agentId: string) => {
    // 换了助手，原来指定的模型不一定还能用
    const keep = config.modelId && agents.find((a) => a.id === agentId)?.models.includes(config.modelId);
    set({ agentId: agentId || undefined, modelId: keep ? config.modelId : undefined }, "agentId");
  };
  return (
    <>
      <SelectField
        field="config.agentId"
        label="助手"
        required
        value={config.agentId ?? ""}
        hint={agents.length ? "使用助手的模型服务、系统提示词和温度。运行时按运行身份判断能否使用。" : "你还没有可用的助手，可以在「AI 协作中心」创建，或请管理员共享。暂不支持 Hermes 助手。"}
        onChange={pickAgent}
      >
        <option value="">选择助手</option>
        {config.agentId && !agent && <option value={config.agentId}>你无权使用或已停用的助手</option>}
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </SelectField>
      <SelectField field="config.modelId" label="模型" hint="留空时使用助手的默认模型。" value={config.modelId ?? ""} onChange={(modelId) => set({ modelId: modelId || undefined }, "modelId")}>
        <option value="">{agent?.model ? `助手默认模型（${agent.model}）` : "助手默认模型"}</option>
        {config.modelId && !models.includes(config.modelId) && <option value={config.modelId}>{config.modelId}（不在助手的模型列表中）</option>}
        {models.map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </SelectField>
      <ExpressionField field="config.system" label="角色设定" template rows={3} placeholder="可不填" value={config.system ?? ""} onChange={(system) => set({ system: system || undefined }, "system")} />
      <ExpressionField field="config.prompt" label="提示词" required template rows={7} placeholder="写清楚要做什么，用 {{ 变量 }} 引用上游的结果" value={config.prompt} onChange={(prompt) => set({ prompt }, "prompt")} />
      <SelectField
        field="config.output.mode"
        label="输出"
        value={output.mode}
        onChange={(mode) => set({ output: mode === "fields" ? { mode, fields: [{ key: "field_1", type: { type: "string" } }] } : { mode: "text" } }, "output.mode")}
      >
        <option value="text">一段文字</option>
        <option value="fields">指定字段</option>
      </SelectField>
      {output.mode === "fields" && (
        <ListField
          label="输出字段"
          field="config.output.fields"
          items={output.fields}
          onChange={(fields) => set({ output: { mode: "fields", fields } }, "output.fields")}
          create={() => ({ key: freshName("field", output.fields.map((f) => f.key)), type: { type: "string" as const } })}
          addLabel="添加字段"
          itemLabel={(f) => `字段 ${f.key}`}
        >
          {(f, setField, i) => (
            <>
              <div className="flex items-start gap-1.5">
                <TextField field={`config.output.fields.${i}.key`} label="字段名" hideLabel mono placeholder="字段名" className="flex-1" value={f.key} onChange={(key) => setField({ ...f, key })} />
                <TypeSelect label="类型" value={f.type} onChange={(type) => setField({ ...f, type })} />
              </div>
              <TextField field={`config.output.fields.${i}.label`} label="含义" hideLabel placeholder="含义，会告诉模型" maxLength={200} value={f.label ?? ""} onChange={(label) => setField({ ...f, label })} />
            </>
          )}
        </ListField>
      )}
    </>
  );
}

function ConditionConfig({ node, update }: { node: NodeOf<"condition">; update: Update }) {
  const { branches } = node.config;
  const elseErrors = useFieldErrors("config.else");
  return (
    <>
      <ListField
        label="分支"
        field="config.branches"
        items={branches}
        onChange={(next) => update({ ...node, config: { branches: next } }, "branches")}
        create={() => ({ id: freshName("branch", branches.map((b) => b.id)), label: `条件 ${branches.length + 1}`, when: "" })}
        addLabel="添加分支"
        itemLabel={(b) => `分支 ${b.label || b.id}`}
      >
        {(b, set, i) => (
          <>
            <TextField field={`config.branches.${i}.label`} label="分支名称" hideLabel placeholder="分支名称" maxLength={200} value={b.label} onChange={(label) => set({ ...b, label })} />
            <ExpressionField field={`config.branches.${i}.when`} label="条件" placeholder="如 nodes.start.count > 0" value={b.when} onChange={(when) => set({ ...b, when })} />
          </>
        )}
      </ListField>
      <p className="text-xs text-ink-3">从上到下取第一个成立的分支，都不成立时走「否则」。</p>
      <FieldErrors errors={elseErrors} />
    </>
  );
}

function TransformConfig({ node, update }: { node: NodeOf<"transform">; update: Update }) {
  const { fields } = node.config;
  return (
    <ListField
      label="字段"
      field="config.fields"
      items={fields}
      onChange={(next) => update({ ...node, config: { fields: next } }, "fields")}
      create={() => ({ key: freshName("field", fields.map((f) => f.key)), type: { type: "string" as const }, value: "" })}
      addLabel="添加字段"
      itemLabel={(f) => `字段 ${f.key}`}
    >
      {(f, set, i) => (
        <>
          <div className="flex items-start gap-1.5">
            <TextField field={`config.fields.${i}.key`} label="字段名" hideLabel mono placeholder="字段名" className="flex-1" value={f.key} onChange={(key) => set({ ...f, key })} />
            <TypeSelect label="类型" value={f.type} onChange={(type) => set({ ...f, type })} />
          </div>
          <ExpressionField field={`config.fields.${i}.value`} label="值" placeholder="表达式" value={f.value} onChange={(value) => set({ ...f, value })} />
        </>
      )}
    </ListField>
  );
}

function LoopConfig({ node, update }: { node: NodeOf<"loop">; update: Update }) {
  const { config } = node;
  return (
    <>
      <SelectField
        field="config.mode"
        label="方式"
        value={config.mode}
        onChange={(mode) =>
          update({ ...node, config: mode === "while" ? { mode, continueWhen: "", maxIterations: 5, result: config.result } : { mode: "forEach", items: "", result: config.result } }, "mode")
        }
      >
        <option value="forEach">逐项处理一个列表</option>
        <option value="while">满足条件就继续</option>
      </SelectField>
      {config.mode === "forEach" ? (
        <ExpressionField field="config.items" label="列表" required placeholder="如 nodes.start.rows" value={config.items} onChange={(items) => update({ ...node, config: { ...config, items } }, "items")} />
      ) : (
        <>
          <ExpressionField
            field="config.continueWhen"
            label="继续的条件"
            required
            hint="每轮结束时判断，至少执行一轮。"
            value={config.continueWhen}
            onChange={(continueWhen) => update({ ...node, config: { ...config, continueWhen } }, "continueWhen")}
          />
          <TextField
            field="config.maxIterations"
            label="最多执行几轮"
            type="number"
            min={1}
            max={MAX_WHILE_ITERATIONS}
            value={String(config.maxIterations)}
            onChange={(v) => update({ ...node, config: { ...config, maxIterations: Math.min(MAX_WHILE_ITERATIONS, Math.max(1, Math.trunc(Number(v)) || 1)) } }, "maxIterations")}
          />
        </>
      )}
      <ExpressionField field="config.result" label="每轮的结果" hint="可以引用循环体里的节点，循环结束后供后面的节点使用。" value={config.result} onChange={(result) => update({ ...node, config: { ...config, result } }, "result")} />
    </>
  );
}

function ActionConfig({ node, update }: { node: NodeOf<"action">; update: Update }) {
  const { actions } = useEditor();
  const { actionKey, args } = node.config;
  const chosen = actions.find((a) => a.key === actionKey);
  const set = (config: Partial<typeof node.config>, field: string) => update({ ...node, config: { ...node.config, ...config } }, field);
  /** 必填参数先占位，没填时能定位到输入框；换动作时保留同名参数 */
  const pick = (key: string) => {
    const params = actions.find((a) => a.key === key)?.params ?? [];
    set({ actionKey: key, args: params.flatMap((p) => args.find((a) => a.key === p.key) ?? (p.required ? [{ key: p.key, value: "" }] : [])) }, "actionKey");
  };
  /** 选填参数清空就是不传 */
  const setArg = (key: string, value: string, required: boolean) => {
    const at = args.findIndex((a) => a.key === key);
    const next = at < 0 ? [...args, { key, value }] : args.map((a, i) => (i === at ? { ...a, value } : a));
    set({ args: value || required ? next : args.filter((a) => a.key !== key) }, `args.${key}`);
  };
  const unknown = args.filter((a) => !chosen?.params.some((p) => p.key === a.key));
  return (
    <>
      <SelectField field="config.actionKey" label="动作" required value={actionKey} hint={chosen?.description} onChange={pick}>
        <option value="">选择动作</option>
        {actionKey && !chosen && <option value={actionKey}>{actionKey}（不可用）</option>}
        {actions.map((a) => (
          <option key={a.key} value={a.key}>
            {a.label}
          </option>
        ))}
      </SelectField>
      {chosen?.params.map((p) => {
        const i = args.findIndex((a) => a.key === p.key);
        return (
          <ExpressionField
            key={p.key}
            field={i < 0 ? `config.args.${p.key}` : `config.args.${i}.value`}
            label={p.key}
            required={p.required}
            hint={[typeName(typeOfDecl(p.type)), p.description].filter(Boolean).join(" · ")}
            placeholder={p.type.type === "string" ? '如 "本周"' : "表达式"}
            value={args[i]?.value ?? ""}
            onChange={(value) => setArg(p.key, value, p.required)}
          />
        );
      })}
      {chosen && !chosen.params.length && <p className="text-[13px] text-ink-3">这个动作不需要参数。</p>}
      {unknown.length > 0 && (
        <div className="space-y-1.5" data-unknown-args>
          <Label>{chosen ? "动作没有的参数" : "参数"}</Label>
          {unknown.map((a) => (
            <div key={a.key} className="flex items-center gap-1 text-[13px] text-ink-2">
              <span className="min-w-0 flex-1 break-all font-mono text-[12.5px]">
                {a.key} = {a.value}
              </span>
              <IconButton title={`移除 ${a.key}`} aria-label={`移除参数 ${a.key}`} onClick={() => set({ args: args.filter((x) => x !== a) }, "args")}>
                <X className="size-3.5" />
              </IconButton>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** 连线与所在循环：不用鼠标也能完成拖线和拖进循环 */
function Wiring({ node }: { node: WorkflowNode }) {
  const { store, canEdit } = useEditor();
  const definition = useDefinition();
  const names = new Map(definition.nodes.map((n) => [n.id, nodeTitle(n)]));
  const loops = definition.nodes.filter((n) => n.type === "loop" && !placeProblem(definition, node, n.id));
  const before = definition.edges.filter((e) => e.target === node.id).map((e) => names.get(e.source) ?? e.source);
  return (
    <div className="space-y-4 border-t border-line px-4 py-4">
      {(loops.length > 0 || node.parentId) && (
        <label className="block">
          <Label>所在循环</Label>
          <Select value={node.parentId ?? ""} onChange={(e) => store.commit(setParent(store.definition, [node.id], e.target.value || null).def)}>
            <option value="">不在循环里</option>
            {loops.map((l) => (
              <option key={l.id} value={l.id}>
                {nodeTitle(l)}
              </option>
            ))}
          </Select>
          <span className="mt-1 block text-xs text-ink-3">移动后，跨循环的连线会断开。</span>
        </label>
      )}
      {node.type !== "start" && (
        <div>
          <Label>上一步</Label>
          <p className="break-words text-[13px] text-ink-2">{before.join("、") || "没有连入的节点"}</p>
        </div>
      )}
      {node.type !== "end" &&
        nextSteps(definition, node).map(({ outlet, label, edges }) => {
          const title = label ? `「${label}」的下一步` : "下一步";
          const targets = canEdit ? definition.nodes.filter((n) => !connectProblem(definition, { source: node.id, sourceHandle: outlet, target: n.id })) : [];
          return (
            <div key={outlet ?? ""}>
              <Label>{title}</Label>
              <ul>
                {edges.map((e) => (
                  <li key={e.id} className="flex items-center gap-1 text-[13px] text-ink-2">
                    <span className="min-w-0 flex-1 truncate">{names.get(e.target) ?? e.target}</span>
                    {canEdit && (
                      <IconButton title="断开" aria-label={`断开到 ${names.get(e.target) ?? e.target} 的连线`} onClick={() => store.commit(removeElements(store.definition, [], [e.id]))}>
                        <X className="size-3.5" />
                      </IconButton>
                    )}
                  </li>
                ))}
              </ul>
              {!edges.length && !targets.length && <p className="text-[13px] text-ink-3">{canEdit ? "没有可以连接的节点" : "没有连线"}</p>}
              {targets.length > 0 && (
                <Select
                  aria-label={`添加${title}`}
                  className={edges.length ? "mt-1.5" : undefined}
                  value=""
                  onChange={(e) => store.commit(connect(store.definition, { source: node.id, sourceHandle: outlet, target: e.target.value }))}
                >
                  <option value="">连到…</option>
                  {targets.map((n) => (
                    <option key={n.id} value={n.id}>
                      {nodeTitle(n)}（{n.id}）
                    </option>
                  ))}
                </Select>
              )}
            </div>
          );
        })}
    </div>
  );
}
