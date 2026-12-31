"use client";

import { DATABASE_ACCESS_LABELS, DATABASE_KIND_LABELS } from "@/lib/workflow/connect/databases-shared";
import { DELAY_UNITS, MAX_DELAY_DAYS, MAX_DELAY_MS, type DelayUnit } from "@/lib/workflow/core/delay";
import { DEFAULT_TIME_ZONE } from "@/lib/workflow/core/expression/date";
import { typeName, typeOfDecl } from "@/lib/workflow/core/expression/value-type";
import type { TypeDecl, WorkflowNode, WorkflowNodeType } from "@/lib/workflow/core/types";
import type { ParamControl } from "@/lib/workflow/editor/param-fields";
import { JS_MEMORY_MB, JS_NODE_NOTES, JS_TIMEOUT_MS, MAX_JS_CODE_LENGTH } from "@/lib/workflow/js-node-shared";
import { MAX_STATEMENT_LENGTH, SQL_ROWS, SQL_TIMEOUT_MS } from "@/lib/workflow/sql-node-shared";
import { useEditor } from "./context";
import { CodeField, PairsField, SelectField } from "./fields";
import { FixedControl } from "./param-form/fixed-control";
import { EXPRESSION_ONLY, ParamForm, ParamInput, TEXT_EXAMPLE, argsFor, type ParamItem } from "./param-form/param-form";

type ConfigOf<T extends WorkflowNodeType> = Extract<WorkflowNode, { type: T }>["config"];
/** field 决定撤销时哪些输入并为一步 */
type Props<T extends WorkflowNodeType> = { config: ConfigOf<T>; onChange: (config: ConfigOf<T>, field: string) => void };

/** 只写入完整的整数；输入到一半时保持原值 */
function IntegerField({ field, label, hint, value, min, max, onChange }: { field: string; label: string; hint?: string; value: number; min: number; max: number; onChange: (value: number) => void }) {
  return <FixedControl control={{ kind: "number", integer: true, min, max }} field={field} label={label} required hint={hint} value={String(value)} onChange={(next) => next && onChange(Number(next))} />;
}

export function JsConfig({ config, onChange }: Props<"js">) {
  const set = (patch: Partial<typeof config>, field: string) => onChange({ ...config, ...patch }, field);
  return (
    <>
      <PairsField label="输入" addLabel="添加输入" prefix="input" field="config.inputs" items={config.inputs} onChange={(inputs) => set({ inputs }, "inputs")} />
      <CodeField field="config.code" label="脚本" required maxLength={MAX_JS_CODE_LENGTH} hint="要有 main(input) 函数，上面的输入是 input 的各个字段，返回值就是这一步的输出。" value={config.code} onChange={(code) => set({ code }, "code")} />
      <ul className="list-disc space-y-1 pl-4 text-xs text-ink-3">
        {JS_NODE_NOTES.map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
      <IntegerField field="config.timeoutMs" label="超时（毫秒）" {...JS_TIMEOUT_MS} value={config.timeoutMs} onChange={(timeoutMs) => set({ timeoutMs }, "timeoutMs")} />
      <IntegerField field="config.memoryMb" label="内存（MB）" {...JS_MEMORY_MB} value={config.memoryMb} onChange={(memoryMb) => set({ memoryMb }, "memoryMb")} />
    </>
  );
}

export function SqlConfig({ config, onChange }: Props<"sql">) {
  const { canUseSql, databases, oaTables } = useEditor().options;
  const { statement, params, maxRows, timeoutMs } = config;
  const query = { statement, params, maxRows, timeoutMs };
  const set = (patch: Partial<typeof query>, field: string) => onChange({ ...config, ...patch }, field);
  const database = config.source === "external" ? databases.find((d) => d.id === config.databaseId) : undefined;
  return (
    <>
      {!canUseSql && <p className="text-[13px] text-ink-2">含有 SQL 节点的流程需要 workflow:manage 权限才能保存、试运行和发布，你没有这项权限。</p>}
      <SelectField
        field="config.source"
        label="数据来源"
        value={config.source}
        hint={config.source === "oa" ? "只读。只能看到运行身份有权限看的数据，单张表可见的数据超过 10 万行时不能查询。" : "使用管理员登记的数据库，凭据不会出现在流程里。"}
        onChange={(source) => onChange(source === "external" ? { source, databaseId: null, ...query } : { source: "oa", ...query }, "source")}
      >
        <option value="oa">OA 数据</option>
        <option value="external">外部数据库</option>
      </SelectField>
      {config.source === "external" && (
        <SelectField
          field="config.databaseId"
          label="外部数据库"
          required
          value={config.databaseId ?? ""}
          hint={
            database
              ? database.accessMode === "READ_WRITE"
                ? "可以写入：试运行只检查语句，不会执行；发布审批时列出全文，通过后自动执行。"
                : "只能查询：试运行也会真实查询。"
              : databases.length
                ? undefined
                : "还没有可用的外部数据库，请管理员在「系统设置 → 工作流」登记并启用。"
          }
          onChange={(id) => onChange({ ...config, databaseId: id || null }, "databaseId")}
        >
          <option value="">选择数据库</option>
          {config.databaseId && !database && <option value={config.databaseId}>原来的数据库（已停用、删除或无权查看）</option>}
          {databases.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}（{DATABASE_KIND_LABELS[d.kind]}，{DATABASE_ACCESS_LABELS[d.accessMode]}）
            </option>
          ))}
        </SelectField>
      )}
      <CodeField
        field="config.statement"
        label="SQL 语句"
        required
        maxLength={MAX_STATEMENT_LENGTH}
        placeholder={config.source === "oa" ? "SELECT status, count(*) AS total\nFROM oa_task\nGROUP BY status" : "SELECT id, amount\nFROM orders\nWHERE created_at >= :since"}
        hint="只能写一条语句。变量写成 :参数名，在下面给出值，不能用 {{ }} 拼接。"
        value={statement}
        onChange={(next) => set({ statement: next }, "statement")}
      />
      {config.source === "oa" && oaTables.length > 0 && (
        <details className="text-[13px] text-ink-2">
          <summary className="cursor-pointer text-ink-3">可以查询的表</summary>
          <dl className="mt-1.5 space-y-2">
            {oaTables.map((t) => (
              <div key={t.name}>
                <dt>
                  <span className="font-mono text-[12.5px] text-ink">{t.name}</span> {t.label}
                </dt>
                <dd className="break-words font-mono text-[12px] text-ink-3">{t.columns.join(", ")}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      <PairsField label="参数" addLabel="添加参数" prefix="param" field="config.params" items={params} onChange={(next) => set({ params: next }, "params")} />
      <IntegerField field="config.maxRows" label="最多返回几行" {...SQL_ROWS} value={maxRows} onChange={(next) => set({ maxRows: next }, "maxRows")} />
      <IntegerField field="config.timeoutMs" label="超时（毫秒）" {...SQL_TIMEOUT_MS} value={timeoutMs} onChange={(next) => set({ timeoutMs: next }, "timeoutMs")} />
    </>
  );
}

const UNTIL: ParamItem = { key: "until", label: "等到", required: true, hint: `按 ${DEFAULT_TIME_ZONE} 时间，最长 ${MAX_DELAY_DAYS} 天。时刻已经过去时这一步失败。`, control: { kind: "date", time: true } };

export function DelayConfig({ config, onChange }: Props<"delay">) {
  return (
    <>
      <SelectField field="config.mode" label="方式" value={config.mode} hint="等待期间不占运行名额。试运行不会真的等。" onChange={(mode) => onChange(mode === "until" ? { mode, until: "" } : { mode: "duration", amount: 1, unit: "hour" }, "mode")}>
        <option value="duration">等一段时间</option>
        <option value="until">等到某个时刻</option>
      </SelectField>
      {config.mode === "duration" ? (
        <>
          <IntegerField field="config.amount" label="等多久" hint={`最长 ${MAX_DELAY_DAYS} 天`} min={1} max={MAX_DELAY_MS / DELAY_UNITS[config.unit].ms} value={config.amount} onChange={(amount) => onChange({ ...config, amount }, "amount")} />
          <SelectField field="config.unit" label="单位" value={config.unit} onChange={(unit) => onChange({ ...config, unit: unit as DelayUnit }, "unit")}>
            {Object.entries(DELAY_UNITS).map(([unit, { label }]) => (
              <option key={unit} value={unit}>
                {label}
              </option>
            ))}
          </SelectField>
        </>
      ) : (
        <ParamInput param={UNTIL} field="config.until" value={config.until} onChange={(until) => onChange({ mode: "until", until }, "until")} />
      )}
    </>
  );
}

function controlOf({ type }: TypeDecl): ParamControl {
  switch (type) {
    case "string":
      return { kind: "text", multiline: false };
    case "number":
      return { kind: "number", integer: false };
    case "boolean":
      return { kind: "switch" };
    default:
      return EXPRESSION_ONLY;
  }
}

export function SubflowConfig({ config, onChange }: Props<"subflow">) {
  const { workflowId: current, options } = useEditor();
  const { workflowId = "", args } = config;
  // 不能把自己当作子流程；间接的循环在保存时检查
  const choices = options.subflows.filter((s) => s.id !== current);
  const chosen = choices.find((s) => s.id === workflowId);
  const paramsOf = (id: string): ParamItem[] | null =>
    choices.find((s) => s.id === id)?.fields.map((f) => ({ key: f.key, label: f.label ?? f.key, required: f.required, typeHint: typeName(typeOfDecl(f.type)), placeholder: f.type.type === "string" ? TEXT_EXAMPLE : undefined, control: controlOf(f.type) })) ?? null;
  return (
    <>
      <SelectField
        field="config.workflowId"
        label="子流程"
        required
        value={workflowId}
        hint={
          chosen ? (
            <>
              当前版本 <span className="font-mono">v{chosen.version}</span>，发布时锁定。以这个流程的运行身份执行，最多嵌套 3 层。
            </>
          ) : choices.length ? (
            "只列出已发布、已启用并且你能运行的流程。"
          ) : (
            "没有可用的流程：须已发布、已启用，并且你能运行它。"
          )
        }
        onChange={(id) => onChange({ workflowId: id || undefined, args: argsFor(paramsOf(id) ?? [], args) }, "workflowId")}
      >
        <option value="">选择流程</option>
        {workflowId && !chosen && <option value={workflowId}>原来的流程（已停用、归档或你无权运行）</option>}
        {choices.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </SelectField>
      <ParamForm args={args} params={paramsOf(workflowId)} onChange={(next, field) => onChange({ ...config, args: next }, field)} />
    </>
  );
}
