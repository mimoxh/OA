"use client";

import { useState } from "react";
import { Plus, X } from "lucide-react";
import { Switch } from "@/components/oa/switch";
import { Button, IconButton } from "@/components/ui/button";
import { Checkbox, Input, Select, Textarea } from "@/components/ui/input";
import { MAX_EXPRESSION_LENGTH } from "@/lib/workflow/core/limits";
import { fixedToSource, initialSource, isNumberText, jsonToSource, listSource, objectSource, sourceToFixed, structuredValue, type FixedValue, type JsonValue, type ParamControl, type ParamField } from "@/lib/workflow/editor/param-fields";
import { Frame, useFieldControl } from "../fields";
import { RefMultiSelect, RefSelect, type RefNames } from "./ref-picker";

type NumberControl = Extract<ParamControl, { kind: "number" }>;

/** 只写入完整的数字；输入到一半（如「1.」）先留在框里，离开时还原 */
function NumberInput({ control, value, onChange, ...props }: { control: NumberControl; value: string; onChange: (v: string) => void; className?: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const unfinished = !!draft?.trim() && !isNumberText(draft.trim(), control.integer);
  return (
    <>
      <Input
        {...props}
        inputMode={control.integer ? "numeric" : "decimal"}
        value={draft ?? value}
        placeholder={control.integer ? "整数" : "数字"}
        onBlur={() => setDraft(null)}
        onChange={(e) => {
          const text = e.target.value;
          setDraft(text);
          if (!text.trim() || isNumberText(text.trim(), control.integer)) onChange(text.trim());
        }}
      />
      {unfinished && <p className="mt-1 text-xs text-ink-3">请填写{control.integer ? "整数" : "数字"}</p>}
    </>
  );
}

const rangeText = (c: ParamControl) => (c.kind !== "number" ? "" : c.min !== undefined && c.max !== undefined ? `${c.min} 到 ${c.max}` : c.min !== undefined ? `不小于 ${c.min}` : c.max !== undefined ? `不大于 ${c.max}` : "");

const shown = (control: ParamControl, v: JsonValue): string => (control.kind === "select" && control.options.find((o) => o.value === v)?.label) || (typeof v === "string" ? v : JSON.stringify(v));

/** 说明，加上不填时对方会用的默认值；说明里已经写了的不重复 */
export function fieldHint({ description, required, control, default: given }: ParamField): string | undefined {
  const fallback = given === undefined || required || /默认|default/i.test(description ?? "") ? null : `不填时默认 ${shown(control, given)}`;
  return [description, fallback].filter(Boolean).join(" · ") || undefined;
}

// ───────────── 对象、列表与 JSON ─────────────

type NestedProps<K> = { control: Extract<ParamControl, { kind: K }>; field: string; required: boolean; value: string; onChange: (source: string) => void };

/** 控件里比表达式多出来的内容（空白的一项、没写完的 JSON）。表达式被别处改掉（如撤销）后作废 */
function useDraft<T>(value: string) {
  const [draft, setDraft] = useState<{ base: string; content: T } | null>(null);
  return [draft?.base === value ? draft.content : null, (content: T, base: string) => setDraft({ content, base })] as const;
}

/** 嵌套的参数里没有人员、文档等选择器 */
const NO_NAMES: RefNames = { get: () => undefined, failed: false, remember: () => {} };

function ObjectInput({ control, field, required, value, onChange }: NestedProps<"object">) {
  const given = (structuredValue(control, value) ?? {}) as Record<string, JsonValue>;
  const sources = Object.fromEntries(control.fields.map(({ key }) => [key, Object.hasOwn(given, key) ? jsonToSource(given[key]) : ""]));
  const anyRequired = control.fields.some((f) => f.required);
  const missing = value ? control.fields.filter((f) => f.required && !sources[f.key]) : [];
  return (
    <>
      {control.fields.map((f) => (
        <FixedControl
          key={f.key}
          control={f.control}
          field={`${field}.${f.key}`}
          label={f.label ?? f.key}
          required={f.required}
          hint={fieldHint(f)}
          value={sources[f.key]}
          onChange={(source) => onChange(objectSource({ ...sources, [f.key]: source }) || (required && !anyRequired ? "{}" : ""))}
        />
      ))}
      {missing.length > 0 && <p className="text-xs text-tag-red-ink">还没有填写{missing.map((f) => `「${f.label ?? f.key}」`).join("")}</p>}
    </>
  );
}

function ListInput({ control, field, required, value, onChange }: NestedProps<"list">) {
  const [draft, setDraft] = useDraft<string[]>(value);
  const rows = draft ?? ((structuredValue(control, value) ?? []) as JsonValue[]).map(jsonToSource);
  const update = (next: string[]) => {
    const source = listSource(next) || (required && !next.length ? "[]" : "");
    setDraft(next, source);
    onChange(source);
  };
  return (
    <>
      {rows.length > 0 && (
        <div className="divide-y divide-line border-y border-line">
          {rows.map((row, i) => (
            <div key={i} className="flex items-start gap-1 py-2">
              <div className="min-w-0 flex-1">
                <FixedControl control={control.item} field={`${field}.${i}`} label={`第 ${i + 1} 项`} hideLabel required value={row} onChange={(source) => update(rows.map((x, j) => (j === i ? source : x)))} />
              </div>
              <IconButton title="移除" aria-label={`移除第 ${i + 1} 项`} onClick={() => update(rows.filter((_, j) => j !== i))}>
                <X className="size-3.5" />
              </IconButton>
            </div>
          ))}
        </div>
      )}
      <Button size="xs" onClick={() => update([...rows, initialSource({ control: control.item })])}>
        <Plus className="size-3" />
        添加一项
      </Button>
      {rows.includes("") && <p className="text-xs text-ink-3">空白的项不会写入</p>}
    </>
  );
}

/** 表达式写不了的 JSON（字段名被禁用、嵌套太深）返回 null */
function readJson(text: string): string | null {
  try {
    const source = jsonToSource(JSON.parse(text) as JsonValue);
    return structuredValue({ kind: "json" }, source) === undefined ? null : source;
  } catch {
    return null;
  }
}

function JsonInput({ control, value, onChange, ...props }: { control: ParamControl; value: string; onChange: (source: string) => void; className?: string }) {
  const [draft, setDraft] = useDraft<string>(value);
  const saved = structuredValue(control, value);
  const text = draft ?? (saved === undefined ? "" : JSON.stringify(saved, null, 2));
  const bad = !!text.trim() && readJson(text) === null;
  return (
    <>
      <Textarea
        {...props}
        rows={4}
        spellCheck={false}
        className={`${props.className ?? ""} font-mono text-[13px]`}
        placeholder="JSON，文字要加双引号"
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          const source = next.trim() ? readJson(next) : "";
          setDraft(next, source ?? value);
          if (source !== null) onChange(source);
        }}
      />
      {bad && (
        <p className="mt-1 text-xs text-tag-red-ink" role="alert">
          不是可用的 JSON，这次改动还没有写入
        </p>
      )}
    </>
  );
}

/** 固定值的控件，按参数类型给出。value 与 onChange 都是表达式，没填为空串 */
export function FixedControl({ control, field, label, hideLabel, required, hint, value, onChange, action, names = NO_NAMES }: { control: ParamControl; field: string; label: string; hideLabel?: boolean; required: boolean; hint?: string; value: string; onChange: (source: string) => void; action?: React.ReactNode; names?: RefNames }) {
  const c = useFieldControl(field);
  const [tooLong, setTooLong] = useState(false);
  const fixed = sourceToFixed(control, value);
  const invalid = c.errors.length > 0;
  // 这两种内容很长，说明放在开头
  const nested = control.kind === "object" || control.kind === "list";
  const put = (source: string) => {
    const over = source.length > MAX_EXPRESSION_LENGTH;
    setTooLong(over);
    if (!over) onChange(source);
  };
  const set = (next: FixedValue) => put(fixedToSource(control, next));
  const text = fixed === null ? "" : String(fixed);
  const list = fixed !== null && typeof fixed === "object" ? fixed : [];

  const render = () => {
    switch (control.kind) {
      case "text": {
        const props = { ...c.props, value: text, className: c.className, onChange: (e: { target: { value: string } }) => set(e.target.value) };
        return control.multiline ? <Textarea {...props} rows={3} /> : <Input {...props} />;
      }
      case "number":
        return <NumberInput {...c.props} className={c.className} control={control} value={text} onChange={set} />;
      case "date":
        return <Input {...c.props} type={control.time ? "datetime-local" : "date"} className={`${c.className} font-mono`} value={text.replace(" ", "T")} onChange={(e) => set(e.target.value.replace("T", " ").slice(0, 16))} />;
      case "switch":
        return (
          <div {...c.props} tabIndex={-1} className="flex min-h-[34px] items-center gap-2 text-[13px] text-ink-2 focus:outline-none">
            <Switch label={label} checked={fixed === true} onChange={set} />
            {fixed === null ? "未设置" : fixed ? "是" : "否"}
            {fixed !== null && !required && (
              <Button variant="ghost" size="xs" onClick={() => onChange("")}>
                清除
              </Button>
            )}
          </div>
        );
      case "select":
        if (control.multiple)
          return (
            <div {...c.props} tabIndex={-1} role="group" aria-label={label} className="flex flex-wrap gap-x-4 gap-y-1.5 py-1 focus:outline-none">
              {control.options.map((o) => (
                <Checkbox key={String(o.value)} label={o.label} className="text-[13px]" checked={list.includes(o.value)} onChange={(e) => set(e.target.checked ? [...list, o.value] : list.filter((v) => v !== o.value))} />
              ))}
            </div>
          );
        return (
          <Select {...c.props} className={c.className} value={fixed === null ? "" : control.options.findIndex((o) => o.value === fixed)} onChange={(e) => (e.target.value === "" ? onChange("") : set(control.options[Number(e.target.value)].value))}>
            <option value="">{required ? "请选择" : "不填"}</option>
            {control.options.map((o, i) => (
              <option key={i} value={i}>
                {o.label}
              </option>
            ))}
          </Select>
        );
      case "ref": {
        const shared = { entity: control.entity, label, names, controlProps: c.props, invalid };
        return control.multiple ? <RefMultiSelect {...shared} value={list.map(String)} onChange={set} /> : <RefSelect {...shared} value={text} onChange={set} />;
      }
      case "object":
      case "list": {
        const shared = { field, required, value, onChange: put };
        return (
          <div {...c.props} tabIndex={-1} role="group" aria-label={label} className="space-y-3 border-l border-line pl-3 focus:outline-none">
            {hint && <p className="text-xs text-ink-3">{hint}</p>}
            {control.kind === "object" ? <ObjectInput {...shared} control={control} /> : <ListInput {...shared} control={control} />}
          </div>
        );
      }
      case "json":
        return <JsonInput {...c.props} className={c.className} control={control} value={value} onChange={put} />;
      case "expression":
        return null;
    }
  };
  return (
    <Frame id={c.id} errorId={c.errorId} errors={c.errors} label={label} hideLabel={hideLabel} required={required} action={action} hint={[nested ? undefined : hint, rangeText(control)].filter(Boolean).join(" · ") || undefined}>
      {render()}
      {tooLong && (
        <p className="mt-1 text-xs text-tag-red-ink" role="alert">
          固定值太长，最多约 <span className="font-mono">{MAX_EXPRESSION_LENGTH}</span> 个字符，刚才的改动没有写入
        </p>
      )}
    </Frame>
  );
}
