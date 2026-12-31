"use client";

import { createContext, useContext, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Braces, Plus, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { Input, Label, Select, Textarea } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import { typeName } from "@/lib/workflow/core/expression/value-type";
import type { TypeDecl } from "@/lib/workflow/core/types";
import { availableReferences } from "@/lib/workflow/core/validate";
import { nodeTitle } from "@/lib/workflow/editor/node-catalog";
import { referenceText } from "@/lib/workflow/editor/references";
import { CodeEditor } from "../code-editor";
import { useDefinition, useEditor } from "./context";
import { FunctionReference } from "./param-form/function-reference";

/** 当前正在配置的节点 id；下面的控件按「节点 + 字段路径」找自己的错误 */
export const FieldNode = createContext("");

/** 字段路径与校验错误里的 field 一致，如 config.branches.0.when。出错时标红并在下方说明 */
export function useFieldErrors(field: string): string[] {
  const nodeId = useContext(FieldNode);
  const { issues } = useEditor();
  return [...new Set(issues.filter((i) => i.nodeId === nodeId && i.field === field).map((i) => i.message))];
}

export function FieldErrors({ id, errors }: { id?: string; errors: readonly string[] }) {
  if (!errors.length) return null;
  return (
    <p id={id} className="mt-1 break-words text-[12.5px] leading-snug text-tag-red-ink" data-field-error>
      {errors.join("；")}
    </p>
  );
}

const INVALID = "border-danger focus:border-danger focus:ring-danger/15";

/** 控件共用的属性：定位用的 data-wf-field、错误状态与说明的关联 */
export function useFieldControl(field: string) {
  const id = useId();
  const errors = useFieldErrors(field);
  const errorId = `${id}-error`;
  return {
    id,
    errors,
    errorId,
    className: errors.length ? INVALID : "",
    props: { id, "data-wf-field": field, "aria-invalid": errors.length > 0, "aria-describedby": errors.length ? errorId : undefined },
  };
}

type Common = { field: string; label: string; hideLabel?: boolean; required?: boolean; hint?: ReactNode; className?: string };

export function Frame({ id, label, hideLabel, required, hint, className, action, errorId, errors, children }: Omit<Common, "field"> & { id: string; action?: ReactNode; errorId: string; errors: readonly string[]; children: ReactNode }) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className={cn("flex items-end justify-between gap-2", hideLabel && !action && "sr-only")}>
        <label htmlFor={id} className={cn("min-w-0", hideLabel && "sr-only")}>
          <Label required={required}>{label}</Label>
        </label>
        {action}
      </div>
      {children}
      <FieldErrors id={errorId} errors={errors} />
      {hint && <p className="mt-1 text-xs text-ink-3">{hint}</p>}
    </div>
  );
}

export function TextField({ field, value, onChange, mono, placeholder, maxLength, type, min, max, ...frame }: Common & { value: string; onChange: (v: string) => void; mono?: boolean; placeholder?: string; maxLength?: number; type?: "number"; min?: number; max?: number }) {
  const c = useFieldControl(field);
  return (
    <Frame id={c.id} errorId={c.errorId} errors={c.errors} {...frame}>
      <Input {...c.props} {...{ type, min, max, placeholder, maxLength }} value={value} className={cn(c.className, mono && "font-mono text-[13px]")} onChange={(e) => onChange(e.target.value)} />
    </Frame>
  );
}

export function SelectField({ field, value, onChange, children, ...frame }: Common & { value: string; onChange: (v: string) => void; children: ReactNode }) {
  const c = useFieldControl(field);
  return (
    <Frame id={c.id} errorId={c.errorId} errors={c.errors} {...frame}>
      <Select {...c.props} value={value} className={c.className} onChange={(e) => onChange(e.target.value)}>
        {children}
      </Select>
    </Frame>
  );
}

/** 表达式，或夹着 {{ 表达式 }} 的文字；「变量」按钮列出这里能引用的变量，插到光标处。modeSwitch 为参数表单的「固定值 / 变量」切换 */
export function ExpressionField({ field, value, onChange, template = false, rows = 1, placeholder, modeSwitch, ...frame }: Common & { value: string; onChange: (v: string) => void; template?: boolean; rows?: number; placeholder?: string; modeSwitch?: ReactNode }) {
  const c = useFieldControl(field);
  const ref = useRef<HTMLTextAreaElement>(null);
  const insert = (text: string) => {
    const el = ref.current!;
    const { selectionStart: from, selectionEnd: to } = el;
    onChange(value.slice(0, from) + text + value.slice(to));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(from + text.length, from + text.length);
    });
  };
  const action = (
    <div className="flex shrink-0 items-center gap-0.5">
      {modeSwitch}
      <VariablePicker field={field} label={frame.label} template={template} compact={!!modeSwitch} onPick={insert} />
      <FunctionReference label={frame.label} />
    </div>
  );
  return (
    <Frame id={c.id} errorId={c.errorId} errors={c.errors} action={action} {...frame}>
      <Textarea
        ref={ref}
        {...c.props}
        rows={rows}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        className={cn("block font-mono text-[13px]", rows === 1 && "min-h-[34px] py-1.5", c.className)}
        onChange={(e) => onChange(e.target.value)}
      />
    </Frame>
  );
}

/** compact：旁边已有「变量」字样时只显示图标 */
function VariablePicker({ field, label, template, compact, onPick }: { field: string; label: string; template: boolean; compact: boolean; onPick: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const picked = useRef(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="xs" className="text-ink-3" title="插入变量" aria-label={`为「${label}」插入变量`}>
          <Braces className="size-3" />
          {!compact && "变量"}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-72 p-1.5"
        onCloseAutoFocus={(e) => {
          // 选了变量就把焦点留在输入框里
          if (picked.current) e.preventDefault();
          picked.current = false;
        }}
      >
        <VariableList
          field={field}
          template={template}
          onPick={(text) => {
            picked.current = true;
            setOpen(false);
            onPick(text);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function VariableList({ field, template, onPick }: { field: string; template: boolean; onPick: (text: string) => void }) {
  const nodeId = useContext(FieldNode);
  const definition = useDefinition();
  const { catalog } = useEditor();
  const [q, setQ] = useState("");
  const groups = useMemo(() => {
    const nodes = new Map(definition.nodes.map((n) => [n.id, n]));
    const out = new Map<string, { title: string; refs: ReturnType<typeof availableReferences> }>();
    for (const ref of availableReferences(definition, nodeId, field, catalog)) {
      const owner = nodes.get(ref.ownerId)!;
      const key = `${ref.kind}:${ref.ownerId}`;
      const title = ref.kind === "loop" ? `${nodeTitle(owner)} · 本轮` : owner.type === "start" ? "流程输入" : nodeTitle(owner);
      if (!out.has(key)) out.set(key, { title, refs: [] });
      out.get(key)!.refs.push(ref);
    }
    return [...out.values()];
  }, [definition, nodeId, field, catalog]);
  const match = q.trim().toLowerCase();
  const shown = groups.map((g) => ({ ...g, refs: g.title.toLowerCase().includes(match) ? g.refs : g.refs.filter((r) => r.path.toLowerCase().includes(match)) })).filter((g) => g.refs.length);
  return (
    <>
      <Input type="search" autoFocus value={q} placeholder="搜索变量" aria-label="搜索变量" onChange={(e) => setQ(e.target.value)} />
      <div className="mt-1 max-h-72 overflow-y-auto" data-variable-list>
        {shown.map((g) => (
          <section key={g.refs[0].ownerId + g.refs[0].kind}>
            <h3 className="px-2 pb-0.5 pt-2 text-[12px] font-medium text-ink-3">{g.title}</h3>
            {g.refs.map((r) => (
              <button
                key={r.path}
                type="button"
                onClick={() => onPick(referenceText(r, template))}
                className="oa-row-hover flex w-full items-baseline gap-2 rounded-[6px] px-2 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-ink/35"
              >
                <span className="min-w-0 flex-1 break-all font-mono text-[12.5px] text-ink">{r.path}</span>
                <span className="shrink-0 text-[12px] text-ink-3">
                  {typeName(r.type)}
                  {r.needsDefault && " · 可能为空"}
                </span>
              </button>
            ))}
          </section>
        ))}
        {!shown.length && <p className="px-2 py-3 text-[13px] text-ink-3">{groups.length ? "没有匹配的变量" : "这里还没有可用的变量，先把上游节点连过来"}</p>}
      </div>
    </>
  );
}

const TYPES: readonly { type: TypeDecl; label: string }[] = [
  { type: { type: "string" }, label: "文本" },
  { type: { type: "number" }, label: "数字" },
  { type: { type: "boolean" }, label: "是/否" },
  { type: { type: "array", items: { type: "string" } }, label: "文本列表" },
  { type: { type: "array", items: { type: "number" } }, label: "数字列表" },
  { type: { type: "array", items: { type: "any" } }, label: "任意列表" },
  { type: { type: "any" }, label: "任意" },
];
const typeKey = (t: TypeDecl) => JSON.stringify(t);

export function TypeSelect({ value, onChange, label }: { value: TypeDecl; onChange: (t: TypeDecl) => void; label: string }) {
  const known = TYPES.some((t) => typeKey(t.type) === typeKey(value));
  return (
    <Select aria-label={label} className="w-24 shrink-0" value={typeKey(value)} onChange={(e) => onChange(JSON.parse(e.target.value) as TypeDecl)}>
      {TYPES.map((t) => (
        <option key={t.label} value={typeKey(t.type)}>
          {t.label}
        </option>
      ))}
      {!known && <option value={typeKey(value)}>自定义结构</option>}
    </Select>
  );
}

/** 可增删的一组配置。field 是列表的路径，列表和单项自己的错误显示在相应位置 */
export function ListField<T>({ label, field, items, onChange, create, addLabel, itemLabel, children }: { label: string; field: string; items: readonly T[]; onChange: (items: T[]) => void; create: () => T; addLabel: string; itemLabel: (item: T, i: number) => string; children: (item: T, set: (next: T) => void, i: number) => ReactNode }) {
  const errors = useFieldErrors(field);
  return (
    <section aria-label={label} data-wf-field={field} tabIndex={-1} className="focus:outline-none">
      <div className="flex items-center justify-between">
        <Label className="mb-0">{label}</Label>
        <Button variant="ghost" size="xs" onClick={() => onChange([...items, create()])}>
          <Plus className="size-3" />
          {addLabel}
        </Button>
      </div>
      <FieldErrors errors={errors} />
      <div className="mt-1 divide-y divide-line border-y border-line">
        {items.map((item, i) => (
          <div key={i} role="group" aria-label={itemLabel(item, i)} className="flex items-start gap-1 py-2.5">
            <div className="min-w-0 flex-1 space-y-2">
              {children(item, (next) => onChange(items.map((x, j) => (j === i ? next : x))), i)}
              <ItemErrors field={`${field}.${i}`} />
            </div>
            <IconButton title={`移除 ${itemLabel(item, i)}`} aria-label={`移除 ${itemLabel(item, i)}`} onClick={() => onChange(items.filter((_, j) => j !== i))}>
              <X className="size-3.5" />
            </IconButton>
          </div>
        ))}
        {!items.length && <p className="py-2.5 text-[13px] text-ink-3">还没有添加</p>}
      </div>
    </section>
  );
}

/** 名称 + 表达式的列表：结束节点的输出、脚本的输入、SQL 的参数 */
export function PairsField({ label, addLabel, prefix, field, items, onChange }: { label: string; addLabel: string; prefix: string; field: string; items: readonly { key: string; value: string }[]; onChange: (items: { key: string; value: string }[]) => void }) {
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

/** 带行号的代码框，JS 与 SQL 节点用 */
export function CodeField({ field, value, onChange, maxLength, placeholder, ...frame }: Common & { value: string; onChange: (v: string) => void; maxLength: number; placeholder?: string }) {
  const c = useFieldControl(field);
  return (
    <Frame id={c.id} errorId={c.errorId} errors={c.errors} {...frame}>
      <CodeEditor {...c.props} invalid={c.errors.length > 0} value={value} maxLength={maxLength} placeholder={placeholder} minRows={8} onChange={onChange} />
    </Frame>
  );
}

function ItemErrors({ field }: { field: string }) {
  const errors = useFieldErrors(field);
  return <FieldErrors errors={errors} />;
}

/** 列表里没用过的名称，如 field_2 */
export function freshName(prefix: string, taken: readonly string[]): string {
  for (let i = 1; ; i++) if (!taken.includes(`${prefix}_${i}`)) return `${prefix}_${i}`;
}
