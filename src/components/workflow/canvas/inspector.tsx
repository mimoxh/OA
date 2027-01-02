"use client";

import Link from "next/link";
import { ArrowUpRight, Copy, Trash2, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Checkbox, Label, Select } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { botSettingsHref } from "@/lib/bots/settings-shared";
import { aiModeOf, switchAiMode, type AiMode } from "@/lib/workflow/core/ai-mode";
import { ACTION_MODULE_META, moduleIssues, moduleOfAction } from "@/lib/workflow/core/action-modules";
import { typeName, typeOfDecl } from "@/lib/workflow/core/expression/value-type";
import { MAX_APPROVAL_TIMEOUT_HOURS, MAX_WHILE_ITERATIONS } from "@/lib/workflow/core/limits";
import type { WorkflowEdge, WorkflowNode, WorkflowNodeType } from "@/lib/workflow/core/types";
import { nodeKindOf, nodeTitle } from "@/lib/workflow/editor/node-catalog";
import { connect, connectProblem, nextSteps, placeProblem, removeElements, setParent, updateNode, upgradeActionNode } from "@/lib/workflow/editor/operations";
import { approvalParamFields } from "@/lib/workflow/editor/param-fields";
import { actionHandling } from "@/lib/workflow/publish-shared";
import { SKILL_KIND_LABELS } from "@/lib/workflow/connect/skills-shared";
import { NodeTile } from "../node-icon";
import { ActionField, RiskBadges } from "./action-picker";
import { AiTuningFields } from "./ai-tuning-fields";
import { DelayConfig, JsConfig, SqlConfig, SubflowConfig } from "./code-flow-fields";
import { useDefinition, useEditor, useSelection } from "./context";
import { ExpressionField, FieldErrors, FieldNode, ListField, PairsField, SelectField, TextField, TypeSelect, freshName, useFieldErrors } from "./fields";
import { HttpBranchFields } from "./http-branch-fields";
import { FixedControl } from "./param-form/fixed-control";
import { EXPRESSION_ONLY, ParamForm, TEXT_EXAMPLE, argsFor, paramItem, type ParamItem } from "./param-form/param-form";
import { SkillRevisionBadge } from "./skill-revision-badge";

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
      className={cn("oa-wf-side relative flex w-80 shrink-0 flex-col overflow-y-auto border-l border-line-chrome max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-10 max-lg:shadow-pop", !count && "max-lg:hidden")}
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
  const kind = nodeKindOf(node);
  return (
    <FieldNode.Provider value={node.id}>
      <header className="flex items-start gap-2.5 border-b border-line px-4 py-3" data-module={kind.module}>
        <NodeTile kind={kind} className="mt-1" />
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
        {node.type === "action" && !node.config.module && <LegacyAction node={node} />}
        <NodeProblems />
        <TextField field="name" label="名称" value={node.name} maxLength={200} placeholder={kind.label} onChange={(name) => update({ ...node, name }, "name")} />
        <Config node={node} update={update} />
        <BranchFailure node={node} update={update} />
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
      return <PairsField label="输出" addLabel="添加输出" prefix="output" field="config.outputs" items={node.config.outputs} onChange={(outputs) => update({ ...node, config: { outputs } }, "outputs")} />;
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
    case "http":
      return <HttpConfig node={node} update={update} />;
    case "mcp":
      return <McpConfig node={node} update={update} />;
    case "skill":
      return <SkillConfig node={node} update={update} />;
    case "approval":
      return <ApprovalConfig node={node} update={update} />;
    case "js":
      return <JsConfig config={node.config} onChange={(config, field) => update({ ...node, config }, field)} />;
    case "sql":
      return <SqlConfig config={node.config} onChange={(config, field) => update({ ...node, config }, field)} />;
    case "delay":
      return <DelayConfig config={node.config} onChange={(config, field) => update({ ...node, config }, field)} />;
    case "subflow":
      return <SubflowConfig config={node.config} onChange={(config, field) => update({ ...node, config }, field)} />;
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

function AiConfig({ node, update }: { node: NodeOf<"ai">; update: Update }) {
  const { config } = node;
  const { output } = config;
  const set = (patch: Partial<typeof config>, field: string) => update({ ...node, config: { ...config, ...patch } }, field);
  const { agents, providers } = useEditor().options;
  const mode = aiModeOf(config);
  const agent = agents.find((a) => a.id === config.agentId);
  const provider = providers.find((p) => p.id === config.providerId);
  const source = mode === "direct" ? provider : agent;
  const owner = mode === "direct" ? "服务" : "助手";
  const models = source?.models ?? [];
  // 换了助手或服务，原来指定的模型不一定还能用
  const keepModel = (next: { models: string[] } | undefined) => (config.modelId && next?.models.includes(config.modelId) ? config.modelId : undefined);
  return (
    <>
      <SelectField
        field="config.mode"
        label="模型来源"
        value={mode}
        hint={mode === "direct" ? "只发送这里填写的内容，不带任何助手的提示词和温度。" : "使用助手的模型服务、系统提示词和温度。"}
        onChange={(next) => update({ ...node, config: switchAiMode(config, next as AiMode) }, "mode")}
      >
        <option value="agent">复用内置助手</option>
        <option value="direct">直选模型服务</option>
      </SelectField>
      {mode === "direct" ? (
        <SelectField
          field="config.providerId"
          label="模型服务"
          required
          value={config.providerId ?? ""}
          hint={providers.length ? "运行时按运行身份判断能否使用。" : "没有可用的模型服务，请联系管理员添加。暂不支持 Hermes 服务。"}
          onChange={(id) => set({ providerId: id || undefined, modelId: keepModel(providers.find((p) => p.id === id)) }, "providerId")}
        >
          <option value="">选择模型服务</option>
          {config.providerId && !provider && <option value={config.providerId}>你无权使用或已停用的模型服务</option>}
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </SelectField>
      ) : (
        <SelectField
          field="config.agentId"
          label="助手"
          required
          value={config.agentId ?? ""}
          hint={
            agents.length ? (
              "运行时按运行身份判断能否使用。"
            ) : (
              <>
                你还没有可用的助手，可以在
                <Link href={botSettingsHref({ kind: "ai", create: "ai" })} target="_blank" className="text-ink underline underline-offset-2">
                  我的机器人
                </Link>
                创建，或请管理员共享。暂不支持 Hermes 助手。
              </>
            )
          }
          onChange={(id) => set({ agentId: id || undefined, modelId: keepModel(agents.find((a) => a.id === id)) }, "agentId")}
        >
          <option value="">选择助手</option>
          {config.agentId && !agent && <option value={config.agentId}>你无权使用或已停用的助手</option>}
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </SelectField>
      )}
      <SelectField field="config.modelId" label="模型" hint={`留空时使用${owner}的默认模型。`} value={config.modelId ?? ""} onChange={(modelId) => set({ modelId: modelId || undefined }, "modelId")}>
        <option value="">{source?.model ? `${owner}默认模型（${source.model}）` : `${owner}默认模型`}</option>
        {config.modelId && !models.includes(config.modelId) && <option value={config.modelId}>{config.modelId}（不在{owner}的模型列表中）</option>}
        {models.map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </SelectField>
      <ExpressionField field="config.system" label="角色设定" template rows={3} placeholder="可不填" hint="不能引用 MCP、外部数据库或子流程返回的内容，经其他节点转手的也不行：外部内容可能夹带指令。" value={config.system ?? ""} onChange={(system) => set({ system: system || undefined }, "system")} />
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
      <AiTuningFields config={config} model={config.modelId ?? source?.model ?? null} onChange={set} />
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

/** 旧版「OA 动作」节点的说明与升级。只读成员只看说明 */
function LegacyAction({ node }: { node: NodeOf<"action"> }) {
  const { store, canEdit } = useEditor();
  const owner = moduleOfAction(node.config.actionKey);
  const label = owner && ACTION_MODULE_META[owner].label;
  return (
    <section aria-label="旧版节点" className="space-y-2 border-b border-line pb-4 text-[13px] text-ink-2">
      <p>旧版通用节点，可以继续编辑和运行。{label && `当前动作属于「${label}」。`}</p>
      {canEdit &&
        (owner ? (
          <>
            <p className="text-ink-3">升级只改这份草稿，编号、参数和连线不变，已发布的版本不受影响。</p>
            <Button data-upgrade-node={owner} onClick={() => store.commit(upgradeActionNode(store.definition, node.id))}>
              <ArrowUpRight className="size-3.5" />
              升级为「{label}」节点
            </Button>
          </>
        ) : (
          <p className="text-ink-3">选择动作后可以升级为对应的业务节点。</p>
        ))}
    </section>
  );
}

function ActionConfig({ node, update }: { node: NodeOf<"action">; update: Update }) {
  const { actions } = useEditor().options;
  const { actionKey, args } = node.config;
  const chosen = actions.find((a) => a.key === actionKey);
  const set = (config: Partial<typeof node.config>, field: string) => update({ ...node, config: { ...node.config, ...config } }, field);
  const paramsOf = (key: string): ParamItem[] | null =>
    actions.find((a) => a.key === key)?.fields.map(paramItem) ?? null;
  return (
    <>
      <ActionField
        actions={actions}
        module={node.config.module}
        value={actionKey}
        problem={moduleIssues({ nodes: [node] })[0]?.message ?? null}
        onChange={(key) => set({ actionKey: key, args: argsFor(paramsOf(key) ?? [], args) }, "actionKey")}
      />
      {chosen && chosen.risks.length > 0 && (
        <div data-action-risks={chosen.risks.join()}>
          <Label>风险等级</Label>
          <RiskBadges risks={chosen.risks} />
          <p className="mt-1 text-xs text-ink-3">定时与事件触发时：{actionHandling(chosen.key)}。取消或 7 天内没有处理，走「未通过」。</p>
        </div>
      )}
      <ParamForm args={args} params={paramsOf(actionKey)} onChange={(next, field) => set({ args: next }, field)} />
    </>
  );
}

function HttpConfig({ node, update }: { node: NodeOf<"http">; update: Update }) {
  const { connections } = useEditor().options;
  const { config } = node;
  const { connectionId = "", method, headers } = config;
  const connection = connections.find((c) => c.id === connectionId);
  const set = (patch: Partial<typeof config>, field: string) => update({ ...node, config: { ...config, ...patch } }, field);
  const pick = (id: string) => {
    const allowed = connections.find((c) => c.id === id)?.methods ?? [];
    set({ connectionId: id || undefined, ...(allowed.length && !allowed.includes(method) ? methodPatch(allowed[0]) : {}) }, "connectionId");
  };
  /** GET 不能带请求体 */
  const methodPatch = (next: typeof method) => ({ method: next, ...(next === "GET" ? { body: "" } : {}) });
  const methods = connection?.methods ?? [];
  return (
    <>
      <SelectField
        field="config.connectionId"
        label="HTTP 连接"
        required
        value={connectionId}
        hint={connection ? <span className="break-all font-mono">{connection.baseUrl}</span> : connections.length ? "地址与凭据来自管理员登记的连接。" : "还没有可用的连接，请管理员在「系统设置 → 工作流」登记并启用。"}
        onChange={pick}
      >
        <option value="">选择连接</option>
        {connectionId && !connection && <option value={connectionId}>原来的连接（已停用或删除）</option>}
        {connections.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </SelectField>
      <SelectField field="config.method" label="方法" value={method} hint={method === "GET" ? undefined : "有副作用：发布审批时逐项列出，通过后自动调用。"} onChange={(next) => set(methodPatch(next as typeof method), "method")}>
        {!methods.includes(method) && <option value={method}>{method}</option>}
        {methods.map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </SelectField>
      <ExpressionField field="config.url" label="路径" required template placeholder="/tickets/{{ nodes.start.id }}" hint="以 / 开头，相对连接的地址。" value={config.url} onChange={(url) => set({ url }, "url")} />
      <ListField label="请求头" field="config.headers" items={headers} onChange={(next) => set({ headers: next }, "headers")} create={() => ({ key: "", value: "" })} addLabel="添加请求头" itemLabel={(h, i) => `请求头 ${h.key || i + 1}`}>
        {(h, setHeader, i) => (
          <>
            <TextField field={`config.headers.${i}.key`} label="名称" hideLabel mono placeholder="X-Source" value={h.key} onChange={(key) => setHeader({ ...h, key })} />
            <ExpressionField field={`config.headers.${i}.value`} label="值" template placeholder="值" value={h.value} onChange={(value) => setHeader({ ...h, value })} />
          </>
        )}
      </ListField>
      <p className="text-xs text-ink-3">不要在请求头里填写凭据，凭据配置在 HTTP 连接里。</p>
      {method !== "GET" && (
        <ExpressionField field="config.body" label="请求体" template rows={5} placeholder={'{"title": {{ json(nodes.start.title) }}}'} hint="JSON 里插入文字用 json()，会自动加引号并转义。" value={config.body} onChange={(body) => set({ body }, "body")} />
      )}
      <HttpBranchFields config={config} onChange={set} />
    </>
  );
}

function McpConfig({ node, update }: { node: NodeOf<"mcp">; update: Update }) {
  const { tools } = useEditor().options;
  const { serverId, toolName, args } = node.config;
  const servers = [...new Map(tools.map((t) => [t.serverId, t.serverName]))];
  const own = tools.filter((t) => t.serverId === serverId);
  const tool = own.find((t) => t.name === toolName);
  const set = (config: Partial<typeof node.config>, field: string) => update({ ...node, config: { ...node.config, ...config } }, field);
  const paramsOf = (name: string): ParamItem[] | null => own.find((t) => t.name === name)?.fields.map(paramItem) ?? null;
  return (
    <>
      <SelectField field="config.serverId" label="MCP Server" required value={serverId} hint={servers.length ? undefined : "还没有可用的工具，请管理员在「系统设置 → 工作流」登记 Server 并启用工具。"} onChange={(id) => set({ serverId: id, toolName: "", args: [] }, "serverId")}>
        <option value="">选择 Server</option>
        {serverId && !servers.some(([id]) => id === serverId) && <option value={serverId}>原来的 Server（已停用或删除）</option>}
        {servers.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </SelectField>
      <SelectField
        field="config.toolName"
        label="工具"
        required
        value={toolName}
        hint={tool ? (tool.effect === "READ" ? "只读：试运行也会真实调用。" : "会修改数据：试运行只模拟；发布审批时逐项列出，通过后自动调用。") : "只列出管理员已启用的工具。"}
        onChange={(name) => set({ toolName: name, args: argsFor(paramsOf(name) ?? [], args) }, "toolName")}
      >
        <option value="">选择工具</option>
        {toolName && !tool && <option value={toolName}>{toolName}（已停用或删除）</option>}
        {own.map((t) => (
          <option key={t.name} value={t.name}>
            {t.name}
          </option>
        ))}
      </SelectField>
      <ParamForm args={args} params={paramsOf(toolName)} onChange={(next, field) => set({ args: next }, field)} />
    </>
  );
}

function SkillConfig({ node, update }: { node: NodeOf<"skill">; update: Update }) {
  const { skills } = useEditor().options;
  const { skillId, args } = node.config;
  const skill = skills.find((s) => s.id === skillId);
  const set = (config: Partial<typeof node.config>, field: string) => update({ ...node, config: { ...node.config, ...config } }, field);
  const paramsOf = (id: string): ParamItem[] | null => skills.find((s) => s.id === id)?.params.map((p) => ({ key: p.key, label: p.label?.trim() || p.key, required: p.required, typeHint: typeName(typeOfDecl(p.type)), placeholder: p.type.type === "string" ? TEXT_EXAMPLE : undefined, control: EXPRESSION_ONLY })) ?? null;
  return (
    <>
      <SelectField
        field="config.skillId"
        label="Skill"
        required
        value={skillId}
        hint={skill ? [SKILL_KIND_LABELS[skill.kind], skill.description].filter(Boolean).join(" · ") : skills.length ? "发布时固定为当时的最新修订。" : "还没有可用的 Skill，请管理员在「系统设置 → 工作流」添加。"}
        onChange={(id) => set({ skillId: id, args: argsFor(paramsOf(id) ?? [], args) }, "skillId")}
      >
        <option value="">选择 Skill</option>
        {skillId && !skill && <option value={skillId}>原来的 Skill（已停用或删除）</option>}
        {skills.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </SelectField>
      <SkillRevisionBadge node={node} />
      <ParamForm args={args} params={paramsOf(skillId)} onChange={(next, field) => set({ args: next }, field)} />
    </>
  );
}

const TIMEOUT_HOURS = { kind: "number", integer: true, min: 1, max: MAX_APPROVAL_TIMEOUT_HOURS } as const;
const DEFAULT_TIMEOUT_HOURS = 24;

function ApprovalConfig({ node, update }: { node: NodeOf<"approval">; update: Update }) {
  const { approvalFlows } = useEditor().options;
  const { flowKey, title, args, timeoutHours, onTimeout, trialResult } = node.config;
  const flow = approvalFlows.find((f) => f.key === flowKey);
  const set = (config: Partial<typeof node.config>, field: string) => update({ ...node, config: { ...node.config, ...config } }, field);
  const paramsOf = (key: string): ParamItem[] | null => {
    const found = approvalFlows.find((f) => f.key === key);
    return found ? approvalParamFields(found.fields).map(paramItem) : null;
  };
  const setOnTimeout = (next: NonNullable<typeof onTimeout> | "") =>
    set(next ? { onTimeout: next, timeoutHours: timeoutHours ?? DEFAULT_TIMEOUT_HOURS } : { onTimeout: undefined, timeoutHours: undefined, ...(trialResult === "timeout" ? { trialResult: undefined } : {}) }, "onTimeout");
  return (
    <>
      <SelectField field="config.flowKey" label="审批流程" required value={flowKey} hint="以运行身份为申请人发起。不触发业务记账：通过后只继续流程，不会记账或改动业务单据。" onChange={(key) => set({ flowKey: key, args: argsFor(paramsOf(key) ?? [], args) }, "flowKey")}>
        <option value="">选择审批流程</option>
        {flowKey && !flow && <option value={flowKey}>{flowKey}（不可用）</option>}
        {approvalFlows.map((f) => (
          <option key={f.key} value={f.key}>
            {f.name}
          </option>
        ))}
      </SelectField>
      <ExpressionField field="config.title" label="审批标题" required template placeholder="如 确认 {{ nodes.start.topic }}" value={title} onChange={(next) => set({ title: next }, "title")} />
      <ParamForm args={args} params={paramsOf(flowKey)} onChange={(next, field) => set({ args: next }, field)} />
      <SelectField field="config.onTimeout" label="一直没人处理时" value={onTimeout ?? (timeoutHours === undefined ? "" : "unset")} hint={onTimeout ? "到期后审批单自动撤回，审批人不能再处理。" : "流程停在这一步，直到有人处理。"} onChange={(next) => setOnTimeout(next as NonNullable<typeof onTimeout> | "")}>
        <option value="">一直等</option>
        {onTimeout === undefined && timeoutHours !== undefined && <option value="unset">请选择</option>}
        <option value="timeout">到期走「超时」出口</option>
        <option value="reject">到期按驳回处理</option>
        <option value="fail">到期让这一步失败</option>
      </SelectField>
      {(onTimeout || timeoutHours !== undefined) && (
        <FixedControl control={TIMEOUT_HOURS} field="config.timeoutHours" label="等待几小时" required hint="从发起审批算起，最长 30 天" value={String(timeoutHours ?? "")} onChange={(next) => Number(next) > 0 && set({ timeoutHours: Number(next) }, "timeoutHours")} />
      )}
      <SelectField field="config.trialResult" label="试运行时模拟" value={trialResult ?? "approved"} hint="试运行不会真的发起审批，也不通知任何人。只影响试运行。" onChange={(next) => set({ trialResult: next === "approved" ? undefined : (next as typeof trialResult) }, "trialResult")}>
        <option value="approved">审批通过</option>
        <option value="rejected">审批驳回</option>
        {(onTimeout || trialResult === "timeout") && <option value="timeout">等待超时</option>}
      </SelectField>
    </>
  );
}

/** 有多条连入的汇聚节点才需要选；已经设过的即使断开了连线也要能看到 */
function BranchFailure({ node, update }: { node: WorkflowNode; update: Update }) {
  const definition = useDefinition();
  if (definition.edges.filter((e) => e.target === node.id).length < 2 && !node.onBranchFailure) return null;
  const { onBranchFailure = "stop", ...rest } = node;
  return (
    <SelectField
      field="onBranchFailure"
      label="连入的分支失败时"
      value={onBranchFailure}
      hint={onBranchFailure === "continue" ? "等其他分支走完，用成功的分支继续；全部失败才终止。引用可能失败的节点要用 default() 给出备用值。" : "任何一个分支失败，整个运行就失败。"}
      onChange={(next) => update(next === "continue" ? { ...rest, onBranchFailure: next } : rest, "onBranchFailure")}
    >
      <option value="stop">终止运行</option>
      <option value="continue">用其他分支继续</option>
    </SelectField>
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
        nextSteps(definition, node).map(({ id: outlet, label, edges }) => {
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
