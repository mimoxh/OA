"use client";

import { useState } from "react";
import { Switch } from "@/components/oa/switch";
import { Button } from "@/components/ui/button";
import { Checkbox, Input, Select, Textarea } from "@/components/ui/input";
import { MAX_EXPRESSION_LENGTH } from "@/lib/workflow/core/limits";
import { fixedToSource, isNumberText, sourceToFixed, type FixedValue, type ParamControl } from "@/lib/workflow/editor/param-fields";
import { Frame, useFieldControl } from "../fields";
import { RefMultiSelect, RefSelect, type RefNames } from "./ref-picker";

type NumberControl = Extract<ParamControl, { kind: "number" }>;

/** 只写入完整的数字；输入到一半（如「1.」）先留在框里，离开时还原 */
function NumberInput({ control, value, onChange, ...props }: { control: NumberControl; value: string; onChange: (v: string) => void; className?: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const unfinished = draft !== null && draft !== value;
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
      {unfinished && draft.trim() !== value && <p className="mt-1 text-xs text-ink-3">请填写{control.integer ? "整数" : "数字"}</p>}
    </>
  );
}

const rangeText = (c: ParamControl) => (c.kind !== "number" ? "" : c.min !== undefined && c.max !== undefined ? `${c.min} 到 ${c.max}` : c.min !== undefined ? `不小于 ${c.min}` : c.max !== undefined ? `不大于 ${c.max}` : "");

/** 固定值的控件，按参数类型给出。value 与 onChange 都是表达式，没填为空串 */
export function FixedControl({ control, field, label, required, hint, value, onChange, action, names }: { control: ParamControl; field: string; label: string; required: boolean; hint?: string; value: string; onChange: (source: string) => void; action: React.ReactNode; names: RefNames }) {
  const c = useFieldControl(field);
  const [tooLong, setTooLong] = useState(false);
  const fixed = sourceToFixed(control, value);
  const invalid = c.errors.length > 0;
  const set = (next: FixedValue) => {
    const source = fixedToSource(control, next);
    const over = source.length > MAX_EXPRESSION_LENGTH;
    setTooLong(over);
    if (!over) onChange(source);
  };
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
      case "expression":
        return null;
    }
  };
  return (
    <Frame id={c.id} errorId={c.errorId} errors={c.errors} label={label} required={required} action={action} hint={[hint, rangeText(control)].filter(Boolean).join(" · ") || undefined}>
      {render()}
      {tooLong && (
        <p className="mt-1 text-xs text-tag-red-ink" role="alert">
          固定值太长，最多约 <span className="font-mono">{MAX_EXPRESSION_LENGTH}</span> 个字符，刚才的改动没有写入
        </p>
      )}
    </Frame>
  );
}
